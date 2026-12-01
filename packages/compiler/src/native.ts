// Stage 2B-2: Cached Linux Node-API `.node` addon builder for TriadScript C backend.
// Maintains a private (`0o700`, uid-verified) cache with atomic temp+rename and age-based pruning,
// distinguishing toolchain/environment failures (CLI exit 2) from generated C compilation failures (CLI exit 70).
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  DEFAULT_PRUNE_MAX_AGE_MS,
  DEFAULT_PRUNE_MAX_ENTRIES,
  NativeBuildError,
  ensurePrivateCacheDirWith,
  fingerprintCIncludes,
  getToolVersionFingerprint,
  pruneCacheDir,
  resolveToolCommand,
  runAtomicCachedCompile,
  safeRealpath,
  splitShellFlags,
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
  /^(?:-[LlF][^\s@-][^\s@]*|-pthread|-Wl,-rpath(?:,|=)(?:[^\s@,-][^\s@,]*|@(?:loader_path|executable_path|rpath)(?:\/[^\s@,]*)?)|-Wl,-rpath-link(?:,|=)[^\s@,-][^\s@,]*|-Wl,-(?:weak_)?framework,[A-Za-z_][A-Za-z0-9_.-]*|-Wl,--(?:as-needed|no-as-needed|enable-new-dtags|disable-new-dtags|Bdynamic|Bstatic|whole-archive|no-whole-archive)|\/[^\s@]+(?:\.so(?:\.[0-9]+)*|\.dylib|\.a))$/;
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

// shortcut: Linux (`-shared`) and macOS (`-dynamiclib`) Node-API builds supported; Windows native C deferred to Phase 2 (Clang/LLVM + node-api-headers).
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

export interface BuildNativeOptions {
  readonly cc?: string;
  readonly nodeIncludeDir?: string;
  readonly cacheDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly pruneMaxEntries?: number;
  readonly pruneMaxAgeMs?: number;
  readonly cPackages?: readonly string[];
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

interface ResolvedToolchain {
  readonly platform: NodeJS.Platform;
  readonly cc: string;
  readonly ccArgs: readonly string[];
  readonly inc: string;
}

const loadedAddons = new Map<string, NativeAddon>();
const makeNativeError = (kind: NativeBuildErrorKind, message: string): NativeBuildError =>
  new NativeBuildError(kind, message);

function resolveToolchain(opts?: BuildNativeOptions): ResolvedToolchain {
  const platform = opts?.platform ?? process.platform;
  if (platform !== "linux" && platform !== "darwin") {
    throw new NativeBuildError(
      "toolchain",
      `C backend: unsupported platform '${platform}'; native C builds require Linux or macOS (on Windows, use --backend=wasm)`,
    );
  }

  let inc: string | undefined;
  if (opts?.nodeIncludeDir !== undefined) {
    const cand = resolve(opts.nodeIncludeDir);
    if (existsSync(join(cand, "node_api.h"))) inc = cand;
    else {
      throw new NativeBuildError(
        "toolchain",
        `C backend: Node-API headers (node_api.h) not found at ${cand}`,
      );
    }
  } else {
    const cands = [
      resolve(process.execPath, "../../include/node"),
      resolve(safeRealpath(process.execPath), "../../include/node"),
    ];
    inc = cands.find((c) => existsSync(join(c, "node_api.h")));
    if (!inc) {
      throw new NativeBuildError(
        "toolchain",
        `C backend: Node-API headers (node_api.h) not found at ${cands[0]}`,
      );
    }
  }

  const rawCc = opts?.cc !== undefined ? opts.cc : (process.env.CC || "cc");
  const tool = resolveToolCommand(
    rawCc,
    opts?.cc !== undefined,
    "cc",
    "C backend: empty C compiler command",
    makeNativeError,
  );
  return { platform, cc: tool.bin, ccArgs: tool.args, inc };
}

/** Creates and verifies a private (`0o700`, owned by current uid, non-symlink) cache directory. */
export function ensurePrivateCacheDir(overrideDir?: string): string {
  return ensurePrivateCacheDirWith(overrideDir, "triad-native", "C backend", makeNativeError);
}

function resolvePkgFlags(opts?: BuildNativeOptions): {
  readonly cflags: readonly string[];
  readonly ldflags: readonly string[];
} {
  const cflags: string[] = [];
  const ldflags: string[] = [];
  if (opts?.cPackages && opts.cPackages.length > 0) {
    const uniqPkgs = [...new Set(opts.cPackages)].sort();
    for (const pkg of uniqPkgs) {
      cflags.push(...pkgConfigCflags(pkg));
      ldflags.push(...pkgConfigLibs(pkg));
    }
  }
  if (opts?.extraCflags) cflags.push(...sanitizeCflags(opts.extraCflags));
  if (opts?.extraLdflags) ldflags.push(...sanitizeLdflags(opts.extraLdflags));
  return { cflags, ldflags };
}

function resolveBaseCflags(
  optimize?: "O1" | "O2" | "O3",
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  const base = platform === "darwin" ? DARWIN_NATIVE_CFLAGS : NATIVE_CFLAGS;
  if (optimize === "O1" || optimize === "O3") {
    return base.map((f) => (f === "-O2" ? `-${optimize}` : f));
  }
  return base;
}

function computeCacheHash(
  cSource: string,
  tc: ResolvedToolchain,
  baseCflags: readonly string[],
  cflags: readonly string[],
  ldflags: readonly string[],
): string {
  const ccVer = getToolVersionFingerprint(tc.cc, tc.ccArgs);
  const hdrFp = fingerprintCIncludes(cSource, [...cflags, `-I${tc.inc}`]);
  return hashCacheKey([
    tc.cc,
    tc.ccArgs.join("\0"),
    ccVer,
    tc.inc,
    baseCflags.join(" "),
    cflags.join("\0"),
    ldflags.join("\0"),
    hdrFp,
    tc.platform,
    process.arch,
    process.version,
    process.versions.modules ?? "",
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
): void {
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
          "-o",
          tmpOut,
          ...ldflags,
          ...(tc.platform === "darwin" ? ["-lm"] : ["-lm", "-pthread"]),
        ],
        backendLabel: "C backend",
        toolRole: "C compiler",
        failAction: "failed to compile generated Node-API addon",
        makeError: makeNativeError,
      });
    },
  });
}

/** Compiles (or fetches from private `0o700` cache) a Node-API `.node` shared library for `cSource`. */
export function buildNativeAddon(cSource: string, opts?: BuildNativeOptions): BuildNativeResult {
  const tc = resolveToolchain(opts);
  const baseCflags = resolveBaseCflags(opts?.optimize, tc.platform);
  const { cflags, ldflags } = resolvePkgFlags(opts);
  const hash = computeCacheHash(cSource, tc, baseCflags, cflags, ldflags);
  return buildCachedArtifact({
    hash,
    ext: ".node",
    cacheDir: opts?.cacheDir,
    defaultSubdir: "triad-native",
    backendLabel: "C backend",
    makeError: makeNativeError,
    pruneMaxEntries: opts?.pruneMaxEntries,
    pruneMaxAgeMs: opts?.pruneMaxAgeMs,
    compile: (outPath) => compileToPath(cSource, outPath, tc, baseCflags, cflags, ldflags),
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
