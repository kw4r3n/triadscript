// Shared private-cache, toolchain command parsing, and atomic compilation helpers for C (Node-API) and Wasm builders.
// Intentionally has zero ts-host.ts / typescript/unstable dependency so standalone build/load workers stay lightweight.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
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
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { threadId } from "node:worker_threads";

export const DEFAULT_PRUNE_MAX_ENTRIES = 500;
export const DEFAULT_PRUNE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

let cachedCompilerVersion: string | undefined;

/** Reads and caches the compiler package version from `../package.json`. */
export function readCompilerVersion(): string {
  if (cachedCompilerVersion !== undefined) return cachedCompilerVersion;
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: unknown;
    };
    if (typeof pkg.version === "string" && pkg.version.length > 0) {
      cachedCompilerVersion = pkg.version;
      return cachedCompilerVersion;
    }
  } catch {
    // ignore missing package.json
  }
  cachedCompilerVersion = "0.20261210.1";
  return cachedCompilerVersion;
}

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

export type BuildErrorFactory = (kind: NativeBuildErrorKind, message: string) => NativeBuildError;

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

/** Splits a shell-like compiler string (e.g. `CC="ccache gcc -m64"`) respecting quotes and POSIX backslash escapes (preserving `\` paths on Windows). */
export function splitShellFlags(s: string, isWin: boolean = process.platform === "win32"): string[] {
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
      else if (ch === "\\" && i + 1 < s.length && (isWin ? s[i + 1] === '"' : /["\\$`\n]/.test(s[i + 1]!))) {
        cur += s[++i]!;
      } else cur += ch;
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
    else if (!isWin && ch === "\\" && i + 1 < s.length) cur += s[++i]!;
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
  const defaultBase =
    process.env.XDG_CACHE_HOME ||
    (process.platform === "win32"
      ? process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local")
      : join(homedir(), ".cache"));
  const dir = resolve(overrideDir ?? join(defaultBase, defaultSubdir));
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
  if (process.platform !== "win32") {
    if ((process.getuid && st.uid !== process.getuid()) || (st.mode & 0o777) !== 0o700) {
      throw makeError(
        "toolchain",
        `${backendLabel}: cache directory ${dir} must be private (0700) and owned by the current user`,
      );
    }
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
  opts?: {
    readonly maxEntries?: number;
    readonly maxAgeMs?: number;
    readonly includeDirs?: boolean;
  },
): void {
  const maxEntries = opts?.maxEntries ?? DEFAULT_PRUNE_MAX_ENTRIES;
  const maxAgeMs = opts?.maxAgeMs ?? DEFAULT_PRUNE_MAX_AGE_MS;
  const includeDirs = opts?.includeDirs ?? false;
  try {
    const now = Date.now();
    const names = readdirSync(dir);
    if (names.length <= maxEntries) return;
    const cutoff = now - maxAgeMs;
    const recentTmpCutoff = now - 60_000;
    const survivors: { readonly path: string; readonly mtimeMs: number; readonly isDir: boolean }[] = [];
    let fixedCount = 0;
    for (const name of names) {
      if (name === keepName) {
        fixedCount++;
        continue;
      }
      const p = join(dir, name);
      try {
        const st = lstatSync(p);
        const isDir = st.isDirectory();
        if (!st.isFile() && !(includeDirs && isDir)) {
          fixedCount++;
          continue;
        }
        const isTmp =
          name.includes(".tmp.") ||
          name.endsWith(".tmp") ||
          name.startsWith(".tmp-") ||
          name.startsWith(".stale-");
        if (isTmp && st.mtimeMs >= recentTmpCutoff) {
          fixedCount++;
          continue;
        }
        if (st.mtimeMs < cutoff) {
          rmSync(p, isDir ? { recursive: true, force: true } : { force: true });
        } else {
          survivors.push({ path: p, mtimeMs: st.mtimeMs, isDir });
        }
      } catch {
        // Entry disappeared concurrently.
      }
    }
    const excess = fixedCount + survivors.length - maxEntries;
    if (excess > 0) {
      survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (let i = 0; i < excess && i < survivors.length; i++) {
        const target = survivors[i]!;
        try {
          rmSync(target.path, target.isDir ? { recursive: true, force: true } : { force: true });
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

const WIN_RENAME_RACE_CODES: ReadonlySet<string> = new Set(["EPERM", "EACCES", "EEXIST", "EBUSY"]);

/**
 * Atomically installs `tmpPath` at `outPath` via `renameSync`, tolerating concurrent Windows worker
 * contention when `outPath` already exists as a non-empty file. Returns `true` if this caller renamed `tmpPath`.
 */
export function installTempFileAtomic(params: {
  readonly tmpPath: string;
  readonly outPath: string;
  readonly backendLabel: string;
  readonly artifactLabel: string;
  readonly makeError: BuildErrorFactory;
}): boolean {
  const { tmpPath, outPath, backendLabel, artifactLabel, makeError } = params;
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(tmpPath, outPath);
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (process.platform === "win32" && code && WIN_RENAME_RACE_CODES.has(code)) {
        // Concurrent Windows workers hit MoveFileExW EPERM/EACCES once outPath is installed or open.
        try {
          const st = statSync(outPath);
          if (st.isFile() && st.size > 0) return false;
        } catch {
          // outPath does not exist yet; retry in case AV/indexer briefly locked tmpPath.
        }
        if (attempt < 5) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
          continue;
        }
      }
      throw makeError(
        "toolchain",
        `${backendLabel}: failed to install ${artifactLabel} '${outPath}': ${(e as Error).message}`,
      );
    }
  }
}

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
    renamed = installTempFileAtomic({
      tmpPath: tmpOut,
      outPath,
      backendLabel,
      artifactLabel,
      makeError,
    });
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

interface LockIdentity {
  readonly ino: number;
  readonly token: string;
}

function makeLockToken(): string {
  return `${process.pid}:${threadId}:${Date.now()}:${randomBytes(8).toString("hex")}`;
}

function parseLockRecord(raw: string): { readonly pid: number; readonly createdMs: number } | undefined {
  const parts = raw.split(":");
  if (parts.length < 4) return undefined;
  const pid = Number(parts[0]);
  const createdMs = Number(parts[2]);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(createdMs)) return undefined;
  return { pid, createdMs };
}

function isPidAlive(pid: number): boolean {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function isLockStale(raw: string, mtimeMs: number): boolean {
  const rec = parseLockRecord(raw);
  if (rec && !isPidAlive(rec.pid)) return true;
  const refMs = rec ? Math.max(mtimeMs, rec.createdMs) : mtimeMs;
  return Date.now() - refMs > 10_000;
}

function tryAcquireFileLock(lockPath: string, tmpBase: string): LockIdentity | undefined {
  const token = makeLockToken();
  const tmpPath = `${tmpBase}.${++tmpSeq}.locktmp`;
  let fd: number | undefined;
  let tmpCreated = false;
  try {
    fd = openSync(tmpPath, "wx", 0o600);
    tmpCreated = true;
    writeSync(fd, token, undefined, "utf8");
    const ino = fstatSync(fd).ino;
    closeSync(fd);
    fd = undefined;
    try {
      linkSync(tmpPath, lockPath);
      return { ino, token };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EEXIST") return undefined;
      if (code !== "EPERM" && code !== "ENOTSUP" && code !== "ENOSYS") throw e;
      try {
        fd = openSync(lockPath, "wx", 0o600);
        writeSync(fd, token, undefined, "utf8");
        const directIno = fstatSync(fd).ino;
        closeSync(fd);
        fd = undefined;
        return { ino: directIno, token };
      } catch (e2) {
        if ((e2 as NodeJS.ErrnoException).code === "EEXIST") return undefined;
        throw e2;
      }
    }
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    if (tmpCreated) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
  }
}

function releaseFileLockIfOwned(lockPath: string, id: LockIdentity): void {
  try {
    const st = lstatSync(lockPath);
    if (st.ino !== id.ino) return;
    if (readFileSync(lockPath, "utf8") !== id.token) return;
    unlinkSync(lockPath);
  } catch {
    // ignore if already gone
  }
}

function tryReclaimStaleLock(lockPath: string, tmpBase: string): boolean {
  let staleIno: number;
  let staleRaw: string;
  let staleMtimeMs: number;
  try {
    const st = lstatSync(lockPath);
    staleIno = st.ino;
    staleMtimeMs = st.mtimeMs;
    staleRaw = readFileSync(lockPath, "utf8");
  } catch {
    return false;
  }
  if (!isLockStale(staleRaw, staleMtimeMs)) return false;

  const reclaimPath = `${lockPath}.reclaim`;
  let guard = tryAcquireFileLock(reclaimPath, tmpBase);
  if (!guard) {
    try {
      const rst = lstatSync(reclaimPath);
      const rraw = readFileSync(reclaimPath, "utf8");
      if (
        isLockStale(rraw, rst.mtimeMs) &&
        lstatSync(reclaimPath).ino === rst.ino &&
        readFileSync(reclaimPath, "utf8") === rraw
      ) {
        unlinkSync(reclaimPath);
        guard = tryAcquireFileLock(reclaimPath, tmpBase);
      }
    } catch {
      // ignore
    }
  }
  if (!guard) return false;
  try {
    const curSt = lstatSync(lockPath);
    if (curSt.ino !== staleIno) return false;
    if (readFileSync(lockPath, "utf8") !== staleRaw) return false;
    unlinkSync(lockPath);
    return true;
  } catch {
    // ignore if lock disappeared or changed
    return false;
  } finally {
    releaseFileLockIfOwned(reclaimPath, guard);
  }
}

/**
 * Re-reads the latest on-disk JSON cache under a best-effort sibling lock, merges `dirtyEntries`,
 * optionally evicting oldest entries above `maxEntries`, and writes atomically so parallel
 * processes do not drop each other's newly cached entries.
 */
export function mergeWriteJsonCacheAtomic<T extends object>(
  cacheFile: string,
  dirtyEntries: ReadonlyMap<string, T>,
  maxEntries?: number,
): void {
  if (dirtyEntries.size === 0) return;
  const lockPath = `${cacheFile}.lock`;
  const tmpBase = `${cacheFile}.${process.pid}.${threadId}`;
  let lockId: LockIdentity | undefined;
  try {
    mkdirSync(dirname(cacheFile), { recursive: true });
    const waitBuf =
      typeof SharedArrayBuffer !== "undefined" ? new Int32Array(new SharedArrayBuffer(4)) : undefined;
    const deadline = Date.now() + 2000;
    let canWait = waitBuf !== undefined;
    let backoffMs = 1;
    let nonWaitSpins = 0;
    for (;;) {
      lockId = tryAcquireFileLock(lockPath, tmpBase);
      if (lockId) break;
      if (tryReclaimStaleLock(lockPath, tmpBase)) {
        lockId = tryAcquireFileLock(lockPath, tmpBase);
        if (lockId) break;
      }
      const rem = deadline - Date.now();
      if (rem <= 0) break;
      if (canWait && waitBuf) {
        try {
          Atomics.wait(waitBuf, 0, 0, Math.min(backoffMs, rem));
          backoffMs = Math.min(8, backoffMs * 2);
        } catch {
          // Host embedder may disallow Atomics.wait on the main thread.
          canWait = false;
        }
      }
      if (!canWait && ++nonWaitSpins >= 64) break;
    }
    const existing = readJsonCache<T>(cacheFile);
    const merged: Record<string, T> = {};
    for (const [k, v] of Object.entries(existing)) {
      if (!dirtyEntries.has(k)) merged[k] = v;
    }
    for (const [k, v] of dirtyEntries) merged[k] = v;
    if (maxEntries !== undefined && maxEntries > 0) {
      const keys = Object.keys(merged);
      if (keys.length > maxEntries) {
        const dropCount = keys.length - maxEntries;
        for (let i = 0; i < dropCount; i++) {
          delete merged[keys[i]!];
        }
      }
    }
    writeJsonCacheAtomic(cacheFile, merged);
  } catch {
    // Gracefully skip cache writes on read-only directories (D7).
  } finally {
    if (lockId) {
      releaseFileLockIfOwned(lockPath, lockId);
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
const MAX_FINGERPRINTED_HEADER_BYTES = 256 * 1024;

function makeUncacheableHeaderFingerprint(): string {
  return `uncached:${process.pid}:${++tmpSeq}:${randomBytes(8).toString("hex")}`;
}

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
 * When a header exceeds `MAX_FINGERPRINTED_HEADER_BYTES` or file count exceeds `MAX_FINGERPRINTED_HEADERS`,
 * hashes `(real, st.size, st.mtimeMs)` deterministically without reading the file so large SDK headers
 * (e.g. SDL3) still hit caches while invalidating on edit.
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
  for (let qi = 0; qi < queue.length; qi++) {
    const item = queue[qi]!;
    const searchDirs = item.fromDir ? [item.fromDir, ...incDirs] : incDirs;
    for (const dir of searchDirs) {
      const cand = resolve(dir, item.header);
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
      const overCap = count >= MAX_FINGERPRINTED_HEADERS || st.size > MAX_FINGERPRINTED_HEADER_BYTES;
      count++;
      if (overCap) {
        hash.update("stat\0");
        hash.update(real);
        hash.update("\0");
        hash.update(String(st.size));
        hash.update("\0");
        hash.update(String(st.mtimeMs));
        hash.update("\0");
        break;
      }
      let bytes: Buffer;
      try {
        bytes = readFileSync(real);
      } catch {
        return makeUncacheableHeaderFingerprint();
      }
      if (bytes.length > MAX_FINGERPRINTED_HEADER_BYTES) {
        hash.update("stat\0");
        hash.update(real);
        hash.update("\0");
        hash.update(String(bytes.length));
        hash.update("\0");
        hash.update(String(st.mtimeMs));
        hash.update("\0");
        break;
      }
      hash.update("data\0");
      hash.update(real);
      hash.update("\0");
      hash.update(String(st.size));
      hash.update("\0");
      hash.update(bytes);
      hash.update("\0");
      enqueueIncludes(bytes.toString("utf8"), resolve(real, ".."));
      break;
    }
  }
  return count > 0 ? hash.digest("hex") : "";
}

const DIRECT_LIB_EXT_RE = /\.(?:a|lib|so(?:\.\d+)*|dylib|dll\.a)$/i;
const SAFE_PKG_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._+-]*$/;

function isSafeRunPkgName(pkg: string): boolean {
  return SAFE_PKG_NAME_RE.test(pkg) && !pkg.endsWith(".pc") && !pkg.includes("..");
}

function isSafeRunCHeader(header: string): boolean {
  return (
    header.length > 0 &&
    !/[\s\x00-\x1f\x7f:<>"\\]/.test(header) &&
    !header.startsWith("/") &&
    !header.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
  );
}

/**
 * Fingerprints static/shared library files referenced via `-L`/`-l` or direct archive/library paths
 * in `ldflags` by `(canonicalPath, size, mtimeMs)` so local C library rebuilds invalidate run caches.
 */
export function fingerprintCLibs(ldflags: readonly string[]): string {
  const libDirs: string[] = [];
  const libNames: string[] = [];
  const directFiles: string[] = [];
  for (let i = 0; i < ldflags.length; i++) {
    const f = ldflags[i]!;
    if (f === "-L") {
      const next = ldflags[++i];
      if (next) libDirs.push(resolve(next));
    } else if (f.startsWith("-L") && f.length > 2) {
      libDirs.push(resolve(f.slice(2)));
    } else if (f === "-l") {
      const next = ldflags[++i];
      if (next) libNames.push(next);
    } else if (f.startsWith("-l") && f.length > 2) {
      libNames.push(f.slice(2));
    } else if (f === "-F" || f === "-Xlinker" || f === "-framework" || f === "-weak_framework") {
      i++;
    } else if (!f.startsWith("-") && DIRECT_LIB_EXT_RE.test(f)) {
      directFiles.push(resolve(f));
    }
  }
  if (directFiles.length === 0 && (libNames.length === 0 || libDirs.length === 0)) return "";

  const hash = createHash("sha256");
  const seen = new Set<string>();
  let recorded = 0;

  for (const file of directFiles) {
    try {
      const st = statSync(file);
      if (st.isFile()) {
        const real = safeRealpath(file);
        if (!seen.has(real)) {
          seen.add(real);
          hash.update(`lib\0${real}\0${st.size}\0${st.mtimeMs}\0`);
          recorded++;
        }
        continue;
      }
    } catch {
      // fall through to missing marker
    }
    hash.update(`missing\0${file}\0`);
    recorded++;
  }

  for (const name of libNames) {
    const cands = name.startsWith(":")
      ? [name.slice(1)]
      : [`lib${name}.a`, `lib${name}.so`, `lib${name}.dylib`, `lib${name}.dll.a`, `${name}.lib`];
    for (const dir of libDirs) {
      for (const candName of cands) {
        const cand = join(dir, candName);
        try {
          const st = statSync(cand);
          if (!st.isFile()) continue;
          const real = safeRealpath(cand);
          if (seen.has(real)) continue;
          seen.add(real);
          hash.update(`lib\0${real}\0${st.size}\0${st.mtimeMs}\0`);
          recorded++;
        } catch {
          // ignore non-existent candidate
        }
      }
    }
  }
  return recorded > 0 ? hash.digest("hex") : "";
}

export interface CFfiSpecFingerprintInput {
  readonly kind?: "pkg" | "local";
  readonly pkg: string;
  readonly header: string;
  readonly source?: string;
  readonly pkgs?: readonly string[];
  readonly localDir?: string;
}

/**
 * Fingerprints C FFI specs (`c:<pkg>:<header>` and `c:local:<header>[:<source>[:<pkg1,pkg2>]]`)
 * by querying `pkg-config --cflags/--libs` and fingerprinting transitive included C headers,
 * local `.c` shim sources, and linked libraries.
 */
export function fingerprintCFfiSpecs(specs: readonly CFfiSpecFingerprintInput[]): string {
  if (specs.length === 0) return "";
  const pkgs = new Set<string>();
  const headers = new Set<string>();
  const localDirs = new Set<string>();
  const localSources = new Set<string>();
  for (const s of specs) {
    if (s.kind === "local" || s.pkg === "local") {
      if (s.pkgs) {
        for (const p of s.pkgs) {
          if (isSafeRunPkgName(p) && p !== "local") pkgs.add(p);
        }
      }
      if (s.localDir) {
        localDirs.add(resolve(s.localDir));
        if (isSafeRunCHeader(s.header)) headers.add(s.header);
        if (s.source && isSafeRunCHeader(s.source)) {
          localSources.add(resolve(s.localDir, s.source));
        }
      }
    } else {
      if (isSafeRunPkgName(s.pkg)) pkgs.add(s.pkg);
      if (isSafeRunCHeader(s.header)) headers.add(s.header);
    }
  }
  if (pkgs.size === 0 && localDirs.size === 0) return "";

  const sortedPkgs = [...pkgs].sort();
  const sortedHeaders = [...headers].sort();
  const sortedLocalDirs = [...localDirs].sort();
  const sortedLocalSources = [...localSources].sort();
  const hash = createHash("sha256");
  const allCflags: string[] = [];
  const allLdflags: string[] = [];

  for (const dir of sortedLocalDirs) {
    allCflags.push("-I", dir);
    hash.update(`incdir\0${dir}\0`);
  }

  for (const pkg of sortedPkgs) {
    hash.update(`pkg\0${pkg}\0`);
    let cflagsRaw = "";
    try {
      cflagsRaw = execFileSync("pkg-config", ["--cflags", pkg], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000,
      }).trim();
      allCflags.push(...splitShellFlags(cflagsRaw));
      hash.update(`cf\0${cflagsRaw}\0`);
    } catch {
      hash.update("cf\0ERR\0");
    }
    let ldflagsRaw = "";
    try {
      ldflagsRaw = execFileSync("pkg-config", ["--libs", pkg], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000,
      }).trim();
      allLdflags.push(...splitShellFlags(ldflagsRaw));
      hash.update(`lf\0${ldflagsRaw}\0`);
    } catch {
      hash.update("lf\0ERR\0");
    }
  }

  const syntheticC = sortedHeaders.map((h) => `#include <${h}>`).join("\n");
  const incFp = syntheticC.length > 0 ? fingerprintCIncludes(syntheticC, allCflags) : "";
  const libsFp = fingerprintCLibs(allLdflags);
  hash.update(`inc\0${incFp}\0libs\0${libsFp}\0`);
  for (const srcPath of sortedLocalSources) {
    try {
      const real = safeRealpath(srcPath);
      const bytes = readFileSync(real);
      const srcIncFp = fingerprintCIncludes(bytes.toString("utf8"), [...allCflags, "-I", resolve(real, "..")]);
      hash.update(`src\0${real}\0${bytes.byteLength}\0`);
      hash.update(bytes);
      hash.update(`\0srcinc\0${srcIncFp}\0`);
    } catch {
      hash.update(`src\0missing\0${srcPath}\0`);
    }
  }
  return hash.digest("hex");
}
