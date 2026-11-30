// Stage 4C-2 JS mutation instrumentation collector & loop/entry step-fuel scanner for managed-layer TS.
// Module boundary: must never import test-runner|emit-c-|native|wasm|overlay|ir-lower|node:fs|node:module|node:os.
import {
  FUNCTION_LIKE_SCOPE_KINDS,
  borrowModeFromTypeNode,
  isTopLevelCoreExport,
  nonThisParams,
  rangeOfNode,
  unwrapParens,
} from "./ast-utils.ts";
import type { IrMutantSpec, IrRange } from "./ir.ts";
import {
  SyntaxKind,
  TypeFlags,
  type Node,
  type SourceFile,
  type TsProjectHost,
  type Type,
  type ts,
} from "./ts-host.ts";
import type { TypeAnalyzer } from "./type-analysis.ts";

export interface EmitManagedMutateTarget {
  readonly id: number;
  readonly name: string;
  readonly sourceName: string;
  readonly watchRequires?: boolean;
}

export interface EmitManagedMutateOptions {
  /** Module specifier/URL for the synthesized `__triad_mut.mjs` shared JS mutation controller. */
  readonly runtimeSpecifier: string;
  /** Target managed AST nodes (`FunctionDeclaration` / `MethodDeclaration`) -> target metadata. */
  readonly targets: ReadonlyMap<Node, EmitManagedMutateTarget>;
  /** Optional `// triad-equivalent[op,...]: reason` suppression check. */
  readonly isSuppressed?: (file: string, line: number, op: string) => boolean;
  /** Shared mutable mutant list (new JS mutants are appended with sequential 1-based IDs). */
  readonly mutants: IrMutantSpec[];
  /** Non-exported/top-level managed function names -> internal witness export aliases (`__triad_mut_fn_N`). */
  readonly witnessExports?: ReadonlyMap<string, string>;
}

export type MutBinRewrite =
  | { readonly id: number; readonly kind: "helper"; readonly helper: string }
  | { readonly id: number; readonly kind: "assignHelper"; readonly helper: string; readonly ident: string }
  | {
      readonly id: number;
      readonly kind: "logic";
      readonly origOp: "&&" | "||";
      readonly altOp: "&&" | "||";
      readonly directBranch: boolean;
    };

export interface ManagedMutationPlan {
  readonly needsMut: boolean;
  readonly mutTargetBlocks: ReadonlyMap<ts.Block, { readonly id: number; readonly watchRequires: boolean }>;
  readonly mutStepBlocks: ReadonlySet<ts.Block>;
  readonly mutStepNonBlockBodies: ReadonlySet<ts.Statement>;
  readonly mutStepExprBodies: ReadonlySet<Node>;
  readonly watchedRequiresCalls: ReadonlyMap<ts.CallExpression, number>;
  readonly mutBinRewrites: ReadonlyMap<ts.BinaryExpression, MutBinRewrite>;
  readonly mutLitRewrites: ReadonlyMap<Node, { readonly id: number; readonly alt: string }>;
  readonly mutCondWraps: ReadonlyMap<Node, number>;
  readonly mutStmtDeletes: ReadonlyMap<ts.ExpressionStatement, number>;
}

export const LOOP_KINDS = new Set<SyntaxKind>([
  SyntaxKind.WhileStatement,
  SyntaxKind.DoStatement,
  SyntaxKind.ForStatement,
  SyntaxKind.ForOfStatement,
  SyntaxKind.ForInStatement,
]);

export const JS_TYPE_ONLY_KINDS = new Set<SyntaxKind>([
  SyntaxKind.TypeReference,
  SyntaxKind.FunctionType,
  SyntaxKind.ConstructorType,
  SyntaxKind.TypeQuery,
  SyntaxKind.TypeLiteral,
  SyntaxKind.ArrayType,
  SyntaxKind.TupleType,
  SyntaxKind.OptionalType,
  SyntaxKind.RestType,
  SyntaxKind.UnionType,
  SyntaxKind.IntersectionType,
  SyntaxKind.ConditionalType,
  SyntaxKind.InferType,
  SyntaxKind.ParenthesizedType,
  SyntaxKind.ThisType,
  SyntaxKind.TypeOperator,
  SyntaxKind.IndexedAccessType,
  SyntaxKind.MappedType,
  SyntaxKind.LiteralType,
  SyntaxKind.NamedTupleMember,
  SyntaxKind.TemplateLiteralType,
  SyntaxKind.ImportType,
  SyntaxKind.TypePredicate,
  SyntaxKind.ExpressionWithTypeArguments,
  SyntaxKind.TypeParameter,
  SyntaxKind.PropertySignature,
  SyntaxKind.MethodSignature,
  SyntaxKind.CallSignature,
  SyntaxKind.ConstructSignature,
  SyntaxKind.IndexSignature,
  SyntaxKind.TypeAliasDeclaration,
  SyntaxKind.InterfaceDeclaration,
  SyntaxKind.Decorator,
]);

export function hasSpreadArg(call: ts.CallExpression): boolean {
  return call.arguments.some((a) => a.kind === SyntaxKind.SpreadElement);
}

const JS_ARITH_BIN_OPS = new Map<SyntaxKind, { readonly op: string; readonly helper: string }>([
  [SyntaxKind.PlusToken, { op: "+ -> -", helper: "add" }],
  [SyntaxKind.MinusToken, { op: "- -> +", helper: "sub" }],
  [SyntaxKind.AsteriskToken, { op: "* -> +", helper: "mul" }],
]);

const JS_CMP_BIN_OPS = new Map<SyntaxKind, { readonly op: string; readonly helper: string }>([
  [SyntaxKind.LessThanToken, { op: "< -> <=", helper: "lt" }],
  [SyntaxKind.LessThanEqualsToken, { op: "<= -> <", helper: "le" }],
  [SyntaxKind.GreaterThanToken, { op: "> -> >=", helper: "gt" }],
  [SyntaxKind.GreaterThanEqualsToken, { op: ">= -> >", helper: "ge" }],
  [SyntaxKind.EqualsEqualsEqualsToken, { op: "=== -> !==", helper: "eq" }],
  [SyntaxKind.ExclamationEqualsEqualsToken, { op: "!== -> ===", helper: "ne" }],
]);

function isPureNumericJsType(t: Type | undefined): boolean {
  if (!t) return false;
  if ((t.flags & TypeFlags.NumberLike) !== 0) return true;
  if (t.isUnionType()) {
    const parts = t.getTypes() ?? [];
    return parts.length > 0 && parts.every((p) => isPureNumericJsType(p));
  }
  return false;
}

function isPureBigIntJsType(t: Type | undefined): boolean {
  if (!t) return false;
  if ((t.flags & TypeFlags.BigIntLike) !== 0) return true;
  if (t.isUnionType()) {
    const parts = t.getTypes() ?? [];
    return parts.length > 0 && parts.every((p) => isPureBigIntJsType(p));
  }
  return false;
}

function isUnionOrNullishJsType(t: Type | undefined): boolean {
  if (!t) return false;
  if ((t.flags & (TypeFlags.Null | TypeFlags.Undefined)) !== 0) return true;
  if (t.isUnionType()) {
    const parts = t.getTypes() ?? [];
    // Exclude plain `boolean` (`true | false`) from narrowing-union classification.
    if ((t.flags & TypeFlags.Boolean) !== 0) return false;
    return parts.length > 1;
  }
  return false;
}

function isNullOrUndefinedExpr(node: Node): boolean {
  const inner = unwrapParens(node);
  if (inner.kind === SyntaxKind.NullKeyword || inner.kind === SyntaxKind.VoidExpression) return true;
  return inner.kind === SyntaxKind.Identifier && (inner as ts.Identifier).text === "undefined";
}

function isTypeOfExpr(node: Node): boolean {
  return unwrapParens(node).kind === SyntaxKind.TypeOfExpression;
}

function isStaticNarrowingCheck(node: Node): boolean {
  const inner = unwrapParens(node);
  if (inner.kind === SyntaxKind.PrefixUnaryExpression) {
    const pu = inner as ts.PrefixUnaryExpression;
    if (pu.operator === SyntaxKind.ExclamationToken) return isStaticNarrowingCheck(pu.operand);
  }
  if (inner.kind === SyntaxKind.BinaryExpression) {
    const bin = inner as ts.BinaryExpression;
    const op = bin.operatorToken.kind;
    if (op === SyntaxKind.InstanceOfKeyword || op === SyntaxKind.InKeyword) return true;
    if (
      op === SyntaxKind.EqualsEqualsEqualsToken ||
      op === SyntaxKind.ExclamationEqualsEqualsToken ||
      op === SyntaxKind.EqualsEqualsToken ||
      op === SyntaxKind.ExclamationEqualsToken
    ) {
      if (
        isNullOrUndefinedExpr(bin.left) ||
        isNullOrUndefinedExpr(bin.right) ||
        isTypeOfExpr(bin.left) ||
        isTypeOfExpr(bin.right)
      ) {
        return true;
      }
    }
    if (op === SyntaxKind.AmpersandAmpersandToken || op === SyntaxKind.BarBarToken) {
      return isStaticNarrowingCheck(bin.left) || isStaticNarrowingCheck(bin.right);
    }
  }
  if (inner.kind === SyntaxKind.CallExpression) {
    const ce = unwrapParens((inner as ts.CallExpression).expression);
    if (ce.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = ce as ts.PropertyAccessExpression;
      const recv = unwrapParens(pa.expression);
      if (
        pa.name.text === "isArray" &&
        recv.kind === SyntaxKind.Identifier &&
        (recv as ts.Identifier).text === "Array"
      ) {
        return true;
      }
    }
  }
  return false;
}

function exprHasJsOwnershipOp(node: Node): boolean {
  let found = false;
  const walk = (n: Node): void => {
    if (found || JS_TYPE_ONLY_KINDS.has(n.kind)) return;
    if (n.kind === SyntaxKind.CallExpression) {
      const ce = unwrapParens((n as ts.CallExpression).expression);
      if (ce.kind === SyntaxKind.Identifier && (ce as ts.Identifier).text === "move") {
        found = true;
        return;
      }
      if (ce.kind === SyntaxKind.PropertyAccessExpression) {
        const name = (ce as ts.PropertyAccessExpression).name.text;
        if (name === "dispose" || name === "move") {
          found = true;
          return;
        }
      }
      if (ce.kind === SyntaxKind.ElementAccessExpression) {
        const arg = unwrapParens((ce as ts.ElementAccessExpression).argumentExpression);
        if (arg.kind === SyntaxKind.PropertyAccessExpression) {
          const pa = arg as ts.PropertyAccessExpression;
          if (pa.name.text === "dispose" || pa.name.text === "asyncDispose") {
            found = true;
            return;
          }
        }
      }
    }
    n.forEachChild(walk);
  };
  walk(node);
  return found;
}

function containsAwaitYieldSuperOrArgs(node: Node): boolean {
  let found = false;
  const walk = (n: Node): void => {
    if (found || JS_TYPE_ONLY_KINDS.has(n.kind)) return;
    if (n !== node && FUNCTION_LIKE_SCOPE_KINDS.has(n.kind)) return;
    if (
      n.kind === SyntaxKind.AwaitExpression ||
      n.kind === SyntaxKind.YieldExpression ||
      n.kind === SyntaxKind.SuperKeyword ||
      (n.kind === SyntaxKind.Identifier && (n as ts.Identifier).text === "arguments")
    ) {
      found = true;
      return;
    }
    n.forEachChild(walk);
  };
  walk(node);
  return found;
}

function unwrapDirectLitTarget(node: Node): Node {
  let cur = unwrapParens(node);
  while (
    cur.kind === SyntaxKind.AsExpression ||
    cur.kind === SyntaxKind.SatisfiesExpression ||
    cur.kind === SyntaxKind.TypeAssertionExpression ||
    cur.kind === SyntaxKind.NonNullExpression
  ) {
    cur = unwrapParens((cur as ts.AsExpression).expression);
  }
  return cur;
}

// shortcut: non-recursive direct tag check (`s.kind === "a"` / `!(s.kind === "a")`); alias consts and nested compound guards rely on expression-level type checks rather than alias/recursive tracking.
function pushDirectDiscObjs(expr: Node, out: Node[]): void {
  let inner = unwrapParens(expr);
  if (
    inner.kind === SyntaxKind.PrefixUnaryExpression &&
    (inner as ts.PrefixUnaryExpression).operator === SyntaxKind.ExclamationToken
  ) {
    inner = unwrapParens((inner as ts.PrefixUnaryExpression).operand);
  }
  if (inner.kind !== SyntaxKind.BinaryExpression) return;
  const b = inner as ts.BinaryExpression;
  const op = b.operatorToken.kind;
  if (
    op !== SyntaxKind.EqualsEqualsEqualsToken &&
    op !== SyntaxKind.ExclamationEqualsEqualsToken &&
    op !== SyntaxKind.EqualsEqualsToken &&
    op !== SyntaxKind.ExclamationEqualsToken
  ) {
    return;
  }
  const l = unwrapParens(b.left);
  const r = unwrapParens(b.right);
  if (l.kind === SyntaxKind.PropertyAccessExpression) {
    out.push((l as ts.PropertyAccessExpression).expression);
  }
  if (r.kind === SyntaxKind.PropertyAccessExpression) {
    out.push((r as ts.PropertyAccessExpression).expression);
  }
}

export function collectManagedMutationPlan(params: {
  readonly sf: SourceFile;
  readonly canonFile: string;
  readonly host: TsProjectHost;
  readonly ta: TypeAnalyzer;
  readonly mutateOpt: EmitManagedMutateOptions;
  readonly strictTopFns: ReadonlySet<ts.FunctionDeclaration>;
  readonly droppedStmts: ReadonlySet<Node>;
  readonly droppedTestStmts: ReadonlySet<Node>;
  readonly keptTestCalls: ReadonlySet<ts.CallExpression>;
  readonly requiresCalls: ReadonlySet<ts.CallExpression>;
  readonly panicCalls: ReadonlySet<ts.CallExpression>;
  readonly contractRootNodes: ReadonlySet<Node>;
  readonly getDirectCoreStmt: (stmt: ts.Statement) => { readonly kind: string; readonly call: ts.CallExpression } | undefined;
}): ManagedMutationPlan {
  const {
    sf,
    canonFile,
    host,
    ta,
    mutateOpt,
    strictTopFns,
    droppedStmts,
    droppedTestStmts,
    keptTestCalls,
    requiresCalls,
    panicCalls,
    contractRootNodes,
    getDirectCoreStmt,
  } = params;

  let needsMut = false;
  const mutTargetBlocks = new Map<ts.Block, { readonly id: number; readonly watchRequires: boolean }>();
  const mutStepBlocks = new Set<ts.Block>();
  const mutStepNonBlockBodies = new Set<ts.Statement>();
  const mutStepExprBodies = new Set<Node>();
  const watchedRequiresCalls = new Map<ts.CallExpression, number>();
  const mutBinRewrites = new Map<ts.BinaryExpression, MutBinRewrite>();
  const mutLitRewrites = new Map<Node, { readonly id: number; readonly alt: string }>();
  const mutCondWraps = new Map<Node, number>();
  const mutStmtDeletes = new Map<ts.ExpressionStatement, number>();

  const isCorePortOrPtr = host.makeCachedTypePredicate((root, seen, cache) => {
    const check = (t: Type): boolean => {
      const hit = cache.get(t.id);
      if (hit !== undefined) return hit;
      if ((t.flags & (TypeFlags.Object | TypeFlags.UnionOrIntersection)) === 0 || seen.has(t.id)) {
        return false;
      }
      seen.add(t.id);
      const sym = ta.getOwnerSymbol(t);
      if (
        sym &&
        (sym.name === "Port" || sym.name === "Ptr" || sym.name === "Resource") &&
        isTopLevelCoreExport(host, sym)
      ) {
        return true;
      }
      if (t.isUnionType() || t.isIntersectionType()) {
        return (t.getTypes() ?? []).some(check);
      }
      if (ta.isResultType(t)) {
        const args = t.getAliasTypeArguments();
        if (args.length > 0) return args.some(check);
        const prop = host.getPropertyOfType(t, "value") ?? host.getPropertyOfType(t, "error");
        const payload = prop ? host.getDeclaredSymbolType(prop) : undefined;
        return payload !== undefined && check(payload);
      }
      return false;
    };
    return check(root);
  });

  const isOwnedMutateType = (t: Type | undefined): boolean =>
    t !== undefined && (ta.isManagedOwnedType(t) || ta.isResourceType(t) || isCorePortOrPtr(t));

  const callSigParamsCache = new Map<Node, readonly ts.ParameterDeclaration[] | null>();
  const isCallArgBorrowed = (
    call: ts.CallExpression | ts.NewExpression,
    argIndex: number,
  ): boolean => {
    const args = call.arguments ?? [];
    for (let i = 0; i <= argIndex; i++) {
      if (args[i]?.kind === SyntaxKind.SpreadElement) return false;
    }
    let sigParams = callSigParamsCache.get(call);
    if (sigParams === undefined) {
      const decl = host.checker.getResolvedSignature(call)?.declaration?.resolve();
      sigParams =
        decl && "parameters" in decl
          ? nonThisParams((decl as ts.SignatureDeclaration).parameters)
          : null;
      callSigParamsCache.set(call, sigParams);
    }
    if (!sigParams) return false;
    const param = sigParams[argIndex];
    if (!param || param.dotDotDotToken) return false;
    return borrowModeFromTypeNode(host, param.type) !== undefined;
  };

  // 1. Collect step-fuel locations across the whole managed file (skipping strict/rt & dropped tests).
  const testCallbackNodes = new Set<Node>();
  for (const tc of keptTestCalls) {
    if (tc.arguments[1]) testCallbackNodes.add(unwrapParens(tc.arguments[1]));
  }

  const scanFuel = (n: Node): void => {
    if (
      droppedTestStmts.has(n) ||
      strictTopFns.has(n as ts.FunctionDeclaration) ||
      JS_TYPE_ONLY_KINDS.has(n.kind) ||
      contractRootNodes.has(n)
    ) {
      return;
    }
    const target = mutateOpt.targets.get(n);
    if (target) {
      const fnLike = n as ts.FunctionLikeDeclaration;
      if (fnLike.body?.kind === SyntaxKind.Block) {
        const body = fnLike.body as ts.Block;
        let hasLeadReq = false;
        if (target.watchRequires) {
          const stmts = body.statements;
          let k = 0;
          while (
            k < stmts.length &&
            stmts[k]!.kind === SyntaxKind.ExpressionStatement &&
            (stmts[k] as ts.ExpressionStatement).expression.kind === SyntaxKind.StringLiteral
          ) {
            k++;
          }
          for (; k < stmts.length; k++) {
            const hit = getDirectCoreStmt(stmts[k]!);
            if (hit?.kind === "requires" && hit.call.arguments.length === 1 && !hasSpreadArg(hit.call)) {
              watchedRequiresCalls.set(hit.call, target.id);
              hasLeadReq = true;
            } else if (hit?.kind === "ensures") {
              continue;
            } else {
              break;
            }
          }
        }
        mutTargetBlocks.set(body, { id: target.id, watchRequires: hasLeadReq });
        needsMut = true;
      }
    } else if (FUNCTION_LIKE_SCOPE_KINDS.has(n.kind) && !testCallbackNodes.has(n)) {
      const fnLike = n as ts.FunctionLikeDeclaration;
      if (fnLike.kind !== SyntaxKind.Constructor && fnLike.body) {
        if (fnLike.body.kind === SyntaxKind.Block) {
          mutStepBlocks.add(fnLike.body as ts.Block);
        } else {
          mutStepExprBodies.add(fnLike.body);
        }
        needsMut = true;
      }
    } else if (LOOP_KINDS.has(n.kind)) {
      const lp = n as
        | ts.WhileStatement
        | ts.DoStatement
        | ts.ForStatement
        | ts.ForOfStatement
        | ts.ForInStatement;
      if (lp.statement.kind === SyntaxKind.Block) {
        mutStepBlocks.add(lp.statement as ts.Block);
      } else {
        mutStepNonBlockBodies.add(lp.statement);
      }
      needsMut = true;
    }
    n.forEachChild(scanFuel);
  };
  scanFuel(sf);

  // 2. Collect mutation candidates inside each target managed function / class method body.
  type RawCand =
    | {
        readonly kind: "arith";
        readonly target: EmitManagedMutateTarget;
        readonly bin: ts.BinaryExpression;
        readonly op: string;
        readonly helper: string;
        readonly assignIdent?: string;
        readonly checkNumPair?: readonly [Node, Node];
      }
    | {
        readonly kind: "cmp";
        readonly target: EmitManagedMutateTarget;
        readonly bin: ts.BinaryExpression;
        readonly op: string;
        readonly helper: string;
        readonly discObjs: readonly Node[];
      }
    | {
        readonly kind: "logic";
        readonly target: EmitManagedMutateTarget;
        readonly bin: ts.BinaryExpression;
        readonly origOp: "&&" | "||";
        readonly altOp: "&&" | "||";
        readonly directBranch: boolean;
        readonly leftNode: Node;
      }
    | {
        readonly kind: "cond";
        readonly target: EmitManagedMutateTarget;
        readonly condExpr: Node;
        readonly range: IrRange;
        readonly checkNodes: readonly Node[];
      }
    | {
        readonly kind: "lit";
        readonly target: EmitManagedMutateTarget;
        readonly node: Node;
        readonly op: string;
        readonly alt: string;
      }
    | {
        readonly kind: "del";
        readonly target: EmitManagedMutateTarget;
        readonly stmt: ts.ExpressionStatement;
        readonly exprNode: Node;
        readonly lhsNode?: Node;
        readonly ownedChecks: readonly {
          readonly node: Node;
          readonly call?: ts.CallExpression | ts.NewExpression;
          readonly argIndex?: number;
        }[];
      };

  const rawCands: RawCand[] = [];
  const typeQuerySet = new Set<Node>();
  const qType = (node: Node): void => {
    typeQuerySet.add(node);
  };

  const walkTarget = (target: EmitManagedMutateTarget, rootBody: ts.Block): void => {
    const skippedLitNodes = new Set<Node>();
    const handledNegOperands = new Set<Node>();
    let inForStepDepth = 0;

    const visit = (n: Node): void => {
      if (
        JS_TYPE_ONLY_KINDS.has(n.kind) ||
        contractRootNodes.has(n) ||
        droppedStmts.has(n) ||
        droppedTestStmts.has(n) ||
        strictTopFns.has(n as ts.FunctionDeclaration) ||
        n.kind === SyntaxKind.ImportDeclaration ||
        n.kind === SyntaxKind.ExportDeclaration ||
        n.kind === SyntaxKind.EnumDeclaration
      ) {
        return;
      }
      // Skip nested target functions (they are visited under their own target ID).
      if (n !== rootBody && mutateOpt.targets.has(n)) return;

      if (n.kind === SyntaxKind.CaseClause) {
        const cc = n as ts.CaseClause;
        skippedLitNodes.add(unwrapDirectLitTarget(cc.expression));
        for (const st of cc.statements) visit(st);
        return;
      }

      if (
        n.kind === SyntaxKind.AsExpression ||
        n.kind === SyntaxKind.SatisfiesExpression ||
        n.kind === SyntaxKind.TypeAssertionExpression
      ) {
        visit((n as ts.AsExpression).expression);
        return;
      }

      if (n.kind === SyntaxKind.VariableDeclaration || n.kind === SyntaxKind.Parameter) {
        const init = (n as ts.VariableDeclaration | ts.ParameterDeclaration).initializer;
        if (init) visit(init);
        return;
      }

      if (n.kind === SyntaxKind.PropertyAssignment || n.kind === SyntaxKind.PropertyDeclaration) {
        const prop = n as ts.PropertyAssignment | ts.PropertyDeclaration;
        if (prop.name.kind === SyntaxKind.ComputedPropertyName) {
          visit((prop.name as ts.ComputedPropertyName).expression);
        }
        if (prop.initializer) visit(prop.initializer);
        return;
      }

      if (n.kind === SyntaxKind.PropertyAccessExpression) {
        visit((n as ts.PropertyAccessExpression).expression);
        return;
      }

      if (n.kind === SyntaxKind.CallExpression || n.kind === SyntaxKind.NewExpression) {
        const call = n as ts.CallExpression;
        if (n.kind === SyntaxKind.CallExpression) {
          if (keptTestCalls.has(call) || requiresCalls.has(call) || panicCalls.has(call)) return;
          const callee = unwrapParens(call.expression);
          if (callee.kind === SyntaxKind.PropertyAccessExpression && call.arguments.length >= 1) {
            const pa = callee as ts.PropertyAccessExpression;
            if (pa.name.text === "create") {
              const recv = unwrapParens(pa.expression);
              const recvName =
                recv.kind === SyntaxKind.Identifier
                  ? (recv as ts.Identifier).text
                  : recv.kind === SyntaxKind.PropertyAccessExpression
                    ? (recv as ts.PropertyAccessExpression).name.text
                    : "";
              if (recvName === "Vec" || recvName === "Pool" || recvName === "Ring") {
                skippedLitNodes.add(unwrapDirectLitTarget(call.arguments[0]!));
              }
            }
          }
        }
        visit(call.expression);
        for (const arg of call.arguments ?? []) visit(arg);
        return;
      }

      if (n.kind === SyntaxKind.WhileStatement || n.kind === SyntaxKind.DoStatement) {
        const lp = n as ts.WhileStatement | ts.DoStatement;
        const unwrapped = unwrapDirectLitTarget(lp.expression);
        if (unwrapped.kind === SyntaxKind.TrueKeyword) {
          skippedLitNodes.add(unwrapped);
        }
        visit(lp.expression);
        visit(lp.statement);
        return;
      }

      if (n.kind === SyntaxKind.ForStatement) {
        const fs = n as ts.ForStatement;
        if (fs.initializer) visit(fs.initializer);
        if (fs.condition) visit(fs.condition);
        if (fs.incrementor) {
          inForStepDepth++;
          try {
            visit(fs.incrementor);
          } finally {
            inForStepDepth--;
          }
        }
        visit(fs.statement);
        return;
      }

      if (n.kind === SyntaxKind.ExpressionStatement) {
        const es = n as ts.ExpressionStatement;
        const expr = unwrapParens(es.expression);
        const isSpecial =
          expr.kind === SyntaxKind.StringLiteral ||
          (expr.kind === SyntaxKind.CallExpression &&
            (keptTestCalls.has(expr as ts.CallExpression) ||
              requiresCalls.has(expr as ts.CallExpression) ||
              panicCalls.has(expr as ts.CallExpression)));
        if (!isSpecial && !exprHasJsOwnershipOp(expr)) {
          let lhsNode: Node | undefined;
          let skipDel = false;
          if (expr.kind === SyntaxKind.BinaryExpression) {
            const b = expr as ts.BinaryExpression;
            const op = b.operatorToken.kind;
            if (op >= SyntaxKind.FirstAssignment && op <= SyntaxKind.LastAssignment) {
              const lhs = unwrapParens(b.left);
              if (
                lhs.kind === SyntaxKind.PropertyAccessExpression &&
                (lhs as ts.PropertyAccessExpression).name.text === "kind"
              ) {
                skipDel = true;
              } else {
                lhsNode = lhs;
                qType(lhs);
              }
            }
          }
          if (!skipDel) {
            const ownedChecks: {
              readonly node: Node;
              readonly call?: ts.CallExpression | ts.NewExpression;
              readonly argIndex?: number;
            }[] = [];
            const collectOwnedChecks = (node: Node): void => {
              if (JS_TYPE_ONLY_KINDS.has(node.kind) || FUNCTION_LIKE_SCOPE_KINDS.has(node.kind)) return;
              if (node.kind === SyntaxKind.CallExpression || node.kind === SyntaxKind.NewExpression) {
                const ce = node as ts.CallExpression | ts.NewExpression;
                const callee = unwrapParens(ce.expression);
                if (
                  node.kind === SyntaxKind.CallExpression &&
                  callee.kind === SyntaxKind.PropertyAccessExpression
                ) {
                  const pa = callee as ts.PropertyAccessExpression;
                  if (pa.name.text === "close") {
                    ownedChecks.push({ node: pa.expression });
                    qType(pa.expression);
                  }
                }
                const args = ce.arguments ?? [];
                for (let ai = 0; ai < args.length; ai++) {
                  const arg = args[ai]!;
                  ownedChecks.push({ node: arg, call: ce, argIndex: ai });
                  qType(arg);
                }
              }
              node.forEachChild(collectOwnedChecks);
            };
            collectOwnedChecks(expr);
            qType(expr);
            rawCands.push({
              kind: "del",
              target,
              stmt: es,
              exprNode: expr,
              ...(lhsNode ? { lhsNode } : {}),
              ownedChecks,
            });
          }
        }
        visit(es.expression);
        return;
      }

      if (n.kind === SyntaxKind.IfStatement) {
        const ifs = n as ts.IfStatement;
        const cond = ifs.expression;
        if (!isStaticNarrowingCheck(cond)) {
          const checkNodes: Node[] = [cond];
          pushDirectDiscObjs(cond, checkNodes);
          for (const cn of checkNodes) qType(cn);
          const sPos = sf.getLineAndCharacterOfPosition(ifs.getStart(sf));
          const ePos = sf.getLineAndCharacterOfPosition(cond.getEnd());
          rawCands.push({
            kind: "cond",
            target,
            condExpr: cond,
            range: {
              start: { line: sPos.line + 1, col: sPos.character + 1 },
              end: { line: ePos.line + 1, col: ePos.character + 1 },
            },
            checkNodes,
          });
        }
        visit(ifs.expression);
        visit(ifs.thenStatement);
        if (ifs.elseStatement) visit(ifs.elseStatement);
        return;
      }

      if (n.kind === SyntaxKind.ConditionalExpression) {
        const ce = n as ts.ConditionalExpression;
        const cond = ce.condition;
        if (!isStaticNarrowingCheck(cond)) {
          const checkNodes: Node[] = [cond];
          pushDirectDiscObjs(cond, checkNodes);
          for (const cn of checkNodes) qType(cn);
          rawCands.push({
            kind: "cond",
            target,
            condExpr: cond,
            range: rangeOfNode(sf, ce),
            checkNodes,
          });
        }
        visit(ce.condition);
        visit(ce.whenTrue);
        visit(ce.whenFalse);
        return;
      }

      if (n.kind === SyntaxKind.BinaryExpression) {
        const bin = n as ts.BinaryExpression;
        const op = bin.operatorToken.kind;
        const arith = JS_ARITH_BIN_OPS.get(op);
        if (arith) {
          if (op === SyntaxKind.PlusToken) {
            qType(bin.left);
            qType(bin.right);
            rawCands.push({
              kind: "arith",
              target,
              bin,
              op: arith.op,
              helper: arith.helper,
              checkNumPair: [bin.left, bin.right],
            });
          } else {
            rawCands.push({ kind: "arith", target, bin, op: arith.op, helper: arith.helper });
          }
        } else if (
          (op === SyntaxKind.PlusEqualsToken ||
            op === SyntaxKind.MinusEqualsToken ||
            op === SyntaxKind.AsteriskEqualsToken) &&
          unwrapParens(bin.left).kind === SyntaxKind.Identifier
        ) {
          const ident = (unwrapParens(bin.left) as ts.Identifier).text;
          const info =
            op === SyntaxKind.PlusEqualsToken
              ? { op: "+ -> -", helper: "add" }
              : op === SyntaxKind.MinusEqualsToken
                ? { op: "- -> +", helper: "sub" }
                : { op: "* -> +", helper: "mul" };
          if (op === SyntaxKind.PlusEqualsToken) {
            qType(bin.left);
            qType(bin.right);
            rawCands.push({
              kind: "arith",
              target,
              bin,
              op: info.op,
              helper: info.helper,
              assignIdent: ident,
              checkNumPair: [bin.left, bin.right],
            });
          } else {
            rawCands.push({
              kind: "arith",
              target,
              bin,
              op: info.op,
              helper: info.helper,
              assignIdent: ident,
            });
          }
        } else {
          const cmp = JS_CMP_BIN_OPS.get(op);
          if (cmp) {
            const isEq =
              op === SyntaxKind.EqualsEqualsEqualsToken ||
              op === SyntaxKind.ExclamationEqualsEqualsToken;
            if (
              !isEq ||
              (!isNullOrUndefinedExpr(bin.left) &&
                !isNullOrUndefinedExpr(bin.right) &&
                !isTypeOfExpr(bin.left) &&
                !isTypeOfExpr(bin.right))
            ) {
              const discObjs: Node[] = [];
              if (isEq) {
                pushDirectDiscObjs(bin, discObjs);
                for (const o of discObjs) qType(o);
              }
              rawCands.push({ kind: "cmp", target, bin, op: cmp.op, helper: cmp.helper, discObjs });
            }
          } else if (
            op === SyntaxKind.AmpersandAmpersandToken ||
            op === SyntaxKind.BarBarToken
          ) {
            if (!isStaticNarrowingCheck(bin.left)) {
              qType(bin.left);
              const origOp = op === SyntaxKind.AmpersandAmpersandToken ? "&&" : "||";
              const altOp = origOp === "&&" ? "||" : "&&";
              rawCands.push({
                kind: "logic",
                target,
                bin,
                origOp,
                altOp,
                directBranch: containsAwaitYieldSuperOrArgs(bin.right),
                leftNode: bin.left,
              });
            }
          }
        }
        visit(bin.left);
        visit(bin.right);
        return;
      }

      if (n.kind === SyntaxKind.PrefixUnaryExpression) {
        const pu = n as ts.PrefixUnaryExpression;
        if (
          pu.operator === SyntaxKind.MinusToken &&
          (pu.operand.kind === SyntaxKind.NumericLiteral || pu.operand.kind === SyntaxKind.BigIntLiteral)
        ) {
          if (!skippedLitNodes.has(pu) && !skippedLitNodes.has(pu.operand)) {
            const isBig = pu.operand.kind === SyntaxKind.BigIntLiteral;
            const rawStr = (pu.operand as ts.NumericLiteral | ts.BigIntLiteral).text.replace(/_/g, "");
            const isZero = isBig ? BigInt(rawStr.slice(0, -1)) === 0n : Number(rawStr) === 0;
            if (isZero || inForStepDepth === 0) {
              handledNegOperands.add(pu.operand);
              rawCands.push({
                kind: "lit",
                target,
                node: pu,
                op: isZero ? "0 -> 1" : "num -> 0",
                alt: isBig ? (isZero ? "1n" : "0n") : isZero ? "1" : "0",
              });
              return;
            }
          }
          handledNegOperands.add(pu.operand);
          return;
        }
      }

      if (
        (n.kind === SyntaxKind.NumericLiteral || n.kind === SyntaxKind.BigIntLiteral) &&
        !handledNegOperands.has(n) &&
        !skippedLitNodes.has(n)
      ) {
        const isBig = n.kind === SyntaxKind.BigIntLiteral;
        const rawStr = (n as ts.NumericLiteral | ts.BigIntLiteral).text.replace(/_/g, "");
        const isFiniteVal = isBig ? true : Number.isFinite(Number(rawStr));
        if (isFiniteVal) {
          const isZero = isBig ? BigInt(rawStr.slice(0, -1)) === 0n : Number(rawStr) === 0;
          if (isZero || inForStepDepth === 0) {
            rawCands.push({
              kind: "lit",
              target,
              node: n,
              op: isZero ? "0 -> 1" : "num -> 0",
              alt: isBig ? (isZero ? "1n" : "0n") : isZero ? "1" : "0",
            });
          }
        }
        return;
      }

      if (
        (n.kind === SyntaxKind.TrueKeyword || n.kind === SyntaxKind.FalseKeyword) &&
        !skippedLitNodes.has(n)
      ) {
        const isTrue = n.kind === SyntaxKind.TrueKeyword;
        rawCands.push({
          kind: "lit",
          target,
          node: n,
          op: isTrue ? "true -> false" : "false -> true",
          alt: isTrue ? "false" : "true",
        });
        return;
      }

      if (FUNCTION_LIKE_SCOPE_KINDS.has(n.kind)) {
        const fnLike = n as ts.FunctionLikeDeclaration;
        for (const p of fnLike.parameters) {
          if (p.initializer) visit(p.initializer);
        }
        if (fnLike.body) visit(fnLike.body);
        return;
      }

      n.forEachChild(visit);
    };

    visit(rootBody);
  };

  for (const [node, target] of mutateOpt.targets) {
    const fnLike = node as ts.FunctionLikeDeclaration;
    if (fnLike.body?.kind === SyntaxKind.Block) {
      walkTarget(target, fnLike.body as ts.Block);
    }
  }

  // 3. Single batch type query for all managed mutation guards.
  const typeByNode = new Map<Node, Type | undefined>();
  if (typeQuerySet.size > 0) {
    const qNodes = [...typeQuerySet];
    const { types } = host.batchGetTypes(qNodes);
    for (let i = 0; i < qNodes.length; i++) {
      typeByNode.set(qNodes[i]!, types[i]);
    }
  }

  const addManagedMutant = (
    target: EmitManagedMutateTarget,
    op: string,
    range: IrRange,
    isDeleteStmt = false,
  ): number | undefined => {
    if (mutateOpt.isSuppressed?.(canonFile, range.start.line, op)) return undefined;
    const id = mutateOpt.mutants.length + 1;
    mutateOpt.mutants.push({
      id,
      fnId: target.id,
      fn: target.name,
      sourceName: target.sourceName,
      file: canonFile,
      op,
      range,
      isDeleteStmt,
    });
    needsMut = true;
    return id;
  };

  for (const c of rawCands) {
    switch (c.kind) {
      case "arith": {
        if (c.checkNumPair) {
          const lt = typeByNode.get(c.checkNumPair[0]);
          const rt = typeByNode.get(c.checkNumPair[1]);
          const ok =
            (isPureNumericJsType(lt) && isPureNumericJsType(rt)) ||
            (isPureBigIntJsType(lt) && isPureBigIntJsType(rt));
          if (!ok) break;
        }
        const id = addManagedMutant(c.target, c.op, rangeOfNode(sf, c.bin));
        if (id !== undefined) {
          mutBinRewrites.set(
            c.bin,
            c.assignIdent !== undefined
              ? { id, kind: "assignHelper", helper: c.helper, ident: c.assignIdent }
              : { id, kind: "helper", helper: c.helper },
          );
        }
        break;
      }
      case "cmp": {
        if (c.discObjs.some((o) => isUnionOrNullishJsType(typeByNode.get(o)))) break;
        const id = addManagedMutant(c.target, c.op, rangeOfNode(sf, c.bin));
        if (id !== undefined) {
          mutBinRewrites.set(c.bin, { id, kind: "helper", helper: c.helper });
        }
        break;
      }
      case "logic": {
        if (isUnionOrNullishJsType(typeByNode.get(c.leftNode))) break;
        const id = addManagedMutant(c.target, `${c.origOp} -> ${c.altOp}`, rangeOfNode(sf, c.bin));
        if (id !== undefined) {
          mutBinRewrites.set(c.bin, {
            id,
            kind: "logic",
            origOp: c.origOp,
            altOp: c.altOp,
            directBranch: c.directBranch,
          });
        }
        break;
      }
      case "cond": {
        if (c.checkNodes.some((n) => isUnionOrNullishJsType(typeByNode.get(n)))) break;
        const id = addManagedMutant(c.target, "cond -> !cond", c.range);
        if (id !== undefined) {
          mutCondWraps.set(c.condExpr, id);
        }
        break;
      }
      case "lit": {
        const id = addManagedMutant(c.target, c.op, rangeOfNode(sf, c.node));
        if (id !== undefined) {
          mutLitRewrites.set(c.node, { id, alt: c.alt });
        }
        break;
      }
      case "del": {
        const et = typeByNode.get(c.exprNode);
        if (et && ((et.flags & TypeFlags.Never) !== 0 || isOwnedMutateType(et))) break;
        if (c.lhsNode) {
          const lt = typeByNode.get(c.lhsNode);
          if (
            isUnionOrNullishJsType(lt) ||
            isOwnedMutateType(lt) ||
            (lt && ta.hasCapabilityMarker(lt))
          ) {
            break;
          }
        }
        if (
          c.ownedChecks.some(
            (chk) =>
              isOwnedMutateType(typeByNode.get(chk.node)) &&
              !(chk.call !== undefined && isCallArgBorrowed(chk.call, chk.argIndex!)),
          )
        ) {
          break;
        }
        const id = addManagedMutant(c.target, "delete-stmt", rangeOfNode(sf, c.stmt), true);
        if (id !== undefined) {
          mutStmtDeletes.set(c.stmt, id);
        }
        break;
      }
    }
  }

  return {
    needsMut,
    mutTargetBlocks,
    mutStepBlocks,
    mutStepNonBlockBodies,
    mutStepExprBodies,
    watchedRequiresCalls,
    mutBinRewrites,
    mutLitRewrites,
    mutCondWraps,
    mutStmtDeletes,
  };
}
