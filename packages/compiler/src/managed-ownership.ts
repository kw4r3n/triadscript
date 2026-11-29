// Stage 2A-2: Managed-layer local boundary ownership & borrowing checks.
// Enforces E3007 (no storing owned values in managed containers or capturing in closures)
// and local E3004/E3005/E3006/E3008 + T013 slice overlap checks at strict/rt call sites and Ref/Mut uses.
// Managed use-after-move / use-after-dispose is intentionally left to runtime T008 traps.
import {
  FUNCTION_LIKE_SCOPE_KINDS,
  TYPE_ONLY_NODE_KINDS,
  borrowModeFromTypeNode,
  extractStringLiteralKeys,
  getCoreTypeAliasName,
  getStaticObjectLitPropKey,
  getStaticStringLiteral,
  isAsyncFn,
  isDeclarationOrMemberName,
  isParameterProperty,
  isTopLevelCoreExport,
  nonThisParams,
  rangeOfOffsets,
  unwrapParentParens,
  unwrapParens,
} from "./ast-utils.ts";
import {
  getFunctionDeclLayer,
  getSourceFileOf,
  type ParsedFnSig,
  type StrictCheckContext,
} from "./strict-context.ts";
import { collectSliceOverlapGroups, pathsOverlap } from "./strict-ownership.ts";
import { parseFnSig } from "./strict-resolve.ts";
import {
  formatStrictType,
  isBorrowableStrictType,
  isCopyStrictType,
  isOwnedStrictType,
  isValidRtAudioStateStrictType,
  type StrictType,
} from "./strict-types.ts";
import { getVarianceAnalyzer } from "./variance.ts";
import {
  NodeFlags,
  SignatureKind,
  SyntaxKind,
  TypeFlags,
  getOwnerSymbol,
  safeRealpath,
  type Node,
  type TsSymbol,
  type Type,
  type ts,
} from "./ts-host.ts";

const DIRECT_OWNED_CORE_NAMES = new Set([
  "Vec",
  "Pool",
  "Arena",
  "RingTx",
  "RingRx",
  "CHandle",
  "RtAudioBox",
]);

const MANAGED_CONTAINER_MUTATORS = new Set([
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

const REF_MUTATING_METHODS = new Set([
  "set",
  "fill",
  "copyFrom",
  "push",
  "tryPush",
  "reserve",
  "pop",
  "swapRemove",
  "extendFromSlice",
  "clear",
  "insert",
  "remove",
  "alloc",
  "mark",
  "rewind",
  "reset",
  "dispose",
  "free",
  "render",
]);

interface ManagedLocal {
  readonly symId: number;
  readonly name: string;
  readonly fnDepth: number;
  readonly owned: boolean;
  readonly resource: boolean;
  readonly slice: boolean;
  readonly borrow: "ref" | "mut" | undefined;
}

interface ManagedPlace {
  readonly symId: number;
  readonly name: string;
  readonly path: readonly string[];
  readonly slice: boolean;
  readonly sliceAnchor?: Node;
  readonly borrow: "ref" | "mut" | undefined;
}

interface ManagedCallUse {
  readonly symId: number;
  readonly name: string;
  readonly mode: "ref" | "mut" | "move";
  readonly node: Node;
  readonly path: readonly string[];
  readonly slice: boolean;
  readonly argIndex: number;
  readonly sliceAnchor?: Node;
}

interface TypeParamEnvEntry {
  readonly tn: ts.TypeNode;
  readonly env: TypeParamEnv;
}
type TypeParamEnv = ReadonlyMap<number, TypeParamEnvEntry>;

type CtxPathStep =
  | { readonly k: "prop"; readonly name: string }
  | { readonly k: "elem"; readonly index: number }
  | { readonly k: "ret" };

const EMPTY_TPARAM_ENV: TypeParamEnv = new Map();
const EMPTY_SEEN_SYMS: ReadonlySet<number> = new Set();

const SIGNATURE_DECL_KINDS = new Set<SyntaxKind>([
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

const UNWRAP_UTIL_TYPE_NAMES = new Set(["Readonly", "Partial", "Required", "Pick", "Omit"]);

function isOwnedStructTsType(ctx: StrictCheckContext, type: Type): boolean {
  if (type.isUnionType()) {
    return (type.getTypes() ?? []).some((m) => isOwnedStructTsType(ctx, m));
  }
  return ctx.ta.isOwnedStructType(type);
}

function isDirectOwnedTsType(ctx: StrictCheckContext, type: Type): boolean {
  const ownerSym = getOwnerSymbol(type);
  if (ownerSym && DIRECT_OWNED_CORE_NAMES.has(ownerSym.name) && ctx.isTopLevelCoreExport(ownerSym)) {
    return true;
  }
  return ctx.ta.isOwnedStructType(type);
}

function isResourceTsType(ctx: StrictCheckContext, type: Type): boolean {
  if (type.isUnionType()) {
    return (type.getTypes() ?? []).some((m) => isResourceTsType(ctx, m));
  }
  const ownerSym = getOwnerSymbol(type);
  return ownerSym !== undefined && ownerSym.name === "Resource" && ctx.isTopLevelCoreExport(ownerSym);
}

function isDirectSliceTsType(ctx: StrictCheckContext, type: Type): boolean {
  const ownerSym = getOwnerSymbol(type);
  return ownerSym !== undefined && ownerSym.name === "Slice" && ctx.isTopLevelCoreExport(ownerSym);
}

function containsBareSliceTsType(
  ctx: StrictCheckContext,
  type: Type,
  seen = new Set<number>(),
): boolean {
  if (seen.has(type.id)) return false;
  seen.add(type.id);
  if (isDirectSliceTsType(ctx, type)) return true;
  if (type.isUnionType() || type.isIntersectionType()) {
    return (type.getTypes() ?? []).some((m) => containsBareSliceTsType(ctx, m, seen));
  }
  if ((type.flags & TypeFlags.TypeParameter) !== 0) {
    const base = ctx.host.checker.getBaseConstraintOfType(type);
    return base !== undefined && containsBareSliceTsType(ctx, base, seen);
  }
  if ((type.flags & TypeFlags.Object) === 0) return false;
  const ownerSym = getOwnerSymbol(type);
  if (ownerSym && ctx.isTopLevelCoreExport(ownerSym)) {
    // Vec extends Slice but is Owned, not a bare Slice borrow; other @triad/core wrappers only check type args if Result.
    return false;
  }
  const aliasSym = type.getAliasSymbol();
  if (aliasSym && aliasSym.name === "Result" && ctx.isTopLevelCoreExport(aliasSym)) {
    return type.getAliasTypeArguments().some((a) => containsBareSliceTsType(ctx, a, seen));
  }
  if (ctx.host.checker.isTupleType(type) || ctx.host.checker.isArrayType(type)) {
    return type.isTypeReference()
      ? ctx.host.getTypeArguments(type).some((a) => a !== undefined && containsBareSliceTsType(ctx, a, seen))
      : false;
  }
  if (ownerSym && ctx.host.isPureDefaultLibrarySymbol(ownerSym)) {
    if (type.isTypeReference()) {
      return ctx.host.getTypeArguments(type).some((a) => a !== undefined && containsBareSliceTsType(ctx, a, seen));
    }
    const aliasArgs = type.getAliasTypeArguments();
    if (aliasArgs.length > 0 && aliasArgs.some((a) => containsBareSliceTsType(ctx, a, seen))) {
      return true;
    }
    return ctx.host.checker
      .getIndexInfosOfType(type)
      .some((idx) => containsBareSliceTsType(ctx, idx.valueType, seen));
  }
  if (
    ctx.host.checker.getSignaturesOfType(type, SignatureKind.Call).length > 0 ||
    ctx.host.checker.getSignaturesOfType(type, SignatureKind.Construct).length > 0
  ) {
    return false;
  }
  for (const prop of ctx.host.checker.getPropertiesOfType(type)) {
    const pt = ctx.host.getDeclaredSymbolType(prop);
    if (pt && containsBareSliceTsType(ctx, pt, seen)) return true;
  }
  for (const idx of ctx.host.checker.getIndexInfosOfType(type)) {
    if (containsBareSliceTsType(ctx, idx.valueType, seen)) return true;
  }
  return false;
}

/** True iff `type` is one of the allowed inner types for `Ref<T>`/`Mut<T>`: Slice, Vec, Pool, Arena, RingTx, RingRx, CHandle, RtAudioBox, or OwnedStruct. */
function isBorrowableManagedTsType(ctx: StrictCheckContext, type: Type): boolean {
  if (ctx.host.isErrorType(type)) return true;
  if (type.isUnionType()) return false;
  if (isDirectOwnedTsType(ctx, type)) return true;
  return isDirectSliceTsType(ctx, type);
}

/** Unwraps expression wrappers that preserve runtime value identity (`(...)`, `satisfies`, `as`, `<T>`, `!`). */
function unwrapTransparentExpr(node: Node): Node {
  let cur = node;
  while (true) {
    if (cur.kind === SyntaxKind.ParenthesizedExpression) {
      cur = (cur as ts.ParenthesizedExpression).expression;
    } else if (cur.kind === SyntaxKind.SatisfiesExpression) {
      cur = (cur as ts.SatisfiesExpression).expression;
    } else if (cur.kind === SyntaxKind.AsExpression) {
      cur = (cur as ts.AsExpression).expression;
    } else if (cur.kind === SyntaxKind.TypeAssertionExpression) {
      cur = (cur as ts.TypeAssertion).expression;
    } else if (cur.kind === SyntaxKind.NonNullExpression) {
      cur = (cur as ts.NonNullExpression).expression;
    } else {
      return cur;
    }
  }
}

/** Visits every value-producing branch of `node` (unwrapping parens/satisfies/as/!, comma RHS, `? :`, `??`/`&&`/`||`, and `=`). */
function forEachValueBranch(node: Node, cb: (leaf: Node) => void): void {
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

function mergeBorrowModes(
  a: "ref" | "mut" | undefined,
  b: "ref" | "mut" | undefined,
): "ref" | "mut" | undefined {
  if (a === "mut" || b === "mut") return "mut";
  if (a === "ref" || b === "ref") return "ref";
  return undefined;
}

function mergeParamBorrowLists(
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

/** Builds a cached per-host predicate: true iff `type` is an owned strict/rt native type (Vec, Pool, Arena, OwnedStruct, or Result/Option containing one). */
function makeManagedOwnedTypePredicate(ctx: StrictCheckContext): (type: Type) => boolean {
  return ctx.host.makeCachedTypePredicate((root, seen, cache) => {
    const check = (t: Type): boolean => {
      const hit = cache.get(t.id);
      if (hit !== undefined) return hit;
      if (seen.has(t.id)) return false;
      seen.add(t.id);
      if ((t.flags & (TypeFlags.Object | TypeFlags.UnionOrIntersection)) === 0) return false;
      if (isDirectOwnedTsType(ctx, t)) return true;
      if (t.isUnionType() || t.isIntersectionType()) {
        return (t.getTypes() ?? []).some(check);
      }
      // Check Result<Owned, E> alias or narrowed `{ kind: "ok"; value: Owned }` / `{ kind: "err"; error: Owned }`.
      const aliasSym = t.getAliasSymbol();
      if (aliasSym && aliasSym.name === "Result" && ctx.isTopLevelCoreExport(aliasSym)) {
        return t.getAliasTypeArguments().some(check);
      }
      if ((t.flags & TypeFlags.Object) !== 0) {
        const kindProp = ctx.host.getPropertyOfType(t, "kind");
        if (kindProp) {
          const kindTy = ctx.host.getDeclaredSymbolType(kindProp);
          if (kindTy?.isStringLiteralType() && (kindTy.value === "ok" || kindTy.value === "err")) {
            const payloadName = kindTy.value === "ok" ? "value" : "error";
            const payloadProp = ctx.host.getPropertyOfType(t, payloadName);
            if (payloadProp) {
              const payloadTy = ctx.host.getDeclaredSymbolType(payloadProp);
              if (payloadTy && check(payloadTy)) return true;
            }
          }
        }
      }
      return false;
    };
    return check(root);
  });
}

function isManagedCollectionTsType(ctx: StrictCheckContext, type: Type): boolean {
  if (type.isUnionType()) {
    return (type.getTypes() ?? []).some((m) => isManagedCollectionTsType(ctx, m));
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

function isSyncExemptCallback(ctx: StrictCheckContext, fnNode: Node): boolean {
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
  // 2. `t.traps(code, () => ...)`, `t.withAllocBudget(opts, () => ...)` (arg 1), and `t.forAll((...) => ...)` (arg 0) on `@triad/core` `Test` (synchronous callbacks)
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

class ManagedOwnershipChecker {
  private readonly ctx: StrictCheckContext;
  private readonly va: ReturnType<typeof getVarianceAnalyzer>;
  private readonly isOwnedType: (type: Type) => boolean;
  private readonly strictTopSet: ReadonlySet<Node>;
  private readonly locals = new Map<number, ManagedLocal>();
  private readonly reportedCapture = new Set<string>();

  constructor(ctx: StrictCheckContext, strictTopFns: readonly ts.FunctionDeclaration[]) {
    this.ctx = ctx;
    this.va = getVarianceAnalyzer(ctx.host);
    this.isOwnedType = makeManagedOwnedTypePredicate(ctx);
    this.strictTopSet = new Set<Node>(strictTopFns);
  }

  private emit(code: string, node: Node, message: string, data?: Record<string, unknown>): void {
    this.ctx.emitStrict(code, node, message, data);
  }

  private isOwnedTypeNode(tn: ts.TypeNode): boolean {
    const t = this.ctx.host.getTypeFromTypeNode(tn);
    return t !== undefined && this.isOwnedType(t);
  }

  private exprIsOwned(node: Node): boolean {
    const t = this.ctx.host.getTypeAtLocation(unwrapParens(node));
    return t !== undefined && this.isOwnedType(t);
  }

  private containsOwnedPayload(type: Type, seen = new Set<number>()): boolean {
    if (seen.has(type.id)) return false;
    seen.add(type.id);
    if (this.isOwnedType(type)) return true;
    if (type.isUnionType() || type.isIntersectionType()) {
      return (type.getTypes() ?? []).some((m) => this.containsOwnedPayload(m, seen));
    }
    if ((type.flags & TypeFlags.Object) === 0) return false;
    const ownerSym = getOwnerSymbol(type);
    if (ownerSym && this.ctx.isTopLevelCoreExport(ownerSym)) return false;
    if (ownerSym && this.ctx.host.isPureDefaultLibrarySymbol(ownerSym)) {
      if (type.isTypeReference()) {
        return this.ctx.host.getTypeArguments(type).some((a) => a !== undefined && this.containsOwnedPayload(a, seen));
      }
      return false;
    }
    if (this.ctx.host.checker.isTupleType(type) || this.ctx.host.checker.isArrayType(type)) {
      return type.isTypeReference()
        ? this.ctx.host.getTypeArguments(type).some((a) => a !== undefined && this.containsOwnedPayload(a, seen))
        : false;
    }
    if (
      this.ctx.host.checker.getSignaturesOfType(type, SignatureKind.Call).length > 0 ||
      this.ctx.host.checker.getSignaturesOfType(type, SignatureKind.Construct).length > 0
    ) {
      return false;
    }
    for (const prop of this.ctx.host.checker.getPropertiesOfType(type)) {
      const pt = this.ctx.host.getDeclaredSymbolType(prop);
      if (pt && this.containsOwnedPayload(pt, seen)) return true;
    }
    return false;
  }

  private isResourceWithOwnedPayload(type: Type): boolean {
    if (type.isUnionType()) {
      return (type.getTypes() ?? []).some((m) => this.isResourceWithOwnedPayload(m));
    }
    if (!isResourceTsType(this.ctx, type)) return false;
    if (type.isTypeReference()) {
      const arg0 = this.ctx.host.getTypeArguments(type)[0];
      if (arg0 && this.containsOwnedPayload(arg0)) return true;
    }
    const getProp = this.ctx.host.getPropertyOfType(type, "get");
    const getTy = getProp ? this.ctx.host.getDeclaredSymbolType(getProp) : undefined;
    if (getTy) {
      for (const sig of this.ctx.host.checker.getSignaturesOfType(getTy, SignatureKind.Call)) {
        const ret = this.ctx.host.checker.getReturnTypeOfSignature(sig);
        if (ret && this.containsOwnedPayload(ret)) return true;
      }
    }
    return false;
  }

  private symIdOf(node: Node): number | undefined {
    const sym = this.ctx.resolveSymbol(node);
    return sym?.id;
  }

  private staticOrLiteralKeyOf(expr: Node): string | undefined {
    const lit = getStaticStringLiteral(expr);
    if (lit !== undefined) return lit;
    const ty = this.ctx.host.getTypeAtLocation(unwrapParens(expr));
    return ty?.isStringLiteralType() ? ty.value : undefined;
  }

  private memberAccessOf(
    node: Node,
    allowOptional = false,
  ): { readonly base: Node; readonly key: string; readonly keyNode: Node } | undefined {
    const mem = this.memberKeysOf(node, allowOptional);
    if (!mem || mem.keys.length !== 1) return undefined;
    return { base: mem.base, key: mem.keys[0]!, keyNode: mem.keyNode };
  }

  private memberKeysOf(
    node: Node,
    allowOptional = false,
  ): { readonly base: Node; readonly keys: readonly string[]; readonly keyNode: Node } | undefined {
    const inner = unwrapTransparentExpr(node);
    if (inner.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = inner as ts.PropertyAccessExpression;
      if (!allowOptional && pa.questionDotToken) return undefined;
      return { base: pa.expression, keys: [pa.name.text], keyNode: pa.name };
    }
    if (inner.kind === SyntaxKind.ElementAccessExpression) {
      const ea = inner as ts.ElementAccessExpression;
      if (!allowOptional && ea.questionDotToken) return undefined;
      const keys = extractStringLiteralKeys(this.ctx.host, ea.argumentExpression);
      if (!keys) return undefined;
      return { base: ea.expression, keys, keyNode: ea.argumentExpression };
    }
    return undefined;
  }

  private isSymbolDisposeKey(expr: Node): boolean {
    const inner = unwrapTransparentExpr(expr);
    if (inner.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = inner as ts.PropertyAccessExpression;
      const base = unwrapTransparentExpr(pa.expression);
      if (
        base.kind === SyntaxKind.Identifier &&
        (base as ts.Identifier).text === "Symbol" &&
        (pa.name.text === "dispose" || pa.name.text === "asyncDispose")
      ) {
        return true;
      }
    } else if (inner.kind === SyntaxKind.ElementAccessExpression) {
      const ea = inner as ts.ElementAccessExpression;
      const base = unwrapTransparentExpr(ea.expression);
      const key = this.staticOrLiteralKeyOf(ea.argumentExpression);
      if (
        base.kind === SyntaxKind.Identifier &&
        (base as ts.Identifier).text === "Symbol" &&
        (key === "dispose" || key === "asyncDispose")
      ) {
        return true;
      }
    }
    const ty = this.ctx.host.getTypeAtLocation(inner);
    if (!ty) return false;
    const hasSym = (t: Type): boolean =>
      (t.flags & TypeFlags.ESSymbolLike) !== 0 ||
      (t.isUnionType() && (t.getTypes() ?? []).some(hasSym));
    return hasSym(ty);
  }

  private borrowRootsOf(
    node: Node,
  ): readonly { readonly symId: number; readonly name: string; readonly borrow: "ref" | "mut" | undefined }[] {
    if (this.locals.size === 0) return [];
    const out: { readonly symId: number; readonly name: string; readonly borrow: "ref" | "mut" | undefined }[] = [];
    const seen = new Set<number>();
    const collect = (expr: Node): void => {
      forEachValueBranch(expr, (inner) => {
        if (inner.kind === SyntaxKind.Identifier) {
          const symId = this.symIdOf(inner);
          if (symId === undefined || seen.has(symId)) return;
          const loc = this.locals.get(symId);
          if (loc) {
            seen.add(symId);
            out.push({ symId, name: loc.name, borrow: loc.borrow });
          }
          return;
        }
        if (inner.kind === SyntaxKind.PropertyAccessExpression) {
          collect((inner as ts.PropertyAccessExpression).expression);
          return;
        }
        if (inner.kind === SyntaxKind.ElementAccessExpression) {
          collect((inner as ts.ElementAccessExpression).expression);
          return;
        }
        const sc = this.sliceCallInfo(inner);
        if (sc) collect(sc.recvExpr);
      });
    };
    collect(node);
    return out;
  }

  private borrowRootOf(
    node: Node,
  ): { readonly symId: number; readonly name: string; readonly borrow: "ref" | "mut" | undefined } | undefined {
    const roots = this.borrowRootsOf(node);
    return roots.find((r) => r.borrow === "ref") ?? roots.find((r) => r.borrow === "mut") ?? roots[0];
  }

  private checkMutOwnedStructInvariance(
    callNode: ts.CallExpression | ts.NewExpression,
    argIndex: number,
    argExpr: Node,
  ): void {
    const sig = this.ctx.host.checker.getResolvedSignature(callNode);
    if (!sig) return;
    const paramTy = this.ctx.host.checker.getParameterType(sig, argIndex);
    const argTy = this.ctx.host.getTypeAtLocation(argExpr);
    if (!paramTy || !argTy) return;
    if (this.va.findMutableVarianceViolation(argTy, paramTy)) return;
    const viol = this.va.findOwnedStructMutInvarianceViolation(argTy, paramTy);
    if (!viol) return;
    const fieldDesc = viol.field ? ` '${viol.field}'` : "";
    this.emit(
      "E2005",
      argExpr,
      `Unsafe readonly widening on OwnedStruct field${fieldDesc} under 'Mut' ('${viol.source}' as '${viol.target}')`,
      {
        kind: "owned-struct-readonly",
        context: "direct",
        ...(viol.field ? { field: viol.field } : {}),
        source: viol.source,
        target: viol.target,
      },
    );
  }

  private propKeyOf(propName: ts.PropertyName): string | undefined {
    const k = getStaticObjectLitPropKey(propName);
    if (k !== undefined) return k;
    if (propName.kind === SyntaxKind.ComputedPropertyName) {
      return this.staticOrLiteralKeyOf((propName as ts.ComputedPropertyName).expression);
    }
    return undefined;
  }

  private resolveStrictCallee(call: ts.CallExpression): { readonly fn: ts.FunctionDeclaration; readonly sig: ParsedFnSig } | undefined {
    const callee = unwrapParens(call.expression);
    let sym: TsSymbol | undefined;
    if (callee.kind === SyntaxKind.Identifier) {
      sym = this.ctx.resolveSymbol(callee);
    } else if (callee.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = callee as ts.PropertyAccessExpression;
      const recvTy = this.ctx.host.getTypeAtLocation(unwrapParens(pa.expression));
      if (recvTy && this.ctx.ta.isModuleNamespaceType(recvTy)) {
        sym = this.ctx.resolveSymbol(pa);
      }
    } else if (callee.kind === SyntaxKind.ElementAccessExpression) {
      const ea = callee as ts.ElementAccessExpression;
      const key = this.staticOrLiteralKeyOf(ea.argumentExpression);
      const recvTy = key !== undefined ? this.ctx.host.getTypeAtLocation(unwrapParens(ea.expression)) : undefined;
      if (key !== undefined && recvTy && this.ctx.ta.isModuleNamespaceType(recvTy)) {
        const prop = this.ctx.host.getPropertyOfType(recvTy, key);
        sym = prop ? this.ctx.host.resolveAliased(prop) : undefined;
      }
    }
    const fn = sym?.declarations
      .map((d) => d.resolve())
      .find(
        (d): d is ts.FunctionDeclaration =>
          d?.kind === SyntaxKind.FunctionDeclaration &&
          (d as ts.FunctionDeclaration).body !== undefined,
      );
    if (!fn) return undefined;
    const layer = getFunctionDeclLayer(fn);
    if (layer !== "strict" && layer !== "rt") return undefined;
    return { fn, sig: parseFnSig(this.ctx, fn, call) };
  }

  private sliceCallInfo(
    node: Node,
  ):
    | {
        readonly call: ts.CallExpression;
        readonly recvExpr: Node;
        readonly nameNode: Node;
        readonly method: "borrowSlice" | "borrow";
        readonly isSlice: boolean;
      }
    | undefined {
    const inner = unwrapTransparentExpr(node);
    if (inner.kind !== SyntaxKind.CallExpression) return undefined;
    const call = inner as ts.CallExpression;
    const mem = this.memberKeysOf(call.expression, true);
    if (!mem) return undefined;
    const recvTy = this.ctx.host.getTypeAtLocation(unwrapTransparentExpr(mem.base));
    if (!recvTy) return undefined;
    const ownerSym = getOwnerSymbol(recvTy);
    if (!ownerSym || !this.ctx.isTopLevelCoreExport(ownerSym)) return undefined;
    if (mem.keys.includes("borrowSlice") && (ownerSym.name === "Vec" || ownerSym.name === "Slice")) {
      return { call, recvExpr: mem.base, nameNode: mem.keyNode, method: "borrowSlice", isSlice: true };
    }
    if (mem.keys.includes("borrow") && ownerSym.name === "Resource") {
      return { call, recvExpr: mem.base, nameNode: mem.keyNode, method: "borrow", isSlice: false };
    }
    return undefined;
  }

  private placeOf(node: Node, sliceAnchor?: Node): ManagedPlace | undefined {
    if (this.locals.size === 0) return undefined;
    const inner = unwrapTransparentExpr(node);
    if (inner.kind === SyntaxKind.Identifier) {
      const id = inner as ts.Identifier;
      const symId = this.symIdOf(id);
      if (symId === undefined) return undefined;
      const loc = this.locals.get(symId);
      if (!loc) return undefined;
      return { symId, name: loc.name, path: [], slice: false, borrow: loc.borrow };
    }
    const mem = this.memberAccessOf(inner, false);
    if (mem) {
      const base = this.placeOf(mem.base, sliceAnchor);
      return base ? { ...base, path: [...base.path, mem.key] } : undefined;
    }
    const sc = this.sliceCallInfo(inner);
    if (sc) {
      const anchor = sc.isSlice ? sliceAnchor ?? sc.nameNode : sliceAnchor;
      const base = this.placeOf(sc.recvExpr, anchor);
      return base
        ? { ...base, slice: sc.isSlice, ...(sc.isSlice && anchor ? { sliceAnchor: anchor } : {}) }
        : undefined;
    }
    return undefined;
  }

  private registerBinding(name: ts.BindingName, fnDepth: number, borrow?: "ref" | "mut"): void {
    if (name.kind === SyntaxKind.Identifier) {
      const id = name as ts.Identifier;
      const t = this.ctx.host.getTypeAtLocation(id);
      const owned = borrow === undefined && t !== undefined && this.isOwnedType(t);
      const resource = borrow === undefined && t !== undefined && isResourceTsType(this.ctx, t);
      const slice =
        !owned &&
        !resource &&
        borrow === undefined &&
        t !== undefined &&
        !this.ctx.host.isErrorType(t) &&
        containsBareSliceTsType(this.ctx, t);
      if (!owned && !resource && borrow === undefined && !slice) return;
      const symId = this.symIdOf(id);
      if (symId === undefined) return;
      this.locals.set(symId, { symId, name: id.text, fnDepth, owned, resource, slice, borrow });
      return;
    }
    if (
      name.kind === SyntaxKind.ObjectBindingPattern ||
      name.kind === SyntaxKind.ArrayBindingPattern
    ) {
      for (const el of (name as ts.ObjectBindingPattern | ts.ArrayBindingPattern).elements) {
        if ((el as Node).kind !== SyntaxKind.BindingElement) continue;
        const beName = (el as ts.BindingElement).name;
        if (beName) this.registerBinding(beName, fnDepth);
      }
    }
  }

  run(): void {
    this.walkTypePositions(this.ctx.sf);
    for (const stmt of this.ctx.sf.statements) {
      if (this.strictTopSet.has(stmt)) continue;
      this.collectLocals(stmt, 0);
    }
    for (const stmt of this.ctx.sf.statements) {
      if (this.strictTopSet.has(stmt)) continue;
      this.walkNode(stmt, 0, 0);
    }
  }

  private collectBindingNameLocals(name: ts.BindingName | undefined, fnDepth: number): void {
    if (!name) return;
    if (
      name.kind === SyntaxKind.ObjectBindingPattern ||
      name.kind === SyntaxKind.ArrayBindingPattern
    ) {
      for (const el of (name as ts.ObjectBindingPattern | ts.ArrayBindingPattern).elements) {
        if ((el as Node).kind !== SyntaxKind.BindingElement) continue;
        const be = el as ts.BindingElement;
        if (be.propertyName?.kind === SyntaxKind.ComputedPropertyName) {
          this.collectLocals((be.propertyName as ts.ComputedPropertyName).expression, fnDepth);
        }
        if (be.initializer) this.collectLocals(be.initializer, fnDepth);
        if (be.name) this.collectBindingNameLocals(be.name, fnDepth);
      }
    }
  }

  /** Pre-registers all managed parameters and variable bindings so hoisted closures see outer owned/borrowed locals. */
  private collectLocals(node: Node, fnDepth: number): void {
    if (
      TYPE_ONLY_NODE_KINDS.has(node.kind) ||
      node.kind === SyntaxKind.ImportDeclaration ||
      node.kind === SyntaxKind.ExportDeclaration ||
      node.kind === SyntaxKind.ImportEqualsDeclaration ||
      this.strictTopSet.has(node)
    ) {
      return;
    }
    if (
      node.kind === SyntaxKind.FunctionDeclaration ||
      node.kind === SyntaxKind.FunctionExpression ||
      node.kind === SyntaxKind.ArrowFunction ||
      node.kind === SyntaxKind.MethodDeclaration ||
      node.kind === SyntaxKind.Constructor ||
      node.kind === SyntaxKind.GetAccessor ||
      node.kind === SyntaxKind.SetAccessor
    ) {
      const fn = node as ts.FunctionLikeDeclaration;
      if ("name" in fn && fn.name?.kind === SyntaxKind.ComputedPropertyName) {
        this.collectLocals((fn.name as ts.ComputedPropertyName).expression, fnDepth);
      }
      const nextDepth = fnDepth + 1;
      const ctxBorrows = this.contextualParamBorrowsOf(fn);
      const valStart = fn.parameters.length - nonThisParams(fn.parameters).length;
      for (let pi = 0; pi < fn.parameters.length; pi++) {
        const p = fn.parameters[pi]!;
        const bMode =
          borrowModeFromTypeNode(this.ctx.host, p.type) ??
          (!p.type && pi >= valStart ? ctxBorrows?.[pi - valStart] : undefined);
        this.registerBinding(p.name, nextDepth, bMode);
        this.collectBindingNameLocals(p.name, nextDepth);
        if (p.initializer) this.collectLocals(p.initializer, nextDepth);
      }
      if (fn.body) this.collectLocals(fn.body, nextDepth);
      return;
    }
    if (node.kind === SyntaxKind.VariableDeclaration) {
      const vd = node as ts.VariableDeclaration;
      this.registerBinding(vd.name, fnDepth);
      this.collectBindingNameLocals(vd.name, fnDepth);
      if (vd.initializer) this.collectLocals(vd.initializer, fnDepth);
      return;
    }
    node.forEachChild((c) => this.collectLocals(c, fnDepth));
  }

  private checkPortChannelType(ty: Type | undefined, reportNode: Node, label: string): void {
    if (!ty) return;
    if (this.ctx.ta.typeIncludesUndefined(ty)) {
      this.emit(
        "E2010",
        reportNode,
        `${label} '${this.ctx.host.typeToString(ty)}' cannot include 'undefined'`,
        { kind: "port-undefined" },
      );
    } else if (!this.ctx.ta.isSendType(ty)) {
      this.emit(
        "E2010",
        reportNode,
        `${label} '${this.ctx.host.typeToString(ty)}' is not Send`,
        { kind: "non-send" },
      );
    }
  }

  /** E3004 (`Ref`/`Mut` only on non-async params) & E3007 (managed container type annotations holding owned values). */
  private walkTypePositions(node: Node): void {
    if (this.strictTopSet.has(node)) return;
    if (node.kind === SyntaxKind.TypeReference) {
      const tr = node as ts.TypeReferenceNode;
      const sym = this.ctx.resolveSymbol(tr.typeName);
      if (sym && this.ctx.isTopLevelCoreExport(sym) && (sym.name === "Ref" || sym.name === "Mut")) {
        const innerNode = tr.typeArguments?.[0];
        if (innerNode) {
          const innerCoreAlias = getCoreTypeAliasName(this.ctx.host, innerNode);
          const innerTy = this.ctx.host.getTypeFromTypeNode(innerNode);
          if (
            innerCoreAlias === "Ref" ||
            innerCoreAlias === "Mut" ||
            (innerTy !== undefined && !isBorrowableManagedTsType(this.ctx, innerTy))
          ) {
            this.emit(
              "E4002",
              tr,
              `'${sym.name}<T>' can only wrap Slice, Vec, Pool, Arena, RingTx, RingRx, CHandle, or OwnedStruct`,
              { type: sym.name },
            );
          }
        }
        const parent = tr.parent;
        const isParamType =
          parent?.kind === SyntaxKind.Parameter &&
          (parent as ts.ParameterDeclaration).type === tr &&
          !isParameterProperty(parent as ts.ParameterDeclaration);
        if (!isParamType) {
          this.emit(
            "E3004",
            tr,
            `'${sym.name}' can only appear as the top-level type of a function parameter`,
            { kind: "borrow-position", type: sym.name },
          );
        } else {
          const param = parent as ts.ParameterDeclaration;
          if (param.initializer) {
            this.emit(
              "E3004",
              tr,
              `A '${sym.name}' borrow parameter cannot have a default value`,
              { kind: "borrow-default", type: sym.name },
            );
          }
          const fnParent = param.parent as ts.FunctionLikeDeclaration | undefined;
          const isGen =
            fnParent !== undefined &&
            "asteriskToken" in fnParent &&
            fnParent.asteriskToken !== undefined;
          if (fnParent && (isAsyncFn(fnParent) || isGen)) {
            this.emit(
              "E3004",
              tr,
              isGen
                ? `A generator function cannot take a '${sym.name}' borrow parameter`
                : `An 'async' function cannot take a '${sym.name}' borrow parameter`,
              { kind: isGen ? "generator-borrow" : "async-borrow", type: sym.name },
            );
          }
        }
      } else if (sym && this.ctx.isTopLevelCoreExport(sym) && sym.name === "Port") {
        const sNode = tr.typeArguments?.[0];
        const rNode = tr.typeArguments?.[1];
        if (sNode) {
          this.checkPortChannelType(
            this.ctx.host.getTypeFromTypeNode(sNode),
            sNode,
            "'Port<S, R>' send type",
          );
        }
        if (rNode) {
          this.checkPortChannelType(
            this.ctx.host.getTypeFromTypeNode(rNode),
            rNode,
            "'Port<S, R>' receive type",
          );
        }
      } else if (
        sym &&
        this.ctx.isTopLevelCoreExport(sym) &&
        (sym.name === "RingTx" || sym.name === "RingRx" || sym.name === "RingPair")
      ) {
        const elemNode = tr.typeArguments?.[0];
        if (elemNode) {
          const elemTy = this.ctx.host.getTypeFromTypeNode(elemNode);
          if (elemTy && !this.ctx.ta.isSendType(elemTy)) {
            this.emit(
              "E2010",
              elemNode,
              `'${sym.name}<${this.ctx.host.typeToString(elemTy)}>' element type is not Send`,
              { kind: "non-send" },
            );
          }
        }
      } else if (sym && this.ctx.isTopLevelCoreExport(sym) && sym.name === "Resource") {
        const parent = tr.parent;
        const isUsingVarType =
          parent?.kind === SyntaxKind.VariableDeclaration &&
          (parent as ts.VariableDeclaration).type === tr &&
          parent.parent?.kind === SyntaxKind.VariableDeclarationList &&
          (parent.parent.flags & NodeFlags.Using) !== 0;
        if (!isUsingVarType) {
          this.emit(
            "E3004",
            tr,
            "'Resource<T>' can only appear as a 'using' local binding",
            { kind: "resource-position" },
          );
        }
      } else if (
        sym &&
        this.ctx.host.isPureDefaultLibrarySymbol(sym) &&
        (sym.name === "Array" ||
          sym.name === "ReadonlyArray" ||
          sym.name === "Map" ||
          sym.name === "Set" ||
          sym.name === "WeakMap" ||
          sym.name === "WeakSet" ||
          sym.name === "Record")
      ) {
        for (const ta of tr.typeArguments ?? []) {
          if (this.isOwnedTypeNode(ta)) {
            this.emit(
              "E3007",
              ta,
              `Managed container '${sym.name}' cannot hold an owned native value`,
              { kind: "managed-container" },
            );
          }
        }
      }
    } else if (node.kind === SyntaxKind.ArrayType) {
      const elem = (node as ts.ArrayTypeNode).elementType;
      if (this.isOwnedTypeNode(elem)) {
        this.emit(
          "E3007",
          node,
          "Managed array type cannot hold an owned native value",
          { kind: "managed-container" },
        );
      }
    } else if (node.kind === SyntaxKind.TupleType) {
      const tt = node as ts.TupleTypeNode;
      for (const el of tt.elements) {
        if (this.isOwnedTypeNode(el)) {
          this.emit(
            "E3007",
            el,
            "Managed tuple type cannot hold an owned native value",
            { kind: "managed-container" },
          );
        }
      }
    }
    node.forEachChild((c) => this.walkTypePositions(c));
  }

  private walkBindingName(
    name: ts.BindingName | undefined,
    fnDepth: number,
    minCaptureDepth: number,
    checkTopLevelOwnedDefault: boolean,
  ): void {
    if (!name) return;
    if (
      name.kind === SyntaxKind.ObjectBindingPattern ||
      name.kind === SyntaxKind.ArrayBindingPattern
    ) {
      for (const el of (name as ts.ObjectBindingPattern | ts.ArrayBindingPattern).elements) {
        if ((el as Node).kind !== SyntaxKind.BindingElement) continue;
        const be = el as ts.BindingElement;
        if (be.propertyName?.kind === SyntaxKind.ComputedPropertyName) {
          this.walkNode((be.propertyName as ts.ComputedPropertyName).expression, fnDepth, minCaptureDepth);
        }
        if (be.initializer) {
          this.checkNoBorrowEscapeValue(be.initializer);
          if (checkTopLevelOwnedDefault && fnDepth === 0 && this.exprIsOwned(be.initializer)) {
            this.emit(
              "E3007",
              be,
              "Owned native value cannot be stored in a module top-level binding",
              { kind: "managed-container" },
            );
          }
          this.walkNode(be.initializer, fnDepth, minCaptureDepth);
        }
        if (be.name) {
          this.walkBindingName(be.name, fnDepth, minCaptureDepth, checkTopLevelOwnedDefault);
        }
      }
    }
  }

  private walkNode(node: Node, fnDepth: number, minCaptureDepth: number): void {
    if (
      TYPE_ONLY_NODE_KINDS.has(node.kind) ||
      node.kind === SyntaxKind.ImportDeclaration ||
      node.kind === SyntaxKind.ExportDeclaration ||
      node.kind === SyntaxKind.ImportEqualsDeclaration ||
      this.strictTopSet.has(node)
    ) {
      return;
    }

    // Function-like declarations / expressions / arrows / methods
    if (
      node.kind === SyntaxKind.FunctionDeclaration ||
      node.kind === SyntaxKind.FunctionExpression ||
      node.kind === SyntaxKind.ArrowFunction ||
      node.kind === SyntaxKind.MethodDeclaration ||
      node.kind === SyntaxKind.Constructor ||
      node.kind === SyntaxKind.GetAccessor ||
      node.kind === SyntaxKind.SetAccessor
    ) {
      const fn = node as ts.FunctionLikeDeclaration;
      if ("name" in fn && fn.name?.kind === SyntaxKind.ComputedPropertyName) {
        this.walkNode((fn.name as ts.ComputedPropertyName).expression, fnDepth, minCaptureDepth);
      }
      const nextDepth = fnDepth + 1;
      const isGen = "asteriskToken" in fn && fn.asteriskToken !== undefined;
      const exempt = isSyncExemptCallback(this.ctx, fn) && !isAsyncFn(fn) && !isGen;
      const nextMinDepth = exempt ? minCaptureDepth : nextDepth;

      const ctxBorrows = this.contextualParamBorrowsOf(fn);
      const valStart = fn.parameters.length - nonThisParams(fn.parameters).length;
      for (let pi = 0; pi < fn.parameters.length; pi++) {
        const p = fn.parameters[pi]!;
        const bMode =
          borrowModeFromTypeNode(this.ctx.host, p.type) ??
          (!p.type && pi >= valStart ? ctxBorrows?.[pi - valStart] : undefined);
        if (bMode !== undefined && !p.type) {
          const bLabel = bMode === "ref" ? "Ref" : "Mut";
          if (p.initializer) {
            this.emit("E3004", p, `A '${bLabel}' borrow parameter cannot have a default value`, {
              kind: "borrow-default",
              type: bLabel,
            });
          }
          if (isAsyncFn(fn) || isGen) {
            this.emit(
              "E3004",
              p,
              isGen
                ? `A generator function cannot take a '${bLabel}' borrow parameter`
                : `An 'async' function cannot take a '${bLabel}' borrow parameter`,
              { kind: isGen ? "generator-borrow" : "async-borrow", type: bLabel },
            );
          }
        }
        if (bMode === undefined) {
          const pTy =
            (p.type ? this.ctx.host.getTypeFromTypeNode(p.type) : undefined) ??
            this.ctx.host.getTypeAtLocation(p);
          if (pTy && !this.ctx.host.isErrorType(pTy) && containsBareSliceTsType(this.ctx, pTy)) {
            const pName = p.name.kind === SyntaxKind.Identifier ? (p.name as ts.Identifier).text : undefined;
            this.emit(
              "E3004",
              p.type ?? p,
              pName
                ? `Parameter '${pName}' cannot have bare 'Slice<T>' type; use 'Ref<Slice<T>>' or 'Mut<Slice<T>>'`
                : "Parameter cannot have bare 'Slice<T>' type; use 'Ref<Slice<T>>' or 'Mut<Slice<T>>'",
              { kind: "slice-position", ...(pName ? { variable: pName } : {}) },
            );
          }
        }
        if (p.name.kind === SyntaxKind.ObjectBindingPattern) {
          this.checkObjectBindingPattern(
            p.name as ts.ObjectBindingPattern,
            this.ctx.host.getTypeAtLocation(p.name) ?? this.ctx.host.getTypeAtLocation(p),
            bMode,
            undefined,
          );
        } else if (p.name.kind === SyntaxKind.ArrayBindingPattern) {
          this.checkNestedBindingPatterns(p.name);
        }
        this.walkBindingName(p.name, nextDepth, nextMinDepth, false);
        if (fn.kind === SyntaxKind.Constructor && isParameterProperty(p)) {
          const pt = this.ctx.host.getTypeAtLocation(p);
          if (pt && this.isOwnedType(pt)) {
            this.emit(
              "E3007",
              p,
              "Owned native value cannot be stored in a managed class field",
              { kind: "managed-container" },
            );
          }
        }
        if (p.initializer) {
          this.checkNoBorrowEscapeValue(p.initializer);
          this.walkNode(p.initializer, nextDepth, nextMinDepth);
        }
      }
      if (fn.body) {
        if (fn.kind === SyntaxKind.ArrowFunction && fn.body.kind !== SyntaxKind.Block) {
          this.checkNoBorrowEscapeValue(fn.body);
        }
        this.walkNode(fn.body, nextDepth, nextMinDepth);
      }
      return;
    }

    // Class property declaration holding owned value -> E3007; instance field initializers run lazily at `new` so they act as a closure capture boundary.
    if (node.kind === SyntaxKind.PropertyDeclaration) {
      const pd = node as ts.PropertyDeclaration;
      if (pd.name.kind === SyntaxKind.ComputedPropertyName) {
        this.walkNode((pd.name as ts.ComputedPropertyName).expression, fnDepth, minCaptureDepth);
      }
      const pt = this.ctx.host.getTypeAtLocation(pd);
      if (pt && this.isOwnedType(pt)) {
        this.emit(
          "E3007",
          pd,
          "Owned native value cannot be stored in a managed class field",
          { kind: "managed-container" },
        );
      }
      if (pd.initializer) {
        this.checkNoBorrowEscapeValue(pd.initializer);
        const isStatic = !!pd.modifiers?.some((m) => m.kind === SyntaxKind.StaticKeyword);
        const initDepth = isStatic ? fnDepth : fnDepth + 1;
        const initMinDepth = isStatic ? minCaptureDepth : initDepth;
        this.walkNode(pd.initializer, initDepth, initMinDepth);
      }
      return;
    }

    // Variable declarations
    if (node.kind === SyntaxKind.VariableDeclaration) {
      const vd = node as ts.VariableDeclaration;
      const isUsingDecl =
        vd.parent?.kind === SyntaxKind.VariableDeclarationList &&
        (vd.parent.flags & NodeFlags.Using) !== 0;
      if (vd.initializer) {
        if (vd.name.kind === SyntaxKind.ObjectBindingPattern) {
          const initInner = unwrapTransparentExpr(vd.initializer);
          const initTy =
            this.ctx.host.getTypeAtLocation(vd.name) ?? this.ctx.host.getTypeAtLocation(initInner);
          if (initTy && isResourceTsType(this.ctx, initTy)) {
            this.emit(
              "E3004",
              initInner,
              "'Resource<T>' cannot escape its 'using' binding; call '.borrow()', '.get()', or '.take()'",
              { kind: "resource-escape" },
            );
          }
          const borrowRoot = this.borrowRootOf(vd.initializer);
          let hasTempBorrowSource = false;
          let hasNestedOwnedFieldSource = false;
          forEachValueBranch(vd.initializer, (leaf) => {
            if (this.sliceCallInfo(leaf)) {
              hasTempBorrowSource = true;
              return;
            }
            if (
              leaf.kind === SyntaxKind.PropertyAccessExpression ||
              leaf.kind === SyntaxKind.ElementAccessExpression
            ) {
              const baseExpr =
                leaf.kind === SyntaxKind.PropertyAccessExpression
                  ? (leaf as ts.PropertyAccessExpression).expression
                  : (leaf as ts.ElementAccessExpression).expression;
              const baseTy = this.ctx.host.getTypeAtLocation(unwrapTransparentExpr(baseExpr));
              if (baseTy && isOwnedStructTsType(this.ctx, baseTy)) {
                hasNestedOwnedFieldSource = true;
              }
            }
          });
          const effectiveBorrow = borrowRoot?.borrow ?? (hasTempBorrowSource ? "ref" : undefined);
          const effectiveVarDecl =
            effectiveBorrow === undefined && !hasNestedOwnedFieldSource ? vd : undefined;
          this.checkObjectBindingPattern(
            vd.name as ts.ObjectBindingPattern,
            initTy,
            effectiveBorrow,
            borrowRoot?.name,
            effectiveVarDecl,
          );
        } else {
          if (vd.name.kind === SyntaxKind.ArrayBindingPattern) {
            this.checkNestedBindingPatterns(vd.name);
          }
          this.checkNoBorrowEscapeValue(vd.initializer, isUsingDecl);
        }
        this.walkBindingName(vd.name, fnDepth, minCaptureDepth, true);
        if (fnDepth === 0 && this.exprIsOwned(vd.initializer)) {
          this.emit(
            "E3007",
            vd,
            "Owned native value cannot be stored in a module top-level binding",
            { kind: "managed-container" },
          );
        }
        this.walkNode(vd.initializer, fnDepth, minCaptureDepth);
      } else {
        if (vd.name.kind === SyntaxKind.ObjectBindingPattern) {
          this.checkObjectBindingPattern(
            vd.name as ts.ObjectBindingPattern,
            this.ctx.host.getTypeAtLocation(vd.name),
            undefined,
            undefined,
          );
        } else if (vd.name.kind === SyntaxKind.ArrayBindingPattern) {
          this.checkNestedBindingPatterns(vd.name);
        }
        this.walkBindingName(vd.name, fnDepth, minCaptureDepth, true);
      }
      return;
    }

    // `export default <expr>` / `export = <expr>`: cannot export an owned value or borrow at module top level
    if (node.kind === SyntaxKind.ExportAssignment) {
      const ea = node as ts.ExportAssignment;
      this.checkNoBorrowEscapeValue(ea.expression);
      if (this.exprIsOwned(ea.expression)) {
        this.emit(
          "E3007",
          ea,
          "Owned native value cannot be stored in a module default export",
          { kind: "managed-container" },
        );
      }
      this.walkNode(ea.expression, fnDepth, minCaptureDepth);
      return;
    }

    // Return statement: cannot return a Ref/Mut borrow or temporary borrowSlice/view
    if (node.kind === SyntaxKind.ReturnStatement) {
      const rs = node as ts.ReturnStatement;
      if (rs.expression) {
        this.checkNoBorrowEscapeValue(rs.expression);
        this.walkNode(rs.expression, fnDepth, minCaptureDepth);
      }
      return;
    }

    // Yield expression: cannot yield a Ref/Mut borrow, temporary borrowSlice/Resource.borrow, or Resource<T>
    if (node.kind === SyntaxKind.YieldExpression) {
      const ye = node as ts.YieldExpression;
      if (ye.expression) {
        this.checkNoBorrowEscapeValue(ye.expression);
        this.walkNode(ye.expression, fnDepth, minCaptureDepth);
      }
      return;
    }

    // Array literal: cannot contain owned values -> E3007
    if (node.kind === SyntaxKind.ArrayLiteralExpression) {
      const arr = node as ts.ArrayLiteralExpression;
      for (const el of arr.elements) {
        if (el.kind === SyntaxKind.OmittedExpression) continue;
        if (el.kind === SyntaxKind.SpreadElement) {
          const spExpr = (el as ts.SpreadElement).expression;
          this.checkNoBorrowEscapeValue(spExpr);
          if (this.exprIsOwned(spExpr)) {
            this.emit(
              "E3007",
              el,
              "Owned native value cannot be spread into a managed array",
              { kind: "managed-container" },
            );
          }
          this.walkNode(spExpr, fnDepth, minCaptureDepth);
          continue;
        }
        this.checkNoBorrowEscapeValue(el);
        if (this.exprIsOwned(el)) {
          this.emit(
            "E3007",
            el,
            "Owned native value cannot be stored in a managed array",
            { kind: "managed-container" },
          );
        }
        this.walkNode(el, fnDepth, minCaptureDepth);
      }
      return;
    }

    // Object literal: cannot contain owned values -> E3007
    if (node.kind === SyntaxKind.ObjectLiteralExpression) {
      const ol = node as ts.ObjectLiteralExpression;
      for (const prop of ol.properties) {
        if (prop.kind === SyntaxKind.PropertyAssignment) {
          const pa = prop as ts.PropertyAssignment;
          if (pa.name.kind === SyntaxKind.ComputedPropertyName) {
            this.walkNode((pa.name as ts.ComputedPropertyName).expression, fnDepth, minCaptureDepth);
          }
          this.checkNoBorrowEscapeValue(pa.initializer);
          if (this.exprIsOwned(pa.initializer)) {
            this.emit(
              "E3007",
              pa.initializer,
              "Owned native value cannot be stored in a managed object literal",
              { kind: "managed-container" },
            );
          }
          this.walkNode(pa.initializer, fnDepth, minCaptureDepth);
        } else if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
          const sp = prop as ts.ShorthandPropertyAssignment;
          this.checkNoBorrowEscapeValue(sp.name);
          if (this.exprIsOwned(sp.name)) {
            this.emit(
              "E3007",
              sp,
              "Owned native value cannot be stored in a managed object literal",
              { kind: "managed-container" },
            );
          }
          this.walkNode(sp.name, fnDepth, minCaptureDepth);
        } else if (prop.kind === SyntaxKind.SpreadAssignment) {
          const spExpr = (prop as ts.SpreadAssignment).expression;
          this.checkNoBorrowEscapeValue(spExpr);
          if (this.exprIsOwned(spExpr)) {
            this.emit(
              "E3007",
              prop,
              "Owned native value cannot be spread into a managed object literal",
              { kind: "managed-container" },
            );
          }
          this.walkNode(spExpr, fnDepth, minCaptureDepth);
        } else {
          this.walkNode(prop, fnDepth, minCaptureDepth);
        }
      }
      return;
    }

    // Binary expressions (assignments to Ref/Mut, managed containers/objects, destructuring assignments, and Ref field mutations)
    if (node.kind === SyntaxKind.BinaryExpression) {
      const bin = node as ts.BinaryExpression;
      const op = bin.operatorToken.kind;
      if (op >= SyntaxKind.FirstAssignment && op <= SyntaxKind.LastAssignment) {
        const lhs = unwrapParens(bin.left);
        if (
          op === SyntaxKind.EqualsToken &&
          (lhs.kind === SyntaxKind.ObjectLiteralExpression || lhs.kind === SyntaxKind.ArrayLiteralExpression)
        ) {
          const rhsInner = unwrapParens(bin.right);
          const rhsTy = this.ctx.host.getTypeAtLocation(rhsInner);
          const rhsPlace = this.placeOf(rhsInner) ?? this.borrowRootOf(rhsInner);
          if (rhsPlace?.borrow !== undefined) {
            this.emit(
              "E3004",
              lhs,
              `Cannot destructure-assign out of a '${rhsPlace.borrow === "ref" ? "Ref" : "Mut"}' borrow '${rhsPlace.name}'; use explicit member access or a 'const' binding`,
              { variable: rhsPlace.name, kind: "move-out-of-borrow" },
            );
          } else if (rhsTy && isResourceTsType(this.ctx, rhsTy)) {
            this.emit(
              "E3004",
              rhsInner,
              "'Resource<T>' cannot escape its 'using' binding; call '.borrow()', '.get()', or '.take()'",
              { kind: "resource-escape" },
            );
          } else if (rhsTy && (isOwnedStructTsType(this.ctx, rhsTy) || this.isOwnedType(rhsTy))) {
            this.emit(
              "E3003",
              lhs,
              "Non-declaring destructuring assignment is not allowed on owned values or OwnedStruct; use a 'const' binding or explicit member access",
            );
          }
          this.walkDestructAssignTargets(lhs, fnDepth, minCaptureDepth);
          this.walkNode(bin.right, fnDepth, minCaptureDepth);
          return;
        }
        if (
          lhs.kind === SyntaxKind.Identifier ||
          lhs.kind === SyntaxKind.PropertyAccessExpression ||
          lhs.kind === SyntaxKind.ElementAccessExpression
        ) {
          this.checkWriteTarget(lhs, bin.right);
          this.checkNoBorrowEscapeValue(bin.right);
        }
        this.walkNode(bin.left, fnDepth, minCaptureDepth);
        this.walkNode(bin.right, fnDepth, minCaptureDepth);
        return;
      }
    }

    // Prefix / Postfix `++` / `--` mutating a `Ref` borrow field -> E3006
    if (
      node.kind === SyntaxKind.PostfixUnaryExpression ||
      (node.kind === SyntaxKind.PrefixUnaryExpression &&
        ((node as ts.PrefixUnaryExpression).operator === SyntaxKind.PlusPlusToken ||
          (node as ts.PrefixUnaryExpression).operator === SyntaxKind.MinusMinusToken))
    ) {
      const opTarget = unwrapParens((node as ts.PrefixUnaryExpression | ts.PostfixUnaryExpression).operand);
      if (
        opTarget.kind === SyntaxKind.PropertyAccessExpression ||
        opTarget.kind === SyntaxKind.ElementAccessExpression
      ) {
        const mem = this.memberAccessOf(opTarget, true);
        const baseExpr = mem
          ? mem.base
          : opTarget.kind === SyntaxKind.PropertyAccessExpression
            ? (opTarget as ts.PropertyAccessExpression).expression
            : (opTarget as ts.ElementAccessExpression).expression;
        const basePlace = this.placeOf(baseExpr) ?? this.borrowRootOf(baseExpr);
        if (basePlace?.borrow === "ref") {
          this.emit(
            "E3006",
            opTarget,
            mem
              ? `Cannot mutate field '${mem.key}' through 'Ref' borrow '${basePlace.name}'`
              : `Cannot mutate through 'Ref' borrow '${basePlace.name}'`,
            { variable: basePlace.name, kind: "readonly-ref" },
          );
        }
      }
    }

    // Non-declaring `for..of` / `for..in` targets
    if (node.kind === SyntaxKind.ForOfStatement || node.kind === SyntaxKind.ForInStatement) {
      const fi = node as ts.ForOfStatement | ts.ForInStatement;
      if (fi.initializer.kind !== SyntaxKind.VariableDeclarationList) {
        const initInner = unwrapParens(fi.initializer);
        if (
          initInner.kind === SyntaxKind.ObjectLiteralExpression ||
          initInner.kind === SyntaxKind.ArrayLiteralExpression
        ) {
          this.walkDestructAssignTargets(fi.initializer, fnDepth, minCaptureDepth);
        } else {
          this.checkWriteTarget(initInner);
          this.walkNode(fi.initializer, fnDepth, minCaptureDepth);
        }
      } else {
        this.walkNode(fi.initializer, fnDepth, minCaptureDepth);
      }
      this.walkNode(fi.expression, fnDepth, minCaptureDepth);
      this.walkNode(fi.statement, fnDepth, minCaptureDepth);
      return;
    }

    // Call / New expressions
    if (node.kind === SyntaxKind.CallExpression || node.kind === SyntaxKind.NewExpression) {
      this.walkCallOrNew(node as ts.CallExpression | ts.NewExpression, fnDepth, minCaptureDepth);
      return;
    }

    // Disallow `Resource<Owned>.get` (matching `strict`, where `.get()` is Copy/Ptr only)
    if (
      node.kind === SyntaxKind.PropertyAccessExpression ||
      node.kind === SyntaxKind.ElementAccessExpression
    ) {
      const mem = this.memberKeysOf(node, true);
      if (mem && mem.keys.includes("get")) {
        const recvTy = this.ctx.host.getTypeAtLocation(unwrapParens(mem.base));
        if (recvTy && this.isResourceWithOwnedPayload(recvTy)) {
          this.emit(
            "E4002",
            mem.keyNode,
            "'Resource<T>.get()' cannot be called on an Owned payload; use '.borrow()' or '.take()'",
            { kind: "resource-get-owned" },
          );
        }
      }
    }

    // Identifier reference: check closure capture of owned values (E3007) or borrows (E3004)
    if (node.kind === SyntaxKind.Identifier) {
      const id = node as ts.Identifier;
      if (this.locals.size > 0 && !isDeclarationOrMemberName(id, false)) {
        const symId = this.symIdOf(id);
        const loc = symId !== undefined ? this.locals.get(symId) : undefined;
        if (loc && loc.fnDepth < minCaptureDepth) {
          const capKey = `${fnDepth}:${loc.symId}`;
          if (!this.reportedCapture.has(capKey)) {
            if (loc.borrow !== undefined) {
              this.reportedCapture.add(capKey);
              this.emit(
                "E3004",
                id,
                `Borrow '${loc.name}' cannot be captured by a closure`,
                { variable: loc.name, kind: "closure-capture" },
              );
            } else if (loc.resource) {
              this.reportedCapture.add(capKey);
              this.emit(
                "E3004",
                id,
                `'Resource<T>' binding '${loc.name}' cannot be captured by a closure`,
                { variable: loc.name, kind: "resource-escape" },
              );
            } else if (loc.slice) {
              this.reportedCapture.add(capKey);
              this.emit(
                "E3004",
                id,
                `Borrowed 'Slice' '${loc.name}' cannot be captured by a closure`,
                { variable: loc.name, kind: "closure-capture" },
              );
            } else if (loc.owned) {
              this.reportedCapture.add(capKey);
              this.emit(
                "E3007",
                id,
                `Owned value '${loc.name}' cannot be captured by a closure`,
                { variable: loc.name, kind: "closure-capture" },
              );
            }
          }
        }
      }
      return;
    }

    node.forEachChild((c) => this.walkNode(c, fnDepth, minCaptureDepth));
  }

  private emitOwnedFieldExtractError(
    node: Node,
    fieldName: string | undefined,
    borrowMode: "ref" | "mut" | undefined,
    borrowVarName: string | undefined,
  ): void {
    if (borrowMode !== undefined) {
      const bLabel = borrowMode === "ref" ? "Ref" : "Mut";
      this.emit(
        "E3004",
        node,
        fieldName !== undefined
          ? `Cannot extract owned field '${fieldName}' out of a '${bLabel}' borrow`
          : `Cannot extract owned field out of a '${bLabel}' borrow`,
        {
          ...(borrowVarName !== undefined ? { variable: borrowVarName } : {}),
          ...(fieldName !== undefined ? { field: fieldName } : {}),
          kind: "move-out-of-borrow",
        },
      );
    } else {
      this.emit(
        "E3003",
        node,
        fieldName !== undefined
          ? `Cannot partially move owned field '${fieldName}' out of OwnedStruct; borrow with 'Ref<T>'/'Mut<T>' or move the whole struct`
          : "Cannot partially move owned field out of OwnedStruct; borrow with 'Ref<T>'/'Mut<T>' or move the whole struct",
        fieldName !== undefined ? { field: fieldName } : undefined,
      );
    }
  }

  private checkObjectBindingPattern(
    obp: ts.ObjectBindingPattern,
    containerTy: Type | undefined,
    borrowMode: "ref" | "mut" | undefined,
    borrowVarName: string | undefined,
    varDecl?: ts.VariableDeclaration,
  ): void {
    const isOwnedStruct = containerTy !== undefined && isOwnedStructTsType(this.ctx, containerTy);
    if (isOwnedStruct && containerTy) {
      const allFields: string[] = [];
      const allOwnedFields: string[] = [];
      for (const prop of this.ctx.host.checker.getPropertiesOfType(containerTy)) {
        if (this.ctx.ta.isOwnedStructMetaProp(prop)) continue;
        allFields.push(prop.name);
        const pt = this.ctx.host.getDeclaredSymbolType(prop);
        if (pt && this.isOwnedType(pt)) allOwnedFields.push(prop.name);
      }

      if (allOwnedFields.length > 0) {
        const ownedFieldSet = new Set(allOwnedFields);
        const extractedOwned = new Set<string>();
        const boundFields = new Set<string>();
        let hasRest = false;
        let hasOwnedNestedOrDefaultOrDup = false;
        let hasNonStatic = false;
        let hasComputedProp = false;
        let extractsAnyOwned = false;

        for (const el of obp.elements) {
          if ((el as Node).kind !== SyntaxKind.BindingElement) continue;
          const be = el as ts.BindingElement;
          if (be.dotDotDotToken) {
            hasRest = true;
            continue;
          }
          if (be.propertyName?.kind === SyntaxKind.ComputedPropertyName) {
            hasComputedProp = true;
          }
          const fieldName = be.propertyName
            ? this.propKeyOf(be.propertyName)
            : be.name?.kind === SyntaxKind.Identifier
              ? (be.name as ts.Identifier).text
              : undefined;
          if (fieldName === undefined) {
            hasNonStatic = true;
            continue;
          }
          boundFields.add(fieldName);
          if (ownedFieldSet.has(fieldName)) {
            extractsAnyOwned = true;
            if (borrowMode !== undefined) {
              this.emitOwnedFieldExtractError(be, fieldName, borrowMode, borrowVarName);
              continue;
            }
            if (varDecl === undefined) {
              this.emitOwnedFieldExtractError(be, fieldName, undefined, undefined);
              continue;
            }
            if (be.name?.kind !== SyntaxKind.Identifier || be.initializer !== undefined) {
              this.emit(
                "E3003",
                be,
                `OwnedStruct destructuring of owned field '${fieldName}' must be a flat identifier binding without defaults`,
                { field: fieldName },
              );
              hasOwnedNestedOrDefaultOrDup = true;
              continue;
            }
            if (extractedOwned.has(fieldName)) {
              this.emit(
                "E3003",
                be,
                `Duplicate extraction of owned field '${fieldName}' in OwnedStruct destructuring`,
                { field: fieldName },
              );
              hasOwnedNestedOrDefaultOrDup = true;
              continue;
            }
            extractedOwned.add(fieldName);
          } else {
            const p = this.ctx.host.getPropertyOfType(containerTy, fieldName);
            const elTy = p ? this.ctx.host.getDeclaredSymbolType(p) : undefined;
            if (be.name?.kind === SyntaxKind.ObjectBindingPattern) {
              this.checkObjectBindingPattern(
                be.name as ts.ObjectBindingPattern,
                elTy,
                borrowMode,
                borrowVarName,
              );
            } else if (be.name?.kind === SyntaxKind.ArrayBindingPattern) {
              this.checkNestedBindingPatterns(be.name);
            }
          }
        }

        if (borrowMode === undefined && varDecl !== undefined) {
          if (hasRest) {
            this.emit(
              "E3003",
              obp,
              "Rest pattern ('...') cannot be used when destructuring an OwnedStruct with owned fields",
            );
            return;
          }
          if (extractsAnyOwned) {
            if (hasComputedProp || hasNonStatic) {
              this.emit(
                "E3003",
                obp,
                "Computed property names cannot be used in consuming OwnedStruct destructuring",
              );
              return;
            }
            if (!hasOwnedNestedOrDefaultOrDup) {
              const missing = allFields.filter((f) => !boundFields.has(f));
              if (missing.length > 0) {
                this.emit(
                  "E3003",
                  obp,
                  `Destructuring OwnedStruct must consume all fields together (missing: ${missing.map((m) => `'${m}'`).join(", ")})`,
                  { missing },
                );
              } else {
                this.ctx.consumingDestructs.add(varDecl);
              }
            }
          }
        } else if (hasRest) {
          this.emitOwnedFieldExtractError(obp, undefined, borrowMode, borrowVarName);
        }
        return;
      }
    }

    for (const el of obp.elements) {
      if ((el as Node).kind !== SyntaxKind.BindingElement) continue;
      const be = el as ts.BindingElement;
      const fieldName = be.propertyName
        ? (this.propKeyOf(be.propertyName) ?? "<field>")
        : be.name?.kind === SyntaxKind.Identifier
          ? (be.name as ts.Identifier).text
          : "<field>";
      const elTy =
        (be.name ? this.ctx.host.getTypeAtLocation(be.name) : undefined) ??
        (containerTy && fieldName !== "<field>"
          ? (() => {
              const p = this.ctx.host.getPropertyOfType(containerTy, fieldName);
              return p ? this.ctx.host.getDeclaredSymbolType(p) : undefined;
            })()
          : undefined);
      if (isOwnedStruct && elTy && this.isOwnedType(elTy)) {
        this.emitOwnedFieldExtractError(be, fieldName, borrowMode, borrowVarName);
        continue;
      }
      if (be.name?.kind === SyntaxKind.ObjectBindingPattern) {
        this.checkObjectBindingPattern(
          be.name as ts.ObjectBindingPattern,
          elTy,
          borrowMode,
          borrowVarName,
        );
      } else if (be.name?.kind === SyntaxKind.ArrayBindingPattern) {
        this.checkNestedBindingPatterns(be.name);
      }
    }
  }

  private checkNestedBindingPatterns(pat: ts.ArrayBindingPattern): void {
    for (const el of pat.elements) {
      if ((el as Node).kind !== SyntaxKind.BindingElement) continue;
      const be = el as ts.BindingElement;
      if (be.name?.kind === SyntaxKind.ObjectBindingPattern) {
        this.checkObjectBindingPattern(
          be.name as ts.ObjectBindingPattern,
          this.ctx.host.getTypeAtLocation(be.name),
          undefined,
          undefined,
        );
      } else if (be.name?.kind === SyntaxKind.ArrayBindingPattern) {
        this.checkNestedBindingPatterns(be.name);
      }
    }
  }

  private checkWriteTarget(target: Node, rhs?: Node): void {
    if (target.kind === SyntaxKind.Identifier) {
      const place = this.placeOf(target);
      if (place?.borrow !== undefined) {
        this.emit("E3004", target, `Borrow parameter '${place.name}' cannot be reassigned`, {
          variable: place.name,
          kind: "reassign-borrow",
        });
      }
    } else if (target.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = target as ts.PropertyAccessExpression;
      const basePlace = this.placeOf(pa.expression) ?? this.borrowRootOf(pa.expression);
      if (basePlace?.borrow === "ref") {
        this.emit(
          "E3006",
          pa,
          `Cannot mutate field '${pa.name.text}' through 'Ref' borrow '${basePlace.name}'`,
          { variable: basePlace.name, kind: "readonly-ref" },
        );
      } else if (rhs !== undefined) {
        const baseTy = this.ctx.host.getTypeAtLocation(unwrapParens(pa.expression));
        const baseIsOwnedStruct = baseTy !== undefined && isDirectOwnedTsType(this.ctx, baseTy);
        if (!baseIsOwnedStruct && this.exprIsOwned(rhs)) {
          this.emit(
            "E3007",
            rhs,
            "Owned native value cannot be stored in a managed object property",
            { kind: "managed-container" },
          );
        }
      }
    } else if (target.kind === SyntaxKind.ElementAccessExpression) {
      const ea = target as ts.ElementAccessExpression;
      const staticKey = this.staticOrLiteralKeyOf(ea.argumentExpression);
      const basePlace = this.placeOf(ea.expression) ?? this.borrowRootOf(ea.expression);
      if (basePlace?.borrow === "ref") {
        this.emit(
          "E3006",
          ea,
          staticKey !== undefined
            ? `Cannot mutate field '${staticKey}' through 'Ref' borrow '${basePlace.name}'`
            : `Cannot mutate through 'Ref' borrow '${basePlace.name}'`,
          { variable: basePlace.name, kind: "readonly-ref" },
        );
      } else if (rhs !== undefined) {
        const baseTy = this.ctx.host.getTypeAtLocation(unwrapParens(ea.expression));
        const baseIsOwnedStruct =
          staticKey !== undefined && baseTy !== undefined && isDirectOwnedTsType(this.ctx, baseTy);
        if (!baseIsOwnedStruct && this.exprIsOwned(rhs)) {
          this.emit(
            "E3007",
            rhs,
            "Owned native value cannot be stored in a managed container",
            { kind: "managed-container" },
          );
        }
      }
    }
  }

  // Walks non-declaring destructuring assignment targets for borrow reassignment, Ref mutation, and default-value escapes/owned stores.
  private walkDestructAssignTargets(lhs: Node, fnDepth: number, minCaptureDepth: number): void {
    const inner = unwrapParens(lhs);
    if (
      inner.kind === SyntaxKind.BinaryExpression &&
      (inner as ts.BinaryExpression).operatorToken.kind === SyntaxKind.EqualsToken
    ) {
      const b = inner as ts.BinaryExpression;
      const targetInner = unwrapParens(b.left);
      if (
        targetInner.kind === SyntaxKind.Identifier ||
        targetInner.kind === SyntaxKind.PropertyAccessExpression ||
        targetInner.kind === SyntaxKind.ElementAccessExpression
      ) {
        this.checkWriteTarget(targetInner, b.right);
        this.walkNode(targetInner, fnDepth, minCaptureDepth);
      } else {
        this.walkDestructAssignTargets(b.left, fnDepth, minCaptureDepth);
      }
      this.checkNoBorrowEscapeValue(b.right);
      this.walkNode(b.right, fnDepth, minCaptureDepth);
      return;
    }
    if (inner.kind === SyntaxKind.ObjectLiteralExpression) {
      for (const prop of (inner as ts.ObjectLiteralExpression).properties) {
        if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
          const sp = prop as ts.ShorthandPropertyAssignment;
          this.walkDestructAssignTargets(sp.name, fnDepth, minCaptureDepth);
          if (sp.objectAssignmentInitializer) {
            this.checkNoBorrowEscapeValue(sp.objectAssignmentInitializer);
            this.walkNode(sp.objectAssignmentInitializer, fnDepth, minCaptureDepth);
          }
        } else if (prop.kind === SyntaxKind.PropertyAssignment) {
          const pa = prop as ts.PropertyAssignment;
          if (pa.name.kind === SyntaxKind.ComputedPropertyName) {
            this.walkNode((pa.name as ts.ComputedPropertyName).expression, fnDepth, minCaptureDepth);
          }
          this.walkDestructAssignTargets(pa.initializer, fnDepth, minCaptureDepth);
        } else if (prop.kind === SyntaxKind.SpreadAssignment) {
          this.walkDestructAssignTargets((prop as ts.SpreadAssignment).expression, fnDepth, minCaptureDepth);
        }
      }
      return;
    }
    if (inner.kind === SyntaxKind.ArrayLiteralExpression) {
      for (const el of (inner as ts.ArrayLiteralExpression).elements) {
        if (el.kind === SyntaxKind.OmittedExpression) continue;
        const target = el.kind === SyntaxKind.SpreadElement ? (el as ts.SpreadElement).expression : el;
        this.walkDestructAssignTargets(target, fnDepth, minCaptureDepth);
      }
      return;
    }
    this.checkWriteTarget(inner);
    this.walkNode(inner, fnDepth, minCaptureDepth);
  }

  private checkNoBorrowEscapeValue(expr: Node, allowUsingResource = false): void {
    forEachValueBranch(expr, (inner) => {
      const sc = this.sliceCallInfo(inner);
      if (sc) {
        this.emit(
          "E3004",
          sc.nameNode,
          sc.isSlice
            ? `'${sc.method}' produces a borrowed 'Slice' and can only be used as a borrowed argument or method receiver`
            : `'Resource.${sc.method}' produces a temporary borrow and can only be used as a borrowed argument or method receiver`,
          { kind: "borrow-temp-position" },
        );
        return;
      }
      if (!allowUsingResource) {
        const exprTy = this.ctx.host.getTypeAtLocation(inner);
        if (exprTy && isResourceTsType(this.ctx, exprTy)) {
          this.emit(
            "E3004",
            inner,
            "'Resource<T>' cannot escape its 'using' binding; call '.borrow()', '.get()', or '.take()'",
            { kind: "resource-escape" },
          );
          return;
        }
      }
      if (inner.kind === SyntaxKind.Identifier) {
        const symId = this.symIdOf(inner);
        const loc = symId !== undefined ? this.locals.get(symId) : undefined;
        if (loc && (loc.borrow !== undefined || loc.slice)) {
          this.emit(
            "E3004",
            inner,
            `Borrow '${loc.name}' cannot be stored, returned, or passed by value`,
            { variable: loc.name, kind: "borrow-escape" },
          );
        }
        return;
      }
      if (
        inner.kind === SyntaxKind.PropertyAccessExpression ||
        inner.kind === SyntaxKind.ElementAccessExpression
      ) {
        const mem = this.memberAccessOf(inner, true);
        const baseExpr = mem
          ? mem.base
          : inner.kind === SyntaxKind.PropertyAccessExpression
            ? (inner as ts.PropertyAccessExpression).expression
            : (inner as ts.ElementAccessExpression).expression;
        const fieldName = mem?.key;
        const basePlace = this.placeOf(baseExpr) ?? this.borrowRootOf(baseExpr);
        if (basePlace?.borrow !== undefined && this.exprIsOwned(inner)) {
          this.emitOwnedFieldExtractError(inner, fieldName, basePlace.borrow, basePlace.name);
        } else if (this.exprIsOwned(inner)) {
          const baseTy = this.ctx.host.getTypeAtLocation(unwrapTransparentExpr(baseExpr));
          if (baseTy && isOwnedStructTsType(this.ctx, baseTy)) {
            this.emitOwnedFieldExtractError(inner, fieldName, undefined, undefined);
          }
        }
      }
    });
  }

  private walkCallOrNew(
    node: ts.CallExpression | ts.NewExpression,
    fnDepth: number,
    minCaptureDepth: number,
  ): void {
    const args = node.arguments ?? [];
    const callee = unwrapTransparentExpr(node.expression);

    // 1. Standalone `v.borrowSlice(...)` or `arena.view(...)` outside borrowed-arg / receiver position -> E3004
    if (node.kind === SyntaxKind.CallExpression) {
      const sc = this.sliceCallInfo(node);
      if (sc) {
        const parent = this.nonParenParent(node);
        const isReceiver =
          (parent?.kind === SyntaxKind.PropertyAccessExpression &&
            unwrapTransparentExpr((parent as ts.PropertyAccessExpression).expression) === node) ||
          (parent?.kind === SyntaxKind.ElementAccessExpression &&
            unwrapTransparentExpr((parent as ts.ElementAccessExpression).expression) === node);
        if (!isReceiver) {
          this.emit(
            "E3004",
            sc.nameNode,
            `'${sc.method}' produces a borrowed 'Slice' and can only be used as a borrowed argument or method receiver`,
            { kind: "borrow-temp-position" },
          );
        }
        this.walkNode(sc.recvExpr, fnDepth, minCaptureDepth);
        if (unwrapParens(sc.call.expression).kind === SyntaxKind.ElementAccessExpression) {
          this.walkNode(sc.nameNode, fnDepth, minCaptureDepth);
        }
        for (const a of args) this.walkNode(a, fnDepth, minCaptureDepth);
        return;
      }
    }

    // 2. Call to a strict/rt function: check E3004 / E3005 / E3006 / E3008 + T013!
    if (node.kind === SyntaxKind.CallExpression) {
      const strictTarget = this.resolveStrictCallee(node);
      if (strictTarget) {
        this.walkNode(callee, fnDepth, minCaptureDepth);
        const resolvedCall = this.ctx.managedCallTargets.get(node);
        const paramList = resolvedCall?.concreteParams ?? strictTarget.sig.params;
        this.walkCallArgs(node, args, fnDepth, minCaptureDepth, {
          getBorrowMode(i) {
            const pTy: StrictType | undefined = paramList[i]?.type;
            return pTy?.k === "ref" ? "ref" : pTy?.k === "mut" ? "mut" : undefined;
          },
          isParamOwned(i) {
            const pTy: StrictType | undefined = paramList[i]?.type;
            return pTy !== undefined && isOwnedStrictType(pTy);
          },
          invalidPlaceMsg:
            "A borrowed argument to a strict/rt function must be a variable, field path, or 'v.borrowSlice(start, end)'",
          checkConflicts: true,
        });
        return;
      }
    }

    // 2b. `rtAudioKernel<S>(render)` validation (E2013)
    if (
      node.kind === SyntaxKind.CallExpression &&
      (callee.kind === SyntaxKind.Identifier || callee.kind === SyntaxKind.PropertyAccessExpression) &&
      this.ctx.resolveCoreName(callee) === "rtAudioKernel"
    ) {
      this.checkRtAudioKernelCall(node, args);
    }

    // 3. Container mutator call on managed Array/Map/Set (`arr.push(v)`, `map.set(k, v)`, `set.add(v)`) -> E3007
    //    AND mutating method (including `[Symbol.dispose]()`) on a `Ref<...>` borrow in managed -> E3006.
    const calleeMem = this.memberKeysOf(callee, true);
    if (calleeMem) {
      const recv = unwrapTransparentExpr(calleeMem.base);
      const recvPlace = this.placeOf(recv) ?? this.borrowRootOf(recv);
      const mutMethod = calleeMem.keys.find((k) => REF_MUTATING_METHODS.has(k));
      if (recvPlace?.borrow === "ref" && mutMethod !== undefined) {
        this.emit(
          "E3006",
          calleeMem.keyNode,
          `Cannot call mutating method '.${mutMethod}' through 'Ref' borrow '${recvPlace.name}'`,
          { variable: recvPlace.name, kind: "readonly-ref" },
        );
      }
      if (calleeMem.keys.some((k) => MANAGED_CONTAINER_MUTATORS.has(k))) {
        const recvTy = this.ctx.host.getTypeAtLocation(recv);
        if (recvTy !== undefined && isManagedCollectionTsType(this.ctx, recvTy)) {
          for (const a of args) {
            if (this.exprIsOwned(a)) {
              this.emit(
                "E3007",
                a,
                "Owned native value cannot be stored in a managed container",
                { kind: "managed-container" },
              );
            }
          }
        }
      }
    } else if (callee.kind === SyntaxKind.ElementAccessExpression) {
      const ea = callee as ts.ElementAccessExpression;
      if (this.isSymbolDisposeKey(ea.argumentExpression)) {
        const recvPlace = this.placeOf(ea.expression) ?? this.borrowRootOf(ea.expression);
        if (recvPlace?.borrow === "ref") {
          this.emit(
            "E3006",
            ea.argumentExpression,
            `Cannot call mutating method '[Symbol.dispose]' through 'Ref' borrow '${recvPlace.name}'`,
            { variable: recvPlace.name, kind: "readonly-ref" },
          );
        }
      }
    }

    // 3b. `Spawn.isolate` / `Spawn.isolateWithAlloc` (direct method call, destructured `const { isolate } = spawn`, or aliased reference)
    if (node.kind === SyntaxKind.CallExpression) {
      const spawnKind = this.resolveSpawnIsolateKind(node, calleeMem);
      if (spawnKind !== undefined) {
        this.checkSpawnIsolateCall(node, args, spawnKind === "isolateWithAlloc");
      }
    }

    // 4. `new Map(...)` / `new Set(...)` / `new Array(...)` / `Array.of(...)` with owned values or type args -> E3007
    if (node.kind === SyntaxKind.NewExpression) {
      const resTy = this.ctx.host.getTypeAtLocation(node);
      if (resTy && isManagedCollectionTsType(this.ctx, resTy)) {
        for (const ta of node.typeArguments ?? []) {
          if (this.isOwnedTypeNode(ta)) {
            this.emit(
              "E3007",
              ta,
              "Managed container cannot be instantiated with an owned native type",
              { kind: "managed-container" },
            );
          }
        }
        for (const a of args) {
          if (this.exprIsOwned(a)) {
            this.emit(
              "E3007",
              a,
              "Owned native value cannot be stored in a managed container",
              { kind: "managed-container" },
            );
          }
        }
      }
    } else if (node.kind === SyntaxKind.CallExpression) {
      const sigDeclHandle = this.ctx.host.checker.getResolvedSignature(node)?.declaration;
      const sigDecl = sigDeclHandle?.resolve();
      const isArrayOfDecl =
        sigDecl?.kind === SyntaxKind.MethodSignature &&
        (sigDecl as ts.MethodSignatureDeclaration).name.kind === SyntaxKind.Identifier &&
        ((sigDecl as ts.MethodSignatureDeclaration).name as ts.Identifier).text === "of" &&
        sigDecl.parent?.kind === SyntaxKind.InterfaceDeclaration &&
        (sigDecl.parent as ts.InterfaceDeclaration).name.text === "ArrayConstructor" &&
        this.ctx.host.isFromDefaultLibrary(sigDeclHandle);
      let isDirectArrayOf = false;
      if (!isArrayOfDecl && calleeMem?.keys.includes("of")) {
        const recvTy = this.ctx.host.getTypeAtLocation(unwrapTransparentExpr(calleeMem.base));
        const rSym = recvTy ? getOwnerSymbol(recvTy) : undefined;
        isDirectArrayOf =
          rSym !== undefined &&
          this.ctx.host.isPureDefaultLibrarySymbol(rSym) &&
          rSym.name === "ArrayConstructor";
      }
      if (isArrayOfDecl || isDirectArrayOf) {
        for (const a of args) {
          if (this.exprIsOwned(a)) {
            this.emit(
              "E3007",
              a,
              "Owned native value cannot be stored in a managed container",
              { kind: "managed-container" },
            );
          }
        }
      }
    }

    // 5. Generic managed call passing Ref/Mut borrow by value (when callee is NOT a strict/rt function):
    //    Enforce E3004 / E3005 / E3006 / E3008 when the managed callee takes Ref/Mut parameters,
    //    plus receiver-vs-arg0 self-aliasing E3005 for `Vec.extendFromSlice` / `Slice.copyFrom` and `.call`/`.apply` forwarding.
    const isCoreVecOrSliceTsType = (t: Type | undefined): boolean => {
      if (!t) return false;
      if (t.isUnionType()) return (t.getTypes() ?? []).some((m) => isCoreVecOrSliceTsType(m));
      const ownerSym = getOwnerSymbol(t);
      return (
        ownerSym !== undefined &&
        this.ctx.isTopLevelCoreExport(ownerSym) &&
        (ownerSym.name === "Vec" || ownerSym.name === "Slice")
      );
    };
    const pushRecvMutUses = (recvExpr: Node, argIndex: number, target: ManagedCallUse[]): void => {
      const recv = unwrapTransparentExpr(recvExpr);
      const recvPlace = this.placeOf(recv);
      if (recvPlace) {
        target.push({
          symId: recvPlace.symId,
          name: recvPlace.name,
          mode: "mut",
          node: recv,
          path: recvPlace.path,
          slice: recvPlace.slice,
          argIndex,
          ...(recvPlace.sliceAnchor ? { sliceAnchor: recvPlace.sliceAnchor } : {}),
        });
      } else {
        for (const root of this.borrowRootsOf(recv)) {
          target.push({
            symId: root.symId,
            name: root.name,
            mode: "mut",
            node: recv,
            path: [],
            slice: false,
            argIndex,
          });
        }
      }
    };
    const initialUses: ManagedCallUse[] = [];
    if (
      calleeMem &&
      node.kind === SyntaxKind.CallExpression &&
      (calleeMem.keys.includes("extendFromSlice") || calleeMem.keys.includes("copyFrom"))
    ) {
      const recv = unwrapTransparentExpr(calleeMem.base);
      if (isCoreVecOrSliceTsType(this.ctx.host.getTypeAtLocation(recv))) {
        pushRecvMutUses(recv, -1, initialUses);
      }
    }
    const resolvedCallDecl = this.ctx.host.checker.getResolvedSignature(node)?.declaration?.resolve();
    let managedCalleeParamBorrows: readonly ("ref" | "mut" | undefined)[] | undefined;
    if (
      resolvedCallDecl &&
      SIGNATURE_DECL_KINDS.has(resolvedCallDecl.kind) &&
      resolvedCallDecl.kind !== SyntaxKind.FunctionType
    ) {
      const direct = this.signatureBorrowsWithMethodContext(resolvedCallDecl);
      if (
        direct &&
        (direct.some(Boolean) ||
          (resolvedCallDecl.kind !== SyntaxKind.MethodSignature &&
            resolvedCallDecl.kind !== SyntaxKind.CallSignature &&
            resolvedCallDecl.kind !== SyntaxKind.ConstructSignature))
      ) {
        managedCalleeParamBorrows = direct;
      }
    }
    managedCalleeParamBorrows ??= this.getManagedCalleeParamBorrows(callee);
    if (
      calleeMem &&
      node.kind === SyntaxKind.CallExpression &&
      !managedCalleeParamBorrows.some(Boolean) &&
      (calleeMem.keys.includes("call") || calleeMem.keys.includes("apply") || calleeMem.keys.includes("bind"))
    ) {
      const fnTarget = unwrapTransparentExpr(calleeMem.base);
      const targetBorrows = this.getManagedCalleeParamBorrows(fnTarget);
      const targetMem = this.memberKeysOf(fnTarget, true);
      const targetMutMethod = targetMem?.keys.find((k) => REF_MUTATING_METHODS.has(k));
      const isVecSliceSelfMethod =
        targetMem !== undefined &&
        (targetMem.keys.includes("extendFromSlice") || targetMem.keys.includes("copyFrom")) &&
        isCoreVecOrSliceTsType(this.ctx.host.getTypeAtLocation(unwrapTransparentExpr(targetMem.base)));
      if (calleeMem.keys.includes("call")) {
        if (targetMutMethod !== undefined && !isVecSliceSelfMethod && args[0]) {
          const thisPlace = this.placeOf(args[0]) ?? this.borrowRootOf(args[0]);
          if (thisPlace?.borrow === "ref") {
            this.emit(
              "E3006",
              calleeMem.keyNode,
              `Cannot call mutating method '.${targetMutMethod}' through 'Ref' borrow '${thisPlace.name}'`,
              { variable: thisPlace.name, kind: "readonly-ref" },
            );
          }
        }
        if (isVecSliceSelfMethod) {
          managedCalleeParamBorrows = ["mut", ...targetBorrows];
        } else if (targetBorrows.some(Boolean)) {
          managedCalleeParamBorrows = [undefined, ...targetBorrows];
        }
      } else if (calleeMem.keys.includes("apply") || calleeMem.keys.includes("bind")) {
        const isBind = calleeMem.keys.includes("bind");
        if (targetMutMethod !== undefined && args[0]) {
          const thisPlace = this.placeOf(args[0]) ?? this.borrowRootOf(args[0]);
          if (thisPlace?.borrow === "ref") {
            this.emit(
              "E3006",
              calleeMem.keyNode,
              `Cannot call mutating method '.${targetMutMethod}' through 'Ref' borrow '${thisPlace.name}'`,
              { variable: thisPlace.name, kind: "readonly-ref" },
            );
          }
        }
        if (targetBorrows.some(Boolean) || isVecSliceSelfMethod) {
          this.emit(
            "E3008",
            node,
            isBind
              ? "Cannot bind a function with 'Ref'/'Mut' borrow parameters via '.bind()'; call it directly"
              : "Cannot invoke a function with 'Ref'/'Mut' borrow parameters via '.apply()'; call it directly",
            { kind: "invalid-borrow-place" },
          );
        }
      }
    }
    this.walkNode(callee, fnDepth, minCaptureDepth);
    this.walkCallArgs(node, args, fnDepth, minCaptureDepth, {
      getBorrowMode: (i) => managedCalleeParamBorrows[i],
      invalidPlaceMsg:
        "A borrowed argument must be a variable, field path, or 'v.borrowSlice(start, end)'",
      checkConflicts: managedCalleeParamBorrows.some(Boolean) || initialUses.length > 0,
      ...(initialUses.length > 0 ? { initialUses } : {}),
    });
  }

  private walkCallArgs(
    node: ts.CallExpression | ts.NewExpression,
    args: readonly Node[],
    fnDepth: number,
    minCaptureDepth: number,
    opts: {
      readonly getBorrowMode: (i: number) => "ref" | "mut" | undefined;
      readonly isParamOwned?: (i: number) => boolean;
      readonly invalidPlaceMsg: string;
      readonly checkConflicts: boolean;
      readonly initialUses?: readonly ManagedCallUse[];
    },
  ): void {
    const uses: ManagedCallUse[] = opts.initialUses ? [...opts.initialUses] : [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      const bMode = opts.getBorrowMode(i);
      if (bMode) {
        const inner = unwrapTransparentExpr(arg);
        const place = this.placeOf(inner);
        if (!place) {
          this.emit("E3008", inner, opts.invalidPlaceMsg, { kind: "invalid-borrow-place" });
          this.walkNode(arg, fnDepth, minCaptureDepth);
        } else {
          if (bMode === "mut" && place.borrow === "ref") {
            this.emit(
              "E3006",
              inner,
              `'${place.name}' is borrowed as 'Ref' and cannot be passed as 'Mut'`,
              { variable: place.name, kind: "readonly-ref" },
            );
          }
          if (bMode === "mut") {
            this.checkMutOwnedStructInvariance(node, i, inner);
          }
          uses.push({
            symId: place.symId,
            name: place.name,
            mode: bMode,
            node: inner,
            path: place.path,
            slice: place.slice,
            argIndex: i,
            ...(place.sliceAnchor ? { sliceAnchor: place.sliceAnchor } : {}),
          });
          // Walk inner subexpressions without falsely flagging borrowSlice/view as escaping.
          const sc = this.sliceCallInfo(inner);
          if (sc) {
            this.walkNode(sc.recvExpr, fnDepth, minCaptureDepth);
            if (unwrapParens(sc.call.expression).kind === SyntaxKind.ElementAccessExpression) {
              this.walkNode(sc.nameNode, fnDepth, minCaptureDepth);
            }
            for (const sa of sc.call.arguments) this.walkNode(sa, fnDepth, minCaptureDepth);
          } else {
            this.walkNode(arg, fnDepth, minCaptureDepth);
          }
        }
      } else {
        this.checkNoBorrowEscapeValue(arg);
        if (opts.checkConflicts) {
          const inner = unwrapParens(arg);
          const place = this.placeOf(inner);
          if (
            place &&
            place.path.length === 0 &&
            !place.slice &&
            (this.exprIsOwned(inner) || (opts.isParamOwned?.(i) ?? false))
          ) {
            uses.push({
              symId: place.symId,
              name: place.name,
              mode: "move",
              node: inner,
              path: [],
              slice: false,
              argIndex: i,
            });
          }
        }
        this.walkNode(arg, fnDepth, minCaptureDepth);
      }
    }

    if (!opts.checkConflicts) return;

    const reportedE3005 = new Set<Node>();
    for (let j = 0; j < uses.length; j++) {
      const u = uses[j]!;
      const conflict = uses
        .slice(0, j)
        .find(
          (w) =>
            w.symId === u.symId &&
            (w.mode !== "ref" || u.mode !== "ref") &&
            !(w.slice && u.slice) &&
            pathsOverlap(w.path, u.path),
        );
      if (conflict && !reportedE3005.has(u.node)) {
        reportedE3005.add(u.node);
        const conflictPos = rangeOfOffsets(
          this.ctx.sf,
          conflict.node.getStart(this.ctx.sf),
          conflict.node.getEnd(),
        ).start;
        this.emit(
          "E3005",
          u.node,
          `'${u.name}' is borrowed/used mutably in another argument of this call`,
          { variable: u.name, conflictAt: conflictPos },
        );
      }
    }

    if (node.kind === SyntaxKind.CallExpression) {
      const groups = collectSliceOverlapGroups(uses, (u) => u.symId);
      if (groups.length > 0) {
        if (callHasOptionalChain(node)) {
          this.emit(
            "E3005",
            node,
            "Optional chaining ('?.') cannot be combined with potentially overlapping borrowed 'Slice' arguments; narrow with 'if' before calling",
            { kind: "optional-chain-slice-overlap" },
          );
        } else {
          this.ctx.managedSliceGroups.set(node, groups);
        }
      }
    }
  }

  private bindDeclTypeParams(
    typeParams: readonly ts.TypeParameterDeclaration[] | undefined,
    typeArgs: readonly ts.TypeNode[] | undefined,
    outerEnv: TypeParamEnv,
  ): TypeParamEnv {
    if (!typeParams || typeParams.length === 0) return outerEnv;
    const next = new Map<number, TypeParamEnvEntry>(outerEnv);
    for (let i = 0; i < typeParams.length; i++) {
      const tp = typeParams[i]!;
      const explicitArg = typeArgs?.[i];
      const argNode = explicitArg ?? tp.defaultType;
      if (!argNode) continue;
      const tpSym = this.ctx.resolveSymbol(tp.name);
      if (tpSym) {
        next.set(tpSym.id, { tn: argNode, env: explicitArg ? outerEnv : new Map(next) });
      }
    }
    return next;
  }

  private borrowModeFromAstType(
    tn: ts.TypeNode | undefined,
    tparamEnv: TypeParamEnv,
    seenSyms: ReadonlySet<number> = EMPTY_SEEN_SYMS,
  ): "ref" | "mut" | undefined {
    if (!tn) return undefined;
    let cur = tn;
    while (cur.kind === SyntaxKind.ParenthesizedType) {
      cur = (cur as ts.ParenthesizedTypeNode).type;
    }
    if (cur.kind !== SyntaxKind.TypeReference) return undefined;
    const tr = cur as ts.TypeReferenceNode;
    const sym = this.ctx.resolveSymbol(tr.typeName);
    if (!sym) return borrowModeFromTypeNode(this.ctx.host, cur);
    if (isTopLevelCoreExport(this.ctx.host, sym)) {
      if (sym.name === "Ref") return "ref";
      if (sym.name === "Mut") return "mut";
      return undefined;
    }
    if (seenSyms.has(sym.id)) return undefined;
    const nextSeen = new Set(seenSyms);
    nextSeen.add(sym.id);
    const bound = tparamEnv.get(sym.id);
    if (bound) {
      return this.borrowModeFromAstType(bound.tn, bound.env, nextSeen);
    }
    for (const dh of sym.declarations) {
      const d = dh.resolve();
      if (d?.kind === SyntaxKind.TypeAliasDeclaration) {
        const ta = d as ts.TypeAliasDeclaration;
        const nextEnv = this.bindDeclTypeParams(ta.typeParameters, tr.typeArguments, tparamEnv);
        const hit = this.borrowModeFromAstType(ta.type, nextEnv, nextSeen);
        if (hit) return hit;
      }
    }
    return undefined;
  }

  private extractParamBorrowsFromSignatureDecl(
    decl: Node | undefined,
    tparamEnv: TypeParamEnv = EMPTY_TPARAM_ENV,
  ): readonly ("ref" | "mut" | undefined)[] | undefined {
    if (!decl || !SIGNATURE_DECL_KINDS.has(decl.kind)) return undefined;
    return nonThisParams((decl as ts.SignatureDeclaration).parameters).map((p) =>
      this.borrowModeFromAstType(p.type, tparamEnv),
    );
  }

  private signatureBorrowsWithMethodContext(
    decl: Node,
  ): readonly ("ref" | "mut" | undefined)[] | undefined {
    if (!SIGNATURE_DECL_KINDS.has(decl.kind)) return undefined;
    const ctxBorrows =
      decl.kind === SyntaxKind.MethodDeclaration
        ? this.contextualParamBorrowsOf(decl as ts.FunctionLikeDeclaration)
        : undefined;
    return nonThisParams((decl as ts.SignatureDeclaration).parameters).map(
      (p, i) => borrowModeFromTypeNode(this.ctx.host, p.type) ?? (!p.type ? ctxBorrows?.[i] : undefined),
    );
  }

  private extractParamBorrowsFromTsType(
    t: Type | undefined,
    allowConstruct = false,
  ): readonly ("ref" | "mut" | undefined)[] | undefined {
    if (!t) return undefined;
    const checker = this.ctx.host.checker;
    const nn = checker.getNonNullableType(t);
    if (!nn) return undefined;
    const sigs = checker.getSignaturesOfType(nn, SignatureKind.Call);
    const allSigs =
      allowConstruct && sigs.length === 0
        ? checker.getSignaturesOfType(nn, SignatureKind.Construct)
        : sigs;
    let merged: readonly ("ref" | "mut" | undefined)[] | undefined;
    for (const sig of allSigs) {
      const decl = sig.declaration?.resolve();
      const hit = this.extractParamBorrowsFromSignatureDecl(decl);
      if (hit && hit.some(Boolean)) {
        merged = merged ? mergeParamBorrowLists(merged, hit) : hit;
      }
    }
    return merged;
  }

  private extractParamBorrowsFromMembers(
    members: readonly ts.TypeElement[],
    path: readonly CtxPathStep[],
    memberEnv: TypeParamEnv,
  ): readonly ("ref" | "mut" | undefined)[] | undefined {
    if (path.length === 0) {
      let merged: readonly ("ref" | "mut" | undefined)[] | undefined;
      for (const m of members) {
        if (m.kind === SyntaxKind.CallSignature || m.kind === SyntaxKind.ConstructSignature) {
          const hit = this.extractParamBorrowsFromSignatureDecl(m, memberEnv);
          if (hit) merged = merged ? mergeParamBorrowLists(merged, hit) : hit;
        }
      }
      return merged?.some(Boolean) ? merged : undefined;
    }

    const step = path[path.length - 1]!;
    const rest = path.slice(0, -1);
    if (step.k === "ret") {
      for (const m of members) {
        if (m.kind === SyntaxKind.CallSignature || m.kind === SyntaxKind.ConstructSignature) {
          const sig = m as ts.CallSignatureDeclaration | ts.ConstructSignatureDeclaration;
          const hit = this.extractParamBorrowsFromTypeNode(sig.type, rest, EMPTY_SEEN_SYMS, memberEnv);
          if (hit?.some(Boolean)) return hit;
        }
      }
      return undefined;
    }

    if (step.k === "prop") {
      for (const m of members) {
        if (m.kind === SyntaxKind.MethodSignature) {
          const ms = m as ts.MethodSignatureDeclaration;
          if (ms.name && this.propKeyOf(ms.name) === step.name) {
            if (rest.length === 0) {
              const hit = this.extractParamBorrowsFromSignatureDecl(ms, memberEnv);
              if (hit?.some(Boolean)) return hit;
            } else if (rest[rest.length - 1]!.k === "ret") {
              const hit = this.extractParamBorrowsFromTypeNode(
                ms.type,
                rest.slice(0, -1),
                EMPTY_SEEN_SYMS,
                memberEnv,
              );
              if (hit?.some(Boolean)) return hit;
            }
          }
        } else if (m.kind === SyntaxKind.PropertySignature) {
          const ps = m as ts.PropertySignatureDeclaration;
          if (ps.name && this.propKeyOf(ps.name) === step.name) {
            const hit = this.extractParamBorrowsFromTypeNode(ps.type, rest, EMPTY_SEEN_SYMS, memberEnv);
            if (hit?.some(Boolean)) return hit;
          }
        }
      }
    }

    for (const m of members) {
      if (m.kind === SyntaxKind.IndexSignature) {
        const hit = this.extractParamBorrowsFromTypeNode(
          (m as ts.IndexSignatureDeclaration).type,
          rest,
          EMPTY_SEEN_SYMS,
          memberEnv,
        );
        if (hit?.some(Boolean)) return hit;
      }
    }
    return undefined;
  }

  private extractParamBorrowsFromHeritageBase(
    bt: ts.ExpressionWithTypeArguments,
    path: readonly CtxPathStep[],
    seen: ReadonlySet<number>,
    tparamEnv: TypeParamEnv,
  ): readonly ("ref" | "mut" | undefined)[] | undefined {
    const sym = this.ctx.resolveSymbol(bt.expression);
    if (!sym) return undefined;
    if (this.ctx.host.isPureDefaultLibrarySymbol(sym) && UNWRAP_UTIL_TYPE_NAMES.has(sym.name)) {
      return this.extractParamBorrowsFromTypeNode(bt.typeArguments?.[0], path, seen, tparamEnv);
    }
    if (seen.has(sym.id)) return undefined;
    const nextSeen = new Set(seen);
    nextSeen.add(sym.id);
    return this.extractParamBorrowsFromSymbolDecls(sym, bt.typeArguments, path, nextSeen, tparamEnv);
  }

  private extractParamBorrowsFromSymbolDecls(
    sym: TsSymbol,
    typeArgs: readonly ts.TypeNode[] | undefined,
    path: readonly CtxPathStep[],
    seen: ReadonlySet<number>,
    tparamEnv: TypeParamEnv,
  ): readonly ("ref" | "mut" | undefined)[] | undefined {
    for (const dHandle of sym.declarations) {
      const d = dHandle.resolve();
      if (!d) continue;
      if (d.kind === SyntaxKind.TypeAliasDeclaration) {
        const ta = d as ts.TypeAliasDeclaration;
        const nextEnv = this.bindDeclTypeParams(ta.typeParameters, typeArgs, tparamEnv);
        const hit = this.extractParamBorrowsFromTypeNode(ta.type, path, seen, nextEnv);
        if (hit) return hit;
      } else if (d.kind === SyntaxKind.InterfaceDeclaration) {
        const iface = d as ts.InterfaceDeclaration;
        const nextEnv = this.bindDeclTypeParams(iface.typeParameters, typeArgs, tparamEnv);
        const hit = this.extractParamBorrowsFromMembers(iface.members, path, nextEnv);
        if (hit) return hit;
        for (const hc of iface.heritageClauses ?? []) {
          if (hc.token !== SyntaxKind.ExtendsKeyword) continue;
          for (const bt of hc.types) {
            const baseHit = this.extractParamBorrowsFromHeritageBase(bt, path, seen, nextEnv);
            if (baseHit) return baseHit;
          }
        }
      }
    }
    return undefined;
  }

  private extractParamBorrowsFromTypeNode(
    tn: ts.TypeNode | undefined,
    path: readonly CtxPathStep[] = [],
    seen: ReadonlySet<number> = EMPTY_SEEN_SYMS,
    tparamEnv: TypeParamEnv = EMPTY_TPARAM_ENV,
  ): readonly ("ref" | "mut" | undefined)[] | undefined {
    if (!tn) return undefined;
    let cur: ts.TypeNode = tn;
    while (
      cur.kind === SyntaxKind.ParenthesizedType ||
      (cur.kind === SyntaxKind.TypeOperator &&
        (cur as ts.TypeOperatorNode).operator === SyntaxKind.ReadonlyKeyword)
    ) {
      cur =
        cur.kind === SyntaxKind.ParenthesizedType
          ? (cur as ts.ParenthesizedTypeNode).type
          : (cur as ts.TypeOperatorNode).type;
    }
    if (cur.kind === SyntaxKind.UnionType) {
      const members = (cur as ts.UnionTypeNode).types.filter(
        (m) =>
          m.kind !== SyntaxKind.UndefinedKeyword &&
          m.kind !== SyntaxKind.NullKeyword &&
          !(m.kind === SyntaxKind.LiteralType && (m as ts.LiteralTypeNode).literal.kind === SyntaxKind.NullKeyword),
      );
      if (members.length === 1) {
        return this.extractParamBorrowsFromTypeNode(members[0], path, seen, tparamEnv);
      }
      return undefined;
    }
    if (cur.kind === SyntaxKind.TypeReference) {
      const tr = cur as ts.TypeReferenceNode;
      const sym = this.ctx.resolveSymbol(tr.typeName);
      if (!sym) return undefined;
      const bound = tparamEnv.get(sym.id);
      if (bound) {
        if (seen.has(sym.id)) return undefined;
        const nextSeen = new Set(seen);
        nextSeen.add(sym.id);
        return this.extractParamBorrowsFromTypeNode(bound.tn, path, nextSeen, bound.env);
      }
      if (this.ctx.host.isPureDefaultLibrarySymbol(sym)) {
        if (UNWRAP_UTIL_TYPE_NAMES.has(sym.name)) {
          return this.extractParamBorrowsFromTypeNode(tr.typeArguments?.[0], path, seen, tparamEnv);
        }
        if (path.length > 0) {
          const step = path[path.length - 1]!;
          const rest = path.slice(0, -1);
          if (step.k === "elem" && (sym.name === "Array" || sym.name === "ReadonlyArray")) {
            return this.extractParamBorrowsFromTypeNode(
              tr.typeArguments?.[0],
              rest,
              EMPTY_SEEN_SYMS,
              tparamEnv,
            );
          }
          if ((step.k === "prop" || step.k === "elem") && sym.name === "Record") {
            return this.extractParamBorrowsFromTypeNode(
              tr.typeArguments?.[1],
              rest,
              EMPTY_SEEN_SYMS,
              tparamEnv,
            );
          }
        }
      }
      if (seen.has(sym.id)) return undefined;
      const nextSeen = new Set(seen);
      nextSeen.add(sym.id);
      return this.extractParamBorrowsFromSymbolDecls(sym, tr.typeArguments, path, nextSeen, tparamEnv);
    }
    if (cur.kind === SyntaxKind.TypeLiteral) {
      return this.extractParamBorrowsFromMembers((cur as ts.TypeLiteralNode).members, path, tparamEnv);
    }
    if (path.length === 0) {
      if (cur.kind === SyntaxKind.FunctionType || cur.kind === SyntaxKind.ConstructorType) {
        return this.extractParamBorrowsFromSignatureDecl(cur, tparamEnv);
      }
      return undefined;
    }

    const step = path[path.length - 1]!;
    const rest = path.slice(0, -1);
    if (step.k === "ret") {
      if (cur.kind === SyntaxKind.FunctionType || cur.kind === SyntaxKind.ConstructorType) {
        return this.extractParamBorrowsFromTypeNode(
          (cur as ts.FunctionTypeNode | ts.ConstructorTypeNode).type,
          rest,
          EMPTY_SEEN_SYMS,
          tparamEnv,
        );
      }
      return undefined;
    }
    if (step.k === "elem") {
      if (cur.kind === SyntaxKind.ArrayType) {
        return this.extractParamBorrowsFromTypeNode(
          (cur as ts.ArrayTypeNode).elementType,
          rest,
          EMPTY_SEEN_SYMS,
          tparamEnv,
        );
      }
      if (cur.kind === SyntaxKind.TupleType) {
        const elems = (cur as ts.TupleTypeNode).elements;
        const raw = elems[step.index];
        const elTy = raw?.kind === SyntaxKind.NamedTupleMember ? (raw as ts.NamedTupleMember).type : raw;
        return this.extractParamBorrowsFromTypeNode(
          elTy as ts.TypeNode | undefined,
          rest,
          EMPTY_SEEN_SYMS,
          tparamEnv,
        );
      }
    }
    return undefined;
  }

  private extractParamBorrowsFromExprPath(
    expr: Node,
    tailSteps: readonly CtxPathStep[],
  ): readonly ("ref" | "mut" | undefined)[] | undefined {
    const lhsSteps: CtxPathStep[] = [...tailSteps];
    let target: Node = unwrapParens(expr);
    for (;;) {
      const sym = this.resolveManagedCalleeSymbol(target);
      if (sym) {
        for (const dh of sym.declarations) {
          const d = dh.resolve();
          if (!d) continue;
          if (d.kind === SyntaxKind.MethodSignature) {
            const ms = d as ts.MethodSignatureDeclaration;
            if (lhsSteps.length === 0) {
              const hit = this.extractParamBorrowsFromSignatureDecl(ms);
              if (hit?.some(Boolean)) return hit;
            } else if (lhsSteps[lhsSteps.length - 1]!.k === "ret") {
              const hit = this.extractParamBorrowsFromTypeNode(ms.type, lhsSteps.slice(0, -1));
              if (hit?.some(Boolean)) return hit;
            }
          }
          if (
            (d.kind === SyntaxKind.VariableDeclaration ||
              d.kind === SyntaxKind.Parameter ||
              d.kind === SyntaxKind.PropertyDeclaration ||
              d.kind === SyntaxKind.PropertySignature) &&
            (d as ts.VariableDeclaration).type
          ) {
            const hit = this.extractParamBorrowsFromTypeNode((d as ts.VariableDeclaration).type, lhsSteps);
            if (hit?.some(Boolean)) return hit;
          }
        }
      }
      if (target.kind === SyntaxKind.PropertyAccessExpression) {
        const pa = target as ts.PropertyAccessExpression;
        lhsSteps.push({ k: "prop", name: pa.name.text });
        target = unwrapParens(pa.expression);
        continue;
      }
      if (target.kind === SyntaxKind.ElementAccessExpression) {
        const ea = target as ts.ElementAccessExpression;
        const staticKey = this.staticOrLiteralKeyOf(ea.argumentExpression);
        const idxNum = staticKey !== undefined ? Number(staticKey) : NaN;
        if (Number.isInteger(idxNum) && idxNum >= 0) {
          lhsSteps.push({ k: "elem", index: idxNum });
        } else if (staticKey !== undefined) {
          lhsSteps.push({ k: "prop", name: staticKey });
        } else {
          lhsSteps.push({ k: "elem", index: 0 });
        }
        target = unwrapParens(ea.expression);
        continue;
      }
      return undefined;
    }
  }

  private extractContextualTypeBorrows(
    fn: ts.FunctionLikeDeclaration,
  ): readonly ("ref" | "mut" | undefined)[] | undefined {
    let ctxTy: Type | undefined;
    if (fn.kind === SyntaxKind.MethodDeclaration) {
      if (fn.parent?.kind !== SyntaxKind.ObjectLiteralExpression) return undefined;
      const mName = (fn as ts.MethodDeclaration).name;
      const key = mName ? this.propKeyOf(mName) : undefined;
      if (key === undefined) return undefined;
      const objTy = this.ctx.host.checker.getContextualType(fn.parent as ts.Expression);
      const prop = objTy ? this.ctx.host.getPropertyOfType(objTy, key) : undefined;
      ctxTy = prop ? this.ctx.host.getDeclaredSymbolType(prop) : undefined;
    } else if (fn.kind === SyntaxKind.ArrowFunction || fn.kind === SyntaxKind.FunctionExpression) {
      ctxTy = this.ctx.host.checker.getContextualType(fn as ts.Expression);
    }
    return this.extractParamBorrowsFromTsType(ctxTy);
  }

  private contextualParamBorrowsOf(
    fn: ts.FunctionLikeDeclaration,
  ): readonly ("ref" | "mut" | undefined)[] | undefined {
    const steps: CtxPathStep[] = [];
    let cur: Node;
    if (fn.kind === SyntaxKind.MethodDeclaration) {
      if (fn.parent?.kind !== SyntaxKind.ObjectLiteralExpression) return undefined;
      const mName = (fn as ts.MethodDeclaration).name;
      const key = mName ? this.propKeyOf(mName) : undefined;
      if (key === undefined) return undefined;
      steps.push({ k: "prop", name: key });
      cur = fn.parent;
    } else if (fn.kind === SyntaxKind.ArrowFunction || fn.kind === SyntaxKind.FunctionExpression) {
      cur = fn;
    } else {
      return undefined;
    }

    while (cur.parent) {
      const p = cur.parent;
      if (
        p.kind === SyntaxKind.ParenthesizedExpression ||
        (p.kind === SyntaxKind.ConditionalExpression &&
          ((p as ts.ConditionalExpression).whenTrue === cur ||
            (p as ts.ConditionalExpression).whenFalse === cur)) ||
        (p.kind === SyntaxKind.BinaryExpression &&
          ((p as ts.BinaryExpression).operatorToken.kind === SyntaxKind.QuestionQuestionToken ||
            (p as ts.BinaryExpression).operatorToken.kind === SyntaxKind.AmpersandAmpersandToken ||
            (p as ts.BinaryExpression).operatorToken.kind === SyntaxKind.BarBarToken ||
            (p as ts.BinaryExpression).operatorToken.kind === SyntaxKind.CommaToken))
      ) {
        cur = p;
        continue;
      }
      if (p.kind === SyntaxKind.PropertyAssignment && (p as ts.PropertyAssignment).initializer === cur) {
        const pa = p as ts.PropertyAssignment;
        if (pa.parent?.kind !== SyntaxKind.ObjectLiteralExpression) break;
        const key = this.propKeyOf(pa.name);
        if (key === undefined) break;
        steps.push({ k: "prop", name: key });
        cur = pa.parent;
        continue;
      }
      if (p.kind === SyntaxKind.ArrayLiteralExpression) {
        const idx = (p as ts.ArrayLiteralExpression).elements.indexOf(cur as ts.Expression);
        if (idx < 0) break;
        steps.push({ k: "elem", index: idx });
        cur = p;
        continue;
      }
      if (p.kind === SyntaxKind.BindingElement && (p as ts.BindingElement).initializer === cur) {
        const be = p as ts.BindingElement;
        const pat = be.parent;
        if (pat?.kind === SyntaxKind.ObjectBindingPattern) {
          const propKey = be.propertyName
            ? this.propKeyOf(be.propertyName)
            : be.name?.kind === SyntaxKind.Identifier
              ? (be.name as ts.Identifier).text
              : undefined;
          if (propKey === undefined) break;
          steps.push({ k: "prop", name: propKey });
          cur = pat;
          continue;
        }
        if (pat?.kind === SyntaxKind.ArrayBindingPattern) {
          const idx = (pat as ts.ArrayBindingPattern).elements.indexOf(be);
          if (idx < 0) break;
          steps.push({ k: "elem", index: idx });
          cur = pat;
          continue;
        }
      }
      if (p.kind === SyntaxKind.SatisfiesExpression || p.kind === SyntaxKind.AsExpression) {
        const astHit = this.extractParamBorrowsFromTypeNode((p as ts.SatisfiesExpression | ts.AsExpression).type, steps);
        if (astHit) return astHit;
        break;
      }
      if (
        (p.kind === SyntaxKind.VariableDeclaration ||
          p.kind === SyntaxKind.PropertyDeclaration ||
          p.kind === SyntaxKind.Parameter) &&
        (p as ts.VariableDeclaration).initializer === cur
      ) {
        const astHit = this.extractParamBorrowsFromTypeNode((p as ts.VariableDeclaration).type, steps);
        if (astHit) return astHit;
        break;
      }
      if (p.kind === SyntaxKind.ArrowFunction && (p as ts.ArrowFunction).body === cur) {
        const af = p as ts.ArrowFunction;
        if (af.type) {
          const astHit = this.extractParamBorrowsFromTypeNode(af.type, steps);
          if (astHit) return astHit;
          break;
        }
        steps.push({ k: "ret" });
        cur = af;
        continue;
      }
      if (p.kind === SyntaxKind.ReturnStatement && (p as ts.ReturnStatement).expression === cur) {
        let anc: Node | undefined = p.parent;
        while (anc) {
          if (FUNCTION_LIKE_SCOPE_KINDS.has(anc.kind)) {
            const retTn = (anc as ts.FunctionLikeDeclaration).type;
            if (retTn) {
              const astHit = this.extractParamBorrowsFromTypeNode(retTn, steps);
              if (astHit) return astHit;
              anc = undefined;
              break;
            }
            steps.push({ k: "ret" });
            cur = anc;
            break;
          }
          anc = anc.parent;
        }
        if (anc) continue;
        break;
      }
      if (p.kind === SyntaxKind.CallExpression || p.kind === SyntaxKind.NewExpression) {
        const call = p as ts.CallExpression | ts.NewExpression;
        const callArgs = call.arguments ?? [];
        const idx = callArgs.findIndex((a) => a === cur);
        if (idx >= 0) {
          const sig = this.ctx.host.checker.getResolvedSignature(call);
          const decl = sig?.declaration?.resolve();
          if (decl && "parameters" in decl) {
            const paramDecl = nonThisParams((decl as ts.SignatureDeclaration).parameters)[idx];
            if (paramDecl?.type) {
              const astHit = this.extractParamBorrowsFromTypeNode(paramDecl.type, steps);
              if (astHit) return astHit;
            }
          }
        }
        break;
      }
      if (
        p.kind === SyntaxKind.BinaryExpression &&
        (p as ts.BinaryExpression).right === cur &&
        ((p as ts.BinaryExpression).operatorToken.kind === SyntaxKind.EqualsToken ||
          (p as ts.BinaryExpression).operatorToken.kind === SyntaxKind.QuestionQuestionEqualsToken ||
          (p as ts.BinaryExpression).operatorToken.kind === SyntaxKind.AmpersandAmpersandEqualsToken ||
          (p as ts.BinaryExpression).operatorToken.kind === SyntaxKind.BarBarEqualsToken)
      ) {
        const astHit = this.extractParamBorrowsFromExprPath((p as ts.BinaryExpression).left, steps);
        if (astHit) return astHit;
        break;
      }
      break;
    }
    return this.extractContextualTypeBorrows(fn);
  }

  private resolveManagedCalleeSymbol(callee: Node): TsSymbol | undefined {
    const inner = unwrapParens(callee);
    if (inner.kind === SyntaxKind.Identifier || inner.kind === SyntaxKind.PropertyAccessExpression) {
      return this.ctx.resolveSymbol(inner);
    }
    if (inner.kind === SyntaxKind.ElementAccessExpression) {
      const ea = inner as ts.ElementAccessExpression;
      const key = this.staticOrLiteralKeyOf(ea.argumentExpression);
      if (key !== undefined) {
        const recvTy = this.ctx.host.getTypeAtLocation(unwrapParens(ea.expression));
        const prop = recvTy ? this.ctx.host.getPropertyOfType(recvTy, key) : undefined;
        if (prop) return this.ctx.host.resolveAliased(prop);
      }
    }
    return undefined;
  }

  private getManagedCalleeParamBorrows(
    callee: Node,
    seenSyms = new Set<number>(),
  ): readonly ("ref" | "mut" | undefined)[] {
    const inner = unwrapTransparentExpr(callee);
    if (
      inner.kind === SyntaxKind.ArrowFunction ||
      inner.kind === SyntaxKind.FunctionExpression ||
      inner.kind === SyntaxKind.MethodDeclaration
    ) {
      const fn = inner as ts.FunctionLikeDeclaration;
      const ctxBorrows = this.contextualParamBorrowsOf(fn);
      return nonThisParams(fn.parameters).map(
        (p, i) => borrowModeFromTypeNode(this.ctx.host, p.type) ?? (!p.type ? ctxBorrows?.[i] : undefined),
      );
    }
    if (inner.kind === SyntaxKind.ConditionalExpression) {
      const ce = inner as ts.ConditionalExpression;
      return mergeParamBorrowLists(
        this.getManagedCalleeParamBorrows(ce.whenTrue, new Set(seenSyms)),
        this.getManagedCalleeParamBorrows(ce.whenFalse, new Set(seenSyms)),
      );
    }
    if (inner.kind === SyntaxKind.BinaryExpression) {
      const bin = inner as ts.BinaryExpression;
      const op = bin.operatorToken.kind;
      if (op === SyntaxKind.CommaToken || op === SyntaxKind.EqualsToken) {
        return this.getManagedCalleeParamBorrows(bin.right, seenSyms);
      }
      if (
        op === SyntaxKind.QuestionQuestionToken ||
        op === SyntaxKind.AmpersandAmpersandToken ||
        op === SyntaxKind.BarBarToken
      ) {
        return mergeParamBorrowLists(
          this.getManagedCalleeParamBorrows(bin.left, new Set(seenSyms)),
          this.getManagedCalleeParamBorrows(bin.right, new Set(seenSyms)),
        );
      }
    }
    // shortcut: higher-order call results (`getFn()(x)`) and dynamic bracket keys are not chased for managed `Ref`/`Mut` borrows; bind to a typed variable first.
    const classCtorBorrows = (
      cls: ts.ClassLikeDeclaration,
      visited = new Set<ts.ClassLikeDeclaration>(),
    ): readonly ("ref" | "mut" | undefined)[] | undefined => {
      if (visited.has(cls)) return undefined;
      visited.add(cls);
      for (const m of cls.members) {
        if (m.kind === SyntaxKind.Constructor) {
          return nonThisParams((m as ts.ConstructorDeclaration).parameters).map((p) =>
            borrowModeFromTypeNode(this.ctx.host, p.type),
          );
        }
      }
      for (const hc of cls.heritageClauses ?? []) {
        if (hc.token !== SyntaxKind.ExtendsKeyword) continue;
        for (const baseType of hc.types) {
          const baseSym = this.ctx.resolveSymbol(baseType.expression);
          for (const bd of baseSym?.declarations ?? []) {
            const br = bd.resolve();
            if (br && (br.kind === SyntaxKind.ClassDeclaration || br.kind === SyntaxKind.ClassExpression)) {
              const hit = classCtorBorrows(br as ts.ClassLikeDeclaration, visited);
              if (hit) return hit;
            }
          }
        }
      }
      return undefined;
    };

    const sym = this.resolveManagedCalleeSymbol(inner);
    if (!sym || seenSyms.has(sym.id)) {
      if (!sym) {
        return (
          this.extractParamBorrowsFromExprPath(inner, []) ??
          this.extractParamBorrowsFromTsType(this.ctx.host.getTypeAtLocation(inner), true) ??
          []
        );
      }
      return [];
    }
    seenSyms.add(sym.id);
    for (const dHandle of sym.declarations) {
      const d = dHandle.resolve();
      if (!d) continue;
      if (d.kind === SyntaxKind.ClassDeclaration || d.kind === SyntaxKind.ClassExpression) {
        const ctorHit = classCtorBorrows(d as ts.ClassLikeDeclaration);
        if (ctorHit) return ctorHit;
      }
      if (SIGNATURE_DECL_KINDS.has(d.kind) && d.kind !== SyntaxKind.FunctionType) {
        const hit = this.signatureBorrowsWithMethodContext(d);
        if (
          hit &&
          (hit.some(Boolean) ||
            (d.kind !== SyntaxKind.MethodSignature &&
              d.kind !== SyntaxKind.CallSignature &&
              d.kind !== SyntaxKind.ConstructSignature))
        ) {
          return hit;
        }
      }
      if (d.kind === SyntaxKind.VariableDeclaration || d.kind === SyntaxKind.PropertyDeclaration) {
        const decl = d as ts.VariableDeclaration | ts.PropertyDeclaration;
        const fromType = this.extractParamBorrowsFromTypeNode(decl.type);
        if (fromType?.some(Boolean)) return fromType;
        if (decl.initializer) {
          const fromInit = this.getManagedCalleeParamBorrows(decl.initializer, seenSyms);
          if (fromInit.some(Boolean)) return fromInit;
        }
      }
      if (d.kind === SyntaxKind.Parameter || d.kind === SyntaxKind.PropertySignature) {
        const fromType = this.extractParamBorrowsFromTypeNode(
          (d as ts.ParameterDeclaration | ts.PropertySignatureDeclaration).type,
        );
        if (fromType?.some(Boolean)) return fromType;
      }
      if (d.kind === SyntaxKind.PropertyAssignment) {
        const fromInit = this.getManagedCalleeParamBorrows(
          (d as ts.PropertyAssignment).initializer,
          seenSyms,
        );
        if (fromInit.some(Boolean)) return fromInit;
      }
    }
    return (
      this.extractParamBorrowsFromExprPath(inner, []) ??
      this.extractParamBorrowsFromTsType(this.ctx.host.getTypeAtLocation(inner), true) ??
      []
    );
  }

  private resolveSpawnIsolateKind(
    call: ts.CallExpression,
    calleeMem: { readonly base: Node; readonly keys: readonly string[] } | undefined,
  ): "isolate" | "isolateWithAlloc" | undefined {
    const sig = this.ctx.host.checker.getResolvedSignature(call);
    const decl = sig?.declaration?.resolve();
    if (decl?.kind === SyntaxKind.MethodSignature) {
      const ms = decl as ts.MethodSignatureDeclaration;
      const mName =
        ms.name.kind === SyntaxKind.Identifier ? (ms.name as ts.Identifier).text : undefined;
      if (mName === "isolate" || mName === "isolateWithAlloc") {
        const parent = ms.parent;
        if (
          parent?.kind === SyntaxKind.InterfaceDeclaration &&
          (parent as ts.InterfaceDeclaration).name.text === "Spawn"
        ) {
          const declSf = getSourceFileOf(parent);
          if (declSf && this.ctx.host.isTriadCorePath(declSf.fileName)) {
            return mName;
          }
        }
      }
    }
    if (
      calleeMem &&
      (calleeMem.keys.includes("isolate") || calleeMem.keys.includes("isolateWithAlloc"))
    ) {
      const recv = unwrapTransparentExpr(calleeMem.base);
      const recvTy = this.ctx.host.getTypeAtLocation(recv);
      const spawnMarker = recvTy ? this.ctx.host.getPropertyOfType(recvTy, "__triadSpawn") : undefined;
      if (spawnMarker && spawnMarker.declarations.some((d) => this.ctx.host.isTriadCorePath(d.path))) {
        return calleeMem.keys.includes("isolateWithAlloc") ? "isolateWithAlloc" : "isolate";
      }
    }
    return undefined;
  }

  private resolveTopLevelFnDecl(expr: Node): ts.FunctionDeclaration | undefined {
    const inner = unwrapParens(expr);
    let sym: TsSymbol | undefined;
    if (inner.kind === SyntaxKind.Identifier) {
      sym = this.ctx.resolveSymbol(inner);
    } else if (inner.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = inner as ts.PropertyAccessExpression;
      const baseTy = this.ctx.host.getTypeAtLocation(unwrapParens(pa.expression));
      if (baseTy && this.ctx.ta.isModuleNamespaceType(baseTy)) {
        sym = this.ctx.resolveSymbol(pa);
      }
    }
    return sym?.declarations
      .map((d) => d.resolve())
      .find(
        (d): d is ts.FunctionDeclaration =>
          d?.kind === SyntaxKind.FunctionDeclaration &&
          (d as ts.FunctionDeclaration).body !== undefined &&
          d.parent?.kind === SyntaxKind.SourceFile,
      );
  }

  private checkSpawnIsolateCall(
    call: ts.CallExpression,
    args: readonly Node[],
    withAlloc = false,
  ): void {
    const label = withAlloc ? "Spawn.isolateWithAlloc" : "Spawn.isolate";
    const entryArgIdx = withAlloc ? 1 : 0;
    const extraArgStart = withAlloc ? 2 : 1;
    const extraParamStart = withAlloc ? 2 : 1;
    if (withAlloc && args[0]?.kind === SyntaxKind.SpreadElement) {
      this.emit(
        "E2011",
        args[0],
        `'${label}' cannot spread arguments before the entry function`,
        { kind: "non-static-entry" },
      );
      return;
    }
    const entryArg = args[entryArgIdx];
    if (!entryArg) return;
    if (entryArg.kind === SyntaxKind.SpreadElement) {
      this.emit(
        "E2011",
        entryArg,
        `'${label}' entry must be a direct reference to a named top-level managed function declaration`,
        { kind: "non-static-entry" },
      );
      return;
    }
    const fnDecl = this.resolveTopLevelFnDecl(entryArg);
    if (!fnDecl) {
      this.emit(
        "E2011",
        entryArg,
        `'${label}' entry must be a direct reference to a top-level managed function declaration`,
        { kind: "non-static-entry" },
      );
    } else if (!fnDecl.name) {
      this.emit(
        "E2011",
        entryArg,
        `'${label}' entry must be a named top-level managed function declaration (anonymous 'export default function' is not supported)`,
        { kind: "anonymous-entry" },
      );
    } else {
      const layer = getFunctionDeclLayer(fnDecl);
      if (layer !== "managed") {
        this.emit(
          "E2011",
          entryArg,
          `'${label}' entry '${fnDecl.name.text}' must be a managed function (got '${layer}')`,
          { kind: "non-managed-entry", layer },
        );
      } else if ((fnDecl.typeParameters?.length ?? 0) > 0) {
        this.emit(
          "E2011",
          entryArg,
          `'${label}' entry '${fnDecl.name.text}' cannot be generic`,
          { kind: "generic-entry" },
        );
      } else {
        this.ctx.isolateEntries.add(fnDecl);
      }

      // Check entry function's extra parameters for Ref/Mut borrows or non-Send types.
      for (let i = extraParamStart; i < fnDecl.parameters.length; i++) {
        const param = fnDecl.parameters[i]!;
        const bMode = borrowModeFromTypeNode(this.ctx.host, param.type);
        if (bMode !== undefined) {
          this.emit(
            "E2010",
            args[i] ?? entryArg,
            `'${label}' entry parameter cannot be a '${bMode === "ref" ? "Ref" : "Mut"}' borrow (not Send)`,
            { kind: "non-send-borrow" },
          );
        }
      }
    }

    // Check Port<S, R> return type (covers both S and R inferred from entry).
    const retTy = this.ctx.host.getTypeAtLocation(call);
    if (retTy && retTy.isTypeReference()) {
      const owner = getOwnerSymbol(retTy);
      if (owner?.name === "Port" && this.ctx.isTopLevelCoreExport(owner)) {
        const targs = this.ctx.host.getTypeArguments(retTy);
        this.checkPortChannelType(targs[0], entryArg, `'${label}' Port send type`);
        this.checkPortChannelType(targs[1], entryArg, `'${label}' Port receive type`);
      }
    }

    // Check every extra argument (including spread arguments) passed to Spawn.isolate(entry, ...args) is Send.
    for (let i = extraArgStart; i < args.length; i++) {
      const arg = args[i]!;
      if (arg.kind === SyntaxKind.SpreadElement) {
        const spExpr = unwrapParens((arg as ts.SpreadElement).expression);
        const spTy = this.ctx.host.getTypeAtLocation(spExpr);
        if (!spTy) continue;
        const elems = this.ctx.ta.getIterableElementTypes(spTy, 0, true);
        const badElem =
          elems.length > 0
            ? elems.find((el) => !this.ctx.ta.isSendType(el))
            : !this.ctx.ta.isSendType(spTy)
              ? spTy
              : undefined;
        if (badElem) {
          this.emit(
            "E2010",
            arg,
            `'${label}' spread argument element of type '${this.ctx.host.typeToString(badElem)}' is not Send`,
            { kind: "non-send" },
          );
        }
        continue;
      }
      const argTy = this.ctx.host.getTypeAtLocation(unwrapParens(arg));
      if (argTy && !this.ctx.ta.isSendType(argTy)) {
        this.emit(
          "E2010",
          arg,
          `'${label}' argument of type '${this.ctx.host.typeToString(argTy)}' is not Send`,
          { kind: "non-send" },
        );
      }
    }
  }

  private checkRtAudioKernelCall(call: ts.CallExpression, args: readonly Node[]): void {
    const renderArg = args[0];
    if (!renderArg || args.length !== 1 || renderArg.kind === SyntaxKind.SpreadElement) {
      this.emit(
        "E2013",
        call,
        "'rtAudioKernel' expects exactly 1 argument: a top-level safe 'use rt' render function",
        { kind: "invalid-arity" },
      );
      return;
    }
    const fnDecl = this.resolveTopLevelFnDecl(renderArg);
    if (!fnDecl) {
      this.emit(
        "E2013",
        renderArg,
        "'rtAudioKernel' argument must be a direct reference to a top-level 'use rt' function declaration",
        { kind: "non-static-render" },
      );
      return;
    }
    const layer = getFunctionDeclLayer(fnDecl);
    if (layer !== "rt") {
      this.emit(
        "E2013",
        renderArg,
        `'rtAudioKernel' render function '${fnDecl.name?.text ?? "<fn>"}' must be a 'use rt' function (got '${layer}')`,
        { kind: "non-rt", layer },
      );
      return;
    }
    if ((fnDecl.typeParameters?.length ?? 0) > 0) {
      this.emit(
        "E2013",
        renderArg,
        `'rtAudioKernel' render function '${fnDecl.name?.text ?? "<fn>"}' cannot be generic`,
        { kind: "generic-render" },
      );
      return;
    }
    const sig = parseFnSig(this.ctx, fnDecl, call);
    if (sig.unsafe) {
      this.emit(
        "E2013",
        renderArg,
        `'rtAudioKernel' render function '${sig.name}' cannot be '"use unsafe"'`,
        { kind: "unsafe-render" },
      );
      return;
    }
    if (sig.params.length !== 3) {
      this.emit(
        "E2013",
        renderArg,
        `'rtAudioKernel' render function '${sig.name}' must have signature '(state: Mut<S> | S, out: Mut<Slice<f32>>, frames: usize) => void' (got ${sig.params.length} parameters)`,
        { kind: "bad-signature" },
      );
      return;
    }
    const p0 = sig.params[0]!.type;
    const p1 = sig.params[1]!.type;
    const p2 = sig.params[2]!.type;
    const stateByMut = p0.k === "mut";
    const stateTy = stateByMut ? p0.inner : p0;
    let valid = true;
    if (p0.k === "ref") {
      this.emit(
        "E2013",
        renderArg,
        `'rtAudioKernel' state parameter cannot be 'Ref<S>'; use 'Mut<S>' or Copy value 'S'`,
        { kind: "bad-state-param" },
      );
      valid = false;
    } else if (stateByMut && !isBorrowableStrictType(stateTy)) {
      this.emit(
        "E2013",
        renderArg,
        `'rtAudioKernel' state type '${formatStrictType(stateTy)}' cannot be passed as 'Mut<S>'`,
        { kind: "bad-state-type" },
      );
      valid = false;
    } else if (!stateByMut && !isCopyStrictType(stateTy)) {
      this.emit(
        "E2013",
        renderArg,
        `'rtAudioKernel' by-value state type '${formatStrictType(stateTy)}' must be Copy (use 'Mut<S>' for owned state)`,
        { kind: "bad-state-type" },
      );
      valid = false;
    } else if (!isValidRtAudioStateStrictType(stateTy)) {
      this.emit(
        "E2013",
        renderArg,
        `'rtAudioKernel' state type '${formatStrictType(stateTy)}' must be Native & Send (excluding Ptr, CType, CStruct, CHandle, ArenaBuf, Result<Owned, E>)`,
        { kind: "non-send-state" },
      );
      valid = false;
    }
    if (
      p1.k !== "mut" ||
      p1.inner.k !== "slice" ||
      p1.inner.elem.k !== "num" ||
      p1.inner.elem.name !== "f32"
    ) {
      this.emit(
        "E2013",
        renderArg,
        `'rtAudioKernel' second parameter must be 'Mut<Slice<f32>>' (got '${formatStrictType(p1)}')`,
        { kind: "bad-out-param" },
      );
      valid = false;
    }
    if (p2.k !== "num" || p2.name !== "usize") {
      this.emit(
        "E2013",
        renderArg,
        `'rtAudioKernel' third parameter must be 'usize' (got '${formatStrictType(p2)}')`,
        { kind: "bad-frames-param" },
      );
      valid = false;
    }
    if (sig.ret.k !== "void") {
      this.emit(
        "E2013",
        renderArg,
        `'rtAudioKernel' render function must return 'void' (got '${formatStrictType(sig.ret)}')`,
        { kind: "bad-return" },
      );
      valid = false;
    }
    if (!valid) return;

    const declSf = getSourceFileOf(fnDecl);
    const declFile = declSf ? safeRealpath(declSf.fileName) : safeRealpath(this.ctx.sf.fileName);
    const monoKey = `${fnDecl.name?.text ?? "anon"}@${declFile}:${fnDecl.pos}`;
    this.ctx.rtAudioKernels.set(call, {
      call,
      fnDecl,
      fnName: sig.name,
      monoKey,
      stateTy,
      stateByMut,
    });
  }

  private nonParenParent(node: Node): Node | undefined {
    let cur = unwrapParentParens(node);
    while (cur.parent?.kind === SyntaxKind.SatisfiesExpression) {
      cur = unwrapParentParens(cur.parent);
    }
    return cur.parent;
  }
}

function callHasOptionalChain(call: ts.CallExpression): boolean {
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

/** Runs Task 2A-2 managed-layer local boundary checks (E3007 + strict/rt call-site E3004/E3005/E3006/E3008 + T013). */
export function runManagedOwnershipChecks(
  ctx: StrictCheckContext,
  strictTopFns: readonly ts.FunctionDeclaration[],
): void {
  new ManagedOwnershipChecker(ctx, strictTopFns).run();
}
