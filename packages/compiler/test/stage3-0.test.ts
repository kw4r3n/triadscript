import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { trap, type Vec } from "@kw4r3n/triad-core";
import { createHostAlloc } from "@kw4r3n/triad-core/internal";
import {
  ALLOC_LEAK_SITES_SYMBOL,
  ALLOC_STATS_SYMBOL,
  WASM_CFLAGS,
  WASM_LDFLAGS,
  buildAndLoadNativeAddon,
  buildAndLoadWasmModule,
  buildWasmBinary,
  checkFilesWithStrict,
  emitCCoreBundle,
  emitNodeAddonC,
  emitWasmBundle,
  loadNativeAddon,
  loadWasmModule,
  lowerFileToIr,
  runTestFile,
} from "../src/index.ts";
import {
  NAPI_LINK_LIBS,
  NAPI_SHARED_FLAGS,
  compileAndRunAsanC,
  createTempDirFactory,
  hasClang,
  REPO_ROOT as ROOT,
  resolveTestWasmTools,
} from "./helpers.ts";

const makeTempDir = createTempDirFactory("triad-3-0-");

function hasWasmPrefixOpcode(bytes: Uint8Array, subOpcode: number): boolean {
  for (let i = 0; i + 1 < bytes.length; i++) {
    if (bytes[i] === 0xfc && bytes[i + 1] === subOpcode) return true;
  }
  return false;
}

describe("Stage 3 Slice 3-0: Odin Tier 1 (Arena.mark/rewind, allocStats/withAllocBudget, Vec/Slice/Pool APIs, zero-init, Wasm bulk-memory)", () => {
  test("comprehensive --backend=both differential suite: Arena.mark/rewind, allocStats/withAllocBudget, Vec/Slice/Pool APIs, and zero-init edge cases", async () => {
    const dir = makeTempDir("triad-3-0-diff-");
    const cCache = join(dir, "c-cache");
    const wCache = join(dir, "w-cache");
    const modFile = join(dir, "ops.ts");
    const mainFile = join(dir, "main.ts");

    writeFileSync(
      modFile,
      `
import {
  Arena, Pool, Result, Vec, i32,
  type Alloc, type Arena as ArenaT, type ArenaBuf, type ArenaMark, type Handle, type Mut, type Ref, type Slice,
  type f64 as F64, type i32 as I32, type i64 as I64, type usize as Usize,
} from "@kw4r3n/triad-core";

export function makeArena(alloc: Alloc, cap: Usize): ArenaT {
  "use owned";
  return Arena.create(alloc, cap);
}

export function makePool(alloc: Alloc, cap: Usize): Pool<I32> {
  "use owned";
  return Pool.create<I32>(alloc, cap);
}

export function makeVec(alloc: Alloc, cap: Usize): Vec<I32> {
  "use owned";
  return Vec.create<I32>(alloc, cap);
}

export function makeZeroVecI32(alloc: Alloc, n: Usize): Vec<I32> {
  "use owned";
  return Vec.filled<I32>(alloc, n, 0);
}

export function makeNegZeroVecF64(alloc: Alloc, n: Usize): Vec<F64> {
  "use owned";
  return Vec.filled<F64>(alloc, n, -0.0);
}

export function makePosZeroVecF64(alloc: Alloc, n: Usize): Vec<F64> {
  "use owned";
  return Vec.filled<F64>(alloc, n, 0.0);
}

export function makeBoolZeroVec(alloc: Alloc, n: Usize): Vec<boolean> {
  "use owned";
  return Vec.filled<boolean>(alloc, n, false);
}

export function makeI64ZeroVec(alloc: Alloc, n: Usize): Vec<I64> {
  "use owned";
  return Vec.filled<I64>(alloc, n, 0n);
}

export function makeOptZeroVec(alloc: Alloc, n: Usize): Vec<I32 | undefined> {
  "use owned";
  return Vec.filled<I32 | undefined>(alloc, n, undefined);
}

export function makeOptSomeZeroVec(alloc: Alloc, n: Usize): Vec<I32 | undefined> {
  "use owned";
  return Vec.filled<I32 | undefined>(alloc, n, 0);
}

export function makeResultOkZeroVec(alloc: Alloc, n: Usize): Vec<Result<I32, I32>> {
  "use owned";
  return Vec.filled<Result<I32, I32>>(alloc, n, Result.ok<I32>(0));
}

type Tag = { readonly kind: "a"; readonly x: I32 } | { readonly kind: "b"; readonly y: I32 };

export function makeTaggedZeroVec(alloc: Alloc, n: Usize): Vec<Tag> {
  "use owned";
  return Vec.filled<Tag>(alloc, n, { kind: "a", x: 0 });
}

export function arenaMarkFlow(alloc: Alloc): I32 {
  "use owned";
  const a = Arena.create(alloc, 256);
  const b0 = a.alloc<I32>(2, 10);
  if (b0 === undefined) return -1;
  const usedAfterB0 = a.used;
  const cap0 = a.capacity;
  const m1 = a.mark();
  if (m1 === undefined) return -2;
  const b1 = a.alloc<I32>(3, 20);
  if (b1 === undefined) return -3;
  const m2 = a.mark();
  if (m2 === undefined) return -4;
  const b2 = a.alloc<I32>(4, 30);
  if (b2 === undefined) return -5;
  const sumBefore = a.view(b0).get(0) + a.view(b1).get(0) + a.view(b2).get(0);
  // Skip inner mark m2 by rewinding directly to m1
  a.rewind(m1);
  if (a.used !== usedAfterB0 || a.capacity !== cap0) return -6;
  // b0 is still alive!
  const b0v = a.view(b0).get(1);
  // Creating a new mark m3 at depth 1 uses a fresh monotonic 64-bit gen
  const m3 = a.mark();
  if (m3 === undefined) return -7;
  if (m3 === m1) return -8;
  const b3 = a.alloc<I32>(2, 99);
  if (b3 === undefined) return -9;
  const res = sumBefore + b0v + a.view(b3).get(0);
  a.rewind(m3);
  return res;
}

export function arenaMarkApi(a: Mut<ArenaT>): ArenaMark | undefined {
  "use rt";
  return a.mark();
}

export function arenaRewindApi(a: Mut<ArenaT>, m: ArenaMark): void {
  "use rt";
  a.rewind(m);
}

export function arenaAllocI32(a: Mut<ArenaT>, len: Usize, init: I32): ArenaBuf<I32> | undefined {
  "use rt";
  return a.alloc<I32>(len, init);
}

export function arenaReadI32(a: Ref<ArenaT>, b: ArenaBuf<I32>, idx: Usize): I32 {
  "use rt";
  return a.view(b).get(idx);
}

export function arenaPropsRt(a: Ref<ArenaT>): I32 {
  "use rt";
  return i32(a.capacity) * 1000 + i32(a.used) * 10 + i32(a.remaining === a.capacity - a.used ? 1 : 0);
}

export function arenaMaxDepthTest(alloc: Alloc): I32 {
  "use owned";
  const a = Arena.create(alloc, 64);
  let count: I32 = 0;
  let first: ArenaMark | undefined = undefined;
  for (let i: I32 = 0; i < 20; i = i + 1) {
    const m = a.mark();
    if (m !== undefined) {
      if (count === 0) first = m;
      count = count + 1;
    }
  }
  if (first !== undefined) {
    a.rewind(first);
  }
  // After rewinding back to depth 0, we can mark again!
  const again = a.mark();
  return count * 10 + (again !== undefined ? 1 : 0);
}

export function arenaEmptyCopyFromRt(a: Mut<ArenaT>): I32 {
  "use rt";
  const b1 = a.alloc<I32>(0, 0);
  const b2 = a.alloc<I32>(0, 0);
  if (b1 === undefined || b2 === undefined) return -1;
  a.view(b1).copyFrom(a.view(b2));
  return 1;
}

export function arenaOverlapCopyFromRt(a: Mut<ArenaT>): void {
  "use rt";
  const b = a.alloc<I32>(4, 7);
  if (b === undefined) return;
  a.view(b).borrowSlice(0, 3).copyFrom(a.view(b).borrowSlice(1, 4));
}

export function rtVecOps(v: Mut<Vec<I32>>, src: Ref<Slice<I32>>): I32 {
  "use rt";
  const cap0 = v.capacity;
  const ok1 = v.tryPush(10);
  const ok2 = v.tryPush(20);
  const ok3 = v.tryPush(30);
  const ok4 = v.tryPush(40);
  const ok5 = v.tryPush(50);
  const removed = v.swapRemove(1);
  // Now v = [10, 40, 30]
  v.borrowSlice(0, 2).copyFrom(src.borrowSlice(0, 2));
  return i32(cap0) * 1000 + removed * 10 + (ok1 && ok2 && ok3 && ok4 && !ok5 ? 1 : 0);
}

export function vecExtendAndReserve(alloc: Alloc, src: Ref<Slice<I32>>): Vec<I32> {
  "use owned";
  const v = Vec.create<I32>(alloc, 4);
  v.reserve(10);
  v.push(1);
  v.extendFromSlice(src);
  return v;
}

export function budgetOomUnwind(alloc: Alloc): Vec<I32> {
  "use owned";
  const a = Vec.filled<I32>(alloc, 4, 1);
  // Second allocation will exceed a 24-byte budget and must unwind 'a' cleanly with zero leaks!
  const b = Vec.filled<I32>(alloc, 8, 2);
  a.push(b.get(0));
  return a;
}

export function poolIterAndClearRt(p: Mut<Pool<I32>>): I32 {
  "use rt";
  const h1 = p.insert(10);
  const h2 = p.insert(20);
  const h3 = p.insert(30);
  if (h1 === undefined || h2 === undefined || h3 === undefined) return -1;
  // Remove middle element while iterating!
  let sum: I32 = 0;
  let cur: Handle<I32> | undefined = p.firstHandle();
  while (cur !== undefined) {
    const val = p.get(cur);
    sum = sum + val;
    const h = cur;
    if (val === 20) {
      p.remove(h);
    }
    cur = p.nextHandle(h);
  }
  const lenAfterRemove = p.length;
  p.clear();
  const afterClearFirst = p.firstHandle();
  return sum * 100 + i32(lenAfterRemove) * 10 + (afterClearFirst === undefined && !p.has(h1) ? 1 : 0);
}
`,
    );

    writeFileSync(
      mainFile,
      `
import { test, type Test } from "@kw4r3n/triad-core";
import {
  arenaAllocI32, arenaEmptyCopyFromRt, arenaMarkApi, arenaMarkFlow, arenaMaxDepthTest,
  arenaOverlapCopyFromRt, arenaPropsRt, arenaReadI32, arenaRewindApi, budgetOomUnwind,
  makeArena, makeBoolZeroVec, makeI64ZeroVec, makeNegZeroVecF64, makeOptSomeZeroVec,
  makeOptZeroVec, makePool, makePosZeroVecF64, makeResultOkZeroVec, makeTaggedZeroVec,
  makeVec, makeZeroVecI32, poolIterAndClearRt, rtVecOps, vecExtendAndReserve,
} from "./ops.ts";

test("Arena.mark/rewind nested, skip inner, monotonic 64-bit gen, depth=16 limit, reset, cross-arena T012", (t: Test) => {
  const alloc = t.alloc();
  t.eq(arenaMarkFlow(alloc), 169);
  t.eq(arenaMaxDepthTest(alloc), 161);

  using a1 = makeArena(alloc, 128);
  using a2 = makeArena(alloc, 128);
  t.eq(a1.capacity, 128);
  t.eq(a1.used, 0);
  t.eq(a1.remaining, 128);

  const b0 = arenaAllocI32(a1, 2, 11);
  if (b0 === undefined) { t.ok(false); return; }
  t.eq(a1.used, 8);
  t.eq(arenaPropsRt(a1), 128 * 1000 + 8 * 10 + 1);

  const m1 = arenaMarkApi(a1);
  if (m1 === undefined) { t.ok(false); return; }
  const b1 = arenaAllocI32(a1, 2, 22);
  if (b1 === undefined) { t.ok(false); return; }
  const m2 = arenaMarkApi(a1);
  if (m2 === undefined) { t.ok(false); return; }
  const b2 = arenaAllocI32(a1, 2, 33);
  if (b2 === undefined) { t.ok(false); return; }

  // Cross-arena rewind traps T012
  t.traps("T012", () => { arenaRewindApi(a2, m1); });

  // Skip inner mark m2 by rewinding to m1
  arenaRewindApi(a1, m1);
  t.eq(a1.used, 8);
  t.eq(arenaReadI32(a1, b0, 0), 11);
  t.traps("T012", () => { arenaReadI32(a1, b1, 0); });
  t.traps("T012", () => { arenaReadI32(a1, b2, 0); });
  t.traps("T012", () => { arenaRewindApi(a1, m2); });
  t.traps("T012", () => { arenaRewindApi(a1, m1); });

  // Re-entering depth 1 cannot revive old b1 or old m1
  const m3 = arenaMarkApi(a1);
  if (m3 === undefined) { t.ok(false); return; }
  const b3 = arenaAllocI32(a1, 2, 44);
  if (b3 === undefined) { t.ok(false); return; }
  t.eq(arenaReadI32(a1, b3, 0), 44);
  t.traps("T012", () => { arenaReadI32(a1, b1, 0); });
  t.traps("T012", () => { arenaRewindApi(a1, m1); });

  // Reset invalidates m3 and b0/b3
  a1.reset();
  t.eq(a1.used, 0);
  t.traps("T012", () => { arenaRewindApi(a1, m3); });
  t.traps("T012", () => { arenaReadI32(a1, b0, 0); });
});

test("Vec/Slice/Pool new APIs in rt, strict, and managed (including slice_epoch & T013)", (t: Test) => {
  const alloc = t.alloc();
  using v = makeVec(alloc, 4);
  using src = makeVec(alloc, 4);
  src.push(77);
  src.push(88);
  t.eq(v.capacity, 4);
  t.eq(rtVecOps(v, src), 4000 + 200 + 1);
  t.eq(v.length, 3);
  t.eq(v.get(0), 77);
  t.eq(v.get(1), 88);
  t.eq(v.get(2), 30);

  // Managed Vec: reserve, tryPush, swapRemove, copyFrom, extendFromSlice
  t.eq(v.tryPush(99), true);
  t.eq(v.tryPush(100), false);
  v.reserve(8);
  t.eq(v.capacity, 8);
  t.eq(v.swapRemove(0), 77);
  t.eq(v.get(0), 99);
  t.traps("T002", () => { v.swapRemove(99); });

  // Managed Slice.copyFrom T002 mismatch & T013 overlap
  t.traps("T002", () => { v.copyFrom(src); });
  t.traps("T013", () => { v.borrowSlice(0, 2).copyFrom(v.borrowSlice(1, 3)); });
  v.borrowSlice(0, 1).copyFrom(v.borrowSlice(2, 3));
  t.eq(v.get(0), 30);

  // Managed Vec.extendFromSlice (self-aliasing v.extendFromSlice(v.borrowSlice(...)) is now rejected statically by E3005; runtime T013 is tested directly in host parity test below)
  v.extendFromSlice(src);
  t.eq(v.length, 5);
  t.eq(v.get(3), 77);
  t.eq(v.get(4), 88);

  // Strict reserve + extendFromSlice
  using v2 = vecExtendAndReserve(alloc, src);
  t.eq(v2.capacity, 10);
  t.eq(v2.length, 3);
  t.eq(v2.get(1), 77);
  t.eq(v2.get(2), 88);

  // Empty ArenaBuf copyFrom (no NULL memcpy UB) & overlapping ArenaBuf copyFrom T013
  using ar = makeArena(alloc, 64);
  t.eq(arenaEmptyCopyFromRt(ar), 1);
  t.traps("T013", () => { arenaOverlapCopyFromRt(ar); });

  // Pool.clear, firstHandle, nextHandle (rt + managed + cap=0 + foreign T011)
  using p = makePool(alloc, 4);
  t.eq(poolIterAndClearRt(p), 6000 + 20 + 1);
  t.eq(p.length, 0);
  t.eq(p.firstHandle(), undefined);
  const mh1 = p.insert(5);
  const mh2 = p.insert(6);
  if (mh1 === undefined || mh2 === undefined) { t.ok(false); return; }
  const f1 = p.firstHandle();
  if (f1 === undefined) { t.ok(false); return; }
  const f2 = p.nextHandle(f1);
  if (f2 === undefined) { t.ok(false); return; }
  t.eq(p.nextHandle(f2), undefined);
  p.clear();
  t.eq(p.length, 0);
  t.eq(p.has(mh1), false);

  using pOther = makePool(alloc, 2);
  t.traps("T011", () => { pOther.nextHandle(mh1); });
  using p0 = makePool(alloc, 0);
  t.eq(p0.firstHandle(), undefined);
});

test("allocStats exact C vs Wasm parity and withAllocBudget (0-byte, nested, unwind, T003)", (t: Test) => {
  const alloc = t.alloc();
  const s0 = t.allocStats();
  t.eq(s0.liveAllocs, 0);
  t.eq(s0.liveBytes, 0);

  using v = makeVec(alloc, 4);
  const s1 = t.allocStats();
  t.eq(s1.liveAllocs, 1);
  t.eq(s1.liveBytes, 16);
  t.ok(s1.peakBytes >= 16);
  t.eq(s1.totalAllocs, s0.totalAllocs + 1);
  t.eq(s1.totalAllocBytes, s0.totalAllocBytes + 16);

  // Zero-alloc budget allows no-op reserve & tryPush within capacity, rejects realloc & 0-byte Arena/Pool
  t.withAllocBudget(0, () => {
    v.reserve(4);
    t.eq(v.tryPush(1), true);
  });
  t.traps("T006", () => {
    t.withAllocBudget(0, () => {
      using _a0 = makeArena(alloc, 0);
    });
  });
  t.traps("T006", () => {
    t.withAllocBudget(0, () => {
      using _p0 = makePool(alloc, 0);
    });
  });
  t.traps("T006", () => {
    t.withAllocBudget(0, () => {
      v.reserve(8);
    });
  });

  // After trapping inside withAllocBudget, budget is restored!
  v.reserve(8);
  const s2 = t.allocStats();
  t.eq(s2.liveBytes, 32);
  t.eq(s2.totalReallocs, s1.totalReallocs + 1);

  // Nested budget: inner cannot loosen outer
  t.withAllocBudget({ maxLiveDelta: 16, maxTotalBytes: 32 }, () => {
    t.traps("T006", () => {
      t.withAllocBudget({ maxLiveDelta: 1024, maxTotalBytes: 1024 }, () => {
        using _big = makeVec(alloc, 16); // 64 bytes > outer 16
      });
    });
  });

  // OOM T006 mid-function unwinds already-allocated locals with zero leaks!
  const beforeOom = t.allocStats();
  t.traps("T006", () => {
    t.withAllocBudget(24, () => {
      using _v = budgetOomUnwind(alloc);
    });
  });
  const afterOom = t.allocStats();
  t.eq(afterOom.liveAllocs, beforeOom.liveAllocs);
  t.eq(afterOom.liveBytes, beforeOom.liveBytes);

  // Invalid budget options trap T003
  t.traps("T003", () => { t.withAllocBudget(-1, () => {}); });
  t.traps("T003", () => { t.withAllocBudget(1.5, () => {}); });
});

test("all-bits-zero optimization preserves -0.0, Option.Some(0), Result.ok(0), and taggedUnion tags", (t: Test) => {
  const alloc = t.alloc();
  using vi = makeZeroVecI32(alloc, 3);
  t.eq(vi.get(0), 0);
  t.eq(vi.get(2), 0);

  using vNeg = makeNegZeroVecF64(alloc, 2);
  t.ok(Object.is(vNeg.get(0), -0));
  t.ok(Object.is(vNeg.get(1), -0));

  using vPos = makePosZeroVecF64(alloc, 2);
  t.ok(Object.is(vPos.get(0), 0));

  using vb = makeBoolZeroVec(alloc, 2);
  t.eq(vb.get(0), false);

  using v64 = makeI64ZeroVec(alloc, 2);
  t.eq(v64.get(0), 0n);

  using vNone = makeOptZeroVec(alloc, 2);
  t.eq(vNone.get(0), undefined);

  using vSome = makeOptSomeZeroVec(alloc, 2);
  t.eq(vSome.get(0), 0);

  using vRes = makeResultOkZeroVec(alloc, 2);
  t.eq(vRes.get(0), { kind: "ok", value: 0 });

  using vTag = makeTaggedZeroVec(alloc, 2);
  t.eq(vTag.get(0), { kind: "a", x: 0 });
});
`,
    );

    const res = await runTestFile(mainFile, {
      backend: "both",
      nativeOptions: { cacheDir: cCache },
      wasmOptions: { cacheDir: wCache },
    });
    expect(res.diagnostics).toEqual([]);
    expect(res.results.length).toBe(4);
    for (const r of res.results) {
      expect(r, `failed test ${r.name}: ${r.failure}`).toMatchObject({ ok: true });
    }
  }, 60_000);

  test("static checks (E4001/E4004/E3005), zero-init codegen, Wasm bulk-memory opcodes, leak-site reporting, and stock tsc --noEmit", () => {
    const dir = makeTempDir("triad-3-0-static-");

    // 1. Static diagnostics: E4001 Arena.mark/rewind in managed, E4004 Vec.reserve/extendFromSlice in rt, E3005 self-alias
    const diagFile = join(dir, "diags.ts");
    writeFileSync(
      diagFile,
      `
import { Arena, Vec, type Alloc, type Arena as ArenaT, type ArenaMark, type Mut, type Ref, type Slice, type i32 as I32 } from "@kw4r3n/triad-core";

export function badManagedArena(a: ArenaT, m: ArenaMark): void {
  const _m = a.mark();
  a.rewind(m);
}

export function badRtReserve(v: Mut<Vec<I32>>, s: Ref<Slice<I32>>): void {
  "use rt";
  v.reserve(16);
  v.extendFromSlice(s);
}

export function badSelfAlias(alloc: Alloc): void {
  "use owned";
  const v = Vec.filled<I32>(alloc, 4, 1);
  v.copyFrom(v);
  v.extendFromSlice(v);
  v.extendFromSlice(v.borrowSlice(0, 2));
}
`,
    );
    const checked = checkFilesWithStrict([diagFile]);
    const codes = checked.diagnostics.map((d) => d.code);
    expect(codes.filter((c) => c === "E4001").length).toBeGreaterThanOrEqual(2);
    expect(codes.filter((c) => c === "E4004").length).toBe(2);
    expect(codes.filter((c) => c === "E3005").length).toBe(3);

    // 2. Clean file: all-bits-zero codegen + Wasm bulk-memory opcodes + leak sites + stock tsc --noEmit
    const cleanFile = join(dir, "clean_codegen.ts");
    writeFileSync(
      cleanFile,
      `
import {
  Arena, Pool, Result, Vec, type Alloc, type Arena as ArenaT, type Mut, type Ref, type Slice,
  type f64 as F64, type i32 as I32, type i64 as I64, type usize,
} from "@kw4r3n/triad-core";

type Mode = "idle" | "run";
type Pair = { readonly a: I32; readonly b: boolean };
type Tag = { readonly kind: "a"; readonly x: I32 } | { readonly kind: "b"; readonly y: I32 };

export function zeroOptHits(alloc: Alloc, a: Mut<ArenaT>, sl: Mut<Slice<I32>>): Vec<I32> {
  "use owned";
  const v0 = Vec.filled<I32>(alloc, 8, 0);
  const vb = Vec.filled<boolean>(alloc, 8, false);
  const v64 = Vec.filled<I64>(alloc, 8, 0n);
  const vs = Vec.filled<"lit">(alloc, 4, "lit");
  const vm = Vec.filled<Mode>(alloc, 4, "idle");
  const vo = Vec.filled<I32 | undefined>(alloc, 4, undefined);
  const vp = Vec.filled<Pair>(alloc, 4, { a: 0, b: false });
  const ab = a.alloc<I32>(8, 0);
  sl.fill(0);
  if (ab !== undefined && vb.length > 0 && v64.length > 0 && vs.length > 0 && vm.length > 0 && vo.length > 0 && vp.length > 0) {
    v0.set(0, a.view(ab).get(0));
  }
  return v0;
}

export function zeroOptMisses(alloc: Alloc, dst: Mut<Slice<I32>>, src: Ref<Slice<I32>>): I32 {
  "use owned";
  const vNeg = Vec.filled<F64>(alloc, 4, -0.0);
  const vRes = Vec.filled<Result<I32, I32>>(alloc, 4, Result.ok<I32>(0));
  const vTag = Vec.filled<Tag>(alloc, 4, { kind: "a", x: 0 });
  const vSome = Vec.filled<I32 | undefined>(alloc, 4, 0);
  dst.copyFrom(src);
  return vNeg.length > 0 && vRes.length > 0 && vTag.length > 0 && vSome.length > 0 ? 1 : 0;
}

export function leakProbe(alloc: Alloc, n: usize): Vec<I32> {
  "use owned";
  return Vec.create<I32>(alloc, n);
}

export function rtClean(v: Mut<Vec<I32>>, p: Mut<Pool<I32>>, a: Mut<ArenaT>): usize {
  "use rt";
  const m = a.mark();
  if (m !== undefined) a.rewind(m);
  const h = p.firstHandle();
  if (h !== undefined) {
    const _n = p.nextHandle(h);
  }
  p.clear();
  const _ok = v.tryPush(1);
  if (v.length > 0) {
    const _r = v.swapRemove(0);
  }
  return v.capacity + a.capacity + a.used;
}
`,
    );

    // Stock tsc --noEmit must have ZERO squiggles!
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2024",
          lib: ["ES2024", "ESNext.Disposable"],
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          allowImportingTsExtensions: true,
          noEmit: true,
          types: [],
          paths: { "@kw4r3n/triad-core": [join(ROOT, "packages/core/src/index.ts")] },
        },
        include: ["./clean_codegen.ts"],
      }),
    );
    expect(() =>
      execFileSync(
        process.execPath,
        [join(ROOT, "node_modules/typescript/bin/tsc"), "-p", join(dir, "tsconfig.json"), "--noEmit"],
        {
          stdio: "pipe",
        },
      ),
    ).not.toThrow();

    const lowered = lowerFileToIr(cleanFile);
    expect(lowered.diagnostics).toEqual([]);
    const ir = lowered.ir!;
    const cCore = emitCCoreBundle(ir).code;

    // Extract zeroOptHits and zeroOptMisses C function definitions (after forward declarations)
    const hitsIdx = cCore.lastIndexOf("zeroOptHits(");
    const missesIdx = cCore.lastIndexOf("zeroOptMisses(");
    const leakIdx = cCore.lastIndexOf("leakProbe(");
    expect(hitsIdx).toBeGreaterThan(0);
    expect(missesIdx).toBeGreaterThan(hitsIdx);
    const hitsBody = cCore.slice(hitsIdx, missesIdx);
    const missesBody = cCore.slice(missesIdx, leakIdx);

    expect((hitsBody.match(/_filled_zero\(/g) ?? []).length).toBe(7);
    expect(hitsBody).toContain("triad_arena_alloc_");
    expect(hitsBody).toContain("_zero(s_");
    expect(hitsBody).toContain("_fill_zero(");
    expect(missesBody).not.toContain("_filled_zero(");
    expect((missesBody.match(/_filled\(/g) ?? []).length).toBe(4);

    // Wasm bulk-memory opcodes check (`0xfc 0x0b` memory.fill and `0xfc 0x0a` memory.copy)
    if (hasClang()) {
      const wBundle = emitWasmBundle(ir);
      const builtWasm = buildWasmBinary(wBundle.code, { cacheDir: join(dir, "w-cache") });
      const wasmBytes = readFileSync(builtWasm.path);
      expect(hasWasmPrefixOpcode(wasmBytes, 0x0b)).toBe(true); // memory.fill
      expect(hasWasmPrefixOpcode(wasmBytes, 0x0a)).toBe(true); // memory.copy

      // Leak-site reporting & swapRemove slice_epoch invalidation parity across C and Wasm!
      const cAddon = buildAndLoadNativeAddon(emitNodeAddonC(ir), { cacheDir: join(dir, "c-cache") }).addon;
      const wAddon = buildAndLoadWasmModule(ir, { cacheDir: join(dir, "w-cache") }).addon;
      for (const addon of [cAddon, wAddon]) {
        const inst = addon.createInstance({ trap });
        const alloc = createHostAlloc();
        const v = inst.leakProbe!(alloc, 6) as Vec<number>;
        const sites = inst[ALLOC_LEAK_SITES_SYMBOL]();
        expect(sites.length).toBe(1);
        expect(sites[0]!.bytes).toBe(24);
        expect(sites[0]!.file).toContain("clean_codegen.ts");
        expect(sites[0]!.line).toBeGreaterThan(0);
        expect(inst[ALLOC_STATS_SYMBOL]().liveBytes).toBe(24);
        v.push(10);
        v.push(20);
        const sl = v.borrowSlice(0, 2);
        expect(() => v.extendFromSlice(sl)).toThrow(/T013/);
        expect(v.swapRemove(0)).toBe(10);
        expect(() => sl.get(0)).toThrow(/T008/);
        v.dispose();
        expect(inst[ALLOC_LEAK_SITES_SYMBOL]()).toEqual([]);
        expect(inst[ALLOC_STATS_SYMBOL]().liveBytes).toBe(0);
      }
    }
  }, 45_000);

  test("ASan/UBSan/LSan standalone pure C core with TRIAD_TRACK_ALLOCS (Arena.mark/rewind, empty ArenaBuf copyFrom, Pool.clear UINT32_MAX retirement, budget T006 unwind)", () => {
    const dir = makeTempDir("triad-3-0-asan-");
    const file = join(dir, "core30.ts");
    writeFileSync(
      file,
      `
import {
  Arena, Pool, Vec, type Alloc, type i32 as I32, type usize,
} from "@kw4r3n/triad-core";

export function runArenaMarkAsan(alloc: Alloc): I32 {
  "use owned";
  const a = Arena.create(alloc, 128);
  const b0 = a.alloc<I32>(0, 0);
  const b1 = a.alloc<I32>(0, 0);
  if (b0 === undefined || b1 === undefined) return -1;
  a.view(b0).copyFrom(a.view(b1));
  const m1 = a.mark();
  if (m1 === undefined) return -2;
  const b2 = a.alloc<I32>(4, 0);
  if (b2 === undefined) return -3;
  a.view(b2).set(0, 42);
  const v = a.view(b2).get(0);
  a.rewind(m1);
  return v;
}

export function runVecPoolAsan(alloc: Alloc, n: usize): I32 {
  "use owned";
  const v = Vec.filled<I32>(alloc, n, 0);
  v.reserve(12);
  const src = Vec.filled<I32>(alloc, 3, 5);
  v.extendFromSlice(src);
  const r = v.swapRemove(0);
  const p = Pool.create<I32>(alloc, 3);
  const h1 = p.insert(10);
  const h2 = p.insert(20);
  if (h1 === undefined || h2 === undefined) return -1;
  let total: I32 = 0;
  let cur = p.firstHandle();
  while (cur !== undefined) {
    total = total + p.get(cur);
    cur = p.nextHandle(cur);
  }
  p.clear();
  return total + r + v.get(v.length - 1);
}

export function runBudgetUnwindAsan(alloc: Alloc): Vec<I32> {
  "use owned";
  const v1 = Vec.filled<I32>(alloc, 4, 1);
  const v2 = Vec.filled<I32>(alloc, 8, 2);
  v1.push(v2.get(0));
  return v1;
}

export function makePoolForRetire(alloc: Alloc): Pool<I32> {
  "use owned";
  return Pool.create<I32>(alloc, 2);
}
`,
    );

    const lowered = lowerFileToIr(file);
    expect(lowered.diagnostics).toEqual([]);
    const ir = lowered.ir!;
    const fnByName = new Map(ir.fns.map((f) => [f.name, f]));
    const cName = (n: string) => `triad_fn_${fnByName.get(n)!.name}`;
    const coreBundle = emitCCoreBundle(ir);
    const poolDrop = coreBundle.registry.dropFnName(fnByName.get("makePoolForRetire")!.ret)!;
    const poolPrefix = coreBundle.registry.poolHelperPrefix(
      fnByName.get("makePoolForRetire")!.ret as Parameters<typeof coreBundle.registry.poolHelperPrefix>[0],
    );

    const harness = `
int main(void) {
  TriadCtx ctx;
  triad_ctx_init(&ctx);

  assert(${cName("runArenaMarkAsan")}(&ctx, 0u) == 42 && ctx.trap_code == 0);
  assert(ctx.live_allocs == 0 && ctx.live_bytes == 0);

  assert(${cName("runVecPoolAsan")}(&ctx, 0u, 2u) == 35 && ctx.trap_code == 0);
  assert(ctx.live_allocs == 0 && ctx.live_bytes == 0);

  // Pool.clear() must retire slot at UINT32_MAX generation (never wrap to 0!)
  {
    __auto_type p = ${cName("makePoolForRetire")}(&ctx, 0u);
    assert(ctx.trap_code == 0);
    __auto_type h0 = ${poolPrefix}_insert(&p, 11);
    __auto_type h1 = ${poolPrefix}_insert(&p, 22);
    assert(h0.some && h1.some);
    p.gens[h0.val.index] = UINT32_MAX;
    ${poolPrefix}_clear(&p);
    assert(p.len == 0u && p.used[h0.val.index] == 0u && p.gens[h0.val.index] == UINT32_MAX);
    // Only 1 slot remains insertable because slot h0 was permanently retired!
    __auto_type h2 = ${poolPrefix}_insert(&p, 33);
    __auto_type h3 = ${poolPrefix}_insert(&p, 44);
    assert(h2.some && !h3.some);
    ${poolDrop}(&ctx, &p);
  }
  assert(ctx.live_allocs == 0 && ctx.live_bytes == 0);

  // Budget T006 unwind
  ctx.budget_total_limit = (int64_t)(ctx.total_alloc_bytes + 24ULL);
  (void)${cName("runBudgetUnwindAsan")}(&ctx, 0u);
  assert(ctx.trap_code == 6);
  assert(ctx.live_allocs == 0 && ctx.live_bytes == 0);
  triad_clear_trap(&ctx);

#if defined(TRIAD_TRACK_ALLOCS) && TRIAD_TRACK_ALLOCS
  assert(ctx.alloc_sites_len == 0u);
#endif
  triad_ctx_destroy(&ctx);
  printf("SLICE30_ASAN_OK\\n");
  return 0;
}
`;
    // Compile & execute without define, with #define TRIAD_TRACK_ALLOCS 0, and with #define TRIAD_TRACK_ALLOCS 1 under ASan+UBSan+LSan!
    const disabledCore = `#define TRIAD_TRACK_ALLOCS 0\n${coreBundle.code}`;
    const trackedCore = `#define TRIAD_TRACK_ALLOCS 1\n${coreBundle.code}`;
    const compilers = [process.env.CC || "cc", ...(hasClang() ? ["clang"] : [])];
    for (let i = 0; i < compilers.length; i++) {
      expect(
        compileAndRunAsanC(dir, `slice30_untracked_${i}`, coreBundle.code, harness, compilers[i]!).trim(),
      ).toBe("SLICE30_ASAN_OK");
      expect(
        compileAndRunAsanC(dir, `slice30_disabled_${i}`, disabledCore, harness, compilers[i]!).trim(),
      ).toBe("SLICE30_ASAN_OK");
      expect(
        compileAndRunAsanC(dir, `slice30_tracked_${i}`, trackedCore, harness, compilers[i]!).trim(),
      ).toBe("SLICE30_ASAN_OK");
    }

    // Verify REAL CLI flag `-DTRIAD_TRACK_ALLOCS=0` (with `-Wundef -Wall -Wextra -Werror`) compiles cleanly
    // and actually disables leak-site recording in pure C, Node-API `.node`, and freestanding Wasm builds.
    const nodeIncDir = join(process.execPath, "..", "..", "include", "node");
    const napiCPath = join(dir, "slice30_napi_off.c");
    const napiNodePath = join(dir, "slice30_napi_off.node");
    writeFileSync(napiCPath, emitNodeAddonC(ir));
    execFileSync(
      process.env.CC || "cc",
      [
        "-std=gnu11",
        ...NAPI_SHARED_FLAGS,
        `-I${nodeIncDir}`,
        "-Wall",
        "-Wextra",
        "-Wundef",
        "-Werror",
        "-DTRIAD_TRACK_ALLOCS=0",
        napiCPath,
        "-o",
        napiNodePath,
        ...NAPI_LINK_LIBS,
      ],
      { stdio: "pipe" },
    );
    const cOff = loadNativeAddon(napiNodePath);

    const wBundle = emitWasmBundle(ir);
    const wasmCPath = join(dir, "slice30_wasm_off.c");
    const wasmObjPath = join(dir, "slice30_wasm_off.o");
    const wasmOutPath = join(dir, "slice30_wasm_off.wasm");
    writeFileSync(wasmCPath, wBundle.code);
    const wasmStrictFlags = WASM_CFLAGS.filter((f) => f !== "-w");
    const { clang: wasmClang, wasmLd } = resolveTestWasmTools();
    execFileSync(
      wasmClang,
      [
        ...wasmStrictFlags,
        "-Wall",
        "-Wextra",
        "-Wundef",
        "-Werror",
        "-DTRIAD_TRACK_ALLOCS=0",
        "-c",
        wasmCPath,
        "-o",
        wasmObjPath,
      ],
      { stdio: "pipe" },
    );
    execFileSync(
      wasmLd,
      [...WASM_LDFLAGS, wasmObjPath, "-o", wasmOutPath],
      { stdio: "pipe" },
    );
    const wOff = loadWasmModule(wasmOutPath, wBundle.schema);

    const alloc = createHostAlloc();
    for (const addon of [cOff, wOff]) {
      const inst = addon.createInstance({ trap });
      const v = inst.runBudgetUnwindAsan!(alloc) as Vec<number>;
      try {
        expect(inst[ALLOC_STATS_SYMBOL]().liveAllocs).toBe(1);
        expect(inst[ALLOC_LEAK_SITES_SYMBOL]()).toEqual([]);
      } finally {
        v.dispose();
      }
      expect(inst[ALLOC_STATS_SYMBOL]().liveAllocs).toBe(0);
    }
  }, 45_000);
});
