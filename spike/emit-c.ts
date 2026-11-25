import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SyntaxKind, type SourceFile, type ts } from "@triad/compiler";
import type { IrExpr, IrFn, IrModule, IrStmt, IrType } from "./ir.ts";

function cType(ty: IrType): string {
  if (typeof ty === "object") {
    if (ty.k === "vec") return "triad_vec_f32";
    if (ty.k === "slice") return "triad_slice_f32";
    return "int32_t";
  }
  switch (ty) {
    case "f32": return "float";
    case "f64": return "double";
    case "i32": return "int32_t";
    case "u32":
    case "usize": return "uint32_t";
    case "bool": return "bool";
    case "void": return "void";
  }
}

function defaultCRet(ty: IrType): string {
  if (typeof ty === "object") {
    if (ty.k === "vec") return "(triad_vec_f32){ NULL, 0, 0 }";
    if (ty.k === "slice") return "(triad_slice_f32){ NULL, 0 }";
    return "0";
  }
  switch (ty) {
    case "f32": return "0.0f";
    case "f64": return "0.0";
    case "bool": return "false";
    case "void": return "";
    default: return "0";
  }
}

function emitExpr(e: IrExpr): string {
  switch (e.k) {
    case "lit": {
      if (e.ty === "bool") return e.value ? "true" : "false";
      if (e.ty === "f32") {
        const s = Number.isInteger(e.value) ? `${e.value}.0f` : `${e.value}f`;
        return s;
      }
      if (e.ty === "f64") return Number.isInteger(e.value) ? `${e.value}.0` : `${e.value}`;
      if (e.ty === "u32" || e.ty === "usize") return `${e.value}u`;
      return `${e.value}`;
    }
    case "var":
      return e.name;
    case "bin":
      return `(${emitExpr(e.left)} ${e.op === "===" ? "==" : e.op === "!==" ? "!=" : e.op} ${emitExpr(e.right)})`;
    case "cast":
      return `((${cType(e.ty)})(${emitExpr(e.expr)}))`;
    case "vecCreate":
      return `triad_vec_create_f32(${emitExpr(e.cap)}, ${e.line}, ${e.col})`;
    case "sliceGet": {
      const target = e.isVec ? `triad_vec_as_slice_f32(&${emitExpr(e.target)})` : emitExpr(e.target);
      return `triad_slice_get_f32(${target}, ${emitExpr(e.index)}, ${e.line}, ${e.col})`;
    }
    case "len":
      return `${emitExpr(e.target)}.len`;
    case "call": {
      const args = e.args.map((a) =>
        a.asSlice ? `triad_vec_as_slice_f32(&${emitExpr(a.expr)})` : emitExpr(a.expr),
      );
      return `triad_fn_${e.fn}(${args.join(", ")})`;
    }
  }
}

function emitStmts(stmts: readonly IrStmt[], retTy: IrType, indent: string, out: string[]): void {
  for (const s of stmts) {
    switch (s.k) {
      case "let": {
        const prefix = typeof s.ty === "object" && s.ty.k === "vec" ? "" : `${cType(s.ty)} `;
        out.push(`${indent}${prefix}${s.name} = ${emitExpr(s.init)};`);
        out.push(`${indent}if (triad_trap_code) goto __triad_cleanup;`);
        break;
      }
      case "assign":
        out.push(`${indent}${s.name} = ${emitExpr(s.value)};`);
        out.push(`${indent}if (triad_trap_code) goto __triad_cleanup;`);
        break;
      case "vecPush":
        out.push(`${indent}triad_vec_push_f32(&${s.target}, ${emitExpr(s.value)}, ${s.line}, ${s.col});`);
        out.push(`${indent}if (triad_trap_code) goto __triad_cleanup;`);
        break;
      case "requires":
        out.push(`${indent}if (!(${emitExpr(s.cond)})) { triad_set_trap(4, ${s.line}, ${s.col}); goto __triad_cleanup; }`);
        break;
      case "if":
        out.push(`${indent}if (${emitExpr(s.cond)}) {`);
        emitStmts(s.then, retTy, indent + "  ", out);
        out.push(`${indent}}`);
        if (s.else) {
          out.push(`${indent}else {`);
          emitStmts(s.else, retTy, indent + "  ", out);
          out.push(`${indent}}`);
        }
        break;
      case "for":
        out.push(`${indent}for (${cType(s.varTy)} ${s.varName} = ${emitExpr(s.init)}; ${emitExpr(s.cond)}; ${s.stepName} ${s.stepOp} ${emitExpr(s.stepVal)}) {`);
        emitStmts(s.body, retTy, indent + "  ", out);
        out.push(`${indent}}`);
        break;
      case "drop":
        out.push(`${indent}triad_vec_drop_f32(&${s.name});`);
        break;
      case "return":
        if (s.value && retTy !== "void") {
          out.push(`${indent}{`);
          out.push(`${indent}  ${cType(retTy)} __ret = ${emitExpr(s.value)};`);
          out.push(`${indent}  if (triad_trap_code) goto __triad_cleanup;`);
          emitStmts(s.drops, retTy, indent + "  ", out);
          out.push(`${indent}  return __ret;`);
          out.push(`${indent}}`);
        } else {
          emitStmts(s.drops, retTy, indent, out);
          out.push(`${indent}return;`);
        }
        break;
    }
  }
}

function emitSharedRuntimeAndFns(mod: IrModule): string {
  const lines: string[] = [
    "static int32_t triad_trap_code = 0;",
    "static int32_t triad_trap_line = 0;",
    "static int32_t triad_trap_col = 0;",
    "static int64_t triad_live_allocs = 0;",
    "",
    "static void triad_set_trap(int32_t code, int32_t line, int32_t col) {",
    "  if (!triad_trap_code) { triad_trap_code = code; triad_trap_line = line; triad_trap_col = col; }",
    "}",
    "",
    "typedef struct { float *data; uint32_t len; uint32_t cap; } triad_vec_f32;",
    "typedef struct { float *data; uint32_t len; } triad_slice_f32;",
    "",
    "static triad_vec_f32 triad_vec_create_f32(uint32_t cap, int32_t line, int32_t col) {",
    "  if ((uint64_t)cap * sizeof(float) >= 4294967296ULL) {",
    "    triad_set_trap(6, line, col);",
    "    return (triad_vec_f32){ NULL, 0, 0 };",
    "  }",
    "  uint32_t init_cap = cap < 4u ? 4u : cap;",
    "  float *p = (float *)triad_malloc((size_t)init_cap * sizeof(float));",
    "  if (!p) { triad_set_trap(6, line, col); return (triad_vec_f32){ NULL, 0, 0 }; }",
    "  triad_live_allocs++;",
    "  return (triad_vec_f32){ p, 0, init_cap };",
    "}",
    "",
    "static void triad_vec_push_f32(triad_vec_f32 *v, float x, int32_t line, int32_t col) {",
    "  if (v->len >= v->cap) {",
    "    uint64_t next64 = v->cap ? (uint64_t)v->cap * 2ULL : 4ULL;",
    "    if (next64 * sizeof(float) >= 4294967296ULL) { triad_set_trap(6, line, col); return; }",
    "    uint32_t next_cap = (uint32_t)next64;",
    "    float *np = (float *)triad_realloc(v->data, (size_t)next_cap * sizeof(float));",
    "    if (!np) { triad_set_trap(6, line, col); return; }",
    "    v->data = np;",
    "    v->cap = next_cap;",
    "  }",
    "  v->data[v->len++] = x;",
    "}",
    "",
    "static void triad_vec_drop_f32(triad_vec_f32 *v) {",
    "  if (v->data) {",
    "    triad_free(v->data);",
    "    v->data = NULL;",
    "    v->len = 0;",
    "    v->cap = 0;",
    "    triad_live_allocs--;",
    "  }",
    "}",
    "",
    "static inline triad_slice_f32 triad_vec_as_slice_f32(const triad_vec_f32 *v) {",
    "  return (triad_slice_f32){ v->data, v->len };",
    "}",
    "",
    "static inline float triad_slice_get_f32(triad_slice_f32 s, uint32_t i, int32_t line, int32_t col) {",
    "  if (i >= s.len) { triad_set_trap(2, line, col); return 0.0f; }",
    "  return s.data[i];",
    "}",
    "",
  ];

  // Forward declarations
  for (const fn of mod.fns) {
    const params = fn.params.map((p) => `${cType(p.ty)} ${p.name}`).join(", ") || "void";
    lines.push(`static ${cType(fn.ret)} triad_fn_${fn.name}(${params});`);
  }
  lines.push("");

  // Definitions
  for (const fn of mod.fns) {
    const params = fn.params.map((p) => `${cType(p.ty)} ${p.name}`).join(", ") || "void";
    lines.push(`static ${cType(fn.ret)} triad_fn_${fn.name}(${params}) {`);
    for (const p of fn.params) {
      lines.push(`  (void)${p.name};`);
    }
    for (const owned of fn.ownedLocals) {
      lines.push(`  ${cType(owned.ty)} ${owned.name} = ${defaultCRet(owned.ty)};`);
    }
    emitStmts(fn.body, fn.ret, "  ", lines);
    lines.push("__triad_cleanup:");
    for (let i = fn.ownedLocals.length - 1; i >= 0; i--) {
      lines.push(`  triad_vec_drop_f32(&${fn.ownedLocals[i]!.name});`);
    }
    lines.push(fn.ret === "void" ? "  return;" : `  return ${defaultCRet(fn.ret)};`);
    lines.push("}");
    lines.push("");
  }
  return lines.join("\n");
}

function isExportableEntry(fn: IrFn): boolean {
  return fn.params.every((p) => typeof p.ty !== "object" || p.ty.k === "alloc");
}

export function emitNodeC(mod: IrModule): string {
  const lines: string[] = [
    "#include <node_api.h>",
    "#include <stdbool.h>",
    "#include <stdint.h>",
    "#include <stdio.h>",
    "#include <stdlib.h>",
    "",
    "#define triad_malloc malloc",
    "#define triad_realloc realloc",
    "#define triad_free free",
    "",
    emitSharedRuntimeAndFns(mod),
    "static napi_value triad_throw_if_trapped(napi_env env) {",
    "  if (!triad_trap_code) return NULL;",
    "  int32_t code = triad_trap_code, line = triad_trap_line, col = triad_trap_col;",
    "  triad_trap_code = 0; triad_trap_line = 0; triad_trap_col = 0;",
    "  char msg[128];",
    "  snprintf(msg, sizeof(msg), \"[T%03d] trap at %d:%d\", code, line, col);",
    "  napi_throw_error(env, NULL, msg);",
    "  return NULL;",
    "}",
    "",
    "static napi_value napi_triad_live_allocs(napi_env env, napi_callback_info info) {",
    "  (void)info;",
    "  napi_value out;",
    "  napi_create_int64(env, triad_live_allocs, &out);",
    "  return out;",
    "}",
    "",
  ];

  const exports: string[] = ["triad_live_allocs"];
  for (const fn of mod.fns) {
    if (!isExportableEntry(fn)) continue;
    exports.push(fn.name);
    lines.push(`static napi_value napi_${fn.name}(napi_env env, napi_callback_info info) {`);
    lines.push(`  size_t argc = ${fn.params.length};`);
    if (fn.params.length > 0) {
      lines.push(`  napi_value argv[${fn.params.length}];`);
      lines.push("  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);");
    } else {
      lines.push("  napi_get_cb_info(env, info, &argc, NULL, NULL, NULL);");
    }
    const callArgs: string[] = [];
    for (let i = 0; i < fn.params.length; i++) {
      const p = fn.params[i]!;
      if (typeof p.ty === "object" && p.ty.k === "alloc") {
        callArgs.push("0");
      } else if (p.ty === "bool") {
        lines.push(`  bool arg_${i} = false;`);
        lines.push(`  if (argc > ${i}u) napi_get_value_bool(env, argv[${i}], &arg_${i});`);
        callArgs.push(`arg_${i}`);
      } else if (p.ty === "usize" || p.ty === "u32") {
        lines.push(`  uint32_t arg_${i} = 0u;`);
        lines.push(`  if (argc > ${i}u) napi_get_value_uint32(env, argv[${i}], &arg_${i});`);
        callArgs.push(`arg_${i}`);
      } else if (p.ty === "i32") {
        lines.push(`  int32_t arg_${i} = 0;`);
        lines.push(`  if (argc > ${i}u) napi_get_value_int32(env, argv[${i}], &arg_${i});`);
        callArgs.push(`arg_${i}`);
      } else {
        lines.push(`  double arg_${i} = 0.0;`);
        lines.push(`  if (argc > ${i}u) napi_get_value_double(env, argv[${i}], &arg_${i});`);
        callArgs.push(`(${cType(p.ty)})arg_${i}`);
      }
    }
    if (fn.ret === "void") {
      lines.push(`  triad_fn_${fn.name}(${callArgs.join(", ")});`);
      lines.push("  if (triad_trap_code) return triad_throw_if_trapped(env);");
      lines.push("  napi_value undef; napi_get_undefined(env, &undef); return undef;");
    } else {
      lines.push(`  ${cType(fn.ret)} res = triad_fn_${fn.name}(${callArgs.join(", ")});`);
      lines.push("  if (triad_trap_code) return triad_throw_if_trapped(env);");
      lines.push("  napi_value out;");
      if (fn.ret === "bool") {
        lines.push("  napi_get_boolean(env, res, &out);");
      } else {
        lines.push("  napi_create_double(env, (double)res, &out);");
      }
      lines.push("  return out;");
    }
    lines.push("}");
    lines.push("");
  }

  lines.push("static napi_value triad_init(napi_env env, napi_value exports) {");
  lines.push(`  napi_property_descriptor desc[] = {`);
  for (const name of exports) {
    lines.push(`    { "${name}", NULL, napi_${name}, NULL, NULL, NULL, napi_default, NULL },`);
  }
  lines.push("  };");
  lines.push(`  napi_define_properties(env, exports, ${exports.length}, desc);`);
  lines.push("  return exports;");
  lines.push("}");
  lines.push("NAPI_MODULE(NODE_GYP_MODULE_NAME, triad_init)");
  return lines.join("\n");
}

export function emitWasmC(mod: IrModule): string {
  const lines: string[] = [
    "#include <stdbool.h>",
    "#include <stddef.h>",
    "#include <stdint.h>",
    "",
    "#define TRIAD_EXP(name) __attribute__((export_name(#name)))",
    "#define TRIAD_NO_BUILTIN __attribute__((no_builtin(\"memcpy\", \"memmove\", \"memset\")))",
    "",
    "TRIAD_NO_BUILTIN void *memcpy(void *dst, const void *src, size_t n) {",
    "  uint8_t *d = (uint8_t *)dst; const uint8_t *s = (const uint8_t *)src;",
    "  for (size_t i = 0; i < n; i++) d[i] = s[i];",
    "  return dst;",
    "}",
    "TRIAD_NO_BUILTIN void *memset(void *dst, int c, size_t n) {",
    "  uint8_t *d = (uint8_t *)dst; uint8_t v = (uint8_t)c;",
    "  for (size_t i = 0; i < n; i++) d[i] = v;",
    "  return dst;",
    "}",
    "",
    // shortcut: minimal 16-byte aligned first-fit freelist for v0 spike; replace with szigyr's 32-bin segregated freelist in Stage 2.
    "extern uint8_t __heap_base;",
    "typedef struct triad_blk { uint32_t size; uint32_t free; struct triad_blk *next; uint32_t _pad; } triad_blk;",
    "_Static_assert(sizeof(triad_blk) == 16, \"triad_blk must be 16 bytes\");",
    "static uint8_t *triad_heap_cur = NULL;",
    "static triad_blk *triad_heap_head = NULL;",
    "",
    "static void *triad_malloc(size_t n) {",
    "  if (n == 0) n = 16;",
    "  size_t need = (n + 15u) & ~15u;",
    "  if (!triad_heap_cur) {",
    "    uintptr_t base = ((uintptr_t)&__heap_base + 15u) & ~15u;",
    "    triad_heap_cur = (uint8_t *)base;",
    "  }",
    "  for (triad_blk *b = triad_heap_head; b; b = b->next) {",
    "    if (b->free && b->size >= need) {",
    "      b->free = 0;",
    "      return (void *)(b + 1);",
    "    }",
    "  }",
    "  size_t total = sizeof(triad_blk) + need;",
    "  size_t cur_bytes = __builtin_wasm_memory_size(0) * 65536u;",
    "  uintptr_t end = (uintptr_t)triad_heap_cur + total;",
    "  if (end > cur_bytes) {",
    "    size_t pages = (end - cur_bytes + 65535u) / 65536u;",
    "    if (__builtin_wasm_memory_grow(0, pages) == (size_t)-1) return NULL;",
    "  }",
    "  triad_blk *blk = (triad_blk *)triad_heap_cur;",
    "  triad_heap_cur += total;",
    "  blk->size = (uint32_t)need;",
    "  blk->free = 0;",
    "  blk->next = triad_heap_head;",
    "  triad_heap_head = blk;",
    "  return (void *)(blk + 1);",
    "}",
    "",
    "static void triad_free(void *p) {",
    "  if (!p) return;",
    "  triad_blk *blk = ((triad_blk *)p) - 1;",
    "  blk->free = 1;",
    "}",
    "",
    "static void *triad_realloc(void *p, size_t n) {",
    "  if (!p) return triad_malloc(n);",
    "  triad_blk *blk = ((triad_blk *)p) - 1;",
    "  if (blk->size >= n) return p;",
    "  void *np = triad_malloc(n);",
    "  if (!np) return NULL;",
    "  memcpy(np, p, blk->size);",
    "  triad_free(p);",
    "  return np;",
    "}",
    "",
    emitSharedRuntimeAndFns(mod),
    "TRIAD_EXP(triad_live_allocs) int32_t exp_triad_live_allocs(void) { return (int32_t)triad_live_allocs; }",
    "TRIAD_EXP(triad_take_trap_code) int32_t exp_triad_take_trap_code(void) { int32_t c = triad_trap_code; triad_trap_code = 0; return c; }",
    "TRIAD_EXP(triad_take_trap_line) int32_t exp_triad_take_trap_line(void) { int32_t l = triad_trap_line; triad_trap_line = 0; return l; }",
    "TRIAD_EXP(triad_take_trap_col) int32_t exp_triad_take_trap_col(void) { int32_t c = triad_trap_col; triad_trap_col = 0; return c; }",
    "",
  ];

  for (const fn of mod.fns) {
    if (!isExportableEntry(fn)) continue;
    const wasmParams: string[] = [];
    const callArgs: string[] = [];
    const voidParams: string[] = [];
    for (const p of fn.params) {
      if (typeof p.ty === "object" && p.ty.k === "alloc") {
        wasmParams.push(`int32_t ${p.name}`);
        voidParams.push(p.name);
        callArgs.push("0");
      } else if (p.ty === "bool") {
        wasmParams.push(`int32_t ${p.name}`);
        callArgs.push(`${p.name} != 0`);
      } else {
        wasmParams.push(`${cType(p.ty)} ${p.name}`);
        callArgs.push(p.name);
      }
    }
    const sig = wasmParams.join(", ") || "void";
    const ret = fn.ret === "bool" ? "int32_t" : cType(fn.ret);
    lines.push(`TRIAD_EXP(${fn.name}) ${ret} exp_${fn.name}(${sig}) {`);
    for (const vp of voidParams) {
      lines.push(`  (void)${vp};`);
    }
    if (fn.ret === "void") {
      lines.push(`  triad_fn_${fn.name}(${callArgs.join(", ")});`);
    } else if (fn.ret === "bool") {
      lines.push(`  return triad_fn_${fn.name}(${callArgs.join(", ")}) ? 1 : 0;`);
    } else {
      lines.push(`  return triad_fn_${fn.name}(${callArgs.join(", ")});`);
    }
    lines.push("}");
    lines.push("");
  }

  return lines.join("\n");
}

const NODE_CFLAGS = [
  "-std=gnu11",
  "-O2",
  "-ffp-contract=off",
  "-fno-fast-math",
  "-fwrapv",
  "-fexcess-precision=standard",
  "-shared",
  "-fPIC",
  "-Wall",
  "-Wextra",
  "-Werror",
];

const WASM_CFLAGS = [
  "-std=gnu11",
  "-O2",
  "-nostdlib",
  "-ffreestanding",
  "-ffp-contract=off",
  "-fno-fast-math",
  "-fwrapv",
  "-fexcess-precision=standard",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-Wl,--no-entry",
  "-Wl,--allow-undefined",
  "-Wl,--stack-first",
  "-Wl,-z,stack-size=1048576",
];

export function compileAndLoadNodeAddon(cSource: string, cacheDir: string): Record<string, (...args: unknown[]) => unknown> {
  const inc = resolve(process.execPath, "../../include/node");
  if (!existsSync(join(inc, "node_api.h"))) {
    throw new Error(`Node-API headers not found at ${inc}`);
  }
  mkdirSync(cacheDir, { recursive: true });
  const hash = createHash("sha256").update(cSource).update(NODE_CFLAGS.join(" ")).digest("hex").slice(0, 16);
  const out = join(cacheDir, `${hash}.node`);
  if (!existsSync(out)) {
    const tmp = `${out}.${process.pid}.tmp`;
    const src = `${tmp}.c`;
    writeFileSync(src, cSource);
    try {
      execFileSync(process.env.CC || "cc", [...NODE_CFLAGS, `-I${inc}`, src, "-o", tmp, "-lm"], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      renameSync(tmp, out);
    } finally {
      rmSync(src, { force: true });
      rmSync(tmp, { force: true });
    }
  }
  const mod = { exports: {} as Record<string, (...args: unknown[]) => unknown> };
  process.dlopen(mod, out);
  return mod.exports;
}

export async function compileAndLoadWasm(
  cSource: string,
  cacheDir: string,
): Promise<{
  readonly bytes: Uint8Array;
  readonly exports: Record<string, (...args: unknown[]) => unknown>;
}> {
  mkdirSync(cacheDir, { recursive: true });
  const hash = createHash("sha256").update(cSource).update(WASM_CFLAGS.join(" ")).digest("hex").slice(0, 16);
  const out = join(cacheDir, `${hash}.wasm`);
  if (!existsSync(out)) {
    const tmp = `${out}.${process.pid}.tmp`;
    const src = `${tmp}.c`;
    const wasmTmp = `${tmp}.wasm`;
    writeFileSync(src, cSource);
    try {
      execFileSync("clang", ["--target=wasm32", ...WASM_CFLAGS, src, "-o", wasmTmp], {
        stdio: ["ignore", "ignore", "pipe"],
      });
      renameSync(wasmTmp, out);
    } finally {
      rmSync(src, { force: true });
      rmSync(wasmTmp, { force: true });
    }
  }
  const bytes = new Uint8Array(readFileSync(out));
  const wasmNs = (
    globalThis as unknown as {
      WebAssembly: {
        instantiate(
          buf: Uint8Array,
          imports: Record<string, unknown>,
        ): Promise<{ instance: { exports: Record<string, unknown> } }>;
      };
    }
  ).WebAssembly;
  const { instance } = await wasmNs.instantiate(bytes, {});
  const raw = instance.exports as Record<string, (...args: unknown[]) => unknown>;
  const wrapped: Record<string, (...args: unknown[]) => unknown> = {};
  for (const [k, fn] of Object.entries(raw)) {
    if (typeof fn !== "function") continue;
    wrapped[k] = (...args: unknown[]) => {
      const res = fn(...args);
      if (!k.startsWith("triad_")) {
        const code = (raw.triad_take_trap_code?.() as number | undefined) ?? 0;
        if (code !== 0) {
          const line = raw.triad_take_trap_line?.() ?? 0;
          const col = raw.triad_take_trap_col?.() ?? 0;
          throw new Error(`[T${String(code).padStart(3, "0")}] trap at ${line}:${col}`);
        }
      }
      return res;
    };
  }
  return { bytes, exports: wrapped };
}

export function emitManagedJs(sf: SourceFile, mod: IrModule, coreEntryPath: string): string {
  const irFnMap = new Map<string, IrFn>(mod.fns.map((f) => [f.name, f]));
  const src = sf.text;
  const edits: { start: number; end: number; text: string }[] = [];

  for (const stmt of sf.statements) {
    if (stmt.kind === SyntaxKind.ImportDeclaration) {
      const imp = stmt as ts.ImportDeclaration;
      if (imp.moduleSpecifier.kind === SyntaxKind.StringLiteral) {
        const spec = (imp.moduleSpecifier as ts.StringLiteral).text;
        if (spec === "@triad/core" || spec.includes("packages/core/src/index.ts")) {
          const ms = imp.moduleSpecifier;
          edits.push({
            start: ms.getStart(sf),
            end: ms.getEnd(),
            text: JSON.stringify(pathToFileURL(resolve(coreEntryPath)).href),
          });
        }
      }
      continue;
    }
    if (stmt.kind === SyntaxKind.FunctionDeclaration) {
      const fn = stmt as ts.FunctionDeclaration;
      const name = fn.name?.text;
      if (!name || !fn.body) continue;
      const irFn = irFnMap.get(name);
      if (!irFn) continue;
      const argList = irFn.params.map((p) => p.name).join(", ");
      edits.push({
        start: fn.body.getStart(sf),
        end: fn.body.getEnd(),
        text: `{ return __triad_native.${name}(${argList}); }`,
      });
    }
  }

  edits.sort((a, b) => b.start - a.start);
  let patched = src;
  for (const e of edits) {
    patched = patched.slice(0, e.start) + e.text + patched.slice(e.end);
  }
  const stripped = stripTypeScriptTypes(patched, { mode: "strip" });
  return `const __triad_native = globalThis.__triad_native;\n${stripped}`;
}
