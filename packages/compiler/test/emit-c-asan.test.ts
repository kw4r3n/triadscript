import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  cFnName,
  emitCCore,
  lowerFileToIr,
  lowerProgramToIr,
  type IrModule,
} from "../src/index.ts";
import { compileAndRunAsanC, createTempDirFactory, hasClang } from "./helpers.ts";

const makeTempDir = createTempDirFactory("triad-2b1-asan-");

function compileAndRunAsan(
  dir: string,
  name: string,
  ir: IrModule,
  harnessMainC: string,
  compiler = process.env.CC || "cc",
): string {
  return compileAndRunAsanC(dir, name, emitCCore(ir), harnessMainC, compiler);
}

function expectAsanCompilers(
  dir: string,
  prefix: string,
  ir: IrModule,
  harnessMainC: string,
  expected: string,
): void {
  expect(compileAndRunAsan(dir, `${prefix}_cc`, ir, harnessMainC).trim()).toBe(expected);
  if (hasClang()) {
    expect(compileAndRunAsan(dir, `${prefix}_clang`, ir, harnessMainC, "clang").trim()).toBe(expected);
  }
}

describe("Stage 2B-1: Pure C11 core emitter + standalone ASan/UBSan suite (no -fwrapv)", () => {
  test("all numeric widths, checked arithmetic/shifts/divTrunc/rem, wrapping ops (incl. u16 mul), T003 casts, and IEEE-754 Math/Number", () => {
    const dir = makeTempDir("triad-asan-num-");
    const file = join(dir, "nums.ts");
    writeFileSync(
      file,
      `
import {
  divTrunc, f32, f64, i8, i16, i32, i64, rem, u8, u16, u32, u64, usize, wrapAdd, wrapMul, wrapSub,
  type f32 as F32, type f64 as F64, type i8 as I8, type i16 as I16, type i32 as I32,
  type i64 as I64, type u8 as U8, type u16 as U16, type u32 as U32, type u64 as U64, type usize as Usize,
} from "@kw4r3n/triad-core";

export function addI8(a: I8, b: I8): I8 { "use rt"; return a + b; }
export function subI16(a: I16, b: I16): I16 { "use rt"; return a - b; }
export function mulI32(a: I32, b: I32): I32 { "use rt"; return a * b; }
export function addI64(a: I64, b: I64): I64 { "use rt"; return a + b; }
export function negI64(a: I64): I64 { "use rt"; return -a; }
export function subU8(a: U8, b: U8): U8 { "use rt"; return a - b; }
export function addUsize(a: Usize, b: Usize): Usize { "use rt"; return a + b; }
export function addU64(a: U64, b: U64): U64 { "use rt"; return a + b; }

export function wrapU16Mul(a: U16, b: U16): U16 { "use rt"; return wrapMul(a, b); }
export function wrapI8Ops(a: I8, b: I8): I8 { "use rt"; return wrapSub(wrapAdd(a, b), i8(1)); }
export function wrapI64Mul(a: I64, b: I64): I64 { "use rt"; return wrapMul(a, b); }

export function divI8(a: I8, b: I8): I8 { "use rt"; return divTrunc(a, b); }
export function remI8(a: I8, b: I8): I8 { "use rt"; return rem(a, b); }
export function divI64(a: I64, b: I64): I64 { "use rt"; return divTrunc(a, b); }
export function remI64(a: I64, b: I64): I64 { "use rt"; return rem(a, b); }
export function modI32(a: I32, b: I32): I32 { "use rt"; return a % b; }
export function modF64(a: F64, b: F64): F64 { "use rt"; return a % b; }

export function shlI8(a: I8, b: I8): I8 { "use rt"; return a << b; }
export function shrI8(a: I8, b: I8): I8 { "use rt"; return a >> b; }
export function ushrI8(a: I8, b: I8): I8 { "use rt"; return a >>> b; }
export function ushrI16(a: I16, b: I16): I16 { "use rt"; return a >>> b; }
export function shlI32(a: I32, b: I32): I32 { "use rt"; return a << b; }
export function shlI64(a: I64, b: I64): I64 { "use rt"; return a << b; }
export function shrI64(a: I64, b: I64): I64 { "use rt"; return a >> b; }
export function shrU64(a: U64, b: U64): U64 { "use rt"; return a >> b; }
export function bitOpsI8(a: I8, b: I8): I8 { "use rt"; return (~a) ^ (a & b) | b; }

export function castF64ToI32(x: F64): I32 { "use rt"; return i32(x); }
export function castF32ToI32(x: F32): I32 { "use rt"; return i32(x); }
export function castF64ToI64(x: F64): I64 { "use rt"; return i64(x); }
export function castF64ToU64(x: F64): U64 { "use rt"; return u64(x); }
export function castI64ToU64(x: I64): U64 { "use rt"; return u64(x); }
export function castU64ToI64(x: U64): I64 { "use rt"; return i64(x); }
export function castU32ToI8(x: U32): I8 { "use rt"; return i8(x); }
export function castI64ToF32(x: I64): F32 { "use rt"; return f32(x); }
export function castUsizeToF64(x: Usize): F64 { "use rt"; return f64(x); }
export function castF64ToU16(x: F64): U16 { "use rt"; return u16(x); }
export function castF64ToU32(x: F64): U32 { "use rt"; return u32(x); }
export function castF64ToUsize(x: F64): Usize { "use rt"; return usize(x); }
export function castF64ToU8(x: F64): U8 { "use rt"; return u8(x); }
export function castF64ToI16(x: F64): I16 { "use rt"; return i16(x); }

export function mathRound(x: F64): F64 { "use rt"; return Math.round(x); }
export function mathSign(x: F64): F64 { "use rt"; return Math.sign(x); }
export function mathMin3(a: F64, b: F64, c: F64): F64 { "use rt"; return Math.min(a, b, c); }
export function mathMax2(a: F64, b: F64): F64 { "use rt"; return Math.max(a, b); }
export function mathFround(x: F64): F32 { "use rt"; return Math.fround(x); }
export function mathCore(x: F64): F64 {
  "use rt";
  return Math.abs(x) + Math.sqrt(Math.abs(x)) + Math.floor(x) + Math.ceil(x) + Math.trunc(x);
}
export function numPreds(x: F64): I32 {
  "use rt";
  let bits: I32 = 0;
  if (Number.isFinite(x)) bits |= 1;
  if (Number.isNaN(x)) bits |= 2;
  if (Number.isInteger(x)) bits |= 4;
  return bits;
}
`,
    );

    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();

    const harness = `
int main(void) {
  TriadCtx ctx;
  triad_ctx_init(&ctx);

  // Checked overflow T001
  assert(${cFnName("addI8")}(&ctx, 100, 27) == 127 && ctx.trap_code == 0);
  ${cFnName("addI8")}(&ctx, 127, 1); assert(ctx.trap_code == 1); triad_clear_trap(&ctx);
  ${cFnName("subI16")}(&ctx, INT16_MIN, 1); assert(ctx.trap_code == 1); triad_clear_trap(&ctx);
  ${cFnName("mulI32")}(&ctx, INT32_MAX, 2); assert(ctx.trap_code == 1); triad_clear_trap(&ctx);
  ${cFnName("addI64")}(&ctx, INT64_MAX, 1); assert(ctx.trap_code == 1); triad_clear_trap(&ctx);
  ${cFnName("negI64")}(&ctx, INT64_MIN); assert(ctx.trap_code == 1); triad_clear_trap(&ctx);
  assert(${cFnName("negI64")}(&ctx, -42) == 42 && ctx.trap_code == 0);
  ${cFnName("subU8")}(&ctx, 0u, 1u); assert(ctx.trap_code == 1); triad_clear_trap(&ctx);
  ${cFnName("addUsize")}(&ctx, UINT32_MAX, 1u); assert(ctx.trap_code == 1); triad_clear_trap(&ctx);
  ${cFnName("addU64")}(&ctx, UINT64_MAX, 1ULL); assert(ctx.trap_code == 1); triad_clear_trap(&ctx);

  // Wrapping ops (specifically u16 65535*65535 without signed int promotion UB!)
  assert(${cFnName("wrapU16Mul")}(&ctx, 65535u, 65535u) == 1u && ctx.trap_code == 0);
  assert(${cFnName("wrapI8Ops")}(&ctx, 127, 1) == 127 && ctx.trap_code == 0);
  assert(${cFnName("wrapI64Mul")}(&ctx, INT64_MAX, 2) == -2 && ctx.trap_code == 0);

  // divTrunc / rem / % (INT_MIN / -1 -> T001; rem(INT_MIN, -1) -> 0; /0 -> T007)
  ${cFnName("divI8")}(&ctx, -128, -1); assert(ctx.trap_code == 1); triad_clear_trap(&ctx);
  assert(${cFnName("remI8")}(&ctx, -128, -1) == 0 && ctx.trap_code == 0);
  ${cFnName("divI64")}(&ctx, INT64_MIN, -1); assert(ctx.trap_code == 1); triad_clear_trap(&ctx);
  assert(${cFnName("remI64")}(&ctx, INT64_MIN, -1) == 0 && ctx.trap_code == 0);
  ${cFnName("divI64")}(&ctx, 10, 0); assert(ctx.trap_code == 7); triad_clear_trap(&ctx);
  ${cFnName("remI64")}(&ctx, 10, 0); assert(ctx.trap_code == 7); triad_clear_trap(&ctx);
  ${cFnName("modI32")}(&ctx, 10, 0); assert(ctx.trap_code == 7); triad_clear_trap(&ctx);
  assert(${cFnName("modI32")}(&ctx, -7, 3) == -1 && ctx.trap_code == 0);
  assert(${cFnName("modF64")}(&ctx, -5.5, 2.0) == -1.5 && ctx.trap_code == 0);

  // Shifts: signed << bit-shift (no UB!), arithmetic >>, logical >>> (i8/i16 as uint8/uint16), T009
  assert(${cFnName("shlI8")}(&ctx, 1, 7) == -128 && ctx.trap_code == 0);
  assert(${cFnName("shrI8")}(&ctx, -128, 7) == -1 && ctx.trap_code == 0);
  assert(${cFnName("shrI8")}(&ctx, -8, 0) == -8 && ctx.trap_code == 0);
  assert(${cFnName("ushrI8")}(&ctx, -1, 1) == 127 && ctx.trap_code == 0);
  assert(${cFnName("ushrI8")}(&ctx, -1, 0) == -1 && ctx.trap_code == 0);
  assert(${cFnName("ushrI16")}(&ctx, -1, 1) == 32767 && ctx.trap_code == 0);
  assert(${cFnName("shlI32")}(&ctx, 1, 31) == INT32_MIN && ctx.trap_code == 0);
  assert(${cFnName("shlI64")}(&ctx, 1, 63) == INT64_MIN && ctx.trap_code == 0);
  assert(${cFnName("shrI64")}(&ctx, INT64_MIN, 63) == -1 && ctx.trap_code == 0);
  assert(${cFnName("shrU64")}(&ctx, UINT64_MAX, 1ULL) == (uint64_t)INT64_MAX && ctx.trap_code == 0);
  ${cFnName("shlI8")}(&ctx, 1, 8); assert(ctx.trap_code == 9); triad_clear_trap(&ctx);
  ${cFnName("shlI8")}(&ctx, 1, -1); assert(ctx.trap_code == 9); triad_clear_trap(&ctx);
  ${cFnName("shrU64")}(&ctx, 1ULL, 64ULL); assert(ctx.trap_code == 9); triad_clear_trap(&ctx);
  assert(${cFnName("bitOpsI8")}(&ctx, -1, 0) == 0 && ctx.trap_code == 0);

  // Checked casts T003 (exact IEEE-754 bounds, fractional, NaN, Inf, -0.0, Int->Int)
  assert(${cFnName("castF64ToI32")}(&ctx, -0.0) == 0 && ctx.trap_code == 0);
  ${cFnName("castF64ToI32")}(&ctx, 1.5); assert(ctx.trap_code == 3); triad_clear_trap(&ctx);
  ${cFnName("castF64ToI32")}(&ctx, (double)NAN); assert(ctx.trap_code == 3); triad_clear_trap(&ctx);
  ${cFnName("castF64ToI32")}(&ctx, (double)INFINITY); assert(ctx.trap_code == 3); triad_clear_trap(&ctx);
  ${cFnName("castF32ToI32")}(&ctx, 2147483648.0f); assert(ctx.trap_code == 3); triad_clear_trap(&ctx);
  assert(${cFnName("castF64ToI64")}(&ctx, -0x1p63) == INT64_MIN && ctx.trap_code == 0);
  ${cFnName("castF64ToI64")}(&ctx, 0x1p63); assert(ctx.trap_code == 3); triad_clear_trap(&ctx);
  ${cFnName("castF64ToU64")}(&ctx, 0x1p64); assert(ctx.trap_code == 3); triad_clear_trap(&ctx);
  assert(${cFnName("castF64ToU64")}(&ctx, -0.0) == 0ULL && ctx.trap_code == 0);
  ${cFnName("castF64ToU64")}(&ctx, -1.0); assert(ctx.trap_code == 3); triad_clear_trap(&ctx);
  ${cFnName("castI64ToU64")}(&ctx, -1LL); assert(ctx.trap_code == 3); triad_clear_trap(&ctx);
  ${cFnName("castU64ToI64")}(&ctx, UINT64_MAX); assert(ctx.trap_code == 3); triad_clear_trap(&ctx);
  ${cFnName("castU32ToI8")}(&ctx, 200u); assert(ctx.trap_code == 3); triad_clear_trap(&ctx);
  assert(${cFnName("castI64ToF32")}(&ctx, INT64_MAX) > 0.0f && ctx.trap_code == 0);
  assert(${cFnName("castUsizeToF64")}(&ctx, 42u) == 42.0 && ctx.trap_code == 0);
  assert(${cFnName("castF64ToU8")}(&ctx, 255.0) == 255u && ctx.trap_code == 0);
  assert(${cFnName("castF64ToU16")}(&ctx, 65535.0) == 65535u && ctx.trap_code == 0);
  assert(${cFnName("castF64ToU32")}(&ctx, 4294967295.0) == 4294967295u && ctx.trap_code == 0);
  assert(${cFnName("castF64ToUsize")}(&ctx, 123.0) == 123u && ctx.trap_code == 0);
  assert(${cFnName("castF64ToI16")}(&ctx, -32768.0) == -32768 && ctx.trap_code == 0);

  // Math.* & Number.* edge cases (JS round half-to-+Inf, NaN min/max, signed zeros)
  double r_neg_half = ${cFnName("mathRound")}(&ctx, -0.5);
  assert(r_neg_half == 0.0 && signbit(r_neg_half) != 0);
  assert(${cFnName("mathRound")}(&ctx, -1.5) == -1.0);
  assert(${cFnName("mathRound")}(&ctx, 0.49999999999999994) == 0.0);
  assert(${cFnName("mathRound")}(&ctx, 0.5) == 1.0);
  assert(${cFnName("mathRound")}(&ctx, 4503599627370495.5) == 4503599627370496.0);
  double s_neg_zero = ${cFnName("mathSign")}(&ctx, -0.0);
  assert(s_neg_zero == 0.0 && signbit(s_neg_zero) != 0);
  assert(isnan(${cFnName("mathMin3")}(&ctx, 1.0, (double)NAN, -5.0)));
  double min_z = ${cFnName("mathMin3")}(&ctx, 0.0, -0.0, 1.0);
  assert(min_z == 0.0 && signbit(min_z) != 0);
  double max_z = ${cFnName("mathMax2")}(&ctx, -0.0, 0.0);
  assert(max_z == 0.0 && signbit(max_z) == 0);
  assert(${cFnName("mathFround")}(&ctx, 1.5) == 1.5f);
  assert(${cFnName("mathCore")}(&ctx, -4.0) == 4.0 + 2.0 - 4.0 - 4.0 - 4.0);
  assert(${cFnName("numPreds")}(&ctx, 3.0) == 5);
  assert(${cFnName("numPreds")}(&ctx, 3.5) == 1);
  assert(${cFnName("numPreds")}(&ctx, (double)NAN) == 2);
  assert(${cFnName("numPreds")}(&ctx, (double)INFINITY) == 0);
  assert(ctx.live_allocs == 0);
  printf("NUMS_OK\\n");
  return 0;
}
`;
    expectAsanCompilers(dir, "nums", ir!, harness, "NUMS_OK");
  }, 30_000);

  test("all containers (Vec/Slice/Pool/Arena), traps (T002/T004/T006/T007/T011/T012/T013), mid-expr unwind cleanup, and zero-leak drops", () => {
    const dir = makeTempDir("triad-asan-containers-");
    const file = join(dir, "containers.ts");
    writeFileSync(
      file,
      `
import {
  Arena, Pool, Vec, divTrunc, f32, i32, i64, panic, requires,
  type Alloc, type Mut, type Ref, type Slice, type u8, type usize,
} from "@kw4r3n/triad-core";

function copySlices(dst: Mut<Slice<f32>>, src: Ref<Slice<f32>>): f32 {
  "use rt";
  let sum: f32 = 0;
  for (let i: usize = 0; i < dst.length && i < src.length; i += 1) {
    dst.set(i, src.get(i) + 1);
    sum += dst.get(i);
  }
  return sum;
}

function readTwo(a: Ref<Slice<f32>>, b: Ref<Slice<f32>>): f32 {
  "use rt";
  return a.get(0) + b.get(0);
}

function takeTwo(v: Vec<f32>, x: i32): i32 {
  "use owned";
  return i32(v.length) + x;
}

export function testVecAndSlice(alloc: Alloc, mode: i32): f32 {
  "use owned";
  requires(mode >= 0);
  const v0 = Vec.create<f32>(alloc, 0);
  if (v0.pop() !== undefined) panic("expected empty pop");
  for (let i: usize = 0; i < 20; i += 1) {
    v0.push(f32(i));
  }
  const popped = v0.pop();
  if (popped === undefined || popped !== 19) panic("bad pop");
  v0.clear();
  if (v0.length !== 0) panic("bad clear");

  const v = Vec.filled<f32>(alloc, 8, 2);
  v.borrowSlice(0, 4).fill(3);
  if (mode === 1) return v.get(8); // T002
  if (mode === 2) return v.borrowSlice(5, 3).length === 0 ? 0 : 1; // T002 start > end
  if (mode === 3) return v.borrowSlice(0, 9).length === 0 ? 0 : 1; // T002 end > len
  if (mode === 4) return copySlices(v.borrowSlice(0, 5), v.borrowSlice(4, 8)); // T013 overlap
  if (mode === 5) return f32(takeTwo(Vec.filled<f32>(alloc, 4, 1), divTrunc(1, 0))); // T007 mid-call cleanup!
  if (mode === 6) panic("explicit panic");

  // Valid disjoint, empty, and ref+ref overlapping slices
  const s1 = copySlices(v.borrowSlice(0, 4), v.borrowSlice(4, 8)); // [4..7] = 2 -> [0..3] = 3 -> sum=12
  const s2 = copySlices(v.borrowSlice(2, 2), v.borrowSlice(0, 4)); // empty slice never overlaps!
  const s3 = readTwo(v.borrowSlice(0, 4), v.borrowSlice(0, 4));    // ref+ref overlap allowed -> 3+3=6
  return s1 + s2 + s3; // 18
}

export function testPool(alloc: Alloc, mode: i32): i32 {
  "use owned";
  const empty = Pool.create<i32>(alloc, 0);
  if (empty.insert(1) !== undefined) panic("empty pool inserted");

  const p1 = Pool.create<i32>(alloc, 2);
  const p2 = Pool.create<i32>(alloc, 2);
  const h1 = p1.insert(10);
  const h2 = p1.insert(20);
  const h3 = p1.insert(30); // full -> undefined
  if (h1 === undefined || h2 === undefined || h3 !== undefined) panic("pool cap mismatch");
  const p1LenBefore = p1.length;
  const p1Cap = p1.capacity;
  if (p1LenBefore !== 2 || p1Cap !== 2) panic("pool props mismatch");
  p1.set(h1, 15);
  const removed = p1.remove(h1);
  const p1LenAfter = p1.length;
  if (removed !== 15 || p1.has(h1) || p1LenAfter !== 1) panic("pool remove mismatch");
  const h4 = p1.insert(40); // reuses slot with bumped gen!
  if (h4 === undefined || !p1.has(h4) || p1.has(h1)) panic("pool gen mismatch");

  if (mode === 1) return p1.get(h1); // T011 stale handle after reuse!
  if (mode === 2) {
    const fh = p2.insert(99);
    if (fh !== undefined) {
      if (p1.has(fh)) panic("foreign handle matched");
      return p1.get(fh); // T011 foreign handle!
    }
  }
  if (mode === 3) {
    p1.set(h1, 0); // T011 set on stale
  }
  if (mode === 4) {
    return p1.remove(h1); // T011 double remove
  }
  return p1.get(h2) + p1.get(h4); // 20 + 40 = 60
}

export function testArena(alloc: Alloc, mode: i32): i64 {
  "use owned";
  const zero = Arena.create(alloc, 0);
  if (zero.remaining !== 0) panic("zero arena remaining");
  if (zero.alloc<i32>(1, 0) !== undefined) panic("zero arena alloc");

  const a1 = Arena.create(alloc, 64);
  const a2 = Arena.create(alloc, 64);
  // Mix 1-byte u8 and 8-byte i64 to exercise strict alignment under UBSan!
  const b1 = a1.alloc<u8>(3, 7);
  const b2 = a1.alloc<i64>(2, 10000000000n);
  if (b1 === undefined || b2 === undefined) panic("arena alloc failed");
  if (a1.alloc<i64>(10, 0n) !== undefined) panic("arena should OOM");

  a1.view(b2).set(1, 20000000000n);
  const sum = a1.view(b2).get(0) + a1.view(b2).get(1) + i64(a1.view(b1).get(2));

  if (mode === 1) {
    const fb = a2.alloc<i64>(1, 1n);
    if (fb !== undefined) return a1.view(fb).get(0); // T012 foreign ArenaBuf
  }
  a1.reset();
  if (a1.remaining !== 64) panic("arena reset remaining");
  if (mode === 2) {
    return a1.view(b2).get(0); // T012 stale after reset
  }
  return sum; // 30000000007n
}
`,
    );

    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();

    const harness = `
int main(void) {
  TriadCtx ctx;
  triad_ctx_init(&ctx);

  // Vec & Slice normal + traps + leak-freedom
  assert(${cFnName("testVecAndSlice")}(&ctx, 0u, 0) == 18.0f && ctx.trap_code == 0 && ctx.live_allocs == 0);
  ${cFnName("testVecAndSlice")}(&ctx, 0u, -1); assert(ctx.trap_code == 4 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("testVecAndSlice")}(&ctx, 0u, 1); assert(ctx.trap_code == 2 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("testVecAndSlice")}(&ctx, 0u, 2); assert(ctx.trap_code == 2 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("testVecAndSlice")}(&ctx, 0u, 3); assert(ctx.trap_code == 2 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("testVecAndSlice")}(&ctx, 0u, 4); assert(ctx.trap_code == 13 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("testVecAndSlice")}(&ctx, 0u, 5); assert(ctx.trap_code == 7 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("testVecAndSlice")}(&ctx, 0u, 6); assert(ctx.trap_code == 6 && ctx.live_allocs == 0); triad_clear_trap(&ctx);

  // Pool normal + T011 stale/foreign/set/remove + leak-freedom
  assert(${cFnName("testPool")}(&ctx, 0u, 0) == 60 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  ${cFnName("testPool")}(&ctx, 0u, 1); assert(ctx.trap_code == 11 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("testPool")}(&ctx, 0u, 2); assert(ctx.trap_code == 11 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("testPool")}(&ctx, 0u, 3); assert(ctx.trap_code == 11 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("testPool")}(&ctx, 0u, 4); assert(ctx.trap_code == 11 && ctx.live_allocs == 0); triad_clear_trap(&ctx);

  // Arena normal + alignment + T012 foreign/reset + leak-freedom
  assert(${cFnName("testArena")}(&ctx, 0u, 0) == 30000000007LL && ctx.trap_code == 0 && ctx.live_allocs == 0);
  ${cFnName("testArena")}(&ctx, 0u, 1); assert(ctx.trap_code == 12 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("testArena")}(&ctx, 0u, 2); assert(ctx.trap_code == 12 && ctx.live_allocs == 0); triad_clear_trap(&ctx);

  printf("CONTAINERS_OK\\n");
  return 0;
}
`;
    const out = compileAndRunAsan(dir, "containers", ir!, harness);
    expect(out.trim()).toBe("CONTAINERS_OK");
  }, 30_000);

  test("loop invariants (T010 entry/step/exit), ensures (T005 before drop + owned return cleanup), nested OwnedStruct, all 2B-0 IR shapes, C keyword prefixing, and multi-file 1-TU", () => {
    const dir = makeTempDir("triad-asan-2b0-");
    const helperFile = join(dir, "helper.ts");
    const mainFile = join(dir, "main.ts");

    writeFileSync(
      helperFile,
      `
import type { i32 } from "@kw4r3n/triad-core";
export function idGen<T>(x: T): T { "use rt"; return x; }
export function collide(x: i32): i32 { "use rt"; return x + 10; }
`,
    );

    writeFileSync(
      mainFile,
      `
import {
  Arena, OwnedStruct, Pool, Result, Vec, divTrunc, ensures, i32, invariant, panic,
  type Alloc, type f32, type usize,
} from "@kw4r3n/triad-core";
import { collide as extCollide, idGen } from "./helper.ts";

export function collide(x: i32): i32 { "use rt"; return x + 100; }

// C keyword / libc symbol collision test!
interface CKeywords {
  int: i32;
  default: i32;
  union: Vec<f32>;
}
export function free(alloc: Alloc): i32 {
  "use owned";
  const s = OwnedStruct.create<CKeywords>({ int: 3, default: 4, union: Vec.filled<f32>(alloc, 2, 1) });
  return s.int + s.default + i32(s.union.length);
}
export function printf(x: i32): i32 { "use rt"; return idGen<i32>(x) + collide(1) + extCollide(1); }

// Elevated loop invariants: entry, post-step, and normal-exit checks across while / for / do-while (incl. condPre)
export function loopInvWhile(limit: i32, maxAllowed: i32): i32 {
  "use rt";
  let i: i32 = 0;
  while (i < limit) {
    invariant(i >= 0 && i <= maxAllowed);
    i += 1;
  }
  return i;
}

export function loopInvFor(limit: i32, maxAllowed: i32): i32 {
  "use rt";
  let sum: i32 = 0;
  for (let i: i32 = 0; i < limit; i += 1) {
    invariant(i <= maxAllowed);
    if (i === 1) continue;
    sum += i;
  }
  return sum;
}

export function loopInvDoWhile(alloc: Alloc, limit: i32, maxAllowed: i32): i32 {
  "use owned";
  let i: i32 = 0;
  do {
    invariant(i <= maxAllowed);
    i += 1;
    if (i === 1) continue;
  } while (Vec.filled<f32>(alloc, 1, 1).length > 0 && i < limit);
  return i;
}

// ensures: block-body (inspecting owned param BEFORE drop!), void fallthrough, AND owned return cleanup when ensures fails (T005)!
export function ensuresBlockAndParamLive(v: Vec<f32>, fail: boolean): i32 | undefined {
  "use owned";
  ensures((r: i32 | undefined) => {
    if (r === undefined) return v.length === 0;
    return r === i32(v.length) && !fail;
  });
  if (v.length === 0) return undefined;
  return i32(v.length);
}

export function ensuresBlockCaller(alloc: Alloc, fail: boolean): i32 | undefined {
  "use owned";
  return ensuresBlockAndParamLive(Vec.filled<f32>(alloc, 3, 2), fail);
}

export function ensuresVoidFallthrough(alloc: Alloc, ok: boolean): void {
  "use owned";
  ensures(() => ok);
  const scratch = Vec.filled<f32>(alloc, 2, 1);
  scratch.push(9);
  if (ok) scratch.pop();
}

export function ensuresOwnedReturnFail(alloc: Alloc, minLen: usize): Vec<f32> {
  "use owned";
  ensures((r: Vec<f32>) => r.length >= minLen);
  const extra = Vec.filled<f32>(alloc, 2, 1);
  const out = Vec.filled<f32>(alloc, 3, 5);
  void extra.length;
  return out;
}

// Nested OwnedStruct (3 levels) + field overwrite + readonly pass-through + OwnedStruct.create(copyVar)
interface Leaf { val: i32; items: Vec<f32>; }
interface Mid { leaf: OwnedStruct<Leaf>; pool: Pool<i32>; }
interface Top { mid: OwnedStruct<Mid>; arena: Arena; tag: i32; }

export function nestedOwnedStruct(alloc: Alloc): i32 {
  "use owned";
  const p = Pool.create<i32>(alloc, 2);
  const h = p.insert(7);
  const t = OwnedStruct.create<Top>({
    mid: OwnedStruct.create<Mid>({
      leaf: OwnedStruct.create<Leaf>({ val: 10, items: Vec.filled<f32>(alloc, 2, 1) }),
      pool: p,
    }),
    arena: Arena.create(alloc, 32),
    tag: 5,
  });
  t.mid.leaf.items = Vec.filled<f32>(alloc, 4, 3);
  const copyPt: { readonly x: i32; readonly y: i32 } = { x: 2, y: 3 };
  const osCopy = OwnedStruct.create(copyPt);
  const hVal: i32 = h !== undefined ? t.mid.pool.get(h) : 0;
  return t.tag + t.mid.leaf.val + i32(t.mid.leaf.items.length) + hVal + osCopy.x + osCopy.y;
}

export function ownedStructReadonlyPass(alloc: Alloc): OwnedStruct<{ readonly x: i32; items: Vec<f32> }> {
  "use owned";
  const s: OwnedStruct<{ x: i32; items: Vec<f32> }> = OwnedStruct.create({
    x: 42,
    items: Vec.filled<f32>(alloc, 2, 1),
  });
  return OwnedStruct.create<{ readonly x: i32; items: Vec<f32> }>(s);
}

// 2B-0 shapes: Result tag=0 uninit/moved, okRec.value extract, optRes extract, optVec in-place push, Result<void, i32>
export function testResultAndOptionShapes(alloc: Alloc, flag: boolean): i32 {
  "use owned";
  const rOk: Result<Vec<f32>, i32> = Result.ok(Vec.filled<f32>(alloc, 3, 1));
  let extracted: Vec<f32>;
  if (rOk.kind === "ok") {
    const okRec = rOk;
    extracted = okRec.value;
  } else {
    panic("unreachable");
  }

  let optV: Vec<f32> | undefined = Vec.filled<f32>(alloc, 1, 2);
  if (optV !== undefined) {
    optV.push(4);
  }
  const optRes: Result<Vec<f32>, i32> | undefined = flag
    ? Result.ok<Vec<f32>>(Vec.filled<f32>(alloc, 5, 1))
    : Result.err<i32>(99);
  let extraLen: i32 = 0;
  if (optRes !== undefined && optRes.kind === "ok") {
    const movedOut: Vec<f32> | undefined = optRes.value;
    if (movedOut !== undefined) extraLen = i32(movedOut.length);
  } else if (optRes !== undefined && optRes.kind === "err") {
    extraLen = optRes.error;
  }

  const okOnly = Result.ok<i32>(1);
  const errOnly = Result.err<i32>(7);
  const unitRes: Result<i32, i32> = flag ? okOnly : errOnly;
  const vrBonus: i32 = unitRes.kind === "ok" ? unitRes.value : unitRes.error;
  return i32(extracted.length) + (optV !== undefined ? i32(optV.length) : 0) + extraLen + vrBonus;
}

// TaggedUnion shared-field dispatch, widening, narrowing, and short-circuit else-if dispatch!
type EvA = { readonly kind: "a"; readonly id: i32; readonly x: i32 };
type EvB = { readonly kind: "b"; readonly id: i32; readonly x: i32 };
type EvC = { readonly kind: "c"; readonly id: i32; readonly y: f32 };
type Ev = EvA | EvB | EvC;

export function testTaggedAndSwitch(alloc: Alloc, which: i32, swVal: i32): i32 {
  "use owned";
  let ev: Ev;
  if (which === 0) ev = { kind: "a", id: 1, x: 10 };
  else if (which === 1) ev = { kind: "b", id: 2, x: 20 };
  else ev = { kind: "c", id: 3, y: 30 };

  let acc: i32 = ev.id;
  switch (ev.kind) {
    case "a":
    case "b":
      acc += ev.x;
      break;
    case "c":
      acc += i32(ev.y);
      break;
  }

  // Short-circuit branch order: if swVal === 0, later \`divTrunc(1, 0)\` MUST NOT run!
  if (swVal === 0) {
    acc += 1000;
  } else if (swVal === divTrunc(1, swVal)) {
    acc += 10000;
  } else if (swVal === (Vec.filled<f32>(alloc, 1, 1).length === 1 ? 5 : 6)) {
    acc += 50000;
  } else {
    acc += 100 + 1000;
  }
  return acc;
}
`,
    );

    const { diagnostics, ir } = lowerProgramToIr([mainFile, helperFile]);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();

    const harness = `
int main(void) {
  TriadCtx ctx;
  triad_ctx_init(&ctx);

  // C keyword collisions & multi-file 1-TU
  assert(${cFnName("free")}(&ctx, 0u) == 9 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${cFnName("printf")}(&ctx, 5) == 5 + 101 + 11 && ctx.trap_code == 0);

  // Loop invariants (entry, step, normal-exit)
  assert(${cFnName("loopInvWhile")}(&ctx, 3, 3) == 3 && ctx.trap_code == 0);
  ${cFnName("loopInvWhile")}(&ctx, 3, 2); assert(ctx.trap_code == 10); triad_clear_trap(&ctx); // normal exit i=3 > 2 -> T010!
  ${cFnName("loopInvWhile")}(&ctx, 0, -1); assert(ctx.trap_code == 10); triad_clear_trap(&ctx); // entry i=0 > -1 -> T010!
  assert(${cFnName("loopInvFor")}(&ctx, 4, 4) == 0 + 2 + 3 && ctx.trap_code == 0);
  ${cFnName("loopInvFor")}(&ctx, 4, 3); assert(ctx.trap_code == 10); triad_clear_trap(&ctx); // normal exit i=4 > 3 -> T010!
  assert(${cFnName("loopInvDoWhile")}(&ctx, 0u, 3, 3) == 3 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  ${cFnName("loopInvDoWhile")}(&ctx, 0u, 3, 2); assert(ctx.trap_code == 10 && ctx.live_allocs == 0); triad_clear_trap(&ctx);

  // ensures: block body (owned param still live before drop!), void fallthrough, and owned return cleanup on T005!
  assert(${cFnName("ensuresBlockCaller")}(&ctx, 0u, false).val == 3 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  ${cFnName("ensuresBlockCaller")}(&ctx, 0u, true); assert(ctx.trap_code == 5 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("ensuresVoidFallthrough")}(&ctx, 0u, true); assert(ctx.trap_code == 0 && ctx.live_allocs == 0);
  ${cFnName("ensuresVoidFallthrough")}(&ctx, 0u, false); assert(ctx.trap_code == 5 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  // Owned return value MUST be dropped when ensures fails -> live_allocs == 0!
  ${cFnName("ensuresOwnedReturnFail")}(&ctx, 0u, 10u); assert(ctx.trap_code == 5 && ctx.live_allocs == 0); triad_clear_trap(&ctx);

  // Nested OwnedStruct & readonly pass-through
  assert(${cFnName("nestedOwnedStruct")}(&ctx, 0u) == 5 + 10 + 4 + 7 + 2 + 3 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  {
    __auto_type ro = ${cFnName("ownedStructReadonlyPass")}(&ctx, 0u);
    assert(ctx.trap_code == 0 && ro.f_x == 42 && ro.f_items.len == 2u && ctx.live_allocs == 1);
    triad_free(ro.f_items.data);
    ctx.live_allocs--;
  }
  assert(ctx.live_allocs == 0);

  // 2B-0 Result & Option shapes
  assert(${cFnName("testResultAndOptionShapes")}(&ctx, 0u, true) == 3 + 2 + 5 + 1 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${cFnName("testResultAndOptionShapes")}(&ctx, 0u, false) == 3 + 2 + 99 + 7 && ctx.trap_code == 0 && ctx.live_allocs == 0);

  // TaggedUnion & short-circuit else-if dispatch
  assert(${cFnName("testTaggedAndSwitch")}(&ctx, 0u, 0, 0) == 1 + 10 + 1000 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${cFnName("testTaggedAndSwitch")}(&ctx, 0u, 1, 1) == 2 + 20 + 10000 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${cFnName("testTaggedAndSwitch")}(&ctx, 0u, 2, 5) == 3 + 30 + 50000 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${cFnName("testTaggedAndSwitch")}(&ctx, 0u, 2, 9) == 3 + 30 + 100 + 1000 && ctx.trap_code == 0 && ctx.live_allocs == 0);

  printf("STAGE2B0_OK\\n");
  return 0;
}
`;
    expectAsanCompilers(dir, "stage2b0_shapes", ir!, harness, "STAGE2B0_OK");
  }, 30_000);

  test("empty IrModule compiles cleanly under strict ASan/UBSan -Wall -Wextra -Werror", () => {
    const dir = makeTempDir("triad-asan-empty-");
    const emptyIr: IrModule = { fns: [], fileExports: new Map(), irNameByKey: new Map() };
    const out = compileAndRunAsan(
      dir,
      "empty_mod",
      emptyIr,
      `int main(void) { TriadCtx ctx; triad_ctx_init(&ctx); assert(ctx.live_allocs == 0); printf("EMPTY_OK\\n"); return 0; }`,
    );
    expect(out.trim()).toBe("EMPTY_OK");
  }, 30_000);

  test("Vec<Option>, Result<Owned, Owned>, ++/--, compound assigns, ??/??=/&&=/||=, owned ?:, plain do-while+invariants, bool/i64/strLit switches, and OOM T006", () => {
    const dir = makeTempDir("triad-asan-extra-");
    const file = join(dir, "extra.ts");
    writeFileSync(
      file,
      `
import {
  OwnedStruct, Pool, Result, Vec, i32, invariant, usize,
  type Alloc, type f32, type i32 as I32, type i64, type usize as Usize,
} from "@kw4r3n/triad-core";

export function vecOfOptionAndResultBothOwned(alloc: Alloc, takeOk: boolean): I32 {
  "use owned";
  const ov = Vec.create<I32 | undefined>(alloc, 4);
  ov.push(10);
  ov.push(undefined);
  ov.push(30);
  const a: I32 = ov.get(0) ?? 0;
  const b: I32 = ov.get(1) ?? 5;
  ov.set(1, 20);
  const c: I32 = ov.get(1) ?? 0;

  const r: Result<Vec<f32>, Vec<I32>> = takeOk
    ? Result.ok<Vec<f32>>(Vec.filled<f32>(alloc, 3, 1))
    : Result.err<Vec<I32>>(Vec.filled<I32>(alloc, 7, 2));
  const rLen: I32 = r.kind === "ok" ? i32(r.value.length) : i32(r.error.length);

  // Owned ternary & owned ??
  const v1 = Vec.filled<f32>(alloc, 2, 1);
  const v2 = Vec.filled<f32>(alloc, 4, 1);
  const chosenLen: Usize = (takeOk ? v1 : v2).length;
  const optOwned: Vec<f32> | undefined = takeOk ? Vec.filled<f32>(alloc, 6, 1) : undefined;
  const coalLen: Usize = (optOwned ?? Vec.filled<f32>(alloc, 8, 1)).length;

  return a + b + c + rLen + i32(chosenLen) + i32(coalLen);
}

export function opsControlAndSwitches(flag: boolean, big: i64, tag: "x" | "y" | "z"): I32 {
  "use owned";
  const st = OwnedStruct.create<{ count: I32; opt: I32 | undefined; ok: boolean }>({
    count: 1,
    opt: undefined,
    ok: flag,
  });
  const pre = ++st.count;   // 2
  const post = st.count++;  // returns 2, count becomes 3
  let x: I32 = pre + post + st.count; // 2 + 2 + 3 = 7
  x <<= 2;  // 28
  x >>= 1;  // 14
  x >>>= 1; // 7
  x ^= 3;   // 4
  x |= 8;   // 12
  x &= 14;  // 12
  st.opt ??= x;
  st.ok &&= x > 0;
  st.ok ||= false;

  // Plain do-while (no condPre) with elevated invariant, continue, and break
  let k: I32 = 0;
  let sum: I32 = 0;
  do {
    invariant(k >= 0 && k <= 4);
    k += 1;
    if (k === 2) continue;
    if (k === 4) break;
    sum += k; // 1 + 3 = 4
  } while (k < 10);

  // Direct bool, i64 (incl. INT64_MIN), and strLitUnion switches
  let sw: I32 = 0;
  switch (st.ok) {
    case true: sw += 10; break;
    case false: sw += 20; break;
  }
  switch (big) {
    case -9223372036854775808n: sw += 100; break;
    case 42n: sw += 200; break;
    default: sw += 300; break;
  }
  switch (tag) {
    case "x": sw += 1; break;
    case "y": sw += 5; break;
    case "z": sw += 3; break;
  }
  return (st.opt ?? 0) + sum + sw;
}

export function vecOverflow(alloc: Alloc): Usize {
  "use owned";
  const v = Vec.create<f32>(alloc, usize(4294967295));
  return v.length;
}

export function poolOverflow(alloc: Alloc): Usize {
  "use owned";
  const p = Pool.create<I32>(alloc, usize(4294967295));
  return p.capacity;
}
`,
    );

    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();

    const harness = `
int main(void) {
  TriadCtx ctx;
  triad_ctx_init(&ctx);

  assert(${cFnName("vecOfOptionAndResultBothOwned")}(&ctx, 0u, true) == 10 + 5 + 20 + 3 + 2 + 6 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${cFnName("vecOfOptionAndResultBothOwned")}(&ctx, 0u, false) == 10 + 5 + 20 + 7 + 4 + 8 && ctx.trap_code == 0 && ctx.live_allocs == 0);

  assert(${cFnName("opsControlAndSwitches")}(&ctx, true, INT64_MIN, 0u) == 12 + 4 + 10 + 100 + 1 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${cFnName("opsControlAndSwitches")}(&ctx, false, 42LL, 1u) == 12 + 4 + 20 + 200 + 2 + 3 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${cFnName("opsControlAndSwitches")}(&ctx, true, 99LL, 2u) == 12 + 4 + 10 + 300 + 3 && ctx.trap_code == 0 && ctx.live_allocs == 0);

  ${cFnName("vecOverflow")}(&ctx, 0u); assert(ctx.trap_code == 6 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("poolOverflow")}(&ctx, 0u); assert(ctx.trap_code == 6 && ctx.live_allocs == 0); triad_clear_trap(&ctx);

  printf("EXTRA_OK\\n");
  return 0;
}
`;
    expectAsanCompilers(dir, "extra", ir!, harness, "EXTRA_OK");
  }, 30_000);

  test("regressions: ensures drop order, strLit-var taggedUnion tag, never-typed args, trigraph-safe strings, nested mid-expr trap, and ensures T002 cleanup", () => {
    const dir = makeTempDir("triad-asan-regressions-");
    const file = join(dir, "regressions.ts");
    writeFileSync(
      file,
      `
import {
  Arena, OwnedStruct, Result, Vec, divTrunc, ensures, f32, i32, panic,
  type Alloc, type ArenaBuf, type Mut, type Ref, type f32 as F32, type i32 as I32, type usize,
} from "@kw4r3n/triad-core";

export function ensuresExprOwnedTemp(n: I32): I32 {
  "use owned";
  ensures((r: I32) => OwnedStruct.create<{ count: I32 }>({ count: 3 }).count === r);
  return n;
}

export function ensuresBlockOwnedLocal(n: I32): I32 {
  "use owned";
  ensures((r: I32) => {
    const st = OwnedStruct.create<{ count: I32 }>({ count: 3 });
    return st.count === r;
  });
  return n;
}

type EvDiff = { readonly kind: "a"; readonly x: I32 } | { readonly kind: "b"; readonly y: I32 };
type EvSame = { readonly kind: "a"; readonly x: I32 } | { readonly kind: "b"; readonly x: I32 };
export function taggedVarKindDiff(): I32 {
  "use rt";
  const k: "b" = "b";
  const y: I32 = 42;
  const e: EvDiff = { kind: k, y };
  return e.kind === "b" ? e.y : -1;
}
export function taggedVarKindSame(): I32 {
  "use rt";
  const k: "b" = "b";
  const x: I32 = 42;
  const e: EvSame = { kind: k, x };
  return e.kind === "b" ? e.x : -1;
}

type Pt = { readonly x: number; readonly y: number };
function failTrigraph(): never { "use rt"; panic("a??=b??/c"); }
function usePt(p: Pt): number { "use rt"; return p.x; }
function useVec(v: Vec<number>): usize { "use owned"; return v.length; }
export function neverTypedOperands(alloc: Alloc, mode: I32): usize {
  "use owned";
  const v = Vec.create<Pt>(alloc, 2);
  if (mode === 1) { v.push(failTrigraph()); }
  if (mode === 2) { void usePt(failTrigraph()); }
  if (mode === 3) { return useVec(failTrigraph()); }
  return v.length;
}

type Box = OwnedStruct<{ a: Vec<F32>; b: Vec<F32> }>;
function takeBox(b: Box, x: I32): I32 { "use owned"; return i32(b.a.length + b.b.length) + x; }
export function nestedOwnedMidExprTrap(alloc: Alloc): I32 {
  "use owned";
  return takeBox(
    OwnedStruct.create<{ a: Vec<F32>; b: Vec<F32> }>({
      a: Vec.filled<F32>(alloc, 3, 1),
      b: Vec.filled<F32>(alloc, 4, f32(divTrunc(i32(1), i32(0)))),
    }),
    1,
  );
}

export function ensuresT002ResultCleanup(alloc: Alloc, ok: boolean): Result<Box, Vec<F32>> {
  "use owned";
  ensures((r: Result<Box, Vec<F32>>) => {
    if (r.kind === "ok") return r.value.a.get(99) > 0;
    return r.error.get(99) > 0;
  });
  if (ok) {
    return Result.ok<Box>(
      OwnedStruct.create<{ a: Vec<F32>; b: Vec<F32> }>({
        a: Vec.filled<F32>(alloc, 2, 1),
        b: Vec.filled<F32>(alloc, 2, 1),
      }),
    );
  }
  return Result.err<Vec<F32>>(Vec.filled<F32>(alloc, 2, 1));
}

export function arenaAllocAndView(a: Mut<Arena>, n: usize): ArenaBuf<I32> | undefined {
  "use owned";
  return a.alloc<I32>(n, 7);
}
export function arenaReadView(a: Ref<Arena>, b: ArenaBuf<I32>): I32 {
  "use rt";
  return a.view(b).get(0);
}
export function arenaCheckForgedOffset(alloc: Alloc): I32 {
  "use owned";
  const a = Arena.create(alloc, 64);
  const b = arenaAllocAndView(a, 1);
  if (b === undefined) return -1;
  return arenaReadView(a, b);
}
`,
    );

    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();

    const harness = `
#include <string.h>
int main(void) {
  TriadCtx ctx;
  triad_ctx_init(&ctx);

  // ensures MUST evaluate return expression BEFORE dropping ensures-local owned slots/temps
  assert(${cFnName("ensuresExprOwnedTemp")}(&ctx, 3) == 3 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  ${cFnName("ensuresExprOwnedTemp")}(&ctx, 4); assert(ctx.trap_code == 5 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  assert(${cFnName("ensuresBlockOwnedLocal")}(&ctx, 3) == 3 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  ${cFnName("ensuresBlockOwnedLocal")}(&ctx, 4); assert(ctx.trap_code == 5 && ctx.live_allocs == 0); triad_clear_trap(&ctx);

  // taggedUnion literal with strLit variable for kind selects exact variant
  assert(${cFnName("taggedVarKindDiff")}(&ctx) == 42 && ctx.trap_code == 0);
  assert(${cFnName("taggedVarKindSame")}(&ctx) == 42 && ctx.trap_code == 0);

  // never-typed expressions in container/call operands + trigraph-safe panic message
  for (int m = 1; m <= 3; m++) {
    ${cFnName("neverTypedOperands")}(&ctx, 0u, m);
    assert(ctx.trap_code == 6 && strcmp(ctx.trap_msg, "a\\?\\?=b\\?\\?/c") == 0 && ctx.live_allocs == 0);
    triad_clear_trap(&ctx);
  }
  assert(${cFnName("neverTypedOperands")}(&ctx, 0u, 0) == 0u && ctx.trap_code == 0 && ctx.live_allocs == 0);

  // Deeply nested OwnedStruct mid-expression trap & ensures T002 trap returning Result<OwnedStruct, Vec>
  ${cFnName("nestedOwnedMidExprTrap")}(&ctx, 0u);
  assert(ctx.trap_code == 7 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("ensuresT002ResultCleanup")}(&ctx, 0u, true);
  assert(ctx.trap_code == 2 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("ensuresT002ResultCleanup")}(&ctx, 0u, false);
  assert(ctx.trap_code == 2 && ctx.live_allocs == 0); triad_clear_trap(&ctx);

  // Arena view valid + forged offset beyond a->offset traps T012 (no uninit heap read!)
  assert(${cFnName("arenaCheckForgedOffset")}(&ctx, 0u) == 7 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  {
    triad_arena a = triad_arena_create(&ctx, 64u, 1, 1, "test");
    __auto_type bOpt = ${cFnName("arenaAllocAndView")}(&ctx, &a, 1u);
    assert(bOpt.some && ctx.trap_code == 0);
    triad_arenabuf forged = { bOpt.val.arena_id, 32u, 4u, bOpt.val.depth, bOpt.val.gen };
    ${cFnName("arenaReadView")}(&ctx, &a, forged);
    assert(ctx.trap_code == 12);
    triad_clear_trap(&ctx);
    triad_arenabuf forgedDepth = { bOpt.val.arena_id, bOpt.val.offset, bOpt.val.len, 1u, bOpt.val.gen };
    ${cFnName("arenaReadView")}(&ctx, &a, forgedDepth);
    assert(ctx.trap_code == 12);
    triad_clear_trap(&ctx);
    triad_free(a.buf);
    ctx.live_allocs--;
  }
  assert(ctx.live_allocs == 0);

  printf("REGRESSIONS_OK\\n");
  return 0;
}
`;
    expectAsanCompilers(dir, "reg", ir!, harness, "REGRESSIONS_OK");
  }, 30_000);

  test("regressions: non-option ??/??=, narrowed nullish Option return/assign, left-to-right eval order, narrowed Option compare/assign, object literal order, and panic trap order with zero warnings", () => {
    const dir = makeTempDir("triad-asan-boost-reg-");
    const harnessFile = join(dir, "boost_reg_wrap.ts");
    writeFileSync(
      harnessFile,
      `
import {
  OwnedStruct, Pool, Vec, divTrunc, i32, panic,
  type Alloc, type Ref, type Slice, type f32, type i32 as I32, type usize,
} from "@kw4r3n/triad-core";

export function nonOptionNullishCoalesce(hasOpt: boolean): I32 {
  "use owned";
  const opt: I32 | undefined = hasOpt ? i32(20) : undefined;
  const optAlt: I32 | undefined = hasOpt ? i32(30) : undefined;
  const a: I32 = i32(5) ?? i32(99);
  let b: I32 = 0;
  if (optAlt === undefined) {
    b = optAlt ?? i32(7);
  } else {
    b = i32(7);
  }
  let c: I32 = 0;
  if (opt === undefined) {
    c = opt ?? i32(8);
  } else {
    c = i32(8);
  }
  let d: I32 = i32(11);
  d ??= i32(99);
  let u: undefined = undefined;
  u ??= undefined;
  void u;
  const st = OwnedStruct.create<{ count: I32 }>({ count: 13 });
  st.count ??= i32(99);
  let n: I32 = 0;
  if (opt !== undefined) {
    n = opt ?? i32(99);
  }
  return a + b + c + d + st.count + n;
}

function narrowedUndefInner(x: I32 | undefined): undefined {
  "use rt";
  if (x === undefined) return x;
  return undefined;
}

function narrowedUndefVarInner(y: I32 | undefined): undefined {
  "use rt";
  if (y === undefined) {
    const n: undefined = y;
    return n;
  }
  return undefined;
}

function narrowedOwnedInner(v: Vec<f32> | undefined): undefined {
  "use owned";
  if (v === undefined) return v;
  return undefined;
}

export function testNarrowedNullish(alloc: Alloc): I32 {
  "use owned";
  const u1: undefined = narrowedUndefInner(undefined);
  const u2: undefined = narrowedUndefInner(i32(4));
  const n1: undefined = narrowedUndefVarInner(undefined);
  const n2: undefined = narrowedUndefVarInner(i32(5));
  const o1: undefined = narrowedOwnedInner(undefined);
  const o2: undefined = narrowedOwnedInner(Vec.filled<f32>(alloc, 2, 1));
  void u1; void u2; void n1; void n2; void o1; void o2;
  return i32(42);
}

function add2(a: I32, b: I32): I32 {
  "use rt";
  return a * 10 + b;
}

export function evalOrderOps(): I32 {
  "use owned";
  let x1: I32 = 3;
  const r1: I32 = x1 + x1++; // 3 + 3 = 6
  let x2: I32 = 3;
  const r2: I32 = x2 + ++x2; // 3 + 4 = 7
  let x3: I32 = 3;
  const eq1: boolean = x3 === x3++; // true
  let x4: I32 = 3;
  const eq2: boolean = x4 === ++x4; // false
  let x5: I32 = 5;
  x5 += (x5 = 10); // 15
  let x5b: I32 = 4;
  const st = OwnedStruct.create<{ x: I32 }>({ x: 5 });
  st.x += (x5b = 10); // 5 + 10 = 15, x5b = 10
  void x5b;
  let x6: I32 = 3;
  const c1: I32 = add2(x6, x6++); // 33
  let x7: I32 = 3;
  const c2: I32 = add2(x7, ++x7); // 34
  let x8: I32 = 3;
  const obj1: { readonly a: I32; readonly b: I32 } = { b: x8, a: x8++ }; // b=3, a=3
  let x9: I32 = 3;
  const obj2: { readonly a: I32; readonly b: I32 } = { a: x9, b: x9++ }; // a=3, b=3
  let sw1: I32 = 0;
  let sx1: I32 = 1;
  if (sx1 === ++sx1) {
    sw1 = 1;
  } else {
    sw1 = 2;
  }
  let sw2: I32 = 0;
  const sx2: I32 = 1;
  if (sx2 === sx2) {
    sw2 = 1;
  } else {
    sw2 = 2;
  }
  return (
    r1 + r2 + (eq1 ? 100 : 0) + (eq2 ? 0 : 1000) + x5 + st.x + c1 + c2 +
    obj1.b * 10 + obj1.a + obj2.a * 10 + obj2.b + sw1 * 10000 + sw2 * 100000
  );
}

export function trapOrderCall(): I32 {
  "use rt";
  return add2(divTrunc(i32(1), i32(0)), panic("boom"));
}

export function trapOrderBin(): I32 {
  "use rt";
  return divTrunc(i32(1), i32(0)) + panic("boom");
}

export function trapOrderObjLit(): { readonly a: I32; readonly b: I32 } {
  "use rt";
  return { b: divTrunc(i32(1), i32(0)), a: panic("boom") };
}

export function trapOrderOwnedObjDiv(alloc: Alloc): OwnedStruct<{ readonly a: I32; readonly b: Vec<f32> }> {
  "use owned";
  return OwnedStruct.create({ b: Vec.filled<f32>(alloc, 2, 1), a: divTrunc(i32(1), i32(0)) });
}

export function trapOrderOwnedObjPanic(alloc: Alloc): OwnedStruct<{ readonly a: I32; readonly b: Vec<f32> }> {
  "use owned";
  return OwnedStruct.create({ b: Vec.filled<f32>(alloc, 2, 1), a: panic("boom") });
}

export function selfComparesAndNarrowedSwitch(
  alloc: Alloc,
  x: I32,
  f: f32,
  hasOpt: boolean,
  optVal: I32,
): I32 {
  "use owned";
  const optIn: I32 | undefined = hasOpt ? optVal : undefined;
  const b1: boolean = x === x;
  const b2: boolean = x !== x;
  const b3: boolean = x < x;
  const b4: boolean = f === f; // false for NaN!
  const b5: boolean = optIn === optIn;
  const p = Pool.create<I32>(alloc, 2);
  const h = p.insert(1);
  const b6: boolean = h !== undefined ? h === h : false;

  let swMut: I32 = 0;
  let opt1: I32 | undefined = optIn;
  if (opt1 !== undefined) {
    if (opt1 === (opt1 = 99)) {
      swMut = 1;
    } else {
      swMut = 2;
    }
  }
  let swSame: I32 = 0;
  if (optIn !== undefined) {
    if (optIn === optIn) {
      swSame = 1;
    } else {
      swSame = 2;
    }
  }
  return (
    (b1 ? 1 : 0) +
    (b2 ? 2 : 0) +
    (b3 ? 4 : 0) +
    (b4 ? 8 : 0) +
    (b5 ? 16 : 0) +
    (b6 ? 32 : 0) +
    swMut * 100 +
    swSame * 1000
  );
}

function sumSliceAndNum(s: Ref<Slice<I32>>, extra: I32): I32 {
  "use rt";
  return s.get(0) + i32(s.length) * 10 + extra * 100;
}

export function sliceEvalOrder(alloc: Alloc): I32 {
  "use owned";
  const v = Vec.filled<I32>(alloc, 2, 10);
  let n: usize = 2;
  v.borrowSlice(0, n).set(0, i32(++n)); // borrowSlice(0, 2) BEFORE ++n -> n=3, v[0]=3
  let m: usize = 2;
  v.borrowSlice(0, m).fill(i32(++m) + 10); // borrowSlice(0, 2) BEFORE ++m -> m=3, v=[13,13]
  let k: usize = 2;
  const callRes: I32 = sumSliceAndNum(v.borrowSlice(0, k), i32(++k)); // 13 + 2*10 + 3*100 = 333
  return v.get(0) + i32(n) * 1000 + i32(m) * 10000 + callRes;
}

export function trapOrderDivTruncPanic(): I32 {
  "use rt";
  return divTrunc(divTrunc(i32(1), i32(0)), panic("boom"));
}

export function trapNeverUnary(): I32 {
  "use rt";
  return -panic("boom");
}

export function trapNeverCast(): I32 {
  "use rt";
  return i32(panic("boom"));
}

export function trapOrderRelPanic(): boolean {
  "use rt";
  return divTrunc(i32(1), i32(0)) < panic("boom");
}
`,
    );
    const wrapRes = lowerFileToIr(harnessFile);
    expect(wrapRes.diagnostics).toEqual([]);
    expect(wrapRes.ir).toBeDefined();

    const cMain = `
int main(void) {
  TriadCtx ctx;
  triad_ctx_init(&ctx);

  assert(${cFnName("nonOptionNullishCoalesce")}(&ctx, false) == 5 + 7 + 8 + 11 + 13 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${cFnName("nonOptionNullishCoalesce")}(&ctx, true) == 5 + 7 + 8 + 11 + 13 + 20 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${cFnName("testNarrowedNullish")}(&ctx, 0u) == 42 && ctx.trap_code == 0 && ctx.live_allocs == 0);

  int32_t expectedEval = 6 + 7 + 100 + 1000 + 15 + 15 + 33 + 34 + 33 + 33 + 20000 + 100000;
  assert(${cFnName("evalOrderOps")}(&ctx) == expectedEval && ctx.trap_code == 0 && ctx.live_allocs == 0);

  ${cFnName("trapOrderCall")}(&ctx); assert(ctx.trap_code == 7 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("trapOrderBin")}(&ctx); assert(ctx.trap_code == 7 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("trapOrderObjLit")}(&ctx); assert(ctx.trap_code == 7 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("trapOrderOwnedObjDiv")}(&ctx, 0u); assert(ctx.trap_code == 7 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("trapOrderOwnedObjPanic")}(&ctx, 0u); assert(ctx.trap_code == 6 && ctx.live_allocs == 0); triad_clear_trap(&ctx);

  /* Self-compares (including NaN) + narrowed option compare/assign */
  assert(${cFnName("selfComparesAndNarrowedSwitch")}(&ctx, 0u, 7, 1.5f, true, 5) == 1 + 8 + 16 + 32 + 200 + 1000 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${cFnName("selfComparesAndNarrowedSwitch")}(&ctx, 0u, 7, NAN, false, 0) == 1 + 16 + 32 && ctx.trap_code == 0 && ctx.live_allocs == 0);

  /* Slice receiver/arg left-to-right eval order */
  assert(${cFnName("sliceEvalOrder")}(&ctx, 0u) == 13 + 3000 + 30000 + 333 && ctx.trap_code == 0 && ctx.live_allocs == 0);

  /* never operands in divTrunc/unary/cast/relational */
  ${cFnName("trapOrderDivTruncPanic")}(&ctx); assert(ctx.trap_code == 7 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("trapNeverUnary")}(&ctx); assert(ctx.trap_code == 6 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("trapNeverCast")}(&ctx); assert(ctx.trap_code == 6 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("trapOrderRelPanic")}(&ctx); assert(ctx.trap_code == 7 && ctx.live_allocs == 0); triad_clear_trap(&ctx);

  printf("BOOST_ASAN_OK\\n");
  return 0;
}
`;
    expectAsanCompilers(dir, "boost", wrapRes.ir!, cMain, "BOOST_ASAN_OK");
  }, 30_000);

  test("Phase 1 boost regressions under ASan+UBSan: OwnedStruct readonly-widening, expr-pos mutating container methods, void expr, Alloc arg lowering, and move-arg eval order", () => {
    const dir = makeTempDir("triad-boost-p1-asan-");
    const file = join(dir, "p1_asan.ts");
    writeFileSync(
      file,
      `
import * as core from "@kw4r3n/triad-core";
import {
  Arena, OwnedStruct, Pool, Result, Vec, divTrunc, i32, panic,
  type Alloc, type Arena as ArenaT, type Handle, type Mut, type Ref, type Slice, type i32 as I32, type usize,
} from "@kw4r3n/triad-core";

type InnerMut = OwnedStruct<{ v: Vec<I32>; tag: I32 }>;
type OuterMut = OwnedStruct<{ inner: InnerMut; extra: Vec<I32> }>;
type InnerRo = OwnedStruct<{ readonly v: Vec<I32>; readonly tag: I32 }>;
type OuterRo = OwnedStruct<{ readonly inner: InnerRo; readonly extra: Vec<I32> }>;

// 1. OwnedStruct.create readonly-widening (nested + normal return + post-widening trap)
export function widenNestedRo(alloc: Alloc, shouldTrap: boolean): I32 {
  "use owned";
  const inner = OwnedStruct.create<{ v: Vec<I32>; tag: I32 }>({
    v: Vec.filled<I32>(alloc, 3, 7),
    tag: 11,
  });
  const outer: OuterMut = OwnedStruct.create({
    inner,
    extra: Vec.filled<I32>(alloc, 2, 5),
  });
  const ro: OuterRo = OwnedStruct.create<OuterRo>(outer);
  if (shouldTrap) {
    return divTrunc(i32(1), i32(0));
  }
  return ro.inner.v.get(0) + ro.inner.tag + ro.extra.get(1);
}

export function widenFromCopyRecord(): I32 {
  "use owned";
  const plain: { readonly a: I32; readonly b: I32 } = { a: 10, b: 20 };
  const os = OwnedStruct.create<{ a: I32; b: I32 }>(plain);
  os.a = os.a + os.b;
  return os.a;
}

// 3. Expression-position mutating container methods
function pushReturn(v: Mut<Vec<I32>>, x: I32): void {
  "use owned";
  return v.push(x);
}

function condPush(v: Mut<Vec<I32>>, flag: boolean): void {
  "use owned";
  return flag ? v.push(10) : v.push(20);
}

function setReturn(v: Mut<Vec<I32>>, idx: usize, val: I32): void {
  "use rt";
  return v.set(idx, val);
}

function sliceSetReturn(s: Mut<Slice<I32>>, idx: usize, val: I32): void {
  "use rt";
  return s.set(idx, val);
}

function sliceFillReturn(s: Mut<Slice<I32>>, val: I32): void {
  "use rt";
  return s.fill(val);
}

function clearReturn(v: Mut<Vec<I32>>): void {
  "use rt";
  return v.clear();
}

function poolSetReturn(p: Mut<Pool<I32>>, h: Handle<I32>, val: I32): void {
  "use rt";
  return p.set(h, val);
}

function arenaResetReturn(a: Mut<ArenaT>): void {
  "use rt";
  return a.reset();
}

export function exprPosMutatingContainers(alloc: Alloc): I32 {
  "use owned";
  const v = Vec.create<I32>(alloc, 4);
  pushReturn(v, 3);
  condPush(v, true);
  condPush(v, false);
  setReturn(v, 0, 5);
  sliceSetReturn(v.borrowSlice(1, 3), 1, 30);
  const sum1 = v.get(0) + v.get(1) + v.get(2); // 5 + 10 + 30 = 45
  sliceFillReturn(v.borrowSlice(0, 2), 9);
  const sum2 = v.get(0) + v.get(1) + v.get(2); // 9 + 9 + 30 = 48
  const rOk: Result<void, I32> = Result.ok(v.push(100));
  const lenAfterResPush = i32(v.length); // 4
  void rOk;
  clearReturn(v);
  const lenAfterClear = i32(v.length); // 0

  const p = Pool.create<I32>(alloc, 2);
  const h = p.insert(1);
  let pVal: I32 = 0;
  if (h !== undefined) {
    poolSetReturn(p, h, 77);
    pVal = p.get(h);
  }

  const a = Arena.create(alloc, 64);
  const buf = a.alloc<I32>(4, 1);
  const remBefore = i32(a.remaining);
  void buf;
  arenaResetReturn(a);
  const remAfter = i32(a.remaining);
  return sum1 + sum2 * 100 + lenAfterResPush * 10000 + lenAfterClear + pVal * 100000 + (remAfter > remBefore ? 1 : 0);
}

export function exprPosSetOobTrap(alloc: Alloc): void {
  "use owned";
  const v = Vec.filled<I32>(alloc, 2, 1);
  return v.set(999, 1);
}

export function exprPosPoolStaleTrap(alloc: Alloc): void {
  "use owned";
  const p = Pool.create<I32>(alloc, 2);
  const h = p.insert(1);
  if (h !== undefined) {
    void p.remove(h);
    return p.set(h, 2);
  }
}

// 4. Expression-position VoidExpression
function pushOneAndRet(v: Mut<Vec<I32>>): I32 {
  "use owned";
  v.push(42);
  return i32(v.length);
}

function retVoidPush(v: Mut<Vec<I32>>): void {
  "use owned";
  return void pushOneAndRet(v);
}

export function exprPosVoidEffects(alloc: Alloc): I32 {
  "use owned";
  const v = Vec.create<I32>(alloc, 4);
  retVoidPush(v);
  // Discarded owned temporary in void expr must drop cleanly (zero leak).
  const r1: Result<void, I32> = Result.ok(void Vec.filled<I32>(alloc, 4, 9));
  // Live local variable in void expr must NOT be dropped prematurely.
  const r2: Result<void, I32> = Result.ok(void v);
  void r1;
  void r2;
  return v.get(0) + i32(v.length);
}

export function exprPosVoidPanic(): Result<void, I32> {
  "use rt";
  return Result.ok(void panic("void-boom"));
}

export function exprPosVoidOverflow(): Result<void, I32> {
  "use rt";
  const maxI32: I32 = 2147483647;
  return Result.ok(void (maxI32 + 1));
}

// 5. Alloc argument lowering in Vec.create / Vec.filled / Pool.create / Arena.create
export function allocArgOrder(alloc: Alloc): I32 {
  "use owned";
  let n: usize = 2;
  const v = core.Vec.filled<I32>(((n = n + 1) > 0 ? alloc : alloc), n, i32(n));
  return i32(v.length) * 10 + v.get(0); // n became 3 before args[1]/args[2] -> 3*10 + 3 = 33
}

export function allocArgPanicVec(): I32 {
  "use owned";
  const v = Vec.create<I32>(panic("alloc-vec"), 4);
  return i32(v.length);
}

export function allocArgPanicPool(): I32 {
  "use owned";
  const p = Pool.create<I32>(panic("alloc-pool"), 4);
  return i32(p.capacity);
}

export function allocArgPanicArena(): I32 {
  "use owned";
  const a = Arena.create(panic("alloc-arena"), 64);
  return i32(a.remaining);
}

// 6. lowerUserCall left-to-right eval order on mode === "move" args + trap unwind drop
function consumeVecAndI32(v: Vec<I32>, x: I32): I32 {
  "use owned";
  return v.get(0) * 100 + x;
}

function makeTrappingVec(alloc: Alloc): Vec<I32> {
  "use owned";
  const cap = divTrunc(i32(1), i32(0));
  return Vec.filled<I32>(alloc, 1, cap);
}

export function moveArgEvalOrder(alloc: Alloc): I32 {
  "use owned";
  let x: I32 = 7;
  return consumeVecAndI32(Vec.filled<I32>(alloc, 2, x), (x = 99)); // 7*100 + 99 = 799
}

export function moveArgLaterTrapUnwind(alloc: Alloc, flag: boolean): I32 {
  "use owned";
  let x: I32 = 5;
  return consumeVecAndI32(Vec.filled<I32>(alloc, 4, x), flag ? panic("later-arg") : (x = 8));
}

export function moveArgEarlierTrapOrder(alloc: Alloc, flag: boolean): I32 {
  "use owned";
  return consumeVecAndI32(makeTrappingVec(alloc), flag ? panic("second-arg") : 1);
}

// Regression: moving a local variable in arg 0 while arg 1 reassigns that same local variable must snapshot arg 0 first (zero leak + left-to-right semantics)
export function moveLocalThenReassignInArg1(alloc: Alloc): I32 {
  "use owned";
  let v = Vec.filled<I32>(alloc, 2, 7);
  return consumeVecAndI32(v, i32((v = Vec.filled<I32>(alloc, 3, 9)).length));
}

// Regression: OwnedStruct.create from plain-record ternary / object-literal ternary / nullish coalescing
type PlainPair = { readonly a: I32; readonly b: I32 };

export function osFromPlainTernary(flag: boolean): I32 {
  "use owned";
  const p1: PlainPair = { a: 1, b: 2 };
  const p2: PlainPair = { a: 3, b: 4 };
  const os = OwnedStruct.create<{ a: I32; b: I32 }>(flag ? p1 : p2);
  const os2 = OwnedStruct.create<{ a: I32; b: I32 }>(flag ? { a: 10, b: 20 } : { a: 30, b: 40 });
  return os.a + os.b + os2.a + os2.b;
}

export function osFromPlainCoalesce(flag: boolean): I32 {
  "use owned";
  const opt: PlainPair | undefined = flag ? { a: 5, b: 6 } : undefined;
  const fb: PlainPair = { a: 7, b: 8 };
  const os = OwnedStruct.create<{ a: I32; b: I32 }>(opt ?? fb);
  return os.a + os.b;
}

// Regression: 4-arg mixture (move, Mut<Slice>, Option<move>, copy) with prelude + later trap unwind
function takeFour(a: Vec<I32>, s: Mut<Slice<I32>>, b: Vec<I32> | undefined, c: I32): I32 {
  "use owned";
  let r = a.get(0) * 1000 + s.get(0) * 100 + c;
  if (b !== undefined) r = r + b.get(0) * 10;
  return r;
}

export function moveArgFourMix(alloc: Alloc, trapAt: I32): I32 {
  "use owned";
  const shared = Vec.filled<I32>(alloc, 2, 3);
  const log = Vec.create<I32>(alloc, 4);
  let x: I32 = 2;
  return takeFour(
    Vec.filled<I32>(alloc, 2, x),
    shared.borrowSlice(0, 2),
    trapAt === 2 ? panic("at2") : Vec.filled<I32>(alloc, 2, (x = 5)),
    trapAt === 3 ? panic("at3") : pushOneAndRet(log) + x,
  );
}

// Regression (Item 12c): non-namespace property accesses named like @kw4r3n/triad-core exports
export function nonNamespaceCoreLikeProps(): I32 {
  "use rt";
  const r: { readonly i32: I32; readonly panic: I32; readonly Vec: I32 } = { i32: 1, panic: 2, Vec: 3 };
  return r.i32 + r.panic + r.Vec;
}
`,
    );
    const res = lowerFileToIr(file);
    expect(res.diagnostics).toEqual([]);
    expect(res.ir).toBeDefined();

    const cMain = `
int main(void) {
  TriadCtx ctx;
  triad_ctx_init(&ctx);

  /* 1. OwnedStruct.create nested readonly-widening (no double-free on normal OR trap exit!) */
  assert(${cFnName("widenNestedRo")}(&ctx, 0u, false) == 7 + 11 + 5 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  ${cFnName("widenNestedRo")}(&ctx, 0u, true);
  assert(ctx.trap_code == 7 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  assert(${cFnName("widenFromCopyRecord")}(&ctx) == 30 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${cFnName("osFromPlainTernary")}(&ctx, true) == 33 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${cFnName("osFromPlainTernary")}(&ctx, false) == 77 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${cFnName("osFromPlainCoalesce")}(&ctx, true) == 11 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${cFnName("osFromPlainCoalesce")}(&ctx, false) == 15 && ctx.trap_code == 0 && ctx.live_allocs == 0);

  /* 3. Expression-position mutating container methods */
  assert(${cFnName("exprPosMutatingContainers")}(&ctx, 0u) == 45 + 4800 + 40000 + 7700000 + 1 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  ${cFnName("exprPosSetOobTrap")}(&ctx, 0u);
  assert(ctx.trap_code == 2 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("exprPosPoolStaleTrap")}(&ctx, 0u);
  assert(ctx.trap_code == 11 && ctx.live_allocs == 0); triad_clear_trap(&ctx);

  /* 4. Expression-position VoidExpression */
  assert(${cFnName("exprPosVoidEffects")}(&ctx, 0u) == 43 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  ${cFnName("exprPosVoidPanic")}(&ctx);
  assert(ctx.trap_code == 6 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("exprPosVoidOverflow")}(&ctx);
  assert(ctx.trap_code == 1 && ctx.live_allocs == 0); triad_clear_trap(&ctx);

  /* 5. Alloc argument lowering */
  assert(${cFnName("allocArgOrder")}(&ctx, 0u) == 33 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  ${cFnName("allocArgPanicVec")}(&ctx);
  assert(ctx.trap_code == 6 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("allocArgPanicPool")}(&ctx);
  assert(ctx.trap_code == 6 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("allocArgPanicArena")}(&ctx);
  assert(ctx.trap_code == 6 && ctx.live_allocs == 0); triad_clear_trap(&ctx);

  /* 6. Move-arg left-to-right eval order + unwind drop */
  assert(${cFnName("moveArgEvalOrder")}(&ctx, 0u) == 799 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${cFnName("moveArgLaterTrapUnwind")}(&ctx, 0u, false) == 508 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  ${cFnName("moveArgLaterTrapUnwind")}(&ctx, 0u, true);
  assert(ctx.trap_code == 6 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("moveArgEarlierTrapOrder")}(&ctx, 0u, true);
  assert(ctx.trap_code == 7 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  assert(${cFnName("moveLocalThenReassignInArg1")}(&ctx, 0u) == 703 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${cFnName("moveArgFourMix")}(&ctx, 0u, 0) == 2000 + 300 + 50 + 6 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  ${cFnName("moveArgFourMix")}(&ctx, 0u, 2);
  assert(ctx.trap_code == 6 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  ${cFnName("moveArgFourMix")}(&ctx, 0u, 3);
  assert(ctx.trap_code == 6 && ctx.live_allocs == 0); triad_clear_trap(&ctx);
  assert(${cFnName("nonNamespaceCoreLikeProps")}(&ctx) == 6 && ctx.trap_code == 0 && ctx.live_allocs == 0);

  printf("P1_ASAN_OK\\n");
  return 0;
}
`;
    expectAsanCompilers(dir, "p1", res.ir!, cMain, "P1_ASAN_OK");
  }, 30_000);

  test("Phase 3 C11 hot-loop optimizations (restrict slices, A7 for normalization, bool vec_push, exported 0-call leaf) under ASan+UBSan", () => {
    const dir = makeTempDir("triad-asan-p3-");
    const file = join(dir, "p3_loops.ts");
    writeFileSync(
      file,
      `
import {
  Vec, i32, requires, usize,
  type Alloc, type Ffi, type Mut, type Ref, type Slice, type i32 as I32, type usize as Usize,
} from "@kw4r3n/triad-core";

export function expLeaf(x: I32): I32 {
  "use rt";
  return x + i32(1);
}

export function addSlicesSafe(a: Ref<Slice<I32>>, b: Mut<Slice<I32>>): I32 {
  "use rt";
  requires(a.length === b.length);
  let sum: I32 = i32(0);
  for (let i: Usize = usize(0); i < a.length; i += usize(1)) {
    const v = a.get(i) + b.get(i);
    b.set(i, v);
    sum = sum + v;
  }
  return sum;
}

export function addSlicesUnsafe(_ffi: Ffi, a: Ref<Slice<I32>>, b: Mut<Slice<I32>>): I32 {
  "use owned";
  "use unsafe";
  requires(a.length === b.length);
  let sum: I32 = i32(0);
  for (let i: Usize = usize(0); i < a.length; i += usize(1)) {
    const v = a.get(i) + b.get(i);
    b.set(i, v);
    sum = sum + v;
  }
  return sum;
}

export function forWithContinue(n: Usize): I32 {
  "use rt";
  let sum: I32 = i32(0);
  for (let i: Usize = usize(0); i < n; i += usize(1)) {
    if ((i & usize(1)) === usize(0)) continue;
    sum = sum + i32(i);
  }
  return sum;
}

export function forNestedContinue(n: Usize): I32 {
  "use rt";
  let sum: I32 = i32(0);
  for (let i: Usize = usize(0); i < n; i += usize(1)) {
    let j: Usize = usize(0);
    while (j < usize(3)) {
      j = j + usize(1);
      if (j === usize(2)) continue;
      sum = sum + i32(j);
    }
  }
  return sum;
}

export function driveP3(alloc: Alloc, ffi: Ffi): I32 {
  "use owned";
  "use unsafe";
  const a = Vec.create<I32>(alloc, usize(4));
  const b = Vec.create<I32>(alloc, usize(4));
  for (let i: Usize = usize(0); i < usize(4); i += usize(1)) {
    a.push(i32(i) + i32(1));
    b.push(i32(10));
  }
  const s1 = addSlicesSafe(a, b);
  const s2 = addSlicesUnsafe(ffi, a, b);
  return expLeaf(s1) + s2 + forWithContinue(usize(6)) + forNestedContinue(usize(3));
}
`,
    );
    const res = lowerFileToIr(file);
    expect(res.diagnostics).toEqual([]);
    const code = emitCCore(res.ir!);

    const extractBody = (name: string): string => {
      const m = code.match(new RegExp(`static(?: inline)? TRIAD_UNUSED [^\\n]* ${cFnName(name)}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
      expect(m, `missing def for ${name}`).not.toBeNull();
      return m![0];
    };

    const leafBody = extractBody("expLeaf");
    expect(leafBody).toContain("static inline TRIAD_UNUSED");
    expect(leafBody).toContain("TriadCtx *restrict ctx");
    expect(leafBody).not.toContain("triad_current_sp()");
    expect(leafBody).not.toContain("call_depth");

    const safeBody = extractBody("addSlicesSafe");
    expect(safeBody).toContain("const int32_t *restrict __sp_");
    expect(safeBody).toContain("int32_t *restrict __sp_");
    expect(safeBody).not.toContain("for_first");

    const unsafeBody = extractBody("addSlicesUnsafe");
    expect(unsafeBody).not.toContain("*restrict __sp_");

    const contBody = extractBody("forWithContinue");
    expect(contBody).toContain("for_first");

    const nestedBody = extractBody("forNestedContinue");
    expect(nestedBody).not.toContain("for_first");

    const driveBody = extractBody("driveP3");
    expect(driveBody).toMatch(/if \(TRIAD_UNLIKELY\(!triad_vec_\d+_push\(/);

    const cMain = `
int main(void) {
  TriadCtx ctx;
  triad_ctx_init(&ctx);
  // s1 = (11+12+13+14)=50, expLeaf(50)=51; b becomes [11,12,13,14], s2 = (12+14+16+18)=60
  // forWithContinue(6) = 1+3+5 = 9; forNestedContinue(3) = 3*(1+3) = 12; total = 51+60+9+12 = 132
  assert(${cFnName("driveP3")}(&ctx, 0u, 0u) == 132 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  printf("P3_LOOPS_OK\\n");
  return 0;
}
`;
    expectAsanCompilers(dir, "p3_loops", res.ir!, cMain, "P3_LOOPS_OK");
  }, 30_000);
});
