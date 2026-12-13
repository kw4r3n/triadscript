// Stage 2B-2: Cached Node-API `.node` addon builder for TriadScript C backend (Linux, macOS, Windows Clang/LLVM).
// Maintains a private cache with atomic temp+rename and age-based pruning,
// distinguishing toolchain/environment failures (CLI exit 2) from generated C compilation failures (CLI exit 70).
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  buildWindowsNodeImportLib,
  findNodeIncludeDirPath,
  loadNodeApiHeadersPkg,
  sanitizeLdflags,
} from "@kw4r3n/triad-core/internal/native-build";
import {
  DEFAULT_PRUNE_MAX_AGE_MS,
  DEFAULT_PRUNE_MAX_ENTRIES,
  NativeBuildError,
  buildCachedArtifact,
  ensurePrivateCacheDirWith,
  execBuildTool,
  fingerprintCIncludes,
  fingerprintCLibs,
  fingerprintCSources,
  getToolVersionFingerprint,
  hashCacheKey,
  loadCachedByPath,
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
import { sanitizeCflags } from "./cdecl.ts";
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

export { sanitizeLdflags };

const pkgLibsCache = new Map<string, readonly string[]>();
registerHeaderCheckCacheClearer(() => pkgLibsCache.clear());

/** Fetches sanitized `--libs` linker flags for `pkg-config` package `pkg` (cached with `PKG_CONFIG_*` env vars). */
export function pkgConfigLibs(pkg: string): readonly string[] {
  return cachedPkgConfigQuery(pkgLibsCache, pkg, [], ["--libs"], (out) =>
    sanitizeLdflags(splitShellFlags(out)),
  );
}

export type HostPlatform =
  | "aix"
  | "android"
  | "darwin"
  | "freebsd"
  | "haiku"
  | "linux"
  | "openbsd"
  | "sunos"
  | "win32"
  | "cygwin"
  | "netbsd"
  | (string & {});

function resolveBaseCflags(
  optimize: "O1" | "O2" | "O3" = "O2",
  platform: HostPlatform = process.platform,
  executable = false,
): readonly string[] {
  const optFlag = optimize === "O1" || optimize === "O3" ? `-${optimize}` : "-O2";
  const common = ["-std=gnu11", optFlag, "-ffp-contract=off", "-fno-fast-math"];
  if (platform === "darwin") {
    return executable
      ? [...common, "-w"]
      : [...common, "-dynamiclib", "-undefined", "dynamic_lookup", "-fPIC", "-w"];
  }
  if (platform === "win32") {
    return executable
      ? [...common, "-DWIN32_LEAN_AND_MEAN", "-DNOMINMAX", "-w"]
      : [...common, "-shared", "-DWIN32_LEAN_AND_MEAN", "-DNOMINMAX", "-w"];
  }
  return executable
    ? [...common, "-fexcess-precision=standard", "-w"]
    : [...common, "-fexcess-precision=standard", "-shared", "-fPIC", "-w"];
}

export const NATIVE_CFLAGS: readonly string[] = resolveBaseCflags("O2", "linux", false);

/** Resolves a directory containing `node_api.h` (`TRIAD_NODE_INCLUDE_DIR`, Node installation, or `node-api-headers`). */
export function resolveNodeIncludeDir(overrideDir?: string): string | undefined {
  return findNodeIncludeDirPath({
    ...(overrideDir !== undefined ? { overrideDir } : {}),
    fromUrl: import.meta.url,
  });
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
  const defPath = loadNodeApiHeadersPkg(import.meta.url)?.def_paths?.node_api_def;
  if (!defPath || !existsSync(defPath)) {
    throw makeError(
      "toolchain",
      "C backend: node-api-headers (def/node_api.def) not found for Windows native linking",
    );
  }
  const res = buildWindowsNodeImportLib({
    cacheDir,
    ccBin,
    defPath,
    ...(process.env.TRIAD_DLLTOOL !== undefined ? { dlltoolEnv: process.env.TRIAD_DLLTOOL } : {}),
    onCacheHit: touchCacheEntry,
  });
  if (res.ok) return res.libPath;
  if (res.kind === "empty-dlltool") {
    throw makeError("toolchain", `C backend: ${res.message}`);
  }
  if (res.kind === "exec-failed") {
    throw makeError(
      "toolchain",
      `C backend: failed to generate Windows Node-API import library ${res.message}`,
    );
  }
  if (res.kind === "install-failed") {
    throw makeError("toolchain", `C backend: failed to install Node-API import library '${res.message}'`);
  }
  throw makeError(
    "toolchain",
    "C backend: Windows native C builds require llvm-dlltool (from LLVM or MSYS2 UCRT64) to generate the Node-API import library",
  );
}

export interface BuildNativeOptions {
  readonly cc?: string;
  readonly nodeIncludeDir?: string;
  readonly cacheDir?: string;
  readonly platform?: HostPlatform;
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
  readonly platform: HostPlatform;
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

function buildNativeTarget(
  cSource: string,
  executable: boolean,
  opts?: BuildNativeOptions,
): BuildNativeResult {
  const addonTc = executable ? undefined : resolveToolchain(opts);
  const tc: ResolvedCompilerToolchain = addonTc ?? resolveCompilerToolchain(opts);
  const incDir = addonTc?.inc;
  const baseCflags = resolveBaseCflags(opts?.optimize, tc.platform, executable);
  const { cflags, ldflags, cSources } = resolvePkgFlags(opts);
  const ccVer = getToolVersionFingerprint(tc.cc, tc.ccArgs);
  const hdrFp = fingerprintCIncludes(cSource, incDir ? [...cflags, `-I${incDir}`] : cflags);
  const libsFp = fingerprintCLibs(ldflags);
  const srcsFp = fingerprintCSources(cSources, cflags);
  const hashParts: string[] = [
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
  ];
  if (executable) {
    hashParts.unshift("exe");
  } else {
    hashParts.push(incDir ?? "", process.version, process.versions.modules ?? "");
  }
  const hash = hashCacheKey(hashParts);
  const ext = executable ? (tc.platform === "win32" ? ".exe" : ".bin") : ".node";
  return buildCachedArtifact({
    hash,
    ext,
    cacheDir: opts?.cacheDir,
    defaultSubdir: "triad-native",
    backendLabel: "C backend",
    makeError: makeNativeError,
    pruneMaxEntries: opts?.pruneMaxEntries,
    pruneMaxAgeMs: opts?.pruneMaxAgeMs,
    compile(outPath) {
      const trailingLibs =
        tc.platform === "darwin"
          ? ["-lm"]
          : tc.platform === "win32"
            ? executable
              ? ["-lshell32"]
              : [ensureWindowsNodeImportLib(dirname(outPath), tc.cc, makeNativeError)]
            : ["-lm", "-pthread"];
      const incArgs = incDir ? [`-I${incDir}`] : [];
      runAtomicCachedCompile({
        cSource,
        outPath,
        outExt: ext,
        backendLabel: "C backend",
        artifactLabel: executable ? "cached native executable" : "cached addon",
        makeError: makeNativeError,
        compile({ srcPath, tmpOut }) {
          execBuildTool({
            bin: tc.cc,
            args: [
              ...tc.ccArgs,
              ...baseCflags,
              ...incArgs,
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
            failAction: executable
              ? "failed to compile native executable"
              : "failed to compile generated Node-API addon",
            makeError: makeNativeError,
          });
        },
      });
    },
  });
}

/** Compiles (or fetches from private `0o700` cache) a Node-API `.node` shared library for `cSource`. */
export function buildNativeAddon(cSource: string, opts?: BuildNativeOptions): BuildNativeResult {
  return buildNativeTarget(cSource, false, opts);
}

/** Compiles (or fetches from private `0o700` cache) a standalone native executable without Node-API headers. */
export function buildNativeExecutable(cSource: string, opts?: BuildNativeOptions): BuildNativeResult {
  return buildNativeTarget(cSource, true, opts);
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
