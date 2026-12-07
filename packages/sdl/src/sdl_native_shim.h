#pragma once

#include <stdbool.h>
#include <stdint.h>

#define TS_SDL_OK 0
#define TS_SDL_ERR_INIT 1
#define TS_SDL_ERR_INVALID_ARG 2
#define TS_SDL_ERR_WINDOW 3
#define TS_SDL_ERR_RENDERER 4
#define TS_SDL_ERR_TEXTURE 5
#define TS_SDL_ERR_CLIPBOARD 6
#define TS_SDL_ERR_SDL 7

#define TS_SDL_WIN_RESIZABLE 1u
#define TS_SDL_WIN_HIGH_DPI 2u
#define TS_SDL_WIN_TRANSPARENT 4u
#define TS_SDL_WIN_BORDERLESS 8u
#define TS_SDL_WIN_HIDDEN 16u

#define TS_SDL_EV_NONE 0
#define TS_SDL_EV_QUIT 1
#define TS_SDL_EV_CLOSE 2
#define TS_SDL_EV_WAKE 3
#define TS_SDL_EV_KEY_DOWN 4
#define TS_SDL_EV_KEY_UP 5
#define TS_SDL_EV_TEXT_INPUT 6
#define TS_SDL_EV_TEXT_EDITING 7
#define TS_SDL_EV_MOUSE_DOWN 8
#define TS_SDL_EV_MOUSE_UP 9
#define TS_SDL_EV_MOUSE_MOVE 10
#define TS_SDL_EV_MOUSE_WHEEL 11
#define TS_SDL_EV_MOUSE_ENTER 12
#define TS_SDL_EV_MOUSE_LEAVE 13
#define TS_SDL_EV_RESIZE 14
#define TS_SDL_EV_PIXEL_SIZE_CHANGED 15
#define TS_SDL_EV_DISPLAY_SCALE_CHANGED 16
#define TS_SDL_EV_FOCUS_GAINED 17
#define TS_SDL_EV_FOCUS_LOST 18
#define TS_SDL_EV_EXPOSED 19
#define TS_SDL_EV_RENDER_TARGETS_RESET 20
#define TS_SDL_EV_RENDER_DEVICE_RESET 21

#define TS_SDL_MOD_SHIFT 1u
#define TS_SDL_MOD_CTRL 2u
#define TS_SDL_MOD_ALT 4u
#define TS_SDL_MOD_GUI 8u
#define TS_SDL_MOD_CAPS 16u
#define TS_SDL_MOD_NUM 32u
#define TS_SDL_MOD_LALT 64u
#define TS_SDL_MOD_RALT 128u
#define TS_SDL_MOD_MODE 256u

#define TS_SDL_BLEND_NONE 0
#define TS_SDL_BLEND_BLEND 1
#define TS_SDL_BLEND_ADD 2
#define TS_SDL_BLEND_MOD 3
#define TS_SDL_BLEND_MUL 4

#define TS_SDL_SCALE_NEAREST 0
#define TS_SDL_SCALE_LINEAR 1

#define TS_SDL_TEX_STATIC 0
#define TS_SDL_TEX_STREAMING 1
#define TS_SDL_TEX_TARGET 2

#define TS_SDL_CURSOR_DEFAULT 0
#define TS_SDL_CURSOR_TEXT 1
#define TS_SDL_CURSOR_WAIT 2
#define TS_SDL_CURSOR_CROSSHAIR 3
#define TS_SDL_CURSOR_POINTER 4
#define TS_SDL_CURSOR_EW_RESIZE 5
#define TS_SDL_CURSOR_NS_RESIZE 6
#define TS_SDL_CURSOR_NESW_RESIZE 7
#define TS_SDL_CURSOR_NWSE_RESIZE 8
#define TS_SDL_CURSOR_MOVE 9
#define TS_SDL_CURSOR_NOT_ALLOWED 10
#define TS_SDL_CURSOR_COUNT 11

typedef struct TS_SdlWindow TS_SdlWindow;
typedef struct TS_SdlTexture TS_SdlTexture;

typedef struct TS_SdlSize {
  int32_t width;
  int32_t height;
} TS_SdlSize;

typedef struct TS_SdlOpenWindowRes {
  TS_SdlWindow *win;
  int32_t code;
} TS_SdlOpenWindowRes;

typedef struct TS_SdlCreateTextureRes {
  TS_SdlTexture *tex;
  int32_t code;
} TS_SdlCreateTextureRes;

typedef struct TS_SdlClipRes {
  int32_t code;
  uint32_t len;
} TS_SdlClipRes;

typedef struct TS_SdlEventFlat {
  int32_t kind;
  uint32_t scancode;
  uint32_t keycode;
  uint32_t unshifted;
  uint32_t mod;
  uint32_t buttons;
  int32_t a;
  int32_t b;
  float fx;
  float fy;
  float fx2;
  float fy2;
  int64_t data1;
  int64_t data2;
  uint32_t text_len;
  uint8_t button;
  uint8_t clicks;
  uint8_t repeat_flag;
  uint8_t flipped_flag;
} TS_SdlEventFlat;

TS_SdlOpenWindowRes ts_sdl_open_window(
    const uint8_t *title,
    uint32_t title_len,
    int32_t width,
    int32_t height,
    uint32_t flags_mask);
void ts_sdl_close_window(TS_SdlWindow *win);

TS_SdlEventFlat ts_sdl_poll_event(TS_SdlWindow *win);
TS_SdlEventFlat ts_sdl_wait_event_timeout(TS_SdlWindow *win, int32_t timeout_ms);
uint32_t ts_sdl_copy_event_text(const TS_SdlWindow *win, uint8_t *dst, uint32_t dst_cap);
uint32_t ts_sdl_wake_event_type(void);
int32_t ts_sdl_push_wake(int32_t code, int64_t data1, int64_t data2);

int32_t ts_sdl_start_text_input(TS_SdlWindow *win);
int32_t ts_sdl_stop_text_input(TS_SdlWindow *win);
bool ts_sdl_is_text_input_active(const TS_SdlWindow *win);
int32_t ts_sdl_set_text_input_area(
    TS_SdlWindow *win, int32_t x, int32_t y, int32_t w, int32_t h, int32_t cursor);
int32_t ts_sdl_clear_composition(TS_SdlWindow *win);

TS_SdlSize ts_sdl_get_window_size(const TS_SdlWindow *win);
TS_SdlSize ts_sdl_get_window_pixel_size(const TS_SdlWindow *win);
float ts_sdl_get_display_scale(const TS_SdlWindow *win);
int32_t ts_sdl_set_window_title(TS_SdlWindow *win, const uint8_t *title, uint32_t title_len);
int32_t ts_sdl_set_window_size(TS_SdlWindow *win, int32_t width, int32_t height);
int32_t ts_sdl_set_window_minimum_size(TS_SdlWindow *win, int32_t min_w, int32_t min_h);
int32_t ts_sdl_set_system_cursor(TS_SdlWindow *win, int32_t cursor_id);
int32_t ts_sdl_capture_mouse(bool enabled);

TS_SdlClipRes ts_sdl_clipboard_len(void);
TS_SdlClipRes ts_sdl_clipboard_copy(uint8_t *dst, uint32_t dst_cap);
int32_t ts_sdl_set_clipboard_text(const uint8_t *text, uint32_t text_len);

int32_t ts_sdl_set_draw_blend_mode(TS_SdlWindow *win, int32_t mode);
int32_t ts_sdl_clear(TS_SdlWindow *win, uint8_t r, uint8_t g, uint8_t b, uint8_t a);
int32_t ts_sdl_fill_rect(
    TS_SdlWindow *win,
    float x,
    float y,
    float w,
    float h,
    uint8_t r,
    uint8_t g,
    uint8_t b,
    uint8_t a);
int32_t ts_sdl_fill_rounded_rect(
    TS_SdlWindow *win,
    float x,
    float y,
    float w,
    float h,
    float radius,
    uint8_t r,
    uint8_t g,
    uint8_t b,
    uint8_t a);
int32_t ts_sdl_stroke_rect(
    TS_SdlWindow *win,
    float x,
    float y,
    float w,
    float h,
    uint8_t r,
    uint8_t g,
    uint8_t b,
    uint8_t a);
int32_t ts_sdl_draw_line(
    TS_SdlWindow *win,
    float x1,
    float y1,
    float x2,
    float y2,
    uint8_t r,
    uint8_t g,
    uint8_t b,
    uint8_t a);
int32_t ts_sdl_set_clip_rect(
    TS_SdlWindow *win, int32_t x, int32_t y, int32_t w, int32_t h);
int32_t ts_sdl_clear_clip_rect(TS_SdlWindow *win);
int32_t ts_sdl_present(TS_SdlWindow *win);

TS_SdlCreateTextureRes ts_sdl_create_texture(
    TS_SdlWindow *win, int32_t width, int32_t height, int32_t access);
void ts_sdl_destroy_texture(TS_SdlTexture *tex);
int32_t ts_sdl_set_texture_blend_mode(TS_SdlTexture *tex, int32_t mode);
int32_t ts_sdl_set_texture_scale_mode(TS_SdlTexture *tex, int32_t mode);
int32_t ts_sdl_update_texture(
    TS_SdlTexture *tex,
    int32_t x,
    int32_t y,
    int32_t w,
    int32_t h,
    const uint8_t *pixels,
    uint32_t pixels_len,
    int32_t pitch);
int32_t ts_sdl_set_render_target(TS_SdlWindow *win, TS_SdlTexture *tex);
int32_t ts_sdl_reset_render_target(TS_SdlWindow *win);
int32_t ts_sdl_render_texture(
    TS_SdlWindow *win,
    const TS_SdlTexture *tex,
    float sx,
    float sy,
    float sw,
    float sh,
    float dx,
    float dy,
    float dw,
    float dh,
    bool use_src_rect);

uint64_t ts_sdl_raw_window_ptr(const TS_SdlWindow *win);
uint64_t ts_sdl_raw_renderer_ptr(const TS_SdlWindow *win);
uint64_t ts_sdl_raw_texture_ptr(const TS_SdlTexture *tex);
