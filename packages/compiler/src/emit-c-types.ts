// Stage 2B-1: Canonical C11 type layout registry, symbol escaping, core runtime preamble,
// and container/drop/alloc-count helpers (Node-API and Wasm independent, zero -fwrapv reliance).
import {
  NUM_TYPES,
  arenaBufT,
  handleT,
  isFloatNum,
  isOwnedStrictType,
  isSignedIntNum,
  optionT,
  sliceT,
  type NumType,
  type StrictField,
  type StrictType,
  type TaggedVariant,
} from "./strict-types.ts";

/** Injective C identifier escaping (`_` -> `_u`, `$` -> `_d`, other non-alnum -> `_x<hex>_`). */
export function escapeCIdent(name: string): string {
  let out = "";
  for (let i = 0; i < name.length; i++) {
    const ch = name.charCodeAt(i);
    if (
      (ch >= 48 && ch <= 57) || // 0-9
      (ch >= 65 && ch <= 90) || // A-Z
      (ch >= 97 && ch <= 122) // a-z
    ) {
      out += name[i]!;
    } else if (ch === 95) {
      out += "_u";
    } else if (ch === 36) {
      out += "_d";
    } else {
      out += `_x${ch.toString(16)}_`;
    }
  }
  return out || "_e";
}

export function cFnName(irName: string): string {
  return `triad_fn_${escapeCIdent(irName)}`;
}

export function cFieldName(fieldName: string): string {
  return `f_${escapeCIdent(fieldName)}`;
}

/** Encodes a JS string as an unambiguous UTF-8 C11 string literal (trigraph-safe, 3-digit octal escapes for non-printable/non-ASCII bytes). */
export function cStringLiteral(s: string): string {
  const bytes = Buffer.from(s, "utf8");
  let out = '"';
  for (const b of bytes) {
    if (b === 0x22) out += '\\"';
    else if (b === 0x5c) out += "\\\\";
    else if (b === 0x3f) out += "\\?";
    else if (b === 0x0a) out += "\\n";
    else if (b === 0x0d) out += "\\r";
    else if (b === 0x09) out += "\\t";
    else if (b >= 0x20 && b <= 0x7e) out += String.fromCharCode(b);
    else out += `\\${b.toString(8).padStart(3, "0")}`;
  }
  out += '"';
  return out;
}

export function isZeroSizedStrictType(t: StrictType): boolean {
  return (
    t.k === "void" ||
    t.k === "never" ||
    t.k === "alloc" ||
    t.k === "null" ||
    t.k === "undefined" ||
    t.k === "strLit"
  );
}

export function cNumType(name: NumType): string {
  switch (name) {
    case "i8":
      return "int8_t";
    case "i16":
      return "int16_t";
    case "i32":
      return "int32_t";
    case "i64":
      return "int64_t";
    case "u8":
      return "uint8_t";
    case "u16":
      return "uint16_t";
    case "u32":
    case "usize":
      return "uint32_t";
    case "u64":
      return "uint64_t";
    case "f32":
      return "float";
    case "f64":
      return "double";
  }
}

/**
 * Canonical C ABI layout key.
 * Ignores `readonly` flags on record/taggedUnion fields (identical memory layout in C, allowing
 * `OwnedStruct<{ x: i32 }>` pass-through to `OwnedStruct<{ readonly x: i32 }>`) and merges
 * `T | null` / `T | undefined` options into a single `{ bool some; T val; }` C layout.
 */
export function cLayoutKey(t: StrictType): string {
  switch (t.k) {
    case "error":
    case "void":
    case "never":
    case "alloc":
    case "null":
    case "undefined":
    case "strLit":
      return "unit";
    case "bool":
      return "bool";
    case "num":
      return t.name === "usize" ? "u32" : t.name;
    case "strLitUnion":
      return "u32";
    case "arena":
      return "Arena";
    case "arenaBuf":
      return "ArenaBuf";
    case "vec":
      return `Vec<${cLayoutKey(t.elem)}>`;
    case "slice":
      return `Slice<${cLayoutKey(t.elem)}>`;
    case "pool":
      return `Pool<${cLayoutKey(t.elem)}>`;
    case "handle":
      return `Handle<${cLayoutKey(t.elem)}>`;
    case "record": {
      const body = t.fields.map((f) => `${JSON.stringify(f.name)}:${cLayoutKey(f.type)}`).join(",");
      return t.ownedStruct ? `OwnedStruct<{${body}}>` : `Rec<{${body}}>`;
    }
    case "option":
      return `Opt<${cLayoutKey(t.inner)}>`;
    case "result":
      return `Res<${cLayoutKey(t.ok)},${cLayoutKey(t.err)}>`;
    case "taggedUnion":
      return `TU<${t.variants
        .map(
          (v) =>
            `${JSON.stringify(v.tag)}:{${v.fields.map((f) => `${JSON.stringify(f.name)}:${cLayoutKey(f.type)}`).join(",")}}`,
        )
        .join("|")}>`;
    case "ref":
      return `Ref<${cLayoutKey(t.inner)}>`;
    case "mut":
      return `Mut<${cLayoutKey(t.inner)}>`;
    case "tparam":
      throw new Error(`emit-c: unexpected unresolved type parameter '${t.name}'`);
  }
}

export interface RegisteredLayout {
  readonly id: number;
  readonly key: string;
  readonly cName: string;
  readonly ty: StrictType;
  readonly owned: boolean;
}

export class CTypeRegistry {
  private nextId = 1;
  private readonly byKey = new Map<string, RegisteredLayout>();
  private readonly ordered: RegisteredLayout[] = [];
  private readonly arenaElemKeys = new Map<string, StrictType>();
  private usesArena = false;

  get layouts(): readonly RegisteredLayout[] {
    return this.ordered;
  }

  get arenaElems(): ReadonlyMap<string, StrictType> {
    return this.arenaElemKeys;
  }

  get hasArena(): boolean {
    return this.usesArena;
  }

  /** Registers `t` and all its transitive C layout dependencies in post-order (topologically sorted). */
  register(t: StrictType): void {
    switch (t.k) {
      case "error":
      case "void":
      case "never":
      case "alloc":
      case "null":
      case "undefined":
      case "strLit":
      case "strLitUnion":
      case "bool":
      case "num":
        return;
      case "ref":
      case "mut":
        this.register(t.inner);
        return;
      case "arena":
        this.usesArena = true;
        this.ensureLayout(t, "triad_arena");
        return;
      case "arenaBuf":
        this.usesArena = true;
        this.register(t.elem);
        this.ensureLayout(t, "triad_arenabuf");
        return;
      case "slice": {
        this.register(t.elem);
        this.ensureLayout(t);
        return;
      }
      case "vec": {
        this.register(t.elem);
        this.register(sliceT(t.elem));
        this.register(optionT(t.elem, "undefined"));
        this.ensureLayout(t);
        return;
      }
      case "handle": {
        this.register(t.elem);
        this.ensureLayout(t);
        return;
      }
      case "pool": {
        this.register(t.elem);
        this.register(handleT(t.elem));
        this.register(optionT(handleT(t.elem), "undefined"));
        this.ensureLayout(t);
        return;
      }
      case "record": {
        for (const f of t.fields) this.register(f.type);
        this.ensureLayout(t);
        return;
      }
      case "option": {
        this.register(t.inner);
        this.ensureLayout(t);
        return;
      }
      case "result": {
        this.register(t.ok);
        this.register(t.err);
        this.ensureLayout(t);
        return;
      }
      case "taggedUnion": {
        for (const v of t.variants) {
          for (const f of v.fields) this.register(f.type);
        }
        this.ensureLayout(t);
        return;
      }
      case "tparam":
        throw new Error(`emit-c: unexpected unresolved type parameter '${t.name}'`);
    }
  }

  /** Registers an Arena element type used by `arena.alloc<T>` or `arena.view<T>`. */
  registerArenaElem(elem: StrictType): void {
    this.usesArena = true;
    this.ensureLayout({ k: "arena" }, "triad_arena");
    this.register(elem);
    this.register(arenaBufT(elem));
    this.register(optionT(arenaBufT(elem), "undefined"));
    this.register(sliceT(elem));
    const k = cLayoutKey(elem);
    if (!this.arenaElemKeys.has(k)) {
      this.arenaElemKeys.set(k, elem);
    }
  }

  private ensureLayout(t: StrictType, fixedCName?: string): RegisteredLayout {
    const key = cLayoutKey(t);
    const existing = this.byKey.get(key);
    if (existing) return existing;
    const id = this.nextId++;
    const cName = fixedCName ?? `triad_t_${id}`;
    const entry: RegisteredLayout = {
      id,
      key,
      cName,
      ty: t,
      owned: isOwnedStrictType(t),
    };
    this.byKey.set(key, entry);
    this.ordered.push(entry);
    return entry;
  }

  layoutOf(t: StrictType): RegisteredLayout | undefined {
    return this.byKey.get(cLayoutKey(t));
  }

  cValType(t: StrictType): string {
    switch (t.k) {
      case "error":
      case "void":
      case "never":
      case "alloc":
      case "null":
      case "undefined":
      case "strLit":
        return "uint8_t";
      case "bool":
        return "bool";
      case "num":
        return cNumType(t.name);
      case "strLitUnion":
        return "uint32_t";
      case "ref":
        if (t.inner.k === "slice") return this.cValType(t.inner);
        return `const ${this.cValType(t.inner)} *`;
      case "mut":
        if (t.inner.k === "slice") return this.cValType(t.inner);
        return `${this.cValType(t.inner)} *`;
      default: {
        const lay = this.layoutOf(t);
        if (!lay) throw new Error(`emit-c: unregistered layout for '${cLayoutKey(t)}'`);
        return lay.cName;
      }
    }
  }

  cRetType(t: StrictType): string {
    if (t.k === "void" || t.k === "never") return "void";
    return this.cValType(t);
  }

  cZeroInit(t: StrictType): string {
    switch (t.k) {
      case "error":
      case "void":
      case "never":
      case "alloc":
      case "null":
      case "undefined":
      case "strLit":
        return "0u";
      case "bool":
        return "false";
      case "strLitUnion":
        return "0u";
      case "num":
        if (t.name === "f32") return "0.0f";
        if (t.name === "f64") return "0.0";
        if (t.name === "u64") return "0ULL";
        if (t.name === "i64") return "0LL";
        if (t.name === "u32" || t.name === "usize" || t.name === "u16" || t.name === "u8") return "0u";
        return "0";
      case "ref":
      case "mut":
        if (t.inner.k === "slice") return `(${this.cValType(t.inner)}){0}`;
        return "NULL";
      default:
        return `(${this.cValType(t)}){0}`;
    }
  }

  dropFnName(t: StrictType): string | undefined {
    if (!isOwnedStrictType(t)) return undefined;
    const lay = this.layoutOf(t);
    if (!lay) throw new Error(`emit-c: missing layout for drop '${cLayoutKey(t)}'`);
    return `triad_drop_${lay.id}`;
  }

  countAllocsFnName(t: StrictType): string | undefined {
    if (!isOwnedStrictType(t)) return undefined;
    const lay = this.layoutOf(t);
    if (!lay) throw new Error(`emit-c: missing layout for count_allocs '${cLayoutKey(t)}'`);
    return `triad_count_allocs_${lay.id}`;
  }

  vecHelperPrefix(vecTy: Extract<StrictType, { readonly k: "vec" }>): string {
    return `triad_vec_${this.layoutOf(vecTy)!.id}`;
  }

  sliceHelperPrefix(sliceTy: Extract<StrictType, { readonly k: "slice" }>): string {
    return `triad_slice_${this.layoutOf(sliceTy)!.id}`;
  }

  poolHelperPrefix(poolTy: Extract<StrictType, { readonly k: "pool" }>): string {
    return `triad_pool_${this.layoutOf(poolTy)!.id}`;
  }

  arenaAllocFnName(elemTy: StrictType): string {
    const key = cLayoutKey(elemTy);
    const lay = this.byKey.get(key);
    const suffix = lay ? `t_${lay.id}` : escapeCIdent(key);
    return `triad_arena_alloc_${suffix}`;
  }

  arenaViewFnName(elemTy: StrictType): string {
    const key = cLayoutKey(elemTy);
    const lay = this.byKey.get(key);
    const suffix = lay ? `t_${lay.id}` : escapeCIdent(key);
    return `triad_arena_view_${suffix}`;
  }

  emitPreamble(): string {
    const out: string[] = [
      "/* Generated by TriadScript C11 Core Emitter (Stage 2B-1). Pure C11, zero -fwrapv reliance. */",
      "#include <stdbool.h>",
      "#include <stddef.h>",
      "#include <stdint.h>",
      "#include <limits.h>",
      "#ifndef TRIAD_FREESTANDING",
      "#include <math.h>",
      "#include <stdlib.h>",
      "#include <string.h>",
      "#ifndef triad_malloc",
      "#define triad_malloc malloc",
      "#endif",
      "#ifndef triad_realloc",
      "#define triad_realloc realloc",
      "#endif",
      "#ifndef triad_free",
      "#define triad_free free",
      "#endif",
      "#endif",
      "",
      "#if defined(__GNUC__) || defined(__clang__)",
      "#define TRIAD_UNUSED __attribute__((unused))",
      "#define TRIAD_FALLTHROUGH __attribute__((fallthrough))",
      "#else",
      "#define TRIAD_UNUSED",
      "#define TRIAD_FALLTHROUGH ((void)0)",
      "#endif",
      "",
      "typedef struct TriadCtx {",
      "  int32_t trap_code;",
      "  int32_t trap_line;",
      "  int32_t trap_col;",
      "  const char *trap_msg;",
      "  const char *trap_file;",
      "  int64_t live_allocs;",
      "  int64_t live_managed_handles;",
      "  uint32_t next_container_id;",
      "  uint32_t refcount;",
      "} TriadCtx;",
      "",
      "static inline TRIAD_UNUSED void triad_ctx_init(TriadCtx *ctx) {",
      "  ctx->trap_code = 0;",
      "  ctx->trap_line = 0;",
      "  ctx->trap_col = 0;",
      "  ctx->trap_msg = NULL;",
      "  ctx->trap_file = NULL;",
      "  ctx->live_allocs = 0;",
      "  ctx->live_managed_handles = 0;",
      "  ctx->next_container_id = 0u;",
      "  ctx->refcount = 1u;",
      "}",
      "",
      "static inline TRIAD_UNUSED void triad_clear_trap(TriadCtx *ctx) {",
      "  ctx->trap_code = 0;",
      "  ctx->trap_line = 0;",
      "  ctx->trap_col = 0;",
      "  ctx->trap_msg = NULL;",
      "  ctx->trap_file = NULL;",
      "}",
      "",
      "static inline TRIAD_UNUSED void triad_set_trap(",
      "  TriadCtx *ctx, int32_t code, int32_t line, int32_t col, const char *msg, const char *file",
      ") {",
      "  if (!ctx->trap_code) {",
      "    ctx->trap_code = code;",
      "    ctx->trap_line = line;",
      "    ctx->trap_col = col;",
      "    ctx->trap_msg = msg;",
      "    ctx->trap_file = file;",
      "  }",
      "}",
      "",
      "static inline TRIAD_UNUSED bool triad_ranges_overlap(",
      "  const void *pa, size_t byte_len_a, const void *pb, size_t byte_len_b",
      ") {",
      "  if (byte_len_a == 0u || byte_len_b == 0u) return false;",
      "  uint64_t a0 = (uint64_t)(uintptr_t)pa;",
      "  uint64_t a1 = a0 + (uint64_t)byte_len_a;",
      "  uint64_t b0 = (uint64_t)(uintptr_t)pb;",
      "  uint64_t b1 = b0 + (uint64_t)byte_len_b;",
      "  return a0 < b1 && b0 < a1;",
      "}",
      "",
      "/* ---- IEEE-754 deterministic Math/Number helpers ---- */",
      "static inline TRIAD_UNUSED double triad_math_round(double x) {",
      "  if (!isfinite(x) || x == 0.0) return x;",
      "  if (x >= -0.5 && x < 0.0) return -0.0;",
      "  if (x >= 4503599627370496.0 || x <= -4503599627370496.0) return x;",
      "  double f = floor(x);",
      "  return (x - f >= 0.5) ? (f + 1.0) : f;",
      "}",
      "",
      "static inline TRIAD_UNUSED double triad_math_sign(double x) {",
      "  if (isnan(x) || x == 0.0) return x;",
      "  return x > 0.0 ? 1.0 : -1.0;",
      "}",
      "",
      "static inline TRIAD_UNUSED double triad_math_min2(double a, double b) {",
      "  if (isnan(a) || isnan(b)) return (double)NAN;",
      "  if (a == 0.0 && b == 0.0) return signbit(a) ? a : b;",
      "  return a < b ? a : b;",
      "}",
      "",
      "static inline TRIAD_UNUSED double triad_math_max2(double a, double b) {",
      "  if (isnan(a) || isnan(b)) return (double)NAN;",
      "  if (a == 0.0 && b == 0.0) return signbit(a) ? b : a;",
      "  return a > b ? a : b;",
      "}",
      "",
    ];

    // Emit UB-free integer arithmetic, wrapping, bitwise, shift, divTrunc, rem helpers for every integer type.
    const intSpecs: readonly {
      readonly name: string;
      readonly cType: string;
      readonly uType: string;
      readonly wideU: string;
      readonly bits: number;
      readonly signed: boolean;
      readonly minExpr: string;
      readonly maxExpr: string;
    }[] = [
      { name: "i8", cType: "int8_t", uType: "uint8_t", wideU: "uint32_t", bits: 8, signed: true, minExpr: "INT8_MIN", maxExpr: "INT8_MAX" },
      { name: "i16", cType: "int16_t", uType: "uint16_t", wideU: "uint32_t", bits: 16, signed: true, minExpr: "INT16_MIN", maxExpr: "INT16_MAX" },
      { name: "i32", cType: "int32_t", uType: "uint32_t", wideU: "uint32_t", bits: 32, signed: true, minExpr: "INT32_MIN", maxExpr: "INT32_MAX" },
      { name: "i64", cType: "int64_t", uType: "uint64_t", wideU: "uint64_t", bits: 64, signed: true, minExpr: "INT64_MIN", maxExpr: "INT64_MAX" },
      { name: "u8", cType: "uint8_t", uType: "uint8_t", wideU: "uint32_t", bits: 8, signed: false, minExpr: "0u", maxExpr: "UINT8_MAX" },
      { name: "u16", cType: "uint16_t", uType: "uint16_t", wideU: "uint32_t", bits: 16, signed: false, minExpr: "0u", maxExpr: "UINT16_MAX" },
      { name: "u32", cType: "uint32_t", uType: "uint32_t", wideU: "uint32_t", bits: 32, signed: false, minExpr: "0u", maxExpr: "UINT32_MAX" },
      { name: "u64", cType: "uint64_t", uType: "uint64_t", wideU: "uint64_t", bits: 64, signed: false, minExpr: "0ULL", maxExpr: "UINT64_MAX" },
    ];

    for (const s of intSpecs) {
      const T = s.cType;
      const U = s.uType;
      const W = s.wideU;
      const zero = s.bits === 64 ? (s.signed ? "0LL" : "0ULL") : s.signed ? "0" : "0u";
      const allOnes = s.bits === 64 ? "(~0ULL)" : "(~0u)";
      out.push(`/* ---- ${s.name} ops ---- */`);
      out.push(
        `static inline TRIAD_UNUSED ${T} triad_add_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
        `  ${T} r;`,
        `  if (__builtin_add_overflow(a, b, &r)) { triad_set_trap(ctx, 1, line, col, "integer overflow", file); return ${zero}; }`,
        `  return r;`,
        `}`,
        `static inline TRIAD_UNUSED ${T} triad_sub_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
        `  ${T} r;`,
        `  if (__builtin_sub_overflow(a, b, &r)) { triad_set_trap(ctx, 1, line, col, "integer overflow", file); return ${zero}; }`,
        `  return r;`,
        `}`,
        `static inline TRIAD_UNUSED ${T} triad_mul_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
        ...(s.bits === 64
          ? [
              "#ifdef TRIAD_FREESTANDING",
              ...(s.signed
                ? [
                    "  if (a == 0 || b == 0) return 0LL;",
                    "  bool neg = (a < 0) != (b < 0);",
                    "  uint64_t ua = a < 0 ? (uint64_t)0 - (uint64_t)a : (uint64_t)a;",
                    "  uint64_t ub = b < 0 ? (uint64_t)0 - (uint64_t)b : (uint64_t)b;",
                    "  uint64_t ah = ua >> 32, al = (uint32_t)ua, bh = ub >> 32, bl = (uint32_t)ub;",
                    '  if (ah && bh) { triad_set_trap(ctx, 1, line, col, "integer overflow", file); return 0LL; }',
                    "  uint64_t p0 = al * bl, p1 = ah * bl, p2 = al * bh;",
                    '  if ((p1 >> 32) || (p2 >> 32)) { triad_set_trap(ctx, 1, line, col, "integer overflow", file); return 0LL; }',
                    "  uint64_t mid = (p0 >> 32) + (uint32_t)p1 + (uint32_t)p2;",
                    '  if (mid >> 32) { triad_set_trap(ctx, 1, line, col, "integer overflow", file); return 0LL; }',
                    "  uint64_t ur = (mid << 32) | (uint32_t)p0;",
                    "  uint64_t lim = neg ? ((uint64_t)INT64_MAX + 1ULL) : (uint64_t)INT64_MAX;",
                    '  if (ur > lim) { triad_set_trap(ctx, 1, line, col, "integer overflow", file); return 0LL; }',
                    "  return neg ? (int64_t)((uint64_t)0 - ur) : (int64_t)ur;",
                  ]
                : [
                    "  uint64_t ah = a >> 32, al = (uint32_t)a, bh = b >> 32, bl = (uint32_t)b;",
                    '  if (ah && bh) { triad_set_trap(ctx, 1, line, col, "integer overflow", file); return 0ULL; }',
                    "  uint64_t p0 = al * bl, p1 = ah * bl, p2 = al * bh;",
                    '  if ((p1 >> 32) || (p2 >> 32)) { triad_set_trap(ctx, 1, line, col, "integer overflow", file); return 0ULL; }',
                    "  uint64_t mid = (p0 >> 32) + (uint32_t)p1 + (uint32_t)p2;",
                    '  if (mid >> 32) { triad_set_trap(ctx, 1, line, col, "integer overflow", file); return 0ULL; }',
                    "  return (mid << 32) | (uint32_t)p0;",
                  ]),
              "#else",
              `  ${T} r;`,
              `  if (__builtin_mul_overflow(a, b, &r)) { triad_set_trap(ctx, 1, line, col, "integer overflow", file); return ${zero}; }`,
              "  return r;",
              "#endif",
            ]
          : [
              `  ${T} r;`,
              `  if (__builtin_mul_overflow(a, b, &r)) { triad_set_trap(ctx, 1, line, col, "integer overflow", file); return ${zero}; }`,
              "  return r;",
            ]),
        `}`,
        `static inline TRIAD_UNUSED ${T} triad_wrap_add_${s.name}(${T} a, ${T} b) { return (${T})(${U})((${W})(${U})a + (${W})(${U})b); }`,
        `static inline TRIAD_UNUSED ${T} triad_wrap_sub_${s.name}(${T} a, ${T} b) { return (${T})(${U})((${W})(${U})a - (${W})(${U})b); }`,
        `static inline TRIAD_UNUSED ${T} triad_wrap_mul_${s.name}(${T} a, ${T} b) { return (${T})(${U})((${W})(${U})a * (${W})(${U})b); }`,
        `static inline TRIAD_UNUSED ${T} triad_wrap_neg_${s.name}(${T} a) { return (${T})(${U})((${W})0 - (${W})(${U})a); }`,
        `static inline TRIAD_UNUSED ${T} triad_bitand_${s.name}(${T} a, ${T} b) { return (${T})(${U})((${W})(${U})a & (${W})(${U})b); }`,
        `static inline TRIAD_UNUSED ${T} triad_bitor_${s.name}(${T} a, ${T} b) { return (${T})(${U})((${W})(${U})a | (${W})(${U})b); }`,
        `static inline TRIAD_UNUSED ${T} triad_bitxor_${s.name}(${T} a, ${T} b) { return (${T})(${U})((${W})(${U})a ^ (${W})(${U})b); }`,
        `static inline TRIAD_UNUSED ${T} triad_bitnot_${s.name}(${T} a) { return (${T})(${U})(~(${W})(${U})a); }`,
      );
      if (s.signed) {
        out.push(
          `static inline TRIAD_UNUSED ${T} triad_neg_${s.name}(TriadCtx *ctx, ${T} a, int32_t line, int32_t col, const char *file) {`,
          `  if (a == ${s.minExpr}) { triad_set_trap(ctx, 1, line, col, "integer negation overflow", file); return ${zero}; }`,
          `  return (${T})(-a);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_div_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b == 0) { triad_set_trap(ctx, 7, line, col, "division by zero", file); return ${zero}; }`,
          `  if (a == ${s.minExpr} && b == -1) { triad_set_trap(ctx, 1, line, col, "integer division overflow", file); return ${zero}; }`,
          `  return (${T})(a / b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_rem_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b == 0) { triad_set_trap(ctx, 7, line, col, "remainder by zero", file); return ${zero}; }`,
          `  if (a == ${s.minExpr} && b == -1) return ${zero};`,
          `  return (${T})(a % b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_shl_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b < 0 || b >= ${s.bits}) { triad_set_trap(ctx, 9, line, col, "invalid shift amount", file); return ${zero}; }`,
          `  return (${T})(${U})((${W})(${U})a << (uint32_t)b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_shr_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b < 0 || b >= ${s.bits}) { triad_set_trap(ctx, 9, line, col, "invalid shift amount", file); return ${zero}; }`,
          `  ${W} ua = (${W})(${U})a;`,
          `  uint32_t sh = (uint32_t)b;`,
          `  ${W} r = (a < 0 && sh > 0u) ? ((ua >> sh) | (${allOnes} << (${s.bits}u - sh))) : (ua >> sh);`,
          `  return (${T})(${U})r;`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_ushr_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b < 0 || b >= ${s.bits}) { triad_set_trap(ctx, 9, line, col, "invalid shift amount", file); return ${zero}; }`,
          `  return (${T})(${U})((${W})(${U})a >> (uint32_t)b);`,
          `}`,
        );
      } else {
        out.push(
          `static inline TRIAD_UNUSED ${T} triad_div_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b == 0) { triad_set_trap(ctx, 7, line, col, "division by zero", file); return ${zero}; }`,
          `  return (${T})(a / b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_rem_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b == 0) { triad_set_trap(ctx, 7, line, col, "remainder by zero", file); return ${zero}; }`,
          `  return (${T})(a % b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_shl_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b >= ${s.bits}u) { triad_set_trap(ctx, 9, line, col, "invalid shift amount", file); return ${zero}; }`,
          `  return (${T})(${U})((${W})a << (uint32_t)b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_shr_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b >= ${s.bits}u) { triad_set_trap(ctx, 9, line, col, "invalid shift amount", file); return ${zero}; }`,
          `  return (${T})(${U})((${W})a >> (uint32_t)b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_ushr_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b >= ${s.bits}u) { triad_set_trap(ctx, 9, line, col, "invalid shift amount", file); return ${zero}; }`,
          `  return (${T})(${U})((${W})a >> (uint32_t)b);`,
          `}`,
        );
      }
      out.push("");
    }

    // Emit checked T003 cast helpers: float->int and int->int (zero -Wtype-limits warnings, exact IEEE-754 bounds!).
    out.push("/* ---- Checked numeric casts (T003) ---- */");
    const floatToIntBounds: readonly {
      readonly name: string;
      readonly cType: string;
      readonly cond: string;
      readonly zero: string;
    }[] = [
      { name: "i8", cType: "int8_t", cond: "d < -128.0 || d > 127.0", zero: "0" },
      { name: "i16", cType: "int16_t", cond: "d < -32768.0 || d > 32767.0", zero: "0" },
      { name: "i32", cType: "int32_t", cond: "d < -2147483648.0 || d > 2147483647.0", zero: "0" },
      { name: "i64", cType: "int64_t", cond: "d < -0x1p63 || d >= 0x1p63", zero: "0LL" },
      { name: "u8", cType: "uint8_t", cond: "d < 0.0 || d > 255.0", zero: "0u" },
      { name: "u16", cType: "uint16_t", cond: "d < 0.0 || d > 65535.0", zero: "0u" },
      { name: "u32", cType: "uint32_t", cond: "d < 0.0 || d > 4294967295.0", zero: "0u" },
      { name: "u64", cType: "uint64_t", cond: "d < 0.0 || d >= 0x1p64", zero: "0ULL" },
    ];
    for (const b of floatToIntBounds) {
      out.push(
        `static inline TRIAD_UNUSED ${b.cType} triad_cast_f64_to_${b.name}(TriadCtx *ctx, double d, int32_t line, int32_t col, const char *file) {`,
        `  if (!isfinite(d) || trunc(d) != d || ${b.cond}) { triad_set_trap(ctx, 3, line, col, "invalid numeric cast", file); return ${b.zero}; }`,
        `  return (${b.cType})d;`,
        `}`,
      );
    }
    out.push("");

    // Generic signed/unsigned int64 -> target integer checked casts (avoids O(N^2) helpers and zero -Wtype-limits!).
    const intRanges: Readonly<Record<string, { readonly min: bigint; readonly max: bigint; readonly cType: string; readonly zero: string }>> = {
      i8: { min: -128n, max: 127n, cType: "int8_t", zero: "0" },
      i16: { min: -32768n, max: 32767n, cType: "int16_t", zero: "0" },
      i32: { min: -2147483648n, max: 2147483647n, cType: "int32_t", zero: "0" },
      i64: { min: -9223372036854775808n, max: 9223372036854775807n, cType: "int64_t", zero: "0LL" },
      u8: { min: 0n, max: 255n, cType: "uint8_t", zero: "0u" },
      u16: { min: 0n, max: 65535n, cType: "uint16_t", zero: "0u" },
      u32: { min: 0n, max: 4294967295n, cType: "uint32_t", zero: "0u" },
      u64: { min: 0n, max: 18446744073709551615n, cType: "uint64_t", zero: "0ULL" },
    };
    const intTargets = ["i8", "i16", "i32", "i64", "u8", "u16", "u32", "u64"] as const;
    for (const dst of intTargets) {
      const dr = intRanges[dst]!;
      // From signed int64_t:
      const sChecks: string[] = [];
      if (dr.min > -9223372036854775808n) sChecks.push(`x < INT64_C(${dr.min})`);
      if (dr.max < 9223372036854775807n) sChecks.push(`x > INT64_C(${dr.max})`);
      out.push(
        `static inline TRIAD_UNUSED ${dr.cType} triad_cast_si64_to_${dst}(TriadCtx *ctx, int64_t x, int32_t line, int32_t col, const char *file) {`,
        `  (void)ctx; (void)line; (void)col; (void)file;`,
        ...(sChecks.length > 0
          ? [`  if (${sChecks.join(" || ")}) { triad_set_trap(ctx, 3, line, col, "invalid numeric cast", file); return ${dr.zero}; }`]
          : []),
        `  return (${dr.cType})x;`,
        `}`,
      );
      // From unsigned uint64_t:
      const uChecks: string[] = [];
      if (dr.max < 18446744073709551615n) uChecks.push(`x > UINT64_C(${dr.max})`);
      out.push(
        `static inline TRIAD_UNUSED ${dr.cType} triad_cast_ui64_to_${dst}(TriadCtx *ctx, uint64_t x, int32_t line, int32_t col, const char *file) {`,
        `  (void)ctx; (void)line; (void)col; (void)file;`,
        ...(uChecks.length > 0
          ? [`  if (${uChecks.join(" || ")}) { triad_set_trap(ctx, 3, line, col, "invalid numeric cast", file); return ${dr.zero}; }`]
          : []),
        `  return (${dr.cType})x;`,
        `}`,
      );
    }
    out.push("");
    return out.join("\n");
  }

  emitTypeDefsAndHelpers(): string {
    const out: string[] = ["/* ---- Registered C Types, Containers, and Drop Helpers ---- */"];

    // 1. Emit struct typedefs in topological order
    for (const lay of this.ordered) {
      const t = lay.ty;
      if (t.k === "arena") {
        out.push(
          "typedef struct {",
          "  uint8_t *buf;",
          "  uint32_t cap;",
          "  uint32_t offset;",
          "  uint32_t gen;",
          "  uint32_t id;",
          "} triad_arena;",
          "",
        );
      } else if (t.k === "arenaBuf") {
        out.push(
          "typedef struct {",
          "  uint32_t arena_id;",
          "  uint32_t offset;",
          "  uint32_t len;",
          "  uint32_t gen;",
          "} triad_arenabuf;",
          "",
        );
      } else if (t.k === "slice") {
        out.push(
          `typedef struct { ${this.cValType(t.elem)} *data; uint32_t len; } ${lay.cName};`,
          "",
        );
      } else if (t.k === "vec") {
        out.push(
          `typedef struct { ${this.cValType(t.elem)} *data; uint32_t len; uint32_t cap; } ${lay.cName};`,
          "",
        );
      } else if (t.k === "handle") {
        out.push(
          `typedef struct { uint32_t pool_id; uint32_t index; uint32_t gen; } ${lay.cName};`,
          "",
        );
      } else if (t.k === "pool") {
        out.push(
          "typedef struct {",
          "  void *buf;",
          `  ${this.cValType(t.elem)} *values;`,
          "  uint32_t *gens;",
          "  uint8_t *used;",
          "  uint32_t *free_stack;",
          "  uint32_t free_top;",
          "  uint32_t len;",
          "  uint32_t cap;",
          "  uint32_t id;",
          `} ${lay.cName};`,
          "",
        );
      } else if (t.k === "record") {
        out.push("typedef struct {");
        if (t.fields.length === 0) {
          out.push("  uint8_t _empty;");
        } else {
          for (const f of t.fields) {
            out.push(`  ${this.cValType(f.type)} ${cFieldName(f.name)};`);
          }
        }
        out.push(`} ${lay.cName};`, "");
      } else if (t.k === "option") {
        out.push(
          `typedef struct { bool some; ${this.cValType(t.inner)} val; } ${lay.cName};`,
          "",
        );
      } else if (t.k === "result") {
        // Tag 0 = uninit/moved, 1 = ok, 2 = err
        out.push(
          "typedef struct {",
          "  uint8_t tag;",
          "  union {",
          `    ${this.cValType(t.ok)} ok;`,
          `    ${this.cValType(t.err)} err;`,
          "  } u;",
          `} ${lay.cName};`,
          "",
        );
      } else if (t.k === "taggedUnion") {
        // Tag 0 = uninit/moved, 1..N = variant index + 1
        out.push("typedef struct {", "  uint32_t tag;", "  union {");
        if (t.variants.length === 0) {
          out.push("    uint8_t _empty;");
        } else {
          for (let i = 0; i < t.variants.length; i++) {
            const v: TaggedVariant = t.variants[i]!;
            out.push("    struct {");
            if (v.fields.length === 0) {
              out.push("      uint8_t _empty;");
            } else {
              for (const f of v.fields) {
                out.push(`      ${this.cValType(f.type)} ${cFieldName(f.name)};`);
              }
            }
            out.push(`    } v_${i};`);
          }
        }
        out.push("  } u;", `} ${lay.cName};`, "");
      }
    }

    // 2. Emit idempotent drop & alloc-count helpers for every owned layout (in topological order!)
    for (const lay of this.ordered) {
      if (!lay.owned) continue;
      this.emitDropAndCountHelpers(lay, out);
    }

    // 3. Emit container operation helpers
    for (const lay of this.ordered) {
      if (lay.ty.k === "slice") {
        this.emitSliceHelpers(lay, lay.ty, out);
      } else if (lay.ty.k === "vec") {
        this.emitVecHelpers(lay, lay.ty, out);
      } else if (lay.ty.k === "pool") {
        this.emitPoolHelpers(lay, lay.ty, out);
      } else if (lay.ty.k === "arena") {
        this.emitArenaBaseHelpers(out);
      }
    }

    for (const elem of this.arenaElemKeys.values()) {
      this.emitArenaElemHelpers(elem, out);
    }

    return out.join("\n");
  }

  private emitDropAndCountHelpers(lay: RegisteredLayout, out: string[]): void {
    const t = lay.ty;
    const T = lay.cName;
    const dropName = `triad_drop_${lay.id}`;
    const countName = `triad_count_allocs_${lay.id}`;

    if (t.k === "vec") {
      out.push(
        `static TRIAD_UNUSED void ${dropName}(TriadCtx *ctx, ${T} *v) {`,
        "  if (v->data) {",
        "    triad_free(v->data);",
        "    v->data = NULL;",
        "    v->len = 0u;",
        "    v->cap = 0u;",
        "    ctx->live_allocs--;",
        "  }",
        "}",
        `static TRIAD_UNUSED int64_t ${countName}(const ${T} *v) {`,
        "  return v->data ? 1 : 0;",
        "}",
        "",
      );
      return;
    }

    if (t.k === "pool") {
      out.push(
        `static TRIAD_UNUSED void ${dropName}(TriadCtx *ctx, ${T} *p) {`,
        "  if (p->buf) {",
        "    triad_free(p->buf);",
        `    *p = (${T}){0};`,
        "    ctx->live_allocs--;",
        "  }",
        "}",
        `static TRIAD_UNUSED int64_t ${countName}(const ${T} *p) {`,
        "  return p->buf ? 1 : 0;",
        "}",
        "",
      );
      return;
    }

    if (t.k === "arena") {
      out.push(
        `static TRIAD_UNUSED void ${dropName}(TriadCtx *ctx, triad_arena *a) {`,
        "  if (a->buf) {",
        "    triad_free(a->buf);",
        "    *a = (triad_arena){0};",
        "    ctx->live_allocs--;",
        "  }",
        "}",
        `static TRIAD_UNUSED int64_t ${countName}(const triad_arena *a) {`,
        "  return a->buf ? 1 : 0;",
        "}",
        "",
      );
      return;
    }

    if (t.k === "record") {
      const ownedFields: readonly StrictField[] = t.fields.filter((f) => isOwnedStrictType(f.type));
      out.push(`static TRIAD_UNUSED void ${dropName}(TriadCtx *ctx, ${T} *v) {`, "  (void)ctx;");
      for (let i = ownedFields.length - 1; i >= 0; i--) {
        const f = ownedFields[i]!;
        out.push(`  ${this.dropFnName(f.type)!}(ctx, &v->${cFieldName(f.name)});`);
      }
      out.push("  memset(v, 0, sizeof(*v));", "}");
      out.push(`static TRIAD_UNUSED int64_t ${countName}(const ${T} *v) {`, "  (void)v;", "  int64_t n = 0;");
      for (const f of ownedFields) {
        out.push(`  n += ${this.countAllocsFnName(f.type)!}(&v->${cFieldName(f.name)});`);
      }
      out.push("  return n;", "}", "");
      return;
    }

    if (t.k === "option") {
      const innerDrop = this.dropFnName(t.inner)!;
      const innerCount = this.countAllocsFnName(t.inner)!;
      out.push(
        `static TRIAD_UNUSED void ${dropName}(TriadCtx *ctx, ${T} *v) {`,
        "  if (v->some) {",
        `    ${innerDrop}(ctx, &v->val);`,
        "    memset(v, 0, sizeof(*v));",
        "  }",
        "}",
        `static TRIAD_UNUSED int64_t ${countName}(const ${T} *v) {`,
        `  return v->some ? ${innerCount}(&v->val) : 0;`,
        "}",
        "",
      );
      return;
    }

    if (t.k === "result") {
      const okDrop = this.dropFnName(t.ok);
      const errDrop = this.dropFnName(t.err);
      const okCount = this.countAllocsFnName(t.ok);
      const errCount = this.countAllocsFnName(t.err);
      out.push(`static TRIAD_UNUSED void ${dropName}(TriadCtx *ctx, ${T} *v) {`, "  (void)ctx;");
      if (okDrop) out.push(`  if (v->tag == 1u) { ${okDrop}(ctx, &v->u.ok); }`);
      if (errDrop) out.push(`  if (v->tag == 2u) { ${errDrop}(ctx, &v->u.err); }`);
      out.push("  memset(v, 0, sizeof(*v));", "}");
      out.push(`static TRIAD_UNUSED int64_t ${countName}(const ${T} *v) {`, "  (void)v;");
      if (okCount) out.push(`  if (v->tag == 1u) return ${okCount}(&v->u.ok);`);
      if (errCount) out.push(`  if (v->tag == 2u) return ${errCount}(&v->u.err);`);
      out.push("  return 0;", "}", "");
      return;
    }

    if (t.k === "taggedUnion") {
      out.push(`static TRIAD_UNUSED void ${dropName}(TriadCtx *ctx, ${T} *v) {`, "  (void)ctx;");
      out.push("  switch (v->tag) {");
      for (let i = 0; i < t.variants.length; i++) {
        const ownedFields = t.variants[i]!.fields.filter((f) => isOwnedStrictType(f.type));
        if (ownedFields.length === 0) continue;
        out.push(`    case ${i + 1}u:`);
        for (let j = ownedFields.length - 1; j >= 0; j--) {
          const f = ownedFields[j]!;
          out.push(`      ${this.dropFnName(f.type)!}(ctx, &v->u.v_${i}.${cFieldName(f.name)});`);
        }
        out.push("      break;");
      }
      out.push("    default: break;", "  }", "  memset(v, 0, sizeof(*v));", "}");
      out.push(`static TRIAD_UNUSED int64_t ${countName}(const ${T} *v) {`, "  (void)v;", "  int64_t n = 0;");
      out.push("  switch (v->tag) {");
      for (let i = 0; i < t.variants.length; i++) {
        const ownedFields = t.variants[i]!.fields.filter((f) => isOwnedStrictType(f.type));
        if (ownedFields.length === 0) continue;
        out.push(`    case ${i + 1}u:`);
        for (const f of ownedFields) {
          out.push(`      n += ${this.countAllocsFnName(f.type)!}(&v->u.v_${i}.${cFieldName(f.name)});`);
        }
        out.push("      break;");
      }
      out.push("    default: break;", "  }", "  return n;", "}", "");
    }
  }

  private emitSliceHelpers(
    lay: RegisteredLayout,
    ty: Extract<StrictType, { readonly k: "slice" }>,
    out: string[],
  ): void {
    const S = lay.cName;
    const E = this.cValType(ty.elem);
    const ez = this.cZeroInit(ty.elem);
    const pfx = `triad_slice_${lay.id}`;
    out.push(
      `static TRIAD_UNUSED ${E} ${pfx}_get(TriadCtx *ctx, ${S} s, uint32_t i, bool checked, int32_t line, int32_t col, const char *file) {`,
      `  if (checked && i >= s.len) { triad_set_trap(ctx, 2, line, col, "index out of bounds", file); return ${ez}; }`,
      "  return s.data[i];",
      "}",
      `static TRIAD_UNUSED void ${pfx}_set(TriadCtx *ctx, ${S} s, uint32_t i, ${E} val, bool checked, int32_t line, int32_t col, const char *file) {`,
      `  if (checked && i >= s.len) { triad_set_trap(ctx, 2, line, col, "index out of bounds", file); return; }`,
      "  s.data[i] = val;",
      "}",
      `static TRIAD_UNUSED void ${pfx}_fill(${S} s, ${E} val) {`,
      "  for (uint32_t i = 0u; i < s.len; i++) s.data[i] = val;",
      "}",
      `static TRIAD_UNUSED ${S} ${pfx}_borrow(TriadCtx *ctx, ${S} s, uint32_t start, uint32_t end, bool checked, int32_t line, int32_t col, const char *file) {`,
      `  if (checked && (start > end || end > s.len)) { triad_set_trap(ctx, 2, line, col, "slice range out of bounds", file); return (${S}){ NULL, 0u }; }`,
      `  ${E} *base = (s.data && start > 0u) ? (s.data + start) : s.data;`,
      `  return (${S}){ base, end - start };`,
      "}",
      "",
    );
  }

  private emitVecHelpers(
    lay: RegisteredLayout,
    ty: Extract<StrictType, { readonly k: "vec" }>,
    out: string[],
  ): void {
    const V = lay.cName;
    const S = this.cValType(sliceT(ty.elem));
    const O = this.cValType(optionT(ty.elem, "undefined"));
    const E = this.cValType(ty.elem);
    const pfx = `triad_vec_${lay.id}`;
    out.push(
      `static TRIAD_UNUSED ${V} ${pfx}_create(TriadCtx *ctx, uint32_t cap, int32_t line, int32_t col, const char *file) {`,
      "  uint32_t init_cap = cap < 4u ? 4u : cap;",
      `  if ((uint64_t)init_cap * (uint64_t)sizeof(${E}) >= 4294967296ULL) {`,
      `    triad_set_trap(ctx, 6, line, col, "allocation size overflow", file);`,
      `    return (${V}){ NULL, 0u, 0u };`,
      "  }",
      `  ${E} *p = (${E} *)triad_malloc((size_t)init_cap * sizeof(${E}));`,
      `  if (!p) { triad_set_trap(ctx, 6, line, col, "out of memory", file); return (${V}){ NULL, 0u, 0u }; }`,
      "  ctx->live_allocs++;",
      `  return (${V}){ p, 0u, init_cap };`,
      "}",
      `static TRIAD_UNUSED ${V} ${pfx}_filled(TriadCtx *ctx, uint32_t len, ${E} val, int32_t line, int32_t col, const char *file) {`,
      `  ${V} v = ${pfx}_create(ctx, len, line, col, file);`,
      "  if (ctx->trap_code) return v;",
      "  for (uint32_t i = 0u; i < len; i++) v.data[i] = val;",
      "  v.len = len;",
      "  return v;",
      "}",
      `static TRIAD_UNUSED void ${pfx}_push(TriadCtx *ctx, ${V} *v, ${E} val, int32_t line, int32_t col, const char *file) {`,
      "  if (v->len >= v->cap) {",
      "    uint64_t next64 = v->cap ? (uint64_t)v->cap * 2ULL : 4ULL;",
      `    if (next64 > UINT32_MAX || next64 * (uint64_t)sizeof(${E}) >= 4294967296ULL) {`,
      `      triad_set_trap(ctx, 6, line, col, "allocation size overflow", file); return;`,
      "    }",
      "    uint32_t next_cap = (uint32_t)next64;",
      `    ${E} *np = (${E} *)triad_realloc(v->data, (size_t)next_cap * sizeof(${E}));`,
      `    if (!np) { triad_set_trap(ctx, 6, line, col, "out of memory", file); return; }`,
      "    v->data = np;",
      "    v->cap = next_cap;",
      "  }",
      "  v->data[v->len++] = val;",
      "}",
      `static TRIAD_UNUSED ${O} ${pfx}_pop(${V} *v) {`,
      `  if (v->len == 0u) return (${O}){0};`,
      "  v->len--;",
      `  ${O} r = {0};`,
      "  r.some = true;",
      "  r.val = v->data[v->len];",
      "  return r;",
      "}",
      `static TRIAD_UNUSED void ${pfx}_clear(${V} *v) { v->len = 0u; }`,
      `static inline TRIAD_UNUSED ${S} ${pfx}_as_slice(const ${V} *v) { return (${S}){ v->data, v->len }; }`,
      "",
    );
  }

  private emitPoolHelpers(
    lay: RegisteredLayout,
    ty: Extract<StrictType, { readonly k: "pool" }>,
    out: string[],
  ): void {
    const P = lay.cName;
    const E = this.cValType(ty.elem);
    const ez = this.cZeroInit(ty.elem);
    const H = this.cValType(handleT(ty.elem));
    const OH = this.cValType(optionT(handleT(ty.elem), "undefined"));
    const pfx = `triad_pool_${lay.id}`;
    out.push(
      `static TRIAD_UNUSED ${P} ${pfx}_create(TriadCtx *ctx, uint32_t cap, int32_t line, int32_t col, const char *file) {`,
      "  if (ctx->next_container_id == UINT32_MAX) {",
      `    triad_set_trap(ctx, 6, line, col, "container id overflow", file);`,
      `    return (${P}){0};`,
      "  }",
      `  uint64_t val_bytes = (uint64_t)cap * (uint64_t)sizeof(${E});`,
      "  uint64_t align_u32 = (uint64_t)_Alignof(uint32_t);",
      "  uint64_t off_gens = (val_bytes + align_u32 - 1ULL) & ~(align_u32 - 1ULL);",
      "  uint64_t off_free = off_gens + (uint64_t)cap * (uint64_t)sizeof(uint32_t);",
      "  uint64_t off_used = off_free + (uint64_t)cap * (uint64_t)sizeof(uint32_t);",
      "  uint64_t total = off_used + (uint64_t)cap;",
      "  if (total < off_used || total >= 4294967296ULL) {",
      `    triad_set_trap(ctx, 6, line, col, "allocation size overflow", file);`,
      `    return (${P}){0};`,
      "  }",
      "  size_t alloc_sz = total == 0ULL ? 1u : (size_t)total;",
      "  uint8_t *raw = (uint8_t *)triad_malloc(alloc_sz);",
      `  if (!raw) { triad_set_trap(ctx, 6, line, col, "out of memory", file); return (${P}){0}; }`,
      `  ${P} p = {0};`,
      "  p.buf = raw;",
      "  p.cap = cap;",
      "  p.id = ++ctx->next_container_id;",
      "  if (cap > 0u) {",
      `    p.values = (${E} *)(void *)raw;`,
      "    p.gens = (uint32_t *)(void *)(raw + off_gens);",
      "    p.free_stack = (uint32_t *)(void *)(raw + off_free);",
      "    p.used = raw + off_used;",
      "    memset(p.used, 0, (size_t)cap);",
      "    for (uint32_t i = 0u; i < cap; i++) {",
      "      p.gens[i] = 1u;",
      "      p.free_stack[i] = cap - 1u - i;",
      "    }",
      "    p.free_top = cap;",
      "  }",
      "  ctx->live_allocs++;",
      "  return p;",
      "}",
      `static TRIAD_UNUSED bool ${pfx}_has(const ${P} *p, ${H} h) {`,
      "  return p->buf != NULL && h.pool_id == p->id && h.index < p->cap && p->used[h.index] != 0u && p->gens[h.index] == h.gen;",
      "}",
      `static TRIAD_UNUSED ${OH} ${pfx}_insert(${P} *p, ${E} val) {`,
      `  if (p->free_top == 0u) return (${OH}){0};`,
      "  uint32_t idx = p->free_stack[--p->free_top];",
      "  p->values[idx] = val;",
      "  p->used[idx] = 1u;",
      "  p->len++;",
      `  ${OH} r = {0};`,
      "  r.some = true;",
      `  r.val = (${H}){ p->id, idx, p->gens[idx] };`,
      "  return r;",
      "}",
      `static TRIAD_UNUSED ${E} ${pfx}_get(TriadCtx *ctx, const ${P} *p, ${H} h, int32_t line, int32_t col, const char *file) {`,
      `  if (!${pfx}_has(p, h)) { triad_set_trap(ctx, 11, line, col, "invalid Pool handle", file); return ${ez}; }`,
      "  return p->values[h.index];",
      "}",
      `static TRIAD_UNUSED void ${pfx}_set(TriadCtx *ctx, ${P} *p, ${H} h, ${E} val, int32_t line, int32_t col, const char *file) {`,
      `  if (!${pfx}_has(p, h)) { triad_set_trap(ctx, 11, line, col, "invalid Pool handle", file); return; }`,
      "  p->values[h.index] = val;",
      "}",
      `static TRIAD_UNUSED ${E} ${pfx}_remove(TriadCtx *ctx, ${P} *p, ${H} h, int32_t line, int32_t col, const char *file) {`,
      `  if (!${pfx}_has(p, h)) { triad_set_trap(ctx, 11, line, col, "invalid Pool handle", file); return ${ez}; }`,
      `  ${E} val = p->values[h.index];`,
      "  p->used[h.index] = 0u;",
      "  p->len--;",
      "  if (p->gens[h.index] < UINT32_MAX) {",
      "    p->gens[h.index]++;",
      "    p->free_stack[p->free_top++] = h.index;",
      "  }",
      "  return val;",
      "}",
      "",
    );
  }

  private emitArenaBaseHelpers(out: string[]): void {
    out.push(
      "static TRIAD_UNUSED triad_arena triad_arena_create(TriadCtx *ctx, uint32_t bytes, int32_t line, int32_t col, const char *file) {",
      "  if (ctx->next_container_id == UINT32_MAX) {",
      '    triad_set_trap(ctx, 6, line, col, "container id overflow", file);',
      "    return (triad_arena){0};",
      "  }",
      "  size_t alloc_sz = bytes == 0u ? 1u : (size_t)bytes;",
      "  uint8_t *p = (uint8_t *)triad_malloc(alloc_sz);",
      '  if (!p) { triad_set_trap(ctx, 6, line, col, "out of memory", file); return (triad_arena){0}; }',
      "  ctx->live_allocs++;",
      "  return (triad_arena){ p, bytes, 0u, 1u, ++ctx->next_container_id };",
      "}",
      "static TRIAD_UNUSED void triad_arena_reset(triad_arena *a) {",
      "  a->offset = 0u;",
      "  a->gen++;",
      "  if (a->gen == 0u) a->gen = 1u;",
      "}",
      "",
    );
  }

  private emitArenaElemHelpers(elem: StrictType, out: string[]): void {
    const E = this.cValType(elem);
    const S = this.cValType(sliceT(elem));
    const OB = this.cValType(optionT(arenaBufT(elem), "undefined"));
    const allocFn = this.arenaAllocFnName(elem);
    const viewFn = this.arenaViewFnName(elem);
    out.push(
      `static TRIAD_UNUSED ${OB} ${allocFn}(triad_arena *a, uint32_t len, ${E} init) {`,
      `  uint64_t align = (uint64_t)_Alignof(${E});`,
      "  uint64_t aligned = ((uint64_t)a->offset + align - 1ULL) & ~(align - 1ULL);",
      `  uint64_t need = (uint64_t)len * (uint64_t)sizeof(${E});`,
      "  uint64_t end = aligned + need;",
      `  if (end < aligned || end > (uint64_t)a->cap) return (${OB}){0};`,
      "  if (len > 0u) {",
      `    ${E} *dst = (${E} *)(void *)(a->buf + aligned);`,
      "    for (uint32_t i = 0u; i < len; i++) dst[i] = init;",
      "  }",
      "  a->offset = (uint32_t)end;",
      `  ${OB} r = {0};`,
      "  r.some = true;",
      "  r.val = (triad_arenabuf){ a->id, (uint32_t)aligned, len, a->gen };",
      "  return r;",
      "}",
      `static TRIAD_UNUSED ${S} ${viewFn}(TriadCtx *ctx, const triad_arena *a, triad_arenabuf buf, int32_t line, int32_t col, const char *file) {`,
      "  if (!a->buf || buf.arena_id != a->id || buf.gen != a->gen) {",
      `    triad_set_trap(ctx, 12, line, col, "invalid ArenaBuf", file);`,
      `    return (${S}){ NULL, 0u };`,
      "  }",
      `  uint64_t end = (uint64_t)buf.offset + (uint64_t)buf.len * (uint64_t)sizeof(${E});`,
      `  if (end < (uint64_t)buf.offset || end > (uint64_t)a->offset || (buf.offset % (uint32_t)_Alignof(${E})) != 0u) {`,
      `    triad_set_trap(ctx, 12, line, col, "invalid ArenaBuf", file);`,
      `    return (${S}){ NULL, 0u };`,
      "  }",
      `  ${E} *ptr = buf.len > 0u ? (${E} *)(void *)(a->buf + buf.offset) : NULL;`,
      `  return (${S}){ ptr, buf.len };`,
      "}",
      "",
    );
  }
}

/** Normalizes `usize` -> `u32` for integer helper lookup. */
export function canonicalIntHelperName(name: NumType): string {
  return name === "usize" ? "u32" : name;
}

/** Helper metadata for checked integer casts from `from` -> `to`. */
export function emitCheckedCastCall(
  from: NumType,
  to: NumType,
  valExpr: string,
  line: number,
  col: number,
): { readonly expr: string; readonly fallible: boolean } {
  if (from === to || (from === "usize" && to === "u32") || (from === "u32" && to === "usize")) {
    return { expr: valExpr, fallible: false };
  }
  if (isFloatNum(to)) {
    return { expr: `((${cNumType(to)})(${valExpr}))`, fallible: false };
  }
  const dst = canonicalIntHelperName(to);
  if (isFloatNum(from)) {
    return {
      expr: `triad_cast_f64_to_${dst}(ctx, (double)(${valExpr}), ${line}, ${col}, __triad_file)`,
      fallible: true,
    };
  }
  if (isSignedIntNum(from)) {
    return {
      expr: `triad_cast_si64_to_${dst}(ctx, (int64_t)(${valExpr}), ${line}, ${col}, __triad_file)`,
      fallible: true,
    };
  }
  return {
    expr: `triad_cast_ui64_to_${dst}(ctx, (uint64_t)(${valExpr}), ${line}, ${col}, __triad_file)`,
    fallible: true,
  };
}

export { NUM_TYPES };
