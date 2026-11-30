import { Result, trap, type Capability, type Js } from "@triad/core";
import type { IoError } from "@triad/std";

const DEFAULT_DISPLAY_TITLE = "TriadScript";
const MAX_DISPLAY_DIM = 16384;

/** Configuration options for opening a 2D display surface. */
export interface DisplayConfig {
  readonly title?: string;
  readonly width: number;
  readonly height: number;
}

/** Validated display configuration with resolved default title. */
export interface NormalizedDisplayConfig {
  readonly title: string;
  readonly width: number;
  readonly height: number;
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
  readonly closed: boolean;
  readonly presentCount: number;
  readonly commands: readonly FakeDrawCommand[];
  readonly lastBlit: FakeBlitRecord | undefined;
  pushEvent(ev: DisplayEvent): void;
}

/** Converts an unknown thrown value into an `IoError` without swallowing Triad `Trap` errors. */
export function errorToIoError(e: unknown): IoError {
  if (typeof e === "object" && e !== null) {
    const rec = e as {
      readonly code?: unknown;
      readonly name?: unknown;
      readonly message?: unknown;
      readonly cause?: unknown;
    };
    let code = typeof rec.code === "string" && rec.code.length > 0 ? rec.code : undefined;
    if (code === undefined && typeof rec.cause === "object" && rec.cause !== null) {
      const causeRec = rec.cause as { readonly code?: unknown };
      if (typeof causeRec.code === "string" && causeRec.code.length > 0) {
        code = causeRec.code;
      }
    }
    if (code === undefined && typeof rec.name === "string" && rec.name.length > 0 && rec.name !== "Error") {
      code = rec.name;
    }
    const message = typeof rec.message === "string" ? rec.message : String(e);
    return { code: code ?? "EIO", message };
  }
  return { code: "EIO", message: String(e) };
}

/** Validates a `DisplayConfig` and resolves default `title` (`"TriadScript"`). */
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
  return Result.ok({ title, width, height });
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

/** Shared host `{ js }` validation matching `@triad/audio/web` (`T003` on invalid host). */
export function assertValidDisplayHost(
  host: { readonly js: Js },
  caller: string,
): Js {
  if (!host || typeof host !== "object") {
    trap("T003", `${caller}: expected host object with valid Js capability`);
  }
  const js = host.js;
  const rec = js as {
    readonly __triadJs?: unknown;
    readonly try?: unknown;
    readonly tryAsync?: unknown;
  };
  if (
    !js ||
    typeof js !== "object" ||
    rec.__triadJs !== true ||
    typeof rec.try !== "function" ||
    typeof rec.tryAsync !== "function"
  ) {
    trap("T003", `${caller}: expected valid Js capability`);
  }
  return js;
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

function cloneFakeDrawCommand(cmd: FakeDrawCommand): FakeDrawCommand {
  if (cmd.kind === "blitRgba") {
    return { ...cmd, pixels: cmd.pixels.slice() };
  }
  return { ...cmd, color: { ...cmd.color } };
}

class FakeDisplaySurfaceImpl implements FakeDisplaySurface {
  readonly title: string;
  readonly width: number;
  readonly height: number;
  readonly #commands: FakeDrawCommand[] = [];
  readonly #events: DisplayEvent[] = [];
  #lastBlit: FakeBlitRecord | undefined;
  #presentCount = 0;
  #closed = false;

  constructor(title: string, width: number, height: number, initialEvents: readonly DisplayEvent[]) {
    this.title = title;
    this.width = width;
    this.height = height;
    for (const ev of initialEvents) {
      this.#events.push({ ...ev });
    }
  }

  get closed(): boolean {
    return this.#closed;
  }

  get presentCount(): number {
    return this.#presentCount;
  }

  get commands(): readonly FakeDrawCommand[] {
    return this.#commands.map(cloneFakeDrawCommand);
  }

  get lastBlit(): FakeBlitRecord | undefined {
    if (this.#lastBlit === undefined) return undefined;
    return {
      ...this.#lastBlit,
      pixels: this.#lastBlit.pixels.slice(),
    };
  }

  pushEvent(ev: DisplayEvent): void {
    if (this.#closed) return;
    this.#events.push({ ...ev });
  }

  clear(color: DisplayColor): void {
    const c = normalizeDisplayColor(color, "FakeDisplaySurface.clear");
    if (this.#closed) return;
    this.#commands.push({ kind: "clear", color: c });
  }

  fillRect(x: number, y: number, w: number, h: number, color: DisplayColor): void {
    const c = normalizeDisplayColor(color, "FakeDisplaySurface.fillRect");
    if (this.#closed || !isFinitePoint(x, y) || !isFinitePositiveSize(w, h)) return;
    this.#commands.push({ kind: "fillRect", x, y, w, h, color: c });
  }

  strokeRect(x: number, y: number, w: number, h: number, color: DisplayColor): void {
    const c = normalizeDisplayColor(color, "FakeDisplaySurface.strokeRect");
    if (this.#closed || !isFinitePoint(x, y) || !isFinitePositiveSize(w, h)) return;
    this.#commands.push({ kind: "strokeRect", x, y, w, h, color: c });
  }

  drawLine(x1: number, y1: number, x2: number, y2: number, color: DisplayColor): void {
    const c = normalizeDisplayColor(color, "FakeDisplaySurface.drawLine");
    if (this.#closed || !isFinitePoint(x1, y1) || !isFinitePoint(x2, y2)) return;
    this.#commands.push({ kind: "drawLine", x1, y1, x2, y2, color: c });
  }

  drawText(x: number, y: number, text: string, color: DisplayColor): void {
    const c = normalizeDisplayColor(color, "FakeDisplaySurface.drawText");
    if (typeof text !== "string") {
      trap("T003", "FakeDisplaySurface.drawText: text must be a string");
    }
    if (this.#closed || !isFinitePoint(x, y)) return;
    this.#commands.push({ kind: "drawText", x, y, text, color: c });
  }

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
      "FakeDisplaySurface.blitRgba",
    );
    if (this.#closed || !shouldDraw || !isFinitePoint(dstX, dstY)) return;
    const needed = srcWidth * srcHeight * 4;
    const copy = pixels.slice(0, needed);
    const record: FakeBlitRecord = {
      pixels: copy,
      srcWidth,
      srcHeight,
      dstX,
      dstY,
      dstW,
      dstH,
    };
    this.#lastBlit = record;
    this.#commands.push({ kind: "blitRgba", ...record });
  }

  async present(): Promise<void> {
    if (this.#closed) return;
    this.#presentCount += 1;
  }

  pollEvents(): DisplayEvent[] {
    if (this.#closed) return [];
    return this.#events.splice(0);
  }

  isOpen(): boolean {
    return !this.#closed;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#events.length = 0;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/** Deterministic headless test double for `Display` without OS or browser dependencies. */
export class FakeDisplay implements Display {
  readonly __triadCapability = true as const;
  readonly __triadDisplay = true as const;
  readonly #surfaces: FakeDisplaySurface[] = [];
  readonly #pendingEvents: DisplayEvent[] = [];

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
    const { title, width, height } = cfgRes.value;
    const surface = new FakeDisplaySurfaceImpl(title, width, height, this.#pendingEvents.splice(0));
    this.#surfaces.push(surface);
    return Result.ok(surface);
  }
}
