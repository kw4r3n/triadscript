// Shared interfaces, constants, and AST/type predicates for managed-ownership*.ts.
import {
  isPrimitiveLiteralExpr,
  unwrapParentParens,
  unwrapParens,
  unwrapTransparentExpr,
} from "./ast-utils.ts";
import type { ParsedFnSig, StrictCheckContext } from "./strict-context.ts";
import { SyntaxKind, getOwnerSymbol, type Node, type Type, type ts } from "./ts-host.ts";
import type { getVarianceAnalyzer } from "./variance.ts";

export const MANAGED_CONTAINER_MUTATORS = new Set([
  "push",
  "unshift",
  "splice",
  "fill",
  "set",
  "add",
  "concat",
  "with",
  "toSpliced",
]);

export interface ManagedLocal {
  readonly symId: number;
  readonly name: string;
  readonly fnDepth: number;
  readonly owned: boolean;
  readonly resource: boolean;
  readonly slice: boolean;
  readonly borrow: "ref" | "mut" | undefined;
}

export interface ManagedPlace {
  readonly symId: number;
  readonly name: string;
  readonly path: readonly string[];
  readonly slice: boolean;
  readonly sliceAnchor?: Node;
  readonly borrow: "ref" | "mut" | undefined;
}

export interface ManagedCallUse {
  readonly symId: number;
  readonly name: string;
  readonly mode: "ref" | "mut" | "move";
  readonly node: Node;
  readonly path: readonly string[];
  readonly slice: boolean;
  readonly argIndex: number;
  readonly sliceAnchor?: Node;
}

export interface SliceCallInfo {
  readonly call: ts.CallExpression;
  readonly recvExpr: Node;
  readonly nameNode: Node;
  readonly method: "borrowSlice" | "borrow";
  readonly isSlice: boolean;
}

export const SIGNATURE_DECL_KINDS = new Set<SyntaxKind>([
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.FunctionExpression,
  SyntaxKind.ArrowFunction,
  SyntaxKind.MethodDeclaration,
  SyntaxKind.MethodSignature,
  SyntaxKind.CallSignature,
  SyntaxKind.Constructor,
  SyntaxKind.ConstructSignature,
  SyntaxKind.FunctionType,
  SyntaxKind.ConstructorType,
]);

export interface ManagedOwnershipHost {
  readonly ctx: StrictCheckContext;
  readonly va: ReturnType<typeof getVarianceAnalyzer>;
  readonly isOwnedType: (type: Type) => boolean;
  readonly locals: Map<number, ManagedLocal>;
  readonly contextualBorrowsCache: Map<
    ts.FunctionLikeDeclaration,
    readonly ("ref" | "mut" | undefined)[] | undefined
  >;
  emit(code: string, node: Node, message: string, data?: Record<string, unknown>): void;
  isOwnedTypeNode(tn: ts.TypeNode): boolean;
  exprIsOwned(node: Node): boolean;
  symIdOf(node: Node): number | undefined;
  isSymbolDisposeKey(expr: Node): boolean;
  borrowRootsOf(
    node: Node,
  ): readonly { readonly symId: number; readonly name: string; readonly borrow: "ref" | "mut" | undefined }[];
  borrowRootOf(
    node: Node,
  ): { readonly symId: number; readonly name: string; readonly borrow: "ref" | "mut" | undefined } | undefined;
  checkMutOwnedStructInvariance(
    callNode: ts.CallExpression | ts.NewExpression,
    argIndex: number,
    argExpr: Node,
  ): void;
  resolveStrictCallee(
    call: ts.CallExpression,
  ): { readonly fn: ts.FunctionDeclaration; readonly sig: ParsedFnSig } | undefined;
  sliceCallInfo(node: Node): SliceCallInfo | undefined;
  placeOf(node: Node, sliceAnchor?: Node): ManagedPlace | undefined;
  nonParenParent(node: Node): Node | undefined;
  walkNode(node: Node, fnDepth: number, minCaptureDepth: number): void;
  checkWriteTarget(target: Node, rhs?: Node): void;
  checkNoBorrowEscapeValue(expr: Node, allowUsingResource?: boolean): void;
}

/** Visits every value-producing branch of `node` (unwrapping parens/satisfies/as/!, comma RHS, `? :`, `??`/`&&`/`||`, and `=`). */
export function forEachValueBranch(node: Node, cb: (leaf: Node) => void): void {
  const inner = unwrapTransparentExpr(node);
  if (inner.kind === SyntaxKind.ConditionalExpression) {
    const ce = inner as ts.ConditionalExpression;
    forEachValueBranch(ce.whenTrue, cb);
    forEachValueBranch(ce.whenFalse, cb);
    return;
  }
  if (inner.kind === SyntaxKind.BinaryExpression) {
    const bin = inner as ts.BinaryExpression;
    const op = bin.operatorToken.kind;
    if (op === SyntaxKind.CommaToken) {
      forEachValueBranch(bin.right, cb);
      return;
    }
    if (op === SyntaxKind.EqualsToken) {
      forEachValueBranch(bin.left, cb);
      forEachValueBranch(bin.right, cb);
      return;
    }
    if (
      op === SyntaxKind.QuestionQuestionToken ||
      op === SyntaxKind.AmpersandAmpersandToken ||
      op === SyntaxKind.BarBarToken
    ) {
      forEachValueBranch(bin.left, cb);
      forEachValueBranch(bin.right, cb);
      return;
    }
  }
  cb(inner);
}

export function mergeBorrowModes(
  a: "ref" | "mut" | undefined,
  b: "ref" | "mut" | undefined,
): "ref" | "mut" | undefined {
  if (a === "mut" || b === "mut") return "mut";
  if (a === "ref" || b === "ref") return "ref";
  return undefined;
}

export function mergeParamBorrowLists(
  a: readonly ("ref" | "mut" | undefined)[],
  b: readonly ("ref" | "mut" | undefined)[],
): readonly ("ref" | "mut" | undefined)[] {
  const len = Math.max(a.length, b.length);
  if (len === 0) return [];
  const out: ("ref" | "mut" | undefined)[] = [];
  for (let i = 0; i < len; i++) {
    out.push(mergeBorrowModes(a[i], b[i]));
  }
  return out;
}

export function isManagedCollectionTsType(ctx: StrictCheckContext, type: Type): boolean {
  if (type.isUnionType()) {
    return ctx.host.getTypesOf(type).some((m) => isManagedCollectionTsType(ctx, m));
  }
  const sym = getOwnerSymbol(type);
  if (!sym) return false;
  if (ctx.host.isPureDefaultLibrarySymbol(sym)) {
    return (
      sym.name === "Array" ||
      sym.name === "ReadonlyArray" ||
      sym.name === "Map" ||
      sym.name === "Set" ||
      sym.name === "WeakMap" ||
      sym.name === "WeakSet"
    );
  }
  return false;
}

export function isSyncExemptCallback(ctx: StrictCheckContext, fnNode: Node): boolean {
  const cur = unwrapParentParens(fnNode);
  const parent = cur.parent;
  if (parent?.kind !== SyntaxKind.CallExpression) return false;
  const call = parent as ts.CallExpression;
  const callee = unwrapParens(call.expression);
  // 1. `ensures((r) => ...)`
  if (
    call.arguments[0] === cur &&
    (callee.kind === SyntaxKind.Identifier || callee.kind === SyntaxKind.PropertyAccessExpression) &&
    ctx.resolveCoreName(callee) === "ensures"
  ) {
    return true;
  }
  // 2. `t.traps(code, () => ...)`, `t.withAllocBudget(opts, () => ...)` (arg 1), and `t.forAll((...) => ...)` (arg 0) on `@kw4r3n/triad-core` `Test` (synchronous callbacks)
  if (callee.kind === SyntaxKind.PropertyAccessExpression) {
    const mName = (callee as ts.PropertyAccessExpression).name.text;
    const isTestSyncCb =
      (call.arguments[1] === cur && (mName === "traps" || mName === "withAllocBudget")) ||
      (call.arguments[0] === cur && mName === "forAll");
    if (isTestSyncCb) {
      const recvTy = ctx.host.getTypeAtLocation(unwrapParens((callee as ts.PropertyAccessExpression).expression));
      if (recvTy !== undefined && ctx.ta.isTriadTestType(recvTy)) {
        return true;
      }
    }
  }
  return false;
}

export function isPrimitiveValueExpr(node: Node): boolean {
  if (isPrimitiveLiteralExpr(node)) return true;
  switch (node.kind) {
    case SyntaxKind.RegularExpressionLiteral:
    case SyntaxKind.PrefixUnaryExpression:
    case SyntaxKind.PostfixUnaryExpression:
    case SyntaxKind.TypeOfExpression:
    case SyntaxKind.VoidExpression:
    case SyntaxKind.DeleteExpression:
    case SyntaxKind.ArrowFunction:
    case SyntaxKind.FunctionExpression:
    case SyntaxKind.ClassExpression:
    case SyntaxKind.ArrayLiteralExpression:
    case SyntaxKind.ObjectLiteralExpression:
      return true;
    case SyntaxKind.BinaryExpression: {
      const op = (node as ts.BinaryExpression).operatorToken.kind;
      return op < SyntaxKind.FirstAssignment || op > SyntaxKind.LastAssignment;
    }
    default:
      return false;
  }
}

export function callHasOptionalChain(call: ts.CallExpression): boolean {
  if (call.questionDotToken !== undefined) return true;
  // Do not unwrap ParenthesizedExpression: parentheses terminate JS optional chains (`(a?.b).c()`).
  let cur: Node = call.expression;
  while (true) {
    if (cur.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = cur as ts.PropertyAccessExpression;
      if (pa.questionDotToken !== undefined) return true;
      cur = pa.expression;
    } else if (cur.kind === SyntaxKind.ElementAccessExpression) {
      const ea = cur as ts.ElementAccessExpression;
      if (ea.questionDotToken !== undefined) return true;
      cur = ea.expression;
    } else if (cur.kind === SyntaxKind.CallExpression) {
      const ce = cur as ts.CallExpression;
      if (ce.questionDotToken !== undefined) return true;
      cur = ce.expression;
    } else {
      return false;
    }
  }
}
