export interface SdlError {
  readonly code: string;
  readonly message: string;
}

export type SdlResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: SdlError };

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
  ): SdlResult<SdlAudioHandle>;
  resumeAudio(handle: SdlAudioHandle): SdlResult<void>;
  pauseAudio(handle: SdlAudioHandle): SdlResult<void>;
  closeAudio(handle: SdlAudioHandle): void;

  openWindow(title: string, width: number, height: number, resizable?: boolean): SdlResult<SdlWindowHandle>;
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
  getClipboardText(handle: SdlWindowHandle): SdlResult<string>;
  setClipboardText(handle: SdlWindowHandle, text: string): SdlResult<void>;
  closeWindow(handle: SdlWindowHandle): void;

  yieldTick(): Promise<void>;
}

export declare function loadSdl(opts?: SdlLoadOptions): SdlResult<SdlAddon>;
export declare function resetSdlCacheForTest(): void;
