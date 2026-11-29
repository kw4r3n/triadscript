// Shared private-cache, toolchain command parsing, and atomic compilation helpers for C (Node-API) and Wasm builders.
// Intentionally has zero ts-host.ts / typescript/unstable dependency so standalone build/load workers stay lightweight.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { threadId } from "node:worker_threads";

export const DEFAULT_PRUNE_MAX_ENTRIES = 500;
export const DEFAULT_PRUNE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export const TOOLCHAIN_SPAWN_ERRNOS: ReadonlySet<string> = new Set([
  "ENOENT",
  "EACCES",
  "ENOTDIR",
  "EISDIR",
]);

export type NativeBuildErrorKind = "toolchain" | "compile";

/**
 * Error raised while building or loading a native `.node` addon or `.wasm` binary.
 * - `kind === "toolchain"`: missing compiler/linker/headers, unsupported platform, or unusable cache dir (CLI exit `2`).
 * - `kind === "compile"`: compiler/linker invocation failed on generated C code or module loading failed (CLI exit `70`).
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

type BuildErrorFactory = (kind: NativeBuildErrorKind, message: string) => NativeBuildError;

/** Symlink-resolving canonical path that still resolves ancestor symlinks even when the leaf or parent dirs do not exist on disk. */
export function safeRealpath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    const tail: string[] = [];
    let cur = abs;
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.push(basename(cur));
      cur = parent;
      try {
        return join(realpathSync(cur), ...tail.reverse());
      } catch {
        // continue walking up until an existing ancestor is found
      }
    }
  }
}

/** Splits a shell-like compiler string (e.g. `CC="ccache gcc -m64"`) respecting quotes and backslash escapes. */
export function splitShellFlags(s: string): string[] {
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

export function resolveToolCommand(
  raw: string,
  explicit: boolean,
  fallback: string,
  emptyErrorMessage: string,
  makeError: BuildErrorFactory,
): { readonly bin: string; readonly args: readonly string[] } {
  const trimmed = raw.trim();
  if (trimmed.length > 0 && existsSync(trimmed)) {
    try {
      if (statSync(trimmed).isFile()) {
        return { bin: trimmed, args: [] };
      }
    } catch {
      // Fall through to shell flag splitting.
    }
  }
  const parts = splitShellFlags(raw);
  if (parts.length === 0) {
    if (explicit) {
      throw makeError("toolchain", emptyErrorMessage);
    }
    parts.push(fallback);
  }
  return { bin: parts[0]!, args: parts.slice(1) };
}

export function errorDetail(e: unknown): string {
  const err = e as { stderr?: Buffer | string; message?: string };
  if (typeof err.stderr === "string") return err.stderr;
  if (err.stderr instanceof Buffer) return err.stderr.toString("utf8");
  return err.message ?? String(e);
}

/** Creates and verifies a private (`0o700`, owned by current uid, non-symlink) cache directory. */
export function ensurePrivateCacheDirWith(
  overrideDir: string | undefined,
  defaultSubdir: string,
  backendLabel: string,
  makeError: BuildErrorFactory,
): string {
  const dir = resolve(
    overrideDir ?? join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), defaultSubdir),
  );
  let st;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    st = lstatSync(dir);
  } catch (e) {
    throw makeError(
      "toolchain",
      `${backendLabel}: cache directory ${dir} is not usable: ${(e as Error).message}`,
    );
  }
  if (!st.isDirectory()) {
    throw makeError(
      "toolchain",
      `${backendLabel}: cache directory ${dir} must be a real directory (not a file or symlink)`,
    );
  }
  if ((process.getuid && st.uid !== process.getuid()) || (st.mode & 0o777) !== 0o700) {
    throw makeError(
      "toolchain",
      `${backendLabel}: cache directory ${dir} must be private (0700) and owned by the current user`,
    );
  }
  return dir;
}

export function touchCacheEntry(filePath: string): void {
  const now = new Date();
  try {
    utimesSync(filePath, now, now);
  } catch {
    // Best-effort LRU refresh; ignore races with concurrent pruning.
  }
}

/**
 * Deletes stale cache files (including orphaned `.tmp*`) older than `maxAgeMs` once the directory
 * exceeds `maxEntries` entries, and evicts oldest remaining files (`mtimeMs` ascending) down to
 * `maxEntries` if still over limit. Concurrent process/worker races are safely ignored.
 */
export function pruneCacheDir(
  dir: string,
  keepName: string,
  opts?: { readonly maxEntries?: number; readonly maxAgeMs?: number },
): void {
  const maxEntries = opts?.maxEntries ?? DEFAULT_PRUNE_MAX_ENTRIES;
  const maxAgeMs = opts?.maxAgeMs ?? DEFAULT_PRUNE_MAX_AGE_MS;
  try {
    const now = Date.now();
    const names = readdirSync(dir);
    if (names.length <= maxEntries) return;
    const cutoff = now - maxAgeMs;
    const recentTmpCutoff = now - 60_000;
    const survivors: { readonly path: string; readonly mtimeMs: number }[] = [];
    let fixedCount = 0;
    for (const name of names) {
      if (name === keepName) {
        fixedCount++;
        continue;
      }
      const p = join(dir, name);
      try {
        const st = lstatSync(p);
        if (!st.isFile()) {
          fixedCount++;
          continue;
        }
        if ((name.includes(".tmp.") || name.endsWith(".tmp")) && st.mtimeMs >= recentTmpCutoff) {
          fixedCount++;
          continue;
        }
        if (st.mtimeMs < cutoff) {
          rmSync(p, { force: true });
        } else {
          survivors.push({ path: p, mtimeMs: st.mtimeMs });
        }
      } catch {
        // Entry disappeared concurrently.
      }
    }
    const excess = fixedCount + survivors.length - maxEntries;
    if (excess > 0) {
      survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (let i = 0; i < excess && i < survivors.length; i++) {
        try {
          rmSync(survivors[i]!.path, { force: true });
        } catch {
          // Entry disappeared concurrently.
        }
      }
    }
  } catch {
    // Cache pruning is purely an optimization.
  }
}

let tmpSeq = 0;

/**
 * Atomically writes `cSource` (`0o600`), runs `compile`, and renames the built artifact to `outPath`,
 * guaranteeing temp cleanup on both success and failure.
 */
export function runAtomicCachedCompile(params: {
  readonly cSource: string;
  readonly outPath: string;
  readonly outExt: string;
  readonly extraTmpExts?: readonly string[];
  readonly backendLabel: string;
  readonly artifactLabel: string;
  readonly makeError: BuildErrorFactory;
  readonly compile: (paths: {
    readonly srcPath: string;
    readonly tmpOut: string;
    readonly tmpBase: string;
  }) => void;
}): void {
  const {
    cSource,
    outPath,
    outExt,
    extraTmpExts = [],
    backendLabel,
    artifactLabel,
    makeError,
    compile,
  } = params;
  const tmpBase = `${outPath}.${process.pid}.${threadId}.${++tmpSeq}.tmp`;
  const srcPath = `${tmpBase}.c`;
  const tmpOut = `${tmpBase}${outExt}`;
  let renamed = false;
  try {
    try {
      writeFileSync(srcPath, cSource, { encoding: "utf8", mode: 0o600 });
    } catch (e) {
      throw makeError(
        "toolchain",
        `${backendLabel}: failed to write temporary C source '${srcPath}': ${(e as Error).message}`,
      );
    }
    compile({ srcPath, tmpOut, tmpBase });
    try {
      renameSync(tmpOut, outPath);
      renamed = true;
    } catch (e) {
      throw makeError(
        "toolchain",
        `${backendLabel}: failed to install ${artifactLabel} '${outPath}': ${(e as Error).message}`,
      );
    }
  } finally {
    rmSync(srcPath, { force: true });
    for (const ext of extraTmpExts) {
      rmSync(`${tmpBase}${ext}`, { force: true });
    }
    if (!renamed) rmSync(tmpOut, { force: true });
  }
}

/** Atomically writes JSON `data` into `cacheFile` via a sibling temporary file + rename. */
export function writeJsonCacheAtomic(cacheFile: string, data: unknown): void {
  mkdirSync(dirname(cacheFile), { recursive: true });
  const tmpPath = `${cacheFile}.${process.pid}.${threadId}.${++tmpSeq}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(data), "utf8");
    renameSync(tmpPath, cacheFile);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function readJsonCache<T extends object>(cacheFile: string): Record<string, T> {
  try {
    if (!existsSync(cacheFile)) return {};
    const parsed = JSON.parse(readFileSync(cacheFile, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, T>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Re-reads the latest on-disk JSON cache under a best-effort sibling lock, merges `dirtyEntries`,
 * and writes atomically so parallel processes do not drop each other's newly cached entries.
 */
export function mergeWriteJsonCacheAtomic<T extends object>(
  cacheFile: string,
  dirtyEntries: ReadonlyMap<string, T>,
): void {
  if (dirtyEntries.size === 0) return;
  const lockPath = `${cacheFile}.lock`;
  let lockFd: number | undefined;
  try {
    mkdirSync(dirname(cacheFile), { recursive: true });
    const waitBuf = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 2000;
    let nonWaitSpins = 0;
    for (;;) {
      try {
        lockFd = openSync(lockPath, "wx");
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") return;
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > 10_000) unlinkSync(lockPath);
        } catch {
          // ignore race deleting stale lock
        }
        const rem = deadline - Date.now();
        if (rem <= 0) break;
        let waited = false;
        try {
          Atomics.wait(waitBuf, 0, 0, Math.min(5, rem));
          waited = true;
        } catch {
          // ignore if main-thread wait is disallowed in host embedder
        }
        if (!waited && ++nonWaitSpins >= 200) break;
      }
    }
    if (lockFd === undefined) return;
    const merged: Record<string, T> = { ...readJsonCache<T>(cacheFile) };
    for (const [k, v] of dirtyEntries) merged[k] = v;
    writeJsonCacheAtomic(cacheFile, merged);
  } catch {
    // Gracefully skip cache writes on read-only directories (D7).
  } finally {
    if (lockFd !== undefined) {
      try {
        closeSync(lockFd);
      } catch {
        // ignore
      }
      try {
        unlinkSync(lockPath);
      } catch {
        // ignore
      }
    }
  }
}

export function cacheSet<V>(cache: Map<string, V>, max: number, key: string, val: V): void {
  if (!cache.has(key) && cache.size >= max) {
    const first = cache.keys().next().value;
    if (first !== undefined) cache.delete(first);
  }
  cache.set(key, val);
}

const MAX_TOOL_VER_CACHE = 64;
const toolVersionCache = new Map<string, string>();

/** Clears the process-local tool version fingerprint cache (for tests and cache resets). */
export function clearToolVersionCache(): void {
  toolVersionCache.clear();
}

/**
 * Returns a stable version fingerprint for a compiler/linker binary (e.g. `cc --version`,
 * `clang --version`, `wasm-ld --version`), cached per process so cache keys invalidate across
 * toolchain upgrades without spawning on every call. Never throws on missing/custom tools.
 */
export function getToolVersionFingerprint(bin: string, args: readonly string[] = []): string {
  const key = `${bin}\0${args.join("\0")}`;
  const cached = toolVersionCache.get(key);
  if (cached !== undefined) return cached;
  let fp = "";
  try {
    const out = execFileSync(bin, [...args, "--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    });
    fp = out
      .split(/\r?\n/)
      .slice(0, 2)
      .map((l) => l.trim())
      .filter(Boolean)
      .join(" | ");
  } catch {
    try {
      const st = statSync(bin);
      if (st.isFile()) fp = `stat:${st.size}:${st.mtimeMs}`;
    } catch {
      fp = "";
    }
  }
  cacheSet(toolVersionCache, MAX_TOOL_VER_CACHE, key, fp);
  return fp;
}

const INCLUDE_RE = /^\s*#\s*include\s*([<"])([^>"]+)[>"]/gm;
const MAX_FINGERPRINTED_HEADERS = 128;

function extractIncludeDirs(cflags: readonly string[]): string[] {
  const dirs: string[] = [];
  for (let i = 0; i < cflags.length; i++) {
    const f = cflags[i]!;
    if (f === "-I" || f === "-isystem" || f === "-iquote" || f === "-idirafter") {
      const next = cflags[++i];
      if (next) dirs.push(resolve(next));
    } else if (f.startsWith("-I") && f.length > 2) {
      dirs.push(resolve(f.slice(2)));
    } else if (f.startsWith("-isystem") && f.length > 8) {
      dirs.push(resolve(f.slice(8)));
    } else if (f.startsWith("-iquote") && f.length > 7) {
      dirs.push(resolve(f.slice(7)));
    } else if (f.startsWith("-idirafter") && f.length > 10) {
      dirs.push(resolve(f.slice(10)));
    }
  }
  return dirs;
}

/**
 * Fingerprints all C header files referenced by `#include` directives in `cSource` (and
 * transitively inside headers located under `-I`/`-isystem`/`-iquote` dirs in `cflags`) by
 * canonical path + SHA-256 content hash so header edits invalidate both `headercheck` and native caches.
 */
export function fingerprintCIncludes(cSource: string, cflags: readonly string[]): string {
  const incDirs = extractIncludeDirs(cflags);
  if (incDirs.length === 0) return "";
  const hash = createHash("sha256");
  const visitedFiles = new Set<string>();
  const queue: { readonly header: string; readonly fromDir?: string }[] = [];

  const enqueueIncludes = (text: string, fromDir?: string): void => {
    INCLUDE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = INCLUDE_RE.exec(text)) !== null) {
      const hdr = m[2];
      if (hdr) queue.push({ header: hdr, ...(fromDir && m[1] === '"' ? { fromDir } : {}) });
    }
  };

  enqueueIncludes(cSource);
  let count = 0;
  while (queue.length > 0 && count < MAX_FINGERPRINTED_HEADERS) {
    const item = queue.shift()!;
    const searchDirs = item.fromDir ? [item.fromDir, ...incDirs] : incDirs;
    for (const dir of searchDirs) {
      const cand = resolve(dir, item.header);
      if (!existsSync(cand)) continue;
      let st;
      try {
        st = statSync(cand);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      const real = safeRealpath(cand);
      if (visitedFiles.has(real)) break;
      visitedFiles.add(real);
      count++;
      try {
        const bytes = readFileSync(real);
        hash.update(real);
        hash.update("\0");
        hash.update(String(st.size));
        hash.update("\0");
        hash.update(bytes);
        hash.update("\0");
        if (bytes.length <= 256 * 1024) {
          enqueueIncludes(bytes.toString("utf8"), resolve(real, ".."));
        }
      } catch {
        // Ignore unreadable header during fingerprinting; compiler will report if needed.
      }
      break;
    }
  }
  return count > 0 ? hash.digest("hex") : "";
}
