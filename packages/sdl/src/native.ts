/// <reference path="./sdl_native_shim.c.d.ts" />
// @kw4r3n/triad-sdl/native: standalone native SDL3 UI & 2D GPU renderer bindings (`--target=native`).
// Exposes move-only `CHandle` resources (`SdlWindow`, `SdlTexture`) and safe `strict` ("use owned")
// wrappers over `c:local:sdl_native_shim.h:sdl_native_shim.c:sdl3`, plus pure `"use rt"` helpers.

import {
  CHandle,
  Ptr,
  Result,
  Vec,
  f32,
  i32,
  i64 as toI64,
  u32,
  u64 as toU64,
  u8,
  usize,
  type Alloc,
  type CType,
  type Ffi,
  type Mut,
  type Ref,
  type Slice,
  type f32 as F32,
  type i32 as I32,
  type i64,
  type u32 as U32,
  type u64,
  type u8 as U8,
  type usize as USize,
} from "@kw4r3n/triad-core";
import {
  TS_SDL_BLEND_ADD,
  TS_SDL_BLEND_BLEND,
  TS_SDL_BLEND_MOD,
  TS_SDL_BLEND_MUL,
  TS_SDL_BLEND_NONE,
  TS_SDL_CURSOR_CROSSHAIR,
  TS_SDL_CURSOR_DEFAULT,
  TS_SDL_CURSOR_EW_RESIZE,
  TS_SDL_CURSOR_MOVE,
  TS_SDL_CURSOR_NESW_RESIZE,
  TS_SDL_CURSOR_NOT_ALLOWED,
  TS_SDL_CURSOR_NS_RESIZE,
  TS_SDL_CURSOR_NWSE_RESIZE,
  TS_SDL_CURSOR_POINTER,
  TS_SDL_CURSOR_TEXT,
  TS_SDL_CURSOR_WAIT,
  TS_SDL_ERR_CLIPBOARD,
  TS_SDL_ERR_INIT,
  TS_SDL_ERR_INVALID_ARG,
  TS_SDL_ERR_RENDERER,
  TS_SDL_ERR_TEXTURE,
  TS_SDL_ERR_WINDOW,
  TS_SDL_EV_CLOSE,
  TS_SDL_EV_DISPLAY_SCALE_CHANGED,
  TS_SDL_EV_EXPOSED,
  TS_SDL_EV_FOCUS_GAINED,
  TS_SDL_EV_FOCUS_LOST,
  TS_SDL_EV_KEY_DOWN,
  TS_SDL_EV_KEY_UP,
  TS_SDL_EV_MOUSE_DOWN,
  TS_SDL_EV_MOUSE_ENTER,
  TS_SDL_EV_MOUSE_LEAVE,
  TS_SDL_EV_MOUSE_MOVE,
  TS_SDL_EV_MOUSE_UP,
  TS_SDL_EV_MOUSE_WHEEL,
  TS_SDL_EV_PIXEL_SIZE_CHANGED,
  TS_SDL_EV_QUIT,
  TS_SDL_EV_RENDER_DEVICE_RESET,
  TS_SDL_EV_RENDER_TARGETS_RESET,
  TS_SDL_EV_RESIZE,
  TS_SDL_EV_TEXT_EDITING,
  TS_SDL_EV_TEXT_INPUT,
  TS_SDL_EV_WAKE,
  TS_SDL_MOD_LALT,
  TS_SDL_MOD_MODE,
  TS_SDL_MOD_RALT,
  TS_SDL_OK,
  TS_SDL_SCALE_LINEAR,
  TS_SDL_SCALE_NEAREST,
  TS_SDL_TEX_STATIC,
  TS_SDL_TEX_STREAMING,
  TS_SDL_TEX_TARGET,
  TS_SDL_WIN_BORDERLESS,
  TS_SDL_WIN_HIDDEN,
  TS_SDL_WIN_HIGH_DPI,
  TS_SDL_WIN_RESIZABLE,
  TS_SDL_WIN_TRANSPARENT,
  ts_sdl_capture_mouse,
  ts_sdl_clear,
  ts_sdl_clear_clip_rect,
  ts_sdl_clear_composition,
  ts_sdl_clipboard_copy,
  ts_sdl_clipboard_len,
  ts_sdl_close_window,
  ts_sdl_copy_event_text,
  ts_sdl_create_texture,
  ts_sdl_destroy_texture,
  ts_sdl_draw_line,
  ts_sdl_fill_rect,
  ts_sdl_fill_rounded_rect,
  ts_sdl_get_display_scale,
  ts_sdl_get_window_pixel_size,
  ts_sdl_get_window_size,
  ts_sdl_is_text_input_active,
  ts_sdl_open_window,
  ts_sdl_poll_event,
  ts_sdl_present,
  ts_sdl_push_wake,
  ts_sdl_raw_renderer_ptr,
  ts_sdl_raw_texture_ptr,
  ts_sdl_raw_window_ptr,
  ts_sdl_render_texture,
  ts_sdl_reset_render_target,
  ts_sdl_set_clip_rect,
  ts_sdl_set_clipboard_text,
  ts_sdl_set_draw_blend_mode,
  ts_sdl_set_render_target,
  ts_sdl_set_system_cursor,
  ts_sdl_set_text_input_area,
  ts_sdl_set_texture_blend_mode,
  ts_sdl_set_texture_scale_mode,
  ts_sdl_set_window_minimum_size,
  ts_sdl_set_window_size,
  ts_sdl_set_window_title,
  ts_sdl_start_text_input,
  ts_sdl_stop_text_input,
  ts_sdl_stroke_rect,
  ts_sdl_update_texture,
  ts_sdl_wait_event_timeout,
  ts_sdl_wake_event_type,
  type TS_SdlEventFlat,
} from "c:local:sdl_native_shim.h:sdl_native_shim.c:sdl3";

export type SdlWindow = CHandle<CType<"TS_SdlWindow">>;
export type SdlTexture = CHandle<CType<"TS_SdlTexture">>;

export type SdlErrorCode =
  | "init"
  | "invalid_arg"
  | "window"
  | "renderer"
  | "texture"
  | "clipboard"
  | "sdl";

export interface SdlError {
  readonly code: SdlErrorCode;
}

export interface SdlSize {
  readonly width: I32;
  readonly height: I32;
}

export interface SdlWindowOptions {
  readonly width: I32;
  readonly height: I32;
  readonly resizable: boolean;
  readonly highPixelDensity: boolean;
  readonly transparent: boolean;
  readonly borderless: boolean;
  readonly hidden: boolean;
}

export type SdlBlendMode = "none" | "blend" | "add" | "mod" | "mul";
export type SdlScaleMode = "nearest" | "linear";
export type SdlTextureAccess = "static" | "streaming" | "target";
export type SdlSystemCursor =
  | "default"
  | "text"
  | "wait"
  | "crosshair"
  | "pointer"
  | "ew_resize"
  | "ns_resize"
  | "nesw_resize"
  | "nwse_resize"
  | "move"
  | "not_allowed";

export type SdlEvent =
  | { readonly kind: "none" }
  | { readonly kind: "quit" }
  | { readonly kind: "close" }
  | { readonly kind: "wake"; readonly code: I32; readonly data1: i64; readonly data2: i64 }
  | {
      readonly kind: "keyDown";
      readonly scancode: U32;
      readonly keycode: U32;
      readonly unshifted: U32;
      readonly mod: U32;
      readonly repeat: boolean;
    }
  | {
      readonly kind: "keyUp";
      readonly scancode: U32;
      readonly keycode: U32;
      readonly unshifted: U32;
      readonly mod: U32;
      readonly repeat: boolean;
    }
  | { readonly kind: "textInput"; readonly textLen: U32 }
  | { readonly kind: "textEditing"; readonly start: I32; readonly length: I32; readonly textLen: U32 }
  | {
      readonly kind: "mouseDown";
      readonly button: U8;
      readonly clicks: U8;
      readonly x: F32;
      readonly y: F32;
      readonly mod: U32;
    }
  | {
      readonly kind: "mouseUp";
      readonly button: U8;
      readonly clicks: U8;
      readonly x: F32;
      readonly y: F32;
      readonly mod: U32;
    }
  | {
      readonly kind: "mouseMove";
      readonly x: F32;
      readonly y: F32;
      readonly dx: F32;
      readonly dy: F32;
      readonly buttons: U32;
      readonly mod: U32;
    }
  | {
      readonly kind: "mouseWheel";
      readonly dx: F32;
      readonly dy: F32;
      readonly mouseX: F32;
      readonly mouseY: F32;
      readonly flipped: boolean;
      readonly mod: U32;
    }
  | { readonly kind: "mouseEnter" }
  | { readonly kind: "mouseLeave" }
  | { readonly kind: "resize"; readonly width: I32; readonly height: I32 }
  | { readonly kind: "pixelSizeChanged"; readonly width: I32; readonly height: I32 }
  | { readonly kind: "displayScaleChanged"; readonly scale: F32 }
  | { readonly kind: "focusGained" }
  | { readonly kind: "focusLost" }
  | { readonly kind: "exposed" }
  | { readonly kind: "renderTargetsReset" }
  | { readonly kind: "renderDeviceReset" };

export const SDL_MOD_SHIFT: U32 = u32(1);
export const SDL_MOD_CTRL: U32 = u32(2);
export const SDL_MOD_ALT: U32 = u32(4);
export const SDL_MOD_GUI: U32 = u32(8);
export const SDL_MOD_CAPS: U32 = u32(16);
export const SDL_MOD_NUM: U32 = u32(32);
export const SDL_MOD_LALT: U32 = u32(64);
export const SDL_MOD_RALT: U32 = u32(128);
export const SDL_MOD_MODE: U32 = u32(256);

/** Returns default resizable, high-DPI window options with the given logical size. */
export function defaultWindowOptions(width: I32, height: I32): SdlWindowOptions {
  "use rt";
  return {
    width,
    height,
    resizable: true,
    highPixelDensity: true,
    transparent: false,
    borderless: false,
    hidden: false,
  };
}

/** Returns true if the Shift modifier bit is set in `mod`. */
export function hasModShift(mod: U32): boolean {
  "use rt";
  return (mod & SDL_MOD_SHIFT) !== u32(0);
}

/** Returns true if the Ctrl modifier bit is set in `mod`. */
export function hasModCtrl(mod: U32): boolean {
  "use rt";
  return (mod & SDL_MOD_CTRL) !== u32(0);
}

/** Returns true if the Alt modifier bit is set in `mod`. */
export function hasModAlt(mod: U32): boolean {
  "use rt";
  return (mod & SDL_MOD_ALT) !== u32(0);
}

/** Returns true if the GUI/Super/Cmd modifier bit is set in `mod`. */
export function hasModGui(mod: U32): boolean {
  "use rt";
  return (mod & SDL_MOD_GUI) !== u32(0);
}

/** Returns true if the CapsLock modifier bit is set in `mod`. */
export function hasModCaps(mod: U32): boolean {
  "use rt";
  return (mod & SDL_MOD_CAPS) !== u32(0);
}

/** Returns true if the NumLock modifier bit is set in `mod`. */
export function hasModNum(mod: U32): boolean {
  "use rt";
  return (mod & SDL_MOD_NUM) !== u32(0);
}

/** Returns true if the left Alt modifier bit is set in `mod`. */
export function hasModLAlt(mod: U32): boolean {
  "use rt";
  return (mod & SDL_MOD_LALT) !== u32(0);
}

/** Returns true if the right Alt modifier bit is set in `mod`. */
export function hasModRAlt(mod: U32): boolean {
  "use rt";
  return (mod & SDL_MOD_RALT) !== u32(0);
}

/** Returns true if the AltGr/Mode modifier bit is set in `mod`. */
export function hasModMode(mod: U32): boolean {
  "use rt";
  return (mod & SDL_MOD_MODE) !== u32(0);
}

function mapSdlError(code: I32): SdlError {
  "use owned";
  "use unsafe";
  if (code === TS_SDL_ERR_INIT) return { code: "init" };
  if (code === TS_SDL_ERR_INVALID_ARG) return { code: "invalid_arg" };
  if (code === TS_SDL_ERR_WINDOW) return { code: "window" };
  if (code === TS_SDL_ERR_RENDERER) return { code: "renderer" };
  if (code === TS_SDL_ERR_TEXTURE) return { code: "texture" };
  if (code === TS_SDL_ERR_CLIPBOARD) return { code: "clipboard" };
  return { code: "sdl" };
}

function codeToVoid(code: I32): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  if (code === TS_SDL_OK) {
    return Result.ok<void>(undefined);
  }
  return Result.err<SdlError>(mapSdlError(code));
}

function mapBlendMode(mode: SdlBlendMode): I32 {
  "use owned";
  "use unsafe";
  if (mode === "none") return TS_SDL_BLEND_NONE;
  if (mode === "blend") return TS_SDL_BLEND_BLEND;
  if (mode === "add") return TS_SDL_BLEND_ADD;
  if (mode === "mod") return TS_SDL_BLEND_MOD;
  return TS_SDL_BLEND_MUL;
}

function mapTextureAccess(access: SdlTextureAccess): I32 {
  "use owned";
  "use unsafe";
  if (access === "static") return TS_SDL_TEX_STATIC;
  if (access === "streaming") return TS_SDL_TEX_STREAMING;
  return TS_SDL_TEX_TARGET;
}

function mapSystemCursor(cursor: SdlSystemCursor): I32 {
  "use owned";
  "use unsafe";
  if (cursor === "default") return TS_SDL_CURSOR_DEFAULT;
  if (cursor === "text") return TS_SDL_CURSOR_TEXT;
  if (cursor === "wait") return TS_SDL_CURSOR_WAIT;
  if (cursor === "crosshair") return TS_SDL_CURSOR_CROSSHAIR;
  if (cursor === "pointer") return TS_SDL_CURSOR_POINTER;
  if (cursor === "ew_resize") return TS_SDL_CURSOR_EW_RESIZE;
  if (cursor === "ns_resize") return TS_SDL_CURSOR_NS_RESIZE;
  if (cursor === "nesw_resize") return TS_SDL_CURSOR_NESW_RESIZE;
  if (cursor === "nwse_resize") return TS_SDL_CURSOR_NWSE_RESIZE;
  if (cursor === "move") return TS_SDL_CURSOR_MOVE;
  return TS_SDL_CURSOR_NOT_ALLOWED;
}

function decodeEvent(ev: TS_SdlEventFlat): SdlEvent {
  "use owned";
  "use unsafe";
  if (ev.kind === TS_SDL_EV_QUIT) {
    return { kind: "quit" };
  }
  if (ev.kind === TS_SDL_EV_CLOSE) {
    return { kind: "close" };
  }
  if (ev.kind === TS_SDL_EV_WAKE) {
    return { kind: "wake", code: ev.a, data1: ev.data1, data2: ev.data2 };
  }
  if (ev.kind === TS_SDL_EV_KEY_DOWN) {
    return {
      kind: "keyDown",
      scancode: ev.scancode,
      keycode: ev.keycode,
      unshifted: ev.unshifted,
      mod: ev.mod,
      repeat: ev.repeat_flag !== u8(0),
    };
  }
  if (ev.kind === TS_SDL_EV_KEY_UP) {
    return {
      kind: "keyUp",
      scancode: ev.scancode,
      keycode: ev.keycode,
      unshifted: ev.unshifted,
      mod: ev.mod,
      repeat: ev.repeat_flag !== u8(0),
    };
  }
  if (ev.kind === TS_SDL_EV_TEXT_INPUT) {
    return { kind: "textInput", textLen: ev.text_len };
  }
  if (ev.kind === TS_SDL_EV_TEXT_EDITING) {
    return { kind: "textEditing", start: ev.a, length: ev.b, textLen: ev.text_len };
  }
  if (ev.kind === TS_SDL_EV_MOUSE_DOWN) {
    return {
      kind: "mouseDown",
      button: ev.button,
      clicks: ev.clicks,
      x: ev.fx,
      y: ev.fy,
      mod: ev.mod,
    };
  }
  if (ev.kind === TS_SDL_EV_MOUSE_UP) {
    return {
      kind: "mouseUp",
      button: ev.button,
      clicks: ev.clicks,
      x: ev.fx,
      y: ev.fy,
      mod: ev.mod,
    };
  }
  if (ev.kind === TS_SDL_EV_MOUSE_MOVE) {
    return {
      kind: "mouseMove",
      x: ev.fx,
      y: ev.fy,
      dx: ev.fx2,
      dy: ev.fy2,
      buttons: ev.buttons,
      mod: ev.mod,
    };
  }
  if (ev.kind === TS_SDL_EV_MOUSE_WHEEL) {
    return {
      kind: "mouseWheel",
      dx: ev.fx,
      dy: ev.fy,
      mouseX: ev.fx2,
      mouseY: ev.fy2,
      flipped: ev.flipped_flag !== u8(0),
      mod: ev.mod,
    };
  }
  if (ev.kind === TS_SDL_EV_MOUSE_ENTER) {
    return { kind: "mouseEnter" };
  }
  if (ev.kind === TS_SDL_EV_MOUSE_LEAVE) {
    return { kind: "mouseLeave" };
  }
  if (ev.kind === TS_SDL_EV_RESIZE) {
    return { kind: "resize", width: ev.a, height: ev.b };
  }
  if (ev.kind === TS_SDL_EV_PIXEL_SIZE_CHANGED) {
    return { kind: "pixelSizeChanged", width: ev.a, height: ev.b };
  }
  if (ev.kind === TS_SDL_EV_DISPLAY_SCALE_CHANGED) {
    return { kind: "displayScaleChanged", scale: ev.fx };
  }
  if (ev.kind === TS_SDL_EV_FOCUS_GAINED) {
    return { kind: "focusGained" };
  }
  if (ev.kind === TS_SDL_EV_FOCUS_LOST) {
    return { kind: "focusLost" };
  }
  if (ev.kind === TS_SDL_EV_EXPOSED) {
    return { kind: "exposed" };
  }
  if (ev.kind === TS_SDL_EV_RENDER_TARGETS_RESET) {
    return { kind: "renderTargetsReset" };
  }
  if (ev.kind === TS_SDL_EV_RENDER_DEVICE_RESET) {
    return { kind: "renderDeviceReset" };
  }
  return { kind: "none" };
}

/** Opens an SDL3 window and 2D renderer as a move-only `SdlWindow` handle. */
export function openWindow(
  ffi: Ffi,
  title: Ref<Slice<U8>>,
  opts: SdlWindowOptions,
): Result<SdlWindow, SdlError> {
  "use owned";
  "use unsafe";
  let flagsMask: U32 = u32(0);
  if (opts.resizable) flagsMask = flagsMask | TS_SDL_WIN_RESIZABLE;
  if (opts.highPixelDensity) flagsMask = flagsMask | TS_SDL_WIN_HIGH_DPI;
  if (opts.transparent) flagsMask = flagsMask | TS_SDL_WIN_TRANSPARENT;
  if (opts.borderless) flagsMask = flagsMask | TS_SDL_WIN_BORDERLESS;
  if (opts.hidden) flagsMask = flagsMask | TS_SDL_WIN_HIDDEN;
  const res =
    title.length === usize(0)
      ? ts_sdl_open_window(ffi, Ptr.null<U8>(), u32(0), opts.width, opts.height, flagsMask)
      : ts_sdl_open_window(
          ffi,
          Ptr.ofConstSlice(title),
          u32(title.length),
          opts.width,
          opts.height,
          flagsMask,
        );
  if (res.code !== TS_SDL_OK || res.win.isNull()) {
    return Result.err<SdlError>(mapSdlError(res.code));
  }
  return Result.ok<SdlWindow>(CHandle.create(res.win));
}

/** Closes an `SdlWindow` by move (compatible with `Resource.ownWith(win, ffi, closeWindow)`). */
export function closeWindow(ffi: Ffi, win: SdlWindow): void {
  "use owned";
  "use unsafe";
  ts_sdl_close_window(ffi, win.get());
}

/** Polls one pending event without blocking; returns `{ kind: "none" }` when idle. */
export function pollEvent(ffi: Ffi, win: Mut<SdlWindow>): SdlEvent {
  "use owned";
  "use unsafe";
  return decodeEvent(ts_sdl_poll_event(ffi, win.get()));
}

/** Waits up to `timeoutMs` ms (`< 0` waits indefinitely, `0` polls) for the next event or wake. */
export function waitEventTimeout(ffi: Ffi, win: Mut<SdlWindow>, timeoutMs: I32): SdlEvent {
  "use owned";
  "use unsafe";
  return decodeEvent(ts_sdl_wait_event_timeout(ffi, win.get(), timeoutMs));
}

/** Copies the UTF-8 payload of the most recent `"textInput"` / `"textEditing"` event into `dst`. */
export function copyEventText(ffi: Ffi, win: Ref<SdlWindow>, dst: Mut<Slice<U8>>): USize {
  "use owned";
  "use unsafe";
  if (dst.length === usize(0)) {
    return usize(0);
  }
  return usize(ts_sdl_copy_event_text(ffi, win.get(), Ptr.ofSlice(dst), u32(dst.length)));
}

/** Allocates an owned `Vec<u8>` containing the UTF-8 payload of the most recent text/IME event. */
export function readEventText(
  alloc: Alloc,
  ffi: Ffi,
  win: Ref<SdlWindow>,
  textLen: U32,
): Vec<U8> {
  "use owned";
  "use unsafe";
  if (textLen === u32(0)) {
    return Vec.create<U8>(alloc, usize(0));
  }
  const out = Vec.filled<U8>(alloc, usize(textLen), u8(0));
  const copied = ts_sdl_copy_event_text(ffi, win.get(), Ptr.ofSlice(out), textLen);
  while (out.length > usize(copied)) {
    out.pop();
  }
  return out;
}

/** Returns the SDL custom event type id registered for `pushWakeEvent` / C `ts_sdl_push_wake`. */
export function wakeEventType(ffi: Ffi): U32 {
  "use owned";
  "use unsafe";
  return ts_sdl_wake_event_type(ffi);
}

/** Pushes a thread-safe wake event onto the SDL queue to unblock `waitEventTimeout`. */
export function pushWakeEvent(
  ffi: Ffi,
  code: I32,
  data1: i64,
  data2: i64,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_push_wake(ffi, code, data1, data2));
}

/** Enables IME/text input for `win`. */
export function startTextInput(ffi: Ffi, win: Mut<SdlWindow>): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_start_text_input(ffi, win.get()));
}

/** Disables IME/text input for `win`. */
export function stopTextInput(ffi: Ffi, win: Mut<SdlWindow>): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_stop_text_input(ffi, win.get()));
}

/** Returns true if SDL text input / IME is currently active for `win`. */
export function isTextInputActive(ffi: Ffi, win: Ref<SdlWindow>): boolean {
  "use owned";
  "use unsafe";
  return ts_sdl_is_text_input_active(ffi, win.get());
}

/** Updates the IME candidate window cursor rectangle (`x, y, w, h, cursor` in logical window coords). */
export function setTextInputArea(
  ffi: Ffi,
  win: Mut<SdlWindow>,
  x: I32,
  y: I32,
  w: I32,
  h: I32,
  cursor: I32,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_set_text_input_area(ffi, win.get(), x, y, w, h, cursor));
}

/** Cancels active IME composition and flushes queued text/editing events. */
export function clearComposition(ffi: Ffi, win: Mut<SdlWindow>): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_clear_composition(ffi, win.get()));
}

/** Returns the window size in logical coordinates. */
export function getWindowSize(ffi: Ffi, win: Ref<SdlWindow>): SdlSize {
  "use owned";
  "use unsafe";
  const sz = ts_sdl_get_window_size(ffi, win.get());
  return { width: sz.width, height: sz.height };
}

/** Returns the window size in physical pixels. */
export function getWindowPixelSize(ffi: Ffi, win: Ref<SdlWindow>): SdlSize {
  "use owned";
  "use unsafe";
  const sz = ts_sdl_get_window_pixel_size(ffi, win.get());
  return { width: sz.width, height: sz.height };
}

/** Returns the HiDPI content scale factor for `win`. */
export function getDisplayScale(ffi: Ffi, win: Ref<SdlWindow>): F32 {
  "use owned";
  "use unsafe";
  return ts_sdl_get_display_scale(ffi, win.get());
}

/** Sets the window title from UTF-8 bytes. */
export function setWindowTitle(
  ffi: Ffi,
  win: Mut<SdlWindow>,
  title: Ref<Slice<U8>>,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  if (title.length === usize(0)) {
    return codeToVoid(ts_sdl_set_window_title(ffi, win.get(), Ptr.null<U8>(), u32(0)));
  }
  return codeToVoid(ts_sdl_set_window_title(ffi, win.get(), Ptr.ofConstSlice(title), u32(title.length)));
}

/** Resizes the window in logical coordinates. */
export function setWindowSize(
  ffi: Ffi,
  win: Mut<SdlWindow>,
  width: I32,
  height: I32,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_set_window_size(ffi, win.get(), width, height));
}

/** Sets the minimum allowed window size in logical coordinates. */
export function setWindowMinimumSize(
  ffi: Ffi,
  win: Mut<SdlWindow>,
  minWidth: I32,
  minHeight: I32,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_set_window_minimum_size(ffi, win.get(), minWidth, minHeight));
}

/** Sets the active mouse cursor shape using a cached SDL3 system cursor. */
export function setSystemCursor(
  ffi: Ffi,
  win: Mut<SdlWindow>,
  cursor: SdlSystemCursor,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_set_system_cursor(ffi, win.get(), mapSystemCursor(cursor)));
}

/** Enables or disables capturing mouse events outside the window during drags. */
export function captureMouse(ffi: Ffi, enabled: boolean): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_capture_mouse(ffi, enabled));
}

/** Reads the system clipboard UTF-8 text into an owned `Vec<u8>`. */
export function getClipboardText(alloc: Alloc, ffi: Ffi): Result<Vec<U8>, SdlError> {
  "use owned";
  "use unsafe";
  const lenRes = ts_sdl_clipboard_len(ffi);
  if (lenRes.code !== TS_SDL_OK) {
    return Result.err<SdlError>(mapSdlError(lenRes.code));
  }
  if (lenRes.len === u32(0)) {
    return Result.ok<Vec<U8>>(Vec.create<U8>(alloc, usize(0)));
  }
  const out = Vec.filled<U8>(alloc, usize(lenRes.len), u8(0));
  const copyRes = ts_sdl_clipboard_copy(ffi, Ptr.ofSlice(out), lenRes.len);
  if (copyRes.code !== TS_SDL_OK) {
    return Result.err<SdlError>(mapSdlError(copyRes.code));
  }
  while (out.length > usize(copyRes.len)) {
    out.pop();
  }
  return Result.ok<Vec<U8>>(out);
}

/** Writes UTF-8 bytes to the system clipboard. */
export function setClipboardText(ffi: Ffi, text: Ref<Slice<U8>>): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  if (text.length === usize(0)) {
    return codeToVoid(ts_sdl_set_clipboard_text(ffi, Ptr.null<U8>(), u32(0)));
  }
  return codeToVoid(ts_sdl_set_clipboard_text(ffi, Ptr.ofConstSlice(text), u32(text.length)));
}

/** Sets the renderer draw blend mode. */
export function setDrawBlendMode(
  ffi: Ffi,
  win: Mut<SdlWindow>,
  mode: SdlBlendMode,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_set_draw_blend_mode(ffi, win.get(), mapBlendMode(mode)));
}

/** Clears the current render target with `(r, g, b, a)`. */
export function clear(
  ffi: Ffi,
  win: Mut<SdlWindow>,
  r: U8,
  g: U8,
  b: U8,
  a: U8,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_clear(ffi, win.get(), r, g, b, a));
}

/** Fills a rectangle on the current render target. */
export function fillRect(
  ffi: Ffi,
  win: Mut<SdlWindow>,
  x: F32,
  y: F32,
  w: F32,
  h: F32,
  r: U8,
  g: U8,
  b: U8,
  a: U8,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_fill_rect(ffi, win.get(), x, y, w, h, r, g, b, a));
}

/** Fills an anti-aliased rounded rectangle on the current render target. */
export function fillRoundedRect(
  ffi: Ffi,
  win: Mut<SdlWindow>,
  x: F32,
  y: F32,
  w: F32,
  h: F32,
  radius: F32,
  r: U8,
  g: U8,
  b: U8,
  a: U8,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_fill_rounded_rect(ffi, win.get(), x, y, w, h, radius, r, g, b, a));
}

/** Draws an anti-aliased rounded panel with a 1px outer border and inset background. */
export function drawRoundedPanel(
  ffi: Ffi,
  win: Mut<SdlWindow>,
  x: F32,
  y: F32,
  w: F32,
  h: F32,
  radius: F32,
  bgR: U8,
  bgG: U8,
  bgB: U8,
  bgA: U8,
  borderR: U8,
  borderG: U8,
  borderB: U8,
  borderA: U8,
): Result<void, SdlError> {
  "use owned";
  if (w <= f32(0) || h <= f32(0)) return Result.ok<void>(undefined);
  const outer = fillRoundedRect(ffi, win, x, y, w, h, radius, borderR, borderG, borderB, borderA);
  if (outer.kind === "err") return outer;
  if (w > f32(2) && h > f32(2)) {
    const inRad: F32 = radius > f32(1) ? radius - f32(1) : f32(0);
    return fillRoundedRect(
      ffi,
      win,
      x + f32(1),
      y + f32(1),
      w - f32(2),
      h - f32(2),
      inRad,
      bgR,
      bgG,
      bgB,
      bgA,
    );
  }
  return outer;
}

/** Strokes a rectangle outline on the current render target. */
export function strokeRect(
  ffi: Ffi,
  win: Mut<SdlWindow>,
  x: F32,
  y: F32,
  w: F32,
  h: F32,
  r: U8,
  g: U8,
  b: U8,
  a: U8,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_stroke_rect(ffi, win.get(), x, y, w, h, r, g, b, a));
}

/** Draws a line segment on the current render target. */
export function drawLine(
  ffi: Ffi,
  win: Mut<SdlWindow>,
  x1: F32,
  y1: F32,
  x2: F32,
  y2: F32,
  r: U8,
  g: U8,
  b: U8,
  a: U8,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_draw_line(ffi, win.get(), x1, y1, x2, y2, r, g, b, a));
}

/** Sets a scissor clip rectangle on the renderer. */
export function setClipRect(
  ffi: Ffi,
  win: Mut<SdlWindow>,
  x: I32,
  y: I32,
  w: I32,
  h: I32,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_set_clip_rect(ffi, win.get(), x, y, w, h));
}

/** Clears the active renderer scissor clip rectangle. */
export function clearClipRect(ffi: Ffi, win: Mut<SdlWindow>): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_clear_clip_rect(ffi, win.get()));
}

/** Presents the rendered frame to the window. */
export function present(ffi: Ffi, win: Mut<SdlWindow>): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_present(ffi, win.get()));
}

/** Creates an RGBA32 GPU texture (`"static"`, `"streaming"`, or `"target"`) as a move-only `SdlTexture`. */
export function createTexture(
  ffi: Ffi,
  win: Mut<SdlWindow>,
  width: I32,
  height: I32,
  access: SdlTextureAccess,
): Result<SdlTexture, SdlError> {
  "use owned";
  "use unsafe";
  const res = ts_sdl_create_texture(ffi, win.get(), width, height, mapTextureAccess(access));
  if (res.code !== TS_SDL_OK || res.tex.isNull()) {
    return Result.err<SdlError>(mapSdlError(res.code));
  }
  return Result.ok<SdlTexture>(CHandle.create(res.tex));
}

/** Destroys an `SdlTexture` by move (compatible with `Resource.ownWith(tex, ffi, destroyTexture)`). */
export function destroyTexture(ffi: Ffi, tex: SdlTexture): void {
  "use owned";
  "use unsafe";
  ts_sdl_destroy_texture(ffi, tex.get());
}

/** Sets the texture blend mode for `renderTexture`. */
export function setTextureBlendMode(
  ffi: Ffi,
  tex: Mut<SdlTexture>,
  mode: SdlBlendMode,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_set_texture_blend_mode(ffi, tex.get(), mapBlendMode(mode)));
}

/** Sets the texture scaling filter (`"nearest"` or `"linear"`). */
export function setTextureScaleMode(
  ffi: Ffi,
  tex: Mut<SdlTexture>,
  mode: SdlScaleMode,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  const m = mode === "nearest" ? TS_SDL_SCALE_NEAREST : TS_SDL_SCALE_LINEAR;
  return codeToVoid(ts_sdl_set_texture_scale_mode(ffi, tex.get(), m));
}

/** Uploads RGBA32 pixel bytes into a sub-rectangle `(x, y, w, h)` of `tex`. */
export function updateTextureRect(
  ffi: Ffi,
  tex: Mut<SdlTexture>,
  x: I32,
  y: I32,
  w: I32,
  h: I32,
  pixels: Ref<Slice<U8>>,
  pitch: I32,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  if (pixels.length === usize(0)) {
    return Result.err<SdlError>({ code: "invalid_arg" });
  }
  return codeToVoid(
    ts_sdl_update_texture(
      ffi,
      tex.get(),
      x,
      y,
      w,
      h,
      Ptr.ofConstSlice(pixels),
      u32(pixels.length),
      pitch,
    ),
  );
}

/** Uploads full RGBA32 pixel bytes `(0, 0, width, height)` into `tex`. */
export function updateTexture(
  ffi: Ffi,
  tex: Mut<SdlTexture>,
  width: I32,
  height: I32,
  pixels: Ref<Slice<U8>>,
  pitch: I32,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  if (pixels.length === usize(0)) {
    return Result.err<SdlError>({ code: "invalid_arg" });
  }
  return codeToVoid(
    ts_sdl_update_texture(
      ffi,
      tex.get(),
      i32(0),
      i32(0),
      width,
      height,
      Ptr.ofConstSlice(pixels),
      u32(pixels.length),
      pitch,
    ),
  );
}

/** Redirects rendering calls to a `"target"` texture (call `resetRenderTarget` afterwards). */
export function setRenderTarget(
  ffi: Ffi,
  win: Mut<SdlWindow>,
  tex: Mut<SdlTexture>,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_set_render_target(ffi, win.get(), tex.get()));
}

/** Restores rendering back to the default window backbuffer. */
export function resetRenderTarget(ffi: Ffi, win: Mut<SdlWindow>): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(ts_sdl_reset_render_target(ffi, win.get()));
}

/** Draws a source sub-rectangle `(sx, sy, sw, sh)` of `tex` into destination `(dx, dy, dw, dh)`. */
export function renderTexture(
  ffi: Ffi,
  win: Mut<SdlWindow>,
  tex: Ref<SdlTexture>,
  sx: F32,
  sy: F32,
  sw: F32,
  sh: F32,
  dx: F32,
  dy: F32,
  dw: F32,
  dh: F32,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  return codeToVoid(
    ts_sdl_render_texture(ffi, win.get(), tex.get(), sx, sy, sw, sh, dx, dy, dw, dh, true),
  );
}

/** Draws the entire `tex` into destination `(dx, dy, dw, dh)`. */
export function renderTextureFull(
  ffi: Ffi,
  win: Mut<SdlWindow>,
  tex: Ref<SdlTexture>,
  dx: F32,
  dy: F32,
  dw: F32,
  dh: F32,
): Result<void, SdlError> {
  "use owned";
  "use unsafe";
  const z = f32(0);
  return codeToVoid(
    ts_sdl_render_texture(ffi, win.get(), tex.get(), z, z, z, z, dx, dy, dw, dh, false),
  );
}

/** Returns the opaque native `SDL_Window *` address as `u64` for C renderer interop. */
export function rawWindowPtr(ffi: Ffi, win: Ref<SdlWindow>): u64 {
  "use owned";
  "use unsafe";
  return ts_sdl_raw_window_ptr(ffi, win.get());
}

/** Returns the opaque native `SDL_Renderer *` address as `u64` for C renderer interop. */
export function rawRendererPtr(ffi: Ffi, win: Ref<SdlWindow>): u64 {
  "use owned";
  "use unsafe";
  return ts_sdl_raw_renderer_ptr(ffi, win.get());
}

/** Returns the opaque native `SDL_Texture *` address as `u64` for C renderer interop. */
export function rawTexturePtr(ffi: Ffi, tex: Ref<SdlTexture>): u64 {
  "use owned";
  "use unsafe";
  return ts_sdl_raw_texture_ptr(ffi, tex.get());
}

// Keep `toI64` / `toU64` / `TS_SdlEventFlat` helpers available if extended cleanly later.
export function emptyWakePayload(): i64 {
  "use rt";
  return toI64(0n);
}

export function zeroRawPtr(): u64 {
  "use rt";
  return toU64(0n);
}
