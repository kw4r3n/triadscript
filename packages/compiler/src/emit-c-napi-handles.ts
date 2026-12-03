// Node-API handle class methods, OwnedStruct destructuring, Ring/handle transfer, and test materializer helpers (`emit-c-napi.ts`).
import {
  handleT,
  isOwnedStrictType,
  isSendStrictType,
  optionT,
  sliceT,
  vecT,
  type StrictType,
} from "./strict-types.ts";
import { cFieldName, cStringLiteral, escapeCIdent } from "./emit-c-types.ts";
import {
  TRIAD_ARENA_HEADER_SIZE,
  isMaterializableHandleType,
  isOptionLikeType,
} from "./emit-c-handles.ts";
import {
  NAPI_ALIVE_CHECK_BY_KIND,
  NapiRegistry,
  emitMarshalObjectFields,
  maxMovesInType,
  type HandleClassSpec,
} from "./emit-c-napi-codec.ts";

export function emitHandleClasses(reg: NapiRegistry): string {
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

  // Pre-emit Slice/Vec unwrap helpers so Vec and Slice methods work regardless of classId order.
  for (const hc of reg.handleClasses) {
    if (hc.ty.k !== "slice") continue;
    const cid = hc.classId;
    const vecTy = vecT(hc.ty.elem) as Extract<StrictType, { readonly k: "vec" }>;
    const vecHc = reg.handleClassOf(vecTy);
    const V = reg.core.cValType(vecTy);
    const S = reg.core.cValType(hc.ty);
    const vpfx = reg.core.vecHelperPrefix(vecTy);
    methodsOut.push(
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
          `  if (TRIAD_UNLIKELY(!${vpfx}_push(&h->nctx->core, v, val, 0, 0, NULL))) return triad_napi_throw_trap(env, h->nctx);`,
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
            "  if (src_len > (size_t)UINT32_MAX) {",
            '    triad_set_trap(&h->nctx->core, 6, 0, 0, "allocation size overflow", NULL);',
            "    return triad_napi_throw_trap(env, h->nctx);",
            "  }",
            `  ${S} src_sl = { (uint8_t *)(uintptr_t)src_data, (uint32_t)src_len };`,
            `  ${vpfx}_extend_from_slice(&h->nctx->core, (${V} *)h->payload_ptr, src_sl, 0, 0, NULL);`,
            TRAP_RET,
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

export function emitTransferAndDestructHelpers(reg: NapiRegistry): string {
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
    if (t.k === "vec" || t.k === "pool" || t.k === "arena") {
      const C = t.k === "arena" ? "triad_arena" : hc.cTypeName;
      const dropFn = reg.core.dropFnName(t)!;
      const spec =
        t.k === "vec"
          ? {
              src: "p->data",
              nbytes: `(size_t)p->len * sizeof(${reg.core.cValType(t.elem)})`,
              fields: [["len", "p->len"], ["cap", "p->cap"]],
            }
          : t.k === "pool"
            ? {
                src: "p->buf",
                nbytes: "(size_t)p->alloc_bytes",
                fields: [
                  ["allocBytes", "p->alloc_bytes"],
                  ["cap", "p->cap"],
                  ["len", "p->len"],
                  ["freeTop", "p->free_top"],
                  ["id", "p->id"],
                ],
              }
            : {
                src: "p->buf",
                nbytes: "(size_t)TRIAD_ARENA_HEADER_SIZE + (size_t)p->cap",
                fields: [["cap", "p->cap"], ["offset", "p->offset"], ["depth", "p->depth"], ["id", "p->id"]],
              };
      const n = spec.fields.length;
      out.push(
        `      ${C} *p = (${C} *)payload_ptr;`,
        `      static const char *const fn[${n}] = { ${spec.fields.map(([k]) => cStringLiteral(k!)).join(", ")} };`,
        `      uint32_t fv[${n}] = { ${spec.fields.map(([, v]) => v!).join(", ")} };`,
        `      if (!triad_napi_pack_buf_handle(env, transfer_arr, ${cStringLiteral(t.k)}, ${cStringLiteral(hc.key)}, ${spec.src}, ${spec.nbytes}, fn, fv, ${n}u, out_tok)) return false;`,
        `      ${dropFn}(&nctx->core, p);`,
        "      return true;",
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
    if (t.k === "vec" || t.k === "pool" || t.k === "arena") {
      const C = t.k === "arena" ? "triad_arena" : hc.cTypeName;
      const spec =
        t.k === "vec"
          ? {
              fields: ["len", "cap"],
              minBytes: `(size_t)fv[0] * sizeof(${reg.core.cValType(t.elem)})`,
              err: "truncated transferred Vec buffer",
              restore: `${reg.core.vecHelperPrefix(t)}_restore(&nctx->core, ab_data, fv[0], fv[1], 0, 0, NULL)`,
            }
          : t.k === "pool"
            ? {
                fields: ["allocBytes", "cap", "len", "freeTop", "id"],
                minBytes: "(size_t)fv[0]",
                err: "truncated transferred Pool buffer",
                restore: `${reg.core.poolHelperPrefix(t)}_restore(&nctx->core, ab_data, fv[0], fv[1], fv[2], fv[3], fv[4], 0, 0, NULL)`,
              }
            : {
                fields: ["cap", "offset", "depth", "id"],
                minBytes: "(size_t)TRIAD_ARENA_HEADER_SIZE + (size_t)fv[0]",
                err: "truncated transferred Arena buffer",
                restore: "triad_arena_restore(&nctx->core, ab_data, fv[0], fv[1], fv[2], fv[3], 0, 0, NULL)",
              };
      const n = spec.fields.length;
      out.push(
        `      static const char *const fn[${n}] = { ${spec.fields.map(cStringLiteral).join(", ")} };`,
        `      uint32_t fv[${n}] = {0}; void *ab_data = NULL; size_t ab_len = 0u;`,
        `      if (!triad_napi_unpack_buf_handle(env, nctx, tok, fn, fv, ${n}u, &ab_data, &ab_len)) return false;`,
        `      if (ab_len < ${spec.minBytes}) { triad_set_trap(&nctx->core, 3, 0, 0, ${cStringLiteral(spec.err)}, NULL); return false; }`,
        `      ${C} val = ${spec.restore};`,
        "      if (nctx->core.trap_code) return false;",
        `      *(${C} *)dst_ptr = val;`,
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

export function emitMaterializeAndDisposeHelpers(reg: NapiRegistry): string {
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
