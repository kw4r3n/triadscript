import { spawnSync } from "node:child_process";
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
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Result } from "@kw4r3n/triad-core";
import { SDL_ADDON_C_SOURCE } from "./addon-c.ts";
import {
  NODE_API_EMBEDDED_DEF,
  NODE_API_EMBEDDED_HEADERS,
  NODE_API_EMBEDDED_VERSION,
} from "./node-api-embed.ts";

export interface SdlError {
  readonly code: string;
  readonly message: string;
}

export interface SdlLoadOptions {
  readonly addonPath?: string;
  readonly cacheDir?: string;
  readonly cc?: string;
  readonly pkgConfig?: string;
  readonly nodeIncludeDir?: string;
}

export interface SdlAudioHandle {
  readonly __triadSdlAudioHandle: true;
}

export interface SdlWindowHandle {
  readonly __triadSdlWindowHandle: true;
}

export type SdlRawEvent =
  | { readonly kind: "pointerDown"; readonly x: number; readonly y: number; readonly button: number }
  | { readonly kind: "pointerMove"; readonly x: number; readonly y: number; readonly buttons: number }
  | { readonly kind: "pointerUp"; readonly x: number; readonly y: number; readonly button: number }
  | { readonly kind: "wheel"; readonly x: number; readonly y: number; readonly dx: number; readonly dy: number }
  | {
      readonly kind: "keyDown";
      readonly key: string;
      readonly repeat: boolean;
      readonly shift: boolean;
      readonly ctrl: boolean;
      readonly alt: boolean;
    }
  | {
      readonly kind: "keyUp";
      readonly key: string;
      readonly shift: boolean;
      readonly ctrl: boolean;
      readonly alt: boolean;
    }
  | { readonly kind: "resize"; readonly width: number; readonly height: number }
  | { readonly kind: "textInput"; readonly text: string }
  | { readonly kind: "close" };

export interface SdlAddon {
  openAudio(
    sampleRate: number,
    channels: number,
    boxObj: object,
    boxPtr: bigint,
    renderCAddr: bigint,
    bufferFrames?: number,
  ): Result<SdlAudioHandle, SdlError>;
  resumeAudio(handle: SdlAudioHandle): Result<void, SdlError>;
  pauseAudio(handle: SdlAudioHandle): Result<void, SdlError>;
  closeAudio(handle: SdlAudioHandle): void;

  openWindow(title: string, width: number, height: number, resizable?: boolean): Result<SdlWindowHandle, SdlError>;
  clear(handle: SdlWindowHandle, r: number, g: number, b: number, a: number): void;
  fillRect(
    handle: SdlWindowHandle,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
    g: number,
    b: number,
    a: number,
  ): void;
  strokeRect(
    handle: SdlWindowHandle,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
    g: number,
    b: number,
    a: number,
  ): void;
  drawLine(
    handle: SdlWindowHandle,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    r: number,
    g: number,
    b: number,
    a: number,
  ): void;
  drawText(
    handle: SdlWindowHandle,
    x: number,
    y: number,
    text: string,
    r: number,
    g: number,
    b: number,
    a: number,
  ): void;
  blitRgba(
    handle: SdlWindowHandle,
    pixels: Uint8Array,
    srcW: number,
    srcH: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
  present(handle: SdlWindowHandle): void;
  pollEvents(handle: SdlWindowHandle): SdlRawEvent[];
  getClipboardText(handle: SdlWindowHandle): Result<string, SdlError>;
  setClipboardText(handle: SdlWindowHandle, text: string): Result<void, SdlError>;
  closeWindow(handle: SdlWindowHandle): void;

  yieldTick(): Promise<void>;
}

type RawNativeAddon = Omit<
  SdlAddon,
  "openAudio" | "resumeAudio" | "pauseAudio" | "openWindow" | "getClipboardText" | "setClipboardText" | "yieldTick"
> & {
  openAudio(...args: Parameters<SdlAddon["openAudio"]>): unknown;
  resumeAudio(...args: Parameters<SdlAddon["resumeAudio"]>): unknown;
  pauseAudio(...args: Parameters<SdlAddon["pauseAudio"]>): unknown;
  openWindow(...args: Parameters<SdlAddon["openWindow"]>): unknown;
  getClipboardText(...args: Parameters<SdlAddon["getClipboardText"]>): unknown;
  setClipboardText(...args: Parameters<SdlAddon["setClipboardText"]>): unknown;
};

const REQUIRED_NATIVE_METHODS: readonly (keyof RawNativeAddon)[] = [
  "openAudio",
  "resumeAudio",
  "pauseAudio",
  "closeAudio",
  "openWindow",
  "clear",
  "fillRect",
  "strokeRect",
  "drawLine",
  "drawText",
  "blitRgba",
  "present",
  "pollEvents",
  "getClipboardText",
  "setClipboardText",
  "closeWindow",
];

const SPAWN_ERRNOS: ReadonlySet<string> = new Set(["ENOENT", "EACCES", "ENOTDIR", "EISDIR"]);

const TWO_TOKEN_CFLAGS: ReadonlySet<string> = new Set([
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
const SAFE_FFLAG =
  /^-f(?:PIC|pic|PIE|pie|(?:no-)?(?:exceptions|rtti|strict-aliasing|omit-frame-pointer|wrapv|common|math-errno|fast-math|short-enums|stack-protector)|stack-protector-(?:strong|all)|function-sections|data-sections|unsigned-char|signed-char|gnu89-inline|visibility=(?:default|hidden|internal|protected)|fp-contract=(?:off|on|fast)|excess-precision=(?:standard|fast))$/;
const SAFE_LDFLAG =
  /^(?:-[LlF][^\s@-][^\s@]*|-pthread|-Wl,-rpath(?:,|=)(?:[^\s@,-][^\s@,]*|@(?:loader_path|executable_path|rpath)(?:\/[^\s@,]*)?)|-Wl,-rpath-link(?:,|=)[^\s@,-][^\s@,]*|-Wl,-(?:weak_)?framework,[A-Za-z_][A-Za-z0-9_.-]*|-Wl,--(?:as-needed|no-as-needed|enable-new-dtags|disable-new-dtags|Bdynamic|Bstatic|whole-archive|no-whole-archive)|(?:\/|[A-Za-z]:[\\/])[^\s@]+(?:\.so(?:\.[0-9]+)*|\.dylib|\.dll\.a|\.a|\.lib))$/;
const SAFE_XLINKER_ARG =
  /^(?:--(?:as-needed|no-as-needed|enable-new-dtags|disable-new-dtags|Bdynamic|Bstatic|whole-archive|no-whole-archive|export-dynamic)|-export-dynamic|-rpath=[^\s@-][^\s@]*|-rpath-link=[^\s@-][^\s@]*)$/;
const SAFE_XLINKER_PATH = /^(?:[^\s@-][^\s@]*|@(?:loader_path|executable_path|rpath)(?:\/[^\s@]*)?)$/;

const nodeRequire = createRequire(import.meta.url);
const loadedByPath = new Map<string, SdlAddon>();
let cachedDefaultAddon: SdlAddon | undefined;

function sdlOk<T>(value: T): Result<T, SdlError> {
  return Result.ok(value);
}

function sdlErr(code: string, message: string): Result<never, SdlError> {
  return Result.err({ code, message });
}

function safeRealpath(p: string): string {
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

function splitShellFlags(s: string, isWin: boolean = process.platform === "win32"): string[] {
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

function resolveToolCommand(raw: string): { readonly bin: string; readonly args: readonly string[] } | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (existsSync(trimmed)) {
    try {
      if (statSync(trimmed).isFile()) {
        return { bin: trimmed, args: [] };
      }
    } catch {
      // fall through to shell flag splitting
    }
  }
  const parts = splitShellFlags(raw);
  if (parts.length === 0) return undefined;
  return { bin: parts[0]!, args: parts.slice(1) };
}

function sanitizePkgFlags(tokens: readonly string[]): {
  readonly cflags: string[];
  readonly ldflags: string[];
} {
  const cflags: string[] = [];
  const ldflags: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const f = tokens[i]!;
    if (TWO_TOKEN_CFLAGS.has(f)) {
      const next = tokens[i + 1];
      if (next !== undefined) {
        if (!next.startsWith("@")) cflags.push(f, next);
        i++;
      }
      continue;
    }
    if (TWO_TOKEN_LDFLAGS.has(f)) {
      const next = tokens[i + 1];
      if (next !== undefined) {
        if (!next.startsWith("@") && !next.startsWith("-")) ldflags.push(f, next);
        i++;
      }
      continue;
    }
    if (f === "-framework" || f === "-weak_framework") {
      const next = tokens[i + 1];
      if (next !== undefined) {
        if (SAFE_FRAMEWORK_NAME.test(next)) ldflags.push(f, next);
        i++;
      }
      continue;
    }
    if (f === "-Xlinker") {
      const next = tokens[i + 1];
      if (next === undefined) continue;
      if ((next === "-rpath" || next === "-rpath-link") && tokens[i + 2] === "-Xlinker") {
        const pathArg = tokens[i + 3];
        if (pathArg !== undefined && SAFE_XLINKER_PATH.test(pathArg)) {
          ldflags.push(f, next, "-Xlinker", pathArg);
        }
        i += pathArg !== undefined ? 3 : 2;
      } else {
        if (SAFE_XLINKER_ARG.test(next)) ldflags.push(f, next);
        i += 1;
      }
      continue;
    }
    if (f === "-pthread" || f === "-w" || SAFE_CFLAG_PREFIX.test(f) || SAFE_FFLAG.test(f)) {
      cflags.push(f);
    }
    if (SAFE_LDFLAG.test(f)) {
      ldflags.push(f);
    }
  }
  return { cflags, ldflags };
}

function parseNativeResult<T>(raw: unknown): Result<T, SdlError> {
  if (raw !== null && typeof raw === "object") {
    const rec = raw as {
      readonly ok?: unknown;
      readonly value?: unknown;
      readonly error?: unknown;
    };
    if (rec.ok === true) {
      return sdlOk(rec.value as T);
    }
    if (rec.error !== null && typeof rec.error === "object") {
      const er = rec.error as { readonly code?: unknown; readonly message?: unknown };
      return sdlErr(
        typeof er.code === "string" && er.code.length > 0 ? er.code : "EIO",
        typeof er.message === "string" ? er.message : "SDL operation failed",
      );
    }
  }
  return sdlErr("EIO", "unexpected response from native SDL addon");
}

function parseVoidResult(raw: unknown): Result<void, SdlError> {
  const res = parseNativeResult<unknown>(raw);
  return res.kind === "ok" ? sdlOk(undefined) : res;
}

function wrapNativeAddon(rawUnknown: unknown): Result<SdlAddon, SdlError> {
  if (rawUnknown === null || typeof rawUnknown !== "object") {
    return sdlErr("EIO", "@kw4r3n/triad-sdl: native addon did not export an object");
  }
  const raw = rawUnknown as Record<string, unknown>;
  for (const name of REQUIRED_NATIVE_METHODS) {
    if (typeof raw[name] !== "function") {
      return sdlErr("EIO", `@kw4r3n/triad-sdl: native addon missing required export '${name}'`);
    }
  }
  const nat = rawUnknown as RawNativeAddon;
  const addon: SdlAddon = {
    openAudio(sampleRate, channels, boxObj, boxPtr, renderCAddr, bufferFrames) {
      return parseNativeResult<SdlAudioHandle>(
        nat.openAudio(sampleRate, channels, boxObj, boxPtr, renderCAddr, bufferFrames),
      );
    },
    resumeAudio(handle) {
      return parseVoidResult(nat.resumeAudio(handle));
    },
    pauseAudio(handle) {
      return parseVoidResult(nat.pauseAudio(handle));
    },
    closeAudio(handle) {
      nat.closeAudio(handle);
    },
    openWindow(title, width, height, resizable) {
      return parseNativeResult<SdlWindowHandle>(
        resizable === undefined
          ? nat.openWindow(title, width, height)
          : nat.openWindow(title, width, height, resizable),
      );
    },
    clear(handle, r, g, b, a) {
      nat.clear(handle, r & 255, g & 255, b & 255, a & 255);
    },
    fillRect(handle, x, y, w, h, r, g, b, a) {
      nat.fillRect(handle, x, y, w, h, r & 255, g & 255, b & 255, a & 255);
    },
    strokeRect(handle, x, y, w, h, r, g, b, a) {
      nat.strokeRect(handle, x, y, w, h, r & 255, g & 255, b & 255, a & 255);
    },
    drawLine(handle, x1, y1, x2, y2, r, g, b, a) {
      nat.drawLine(handle, x1, y1, x2, y2, r & 255, g & 255, b & 255, a & 255);
    },
    drawText(handle, x, y, text, r, g, b, a) {
      nat.drawText(handle, x, y, text, r & 255, g & 255, b & 255, a & 255);
    },
    blitRgba(handle, pixels, srcW, srcH, dx, dy, dw, dh) {
      nat.blitRgba(handle, pixels, srcW, srcH, dx, dy, dw, dh);
    },
    present(handle) {
      nat.present(handle);
    },
    pollEvents(handle) {
      return nat.pollEvents(handle);
    },
    getClipboardText(handle) {
      return parseNativeResult<string>(nat.getClipboardText(handle));
    },
    setClipboardText(handle, text) {
      return parseVoidResult(nat.setClipboardText(handle, text));
    },
    closeWindow(handle) {
      nat.closeWindow(handle);
    },
    yieldTick() {
      return new Promise<void>((r) => setImmediate(r));
    },
  };
  return sdlOk(addon);
}

function loadAddonFromPath(filePath: string): Result<SdlAddon, SdlError> {
  const canon = safeRealpath(resolve(filePath));
  const cached = loadedByPath.get(canon);
  if (cached !== undefined) return sdlOk(cached);
  try {
    const raw = nodeRequire(canon) as unknown;
    const wrapped = wrapNativeAddon(raw);
    if (wrapped.kind === "err") return wrapped;
    loadedByPath.set(canon, wrapped.value);
    return wrapped;
  } catch (e) {
    const err = e as { readonly code?: unknown; readonly message?: unknown };
    const code = err.code === "ENOENT" ? "ENOENT" : "EIO";
    const msg = typeof err.message === "string" ? err.message : String(e);
    return sdlErr(code, `@kw4r3n/triad-sdl: failed to load addon '${canon}': ${msg}`);
  }
}

function ensurePrivateCacheDir(overrideDir?: string): Result<string, SdlError> {
  const defaultBase =
    process.env.XDG_CACHE_HOME ||
    (process.platform === "win32"
      ? process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local")
      : join(homedir(), ".cache"));
  const raw =
    overrideDir !== undefined
      ? overrideDir
      : process.env.TRIAD_SDL_CACHE_DIR || join(defaultBase, "triad-sdl");
  if (raw.trim().length === 0) {
    return sdlErr("EIO", "@kw4r3n/triad-sdl: cache directory path is empty");
  }
  const dir = resolve(raw);
  let st;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    st = lstatSync(dir);
  } catch (e) {
    return sdlErr("EIO", `@kw4r3n/triad-sdl: cache directory '${dir}' is not usable: ${(e as Error).message}`);
  }
  if (!st.isDirectory()) {
    return sdlErr("EIO", `@kw4r3n/triad-sdl: cache directory '${dir}' must be a real directory (not a file or symlink)`);
  }
  if (process.platform !== "win32") {
    if ((process.getuid && st.uid !== process.getuid()) || (st.mode & 0o777) !== 0o700) {
      return sdlErr("EIO", `@kw4r3n/triad-sdl: cache directory '${dir}' must be private (0700) and owned by current user`);
    }
  }
  return sdlOk(dir);
}

function hasOptionsOverride(opts?: SdlLoadOptions): boolean {
  if (!opts) return false;
  return (
    opts.addonPath !== undefined ||
    opts.cacheDir !== undefined ||
    opts.cc !== undefined ||
    opts.pkgConfig !== undefined ||
    opts.nodeIncludeDir !== undefined
  );
}

const WIN_RENAME_RACE_CODES: ReadonlySet<string> = new Set(["EPERM", "EACCES", "EEXIST", "EBUSY"]);

interface NodeApiHeadersPkg {
  readonly include_dir?: string;
  readonly def_paths?: { readonly node_api_def?: string };
}

function loadNodeApiHeadersPkg(): NodeApiHeadersPkg | undefined {
  try {
    return nodeRequire("node-api-headers") as NodeApiHeadersPkg;
  } catch {
    return undefined;
  }
}

function materializeEmbeddedNodeApiHeaders(cacheDir: string): string {
  const dir = join(cacheDir, `node-api-headers-${NODE_API_EMBEDDED_VERSION}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const [name, content] of Object.entries(NODE_API_EMBEDDED_HEADERS)) {
    const dest = join(dir, name);
    if (!existsSync(dest)) {
      writeFileSync(dest, content, "utf8");
    }
  }
  return dir;
}

function renameFileAtomicWinSafe(tmpPath: string, outPath: string): { readonly ok: true; readonly renamed: boolean } | { readonly ok: false; readonly message: string } {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(tmpPath, outPath);
      return { ok: true, renamed: true };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (process.platform === "win32" && code && WIN_RENAME_RACE_CODES.has(code)) {
        try {
          const st = statSync(outPath);
          if (st.isFile() && st.size > 0) return { ok: true, renamed: false };
        } catch {
          // Retry below if tmpPath is briefly locked.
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

function ensureWindowsSdlImportLib(cacheDir: string, ccBin: string): Result<string, SdlError> {
  const pkgDef = loadNodeApiHeadersPkg()?.def_paths?.node_api_def;
  let defPath: string;
  if (pkgDef && existsSync(pkgDef)) {
    defPath = pkgDef;
  } else {
    defPath = join(cacheDir, `node-api-${NODE_API_EMBEDDED_VERSION}.def`);
    if (!existsSync(defPath)) {
      writeFileSync(defPath, NODE_API_EMBEDDED_DEF, "utf8");
    }
  }
  const h = createHash("sha256");
  h.update(process.arch);
  h.update("\0");
  h.update(readFileSync(defPath, "utf8"));
  const defHash = h.digest("hex").slice(0, 16);
  const libPath = join(cacheDir, `node-api-${process.arch}-${defHash}.a`);
  if (existsSync(libPath)) {
    try {
      if (statSync(libPath).size > 0) return sdlOk(libPath);
    } catch {
      // Regenerate below.
    }
  }

  const machine = process.arch === "arm64" ? "arm64" : process.arch === "ia32" ? "i386" : "i386:x86-64";
  const toolCands: { readonly bin: string; readonly args: readonly string[] }[] = [];
  if (process.env.TRIAD_DLLTOOL !== undefined) {
    const t = resolveToolCommand(process.env.TRIAD_DLLTOOL);
    if (!t) return sdlErr("ENOENT", "@kw4r3n/triad-sdl: empty TRIAD_DLLTOOL command");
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

  const tmpLib = `${libPath}.${process.pid}-${randomBytes(4).toString("hex")}.tmp.a`;
  let renamed = false;
  try {
    let built = false;
    for (const cand of toolCands) {
      const res = spawnSync(
        cand.bin,
        [...cand.args, "-m", machine, "-d", defPath, "-D", "node.exe", "-l", tmpLib],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
      );
      if (res.error) {
        const errno = (res.error as { readonly code?: string }).code;
        if (errno && SPAWN_ERRNOS.has(errno)) continue;
        return sdlErr(
          "EIO",
          `@kw4r3n/triad-sdl: failed to generate Windows Node-API import library with '${cand.bin}': ${res.error.message}`,
        );
      }
      if (res.status !== 0) {
        const detail = `${res.stderr ?? ""}\n${res.stdout ?? ""}`.trim();
        return sdlErr(
          "EIO",
          `@kw4r3n/triad-sdl: failed to generate Windows Node-API import library with '${cand.bin}':\n${detail}`,
        );
      }
      built = true;
      break;
    }
    if (!built) {
      return sdlErr(
        "ENOENT",
        "@kw4r3n/triad-sdl: Windows native SDL3 builds require llvm-dlltool (from LLVM or MSYS2 UCRT64) to generate the Node-API import library",
      );
    }
    const renRes = renameFileAtomicWinSafe(tmpLib, libPath);
    if (!renRes.ok) {
      return sdlErr(
        "EIO",
        `@kw4r3n/triad-sdl: failed to install Windows Node-API import library '${libPath}': ${renRes.message}`,
      );
    }
    renamed = renRes.renamed;
  } finally {
    if (!renamed) rmSync(tmpLib, { force: true });
  }
  return sdlOk(libPath);
}

export function resetSdlCacheForTest(): void {
  cachedDefaultAddon = undefined;
  loadedByPath.clear();
}

export function loadSdl(opts?: SdlLoadOptions): Result<SdlAddon, SdlError> {
  const platform = process.platform;
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") {
    return sdlErr(
      "ENOTSUP",
      `@kw4r3n/triad-sdl: unsupported platform '${platform}'; native SDL3 addon requires Linux, macOS, or Windows`,
    );
  }

  const useDefaultCache =
    !hasOptionsOverride(opts) &&
    !process.env.TRIAD_SDL_ADDON &&
    !process.env.TRIAD_SDL_CACHE_DIR &&
    !process.env.TRIAD_SDL_PKG_CONFIG;
  if (useDefaultCache && cachedDefaultAddon !== undefined) {
    return sdlOk(cachedDefaultAddon);
  }

  const finishDefault = (res: Result<SdlAddon, SdlError>): Result<SdlAddon, SdlError> => {
    if (useDefaultCache && res.kind === "ok") {
      cachedDefaultAddon = res.value;
    }
    return res;
  };

  // 2. Explicit opts.addonPath -> env TRIAD_SDL_ADDON -> sibling triad-sdl.node
  const explicitAddon =
    opts?.addonPath !== undefined
      ? opts.addonPath
      : process.env.TRIAD_SDL_ADDON && process.env.TRIAD_SDL_ADDON.length > 0
        ? process.env.TRIAD_SDL_ADDON
        : undefined;
  if (explicitAddon !== undefined) {
    if (explicitAddon.trim().length === 0) {
      return sdlErr("ENOENT", "@kw4r3n/triad-sdl: addonPath is empty");
    }
    const target = resolve(explicitAddon);
    if (!existsSync(target)) {
      return sdlErr("ENOENT", `@kw4r3n/triad-sdl: SDL3 addon not found at '${target}'`);
    }
    return finishDefault(loadAddonFromPath(target));
  }

  const siblingPath = fileURLToPath(new URL("./triad-sdl.node", import.meta.url));
  if (existsSync(siblingPath)) {
    return finishDefault(loadAddonFromPath(siblingPath));
  }

  // 3. Cache lookup / on-demand build via pkg-config + cc
  const pkgConfigRaw =
    opts?.pkgConfig !== undefined ? opts.pkgConfig : process.env.TRIAD_SDL_PKG_CONFIG || "pkg-config";
  const pkgTool = resolveToolCommand(pkgConfigRaw);
  if (!pkgTool) {
    return sdlErr("ENOENT", "@kw4r3n/triad-sdl: empty pkg-config command");
  }
  const pkgRes = spawnSync(pkgTool.bin, [...pkgTool.args, "--cflags", "--libs", "sdl3"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  });
  if (pkgRes.error || pkgRes.status !== 0) {
    const detail = pkgRes.error
      ? pkgRes.error.message
      : (pkgRes.stderr || pkgRes.stdout || `exit code ${String(pkgRes.status)}`).trim();
    return sdlErr("ENOENT", `@kw4r3n/triad-sdl: sdl3 development package not found via '${pkgTool.bin}': ${detail}`);
  }
  const { cflags, ldflags } = sanitizePkgFlags(splitShellFlags(pkgRes.stdout ?? ""));

  let nodeInc: string | undefined;
  const fallbackInc = resolve(process.execPath, "../../include/node");
  if (opts?.nodeIncludeDir !== undefined) {
    if (opts.nodeIncludeDir.trim().length > 0) {
      const cand = resolve(opts.nodeIncludeDir);
      if (existsSync(join(cand, "node_api.h"))) nodeInc = cand;
    }
    if (!nodeInc) {
      return sdlErr(
        "ENOENT",
        `@kw4r3n/triad-sdl: Node-API headers (node_api.h) not found at '${opts.nodeIncludeDir}'`,
      );
    }
  } else {
    const envInc = process.env.TRIAD_NODE_INCLUDE_DIR?.trim();
    const pkgInc = loadNodeApiHeadersPkg()?.include_dir;
    const cands = [
      ...(envInc ? [resolve(envInc)] : []),
      fallbackInc,
      resolve(safeRealpath(process.execPath), "../../include/node"),
      ...(pkgInc ? [resolve(pkgInc)] : []),
    ];
    nodeInc = cands.find((c) => existsSync(join(c, "node_api.h")));
    if (!nodeInc && platform !== "win32") {
      return sdlErr("ENOENT", `@kw4r3n/triad-sdl: Node-API headers (node_api.h) not found at '${fallbackInc}'`);
    }
  }

  const defaultCc = platform === "win32" ? "clang" : "cc";
  const rawCc = opts?.cc !== undefined ? opts.cc : process.env.CC || defaultCc;
  const ccTool = resolveToolCommand(rawCc);
  if (!ccTool) {
    return sdlErr("ENOENT", "@kw4r3n/triad-sdl: empty C compiler command");
  }
  const verRes = spawnSync(ccTool.bin, [...ccTool.args, "--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  });
  if (verRes.error) {
    return sdlErr(
      "ENOENT",
      `@kw4r3n/triad-sdl: C compiler '${ccTool.bin}' is unavailable: ${verRes.error.message}`,
    );
  }
  let ccVersion = "";
  if (verRes.status === 0) {
    ccVersion = `${verRes.stdout ?? ""}\n${verRes.stderr ?? ""}`
      .split(/\r?\n/)
      .slice(0, 2)
      .map((l) => l.trim())
      .filter(Boolean)
      .join(" | ");
  } else {
    try {
      const st = statSync(ccTool.bin);
      if (st.isFile()) ccVersion = `stat:${st.size}:${st.mtimeMs}`;
    } catch {
      ccVersion = "";
    }
  }

  const cacheDirRes = ensurePrivateCacheDir(opts?.cacheDir);
  if (cacheDirRes.kind === "err") return cacheDirRes;
  const cacheDir = cacheDirRes.value;

  if (!nodeInc) {
    try {
      nodeInc = materializeEmbeddedNodeApiHeaders(cacheDir);
    } catch (e) {
      return sdlErr(
        "EIO",
        `@kw4r3n/triad-sdl: failed to write embedded Node-API headers in '${cacheDir}': ${(e as Error).message}`,
      );
    }
  }

  const h = createHash("sha256");
  const keyParts = [
    SDL_ADDON_C_SOURCE,
    ccTool.bin,
    ccTool.args.join("\0"),
    ccVersion,
    cflags.join("\0"),
    ldflags.join("\0"),
    nodeInc,
    process.platform,
    process.arch,
    process.versions.modules ?? "",
  ];
  for (let i = 0; i < keyParts.length; i++) {
    if (i > 0) h.update("\0");
    h.update(keyParts[i]!);
  }
  const hash = h.digest("hex").slice(0, 32);
  const outPath = join(cacheDir, `triad-sdl-${hash}.node`);

  if (!existsSync(outPath)) {
    let trailingLibs: readonly string[];
    if (platform === "darwin") {
      trailingLibs = ["-lm"];
    } else if (platform === "win32") {
      const impRes = ensureWindowsSdlImportLib(cacheDir, ccTool.bin);
      if (impRes.kind === "err") return impRes;
      trailingLibs = [impRes.value];
    } else {
      trailingLibs = ["-lm", "-pthread"];
    }
    const suffix = `${process.pid}-${randomBytes(6).toString("hex")}`;
    const tmpC = join(cacheDir, `.tmp-${suffix}.c`);
    const tmpNode = join(cacheDir, `.tmp-${suffix}.node`);
    let renamed = false;
    try {
      try {
        writeFileSync(tmpC, SDL_ADDON_C_SOURCE, { encoding: "utf8", mode: 0o600 });
      } catch (e) {
        return sdlErr(
          "EIO",
          `@kw4r3n/triad-sdl: failed to write temporary C source '${tmpC}': ${(e as Error).message}`,
        );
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
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 60_000,
        },
      );
      if (compRes.error) {
        const errno = (compRes.error as { readonly code?: string }).code;
        return sdlErr(
          errno && SPAWN_ERRNOS.has(errno) ? "ENOENT" : "EIO",
          `@kw4r3n/triad-sdl: failed to invoke C compiler '${ccTool.bin}': ${compRes.error.message}`,
        );
      }
      if (compRes.status !== 0) {
        const detail = `${compRes.stderr ?? ""}\n${compRes.stdout ?? ""}`.trim();
        return sdlErr(
          "EIO",
          `@kw4r3n/triad-sdl: failed to compile SDL3 addon with '${ccTool.bin}':\n${detail}`,
        );
      }
      const renRes = renameFileAtomicWinSafe(tmpNode, outPath);
      if (!renRes.ok) {
        return sdlErr(
          "EIO",
          `@kw4r3n/triad-sdl: failed to install compiled SDL3 addon '${outPath}': ${renRes.message}`,
        );
      }
      renamed = renRes.renamed;
    } finally {
      rmSync(tmpC, { force: true });
      if (!renamed) rmSync(tmpNode, { force: true });
    }
  }

  return finishDefault(loadAddonFromPath(outPath));
}
