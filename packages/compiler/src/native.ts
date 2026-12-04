// Stage 2B-2: Cached Node-API `.node` addon builder for TriadScript C backend (Linux, macOS, Windows Clang/LLVM).
// Maintains a private cache with atomic temp+rename and age-based pruning,
// distinguishing toolchain/environment failures (CLI exit 2) from generated C compilation failures (CLI exit 70).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { threadId } from "node:worker_threads";
import {
  DEFAULT_PRUNE_MAX_AGE_MS,
  DEFAULT_PRUNE_MAX_ENTRIES,
  NativeBuildError,
  TOOLCHAIN_SPAWN_ERRNOS,
  ensurePrivateCacheDirWith,
  errorDetail,
  fingerprintCIncludes,
  fingerprintCLibs,
  getToolVersionFingerprint,
  installTempFileAtomic,
  pruneCacheDir,
  resolveToolCommand,
  runAtomicCachedCompile,
  safeRealpath,
  splitShellFlags,
  touchCacheEntry,
  type BuildErrorFactory,
  type NativeBuildErrorKind,
} from "./build-cache.ts";
import {
  ALLOC_LEAK_SITES_SYMBOL,
  ALLOC_STATS_SYMBOL,
  CHECK_SLICE_OVERLAP_SYMBOL,
  CHECK_TRAP_BUS_SYMBOL,
  CONSUME_OWNED_STRUCT_SYMBOL,
  DISPOSE_IF_OWNED_SYMBOL,
  LIVE_ALLOCS_SYMBOL,
  LIVE_MANAGED_HANDLES_SYMBOL,
  MATERIALIZE_NATIVE_SYMBOL,
  MUT_CONTROL_SYMBOL,
  OWNS_HANDLE_SYMBOL,
  PACK_HANDLE_SYMBOL,
  RECLAIM_RING_TOKEN_SYMBOL,
  RELEASE_TRAP_BUS_SYMBOL,
  RETAIN_TRAP_BUS_SYMBOL,
  RT_KERNEL_SYMBOL,
  SET_ALLOC_BUDGET_SYMBOL,
  TRAP_BUS_PTR_SYMBOL,
  UNPACK_HANDLE_SYMBOL,
  type AllocBudgetPrev,
  type AllocLeakSite,
  type MutControl,
  type MutReachedSnapshot,
  type NativeAddon,
  type NativeInstance,
} from "./wasm-runtime.ts";
import {
  buildCachedArtifact,
  execBuildTool,
  hashCacheKey,
  loadCachedByPath,
  sanitizeCflags,
  sanitizeFlagTokens,
} from "./cdecl.ts";
import {
  cachedPkgConfigQuery,
  pkgConfigCflags,
  registerHeaderCheckCacheClearer,
} from "./headercheck.ts";
import type { IrModule } from "./ir.ts";

export {
  ALLOC_LEAK_SITES_SYMBOL,
  ALLOC_STATS_SYMBOL,
  CHECK_SLICE_OVERLAP_SYMBOL,
  CHECK_TRAP_BUS_SYMBOL,
  CONSUME_OWNED_STRUCT_SYMBOL,
  DEFAULT_PRUNE_MAX_AGE_MS,
  DEFAULT_PRUNE_MAX_ENTRIES,
  DISPOSE_IF_OWNED_SYMBOL,
  LIVE_ALLOCS_SYMBOL,
  LIVE_MANAGED_HANDLES_SYMBOL,
  MATERIALIZE_NATIVE_SYMBOL,
  MUT_CONTROL_SYMBOL,
  OWNS_HANDLE_SYMBOL,
  PACK_HANDLE_SYMBOL,
  RECLAIM_RING_TOKEN_SYMBOL,
  RELEASE_TRAP_BUS_SYMBOL,
  RETAIN_TRAP_BUS_SYMBOL,
  RT_KERNEL_SYMBOL,
  SET_ALLOC_BUDGET_SYMBOL,
  TRAP_BUS_PTR_SYMBOL,
  UNPACK_HANDLE_SYMBOL,
  NativeBuildError,
  pruneCacheDir,
  type AllocBudgetPrev,
  type AllocLeakSite,
  type MutControl,
  type MutReachedSnapshot,
  type NativeAddon,
  type NativeBuildErrorKind,
  type NativeInstance,
};

const TWO_TOKEN_LDFLAGS = new Set(["-L", "-l", "-F"]);
const SAFE_FRAMEWORK_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const SAFE_LDFLAG =
  /^(?:-[LlF][^\s@-][^\s@]*|-pthread|-Wl,-rpath(?:,|=)(?:[^\s@,-][^\s@,]*|@(?:loader_path|executable_path|rpath)(?:\/[^\s@,]*)?)|-Wl,-rpath-link(?:,|=)[^\s@,-][^\s@,]*|-Wl,-(?:weak_)?framework,[A-Za-z_][A-Za-z0-9_.-]*|-Wl,--(?:as-needed|no-as-needed|enable-new-dtags|disable-new-dtags|Bdynamic|Bstatic|whole-archive|no-whole-archive)|(?:\/|[A-Za-z]:[\\/])[^\s@]+(?:\.so(?:\.[0-9]+)*|\.dylib|\.dll\.a|\.a|\.lib))$/;
const SAFE_XLINKER_ARG = /^(?:--(?:as-needed|no-as-needed|enable-new-dtags|disable-new-dtags|Bdynamic|Bstatic|whole-archive|no-whole-archive|export-dynamic)|-export-dynamic|-rpath=[^\s@-][^\s@]*|-rpath-link=[^\s@-][^\s@]*)$/;
const SAFE_XLINKER_PATH = /^(?:[^\s@-][^\s@]*|@(?:loader_path|executable_path|rpath)(?:\/[^\s@]*)?)$/;

/** Keeps only benign linker flags from `pkg-config --libs` (blocks compiler/linker plugins, scripts, output overrides, and `@file` response files). */
export function sanitizeLdflags(flags: readonly string[]): string[] {
  return sanitizeFlagTokens(flags, {
    twoTokenFlags: TWO_TOKEN_LDFLAGS,
    allowTwoTokenArg: (next) => !next.startsWith("@") && !next.startsWith("-"),
    allowSingle: (f) => SAFE_LDFLAG.test(f),
    handleSpecial(tokens, idx, out) {
      const f = tokens[idx]!;
      if (f === "-framework" || f === "-weak_framework") {
        const next = tokens[idx + 1];
        if (next === undefined) return idx;
        if (SAFE_FRAMEWORK_NAME.test(next)) out.push(f, next);
        return idx + 1;
      }
      if (f !== "-Xlinker") return undefined;
      const next = tokens[idx + 1];
      if (next === undefined) return idx;
      if ((next === "-rpath" || next === "-rpath-link") && tokens[idx + 2] === "-Xlinker") {
        const pathArg = tokens[idx + 3];
        if (pathArg !== undefined && SAFE_XLINKER_PATH.test(pathArg)) {
          out.push(f, next, "-Xlinker", pathArg);
        }
        return idx + (pathArg !== undefined ? 3 : 2);
      }
      if (SAFE_XLINKER_ARG.test(next)) {
        out.push(f, next);
      }
      return idx + 1;
    },
  });
}

const pkgLibsCache = new Map<string, readonly string[]>();
registerHeaderCheckCacheClearer(() => pkgLibsCache.clear());

/** Fetches sanitized `--libs` linker flags for `pkg-config` package `pkg` (cached with `PKG_CONFIG_*` env vars). */
export function pkgConfigLibs(pkg: string): readonly string[] {
  return cachedPkgConfigQuery(pkgLibsCache, pkg, [], ["--libs"], (out) =>
    sanitizeLdflags(splitShellFlags(out)),
  );
}

export const NATIVE_CFLAGS: readonly string[] = [
  "-std=gnu11",
  "-O2",
  "-ffp-contract=off",
  "-fno-fast-math",
  "-fexcess-precision=standard",
  "-shared",
  "-fPIC",
  "-w",
];

export const DARWIN_NATIVE_CFLAGS: readonly string[] = [
  "-std=gnu11",
  "-O2",
  "-ffp-contract=off",
  "-fno-fast-math",
  "-dynamiclib",
  "-undefined",
  "dynamic_lookup",
  "-fPIC",
  "-w",
];

export const WIN32_NATIVE_CFLAGS: readonly string[] = [
  "-std=gnu11",
  "-O2",
  "-ffp-contract=off",
  "-fno-fast-math",
  "-shared",
  "-DWIN32_LEAN_AND_MEAN",
  "-DNOMINMAX",
  "-w",
];

export const NATIVE_EXE_CFLAGS: readonly string[] = [
  "-std=gnu11",
  "-O2",
  "-ffp-contract=off",
  "-fno-fast-math",
  "-fexcess-precision=standard",
  "-w",
];

export const DARWIN_NATIVE_EXE_CFLAGS: readonly string[] = [
  "-std=gnu11",
  "-O2",
  "-ffp-contract=off",
  "-fno-fast-math",
  "-w",
];

export const WIN32_NATIVE_EXE_CFLAGS: readonly string[] = [
  "-std=gnu11",
  "-O2",
  "-ffp-contract=off",
  "-fno-fast-math",
  "-DWIN32_LEAN_AND_MEAN",
  "-DNOMINMAX",
  "-w",
];

interface NodeApiHeadersPkg {
  readonly include_dir?: string;
  readonly def_paths?: { readonly node_api_def?: string };
}

const nativeRequire = createRequire(import.meta.url);
let importLibTmpSeq = 0;

function loadNodeApiHeadersPkg(): NodeApiHeadersPkg | undefined {
  try {
    return nativeRequire("node-api-headers") as NodeApiHeadersPkg;
  } catch {
    return undefined;
  }
}

/** Resolves a directory containing `node_api.h` (`TRIAD_NODE_INCLUDE_DIR`, Node installation, or `node-api-headers`). */
export function resolveNodeIncludeDir(overrideDir?: string): string | undefined {
  if (overrideDir !== undefined) {
    if (overrideDir.trim().length === 0) return undefined;
    const cand = resolve(overrideDir);
    return existsSync(join(cand, "node_api.h")) ? cand : undefined;
  }
  const envInc = process.env.TRIAD_NODE_INCLUDE_DIR?.trim();
  const cands = [
    ...(envInc ? [resolve(envInc)] : []),
    resolve(process.execPath, "../../include/node"),
    resolve(safeRealpath(process.execPath), "../../include/node"),
    ...(loadNodeApiHeadersPkg()?.include_dir ? [resolve(loadNodeApiHeadersPkg()!.include_dir!)] : []),
  ];
  return cands.find((c) => existsSync(join(c, "node_api.h")));
}

/**
 * Generates (and caches in `cacheDir`) a MinGW/Clang GNU import library (`node-api-*.a`) from
 * `node-api-headers` `node_api.def` via `llvm-dlltool` or `dlltool` so Windows PE `.node` addons link against `node.exe`.
 */
export function ensureWindowsNodeImportLib(
  cacheDir: string,
  ccBin: string,
  makeError: BuildErrorFactory = makeNativeError,
): string {
  mkdirSync(cacheDir, { recursive: true });
  const defPath = loadNodeApiHeadersPkg()?.def_paths?.node_api_def;
  if (!defPath || !existsSync(defPath)) {
    throw makeError(
      "toolchain",
      "C backend: node-api-headers (def/node_api.def) not found for Windows native linking",
    );
  }
  const defHash = hashCacheKey([process.arch, readFileSync(defPath, "utf8")]).slice(0, 16);
  const libPath = join(cacheDir, `node-api-${process.arch}-${defHash}.a`);
  if (existsSync(libPath)) {
    try {
      if (statSync(libPath).size > 0) {
        touchCacheEntry(libPath);
        return libPath;
      }
    } catch {
      // Regenerate below if stat fails.
    }
  }

  const machine = process.arch === "arm64" ? "arm64" : process.arch === "ia32" ? "i386" : "i386:x86-64";
  const toolCands: { readonly bin: string; readonly args: readonly string[] }[] = [];
  if (process.env.TRIAD_DLLTOOL !== undefined) {
    toolCands.push(
      resolveToolCommand(
        process.env.TRIAD_DLLTOOL,
        true,
        "llvm-dlltool",
        "C backend: empty TRIAD_DLLTOOL command",
        makeError,
      ),
    );
  } else {
    if (ccBin.includes("/") || ccBin.includes("\\")) {
      const ccDir = dirname(ccBin);
      for (const name of ["llvm-dlltool.exe", "llvm-dlltool", "dlltool.exe", "dlltool"]) {
        const sibling = join(ccDir, name);
        if (existsSync(sibling)) toolCands.push({ bin: sibling, args: [] });
      }
    }
    toolCands.push({ bin: "llvm-dlltool", args: [] }, { bin: "dlltool", args: [] });
  }

  const tmpLib = `${libPath}.${process.pid}.${threadId}.${++importLibTmpSeq}.tmp.a`;
  let renamed = false;
  try {
    let built = false;
    for (const cand of toolCands) {
      try {
        execFileSync(
          cand.bin,
          [...cand.args, "-m", machine, "-d", defPath, "-D", "node.exe", "-l", tmpLib],
          { stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
        );
        built = true;
        break;
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code && TOOLCHAIN_SPAWN_ERRNOS.has(code)) {
          continue;
        }
        throw makeError(
          "toolchain",
          `C backend: failed to generate Windows Node-API import library with '${cand.bin}':\n${errorDetail(e).trim()}`,
        );
      }
    }
    if (!built) {
      throw makeError(
        "toolchain",
        "C backend: Windows native C builds require llvm-dlltool (from LLVM or MSYS2 UCRT64) to generate the Node-API import library",
      );
    }
    renamed = installTempFileAtomic({
      tmpPath: tmpLib,
      outPath: libPath,
      backendLabel: "C backend",
      artifactLabel: "Node-API import library",
      makeError,
    });
  } finally {
    if (!renamed) rmSync(tmpLib, { force: true });
  }
  return libPath;
}

export interface BuildNativeOptions {
  readonly cc?: string;
  readonly nodeIncludeDir?: string;
  readonly cacheDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly pruneMaxEntries?: number;
  readonly pruneMaxAgeMs?: number;
  readonly cPackages?: readonly string[];
  readonly cIncludeDirs?: readonly string[];
  readonly cSources?: readonly string[];
  readonly extraCflags?: readonly string[];
  readonly extraLdflags?: readonly string[];
  /** C compiler optimization level (`"O2"` default; `"O1"` for mutation addons; `"O3"` for `--release` builds). */
  readonly optimize?: "O1" | "O2" | "O3";
}

export interface BuildNativeResult {
  readonly path: string;
  readonly hash: string;
  readonly cached: boolean;
}

interface ResolvedCompilerToolchain {
  readonly platform: NodeJS.Platform;
  readonly cc: string;
  readonly ccArgs: readonly string[];
}

interface ResolvedToolchain extends ResolvedCompilerToolchain {
  readonly inc: string;
}

const loadedAddons = new Map<string, NativeAddon>();
const makeNativeError = (kind: NativeBuildErrorKind, message: string): NativeBuildError =>
  new NativeBuildError(kind, message);

/** Merges `ir.cSpecs` (`c:<pkg>:...` and `c:local:...`) with caller-provided `BuildNativeOptions`. */
export function collectIrNativeBuildOptions(
  ir: IrModule,
  base?: BuildNativeOptions,
): BuildNativeOptions {
  const pkgSet = new Set<string>(base?.cPackages ?? []);
  const incSet = new Set<string>(base?.cIncludeDirs ?? []);
  const srcSet = new Set<string>(base?.cSources ?? []);
  for (const s of ir.cSpecs ?? []) {
    if (s.pkgs && s.pkgs.length > 0) {
      for (const p of s.pkgs) pkgSet.add(p);
    } else if (s.kind !== "local" && s.pkg !== "local") {
      pkgSet.add(s.pkg);
    }
    if (s.includeDir) incSet.add(s.includeDir);
    if (s.sourceFile) srcSet.add(s.sourceFile);
  }
  const cPackages = [...pkgSet].sort();
  const cIncludeDirs = [...incSet].sort();
  const cSources = [...srcSet].sort();
  return {
    ...base,
    ...(cPackages.length > 0 ? { cPackages } : {}),
    ...(cIncludeDirs.length > 0 ? { cIncludeDirs } : {}),
    ...(cSources.length > 0 ? { cSources } : {}),
  };
}

function resolveCompilerToolchain(opts?: BuildNativeOptions): ResolvedCompilerToolchain {
  const platform = opts?.platform ?? process.platform;
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") {
    throw new NativeBuildError(
      "toolchain",
      `C backend: unsupported platform '${platform}'; native C builds require Linux, macOS, or Windows`,
    );
  }

  const defaultCc = platform === "win32" ? "clang" : "cc";
  const rawCc = opts?.cc !== undefined ? opts.cc : (process.env.CC || defaultCc);
  const tool = resolveToolCommand(
    rawCc,
    opts?.cc !== undefined,
    defaultCc,
    "C backend: empty C compiler command",
    makeNativeError,
  );
  return { platform, cc: tool.bin, ccArgs: tool.args };
}

function resolveToolchain(opts?: BuildNativeOptions): ResolvedToolchain {
  const base = resolveCompilerToolchain(opts);
  const inc = resolveNodeIncludeDir(opts?.nodeIncludeDir);
  if (!inc) {
    const missingTarget =
      opts?.nodeIncludeDir !== undefined
        ? resolve(opts.nodeIncludeDir)
        : resolve(process.execPath, "../../include/node");
    throw new NativeBuildError(
      "toolchain",
      `C backend: Node-API headers (node_api.h) not found at ${missingTarget}`,
    );
  }
  return { ...base, inc };
}

/** Creates and verifies a private (`0o700`, owned by current uid, non-symlink) cache directory. */
export function ensurePrivateCacheDir(overrideDir?: string): string {
  return ensurePrivateCacheDirWith(overrideDir, "triad-native", "C backend", makeNativeError);
}

function resolvePkgFlags(opts?: BuildNativeOptions): {
  readonly cflags: readonly string[];
  readonly ldflags: readonly string[];
  readonly cSources: readonly string[];
} {
  const cflags: string[] = [];
  const ldflags: string[] = [];
  if (opts?.cIncludeDirs && opts.cIncludeDirs.length > 0) {
    const uniqDirs = [...new Set(opts.cIncludeDirs)].sort();
    for (const dir of uniqDirs) {
      if (dir.length > 0 && !dir.startsWith("@")) {
        cflags.push("-I", dir);
      }
    }
  }
  if (opts?.cPackages && opts.cPackages.length > 0) {
    const uniqPkgs = [...new Set(opts.cPackages)].sort();
    for (const pkg of uniqPkgs) {
      cflags.push(...pkgConfigCflags(pkg));
      ldflags.push(...pkgConfigLibs(pkg));
    }
  }
  if (opts?.extraCflags) cflags.push(...sanitizeCflags(opts.extraCflags));
  if (opts?.extraLdflags) ldflags.push(...sanitizeLdflags(opts.extraLdflags));
  const cSources = [...new Set((opts?.cSources ?? []).map((s) => resolve(s)))].sort();
  return { cflags, ldflags, cSources };
}

function resolveBaseCflags(
  optimize?: "O1" | "O2" | "O3",
  platform: NodeJS.Platform = process.platform,
  executable = false,
): readonly string[] {
  const base = executable
    ? platform === "darwin"
      ? DARWIN_NATIVE_EXE_CFLAGS
      : platform === "win32"
        ? WIN32_NATIVE_EXE_CFLAGS
        : NATIVE_EXE_CFLAGS
    : platform === "darwin"
      ? DARWIN_NATIVE_CFLAGS
      : platform === "win32"
        ? WIN32_NATIVE_CFLAGS
        : NATIVE_CFLAGS;
  if (optimize === "O1" || optimize === "O3") {
    return base.map((f) => (f === "-O2" ? `-${optimize}` : f));
  }
  return base;
}

function fingerprintCSources(cSources: readonly string[], cflags: readonly string[]): string {
  if (cSources.length === 0) return "";
  const parts: string[] = [];
  for (const src of cSources) {
    try {
      const real = safeRealpath(src);
      const bytes = readFileSync(real);
      const incFp = fingerprintCIncludes(bytes.toString("utf8"), [...cflags, "-I", dirname(real)]);
      parts.push(
        `src\0${real}\0${bytes.byteLength}\0${hashCacheKey([bytes.toString("hex"), incFp])}`,
      );
    } catch {
      parts.push(`missing\0${src}`);
    }
  }
  return hashCacheKey(parts);
}

function computeCacheHash(
  cSource: string,
  tc: ResolvedToolchain,
  baseCflags: readonly string[],
  cflags: readonly string[],
  ldflags: readonly string[],
  cSources: readonly string[],
): string {
  const ccVer = getToolVersionFingerprint(tc.cc, tc.ccArgs);
  const hdrFp = fingerprintCIncludes(cSource, [...cflags, `-I${tc.inc}`]);
  const libsFp = fingerprintCLibs(ldflags);
  const srcsFp = fingerprintCSources(cSources, cflags);
  return hashCacheKey([
    tc.cc,
    tc.ccArgs.join("\0"),
    ccVer,
    tc.inc,
    baseCflags.join(" "),
    cflags.join("\0"),
    ldflags.join("\0"),
    hdrFp,
    libsFp,
    srcsFp,
    tc.platform,
    process.arch,
    process.version,
    process.versions.modules ?? "",
    cSource,
  ]);
}

function computeExeCacheHash(
  cSource: string,
  tc: ResolvedCompilerToolchain,
  baseCflags: readonly string[],
  cflags: readonly string[],
  ldflags: readonly string[],
  cSources: readonly string[],
): string {
  const ccVer = getToolVersionFingerprint(tc.cc, tc.ccArgs);
  const hdrFp = fingerprintCIncludes(cSource, cflags);
  const libsFp = fingerprintCLibs(ldflags);
  const srcsFp = fingerprintCSources(cSources, cflags);
  return hashCacheKey([
    "exe",
    tc.cc,
    tc.ccArgs.join("\0"),
    ccVer,
    baseCflags.join(" "),
    cflags.join("\0"),
    ldflags.join("\0"),
    hdrFp,
    libsFp,
    srcsFp,
    tc.platform,
    process.arch,
    cSource,
  ]);
}

function compileToPath(
  cSource: string,
  outPath: string,
  tc: ResolvedToolchain,
  baseCflags: readonly string[],
  cflags: readonly string[],
  ldflags: readonly string[],
  cSources: readonly string[],
): void {
  const winImportArgs =
    tc.platform === "win32" ? [ensureWindowsNodeImportLib(dirname(outPath), tc.cc, makeNativeError)] : [];
  const trailingLibs =
    tc.platform === "darwin" ? ["-lm"] : tc.platform === "win32" ? winImportArgs : ["-lm", "-pthread"];
  runAtomicCachedCompile({
    cSource,
    outPath,
    outExt: ".node",
    backendLabel: "C backend",
    artifactLabel: "cached addon",
    makeError: makeNativeError,
    compile({ srcPath, tmpOut }) {
      execBuildTool({
        bin: tc.cc,
        args: [
          ...tc.ccArgs,
          ...baseCflags,
          `-I${tc.inc}`,
          ...cflags,
          srcPath,
          ...cSources,
          "-o",
          tmpOut,
          ...ldflags,
          ...trailingLibs,
        ],
        backendLabel: "C backend",
        toolRole: "C compiler",
        failAction: "failed to compile generated Node-API addon",
        makeError: makeNativeError,
      });
    },
  });
}

function compileExecutableToPath(
  cSource: string,
  outPath: string,
  outExt: string,
  tc: ResolvedCompilerToolchain,
  baseCflags: readonly string[],
  cflags: readonly string[],
  ldflags: readonly string[],
  cSources: readonly string[],
): void {
  const trailingLibs =
    tc.platform === "darwin" ? ["-lm"] : tc.platform === "win32" ? ["-lshell32"] : ["-lm", "-pthread"];
  runAtomicCachedCompile({
    cSource,
    outPath,
    outExt,
    backendLabel: "C backend",
    artifactLabel: "cached native executable",
    makeError: makeNativeError,
    compile({ srcPath, tmpOut }) {
      execBuildTool({
        bin: tc.cc,
        args: [
          ...tc.ccArgs,
          ...baseCflags,
          ...cflags,
          srcPath,
          ...cSources,
          "-o",
          tmpOut,
          ...ldflags,
          ...trailingLibs,
        ],
        backendLabel: "C backend",
        toolRole: "C compiler",
        failAction: "failed to compile native executable",
        makeError: makeNativeError,
      });
    },
  });
}

/** Compiles (or fetches from private `0o700` cache) a Node-API `.node` shared library for `cSource`. */
export function buildNativeAddon(cSource: string, opts?: BuildNativeOptions): BuildNativeResult {
  const tc = resolveToolchain(opts);
  const baseCflags = resolveBaseCflags(opts?.optimize, tc.platform, false);
  const { cflags, ldflags, cSources } = resolvePkgFlags(opts);
  const hash = computeCacheHash(cSource, tc, baseCflags, cflags, ldflags, cSources);
  return buildCachedArtifact({
    hash,
    ext: ".node",
    cacheDir: opts?.cacheDir,
    defaultSubdir: "triad-native",
    backendLabel: "C backend",
    makeError: makeNativeError,
    pruneMaxEntries: opts?.pruneMaxEntries,
    pruneMaxAgeMs: opts?.pruneMaxAgeMs,
    compile: (outPath) => compileToPath(cSource, outPath, tc, baseCflags, cflags, ldflags, cSources),
  });
}

/** Compiles (or fetches from private `0o700` cache) a standalone native executable without Node-API headers. */
export function buildNativeExecutable(cSource: string, opts?: BuildNativeOptions): BuildNativeResult {
  const tc = resolveCompilerToolchain(opts);
  const baseCflags = resolveBaseCflags(opts?.optimize, tc.platform, true);
  const { cflags, ldflags, cSources } = resolvePkgFlags(opts);
  const hash = computeExeCacheHash(cSource, tc, baseCflags, cflags, ldflags, cSources);
  const ext = tc.platform === "win32" ? ".exe" : ".bin";
  return buildCachedArtifact({
    hash,
    ext,
    cacheDir: opts?.cacheDir,
    defaultSubdir: "triad-native",
    backendLabel: "C backend",
    makeError: makeNativeError,
    pruneMaxEntries: opts?.pruneMaxEntries,
    pruneMaxAgeMs: opts?.pruneMaxAgeMs,
    compile: (outPath) =>
      compileExecutableToPath(cSource, outPath, ext, tc, baseCflags, cflags, ldflags, cSources),
  });
}

/** Loads a compiled `.node` addon via `process.dlopen`, caching the module handle per canonical path. */
export function loadNativeAddon(addonPath: string): NativeAddon {
  return loadCachedByPath({
    filePath: addonPath,
    cache: loadedAddons,
    backendLabel: "C backend",
    artifactLabel: "Node-API addon",
    makeError: makeNativeError,
    load(canon, prev) {
      if (prev) return prev;
      const mod = { exports: {} as NativeAddon };
      process.dlopen(mod, canon);
      if (typeof mod.exports?.createInstance !== "function") {
        throw new NativeBuildError(
          "compile",
          `C backend: loaded addon '${canon}' does not export createInstance()`,
        );
      }
      return mod.exports;
    },
  });
}

/** Convenience helper that builds (cached) and loads a Node-API addon. */
export function buildAndLoadNativeAddon(
  cSource: string,
  opts?: BuildNativeOptions,
): BuildNativeResult & { readonly addon: NativeAddon } {
  const built = buildNativeAddon(cSource, opts);
  return { ...built, addon: loadNativeAddon(built.path) };
}
