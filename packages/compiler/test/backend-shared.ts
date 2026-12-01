import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { expect } from "vitest";
import {
  Test,
  TestFailure,
  deepEq,
  trap,
  type Arena,
  type Handle,
  type OwnedStruct,
  type Pool,
  type Slice,
  type Vec,
} from "@kw4r3n/triad-core";
import { NATIVE_HANDLE_SYMBOL, createHostAlloc } from "@kw4r3n/triad-core/internal";
import { NativeBuildError, pruneCacheDir, runAtomicCachedCompile } from "../src/build-cache.ts";
import { expectBuildError, expectTrapCode } from "./helpers.ts";

export interface TriadBackendAddon {
  createInstance(opts?: { trap?: typeof trap }): Record<string, (...args: unknown[]) => unknown>;
}

export const HANDLES_PARITY_TS = `
import {
  Arena, OwnedStruct, Pool, Result, Vec, i32,
  type Alloc, type Arena as ArenaT, type Mut, type Ref, type Slice, type f32, type usize,
} from "@kw4r3n/triad-core";

interface Inner {
  count: i32;
  readonly fixed: i32;
  items: Vec<f32>;
}

interface Outer {
  label: i32;
  inner: OwnedStruct<Inner>;
  extra: Vec<f32>;
}

export function makeVec(alloc: Alloc, n: usize, val: f32): Vec<f32> {
  "use owned";
  return Vec.filled<f32>(alloc, n, val);
}
export function makeIntVec(alloc: Alloc, n: usize): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, n, 7);
}
export function makePool(alloc: Alloc, cap: usize): Pool<i32> {
  "use owned";
  return Pool.create<i32>(alloc, cap);
}
export function makeArena(alloc: Alloc, bytes: usize): ArenaT {
  "use owned";
  return Arena.create(alloc, bytes);
}
export function makeOuter(alloc: Alloc): OwnedStruct<Outer> {
  "use owned";
  return OwnedStruct.create<Outer>({
    label: 10,
    inner: OwnedStruct.create<Inner>({
      count: 1,
      fixed: 99,
      items: Vec.filled<f32>(alloc, 4, 2),
    }),
    extra: Vec.filled<f32>(alloc, 2, 5),
  });
}
export function makeCopyStruct(): OwnedStruct<{ count: i32; readonly id: i32 }> {
  "use owned";
  return OwnedStruct.create({ count: 3, id: 7 });
}
export function makeResultVec(alloc: Alloc, ok: boolean): Result<Vec<f32>, i32> {
  "use owned";
  if (ok) return Result.ok<Vec<f32>>(Vec.filled<f32>(alloc, 3, 4));
  return Result.err<i32>(404);
}
export function sumSlice(s: Ref<Slice<f32>>): f32 {
  "use rt";
  let acc: f32 = 0;
  for (let i: usize = 0; i < s.length; i += 1) acc += s.get(i);
  return acc;
}
export function scaleSlice(s: Mut<Slice<f32>>, factor: f32): void {
  "use rt";
  for (let i: usize = 0; i < s.length; i += 1) s.set(i, s.get(i) * factor);
}
export function consumeVec(v: Vec<f32>): usize { "use owned"; return v.length; }
export function takeVecAndI32(v: Vec<f32>, x: i32): i32 { "use owned"; return i32(v.length) + x; }
export function takeTwoVecs(a: Vec<f32>, b: Vec<f32>): usize { "use owned"; return a.length + b.length; }
export function takeMoveAndRef(a: Vec<f32>, b: Ref<Vec<f32>>): usize { "use owned"; return a.length + b.length; }
export function consumeOuter(o: OwnedStruct<Outer>): i32 {
  "use owned";
  return o.label + o.inner.count + i32(o.inner.items.length) + i32(o.extra.length);
}
export function bumpOuter(o: Mut<OwnedStruct<Outer>>): void {
  "use owned";
  o.label += 1;
  o.inner.count += 10;
  o.inner.items.push(8);
}
`;

/** Shared primitive/BigInt/strLit/Option/Record/TaggedUnion/Result boundary marshaling assertions. */
export function assertBoundaryMarshalCore(addon: TriadBackendAddon, expectedFileSubstr: string): void {
  const inst = addon.createInstance({ trap });

  expect(inst.sumAllNums!(-128, -32768, 100, 255, 65535, 1000, 50, 1.5, 0.25)).toBe(
    -128 - 32768 + 100 + 255 + 65535 + 1000 + 50 + 1.5 + 0.25,
  );
  expect(inst.bigAdd!(9000000000000000000n, 7n)).toBe(9000000000000000007n);
  expect(inst.ubigAdd!(18446744073709551610n, 5n)).toBe(18446744073709551615n);
  expect(inst.echoBool!(true)).toBe(false);
  expect(inst.echoMode!("fast")).toBe("safe");
  expect(inst.optUndef!(undefined)).toBeUndefined();
  expect(inst.optUndef!(10)).toBe(11);
  expect(inst.echoPt!({ x: 3, y: 1.5 })).toEqual({ x: 4, y: 2 });
  expect(inst.echoEv!({ kind: "a", v: 7 })).toEqual({ kind: "a", v: 14 });
  expect(inst.echoEv!({ kind: "b", msg: "fast" })).toEqual({ kind: "b", msg: "safe" });
  expect(inst.safeDiv!(10, 3)).toEqual({ kind: "ok", value: 3 });
  expect(inst.safeDiv!(10, 0)).toEqual({ kind: "err", error: "safe" });
  expect(inst.unwrapOrZero!({ kind: "ok", value: 42 })).toBe(42);
  expect(inst.unwrapOrZero!({ kind: "err", error: "fast" })).toBe(-1);

  const t004 = expectTrapCode(() => inst.safeDiv!(-1, 2), "T004");
  expect(t004.pos?.file).toContain(expectedFileSubstr);
  expect(t004.pos?.line).toBeGreaterThan(0);

  expectTrapCode(() => inst.bigAdd!(9223372036854775807n, 1n), "T001");

  expectTrapCode(() => inst.sumAllNums!(128, 0, 0, 0, 0, 0, 0, 0, 0), "T003");
  expectTrapCode(() => inst.sumAllNums!(1.5, 0, 0, 0, 0, 0, 0, 0, 0), "T003");
  expectTrapCode(() => inst.sumAllNums!(Number.NaN, 0, 0, 0, 0, 0, 0, 0, 0), "T003");
  expectTrapCode(() => inst.sumAllNums!(0, 0, 0, -1, 0, 0, 0, 0, 0), "T003");
  expectTrapCode(() => inst.sumAllNums!(0, 0, 0, 0, 0, 0, 0, "bad", 0), "T003");
  expectTrapCode(() => inst.bigAdd!(1, 2n), "T003");
  expectTrapCode(() => inst.bigAdd!(9223372036854775808n, 0n), "T003");
  expectTrapCode(() => inst.ubigAdd!(-1n, 0n), "T003");
  expectTrapCode(() => inst.ubigAdd!(18446744073709551616n, 0n), "T003");
  expectTrapCode(() => inst.echoBool!(1), "T003");
  expectTrapCode(() => inst.echoMode!("unknown"), "T003");
  expectTrapCode(() => inst.optUndef!(null), "T003");
  expectTrapCode(() => inst.echoEv!({ kind: "z", v: 1 }), "T003");
  expectTrapCode(() => inst.unwrapOrZero!({ kind: "bad" }), "T003");

  const rawInst = addon.createInstance();
  let rawErr: unknown;
  try {
    rawInst.safeDiv!(-1, 2);
  } catch (e) {
    rawErr = e;
  }
  if (rawErr === undefined) expect.unreachable("expected error");
  expect((rawErr as { code?: string }).code).toBe("T004");
  expect(inst.triad_live_allocs!()).toBe(0);
  expect(inst.triad_live_managed_handles!()).toBe(0);
}

/** Shared Vec/Slice/Pool/Arena/OwnedStruct handle parity assertions across C Node-API and Wasm. */
export function assertHandlesParity(addon: TriadBackendAddon): void {
  const inst = addon.createInstance({ trap });
  const inst2 = addon.createInstance({ trap });
  const alloc = createHostAlloc();

  // 1. Vec & Slice full method suite + NATIVE_HANDLE_SYMBOL + deepEq + Test.eqSlice
  const v1 = inst.makeVec!(alloc, 6, 1.5) as Vec<number>;
  const v2 = inst.makeVec!(alloc, 6, 1.5) as Vec<number>;
  expect(NATIVE_HANDLE_SYMBOL in v1).toBe(true);
  expect(deepEq(v1, v1)).toBe(true);
  expect(deepEq(v1, v2)).toBe(false);
  expect(String(v1)).toBe("[TriadVec]");
  expect(inst.triad_live_allocs!()).toBe(2);
  expect(inst.triad_live_managed_handles!()).toBe(2);

  const vecCtor = Object.getPrototypeOf(v1).constructor as new () => unknown;
  expect(() => new vecCtor()).toThrow(TypeError);

  v1.set(0, 10);
  expect(v1.get(0)).toBe(10);
  expectTrapCode(() => v1.get(6), "T002");
  v1.push(20);
  expect(v1.length).toBe(7);
  expect(v1.pop()).toBe(20);
  expect(v1.length).toBe(6);

  const slA = v1.borrowSlice(1, 4) as Slice<number>;
  const slB = v2.borrowSlice(0, 3) as Slice<number>;
  expect(NATIVE_HANDLE_SYMBOL in slA).toBe(true);
  expect(slA.length).toBe(3);
  const t = new Test();
  t.eqSlice(slA, slB);
  for (let i = 0; i < 32; i++) v1.push(i);
  expect(slA.get(0)).toBe(1.5);
  const subSl = slA.borrowSlice(1, 3);
  subSl.fill(3);
  expect(inst.sumSlice!(slA)).toBe(1.5 + 3 + 3);
  inst.scaleSlice!(subSl, 2);
  expect(v1.get(2)).toBe(6);
  expect(v1.get(3)).toBe(6);
  expect(() => t.eqSlice(slA, slB)).toThrow(TestFailure);

  inst.triad_check_slice_overlap!(v1.borrowSlice(0, 3), v1.borrowSlice(3, 6));
  inst.triad_check_slice_overlap!(v1.borrowSlice(2, 2), v1.borrowSlice(0, 6));
  const t013 = expectTrapCode(
    () => inst.triad_check_slice_overlap!(v1.borrowSlice(0, 4), v1.borrowSlice(3, 6), "handles.ts", 12, 3),
    "T013",
  );
  expect(t013.pos).toEqual({ file: "handles.ts", line: 12, col: 3 });

  v1.clear();
  expect(v1.length).toBe(0);
  expect(v1.pop()).toBeUndefined();
  expectTrapCode(() => slA.get(0), "T008");

  const iv = inst.makeIntVec!(alloc, 2) as Vec<number>;
  expectTrapCode(() => inst.sumSlice!(iv), "T003");
  expectTrapCode(() => inst.sumSlice!({ [NATIVE_HANDLE_SYMBOL]: true }), "T003");
  expectTrapCode(() => inst2.sumSlice!(v2), "T008");
  iv.dispose();

  expectTrapCode(() => inst.takeVecAndI32!(v2, 1.5), "T003");
  expect(v2.length).toBe(6);
  expectTrapCode(() => inst.takeTwoVecs!(v2, v2), "T008");
  expect(v2.length).toBe(6);
  expectTrapCode(() => inst.takeMoveAndRef!(v2, v2), "T008");
  expect(v2.length).toBe(6);

  expect(inst.consumeVec!(v2)).toBe(6);
  expect(String(v2)).toBe("[TriadVec(disposed)]");
  expectTrapCode(() => v2.length, "T008");
  expectTrapCode(() => inst.consumeVec!(v2), "T008");
  v2.dispose();
  v2[Symbol.dispose]();
  v1.dispose();
  v1.dispose();
  expect(inst.triad_live_allocs!()).toBe(0);
  expect(inst.triad_live_managed_handles!()).toBe(0);

  // 2. Pool
  {
    using p = inst.makePool!(alloc, 2) as Pool<number>;
    expect(NATIVE_HANDLE_SYMBOL in p).toBe(true);
    expect(p.capacity).toBe(2);
    expect(p.length).toBe(0);
    const h1 = p.insert(100) as Handle<number>;
    const h2 = p.insert(200) as Handle<number>;
    expect(p.insert(300)).toBeUndefined();
    expect(p.has(h1)).toBe(true);
    expect(p.get(h1)).toBe(100);
    p.set(h1, 111);
    expect(p.remove(h1)).toBe(111);
    expect(p.has(h1)).toBe(false);
    expectTrapCode(() => p.get(h1), "T011");
    expect(p.get(h2)).toBe(200);
    expect(inst.triad_live_allocs!()).toBe(1);
    expect(inst.triad_live_managed_handles!()).toBe(1);
  }
  expect(inst.triad_live_allocs!()).toBe(0);
  expect(inst.triad_live_managed_handles!()).toBe(0);

  // 3. Arena (remaining, reset, dispose ONLY — NO alloc/view exposed)
  {
    using a = inst.makeArena!(alloc, 128) as Arena & Record<string, unknown>;
    expect(NATIVE_HANDLE_SYMBOL in a).toBe(true);
    expect(a.remaining).toBe(128);
    expect(a.alloc).toBeUndefined();
    expect(a.view).toBeUndefined();
    a.reset();
    expect(a.remaining).toBe(128);
    expect(inst.triad_live_allocs!()).toBe(1);
    expect(inst.triad_live_managed_handles!()).toBe(1);
  }
  expect(inst.triad_live_allocs!()).toBe(0);
  expect(inst.triad_live_managed_handles!()).toBe(0);

  // 4. Nested OwnedStruct
  const st = inst.makeOuter!(alloc) as OwnedStruct<{
    label: number;
    inner: OwnedStruct<{ count: number; readonly fixed: number; items: Vec<number> }>;
    extra: Vec<number>;
  }>;
  expect(NATIVE_HANDLE_SYMBOL in st).toBe(true);
  expect(inst.triad_live_allocs!()).toBe(2);
  expect(inst.triad_live_managed_handles!()).toBe(2);

  const innerView = st.inner;
  const itemsView = innerView.items;
  expect(st.label).toBe(10);
  expect(innerView.count).toBe(1);
  expect(innerView.fixed).toBe(99);
  expect(() => {
    (innerView as unknown as { fixed: number }).fixed = 123;
  }).toThrow(TypeError);
  expectTrapCode(() => innerView.dispose(), "T008");
  expectTrapCode(() => itemsView.dispose(), "T008");
  expectTrapCode(() => itemsView[Symbol.dispose](), "T008");

  innerView.count = 5;
  itemsView.push(77);
  expect(st.inner.count).toBe(5);
  expect(st.inner.items.length).toBe(5);
  inst.bumpOuter!(st);
  expect(st.label).toBe(11);
  expect(st.inner.count).toBe(15);
  expect(st.inner.items.length).toBe(6);

  const freshVec = inst.makeVec!(alloc, 10, 3) as Vec<number>;
  expect(inst.triad_live_allocs!()).toBe(3);
  expect(inst.triad_live_managed_handles!()).toBe(3);
  expectTrapCode(() => {
    st.inner.items = st.extra;
  }, "T008");
  st.inner.items = freshVec;
  expect(inst.triad_live_allocs!()).toBe(2);
  expect(inst.triad_live_managed_handles!()).toBe(2);
  expectTrapCode(() => freshVec.length, "T008");
  expectTrapCode(() => itemsView.length, "T008");
  expectTrapCode(() => innerView.count, "T008");
  expect(st.inner.items.length).toBe(10);

  const freshView = st.inner.items;
  expect(inst.consumeOuter!(st)).toBe(11 + 15 + 10 + 2);
  expectTrapCode(() => st.label, "T008");
  expectTrapCode(() => freshView.length, "T008");
  st.dispose();
  expect(inst.triad_live_allocs!()).toBe(0);
  expect(inst.triad_live_managed_handles!()).toBe(0);

  // 5. Copy-only OwnedStruct
  const cs = inst.makeCopyStruct!() as OwnedStruct<{ count: number; readonly id: number }>;
  expect(cs.count).toBe(3);
  expect(cs.id).toBe(7);
  cs.count = 42;
  expect(cs.count).toBe(42);
  expect(inst.triad_live_allocs!()).toBe(0);
  expect(inst.triad_live_managed_handles!()).toBe(0);
  cs.dispose();
  expectTrapCode(() => cs.count, "T008");
  cs.dispose();

  // 6. Result<Vec<f32>, i32>
  const rOk = inst.makeResultVec!(alloc, true) as { kind: "ok"; value: Vec<number> };
  expect(rOk.kind).toBe("ok");
  expect(rOk.value.length).toBe(3);
  expect(inst.triad_live_allocs!()).toBe(1);
  expect(inst.triad_live_managed_handles!()).toBe(1);
  rOk.value.dispose();
  expect(inst.triad_live_allocs!()).toBe(0);
  expect(inst.triad_live_managed_handles!()).toBe(0);
  expect(inst.makeResultVec!(alloc, false)).toEqual({ kind: "err", error: 404 });
}

/** Shared security hardening assertions (readonly OwnedStruct, Mut aliasing/T013, cross-addon, nested view overwrite, ArenaBuf T012, strings, Symbol.for). */
export function assertSecurityHardeningCore(
  addonA: TriadBackendAddon,
  instA: Record<string, (...args: unknown[]) => unknown>,
  instB: Record<string, (...args: unknown[]) => unknown>,
): void {
  const alloc = createHostAlloc();

  // 1. Readonly OwnedStruct enforcement + stolen setter
  const ro = instA.makeRoBox!(alloc) as OwnedStruct<{ readonly x: number; readonly items: Vec<number> }>;
  const mut = instA.makeMutBox!(alloc) as OwnedStruct<{ x: number; items: Vec<number> }>;
  expect(instA.readRoBox!(mut)).toBe(20);
  expect(instA.readRoBox!(ro)).toBe(10);
  expectTrapCode(() => instA.mutateBox!(ro), "T003");
  const mutSetX = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(mut), "x")!.set!;
  expect(() => mutSetX.call(ro, 777)).toThrow(TypeError);
  expect(ro.x).toBe(10);
  ro.dispose();
  mut.dispose();

  // 2. Exclusive Mut aliasing + T013 + cross-addon isolation + prototype method theft
  const v = instA.makeVec!(alloc, 4) as Vec<number>;
  const sl = v.borrowSlice(0, 4);
  expectTrapCode(() => instA.dangerPushAndRead!(v, sl), "T008");
  expectTrapCode(() => instA.copySlices!(v.borrowSlice(0, 3), v.borrowSlice(2, 4)), "T013");
  expect(instA.copySlices!(v.borrowSlice(0, 2), v.borrowSlice(2, 4))).toBe(2);
  expectTrapCode(() => instB.readVecB!(v), "T003");
  const vb = instB.makeVecB!(alloc) as Vec<number>;
  const pushA = Object.getPrototypeOf(v).push as (x: number) => void;
  expect(() => pushA.call(vb, 1)).toThrow(TypeError);
  expect(() => pushA.call(null, 1)).toThrow(TypeError);
  v.dispose();
  expectTrapCode(() => pushA.call(v, 1), "T008");
  vb.dispose();

  // 3. Nested OwnedStruct overwrite via view + disjoint field Mut borrow
  const top = instA.makeTop!(alloc) as OwnedStruct<{
    mid: OwnedStruct<{ leaf: OwnedStruct<{ a: Vec<number>; b: Vec<number> }> }>;
  }>;
  instA.pushTwo!(top.mid.leaf.a, top.mid.leaf.b);
  expect(top.mid.leaf.a.length).toBe(3);
  expect(top.mid.leaf.b.length).toBe(4);
  expectTrapCode(() => instA.pushTwo!(top.mid.leaf.a, top.mid.leaf.a), "T008");
  const oldAView = top.mid.leaf.a;
  const newLeaf = instA.makeLeaf!(alloc) as OwnedStruct<{ a: Vec<number>; b: Vec<number> }>;
  top.mid.leaf = newLeaf;
  expect(instA.triad_live_allocs!()).toBe(2);
  expect(instA.triad_live_managed_handles!()).toBe(2);
  expectTrapCode(() => oldAView.length, "T008");
  expectTrapCode(() => newLeaf.a, "T008");
  expect(top.mid.leaf.a.length).toBe(5);
  top.dispose();

  // 4. Forged ArenaBuf T012 + Arena.create(0) + Arena.alloc(0)
  const ar = instA.makeArena!(alloc, 64) as Arena;
  const b0 = instA.allocArena!(ar, 1) as {
    arenaId: number;
    offset: number;
    length: number;
    depth: number;
    gen: bigint;
  };
  expect(typeof b0.gen).toBe("bigint");
  expect(b0.depth).toBe(0);
  expect(instA.readArena!(ar, b0)).toBe(7);
  expectTrapCode(
    () =>
      instA.readArena!(ar, {
        __triadArenaBuf: true,
        arenaId: b0.arenaId,
        offset: 32,
        length: 4,
        depth: b0.depth,
        gen: b0.gen,
      }),
    "T012",
  );
  expectTrapCode(
    () =>
      instA.readArena!(ar, {
        __triadArenaBuf: true,
        arenaId: b0.arenaId,
        offset: b0.offset,
        length: b0.length,
        depth: 1,
        gen: b0.gen,
      }),
    "T012",
  );
  expectTrapCode(
    () =>
      instA.readArena!(ar, {
        __triadArenaBuf: true,
        arenaId: b0.arenaId,
        offset: b0.offset,
        length: b0.length,
        gen: b0.gen,
      }),
    "T003",
  );
  ar.reset();
  expectTrapCode(() => instA.readArena!(ar, b0), "T012");
  ar.dispose();

  const ar0 = instA.makeArena!(alloc, 0) as Arena;
  const zeroBuf = instA.allocArena!(ar0, 0) as { length: number };
  expect(zeroBuf.length).toBe(0);
  expect(instA.allocArena!(ar0, 1)).toBeUndefined();
  expect(instA.viewArenaLen!(ar0, zeroBuf)).toBe(0);
  ar0.dispose();

  // 5. Result<T, never>, UTF-8 / NUL / trigraph strings, Vec<Option>.pop T003, Symbol.for resilience, throwing opts.trap
  expect(instA.okOnly!(5)).toEqual({ kind: "ok", value: 5 });
  expect(instA.errOnly!(9)).toEqual({ kind: "err", error: 9 });
  expect(instA.echoStr!("日本語")).toBe("日本語");
  expect(instA.echoStr!("a\0b")).toBe("a\0b");
  expect(instA.echoStr!("x??=y")).toBe("x??=y");
  const ov = instA.makeOptVec!(alloc) as Vec<number | undefined>;
  expect(ov.get(0)).toBe(1);
  expect(ov.get(1)).toBeUndefined();
  expectTrapCode(() => ov.pop(), "T003");
  expect(ov.length).toBe(2);
  ov.dispose();

  const origFor = Symbol.for;
  try {
    (Symbol as { for: typeof Symbol.for }).for = () => {
      throw new Error("mutated-symbol-for");
    };
    const inst2 = addonA.createInstance({ trap });
    const v2 = inst2.makeVec!(alloc, 2) as Vec<number>;
    expect(NATIVE_HANDLE_SYMBOL in v2).toBe(true);
    v2.dispose();
  } finally {
    (Symbol as { for: typeof Symbol.for }).for = origFor;
  }
  expect(() =>
    addonA.createInstance({
      get trap(): typeof trap {
        throw new Error("trap-getter-boom");
      },
    }),
  ).toThrow("trap-getter-boom");
}

/** Shared JS getter reentrancy, semantic handle compat, and C/Wasm-side slice_epoch invalidation assertions. */
export function assertReentrancyAndCompatCore(inst: Record<string, (...args: unknown[]) => unknown>): void {
  const alloc = createHostAlloc();

  // 1. Handle method JS getter reentrancy
  const v1 = inst.makePtVec!(alloc) as Vec<{ readonly x: number }>;
  expectTrapCode(() => v1.set(0, { get x() { v1.dispose(); return 9; } }), "T008");

  const v2 = inst.makePtVec!(alloc) as Vec<{ readonly x: number }>;
  v2.set(0, { get x() { for (let i = 0; i < 32; i++) v2.push({ x: i }); return 77; } });
  expect(v2.get(0)).toEqual({ x: 77 });
  expect(v2.length).toBe(34);
  v2.dispose();

  const v3 = inst.makePtVec!(alloc) as Vec<{ readonly x: number }>;
  expectTrapCode(() => v3.fill({ get x() { v3.dispose(); return 5; } }), "T008");

  const v4 = inst.makePtVec!(alloc) as Vec<{ readonly x: number }>;
  expectTrapCode(() => v4.push({ get x() { v4.dispose(); return 5; } }), "T008");

  const vs1 = inst.makePtVec!(alloc) as Vec<{ readonly x: number }>;
  const sl1 = vs1.borrowSlice(0, 2);
  expectTrapCode(() => sl1.set(0, { get x() { vs1.dispose(); return 9; } }), "T008");

  const vs2 = inst.makePtVec!(alloc) as Vec<{ readonly x: number }>;
  const sl2 = vs2.borrowSlice(0, 2);
  expectTrapCode(
    () => sl2.set(0, { get x() { vs2.clear(); vs2.push({ x: 1 }); vs2.push({ x: 2 }); return 9; } }),
    "T008",
  );
  vs2.dispose();

  const vs3 = inst.makePtVec!(alloc) as Vec<{ readonly x: number }>;
  const sl3 = vs3.borrowSlice(0, 2);
  sl3.set(1, { get x() { for (let i = 0; i < 32; i++) vs3.push({ x: i }); return 88; } });
  expect(vs3.get(1)).toEqual({ x: 88 });
  expectTrapCode(() => sl3.fill({ get x() { vs3.dispose(); return 1; } }), "T008");

  const p1 = inst.makePtPool!(alloc) as Pool<{ readonly x: number }>;
  expectTrapCode(() => p1.insert({ get x() { p1.dispose(); return 1; } }), "T008");

  for (const op of ["get", "setH", "setV", "remove", "has"] as const) {
    const p = inst.makePtPool!(alloc) as Pool<{ readonly x: number }>;
    const h = p.insert({ x: 11 })! as unknown as { poolId: number; index: number; gen: number };
    const evilH = {
      poolId: h.poolId,
      index: h.index,
      get gen() { p.dispose(); return h.gen; },
    } as unknown as Parameters<typeof p.get>[0];
    if (op === "get") expectTrapCode(() => p.get(evilH), "T008");
    else if (op === "setH") expectTrapCode(() => p.set(evilH, { x: 22 }), "T008");
    else if (op === "setV") expectTrapCode(() => p.set(h as never, { get x() { p.dispose(); return 22; } }), "T008");
    else if (op === "remove") expectTrapCode(() => p.remove(evilH), "T008");
    else expectTrapCode(() => p.has(evilH), "T008");
  }

  const stR = inst.makePtBox!(alloc) as OwnedStruct<{ pt: { readonly x: number }; items: Vec<number>; other: Vec<number> }>;
  expectTrapCode(() => { stR.pt = { get x() { stR.dispose(); return 99; } }; }, "T008");

  // 2. 2-phase exported wrapper reentrancy
  const vm1 = inst.makeI32Vec!(alloc, 2) as Vec<number>;
  expectTrapCode(() => inst.takeVecAndPt!(vm1, { get x() { vm1.dispose(); return 1; } }), "T008");

  const vm2 = inst.makeI32Vec!(alloc, 2) as Vec<number>;
  expectTrapCode(() => inst.takeVecAndPt!(vm2, { get x() { inst.consumeVec!(vm2); return 1; } }), "T008");

  const vm3 = inst.makeI32Vec!(alloc, 2) as Vec<number>;
  expect(inst.takeVecAndPt!(vm3, { get x() { for (let i = 0; i < 32; i++) vm3.push(1); return 100; } })).toBe(146);
  expectTrapCode(() => vm3.length, "T008");

  const vsW = inst.makeI32Vec!(alloc, 2) as Vec<number>;
  const slW = vsW.borrowSlice(0, 2);
  expect(inst.takeSliceAndPt!(slW, { get x() { for (let i = 0; i < 32; i++) vsW.push(1); return 3; } })).toBe(10);
  expectTrapCode(() => inst.takeSliceAndPt!(slW, { get x() { vsW.dispose(); return 3; } }), "T008");

  const vrW = inst.makeI32Vec!(alloc, 2) as Vec<number>;
  expectTrapCode(() => inst.takeRefVecAndPt!(vrW, { get x() { vrW.dispose(); return 1; } }), "T008");

  const vnW = inst.makeI32Vec!(alloc, 2) as Vec<number>;
  expectTrapCode(() => inst.takeResultAndPt!({ kind: "ok", value: vnW }, { get x() { vnW.dispose(); return 1; } }), "T008");

  const vtW = inst.makeI32Vec!(alloc, 2) as Vec<number>;
  expect(() => inst.takeVecAndPt!(vtW, { get x(): number { throw new Error("getter-throw"); } })).toThrow("getter-throw");
  expect(vtW.length).toBe(2);
  vtW.dispose();

  // 3. Semantic handle compat + slice_epoch invalidation
  const vu = inst.makeU32Vec!(alloc) as Vec<number>;
  const vc = inst.makeColorVec!(alloc) as Vec<"red" | "green">;
  expect(inst.readColorSlice!(vc)).toBe("red");
  expectTrapCode(() => inst.readColorSlice!(vu), "T003");
  const su = vu.borrowSlice(0, 2);
  const sc = vc.borrowSlice(0, 2);
  expect(inst.readColorSlice!(sc)).toBe("red");
  expectTrapCode(() => inst.readColorSlice!(su), "T003");
  const colorSliceGet = Object.getPrototypeOf(sc).get as (i: number) => string;
  expect(() => colorSliceGet.call(su, 0)).toThrow(TypeError);
  vu.dispose();
  vc.dispose();

  const vn = inst.makeU32OptVec!(alloc) as Vec<number | undefined>;
  expectTrapCode(() => inst.readUndefOptVec!(vn), "T003");
  vn.dispose();

  const bu = inst.makeU32Box!() as OwnedStruct<{ x: number }>;
  expectTrapCode(() => inst.readRoColorBox!(bu), "T003");
  bu.dispose();

  const nested = inst.makeNestedMut!() as OwnedStruct<{ inner: OwnedStruct<{ x: number }> }>;
  expect(inst.readNestedRo!(nested)).toBe(42);
  expectTrapCode(() => inst.mutNestedRo!(nested), "T003");
  nested.dispose();

  const vClear = inst.makeI32Vec!(alloc, 2) as Vec<number>;
  const slClear = vClear.borrowSlice(0, 2);
  inst.clearMutVec!(vClear);
  vClear.push(10);
  vClear.push(20);
  expectTrapCode(() => slClear.get(0), "T008");
  vClear.dispose();

  const vPop = inst.makeI32Vec!(alloc, 2) as Vec<number>;
  const slPop = vPop.borrowSlice(0, 2);
  expect(inst.popMutVec!(vPop)).toBe(7);
  vPop.push(30);
  expectTrapCode(() => slPop.get(0), "T008");
  vPop.dispose();

  const stC = inst.makePtBox!(alloc) as OwnedStruct<{ pt: { readonly x: number }; items: Vec<number>; other: Vec<number> }>;
  const stCItemsView = stC.items;
  const stCSlice = stCItemsView.borrowSlice(0, 2);
  inst.replaceBoxItems!(alloc, stC);
  expectTrapCode(() => stCItemsView.get(0), "T008");
  expectTrapCode(() => stCSlice.get(0), "T008");
  expect(stC.items.get(0)).toBe(99);
  stC.dispose();

  const stOpt = inst.makePtBox!(alloc) as OwnedStruct<{ pt: { readonly x: number }; items: Vec<number>; other: Vec<number> }>;
  expectTrapCode(() => inst.takeOptBoxAndPt!(stOpt, { get x() { stOpt.dispose(); return 1; } }), "T008");
  expectTrapCode(() => inst.takeOptBoxAndPt!(null, { x: 1, y: 2 }), "T003");

  const stOv = inst.makePtBox!(alloc) as OwnedStruct<{ pt: { readonly x: number }; items: Vec<number>; other: Vec<number> }>;
  const stOvView = stOv.items;
  const freshV = inst.makeI32Vec!(alloc, 3) as Vec<number>;
  expectTrapCode(() => inst.takeRefVecAndPt!(stOvView, { get x() { stOv.items = freshV; return 1; } }), "T008");
  stOv.dispose();
}

/**
 * Shared cached builder contract across N-API (`native.ts`) and Wasm (`wasm.ts`):
 * - `0o700` dir creation, atomic build (`cached: false`), hit mtime touch (`cached: true`), zero `.tmp*`
 * - `pruneCacheDir` threshold + stale + `keepName` preservation
 * - `ensureDir` rejects `0o755`, `0o500` (mode check), regular file, symlink -> `toolchain` (exit 2)
 * - Direct `runAtomicCachedCompile` write-failure on `0o500` dir -> `toolchain` (exit 2) from `writeFileSync` with zero `.tmp*`
 * - Concurrent 6-Worker cold-cache builds -> single hash, zero `.tmp*`
 */
export async function assertCachedBuilderContract<E extends NativeBuildError>(opts: {
  readonly dir: string;
  readonly ext: ".node" | ".wasm";
  readonly ErrorCtor: new (kind: "toolchain" | "compile", msg: string) => E;
  readonly ensureDir: (dir: string) => string;
  readonly buildOnce: (cacheDir: string) => { readonly path: string; readonly hash: string; readonly cached: boolean };
  readonly buildAndVerifyHit: (cacheDir: string) => { readonly path: string; readonly hash: string; readonly cached: boolean };
  readonly workerCode: string;
  readonly workerData: (cacheDir: string) => Record<string, unknown>;
  readonly expectedWorkerVal: number;
}): Promise<{ readonly firstPath: string; readonly firstHash: string; readonly cacheDir: string }> {
  const { dir, ext, ErrorCtor, ensureDir, buildOnce, buildAndVerifyHit, workerCode, workerData, expectedWorkerVal } = opts;
  const cacheDir = join(dir, "cache", `triad${ext.slice(1)}`);

  const first = buildOnce(cacheDir);
  expect(first.cached).toBe(false);
  expect(existsSync(first.path)).toBe(true);
  if (process.platform !== "win32") {
    expect(statSync(cacheDir).mode & 0o777).toBe(0o700);
  }
  expect(readdirSync(cacheDir).filter((n) => n.includes(".tmp"))).toEqual([]);

  const oldTime = new Date(Date.now() - 60_000);
  utimesSync(first.path, oldTime, oldTime);
  const mtimeBefore = statSync(first.path).mtimeMs;

  const second = buildAndVerifyHit(cacheDir);
  expect(second.cached).toBe(true);
  expect(second.path).toBe(first.path);
  expect(second.hash).toBe(first.hash);
  expect(statSync(first.path).mtimeMs).toBeGreaterThan(mtimeBefore);

  // Pruning: below threshold untouched; above threshold deletes stale while preserving keepName + fresh
  const pruneDir = ensureDir(join(dir, "prune-cache"));
  const staleA = join(pruneDir, `stale-a${ext}`);
  const staleTmp = join(pruneDir, "orphan.123.tmp.c");
  const keepOld = join(pruneDir, `keep-old${ext}`);
  const fresh = join(pruneDir, `fresh${ext}`);
  for (const p of [staleA, staleTmp, keepOld, fresh]) writeFileSync(p, "x");
  const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
  utimesSync(staleA, tenDaysAgo, tenDaysAgo);
  utimesSync(staleTmp, tenDaysAgo, tenDaysAgo);
  utimesSync(keepOld, tenDaysAgo, tenDaysAgo);

  pruneCacheDir(pruneDir, `keep-old${ext}`, { maxEntries: 10, maxAgeMs: 7 * 864e5 });
  expect(existsSync(staleA)).toBe(true);
  pruneCacheDir(pruneDir, `keep-old${ext}`, { maxEntries: 2, maxAgeMs: 7 * 864e5 });
  expect(existsSync(staleA)).toBe(false);
  expect(existsSync(staleTmp)).toBe(false);
  expect(existsSync(keepOld)).toBe(true);
  expect(existsSync(fresh)).toBe(true);

  // ensureDir rejects 0o755, 0o500 (mode violation), regular file, symlink -> toolchain (exit 2)
  if (process.platform !== "win32") {
    const badPerm = join(dir, "bad-perm-cache");
    mkdirSync(badPerm, { mode: 0o755 });
    chmodSync(badPerm, 0o755);
    expectBuildError(() => ensureDir(badPerm), ErrorCtor, "toolchain");

    const roCache = join(dir, "ro-cache");
    mkdirSync(roCache, { mode: 0o700 });
    chmodSync(roCache, 0o500);
    try {
      const modeErr = expectBuildError(() => ensureDir(roCache), ErrorCtor, "toolchain");
      expect(modeErr.message).toContain("0700");

      // Distinct check: direct `runAtomicCachedCompile` writeFileSync failure on read-only (or missing if root) dir -> toolchain (exit 2), zero .tmp leftovers!
      const unwriteableOut =
        process.getuid?.() === 0 ? join(dir, "nonexistent-sub", `x${ext}`) : join(roCache, `x${ext}`);
      const writeErr = expectBuildError(
        () =>
          runAtomicCachedCompile({
            cSource: "int x;",
            outPath: unwriteableOut,
            outExt: ext,
            backendLabel: "triad test",
            artifactLabel: "artifact",
            makeError: (k, m) => new ErrorCtor(k, m),
            compile: () => {
              throw new Error("compile should not run after write failure");
            },
          }),
        ErrorCtor,
        "toolchain",
      );
      expect(writeErr.message).toContain("failed to write temporary C source");
      expect(readdirSync(roCache).filter((n) => n.includes(".tmp"))).toEqual([]);
    } finally {
      chmodSync(roCache, 0o700);
    }
  }

  const fileCache = join(dir, "file-cache");
  writeFileSync(fileCache, "not a dir");
  expectBuildError(() => ensureDir(fileCache), ErrorCtor, "toolchain");

  const symTarget = join(dir, "sym-target");
  mkdirSync(symTarget, { mode: 0o700 });
  const symCache = join(dir, "sym-cache");
  let symlinkCreated = false;
  try {
    symlinkSync(symTarget, symCache, process.platform === "win32" ? "junction" : undefined);
    symlinkCreated = true;
  } catch (e) {
    if (process.platform !== "win32" || (e as NodeJS.ErrnoException).code !== "EPERM") {
      throw e;
    }
  }
  if (symlinkCreated) {
    expectBuildError(() => ensureDir(symCache), ErrorCtor, "toolchain");
  }

  // Concurrent multi-Worker cold-cache builds succeed atomically with zero .tmp leftovers
  const coldCache = join(dir, "cold-concurrent-cache");
  const settled = await Promise.allSettled(
    Array.from({ length: 6 }, () =>
      new Promise<{ val: number; hash: string }>((resP, rejP) => {
        const w = new Worker(workerCode, { eval: true, workerData: workerData(coldCache) });
        let msg: { val: number; hash: string } | undefined;
        let workerErr: unknown;
        w.once("message", (v) => {
          msg = v as { val: number; hash: string };
        });
        w.once("error", (err) => {
          workerErr = err;
        });
        w.once("exit", (code) => {
          if (workerErr !== undefined) rejP(workerErr);
          else if (msg !== undefined) resP(msg);
          else rejP(new Error(`Worker exited with code ${code} without posting result`));
        });
      }),
    ),
  );
  const firstRej = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (firstRej) throw firstRej.reason;
  const workerResults = settled.map((r) => (r as PromiseFulfilledResult<{ val: number; hash: string }>).value);
  expect(new Set(workerResults.map((r) => r.hash)).size).toBe(1);
  expect(workerResults.every((r) => r.val === expectedWorkerVal)).toBe(true);
  expect(readdirSync(coldCache).filter((n) => n.includes(".tmp"))).toEqual([]);

  return { firstPath: first.path, firstHash: first.hash, cacheDir };
}
