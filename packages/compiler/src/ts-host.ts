// The ONLY module importing typescript/unstable/*. Thin, cached tsgo adapter with zero domain dependencies.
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
  type TupleType,
  type Type,
  type TypeReference,
} from "typescript/unstable/sync";
import { NodeFlags, SyntaxKind, type Node, type SourceFile } from "typescript/unstable/ast";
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

export function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function isInsideNodeModules(p: string): boolean {
  return /(?:^|[\\/])node_modules(?:[\\/]|$)/.test(p);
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

function findInstalledCoreEntry(startDir: string): string | undefined {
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
  close(): void;
}

function findNearestTsconfig(startDir: string): string | undefined {
  let cur = resolve(startDir);
  while (true) {
    if (isInsideNodeModules(cur)) return undefined;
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

  const getDeclaredSymbolType = (sym: TsSymbol): Type | undefined => {
    try {
      return checker.getTypeOfSymbol(sym);
    } catch (err) {
      if (isTsgoEmptyTuplePanic(err)) return undefined;
      throw err;
    }
  };

  const getTypeArguments = (type: TypeReference): readonly (Type | undefined)[] => {
    try {
      return checker.getTypeArguments(type);
    } catch (err) {
      if (!isTsgoEmptyTuplePanic(err)) throw err;
      const tupleTarget = getTupleTarget(type);
      if (!tupleTarget) return [];
      return tupleTarget.elementFlags.map((_, i) => {
        const sym = checker.getPropertyOfType(type, String(i));
        return sym ? getDeclaredSymbolType(sym) : undefined;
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

  const getTypeAtLocation = (node: Node): Type | undefined => {
    try {
      return checker.getTypeAtLocation(node);
    } catch (err) {
      if (isTsgoEmptyTuplePanic(err)) return undefined;
      throw err;
    }
  };

  const getTypeFromTypeNode = (node: ast.TypeNode): Type | undefined => {
    try {
      return checker.getTypeFromTypeNode(node);
    } catch (err) {
      if (isTsgoEmptyTuplePanic(err)) return undefined;
      throw err;
    }
  };

  const isAssignableTo = (source: Type, target: Type): boolean => {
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
    const cache = new Map<number, boolean>();
    return (root: Type): boolean => {
      const hit = cache.get(root.id);
      if (hit !== undefined) return hit;
      const res = evalRoot(root, new Set<number>(), cache);
      cache.set(root.id, res);
      return res;
    };
  };

  const resolveAliased = (sym: TsSymbol): TsSymbol => {
    if ((sym.flags & SymbolFlags.Alias) === 0) return sym;
    const aliased = checker.getAliasedSymbol(sym);
    return checker.isUnknownSymbol(aliased) ? sym : aliased;
  };

  const getNonNullableType = (t: Type): Type => checker.getNonNullableType(t) ?? t;

  const getPropertyOfType = (type: Type, name: string): TsSymbol | undefined =>
    checker.getPropertyOfType(getNonNullableType(type), name);

  return {
    timings,
    checker,
    emitter,
    getSourceFile(filePath) {
      return program.getSourceFile(resolve(filePath));
    },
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
    isFromDefaultLibrary,
    isPureDefaultLibrarySymbol,
    hasDefaultLibraryDeclaration,
    isTriadCorePath,
    isErrorType: (t) => isErrorType(t),
    isAnyType,
    isUnknownType: (t) => (t.flags & TypeFlags.Unknown) !== 0,
    isEvolvingArrayType,
    getTupleTarget,
    getSymbolAtLocation: (node) => checker.getSymbolAtLocation(node),
    getShorthandValueSymbol: (node) => checker.getShorthandAssignmentValueSymbol(node),
    getDeclaredSymbolType,
    getDeclaredTypeOfNode(node) {
      const sym = checker.getSymbolAtLocation(node);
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
    getResolvedCallSourcePath: (callNode) => checker.getResolvedSignature(callNode)?.declaration?.path,
    typeToString: (t, enclosingDecl) =>
      checker.typeToString(t, enclosingDecl, NodeBuilderFlags.NoTruncation),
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
  const openedRealProjects = new Set<string>();
  const excludedFromRealProject = new Map<string, Set<string>>();
  const virtualByDir = new Map<string, { configPath: string; files: Set<string> }>();

  const markExcluded = (cfg: string, absFile: string): void => {
    let set = excludedFromRealProject.get(cfg);
    if (!set) {
      set = new Set<string>();
      excludedFromRealProject.set(cfg, set);
    }
    set.add(absFile);
  };

  const ensureApi = (): API => {
    if (!api) {
      const t0 = performance.now();
      api = new API({ cwd: cwd ? resolve(cwd) : process.cwd(), fs });
      startupMs = performance.now() - t0;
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
    snap = next;
    prev?.dispose();
    return { snap: next, elapsedMs };
  };

  return {
    openForFiles(filePaths, explicitTsconfig) {
      const absFiles = filePaths.map((f) => resolve(f));
      const absExplicit = explicitTsconfig ? resolve(explicitTsconfig) : undefined;
      let snapshotMs = 0;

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
        snapshotMs += applySnapshotUpdate(
          neededRealConfigs.size > 0 ? { openProjects: [...neededRealConfigs] } : {},
        ).elapsedMs;
        for (const cfg of neededRealConfigs) {
          openedRealProjects.add(cfg);
        }
      }

      // If an already-opened real project does not yet contain a newly created file on disk,
      // refresh once with `fileChanges.created` unless this file was already recorded as excluded.
      const newlyCreatedForRealProjects = new Set<string>();
      for (const absFile of absFiles) {
        const realCfg = candidateConfigByFile.get(absFile);
        if (!realCfg || neededRealConfigs.has(realCfg)) continue;
        if (excludedFromRealProject.get(realCfg)?.has(absFile)) continue;
        const project = snap?.getProject(realCfg);
        if (!project?.program.getSourceFile(absFile) && existsSync(absFile)) {
          newlyCreatedForRealProjects.add(absFile);
        }
      }
      if (newlyCreatedForRealProjects.size > 0) {
        api?.clearSourceFileCache();
        snapshotMs += applySnapshotUpdate({
          fileChanges: { created: [...newlyCreatedForRealProjects] },
        }).elapsedMs;
      }

      const assignedConfigByFile = new Map<string, string>();
      const neededVirtualByDir = new Map<string, Set<string>>();

      for (const absFile of absFiles) {
        const realCfg = candidateConfigByFile.get(absFile);
        if (realCfg) {
          const project = snap?.getProject(realCfg);
          if (project?.program.getSourceFile(absFile)) {
            excludedFromRealProject.get(realCfg)?.delete(absFile);
            assignedConfigByFile.set(absFile, realCfg);
            continue;
          }
          if (absExplicit) {
            throw new Error(`ts-host: source file not found in project: ${absFile}`);
          }
          markExcluded(realCfg, absFile);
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
        snapshotMs += applySnapshotUpdate({
          ...(openVirtual.length > 0 ? { openProjects: openVirtual } : {}),
          ...(changedVirtual.length > 0 ? { fileChanges: { changed: changedVirtual } } : {}),
        }).elapsedMs;
      }

      const currentSnap = snap!;
      const hostsByFile = new Map<string, TsProjectHost>();
      const projectHosts = new Map<string, TsProjectHost>();
      const configDiagnostics: Diagnostic[] = [];
      const configDiagsByCfg = new Map<string, readonly Diagnostic[]>();
      const configDiagnosticsByFile = new Map<string, readonly Diagnostic[]>();

      for (const absFile of absFiles) {
        const cfgPath = assignedConfigByFile.get(absFile)!;
        const project = currentSnap.getProject(cfgPath);
        if (!project) {
          throw new Error(`ts-host: failed to load project for ${cfgPath}`);
        }
        let cfgDiags = configDiagsByCfg.get(cfgPath);
        if (cfgDiags === undefined) {
          cfgDiags = virtualFiles.has(cfgPath)
            ? []
            : validateTsConfig(cfgPath, project.compilerOptions);
          configDiagsByCfg.set(cfgPath, cfgDiags);
          configDiagnostics.push(...cfgDiags);
        }
        configDiagnosticsByFile.set(absFile, cfgDiags);
        let host = projectHosts.get(cfgPath);
        if (!host) {
          host = buildProjectHost(project, { startupMs, snapshotMs }, () => {});
          projectHosts.set(cfgPath, host);
        }
        hostsByFile.set(absFile, host);
      }

      return { hostsByFile, configDiagnostics, configDiagnosticsByFile };
    },

    invalidateFiles(filePaths) {
      if (!api || filePaths.length === 0) return;
      const absPaths = filePaths.map((p) => resolve(p));
      for (const absPath of absPaths) {
        if (excludedFromRealProject.has(absPath)) {
          excludedFromRealProject.delete(absPath);
        } else {
          for (const set of excludedFromRealProject.values()) {
            set.delete(absPath);
          }
        }
      }
      api.clearSourceFileCache();
      applySnapshotUpdate({
        fileChanges: { changed: absPaths },
      });
    },

    close() {
      snap?.dispose();
      snap = undefined;
      api?.close();
      api = undefined;
      openedRealProjects.clear();
      excludedFromRealProject.clear();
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
