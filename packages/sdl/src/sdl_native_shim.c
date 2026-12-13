#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif

#include "sdl_native_shim.h"

#include <SDL3/SDL.h>
#include <stdlib.h>
#include <string.h>

#if defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
typedef SRWLOCK TS_SdlMutex;
#define TS_SDL_MUTEX_INIT SRWLOCK_INIT
#define ts_sdl_lock(m) AcquireSRWLockExclusive((m))
#define ts_sdl_unlock(m) ReleaseSRWLockExclusive((m))
#else
#include <pthread.h>
typedef pthread_mutex_t TS_SdlMutex;
#define TS_SDL_MUTEX_INIT PTHREAD_MUTEX_INITIALIZER
#define ts_sdl_lock(m) pthread_mutex_lock((m))
#define ts_sdl_unlock(m) pthread_mutex_unlock((m))
#endif

#define TS_SDL_EVQ_CAP 128u

typedef struct TS_SdlQueuedEv {
  SDL_Event ev;
  char *text;
} TS_SdlQueuedEv;

struct TS_SdlTexture;

struct TS_SdlWindow {
  SDL_Window *window;
  SDL_Renderer *renderer;
  SDL_WindowID window_id;
  uint8_t *last_text;
  uint32_t last_text_len;
  uint32_t last_text_cap;
  SDL_Cursor *cursors[TS_SDL_CURSOR_COUNT];
  int32_t active_cursor;
  struct TS_SdlTexture *textures_head;
  struct TS_SdlWindow *next_win;
  TS_SdlQueuedEv evq[TS_SDL_EVQ_CAP];
  uint32_t ev_head;
  uint32_t ev_len;
};

struct TS_SdlTexture {
  SDL_Texture *texture;
  int32_t width;
  int32_t height;
  TS_SdlWindow *owner;
  struct TS_SdlTexture *prev;
  struct TS_SdlTexture *next;
};

static TS_SdlMutex g_sdl_mu = TS_SDL_MUTEX_INIT;
static uint32_t g_video_refs = 0u;
static SDL_AtomicInt g_wake_event_type = { 0 };
static TS_SdlWindow *g_win_head = NULL;

static const char *ts_getenv_cstr(const char *name, char *buf, size_t cap) {
#if defined(_WIN32)
  DWORD n = GetEnvironmentVariableA(name, buf, (DWORD)cap);
  return (n > 0u && n < (DWORD)cap) ? buf : NULL;
#else
  (void)buf;
  (void)cap;
  const char *val = getenv(name);
  return (val && *val) ? val : NULL;
#endif
}

static void sync_sdl_video_env_locked(void) {
  char buf[512];
  const char *drv = ts_getenv_cstr("SDL_VIDEO_DRIVER", buf, sizeof(buf));
  if (!drv) {
    drv = ts_getenv_cstr("SDL_VIDEODRIVER", buf, sizeof(buf));
  }
  if (drv) {
    SDL_SetHintWithPriority(SDL_HINT_VIDEO_DRIVER, drv, SDL_HINT_OVERRIDE);
  } else {
    SDL_ResetHint(SDL_HINT_VIDEO_DRIVER);
  }
}

static bool acquire_video_subsys(void) {
  ts_sdl_lock(&g_sdl_mu);
  if (g_video_refs == 0u) {
    sync_sdl_video_env_locked();
    SDL_SetHint(SDL_HINT_QUIT_ON_LAST_WINDOW_CLOSE, "0");
    if (!SDL_InitSubSystem(SDL_INIT_VIDEO)) {
      ts_sdl_unlock(&g_sdl_mu);
      return false;
    }
    if (SDL_GetAtomicInt(&g_wake_event_type) == 0) {
      SDL_SetAtomicInt(&g_wake_event_type, (int)SDL_RegisterEvents(1));
    }
  }
  g_video_refs += 1u;
  ts_sdl_unlock(&g_sdl_mu);
  return true;
}

static void release_video_subsys(void) {
  ts_sdl_lock(&g_sdl_mu);
  if (g_video_refs > 0u) {
    g_video_refs -= 1u;
    if (g_video_refs == 0u) {
      SDL_SetAtomicInt(&g_wake_event_type, 0);
      SDL_QuitSubSystem(SDL_INIT_VIDEO);
    }
  }
  ts_sdl_unlock(&g_sdl_mu);
}

static uint32_t get_wake_type_safe(void) {
  return (uint32_t)SDL_GetAtomicInt(&g_wake_event_type);
}

static char *dup_utf8_cstr(const uint8_t *bytes, uint32_t len) {
  size_t alloc_len = (size_t)len + 1u;
  char *out = (char *)malloc(alloc_len);
  if (!out) {
    return NULL;
  }
  if (len > 0u && bytes != NULL) {
    memcpy(out, bytes, (size_t)len);
  }
  out[len] = '\0';
  return out;
}

static uint32_t pack_sdl_mod(SDL_Keymod mod) {
  uint32_t out = 0u;
  if ((mod & SDL_KMOD_SHIFT) != 0u) out |= TS_SDL_MOD_SHIFT;
  if ((mod & SDL_KMOD_CTRL) != 0u) out |= TS_SDL_MOD_CTRL;
  if ((mod & SDL_KMOD_ALT) != 0u) out |= TS_SDL_MOD_ALT;
  if ((mod & SDL_KMOD_GUI) != 0u) out |= TS_SDL_MOD_GUI;
  if ((mod & SDL_KMOD_CAPS) != 0u) out |= TS_SDL_MOD_CAPS;
  if ((mod & SDL_KMOD_NUM) != 0u) out |= TS_SDL_MOD_NUM;
  if ((mod & SDL_KMOD_LALT) != 0u) out |= TS_SDL_MOD_LALT;
  if ((mod & SDL_KMOD_RALT) != 0u) out |= TS_SDL_MOD_RALT;
  if ((mod & SDL_KMOD_MODE) != 0u) out |= TS_SDL_MOD_MODE;
  return out;
}

static bool map_blend_mode(int32_t mode, SDL_BlendMode *out_mode) {
  switch (mode) {
    case TS_SDL_BLEND_NONE:
      *out_mode = SDL_BLENDMODE_NONE;
      return true;
    case TS_SDL_BLEND_BLEND:
      *out_mode = SDL_BLENDMODE_BLEND;
      return true;
    case TS_SDL_BLEND_ADD:
      *out_mode = SDL_BLENDMODE_ADD;
      return true;
    case TS_SDL_BLEND_MOD:
      *out_mode = SDL_BLENDMODE_MOD;
      return true;
    case TS_SDL_BLEND_MUL:
      *out_mode = SDL_BLENDMODE_MUL;
      return true;
    default:
      return false;
  }
}

static bool map_system_cursor(int32_t cursor_id, SDL_SystemCursor *out_cursor) {
  switch (cursor_id) {
    case TS_SDL_CURSOR_DEFAULT:
      *out_cursor = SDL_SYSTEM_CURSOR_DEFAULT;
      return true;
    case TS_SDL_CURSOR_TEXT:
      *out_cursor = SDL_SYSTEM_CURSOR_TEXT;
      return true;
    case TS_SDL_CURSOR_WAIT:
      *out_cursor = SDL_SYSTEM_CURSOR_WAIT;
      return true;
    case TS_SDL_CURSOR_CROSSHAIR:
      *out_cursor = SDL_SYSTEM_CURSOR_CROSSHAIR;
      return true;
    case TS_SDL_CURSOR_POINTER:
      *out_cursor = SDL_SYSTEM_CURSOR_POINTER;
      return true;
    case TS_SDL_CURSOR_EW_RESIZE:
      *out_cursor = SDL_SYSTEM_CURSOR_EW_RESIZE;
      return true;
    case TS_SDL_CURSOR_NS_RESIZE:
      *out_cursor = SDL_SYSTEM_CURSOR_NS_RESIZE;
      return true;
    case TS_SDL_CURSOR_NESW_RESIZE:
      *out_cursor = SDL_SYSTEM_CURSOR_NESW_RESIZE;
      return true;
    case TS_SDL_CURSOR_NWSE_RESIZE:
      *out_cursor = SDL_SYSTEM_CURSOR_NWSE_RESIZE;
      return true;
    case TS_SDL_CURSOR_MOVE:
      *out_cursor = SDL_SYSTEM_CURSOR_MOVE;
      return true;
    case TS_SDL_CURSOR_NOT_ALLOWED:
      *out_cursor = SDL_SYSTEM_CURSOR_NOT_ALLOWED;
      return true;
    default:
      return false;
  }
}

static bool store_event_text(TS_SdlWindow *win, const char *text) {
  if (!win) return false;
  if (!text || text[0] == '\0') {
    win->last_text_len = 0u;
    return true;
  }
  size_t raw_len = strlen(text);
  if (raw_len > 0x7fffffffu) {
    win->last_text_len = 0u;
    return false;
  }
  uint32_t need = (uint32_t)raw_len;
  if (need > win->last_text_cap) {
    uint32_t next_cap = win->last_text_cap == 0u ? 256u : win->last_text_cap;
    while (next_cap < need) {
      if (next_cap > 0x3fffffffu) {
        next_cap = need;
        break;
      }
      next_cap *= 2u;
    }
    uint8_t *next_buf = (uint8_t *)realloc(win->last_text, (size_t)next_cap);
    if (!next_buf) {
      win->last_text_len = 0u;
      return false;
    }
    win->last_text = next_buf;
    win->last_text_cap = next_cap;
  }
  memcpy(win->last_text, text, (size_t)need);
  win->last_text_len = need;
  return true;
}

static bool translate_event(
    TS_SdlWindow *win, const SDL_Event *ev, const char *text_override, TS_SdlEventFlat *out) {
  memset(out, 0, sizeof(*out));
  if (!win || !ev) {
    return false;
  }
  uint32_t wake_type = get_wake_type_safe();
  if (wake_type != 0u && ev->type == wake_type) {
    out->kind = TS_SDL_EV_WAKE;
    out->a = ev->user.code;
    out->data1 = (int64_t)(intptr_t)ev->user.data1;
    out->data2 = (int64_t)(intptr_t)ev->user.data2;
    return true;
  }

  switch (ev->type) {
    case SDL_EVENT_QUIT:
      out->kind = TS_SDL_EV_QUIT;
      return true;
    case SDL_EVENT_WINDOW_CLOSE_REQUESTED:
      if (ev->window.windowID != win->window_id) return false;
      out->kind = TS_SDL_EV_CLOSE;
      return true;
    case SDL_EVENT_KEY_DOWN:
    case SDL_EVENT_KEY_UP:
      if (ev->key.windowID != 0u && ev->key.windowID != win->window_id) return false;
      out->kind = (ev->type == SDL_EVENT_KEY_DOWN) ? TS_SDL_EV_KEY_DOWN : TS_SDL_EV_KEY_UP;
      out->scancode = (uint32_t)ev->key.scancode;
      out->keycode = (uint32_t)ev->key.key;
      out->unshifted = (uint32_t)SDL_GetKeyFromScancode(ev->key.scancode, SDL_KMOD_NONE, false);
      out->mod = pack_sdl_mod(ev->key.mod);
      out->repeat_flag = ev->key.repeat ? 1u : 0u;
      return true;
    case SDL_EVENT_TEXT_INPUT: {
      if (ev->text.windowID != 0u && ev->text.windowID != win->window_id) return false;
      const char *txt = text_override != NULL ? text_override : ev->text.text;
      if (!store_event_text(win, txt)) {
        out->text_len = 0u;
      } else {
        out->text_len = win->last_text_len;
      }
      out->kind = TS_SDL_EV_TEXT_INPUT;
      return true;
    }
    case SDL_EVENT_TEXT_EDITING: {
      if (ev->edit.windowID != 0u && ev->edit.windowID != win->window_id) return false;
      const char *txt = text_override != NULL ? text_override : ev->edit.text;
      if (!store_event_text(win, txt)) {
        out->text_len = 0u;
      } else {
        out->text_len = win->last_text_len;
      }
      out->kind = TS_SDL_EV_TEXT_EDITING;
      out->a = (int32_t)ev->edit.start;
      out->b = (int32_t)ev->edit.length;
      return true;
    }
    case SDL_EVENT_MOUSE_BUTTON_DOWN:
    case SDL_EVENT_MOUSE_BUTTON_UP:
      if (ev->button.windowID != 0u && ev->button.windowID != win->window_id) return false;
      out->kind = (ev->type == SDL_EVENT_MOUSE_BUTTON_DOWN)
                      ? TS_SDL_EV_MOUSE_DOWN
                      : TS_SDL_EV_MOUSE_UP;
      out->button = ev->button.button;
      out->clicks = ev->button.clicks;
      out->fx = ev->button.x;
      out->fy = ev->button.y;
      out->mod = pack_sdl_mod(SDL_GetModState());
      return true;
    case SDL_EVENT_MOUSE_MOTION:
      if (ev->motion.windowID != 0u && ev->motion.windowID != win->window_id) return false;
      out->kind = TS_SDL_EV_MOUSE_MOVE;
      out->fx = ev->motion.x;
      out->fy = ev->motion.y;
      out->fx2 = ev->motion.xrel;
      out->fy2 = ev->motion.yrel;
      out->buttons = (uint32_t)ev->motion.state;
      out->mod = pack_sdl_mod(SDL_GetModState());
      return true;
    case SDL_EVENT_MOUSE_WHEEL:
      if (ev->wheel.windowID != 0u && ev->wheel.windowID != win->window_id) return false;
      out->kind = TS_SDL_EV_MOUSE_WHEEL;
      out->fx = ev->wheel.x;
      out->fy = ev->wheel.y;
      out->fx2 = ev->wheel.mouse_x;
      out->fy2 = ev->wheel.mouse_y;
      out->flipped_flag = (ev->wheel.direction == SDL_MOUSEWHEEL_FLIPPED) ? 1u : 0u;
      out->mod = pack_sdl_mod(SDL_GetModState());
      return true;
    case SDL_EVENT_WINDOW_MOUSE_ENTER:
      if (ev->window.windowID != win->window_id) return false;
      out->kind = TS_SDL_EV_MOUSE_ENTER;
      return true;
    case SDL_EVENT_WINDOW_MOUSE_LEAVE:
      if (ev->window.windowID != win->window_id) return false;
      out->kind = TS_SDL_EV_MOUSE_LEAVE;
      return true;
    case SDL_EVENT_WINDOW_RESIZED:
      if (ev->window.windowID != win->window_id) return false;
      out->kind = TS_SDL_EV_RESIZE;
      out->a = ev->window.data1;
      out->b = ev->window.data2;
      return true;
    case SDL_EVENT_WINDOW_PIXEL_SIZE_CHANGED:
      if (ev->window.windowID != win->window_id) return false;
      out->kind = TS_SDL_EV_PIXEL_SIZE_CHANGED;
      out->a = ev->window.data1;
      out->b = ev->window.data2;
      return true;
    case SDL_EVENT_WINDOW_DISPLAY_SCALE_CHANGED:
      if (ev->window.windowID != win->window_id) return false;
      out->kind = TS_SDL_EV_DISPLAY_SCALE_CHANGED;
      out->fx = SDL_GetWindowDisplayScale(win->window);
      return true;
    case SDL_EVENT_WINDOW_FOCUS_GAINED:
      if (ev->window.windowID != win->window_id) return false;
      out->kind = TS_SDL_EV_FOCUS_GAINED;
      return true;
    case SDL_EVENT_WINDOW_FOCUS_LOST:
      if (ev->window.windowID != win->window_id) return false;
      out->kind = TS_SDL_EV_FOCUS_LOST;
      return true;
    case SDL_EVENT_WINDOW_EXPOSED:
      if (ev->window.windowID != win->window_id) return false;
      out->kind = TS_SDL_EV_EXPOSED;
      return true;
    case SDL_EVENT_RENDER_TARGETS_RESET:
      out->kind = TS_SDL_EV_RENDER_TARGETS_RESET;
      return true;
    case SDL_EVENT_RENDER_DEVICE_RESET:
      out->kind = TS_SDL_EV_RENDER_DEVICE_RESET;
      return true;
    default:
      return false;
  }
}

TS_SdlOpenWindowRes ts_sdl_open_window(
    const uint8_t *title,
    uint32_t title_len,
    int32_t width,
    int32_t height,
    uint32_t flags_mask) {
  TS_SdlOpenWindowRes res;
  res.win = NULL;
  res.code = TS_SDL_OK;

  if (width <= 0 || height <= 0) {
    res.code = TS_SDL_ERR_INVALID_ARG;
    return res;
  }
  char *title_c = dup_utf8_cstr(title, title_len);
  if (!title_c) {
    res.code = TS_SDL_ERR_INVALID_ARG;
    return res;
  }
  if (!acquire_video_subsys()) {
    free(title_c);
    res.code = TS_SDL_ERR_INIT;
    return res;
  }

  SDL_WindowFlags sdl_flags = 0;
  if ((flags_mask & TS_SDL_WIN_RESIZABLE) != 0u) sdl_flags |= SDL_WINDOW_RESIZABLE;
  if ((flags_mask & TS_SDL_WIN_HIGH_DPI) != 0u) sdl_flags |= SDL_WINDOW_HIGH_PIXEL_DENSITY;
  if ((flags_mask & TS_SDL_WIN_TRANSPARENT) != 0u) sdl_flags |= SDL_WINDOW_TRANSPARENT;
  if ((flags_mask & TS_SDL_WIN_BORDERLESS) != 0u) sdl_flags |= SDL_WINDOW_BORDERLESS;
  if ((flags_mask & TS_SDL_WIN_HIDDEN) != 0u) sdl_flags |= SDL_WINDOW_HIDDEN;

  SDL_Window *sdl_win = SDL_CreateWindow(title_c, width, height, sdl_flags);
  free(title_c);
  if (!sdl_win) {
    release_video_subsys();
    res.code = TS_SDL_ERR_WINDOW;
    return res;
  }

  SDL_Renderer *sdl_ren = SDL_CreateRenderer(sdl_win, NULL);
  if (!sdl_ren) {
    SDL_DestroyWindow(sdl_win);
    release_video_subsys();
    res.code = TS_SDL_ERR_RENDERER;
    return res;
  }

  TS_SdlWindow *handle = (TS_SdlWindow *)calloc(1u, sizeof(TS_SdlWindow));
  if (!handle) {
    SDL_DestroyRenderer(sdl_ren);
    SDL_DestroyWindow(sdl_win);
    release_video_subsys();
    res.code = TS_SDL_ERR_WINDOW;
    return res;
  }

  handle->window = sdl_win;
  handle->renderer = sdl_ren;
  handle->window_id = SDL_GetWindowID(sdl_win);
  handle->active_cursor = TS_SDL_CURSOR_DEFAULT;

  ts_sdl_lock(&g_sdl_mu);
  handle->next_win = g_win_head;
  g_win_head = handle;
  ts_sdl_unlock(&g_sdl_mu);

  res.win = handle;
  res.code = TS_SDL_OK;
  return res;
}

static SDL_WindowID event_window_id(const SDL_Event *ev) {
  switch (ev->type) {
    case SDL_EVENT_KEY_DOWN:
    case SDL_EVENT_KEY_UP: return ev->key.windowID;
    case SDL_EVENT_TEXT_INPUT: return ev->text.windowID;
    case SDL_EVENT_TEXT_EDITING: return ev->edit.windowID;
    case SDL_EVENT_MOUSE_BUTTON_DOWN:
    case SDL_EVENT_MOUSE_BUTTON_UP: return ev->button.windowID;
    case SDL_EVENT_MOUSE_MOTION: return ev->motion.windowID;
    case SDL_EVENT_MOUSE_WHEEL: return ev->wheel.windowID;
    case SDL_EVENT_WINDOW_CLOSE_REQUESTED:
    case SDL_EVENT_WINDOW_MOUSE_ENTER:
    case SDL_EVENT_WINDOW_MOUSE_LEAVE:
    case SDL_EVENT_WINDOW_RESIZED:
    case SDL_EVENT_WINDOW_PIXEL_SIZE_CHANGED:
    case SDL_EVENT_WINDOW_DISPLAY_SCALE_CHANGED:
    case SDL_EVENT_WINDOW_FOCUS_GAINED:
    case SDL_EVENT_WINDOW_FOCUS_LOST:
    case SDL_EVENT_WINDOW_EXPOSED:
      return ev->window.windowID;
    default:
      return 0u;
  }
}

static void win_evq_push(TS_SdlWindow *w, const SDL_Event *ev) {
  uint32_t slot;
  if (w->ev_len == TS_SDL_EVQ_CAP) {
    slot = w->ev_head;
    w->ev_head = (w->ev_head + 1u) % TS_SDL_EVQ_CAP;
  } else {
    slot = (w->ev_head + w->ev_len) % TS_SDL_EVQ_CAP;
    w->ev_len++;
  }
  free(w->evq[slot].text);
  w->evq[slot].text = NULL;
  w->evq[slot].ev = *ev;
  if (ev->type == SDL_EVENT_TEXT_INPUT || ev->type == SDL_EVENT_TEXT_EDITING) {
    const char *src = (ev->type == SDL_EVENT_TEXT_INPUT) ? ev->text.text : ev->edit.text;
    if (ev->type == SDL_EVENT_TEXT_INPUT) w->evq[slot].ev.text.text = NULL;
    else w->evq[slot].ev.edit.text = NULL;
    if (src != NULL) {
      size_t n = strlen(src);
      char *cp = (char *)malloc(n + 1u);
      if (cp) {
        memcpy(cp, src, n + 1u);
        w->evq[slot].text = cp;
      }
    }
  }
}

static void route_other_window_event(TS_SdlWindow *cur, const SDL_Event *ev) {
  SDL_WindowID wid = event_window_id(ev);
  if (wid == 0u || wid == cur->window_id) return;
  ts_sdl_lock(&g_sdl_mu);
  for (TS_SdlWindow *w = g_win_head; w != NULL; w = w->next_win) {
    if (w != cur && w->window_id == wid) {
      win_evq_push(w, ev);
      break;
    }
  }
  ts_sdl_unlock(&g_sdl_mu);
}

static bool pop_queued_event(TS_SdlWindow *win, TS_SdlEventFlat *out) {
  while (win->ev_len > 0u) {
    uint32_t slot = win->ev_head;
    win->ev_head = (win->ev_head + 1u) % TS_SDL_EVQ_CAP;
    win->ev_len--;
    SDL_Event ev = win->evq[slot].ev;
    char *txt = win->evq[slot].text;
    win->evq[slot].text = NULL;
    bool ok = translate_event(win, &ev, txt, out);
    free(txt);
    if (ok) return true;
  }
  return false;
}

void ts_sdl_close_window(TS_SdlWindow *win) {
  if (!win) return;
  ts_sdl_lock(&g_sdl_mu);
  TS_SdlWindow **pp = &g_win_head;
  while (*pp != NULL) {
    if (*pp == win) {
      *pp = win->next_win;
      break;
    }
    pp = &(*pp)->next_win;
  }
  ts_sdl_unlock(&g_sdl_mu);

  for (uint32_t i = 0u; i < TS_SDL_EVQ_CAP; i++) {
    free(win->evq[i].text);
    win->evq[i].text = NULL;
  }
  win->ev_head = 0u;
  win->ev_len = 0u;

  TS_SdlTexture *tex = win->textures_head;
  while (tex != NULL) {
    TS_SdlTexture *next = tex->next;
    tex->texture = NULL;
    tex->owner = NULL;
    tex->prev = NULL;
    tex->next = NULL;
    tex = next;
  }
  win->textures_head = NULL;

  for (int i = 0; i < TS_SDL_CURSOR_COUNT; i++) {
    if (win->cursors[i] != NULL) {
      SDL_DestroyCursor(win->cursors[i]);
      win->cursors[i] = NULL;
    }
  }
  if (win->renderer != NULL) {
    SDL_DestroyRenderer(win->renderer);
    win->renderer = NULL;
  }
  if (win->window != NULL) {
    SDL_DestroyWindow(win->window);
    win->window = NULL;
  }
  free(win->last_text);
  win->last_text = NULL;
  win->last_text_len = 0u;
  win->last_text_cap = 0u;
  free(win);
  release_video_subsys();
}

TS_SdlEventFlat ts_sdl_poll_event(TS_SdlWindow *win) {
  TS_SdlEventFlat out;
  memset(&out, 0, sizeof(out));
  if (!win) {
    return out;
  }
  if (pop_queued_event(win, &out)) {
    return out;
  }
  SDL_Event ev;
  while (SDL_PollEvent(&ev)) {
    if (translate_event(win, &ev, NULL, &out)) {
      return out;
    }
    route_other_window_event(win, &ev);
  }
  memset(&out, 0, sizeof(out));
  out.kind = TS_SDL_EV_NONE;
  return out;
}

TS_SdlEventFlat ts_sdl_wait_event_timeout(TS_SdlWindow *win, int32_t timeout_ms) {
  TS_SdlEventFlat out;
  memset(&out, 0, sizeof(out));
  if (!win) {
    return out;
  }
  if (pop_queued_event(win, &out)) {
    return out;
  }

  SDL_Event ev;
  if (timeout_ms == 0) {
    return ts_sdl_poll_event(win);
  }

  if (timeout_ms < 0) {
    while (SDL_WaitEvent(&ev)) {
      if (translate_event(win, &ev, NULL, &out)) {
        return out;
      }
      route_other_window_event(win, &ev);
    }
    memset(&out, 0, sizeof(out));
    out.kind = TS_SDL_EV_NONE;
    return out;
  }

  uint64_t deadline = SDL_GetTicks() + (uint64_t)timeout_ms;
  int32_t remaining = timeout_ms;
  while (SDL_WaitEventTimeout(&ev, remaining)) {
    if (translate_event(win, &ev, NULL, &out)) {
      return out;
    }
    route_other_window_event(win, &ev);
    uint64_t now = SDL_GetTicks();
    if (now >= deadline) {
      break;
    }
    remaining = (int32_t)(deadline - now);
  }
  memset(&out, 0, sizeof(out));
  out.kind = TS_SDL_EV_NONE;
  return out;
}

uint32_t ts_sdl_copy_event_text(const TS_SdlWindow *win, uint8_t *dst, uint32_t dst_cap) {
  if (!win) return 0u;
  uint32_t avail = win->last_text_len;
  uint32_t n = avail < dst_cap ? avail : dst_cap;
  if (n > 0u && dst != NULL && win->last_text != NULL) {
    memcpy(dst, win->last_text, (size_t)n);
  }
  return n;
}

uint32_t ts_sdl_wake_event_type(void) {
  return get_wake_type_safe();
}

int32_t ts_sdl_push_wake(int32_t code, int64_t data1, int64_t data2) {
  uint32_t wake_type = get_wake_type_safe();
  if (wake_type == 0u) {
    return TS_SDL_ERR_INIT;
  }
  SDL_Event ev;
  memset(&ev, 0, sizeof(ev));
  ev.type = wake_type;
  ev.user.code = code;
  ev.user.data1 = (void *)(intptr_t)data1;
  ev.user.data2 = (void *)(intptr_t)data2;
  return SDL_PushEvent(&ev) ? TS_SDL_OK : TS_SDL_ERR_SDL;
}

int32_t ts_sdl_start_text_input(TS_SdlWindow *win) {
  if (!win || !win->window) return TS_SDL_ERR_INVALID_ARG;
  return SDL_StartTextInput(win->window) ? TS_SDL_OK : TS_SDL_ERR_SDL;
}

int32_t ts_sdl_stop_text_input(TS_SdlWindow *win) {
  if (!win || !win->window) return TS_SDL_ERR_INVALID_ARG;
  return SDL_StopTextInput(win->window) ? TS_SDL_OK : TS_SDL_ERR_SDL;
}

bool ts_sdl_is_text_input_active(const TS_SdlWindow *win) {
  if (!win || !win->window) return false;
  return SDL_TextInputActive(win->window);
}

int32_t ts_sdl_set_text_input_area(
    TS_SdlWindow *win, int32_t x, int32_t y, int32_t w, int32_t h, int32_t cursor) {
  if (!win || !win->window) return TS_SDL_ERR_INVALID_ARG;
  SDL_Rect rect;
  rect.x = x;
  rect.y = y;
  rect.w = w;
  rect.h = h;
  return SDL_SetTextInputArea(win->window, &rect, cursor) ? TS_SDL_OK : TS_SDL_ERR_SDL;
}

int32_t ts_sdl_clear_composition(TS_SdlWindow *win) {
  if (!win || !win->window) return TS_SDL_ERR_INVALID_ARG;
  bool ok = SDL_ClearComposition(win->window);
  SDL_FlushEvent(SDL_EVENT_TEXT_INPUT);
  SDL_FlushEvent(SDL_EVENT_TEXT_EDITING);
  win->last_text_len = 0u;
  return ok ? TS_SDL_OK : TS_SDL_ERR_SDL;
}

TS_SdlSize ts_sdl_get_window_size(const TS_SdlWindow *win) {
  TS_SdlSize sz = { 0, 0 };
  if (!win || !win->window) return sz;
  int w = 0;
  int h = 0;
  if (SDL_GetWindowSize(win->window, &w, &h)) {
    sz.width = (int32_t)w;
    sz.height = (int32_t)h;
  }
  return sz;
}

TS_SdlSize ts_sdl_get_window_pixel_size(const TS_SdlWindow *win) {
  TS_SdlSize sz = { 0, 0 };
  if (!win || !win->window) return sz;
  int w = 0;
  int h = 0;
  if (SDL_GetWindowSizeInPixels(win->window, &w, &h)) {
    sz.width = (int32_t)w;
    sz.height = (int32_t)h;
  }
  return sz;
}

float ts_sdl_get_display_scale(const TS_SdlWindow *win) {
  if (!win || !win->window) return 1.0f;
  float s = SDL_GetWindowDisplayScale(win->window);
  return s > 0.0f ? s : 1.0f;
}

int32_t ts_sdl_set_window_title(TS_SdlWindow *win, const uint8_t *title, uint32_t title_len) {
  if (!win || !win->window) return TS_SDL_ERR_INVALID_ARG;
  char *title_c = dup_utf8_cstr(title, title_len);
  if (!title_c) return TS_SDL_ERR_INVALID_ARG;
  bool ok = SDL_SetWindowTitle(win->window, title_c);
  free(title_c);
  return ok ? TS_SDL_OK : TS_SDL_ERR_SDL;
}

int32_t ts_sdl_set_window_size(TS_SdlWindow *win, int32_t width, int32_t height) {
  if (!win || !win->window || width <= 0 || height <= 0) return TS_SDL_ERR_INVALID_ARG;
  return SDL_SetWindowSize(win->window, width, height) ? TS_SDL_OK : TS_SDL_ERR_SDL;
}

int32_t ts_sdl_set_window_minimum_size(TS_SdlWindow *win, int32_t min_w, int32_t min_h) {
  if (!win || !win->window || min_w < 0 || min_h < 0) return TS_SDL_ERR_INVALID_ARG;
  return SDL_SetWindowMinimumSize(win->window, min_w, min_h) ? TS_SDL_OK : TS_SDL_ERR_SDL;
}

int32_t ts_sdl_capture_mouse(bool enabled) {
  return SDL_CaptureMouse(enabled) ? TS_SDL_OK : TS_SDL_ERR_SDL;
}

int32_t ts_sdl_set_system_cursor(TS_SdlWindow *win, int32_t cursor_id) {
  if (!win || !win->window) return TS_SDL_ERR_INVALID_ARG;
  SDL_SystemCursor sdl_id = SDL_SYSTEM_CURSOR_DEFAULT;
  if (!map_system_cursor(cursor_id, &sdl_id)) {
    return TS_SDL_ERR_INVALID_ARG;
  }
  if (cursor_id < 0 || cursor_id >= TS_SDL_CURSOR_COUNT) {
    return TS_SDL_ERR_INVALID_ARG;
  }
  if (win->cursors[cursor_id] == NULL) {
    SDL_Cursor *created = SDL_CreateSystemCursor(sdl_id);
    if (!created) {
      return TS_SDL_ERR_SDL;
    }
    win->cursors[cursor_id] = created;
  }
  if (!SDL_SetCursor(win->cursors[cursor_id])) {
    return TS_SDL_ERR_SDL;
  }
  win->active_cursor = cursor_id;
  return TS_SDL_OK;
}

TS_SdlClipRes ts_sdl_clipboard_len(void) {
  TS_SdlClipRes res = { TS_SDL_OK, 0u };
  if (!SDL_HasClipboardText()) {
    return res;
  }
  char *txt = SDL_GetClipboardText();
  if (!txt) {
    res.code = TS_SDL_ERR_CLIPBOARD;
    return res;
  }
  size_t len = strlen(txt);
  SDL_free(txt);
  if (len > 0xffffffffu) {
    res.code = TS_SDL_ERR_CLIPBOARD;
    return res;
  }
  res.len = (uint32_t)len;
  return res;
}

TS_SdlClipRes ts_sdl_clipboard_copy(uint8_t *dst, uint32_t dst_cap) {
  TS_SdlClipRes res = { TS_SDL_OK, 0u };
  if (!SDL_HasClipboardText()) {
    return res;
  }
  char *txt = SDL_GetClipboardText();
  if (!txt) {
    res.code = TS_SDL_ERR_CLIPBOARD;
    return res;
  }
  size_t len = strlen(txt);
  if (len > 0xffffffffu) {
    SDL_free(txt);
    res.code = TS_SDL_ERR_CLIPBOARD;
    return res;
  }
  uint32_t full_len = (uint32_t)len;
  uint32_t n = full_len < dst_cap ? full_len : dst_cap;
  if (n > 0u && dst != NULL) {
    memcpy(dst, txt, (size_t)n);
  }
  SDL_free(txt);
  res.len = full_len;
  return res;
}

int32_t ts_sdl_set_clipboard_text(const uint8_t *text, uint32_t text_len) {
  char *text_c = dup_utf8_cstr(text, text_len);
  if (!text_c) return TS_SDL_ERR_INVALID_ARG;
  bool ok = SDL_SetClipboardText(text_c);
  free(text_c);
  return ok ? TS_SDL_OK : TS_SDL_ERR_CLIPBOARD;
}

int32_t ts_sdl_set_draw_blend_mode(TS_SdlWindow *win, int32_t mode) {
  if (!win || !win->renderer) return TS_SDL_ERR_INVALID_ARG;
  SDL_BlendMode sdl_mode = SDL_BLENDMODE_NONE;
  if (!map_blend_mode(mode, &sdl_mode)) return TS_SDL_ERR_INVALID_ARG;
  return SDL_SetRenderDrawBlendMode(win->renderer, sdl_mode) ? TS_SDL_OK : TS_SDL_ERR_RENDERER;
}

int32_t ts_sdl_clear(TS_SdlWindow *win, uint8_t r, uint8_t g, uint8_t b, uint8_t a) {
  if (!win || !win->renderer) return TS_SDL_ERR_INVALID_ARG;
  if (!SDL_SetRenderDrawColor(win->renderer, r, g, b, a)) return TS_SDL_ERR_RENDERER;
  return SDL_RenderClear(win->renderer) ? TS_SDL_OK : TS_SDL_ERR_RENDERER;
}

int32_t ts_sdl_fill_rect(
    TS_SdlWindow *win,
    float x,
    float y,
    float w,
    float h,
    uint8_t r,
    uint8_t g,
    uint8_t b,
    uint8_t a) {
  if (!win || !win->renderer) return TS_SDL_ERR_INVALID_ARG;
  if (!SDL_SetRenderDrawColor(win->renderer, r, g, b, a)) return TS_SDL_ERR_RENDERER;
  SDL_FRect rect = { x, y, w, h };
  return SDL_RenderFillRect(win->renderer, &rect) ? TS_SDL_OK : TS_SDL_ERR_RENDERER;
}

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
    uint8_t a) {
  if (!win || !win->renderer) return TS_SDL_ERR_INVALID_ARG;
  if (w <= 0.0f || h <= 0.0f || a == 0u) return TS_SDL_OK;

  float half_w = w * 0.5f;
  float half_h = h * 0.5f;
  float max_r = half_w < half_h ? half_w : half_h;
  float rad = radius;
  if (rad < 0.0f) rad = 0.0f;
  if (rad > max_r) rad = max_r;

  SDL_BlendMode prev = SDL_BLENDMODE_NONE;
  SDL_GetRenderDrawBlendMode(win->renderer, &prev);

  if (rad < 1.0f) {
    bool ok =
        SDL_SetRenderDrawBlendMode(win->renderer, a == 255u ? SDL_BLENDMODE_NONE : SDL_BLENDMODE_BLEND) &&
        SDL_SetRenderDrawColor(win->renderer, r, g, b, a);
    if (ok) {
      SDL_FRect rc = { x, y, w, h };
      ok = SDL_RenderFillRect(win->renderer, &rc);
    }
    SDL_SetRenderDrawBlendMode(win->renderer, prev);
    return ok ? TS_SDL_OK : TS_SDL_ERR_RENDERER;
  }

  float sx = 1.0f, sy = 1.0f;
  if (!SDL_GetRenderScale(win->renderer, &sx, &sy)) {
    sx = 1.0f;
    sy = 1.0f;
  }
  float mscale = sx > sy ? sx : sy;
  if (mscale < 1.0f) mscale = 1.0f;
  float edge = 0.5f / mscale;

  if (!SDL_SetRenderDrawBlendMode(win->renderer, SDL_BLENDMODE_BLEND)) {
    return TS_SDL_ERR_RENDERER;
  }

  SDL_FColor vc = {
      (float)r / 255.0f,
      (float)g / 255.0f,
      (float)b / 255.0f,
      (float)a / 255.0f,
  };
  SDL_FColor vout = vc;
  vout.a = 0.0f;

  enum { TS_SDL_ROUND_STEPS = 8, TS_SDL_ROUND_COUNT = 4 * (TS_SDL_ROUND_STEPS + 1) };
  static const float k_round_cos[TS_SDL_ROUND_COUNT] = {
    -1.0f, -0.98078528f, -0.92387953f, -0.83146961f, -0.70710678f, -0.55557023f, -0.38268343f, -0.19509032f, 0.0f,
    0.0f, 0.19509032f, 0.38268343f, 0.55557023f, 0.70710678f, 0.83146961f, 0.92387953f, 0.98078528f, 1.0f,
    1.0f, 0.98078528f, 0.92387953f, 0.83146961f, 0.70710678f, 0.55557023f, 0.38268343f, 0.19509032f, 0.0f,
    0.0f, -0.19509032f, -0.38268343f, -0.55557023f, -0.70710678f, -0.83146961f, -0.92387953f, -0.98078528f, -1.0f,
  };
  static const float k_round_sin[TS_SDL_ROUND_COUNT] = {
    0.0f, -0.19509032f, -0.38268343f, -0.55557023f, -0.70710678f, -0.83146961f, -0.92387953f, -0.98078528f, -1.0f,
    -1.0f, -0.98078528f, -0.92387953f, -0.83146961f, -0.70710678f, -0.55557023f, -0.38268343f, -0.19509032f, 0.0f,
    0.0f, 0.19509032f, 0.38268343f, 0.55557023f, 0.70710678f, 0.83146961f, 0.92387953f, 0.98078528f, 1.0f,
    1.0f, 0.98078528f, 0.92387953f, 0.83146961f, 0.70710678f, 0.55557023f, 0.38268343f, 0.19509032f, 0.0f,
  };
  static const int k_round_idxs[TS_SDL_ROUND_COUNT * 9] = {
    0, 1, 3, 1, 2, 3, 2, 4, 3, 0, 3, 5, 3, 4, 5, 4, 6, 5, 0, 5, 7, 5, 6, 7, 6, 8, 7,
    0, 7, 9, 7, 8, 9, 8, 10, 9, 0, 9, 11, 9, 10, 11, 10, 12, 11, 0, 11, 13, 11, 12, 13, 12, 14, 13,
    0, 13, 15, 13, 14, 15, 14, 16, 15, 0, 15, 17, 15, 16, 17, 16, 18, 17, 0, 17, 19, 17, 18, 19, 18, 20, 19,
    0, 19, 21, 19, 20, 21, 20, 22, 21, 0, 21, 23, 21, 22, 23, 22, 24, 23, 0, 23, 25, 23, 24, 25, 24, 26, 25,
    0, 25, 27, 25, 26, 27, 26, 28, 27, 0, 27, 29, 27, 28, 29, 28, 30, 29, 0, 29, 31, 29, 30, 31, 30, 32, 31,
    0, 31, 33, 31, 32, 33, 32, 34, 33, 0, 33, 35, 33, 34, 35, 34, 36, 35, 0, 35, 37, 35, 36, 37, 36, 38, 37,
    0, 37, 39, 37, 38, 39, 38, 40, 39, 0, 39, 41, 39, 40, 41, 40, 42, 41, 0, 41, 43, 41, 42, 43, 42, 44, 43,
    0, 43, 45, 43, 44, 45, 44, 46, 45, 0, 45, 47, 45, 46, 47, 46, 48, 47, 0, 47, 49, 47, 48, 49, 48, 50, 49,
    0, 49, 51, 49, 50, 51, 50, 52, 51, 0, 51, 53, 51, 52, 53, 52, 54, 53, 0, 53, 55, 53, 54, 55, 54, 56, 55,
    0, 55, 57, 55, 56, 57, 56, 58, 57, 0, 57, 59, 57, 58, 59, 58, 60, 59, 0, 59, 61, 59, 60, 61, 60, 62, 61,
    0, 61, 63, 61, 62, 63, 62, 64, 63, 0, 63, 65, 63, 64, 65, 64, 66, 65, 0, 65, 67, 65, 66, 67, 66, 68, 67,
    0, 67, 69, 67, 68, 69, 68, 70, 69, 0, 69, 71, 69, 70, 71, 70, 72, 71, 0, 71, 1, 71, 72, 1, 72, 2, 1,
  };
  SDL_Vertex verts[TS_SDL_ROUND_COUNT * 2 + 1];
  memset(verts, 0, sizeof(verts));
  verts[0].position.x = x + half_w;
  verts[0].position.y = y + half_h;
  verts[0].color = vc;

  float rad_inner = rad - edge;
  float rad_outer = rad + edge;
  for (int corner = 0; corner < 4; corner++) {
    float cx = (corner == 0 || corner == 3) ? (x + rad) : (x + w - rad);
    float cy = (corner < 2) ? (y + rad) : (y + h - rad);
    for (int step = 0; step <= TS_SDL_ROUND_STEPS; step++) {
      int at = corner * (TS_SDL_ROUND_STEPS + 1) + step;
      float ca = k_round_cos[at];
      float sa = k_round_sin[at];
      int inner = 1 + at * 2;
      int outer = inner + 1;
      verts[inner].position.x = cx + ca * rad_inner;
      verts[inner].position.y = cy + sa * rad_inner;
      verts[inner].color = vc;
      verts[outer].position.x = cx + ca * rad_outer;
      verts[outer].position.y = cy + sa * rad_outer;
      verts[outer].color = vout;
    }
  }
  bool ok = SDL_RenderGeometry(
      win->renderer, NULL, verts, TS_SDL_ROUND_COUNT * 2 + 1, k_round_idxs, TS_SDL_ROUND_COUNT * 9);
  SDL_SetRenderDrawBlendMode(win->renderer, prev);
  return ok ? TS_SDL_OK : TS_SDL_ERR_RENDERER;
}

int32_t ts_sdl_stroke_rect(
    TS_SdlWindow *win,
    float x,
    float y,
    float w,
    float h,
    uint8_t r,
    uint8_t g,
    uint8_t b,
    uint8_t a) {
  if (!win || !win->renderer) return TS_SDL_ERR_INVALID_ARG;
  if (!SDL_SetRenderDrawColor(win->renderer, r, g, b, a)) return TS_SDL_ERR_RENDERER;
  SDL_FRect rect = { x, y, w, h };
  return SDL_RenderRect(win->renderer, &rect) ? TS_SDL_OK : TS_SDL_ERR_RENDERER;
}

int32_t ts_sdl_draw_line(
    TS_SdlWindow *win,
    float x1,
    float y1,
    float x2,
    float y2,
    uint8_t r,
    uint8_t g,
    uint8_t b,
    uint8_t a) {
  if (!win || !win->renderer) return TS_SDL_ERR_INVALID_ARG;
  if (!SDL_SetRenderDrawColor(win->renderer, r, g, b, a)) return TS_SDL_ERR_RENDERER;
  return SDL_RenderLine(win->renderer, x1, y1, x2, y2) ? TS_SDL_OK : TS_SDL_ERR_RENDERER;
}

int32_t ts_sdl_set_clip_rect(
    TS_SdlWindow *win, int32_t x, int32_t y, int32_t w, int32_t h) {
  if (!win || !win->renderer) return TS_SDL_ERR_INVALID_ARG;
  SDL_Rect rect = { x, y, w, h };
  return SDL_SetRenderClipRect(win->renderer, &rect) ? TS_SDL_OK : TS_SDL_ERR_RENDERER;
}

int32_t ts_sdl_clear_clip_rect(TS_SdlWindow *win) {
  if (!win || !win->renderer) return TS_SDL_ERR_INVALID_ARG;
  return SDL_SetRenderClipRect(win->renderer, NULL) ? TS_SDL_OK : TS_SDL_ERR_RENDERER;
}

int32_t ts_sdl_present(TS_SdlWindow *win) {
  if (!win || !win->renderer) return TS_SDL_ERR_INVALID_ARG;
  return SDL_RenderPresent(win->renderer) ? TS_SDL_OK : TS_SDL_ERR_RENDERER;
}

TS_SdlCreateTextureRes ts_sdl_create_texture(
    TS_SdlWindow *win, int32_t width, int32_t height, int32_t access) {
  TS_SdlCreateTextureRes res = { NULL, TS_SDL_OK };
  if (!win || !win->renderer || width <= 0 || height <= 0) {
    res.code = TS_SDL_ERR_INVALID_ARG;
    return res;
  }

  SDL_TextureAccess sdl_access;
  switch (access) {
    case TS_SDL_TEX_STATIC:
      sdl_access = SDL_TEXTUREACCESS_STATIC;
      break;
    case TS_SDL_TEX_STREAMING:
      sdl_access = SDL_TEXTUREACCESS_STREAMING;
      break;
    case TS_SDL_TEX_TARGET:
      sdl_access = SDL_TEXTUREACCESS_TARGET;
      break;
    default:
      res.code = TS_SDL_ERR_INVALID_ARG;
      return res;
  }

  SDL_Texture *sdl_tex = SDL_CreateTexture(
      win->renderer, SDL_PIXELFORMAT_RGBA32, sdl_access, width, height);
  if (!sdl_tex) {
    res.code = TS_SDL_ERR_TEXTURE;
    return res;
  }

  TS_SdlTexture *handle = (TS_SdlTexture *)calloc(1u, sizeof(TS_SdlTexture));
  if (!handle) {
    SDL_DestroyTexture(sdl_tex);
    res.code = TS_SDL_ERR_TEXTURE;
    return res;
  }
  handle->texture = sdl_tex;
  handle->width = width;
  handle->height = height;
  handle->owner = win;
  handle->prev = NULL;
  handle->next = win->textures_head;
  if (win->textures_head != NULL) {
    win->textures_head->prev = handle;
  }
  win->textures_head = handle;
  res.tex = handle;
  res.code = TS_SDL_OK;
  return res;
}

void ts_sdl_destroy_texture(TS_SdlTexture *tex) {
  if (!tex) return;
  if (tex->owner != NULL) {
    if (tex->prev != NULL) {
      tex->prev->next = tex->next;
    } else if (tex->owner->textures_head == tex) {
      tex->owner->textures_head = tex->next;
    }
    if (tex->next != NULL) {
      tex->next->prev = tex->prev;
    }
    tex->owner = NULL;
    tex->prev = NULL;
    tex->next = NULL;
  }
  if (tex->texture != NULL) {
    SDL_DestroyTexture(tex->texture);
    tex->texture = NULL;
  }
  free(tex);
}

int32_t ts_sdl_set_texture_blend_mode(TS_SdlTexture *tex, int32_t mode) {
  if (!tex || !tex->texture) return TS_SDL_ERR_INVALID_ARG;
  SDL_BlendMode sdl_mode = SDL_BLENDMODE_NONE;
  if (!map_blend_mode(mode, &sdl_mode)) return TS_SDL_ERR_INVALID_ARG;
  return SDL_SetTextureBlendMode(tex->texture, sdl_mode) ? TS_SDL_OK : TS_SDL_ERR_TEXTURE;
}

int32_t ts_sdl_set_texture_scale_mode(TS_SdlTexture *tex, int32_t mode) {
  if (!tex || !tex->texture) return TS_SDL_ERR_INVALID_ARG;
  SDL_ScaleMode sdl_mode;
  if (mode == TS_SDL_SCALE_NEAREST) {
    sdl_mode = SDL_SCALEMODE_NEAREST;
  } else if (mode == TS_SDL_SCALE_LINEAR) {
    sdl_mode = SDL_SCALEMODE_LINEAR;
  } else {
    return TS_SDL_ERR_INVALID_ARG;
  }
  return SDL_SetTextureScaleMode(tex->texture, sdl_mode) ? TS_SDL_OK : TS_SDL_ERR_TEXTURE;
}

int32_t ts_sdl_update_texture(
    TS_SdlTexture *tex,
    int32_t x,
    int32_t y,
    int32_t w,
    int32_t h,
    const uint8_t *pixels,
    uint32_t pixels_len,
    int32_t pitch) {
  if (!tex || !tex->texture || !pixels || w <= 0 || h <= 0 || pitch <= 0) {
    return TS_SDL_ERR_INVALID_ARG;
  }
  if (x < 0 || y < 0 ||
      (int64_t)x + (int64_t)w > (int64_t)tex->width ||
      (int64_t)y + (int64_t)h > (int64_t)tex->height) {
    return TS_SDL_ERR_INVALID_ARG;
  }
  uint64_t row_bytes = (uint64_t)w * 4ULL;
  if ((uint64_t)pitch < row_bytes) {
    return TS_SDL_ERR_INVALID_ARG;
  }
  uint64_t required_bytes = (uint64_t)(h - 1) * (uint64_t)pitch + row_bytes;
  if ((uint64_t)pixels_len < required_bytes) {
    return TS_SDL_ERR_INVALID_ARG;
  }
  SDL_Rect rect = { x, y, w, h };
  return SDL_UpdateTexture(tex->texture, &rect, pixels, pitch)
             ? TS_SDL_OK
             : TS_SDL_ERR_TEXTURE;
}

int32_t ts_sdl_set_render_target(TS_SdlWindow *win, TS_SdlTexture *tex) {
  if (!win || !win->renderer || !tex || !tex->texture || tex->owner != win) {
    return TS_SDL_ERR_INVALID_ARG;
  }
  return SDL_SetRenderTarget(win->renderer, tex->texture)
             ? TS_SDL_OK
             : TS_SDL_ERR_RENDERER;
}

int32_t ts_sdl_reset_render_target(TS_SdlWindow *win) {
  if (!win || !win->renderer) return TS_SDL_ERR_INVALID_ARG;
  return SDL_SetRenderTarget(win->renderer, NULL) ? TS_SDL_OK : TS_SDL_ERR_RENDERER;
}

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
    bool use_src_rect) {
  if (!win || !win->renderer || !tex || !tex->texture || tex->owner != win) {
    return TS_SDL_ERR_INVALID_ARG;
  }
  SDL_FRect dst = { dx, dy, dw, dh };
  SDL_FRect src = { sx, sy, sw, sh };
  return SDL_RenderTexture(
             win->renderer, tex->texture, use_src_rect ? &src : NULL, &dst)
             ? TS_SDL_OK
             : TS_SDL_ERR_RENDERER;
}

uint64_t ts_sdl_raw_window_ptr(const TS_SdlWindow *win) {
  if (!win || !win->window) return 0u;
  return (uint64_t)(uintptr_t)win->window;
}

uint64_t ts_sdl_raw_renderer_ptr(const TS_SdlWindow *win) {
  if (!win || !win->renderer) return 0u;
  return (uint64_t)(uintptr_t)win->renderer;
}

uint64_t ts_sdl_raw_texture_ptr(const TS_SdlTexture *tex) {
  if (!tex || !tex->texture) return 0u;
  return (uint64_t)(uintptr_t)tex->texture;
}
