// Function-body checking state: lexical scopes, narrowing, return inference, and assignability helpers.
import { unwrapParens } from "./ast-utils.ts";
import {
  collectAssignedIdentNames,
  getSourceFileOf,
  narrowTaggedByKind,
  type CheckedDestructDecl,
  type ParsedFnSig,
  type ResolvedResourceInit,
  type ResolvedUserCallTarget,
  type StrictCheckContext,
} from "./strict-context.ts";
import type { CConstDecl, CFnDecl } from "./cdecl.ts";
import { isValidOptionInner, resolveTypeNode } from "./strict-resolve.ts";
import {
  ERR_T,
  UNDEF_T,
  containsTParam,
  findOwnedStructReadonlyViolation,
  formatStrictType,
  hasOwnedStructAssignMismatch,
  isAssignableStrictType,
  isNumericMismatch,
  joinStrictTypes,
  optionT,
  sameStrictType,
  substStrictType,
  unwrapBorrow,
  type StrictType,
} from "./strict-types.ts";
import { SyntaxKind, type Node, type ts } from "./ts-host.ts";

export interface NarrowingSet {
  readonly thenNarrow: ReadonlyMap<string, StrictType>;
  readonly elseNarrow: ReadonlyMap<string, StrictType>;
}

export interface JumpTarget {
  readonly minScopeIdx: number;
  readonly mutated: Set<string>;
}

interface ScopeFrame {
  readonly vars: Map<string, { type: StrictType; isConst: boolean }>;
  // `null` explicitly invalidates an outer scope's narrowing for this variable.
  readonly narrowings: Map<string, StrictType | null>;
  readonly mutatedOuter: Set<string>;
}

export interface BodyCheckEnv {
  readonly ctx: StrictCheckContext;
  readonly fnDecl: ts.FunctionDeclaration;
  readonly sig: ParsedFnSig;
  readonly layer: "strict" | "rt";
  readonly unsafe: boolean;
  readonly isTemplate: boolean;
  readonly typeArgs: readonly StrictType[];
  readonly expectedRet: StrictType;
  readonly tpByName: ReadonlyMap<string, StrictType>;
  readonly bodyInThisFile: boolean;
  readonly monoCallSite: Node | undefined;
  readonly retStack: { readonly type: StrictType; readonly explicit: boolean }[];
  readonly scopes: ScopeFrame[];
  readonly breakTargets: (JumpTarget | undefined)[];
  readonly continueTargets: (JumpTarget | undefined)[];
  readonly exprTypes: Map<Node, StrictType>;
  readonly varTypes: Map<ts.VariableDeclaration, StrictType>;
  readonly destructDecls: Map<ts.VariableDeclaration, CheckedDestructDecl>;
  readonly callTargets: Map<ts.CallExpression, ResolvedUserCallTarget>;
  readonly cFnCallTargets: Map<ts.CallExpression, CFnDecl>;
  readonly cConstReads: Map<Node, CConstDecl>;
  readonly cfnTargets: Map<ts.CallExpression, ts.FunctionDeclaration>;
  readonly resourceInitCalls: Map<ts.CallExpression, ResolvedResourceInit>;
  readonly ptrSizeOfTargets: Map<ts.CallExpression, StrictType>;
  readonly usingInitNodes: Set<Node>;
  inContractDepth: number;
  inferredRet: StrictType | undefined;
}

export interface BodyExprOps {
  readonly checkExpr: (env: BodyCheckEnv, node: Node, want: StrictType | undefined) => StrictType;
  readonly checkObjectLiteral: (
    env: BodyCheckEnv,
    ol: ts.ObjectLiteralExpression,
    want: StrictType | undefined,
    asOwnedStruct: boolean,
  ) => StrictType;
  readonly checkBlockStmts: (
    env: BodyCheckEnv,
    stmts: readonly ts.Statement[],
    allowPrologue: boolean,
  ) => void;
}

export function createBodyCheckEnv(
  ctx: StrictCheckContext,
  fnDecl: ts.FunctionDeclaration,
  sig: ParsedFnSig,
  substMap: ReadonlyMap<number, StrictType>,
  tpByName: ReadonlyMap<string, StrictType>,
  isMonomorphizing: boolean,
  monoCallSite?: Node,
): BodyCheckEnv {
  const expectedRet = substStrictType(sig.ret, substMap);
  const typeArgs = isMonomorphizing
    ? sig.tparams.map((tp) => substMap.get(tp.id) ?? tpByName.get(tp.name)!)
    : [];
  const env: BodyCheckEnv = {
    ctx,
    fnDecl,
    sig,
    layer: sig.layer,
    unsafe: sig.unsafe,
    isTemplate: !isMonomorphizing && sig.tparams.length > 0,
    typeArgs,
    expectedRet,
    tpByName,
    bodyInThisFile: getSourceFileOf(fnDecl) === ctx.sf,
    monoCallSite,
    retStack: [{ type: expectedRet, explicit: sig.explicitRet }],
    scopes: [{ vars: new Map(), narrowings: new Map(), mutatedOuter: new Set() }],
    breakTargets: [],
    continueTargets: [],
    exprTypes: new Map(),
    varTypes: new Map(),
    destructDecls: new Map(),
    callTargets: new Map(),
    cFnCallTargets: new Map(),
    cConstReads: new Map(),
    cfnTargets: new Map(),
    resourceInitCalls: new Map(),
    ptrSizeOfTargets: new Map(),
    usingInitNodes: new Set(),
    inContractDepth: 0,
    inferredRet: undefined,
  };
  for (const p of sig.params) {
    declareVar(env, p.name, substStrictType(p.type, substMap), false);
  }
  return env;
}

export function errSite(env: BodyCheckEnv, node: Node): Node {
  return env.bodyInThisFile ? node : env.monoCallSite ?? node;
}

export function currentRet(env: BodyCheckEnv): { readonly type: StrictType; readonly explicit: boolean } {
  return env.retStack[env.retStack.length - 1]!;
}

export function pushScope(env: BodyCheckEnv): void {
  env.scopes.push({ vars: new Map(), narrowings: new Map(), mutatedOuter: new Set() });
}

export function popScope(env: BodyCheckEnv): Set<string> {
  return env.scopes.pop()?.mutatedOuter ?? new Set();
}

export function declareVar(env: BodyCheckEnv, name: string, type: StrictType, isConst: boolean): void {
  const top = env.scopes[env.scopes.length - 1]!;
  top.vars.set(name, { type, isConst });
  top.narrowings.delete(name);
}

export function lookupVar(
  env: BodyCheckEnv,
  name: string,
): { type: StrictType; isConst: boolean; narrowed?: StrictType } | undefined {
  let narrowed: StrictType | null | undefined;
  for (let i = env.scopes.length - 1; i >= 0; i--) {
    const frame = env.scopes[i]!;
    if (narrowed === undefined && frame.narrowings.has(name)) {
      narrowed = frame.narrowings.get(name);
    }
    const v = frame.vars.get(name);
    if (v) return { ...v, ...(narrowed ? { narrowed } : {}) };
  }
  return undefined;
}

export function setNarrowing(env: BodyCheckEnv, name: string, ty: StrictType): void {
  env.scopes[env.scopes.length - 1]!.narrowings.set(name, ty);
}

export function applyNarrowings(env: BodyCheckEnv, map: ReadonlyMap<string, StrictType>): void {
  for (const [k, v] of map) setNarrowing(env, k, v);
}

export function clearNarrowing(env: BodyCheckEnv, name: string): void {
  const top = env.scopes[env.scopes.length - 1]!;
  if (top.vars.has(name)) {
    top.narrowings.delete(name);
    return;
  }
  // Record invalidation in the current frame without mutating outer frames (preserves sibling `else` branches).
  top.narrowings.set(name, null);
  top.mutatedOuter.add(name);
}

/** Records outer variables mutated along an active `break`/`continue` jump path onto `target`. */
export function recordJumpMutations(env: BodyCheckEnv, target: JumpTarget | undefined): void {
  if (!target) return;
  const collected = new Set<string>();
  for (let i = env.scopes.length - 1; i >= target.minScopeIdx; i--) {
    const frame = env.scopes[i]!;
    for (const v of frame.vars.keys()) collected.delete(v);
    for (const v of frame.mutatedOuter) collected.add(v);
  }
  for (const v of collected) target.mutated.add(v);
}

export function recordInferredReturn(env: BodyCheckEnv, rt: StrictType, node: Node): void {
  if (rt.k === "error" || rt.k === "never") return;
  if (!env.inferredRet) {
    env.inferredRet = rt;
    return;
  }
  if (env.inferredRet.k === "error") return;
  if (sameStrictType(env.inferredRet, rt)) return;
  const formRetOption = (inner: StrictType): void => {
    if (!isValidOptionInner(inner)) {
      env.ctx.emitStrict(
        "E4002",
        errSite(env, node),
        `Cannot form option return type '${formatStrictType(inner)} | undefined' in strict/rt`,
      );
      env.inferredRet = ERR_T;
      return;
    }
    env.inferredRet = optionT(inner);
  };
  if (env.inferredRet.k === "undefined" && rt.k !== "option") {
    formRetOption(rt);
    return;
  }
  if (rt.k === "undefined" && env.inferredRet.k !== "option") {
    formRetOption(env.inferredRet);
    return;
  }
  const joined = joinStrictTypes(env.inferredRet, rt);
  if (joined) {
    env.inferredRet = joined;
    return;
  }
  if (isNumericMismatch(rt, env.inferredRet)) {
    env.ctx.emitStrict(
      "E2003",
      errSite(env, node),
      `Inconsistent numeric return types: '${formatStrictType(env.inferredRet)}' and '${formatStrictType(rt)}'`,
    );
    return;
  }
  if (!(env.isTemplate && (containsTParam(env.inferredRet) || containsTParam(rt)))) {
    env.ctx.emitStrict(
      "E4002",
      errSite(env, node),
      `Inconsistent return types '${formatStrictType(env.inferredRet)}' and '${formatStrictType(rt)}' in strict/rt; add an explicit return type annotation`,
    );
  }
}

export function resolveLocalType(
  env: BodyCheckEnv,
  tn: ts.TypeNode,
  opts?: {
    allowOwnedStructBody?: boolean;
    allowVoid?: boolean;
    allowAlloc?: boolean;
    allowFfi?: boolean;
    allowPtrFn?: boolean;
    allowCType?: boolean;
    allowResource?: boolean;
  },
): StrictType {
  return resolveTypeNode(env.ctx, tn, {
    layer: env.layer,
    tparams: env.tpByName,
    allowOwnedStructBody: opts?.allowOwnedStructBody ?? false,
    allowVoid: opts?.allowVoid ?? false,
    allowAlloc: opts?.allowAlloc ?? false,
    allowFfi: opts?.allowFfi ?? false,
    allowPtrFn: opts?.allowPtrFn ?? false,
    allowCType: opts?.allowCType ?? false,
    allowResource: opts?.allowResource ?? false,
    reportNode: errSite(env, tn),
    expansionStack: [],
  });
}

export function checkAssignCompat(
  env: BodyCheckEnv,
  src: StrictType,
  dst: StrictType,
  node: Node,
  context: string,
  isArg = false,
): void {
  if (src.k === "error" || dst.k === "error") return;
  if (isAssignableStrictType(src, dst, isArg)) return;
  if (isNumericMismatch(src, dst)) {
    env.ctx.emitStrict(
      "E2003",
      errSite(env, node),
      `Numeric type mismatch in ${context}: cannot use '${formatStrictType(src)}' as '${formatStrictType(dst)}'`,
      { actual: formatStrictType(src), expected: formatStrictType(dst) },
    );
    return;
  }
  // Note: Ref<T> -> Mut<T> is a borrow error (Task 2A-2 E3006); avoid confusing E4002 for it.
  if (isArg && src.k === "ref" && dst.k === "mut" && isAssignableStrictType(src.inner, dst.inner, true)) {
    return;
  }
  const roField = findOwnedStructReadonlyViolation(src, dst, isArg);
  if (roField !== undefined) {
    env.ctx.emitStrict(
      "E2005",
      errSite(env, node),
      `Cannot strip 'readonly' from OwnedStruct field '${roField}' in ${context}: cannot use '${formatStrictType(src)}' as '${formatStrictType(dst)}'`,
      { kind: "owned-struct-readonly", field: roField, source: formatStrictType(src), target: formatStrictType(dst) },
    );
    return;
  }
  // Don't emit redundant type error if tsgo already handles standard TS incompatibilities unless it's a strict-only distinction.
  if (hasOwnedStructAssignMismatch(src, dst, isArg)) {
    env.ctx.emitStrict(
      "E4002",
      errSite(env, node),
      `Type mismatch in ${context}: cannot use '${formatStrictType(src)}' as '${formatStrictType(dst)}'`,
    );
  }
}

export function extractNarrowing(env: BodyCheckEnv, condNode: Node): NarrowingSet | undefined {
  const inner = unwrapParens(condNode);
  if (inner.kind === SyntaxKind.PrefixUnaryExpression) {
    const un = inner as ts.PrefixUnaryExpression;
    if (un.operator === SyntaxKind.ExclamationToken) {
      const sub = extractNarrowing(env, un.operand);
      if (sub) return { thenNarrow: sub.elseNarrow, elseNarrow: sub.thenNarrow };
    }
    return undefined;
  }
  if (inner.kind !== SyntaxKind.BinaryExpression) return undefined;
  const bin = inner as ts.BinaryExpression;
  const op = bin.operatorToken.kind;

  if (op === SyntaxKind.AmpersandAmpersandToken || op === SyntaxKind.BarBarToken) {
    const isAnd = op === SyntaxKind.AmpersandAmpersandToken;
    const leftMutated = new Set<string>();
    collectAssignedIdentNames(bin.left, leftMutated);
    const rightMutated = new Set<string>();
    collectAssignedIdentNames(bin.right, rightMutated);
    const l = extractNarrowing(env, bin.left);
    const lSide = l ? (isAnd ? l.thenNarrow : l.elseNarrow) : undefined;
    let r: NarrowingSet | undefined;
    if ((lSide && lSide.size > 0) || leftMutated.size > 0) {
      pushScope(env);
      for (const name of leftMutated) clearNarrowing(env, name);
      if (lSide) applyNarrowings(env, lSide);
      r = extractNarrowing(env, bin.right);
      popScope(env);
    } else {
      r = extractNarrowing(env, bin.right);
    }
    const merged = new Map<string, StrictType>();
    if (lSide) {
      for (const [k, v] of lSide) {
        if (!rightMutated.has(k)) merged.set(k, v);
      }
    }
    const rSide = r ? (isAnd ? r.thenNarrow : r.elseNarrow) : undefined;
    if (rSide) for (const [k, v] of rSide) merged.set(k, v);
    if (merged.size === 0) return undefined;
    return isAnd
      ? { thenNarrow: merged, elseNarrow: new Map() }
      : { thenNarrow: new Map(), elseNarrow: merged };
  }

  if (op !== SyntaxKind.EqualsEqualsEqualsToken && op !== SyntaxKind.ExclamationEqualsEqualsToken) {
    return undefined;
  }
  const isEq = op === SyntaxKind.EqualsEqualsEqualsToken;
  const L = unwrapParens(bin.left);
  const R = unwrapParens(bin.right);

  const single = (name: string, thenType: StrictType, elseType: StrictType): NarrowingSet => ({
    thenNarrow: new Map([[name, thenType]]),
    elseNarrow: new Map([[name, elseType]]),
  });

  // x === undefined / x !== undefined
  const checkUndef = (idNode: Node, otherNode: Node): NarrowingSet | undefined => {
    if (idNode.kind !== SyntaxKind.Identifier) return undefined;
    if (otherNode.kind !== SyntaxKind.Identifier || (otherNode as ts.Identifier).text !== "undefined") {
      return undefined;
    }
    const name = (idNode as ts.Identifier).text;
    const v = lookupVar(env, name);
    if (!v) return undefined;
    const cur = v.narrowed ?? v.type;
    if (cur.k !== "option") return undefined;
    return single(name, isEq ? UNDEF_T : cur.inner, isEq ? cur.inner : UNDEF_T);
  };
  const n1 = checkUndef(L, R) ?? checkUndef(R, L);
  if (n1) return n1;

  // x[discriminant] === "tag" / x[discriminant] !== "tag" (`Result` uses "kind")
  const checkDisc = (propNode: Node, litNode: Node): NarrowingSet | undefined => {
    if (propNode.kind !== SyntaxKind.PropertyAccessExpression) return undefined;
    const pa = propNode as ts.PropertyAccessExpression;
    const base = unwrapParens(pa.expression);
    if (base.kind !== SyntaxKind.Identifier) return undefined;
    if (litNode.kind !== SyntaxKind.StringLiteral) return undefined;
    const name = (base as ts.Identifier).text;
    const tag = (litNode as ts.StringLiteral).text;
    const v = lookupVar(env, name);
    if (!v) return undefined;
    const cur = v.narrowed ?? v.type;
    const u = unwrapBorrow(cur);
    const expectedDisc = u.k === "result" ? "kind" : u.k === "taggedUnion" ? u.discriminant : undefined;
    if (expectedDisc === undefined || pa.name.text !== expectedDisc) return undefined;
    const split = narrowTaggedByKind(cur, tag);
    if (!split) return undefined;
    return single(name, isEq ? split.matched : split.rest, isEq ? split.rest : split.matched);
  };
  return checkDisc(L, R) ?? checkDisc(R, L);
}

function stmtMayBreak(s: ts.Statement): boolean {
  switch (s.kind) {
    case SyntaxKind.BreakStatement:
      return true;
    case SyntaxKind.Block:
      return (s as ts.Block).statements.some(stmtMayBreak);
    case SyntaxKind.IfStatement: {
      const ifs = s as ts.IfStatement;
      return (
        stmtMayBreak(ifs.thenStatement) ||
        (ifs.elseStatement !== undefined && stmtMayBreak(ifs.elseStatement))
      );
    }
    default:
      return false;
  }
}

export function stmtAlwaysTerminates(env: BodyCheckEnv, s: ts.Statement): boolean {
  switch (s.kind) {
    case SyntaxKind.ReturnStatement:
    case SyntaxKind.BreakStatement:
    case SyntaxKind.ContinueStatement:
      return true;
    case SyntaxKind.ExpressionStatement: {
      const expr = (s as ts.ExpressionStatement).expression;
      const e = unwrapParens(expr);
      if (e.kind === SyntaxKind.CallExpression) {
        const c = e as ts.CallExpression;
        if (env.ctx.resolveCoreName(unwrapParens(c.expression)) === "panic") return true;
      }
      if (env.exprTypes.get(expr)?.k === "never" || env.exprTypes.get(e)?.k === "never") return true;
      return false;
    }
    case SyntaxKind.Block:
      return (s as ts.Block).statements.some((inner) => stmtAlwaysTerminates(env, inner));
    case SyntaxKind.IfStatement: {
      const ifs = s as ts.IfStatement;
      return (
        ifs.elseStatement !== undefined &&
        stmtAlwaysTerminates(env, ifs.thenStatement) &&
        stmtAlwaysTerminates(env, ifs.elseStatement)
      );
    }
    case SyntaxKind.SwitchStatement: {
      const clauses = (s as ts.SwitchStatement).caseBlock.clauses;
      if (!clauses.some((c) => c.kind === SyntaxKind.DefaultClause)) return false;
      for (let i = 0; i < clauses.length; i++) {
        const c = clauses[i]!;
        const isLast = i === clauses.length - 1;
        if (c.statements.length === 0) {
          if (isLast) return false;
          continue;
        }
        let clauseTerminates = false;
        for (const inner of c.statements) {
          if (stmtMayBreak(inner)) return false;
          if (stmtAlwaysTerminates(env, inner)) {
            clauseTerminates = true;
            break;
          }
        }
        if (!clauseTerminates) return false;
      }
      return true;
    }
    default:
      return false;
  }
}
