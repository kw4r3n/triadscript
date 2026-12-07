// Stage 2B-1: Thin Node-API wrapper emitter on top of pure C11 core (`emit-c-core.ts`).
// Provides per-run refcounted `TriadCtx` via `createInstance({ trap })`, 128-bit type-tagged opaque
// handles (`Vec`/`Slice`/`Pool`/`Arena`/`OwnedStruct`), parent-bound views, idempotent
// `.dispose()`/`[Symbol.dispose]()`, `T008` after move/dispose, `T003` boundary marshaling,
// `NATIVE_HANDLE_SYMBOL`, GC Finalizers, and `live_allocs`/`live_managed_handles` instrumentation.
import { createHash } from "node:crypto";
import type { IrFn, IrModule } from "./ir.ts";
import {
  F32_T,
  isOwnedStrictType,
  sliceT,
  vecT,
  type StrictType,
} from "./strict-types.ts";
import {
  CTypeRegistry,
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
} from "./emit-c-handles.ts";
import {
  NapiRegistry,
  emitMarshalHelpers,
  emitSliceResolveHelpers,
  emitUnmarshalHelpers,
  maxMovesInType,
  replaceOptSection,
} from "./emit-c-napi-codec.ts";
import {
  emitHandleClasses,
  emitMaterializeAndDisposeHelpers,
  emitTransferAndDestructHelpers,
} from "./emit-c-napi-handles.ts";

const getNapiHeaderParts = (): [string, string, string, string] =>
  loadCHeader("triad_napi.h", [
    "/* @TRIAD_NAPI_CORE_RUNTIME@ */",
    "/* @TRIAD_NAPI_TAIL@ */",
    "/* @TRIAD_NAPI_ATTACH_EXPORTS@ */",
  ]) as [string, string, string, string];

export interface EmitNodeAddonOptions {
  /** Extra native handle types (`Vec<E>` / `OwnedStruct<T>`) to pre-register for `t.forAll` / witness materialization. */
  readonly extraNativeTypes?: readonly StrictType[];
  /** Whether to enable `TRIAD_TRACK_ALLOCS` (defaults to `true`; `false` for `--release` builds). */
  readonly trackAllocs?: boolean;
  /** Emit Node-API JS wrappers only for functions reachable from managed JS (`fn.externallyCallable`). */
  readonly onlyExternallyCallable?: boolean;
  /** Optional Stage 4C single-build IR mutation instrumentation (`#if defined(TRIAD_MUTATE) && TRIAD_MUTATE`). */
  readonly mutate?: EmitCCoreMutateOptions;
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

function emitExportedFnWrapper(fn: IrFn, reg: NapiRegistry, hasExternalC: boolean): string {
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
    ...(pCount > 0
      ? [
          `  size_t argc = ${pCount}u;`,
          `  napi_value argv[${pCount}];`,
          "  napi_get_cb_info(env, info, &argc, argv, NULL, &raw_nctx);",
        ]
      : ["  napi_get_cb_info(env, info, NULL, NULL, NULL, &raw_nctx);"]),
    "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw_nctx;",
    "  if (TRIAD_UNLIKELY(triad_napi_drain_trap_bus(nctx))) return triad_napi_throw_trap(env, nctx);",
    ...(pCount > 0
      ? [
          "  napi_value undef = NULL;",
          `  if (TRIAD_UNLIKELY(argc < ${pCount}u)) napi_get_undefined(env, &undef);`,
        ]
      : []),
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
  if (hasExternalC) {
    out.push(
      "  TriadTrapBus *prev_tls_bus = triad_tls_trap_bus;",
      "  TriadNapiCtx *prev_tls_nctx = triad_tls_nctx;",
      "  triad_tls_trap_bus = nctx->trap_bus;",
      "  triad_tls_nctx = nctx;",
      "  if (TRIAD_UNLIKELY(atomic_load_explicit(&triad_active_head, memory_order_relaxed) != nctx->trap_bus)) {",
      "    triad_trap_bus_promote(nctx->trap_bus);",
      "  }",
    );
  }
  const tlsRestoreLines = hasExternalC
    ? ["  triad_tls_trap_bus = prev_tls_bus;", "  triad_tls_nctx = prev_tls_nctx;"]
    : [];
  if (fn.ret.k === "void" || fn.ret.k === "never") {
    out.push(
      `  ${cTarget}(${callArgs.join(", ")});`,
      ...tlsRestoreLines,
      ...postCallInvalidations,
      "  bool had_core_trap = (nctx->core.trap_code != 0);",
      "  bool has_trap = triad_napi_drain_trap_bus(nctx);",
      "  if (TRIAD_UNLIKELY(had_core_trap || has_trap)) return triad_napi_throw_trap(env, nctx);",
      ...(pCount > 0
        ? ["  if (!undef) napi_get_undefined(env, &undef);", "  return undef;"]
        : ["  napi_value undef; napi_get_undefined(env, &undef);", "  return undef;"]),
    );
  } else {
    const rT = reg.core.cValType(fn.ret);
    const mFn = reg.marshalFn(fn.ret);
    const retDrop = isOwnedStrictType(fn.ret) ? reg.core.dropFnName(fn.ret) : undefined;
    out.push(
      `  ${rT} res = ${cTarget}(${callArgs.join(", ")});`,
      ...tlsRestoreLines,
      ...postCallInvalidations,
      "  bool had_core_trap = (nctx->core.trap_code != 0);",
      "  bool has_trap = triad_napi_drain_trap_bus(nctx);",
      "  if (TRIAD_UNLIKELY(had_core_trap || has_trap)) {",
      ...(retDrop ? ["    if (!had_core_trap) {", `      ${retDrop}(&nctx->core, &res);`, "    }"] : []),
      "    return triad_napi_throw_trap(env, nctx);",
      "  }",
      "  napi_value out = NULL;",
      `  if (TRIAD_UNLIKELY(!${mFn}(env, nctx, res, &out))) return triad_napi_throw_trap(env, nctx);`,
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

function emitUserExportsAttachFn(
  allFns: readonly IrFn[],
  exportedFns: readonly IrFn[],
): string {
  const userFnNames = new Set(allFns.map((fn) => fn.name));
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
  for (const fn of exportedFns) {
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

  const onlyExternallyCallable = Boolean(opts?.onlyExternallyCallable);
  const exportedFns = onlyExternallyCallable ? mod.fns.filter((fn) => fn.externallyCallable) : mod.fns;

  collectModuleBoundaryHandles(
    mod,
    coreReg,
    opts?.extraNativeTypes,
    {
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
    },
    onlyExternallyCallable,
  );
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
  const hasExternalC = (mod.cSpecs?.length ?? 0) > 0 || (mod.cfnWrappers?.length ?? 0) > 0;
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

  const GCC_O1_BEGIN = [
    "#if defined(__GNUC__) && !defined(__clang__)",
    '#pragma GCC optimize("O1")',
    "#endif",
  ].join("\n");
  const GCC_O1_END = [
    "#if defined(__GNUC__) && !defined(__clang__)",
    "#pragma GCC reset_options",
    "#endif",
  ].join("\n");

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
    emitSliceResolveHelpers(napiReg),
    GCC_O1_BEGIN,
    emitHandleClasses(napiReg),
    emitTransferAndDestructHelpers(napiReg),
    emitMaterializeAndDisposeHelpers(napiReg),
    emitSliceRangeHelper(napiReg),
    GCC_O1_END,
    "/* ---- Exported Function Wrappers ---- */",
    ...exportedFns.map((fn) => emitExportedFnWrapper(fn, napiReg, hasExternalC)),
    emitRtAudioKernels(mod, napiReg),
    GCC_O1_BEGIN,
    napiTail.trim(),
    emitUserExportsAttachFn(mod.fns, exportedFns),
    NAPI_H_INIT.trim(),
    GCC_O1_END,
    "",
  ];

  return sections.join("\n");
}
