import { Result, trap, type Js } from "@triad/core";
import { loadSdl, type SdlLoadOptions } from "@triad/sdl";
import type { IoError } from "@triad/std";
import {
  assertValidDisplayHost,
  errorToIoError,
  isFinitePoint,
  isFinitePositiveSize,
  normalizeDisplayColor,
  normalizeDisplayConfig,
  validateBlitRgba,
  type Display,
  type DisplayColor,
  type DisplayConfig,
  type DisplayEvent,
  type DisplaySurface,
} from "./index.ts";

/** Optional native loader overrides forwarded to `@triad/sdl`'s `loadSdl()`. */
export interface SdlDisplayOptions {
  readonly addonPath?: string;
  readonly cacheDir?: string;
  readonly cc?: string;
  readonly pkgConfig?: string;
  readonly nodeIncludeDir?: string;
}

function buildSdlLoadOptions(opts?: SdlDisplayOptions): SdlLoadOptions | undefined {
  if (!opts) return undefined;
  const out: {
    addonPath?: string;
    cacheDir?: string;
    cc?: string;
    pkgConfig?: string;
    nodeIncludeDir?: string;
  } = {};
  if (opts.addonPath !== undefined) out.addonPath = opts.addonPath;
  if (opts.cacheDir !== undefined) out.cacheDir = opts.cacheDir;
  if (opts.cc !== undefined) out.cc = opts.cc;
  if (opts.pkgConfig !== undefined) out.pkgConfig = opts.pkgConfig;
  if (opts.nodeIncludeDir !== undefined) out.nodeIncludeDir = opts.nodeIncludeDir;
  return out;
}

/** Creates a `Display` capability backed by `@triad/sdl` (native SDL3 on Linux). */
export function createSdlDisplay(
  host: { readonly js: Js },
  opts?: SdlDisplayOptions,
): Display {
  const js = assertValidDisplayHost(host, "createSdlDisplay");
  const loadOpts = buildSdlLoadOptions(opts);

  return {
    __triadCapability: true,
    __triadDisplay: true,

    async open(config: DisplayConfig): Promise<Result<DisplaySurface, IoError>> {
      const cfgRes = normalizeDisplayConfig(config, "Display.open");
      if (cfgRes.kind === "err") return cfgRes;
      const { title, width, height } = cfgRes.value;

      const loadRes = js.try(() => loadSdl(loadOpts));
      if (loadRes.kind === "err") {
        return Result.err(errorToIoError(loadRes.error));
      }
      if (!loadRes.value.ok) {
        return Result.err({
          code: loadRes.value.error.code,
          message: loadRes.value.error.message,
        });
      }
      const sdl = loadRes.value.value;

      const winRes = js.try(() => sdl.openWindow(title, width, height));
      if (winRes.kind === "err") {
        return Result.err(errorToIoError(winRes.error));
      }
      if (!winRes.value.ok) {
        return Result.err({
          code: winRes.value.error.code,
          message: winRes.value.error.message,
        });
      }
      const handle = winRes.value.value;
      let closed = false;

      const close = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        sdl.closeWindow(handle);
      };

      return Result.ok({
        width,
        height,

        clear(color: DisplayColor): void {
          const c = normalizeDisplayColor(color, "DisplaySurface.clear");
          if (closed) return;
          sdl.clear(handle, c.r, c.g, c.b, c.a);
        },

        fillRect(x: number, y: number, w: number, h: number, color: DisplayColor): void {
          const c = normalizeDisplayColor(color, "DisplaySurface.fillRect");
          if (closed || !isFinitePoint(x, y) || !isFinitePositiveSize(w, h)) return;
          sdl.fillRect(handle, x, y, w, h, c.r, c.g, c.b, c.a);
        },

        strokeRect(x: number, y: number, w: number, h: number, color: DisplayColor): void {
          const c = normalizeDisplayColor(color, "DisplaySurface.strokeRect");
          if (closed || !isFinitePoint(x, y) || !isFinitePositiveSize(w, h)) return;
          sdl.strokeRect(handle, x, y, w, h, c.r, c.g, c.b, c.a);
        },

        drawLine(x1: number, y1: number, x2: number, y2: number, color: DisplayColor): void {
          const c = normalizeDisplayColor(color, "DisplaySurface.drawLine");
          if (closed || !isFinitePoint(x1, y1) || !isFinitePoint(x2, y2)) return;
          sdl.drawLine(handle, x1, y1, x2, y2, c.r, c.g, c.b, c.a);
        },

        drawText(x: number, y: number, text: string, color: DisplayColor): void {
          const c = normalizeDisplayColor(color, "DisplaySurface.drawText");
          if (typeof text !== "string") {
            trap("T003", "DisplaySurface.drawText: text must be a string");
          }
          if (closed || !isFinitePoint(x, y)) return;
          sdl.drawText(handle, x, y, text, c.r, c.g, c.b, c.a);
        },

        blitRgba(
          pixels: Uint8Array,
          srcWidth: number,
          srcHeight: number,
          dstX: number,
          dstY: number,
          dstW: number,
          dstH: number,
        ): void {
          const shouldDraw = validateBlitRgba(
            pixels,
            srcWidth,
            srcHeight,
            dstW,
            dstH,
            "DisplaySurface.blitRgba",
          );
          if (closed || !shouldDraw || !isFinitePoint(dstX, dstY)) return;
          sdl.blitRgba(handle, pixels, srcWidth, srcHeight, dstX, dstY, dstW, dstH);
        },

        async present(): Promise<void> {
          if (closed) return;
          sdl.present(handle);
          await sdl.yieldTick();
        },

        pollEvents(): DisplayEvent[] {
          if (closed) return [];
          return sdl.pollEvents(handle);
        },

        isOpen(): boolean {
          return !closed;
        },

        close,

        async [Symbol.asyncDispose](): Promise<void> {
          await close();
        },
      });
    },
  };
}
