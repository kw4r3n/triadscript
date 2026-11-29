// The ONLY module importing typescript/unstable/*. Thin, cached tsgo adapter with zero domain dependencies.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { safeRealpath } from "./build-cache.ts";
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
  type TupleType,
  type Type,
  type TypeReference,
} from "typescript/unstable/sync";
import { NodeFlags, SyntaxKind, isTypeNode, type Node, type SourceFile } from "typescript/unstable/ast";
import type * as ast from "typescript/unstable/ast";
import type { FileSystem } from "typescript/unstable/fs";
import type { Diagnostic, Range } from "./diagnostics.ts";

export {
  ElementFlags,
  NodeBuilderFlags,
  NodeFlags,
  ObjectFlags,
  SignatureKind,
  SymbolFlags,
  SyntaxKind,
  TypeFlags,
  isErrorType,
  isTypeNode,
};
export type * as ts from "typescript/unstable/ast";
export type {
  Node,
  Signature,
  SourceFile,
  TsSymbol,
  TupleType,
  Type,
  TypeReference,
};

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

export { safeRealpath };

/** Returns the target symbol of a TypeReference (falling back to the type's own symbol). */
export function getOwnerSymbol(type: Type): TsSymbol | undefined {
  return type.isTypeReference()
    ? (type.getTarget().getSymbol() ?? type.getSymbol())
    : type.getSymbol();
}

// tsgo internal CheckFlags bitmasks (isolated in ts-host.ts).
const CHECK_FLAGS_READONLY = 1 << 3;
const CHECK_FLAGS_SYNTHETIC = (1 << 1) | (1 << 2);
const CHECK_FLAGS_MAPPED = 1 << 18;

/** Inspects tsgo internal CheckFlags for readonly status on mapped/synthetic property symbols. */
export function getPropertyReadonlyFlag(prop: TsSymbol): boolean | undefined {
  if ((prop.checkFlags & CHECK_FLAGS_READONLY) !== 0) return true;
  if ((prop.checkFlags & (CHECK_FLAGS_MAPPED | CHECK_FLAGS_SYNTHETIC)) !== 0) return false;
  return undefined;
}

export function isInsideNodeModules(p: string): boolean {
  return /(?:^|[\\/])node_modules(?:[\\/]|$)/.test(p);
}

export const BUNDLED_CORE_ENTRY = safeRealpath(
  resolve(fileURLToPath(new URL("../../core/src/index.ts", import.meta.url))),
);

export const BUNDLED_CORE_INTERNAL_ENTRY = safeRealpath(
  resolve(fileURLToPath(new URL("../../core/src/internal.ts", import.meta.url))),
);

const MAX_CORE_PATH_CACHE = 4096;

function checkIsTriadCorePath(filePath: string, cache: Map<string, boolean>): boolean {
  const real = safeRealpath(filePath);
  const cached = cache.get(real);
  if (cached !== undefined) return cached;
  let found = false;
  if (real === BUNDLED_CORE_ENTRY || real === BUNDLED_CORE_INTERNAL_ENTRY) {
    found = true;
  } else {
    let cur = dirname(real);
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
  }
  if (cache.size >= MAX_CORE_PATH_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(real, found);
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
function resolvePackageExportsTarget(exportsField: unknown, subPath: string): string | undefined {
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

const isExistingFile = (p: string): boolean => existsSync(p) && statSync(p).isFile();

/**
 * Resolves a package entry file inside `pkgDir` for `subPath` (default `"."`).
 * Respects Node ESM `exports` encapsulation: when `pkg.exports` is defined, never falls back to `module`/`main`.
 */
export function resolvePackageEntryFile(
  pkgDir: string,
  subPath = ".",
  fallbacks?: readonly string[],
): string | undefined {
  const pkgJsonPath = join(pkgDir, "package.json");
  let pkg: { exports?: unknown; module?: unknown; main?: unknown } | undefined;
  if (existsSync(pkgJsonPath)) {
    try {
      pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
        exports?: unknown;
        module?: unknown;
        main?: unknown;
      };
    } catch {
      pkg = undefined;
    }
  }
  if (pkg && pkg.exports !== undefined) {
    const target = resolvePackageExportsTarget(pkg.exports, subPath);
    if (target) {
      const abs = resolve(pkgDir, target);
      if (isExistingFile(abs)) return safeRealpath(abs);
    }
    return undefined;
  }
  if (subPath === ".") {
    const cands = [
      ...(typeof pkg?.module === "string" ? [pkg.module] : []),
      ...(typeof pkg?.main === "string" ? [pkg.main] : []),
      ...(fallbacks ?? ["index.mjs", "index.js"]),
    ];
    for (const rel of cands) {
      const abs = resolve(pkgDir, rel);
      if (isExistingFile(abs)) return safeRealpath(abs);
    }
    return undefined;
  }
  const relBase = resolve(pkgDir, subPath);
  for (const cand of [
    relBase,
    `${relBase}.mjs`,
    `${relBase}.js`,
    join(relBase, "index.mjs"),
    join(relBase, "index.js"),
    ...(fallbacks ?? []).map((rel) => resolve(pkgDir, rel)),
  ]) {
    if (isExistingFile(cand)) return safeRealpath(cand);
  }
  return undefined;
}

const CORE_ROOT_FALLBACKS = ["src/index.ts", "dist/index.js", "index.mjs", "index.js", "index.ts"];
const CORE_INTERNAL_FALLBACKS = [
  "src/internal.ts",
  "dist/internal.js",
  "internal.mjs",
  "internal.js",
  "internal.ts",
];

function findInstalledCoreSubpathEntry(
  startDir: string,
  subpath: "." | "./internal",
  fallbacks: readonly string[],
): string | undefined {
  let cur = resolve(startDir);
  while (true) {
    const pkgDir = join(cur, "node_modules", "@triad", "core");
    if (existsSync(pkgDir)) {
      const hit = resolvePackageEntryFile(pkgDir, subpath, fallbacks);
      if (hit) return hit;
    }
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

/** Resolves project-installed `node_modules/@triad/core` first, falling back to compiler-bundled `@triad/core`. */
export function resolveTriadCoreEntry(fromDir: string): string {
  return findInstalledCoreSubpathEntry(fromDir, ".", CORE_ROOT_FALLBACKS) ?? BUNDLED_CORE_ENTRY;
}

/** Resolves project-installed `node_modules/@triad/core/internal` first, falling back to compiler-bundled `@triad/core/internal`. */
export function resolveTriadCoreInternalEntry(fromDir: string): string {
  return (
    findInstalledCoreSubpathEntry(fromDir, "./internal", CORE_INTERNAL_FALLBACKS) ??
    BUNDLED_CORE_INTERNAL_ENTRY
  );
}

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

/** Thin tsgo project adapter shared across managed overlay, query, emit, and strict/rt frontends. */
export interface TsProjectHost {
  readonly timings: HostTimings;
  readonly checker: Checker;
  readonly emitter: Project["emitter"];
  getSourceFile(filePath: string): SourceFile | undefined;
  getAmbientCDeclFiles(): readonly SourceFile[];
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
  isFromDefaultLibrary(
    nodeHandle: { path: TsSymbol["declarations"][number]["path"] } | undefined,
  ): boolean;
  isPureDefaultLibrarySymbol(sym: TsSymbol | undefined): boolean;
  hasDefaultLibraryDeclaration(sym: TsSymbol | undefined): boolean;
  isTriadCorePath(filePath: string): boolean;
  isErrorType(t: Type): boolean;
  isAnyType(t: Type): boolean;
  isUnknownType(t: Type): boolean;
  isEvolvingArrayType(t: Type): boolean;
  getTupleTarget(type: Type): TupleType | undefined;
  getSymbolAtLocation(node: Node): TsSymbol | undefined;
  getShorthandValueSymbol(node: Node): TsSymbol | undefined;
  getDeclaredSymbolType(sym: TsSymbol): Type | undefined;
  getDeclaredTypeOfNode(node: Node): Type | undefined;
  getTypeAtLocation(node: Node): Type | undefined;
  getTypeFromTypeNode(node: ast.TypeNode): Type | undefined;
  getNonNullableType(type: Type): Type;
  getTypeArguments(type: TypeReference): readonly (Type | undefined)[];
  isAssignableTo(source: Type, target: Type): boolean;
  resolveAliased(sym: TsSymbol): TsSymbol;
  getPropertyOfType(type: Type, name: string): TsSymbol | undefined;
  getResolvedCallSourcePath(callNode: Node): string | undefined;
  typeToString(type: Type, enclosingDecl?: Node): string;
  makeCachedTypePredicate(
    evalRoot: (root: Type, seen: Set<number>, cache: Map<number, boolean>) => boolean,
  ): (type: Type) => boolean;
  close(): void;
}

export interface OpenedProjectFiles {
  readonly hostsByFile: ReadonlyMap<string, TsProjectHost>;
  readonly configDiagnostics: readonly Diagnostic[];
  readonly configDiagnosticsByFile: ReadonlyMap<string, readonly Diagnostic[]>;
}

export interface TsHostSession {
  openForFiles(filePaths: readonly string[], explicitTsconfig?: string): OpenedProjectFiles;
  invalidateFiles(filePaths: readonly string[]): void;
  setOverlays(overlays: ReadonlyMap<string, string>): void;
  clearOverlays(paths?: Iterable<string>): void;
  hasOverlay(filePath: string): boolean;
  readOverlay(filePath: string): string | undefined;
  getLoadedFiles(): readonly string[];
  close(): void;
}

function findNearestTsconfig(
  startDir: string,
  fileExistsFn: (p: string) => boolean,
): string | undefined {
  let cur = safeRealpath(startDir);
  while (true) {
    if (isInsideNodeModules(cur)) return undefined;
    const candidate = join(cur, "tsconfig.json");
    if (fileExistsFn(candidate)) return safeRealpath(candidate);
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

function hasInstalledCore(startDir: string): boolean {
  return findInstalledCoreSubpathEntry(startDir, ".", CORE_ROOT_FALLBACKS) !== undefined;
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

const DISPOSABLE_LIBS = new Set([
  "lib.esnext.disposable.d.ts",
  "lib.esnext.d.ts",
  "lib.esnext.full.d.ts",
  "esnext.disposable",
  "esnext",
  "esnext.full",
]);

function hasDisposableLib(opts: CompilerOptions): boolean {
  if (opts.noLib === true) return false;
  if (Array.isArray(opts.lib)) {
    return opts.lib.some((entry) => DISPOSABLE_LIBS.has(entry.toLowerCase()));
  }
  return opts.target === 99; // ScriptTarget.ESNext / Latest
}

function validateTsConfig(
  tsconfigPath: string,
  opts: CompilerOptions,
  configText?: string,
): Diagnostic[] {
  const diags: Diagnostic[] = [];
  let text = configText;
  if (text === undefined) {
    try {
      text = readFileSync(tsconfigPath, "utf8");
    } catch {
      text = undefined;
    }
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
    pushOpt("strict", 'tsconfig.json must set "strict": true for TriadScript soundness');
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
      'tsconfig.json must set "noUncheckedIndexedAccess": true for TriadScript soundness',
    );
  }
  if (opts.exactOptionalPropertyTypes !== true) {
    pushOpt(
      "exactOptionalPropertyTypes",
      'tsconfig.json must set "exactOptionalPropertyTypes": true for TriadScript soundness',
    );
  }
  if (!Array.isArray(opts.types) || opts.types.length !== 0) {
    pushOpt(
      "types",
      'tsconfig.json must explicitly set "types": [] to prevent silent ambient globals',
    );
  }
  if (!hasDisposableLib(opts)) {
    pushOpt(
      "lib",
      'tsconfig.json must include "ESNext.Disposable" in "lib" (or set "target": "ESNext" without overriding "lib") for Disposable / Symbol.dispose compatibility',
    );
  }
  return diags;
}

const MAYBE_NULLABLE_MASK =
  TypeFlags.Nullable |
  TypeFlags.UnionOrIntersection |
  TypeFlags.Instantiable |
  TypeFlags.Unknown |
  TypeFlags.Void;

function buildProjectHost(
  project: Project,
  timingsRef: { current: HostTimings },
  onClose: () => void,
  isActive: () => boolean = () => true,
  corePathCache = new Map<string, boolean>(),
): TsProjectHost {
  const program: Program = project.program;
  const checker: Checker = project.checker;
  const emitter = project.emitter;

  const assertActive = (): void => {
    if (!isActive()) {
      throw new Error("ts-host: TsProjectHost has been invalidated by a snapshot update or session close");
    }
  };

  const typeAtLocCache = new Map<Node, Type | undefined>();
  const symAtLocCache = new Map<Node, TsSymbol | undefined>();
  const typeFromNodeCache = new Map<ast.TypeNode, Type | undefined>();
  const nonNullableCache = new Map<number, Type>();
  const propOfTypeCache = new Map<number, Map<string, TsSymbol | undefined>>();
  const aliasedSymCache = new Map<number, TsSymbol>();
  const symTypeCache = new Map<number, Type | undefined>();
  const typeArgsCache = new Map<number, readonly (Type | undefined)[]>();

  const resolveProgramFile = (filePath: string): string => {
    const real = safeRealpath(filePath);
    if (program.getSourceFile(real)) return real;
    return resolve(filePath);
  };

  const isFromDefaultLibrary = (
    nodeHandle: { path: TsSymbol["declarations"][number]["path"] } | undefined,
  ): boolean => {
    assertActive();
    if (!nodeHandle) return false;
    return program.getSourceFileMetadataByPath(nodeHandle.path)?.isDefaultLibrary === true;
  };

  const isPureDefaultLibrarySymbol = (sym: TsSymbol | undefined): boolean => {
    assertActive();
    if (!sym || sym.declarations.length === 0) return false;
    return sym.declarations.every((d) => isFromDefaultLibrary(d));
  };

  const hasDefaultLibraryDeclaration = (sym: TsSymbol | undefined): boolean => {
    assertActive();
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

  const getDeclaredSymbolType = (sym: TsSymbol): Type | undefined => {
    assertActive();
    if (symTypeCache.has(sym.id)) return symTypeCache.get(sym.id);
    let res: Type | undefined;
    try {
      res = checker.getTypeOfSymbol(sym);
    } catch (err) {
      if (isTsgoEmptyTuplePanic(err)) res = undefined;
      else throw err;
    }
    symTypeCache.set(sym.id, res);
    return res;
  };

  const getNonNullableType = (t: Type): Type => {
    assertActive();
    if ((t.flags & MAYBE_NULLABLE_MASK) === 0) return t;
    const hit = nonNullableCache.get(t.id);
    if (hit !== undefined) return hit;
    const nn = checker.getNonNullableType(t) ?? t;
    nonNullableCache.set(t.id, nn);
    return nn;
  };

  const getPropertyOfType = (type: Type, name: string): TsSymbol | undefined => {
    assertActive();
    const nn = getNonNullableType(type);
    let byName = propOfTypeCache.get(nn.id);
    if (byName && byName.has(name)) return byName.get(name);
    const sym = checker.getPropertyOfType(nn, name);
    if (!byName) {
      byName = new Map<string, TsSymbol | undefined>();
      propOfTypeCache.set(nn.id, byName);
    }
    byName.set(name, sym);
    return sym;
  };

  const getTypeArguments = (type: TypeReference): readonly (Type | undefined)[] => {
    assertActive();
    const hit = typeArgsCache.get(type.id);
    if (hit !== undefined) return hit;
    let res: readonly (Type | undefined)[];
    try {
      res = checker.getTypeArguments(type);
    } catch (err) {
      if (!isTsgoEmptyTuplePanic(err)) throw err;
      const tupleTarget = getTupleTarget(type);
      const flags = tupleTarget?.elementFlags;
      if (!flags) {
        res = [];
      } else {
        res = flags.map((_, i) => {
          const sym = getPropertyOfType(type, String(i));
          return sym ? getDeclaredSymbolType(sym) : undefined;
        });
      }
    }
    typeArgsCache.set(type.id, res);
    return res;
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

  const getTypeAtLocation = (node: Node): Type | undefined => {
    assertActive();
    if (typeAtLocCache.has(node)) return typeAtLocCache.get(node);
    let res: Type | undefined;
    try {
      res = checker.getTypeAtLocation(node);
    } catch (err) {
      if (isTsgoEmptyTuplePanic(err)) res = undefined;
      else throw err;
    }
    typeAtLocCache.set(node, res);
    return res;
  };

  const getSymbolAtLocation = (node: Node): TsSymbol | undefined => {
    assertActive();
    if (symAtLocCache.has(node)) return symAtLocCache.get(node);
    const res = checker.getSymbolAtLocation(node);
    symAtLocCache.set(node, res);
    return res;
  };

  const getTypeFromTypeNode = (node: ast.TypeNode): Type | undefined => {
    assertActive();
    if (typeFromNodeCache.has(node)) return typeFromNodeCache.get(node);
    let res: Type | undefined;
    try {
      res = checker.getTypeFromTypeNode(node);
    } catch (err) {
      if (isTsgoEmptyTuplePanic(err)) res = undefined;
      else throw err;
    }
    typeFromNodeCache.set(node, res);
    return res;
  };

  const isAssignableTo = (source: Type, target: Type): boolean => {
    assertActive();
    try {
      return checker.isTypeAssignableTo(source, target);
    } catch (err) {
      if (isTsgoEmptyTuplePanic(err)) return false;
      throw err;
    }
  };

  // Cycle-safe top-level type.id cache: recursive calls may read completed root entries,
  // but only the outermost root call writes to the cache so cycle back-edges never pollute it.
  const makeCachedTypePredicate = (
    evalRoot: (
      root: Type,
      seen: Set<number>,
      cache: Map<number, boolean>,
    ) => boolean,
  ): ((type: Type) => boolean) => {
    assertActive();
    const cache = new Map<number, boolean>();
    return (root: Type): boolean => {
      assertActive();
      const hit = cache.get(root.id);
      if (hit !== undefined) return hit;
      const res = evalRoot(root, new Set<number>(), cache);
      cache.set(root.id, res);
      return res;
    };
  };

  const resolveAliased = (sym: TsSymbol): TsSymbol => {
    assertActive();
    if ((sym.flags & SymbolFlags.Alias) === 0) return sym;
    const hit = aliasedSymCache.get(sym.id);
    if (hit !== undefined) return hit;
    const aliased = checker.getAliasedSymbol(sym);
    const resolved = checker.isUnknownSymbol(aliased) ? sym : aliased;
    aliasedSymCache.set(sym.id, resolved);
    return resolved;
  };

  return {
    get timings() {
      return timingsRef.current;
    },
    get checker() {
      assertActive();
      return checker;
    },
    get emitter() {
      assertActive();
      return emitter;
    },
    getSourceFile(filePath) {
      assertActive();
      return program.getSourceFile(safeRealpath(filePath)) ?? program.getSourceFile(resolve(filePath));
    },
    getAmbientCDeclFiles() {
      assertActive();
      const out: SourceFile[] = [];
      for (const name of program.getSourceFileNames()) {
        if (!name.toLowerCase().endsWith(".c.d.ts")) continue;
        const sf = program.getSourceFile(name);
        if (sf) out.push(sf);
      }
      return out;
    },
    getSyntacticDiagnostics(filePath) {
      assertActive();
      return program.getSyntacticDiagnostics(resolveProgramFile(filePath)).map((d) => ({
        pos: d.pos,
        end: d.end,
        code: d.code,
        text: d.text,
      }));
    },
    getSemanticDiagnostics(filePath) {
      assertActive();
      const s0 = performance.now();
      const raw = program.getSemanticDiagnostics(resolveProgramFile(filePath));
      const s1 = performance.now();
      return {
        diags: raw.map((d) => ({ pos: d.pos, end: d.end, code: d.code, text: d.text })),
        elapsedMs: s1 - s0,
      };
    },
    batchGetTypes(nodes) {
      assertActive();
      if (nodes.length === 0) return { types: [], elapsedMs: 0 };
      const missing: Node[] = [];
      const seenMissing = new Set<Node>();
      for (const n of nodes) {
        if (!typeAtLocCache.has(n) && !seenMissing.has(n)) {
          seenMissing.add(n);
          missing.push(n);
        }
      }
      let elapsedMs = 0;
      if (missing.length > 0) {
        const b0 = performance.now();
        const fetched = fetchTypesResilient(missing);
        elapsedMs = performance.now() - b0;
        for (let i = 0; i < missing.length; i++) {
          typeAtLocCache.set(missing[i]!, fetched[i]);
        }
      }
      return { types: nodes.map((n) => typeAtLocCache.get(n)), elapsedMs };
    },
    batchGetSymbols(nodes) {
      assertActive();
      if (nodes.length === 0) return { symbols: [], elapsedMs: 0 };
      const missing: Node[] = [];
      const seenMissing = new Set<Node>();
      for (const n of nodes) {
        if (!symAtLocCache.has(n) && !seenMissing.has(n)) {
          seenMissing.add(n);
          missing.push(n);
        }
      }
      let elapsedMs = 0;
      if (missing.length > 0) {
        const b0 = performance.now();
        const fetched = checker.getSymbolAtLocation(missing);
        elapsedMs = performance.now() - b0;
        for (let i = 0; i < missing.length; i++) {
          symAtLocCache.set(missing[i]!, fetched[i]);
        }
      }
      return { symbols: nodes.map((n) => symAtLocCache.get(n)), elapsedMs };
    },
    isFromDefaultLibrary,
    isPureDefaultLibrarySymbol,
    hasDefaultLibraryDeclaration,
    isTriadCorePath: (p) => checkIsTriadCorePath(p, corePathCache),
    isErrorType: (t) => isErrorType(t),
    isAnyType,
    isUnknownType: (t) => (t.flags & TypeFlags.Unknown) !== 0,
    isEvolvingArrayType,
    getTupleTarget,
    getSymbolAtLocation,
    getShorthandValueSymbol: (node) => {
      assertActive();
      return checker.getShorthandAssignmentValueSymbol(node);
    },
    getDeclaredSymbolType,
    getDeclaredTypeOfNode(node) {
      assertActive();
      const sym = getSymbolAtLocation(node);
      if (!sym) return undefined;
      const t = checker.getDeclaredTypeOfSymbol(sym);
      return isErrorType(t) ? undefined : t;
    },
    getTypeAtLocation,
    getTypeFromTypeNode,
    getNonNullableType,
    getTypeArguments,
    isAssignableTo,
    resolveAliased,
    getPropertyOfType,
    getResolvedCallSourcePath: (callNode) => {
      assertActive();
      return checker.getResolvedSignature(callNode)?.declaration?.path;
    },
    typeToString: (t, enclosingDecl) => {
      assertActive();
      return checker.typeToString(t, enclosingDecl, NodeBuilderFlags.NoTruncation);
    },
    makeCachedTypePredicate,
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

export const REL_IMPORT_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[^"'`]*?\s+from\s+)?["'](\.\.?\/[^"'`]+)["']|\bimport\s*\(\s*["'](\.\.?\/[^"'`]+)["']\s*\)/g;

export function relativeImportCandidates(fromDir: string, spec: string): string[] {
  const base = resolve(fromDir, spec);
  return [
    base,
    ...(spec.endsWith(".js") || spec.endsWith(".mjs") ? [base.replace(/\.(?:m?js)$/, ".ts")] : []),
    `${base}.ts`,
    join(base, "index.ts"),
    `${base}.d.ts`,
  ];
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

interface VirtualDiscoveryFs {
  readonly readText: (p: string) => string | undefined;
  readonly fileExists: (p: string) => boolean;
  readonly listDirFiles: (dir: string) => readonly string[];
}

/** Discovers all `*.c.d.ts` ambient C declaration files across `rootFiles`' local relative-import graph directories. */
function discoverVirtualCDeclFiles(
  rootFiles: Iterable<string>,
  fsOps: VirtualDiscoveryFs,
): Set<string> {
  const dirs = new Set<string>();
  const visitedTs = new Set<string>();
  const queue: string[] = [];
  for (const f of rootFiles) {
    const canon = safeRealpath(f);
    dirs.add(dirname(canon));
    if (!visitedTs.has(canon) && !canon.toLowerCase().endsWith(".d.ts")) {
      visitedTs.add(canon);
      queue.push(canon);
    }
  }
  while (queue.length > 0) {
    const cur = queue.pop()!;
    const src = fsOps.readText(cur);
    if (src === undefined) continue;
    const curDir = dirname(cur);
    REL_IMPORT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = REL_IMPORT_RE.exec(src)) !== null) {
      const spec = m[1] ?? m[2];
      if (!spec) continue;
      for (const c of relativeImportCandidates(curDir, spec)) {
        if (!fsOps.fileExists(c)) continue;
        const real = safeRealpath(c);
        dirs.add(dirname(real));
        if (!visitedTs.has(real) && !real.toLowerCase().endsWith(".d.ts")) {
          visitedTs.add(real);
          queue.push(real);
        }
        break;
      }
    }
  }
  const cdecls = new Set<string>();
  for (const d of dirs) {
    for (const full of fsOps.listDirFiles(d)) {
      if (full.toLowerCase().endsWith(".c.d.ts")) {
        cdecls.add(safeRealpath(full));
      }
    }
  }
  return cdecls;
}

export function createTsSession(cwd?: string): TsHostSession {
  // Keep user overlays strictly separate from `virtualFiles` (`.triad.virtual.tsconfig.json`)
  // so overlaid `tsconfig.json` files still undergo `validateTsConfig` (`E7003`).
  const virtualFiles = new Map<string, string>();
  const userOverlays = new Map<string, string>();
  const corePathCache = new Map<string, boolean>();

  const prefixOfDir = (canonDir: string): string =>
    canonDir.endsWith(sep) ? canonDir : `${canonDir}${sep}`;

  const readOverlayFile = (p: string): string | undefined => {
    const canon = safeRealpath(p);
    const overlaid = userOverlays.get(canon);
    if (overlaid !== undefined) return overlaid;
    try {
      return readFileSync(canon, "utf8");
    } catch {
      return undefined;
    }
  };

  const overlayFileExists = (p: string): boolean => {
    const canon = safeRealpath(p);
    if (userOverlays.has(canon)) return true;
    try {
      return existsSync(canon) && statSync(canon).isFile();
    } catch {
      return false;
    }
  };

  const listOverlayDirFiles = (dir: string): string[] => {
    const canonDir = safeRealpath(dir);
    const out = new Set<string>();
    try {
      for (const ent of readdirSync(canonDir)) {
        const full = join(canonDir, ent);
        try {
          if (statSync(full).isFile()) out.add(safeRealpath(full));
        } catch {
          // ignore transient fs errors
        }
      }
    } catch {
      // ignore non-existent dir on disk (may have overlay-only files)
    }
    if (userOverlays.size > 0) {
      const prefix = prefixOfDir(canonDir);
      for (const key of userOverlays.keys()) {
        if (key.startsWith(prefix) && key.indexOf(sep, prefix.length) < 0) {
          out.add(key);
        }
      }
    }
    return [...out];
  };

  const virtualFsOps: VirtualDiscoveryFs = {
    readText: readOverlayFile,
    fileExists: overlayFileExists,
    listDirFiles: listOverlayDirFiles,
  };

  const fs: FileSystem = {
    readFile(fileName) {
      if (userOverlays.size > 0) {
        const hit = userOverlays.get(safeRealpath(fileName)) ?? userOverlays.get(resolve(fileName));
        if (hit !== undefined) return hit;
      }
      if (virtualFiles.size > 0) {
        return virtualFiles.get(safeRealpath(fileName)) ?? virtualFiles.get(resolve(fileName));
      }
      return undefined;
    },
    fileExists(fileName) {
      if (userOverlays.size > 0) {
        if (userOverlays.has(safeRealpath(fileName)) || userOverlays.has(resolve(fileName))) {
          return true;
        }
      }
      if (virtualFiles.size > 0) {
        if (virtualFiles.has(safeRealpath(fileName)) || virtualFiles.has(resolve(fileName))) {
          return true;
        }
      }
      return undefined;
    },
    directoryExists(directoryName) {
      if (userOverlays.size === 0) return undefined;
      const prefix = prefixOfDir(safeRealpath(directoryName));
      for (const key of userOverlays.keys()) {
        if (key.startsWith(prefix)) return true;
      }
      return undefined;
    },
    getAccessibleEntries(directoryName) {
      if (userOverlays.size === 0) return undefined;
      const canonDir = safeRealpath(directoryName);
      const prefix = prefixOfDir(canonDir);
      const overlayFiles = new Set<string>();
      const overlayDirs = new Set<string>();
      for (const key of userOverlays.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rel = key.slice(prefix.length);
        const slash = rel.indexOf(sep);
        if (slash < 0) {
          if (rel.length > 0) overlayFiles.add(rel);
        } else if (slash > 0) {
          overlayDirs.add(rel.slice(0, slash));
        }
      }
      if (overlayFiles.size === 0 && overlayDirs.size === 0) return undefined;
      try {
        for (const ent of readdirSync(canonDir, { withFileTypes: true })) {
          if (ent.isFile()) {
            overlayFiles.add(ent.name);
          } else if (ent.isDirectory()) {
            overlayDirs.add(ent.name);
          } else if (ent.isSymbolicLink()) {
            try {
              const st = statSync(join(canonDir, ent.name));
              if (st.isFile()) overlayFiles.add(ent.name);
              else if (st.isDirectory()) overlayDirs.add(ent.name);
            } catch {
              // ignore broken symlinks
            }
          }
        }
      } catch {
        // ignore ENOENT / ENOTDIR for virtual-only directories
      }
      return { files: [...overlayFiles], directories: [...overlayDirs] };
    },
  };

  let api: API | undefined;
  let snap: Snapshot | undefined;
  let pendingStartupMs = 0;
  let snapshotState = { active: true };
  const cachedHostsByCfg = new Map<
    string,
    { readonly host: TsProjectHost; readonly timingsRef: { current: HostTimings } }
  >();
  const openedRealProjects = new Set<string>();
  const excludedFromRealProject = new Map<string, Set<string>>();
  const virtualByDir = new Map<
    string,
    { configPath: string; files: Set<string>; cdecls: Set<string> }
  >();

  const invalidateCurrentSnapshotHosts = (): void => {
    snapshotState.active = false;
    snapshotState = { active: true };
    cachedHostsByCfg.clear();
  };

  const markExcluded = (cfg: string, realFile: string): void => {
    let set = excludedFromRealProject.get(cfg);
    if (!set) {
      set = new Set<string>();
      excludedFromRealProject.set(cfg, set);
    }
    set.add(realFile);
  };

  const ensureApi = (): API => {
    if (!api) {
      const t0 = performance.now();
      api = new API({ cwd: cwd ? safeRealpath(cwd) : process.cwd(), fs });
      pendingStartupMs = performance.now() - t0;
    }
    return api;
  };

  const applySnapshotUpdate = (
    params: Parameters<API["updateSnapshot"]>[0],
  ): { readonly snap: Snapshot; readonly elapsedMs: number } => {
    const client = ensureApi();
    const prev = snap;
    const t0 = performance.now();
    const next = client.updateSnapshot(params);
    const elapsedMs = performance.now() - t0;
    invalidateCurrentSnapshotHosts();
    snap = next;
    prev?.dispose();
    return { snap: next, elapsedMs };
  };

  const applyVirtualFsUpdate = (
    updates: ReadonlyMap<string, string | undefined>,
    params: Parameters<API["updateSnapshot"]>[0],
  ): number => {
    const prevSnapshots: [string, string | undefined][] = [];
    for (const [cfgPath, nextJson] of updates) {
      prevSnapshots.push([cfgPath, virtualFiles.get(cfgPath)]);
      if (nextJson === undefined) virtualFiles.delete(cfgPath);
      else virtualFiles.set(cfgPath, nextJson);
    }
    try {
      return applySnapshotUpdate(params).elapsedMs;
    } catch (err) {
      for (const [cfgPath, prevJson] of prevSnapshots) {
        if (prevJson === undefined) virtualFiles.delete(cfgPath);
        else virtualFiles.set(cfgPath, prevJson);
      }
      throw err;
    }
  };

  const invalidateFilesImpl = (filePaths: readonly string[]): void => {
    if (!api || filePaths.length === 0) return;
    const realPaths = [...new Set(filePaths.map((p) => safeRealpath(p)))];
    const closeProjects: string[] = [];
    const closedRealConfigs: string[] = [];
    const createdFiles: string[] = [];
    const deletedFiles: string[] = [];
    const changedFiles: string[] = [];
    const virtualRemovalsByDir = new Map<string, Set<string>>();

    for (const realPath of realPaths) {
      if (!overlayFileExists(realPath)) {
        deletedFiles.push(realPath);
        if (openedRealProjects.has(realPath)) {
          closeProjects.push(realPath);
          closedRealConfigs.push(realPath);
        } else {
          const vDir = dirname(realPath);
          if (virtualByDir.get(vDir)?.files.has(realPath)) {
            let set = virtualRemovalsByDir.get(vDir);
            if (!set) {
              set = new Set<string>();
              virtualRemovalsByDir.set(vDir, set);
            }
            set.add(realPath);
          }
        }
      } else {
        const isLoaded = [...(snap?.getProjects() ?? [])].some(
          (p) => p.program.getSourceFile(realPath) !== undefined,
        );
        const isJsonInRealProject =
          openedRealProjects.size > 0 && realPath.toLowerCase().endsWith(".json");
        if (
          !openedRealProjects.has(realPath) &&
          !virtualFiles.has(realPath) &&
          !isLoaded &&
          !isJsonInRealProject
        ) {
          createdFiles.push(realPath);
        } else {
          changedFiles.push(realPath);
        }
      }
    }

    const virtualFsUpdates = new Map<string, string | undefined>();
    const nextVirtualEntries = new Map<
      string,
      { configPath: string; files: Set<string>; cdecls: Set<string> } | undefined
    >();
    // Re-scan virtual projects whose root files changed/removed or whose directory tree may have added/removed *.c.d.ts.
    for (const [dir, existing] of virtualByDir) {
      const removed = virtualRemovalsByDir.get(dir);
      const nextFiles = new Set<string>(existing.files);
      let modified = false;
      if (removed) {
        for (const f of removed) {
          if (nextFiles.delete(f)) modified = true;
        }
      }
      const nextCDecls =
        nextFiles.size > 0 ? discoverVirtualCDeclFiles(nextFiles, virtualFsOps) : new Set<string>();
      if (!sameStringSet(existing.cdecls, nextCDecls)) {
        modified = true;
        for (const c of nextCDecls) {
          if (!existing.cdecls.has(c) && !createdFiles.includes(c)) {
            const isLoaded = [...(snap?.getProjects() ?? [])].some(
              (p) => p.program.getSourceFile(c) !== undefined,
            );
            if (!isLoaded) createdFiles.push(c);
          }
        }
      }
      if (!modified) continue;
      if (nextFiles.size === 0) {
        closeProjects.push(existing.configPath);
        deletedFiles.push(existing.configPath);
        virtualFsUpdates.set(existing.configPath, undefined);
        nextVirtualEntries.set(dir, undefined);
      } else {
        changedFiles.push(existing.configPath);
        const allFiles = new Set<string>([...nextFiles, ...nextCDecls]);
        virtualFsUpdates.set(existing.configPath, makeVirtualConfigJson(dir, allFiles));
        nextVirtualEntries.set(dir, { configPath: existing.configPath, files: nextFiles, cdecls: nextCDecls });
      }
    }

    api.clearSourceFileCache();
    const fileChanges: { created?: string[]; changed?: string[]; deleted?: string[] } = {};
    if (createdFiles.length > 0) fileChanges.created = createdFiles;
    if (changedFiles.length > 0) fileChanges.changed = changedFiles;
    if (deletedFiles.length > 0) fileChanges.deleted = deletedFiles;
    applyVirtualFsUpdate(virtualFsUpdates, {
      ...(closeProjects.length > 0 ? { closeProjects } : {}),
      ...(createdFiles.length > 0 || changedFiles.length > 0 || deletedFiles.length > 0
        ? { fileChanges }
        : {}),
    });

    for (const cfg of closedRealConfigs) {
      openedRealProjects.delete(cfg);
      excludedFromRealProject.delete(cfg);
    }
    for (const realPath of realPaths) {
      if (excludedFromRealProject.has(realPath)) {
        excludedFromRealProject.delete(realPath);
      } else {
        for (const set of excludedFromRealProject.values()) {
          set.delete(realPath);
        }
      }
    }
    for (const [dir, nextEntry] of nextVirtualEntries) {
      if (nextEntry === undefined) virtualByDir.delete(dir);
      else virtualByDir.set(dir, nextEntry);
    }
  };

  return {
    openForFiles(filePaths, explicitTsconfig) {
      const normalized = filePaths.map((f) => ({ absFile: resolve(f), realFile: safeRealpath(f) }));
      const absExplicit = explicitTsconfig ? safeRealpath(explicitTsconfig) : undefined;
      let snapshotMs = 0;

      const candidateConfigByReal = new Map<string, string | undefined>();
      const neededRealConfigs = new Set<string>();
      for (const { realFile } of normalized) {
        const cfg = absExplicit ?? findNearestTsconfig(dirname(realFile), overlayFileExists);
        candidateConfigByReal.set(realFile, cfg);
        if (cfg && !openedRealProjects.has(cfg)) {
          neededRealConfigs.add(cfg);
        }
      }

      if (neededRealConfigs.size > 0 || !snap) {
        snapshotMs += applySnapshotUpdate(
          neededRealConfigs.size > 0 ? { openProjects: [...neededRealConfigs] } : {},
        ).elapsedMs;
        for (const cfg of neededRealConfigs) {
          openedRealProjects.add(cfg);
        }
      }

      // If an already-opened real project does not yet contain a newly created file on disk or in overlays,
      // refresh once with `fileChanges.created` unless this file was already recorded as excluded.
      const newlyCreatedForRealProjects = new Set<string>();
      for (const { realFile } of normalized) {
        const realCfg = candidateConfigByReal.get(realFile);
        if (!realCfg || neededRealConfigs.has(realCfg)) continue;
        if (excludedFromRealProject.get(realCfg)?.has(realFile)) continue;
        const project = snap?.getProject(realCfg);
        if (!project?.program.getSourceFile(realFile) && overlayFileExists(realFile)) {
          newlyCreatedForRealProjects.add(realFile);
        }
      }
      if (newlyCreatedForRealProjects.size > 0) {
        api?.clearSourceFileCache();
        snapshotMs += applySnapshotUpdate({
          fileChanges: { created: [...newlyCreatedForRealProjects] },
        }).elapsedMs;
      }

      const assignedConfigByReal = new Map<string, string>();
      const neededVirtualByDir = new Map<string, Set<string>>();
      const promotedFromVirtualByDir = new Map<string, Set<string>>();

      for (const { realFile } of normalized) {
        const realCfg = candidateConfigByReal.get(realFile);
        if (realCfg) {
          const project = snap?.getProject(realCfg);
          if (project?.program.getSourceFile(realFile)) {
            excludedFromRealProject.get(realCfg)?.delete(realFile);
            assignedConfigByReal.set(realFile, realCfg);
            const vDir = dirname(realFile);
            if (virtualByDir.get(vDir)?.files.has(realFile)) {
              let set = promotedFromVirtualByDir.get(vDir);
              if (!set) {
                set = new Set<string>();
                promotedFromVirtualByDir.set(vDir, set);
              }
              set.add(realFile);
            }
            continue;
          }
          if (absExplicit) {
            throw new Error(`ts-host: source file not found in project: ${realFile}`);
          }
          markExcluded(realCfg, realFile);
        }
        const dir = dirname(realFile);
        let dirSet = neededVirtualByDir.get(dir);
        if (!dirSet) {
          dirSet = new Set<string>();
          neededVirtualByDir.set(dir, dirSet);
        }
        dirSet.add(realFile);
      }

      // Compute pending virtual project updates without mutating `virtualByDir` until snapshot succeeds.
      const openVirtual: string[] = [];
      const changedVirtual: string[] = [];
      const closeVirtual: string[] = [];
      const createdCDecls: string[] = [];
      const virtualFsUpdates = new Map<string, string | undefined>();
      const nextVirtualEntries = new Map<
        string,
        { configPath: string; files: Set<string>; cdecls: Set<string> } | undefined
      >();

      const affectedDirs = new Set<string>([
        ...neededVirtualByDir.keys(),
        ...promotedFromVirtualByDir.keys(),
      ]);

      for (const dir of affectedDirs) {
        const existing = virtualByDir.get(dir);
        const added = neededVirtualByDir.get(dir);
        const removed = promotedFromVirtualByDir.get(dir);
        const nextFiles = new Set<string>(existing?.files ?? []);
        let modified = !existing && (added?.size ?? 0) > 0;
        if (removed) {
          for (const f of removed) {
            if (nextFiles.delete(f)) modified = true;
          }
        }
        if (added) {
          for (const f of added) {
            if (!nextFiles.has(f)) {
              nextFiles.add(f);
              modified = true;
            }
          }
        }
        const configPath = existing?.configPath ?? join(dir, ".triad.virtual.tsconfig.json");
        if (added) {
          for (const f of added) {
            assignedConfigByReal.set(f, configPath);
          }
        }
        const nextCDecls =
          nextFiles.size > 0 ? discoverVirtualCDeclFiles(nextFiles, virtualFsOps) : new Set<string>();
        if (!sameStringSet(existing?.cdecls ?? new Set(), nextCDecls)) {
          modified = true;
          for (const c of nextCDecls) {
            if (!existing?.cdecls.has(c)) createdCDecls.push(c);
          }
        }
        if (!modified) continue;
        if (nextFiles.size === 0) {
          if (existing) {
            closeVirtual.push(configPath);
            virtualFsUpdates.set(configPath, undefined);
            nextVirtualEntries.set(dir, undefined);
          }
        } else {
          const allFiles = new Set<string>([...nextFiles, ...nextCDecls]);
          virtualFsUpdates.set(configPath, makeVirtualConfigJson(dir, allFiles));
          nextVirtualEntries.set(dir, { configPath, files: nextFiles, cdecls: nextCDecls });
          if (!existing) openVirtual.push(configPath);
          else changedVirtual.push(configPath);
        }
      }

      if (openVirtual.length > 0 || changedVirtual.length > 0 || closeVirtual.length > 0) {
        api?.clearSourceFileCache();
        const fileChanges: { created?: string[]; changed?: string[]; deleted?: string[] } = {};
        const created = [...openVirtual, ...createdCDecls];
        if (created.length > 0) fileChanges.created = created;
        if (changedVirtual.length > 0) fileChanges.changed = changedVirtual;
        if (closeVirtual.length > 0) fileChanges.deleted = closeVirtual;
        snapshotMs += applyVirtualFsUpdate(virtualFsUpdates, {
          ...(openVirtual.length > 0 ? { openProjects: openVirtual } : {}),
          ...(closeVirtual.length > 0 ? { closeProjects: closeVirtual } : {}),
          fileChanges,
        });
        for (const [dir, nextEntry] of nextVirtualEntries) {
          if (nextEntry === undefined) virtualByDir.delete(dir);
          else virtualByDir.set(dir, nextEntry);
        }
      }

      const currentSnap = snap!;
      const reportStartupMs = pendingStartupMs;
      pendingStartupMs = 0;
      const currentState = snapshotState;
      const hostsByFile = new Map<string, TsProjectHost>();
      const configDiagnostics: Diagnostic[] = [];
      const configDiagsByCfg = new Map<string, readonly Diagnostic[]>();
      const configDiagnosticsByFile = new Map<string, readonly Diagnostic[]>();

      for (const { absFile, realFile } of normalized) {
        const cfgPath = assignedConfigByReal.get(realFile)!;
        const project = currentSnap.getProject(cfgPath);
        if (!project) {
          throw new Error(`ts-host: failed to load project for ${cfgPath}`);
        }
        let cfgDiags = configDiagsByCfg.get(cfgPath);
        if (cfgDiags === undefined) {
          cfgDiags = virtualFiles.has(cfgPath)
            ? []
            : validateTsConfig(cfgPath, project.compilerOptions, readOverlayFile(cfgPath));
          configDiagsByCfg.set(cfgPath, cfgDiags);
          configDiagnostics.push(...cfgDiags);
        }
        configDiagnosticsByFile.set(absFile, cfgDiags);
        let cached = cachedHostsByCfg.get(cfgPath);
        if (!cached) {
          const timingsRef = { current: { startupMs: reportStartupMs, snapshotMs } };
          const host = buildProjectHost(
            project,
            timingsRef,
            () => {},
            () => currentState.active,
            corePathCache,
          );
          cached = { host, timingsRef };
          cachedHostsByCfg.set(cfgPath, cached);
        } else {
          cached.timingsRef.current = { startupMs: reportStartupMs, snapshotMs };
        }
        hostsByFile.set(absFile, cached.host);
      }

      return { hostsByFile, configDiagnostics, configDiagnosticsByFile };
    },

    invalidateFiles: invalidateFilesImpl,

    setOverlays(overlays) {
      const prevByCanon = new Map<string, string | undefined>();
      for (const [rawPath, text] of overlays) {
        const canon = safeRealpath(rawPath);
        if (!prevByCanon.has(canon)) prevByCanon.set(canon, userOverlays.get(canon));
        userOverlays.set(canon, text);
      }
      const changedPaths: string[] = [];
      for (const [canon, prev] of prevByCanon) {
        if (userOverlays.get(canon) !== prev) changedPaths.push(canon);
      }
      if (changedPaths.length === 0 || !api) return;
      try {
        invalidateFilesImpl(changedPaths);
      } catch (err) {
        for (const [canon, prev] of prevByCanon) {
          if (prev === undefined) userOverlays.delete(canon);
          else userOverlays.set(canon, prev);
        }
        throw err;
      }
    },

    clearOverlays(paths) {
      if (userOverlays.size === 0) return;
      const removed: [string, string][] = [];
      if (paths === undefined) {
        for (const entry of userOverlays.entries()) removed.push(entry);
        userOverlays.clear();
      } else {
        for (const rawPath of paths) {
          const canon = safeRealpath(rawPath);
          const prev = userOverlays.get(canon);
          if (prev !== undefined) {
            removed.push([canon, prev]);
            userOverlays.delete(canon);
          }
        }
      }
      if (removed.length === 0 || !api) return;
      try {
        invalidateFilesImpl(removed.map(([k]) => k));
      } catch (err) {
        for (const [canon, prev] of removed) {
          userOverlays.set(canon, prev);
        }
        throw err;
      }
    },

    hasOverlay(filePath) {
      return userOverlays.has(safeRealpath(filePath));
    },

    readOverlay(filePath) {
      return userOverlays.get(safeRealpath(filePath));
    },

    getLoadedFiles() {
      if (!snap) return [];
      const out = new Set<string>();
      for (const project of snap.getProjects()) {
        if (!virtualFiles.has(project.configFileName)) {
          out.add(safeRealpath(project.configFileName));
        }
        for (const name of project.program.getSourceFileNames()) {
          if (!isAbsolute(name) || isInsideNodeModules(name) || virtualFiles.has(name)) continue;
          const real = safeRealpath(name);
          if (!isInsideNodeModules(real) && !virtualFiles.has(real)) {
            out.add(real);
          }
        }
      }
      return [...out];
    },

    close() {
      invalidateCurrentSnapshotHosts();
      snap?.dispose();
      snap = undefined;
      api?.close();
      api = undefined;
      pendingStartupMs = 0;
      openedRealProjects.clear();
      excludedFromRealProject.clear();
      virtualByDir.clear();
      virtualFiles.clear();
      userOverlays.clear();
      corePathCache.clear();
    },
  };
}
