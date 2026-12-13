// Embedded C source for the `@kw4r3n/triad-sdl` Node-API SDL3 addon so single-file `esbuild` bundles need no external `.c` assets.
export const SDL_ADDON_C_SOURCE = String.raw`#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#ifndef NAPI_VERSION
#define NAPI_VERSION 9
#endif
#include <node_api.h>
#include <SDL3/SDL.h>
#include <math.h>
#if defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
typedef SRWLOCK TriadSdlMutex;
#define TRIAD_SDL_MUTEX_INIT SRWLOCK_INIT
#define triad_sdl_lock(m) AcquireSRWLockExclusive((m))
#define triad_sdl_unlock(m) ReleaseSRWLockExclusive((m))
#else
#include <pthread.h>
typedef pthread_mutex_t TriadSdlMutex;
#define TRIAD_SDL_MUTEX_INIT PTHREAD_MUTEX_INITIALIZER
#define triad_sdl_lock(m) pthread_mutex_lock((m))
#define triad_sdl_unlock(m) pthread_mutex_unlock((m))
#endif
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define TRIAD_SDL_AUDIO_MAGIC 0x5452494144415544ULL
#define TRIAD_SDL_WIN_MAGIC   0x545249414457494EULL
#define TRIAD_SDL_EVQ_CAP     256u
#define TRIAD_SDL_MAX_SCRATCH_BYTES 0x3fffffffu

typedef void (*triad_rt_render_fn)(void *raw_box, float *out, uint32_t samples, uint32_t frames);

typedef struct TriadSdlEnvState {
  napi_env env;
  bool cleaning_up;
} TriadSdlEnvState;

typedef struct TriadSdlAudio {
  uint64_t magic;
  SDL_AudioStream *stream;
  void *box_ptr;
  triad_rt_render_fn render_fn;
  napi_ref box_ref;
  napi_env env;
  float *scratch;
  uint32_t channels;
  uint32_t scratch_frames;
  _Atomic int closed;
  struct TriadSdlAudio *next;
} TriadSdlAudio;

typedef struct TriadSdlQueuedEvent {
  SDL_Event ev;
  char *text;
} TriadSdlQueuedEvent;

typedef struct TriadSdlWindow {
  uint64_t magic;
  SDL_Window *win;
  SDL_Renderer *ren;
  SDL_Texture *tex;
  SDL_WindowID win_id;
  int tex_w;
  int tex_h;
  napi_env env;
  _Atomic int closed;
  struct TriadSdlWindow *next;
  TriadSdlQueuedEvent evq[TRIAD_SDL_EVQ_CAP];
  uint32_t ev_head;
  uint32_t ev_len;
} TriadSdlWindow;

static TriadSdlMutex g_sdl_mu = TRIAD_SDL_MUTEX_INIT;
static uint32_t g_audio_refs = 0u;
static uint32_t g_video_refs = 0u;
static TriadSdlAudio *g_audio_head = NULL;
static TriadSdlWindow *g_win_head = NULL;

static const char *sdl_err_str(const char *fallback) {
  const char *e = SDL_GetError();
  return (e && *e) ? e : fallback;
}

static const char *triad_getenv(const char *name, char *buf, size_t cap) {
#if defined(_WIN32)
  DWORD n = GetEnvironmentVariableA(name, buf, (DWORD)cap);
  return (n > 0u && n < (DWORD)cap) ? buf : NULL;
#else
  (void)buf; (void)cap;
  const char *v = getenv(name);
  return (v && *v) ? v : NULL;
#endif
}

/* Node's process.env bypasses SDL's cached environment/hints; re-sync before first init of a subsystem. */
static void sync_sdl_env_locked(SDL_InitFlags flag) {
  char buf[512];
  const char *v;
  if (flag == SDL_INIT_VIDEO) {
    v = triad_getenv("SDL_VIDEO_DRIVER", buf, sizeof(buf));
    if (!v) v = triad_getenv("SDL_VIDEODRIVER", buf, sizeof(buf));
    if (v) SDL_SetHintWithPriority(SDL_HINT_VIDEO_DRIVER, v, SDL_HINT_OVERRIDE);
    else SDL_ResetHint(SDL_HINT_VIDEO_DRIVER);
    SDL_SetHint(SDL_HINT_QUIT_ON_LAST_WINDOW_CLOSE, "0");
  } else if (flag == SDL_INIT_AUDIO) {
    v = triad_getenv("SDL_AUDIO_DRIVER", buf, sizeof(buf));
    if (v) SDL_SetHintWithPriority(SDL_HINT_AUDIO_DRIVER, v, SDL_HINT_OVERRIDE);
    else SDL_ResetHint(SDL_HINT_AUDIO_DRIVER);
    static const char *const disk_vars[] = { "SDL_AUDIO_DISK_OUTPUT_FILE", "SDL_AUDIO_DISK_TIMESCALE" };
    for (size_t i = 0; i < sizeof(disk_vars) / sizeof(disk_vars[0]); i++) {
      v = triad_getenv(disk_vars[i], buf, sizeof(buf));
      if (v) SDL_SetEnvironmentVariable(SDL_GetEnvironment(), disk_vars[i], v, true);
      else SDL_UnsetEnvironmentVariable(SDL_GetEnvironment(), disk_vars[i]);
    }
  }
}

static bool subsys_init_locked(SDL_InitFlags flag, uint32_t *refs, const char *fallback, char *msg, size_t msg_cap) {
  if (*refs == 0u) sync_sdl_env_locked(flag);
  if (!SDL_InitSubSystem(flag)) {
    snprintf(msg, msg_cap, "%s", sdl_err_str(fallback));
    if (g_audio_refs == 0u && g_video_refs == 0u && SDL_WasInit(0) == 0u) SDL_Quit();
    return false;
  }
  (*refs)++;
  return true;
}

static void subsys_quit_locked(SDL_InitFlags flag, uint32_t *refs) {
  if (*refs > 0u) {
    (*refs)--;
    SDL_QuitSubSystem(flag);
    if (g_audio_refs == 0u && g_video_refs == 0u && SDL_WasInit(0) == 0u) SDL_Quit();
  }
}

static napi_value make_undef(napi_env env) {
  napi_value undef = NULL;
  napi_get_undefined(env, &undef);
  return undef;
}

static napi_value make_ok_result(napi_env env, napi_value val) {
  napi_value obj = NULL, ok_v = NULL;
  if (napi_create_object(env, &obj) != napi_ok ||
      napi_get_boolean(env, true, &ok_v) != napi_ok) {
    return NULL;
  }
  napi_set_named_property(env, obj, "ok", ok_v);
  napi_set_named_property(env, obj, "value", val ? val : make_undef(env));
  return obj;
}

static napi_value make_err_result(napi_env env, const char *code, const char *msg) {
  napi_value obj = NULL, err_obj = NULL, ok_v = NULL, c_v = NULL, m_v = NULL;
  if (napi_create_object(env, &obj) != napi_ok ||
      napi_create_object(env, &err_obj) != napi_ok ||
      napi_get_boolean(env, false, &ok_v) != napi_ok ||
      napi_create_string_utf8(env, code ? code : "EIO", NAPI_AUTO_LENGTH, &c_v) != napi_ok ||
      napi_create_string_utf8(env, msg ? msg : "SDL error", NAPI_AUTO_LENGTH, &m_v) != napi_ok) {
    return NULL;
  }
  napi_set_named_property(env, err_obj, "code", c_v);
  napi_set_named_property(env, err_obj, "message", m_v);
  napi_set_named_property(env, obj, "ok", ok_v);
  napi_set_named_property(env, obj, "error", err_obj);
  return obj;
}

static bool get_strict_int(napi_env env, napi_value v, int64_t *out) {
  napi_valuetype vt;
  if (napi_typeof(env, v, &vt) != napi_ok || vt != napi_number) return false;
  double d = 0.0;
  if (napi_get_value_double(env, v, &d) != napi_ok) return false;
  if (!isfinite(d) || floor(d) != d || d < -9007199254740991.0 || d > 9007199254740991.0) {
    return false;
  }
  *out = (int64_t)d;
  return true;
}

static bool get_finite_double(napi_env env, napi_value v, double *out) {
  napi_valuetype vt;
  if (napi_typeof(env, v, &vt) != napi_ok || vt != napi_number) return false;
  double d = 0.0;
  if (napi_get_value_double(env, v, &d) != napi_ok || !isfinite(d)) return false;
  *out = d;
  return true;
}

static bool get_u8_byte(napi_env env, napi_value v, Uint8 *out) {
  double d = 0.0;
  if (!get_finite_double(env, v, &d) || d < -2147483648.0 || d > 2147483647.0) return false;
  *out = (Uint8)((uint32_t)(int64_t)d & 0xffu);
  return true;
}

static bool get_rgba(napi_env env, const napi_value *argv, Uint8 out[4]) {
  for (int i = 0; i < 4; i++) {
    if (!get_u8_byte(env, argv[i], &out[i])) return false;
  }
  return true;
}

static bool get_doubles(napi_env env, const napi_value *argv, double *out, int count) {
  for (int i = 0; i < count; i++) {
    if (!get_finite_double(env, argv[i], &out[i])) return false;
  }
  return true;
}

static bool get_ptr_bigint(napi_env env, napi_value v, uintptr_t *out) {
  napi_valuetype vt;
  uint64_t u = 0ULL;
  bool lossless = false;
  if (napi_typeof(env, v, &vt) != napi_ok || vt != napi_bigint ||
      napi_get_value_bigint_uint64(env, v, &u, &lossless) != napi_ok ||
      !lossless || u == 0ULL || u != (uint64_t)(uintptr_t)u) {
    return false;
  }
  *out = (uintptr_t)u;
  return true;
}

static void *unwrap_magic(napi_env env, napi_value v, uint64_t expected) {
  napi_valuetype vt;
  if (napi_typeof(env, v, &vt) != napi_ok || vt != napi_external) return NULL;
  void *p = NULL;
  if (napi_get_value_external(env, v, &p) != napi_ok || !p) return NULL;
  uint64_t magic = 0ULL;
  memcpy(&magic, p, sizeof(magic));
  return magic == expected ? p : NULL;
}

static void SDLCALL triad_audio_cb(void *userdata, SDL_AudioStream *stream, int additional_amount, int total_amount) {
  (void)total_amount;
  TriadSdlAudio *a = (TriadSdlAudio *)userdata;
  if (!a || additional_amount <= 0) return;
  if (atomic_load_explicit(&a->closed, memory_order_acquire) != 0) return;

  uint64_t frame_bytes = (uint64_t)a->channels * (uint64_t)sizeof(float);
  if (frame_bytes == 0ULL) return;
  uint64_t need_bytes = (uint64_t)(uint32_t)additional_amount;
  uint64_t rem64 = (need_bytes + frame_bytes - 1ULL) / frame_bytes;
  if (rem64 == 0ULL) return;
  uint32_t rem_frames = rem64 > (uint64_t)UINT32_MAX ? UINT32_MAX : (uint32_t)rem64;

  while (rem_frames > 0u) {
    if (atomic_load_explicit(&a->closed, memory_order_acquire) != 0) break;
    uint32_t chunk = rem_frames < a->scratch_frames ? rem_frames : a->scratch_frames;
    uint32_t samples = chunk * a->channels;
    memset(a->scratch, 0, (size_t)samples * sizeof(float));
    a->render_fn(a->box_ptr, a->scratch, samples, chunk);
    if (!SDL_PutAudioStreamData(stream, a->scratch, (int)(samples * (uint32_t)sizeof(float)))) {
      break;
    }
    rem_frames -= chunk;
  }
}

static void close_audio_internal(napi_env env, TriadSdlAudio *a) {
  if (!a) return;
  if (atomic_exchange_explicit(&a->closed, 1, memory_order_acq_rel) != 0) {
    return;
  }

  triad_sdl_lock(&g_sdl_mu);
  TriadSdlAudio **cur = &g_audio_head;
  while (*cur) {
    if (*cur == a) {
      *cur = a->next;
      a->next = NULL;
      break;
    }
    cur = &(*cur)->next;
  }
  SDL_AudioStream *stream = a->stream;
  a->stream = NULL;
  triad_sdl_unlock(&g_sdl_mu);

  /* Join the SDL audio callback thread synchronously BEFORE releasing box_ref. */
  if (stream) {
    SDL_DestroyAudioStream(stream);
  }

  if (a->box_ref && env) {
    napi_ref ref = a->box_ref;
    a->box_ref = NULL;
    napi_delete_reference(env, ref);
  }

  free(a->scratch);
  a->scratch = NULL;

  triad_sdl_lock(&g_sdl_mu);
  subsys_quit_locked(SDL_INIT_AUDIO, &g_audio_refs);
  triad_sdl_unlock(&g_sdl_mu);
}

static void fin_audio(napi_env env, void *data, void *hint) {
  (void)hint;
  TriadSdlAudio *a = (TriadSdlAudio *)data;
  close_audio_internal(env, a);
  free(a);
}

static TriadSdlAudio *unwrap_audio(napi_env env, napi_value v) {
  return (TriadSdlAudio *)unwrap_magic(env, v, TRIAD_SDL_AUDIO_MAGIC);
}

static void close_window_internal(TriadSdlWindow *w) {
  if (!w) return;
  if (atomic_exchange_explicit(&w->closed, 1, memory_order_acq_rel) != 0) {
    return;
  }

  triad_sdl_lock(&g_sdl_mu);
  TriadSdlWindow **cur = &g_win_head;
  while (*cur) {
    if (*cur == w) {
      *cur = w->next;
      w->next = NULL;
      break;
    }
    cur = &(*cur)->next;
  }
  SDL_Texture *tex = w->tex;
  SDL_Renderer *ren = w->ren;
  SDL_Window *win = w->win;
  w->tex = NULL;
  w->ren = NULL;
  w->win = NULL;
  for (uint32_t i = 0u; i < TRIAD_SDL_EVQ_CAP; i++) {
    if (w->evq[i].text) {
      free(w->evq[i].text);
      w->evq[i].text = NULL;
    }
  }
  w->ev_head = 0u;
  w->ev_len = 0u;
  triad_sdl_unlock(&g_sdl_mu);

  if (tex) SDL_DestroyTexture(tex);
  if (ren) SDL_DestroyRenderer(ren);
  if (win) {
    (void)SDL_StopTextInput(win);
    SDL_DestroyWindow(win);
  }

  triad_sdl_lock(&g_sdl_mu);
  subsys_quit_locked(SDL_INIT_VIDEO, &g_video_refs);
  triad_sdl_unlock(&g_sdl_mu);
}

static void fin_window(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  TriadSdlWindow *w = (TriadSdlWindow *)data;
  close_window_internal(w);
  free(w);
}

static TriadSdlWindow *unwrap_window(napi_env env, napi_value v) {
  return (TriadSdlWindow *)unwrap_magic(env, v, TRIAD_SDL_WIN_MAGIC);
}

static TriadSdlWindow *get_open_window(napi_env env, napi_value v) {
  TriadSdlWindow *w = unwrap_window(env, v);
  if (!w || atomic_load_explicit(&w->closed, memory_order_acquire) != 0 || !w->ren) {
    return NULL;
  }
  return w;
}

static void sdl_env_cleanup(void *arg) {
  TriadSdlEnvState *st = (TriadSdlEnvState *)arg;
  if (!st) return;
  st->cleaning_up = true;
  napi_env env = st->env;
  for (;;) {
    TriadSdlAudio *target = NULL;
    triad_sdl_lock(&g_sdl_mu);
    for (TriadSdlAudio *p = g_audio_head; p; p = p->next) {
      if (p->env == env) {
        target = p;
        break;
      }
    }
    triad_sdl_unlock(&g_sdl_mu);
    if (!target) break;
    close_audio_internal(env, target);
  }
  for (;;) {
    TriadSdlWindow *target = NULL;
    triad_sdl_lock(&g_sdl_mu);
    for (TriadSdlWindow *p = g_win_head; p; p = p->next) {
      if (p->env == env) {
        target = p;
        break;
      }
    }
    triad_sdl_unlock(&g_sdl_mu);
    if (!target) break;
    close_window_internal(target);
  }
}

static void sdl_env_instance_finalize(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  free(data);
}

static bool is_env_cleaning_up(napi_env env) {
  void *raw = NULL;
  if (napi_get_instance_data(env, &raw) == napi_ok && raw != NULL) {
    return ((TriadSdlEnvState *)raw)->cleaning_up;
  }
  return false;
}

static void ensure_env_cleanup_hook(napi_env env) {
  void *existing = NULL;
  if (napi_get_instance_data(env, &existing) == napi_ok && existing != NULL) {
    return;
  }
  TriadSdlEnvState *st = (TriadSdlEnvState *)calloc(1u, sizeof(TriadSdlEnvState));
  if (!st) return;
  st->env = env;
  st->cleaning_up = false;
  if (napi_set_instance_data(env, st, sdl_env_instance_finalize, NULL) != napi_ok) {
    free(st);
    return;
  }
  (void)napi_add_env_cleanup_hook(env, sdl_env_cleanup, st);
}

static napi_value n_open_audio(napi_env env, napi_callback_info info) {
  if (is_env_cleaning_up(env)) {
    return make_err_result(env, "EINVAL", "SDL environment is shutting down");
  }
  size_t argc = 6u;
  napi_value argv[6];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 5u) {
    return make_err_result(env, "EINVAL", "openAudio expects at least 5 arguments");
  }

  int64_t sr_i64 = 0, ch_i64 = 0;
  if (!get_strict_int(env, argv[0], &sr_i64) || sr_i64 <= 0 || sr_i64 > 0x7fffffffLL) {
    return make_err_result(env, "EINVAL", "invalid sampleRate (expected integer 1..2147483647)");
  }
  if (!get_strict_int(env, argv[1], &ch_i64) || ch_i64 < 1 || ch_i64 > 32) {
    return make_err_result(env, "EINVAL", "invalid channels (expected integer 1..32)");
  }

  napi_valuetype box_vt;
  if (napi_typeof(env, argv[2], &box_vt) != napi_ok || box_vt != napi_object) {
    return make_err_result(env, "EINVAL", "expected valid boxObj");
  }

  uintptr_t box_addr = 0u, fn_addr = 0u;
  if (!get_ptr_bigint(env, argv[3], &box_addr)) {
    return make_err_result(env, "EINVAL", "invalid boxPtr BigInt");
  }
  if (!get_ptr_bigint(env, argv[4], &fn_addr)) {
    return make_err_result(env, "EINVAL", "invalid renderCAddr BigInt");
  }

  uint32_t scratch_frames = 512u;
  if (argc >= 6u) {
    napi_valuetype bvt;
    if (napi_typeof(env, argv[5], &bvt) == napi_ok && bvt != napi_undefined) {
      int64_t bf_i64 = 0;
      if (!get_strict_int(env, argv[5], &bf_i64) || bf_i64 < 1 || bf_i64 > 0x7fffffffLL) {
        return make_err_result(env, "EINVAL", "invalid bufferFrames (expected positive integer)");
      }
      if (bf_i64 < 64) scratch_frames = 64u;
      else if (bf_i64 > 16384) scratch_frames = 16384u;
      else scratch_frames = (uint32_t)bf_i64;
    }
  }

  uint32_t channels = (uint32_t)ch_i64;
  uint64_t max_samples = (uint64_t)(TRIAD_SDL_MAX_SCRATCH_BYTES / (uint32_t)sizeof(float));
  if ((uint64_t)scratch_frames * (uint64_t)channels > max_samples) {
    return make_err_result(env, "EINVAL", "audio scratch buffer size overflow");
  }

  TriadSdlAudio *a = (TriadSdlAudio *)calloc(1u, sizeof(TriadSdlAudio));
  if (!a) {
    return make_err_result(env, "ENOMEM", "out of memory allocating audio handle");
  }
  a->magic = TRIAD_SDL_AUDIO_MAGIC;
  a->box_ptr = (void *)box_addr;
  a->render_fn = (triad_rt_render_fn)fn_addr;
  a->env = env;
  a->channels = channels;
  a->scratch_frames = scratch_frames;
  atomic_init(&a->closed, 0);

  size_t scratch_samples = (size_t)scratch_frames * (size_t)channels;
  a->scratch = (float *)calloc(scratch_samples, sizeof(float));
  if (!a->scratch) {
    free(a);
    return make_err_result(env, "ENOMEM", "out of memory allocating audio scratch buffer");
  }

  /* Hold box_ref BEFORE opening the SDL stream so boxObj cannot be GC'd while callback may run. */
  if (napi_create_reference(env, argv[2], 1u, &a->box_ref) != napi_ok || !a->box_ref) {
    free(a->scratch);
    free(a);
    return make_err_result(env, "EIO", "failed to retain boxObj reference");
  }

  char err_msg[256];
  triad_sdl_lock(&g_sdl_mu);
  bool audio_ok = subsys_init_locked(
    SDL_INIT_AUDIO, &g_audio_refs, "SDL_InitSubSystem(SDL_INIT_AUDIO) failed", err_msg, sizeof(err_msg)
  );
  triad_sdl_unlock(&g_sdl_mu);
  if (!audio_ok) {
    napi_delete_reference(env, a->box_ref);
    free(a->scratch);
    free(a);
    return make_err_result(env, "EIO", err_msg);
  }

  SDL_AudioSpec spec;
  spec.format = SDL_AUDIO_F32;
  spec.channels = (int)channels;
  spec.freq = (int)sr_i64;

  SDL_AudioStream *stream = SDL_OpenAudioDeviceStream(
    SDL_AUDIO_DEVICE_DEFAULT_PLAYBACK,
    &spec,
    triad_audio_cb,
    a
  );
  if (!stream) {
    snprintf(err_msg, sizeof(err_msg), "%s", sdl_err_str("SDL_OpenAudioDeviceStream failed"));
    goto fail_audio_subsys;
  }

  a->stream = stream;

  napi_value ext = NULL;
  if (napi_create_external(env, a, fin_audio, NULL, &ext) != napi_ok || !ext) {
    SDL_DestroyAudioStream(stream);
    snprintf(err_msg, sizeof(err_msg), "%s", "failed to wrap audio external");
    goto fail_audio_subsys;
  }

  triad_sdl_lock(&g_sdl_mu);
  a->next = g_audio_head;
  g_audio_head = a;
  triad_sdl_unlock(&g_sdl_mu);

  return make_ok_result(env, ext);

fail_audio_subsys:
  triad_sdl_lock(&g_sdl_mu);
  subsys_quit_locked(SDL_INIT_AUDIO, &g_audio_refs);
  triad_sdl_unlock(&g_sdl_mu);
  napi_delete_reference(env, a->box_ref);
  free(a->scratch);
  free(a);
  return make_err_result(env, "EIO", err_msg);
}

static napi_value audio_set_paused(napi_env env, napi_callback_info info, bool pause) {
  size_t argc = 1u;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1u) {
    return make_err_result(env, "EINVAL", "invalid audio handle");
  }
  TriadSdlAudio *a = unwrap_audio(env, argv[0]);
  if (!a) return make_err_result(env, "EINVAL", "invalid audio handle");
  if (atomic_load_explicit(&a->closed, memory_order_acquire) != 0 || !a->stream) {
    return make_err_result(env, "EINVAL", "audio stream is closed");
  }
  bool ok = pause ? SDL_PauseAudioStreamDevice(a->stream) : SDL_ResumeAudioStreamDevice(a->stream);
  if (!ok) {
    return make_err_result(
      env, "EIO",
      sdl_err_str(pause ? "SDL_PauseAudioStreamDevice failed" : "SDL_ResumeAudioStreamDevice failed")
    );
  }
  return make_ok_result(env, NULL);
}

static napi_value n_resume_audio(napi_env env, napi_callback_info info) {
  return audio_set_paused(env, info, false);
}

static napi_value n_pause_audio(napi_env env, napi_callback_info info) {
  return audio_set_paused(env, info, true);
}

static napi_value n_close_audio(napi_env env, napi_callback_info info) {
  size_t argc = 1u;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc >= 1u) {
    TriadSdlAudio *a = unwrap_audio(env, argv[0]);
    if (a) close_audio_internal(env, a);
  }
  return make_undef(env);
}

static napi_value n_open_window(napi_env env, napi_callback_info info) {
  if (is_env_cleaning_up(env)) {
    return make_err_result(env, "EINVAL", "SDL environment is shutting down");
  }
  size_t argc = 4u;
  napi_value argv[4];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 3u) {
    return make_err_result(env, "EINVAL", "openWindow expects (title, width, height, resizable?)");
  }

  napi_valuetype tvt;
  if (napi_typeof(env, argv[0], &tvt) != napi_ok || tvt != napi_string) {
    return make_err_result(env, "EINVAL", "expected string title");
  }
  int64_t w_i64 = 0, h_i64 = 0;
  if (!get_strict_int(env, argv[1], &w_i64) || w_i64 < 1 || w_i64 > 16384 ||
      !get_strict_int(env, argv[2], &h_i64) || h_i64 < 1 || h_i64 > 16384) {
    return make_err_result(env, "EINVAL", "invalid window dimensions (expected integers 1..16384)");
  }
  bool resizable = false;
  if (argc >= 4u) {
    napi_valuetype rvt;
    if (napi_typeof(env, argv[3], &rvt) != napi_ok) {
      return make_err_result(env, "EINVAL", "openWindow resizable must be a boolean");
    }
    if (rvt == napi_boolean) {
      if (napi_get_value_bool(env, argv[3], &resizable) != napi_ok) {
        return make_err_result(env, "EINVAL", "openWindow resizable must be a boolean");
      }
    } else if (rvt != napi_undefined) {
      return make_err_result(env, "EINVAL", "openWindow resizable must be a boolean");
    }
  }

  size_t tlen = 0u;
  if (napi_get_value_string_utf8(env, argv[0], NULL, 0u, &tlen) != napi_ok) {
    return make_err_result(env, "EINVAL", "failed to read window title");
  }
  char *title = (char *)malloc(tlen + 1u);
  if (!title) return make_err_result(env, "ENOMEM", "out of memory");
  if (napi_get_value_string_utf8(env, argv[0], title, tlen + 1u, &tlen) != napi_ok) {
    free(title);
    return make_err_result(env, "EINVAL", "failed to decode window title");
  }

  char err_msg[256];
  triad_sdl_lock(&g_sdl_mu);
  bool video_ok = subsys_init_locked(
    SDL_INIT_VIDEO, &g_video_refs, "SDL_InitSubSystem(SDL_INIT_VIDEO) failed", err_msg, sizeof(err_msg)
  );
  triad_sdl_unlock(&g_sdl_mu);
  if (!video_ok) {
    free(title);
    return make_err_result(env, "EIO", err_msg);
  }

  SDL_Window *win = NULL;
  SDL_Renderer *ren = NULL;
  TriadSdlWindow *ws = NULL;
  const char *err_code = "EIO";
  SDL_WindowFlags win_flags = resizable ? SDL_WINDOW_RESIZABLE : 0u;
  bool created = SDL_CreateWindowAndRenderer(title, (int)w_i64, (int)h_i64, win_flags, &win, &ren);
  free(title);
  if (!created || !win || !ren) {
    snprintf(err_msg, sizeof(err_msg), "%s", sdl_err_str("SDL_CreateWindowAndRenderer failed"));
    goto fail_video_subsys;
  }

  (void)SDL_SetRenderVSync(ren, 1);
  (void)SDL_SetRenderDrawBlendMode(ren, SDL_BLENDMODE_BLEND);

  ws = (TriadSdlWindow *)calloc(1u, sizeof(TriadSdlWindow));
  if (!ws) {
    err_code = "ENOMEM";
    snprintf(err_msg, sizeof(err_msg), "%s", "out of memory allocating window handle");
    goto fail_video_subsys;
  }
  ws->magic = TRIAD_SDL_WIN_MAGIC;
  ws->win = win;
  ws->ren = ren;
  ws->win_id = SDL_GetWindowID(win);
  ws->env = env;
  atomic_init(&ws->closed, 0);

  napi_value ext = NULL;
  if (napi_create_external(env, ws, fin_window, NULL, &ext) != napi_ok || !ext) {
    snprintf(err_msg, sizeof(err_msg), "%s", "failed to wrap window external");
    goto fail_video_subsys;
  }

  (void)SDL_StartTextInput(win);

  triad_sdl_lock(&g_sdl_mu);
  ws->next = g_win_head;
  g_win_head = ws;
  triad_sdl_unlock(&g_sdl_mu);

  return make_ok_result(env, ext);

fail_video_subsys:
  if (ren) SDL_DestroyRenderer(ren);
  if (win) SDL_DestroyWindow(win);
  triad_sdl_lock(&g_sdl_mu);
  subsys_quit_locked(SDL_INIT_VIDEO, &g_video_refs);
  triad_sdl_unlock(&g_sdl_mu);
  free(ws);
  return make_err_result(env, err_code, err_msg);
}

static napi_value n_clear(napi_env env, napi_callback_info info) {
  size_t argc = 5u;
  napi_value argv[5];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 5u) return make_undef(env);
  TriadSdlWindow *w = get_open_window(env, argv[0]);
  Uint8 c[4];
  if (!w || !get_rgba(env, &argv[1], c)) return make_undef(env);
  SDL_SetRenderDrawBlendMode(w->ren, SDL_BLENDMODE_NONE);
  SDL_SetRenderDrawColor(w->ren, c[0], c[1], c[2], c[3]);
  SDL_RenderClear(w->ren);
  SDL_SetRenderDrawBlendMode(w->ren, SDL_BLENDMODE_BLEND);
  return make_undef(env);
}

static napi_value n_rect_common(napi_env env, napi_callback_info info, bool fill) {
  size_t argc = 9u;
  napi_value argv[9];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 9u) return make_undef(env);
  TriadSdlWindow *w = get_open_window(env, argv[0]);
  double d[4];
  Uint8 c[4];
  if (!w || !get_doubles(env, &argv[1], d, 4) || !get_rgba(env, &argv[5], c) || d[2] <= 0.0 || d[3] <= 0.0) {
    return make_undef(env);
  }
  SDL_FRect rc = { (float)d[0], (float)d[1], (float)d[2], (float)d[3] };
  SDL_SetRenderDrawColor(w->ren, c[0], c[1], c[2], c[3]);
  if (fill) SDL_RenderFillRect(w->ren, &rc);
  else SDL_RenderRect(w->ren, &rc);
  return make_undef(env);
}

static napi_value n_fill_rect(napi_env env, napi_callback_info info) {
  return n_rect_common(env, info, true);
}

static napi_value n_stroke_rect(napi_env env, napi_callback_info info) {
  return n_rect_common(env, info, false);
}

static napi_value n_draw_line(napi_env env, napi_callback_info info) {
  size_t argc = 9u;
  napi_value argv[9];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 9u) return make_undef(env);
  TriadSdlWindow *w = get_open_window(env, argv[0]);
  double d[4];
  Uint8 c[4];
  if (!w || !get_doubles(env, &argv[1], d, 4) || !get_rgba(env, &argv[5], c)) return make_undef(env);
  SDL_SetRenderDrawColor(w->ren, c[0], c[1], c[2], c[3]);
  SDL_RenderLine(w->ren, (float)d[0], (float)d[1], (float)d[2], (float)d[3]);
  return make_undef(env);
}

static int read_utf8_arg(napi_env env, napi_value v, char stack[256], char **heap_out, const char **ptr_out) {
  *heap_out = NULL;
  *ptr_out = NULL;
  size_t slen = 0u;
  if (napi_get_value_string_utf8(env, v, NULL, 0u, &slen) != napi_ok) return -1;
  char *buf = stack;
  if (slen >= 256u) {
    char *heap = (char *)malloc(slen + 1u);
    if (!heap) return -2;
    *heap_out = heap;
    buf = heap;
  }
  if (napi_get_value_string_utf8(env, v, buf, slen + 1u, &slen) != napi_ok) {
    if (*heap_out) {
      free(*heap_out);
      *heap_out = NULL;
    }
    return -1;
  }
  *ptr_out = buf;
  return 0;
}

static napi_value n_draw_text(napi_env env, napi_callback_info info) {
  size_t argc = 8u;
  napi_value argv[8];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 8u) return make_undef(env);
  TriadSdlWindow *w = get_open_window(env, argv[0]);
  double d[2];
  Uint8 c[4];
  napi_valuetype tvt;
  if (!w || !get_doubles(env, &argv[1], d, 2) ||
      napi_typeof(env, argv[3], &tvt) != napi_ok || tvt != napi_string ||
      !get_rgba(env, &argv[4], c)) {
    return make_undef(env);
  }
  char stack[256];
  char *heap = NULL;
  const char *txt = NULL;
  if (read_utf8_arg(env, argv[3], stack, &heap, &txt) == 0 && txt) {
    SDL_SetRenderDrawColor(w->ren, c[0], c[1], c[2], c[3]);
    SDL_RenderDebugText(w->ren, (float)d[0], (float)d[1], txt);
  }
  if (heap) free(heap);
  return make_undef(env);
}

static napi_value n_blit_rgba(napi_env env, napi_callback_info info) {
  size_t argc = 8u;
  napi_value argv[8];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 8u) return make_undef(env);
  TriadSdlWindow *w = get_open_window(env, argv[0]);
  if (!w) return make_undef(env);

  bool is_ta = false;
  if (napi_is_typedarray(env, argv[1], &is_ta) != napi_ok || !is_ta) return make_undef(env);
  napi_typedarray_type tt;
  size_t len = 0u, off = 0u;
  void *data = NULL;
  napi_value ab = NULL;
  if (napi_get_typedarray_info(env, argv[1], &tt, &len, &data, &ab, &off) != napi_ok || !data) {
    return make_undef(env);
  }
  if (tt != napi_uint8_array && tt != napi_uint8_clamped_array) return make_undef(env);

  int64_t sw_i64 = 0, sh_i64 = 0;
  double d[4];
  if (!get_strict_int(env, argv[2], &sw_i64) || sw_i64 < 1 || sw_i64 > 16384 ||
      !get_strict_int(env, argv[3], &sh_i64) || sh_i64 < 1 || sh_i64 > 16384 ||
      !get_doubles(env, &argv[4], d, 4) || d[2] <= 0.0 || d[3] <= 0.0) {
    return make_undef(env);
  }

  size_t sw = (size_t)sw_i64;
  size_t sh = (size_t)sh_i64;
  if (sw > SIZE_MAX / 4u || sh > (SIZE_MAX / 4u) / sw) return make_undef(env);
  size_t need = sw * sh * 4u;
  size_t pitch = sw * 4u;
  if (pitch > (size_t)INT32_MAX || len < need) return make_undef(env);

  int isw = (int)sw;
  int ish = (int)sh;
  if (!w->tex || isw > w->tex_w || ish > w->tex_h) {
    int new_w = (w->tex && w->tex_w > isw) ? w->tex_w : isw;
    int new_h = (w->tex && w->tex_h > ish) ? w->tex_h : ish;
    if (w->tex) {
      SDL_DestroyTexture(w->tex);
      w->tex = NULL;
      w->tex_w = 0;
      w->tex_h = 0;
    }
    w->tex = SDL_CreateTexture(w->ren, SDL_PIXELFORMAT_RGBA32, SDL_TEXTUREACCESS_STREAMING, new_w, new_h);
    if (!w->tex) return make_undef(env);
    w->tex_w = new_w;
    w->tex_h = new_h;
    SDL_SetTextureBlendMode(w->tex, SDL_BLENDMODE_BLEND);
    SDL_SetTextureScaleMode(w->tex, SDL_SCALEMODE_NEAREST);
  }
  SDL_Rect upd = { 0, 0, isw, ish };
  if (SDL_UpdateTexture(w->tex, &upd, data, (int)pitch)) {
    SDL_FRect src = { 0.0f, 0.0f, (float)isw, (float)ish };
    SDL_FRect dst = { (float)d[0], (float)d[1], (float)d[2], (float)d[3] };
    SDL_RenderTexture(w->ren, w->tex, &src, &dst);
  }
  return make_undef(env);
}

static napi_value n_present(napi_env env, napi_callback_info info) {
  size_t argc = 1u;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc >= 1u) {
    TriadSdlWindow *w = get_open_window(env, argv[0]);
    if (w) SDL_RenderPresent(w->ren);
  }
  return make_undef(env);
}

static void set_str(napi_env env, napi_value o, const char *k, const char *s) {
  napi_value v = NULL;
  if (napi_create_string_utf8(env, s ? s : "", NAPI_AUTO_LENGTH, &v) == napi_ok) {
    napi_set_named_property(env, o, k, v);
  }
}

static void set_num(napi_env env, napi_value o, const char *k, double d) {
  napi_value v = NULL;
  if (napi_create_double(env, d, &v) == napi_ok) {
    napi_set_named_property(env, o, k, v);
  }
}

static void set_u32(napi_env env, napi_value o, const char *k, uint32_t u) {
  napi_value v = NULL;
  if (napi_create_uint32(env, u, &v) == napi_ok) {
    napi_set_named_property(env, o, k, v);
  }
}

static void set_bool(napi_env env, napi_value o, const char *k, bool b) {
  napi_value v = NULL;
  if (napi_get_boolean(env, b, &v) == napi_ok) {
    napi_set_named_property(env, o, k, v);
  }
}

static uint32_t map_mouse_button(Uint8 btn) {
  switch (btn) {
    case SDL_BUTTON_LEFT: return 0u;
    case SDL_BUTTON_MIDDLE: return 1u;
    case SDL_BUTTON_RIGHT: return 2u;
    default: return (uint32_t)btn;
  }
}

static uint32_t map_mouse_buttons_mask(SDL_MouseButtonFlags st) {
  uint32_t out = 0u;
  if ((st & SDL_BUTTON_LMASK) != 0u) out |= 1u;
  if ((st & SDL_BUTTON_RMASK) != 0u) out |= 2u;
  if ((st & SDL_BUTTON_MMASK) != 0u) out |= 4u;
  out |= (uint32_t)(st & ~(SDL_BUTTON_LMASK | SDL_BUTTON_MMASK | SDL_BUTTON_RMASK));
  return out;
}

static const char *normalize_key_name(SDL_Keycode key, char buf[2]) {
  switch (key) {
    case SDLK_SPACE: return "Space";
    case SDLK_RETURN: return "Enter";
    case SDLK_UP: return "ArrowUp";
    case SDLK_DOWN: return "ArrowDown";
    case SDLK_LEFT: return "ArrowLeft";
    case SDLK_RIGHT: return "ArrowRight";
    default: {
      const char *name = SDL_GetKeyName(key);
      if (!name) return "";
      if (strcmp(name, "Return") == 0) return "Enter";
      if (strcmp(name, "Page Up") == 0) return "PageUp";
      if (strcmp(name, "Page Down") == 0) return "PageDown";
      if (name[0] >= 'A' && name[0] <= 'Z' && name[1] == '\0') {
        buf[0] = (char)(name[0] + ('a' - 'A'));
        buf[1] = '\0';
        return buf;
      }
      return name;
    }
  }
}

static SDL_WindowID event_window_id(const SDL_Event *ev) {
  switch (ev->type) {
    case SDL_EVENT_WINDOW_CLOSE_REQUESTED:
    case SDL_EVENT_WINDOW_RESIZED: return ev->window.windowID;
    case SDL_EVENT_MOUSE_MOTION: return ev->motion.windowID;
    case SDL_EVENT_MOUSE_BUTTON_DOWN:
    case SDL_EVENT_MOUSE_BUTTON_UP: return ev->button.windowID;
    case SDL_EVENT_MOUSE_WHEEL: return ev->wheel.windowID;
    case SDL_EVENT_KEY_DOWN:
    case SDL_EVENT_KEY_UP: return ev->key.windowID;
    case SDL_EVENT_TEXT_INPUT: return ev->text.windowID;
    default: return 0u;
  }
}

static void evq_push_locked(TriadSdlWindow *w, const SDL_Event *ev) {
  uint32_t slot;
  if (w->ev_len == TRIAD_SDL_EVQ_CAP) {
    slot = w->ev_head;
    w->ev_head = (w->ev_head + 1u) % TRIAD_SDL_EVQ_CAP;
  } else {
    slot = (w->ev_head + w->ev_len) % TRIAD_SDL_EVQ_CAP;
    w->ev_len++;
  }
  if (w->evq[slot].text) {
    free(w->evq[slot].text);
    w->evq[slot].text = NULL;
  }
  w->evq[slot].ev = *ev;
  if (ev->type == SDL_EVENT_TEXT_INPUT) {
    const char *src = ev->text.text;
    w->evq[slot].ev.text.text = NULL;
    if (src && src[0] != '\0') {
      size_t len = strlen(src);
      char *copy = (char *)malloc(len + 1u);
      if (copy) {
        memcpy(copy, src, len + 1u);
        w->evq[slot].text = copy;
      }
    }
  }
}

static void pump_events_locked(void) {
  SDL_Event ev;
  for (int n = 0; n < 1024 && SDL_PollEvent(&ev); n++) {
    if (ev.type == SDL_EVENT_QUIT) {
      for (TriadSdlWindow *p = g_win_head; p; p = p->next) {
        if (atomic_load_explicit(&p->closed, memory_order_acquire) == 0) {
          evq_push_locked(p, &ev);
        }
      }
      continue;
    }
    SDL_WindowID wid = event_window_id(&ev);
    if (wid == 0u) continue;
    for (TriadSdlWindow *p = g_win_head; p; p = p->next) {
      if (atomic_load_explicit(&p->closed, memory_order_acquire) == 0 && p->win_id == wid) {
        evq_push_locked(p, &ev);
        break;
      }
    }
  }
}

static napi_value sdl_event_to_js(napi_env env, SDL_WindowID target_win_id, const TriadSdlQueuedEvent *qe) {
  const SDL_Event *ev = &qe->ev;
  napi_value o = NULL;
  if (ev->type == SDL_EVENT_QUIT ||
      (ev->type == SDL_EVENT_WINDOW_CLOSE_REQUESTED && ev->window.windowID == target_win_id)) {
    if (napi_create_object(env, &o) == napi_ok) {
      set_str(env, o, "kind", "close");
    }
  } else if (ev->type == SDL_EVENT_WINDOW_RESIZED && ev->window.windowID == target_win_id) {
    if (ev->window.data1 > 0 && ev->window.data2 > 0 && napi_create_object(env, &o) == napi_ok) {
      set_str(env, o, "kind", "resize");
      set_num(env, o, "width", (double)ev->window.data1);
      set_num(env, o, "height", (double)ev->window.data2);
    }
  } else if (ev->type == SDL_EVENT_TEXT_INPUT && ev->text.windowID == target_win_id) {
    if (qe->text && qe->text[0] != '\0' && napi_create_object(env, &o) == napi_ok) {
      set_str(env, o, "kind", "textInput");
      set_str(env, o, "text", qe->text);
    }
  } else if (ev->type == SDL_EVENT_MOUSE_MOTION && ev->motion.windowID == target_win_id) {
    if (napi_create_object(env, &o) == napi_ok) {
      set_str(env, o, "kind", "pointerMove");
      set_num(env, o, "x", (double)ev->motion.x);
      set_num(env, o, "y", (double)ev->motion.y);
      set_u32(env, o, "buttons", map_mouse_buttons_mask(ev->motion.state));
    }
  } else if ((ev->type == SDL_EVENT_MOUSE_BUTTON_DOWN || ev->type == SDL_EVENT_MOUSE_BUTTON_UP) &&
             ev->button.windowID == target_win_id) {
    if (napi_create_object(env, &o) == napi_ok) {
      set_str(env, o, "kind", ev->type == SDL_EVENT_MOUSE_BUTTON_DOWN ? "pointerDown" : "pointerUp");
      set_num(env, o, "x", (double)ev->button.x);
      set_num(env, o, "y", (double)ev->button.y);
      set_u32(env, o, "button", map_mouse_button(ev->button.button));
    }
  } else if (ev->type == SDL_EVENT_MOUSE_WHEEL && ev->wheel.windowID == target_win_id) {
    double sign = (ev->wheel.direction == SDL_MOUSEWHEEL_FLIPPED) ? -1.0 : 1.0;
    if (napi_create_object(env, &o) == napi_ok) {
      set_str(env, o, "kind", "wheel");
      set_num(env, o, "x", (double)ev->wheel.mouse_x);
      set_num(env, o, "y", (double)ev->wheel.mouse_y);
      set_num(env, o, "dx", (double)ev->wheel.x * sign);
      set_num(env, o, "dy", -(double)ev->wheel.y * sign);
    }
  } else if ((ev->type == SDL_EVENT_KEY_DOWN || ev->type == SDL_EVENT_KEY_UP) &&
             ev->key.windowID == target_win_id) {
    bool down = (ev->type == SDL_EVENT_KEY_DOWN);
    char kbuf[2] = { 0, 0 };
    const char *kname = normalize_key_name(ev->key.key, kbuf);
    if (napi_create_object(env, &o) == napi_ok) {
      set_str(env, o, "kind", down ? "keyDown" : "keyUp");
      set_str(env, o, "key", kname);
      if (down) set_bool(env, o, "repeat", ev->key.repeat);
      set_bool(env, o, "shift", (ev->key.mod & SDL_KMOD_SHIFT) != 0u);
      set_bool(env, o, "ctrl", (ev->key.mod & SDL_KMOD_CTRL) != 0u);
      set_bool(env, o, "alt", (ev->key.mod & SDL_KMOD_ALT) != 0u);
    }
  }
  return o;
}

static napi_value n_poll_events(napi_env env, napi_callback_info info) {
  napi_value arr = NULL;
  if (napi_create_array(env, &arr) != napi_ok) return NULL;
  size_t argc = 1u;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1u) return arr;
  TriadSdlWindow *w = get_open_window(env, argv[0]);
  if (!w) return arr;

  TriadSdlQueuedEvent drained[TRIAD_SDL_EVQ_CAP];
  uint32_t drained_len = 0u;
  SDL_WindowID target_win_id = 0u;

  triad_sdl_lock(&g_sdl_mu);
  if (atomic_load_explicit(&w->closed, memory_order_acquire) == 0 && w->ren != NULL) {
    target_win_id = w->win_id;
    pump_events_locked();
    while (drained_len < TRIAD_SDL_EVQ_CAP && w->ev_len > 0u) {
      drained[drained_len++] = w->evq[w->ev_head];
      w->evq[w->ev_head].text = NULL;
      w->ev_head = (w->ev_head + 1u) % TRIAD_SDL_EVQ_CAP;
      w->ev_len--;
    }
  }
  triad_sdl_unlock(&g_sdl_mu);

  uint32_t out_idx = 0u;
  for (uint32_t i = 0u; i < drained_len; i++) {
    napi_value o = sdl_event_to_js(env, target_win_id, &drained[i]);
    if (drained[i].text) {
      free(drained[i].text);
      drained[i].text = NULL;
    }
    if (o) {
      napi_set_element(env, arr, out_idx++, o);
    }
  }
  return arr;
}

static napi_value n_get_clipboard_text(napi_env env, napi_callback_info info) {
  size_t argc = 1u;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1u) {
    return make_err_result(env, "EINVAL", "getClipboardText expects (handle)");
  }
  TriadSdlWindow *w = get_open_window(env, argv[0]);
  if (!w) {
    return make_err_result(env, "EINVAL", "window is closed");
  }
  (void)w;
  char *txt = SDL_GetClipboardText();
  if (!txt) {
    return make_err_result(env, "EIO", sdl_err_str("SDL_GetClipboardText failed"));
  }
  napi_value str = NULL;
  napi_status st = napi_create_string_utf8(env, txt, NAPI_AUTO_LENGTH, &str);
  SDL_free(txt);
  if (st != napi_ok || !str) {
    return make_err_result(env, "EIO", "failed to create clipboard string");
  }
  return make_ok_result(env, str);
}

static napi_value n_set_clipboard_text(napi_env env, napi_callback_info info) {
  size_t argc = 2u;
  napi_value argv[2];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 2u) {
    return make_err_result(env, "EINVAL", "setClipboardText expects (handle, text)");
  }
  TriadSdlWindow *w = get_open_window(env, argv[0]);
  if (!w) {
    return make_err_result(env, "EINVAL", "window is closed");
  }
  (void)w;
  napi_valuetype tvt;
  if (napi_typeof(env, argv[1], &tvt) != napi_ok || tvt != napi_string) {
    return make_err_result(env, "EINVAL", "setClipboardText text must be a string");
  }
  char stack[256];
  char *heap = NULL;
  const char *txt = NULL;
  int rc = read_utf8_arg(env, argv[1], stack, &heap, &txt);
  if (rc == -2) {
    return make_err_result(env, "ENOMEM", "out of memory reading clipboard text");
  }
  if (rc != 0 || !txt) {
    if (heap) free(heap);
    return make_err_result(env, "EINVAL", "failed to decode clipboard text");
  }
  bool ok = SDL_SetClipboardText(txt);
  if (heap) free(heap);
  if (!ok) {
    return make_err_result(env, "EIO", sdl_err_str("SDL_SetClipboardText failed"));
  }
  return make_ok_result(env, NULL);
}

static napi_value n_close_window(napi_env env, napi_callback_info info) {
  size_t argc = 1u;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) == napi_ok && argc >= 1u) {
    TriadSdlWindow *w = unwrap_window(env, argv[0]);
    if (w) close_window_internal(w);
  }
  return make_undef(env);
}

NAPI_MODULE_INIT() {
  ensure_env_cleanup_hook(env);
  napi_value f = NULL;
  #define EXP_FN(name, cb) do { \
    if (napi_create_function(env, name, NAPI_AUTO_LENGTH, cb, NULL, &f) != napi_ok || \
        napi_set_named_property(env, exports, name, f) != napi_ok) { \
      return NULL; \
    } \
  } while (0)
  EXP_FN("openAudio", n_open_audio);
  EXP_FN("resumeAudio", n_resume_audio);
  EXP_FN("pauseAudio", n_pause_audio);
  EXP_FN("closeAudio", n_close_audio);
  EXP_FN("openWindow", n_open_window);
  EXP_FN("clear", n_clear);
  EXP_FN("fillRect", n_fill_rect);
  EXP_FN("strokeRect", n_stroke_rect);
  EXP_FN("drawLine", n_draw_line);
  EXP_FN("drawText", n_draw_text);
  EXP_FN("blitRgba", n_blit_rgba);
  EXP_FN("present", n_present);
  EXP_FN("pollEvents", n_poll_events);
  EXP_FN("getClipboardText", n_get_clipboard_text);
  EXP_FN("setClipboardText", n_set_clipboard_text);
  EXP_FN("closeWindow", n_close_window);
  #undef EXP_FN
  return exports;
}
`;
