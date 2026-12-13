import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Result } from "@kw4r3n/triad-core";
import {
  buildCachedNodeApiAddon,
  findNodeIncludeDirPath,
  materializeEmbeddedNodeApiHeaders,
  probeCCompilerVersion,
  resolveAddonCacheDir,
  resolveToolCommandArgs,
  safeRealpath,
  sanitizePkgFlags,
  splitShellFlags,
} from "@kw4r3n/triad-core/internal/native-build";
import { SDL_ADDON_C_SOURCE } from "./addon-c.ts";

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

const nodeRequire = createRequire(import.meta.url);
const loadedByPath = new Map<string, SdlAddon>();
let cachedDefaultAddon: SdlAddon | undefined;

function sdlOk<T>(value: T): Result<T, SdlError> {
  return Result.ok(value);
}

function sdlErr(code: string, message: string): Result<never, SdlError> {
  return Result.err({ code, message });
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
  const envDir = overrideDir !== undefined ? overrideDir : process.env.TRIAD_SDL_CACHE_DIR;
  if (envDir !== undefined && envDir.trim().length === 0) {
    return sdlErr("EIO", "@kw4r3n/triad-sdl: cache directory path is empty");
  }
  const res = resolveAddonCacheDir({
    ...(envDir !== undefined ? { envDir } : {}),
    subdirs: ["triad-sdl"],
  });
  if (res.ok) return sdlOk(res.dir);
  if (res.kind === "not-usable") {
    return sdlErr("EIO", `@kw4r3n/triad-sdl: cache directory '${res.dir}' is not usable: ${res.reason}`);
  }
  return sdlErr("EIO", `@kw4r3n/triad-sdl: cache directory '${res.dir}' ${res.reason}`);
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
  const pkgTool = resolveToolCommandArgs(pkgConfigRaw);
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

  const nodeIncInput = opts?.nodeIncludeDir;
  let nodeInc = findNodeIncludeDirPath({
    ...(nodeIncInput !== undefined ? { overrideDir: nodeIncInput } : {}),
    includeUsrLocal: true,
  });
  if (nodeIncInput !== undefined && !nodeInc) {
    return sdlErr(
      "ENOENT",
      `@kw4r3n/triad-sdl: Node-API headers (node_api.h) not found at '${nodeIncInput}'`,
    );
  }

  const defaultCc = platform === "win32" ? "clang" : "cc";
  const rawCc = opts?.cc !== undefined ? opts.cc : process.env.CC || defaultCc;
  const ccTool = resolveToolCommandArgs(rawCc);
  if (!ccTool) {
    return sdlErr("ENOENT", "@kw4r3n/triad-sdl: empty C compiler command");
  }
  const verProbe = probeCCompilerVersion(ccTool);
  if (!verProbe.ok) {
    return sdlErr(
      "ENOENT",
      `@kw4r3n/triad-sdl: C compiler '${ccTool.bin}' is unavailable: ${verProbe.message}`,
    );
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

  const built = buildCachedNodeApiAddon({
    label: "@kw4r3n/triad-sdl",
    outPrefix: "triad-sdl",
    cSource: SDL_ADDON_C_SOURCE,
    cacheDir,
    ccTool,
    ccVersion: verProbe.version,
    nodeInc,
    cflags,
    ldflags,
  });
  if (!built.ok) {
    return sdlErr(built.code, built.message);
  }
  return finishDefault(loadAddonFromPath(built.outPath));
}
