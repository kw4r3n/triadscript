// The ONLY module importing typescript/unstable/*. Thin, cached tsgo adapter with zero domain dependencies.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { cacheSet, safeRealpath } from "./build-cache.ts";
import {
  BUNDLED_CORE_ENTRY,
  BUNDLED_CORE_INTERNAL_ENTRY,
  BUNDLED_STD_ENTRY,
  checkIsTriadCorePath,
  parseBarePackageSpecifier,
  resolveExternalPackageEntry,
  resolvePackageEntryFile,
  resolveTriadCoreEntry,
  resolveTriadCoreInternalEntry,
  resolveTriadCoreTypesEntry,
  resolveTriadStdEntry,
  resolveTriadStdNodeEntry,
} from "./pkg-resolve.ts";
import {
  API,
  ElementFlags,
  NodeBuilderFlags,
  ObjectFlags,
  SignatureKind,
  SymbolFlags,
  TypeFlags,
  isErrorType,
  type Signature,
  type Snapshot,
  type Symbol as TsSymbol,
  type TupleType,
  type Type,
  type TypeReference,
} from "typescript/unstable/sync";
import { NodeFlags, SyntaxKind, isTypeNode, type Node, type SourceFile } from "typescript/unstable/ast";
import { createScanner } from "typescript/unstable/ast/scanner";
import type { FileSystem } from "typescript/unstable/fs";
import type { Diagnostic } from "./diagnostics.ts";
import {
  buildProjectHost,
  type HostTimings,
  type OpenedProjectFiles,
  type TsDiag,
  type TsHostSession,
  type TsProjectHost,
} from "./ts-host-project.ts";
import {
  REL_IMPORT_RE,
  discoverVirtualCDeclFiles,
  findCloserTsconfigUnder,
  findNearestTsconfig,
  isInsideNodeModules,
  isPathInsideDir,
  makeVirtualConfigJson,
  relativeImportCandidates,
  sameStringSet,
  validateTsConfig,
  type VirtualDiscoveryFs,
} from "./ts-host-tsconfig.ts";

export {
  ElementFlags,
  NodeBuilderFlags,
  NodeFlags,
  ObjectFlags,
  REL_IMPORT_RE,
  SignatureKind,
  SymbolFlags,
  SyntaxKind,
  TypeFlags,
  isErrorType,
  isInsideNodeModules,
  isTypeNode,
  relativeImportCandidates,
};
export type * as ts from "typescript/unstable/ast";
export type {
  HostTimings,
  Node,
  OpenedProjectFiles,
  Signature,
  SourceFile,
  TsDiag,
  TsHostSession,
  TsProjectHost,
  TsSymbol,
  TupleType,
  Type,
  TypeReference,
};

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

export {
  BUNDLED_CORE_ENTRY,
  BUNDLED_CORE_INTERNAL_ENTRY,
  BUNDLED_STD_ENTRY,
  parseBarePackageSpecifier,
  resolveExternalPackageEntry,
  resolvePackageEntryFile,
  resolveTriadCoreEntry,
  resolveTriadCoreInternalEntry,
  resolveTriadCoreTypesEntry,
  resolveTriadStdEntry,
  resolveTriadStdNodeEntry,
};

const MAX_DIRECTIVE_CACHE = 4096;

const NON_BLOCK_BRACE_KINDS = new Set<SyntaxKind>([
  SyntaxKind.ClassKeyword,
  SyntaxKind.EnumKeyword,
  SyntaxKind.InterfaceKeyword,
  SyntaxKind.SwitchKeyword,
  SyntaxKind.NamespaceKeyword,
  SyntaxKind.ModuleKeyword,
]);

const NO_REGEX_AFTER_KINDS = new Set<SyntaxKind>([
  SyntaxKind.Identifier,
  SyntaxKind.PrivateIdentifier,
  SyntaxKind.StringLiteral,
  SyntaxKind.NumericLiteral,
  SyntaxKind.BigIntLiteral,
  SyntaxKind.RegularExpressionLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateTail,
  SyntaxKind.ThisKeyword,
  SyntaxKind.SuperKeyword,
  SyntaxKind.TrueKeyword,
  SyntaxKind.FalseKeyword,
  SyntaxKind.NullKeyword,
  SyntaxKind.CloseParenToken,
  SyntaxKind.CloseBracketToken,
  SyntaxKind.PlusPlusToken,
  SyntaxKind.MinusMinusToken,
]);

const NON_DIRECTIVE_CONTINUATION_EXTRA = new Set<SyntaxKind>([
  SyntaxKind.ColonToken,
  SyntaxKind.CommaToken,
  SyntaxKind.DotToken,
  SyntaxKind.QuestionDotToken,
  SyntaxKind.QuestionToken,
  SyntaxKind.OpenParenToken,
  SyntaxKind.OpenBracketToken,
  SyntaxKind.TemplateHead,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.AsKeyword,
  SyntaxKind.SatisfiesKeyword,
  SyntaxKind.InKeyword,
  SyntaxKind.InstanceOfKeyword,
]);

function isDirectiveContinuationKind(k: SyntaxKind): boolean {
  if (NON_DIRECTIVE_CONTINUATION_EXTRA.has(k)) return true;
  if (k >= SyntaxKind.FirstBinaryOperator && k <= SyntaxKind.LastBinaryOperator) {
    return (
      k !== SyntaxKind.ExclamationToken &&
      k !== SyntaxKind.TildeToken &&
      k !== SyntaxKind.AtToken &&
      k !== SyntaxKind.HashToken &&
      k !== SyntaxKind.EqualsGreaterThanToken
    );
  }
  return false;
}

function hasStrictOrRtDirectiveStatement(text: string): boolean {
  if (!text.includes("use rt") && !text.includes("use owned")) return false;
  const scanner = createScanner(true, 0, text);
  const tplBraceStack: number[] = [];
  const scopes: {
    readonly isDirectiveScope: boolean;
    readonly baseParen: number;
    readonly baseBracket: number;
    prologue: boolean;
  }[] = [{ isDirectiveScope: true, baseParen: 0, baseBracket: 0, prologue: true }];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let pendingNonBlockBrace = false;
  let canRegex = true;

  while (true) {
    let kind = scanner.scan();
    if (kind === SyntaxKind.EndOfFile) break;
    if ((kind === SyntaxKind.SlashToken || kind === SyntaxKind.SlashEqualsToken) && canRegex) {
      kind = scanner.reScanSlashToken();
    } else if (
      kind === SyntaxKind.CloseBraceToken &&
      tplBraceStack.length > 0 &&
      tplBraceStack[tplBraceStack.length - 1] === braceDepth - 1
    ) {
      tplBraceStack.pop();
      braceDepth--;
      kind = scanner.reScanTemplateToken(false);
      if (kind === SyntaxKind.TemplateMiddle) {
        tplBraceStack.push(braceDepth);
        braceDepth++;
        canRegex = true;
      } else {
        if (scopes.length > 1) scopes.pop();
        canRegex = false;
      }
      continue;
    }

    const top = scopes[scopes.length - 1]!;
    if (kind === SyntaxKind.OpenParenToken) {
      top.prologue = false;
      parenDepth++;
      canRegex = true;
    } else if (kind === SyntaxKind.CloseParenToken) {
      if (parenDepth > 0) parenDepth--;
      canRegex = false;
    } else if (kind === SyntaxKind.OpenBracketToken) {
      top.prologue = false;
      bracketDepth++;
      canRegex = true;
    } else if (kind === SyntaxKind.CloseBracketToken) {
      if (bracketDepth > 0) bracketDepth--;
      canRegex = false;
    } else if (kind === SyntaxKind.OpenBraceToken) {
      top.prologue = false;
      const isDirectiveScope = !pendingNonBlockBrace;
      pendingNonBlockBrace = false;
      braceDepth++;
      scopes.push({
        isDirectiveScope,
        baseParen: parenDepth,
        baseBracket: bracketDepth,
        prologue: isDirectiveScope,
      });
      canRegex = true;
    } else if (kind === SyntaxKind.CloseBraceToken) {
      if (braceDepth > 0) braceDepth--;
      if (scopes.length > 1) scopes.pop();
      canRegex = true;
    } else if (kind === SyntaxKind.SemicolonToken) {
      if (parenDepth === top.baseParen && bracketDepth === top.baseBracket) {
        pendingNonBlockBrace = false;
      }
      canRegex = true;
    } else if (kind === SyntaxKind.TemplateHead) {
      top.prologue = false;
      tplBraceStack.push(braceDepth);
      braceDepth++;
      scopes.push({ isDirectiveScope: false, baseParen: parenDepth, baseBracket: bracketDepth, prologue: false });
      canRegex = true;
    } else if (
      kind === SyntaxKind.StringLiteral &&
      top.isDirectiveScope &&
      top.prologue &&
      parenDepth === top.baseParen &&
      bracketDepth === top.baseBracket
    ) {
      const value = scanner.getTokenValue();
      const next = scanner.lookAhead(() => {
        const nk = scanner.scan();
        return { kind: nk, hadNewline: scanner.hasPrecedingLineBreak() };
      });
      const isEnd =
        next.kind === SyntaxKind.EndOfFile ||
        next.kind === SyntaxKind.SemicolonToken ||
        next.kind === SyntaxKind.CloseBraceToken ||
        (next.hadNewline && !isDirectiveContinuationKind(next.kind));
      if (isEnd) {
        if (value === "use rt" || value === "use owned") return true;
        if (next.kind === SyntaxKind.SemicolonToken) {
          scanner.scan();
          canRegex = true;
        } else {
          canRegex = false;
        }
      } else {
        top.prologue = false;
        canRegex = false;
      }
    } else {
      if (NON_BLOCK_BRACE_KINDS.has(kind)) pendingNonBlockBrace = true;
      top.prologue = false;
      canRegex = !NO_REGEX_AFTER_KINDS.has(kind);
    }
  }
  return false;
}

const isNonDtsTsPath = (p: string): boolean => {
  const base = basename(p);
  return base.length > 3 && base.endsWith(".ts") && !base.toLowerCase().endsWith(".d.ts");
};

const directiveCorePathCache = new Map<string, boolean>();
const directiveResultCache = new Map<
  string,
  { readonly mtimeMs: number; readonly size: number; readonly result: boolean }
>();

/**
 * Returns true iff `absPath` is a non-`.d.ts` `.ts` file (excluding `@kw4r3n/triad-core*`) containing
 * a top-level or function/method-body `"use rt"` or `"use owned"` directive statement.
 * Cached by `(realpath, mtimeMs, size)`.
 */
export function tsFileContainsStrictOrRtDirective(absPath: string): boolean {
  if (!isNonDtsTsPath(absPath)) return false;
  const real = safeRealpath(absPath);
  if (checkIsTriadCorePath(real, directiveCorePathCache)) return false;
  let st: import("node:fs").Stats;
  try {
    st = statSync(real);
  } catch {
    return false;
  }
  if (!st.isFile()) return false;
  const cached = directiveResultCache.get(real);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.result;
  }
  let text: string;
  try {
    text = readFileSync(real, "utf8");
  } catch {
    return false;
  }
  const result = hasStrictOrRtDirectiveStatement(text);
  cacheSet(directiveResultCache, MAX_DIRECTIVE_CACHE, real, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    result,
  });
  return result;
}

export function createTsSession(cwd?: string): TsHostSession {
  // Keep user overlays strictly separate from `virtualFiles` (`.triad.virtual.tsconfig.json`)
  // so overlaid `tsconfig.json` files still undergo `validateTsConfig` (`E7003`).
  const VIRTUAL_TSCONFIG_SUFFIX = ".triad.virtual.tsconfig.json";
  const isWin = process.platform === "win32";
  const toTsgoPath = (p: string): string => (isWin ? p.replaceAll("\\", "/") : p);
  const nativeKey = (nativeCanon: string): string => (isWin ? nativeCanon.toLowerCase() : nativeCanon);
  const computeNativeRealpath = (p: string): string => {
    if (!isWin) return safeRealpath(p);
    const abs = resolve(p);
    try {
      return realpathSync.native(abs);
    } catch {
      const tail: string[] = [];
      let cur = abs;
      while (true) {
        const parent = dirname(cur);
        if (parent === cur) return abs;
        tail.push(basename(cur));
        cur = parent;
        try {
          return join(realpathSync.native(cur), ...tail.reverse());
        } catch {
          // continue walking up until an existing ancestor is found
        }
      }
    }
  };
  const virtualFiles = new Map<string, string>();
  const corePathCache = new Map<string, boolean>();
  const realpathCache = new Map<string, string>();
  const nativeRealpathCache = new Map<string, string>();

  const sessionRealpath = (p: string): string => {
    const hit = realpathCache.get(p);
    if (hit !== undefined) return hit;
    const real = safeRealpath(p);
    if (realpathCache.size < 8192) realpathCache.set(p, real);
    return real;
  };

  const sessionNativeRealpath = (p: string): string => {
    if (!isWin) return sessionRealpath(p);
    const hit = nativeRealpathCache.get(p);
    if (hit !== undefined) return hit;
    const real = computeNativeRealpath(p);
    if (nativeRealpathCache.size < 8192) nativeRealpathCache.set(p, real);
    return real;
  };

  const lookupKey = (p: string): string => nativeKey(sessionNativeRealpath(p));
  const getVirtualFile = (p: string): string | undefined => virtualFiles.get(lookupKey(p));
  const hasVirtualFile = (p: string): boolean => virtualFiles.has(lookupKey(p));
  const setVirtualFile = (p: string, json: string): void => {
    virtualFiles.set(lookupKey(p), json);
  };
  const deleteVirtualFile = (p: string): boolean => virtualFiles.delete(lookupKey(p));
  const userOverlays = new Map<
    string,
    { readonly canon: string; readonly nativeCanon: string; readonly text: string }
  >();

  const prefixOfDir = (canonDir: string): string =>
    canonDir.endsWith(sep) ? canonDir : `${canonDir}${sep}`;

  const readOverlayFile = (p: string): string | undefined => {
    const canon = sessionRealpath(p);
    const overlaid = userOverlays.get(lookupKey(canon))?.text;
    if (overlaid !== undefined) return overlaid;
    try {
      return readFileSync(canon, "utf8");
    } catch {
      return undefined;
    }
  };

  const overlayFileExists = (p: string): boolean => {
    const canon = sessionRealpath(p);
    if (userOverlays.has(lookupKey(canon))) return true;
    try {
      return existsSync(canon) && statSync(canon).isFile();
    } catch {
      return false;
    }
  };

  const listOverlayDirFiles = (dir: string): string[] => {
    const canonDir = sessionRealpath(dir);
    const out = new Set<string>();
    try {
      for (const ent of readdirSync(canonDir)) {
        const full = join(canonDir, ent);
        try {
          if (statSync(full).isFile()) out.add(sessionRealpath(full));
        } catch {
          // ignore transient fs errors
        }
      }
    } catch {
      // ignore non-existent dir on disk (may have overlay-only files)
    }
    if (userOverlays.size > 0) {
      const normPrefix = nativeKey(prefixOfDir(sessionNativeRealpath(canonDir)));
      for (const [normKey, entry] of userOverlays) {
        if (normKey.startsWith(normPrefix) && normKey.indexOf(sep, normPrefix.length) < 0) {
          out.add(entry.canon);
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
        const hit = userOverlays.get(lookupKey(fileName))?.text;
        if (hit !== undefined) return hit;
      }
      if (virtualFiles.size > 0 && fileName.toLowerCase().endsWith(VIRTUAL_TSCONFIG_SUFFIX)) {
        return getVirtualFile(fileName);
      }
      return undefined;
    },
    fileExists(fileName) {
      if (userOverlays.size > 0 && userOverlays.has(lookupKey(fileName))) {
        return true;
      }
      if (virtualFiles.size > 0 && fileName.toLowerCase().endsWith(VIRTUAL_TSCONFIG_SUFFIX)) {
        if (hasVirtualFile(fileName)) return true;
      }
      return undefined;
    },
    directoryExists(directoryName) {
      if (userOverlays.size === 0) return undefined;
      const normPrefix = nativeKey(prefixOfDir(sessionNativeRealpath(directoryName)));
      for (const normKey of userOverlays.keys()) {
        if (normKey.startsWith(normPrefix)) return true;
      }
      return undefined;
    },
    realpath(p) {
      if (userOverlays.size === 0) return undefined;
      const nativeCanon = sessionNativeRealpath(p);
      const norm = nativeKey(nativeCanon);
      if (userOverlays.has(norm)) return toTsgoPath(sessionRealpath(p));
      const normPrefix = nativeKey(prefixOfDir(nativeCanon));
      for (const key of userOverlays.keys()) {
        if (key.startsWith(normPrefix)) return toTsgoPath(sessionRealpath(p));
      }
      return undefined;
    },
    getAccessibleEntries(directoryName) {
      if (userOverlays.size === 0) return undefined;
      const canonDir = sessionRealpath(directoryName);
      const nativeDir = sessionNativeRealpath(directoryName);
      const rawNativePrefix = prefixOfDir(nativeDir);
      const normPrefix = nativeKey(rawNativePrefix);
      const overlayFiles = new Set<string>();
      const overlayDirs = new Set<string>();
      for (const [normKey, entry] of userOverlays) {
        if (!normKey.startsWith(normPrefix)) continue;
        const relSource =
          entry.nativeCanon.length === normKey.length && rawNativePrefix.length === normPrefix.length
            ? entry.nativeCanon
            : normKey;
        const rel = relSource.slice(normPrefix.length);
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
  let apiHasFs = false;
  let snap: Snapshot | undefined;
  let pendingStartupMs = 0;
  let snapshotState = { active: true };
  const MAX_RESIDENT_PROJECTS = 32;
  const cachedHostsByCfg = new Map<
    string,
    { readonly host: TsProjectHost; readonly timingsRef: { current: HostTimings } }
  >();
  const openedRealProjects = new Set<string>();
  const excludedFromRealProject = new Map<string, Set<string>>();
  const virtualByDir = new Map<
    string,
    { configPath: string; files: Set<string>; cdecls: Set<string>; scannedDirs: Set<string> }
  >();
  const recentConfigs: string[] = [];

  const touchRecentConfig = (cfgPath: string): void => {
    const idx = recentConfigs.indexOf(cfgPath);
    if (idx >= 0) recentConfigs.splice(idx, 1);
    recentConfigs.push(cfgPath);
  };

  const removeRecentConfig = (cfgPath: string): void => {
    const idx = recentConfigs.indexOf(cfgPath);
    if (idx >= 0) recentConfigs.splice(idx, 1);
  };

  const findReusableProjectConfig = (
    realFile: string,
    preferredConfigs: Iterable<string>,
  ): string | undefined => {
    if (!snap) return undefined;
    const seen = new Set<string>();
    const checkCandidate = (cfg: string): string | undefined => {
      if (seen.has(cfg)) return undefined;
      seen.add(cfg);
      const project = snap?.getProject(cfg);
      if (!project?.program.getSourceFile(realFile)) return undefined;
      if (hasVirtualFile(cfg)) {
        const realDir = dirname(realFile);
        const vEntry = virtualByDir.get(realDir);
        if (vEntry && vEntry.configPath === cfg && vEntry.files.has(realFile)) {
          if (findNearestTsconfig(realDir, overlayFileExists) !== undefined) {
            return undefined;
          }
        }
      } else {
        const cfgDir = dirname(cfg);
        if (
          isPathInsideDir(realFile, cfgDir) &&
          findCloserTsconfigUnder(dirname(realFile), cfgDir, overlayFileExists) !== undefined
        ) {
          return undefined;
        }
      }
      return cfg;
    };
    for (const cfg of preferredConfigs) {
      const hit = checkCandidate(cfg);
      if (hit) return hit;
    }
    for (let i = recentConfigs.length - 1; i >= 0; i--) {
      const hit = checkCandidate(recentConfigs[i]!);
      if (hit) return hit;
    }
    return undefined;
  };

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

  const ensureApi = (needFs = false): API => {
    if (!api) {
      const useFs = needFs || userOverlays.size > 0 || virtualFiles.size > 0;
      const t0 = performance.now();
      const apiCwd = toTsgoPath(cwd ? sessionRealpath(cwd) : process.cwd());
      api = new API(useFs ? { cwd: apiCwd, fs } : { cwd: apiCwd });
      apiHasFs = useFs;
      pendingStartupMs = performance.now() - t0;
    }
    return api;
  };

  type SnapshotParams = NonNullable<Parameters<API["updateSnapshot"]>[0]>;
  const normalizeWireDocs = (
    docs: SnapshotParams["openProjects"],
  ): SnapshotParams["openProjects"] =>
    docs?.map((d) => (typeof d === "string" ? toTsgoPath(d) : d));
  const normalizeWireParams = (params: Parameters<API["updateSnapshot"]>[0]): Parameters<API["updateSnapshot"]>[0] => {
    if (!isWin || !params) return params;
    const fc = params.fileChanges;
    const wireFc =
      fc && ("created" in fc || "changed" in fc || "deleted" in fc)
        ? {
            ...(fc.created !== undefined ? { created: normalizeWireDocs(fc.created) } : {}),
            ...(fc.changed !== undefined ? { changed: normalizeWireDocs(fc.changed) } : {}),
            ...(fc.deleted !== undefined ? { deleted: normalizeWireDocs(fc.deleted) } : {}),
          }
        : fc;
    return {
      ...params,
      ...(params.openProject !== undefined ? { openProject: toTsgoPath(params.openProject) } : {}),
      ...(params.openProjects !== undefined ? { openProjects: normalizeWireDocs(params.openProjects) } : {}),
      ...(params.closeProjects !== undefined ? { closeProjects: normalizeWireDocs(params.closeProjects) } : {}),
      ...(wireFc !== undefined ? { fileChanges: wireFc } : {}),
    };
  };

  const applySnapshotUpdate = (
    params: Parameters<API["updateSnapshot"]>[0],
    needFs = false,
  ): { readonly snap: Snapshot; readonly elapsedMs: number } => {
    const wantsFs = needFs || userOverlays.size > 0 || virtualFiles.size > 0;
    let effectiveParams = params;
    let upgradedFromNoFs = false;
    if (api && !apiHasFs && wantsFs) {
      upgradedFromNoFs = true;
      const closedSet = new Set(params?.closeProjects ?? []);
      const reopenProjects = [...openedRealProjects].filter((p) => !closedSet.has(p));
      invalidateCurrentSnapshotHosts();
      snap?.dispose();
      snap = undefined;
      api.close();
      api = undefined;
      apiHasFs = false;
      const mergedOpen = [...new Set([...reopenProjects, ...(params?.openProjects ?? [])])];
      effectiveParams = mergedOpen.length > 0 ? { openProjects: mergedOpen } : {};
    }
    const client = ensureApi(wantsFs);
    const prev = snap;
    const t0 = performance.now();
    let next: Snapshot;
    try {
      next = client.updateSnapshot(normalizeWireParams(effectiveParams));
    } catch (err) {
      if (upgradedFromNoFs) {
        openedRealProjects.clear();
        excludedFromRealProject.clear();
        recentConfigs.length = 0;
      }
      throw err;
    }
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
      prevSnapshots.push([cfgPath, getVirtualFile(cfgPath)]);
      if (nextJson === undefined) deleteVirtualFile(cfgPath);
      else setVirtualFile(cfgPath, nextJson);
    }
    try {
      return applySnapshotUpdate(params).elapsedMs;
    } catch (err) {
      for (const [cfgPath, prevJson] of prevSnapshots) {
        if (prevJson === undefined) deleteVirtualFile(cfgPath);
        else setVirtualFile(cfgPath, prevJson);
      }
      throw err;
    }
  };

  const resetSessionApi = (): void => {
    invalidateCurrentSnapshotHosts();
    snap?.dispose();
    snap = undefined;
    api?.close();
    api = undefined;
    apiHasFs = false;
    openedRealProjects.clear();
    excludedFromRealProject.clear();
    virtualByDir.clear();
    virtualFiles.clear();
    recentConfigs.length = 0;
    corePathCache.clear();
  };

  const invalidateFilesImpl = (filePaths: readonly string[]): void => {
    realpathCache.clear();
    nativeRealpathCache.clear();
    if (!api || filePaths.length === 0) return;
    const realPaths = [...new Set(filePaths.map((p) => sessionRealpath(p)))];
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
          !hasVirtualFile(realPath) &&
          !isLoaded &&
          !isJsonInRealProject
        ) {
          createdFiles.push(realPath);
        } else {
          changedFiles.push(realPath);
        }
      }
    }

    if (isWin && openedRealProjects.size > 0 && (createdFiles.length > 0 || deletedFiles.length > 0)) {
      resetSessionApi();
      return;
    }

    const virtualFsUpdates = new Map<string, string | undefined>();
    const nextVirtualEntries = new Map<
      string,
      { configPath: string; files: Set<string>; cdecls: Set<string>; scannedDirs: Set<string> } | undefined
    >();
    const realDirs = new Set(realPaths.map((rp) => dirname(rp)));
    // Re-scan only virtual projects touched by removed roots, known files/cdecls, or scanned import directories.
    for (const [dir, existing] of virtualByDir) {
      const removed = virtualRemovalsByDir.get(dir);
      const isDirAffected =
        removed !== undefined ||
        realDirs.has(dir) ||
        realPaths.some(
          (rp) =>
            existing.files.has(rp) ||
            existing.cdecls.has(rp) ||
            existing.scannedDirs.has(dirname(rp)),
        );
      if (!isDirAffected) continue;
      const nextFiles = new Set<string>(existing.files);
      let modified = false;
      if (removed) {
        for (const f of removed) {
          if (nextFiles.delete(f)) modified = true;
        }
      }
      const nextScannedDirs = new Set<string>();
      const nextCDecls =
        nextFiles.size > 0
          ? discoverVirtualCDeclFiles(nextFiles, virtualFsOps, nextScannedDirs)
          : new Set<string>();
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
      if (!modified) {
        if (!sameStringSet(existing.scannedDirs, nextScannedDirs)) {
          existing.scannedDirs = nextScannedDirs;
        }
        continue;
      }
      if (nextFiles.size === 0) {
        closeProjects.push(existing.configPath);
        deletedFiles.push(existing.configPath);
        virtualFsUpdates.set(existing.configPath, undefined);
        nextVirtualEntries.set(dir, undefined);
      } else {
        changedFiles.push(existing.configPath);
        const allFiles = new Set<string>([...nextFiles, ...nextCDecls]);
        virtualFsUpdates.set(existing.configPath, makeVirtualConfigJson(dir, allFiles));
        nextVirtualEntries.set(dir, {
          configPath: existing.configPath,
          files: nextFiles,
          cdecls: nextCDecls,
          scannedDirs: nextScannedDirs,
        });
      }
    }

    if (
      deletedFiles.length > 0 ||
      createdFiles.length > 0 ||
      realPaths.some((p) => p.endsWith("package.json"))
    ) {
      corePathCache.clear();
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

    for (const cfg of closeProjects) {
      removeRecentConfig(cfg);
    }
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
      realpathCache.clear();
      nativeRealpathCache.clear();
      const normalized = filePaths.map((f) => ({ absFile: resolve(f), realFile: sessionRealpath(f) }));
      const absExplicit = explicitTsconfig ? sessionRealpath(explicitTsconfig) : undefined;
      let snapshotMs = 0;

      const assignedConfigByReal = new Map<string, string>();
      const matchedConfigs: string[] = [];
      let canResetForWin = isWin;

      const openBatch = (
        batch: readonly { readonly absFile: string; readonly realFile: string }[],
      ): boolean => {
        const candidateConfigByReal = new Map<string, string | undefined>();
        const neededRealConfigs = new Set<string>();
        for (const { realFile } of batch) {
          if (assignedConfigByReal.has(realFile)) continue;
          if (!absExplicit) {
            const reused = findReusableProjectConfig(realFile, matchedConfigs);
            if (reused) {
              assignedConfigByReal.set(realFile, reused);
              matchedConfigs.push(reused);
              continue;
            }
          }
          const cfg = absExplicit ?? findNearestTsconfig(dirname(realFile), overlayFileExists);
          candidateConfigByReal.set(realFile, cfg);
          if (cfg && !openedRealProjects.has(cfg)) {
            neededRealConfigs.add(cfg);
          }
        }

        const needsVirtualNow = [...candidateConfigByReal.values()].some((c) => c === undefined);
        if (
          (neededRealConfigs.size > 0 || (!snap && !needsVirtualNow)) &&
          (candidateConfigByReal.size > 0 || !snap)
        ) {
          snapshotMs += applySnapshotUpdate(
            neededRealConfigs.size > 0 ? { openProjects: [...neededRealConfigs] } : {},
            needsVirtualNow,
          ).elapsedMs;
          for (const cfg of neededRealConfigs) {
            openedRealProjects.add(cfg);
          }
        }

        // If an already-opened real project does not yet contain a newly created file on disk or in overlays,
        // refresh once with `fileChanges.created` unless this file was already recorded as excluded.
        const newlyCreatedForRealProjects = new Set<string>();
        for (const { realFile } of batch) {
          const realCfg = candidateConfigByReal.get(realFile);
          if (!realCfg || neededRealConfigs.has(realCfg)) continue;
          if (excludedFromRealProject.get(realCfg)?.has(realFile)) continue;
          const project = snap?.getProject(realCfg);
          if (!project?.program.getSourceFile(realFile) && overlayFileExists(realFile)) {
            newlyCreatedForRealProjects.add(realFile);
          }
        }
        if (newlyCreatedForRealProjects.size > 0) {
          if (canResetForWin) {
            canResetForWin = false;
            resetSessionApi();
            assignedConfigByReal.clear();
            matchedConfigs.length = 0;
            return true;
          }
          api?.clearSourceFileCache();
          snapshotMs += applySnapshotUpdate({
            fileChanges: { created: [...newlyCreatedForRealProjects] },
          }).elapsedMs;
        }

        const neededVirtualByDir = new Map<string, Set<string>>();
        const promotedFromVirtualByDir = new Map<string, Set<string>>();

        for (const { realFile } of batch) {
          if (assignedConfigByReal.has(realFile)) continue;
          const realCfg = candidateConfigByReal.get(realFile);
          if (realCfg) {
            const project = snap?.getProject(realCfg);
            if (project?.program.getSourceFile(realFile)) {
              excludedFromRealProject.get(realCfg)?.delete(realFile);
              assignedConfigByReal.set(realFile, realCfg);
              matchedConfigs.push(realCfg);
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
          { configPath: string; files: Set<string>; cdecls: Set<string>; scannedDirs: Set<string> } | undefined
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
              matchedConfigs.push(configPath);
            }
          }
          const nextScannedDirs = new Set<string>();
          const nextCDecls =
            nextFiles.size > 0
              ? discoverVirtualCDeclFiles(nextFiles, virtualFsOps, nextScannedDirs)
              : new Set<string>();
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
            nextVirtualEntries.set(dir, {
              configPath,
              files: nextFiles,
              cdecls: nextCDecls,
              scannedDirs: nextScannedDirs,
            });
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
          for (const cfg of closeVirtual) {
            removeRecentConfig(cfg);
          }
          for (const [dir, nextEntry] of nextVirtualEntries) {
            if (nextEntry === undefined) virtualByDir.delete(dir);
            else virtualByDir.set(dir, nextEntry);
          }
        }
        return false;
      };

      for (let attempt = 0; attempt < 2; attempt++) {
        if (!absExplicit && normalized.length > 1) {
          const unmatched: { readonly absFile: string; readonly realFile: string }[] = [];
          for (const item of normalized) {
            const reused = findReusableProjectConfig(item.realFile, matchedConfigs);
            if (reused) {
              assignedConfigByReal.set(item.realFile, reused);
              matchedConfigs.push(reused);
            } else {
              unmatched.push(item);
            }
          }
          if (unmatched.length > 1) {
            const primaryDir = dirname(unmatched[0]!.realFile);
            const primaryGroup = unmatched.filter((u) => dirname(u.realFile) === primaryDir);
            const secondaryGroup = unmatched.filter((u) => dirname(u.realFile) !== primaryDir);
            if (secondaryGroup.length > 0) {
              if (openBatch(primaryGroup) || openBatch(secondaryGroup)) continue;
            } else {
              if (openBatch(unmatched)) continue;
            }
          } else if (unmatched.length === 1 || !snap) {
            if (openBatch(unmatched)) continue;
          }
        } else {
          if (openBatch(normalized)) continue;
        }
        break;
      }

      for (const cfgPath of matchedConfigs) {
        touchRecentConfig(cfgPath);
      }

      if (recentConfigs.length > MAX_RESIDENT_PROJECTS) {
        const keep = new Set(matchedConfigs);
        const evictClose: string[] = [];
        const virtualDirByConfig = new Map<string, string>();
        for (const [vDir, vEntry] of virtualByDir) {
          virtualDirByConfig.set(vEntry.configPath, vDir);
        }
        for (const cfg of recentConfigs) {
          if (recentConfigs.length - evictClose.length <= MAX_RESIDENT_PROJECTS) break;
          if (!keep.has(cfg)) evictClose.push(cfg);
        }
        if (evictClose.length > 0) {
          const evictVirtualFs = new Map<string, string | undefined>();
          const evictDeleted: string[] = [];
          const evictedVDirs: string[] = [];
          for (const cfg of evictClose) {
            const vDir = virtualDirByConfig.get(cfg);
            if (vDir !== undefined) {
              evictVirtualFs.set(cfg, undefined);
              evictDeleted.push(cfg);
              evictedVDirs.push(vDir);
            }
          }
          if (evictVirtualFs.size > 0) {
            snapshotMs += applyVirtualFsUpdate(evictVirtualFs, {
              closeProjects: evictClose,
              fileChanges: { deleted: evictDeleted },
            });
          } else {
            snapshotMs += applySnapshotUpdate({ closeProjects: evictClose }).elapsedMs;
          }
          for (const cfg of evictClose) {
            removeRecentConfig(cfg);
            openedRealProjects.delete(cfg);
            excludedFromRealProject.delete(cfg);
          }
          for (const vDir of evictedVDirs) {
            virtualByDir.delete(vDir);
          }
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
          cfgDiags = hasVirtualFile(cfgPath)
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
            {
              NodeBuilderFlags,
              ObjectFlags,
              SignatureKind,
              SymbolFlags,
              TypeFlags,
              isErrorType,
            },
            () => currentState.active,
            corePathCache,
            sessionRealpath,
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
      realpathCache.clear();
      nativeRealpathCache.clear();
      const prevByKey = new Map<
        string,
        {
          readonly canon: string;
          readonly prev: { readonly canon: string; readonly nativeCanon: string; readonly text: string } | undefined;
        }
      >();
      for (const [rawPath, text] of overlays) {
        const canon = sessionRealpath(rawPath);
        const nativeCanon = sessionNativeRealpath(rawPath);
        const norm = nativeKey(nativeCanon);
        if (!prevByKey.has(norm)) prevByKey.set(norm, { canon, prev: userOverlays.get(norm) });
        userOverlays.set(norm, { canon, nativeCanon, text });
      }
      const changedPaths: string[] = [];
      for (const [norm, { canon, prev }] of prevByKey) {
        if (userOverlays.get(norm)?.text !== prev?.text) changedPaths.push(canon);
      }
      if (changedPaths.length === 0 || !api) return;
      if (!apiHasFs) {
        invalidateCurrentSnapshotHosts();
        snap?.dispose();
        snap = undefined;
        api.close();
        api = undefined;
        apiHasFs = false;
        openedRealProjects.clear();
        excludedFromRealProject.clear();
        virtualByDir.clear();
        recentConfigs.length = 0;
        return;
      }
      try {
        invalidateFilesImpl(changedPaths);
      } catch (err) {
        for (const [norm, { prev }] of prevByKey) {
          if (prev === undefined) userOverlays.delete(norm);
          else userOverlays.set(norm, prev);
        }
        throw err;
      }
    },

    clearOverlays(paths) {
      realpathCache.clear();
      nativeRealpathCache.clear();
      if (userOverlays.size === 0) return;
      const removed: [string, { readonly canon: string; readonly nativeCanon: string; readonly text: string }][] =
        [];
      if (paths === undefined) {
        for (const entry of userOverlays.entries()) removed.push(entry);
        userOverlays.clear();
      } else {
        for (const rawPath of paths) {
          const norm = lookupKey(rawPath);
          const prev = userOverlays.get(norm);
          if (prev !== undefined) {
            removed.push([norm, prev]);
            userOverlays.delete(norm);
          }
        }
      }
      if (removed.length === 0 || !api) return;
      try {
        invalidateFilesImpl(removed.map(([, entry]) => entry.canon));
      } catch (err) {
        for (const [norm, prev] of removed) {
          userOverlays.set(norm, prev);
        }
        throw err;
      }
    },

    hasOverlay(filePath) {
      return userOverlays.has(nativeKey(computeNativeRealpath(filePath)));
    },

    readOverlay(filePath) {
      return userOverlays.get(nativeKey(computeNativeRealpath(filePath)))?.text;
    },

    getLoadedFiles(forFiles) {
      if (!snap) return [];
      const targetReals =
        forFiles !== undefined ? [...new Set(forFiles.map((f) => sessionRealpath(f)))] : undefined;
      const out = new Set<string>();
      for (const project of snap.getProjects()) {
        if (
          targetReals !== undefined &&
          !targetReals.some((rf) => project.program.getSourceFile(rf) !== undefined)
        ) {
          continue;
        }
        if (!hasVirtualFile(project.configFileName)) {
          out.add(sessionRealpath(project.configFileName));
        }
        for (const name of project.program.getSourceFileNames()) {
          if (!isAbsolute(name) || isInsideNodeModules(name) || hasVirtualFile(name)) continue;
          const real = sessionRealpath(name);
          if (!isInsideNodeModules(real) && !hasVirtualFile(real)) {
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
      apiHasFs = false;
      pendingStartupMs = 0;
      openedRealProjects.clear();
      excludedFromRealProject.clear();
      virtualByDir.clear();
      recentConfigs.length = 0;
      virtualFiles.clear();
      userOverlays.clear();
      corePathCache.clear();
      realpathCache.clear();
      nativeRealpathCache.clear();
    },
  };
}
