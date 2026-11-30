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
  loadCHeader,
} from "./emit-c-types.ts";
import {
  emitCCoreBundle,
  registerModuleTypes,
  type EmitCCoreMutateOptions,
} from "./emit-c-core.ts";
import {
  HandleClassRegistry,
  RING_HDR_BYTES,
  TRIAD_ARENA_HEADER_SIZE,
  collectModuleBoundaryHandles,
  containsVecStrictType,
  emitCountAllocsByLayoutSwitch,
  emitDropByLayoutSwitch,
  hasMutableOwnedField,
  isHandleClassCompat,
  isManagedCallableFn,
  isMaterializableHandleType,
  isOptionLikeType,
  visitBoundaryType,
  type HandleClassRecord,
} from "./emit-c-handles.ts";

const getNapiHeaderParts = (): [string, string, string, string] =>
  loadCHeader("triad_napi.h", [
    "/* @TRIAD_NAPI_CORE_RUNTIME@ */",
    "/* @TRIAD_NAPI_TAIL@ */",
    "/* @TRIAD_NAPI_ATTACH_EXPORTS@ */",
  ]) as [string, string, string, string];

function replaceOptSection(
  text: string,
  tag: string,
  keep: boolean,
  fallback = "",
): string {
  const startM = `/* @TRIAD_NAPI_OPT_${tag}_START@ */`;
  const endM = `/* @TRIAD_NAPI_OPT_${tag}_END@ */`;
  const s = text.indexOf(startM);
  const e = text.indexOf(endM, s >= 0 ? s + startM.length : 0);
  if (s < 0 || e < 0) return text;
  const inner = keep ? text.slice(s + startM.length, e) : fallback;
  return `${text.slice(0, s)}${inner}${text.slice(e + endM.length)}`;
}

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
  napiRuntimeRaw: string,
  hasRtAudio: boolean,
): string {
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
  const emitCompatFn = (name: string, pairs: readonly { readonly src: number; readonly dst: number }[]): string[] => [
    `static inline TRIAD_UNUSED bool ${name}(uint32_t src_cid, uint32_t dst_cid) {`,
    "  if (src_cid == dst_cid) return true;",
    ...pairs.map((p) => `  if (src_cid == ${p.src}u && dst_cid == ${p.dst}u) return true;`),
    "  return false;",
    "}",
    "",
  ];
  const napiRuntime = replaceOptSection(
    replaceOptSection(
      napiRuntimeRaw,
      "RING_LIST",
      reg.core.hasRing,
      "\ntypedef struct TriadPackedRingList { int _unused; } TriadPackedRingList;\nstatic inline TRIAD_UNUSED void triad_packed_ring_list_reclaim(TriadPackedRingList *list) { (void)list; }\nstatic inline TRIAD_UNUSED void triad_packed_ring_list_free(TriadPackedRingList *list) { (void)list; }\n",
    ),
    "RT_BOX",
    hasRtAudio,
  );

  return [
    "/* ---- Node-API Wrapper Runtime (Stage 2B-1) ---- */",
    `static const napi_type_tag TRIAD_HANDLE_TAG = { ${tagLo}ULL, ${tagHi}ULL };`,
    `static TRIAD_UNUSED const napi_type_tag TRIAD_RT_BOX_TAG = { (${tagLo}ULL ^ 0x5254424F58303031ULL), (${tagHi}ULL ^ 0x5254424F58303032ULL) };`,
    "static const int TRIAD_CTOR_SENTINEL = 1;",
    `#define TRIAD_NUM_HANDLE_CLASSES ${reg.handleClasses.length}u`,
    `#define TRIAD_HAS_RING ${reg.core.hasRing ? 1 : 0}`,
    "#ifndef TRIAD_RING_HDR_BYTES",
    `#define TRIAD_RING_HDR_BYTES ${RING_HDR_BYTES}ULL`,
    "#endif",
    "#ifndef TRIAD_ARENA_HEADER_SIZE",
    `#define TRIAD_ARENA_HEADER_SIZE ${TRIAD_ARENA_HEADER_SIZE}u`,
    "#endif",
    napiRuntime.trim(),
    "",
    ...emitCompatFn("triad_napi_class_compat", compatPairs),
    ...emitCompatFn("triad_napi_class_compat_mut", mutCompatPairs),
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
  ].join("\n");
}

function emitMarshalObjectFields(
  reg: NapiRegistry,
  fields: readonly { readonly name: string; readonly type: StrictType }[],
  valExprPrefix: string,
  objVar: string,
  onErrStmt: string,
  indent: string,
): string[] {
  const lines: string[] = [];
  for (let fi = 0; fi < fields.length; fi++) {
    const f = fields[fi]!;
    const mf = reg.marshalFn(f.type);
    const remDrops: string[] = [];
    for (let ri = fields.length - 1; ri > fi; ri--) {
      const rf = fields[ri]!;
      const rDrop = reg.core.dropFnName(rf.type);
      if (rDrop) remDrops.push(`${indent}    ${rDrop}(&nctx->core, &${valExprPrefix}${cFieldName(rf.name)});`);
    }
    lines.push(
      `${indent}{`,
      `${indent}  napi_value fv = NULL;`,
      `${indent}  if (!${mf}(env, nctx, ${valExprPrefix}${cFieldName(f.name)}, &fv)) {`,
      ...remDrops,
      `${indent}    ${onErrStmt}`,
      `${indent}  }`,
      `${indent}  napi_property_descriptor fd = { ${cStringLiteral(f.name)}, NULL, NULL, NULL, NULL, fv, napi_default_jsproperty, NULL };`,
      `${indent}  if (napi_define_properties(env, ${objVar}, 1u, &fd) != napi_ok) {`,
      ...remDrops,
      `${indent}    ${onErrStmt}`,
      `${indent}  }`,
      `${indent}}`,
    );
  }
  return lines;
}

function emitUnmarshalObjectField(
  uf: string,
  jsName: string,
  dstExpr: string,
  indent: string,
): string[] {
  return [
    `${indent}{`,
    `${indent}  napi_value fv = NULL;`,
    `${indent}  if (napi_get_named_property(env, js_val, ${cStringLiteral(jsName)}, &fv) != napi_ok || triad_napi_check_pending(env)) return false;`,
    `${indent}  if (!${uf}(env, nctx, fv, &${dstExpr}, moves)) return false;`,
    `${indent}}`,
  ];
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
            ...emitMarshalObjectFields(reg, t.fields, "val.", "obj", "return false;", "  "),
            "  *out = obj;",
            "  return true;",
          );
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
        out.push(
          "  if (!val.some) return napi_get_undefined(env, out) == napi_ok;",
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
          out.push(
            `    case ${i + 1}u: {`,
            ...emitMarshalObjectFields(reg, v.fields, `val.u.v_${i}.`, "obj", "return false;", "      "),
            "      *out = obj; return true;",
            "    }",
          );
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
            out.push(...emitUnmarshalObjectField(reg.unmarshalFn(f.type), f.name, `out->${cFieldName(f.name)}`, "  "));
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
        out.push(
          "  napi_valuetype vt;",
          "  if (napi_typeof(env, js_val, &vt) != napi_ok) return false;",
          `  if (vt == napi_undefined) { *out = (${cT}){0}; return true; }`,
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
          `  if (napi_get_named_property(env, js_val, ${cStringLiteral(t.discriminant)}, &kv) != napi_ok || triad_napi_check_pending(env)) return false;`,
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
            if (f.name === t.discriminant) {
              out.push(`      out->u.v_${i}.${cFieldName(f.name)} = 0u;`);
              continue;
            }
            out.push(
              ...emitUnmarshalObjectField(
                reg.unmarshalFn(f.type),
                f.name,
                `out->u.v_${i}.${cFieldName(f.name)}`,
                "      ",
              ),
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

const NAPI_ALIVE_CHECK_BY_KIND: Readonly<Record<string, { readonly field?: string; readonly msg: string }>> = {
  vec: { field: "data", msg: "use of moved or disposed Vec" },
  pool: { field: "buf", msg: "use of moved or disposed Pool" },
  arena: { field: "buf", msg: "use of moved or disposed Arena" },
  ringTx: { field: "ring", msg: "use of moved or disposed Ring handle" },
  ringRx: { field: "ring", msg: "use of moved or disposed Ring handle" },
};

function emitHandleClasses(reg: NapiRegistry): string {
  const methodsOut: string[] = ["/* ---- Handle Class Methods & Accessors ---- */"];
  const regOut: string[] = [
    "static bool triad_napi_init_handle_classes(napi_env env, TriadNapiCtx *nctx, napi_value handle_sym, napi_value dispose_sym) {",
    "  (void)env; (void)nctx; (void)handle_sym; (void)dispose_sym;",
  ];
  if (reg.handleClasses.length > 0) {
    regOut.push("  napi_value true_val; napi_get_boolean(env, true, &true_val);");
  }

  const aliveCheckLines = (hc: HandleClassSpec): string[] => {
    const spec = NAPI_ALIVE_CHECK_BY_KIND[hc.kind];
    if (!spec) {
      return [
        "  if (!triad_napi_handle_is_valid(h)) {",
        '    triad_set_trap(&h->nctx->core, 8, 0, 0, "use of moved or disposed native handle", NULL);',
        "    return triad_napi_throw_trap(env, h->nctx);",
        "  }",
      ];
    }
    const cT = hc.kind === "arena" ? "triad_arena" : hc.cTypeName;
    return [
      `  if (!triad_napi_handle_is_valid(h) || !((const ${cT} *)h->payload_ptr)->${spec.field}) {`,
      `    triad_set_trap(&h->nctx->core, 8, 0, 0, ${cStringLiteral(spec.msg)}, NULL);`,
      "    return triad_napi_throw_trap(env, h->nctx);",
      "  }",
    ];
  };

  const resolveSliceLines = (cid: number): string[] => [
    `  if (!triad_hc_${cid}_resolve(h, &sl)) {`,
    '    triad_set_trap(&h->nctx->core, 8, 0, 0, "use of invalidated Slice handle", NULL);',
    "    return triad_napi_throw_trap(env, h->nctx);",
    "  }",
  ];

  // Pre-emit Slice resolve & Slice/Vec unwrap helpers so Vec and Slice methods work regardless of classId order.
  for (const hc of reg.handleClasses) {
    if (hc.ty.k !== "slice") continue;
    const cid = hc.classId;
    const vecTy = vecT(hc.ty.elem) as Extract<StrictType, { readonly k: "vec" }>;
    const vecHc = reg.handleClassOf(vecTy);
    const V = reg.core.cValType(vecTy);
    const S = reg.core.cValType(hc.ty);
    const E = reg.core.cValType(hc.ty.elem);
    const vpfx = reg.core.vecHelperPrefix(vecTy);
    methodsOut.push(
      `static TRIAD_UNUSED bool triad_hc_${cid}_resolve(const TriadHandle *h, ${S} *out) {`,
      "  if (!triad_napi_handle_is_valid(h)) return false;",
      `  const ${V} *v = (const ${V} *)h->payload_ptr;`,
      "  if (!v || !v->data) return false;",
      "  if ((uint64_t)h->slice_offset + (uint64_t)h->slice_len > (uint64_t)v->len) return false;",
      `  ${E} *base = (h->slice_offset > 0u) ? (v->data + h->slice_offset) : v->data;`,
      `  *out = (${S}){ base, h->slice_len };`,
      "  return true;",
      "}",
      `static TRIAD_UNUSED bool triad_hc_${cid}_unwrap_src(napi_env env, const TriadHandle *h, napi_value raw_src, ${S} *out_sl) {`,
      "  TriadHandle *src_h = NULL;",
      "  if (!triad_napi_unwrap_handle(env, raw_src, &src_h)) {",
      '    triad_set_trap(&h->nctx->core, 3, 0, 0, "expected Slice or Vec handle", NULL);',
      "    return false;",
      "  }",
      "  if (src_h->nctx != h->nctx) {",
      '    triad_set_trap(&h->nctx->core, 8, 0, 0, "native handle belongs to a different instance", NULL);',
      "    return false;",
      "  }",
      `  if (src_h->kind == TRIAD_HK_SLICE && src_h->layout_id == ${hc.layoutId}u && triad_napi_class_compat(src_h->class_id, ${cid}u)) {`,
      `    if (!triad_hc_${cid}_resolve(src_h, out_sl)) {`,
      '      triad_set_trap(&h->nctx->core, 8, 0, 0, "use of invalidated Slice handle", NULL);',
      "      return false;",
      "    }",
      "    return true;",
      "  }",
      `  if (src_h->kind == TRIAD_HK_VEC && src_h->layout_id == ${vecHc.layoutId}u && triad_napi_class_compat(src_h->class_id, ${vecHc.classId}u)) {`,
      `    if (!triad_napi_handle_is_valid(src_h) || !src_h->payload_ptr || !((const ${V} *)src_h->payload_ptr)->data) {`,
      '      triad_set_trap(&h->nctx->core, 8, 0, 0, "use of moved or disposed Vec handle", NULL);',
      "      return false;",
      "    }",
      `    *out_sl = ${vpfx}_as_slice((const ${V} *)src_h->payload_ptr);`,
      "    return true;",
      "  }",
      '  triad_set_trap(&h->nctx->core, 3, 0, 0, "Slice/Vec element type mismatch", NULL);',
      "  return false;",
      "}",
    );
  }

  const hasU8SliceOrVec = reg.handleClasses.some(
    (hc) =>
      (hc.ty.k === "vec" || hc.ty.k === "slice") &&
      hc.ty.elem.k === "num" &&
      hc.ty.elem.name === "u8",
  );
  if (hasU8SliceOrVec) {
    methodsOut.push(
      "static TRIAD_UNUSED bool triad_napi_get_uint8_array(",
      "  napi_env env, TriadNapiCtx *nctx, napi_value v, const uint8_t **out_data, size_t *out_len",
      ") {",
      "  bool is_ta = false;",
      "  if (napi_is_typedarray(env, v, &is_ta) != napi_ok || !is_ta) {",
      '    triad_set_trap(&nctx->core, 3, 0, 0, "expected Uint8Array", NULL);',
      "    return false;",
      "  }",
      "  napi_typedarray_type ta_type;",
      "  size_t ta_len = 0u;",
      "  void *ta_data = NULL;",
      "  if (napi_get_typedarray_info(env, v, &ta_type, &ta_len, &ta_data, NULL, NULL) != napi_ok || ta_type != napi_uint8_array || (ta_len > 0u && !ta_data)) {",
      '    triad_set_trap(&nctx->core, 3, 0, 0, "expected Uint8Array", NULL);',
      "    return false;",
      "  }",
      "  *out_data = (const uint8_t *)ta_data;",
      "  *out_len = ta_len;",
      "  return true;",
      "}",
      "",
    );
  }

  for (const hc of reg.handleClasses) {
    const cid = hc.classId;
    const t = hc.ty;
    const alive = aliveCheckLines(hc);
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

    const emitFn = (cSuffix: string, argc: number, prelude: readonly string[], body: readonly string[]): void => {
      methodsOut.push(`static napi_value triad_hc_${cid}_${cSuffix}(napi_env env, napi_callback_info info) {`);
      if (argc > 0) {
        methodsOut.push(
          `  size_t argc = ${argc}u; napi_value argv[${argc}]; napi_value this_arg;`,
          "  napi_get_cb_info(env, info, &argc, argv, &this_arg, NULL);",
        );
      } else {
        methodsOut.push("  napi_value this_arg; napi_get_cb_info(env, info, NULL, NULL, &this_arg, NULL);");
      }
      methodsOut.push(
        `  TriadHandle *h = triad_napi_check_this(env, this_arg, ${hc.kindEnum}, ${hc.layoutId}u, ${cid}u);`,
        "  if (!h) return NULL;",
      );
      if (argc > 0) methodsOut.push("  napi_value undef; napi_get_undefined(env, &undef);");
      methodsOut.push(...prelude, ...body, "}");
    };
    const addU32Getter = (jsName: string, cSuffix: string, prelude: readonly string[], expr: string): void => {
      emitFn(cSuffix, 0, prelude, [`  napi_value r; napi_create_uint32(env, ${expr}, &r); return r;`]);
      props.push(
        `    { ${cStringLiteral(jsName)}, NULL, NULL, triad_hc_${cid}_${cSuffix}, NULL, NULL, napi_default, NULL },`,
      );
    };
    const addMethod = (
      jsName: string,
      cSuffix: string,
      argc: number,
      prelude: readonly string[],
      body: readonly string[],
    ): void => {
      emitFn(cSuffix, argc, prelude, body);
      props.push(
        `    { ${cStringLiteral(jsName)}, NULL, triad_hc_${cid}_${cSuffix}, NULL, NULL, NULL, napi_default_method, NULL },`,
      );
    };
    const TRAP_RET = "  if (h->nctx->core.trap_code) return triad_napi_throw_trap(env, h->nctx);";

    if (t.k === "vec" || t.k === "slice") {
      const isVec = t.k === "vec";
      const isU8 = t.elem.k === "num" && t.elem.name === "u8";
      const vecTy = (isVec ? t : vecT(t.elem)) as Extract<StrictType, { readonly k: "vec" }>;
      const slTy = (isVec ? sliceT(t.elem) : t) as Extract<StrictType, { readonly k: "slice" }>;
      const V = reg.core.cValType(vecTy);
      const S = reg.core.cValType(slTy);
      const E = reg.core.cValType(t.elem);
      const vpfx = reg.core.vecHelperPrefix(vecTy);
      const spfx = reg.core.sliceHelperPrefix(slTy);
      const slClass = isVec ? reg.handleClassOf(slTy) : hc;
      const mElem = reg.marshalFn(t.elem);
      const uElem = reg.unmarshalFn(t.elem);
      const prelude = isVec ? alive : [`  ${S} sl;`, ...resolveSliceLines(cid)];
      const reval = isVec ? alive : resolveSliceLines(cid);
      const sliceExpr = isVec ? `${vpfx}_as_slice((${V} *)h->payload_ptr)` : "sl";
      const constSliceExpr = isVec ? `${vpfx}_as_slice((const ${V} *)h->payload_ptr)` : "sl";
      const lenExpr = isVec ? `((const ${V} *)h->payload_ptr)->len` : "sl.len";
      const offsetExpr = isVec ? "start" : "h->slice_offset + start";

      addU32Getter("length", "get_length", prelude, lenExpr);
      if (isVec) {
        addU32Getter("capacity", "get_capacity", alive, `((const ${V} *)h->payload_ptr)->cap`);
      }
      addMethod("get", "get", 1, prelude, [
        "  uint32_t idx = 0u;",
        "  if (!triad_napi_get_u32(env, h->nctx, argc > 0u ? argv[0] : undef, &idx)) return triad_napi_throw_trap(env, h->nctx);",
        ...reval,
        `  ${E} val = ${spfx}_get(&h->nctx->core, ${constSliceExpr}, idx, true, 0, 0, NULL);`,
        TRAP_RET,
        "  napi_value out = NULL;",
        `  if (!${mElem}(env, h->nctx, val, &out)) return triad_napi_throw_trap(env, h->nctx);`,
        "  return out;",
      ]);
      addMethod("set", "set", 2, prelude, [
        "  uint32_t idx = 0u;",
        `  ${E} val = ${reg.core.cZeroInit(t.elem)};`,
        "  if (!triad_napi_get_u32(env, h->nctx, argc > 0u ? argv[0] : undef, &idx)) return triad_napi_throw_trap(env, h->nctx);",
        `  if (!${uElem}(env, h->nctx, argc > 1u ? argv[1] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
        ...reval,
        `  ${spfx}_set(&h->nctx->core, ${sliceExpr}, idx, val, true, 0, 0, NULL);`,
        TRAP_RET,
        "  return undef;",
      ]);
      addMethod("fill", "fill", 1, prelude, [
        `  ${E} val = ${reg.core.cZeroInit(t.elem)};`,
        `  if (!${uElem}(env, h->nctx, argc > 0u ? argv[0] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
        ...reval,
        `  ${spfx}_fill(${sliceExpr}, val);`,
        "  return undef;",
      ]);
      addMethod("copyFrom", "copy_from", 1, prelude, [
        `  ${S} src_sl = { NULL, 0u };`,
        `  if (!triad_hc_${slClass.classId}_unwrap_src(env, h, argc > 0u ? argv[0] : undef, &src_sl)) return triad_napi_throw_trap(env, h->nctx);`,
        `  ${spfx}_copy_from(&h->nctx->core, ${sliceExpr}, src_sl, true, 0, 0, NULL);`,
        TRAP_RET,
        "  return undef;",
      ]);
      addMethod("borrowSlice", "borrow_slice", 2, prelude, [
        "  uint32_t start = 0u, end = 0u;",
        "  if (!triad_napi_get_u32(env, h->nctx, argc > 0u ? argv[0] : undef, &start)) return triad_napi_throw_trap(env, h->nctx);",
        "  if (!triad_napi_get_u32(env, h->nctx, argc > 1u ? argv[1] : undef, &end)) return triad_napi_throw_trap(env, h->nctx);",
        ...reval,
        `  if (start > end || end > ${lenExpr}) {`,
        '    triad_set_trap(&h->nctx->core, 2, 0, 0, "slice range out of bounds", NULL);',
        "    return triad_napi_throw_trap(env, h->nctx);",
        "  }",
        `  TriadHandle *sh = triad_napi_alloc_view_handle(h, TRIAD_HK_SLICE, ${slClass.classId}u, ${slClass.layoutId}u, (uint32_t)sizeof(${E}), h->payload_ptr, ${offsetExpr}, end - start, "TriadSlice");`,
        '  if (!sh) { triad_set_trap(&h->nctx->core, 6, 0, 0, "out of memory", NULL); return triad_napi_throw_trap(env, h->nctx); }',
        `  return triad_napi_wrap_handle(env, h->nctx, ${slClass.classId}u, sh);`,
      ]);
      if (isU8) {
        addMethod("toBytes", "to_bytes", 0, prelude, [
          `  ${S} dst_sl = ${constSliceExpr};`,
          "  void *ab_data = NULL;",
          "  napi_value ab = NULL;",
          "  if (napi_create_arraybuffer(env, (size_t)dst_sl.len, &ab_data, &ab) != napi_ok) return NULL;",
          "  if (dst_sl.len > 0u) {",
          "    triad_memcpy(ab_data, dst_sl.data, (size_t)dst_sl.len);",
          "  }",
          "  napi_value out = NULL;",
          "  if (napi_create_typedarray(env, napi_uint8_array, (size_t)dst_sl.len, ab, 0u, &out) != napi_ok) return NULL;",
          "  return out;",
        ]);
        addMethod("copyFromBytes", "copy_from_bytes", 1, prelude, [
          "  const uint8_t *src_data = NULL;",
          "  size_t src_len = 0u;",
          "  if (!triad_napi_get_uint8_array(env, h->nctx, argc > 0u ? argv[0] : undef, &src_data, &src_len)) return triad_napi_throw_trap(env, h->nctx);",
          ...reval,
          `  ${S} dst_sl = ${sliceExpr};`,
          "  if (src_len != (size_t)dst_sl.len) {",
          '    triad_set_trap(&h->nctx->core, 2, 0, 0, "byte length mismatch in copyFromBytes", NULL);',
          "    return triad_napi_throw_trap(env, h->nctx);",
          "  }",
          "  if (dst_sl.len > 0u) {",
          "    triad_memcpy(dst_sl.data, src_data, (size_t)dst_sl.len);",
          "  }",
          "  return undef;",
        ]);
      }

      if (isVec) {
        const optTy = optionT(t.elem);
        const mOpt = reg.marshalFn(optTy);
        addMethod("push", "push", 1, alive, [
          `  ${E} val = ${reg.core.cZeroInit(t.elem)};`,
          `  if (!${uElem}(env, h->nctx, argc > 0u ? argv[0] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
          ...alive,
          `  ${V} *v = (${V} *)h->payload_ptr;`,
          `  ${vpfx}_push(&h->nctx->core, v, val, 0, 0, NULL);`,
          TRAP_RET,
          "  return undef;",
        ]);
        addMethod("tryPush", "try_push", 1, alive, [
          `  ${E} val = ${reg.core.cZeroInit(t.elem)};`,
          `  if (!${uElem}(env, h->nctx, argc > 0u ? argv[0] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
          ...alive,
          `  bool ok = ${vpfx}_try_push((${V} *)h->payload_ptr, val);`,
          "  napi_value out; napi_get_boolean(env, ok, &out); return out;",
        ]);
        addMethod("reserve", "reserve", 1, alive, [
          "  uint32_t min_cap = 0u;",
          "  if (!triad_napi_get_u32(env, h->nctx, argc > 0u ? argv[0] : undef, &min_cap)) return triad_napi_throw_trap(env, h->nctx);",
          ...alive,
          `  ${vpfx}_reserve(&h->nctx->core, (${V} *)h->payload_ptr, min_cap, 0, 0, NULL);`,
          TRAP_RET,
          "  return undef;",
        ]);
        // Decision 9: Vec<Option>.pop() is forbidden; bumps slice_epoch on shrink so slices cannot revive.
        addMethod(
          "pop",
          "pop",
          0,
          alive,
          isOptionLikeType(t.elem)
            ? [
                '  triad_set_trap(&h->nctx->core, 3, 0, 0, "Vec<Option>.pop() is forbidden", NULL);',
                "  return triad_napi_throw_trap(env, h->nctx);",
              ]
            : [
                `  ${V} *v = (${V} *)h->payload_ptr;`,
                `  ${reg.core.cValType(optTy)} res = ${vpfx}_pop(v);`,
                "  if (res.some) triad_napi_bump_epoch(&h->root->slice_epoch);",
                "  napi_value out = NULL;",
                `  if (!${mOpt}(env, h->nctx, res, &out)) return triad_napi_throw_trap(env, h->nctx);`,
                "  return out;",
              ],
        );
        addMethod("swapRemove", "swap_remove", 1, alive, [
          "  uint32_t idx = 0u;",
          "  if (!triad_napi_get_u32(env, h->nctx, argc > 0u ? argv[0] : undef, &idx)) return triad_napi_throw_trap(env, h->nctx);",
          ...alive,
          `  ${E} val = ${vpfx}_swap_remove(&h->nctx->core, (${V} *)h->payload_ptr, idx, true, 0, 0, NULL);`,
          TRAP_RET,
          "  triad_napi_bump_epoch(&h->root->slice_epoch);",
          "  napi_value out = NULL;",
          `  if (!${mElem}(env, h->nctx, val, &out)) return triad_napi_throw_trap(env, h->nctx);`,
          "  return out;",
        ]);
        addMethod("extendFromSlice", "extend_from_slice", 1, alive, [
          `  ${S} src_sl = { NULL, 0u };`,
          `  if (!triad_hc_${slClass.classId}_unwrap_src(env, h, argc > 0u ? argv[0] : undef, &src_sl)) return triad_napi_throw_trap(env, h->nctx);`,
          `  ${vpfx}_extend_from_slice(&h->nctx->core, (${V} *)h->payload_ptr, src_sl, 0, 0, NULL);`,
          TRAP_RET,
          "  return undef;",
        ]);
        if (isU8) {
          addMethod("extendFromBytes", "extend_from_bytes", 1, alive, [
            "  const uint8_t *src_data = NULL;",
            "  size_t src_len = 0u;",
            "  if (!triad_napi_get_uint8_array(env, h->nctx, argc > 0u ? argv[0] : undef, &src_data, &src_len)) return triad_napi_throw_trap(env, h->nctx);",
            ...alive,
            "  if (src_len == 0u) return undef;",
            `  ${V} *v = (${V} *)h->payload_ptr;`,
            "  if (src_len > (size_t)UINT32_MAX || (uint64_t)v->len + (uint64_t)src_len > (uint64_t)UINT32_MAX) {",
            '    triad_set_trap(&h->nctx->core, 6, 0, 0, "allocation size overflow", NULL);',
            "    return triad_napi_throw_trap(env, h->nctx);",
            "  }",
            "  uint32_t need_len = v->len + (uint32_t)src_len;",
            "  if (need_len > v->cap) {",
            "    uint64_t dbl = v->cap ? (uint64_t)v->cap * 2ULL : 4ULL;",
            "    uint32_t next_cap = (dbl > (uint64_t)UINT32_MAX || dbl < (uint64_t)need_len) ? need_len : (uint32_t)dbl;",
            `    ${vpfx}_reserve(&h->nctx->core, v, next_cap, 0, 0, NULL);`,
            "    if (h->nctx->core.trap_code) return triad_napi_throw_trap(env, h->nctx);",
            "  }",
            "  triad_memcpy(v->data + v->len, src_data, src_len);",
            "  v->len = need_len;",
            "  return undef;",
          ]);
        }
        addMethod("clear", "clear", 0, alive, [
          `  ${vpfx}_clear((${V} *)h->payload_ptr);`,
          "  triad_napi_bump_epoch(&h->root->slice_epoch);",
          "  napi_value undef; napi_get_undefined(env, &undef); return undef;",
        ]);
      }
      methodsOut.push("");
    } else if (t.k === "pool") {
      const P = hc.cTypeName;
      const E = reg.core.cValType(t.elem);
      const hTy = handleT(t.elem);
      const optHTy = optionT(hTy);
      const H = reg.core.cValType(hTy);
      const optHC = reg.core.cValType(optHTy);
      const ppfx = reg.core.poolHelperPrefix(t);
      const mElem = reg.marshalFn(t.elem);
      const uElem = reg.unmarshalFn(t.elem);
      const uHandle = reg.unmarshalFn(hTy);
      const mOptH = reg.marshalFn(optHTy);
      const unmarshalH = (idx: number): string[] => [
        `  ${H} ph = {0};`,
        `  if (!${uHandle}(env, h->nctx, argc > ${idx}u ? argv[${idx}] : undef, &ph, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
      ];

      addU32Getter("length", "get_length", alive, `((const ${P} *)h->payload_ptr)->len`);
      addU32Getter("capacity", "get_capacity", alive, `((const ${P} *)h->payload_ptr)->cap`);
      addMethod("insert", "insert", 1, alive, [
        `  ${E} val = ${reg.core.cZeroInit(t.elem)};`,
        `  if (!${uElem}(env, h->nctx, argc > 0u ? argv[0] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
        ...alive,
        `  ${optHC} res = ${ppfx}_insert((${P} *)h->payload_ptr, val);`,
        "  napi_value out = NULL;",
        `  if (!${mOptH}(env, h->nctx, res, &out)) return triad_napi_throw_trap(env, h->nctx);`,
        "  return out;",
      ]);
      addMethod("get", "get", 1, alive, [
        ...unmarshalH(0),
        ...alive,
        `  ${E} val = ${ppfx}_get(&h->nctx->core, (const ${P} *)h->payload_ptr, ph, 0, 0, NULL);`,
        TRAP_RET,
        "  napi_value out = NULL;",
        `  if (!${mElem}(env, h->nctx, val, &out)) return triad_napi_throw_trap(env, h->nctx);`,
        "  return out;",
      ]);
      addMethod("set", "set", 2, alive, [
        ...unmarshalH(0),
        `  ${E} val = ${reg.core.cZeroInit(t.elem)};`,
        `  if (!${uElem}(env, h->nctx, argc > 1u ? argv[1] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
        ...alive,
        `  ${ppfx}_set(&h->nctx->core, (${P} *)h->payload_ptr, ph, val, 0, 0, NULL);`,
        TRAP_RET,
        "  return undef;",
      ]);
      addMethod("remove", "remove", 1, alive, [
        ...unmarshalH(0),
        ...alive,
        `  ${E} val = ${ppfx}_remove(&h->nctx->core, (${P} *)h->payload_ptr, ph, 0, 0, NULL);`,
        TRAP_RET,
        "  napi_value out = NULL;",
        `  if (!${mElem}(env, h->nctx, val, &out)) return triad_napi_throw_trap(env, h->nctx);`,
        "  return out;",
      ]);
      addMethod("has", "has", 1, alive, [
        ...unmarshalH(0),
        ...alive,
        `  bool res = ${ppfx}_has((const ${P} *)h->payload_ptr, ph);`,
        "  napi_value out; napi_get_boolean(env, res, &out); return out;",
      ]);
      addMethod("clear", "clear", 0, alive, [
        `  ${ppfx}_clear((${P} *)h->payload_ptr);`,
        "  napi_value undef; napi_get_undefined(env, &undef); return undef;",
      ]);
      addMethod("firstHandle", "first_handle", 0, alive, [
        `  ${optHC} res = ${ppfx}_first_handle((const ${P} *)h->payload_ptr);`,
        "  napi_value out = NULL;",
        `  if (!${mOptH}(env, h->nctx, res, &out)) return triad_napi_throw_trap(env, h->nctx);`,
        "  return out;",
      ]);
      addMethod("nextHandle", "next_handle", 1, alive, [
        ...unmarshalH(0),
        ...alive,
        `  ${optHC} res = ${ppfx}_next_handle(&h->nctx->core, (const ${P} *)h->payload_ptr, ph, 0, 0, NULL);`,
        TRAP_RET,
        "  napi_value out = NULL;",
        `  if (!${mOptH}(env, h->nctx, res, &out)) return triad_napi_throw_trap(env, h->nctx);`,
        "  return out;",
      ]);
      methodsOut.push("");
    } else if (t.k === "arena") {
      // Arena exposes capacity, used, remaining, reset, dispose, [Symbol.dispose] in managed.
      for (const [jsName, cSuffix, expr] of [
        ["capacity", "get_capacity", "((const triad_arena *)h->payload_ptr)->cap"],
        ["used", "get_used", "((const triad_arena *)h->payload_ptr)->offset"],
        [
          "remaining",
          "get_remaining",
          "((const triad_arena *)h->payload_ptr)->cap - ((const triad_arena *)h->payload_ptr)->offset",
        ],
      ] as const) {
        addU32Getter(jsName, cSuffix, alive, expr);
      }
      addMethod("reset", "reset", 0, alive, [
        "  triad_arena_reset((triad_arena *)h->payload_ptr);",
        "  napi_value undef; napi_get_undefined(env, &undef); return undef;",
      ]);
      methodsOut.push("");
    } else if (t.k === "ringTx" || t.k === "ringRx") {
      const R = hc.cTypeName;
      const rpfx = t.k === "ringTx" ? reg.core.ringTxHelperPrefix(t) : reg.core.ringRxHelperPrefix(t);
      addU32Getter("capacity", "get_capacity", alive, `${rpfx}_cap((const ${R} *)h->payload_ptr)`);
      if (t.k === "ringTx") {
        const E = reg.core.cValType(t.elem);
        const uElem = reg.unmarshalFn(t.elem);
        addMethod("push", "push", 1, alive, [
          `  ${E} val = ${reg.core.cZeroInit(t.elem)};`,
          `  if (!${uElem}(env, h->nctx, argc > 0u ? argv[0] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
          ...alive,
          `  bool ok = ${rpfx}_push((${R} *)h->payload_ptr, val);`,
          "  napi_value out; napi_get_boolean(env, ok, &out); return out;",
        ]);
      } else {
        const optTy = optionT(t.elem);
        const mOpt = reg.marshalFn(optTy);
        addMethod(
          "pop",
          "pop",
          0,
          alive,
          isOptionLikeType(t.elem)
            ? [
                '  triad_set_trap(&h->nctx->core, 3, 0, 0, "RingRx<Option>.pop() is forbidden", NULL);',
                "  return triad_napi_throw_trap(env, h->nctx);",
              ]
            : [
                `  ${reg.core.cValType(optTy)} res = ${rpfx}_pop((${R} *)h->payload_ptr);`,
                "  napi_value out = NULL;",
                `  if (!${mOpt}(env, h->nctx, res, &out)) return triad_napi_throw_trap(env, h->nctx);`,
                "  return out;",
              ],
        );
      }
      methodsOut.push("");
    } else if (t.k === "record" && t.ownedStruct) {
      const S = hc.cTypeName;
      for (const f of t.fields) {
        const fname = escapeCIdent(f.name);
        const cf = cFieldName(f.name);
        if (isOwnedStrictType(f.type)) {
          const fhc = reg.handleClassOf(f.type);
          const elemSz = f.type.k === "vec" ? `(uint32_t)sizeof(${reg.core.cValType(f.type.elem)})` : "0u";
          emitFn(`get_${fname}`, 0, alive, [
            `  ${S} *st = (${S} *)h->payload_ptr;`,
            `  TriadHandle *vh = triad_napi_alloc_view_handle(h, ${fhc.kindEnum}, ${fhc.classId}u, ${fhc.layoutId}u, ${elemSz}, &st->${cf}, 0u, 0u, ${cStringLiteral(fhc.label)});`,
            '  if (!vh) { triad_set_trap(&h->nctx->core, 6, 0, 0, "out of memory", NULL); return triad_napi_throw_trap(env, h->nctx); }',
            `  return triad_napi_wrap_handle(env, h->nctx, ${fhc.classId}u, vh);`,
          ]);
          if (!f.readonly) {
            const dropFn = reg.core.dropFnName(f.type)!;
            const countFn = reg.core.countAllocsFnName(f.type)!;
            emitFn(`set_${fname}`, 1, alive, [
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
            ]);
          }
        } else {
          const mf = reg.marshalFn(f.type);
          emitFn(`get_${fname}`, 0, alive, [
            `  const ${S} *st = (const ${S} *)h->payload_ptr;`,
            "  napi_value out = NULL;",
            `  if (!${mf}(env, h->nctx, st->${cf}, &out)) return triad_napi_throw_trap(env, h->nctx);`,
            "  return out;",
          ]);
          if (!f.readonly) {
            const uf = reg.unmarshalFn(f.type);
            emitFn(`set_${fname}`, 1, alive, [
              `  ${reg.core.cValType(f.type)} val = ${reg.core.cZeroInit(f.type)};`,
              `  if (!${uf}(env, h->nctx, argc > 0u ? argv[0] : undef, &val, NULL)) return triad_napi_throw_trap(env, h->nctx);`,
              ...alive,
              `  ((${S} *)h->payload_ptr)->${cf} = val;`,
              "  return undef;",
            ]);
          }
        }
        const setter = f.readonly ? "NULL" : `triad_hc_${cid}_set_${fname}`;
        props.push(
          `    { ${cStringLiteral(f.name)}, NULL, NULL, triad_hc_${cid}_get_${fname}, ${setter}, NULL, napi_default, NULL },`,
        );
      }
      methodsOut.push("");
    }

    regOut.push(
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

  regOut.push("  return true;", "}", "");
  return [...methodsOut, "", ...regOut].join("\n");
}

function emitTransferAndDestructHelpers(reg: NapiRegistry): string {
  const sendClasses = reg.handleClasses.filter(
    (hc) => hc.kind !== "slice" && hc.kind !== "chandle" && isSendStrictType(hc.ty),
  );
  const out: string[] = [
    "/* ---- Consuming OwnedStruct Destructuring & Native Handle Transfer (Stage 3C) ---- */",
    "static TRIAD_UNUSED bool triad_napi_is_send_class(uint32_t class_id) {",
    "  switch (class_id) {",
    ...sendClasses.map((hc) => `    case ${hc.classId}u: return true;`),
    "    default: return false;",
    "  }",
    "}",
    "",
    "static napi_value triad_napi_consume_owned_struct(napi_env env, napi_callback_info info) {",
    "  size_t argc = 1u; napi_value argv[1]; void *raw = NULL;",
    "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  TriadHandle *h = NULL;",
    '  if (!triad_napi_unwrap_arg_handle(env, nctx, argc >= 1u, argv[0], &h, "expected OwnedStruct handle") || h->kind != TRIAD_HK_OWNED_STRUCT) {',
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected OwnedStruct handle", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    "  if (h->nctx != nctx || h->is_view || !h->alive) {",
    '    triad_set_trap(&nctx->core, 8, 0, 0, "use of moved, borrowed, or disposed OwnedStruct handle", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    "  switch (h->class_id) {",
  ];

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
      ...emitMarshalObjectFields(reg, fields, "st.", "obj", "return triad_napi_throw_trap(env, nctx);", "      "),
      "      return obj;",
      "    }",
    );
  }

  out.push(
    "    default:",
    '      triad_set_trap(&nctx->core, 3, 0, 0, "unknown OwnedStruct handle class", NULL);',
    "      return triad_napi_throw_trap(env, nctx);",
    "  }",
    "}",
    "",
    "static TRIAD_UNUSED bool triad_napi_pack_payload(napi_env env, TriadNapiCtx *nctx, uint32_t class_id, void *payload_ptr, napi_value transfer_arr, TriadPackedRingList *packed_rings, napi_value *out_tok) {",
    "  (void)env; (void)nctx; (void)payload_ptr; (void)transfer_arr; (void)packed_rings; (void)out_tok;",
    "  switch (class_id) {",
  );

  for (const hc of sendClasses) {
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
    "static TRIAD_UNUSED bool triad_napi_unpack_payload(napi_env env, TriadNapiCtx *nctx, uint32_t class_id, napi_value tok, void *dst_ptr) {",
    "  (void)env; (void)nctx; (void)tok; (void)dst_ptr;",
    "  switch (class_id) {",
  );

  for (const hc of sendClasses) {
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
    ...sendClasses.map((hc) => Buffer.byteLength(hc.key, "utf8") + 1),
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
    `  char ck_buf[${maxClassKeyBytes + 1}]; size_t ck_len = 0u;`,
    '  if (!triad_napi_read_utf8_bounded(env, nctx, v_ck, ck_buf, sizeof(ck_buf), &ck_len, 3, "missing classKey in packed handle token", "incompatible handle classKey on unpack")) {',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
  );

  for (const hc of sendClasses) {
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
    "/* ---- Native Materializer (t.forAll / witness) ---- */",
    "static napi_value triad_napi_materialize_native(napi_env env, napi_callback_info info) {",
    "  size_t argc = 2u; napi_value argv[2]; void *raw = NULL;",
    "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  if (argc < 2u) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "materializeNative requires (nativeKey, payload)", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    `  char key_buf[${maxKeyBytes + 1}]; size_t key_len = 0u;`,
    '  if (!triad_napi_read_utf8_bounded(env, nctx, argv[0], key_buf, sizeof(key_buf), &key_len, 3, "expected string nativeKey for materializeNative", "unknown native handle classKey")) {',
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
        "    if (!triad_napi_validate_pending_moves(nctx, &moves)) return triad_napi_throw_trap(env, nctx);",
        `    TriadHandle *h = triad_napi_alloc_root_handle(nctx, ${hc.kindEnum}, ${hc.classId}u, ${hc.layoutId}u, 0u, sizeof(${S}), NULL, ${cStringLiteral(hc.label)});`,
        "    if (!h) {",
        '      triad_set_trap(&nctx->core, 6, 0, 0, "out of memory", NULL);',
        "      return triad_napi_throw_trap(env, nctx);",
        "    }",
        `    memcpy(h->payload_ptr, &val, sizeof(${S}));`,
        "    for (size_t mi = 0u; mi < moves.len; mi++) {",
        "      moves.items[mi].dst = (uint8_t *)h->payload_ptr + ((const uint8_t *)moves.items[mi].dst - (const uint8_t *)&val);",
        "    }",
        "    triad_napi_commit_moves(nctx, &moves);",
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

/**
 * Conservative check: true iff unmarshaling a JS argument of type `t` can read JS object properties
 * (and thus invoke user JS getters / Proxy traps that could mutate or dispose other handle arguments).
 * Pure primitives, `Ref`/`Mut` handle borrows, and direct owned handles only use `napi_typeof` /
 * `napi_get_value_*` / `napi_check_object_type_tag` / `napi_unwrap` and never execute JS getters.
 */
function paramCanRunJsGetters(t: StrictType): boolean {
  switch (t.k) {
    case "alloc":
    case "ffi":
    case "void":
    case "never":
    case "undefined":
    case "bool":
    case "num":
    case "strLit":
    case "strLitUnion":
    case "ref":
    case "mut":
    case "vec":
    case "pool":
    case "arena":
    case "ringTx":
    case "ringRx":
    case "chandle":
      return false;
    case "record":
      return !t.ownedStruct;
    default:
      return true;
  }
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
  const anyParamCanRunGetters = fn.params.some((p) => paramCanRunJsGetters(p.ty));
  const borrowCount = fn.params.reduce((n, p) => n + (p.ty.k === "ref" || p.ty.k === "mut" ? 1 : 0), 0);
  const totalMaxMoves = fn.params.reduce(
    (acc, p) => acc + (p.ty.k === "ref" || p.ty.k === "mut" ? 0 : maxMovesInType(p.ty)),
    0,
  );
  const needsBorrowTracking = borrowCount >= 2 || (borrowCount >= 1 && totalMaxMoves > 0);
  const needsValidateCall = totalMaxMoves > 0 || borrowCount >= 2;
  const hasMovesVar = totalMaxMoves > 0 || needsValidateCall;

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
  if (hasMovesVar) {
    const maxMoves = Math.max(1, totalMaxMoves);
    out.push(
      `  TriadPendingMove move_items[${maxMoves}] = {0};`,
      `  TriadPendingMoves moves = { move_items, 0u, ${maxMoves}u };`,
      "  (void)moves;",
    );
  }
  if (needsBorrowTracking) {
    out.push(
      `  TriadBorrowInfo borrows[${pCount}] = {0};`,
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
        const recordBorrowLine = `    borrows[borrowed_count++] = (TriadBorrowInfo){ ${bhVar}->root, ${bhVar}->payload_ptr, sizeof(${V}), (const void *)${argVar}.data, (size_t)${argVar}.len * sizeof(${E}), ${isMut}, true };`;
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
          ...(!anyParamCanRunGetters ? [`      ${argVar} = ${vpfx}_as_slice(v);`] : []),
          "    } else {",
          '      triad_set_trap(&nctx->core, 3, 0, 0, "Slice/Vec element type mismatch", NULL);',
          "      return triad_napi_throw_trap(env, nctx);",
          "    }",
          ...(!anyParamCanRunGetters && needsBorrowTracking ? [recordBorrowLine] : []),
          "  }",
        );
        if (anyParamCanRunGetters) {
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
            ...(needsBorrowTracking ? [recordBorrowLine] : []),
            "  }",
          );
        }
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
        const recordBorrowLine = `    borrows[borrowed_count++] = (TriadBorrowInfo){ ${bhVar}->root, ${bhVar}->payload_ptr, sizeof(${hc.cTypeName}), NULL, 0u, ${isMut}, false };`;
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
          ...(!anyParamCanRunGetters ? [`    ${argVar} = (${cPtrTy})${bhVar}->payload_ptr;`] : []),
          ...(!anyParamCanRunGetters && needsBorrowTracking ? [recordBorrowLine] : []),
          "  }",
        );
        if (anyParamCanRunGetters) {
          phase2Borrows.push(
            "  {",
            `    if (!triad_napi_handle_is_valid(${bhVar})${backingCheck}) {`,
            '      triad_set_trap(&nctx->core, 8, 0, 0, "use of moved or disposed native handle", NULL);',
            "      return triad_napi_throw_trap(env, nctx);",
            "    }",
            `    ${argVar} = (${cPtrTy})${bhVar}->payload_ptr;`,
            ...(needsBorrowTracking ? [recordBorrowLine] : []),
            "  }",
          );
        }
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
        `  if (!${uFn}(env, nctx, ${jsArg}, &${argVar}, ${hasMovesVar ? "&moves" : "NULL"})) return triad_napi_throw_trap(env, nctx);`,
      );
    }
  }

  // Phase 2 (zero JS execution): re-validate all pending moves and borrowed handles after JS getters finish,
  // resolve fresh Slice/container pointers, enforce move+borrow / Mut aliasing / T013 overlap, then commit moves!
  if (phase2Borrows.length > 0) {
    out.push(...phase2Borrows);
  }
  if (needsValidateCall) {
    out.push(
      `  if (!triad_napi_validate_borrows_and_commit(nctx, ${needsBorrowTracking ? "borrows" : "NULL"}, ${needsBorrowTracking ? "borrowed_count" : "0u"}, &moves)) return triad_napi_throw_trap(env, nctx);`,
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
  const out: string[] = ["/* ---- RT Audio Kernels (rtAudioKernel<S>) ---- */"];
  const cSliceF32 = kernels.length > 0 ? reg.core.cValType(sliceT(F32_T)) : "";
  const descEntries: string[] = [];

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
    const maxMoves = Math.max(1, maxMovesInType(k.stateTy));

    out.push(
      `typedef struct TriadRtBox_${cId} {`,
      "  TriadRtBoxBase base;",
      `  ${cStateT} state;`,
      `} TriadRtBox_${cId};`,
      ...(cDrop
        ? [`static void triad_rt_drop_${cId}(TriadCtx *ctx, void *st) { ${cDrop}(ctx, (${cStateT} *)st); }`]
        : []),
      `static void triad_rt_render_c_${cId}(void *raw_box, float *out, uint32_t samples, uint32_t frames) {`,
      `  TriadRtBox_${cId} *box = (TriadRtBox_${cId} *)raw_box;`,
      "  TriadCtx local_ctx;",
      "  if (!triad_rt_render_enter(box ? &box->base : NULL, out, samples, &local_ctx)) return;",
      `  ${cSliceF32} sl = { out, samples };`,
      `  ${cTarget}(&local_ctx, ${stateArg}, sl, frames);`,
      "  triad_rt_render_exit(&box->base, out, samples, &local_ctx);",
      "}",
      `static napi_value triad_rt_box_get_ptr_${cId}(napi_env env, napi_callback_info info) { return triad_rt_box_get_ptr_impl(env, info, ${magic0}, ${magic1}); }`,
      `static napi_value triad_rt_box_get_render_addr_${cId}(napi_env env, napi_callback_info info) { (void)info; napi_value out; napi_create_bigint_uint64(env, (uint64_t)(uintptr_t)&triad_rt_render_c_${cId}, &out); return out; }`,
      `static napi_value triad_rt_box_render_m_${cId}(napi_env env, napi_callback_info info) { return triad_rt_box_render_m_impl(env, info, ${magic0}, ${magic1}); }`,
      `static napi_value triad_rt_box_free_m_${cId}(napi_env env, napi_callback_info info) { return triad_rt_box_free_m_impl(env, info, ${magic0}, ${magic1}); }`,
      `static napi_value triad_rt_k_init_${cId}(napi_env env, napi_callback_info info) {`,
      "  size_t argc = 1u; napi_value argv[1]; void *raw = NULL;",
      "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);",
      "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
      "  napi_value undef; napi_get_undefined(env, &undef);",
      `  TriadPendingMove move_buf[${maxMoves}];`,
      `  TriadPendingMoves moves = { move_buf, 0u, ${maxMoves}u };`,
      `  ${cStateT} st_val = ${reg.core.cZeroInit(k.stateTy)};`,
      `  if (!${uState}(env, nctx, argc > 0u ? argv[0] : undef, &st_val, &moves)) return triad_napi_throw_trap(env, nctx);`,
      "  if (!triad_napi_validate_pending_moves(nctx, &moves)) return triad_napi_throw_trap(env, nctx);",
      `  TriadRtBox_${cId} *box = (TriadRtBox_${cId} *)calloc(1u, sizeof(TriadRtBox_${cId}));`,
      "  if (!box) {",
      '    triad_set_trap(&nctx->core, 6, 0, 0, "out of memory allocating RtAudioBox", NULL);',
      "    return triad_napi_throw_trap(env, nctx);",
      "  }",
      "  triad_napi_commit_moves(nctx, &moves);",
      `  box->base.magic0 = ${magic0};`,
      `  box->base.magic1 = ${magic1};`,
      "  box->base.nctx = nctx;",
      "  nctx->core.refcount++;",
      "  box->base.trap_bus = nctx->trap_bus;",
      "  if (box->base.trap_bus) triad_trap_bus_retain(box->base.trap_bus);",
      "  atomic_init(&box->base.rt_state, 1u);",
      "  atomic_init(&box->base.trapped, false);",
      `  box->base.render_fn = triad_rt_render_c_${cId};`,
      `  box->base.drop_fn = ${cDrop ? `triad_rt_drop_${cId}` : "NULL"};`,
      "  box->base.state_ptr = &box->state;",
      "  box->state = st_val;",
      `  box->base.owned_allocs = ${cCount ? `${cCount}(&box->state)` : "0"};`,
      "  nctx->core.live_managed_handles += box->base.owned_allocs;",
      `  return triad_rt_wrap_box_obj(env, nctx, &box->base, triad_rt_box_get_ptr_${cId}, triad_rt_box_get_render_addr_${cId}, triad_rt_box_render_m_${cId}, triad_rt_box_free_m_${cId});`,
      "}",
      "",
    );
    descEntries.push(
      `  { ${cStringLiteral(k.id)}, ${Buffer.byteLength(k.id, "utf8")}u, ${magic0}, ${magic1}, triad_rt_render_c_${cId}, triad_rt_k_init_${cId} },`,
    );
  }

  const maxKernelIdLen = Math.max(0, ...kernels.map((k) => Buffer.byteLength(k.id, "utf8")));
  if (kernels.length > 0) {
    out.push("static const TriadRtKernelDesc triad_rt_kernels[] = {", ...descEntries, "};");
  }
  out.push(
    "static napi_value triad_napi_rt_kernel(napi_env env, napi_callback_info info) {",
    "  size_t argc = 1u; napi_value argv[1]; void *raw = NULL;",
    "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw);",
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
    "  if (argc < 1u) {",
    '    triad_set_trap(&nctx->core, 3, 0, 0, "expected kernel id string", NULL);',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    `  char id_buf[${maxKernelIdLen + 1}]; size_t id_len = 0u;`,
    '  if (!triad_napi_read_utf8_bounded(env, nctx, argv[0], id_buf, sizeof(id_buf), &id_len, 6, "expected kernel id string", "unknown RT audio kernel id")) {',
    "    return triad_napi_throw_trap(env, nctx);",
    "  }",
    ...(kernels.length > 0
      ? [
          `  for (size_t i = 0u; i < ${kernels.length}u; i++) {`,
          "    const TriadRtKernelDesc *kd = &triad_rt_kernels[i];",
          "    if (id_len == kd->id_len && memcmp(id_buf, kd->id, kd->id_len) == 0) {",
          "      napi_value obj = NULL, id_val = NULL, addr_val = NULL;",
          "      if (napi_create_object(env, &obj) != napi_ok ||",
          "          napi_create_string_utf8(env, kd->id, kd->id_len, &id_val) != napi_ok ||",
          "          napi_create_bigint_uint64(env, (uint64_t)(uintptr_t)kd->render_c, &addr_val) != napi_ok) return NULL;",
          "      nctx->core.refcount++;",
          "      if (napi_add_finalizer(env, obj, nctx, triad_nctx_finalize_cb, NULL, NULL) != napi_ok) {",
          "        triad_nctx_release(env, nctx);",
          "        return NULL;",
          "      }",
          "      napi_property_descriptor kprops[2] = {",
          '        { "id", NULL, NULL, NULL, NULL, id_val, napi_enumerable, NULL },',
          '        { "renderCAddr", NULL, NULL, NULL, NULL, addr_val, napi_enumerable, NULL },',
          "      };",
          "      if (napi_define_properties(env, obj, 2u, kprops) != napi_ok) return NULL;",
          '      if (!triad_napi_attach_fn(env, obj, "init", kd->init_cb, nctx)) return NULL;',
          "      return obj;",
          "    }",
          "  }",
        ]
      : ["  (void)id_len;"]),
    '  triad_set_trap(&nctx->core, 6, 0, 0, "unknown RT audio kernel id", NULL);',
    "  return triad_napi_throw_trap(env, nctx);",
    "}",
    "",
  );
  return out.join("\n");
}

function emitUserExportsAttachFn(mod: IrModule): string {
  const userFnNames = new Set(mod.fns.map((fn) => fn.name));
  const builtinExports: readonly [string, string][] = [
    ["triad_live_allocs", "triad_napi_live_allocs"],
    ["triad_live_managed_handles", "triad_napi_live_managed_handles"],
    ["triad_check_slice_overlap", "triad_napi_check_slice_overlap"],
  ];
  const out: string[] = [
    "static bool triad_napi_attach_user_exports(napi_env env, napi_value inst, TriadNapiCtx *nctx) {",
    "  (void)env; (void)inst; (void)nctx;",
  ];
  for (const [jsName, cName] of builtinExports) {
    if (!userFnNames.has(jsName)) {
      out.push(`  if (!triad_napi_attach_fn(env, inst, ${cStringLiteral(jsName)}, ${cName}, nctx)) return false;`);
    }
  }
  for (const fn of mod.fns) {
    const wName = `triad_napi_fn_${escapeCIdent(fn.name)}`;
    out.push(`  if (!triad_napi_attach_fn(env, inst, ${cStringLiteral(fn.name)}, ${wName}, nctx)) return false;`);
  }
  out.push("  return true;", "}", "");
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

  collectModuleBoundaryHandles(mod, coreReg, opts?.extraNativeTypes, {
    onParam: (ty) => {
      if (ty.k === "ref" || ty.k === "mut") {
        napiReg.registerHandleClass(ty.inner);
        if (ty.inner.k === "slice") napiReg.registerHandleClass(vecT(ty.inner.elem));
      } else {
        napiReg.registerUnmarshal(ty);
      }
    },
    onReturn: (ty) => napiReg.registerMarshal(ty),
    onRtState: (ty) => napiReg.registerUnmarshal(ty),
    onExtraValue: (ty) => napiReg.registerUnmarshal(ty),
    registerHandleClass: (ty) => napiReg.registerHandleClass(ty),
  });
  // Ensure every field of every OwnedStruct handle class has a marshaler (for consuming destructuring)
  // and every materializable OwnedStruct field has an unmarshaler (for native materialization).
  for (let i = 0; i < napiReg.handleClasses.length; i++) {
    const hc = napiReg.handleClasses[i]!;
    if (hc.kind === "ownedStruct" && hc.ty.k === "record") {
      const mat = isMaterializableHandleType(hc.ty);
      for (const f of hc.ty.fields) {
        napiReg.registerMarshal(f.type);
        if (mat) napiReg.registerUnmarshal(f.type);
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

  const [NAPI_H_TOP, NAPI_H_RUNTIME, NAPI_H_TAIL_RAW, NAPI_H_INIT] = getNapiHeaderParts();
  const hasRtAudio = (mod.rtAudioKernels ?? []).length > 0;
  const napiTail = replaceOptSection(
    replaceOptSection(
      NAPI_H_TAIL_RAW,
      "RING_RECLAIM",
      coreReg.hasRing,
      "\n  (void)argc; (void)argv;\n",
    ),
    "MUTATE",
    Boolean(opts?.mutate),
  );

  const sections: string[] = [
    "#ifndef TRIAD_TRACK_ALLOCS",
    `#define TRIAD_TRACK_ALLOCS ${opts?.trackAllocs === false ? "0" : "1"}`,
    "#endif",
    NAPI_H_TOP.trim(),
    "",
    coreBundle,
    emitNapiRuntimePreamble(napiReg, tagLo, tagHi, NAPI_H_RUNTIME, hasRtAudio),
    emitMarshalHelpers(napiReg),
    emitUnmarshalHelpers(napiReg),
    emitHandleClasses(napiReg),
    emitTransferAndDestructHelpers(napiReg),
    emitMaterializeAndDisposeHelpers(napiReg),
    emitSliceRangeHelper(napiReg),
    "/* ---- Exported Function Wrappers ---- */",
    ...mod.fns.map((fn) => emitExportedFnWrapper(fn, napiReg)),
    emitRtAudioKernels(mod, napiReg),
    napiTail.trim(),
    emitUserExportsAttachFn(mod),
    NAPI_H_INIT.trim(),
    "",
  ];

  return sections.join("\n");
}
