import { Result, type Js } from "@kw4r3n/triad-core";
import { loadSdl, type SdlLoadOptions } from "@kw4r3n/triad-sdl";
import type { IoError } from "@kw4r3n/triad-std";
import {
  assertValidDisplayHost,
  createValidatedDisplaySurface,
  errorToIoError,
  normalizeDisplayConfig,
  type Display,
  type DisplayConfig,
  type DisplaySurface,
} from "./index.ts";

/** Optional native loader overrides forwarded to `@kw4r3n/triad-sdl`'s `loadSdl()`. */
export type SdlDisplayOptions = SdlLoadOptions;

/** Creates a `Display` capability backed by `@kw4r3n/triad-sdl` (native SDL3 on Linux, macOS, and Windows). */
export function createSdlDisplay(
  host: { readonly js: Js },
  opts?: SdlDisplayOptions,
): Display {
  const js = assertValidDisplayHost(host, "createSdlDisplay");
  const loadOpts = opts ? { ...opts } : undefined;

  return {
    __triadCapability: true,
    __triadDisplay: true,

    async open(config: DisplayConfig): Promise<Result<DisplaySurface, IoError>> {
      const cfgRes = normalizeDisplayConfig(config, "Display.open");
      if (cfgRes.kind === "err") return cfgRes;
      const { title, width, height, resizable } = cfgRes.value;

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

      const winRes = js.try(() => sdl.openWindow(title, width, height, resizable));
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
      let curWidth = width;
      let curHeight = height;

      return Result.ok(
        createValidatedDisplaySurface({
          width,
          height,
          getWidth: () => curWidth,
          getHeight: () => curHeight,
          isClosed: () => closed,
          clear: (c) => sdl.clear(handle, c.r, c.g, c.b, c.a),
          fillRect: (x, y, w, h, c) => sdl.fillRect(handle, x, y, w, h, c.r, c.g, c.b, c.a),
          strokeRect: (x, y, w, h, c) => sdl.strokeRect(handle, x, y, w, h, c.r, c.g, c.b, c.a),
          drawLine: (x1, y1, x2, y2, c) => sdl.drawLine(handle, x1, y1, x2, y2, c.r, c.g, c.b, c.a),
          drawText: (x, y, text, c) => sdl.drawText(handle, x, y, text, c.r, c.g, c.b, c.a),
          blitRgba: (pixels, srcWidth, srcHeight, dstX, dstY, dstW, dstH) =>
            sdl.blitRgba(handle, pixels, srcWidth, srcHeight, dstX, dstY, dstW, dstH),
          async present() {
            sdl.present(handle);
            await sdl.yieldTick();
          },
          pollEvents() {
            const events = sdl.pollEvents(handle);
            for (const ev of events) {
              if (ev.kind === "resize" && ev.width > 0 && ev.height > 0) {
                curWidth = ev.width;
                curHeight = ev.height;
              }
            }
            return events;
          },
          async getClipboardText() {
            const res = js.try(() => sdl.getClipboardText(handle));
            if (res.kind === "err") {
              return Result.err(errorToIoError(res.error));
            }
            if (!res.value.ok) {
              return Result.err({
                code: res.value.error.code,
                message: res.value.error.message,
              });
            }
            return Result.ok(res.value.value);
          },
          async setClipboardText(text: string) {
            const res = js.try(() => sdl.setClipboardText(handle, text));
            if (res.kind === "err") {
              return Result.err(errorToIoError(res.error));
            }
            if (!res.value.ok) {
              return Result.err({
                code: res.value.error.code,
                message: res.value.error.message,
              });
            }
            return Result.ok(undefined);
          },
          async close() {
            if (closed) return;
            closed = true;
            sdl.closeWindow(handle);
          },
        }),
      );
    },
  };
}
