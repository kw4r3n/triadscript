#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#ifndef NAPI_VERSION
#define NAPI_VERSION 9
#endif
#include <node_api.h>
#include <stdatomic.h>
#include <stdio.h>
#if defined(__linux__) || defined(__APPLE__)
#include <sched.h>
#endif

struct TriadCtx;
#if defined(__GNUC__) || defined(__clang__)
__attribute__((unused))
#endif
static void triad_publish_external_trap_ctx(const struct TriadCtx *ctx);
#if defined(__GNUC__) || defined(__clang__)
__attribute__((unused))
#endif
static void triad_poll_external_trap_ctx(struct TriadCtx *ctx);
#if defined(__GNUC__) || defined(__clang__)
__attribute__((unused))
#endif
static void triad_sync_ext_trap_seq_ctx(struct TriadCtx *ctx);
#define TRIAD_PUBLISH_EXTERNAL_TRAP(ctx_ptr) triad_publish_external_trap_ctx((ctx_ptr))
#define TRIAD_POLL_EXTERNAL_TRAP(ctx_ptr) triad_poll_external_trap_ctx((ctx_ptr))
#define TRIAD_SYNC_EXT_TRAP_SEQ(ctx_ptr) triad_sync_ext_trap_seq_ctx((ctx_ptr))

/* @TRIAD_NAPI_CORE_RUNTIME@ */
enum {
  TRIAD_HK_VEC = 1u,
  TRIAD_HK_SLICE = 2u,
  TRIAD_HK_POOL = 3u,
  TRIAD_HK_ARENA = 4u,
  TRIAD_HK_OWNED_STRUCT = 5u,
  TRIAD_HK_CHANDLE = 6u,
  TRIAD_HK_RING_TX = 7u,
  TRIAD_HK_RING_RX = 8u
};

static TRIAD_UNUSED void triad_napi_drop_by_layout_id(TriadCtx *ctx, uint32_t layout_id, void *ptr);
static TRIAD_UNUSED int64_t triad_napi_count_allocs_by_layout_id(uint32_t layout_id, const void *ptr);

/* ---- Independent Atomic-Refcounted External Trap Bus (Decision 7) ---- */
typedef struct TriadTrapBus {
  _Atomic uint32_t refcount;
  _Atomic uint32_t state; /* 0 = empty, 1 = writing, 2 = ready, 3 = draining (first-trap-wins) */
  int32_t trap_code;
  int32_t trap_line;
  int32_t trap_col;
  char trap_file[512];
  char trap_msg[256];
  struct TriadTrapBus *reg_prev;
  struct TriadTrapBus *reg_next;
  bool reg_linked;
} TriadTrapBus;

struct TriadNapiCtx;
static TriadMutex triad_bus_reg_mu = TRIAD_MUTEX_INIT;
static TriadTrapBus *triad_active_buses = NULL;
static _Atomic(TriadTrapBus *) triad_active_head = NULL;
static _Thread_local TriadTrapBus *triad_tls_trap_bus = NULL;
static _Thread_local struct TriadNapiCtx *triad_tls_nctx = NULL;
static _Thread_local uint64_t triad_tls_ext_trap_seq = 0ULL;

static inline void triad_bus_unlink_locked(TriadTrapBus *bus) {
  if (!bus->reg_linked) return;
  if (bus->reg_prev) bus->reg_prev->reg_next = bus->reg_next;
  else triad_active_buses = bus->reg_next;
  if (bus->reg_next) bus->reg_next->reg_prev = bus->reg_prev;
  bus->reg_prev = NULL;
  bus->reg_next = NULL;
  bus->reg_linked = false;
  atomic_store_explicit(&triad_active_head, triad_active_buses, memory_order_release);
}

static inline void triad_bus_link_head_locked(TriadTrapBus *bus) {
  if (bus->reg_linked) return;
  bus->reg_prev = NULL;
  bus->reg_next = triad_active_buses;
  if (triad_active_buses) triad_active_buses->reg_prev = bus;
  triad_active_buses = bus;
  bus->reg_linked = true;
  atomic_store_explicit(&triad_active_head, triad_active_buses, memory_order_release);
}

static inline TRIAD_UNUSED TriadTrapBus *triad_trap_bus_create(void) {
  TriadTrapBus *bus = (TriadTrapBus *)calloc(1u, sizeof(TriadTrapBus));
  if (!bus) return NULL;
  atomic_init(&bus->refcount, 1u);
  atomic_init(&bus->state, 0u);
  triad_mutex_lock(&triad_bus_reg_mu);
  triad_bus_link_head_locked(bus);
  triad_mutex_unlock(&triad_bus_reg_mu);
  return bus;
}

static inline TRIAD_UNUSED void triad_trap_bus_promote(TriadTrapBus *bus) {
  if (!bus) return;
  triad_mutex_lock(&triad_bus_reg_mu);
  if (bus->reg_linked && triad_active_buses != bus) {
    triad_bus_unlink_locked(bus);
    triad_bus_link_head_locked(bus);
  }
  triad_mutex_unlock(&triad_bus_reg_mu);
}

static inline TRIAD_UNUSED void triad_trap_bus_retain(TriadTrapBus *bus) {
  if (bus) atomic_fetch_add_explicit(&bus->refcount, 1u, memory_order_relaxed);
}

static inline TRIAD_UNUSED TriadTrapBus *triad_trap_bus_try_retain_raw(uint64_t addr) {
  if (addr == 0ULL || addr != (uint64_t)(uintptr_t)addr) return NULL;
  TriadTrapBus *target = (TriadTrapBus *)(uintptr_t)addr;
  triad_mutex_lock(&triad_bus_reg_mu);
  TriadTrapBus *found = NULL;
  for (TriadTrapBus *cur = triad_active_buses; cur != NULL; cur = cur->reg_next) {
    if (cur == target) {
      uint32_t rc = atomic_load_explicit(&cur->refcount, memory_order_acquire);
      while (rc > 0u) {
        if (atomic_compare_exchange_weak_explicit(&cur->refcount, &rc, rc + 1u, memory_order_acq_rel, memory_order_acquire)) {
          found = cur;
          break;
        }
      }
      break;
    }
  }
  triad_mutex_unlock(&triad_bus_reg_mu);
  return found;
}

static inline TRIAD_UNUSED void triad_trap_bus_release(TriadTrapBus *bus) {
  if (!bus) return;
  if (atomic_fetch_sub_explicit(&bus->refcount, 1u, memory_order_acq_rel) == 1u) {
    triad_mutex_lock(&triad_bus_reg_mu);
    triad_bus_unlink_locked(bus);
    triad_mutex_unlock(&triad_bus_reg_mu);
    if (triad_tls_trap_bus == bus) triad_tls_trap_bus = NULL;
    free(bus);
  }
}

static inline TRIAD_UNUSED void triad_trap_bus_publish(TriadTrapBus *bus, const TriadCtx *ctx) {
  if (!bus || !ctx || !ctx->trap_code) return;
  uint32_t expected = 0u;
  if (!atomic_compare_exchange_strong_explicit(&bus->state, &expected, 1u, memory_order_acq_rel, memory_order_relaxed)) {
    return; /* first-trap-wins */
  }
  bus->trap_code = ctx->trap_code;
  bus->trap_line = ctx->trap_line;
  bus->trap_col = ctx->trap_col;
  if (ctx->trap_file) snprintf(bus->trap_file, sizeof(bus->trap_file), "%s", ctx->trap_file);
  else bus->trap_file[0] = '\0';
  if (ctx->trap_msg) snprintf(bus->trap_msg, sizeof(bus->trap_msg), "%s", ctx->trap_msg);
  else snprintf(bus->trap_msg, sizeof(bus->trap_msg), "runtime trap");
  atomic_store_explicit(&bus->state, 2u, memory_order_release);
}

static TRIAD_UNUSED void triad_publish_external_trap_ctx(const struct TriadCtx *ctx) {
  if (ctx && ctx->trap_code) triad_tls_ext_trap_seq++;
  TriadTrapBus *bus = triad_tls_trap_bus;
  if (bus) {
    triad_trap_bus_publish(bus, ctx);
    return;
  }
  triad_mutex_lock(&triad_bus_reg_mu);
  for (TriadTrapBus *cur = triad_active_buses; cur != NULL; cur = cur->reg_next) {
    if (atomic_load_explicit(&cur->refcount, memory_order_acquire) > 0u) {
      triad_trap_bus_publish(cur, ctx);
      break;
    }
  }
  triad_mutex_unlock(&triad_bus_reg_mu);
}

#ifndef TRIAD_NUM_HANDLE_CLASSES
#define TRIAD_NUM_HANDLE_CLASSES 0u
#endif

typedef struct TriadNapiCtx {
  TriadCtx core;
  TriadTrapBus *trap_bus;
  uint32_t external_bus_retains;
  char ext_trap_file[512];
  char ext_trap_msg[256];
  napi_env env;
  napi_ref trap_fn_ref;
#if defined(TRIAD_MUTATE) && TRIAD_MUTATE
  napi_ref mut_timeout_fn_ref;
  napi_ref own_req_fn_ref;
#endif
  napi_ref ctor_refs[TRIAD_NUM_HANDLE_CLASSES ? TRIAD_NUM_HANDLE_CLASSES : 1u];
  bool env_tearing_down;
} TriadNapiCtx;

#ifndef TRIAD_NOINLINE
#if defined(__GNUC__) || defined(__clang__)
#define TRIAD_NOINLINE __attribute__((noinline))
#else
#define TRIAD_NOINLINE
#endif
#endif
#ifndef TRIAD_UNLIKELY
#if defined(__GNUC__) || defined(__clang__)
#define TRIAD_UNLIKELY(x) __builtin_expect(!!(x), 0)
#else
#define TRIAD_UNLIKELY(x) (x)
#endif
#endif

static TRIAD_NOINLINE TRIAD_UNUSED bool triad_napi_drain_trap_bus_slow(TriadNapiCtx *nctx) {
  TriadTrapBus *bus = nctx->trap_bus;
  uint32_t expected = 2u;
  if (atomic_compare_exchange_strong_explicit(&bus->state, &expected, 3u, memory_order_acq_rel, memory_order_relaxed)) {
    if (!nctx->core.trap_code) {
      nctx->core.trap_code = bus->trap_code;
      nctx->core.trap_line = bus->trap_line;
      nctx->core.trap_col = bus->trap_col;
      memcpy(nctx->ext_trap_file, bus->trap_file, sizeof(nctx->ext_trap_file));
      memcpy(nctx->ext_trap_msg, bus->trap_msg, sizeof(nctx->ext_trap_msg));
      nctx->core.trap_file = nctx->ext_trap_file[0] ? nctx->ext_trap_file : NULL;
      nctx->core.trap_msg = nctx->ext_trap_msg[0] ? nctx->ext_trap_msg : "runtime trap";
    }
    atomic_store_explicit(&bus->state, 0u, memory_order_release);
  }
  return nctx->core.trap_code != 0;
}

static inline TRIAD_UNUSED bool triad_napi_drain_trap_bus(TriadNapiCtx *nctx) {
  if (TRIAD_UNLIKELY(!nctx || !nctx->trap_bus)) return false;
  TriadTrapBus *bus = nctx->trap_bus;
  if (TRIAD_UNLIKELY(atomic_load_explicit(&bus->state, memory_order_acquire) == 2u)) {
    return triad_napi_drain_trap_bus_slow(nctx);
  }
  return TRIAD_UNLIKELY(nctx->core.trap_code != 0);
}

static TRIAD_UNUSED void triad_sync_ext_trap_seq_ctx(struct TriadCtx *ctx) {
  if (ctx) ctx->ext_trap_seq = triad_tls_ext_trap_seq;
}

static TRIAD_UNUSED void triad_poll_external_trap_ctx(struct TriadCtx *ctx) {
  if (!ctx || ctx->trap_code || ctx->unwinding > 0u) return;
  TriadNapiCtx *nctx = triad_tls_nctx;
  if (nctx && &nctx->core == ctx) {
    (void)triad_napi_drain_trap_bus(nctx);
    return;
  }
  TriadTrapBus *bus = triad_tls_trap_bus;
  if ((bus && atomic_load_explicit(&bus->state, memory_order_acquire) == 2u) ||
      triad_tls_ext_trap_seq != ctx->ext_trap_seq) {
    ctx->trap_code = 6;
    ctx->trap_line = 0;
    ctx->trap_col = 0;
    ctx->trap_msg = "external trap";
    ctx->trap_file = NULL;
  }
}

typedef struct TriadHandle {
  uint32_t kind;
  uint32_t class_id;
  uint32_t layout_id;
  uint32_t elem_size;
  uint32_t slice_offset;
  uint32_t slice_len;
  uint32_t epoch;
  uint32_t slice_epoch;
  uint32_t refcount;
  bool is_view;
  bool alive;
  size_t payload_size;
  int64_t owned_allocs;
  TriadNapiCtx *nctx;
  struct TriadHandle *root;
  void *payload_ptr;
  const char *label;
} TriadHandle;

typedef struct TriadPendingMove {
  TriadHandle *h;
  void *dst;
  size_t size;
} TriadPendingMove;

typedef struct TriadPendingMoves {
  TriadPendingMove *items;
  size_t len;
  size_t cap;
} TriadPendingMoves;

typedef struct TriadBorrowInfo {
  TriadHandle *root;
  const void *container_ptr;
  size_t container_bytes;
  const void *slice_ptr;
  size_t slice_bytes;
  bool is_mut;
  bool is_slice;
} TriadBorrowInfo;

static inline TRIAD_UNUSED void triad_napi_bump_epoch(uint32_t *ep) {
  if (++(*ep) == 0u) *ep = 1u;
}

static void triad_env_cleanup_hook(void *arg) {
  TriadNapiCtx *nctx = (TriadNapiCtx *)arg;
  if (nctx) nctx->env_tearing_down = true;
}

static void triad_nctx_release(napi_env env, TriadNapiCtx *nctx) {
  if (!nctx) return;
  if (--nctx->core.refcount == 0u) {
    if (env && !nctx->env_tearing_down) {
      napi_remove_env_cleanup_hook(env, triad_env_cleanup_hook, nctx);
      if (nctx->trap_fn_ref) napi_delete_reference(env, nctx->trap_fn_ref);
#if defined(TRIAD_MUTATE) && TRIAD_MUTATE
      if (nctx->mut_timeout_fn_ref) napi_delete_reference(env, nctx->mut_timeout_fn_ref);
      if (nctx->own_req_fn_ref) napi_delete_reference(env, nctx->own_req_fn_ref);
#endif
#if TRIAD_NUM_HANDLE_CLASSES > 0u
      for (uint32_t i = 0u; i < TRIAD_NUM_HANDLE_CLASSES; i++) {
        if (nctx->ctor_refs[i]) napi_delete_reference(env, nctx->ctor_refs[i]);
      }
#endif
    }
    if (triad_tls_nctx == nctx) triad_tls_nctx = NULL;
    if (nctx->trap_bus) {
      if (triad_tls_trap_bus == nctx->trap_bus) triad_tls_trap_bus = NULL;
      triad_trap_bus_release(nctx->trap_bus);
      nctx->trap_bus = NULL;
    }
    triad_ctx_destroy(&nctx->core);
    free(nctx);
  }
}

static void triad_nctx_finalize_cb(napi_env env, void *data, void *hint) {
  (void)hint;
  triad_nctx_release(env, (TriadNapiCtx *)data);
}

static inline TRIAD_UNUSED void triad_napi_dispose_root_handle(TriadHandle *h) {
  if (h->alive && !h->is_view) {
    h->alive = false;
    h->nctx->core.live_managed_handles -= h->owned_allocs;
    h->owned_allocs = 0;
    triad_napi_drop_by_layout_id(&h->nctx->core, h->layout_id, h->payload_ptr);
  }
}

static TRIAD_UNUSED void triad_handle_release(napi_env env, TriadHandle *h) {
  if (!h) return;
  if (--h->refcount == 0u) {
    if (h->is_view) {
      TriadHandle *root = h->root;
      free(h);
      triad_handle_release(env, root);
    } else {
      TriadNapiCtx *nctx = h->nctx;
      triad_napi_dispose_root_handle(h);
      free(h);
      triad_nctx_release(env, nctx);
    }
  }
}

static TRIAD_UNUSED void triad_handle_finalize(napi_env env, void *data, void *hint) {
  (void)hint;
  triad_handle_release(env, (TriadHandle *)data);
}

static TRIAD_UNUSED napi_value triad_napi_make_pos_obj(napi_env env, const char *file, int32_t line, int32_t col) {
  napi_value pos_obj, f_val, l_val, c_val;
  napi_create_object(env, &pos_obj);
  napi_create_string_utf8(env, file, NAPI_AUTO_LENGTH, &f_val);
  napi_create_int32(env, line, &l_val);
  napi_create_int32(env, col, &c_val);
  napi_set_named_property(env, pos_obj, "file", f_val);
  napi_set_named_property(env, pos_obj, "line", l_val);
  napi_set_named_property(env, pos_obj, "col", c_val);
  return pos_obj;
}

static TRIAD_UNUSED napi_value triad_napi_throw_trap(napi_env env, TriadNapiCtx *nctx) {
  bool is_pending = false;
  napi_is_exception_pending(env, &is_pending);
  if (is_pending) {
    triad_clear_trap(&nctx->core);
    return NULL;
  }
  int32_t code = nctx->core.trap_code ? nctx->core.trap_code : 6;
  int32_t line = nctx->core.trap_line;
  int32_t col = nctx->core.trap_col;
  const char *msg = nctx->core.trap_msg ? nctx->core.trap_msg : "runtime trap";
  const char *file = nctx->core.trap_file;
  char code_str[8];
  snprintf(code_str, sizeof(code_str), "T%03d", code);
  /* Copy message/file to stack before clearing trap (in case they point to caller stack) */
  char msg_copy[256];
  snprintf(msg_copy, sizeof(msg_copy), "%s", msg);
  char file_copy[512];
  if (file) snprintf(file_copy, sizeof(file_copy), "%s", file);
  else file_copy[0] = '\0';
  triad_clear_trap(&nctx->core);
#if defined(TRIAD_MUTATE) && TRIAD_MUTATE
  if (code == TRIAD_TRAP_MUT_TIMEOUT || code == TRIAD_TRAP_OWN_REQ) {
    napi_ref cb_ref = (code == TRIAD_TRAP_MUT_TIMEOUT) ? nctx->mut_timeout_fn_ref : nctx->own_req_fn_ref;
    if (cb_ref) {
      napi_value cb_fn = NULL;
      if (napi_get_reference_value(env, cb_ref, &cb_fn) == napi_ok && cb_fn) {
        napi_value argv[2];
        napi_create_string_utf8(env, msg_copy, NAPI_AUTO_LENGTH, &argv[0]);
        size_t argc = 1u;
        if (line > 0) { argv[1] = triad_napi_make_pos_obj(env, file_copy, line, col); argc = 2u; }
        napi_value undef, ignored;
        napi_get_undefined(env, &undef);
        napi_call_function(env, undef, cb_fn, argc, argv, &ignored);
        napi_is_exception_pending(env, &is_pending);
        if (is_pending) return NULL;
      }
    }
    napi_throw_error(env, code == TRIAD_TRAP_MUT_TIMEOUT ? "TRIAD_MUT_TIMEOUT" : "TRIAD_OWN_REQ", msg_copy);
    return NULL;
  }
#endif
  if (nctx->trap_fn_ref) {
    napi_value trap_fn = NULL;
    if (napi_get_reference_value(env, nctx->trap_fn_ref, &trap_fn) == napi_ok && trap_fn) {
      napi_value argv[3];
      napi_create_string_utf8(env, code_str, NAPI_AUTO_LENGTH, &argv[0]);
      napi_create_string_utf8(env, msg_copy, NAPI_AUTO_LENGTH, &argv[1]);
      size_t argc = 2u;
      if (line > 0) { argv[2] = triad_napi_make_pos_obj(env, file_copy, line, col); argc = 3u; }
      napi_value undef, ignored;
      napi_get_undefined(env, &undef);
      napi_call_function(env, undef, trap_fn, argc, argv, &ignored);
      napi_is_exception_pending(env, &is_pending);
      if (is_pending) return NULL;
    }
  }
  char buf[1024];
  if (line > 0) {
    snprintf(buf, sizeof(buf), "[%s] %s at %s:%d:%d", code_str, msg_copy, file_copy[0] ? file_copy : "<native>", line, col);
  } else {
    snprintf(buf, sizeof(buf), "[%s] %s", code_str, msg_copy);
  }
  napi_throw_error(env, code_str, buf);
  return NULL;
}

static TRIAD_UNUSED bool triad_napi_check_pending(napi_env env) {
  bool pending = false;
  napi_is_exception_pending(env, &pending);
  return pending;
}

static TRIAD_UNUSED napi_value triad_ctor_guard(napi_env env, napi_callback_info info) {
  size_t argc = 1u;
  napi_value argv[1];
  napi_value this_arg;
  napi_get_cb_info(env, info, &argc, argv, &this_arg, NULL);
  void *ext = NULL;
  if (argc != 1u || napi_get_value_external(env, argv[0], &ext) != napi_ok || ext != (void *)&TRIAD_CTOR_SENTINEL) {
    napi_throw_type_error(env, NULL, "Triad native handles cannot be constructed directly");
    return NULL;
  }
  return this_arg;
}

static inline TRIAD_UNUSED bool triad_napi_unwrap_handle(napi_env env, napi_value val, TriadHandle **out) {
  *out = NULL;
  napi_valuetype vt;
  if (TRIAD_UNLIKELY(napi_typeof(env, val, &vt) != napi_ok || vt != napi_object)) return false;
  bool tagged = false;
  if (TRIAD_UNLIKELY(napi_check_object_type_tag(env, val, &TRIAD_HANDLE_TAG, &tagged) != napi_ok || !tagged)) return false;
  void *raw = NULL;
  if (TRIAD_UNLIKELY(napi_unwrap(env, val, &raw) != napi_ok || !raw)) return false;
  *out = (TriadHandle *)raw;
  return true;
}

static TRIAD_UNUSED bool triad_napi_unwrap_arg_handle(
  napi_env env, TriadNapiCtx *nctx, bool has_arg, napi_value val, TriadHandle **out, const char *err_msg
) {
  if (!has_arg || !triad_napi_unwrap_handle(env, val, out)) {
    triad_set_trap(&nctx->core, 3, 0, 0, err_msg, NULL);
    return false;
  }
  return true;
}

static inline TRIAD_UNUSED bool triad_napi_handle_is_valid(const TriadHandle *h) {
  if (TRIAD_UNLIKELY(!h || !h->root || !h->root->alive)) return false;
  if (TRIAD_UNLIKELY(h->is_view && h->epoch != h->root->epoch)) return false;
  if (TRIAD_UNLIKELY(h->kind == TRIAD_HK_SLICE && h->slice_epoch != h->root->slice_epoch)) return false;
  return true;
}

static TRIAD_UNUSED TriadHandle *triad_napi_check_this(
  napi_env env, napi_value this_arg, uint32_t kind, uint32_t layout_id, uint32_t class_id
) {
  TriadHandle *h = NULL;
  if (!triad_napi_unwrap_handle(env, this_arg, &h) || h->kind != kind || h->layout_id != layout_id ||
      h->class_id != class_id) {
    napi_throw_type_error(env, NULL, "Invalid Triad handle receiver");
    return NULL;
  }
  return h;
}

static TRIAD_UNUSED napi_value triad_napi_wrap_handle(napi_env env, TriadNapiCtx *nctx, uint32_t class_id, TriadHandle *h) {
  napi_value ctor = NULL;
  if (napi_get_reference_value(env, nctx->ctor_refs[class_id], &ctor) != napi_ok || !ctor) {
    triad_handle_release(env, h);
    return NULL;
  }
  napi_value tok = NULL;
  if (napi_create_external(env, (void *)&TRIAD_CTOR_SENTINEL, NULL, NULL, &tok) != napi_ok) {
    triad_handle_release(env, h);
    return NULL;
  }
  napi_value obj = NULL;
  if (napi_new_instance(env, ctor, 1u, &tok, &obj) != napi_ok) {
    triad_handle_release(env, h);
    return NULL;
  }
  if (napi_type_tag_object(env, obj, &TRIAD_HANDLE_TAG) != napi_ok ||
      napi_wrap(env, obj, h, triad_handle_finalize, NULL, NULL) != napi_ok) {
    triad_handle_release(env, h);
    return NULL;
  }
  return obj;
}

static TRIAD_UNUSED TriadHandle *triad_napi_alloc_root_handle(
  TriadNapiCtx *nctx, uint32_t kind, uint32_t class_id, uint32_t layout_id, uint32_t elem_size, size_t payload_size, const void *src_val, const char *label
) {
  size_t hdr_aligned = (sizeof(TriadHandle) + 15u) & ~(size_t)15u;
  uint8_t *mem = (uint8_t *)calloc(1u, hdr_aligned + payload_size);
  if (!mem) return NULL;
  TriadHandle *h = (TriadHandle *)(void *)mem;
  h->kind = kind;
  h->class_id = class_id;
  h->layout_id = layout_id;
  h->elem_size = elem_size;
  h->epoch = 1u;
  h->slice_epoch = 1u;
  h->refcount = 1u;
  h->is_view = false;
  h->alive = true;
  h->payload_size = payload_size;
  h->nctx = nctx;
  h->root = h;
  h->payload_ptr = mem + hdr_aligned;
  h->label = label;
  nctx->core.refcount++;
  if (src_val) {
    memcpy(h->payload_ptr, src_val, payload_size);
    h->owned_allocs = triad_napi_count_allocs_by_layout_id(layout_id, h->payload_ptr);
    nctx->core.live_managed_handles += h->owned_allocs;
  }
  return h;
}

static TRIAD_UNUSED TriadHandle *triad_napi_alloc_view_handle(
  TriadHandle *parent, uint32_t kind, uint32_t class_id, uint32_t layout_id, uint32_t elem_size, void *payload_ptr, uint32_t slice_offset, uint32_t slice_len, const char *label
) {
  TriadHandle *vh = (TriadHandle *)calloc(1u, sizeof(TriadHandle));
  if (!vh) return NULL;
  vh->kind = kind;
  vh->class_id = class_id;
  vh->layout_id = layout_id;
  vh->elem_size = elem_size;
  vh->slice_offset = slice_offset;
  vh->slice_len = slice_len;
  vh->epoch = parent->root->epoch;
  vh->slice_epoch = parent->root->slice_epoch;
  vh->refcount = 1u;
  vh->is_view = true;
  vh->alive = true;
  vh->nctx = parent->nctx;
  vh->root = parent->root;
  vh->root->refcount++;
  vh->payload_ptr = payload_ptr;
  vh->label = label;
  return vh;
}

static TRIAD_UNUSED bool triad_napi_record_move(
  TriadNapiCtx *nctx, TriadPendingMoves *moves, TriadHandle *h, void *dst, size_t size
) {
  if (!moves) {
    triad_set_trap(&nctx->core, 8, 0, 0, "cannot move handle in this context", NULL);
    return false;
  }
  for (size_t i = 0u; i < moves->len; i++) {
    if (moves->items[i].h == h) {
      triad_set_trap(&nctx->core, 8, 0, 0, "handle moved more than once in single call", NULL);
      return false;
    }
  }
  if (moves->len >= moves->cap) {
    triad_set_trap(&nctx->core, 6, 0, 0, "pending move buffer overflow", NULL);
    return false;
  }
  moves->items[moves->len++] = (TriadPendingMove){ h, dst, size };
  return true;
}

static TRIAD_UNUSED void triad_napi_commit_moves(TriadNapiCtx *nctx, const TriadPendingMoves *moves) {
  for (size_t i = 0u; i < moves->len; i++) {
    TriadHandle *h = moves->items[i].h;
    memcpy(moves->items[i].dst, h->payload_ptr, moves->items[i].size);
    h->alive = false;
    nctx->core.live_managed_handles -= h->owned_allocs;
    h->owned_allocs = 0;
    if (h->payload_ptr && h->payload_size > 0u) {
      memset(h->payload_ptr, 0, h->payload_size);
    }
  }
}

static TRIAD_UNUSED bool triad_napi_validate_pending_moves(TriadNapiCtx *nctx, const TriadPendingMoves *moves) {
  for (size_t mi = 0u; mi < moves->len; mi++) {
    TriadHandle *mh = moves->items[mi].h;
    if (mh->is_view || !mh->alive) {
      triad_set_trap(&nctx->core, 8, 0, 0, "use of moved, disposed, or borrowed native handle", NULL);
      return false;
    }
  }
  return true;
}

static TRIAD_UNUSED bool triad_napi_validate_borrows_and_commit(
  TriadNapiCtx *nctx, const TriadBorrowInfo *borrows, size_t borrowed_count, TriadPendingMoves *moves
) {
  if (borrowed_count <= 1u && moves->len == 0u) return true;
  if (!triad_napi_validate_pending_moves(nctx, moves)) return false;
  for (size_t bi = 0u; bi < borrowed_count; bi++) {
    for (size_t mi = 0u; mi < moves->len; mi++) {
      if (borrows[bi].root == moves->items[mi].h) {
        triad_set_trap(&nctx->core, 8, 0, 0, "cannot borrow and move the same handle in one call", NULL);
        return false;
      }
    }
    for (size_t bj = bi + 1u; bj < borrowed_count; bj++) {
      if (!borrows[bi].is_mut && !borrows[bj].is_mut) continue;
      if (borrows[bi].root != borrows[bj].root) continue;
      if (borrows[bi].is_slice && borrows[bj].is_slice) {
        if (triad_ranges_overlap(borrows[bi].slice_ptr, borrows[bi].slice_bytes, borrows[bj].slice_ptr, borrows[bj].slice_bytes)) {
          triad_set_trap(&nctx->core, 13, 0, 0, "overlapping slice arguments", NULL);
          return false;
        }
      } else if (triad_ranges_overlap(borrows[bi].container_ptr, borrows[bi].container_bytes, borrows[bj].container_ptr, borrows[bj].container_bytes)) {
        triad_set_trap(&nctx->core, 8, 0, 0, "exclusive mutable borrow aliasing violation", NULL);
        return false;
      }
    }
  }
  triad_napi_commit_moves(nctx, moves);
  return true;
}

static TRIAD_UNUSED napi_value triad_napi_handle_dispose(napi_env env, napi_callback_info info) {
  napi_value this_arg;
  napi_get_cb_info(env, info, NULL, NULL, &this_arg, NULL);
  TriadHandle *h = NULL;
  if (!triad_napi_unwrap_handle(env, this_arg, &h)) {
    napi_throw_type_error(env, NULL, "Invalid Triad native handle");
    return NULL;
  }
  if (h->is_view) {
    triad_set_trap(&h->nctx->core, 8, 0, 0, "cannot dispose parent-bound view", NULL);
    return triad_napi_throw_trap(env, h->nctx);
  }
  triad_napi_dispose_root_handle(h);
  napi_value undef; napi_get_undefined(env, &undef); return undef;
}

static TRIAD_UNUSED napi_value triad_napi_handle_to_string(napi_env env, napi_callback_info info) {
  napi_value this_arg;
  napi_get_cb_info(env, info, NULL, NULL, &this_arg, NULL);
  TriadHandle *h = NULL;
  if (!triad_napi_unwrap_handle(env, this_arg, &h)) {
    napi_value s; napi_create_string_utf8(env, "[TriadHandle]", NAPI_AUTO_LENGTH, &s); return s;
  }
  char buf[96];
  bool valid = triad_napi_handle_is_valid(h);
  snprintf(buf, sizeof(buf), "[%s%s]", h->label ? h->label : "TriadHandle", valid ? "" : "(disposed)");
  napi_value s; napi_create_string_utf8(env, buf, NAPI_AUTO_LENGTH, &s); return s;
}

/* ---- Checked primitive boundary unmarshalers & shared UTF-8 helpers (T003) ---- */
static inline TRIAD_UNUSED bool triad_napi_get_double_int(napi_env env, TriadNapiCtx *nctx, napi_value v, double min_v, double max_v, double *out) {
  double d = 0.0;
  if (TRIAD_UNLIKELY(napi_get_value_double(env, v, &d) != napi_ok)) {
    triad_set_trap(&nctx->core, 3, 0, 0, "expected number for integer boundary value", NULL);
    return false;
  }
  if (TRIAD_UNLIKELY(!isfinite(d) || trunc(d) != d || d < min_v || d > max_v)) {
    triad_set_trap(&nctx->core, 3, 0, 0, "integer boundary value out of range or non-integer", NULL);
    return false;
  }
  *out = d;
  return true;
}

static inline TRIAD_UNUSED bool triad_napi_get_i64(napi_env env, TriadNapiCtx *nctx, napi_value v, int64_t *out) {
  bool lossless = false;
  if (TRIAD_UNLIKELY(napi_get_value_bigint_int64(env, v, out, &lossless) != napi_ok)) {
    triad_set_trap(&nctx->core, 3, 0, 0, "expected bigint for i64 boundary value", NULL);
    return false;
  }
  if (TRIAD_UNLIKELY(!lossless)) {
    triad_set_trap(&nctx->core, 3, 0, 0, "bigint value out of i64 range", NULL);
    return false;
  }
  return true;
}

static inline TRIAD_UNUSED bool triad_napi_get_u64(napi_env env, TriadNapiCtx *nctx, napi_value v, uint64_t *out) {
  bool lossless = false;
  if (TRIAD_UNLIKELY(napi_get_value_bigint_uint64(env, v, out, &lossless) != napi_ok)) {
    triad_set_trap(&nctx->core, 3, 0, 0, "expected bigint for u64 boundary value", NULL);
    return false;
  }
  if (TRIAD_UNLIKELY(!lossless)) {
    triad_set_trap(&nctx->core, 3, 0, 0, "bigint value out of u64 range", NULL);
    return false;
  }
  return true;
}

static inline TRIAD_UNUSED bool triad_napi_get_f64(napi_env env, TriadNapiCtx *nctx, napi_value v, double *out) {
  if (TRIAD_UNLIKELY(napi_get_value_double(env, v, out) != napi_ok)) {
    triad_set_trap(&nctx->core, 3, 0, 0, "expected number for float boundary value", NULL);
    return false;
  }
  return true;
}

static inline TRIAD_UNUSED bool triad_napi_get_bool(napi_env env, TriadNapiCtx *nctx, napi_value v, bool *out) {
  if (TRIAD_UNLIKELY(napi_get_value_bool(env, v, out) != napi_ok)) {
    triad_set_trap(&nctx->core, 3, 0, 0, "expected boolean boundary value", NULL);
    return false;
  }
  return true;
}

static inline TRIAD_UNUSED bool triad_napi_get_u32(napi_env env, TriadNapiCtx *nctx, napi_value v, uint32_t *out) {
  double d = 0.0;
  if (TRIAD_UNLIKELY(!triad_napi_get_double_int(env, nctx, v, 0.0, 4294967295.0, &d))) return false;
  *out = (uint32_t)d;
  return true;
}

static TRIAD_UNUSED bool triad_napi_is_plain_object(napi_env env, napi_value v) {
  napi_valuetype vt;
  return napi_typeof(env, v, &vt) == napi_ok && vt == napi_object;
}

static TRIAD_UNUSED bool triad_napi_read_utf8_bounded(
  napi_env env, TriadNapiCtx *nctx, napi_value v, char *buf, size_t buf_cap, size_t *out_len,
  int32_t long_trap_code, const char *type_msg, const char *long_msg
) {
  size_t need = 0u;
  if (napi_get_value_string_utf8(env, v, NULL, 0u, &need) != napi_ok) {
    triad_set_trap(&nctx->core, 3, 0, 0, type_msg, NULL);
    return false;
  }
  if (need >= buf_cap) {
    triad_set_trap(&nctx->core, long_trap_code, 0, 0, long_msg, NULL);
    return false;
  }
  if (napi_get_value_string_utf8(env, v, buf, buf_cap, out_len) != napi_ok) {
    triad_set_trap(&nctx->core, 3, 0, 0, type_msg, NULL);
    return false;
  }
  return true;
}

static TRIAD_UNUSED bool triad_napi_match_str_table(
  napi_env env, TriadNapiCtx *nctx, napi_value v, const char *const *strs, const size_t *lens, size_t count, size_t max_len, uint32_t *out_idx
) {
  size_t slen = 0u;
  if (TRIAD_UNLIKELY(napi_get_value_string_utf8(env, v, NULL, 0u, &slen) != napi_ok)) {
    triad_set_trap(&nctx->core, 3, 0, 0, "expected string literal value", NULL);
    return false;
  }
  if (TRIAD_UNLIKELY(slen > max_len)) {
    triad_set_trap(&nctx->core, 3, 0, 0, "unexpected string literal value", NULL);
    return false;
  }
  char stack_buf[64];
  char *buf = stack_buf;
  bool heap = false;
  if (TRIAD_UNLIKELY(slen >= sizeof(stack_buf))) {
    buf = (char *)malloc(slen + 1u);
    if (!buf) { triad_set_trap(&nctx->core, 6, 0, 0, "out of memory", NULL); return false; }
    heap = true;
  }
  size_t copied = 0u;
  if (TRIAD_UNLIKELY(napi_get_value_string_utf8(env, v, buf, slen + 1u, &copied) != napi_ok)) {
    if (heap) free(buf);
    return false;
  }
  for (size_t i = 0u; i < count; i++) {
    if (copied == lens[i] && (lens[i] == 0u || memcmp(buf, strs[i], lens[i]) == 0)) {
      if (heap) free(buf);
      *out_idx = (uint32_t)i;
      return true;
    }
  }
  if (heap) free(buf);
  triad_set_trap(&nctx->core, 3, 0, 0, "unexpected string literal value", NULL);
  return false;
}

static TRIAD_UNUSED bool triad_napi_array_push(napi_env env, napi_value arr, napi_value item) {
  bool is_arr = false;
  if (!arr || napi_is_array(env, arr, &is_arr) != napi_ok || !is_arr) return true;
  uint32_t len = 0u;
  if (napi_get_array_length(env, arr, &len) != napi_ok) return false;
  if (napi_set_element(env, arr, len, item) != napi_ok) return false;
  uint32_t new_len = 0u;
  if (napi_get_array_length(env, arr, &new_len) != napi_ok || new_len <= len) {
    napi_throw_type_error(env, NULL, "failed to append ArrayBuffer to transferList");
    return false;
  }
  return true;
}

static TRIAD_UNUSED bool triad_napi_get_ab_bytes(napi_env env, TriadNapiCtx *nctx, napi_value v, void **out_data, size_t *out_len) {
  bool is_ab = false;
  if (napi_is_arraybuffer(env, v, &is_ab) != napi_ok || !is_ab) {
    triad_set_trap(&nctx->core, 3, 0, 0, "expected ArrayBuffer in transferred handle payload", NULL);
    return false;
  }
  if (napi_get_arraybuffer_info(env, v, out_data, out_len) != napi_ok) return false;
  return true;
}

static TRIAD_UNUSED bool triad_napi_get_uint8_array(
  napi_env env, TriadNapiCtx *nctx, napi_value v, const uint8_t **out_data, size_t *out_len
) {
  bool is_ta = false;
  if (napi_is_typedarray(env, v, &is_ta) != napi_ok || !is_ta) {
    triad_set_trap(&nctx->core, 3, 0, 0, "expected Uint8Array", NULL);
    return false;
  }
  napi_typedarray_type ta_type;
  size_t ta_len = 0u;
  void *ta_data = NULL;
  if (napi_get_typedarray_info(env, v, &ta_type, &ta_len, &ta_data, NULL, NULL) != napi_ok || ta_type != napi_uint8_array || (ta_len > 0u && !ta_data)) {
    triad_set_trap(&nctx->core, 3, 0, 0, "expected Uint8Array", NULL);
    return false;
  }
  *out_data = (const uint8_t *)ta_data;
  *out_len = ta_len;
  return true;
}

static TRIAD_UNUSED bool triad_napi_marshal_tagged_fields(
  napi_env env, const char *tag_prop, const char *const *u32_names, const uint32_t *u32_vals, size_t u32_count,
  bool has_u64_gen, uint64_t u64_gen, napi_value *out
) {
  napi_value obj = NULL, tv = NULL;
  if (napi_create_object(env, &obj) != napi_ok || napi_get_boolean(env, true, &tv) != napi_ok) return false;
  napi_property_descriptor props[8];
  props[0] = (napi_property_descriptor){ tag_prop, NULL, NULL, NULL, NULL, tv, napi_default_jsproperty, NULL };
  size_t n = 1u;
  for (size_t i = 0u; i < u32_count; i++) {
    napi_value fv = NULL;
    if (napi_create_uint32(env, u32_vals[i], &fv) != napi_ok) return false;
    props[n++] = (napi_property_descriptor){ u32_names[i], NULL, NULL, NULL, NULL, fv, napi_default_jsproperty, NULL };
  }
  if (has_u64_gen) {
    napi_value gv = NULL;
    if (napi_create_bigint_uint64(env, u64_gen, &gv) != napi_ok) return false;
    props[n++] = (napi_property_descriptor){ "gen", NULL, NULL, NULL, NULL, gv, napi_default_jsproperty, NULL };
  }
  if (napi_define_properties(env, obj, n, props) != napi_ok) return false;
  *out = obj;
  return true;
}

static TRIAD_UNUSED bool triad_napi_unmarshal_tagged_fields(
  napi_env env, TriadNapiCtx *nctx, napi_value js_val, const char *type_err,
  const char *const *u32_names, uint32_t *const *u32_outs, size_t u32_count, uint64_t *u64_gen_out
) {
  if (!triad_napi_is_plain_object(env, js_val)) {
    triad_set_trap(&nctx->core, 3, 0, 0, type_err, NULL);
    return false;
  }
  napi_value vals[5];
  napi_value v_gen = NULL;
  for (size_t i = 0u; i < u32_count; i++) {
    if (napi_get_named_property(env, js_val, u32_names[i], &vals[i]) != napi_ok || triad_napi_check_pending(env)) return false;
  }
  if (u64_gen_out && (napi_get_named_property(env, js_val, "gen", &v_gen) != napi_ok || triad_napi_check_pending(env))) return false;
  for (size_t i = 0u; i < u32_count; i++) {
    if (!triad_napi_get_u32(env, nctx, vals[i], u32_outs[i])) return false;
  }
  return !u64_gen_out || triad_napi_get_u64(env, nctx, v_gen, u64_gen_out);
}

static TRIAD_UNUSED bool triad_napi_pack_buf_handle(
  napi_env env, napi_value transfer_arr, const char *kind, const char *class_key,
  const void *src, size_t nbytes, const char *const *fnames, const uint32_t *fvals, size_t fcount,
  napi_value *out_tok
) {
  void *ab_data = NULL; napi_value ab = NULL, obj = NULL, tv = NULL, kv = NULL, ckv = NULL;
  if (napi_create_arraybuffer(env, nbytes, &ab_data, &ab) != napi_ok) return false;
  if (nbytes > 0u && src) memcpy(ab_data, src, nbytes);
  if (napi_create_object(env, &obj) != napi_ok ||
      napi_get_boolean(env, true, &tv) != napi_ok ||
      napi_create_string_utf8(env, kind, NAPI_AUTO_LENGTH, &kv) != napi_ok ||
      napi_create_string_utf8(env, class_key, NAPI_AUTO_LENGTH, &ckv) != napi_ok) return false;
  napi_property_descriptor props[10];
  props[0] = (napi_property_descriptor){ "__triadPackedHandle", NULL, NULL, NULL, NULL, tv, napi_default_jsproperty, NULL };
  props[1] = (napi_property_descriptor){ "kind", NULL, NULL, NULL, NULL, kv, napi_default_jsproperty, NULL };
  props[2] = (napi_property_descriptor){ "classKey", NULL, NULL, NULL, NULL, ckv, napi_default_jsproperty, NULL };
  size_t n = 3u;
  for (size_t i = 0u; i < fcount; i++) {
    napi_value fv = NULL;
    if (napi_create_uint32(env, fvals[i], &fv) != napi_ok) return false;
    props[n++] = (napi_property_descriptor){ fnames[i], NULL, NULL, NULL, NULL, fv, napi_default_jsproperty, NULL };
  }
  props[n++] = (napi_property_descriptor){ "buf", NULL, NULL, NULL, NULL, ab, napi_default_jsproperty, NULL };
  if (napi_define_properties(env, obj, n, props) != napi_ok) return false;
  if (!triad_napi_array_push(env, transfer_arr, ab)) return false;
  *out_tok = obj;
  return true;
}

static TRIAD_UNUSED bool triad_napi_unpack_buf_handle(
  napi_env env, TriadNapiCtx *nctx, napi_value tok,
  const char *const *fnames, uint32_t *fvals, size_t fcount,
  void **out_data, size_t *out_len
) {
  napi_value vals[6];
  napi_value v_buf = NULL;
  for (size_t i = 0u; i < fcount; i++) {
    if (napi_get_named_property(env, tok, fnames[i], &vals[i]) != napi_ok) return false;
  }
  if (napi_get_named_property(env, tok, "buf", &v_buf) != napi_ok) return false;
  for (size_t i = 0u; i < fcount; i++) {
    if (!triad_napi_get_u32(env, nctx, vals[i], &fvals[i])) return false;
  }
  return triad_napi_get_ab_bytes(env, nctx, v_buf, out_data, out_len);
}

#if defined(TRIAD_HAS_RING) && TRIAD_HAS_RING
typedef struct TriadPackedRingItem {
  TriadRing *ring;
  bool is_tx;
} TriadPackedRingItem;
typedef struct TriadPackedRingList {
  TriadPackedRingItem *items;
  size_t len;
  size_t cap;
} TriadPackedRingList;
static TRIAD_UNUSED bool triad_packed_ring_list_push(TriadPackedRingList *list, TriadRing *r, bool is_tx) {
  if (list->len == list->cap) {
    size_t ncap = list->cap ? list->cap * 2u : 4u;
    TriadPackedRingItem *ni = (TriadPackedRingItem *)realloc(list->items, ncap * sizeof(TriadPackedRingItem));
    if (!ni) return false;
    list->items = ni;
    list->cap = ncap;
  }
  list->items[list->len++] = (TriadPackedRingItem){ r, is_tx };
  return true;
}
static TRIAD_UNUSED void triad_packed_ring_list_reclaim(TriadPackedRingList *list) {
  for (size_t i = 0u; i < list->len; i++) triad_ring_reclaim_packed_raw((uint64_t)(uintptr_t)list->items[i].ring, list->items[i].is_tx);
  free(list->items);
  list->items = NULL; list->len = 0u; list->cap = 0u;
}
static TRIAD_UNUSED void triad_packed_ring_list_free(TriadPackedRingList *list) {
  free(list->items);
  list->items = NULL; list->len = 0u; list->cap = 0u;
}
#else
typedef struct TriadPackedRingList { int _unused; } TriadPackedRingList;
static inline TRIAD_UNUSED void triad_packed_ring_list_reclaim(TriadPackedRingList *list) { (void)list; }
static inline TRIAD_UNUSED void triad_packed_ring_list_free(TriadPackedRingList *list) { (void)list; }
#endif

static TRIAD_UNUSED bool triad_napi_attach_cb(napi_env env, napi_value obj, const char *utf8name, napi_value sym, const char *debug_name, napi_callback cb, napi_property_attributes attrs, TriadNapiCtx *nctx) {
  napi_value fn = NULL;
  if (napi_create_function(env, debug_name, NAPI_AUTO_LENGTH, cb, nctx, &fn) != napi_ok) return false;
  nctx->core.refcount++;
  if (napi_add_finalizer(env, fn, nctx, triad_nctx_finalize_cb, NULL, NULL) != napi_ok) {
    triad_nctx_release(env, nctx);
    return false;
  }
  napi_property_descriptor desc = { utf8name, sym, NULL, NULL, NULL, fn, attrs, NULL };
  return napi_define_properties(env, obj, 1u, &desc) == napi_ok;
}

static inline TRIAD_UNUSED bool triad_napi_attach_fn(napi_env env, napi_value obj, const char *name, napi_callback cb, TriadNapiCtx *nctx) {
  return triad_napi_attach_cb(env, obj, name, NULL, name, cb, napi_default_jsproperty, nctx);
}

static inline TRIAD_UNUSED bool triad_napi_attach_sym_fn(napi_env env, napi_value obj, napi_value sym, const char *debug_name, napi_callback cb, TriadNapiCtx *nctx) {
  return triad_napi_attach_cb(env, obj, NULL, sym, debug_name, cb, napi_default, nctx);
}

#if defined(TRIAD_HAS_RT_BOX) && TRIAD_HAS_RT_BOX
/* ---- Shared RT Audio Box Base Runtime (rtAudioKernel<S>) ---- */
typedef void (*triad_rt_render_fn)(void *raw_box, float *out, uint32_t samples, uint32_t frames);
typedef void (*triad_rt_drop_fn)(TriadCtx *ctx, void *state);
typedef struct TriadRtBoxBase {
  uint64_t magic0;
  uint64_t magic1;
  TriadNapiCtx *nctx;
  TriadTrapBus *trap_bus;
  _Atomic uint32_t rt_state; /* bit 0 = alive, bit 1 = in_render */
  _Atomic bool trapped;
  int64_t owned_allocs;
  triad_rt_render_fn render_fn;
  triad_rt_drop_fn drop_fn;
  void *state_ptr;
} TriadRtBoxBase;

typedef struct TriadRtKernelDesc {
  const char *id;
  size_t id_len;
  uint64_t magic0;
  uint64_t magic1;
  triad_rt_render_fn render_c;
  napi_callback init_cb;
} TriadRtKernelDesc;

static TRIAD_UNUSED void triad_rt_box_release_state(TriadRtBoxBase *box) {
  if (!box) return;
  uint32_t prev = atomic_fetch_and_explicit(&box->rt_state, ~1u, memory_order_acq_rel);
  if ((prev & 1u) == 0u) return;
  while ((atomic_load_explicit(&box->rt_state, memory_order_acquire) & 2u) != 0u) {
#if defined(__linux__) || defined(__APPLE__)
    sched_yield();
#elif defined(_WIN32)
    SwitchToThread();
#endif
  }
  if (box->owned_allocs != 0) {
    box->nctx->core.live_managed_handles -= box->owned_allocs;
    box->owned_allocs = 0;
  }
  if (box->drop_fn && box->state_ptr) {
    box->drop_fn(&box->nctx->core, box->state_ptr);
  }
  if (box->trap_bus) {
    triad_trap_bus_release(box->trap_bus);
    box->trap_bus = NULL;
  }
}

static TRIAD_UNUSED void triad_rt_box_destroy(napi_env env, TriadRtBoxBase *box) {
  if (!box) return;
  triad_rt_box_release_state(box);
  TriadNapiCtx *nctx = box->nctx;
  box->nctx = NULL;
  free(box);
  if (nctx) triad_nctx_release(env, nctx);
}

static TRIAD_UNUSED void triad_rt_box_finalize(napi_env env, void *data, void *hint) {
  (void)hint;
  triad_rt_box_destroy(env, (TriadRtBoxBase *)data);
}

static TRIAD_UNUSED bool triad_rt_render_enter(TriadRtBoxBase *box, float *out, uint32_t samples, TriadCtx *local_ctx) {
  if (!box) {
    if (out && samples > 0u) memset(out, 0, (size_t)samples * sizeof(float));
    return false;
  }
  uint32_t expected = 1u;
  if (!atomic_compare_exchange_strong_explicit(&box->rt_state, &expected, 3u, memory_order_acq_rel, memory_order_acquire)) {
    if (out && samples > 0u) memset(out, 0, (size_t)samples * sizeof(float));
    return false;
  }
  if (atomic_load_explicit(&box->trapped, memory_order_acquire)) {
    if (out && samples > 0u) memset(out, 0, (size_t)samples * sizeof(float));
    atomic_fetch_and_explicit(&box->rt_state, ~2u, memory_order_release);
    return false;
  }
  if (!out && samples > 0u) {
    atomic_fetch_and_explicit(&box->rt_state, ~2u, memory_order_release);
    return false;
  }
  triad_ctx_init(local_ctx);
  local_ctx->budget_forbid_alloc = true;
  TRIAD_SYNC_EXT_TRAP_SEQ(local_ctx);
  return true;
}

static TRIAD_UNUSED void triad_rt_render_exit(TriadRtBoxBase *box, float *out, uint32_t samples, const TriadCtx *local_ctx) {
  if (local_ctx->trap_code != 0) {
    atomic_store_explicit(&box->trapped, true, memory_order_release);
    if (out && samples > 0u) memset(out, 0, (size_t)samples * sizeof(float));
    if (box->trap_bus) triad_trap_bus_publish(box->trap_bus, local_ctx);
  }
  atomic_fetch_and_explicit(&box->rt_state, ~2u, memory_order_release);
}

static TRIAD_UNUSED bool triad_rt_unwrap_box(napi_env env, napi_value val, uint64_t m0, uint64_t m1, TriadRtBoxBase **out) {
  napi_valuetype vt;
  if (napi_typeof(env, val, &vt) != napi_ok || vt != napi_object) return false;
  bool tagged = false;
  if (napi_check_object_type_tag(env, val, &TRIAD_RT_BOX_TAG, &tagged) != napi_ok || !tagged) return false;
  void *raw = NULL;
  if (napi_unwrap(env, val, &raw) != napi_ok || !raw) return false;
  TriadRtBoxBase *box = (TriadRtBoxBase *)raw;
  if (box->magic0 != m0 || box->magic1 != m1) return false;
  *out = box;
  return true;
}

static TRIAD_UNUSED napi_value triad_rt_render_common(napi_env env, TriadNapiCtx *nctx, TriadRtBoxBase *box, napi_value out_arg, napi_value frames_arg) {
  if (triad_napi_drain_trap_bus(nctx)) return triad_napi_throw_trap(env, nctx);
  napi_value undef; napi_get_undefined(env, &undef);
  if ((atomic_load_explicit(&box->rt_state, memory_order_acquire) & 1u) == 0u || box->nctx != nctx) {
    triad_set_trap(&nctx->core, 8, 0, 0, "use of freed or foreign RtAudioBox", NULL);
    return triad_napi_throw_trap(env, nctx);
  }
  bool is_ta = false;
  if (napi_is_typedarray(env, out_arg, &is_ta) != napi_ok || !is_ta) {
    triad_set_trap(&nctx->core, 3, 0, 0, "expected Float32Array for RT audio output", NULL);
    return triad_napi_throw_trap(env, nctx);
  }
  napi_typedarray_type ta_type;
  size_t ta_len = 0u;
  void *ta_data = NULL;
  if (napi_get_typedarray_info(env, out_arg, &ta_type, &ta_len, &ta_data, NULL, NULL) != napi_ok || ta_type != napi_float32_array) {
    triad_set_trap(&nctx->core, 3, 0, 0, "expected Float32Array for RT audio output", NULL);
    return triad_napi_throw_trap(env, nctx);
  }
  if (ta_len > (size_t)UINT32_MAX) {
    triad_set_trap(&nctx->core, 3, 0, 0, "Float32Array length exceeds u32", NULL);
    return triad_napi_throw_trap(env, nctx);
  }
  uint32_t frames = 0u;
  if (!triad_napi_get_u32(env, nctx, frames_arg, &frames)) return triad_napi_throw_trap(env, nctx);
  box->render_fn(box, (float *)ta_data, (uint32_t)ta_len, frames);
  if (triad_napi_drain_trap_bus(nctx)) return triad_napi_throw_trap(env, nctx);
  return undef;
}

static TRIAD_UNUSED napi_value triad_rt_box_get_ptr_impl(napi_env env, napi_callback_info info, uint64_t m0, uint64_t m1) {
  napi_value this_arg = NULL;
  napi_get_cb_info(env, info, NULL, NULL, &this_arg, NULL);
  TriadRtBoxBase *box = NULL;
  uint64_t addr = (triad_rt_unwrap_box(env, this_arg, m0, m1, &box) && (atomic_load_explicit(&box->rt_state, memory_order_acquire) & 1u) != 0u) ? (uint64_t)(uintptr_t)box : 0ULL;
  napi_value out; napi_create_bigint_uint64(env, addr, &out); return out;
}

static TRIAD_UNUSED napi_value triad_rt_box_render_m_impl(napi_env env, napi_callback_info info, uint64_t m0, uint64_t m1) {
  size_t argc = 2u; napi_value argv[2]; napi_value this_arg = NULL; void *raw = NULL;
  napi_get_cb_info(env, info, &argc, argv, &this_arg, &raw);
  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;
  napi_value undef; napi_get_undefined(env, &undef);
  TriadRtBoxBase *box = NULL;
  if (!triad_rt_unwrap_box(env, this_arg, m0, m1, &box)) {
    triad_set_trap(&nctx->core, 3, 0, 0, "expected RtAudioBox", NULL);
    return triad_napi_throw_trap(env, nctx);
  }
  return triad_rt_render_common(env, nctx, box, argc > 0u ? argv[0] : undef, argc > 1u ? argv[1] : undef);
}

static TRIAD_UNUSED napi_value triad_rt_box_free_m_impl(napi_env env, napi_callback_info info, uint64_t m0, uint64_t m1) {
  napi_value this_arg = NULL; void *raw = NULL;
  napi_get_cb_info(env, info, NULL, NULL, &this_arg, &raw);
  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;
  TriadRtBoxBase *box = NULL;
  if (!triad_rt_unwrap_box(env, this_arg, m0, m1, &box)) {
    triad_set_trap(&nctx->core, 3, 0, 0, "expected RtAudioBox", NULL);
    return triad_napi_throw_trap(env, nctx);
  }
  triad_rt_box_release_state(box);
  napi_value undef; napi_get_undefined(env, &undef); return undef;
}

static TRIAD_UNUSED napi_value triad_rt_wrap_box_obj(
  napi_env env, TriadNapiCtx *nctx, TriadRtBoxBase *box,
  napi_callback get_ptr_cb, napi_callback get_raddr_cb, napi_callback render_cb, napi_callback free_cb
) {
  napi_value obj = NULL, global_obj = NULL, sym_ctor = NULL, dispose_sym = NULL, handle_sym = NULL, true_val = NULL;
  if (napi_create_object(env, &obj) != napi_ok ||
      napi_get_boolean(env, true, &true_val) != napi_ok ||
      node_api_symbol_for(env, "triad.nativeHandle", 18u, &handle_sym) != napi_ok ||
      napi_get_global(env, &global_obj) != napi_ok ||
      napi_get_named_property(env, global_obj, "Symbol", &sym_ctor) != napi_ok ||
      napi_get_named_property(env, sym_ctor, "dispose", &dispose_sym) != napi_ok ||
      napi_type_tag_object(env, obj, &TRIAD_RT_BOX_TAG) != napi_ok ||
      napi_wrap(env, obj, box, triad_rt_box_finalize, NULL, NULL) != napi_ok) {
    triad_rt_box_destroy(env, box);
    return NULL;
  }
  napi_property_descriptor bprops[3] = {
    { "boxPtr", NULL, NULL, get_ptr_cb, NULL, NULL, napi_enumerable, NULL },
    { "renderCAddr", NULL, NULL, get_raddr_cb, NULL, NULL, napi_enumerable, NULL },
    { NULL, handle_sym, NULL, NULL, NULL, true_val, napi_default, NULL },
  };
  if (napi_define_properties(env, obj, 3u, bprops) != napi_ok) return NULL;
  if (!triad_napi_attach_cb(env, obj, "render", NULL, "render", render_cb, napi_default_method, nctx)) return NULL;
  if (!triad_napi_attach_cb(env, obj, "dispose", NULL, "dispose", free_cb, napi_default_method, nctx)) return NULL;
  if (!triad_napi_attach_cb(env, obj, NULL, dispose_sym, "dispose", free_cb, napi_default_method, nctx)) return NULL;
  return obj;
}
#endif

/* @TRIAD_NAPI_TAIL@ */
static napi_value triad_napi_owns_handle(napi_env env, napi_callback_info info) {
  size_t argc = 1u; napi_value argv[1]; void *raw = NULL;
  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);
  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;
  TriadHandle *h = NULL;
  bool owned = (argc >= 1u && triad_napi_unwrap_handle(env, argv[0], &h) && h->nctx == nctx);
  napi_value out = NULL;
  napi_get_boolean(env, owned, &out);
  return out;
}

static napi_value triad_napi_pack_handle(napi_env env, napi_callback_info info) {
  size_t argc = 2u; napi_value argv[2]; void *raw = NULL;
  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);
  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;
  TriadHandle *h = NULL;
  if (!triad_napi_unwrap_arg_handle(env, nctx, argc >= 1u, argv[0], &h, "expected native handle to pack")) {
    return triad_napi_throw_trap(env, nctx);
  }
  if (h->nctx != nctx || h->is_view || !h->alive) {
    triad_set_trap(&nctx->core, 8, 0, 0, "use of moved, borrowed, or disposed handle on transfer", NULL);
    return triad_napi_throw_trap(env, nctx);
  }
  if (!triad_napi_is_send_class(h->class_id)) {
    triad_set_trap(&nctx->core, 3, 0, 0, "handle type is not Send and cannot be transferred", NULL);
    return triad_napi_throw_trap(env, nctx);
  }
  /* Detach handle before running JS transferList callbacks so reentrant .dispose()/move cannot corrupt payload mid-pack. */
  h->alive = false;
  nctx->core.live_managed_handles -= h->owned_allocs;
  h->owned_allocs = 0;
  triad_napi_bump_epoch(&h->epoch);
  triad_napi_bump_epoch(&h->slice_epoch);
  h->refcount++;
  TriadPackedRingList packed_rings = {0};
  napi_value tok = NULL;
  if (!triad_napi_pack_payload(env, nctx, h->class_id, h->payload_ptr, argc >= 2u ? argv[1] : NULL, &packed_rings, &tok)) {
    triad_packed_ring_list_reclaim(&packed_rings);
    triad_napi_drop_by_layout_id(&nctx->core, h->layout_id, h->payload_ptr);
    triad_handle_release(env, h);
    return triad_napi_throw_trap(env, nctx);
  }
  triad_packed_ring_list_free(&packed_rings);
  triad_handle_release(env, h);
  return tok;
}

static napi_value triad_napi_reclaim_ring_token(napi_env env, napi_callback_info info) {
  size_t argc = 1u; napi_value argv[1]; void *raw = NULL;
  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);
  (void)raw;
  napi_value undef; napi_get_undefined(env, &undef);
#if defined(TRIAD_HAS_RING) && TRIAD_HAS_RING
  if (argc >= 1u && triad_napi_is_plain_object(env, argv[0])) {
    napi_value v_ptr = NULL, v_kind = NULL;
    if (napi_get_named_property(env, argv[0], "ptr", &v_ptr) != napi_ok || triad_napi_check_pending(env)) {
      return triad_napi_check_pending(env) ? NULL : undef;
    }
    if (napi_get_named_property(env, argv[0], "kind", &v_kind) != napi_ok || triad_napi_check_pending(env)) {
      return triad_napi_check_pending(env) ? NULL : undef;
    }
    napi_valuetype vt, kt;
    if (napi_typeof(env, v_ptr, &vt) == napi_ok && vt == napi_bigint &&
        napi_typeof(env, v_kind, &kt) == napi_ok && kt == napi_string) {
      char kbuf[16]; size_t klen = 0u;
      uint64_t ptr_u64 = 0ULL; bool lossless = false;
      if (napi_get_value_string_utf8(env, v_kind, kbuf, sizeof(kbuf), &klen) == napi_ok &&
          napi_get_value_bigint_uint64(env, v_ptr, &ptr_u64, &lossless) == napi_ok && lossless && ptr_u64 != 0ULL) {
        bool is_tx = (strcmp(kbuf, "ringTx") == 0);
        bool is_rx = (strcmp(kbuf, "ringRx") == 0);
        if ((is_tx || is_rx) && triad_ring_reclaim_packed_raw(ptr_u64, is_tx)) {
          napi_value zero_bi = NULL;
          if (napi_create_bigint_uint64(env, 0ULL, &zero_bi) == napi_ok) {
            if (napi_set_named_property(env, argv[0], "ptr", zero_bi) != napi_ok) {
              napi_value ignored_ex = NULL;
              napi_get_and_clear_last_exception(env, &ignored_ex);
            }
          }
        }
      }
    }
  }
#else
  (void)argc; (void)argv;
#endif
  return triad_napi_check_pending(env) ? NULL : undef;
}

static napi_value triad_napi_dispose_if_owned(napi_env env, napi_callback_info info) {
  size_t argc = 1u; napi_value argv[1]; void *raw = NULL;
  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);
  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;
  napi_value undef; napi_get_undefined(env, &undef);
  if (argc < 1u) return undef;
  TriadHandle *h = NULL;
  if (!triad_napi_unwrap_handle(env, argv[0], &h)) return undef;
  if (h->nctx != nctx || h->is_view || !h->alive) return undef;
  triad_napi_dispose_root_handle(h);
  return undef;
}

/* ---- Instrumentation & Instance Factory ---- */
static napi_value triad_napi_live_allocs(napi_env env, napi_callback_info info) {
  void *raw = NULL;
  napi_get_cb_info(env, info, NULL, NULL, NULL, &raw);
  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;
  napi_value out; napi_create_int64(env, nctx->core.live_allocs, &out); return out;
}

static napi_value triad_napi_live_managed_handles(napi_env env, napi_callback_info info) {
  void *raw = NULL;
  napi_get_cb_info(env, info, NULL, NULL, NULL, &raw);
  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;
  napi_value out; napi_create_int64(env, nctx->core.live_managed_handles, &out); return out;
}

static napi_value triad_napi_alloc_stats(napi_env env, napi_callback_info info) {
  void *raw = NULL;
  napi_get_cb_info(env, info, NULL, NULL, NULL, &raw);
  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;
  napi_value obj, la, lb, pb, ta, tb, tr;
  napi_create_object(env, &obj);
  napi_create_double(env, (double)nctx->core.live_allocs, &la);
  napi_create_double(env, (double)nctx->core.live_bytes, &lb);
  napi_create_double(env, (double)nctx->core.peak_bytes, &pb);
  napi_create_double(env, (double)nctx->core.total_allocs, &ta);
  napi_create_double(env, (double)nctx->core.total_alloc_bytes, &tb);
  napi_create_double(env, (double)nctx->core.total_reallocs, &tr);
  napi_property_descriptor props[6] = {
    { "liveAllocs", NULL, NULL, NULL, NULL, la, napi_default_jsproperty, NULL },
    { "liveBytes", NULL, NULL, NULL, NULL, lb, napi_default_jsproperty, NULL },
    { "peakBytes", NULL, NULL, NULL, NULL, pb, napi_default_jsproperty, NULL },
    { "totalAllocs", NULL, NULL, NULL, NULL, ta, napi_default_jsproperty, NULL },
    { "totalAllocBytes", NULL, NULL, NULL, NULL, tb, napi_default_jsproperty, NULL },
    { "totalReallocs", NULL, NULL, NULL, NULL, tr, napi_default_jsproperty, NULL },
  };
  napi_define_properties(env, obj, 6u, props);
  return obj;
}

static napi_value triad_napi_alloc_leak_sites(napi_env env, napi_callback_info info) {
  void *raw = NULL;
  napi_get_cb_info(env, info, NULL, NULL, NULL, &raw);
  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;
#if defined(TRIAD_TRACK_ALLOCS) && TRIAD_TRACK_ALLOCS
  napi_value arr;
  napi_create_array_with_length(env, (size_t)nctx->core.alloc_sites_len, &arr);
  for (uint32_t i = 0u; i < nctx->core.alloc_sites_len; i++) {
    TriadAllocSite s = nctx->core.alloc_sites[i];
    napi_value item, bv, fv, lv, cv;
    napi_create_object(env, &item);
    napi_create_double(env, (double)s.bytes, &bv);
    napi_create_string_utf8(env, s.file ? s.file : "", NAPI_AUTO_LENGTH, &fv);
    napi_create_int32(env, s.line, &lv);
    napi_create_int32(env, s.col, &cv);
    napi_property_descriptor props[4] = {
      { "bytes", NULL, NULL, NULL, NULL, bv, napi_default_jsproperty, NULL },
      { "file", NULL, NULL, NULL, NULL, fv, napi_default_jsproperty, NULL },
      { "line", NULL, NULL, NULL, NULL, lv, napi_default_jsproperty, NULL },
      { "col", NULL, NULL, NULL, NULL, cv, napi_default_jsproperty, NULL },
    };
    napi_define_properties(env, item, 4u, props);
    napi_set_element(env, arr, i, item);
  }
  return arr;
#else
  (void)nctx;
  napi_value arr;
  napi_create_array_with_length(env, 0u, &arr);
  return arr;
#endif
}

static inline int64_t triad_napi_clamp_budget(double d, int64_t fallback) {
  if (!isfinite(d)) return d > 0.0 ? INT64_MAX : fallback;
  if (d >= 9223372036854775808.0) return INT64_MAX;
  if (d < -9223372036854775808.0) return -1;
  return (int64_t)d;
}

static napi_value triad_napi_set_alloc_budget(napi_env env, napi_callback_info info) {
  size_t argc = 3u; napi_value argv[3]; void *raw = NULL;
  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);
  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;
  int64_t prev_live = nctx->core.budget_live_limit;
  int64_t prev_total = nctx->core.budget_total_limit;
  bool prev_forbid = nctx->core.budget_forbid_alloc;
  if (argc >= 1u) {
    double d = -1.0;
    if (napi_get_value_double(env, argv[0], &d) == napi_ok) nctx->core.budget_live_limit = triad_napi_clamp_budget(d, prev_live);
  }
  if (argc >= 2u) {
    double d = -1.0;
    if (napi_get_value_double(env, argv[1], &d) == napi_ok) nctx->core.budget_total_limit = triad_napi_clamp_budget(d, prev_total);
  }
  if (argc >= 3u) {
    bool b = false;
    if (napi_get_value_bool(env, argv[2], &b) == napi_ok) nctx->core.budget_forbid_alloc = b;
  }
  napi_value obj, pl, pt, pf;
  napi_create_object(env, &obj);
  napi_create_double(env, (double)prev_live, &pl);
  napi_create_double(env, (double)prev_total, &pt);
  napi_get_boolean(env, prev_forbid, &pf);
  napi_property_descriptor props[3] = {
    { "prevLiveLimit", NULL, NULL, NULL, NULL, pl, napi_default_jsproperty, NULL },
    { "prevTotalLimit", NULL, NULL, NULL, NULL, pt, napi_default_jsproperty, NULL },
    { "prevForbidAny", NULL, NULL, NULL, NULL, pf, napi_default_jsproperty, NULL },
  };
  napi_define_properties(env, obj, 3u, props);
  return obj;
}

static napi_value triad_napi_check_slice_overlap(napi_env env, napi_callback_info info) {
  size_t argc = 5u; napi_value argv[5]; void *raw = NULL;
  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);
  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;
  napi_value undef; napi_get_undefined(env, &undef);
  if (argc < 2u) {
    triad_set_trap(&nctx->core, 3, 0, 0, "expected two Vec/Slice handles", NULL);
    return triad_napi_throw_trap(env, nctx);
  }
  TriadHandle *ha = NULL, *hb = NULL;
  if (!triad_napi_unwrap_handle(env, argv[0], &ha) || !triad_napi_unwrap_handle(env, argv[1], &hb)) {
    triad_set_trap(&nctx->core, 3, 0, 0, "expected Vec or Slice handles for overlap check", NULL);
    return triad_napi_throw_trap(env, nctx);
  }
  if (ha->nctx != nctx || hb->nctx != nctx) {
    triad_set_trap(&nctx->core, 8, 0, 0, "native handle belongs to a different instance", NULL);
    return triad_napi_throw_trap(env, nctx);
  }
  const void *pa = NULL, *pb = NULL;
  size_t ba = 0u, bb = 0u;
  if (!triad_napi_slice_byte_range(nctx, ha, &pa, &ba)) return triad_napi_throw_trap(env, nctx);
  if (!triad_napi_slice_byte_range(nctx, hb, &pb, &bb)) return triad_napi_throw_trap(env, nctx);
  if (triad_ranges_overlap(pa, ba, pb, bb)) {
    char fbuf[512]; fbuf[0] = '\0';
    const char *f_ptr = NULL;
    int32_t line = 0, col = 0;
    if (argc >= 3u) {
      napi_valuetype ft;
      if (napi_typeof(env, argv[2], &ft) == napi_ok && ft == napi_string) {
        size_t flen = 0u;
        napi_get_value_string_utf8(env, argv[2], fbuf, sizeof(fbuf), &flen);
        f_ptr = fbuf;
      }
    }
    if (argc >= 4u) napi_get_value_int32(env, argv[3], &line);
    if (argc >= 5u) napi_get_value_int32(env, argv[4], &col);
    triad_set_trap(&nctx->core, 13, line, col, "overlapping slice arguments", f_ptr);
    return triad_napi_throw_trap(env, nctx);
  }
  return undef;
}

static napi_value triad_napi_check_trap_bus(napi_env env, napi_callback_info info) {
  void *raw = NULL;
  napi_get_cb_info(env, info, NULL, NULL, NULL, &raw);
  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;
  if (triad_napi_drain_trap_bus(nctx)) return triad_napi_throw_trap(env, nctx);
  napi_value undef; napi_get_undefined(env, &undef); return undef;
}

static napi_value triad_napi_retain_trap_bus(napi_env env, napi_callback_info info) {
  void *raw = NULL;
  napi_get_cb_info(env, info, NULL, NULL, NULL, &raw);
  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;
  uint64_t addr = 0ULL;
  if (nctx && nctx->trap_bus) {
    triad_trap_bus_retain(nctx->trap_bus);
    nctx->external_bus_retains++;
    addr = (uint64_t)(uintptr_t)nctx->trap_bus;
  }
  napi_value out = NULL;
  napi_create_bigint_uint64(env, addr, &out);
  return out;
}

static napi_value triad_napi_release_trap_bus(napi_env env, napi_callback_info info) {
  void *raw = NULL;
  napi_get_cb_info(env, info, NULL, NULL, NULL, &raw);
  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;
  if (nctx && nctx->trap_bus && nctx->external_bus_retains > 0u) {
    nctx->external_bus_retains--;
    triad_trap_bus_release(nctx->trap_bus);
  }
  napi_value undef; napi_get_undefined(env, &undef); return undef;
}

#if defined(TRIAD_MUTATE) && TRIAD_MUTATE
static napi_value triad_napi_mut_arm(napi_env env, napi_callback_info info) {
  size_t argc = 4u; napi_value argv[4]; void *raw = NULL;
  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);
  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;
  int32_t m_id = 0;
  int64_t step_limit = 0;
  bool recording = false;
  int32_t watch_fn = -1;
  if (argc >= 1u) (void)napi_get_value_int32(env, argv[0], &m_id);
  if (argc >= 2u) (void)napi_get_value_int64(env, argv[1], &step_limit);
  if (argc >= 3u) (void)napi_get_value_bool(env, argv[2], &recording);
  if (argc >= 4u) {
    napi_valuetype wt;
    if (napi_typeof(env, argv[3], &wt) == napi_ok && wt == napi_number) {
      (void)napi_get_value_int32(env, argv[3], &watch_fn);
    }
  }
  nctx->core.mut_active_id = m_id;
  nctx->core.mut_steps = 0ULL;
  nctx->core.mut_step_limit = step_limit > 0 ? (uint64_t)step_limit : 0ULL;
  nctx->core.mut_recording = recording;
  nctx->core.mut_watch_fn = watch_fn;
  nctx->core.mut_watch_depth = 0u;
  memset(nctx->core.mut_reached_fns, 0, sizeof(nctx->core.mut_reached_fns));
  memset(nctx->core.mut_reached_mutants, 0, sizeof(nctx->core.mut_reached_mutants));
  napi_value undef; napi_get_undefined(env, &undef); return undef;
}

static void triad_napi_collect_bitset(napi_env env, napi_value arr, const uint64_t *words, uint32_t word_cnt, uint32_t max_bits, uint32_t bias) {
  uint32_t out_i = 0u;
  for (uint32_t w = 0u; w < word_cnt; w++) {
    uint64_t bits = words[w];
    if (bits == 0ULL) continue;
    for (uint32_t b = 0u; b < 64u; b++) {
      if ((bits & (1ULL << b)) != 0ULL) {
        uint32_t id = w * 64u + b;
        if (id < max_bits) {
          napi_value v = NULL;
          napi_create_uint32(env, id + bias, &v);
          napi_set_element(env, arr, out_i++, v);
        }
      }
    }
  }
}

static napi_value triad_napi_mut_read_reached(napi_env env, napi_callback_info info) {
  void *raw = NULL;
  napi_get_cb_info(env, info, NULL, NULL, NULL, &raw);
  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;
  napi_value obj = NULL, steps_v = NULL, fns_arr = NULL, muts_arr = NULL;
  if (napi_create_object(env, &obj) != napi_ok ||
      napi_create_double(env, (double)nctx->core.mut_steps, &steps_v) != napi_ok ||
      napi_create_array(env, &fns_arr) != napi_ok ||
      napi_create_array(env, &muts_arr) != napi_ok) return NULL;
  triad_napi_collect_bitset(env, fns_arr, nctx->core.mut_reached_fns, TRIAD_MUT_FN_WORDS, TRIAD_MUT_FN_COUNT, 0u);
  triad_napi_collect_bitset(env, muts_arr, nctx->core.mut_reached_mutants, TRIAD_MUT_WORDS, TRIAD_MUT_COUNT, 1u);
  napi_set_named_property(env, obj, "steps", steps_v);
  napi_set_named_property(env, obj, "fns", fns_arr);
  napi_set_named_property(env, obj, "mutants", muts_arr);
  return obj;
}
#endif

typedef struct TriadSymHookEntry {
  const char *sym_name;
  size_t sym_len;
  const char *debug_name;
  napi_callback cb;
} TriadSymHookEntry;

static const TriadSymHookEntry TRIAD_INST_SYM_HOOKS[] = {
  { "triad.liveAllocs", 16u, "triad_live_allocs", triad_napi_live_allocs },
  { "triad.liveManagedHandles", 24u, "triad_live_managed_handles", triad_napi_live_managed_handles },
  { "triad.checkSliceOverlap", 23u, "triad_check_slice_overlap", triad_napi_check_slice_overlap },
  { "triad.allocStats", 16u, "triad_alloc_stats", triad_napi_alloc_stats },
  { "triad.allocLeakSites", 20u, "triad_alloc_leak_sites", triad_napi_alloc_leak_sites },
  { "triad.setAllocBudget", 20u, "triad_set_alloc_budget", triad_napi_set_alloc_budget },
  { "triad.checkTrapBus", 18u, "triad_check_trap_bus", triad_napi_check_trap_bus },
  { "triad.retainTrapBus", 19u, "triad_retain_trap_bus", triad_napi_retain_trap_bus },
  { "triad.releaseTrapBus", 20u, "triad_release_trap_bus", triad_napi_release_trap_bus },
  { "triad.consumeOwnedStruct", 24u, "triad_consume_owned_struct", triad_napi_consume_owned_struct },
  { "triad.ownsHandle", 16u, "triad_owns_handle", triad_napi_owns_handle },
  { "triad.packHandle", 16u, "triad_pack_handle", triad_napi_pack_handle },
  { "triad.unpackHandle", 18u, "triad_unpack_handle", triad_napi_unpack_handle },
  { "triad.reclaimRingToken", 22u, "triad_reclaim_ring_token", triad_napi_reclaim_ring_token },
  { "triad.rtKernel", 14u, "triad_rt_kernel", triad_napi_rt_kernel },
  { "triad.materializeNative", 23u, "triad_materialize_native", triad_napi_materialize_native },
  { "triad.disposeIfOwned", 20u, "triad_dispose_if_owned", triad_napi_dispose_if_owned },
};

/* @TRIAD_NAPI_ATTACH_EXPORTS@ */
static napi_value triad_napi_create_instance(napi_env env, napi_callback_info info) {
  size_t argc = 1u; napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  TriadNapiCtx *nctx = (TriadNapiCtx *)calloc(1u, sizeof(TriadNapiCtx));
  if (!nctx) { napi_throw_error(env, "T006", "out of memory allocating TriadCtx"); return NULL; }
  triad_ctx_init(&nctx->core);
  triad_ctx_init_stack_limit(&nctx->core);
  nctx->env = env;
  napi_add_env_cleanup_hook(env, triad_env_cleanup_hook, nctx);

  uint64_t ext_bus_ptr = 0ULL;
  bool has_ext_bus = false;
  if (argc >= 1u && triad_napi_is_plain_object(env, argv[0])) {
    napi_value trap_val = NULL;
    if (napi_get_named_property(env, argv[0], "trap", &trap_val) != napi_ok || triad_napi_check_pending(env)) {
      triad_nctx_release(env, nctx);
      return NULL;
    }
    napi_valuetype tvt;
    if (napi_typeof(env, trap_val, &tvt) == napi_ok && tvt == napi_function) {
      napi_create_reference(env, trap_val, 1u, &nctx->trap_fn_ref);
    }
#if defined(TRIAD_MUTATE) && TRIAD_MUTATE
    napi_value mut_to_val = NULL;
    if (napi_get_named_property(env, argv[0], "onMutTimeout", &mut_to_val) != napi_ok || triad_napi_check_pending(env)) {
      triad_nctx_release(env, nctx);
      return NULL;
    }
    {
      napi_valuetype mtvt;
      if (napi_typeof(env, mut_to_val, &mtvt) == napi_ok && mtvt == napi_function) {
        napi_create_reference(env, mut_to_val, 1u, &nctx->mut_timeout_fn_ref);
      }
    }
    napi_value own_req_val = NULL;
    if (napi_get_named_property(env, argv[0], "onOwnRequires", &own_req_val) != napi_ok || triad_napi_check_pending(env)) {
      triad_nctx_release(env, nctx);
      return NULL;
    }
    {
      napi_valuetype orvt;
      if (napi_typeof(env, own_req_val, &orvt) == napi_ok && orvt == napi_function) {
        napi_create_reference(env, own_req_val, 1u, &nctx->own_req_fn_ref);
      }
    }
#endif
    napi_value bus_val = NULL;
    if (napi_get_named_property(env, argv[0], "trapBusPtr", &bus_val) != napi_ok || triad_napi_check_pending(env)) {
      triad_nctx_release(env, nctx);
      return NULL;
    }
    {
      napi_valuetype bvt;
      if (napi_typeof(env, bus_val, &bvt) == napi_ok && bvt != napi_undefined) {
        has_ext_bus = true;
        bool lossless = false;
        if (bvt != napi_bigint || napi_get_value_bigint_uint64(env, bus_val, &ext_bus_ptr, &lossless) != napi_ok || !lossless || ext_bus_ptr == 0ULL) {
          triad_set_trap(&nctx->core, 3, 0, 0, "invalid trapBusPtr", NULL);
          napi_value thrown = triad_napi_throw_trap(env, nctx);
          triad_nctx_release(env, nctx);
          return thrown;
        }
      }
    }
    napi_value cid_val = NULL;
    if (napi_get_named_property(env, argv[0], "containerIdBase", &cid_val) != napi_ok || triad_napi_check_pending(env)) {
      triad_nctx_release(env, nctx);
      return NULL;
    }
    {
      napi_valuetype cvt;
      uint32_t cid_base = 0u;
      if (napi_typeof(env, cid_val, &cvt) == napi_ok && cvt == napi_number && napi_get_value_uint32(env, cid_val, &cid_base) == napi_ok) {
        nctx->core.next_container_id = cid_base & 0xFFF00000u;
      }
    }
  }
  if (has_ext_bus) {
    nctx->trap_bus = triad_trap_bus_try_retain_raw(ext_bus_ptr);
    if (!nctx->trap_bus) {
      triad_set_trap(&nctx->core, 3, 0, 0, "invalid or expired trapBusPtr", NULL);
      napi_value thrown = triad_napi_throw_trap(env, nctx);
      triad_nctx_release(env, nctx);
      return thrown;
    }
  } else {
    nctx->trap_bus = triad_trap_bus_create();
    if (!nctx->trap_bus) {
      triad_nctx_release(env, nctx);
      napi_throw_error(env, "T006", "out of memory allocating TriadTrapBus");
      return NULL;
    }
  }

  napi_value global_obj, sym_ctor, handle_sym, dispose_sym, trap_bus_ptr_sym;
  if (node_api_symbol_for(env, "triad.nativeHandle", 18u, &handle_sym) != napi_ok ||
      node_api_symbol_for(env, "triad.trapBusPtr", 16u, &trap_bus_ptr_sym) != napi_ok ||
      napi_get_global(env, &global_obj) != napi_ok ||
      napi_get_named_property(env, global_obj, "Symbol", &sym_ctor) != napi_ok ||
      napi_get_named_property(env, sym_ctor, "dispose", &dispose_sym) != napi_ok) {
    triad_nctx_release(env, nctx);
    return NULL;
  }

  if (!triad_napi_init_handle_classes(env, nctx, handle_sym, dispose_sym)) {
    triad_nctx_release(env, nctx);
    return NULL;
  }

  napi_value inst = NULL;
  if (napi_create_object(env, &inst) != napi_ok ||
      napi_add_finalizer(env, inst, nctx, triad_nctx_finalize_cb, NULL, NULL) != napi_ok) {
    triad_nctx_release(env, nctx);
    return NULL;
  }

  for (size_t i = 0u; i < sizeof(TRIAD_INST_SYM_HOOKS) / sizeof(TRIAD_INST_SYM_HOOKS[0]); i++) {
    napi_value sym = NULL;
    const TriadSymHookEntry *ent = &TRIAD_INST_SYM_HOOKS[i];
    if (node_api_symbol_for(env, ent->sym_name, ent->sym_len, &sym) != napi_ok ||
        !triad_napi_attach_sym_fn(env, inst, sym, ent->debug_name, ent->cb, nctx)) {
      return NULL;
    }
  }
  {
    napi_value bus_bi = NULL;
    if (napi_create_bigint_uint64(env, (uint64_t)(uintptr_t)nctx->trap_bus, &bus_bi) != napi_ok) return NULL;
    napi_property_descriptor bdesc = { NULL, trap_bus_ptr_sym, NULL, NULL, NULL, bus_bi, napi_default, NULL };
    if (napi_define_properties(env, inst, 1u, &bdesc) != napi_ok) return NULL;
  }
#if defined(TRIAD_MUTATE) && TRIAD_MUTATE
  {
    napi_value mut_control_sym = NULL, mut_ctrl = NULL;
    if (node_api_symbol_for(env, "triad.mutControl", 16u, &mut_control_sym) != napi_ok ||
        napi_create_object(env, &mut_ctrl) != napi_ok) return NULL;
    if (!triad_napi_attach_fn(env, mut_ctrl, "arm", triad_napi_mut_arm, nctx)) return NULL;
    if (!triad_napi_attach_fn(env, mut_ctrl, "readReached", triad_napi_mut_read_reached, nctx)) return NULL;
    napi_property_descriptor mdesc = { NULL, mut_control_sym, NULL, NULL, NULL, mut_ctrl, napi_default, NULL };
    if (napi_define_properties(env, inst, 1u, &mdesc) != napi_ok) return NULL;
  }
#endif
  if (!triad_napi_attach_user_exports(env, inst, nctx)) return NULL;
  return inst;
}

NAPI_MODULE_INIT() {
  napi_property_descriptor desc[] = {
    { "createInstance", NULL, triad_napi_create_instance, NULL, NULL, NULL, napi_default, NULL },
  };
  napi_define_properties(env, exports, 1u, desc);
  return exports;
}
