// Stage 2C-1: Production freestanding Wasm C11 wrapper emitter + ABI schema builder on top of pure C11 core (`emit-c-core.ts`).
// Uses a 32-bin segregated free-list coalescing allocator (adapted from szigyr `sz_wasm_rt.h` with uint64_t wraparound-safe math),
// explicit `import_module("env")` imports (zero `--allow-undefined`), and C-computed `sizeof`/`offsetof` metadata for exact wasm32 ABI parity.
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
  cLayoutKey,
  type RegisteredLayout,
} from "./emit-c-types.ts";
import { emitCCoreBundle, registerModuleTypes } from "./emit-c-core.ts";

export type WasmHandleKind = "vec" | "slice" | "pool" | "arena" | "ownedStruct";

export type WasmLayoutMetaSpec =
  | {
      readonly k: "handle";
      readonly sizeIdx: number;
      readonly poolIdIdx: number;
      readonly indexIdx: number;
      readonly genIdx: number;
    }
  | {
      readonly k: "arenaBuf";
      readonly sizeIdx: number;
      readonly arenaIdIdx: number;
      readonly offsetIdx: number;
      readonly lenIdx: number;
      readonly genIdx: number;
    }
  | {
      readonly k: "slice";
      readonly sizeIdx: number;
      readonly dataIdx: number;
      readonly lenIdx: number;
      readonly elemSizeIdx: number;
      readonly vecLayoutId: number;
    }
  | {
      readonly k: "vec";
      readonly sizeIdx: number;
      readonly dataIdx: number;
      readonly lenIdx: number;
      readonly capIdx: number;
      readonly elemSizeIdx: number;
    }
  | {
      readonly k: "pool";
      readonly sizeIdx: number;
      readonly bufIdx: number;
      readonly lenIdx: number;
      readonly capIdx: number;
    }
  | {
      readonly k: "arena";
      readonly sizeIdx: number;
      readonly bufIdx: number;
      readonly capIdx: number;
      readonly offsetIdx: number;
    }
  | {
      readonly k: "record";
      readonly sizeIdx: number;
      readonly fieldOffsetIdxs: readonly number[];
    }
  | {
      readonly k: "option";
      readonly sizeIdx: number;
      readonly someIdx: number;
      readonly valIdx: number;
    }
  | {
      readonly k: "result";
      readonly sizeIdx: number;
      readonly tagIdx: number;
      readonly okIdx: number;
      readonly errIdx: number;
    }
  | {
      readonly k: "taggedUnion";
      readonly sizeIdx: number;
      readonly tagIdx: number;
      readonly variantFieldOffsetIdxs: readonly (readonly number[])[];
    };

export interface WasmHandleClassSchema {
  readonly classId: number;
  readonly key: string;
  readonly kind: WasmHandleKind;
  readonly layoutId: number;
  readonly ty: StrictType;
  readonly label: string;
  readonly payloadSizeIdx: number;
  readonly compatTargets: readonly number[];
  readonly mutCompatTargets: readonly number[];
  readonly hasMutableOwnedField: boolean;
  readonly containsVec: boolean;
  readonly sliceClassId?: number;
  readonly vecLayoutId?: number;
  readonly elemSizeIdx?: number;
  readonly optElemSizeIdx?: number;
  readonly handleSizeIdx?: number;
  readonly optHandleSizeIdx?: number;
  readonly isOptionElem?: boolean;
}

export interface WasmFnParamSchema {
  readonly ty: StrictType;
  readonly mode: "value" | "ref" | "mut";
  readonly offsetIdx: number;
}

export interface WasmFnSchema {
  readonly index: number;
  readonly name: string;
  readonly exportName: string;
  readonly params: readonly WasmFnParamSchema[];
  readonly argsSizeIdx: number;
  readonly ret: StrictType;
  readonly retSizeIdx: number;
}

export interface WasmModuleSchema {
  readonly metaLen: number;
  readonly layoutIdByKey: Readonly<Record<string, number>>;
  readonly layouts: Readonly<Record<number, WasmLayoutMetaSpec>>;
  readonly handleClassIdByKey: Readonly<Record<string, number>>;
  readonly handleClasses: readonly WasmHandleClassSchema[];
  readonly fns: readonly WasmFnSchema[];
  readonly hasArena: boolean;
}

export interface EmittedWasmBundle {
  readonly code: string;
  readonly schema: WasmModuleSchema;
}

interface HandleClassBuild {
  readonly classId: number;
  readonly key: string;
  readonly kind: WasmHandleKind;
  readonly ty: StrictType;
  readonly layoutId: number;
  readonly cTypeName: string;
  readonly label: string;
  sliceClassId?: number;
}

class WasmSchemaBuilder {
  readonly core: CTypeRegistry;
  private readonly handleByKey = new Map<string, HandleClassBuild>();
  readonly handleClasses: HandleClassBuild[] = [];
  readonly metaExprs: string[] = [];

  constructor(core: CTypeRegistry) {
    this.core = core;
  }

  addMeta(cExpr: string): number {
    const idx = this.metaExprs.length;
    this.metaExprs.push(cExpr);
    return idx;
  }

  registerBoundaryType(t: StrictType): void {
    this.core.register(t);
    switch (t.k) {
      case "ref":
      case "mut":
        this.registerHandleClass(t.inner);
        if (t.inner.k === "slice") {
          this.registerHandleClass(vecT(t.inner.elem));
        }
        return;
      case "vec":
      case "slice":
      case "pool":
      case "arena":
        this.registerHandleClass(t);
        return;
      case "record":
        if (t.ownedStruct) {
          this.registerHandleClass(t);
        } else {
          for (const f of t.fields) this.registerBoundaryType(f.type);
        }
        return;
      case "option":
        this.registerBoundaryType(t.inner);
        return;
      case "result":
        if (t.ok.k !== "never") this.registerBoundaryType(t.ok);
        if (t.err.k !== "never") this.registerBoundaryType(t.err);
        return;
      case "taggedUnion":
        for (const v of t.variants) {
          for (const f of v.fields) this.registerBoundaryType(f.type);
        }
        return;
      default:
        return;
    }
  }

  registerHandleClass(t: StrictType): HandleClassBuild {
    const u = unwrapBorrow(t);
    const key = canonicalStrictTypeKey(u);
    const existing = this.handleByKey.get(key);
    if (existing) return existing;

    this.core.register(u);
    if (u.k === "slice") {
      this.core.register(vecT(u.elem));
    }

    const lay = this.core.layoutOf(u);
    if (!lay) throw new Error(`emit-c-wasm: missing core layout for handle '${key}'`);

    let kind: WasmHandleKind;
    let label: string;
    if (u.k === "vec") {
      kind = "vec";
      label = "TriadVec";
    } else if (u.k === "slice") {
      kind = "slice";
      label = "TriadSlice";
    } else if (u.k === "pool") {
      kind = "pool";
      label = "TriadPool";
    } else if (u.k === "arena") {
      kind = "arena";
      label = "TriadArena";
    } else if (u.k === "record" && u.ownedStruct) {
      kind = "ownedStruct";
      label = "TriadOwnedStruct";
    } else {
      throw new Error(`emit-c-wasm: unsupported handle type '${u.k}'`);
    }

    const spec: HandleClassBuild = {
      classId: this.handleClasses.length,
      key,
      kind,
      ty: u,
      layoutId: lay.id,
      cTypeName: lay.cName,
      label,
    };
    this.handleByKey.set(key, spec);
    this.handleClasses.push(spec);

    if (u.k === "vec") {
      const sl = this.registerHandleClass(sliceT(u.elem));
      spec.sliceClassId = sl.classId;
      this.registerBoundaryType(u.elem);
      this.registerBoundaryType(optionT(u.elem, "undefined"));
    } else if (u.k === "slice") {
      this.registerBoundaryType(u.elem);
    } else if (u.k === "pool") {
      this.registerBoundaryType(u.elem);
      this.registerBoundaryType(handleT(u.elem));
      this.registerBoundaryType(optionT(handleT(u.elem), "undefined"));
    } else if (u.k === "record" && u.ownedStruct) {
      for (const f of u.fields) {
        if (isOwnedStrictType(f.type)) {
          this.registerHandleClass(f.type);
        } else {
          this.registerBoundaryType(f.type);
        }
      }
    }

    return spec;
  }
}

function isHandleClassCompat(
  src: HandleClassBuild,
  dst: HandleClassBuild,
  forMut = false,
): boolean {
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

function emitWasmFreestandingPreamble(): string {
  return [
    "/* Generated by TriadScript Freestanding Wasm C11 Emitter (Stage 2C-1). Zero libc / WASI. */",
    "#define TRIAD_FREESTANDING 1",
    "#include <stdbool.h>",
    "#include <stddef.h>",
    "#include <stdint.h>",
    "#include <limits.h>",
    "",
    '#define TRIAD_IMP(name) __attribute__((import_module("env"), import_name(#name)))',
    "#define TRIAD_EXP(name) __attribute__((export_name(#name)))",
    "#if defined(__clang__)",
    '#define TRIAD_NO_BUILTIN __attribute__((no_builtin("memcpy", "memmove", "memset")))',
    "#else",
    "#define TRIAD_NO_BUILTIN",
    "#endif",
    "",
    "#define NAN (__builtin_nanf(\"\"))",
    "#define INFINITY (__builtin_inff())",
    "#define isnan(x) __builtin_isnan(x)",
    "#define isinf(x) __builtin_isinf(x)",
    "#define isfinite(x) __builtin_isfinite(x)",
    "#define signbit(x) __builtin_signbit(x)",
    "#define fabs(x) __builtin_fabs(x)",
    "#define sqrt(x) __builtin_sqrt(x)",
    "#define floor(x) __builtin_floor(x)",
    "#define ceil(x) __builtin_ceil(x)",
    "#define trunc(x) __builtin_trunc(x)",
    "",
    "TRIAD_IMP(triad_fmod) double triad_host_fmod(double a, double b);",
    "static inline __attribute__((unused)) double fmod(double a, double b) { return triad_host_fmod(a, b); }",
    "static inline __attribute__((unused)) float fmodf(float a, float b) { return (float)triad_host_fmod((double)a, (double)b); }",
    "",
    "/* Freestanding memory ops in case clang lowers struct copies or zero-init to libc calls. */",
    "TRIAD_NO_BUILTIN void *memcpy(void *dst, const void *src, size_t n) {",
    "  uint8_t *d = (uint8_t *)dst; const uint8_t *s = (const uint8_t *)src;",
    "  for (size_t i = 0u; i < n; i++) d[i] = s[i];",
    "  return dst;",
    "}",
    "TRIAD_NO_BUILTIN void *memmove(void *dst, const void *src, size_t n) {",
    "  uint8_t *d = (uint8_t *)dst; const uint8_t *s = (const uint8_t *)src;",
    "  if (d < s) for (size_t i = 0u; i < n; i++) d[i] = s[i];",
    "  else if (d > s) for (size_t i = n; i > 0u; i--) d[i - 1u] = s[i - 1u];",
    "  return dst;",
    "}",
    "TRIAD_NO_BUILTIN void *memset(void *dst, int c, size_t n) {",
    "  uint8_t *d = (uint8_t *)dst; uint8_t v = (uint8_t)c;",
    "  for (size_t i = 0u; i < n; i++) d[i] = v;",
    "  return dst;",
    "}",
    "",
    "/* ---- 32-bin segregated free-list coalescing allocator (16-byte aligned, uint64_t wraparound-safe) ---- */",
    "extern uint8_t __heap_base;",
    "",
    "typedef struct triad_blk {",
    "  uint32_t size;",
    "  uint32_t free;",
    "  struct triad_blk *prev;",
    "  struct triad_blk *next;",
    "} triad_blk;",
    '_Static_assert(sizeof(triad_blk) == 16, "triad_blk must be 16 bytes");',
    "",
    "typedef struct {",
    "  triad_blk *fprev;",
    "  triad_blk *fnext;",
    "} triad_fnode;",
    '_Static_assert(sizeof(triad_fnode) <= 16, "triad_fnode must fit in minimum 16-byte payload");',
    '_Static_assert(_Alignof(triad_fnode) <= 16, "triad_fnode alignment must not exceed 16");',
    "",
    "static uint8_t *triad_heap_cur = NULL;",
    "static triad_blk *triad_heap_tail = NULL;",
    "static triad_blk *triad_free_bins[32];",
    "static uint32_t triad_free_mask = 0u;",
    "",
    "static inline triad_fnode *triad_fn(triad_blk *b) { return (triad_fnode *)(void *)(b + 1); }",
    "",
    "static inline uint32_t triad_bin(uint32_t s) {",
    "  return s <= 112u ? (s >> 4) - 1u : 31u - (uint32_t)__builtin_clz(s);",
    "}",
    "",
    "static void triad_free_add(triad_blk *b) {",
    "  uint32_t k = triad_bin(b->size);",
    "  triad_blk *head = triad_free_bins[k];",
    "  triad_fnode *n = triad_fn(b);",
    "  n->fprev = NULL;",
    "  n->fnext = head;",
    "  if (head) triad_fn(head)->fprev = b;",
    "  triad_free_bins[k] = b;",
    "  triad_free_mask |= 1u << k;",
    "}",
    "",
    "static void triad_free_del(triad_blk *b) {",
    "  uint32_t k = triad_bin(b->size);",
    "  triad_fnode *n = triad_fn(b);",
    "  if (n->fprev) triad_fn(n->fprev)->fnext = n->fnext;",
    "  else triad_free_bins[k] = n->fnext;",
    "  if (n->fnext) triad_fn(n->fnext)->fprev = n->fprev;",
    "  if (!triad_free_bins[k]) triad_free_mask &= ~(1u << k);",
    "}",
    "",
    "static void triad_heap_init(void) {",
    "  if (triad_heap_cur) return;",
    "  uint64_t b = ((uint64_t)(uintptr_t)&__heap_base + 15ULL) & ~15ULL;",
    "  if (b > (uint64_t)UINT32_MAX) return;",
    "  uint64_t have = (uint64_t)__builtin_wasm_memory_size(0) * 65536ULL;",
    "  if (b > have) {",
    "    uint64_t need = ((b - have) + 65535ULL) >> 16;",
    "    if (need > (uint64_t)SIZE_MAX || __builtin_wasm_memory_grow(0, (size_t)need) == (size_t)-1) return;",
    "  }",
    "  triad_heap_cur = (uint8_t *)(uintptr_t)b;",
    "}",
    "",
    "static __attribute__((unused)) void *triad_malloc(size_t n) {",
    "  triad_heap_init();",
    "  if (!triad_heap_cur) return NULL;",
    "  uint64_t req64 = n == 0u ? 16ULL : (((uint64_t)n + 15ULL) & ~15ULL);",
    "  if (req64 > (uint64_t)UINT32_MAX - 16ULL) return NULL;",
    "  uint32_t req = (uint32_t)req64;",
    "  uint32_t k = triad_bin(req);",
    "  triad_blk *b = NULL;",
    "  if (triad_free_mask & (1u << k)) {",
    "    if (k < 7u) {",
    "      b = triad_free_bins[k];",
    "    } else {",
    "      /* shortcut: scans at most 16 blocks in the same non-exact size bin before checking a larger bin; upgrade to TLSF sub-bins if fragmentation matters. */",
    "      uint32_t lim = 16u;",
    "      for (triad_blk *c = triad_free_bins[k]; c && lim; c = triad_fn(c)->fnext, lim--) {",
    "        if (c->size >= req) { b = c; break; }",
    "      }",
    "    }",
    "  }",
    "  if (!b && k < 31u) {",
    "    uint32_t hi = triad_free_mask & (~0u << (k + 1u));",
    "    if (hi) b = triad_free_bins[(uint32_t)__builtin_ctz(hi)];",
    "  }",
    "  if (b) {",
    "    triad_free_del(b);",
    "    if (b->size - req >= 32u) {",
    "      triad_blk *rem = (triad_blk *)(void *)((uint8_t *)(b + 1) + req);",
    "      rem->size = b->size - req - 16u;",
    "      rem->free = 1u;",
    "      rem->prev = b;",
    "      rem->next = b->next;",
    "      if (b->next) b->next->prev = rem; else triad_heap_tail = rem;",
    "      b->next = rem;",
    "      b->size = req;",
    "      triad_free_add(rem);",
    "    }",
    "    b->free = 0u;",
    "    return (void *)(b + 1);",
    "  }",
    "  uint64_t total = (uint64_t)(uintptr_t)triad_heap_cur + 16ULL + (uint64_t)req;",
    "  if (total > (uint64_t)UINT32_MAX) return NULL;",
    "  uint64_t have = (uint64_t)__builtin_wasm_memory_size(0) * 65536ULL;",
    "  if (total > have) {",
    "    uint64_t need = ((total - have) + 65535ULL) >> 16;",
    "    if (need > (uint64_t)SIZE_MAX || __builtin_wasm_memory_grow(0, (size_t)need) == (size_t)-1) return NULL;",
    "  }",
    "  b = (triad_blk *)(void *)triad_heap_cur;",
    "  triad_heap_cur = (uint8_t *)(uintptr_t)total;",
    "  b->size = req;",
    "  b->free = 0u;",
    "  b->prev = triad_heap_tail;",
    "  b->next = NULL;",
    "  if (triad_heap_tail) triad_heap_tail->next = b;",
    "  triad_heap_tail = b;",
    "  return (void *)(b + 1);",
    "}",
    "",
    "static __attribute__((unused)) void triad_free(void *p) {",
    "  if (!p) return;",
    "  triad_blk *b = ((triad_blk *)p) - 1;",
    "  b->free = 1u;",
    "  while (b->next && b->next->free) {",
    "    triad_blk *nx = b->next;",
    "    triad_free_del(nx);",
    "    b->size += 16u + nx->size;",
    "    b->next = nx->next;",
    "    if (b->next) b->next->prev = b; else triad_heap_tail = b;",
    "  }",
    "  while (b->prev && b->prev->free) {",
    "    triad_blk *pv = b->prev;",
    "    triad_free_del(pv);",
    "    pv->size += 16u + b->size;",
    "    pv->next = b->next;",
    "    if (pv->next) pv->next->prev = pv; else triad_heap_tail = pv;",
    "    b = pv;",
    "  }",
    "  if (b == triad_heap_tail) {",
    "    triad_heap_cur = (uint8_t *)b;",
    "    triad_heap_tail = b->prev;",
    "    if (triad_heap_tail) triad_heap_tail->next = NULL;",
    "  } else {",
    "    triad_free_add(b);",
    "  }",
    "}",
    "",
    "static __attribute__((unused)) void *triad_realloc(void *p, size_t n) {",
    "  if (!p) return triad_malloc(n);",
    "  triad_blk *b = ((triad_blk *)p) - 1;",
    "  if (b->size >= n) return p;",
    "  void *q = triad_malloc(n);",
    "  if (!q) return NULL;",
    "  memcpy(q, p, b->size < n ? (size_t)b->size : n);",
    "  triad_free(p);",
    "  return q;",
    "}",
    "",
  ].join("\n");
}

function buildLayoutMeta(
  lay: RegisteredLayout,
  builder: WasmSchemaBuilder,
): WasmLayoutMetaSpec {
  const t = lay.ty;
  const C = lay.cName;
  const sizeIdx = builder.addMeta(`(uint32_t)sizeof(${C})`);
  switch (t.k) {
    case "handle":
      return {
        k: "handle",
        sizeIdx,
        poolIdIdx: builder.addMeta(`(uint32_t)offsetof(${C}, pool_id)`),
        indexIdx: builder.addMeta(`(uint32_t)offsetof(${C}, index)`),
        genIdx: builder.addMeta(`(uint32_t)offsetof(${C}, gen)`),
      };
    case "arenaBuf":
      return {
        k: "arenaBuf",
        sizeIdx,
        arenaIdIdx: builder.addMeta(`(uint32_t)offsetof(${C}, arena_id)`),
        offsetIdx: builder.addMeta(`(uint32_t)offsetof(${C}, offset)`),
        lenIdx: builder.addMeta(`(uint32_t)offsetof(${C}, len)`),
        genIdx: builder.addMeta(`(uint32_t)offsetof(${C}, gen)`),
      };
    case "slice": {
      const vecLay = builder.core.layoutOf(vecT(t.elem));
      return {
        k: "slice",
        sizeIdx,
        dataIdx: builder.addMeta(`(uint32_t)offsetof(${C}, data)`),
        lenIdx: builder.addMeta(`(uint32_t)offsetof(${C}, len)`),
        elemSizeIdx: builder.addMeta(`(uint32_t)sizeof(${builder.core.cValType(t.elem)})`),
        vecLayoutId: vecLay ? vecLay.id : -1,
      };
    }
    case "vec":
      return {
        k: "vec",
        sizeIdx,
        dataIdx: builder.addMeta(`(uint32_t)offsetof(${C}, data)`),
        lenIdx: builder.addMeta(`(uint32_t)offsetof(${C}, len)`),
        capIdx: builder.addMeta(`(uint32_t)offsetof(${C}, cap)`),
        elemSizeIdx: builder.addMeta(`(uint32_t)sizeof(${builder.core.cValType(t.elem)})`),
      };
    case "pool":
      return {
        k: "pool",
        sizeIdx,
        bufIdx: builder.addMeta(`(uint32_t)offsetof(${C}, buf)`),
        lenIdx: builder.addMeta(`(uint32_t)offsetof(${C}, len)`),
        capIdx: builder.addMeta(`(uint32_t)offsetof(${C}, cap)`),
      };
    case "arena":
      return {
        k: "arena",
        sizeIdx,
        bufIdx: builder.addMeta(`(uint32_t)offsetof(${C}, buf)`),
        capIdx: builder.addMeta(`(uint32_t)offsetof(${C}, cap)`),
        offsetIdx: builder.addMeta(`(uint32_t)offsetof(${C}, offset)`),
      };
    case "record": {
      const fieldOffsetIdxs = t.fields.map((f) =>
        builder.addMeta(`(uint32_t)offsetof(${C}, ${cFieldName(f.name)})`),
      );
      return { k: "record", sizeIdx, fieldOffsetIdxs };
    }
    case "option":
      return {
        k: "option",
        sizeIdx,
        someIdx: builder.addMeta(`(uint32_t)offsetof(${C}, some)`),
        valIdx: builder.addMeta(`(uint32_t)offsetof(${C}, val)`),
      };
    case "result":
      return {
        k: "result",
        sizeIdx,
        tagIdx: builder.addMeta(`(uint32_t)offsetof(${C}, tag)`),
        okIdx: builder.addMeta(`(uint32_t)offsetof(${C}, u.ok)`),
        errIdx: builder.addMeta(`(uint32_t)offsetof(${C}, u.err)`),
      };
    case "taggedUnion": {
      const tagIdx = builder.addMeta(`(uint32_t)offsetof(${C}, tag)`);
      const variantFieldOffsetIdxs = t.variants.map((v, i) =>
        v.fields.map((f) =>
          builder.addMeta(`(uint32_t)offsetof(${C}, u.v_${i}.${cFieldName(f.name)})`),
        ),
      );
      return { k: "taggedUnion", sizeIdx, tagIdx, variantFieldOffsetIdxs };
    }
    default:
      throw new Error(`emit-c-wasm: unexpected registered layout kind '${t.k}'`);
  }
}

function emitWasmContainerThunks(builder: WasmSchemaBuilder): string {
  const out: string[] = ["/* ---- Wasm Container Operation Thunks ---- */"];
  const seenVec = new Set<number>();
  const seenSlice = new Set<number>();
  const seenPool = new Set<number>();
  let emittedArena = false;

  for (const hc of builder.handleClasses) {
    const t = hc.ty;
    if (t.k === "vec" && !seenVec.has(hc.layoutId)) {
      seenVec.add(hc.layoutId);
      const V = hc.cTypeName;
      const E = builder.core.cValType(t.elem);
      const O = builder.core.cValType(optionT(t.elem, "undefined"));
      const vpfx = builder.core.vecHelperPrefix(t);
      const slTy = sliceT(t.elem) as Extract<StrictType, { readonly k: "slice" }>;
      const spfx = builder.core.sliceHelperPrefix(slTy);
      const w = `triad_wv_${hc.layoutId}`;
      out.push(
        `TRIAD_EXP(${w}_get) void ${w}_get(const void *vec_raw, uint32_t idx, void *ret_raw) {`,
        `  const ${V} *v = (const ${V} *)vec_raw;`,
        `  ${E} val = ${spfx}_get(&g_ctx, ${vpfx}_as_slice(v), idx, true, 0, 0, NULL);`,
        `  if (!g_ctx.trap_code) *(${E} *)ret_raw = val;`,
        "}",
        `TRIAD_EXP(${w}_set) void ${w}_set(void *vec_raw, uint32_t idx, const void *val_raw) {`,
        `  ${V} *v = (${V} *)vec_raw;`,
        `  ${spfx}_set(&g_ctx, ${vpfx}_as_slice(v), idx, *(const ${E} *)val_raw, true, 0, 0, NULL);`,
        "}",
        `TRIAD_EXP(${w}_fill) void ${w}_fill(void *vec_raw, const void *val_raw) {`,
        `  ${V} *v = (${V} *)vec_raw;`,
        `  ${spfx}_fill(${vpfx}_as_slice(v), *(const ${E} *)val_raw);`,
        "}",
        `TRIAD_EXP(${w}_push) void ${w}_push(void *vec_raw, const void *val_raw) {`,
        `  ${V} *v = (${V} *)vec_raw;`,
        `  ${vpfx}_push(&g_ctx, v, *(const ${E} *)val_raw, 0, 0, NULL);`,
        "}",
        `TRIAD_EXP(${w}_pop) void ${w}_pop(void *vec_raw, void *ret_raw) {`,
        `  ${V} *v = (${V} *)vec_raw;`,
        `  *(${O} *)ret_raw = ${vpfx}_pop(v);`,
        "}",
        `TRIAD_EXP(${w}_clear) void ${w}_clear(void *vec_raw) {`,
        `  ${vpfx}_clear((${V} *)vec_raw);`,
        "}",
        "",
      );
    } else if (t.k === "slice" && !seenSlice.has(hc.layoutId)) {
      seenSlice.add(hc.layoutId);
      const S = hc.cTypeName;
      const vecTy = vecT(t.elem) as Extract<StrictType, { readonly k: "vec" }>;
      const V = builder.core.cValType(vecTy);
      const E = builder.core.cValType(t.elem);
      const spfx = builder.core.sliceHelperPrefix(t);
      const w = `triad_ws_${hc.layoutId}`;
      out.push(
        `TRIAD_EXP(${w}_get) void ${w}_get(const void *vec_raw, uint32_t off, uint32_t len, uint32_t idx, void *ret_raw) {`,
        `  const ${V} *v = (const ${V} *)vec_raw;`,
        "  if (!v || !v->data || (uint64_t)off + (uint64_t)len > (uint64_t)v->len) {",
        '    triad_set_trap(&g_ctx, 8, 0, 0, "use of invalidated Slice handle", NULL);',
        "    return;",
        "  }",
        `  ${E} *base = (off > 0u) ? (v->data + off) : v->data;`,
        `  ${E} val = ${spfx}_get(&g_ctx, (${S}){ base, len }, idx, true, 0, 0, NULL);`,
        `  if (!g_ctx.trap_code) *(${E} *)ret_raw = val;`,
        "}",
        `TRIAD_EXP(${w}_set) void ${w}_set(void *vec_raw, uint32_t off, uint32_t len, uint32_t idx, const void *val_raw) {`,
        `  ${V} *v = (${V} *)vec_raw;`,
        "  if (!v || !v->data || (uint64_t)off + (uint64_t)len > (uint64_t)v->len) {",
        '    triad_set_trap(&g_ctx, 8, 0, 0, "use of invalidated Slice handle", NULL);',
        "    return;",
        "  }",
        `  ${E} *base = (off > 0u) ? (v->data + off) : v->data;`,
        `  ${spfx}_set(&g_ctx, (${S}){ base, len }, idx, *(const ${E} *)val_raw, true, 0, 0, NULL);`,
        "}",
        `TRIAD_EXP(${w}_fill) void ${w}_fill(void *vec_raw, uint32_t off, uint32_t len, const void *val_raw) {`,
        `  ${V} *v = (${V} *)vec_raw;`,
        "  if (!v || !v->data || (uint64_t)off + (uint64_t)len > (uint64_t)v->len) {",
        '    triad_set_trap(&g_ctx, 8, 0, 0, "use of invalidated Slice handle", NULL);',
        "    return;",
        "  }",
        `  ${E} *base = (off > 0u) ? (v->data + off) : v->data;`,
        `  ${spfx}_fill((${S}){ base, len }, *(const ${E} *)val_raw);`,
        "}",
        "",
      );
    } else if (t.k === "pool" && !seenPool.has(hc.layoutId)) {
      seenPool.add(hc.layoutId);
      const P = hc.cTypeName;
      const E = builder.core.cValType(t.elem);
      const H = builder.core.cValType(handleT(t.elem));
      const OH = builder.core.cValType(optionT(handleT(t.elem), "undefined"));
      const ppfx = builder.core.poolHelperPrefix(t);
      const w = `triad_wp_${hc.layoutId}`;
      out.push(
        `TRIAD_EXP(${w}_insert) void ${w}_insert(void *pool_raw, const void *val_raw, void *ret_raw) {`,
        `  *(${OH} *)ret_raw = ${ppfx}_insert((${P} *)pool_raw, *(const ${E} *)val_raw);`,
        "}",
        `TRIAD_EXP(${w}_get) void ${w}_get(const void *pool_raw, const void *h_raw, void *ret_raw) {`,
        `  ${E} val = ${ppfx}_get(&g_ctx, (const ${P} *)pool_raw, *(const ${H} *)h_raw, 0, 0, NULL);`,
        `  if (!g_ctx.trap_code) *(${E} *)ret_raw = val;`,
        "}",
        `TRIAD_EXP(${w}_set) void ${w}_set(void *pool_raw, const void *h_raw, const void *val_raw) {`,
        `  ${ppfx}_set(&g_ctx, (${P} *)pool_raw, *(const ${H} *)h_raw, *(const ${E} *)val_raw, 0, 0, NULL);`,
        "}",
        `TRIAD_EXP(${w}_remove) void ${w}_remove(void *pool_raw, const void *h_raw, void *ret_raw) {`,
        `  ${E} val = ${ppfx}_remove(&g_ctx, (${P} *)pool_raw, *(const ${H} *)h_raw, 0, 0, NULL);`,
        `  if (!g_ctx.trap_code) *(${E} *)ret_raw = val;`,
        "}",
        `TRIAD_EXP(${w}_has) int32_t ${w}_has(const void *pool_raw, const void *h_raw) {`,
        `  return ${ppfx}_has((const ${P} *)pool_raw, *(const ${H} *)h_raw) ? 1 : 0;`,
        "}",
        "",
      );
    } else if (t.k === "arena" && !emittedArena) {
      emittedArena = true;
      out.push(
        "TRIAD_EXP(triad_wa_reset) void triad_wa_reset(void *arena_raw) {",
        "  triad_arena_reset((triad_arena *)arena_raw);",
        "}",
        "",
      );
    }
  }
  return out.join("\n");
}

function emitWasmFnThunk(
  fn: IrFn,
  index: number,
  builder: WasmSchemaBuilder,
): { readonly code: string; readonly schema: WasmFnSchema } {
  const exportName = `triad_wfn_${index}`;
  const argsStruct = `triad_wargs_${index}`;
  const out: string[] = [];
  const paramsSchema: WasmFnParamSchema[] = [];

  let argsSizeIdx = -1;
  if (fn.params.length > 0) {
    out.push(`typedef struct {`);
    for (let i = 0; i < fn.params.length; i++) {
      const p = fn.params[i]!;
      out.push(`  ${builder.core.cValType(p.ty)} a_${i};`);
    }
    out.push(`} ${argsStruct};`);
    argsSizeIdx = builder.addMeta(`(uint32_t)sizeof(${argsStruct})`);
    for (let i = 0; i < fn.params.length; i++) {
      const p = fn.params[i]!;
      const mode: "value" | "ref" | "mut" =
        p.ty.k === "ref" ? "ref" : p.ty.k === "mut" ? "mut" : "value";
      paramsSchema.push({
        ty: p.ty,
        mode,
        offsetIdx: builder.addMeta(`(uint32_t)offsetof(${argsStruct}, a_${i})`),
      });
    }
  }

  const isVoid = fn.ret.k === "void" || fn.ret.k === "never";
  const retSizeIdx = isVoid
    ? -1
    : builder.addMeta(`(uint32_t)sizeof(${builder.core.cValType(fn.ret)})`);

  out.push(`TRIAD_EXP(${exportName}) void ${exportName}(void *args_raw, void *ret_raw) {`);
  const callArgs: string[] = ["&g_ctx"];
  if (fn.params.length > 0) {
    out.push(`  ${argsStruct} *a = (${argsStruct} *)args_raw;`);
    for (let i = 0; i < fn.params.length; i++) callArgs.push(`a->a_${i}`);
  } else {
    out.push("  (void)args_raw;");
  }

  const cTarget = cFnName(fn.name);
  if (isVoid) {
    out.push("  (void)ret_raw;", `  ${cTarget}(${callArgs.join(", ")});`);
  } else {
    const rT = builder.core.cValType(fn.ret);
    out.push(
      `  ${rT} r = ${cTarget}(${callArgs.join(", ")});`,
      `  if (!g_ctx.trap_code) *(${rT} *)ret_raw = r;`,
    );
  }
  out.push("}", "");

  return {
    code: out.join("\n"),
    schema: {
      index,
      name: fn.name,
      exportName,
      params: paramsSchema,
      argsSizeIdx,
      ret: fn.ret,
      retSizeIdx,
    },
  };
}

function emitWasmRuntimeExports(coreReg: CTypeRegistry): string {
  const ownedLayouts = coreReg.layouts.filter((l) => l.owned);
  const out: string[] = [
    "/* ---- Wasm Global Context and Host ABI Exports ---- */",
    "static TriadCtx g_ctx;",
    "",
    "TRIAD_EXP(triad_wasm_init) void triad_wasm_init(void) {",
    "  triad_ctx_init(&g_ctx);",
    "}",
    "",
    "TRIAD_EXP(triad_wasm_alloc) uint32_t triad_wasm_alloc(uint32_t size) {",
    "  return (uint32_t)(uintptr_t)triad_malloc((size_t)size);",
    "}",
    "",
    "TRIAD_EXP(triad_wasm_free) void triad_wasm_free(uint32_t ptr) {",
    "  triad_free((void *)(uintptr_t)ptr);",
    "}",
    "",
    "TRIAD_EXP(triad_wasm_live_allocs) int64_t triad_wasm_live_allocs(void) {",
    "  return g_ctx.live_allocs;",
    "}",
    "",
    "TRIAD_EXP(triad_wasm_live_managed_handles) int64_t triad_wasm_live_managed_handles(void) {",
    "  return g_ctx.live_managed_handles;",
    "}",
    "",
    "TRIAD_EXP(triad_wasm_add_managed_handles) void triad_wasm_add_managed_handles(int64_t delta) {",
    "  g_ctx.live_managed_handles += delta;",
    "}",
    "",
    "TRIAD_EXP(triad_wasm_trap_code) int32_t triad_wasm_trap_code(void) { return g_ctx.trap_code; }",
    "TRIAD_EXP(triad_wasm_trap_line) int32_t triad_wasm_trap_line(void) { return g_ctx.trap_line; }",
    "TRIAD_EXP(triad_wasm_trap_col) int32_t triad_wasm_trap_col(void) { return g_ctx.trap_col; }",
    "TRIAD_EXP(triad_wasm_trap_msg) uint32_t triad_wasm_trap_msg(void) { return (uint32_t)(uintptr_t)g_ctx.trap_msg; }",
    "TRIAD_EXP(triad_wasm_trap_file) uint32_t triad_wasm_trap_file(void) { return (uint32_t)(uintptr_t)g_ctx.trap_file; }",
    "TRIAD_EXP(triad_wasm_clear_trap) void triad_wasm_clear_trap(void) { triad_clear_trap(&g_ctx); }",
    "",
    "TRIAD_EXP(triad_wasm_drop_by_layout) void triad_wasm_drop_by_layout(uint32_t layout_id, uint32_t ptr) {",
    "  void *p = (void *)(uintptr_t)ptr;",
    "  (void)p;",
    "  switch (layout_id) {",
  ];
  for (const lay of ownedLayouts) {
    out.push(`    case ${lay.id}u: triad_drop_${lay.id}(&g_ctx, (${lay.cName} *)p); break;`);
  }
  out.push(
    "    default: break;",
    "  }",
    "}",
    "",
    "TRIAD_EXP(triad_wasm_count_allocs_by_layout) int64_t triad_wasm_count_allocs_by_layout(uint32_t layout_id, uint32_t ptr) {",
    "  const void *p = (const void *)(uintptr_t)ptr;",
    "  (void)p;",
    "  switch (layout_id) {",
  );
  for (const lay of ownedLayouts) {
    out.push(`    case ${lay.id}u: return triad_count_allocs_${lay.id}((const ${lay.cName} *)p);`);
  }
  out.push("    default: return 0;", "  }", "}", "");
  return out.join("\n");
}

/**
 * Emits a freestanding C11 Wasm module embedding the pure C11 core plus C-computed ABI metadata
 * and thin host-callable thunks, together with the JSON-serializable `WasmModuleSchema`.
 */
export function emitWasmBundle(mod: IrModule): EmittedWasmBundle {
  const coreReg = new CTypeRegistry();
  registerModuleTypes(mod, coreReg);
  const builder = new WasmSchemaBuilder(coreReg);

  for (const fn of mod.fns) {
    for (const p of fn.params) {
      builder.registerBoundaryType(p.ty);
    }
    if (fn.ret.k !== "void" && fn.ret.k !== "never") {
      builder.registerBoundaryType(fn.ret);
    }
  }

  const coreCode = emitCCoreBundle(mod, { registry: coreReg }).code;

  const layoutIdByKey: Record<string, number> = {};
  const layouts: Record<number, WasmLayoutMetaSpec> = {};
  for (const lay of coreReg.layouts) {
    layoutIdByKey[lay.key] = lay.id;
    layouts[lay.id] = buildLayoutMeta(lay, builder);
  }

  const handleClassIdByKey: Record<string, number> = {};
  const handleClasses: WasmHandleClassSchema[] = [];
  for (const hc of builder.handleClasses) {
    handleClassIdByKey[hc.key] = hc.classId;
    const compatTargets: number[] = [];
    const mutCompatTargets: number[] = [];
    for (const dst of builder.handleClasses) {
      if (isHandleClassCompat(hc, dst, false)) compatTargets.push(dst.classId);
      if (isHandleClassCompat(hc, dst, true)) mutCompatTargets.push(dst.classId);
    }
    const payloadSizeIdx = builder.addMeta(`(uint32_t)sizeof(${hc.cTypeName})`);
    let elemSizeIdx: number | undefined;
    let optElemSizeIdx: number | undefined;
    let handleSizeIdx: number | undefined;
    let optHandleSizeIdx: number | undefined;
    let vecLayoutId: number | undefined;
    let isOptionElem: boolean | undefined;

    if (hc.ty.k === "vec") {
      elemSizeIdx = builder.addMeta(`(uint32_t)sizeof(${coreReg.cValType(hc.ty.elem)})`);
      optElemSizeIdx = builder.addMeta(
        `(uint32_t)sizeof(${coreReg.cValType(optionT(hc.ty.elem, "undefined"))})`,
      );
      isOptionElem =
        hc.ty.elem.k === "option" || hc.ty.elem.k === "null" || hc.ty.elem.k === "undefined";
    } else if (hc.ty.k === "slice") {
      elemSizeIdx = builder.addMeta(`(uint32_t)sizeof(${coreReg.cValType(hc.ty.elem)})`);
      vecLayoutId = coreReg.layoutOf(vecT(hc.ty.elem))?.id;
    } else if (hc.ty.k === "pool") {
      elemSizeIdx = builder.addMeta(`(uint32_t)sizeof(${coreReg.cValType(hc.ty.elem)})`);
      handleSizeIdx = builder.addMeta(`(uint32_t)sizeof(${coreReg.cValType(handleT(hc.ty.elem))})`);
      optHandleSizeIdx = builder.addMeta(
        `(uint32_t)sizeof(${coreReg.cValType(optionT(handleT(hc.ty.elem), "undefined"))})`,
      );
    }

    handleClasses.push({
      classId: hc.classId,
      key: hc.key,
      kind: hc.kind,
      layoutId: hc.layoutId,
      ty: hc.ty,
      label: hc.label,
      payloadSizeIdx,
      compatTargets,
      mutCompatTargets,
      hasMutableOwnedField: hasMutableOwnedField(hc.ty),
      containsVec: containsVecStrictType(hc.ty),
      ...(hc.sliceClassId !== undefined ? { sliceClassId: hc.sliceClassId } : {}),
      ...(vecLayoutId !== undefined ? { vecLayoutId } : {}),
      ...(elemSizeIdx !== undefined ? { elemSizeIdx } : {}),
      ...(optElemSizeIdx !== undefined ? { optElemSizeIdx } : {}),
      ...(handleSizeIdx !== undefined ? { handleSizeIdx } : {}),
      ...(optHandleSizeIdx !== undefined ? { optHandleSizeIdx } : {}),
      ...(isOptionElem !== undefined ? { isOptionElem } : {}),
    });
  }

  const fnThunks: string[] = [];
  const fnSchemas: WasmFnSchema[] = [];
  for (let i = 0; i < mod.fns.length; i++) {
    const emitted = emitWasmFnThunk(mod.fns[i]!, i, builder);
    fnThunks.push(emitted.code);
    fnSchemas.push(emitted.schema);
  }

  const metaBody = builder.metaExprs.length > 0 ? builder.metaExprs.join(",\n  ") : "0u";
  const metaTable = [
    "/* ---- C-Computed ABI Metadata Table ---- */",
    "static const uint32_t triad_wasm_meta[] = {",
    `  ${metaBody}`,
    "};",
    "",
    "TRIAD_EXP(triad_wasm_meta_ptr) uint32_t triad_wasm_meta_ptr(void) {",
    "  return (uint32_t)(uintptr_t)triad_wasm_meta;",
    "}",
    "",
  ].join("\n");

  const code = [
    emitWasmFreestandingPreamble(),
    coreCode,
    emitWasmRuntimeExports(coreReg),
    emitWasmContainerThunks(builder),
    "/* ---- Exported Function Thunks ---- */",
    ...fnThunks,
    metaTable,
  ].join("\n");

  const schema: WasmModuleSchema = {
    metaLen: Math.max(builder.metaExprs.length, 1),
    layoutIdByKey,
    layouts,
    handleClassIdByKey,
    handleClasses,
    fns: fnSchemas,
    hasArena: coreReg.hasArena,
  };

  return { code, schema };
}

/** Convenience wrapper returning only the freestanding Wasm C11 source. */
export function emitWasmC(mod: IrModule): string {
  return emitWasmBundle(mod).code;
}
