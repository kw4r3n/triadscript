// Stage 2B-1: Thin Node-API wrapper emitter on top of pure C11 core (`emit-c-core.ts`).
// Provides per-run refcounted `TriadCtx` via `createInstance({ trap })`, 128-bit type-tagged opaque
// handles (`Vec`/`Slice`/`Pool`/`Arena`/`OwnedStruct`), parent-bound views, idempotent
// `.dispose()`/`[Symbol.dispose]()`, `T008` after move/dispose, `T003` boundary marshaling,
// `NATIVE_HANDLE_SYMBOL`, GC Finalizers, and `live_allocs`/`live_managed_handles` instrumentation.
import { createHash } from "node:crypto";
import type { IrFn, IrModule } from "./ir.ts";
import {
  F32_T,
  canonicalStrictTypeKey,
  handleT,
  isOwnedStrictType,
  isSendStrictType,
  optionT,
  sliceT,
  vecT,
  type StrictType,
} from "./strict-types.ts";
import {
  CTypeRegistry,
  cFieldName,
  cFnName,
  cStringLiteral,
  escapeCIdent,
} from "./emit-c-types.ts";
import {
  emitCCoreBundle,
  registerModuleTypes,
  type EmitCCoreMutateOptions,
} from "./emit-c-core.ts";
import {
  HandleClassRegistry,
  containsVecStrictType,
  emitCountAllocsByLayoutSwitch,
  emitDropByLayoutSwitch,
  hasMutableOwnedField,
  isHandleClassCompat,
  isManagedCallableFn,
  isMaterializableHandleType,
  visitBoundaryType,
  type HandleClassRecord,
} from "./emit-c-handles.ts";

export interface EmitNodeAddonOptions {
  /** Extra native handle types (`Vec<E>` / `OwnedStruct<T>`) to pre-register for `t.forAll` / witness materialization. */
  readonly extraNativeTypes?: readonly StrictType[];
  /** Whether to enable `TRIAD_TRACK_ALLOCS` (defaults to `true`; `false` for `--release` builds). */
  readonly trackAllocs?: boolean;
  /** Optional Stage 4C single-build IR mutation instrumentation (`#if defined(TRIAD_MUTATE) && TRIAD_MUTATE`). */
  readonly mutate?: EmitCCoreMutateOptions;
}

type HandleClassSpec = HandleClassRecord;

interface MarshalSpec {
  readonly id: number;
  readonly key: string;
  readonly ty: StrictType;
}

class NapiRegistry {
  readonly core: CTypeRegistry;
  private readonly handles: HandleClassRegistry;
  private readonly marshalByKey = new Map<string, MarshalSpec>();
  readonly marshals: MarshalSpec[] = [];
  private readonly unmarshalByKey = new Map<string, MarshalSpec>();
  readonly unmarshals: MarshalSpec[] = [];

  constructor(core: CTypeRegistry) {
    this.core = core;
    this.handles = new HandleClassRegistry(core, "emit-c-napi", (ty, dir) => {
      this.registerMarshal(ty);
      if (dir === "both") this.registerUnmarshal(ty);
    });
  }

  get handleClasses(): readonly HandleClassSpec[] {
    return this.handles.classes;
  }

  registerHandleClass(t: StrictType): HandleClassSpec {
    return this.handles.register(t);
  }

  private registerCodec(
    t: StrictType,
    byKey: Map<string, MarshalSpec>,
    list: MarshalSpec[],
  ): MarshalSpec {
    const key = canonicalStrictTypeKey(t);
    const existing = byKey.get(key);
    if (existing) return existing;
    this.core.register(t);
    // Register transitive dependencies first (post-order).
    visitBoundaryType(
      t,
      (h) => this.registerHandleClass(h),
      (c) => this.registerCodec(c, byKey, list),
    );
    const spec: MarshalSpec = { id: list.length, key, ty: t };
    byKey.set(key, spec);
    list.push(spec);
    return spec;
  }

  registerMarshal(t: StrictType): MarshalSpec {
    return this.registerCodec(t, this.marshalByKey, this.marshals);
  }

  registerUnmarshal(t: StrictType): MarshalSpec {
    return this.registerCodec(t, this.unmarshalByKey, this.unmarshals);
  }

  marshalFn(t: StrictType): string {
    return `triad_napi_marshal_${this.registerMarshal(t).id}`;
  }

  unmarshalFn(t: StrictType): string {
    return `triad_napi_unmarshal_${this.registerUnmarshal(t).id}`;
  }

  handleClassOf(t: StrictType): HandleClassSpec {
    return this.registerHandleClass(t);
  }
}

function maxMovesInType(t: StrictType): number {
  switch (t.k) {
    case "vec":
    case "pool":
    case "arena":
    case "chandle":
    case "ringTx":
    case "ringRx":
      return 1;
    case "record":
      if (t.ownedStruct) return 1;
      return t.fields.reduce((acc, f) => acc + maxMovesInType(f.type), 0);
    case "option":
      return maxMovesInType(t.inner);
    case "result":
      return Math.max(maxMovesInType(t.ok), maxMovesInType(t.err));
    case "taggedUnion":
      return t.variants.reduce(
        (m, v) => Math.max(m, v.fields.reduce((acc, f) => acc + maxMovesInType(f.type), 0)),
        0,
      );
    default:
      return 0;
  }
}

function emitNapiRuntimePreamble(
  reg: NapiRegistry,
  tagLo: string,
  tagHi: string,
): string {
  const numClasses = Math.max(reg.handleClasses.length, 1);
  const compatPairs: { readonly src: number; readonly dst: number }[] = [];
  const mutCompatPairs: { readonly src: number; readonly dst: number }[] = [];
  for (const src of reg.handleClasses) {
    for (const dst of reg.handleClasses) {
      if (src.classId !== dst.classId) {
        if (isHandleClassCompat(src, dst, false)) compatPairs.push({ src: src.classId, dst: dst.classId });
        if (isHandleClassCompat(src, dst, true)) mutCompatPairs.push({ src: src.classId, dst: dst.classId });
      }
    }
  }

  const out: string[] = [
    "/* ---- Node-API Wrapper Runtime (Stage 2B-1) ---- */",
    `static const napi_type_tag TRIAD_HANDLE_TAG = { ${tagLo}ULL, ${tagHi}ULL };`,
    `static TRIAD_UNUSED const napi_type_tag TRIAD_RT_BOX_TAG = { (${tagLo}ULL ^ 0x5254424F58303031ULL), (${tagHi}ULL ^ 0x5254424F58303032ULL) };`,
    "static const int TRIAD_CTOR_SENTINEL = 1;",
    "",
    "enum {",
    "  TRIAD_HK_VEC = 1u,",
    "  TRIAD_HK_SLICE = 2u,",
    "  TRIAD_HK_POOL = 3u,",
    "  TRIAD_HK_ARENA = 4u,",
    "  TRIAD_HK_OWNED_STRUCT = 5u,",
    "  TRIAD_HK_CHANDLE = 6u,",
    "  TRIAD_HK_RING_TX = 7u,",
    "  TRIAD_HK_RING_RX = 8u",
    "};",
    "",
    `#define TRIAD_NUM_HANDLE_CLASSES ${reg.handleClasses.length}u`,
    "",
    "/* ---- Independent Atomic-Refcounted External Trap Bus (Decision 7) ---- */",
    "typedef struct TriadTrapBus {",
    "  _Atomic uint32_t refcount;",
    "  _Atomic uint32_t state; /* 0 = empty, 1 = writing, 2 = ready, 3 = draining (first-trap-wins) */",
    "  int32_t trap_code;",
    "  int32_t trap_line;",
    "  int32_t trap_col;",
    "  char trap_file[512];",
    "  char trap_msg[256];",
    "  struct TriadTrapBus *reg_prev;",
    "  struct TriadTrapBus *reg_next;",
    "  bool reg_linked;",
    "} TriadTrapBus;",
    "",
    "struct TriadNapiCtx;",
    "static pthread_mutex_t triad_bus_reg_mu = PTHREAD_MUTEX_INITIALIZER;",
    "static TriadTrapBus *triad_active_buses = NULL;",
    "static _Atomic(TriadTrapBus *) triad_active_head = NULL;",
    "static _Thread_local TriadTrapBus *triad_tls_trap_bus = NULL;",
    "static _Thread_local struct TriadNapiCtx *triad_tls_nctx = NULL;",
    "static _Thread_local uint64_t triad_tls_ext_trap_seq = 0ULL;",
    "",
    "static inline void triad_bus_unlink_locked(TriadTrapBus *bus) {",
    "  if (!bus->reg_linked) return;",
    "  if (bus->reg_prev) bus->reg_prev->reg_next = bus->reg_next;",
    "  else triad_active_buses = bus->reg_next;",
    "  if (bus->reg_next) bus->reg_next->reg_prev = bus->reg_prev;",
    "  bus->reg_prev = NULL;",
    "  bus->reg_next = NULL;",
    "  bus->reg_linked = false;",
    "  atomic_store_explicit(&triad_active_head, triad_active_buses, memory_order_release);",
    "}",
    "",
    "static inline void triad_bus_link_head_locked(TriadTrapBus *bus) {",
    "  if (bus->reg_linked) return;",
    "  bus->reg_prev = NULL;",
    "  bus->reg_next = triad_active_buses;",
    "  if (triad_active_buses) triad_active_buses->reg_prev = bus;",
    "  triad_active_buses = bus;",
    "  bus->reg_linked = true;",
    "  atomic_store_explicit(&triad_active_head, triad_active_buses, memory_order_release);",
    "}",
    "",
    "static inline TRIAD_UNUSED TriadTrapBus *triad_trap_bus_create(void) {",
    "  TriadTrapBus *bus = (TriadTrapBus *)calloc(1u, sizeof(TriadTrapBus));",
    "  if (!bus) return NULL;",
    "  atomic_init(&bus->refcount, 1u);",
    "  atomic_init(&bus->state, 0u);",
    "  pthread_mutex_lock(&triad_bus_reg_mu);",
    "  triad_bus_link_head_locked(bus);",
    "  pthread_mutex_unlock(&triad_bus_reg_mu);",
    "  return bus;",
    "}",
    "",
    "static inline TRIAD_UNUSED void triad_trap_bus_promote(TriadTrapBus *bus) {",
    "  if (!bus) return;",
    "  pthread_mutex_lock(&triad_bus_reg_mu);",
    "  if (bus->reg_linked && triad_active_buses != bus) {",
    "    triad_bus_unlink_locked(bus);",
    "    triad_bus_link_head_locked(bus);",
    "  }",
    "  pthread_mutex_unlock(&triad_bus_reg_mu);",
    "}",
    "",
    "static inline TRIAD_UNUSED void triad_trap_bus_retain(TriadTrapBus *bus) {",
    "  if (bus) atomic_fetch_add_explicit(&bus->refcount, 1u, memory_order_relaxed);",
    "}",
    "",
    "static inline TRIAD_UNUSED TriadTrapBus *triad_trap_bus_try_retain_raw(uint64_t addr) {",
    "  if (addr == 0ULL || addr != (uint64_t)(uintptr_t)addr) return NULL;",
    "  TriadTrapBus *target = (TriadTrapBus *)(uintptr_t)addr;",
    "  pthread_mutex_lock(&triad_bus_reg_mu);",
    "  TriadTrapBus *found = NULL;",
    "  for (TriadTrapBus *cur = triad_active_buses; cur != NULL; cur = cur->reg_next) {",
    "    if (cur == target) {",
    "      uint32_t rc = atomic_load_explicit(&cur->refcount, memory_order_acquire);",
    "      while (rc > 0u) {",
    "        if (atomic_compare_exchange_weak_explicit(&cur->refcount, &rc, rc + 1u, memory_order_acq_rel, memory_order_acquire)) {",
    "          found = cur;",
    "          break;",
    "        }",
    "      }",
    "      break;",
    "    }",
    "  }",
    "  pthread_mutex_unlock(&triad_bus_reg_mu);",
    "  return found;",
    "}",
    "",
    "static inline TRIAD_UNUSED void triad_trap_bus_release(TriadTrapBus *bus) {",
    "  if (!bus) return;",
    "  if (atomic_fetch_sub_explicit(&bus->refcount, 1u, memory_order_acq_rel) == 1u) {",
    "    pthread_mutex_lock(&triad_bus_reg_mu);",
    "    triad_bus_unlink_locked(bus);",
    "    pthread_mutex_unlock(&triad_bus_reg_mu);",
    "    if (triad_tls_trap_bus == bus) triad_tls_trap_bus = NULL;",
    "    free(bus);",
    "  }",
    "}",
    "",
    "static inline TRIAD_UNUSED void triad_trap_bus_publish(TriadTrapBus *bus, const TriadCtx *ctx) {",
    "  if (!bus || !ctx || !ctx->trap_code) return;",
    "  uint32_t expected = 0u;",
    "  if (!atomic_compare_exchange_strong_explicit(&bus->state, &expected, 1u, memory_order_acq_rel, memory_order_relaxed)) {",
    "    return; /* first-trap-wins */",
    "  }",
    "  bus->trap_code = ctx->trap_code;",
    "  bus->trap_line = ctx->trap_line;",
    "  bus->trap_col = ctx->trap_col;",
    '  if (ctx->trap_file) snprintf(bus->trap_file, sizeof(bus->trap_file), "%s", ctx->trap_file);',
    "  else bus->trap_file[0] = '\\0';",
    '  if (ctx->trap_msg) snprintf(bus->trap_msg, sizeof(bus->trap_msg), "%s", ctx->trap_msg);',
    '  else snprintf(bus->trap_msg, sizeof(bus->trap_msg), "runtime trap");',
    "  atomic_store_explicit(&bus->state, 2u, memory_order_release);",
    "}",
    "",
    "static TRIAD_UNUSED void triad_publish_external_trap_ctx(const struct TriadCtx *ctx) {",
    "  if (ctx && ctx->trap_code) triad_tls_ext_trap_seq++;",
    "  TriadTrapBus *bus = triad_tls_trap_bus;",
    "  if (bus) {",
    "    triad_trap_bus_publish(bus, ctx);",
    "    return;",
    "  }",
    "  pthread_mutex_lock(&triad_bus_reg_mu);",
    "  for (TriadTrapBus *cur = triad_active_buses; cur != NULL; cur = cur->reg_next) {",
    "    if (atomic_load_explicit(&cur->refcount, memory_order_acquire) > 0u) {",
    "      triad_trap_bus_publish(cur, ctx);",
    "      break;",
    "    }",
    "  }",
    "  pthread_mutex_unlock(&triad_bus_reg_mu);",
    "}",
    "",
    "typedef struct TriadNapiCtx {",
    "  TriadCtx core;",
    "  TriadTrapBus *trap_bus;",
    "  uint32_t external_bus_retains;",
    "  char ext_trap_file[512];",
    "  char ext_trap_msg[256];",
    "  napi_env env;",
    "  napi_ref trap_fn_ref;",
    "#if defined(TRIAD_MUTATE) && TRIAD_MUTATE",
    "  napi_ref mut_timeout_fn_ref;",
    "  napi_ref own_req_fn_ref;",
    "#endif",
    `  napi_ref ctor_refs[${numClasses}];`,
    "  bool env_tearing_down;",
    "} TriadNapiCtx;",
    "",
    "static TRIAD_UNUSED bool triad_napi_drain_trap_bus(TriadNapiCtx *nctx) {",
    "  if (!nctx || !nctx->trap_bus) return false;",
    "  TriadTrapBus *bus = nctx->trap_bus;",
    "  if (atomic_load_explicit(&bus->state, memory_order_acquire) == 2u) {",
    "    uint32_t expected = 2u;",
    "    if (atomic_compare_exchange_strong_explicit(&bus->state, &expected, 3u, memory_order_acq_rel, memory_order_relaxed)) {",
    "      if (!nctx->core.trap_code) {",
    "        nctx->core.trap_code = bus->trap_code;",
    "        nctx->core.trap_line = bus->trap_line;",
    "        nctx->core.trap_col = bus->trap_col;",
    "        memcpy(nctx->ext_trap_file, bus->trap_file, sizeof(nctx->ext_trap_file));",
    "        memcpy(nctx->ext_trap_msg, bus->trap_msg, sizeof(nctx->ext_trap_msg));",
    "        nctx->core.trap_file = nctx->ext_trap_file[0] ? nctx->ext_trap_file : NULL;",
    '        nctx->core.trap_msg = nctx->ext_trap_msg[0] ? nctx->ext_trap_msg : "runtime trap";',
    "      }",
    "      atomic_store_explicit(&bus->state, 0u, memory_order_release);",
    "    }",
    "  }",
    "  return nctx->core.trap_code != 0;",
    "}",
    "",
    "static TRIAD_UNUSED void triad_sync_ext_trap_seq_ctx(struct TriadCtx *ctx) {",
    "  if (ctx) ctx->ext_trap_seq = triad_tls_ext_trap_seq;",
    "}",
    "",
    "static TRIAD_UNUSED void triad_poll_external_trap_ctx(struct TriadCtx *ctx) {",
    "  if (!ctx || ctx->trap_code || ctx->unwinding > 0u) return;",
    "  TriadNapiCtx *nctx = triad_tls_nctx;",
    "  if (nctx && &nctx->core == ctx) {",
    "    (void)triad_napi_drain_trap_bus(nctx);",
    "    return;",
    "  }",
    "  TriadTrapBus *bus = triad_tls_trap_bus;",
    "  if ((bus && atomic_load_explicit(&bus->state, memory_order_acquire) == 2u) ||",
    "      triad_tls_ext_trap_seq != ctx->ext_trap_seq) {",
    "    ctx->trap_code = 6;",
    "    ctx->trap_line = 0;",
    "    ctx->trap_col = 0;",
    '    ctx->trap_msg = "external trap";',
    "    ctx->trap_file = NULL;",
    "  }",
    "}",
    "",
    "typedef struct TriadHandle {",
    "  uint32_t kind;",
    "  uint32_t class_id;",
    "  uint32_t layout_id;",
    "  uint32_t elem_size;",
    "  uint32_t slice_offset;",
    "  uint32_t slice_len;",
    "  uint32_t epoch;",
    "  uint32_t slice_epoch;",
    "  uint32_t refcount;",
    "  bool is_view;",
    "  bool alive;",
    "  size_t payload_size;",
    "  int64_t owned_allocs;",
    "  TriadNapiCtx *nctx;",
    "  struct TriadHandle *root;",
    "  void *payload_ptr;",
    "  const char *label;",
    "} TriadHandle;",
    "",
    "typedef struct TriadPendingMove {",
    "  TriadHandle *h;",
    "  void *dst;",
    "  size_t size;",
    "} TriadPendingMove;",
    "",
    "typedef struct TriadPendingMoves {",
    "  TriadPendingMove *items;",
    "  size_t len;",
    "  size_t cap;",
    "} TriadPendingMoves;",
    "",
    "typedef struct TriadBorrowInfo {",
    "  TriadHandle *root;",
    "  const void *container_ptr;",
    "  size_t container_bytes;",
    "  const void *slice_ptr;",
    "  size_t slice_bytes;",
    "  bool is_mut;",
    "  bool is_slice;",
    "} TriadBorrowInfo;",
    "",
    "static inline TRIAD_UNUSED bool triad_napi_class_compat(uint32_t src_cid, uint32_t dst_cid) {",
    "  if (src_cid == dst_cid) return true;",
    ...compatPairs.map((p) => `  if (src_cid == ${p.src}u && dst_cid == ${p.dst}u) return true;`),
    "  return false;",
    "}",
    "",
    "static inline TRIAD_UNUSED bool triad_napi_class_compat_mut(uint32_t src_cid, uint32_t dst_cid) {",
    "  if (src_cid == dst_cid) return true;",
    ...mutCompatPairs.map((p) => `  if (src_cid == ${p.src}u && dst_cid == ${p.dst}u) return true;`),
    "  return false;",
    "}",
    "",
    "static inline TRIAD_UNUSED void triad_napi_bump_epoch(uint32_t *ep) {",
    "  if (++(*ep) == 0u) *ep = 1u;",
    "}",
    "",
    "static void triad_env_cleanup_hook(void *arg) {",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)arg;",
    "  if (nctx) nctx->env_tearing_down = true;",
    "}",
    "",
    "static void triad_nctx_release(napi_env env, TriadNapiCtx *nctx) {",
    "  if (!nctx) return;",
    "  if (--nctx->core.refcount == 0u) {",
    "    if (env && !nctx->env_tearing_down) {",
    "      napi_remove_env_cleanup_hook(env, triad_env_cleanup_hook, nctx);",
    "      if (nctx->trap_fn_ref) napi_delete_reference(env, nctx->trap_fn_ref);",
    "#if defined(TRIAD_MUTATE) && TRIAD_MUTATE",
    "      if (nctx->mut_timeout_fn_ref) napi_delete_reference(env, nctx->mut_timeout_fn_ref);",
    "      if (nctx->own_req_fn_ref) napi_delete_reference(env, nctx->own_req_fn_ref);",
    "#endif",
    ...(reg.handleClasses.length > 0
      ? [
          "      for (uint32_t i = 0u; i < TRIAD_NUM_HANDLE_CLASSES; i++) {",
          "        if (nctx->ctor_refs[i]) napi_delete_reference(env, nctx->ctor_refs[i]);",
          "      }",
        ]
      : []),
    "    }",
    "    if (triad_tls_nctx == nctx) triad_tls_nctx = NULL;",
    "    if (nctx->trap_bus) {",
    "      if (triad_tls_trap_bus == nctx->trap_bus) triad_tls_trap_bus = NULL;",
    "      triad_trap_bus_release(nctx->trap_bus);",
    "      nctx->trap_bus = NULL;",
    "    }",
    "    triad_ctx_destroy(&nctx->core);",
    "    free(nctx);",
    "  }",
    "}",
    "",
    "static void triad_nctx_finalize_cb(napi_env env, void *data, void *hint) {",
    "  (void)hint;",
    "  triad_nctx_release(env, (TriadNapiCtx *)data);",
    "}",
    "",
    "static TRIAD_UNUSED void triad_napi_drop_by_layout_id(TriadCtx *ctx, uint32_t layout_id, void *ptr) {",
    "  (void)ctx; (void)ptr;",
    ...emitDropByLayoutSwitch(reg.core, "ctx", "ptr"),
    "}",
    "",
    "static TRIAD_UNUSED int64_t triad_napi_count_allocs_by_layout_id(uint32_t layout_id, const void *ptr) {",
    "  (void)ptr;",
    ...emitCountAllocsByLayoutSwitch(reg.core, "ptr"),
    "}",
    "",
    "static inline TRIAD_UNUSED void triad_napi_dispose_root_handle(TriadHandle *h) {",
    "  if (h->alive && !h->is_view) {",
    "    h->alive = false;",
    "    h->nctx->core.live_managed_handles -= h->owned_allocs;",
    "    h->owned_allocs = 0;",
    "    triad_napi_drop_by_layout_id(&h->nctx->core, h->layout_id, h->payload_ptr);",
    "  }",
    "}",
    "",
    "static TRIAD_UNUSED void triad_handle_release(napi_env env, TriadHandle *h) {",
    "  if (!h) return;",
    "  if (--h->refcount == 0u) {",
    "    if (h->is_view) {",
    "      TriadHandle *root = h->root;",
    "      free(h);",
    "      triad_handle_release(env, root);",
    "    } else {",
    "      TriadNapiCtx *nctx = h->nctx;",
    "      triad_napi_dispose_root_handle(h);",
    "      free(h);",
    "      triad_nctx_release(env, nctx);",
    "    }",
    "  }",
    "}",
    "",
    "static TRIAD_UNUSED void triad_handle_finalize(napi_env env, void *data, void *hint) {",
    "  (void)hint;",
    "  triad_handle_release(env, (TriadHandle *)data);",
    "}",
    "",
    "static TRIAD_UNUSED napi_value triad_napi_throw_trap(napi_env env, TriadNapiCtx *nctx) {",
    "  bool is_pending = false;",
    "  napi_is_exception_pending(env, &is_pending);",
    "  if (is_pending) {",
    "    triad_clear_trap(&nctx->core);",
    "    return NULL;",
    "  }",
    "  int32_t code = nctx->core.trap_code ? nctx->core.trap_code : 6;",
    "  int32_t line = nctx->core.trap_line;",
    "  int32_t col = nctx->core.trap_col;",
    '  const char *msg = nctx->core.trap_msg ? nctx->core.trap_msg : "runtime trap";',
    "  const char *file = nctx->core.trap_file;",
    "  char code_str[8];",
    '  snprintf(code_str, sizeof(code_str), "T%03d", code);',
    "  /* Copy message/file to stack before clearing trap (in case they point to caller stack) */",
    "  char msg_copy[256];",
    '  snprintf(msg_copy, sizeof(msg_copy), "%s", msg);',
    "  char file_copy[512];",
    "  if (file) snprintf(file_copy, sizeof(file_copy), \"%s\", file);",
    "  else file_copy[0] = '\\0';",
    "  triad_clear_trap(&nctx->core);",
    "#if defined(TRIAD_MUTATE) && TRIAD_MUTATE",
    "  if (code == TRIAD_TRAP_MUT_TIMEOUT || code == TRIAD_TRAP_OWN_REQ) {",
    "    napi_ref cb_ref = (code == TRIAD_TRAP_MUT_TIMEOUT) ? nctx->mut_timeout_fn_ref : nctx->own_req_fn_ref;",
    "    if (cb_ref) {",
    "      napi_value cb_fn = NULL;",
    "      if (napi_get_reference_value(env, cb_ref, &cb_fn) == napi_ok && cb_fn) {",
    "        napi_value argv[2];",
    "        napi_create_string_utf8(env, msg_copy, NAPI_AUTO_LENGTH, &argv[0]);",
    "        size_t argc = 1u;",
    "        if (line > 0) {",
    "          napi_value pos_obj, f_val, l_val, c_val;",
    "          napi_create_object(env, &pos_obj);",
    "          napi_create_string_utf8(env, file_copy, NAPI_AUTO_LENGTH, &f_val);",
    "          napi_create_int32(env, line, &l_val);",
    "          napi_create_int32(env, col, &c_val);",
    '          napi_set_named_property(env, pos_obj, "file", f_val);',
    '          napi_set_named_property(env, pos_obj, "line", l_val);',
    '          napi_set_named_property(env, pos_obj, "col", c_val);',
    "          argv[1] = pos_obj;",
    "          argc = 2u;",
    "        }",
    "        napi_value undef, ignored;",
    "        napi_get_undefined(env, &undef);",
    "        napi_call_function(env, undef, cb_fn, argc, argv, &ignored);",
    "        napi_is_exception_pending(env, &is_pending);",
    "        if (is_pending) return NULL;",
    "      }",
    "    }",
    '    napi_throw_error(env, code == TRIAD_TRAP_MUT_TIMEOUT ? "TRIAD_MUT_TIMEOUT" : "TRIAD_OWN_REQ", msg_copy);',
    "    return NULL;",
    "  }",
    "#endif",
    "  if (nctx->trap_fn_ref) {",
    "    napi_value trap_fn = NULL;",
    "    if (napi_get_reference_value(env, nctx->trap_fn_ref, &trap_fn) == napi_ok && trap_fn) {",
    "      napi_value argv[3];",
    "      napi_create_string_utf8(env, code_str, NAPI_AUTO_LENGTH, &argv[0]);",
    "      napi_create_string_utf8(env, msg_copy, NAPI_AUTO_LENGTH, &argv[1]);",
    "      size_t argc = 2u;",
    "      if (line > 0) {",
    "        napi_value pos_obj, f_val, l_val, c_val;",
    "        napi_create_object(env, &pos_obj);",
    "        napi_create_string_utf8(env, file_copy, NAPI_AUTO_LENGTH, &f_val);",
    "        napi_create_int32(env, line, &l_val);",
    "        napi_create_int32(env, col, &c_val);",
    '        napi_set_named_property(env, pos_obj, "file", f_val);',
    '        napi_set_named_property(env, pos_obj, "line", l_val);',
    '        napi_set_named_property(env, pos_obj, "col", c_val);',
    "        argv[2] = pos_obj;",
    "        argc = 3u;",
    "      }",
    "      napi_value undef, ignored;",
    "      napi_get_undefined(env, &undef);",
    "      napi_call_function(env, undef, trap_fn, argc, argv, &ignored);",
    "      napi_is_exception_pending(env, &is_pending);",
    "      if (is_pending) return NULL;",
    "    }",
    "  }",
    "  char buf[1024];",
    "  if (line > 0) {",
    '    snprintf(buf, sizeof(buf), "[%s] %s at %s:%d:%d", code_str, msg_copy, file_copy[0] ? file_copy : "<native>", line, col);',
    "  } else {",
    '    snprintf(buf, sizeof(buf), "[%s] %s", code_str, msg_copy);',
    "  }",
    "  napi_throw_error(env, code_str, buf);",
    "  return NULL;",
    "}",
    "",
    "static TRIAD_UNUSED bool triad_napi_check_pending(napi_env env) {",
    "  bool pending = false;",
    "  napi_is_exception_pending(env, &pending);",
    "  return pending;",
    "}",
    "",
    "static TRIAD_UNUSED napi_value triad_ctor_guard(napi_env env, napi_callback_info info) {",
    "  size_t argc = 1u;",
    "  napi_value argv[1];",
    "  napi_value this_arg;",
    "  napi_get_cb_info(env, info, &argc, argv, &this_arg, NULL);",
    "  void *ext = NULL;",
    "  if (argc != 1u || napi_get_value_external(env, argv[0], &ext) != napi_ok || ext != (void *)&TRIAD_CTOR_SENTINEL) {",
    '    napi_throw_type_error(env, NULL, "Triad native handles cannot be constructed directly");',
    "    return NULL;",
    "  }",
    "  return this_arg;",
    "}",
    "",
    "static TRIAD_UNUSED bool triad_napi_unwrap_handle(napi_env env, napi_value val, TriadHandle **out) {",
    "  *out = NULL;",
    "  napi_valuetype vt;",
    "  if (napi_typeof(env, val, &vt) != napi_ok || vt != napi_object) return false;",
    "  bool tagged = false;",
    "  if (napi_check_object_type_tag(env, val, &TRIAD_HANDLE_TAG, &tagged) != napi_ok || !tagged) return false;",
    "  void *raw = NULL;",
    "  if (napi_unwrap(env, val, &raw) != napi_ok || !raw) return false;",
    "  *out = (TriadHandle *)raw;",
    "  return true;",
    "}",
    "",
    "static TRIAD_UNUSED bool triad_napi_handle_is_valid(const TriadHandle *h) {",
    "  if (!h || !h->root || !h->root->alive) return false;",
    "  if (h->is_view && h->epoch != h->root->epoch) return false;",
    "  if (h->kind == TRIAD_HK_SLICE && h->slice_epoch != h->root->slice_epoch) return false;",
    "  return true;",
    "}",
    "",
    "static TRIAD_UNUSED TriadHandle *triad_napi_check_this(",
    "  napi_env env, napi_value this_arg, uint32_t kind, uint32_t layout_id, uint32_t class_id",
    ") {",
    "  TriadHandle *h = NULL;",
    "  if (!triad_napi_unwrap_handle(env, this_arg, &h) || h->kind != kind || h->layout_id != layout_id ||",
    "      h->class_id != class_id) {",
    '    napi_throw_type_error(env, NULL, "Invalid Triad handle receiver");',
    "    return NULL;",
    "  }",
    "  return h;",
    "}",
    "",
    "static TRIAD_UNUSED napi_value triad_napi_wrap_handle(napi_env env, TriadNapiCtx *nctx, uint32_t class_id, TriadHandle *h) {",
    "  napi_value ctor = NULL;",
    "  if (napi_get_reference_value(env, nctx->ctor_refs[class_id], &ctor) != napi_ok || !ctor) {",
    "    triad_handle_release(env, h);",
    "    return NULL;",
    "  }",
    "  napi_value tok = NULL;",
    "  if (napi_create_external(env, (void *)&TRIAD_CTOR_SENTINEL, NULL, NULL, &tok) != napi_ok) {",
    "    triad_handle_release(env, h);",
    "    return NULL;",
    "  }",
    "  napi_value obj = NULL;",
    "  if (napi_new_instance(env, ctor, 1u, &tok, &obj) != napi_ok) {",
    "    triad_handle_release(env, h);",
    "    return NULL;",
    "  }",
    "  if (napi_type_tag_object(env, obj, &TRIAD_HANDLE_TAG) != napi_ok ||",
    "      napi_wrap(env, obj, h, triad_handle_finalize, NULL, NULL) != napi_ok) {",
    "    triad_handle_release(env, h);",
    "    return NULL;",
    "  }",
    "  return obj;",
    "}",
    "",
    "static TRIAD_UNUSED TriadHandle *triad_napi_alloc_root_handle(",
    "  TriadNapiCtx *nctx, uint32_t kind, uint32_t class_id, uint32_t layout_id, uint32_t elem_size, size_t payload_size, const void *src_val, const char *label",
    ") {",
    "  size_t hdr_aligned = (sizeof(TriadHandle) + 15u) & ~(size_t)15u;",
    "  uint8_t *mem = (uint8_t *)calloc(1u, hdr_aligned + payload_size);",
    "  if (!mem) return NULL;",
    "  TriadHandle *h = (TriadHandle *)(void *)mem;",
    "  h->kind = kind;",
    "  h->class_id = class_id;",
    "  h->layout_id = layout_id;",
    "  h->elem_size = elem_size;",
    "  h->epoch = 1u;",
    "  h->slice_epoch = 1u;",
    "  h->refcount = 1u;",
    "  h->is_view = false;",
    "  h->alive = true;",
    "  h->payload_size = payload_size;",
    "  h->nctx = nctx;",
    "  h->root = h;",
    "  h->payload_ptr = mem + hdr_aligned;",
    "  h->label = label;",
    "  memcpy(h->payload_ptr, src_val, payload_size);",
    "  nctx->core.refcount++;",
    "  h->owned_allocs = triad_napi_count_allocs_by_layout_id(layout_id, h->payload_ptr);",
    "  nctx->core.live_managed_handles += h->owned_allocs;",
    "  return h;",
    "}",
    "",
    "static TRIAD_UNUSED TriadHandle *triad_napi_alloc_view_handle(",
    "  TriadHandle *parent, uint32_t kind, uint32_t class_id, uint32_t layout_id, uint32_t elem_size, void *payload_ptr, uint32_t slice_offset, uint32_t slice_len, const char *label",
    ") {",
    "  TriadHandle *vh = (TriadHandle *)calloc(1u, sizeof(TriadHandle));",
    "  if (!vh) return NULL;",
    "  vh->kind = kind;",
    "  vh->class_id = class_id;",
    "  vh->layout_id = layout_id;",
    "  vh->elem_size = elem_size;",
    "  vh->slice_offset = slice_offset;",
    "  vh->slice_len = slice_len;",
    "  vh->epoch = parent->root->epoch;",
    "  vh->slice_epoch = parent->root->slice_epoch;",
    "  vh->refcount = 1u;",
    "  vh->is_view = true;",
    "  vh->alive = true;",
    "  vh->nctx = parent->nctx;",
    "  vh->root = parent->root;",
    "  vh->root->refcount++;",
    "  vh->payload_ptr = payload_ptr;",
    "  vh->label = label;",
    "  return vh;",
    "}",
    "",
    "static TRIAD_UNUSED bool triad_napi_record_move(",
    "  TriadNapiCtx *nctx, TriadPendingMoves *moves, TriadHandle *h, void *dst, size_t size",
    ") {",
    "  if (!moves) {",
    '    triad_set_trap(&nctx->core, 8, 0, 0, "cannot move handle in this context", NULL);',
    "    return false;",
    "  }",
    "  for (size_t i = 0u; i < moves->len; i++) {",
    "    if (moves->items[i].h == h) {",
    '      triad_set_trap(&nctx->core, 8, 0, 0, "handle moved more than once in single call", NULL);',
    "      return false;",
    "    }",
    "  }",
    "  if (moves->len >= moves->cap) {",
    '    triad_set_trap(&nctx->core, 6, 0, 0, "pending move buffer overflow", NULL);',
    "    return false;",
    "  }",
    "  moves->items[moves->len++] = (TriadPendingMove){ h, dst, size };",
    "  return true;",
    "}",
    "",
    "static TRIAD_UNUSED void triad_napi_commit_moves(TriadNapiCtx *nctx, const TriadPendingMoves *moves) {",
    "  for (size_t i = 0u; i < moves->len; i++) {",
    "    TriadHandle *h = moves->items[i].h;",
    "    memcpy(moves->items[i].dst, h->payload_ptr, moves->items[i].size);",
    "    h->alive = false;",
    "    nctx->core.live_managed_handles -= h->owned_allocs;",
    "    h->owned_allocs = 0;",
    "    if (h->payload_ptr && h->payload_size > 0u) {",
    "      memset(h->payload_ptr, 0, h->payload_size);",
    "    }",
    "  }",
    "}",
    "",
    "static TRIAD_UNUSED napi_value triad_napi_handle_dispose(napi_env env, napi_callback_info info) {",
    "  napi_value this_arg;",
    "  napi_get_cb_info(env, info, NULL, NULL, &this_arg, NULL);",
    "  TriadHandle *h = NULL;",
    "  if (!triad_napi_unwrap_handle(env, this_arg, &h)) {",
    '    napi_throw_type_error(env, NULL, "Invalid Triad native handle");',
    "    return NULL;",
    "  }",
    "  if (h->is_view) {",
    '    triad_set_trap(&h->nctx->core, 8, 0, 0, "cannot dispose parent-bound view", NULL);',
    "    return triad_napi_throw_trap(env, h->nctx);",
    "  }",
    "  triad_napi_dispose_root_handle(h);",
    "  napi_value undef; napi_get_undefined(env, &undef); return undef;",
    "}",
    "",
    "static TRIAD_UNUSED napi_value triad_napi_handle_to_string(napi_env env, napi_callback_info info) {",
    "  napi_value this_arg;",
    "  napi_get_cb_info(env, info, NULL, NULL, &this_arg, NULL);",
    "  TriadHandle *h = NULL;",
    "  if (!triad_napi_unwrap_handle(env, this_arg, &h)) {",
    "    napi_value s; napi_create_string_utf8(env, \"[TriadHandle]\", NAPI_AUTO_LENGTH, &s); return s;",
    "  }",
    "  char buf[96];",
    "  bool valid = triad_napi_handle_is_valid(h);",
    '  snprintf(buf, sizeof(buf), "[%s%s]", h->label ? h->label : "TriadHandle", valid ? "" : "(disposed)");',
    "  napi_value s; napi_create_string_utf8(env, buf, NAPI_AUTO_LENGTH, &s); return s;",
    "}",
    "",
    "/* ---- Checked primitive boundary unmarshalers (T003) ---- */",
    "static TRIAD_UNUSED bool triad_napi_get_double_int(napi_env env, TriadNapiCtx *nctx, napi_value v, double min_v, double max_v, double *out) {",
    "  napi_valuetype vt;",
    "  if (napi_typeof(env, v, &vt) != napi_ok || vt != napi_number) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected number for integer boundary value", NULL);',
    "    return false;",
    "  }",
    "  double d = 0.0;",
    "  if (napi_get_value_double(env, v, &d) != napi_ok) return false;",
    "  if (!isfinite(d) || trunc(d) != d || d < min_v || d > max_v) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "integer boundary value out of range or non-integer", NULL);',
    "    return false;",
    "  }",
    "  *out = d;",
    "  return true;",
    "}",
    "",
    "static TRIAD_UNUSED bool triad_napi_get_i64(napi_env env, TriadNapiCtx *nctx, napi_value v, int64_t *out) {",
    "  napi_valuetype vt;",
    "  if (napi_typeof(env, v, &vt) != napi_ok || vt != napi_bigint) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected bigint for i64 boundary value", NULL);',
    "    return false;",
    "  }",
    "  bool lossless = false;",
    "  if (napi_get_value_bigint_int64(env, v, out, &lossless) != napi_ok) return false;",
    "  if (!lossless) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "bigint value out of i64 range", NULL);',
    "    return false;",
    "  }",
    "  return true;",
    "}",
    "",
    "static TRIAD_UNUSED bool triad_napi_get_u64(napi_env env, TriadNapiCtx *nctx, napi_value v, uint64_t *out) {",
    "  napi_valuetype vt;",
    "  if (napi_typeof(env, v, &vt) != napi_ok || vt != napi_bigint) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected bigint for u64 boundary value", NULL);',
    "    return false;",
    "  }",
    "  bool lossless = false;",
    "  if (napi_get_value_bigint_uint64(env, v, out, &lossless) != napi_ok) return false;",
    "  if (!lossless) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "bigint value out of u64 range", NULL);',
    "    return false;",
    "  }",
    "  return true;",
    "}",
    "",
    "static TRIAD_UNUSED bool triad_napi_get_f64(napi_env env, TriadNapiCtx *nctx, napi_value v, double *out) {",
    "  napi_valuetype vt;",
    "  if (napi_typeof(env, v, &vt) != napi_ok || vt != napi_number) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected number for float boundary value", NULL);',
    "    return false;",
    "  }",
    "  return napi_get_value_double(env, v, out) == napi_ok;",
    "}",
    "",
    "static TRIAD_UNUSED bool triad_napi_get_bool(napi_env env, TriadNapiCtx *nctx, napi_value v, bool *out) {",
    "  napi_valuetype vt;",
    "  if (napi_typeof(env, v, &vt) != napi_ok || vt != napi_boolean) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected boolean boundary value", NULL);',
    "    return false;",
    "  }",
    "  return napi_get_value_bool(env, v, out) == napi_ok;",
    "}",
    "",
    "static TRIAD_UNUSED bool triad_napi_get_u32(napi_env env, TriadNapiCtx *nctx, napi_value v, uint32_t *out) {",
    "  double d = 0.0;",
    "  if (!triad_napi_get_double_int(env, nctx, v, 0.0, 4294967295.0, &d)) return false;",
    "  *out = (uint32_t)d;",
    "  return true;",
    "}",
    "",
    "static TRIAD_UNUSED bool triad_napi_is_plain_object(napi_env env, napi_value v) {",
    "  napi_valuetype vt;",
    "  return napi_typeof(env, v, &vt) == napi_ok && vt == napi_object;",
    "}",
    "",
    "static TRIAD_UNUSED bool triad_napi_match_str_table(",
    "  napi_env env, TriadNapiCtx *nctx, napi_value v, const char *const *strs, const size_t *lens, size_t count, size_t max_len, uint32_t *out_idx",
    ") {",
    "  napi_valuetype vt;",
    "  if (napi_typeof(env, v, &vt) != napi_ok || vt != napi_string) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected string literal value", NULL);',
    "    return false;",
    "  }",
    "  size_t slen = 0u;",
    "  if (napi_get_value_string_utf8(env, v, NULL, 0u, &slen) != napi_ok) return false;",
    "  if (slen > max_len) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "unexpected string literal value", NULL);',
    "    return false;",
    "  }",
    "  char *buf = (char *)malloc(slen + 1u);",
    '  if (!buf) { triad_set_trap(&nctx->core, 6, 0, 0, "out of memory", NULL); return false; }',
    "  size_t copied = 0u;",
    "  if (napi_get_value_string_utf8(env, v, buf, slen + 1u, &copied) != napi_ok) { free(buf); return false; }",
    "  for (size_t i = 0u; i < count; i++) {",
    "    if (copied == lens[i] && (lens[i] == 0u || memcmp(buf, strs[i], lens[i]) == 0)) {",
    "      free(buf);",
    "      *out_idx = (uint32_t)i;",
    "      return true;",
    "    }",
    "  }",
    "  free(buf);",
    '  triad_set_trap(&nctx->core, 3, 0, 0, "unexpected string literal value", NULL);',
    "  return false;",
    "}",
    "",
  ];
  return out.join("\n");
}

function emitMarshalHelpers(reg: NapiRegistry): string {
  const out: string[] = ["/* ---- C -> JS Marshalers ---- */"];
  for (const m of reg.marshals) {
    const t = m.ty;
    const fn = `triad_napi_marshal_${m.id}`;
    const cT = reg.core.cValType(t);
    out.push(
      `static TRIAD_UNUSED bool ${fn}(napi_env env, TriadNapiCtx *nctx, ${cT} val, napi_value *out) {`,
      "  (void)env; (void)nctx; (void)val; (void)out;",
    );
    switch (t.k) {
      case "void":
      case "never":
      case "undefined":
      case "alloc":
      case "ffi":
        out.push("  return napi_get_undefined(env, out) == napi_ok;");
        break;
      case "null":
        out.push("  return napi_get_null(env, out) == napi_ok;");
        break;
      case "bool":
        out.push("  return napi_get_boolean(env, val, out) == napi_ok;");
        break;
      case "num":
        if (t.name === "i8" || t.name === "i16" || t.name === "i32") {
          out.push("  return napi_create_int32(env, (int32_t)val, out) == napi_ok;");
        } else if (t.name === "u8" || t.name === "u16" || t.name === "u32" || t.name === "usize") {
          out.push("  return napi_create_uint32(env, (uint32_t)val, out) == napi_ok;");
        } else if (t.name === "i64") {
          out.push("  return napi_create_bigint_int64(env, val, out) == napi_ok;");
        } else if (t.name === "u64") {
          out.push("  return napi_create_bigint_uint64(env, val, out) == napi_ok;");
        } else {
          out.push("  return napi_create_double(env, (double)val, out) == napi_ok;");
        }
        break;
      case "strLit": {
        const len = Buffer.byteLength(t.value, "utf8");
        out.push(`  return napi_create_string_utf8(env, ${cStringLiteral(t.value)}, ${len}u, out) == napi_ok;`);
        break;
      }
      case "strLitUnion": {
        out.push("  switch (val) {");
        for (let i = 0; i < t.values.length; i++) {
          const s = t.values[i]!;
          const len = Buffer.byteLength(s, "utf8");
          out.push(`    case ${i}u: return napi_create_string_utf8(env, ${cStringLiteral(s)}, ${len}u, out) == napi_ok;`);
        }
        out.push("    default: return napi_get_undefined(env, out) == napi_ok;", "  }");
        break;
      }
      case "handle":
        out.push(
          "  napi_value obj, tv, pid, idx, gen;",
          "  if (napi_create_object(env, &obj) != napi_ok ||",
          "      napi_get_boolean(env, true, &tv) != napi_ok ||",
          "      napi_create_uint32(env, val.pool_id, &pid) != napi_ok ||",
          "      napi_create_uint32(env, val.index, &idx) != napi_ok ||",
          "      napi_create_uint32(env, val.gen, &gen) != napi_ok) return false;",
          "  napi_property_descriptor props[4] = {",
          '    { "__triadHandle", NULL, NULL, NULL, NULL, tv, napi_default_jsproperty, NULL },',
          '    { "poolId", NULL, NULL, NULL, NULL, pid, napi_default_jsproperty, NULL },',
          '    { "index", NULL, NULL, NULL, NULL, idx, napi_default_jsproperty, NULL },',
          '    { "gen", NULL, NULL, NULL, NULL, gen, napi_default_jsproperty, NULL },',
          "  };",
          "  if (napi_define_properties(env, obj, 4u, props) != napi_ok) return false;",
          "  *out = obj;",
          "  return true;",
        );
        break;
      case "arenaBuf":
        out.push(
          "  napi_value obj, tv, aid, off, len, dep, gen;",
          "  if (napi_create_object(env, &obj) != napi_ok ||",
          "      napi_get_boolean(env, true, &tv) != napi_ok ||",
          "      napi_create_uint32(env, val.arena_id, &aid) != napi_ok ||",
          "      napi_create_uint32(env, val.offset, &off) != napi_ok ||",
          "      napi_create_uint32(env, val.len, &len) != napi_ok ||",
          "      napi_create_uint32(env, val.depth, &dep) != napi_ok ||",
          "      napi_create_bigint_uint64(env, val.gen, &gen) != napi_ok) return false;",
          "  napi_property_descriptor props[6] = {",
          '    { "__triadArenaBuf", NULL, NULL, NULL, NULL, tv, napi_default_jsproperty, NULL },',
          '    { "arenaId", NULL, NULL, NULL, NULL, aid, napi_default_jsproperty, NULL },',
          '    { "offset", NULL, NULL, NULL, NULL, off, napi_default_jsproperty, NULL },',
          '    { "length", NULL, NULL, NULL, NULL, len, napi_default_jsproperty, NULL },',
          '    { "depth", NULL, NULL, NULL, NULL, dep, napi_default_jsproperty, NULL },',
          '    { "gen", NULL, NULL, NULL, NULL, gen, napi_default_jsproperty, NULL },',
          "  };",
          "  if (napi_define_properties(env, obj, 6u, props) != napi_ok) return false;",
          "  *out = obj;",
          "  return true;",
        );
        break;
      case "arenaMark":
        out.push(
          "  napi_value obj, tv, aid, off, dep, gen;",
          "  if (napi_create_object(env, &obj) != napi_ok ||",
          "      napi_get_boolean(env, true, &tv) != napi_ok ||",
          "      napi_create_uint32(env, val.arena_id, &aid) != napi_ok ||",
          "      napi_create_uint32(env, val.offset, &off) != napi_ok ||",
          "      napi_create_uint32(env, val.depth, &dep) != napi_ok ||",
          "      napi_create_bigint_uint64(env, val.gen, &gen) != napi_ok) return false;",
          "  napi_property_descriptor props[5] = {",
          '    { "__triadArenaMark", NULL, NULL, NULL, NULL, tv, napi_default_jsproperty, NULL },',
          '    { "arenaId", NULL, NULL, NULL, NULL, aid, napi_default_jsproperty, NULL },',
          '    { "offset", NULL, NULL, NULL, NULL, off, napi_default_jsproperty, NULL },',
          '    { "depth", NULL, NULL, NULL, NULL, dep, napi_default_jsproperty, NULL },',
          '    { "gen", NULL, NULL, NULL, NULL, gen, napi_default_jsproperty, NULL },',
          "  };",
          "  if (napi_define_properties(env, obj, 5u, props) != napi_ok) return false;",
          "  *out = obj;",
          "  return true;",
        );
        break;
      case "vec":
      case "pool":
      case "arena":
      case "ringTx":
      case "ringRx":
      case "chandle":
      case "record": {
        if (t.k === "record" && !t.ownedStruct) {
          const dropFn = reg.core.dropFnName(t);
          out.push(
            "  napi_value obj;",
            "  if (napi_create_object(env, &obj) != napi_ok) {",
            ...(dropFn ? [`    ${dropFn}(&nctx->core, &val);`] : []),
            "    return false;",
            "  }",
          );
          for (let fi = 0; fi < t.fields.length; fi++) {
            const f = t.fields[fi]!;
            const mf = reg.marshalFn(f.type);
            const remDrops: string[] = [];
            for (let ri = t.fields.length - 1; ri > fi; ri--) {
              const rf = t.fields[ri]!;
              const rDrop = reg.core.dropFnName(rf.type);
              if (rDrop) remDrops.push(`      ${rDrop}(&nctx->core, &val.${cFieldName(rf.name)});`);
            }
            out.push(
              "  {",
              "    napi_value fv = NULL;",
              `    if (!${mf}(env, nctx, val.${cFieldName(f.name)}, &fv)) {`,
              ...remDrops,
              "      return false;",
              "    }",
              `    napi_property_descriptor fd = { ${cStringLiteral(f.name)}, NULL, NULL, NULL, NULL, fv, napi_default_jsproperty, NULL };`,
              "    if (napi_define_properties(env, obj, 1u, &fd) != napi_ok) {",
              ...remDrops,
              "      return false;",
              "    }",
              "  }",
            );
          }
          out.push("  *out = obj;", "  return true;");
        } else {
          const hc = reg.handleClassOf(t);
          const elemSz = t.k === "vec" ? `(uint32_t)sizeof(${reg.core.cValType(t.elem)})` : "0u";
          const dropFn = reg.core.dropFnName(t);
          out.push(
            `  TriadHandle *h = triad_napi_alloc_root_handle(nctx, ${hc.kindEnum}, ${hc.classId}u, ${hc.layoutId}u, ${elemSz}, sizeof(${hc.cTypeName}), &val, ${cStringLiteral(hc.label)});`,
            "  if (!h) {",
            ...(dropFn ? [`    ${dropFn}(&nctx->core, &val);`] : []),
            '    triad_set_trap(&nctx->core, 6, 0, 0, "out of memory", NULL);',
            "    return false;",
            "  }",
            `  napi_value obj = triad_napi_wrap_handle(env, nctx, ${hc.classId}u, h);`,
            "  if (!obj) return false;",
            "  *out = obj;",
            "  return true;",
          );
        }
        break;
      }
      case "option": {
        const innerFn = reg.marshalFn(t.inner);
        const noneStmt = t.nullish === "null" ? "napi_get_null(env, out)" : "napi_get_undefined(env, out)";
        out.push(
          `  if (!val.some) return ${noneStmt} == napi_ok;`,
          `  return ${innerFn}(env, nctx, val.val, out);`,
        );
        break;
      }
      case "result": {
        const dropFn = reg.core.dropFnName(t);
        if (t.ok.k !== "never" || t.err.k !== "never") {
          out.push(
            "  napi_value obj;",
            "  if (napi_create_object(env, &obj) != napi_ok) {",
            ...(dropFn ? [`    ${dropFn}(&nctx->core, &val);`] : []),
            "    return false;",
            "  }",
          );
        }
        if (t.ok.k !== "never") {
          const okFn = reg.marshalFn(t.ok);
          const okDrop = reg.core.dropFnName(t.ok);
          out.push(
            "  if (val.tag == 1u) {",
            "    napi_value kv, vv;",
            '    if (napi_create_string_utf8(env, "ok", 2u, &kv) != napi_ok) {',
            ...(okDrop ? [`      ${okDrop}(&nctx->core, &val.u.ok);`] : []),
            "      return false;",
            "    }",
            `    if (!${okFn}(env, nctx, val.u.ok, &vv)) return false;`,
            "    napi_property_descriptor props[2] = {",
            '      { "kind", NULL, NULL, NULL, NULL, kv, napi_default_jsproperty, NULL },',
            '      { "value", NULL, NULL, NULL, NULL, vv, napi_default_jsproperty, NULL },',
            "    };",
            "    if (napi_define_properties(env, obj, 2u, props) != napi_ok) return false;",
            "    *out = obj; return true;",
            "  }",
          );
        }
        if (t.err.k !== "never") {
          const errFn = reg.marshalFn(t.err);
          const errDrop = reg.core.dropFnName(t.err);
          out.push(
            "  if (val.tag == 2u) {",
            "    napi_value kv, ev;",
            '    if (napi_create_string_utf8(env, "err", 3u, &kv) != napi_ok) {',
            ...(errDrop ? [`      ${errDrop}(&nctx->core, &val.u.err);`] : []),
            "      return false;",
            "    }",
            `    if (!${errFn}(env, nctx, val.u.err, &ev)) return false;`,
            "    napi_property_descriptor props[2] = {",
            '      { "kind", NULL, NULL, NULL, NULL, kv, napi_default_jsproperty, NULL },',
            '      { "error", NULL, NULL, NULL, NULL, ev, napi_default_jsproperty, NULL },',
            "    };",
            "    if (napi_define_properties(env, obj, 2u, props) != napi_ok) return false;",
            "    *out = obj; return true;",
            "  }",
          );
        }
        out.push(
          '  triad_set_trap(&nctx->core, 6, 0, 0, "uninitialized Result value", NULL);',
          "  return false;",
        );
        break;
      }
      case "taggedUnion": {
        const dropFn = reg.core.dropFnName(t);
        out.push(
          "  napi_value obj;",
          "  if (napi_create_object(env, &obj) != napi_ok) {",
          ...(dropFn ? [`    ${dropFn}(&nctx->core, &val);`] : []),
          "    return false;",
          "  }",
          "  switch (val.tag) {",
        );
        for (let i = 0; i < t.variants.length; i++) {
          const v = t.variants[i]!;
          out.push(`    case ${i + 1}u: {`);
          for (let fi = 0; fi < v.fields.length; fi++) {
            const f = v.fields[fi]!;
            const mf = reg.marshalFn(f.type);
            const remDrops: string[] = [];
            for (let ri = v.fields.length - 1; ri > fi; ri--) {
              const rf = v.fields[ri]!;
              const rDrop = reg.core.dropFnName(rf.type);
              if (rDrop) remDrops.push(`          ${rDrop}(&nctx->core, &val.u.v_${i}.${cFieldName(rf.name)});`);
            }
            out.push(
              "      {",
              "        napi_value fv = NULL;",
              `        if (!${mf}(env, nctx, val.u.v_${i}.${cFieldName(f.name)}, &fv)) {`,
              ...remDrops,
              "          return false;",
              "        }",
              `        napi_property_descriptor fd = { ${cStringLiteral(f.name)}, NULL, NULL, NULL, NULL, fv, napi_default_jsproperty, NULL };`,
              "        if (napi_define_properties(env, obj, 1u, &fd) != napi_ok) {",
              ...remDrops,
              "          return false;",
              "        }",
              "      }",
            );
          }
          out.push("      *out = obj; return true;", "    }");
        }
        out.push(
          "    default:",
          '      triad_set_trap(&nctx->core, 6, 0, 0, "uninitialized tagged union value", NULL);',
          "      return false;",
          "  }",
        );
        break;
      }
      default:
        out.push("  return napi_get_undefined(env, out) == napi_ok;");
        break;
    }
    out.push("}", "");
  }
  return out.join("\n");
}

function emitUnmarshalHelpers(reg: NapiRegistry): string {
  const out: string[] = ["/* ---- JS -> C Boundary Unmarshalers (T003 / T008) ---- */"];
  for (const m of reg.unmarshals) {
    const t = m.ty;
    const fn = `triad_napi_unmarshal_${m.id}`;
    const cT = reg.core.cValType(t);
    out.push(
      `static TRIAD_UNUSED bool ${fn}(napi_env env, TriadNapiCtx *nctx, napi_value js_val, ${cT} *out, TriadPendingMoves *moves) {`,
      "  (void)env; (void)nctx; (void)js_val; (void)moves;",
    );
    switch (t.k) {
      case "alloc":
      case "ffi":
      case "void":
        out.push("  *out = 0u; return true;");
        break;
      case "never":
        out.push(
          '  triad_set_trap(&nctx->core, 3, 0, 0, "cannot pass value for never type", NULL);',
          "  return false;",
        );
        break;
      case "undefined":
        out.push(
          "  napi_valuetype vt;",
          "  if (napi_typeof(env, js_val, &vt) != napi_ok || vt != napi_undefined) {",
          '    triad_set_trap(&nctx->core, 3, 0, 0, "expected undefined", NULL);',
          "    return false;",
          "  }",
          "  *out = 0u; return true;",
        );
        break;
      case "null":
        out.push(
          "  napi_valuetype vt;",
          "  if (napi_typeof(env, js_val, &vt) != napi_ok || vt != napi_null) {",
          '    triad_set_trap(&nctx->core, 3, 0, 0, "expected null", NULL);',
          "    return false;",
          "  }",
          "  *out = 0u; return true;",
        );
        break;
      case "bool":
        out.push("  return triad_napi_get_bool(env, nctx, js_val, out);");
        break;
      case "num": {
        const bounds: Record<string, readonly [string, string] | undefined> = {
          i8: ["-128.0", "127.0"],
          i16: ["-32768.0", "32767.0"],
          i32: ["-2147483648.0", "2147483647.0"],
          u8: ["0.0", "255.0"],
          u16: ["0.0", "65535.0"],
          u32: ["0.0", "4294967295.0"],
          usize: ["0.0", "4294967295.0"],
        };
        const b = bounds[t.name];
        if (b) {
          out.push(
            "  double d = 0.0;",
            `  if (!triad_napi_get_double_int(env, nctx, js_val, ${b[0]}, ${b[1]}, &d)) return false;`,
            `  *out = (${cT})d; return true;`,
          );
        } else if (t.name === "i64") {
          out.push("  return triad_napi_get_i64(env, nctx, js_val, out);");
        } else if (t.name === "u64") {
          out.push("  return triad_napi_get_u64(env, nctx, js_val, out);");
        } else if (t.name === "f32") {
          out.push(
            "  double d = 0.0;",
            "  if (!triad_napi_get_f64(env, nctx, js_val, &d)) return false;",
            "  *out = (float)d; return true;",
          );
        } else {
          out.push("  return triad_napi_get_f64(env, nctx, js_val, out);");
        }
        break;
      }
      case "strLit": {
        const len = Buffer.byteLength(t.value, "utf8");
        out.push(
          `  static const char *const strs[1] = { ${cStringLiteral(t.value)} };`,
          `  static const size_t lens[1] = { ${len}u };`,
          "  uint32_t idx = 0u;",
          `  if (!triad_napi_match_str_table(env, nctx, js_val, strs, lens, 1u, ${len}u, &idx)) return false;`,
          "  *out = 0u; return true;",
        );
        break;
      }
      case "strLitUnion": {
        const lens = t.values.map((s) => Buffer.byteLength(s, "utf8"));
        const maxLen = Math.max(0, ...lens);
        out.push(
          `  static const char *const strs[${t.values.length}] = { ${t.values.map(cStringLiteral).join(", ")} };`,
          `  static const size_t lens[${t.values.length}] = { ${lens.map((n) => `${n}u`).join(", ")} };`,
          `  return triad_napi_match_str_table(env, nctx, js_val, strs, lens, ${t.values.length}u, ${maxLen}u, out);`,
        );
        break;
      }
      case "handle":
        out.push(
          "  if (!triad_napi_is_plain_object(env, js_val)) {",
          '    triad_set_trap(&nctx->core, 3, 0, 0, "expected Handle object", NULL);',
          "    return false;",
          "  }",
          "  napi_value v_pid, v_idx, v_gen;",
          '  if (napi_get_named_property(env, js_val, "poolId", &v_pid) != napi_ok || triad_napi_check_pending(env)) return false;',
          '  if (napi_get_named_property(env, js_val, "index", &v_idx) != napi_ok || triad_napi_check_pending(env)) return false;',
          '  if (napi_get_named_property(env, js_val, "gen", &v_gen) != napi_ok || triad_napi_check_pending(env)) return false;',
          "  if (!triad_napi_get_u32(env, nctx, v_pid, &out->pool_id)) return false;",
          "  if (!triad_napi_get_u32(env, nctx, v_idx, &out->index)) return false;",
          "  if (!triad_napi_get_u32(env, nctx, v_gen, &out->gen)) return false;",
          "  return true;",
        );
        break;
      case "arenaBuf":
        out.push(
          "  if (!triad_napi_is_plain_object(env, js_val)) {",
          '    triad_set_trap(&nctx->core, 3, 0, 0, "expected ArenaBuf object", NULL);',
          "    return false;",
          "  }",
          "  napi_value v_aid, v_off, v_len, v_dep, v_gen;",
          '  if (napi_get_named_property(env, js_val, "arenaId", &v_aid) != napi_ok || triad_napi_check_pending(env)) return false;',
          '  if (napi_get_named_property(env, js_val, "offset", &v_off) != napi_ok || triad_napi_check_pending(env)) return false;',
          '  if (napi_get_named_property(env, js_val, "length", &v_len) != napi_ok || triad_napi_check_pending(env)) return false;',
          '  if (napi_get_named_property(env, js_val, "depth", &v_dep) != napi_ok || triad_napi_check_pending(env)) return false;',
          '  if (napi_get_named_property(env, js_val, "gen", &v_gen) != napi_ok || triad_napi_check_pending(env)) return false;',
          "  if (!triad_napi_get_u32(env, nctx, v_aid, &out->arena_id)) return false;",
          "  if (!triad_napi_get_u32(env, nctx, v_off, &out->offset)) return false;",
          "  if (!triad_napi_get_u32(env, nctx, v_len, &out->len)) return false;",
          "  if (!triad_napi_get_u32(env, nctx, v_dep, &out->depth)) return false;",
          "  if (!triad_napi_get_u64(env, nctx, v_gen, &out->gen)) return false;",
          "  return true;",
        );
        break;
      case "arenaMark":
        out.push(
          "  if (!triad_napi_is_plain_object(env, js_val)) {",
          '    triad_set_trap(&nctx->core, 3, 0, 0, "expected ArenaMark object", NULL);',
          "    return false;",
          "  }",
          "  napi_value v_aid, v_off, v_dep, v_gen;",
          '  if (napi_get_named_property(env, js_val, "arenaId", &v_aid) != napi_ok || triad_napi_check_pending(env)) return false;',
          '  if (napi_get_named_property(env, js_val, "offset", &v_off) != napi_ok || triad_napi_check_pending(env)) return false;',
          '  if (napi_get_named_property(env, js_val, "depth", &v_dep) != napi_ok || triad_napi_check_pending(env)) return false;',
          '  if (napi_get_named_property(env, js_val, "gen", &v_gen) != napi_ok || triad_napi_check_pending(env)) return false;',
          "  if (!triad_napi_get_u32(env, nctx, v_aid, &out->arena_id)) return false;",
          "  if (!triad_napi_get_u32(env, nctx, v_off, &out->offset)) return false;",
          "  if (!triad_napi_get_u32(env, nctx, v_dep, &out->depth)) return false;",
          "  if (!triad_napi_get_u64(env, nctx, v_gen, &out->gen)) return false;",
          "  return true;",
        );
        break;
      case "vec":
      case "pool":
      case "arena":
      case "ringTx":
      case "ringRx":
      case "chandle":
      case "record": {
        if (t.k === "record" && !t.ownedStruct) {
          out.push(
            "  if (!triad_napi_is_plain_object(env, js_val)) {",
            '    triad_set_trap(&nctx->core, 3, 0, 0, "expected record object", NULL);',
            "    return false;",
            "  }",
            `  *out = (${cT}){0};`,
          );
          for (const f of t.fields) {
            const uf = reg.unmarshalFn(f.type);
            out.push(
              "  {",
              "    napi_value fv = NULL;",
              `    if (napi_get_named_property(env, js_val, ${cStringLiteral(f.name)}, &fv) != napi_ok || triad_napi_check_pending(env)) return false;`,
              `    if (!${uf}(env, nctx, fv, &out->${cFieldName(f.name)}, moves)) return false;`,
              "  }",
            );
          }
          out.push("  return true;");
        } else {
          const hc = reg.handleClassOf(t);
          out.push(
            "  TriadHandle *h = NULL;",
            "  if (!triad_napi_unwrap_handle(env, js_val, &h)) {",
            '    triad_set_trap(&nctx->core, 3, 0, 0, "expected native handle", NULL);',
            "    return false;",
            "  }",
            `  if (h->kind != ${hc.kindEnum} || h->layout_id != ${hc.layoutId}u || !triad_napi_class_compat(h->class_id, ${hc.classId}u)) {`,
            '    triad_set_trap(&nctx->core, 3, 0, 0, "native handle type mismatch", NULL);',
            "    return false;",
            "  }",
            "  if (h->nctx != nctx) {",
            '    triad_set_trap(&nctx->core, 8, 0, 0, "native handle belongs to a different instance", NULL);',
            "    return false;",
            "  }",
            "  if (h->is_view || !h->alive) {",
            '    triad_set_trap(&nctx->core, 8, 0, 0, "use of moved, disposed, or borrowed native handle", NULL);',
            "    return false;",
            "  }",
            `  if (!triad_napi_record_move(nctx, moves, h, (void *)out, sizeof(${hc.cTypeName}))) return false;`,
            "  return true;",
          );
        }
        break;
      }
      case "option": {
        const innerFn = reg.unmarshalFn(t.inner);
        const nullishVt = t.nullish === "null" ? "napi_null" : "napi_undefined";
        out.push(
          "  napi_valuetype vt;",
          "  if (napi_typeof(env, js_val, &vt) != napi_ok) return false;",
          `  if (vt == ${nullishVt}) { *out = (${cT}){0}; return true; }`,
          `  *out = (${cT}){0};`,
          `  if (!${innerFn}(env, nctx, js_val, &out->val, moves)) return false;`,
          "  out->some = true;",
          "  return true;",
        );
        break;
      }
      case "result": {
        out.push(
          "  if (!triad_napi_is_plain_object(env, js_val)) {",
          '    triad_set_trap(&nctx->core, 3, 0, 0, "expected Result object", NULL);',
          "    return false;",
          "  }",
          "  napi_value kv = NULL;",
          '  if (napi_get_named_property(env, js_val, "kind", &kv) != napi_ok || triad_napi_check_pending(env)) return false;',
          '  static const char *const kstrs[2] = { "ok", "err" };',
          "  static const size_t klens[2] = { 2u, 3u };",
          "  uint32_t kidx = 0u;",
          "  if (!triad_napi_match_str_table(env, nctx, kv, kstrs, klens, 2u, 3u, &kidx)) return false;",
          `  *out = (${cT}){0};`,
          "  if (kidx == 0u) {",
        );
        if (t.ok.k === "never") {
          out.push(
            '    triad_set_trap(&nctx->core, 3, 0, 0, "Result ok payload is never", NULL);',
            "    return false;",
          );
        } else {
          const okFn = reg.unmarshalFn(t.ok);
          out.push(
            "    napi_value vv = NULL;",
            '    if (napi_get_named_property(env, js_val, "value", &vv) != napi_ok || triad_napi_check_pending(env)) return false;',
            `    if (!${okFn}(env, nctx, vv, &out->u.ok, moves)) return false;`,
            "    out->tag = 1u;",
            "    return true;",
          );
        }
        out.push("  } else {");
        if (t.err.k === "never") {
          out.push(
            '    triad_set_trap(&nctx->core, 3, 0, 0, "Result err payload is never", NULL);',
            "    return false;",
          );
        } else {
          const errFn = reg.unmarshalFn(t.err);
          out.push(
            "    napi_value ev = NULL;",
            '    if (napi_get_named_property(env, js_val, "error", &ev) != napi_ok || triad_napi_check_pending(env)) return false;',
            `    if (!${errFn}(env, nctx, ev, &out->u.err, moves)) return false;`,
            "    out->tag = 2u;",
            "    return true;",
          );
        }
        out.push("  }");
        break;
      }
      case "taggedUnion": {
        const tags = t.variants.map((v) => v.tag);
        const lens = tags.map((s) => Buffer.byteLength(s, "utf8"));
        const maxLen = Math.max(0, ...lens);
        out.push(
          "  if (!triad_napi_is_plain_object(env, js_val)) {",
          '    triad_set_trap(&nctx->core, 3, 0, 0, "expected tagged union object", NULL);',
          "    return false;",
          "  }",
          "  napi_value kv = NULL;",
          '  if (napi_get_named_property(env, js_val, "kind", &kv) != napi_ok || triad_napi_check_pending(env)) return false;',
          `  static const char *const kstrs[${tags.length}] = { ${tags.map(cStringLiteral).join(", ")} };`,
          `  static const size_t klens[${tags.length}] = { ${lens.map((n) => `${n}u`).join(", ")} };`,
          "  uint32_t kidx = 0u;",
          `  if (!triad_napi_match_str_table(env, nctx, kv, kstrs, klens, ${tags.length}u, ${maxLen}u, &kidx)) return false;`,
          `  *out = (${cT}){0};`,
          "  out->tag = kidx + 1u;",
          "  switch (kidx) {",
        );
        for (let i = 0; i < t.variants.length; i++) {
          const v = t.variants[i]!;
          out.push(`    case ${i}u: {`);
          for (const f of v.fields) {
            if (f.name === "kind") {
              out.push(`      out->u.v_${i}.${cFieldName(f.name)} = 0u;`);
              continue;
            }
            const uf = reg.unmarshalFn(f.type);
            out.push(
              "      {",
              "        napi_value fv = NULL;",
              `        if (napi_get_named_property(env, js_val, ${cStringLiteral(f.name)}, &fv) != napi_ok || triad_napi_check_pending(env)) return false;`,
              `        if (!${uf}(env, nctx, fv, &out->u.v_${i}.${cFieldName(f.name)}, moves)) return false;`,
              "      }",
            );
          }
          out.push("      return true;", "    }");
        }
        out.push("    default: return false;", "  }");
        break;
      }
      default:
        out.push(`  *out = ${reg.core.cZeroInit(t)}; return true;`);
        break;
    }
    out.push("}", "");
  }
  return out.join("\n");
}

function emitHandleClassMethods(reg: NapiRegistry): string {
  const out: string[] = ["/* ---- Handle Class Methods & Accessors ---- */"];

  const emitMethodHeader = (hc: HandleClassSpec, name: string, argc: number): void => {
    out.push(`static napi_value triad_hc_${hc.classId}_${name}(napi_env env, napi_callback_info info) {`);
    if (argc > 0) {
      out.push(
        `  size_t argc = ${argc}u; napi_value argv[${argc}]; napi_value this_arg;`,
        "  napi_get_cb_info(env, info, &argc, argv, &this_arg, NULL);",
      );
    } else {
      out.push("  napi_value this_arg; napi_get_cb_info(env, info, NULL, NULL, &this_arg, NULL);");
    }
    out.push(
      `  TriadHandle *h = triad_napi_check_this(env, this_arg, ${hc.kindEnum}, ${hc.layoutId}u, ${hc.classId}u);`,
      "  if (!h) return NULL;",
    );
    if (argc > 0) out.push("  napi_value undef; napi_get_undefined(env, &undef);");
  };

  const emitCheckAlive = (hc: HandleClassSpec): void => {
    if (hc.kind === "vec") {
      out.push(
        `  if (!triad_napi_handle_is_valid(h) || !((const ${hc.cTypeName} *)h->payload_ptr)->data) {`,
        '    triad_set_trap(&h->nctx->core, 8, 0, 0, "use of moved or disposed Vec", NULL);',
        "    return triad_napi_throw_trap(env, h->nctx);",
        "  }",
      );
    } else if (hc.kind === "pool") {
      out.push(
        `  if (!triad_napi_handle_is_valid(h) || !((const ${hc.cTypeName} *)h->payload_ptr)->buf) {`,
        '    triad_set_trap(&h->nctx->core, 8, 0, 0, "use of moved or disposed Pool", NULL);',
        "    return triad_napi_throw_trap(env, h->nctx);",
        "  }",
      );
    } else if (hc.kind === "arena") {
      out.push(
        "  if (!triad_napi_handle_is_valid(h) || !((const triad_arena *)h->payload_ptr)->buf) {",
        '    triad_set_trap(&h->nctx->core, 8, 0, 0, "use of moved or disposed Arena", NULL);',
        "    return triad_napi_throw_trap(env, h->nctx);",
        "  }",
      );
    } else if (hc.kind === "ringTx" || hc.kind === "ringRx") {
      out.push(
        `  if (!triad_napi_handle_is_valid(h) || !((const ${hc.cTypeName} *)h->payload_ptr)->ring) {`,
        '    triad_set_trap(&h->nctx->core, 8, 0, 0, "use of moved or disposed Ring handle", NULL);',
        "    return triad_napi_throw_trap(env, h->nctx);",
        "  }",
      );
    } else {
      out.push(
        "  if (!triad_napi_handle_is_valid(h)) {",
        '    triad_set_trap(&h->nctx->core, 8, 0, 0, "use of moved or disposed native handle", NULL);',
        "    return triad_napi_throw_trap(env, h->nctx);",
        "  }",
      );
    }
  };

  const emitResolveSlice = (cid: number): void => {
    out.push(
      `  if (!triad_hc_${cid}_resolve(h, &sl)) {`,
      '    triad_set_trap(&h->nctx->core, 8, 0, 0, "use of invalidated Slice handle", NULL);',
      "    return triad_napi_throw_trap(env, h->nctx);",
      "  }",
    );
  };

  // Pre-emit Slice resolve helpers so both Vec and Slice handle methods (copyFrom / extendFromSlice) can call them regardless of classId order.
  for (const hc of reg.handleClasses) {
    if (hc.ty.k !== "slice") continue;
    const cid = hc.classId;
    const vecTy = vecT(hc.ty.elem) as Extract<StrictType, { readonly k: "vec" }>;
    const V = reg.core.cValType(vecTy);
    const S = reg.core.cValType(hc.ty);
    const E = reg.core.cValType(hc.ty.elem);
    out.push(
      `static TRIAD_UNUSED bool triad_hc_${cid}_resolve(const TriadHandle *h, ${S} *out) {`,
      "  if (!triad_napi_handle_is_valid(h)) return false;",
      `  const ${V} *v = (const ${V} *)h->payload_ptr;`,
      "  if (!v || !v->data) return false;",
      "  if ((uint64_t)h->slice_offset + (uint64_t)h->slice_len > (uint64_t)v->len) return false;",
      `  ${E} *base = (h->slice_offset > 0u) ? (v->data + h->slice_offset) : v->data;`,
      `  *out = (${S}){ base, h->slice_len };`,
      "  return true;",
      "}",
    );
  }

  for (const hc of reg.handleClasses) {
    const cid = hc.classId;
    const t = hc.ty;

    if (t.k === "vec" || t.k === "slice") {
      const isVec = t.k === "vec";
      const vecTy = (isVec ? t : vecT(t.elem)) as Extract<StrictType, { readonly k: "vec" }>;
      const slTy = (isVec ? sliceT(t.elem) : t) as Extract<StrictType, { readonly k: "slice" }>;
      const V = reg.core.cValType(vecTy);
      const S = reg.core.cValType(slTy);
      const E = reg.core.cValType(t.elem);
      const vpfx = reg.core.vecHelperPrefix(vecTy);
      const spfx = reg.core.sliceHelperPrefix(slTy);
      const slClass = isVec ? reg.handleClassOf(slTy) : hc;
      const vecClass = isVec ? hc : reg.handleClassOf(vecTy);
      const mElem = reg.marshalFn(t.elem);
      const uElem = reg.unmarshalFn(t.elem);

      const emitSlicePrelude = (): void => {
        if (isVec) {
          emitCheckAlive(hc);
        } else {
          out.push(`  ${S} sl;`);
          emitResolveSlice(cid);
        }
      };
      const emitSliceRevalidate = (): void => {
        if (isVec) emitCheckAlive(hc);
        else emitResolveSlice(cid);
      };
      const emitUnwrapSrcSlice = (srcVar: string): void => {
        out.push(
          "  TriadHandle *src_h = NULL;",
          "  if (argc < 1u || !triad_napi_unwrap_handle(env, argv[0], &src_h)) {",
          '    triad_set_trap(&h->nctx->core, 3, 0, 0, "expected Slice or Vec handle", NULL);',
          "    return triad_napi_throw_trap(env, h->nctx);",
          "  }",
          "  if (src_h->nctx != h->nctx) {",
          '    triad_set_trap(&h->nctx->core, 8, 0, 0, "native handle belongs to a different instance", NULL);',
          "    return triad_napi_throw_trap(env, h->nctx);",
          "  }",
          `  ${S} ${srcVar} = { NULL, 0u };`,
          `  if (src_h->kind == TRIAD_HK_SLICE && src_h->layout_id == ${slClass.layoutId}u && triad_napi_class_compat(src_h->class_id, ${slClass.classId}u)) {`,
          `    if (!triad_hc_${slClass.classId}_resolve(src_h, &${srcVar})) {`,
          '      triad_set_trap(&h->nctx->core, 8, 0, 0, "use of invalidated Slice handle", NULL);',
          "      return triad_napi_throw_trap(env, h->nctx);",
          "    }",
          `  } else if (src_h->kind == TRIAD_HK_VEC && src_h->layout_id == ${vecClass.layoutId}u && triad_napi_class_compat(src_h->class_id, ${vecClass.classId}u)) {`,
          `    if (!triad_napi_handle_is_valid(src_h) || !src_h->payload_ptr || !((const ${V} *)src_h->payload_ptr)->data) {`,
          '      triad_set_trap(&h->nctx->core, 8, 0, 0, "use of moved or disposed Vec handle", NULL);',
          "      return triad_napi_throw_trap(env, h->nctx);",
          "    }",
          `    ${srcVar} = ${vpfx}_as_slice((const ${V} *)src_h->payload_ptr);`,
          "  } else {",
          '    triad_set_trap(&h->nctx->core, 3, 0, 0, "Slice/Vec element type mismatch", NULL);',
          "    return triad_napi_throw_trap(env, h->nctx);",
          "  }",
        );
      };
      const sliceExpr = isVec ? `${vpfx}_as_slice((${V} *)h->payload_ptr)` : "sl";
      const constSliceExpr = isVec ? `${vpfx}_as_slice((const ${V} *)h->payload_ptr)` : "sl";
      const lenExpr = isVec ? `((const ${V} *)h->payload_ptr)->len` : "sl.len";
      const offsetExpr = isVec ? "start" : "h->slice_offset + start";

      // length getter
      emitMethodHeader(hc, "get_length", 0);
      emitSlicePrelude();
      out.push(`  napi_value r; napi_create_uint32(env, ${lenExpr}, &r); return r;`, "}");

      if (isVec) {
        emitMethodHeader(hc, "get_capacity", 0);
        emitCheckAlive(hc);
        out.push(`  napi_value r; napi_create_uint32(env, ((const ${V} *)h->payload_ptr)->cap, &r); return r;`, "}");
      }

      // get(i)
      emitMethodHeader(hc, "get", 1);
      emitSlicePrelude();
      out.push(
        "  uint32_t idx = 0u;",
        "  if (!triad_napi_get_u32(env, h->nctx, argc > 0u ? argv[0] : undef, &idx)) return triad_napi_throw_trap(env, h->nctx);",
      );
      emitSliceRevalidate();
      out.push(
        `  ${E} val = ${spfx}_get(&h->nctx->core, ${constSliceExpr}, idx, true, 0, 0, NULL);`,
        "  if (h->nctx->core.trap_code) return triad_napi_throw_trap(env, h->nctx);",
        "  napi_value out = NULL;",
        `  if (!${mElem}(env, h->nctx, val, &out)) return triad_napi_throw_trap(env, h->nctx);`,
        "  return out;",
        "}",
      );

      // set(i, val)
      emitMethodHeader(hc, "set", 2);
      emitSlicePrelude();
      out.push(
        "  uint32_t idx = 0u;",
        `  ${E} val = ${reg.core.cZeroInit(t.elem)};`,
        "  if (!triad_napi_get_u32(env, h->nctx, argc > 0u ? argv[0] : undef, &idx)) return triad_napi_throw_trap(env, h->nctx);",
        `  if (!${uElem}(env, h->nctx, argc > 1u ? argv[1] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
      );
      emitSliceRevalidate();
      out.push(
        `  ${spfx}_set(&h->nctx->core, ${sliceExpr}, idx, val, true, 0, 0, NULL);`,
        "  if (h->nctx->core.trap_code) return triad_napi_throw_trap(env, h->nctx);",
        "  return undef;",
        "}",
      );

      // fill(val)
      emitMethodHeader(hc, "fill", 1);
      emitSlicePrelude();
      out.push(
        `  ${E} val = ${reg.core.cZeroInit(t.elem)};`,
        `  if (!${uElem}(env, h->nctx, argc > 0u ? argv[0] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
      );
      emitSliceRevalidate();
      out.push(`  ${spfx}_fill(${sliceExpr}, val);`, "  return undef;", "}");

      // copyFrom(src)
      emitMethodHeader(hc, "copy_from", 1);
      emitSlicePrelude();
      emitUnwrapSrcSlice("src_sl");
      out.push(
        `  ${spfx}_copy_from(&h->nctx->core, ${sliceExpr}, src_sl, true, 0, 0, NULL);`,
        "  if (h->nctx->core.trap_code) return triad_napi_throw_trap(env, h->nctx);",
        "  return undef;",
        "}",
      );

      // borrowSlice(start, end)
      emitMethodHeader(hc, "borrow_slice", 2);
      emitSlicePrelude();
      out.push(
        "  uint32_t start = 0u, end = 0u;",
        "  if (!triad_napi_get_u32(env, h->nctx, argc > 0u ? argv[0] : undef, &start)) return triad_napi_throw_trap(env, h->nctx);",
        "  if (!triad_napi_get_u32(env, h->nctx, argc > 1u ? argv[1] : undef, &end)) return triad_napi_throw_trap(env, h->nctx);",
      );
      emitSliceRevalidate();
      out.push(
        `  if (start > end || end > ${lenExpr}) {`,
        '    triad_set_trap(&h->nctx->core, 2, 0, 0, "slice range out of bounds", NULL);',
        "    return triad_napi_throw_trap(env, h->nctx);",
        "  }",
        `  TriadHandle *sh = triad_napi_alloc_view_handle(h, TRIAD_HK_SLICE, ${slClass.classId}u, ${slClass.layoutId}u, (uint32_t)sizeof(${E}), h->payload_ptr, ${offsetExpr}, end - start, "TriadSlice");`,
        '  if (!sh) { triad_set_trap(&h->nctx->core, 6, 0, 0, "out of memory", NULL); return triad_napi_throw_trap(env, h->nctx); }',
        `  return triad_napi_wrap_handle(env, h->nctx, ${slClass.classId}u, sh);`,
        "}",
      );

      if (isVec) {
        const mOpt = reg.marshalFn(optionT(t.elem, "undefined"));

        // push(val)
        emitMethodHeader(hc, "push", 1);
        emitCheckAlive(hc);
        out.push(
          `  ${E} val = ${reg.core.cZeroInit(t.elem)};`,
          `  if (!${uElem}(env, h->nctx, argc > 0u ? argv[0] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
        );
        emitCheckAlive(hc);
        out.push(
          `  ${V} *v = (${V} *)h->payload_ptr;`,
          `  ${vpfx}_push(&h->nctx->core, v, val, 0, 0, NULL);`,
          "  if (h->nctx->core.trap_code) return triad_napi_throw_trap(env, h->nctx);",
          "  return undef;",
          "}",
        );

        // tryPush(val)
        emitMethodHeader(hc, "try_push", 1);
        emitCheckAlive(hc);
        out.push(
          `  ${E} val = ${reg.core.cZeroInit(t.elem)};`,
          `  if (!${uElem}(env, h->nctx, argc > 0u ? argv[0] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
        );
        emitCheckAlive(hc);
        out.push(
          `  bool ok = ${vpfx}_try_push((${V} *)h->payload_ptr, val);`,
          "  napi_value out; napi_get_boolean(env, ok, &out); return out;",
          "}",
        );

        // reserve(minCap)
        emitMethodHeader(hc, "reserve", 1);
        emitCheckAlive(hc);
        out.push(
          "  uint32_t min_cap = 0u;",
          "  if (!triad_napi_get_u32(env, h->nctx, argc > 0u ? argv[0] : undef, &min_cap)) return triad_napi_throw_trap(env, h->nctx);",
        );
        emitCheckAlive(hc);
        out.push(
          `  ${vpfx}_reserve(&h->nctx->core, (${V} *)h->payload_ptr, min_cap, 0, 0, NULL);`,
          "  if (h->nctx->core.trap_code) return triad_napi_throw_trap(env, h->nctx);",
          "  return undef;",
          "}",
        );

        // pop() (Decision 9: Vec<Option>.pop() is forbidden; bumps slice_epoch on shrink so slices cannot revive)
        const isOptElem = t.elem.k === "option" || t.elem.k === "null" || t.elem.k === "undefined";
        emitMethodHeader(hc, "pop", 0);
        emitCheckAlive(hc);
        if (isOptElem) {
          out.push(
            '  triad_set_trap(&h->nctx->core, 3, 0, 0, "Vec<Option>.pop() is forbidden", NULL);',
            "  return triad_napi_throw_trap(env, h->nctx);",
            "}",
          );
        } else {
          out.push(
            `  ${V} *v = (${V} *)h->payload_ptr;`,
            `  ${reg.core.cValType(optionT(t.elem, "undefined"))} res = ${vpfx}_pop(v);`,
            "  if (res.some) triad_napi_bump_epoch(&h->root->slice_epoch);",
            "  napi_value out = NULL;",
            `  if (!${mOpt}(env, h->nctx, res, &out)) return triad_napi_throw_trap(env, h->nctx);`,
            "  return out;",
            "}",
          );
        }

        // swapRemove(i) (bumps slice_epoch on shrink)
        emitMethodHeader(hc, "swap_remove", 1);
        emitCheckAlive(hc);
        out.push(
          "  uint32_t idx = 0u;",
          "  if (!triad_napi_get_u32(env, h->nctx, argc > 0u ? argv[0] : undef, &idx)) return triad_napi_throw_trap(env, h->nctx);",
        );
        emitCheckAlive(hc);
        out.push(
          `  ${E} val = ${vpfx}_swap_remove(&h->nctx->core, (${V} *)h->payload_ptr, idx, true, 0, 0, NULL);`,
          "  if (h->nctx->core.trap_code) return triad_napi_throw_trap(env, h->nctx);",
          "  triad_napi_bump_epoch(&h->root->slice_epoch);",
          "  napi_value out = NULL;",
          `  if (!${mElem}(env, h->nctx, val, &out)) return triad_napi_throw_trap(env, h->nctx);`,
          "  return out;",
          "}",
        );

        // extendFromSlice(src)
        emitMethodHeader(hc, "extend_from_slice", 1);
        emitCheckAlive(hc);
        emitUnwrapSrcSlice("src_sl");
        out.push(
          `  ${vpfx}_extend_from_slice(&h->nctx->core, (${V} *)h->payload_ptr, src_sl, 0, 0, NULL);`,
          "  if (h->nctx->core.trap_code) return triad_napi_throw_trap(env, h->nctx);",
          "  return undef;",
          "}",
        );

        // clear() (bumps slice_epoch so invalidated slices cannot silently revive after subsequent push)
        emitMethodHeader(hc, "clear", 0);
        emitCheckAlive(hc);
        out.push(
          `  ${vpfx}_clear((${V} *)h->payload_ptr);`,
          "  triad_napi_bump_epoch(&h->root->slice_epoch);",
          "  napi_value undef; napi_get_undefined(env, &undef); return undef;",
          "}",
        );
      }
      out.push("");
    } else if (t.k === "pool") {
      const P = hc.cTypeName;
      const E = reg.core.cValType(t.elem);
      const H = reg.core.cValType(handleT(t.elem));
      const ppfx = reg.core.poolHelperPrefix(t);
      const mElem = reg.marshalFn(t.elem);
      const uElem = reg.unmarshalFn(t.elem);
      const uHandle = reg.unmarshalFn(handleT(t.elem));
      const mOptH = reg.marshalFn(optionT(handleT(t.elem), "undefined"));

      // length & capacity getters
      emitMethodHeader(hc, "get_length", 0);
      emitCheckAlive(hc);
      out.push(`  napi_value r; napi_create_uint32(env, ((const ${P} *)h->payload_ptr)->len, &r); return r;`, "}");

      emitMethodHeader(hc, "get_capacity", 0);
      emitCheckAlive(hc);
      out.push(`  napi_value r; napi_create_uint32(env, ((const ${P} *)h->payload_ptr)->cap, &r); return r;`, "}");

      // insert(val)
      emitMethodHeader(hc, "insert", 1);
      emitCheckAlive(hc);
      out.push(
        `  ${E} val = ${reg.core.cZeroInit(t.elem)};`,
        `  if (!${uElem}(env, h->nctx, argc > 0u ? argv[0] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
      );
      emitCheckAlive(hc);
      out.push(
        `  ${reg.core.cValType(optionT(handleT(t.elem), "undefined"))} res = ${ppfx}_insert((${P} *)h->payload_ptr, val);`,
        "  napi_value out = NULL;",
        `  if (!${mOptH}(env, h->nctx, res, &out)) return triad_napi_throw_trap(env, h->nctx);`,
        "  return out;",
        "}",
      );

      // get(handle)
      emitMethodHeader(hc, "get", 1);
      emitCheckAlive(hc);
      out.push(
        `  ${H} ph = {0};`,
        `  if (!${uHandle}(env, h->nctx, argc > 0u ? argv[0] : undef, &ph, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
      );
      emitCheckAlive(hc);
      out.push(
        `  ${E} val = ${ppfx}_get(&h->nctx->core, (const ${P} *)h->payload_ptr, ph, 0, 0, NULL);`,
        "  if (h->nctx->core.trap_code) return triad_napi_throw_trap(env, h->nctx);",
        "  napi_value out = NULL;",
        `  if (!${mElem}(env, h->nctx, val, &out)) return triad_napi_throw_trap(env, h->nctx);`,
        "  return out;",
        "}",
      );

      // set(handle, val)
      emitMethodHeader(hc, "set", 2);
      emitCheckAlive(hc);
      out.push(
        `  ${H} ph = {0};`,
        `  ${E} val = ${reg.core.cZeroInit(t.elem)};`,
        `  if (!${uHandle}(env, h->nctx, argc > 0u ? argv[0] : undef, &ph, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
        `  if (!${uElem}(env, h->nctx, argc > 1u ? argv[1] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
      );
      emitCheckAlive(hc);
      out.push(
        `  ${ppfx}_set(&h->nctx->core, (${P} *)h->payload_ptr, ph, val, 0, 0, NULL);`,
        "  if (h->nctx->core.trap_code) return triad_napi_throw_trap(env, h->nctx);",
        "  return undef;",
        "}",
      );

      // remove(handle)
      emitMethodHeader(hc, "remove", 1);
      emitCheckAlive(hc);
      out.push(
        `  ${H} ph = {0};`,
        `  if (!${uHandle}(env, h->nctx, argc > 0u ? argv[0] : undef, &ph, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
      );
      emitCheckAlive(hc);
      out.push(
        `  ${E} val = ${ppfx}_remove(&h->nctx->core, (${P} *)h->payload_ptr, ph, 0, 0, NULL);`,
        "  if (h->nctx->core.trap_code) return triad_napi_throw_trap(env, h->nctx);",
        "  napi_value out = NULL;",
        `  if (!${mElem}(env, h->nctx, val, &out)) return triad_napi_throw_trap(env, h->nctx);`,
        "  return out;",
        "}",
      );

      // has(handle)
      emitMethodHeader(hc, "has", 1);
      emitCheckAlive(hc);
      out.push(
        `  ${H} ph = {0};`,
        `  if (!${uHandle}(env, h->nctx, argc > 0u ? argv[0] : undef, &ph, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
      );
      emitCheckAlive(hc);
      out.push(
        `  bool res = ${ppfx}_has((const ${P} *)h->payload_ptr, ph);`,
        "  napi_value out; napi_get_boolean(env, res, &out); return out;",
        "}",
      );

      // clear()
      emitMethodHeader(hc, "clear", 0);
      emitCheckAlive(hc);
      out.push(
        `  ${ppfx}_clear((${P} *)h->payload_ptr);`,
        "  napi_value undef; napi_get_undefined(env, &undef); return undef;",
        "}",
      );

      // firstHandle()
      emitMethodHeader(hc, "first_handle", 0);
      emitCheckAlive(hc);
      out.push(
        `  ${reg.core.cValType(optionT(handleT(t.elem), "undefined"))} res = ${ppfx}_first_handle((const ${P} *)h->payload_ptr);`,
        "  napi_value out = NULL;",
        `  if (!${mOptH}(env, h->nctx, res, &out)) return triad_napi_throw_trap(env, h->nctx);`,
        "  return out;",
        "}",
      );

      // nextHandle(handle)
      emitMethodHeader(hc, "next_handle", 1);
      emitCheckAlive(hc);
      out.push(
        `  ${H} ph = {0};`,
        `  if (!${uHandle}(env, h->nctx, argc > 0u ? argv[0] : undef, &ph, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
      );
      emitCheckAlive(hc);
      out.push(
        `  ${reg.core.cValType(optionT(handleT(t.elem), "undefined"))} res = ${ppfx}_next_handle(&h->nctx->core, (const ${P} *)h->payload_ptr, ph, 0, 0, NULL);`,
        "  if (h->nctx->core.trap_code) return triad_napi_throw_trap(env, h->nctx);",
        "  napi_value out = NULL;",
        `  if (!${mOptH}(env, h->nctx, res, &out)) return triad_napi_throw_trap(env, h->nctx);`,
        "  return out;",
        "}",
        "",
      );
    } else if (t.k === "arena") {
      // Arena exposes capacity, used, remaining, reset, dispose, [Symbol.dispose] in managed (alloc/view/mark/rewind are strict/rt-only).
      emitMethodHeader(hc, "get_capacity", 0);
      emitCheckAlive(hc);
      out.push(
        "  const triad_arena *a = (const triad_arena *)h->payload_ptr;",
        "  napi_value r; napi_create_uint32(env, a->cap, &r); return r;",
        "}",
      );
      emitMethodHeader(hc, "get_used", 0);
      emitCheckAlive(hc);
      out.push(
        "  const triad_arena *a = (const triad_arena *)h->payload_ptr;",
        "  napi_value r; napi_create_uint32(env, a->offset, &r); return r;",
        "}",
      );
      emitMethodHeader(hc, "get_remaining", 0);
      emitCheckAlive(hc);
      out.push(
        "  const triad_arena *a = (const triad_arena *)h->payload_ptr;",
        "  napi_value r; napi_create_uint32(env, a->cap - a->offset, &r); return r;",
        "}",
      );
      emitMethodHeader(hc, "reset", 0);
      emitCheckAlive(hc);
      out.push(
        "  triad_arena_reset((triad_arena *)h->payload_ptr);",
        "  napi_value undef; napi_get_undefined(env, &undef); return undef;",
        "}",
        "",
      );
    } else if (t.k === "ringTx") {
      const R = hc.cTypeName;
      const E = reg.core.cValType(t.elem);
      const rpfx = reg.core.ringTxHelperPrefix(t);
      const uElem = reg.unmarshalFn(t.elem);
      emitMethodHeader(hc, "get_capacity", 0);
      emitCheckAlive(hc);
      out.push(
        `  napi_value r; napi_create_uint32(env, ${rpfx}_cap((const ${R} *)h->payload_ptr), &r); return r;`,
        "}",
      );
      emitMethodHeader(hc, "push", 1);
      emitCheckAlive(hc);
      out.push(
        `  ${E} val = ${reg.core.cZeroInit(t.elem)};`,
        `  if (!${uElem}(env, h->nctx, argc > 0u ? argv[0] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
      );
      emitCheckAlive(hc);
      out.push(
        `  bool ok = ${rpfx}_push((${R} *)h->payload_ptr, val);`,
        "  napi_value out; napi_get_boolean(env, ok, &out); return out;",
        "}",
        "",
      );
    } else if (t.k === "ringRx") {
      const R = hc.cTypeName;
      const rpfx = reg.core.ringRxHelperPrefix(t);
      const mOpt = reg.marshalFn(optionT(t.elem, "undefined"));
      const isOptElem = t.elem.k === "option" || t.elem.k === "null" || t.elem.k === "undefined";
      emitMethodHeader(hc, "get_capacity", 0);
      emitCheckAlive(hc);
      out.push(
        `  napi_value r; napi_create_uint32(env, ${rpfx}_cap((const ${R} *)h->payload_ptr), &r); return r;`,
        "}",
      );
      emitMethodHeader(hc, "pop", 0);
      emitCheckAlive(hc);
      if (isOptElem) {
        out.push(
          '  triad_set_trap(&h->nctx->core, 3, 0, 0, "RingRx<Option>.pop() is forbidden", NULL);',
          "  return triad_napi_throw_trap(env, h->nctx);",
          "}",
          "",
        );
      } else {
        out.push(
          `  ${reg.core.cValType(optionT(t.elem, "undefined"))} res = ${rpfx}_pop((${R} *)h->payload_ptr);`,
          "  napi_value out = NULL;",
          `  if (!${mOpt}(env, h->nctx, res, &out)) return triad_napi_throw_trap(env, h->nctx);`,
          "  return out;",
          "}",
          "",
        );
      }
    } else if (t.k === "record" && t.ownedStruct) {
      const S = hc.cTypeName;
      for (const f of t.fields) {
        const fname = escapeCIdent(f.name);
        const cf = cFieldName(f.name);
        if (isOwnedStrictType(f.type)) {
          const fhc = reg.handleClassOf(f.type);
          const elemSz = f.type.k === "vec" ? `(uint32_t)sizeof(${reg.core.cValType(f.type.elem)})` : "0u";
          // Getter -> parent-bound view!
          emitMethodHeader(hc, `get_${fname}`, 0);
          emitCheckAlive(hc);
          out.push(
            `  ${S} *st = (${S} *)h->payload_ptr;`,
            `  TriadHandle *vh = triad_napi_alloc_view_handle(h, ${fhc.kindEnum}, ${fhc.classId}u, ${fhc.layoutId}u, ${elemSz}, &st->${cf}, 0u, 0u, ${cStringLiteral(fhc.label)});`,
            '  if (!vh) { triad_set_trap(&h->nctx->core, 6, 0, 0, "out of memory", NULL); return triad_napi_throw_trap(env, h->nctx); }',
            `  return triad_napi_wrap_handle(env, h->nctx, ${fhc.classId}u, vh);`,
            "}",
          );
          // Setter (only when !f.readonly): drops old field, moves new handle in, bumps root->epoch!
          if (!f.readonly) {
            const dropFn = reg.core.dropFnName(f.type)!;
            const countFn = reg.core.countAllocsFnName(f.type)!;
            emitMethodHeader(hc, `set_${fname}`, 1);
            emitCheckAlive(hc);
            out.push(
              "  TriadHandle *src = NULL;",
              "  if (argc < 1u || !triad_napi_unwrap_handle(env, argv[0], &src)) {",
              '    triad_set_trap(&h->nctx->core, 3, 0, 0, "expected native handle for OwnedStruct field assignment", NULL);',
              "    return triad_napi_throw_trap(env, h->nctx);",
              "  }",
              `  if (src->kind != ${fhc.kindEnum} || src->layout_id != ${fhc.layoutId}u || !triad_napi_class_compat(src->class_id, ${fhc.classId}u)) {`,
              '    triad_set_trap(&h->nctx->core, 3, 0, 0, "native handle type mismatch on OwnedStruct field assignment", NULL);',
              "    return triad_napi_throw_trap(env, h->nctx);",
              "  }",
              "  if (src->nctx != h->nctx || src->is_view || !src->alive || src->root == h->root) {",
              '    triad_set_trap(&h->nctx->core, 8, 0, 0, "invalid move into OwnedStruct field", NULL);',
              "    return triad_napi_throw_trap(env, h->nctx);",
              "  }",
              `  ${S} *st = (${S} *)h->payload_ptr;`,
              `  int64_t old_allocs = ${countFn}(&st->${cf});`,
              "  int64_t new_allocs = src->owned_allocs;",
              `  ${dropFn}(&h->nctx->core, &st->${cf});`,
              `  st->${cf} = *(const ${fhc.cTypeName} *)src->payload_ptr;`,
              `  memset(src->payload_ptr, 0, sizeof(${fhc.cTypeName}));`,
              "  src->alive = false;",
              "  src->owned_allocs = 0;",
              "  h->root->owned_allocs += (new_allocs - old_allocs);",
              "  h->nctx->core.live_managed_handles -= old_allocs;",
              "  triad_napi_bump_epoch(&h->root->epoch);",
              "  return undef;",
              "}",
            );
          }
        } else {
          // Copy field getter (+ setter if !f.readonly)
          const mf = reg.marshalFn(f.type);
          emitMethodHeader(hc, `get_${fname}`, 0);
          emitCheckAlive(hc);
          out.push(
            `  const ${S} *st = (const ${S} *)h->payload_ptr;`,
            "  napi_value out = NULL;",
            `  if (!${mf}(env, h->nctx, st->${cf}, &out)) return triad_napi_throw_trap(env, h->nctx);`,
            "  return out;",
            "}",
          );
          if (!f.readonly) {
            const uf = reg.unmarshalFn(f.type);
            emitMethodHeader(hc, `set_${fname}`, 1);
            emitCheckAlive(hc);
            out.push(
              `  ${reg.core.cValType(f.type)} val = ${reg.core.cZeroInit(f.type)};`,
              `  if (!${uf}(env, h->nctx, argc > 0u ? argv[0] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
            );
            emitCheckAlive(hc);
            out.push(`  ((${S} *)h->payload_ptr)->${cf} = val;`, "  return undef;", "}");
          }
        }
      }
      out.push("");
    }
  }
  return out.join("\n");
}

function emitHandleClassRegistrationFn(reg: NapiRegistry): string {
  const out: string[] = [
    "static bool triad_napi_init_handle_classes(napi_env env, TriadNapiCtx *nctx, napi_value handle_sym, napi_value dispose_sym) {",
    "  (void)env; (void)nctx; (void)handle_sym; (void)dispose_sym;",
  ];
  if (reg.handleClasses.length > 0) {
    out.push("  napi_value true_val; napi_get_boolean(env, true, &true_val);");
  }
  for (const hc of reg.handleClasses) {
    const cid = hc.classId;
    const t = hc.ty;
    const props: string[] = [
      "    { NULL, handle_sym, NULL, NULL, NULL, true_val, napi_default, NULL },",
      '    { "toString", NULL, triad_napi_handle_to_string, NULL, NULL, NULL, napi_default_method, NULL },',
    ];
    if (t.k !== "slice") {
      props.push(
        '    { "dispose", NULL, triad_napi_handle_dispose, NULL, NULL, NULL, napi_default_method, NULL },',
        "    { NULL, dispose_sym, triad_napi_handle_dispose, NULL, NULL, NULL, napi_default_method, NULL },",
      );
    }
    if (t.k === "vec") {
      props.push(
        `    { "length", NULL, NULL, triad_hc_${cid}_get_length, NULL, NULL, napi_default, NULL },`,
        `    { "capacity", NULL, NULL, triad_hc_${cid}_get_capacity, NULL, NULL, napi_default, NULL },`,
        `    { "get", NULL, triad_hc_${cid}_get, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "set", NULL, triad_hc_${cid}_set, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "fill", NULL, triad_hc_${cid}_fill, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "copyFrom", NULL, triad_hc_${cid}_copy_from, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "borrowSlice", NULL, triad_hc_${cid}_borrow_slice, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "push", NULL, triad_hc_${cid}_push, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "tryPush", NULL, triad_hc_${cid}_try_push, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "reserve", NULL, triad_hc_${cid}_reserve, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "pop", NULL, triad_hc_${cid}_pop, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "swapRemove", NULL, triad_hc_${cid}_swap_remove, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "extendFromSlice", NULL, triad_hc_${cid}_extend_from_slice, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "clear", NULL, triad_hc_${cid}_clear, NULL, NULL, NULL, napi_default_method, NULL },`,
      );
    } else if (t.k === "slice") {
      props.push(
        `    { "length", NULL, NULL, triad_hc_${cid}_get_length, NULL, NULL, napi_default, NULL },`,
        `    { "get", NULL, triad_hc_${cid}_get, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "set", NULL, triad_hc_${cid}_set, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "fill", NULL, triad_hc_${cid}_fill, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "copyFrom", NULL, triad_hc_${cid}_copy_from, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "borrowSlice", NULL, triad_hc_${cid}_borrow_slice, NULL, NULL, NULL, napi_default_method, NULL },`,
      );
    } else if (t.k === "pool") {
      props.push(
        `    { "length", NULL, NULL, triad_hc_${cid}_get_length, NULL, NULL, napi_default, NULL },`,
        `    { "capacity", NULL, NULL, triad_hc_${cid}_get_capacity, NULL, NULL, napi_default, NULL },`,
        `    { "insert", NULL, triad_hc_${cid}_insert, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "get", NULL, triad_hc_${cid}_get, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "set", NULL, triad_hc_${cid}_set, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "remove", NULL, triad_hc_${cid}_remove, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "has", NULL, triad_hc_${cid}_has, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "clear", NULL, triad_hc_${cid}_clear, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "firstHandle", NULL, triad_hc_${cid}_first_handle, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "nextHandle", NULL, triad_hc_${cid}_next_handle, NULL, NULL, NULL, napi_default_method, NULL },`,
      );
    } else if (t.k === "arena") {
      props.push(
        `    { "capacity", NULL, NULL, triad_hc_${cid}_get_capacity, NULL, NULL, napi_default, NULL },`,
        `    { "used", NULL, NULL, triad_hc_${cid}_get_used, NULL, NULL, napi_default, NULL },`,
        `    { "remaining", NULL, NULL, triad_hc_${cid}_get_remaining, NULL, NULL, napi_default, NULL },`,
        `    { "reset", NULL, triad_hc_${cid}_reset, NULL, NULL, NULL, napi_default_method, NULL },`,
      );
    } else if (t.k === "ringTx") {
      props.push(
        `    { "capacity", NULL, NULL, triad_hc_${cid}_get_capacity, NULL, NULL, napi_default, NULL },`,
        `    { "push", NULL, triad_hc_${cid}_push, NULL, NULL, NULL, napi_default_method, NULL },`,
      );
    } else if (t.k === "ringRx") {
      props.push(
        `    { "capacity", NULL, NULL, triad_hc_${cid}_get_capacity, NULL, NULL, napi_default, NULL },`,
        `    { "pop", NULL, triad_hc_${cid}_pop, NULL, NULL, NULL, napi_default_method, NULL },`,
      );
    } else if (t.k === "record" && t.ownedStruct) {
      for (const f of t.fields) {
        const fn = escapeCIdent(f.name);
        const setter = f.readonly ? "NULL" : `triad_hc_${cid}_set_${fn}`;
        props.push(
          `    { ${cStringLiteral(f.name)}, NULL, NULL, triad_hc_${cid}_get_${fn}, ${setter}, NULL, napi_default, NULL },`,
        );
      }
    }
    out.push(
      "  {",
      "    napi_property_descriptor props[] = {",
      ...props,
      "    };",
      "    napi_value ctor = NULL;",
      `    if (napi_define_class(env, ${cStringLiteral(hc.label)}, NAPI_AUTO_LENGTH, triad_ctor_guard, NULL, ${props.length}u, props, &ctor) != napi_ok) return false;`,
      `    if (napi_create_reference(env, ctor, 1u, &nctx->ctor_refs[${cid}]) != napi_ok) return false;`,
      "  }",
    );
  }
  out.push("  return true;", "}", "");
  return out.join("\n");
}

function emitTransferAndDestructHelpers(reg: NapiRegistry): string {
  const out: string[] = [
    "/* ---- Consuming OwnedStruct Destructuring & Native Handle Transfer (Stage 3C) ---- */",
    "static TRIAD_UNUSED bool triad_napi_array_push(napi_env env, napi_value arr, napi_value item) {",
    "  bool is_arr = false;",
    "  if (!arr || napi_is_array(env, arr, &is_arr) != napi_ok || !is_arr) return true;",
    "  uint32_t len = 0u;",
    "  if (napi_get_array_length(env, arr, &len) != napi_ok) return false;",
    "  if (napi_set_element(env, arr, len, item) != napi_ok) return false;",
    "  uint32_t new_len = 0u;",
    "  if (napi_get_array_length(env, arr, &new_len) != napi_ok || new_len <= len) {",
    '    napi_throw_type_error(env, NULL, "failed to append ArrayBuffer to transferList");',
    "    return false;",
    "  }",
    "  return true;",
    "}",
    "",
    "static TRIAD_UNUSED bool triad_napi_is_send_class(uint32_t class_id) {",
    "  switch (class_id) {",
  ];
  for (const hc of reg.handleClasses) {
    if (hc.kind !== "slice" && hc.kind !== "chandle" && isSendStrictType(hc.ty)) {
      out.push(`    case ${hc.classId}u: return true;`);
    }
  }
  out.push(
    "    default: return false;",
    "  }",
    "}",
    "",
    "static napi_value triad_napi_consume_owned_struct(napi_env env, napi_callback_info info) {",
    "  size_t argc = 1u; napi_value argv[1]; void *raw = NULL;",
    "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  if (argc < 1u) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected OwnedStruct handle", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    "  TriadHandle *h = NULL;",
    "  if (!triad_napi_unwrap_handle(env, argv[0], &h) || h->kind != TRIAD_HK_OWNED_STRUCT) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected OwnedStruct handle", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    "  if (h->nctx != nctx || h->is_view || !h->alive) {",
    '    triad_set_trap(&nctx->core, 8, 0, 0, "use of moved, borrowed, or disposed OwnedStruct handle", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    "  switch (h->class_id) {",
  );

  for (const hc of reg.handleClasses) {
    if (hc.kind !== "ownedStruct" || hc.ty.k !== "record") continue;
    const S = hc.cTypeName;
    const fields = hc.ty.fields;
    out.push(
      `    case ${hc.classId}u: {`,
      `      ${S} st = *(const ${S} *)h->payload_ptr;`,
      `      memset(h->payload_ptr, 0, sizeof(${S}));`,
      "      h->alive = false;",
      "      nctx->core.live_managed_handles -= h->owned_allocs;",
      "      h->owned_allocs = 0;",
      "      triad_napi_bump_epoch(&h->epoch);",
      "      triad_napi_bump_epoch(&h->slice_epoch);",
      "      napi_value obj = NULL;",
      "      if (napi_create_object(env, &obj) != napi_ok) {",
      `        ${reg.core.dropFnName(hc.ty)!}(&nctx->core, &st);`,
      "        return triad_napi_throw_trap(env, nctx);",
      "      }",
    );
    for (let fi = 0; fi < fields.length; fi++) {
      const f = fields[fi]!;
      const cf = cFieldName(f.name);
      const mf = reg.marshalFn(f.type);
      const remDrops: string[] = [];
      for (let ri = fields.length - 1; ri > fi; ri--) {
        const rf = fields[ri]!;
        const rDrop = reg.core.dropFnName(rf.type);
        if (rDrop) remDrops.push(`          ${rDrop}(&nctx->core, &st.${cFieldName(rf.name)});`);
      }
      out.push(
        "      {",
        "        napi_value fv = NULL;",
        `        if (!${mf}(env, nctx, st.${cf}, &fv)) {`,
        ...remDrops,
        "          return triad_napi_throw_trap(env, nctx);",
        "        }",
        `        napi_property_descriptor fd = { ${cStringLiteral(f.name)}, NULL, NULL, NULL, NULL, fv, napi_default_jsproperty, NULL };`,
        "        if (napi_define_properties(env, obj, 1u, &fd) != napi_ok) {",
        ...remDrops,
        "          return triad_napi_throw_trap(env, nctx);",
        "        }",
        "      }",
      );
    }
    out.push("      return obj;", "    }");
  }

  out.push(
    "    default:",
    '      triad_set_trap(&nctx->core, 3, 0, 0, "unknown OwnedStruct handle class", NULL);',
    "      return triad_napi_throw_trap(env, nctx);",
    "  }",
    "}",
    "",
    ...(reg.core.hasRing
      ? [
          "typedef struct TriadPackedRingItem {",
          "  TriadRing *ring;",
          "  bool is_tx;",
          "} TriadPackedRingItem;",
          "typedef struct TriadPackedRingList {",
          "  TriadPackedRingItem *items;",
          "  size_t len;",
          "  size_t cap;",
          "} TriadPackedRingList;",
          "static TRIAD_UNUSED bool triad_packed_ring_list_push(TriadPackedRingList *list, TriadRing *r, bool is_tx) {",
          "  if (list->len == list->cap) {",
          "    size_t ncap = list->cap ? list->cap * 2u : 4u;",
          "    TriadPackedRingItem *ni = (TriadPackedRingItem *)realloc(list->items, ncap * sizeof(TriadPackedRingItem));",
          "    if (!ni) return false;",
          "    list->items = ni;",
          "    list->cap = ncap;",
          "  }",
          "  list->items[list->len++] = (TriadPackedRingItem){ r, is_tx };",
          "  return true;",
          "}",
          "static TRIAD_UNUSED void triad_packed_ring_list_reclaim(TriadPackedRingList *list) {",
          "  for (size_t i = 0u; i < list->len; i++) triad_ring_reclaim_packed_raw((uint64_t)(uintptr_t)list->items[i].ring, list->items[i].is_tx);",
          "  free(list->items);",
          "  list->items = NULL; list->len = 0u; list->cap = 0u;",
          "}",
          "static TRIAD_UNUSED void triad_packed_ring_list_free(TriadPackedRingList *list) {",
          "  free(list->items);",
          "  list->items = NULL; list->len = 0u; list->cap = 0u;",
          "}",
        ]
      : [
          "typedef struct TriadPackedRingList { int _unused; } TriadPackedRingList;",
          "static inline TRIAD_UNUSED void triad_packed_ring_list_reclaim(TriadPackedRingList *list) { (void)list; }",
          "static inline TRIAD_UNUSED void triad_packed_ring_list_free(TriadPackedRingList *list) { (void)list; }",
        ]),
    "",
    "static TRIAD_UNUSED bool triad_napi_pack_payload(napi_env env, TriadNapiCtx *nctx, uint32_t class_id, void *payload_ptr, napi_value transfer_arr, TriadPackedRingList *packed_rings, napi_value *out_tok) {",
    "  (void)env; (void)nctx; (void)payload_ptr; (void)transfer_arr; (void)packed_rings; (void)out_tok;",
    "  switch (class_id) {",
  );

  for (const hc of reg.handleClasses) {
    if (hc.kind === "slice" || hc.kind === "chandle" || !isSendStrictType(hc.ty)) continue;
    const t = hc.ty;
    out.push(`    case ${hc.classId}u: {`);
    if (t.k === "vec") {
      const V = hc.cTypeName;
      const E = reg.core.cValType(t.elem);
      const dropFn = reg.core.dropFnName(t)!;
      out.push(
        `      ${V} *v = (${V} *)payload_ptr;`,
        "      uint32_t len = v->len, cap = v->cap;",
        `      size_t nbytes = (size_t)len * sizeof(${E});`,
        "      void *ab_data = NULL; napi_value ab = NULL;",
        "      if (napi_create_arraybuffer(env, nbytes, &ab_data, &ab) != napi_ok) return false;",
        "      if (nbytes > 0u && v->data) memcpy(ab_data, v->data, nbytes);",
        "      napi_value obj, tv, kv, ckv, lenv, capv;",
        "      if (napi_create_object(env, &obj) != napi_ok ||",
        "          napi_get_boolean(env, true, &tv) != napi_ok ||",
        '          napi_create_string_utf8(env, "vec", 3u, &kv) != napi_ok ||',
        `          napi_create_string_utf8(env, ${cStringLiteral(hc.key)}, NAPI_AUTO_LENGTH, &ckv) != napi_ok ||`,
        "          napi_create_uint32(env, len, &lenv) != napi_ok ||",
        "          napi_create_uint32(env, cap, &capv) != napi_ok) return false;",
        "      napi_property_descriptor props[6] = {",
        '        { "__triadPackedHandle", NULL, NULL, NULL, NULL, tv, napi_default_jsproperty, NULL },',
        '        { "kind", NULL, NULL, NULL, NULL, kv, napi_default_jsproperty, NULL },',
        '        { "classKey", NULL, NULL, NULL, NULL, ckv, napi_default_jsproperty, NULL },',
        '        { "len", NULL, NULL, NULL, NULL, lenv, napi_default_jsproperty, NULL },',
        '        { "cap", NULL, NULL, NULL, NULL, capv, napi_default_jsproperty, NULL },',
        '        { "buf", NULL, NULL, NULL, NULL, ab, napi_default_jsproperty, NULL },',
        "      };",
        "      if (napi_define_properties(env, obj, 6u, props) != napi_ok) return false;",
        "      if (!triad_napi_array_push(env, transfer_arr, ab)) return false;",
        `      ${dropFn}(&nctx->core, v);`,
        "      *out_tok = obj; return true;",
      );
    } else if (t.k === "pool") {
      const P = hc.cTypeName;
      const dropFn = reg.core.dropFnName(t)!;
      out.push(
        `      ${P} *p = (${P} *)payload_ptr;`,
        "      uint32_t abytes = p->alloc_bytes, cap = p->cap, len = p->len, ftop = p->free_top, pid = p->id;",
        "      void *ab_data = NULL; napi_value ab = NULL;",
        "      if (napi_create_arraybuffer(env, (size_t)abytes, &ab_data, &ab) != napi_ok) return false;",
        "      if (abytes > 0u && p->buf) memcpy(ab_data, p->buf, (size_t)abytes);",
        "      napi_value obj, tv, kv, ckv, abv, capv, lenv, ftv, idv;",
        "      if (napi_create_object(env, &obj) != napi_ok ||",
        "          napi_get_boolean(env, true, &tv) != napi_ok ||",
        '          napi_create_string_utf8(env, "pool", 4u, &kv) != napi_ok ||',
        `          napi_create_string_utf8(env, ${cStringLiteral(hc.key)}, NAPI_AUTO_LENGTH, &ckv) != napi_ok ||`,
        "          napi_create_uint32(env, abytes, &abv) != napi_ok ||",
        "          napi_create_uint32(env, cap, &capv) != napi_ok ||",
        "          napi_create_uint32(env, len, &lenv) != napi_ok ||",
        "          napi_create_uint32(env, ftop, &ftv) != napi_ok ||",
        "          napi_create_uint32(env, pid, &idv) != napi_ok) return false;",
        "      napi_property_descriptor props[9] = {",
        '        { "__triadPackedHandle", NULL, NULL, NULL, NULL, tv, napi_default_jsproperty, NULL },',
        '        { "kind", NULL, NULL, NULL, NULL, kv, napi_default_jsproperty, NULL },',
        '        { "classKey", NULL, NULL, NULL, NULL, ckv, napi_default_jsproperty, NULL },',
        '        { "allocBytes", NULL, NULL, NULL, NULL, abv, napi_default_jsproperty, NULL },',
        '        { "cap", NULL, NULL, NULL, NULL, capv, napi_default_jsproperty, NULL },',
        '        { "len", NULL, NULL, NULL, NULL, lenv, napi_default_jsproperty, NULL },',
        '        { "freeTop", NULL, NULL, NULL, NULL, ftv, napi_default_jsproperty, NULL },',
        '        { "id", NULL, NULL, NULL, NULL, idv, napi_default_jsproperty, NULL },',
        '        { "buf", NULL, NULL, NULL, NULL, ab, napi_default_jsproperty, NULL },',
        "      };",
        "      if (napi_define_properties(env, obj, 9u, props) != napi_ok) return false;",
        "      if (!triad_napi_array_push(env, transfer_arr, ab)) return false;",
        `      ${dropFn}(&nctx->core, p);`,
        "      *out_tok = obj; return true;",
      );
    } else if (t.k === "arena") {
      const dropFn = reg.core.dropFnName(t)!;
      out.push(
        "      triad_arena *a = (triad_arena *)payload_ptr;",
        "      uint32_t cap = a->cap, off = a->offset, dep = a->depth, aid = a->id;",
        "      size_t nbytes = (size_t)TRIAD_ARENA_HEADER_SIZE + (size_t)cap;",
        "      void *ab_data = NULL; napi_value ab = NULL;",
        "      if (napi_create_arraybuffer(env, nbytes, &ab_data, &ab) != napi_ok) return false;",
        "      if (a->buf) memcpy(ab_data, a->buf, nbytes);",
        "      napi_value obj, tv, kv, ckv, capv, offv, depv, idv;",
        "      if (napi_create_object(env, &obj) != napi_ok ||",
        "          napi_get_boolean(env, true, &tv) != napi_ok ||",
        '          napi_create_string_utf8(env, "arena", 5u, &kv) != napi_ok ||',
        `          napi_create_string_utf8(env, ${cStringLiteral(hc.key)}, NAPI_AUTO_LENGTH, &ckv) != napi_ok ||`,
        "          napi_create_uint32(env, cap, &capv) != napi_ok ||",
        "          napi_create_uint32(env, off, &offv) != napi_ok ||",
        "          napi_create_uint32(env, dep, &depv) != napi_ok ||",
        "          napi_create_uint32(env, aid, &idv) != napi_ok) return false;",
        "      napi_property_descriptor props[8] = {",
        '        { "__triadPackedHandle", NULL, NULL, NULL, NULL, tv, napi_default_jsproperty, NULL },',
        '        { "kind", NULL, NULL, NULL, NULL, kv, napi_default_jsproperty, NULL },',
        '        { "classKey", NULL, NULL, NULL, NULL, ckv, napi_default_jsproperty, NULL },',
        '        { "cap", NULL, NULL, NULL, NULL, capv, napi_default_jsproperty, NULL },',
        '        { "offset", NULL, NULL, NULL, NULL, offv, napi_default_jsproperty, NULL },',
        '        { "depth", NULL, NULL, NULL, NULL, depv, napi_default_jsproperty, NULL },',
        '        { "id", NULL, NULL, NULL, NULL, idv, napi_default_jsproperty, NULL },',
        '        { "buf", NULL, NULL, NULL, NULL, ab, napi_default_jsproperty, NULL },',
        "      };",
        "      if (napi_define_properties(env, obj, 8u, props) != napi_ok) return false;",
        "      if (!triad_napi_array_push(env, transfer_arr, ab)) return false;",
        `      ${dropFn}(&nctx->core, a);`,
        "      *out_tok = obj; return true;",
      );
    } else if (t.k === "ringTx" || t.k === "ringRx") {
      const R = hc.cTypeName;
      const isTx = t.k === "ringTx";
      const kindStr = isTx ? "ringTx" : "ringRx";
      out.push(
        `      ${R} *r = (${R} *)payload_ptr;`,
        "      TriadRing *ring = r->ring;",
        "      if (!ring) { triad_set_trap(&nctx->core, 8, 0, 0, \"use of moved Ring handle\", NULL); return false; }",
        "      napi_value obj, tv, kv, bv, ckv, pv, capv;",
        "      if (napi_create_object(env, &obj) != napi_ok ||",
        "          napi_get_boolean(env, true, &tv) != napi_ok ||",
        `          napi_create_string_utf8(env, ${cStringLiteral(kindStr)}, ${kindStr.length}u, &kv) != napi_ok ||`,
        '          napi_create_string_utf8(env, "c", 1u, &bv) != napi_ok ||',
        `          napi_create_string_utf8(env, ${cStringLiteral(hc.key)}, NAPI_AUTO_LENGTH, &ckv) != napi_ok ||`,
        "          napi_create_bigint_uint64(env, (uint64_t)(uintptr_t)ring, &pv) != napi_ok ||",
        "          napi_create_uint32(env, ring->cap, &capv) != napi_ok) return false;",
        "      napi_property_descriptor props[6] = {",
        '        { "__triadPackedHandle", NULL, NULL, NULL, NULL, tv, napi_default_jsproperty, NULL },',
        '        { "kind", NULL, NULL, NULL, NULL, kv, napi_default_jsproperty, NULL },',
        '        { "backend", NULL, NULL, NULL, NULL, bv, napi_default_jsproperty, NULL },',
        '        { "classKey", NULL, NULL, NULL, NULL, ckv, napi_default_jsproperty, NULL },',
        '        { "ptr", NULL, NULL, NULL, NULL, pv, napi_default_jsproperty, NULL },',
        '        { "cap", NULL, NULL, NULL, NULL, capv, napi_default_jsproperty, NULL },',
        "      };",
        "      if (napi_define_properties(env, obj, 6u, props) != napi_ok) return false;",
        `      if (!triad_packed_ring_list_push(packed_rings, ring, ${isTx ? "true" : "false"})) {`,
        '        triad_set_trap(&nctx->core, 6, 0, 0, "out of memory packing Ring handle", NULL);',
        "        return false;",
        "      }",
        `      triad_ring_mark_packed_raw(ring, ${isTx ? "true" : "false"});`,
        `      triad_ring_untrack_raw(&nctx->core, ring, ${isTx ? "true" : "false"});`,
        "      r->ring = NULL;",
        "      *out_tok = obj; return true;",
      );
    } else if (t.k === "record" && t.ownedStruct) {
      const S = hc.cTypeName;
      out.push(
        `      ${S} *st = (${S} *)payload_ptr;`,
        "      napi_value children = NULL;",
        "      if (napi_create_object(env, &children) != napi_ok) return false;",
        "      void *raw_data = NULL; napi_value raw_ab = NULL;",
        `      if (napi_create_arraybuffer(env, sizeof(${S}), &raw_data, &raw_ab) != napi_ok) return false;`,
        `      memcpy(raw_data, st, sizeof(${S}));`,
      );
      for (const f of t.fields) {
        if (!isOwnedStrictType(f.type)) continue;
        const cf = cFieldName(f.name);
        out.push(`      memset(&((${S} *)raw_data)->${cf}, 0, sizeof(((${S} *)raw_data)->${cf}));`);
      }
      out.push(
        "      napi_value obj, tv, kv, ckv;",
        "      if (napi_create_object(env, &obj) != napi_ok ||",
        "          napi_get_boolean(env, true, &tv) != napi_ok ||",
        '          napi_create_string_utf8(env, "ownedStruct", 11u, &kv) != napi_ok ||',
        `          napi_create_string_utf8(env, ${cStringLiteral(hc.key)}, NAPI_AUTO_LENGTH, &ckv) != napi_ok) return false;`,
        "      napi_property_descriptor props[5] = {",
        '        { "__triadPackedHandle", NULL, NULL, NULL, NULL, tv, napi_default_jsproperty, NULL },',
        '        { "kind", NULL, NULL, NULL, NULL, kv, napi_default_jsproperty, NULL },',
        '        { "classKey", NULL, NULL, NULL, NULL, ckv, napi_default_jsproperty, NULL },',
        '        { "raw", NULL, NULL, NULL, NULL, raw_ab, napi_default_jsproperty, NULL },',
        '        { "children", NULL, NULL, NULL, NULL, children, napi_default_jsproperty, NULL },',
        "      };",
        "      if (napi_define_properties(env, obj, 5u, props) != napi_ok) return false;",
        "      if (!triad_napi_array_push(env, transfer_arr, raw_ab)) return false;",
      );
      for (const f of t.fields) {
        if (!isOwnedStrictType(f.type)) continue;
        const fhc = reg.handleClassOf(f.type);
        const cf = cFieldName(f.name);
        out.push(
          "      {",
          "        napi_value ctok = NULL;",
          `        if (!triad_napi_pack_payload(env, nctx, ${fhc.classId}u, &st->${cf}, transfer_arr, packed_rings, &ctok)) return false;`,
          `        napi_property_descriptor cd = { ${cStringLiteral(f.name)}, NULL, NULL, NULL, NULL, ctok, napi_default_jsproperty, NULL };`,
          "        if (napi_define_properties(env, children, 1u, &cd) != napi_ok) return false;",
          "      }",
        );
      }
      out.push(
        `      memset(st, 0, sizeof(${S}));`,
        "      *out_tok = obj; return true;",
      );
    }
    out.push("    }");
  }

  out.push(
    "    default:",
    '      triad_set_trap(&nctx->core, 3, 0, 0, "handle type is not Send and cannot be transferred", NULL);',
    "      return false;",
    "  }",
    "}",
    "",
    "static napi_value triad_napi_owns_handle(napi_env env, napi_callback_info info) {",
    "  size_t argc = 1u; napi_value argv[1]; void *raw = NULL;",
    "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  TriadHandle *h = NULL;",
    "  bool owned = (argc >= 1u && triad_napi_unwrap_handle(env, argv[0], &h) && h->nctx == nctx);",
    "  napi_value out = NULL;",
    "  napi_get_boolean(env, owned, &out);",
    "  return out;",
    "}",
    "",
    "static napi_value triad_napi_pack_handle(napi_env env, napi_callback_info info) {",
    "  size_t argc = 2u; napi_value argv[2]; void *raw = NULL;",
    "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  if (argc < 1u) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected native handle to pack", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    "  TriadHandle *h = NULL;",
    "  if (!triad_napi_unwrap_handle(env, argv[0], &h)) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected native handle to pack", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    "  if (h->nctx != nctx || h->is_view || !h->alive) {",
    '    triad_set_trap(&nctx->core, 8, 0, 0, "use of moved, borrowed, or disposed handle on transfer", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    "  if (!triad_napi_is_send_class(h->class_id)) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "handle type is not Send and cannot be transferred", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    "  /* Detach handle before running JS transferList callbacks so reentrant .dispose()/move cannot corrupt payload mid-pack. */",
    "  h->alive = false;",
    "  nctx->core.live_managed_handles -= h->owned_allocs;",
    "  h->owned_allocs = 0;",
    "  triad_napi_bump_epoch(&h->epoch);",
    "  triad_napi_bump_epoch(&h->slice_epoch);",
    "  h->refcount++;",
    "  TriadPackedRingList packed_rings = {0};",
    "  napi_value tok = NULL;",
    "  if (!triad_napi_pack_payload(env, nctx, h->class_id, h->payload_ptr, argc >= 2u ? argv[1] : NULL, &packed_rings, &tok)) {",
    "    triad_packed_ring_list_reclaim(&packed_rings);",
    "    triad_napi_drop_by_layout_id(&nctx->core, h->layout_id, h->payload_ptr);",
    "    triad_handle_release(env, h);",
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    "  triad_packed_ring_list_free(&packed_rings);",
    "  triad_handle_release(env, h);",
    "  return tok;",
    "}",
    "",
    "static TRIAD_UNUSED bool triad_napi_get_ab_bytes(napi_env env, TriadNapiCtx *nctx, napi_value v, void **out_data, size_t *out_len) {",
    "  bool is_ab = false;",
    "  if (napi_is_arraybuffer(env, v, &is_ab) != napi_ok || !is_ab) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected ArrayBuffer in transferred handle payload", NULL);',
    "    return false;",
    "  }",
    "  if (napi_get_arraybuffer_info(env, v, out_data, out_len) != napi_ok) return false;",
    "  return true;",
    "}",
    "",
    "static TRIAD_UNUSED bool triad_napi_unpack_payload(napi_env env, TriadNapiCtx *nctx, uint32_t class_id, napi_value tok, void *dst_ptr) {",
    "  (void)env; (void)nctx; (void)tok; (void)dst_ptr;",
    "  switch (class_id) {",
  );

  for (const hc of reg.handleClasses) {
    if (hc.kind === "slice" || hc.kind === "chandle" || !isSendStrictType(hc.ty)) continue;
    const t = hc.ty;
    out.push(`    case ${hc.classId}u: {`);
    if (t.k === "vec") {
      const V = hc.cTypeName;
      const E = reg.core.cValType(t.elem);
      const vpfx = reg.core.vecHelperPrefix(t);
      out.push(
        "      napi_value v_len, v_cap, v_buf;",
        '      if (napi_get_named_property(env, tok, "len", &v_len) != napi_ok ||',
        '          napi_get_named_property(env, tok, "cap", &v_cap) != napi_ok ||',
        '          napi_get_named_property(env, tok, "buf", &v_buf) != napi_ok) return false;',
        "      uint32_t len = 0u, cap = 0u;",
        "      if (!triad_napi_get_u32(env, nctx, v_len, &len) || !triad_napi_get_u32(env, nctx, v_cap, &cap)) return false;",
        "      void *ab_data = NULL; size_t ab_len = 0u;",
        "      if (!triad_napi_get_ab_bytes(env, nctx, v_buf, &ab_data, &ab_len)) return false;",
        `      if (ab_len < (size_t)len * sizeof(${E})) { triad_set_trap(&nctx->core, 3, 0, 0, "truncated transferred Vec buffer", NULL); return false; }`,
        `      ${V} v = ${vpfx}_restore(&nctx->core, ab_data, len, cap, 0, 0, NULL);`,
        "      if (nctx->core.trap_code) return false;",
        `      *(${V} *)dst_ptr = v;`,
        "      return true;",
      );
    } else if (t.k === "pool") {
      const P = hc.cTypeName;
      const ppfx = reg.core.poolHelperPrefix(t);
      out.push(
        "      napi_value v_ab, v_cap, v_len, v_ft, v_id, v_buf;",
        '      if (napi_get_named_property(env, tok, "allocBytes", &v_ab) != napi_ok ||',
        '          napi_get_named_property(env, tok, "cap", &v_cap) != napi_ok ||',
        '          napi_get_named_property(env, tok, "len", &v_len) != napi_ok ||',
        '          napi_get_named_property(env, tok, "freeTop", &v_ft) != napi_ok ||',
        '          napi_get_named_property(env, tok, "id", &v_id) != napi_ok ||',
        '          napi_get_named_property(env, tok, "buf", &v_buf) != napi_ok) return false;',
        "      uint32_t abytes = 0u, cap = 0u, len = 0u, ftop = 0u, pid = 0u;",
        "      if (!triad_napi_get_u32(env, nctx, v_ab, &abytes) || !triad_napi_get_u32(env, nctx, v_cap, &cap) ||",
        "          !triad_napi_get_u32(env, nctx, v_len, &len) || !triad_napi_get_u32(env, nctx, v_ft, &ftop) ||",
        "          !triad_napi_get_u32(env, nctx, v_id, &pid)) return false;",
        "      void *ab_data = NULL; size_t ab_len = 0u;",
        "      if (!triad_napi_get_ab_bytes(env, nctx, v_buf, &ab_data, &ab_len)) return false;",
        '      if (ab_len < (size_t)abytes) { triad_set_trap(&nctx->core, 3, 0, 0, "truncated transferred Pool buffer", NULL); return false; }',
        `      ${P} p = ${ppfx}_restore(&nctx->core, ab_data, abytes, cap, len, ftop, pid, 0, 0, NULL);`,
        "      if (nctx->core.trap_code) return false;",
        `      *(${P} *)dst_ptr = p;`,
        "      return true;",
      );
    } else if (t.k === "arena") {
      out.push(
        "      napi_value v_cap, v_off, v_dep, v_id, v_buf;",
        '      if (napi_get_named_property(env, tok, "cap", &v_cap) != napi_ok ||',
        '          napi_get_named_property(env, tok, "offset", &v_off) != napi_ok ||',
        '          napi_get_named_property(env, tok, "depth", &v_dep) != napi_ok ||',
        '          napi_get_named_property(env, tok, "id", &v_id) != napi_ok ||',
        '          napi_get_named_property(env, tok, "buf", &v_buf) != napi_ok) return false;',
        "      uint32_t cap = 0u, off = 0u, dep = 0u, aid = 0u;",
        "      if (!triad_napi_get_u32(env, nctx, v_cap, &cap) || !triad_napi_get_u32(env, nctx, v_off, &off) ||",
        "          !triad_napi_get_u32(env, nctx, v_dep, &dep) || !triad_napi_get_u32(env, nctx, v_id, &aid)) return false;",
        "      void *ab_data = NULL; size_t ab_len = 0u;",
        "      if (!triad_napi_get_ab_bytes(env, nctx, v_buf, &ab_data, &ab_len)) return false;",
        '      if (ab_len < (size_t)TRIAD_ARENA_HEADER_SIZE + (size_t)cap) { triad_set_trap(&nctx->core, 3, 0, 0, "truncated transferred Arena buffer", NULL); return false; }',
        "      triad_arena a = triad_arena_restore(&nctx->core, ab_data, cap, off, dep, aid, 0, 0, NULL);",
        "      if (nctx->core.trap_code) return false;",
        "      *(triad_arena *)dst_ptr = a;",
        "      return true;",
      );
    } else if (t.k === "ringTx" || t.k === "ringRx") {
      const R = hc.cTypeName;
      const E = reg.core.cValType(t.elem);
      const isTx = t.k === "ringTx";
      out.push(
        "      napi_value v_ptr = NULL;",
        '      if (napi_get_named_property(env, tok, "ptr", &v_ptr) != napi_ok) return false;',
        "      napi_valuetype pvt;",
        "      uint64_t ptr_u64 = 0ULL; bool lossless = false;",
        "      if (napi_typeof(env, v_ptr, &pvt) != napi_ok || pvt != napi_bigint ||",
        "          napi_get_value_bigint_uint64(env, v_ptr, &ptr_u64, &lossless) != napi_ok || !lossless || ptr_u64 == 0ULL) {",
        '        triad_set_trap(&nctx->core, 3, 0, 0, "invalid transferred Ring pointer", NULL);',
        "        return false;",
        "      }",
        `      TriadRing *ring = triad_ring_claim_packed_raw(ptr_u64, ${isTx ? "true" : "false"}, (uint32_t)sizeof(${E}));`,
        "      if (!ring) {",
        '        triad_set_trap(&nctx->core, 3, 0, 0, "invalid or already claimed Ring pointer", NULL);',
        "        return false;",
        "      }",
        `      triad_ring_track_raw(&nctx->core, ring, ${isTx ? "true" : "false"}, NULL, 0, 0);`,
        "      {",
        "        napi_value zero_bi = NULL;",
        "        if (napi_create_bigint_uint64(env, 0ULL, &zero_bi) == napi_ok) {",
        '          if (napi_set_named_property(env, tok, "ptr", zero_bi) != napi_ok) {',
        "            napi_value ignored_ex = NULL;",
        "            napi_get_and_clear_last_exception(env, &ignored_ex);",
        "          }",
        "        }",
        "      }",
        `      ((${R} *)dst_ptr)->ring = ring;`,
        "      return true;",
      );
    } else if (t.k === "record" && t.ownedStruct) {
      const S = hc.cTypeName;
      const ownedFields = t.fields.filter((f) => isOwnedStrictType(f.type));
      out.push(
        "      napi_value v_raw = NULL, v_children = NULL;",
        '      if (napi_get_named_property(env, tok, "raw", &v_raw) != napi_ok ||',
        '          napi_get_named_property(env, tok, "children", &v_children) != napi_ok) return false;',
        "      void *raw_data = NULL; size_t raw_len = 0u;",
        "      if (!triad_napi_get_ab_bytes(env, nctx, v_raw, &raw_data, &raw_len)) return false;",
        `      if (raw_len < sizeof(${S})) { triad_set_trap(&nctx->core, 3, 0, 0, "truncated transferred OwnedStruct buffer", NULL); return false; }`,
        `      ${S} *st = (${S} *)dst_ptr;`,
        `      memcpy(st, raw_data, sizeof(${S}));`,
      );
      for (const f of ownedFields) {
        out.push(`      memset(&st->${cFieldName(f.name)}, 0, sizeof(st->${cFieldName(f.name)}));`);
      }
      for (let i = 0; i < ownedFields.length; i++) {
        const f = ownedFields[i]!;
        const fhc = reg.handleClassOf(f.type);
        const cf = cFieldName(f.name);
        const prevDrops: string[] = [];
        for (let pi = i - 1; pi >= 0; pi--) {
          const pf = ownedFields[pi]!;
          prevDrops.push(`          ${reg.core.dropFnName(pf.type)!}(&nctx->core, &st->${cFieldName(pf.name)});`);
        }
        out.push(
          "      {",
          "        napi_value ctok = NULL;",
          `        if (napi_get_named_property(env, v_children, ${cStringLiteral(f.name)}, &ctok) != napi_ok ||`,
          `            !triad_napi_unpack_payload(env, nctx, ${fhc.classId}u, ctok, &st->${cf})) {`,
          ...prevDrops,
          `          memset(st, 0, sizeof(${S}));`,
          "          return false;",
          "        }",
          "      }",
        );
      }
      out.push("      return true;");
    }
    out.push("    }");
  }

  const maxClassKeyBytes = Math.max(
    511,
    ...reg.handleClasses
      .filter((hc) => hc.kind !== "slice" && hc.kind !== "chandle" && isSendStrictType(hc.ty))
      .map((hc) => Buffer.byteLength(hc.key, "utf8") + 1),
  );
  out.push(
    "    default:",
    '      triad_set_trap(&nctx->core, 3, 0, 0, "unknown handle class on unpack", NULL);',
    "      return false;",
    "  }",
    "}",
    "",
    "static napi_value triad_napi_unpack_handle(napi_env env, napi_callback_info info) {",
    "  size_t argc = 1u; napi_value argv[1]; void *raw = NULL;",
    "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  if (argc < 1u || !triad_napi_is_plain_object(env, argv[0])) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected packed handle token", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    "  napi_value v_ck = NULL;",
    '  if (napi_get_named_property(env, argv[0], "classKey", &v_ck) != napi_ok || triad_napi_check_pending(env)) return triad_napi_throw_trap(env, nctx);',
    "  size_t ck_need = 0u;",
    "  if (napi_get_value_string_utf8(env, v_ck, NULL, 0u, &ck_need) != napi_ok) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "missing classKey in packed handle token", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    `  char ck_buf[${maxClassKeyBytes + 1}]; size_t ck_len = 0u;`,
    "  if (ck_need >= sizeof(ck_buf)) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "incompatible handle classKey on unpack", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    "  if (napi_get_value_string_utf8(env, v_ck, ck_buf, sizeof(ck_buf), &ck_len) != napi_ok) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "missing classKey in packed handle token", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
  );

  for (const hc of reg.handleClasses) {
    if (hc.kind === "slice" || hc.kind === "chandle" || !isSendStrictType(hc.ty)) continue;
    const elemSz = hc.ty.k === "vec" ? `(uint32_t)sizeof(${reg.core.cValType(hc.ty.elem)})` : "0u";
    const dropFn = reg.core.dropFnName(hc.ty)!;
    const keyByteLen = Buffer.byteLength(hc.key, "utf8");
    out.push(
      `  if (ck_len == ${keyByteLen}u && memcmp(ck_buf, ${cStringLiteral(hc.key)}, ${keyByteLen}u) == 0) {`,
      `    ${hc.cTypeName} val = {0};`,
      `    if (!triad_napi_unpack_payload(env, nctx, ${hc.classId}u, argv[0], &val)) return triad_napi_throw_trap(env, nctx);`,
      `    TriadHandle *h = triad_napi_alloc_root_handle(nctx, ${hc.kindEnum}, ${hc.classId}u, ${hc.layoutId}u, ${elemSz}, sizeof(${hc.cTypeName}), &val, ${cStringLiteral(hc.label)});`,
      "    if (!h) {",
      `      ${dropFn}(&nctx->core, &val);`,
      '      triad_set_trap(&nctx->core, 6, 0, 0, "out of memory", NULL);',
      "      return triad_napi_throw_trap(env, nctx);",
      "    }",
      `    return triad_napi_wrap_handle(env, nctx, ${hc.classId}u, h);`,
      "  }",
    );
  }

  out.push(
    '  triad_set_trap(&nctx->core, 3, 0, 0, "incompatible handle classKey on unpack", NULL);',
    "  return triad_napi_throw_trap(env, nctx);",
    "}",
    "",
    "static napi_value triad_napi_reclaim_ring_token(napi_env env, napi_callback_info info) {",
    "  size_t argc = 1u; napi_value argv[1]; void *raw = NULL;",
    "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);",
    "  (void)raw;",
    "  napi_value undef; napi_get_undefined(env, &undef);",
    ...(reg.core.hasRing
      ? [
          "  if (argc >= 1u && triad_napi_is_plain_object(env, argv[0])) {",
          "    napi_value v_ptr = NULL, v_kind = NULL;",
          '    if (napi_get_named_property(env, argv[0], "ptr", &v_ptr) == napi_ok &&',
          '        napi_get_named_property(env, argv[0], "kind", &v_kind) == napi_ok) {',
          "      napi_valuetype vt, kt;",
          "      if (napi_typeof(env, v_ptr, &vt) == napi_ok && vt == napi_bigint &&",
          "          napi_typeof(env, v_kind, &kt) == napi_ok && kt == napi_string) {",
          "        char kbuf[16]; size_t klen = 0u;",
          "        uint64_t ptr_u64 = 0ULL; bool lossless = false;",
          "        if (napi_get_value_string_utf8(env, v_kind, kbuf, sizeof(kbuf), &klen) == napi_ok &&",
          "            napi_get_value_bigint_uint64(env, v_ptr, &ptr_u64, &lossless) == napi_ok && lossless && ptr_u64 != 0ULL) {",
          '          bool is_tx = (strcmp(kbuf, "ringTx") == 0);',
          '          bool is_rx = (strcmp(kbuf, "ringRx") == 0);',
          "          if ((is_tx || is_rx) && triad_ring_reclaim_packed_raw(ptr_u64, is_tx)) {",
          "            napi_value zero_bi = NULL;",
          "            if (napi_create_bigint_uint64(env, 0ULL, &zero_bi) == napi_ok) {",
          '              if (napi_set_named_property(env, argv[0], "ptr", zero_bi) != napi_ok) {',
          "                napi_value ignored_ex = NULL;",
          "                napi_get_and_clear_last_exception(env, &ignored_ex);",
          "              }",
          "            }",
          "          }",
          "        }",
          "      }",
          "    }",
          "  }",
        ]
      : ["  (void)argc; (void)argv;"]),
    "  return undef;",
    "}",
    "",
  );
  return out.join("\n");
}

function emitMaterializeAndDisposeHelpers(reg: NapiRegistry): string {
  const matClasses = reg.handleClasses.filter((hc) => isMaterializableHandleType(hc.ty));
  const maxKeyBytes = Math.max(
    511,
    ...matClasses.map((hc) => Buffer.byteLength(hc.key, "utf8") + 1),
  );
  const out: string[] = [
    "/* ---- Native Materializer & Non-View Safe Disposal (t.forAll / witness) ---- */",
    "static napi_value triad_napi_dispose_if_owned(napi_env env, napi_callback_info info) {",
    "  size_t argc = 1u; napi_value argv[1]; void *raw = NULL;",
    "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  napi_value undef; napi_get_undefined(env, &undef);",
    "  if (argc < 1u) return undef;",
    "  TriadHandle *h = NULL;",
    "  if (!triad_napi_unwrap_handle(env, argv[0], &h)) return undef;",
    "  if (h->nctx != nctx || h->is_view || !h->alive) return undef;",
    "  triad_napi_dispose_root_handle(h);",
    "  return undef;",
    "}",
    "",
    "static napi_value triad_napi_materialize_native(napi_env env, napi_callback_info info) {",
    "  size_t argc = 2u; napi_value argv[2]; void *raw = NULL;",
    "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  if (argc < 2u) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "materializeNative requires (nativeKey, payload)", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    "  size_t key_need = 0u;",
    "  if (napi_get_value_string_utf8(env, argv[0], NULL, 0u, &key_need) != napi_ok) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected string nativeKey for materializeNative", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    `  char key_buf[${maxKeyBytes + 1}]; size_t key_len = 0u;`,
    "  if (key_need >= sizeof(key_buf)) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "unknown native handle classKey", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    "  if (napi_get_value_string_utf8(env, argv[0], key_buf, sizeof(key_buf), &key_len) != napi_ok) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected string nativeKey for materializeNative", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
  ];

  for (const hc of matClasses) {
    const t = hc.ty;
    const keyByteLen = Buffer.byteLength(hc.key, "utf8");
    const keyMatchExpr = `key_len == ${keyByteLen}u && memcmp(key_buf, ${cStringLiteral(hc.key)}, ${keyByteLen}u) == 0`;
    if (t.k === "vec") {
      const V = hc.cTypeName;
      const E = reg.core.cValType(t.elem);
      const vpfx = reg.core.vecHelperPrefix(t);
      const uElem = reg.unmarshalFn(t.elem);
      const dropFn = reg.core.dropFnName(t)!;
      out.push(
        `  if (${keyMatchExpr}) {`,
        "    bool is_arr = false;",
        "    if (napi_is_array(env, argv[1], &is_arr) != napi_ok || !is_arr) {",
        '      triad_set_trap(&nctx->core, 3, 0, 0, "expected array payload for Vec materialization", NULL);',
        "      return triad_napi_throw_trap(env, nctx);",
        "    }",
        "    uint32_t len = 0u;",
        "    if (napi_get_array_length(env, argv[1], &len) != napi_ok) return triad_napi_throw_trap(env, nctx);",
        `    if ((uint64_t)len * (uint64_t)sizeof(${E}) >= 4294967296ULL) {`,
        '      triad_set_trap(&nctx->core, 6, 0, 0, "allocation size overflow", NULL);',
        "      return triad_napi_throw_trap(env, nctx);",
        "    }",
        `    ${E} *tmp = NULL;`,
        "    if (len > 0u) {",
        `      tmp = (${E} *)calloc((size_t)len, sizeof(${E}));`,
        "      if (!tmp) {",
        '        triad_set_trap(&nctx->core, 6, 0, 0, "out of memory", NULL);',
        "        return triad_napi_throw_trap(env, nctx);",
        "      }",
        "      for (uint32_t i = 0u; i < len; i++) {",
        "        napi_value el = NULL;",
        `        if (napi_get_element(env, argv[1], i, &el) != napi_ok || triad_napi_check_pending(env) || !${uElem}(env, nctx, el, &tmp[i], NULL)) {`,
        "          free(tmp);",
        "          return triad_napi_throw_trap(env, nctx);",
        "        }",
        "      }",
        "    }",
        `    ${V} v = ${vpfx}_restore(&nctx->core, tmp, len, len, 0, 0, NULL);`,
        "    free(tmp);",
        "    if (nctx->core.trap_code) return triad_napi_throw_trap(env, nctx);",
        `    TriadHandle *h = triad_napi_alloc_root_handle(nctx, ${hc.kindEnum}, ${hc.classId}u, ${hc.layoutId}u, (uint32_t)sizeof(${E}), sizeof(${V}), &v, ${cStringLiteral(hc.label)});`,
        "    if (!h) {",
        `      ${dropFn}(&nctx->core, &v);`,
        '      triad_set_trap(&nctx->core, 6, 0, 0, "out of memory", NULL);',
        "      return triad_napi_throw_trap(env, nctx);",
        "    }",
        `    return triad_napi_wrap_handle(env, nctx, ${hc.classId}u, h);`,
        "  }",
      );
    } else if (t.k === "record" && t.ownedStruct) {
      const S = hc.cTypeName;
      const fieldMaxMoves = Math.max(
        1,
        t.fields.reduce((acc, f) => acc + maxMovesInType(f.type), 0),
      );
      out.push(
        `  if (${keyMatchExpr}) {`,
        "    if (!triad_napi_is_plain_object(env, argv[1])) {",
        '      triad_set_trap(&nctx->core, 3, 0, 0, "expected object payload for OwnedStruct materialization", NULL);',
        "      return triad_napi_throw_trap(env, nctx);",
        "    }",
        `    TriadPendingMove move_items[${fieldMaxMoves}];`,
        `    TriadPendingMoves moves = { move_items, 0u, ${fieldMaxMoves}u };`,
        "    (void)moves;",
        `    ${S} val = {0};`,
      );
      for (const f of t.fields) {
        const uf = reg.unmarshalFn(f.type);
        const cf = cFieldName(f.name);
        out.push(
          "    {",
          "      napi_value fv = NULL;",
          `      if (napi_get_named_property(env, argv[1], ${cStringLiteral(f.name)}, &fv) != napi_ok || triad_napi_check_pending(env)) return triad_napi_throw_trap(env, nctx);`,
          `      if (!${uf}(env, nctx, fv, &val.${cf}, &moves)) return triad_napi_throw_trap(env, nctx);`,
          "    }",
        );
      }
      out.push(
        "    for (size_t mi = 0u; mi < moves.len; mi++) {",
        "      TriadHandle *mh = moves.items[mi].h;",
        "      if (mh->is_view || !mh->alive) {",
        '        triad_set_trap(&nctx->core, 8, 0, 0, "use of moved, disposed, or borrowed native handle", NULL);',
        "        return triad_napi_throw_trap(env, nctx);",
        "      }",
        "    }",
        `    TriadHandle *h = triad_napi_alloc_root_handle(nctx, ${hc.kindEnum}, ${hc.classId}u, ${hc.layoutId}u, 0u, sizeof(${S}), &val, ${cStringLiteral(hc.label)});`,
        "    if (!h) {",
        '      triad_set_trap(&nctx->core, 6, 0, 0, "out of memory", NULL);',
        "      return triad_napi_throw_trap(env, nctx);",
        "    }",
        "    triad_napi_commit_moves(nctx, &moves);",
        `    memcpy(h->payload_ptr, &val, sizeof(${S}));`,
        "    nctx->core.live_managed_handles -= h->owned_allocs;",
        "    h->owned_allocs = triad_napi_count_allocs_by_layout_id(h->layout_id, h->payload_ptr);",
        "    nctx->core.live_managed_handles += h->owned_allocs;",
        `    return triad_napi_wrap_handle(env, nctx, ${hc.classId}u, h);`,
        "  }",
      );
    }
  }

  out.push(
    '  triad_set_trap(&nctx->core, 3, 0, 0, "unknown or non-materializable native handle classKey", NULL);',
    "  return triad_napi_throw_trap(env, nctx);",
    "}",
    "",
  );
  return out.join("\n");
}

function emitSliceRangeHelper(reg: NapiRegistry): string {
  const vecClasses = reg.handleClasses.filter((h) => h.kind === "vec");
  const sliceClasses = reg.handleClasses.filter((h) => h.kind === "slice");
  const out: string[] = [
    "static TRIAD_UNUSED bool triad_napi_slice_byte_range(",
    "  TriadNapiCtx *nctx, const TriadHandle *h, const void **out_ptr, size_t *out_bytes",
    ") {",
    "  (void)nctx; (void)out_ptr; (void)out_bytes;",
    "  if (!triad_napi_handle_is_valid(h)) {",
    '    triad_set_trap(&nctx->core, 8, 0, 0, "use of moved or disposed Vec/Slice handle", NULL);',
    "    return false;",
    "  }",
    "  if (h->kind == TRIAD_HK_VEC) {",
    "    switch (h->layout_id) {",
  ];
  const seenVecLayouts = new Set<number>();
  for (const vc of vecClasses) {
    if (seenVecLayouts.has(vc.layoutId)) continue;
    seenVecLayouts.add(vc.layoutId);
    out.push(
      `      case ${vc.layoutId}u: {`,
      `        const ${vc.cTypeName} *v = (const ${vc.cTypeName} *)h->payload_ptr;`,
      "        if (!v->data) { triad_set_trap(&nctx->core, 8, 0, 0, \"use of moved or disposed Vec\", NULL); return false; }",
      "        *out_ptr = (const void *)v->data;",
      "        *out_bytes = (size_t)v->len * (size_t)h->elem_size;",
      "        return true;",
      "      }",
    );
  }
  out.push("      default: break;", "    }", "  } else if (h->kind == TRIAD_HK_SLICE) {", "    switch (h->layout_id) {");
  const seenSliceLayouts = new Set<number>();
  for (const sc of sliceClasses) {
    if (seenSliceLayouts.has(sc.layoutId)) continue;
    seenSliceLayouts.add(sc.layoutId);
    const slTy = sc.ty as Extract<StrictType, { readonly k: "slice" }>;
    const V = reg.core.cValType(vecT(slTy.elem));
    out.push(
      `      case ${sc.layoutId}u: {`,
      `        const ${V} *v = (const ${V} *)h->payload_ptr;`,
      "        if (!v || !v->data || (uint64_t)h->slice_offset + (uint64_t)h->slice_len > (uint64_t)v->len) {",
      '          triad_set_trap(&nctx->core, 8, 0, 0, "use of invalidated Slice handle", NULL);',
      "          return false;",
      "        }",
      "        *out_ptr = (const void *)((const uint8_t *)v->data + (size_t)h->slice_offset * (size_t)h->elem_size);",
      "        *out_bytes = (size_t)h->slice_len * (size_t)h->elem_size;",
      "        return true;",
      "      }",
    );
  }
  out.push(
    "      default: break;",
    "    }",
    "  }",
    '  triad_set_trap(&nctx->core, 3, 0, 0, "expected Vec or Slice handle", NULL);',
    "  return false;",
    "}",
    "",
  );
  return out.join("\n");
}

function emitExportedFnWrapper(fn: IrFn, reg: NapiRegistry): string {
  const wName = `triad_napi_fn_${escapeCIdent(fn.name)}`;
  if (!isManagedCallableFn(fn)) {
    return [
      `static napi_value ${wName}(napi_env env, napi_callback_info info) {`,
      "  void *raw_nctx = NULL;",
      "  napi_get_cb_info(env, info, NULL, NULL, NULL, &raw_nctx);",
      "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw_nctx;",
      '  triad_set_trap(&nctx->core, 3, 0, 0, "rt+unsafe or raw C pointer/struct function cannot be called from managed JS", NULL);',
      "  return triad_napi_throw_trap(env, nctx);",
      "}",
      "",
    ].join("\n");
  }
  const pCount = fn.params.length;
  const out: string[] = [
    `static napi_value ${wName}(napi_env env, napi_callback_info info) {`,
    "  void *raw_nctx = NULL;",
    `  size_t argc = ${pCount}u;`,
    ...(pCount > 0
      ? [`  napi_value argv[${pCount}];`, "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw_nctx);"]
      : ["  napi_get_cb_info(env, info, &argc, NULL, NULL, &raw_nctx);"]),
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw_nctx;",
    "  if (triad_napi_drain_trap_bus(nctx)) return triad_napi_throw_trap(env, nctx);",
    "  napi_value undef; napi_get_undefined(env, &undef);",
    "  (void)undef;",
  ];

  // Stack buffers for Phase 1 JS unmarshaling -> Phase 2 non-reentrant re-validation, alias/T013 checks, and atomic move commit.
  if (pCount > 0) {
    const maxMoves = Math.max(
      1,
      fn.params.reduce(
        (acc, p) => acc + (p.ty.k === "ref" || p.ty.k === "mut" ? 0 : maxMovesInType(p.ty)),
        0,
      ),
    );
    out.push(
      `  TriadPendingMove move_items[${maxMoves}];`,
      `  TriadPendingMoves moves = { move_items, 0u, ${maxMoves}u };`,
      "  (void)moves;",
      `  TriadBorrowInfo borrows[${pCount}];`,
      "  size_t borrowed_count = 0u;",
      "  (void)borrows; (void)borrowed_count;",
    );
  }

  const callArgs: string[] = ["&nctx->core"];
  const phase2Borrows: string[] = [];
  const postCallInvalidations: string[] = [];

  // Phase 1: Unmarshal JS values and unwrap/type-check borrowed handles (no owned payload copy yet!).
  for (let i = 0; i < pCount; i++) {
    const p = fn.params[i]!;
    const jsArg = `(argc > ${i}u ? argv[${i}] : undef)`;
    const argVar = `arg_${i}`;
    callArgs.push(argVar);

    if (p.ty.k === "ref" || p.ty.k === "mut") {
      const isMut = p.ty.k === "mut" ? "true" : "false";
      const bhVar = `bh_${i}`;
      const inner = p.ty.inner;
      if (inner.k === "slice") {
        const S = reg.core.cValType(inner);
        const E = reg.core.cValType(inner.elem);
        const V = reg.core.cValType(vecT(inner.elem));
        const slHc = reg.handleClassOf(inner);
        const vecHc = reg.handleClassOf(vecT(inner.elem));
        const vpfx = reg.core.vecHelperPrefix(vecT(inner.elem) as Extract<StrictType, { readonly k: "vec" }>);
        out.push(
          `  ${S} ${argVar} = { NULL, 0u };`,
          `  TriadHandle *${bhVar} = NULL;`,
          "  {",
          `    if (!triad_napi_unwrap_handle(env, ${jsArg}, &${bhVar})) {`,
          '      triad_set_trap(&nctx->core, 3, 0, 0, "expected Slice or Vec handle", NULL);',
          "      return triad_napi_throw_trap(env, nctx);",
          "    }",
          `    if (${bhVar}->nctx != nctx) {`,
          '      triad_set_trap(&nctx->core, 8, 0, 0, "native handle belongs to a different instance", NULL);',
          "      return triad_napi_throw_trap(env, nctx);",
          "    }",
          `    if (${bhVar}->kind == TRIAD_HK_SLICE && ${bhVar}->layout_id == ${slHc.layoutId}u && triad_napi_class_compat(${bhVar}->class_id, ${slHc.classId}u)) {`,
          `      if (!triad_hc_${slHc.classId}_resolve(${bhVar}, &${argVar})) {`,
          '        triad_set_trap(&nctx->core, 8, 0, 0, "use of invalidated Slice handle", NULL);',
          "        return triad_napi_throw_trap(env, nctx);",
          "      }",
          `    } else if (${bhVar}->kind == TRIAD_HK_VEC && ${bhVar}->layout_id == ${vecHc.layoutId}u && triad_napi_class_compat(${bhVar}->class_id, ${vecHc.classId}u)) {`,
          `      const ${V} *v = (const ${V} *)${bhVar}->payload_ptr;`,
          `      if (!triad_napi_handle_is_valid(${bhVar}) || !v->data) {`,
          '        triad_set_trap(&nctx->core, 8, 0, 0, "use of moved or disposed Vec handle", NULL);',
          "        return triad_napi_throw_trap(env, nctx);",
          "      }",
          "    } else {",
          '      triad_set_trap(&nctx->core, 3, 0, 0, "Slice/Vec element type mismatch", NULL);',
          "      return triad_napi_throw_trap(env, nctx);",
          "    }",
          "  }",
        );
        phase2Borrows.push(
          "  {",
          `    if (${bhVar}->kind == TRIAD_HK_SLICE) {`,
          `      if (!triad_hc_${slHc.classId}_resolve(${bhVar}, &${argVar})) {`,
          '        triad_set_trap(&nctx->core, 8, 0, 0, "use of invalidated Slice handle", NULL);',
          "        return triad_napi_throw_trap(env, nctx);",
          "      }",
          "    } else {",
          `      const ${V} *v = (const ${V} *)${bhVar}->payload_ptr;`,
          `      if (!triad_napi_handle_is_valid(${bhVar}) || !v->data) {`,
          '        triad_set_trap(&nctx->core, 8, 0, 0, "use of moved or disposed Vec handle", NULL);',
          "        return triad_napi_throw_trap(env, nctx);",
          "      }",
          `      ${argVar} = ${vpfx}_as_slice(v);`,
          "    }",
          `    borrows[borrowed_count++] = (TriadBorrowInfo){ ${bhVar}->root, ${bhVar}->payload_ptr, sizeof(${V}), (const void *)${argVar}.data, (size_t)${argVar}.len * sizeof(${E}), ${isMut}, true };`,
          "  }",
        );
      } else {
        const hc = reg.handleClassOf(inner);
        const cPtrTy = reg.core.cValType(p.ty);
        const compatFn = p.ty.k === "mut" ? "triad_napi_class_compat_mut" : "triad_napi_class_compat";
        const backingCheck =
          hc.kind === "vec"
            ? ` || !((const ${hc.cTypeName} *)${bhVar}->payload_ptr)->data`
            : hc.kind === "pool"
              ? ` || !((const ${hc.cTypeName} *)${bhVar}->payload_ptr)->buf`
              : hc.kind === "arena"
                ? ` || !((const triad_arena *)${bhVar}->payload_ptr)->buf`
                : hc.kind === "ringTx" || hc.kind === "ringRx"
                  ? ` || !((const ${hc.cTypeName} *)${bhVar}->payload_ptr)->ring`
                  : "";
        out.push(
          `  ${cPtrTy} ${argVar} = NULL;`,
          `  TriadHandle *${bhVar} = NULL;`,
          "  {",
          `    if (!triad_napi_unwrap_handle(env, ${jsArg}, &${bhVar})) {`,
          '      triad_set_trap(&nctx->core, 3, 0, 0, "expected native handle", NULL);',
          "      return triad_napi_throw_trap(env, nctx);",
          "    }",
          `    if (${bhVar}->kind != ${hc.kindEnum} || ${bhVar}->layout_id != ${hc.layoutId}u || !${compatFn}(${bhVar}->class_id, ${hc.classId}u)) {`,
          '      triad_set_trap(&nctx->core, 3, 0, 0, "native handle type mismatch", NULL);',
          "      return triad_napi_throw_trap(env, nctx);",
          "    }",
          `    if (${bhVar}->nctx != nctx || !triad_napi_handle_is_valid(${bhVar})${backingCheck}) {`,
          '      triad_set_trap(&nctx->core, 8, 0, 0, "use of moved, disposed, or foreign native handle", NULL);',
          "      return triad_napi_throw_trap(env, nctx);",
          "    }",
          "  }",
        );
        phase2Borrows.push(
          "  {",
          `    if (!triad_napi_handle_is_valid(${bhVar})${backingCheck}) {`,
          '      triad_set_trap(&nctx->core, 8, 0, 0, "use of moved or disposed native handle", NULL);',
          "      return triad_napi_throw_trap(env, nctx);",
          "    }",
          `    ${argVar} = (${cPtrTy})${bhVar}->payload_ptr;`,
          `    borrows[borrowed_count++] = (TriadBorrowInfo){ ${bhVar}->root, ${bhVar}->payload_ptr, sizeof(${hc.cTypeName}), NULL, 0u, ${isMut}, false };`,
          "  }",
        );
        if (p.ty.k === "mut") {
          if (inner.k === "vec") {
            postCallInvalidations.push(`  triad_napi_bump_epoch(&${bhVar}->root->slice_epoch);`);
          } else if (inner.k === "record" && inner.ownedStruct) {
            if (hasMutableOwnedField(inner)) {
              postCallInvalidations.push(`  triad_napi_bump_epoch(&${bhVar}->root->epoch);`);
              postCallInvalidations.push(`  triad_napi_bump_epoch(&${bhVar}->root->slice_epoch);`);
            } else if (containsVecStrictType(inner)) {
              postCallInvalidations.push(`  triad_napi_bump_epoch(&${bhVar}->root->slice_epoch);`);
            }
          }
        }
      }
    } else {
      const cT = reg.core.cValType(p.ty);
      const uFn = reg.unmarshalFn(p.ty);
      out.push(
        `  ${cT} ${argVar} = ${reg.core.cZeroInit(p.ty)};`,
        `  if (!${uFn}(env, nctx, ${jsArg}, &${argVar}, &moves)) return triad_napi_throw_trap(env, nctx);`,
      );
    }
  }

  // Phase 2 (zero JS execution): re-validate all pending moves and borrowed handles after JS getters finish,
  // resolve fresh Slice/container pointers, enforce move+borrow / Mut aliasing / T013 overlap, then commit moves!
  if (pCount > 0) {
    out.push(
      "  for (size_t mi = 0u; mi < moves.len; mi++) {",
      "    TriadHandle *mh = moves.items[mi].h;",
      "    if (mh->is_view || !mh->alive) {",
      '      triad_set_trap(&nctx->core, 8, 0, 0, "use of moved, disposed, or borrowed native handle", NULL);',
      "      return triad_napi_throw_trap(env, nctx);",
      "    }",
      "  }",
      ...phase2Borrows,
      "  for (size_t bi = 0u; bi < borrowed_count; bi++) {",
      "    for (size_t mi = 0u; mi < moves.len; mi++) {",
      "      if (borrows[bi].root == moves.items[mi].h) {",
      '        triad_set_trap(&nctx->core, 8, 0, 0, "cannot borrow and move the same handle in one call", NULL);',
      "        return triad_napi_throw_trap(env, nctx);",
      "      }",
      "    }",
      "    for (size_t bj = bi + 1u; bj < borrowed_count; bj++) {",
      "      if (!borrows[bi].is_mut && !borrows[bj].is_mut) continue;",
      "      if (borrows[bi].root != borrows[bj].root) continue;",
      "      if (borrows[bi].is_slice && borrows[bj].is_slice) {",
      "        if (triad_ranges_overlap(borrows[bi].slice_ptr, borrows[bi].slice_bytes, borrows[bj].slice_ptr, borrows[bj].slice_bytes)) {",
      '          triad_set_trap(&nctx->core, 13, 0, 0, "overlapping slice arguments", NULL);',
      "          return triad_napi_throw_trap(env, nctx);",
      "        }",
      "      } else if (triad_ranges_overlap(borrows[bi].container_ptr, borrows[bi].container_bytes, borrows[bj].container_ptr, borrows[bj].container_bytes)) {",
      '        triad_set_trap(&nctx->core, 8, 0, 0, "exclusive mutable borrow aliasing violation", NULL);',
      "        return triad_napi_throw_trap(env, nctx);",
      "      }",
      "    }",
      "  }",
      "  triad_napi_commit_moves(nctx, &moves);",
    );
  }

  const cTarget = cFnName(fn.name);
  out.push(
    "  TriadTrapBus *prev_tls_bus = triad_tls_trap_bus;",
    "  TriadNapiCtx *prev_tls_nctx = triad_tls_nctx;",
    "  triad_tls_trap_bus = nctx->trap_bus;",
    "  triad_tls_nctx = nctx;",
    "  if (atomic_load_explicit(&triad_active_head, memory_order_relaxed) != nctx->trap_bus) {",
    "    triad_trap_bus_promote(nctx->trap_bus);",
    "  }",
  );
  if (fn.ret.k === "void" || fn.ret.k === "never") {
    out.push(
      `  ${cTarget}(${callArgs.join(", ")});`,
      "  triad_tls_trap_bus = prev_tls_bus;",
      "  triad_tls_nctx = prev_tls_nctx;",
      ...postCallInvalidations,
      "  bool had_core_trap = (nctx->core.trap_code != 0);",
      "  bool has_trap = triad_napi_drain_trap_bus(nctx);",
      "  if (had_core_trap || has_trap) return triad_napi_throw_trap(env, nctx);",
      "  return undef;",
    );
  } else {
    const rT = reg.core.cValType(fn.ret);
    const mFn = reg.marshalFn(fn.ret);
    const retDrop = isOwnedStrictType(fn.ret) ? reg.core.dropFnName(fn.ret) : undefined;
    out.push(
      `  ${rT} res = ${cTarget}(${callArgs.join(", ")});`,
      "  triad_tls_trap_bus = prev_tls_bus;",
      "  triad_tls_nctx = prev_tls_nctx;",
      ...postCallInvalidations,
      "  bool had_core_trap = (nctx->core.trap_code != 0);",
      "  bool has_trap = triad_napi_drain_trap_bus(nctx);",
      "  if (had_core_trap || has_trap) {",
      ...(retDrop ? ["    if (!had_core_trap) {", `      ${retDrop}(&nctx->core, &res);`, "    }"] : []),
      "    return triad_napi_throw_trap(env, nctx);",
      "  }",
      "  napi_value out = NULL;",
      `  if (!${mFn}(env, nctx, res, &out)) return triad_napi_throw_trap(env, nctx);`,
      "  return out;",
    );
  }
  out.push("}", "");
  return out.join("\n");
}

function emitRtAudioKernels(mod: IrModule, reg: NapiRegistry): string {
  const kernels = mod.rtAudioKernels ?? [];
  const out: string[] = [
    "/* ---- RT Audio Kernels (rtAudioKernel<S>) ---- */",
    "static bool triad_napi_attach_cb(napi_env env, napi_value obj, const char *utf8name, napi_value sym, const char *debug_name, napi_callback cb, napi_property_attributes attrs, TriadNapiCtx *nctx);",
  ];
  const cSliceF32 = kernels.length > 0 ? reg.core.cValType(sliceT(F32_T)) : "";

  for (let ki = 0; ki < kernels.length; ki++) {
    const k = kernels[ki]!;
    const cId = escapeCIdent(k.id);
    const cStateT = reg.core.cValType(k.stateTy);
    const uState = reg.unmarshalFn(k.stateTy);
    const cTarget = cFnName(k.irName);
    const isOwned = isOwnedStrictType(k.stateTy);
    const cDrop = isOwned ? reg.core.dropFnName(k.stateTy) : undefined;
    const cCount = isOwned ? reg.core.countAllocsFnName(k.stateTy) : undefined;
    const magic0 = `0x5452414452544230ULL ^ (uint64_t)${ki + 1}u`;
    const magic1 = `0x9e3779b97f4a7c15ULL ^ (uint64_t)${ki * 131 + 7}u`;
    const stateArg = k.stateByMut ? "&box->state" : "box->state";

    out.push(
      `typedef struct TriadRtBox_${cId} {`,
      "  uint64_t magic0;",
      "  uint64_t magic1;",
      "  TriadNapiCtx *nctx;",
      "  TriadTrapBus *trap_bus;",
      "  _Atomic uint32_t rt_state; /* bit 0 = alive, bit 1 = in_render */",
      "  _Atomic bool trapped;",
      "  int64_t owned_allocs;",
      `  ${cStateT} state;`,
      `} TriadRtBox_${cId};`,
      "",
      `static void triad_rt_box_release_state_${cId}(TriadRtBox_${cId} *box) {`,
      "  if (!box) return;",
      "  uint32_t prev = atomic_fetch_and_explicit(&box->rt_state, ~1u, memory_order_acq_rel);",
      "  if ((prev & 1u) == 0u) return;",
      "  while ((atomic_load_explicit(&box->rt_state, memory_order_acquire) & 2u) != 0u) {",
      "#if defined(__linux__)",
      "    sched_yield();",
      "#endif",
      "  }",
      "  if (box->owned_allocs != 0) {",
      "    box->nctx->core.live_managed_handles -= box->owned_allocs;",
      "    box->owned_allocs = 0;",
      "  }",
      ...(cDrop ? [`  ${cDrop}(&box->nctx->core, &box->state);`] : []),
      "  if (box->trap_bus) {",
      "    triad_trap_bus_release(box->trap_bus);",
      "    box->trap_bus = NULL;",
      "  }",
      "}",
      "",
      `static void triad_rt_box_destroy_${cId}(napi_env env, TriadRtBox_${cId} *box) {`,
      "  if (!box) return;",
      `  triad_rt_box_release_state_${cId}(box);`,
      "  TriadNapiCtx *nctx = box->nctx;",
      "  box->nctx = NULL;",
      "  free(box);",
      "  if (nctx) triad_nctx_release(env, nctx);",
      "}",
      "",
      `static void triad_rt_box_finalize_${cId}(napi_env env, void *data, void *hint) {`,
      "  (void)hint;",
      `  triad_rt_box_destroy_${cId}(env, (TriadRtBox_${cId} *)data);`,
      "}",
      "",
      `static void triad_rt_render_c_${cId}(void *raw_box, float *out, uint32_t samples, uint32_t frames) {`,
      `  TriadRtBox_${cId} *box = (TriadRtBox_${cId} *)raw_box;`,
      "  if (!box) {",
      "    if (out && samples > 0u) memset(out, 0, (size_t)samples * sizeof(float));",
      "    return;",
      "  }",
      "  uint32_t expected = 1u;",
      "  if (!atomic_compare_exchange_strong_explicit(&box->rt_state, &expected, 3u, memory_order_acq_rel, memory_order_acquire)) {",
      "    if (out && samples > 0u) memset(out, 0, (size_t)samples * sizeof(float));",
      "    return;",
      "  }",
      "  if (atomic_load_explicit(&box->trapped, memory_order_acquire)) {",
      "    if (out && samples > 0u) memset(out, 0, (size_t)samples * sizeof(float));",
      "    atomic_fetch_and_explicit(&box->rt_state, ~2u, memory_order_release);",
      "    return;",
      "  }",
      "  if (!out && samples > 0u) {",
      "    atomic_fetch_and_explicit(&box->rt_state, ~2u, memory_order_release);",
      "    return;",
      "  }",
      "  TriadCtx local_ctx;",
      "  triad_ctx_init(&local_ctx);",
      "  local_ctx.budget_forbid_alloc = true;",
      "  TRIAD_SYNC_EXT_TRAP_SEQ(&local_ctx);",
      `  ${cSliceF32} sl = { out, samples };`,
      `  ${cTarget}(&local_ctx, ${stateArg}, sl, frames);`,
      "  if (local_ctx.trap_code != 0) {",
      "    atomic_store_explicit(&box->trapped, true, memory_order_release);",
      "    if (out && samples > 0u) memset(out, 0, (size_t)samples * sizeof(float));",
      "    if (box->trap_bus) triad_trap_bus_publish(box->trap_bus, &local_ctx);",
      "  }",
      "  atomic_fetch_and_explicit(&box->rt_state, ~2u, memory_order_release);",
      "}",
      "",
      `static bool triad_rt_unwrap_box_${cId}(napi_env env, napi_value val, TriadRtBox_${cId} **out) {`,
      "  bool tagged = false;",
      "  if (napi_check_object_type_tag(env, val, &TRIAD_RT_BOX_TAG, &tagged) != napi_ok || !tagged) return false;",
      "  void *raw = NULL;",
      "  if (napi_unwrap(env, val, &raw) != napi_ok || !raw) return false;",
      `  TriadRtBox_${cId} *box = (TriadRtBox_${cId} *)raw;`,
      `  if (box->magic0 != (${magic0}) || box->magic1 != (${magic1})) return false;`,
      "  *out = box;",
      "  return true;",
      "}",
      "",
      `static napi_value triad_rt_render_common_${cId}(napi_env env, TriadNapiCtx *nctx, TriadRtBox_${cId} *box, napi_value out_arg, napi_value frames_arg) {`,
      "  if (triad_napi_drain_trap_bus(nctx)) return triad_napi_throw_trap(env, nctx);",
      "  napi_value undef; napi_get_undefined(env, &undef);",
      "  if ((atomic_load_explicit(&box->rt_state, memory_order_acquire) & 1u) == 0u || box->nctx != nctx) {",
      '    triad_set_trap(&nctx->core, 8, 0, 0, "use of freed or foreign RtAudioBox", NULL);',
      "    return triad_napi_throw_trap(env, nctx);",
      "  }",
      "  bool is_ta = false;",
      "  if (napi_is_typedarray(env, out_arg, &is_ta) != napi_ok || !is_ta) {",
      '    triad_set_trap(&nctx->core, 3, 0, 0, "expected Float32Array for RT audio output", NULL);',
      "    return triad_napi_throw_trap(env, nctx);",
      "  }",
      "  napi_typedarray_type ta_type;",
      "  size_t ta_len = 0u;",
      "  void *ta_data = NULL;",
      "  if (napi_get_typedarray_info(env, out_arg, &ta_type, &ta_len, &ta_data, NULL, NULL) != napi_ok || ta_type != napi_float32_array) {",
      '    triad_set_trap(&nctx->core, 3, 0, 0, "expected Float32Array for RT audio output", NULL);',
      "    return triad_napi_throw_trap(env, nctx);",
      "  }",
      "  if (ta_len > (size_t)UINT32_MAX) {",
      '    triad_set_trap(&nctx->core, 3, 0, 0, "Float32Array length exceeds u32", NULL);',
      "    return triad_napi_throw_trap(env, nctx);",
      "  }",
      "  uint32_t frames = 0u;",
      "  if (!triad_napi_get_u32(env, nctx, frames_arg, &frames)) return triad_napi_throw_trap(env, nctx);",
      `  triad_rt_render_c_${cId}(box, (float *)ta_data, (uint32_t)ta_len, frames);`,
      "  if (triad_napi_drain_trap_bus(nctx)) return triad_napi_throw_trap(env, nctx);",
      "  return undef;",
      "}",
      "",
      `static napi_value triad_rt_box_get_ptr_${cId}(napi_env env, napi_callback_info info) {`,
      "  napi_value this_arg = NULL;",
      "  napi_get_cb_info(env, info, NULL, NULL, &this_arg, NULL);",
      `  TriadRtBox_${cId} *box = NULL;`,
      `  uint64_t addr = (triad_rt_unwrap_box_${cId}(env, this_arg, &box) && (atomic_load_explicit(&box->rt_state, memory_order_acquire) & 1u) != 0u) ? (uint64_t)(uintptr_t)box : 0ULL;`,
      "  napi_value out; napi_create_bigint_uint64(env, addr, &out); return out;",
      "}",
      "",
      `static napi_value triad_rt_box_get_render_addr_${cId}(napi_env env, napi_callback_info info) {`,
      "  (void)info;",
      `  napi_value out; napi_create_bigint_uint64(env, (uint64_t)(uintptr_t)&triad_rt_render_c_${cId}, &out); return out;`,
      "}",
      "",
      `static napi_value triad_rt_box_render_m_${cId}(napi_env env, napi_callback_info info) {`,
      "  size_t argc = 2u; napi_value argv[2]; napi_value this_arg = NULL; void *raw = NULL;",
      "  napi_get_cb_info(env, info, &argc, argv, &this_arg, &raw);",
      "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
      "  napi_value undef; napi_get_undefined(env, &undef);",
      `  TriadRtBox_${cId} *box = NULL;`,
      `  if (!triad_rt_unwrap_box_${cId}(env, this_arg, &box)) {`,
      '    triad_set_trap(&nctx->core, 3, 0, 0, "expected RtAudioBox", NULL);',
      "    return triad_napi_throw_trap(env, nctx);",
      "  }",
      `  return triad_rt_render_common_${cId}(env, nctx, box, argc > 0u ? argv[0] : undef, argc > 1u ? argv[1] : undef);`,
      "}",
      "",
      `static napi_value triad_rt_box_free_m_${cId}(napi_env env, napi_callback_info info) {`,
      "  napi_value this_arg = NULL;",
      "  napi_get_cb_info(env, info, NULL, NULL, &this_arg, NULL);",
      `  TriadRtBox_${cId} *box = NULL;`,
      `  if (triad_rt_unwrap_box_${cId}(env, this_arg, &box)) triad_rt_box_release_state_${cId}(box);`,
      "  napi_value undef; napi_get_undefined(env, &undef); return undef;",
      "}",
      "",
      `static napi_value triad_rt_k_init_${cId}(napi_env env, napi_callback_info info) {`,
      "  size_t argc = 1u; napi_value argv[1]; void *raw = NULL;",
      "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);",
      "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
      "  napi_value undef; napi_get_undefined(env, &undef);",
      `  TriadPendingMove move_buf[${Math.max(1, maxMovesInType(k.stateTy))}];`,
      `  TriadPendingMoves moves = { move_buf, 0u, ${Math.max(1, maxMovesInType(k.stateTy))}u };`,
      `  ${cStateT} st_val = ${reg.core.cZeroInit(k.stateTy)};`,
      `  if (!${uState}(env, nctx, argc > 0u ? argv[0] : undef, &st_val, &moves)) return triad_napi_throw_trap(env, nctx);`,
      "  for (size_t mi = 0u; mi < moves.len; mi++) {",
      "    TriadHandle *mh = moves.items[mi].h;",
      "    if (mh->is_view || !mh->alive) {",
      '      triad_set_trap(&nctx->core, 8, 0, 0, "use of moved, disposed, or borrowed native handle", NULL);',
      "      return triad_napi_throw_trap(env, nctx);",
      "    }",
      "  }",
      `  TriadRtBox_${cId} *box = (TriadRtBox_${cId} *)calloc(1u, sizeof(TriadRtBox_${cId}));`,
      "  if (!box) {",
      '    triad_set_trap(&nctx->core, 6, 0, 0, "out of memory allocating RtAudioBox", NULL);',
      "    return triad_napi_throw_trap(env, nctx);",
      "  }",
      "  triad_napi_commit_moves(nctx, &moves);",
      `  box->magic0 = ${magic0};`,
      `  box->magic1 = ${magic1};`,
      "  box->nctx = nctx;",
      "  nctx->core.refcount++;",
      "  box->trap_bus = nctx->trap_bus;",
      "  if (box->trap_bus) triad_trap_bus_retain(box->trap_bus);",
      "  atomic_init(&box->rt_state, 1u);",
      "  atomic_init(&box->trapped, false);",
      "  box->state = st_val;",
      `  box->owned_allocs = ${cCount ? `${cCount}(&box->state)` : "0"};`,
      "  nctx->core.live_managed_handles += box->owned_allocs;",
      "  napi_value obj = NULL, global_obj = NULL, sym_ctor = NULL, dispose_sym = NULL, handle_sym = NULL, true_val = NULL;",
      "  if (napi_create_object(env, &obj) != napi_ok ||",
      "      napi_get_boolean(env, true, &true_val) != napi_ok ||",
      '      node_api_symbol_for(env, "triad.nativeHandle", 18u, &handle_sym) != napi_ok ||',
      "      napi_get_global(env, &global_obj) != napi_ok ||",
      '      napi_get_named_property(env, global_obj, "Symbol", &sym_ctor) != napi_ok ||',
      '      napi_get_named_property(env, sym_ctor, "dispose", &dispose_sym) != napi_ok ||',
      "      napi_type_tag_object(env, obj, &TRIAD_RT_BOX_TAG) != napi_ok ||",
      `      napi_wrap(env, obj, box, triad_rt_box_finalize_${cId}, NULL, NULL) != napi_ok) {`,
      `    triad_rt_box_destroy_${cId}(env, box);`,
      "    return NULL;",
      "  }",
      "  napi_property_descriptor bprops[6] = {",
      `    { "boxPtr", NULL, NULL, triad_rt_box_get_ptr_${cId}, NULL, NULL, napi_enumerable, NULL },`,
      `    { "renderCAddr", NULL, NULL, triad_rt_box_get_render_addr_${cId}, NULL, NULL, napi_enumerable, NULL },`,
      `    { "free", NULL, triad_rt_box_free_m_${cId}, NULL, NULL, NULL, napi_default_method, NULL },`,
      `    { "dispose", NULL, triad_rt_box_free_m_${cId}, NULL, NULL, NULL, napi_default_method, NULL },`,
      `    { NULL, dispose_sym, triad_rt_box_free_m_${cId}, NULL, NULL, NULL, napi_default_method, NULL },`,
      "    { NULL, handle_sym, NULL, NULL, NULL, true_val, napi_default, NULL },",
      "  };",
      "  if (napi_define_properties(env, obj, 6u, bprops) != napi_ok) return NULL;",
      `  if (!triad_napi_attach_cb(env, obj, "render", NULL, "render", triad_rt_box_render_m_${cId}, napi_default_method, nctx)) return NULL;`,
      "  return obj;",
      "}",
      "",
      `static napi_value triad_rt_k_render_${cId}(napi_env env, napi_callback_info info) {`,
      "  size_t argc = 3u; napi_value argv[3]; void *raw = NULL;",
      "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);",
      "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
      "  napi_value undef; napi_get_undefined(env, &undef);",
      `  TriadRtBox_${cId} *box = NULL;`,
      `  if (argc < 1u || !triad_rt_unwrap_box_${cId}(env, argv[0], &box)) {`,
      '    triad_set_trap(&nctx->core, 3, 0, 0, "expected RtAudioBox for this kernel", NULL);',
      "    return triad_napi_throw_trap(env, nctx);",
      "  }",
      `  return triad_rt_render_common_${cId}(env, nctx, box, argc > 1u ? argv[1] : undef, argc > 2u ? argv[2] : undef);`,
      "}",
      "",
      `static napi_value triad_rt_k_free_${cId}(napi_env env, napi_callback_info info) {`,
      "  size_t argc = 1u; napi_value argv[1]; void *raw = NULL;",
      "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);",
      "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
      `  TriadRtBox_${cId} *box = NULL;`,
      `  if (argc < 1u || !triad_rt_unwrap_box_${cId}(env, argv[0], &box)) {`,
      '    triad_set_trap(&nctx->core, 3, 0, 0, "expected RtAudioBox for this kernel", NULL);',
      "    return triad_napi_throw_trap(env, nctx);",
      "  }",
      "  if (box->nctx != nctx) {",
      '    triad_set_trap(&nctx->core, 8, 0, 0, "use of foreign RtAudioBox", NULL);',
      "    return triad_napi_throw_trap(env, nctx);",
      "  }",
      `  triad_rt_box_release_state_${cId}(box);`,
      "  napi_value undef; napi_get_undefined(env, &undef); return undef;",
      "}",
      "",
    );
  }

  const maxKernelIdLen = Math.max(0, ...kernels.map((k) => Buffer.byteLength(k.id, "utf8")));
  out.push(
    "static napi_value triad_napi_rt_kernel(napi_env env, napi_callback_info info) {",
    "  size_t argc = 1u; napi_value argv[1]; void *raw = NULL;",
    "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  if (argc < 1u) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected kernel id string", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    "  size_t id_need = 0u;",
    "  if (napi_get_value_string_utf8(env, argv[0], NULL, 0u, &id_need) != napi_ok) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected kernel id string", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    `  if (id_need > ${maxKernelIdLen}u) {`,
    '    triad_set_trap(&nctx->core, 6, 0, 0, "unknown RT audio kernel id", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    `  char id_buf[${maxKernelIdLen + 1}]; size_t id_len = 0u;`,
    "  if (napi_get_value_string_utf8(env, argv[0], id_buf, sizeof(id_buf), &id_len) != napi_ok) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected kernel id string", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
  );
  for (const k of kernels) {
    const cId = escapeCIdent(k.id);
    const idByteLen = Buffer.byteLength(k.id, "utf8");
    out.push(
      `  if (id_len == ${idByteLen}u && memcmp(id_buf, ${cStringLiteral(k.id)}, ${idByteLen}u) == 0) {`,
      "    napi_value obj = NULL, id_val = NULL, addr_val = NULL;",
      "    if (napi_create_object(env, &obj) != napi_ok ||",
      `        napi_create_string_utf8(env, ${cStringLiteral(k.id)}, NAPI_AUTO_LENGTH, &id_val) != napi_ok ||`,
      `        napi_create_bigint_uint64(env, (uint64_t)(uintptr_t)&triad_rt_render_c_${cId}, &addr_val) != napi_ok) return NULL;`,
      "    nctx->core.refcount++;",
      "    if (napi_add_finalizer(env, obj, nctx, triad_nctx_finalize_cb, NULL, NULL) != napi_ok) {",
      "      triad_nctx_release(env, nctx);",
      "      return NULL;",
      "    }",
      "    napi_property_descriptor kprops[2] = {",
      '      { "id", NULL, NULL, NULL, NULL, id_val, napi_enumerable, NULL },',
      '      { "renderCAddr", NULL, NULL, NULL, NULL, addr_val, napi_enumerable, NULL },',
      "    };",
      "    if (napi_define_properties(env, obj, 2u, kprops) != napi_ok) return NULL;",
      `    if (!triad_napi_attach_cb(env, obj, "init", NULL, "init", triad_rt_k_init_${cId}, napi_default_method, nctx)) return NULL;`,
      `    if (!triad_napi_attach_cb(env, obj, "render", NULL, "render", triad_rt_k_render_${cId}, napi_default_method, nctx)) return NULL;`,
      `    if (!triad_napi_attach_cb(env, obj, "free", NULL, "free", triad_rt_k_free_${cId}, napi_default_method, nctx)) return NULL;`,
      "    return obj;",
      "  }",
    );
  }
  out.push(
    '  triad_set_trap(&nctx->core, 6, 0, 0, "unknown RT audio kernel id", NULL);',
    "  return triad_napi_throw_trap(env, nctx);",
    "}",
    "",
  );
  return out.join("\n");
}

function emitInstanceFactoryAndInit(mod: IrModule): string {
  const out: string[] = [
    "/* ---- Instrumentation & Instance Factory ---- */",
    "static napi_value triad_napi_live_allocs(napi_env env, napi_callback_info info) {",
    "  void *raw = NULL;",
    "  napi_get_cb_info(env, info, NULL, NULL, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  napi_value out; napi_create_int64(env, nctx->core.live_allocs, &out); return out;",
    "}",
    "",
    "static napi_value triad_napi_live_managed_handles(napi_env env, napi_callback_info info) {",
    "  void *raw = NULL;",
    "  napi_get_cb_info(env, info, NULL, NULL, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  napi_value out; napi_create_int64(env, nctx->core.live_managed_handles, &out); return out;",
    "}",
    "",
    "static napi_value triad_napi_alloc_stats(napi_env env, napi_callback_info info) {",
    "  void *raw = NULL;",
    "  napi_get_cb_info(env, info, NULL, NULL, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  napi_value obj, la, lb, pb, ta, tb, tr;",
    "  napi_create_object(env, &obj);",
    "  napi_create_double(env, (double)nctx->core.live_allocs, &la);",
    "  napi_create_double(env, (double)nctx->core.live_bytes, &lb);",
    "  napi_create_double(env, (double)nctx->core.peak_bytes, &pb);",
    "  napi_create_double(env, (double)nctx->core.total_allocs, &ta);",
    "  napi_create_double(env, (double)nctx->core.total_alloc_bytes, &tb);",
    "  napi_create_double(env, (double)nctx->core.total_reallocs, &tr);",
    "  napi_property_descriptor props[6] = {",
    '    { "liveAllocs", NULL, NULL, NULL, NULL, la, napi_default_jsproperty, NULL },',
    '    { "liveBytes", NULL, NULL, NULL, NULL, lb, napi_default_jsproperty, NULL },',
    '    { "peakBytes", NULL, NULL, NULL, NULL, pb, napi_default_jsproperty, NULL },',
    '    { "totalAllocs", NULL, NULL, NULL, NULL, ta, napi_default_jsproperty, NULL },',
    '    { "totalAllocBytes", NULL, NULL, NULL, NULL, tb, napi_default_jsproperty, NULL },',
    '    { "totalReallocs", NULL, NULL, NULL, NULL, tr, napi_default_jsproperty, NULL },',
    "  };",
    "  napi_define_properties(env, obj, 6u, props);",
    "  return obj;",
    "}",
    "",
    "static napi_value triad_napi_alloc_leak_sites(napi_env env, napi_callback_info info) {",
    "  void *raw = NULL;",
    "  napi_get_cb_info(env, info, NULL, NULL, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "#if defined(TRIAD_TRACK_ALLOCS) && TRIAD_TRACK_ALLOCS",
    "  napi_value arr;",
    "  napi_create_array_with_length(env, (size_t)nctx->core.alloc_sites_len, &arr);",
    "  for (uint32_t i = 0u; i < nctx->core.alloc_sites_len; i++) {",
    "    TriadAllocSite s = nctx->core.alloc_sites[i];",
    "    napi_value item, bv, fv, lv, cv;",
    "    napi_create_object(env, &item);",
    "    napi_create_double(env, (double)s.bytes, &bv);",
    '    napi_create_string_utf8(env, s.file ? s.file : "", NAPI_AUTO_LENGTH, &fv);',
    "    napi_create_int32(env, s.line, &lv);",
    "    napi_create_int32(env, s.col, &cv);",
    "    napi_property_descriptor props[4] = {",
    '      { "bytes", NULL, NULL, NULL, NULL, bv, napi_default_jsproperty, NULL },',
    '      { "file", NULL, NULL, NULL, NULL, fv, napi_default_jsproperty, NULL },',
    '      { "line", NULL, NULL, NULL, NULL, lv, napi_default_jsproperty, NULL },',
    '      { "col", NULL, NULL, NULL, NULL, cv, napi_default_jsproperty, NULL },',
    "    };",
    "    napi_define_properties(env, item, 4u, props);",
    "    napi_set_element(env, arr, i, item);",
    "  }",
    "  return arr;",
    "#else",
    "  (void)nctx;",
    "  napi_value arr;",
    "  napi_create_array_with_length(env, 0u, &arr);",
    "  return arr;",
    "#endif",
    "}",
    "",
    "static inline int64_t triad_napi_clamp_budget(double d, int64_t fallback) {",
    "  if (!isfinite(d)) return d > 0.0 ? INT64_MAX : fallback;",
    "  if (d >= 9223372036854775808.0) return INT64_MAX;",
    "  if (d < -9223372036854775808.0) return -1;",
    "  return (int64_t)d;",
    "}",
    "",
    "static napi_value triad_napi_set_alloc_budget(napi_env env, napi_callback_info info) {",
    "  size_t argc = 3u; napi_value argv[3]; void *raw = NULL;",
    "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  int64_t prev_live = nctx->core.budget_live_limit;",
    "  int64_t prev_total = nctx->core.budget_total_limit;",
    "  bool prev_forbid = nctx->core.budget_forbid_alloc;",
    "  if (argc >= 1u) {",
    "    double d = -1.0;",
    "    if (napi_get_value_double(env, argv[0], &d) == napi_ok) nctx->core.budget_live_limit = triad_napi_clamp_budget(d, prev_live);",
    "  }",
    "  if (argc >= 2u) {",
    "    double d = -1.0;",
    "    if (napi_get_value_double(env, argv[1], &d) == napi_ok) nctx->core.budget_total_limit = triad_napi_clamp_budget(d, prev_total);",
    "  }",
    "  if (argc >= 3u) {",
    "    bool b = false;",
    "    if (napi_get_value_bool(env, argv[2], &b) == napi_ok) nctx->core.budget_forbid_alloc = b;",
    "  }",
    "  napi_value obj, pl, pt, pf;",
    "  napi_create_object(env, &obj);",
    "  napi_create_double(env, (double)prev_live, &pl);",
    "  napi_create_double(env, (double)prev_total, &pt);",
    "  napi_get_boolean(env, prev_forbid, &pf);",
    "  napi_property_descriptor props[3] = {",
    '    { "prevLiveLimit", NULL, NULL, NULL, NULL, pl, napi_default_jsproperty, NULL },',
    '    { "prevTotalLimit", NULL, NULL, NULL, NULL, pt, napi_default_jsproperty, NULL },',
    '    { "prevForbidAny", NULL, NULL, NULL, NULL, pf, napi_default_jsproperty, NULL },',
    "  };",
    "  napi_define_properties(env, obj, 3u, props);",
    "  return obj;",
    "}",
    "",
    "static napi_value triad_napi_check_slice_overlap(napi_env env, napi_callback_info info) {",
    "  size_t argc = 5u; napi_value argv[5]; void *raw = NULL;",
    "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  napi_value undef; napi_get_undefined(env, &undef);",
    "  if (argc < 2u) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected two Vec/Slice handles", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    "  TriadHandle *ha = NULL, *hb = NULL;",
    "  if (!triad_napi_unwrap_handle(env, argv[0], &ha) || !triad_napi_unwrap_handle(env, argv[1], &hb)) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected Vec or Slice handles for overlap check", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    "  if (ha->nctx != nctx || hb->nctx != nctx) {",
    '    triad_set_trap(&nctx->core, 8, 0, 0, "native handle belongs to a different instance", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    "  const void *pa = NULL, *pb = NULL;",
    "  size_t ba = 0u, bb = 0u;",
    "  if (!triad_napi_slice_byte_range(nctx, ha, &pa, &ba)) return triad_napi_throw_trap(env, nctx);",
    "  if (!triad_napi_slice_byte_range(nctx, hb, &pb, &bb)) return triad_napi_throw_trap(env, nctx);",
    "  if (triad_ranges_overlap(pa, ba, pb, bb)) {",
    "    char fbuf[512]; fbuf[0] = '\\0';",
    "    const char *f_ptr = NULL;",
    "    int32_t line = 0, col = 0;",
    "    if (argc >= 3u) {",
    "      napi_valuetype ft;",
    "      if (napi_typeof(env, argv[2], &ft) == napi_ok && ft == napi_string) {",
    "        size_t flen = 0u;",
    "        napi_get_value_string_utf8(env, argv[2], fbuf, sizeof(fbuf), &flen);",
    "        f_ptr = fbuf;",
    "      }",
    "    }",
    "    if (argc >= 4u) napi_get_value_int32(env, argv[3], &line);",
    "    if (argc >= 5u) napi_get_value_int32(env, argv[4], &col);",
    '    triad_set_trap(&nctx->core, 13, line, col, "overlapping slice arguments", f_ptr);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    "  return undef;",
    "}",
    "",
    "static napi_value triad_napi_check_trap_bus(napi_env env, napi_callback_info info) {",
    "  void *raw = NULL;",
    "  napi_get_cb_info(env, info, NULL, NULL, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  if (triad_napi_drain_trap_bus(nctx)) return triad_napi_throw_trap(env, nctx);",
    "  napi_value undef; napi_get_undefined(env, &undef); return undef;",
    "}",
    "",
    "static napi_value triad_napi_retain_trap_bus(napi_env env, napi_callback_info info) {",
    "  void *raw = NULL;",
    "  napi_get_cb_info(env, info, NULL, NULL, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  uint64_t addr = 0ULL;",
    "  if (nctx && nctx->trap_bus) {",
    "    triad_trap_bus_retain(nctx->trap_bus);",
    "    nctx->external_bus_retains++;",
    "    addr = (uint64_t)(uintptr_t)nctx->trap_bus;",
    "  }",
    "  napi_value out = NULL;",
    "  napi_create_bigint_uint64(env, addr, &out);",
    "  return out;",
    "}",
    "",
    "static napi_value triad_napi_release_trap_bus(napi_env env, napi_callback_info info) {",
    "  void *raw = NULL;",
    "  napi_get_cb_info(env, info, NULL, NULL, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  if (nctx && nctx->trap_bus && nctx->external_bus_retains > 0u) {",
    "    nctx->external_bus_retains--;",
    "    triad_trap_bus_release(nctx->trap_bus);",
    "  }",
    "  napi_value undef; napi_get_undefined(env, &undef); return undef;",
    "}",
    "",
    "#if defined(TRIAD_MUTATE) && TRIAD_MUTATE",
    "static napi_value triad_napi_mut_arm(napi_env env, napi_callback_info info) {",
    "  size_t argc = 4u; napi_value argv[4]; void *raw = NULL;",
    "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  int32_t m_id = 0;",
    "  int64_t step_limit = 0;",
    "  bool recording = false;",
    "  int32_t watch_fn = -1;",
    "  if (argc >= 1u) (void)napi_get_value_int32(env, argv[0], &m_id);",
    "  if (argc >= 2u) (void)napi_get_value_int64(env, argv[1], &step_limit);",
    "  if (argc >= 3u) (void)napi_get_value_bool(env, argv[2], &recording);",
    "  if (argc >= 4u) {",
    "    napi_valuetype wt;",
    "    if (napi_typeof(env, argv[3], &wt) == napi_ok && wt == napi_number) {",
    "      (void)napi_get_value_int32(env, argv[3], &watch_fn);",
    "    }",
    "  }",
    "  nctx->core.mut_active_id = m_id;",
    "  nctx->core.mut_steps = 0ULL;",
    "  nctx->core.mut_step_limit = step_limit > 0 ? (uint64_t)step_limit : 0ULL;",
    "  nctx->core.mut_recording = recording;",
    "  nctx->core.mut_watch_fn = watch_fn;",
    "  nctx->core.mut_watch_depth = 0u;",
    "  memset(nctx->core.mut_reached_fns, 0, sizeof(nctx->core.mut_reached_fns));",
    "  memset(nctx->core.mut_reached_mutants, 0, sizeof(nctx->core.mut_reached_mutants));",
    "  napi_value undef; napi_get_undefined(env, &undef); return undef;",
    "}",
    "",
    "static napi_value triad_napi_mut_read_reached(napi_env env, napi_callback_info info) {",
    "  void *raw = NULL;",
    "  napi_get_cb_info(env, info, NULL, NULL, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  napi_value obj = NULL, steps_v = NULL, fns_arr = NULL, muts_arr = NULL;",
    "  if (napi_create_object(env, &obj) != napi_ok ||",
    "      napi_create_double(env, (double)nctx->core.mut_steps, &steps_v) != napi_ok ||",
    "      napi_create_array(env, &fns_arr) != napi_ok ||",
    "      napi_create_array(env, &muts_arr) != napi_ok) return NULL;",
    "  uint32_t fi = 0u;",
    "  for (uint32_t w = 0u; w < TRIAD_MUT_FN_WORDS; w++) {",
    "    uint64_t bits = nctx->core.mut_reached_fns[w];",
    "    if (bits == 0ULL) continue;",
    "    for (uint32_t b = 0u; b < 64u; b++) {",
    "      if ((bits & (1ULL << b)) != 0ULL) {",
    "        uint32_t fn_id = w * 64u + b;",
    "        if (fn_id < TRIAD_MUT_FN_COUNT) {",
    "          napi_value v = NULL;",
    "          napi_create_uint32(env, fn_id, &v);",
    "          napi_set_element(env, fns_arr, fi++, v);",
    "        }",
    "      }",
    "    }",
    "  }",
    "  uint32_t mi = 0u;",
    "  for (uint32_t w = 0u; w < TRIAD_MUT_WORDS; w++) {",
    "    uint64_t bits = nctx->core.mut_reached_mutants[w];",
    "    if (bits == 0ULL) continue;",
    "    for (uint32_t b = 0u; b < 64u; b++) {",
    "      if ((bits & (1ULL << b)) != 0ULL) {",
    "        uint32_t idx = w * 64u + b;",
    "        if (idx < TRIAD_MUT_COUNT) {",
    "          napi_value v = NULL;",
    "          napi_create_uint32(env, idx + 1u, &v);",
    "          napi_set_element(env, muts_arr, mi++, v);",
    "        }",
    "      }",
    "    }",
    "  }",
    '  napi_set_named_property(env, obj, "steps", steps_v);',
    '  napi_set_named_property(env, obj, "fns", fns_arr);',
    '  napi_set_named_property(env, obj, "mutants", muts_arr);',
    "  return obj;",
    "}",
    "#endif",
    "",
    "static bool triad_napi_attach_cb(napi_env env, napi_value obj, const char *utf8name, napi_value sym, const char *debug_name, napi_callback cb, napi_property_attributes attrs, TriadNapiCtx *nctx) {",
    "  napi_value fn = NULL;",
    "  if (napi_create_function(env, debug_name, NAPI_AUTO_LENGTH, cb, nctx, &fn) != napi_ok) return false;",
    "  nctx->core.refcount++;",
    "  if (napi_add_finalizer(env, fn, nctx, triad_nctx_finalize_cb, NULL, NULL) != napi_ok) {",
    "    triad_nctx_release(env, nctx);",
    "    return false;",
    "  }",
    "  napi_property_descriptor desc = { utf8name, sym, NULL, NULL, NULL, fn, attrs, NULL };",
    "  return napi_define_properties(env, obj, 1u, &desc) == napi_ok;",
    "}",
    "",
    "static bool triad_napi_attach_fn(napi_env env, napi_value obj, const char *name, napi_callback cb, TriadNapiCtx *nctx) {",
    "  return triad_napi_attach_cb(env, obj, name, NULL, name, cb, napi_default_jsproperty, nctx);",
    "}",
    "",
    "static bool triad_napi_attach_sym_fn(napi_env env, napi_value obj, napi_value sym, const char *debug_name, napi_callback cb, TriadNapiCtx *nctx) {",
    "  return triad_napi_attach_cb(env, obj, NULL, sym, debug_name, cb, napi_default, nctx);",
    "}",
    "",
    "static napi_value triad_napi_create_instance(napi_env env, napi_callback_info info) {",
    "  size_t argc = 1u; napi_value argv[1];",
    "  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)calloc(1u, sizeof(TriadNapiCtx));",
    '  if (!nctx) { napi_throw_error(env, "T006", "out of memory allocating TriadCtx"); return NULL; }',
    "  triad_ctx_init(&nctx->core);",
    "  triad_ctx_init_stack_limit(&nctx->core);",
    "  nctx->env = env;",
    "  napi_add_env_cleanup_hook(env, triad_env_cleanup_hook, nctx);",
    "",
    "  uint64_t ext_bus_ptr = 0ULL;",
    "  bool has_ext_bus = false;",
    "  if (argc >= 1u && triad_napi_is_plain_object(env, argv[0])) {",
    "    napi_value trap_val = NULL;",
    '    if (napi_get_named_property(env, argv[0], "trap", &trap_val) != napi_ok || triad_napi_check_pending(env)) {',
    "      triad_nctx_release(env, nctx);",
    "      return NULL;",
    "    }",
    "    napi_valuetype tvt;",
    "    if (napi_typeof(env, trap_val, &tvt) == napi_ok && tvt == napi_function) {",
    "      napi_create_reference(env, trap_val, 1u, &nctx->trap_fn_ref);",
    "    }",
    "#if defined(TRIAD_MUTATE) && TRIAD_MUTATE",
    "    napi_value mut_to_val = NULL;",
    '    if (napi_get_named_property(env, argv[0], "onMutTimeout", &mut_to_val) != napi_ok || triad_napi_check_pending(env)) {',
    "      triad_nctx_release(env, nctx);",
    "      return NULL;",
    "    }",
    "    {",
    "      napi_valuetype mtvt;",
    "      if (napi_typeof(env, mut_to_val, &mtvt) == napi_ok && mtvt == napi_function) {",
    "        napi_create_reference(env, mut_to_val, 1u, &nctx->mut_timeout_fn_ref);",
    "      }",
    "    }",
    "    napi_value own_req_val = NULL;",
    '    if (napi_get_named_property(env, argv[0], "onOwnRequires", &own_req_val) != napi_ok || triad_napi_check_pending(env)) {',
    "      triad_nctx_release(env, nctx);",
    "      return NULL;",
    "    }",
    "    {",
    "      napi_valuetype orvt;",
    "      if (napi_typeof(env, own_req_val, &orvt) == napi_ok && orvt == napi_function) {",
    "        napi_create_reference(env, own_req_val, 1u, &nctx->own_req_fn_ref);",
    "      }",
    "    }",
    "#endif",
    "    napi_value bus_val = NULL;",
    '    if (napi_get_named_property(env, argv[0], "trapBusPtr", &bus_val) != napi_ok || triad_napi_check_pending(env)) {',
    "      triad_nctx_release(env, nctx);",
    "      return NULL;",
    "    }",
    "    {",
    "      napi_valuetype bvt;",
    "      if (napi_typeof(env, bus_val, &bvt) == napi_ok && bvt != napi_undefined) {",
    "        has_ext_bus = true;",
    "        bool lossless = false;",
    "        if (bvt != napi_bigint || napi_get_value_bigint_uint64(env, bus_val, &ext_bus_ptr, &lossless) != napi_ok || !lossless || ext_bus_ptr == 0ULL) {",
    '          triad_set_trap(&nctx->core, 3, 0, 0, "invalid trapBusPtr", NULL);',
    "          napi_value thrown = triad_napi_throw_trap(env, nctx);",
    "          triad_nctx_release(env, nctx);",
    "          return thrown;",
    "        }",
    "      }",
    "    }",
    "    napi_value cid_val = NULL;",
    '    if (napi_get_named_property(env, argv[0], "containerIdBase", &cid_val) != napi_ok || triad_napi_check_pending(env)) {',
    "      triad_nctx_release(env, nctx);",
    "      return NULL;",
    "    }",
    "    {",
    "      napi_valuetype cvt;",
    "      uint32_t cid_base = 0u;",
    "      if (napi_typeof(env, cid_val, &cvt) == napi_ok && cvt == napi_number && napi_get_value_uint32(env, cid_val, &cid_base) == napi_ok) {",
    "        nctx->core.next_container_id = cid_base & 0xFFF00000u;",
    "      }",
    "    }",
    "  }",
    "  if (has_ext_bus) {",
    "    nctx->trap_bus = triad_trap_bus_try_retain_raw(ext_bus_ptr);",
    "    if (!nctx->trap_bus) {",
    '      triad_set_trap(&nctx->core, 3, 0, 0, "invalid or expired trapBusPtr", NULL);',
    "      napi_value thrown = triad_napi_throw_trap(env, nctx);",
    "      triad_nctx_release(env, nctx);",
    "      return thrown;",
    "    }",
    "  } else {",
    "    nctx->trap_bus = triad_trap_bus_create();",
    "    if (!nctx->trap_bus) {",
    "      triad_nctx_release(env, nctx);",
    '      napi_throw_error(env, "T006", "out of memory allocating TriadTrapBus");',
    "      return NULL;",
    "    }",
    "  }",
    "",
    "  /* Lookup global symbols via N-API v9 and well-known Symbol.dispose */",
    "  napi_value global_obj, sym_ctor, handle_sym, dispose_sym, live_allocs_sym, live_handles_sym, overlap_sym, alloc_stats_sym, leak_sites_sym, set_budget_sym, check_trap_bus_sym, trap_bus_ptr_sym, retain_trap_bus_sym, release_trap_bus_sym, consume_os_sym, owns_handle_sym, pack_handle_sym, unpack_handle_sym, reclaim_ring_sym, rt_kernel_sym, materialize_native_sym, dispose_if_owned_sym;",
    '  if (node_api_symbol_for(env, "triad.nativeHandle", 18u, &handle_sym) != napi_ok ||',
    '      node_api_symbol_for(env, "triad.liveAllocs", 16u, &live_allocs_sym) != napi_ok ||',
    '      node_api_symbol_for(env, "triad.liveManagedHandles", 24u, &live_handles_sym) != napi_ok ||',
    '      node_api_symbol_for(env, "triad.checkSliceOverlap", 23u, &overlap_sym) != napi_ok ||',
    '      node_api_symbol_for(env, "triad.allocStats", 16u, &alloc_stats_sym) != napi_ok ||',
    '      node_api_symbol_for(env, "triad.allocLeakSites", 20u, &leak_sites_sym) != napi_ok ||',
    '      node_api_symbol_for(env, "triad.setAllocBudget", 20u, &set_budget_sym) != napi_ok ||',
    '      node_api_symbol_for(env, "triad.checkTrapBus", 18u, &check_trap_bus_sym) != napi_ok ||',
    '      node_api_symbol_for(env, "triad.trapBusPtr", 16u, &trap_bus_ptr_sym) != napi_ok ||',
    '      node_api_symbol_for(env, "triad.retainTrapBus", 19u, &retain_trap_bus_sym) != napi_ok ||',
    '      node_api_symbol_for(env, "triad.releaseTrapBus", 20u, &release_trap_bus_sym) != napi_ok ||',
    '      node_api_symbol_for(env, "triad.consumeOwnedStruct", 24u, &consume_os_sym) != napi_ok ||',
    '      node_api_symbol_for(env, "triad.ownsHandle", 16u, &owns_handle_sym) != napi_ok ||',
    '      node_api_symbol_for(env, "triad.packHandle", 16u, &pack_handle_sym) != napi_ok ||',
    '      node_api_symbol_for(env, "triad.unpackHandle", 18u, &unpack_handle_sym) != napi_ok ||',
    '      node_api_symbol_for(env, "triad.reclaimRingToken", 22u, &reclaim_ring_sym) != napi_ok ||',
    '      node_api_symbol_for(env, "triad.rtKernel", 14u, &rt_kernel_sym) != napi_ok ||',
    '      node_api_symbol_for(env, "triad.materializeNative", 23u, &materialize_native_sym) != napi_ok ||',
    '      node_api_symbol_for(env, "triad.disposeIfOwned", 20u, &dispose_if_owned_sym) != napi_ok ||',
    "      napi_get_global(env, &global_obj) != napi_ok ||",
    '      napi_get_named_property(env, global_obj, "Symbol", &sym_ctor) != napi_ok ||',
    '      napi_get_named_property(env, sym_ctor, "dispose", &dispose_sym) != napi_ok) {',
    "    triad_nctx_release(env, nctx);",
    "    return NULL;",
    "  }",
    "",
    "  if (!triad_napi_init_handle_classes(env, nctx, handle_sym, dispose_sym)) {",
    "    triad_nctx_release(env, nctx);",
    "    return NULL;",
    "  }",
    "",
    "  napi_value inst = NULL;",
    "  if (napi_create_object(env, &inst) != napi_ok ||",
    "      napi_add_finalizer(env, inst, nctx, triad_nctx_finalize_cb, NULL, NULL) != napi_ok) {",
    "    triad_nctx_release(env, nctx);",
    "    return NULL;",
    "  }",
    "",
    '  if (!triad_napi_attach_sym_fn(env, inst, live_allocs_sym, "triad_live_allocs", triad_napi_live_allocs, nctx)) return NULL;',
    '  if (!triad_napi_attach_sym_fn(env, inst, live_handles_sym, "triad_live_managed_handles", triad_napi_live_managed_handles, nctx)) return NULL;',
    '  if (!triad_napi_attach_sym_fn(env, inst, overlap_sym, "triad_check_slice_overlap", triad_napi_check_slice_overlap, nctx)) return NULL;',
    '  if (!triad_napi_attach_sym_fn(env, inst, alloc_stats_sym, "triad_alloc_stats", triad_napi_alloc_stats, nctx)) return NULL;',
    '  if (!triad_napi_attach_sym_fn(env, inst, leak_sites_sym, "triad_alloc_leak_sites", triad_napi_alloc_leak_sites, nctx)) return NULL;',
    '  if (!triad_napi_attach_sym_fn(env, inst, set_budget_sym, "triad_set_alloc_budget", triad_napi_set_alloc_budget, nctx)) return NULL;',
    '  if (!triad_napi_attach_sym_fn(env, inst, check_trap_bus_sym, "triad_check_trap_bus", triad_napi_check_trap_bus, nctx)) return NULL;',
    "  {",
    "    napi_value bus_bi = NULL;",
    "    if (napi_create_bigint_uint64(env, (uint64_t)(uintptr_t)nctx->trap_bus, &bus_bi) != napi_ok) return NULL;",
    "    napi_property_descriptor bdesc = { NULL, trap_bus_ptr_sym, NULL, NULL, NULL, bus_bi, napi_default, NULL };",
    "    if (napi_define_properties(env, inst, 1u, &bdesc) != napi_ok) return NULL;",
    "  }",
    '  if (!triad_napi_attach_sym_fn(env, inst, retain_trap_bus_sym, "triad_retain_trap_bus", triad_napi_retain_trap_bus, nctx)) return NULL;',
    '  if (!triad_napi_attach_sym_fn(env, inst, release_trap_bus_sym, "triad_release_trap_bus", triad_napi_release_trap_bus, nctx)) return NULL;',
    '  if (!triad_napi_attach_sym_fn(env, inst, consume_os_sym, "triad_consume_owned_struct", triad_napi_consume_owned_struct, nctx)) return NULL;',
    '  if (!triad_napi_attach_sym_fn(env, inst, owns_handle_sym, "triad_owns_handle", triad_napi_owns_handle, nctx)) return NULL;',
    '  if (!triad_napi_attach_sym_fn(env, inst, pack_handle_sym, "triad_pack_handle", triad_napi_pack_handle, nctx)) return NULL;',
    '  if (!triad_napi_attach_sym_fn(env, inst, unpack_handle_sym, "triad_unpack_handle", triad_napi_unpack_handle, nctx)) return NULL;',
    '  if (!triad_napi_attach_sym_fn(env, inst, reclaim_ring_sym, "triad_reclaim_ring_token", triad_napi_reclaim_ring_token, nctx)) return NULL;',
    '  if (!triad_napi_attach_sym_fn(env, inst, rt_kernel_sym, "triad_rt_kernel", triad_napi_rt_kernel, nctx)) return NULL;',
    '  if (!triad_napi_attach_sym_fn(env, inst, materialize_native_sym, "triad_materialize_native", triad_napi_materialize_native, nctx)) return NULL;',
    '  if (!triad_napi_attach_sym_fn(env, inst, dispose_if_owned_sym, "triad_dispose_if_owned", triad_napi_dispose_if_owned, nctx)) return NULL;',
    "#if defined(TRIAD_MUTATE) && TRIAD_MUTATE",
    "  {",
    "    napi_value mut_control_sym = NULL, mut_ctrl = NULL;",
    '    if (node_api_symbol_for(env, "triad.mutControl", 16u, &mut_control_sym) != napi_ok ||',
    "        napi_create_object(env, &mut_ctrl) != napi_ok) return NULL;",
    '    if (!triad_napi_attach_fn(env, mut_ctrl, "arm", triad_napi_mut_arm, nctx)) return NULL;',
    '    if (!triad_napi_attach_fn(env, mut_ctrl, "readReached", triad_napi_mut_read_reached, nctx)) return NULL;',
    "    napi_property_descriptor mdesc = { NULL, mut_control_sym, NULL, NULL, NULL, mut_ctrl, napi_default, NULL };",
    "    if (napi_define_properties(env, inst, 1u, &mdesc) != napi_ok) return NULL;",
    "  }",
    "#endif",
  ];

  const userFnNames = new Set(mod.fns.map((fn) => fn.name));
  if (!userFnNames.has("triad_live_allocs")) {
    out.push('  if (!triad_napi_attach_fn(env, inst, "triad_live_allocs", triad_napi_live_allocs, nctx)) return NULL;');
  }
  if (!userFnNames.has("triad_live_managed_handles")) {
    out.push('  if (!triad_napi_attach_fn(env, inst, "triad_live_managed_handles", triad_napi_live_managed_handles, nctx)) return NULL;');
  }
  if (!userFnNames.has("triad_check_slice_overlap")) {
    out.push('  if (!triad_napi_attach_fn(env, inst, "triad_check_slice_overlap", triad_napi_check_slice_overlap, nctx)) return NULL;');
  }

  for (const fn of mod.fns) {
    const wName = `triad_napi_fn_${escapeCIdent(fn.name)}`;
    out.push(`  if (!triad_napi_attach_fn(env, inst, ${cStringLiteral(fn.name)}, ${wName}, nctx)) return NULL;`);
  }

  out.push(
    "  return inst;",
    "}",
    "",
    "static napi_value triad_napi_init(napi_env env, napi_value exports) {",
    "  napi_property_descriptor desc[] = {",
    '    { "createInstance", NULL, triad_napi_create_instance, NULL, NULL, NULL, napi_default, NULL },',
    "  };",
    "  napi_define_properties(env, exports, 1u, desc);",
    "  return exports;",
    "}",
    "NAPI_MODULE(NODE_GYP_MODULE_NAME, triad_napi_init)",
    "",
  );
  return out.join("\n");
}

/**
 * Emits a complete Node-API C11 addon source embedding the pure C11 core plus the thin
 * Node-API wrapper (`createInstance({ trap })`, type-tagged opaque handles, and instrumentation).
 */
export function emitNodeAddonC(mod: IrModule, opts?: EmitNodeAddonOptions): string {
  // First collect all core + Node-API boundary types so `CTypeRegistry` emits every required C struct
  // (including `Vec<E>` even when only `Slice<E>` appears in the IR module!).
  const coreReg = new CTypeRegistry();
  registerModuleTypes(mod, coreReg);
  const napiReg = new NapiRegistry(coreReg);

  for (const fn of mod.fns) {
    if (!isManagedCallableFn(fn)) continue;
    for (const p of fn.params) {
      if (p.ty.k === "ref" || p.ty.k === "mut") {
        napiReg.registerHandleClass(p.ty.inner);
        if (p.ty.inner.k === "slice") {
          napiReg.registerHandleClass(vecT(p.ty.inner.elem));
        }
      } else {
        napiReg.registerUnmarshal(p.ty);
      }
    }
    if (fn.ret.k !== "void" && fn.ret.k !== "never") {
      napiReg.registerMarshal(fn.ret);
    }
  }
  for (const rk of mod.rtAudioKernels ?? []) {
    coreReg.register(sliceT(F32_T));
    coreReg.register(rk.stateTy);
    napiReg.registerUnmarshal(rk.stateTy);
  }
  for (const extraTy of opts?.extraNativeTypes ?? []) {
    const inner = extraTy.k === "ref" || extraTy.k === "mut" ? extraTy.inner : extraTy;
    if (inner.k === "slice") {
      napiReg.registerHandleClass(inner);
      napiReg.registerHandleClass(vecT(inner.elem));
    } else if (inner.k === "vec" || (inner.k === "record" && inner.ownedStruct)) {
      napiReg.registerHandleClass(inner);
    } else {
      napiReg.registerUnmarshal(inner);
    }
  }
  // Ensure every field of every OwnedStruct handle class has a marshaler (for consuming destructuring)
  // and every materializable OwnedStruct field has an unmarshaler (for native materialization).
  for (let i = 0; i < napiReg.handleClasses.length; i++) {
    const hc = napiReg.handleClasses[i]!;
    if (hc.kind === "ownedStruct" && hc.ty.k === "record") {
      const mat = isMaterializableHandleType(hc.ty);
      for (const f of hc.ty.fields) {
        napiReg.registerMarshal(f.type);
        if (mat) {
          napiReg.registerUnmarshal(f.type);
        }
      }
    }
  }

  const coreBundle = emitCCoreBundle(mod, {
    registry: coreReg,
    ...(opts?.mutate ? { mutate: opts.mutate } : {}),
  }).code;

  // Derive a deterministic per-addon 128-bit Node-API type tag from the emitted core + handle classes.
  const h = createHash("sha256")
    .update(coreBundle)
    .update(napiReg.handleClasses.map((c) => `${c.classId}:${c.key}:${c.layoutId}`).join("|"))
    .digest();
  const tagLo = `0x${h.subarray(0, 8).toString("hex")}`;
  const tagHi = `0x${h.subarray(8, 16).toString("hex")}`;

  const sections: string[] = [
    "#if defined(__linux__) && !defined(_GNU_SOURCE)",
    "#define _GNU_SOURCE",
    "#endif",
    "#ifndef NAPI_VERSION",
    "#define NAPI_VERSION 9",
    "#endif",
    "#ifndef TRIAD_TRACK_ALLOCS",
    `#define TRIAD_TRACK_ALLOCS ${opts?.trackAllocs === false ? "0" : "1"}`,
    "#endif",
    "#include <node_api.h>",
    "#include <stdatomic.h>",
    "#include <stdio.h>",
    "#if defined(__linux__)",
    "#include <sched.h>",
    "#endif",
    "",
    "struct TriadCtx;",
    "#if defined(__GNUC__) || defined(__clang__)",
    "__attribute__((unused))",
    "#endif",
    "static void triad_publish_external_trap_ctx(const struct TriadCtx *ctx);",
    "#if defined(__GNUC__) || defined(__clang__)",
    "__attribute__((unused))",
    "#endif",
    "static void triad_poll_external_trap_ctx(struct TriadCtx *ctx);",
    "#if defined(__GNUC__) || defined(__clang__)",
    "__attribute__((unused))",
    "#endif",
    "static void triad_sync_ext_trap_seq_ctx(struct TriadCtx *ctx);",
    "#define TRIAD_PUBLISH_EXTERNAL_TRAP(ctx_ptr) triad_publish_external_trap_ctx((ctx_ptr))",
    "#define TRIAD_POLL_EXTERNAL_TRAP(ctx_ptr) triad_poll_external_trap_ctx((ctx_ptr))",
    "#define TRIAD_SYNC_EXT_TRAP_SEQ(ctx_ptr) triad_sync_ext_trap_seq_ctx((ctx_ptr))",
    "",
    coreBundle,
    emitNapiRuntimePreamble(napiReg, tagLo, tagHi),
    emitMarshalHelpers(napiReg),
    emitUnmarshalHelpers(napiReg),
    emitHandleClassMethods(napiReg),
    emitHandleClassRegistrationFn(napiReg),
    emitTransferAndDestructHelpers(napiReg),
    emitMaterializeAndDisposeHelpers(napiReg),
    emitSliceRangeHelper(napiReg),
    "/* ---- Exported Function Wrappers ---- */",
    ...mod.fns.map((fn) => emitExportedFnWrapper(fn, napiReg)),
    emitRtAudioKernels(mod, napiReg),
    emitInstanceFactoryAndInit(mod),
  ];

  return sections.join("\n");
}
