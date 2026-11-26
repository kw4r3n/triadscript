// Stage 2B-1: Thin Node-API wrapper emitter on top of pure C11 core (`emit-c-core.ts`).
// Provides per-run refcounted `TriadCtx` via `createInstance({ trap })`, 128-bit type-tagged opaque
// handles (`Vec`/`Slice`/`Pool`/`Arena`/`OwnedStruct`), parent-bound views, idempotent
// `.dispose()`/`[Symbol.dispose]()`, `T008` after move/dispose, `T003` boundary marshaling,
// `NATIVE_HANDLE_SYMBOL`, GC Finalizers, and `live_allocs`/`live_managed_handles` instrumentation.
import { createHash } from "node:crypto";
import type { IrFn, IrModule } from "./ir.ts";
import {
  canonicalStrictTypeKey,
  handleT,
  isOwnedStrictType,
  isOwnedStructReadonlyCompat,
  optionT,
  sliceT,
  unwrapBorrow,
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
import { emitCCoreBundle, registerModuleTypes } from "./emit-c-core.ts";

interface HandleClassSpec {
  readonly classId: number;
  readonly key: string;
  readonly kind: "vec" | "slice" | "pool" | "arena" | "ownedStruct";
  readonly kindEnum: string;
  readonly ty: StrictType;
  readonly layoutId: number;
  readonly cTypeName: string;
  readonly label: string;
}

interface MarshalSpec {
  readonly id: number;
  readonly key: string;
  readonly ty: StrictType;
}

class NapiRegistry {
  readonly core: CTypeRegistry;
  private readonly handleByKey = new Map<string, HandleClassSpec>();
  readonly handleClasses: HandleClassSpec[] = [];
  private readonly marshalByKey = new Map<string, MarshalSpec>();
  readonly marshals: MarshalSpec[] = [];
  private readonly unmarshalByKey = new Map<string, MarshalSpec>();
  readonly unmarshals: MarshalSpec[] = [];

  constructor(core: CTypeRegistry) {
    this.core = core;
  }

  private handleKey(t: StrictType): string {
    return canonicalStrictTypeKey(t);
  }

  registerHandleClass(t: StrictType): HandleClassSpec {
    const u = unwrapBorrow(t);
    const key = this.handleKey(u);
    const existing = this.handleByKey.get(key);
    if (existing) return existing;

    // Ensure core C types exist for handles (e.g. Slice<E> needs Vec<E> typedef for parent pointer!).
    this.core.register(u);
    if (u.k === "slice") {
      this.core.register(vecT(u.elem));
    }

    const lay = this.core.layoutOf(u);
    if (!lay) throw new Error(`emit-c-napi: missing core layout for handle '${key}'`);

    const classId = this.handleClasses.length;
    let kind: HandleClassSpec["kind"];
    let kindEnum: string;
    let label: string;
    if (u.k === "vec") {
      kind = "vec";
      kindEnum = "TRIAD_HK_VEC";
      label = "TriadVec";
    } else if (u.k === "slice") {
      kind = "slice";
      kindEnum = "TRIAD_HK_SLICE";
      label = "TriadSlice";
    } else if (u.k === "pool") {
      kind = "pool";
      kindEnum = "TRIAD_HK_POOL";
      label = "TriadPool";
    } else if (u.k === "arena") {
      kind = "arena";
      kindEnum = "TRIAD_HK_ARENA";
      label = "TriadArena";
    } else if (u.k === "record" && u.ownedStruct) {
      kind = "ownedStruct";
      kindEnum = "TRIAD_HK_OWNED_STRUCT";
      label = "TriadOwnedStruct";
    } else {
      throw new Error(`emit-c-napi: unsupported handle type '${u.k}'`);
    }

    const spec: HandleClassSpec = {
      classId,
      key,
      kind,
      kindEnum,
      ty: u,
      layoutId: lay.id,
      cTypeName: lay.cName,
      label,
    };
    this.handleByKey.set(key, spec);
    this.handleClasses.push(spec);

    // Register dependencies for handle methods & fields.
    if (u.k === "vec") {
      this.registerHandleClass(sliceT(u.elem));
      this.registerMarshal(u.elem);
      this.registerUnmarshal(u.elem);
      this.registerMarshal(optionT(u.elem, "undefined"));
    } else if (u.k === "slice") {
      this.registerMarshal(u.elem);
      this.registerUnmarshal(u.elem);
    } else if (u.k === "pool") {
      this.registerMarshal(u.elem);
      this.registerUnmarshal(u.elem);
      this.registerMarshal(handleT(u.elem));
      this.registerUnmarshal(handleT(u.elem));
      this.registerMarshal(optionT(handleT(u.elem), "undefined"));
    } else if (u.k === "record" && u.ownedStruct) {
      for (const f of u.fields) {
        if (isOwnedStrictType(f.type)) {
          this.registerHandleClass(f.type);
        } else {
          this.registerMarshal(f.type);
          if (!f.readonly) this.registerUnmarshal(f.type);
        }
      }
    }

    return spec;
  }

  registerMarshal(t: StrictType): MarshalSpec {
    const key = canonicalStrictTypeKey(t);
    const existing = this.marshalByKey.get(key);
    if (existing) return existing;
    this.core.register(t);

    // Register transitive dependencies first (post-order).
    switch (t.k) {
      case "vec":
      case "slice":
      case "pool":
      case "arena":
        this.registerHandleClass(t);
        break;
      case "record":
        if (t.ownedStruct) {
          this.registerHandleClass(t);
        } else {
          for (const f of t.fields) this.registerMarshal(f.type);
        }
        break;
      case "option":
        this.registerMarshal(t.inner);
        break;
      case "result":
        if (t.ok.k !== "never") this.registerMarshal(t.ok);
        if (t.err.k !== "never") this.registerMarshal(t.err);
        break;
      case "taggedUnion":
        for (const v of t.variants) {
          for (const f of v.fields) this.registerMarshal(f.type);
        }
        break;
      default:
        break;
    }

    const spec: MarshalSpec = { id: this.marshals.length, key, ty: t };
    this.marshalByKey.set(key, spec);
    this.marshals.push(spec);
    return spec;
  }

  registerUnmarshal(t: StrictType): MarshalSpec {
    const key = canonicalStrictTypeKey(t);
    const existing = this.unmarshalByKey.get(key);
    if (existing) return existing;
    this.core.register(t);

    switch (t.k) {
      case "vec":
      case "slice":
      case "pool":
      case "arena":
        this.registerHandleClass(t);
        break;
      case "record":
        if (t.ownedStruct) {
          this.registerHandleClass(t);
        } else {
          for (const f of t.fields) this.registerUnmarshal(f.type);
        }
        break;
      case "option":
        this.registerUnmarshal(t.inner);
        break;
      case "result":
        if (t.ok.k !== "never") this.registerUnmarshal(t.ok);
        if (t.err.k !== "never") this.registerUnmarshal(t.err);
        break;
      case "taggedUnion":
        for (const v of t.variants) {
          for (const f of v.fields) this.registerUnmarshal(f.type);
        }
        break;
      default:
        break;
    }

    const spec: MarshalSpec = { id: this.unmarshals.length, key, ty: t };
    this.unmarshalByKey.set(key, spec);
    this.unmarshals.push(spec);
    return spec;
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

function isHandleClassCompat(src: HandleClassSpec, dst: HandleClassSpec, forMut = false): boolean {
  if (src.classId === dst.classId) return true;
  if (src.kind !== dst.kind || src.layoutId !== dst.layoutId) return false;
  if (src.kind === "ownedStruct" && src.ty.k === "record" && dst.ty.k === "record") {
    return isOwnedStructReadonlyCompat(src.ty, dst.ty, forMut);
  }
  return false;
}

function hasMutableOwnedField(t: StrictType): boolean {
  if (t.k !== "record" || !t.ownedStruct) return false;
  return t.fields.some(
    (f) => (!f.readonly && isOwnedStrictType(f.type)) || hasMutableOwnedField(f.type),
  );
}

function containsVecStrictType(t: StrictType): boolean {
  if (t.k === "vec") return true;
  if (t.k === "record" && t.ownedStruct) {
    return t.fields.some((f) => containsVecStrictType(f.type));
  }
  return false;
}

function maxMovesInType(t: StrictType): number {
  switch (t.k) {
    case "vec":
    case "pool":
    case "arena":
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
  const ownedLayouts = reg.core.layouts.filter((l) => l.owned);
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
    "static const int TRIAD_CTOR_SENTINEL = 1;",
    "",
    "enum {",
    "  TRIAD_HK_VEC = 1u,",
    "  TRIAD_HK_SLICE = 2u,",
    "  TRIAD_HK_POOL = 3u,",
    "  TRIAD_HK_ARENA = 4u,",
    "  TRIAD_HK_OWNED_STRUCT = 5u",
    "};",
    "",
    `#define TRIAD_NUM_HANDLE_CLASSES ${reg.handleClasses.length}u`,
    "",
    "typedef struct TriadNapiCtx {",
    "  TriadCtx core;",
    "  napi_env env;",
    "  napi_ref trap_fn_ref;",
    `  napi_ref ctor_refs[${numClasses}];`,
    "  bool env_tearing_down;",
    "} TriadNapiCtx;",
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
    ...(reg.handleClasses.length > 0
      ? [
          "      for (uint32_t i = 0u; i < TRIAD_NUM_HANDLE_CLASSES; i++) {",
          "        if (nctx->ctor_refs[i]) napi_delete_reference(env, nctx->ctor_refs[i]);",
          "      }",
        ]
      : []),
    "    }",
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
    "  switch (layout_id) {",
  ];
  for (const lay of ownedLayouts) {
    out.push(`    case ${lay.id}u: triad_drop_${lay.id}(ctx, (${lay.cName} *)ptr); break;`);
  }
  out.push(
    "    default: break;",
    "  }",
    "}",
    "",
    "static TRIAD_UNUSED int64_t triad_napi_count_allocs_by_layout_id(uint32_t layout_id, const void *ptr) {",
    "  (void)ptr;",
    "  switch (layout_id) {",
  );
  for (const lay of ownedLayouts) {
    out.push(`    case ${lay.id}u: return triad_count_allocs_${lay.id}((const ${lay.cName} *)ptr);`);
  }
  out.push(
    "    default: return 0;",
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
    "      if (h->alive) {",
    "        h->alive = false;",
    "        nctx->core.live_managed_handles -= h->owned_allocs;",
    "        h->owned_allocs = 0;",
    "        triad_napi_drop_by_layout_id(&nctx->core, h->layout_id, h->payload_ptr);",
    "      }",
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
    "      !triad_napi_class_compat(h->class_id, class_id)) {",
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
    "  if (h->alive) {",
    "    h->alive = false;",
    "    h->nctx->core.live_managed_handles -= h->owned_allocs;",
    "    h->owned_allocs = 0;",
    "    triad_napi_drop_by_layout_id(&h->nctx->core, h->layout_id, h->payload_ptr);",
    "  }",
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
  );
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
      "  (void)nctx; (void)val;",
    );
    switch (t.k) {
      case "void":
      case "never":
      case "undefined":
      case "alloc":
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
          "      napi_create_uint32(env, val.gen, &gen) != napi_ok ||",
          '      napi_set_named_property(env, obj, "__triadHandle", tv) != napi_ok ||',
          '      napi_set_named_property(env, obj, "poolId", pid) != napi_ok ||',
          '      napi_set_named_property(env, obj, "index", idx) != napi_ok ||',
          '      napi_set_named_property(env, obj, "gen", gen) != napi_ok) return false;',
          "  *out = obj;",
          "  return true;",
        );
        break;
      case "arenaBuf":
        out.push(
          "  napi_value obj, tv, aid, off, len, gen;",
          "  if (napi_create_object(env, &obj) != napi_ok ||",
          "      napi_get_boolean(env, true, &tv) != napi_ok ||",
          "      napi_create_uint32(env, val.arena_id, &aid) != napi_ok ||",
          "      napi_create_uint32(env, val.offset, &off) != napi_ok ||",
          "      napi_create_uint32(env, val.len, &len) != napi_ok ||",
          "      napi_create_uint32(env, val.gen, &gen) != napi_ok ||",
          '      napi_set_named_property(env, obj, "__triadArenaBuf", tv) != napi_ok ||',
          '      napi_set_named_property(env, obj, "arenaId", aid) != napi_ok ||',
          '      napi_set_named_property(env, obj, "offset", off) != napi_ok ||',
          '      napi_set_named_property(env, obj, "length", len) != napi_ok ||',
          '      napi_set_named_property(env, obj, "gen", gen) != napi_ok) return false;',
          "  *out = obj;",
          "  return true;",
        );
        break;
      case "vec":
      case "pool":
      case "arena":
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
              `    if (napi_set_named_property(env, obj, ${cStringLiteral(f.name)}, fv) != napi_ok) {`,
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
        out.push(
          "  napi_value obj;",
          "  if (napi_create_object(env, &obj) != napi_ok) {",
          ...(dropFn ? [`    ${dropFn}(&nctx->core, &val);`] : []),
          "    return false;",
          "  }",
        );
        out.push("  if (val.tag == 1u) {");
        if (t.ok.k !== "never") {
          const okFn = reg.marshalFn(t.ok);
          const okDrop = reg.core.dropFnName(t.ok);
          out.push(
            "    napi_value kv, vv;",
            '    if (napi_create_string_utf8(env, "ok", 2u, &kv) != napi_ok) {',
            ...(okDrop ? [`      ${okDrop}(&nctx->core, &val.u.ok);`] : []),
            "      return false;",
            "    }",
            `    if (!${okFn}(env, nctx, val.u.ok, &vv)) return false;`,
            '    if (napi_set_named_property(env, obj, "kind", kv) != napi_ok ||',
            '        napi_set_named_property(env, obj, "value", vv) != napi_ok) return false;',
          );
        }
        out.push("    *out = obj; return true;", "  } else if (val.tag == 2u) {");
        if (t.err.k !== "never") {
          const errFn = reg.marshalFn(t.err);
          const errDrop = reg.core.dropFnName(t.err);
          out.push(
            "    napi_value kv, ev;",
            '    if (napi_create_string_utf8(env, "err", 3u, &kv) != napi_ok) {',
            ...(errDrop ? [`      ${errDrop}(&nctx->core, &val.u.err);`] : []),
            "      return false;",
            "    }",
            `    if (!${errFn}(env, nctx, val.u.err, &ev)) return false;`,
            '    if (napi_set_named_property(env, obj, "kind", kv) != napi_ok ||',
            '        napi_set_named_property(env, obj, "error", ev) != napi_ok) return false;',
          );
        }
        out.push(
          "    *out = obj; return true;",
          "  }",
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
              `        if (napi_set_named_property(env, obj, ${cStringLiteral(f.name)}, fv) != napi_ok) {`,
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
          "  napi_value v_aid, v_off, v_len, v_gen;",
          '  if (napi_get_named_property(env, js_val, "arenaId", &v_aid) != napi_ok || triad_napi_check_pending(env)) return false;',
          '  if (napi_get_named_property(env, js_val, "offset", &v_off) != napi_ok || triad_napi_check_pending(env)) return false;',
          '  if (napi_get_named_property(env, js_val, "length", &v_len) != napi_ok || triad_napi_check_pending(env)) return false;',
          '  if (napi_get_named_property(env, js_val, "gen", &v_gen) != napi_ok || triad_napi_check_pending(env)) return false;',
          "  if (!triad_napi_get_u32(env, nctx, v_aid, &out->arena_id)) return false;",
          "  if (!triad_napi_get_u32(env, nctx, v_off, &out->offset)) return false;",
          "  if (!triad_napi_get_u32(env, nctx, v_len, &out->len)) return false;",
          "  if (!triad_napi_get_u32(env, nctx, v_gen, &out->gen)) return false;",
          "  return true;",
        );
        break;
      case "vec":
      case "pool":
      case "arena":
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
        out.push("  *out = 0u; return true;");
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

  for (const hc of reg.handleClasses) {
    const cid = hc.classId;
    const t = hc.ty;

    if (t.k === "vec") {
      const V = hc.cTypeName;
      const E = reg.core.cValType(t.elem);
      const vpfx = reg.core.vecHelperPrefix(t);
      const slTy = sliceT(t.elem) as Extract<StrictType, { readonly k: "slice" }>;
      const spfx = reg.core.sliceHelperPrefix(slTy);
      const slClass = reg.handleClassOf(slTy);
      const mElem = reg.marshalFn(t.elem);
      const uElem = reg.unmarshalFn(t.elem);
      const mOpt = reg.marshalFn(optionT(t.elem, "undefined"));

      // length getter
      emitMethodHeader(hc, "get_length", 0);
      emitCheckAlive(hc);
      out.push(
        `  napi_value r; napi_create_uint32(env, ((const ${V} *)h->payload_ptr)->len, &r); return r;`,
        "}",
      );

      // get(i)
      emitMethodHeader(hc, "get", 1);
      emitCheckAlive(hc);
      out.push(
        "  uint32_t idx = 0u;",
        "  if (!triad_napi_get_u32(env, h->nctx, argc > 0u ? argv[0] : undef, &idx)) return triad_napi_throw_trap(env, h->nctx);",
      );
      emitCheckAlive(hc);
      out.push(
        `  const ${V} *v = (const ${V} *)h->payload_ptr;`,
        `  ${E} val = ${spfx}_get(&h->nctx->core, ${vpfx}_as_slice(v), idx, true, 0, 0, NULL);`,
        "  if (h->nctx->core.trap_code) return triad_napi_throw_trap(env, h->nctx);",
        "  napi_value out = NULL;",
        `  if (!${mElem}(env, h->nctx, val, &out)) return triad_napi_throw_trap(env, h->nctx);`,
        "  return out;",
        "}",
      );

      // set(i, val)
      emitMethodHeader(hc, "set", 2);
      emitCheckAlive(hc);
      out.push(
        "  uint32_t idx = 0u;",
        `  ${E} val = ${reg.core.cZeroInit(t.elem)};`,
        "  if (!triad_napi_get_u32(env, h->nctx, argc > 0u ? argv[0] : undef, &idx)) return triad_napi_throw_trap(env, h->nctx);",
        `  if (!${uElem}(env, h->nctx, argc > 1u ? argv[1] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
      );
      emitCheckAlive(hc);
      out.push(
        `  ${V} *v = (${V} *)h->payload_ptr;`,
        `  ${spfx}_set(&h->nctx->core, ${vpfx}_as_slice(v), idx, val, true, 0, 0, NULL);`,
        "  if (h->nctx->core.trap_code) return triad_napi_throw_trap(env, h->nctx);",
        "  return undef;",
        "}",
      );

      // fill(val)
      emitMethodHeader(hc, "fill", 1);
      emitCheckAlive(hc);
      out.push(
        `  ${E} val = ${reg.core.cZeroInit(t.elem)};`,
        `  if (!${uElem}(env, h->nctx, argc > 0u ? argv[0] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
      );
      emitCheckAlive(hc);
      out.push(
        `  ${V} *v = (${V} *)h->payload_ptr;`,
        `  ${spfx}_fill(${vpfx}_as_slice(v), val);`,
        "  return undef;",
        "}",
      );

      // borrowSlice(start, end)
      emitMethodHeader(hc, "borrow_slice", 2);
      emitCheckAlive(hc);
      out.push(
        "  uint32_t start = 0u, end = 0u;",
        "  if (!triad_napi_get_u32(env, h->nctx, argc > 0u ? argv[0] : undef, &start)) return triad_napi_throw_trap(env, h->nctx);",
        "  if (!triad_napi_get_u32(env, h->nctx, argc > 1u ? argv[1] : undef, &end)) return triad_napi_throw_trap(env, h->nctx);",
      );
      emitCheckAlive(hc);
      out.push(
        `  const ${V} *v = (const ${V} *)h->payload_ptr;`,
        "  if (start > end || end > v->len) {",
        '    triad_set_trap(&h->nctx->core, 2, 0, 0, "slice range out of bounds", NULL);',
        "    return triad_napi_throw_trap(env, h->nctx);",
        "  }",
        `  TriadHandle *sh = triad_napi_alloc_view_handle(h, TRIAD_HK_SLICE, ${slClass.classId}u, ${slClass.layoutId}u, (uint32_t)sizeof(${E}), h->payload_ptr, start, end - start, "TriadSlice");`,
        '  if (!sh) { triad_set_trap(&h->nctx->core, 6, 0, 0, "out of memory", NULL); return triad_napi_throw_trap(env, h->nctx); }',
        `  return triad_napi_wrap_handle(env, h->nctx, ${slClass.classId}u, sh);`,
        "}",
      );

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

      // clear() (bumps slice_epoch so invalidated slices cannot silently revive after subsequent push)
      emitMethodHeader(hc, "clear", 0);
      emitCheckAlive(hc);
      out.push(
        `  ${vpfx}_clear((${V} *)h->payload_ptr);`,
        "  triad_napi_bump_epoch(&h->root->slice_epoch);",
        "  napi_value undef; napi_get_undefined(env, &undef); return undef;",
        "}",
        "",
      );
    } else if (t.k === "slice") {
      const S = hc.cTypeName;
      const vecTy = vecT(t.elem) as Extract<StrictType, { readonly k: "vec" }>;
      const V = reg.core.cValType(vecTy);
      const E = reg.core.cValType(t.elem);
      const spfx = reg.core.sliceHelperPrefix(t);
      const mElem = reg.marshalFn(t.elem);
      const uElem = reg.unmarshalFn(t.elem);

      // Helper to dynamically resolve live Slice from parent Vec (safe across realloc/clear/pop/dispose!)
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

      // length getter
      emitMethodHeader(hc, "get_length", 0);
      out.push(`  ${S} sl;`);
      emitResolveSlice(cid);
      out.push("  napi_value r; napi_create_uint32(env, sl.len, &r); return r;", "}");

      // get(i)
      emitMethodHeader(hc, "get", 1);
      out.push(`  ${S} sl;`);
      emitResolveSlice(cid);
      out.push(
        "  uint32_t idx = 0u;",
        "  if (!triad_napi_get_u32(env, h->nctx, argc > 0u ? argv[0] : undef, &idx)) return triad_napi_throw_trap(env, h->nctx);",
      );
      emitResolveSlice(cid);
      out.push(
        `  ${E} val = ${spfx}_get(&h->nctx->core, sl, idx, true, 0, 0, NULL);`,
        "  if (h->nctx->core.trap_code) return triad_napi_throw_trap(env, h->nctx);",
        "  napi_value out = NULL;",
        `  if (!${mElem}(env, h->nctx, val, &out)) return triad_napi_throw_trap(env, h->nctx);`,
        "  return out;",
        "}",
      );

      // set(i, val)
      emitMethodHeader(hc, "set", 2);
      out.push(`  ${S} sl;`);
      emitResolveSlice(cid);
      out.push(
        "  uint32_t idx = 0u;",
        `  ${E} val = ${reg.core.cZeroInit(t.elem)};`,
        "  if (!triad_napi_get_u32(env, h->nctx, argc > 0u ? argv[0] : undef, &idx)) return triad_napi_throw_trap(env, h->nctx);",
        `  if (!${uElem}(env, h->nctx, argc > 1u ? argv[1] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
      );
      emitResolveSlice(cid);
      out.push(
        `  ${spfx}_set(&h->nctx->core, sl, idx, val, true, 0, 0, NULL);`,
        "  if (h->nctx->core.trap_code) return triad_napi_throw_trap(env, h->nctx);",
        "  return undef;",
        "}",
      );

      // fill(val)
      emitMethodHeader(hc, "fill", 1);
      out.push(`  ${S} sl;`);
      emitResolveSlice(cid);
      out.push(
        `  ${E} val = ${reg.core.cZeroInit(t.elem)};`,
        `  if (!${uElem}(env, h->nctx, argc > 0u ? argv[0] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
      );
      emitResolveSlice(cid);
      out.push(`  ${spfx}_fill(sl, val);`, "  return undef;", "}");

      // borrowSlice(start, end)
      emitMethodHeader(hc, "borrow_slice", 2);
      out.push(`  ${S} sl;`);
      emitResolveSlice(cid);
      out.push(
        "  uint32_t start = 0u, end = 0u;",
        "  if (!triad_napi_get_u32(env, h->nctx, argc > 0u ? argv[0] : undef, &start)) return triad_napi_throw_trap(env, h->nctx);",
        "  if (!triad_napi_get_u32(env, h->nctx, argc > 1u ? argv[1] : undef, &end)) return triad_napi_throw_trap(env, h->nctx);",
      );
      emitResolveSlice(cid);
      out.push(
        "  if (start > end || end > sl.len) {",
        '    triad_set_trap(&h->nctx->core, 2, 0, 0, "slice range out of bounds", NULL);',
        "    return triad_napi_throw_trap(env, h->nctx);",
        "  }",
        `  TriadHandle *sh = triad_napi_alloc_view_handle(h, TRIAD_HK_SLICE, ${cid}u, ${hc.layoutId}u, (uint32_t)sizeof(${E}), h->payload_ptr, h->slice_offset + start, end - start, "TriadSlice");`,
        '  if (!sh) { triad_set_trap(&h->nctx->core, 6, 0, 0, "out of memory", NULL); return triad_napi_throw_trap(env, h->nctx); }',
        `  return triad_napi_wrap_handle(env, h->nctx, ${cid}u, sh);`,
        "}",
        "",
      );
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
        "",
      );
    } else if (t.k === "arena") {
      // Decision 1: Arena exposes only remaining, reset, dispose, [Symbol.dispose] in managed!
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
        `    { "get", NULL, triad_hc_${cid}_get, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "set", NULL, triad_hc_${cid}_set, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "fill", NULL, triad_hc_${cid}_fill, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "borrowSlice", NULL, triad_hc_${cid}_borrow_slice, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "push", NULL, triad_hc_${cid}_push, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "pop", NULL, triad_hc_${cid}_pop, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "clear", NULL, triad_hc_${cid}_clear, NULL, NULL, NULL, napi_default_method, NULL },`,
      );
    } else if (t.k === "slice") {
      props.push(
        `    { "length", NULL, NULL, triad_hc_${cid}_get_length, NULL, NULL, napi_default, NULL },`,
        `    { "get", NULL, triad_hc_${cid}_get, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "set", NULL, triad_hc_${cid}_set, NULL, NULL, NULL, napi_default_method, NULL },`,
        `    { "fill", NULL, triad_hc_${cid}_fill, NULL, NULL, NULL, napi_default_method, NULL },`,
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
      );
    } else if (t.k === "arena") {
      props.push(
        `    { "remaining", NULL, NULL, triad_hc_${cid}_get_remaining, NULL, NULL, napi_default, NULL },`,
        `    { "reset", NULL, triad_hc_${cid}_reset, NULL, NULL, NULL, napi_default_method, NULL },`,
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
  const pCount = fn.params.length;
  const out: string[] = [
    `static napi_value ${wName}(napi_env env, napi_callback_info info) {`,
    "  void *raw_nctx = NULL;",
    `  size_t argc = ${pCount}u;`,
    ...(pCount > 0
      ? [`  napi_value argv[${pCount}];`, "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw_nctx);"]
      : ["  napi_get_cb_info(env, info, &argc, NULL, NULL, &raw_nctx);"]),
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw_nctx;",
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
  if (fn.ret.k === "void" || fn.ret.k === "never") {
    out.push(
      `  ${cTarget}(${callArgs.join(", ")});`,
      ...postCallInvalidations,
      "  if (nctx->core.trap_code) return triad_napi_throw_trap(env, nctx);",
      "  return undef;",
    );
  } else {
    const rT = reg.core.cValType(fn.ret);
    const mFn = reg.marshalFn(fn.ret);
    out.push(
      `  ${rT} res = ${cTarget}(${callArgs.join(", ")});`,
      ...postCallInvalidations,
      "  if (nctx->core.trap_code) return triad_napi_throw_trap(env, nctx);",
      "  napi_value out = NULL;",
      `  if (!${mFn}(env, nctx, res, &out)) return triad_napi_throw_trap(env, nctx);`,
      "  return out;",
    );
  }
  out.push("}", "");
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
    "static bool triad_napi_attach_fn(napi_env env, napi_value obj, const char *name, napi_callback cb, TriadNapiCtx *nctx) {",
    "  napi_value fn = NULL;",
    "  if (napi_create_function(env, name, NAPI_AUTO_LENGTH, cb, nctx, &fn) != napi_ok) return false;",
    "  nctx->core.refcount++;",
    "  if (napi_add_finalizer(env, fn, nctx, triad_nctx_finalize_cb, NULL, NULL) != napi_ok) {",
    "    triad_nctx_release(env, nctx);",
    "    return false;",
    "  }",
    "  return napi_set_named_property(env, obj, name, fn) == napi_ok;",
    "}",
    "",
    "static napi_value triad_napi_create_instance(napi_env env, napi_callback_info info) {",
    "  size_t argc = 1u; napi_value argv[1];",
    "  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)calloc(1u, sizeof(TriadNapiCtx));",
    '  if (!nctx) { napi_throw_error(env, "T006", "out of memory allocating TriadCtx"); return NULL; }',
    "  triad_ctx_init(&nctx->core);",
    "  nctx->env = env;",
    "  napi_add_env_cleanup_hook(env, triad_env_cleanup_hook, nctx);",
    "",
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
    "  }",
    "",
    "  /* Lookup global symbol 'triad.nativeHandle' via N-API v9 and well-known Symbol.dispose */",
    "  napi_value global_obj, sym_ctor, handle_sym, dispose_sym;",
    '  if (node_api_symbol_for(env, "triad.nativeHandle", 18u, &handle_sym) != napi_ok ||',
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
    '  if (!triad_napi_attach_fn(env, inst, "triad_live_allocs", triad_napi_live_allocs, nctx)) return NULL;',
    '  if (!triad_napi_attach_fn(env, inst, "triad_live_managed_handles", triad_napi_live_managed_handles, nctx)) return NULL;',
    '  if (!triad_napi_attach_fn(env, inst, "triad_check_slice_overlap", triad_napi_check_slice_overlap, nctx)) return NULL;',
  ];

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
export function emitNodeAddonC(mod: IrModule): string {
  // First collect all core + Node-API boundary types so `CTypeRegistry` emits every required C struct
  // (including `Vec<E>` even when only `Slice<E>` appears in the IR module!).
  const coreReg = new CTypeRegistry();
  registerModuleTypes(mod, coreReg);
  const napiReg = new NapiRegistry(coreReg);

  for (const fn of mod.fns) {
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

  // Emit core using the enriched registry (re-registering module types preserves identical layout IDs!).
  // Note: emitCCoreBundle builds its own registry; to guarantee exact layout ID alignment between
  // core and NapiRegistry, we emit core directly from `coreReg` via a shared bundle helper!
  // Let's make sure `coreCode` uses `coreReg` directly.
  const coreBundle = emitCCoreWithRegistry(mod, coreReg);

  // Derive a deterministic per-addon 128-bit Node-API type tag from the emitted core + handle classes.
  const h = createHash("sha256")
    .update(coreBundle)
    .update(napiReg.handleClasses.map((c) => `${c.classId}:${c.key}:${c.layoutId}`).join("|"))
    .digest();
  const tagLo = `0x${h.subarray(0, 8).toString("hex")}`;
  const tagHi = `0x${h.subarray(8, 16).toString("hex")}`;

  const sections: string[] = [
    "#ifndef NAPI_VERSION",
    "#define NAPI_VERSION 9",
    "#endif",
    "#include <node_api.h>",
    "#include <stdio.h>",
    "",
    coreBundle,
    emitNapiRuntimePreamble(napiReg, tagLo, tagHi),
    emitMarshalHelpers(napiReg),
    emitUnmarshalHelpers(napiReg),
    emitHandleClassMethods(napiReg),
    emitHandleClassRegistrationFn(napiReg),
    emitSliceRangeHelper(napiReg),
    "/* ---- Exported Function Wrappers ---- */",
    ...mod.fns.map((fn) => emitExportedFnWrapper(fn, napiReg)),
    emitInstanceFactoryAndInit(mod),
  ];

  return sections.join("\n");
}

function emitCCoreWithRegistry(mod: IrModule, reg: CTypeRegistry): string {
  // Use emitCCoreBundle's shared codegen by passing the pre-populated registry.
  return emitCCoreBundle(mod, { registry: reg }).code;
}
