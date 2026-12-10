import { Result, type Js } from "@kw4r3n/triad-core";
import { loadSdl, type SdlError, type SdlLoadOptions } from "@kw4r3n/triad-sdl";
import { assertValidJsHost, type IoError } from "@kw4r3n/triad-std";
import {
  createValidatedDisplaySurface,
  errorToIoError,
  normalizeDisplayConfig,
  type Display,
  type DisplayConfig,
  type DisplaySurface,
} from "./index.ts";

/** Optional native loader overrides forwarded to `@kw4r3n/triad-sdl`'s `loadSdl()`. */
export type SdlDisplayOptions = SdlLoadOptions;

function callSdlResult<T>(
  js: Js,
  fn: () => Result<T, SdlError>,
): Result<T, IoError> {
  const res = js.try(fn);
  if (res.kind === "err") {
    return Result.err(errorToIoError(res.error));
  }
  return res.value;
}

/** Creates a `Display` capability backed by `@kw4r3n/triad-sdl` (native SDL3 on Linux, macOS, and Windows). */
export function createSdlDisplay(
  host: { readonly js: Js },
  opts?: SdlDisplayOptions,
): Display {
  const js = assertValidJsHost(host, "createSdlDisplay");
  const loadOpts = opts ? { ...opts } : undefined;

  return {
    __triadCapability: true,
    __triadDisplay: true,

    async open(config: DisplayConfig): Promise<Result<DisplaySurface, IoError>> {
      const cfgRes = normalizeDisplayConfig(config, "Display.open");
      if (cfgRes.kind === "err") return cfgRes;
      const { title, width, height, resizable } = cfgRes.value;

      const loadRes = callSdlResult(js, () => loadSdl(loadOpts));
      if (loadRes.kind === "err") return loadRes;
      const sdl = loadRes.value;

      const winRes = callSdlResult(js, () => sdl.openWindow(title, width, height, resizable));
      if (winRes.kind === "err") return winRes;
      const handle = winRes.value;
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
            return callSdlResult(js, () => sdl.getClipboardText(handle));
          },
          async setClipboardText(text: string) {
            return callSdlResult(js, () => sdl.setClipboardText(handle, text));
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
