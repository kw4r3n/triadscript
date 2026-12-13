// Node-only native addon build, cache verification, and pkg-config flag sanitization helpers.
// Exposed via `@kw4r3n/triad-core/internal/native-build` (forbidden in user code via E5003).
import { spawnSync, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { threadId } from "node:worker_threads";
import {
  NODE_API_EMBEDDED_DEF,
  NODE_API_EMBEDDED_HEADERS,
  NODE_API_EMBEDDED_VERSION,
} from "./internal-node-api-embed.ts";

export const TOOLCHAIN_SPAWN_ERRNOS: ReadonlySet<string> = new Set([
  "ENOENT",
  "EACCES",
  "ENOTDIR",
  "EISDIR",
]);

export const WIN_RENAME_RACE_CODES: ReadonlySet<string> = new Set([
  "EPERM",
  "EACCES",
  "EEXIST",
  "EBUSY",
]);

/** Symlink-resolving canonical path that still resolves ancestor symlinks even when the leaf or parent dirs do not exist on disk. */
export function safeRealpath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    const tail: string[] = [];
    let cur = abs;
    for (;;) {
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

/** Parses a compiler/tool command string into `{ bin, args }`, preferring an exact existing file path before splitting flags. */
export function resolveToolCommandArgs(
  raw: string,
): { readonly bin: string; readonly args: readonly string[] } | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const cands =
    process.platform === "win32" && extname(trimmed).length === 0
      ? [trimmed, `${trimmed}.exe`]
      : [trimmed];
  for (const cand of cands) {
    if (!existsSync(cand)) continue;
    try {
      if (statSync(cand).isFile()) {
        return { bin: cand, args: [] };
      }
    } catch {
      // Fall through to shell flag splitting.
    }
  }
  const parts = splitShellFlags(raw);
  if (parts.length === 0) return undefined;
  return { bin: parts[0]!, args: parts.slice(1) };
}

export const TWO_TOKEN_CFLAGS: ReadonlySet<string> = new Set([
  "-I",
  "-isystem",
  "-idirafter",
  "-iquote",
  "-D",
  "-U",
]);
const TWO_TOKEN_LDFLAGS: ReadonlySet<string> = new Set(["-L", "-l", "-F"]);
const SAFE_FRAMEWORK_NAME = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const SAFE_CFLAG_PREFIX =
  /^(?:-(?:[IDU]|isystem|idirafter|iquote).+|-std=[A-Za-z0-9+._-]+|-m[A-Za-z0-9._=-]+|-W[A-Za-z0-9_-]+(?:=[A-Za-z0-9_-]+)?|-O(?:[0-3sfgz]|fast)?|-g(?:[0-3]|gdb[0-3]?|dwarf-[2-5])?)$/;
// Minimal allowlist of benign codegen `-f*` flags (blocks plugins, `-fpass-plugin=`, file-writing `-fdump-*`/`-fopt-info*`/`-fsave-optimization-record*`/`-fstack-usage`/`-fcallgraph-info*`/`-fprofile-*`, sanitizers, etc.).
const SAFE_FFLAG =
  /^-f(?:PIC|pic|PIE|pie|(?:no-)?(?:exceptions|rtti|strict-aliasing|omit-frame-pointer|wrapv|common|math-errno|fast-math|short-enums|stack-protector)|stack-protector-(?:strong|all)|function-sections|data-sections|unsigned-char|signed-char|gnu89-inline|visibility=(?:default|hidden|internal|protected)|fp-contract=(?:off|on|fast)|excess-precision=(?:standard|fast))$/;
const SAFE_LDFLAG =
  /^(?:-[LlF][^\0\r\n@-][^\0\r\n@]*|-pthread|-Wl,-rpath(?:,|=)(?:[^\0\r\n@,-][^\0\r\n@,]*|@(?:loader_path|executable_path|rpath)(?:\/[^\0\r\n@,]*)?)|-Wl,-rpath-link(?:,|=)[^\0\r\n@,-][^\0\r\n@,]*|-Wl,-(?:weak_)?framework,[A-Za-z_][A-Za-z0-9_.-]*|-Wl,--(?:as-needed|no-as-needed|enable-new-dtags|disable-new-dtags|Bdynamic|Bstatic|whole-archive|no-whole-archive)|(?:\/|[A-Za-z]:[\\/])[^\0\r\n@]+(?:\.so(?:\.[0-9]+)*|\.dylib|\.dll\.a|\.a|\.lib))$/;
const SAFE_XLINKER_ARG =
  /^(?:--(?:as-needed|no-as-needed|enable-new-dtags|disable-new-dtags|Bdynamic|Bstatic|whole-archive|no-whole-archive|export-dynamic)|-export-dynamic|-rpath=[^\0\r\n@-][^\0\r\n@]*|-rpath-link=[^\0\r\n@-][^\0\r\n@]*)$/;
const SAFE_XLINKER_PATH = /^(?:[^\0\r\n@-][^\0\r\n@]*|@(?:loader_path|executable_path|rpath)(?:\/[^\0\r\n@]*)?)$/;

export interface FlagSanitizerSpec {
  readonly twoTokenFlags: ReadonlySet<string>;
  readonly allowTwoTokenArg: (next: string) => boolean;
  readonly allowSingle: (flag: string) => boolean;
  readonly handleSpecial?: (flags: readonly string[], idx: number, out: string[]) => number | undefined;
}

/** Shared token-scanning flag sanitizer for `sanitizeCflags` and `sanitizeLdflags`. */
export function sanitizeFlagTokens(flags: readonly string[], spec: FlagSanitizerSpec): string[] {
  const out: string[] = [];
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i]!;
    if (spec.handleSpecial) {
      const nextIdx = spec.handleSpecial(flags, i, out);
      if (nextIdx !== undefined) {
        i = nextIdx;
        continue;
      }
    }
    if (spec.twoTokenFlags.has(f)) {
      const next = flags[i + 1];
      if (next !== undefined) {
        if (spec.allowTwoTokenArg(next)) out.push(f, next);
        i++;
      }
      continue;
    }
    if (spec.allowSingle(f)) {
      out.push(f);
    }
  }
  return out;
}

function isSafeSingleCflag(f: string): boolean {
  return f === "-pthread" || f === "-w" || SAFE_CFLAG_PREFIX.test(f) || SAFE_FFLAG.test(f);
}

/** Keeps only benign preprocessor/compiler flags from `pkg-config --cflags` (blocks plugins, specs, wrappers, response files). */
export function sanitizeCflags(flags: readonly string[]): string[] {
  return sanitizeFlagTokens(flags, {
    twoTokenFlags: TWO_TOKEN_CFLAGS,
    allowTwoTokenArg: (next) => !next.startsWith("@"),
    allowSingle: isSafeSingleCflag,
  });
}

function consumeSpecialLdflag(tokens: readonly string[], idx: number, out: string[]): number | undefined {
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
}

/** Keeps only benign linker flags from `pkg-config --libs` (blocks compiler/linker plugins, scripts, output overrides, and `@file` response files). */
export function sanitizeLdflags(flags: readonly string[]): string[] {
  return sanitizeFlagTokens(flags, {
    twoTokenFlags: TWO_TOKEN_LDFLAGS,
    allowTwoTokenArg: (next) => !next.startsWith("@") && !next.startsWith("-"),
    allowSingle: (f) => SAFE_LDFLAG.test(f),
    handleSpecial: consumeSpecialLdflag,
  });
}

const EMPTY_FLAG_SET: ReadonlySet<string> = new Set();

/** Sanitizes combined `pkg-config --cflags --libs` tokens in a single pass so paired flags do not leak across cflags/ldflags. */
export function sanitizePkgFlags(tokens: readonly string[]): {
  readonly cflags: string[];
  readonly ldflags: string[];
} {
  const cflags: string[] = [];
  const ldflags: string[] = [];
  sanitizeFlagTokens(tokens, {
    twoTokenFlags: EMPTY_FLAG_SET,
    allowTwoTokenArg: () => false,
    allowSingle: (f) => {
      if (isSafeSingleCflag(f)) cflags.push(f);
      if (SAFE_LDFLAG.test(f)) ldflags.push(f);
      return false;
    },
    handleSpecial: (toks, idx) => {
      const f = toks[idx]!;
      if (TWO_TOKEN_CFLAGS.has(f)) {
        const next = toks[idx + 1];
        if (next === undefined) return idx;
        if (!next.startsWith("@")) cflags.push(f, next);
        return idx + 1;
      }
      if (TWO_TOKEN_LDFLAGS.has(f)) {
        const next = toks[idx + 1];
        if (next === undefined) return idx;
        if (!next.startsWith("@") && !next.startsWith("-")) ldflags.push(f, next);
        return idx + 1;
      }
      return consumeSpecialLdflag(toks, idx, ldflags);
    },
  });
  return { cflags, ldflags };
}

/** Creates `dir` (`0o700`) and verifies it is a real directory owned by the current user with `0o700` permissions on POSIX. */
export function ensurePrivateCacheDirResult(
  rawDir: string,
):
  | { readonly ok: true; readonly dir: string }
  | { readonly ok: false; readonly kind: "not-usable" | "not-dir" | "perms"; readonly dir: string; readonly reason: string } {
  const dir = resolve(rawDir);
  let st;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    st = lstatSync(dir);
  } catch (e) {
    return { ok: false, kind: "not-usable", dir, reason: (e as Error).message };
  }
  if (!st.isDirectory()) {
    return { ok: false, kind: "not-dir", dir, reason: "must be a real directory (not a file or symlink)" };
  }
  if (process.platform !== "win32") {
    if ((process.getuid && st.uid !== process.getuid()) || (st.mode & 0o777) !== 0o700) {
      return { ok: false, kind: "perms", dir, reason: "must be private (0700) and owned by the current user" };
    }
  }
  return { ok: true, dir };
}

/** Atomically renames `tmpPath` to `outPath` with Windows contention retries. */
export function renameFileAtomicWinSafe(
  tmpPath: string,
  outPath: string,
  opts?: { readonly skipIfDestNonEmpty?: boolean },
): { readonly ok: true; readonly renamed: boolean } | { readonly ok: false; readonly message: string } {
  const skipIfDestNonEmpty = opts?.skipIfDestNonEmpty !== false;
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(tmpPath, outPath);
      return { ok: true, renamed: true };
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (process.platform === "win32" && code && WIN_RENAME_RACE_CODES.has(code)) {
        if (skipIfDestNonEmpty) {
          try {
            const st = statSync(outPath);
            if (st.isFile() && st.size > 0) return { ok: true, renamed: false };
          } catch {
            // outPath does not exist yet; retry in case AV/indexer briefly locked tmpPath.
          }
        }
        if (attempt < 5) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1));
          continue;
        }
      }
      return { ok: false, message: (e as Error).message };
    }
  }
}

/** Resolves a directory containing `node_api.h` (`TRIAD_NODE_INCLUDE_DIR`, Node installation, or optional `/usr/include/node`). */
export function findNodeIncludeDirPath(opts?: {
  readonly overrideDir?: string;
  readonly includeUsrLocal?: boolean;
}): string | undefined {
  if (opts?.overrideDir !== undefined) {
    if (opts.overrideDir.trim().length === 0) return undefined;
    const cand = resolve(opts.overrideDir);
    return existsSync(join(cand, "node_api.h")) ? cand : undefined;
  }
  const envInc = process.env.TRIAD_NODE_INCLUDE_DIR?.trim();
  const cands = [
    ...(envInc ? [resolve(envInc)] : []),
    resolve(process.execPath, "../../include/node"),
    resolve(safeRealpath(process.execPath), "../../include/node"),
    ...(opts?.includeUsrLocal ? ["/usr/include/node"] : []),
  ];
  return cands.find((c) => existsSync(join(c, "node_api.h")));
}

let importLibTmpSeq = 0;

/**
 * Generates (and caches in `cacheDir`) a MinGW/Clang GNU import library (`node-api-*.a`) from
 * `defPath` via `llvm-dlltool` or `dlltool` so Windows PE `.node` addons link against `node.exe`.
 */
export function buildWindowsNodeImportLib(params: {
  readonly cacheDir: string;
  readonly ccBin: string;
  readonly defPath: string;
  readonly dlltoolEnv?: string;
  readonly onCacheHit?: (libPath: string) => void;
}):
  | { readonly ok: true; readonly libPath: string }
  | {
      readonly ok: false;
      readonly kind: "empty-dlltool" | "missing-tool" | "exec-failed" | "install-failed";
      readonly message: string;
    } {
  const { cacheDir, ccBin, defPath, dlltoolEnv, onCacheHit } = params;
  const h = createHash("sha256");
  h.update(process.arch);
  h.update("\0");
  h.update(readFileSync(defPath, "utf8"));
  const defHash = h.digest("hex").slice(0, 16);
  const libPath = join(cacheDir, `node-api-${process.arch}-${defHash}.a`);
  if (existsSync(libPath)) {
    try {
      if (statSync(libPath).size > 0) {
        onCacheHit?.(libPath);
        return { ok: true, libPath };
      }
    } catch {
      // Regenerate below if stat fails.
    }
  }

  const machine = process.arch === "arm64" ? "arm64" : process.arch === "ia32" ? "i386" : "i386:x86-64";
  const toolCands: { readonly bin: string; readonly args: readonly string[] }[] = [];
  if (dlltoolEnv !== undefined) {
    const t = resolveToolCommandArgs(dlltoolEnv);
    if (!t) {
      return { ok: false, kind: "empty-dlltool", message: "empty TRIAD_DLLTOOL command" };
    }
    toolCands.push(t);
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
        const err = e as { code?: string; stderr?: Buffer | string; message?: string };
        if (err.code && TOOLCHAIN_SPAWN_ERRNOS.has(err.code)) {
          continue;
        }
        const detail =
          typeof err.stderr === "string"
            ? err.stderr
            : err.stderr instanceof Buffer
              ? err.stderr.toString("utf8")
              : err.message ?? String(e);
        return {
          ok: false,
          kind: "exec-failed",
          message: `with '${cand.bin}':\n${detail.trim()}`,
        };
      }
    }
    if (!built) {
      return {
        ok: false,
        kind: "missing-tool",
        message: "Windows native builds require llvm-dlltool (from LLVM or MSYS2 UCRT64) to generate the Node-API import library",
      };
    }
    const ren = renameFileAtomicWinSafe(tmpLib, libPath, { skipIfDestNonEmpty: true });
    if (!ren.ok) {
      return { ok: false, kind: "install-failed", message: `${libPath}: ${ren.message}` };
    }
    renamed = ren.renamed;
  } finally {
    if (!renamed) rmSync(tmpLib, { force: true });
  }
  return { ok: true, libPath };
}

function writeTextFileAtomicWinSafe(destPath: string, content: string): void {
  const tmpPath = `${destPath}.${process.pid}.${threadId}.${++importLibTmpSeq}.tmp`;
  let renamed = false;
  try {
    writeFileSync(tmpPath, content, "utf8");
    const ren = renameFileAtomicWinSafe(tmpPath, destPath, { skipIfDestNonEmpty: true });
    if (!ren.ok) throw new Error(ren.message);
    renamed = ren.renamed;
  } finally {
    if (!renamed) rmSync(tmpPath, { force: true });
  }
}

/** Atomically materializes embedded Node-API headers in `cacheDir` and returns the include directory path. */
export function materializeEmbeddedNodeApiHeaders(cacheDir: string): string {
  const dir = join(cacheDir, `node-api-headers-${NODE_API_EMBEDDED_VERSION}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [name, content] of Object.entries(NODE_API_EMBEDDED_HEADERS)) {
    const dest = join(dir, name);
    let ready = false;
    try {
      ready = statSync(dest).size > 0;
    } catch {
      ready = false;
    }
    if (!ready) writeTextFileAtomicWinSafe(dest, content);
  }
  return dir;
}

/** Atomically materializes the embedded `node_api.def` exports file in `cacheDir` and returns its path. */
export function materializeEmbeddedNodeApiDef(cacheDir: string): string {
  const defPath = join(cacheDir, `node-api-${NODE_API_EMBEDDED_VERSION}.def`);
  let ready = false;
  try {
    ready = statSync(defPath).size > 0;
  } catch {
    ready = false;
  }
  if (!ready) writeTextFileAtomicWinSafe(defPath, NODE_API_EMBEDDED_DEF);
  return defPath;
}

/** Resolves a default private cache directory (`~/.cache` / `XDG_CACHE_HOME` / platform cache dir) and ensures `0o700` permissions. */
export function resolveAddonCacheDir(params: {
  readonly envDir?: string;
  readonly subdirs: readonly string[];
  readonly darwinLibraryCaches?: boolean;
}) {
  const envDir = params.envDir;
  let raw: string;
  if (envDir !== undefined) {
    raw = envDir;
  } else if (process.env.XDG_CACHE_HOME && process.env.XDG_CACHE_HOME.trim().length > 0) {
    raw = join(process.env.XDG_CACHE_HOME, ...params.subdirs);
  } else if (process.platform === "win32") {
    raw = join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), ...params.subdirs);
  } else if (params.darwinLibraryCaches && process.platform === "darwin") {
    raw = join(homedir(), "Library", "Caches", ...params.subdirs);
  } else {
    raw = join(homedir(), ".cache", ...params.subdirs);
  }
  return ensurePrivateCacheDirResult(raw);
}

/** Probes `<cc> --version` for native addon cache keys. */
export function probeCCompilerVersion(ccTool: { readonly bin: string; readonly args: readonly string[] }):
  | { readonly ok: true; readonly status: number | null; readonly version: string }
  | { readonly ok: false; readonly errno?: string; readonly message: string } {
  const verRes = spawnSync(ccTool.bin, [...ccTool.args, "--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  });
  if (verRes.error) {
    const errno = (verRes.error as { readonly code?: string }).code;
    return { ok: false, ...(errno ? { errno } : {}), message: verRes.error.message };
  }
  if (verRes.status === 0) {
    const version = `${verRes.stdout ?? ""}\n${verRes.stderr ?? ""}`
      .split(/\r?\n/)
      .slice(0, 2)
      .map((l) => l.trim())
      .filter(Boolean)
      .join(" | ");
    return { ok: true, status: 0, version };
  }
  let statVer = "";
  try {
    const st = statSync(ccTool.bin);
    if (st.isFile()) statVer = `stat:${st.size}:${st.mtimeMs}`;
  } catch {
    statVer = "";
  }
  return { ok: true, status: verRes.status, version: statVer };
}

export interface BuildCachedNodeApiAddonParams {
  readonly label: string;
  readonly outPrefix: string;
  readonly cSource: string;
  readonly cacheDir: string;
  readonly ccTool: { readonly bin: string; readonly args: readonly string[] };
  readonly ccVersion: string;
  readonly nodeInc: string;
  readonly cflags?: readonly string[];
  readonly ldflags?: readonly string[];
  readonly forceRebuild?: boolean;
}

/** Builds and content-address caches a runtime Node-API `.node` addon (shared by `@kw4r3n/triad-std` and `@kw4r3n/triad-sdl`). */
export function buildCachedNodeApiAddon(
  params: BuildCachedNodeApiAddonParams,
):
  | { readonly ok: true; readonly outPath: string; readonly hadCached: boolean }
  | { readonly ok: false; readonly code: "ENOENT" | "EIO"; readonly message: string } {
  const {
    label,
    outPrefix,
    cSource,
    cacheDir,
    ccTool,
    ccVersion,
    nodeInc,
    cflags = [],
    ldflags = [],
    forceRebuild = false,
  } = params;
  const platform = process.platform;
  const h = createHash("sha256");
  const keyParts = [
    cSource,
    ccTool.bin,
    ccTool.args.join("\0"),
    ccVersion,
    cflags.join("\0"),
    ldflags.join("\0"),
    nodeInc,
    platform,
    process.arch,
    process.versions.modules ?? "",
  ];
  for (let i = 0; i < keyParts.length; i++) {
    if (i > 0) h.update("\0");
    h.update(keyParts[i]!);
  }
  const hash = h.digest("hex").slice(0, 32);
  const outPath = join(cacheDir, `${outPrefix}-${hash}.node`);
  const hadCached = !forceRebuild && existsSync(outPath);
  if (hadCached) {
    return { ok: true, outPath, hadCached: true };
  }

  let trailingLibs: readonly string[];
  if (platform === "darwin") {
    trailingLibs = ["-lm"];
  } else if (platform === "win32") {
    const defPath = materializeEmbeddedNodeApiDef(cacheDir);
    const impRes = buildWindowsNodeImportLib({
      cacheDir,
      ccBin: ccTool.bin,
      defPath,
      ...(process.env.TRIAD_DLLTOOL !== undefined ? { dlltoolEnv: process.env.TRIAD_DLLTOOL } : {}),
    });
    if (!impRes.ok) {
      if (impRes.kind === "empty-dlltool") {
        return { ok: false, code: "ENOENT", message: `${label}: ${impRes.message}` };
      }
      if (impRes.kind === "missing-tool") {
        return { ok: false, code: "ENOENT", message: `${label}: ${impRes.message}` };
      }
      return {
        ok: false,
        code: "EIO",
        message: `${label}: failed to ${impRes.kind === "exec-failed" ? "generate" : "install"} Windows Node-API import library ${impRes.message}`,
      };
    }
    trailingLibs = [impRes.libPath];
  } else {
    trailingLibs = ["-lm", "-pthread"];
  }
  const suffix = `${process.pid}-${randomBytes(6).toString("hex")}`;
  const tmpC = join(cacheDir, `.tmp-${suffix}.c`);
  const tmpNode = join(cacheDir, `.tmp-${suffix}.node`);
  let renamed = false;
  try {
    try {
      writeFileSync(tmpC, cSource, { encoding: "utf8", mode: 0o600 });
    } catch (e) {
      return { ok: false, code: "EIO", message: `${label}: failed to write temporary C source '${tmpC}': ${(e as Error).message}` };
    }
    const platformCompileFlags =
      platform === "darwin"
        ? ["-dynamiclib", "-undefined", "dynamic_lookup", "-fPIC"]
        : platform === "win32"
          ? ["-shared", "-DWIN32_LEAN_AND_MEAN", "-DNOMINMAX"]
          : ["-shared", "-fPIC"];
    const compRes = spawnSync(
      ccTool.bin,
      [
        ...ccTool.args,
        "-std=gnu11",
        "-O2",
        ...platformCompileFlags,
        `-I${nodeInc}`,
        ...cflags,
        tmpC,
        "-o",
        tmpNode,
        ...ldflags,
        ...trailingLibs,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 },
    );
    if (compRes.error) {
      const errno = (compRes.error as { readonly code?: string }).code;
      return {
        ok: false,
        code: errno && TOOLCHAIN_SPAWN_ERRNOS.has(errno) ? "ENOENT" : "EIO",
        message: `${label}: failed to invoke C compiler '${ccTool.bin}': ${compRes.error.message}`,
      };
    }
    if (compRes.status !== 0) {
      const detail = `${compRes.stderr ?? ""}\n${compRes.stdout ?? ""}`.trim();
      return { ok: false, code: "EIO", message: `${label}: failed to compile addon with '${ccTool.bin}':\n${detail}` };
    }
    const renRes = renameFileAtomicWinSafe(tmpNode, outPath);
    if (!renRes.ok) {
      return { ok: false, code: "EIO", message: `${label}: failed to install compiled addon '${outPath}': ${renRes.message}` };
    }
    renamed = renRes.renamed;
    return { ok: true, outPath, hadCached: false };
  } finally {
    rmSync(tmpC, { force: true });
    if (!renamed) rmSync(tmpNode, { force: true });
  }
}
