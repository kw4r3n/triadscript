// Stage 2B-2: Cached Linux Node-API `.node` addon builder for TriadScript C backend.
// Maintains a private (`0o700`, uid-verified) cache with atomic temp+rename and age-based pruning,
// distinguishing toolchain/environment failures (CLI exit 2) from generated C compilation failures (CLI exit 70).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  DEFAULT_PRUNE_MAX_AGE_MS,
  DEFAULT_PRUNE_MAX_ENTRIES,
  NativeBuildError,
  TOOLCHAIN_SPAWN_ERRNOS,
  ensurePrivateCacheDirWith,
  errorDetail,
  pruneCacheDir,
  resolveToolCommand,
  runAtomicCachedCompile,
  safeRealpath,
  touchCacheEntry,
  type NativeBuildErrorKind,
} from "./build-cache.ts";
import {
  CHECK_SLICE_OVERLAP_SYMBOL,
  LIVE_ALLOCS_SYMBOL,
  LIVE_MANAGED_HANDLES_SYMBOL,
  type NativeAddon,
  type NativeInstance,
} from "./wasm-runtime.ts";

export {
  CHECK_SLICE_OVERLAP_SYMBOL,
  DEFAULT_PRUNE_MAX_AGE_MS,
  DEFAULT_PRUNE_MAX_ENTRIES,
  LIVE_ALLOCS_SYMBOL,
  LIVE_MANAGED_HANDLES_SYMBOL,
  NativeBuildError,
  pruneCacheDir,
  type NativeAddon,
  type NativeBuildErrorKind,
  type NativeInstance,
};

// shortcut: Linux-only `-shared -fPIC` Node-API flags in Stage 2; extend for macOS (`-dynamiclib -undefined dynamic_lookup`) and Windows when cross-platform native builds are added.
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

export interface BuildNativeOptions {
  readonly cc?: string;
  readonly nodeIncludeDir?: string;
  readonly cacheDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly pruneMaxEntries?: number;
  readonly pruneMaxAgeMs?: number;
}

export interface BuildNativeResult {
  readonly path: string;
  readonly hash: string;
  readonly cached: boolean;
}

interface ResolvedToolchain {
  readonly cc: string;
  readonly ccArgs: readonly string[];
  readonly inc: string;
}

const loadedAddons = new Map<string, NativeAddon>();
const makeNativeError = (kind: NativeBuildErrorKind, message: string): NativeBuildError =>
  new NativeBuildError(kind, message);

function resolveToolchain(opts?: BuildNativeOptions): ResolvedToolchain {
  const platform = opts?.platform ?? process.platform;
  if (platform !== "linux") {
    throw new NativeBuildError(
      "toolchain",
      `C backend: unsupported platform '${platform}'; Stage 2 native builds require Linux`,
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
  return { cc: tool.bin, ccArgs: tool.args, inc };
}

/** Creates and verifies a private (`0o700`, owned by current uid, non-symlink) cache directory. */
export function ensurePrivateCacheDir(overrideDir?: string): string {
  return ensurePrivateCacheDirWith(overrideDir, "triad-native", "C backend", makeNativeError);
}

function computeCacheHash(cSource: string, tc: ResolvedToolchain): string {
  return createHash("sha256")
    .update(tc.cc)
    .update("\0")
    .update(tc.ccArgs.join("\0"))
    .update("\0")
    .update(tc.inc)
    .update("\0")
    .update(NATIVE_CFLAGS.join(" "))
    .update("\0")
    .update(process.platform)
    .update("\0")
    .update(process.arch)
    .update("\0")
    .update(process.version)
    .update("\0")
    .update(process.versions.modules ?? "")
    .update("\0")
    .update(cSource)
    .digest("hex")
    .slice(0, 32);
}

function compileToPath(cSource: string, outPath: string, tc: ResolvedToolchain): void {
  runAtomicCachedCompile({
    cSource,
    outPath,
    outExt: ".node",
    backendLabel: "C backend",
    artifactLabel: "cached addon",
    makeError: makeNativeError,
    compile({ srcPath, tmpOut }) {
      try {
        execFileSync(
          tc.cc,
          [...tc.ccArgs, ...NATIVE_CFLAGS, `-I${tc.inc}`, srcPath, "-o", tmpOut, "-lm"],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch (e) {
        const err = e as { code?: string };
        if (err.code && TOOLCHAIN_SPAWN_ERRNOS.has(err.code)) {
          throw new NativeBuildError(
            "toolchain",
            `C backend: C compiler '${tc.cc}' is unavailable (${err.code})`,
          );
        }
        throw new NativeBuildError(
          "compile",
          `C backend: failed to compile generated Node-API addon with '${tc.cc}':\n${errorDetail(e).trim()}`,
        );
      }
    },
  });
}

/** Compiles (or fetches from private `0o700` cache) a Node-API `.node` shared library for `cSource`. */
export function buildNativeAddon(cSource: string, opts?: BuildNativeOptions): BuildNativeResult {
  const tc = resolveToolchain(opts);
  const hash = computeCacheHash(cSource, tc);
  const dir = ensurePrivateCacheDir(opts?.cacheDir);
  const fileName = `${hash}.node`;
  const outPath = join(dir, fileName);

  if (existsSync(outPath)) {
    touchCacheEntry(outPath);
    return { path: outPath, hash, cached: true };
  }

  compileToPath(cSource, outPath, tc);
  pruneCacheDir(dir, basename(outPath), {
    ...(opts?.pruneMaxEntries !== undefined ? { maxEntries: opts.pruneMaxEntries } : {}),
    ...(opts?.pruneMaxAgeMs !== undefined ? { maxAgeMs: opts.pruneMaxAgeMs } : {}),
  });
  return { path: outPath, hash, cached: false };
}

/** Loads a compiled `.node` addon via `process.dlopen`, caching the module handle per canonical path. */
export function loadNativeAddon(addonPath: string): NativeAddon {
  const canon = safeRealpath(resolve(addonPath));
  const cached = loadedAddons.get(canon);
  if (cached) return cached;
  const mod = { exports: {} as NativeAddon };
  try {
    process.dlopen(mod, canon);
  } catch (e) {
    throw new NativeBuildError(
      "compile",
      `C backend: failed to load Node-API addon '${canon}': ${(e as Error).message}`,
    );
  }
  if (typeof mod.exports?.createInstance !== "function") {
    throw new NativeBuildError(
      "compile",
      `C backend: loaded addon '${canon}' does not export createInstance()`,
    );
  }
  loadedAddons.set(canon, mod.exports);
  return mod.exports;
}

/** Convenience helper that builds (cached) and loads a Node-API addon. */
export function buildAndLoadNativeAddon(
  cSource: string,
  opts?: BuildNativeOptions,
): BuildNativeResult & { readonly addon: NativeAddon } {
  const built = buildNativeAddon(cSource, opts);
  return { ...built, addon: loadNativeAddon(built.path) };
}
