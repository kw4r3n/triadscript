// Shared context, constants, and pure AST/StrictType helpers for Stage 2A-1 strict/rt checking.
export { MAX_MONO_DEPTH, getStaticPropName } from "./ast-type-resolve.ts";
export { getSourceFileOf } from "./ast-utils.ts";
import {
  TYPE_ONLY_NODE_KINDS,
  collectValueImports,
  getSourceFileOf,
  getStaticStringLiteral,
  isCDeclFile,
  isDeclarationOrMemberName,
  isTopLevelCoreExport,
  scanLeadingDirectives,
  scanLeadingLayerDirective,
  unwrapParens,
  type EmitNodeFn,
  type Layer,
} from "./ast-utils.ts";
import {
  collectCDecls,
  collectImportedCSpecs,
  type CConstDecl,
  type CDeclRegistry,
  type CFnDecl,
  type CStructDecl,
} from "./cdecl.ts";
import type { PtrSizeOfSite } from "./headercheck.ts";
import {
  ERR_T,
  NEVER_T,
  canonicalStrictTypeKey,
  mutT,
  recordT,
  refT,
  sameStrictType,
  strLitT,
  strLitUnionT,
  taggedUnionT,
  unwrapBorrow,
  type NumType,
  type StrictField,
  type StrictType,
} from "./strict-types.ts";
import {
  SyntaxKind,
  safeRealpath,
  type Node,
  type SourceFile,
  type TsProjectHost,
  type TsSymbol,
  type Type,
  type ts,
} from "./ts-host.ts";
import { getTypeAnalyzer, type TypeAnalyzer } from "./type-analysis.ts";

export interface StrictCheckParams {
  readonly host: TsProjectHost;
  readonly sf: SourceFile;
  readonly fileLayer: Layer;
  readonly emitNode: EmitNodeFn;
}

export interface MonoInstantiation {
  readonly fnDecl: ts.FunctionDeclaration;
  readonly fnName: string;
  readonly layer: "strict" | "rt";
  readonly typeArgs: readonly StrictType[];
  readonly key: string;
}

export interface SliceOverlapArg {
  readonly argIndex: number;
  readonly mut: boolean;
  readonly anchorNode: Node;
}

export type SliceOverlapGroup = readonly SliceOverlapArg[];

export interface ResolvedUserCallTarget {
  readonly fnDecl: ts.FunctionDeclaration;
  readonly fnName: string;
  readonly layer: "strict" | "rt";
  readonly unsafe: boolean;
  readonly monoKey: string;
  readonly irName: string;
  readonly concreteParams: readonly { readonly name: string; readonly type: StrictType }[];
  readonly concreteRet: StrictType;
}

export interface ResolvedResourceInit {
  readonly kind: "own" | "ownWith";
  readonly valType: StrictType;
  readonly ctxType?: StrictType;
  readonly cleanupFn: ts.FunctionDeclaration;
}

export interface CheckedDestructBinding {
  readonly fieldName: string;
  readonly localName: string;
  readonly type: StrictType;
  readonly element: ts.BindingElement;
}

export interface CheckedDestructDecl {
  readonly initType: StrictType;
  readonly consumesOwned: boolean;
  readonly bindings: readonly CheckedDestructBinding[];
}

export interface CheckedFnBody {
  readonly key: string;
  readonly irName: string;
  readonly fnDecl: ts.FunctionDeclaration;
  readonly fnName: string;
  readonly layer: "strict" | "rt";
  readonly unsafe: boolean;
  readonly isTemplate: boolean;
  readonly typeArgs: readonly StrictType[];
  readonly params: readonly {
    readonly name: string;
    readonly type: StrictType;
    readonly node: ts.ParameterDeclaration;
  }[];
  readonly ret: StrictType;
  readonly exprTypes: ReadonlyMap<Node, StrictType>;
  readonly varTypes: ReadonlyMap<ts.VariableDeclaration, StrictType>;
  readonly destructDecls: ReadonlyMap<ts.VariableDeclaration, CheckedDestructDecl>;
  readonly callTargets: ReadonlyMap<ts.CallExpression, ResolvedUserCallTarget>;
  readonly cFnCallTargets: ReadonlyMap<ts.CallExpression, CFnDecl>;
  readonly cConstReads: ReadonlyMap<Node, CConstDecl>;
  readonly cfnTargets: ReadonlyMap<ts.CallExpression, ts.FunctionDeclaration>;
  readonly resourceInitCalls: ReadonlyMap<ts.CallExpression, ResolvedResourceInit>;
  readonly ptrSizeOfTargets: ReadonlyMap<ts.CallExpression, StrictType>;
  readonly sliceGroups: Map<ts.CallExpression, readonly SliceOverlapGroup[]>;
  readonly monoCallSite?: Node;
}

interface CheckedRtAudioKernel {
  readonly call: ts.CallExpression;
  readonly fnDecl: ts.FunctionDeclaration;
  readonly fnName: string;
  readonly monoKey: string;
  readonly stateTy: StrictType;
  readonly stateByMut: boolean;
}

export interface StrictCheckResult {
  readonly file: string;
  readonly validStrictFns: ReadonlySet<ts.FunctionDeclaration>;
  readonly monomorphizations: readonly MonoInstantiation[];
  readonly checkedBodies: readonly CheckedFnBody[];
  readonly templateBodies: readonly CheckedFnBody[];
  readonly managedCallTargets: ReadonlyMap<ts.CallExpression, ResolvedUserCallTarget>;
  readonly managedStrictFnRefs: ReadonlySet<ts.FunctionDeclaration>;
  readonly managedSliceGroups: ReadonlyMap<ts.CallExpression, readonly SliceOverlapGroup[]>;
  readonly consumingDestructs: ReadonlySet<ts.VariableDeclaration>;
  readonly isolateEntries: ReadonlySet<ts.FunctionDeclaration>;
  readonly rtAudioKernels: ReadonlyMap<ts.CallExpression, CheckedRtAudioKernel>;
  readonly moduleConstTypes: ReadonlyMap<ts.VariableDeclaration, StrictType>;
  readonly moduleConstValues: ReadonlyMap<ts.VariableDeclaration, ModuleConstValue>;
  readonly errorFns: ReadonlySet<ts.FunctionDeclaration>;
  readonly unsafeOps: readonly { readonly node: Node }[];
  readonly ptrSizeOfs: readonly PtrSizeOfSite[];
  readonly importedCSpecs: readonly string[];
}

export const STRICT_ONLY_ARITH_FNS = new Set(["divTrunc", "rem", "wrapAdd", "wrapSub", "wrapMul"]);
export const STRICT_ONLY_VALUE_FNS = new Set(["bytes"]);
export const STRICT_ONLY_FFI_FNS = new Set(["cfn", "cCallRt"]);
export const RESERVED_OWNED_STRUCT_PROPS = new Set(["dispose", "toString", "constructor", "__proto__"]);
export const STRICT_ONLY_CTORS = new Map<string, ReadonlySet<string>>([
  ["Vec", new Set(["create", "filled"])],
  ["Pool", new Set(["create"])],
  ["Arena", new Set(["create"])],
  ["Ring", new Set(["create"])],
  ["OwnedStruct", new Set(["create"])],
  ["Ptr", new Set(["box", "null", "sizeOf", "cstr", "ofSlice", "ofConstSlice"])],
  ["CHandle", new Set(["create"])],
]);

export type ModuleConstValue =
  | {
      readonly k: "lit";
      readonly ty: StrictType;
      readonly value: number | bigint | boolean | string | null | undefined;
    }
  | {
      readonly k: "cast";
      readonly ty: StrictType;
      readonly to: NumType;
      readonly expr: ModuleConstValue;
      readonly saturating?: boolean;
    }
  | {
      readonly k: "rec";
      readonly ty: StrictType;
      readonly fields: readonly { readonly name: string; readonly value: ModuleConstValue }[];
    };

export const MATH_CONST_VALUES: Readonly<Record<string, number>> = {
  PI: Math.PI,
  E: Math.E,
};

export const NUMBER_CONST_VALUES: Readonly<Record<string, number>> = {
  MAX_SAFE_INTEGER: Number.MAX_SAFE_INTEGER,
  MIN_SAFE_INTEGER: Number.MIN_SAFE_INTEGER,
  EPSILON: Number.EPSILON,
  POSITIVE_INFINITY: Number.POSITIVE_INFINITY,
  NEGATIVE_INFINITY: Number.NEGATIVE_INFINITY,
  NaN: Number.NaN,
  MAX_VALUE: Number.MAX_VALUE,
  MIN_VALUE: Number.MIN_VALUE,
};

export function parseLitValue(raw: string, negated: boolean, isBigInt: boolean): number | bigint {
  const cleaned = raw.replaceAll("_", "");
  if (isBigInt) {
    const body = cleaned.endsWith("n") ? cleaned.slice(0, -1) : cleaned;
    const v = BigInt(body);
    return negated ? -v : v;
  }
  const n = Number(cleaned);
  return negated ? -n : n;
}

export const ALLOWED_MATH_UNARY = new Set(["abs", "sqrt", "floor", "ceil", "trunc", "round", "sign"]);
export const ALLOWED_MATH_VARIADIC = new Set(["min", "max"]);
export const ALLOWED_MATH_CONSTS = new Set(Object.keys(MATH_CONST_VALUES));
export const ALLOWED_NUMBER_PREDS = new Set(["isFinite", "isNaN", "isInteger"]);
export const ALLOWED_NUMBER_CONSTS = new Set(Object.keys(NUMBER_CONST_VALUES));

export const MAX_MONO_PER_FN = 64;

const INVALIDATING_STRICT_CODES = new Set([
  "E4001",
  "E4002",
  "E4003",
  "E4004",
  "E4005",
  "E4006",
  "E4007",
  "E4008",
  "E4009",
  "E4010",
]);

export interface ParsedFnSig {
  readonly decl: ts.FunctionDeclaration;
  readonly name: string;
  readonly layer: "strict" | "rt";
  readonly unsafe: boolean;
  readonly tparams: readonly { readonly name: string; readonly id: number }[];
  readonly params: readonly {
    readonly name: string;
    readonly type: StrictType;
    readonly node: ts.ParameterDeclaration;
  }[];
  readonly ret: StrictType;
  readonly explicitRet: boolean;
}

export interface TypeResolveCtx {
  readonly layer: "strict" | "rt";
  readonly tparams: ReadonlyMap<string, StrictType>;
  readonly allowOwnedStructBody: boolean;
  readonly allowVoid: boolean;
  readonly allowAlloc: boolean;
  readonly allowFfi?: boolean;
  readonly allowPtrFn?: boolean;
  readonly allowCType?: boolean;
  readonly allowResource?: boolean;
  readonly reportNode: Node;
  readonly expansionStack: readonly { readonly symId: number; readonly argsKey: string }[];
}

interface GenericCallEdge {
  readonly callee: ts.FunctionDeclaration;
  readonly argTypes: readonly StrictType[];
  readonly callNode: Node;
}

interface StrictCheckHooks {
  readonly checkFnBody: (
    ctx: StrictCheckContext,
    fnDecl: ts.FunctionDeclaration,
    sig: ParsedFnSig,
    substMap: ReadonlyMap<number, StrictType>,
    tpByName: ReadonlyMap<string, StrictType>,
    isMonomorphizing: boolean,
    monoCallSite?: Node,
  ) => StrictType;
  readonly instantiateGenericFn: (
    ctx: StrictCheckContext,
    calleeDecl: ts.FunctionDeclaration,
    concreteArgs: readonly StrictType[],
    callNode: Node,
  ) => void;
}

export interface StrictCheckContext {
  readonly host: TsProjectHost;
  readonly sf: SourceFile;
  readonly fileLayer: Layer;
  readonly ta: TypeAnalyzer;
  readonly hooks: StrictCheckHooks;
  readonly cDecls: CDeclRegistry;
  readonly importedCSpecs: readonly string[];

  readonly invalidStrictFns: Set<ts.FunctionDeclaration>;
  readonly errorFns: Set<ts.FunctionDeclaration>;
  activeCheckedTopFn: ts.FunctionDeclaration | undefined;

  readonly parsedSigCache: Map<ts.FunctionDeclaration, ParsedFnSig>;
  readonly inferringRetFns: Set<ts.FunctionDeclaration>;
  readonly checkedBodyFns: Set<ts.FunctionDeclaration>;
  readonly checkedBodies: CheckedFnBody[];
  readonly checkedBodiesByKey: Map<string, CheckedFnBody>;
  readonly templateBodies: CheckedFnBody[];
  readonly managedCallTargets: Map<ts.CallExpression, ResolvedUserCallTarget>;
  readonly managedStrictFnRefs: Set<ts.FunctionDeclaration>;
  readonly managedSliceGroups: Map<ts.CallExpression, readonly SliceOverlapGroup[]>;
  readonly consumingDestructs: Set<ts.VariableDeclaration>;
  readonly isolateEntries: Set<ts.FunctionDeclaration>;
  readonly rtAudioKernels: Map<ts.CallExpression, CheckedRtAudioKernel>;
  readonly moduleConstCache: Map<ts.VariableDeclaration, StrictType>;
  readonly moduleConstValues: Map<ts.VariableDeclaration, ModuleConstValue>;
  readonly unsafeOps: { readonly node: Node }[];
  readonly ptrSizeOfs: PtrSizeOfSite[];

  readonly rtCallEdges: Map<ts.FunctionDeclaration, { callee: ts.FunctionDeclaration; callNode: Node }[]>;
  readonly scannedExternalRtFns: Set<ts.FunctionDeclaration>;
  readonly genericCallEdges: Map<ts.FunctionDeclaration, GenericCallEdge[]>;

  readonly monomorphizations: MonoInstantiation[];
  readonly monoDone: Set<string>;
  readonly monoCountByFn: Map<ts.FunctionDeclaration, number>;
  readonly monoStack: {
    readonly fnDecl: ts.FunctionDeclaration;
    readonly argsKey: string;
    readonly maxDepth: number;
  }[];

  allocTParamId(): number;
  getMonoKey(fnDecl: ts.FunctionDeclaration, typeArgs: readonly StrictType[]): string;
  getIrName(fnDecl: ts.FunctionDeclaration, typeArgs: readonly StrictType[]): string;
  registerCheckedBody(body: CheckedFnBody): void;
  emitStrict(code: string, node: Node, message: string, data?: Record<string, unknown>): void;
  emitStrictUnlessRtCap(
    capNode: Node,
    layer: "strict" | "rt",
    code: string,
    reportNode: Node,
    message: string,
    data?: Record<string, unknown>,
  ): typeof ERR_T;
  noteUnsafeOp(node: Node): void;
  resolveCDecl(node: Node): CFnDecl | CConstDecl | CStructDecl | undefined;
  resolveCDeclFromSymbol(sym: TsSymbol): CFnDecl | CConstDecl | CStructDecl | undefined;
  resolveSymbol(node: Node): TsSymbol | undefined;
  isTopLevelCoreExport(sym: TsSymbol): boolean;
  resolveCoreName(node: Node): string | undefined;
  isAmbientDefaultLibId(node: Node, expectedName: string): boolean;
  hasRtCapabilityType(node: Node, layer: "strict" | "rt"): boolean;
  recordRtEdge(caller: ts.FunctionDeclaration, callee: ts.FunctionDeclaration, callNode: Node): void;
  recordGenericEdge(
    caller: ts.FunctionDeclaration,
    callee: ts.FunctionDeclaration,
    argTypes: readonly StrictType[],
    callNode: Node,
  ): void;
}

function getFileLayer(sf: SourceFile): Layer {
  return scanLeadingLayerDirective(sf.statements)?.layer ?? "managed";
}

const fnDeclLayerCache = new WeakMap<ts.FunctionDeclaration, Layer>();

export function getFunctionDeclLayer(fn: ts.FunctionDeclaration): Layer {
  const hit = fnDeclLayerCache.get(fn);
  if (hit !== undefined) return hit;
  const declSf = getSourceFileOf(fn);
  const fLayer: Layer = declSf ? getFileLayer(declSf) : "managed";
  let res = fLayer;
  if (fn.parent === declSf && fn.name && fn.body) {
    const bodyDir = scanLeadingLayerDirective(fn.body.statements);
    if (bodyDir && !(fLayer === "rt" && bodyDir.layer === "strict")) {
      res = bodyDir.layer;
    }
  }
  fnDeclLayerCache.set(fn, res);
  return res;
}

export function getFunctionDeclUnsafe(fn: ts.FunctionDeclaration): boolean {
  const declSf = getSourceFileOf(fn);
  if (!declSf || fn.parent !== declSf || !fn.name || !fn.body) return false;
  const layer = getFunctionDeclLayer(fn);
  if (layer === "managed") return false;
  return scanLeadingDirectives(fn.body.statements).unsafeStmt !== undefined;
}

export function formatMonoKey(fnDecl: ts.FunctionDeclaration, argsKey?: string): string {
  const name = fnDecl.name?.text ?? "anon";
  const loc = getFnLocationKey(fnDecl);
  return argsKey ? `${name}<${argsKey}>@${loc}` : `${name}@${loc}`;
}

export function getFnLocationKey(fn: ts.FunctionDeclaration): string {
  const sf = getSourceFileOf(fn);
  const canon = sf?.fileName ? safeRealpath(sf.fileName) : sf?.path || "";
  return `${canon}:${fn.pos}`;
}

export function isAmbientDefaultLibIdInHost(
  host: TsProjectHost,
  node: Node,
  expectedName: string,
): boolean {
  const inner = unwrapParens(node);
  if (inner.kind !== SyntaxKind.Identifier || (inner as ts.Identifier).text !== expectedName) {
    return false;
  }
  const sym = host.getSymbolAtLocation(inner);
  return sym !== undefined && host.hasDefaultLibraryDeclaration(sym);
}

export function isSimpleLiteralExpr(
  node: Node,
): { readonly raw: string; readonly negated: boolean; readonly isBigInt: boolean } | undefined {
  const inner = unwrapParens(node);
  if (inner.kind === SyntaxKind.NumericLiteral) {
    return { raw: (inner as ts.NumericLiteral).text, negated: false, isBigInt: false };
  }
  if (inner.kind === SyntaxKind.BigIntLiteral) {
    return { raw: (inner as ts.BigIntLiteral).text, negated: false, isBigInt: true };
  }
  if (inner.kind === SyntaxKind.PrefixUnaryExpression) {
    const un = inner as ts.PrefixUnaryExpression;
    if (un.operator === SyntaxKind.MinusToken || un.operator === SyntaxKind.PlusToken) {
      const negated = un.operator === SyntaxKind.MinusToken;
      const op = unwrapParens(un.operand);
      if (op.kind === SyntaxKind.NumericLiteral) {
        return { raw: (op as ts.NumericLiteral).text, negated, isBigInt: false };
      }
      if (op.kind === SyntaxKind.BigIntLiteral && negated) {
        return { raw: (op as ts.BigIntLiteral).text, negated: true, isBigInt: true };
      }
    }
  }
  return undefined;
}

export function isSymbolDisposeExpr(node: Node): boolean {
  const inner = unwrapParens(node);
  if (inner.kind !== SyntaxKind.PropertyAccessExpression) return false;
  const pa = inner as ts.PropertyAccessExpression;
  if (pa.name.text !== "dispose") return false;
  const base = unwrapParens(pa.expression);
  return base.kind === SyntaxKind.Identifier && (base as ts.Identifier).text === "Symbol";
}

export function collectAssignedIdentNames(node: Node, out: Set<string>): void {
  if (TYPE_ONLY_NODE_KINDS.has(node.kind)) return;
  if (node.kind === SyntaxKind.BinaryExpression) {
    const bin = node as ts.BinaryExpression;
    const op = bin.operatorToken.kind;
    if (op >= SyntaxKind.FirstAssignment && op <= SyntaxKind.LastAssignment) {
      const lhs = unwrapParens(bin.left);
      if (lhs.kind === SyntaxKind.Identifier) {
        out.add((lhs as ts.Identifier).text);
      }
    }
  } else if (
    node.kind === SyntaxKind.PrefixUnaryExpression ||
    node.kind === SyntaxKind.PostfixUnaryExpression
  ) {
    const un = node as ts.PrefixUnaryExpression | ts.PostfixUnaryExpression;
    if (un.operator === SyntaxKind.PlusPlusToken || un.operator === SyntaxKind.MinusMinusToken) {
      const op = unwrapParens(un.operand);
      if (op.kind === SyntaxKind.Identifier) {
        out.add((op as ts.Identifier).text);
      }
    }
  }
  node.forEachChild((c) => collectAssignedIdentNames(c, out));
}

export function isResultLikeRecord(t: StrictType): t is Extract<StrictType, { readonly k: "record" }> {
  return t.k === "record" && !t.ownedStruct;
}

export function getFieldOfStrictType(t: StrictType, name: string): StrictField | undefined {
  const u = unwrapBorrow(t);
  if (u.k === "record" || u.k === "cstruct") {
    return u.fields.find((f) => f.name === name);
  }
  if (u.k === "result") {
    if (name === "kind") return { name: "kind", type: strLitUnionT(["ok", "err"]), readonly: true };
    return undefined;
  }
  if (u.k === "taggedUnion") {
    if (name === u.discriminant) {
      return { name: u.discriminant, type: strLitUnionT(u.variants.map((v) => v.tag)), readonly: true };
    }
    if (u.variants.length > 0) {
      const first = u.variants[0]!.fields.find((f) => f.name === name);
      if (
        first &&
        u.variants.every((v) => {
          const vf = v.fields.find((f) => f.name === name);
          return vf !== undefined && sameStrictType(vf.type, first.type);
        })
      ) {
        return { name, type: first.type, readonly: true };
      }
    }
    return undefined;
  }
  return undefined;
}

export function rewrapBorrow(base: StrictType, inner: StrictType): StrictType {
  if (inner.k === "never") return inner;
  if (base.k === "ref") return refT(inner);
  if (base.k === "mut") return mutT(inner);
  return inner;
}

export function narrowTaggedByKind(
  t: StrictType,
  tag: string,
): { readonly matched: StrictType; readonly rest: StrictType } | undefined {
  const u = unwrapBorrow(t);
  if (u.k === "result") {
    const okRec = recordT([
      { name: "kind", type: strLitT("ok"), readonly: true },
      { name: "value", type: u.ok, readonly: true },
    ]);
    const errRec = recordT([
      { name: "kind", type: strLitT("err"), readonly: true },
      { name: "error", type: u.err, readonly: true },
    ]);
    if (tag === "ok") return { matched: rewrapBorrow(t, okRec), rest: rewrapBorrow(t, errRec) };
    if (tag === "err") return { matched: rewrapBorrow(t, errRec), rest: rewrapBorrow(t, okRec) };
    return undefined;
  }
  if (u.k === "taggedUnion") {
    const hit = u.variants.find((v) => v.tag === tag);
    if (!hit) return undefined;
    const matched = recordT(hit.fields, false);
    const remaining = u.variants.filter((v) => v.tag !== tag);
    const rest =
      remaining.length === 0
        ? NEVER_T
        : remaining.length === 1
          ? recordT(remaining[0]!.fields, false)
          : taggedUnionT(remaining, u.discriminant);
    return { matched: rewrapBorrow(t, matched), rest: rewrapBorrow(t, rest) };
  }
  return undefined;
}

/** Unify a parameter type containing `tparam`s against an argument type (for generic call type inference). */
export function unifyTParams(
  pattern: StrictType,
  actual: StrictType,
  targetIds: ReadonlySet<number>,
  out: Map<number, StrictType>,
): void {
  if (actual.k === "error" || actual.k === "never") return;
  if (pattern.k === "tparam") {
    if (targetIds.has(pattern.id) && !out.has(pattern.id)) {
      out.set(pattern.id, actual);
    }
    return;
  }
  if (pattern.k === "ref" || pattern.k === "mut") {
    unifyTParams(pattern.inner, unwrapBorrow(actual), targetIds, out);
    return;
  }
  if (pattern.k === "slice" && (actual.k === "slice" || actual.k === "vec")) {
    unifyTParams(pattern.elem, actual.elem, targetIds, out);
    return;
  }
  if (
    (pattern.k === "vec" && actual.k === "vec") ||
    (pattern.k === "pool" && actual.k === "pool") ||
    (pattern.k === "handle" && actual.k === "handle") ||
    (pattern.k === "arenaBuf" && actual.k === "arenaBuf") ||
    (pattern.k === "ringTx" && actual.k === "ringTx") ||
    (pattern.k === "ringRx" && actual.k === "ringRx")
  ) {
    unifyTParams(pattern.elem, actual.elem, targetIds, out);
    return;
  }
  if (pattern.k === "option") {
    if (actual.k === "option") {
      unifyTParams(pattern.inner, actual.inner, targetIds, out);
    } else if (actual.k !== "undefined") {
      unifyTParams(pattern.inner, actual, targetIds, out);
    }
    return;
  }
  if (pattern.k === "result" && actual.k === "result") {
    unifyTParams(pattern.ok, actual.ok, targetIds, out);
    unifyTParams(pattern.err, actual.err, targetIds, out);
    return;
  }
  if (
    (pattern.k === "ptr" && actual.k === "ptr") ||
    (pattern.k === "chandle" && actual.k === "chandle")
  ) {
    unifyTParams(pattern.inner, actual.inner, targetIds, out);
    return;
  }
  if (pattern.k === "record" && actual.k === "record" && pattern.fields.length === actual.fields.length) {
    for (let i = 0; i < pattern.fields.length; i++) {
      if (pattern.fields[i]!.name === actual.fields[i]!.name) {
        unifyTParams(pattern.fields[i]!.type, actual.fields[i]!.type, targetIds, out);
      }
    }
  }
}

function getValueSymbolAt(host: TsProjectHost, node: Node): TsSymbol | undefined {
  if (
    node.kind === SyntaxKind.Identifier &&
    node.parent?.kind === SyntaxKind.ShorthandPropertyAssignment &&
    (node.parent as ts.ShorthandPropertyAssignment).name === node
  ) {
    return host.getShorthandValueSymbol(node.parent);
  }
  const loc =
    node.kind === SyntaxKind.PropertyAccessExpression
      ? (node as ts.PropertyAccessExpression).name
      : node.kind === SyntaxKind.QualifiedName
        ? (node as ts.QualifiedName).right
        : node;
  return host.getSymbolAtLocation(loc);
}

export function resolveCoreNameInHost(
  host: TsProjectHost,
  ta: TypeAnalyzer,
  node: Node,
): string | undefined {
  if (node.kind === SyntaxKind.PropertyAccessExpression) {
    const pa = node as ts.PropertyAccessExpression;
    const baseType = host.getTypeAtLocation(pa.expression);
    if (!baseType || !ta.isModuleNamespaceType(baseType)) return undefined;
  }
  const sym = getValueSymbolAt(host, node);
  const resolved = sym ? host.resolveAliased(sym) : undefined;
  if (!resolved || !isTopLevelCoreExport(host, resolved)) return undefined;
  return resolved.name;
}

export function createStrictCheckContext(
  params: StrictCheckParams,
  hooks: StrictCheckHooks,
): StrictCheckContext {
  const { host, sf, fileLayer, emitNode } = params;
  const ta = getTypeAnalyzer(host);
  const cDecls = collectCDecls(host);
  const importedCSpecs = collectImportedCSpecs(sf);

  let nextTParamId = 1;
  const emittedDedup = new Set<string>();
  const irNameByKey = new Map<string, string>();
  const usedIrNames = new Set<string>();

  const sanitizeTypeKey = (t: StrictType): string =>
    canonicalStrictTypeKey(t)
      .replace(/[^A-Za-z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "") || "t";

  const ctx: StrictCheckContext = {
    host,
    sf,
    fileLayer,
    ta,
    hooks,
    cDecls,
    importedCSpecs,

    invalidStrictFns: new Set<ts.FunctionDeclaration>(),
    errorFns: new Set<ts.FunctionDeclaration>(),
    activeCheckedTopFn: undefined,

    parsedSigCache: new Map(),
    inferringRetFns: new Set(),
    checkedBodyFns: new Set(),
    checkedBodies: [],
    checkedBodiesByKey: new Map(),
    templateBodies: [],
    managedCallTargets: new Map(),
    managedStrictFnRefs: new Set(),
    managedSliceGroups: new Map(),
    consumingDestructs: new Set(),
    isolateEntries: new Set(),
    rtAudioKernels: new Map(),
    moduleConstCache: new Map(),
    moduleConstValues: new Map(),
    unsafeOps: [],
    ptrSizeOfs: [],

    rtCallEdges: new Map(),
    scannedExternalRtFns: new Set(),
    genericCallEdges: new Map(),

    monomorphizations: [],
    monoDone: new Set(),
    monoCountByFn: new Map(),
    monoStack: [],

    allocTParamId() {
      return nextTParamId++;
    },

    getMonoKey(fnDecl, typeArgs) {
      return formatMonoKey(
        fnDecl,
        typeArgs.length > 0 ? typeArgs.map(canonicalStrictTypeKey).join(",") : undefined,
      );
    },

    getIrName(fnDecl, typeArgs) {
      const key = ctx.getMonoKey(fnDecl, typeArgs);
      const hit = irNameByKey.get(key);
      if (hit) return hit;
      const base =
        typeArgs.length === 0
          ? fnDecl.name?.text ?? "anon"
          : `${fnDecl.name?.text ?? "anon"}$${typeArgs.map(sanitizeTypeKey).join("__")}`;
      let candidate = base;
      let suffix = 2;
      while (usedIrNames.has(candidate)) {
        candidate = `${base}_${suffix++}`;
      }
      usedIrNames.add(candidate);
      irNameByKey.set(key, candidate);
      return candidate;
    },

    registerCheckedBody(body) {
      if (body.isTemplate) {
        ctx.templateBodies.push(body);
        return;
      }
      if (ctx.checkedBodiesByKey.has(body.key)) return;
      ctx.checkedBodiesByKey.set(body.key, body);
      ctx.checkedBodies.push(body);
    },

    emitStrict(code, node, message, data) {
      if (ctx.activeCheckedTopFn) {
        ctx.errorFns.add(ctx.activeCheckedTopFn);
        if (INVALIDATING_STRICT_CODES.has(code)) {
          ctx.invalidStrictFns.add(ctx.activeCheckedTopFn);
        }
      }
      const target =
        getSourceFileOf(node) === sf
          ? node
          : ctx.activeCheckedTopFn && getSourceFileOf(ctx.activeCheckedTopFn) === sf
            ? ctx.activeCheckedTopFn
            : sf;
      const dedupKey = `${code}:${target.getStart(sf)}:${target.getEnd()}:${message}`;
      if (emittedDedup.has(dedupKey)) return;
      emittedDedup.add(dedupKey);
      emitNode(code, target, message, data);
    },

    emitStrictUnlessRtCap(capNode, layer, code, reportNode, message, data) {
      if (!this.hasRtCapabilityType(capNode, layer)) {
        this.emitStrict(code, reportNode, message, data);
      }
      return ERR_T;
    },

    noteUnsafeOp(node) {
      ctx.unsafeOps.push({ node });
    },

    resolveCDeclFromSymbol(sym) {
      if (cDecls.specs.size === 0) return undefined;
      for (const d of sym.declarations) {
        const resolved = d.resolve();
        if (!resolved) continue;
        const declSf = getSourceFileOf(resolved);
        if (declSf && isCDeclFile(declSf.fileName)) {
          let cur: Node | undefined = resolved.parent;
          while (cur) {
            if (cur.kind === SyntaxKind.ModuleDeclaration) {
              const md = cur as ts.ModuleDeclaration;
              if (md.name.kind === SyntaxKind.StringLiteral) {
                const spec = (md.name as ts.StringLiteral).text;
                const merged = cDecls.specs.get(spec);
                if (merged) {
                  return (
                    merged.fns.get(sym.name) ??
                    merged.consts.get(sym.name) ??
                    merged.structs.get(sym.name)
                  );
                }
              }
              break;
            }
            cur = cur.parent;
          }
        }
        if (resolved.kind === SyntaxKind.ImportSpecifier) {
          const ispec = resolved as ts.ImportSpecifier;
          const impDecl = ispec.parent?.parent?.parent;
          if (impDecl?.kind === SyntaxKind.ImportDeclaration) {
            const modSpec = (impDecl as ts.ImportDeclaration).moduleSpecifier;
            if (modSpec.kind === SyntaxKind.StringLiteral) {
              const spec = (modSpec as ts.StringLiteral).text;
              const merged = cDecls.specs.get(spec);
              const origName = (ispec.propertyName ?? ispec.name).text;
              if (merged) {
                return (
                  merged.fns.get(origName) ??
                  merged.consts.get(origName) ??
                  merged.structs.get(origName)
                );
              }
            }
          }
        }
      }
      return undefined;
    },

    resolveCDecl(node) {
      if (cDecls.specs.size === 0) return undefined;
      const sym = ctx.resolveSymbol(node);
      return sym ? ctx.resolveCDeclFromSymbol(sym) : undefined;
    },

    resolveSymbol(node) {
      const sym = getValueSymbolAt(host, node);
      return sym ? host.resolveAliased(sym) : undefined;
    },

    isTopLevelCoreExport(sym) {
      return isTopLevelCoreExport(host, sym);
    },

    resolveCoreName(node) {
      return resolveCoreNameInHost(host, ta, node);
    },

    isAmbientDefaultLibId(node, expectedName) {
      return isAmbientDefaultLibIdInHost(host, node, expectedName);
    },

    hasRtCapabilityType(node, layer) {
      if (layer !== "rt") return false;
      const t =
        node.kind >= SyntaxKind.FirstTypeNode && node.kind <= SyntaxKind.LastTypeNode
          ? host.getTypeFromTypeNode(node as ts.TypeNode)
          : host.getTypeAtLocation(node);
      return t !== undefined && ta.hasCapabilityMarker(t);
    },

    recordRtEdge(caller, callee, callNode) {
      let edges = ctx.rtCallEdges.get(caller);
      if (!edges) {
        edges = [];
        ctx.rtCallEdges.set(caller, edges);
      }
      edges.push({ callee, callNode });
      if (getSourceFileOf(callee) !== sf) {
        scanExternalRtBody(ctx, callee);
      }
    },

    recordGenericEdge(caller, callee, argTypes, callNode) {
      let edges = ctx.genericCallEdges.get(caller);
      if (!edges) {
        edges = [];
        ctx.genericCallEdges.set(caller, edges);
      }
      edges.push({ callee, argTypes, callNode });
    },
  };

  return ctx;
}

export function resolveFnDeclFromSymbol(
  sym: TsSymbol | undefined,
  requireBody = false,
): ts.FunctionDeclaration | undefined {
  if (!sym) return undefined;
  let first: ts.FunctionDeclaration | undefined;
  for (const d of sym.declarations) {
    const resolved = d.resolve();
    if (resolved?.kind !== SyntaxKind.FunctionDeclaration) continue;
    const fn = resolved as ts.FunctionDeclaration;
    if (fn.body !== undefined) return fn;
    if (!first) first = fn;
  }
  return requireBody ? undefined : first;
}

export function resolveModuleFnDecl(
  ctx: StrictCheckContext,
  expr: Node,
  opts?: {
    readonly allowElementAccess?: boolean;
    readonly requireBody?: boolean;
    readonly isLocalVar?: (name: string) => boolean;
    readonly getRecvTy?: (recv: Node) => Type | undefined;
  },
): ts.FunctionDeclaration | undefined {
  const inner = unwrapParens(expr);
  let sym: TsSymbol | undefined;
  if (inner.kind === SyntaxKind.Identifier) {
    if (opts?.isLocalVar?.((inner as ts.Identifier).text)) return undefined;
    sym = ctx.resolveSymbol(inner);
  } else if (inner.kind === SyntaxKind.PropertyAccessExpression) {
    const pa = inner as ts.PropertyAccessExpression;
    if (!opts?.allowElementAccess && pa.questionDotToken) return undefined;
    const recv = unwrapParens(pa.expression);
    const recvTy = opts?.getRecvTy ? opts.getRecvTy(recv) : ctx.host.getTypeAtLocation(recv);
    if (recvTy && ctx.ta.isModuleNamespaceType(recvTy)) {
      sym = ctx.resolveSymbol(pa);
    }
  } else if (opts?.allowElementAccess && inner.kind === SyntaxKind.ElementAccessExpression) {
    const ea = inner as ts.ElementAccessExpression;
    const memberName = getStaticStringLiteral(ea.argumentExpression);
    if (memberName !== undefined) {
      const recv = unwrapParens(ea.expression);
      const recvTy = opts?.getRecvTy ? opts.getRecvTy(recv) : ctx.host.getTypeAtLocation(recv);
      if (recvTy && ctx.ta.isModuleNamespaceType(recvTy)) {
        const propSym = ctx.host.getPropertyOfType(recvTy, memberName);
        sym = propSym ? ctx.host.resolveAliased(propSym) : undefined;
      }
    }
  }
  return resolveFnDeclFromSymbol(sym, opts?.requireBody);
}

/** Pre-warms `host.batchGetSymbols` for identifier, type-ref, and namespace-member lookups in `sf`. */
export function prewarmStrictSymbols(host: TsProjectHost, sf: SourceFile): void {
  const { namespaceNames } = collectValueImports(sf);
  const nodes: Node[] = [];
  const collect = (node: Node): void => {
    if (
      node.kind === SyntaxKind.ImportDeclaration ||
      node.kind === SyntaxKind.ExportDeclaration ||
      node.kind === SyntaxKind.ImportEqualsDeclaration
    ) {
      return;
    }
    if (node.kind === SyntaxKind.TypeReference) {
      const tn = (node as ts.TypeReferenceNode).typeName;
      nodes.push(tn.kind === SyntaxKind.QualifiedName ? (tn as ts.QualifiedName).right : tn);
    } else if (node.kind === SyntaxKind.Identifier) {
      const id = node as ts.Identifier;
      if (id.text !== "undefined" && !isDeclarationOrMemberName(id, false)) {
        nodes.push(id);
      }
    } else if (node.kind === SyntaxKind.PropertyAccessExpression && namespaceNames.size > 0) {
      const pa = node as ts.PropertyAccessExpression;
      const base = unwrapParens(pa.expression);
      if (base.kind === SyntaxKind.Identifier && namespaceNames.has((base as ts.Identifier).text)) {
        nodes.push(pa.name);
      }
    }
    node.forEachChild(collect);
  };
  collect(sf);
  if (nodes.length > 0) host.batchGetSymbols(nodes);
}

function scanExternalRtBody(ctx: StrictCheckContext, fn: ts.FunctionDeclaration): void {
  if (!fn.body || ctx.scannedExternalRtFns.has(fn) || getSourceFileOf(fn) === ctx.sf) return;
  ctx.scannedExternalRtFns.add(fn);
  const symNodes: Node[] = [];
  const collectCallSyms = (n: Node): void => {
    if (TYPE_ONLY_NODE_KINDS.has(n.kind)) return;
    if (n.kind === SyntaxKind.CallExpression) {
      const call = n as ts.CallExpression;
      const callee = unwrapParens(call.expression);
      if (callee.kind === SyntaxKind.Identifier) {
        symNodes.push(callee);
      } else if (callee.kind === SyntaxKind.PropertyAccessExpression) {
        const pa = callee as ts.PropertyAccessExpression;
        symNodes.push(pa.name);
        const recv = unwrapParens(pa.expression);
        if (recv.kind === SyntaxKind.Identifier) symNodes.push(recv);
      }
      for (const arg of call.arguments) {
        const inner = unwrapParens(arg);
        if (inner.kind === SyntaxKind.Identifier) symNodes.push(inner);
        else if (inner.kind === SyntaxKind.PropertyAccessExpression) {
          symNodes.push((inner as ts.PropertyAccessExpression).name);
        }
      }
    }
    n.forEachChild(collectCallSyms);
  };
  collectCallSyms(fn.body);
  if (symNodes.length > 0) ctx.host.batchGetSymbols(symNodes);
  const resolveExternalRtFn = (expr: Node): ts.FunctionDeclaration | undefined => {
    const targetFn = resolveModuleFnDecl(ctx, expr);
    return targetFn && getFunctionDeclLayer(targetFn) === "rt" ? targetFn : undefined;
  };
  const visit = (n: Node): void => {
    if (TYPE_ONLY_NODE_KINDS.has(n.kind)) return;
    if (n.kind === SyntaxKind.CallExpression) {
      const call = n as ts.CallExpression;
      const callee = unwrapParens(call.expression);
      const directTarget = resolveExternalRtFn(callee);
      if (directTarget) {
        ctx.recordRtEdge(fn, directTarget, call);
      }
      const coreCallee =
        callee.kind === SyntaxKind.Identifier || callee.kind === SyntaxKind.PropertyAccessExpression
          ? ctx.resolveCoreName(callee)
          : undefined;
      if (coreCallee === "cfn" && call.arguments[0]) {
        const cfnTarget = resolveExternalRtFn(call.arguments[0]);
        if (cfnTarget) ctx.recordRtEdge(fn, cfnTarget, call.arguments[0]);
      } else if (callee.kind === SyntaxKind.PropertyAccessExpression) {
        const pa = callee as ts.PropertyAccessExpression;
        const recv = unwrapParens(pa.expression);
        const coreRecv =
          recv.kind === SyntaxKind.Identifier || recv.kind === SyntaxKind.PropertyAccessExpression
            ? ctx.resolveCoreName(recv)
            : undefined;
        if (coreRecv === "Resource") {
          const cleanupArg =
            pa.name.text === "own"
              ? call.arguments[1]
              : pa.name.text === "ownWith"
                ? call.arguments[2]
                : undefined;
          if (cleanupArg) {
            const cleanupTarget = resolveExternalRtFn(cleanupArg);
            if (cleanupTarget) ctx.recordRtEdge(fn, cleanupTarget, cleanupArg);
          }
        }
      }
    }
    n.forEachChild(visit);
  };
  visit(fn.body);
}
