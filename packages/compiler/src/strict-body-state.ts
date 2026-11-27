// Function-body checking state: lexical scopes, narrowing, return inference, and assignability helpers.
import { unwrapParens } from "./ast-utils.ts";
import {
  collectAssignedIdentNames,
  getSourceFileOf,
  narrowTaggedByKind,
  type ParsedFnSig,
  type ResolvedUserCallTarget,
  type StrictCheckContext,
} from "./strict-context.ts";
import { resolveTypeNode } from "./strict-resolve.ts";
import {
  NULL_T,
  UNDEF_T,
  containsTParam,
  findOwnedStructReadonlyViolation,
  formatStrictType,
  isAssignableStrictType,
  isNumericMismatch,
  joinStrictTypes,
  optionT,
  sameStrictType,
  substStrictType,
  type StrictType,
} from "./strict-types.ts";
import { SyntaxKind, type Node, type ts } from "./ts-host.ts";

export interface NarrowingSet {
  readonly thenNarrow: ReadonlyMap<string, StrictType>;
  readonly elseNarrow: ReadonlyMap<string, StrictType>;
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
  readonly isTemplate: boolean;
  readonly typeArgs: readonly StrictType[];
  readonly expectedRet: StrictType;
  readonly tpByName: ReadonlyMap<string, StrictType>;
  readonly bodyInThisFile: boolean;
  readonly monoCallSite: Node | undefined;
  readonly retStack: { readonly type: StrictType; readonly explicit: boolean }[];
  readonly scopes: ScopeFrame[];
  readonly exprTypes: Map<Node, StrictType>;
  readonly varTypes: Map<ts.VariableDeclaration, StrictType>;
  readonly callTargets: Map<ts.CallExpression, ResolvedUserCallTarget>;
  inferredRet: StrictType | undefined;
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
    isTemplate: !isMonomorphizing && sig.tparams.length > 0,
    typeArgs,
    expectedRet,
    tpByName,
    bodyInThisFile: getSourceFileOf(fnDecl) === ctx.sf,
    monoCallSite,
    retStack: [{ type: expectedRet, explicit: sig.explicitRet }],
    scopes: [{ vars: new Map(), narrowings: new Map(), mutatedOuter: new Set() }],
    exprTypes: new Map(),
    varTypes: new Map(),
    callTargets: new Map(),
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

export function recordInferredReturn(env: BodyCheckEnv, rt: StrictType, node: Node): void {
  if (rt.k === "error" || rt.k === "never") return;
  if (!env.inferredRet) {
    env.inferredRet = rt;
    return;
  }
  if (sameStrictType(env.inferredRet, rt)) return;
  if (env.inferredRet.k === "undefined" && rt.k !== "null" && rt.k !== "option") {
    env.inferredRet = optionT(rt, "undefined");
    return;
  }
  if (rt.k === "undefined" && env.inferredRet.k !== "null" && env.inferredRet.k !== "option") {
    env.inferredRet = optionT(env.inferredRet, "undefined");
    return;
  }
  if (env.inferredRet.k === "null" && rt.k !== "undefined" && rt.k !== "option") {
    env.inferredRet = optionT(rt, "null");
    return;
  }
  if (rt.k === "null" && env.inferredRet.k !== "undefined" && env.inferredRet.k !== "option") {
    env.inferredRet = optionT(env.inferredRet, "null");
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
  opts?: { allowOwnedStructBody?: boolean; allowVoid?: boolean },
): StrictType {
  return resolveTypeNode(env.ctx, tn, {
    layer: env.layer,
    tparams: env.tpByName,
    allowOwnedStructBody: opts?.allowOwnedStructBody ?? false,
    allowVoid: opts?.allowVoid ?? false,
    allowAlloc: false,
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
  // Don't emit redundant type error if tsgo already handles standard TS incompatibilities unless it's a numeric/strict distinction.
  if (
    (src.k === "num" && dst.k === "num") ||
    (src.k === "option" && dst.k === "option" && src.nullish !== dst.nullish) ||
    (src.k === "record" && dst.k === "record" && src.ownedStruct !== dst.ownedStruct)
  ) {
    env.ctx.emitStrict(
      "E2003",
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

  if (op === SyntaxKind.AmpersandAmpersandToken) {
    const leftMutated = new Set<string>();
    collectAssignedIdentNames(bin.left, leftMutated);
    const rightMutated = new Set<string>();
    collectAssignedIdentNames(bin.right, rightMutated);
    const l = extractNarrowing(env, bin.left);
    let r: NarrowingSet | undefined;
    if ((l && l.thenNarrow.size > 0) || leftMutated.size > 0) {
      pushScope(env);
      for (const name of leftMutated) clearNarrowing(env, name);
      if (l) applyNarrowings(env, l.thenNarrow);
      r = extractNarrowing(env, bin.right);
      popScope(env);
    } else {
      r = extractNarrowing(env, bin.right);
    }
    const thenNarrow = new Map<string, StrictType>();
    if (l) {
      for (const [k, v] of l.thenNarrow) {
        if (!rightMutated.has(k)) thenNarrow.set(k, v);
      }
    }
    if (r) for (const [k, v] of r.thenNarrow) thenNarrow.set(k, v);
    return thenNarrow.size > 0 ? { thenNarrow, elseNarrow: new Map() } : undefined;
  }
  if (op === SyntaxKind.BarBarToken) {
    const leftMutated = new Set<string>();
    collectAssignedIdentNames(bin.left, leftMutated);
    const rightMutated = new Set<string>();
    collectAssignedIdentNames(bin.right, rightMutated);
    const l = extractNarrowing(env, bin.left);
    let r: NarrowingSet | undefined;
    if ((l && l.elseNarrow.size > 0) || leftMutated.size > 0) {
      pushScope(env);
      for (const name of leftMutated) clearNarrowing(env, name);
      if (l) applyNarrowings(env, l.elseNarrow);
      r = extractNarrowing(env, bin.right);
      popScope(env);
    } else {
      r = extractNarrowing(env, bin.right);
    }
    const elseNarrow = new Map<string, StrictType>();
    if (l) {
      for (const [k, v] of l.elseNarrow) {
        if (!rightMutated.has(k)) elseNarrow.set(k, v);
      }
    }
    if (r) for (const [k, v] of r.elseNarrow) elseNarrow.set(k, v);
    return elseNarrow.size > 0 ? { thenNarrow: new Map(), elseNarrow } : undefined;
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

  // x === undefined / x !== undefined / x === null / x !== null
  const checkNullish = (idNode: Node, otherNode: Node): NarrowingSet | undefined => {
    if (idNode.kind !== SyntaxKind.Identifier) return undefined;
    const isNull = otherNode.kind === SyntaxKind.NullKeyword;
    const isUndef = otherNode.kind === SyntaxKind.Identifier && (otherNode as ts.Identifier).text === "undefined";
    if (!isNull && !isUndef) return undefined;
    const name = (idNode as ts.Identifier).text;
    const v = lookupVar(env, name);
    if (!v) return undefined;
    const cur = v.narrowed ?? v.type;
    if (cur.k !== "option") return undefined;
    if ((isNull && cur.nullish !== "null") || (isUndef && cur.nullish !== "undefined")) return undefined;
    const nullishT = isNull ? NULL_T : UNDEF_T;
    return single(name, isEq ? nullishT : cur.inner, isEq ? cur.inner : nullishT);
  };
  const n1 = checkNullish(L, R) ?? checkNullish(R, L);
  if (n1) return n1;

  // x.kind === "tag" / x.kind !== "tag"
  const checkKind = (propNode: Node, litNode: Node): NarrowingSet | undefined => {
    if (propNode.kind !== SyntaxKind.PropertyAccessExpression) return undefined;
    const pa = propNode as ts.PropertyAccessExpression;
    if (pa.name.text !== "kind") return undefined;
    const base = unwrapParens(pa.expression);
    if (base.kind !== SyntaxKind.Identifier) return undefined;
    if (litNode.kind !== SyntaxKind.StringLiteral) return undefined;
    const name = (base as ts.Identifier).text;
    const tag = (litNode as ts.StringLiteral).text;
    const v = lookupVar(env, name);
    if (!v) return undefined;
    const cur = v.narrowed ?? v.type;
    const split = narrowTaggedByKind(cur, tag);
    if (!split) return undefined;
    return single(name, isEq ? split.matched : split.rest, isEq ? split.rest : split.matched);
  };
  return checkKind(L, R) ?? checkKind(R, L);
}

export function stmtAlwaysTerminates(env: BodyCheckEnv, s: ts.Statement): boolean {
  switch (s.kind) {
    case SyntaxKind.ReturnStatement:
    case SyntaxKind.BreakStatement:
    case SyntaxKind.ContinueStatement:
      return true;
    case SyntaxKind.ExpressionStatement: {
      const e = unwrapParens((s as ts.ExpressionStatement).expression);
      if (e.kind === SyntaxKind.CallExpression) {
        const c = e as ts.CallExpression;
        if (env.ctx.resolveCoreName(unwrapParens(c.expression)) === "panic") return true;
      }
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
    default:
      return false;
  }
}
