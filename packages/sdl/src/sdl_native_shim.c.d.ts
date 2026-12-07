declare module "c:local:sdl_native_shim.h:sdl_native_shim.c:sdl3" {
  import type {
    ConstPtr,
    CStruct,
    CType,
    Ffi,
    Ptr,
    f32,
    i32,
    i64,
    u32,
    u64,
    u8,
  } from "@kw4r3n/triad-core";

  export const TS_SDL_OK: i32;
  export const TS_SDL_ERR_INIT: i32;
  export const TS_SDL_ERR_INVALID_ARG: i32;
  export const TS_SDL_ERR_WINDOW: i32;
  export const TS_SDL_ERR_RENDERER: i32;
  export const TS_SDL_ERR_TEXTURE: i32;
  export const TS_SDL_ERR_CLIPBOARD: i32;
  export const TS_SDL_ERR_SDL: i32;

  export const TS_SDL_WIN_RESIZABLE: u32;
  export const TS_SDL_WIN_HIGH_DPI: u32;
  export const TS_SDL_WIN_TRANSPARENT: u32;
  export const TS_SDL_WIN_BORDERLESS: u32;
  export const TS_SDL_WIN_HIDDEN: u32;

  export const TS_SDL_EV_NONE: i32;
  export const TS_SDL_EV_QUIT: i32;
  export const TS_SDL_EV_CLOSE: i32;
  export const TS_SDL_EV_WAKE: i32;
  export const TS_SDL_EV_KEY_DOWN: i32;
  export const TS_SDL_EV_KEY_UP: i32;
  export const TS_SDL_EV_TEXT_INPUT: i32;
  export const TS_SDL_EV_TEXT_EDITING: i32;
  export const TS_SDL_EV_MOUSE_DOWN: i32;
  export const TS_SDL_EV_MOUSE_UP: i32;
  export const TS_SDL_EV_MOUSE_MOVE: i32;
  export const TS_SDL_EV_MOUSE_WHEEL: i32;
  export const TS_SDL_EV_MOUSE_ENTER: i32;
  export const TS_SDL_EV_MOUSE_LEAVE: i32;
  export const TS_SDL_EV_RESIZE: i32;
  export const TS_SDL_EV_PIXEL_SIZE_CHANGED: i32;
  export const TS_SDL_EV_DISPLAY_SCALE_CHANGED: i32;
  export const TS_SDL_EV_FOCUS_GAINED: i32;
  export const TS_SDL_EV_FOCUS_LOST: i32;
  export const TS_SDL_EV_EXPOSED: i32;
  export const TS_SDL_EV_RENDER_TARGETS_RESET: i32;
  export const TS_SDL_EV_RENDER_DEVICE_RESET: i32;

  export const TS_SDL_MOD_SHIFT: u32;
  export const TS_SDL_MOD_CTRL: u32;
  export const TS_SDL_MOD_ALT: u32;
  export const TS_SDL_MOD_GUI: u32;
  export const TS_SDL_MOD_CAPS: u32;
  export const TS_SDL_MOD_NUM: u32;
  export const TS_SDL_MOD_LALT: u32;
  export const TS_SDL_MOD_RALT: u32;
  export const TS_SDL_MOD_MODE: u32;

  export const TS_SDL_BLEND_NONE: i32;
  export const TS_SDL_BLEND_BLEND: i32;
  export const TS_SDL_BLEND_ADD: i32;
  export const TS_SDL_BLEND_MOD: i32;
  export const TS_SDL_BLEND_MUL: i32;

  export const TS_SDL_SCALE_NEAREST: i32;
  export const TS_SDL_SCALE_LINEAR: i32;

  export const TS_SDL_TEX_STATIC: i32;
  export const TS_SDL_TEX_STREAMING: i32;
  export const TS_SDL_TEX_TARGET: i32;

  export const TS_SDL_CURSOR_DEFAULT: i32;
  export const TS_SDL_CURSOR_TEXT: i32;
  export const TS_SDL_CURSOR_WAIT: i32;
  export const TS_SDL_CURSOR_CROSSHAIR: i32;
  export const TS_SDL_CURSOR_POINTER: i32;
  export const TS_SDL_CURSOR_EW_RESIZE: i32;
  export const TS_SDL_CURSOR_NS_RESIZE: i32;
  export const TS_SDL_CURSOR_NESW_RESIZE: i32;
  export const TS_SDL_CURSOR_NWSE_RESIZE: i32;
  export const TS_SDL_CURSOR_MOVE: i32;
  export const TS_SDL_CURSOR_NOT_ALLOWED: i32;

  export type TS_SdlSize = CStruct<{
    width: i32;
    height: i32;
  }>;

  export type TS_SdlOpenWindowRes = CStruct<{
    win: Ptr<CType<"TS_SdlWindow">>;
    code: i32;
  }>;

  export type TS_SdlCreateTextureRes = CStruct<{
    tex: Ptr<CType<"TS_SdlTexture">>;
    code: i32;
  }>;

  export type TS_SdlClipRes = CStruct<{
    code: i32;
    len: u32;
  }>;

  export type TS_SdlEventFlat = CStruct<{
    kind: i32;
    scancode: u32;
    keycode: u32;
    unshifted: u32;
    mod: u32;
    buttons: u32;
    a: i32;
    b: i32;
    fx: f32;
    fy: f32;
    fx2: f32;
    fy2: f32;
    data1: i64;
    data2: i64;
    text_len: u32;
    button: u8;
    clicks: u8;
    repeat_flag: u8;
    flipped_flag: u8;
  }>;

  export function ts_sdl_open_window(
    _ffi: Ffi,
    title: ConstPtr<u8>,
    title_len: u32,
    width: i32,
    height: i32,
    flags_mask: u32,
  ): TS_SdlOpenWindowRes;
  export function ts_sdl_close_window(_ffi: Ffi, win: Ptr<CType<"TS_SdlWindow">>): void;

  export function ts_sdl_poll_event(_ffi: Ffi, win: Ptr<CType<"TS_SdlWindow">>): TS_SdlEventFlat;
  export function ts_sdl_wait_event_timeout(
    _ffi: Ffi,
    win: Ptr<CType<"TS_SdlWindow">>,
    timeout_ms: i32,
  ): TS_SdlEventFlat;
  export function ts_sdl_copy_event_text(
    _ffi: Ffi,
    win: ConstPtr<CType<"TS_SdlWindow">>,
    dst: Ptr<u8>,
    dst_cap: u32,
  ): u32;
  export function ts_sdl_wake_event_type(_ffi: Ffi): u32;
  export function ts_sdl_push_wake(_ffi: Ffi, code: i32, data1: i64, data2: i64): i32;

  export function ts_sdl_start_text_input(_ffi: Ffi, win: Ptr<CType<"TS_SdlWindow">>): i32;
  export function ts_sdl_stop_text_input(_ffi: Ffi, win: Ptr<CType<"TS_SdlWindow">>): i32;
  export function ts_sdl_is_text_input_active(
    _ffi: Ffi,
    win: ConstPtr<CType<"TS_SdlWindow">>,
  ): boolean;
  export function ts_sdl_set_text_input_area(
    _ffi: Ffi,
    win: Ptr<CType<"TS_SdlWindow">>,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    cursor: i32,
  ): i32;
  export function ts_sdl_clear_composition(_ffi: Ffi, win: Ptr<CType<"TS_SdlWindow">>): i32;

  export function ts_sdl_get_window_size(
    _ffi: Ffi,
    win: ConstPtr<CType<"TS_SdlWindow">>,
  ): TS_SdlSize;
  export function ts_sdl_get_window_pixel_size(
    _ffi: Ffi,
    win: ConstPtr<CType<"TS_SdlWindow">>,
  ): TS_SdlSize;
  export function ts_sdl_get_display_scale(_ffi: Ffi, win: ConstPtr<CType<"TS_SdlWindow">>): f32;
  export function ts_sdl_set_window_title(
    _ffi: Ffi,
    win: Ptr<CType<"TS_SdlWindow">>,
    title: ConstPtr<u8>,
    title_len: u32,
  ): i32;
  export function ts_sdl_set_window_size(
    _ffi: Ffi,
    win: Ptr<CType<"TS_SdlWindow">>,
    width: i32,
    height: i32,
  ): i32;
  export function ts_sdl_set_window_minimum_size(
    _ffi: Ffi,
    win: Ptr<CType<"TS_SdlWindow">>,
    min_w: i32,
    min_h: i32,
  ): i32;
  export function ts_sdl_set_system_cursor(
    _ffi: Ffi,
    win: Ptr<CType<"TS_SdlWindow">>,
    cursor_id: i32,
  ): i32;
  export function ts_sdl_capture_mouse(_ffi: Ffi, enabled: boolean): i32;

  export function ts_sdl_clipboard_len(_ffi: Ffi): TS_SdlClipRes;
  export function ts_sdl_clipboard_copy(_ffi: Ffi, dst: Ptr<u8>, dst_cap: u32): TS_SdlClipRes;
  export function ts_sdl_set_clipboard_text(_ffi: Ffi, text: ConstPtr<u8>, text_len: u32): i32;

  export function ts_sdl_set_draw_blend_mode(
    _ffi: Ffi,
    win: Ptr<CType<"TS_SdlWindow">>,
    mode: i32,
  ): i32;
  export function ts_sdl_clear(
    _ffi: Ffi,
    win: Ptr<CType<"TS_SdlWindow">>,
    r: u8,
    g: u8,
    b: u8,
    a: u8,
  ): i32;
  export function ts_sdl_fill_rect(
    _ffi: Ffi,
    win: Ptr<CType<"TS_SdlWindow">>,
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    r: u8,
    g: u8,
    b: u8,
    a: u8,
  ): i32;
  export function ts_sdl_fill_rounded_rect(
    _ffi: Ffi,
    win: Ptr<CType<"TS_SdlWindow">>,
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    radius: f32,
    r: u8,
    g: u8,
    b: u8,
    a: u8,
  ): i32;
  export function ts_sdl_stroke_rect(
    _ffi: Ffi,
    win: Ptr<CType<"TS_SdlWindow">>,
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    r: u8,
    g: u8,
    b: u8,
    a: u8,
  ): i32;
  export function ts_sdl_draw_line(
    _ffi: Ffi,
    win: Ptr<CType<"TS_SdlWindow">>,
    x1: f32,
    y1: f32,
    x2: f32,
    y2: f32,
    r: u8,
    g: u8,
    b: u8,
    a: u8,
  ): i32;
  export function ts_sdl_set_clip_rect(
    _ffi: Ffi,
    win: Ptr<CType<"TS_SdlWindow">>,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
  ): i32;
  export function ts_sdl_clear_clip_rect(_ffi: Ffi, win: Ptr<CType<"TS_SdlWindow">>): i32;
  export function ts_sdl_present(_ffi: Ffi, win: Ptr<CType<"TS_SdlWindow">>): i32;

  export function ts_sdl_create_texture(
    _ffi: Ffi,
    win: Ptr<CType<"TS_SdlWindow">>,
    width: i32,
    height: i32,
    access: i32,
  ): TS_SdlCreateTextureRes;
  export function ts_sdl_destroy_texture(_ffi: Ffi, tex: Ptr<CType<"TS_SdlTexture">>): void;
  export function ts_sdl_set_texture_blend_mode(
    _ffi: Ffi,
    tex: Ptr<CType<"TS_SdlTexture">>,
    mode: i32,
  ): i32;
  export function ts_sdl_set_texture_scale_mode(
    _ffi: Ffi,
    tex: Ptr<CType<"TS_SdlTexture">>,
    mode: i32,
  ): i32;
  export function ts_sdl_update_texture(
    _ffi: Ffi,
    tex: Ptr<CType<"TS_SdlTexture">>,
    x: i32,
    y: i32,
    w: i32,
    h: i32,
    pixels: ConstPtr<u8>,
    pixels_len: u32,
    pitch: i32,
  ): i32;
  export function ts_sdl_set_render_target(
    _ffi: Ffi,
    win: Ptr<CType<"TS_SdlWindow">>,
    tex: Ptr<CType<"TS_SdlTexture">>,
  ): i32;
  export function ts_sdl_reset_render_target(_ffi: Ffi, win: Ptr<CType<"TS_SdlWindow">>): i32;
  export function ts_sdl_render_texture(
    _ffi: Ffi,
    win: Ptr<CType<"TS_SdlWindow">>,
    tex: ConstPtr<CType<"TS_SdlTexture">>,
    sx: f32,
    sy: f32,
    sw: f32,
    sh: f32,
    dx: f32,
    dy: f32,
    dw: f32,
    dh: f32,
    use_src_rect: boolean,
  ): i32;

  export function ts_sdl_raw_window_ptr(_ffi: Ffi, win: ConstPtr<CType<"TS_SdlWindow">>): u64;
  export function ts_sdl_raw_renderer_ptr(_ffi: Ffi, win: ConstPtr<CType<"TS_SdlWindow">>): u64;
  export function ts_sdl_raw_texture_ptr(_ffi: Ffi, tex: ConstPtr<CType<"TS_SdlTexture">>): u64;
}
