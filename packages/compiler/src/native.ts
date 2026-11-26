// Stage 2B-2: Cached Linux Node-API `.node` addon builder for TriadScript C backend.
// Maintains a private (`0o700`, uid-verified) cache with atomic temp+rename and age-based pruning,
// distinguishing toolchain/environment failures (CLI exit 2) from generated C compilation failures (CLI exit 70).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { threadId } from "node:worker_threads";
import type { trap } from "@triad/core";

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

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

export const DEFAULT_PRUNE_MAX_ENTRIES = 500;
export const DEFAULT_PRUNE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type NativeBuildErrorKind = "toolchain" | "compile";

/**
 * Error raised while building or loading a native `.node` addon.
 * - `kind === "toolchain"`: missing C compiler, missing Node-API headers, unsupported platform, or unusable cache dir (CLI exit `2`).
 * - `kind === "compile"`: compiler invocation failed on generated C code or addon loading failed (CLI exit `70`).
 */
export class NativeBuildError extends Error {
  readonly kind: NativeBuildErrorKind;
  readonly exitCode: 2 | 70;

  constructor(kind: NativeBuildErrorKind, message: string) {
    super(message);
    this.name = "NativeBuildError";
    this.kind = kind;
    this.exitCode = kind === "toolchain" ? 2 : 70;
  }
}

export type NativeInstance = {
  readonly triad_live_allocs: () => number;
  readonly triad_live_managed_handles: () => number;
  readonly triad_check_slice_overlap: (
    a: unknown,
    b: unknown,
    file?: string,
    line?: number,
    col?: number,
  ) => void;
} & Record<string, (...args: unknown[]) => unknown>;

export interface NativeAddon {
  createInstance(opts?: { readonly trap?: typeof trap }): NativeInstance;
}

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

const TOOLCHAIN_SPAWN_ERRNOS = new Set(["ENOENT", "EACCES", "ENOTDIR", "EISDIR"]);
const loadedAddons = new Map<string, NativeAddon>();
let tmpSeq = 0;

/** Splits a shell-like compiler string (e.g. `CC="ccache gcc -m64"`) respecting quotes and backslash escapes. */
function splitShellFlags(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inArg = false;
  let quote: "'" | '"' | "" = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quote === "'") {
      if (ch === "'") quote = "";
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = "";
      else if (ch === "\\" && i + 1 < s.length && /["\\$`\n]/.test(s[i + 1]!)) cur += s[++i]!;
      else cur += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inArg) {
        out.push(cur);
        cur = "";
        inArg = false;
      }
      continue;
    }
    inArg = true;
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "\\" && i + 1 < s.length) cur += s[++i]!;
    else cur += ch;
  }
  if (inArg) out.push(cur);
  return out;
}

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
  const trimmedCc = rawCc.trim();
  if (trimmedCc.length > 0 && existsSync(trimmedCc)) {
    try {
      if (statSync(trimmedCc).isFile()) {
        return { cc: trimmedCc, ccArgs: [], inc };
      }
    } catch {
      // Fall through to shell flag splitting.
    }
  }
  const parts = splitShellFlags(rawCc);
  if (parts.length === 0) {
    if (opts?.cc !== undefined) {
      throw new NativeBuildError("toolchain", "C backend: empty C compiler command");
    }
    parts.push("cc");
  }
  return { cc: parts[0]!, ccArgs: parts.slice(1), inc };
}

/** Creates and verifies a private (`0o700`, owned by current uid, non-symlink) cache directory. */
export function ensurePrivateCacheDir(overrideDir?: string): string {
  const dir = resolve(
    overrideDir ?? join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "triad-native"),
  );
  let st;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    st = lstatSync(dir);
  } catch (e) {
    throw new NativeBuildError(
      "toolchain",
      `C backend: cache directory ${dir} is not usable: ${(e as Error).message}`,
    );
  }
  if (!st.isDirectory()) {
    throw new NativeBuildError(
      "toolchain",
      `C backend: cache directory ${dir} must be a real directory (not a file or symlink)`,
    );
  }
  if ((process.getuid && st.uid !== process.getuid()) || (st.mode & 0o777) !== 0o700) {
    throw new NativeBuildError(
      "toolchain",
      `C backend: cache directory ${dir} must be private (0700) and owned by the current user`,
    );
  }
  return dir;
}

function touchCacheEntry(filePath: string): void {
  const now = new Date();
  try {
    utimesSync(filePath, now, now);
  } catch {
    // Best-effort LRU refresh; ignore races with concurrent pruning.
  }
}

/**
 * Deletes stale cache files (including orphaned `.tmp*`) older than `maxAgeMs` once the directory
 * exceeds `maxEntries` entries. Concurrent process/worker races are safely ignored.
 */
export function pruneCacheDir(
  dir: string,
  keepName: string,
  opts?: { readonly maxEntries?: number; readonly maxAgeMs?: number },
): void {
  const maxEntries = opts?.maxEntries ?? DEFAULT_PRUNE_MAX_ENTRIES;
  const maxAgeMs = opts?.maxAgeMs ?? DEFAULT_PRUNE_MAX_AGE_MS;
  try {
    const names = readdirSync(dir);
    if (names.length <= maxEntries) return;
    const cutoff = Date.now() - maxAgeMs;
    for (const name of names) {
      if (name === keepName) continue;
      const p = join(dir, name);
      try {
        const st = lstatSync(p);
        if (st.isFile() && st.mtimeMs < cutoff) {
          rmSync(p, { force: true });
        }
      } catch {
        // Entry disappeared concurrently.
      }
    }
  } catch {
    // Cache pruning is purely an optimization.
  }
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
  const tmpBase = `${outPath}.${process.pid}.${threadId}.${++tmpSeq}.tmp`;
  const srcPath = `${tmpBase}.c`;
  const tmpOut = `${tmpBase}.node`;
  let renamed = false;
  try {
    try {
      writeFileSync(srcPath, cSource, { encoding: "utf8", mode: 0o600 });
    } catch (e) {
      throw new NativeBuildError(
        "toolchain",
        `C backend: failed to write temporary C source '${srcPath}': ${(e as Error).message}`,
      );
    }
    try {
      execFileSync(
        tc.cc,
        [...tc.ccArgs, ...NATIVE_CFLAGS, `-I${tc.inc}`, srcPath, "-o", tmpOut, "-lm"],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (e) {
      const err = e as { code?: string; stderr?: Buffer | string; message?: string };
      if (err.code && TOOLCHAIN_SPAWN_ERRNOS.has(err.code)) {
        throw new NativeBuildError(
          "toolchain",
          `C backend: C compiler '${tc.cc}' is unavailable (${err.code})`,
        );
      }
      const detail =
        typeof err.stderr === "string"
          ? err.stderr
          : err.stderr instanceof Buffer
            ? err.stderr.toString("utf8")
            : (err.message ?? String(e));
      throw new NativeBuildError(
        "compile",
        `C backend: failed to compile generated Node-API addon with '${tc.cc}':\n${detail.trim()}`,
      );
    }
    try {
      renameSync(tmpOut, outPath);
      renamed = true;
    } catch (e) {
      throw new NativeBuildError(
        "toolchain",
        `C backend: failed to install cached addon '${outPath}': ${(e as Error).message}`,
      );
    }
  } finally {
    rmSync(srcPath, { force: true });
    if (!renamed) rmSync(tmpOut, { force: true });
  }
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
