// The ONLY module importing typescript/unstable/*. Isolates tsgo IPC and AST/Checker access.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  API,
  ElementFlags,
  NodeBuilderFlags,
  ObjectFlags,
  SignatureKind,
  SymbolFlags,
  TypeFlags,
  isErrorType,
  type Checker,
  type CompilerOptions,
  type Program,
  type Project,
  type Signature,
  type Snapshot,
  type Symbol as TsSymbol,
  type TemplateLiteralType,
  type TupleType,
  type Type,
  type TypeReference,
} from "typescript/unstable/sync";
import { NodeFlags, SyntaxKind, type Node, type SourceFile } from "typescript/unstable/ast";
import type * as ast from "typescript/unstable/ast";
import type { FileSystem } from "typescript/unstable/fs";
import type { Diagnostic, Range } from "./diagnostics.ts";

export { NodeFlags, SyntaxKind };
export type * as ts from "typescript/unstable/ast";
export type { Node, SourceFile, TsSymbol, Type };

export type TriadCorePrimitive = "requires" | "ensures" | "invariant" | "test" | "panic";

const CORE_PRIMITIVES = new Set<string>(["requires", "ensures", "invariant", "test", "panic"]);

const ARRAY_MUTATORS = new Set([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "reverse",
  "sort",
  "fill",
  "copyWithin",
]);

const MAP_MUTATORS = new Set(["set", "delete", "clear"]);
const SET_MUTATORS = new Set(["add", "delete", "clear"]);
const TYPED_ARRAY_MUTATORS = new Set(["set", "fill", "copyWithin", "reverse", "sort"]);
const TYPED_ARRAY_NAMES = new Set([
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float16Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
]);
const OBJECT_MUTATORS = new Set([
  "assign",
  "defineProperty",
  "defineProperties",
  "setPrototypeOf",
  "freeze",
  "seal",
  "preventExtensions",
]);
const REFLECT_MUTATORS = new Set([
  "set",
  "deleteProperty",
  "defineProperty",
  "setPrototypeOf",
  "preventExtensions",
]);
const DATAVIEW_MUTATORS = new Set([
  "setInt8",
  "setUint8",
  "setInt16",
  "setUint16",
  "setInt32",
  "setUint32",
  "setFloat16",
  "setFloat32",
  "setFloat64",
  "setBigInt64",
  "setBigUint64",
]);
const ATOMICS_MUTATORS = new Set([
  "store",
  "add",
  "sub",
  "and",
  "or",
  "xor",
  "exchange",
  "compareExchange",
  "wait",
  "notify",
]);
const URL_SEARCH_PARAMS_MUTATORS = new Set(["append", "delete", "set", "sort"]);
const ARRAY_BUFFER_MUTATORS = new Set(["resize", "transfer", "transferToFixedLength"]);
const SHARED_ARRAY_BUFFER_MUTATORS = new Set(["grow"]);
const CORE_CONTAINER_MUTATORS = new Map<string, ReadonlySet<string>>([
  ["Slice", new Set(["set"])],
  ["Vec", new Set(["set", "push", "pop", "clear"])],
  ["Pool", new Set(["set", "remove", "clear", "insert"])],
  ["Arena", new Set(["alloc", "reset"])],
]);
const CORE_CONTAINER_NAMES = new Set(["Slice", "Vec", "Pool", "Arena"]);
const COVARIANT_ITERABLE_LIB_NAMES = new Set([
  "ReadonlySet",
  "Set",
  "WeakSet",
  "WeakRef",
  "ArrayLike",
  "Iterable",
  "Iterator",
  "IterableIterator",
  "AsyncIterable",
  "AsyncIterator",
  "AsyncIterableIterator",
  "Generator",
  "AsyncGenerator",
]);
const ASYNC_ITERABLE_LIB_NAMES = new Set([
  "AsyncIterable",
  "AsyncIterator",
  "AsyncIterableIterator",
  "AsyncGenerator",
]);
const ITERATOR_TRIPLE_LIB_NAMES = new Set([
  "Iterator",
  "IterableIterator",
  "Generator",
  "AsyncIterator",
  "AsyncIterableIterator",
  "AsyncGenerator",
]);
const PRIMITIVE_OR_BOTTOM_FLAGS =
  TypeFlags.StringLike |
  TypeFlags.NumberLike |
  TypeFlags.BooleanLike |
  TypeFlags.BigIntLike |
  TypeFlags.ESSymbolLike |
  TypeFlags.Void |
  TypeFlags.Undefined |
  TypeFlags.Null |
  TypeFlags.Never |
  TypeFlags.Any |
  TypeFlags.Unknown;

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export const BUNDLED_CORE_ENTRY = safeRealpath(
  resolve(fileURLToPath(new URL("../../core/src/index.ts", import.meta.url))),
);

const corePathCache = new Map<string, boolean>();

function isTriadCorePath(filePath: string): boolean {
  const cached = corePathCache.get(filePath);
  if (cached !== undefined) return cached;
  const real = safeRealpath(filePath);
  if (real === BUNDLED_CORE_ENTRY) {
    corePathCache.set(filePath, true);
    return true;
  }
  let cur = dirname(real);
  let found = false;
  while (true) {
    const pkgPath = join(cur, "package.json");
    if (existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: unknown };
        found = parsed.name === "@triad/core";
      } catch {
        found = false;
      }
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  corePathCache.set(filePath, found);
  return found;
}

const ESM_EXPORT_CONDITIONS = new Set(["node", "import", "default"]);

function resolveConditionEntry(entry: unknown): string | null | undefined {
  if (entry === null) return null;
  if (typeof entry === "string") return entry;
  if (Array.isArray(entry)) {
    for (const item of entry) {
      const hit = resolveConditionEntry(item);
      if (typeof hit === "string") return hit;
    }
    return undefined;
  }
  if (entry && typeof entry === "object") {
    const obj = entry as Record<string, unknown>;
    // Follow Node ESM condition priority: first matching condition in package.json declaration order.
    for (const key of Object.keys(obj)) {
      if (!ESM_EXPORT_CONDITIONS.has(key)) continue;
      const hit = resolveConditionEntry(obj[key]);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

/** Resolves a package.json `exports` field for `subPath` (e.g. `"."` or `"./math"`), supporting conditions, arrays, `null`, and `*` wildcards. */
export function resolvePackageExportsTarget(exportsField: unknown, subPath: string): string | undefined {
  if (exportsField === null || exportsField === undefined) return undefined;
  if (typeof exportsField === "string") return subPath === "." ? exportsField : undefined;
  if (Array.isArray(exportsField)) {
    if (subPath !== ".") return undefined;
    const hit = resolveConditionEntry(exportsField);
    return typeof hit === "string" ? hit : undefined;
  }
  if (typeof exportsField !== "object") return undefined;

  const obj = exportsField as Record<string, unknown>;
  const keys = Object.keys(obj);
  const isSubpathMap = keys.some((k) => k.startsWith("."));

  if (!isSubpathMap) {
    if (subPath !== ".") return undefined;
    const hit = resolveConditionEntry(obj);
    return typeof hit === "string" ? hit : undefined;
  }

  if (subPath in obj && !subPath.includes("*")) {
    const hit = resolveConditionEntry(obj[subPath]);
    return typeof hit === "string" ? hit : undefined;
  }

  // Match `*` wildcard patterns using Node's specificity ordering (longest prefix, then longest key).
  let bestKey: string | undefined;
  let bestPrefixLen = -1;
  let bestMatch: string | undefined;
  for (const key of keys) {
    const starIdx = key.indexOf("*");
    if (starIdx < 0 || key.indexOf("*", starIdx + 1) >= 0) continue;
    const prefix = key.slice(0, starIdx);
    const suffix = key.slice(starIdx + 1);
    if (!subPath.startsWith(prefix) || !subPath.endsWith(suffix)) continue;
    if (subPath.length < prefix.length + suffix.length) continue;
    const matched = subPath.slice(prefix.length, subPath.length - suffix.length);
    if (
      prefix.length > bestPrefixLen ||
      (prefix.length === bestPrefixLen && bestKey !== undefined && key.length > bestKey.length)
    ) {
      bestKey = key;
      bestPrefixLen = prefix.length;
      bestMatch = matched;
    }
  }
  if (bestKey !== undefined && bestMatch !== undefined) {
    const rawTarget = resolveConditionEntry(obj[bestKey]);
    if (typeof rawTarget === "string") {
      return rawTarget.replaceAll("*", bestMatch);
    }
  }
  return undefined;
}

export function findInstalledCoreEntry(startDir: string): string | undefined {
  let cur = resolve(startDir);
  while (true) {
    const pkgDir = join(cur, "node_modules", "@triad", "core");
    if (existsSync(pkgDir)) {
      const pkgJsonPath = join(pkgDir, "package.json");
      if (existsSync(pkgJsonPath)) {
        try {
          const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
            exports?: unknown;
            module?: unknown;
            main?: unknown;
          };
          const rel =
            resolvePackageExportsTarget(pkg.exports, ".") ??
            (typeof pkg.module === "string" ? pkg.module : undefined) ??
            (typeof pkg.main === "string" ? pkg.main : undefined);
          if (rel) {
            const candidate = resolve(pkgDir, rel);
            if (existsSync(candidate)) return safeRealpath(candidate);
          }
        } catch {
          // fall through to standard entry points
        }
      }
      for (const rel of ["src/index.ts", "dist/index.js", "index.mjs", "index.js", "index.ts"]) {
        const candidate = join(pkgDir, rel);
        if (existsSync(candidate)) return safeRealpath(candidate);
      }
    }
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

/** Resolves project-installed `node_modules/@triad/core` first, falling back to compiler-bundled `@triad/core`. */
export function resolveTriadCoreEntry(fromDir: string): string {
  return findInstalledCoreEntry(fromDir) ?? BUNDLED_CORE_ENTRY;
}

const GENERATOR_TYPE_NAMES = new Set(["Generator", "AsyncGenerator"]);

const TYPE_ONLY_DECL_KINDS = new Set<SyntaxKind>([
  SyntaxKind.InterfaceDeclaration,
  SyntaxKind.TypeAliasDeclaration,
  SyntaxKind.TypeParameter,
]);

const STRICT_SUB_FLAGS = [
  "noImplicitAny",
  "strictNullChecks",
  "strictFunctionTypes",
  "strictBindCallApply",
  "strictPropertyInitialization",
  "noImplicitThis",
  "useUnknownInCatchVariables",
  "strictBuiltinIteratorReturn",
] as const;

const SAME_PRIMITIVE_MASKS = [
  TypeFlags.StringLike,
  TypeFlags.NumberLike,
  TypeFlags.BooleanLike,
  TypeFlags.BigIntLike,
  TypeFlags.ESSymbolLike,
] as const;

export interface TsDiag {
  readonly pos: number;
  readonly end: number;
  readonly code: number;
  readonly text: string;
}

export interface HostTimings {
  readonly startupMs: number;
  readonly snapshotMs: number;
}

export interface VarianceViolation {
  readonly kind: "mutable-array-covariance" | "mutable-tuple-covariance";
  readonly source: string;
  readonly target: string;
}

export type CallArgTarget =
  | { readonly kind: "normal"; readonly target: Type }
  | { readonly kind: "spread-rest"; readonly elemTarget: Type }
  | { readonly kind: "spread-fixed"; readonly elemTargets: readonly (Type | undefined)[] };

export type CallConstraintCheck =
  | { readonly argIndex: number; readonly kind: "direct"; readonly target: Type }
  | {
      readonly argIndex: number;
      readonly kind: "prop";
      readonly propName: string;
      readonly target: Type;
    }
  | { readonly argIndex: number; readonly kind: "violation"; readonly violation: VarianceViolation };

export interface ContextualFunctionTargets {
  readonly params: readonly (Type | undefined)[];
  readonly restElem?: Type;
  readonly returnType?: Type;
}

export interface TsProjectHost {
  readonly timings: HostTimings;
  getSourceFile(filePath: string): SourceFile | undefined;
  getSourceFileOfNode(node: Node): SourceFile | undefined;
  isUserProjectSourceFile(sf: SourceFile): boolean;
  getSyntacticDiagnostics(filePath: string): readonly TsDiag[];
  getSemanticDiagnostics(filePath: string): {
    readonly diags: readonly TsDiag[];
    readonly elapsedMs: number;
  };
  batchGetTypes(nodes: readonly Node[]): {
    readonly types: readonly (Type | undefined)[];
    readonly elapsedMs: number;
  };
  batchGetSymbols(nodes: readonly Node[]): {
    readonly symbols: readonly (TsSymbol | undefined)[];
    readonly elapsedMs: number;
  };
  getSymbolAtLocation(node: Node): TsSymbol | undefined;
  getShorthandValueSymbol(node: Node): TsSymbol | undefined;
  getDeclaredSymbolType(sym: TsSymbol): Type | undefined;
  getDeclaredTypeOfNode(node: Node): Type | undefined;
  getTypeAtLocation(node: Node): Type | undefined;
  getTypeFromTypeNode(node: ast.TypeNode): Type | undefined;
  getNonNullableType(type: Type): Type;
  getDeclaredTargetType(lhsExpr: Node): Type | undefined;
  getPropertyOfType(type: Type, name: string): TsSymbol | undefined;
  getTargetPropertyTypes(targetType: Type, propName: string): readonly Type[];
  getTargetComputedPropertyTypes(targetType: Type, keyType: Type): readonly Type[];
  getTargetArrayElementTypes(
    targetType: Type,
    index: number,
    isRest?: boolean,
    trailingFixedCount?: number,
  ): readonly Type[];
  getTupleTrailingCount(targetType: Type): number;
  getTargetTrailingElementTypes(targetType: Type, offsetFromEnd: number): readonly Type[];
  getArrayElementType(type: Type, index: number): Type | undefined;
  getIterableElementTypes(type: Type, index: number, isRest?: boolean): readonly Type[];
  getAsyncIterableElementTypes(type: Type): readonly Type[];
  hasIterableAnyOutsideIndices(
    type: Type,
    startIndex: number,
    excludedRelIndices: ReadonlySet<number>,
  ): boolean;
  getStaticPropertyKey(keyType: Type): string | undefined;
  getExternalPropertyTypes(type: Type, name: string, sf: SourceFile): readonly Type[];
  getExternalComputedPropertyTypes(type: Type, keyType: Type, sf: SourceFile): readonly Type[];
  hasExternalAnyOutsideKeys(type: Type, excludedKeys: ReadonlySet<string>, sf: SourceFile): boolean;
  getResolvedCallSourcePath(callNode: Node): string | undefined;
  getResolvedCallDeclaration(callNode: Node): Node | undefined;
  getResolvedPropertyDeclarations(paNode: ast.PropertyAccessExpression): readonly Node[];
  getResolvedSymbolDeclarations(node: Node): readonly Node[];
  getImplementationDeclaration(decl: Node): Node | undefined;
  getFreshBuiltinContainerTarget(
    callOrNew: ast.CallExpression | ast.NewExpression,
    targetType: Type,
    unwrapSourcePromise: boolean,
  ):
    | { readonly kind: "promise"; readonly target: Type }
    | { readonly kind: "map"; readonly keyTarget?: Type; readonly valTarget?: Type }
    | { readonly kind: "set"; readonly elemTarget: Type }
    | undefined;
  getCallThisTarget(callNode: Node): Type | undefined;
  getCallArgumentTargets(callNode: Node, args: readonly Node[]): readonly (CallArgTarget | undefined)[];
  getCallConstraintChecks(callNode: Node, args: readonly Node[]): readonly CallConstraintCheck[];
  getClassBaseTypes(classNode: ast.ClassLikeDeclaration): readonly Type[];
  getFunctionReturnTarget(fnDecl: Node, isAsync: boolean): Type | undefined;
  getGeneratorYieldTarget(fnDecl: Node): Type | undefined;
  getContextualFunctionTargets(targetType: Type, fnType?: Type): readonly ContextualFunctionTargets[];
  getFixedTupleLength(type: Type): number | undefined;
  getMatchingUnionTargets(sourceType: Type, targetType: Type): readonly Type[];
  unwrapPromiseType(type: Type): Type;
  unwrapAwaitedTypes(type: Type): readonly Type[];
  containsMutableArrayOrTuple(type: Type): boolean;
  findMutableVarianceViolation(
    source: Type,
    target: Type,
    excludedTargetProps?: ReadonlySet<string>,
  ): VarianceViolation | undefined;
  isAmbientGlobalSymbol(sym: TsSymbol | undefined, sf: SourceFile): boolean;
  isDeclaredOutsideFile(sym: TsSymbol | undefined, sf: SourceFile): boolean;
  isSymbolDeclaredOnlyInFile(sym: TsSymbol | undefined, sf: SourceFile): boolean;
  isModuleNamespaceType(type: Type): boolean;
  getTriadCoreSymbolKind(node: Node): TriadCorePrimitive | undefined;
  getTriadCoreMemberKind(type: Type, memberName: string): TriadCorePrimitive | undefined;
  isTriadCoreNamespace(node: Node): boolean;
  isTriadTestType(type: Type): boolean;
  isMutatingContractCall(recvType: Type, methodName: string): boolean;
  checkEnsuresPredicateType(
    fnDecl: Node,
    predExpr: Node,
    isAsync: boolean,
    explicitTypeArg?: ast.TypeNode,
  ): { readonly expected: string; readonly actual: string } | undefined;
  hasCapabilityMarker(type: Type): boolean;
  collectCapabilityNames(type: Type): readonly string[];
  collectInstanceFieldCapabilities(type: Type): readonly string[];
  collectFunctionCapabilities(fnDecl: Node): readonly string[];
  isDeterministicType(type: Type): boolean;
  isDeterministicFunction(fnDecl: Node, extraClassType?: Type): boolean;
  getTypeAliasString(decl: ast.TypeAliasDeclaration): string;
  getConstructorSignatureString(classDecl: ast.ClassDeclaration): string | undefined;
  getFunctionSignatureCapabilityType(fnDecl: Node): Type | undefined;
  getBannedAmbientMemberTypeOwner(type: Type, memberName: string): "Math" | "JSON" | undefined;
  getStringLiteralValues(type: Type): readonly string[];
  isSafeStrictEqualityPair(left: Type, right: Type): boolean;
  isPromiseType(type: Type): boolean;
  isBooleanType(type: Type): boolean;
  isErrorType(type: Type): boolean;
  isAnyType(type: Type): boolean;
  isUnknownType(type: Type): boolean;
  isEvolvingArrayType(type: Type): boolean;
  containsDirectAny(type: Type): boolean;
  containsAnyValue(type: Type): boolean;
  typeToString(type: Type, enclosingDecl?: Node): string;
  close(): void;
}

export interface OpenedProjectFiles {
  readonly hostsByFile: ReadonlyMap<string, TsProjectHost>;
  readonly configDiagnostics: readonly Diagnostic[];
}

export interface TsHostSession {
  openForFiles(filePaths: readonly string[], explicitTsconfig?: string): OpenedProjectFiles;
  invalidateFiles(filePaths: readonly string[]): void;
  close(): void;
}

function findNearestTsconfig(startDir: string): string | undefined {
  let cur = resolve(startDir);
  while (true) {
    if (cur.endsWith("/node_modules") || cur.includes("/node_modules/")) return undefined;
    const candidate = join(cur, "tsconfig.json");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

function hasInstalledCore(startDir: string): boolean {
  return findInstalledCoreEntry(startDir) !== undefined;
}

function findOptionRange(configText: string | undefined, optionKey: string): Range {
  if (!configText) return { start: { line: 1, col: 1 }, end: { line: 1, col: 1 } };
  const needle = `"${optionKey}"`;
  const idx = configText.indexOf(needle);
  const targetOffset = idx >= 0 ? idx : Math.max(0, configText.indexOf('"compilerOptions"'));
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < targetOffset; i++) {
    if (configText.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  const col = targetOffset - lineStart + 1;
  const endCol = idx >= 0 ? col + needle.length : col;
  return { start: { line, col }, end: { line, col: endCol } };
}

function validateTsConfig(tsconfigPath: string, opts: CompilerOptions): Diagnostic[] {
  const diags: Diagnostic[] = [];
  let text: string | undefined;
  try {
    text = readFileSync(tsconfigPath, "utf8");
  } catch {
    text = undefined;
  }
  const pushOpt = (option: string, message: string): void => {
    diags.push({
      code: "E7003",
      severity: "error",
      message,
      file: tsconfigPath,
      range: findOptionRange(text, option),
      data: { option },
    });
  };
  if (opts.strict !== true) {
    pushOpt("strict", "tsconfig.json must set \"strict\": true for TriadScript soundness");
  }
  for (const flag of STRICT_SUB_FLAGS) {
    if (opts[flag] === false) {
      pushOpt(
        flag,
        `tsconfig.json must not set "${flag}": false; all "strict" checks are required for TriadScript soundness`,
      );
    }
  }
  if (opts.noUncheckedIndexedAccess !== true) {
    pushOpt(
      "noUncheckedIndexedAccess",
      "tsconfig.json must set \"noUncheckedIndexedAccess\": true for TriadScript soundness",
    );
  }
  if (opts.exactOptionalPropertyTypes !== true) {
    pushOpt(
      "exactOptionalPropertyTypes",
      "tsconfig.json must set \"exactOptionalPropertyTypes\": true for TriadScript soundness",
    );
  }
  if (!Array.isArray(opts.types) || opts.types.length !== 0) {
    pushOpt(
      "types",
      "tsconfig.json must explicitly set \"types\": [] to prevent silent ambient globals",
    );
  }
  return diags;
}

function buildProjectHost(
  project: Project,
  timings: HostTimings,
  onClose: () => void,
): TsProjectHost {
  const program: Program = project.program;
  const checker: Checker = project.checker;
  const emitter = project.emitter;

  const isFromDefaultLibrary = (
    nodeHandle: { path: TsSymbol["declarations"][number]["path"] } | undefined,
  ): boolean => {
    if (!nodeHandle) return false;
    return program.getSourceFileMetadataByPath(nodeHandle.path)?.isDefaultLibrary === true;
  };

  const isPureDefaultLibrarySymbol = (sym: TsSymbol | undefined): boolean => {
    if (!sym || sym.declarations.length === 0) return false;
    return sym.declarations.every((d) => isFromDefaultLibrary(d));
  };

  const hasDefaultLibraryDeclaration = (sym: TsSymbol | undefined): boolean => {
    if (!sym) return false;
    return sym.declarations.some((d) => isFromDefaultLibrary(d));
  };

  const isAnyType = (t: Type): boolean => (t.flags & TypeFlags.Any) !== 0 && !isErrorType(t);

  const isEvolvingArrayType = (t: Type): boolean =>
    t.isObjectType() && (t.objectFlags & ObjectFlags.EvolvingArray) !== 0;

  // shortcut: catch tsgo 7.0.2 empty-tuple TypeReference panic at IPC boundary; remove once upstream tsgo fixes newTypeResponse
  const isTsgoEmptyTuplePanic = (err: unknown): boolean =>
    err instanceof Error && err.message.includes("not *checker.TupleType");

  const getTupleTarget = (type: Type): TupleType | undefined => {
    if (type.isTupleType()) return type;
    if (type.isTypeReference()) {
      const target = type.getTarget();
      if (target.isTupleType()) return target;
    }
    return undefined;
  };

  const safeGetTypeOfSymbol = (sym: TsSymbol): Type | undefined => {
    try {
      return checker.getTypeOfSymbol(sym);
    } catch (err) {
      if (isTsgoEmptyTuplePanic(err)) return undefined;
      throw err;
    }
  };

  const safeGetTypeArguments = (type: TypeReference): readonly (Type | undefined)[] => {
    try {
      return checker.getTypeArguments(type);
    } catch (err) {
      if (!isTsgoEmptyTuplePanic(err)) throw err;
      const tupleTarget = getTupleTarget(type);
      if (!tupleTarget) return [];
      return tupleTarget.elementFlags.map((_, i) => {
        const sym = checker.getPropertyOfType(type, String(i));
        return sym ? safeGetTypeOfSymbol(sym) : undefined;
      });
    }
  };

  const fetchTypesResilient = (batch: readonly Node[]): (Type | undefined)[] => {
    if (batch.length === 0) return [];
    try {
      return [...checker.getTypeAtLocation(batch)];
    } catch (err) {
      if (!isTsgoEmptyTuplePanic(err)) throw err;
      if (batch.length === 1) return [undefined];
      const mid = batch.length >> 1;
      return [
        ...fetchTypesResilient(batch.slice(0, mid)),
        ...fetchTypesResilient(batch.slice(mid)),
      ];
    }
  };

  const containsDirectAny = (type: Type, seen = new Set<number>()): boolean => {
    if (seen.has(type.id)) return false;
    seen.add(type.id);
    if (isAnyType(type)) return true;
    if (
      type.isTypeParameter() ||
      type.isIndexedAccessType() ||
      type.isConditionalType() ||
      type.isSubstitutionType()
    ) {
      const base = checker.getBaseConstraintOfType(type);
      return base ? containsDirectAny(base, seen) : false;
    }
    if (type.isUnionType() || type.isIntersectionType()) {
      return (type.getTypes() ?? []).some((m) => containsDirectAny(m, seen));
    }
    if (getTupleTarget(type) && type.isTypeReference()) {
      return safeGetTypeArguments(type).some((a) => a !== undefined && containsDirectAny(a, seen));
    }
    if (type.isTypeReference()) {
      const targetSym = type.getTarget().getSymbol() ?? type.getSymbol();
      if (targetSym && isPureDefaultLibrarySymbol(targetSym)) {
        const args = safeGetTypeArguments(type);
        if (GENERATOR_TYPE_NAMES.has(targetSym.name)) {
          return args[0] !== undefined && containsDirectAny(args[0], seen);
        }
        return args.some((a) => a !== undefined && containsDirectAny(a, seen));
      }
    }
    return false;
  };

  const containsAnyValue = (type: Type, seen = new Set<number>()): boolean => {
    if (seen.has(type.id)) return false;
    seen.add(type.id);
    if (isAnyType(type)) return true;
    if (
      type.isTypeParameter() ||
      type.isIndexedAccessType() ||
      type.isConditionalType() ||
      type.isSubstitutionType()
    ) {
      const base = checker.getBaseConstraintOfType(type);
      return base ? containsAnyValue(base, seen) : false;
    }
    if (type.isUnionType() || type.isIntersectionType()) {
      return (type.getTypes() ?? []).some((m) => containsAnyValue(m, seen));
    }
    if (getTupleTarget(type) && type.isTypeReference()) {
      return safeGetTypeArguments(type).some((a) => a !== undefined && containsAnyValue(a, seen));
    }
    if ((type.flags & TypeFlags.Object) !== 0) {
      if (type.isTypeReference()) {
        const target = type.getTarget();
        const targetSym = target.getSymbol() ?? type.getSymbol();
        const typeArgs = safeGetTypeArguments(type);
        if (targetSym && isPureDefaultLibrarySymbol(targetSym)) {
          if (GENERATOR_TYPE_NAMES.has(targetSym.name)) {
            return typeArgs[0] !== undefined && containsAnyValue(typeArgs[0], seen);
          }
          return typeArgs.some((a) => a !== undefined && containsAnyValue(a, seen));
        }
        if (typeArgs.some((a) => a !== undefined && containsAnyValue(a, seen))) return true;
        if (target.isClassOrInterface()) {
          if (checker.getBaseTypes(target).some((b) => containsAnyValue(b, seen))) return true;
        }
      }
      if (type.isClassOrInterface()) {
        if (isPureDefaultLibrarySymbol(type.getSymbol())) return false;
        if (checker.getBaseTypes(type).some((b) => containsAnyValue(b, seen))) return true;
      }
      const isNamedClassOrIface =
        type.isClassOrInterface() ||
        (type.isTypeReference() && type.getTarget().isClassOrInterface());
      const ownerSym = type.isTypeReference()
        ? (type.getTarget().getSymbol() ?? type.getSymbol())
        : type.getSymbol();
      for (const prop of checker.getPropertiesOfType(type)) {
        if (isNamedClassOrIface) {
          const parent = prop.getParent();
          if (parent && parent !== ownerSym && isPureDefaultLibrarySymbol(parent)) continue;
        }
        const propType = safeGetTypeOfSymbol(prop);
        if (propType && containsAnyValue(propType, seen)) return true;
      }
      for (const idx of checker.getIndexInfosOfType(type)) {
        if (containsAnyValue(idx.valueType, seen)) return true;
      }
      for (const kind of [SignatureKind.Call, SignatureKind.Construct]) {
        for (const sig of checker.getSignaturesOfType(type, kind)) {
          const ret = checker.getReturnTypeOfSignature(sig);
          if (ret && containsAnyValue(ret, seen)) return true;
        }
      }
    }
    return false;
  };

  const hasCapabilityMarker = (type: Type, seen = new Set<number>()): boolean => {
    if (seen.has(type.id)) return false;
    seen.add(type.id);
    if (type.isUnionType() || type.isIntersectionType()) {
      return (type.getTypes() ?? []).some((m) => hasCapabilityMarker(m, seen));
    }
    if (
      type.isTypeParameter() ||
      type.isIndexedAccessType() ||
      type.isConditionalType() ||
      type.isSubstitutionType()
    ) {
      const base = checker.getBaseConstraintOfType(type);
      if (base) return hasCapabilityMarker(base, seen);
      if (type.isConditionalType()) {
        return (
          hasCapabilityMarker(type.getTrueType(), seen) ||
          hasCapabilityMarker(type.getFalseType(), seen)
        );
      }
      return false;
    }
    if ((type.flags & TypeFlags.Object) !== 0) {
      if (checker.getPropertyOfType(type, "__triadCapability") !== undefined) {
        return true;
      }
      if (type.isTypeReference()) {
        const typeArgs = safeGetTypeArguments(type);
        if (typeArgs.some((a) => a !== undefined && hasCapabilityMarker(a, seen))) {
          return true;
        }
        const target = type.getTarget();
        const targetSym = target.getSymbol() ?? type.getSymbol();
        if (targetSym && isPureDefaultLibrarySymbol(targetSym)) {
          return false;
        }
        if (target.isClassOrInterface()) {
          if (checker.getBaseTypes(target).some((b) => hasCapabilityMarker(b, seen))) {
            return true;
          }
        }
      }
      if (type.isClassOrInterface()) {
        if (isPureDefaultLibrarySymbol(type.getSymbol())) {
          return false;
        }
        if (checker.getBaseTypes(type).some((b) => hasCapabilityMarker(b, seen))) {
          return true;
        }
      }
      if (
        type.isObjectType() &&
        (type.objectFlags & ObjectFlags.Mapped) !== 0 &&
        (type.objectFlags & ObjectFlags.CouldContainTypeVariables) !== 0
      ) {
        if (type.getAliasTypeArguments().some((a) => hasCapabilityMarker(a, seen))) {
          return true;
        }
        for (const decl of type.getSymbol()?.declarations ?? []) {
          const resolved = decl.resolve();
          if (resolved?.kind === SyntaxKind.MappedType) {
            const valNode = (resolved as ast.MappedTypeNode).type;
            if (valNode) {
              const valType = checker.getTypeFromTypeNode(valNode);
              if (valType && hasCapabilityMarker(valType, seen)) return true;
            }
          }
        }
      }
      const isNamedClassOrIface =
        type.isClassOrInterface() ||
        (type.isTypeReference() && type.getTarget().isClassOrInterface());
      const ownerSym = type.isTypeReference()
        ? (type.getTarget().getSymbol() ?? type.getSymbol())
        : type.getSymbol();
      for (const prop of checker.getPropertiesOfType(type)) {
        if (isNamedClassOrIface) {
          const parent = prop.getParent();
          if (parent && parent !== ownerSym && isPureDefaultLibrarySymbol(parent)) continue;
        }
        const propType = safeGetTypeOfSymbol(prop);
        if (propType && hasCapabilityMarker(propType, seen)) {
          return true;
        }
      }
      for (const idx of checker.getIndexInfosOfType(type)) {
        if (hasCapabilityMarker(idx.valueType, seen)) {
          return true;
        }
      }
      for (const kind of [SignatureKind.Call, SignatureKind.Construct]) {
        for (const sig of checker.getSignaturesOfType(type, kind)) {
          const ret = checker.getReturnTypeOfSignature(sig);
          if (ret && hasCapabilityMarker(ret, seen)) {
            return true;
          }
          const pred = checker.getTypePredicateOfSignature(sig);
          if (pred?.type && hasCapabilityMarker(pred.type, seen)) {
            return true;
          }
          const thisParam = sig.getThisParameter();
          if (thisParam) {
            const thisType = checker.getTypeOfSymbol(thisParam);
            if (thisType && hasCapabilityMarker(thisType, seen)) {
              return true;
            }
          }
          const paramCount = sig.parameters.length;
          for (let i = 0; i < paramCount; i++) {
            const paramType = checker.getParameterType(sig, i);
            if (paramType && hasCapabilityMarker(paramType, seen)) {
              return true;
            }
          }
          const restType = checker.getRestTypeOfSignature(sig);
          if (restType && hasCapabilityMarker(restType, seen)) {
            return true;
          }
        }
      }
    }
    return false;
  };

  const getFunctionSignatureCapabilityType = (fnDecl: Node): Type | undefined => {
    const sig = checker.getSignatureFromDeclaration(fnDecl);
    if (!sig) return undefined;
    const ret = checker.getReturnTypeOfSignature(sig);
    if (ret && hasCapabilityMarker(ret)) return ret;
    const pred = checker.getTypePredicateOfSignature(sig);
    if (pred?.type && hasCapabilityMarker(pred.type)) return pred.type;
    return undefined;
  };

  const isBuiltinPromiseSymbol = (sym: TsSymbol | undefined): boolean => {
    if (!sym) return false;
    if (sym.name !== "Promise" && sym.name !== "PromiseLike") return false;
    return hasDefaultLibraryDeclaration(sym);
  };

  const hasImplementsPromise = (sym: TsSymbol | undefined, seen: Set<number>): boolean => {
    if (!sym) return false;
    for (const decl of sym.declarations) {
      if (decl.kind !== SyntaxKind.ClassDeclaration && decl.kind !== SyntaxKind.ClassExpression) {
        continue;
      }
      const resolved = decl.resolve() as ast.ClassLikeDeclaration | undefined;
      for (const hc of resolved?.heritageClauses ?? []) {
        if (hc.token !== SyntaxKind.ImplementsKeyword) continue;
        for (const expr of hc.types) {
          const ht = checker.getTypeAtLocation(expr);
          if (ht && isPromiseType(ht, seen)) return true;
        }
      }
    }
    return false;
  };

  const isPromiseType = (type: Type, seen = new Set<number>()): boolean => {
    if (seen.has(type.id)) return false;
    seen.add(type.id);
    if (type.isUnionType() || type.isIntersectionType()) {
      return (type.getTypes() ?? []).some((m) => isPromiseType(m, seen));
    }
    if (
      type.isTypeParameter() ||
      type.isIndexedAccessType() ||
      type.isConditionalType() ||
      type.isSubstitutionType()
    ) {
      const base = checker.getBaseConstraintOfType(type);
      return base ? isPromiseType(base, seen) : false;
    }
    const sym = type.getSymbol();
    if (isBuiltinPromiseSymbol(sym)) return true;
    if (hasImplementsPromise(sym, seen)) return true;
    if (type.isTypeReference()) {
      const target = type.getTarget();
      const targetSym = target.getSymbol();
      if (isBuiltinPromiseSymbol(targetSym)) return true;
      if (hasImplementsPromise(targetSym, seen)) return true;
      if (target.isClassOrInterface()) {
        if (checker.getBaseTypes(target).some((b) => isPromiseType(b, seen))) return true;
      }
    }
    if (type.isClassOrInterface()) {
      if (checker.getBaseTypes(type).some((b) => isPromiseType(b, seen))) return true;
    }
    return false;
  };

  const isBooleanType = (type: Type, seen = new Set<number>()): boolean => {
    if (seen.has(type.id)) return false;
    seen.add(type.id);
    if ((type.flags & (TypeFlags.BooleanLike | TypeFlags.Never)) !== 0) return true;
    if (type.isTypeParameter()) {
      const base = checker.getBaseConstraintOfType(type);
      return base ? isBooleanType(base, seen) : false;
    }
    if (type.isUnionType()) {
      const members = type.getTypes() ?? [];
      return members.length > 0 && members.every((m) => isBooleanType(m, seen));
    }
    if (type.isIntersectionType()) {
      const members = type.getTypes() ?? [];
      return members.some((m) => isBooleanType(m, seen));
    }
    return false;
  };

  const matchesPrimitiveMask = (type: Type, mask: number, seen = new Set<number>()): boolean => {
    if (seen.has(type.id)) return false;
    seen.add(type.id);
    if (isErrorType(type) || (type.flags & TypeFlags.Any) !== 0) return false;
    if ((type.flags & mask) !== 0) return true;
    if (type.isTypeParameter()) {
      const base = checker.getBaseConstraintOfType(type);
      return base ? matchesPrimitiveMask(base, mask, seen) : false;
    }
    if (type.isUnionType()) {
      const members = type.getTypes() ?? [];
      return members.length > 0 && members.every((m) => matchesPrimitiveMask(m, mask, seen));
    }
    return false;
  };

  const isSafeStrictEqualityPair = (left: Type, right: Type): boolean =>
    SAME_PRIMITIVE_MASKS.some(
      (mask) => matchesPrimitiveMask(left, mask) && matchesPrimitiveMask(right, mask),
    );

  const isAmbientGlobalSymbol = (sym: TsSymbol | undefined, sf: SourceFile): boolean => {
    if (!sym) return true;
    if ((sym.flags & SymbolFlags.Alias) !== 0) return false;
    if (sym.declarations.length === 0) return true;
    for (const decl of sym.declarations) {
      if (decl.path !== sf.path) continue;
      if (TYPE_ONLY_DECL_KINDS.has(decl.kind)) continue;
      const resolved = decl.resolve();
      if (!resolved || (resolved.flags & NodeFlags.Ambient) !== 0) continue;
      if (resolved.kind === SyntaxKind.ModuleDeclaration) {
        if (sym.valueDeclaration && sym.valueDeclaration.path === sf.path) return false;
        continue;
      }
      return false;
    }
    return true;
  };

  const resolveAliased = (sym: TsSymbol): TsSymbol => {
    if ((sym.flags & SymbolFlags.Alias) === 0) return sym;
    const aliased = checker.getAliasedSymbol(sym);
    return checker.isUnknownSymbol(aliased) ? sym : aliased;
  };

  const isDeclaredOutsideFile = (sym: TsSymbol | undefined, sf: SourceFile): boolean => {
    if (!sym) return false;
    const target = resolveAliased(sym);
    if (target.declarations.length === 0) return false;
    return target.declarations.every((d) => d.path !== sf.path);
  };

  const isSymbolDeclaredOnlyInFile = (sym: TsSymbol | undefined, sf: SourceFile): boolean => {
    if (!sym) return false;
    const target = resolveAliased(sym);
    if (target.declarations.length === 0) return false;
    return target.declarations.every((d) => d.path === sf.path);
  };

  const getPropertyOfType = (type: Type, name: string): TsSymbol | undefined => {
    const nn = checker.getNonNullableType(type) ?? type;
    return checker.getPropertyOfType(nn, name);
  };

  const pushTupleElement = (
    arg: Type | undefined,
    flag: ElementFlags | undefined,
    out: Type[],
    seen: Set<number>,
  ): void => {
    if (!arg) return;
    if (flag !== undefined && (flag & ElementFlags.Variadic) !== 0) {
      collectIterableElementTypes(arg, 0, true, out, seen);
    } else {
      out.push(arg);
    }
  };

  const collectIterableElementTypes = (
    type: Type,
    index: number,
    isRest: boolean,
    out: Type[],
    seen = new Set<number>(),
  ): void => {
    const nn = checker.getNonNullableType(type) ?? type;
    if (seen.has(nn.id)) return;
    seen.add(nn.id);
    if (
      nn.isTypeParameter() ||
      nn.isIndexedAccessType() ||
      nn.isConditionalType() ||
      nn.isSubstitutionType()
    ) {
      const base = checker.getBaseConstraintOfType(nn);
      if (base) collectIterableElementTypes(base, index, isRest, out, seen);
      return;
    }
    if (nn.isUnionType() || nn.isIntersectionType()) {
      for (const m of nn.getTypes() ?? []) {
        collectIterableElementTypes(m, index, isRest, out, seen);
      }
      return;
    }
    const tupleTarget = getTupleTarget(nn);
    if (tupleTarget && nn.isTypeReference()) {
      const args = safeGetTypeArguments(nn);
      const flags = tupleTarget.elementFlags;
      const firstVariadic = flags.findIndex(
        (f) => (f & (ElementFlags.Rest | ElementFlags.Variadic)) !== 0,
      );
      if (isRest) {
        const start = firstVariadic >= 0 && firstVariadic < index ? firstVariadic : index;
        for (let i = start; i < args.length; i++) {
          pushTupleElement(args[i], flags[i], out, seen);
        }
      } else if (firstVariadic >= 0 && index >= firstVariadic) {
        for (let i = firstVariadic; i < args.length; i++) {
          pushTupleElement(args[i], flags[i], out, seen);
        }
      } else {
        pushTupleElement(args[index], flags[index], out, seen);
      }
      return;
    }
    if (nn.isTypeReference() && (checker.isArrayType(nn) || checker.isArrayLikeType(nn))) {
      const arg = safeGetTypeArguments(nn)[0];
      if (arg) out.push(arg);
      return;
    }
    let foundNumberIdx = false;
    for (const idx of checker.getIndexInfosOfType(nn)) {
      if ((idx.keyType.flags & TypeFlags.Number) !== 0) {
        out.push(idx.valueType);
        foundNumberIdx = true;
      }
    }
    if (foundNumberIdx) return;
    for (const prop of checker.getPropertiesOfType(nn)) {
      if (prop.name !== "[Symbol.iterator]" && !String(prop.escapedName).startsWith("__@iterator")) {
        continue;
      }
      const iterFnType = safeGetTypeOfSymbol(prop);
      if (!iterFnType) continue;
      for (const sig of checker.getSignaturesOfType(iterFnType, SignatureKind.Call)) {
        const iterType = checker.getReturnTypeOfSignature(sig);
        if (!iterType) continue;
        const nextSym = checker.getPropertyOfType(iterType, "next");
        const nextType = nextSym ? safeGetTypeOfSymbol(nextSym) : undefined;
        if (!nextType) continue;
        for (const nextSig of checker.getSignaturesOfType(nextType, SignatureKind.Call)) {
          const resType = checker.getReturnTypeOfSignature(nextSig);
          if (!resType) continue;
          const members = resType.isUnionType() ? (resType.getTypes() ?? []) : [resType];
          for (const member of members) {
            const doneSym = checker.getPropertyOfType(member, "done");
            const doneType = doneSym ? safeGetTypeOfSymbol(doneSym) : undefined;
            if (doneType && doneType.isBooleanLiteralType() && doneType.value === true) continue;
            const valSym = checker.getPropertyOfType(member, "value");
            const valType = valSym ? safeGetTypeOfSymbol(valSym) : undefined;
            if (valType) out.push(valType);
          }
        }
      }
    }
  };

  const getIterableElementTypes = (type: Type, index: number, isRest = false): readonly Type[] => {
    const out: Type[] = [];
    collectIterableElementTypes(type, index, isRest, out);
    return out;
  };

  const getArrayElementType = (type: Type, index: number): Type | undefined =>
    getIterableElementTypes(type, index, false)[0];

  const hasIterableAnyOutsideIndices = (
    type: Type,
    startIndex: number,
    excludedRelIndices: ReadonlySet<number>,
    seen = new Set<number>(),
  ): boolean => {
    const nn = checker.getNonNullableType(type) ?? type;
    if (seen.has(nn.id)) return false;
    seen.add(nn.id);
    if (isAnyType(nn)) return true;
    if (
      nn.isTypeParameter() ||
      nn.isIndexedAccessType() ||
      nn.isConditionalType() ||
      nn.isSubstitutionType()
    ) {
      const base = checker.getBaseConstraintOfType(nn);
      return base ? hasIterableAnyOutsideIndices(base, startIndex, excludedRelIndices, seen) : false;
    }
    if (nn.isUnionType() || nn.isIntersectionType()) {
      return (nn.getTypes() ?? []).some((m) =>
        hasIterableAnyOutsideIndices(m, startIndex, excludedRelIndices, seen),
      );
    }
    const tupleTarget = getTupleTarget(nn);
    if (tupleTarget && nn.isTypeReference()) {
      const args = safeGetTypeArguments(nn);
      const flags = tupleTarget.elementFlags;
      const firstVariadic = flags.findIndex(
        (f) => (f & (ElementFlags.Rest | ElementFlags.Variadic)) !== 0,
      );
      const fixedEnd = firstVariadic >= 0 ? firstVariadic : args.length;
      for (let i = startIndex; i < fixedEnd; i++) {
        if (excludedRelIndices.has(i - startIndex)) continue;
        const arg = args[i];
        if (arg && containsAnyValue(arg)) return true;
      }
      if (firstVariadic >= 0) {
        const restElems: Type[] = [];
        for (let i = firstVariadic; i < args.length; i++) {
          pushTupleElement(args[i], flags[i], restElems, new Set<number>());
        }
        if (restElems.some((t) => containsAnyValue(t))) return true;
      }
      return false;
    }
    return getIterableElementTypes(nn, startIndex, true).some((t) => containsAnyValue(t));
  };

  const parseCanonicalNumericKey = (name: string): number | undefined => {
    if (name.length === 0) return undefined;
    const n = Number(name);
    return Number.isFinite(n) && String(n) === name ? n : undefined;
  };

  const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const templatePlaceholderPattern = (type: Type, depth = 0): string => {
    if (depth > 4) return ".*";
    if (type.isStringLiteralType()) return escapeRegex(type.value);
    if (type.isNumberLiteralType()) return escapeRegex(String(type.value));
    if (type.isBooleanLiteralType()) return type.value ? "true" : "false";
    if (type.isUnionType()) {
      const parts = (type.getTypes() ?? []).map((m) => templatePlaceholderPattern(m, depth + 1));
      return parts.length > 0 ? `(?:${parts.join("|")})` : ".*";
    }
    if ((type.flags & TypeFlags.Number) !== 0) return "-?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?";
    if ((type.flags & TypeFlags.BigInt) !== 0) return "-?\\d+";
    if ((type.flags & TypeFlags.Boolean) !== 0) return "(?:true|false)";
    if (type.isTemplateLiteralType()) return templateLiteralRegexSource(type, depth + 1);
    return ".*";
  };

  const templateLiteralRegexSource = (tpl: TemplateLiteralType, depth = 0): string => {
    const texts = tpl.texts;
    const types = tpl.getTypes() ?? [];
    let src = escapeRegex(texts[0] ?? "");
    for (let i = 0; i < types.length; i++) {
      src += templatePlaceholderPattern(types[i]!, depth);
      src += escapeRegex(texts[i + 1] ?? "");
    }
    return src;
  };

  const matchesTemplateLiteralType = (name: string, tpl: TemplateLiteralType): boolean =>
    new RegExp(`^${templateLiteralRegexSource(tpl)}$`, "s").test(name);

  const isObjectLiteralPropInFile = (sym: TsSymbol, sf: SourceFile): boolean =>
    sym.declarations.some(
      (d) =>
        d.path === sf.path &&
        (d.kind === SyntaxKind.PropertyAssignment ||
          d.kind === SyntaxKind.ShorthandPropertyAssignment),
    );

  const isNonDefaultLibExternalSymbol = (sym: TsSymbol | undefined, sf: SourceFile): boolean =>
    sym !== undefined && isDeclaredOutsideFile(sym, sf) && !isPureDefaultLibrarySymbol(sym);

  const referencesExternalNonDefaultLibType = (
    type: Type,
    sf: SourceFile,
    seen = new Set<number>(),
  ): boolean => {
    const nn = checker.getNonNullableType(type) ?? type;
    if (seen.has(nn.id)) return false;
    seen.add(nn.id);
    if (
      isNonDefaultLibExternalSymbol(nn.getSymbol(), sf) ||
      isNonDefaultLibExternalSymbol(nn.getAliasSymbol(), sf)
    ) {
      return true;
    }
    if (nn.isUnionType() || nn.isIntersectionType()) {
      return (nn.getTypes() ?? []).some((m) => referencesExternalNonDefaultLibType(m, sf, seen));
    }
    if (nn.isTypeReference()) {
      if (isNonDefaultLibExternalSymbol(nn.getTarget().getSymbol(), sf)) return true;
      return safeGetTypeArguments(nn).some(
        (a) => a !== undefined && referencesExternalNonDefaultLibType(a, sf, seen),
      );
    }
    return false;
  };

  const isExternalPropertyValue = (propSym: TsSymbol, pt: Type, sf: SourceFile): boolean => {
    if (!isSymbolDeclaredOnlyInFile(propSym, sf)) return true;
    if (isObjectLiteralPropInFile(propSym, sf)) return false;
    return referencesExternalNonDefaultLibType(pt, sf);
  };

  const getStaticPropertyKey = (keyType: Type): string | undefined => {
    const nn = checker.getNonNullableType(keyType) ?? keyType;
    if (nn.isTypeParameter()) {
      const base = checker.getBaseConstraintOfType(nn);
      return base ? getStaticPropertyKey(base) : undefined;
    }
    if (nn.isStringLiteralType()) return nn.value;
    if (nn.isNumberLiteralType()) return String(nn.value);
    if ((nn.flags & TypeFlags.UniqueESSymbol) !== 0) {
      const sym = nn.getSymbol();
      return sym ? `__@${sym.name}@${sym.id}` : undefined;
    }
    return undefined;
  };

  const matchUniqueSymbolProperty = (nn: Type, keySym: TsSymbol): TsSymbol | undefined => {
    const exactName = `__@${keySym.name}@${keySym.id}`;
    const shortName = `__@${keySym.name}`;
    const bracketName = `[Symbol.${keySym.name}]`;
    for (const prop of checker.getPropertiesOfType(nn)) {
      if (prop.name === exactName || prop.name === shortName || prop.name === bracketName) {
        return prop;
      }
    }
    return undefined;
  };

  const getExternalPropertyTypes = (
    type: Type,
    name: string,
    sf: SourceFile,
    out: Type[] = [],
    seen = new Set<number>(),
  ): readonly Type[] => {
    const nn = checker.getNonNullableType(type) ?? type;
    if (seen.has(nn.id)) return out;
    seen.add(nn.id);
    if (
      nn.isTypeParameter() ||
      nn.isIndexedAccessType() ||
      nn.isConditionalType() ||
      nn.isSubstitutionType()
    ) {
      const base = checker.getBaseConstraintOfType(nn);
      return base ? getExternalPropertyTypes(base, name, sf, out, seen) : out;
    }
    if (nn.isUnionType()) {
      for (const m of nn.getTypes() ?? []) {
        getExternalPropertyTypes(m, name, sf, out, seen);
      }
      return out;
    }
    const propSym = checker.getPropertyOfType(nn, name);
    if (propSym) {
      const pt = safeGetTypeOfSymbol(propSym);
      if (pt && isExternalPropertyValue(propSym, pt, sf)) {
        out.push(pt);
      }
      return out;
    }
    if (nn.isIntersectionType()) {
      for (const m of nn.getTypes() ?? []) {
        getExternalPropertyTypes(m, name, sf, out, seen);
      }
      return out;
    }
    const numVal = parseCanonicalNumericKey(name);
    if (numVal !== undefined) {
      if (Number.isInteger(numVal) && numVal >= 0) {
        const tupleTarget = getTupleTarget(nn);
        if (tupleTarget && nn.isTypeReference()) {
          collectIterableElementTypes(nn, numVal, false, out);
        } else if (
          nn.isTypeReference() &&
          (checker.isArrayType(nn) || checker.isArrayLikeType(nn))
        ) {
          const arg = safeGetTypeArguments(nn)[0];
          if (arg) out.push(arg);
        }
      }
      for (const idx of checker.getIndexInfosOfType(nn)) {
        if (idx.declaration?.path === sf.path && !referencesExternalNonDefaultLibType(idx.valueType, sf)) {
          continue;
        }
        if ((idx.keyType.flags & (TypeFlags.Number | TypeFlags.String)) !== 0) {
          out.push(idx.valueType);
        }
      }
      return out;
    }
    for (const idx of checker.getIndexInfosOfType(nn)) {
      if (idx.declaration?.path === sf.path && !referencesExternalNonDefaultLibType(idx.valueType, sf)) {
        continue;
      }
      if (
        (idx.keyType.flags & TypeFlags.String) !== 0 ||
        (idx.keyType.isTemplateLiteralType() && matchesTemplateLiteralType(name, idx.keyType))
      ) {
        out.push(idx.valueType);
      }
    }
    return out;
  };

  const getExternalComputedPropertyTypes = (
    type: Type,
    keyType: Type,
    sf: SourceFile,
    out: Type[] = [],
    seen = new Set<number>(),
  ): readonly Type[] => {
    const nn = checker.getNonNullableType(type) ?? type;
    const keyNn = checker.getNonNullableType(keyType) ?? keyType;
    if (keyNn.isTypeParameter()) {
      const base = checker.getBaseConstraintOfType(keyNn);
      return base ? getExternalComputedPropertyTypes(nn, base, sf, out, seen) : out;
    }
    if (keyNn.isUnionType()) {
      for (const km of keyNn.getTypes() ?? []) {
        getExternalComputedPropertyTypes(nn, km, sf, out, new Set(seen));
      }
      return out;
    }
    if (keyNn.isStringLiteralType()) {
      return getExternalPropertyTypes(nn, keyNn.value, sf, out, seen);
    }
    if (keyNn.isNumberLiteralType()) {
      return getExternalPropertyTypes(nn, String(keyNn.value), sf, out, seen);
    }
    if (seen.has(nn.id)) return out;
    seen.add(nn.id);
    if (
      nn.isTypeParameter() ||
      nn.isIndexedAccessType() ||
      nn.isConditionalType() ||
      nn.isSubstitutionType()
    ) {
      const base = checker.getBaseConstraintOfType(nn);
      return base ? getExternalComputedPropertyTypes(base, keyNn, sf, out, seen) : out;
    }
    if (nn.isUnionType() || nn.isIntersectionType()) {
      for (const m of nn.getTypes() ?? []) {
        getExternalComputedPropertyTypes(m, keyNn, sf, out, seen);
      }
      return out;
    }
    if ((keyNn.flags & TypeFlags.UniqueESSymbol) !== 0) {
      const keySym = keyNn.getSymbol();
      if (keySym) {
        const propSym = matchUniqueSymbolProperty(nn, keySym);
        if (propSym) {
          const pt = safeGetTypeOfSymbol(propSym);
          if (pt && isExternalPropertyValue(propSym, pt, sf)) {
            out.push(pt);
          }
          return out;
        }
      }
    }
    const isNumKey = (keyNn.flags & TypeFlags.NumberLike) !== 0;
    if (isNumKey && getTupleTarget(nn) && nn.isTypeReference()) {
      collectIterableElementTypes(nn, 0, true, out);
    }
    for (const idx of checker.getIndexInfosOfType(nn)) {
      if (idx.declaration?.path === sf.path && !referencesExternalNonDefaultLibType(idx.valueType, sf)) {
        continue;
      }
      if (
        checker.isTypeAssignableTo(keyNn, idx.keyType) ||
        (isNumKey && (idx.keyType.flags & TypeFlags.String) !== 0)
      ) {
        out.push(idx.valueType);
      }
    }
    return out;
  };

  const hasExternalAnyOutsideKeys = (
    type: Type,
    excludedKeys: ReadonlySet<string>,
    sf: SourceFile,
    seen = new Set<number>(),
  ): boolean => {
    const nn = checker.getNonNullableType(type) ?? type;
    if (seen.has(nn.id)) return false;
    seen.add(nn.id);
    if (
      nn.isTypeParameter() ||
      nn.isIndexedAccessType() ||
      nn.isConditionalType() ||
      nn.isSubstitutionType()
    ) {
      const base = checker.getBaseConstraintOfType(nn);
      return base ? hasExternalAnyOutsideKeys(base, excludedKeys, sf, seen) : false;
    }
    if (!containsAnyValue(nn)) return false;
    if (isAnyType(nn)) return true;
    if (nn.isUnionType() || nn.isIntersectionType()) {
      return (nn.getTypes() ?? []).some((m) =>
        hasExternalAnyOutsideKeys(m, excludedKeys, sf, seen),
      );
    }
    if (getTupleTarget(nn) && nn.isTypeReference()) {
      const excludedIndices = new Set<number>();
      for (const k of excludedKeys) {
        const n = parseCanonicalNumericKey(k);
        if (n !== undefined && Number.isInteger(n) && n >= 0) excludedIndices.add(n);
      }
      return hasIterableAnyOutsideIndices(nn, 0, excludedIndices);
    }
    const ownerSym = nn.isTypeReference()
      ? (nn.getTarget().getSymbol() ?? nn.getSymbol())
      : nn.getSymbol();
    for (const prop of checker.getPropertiesOfType(nn)) {
      if (excludedKeys.has(prop.name)) continue;
      const parent = prop.getParent();
      if (parent && parent !== ownerSym && isPureDefaultLibrarySymbol(parent)) continue;
      const pt = safeGetTypeOfSymbol(prop);
      if (!pt || !isExternalPropertyValue(prop, pt, sf)) continue;
      if (containsAnyValue(pt)) return true;
    }
    for (const idx of checker.getIndexInfosOfType(nn)) {
      if (idx.declaration?.path === sf.path && !referencesExternalNonDefaultLibType(idx.valueType, sf)) {
        continue;
      }
      if (containsAnyValue(idx.valueType)) return true;
    }
    return false;
  };

  const getBannedAmbientMemberTypeOwner = (
    type: Type,
    memberName: string,
    seen = new Set<number>(),
  ): "Math" | "JSON" | undefined => {
    if (seen.has(type.id)) return undefined;
    seen.add(type.id);
    const expectedOwner: "Math" | "JSON" | undefined =
      memberName === "random" ? "Math" : memberName === "parse" ? "JSON" : undefined;
    if (!expectedOwner) return undefined;
    if (type.isUnionType() || type.isIntersectionType()) {
      for (const m of type.getTypes() ?? []) {
        const hit = getBannedAmbientMemberTypeOwner(m, memberName, seen);
        if (hit) return hit;
      }
      return undefined;
    }
    if (
      type.isTypeParameter() ||
      type.isIndexedAccessType() ||
      type.isConditionalType() ||
      type.isSubstitutionType()
    ) {
      const base = checker.getBaseConstraintOfType(type);
      return base ? getBannedAmbientMemberTypeOwner(base, memberName, seen) : undefined;
    }
    const sym = type.getSymbol();
    if (sym && sym.name === expectedOwner && hasDefaultLibraryDeclaration(sym)) {
      return expectedOwner;
    }
    if ((type.flags & TypeFlags.Object) !== 0) {
      const prop = checker.getPropertyOfType(type, memberName);
      if (prop && hasDefaultLibraryDeclaration(prop) && prop.getParent()?.name === expectedOwner) {
        return expectedOwner;
      }
    }
    return undefined;
  };

  const getStringLiteralValues = (type: Type, out: string[] = [], seen = new Set<number>()): readonly string[] => {
    if (seen.has(type.id)) return out;
    seen.add(type.id);
    if (type.isStringLiteralType()) {
      out.push(type.value);
      return out;
    }
    if (type.isUnionType()) {
      for (const m of type.getTypes() ?? []) {
        getStringLiteralValues(m, out, seen);
      }
      return out;
    }
    if (type.isTypeParameter()) {
      const base = checker.getBaseConstraintOfType(type);
      if (base) getStringLiteralValues(base, out, seen);
    }
    return out;
  };

  const isModuleNamespaceType = (type: Type): boolean => {
    const sym = type.getSymbol();
    return (
      sym !== undefined &&
      (sym.flags & (SymbolFlags.ValueModule | SymbolFlags.NamespaceModule)) !== 0 &&
      checker.getPropertyOfType(type, "__triadCapability") === undefined
    );
  };

  const getTriadCoreSymbolKind = (node: Node): TriadCorePrimitive | undefined => {
    const sym =
      node.kind === SyntaxKind.ShorthandPropertyAssignment
        ? checker.getShorthandAssignmentValueSymbol(node)
        : checker.getSymbolAtLocation(
            node.kind === SyntaxKind.PropertyAccessExpression
              ? (node as ast.PropertyAccessExpression).name
              : node,
          );
    if (!sym) return undefined;
    const resolved = resolveAliased(sym);
    if (!CORE_PRIMITIVES.has(resolved.name)) return undefined;
    if (!resolved.declarations.some((d) => isTriadCorePath(d.path))) return undefined;
    return resolved.name as TriadCorePrimitive;
  };

  const getTriadCoreMemberKind = (
    type: Type,
    memberName: string,
    seen = new Set<number>(),
  ): TriadCorePrimitive | undefined => {
    const nn = checker.getNonNullableType(type) ?? type;
    if (seen.has(nn.id)) return undefined;
    seen.add(nn.id);
    if (
      nn.isTypeParameter() ||
      nn.isIndexedAccessType() ||
      nn.isConditionalType() ||
      nn.isSubstitutionType()
    ) {
      const base = checker.getBaseConstraintOfType(nn);
      return base ? getTriadCoreMemberKind(base, memberName, seen) : undefined;
    }
    if (nn.isUnionType() || nn.isIntersectionType()) {
      for (const m of nn.getTypes() ?? []) {
        const hit = getTriadCoreMemberKind(m, memberName, seen);
        if (hit) return hit;
      }
      return undefined;
    }
    const prop = checker.getPropertyOfType(nn, memberName);
    if (!prop) return undefined;
    const resolved = resolveAliased(prop);
    if (!CORE_PRIMITIVES.has(resolved.name)) return undefined;
    if (!resolved.declarations.some((d) => isTriadCorePath(d.path))) return undefined;
    return resolved.name as TriadCorePrimitive;
  };

  const isTriadCoreNamespace = (node: Node): boolean => {
    const sym = checker.getSymbolAtLocation(node);
    if (!sym) return false;
    const resolved = resolveAliased(sym);
    if ((resolved.flags & (SymbolFlags.ValueModule | SymbolFlags.NamespaceModule)) === 0) {
      return false;
    }
    return resolved.declarations.some((d) => isTriadCorePath(d.path));
  };

  const isTriadTestType = (type: Type, seen = new Set<number>()): boolean => {
    const nn = checker.getNonNullableType(type) ?? type;
    if (seen.has(nn.id)) return false;
    seen.add(nn.id);
    if (nn.isTypeParameter()) {
      const base = checker.getBaseConstraintOfType(nn);
      return base ? isTriadTestType(base, seen) : false;
    }
    if (nn.isUnionType()) {
      const members = nn.getTypes() ?? [];
      return members.length > 0 && members.every((m) => isTriadTestType(m, seen));
    }
    if (nn.isIntersectionType()) {
      return (nn.getTypes() ?? []).some((m) => isTriadTestType(m, seen));
    }
    const sym = nn.getSymbol();
    if (sym?.name === "Test" && sym.declarations.some((d) => isTriadCorePath(d.path))) {
      return true;
    }
    if (nn.isClassOrInterface()) {
      return checker.getBaseTypes(nn).some((b) => isTriadTestType(b, seen));
    }
    if (nn.isTypeReference()) {
      const target = nn.getTarget();
      if (target.isClassOrInterface()) {
        return checker.getBaseTypes(target).some((b) => isTriadTestType(b, seen));
      }
    }
    return false;
  };

  const isMutatingContractCall = (
    recvType: Type,
    methodName: string,
    seen = new Set<number>(),
  ): boolean => {
    const nn = checker.getNonNullableType(recvType) ?? recvType;
    if (seen.has(nn.id)) return false;
    seen.add(nn.id);
    if (
      nn.isTypeParameter() ||
      nn.isIndexedAccessType() ||
      nn.isConditionalType() ||
      nn.isSubstitutionType()
    ) {
      const base = checker.getBaseConstraintOfType(nn);
      return base ? isMutatingContractCall(base, methodName, seen) : false;
    }
    if (nn.isUnionType() || nn.isIntersectionType()) {
      return (nn.getTypes() ?? []).some((m) => isMutatingContractCall(m, methodName, seen));
    }
    if (
      ARRAY_MUTATORS.has(methodName) &&
      ((nn.isTypeReference() && checker.isArrayType(nn)) || getTupleTarget(nn) !== undefined)
    ) {
      return true;
    }
    const sym = nn.isTypeReference()
      ? (nn.getTarget().getSymbol() ?? nn.getSymbol())
      : nn.getSymbol();
    if (sym) {
      if (hasDefaultLibraryDeclaration(sym)) {
        if ((sym.name === "Map" || sym.name === "WeakMap") && MAP_MUTATORS.has(methodName)) {
          return true;
        }
        if ((sym.name === "Set" || sym.name === "WeakSet") && SET_MUTATORS.has(methodName)) {
          return true;
        }
        if (TYPED_ARRAY_NAMES.has(sym.name) && TYPED_ARRAY_MUTATORS.has(methodName)) {
          return true;
        }
        if (sym.name === "ObjectConstructor" && OBJECT_MUTATORS.has(methodName)) {
          return true;
        }
        if (sym.name === "Reflect" && REFLECT_MUTATORS.has(methodName)) {
          return true;
        }
        if (sym.name === "DataView" && DATAVIEW_MUTATORS.has(methodName)) {
          return true;
        }
        if (sym.name === "Atomics" && ATOMICS_MUTATORS.has(methodName)) {
          return true;
        }
        if (sym.name === "URLSearchParams" && URL_SEARCH_PARAMS_MUTATORS.has(methodName)) {
          return true;
        }
        if (sym.name === "ArrayBuffer" && ARRAY_BUFFER_MUTATORS.has(methodName)) {
          return true;
        }
        if (sym.name === "SharedArrayBuffer" && SHARED_ARRAY_BUFFER_MUTATORS.has(methodName)) {
          return true;
        }
      }
      if (sym.declarations.some((d) => isTriadCorePath(d.path))) {
        const coreMut = CORE_CONTAINER_MUTATORS.get(sym.name);
        if (coreMut?.has(methodName)) return true;
      }
    }
    if (nn.isClassOrInterface()) {
      if (checker.getBaseTypes(nn).some((b) => isMutatingContractCall(b, methodName, seen))) {
        return true;
      }
    }
    if (nn.isTypeReference()) {
      const target = nn.getTarget();
      if (
        target.isClassOrInterface() &&
        checker.getBaseTypes(target).some((b) => isMutatingContractCall(b, methodName, seen))
      ) {
        return true;
      }
    }
    return false;
  };

  const collectAwaitedTypes = (type: Type, out: Type[], seen = new Set<number>()): void => {
    if (seen.has(type.id)) {
      out.push(type);
      return;
    }
    seen.add(type.id);
    if (type.isUnionType()) {
      for (const m of type.getTypes() ?? []) {
        collectAwaitedTypes(m, out, seen);
      }
      return;
    }
    if (type.isTypeReference()) {
      const target = type.getTarget();
      if (isBuiltinPromiseSymbol(target.getSymbol()) || isBuiltinPromiseSymbol(type.getSymbol())) {
        const arg = safeGetTypeArguments(type)[0];
        if (arg) {
          collectAwaitedTypes(arg, out, seen);
          return;
        }
      }
    }
    out.push(type);
  };

  const unwrapAwaitedTypes = (type: Type): readonly Type[] => {
    const out: Type[] = [];
    collectAwaitedTypes(type, out);
    return out;
  };

  const collectAsyncIterableElementTypes = (
    type: Type,
    out: Type[],
    seen = new Set<number>(),
  ): void => {
    const nn = checker.getNonNullableType(type) ?? type;
    if (seen.has(nn.id)) return;
    seen.add(nn.id);
    if (
      nn.isTypeParameter() ||
      nn.isIndexedAccessType() ||
      nn.isConditionalType() ||
      nn.isSubstitutionType()
    ) {
      const base = checker.getBaseConstraintOfType(nn);
      if (base) collectAsyncIterableElementTypes(base, out, seen);
      return;
    }
    if (nn.isUnionType() || nn.isIntersectionType()) {
      for (const m of nn.getTypes() ?? []) {
        collectAsyncIterableElementTypes(m, out, seen);
      }
      return;
    }
    if (nn.isTypeReference()) {
      const sym = nn.getTarget().getSymbol() ?? nn.getSymbol();
      if (sym && isPureDefaultLibrarySymbol(sym) && ASYNC_ITERABLE_LIB_NAMES.has(sym.name)) {
        const arg = safeGetTypeArguments(nn)[0];
        if (arg) {
          collectAwaitedTypes(arg, out);
          return;
        }
      }
    }
    let foundAsync = false;
    for (const prop of checker.getPropertiesOfType(nn)) {
      if (
        prop.name !== "[Symbol.asyncIterator]" &&
        !String(prop.escapedName).startsWith("__@asyncIterator")
      ) {
        continue;
      }
      const iterFnType = safeGetTypeOfSymbol(prop);
      if (!iterFnType) continue;
      for (const sig of checker.getSignaturesOfType(iterFnType, SignatureKind.Call)) {
        const iterType = checker.getReturnTypeOfSignature(sig);
        if (!iterType) continue;
        const nextSym = checker.getPropertyOfType(iterType, "next");
        const nextType = nextSym ? safeGetTypeOfSymbol(nextSym) : undefined;
        if (!nextType) continue;
        for (const nextSig of checker.getSignaturesOfType(nextType, SignatureKind.Call)) {
          const resType = checker.getReturnTypeOfSignature(nextSig);
          if (!resType) continue;
          for (const awaited of unwrapAwaitedTypes(resType)) {
            const members = awaited.isUnionType() ? (awaited.getTypes() ?? []) : [awaited];
            for (const member of members) {
              const doneSym = checker.getPropertyOfType(member, "done");
              const doneType = doneSym ? safeGetTypeOfSymbol(doneSym) : undefined;
              if (doneType && doneType.isBooleanLiteralType() && doneType.value === true) continue;
              const valSym = checker.getPropertyOfType(member, "value");
              const valType = valSym ? safeGetTypeOfSymbol(valSym) : undefined;
              if (valType) {
                collectAwaitedTypes(valType, out);
                foundAsync = true;
              }
            }
          }
        }
      }
    }
    if (!foundAsync) {
      for (const syncElem of getIterableElementTypes(nn, 0, true)) {
        collectAwaitedTypes(syncElem, out);
      }
    }
  };

  const getAsyncIterableElementTypes = (type: Type): readonly Type[] => {
    const out: Type[] = [];
    collectAsyncIterableElementTypes(type, out);
    return out;
  };

  const checkEnsuresPredicateType = (
    fnDecl: Node,
    predExpr: Node,
    isAsync: boolean,
    explicitTypeArg?: ast.TypeNode,
  ): { readonly expected: string; readonly actual: string } | undefined => {
    const fnSig = checker.getSignatureFromDeclaration(fnDecl);
    if (!fnSig) return undefined;
    const rawRet = checker.getReturnTypeOfSignature(fnSig);
    if (!rawRet || isErrorType(rawRet) || isAnyType(rawRet)) return undefined;
    const effectiveRets: Type[] = [];
    if (isAsync) {
      collectAwaitedTypes(rawRet, effectiveRets);
    } else {
      effectiveRets.push(rawRet);
    }
    if (effectiveRets.some((rt) => isErrorType(rt) || isAnyType(rt))) return undefined;

    const formatExpected = (): string =>
      effectiveRets.length === 1
        ? checker.typeToString(effectiveRets[0]!)
        : effectiveRets.map((rt) => checker.typeToString(rt)).join(" | ");

    // If caller supplied an explicit `ensures<ExplicitR>(pred)` type argument, verify it accepts the return type.
    if (explicitTypeArg) {
      const explicitType = checker.getTypeFromTypeNode(explicitTypeArg);
      if (
        explicitType &&
        !isErrorType(explicitType) &&
        !isAnyType(explicitType) &&
        !effectiveRets.every((rt) => checker.isTypeAssignableTo(rt, explicitType))
      ) {
        return { expected: formatExpected(), actual: `(${checker.typeToString(explicitType)}) => boolean` };
      }
    }

    const predType = checker.getTypeAtLocation(predExpr);
    if (!predType || isErrorType(predType) || isAnyType(predType)) return undefined;
    const callSigs = checker.getSignaturesOfType(predType, SignatureKind.Call);
    if (callSigs.length === 0) return undefined;

    const canAcceptReturnType = (
      rt: Type,
      paramType: Type,
      sigTpIds: ReadonlySet<number>,
      seen = new Set<string>(),
    ): boolean => {
      const key = `${rt.id}:${paramType.id}`;
      if (seen.has(key)) return true;
      seen.add(key);
      if (isErrorType(paramType) || isAnyType(paramType)) return true;
      if (checker.isTypeAssignableTo(rt, paramType)) return true;
      if (paramType.isTypeParameter() && sigTpIds.has(paramType.id)) {
        const constraint = checker.getBaseConstraintOfType(paramType);
        return !constraint || checker.isTypeAssignableTo(rt, constraint);
      }
      if (paramType.isUnionType()) {
        return (paramType.getTypes() ?? []).some((m) => canAcceptReturnType(rt, m, sigTpIds, seen));
      }
      if (paramType.isTypeReference()) {
        const pArgs = safeGetTypeArguments(paramType);
        if (checker.isArrayType(paramType) || checker.isArrayLikeType(paramType)) {
          const pElem = pArgs[0];
          const rtElems =
            (rt.isTypeReference() && (checker.isArrayType(rt) || checker.isArrayLikeType(rt))) ||
            getTupleTarget(rt) !== undefined
              ? getIterableElementTypes(rt, 0, true)
              : [];
          if (pElem && rtElems.length > 0) {
            return rtElems.every((e) => canAcceptReturnType(e, pElem, sigTpIds, seen));
          }
        }
        if (rt.isTypeReference() && rt.getTarget().id === paramType.getTarget().id) {
          const rArgs = safeGetTypeArguments(rt);
          if (rArgs.length === pArgs.length && pArgs.length > 0) {
            return pArgs.every((pa, idx) => {
              const ra = rArgs[idx];
              return ra !== undefined && pa !== undefined && canAcceptReturnType(ra, pa, sigTpIds, seen);
            });
          }
        }
      }
      return false;
    };

    for (const sig of callSigs) {
      const sigTpIds = new Set<number>((sig.getTypeParameters() ?? []).map((tp) => tp.id));
      if (sig.parameters.length === 0) {
        if (!sig.hasRestParameter) return undefined;
        const rest = checker.getRestTypeOfSignature(sig);
        if (!rest) return undefined;
        const elem = getArrayElementType(rest, 0);
        if (elem && effectiveRets.every((rt) => canAcceptReturnType(rt, elem, sigTpIds))) {
          return undefined;
        }
        continue;
      }
      const p0 = checker.getParameterType(sig, 0);
      if (p0 && effectiveRets.every((rt) => canAcceptReturnType(rt, p0, sigTpIds))) {
        return undefined;
      }
    }

    return { expected: formatExpected(), actual: checker.typeToString(predType) };
  };

  const safeGetTypeAtLocation = (node: Node): Type | undefined => {
    try {
      return checker.getTypeAtLocation(node);
    } catch (err) {
      if (isTsgoEmptyTuplePanic(err)) return undefined;
      throw err;
    }
  };

  const safeGetTypeFromTypeNode = (node: ast.TypeNode): Type | undefined => {
    try {
      return checker.getTypeFromTypeNode(node);
    } catch (err) {
      if (isTsgoEmptyTuplePanic(err)) return undefined;
      throw err;
    }
  };

  const safeIsAssignableTo = (source: Type, target: Type): boolean => {
    try {
      return checker.isTypeAssignableTo(source, target);
    } catch (err) {
      if (isTsgoEmptyTuplePanic(err)) return false;
      throw err;
    }
  };

  const isCoreContainerSymbol = (sym: TsSymbol | undefined): boolean =>
    sym !== undefined &&
    CORE_CONTAINER_NAMES.has(sym.name) &&
    sym.declarations.some((d) => isTriadCorePath(d.path));

  const isMutableArrayType = (type: Type): type is TypeReference => {
    if (!type.isTypeReference() || getTupleTarget(type) !== undefined) return false;
    if (!checker.isArrayType(type)) return false;
    const sym = type.getTarget().getSymbol() ?? type.getSymbol();
    return sym?.name === "Array" && hasDefaultLibraryDeclaration(sym);
  };

  const isReadonlyArrayType = (type: Type): type is TypeReference => {
    if (!type.isTypeReference() || getTupleTarget(type) !== undefined) return false;
    if (!checker.isArrayType(type)) return false;
    const sym = type.getTarget().getSymbol() ?? type.getSymbol();
    return sym?.name === "ReadonlyArray" && hasDefaultLibraryDeclaration(sym);
  };

  const isMutableTupleType = (type: Type): boolean => {
    const tt = getTupleTarget(type);
    return tt !== undefined && !tt.readonly;
  };

  const isReadonlyTupleType = (type: Type): boolean => {
    const tt = getTupleTarget(type);
    return tt !== undefined && tt.readonly;
  };

  const getTupleLayout = (
    type: Type,
  ):
    | {
        readonly tt: TupleType;
        readonly args: readonly (Type | undefined)[];
        readonly flags: readonly ElementFlags[];
        readonly firstVar: number;
        readonly lastVar: number;
        readonly trailingCount: number;
      }
    | undefined => {
    const tt = getTupleTarget(type);
    if (!tt || !type.isTypeReference()) return undefined;
    const args = safeGetTypeArguments(type);
    const flags = tt.elementFlags ?? [];
    const firstVar = flags.findIndex(
      (f) => (f & (ElementFlags.Rest | ElementFlags.Variadic)) !== 0,
    );
    let lastVar = -1;
    for (let i = flags.length - 1; i >= 0; i--) {
      if (((flags[i] ?? 0) & (ElementFlags.Rest | ElementFlags.Variadic)) !== 0) {
        lastVar = i;
        break;
      }
    }
    const trailingCount = lastVar >= 0 ? flags.length - 1 - lastVar : 0;
    return { tt, args, flags, firstVar, lastVar, trailingCount };
  };

  const isVariadicOnlyMutableTuple = (type: Type): boolean => {
    const layout = getTupleLayout(type);
    return (
      layout !== undefined &&
      !layout.tt.readonly &&
      layout.flags.length === 1 &&
      ((layout.flags[0] ?? 0) & ElementFlags.Rest) !== 0
    );
  };

  const hasMutableTupleConstituent = (type: Type): boolean => {
    if (isMutableTupleType(type)) return !isVariadicOnlyMutableTuple(type);
    if (type.isIntersectionType()) {
      return (type.getTypes() ?? []).some(hasMutableTupleConstituent);
    }
    return false;
  };

  const extendsMutableArray = (type: Type, seen = new Set<number>()): boolean => {
    if (seen.has(type.id)) return false;
    seen.add(type.id);
    if (isMutableArrayType(type)) return true;
    if (type.isClassOrInterface()) {
      return checker.getBaseTypes(type).some((b) => extendsMutableArray(b, seen));
    }
    if (type.isTypeReference()) {
      const tgt = type.getTarget();
      if (tgt.isClassOrInterface()) {
        return checker.getBaseTypes(tgt).some((b) => extendsMutableArray(b, seen));
      }
    }
    return false;
  };

  const getMutableArrayElementType = (type: Type, seen = new Set<number>()): Type | undefined => {
    if (seen.has(type.id)) return undefined;
    seen.add(type.id);
    if (isMutableArrayType(type)) return safeGetTypeArguments(type)[0];
    if (type.isIntersectionType()) {
      for (const sm of type.getTypes() ?? []) {
        const e = getMutableArrayElementType(sm, seen);
        if (e) return e;
      }
      return undefined;
    }
    if (extendsMutableArray(type)) {
      if (type.isClassOrInterface()) {
        for (const b of checker.getBaseTypes(type)) {
          const e = getMutableArrayElementType(b, seen);
          if (e) return e;
        }
      }
      for (const idx of checker.getIndexInfosOfType(type)) {
        if ((idx.keyType.flags & TypeFlags.Number) !== 0) return idx.valueType;
      }
    }
    return undefined;
  };

  const getUninstantiatedMappedValueType = (type: Type): Type | undefined => {
    if (!type.isObjectType() || (type.objectFlags & ObjectFlags.Mapped) === 0) return undefined;
    if (checker.getPropertiesOfType(type).length > 0) return undefined;
    const aliasSym = type.getAliasSymbol();
    const aliasArgs = type.getAliasTypeArguments();
    if (aliasSym && isPureDefaultLibrarySymbol(aliasSym) && aliasSym.name === "Record" && aliasArgs[1]) {
      return aliasArgs[1];
    }
    for (const decl of type.getSymbol()?.declarations ?? []) {
      const resolved = decl.resolve();
      if (resolved?.kind === SyntaxKind.MappedType) {
        const valNode = (resolved as ast.MappedTypeNode).type;
        if (valNode) {
          const vt = safeGetTypeFromTypeNode(valNode);
          if (vt) return vt;
        }
      }
    }
    return undefined;
  };

  const mutableContainerCache = new Map<number, boolean>();

  const containsMutableArrayOrTuple = (root: Type): boolean => {
    const cached = mutableContainerCache.get(root.id);
    if (cached !== undefined) return cached;
    const seen = new Set<number>();
    const visit = (t: Type): boolean => {
      if ((t.flags & PRIMITIVE_OR_BOTTOM_FLAGS) !== 0 || isErrorType(t)) return false;
      if (seen.has(t.id)) return false;
      seen.add(t.id);
      if (isMutableArrayType(t) || isMutableTupleType(t)) return true;
      if (t.isUnionType() || t.isIntersectionType()) {
        return (t.getTypes() ?? []).some(visit);
      }
      if (
        t.isTypeParameter() ||
        t.isIndexedAccessType() ||
        t.isConditionalType() ||
        t.isSubstitutionType()
      ) {
        const base = checker.getBaseConstraintOfType(t);
        if (base && visit(base)) return true;
        if (t.isConditionalType()) {
          return visit(t.getTrueType()) || visit(t.getFalseType());
        }
        return false;
      }
      if ((t.flags & TypeFlags.Object) !== 0) {
        if (t.isTypeReference()) {
          if (safeGetTypeArguments(t).some((a) => a !== undefined && visit(a))) return true;
          const target = t.getTarget();
          const targetSym = target.getSymbol() ?? t.getSymbol();
          if (targetSym && isPureDefaultLibrarySymbol(targetSym)) return false;
          if (target.isClassOrInterface() && checker.getBaseTypes(target).some(visit)) return true;
        }
        if (t.isClassOrInterface()) {
          if (isPureDefaultLibrarySymbol(t.getSymbol())) return false;
          if (checker.getBaseTypes(t).some(visit)) return true;
        }
        if (t.isObjectType() && (t.objectFlags & ObjectFlags.Mapped) !== 0) {
          if (t.getAliasTypeArguments().some((a) => visit(a))) return true;
          const mappedVal = getUninstantiatedMappedValueType(t);
          if (mappedVal && visit(mappedVal)) return true;
        }
        const isNamedClassOrIface =
          t.isClassOrInterface() || (t.isTypeReference() && t.getTarget().isClassOrInterface());
        const ownerSym = t.isTypeReference()
          ? (t.getTarget().getSymbol() ?? t.getSymbol())
          : t.getSymbol();
        for (const prop of checker.getPropertiesOfType(t)) {
          if (isNamedClassOrIface) {
            const parent = prop.getParent();
            if (parent && parent !== ownerSym && isPureDefaultLibrarySymbol(parent)) continue;
          }
          const pt = safeGetTypeOfSymbol(prop);
          if (pt && visit(pt)) return true;
        }
        for (const idx of checker.getIndexInfosOfType(t)) {
          if (visit(idx.valueType)) return true;
        }
        for (const kind of [SignatureKind.Call, SignatureKind.Construct]) {
          for (const sig of checker.getSignaturesOfType(t, kind)) {
            const ret = checker.getReturnTypeOfSignature(sig);
            if (ret && visit(ret)) return true;
            const thisParam = sig.getThisParameter();
            if (thisParam) {
              const tt = safeGetTypeOfSymbol(thisParam);
              if (tt && visit(tt)) return true;
            }
            for (let i = 0; i < sig.parameters.length; i++) {
              const pt = checker.getParameterType(sig, i);
              if (pt && visit(pt)) return true;
            }
            if (sig.hasRestParameter) {
              const rest = checker.getRestTypeOfSignature(sig);
              if (rest && visit(rest)) return true;
            }
          }
        }
      }
      return false;
    };
    const res = visit(root);
    mutableContainerCache.set(root.id, res);
    return res;
  };

  const getSourcePropTypeForKey = (source: Type, name: string): Type | undefined => {
    const prop = checker.getPropertyOfType(source, name);
    if (prop) return safeGetTypeOfSymbol(prop);
    const numVal = parseCanonicalNumericKey(name);
    for (const idx of checker.getIndexInfosOfType(source)) {
      if (numVal !== undefined && (idx.keyType.flags & (TypeFlags.Number | TypeFlags.String)) !== 0) {
        return idx.valueType;
      }
      if (
        (idx.keyType.flags & TypeFlags.String) !== 0 ||
        (idx.keyType.isTemplateLiteralType() && matchesTemplateLiteralType(name, idx.keyType))
      ) {
        return idx.valueType;
      }
    }
    return undefined;
  };

  const unwrapPromiseOnce = (type: Type): Type => {
    let cur = type;
    const seen = new Set<number>();
    while (!seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.isTypeReference()) {
        const targetSym = cur.getTarget().getSymbol() ?? cur.getSymbol();
        if (isBuiltinPromiseSymbol(targetSym)) {
          const arg = safeGetTypeArguments(cur)[0];
          if (arg) {
            cur = arg;
            continue;
          }
        }
      }
      break;
    }
    return cur;
  };

  const isSignatureCompatible = (sSig: Signature, tSig: Signature): boolean => {
    let sRequired = 0;
    for (const p of sSig.getParameters()) {
      const decl = p.valueDeclaration?.resolve();
      if (decl?.kind === SyntaxKind.Parameter) {
        const pd = decl as ast.ParameterDeclaration;
        if (!pd.questionToken && !pd.initializer && !pd.dotDotDotToken) sRequired++;
      } else {
        sRequired++;
      }
    }
    if (!tSig.hasRestParameter && tSig.parameters.length < sRequired) return false;
    const checkCount = Math.min(sSig.parameters.length, tSig.parameters.length);
    for (let i = 0; i < checkCount; i++) {
      const sp = checker.getParameterType(sSig, i);
      const tp = checker.getParameterType(tSig, i);
      if (
        sp &&
        tp &&
        !sp.isTypeParameter() &&
        !tp.isTypeParameter() &&
        !safeIsAssignableTo(tp, sp)
      ) {
        return false;
      }
    }
    const sRet = checker.getReturnTypeOfSignature(sSig);
    const tRet = checker.getReturnTypeOfSignature(tSig);
    if (
      sRet &&
      tRet &&
      !sRet.isTypeParameter() &&
      !tRet.isTypeParameter() &&
      (tRet.flags & TypeFlags.Void) === 0 &&
      !safeIsAssignableTo(sRet, tRet)
    ) {
      return false;
    }
    return true;
  };

  const checkSignaturePairVariance = (
    sSig: Signature,
    tSig: Signature,
    seen: Set<string>,
  ): VarianceViolation | undefined => {
    const sRet = checker.getReturnTypeOfSignature(sSig);
    const tRet = checker.getReturnTypeOfSignature(tSig);
    if (sRet && tRet) {
      const rv = findMutableVarianceViolation(sRet, tRet, seen);
      if (rv) return rv;
    }
    const sThis = sSig.getThisParameter();
    const tThis = tSig.getThisParameter();
    if (sThis && tThis) {
      const sThisType = safeGetTypeOfSymbol(sThis);
      const tThisType = safeGetTypeOfSymbol(tThis);
      if (sThisType && tThisType) {
        const tv = findMutableVarianceViolation(tThisType, sThisType, seen);
        if (tv) return tv;
      }
    }
    const maxParams = Math.max(sSig.parameters.length, tSig.parameters.length);
    for (let i = 0; i < maxParams; i++) {
      const sParam =
        i < sSig.parameters.length || sSig.hasRestParameter
          ? checker.getParameterType(sSig, i)
          : undefined;
      const tParam =
        i < tSig.parameters.length || tSig.hasRestParameter
          ? checker.getParameterType(tSig, i)
          : undefined;
      if (sParam && tParam) {
        // Contravariant parameter position: caller passes `tParam` into `sParam`.
        const pv = findMutableVarianceViolation(tParam, sParam, seen);
        if (pv) return pv;
      }
    }
    return undefined;
  };

  const findMutableVarianceViolation = (
    source: Type,
    target: Type,
    seen = new Set<string>(),
    excludedTargetProps?: ReadonlySet<string>,
  ): VarianceViolation | undefined => {
    if (source.id === target.id) return undefined;
    if (isErrorType(source) || isErrorType(target) || isAnyType(source) || isAnyType(target)) {
      return undefined;
    }
    if ((source.flags & TypeFlags.Never) !== 0 || (target.flags & TypeFlags.Unknown) !== 0) {
      return undefined;
    }
    if (!containsMutableArrayOrTuple(target)) return undefined;

    const key = `${source.id}:${target.id}`;
    if (seen.has(key)) return undefined;
    seen.add(key);

    if (excludedTargetProps === undefined && !safeIsAssignableTo(source, target)) return undefined;

    if (source.isUnionType()) {
      for (const sm of source.getTypes() ?? []) {
        const v = findMutableVarianceViolation(sm, target, seen, excludedTargetProps);
        if (v) return v;
      }
      return undefined;
    }

    if (target.isUnionType()) {
      let firstViolation: VarianceViolation | undefined;
      for (const tm of target.getTypes() ?? []) {
        if (excludedTargetProps === undefined && !safeIsAssignableTo(source, tm)) continue;
        const v = findMutableVarianceViolation(source, tm, seen, excludedTargetProps);
        if (!v && excludedTargetProps === undefined && safeIsAssignableTo(tm, source)) {
          return undefined;
        }
        if (v && !firstViolation) firstViolation = v;
      }
      return firstViolation;
    }

    if (target.isIntersectionType()) {
      for (const tm of target.getTypes() ?? []) {
        const v = findMutableVarianceViolation(source, tm, seen, excludedTargetProps);
        if (v) return v;
      }
      return undefined;
    }

    if (isMutableArrayType(target)) {
      if (hasMutableTupleConstituent(source)) {
        if (!safeIsAssignableTo(target, source)) {
          return {
            kind: "mutable-tuple-covariance",
            source: checker.typeToString(source),
            target: checker.typeToString(target),
          };
        }
        return undefined;
      }
      const tElem = safeGetTypeArguments(target)[0];
      const sElem = getMutableArrayElementType(source);
      if (tElem && sElem) {
        if (!safeIsAssignableTo(tElem, sElem) || findMutableVarianceViolation(sElem, tElem, seen)) {
          return {
            kind: "mutable-array-covariance",
            source: checker.typeToString(source),
            target: checker.typeToString(target),
          };
        }
        return undefined;
      }
      if (!safeIsAssignableTo(target, source)) {
        const kind = isMutableTupleType(source)
          ? "mutable-tuple-covariance"
          : "mutable-array-covariance";
        return {
          kind,
          source: checker.typeToString(source),
          target: checker.typeToString(target),
        };
      }
      return undefined;
    }

    if (isMutableTupleType(target)) {
      if (source.isIntersectionType()) {
        for (const sm of source.getTypes() ?? []) {
          if (isMutableTupleType(sm) && safeIsAssignableTo(sm, target)) {
            if (safeIsAssignableTo(target, sm)) return undefined;
            return {
              kind: "mutable-tuple-covariance",
              source: checker.typeToString(sm),
              target: checker.typeToString(target),
            };
          }
        }
      }
      if (!safeIsAssignableTo(target, source)) {
        return {
          kind: "mutable-tuple-covariance",
          source: checker.typeToString(source),
          target: checker.typeToString(target),
        };
      }
      return undefined;
    }

    if (source.isIntersectionType()) {
      for (const sm of source.getTypes() ?? []) {
        if (safeIsAssignableTo(sm, target)) {
          const v = findMutableVarianceViolation(sm, target, seen);
          if (v) return v;
        }
      }
    }

    if (isReadonlyArrayType(target)) {
      const tElem = safeGetTypeArguments(target)[0];
      if (tElem) {
        for (const sElem of getIterableElementTypes(source, 0, true)) {
          const v = findMutableVarianceViolation(sElem, tElem, seen);
          if (v) return v;
        }
      }
      return undefined;
    }

    if (isReadonlyTupleType(target) && target.isTypeReference()) {
      const tLayout = getTupleLayout(target)!;
      const sLayout = getTupleLayout(source);
      const leadEnd = tLayout.firstVar >= 0 ? tLayout.firstVar : tLayout.args.length;
      for (let i = 0; i < leadEnd; i++) {
        const tArg = tLayout.args[i];
        if (!tArg) continue;
        for (const sElem of getIterableElementTypes(source, i, false)) {
          const v = findMutableVarianceViolation(sElem, tArg, seen);
          if (v) return v;
        }
      }
      if (tLayout.firstVar >= 0) {
        const sMidElems: Type[] = [];
        if (sLayout) {
          const sStart =
            sLayout.firstVar >= 0 && sLayout.firstVar < tLayout.firstVar
              ? sLayout.firstVar
              : tLayout.firstVar;
          const sEnd =
            sLayout.lastVar < 0
              ? Math.max(sStart, sLayout.args.length - tLayout.trailingCount)
              : Math.max(
                  sStart,
                  sLayout.args.length - Math.min(tLayout.trailingCount, sLayout.trailingCount),
                );
          for (let j = sStart; j < sEnd; j++) {
            pushTupleElement(sLayout.args[j], sLayout.flags[j], sMidElems, new Set<number>());
          }
        } else {
          sMidElems.push(...getIterableElementTypes(source, tLayout.firstVar, true));
        }
        for (let j = tLayout.firstVar; j <= tLayout.lastVar; j++) {
          const tArg = tLayout.args[j];
          if (!tArg) continue;
          const f = tLayout.flags[j] ?? 0;
          const tTargets =
            (f & ElementFlags.Variadic) !== 0 ? getIterableElementTypes(tArg, 0, true) : [tArg];
          for (const sElem of sMidElems) {
            for (const tv of tTargets) {
              const v = findMutableVarianceViolation(sElem, tv, seen);
              if (v) return v;
            }
          }
        }
        for (let k = 0; k < tLayout.trailingCount; k++) {
          const tArg = tLayout.args[tLayout.args.length - 1 - k];
          if (!tArg) continue;
          let sTrailElems: readonly Type[];
          if (
            sLayout &&
            sLayout.args.length - 1 - k >= 0 &&
            (sLayout.lastVar < 0 || sLayout.args.length - 1 - k > sLayout.lastVar)
          ) {
            const sIdx = sLayout.args.length - 1 - k;
            const sArg = sLayout.args[sIdx];
            sTrailElems = sArg ? [sArg] : [];
          } else {
            sTrailElems = getIterableElementTypes(source, 0, true);
          }
          for (const sElem of sTrailElems) {
            const v = findMutableVarianceViolation(sElem, tArg, seen);
            if (v) return v;
          }
        }
      }
      return undefined;
    }

    if (target.isTypeReference()) {
      const tSym = target.getTarget().getSymbol() ?? target.getSymbol();
      if (tSym && isPureDefaultLibrarySymbol(tSym)) {
        const tArgs = safeGetTypeArguments(target);
        if (isBuiltinPromiseSymbol(tSym)) {
          const tInner = tArgs[0];
          if (tInner) {
            const sInner = unwrapPromiseOnce(source);
            if (sInner.id !== source.id) {
              return findMutableVarianceViolation(sInner, tInner, seen);
            }
          }
          return undefined;
        }
        if (tSym.name === "ReadonlyMap" || tSym.name === "Map") {
          if (source.isTypeReference()) {
            const sSym = source.getTarget().getSymbol() ?? source.getSymbol();
            if (
              sSym &&
              isPureDefaultLibrarySymbol(sSym) &&
              (sSym.name === "Map" || sSym.name === "ReadonlyMap")
            ) {
              const sArgs = safeGetTypeArguments(source);
              for (let i = 0; i < 2; i++) {
                if (sArgs[i] && tArgs[i]) {
                  const v = findMutableVarianceViolation(sArgs[i]!, tArgs[i]!, seen);
                  if (v) return v;
                }
              }
            }
          }
          return undefined;
        }
        if (tSym.name === "WeakMap") {
          if (source.isTypeReference()) {
            const sSym = source.getTarget().getSymbol() ?? source.getSymbol();
            if (sSym && isPureDefaultLibrarySymbol(sSym) && sSym.name === "WeakMap") {
              const sArgs = safeGetTypeArguments(source);
              if (sArgs[1] && tArgs[1]) {
                return findMutableVarianceViolation(sArgs[1]!, tArgs[1]!, seen);
              }
            }
          }
          return undefined;
        }
        if (COVARIANT_ITERABLE_LIB_NAMES.has(tSym.name)) {
          const tElem = tArgs[0];
          if (source.isTypeReference()) {
            const sSym = source.getTarget().getSymbol() ?? source.getSymbol();
            if (
              sSym &&
              isPureDefaultLibrarySymbol(sSym) &&
              COVARIANT_ITERABLE_LIB_NAMES.has(sSym.name)
            ) {
              const sArgs = safeGetTypeArguments(source);
              if (tElem && sArgs[0]) {
                const v0 = findMutableVarianceViolation(sArgs[0]!, tElem, seen);
                if (v0) return v0;
              }
              if (ITERATOR_TRIPLE_LIB_NAMES.has(tSym.name) && ITERATOR_TRIPLE_LIB_NAMES.has(sSym.name)) {
                if (sArgs[1] && tArgs[1]) {
                  const v1 = findMutableVarianceViolation(sArgs[1]!, tArgs[1]!, seen);
                  if (v1) return v1;
                }
                if (sArgs[2] && tArgs[2]) {
                  // TNext is contravariant (caller passes tArgs[2] into .next(...) of source).
                  const v2 = findMutableVarianceViolation(tArgs[2]!, sArgs[2]!, seen);
                  if (v2) return v2;
                }
              }
              return undefined;
            }
          }
          if (tElem && tSym.name !== "WeakSet" && tSym.name !== "WeakRef") {
            const elems = ASYNC_ITERABLE_LIB_NAMES.has(tSym.name)
              ? getAsyncIterableElementTypes(source)
              : getIterableElementTypes(source, 0, true);
            for (const sElem of elems) {
              const v = findMutableVarianceViolation(sElem, tElem, seen);
              if (v) return v;
            }
          }
          return undefined;
        }
        return undefined;
      }
    }

    if (
      source.isTypeParameter() ||
      source.isIndexedAccessType() ||
      source.isConditionalType() ||
      source.isSubstitutionType()
    ) {
      const base = checker.getBaseConstraintOfType(source);
      if (base && base.id !== source.id) {
        return findMutableVarianceViolation(base, target, seen);
      }
      return undefined;
    }

    if ((target.flags & TypeFlags.Object) !== 0) {
      if (target.isClassOrInterface() && isPureDefaultLibrarySymbol(target.getSymbol())) {
        return undefined;
      }
      const tMappedVal = getUninstantiatedMappedValueType(target);
      if (tMappedVal) {
        const sAlias = source.getAliasSymbol();
        const tAlias = target.getAliasSymbol();
        if (
          sAlias &&
          tAlias &&
          sAlias === tAlias &&
          isPureDefaultLibrarySymbol(tAlias) &&
          (tAlias.name === "Readonly" || tAlias.name === "Partial" || tAlias.name === "Required")
        ) {
          const sArg = source.getAliasTypeArguments()[0];
          const tArg = target.getAliasTypeArguments()[0];
          if (sArg && tArg) {
            const mv = findMutableVarianceViolation(sArg, tArg, seen);
            if (mv) return mv;
          }
        }
        const sMappedVal = getUninstantiatedMappedValueType(source);
        if (sMappedVal) {
          const mv = findMutableVarianceViolation(sMappedVal, tMappedVal, seen);
          if (mv) return mv;
        } else {
          for (const sIdx of checker.getIndexInfosOfType(source)) {
            const mv = findMutableVarianceViolation(sIdx.valueType, tMappedVal, seen);
            if (mv) return mv;
          }
        }
      }
      for (const kind of [SignatureKind.Call, SignatureKind.Construct]) {
        const tSigs = checker.getSignaturesOfType(target, kind);
        const sSigs = checker.getSignaturesOfType(source, kind);
        if (tSigs.length === 0 || sSigs.length === 0) continue;
        for (const tSig of tSigs) {
          const matching =
            sSigs.length === 1 ? sSigs : sSigs.filter((sSig) => isSignatureCompatible(sSig, tSig));
          if (matching.length === 0) continue;
          let firstViolation: VarianceViolation | undefined;
          let anyClean = false;
          for (const sSig of matching) {
            const sv = checkSignaturePairVariance(sSig, tSig, seen);
            if (!sv) {
              anyClean = true;
              break;
            }
            if (!firstViolation) firstViolation = sv;
          }
          if (!anyClean && firstViolation) return firstViolation;
        }
      }
      const isNamedClassOrIface =
        target.isClassOrInterface() ||
        (target.isTypeReference() && target.getTarget().isClassOrInterface());
      const ownerSym = target.isTypeReference()
        ? (target.getTarget().getSymbol() ?? target.getSymbol())
        : target.getSymbol();
      for (const tProp of checker.getPropertiesOfType(target)) {
        if (excludedTargetProps?.has(tProp.name)) continue;
        if (isNamedClassOrIface) {
          const parent = tProp.getParent();
          if (parent && parent !== ownerSym && isPureDefaultLibrarySymbol(parent)) continue;
        }
        const tPropType = safeGetTypeOfSymbol(tProp);
        if (!tPropType || !containsMutableArrayOrTuple(tPropType)) continue;
        const sPropType = getSourcePropTypeForKey(source, tProp.name);
        if (sPropType) {
          const pv = findMutableVarianceViolation(sPropType, tPropType, seen);
          if (pv) return pv;
        }
      }
      const tIdxInfos = checker.getIndexInfosOfType(target);
      if (tIdxInfos.length > 0) {
        const sIsNamed =
          source.isClassOrInterface() ||
          (source.isTypeReference() && source.getTarget().isClassOrInterface());
        const sOwner = source.isTypeReference()
          ? (source.getTarget().getSymbol() ?? source.getSymbol())
          : source.getSymbol();
        for (const tIdx of tIdxInfos) {
          if (!containsMutableArrayOrTuple(tIdx.valueType)) continue;
          const isStrIdx = (tIdx.keyType.flags & TypeFlags.String) !== 0;
          const isNumIdx = (tIdx.keyType.flags & TypeFlags.Number) !== 0;
          for (const sProp of checker.getPropertiesOfType(source)) {
            if (excludedTargetProps?.has(sProp.name)) continue;
            if (sIsNamed) {
              const parent = sProp.getParent();
              if (parent && parent !== sOwner && isPureDefaultLibrarySymbol(parent)) continue;
            }
            const matchesKey =
              isStrIdx ||
              (isNumIdx && parseCanonicalNumericKey(sProp.name) !== undefined) ||
              (tIdx.keyType.isTemplateLiteralType() &&
                matchesTemplateLiteralType(sProp.name, tIdx.keyType));
            if (!matchesKey) continue;
            const sPropType = safeGetTypeOfSymbol(sProp);
            if (sPropType) {
              const pv = findMutableVarianceViolation(sPropType, tIdx.valueType, seen);
              if (pv) return pv;
            }
          }
          for (const sIdx of checker.getIndexInfosOfType(source)) {
            if (safeIsAssignableTo(sIdx.keyType, tIdx.keyType)) {
              const iv = findMutableVarianceViolation(sIdx.valueType, tIdx.valueType, seen);
              if (iv) return iv;
            }
          }
        }
      }
    }

    return undefined;
  };

  const getDeclaredTargetType = (lhsExpr: Node): Type | undefined => {
    let cur = lhsExpr;
    while (cur.kind === SyntaxKind.ParenthesizedExpression) {
      cur = (cur as ast.ParenthesizedExpression).expression;
    }
    if (cur.kind === SyntaxKind.Identifier) {
      const sym = checker.getSymbolAtLocation(cur);
      if (sym) {
        const symType = safeGetTypeOfSymbol(sym);
        if (symType && !isErrorType(symType)) return symType;
      }
    } else if (cur.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = cur as ast.PropertyAccessExpression;
      const baseType = getDeclaredTargetType(pa.expression);
      if (baseType) {
        const prop = getPropertyOfType(baseType, pa.name.text);
        if (prop) {
          const propType = safeGetTypeOfSymbol(prop);
          if (propType && !isErrorType(propType)) return propType;
        }
      }
    }
    return safeGetTypeAtLocation(cur);
  };

  const getTargetPropertyTypes = (
    targetType: Type,
    propName: string,
    out: Type[] = [],
    seen = new Set<number>(),
  ): readonly Type[] => {
    const nn = checker.getNonNullableType(targetType) ?? targetType;
    if (seen.has(nn.id)) return out;
    seen.add(nn.id);
    if (
      nn.isTypeParameter() ||
      nn.isIndexedAccessType() ||
      nn.isConditionalType() ||
      nn.isSubstitutionType()
    ) {
      const base = checker.getBaseConstraintOfType(nn);
      return base ? getTargetPropertyTypes(base, propName, out, seen) : out;
    }
    if (nn.isUnionType()) {
      for (const m of nn.getTypes() ?? []) {
        getTargetPropertyTypes(m, propName, out, seen);
      }
      return out;
    }
    if (nn.isIntersectionType()) {
      for (const m of nn.getTypes() ?? []) {
        getTargetPropertyTypes(m, propName, out, seen);
      }
      return out;
    }
    if ((nn.flags & TypeFlags.Object) === 0) return out;
    const prop = checker.getPropertyOfType(nn, propName);
    if (prop) {
      const pt = safeGetTypeOfSymbol(prop);
      if (pt) out.push(pt);
      return out;
    }
    const numVal = parseCanonicalNumericKey(propName);
    for (const idx of checker.getIndexInfosOfType(nn)) {
      if (numVal !== undefined && (idx.keyType.flags & (TypeFlags.Number | TypeFlags.String)) !== 0) {
        out.push(idx.valueType);
      } else if (
        (idx.keyType.flags & TypeFlags.String) !== 0 ||
        (idx.keyType.isTemplateLiteralType() && matchesTemplateLiteralType(propName, idx.keyType))
      ) {
        out.push(idx.valueType);
      }
    }
    return out;
  };

  const getTargetComputedPropertyTypes = (
    targetType: Type,
    keyType: Type,
    out: Type[] = [],
    seen = new Set<number>(),
  ): readonly Type[] => {
    const nn = checker.getNonNullableType(targetType) ?? targetType;
    const keyNn = checker.getNonNullableType(keyType) ?? keyType;
    if (keyNn.isStringLiteralType()) {
      return getTargetPropertyTypes(nn, keyNn.value, out, seen);
    }
    if (keyNn.isNumberLiteralType()) {
      return getTargetPropertyTypes(nn, String(keyNn.value), out, seen);
    }
    if (keyNn.isUnionType()) {
      for (const km of keyNn.getTypes() ?? []) {
        getTargetComputedPropertyTypes(nn, km, out, new Set(seen));
      }
      return out;
    }
    if (seen.has(nn.id)) return out;
    seen.add(nn.id);
    if (nn.isUnionType() || nn.isIntersectionType()) {
      for (const m of nn.getTypes() ?? []) {
        getTargetComputedPropertyTypes(m, keyNn, out, seen);
      }
      return out;
    }
    if ((nn.flags & TypeFlags.Object) === 0) return out;
    const isNumKey = (keyNn.flags & TypeFlags.NumberLike) !== 0;
    for (const idx of checker.getIndexInfosOfType(nn)) {
      if (
        safeIsAssignableTo(keyNn, idx.keyType) ||
        (isNumKey && (idx.keyType.flags & TypeFlags.String) !== 0)
      ) {
        out.push(idx.valueType);
      }
    }
    return out;
  };

  const getTargetArrayElementTypes = (
    targetType: Type,
    index: number,
    isRest = false,
    trailingFixedCount = 0,
  ): readonly Type[] => {
    const out: Type[] = [];
    const seen = new Set<number>();
    const visit = (t: Type): void => {
      const nn = checker.getNonNullableType(t) ?? t;
      if (seen.has(nn.id)) return;
      seen.add(nn.id);
      if (
        nn.isTypeParameter() ||
        nn.isIndexedAccessType() ||
        nn.isConditionalType() ||
        nn.isSubstitutionType()
      ) {
        const base = checker.getBaseConstraintOfType(nn);
        if (base) visit(base);
        return;
      }
      if (nn.isUnionType() || nn.isIntersectionType()) {
        for (const m of nn.getTypes() ?? []) visit(m);
        return;
      }
      const layout = getTupleLayout(nn);
      if (layout) {
        if (isRest && trailingFixedCount > 0 && layout.trailingCount > 0) {
          const start =
            layout.firstVar >= 0 && layout.firstVar < index ? layout.firstVar : index;
          const end = Math.max(
            start,
            layout.args.length - Math.min(trailingFixedCount, layout.trailingCount),
          );
          for (let i = start; i < end; i++) {
            pushTupleElement(layout.args[i], layout.flags[i], out, new Set<number>());
          }
          return;
        }
        collectIterableElementTypes(nn, index, isRest, out);
      } else if (nn.isTypeReference() && (checker.isArrayType(nn) || checker.isArrayLikeType(nn))) {
        collectIterableElementTypes(nn, index, isRest, out);
      } else if (nn.isTypeReference()) {
        const sym = nn.getTarget().getSymbol() ?? nn.getSymbol();
        if (sym && isPureDefaultLibrarySymbol(sym) && COVARIANT_ITERABLE_LIB_NAMES.has(sym.name)) {
          const elemArg = safeGetTypeArguments(nn)[0];
          if (elemArg) out.push(elemArg);
        }
      }
    };
    visit(targetType);
    return out;
  };

  const getTupleTrailingCount = (targetType: Type): number => {
    const nn = checker.getNonNullableType(targetType) ?? targetType;
    const layout = getTupleLayout(nn);
    return layout ? layout.trailingCount : 0;
  };

  const getTargetTrailingElementTypes = (
    targetType: Type,
    offsetFromEnd: number,
  ): readonly Type[] => {
    const out: Type[] = [];
    const nn = checker.getNonNullableType(targetType) ?? targetType;
    const layout = getTupleLayout(nn);
    if (!layout || offsetFromEnd < 0 || offsetFromEnd >= layout.trailingCount) return out;
    const idx = layout.args.length - 1 - offsetFromEnd;
    const arg = layout.args[idx];
    if (arg) out.push(arg);
    return out;
  };

  const getCallThisTarget = (callNode: Node): Type | undefined => {
    const sig = checker.getResolvedSignature(callNode);
    const thisParam = sig?.getThisParameter();
    return thisParam ? safeGetTypeOfSymbol(thisParam) : undefined;
  };

  const getCallArgumentTargets = (
    callNode: Node,
    args: readonly Node[],
  ): readonly (CallArgTarget | undefined)[] => {
    const sig = checker.getResolvedSignature(callNode);
    if (!sig) return [];
    const out: (CallArgTarget | undefined)[] = [];
    let paramPos = 0;
    for (const arg of args) {
      if (arg.kind === SyntaxKind.SpreadElement) {
        const spreadExpr = (arg as ast.SpreadElement).expression;
        const spreadType = safeGetTypeAtLocation(spreadExpr);
        const tt = spreadType ? getTupleTarget(spreadType) : undefined;
        const isFixedTuple =
          tt !== undefined &&
          tt.elementFlags.every((f) => (f & (ElementFlags.Rest | ElementFlags.Variadic)) === 0);
        if (isFixedTuple) {
          const len = tt.elementFlags.length;
          const elemTargets: (Type | undefined)[] = [];
          for (let k = 0; k < len; k++) {
            elemTargets.push(checker.getParameterType(sig, paramPos + k));
          }
          out.push({ kind: "spread-fixed", elemTargets });
          paramPos += len;
        } else {
          const elemTarget = checker.getParameterType(sig, paramPos);
          out.push(elemTarget ? { kind: "spread-rest", elemTarget } : undefined);
          paramPos += 1;
        }
      } else {
        const pt = checker.getParameterType(sig, paramPos);
        out.push(pt ? { kind: "normal", target: pt } : undefined);
        paramPos += 1;
      }
    }
    return out;
  };

  const getCallConstraintChecks = (
    callNode: Node,
    args: readonly Node[],
  ): readonly CallConstraintCheck[] => {
    const sig = checker.getResolvedSignature(callNode);
    const targetSig = sig?.getTarget();
    if (!sig || !targetSig) return [];
    const tps = targetSig.getTypeParameters();
    if (!tps || tps.length === 0) return [];
    const constrained = new Map<number, Type>();
    for (const tp of tps) {
      const c = checker.getBaseConstraintOfType(tp);
      if (c && containsMutableArrayOrTuple(c)) {
        constrained.set(tp.id, c);
      }
    }
    if (constrained.size === 0) return [];

    const checks: CallConstraintCheck[] = [];
    const alignNested = (
      uninst: Type,
      inst: Type,
      argIndex: number,
      seen: Set<string>,
    ): void => {
      const key = `${uninst.id}:${inst.id}`;
      if (seen.has(key)) return;
      seen.add(key);
      const directC = constrained.get(uninst.id);
      if (directC) {
        const v = findMutableVarianceViolation(inst, directC);
        if (v) checks.push({ argIndex, kind: "violation", violation: v });
        return;
      }
      if (uninst.isTypeReference() && inst.isTypeReference()) {
        const uArgs = safeGetTypeArguments(uninst);
        const iArgs = safeGetTypeArguments(inst);
        const len = Math.min(uArgs.length, iArgs.length);
        for (let j = 0; j < len; j++) {
          if (uArgs[j] && iArgs[j]) alignNested(uArgs[j]!, iArgs[j]!, argIndex, seen);
        }
        return;
      }
      if ((uninst.flags & TypeFlags.Object) !== 0 && (inst.flags & TypeFlags.Object) !== 0) {
        for (const uProp of checker.getPropertiesOfType(uninst)) {
          const uPt = safeGetTypeOfSymbol(uProp);
          if (!uPt) continue;
          const iPt = getSourcePropTypeForKey(inst, uProp.name);
          if (iPt) alignNested(uPt, iPt, argIndex, seen);
        }
      }
    };

    let paramPos = 0;
    for (let argIndex = 0; argIndex < args.length; argIndex++) {
      const arg = args[argIndex]!;
      const uninstParam = checker.getParameterType(targetSig, paramPos);
      const instParam = checker.getParameterType(sig, paramPos);
      if (arg.kind === SyntaxKind.SpreadElement) {
        const spreadType = safeGetTypeAtLocation((arg as ast.SpreadElement).expression);
        const fixedLen = spreadType ? getTupleLayout(spreadType) : undefined;
        const isFixed =
          fixedLen !== undefined && fixedLen.firstVar < 0;
        if (isFixed) {
          for (let k = 0; k < fixedLen.args.length; k++) {
            const up = checker.getParameterType(targetSig, paramPos + k);
            const ip = checker.getParameterType(sig, paramPos + k);
            if (up && ip) alignNested(up, ip, argIndex, new Set<string>());
          }
          paramPos += fixedLen.args.length;
        } else {
          if (uninstParam && instParam) alignNested(uninstParam, instParam, argIndex, new Set<string>());
          paramPos += 1;
        }
        continue;
      }
      paramPos += 1;
      if (!uninstParam || !instParam) continue;
      const directC = constrained.get(uninstParam.id);
      if (directC) {
        checks.push({ argIndex, kind: "direct", target: directC });
        continue;
      }
      if (
        (uninstParam.flags & TypeFlags.Object) !== 0 &&
        !uninstParam.isTypeReference()
      ) {
        let handledProp = false;
        for (const uProp of checker.getPropertiesOfType(uninstParam)) {
          const uPt = safeGetTypeOfSymbol(uProp);
          if (!uPt) continue;
          const propC = constrained.get(uPt.id);
          if (propC) {
            checks.push({ argIndex, kind: "prop", propName: uProp.name, target: propC });
            handledProp = true;
          } else {
            const iPt = getSourcePropTypeForKey(instParam, uProp.name);
            if (iPt) alignNested(uPt, iPt, argIndex, new Set<string>());
          }
        }
        if (handledProp) continue;
      }
      alignNested(uninstParam, instParam, argIndex, new Set<string>());
    }
    return checks;
  };

  const getClassBaseTypes = (classNode: ast.ClassLikeDeclaration): readonly Type[] => {
    const out: Type[] = [];
    const seen = new Set<number>();
    const addType = (t: Type | undefined): void => {
      if (!t || isErrorType(t) || isAnyType(t) || seen.has(t.id)) return;
      seen.add(t.id);
      out.push(t);
    };
    const clsType = classNode.name
      ? (() => {
          const s = checker.getSymbolAtLocation(classNode.name);
          return s ? checker.getDeclaredTypeOfSymbol(s) : undefined;
        })()
      : safeGetTypeAtLocation(classNode);
    if (clsType && clsType.isClassOrInterface()) {
      for (const b of checker.getBaseTypes(clsType)) addType(b);
    }
    for (const hc of classNode.heritageClauses ?? []) {
      if (hc.token !== SyntaxKind.ImplementsKeyword) continue;
      for (const exprWithArgs of hc.types) {
        addType(safeGetTypeAtLocation(exprWithArgs));
      }
    }
    return out;
  };

  const sigToContextualTarget = (sig: Signature): ContextualFunctionTargets => {
    const params: (Type | undefined)[] = [];
    const fixedCount = sig.hasRestParameter ? Math.max(0, sig.parameters.length - 1) : sig.parameters.length;
    for (let i = 0; i < fixedCount; i++) {
      params.push(checker.getParameterType(sig, i));
    }
    const restElem = sig.hasRestParameter ? checker.getParameterType(sig, fixedCount) : undefined;
    const returnType = checker.getReturnTypeOfSignature(sig);
    return {
      params,
      ...(restElem ? { restElem } : {}),
      ...(returnType ? { returnType } : {}),
    };
  };

  const getContextualFunctionTargets = (
    targetType: Type,
    fnType?: Type,
  ): readonly ContextualFunctionTargets[] => {
    const nn = checker.getNonNullableType(targetType) ?? targetType;
    const candidates = nn.isUnionType()
      ? (nn.getTypes() ?? []).filter((m) => {
          const sigs = checker.getSignaturesOfType(m, SignatureKind.Call);
          if (sigs.length === 0) return false;
          return !fnType || safeIsAssignableTo(fnType, m);
        })
      : [nn];
    const out: ContextualFunctionTargets[] = [];
    for (const c of candidates) {
      for (const sig of checker.getSignaturesOfType(c, SignatureKind.Call)) {
        out.push(sigToContextualTarget(sig));
      }
    }
    return out;
  };

  const getFunctionReturnTarget = (fnDecl: Node, isAsync: boolean): Type | undefined => {
    let raw: Type | undefined;
    const typedFn = fnDecl as ast.FunctionLikeDeclaration;
    if (typedFn.type) {
      raw = safeGetTypeFromTypeNode(typedFn.type);
    } else if (
      fnDecl.kind === SyntaxKind.ArrowFunction ||
      fnDecl.kind === SyntaxKind.FunctionExpression
    ) {
      const ctx = checker.getContextualType(fnDecl as ast.Expression);
      if (ctx) {
        const fnType = safeGetTypeAtLocation(fnDecl);
        const targets = getContextualFunctionTargets(ctx, fnType);
        if (targets.length === 1 && targets[0]!.returnType) {
          raw = targets[0]!.returnType;
        }
      }
    }
    if (!raw) {
      const sig = checker.getSignatureFromDeclaration(fnDecl);
      if (sig) raw = checker.getReturnTypeOfSignature(sig);
    }
    if (!raw || isErrorType(raw) || isAnyType(raw)) return undefined;
    return isAsync ? unwrapPromiseOnce(raw) : raw;
  };

  const getGeneratorYieldTarget = (fnDecl: Node): Type | undefined => {
    const raw = getFunctionReturnTarget(fnDecl, false);
    if (!raw) return undefined;
    if (raw.isTypeReference()) {
      const sym = raw.getTarget().getSymbol() ?? raw.getSymbol();
      if (
        sym &&
        isPureDefaultLibrarySymbol(sym) &&
        (GENERATOR_TYPE_NAMES.has(sym.name) || COVARIANT_ITERABLE_LIB_NAMES.has(sym.name))
      ) {
        return safeGetTypeArguments(raw)[0];
      }
    }
    return undefined;
  };

  const collectCapabilityNamesInto = (
    type: Type,
    out: Set<string>,
    seen: Set<number>,
  ): void => {
    if (seen.has(type.id)) return;
    seen.add(type.id);
    if (type.isUnionType() || type.isIntersectionType()) {
      for (const m of type.getTypes() ?? []) {
        collectCapabilityNamesInto(m, out, seen);
      }
      return;
    }
    if (
      type.isTypeParameter() ||
      type.isIndexedAccessType() ||
      type.isConditionalType() ||
      type.isSubstitutionType()
    ) {
      const base = checker.getBaseConstraintOfType(type);
      if (base) {
        collectCapabilityNamesInto(base, out, seen);
        return;
      }
      if (type.isConditionalType()) {
        collectCapabilityNamesInto(type.getTrueType(), out, seen);
        collectCapabilityNamesInto(type.getFalseType(), out, seen);
      }
      return;
    }
    if ((type.flags & TypeFlags.Object) !== 0) {
      const isDirectCap = checker.getPropertyOfType(type, "__triadCapability") !== undefined;
      if (isDirectCap) {
        const aliasName = type.getAliasSymbol()?.name;
        const symName = (
          type.isTypeReference()
            ? (type.getTarget().getSymbol() ?? type.getSymbol())
            : type.getSymbol()
        )?.name;
        const pickName = (nm: string | undefined): string | undefined =>
          nm && nm !== "__type" && nm !== "__object" && nm !== "__class" ? nm : undefined;
        out.add(pickName(aliasName) ?? pickName(symName) ?? "Capability");
      }
      if (type.isTypeReference()) {
        for (const a of safeGetTypeArguments(type)) {
          if (a) collectCapabilityNamesInto(a, out, seen);
        }
        const target = type.getTarget();
        const targetSym = target.getSymbol() ?? type.getSymbol();
        if (targetSym && isPureDefaultLibrarySymbol(targetSym)) return;
        if (!isDirectCap && target.isClassOrInterface()) {
          for (const b of checker.getBaseTypes(target)) {
            collectCapabilityNamesInto(b, out, seen);
          }
        }
      }
      if (type.isClassOrInterface()) {
        if (isPureDefaultLibrarySymbol(type.getSymbol())) return;
        if (!isDirectCap) {
          for (const b of checker.getBaseTypes(type)) {
            collectCapabilityNamesInto(b, out, seen);
          }
        }
      }
      if (
        type.isObjectType() &&
        (type.objectFlags & ObjectFlags.Mapped) !== 0 &&
        (type.objectFlags & ObjectFlags.CouldContainTypeVariables) !== 0
      ) {
        for (const a of type.getAliasTypeArguments()) {
          collectCapabilityNamesInto(a, out, seen);
        }
        for (const decl of type.getSymbol()?.declarations ?? []) {
          const resolved = decl.resolve();
          if (resolved?.kind === SyntaxKind.MappedType) {
            const valNode = (resolved as ast.MappedTypeNode).type;
            if (valNode) {
              const valType = safeGetTypeFromTypeNode(valNode);
              if (valType) collectCapabilityNamesInto(valType, out, seen);
            }
          }
        }
      }
      const isNamedClassOrIface =
        type.isClassOrInterface() ||
        (type.isTypeReference() && type.getTarget().isClassOrInterface());
      const ownerSym = type.isTypeReference()
        ? (type.getTarget().getSymbol() ?? type.getSymbol())
        : type.getSymbol();
      for (const prop of checker.getPropertiesOfType(type)) {
        if (prop.name === "__triadCapability") continue;
        if (isNamedClassOrIface) {
          const parent = prop.getParent();
          if (parent && parent !== ownerSym && isPureDefaultLibrarySymbol(parent)) continue;
        }
        const propType = safeGetTypeOfSymbol(prop);
        if (propType) collectCapabilityNamesInto(propType, out, seen);
      }
      for (const idx of checker.getIndexInfosOfType(type)) {
        collectCapabilityNamesInto(idx.valueType, out, seen);
      }
      for (const kind of [SignatureKind.Call, SignatureKind.Construct]) {
        for (const sig of checker.getSignaturesOfType(type, kind)) {
          const ret = checker.getReturnTypeOfSignature(sig);
          if (ret) collectCapabilityNamesInto(ret, out, seen);
          const pred = checker.getTypePredicateOfSignature(sig);
          if (pred?.type) collectCapabilityNamesInto(pred.type, out, seen);
          const thisParam = sig.getThisParameter();
          if (thisParam) {
            const tt = safeGetTypeOfSymbol(thisParam);
            if (tt) collectCapabilityNamesInto(tt, out, seen);
          }
          for (let i = 0; i < sig.parameters.length; i++) {
            const pt = checker.getParameterType(sig, i);
            if (pt) collectCapabilityNamesInto(pt, out, seen);
          }
          if (sig.hasRestParameter) {
            const restType = checker.getRestTypeOfSignature(sig);
            if (restType) collectCapabilityNamesInto(restType, out, seen);
          }
        }
      }
    }
  };

  const collectCapabilityNames = (type: Type): readonly string[] => {
    const out = new Set<string>();
    collectCapabilityNamesInto(type, out, new Set<number>());
    return [...out].sort();
  };

  const getAllFunctionSignatures = (fnDecl: Node): readonly Signature[] => {
    const sigs: Signature[] = [];
    const seenIds = new Set<number>();
    const addSig = (s: Signature | undefined): void => {
      if (s && !seenIds.has(s.id)) {
        seenIds.add(s.id);
        sigs.push(s);
      }
    };
    const named = fnDecl as { readonly name?: Node };
    if (
      fnDecl.kind !== SyntaxKind.GetAccessor &&
      fnDecl.kind !== SyntaxKind.SetAccessor &&
      named.name
    ) {
      const sym = checker.getSymbolAtLocation(named.name);
      const symType = sym ? safeGetTypeOfSymbol(sym) : undefined;
      if (symType) {
        for (const s of checker.getSignaturesOfType(symType, SignatureKind.Call)) {
          addSig(s);
        }
      }
    }
    addSig(checker.getSignatureFromDeclaration(fnDecl));
    return sigs;
  };

  const collectFunctionCapabilities = (fnDecl: Node): readonly string[] => {
    const out = new Set<string>();
    const seen = new Set<number>();
    for (const sig of getAllFunctionSignatures(fnDecl)) {
      const ret = checker.getReturnTypeOfSignature(sig);
      if (ret) collectCapabilityNamesInto(ret, out, seen);
      const pred = checker.getTypePredicateOfSignature(sig);
      if (pred?.type) collectCapabilityNamesInto(pred.type, out, seen);
      const thisParam = sig.getThisParameter();
      if (thisParam) {
        const tt = safeGetTypeOfSymbol(thisParam);
        if (tt) collectCapabilityNamesInto(tt, out, seen);
      }
      for (let i = 0; i < sig.parameters.length; i++) {
        const pt = checker.getParameterType(sig, i);
        if (pt) collectCapabilityNamesInto(pt, out, seen);
      }
      if (sig.hasRestParameter) {
        const restType = checker.getRestTypeOfSignature(sig);
        if (restType) collectCapabilityNamesInto(restType, out, seen);
      }
    }
    return [...out].sort();
  };

  const isMethodSymbol = (sym: TsSymbol): boolean =>
    sym.declarations.length > 0 &&
    sym.declarations.every(
      (d) =>
        d.kind === SyntaxKind.MethodDeclaration ||
        d.kind === SyntaxKind.GetAccessor ||
        d.kind === SyntaxKind.SetAccessor,
    );

  const collectInstanceFieldCapabilities = (type: Type): readonly string[] => {
    const out = new Set<string>();
    const seen = new Set<number>();
    if ((type.flags & TypeFlags.Object) === 0) return [];
    if (checker.getPropertyOfType(type, "__triadCapability") !== undefined) {
      collectCapabilityNamesInto(type, out, seen);
      return [...out].sort();
    }
    const ownerSym = type.isTypeReference()
      ? (type.getTarget().getSymbol() ?? type.getSymbol())
      : type.getSymbol();
    const isNamedClassOrIface =
      type.isClassOrInterface() ||
      (type.isTypeReference() && type.getTarget().isClassOrInterface());
    for (const prop of checker.getPropertiesOfType(type)) {
      if (isMethodSymbol(prop)) continue;
      if (isNamedClassOrIface) {
        const parent = prop.getParent();
        if (parent && parent !== ownerSym && isPureDefaultLibrarySymbol(parent)) continue;
      }
      const pt = safeGetTypeOfSymbol(prop);
      if (pt) collectCapabilityNamesInto(pt, out, seen);
    }
    for (const idx of checker.getIndexInfosOfType(type)) {
      collectCapabilityNamesInto(idx.valueType, out, seen);
    }
    return [...out].sort();
  };

  const getSourceFileOfNode = (node: Node): SourceFile | undefined => {
    let cur: Node | undefined = node;
    while (cur && cur.kind !== SyntaxKind.SourceFile) {
      cur = cur.parent;
    }
    return cur as SourceFile | undefined;
  };

  const isUserProjectSourceFile = (sf: SourceFile): boolean => {
    if (sf.isDeclarationFile) return false;
    const p = sf.path;
    if (!p.endsWith(".ts") || p.toLowerCase().endsWith(".d.ts")) return false;
    if (p.includes("/node_modules/") || p.includes("\\node_modules\\")) return false;
    if (isTriadCorePath(p)) return false;
    if (program.getSourceFileMetadataByPath(p)?.isDefaultLibrary === true) return false;
    return true;
  };

  const getImplementationDeclaration = (decl: Node): Node | undefined => {
    if (decl.kind === SyntaxKind.FunctionDeclaration) {
      const fn = decl as ast.FunctionDeclaration;
      if (fn.body) return fn;
      if (!fn.name || !fn.parent) return undefined;
      const container = fn.parent as { readonly statements?: readonly ast.Statement[] };
      for (const st of container.statements ?? []) {
        if (st.kind === SyntaxKind.FunctionDeclaration) {
          const cand = st as ast.FunctionDeclaration;
          if (cand.body && cand.name?.text === fn.name.text) return cand;
        }
      }
      return undefined;
    }
    if (decl.kind === SyntaxKind.MethodDeclaration) {
      const m = decl as ast.MethodDeclaration;
      if (m.body) return m;
      if (!m.parent) return undefined;
      const cls = m.parent as { readonly members?: readonly ast.ClassElement[] };
      const isStatic = !!m.modifiers?.some((mod) => mod.kind === SyntaxKind.StaticKeyword);
      const mNameText =
        m.name.kind === SyntaxKind.Identifier || m.name.kind === SyntaxKind.PrivateIdentifier
          ? (m.name as ast.Identifier | ast.PrivateIdentifier).text
          : undefined;
      if (!mNameText) return undefined;
      for (const mem of cls.members ?? []) {
        if (mem.kind === SyntaxKind.MethodDeclaration) {
          const cand = mem as ast.MethodDeclaration;
          const candStatic = !!cand.modifiers?.some((mod) => mod.kind === SyntaxKind.StaticKeyword);
          const candText =
            cand.name.kind === SyntaxKind.Identifier ||
            cand.name.kind === SyntaxKind.PrivateIdentifier
              ? (cand.name as ast.Identifier | ast.PrivateIdentifier).text
              : undefined;
          if (cand.body && candStatic === isStatic && candText === mNameText) return cand;
        }
      }
      return undefined;
    }
    return decl;
  };

  const isDeterministicType = (type: Type, seen = new Set<number>()): boolean => {
    if (seen.has(type.id)) return true;
    seen.add(type.id);
    if (isErrorType(type)) return true;
    if (
      isAnyType(type) ||
      (type.flags & (TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0
    ) {
      return false;
    }
    if (isTriadTestType(type)) return false;
    if (type.isTypeParameter()) {
      const base = checker.getBaseConstraintOfType(type);
      return base ? isDeterministicType(base, seen) : true;
    }
    if (
      type.isIndexedAccessType() ||
      type.isConditionalType() ||
      type.isSubstitutionType()
    ) {
      const base = checker.getBaseConstraintOfType(type);
      if (base) return isDeterministicType(base, seen);
      if (type.isConditionalType()) {
        return (
          isDeterministicType(type.getTrueType(), seen) &&
          isDeterministicType(type.getFalseType(), seen)
        );
      }
      return false;
    }
    if (type.isUnionType() || type.isIntersectionType()) {
      return (type.getTypes() ?? []).every((m) => isDeterministicType(m, seen));
    }
    if (getTupleTarget(type) && type.isTypeReference()) {
      return safeGetTypeArguments(type).every((a) => a === undefined || isDeterministicType(a, seen));
    }
    if ((type.flags & TypeFlags.Object) !== 0) {
      if (checker.getPropertyOfType(type, "__triadCapability") !== undefined) return false;
      if (type.isTypeReference()) {
        const target = type.getTarget();
        const targetSym = target.getSymbol() ?? type.getSymbol();
        if (
          targetSym &&
          (isPureDefaultLibrarySymbol(targetSym) || isCoreContainerSymbol(targetSym))
        ) {
          if (targetSym.name === "Function") return false;
          return safeGetTypeArguments(type).every(
            (a) => a === undefined || isDeterministicType(a, seen),
          );
        }
        if (
          safeGetTypeArguments(type).some((a) => a !== undefined && !isDeterministicType(a, seen))
        ) {
          return false;
        }
        if (target.isClassOrInterface() && checker.getBaseTypes(target).some((b) => !isDeterministicType(b, seen))) {
          return false;
        }
      }
      if (type.isClassOrInterface()) {
        const sym = type.getSymbol();
        if (isPureDefaultLibrarySymbol(sym) || isCoreContainerSymbol(sym)) {
          return sym?.name !== "Function";
        }
        if (checker.getBaseTypes(type).some((b) => !isDeterministicType(b, seen))) {
          return false;
        }
      }
      if (
        checker.getSignaturesOfType(type, SignatureKind.Call).length > 0 ||
        checker.getSignaturesOfType(type, SignatureKind.Construct).length > 0
      ) {
        return false;
      }
      const ownerSym = type.isTypeReference()
        ? (type.getTarget().getSymbol() ?? type.getSymbol())
        : type.getSymbol();
      const isClassType = ownerSym !== undefined && (ownerSym.flags & SymbolFlags.Class) !== 0;
      const isNamedClassOrIface =
        type.isClassOrInterface() ||
        (type.isTypeReference() && type.getTarget().isClassOrInterface());
      const props = checker.getPropertiesOfType(type);
      const idxs = checker.getIndexInfosOfType(type);
      // Empty anonymous `{}` accepts any non-nullish value including Capabilities and Functions.
      if (
        !isClassType &&
        type.isObjectType() &&
        (type.objectFlags & ObjectFlags.Anonymous) !== 0 &&
        props.length === 0 &&
        idxs.length === 0
      ) {
        return false;
      }
      for (const prop of props) {
        if (isNamedClassOrIface) {
          const parent = prop.getParent();
          if (parent && parent !== ownerSym && isPureDefaultLibrarySymbol(parent)) continue;
        }
        if (isClassType && isMethodSymbol(prop)) continue;
        const pt = safeGetTypeOfSymbol(prop);
        if (pt && !isDeterministicType(pt, seen)) return false;
      }
      for (const idx of idxs) {
        if (!isDeterministicType(idx.valueType, seen)) return false;
      }
    }
    return true;
  };

  const isDeterministicFunction = (fnDecl: Node, extraClassType?: Type): boolean => {
    if (extraClassType && !isDeterministicType(extraClassType)) return false;
    const sigs = getAllFunctionSignatures(fnDecl);
    if (sigs.length === 0) {
      const fallbackType = safeGetTypeAtLocation(fnDecl);
      return fallbackType ? isDeterministicType(fallbackType) : false;
    }
    for (const sig of sigs) {
      const ret = checker.getReturnTypeOfSignature(sig);
      if (ret && !isDeterministicType(ret)) return false;
      const pred = checker.getTypePredicateOfSignature(sig);
      if (pred?.type && !isDeterministicType(pred.type)) return false;
      const thisParam = sig.getThisParameter();
      if (thisParam) {
        const tt = safeGetTypeOfSymbol(thisParam);
        if (tt && !isDeterministicType(tt)) return false;
      }
      for (let i = 0; i < sig.parameters.length; i++) {
        const pt = checker.getParameterType(sig, i);
        if (pt && !isDeterministicType(pt)) return false;
      }
      if (sig.hasRestParameter) {
        const restType = checker.getRestTypeOfSignature(sig);
        if (restType && !isDeterministicType(restType)) return false;
      }
    }
    return true;
  };

  const getTypeAliasString = (decl: ast.TypeAliasDeclaration): string => {
    const sym = checker.getSymbolAtLocation(decl.name);
    if (sym) {
      const declT = checker.getDeclaredTypeOfSymbol(sym);
      if (!isErrorType(declT)) {
        return checker.typeToString(
          declT,
          decl,
          NodeBuilderFlags.NoTruncation | NodeBuilderFlags.InTypeAlias,
        );
      }
    }
    const fromNode = safeGetTypeFromTypeNode(decl.type);
    return fromNode
      ? checker.typeToString(
          fromNode,
          decl,
          NodeBuilderFlags.NoTruncation | NodeBuilderFlags.InTypeAlias,
        )
      : "unknown";
  };

  const getConstructorSignatureString = (classDecl: ast.ClassDeclaration): string | undefined => {
    const sym = classDecl.name
      ? checker.getSymbolAtLocation(classDecl.name)
      : checker.getSymbolAtLocation(classDecl);
    let ctorType = sym ? safeGetTypeOfSymbol(sym) : undefined;
    if (!ctorType && !classDecl.name) {
      const sf = getSourceFileOfNode(classDecl);
      const modSym = sf ? checker.getSymbolAtLocation(sf) : undefined;
      const defExp = modSym
        ? checker.getExportsOfModule(modSym).find((s) => s.name === "default")
        : undefined;
      if (defExp) ctorType = safeGetTypeOfSymbol(defExp);
    }
    if (!ctorType) ctorType = safeGetTypeAtLocation(classDecl);
    if (!ctorType) return undefined;
    const csigs = checker.getSignaturesOfType(ctorType, SignatureKind.Construct);
    if (csigs.length === 0) return undefined;
    const parts: string[] = [];
    for (const sig of csigs) {
      const fnNode = checker.signatureToSignatureDeclaration(
        sig,
        SyntaxKind.FunctionType,
        classDecl,
        NodeBuilderFlags.NoTruncation,
      );
      if (fnNode) parts.push(emitter.printNode(fnNode));
    }
    return parts.length > 0 ? parts.join(" | ") : undefined;
  };

  return {
    timings,
    getSourceFile(filePath) {
      return program.getSourceFile(resolve(filePath));
    },
    getSourceFileOfNode,
    isUserProjectSourceFile,
    getSyntacticDiagnostics(filePath) {
      return program.getSyntacticDiagnostics(resolve(filePath)).map((d) => ({
        pos: d.pos,
        end: d.end,
        code: d.code,
        text: d.text,
      }));
    },
    getSemanticDiagnostics(filePath) {
      const s0 = performance.now();
      const raw = program.getSemanticDiagnostics(resolve(filePath));
      const s1 = performance.now();
      return {
        diags: raw.map((d) => ({ pos: d.pos, end: d.end, code: d.code, text: d.text })),
        elapsedMs: s1 - s0,
      };
    },
    batchGetTypes(nodes) {
      if (nodes.length === 0) return { types: [], elapsedMs: 0 };
      const b0 = performance.now();
      const types = fetchTypesResilient(nodes);
      const b1 = performance.now();
      return { types, elapsedMs: b1 - b0 };
    },
    batchGetSymbols(nodes) {
      if (nodes.length === 0) return { symbols: [], elapsedMs: 0 };
      const b0 = performance.now();
      const symbols = checker.getSymbolAtLocation(nodes);
      const b1 = performance.now();
      return { symbols, elapsedMs: b1 - b0 };
    },
    getSymbolAtLocation(node) {
      return checker.getSymbolAtLocation(node);
    },
    getShorthandValueSymbol(node) {
      return checker.getShorthandAssignmentValueSymbol(node);
    },
    getDeclaredSymbolType(sym) {
      return safeGetTypeOfSymbol(sym);
    },
    getDeclaredTypeOfNode(node) {
      const sym = checker.getSymbolAtLocation(node);
      if (!sym) return undefined;
      const t = checker.getDeclaredTypeOfSymbol(sym);
      return isErrorType(t) ? undefined : t;
    },
    getTypeAtLocation: safeGetTypeAtLocation,
    getTypeFromTypeNode: safeGetTypeFromTypeNode,
    getNonNullableType: (t) => checker.getNonNullableType(t) ?? t,
    getDeclaredTargetType,
    getPropertyOfType,
    getTargetPropertyTypes: (t, name) => getTargetPropertyTypes(t, name),
    getTargetComputedPropertyTypes: (t, k) => getTargetComputedPropertyTypes(t, k),
    getTargetArrayElementTypes,
    getTupleTrailingCount,
    getTargetTrailingElementTypes,
    getArrayElementType,
    getIterableElementTypes,
    getAsyncIterableElementTypes,
    hasIterableAnyOutsideIndices: (t, startIdx, excluded) =>
      hasIterableAnyOutsideIndices(t, startIdx, excluded),
    getStaticPropertyKey,
    getExternalPropertyTypes: (t, name, sf) => getExternalPropertyTypes(t, name, sf),
    getExternalComputedPropertyTypes: (t, k, sf) => getExternalComputedPropertyTypes(t, k, sf),
    hasExternalAnyOutsideKeys: (t, keys, sf) => hasExternalAnyOutsideKeys(t, keys, sf),
    getResolvedCallSourcePath(callNode) {
      return checker.getResolvedSignature(callNode)?.declaration?.path;
    },
    getResolvedCallDeclaration(callNode) {
      return checker.getResolvedSignature(callNode)?.declaration?.resolve();
    },
    getResolvedPropertyDeclarations(paNode) {
      const sym = checker.getSymbolAtLocation(paNode.name);
      if (!sym) return [];
      const resolved = resolveAliased(sym);
      const out: Node[] = [];
      for (const dh of resolved.declarations) {
        const node = dh.resolve();
        if (node) out.push(node);
      }
      return out;
    },
    getResolvedSymbolDeclarations(node) {
      const sym = checker.getSymbolAtLocation(node);
      if (!sym) return [];
      const resolved = resolveAliased(sym);
      const out: Node[] = [];
      for (const dh of resolved.declarations) {
        const decl = dh.resolve();
        if (decl) out.push(decl);
      }
      return out;
    },
    getImplementationDeclaration,
    getFreshBuiltinContainerTarget(callOrNew, targetType, unwrapSourcePromise) {
      const nn = checker.getNonNullableType(targetType) ?? targetType;
      if (callOrNew.kind === SyntaxKind.CallExpression) {
        const callee = callOrNew.expression;
        if (
          callee.kind === SyntaxKind.PropertyAccessExpression &&
          (callee as ast.PropertyAccessExpression).name.text === "resolve"
        ) {
          const sigDecl = checker.getResolvedSignature(callOrNew)?.declaration;
          if (sigDecl && isFromDefaultLibrary(sigDecl)) {
            const ret = safeGetTypeAtLocation(callOrNew);
            if (ret && isPromiseType(ret)) {
              if (unwrapSourcePromise) return { kind: "promise", target: nn };
              if (nn.isTypeReference()) {
                const tSym = nn.getTarget().getSymbol() ?? nn.getSymbol();
                if (isBuiltinPromiseSymbol(tSym)) {
                  const inner = safeGetTypeArguments(nn)[0];
                  if (inner) return { kind: "promise", target: inner };
                }
              }
            }
          }
        }
        return undefined;
      }
      const sigDecl = checker.getResolvedSignature(callOrNew)?.declaration;
      if (!sigDecl || !isFromDefaultLibrary(sigDecl) || !nn.isTypeReference()) return undefined;
      const tSym = nn.getTarget().getSymbol() ?? nn.getSymbol();
      if (!tSym || !isPureDefaultLibrarySymbol(tSym)) return undefined;
      const tArgs = safeGetTypeArguments(nn);
      if (tSym.name === "Map" || tSym.name === "ReadonlyMap") {
        const ret = safeGetTypeAtLocation(callOrNew);
        const rSym = ret?.isTypeReference()
          ? (ret.getTarget().getSymbol() ?? ret.getSymbol())
          : undefined;
        if (rSym?.name === "Map") {
          return {
            kind: "map",
            ...(tArgs[0] ? { keyTarget: tArgs[0] } : {}),
            ...(tArgs[1] ? { valTarget: tArgs[1] } : {}),
          };
        }
      }
      if (tSym.name === "Set" || tSym.name === "ReadonlySet") {
        const ret = safeGetTypeAtLocation(callOrNew);
        const rSym = ret?.isTypeReference()
          ? (ret.getTarget().getSymbol() ?? ret.getSymbol())
          : undefined;
        if (rSym?.name === "Set" && tArgs[0]) {
          return { kind: "set", elemTarget: tArgs[0] };
        }
      }
      return undefined;
    },
    getCallThisTarget,
    getCallArgumentTargets,
    getCallConstraintChecks,
    getClassBaseTypes,
    getFunctionReturnTarget,
    getGeneratorYieldTarget,
    getContextualFunctionTargets,
    getFixedTupleLength(type) {
      const nn = checker.getNonNullableType(type) ?? type;
      const tt = getTupleTarget(nn);
      if (!tt) return undefined;
      return tt.elementFlags.every((f) => (f & (ElementFlags.Rest | ElementFlags.Variadic)) === 0)
        ? tt.elementFlags.length
        : undefined;
    },
    getMatchingUnionTargets(sourceType, targetType) {
      const nn = checker.getNonNullableType(targetType) ?? targetType;
      if (!nn.isUnionType()) return [nn];
      const members = nn.getTypes() ?? [];
      const matching = members.filter((tm) => safeIsAssignableTo(sourceType, tm));
      if (matching.length === 0) return [nn];
      const exact = matching.filter((tm) => safeIsAssignableTo(tm, sourceType));
      return exact.length > 0 ? exact : matching;
    },
    unwrapPromiseType: unwrapPromiseOnce,
    unwrapAwaitedTypes,
    containsMutableArrayOrTuple,
    findMutableVarianceViolation: (s, t, excluded) =>
      findMutableVarianceViolation(s, t, new Set<string>(), excluded),
    isAmbientGlobalSymbol,
    isDeclaredOutsideFile,
    isSymbolDeclaredOnlyInFile,
    isModuleNamespaceType,
    getTriadCoreSymbolKind,
    getTriadCoreMemberKind: (t, m) => getTriadCoreMemberKind(t, m),
    isTriadCoreNamespace,
    isTriadTestType: (t) => isTriadTestType(t),
    isMutatingContractCall: (t, m) => isMutatingContractCall(t, m),
    checkEnsuresPredicateType,
    hasCapabilityMarker: (t) => hasCapabilityMarker(t),
    collectCapabilityNames,
    collectInstanceFieldCapabilities,
    collectFunctionCapabilities,
    isDeterministicType: (t) => isDeterministicType(t),
    isDeterministicFunction,
    getTypeAliasString,
    getConstructorSignatureString,
    getFunctionSignatureCapabilityType,
    getBannedAmbientMemberTypeOwner: (t, m) => getBannedAmbientMemberTypeOwner(t, m),
    getStringLiteralValues: (t) => getStringLiteralValues(t),
    isSafeStrictEqualityPair,
    isPromiseType: (t) => isPromiseType(t),
    isBooleanType: (t) => isBooleanType(t),
    isErrorType: (t) => isErrorType(t),
    isAnyType,
    isUnknownType: (t) => (t.flags & TypeFlags.Unknown) !== 0,
    isEvolvingArrayType,
    containsDirectAny: (t) => containsDirectAny(t),
    containsAnyValue: (t) => containsAnyValue(t),
    typeToString: (t, enclosingDecl) =>
      checker.typeToString(t, enclosingDecl, NodeBuilderFlags.NoTruncation),
    close: onClose,
  };
}

function makeVirtualConfigJson(dir: string, files: ReadonlySet<string>): string {
  const needsFallback = !hasInstalledCore(dir);
  const compilerOptions: Record<string, unknown> = {
    target: "ES2024",
    lib: ["ES2024", "ESNext.Disposable"],
    module: "ESNext",
    moduleResolution: "Bundler",
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    allowImportingTsExtensions: true,
    noEmit: true,
    types: [],
    ...(needsFallback ? { paths: { "@triad/core": [BUNDLED_CORE_ENTRY] } } : {}),
  };
  return JSON.stringify(
    {
      compilerOptions,
      files: [...files].sort(),
    },
    null,
    2,
  );
}

export function createTsSession(cwd?: string): TsHostSession {
  const virtualFiles = new Map<string, string>();
  const fs: FileSystem = {
    readFile(fileName) {
      return virtualFiles.get(resolve(fileName));
    },
    fileExists(fileName) {
      return virtualFiles.has(resolve(fileName)) ? true : undefined;
    },
  };

  let api: API | undefined;
  let snap: Snapshot | undefined;
  let startupMs = 0;
  let snapshotMs = 0;
  const openedRealProjects = new Set<string>();
  const virtualByDir = new Map<string, { configPath: string; files: Set<string> }>();

  const ensureApi = (): API => {
    if (!api) {
      const t0 = performance.now();
      api = new API({ cwd: cwd ? resolve(cwd) : process.cwd(), fs });
      startupMs = performance.now() - t0;
    }
    return api;
  };

  const applySnapshotUpdate = (params: Parameters<API["updateSnapshot"]>[0]): Snapshot => {
    const client = ensureApi();
    const prev = snap;
    const t0 = performance.now();
    const next = client.updateSnapshot(params);
    snapshotMs = performance.now() - t0;
    snap = next;
    prev?.dispose();
    return next;
  };

  return {
    openForFiles(filePaths, explicitTsconfig) {
      const absFiles = filePaths.map((f) => resolve(f));
      const absExplicit = explicitTsconfig ? resolve(explicitTsconfig) : undefined;

      const candidateConfigByFile = new Map<string, string | undefined>();
      const neededRealConfigs = new Set<string>();
      for (const absFile of absFiles) {
        const cfg = absExplicit ?? findNearestTsconfig(dirname(absFile));
        candidateConfigByFile.set(absFile, cfg);
        if (cfg && !openedRealProjects.has(cfg)) {
          neededRealConfigs.add(cfg);
        }
      }

      if (neededRealConfigs.size > 0 || !snap) {
        applySnapshotUpdate(
          neededRealConfigs.size > 0 ? { openProjects: [...neededRealConfigs] } : {},
        );
        for (const cfg of neededRealConfigs) {
          openedRealProjects.add(cfg);
        }
      }

      const assignedConfigByFile = new Map<string, string>();
      const neededVirtualByDir = new Map<string, Set<string>>();

      for (const absFile of absFiles) {
        const realCfg = candidateConfigByFile.get(absFile);
        if (realCfg) {
          const project = snap?.getProject(realCfg);
          if (project?.program.getSourceFile(absFile)) {
            assignedConfigByFile.set(absFile, realCfg);
            continue;
          }
          if (absExplicit) {
            throw new Error(`ts-host: source file not found in project: ${absFile}`);
          }
        }
        const dir = dirname(absFile);
        let dirSet = neededVirtualByDir.get(dir);
        if (!dirSet) {
          dirSet = new Set<string>();
          neededVirtualByDir.set(dir, dirSet);
        }
        dirSet.add(absFile);
      }

      const openVirtual: string[] = [];
      const changedVirtual: string[] = [];

      for (const [dir, dirFiles] of neededVirtualByDir) {
        let entry = virtualByDir.get(dir);
        const isNew = !entry;
        if (!entry) {
          entry = {
            configPath: join(dir, ".triad.virtual.tsconfig.json"),
            files: new Set<string>(),
          };
          virtualByDir.set(dir, entry);
        }
        let modified = isNew;
        for (const f of dirFiles) {
          if (!entry.files.has(f)) {
            entry.files.add(f);
            modified = true;
          }
          assignedConfigByFile.set(f, entry.configPath);
        }
        if (modified) {
          virtualFiles.set(entry.configPath, makeVirtualConfigJson(dir, entry.files));
          if (isNew) {
            openVirtual.push(entry.configPath);
          } else {
            changedVirtual.push(entry.configPath);
          }
        }
      }

      if (openVirtual.length > 0 || changedVirtual.length > 0) {
        applySnapshotUpdate({
          ...(openVirtual.length > 0 ? { openProjects: openVirtual } : {}),
          ...(changedVirtual.length > 0 ? { fileChanges: { changed: changedVirtual } } : {}),
        });
      }

      const currentSnap = snap!;
      const hostsByFile = new Map<string, TsProjectHost>();
      const projectHosts = new Map<string, TsProjectHost>();
      const configDiagnostics: Diagnostic[] = [];
      const validatedConfigs = new Set<string>();

      for (const absFile of absFiles) {
        const cfgPath = assignedConfigByFile.get(absFile)!;
        const project = currentSnap.getProject(cfgPath);
        if (!project) {
          throw new Error(`ts-host: failed to load project for ${cfgPath}`);
        }
        if (!validatedConfigs.has(cfgPath)) {
          validatedConfigs.add(cfgPath);
          if (!virtualFiles.has(cfgPath)) {
            configDiagnostics.push(...validateTsConfig(cfgPath, project.compilerOptions));
          }
        }
        let host = projectHosts.get(cfgPath);
        if (!host) {
          host = buildProjectHost(project, { startupMs, snapshotMs }, () => {});
          projectHosts.set(cfgPath, host);
        }
        hostsByFile.set(absFile, host);
      }

      return { hostsByFile, configDiagnostics };
    },

    invalidateFiles(filePaths) {
      if (!api || filePaths.length === 0) return;
      api.clearSourceFileCache();
      applySnapshotUpdate({
        fileChanges: { changed: filePaths.map((p) => resolve(p)) },
      });
    },

    close() {
      snap?.dispose();
      snap = undefined;
      api?.close();
      api = undefined;
      openedRealProjects.clear();
      virtualByDir.clear();
      virtualFiles.clear();
    },
  };
}

export function openTsProject(tsconfigPath: string): TsProjectHost {
  const absConfig = resolve(tsconfigPath);
  const t0 = performance.now();
  const api = new API({ cwd: dirname(absConfig) });
  const t1 = performance.now();
  const snap = api.updateSnapshot({ openProjects: [absConfig] });
  const t2 = performance.now();

  const project = snap.getProject(absConfig) ?? snap.getProjects()[0];
  if (!project) {
    snap.dispose();
    api.close();
    throw new Error(`ts-host: failed to load project for ${absConfig}`);
  }
  return buildProjectHost(
    project,
    { startupMs: t1 - t0, snapshotMs: t2 - t1 },
    () => {
      snap.dispose();
      api.close();
    },
  );
}
