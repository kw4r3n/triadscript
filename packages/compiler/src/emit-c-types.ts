// Stage 2B-1: Canonical C11 type layout registry, symbol escaping, core runtime preamble,
// and container/drop/alloc-count helpers (Node-API and Wasm independent, zero -fwrapv reliance).
import { cDecl, cTypeOf } from "./cdecl.ts";
import {
  ARENA_MARK_T,
  arenaBufT,
  cLayoutKey,
  handleT,
  isFloatNum,
  isOwnedStrictType,
  isSignedIntNum,
  optionT,
  ptrT,
  ringPairT,
  ringRxT,
  ringTxT,
  sliceT,
  type NumType,
  type StrictField,
  type StrictType,
  type TaggedVariant,
} from "./strict-types.ts";

export { cLayoutKey };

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
  private readonly registeredCStructs = new Set<string>();
  private readonly arenaElemKeys = new Map<string, StrictType>();
  private usesArena = false;
  private usesRing = false;

  get layouts(): readonly RegisteredLayout[] {
    return this.ordered;
  }

  get arenaElems(): ReadonlyMap<string, StrictType> {
    return this.arenaElemKeys;
  }

  get hasArena(): boolean {
    return this.usesArena;
  }

  get hasRing(): boolean {
    return this.usesRing;
  }

  /** Registers `t` and all its transitive C layout dependencies in post-order (topologically sorted). */
  register(t: StrictType): void {
    switch (t.k) {
      case "error":
      case "void":
      case "never":
      case "alloc":
      case "ffi":
      case "null":
      case "undefined":
      case "strLit":
      case "strLitUnion":
      case "bool":
      case "num":
      case "ctype":
        return;
      case "cstruct": {
        const key = cLayoutKey(t);
        if (this.registeredCStructs.has(key)) return;
        this.registeredCStructs.add(key);
        for (const f of t.fields) this.register(f.type);
        return;
      }
      case "fn":
        for (const p of t.params) this.register(p);
        this.register(t.ret);
        return;
      case "ptr":
        this.register(t.inner);
        this.ensureLayout(t);
        return;
      case "chandle":
        this.register(ptrT(t.inner));
        this.ensureLayout(t);
        return;
      case "resource":
        this.register(t.inner);
        return;
      case "ref":
      case "mut":
        this.register(t.inner);
        return;
      case "arena":
        this.usesArena = true;
        this.register(ARENA_MARK_T);
        this.register(optionT(ARENA_MARK_T, "undefined"));
        this.ensureLayout(t, "triad_arena");
        return;
      case "arenaBuf":
        this.usesArena = true;
        this.register(t.elem);
        this.ensureLayout(t, "triad_arenabuf");
        return;
      case "arenaMark":
        this.usesArena = true;
        this.ensureLayout(t, "triad_arenamark");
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
      case "ringTx": {
        this.usesRing = true;
        this.register(t.elem);
        this.ensureLayout(t);
        return;
      }
      case "ringRx": {
        this.usesRing = true;
        this.register(t.elem);
        this.register(optionT(t.elem, "undefined"));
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
      case "ffi":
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
      case "ctype":
      case "cstruct":
        return t.name;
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
      case "ffi":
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
      case "ptr":
        return "NULL";
      case "cstruct":
      case "ctype":
        return `(${t.name}){0}`;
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

  ringTxHelperPrefix(txTy: Extract<StrictType, { readonly k: "ringTx" }>): string {
    return `triad_ring_tx_${this.layoutOf(txTy)!.id}`;
  }

  ringRxHelperPrefix(rxTy: Extract<StrictType, { readonly k: "ringRx" }>): string {
    return `triad_ring_rx_${this.layoutOf(rxTy)!.id}`;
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

  emitPreamble(cIncludes?: readonly string[]): string {
    const out: string[] = [
      "/* Generated by TriadScript C11 Core Emitter (Stage 2B-1 / 3B). Pure C11, zero -fwrapv reliance. */",
      "#if defined(__linux__) && !defined(TRIAD_FREESTANDING) && !defined(_GNU_SOURCE)",
      "#define _GNU_SOURCE",
      "#endif",
      "#include <stdbool.h>",
      "#include <stddef.h>",
      "#include <stdint.h>",
      "#include <limits.h>",
      "#ifndef TRIAD_FREESTANDING",
      "#include <math.h>",
      "#include <stdatomic.h>",
      "#include <stdlib.h>",
      "#include <string.h>",
      "#if defined(__linux__) || defined(__unix__) || defined(__APPLE__)",
      "#include <pthread.h>",
      "#endif",
      ...(cIncludes ? cIncludes.map((hdr) => `#include <${hdr}>`) : []),
      "#ifndef triad_malloc",
      "#define triad_malloc malloc",
      "#endif",
      "#ifndef triad_calloc",
      "#define triad_calloc calloc",
      "#endif",
      "#ifndef triad_realloc",
      "#define triad_realloc realloc",
      "#endif",
      "#ifndef triad_free",
      "#define triad_free free",
      "#endif",
      "#define triad_memcpy(d, s, n) memcpy((d), (s), (n))",
      "#define triad_memmove(d, s, n) memmove((d), (s), (n))",
      "#define triad_memset(d, c, n) memset((d), (c), (n))",
      "#else",
      "#define triad_memcpy(d, s, n) __builtin_memcpy((d), (s), (n))",
      "#define triad_memmove(d, s, n) __builtin_memmove((d), (s), (n))",
      "#define triad_memset(d, c, n) __builtin_memset((d), (c), (n))",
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
      "#ifndef TRIAD_MAX_CALL_DEPTH",
      "#define TRIAD_MAX_CALL_DEPTH 2048u",
      "#endif",
      "",
      "#ifndef TRIAD_PUBLISH_EXTERNAL_TRAP",
      "#define TRIAD_PUBLISH_EXTERNAL_TRAP(ctx_ptr) ((void)(ctx_ptr))",
      "#endif",
      "",
      "#ifndef TRIAD_POLL_EXTERNAL_TRAP",
      "#define TRIAD_POLL_EXTERNAL_TRAP(ctx_ptr) ((void)(ctx_ptr))",
      "#endif",
      "",
      "#ifndef TRIAD_SYNC_EXT_TRAP_SEQ",
      "#define TRIAD_SYNC_EXT_TRAP_SEQ(ctx_ptr) ((void)(ctx_ptr))",
      "#endif",
      "",
      "#if defined(TRIAD_MUTATE) && TRIAD_MUTATE",
      "#define TRIAD_TRAP_MUT_TIMEOUT 100",
      "#define TRIAD_TRAP_OWN_REQ 101",
      "#ifndef TRIAD_MUT_FN_COUNT",
      "#define TRIAD_MUT_FN_COUNT 1u",
      "#endif",
      "#ifndef TRIAD_MUT_COUNT",
      "#define TRIAD_MUT_COUNT 1u",
      "#endif",
      "#define TRIAD_MUT_FN_WORDS (((TRIAD_MUT_FN_COUNT) + 63u) / 64u)",
      "#define TRIAD_MUT_WORDS (((TRIAD_MUT_COUNT) + 63u) / 64u)",
      "#define TRIAD_MUT_CLEANUP_HEADROOM 10000ULL",
      "#endif",
      "",
      "typedef struct TriadAllocSite {",
      "  uintptr_t addr;",
      "  uint64_t bytes;",
      "  const char *file;",
      "  int32_t line;",
      "  int32_t col;",
      "} TriadAllocSite;",
      "",
      "typedef struct TriadCtx {",
      "  int32_t trap_code;",
      "  int32_t trap_line;",
      "  int32_t trap_col;",
      "  const char *trap_msg;",
      "  const char *trap_file;",
      "  int64_t live_allocs;",
      "  int64_t live_managed_handles;",
      "  int64_t live_bytes;",
      "  int64_t peak_bytes;",
      "  uint64_t total_allocs;",
      "  uint64_t total_alloc_bytes;",
      "  uint64_t total_reallocs;",
      "  int64_t budget_live_limit;",
      "  int64_t budget_total_limit;",
      "  bool budget_forbid_alloc;",
      "  uint32_t next_container_id;",
      "  uint32_t refcount;",
      "  uint32_t call_depth;",
      "  uint32_t unwinding;",
      "  uint32_t cleanup_depth;",
      "  uint64_t ext_trap_seq;",
      "  uintptr_t stack_base;",
      "  uintptr_t stack_limit;",
      "#if defined(TRIAD_TRACK_ALLOCS) && TRIAD_TRACK_ALLOCS",
      "  TriadAllocSite *alloc_sites;",
      "  uint32_t alloc_sites_len;",
      "  uint32_t alloc_sites_cap;",
      "#endif",
      "#if defined(TRIAD_MUTATE) && TRIAD_MUTATE",
      "  int32_t mut_active_id;",
      "  uint64_t mut_steps;",
      "  uint64_t mut_step_limit;",
      "  bool mut_recording;",
      "  int32_t mut_watch_fn;",
      "  uint32_t mut_watch_depth;",
      "  uint64_t mut_reached_fns[TRIAD_MUT_FN_WORDS];",
      "  uint64_t mut_reached_mutants[TRIAD_MUT_WORDS];",
      "#endif",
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
      "  ctx->live_bytes = 0;",
      "  ctx->peak_bytes = 0;",
      "  ctx->total_allocs = 0ULL;",
      "  ctx->total_alloc_bytes = 0ULL;",
      "  ctx->total_reallocs = 0ULL;",
      "  ctx->budget_live_limit = -1;",
      "  ctx->budget_total_limit = -1;",
      "  ctx->budget_forbid_alloc = false;",
      "  ctx->next_container_id = 0u;",
      "  ctx->refcount = 1u;",
      "  ctx->call_depth = 0u;",
      "  ctx->unwinding = 0u;",
      "  ctx->cleanup_depth = 0u;",
      "  ctx->ext_trap_seq = 0ULL;",
      "  ctx->stack_base = 0u;",
      "  ctx->stack_limit = 0u;",
      "#if defined(TRIAD_TRACK_ALLOCS) && TRIAD_TRACK_ALLOCS",
      "  ctx->alloc_sites = NULL;",
      "  ctx->alloc_sites_len = 0u;",
      "  ctx->alloc_sites_cap = 0u;",
      "#endif",
      "#if defined(TRIAD_MUTATE) && TRIAD_MUTATE",
      "  ctx->mut_active_id = 0;",
      "  ctx->mut_steps = 0ULL;",
      "  ctx->mut_step_limit = 0ULL;",
      "  ctx->mut_recording = false;",
      "  ctx->mut_watch_fn = -1;",
      "  ctx->mut_watch_depth = 0u;",
      "  triad_memset(ctx->mut_reached_fns, 0, sizeof(ctx->mut_reached_fns));",
      "  triad_memset(ctx->mut_reached_mutants, 0, sizeof(ctx->mut_reached_mutants));",
      "#endif",
      "}",
      "",
      "#if defined(__linux__) && !defined(TRIAD_FREESTANDING)",
      "static _Thread_local bool triad_tls_stack_inited = false;",
      "static _Thread_local uintptr_t triad_tls_stack_base = 0u;",
      "static _Thread_local uintptr_t triad_tls_stack_limit = 0u;",
      "#endif",
      "",
      "static inline TRIAD_UNUSED uintptr_t triad_current_sp(void) {",
      "#if defined(__GNUC__) || defined(__clang__)",
      "  return (uintptr_t)__builtin_frame_address(0);",
      "#else",
      "  volatile uint8_t probe = 0u;",
      "  return (uintptr_t)&probe;",
      "#endif",
      "}",
      "",
      "static inline TRIAD_UNUSED void triad_ctx_init_stack_limit(TriadCtx *ctx) {",
      "#if defined(__linux__) && !defined(TRIAD_FREESTANDING)",
      "  if (!triad_tls_stack_inited) {",
      "    pthread_attr_t attr;",
      "    if (pthread_getattr_np(pthread_self(), &attr) == 0) {",
      "      void *stack_addr = NULL;",
      "      size_t stack_size = 0u;",
      "      if (pthread_attr_getstack(&attr, &stack_addr, &stack_size) == 0 && stack_addr != NULL && stack_size > 0u) {",
      "        uintptr_t base = (uintptr_t)stack_addr;",
      "        size_t redzone = stack_size > (256u * 1024u) ? (128u * 1024u) : (stack_size / 4u);",
      "        triad_tls_stack_base = base;",
      "        triad_tls_stack_limit = base + (uintptr_t)redzone;",
      "      }",
      "      pthread_attr_destroy(&attr);",
      "    }",
      "    triad_tls_stack_inited = true;",
      "  }",
      "  ctx->stack_base = triad_tls_stack_base;",
      "  ctx->stack_limit = triad_tls_stack_limit;",
      "#elif defined(TRIAD_FREESTANDING)",
      "  uintptr_t sp = triad_current_sp();",
      "  uintptr_t redzone = sp > (256u * 1024u) ? (128u * 1024u) : (sp / 4u);",
      "  ctx->stack_base = 0u;",
      "  ctx->stack_limit = redzone;",
      "#else",
      "  (void)ctx;",
      "#endif",
      "}",
      "",
      "static inline TRIAD_UNUSED void triad_ctx_destroy(TriadCtx *ctx) {",
      "#if defined(TRIAD_TRACK_ALLOCS) && TRIAD_TRACK_ALLOCS",
      "  if (ctx->alloc_sites) {",
      "    triad_free(ctx->alloc_sites);",
      "    ctx->alloc_sites = NULL;",
      "    ctx->alloc_sites_len = 0u;",
      "    ctx->alloc_sites_cap = 0u;",
      "  }",
      "#else",
      "  (void)ctx;",
      "#endif",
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
      "#if defined(TRIAD_MUTATE) && TRIAD_MUTATE",
      "static inline TRIAD_UNUSED void triad_mut_mark_fn(TriadCtx *ctx, int32_t fn_id) {",
      "  if (ctx->mut_recording && fn_id >= 0 && (uint32_t)fn_id < TRIAD_MUT_FN_COUNT) {",
      "    uint32_t u = (uint32_t)fn_id;",
      "    ctx->mut_reached_fns[u >> 6] |= (1ULL << (u & 63u));",
      "  }",
      "}",
      "",
      "static inline TRIAD_UNUSED bool triad_mut_hit(TriadCtx *ctx, int32_t id) {",
      "  if (ctx->cleanup_depth > 0u) return false;",
      "  if (ctx->mut_recording && id > 0) {",
      "    uint32_t u = (uint32_t)(id - 1);",
      "    if (u < TRIAD_MUT_COUNT) {",
      "      ctx->mut_reached_mutants[u >> 6] |= (1ULL << (u & 63u));",
      "    }",
      "  }",
      "  return ctx->mut_active_id == id;",
      "}",
      "",
      "static inline TRIAD_UNUSED bool triad_mut_step(TriadCtx *ctx, const char *file) {",
      "  ctx->mut_steps++;",
      "  if (ctx->mut_step_limit > 0ULL && ctx->mut_steps > ctx->mut_step_limit) {",
      '    triad_set_trap(ctx, TRIAD_TRAP_MUT_TIMEOUT, 0, 0, "mutation step limit exceeded", file);',
      "    return false;",
      "  }",
      "  return true;",
      "}",
      "",
      "static inline TRIAD_UNUSED uint64_t triad_mut_grant_cleanup_headroom(TriadCtx *ctx) {",
      "  uint64_t saved = ctx->mut_step_limit;",
      "  if (ctx->cleanup_depth == 0u && ctx->mut_step_limit > 0ULL) {",
      "    uint64_t cur = ctx->mut_steps;",
      "    uint64_t target = (cur > UINT64_MAX - TRIAD_MUT_CLEANUP_HEADROOM)",
      "      ? UINT64_MAX",
      "      : (cur + TRIAD_MUT_CLEANUP_HEADROOM);",
      "    if (target > ctx->mut_step_limit) ctx->mut_step_limit = target;",
      "  }",
      "  return saved;",
      "}",
      "#endif",
      "",
      "static inline TRIAD_UNUSED uint32_t triad_size_to_usize(",
      "  TriadCtx *ctx, size_t v, int32_t line, int32_t col, const char *file",
      ") {",
      "  if (v > (size_t)UINT32_MAX) {",
      '    triad_set_trap(ctx, 3, line, col, "C size_t value exceeds usize range", file);',
      "    return 0u;",
      "  }",
      "  return (uint32_t)v;",
      "}",
      "",
      "static inline TRIAD_UNUSED bool triad_ctx_check_budget_alloc(",
      "  TriadCtx *ctx, uint64_t bytes, int32_t line, int32_t col, const char *file",
      ") {",
      "  if (ctx->budget_forbid_alloc) {",
      '    triad_set_trap(ctx, 6, line, col, "allocation budget exceeded", file);',
      "    return false;",
      "  }",
      "  if (ctx->budget_total_limit >= 0) {",
      "    uint64_t lim = (uint64_t)ctx->budget_total_limit;",
      "    if (ctx->total_alloc_bytes > lim || bytes > lim - ctx->total_alloc_bytes) {",
      '      triad_set_trap(ctx, 6, line, col, "allocation budget exceeded", file);',
      "      return false;",
      "    }",
      "  }",
      "  if (ctx->budget_live_limit >= 0) {",
      "    int64_t lim = ctx->budget_live_limit;",
      "    if (ctx->live_bytes > lim || bytes > (uint64_t)(lim - ctx->live_bytes)) {",
      '      triad_set_trap(ctx, 6, line, col, "allocation budget exceeded", file);',
      "      return false;",
      "    }",
      "  }",
      "  return true;",
      "}",
      "",
      "static inline TRIAD_UNUSED bool triad_ctx_check_budget_realloc(",
      "  TriadCtx *ctx, uint64_t old_bytes, uint64_t new_bytes, int32_t line, int32_t col, const char *file",
      ") {",
      "  uint64_t delta = new_bytes > old_bytes ? (new_bytes - old_bytes) : 0ULL;",
      "  if (ctx->budget_forbid_alloc) {",
      '    triad_set_trap(ctx, 6, line, col, "allocation budget exceeded", file);',
      "    return false;",
      "  }",
      "  if (ctx->budget_total_limit >= 0) {",
      "    uint64_t lim = (uint64_t)ctx->budget_total_limit;",
      "    if (ctx->total_alloc_bytes > lim || new_bytes > lim - ctx->total_alloc_bytes) {",
      '      triad_set_trap(ctx, 6, line, col, "allocation budget exceeded", file);',
      "      return false;",
      "    }",
      "  }",
      "  if (ctx->budget_live_limit >= 0) {",
      "    int64_t lim = ctx->budget_live_limit;",
      "    if (ctx->live_bytes > lim || delta > (uint64_t)(lim - ctx->live_bytes)) {",
      '      triad_set_trap(ctx, 6, line, col, "allocation budget exceeded", file);',
      "      return false;",
      "    }",
      "  }",
      "  return true;",
      "}",
      "",
      "static inline TRIAD_UNUSED void triad_ctx_on_alloc(",
      "  TriadCtx *ctx, void *ptr, uint64_t bytes, const char *file, int32_t line, int32_t col",
      ") {",
      "  ctx->live_allocs++;",
      "  ctx->live_bytes += (int64_t)bytes;",
      "  if (ctx->live_bytes > ctx->peak_bytes) ctx->peak_bytes = ctx->live_bytes;",
      "  ctx->total_allocs++;",
      "  ctx->total_alloc_bytes += bytes;",
      "#if defined(TRIAD_TRACK_ALLOCS) && TRIAD_TRACK_ALLOCS",
      "  if (ctx->alloc_sites_len >= ctx->alloc_sites_cap) {",
      "    uint32_t ncap = ctx->alloc_sites_cap ? ctx->alloc_sites_cap * 2u : 16u;",
      "    TriadAllocSite *ns = (TriadAllocSite *)triad_realloc(ctx->alloc_sites, (size_t)ncap * sizeof(TriadAllocSite));",
      "    if (ns) { ctx->alloc_sites = ns; ctx->alloc_sites_cap = ncap; }",
      "  }",
      "  if (ctx->alloc_sites_len < ctx->alloc_sites_cap) {",
      "    ctx->alloc_sites[ctx->alloc_sites_len++] = (TriadAllocSite){ (uintptr_t)ptr, bytes, file, line, col };",
      "  }",
      "#else",
      "  (void)ptr; (void)file; (void)line; (void)col;",
      "#endif",
      "}",
      "",
      "static inline TRIAD_UNUSED void triad_ctx_on_realloc(",
      "  TriadCtx *ctx, uintptr_t old_addr, void *new_ptr, uint64_t old_bytes, uint64_t new_bytes,",
      "  const char *file, int32_t line, int32_t col",
      ") {",
      "  ctx->live_bytes += (int64_t)new_bytes - (int64_t)old_bytes;",
      "  if (ctx->live_bytes > ctx->peak_bytes) ctx->peak_bytes = ctx->live_bytes;",
      "  ctx->total_reallocs++;",
      "  ctx->total_alloc_bytes += new_bytes;",
      "#if defined(TRIAD_TRACK_ALLOCS) && TRIAD_TRACK_ALLOCS",
      "  uintptr_t new_addr = (uintptr_t)new_ptr;",
      "  for (uint32_t i = 0u; i < ctx->alloc_sites_len; i++) {",
      "    if (ctx->alloc_sites[i].addr == old_addr) {",
      "      ctx->alloc_sites[i] = (TriadAllocSite){ new_addr, new_bytes, file, line, col };",
      "      return;",
      "    }",
      "  }",
      "  if (ctx->alloc_sites_len >= ctx->alloc_sites_cap) {",
      "    uint32_t ncap = ctx->alloc_sites_cap ? ctx->alloc_sites_cap * 2u : 16u;",
      "    TriadAllocSite *ns = (TriadAllocSite *)triad_realloc(ctx->alloc_sites, (size_t)ncap * sizeof(TriadAllocSite));",
      "    if (ns) { ctx->alloc_sites = ns; ctx->alloc_sites_cap = ncap; }",
      "  }",
      "  if (ctx->alloc_sites_len < ctx->alloc_sites_cap) {",
      "    ctx->alloc_sites[ctx->alloc_sites_len++] = (TriadAllocSite){ new_addr, new_bytes, file, line, col };",
      "  }",
      "#else",
      "  (void)old_addr; (void)new_ptr; (void)file; (void)line; (void)col;",
      "#endif",
      "}",
      "",
      "static inline TRIAD_UNUSED void triad_ctx_on_free(TriadCtx *ctx, void *ptr, uint64_t bytes) {",
      "  ctx->live_allocs--;",
      "  ctx->live_bytes -= (int64_t)bytes;",
      "#if defined(TRIAD_TRACK_ALLOCS) && TRIAD_TRACK_ALLOCS",
      "  uintptr_t addr = (uintptr_t)ptr;",
      "  for (uint32_t i = 0u; i < ctx->alloc_sites_len; i++) {",
      "    if (ctx->alloc_sites[i].addr == addr) {",
      "      ctx->alloc_sites[i] = ctx->alloc_sites[--ctx->alloc_sites_len];",
      "      return;",
      "    }",
      "  }",
      "#else",
      "  (void)ptr;",
      "#endif",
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
          `static inline TRIAD_UNUSED ${T} triad_neg_unchecked_${s.name}(${T} a) {`,
          `  return (${T})(${U})((${W})0 - (${W})(${U})a);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_div_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b == 0) { triad_set_trap(ctx, 7, line, col, "division by zero", file); return ${zero}; }`,
          `  if (a == ${s.minExpr} && b == -1) { triad_set_trap(ctx, 1, line, col, "integer division overflow", file); return ${zero}; }`,
          `  return (${T})(a / b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_div_unchecked_${s.name}(${T} a, ${T} b) {`,
          `  return (${T})(a / b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_rem_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b == 0) { triad_set_trap(ctx, 7, line, col, "remainder by zero", file); return ${zero}; }`,
          `  if (a == ${s.minExpr} && b == -1) return ${zero};`,
          `  return (${T})(a % b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_rem_safe_unchecked_${s.name}(${T} a, ${T} b) {`,
          `  if (a == ${s.minExpr} && b == -1) return ${zero};`,
          `  return (${T})(a % b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_rem_raw_unchecked_${s.name}(${T} a, ${T} b) {`,
          `  return (${T})(a % b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_shl_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b < 0 || b >= ${s.bits}) { triad_set_trap(ctx, 9, line, col, "invalid shift amount", file); return ${zero}; }`,
          `  return (${T})(${U})((${W})(${U})a << (uint32_t)b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_shl_unchecked_${s.name}(${T} a, ${T} b) {`,
          `  return (${T})(${U})((${W})(${U})a << (uint32_t)b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_shr_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b < 0 || b >= ${s.bits}) { triad_set_trap(ctx, 9, line, col, "invalid shift amount", file); return ${zero}; }`,
          `  ${W} ua = (${W})(${U})a;`,
          `  uint32_t sh = (uint32_t)b;`,
          `  ${W} r = (a < 0 && sh > 0u) ? ((ua >> sh) | (${allOnes} << (${s.bits}u - sh))) : (ua >> sh);`,
          `  return (${T})(${U})r;`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_shr_unchecked_${s.name}(${T} a, ${T} b) {`,
          `  ${W} ua = (${W})(${U})a;`,
          `  uint32_t sh = (uint32_t)b;`,
          `  ${W} r = (a < 0 && sh > 0u) ? ((ua >> sh) | (${allOnes} << (${s.bits}u - sh))) : (ua >> sh);`,
          `  return (${T})(${U})r;`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_ushr_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b < 0 || b >= ${s.bits}) { triad_set_trap(ctx, 9, line, col, "invalid shift amount", file); return ${zero}; }`,
          `  return (${T})(${U})((${W})(${U})a >> (uint32_t)b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_ushr_unchecked_${s.name}(${T} a, ${T} b) {`,
          `  return (${T})(${U})((${W})(${U})a >> (uint32_t)b);`,
          `}`,
        );
      } else {
        out.push(
          `static inline TRIAD_UNUSED ${T} triad_div_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b == 0) { triad_set_trap(ctx, 7, line, col, "division by zero", file); return ${zero}; }`,
          `  return (${T})(a / b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_div_unchecked_${s.name}(${T} a, ${T} b) {`,
          `  return (${T})(a / b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_rem_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b == 0) { triad_set_trap(ctx, 7, line, col, "remainder by zero", file); return ${zero}; }`,
          `  return (${T})(a % b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_rem_unchecked_${s.name}(${T} a, ${T} b) {`,
          `  return (${T})(a % b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_shl_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b >= ${s.bits}u) { triad_set_trap(ctx, 9, line, col, "invalid shift amount", file); return ${zero}; }`,
          `  return (${T})(${U})((${W})a << (uint32_t)b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_shl_unchecked_${s.name}(${T} a, ${T} b) {`,
          `  return (${T})(${U})((${W})a << (uint32_t)b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_shr_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b >= ${s.bits}u) { triad_set_trap(ctx, 9, line, col, "invalid shift amount", file); return ${zero}; }`,
          `  return (${T})(${U})((${W})a >> (uint32_t)b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_shr_unchecked_${s.name}(${T} a, ${T} b) {`,
          `  return (${T})(${U})((${W})a >> (uint32_t)b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_ushr_${s.name}(TriadCtx *ctx, ${T} a, ${T} b, int32_t line, int32_t col, const char *file) {`,
          `  if (b >= ${s.bits}u) { triad_set_trap(ctx, 9, line, col, "invalid shift amount", file); return ${zero}; }`,
          `  return (${T})(${U})((${W})a >> (uint32_t)b);`,
          `}`,
          `static inline TRIAD_UNUSED ${T} triad_ushr_unchecked_${s.name}(${T} a, ${T} b) {`,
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

    if (this.usesRing) {
      out.push(
        "#ifndef TRIAD_FREESTANDING",
        "typedef struct TriadRing {",
        "  _Alignas(64) _Atomic uint32_t head;",
        "  _Alignas(64) _Atomic uint32_t tail;",
        "  _Alignas(64) _Atomic uint32_t refcount;",
        "  _Atomic uint32_t packed_mask;",
        "  uint32_t cap;",
        "  uint32_t mask;",
        "  uint32_t elem_size;",
        "  uint32_t data_off;",
        "  void *raw_base;",
        "  uint64_t total_bytes;",
        "  struct TriadRing *reg_prev;",
        "  struct TriadRing *reg_next;",
        "  bool reg_linked;",
        "} TriadRing;",
        "static pthread_mutex_t triad_ring_reg_mu = PTHREAD_MUTEX_INITIALIZER;",
        "static TriadRing *triad_active_rings = NULL;",
        "static inline void triad_ring_link_locked(TriadRing *r) {",
        "  if (r->reg_linked) return;",
        "  r->reg_prev = NULL;",
        "  r->reg_next = triad_active_rings;",
        "  if (triad_active_rings) triad_active_rings->reg_prev = r;",
        "  triad_active_rings = r;",
        "  r->reg_linked = true;",
        "}",
        "static inline void triad_ring_unlink_locked(TriadRing *r) {",
        "  if (!r->reg_linked) return;",
        "  if (r->reg_prev) r->reg_prev->reg_next = r->reg_next;",
        "  else triad_active_rings = r->reg_next;",
        "  if (r->reg_next) r->reg_next->reg_prev = r->reg_prev;",
        "  r->reg_prev = NULL;",
        "  r->reg_next = NULL;",
        "  r->reg_linked = false;",
        "}",
        "static inline TRIAD_UNUSED void *triad_ring_tag(const TriadRing *r, bool is_tx) {",
        "  return (void *)((uintptr_t)r | (is_tx ? (uintptr_t)1u : (uintptr_t)2u));",
        "}",
        "static inline TRIAD_UNUSED uint64_t triad_ring_half_bytes(uint64_t total, bool is_tx) {",
        "  uint64_t hi = (total + 1ULL) / 2ULL;",
        "  return is_tx ? hi : (total - hi);",
        "}",
        "static TRIAD_UNUSED TriadRing *triad_ring_create_raw(TriadCtx *ctx, uint32_t cap, uint32_t elem_size, uint32_t elem_align, int32_t line, int32_t col, const char *file) {",
        "  if (cap == 0u || cap > 0x80000000u || (cap & (cap - 1u)) != 0u) {",
        '    triad_set_trap(ctx, 14, line, col, "Ring capacity must be a power of 2 in 1..2^31", file);',
        "    return NULL;",
        "  }",
        "  uint32_t a = elem_align < 64u ? 64u : elem_align;",
        "  uint64_t hdr = ((uint64_t)sizeof(TriadRing) + (uint64_t)a - 1ULL) & ~((uint64_t)a - 1ULL);",
        "  uint64_t data_bytes = (uint64_t)cap * (uint64_t)elem_size;",
        "  uint64_t body = hdr + data_bytes;",
        "  if (body < hdr || body >= 4294967296ULL) {",
        '    triad_set_trap(ctx, 6, line, col, "allocation size overflow", file);',
        "    return NULL;",
        "  }",
        "  if (!triad_ctx_check_budget_alloc(ctx, body, line, col, file)) return NULL;",
        "  void *raw = triad_calloc(1u, (size_t)(body + (uint64_t)a));",
        '  if (!raw) { triad_set_trap(ctx, 6, line, col, "out of memory", file); return NULL; }',
        "  TriadRing *r = (TriadRing *)(void *)(((uintptr_t)raw + (uintptr_t)a - 1u) & ~((uintptr_t)a - 1u));",
        "  atomic_init(&r->head, 0u);",
        "  atomic_init(&r->tail, 0u);",
        "  atomic_init(&r->refcount, 2u);",
        "  atomic_init(&r->packed_mask, 0u);",
        "  r->cap = cap;",
        "  r->mask = cap - 1u;",
        "  r->elem_size = elem_size;",
        "  r->data_off = (uint32_t)hdr;",
        "  r->raw_base = raw;",
        "  r->total_bytes = body;",
        "  r->reg_prev = NULL;",
        "  r->reg_next = NULL;",
        "  r->reg_linked = false;",
        "  pthread_mutex_lock(&triad_ring_reg_mu);",
        "  triad_ring_link_locked(r);",
        "  pthread_mutex_unlock(&triad_ring_reg_mu);",
        "  triad_ctx_on_alloc(ctx, triad_ring_tag(r, true), triad_ring_half_bytes(body, true), file, line, col);",
        "  triad_ctx_on_alloc(ctx, triad_ring_tag(r, false), triad_ring_half_bytes(body, false), file, line, col);",
        "  return r;",
        "}",
        "static TRIAD_UNUSED void triad_ring_free_final(TriadRing *r) {",
        "  pthread_mutex_lock(&triad_ring_reg_mu);",
        "  triad_ring_unlink_locked(r);",
        "  pthread_mutex_unlock(&triad_ring_reg_mu);",
        "  triad_free(r->raw_base);",
        "}",
        "static TRIAD_UNUSED void triad_ring_drop_raw(TriadCtx *ctx, TriadRing *r, bool is_tx) {",
        "  if (!r) return;",
        "  triad_ctx_on_free(ctx, triad_ring_tag(r, is_tx), triad_ring_half_bytes(r->total_bytes, is_tx));",
        "  if (atomic_fetch_sub_explicit(&r->refcount, 1u, memory_order_acq_rel) == 1u) {",
        "    triad_ring_free_final(r);",
        "  }",
        "}",
        "static TRIAD_UNUSED void triad_ring_reclaim_raw(TriadRing *r) {",
        "  if (!r) return;",
        "  if (atomic_fetch_sub_explicit(&r->refcount, 1u, memory_order_acq_rel) == 1u) {",
        "    triad_ring_free_final(r);",
        "  }",
        "}",
        "static TRIAD_UNUSED void triad_ring_mark_packed_raw(TriadRing *r, bool is_tx) {",
        "  if (!r) return;",
        "  uint32_t bit = is_tx ? 1u : 2u;",
        "  atomic_fetch_or_explicit(&r->packed_mask, bit, memory_order_release);",
        "}",
        "static TRIAD_UNUSED TriadRing *triad_ring_claim_packed_raw(uint64_t addr, bool is_tx, uint32_t expected_elem_size) {",
        "  if (addr == 0ULL || addr != (uint64_t)(uintptr_t)addr) return NULL;",
        "  TriadRing *target = (TriadRing *)(uintptr_t)addr;",
        "  uint32_t bit = is_tx ? 1u : 2u;",
        "  pthread_mutex_lock(&triad_ring_reg_mu);",
        "  TriadRing *found = NULL;",
        "  for (TriadRing *cur = triad_active_rings; cur != NULL; cur = cur->reg_next) {",
        "    if (cur == target) {",
        "      if (atomic_load_explicit(&cur->refcount, memory_order_acquire) > 0u && cur->elem_size == expected_elem_size) {",
        "        uint32_t mask = atomic_load_explicit(&cur->packed_mask, memory_order_acquire);",
        "        while ((mask & bit) != 0u) {",
        "          if (atomic_compare_exchange_weak_explicit(&cur->packed_mask, &mask, mask & ~bit, memory_order_acq_rel, memory_order_acquire)) {",
        "            found = cur;",
        "            break;",
        "          }",
        "        }",
        "      }",
        "      break;",
        "    }",
        "  }",
        "  pthread_mutex_unlock(&triad_ring_reg_mu);",
        "  return found;",
        "}",
        "static TRIAD_UNUSED bool triad_ring_reclaim_packed_raw(uint64_t addr, bool is_tx) {",
        "  if (addr == 0ULL || addr != (uint64_t)(uintptr_t)addr) return false;",
        "  TriadRing *target = (TriadRing *)(uintptr_t)addr;",
        "  uint32_t bit = is_tx ? 1u : 2u;",
        "  pthread_mutex_lock(&triad_ring_reg_mu);",
        "  TriadRing *found = NULL;",
        "  for (TriadRing *cur = triad_active_rings; cur != NULL; cur = cur->reg_next) {",
        "    if (cur == target) {",
        "      if (atomic_load_explicit(&cur->refcount, memory_order_acquire) > 0u) {",
        "        uint32_t mask = atomic_load_explicit(&cur->packed_mask, memory_order_acquire);",
        "        while ((mask & bit) != 0u) {",
        "          if (atomic_compare_exchange_weak_explicit(&cur->packed_mask, &mask, mask & ~bit, memory_order_acq_rel, memory_order_acquire)) {",
        "            found = cur;",
        "            break;",
        "          }",
        "        }",
        "      }",
        "      break;",
        "    }",
        "  }",
        "  pthread_mutex_unlock(&triad_ring_reg_mu);",
        "  if (!found) return false;",
        "  triad_ring_reclaim_raw(found);",
        "  return true;",
        "}",
        "static TRIAD_UNUSED void triad_ring_untrack_raw(TriadCtx *ctx, const TriadRing *r, bool is_tx) {",
        "  if (!r) return;",
        "  triad_ctx_on_free(ctx, triad_ring_tag(r, is_tx), triad_ring_half_bytes(r->total_bytes, is_tx));",
        "}",
        "static TRIAD_UNUSED void triad_ring_track_raw(TriadCtx *ctx, const TriadRing *r, bool is_tx, const char *file, int32_t line, int32_t col) {",
        "  if (!r) return;",
        "  triad_ctx_on_alloc(ctx, triad_ring_tag(r, is_tx), triad_ring_half_bytes(r->total_bytes, is_tx), file, line, col);",
        "}",
        "static TRIAD_UNUSED bool triad_ring_push_raw(TriadRing *r, const void *val_ptr) {",
        "  if (!r) return false;",
        "  uint32_t tail = atomic_load_explicit(&r->tail, memory_order_relaxed);",
        "  uint32_t head = atomic_load_explicit(&r->head, memory_order_acquire);",
        "  if ((uint32_t)(tail - head) >= r->cap) return false;",
        "  uint32_t idx = tail & r->mask;",
        "  if (r->elem_size > 0u) {",
        "    triad_memcpy((uint8_t *)r + r->data_off + (size_t)idx * (size_t)r->elem_size, val_ptr, (size_t)r->elem_size);",
        "  }",
        "  atomic_store_explicit(&r->tail, tail + 1u, memory_order_release);",
        "  return true;",
        "}",
        "static TRIAD_UNUSED bool triad_ring_pop_raw(TriadRing *r, void *out_ptr) {",
        "  if (!r) return false;",
        "  uint32_t head = atomic_load_explicit(&r->head, memory_order_relaxed);",
        "  uint32_t tail = atomic_load_explicit(&r->tail, memory_order_acquire);",
        "  if (head == tail) return false;",
        "  uint32_t idx = head & r->mask;",
        "  if (r->elem_size > 0u) {",
        "    triad_memcpy(out_ptr, (const uint8_t *)r + r->data_off + (size_t)idx * (size_t)r->elem_size, (size_t)r->elem_size);",
        "  }",
        "  atomic_store_explicit(&r->head, head + 1u, memory_order_release);",
        "  return true;",
        "}",
        "#else",
        "static inline TRIAD_UNUSED void *triad_ring_tag_wasm(uint32_t id, bool is_tx) {",
        "  return (void *)(uintptr_t)(((id) << 2) | (is_tx ? 1u : 2u));",
        "}",
        "static inline TRIAD_UNUSED uint64_t triad_ring_half_bytes_wasm(uint64_t total, bool is_tx) {",
        "  uint64_t hi = (total + 1ULL) / 2ULL;",
        "  return is_tx ? hi : (total - hi);",
        "}",
        "static TRIAD_UNUSED uint32_t triad_ring_create_wasm(TriadCtx *ctx, uint32_t cap, uint32_t elem_size, uint32_t elem_align, int32_t line, int32_t col, const char *file) {",
        "  if (cap == 0u || cap > 0x80000000u || (cap & (cap - 1u)) != 0u) {",
        '    triad_set_trap(ctx, 14, line, col, "Ring capacity must be a power of 2 in 1..2^31", file);',
        "    return 0u;",
        "  }",
        "  uint64_t body = 192ULL + (uint64_t)cap * (uint64_t)elem_size;",
        "  if (body >= 4294967296ULL) {",
        '    triad_set_trap(ctx, 6, line, col, "allocation size overflow", file);',
        "    return 0u;",
        "  }",
        "  if (!triad_ctx_check_budget_alloc(ctx, body, line, col, file)) return 0u;",
        "  uint32_t id = triad_host_ring_create(cap, elem_size, elem_align);",
        '  if (id == 0u) { triad_set_trap(ctx, 6, line, col, "out of memory", file); return 0u; }',
        "  triad_ctx_on_alloc(ctx, triad_ring_tag_wasm(id, true), triad_ring_half_bytes_wasm(body, true), file, line, col);",
        "  triad_ctx_on_alloc(ctx, triad_ring_tag_wasm(id, false), triad_ring_half_bytes_wasm(body, false), file, line, col);",
        "  return id;",
        "}",
        "#endif",
        "",
      );
    }

    // 1. Emit struct typedefs in topological order
    for (const lay of this.ordered) {
      const t = lay.ty;
      if (t.k === "arena") {
        out.push(
          "#define TRIAD_ARENA_MAX_DEPTH 16u",
          "#define TRIAD_ARENA_HEADER_SIZE 144u",
          "typedef struct {",
          "  uint64_t next_gen;",
          "  uint64_t epoch_at[TRIAD_ARENA_MAX_DEPTH + 1u];",
          "} triad_arena_meta;",
          '_Static_assert(sizeof(triad_arena_meta) == TRIAD_ARENA_HEADER_SIZE, "triad_arena_meta size mismatch");',
          '_Static_assert((TRIAD_ARENA_HEADER_SIZE % 16u) == 0u, "TRIAD_ARENA_HEADER_SIZE must be 16B aligned");',
          "typedef struct {",
          "  uint8_t *buf;",
          "  uint32_t cap;",
          "  uint32_t offset;",
          "  uint32_t depth;",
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
          "  uint32_t depth;",
          "  uint64_t gen;",
          "} triad_arenabuf;",
          "",
        );
      } else if (t.k === "arenaMark") {
        out.push(
          "typedef struct {",
          "  uint32_t arena_id;",
          "  uint32_t offset;",
          "  uint32_t depth;",
          "  uint64_t gen;",
          "} triad_arenamark;",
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
          "  uint32_t alloc_bytes;",
          `} ${lay.cName};`,
          "",
        );
      } else if (t.k === "ptr") {
        if (t.inner.k === "fn") {
          out.push(`typedef ${cDecl(t, lay.cName)};`, "");
        } else if (t.inner.k === "void") {
          out.push(`typedef ${t.isConst ? "const " : ""}void *${lay.cName};`, "");
        } else {
          out.push(`typedef ${t.isConst ? "const " : ""}${this.cValType(t.inner)} *${lay.cName};`, "");
        }
      } else if (t.k === "chandle") {
        out.push(`typedef struct { ${this.cValType(ptrT(t.inner))} ptr; } ${lay.cName};`, "");
      } else if (t.k === "ringTx" || t.k === "ringRx") {
        out.push(
          "#ifndef TRIAD_FREESTANDING",
          `typedef struct { TriadRing *ring; } ${lay.cName};`,
          "#else",
          `typedef struct { uint32_t ring_id; uint32_t cap; } ${lay.cName};`,
          "#endif",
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
      } else if (lay.ty.k === "ringTx") {
        this.emitRingTxHelpers(lay, lay.ty, out);
      } else if (lay.ty.k === "ringRx") {
        this.emitRingRxHelpers(lay, lay.ty, out);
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
      const E = this.cValType(t.elem);
      out.push(
        `static TRIAD_UNUSED void ${dropName}(TriadCtx *ctx, ${T} *v) {`,
        "  if (v->data) {",
        `    uint64_t bytes = (uint64_t)v->cap * (uint64_t)sizeof(${E});`,
        "    triad_ctx_on_free(ctx, v->data, bytes);",
        "    triad_free(v->data);",
        "    v->data = NULL;",
        "    v->len = 0u;",
        "    v->cap = 0u;",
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
        "    triad_ctx_on_free(ctx, p->buf, (uint64_t)p->alloc_bytes);",
        "    triad_free(p->buf);",
        `    *p = (${T}){0};`,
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
        "    triad_ctx_on_free(ctx, a->buf, (uint64_t)a->cap);",
        "    triad_free(a->buf);",
        "    *a = (triad_arena){0};",
        "  }",
        "}",
        `static TRIAD_UNUSED int64_t ${countName}(const triad_arena *a) {`,
        "  return a->buf ? 1 : 0;",
        "}",
        "",
      );
      return;
    }

    if (t.k === "chandle") {
      out.push(
        `static TRIAD_UNUSED void ${dropName}(TriadCtx *ctx, ${T} *h) {`,
        "  (void)ctx;",
        "  h->ptr = NULL;",
        "}",
        `static TRIAD_UNUSED int64_t ${countName}(const ${T} *h) {`,
        "  (void)h;",
        "  return 0;",
        "}",
        "",
      );
      return;
    }

    if (t.k === "ringTx" || t.k === "ringRx") {
      const isTx = t.k === "ringTx";
      const E = this.cValType(t.elem);
      out.push(
        `static TRIAD_UNUSED void ${dropName}(TriadCtx *ctx, ${T} *r) {`,
        "#ifndef TRIAD_FREESTANDING",
        "  if (r->ring) {",
        `    triad_ring_drop_raw(ctx, r->ring, ${isTx ? "true" : "false"});`,
        "    r->ring = NULL;",
        "  }",
        "#else",
        "  if (r->ring_id) {",
        `    uint64_t body = 192ULL + (uint64_t)r->cap * (uint64_t)sizeof(${E});`,
        `    triad_ctx_on_free(ctx, triad_ring_tag_wasm(r->ring_id, ${isTx ? "true" : "false"}), triad_ring_half_bytes_wasm(body, ${isTx ? "true" : "false"}));`,
        `    triad_host_ring_drop(r->ring_id, ${isTx ? "1u" : "0u"});`,
        "    r->ring_id = 0u;",
        "    r->cap = 0u;",
        "  }",
        "#endif",
        "}",
        `static TRIAD_UNUSED int64_t ${countName}(const ${T} *r) {`,
        "#ifndef TRIAD_FREESTANDING",
        "  return r->ring ? 1 : 0;",
        "#else",
        "  return r->ring_id ? 1 : 0;",
        "#endif",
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
      out.push("  triad_memset(v, 0, sizeof(*v));", "}");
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
        "    triad_memset(v, 0, sizeof(*v));",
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
      out.push("  triad_memset(v, 0, sizeof(*v));", "}");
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
      out.push("    default: break;", "  }", "  triad_memset(v, 0, sizeof(*v));", "}");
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
      `static TRIAD_UNUSED void ${pfx}_fill_zero(${S} s) {`,
      `  if (s.len > 0u) triad_memset(s.data, 0, (size_t)s.len * sizeof(${E}));`,
      "}",
      `static TRIAD_UNUSED void ${pfx}_copy_from(TriadCtx *ctx, ${S} dst, ${S} src, bool checked, int32_t line, int32_t col, const char *file) {`,
      '  if (checked && dst.len != src.len) { triad_set_trap(ctx, 2, line, col, "slice length mismatch in copyFrom", file); return; }',
      "  if (dst.len > 0u) {",
      `    size_t bytes = (size_t)dst.len * sizeof(${E});`,
      "    if (triad_ranges_overlap(dst.data, bytes, src.data, bytes)) {",
      '      triad_set_trap(ctx, 13, line, col, "overlapping slices in copyFrom", file);',
      "      return;",
      "    }",
      "    triad_memcpy(dst.data, src.data, bytes);",
      "  }",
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
    const ez = this.cZeroInit(ty.elem);
    const pfx = `triad_vec_${lay.id}`;
    out.push(
      `static TRIAD_UNUSED ${V} ${pfx}_create(TriadCtx *ctx, uint32_t cap, int32_t line, int32_t col, const char *file) {`,
      "  uint32_t init_cap = cap < 4u ? 4u : cap;",
      `  uint64_t bytes = (uint64_t)init_cap * (uint64_t)sizeof(${E});`,
      "  if (bytes >= 4294967296ULL) {",
      `    triad_set_trap(ctx, 6, line, col, "allocation size overflow", file);`,
      `    return (${V}){ NULL, 0u, 0u };`,
      "  }",
      `  if (!triad_ctx_check_budget_alloc(ctx, bytes, line, col, file)) return (${V}){ NULL, 0u, 0u };`,
      `  ${E} *p = (${E} *)triad_malloc((size_t)bytes);`,
      `  if (!p) { triad_set_trap(ctx, 6, line, col, "out of memory", file); return (${V}){ NULL, 0u, 0u }; }`,
      "  triad_ctx_on_alloc(ctx, p, bytes, file, line, col);",
      `  return (${V}){ p, 0u, init_cap };`,
      "}",
      `static TRIAD_UNUSED ${V} ${pfx}_filled(TriadCtx *ctx, uint32_t len, ${E} val, int32_t line, int32_t col, const char *file) {`,
      `  ${V} v = ${pfx}_create(ctx, len, line, col, file);`,
      "  if (ctx->trap_code) return v;",
      "  for (uint32_t i = 0u; i < len; i++) v.data[i] = val;",
      "  v.len = len;",
      "  return v;",
      "}",
      `static TRIAD_UNUSED ${V} ${pfx}_filled_zero(TriadCtx *ctx, uint32_t len, int32_t line, int32_t col, const char *file) {`,
      "  uint32_t init_cap = len < 4u ? 4u : len;",
      `  uint64_t bytes = (uint64_t)init_cap * (uint64_t)sizeof(${E});`,
      "  if (bytes >= 4294967296ULL) {",
      `    triad_set_trap(ctx, 6, line, col, "allocation size overflow", file);`,
      `    return (${V}){ NULL, 0u, 0u };`,
      "  }",
      `  if (!triad_ctx_check_budget_alloc(ctx, bytes, line, col, file)) return (${V}){ NULL, 0u, 0u };`,
      `  ${E} *p = (${E} *)triad_calloc((size_t)init_cap, sizeof(${E}));`,
      `  if (!p) { triad_set_trap(ctx, 6, line, col, "out of memory", file); return (${V}){ NULL, 0u, 0u }; }`,
      "  triad_ctx_on_alloc(ctx, p, bytes, file, line, col);",
      `  return (${V}){ p, len, init_cap };`,
      "}",
      `static TRIAD_UNUSED void ${pfx}_reserve(TriadCtx *ctx, ${V} *v, uint32_t min_cap, int32_t line, int32_t col, const char *file) {`,
      "  if (min_cap <= v->cap) return;",
      `  uint64_t new_bytes = (uint64_t)min_cap * (uint64_t)sizeof(${E});`,
      "  if (new_bytes >= 4294967296ULL) {",
      `    triad_set_trap(ctx, 6, line, col, "allocation size overflow", file);`,
      "    return;",
      "  }",
      `  uint64_t old_bytes = (uint64_t)v->cap * (uint64_t)sizeof(${E});`,
      "  if (!triad_ctx_check_budget_realloc(ctx, old_bytes, new_bytes, line, col, file)) return;",
      `  uintptr_t old_addr = (uintptr_t)v->data;`,
      `  ${E} *np = (${E} *)triad_realloc(v->data, (size_t)new_bytes);`,
      `  if (!np) { triad_set_trap(ctx, 6, line, col, "out of memory", file); return; }`,
      "  triad_ctx_on_realloc(ctx, old_addr, np, old_bytes, new_bytes, file, line, col);",
      "  v->data = np;",
      "  v->cap = min_cap;",
      "}",
      `static TRIAD_UNUSED void ${pfx}_push(TriadCtx *ctx, ${V} *v, ${E} val, int32_t line, int32_t col, const char *file) {`,
      "  if (v->len >= v->cap) {",
      "    uint64_t next64 = v->cap ? (uint64_t)v->cap * 2ULL : 4ULL;",
      `    if (next64 > UINT32_MAX || next64 * (uint64_t)sizeof(${E}) >= 4294967296ULL) {`,
      `      triad_set_trap(ctx, 6, line, col, "allocation size overflow", file); return;`,
      "    }",
      `    ${pfx}_reserve(ctx, v, (uint32_t)next64, line, col, file);`,
      "    if (ctx->trap_code) return;",
      "  }",
      "  v->data[v->len++] = val;",
      "}",
      `static TRIAD_UNUSED bool ${pfx}_try_push(${V} *v, ${E} val) {`,
      "  if (v->len >= v->cap) return false;",
      "  v->data[v->len++] = val;",
      "  return true;",
      "}",
      `static TRIAD_UNUSED ${O} ${pfx}_pop(${V} *v) {`,
      `  if (v->len == 0u) return (${O}){0};`,
      "  v->len--;",
      `  ${O} r = {0};`,
      "  r.some = true;",
      "  r.val = v->data[v->len];",
      "  return r;",
      "}",
      `static TRIAD_UNUSED ${E} ${pfx}_swap_remove(TriadCtx *ctx, ${V} *v, uint32_t i, bool checked, int32_t line, int32_t col, const char *file) {`,
      `  if (checked && i >= v->len) { triad_set_trap(ctx, 2, line, col, "index out of bounds", file); return ${ez}; }`,
      `  ${E} out = v->data[i];`,
      "  v->len--;",
      "  if (i < v->len) v->data[i] = v->data[v->len];",
      "  return out;",
      "}",
      `static TRIAD_UNUSED void ${pfx}_extend_from_slice(TriadCtx *ctx, ${V} *v, ${S} src, int32_t line, int32_t col, const char *file) {`,
      "  if (src.len == 0u) return;",
      `  size_t src_bytes = (size_t)src.len * sizeof(${E});`,
      `  size_t dst_cap_bytes = (size_t)v->cap * sizeof(${E});`,
      "  if (triad_ranges_overlap(v->data, dst_cap_bytes, src.data, src_bytes)) {",
      '    triad_set_trap(ctx, 13, line, col, "overlapping slice in extendFromSlice", file);',
      "    return;",
      "  }",
      "  uint64_t need64 = (uint64_t)v->len + (uint64_t)src.len;",
      `  if (need64 > UINT32_MAX || need64 * (uint64_t)sizeof(${E}) >= 4294967296ULL) {`,
      `    triad_set_trap(ctx, 6, line, col, "allocation size overflow", file);`,
      "    return;",
      "  }",
      "  uint32_t need_len = (uint32_t)need64;",
      "  if (need_len > v->cap) {",
      "    uint64_t dbl = v->cap ? (uint64_t)v->cap * 2ULL : 4ULL;",
      `    uint32_t next_cap = (dbl > UINT32_MAX || dbl * (uint64_t)sizeof(${E}) >= 4294967296ULL || dbl < need64) ? need_len : (uint32_t)dbl;`,
      `    ${pfx}_reserve(ctx, v, next_cap, line, col, file);`,
      "    if (ctx->trap_code) return;",
      "  }",
      "  triad_memcpy(v->data + v->len, src.data, src_bytes);",
      "  v->len = need_len;",
      "}",
      `static TRIAD_UNUSED void ${pfx}_clear(${V} *v) { v->len = 0u; }`,
      `static inline TRIAD_UNUSED ${S} ${pfx}_as_slice(const ${V} *v) { return (${S}){ v->data, v->len }; }`,
      `static TRIAD_UNUSED ${V} ${pfx}_restore(TriadCtx *ctx, const void *src, uint32_t len, uint32_t cap, int32_t line, int32_t col, const char *file) {`,
      `  if (len > cap) { triad_set_trap(ctx, 3, line, col, "invalid transferred Vec", file); return (${V}){ NULL, 0u, 0u }; }`,
      `  ${V} v = ${pfx}_create(ctx, cap, line, col, file);`,
      `  if (ctx->trap_code) return (${V}){ NULL, 0u, 0u };`,
      `  if (len > 0u) { triad_memcpy(v.data, src, (size_t)len * sizeof(${E})); v.len = len; }`,
      "  return v;",
      "}",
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
      "  if ((ctx->next_container_id & 0xFFFFFu) == 0xFFFFFu) {",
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
      `  if (!triad_ctx_check_budget_alloc(ctx, total, line, col, file)) return (${P}){0};`,
      "  size_t alloc_sz = total == 0ULL ? 1u : (size_t)total;",
      "  uint8_t *raw = (uint8_t *)triad_malloc(alloc_sz);",
      `  if (!raw) { triad_set_trap(ctx, 6, line, col, "out of memory", file); return (${P}){0}; }`,
      `  ${P} p = {0};`,
      "  p.buf = raw;",
      "  p.cap = cap;",
      "  p.id = ++ctx->next_container_id;",
      "  p.alloc_bytes = (uint32_t)total;",
      "  if (cap > 0u) {",
      `    p.values = (${E} *)(void *)raw;`,
      "    p.gens = (uint32_t *)(void *)(raw + off_gens);",
      "    p.free_stack = (uint32_t *)(void *)(raw + off_free);",
      "    p.used = raw + off_used;",
      "    triad_memset(p.used, 0, (size_t)cap);",
      "    for (uint32_t i = 0u; i < cap; i++) {",
      "      p.gens[i] = 1u;",
      "      p.free_stack[i] = cap - 1u - i;",
      "    }",
      "    p.free_top = cap;",
      "  }",
      "  triad_ctx_on_alloc(ctx, raw, total, file, line, col);",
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
      `static TRIAD_UNUSED void ${pfx}_clear(${P} *p) {`,
      "  if (!p->buf || p->len == 0u) return;",
      "  for (uint32_t i = 0u; i < p->cap; i++) {",
      "    if (p->used[i] != 0u) {",
      "      p->used[i] = 0u;",
      "      if (p->gens[i] < UINT32_MAX) {",
      "        p->gens[i]++;",
      "        p->free_stack[p->free_top++] = i;",
      "      }",
      "    }",
      "  }",
      "  p->len = 0u;",
      "}",
      `static TRIAD_UNUSED ${OH} ${pfx}_first_handle(const ${P} *p) {`,
      `  if (!p->buf || p->len == 0u) return (${OH}){0};`,
      "  for (uint32_t i = 0u; i < p->cap; i++) {",
      "    if (p->used[i] != 0u) {",
      `      ${OH} r = {0};`,
      "      r.some = true;",
      `      r.val = (${H}){ p->id, i, p->gens[i] };`,
      "      return r;",
      "    }",
      "  }",
      `  return (${OH}){0};`,
      "}",
      `static TRIAD_UNUSED ${OH} ${pfx}_next_handle(TriadCtx *ctx, const ${P} *p, ${H} h, int32_t line, int32_t col, const char *file) {`,
      "  if (!p->buf || h.pool_id != p->id || h.index >= p->cap || h.gen == 0u) {",
      `    triad_set_trap(ctx, 11, line, col, "invalid Pool handle", file);`,
      `    return (${OH}){0};`,
      "  }",
      "  for (uint32_t i = h.index + 1u; i < p->cap; i++) {",
      "    if (p->used[i] != 0u) {",
      `      ${OH} r = {0};`,
      "      r.some = true;",
      `      r.val = (${H}){ p->id, i, p->gens[i] };`,
      "      return r;",
      "    }",
      "  }",
      `  return (${OH}){0};`,
      "}",
      `static TRIAD_UNUSED ${P} ${pfx}_restore(TriadCtx *ctx, const void *src, uint32_t alloc_bytes, uint32_t cap, uint32_t len, uint32_t free_top, uint32_t id, int32_t line, int32_t col, const char *file) {`,
      `  uint64_t val_bytes = (uint64_t)cap * (uint64_t)sizeof(${E});`,
      "  uint64_t align_u32 = (uint64_t)_Alignof(uint32_t);",
      "  uint64_t off_gens = (val_bytes + align_u32 - 1ULL) & ~(align_u32 - 1ULL);",
      "  uint64_t off_free = off_gens + (uint64_t)cap * (uint64_t)sizeof(uint32_t);",
      "  uint64_t off_used = off_free + (uint64_t)cap * (uint64_t)sizeof(uint32_t);",
      "  uint64_t total = off_used + (uint64_t)cap;",
      `  if (total < off_used || total != (uint64_t)alloc_bytes || len > cap || free_top > cap || (uint64_t)len + (uint64_t)free_top > (uint64_t)cap || (total > 0ULL && !src)) { triad_set_trap(ctx, 3, line, col, "invalid transferred Pool", file); return (${P}){0}; }`,
      `  if (!triad_ctx_check_budget_alloc(ctx, total, line, col, file)) return (${P}){0};`,
      "  size_t alloc_sz = total == 0ULL ? 1u : (size_t)total;",
      "  uint8_t *raw = (uint8_t *)triad_malloc(alloc_sz);",
      `  if (!raw) { triad_set_trap(ctx, 6, line, col, "out of memory", file); return (${P}){0}; }`,
      "  if (total > 0ULL) triad_memcpy(raw, src, (size_t)total);",
      `  ${P} p = {0};`,
      "  p.buf = raw;",
      "  p.cap = cap;",
      "  p.len = len;",
      "  p.free_top = free_top;",
      "  p.id = id;",
      "  p.alloc_bytes = alloc_bytes;",
      "  if (cap > 0u) {",
      `    p.values = (${E} *)(void *)raw;`,
      "    p.gens = (uint32_t *)(void *)(raw + off_gens);",
      "    p.free_stack = (uint32_t *)(void *)(raw + off_free);",
      "    p.used = raw + off_used;",
      "    bool ok = true;",
      "    uint32_t used_count = 0u;",
      "    for (uint32_t i = 0u; i < cap; i++) {",
      "      if (p.used[i] > 1u || p.gens[i] == 0u) { ok = false; break; }",
      "      if (p.used[i] == 1u) used_count++;",
      "    }",
      "    if (ok && used_count != len) ok = false;",
      "    for (uint32_t i = 0u; ok && i < free_top; i++) {",
      "      uint32_t idx = p.free_stack[i];",
      "      if (idx >= cap || p.used[idx] != 0u) { ok = false; break; }",
      "      p.used[idx] = 2u;",
      "    }",
      "    for (uint32_t i = 0u; i < cap; i++) {",
      "      if (p.used[i] == 2u) p.used[i] = 0u;",
      "    }",
      "    if (!ok) {",
      "      triad_free(raw);",
      `      triad_set_trap(ctx, 3, line, col, "invalid transferred Pool", file);`,
      `      return (${P}){0};`,
      "    }",
      "  }",
      "  if ((id & 0xFFF00000u) == (ctx->next_container_id & 0xFFF00000u) && id > ctx->next_container_id) ctx->next_container_id = id;",
      "  triad_ctx_on_alloc(ctx, raw, total, file, line, col);",
      "  return p;",
      "}",
      "",
    );
  }

  private emitArenaBaseHelpers(out: string[]): void {
    const OM = this.cValType(optionT(ARENA_MARK_T, "undefined"));
    out.push(
      "static TRIAD_UNUSED triad_arena triad_arena_create(TriadCtx *ctx, uint32_t bytes, int32_t line, int32_t col, const char *file) {",
      "  if ((ctx->next_container_id & 0xFFFFFu) == 0xFFFFFu) {",
      '    triad_set_trap(ctx, 6, line, col, "container id overflow", file);',
      "    return (triad_arena){0};",
      "  }",
      "  uint64_t total = (uint64_t)TRIAD_ARENA_HEADER_SIZE + (uint64_t)bytes;",
      "  if (total >= 4294967296ULL) {",
      '    triad_set_trap(ctx, 6, line, col, "allocation size overflow", file);',
      "    return (triad_arena){0};",
      "  }",
      "  if (!triad_ctx_check_budget_alloc(ctx, (uint64_t)bytes, line, col, file)) return (triad_arena){0};",
      "  uint8_t *p = (uint8_t *)triad_malloc((size_t)total);",
      '  if (!p) { triad_set_trap(ctx, 6, line, col, "out of memory", file); return (triad_arena){0}; }',
      "  triad_arena_meta *meta = (triad_arena_meta *)(void *)p;",
      "  triad_memset(meta, 0, sizeof(*meta));",
      "  meta->next_gen = 1ULL;",
      "  meta->epoch_at[0] = 1ULL;",
      "  triad_ctx_on_alloc(ctx, p, (uint64_t)bytes, file, line, col);",
      "  return (triad_arena){ p, bytes, 0u, 0u, ++ctx->next_container_id };",
      "}",
      "static TRIAD_UNUSED void triad_arena_reset(triad_arena *a) {",
      "  if (!a->buf) return;",
      "  triad_arena_meta *meta = (triad_arena_meta *)(void *)a->buf;",
      "  a->offset = 0u;",
      "  a->depth = 0u;",
      "  meta->epoch_at[0] = ++meta->next_gen;",
      "}",
      `static TRIAD_UNUSED ${OM} triad_arena_mark(triad_arena *a) {`,
      `  if (!a->buf || a->depth >= TRIAD_ARENA_MAX_DEPTH) return (${OM}){0};`,
      "  triad_arena_meta *meta = (triad_arena_meta *)(void *)a->buf;",
      "  uint32_t new_depth = a->depth + 1u;",
      "  uint64_t gen = ++meta->next_gen;",
      "  a->depth = new_depth;",
      "  meta->epoch_at[new_depth] = gen;",
      `  ${OM} r = {0};`,
      "  r.some = true;",
      "  r.val = (triad_arenamark){ a->id, a->offset, new_depth, gen };",
      "  return r;",
      "}",
      "static TRIAD_UNUSED void triad_arena_rewind(TriadCtx *ctx, triad_arena *a, triad_arenamark m, int32_t line, int32_t col, const char *file) {",
      "  if (!a->buf || m.arena_id != a->id || m.depth == 0u || m.depth > a->depth || m.depth > TRIAD_ARENA_MAX_DEPTH || m.offset > a->offset) {",
      '    triad_set_trap(ctx, 12, line, col, "invalid ArenaMark", file);',
      "    return;",
      "  }",
      "  const triad_arena_meta *meta = (const triad_arena_meta *)(const void *)a->buf;",
      "  if (meta->epoch_at[m.depth] != m.gen) {",
      '    triad_set_trap(ctx, 12, line, col, "invalid ArenaMark", file);',
      "    return;",
      "  }",
      "  a->offset = m.offset;",
      "  a->depth = m.depth - 1u;",
      "}",
      "static TRIAD_UNUSED triad_arena triad_arena_restore(TriadCtx *ctx, const void *src, uint32_t cap, uint32_t offset, uint32_t depth, uint32_t id, int32_t line, int32_t col, const char *file) {",
      "  if (offset > cap || depth > TRIAD_ARENA_MAX_DEPTH || id == 0u || !src) {",
      '    triad_set_trap(ctx, 3, line, col, "invalid transferred Arena", file);',
      "    return (triad_arena){0};",
      "  }",
      "  triad_arena_meta meta_chk;",
      "  triad_memcpy(&meta_chk, src, sizeof(meta_chk));",
      "  bool meta_ok = meta_chk.next_gen >= 1ULL && meta_chk.epoch_at[0] >= 1ULL && meta_chk.epoch_at[0] <= meta_chk.next_gen;",
      "  for (uint32_t d = 1u; meta_ok && d <= depth; d++) {",
      "    if (meta_chk.epoch_at[d] <= meta_chk.epoch_at[d - 1u] || meta_chk.epoch_at[d] > meta_chk.next_gen) meta_ok = false;",
      "  }",
      "  if (!meta_ok) {",
      '    triad_set_trap(ctx, 3, line, col, "invalid transferred Arena", file);',
      "    return (triad_arena){0};",
      "  }",
      "  uint64_t total = (uint64_t)TRIAD_ARENA_HEADER_SIZE + (uint64_t)cap;",
      "  if (total >= 4294967296ULL) {",
      '    triad_set_trap(ctx, 6, line, col, "allocation size overflow", file);',
      "    return (triad_arena){0};",
      "  }",
      "  if (!triad_ctx_check_budget_alloc(ctx, (uint64_t)cap, line, col, file)) return (triad_arena){0};",
      "  uint8_t *p = (uint8_t *)triad_malloc((size_t)total);",
      '  if (!p) { triad_set_trap(ctx, 6, line, col, "out of memory", file); return (triad_arena){0}; }',
      "  if (src) triad_memcpy(p, src, (size_t)total);",
      "  if ((id & 0xFFF00000u) == (ctx->next_container_id & 0xFFF00000u) && id > ctx->next_container_id) ctx->next_container_id = id;",
      "  triad_ctx_on_alloc(ctx, p, (uint64_t)cap, file, line, col);",
      "  return (triad_arena){ p, cap, offset, depth, id };",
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
      `  if (!a->buf) return (${OB}){0};`,
      `  uint64_t align = (uint64_t)_Alignof(${E});`,
      "  uint64_t aligned = ((uint64_t)a->offset + align - 1ULL) & ~(align - 1ULL);",
      `  uint64_t need = (uint64_t)len * (uint64_t)sizeof(${E});`,
      "  uint64_t end = aligned + need;",
      `  if (end < aligned || end > (uint64_t)a->cap) return (${OB}){0};`,
      "  if (len > 0u) {",
      `    ${E} *dst = (${E} *)(void *)(a->buf + TRIAD_ARENA_HEADER_SIZE + aligned);`,
      "    for (uint32_t i = 0u; i < len; i++) dst[i] = init;",
      "  }",
      "  a->offset = (uint32_t)end;",
      "  const triad_arena_meta *meta = (const triad_arena_meta *)(const void *)a->buf;",
      `  ${OB} r = {0};`,
      "  r.some = true;",
      "  r.val = (triad_arenabuf){ a->id, (uint32_t)aligned, len, a->depth, meta->epoch_at[a->depth] };",
      "  return r;",
      "}",
      `static TRIAD_UNUSED ${OB} ${allocFn}_zero(triad_arena *a, uint32_t len) {`,
      `  if (!a->buf) return (${OB}){0};`,
      `  uint64_t align = (uint64_t)_Alignof(${E});`,
      "  uint64_t aligned = ((uint64_t)a->offset + align - 1ULL) & ~(align - 1ULL);",
      `  uint64_t need = (uint64_t)len * (uint64_t)sizeof(${E});`,
      "  uint64_t end = aligned + need;",
      `  if (end < aligned || end > (uint64_t)a->cap) return (${OB}){0};`,
      "  if (len > 0u) {",
      "    triad_memset(a->buf + TRIAD_ARENA_HEADER_SIZE + aligned, 0, (size_t)need);",
      "  }",
      "  a->offset = (uint32_t)end;",
      "  const triad_arena_meta *meta = (const triad_arena_meta *)(const void *)a->buf;",
      `  ${OB} r = {0};`,
      "  r.some = true;",
      "  r.val = (triad_arenabuf){ a->id, (uint32_t)aligned, len, a->depth, meta->epoch_at[a->depth] };",
      "  return r;",
      "}",
      `static TRIAD_UNUSED ${S} ${viewFn}(TriadCtx *ctx, const triad_arena *a, triad_arenabuf buf, int32_t line, int32_t col, const char *file) {`,
      "  if (!a->buf || buf.arena_id != a->id || buf.depth > a->depth || buf.depth > TRIAD_ARENA_MAX_DEPTH) {",
      `    triad_set_trap(ctx, 12, line, col, "invalid ArenaBuf", file);`,
      `    return (${S}){ NULL, 0u };`,
      "  }",
      "  const triad_arena_meta *meta = (const triad_arena_meta *)(const void *)a->buf;",
      "  if (meta->epoch_at[buf.depth] != buf.gen) {",
      `    triad_set_trap(ctx, 12, line, col, "invalid ArenaBuf", file);`,
      `    return (${S}){ NULL, 0u };`,
      "  }",
      `  uint64_t end = (uint64_t)buf.offset + (uint64_t)buf.len * (uint64_t)sizeof(${E});`,
      `  if (end < (uint64_t)buf.offset || end > (uint64_t)a->offset || (buf.offset % (uint32_t)_Alignof(${E})) != 0u) {`,
      `    triad_set_trap(ctx, 12, line, col, "invalid ArenaBuf", file);`,
      `    return (${S}){ NULL, 0u };`,
      "  }",
      `  ${E} *ptr = buf.len > 0u ? (${E} *)(void *)(a->buf + TRIAD_ARENA_HEADER_SIZE + buf.offset) : NULL;`,
      `  return (${S}){ ptr, buf.len };`,
      "}",
      "",
    );
  }

  private emitRingTxHelpers(
    lay: RegisteredLayout,
    ty: Extract<StrictType, { readonly k: "ringTx" }>,
    out: string[],
  ): void {
    const T = lay.cName;
    const E = this.cValType(ty.elem);
    const pfx = `triad_ring_tx_${lay.id}`;
    out.push(
      `static TRIAD_UNUSED uint32_t ${pfx}_cap(const ${T} *r) {`,
      "#ifndef TRIAD_FREESTANDING",
      "  return r->ring ? r->ring->cap : 0u;",
      "#else",
      "  return r->cap;",
      "#endif",
      "}",
      `static TRIAD_UNUSED bool ${pfx}_push(${T} *r, ${E} val) {`,
      "#ifndef TRIAD_FREESTANDING",
      "  return triad_ring_push_raw(r->ring, &val);",
      "#else",
      `  return r->ring_id ? (triad_host_ring_push(r->ring_id, &val, (uint32_t)sizeof(${E})) != 0u) : false;`,
      "#endif",
      "}",
      "",
    );
    const pairLay = this.layoutOf(ringPairT(ty.elem));
    if (pairLay) {
      const P = pairLay.cName;
      out.push(
        `static TRIAD_UNUSED ${P} ${pfx}_create_pair(TriadCtx *ctx, uint32_t cap, int32_t line, int32_t col, const char *file) {`,
        "#ifndef TRIAD_FREESTANDING",
        `  TriadRing *r = triad_ring_create_raw(ctx, cap, (uint32_t)sizeof(${E}), (uint32_t)_Alignof(${E}), line, col, file);`,
        `  if (!r) return (${P}){0};`,
        `  ${P} p = {0};`,
        "  p.f_tx.ring = r;",
        "  p.f_rx.ring = r;",
        "  return p;",
        "#else",
        `  uint32_t id = triad_ring_create_wasm(ctx, cap, (uint32_t)sizeof(${E}), (uint32_t)_Alignof(${E}), line, col, file);`,
        `  if (!id) return (${P}){0};`,
        `  ${P} p = {0};`,
        "  p.f_tx.ring_id = id;",
        "  p.f_tx.cap = cap;",
        "  p.f_rx.ring_id = id;",
        "  p.f_rx.cap = cap;",
        "  return p;",
        "#endif",
        "}",
        "",
      );
    }
  }

  private emitRingRxHelpers(
    lay: RegisteredLayout,
    ty: Extract<StrictType, { readonly k: "ringRx" }>,
    out: string[],
  ): void {
    const T = lay.cName;
    const E = this.cValType(ty.elem);
    const OE = this.cValType(optionT(ty.elem, "undefined"));
    const pfx = `triad_ring_rx_${lay.id}`;
    out.push(
      `static TRIAD_UNUSED uint32_t ${pfx}_cap(const ${T} *r) {`,
      "#ifndef TRIAD_FREESTANDING",
      "  return r->ring ? r->ring->cap : 0u;",
      "#else",
      "  return r->cap;",
      "#endif",
      "}",
      `static TRIAD_UNUSED ${OE} ${pfx}_pop(${T} *r) {`,
      `  ${OE} out = {0};`,
      "#ifndef TRIAD_FREESTANDING",
      "  if (triad_ring_pop_raw(r->ring, &out.val)) out.some = true;",
      "#else",
      `  if (r->ring_id && triad_host_ring_pop(r->ring_id, &out.val, (uint32_t)sizeof(${E})) != 0u) out.some = true;`,
      "#endif",
      "  return out;",
      "}",
      "",
    );
  }
}

/** Normalizes `usize` -> `u32` for integer helper lookup. */
export function canonicalIntHelperName(name: NumType): string {
  return name === "usize" ? "u32" : name;
}

const INT_BITS: Partial<Record<NumType, number>> = {
  i8: 8,
  u8: 8,
  i16: 16,
  u16: 16,
  i32: 32,
  u32: 32,
  usize: 32,
  i64: 64,
  u64: 64,
};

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
  const fromBits = INT_BITS[from];
  const toBits = INT_BITS[to];
  const fromSigned = isSignedIntNum(from);
  const toSigned = isSignedIntNum(to);
  if (
    fromBits !== undefined &&
    toBits !== undefined &&
    ((fromSigned === toSigned && fromBits <= toBits) || (!fromSigned && toSigned && fromBits < toBits))
  ) {
    return { expr: `((${cNumType(to)})(${valExpr}))`, fallible: false };
  }
  if (fromSigned) {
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
