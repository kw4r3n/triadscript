// Node-API registry, JS <-> C marshalers/unmarshalers, and Slice resolution helpers (`emit-c-napi.ts`).
import { canonicalStrictTypeKey, vecT, type StrictType } from "./strict-types.ts";
import { CTypeRegistry, cFieldName, cStringLiteral } from "./emit-c-types.ts";
import { HandleClassRegistry, visitBoundaryType, type HandleClassRecord } from "./emit-c-handles.ts";

export function replaceOptSection(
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

export type HandleClassSpec = HandleClassRecord;

interface MarshalSpec {
  readonly id: number;
  readonly key: string;
  readonly ty: StrictType;
}

export class NapiRegistry {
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

export function maxMovesInType(t: StrictType): number {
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

export function emitMarshalObjectFields(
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

export function emitUnmarshalObjectField(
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

const TAGGED_FIELDS_META = {
  handle: {
    tag: "__triadHandle",
    err: "expected Handle object",
    u32: [["poolId", "pool_id"], ["index", "index"], ["gen", "gen"]] as const,
    hasU64Gen: false,
  },
  arenaBuf: {
    tag: "__triadArenaBuf",
    err: "expected ArenaBuf object",
    u32: [["arenaId", "arena_id"], ["offset", "offset"], ["length", "len"], ["depth", "depth"]] as const,
    hasU64Gen: true,
  },
  arenaMark: {
    tag: "__triadArenaMark",
    err: "expected ArenaMark object",
    u32: [["arenaId", "arena_id"], ["offset", "offset"], ["depth", "depth"]] as const,
    hasU64Gen: true,
  },
} as const;

export function isSimpleScalarCodec(t: StrictType): boolean {
  return (
    t.k === "void" ||
    t.k === "never" ||
    t.k === "undefined" ||
    t.k === "alloc" ||
    t.k === "ffi" ||
    t.k === "bool" ||
    t.k === "num"
  );
}

export function emitMarshalHelpers(reg: NapiRegistry): string {
  const out: string[] = ["/* ---- C -> JS Marshalers ---- */"];
  for (const m of reg.marshals) {
    const t = m.ty;
    const fn = `triad_napi_marshal_${m.id}`;
    const cT = reg.core.cValType(t);
    const qual = isSimpleScalarCodec(t) ? "static inline TRIAD_UNUSED" : "static TRIAD_UNUSED";
    out.push(
      `${qual} bool ${fn}(napi_env env, TriadNapiCtx *nctx, ${cT} val, napi_value *out) {`,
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
      case "arenaBuf":
      case "arenaMark": {
        const mMeta = TAGGED_FIELDS_META[t.k];
        const n = mMeta.u32.length;
        out.push(
          `  static const char *const fnames[${n}] = { ${mMeta.u32.map(([js]) => cStringLiteral(js)).join(", ")} };`,
          `  uint32_t fvals[${n}] = { ${mMeta.u32.map(([, cf]) => `val.${cf}`).join(", ")} };`,
          `  return triad_napi_marshal_tagged_fields(env, ${cStringLiteral(mMeta.tag)}, fnames, fvals, ${n}u, ${mMeta.hasU64Gen ? "true, val.gen" : "false, 0ULL"}, out);`,
        );
        break;
      }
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

export function emitUnmarshalHelpers(reg: NapiRegistry): string {
  const out: string[] = ["/* ---- JS -> C Boundary Unmarshalers (T003 / T008) ---- */"];
  for (const m of reg.unmarshals) {
    const t = m.ty;
    const fn = `triad_napi_unmarshal_${m.id}`;
    const cT = reg.core.cValType(t);
    const qual = isSimpleScalarCodec(t) ? "static inline TRIAD_UNUSED" : "static TRIAD_UNUSED";
    out.push(
      `${qual} bool ${fn}(napi_env env, TriadNapiCtx *nctx, napi_value js_val, ${cT} *out, TriadPendingMoves *moves) {`,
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
      case "arenaBuf":
      case "arenaMark": {
        const mMeta = TAGGED_FIELDS_META[t.k];
        const n = mMeta.u32.length;
        out.push(
          `  static const char *const fnames[${n}] = { ${mMeta.u32.map(([js]) => cStringLiteral(js)).join(", ")} };`,
          `  uint32_t *fouts[${n}] = { ${mMeta.u32.map(([, cf]) => `&out->${cf}`).join(", ")} };`,
          `  return triad_napi_unmarshal_tagged_fields(env, nctx, js_val, ${cStringLiteral(mMeta.err)}, fnames, fouts, ${n}u, ${mMeta.hasU64Gen ? "&out->gen" : "NULL"});`,
        );
        break;
      }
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

export const NAPI_ALIVE_CHECK_BY_KIND: Readonly<Record<string, { readonly field?: string; readonly msg: string }>> = {
  vec: { field: "data", msg: "use of moved or disposed Vec" },
  pool: { field: "buf", msg: "use of moved or disposed Pool" },
  arena: { field: "buf", msg: "use of moved or disposed Arena" },
  ringTx: { field: "ring", msg: "use of moved or disposed Ring handle" },
  ringRx: { field: "ring", msg: "use of moved or disposed Ring handle" },
};

export function emitSliceResolveHelpers(reg: NapiRegistry): string {
  const out: string[] = [];
  for (const hc of reg.handleClasses) {
    if (hc.ty.k !== "slice") continue;
    const cid = hc.classId;
    const vecTy = vecT(hc.ty.elem) as Extract<StrictType, { readonly k: "vec" }>;
    const V = reg.core.cValType(vecTy);
    const S = reg.core.cValType(hc.ty);
    const E = reg.core.cValType(hc.ty.elem);
    out.push(
      `static inline TRIAD_UNUSED bool triad_hc_${cid}_resolve(const TriadHandle *h, ${S} *out) {`,
      "  if (TRIAD_UNLIKELY(!triad_napi_handle_is_valid(h))) return false;",
      `  const ${V} *v = (const ${V} *)h->payload_ptr;`,
      "  if (TRIAD_UNLIKELY(!v || !v->data)) return false;",
      "  if (TRIAD_UNLIKELY((uint64_t)h->slice_offset + (uint64_t)h->slice_len > (uint64_t)v->len)) return false;",
      `  ${E} *base = (h->slice_offset > 0u) ? (v->data + h->slice_offset) : v->data;`,
      `  *out = (${S}){ base, h->slice_len };`,
      "  return true;",
      "}",
    );
  }
  return out.join("\n");
}
