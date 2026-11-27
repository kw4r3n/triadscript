// Shared private-cache, toolchain command parsing, and atomic compilation helpers for C (Node-API) and Wasm builders.
// Intentionally has zero ts-host.ts / typescript/unstable dependency so standalone build/load workers stay lightweight.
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
import { join, resolve } from "node:path";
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

export function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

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
    const names = readdirSync(dir);
    if (names.length <= maxEntries) return;
    const cutoff = Date.now() - maxAgeMs;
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
