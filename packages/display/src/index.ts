import { Result, trap, type Capability, type Js } from "@kw4r3n/triad-core";
import { assertValidJsHost, errorToIoError, type IoError } from "@kw4r3n/triad-std";
export { errorToIoError };

const DEFAULT_DISPLAY_TITLE = "TriadScript";
const MAX_DISPLAY_DIM = 16384;

/** Configuration options for opening a 2D display surface. */
export interface DisplayConfig {
  readonly title?: string;
  readonly width: number;
  readonly height: number;
  readonly resizable?: boolean;
}

/** Validated display configuration with resolved default title and flags. */
export interface NormalizedDisplayConfig {
  readonly title: string;
  readonly width: number;
  readonly height: number;
  readonly resizable: boolean;
}

/** 8-bit RGBA color value for 2D display drawing primitives. */
export interface DisplayColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

/** Discriminated input/window event emitted by `DisplaySurface.pollEvents()`. */
export type DisplayEvent =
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

/** Active 2D display window/canvas surface with async disposal. */
export interface DisplaySurface extends AsyncDisposable {
  readonly width: number;
  readonly height: number;
  clear(color: DisplayColor): void;
  fillRect(x: number, y: number, w: number, h: number, color: DisplayColor): void;
  strokeRect(x: number, y: number, w: number, h: number, color: DisplayColor): void;
  drawLine(x1: number, y1: number, x2: number, y2: number, color: DisplayColor): void;
  drawText(x: number, y: number, text: string, color: DisplayColor): void;
  blitRgba(
    pixels: Uint8Array,
    srcWidth: number,
    srcHeight: number,
    dstX: number,
    dstY: number,
    dstW: number,
    dstH: number,
  ): void;
  present(): Promise<void>;
  pollEvents(): DisplayEvent[];
  getClipboardText(): Promise<Result<string, IoError>>;
  setClipboardText(text: string): Promise<Result<void, IoError>>;
  isOpen(): boolean;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** Media capability for opening 2D graphical display surfaces. */
export interface Display extends Capability {
  readonly __triadDisplay: true;
  open(config: DisplayConfig): Promise<Result<DisplaySurface, IoError>>;
}

/** Recorded RGBA blit payload stored by `FakeDisplaySurface`. */
export interface FakeBlitRecord {
  readonly pixels: Uint8Array;
  readonly srcWidth: number;
  readonly srcHeight: number;
  readonly dstX: number;
  readonly dstY: number;
  readonly dstW: number;
  readonly dstH: number;
}

/** Recorded 2D drawing operation captured by `FakeDisplaySurface`. */
export type FakeDrawCommand =
  | { readonly kind: "clear"; readonly color: DisplayColor }
  | {
      readonly kind: "fillRect";
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
      readonly color: DisplayColor;
    }
  | {
      readonly kind: "strokeRect";
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
      readonly color: DisplayColor;
    }
  | {
      readonly kind: "drawLine";
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
      readonly color: DisplayColor;
    }
  | {
      readonly kind: "drawText";
      readonly x: number;
      readonly y: number;
      readonly text: string;
      readonly color: DisplayColor;
    }
  | ({ readonly kind: "blitRgba" } & FakeBlitRecord);

/** Deterministic in-memory display surface created by `FakeDisplay`. */
export interface FakeDisplaySurface extends DisplaySurface {
  readonly title: string;
  readonly resizable: boolean;
  readonly closed: boolean;
  readonly presentCount: number;
  readonly commands: readonly FakeDrawCommand[];
  readonly lastBlit: FakeBlitRecord | undefined;
  pushEvent(ev: DisplayEvent): void;
}

/** Validates a `DisplayConfig` and resolves default `title` (`"TriadScript"`) and `resizable` (`false`). */
export function normalizeDisplayConfig(
  config: DisplayConfig,
  caller = "Display.open",
): Result<NormalizedDisplayConfig, IoError> {
  if (!config || typeof config !== "object") {
    return Result.err({ code: "EINVAL", message: `${caller}: config must be an object` });
  }
  if (config.title !== undefined && typeof config.title !== "string") {
    return Result.err({
      code: "EINVAL",
      message: `${caller}: invalid title (expected string)`,
    });
  }
  if (config.resizable !== undefined && typeof config.resizable !== "boolean") {
    return Result.err({
      code: "EINVAL",
      message: `${caller}: config.resizable must be a boolean`,
    });
  }
  const title = config.title === undefined ? DEFAULT_DISPLAY_TITLE : config.title;
  const { width, height } = config;
  if (
    typeof width !== "number" ||
    !Number.isInteger(width) ||
    width < 1 ||
    width > MAX_DISPLAY_DIM
  ) {
    return Result.err({
      code: "EINVAL",
      message: `${caller}: invalid width ${String(width)} (expected integer 1..${MAX_DISPLAY_DIM})`,
    });
  }
  if (
    typeof height !== "number" ||
    !Number.isInteger(height) ||
    height < 1 ||
    height > MAX_DISPLAY_DIM
  ) {
    return Result.err({
      code: "EINVAL",
      message: `${caller}: invalid height ${String(height)} (expected integer 1..${MAX_DISPLAY_DIM})`,
    });
  }
  return Result.ok({ title, width, height, resizable: config.resizable ?? false });
}

function normalizeColorChannel(val: number, name: string, caller: string): number {
  if (typeof val !== "number" || !Number.isFinite(val)) {
    trap("T003", `${caller}: invalid color channel '${name}' (${String(val)})`);
  }
  const clamped = Math.min(255, Math.max(0, Math.round(val)));
  return clamped === 0 ? 0 : clamped;
}

/** Validates finite color channels and clamps each channel to an integer byte `0..255`. */
export function normalizeDisplayColor(
  color: DisplayColor,
  caller = "DisplaySurface",
): DisplayColor {
  if (!color || typeof color !== "object") {
    trap("T003", `${caller}: expected DisplayColor object`);
  }
  return {
    r: normalizeColorChannel(color.r, "r", caller),
    g: normalizeColorChannel(color.g, "g", caller),
    b: normalizeColorChannel(color.b, "b", caller),
    a: normalizeColorChannel(color.a, "a", caller),
  };
}

/**
 * Validates `blitRgba` source buffer (`Uint8Array`, `T003`), source dimensions (`1..16384`, `T002`),
 * and byte length (`>= srcWidth * srcHeight * 4`, `T002`). Returns whether the destination rect is drawable.
 */
export function validateBlitRgba(
  pixels: Uint8Array,
  srcWidth: number,
  srcHeight: number,
  dstW: number,
  dstH: number,
  caller = "DisplaySurface.blitRgba",
): boolean {
  if (!(pixels instanceof Uint8Array)) {
    trap("T003", `${caller}: pixels must be a Uint8Array`);
  }
  if (
    typeof srcWidth !== "number" ||
    !Number.isInteger(srcWidth) ||
    srcWidth < 1 ||
    srcWidth > MAX_DISPLAY_DIM ||
    typeof srcHeight !== "number" ||
    !Number.isInteger(srcHeight) ||
    srcHeight < 1 ||
    srcHeight > MAX_DISPLAY_DIM
  ) {
    trap(
      "T002",
      `${caller}: invalid source dimensions ${String(srcWidth)}x${String(srcHeight)} (expected integers 1..${MAX_DISPLAY_DIM})`,
    );
  }
  const requiredBytes = srcWidth * srcHeight * 4;
  if (pixels.byteLength < requiredBytes) {
    trap(
      "T002",
      `${caller}: pixel buffer too small (${pixels.byteLength} < ${requiredBytes} bytes)`,
    );
  }
  return isFinitePositiveSize(dstW, dstH);
}

/** Shared host `{ js }` validation matching `@kw4r3n/triad-audio/web` (`T003` on invalid host). */
export function assertValidDisplayHost(host: { readonly js: Js }, caller: string): Js {
  return assertValidJsHost(host, caller);
}

/** True when both coordinates are finite numbers. */
export function isFinitePoint(x: number, y: number): boolean {
  return typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y);
}

/** True when both dimensions are finite positive numbers. */
export function isFinitePositiveSize(w: number, h: number): boolean {
  return (
    typeof w === "number" &&
    typeof h === "number" &&
    Number.isFinite(w) &&
    Number.isFinite(h) &&
    w > 0 &&
    h > 0
  );
}

/** Backend hooks passed to `createValidatedDisplaySurface`. */
export interface ValidatedDisplaySurfaceBackend {
  readonly width: number;
  readonly height: number;
  readonly getWidth?: () => number;
  readonly getHeight?: () => number;
  readonly callerPrefix?: string;
  readonly isClosed: () => boolean;
  readonly clear: (color: DisplayColor) => void;
  readonly fillRect: (x: number, y: number, w: number, h: number, color: DisplayColor) => void;
  readonly strokeRect: (x: number, y: number, w: number, h: number, color: DisplayColor) => void;
  readonly drawLine: (x1: number, y1: number, x2: number, y2: number, color: DisplayColor) => void;
  readonly drawText: (x: number, y: number, text: string, color: DisplayColor) => void;
  readonly blitRgba: (
    pixels: Uint8Array,
    srcWidth: number,
    srcHeight: number,
    dstX: number,
    dstY: number,
    dstW: number,
    dstH: number,
  ) => void;
  readonly present: () => Promise<void>;
  readonly pollEvents: () => DisplayEvent[];
  readonly getClipboardText?: () => Promise<Result<string, IoError>>;
  readonly setClipboardText?: (text: string) => Promise<Result<void, IoError>>;
  readonly close: () => Promise<void>;
}

/** Wraps a backend with shared DisplaySurface draw-guard validation, closed checks, and async disposal. */
export function createValidatedDisplaySurface(
  backend: ValidatedDisplaySurfaceBackend,
): DisplaySurface {
  const prefix = backend.callerPrefix ?? "DisplaySurface";
  const close = backend.close;
  return {
    get width(): number {
      return backend.getWidth ? backend.getWidth() : backend.width;
    },
    get height(): number {
      return backend.getHeight ? backend.getHeight() : backend.height;
    },
    clear(color: DisplayColor): void {
      const c = normalizeDisplayColor(color, `${prefix}.clear`);
      if (backend.isClosed()) return;
      backend.clear(c);
    },
    fillRect(x: number, y: number, w: number, h: number, color: DisplayColor): void {
      const c = normalizeDisplayColor(color, `${prefix}.fillRect`);
      if (backend.isClosed() || !isFinitePoint(x, y) || !isFinitePositiveSize(w, h)) return;
      backend.fillRect(x, y, w, h, c);
    },
    strokeRect(x: number, y: number, w: number, h: number, color: DisplayColor): void {
      const c = normalizeDisplayColor(color, `${prefix}.strokeRect`);
      if (backend.isClosed() || !isFinitePoint(x, y) || !isFinitePositiveSize(w, h)) return;
      backend.strokeRect(x, y, w, h, c);
    },
    drawLine(x1: number, y1: number, x2: number, y2: number, color: DisplayColor): void {
      const c = normalizeDisplayColor(color, `${prefix}.drawLine`);
      if (backend.isClosed() || !isFinitePoint(x1, y1) || !isFinitePoint(x2, y2)) return;
      backend.drawLine(x1, y1, x2, y2, c);
    },
    drawText(x: number, y: number, text: string, color: DisplayColor): void {
      const c = normalizeDisplayColor(color, `${prefix}.drawText`);
      if (typeof text !== "string") {
        trap("T003", `${prefix}.drawText: text must be a string`);
      }
      if (backend.isClosed() || !isFinitePoint(x, y)) return;
      backend.drawText(x, y, text, c);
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
        `${prefix}.blitRgba`,
      );
      if (backend.isClosed() || !shouldDraw || !isFinitePoint(dstX, dstY)) return;
      backend.blitRgba(pixels, srcWidth, srcHeight, dstX, dstY, dstW, dstH);
    },
    present(): Promise<void> {
      if (backend.isClosed()) return Promise.resolve();
      return backend.present();
    },
    pollEvents(): DisplayEvent[] {
      if (backend.isClosed()) return [];
      return backend.pollEvents();
    },
    async getClipboardText(): Promise<Result<string, IoError>> {
      if (backend.isClosed()) {
        return Result.err({
          code: "EINVAL",
          message: `${prefix}.getClipboardText: surface is closed`,
        });
      }
      if (!backend.getClipboardText) {
        return Result.err({
          code: "ENOTSUP",
          message: `${prefix}.getClipboardText: clipboard is unavailable`,
        });
      }
      return backend.getClipboardText();
    },
    async setClipboardText(text: string): Promise<Result<void, IoError>> {
      if (typeof text !== "string") {
        trap("T003", `${prefix}.setClipboardText: text must be a string`);
      }
      if (backend.isClosed()) {
        return Result.err({
          code: "EINVAL",
          message: `${prefix}.setClipboardText: surface is closed`,
        });
      }
      if (!backend.setClipboardText) {
        return Result.err({
          code: "ENOTSUP",
          message: `${prefix}.setClipboardText: clipboard is unavailable`,
        });
      }
      return backend.setClipboardText(text);
    },
    isOpen(): boolean {
      return !backend.isClosed();
    },
    close,
    async [Symbol.asyncDispose](): Promise<void> {
      await close();
    },
  };
}

function cloneFakeDrawCommand(cmd: FakeDrawCommand): FakeDrawCommand {
  if (cmd.kind === "blitRgba") {
    return { ...cmd, pixels: cmd.pixels.slice() };
  }
  return { ...cmd, color: { ...cmd.color } };
}

function createFakeDisplaySurface(
  title: string,
  width: number,
  height: number,
  resizable: boolean,
  initialEvents: readonly DisplayEvent[],
  getClipboard: () => string,
  setClipboard: (text: string) => void,
): FakeDisplaySurface {
  const commands: FakeDrawCommand[] = [];
  const events: DisplayEvent[] = initialEvents.map((ev) => ({ ...ev }));
  let curWidth = width;
  let curHeight = height;
  let lastBlit: FakeBlitRecord | undefined;
  let presentCount = 0;
  let closed = false;

  const base = createValidatedDisplaySurface({
    width,
    height,
    getWidth: () => curWidth,
    getHeight: () => curHeight,
    callerPrefix: "FakeDisplaySurface",
    isClosed: () => closed,
    clear: (color) => {
      commands.push({ kind: "clear", color });
    },
    fillRect: (x, y, w, h, color) => {
      commands.push({ kind: "fillRect", x, y, w, h, color });
    },
    strokeRect: (x, y, w, h, color) => {
      commands.push({ kind: "strokeRect", x, y, w, h, color });
    },
    drawLine: (x1, y1, x2, y2, color) => {
      commands.push({ kind: "drawLine", x1, y1, x2, y2, color });
    },
    drawText: (x, y, text, color) => {
      commands.push({ kind: "drawText", x, y, text, color });
    },
    blitRgba: (pixels, srcWidth, srcHeight, dstX, dstY, dstW, dstH) => {
      const record: FakeBlitRecord = {
        pixels: pixels.slice(0, srcWidth * srcHeight * 4),
        srcWidth,
        srcHeight,
        dstX,
        dstY,
        dstW,
        dstH,
      };
      lastBlit = record;
      commands.push({ kind: "blitRgba", ...record });
    },
    async present() {
      presentCount += 1;
    },
    pollEvents: () => {
      const drained = events.splice(0);
      for (const ev of drained) {
        if (
          ev.kind === "resize" &&
          Number.isFinite(ev.width) &&
          Number.isFinite(ev.height) &&
          ev.width > 0 &&
          ev.height > 0
        ) {
          curWidth = ev.width;
          curHeight = ev.height;
        }
      }
      return drained;
    },
    getClipboardText: () => Promise.resolve(Result.ok(getClipboard())),
    setClipboardText: (text: string) => {
      setClipboard(text);
      return Promise.resolve(Result.ok(undefined));
    },
    async close() {
      if (closed) return;
      closed = true;
      events.length = 0;
    },
  });

  return {
    ...base,
    get width(): number {
      return curWidth;
    },
    get height(): number {
      return curHeight;
    },
    title,
    resizable,
    get closed(): boolean {
      return closed;
    },
    get presentCount(): number {
      return presentCount;
    },
    get commands(): readonly FakeDrawCommand[] {
      return commands.map(cloneFakeDrawCommand);
    },
    get lastBlit(): FakeBlitRecord | undefined {
      return lastBlit === undefined ? undefined : { ...lastBlit, pixels: lastBlit.pixels.slice() };
    },
    pushEvent(ev: DisplayEvent): void {
      if (closed) return;
      events.push({ ...ev });
    },
  };
}

/** Deterministic headless test double for `Display` without OS or browser dependencies. */
export class FakeDisplay implements Display {
  readonly __triadCapability = true as const;
  readonly __triadDisplay = true as const;
  readonly #surfaces: FakeDisplaySurface[] = [];
  readonly #pendingEvents: DisplayEvent[] = [];
  #clipboard = "";

  get surfaces(): readonly FakeDisplaySurface[] {
    return [...this.#surfaces];
  }

  get latestSurface(): FakeDisplaySurface | undefined {
    return this.#surfaces[this.#surfaces.length - 1];
  }

  get title(): string | undefined {
    return this.latestSurface?.title;
  }

  get closed(): boolean {
    return this.latestSurface ? this.latestSurface.closed : false;
  }

  get presentCount(): number {
    return this.latestSurface?.presentCount ?? 0;
  }

  get commands(): readonly FakeDrawCommand[] {
    return this.latestSurface?.commands ?? [];
  }

  get lastBlit(): FakeBlitRecord | undefined {
    return this.latestSurface?.lastBlit;
  }

  get clipboardText(): string {
    return this.#clipboard;
  }

  setClipboardText(text: string): void {
    if (typeof text !== "string") {
      trap("T003", "FakeDisplay.setClipboardText: text must be a string");
    }
    this.#clipboard = text;
  }

  pushEvent(ev: DisplayEvent): void {
    for (let i = this.#surfaces.length - 1; i >= 0; i -= 1) {
      const surface = this.#surfaces[i];
      if (surface !== undefined && surface.isOpen()) {
        surface.pushEvent(ev);
        return;
      }
    }
    this.#pendingEvents.push({ ...ev });
  }

  async open(config: DisplayConfig): Promise<Result<FakeDisplaySurface, IoError>> {
    const cfgRes = normalizeDisplayConfig(config, "FakeDisplay.open");
    if (cfgRes.kind === "err") return cfgRes;
    const { title, width, height, resizable } = cfgRes.value;
    const surface = createFakeDisplaySurface(
      title,
      width,
      height,
      resizable,
      this.#pendingEvents.splice(0),
      () => this.#clipboard,
      (t) => {
        this.#clipboard = t;
      },
    );
    this.#surfaces.push(surface);
    return Result.ok(surface);
  }
}
