import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { describe, expect, test } from "vitest";
import {
  NATIVE_HANDLE_SYMBOL,
  Test,
  TestFailure,
  Trap,
  createHostAlloc,
  deepEq,
  trap,
  type Arena,
  type Handle,
  type OwnedStruct,
  type Pool,
  type Slice,
  type Vec,
} from "@triad/core";
import {
  emitNodeAddonC,
  lowerFileToIr,
  type IrModule,
} from "../src/index.ts";
import { createTempDirFactory } from "./helpers.ts";

const makeTempDir = createTempDirFactory("triad-2b1-napi-");

const NAPI_CFLAGS = [
  "-std=gnu11",
  "-O2",
  "-ffp-contract=off",
  "-fno-fast-math",
  "-fexcess-precision=standard",
  "-shared",
  "-fPIC",
  "-Wall",
  "-Wextra",
  "-Werror",
];

interface NativeAddon {
  createInstance(opts?: { trap?: typeof trap }): Record<string, (...args: unknown[]) => unknown>;
}

function compileNodeAddonPath(dir: string, name: string, ir: IrModule, compiler = process.env.CC || "cc"): string {
  const inc = resolve(process.execPath, "../../include/node");
  if (!existsSync(join(inc, "node_api.h"))) {
    throw new Error(`Node-API headers not found at ${inc}`);
  }
  const cSrc = emitNodeAddonC(ir);
  const srcPath = join(dir, `${name}.c`);
  const outPath = join(dir, `${name}.node`);
  writeFileSync(srcPath, cSrc);
  try {
    execFileSync(compiler, [...NAPI_CFLAGS, `-I${inc}`, srcPath, "-o", outPath, "-lm"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e: unknown) {
    const err = e as { stderr?: Buffer; message?: string };
    throw new Error(
      `Node-API compile failed (${compiler}) for ${name}:\n${err.stderr?.toString() ?? err.message}\n--- source: ${srcPath} ---`,
    );
  }
  return outPath;
}

function compileAndLoadAddon(dir: string, name: string, ir: IrModule, compiler = process.env.CC || "cc"): {
  readonly path: string;
  readonly addon: NativeAddon;
} {
  const outPath = compileNodeAddonPath(dir, name, ir, compiler);
  const mod = { exports: {} as NativeAddon };
  process.dlopen(mod, outPath);
  return { path: outPath, addon: mod.exports };
}

function expectTrapCode(fn: () => unknown, code: string): Trap {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(Trap);
    expect((e as Trap).code).toBe(code);
    return e as Trap;
  }
  expect.unreachable(`expected Trap(${code}), but no trap was thrown`);
}

describe("Stage 2B-1: Thin Node-API wrapper (createInstance, handles, views, T003/T008/T013, Finalizer, instrumentation)", () => {
  test("boundary marshaling (all primitives, BigInt i64/u64, strLitUnion, Option null/undefined, Result, taggedUnion, record, Handle/ArenaBuf), T003 checks, and Trap pos", () => {
    const dir = makeTempDir("triad-napi-marshal-");
    const file = join(dir, "marshal.ts");
    writeFileSync(
      file,
      `
import {
  Result, divTrunc, f64, i32, requires,
  type f32, type i8, type i16, type i32 as I32, type i64, type u8, type u16, type u32, type u64, type usize,
} from "@triad/core";

type Mode = "fast" | "safe";
type Pt = { readonly x: I32; readonly y: f32 };
type Ev = { readonly kind: "a"; readonly v: I32 } | { readonly kind: "b"; readonly msg: Mode };

export function sumAllNums(
  a: i8, b: i16, c: I32, d: u8, e: u16, f: u32, g: usize, h: f32, j: f64,
): f64 {
  "use rt";
  return f64(a) + f64(b) + f64(c) + f64(d) + f64(e) + f64(f) + f64(g) + f64(h) + j;
}

export function bigAdd(a: i64, b: i64): i64 { "use rt"; return a + b; }
export function ubigAdd(a: u64, b: u64): u64 { "use rt"; return a + b; }
export function echoBool(b: boolean): boolean { "use rt"; return !b; }
export function echoMode(m: Mode): Mode { "use rt"; return m === "fast" ? "safe" : "fast"; }
export function optUndef(x: I32 | undefined): I32 | undefined { "use rt"; return x === undefined ? undefined : x + 1; }
export function optNull(x: I32 | null): I32 | null { "use rt"; return x === null ? null : x + 2; }
export function echoPt(p: Pt): Pt { "use rt"; return { x: p.x + 1, y: p.y + 0.5 }; }
export function echoEv(e: Ev): Ev {
  "use rt";
  if (e.kind === "a") return { kind: "a", v: e.v * 2 };
  return { kind: "b", msg: e.msg === "fast" ? "safe" : "fast" };
}
export function safeDiv(a: I32, b: I32): Result<I32, Mode> {
  "use rt";
  requires(a >= 0);
  if (b === 0) return Result.err<Mode>("safe");
  return Result.ok<I32>(divTrunc(a, b));
}
export function unwrapOrZero(r: Result<I32, Mode>): I32 {
  "use rt";
  return r.kind === "ok" ? r.value : -1;
}
`,
    );

    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    const { addon } = compileAndLoadAddon(dir, "marshal", ir!);
    const inst = addon.createInstance({ trap });

    // Valid marshaling round-trips
    expect(inst.sumAllNums!(-128, -32768, 100, 255, 65535, 1000, 50, 1.5, 0.25)).toBe(
      -128 - 32768 + 100 + 255 + 65535 + 1000 + 50 + 1.5 + 0.25,
    );
    expect(inst.bigAdd!(9000000000000000000n, 7n)).toBe(9000000000000000007n);
    expect(inst.ubigAdd!(18446744073709551610n, 5n)).toBe(18446744073709551615n);
    expect(inst.echoBool!(true)).toBe(false);
    expect(inst.echoMode!("fast")).toBe("safe");
    expect(inst.optUndef!(undefined)).toBeUndefined();
    expect(inst.optUndef!(10)).toBe(11);
    expect(inst.optNull!(null)).toBeNull();
    expect(inst.optNull!(10)).toBe(12);
    expect(inst.echoPt!({ x: 3, y: 1.5 })).toEqual({ x: 4, y: 2 });
    expect(inst.echoEv!({ kind: "a", v: 7 })).toEqual({ kind: "a", v: 14 });
    expect(inst.echoEv!({ kind: "b", msg: "fast" })).toEqual({ kind: "b", msg: "safe" });
    expect(inst.safeDiv!(10, 3)).toEqual({ kind: "ok", value: 3 });
    expect(inst.safeDiv!(10, 0)).toEqual({ kind: "err", error: "safe" });
    expect(inst.unwrapOrZero!({ kind: "ok", value: 42 })).toBe(42);
    expect(inst.unwrapOrZero!({ kind: "err", error: "fast" })).toBe(-1);

    // T004 trap with genuine Trap instance + exact pos!
    const t004 = expectTrapCode(() => inst.safeDiv!(-1, 2), "T004");
    expect(t004.pos?.file).toContain("marshal.ts");
    expect(t004.pos?.line).toBeGreaterThan(0);

    // T001 overflow on i64 BigInt
    expectTrapCode(() => inst.bigAdd!(9223372036854775807n, 1n), "T001");

    // T003 boundary marshaling checks!
    expectTrapCode(() => inst.sumAllNums!(128, 0, 0, 0, 0, 0, 0, 0, 0), "T003"); // i8 overflow
    expectTrapCode(() => inst.sumAllNums!(1.5, 0, 0, 0, 0, 0, 0, 0, 0), "T003"); // fractional int
    expectTrapCode(() => inst.sumAllNums!(Number.NaN, 0, 0, 0, 0, 0, 0, 0, 0), "T003");
    expectTrapCode(() => inst.sumAllNums!(0, 0, 0, -1, 0, 0, 0, 0, 0), "T003"); // negative u8
    expectTrapCode(() => inst.sumAllNums!(0, 0, 0, 0, 0, 0, 0, "bad", 0), "T003"); // wrong type for f32
    expectTrapCode(() => inst.bigAdd!(1, 2n), "T003"); // number where bigint i64 expected
    expectTrapCode(() => inst.bigAdd!(9223372036854775808n, 0n), "T003"); // out-of-range i64
    expectTrapCode(() => inst.ubigAdd!(-1n, 0n), "T003"); // negative u64
    expectTrapCode(() => inst.ubigAdd!(18446744073709551616n, 0n), "T003"); // out-of-range u64
    expectTrapCode(() => inst.echoBool!(1), "T003");
    expectTrapCode(() => inst.echoMode!("unknown"), "T003");
    expectTrapCode(() => inst.optUndef!(null), "T003"); // null != undefined
    expectTrapCode(() => inst.optNull!(undefined), "T003"); // undefined != null
    expectTrapCode(() => inst.echoEv!({ kind: "z", v: 1 }), "T003");
    expectTrapCode(() => inst.unwrapOrZero!({ kind: "bad" }), "T003");

    // Fallback createInstance() without { trap } still throws Error with .code
    const rawInst = addon.createInstance();
    try {
      rawInst.safeDiv!(-1, 2);
      expect.unreachable("expected error");
    } catch (e) {
      expect((e as { code?: string }).code).toBe("T004");
    }
    expect(inst.triad_live_allocs!()).toBe(0);
    expect(inst.triad_live_managed_handles!()).toBe(0);
  });

  test("managed handles (Vec/Slice/Pool/Arena/OwnedStruct), parent-bound views, idempotent dispose & using, T008, T013, NATIVE_HANDLE_SYMBOL, deepEq, t.eqSlice, and live_allocs === live_managed_handles", () => {
    const dir = makeTempDir("triad-napi-handles-");
    const file = join(dir, "handles.ts");
    writeFileSync(
      file,
      `
import {
  Arena, OwnedStruct, Pool, Result, Vec, i32,
  type Alloc, type Arena as ArenaT, type Mut, type Ref, type Slice, type f32, type usize,
} from "@triad/core";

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

export function consumeVec(v: Vec<f32>): usize {
  "use owned";
  return v.length;
}

export function takeVecAndI32(v: Vec<f32>, x: i32): i32 {
  "use owned";
  return i32(v.length) + x;
}

export function takeTwoVecs(a: Vec<f32>, b: Vec<f32>): usize {
  "use owned";
  return a.length + b.length;
}

export function takeMoveAndRef(a: Vec<f32>, b: Ref<Vec<f32>>): usize {
  "use owned";
  return a.length + b.length;
}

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
`,
    );

    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    // Compile with both cc and clang to verify zero warnings across compilers!
    compileNodeAddonPath(dir, "handles_clang", ir!, "clang");
    const { addon } = compileAndLoadAddon(dir, "handles", ir!);
    const inst = addon.createInstance({ trap });
    const inst2 = addon.createInstance({ trap });
    const alloc = createHostAlloc();

    // 1. Vec & Slice full method suite + NATIVE_HANDLE_SYMBOL + deepEq + Test.eqSlice
    const v1 = inst.makeVec!(alloc, 6, 1.5) as Vec<number>;
    const v2 = inst.makeVec!(alloc, 6, 1.5) as Vec<number>;
    expect(NATIVE_HANDLE_SYMBOL in v1).toBe(true);
    expect(deepEq(v1, v1)).toBe(true);
    expect(deepEq(v1, v2)).toBe(false); // same content, distinct opaque handles!
    expect(String(v1)).toBe("[TriadVec]");
    expect(inst.triad_live_allocs!()).toBe(2);
    expect(inst.triad_live_managed_handles!()).toBe(2);

    // Cannot construct handle class directly
    const vecCtor = Object.getPrototypeOf(v1).constructor as new () => unknown;
    expect(() => new vecCtor()).toThrow(TypeError);

    // Vec methods
    v1.set(0, 10);
    expect(v1.get(0)).toBe(10);
    expectTrapCode(() => v1.get(6), "T002");
    v1.push(20);
    expect(v1.length).toBe(7);
    expect(v1.pop()).toBe(20);
    expect(v1.length).toBe(6);

    // Slice methods + nested borrowSlice + realloc survival + Test.eqSlice + strict Ref/Mut<Slice>
    const slA = v1.borrowSlice(1, 4) as Slice<number>;
    const slB = v2.borrowSlice(0, 3) as Slice<number>;
    expect(NATIVE_HANDLE_SYMBOL in slA).toBe(true);
    expect(slA.length).toBe(3);
    const t = new Test();
    t.eqSlice(slA, slB); // both [1.5, 1.5, 1.5]
    // Trigger multiple reallocs on v1 while slA exists -> zero UAF!
    for (let i = 0; i < 32; i++) v1.push(i);
    expect(slA.get(0)).toBe(1.5);
    const subSl = slA.borrowSlice(1, 3);
    subSl.fill(3);
    expect(inst.sumSlice!(slA)).toBe(1.5 + 3 + 3);
    inst.scaleSlice!(subSl, 2);
    expect(v1.get(2)).toBe(6);
    expect(v1.get(3)).toBe(6);
    expect(() => t.eqSlice(slA, slB)).toThrow(TestFailure);

    // T013 slice overlap helper
    inst.triad_check_slice_overlap!(v1.borrowSlice(0, 3), v1.borrowSlice(3, 6));
    inst.triad_check_slice_overlap!(v1.borrowSlice(2, 2), v1.borrowSlice(0, 6));
    const t013 = expectTrapCode(
      () => inst.triad_check_slice_overlap!(v1.borrowSlice(0, 4), v1.borrowSlice(3, 6), "handles.ts", 12, 3),
      "T013",
    );
    expect(t013.pos).toEqual({ file: "handles.ts", line: 12, col: 3 });

    // Clearing v1 shrinks length below slA -> slA traps T008 cleanly (no OOB/UAF!)
    v1.clear();
    expect(v1.length).toBe(0);
    expect(v1.pop()).toBeUndefined();
    expectTrapCode(() => slA.get(0), "T008");

    // Type-tag & cross-instance safety
    const iv = inst.makeIntVec!(alloc, 2) as Vec<number>;
    expectTrapCode(() => inst.sumSlice!(iv), "T003"); // Vec<i32> != Slice<f32>
    expectTrapCode(() => inst.sumSlice!({ [NATIVE_HANDLE_SYMBOL]: true }), "T003");
    expectTrapCode(() => inst2.sumSlice!(v2), "T008"); // handle from inst1 passed to inst2!
    iv.dispose();

    // Atomic multi-arg validation: failed T003 / T008 MUST NOT consume v2!
    expectTrapCode(() => inst.takeVecAndI32!(v2, 1.5), "T003");
    expect(v2.length).toBe(6); // v2 STILL alive!
    expectTrapCode(() => inst.takeTwoVecs!(v2, v2), "T008");
    expect(v2.length).toBe(6); // v2 STILL alive!
    expectTrapCode(() => inst.takeMoveAndRef!(v2, v2), "T008");
    expect(v2.length).toBe(6); // v2 STILL alive!

    // Move v2 into strict -> v2 becomes dead (T008), idempotent dispose/Symbol.dispose is no-op!
    expect(inst.consumeVec!(v2)).toBe(6);
    expect(String(v2)).toBe("[TriadVec(disposed)]");
    expectTrapCode(() => v2.length, "T008");
    expectTrapCode(() => inst.consumeVec!(v2), "T008");
    v2.dispose(); // idempotent!
    v2[Symbol.dispose](); // idempotent!

    // Explicit dispose on v1 is idempotent
    v1.dispose();
    v1.dispose();
    expect(inst.triad_live_allocs!()).toBe(0);
    expect(inst.triad_live_managed_handles!()).toBe(0);

    // 2. Pool handle full methods + T011 + dispose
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

    // 3. Arena handle (remaining, reset, dispose ONLY — NO alloc/view exposed!)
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

    // 4. Nested OwnedStruct: Copy getters/setters, readonly getter-only, parent-bound views,
    //    view.dispose() -> T008, field overwrite -> drops old & invalidates old view, Mut borrow, move!
    const st = inst.makeOuter!(alloc) as OwnedStruct<{
      label: number;
      inner: OwnedStruct<{ count: number; readonly fixed: number; items: Vec<number> }>;
      extra: Vec<number>;
    }>;
    expect(NATIVE_HANDLE_SYMBOL in st).toBe(true);
    // 2 Vecs inside st -> live_allocs == 2, live_managed_handles == 2 -> diff == 0!
    expect(inst.triad_live_allocs!()).toBe(2);
    expect(inst.triad_live_managed_handles!()).toBe(2);

    const innerView = st.inner;
    const itemsView = innerView.items;
    expect(st.label).toBe(10);
    expect(innerView.count).toBe(1);
    expect(innerView.fixed).toBe(99);
    // Writing readonly field throws TypeError in strict mode
    expect(() => {
      (innerView as unknown as { fixed: number }).fixed = 123;
    }).toThrow(TypeError);
    // Calling dispose() on parent-bound views MUST trap T008!
    expectTrapCode(() => innerView.dispose(), "T008");
    expectTrapCode(() => itemsView.dispose(), "T008");
    expectTrapCode(() => itemsView[Symbol.dispose](), "T008");

    // Mutate through view & through Mut<OwnedStruct> strict fn
    innerView.count = 5;
    itemsView.push(77);
    expect(st.inner.count).toBe(5);
    expect(st.inner.items.length).toBe(5);
    inst.bumpOuter!(st);
    expect(st.label).toBe(11);
    expect(st.inner.count).toBe(15);
    expect(st.inner.items.length).toBe(6);

    // Overwrite owned field st.inner.items = freshVec -> drops old, moves freshVec, invalidates itemsView!
    const freshVec = inst.makeVec!(alloc, 10, 3) as Vec<number>;
    expect(inst.triad_live_allocs!()).toBe(3);
    expect(inst.triad_live_managed_handles!()).toBe(3);
    // Cannot move a view into a field (T008)
    expectTrapCode(() => {
      st.inner.items = st.extra;
    }, "T008");
    st.inner.items = freshVec;
    expect(inst.triad_live_allocs!()).toBe(2);
    expect(inst.triad_live_managed_handles!()).toBe(2);
    expectTrapCode(() => freshVec.length, "T008"); // freshVec was moved!
    expectTrapCode(() => itemsView.length, "T008"); // old view invalidated by epoch bump!
    expectTrapCode(() => innerView.count, "T008"); // old innerView also invalidated!
    expect(st.inner.items.length).toBe(10);

    // Move st into strict -> st AND newly obtained child view trap T008!
    const freshView = st.inner.items;
    expect(inst.consumeOuter!(st)).toBe(11 + 15 + 10 + 2);
    expectTrapCode(() => st.label, "T008");
    expectTrapCode(() => freshView.length, "T008");
    st.dispose(); // idempotent after move!
    expect(inst.triad_live_allocs!()).toBe(0);
    expect(inst.triad_live_managed_handles!()).toBe(0);

    // 5. Copy-only OwnedStruct (0 inner allocs -> live_allocs == 0, live_managed_handles == 0, still T008 after dispose!)
    const cs = inst.makeCopyStruct!() as OwnedStruct<{ count: number; readonly id: number }>;
    expect(cs.count).toBe(3);
    expect(cs.id).toBe(7);
    cs.count = 42;
    expect(cs.count).toBe(42);
    expect(inst.triad_live_allocs!()).toBe(0);
    expect(inst.triad_live_managed_handles!()).toBe(0);
    cs.dispose();
    expectTrapCode(() => cs.count, "T008");
    cs.dispose(); // idempotent

    // 6. Result<Vec<f32>, i32> marshaling
    const rOk = inst.makeResultVec!(alloc, true) as { kind: "ok"; value: Vec<number> };
    expect(rOk.kind).toBe("ok");
    expect(rOk.value.length).toBe(3);
    expect(inst.triad_live_allocs!()).toBe(1);
    expect(inst.triad_live_managed_handles!()).toBe(1);
    rOk.value.dispose();
    expect(inst.triad_live_allocs!()).toBe(0);
    expect(inst.triad_live_managed_handles!()).toBe(0);
    expect(inst.makeResultVec!(alloc, false)).toEqual({ kind: "err", error: 404 });
  });

  test("GC Finalizer reclaims undisposed handles and refcounted TriadCtx survives after instance is GC'd", () => {
    const dir = makeTempDir("triad-napi-gc-");
    const file = join(dir, "gc.ts");
    writeFileSync(
      file,
      `
import { OwnedStruct, Vec, type Alloc, type f32, type i32, type usize } from "@triad/core";

export function makeBox(alloc: Alloc, n: usize): OwnedStruct<{ tag: i32; items: Vec<f32> }> {
  "use owned";
  return OwnedStruct.create({ tag: 7, items: Vec.filled<f32>(alloc, n, 1) });
}
`,
    );

    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    const addonPath = compileNodeAddonPath(dir, "gc_addon", ir!);

    // Run in a Node subprocess with --expose-gc to verify real V8 Finalizer & refcount survival!
    const script = `
      const mod = { exports: {} };
      process.dlopen(mod, ${JSON.stringify(addonPath)});
      const addon = mod.exports;

      // Case A: instance stays alive, undisposed handles are GC'd -> live_allocs & live_managed_handles drop to 0!
      const inst = addon.createInstance();
      (() => {
        for (let i = 0; i < 20; i++) {
          const b = inst.makeBox(null, 8);
          if (b.tag !== 7 || b.items.length !== 8) throw new Error("bad box");
        }
      })();
      if (inst.triad_live_allocs() !== 20 || inst.triad_live_managed_handles() !== 20) {
        throw new Error("expected 20 live before gc, got " + inst.triad_live_allocs());
      }
      for (let k = 0; k < 5; k++) globalThis.gc();
      setTimeout(() => {
        for (let k = 0; k < 5; k++) globalThis.gc();
        if (inst.triad_live_allocs() !== 0 || inst.triad_live_managed_handles() !== 0) {
          throw new Error("expected 0 after gc, got allocs=" + inst.triad_live_allocs() + " handles=" + inst.triad_live_managed_handles());
        }

        // Case B: drop instance object BEFORE handle & detached function -> refcounted TriadCtx stays valid!
        let survivingBox;
        let detachedLive;
        (() => {
          const inst2 = addon.createInstance();
          survivingBox = inst2.makeBox(null, 4);
          detachedLive = inst2.triad_live_allocs;
        })();
        for (let k = 0; k < 5; k++) globalThis.gc();
        if (survivingBox.tag !== 7 || survivingBox.items.length !== 4 || detachedLive() !== 1) {
          throw new Error("surviving handle failed after instance GC");
        }
        survivingBox.dispose();
        if (detachedLive() !== 0) {
          throw new Error("expected 0 after dispose on surviving handle");
        }
        console.log("GC_FINALIZER_OK");
      }, 20);
    `;

    const out = execFileSync(process.execPath, ["--expose-gc", "-e", script], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(out.trim()).toBe("GC_FINALIZER_OK");
  });

  test("edge cases: Option<Owned>/Result<Owned> params & returns, Vec<Record>, Pool<TaggedUnion>, Handle/ArenaBuf boundary & deepEq, Pool/Arena views inside OwnedStruct, readonly pass-through, null/throwing-getter safety, Slice-only module, and empty IrModule", () => {
    const dir = makeTempDir("triad-napi-edges-");
    const file = join(dir, "edges.ts");
    writeFileSync(
      file,
      `
import {
  Arena, OwnedStruct, Pool, Vec, i32,
  type Alloc, type Arena as ArenaT, type ArenaBuf, type Handle, type Mut, type Ref, type Result,
  type f32, type usize,
} from "@triad/core";

type Pt = { readonly x: i32; readonly y: f32 };
type Ev = { readonly kind: "a"; readonly n: i32 } | { readonly kind: "b"; readonly flag: boolean };

export function makePtVec(alloc: Alloc): Vec<Pt> {
  "use owned";
  const v = Vec.create<Pt>(alloc, 2);
  v.push({ x: 1, y: 2.5 });
  return v;
}

export function makeEvPool(alloc: Alloc): Pool<Ev> {
  "use owned";
  return Pool.create<Ev>(alloc, 2);
}

export function allocArenaBuf(a: Mut<ArenaT>, n: usize): ArenaBuf<f32> | undefined {
  "use owned";
  return a.alloc<f32>(n, 3.5);
}

export function readArenaBuf(a: Ref<ArenaT>, b: ArenaBuf<f32>): f32 {
  "use rt";
  return a.view(b).get(0);
}

export function makeArena(alloc: Alloc, bytes: usize): ArenaT {
  "use owned";
  return Arena.create(alloc, bytes);
}

export function makeResBox(alloc: Alloc): OwnedStruct<{ p: Pool<i32>; a: ArenaT }> {
  "use owned";
  return OwnedStruct.create({ p: Pool.create<i32>(alloc, 2), a: Arena.create(alloc, 64) });
}

export function makeI32Pool(alloc: Alloc): Pool<i32> {
  "use owned";
  return Pool.create<i32>(alloc, 4);
}

export function makeMutBox(): OwnedStruct<{ x: i32 }> {
  "use owned";
  return OwnedStruct.create({ x: 55 });
}

export function readRoBox(b: Ref<OwnedStruct<{ readonly x: i32 }>>): i32 {
  "use rt";
  return b.x;
}

export function consumeOptVec(v: Vec<Pt> | undefined): usize {
  "use owned";
  return v !== undefined ? v.length : 0;
}

export function consumeNullVec(v: Vec<Pt> | null): usize {
  "use owned";
  return v !== null ? v.length : 0;
}

export function consumeResVec(r: Result<Vec<Pt>, i32>): i32 {
  "use owned";
  return r.kind === "ok" ? i32(r.value.length) : r.error;
}

export function takeVecAndPt(v: Vec<Pt>, p: Pt): i32 {
  "use owned";
  return i32(v.length) + p.x;
}

export function echoHandle(h: Handle<Ev>): Handle<Ev> {
  "use rt";
  return h;
}
`,
    );

    const { diagnostics, ir } = lowerFileToIr(file);
    // Note: i32 used as value in consumeResVec/takeVecAndPt; let's check diagnostics cleanly!
    expect(diagnostics.filter((d) => !d.code.startsWith("TS"))).toEqual([]);
    if (diagnostics.length > 0) throw new Error(JSON.stringify(diagnostics));

    const { addon } = compileAndLoadAddon(dir, "edges", ir!);
    compileNodeAddonPath(dir, "edges_clang", ir!, "clang");
    const inst = addon.createInstance({ trap });
    const alloc = createHostAlloc();

    // 1. Vec<Record> & Slice<Record>
    {
      using pv = inst.makePtVec!(alloc) as Vec<{ readonly x: number; readonly y: number }>;
      pv.push({ x: 9, y: -1.5 });
      expect(pv.get(0)).toEqual({ x: 1, y: 2.5 });
      expect(pv.get(1)).toEqual({ x: 9, y: -1.5 });
      const sl = pv.borrowSlice(0, 2);
      expect(sl.get(1)).toEqual({ x: 9, y: -1.5 });
      expect(pv.pop()).toEqual({ x: 9, y: -1.5 });
      expectTrapCode(() => pv.push(null as unknown as { x: number; y: number }), "T003");
    }

    // 2. Pool<TaggedUnion> & Handle<Ev> structural deepEq + round-trip
    {
      using ep = inst.makeEvPool!(alloc) as Pool<{ kind: "a"; n: number } | { kind: "b"; flag: boolean }>;
      const h1 = ep.insert({ kind: "a", n: 42 })!;
      const h2 = ep.insert({ kind: "b", flag: true })!;
      expect(ep.get(h1)).toEqual({ kind: "a", n: 42 });
      expect(ep.get(h2)).toEqual({ kind: "b", flag: true });
      const echoed = inst.echoHandle!(h1);
      expect(deepEq(h1, echoed)).toBe(true);
      expect(deepEq(h1, h2)).toBe(false);
      expectTrapCode(() => ep.get(null as unknown as Handle<never>), "T003");
    }

    // 3. ArenaBuf<f32> across JS <-> C boundary & T012 after reset
    {
      using ar = inst.makeArena!(alloc, 64) as Arena;
      const buf = inst.allocArenaBuf!(ar, 4) as { length: number };
      expect(buf.length).toBe(4);
      expect(inst.readArenaBuf!(ar, buf)).toBe(3.5);
      ar.reset();
      expectTrapCode(() => inst.readArenaBuf!(ar, buf), "T012");
      expectTrapCode(() => inst.readArenaBuf!(ar, null), "T003");
    }

    // 4. OwnedStruct with Pool & Arena fields -> parent-bound views, overwrite, dispose -> T008
    {
      using box = inst.makeResBox!(alloc) as OwnedStruct<{ p: Pool<number>; a: Arena }>;
      expect(inst.triad_live_allocs!()).toBe(2);
      expect(inst.triad_live_managed_handles!()).toBe(2);
      const pv = box.p;
      const av = box.a;
      const h = pv.insert(123)!;
      expect(box.p.get(h)).toBe(123);
      expect(av.remaining).toBe(64);
      expectTrapCode(() => pv.dispose(), "T008");
      expectTrapCode(() => av.dispose(), "T008");
      // Wrong-type assignment traps T003 without touching box or leaking otherBox!
      {
        using wrongPool = inst.makeEvPool!(alloc) as Pool<unknown>;
        expectTrapCode(() => {
          (box as unknown as { p: unknown }).p = wrongPool;
        }, "T003");
        expect(wrongPool.capacity).toBe(2); // still alive!
      }
      // Valid Pool overwrite drops old pool, moves newPool in, invalidates pv!
      const newP = inst.makeI32Pool!(alloc) as Pool<number>;
      box.p = newP;
      expect(inst.triad_live_allocs!()).toBe(2);
      expect(inst.triad_live_managed_handles!()).toBe(2);
      expectTrapCode(() => newP.capacity, "T008");
      expectTrapCode(() => pv.capacity, "T008");
      expect(box.p.capacity).toBe(4);
    }
    expect(inst.triad_live_allocs!()).toBe(0);
    expect(inst.triad_live_managed_handles!()).toBe(0);

    // 5. OwnedStruct<{ x: i32 }> passed to Ref<OwnedStruct<{ readonly x: i32 }>> (readonly layout match!)
    {
      using mb = inst.makeMutBox!() as OwnedStruct<{ x: number }>;
      expect(inst.readRoBox!(mb)).toBe(55);
    }

    // 6. Option<Vec> (undefined & null) and Result<Vec, i32> as params + throwing JS getter safety
    expect(inst.consumeOptVec!(undefined)).toBe(0);
    expect(inst.consumeNullVec!(null)).toBe(0);
    const ov1 = inst.makePtVec!(alloc) as Vec<{ readonly x: number; readonly y: number }>;
    expect(inst.consumeOptVec!(ov1)).toBe(1);
    expectTrapCode(() => ov1.length, "T008");
    const ov2 = inst.makePtVec!(alloc) as Vec<{ readonly x: number; readonly y: number }>;
    expect(inst.consumeNullVec!(ov2)).toBe(1);
    expectTrapCode(() => ov2.length, "T008");
    const rv = inst.makePtVec!(alloc) as Vec<{ readonly x: number; readonly y: number }>;
    expect(inst.consumeResVec!({ kind: "ok", value: rv })).toBe(1);
    expectTrapCode(() => rv.length, "T008");
    expect(inst.consumeResVec!({ kind: "err", error: -7 })).toBe(-7);

    // Throwing JS getter during unmarshal propagates original JS Error WITHOUT consuming earlier owned arg!
    const guarded = inst.makePtVec!(alloc) as Vec<{ readonly x: number; readonly y: number }>;
    const badPt = {
      get x(): number {
        throw new Error("getter-boom");
      },
      y: 0,
    };
    expect(() => inst.takeVecAndPt!(guarded, badPt)).toThrow("getter-boom");
    expect(guarded.length).toBe(1); // STILL ALIVE!
    guarded.dispose();
    expect(inst.triad_live_allocs!()).toBe(0);
    expect(inst.triad_live_managed_handles!()).toBe(0);

    // 7. Slice-only IrModule (no Vec in IR!) and empty IrModule both compile cleanly on GCC & Clang!
    const sliceOnlyFile = join(dir, "slice_only.ts");
    writeFileSync(
      sliceOnlyFile,
      `
import type { Ref, Slice, f32, usize } from "@triad/core";
export function sliceLen(s: Ref<Slice<f32>>): usize { "use rt"; return s.length; }
`,
    );
    const sliceIr = lowerFileToIr(sliceOnlyFile).ir!;
    compileNodeAddonPath(dir, "slice_only_gcc", sliceIr, process.env.CC || "cc");
    compileNodeAddonPath(dir, "slice_only_clang", sliceIr, "clang");

    const emptyIr: IrModule = { fns: [], fileExports: new Map(), irNameByKey: new Map() };
    const { addon: emptyAddon } = compileAndLoadAddon(dir, "empty_gcc", emptyIr);
    compileNodeAddonPath(dir, "empty_clang", emptyIr, "clang");
    const emptyInst = emptyAddon.createInstance({ trap });
    expect(emptyInst.triad_live_allocs!()).toBe(0);
    expect(emptyInst.triad_live_managed_handles!()).toBe(0);
  });

  test("security & lifetime hardening: Mut+Slice alias/T013 protection, readonly OwnedStruct enforcement, forged ArenaBuf T012, cross-addon tag rejection, nested OwnedStruct view overwrite, Result<T,never>, UTF-8/NUL/trigraph strings, Vec<Option>.pop T003, Symbol.for resilience, and Worker teardown", async () => {
    const dir = makeTempDir("triad-napi-hardening-");
    const fileA = join(dir, "addon_a.ts");
    const fileB = join(dir, "addon_b.ts");

    writeFileSync(
      fileA,
      `
import {
  Arena, OwnedStruct, Result, Vec,
  type Alloc, type Arena as ArenaT, type ArenaBuf, type Mut, type Ref, type Slice, type f32, type i32, type usize,
} from "@triad/core";

interface Leaf { a: Vec<f32>; b: Vec<f32>; }
interface Mid { leaf: OwnedStruct<Leaf>; }
interface Top { mid: OwnedStruct<Mid>; }

export function makeRoBox(alloc: Alloc): OwnedStruct<{ readonly x: i32; readonly items: Vec<f32> }> {
  "use owned";
  return OwnedStruct.create({ x: 10, items: Vec.filled<f32>(alloc, 2, 1) });
}
export function makeMutBox(alloc: Alloc): OwnedStruct<{ x: i32; items: Vec<f32> }> {
  "use owned";
  return OwnedStruct.create({ x: 20, items: Vec.filled<f32>(alloc, 2, 1) });
}
export function readRoBox(b: Ref<OwnedStruct<{ readonly x: i32; readonly items: Vec<f32> }>>): i32 {
  "use rt";
  return b.x;
}
export function mutateBox(b: Mut<OwnedStruct<{ x: i32; items: Vec<f32> }>>): void {
  "use owned";
  b.x = 99;
}
export function makeTop(alloc: Alloc): OwnedStruct<Top> {
  "use owned";
  return OwnedStruct.create<Top>({
    mid: OwnedStruct.create<Mid>({
      leaf: OwnedStruct.create<Leaf>({ a: Vec.filled<f32>(alloc, 2, 1), b: Vec.filled<f32>(alloc, 3, 2) }),
    }),
  });
}
export function makeLeaf(alloc: Alloc): OwnedStruct<Leaf> {
  "use owned";
  return OwnedStruct.create<Leaf>({ a: Vec.filled<f32>(alloc, 5, 9), b: Vec.filled<f32>(alloc, 6, 8) });
}
export function pushTwo(a: Mut<Vec<f32>>, b: Mut<Vec<f32>>): void {
  "use owned";
  a.push(10);
  b.push(20);
}
export function makeVec(alloc: Alloc, n: usize): Vec<f32> {
  "use owned";
  return Vec.filled<f32>(alloc, n, 1);
}
export function dangerPushAndRead(v: Mut<Vec<f32>>, s: Ref<Slice<f32>>): f32 {
  "use owned";
  for (let i: usize = 0; i < 64; i += 1) v.push(2);
  return s.get(0);
}
export function copySlices(dst: Mut<Slice<f32>>, src: Ref<Slice<f32>>): f32 {
  "use rt";
  dst.set(0, src.get(0) + 1);
  return dst.get(0);
}
export function makeArena(alloc: Alloc, bytes: usize): ArenaT {
  "use owned";
  return Arena.create(alloc, bytes);
}
export function allocArena(a: Mut<ArenaT>, n: usize): ArenaBuf<i32> | undefined {
  "use owned";
  return a.alloc<i32>(n, 7);
}
export function readArena(a: Ref<ArenaT>, b: ArenaBuf<i32>): i32 {
  "use rt";
  return a.view(b).get(0);
}
export function viewArenaLen(a: Ref<ArenaT>, b: ArenaBuf<i32>): usize {
  "use rt";
  return a.view(b).length;
}
export function okOnly(x: i32): Result<i32, never> { "use rt"; return Result.ok<i32>(x); }
export function errOnly(x: i32): Result<never, i32> { "use rt"; return Result.err<i32>(x); }
export function echoStr(s: "日本語" | "a\\0b" | "x??=y"): "日本語" | "a\\0b" | "x??=y" { "use rt"; return s; }
export function makeOptVec(alloc: Alloc): Vec<i32 | undefined> {
  "use owned";
  const v = Vec.create<i32 | undefined>(alloc, 4);
  v.push(1);
  v.push(undefined);
  return v;
}
`,
    );

    writeFileSync(
      fileB,
      `
import { Vec, type Alloc, type Ref, type f32, type usize } from "@triad/core";
export function makeVecB(alloc: Alloc): Vec<f32> { "use owned"; return Vec.filled<f32>(alloc, 4, 2); }
export function readVecB(v: Ref<Vec<f32>>): usize { "use rt"; return v.length + 100; }
`,
    );

    const irA = lowerFileToIr(fileA).ir!;
    const irB = lowerFileToIr(fileB).ir!;
    compileNodeAddonPath(dir, "addon_a_clang", irA, "clang");
    const { path: pathA, addon: addonA } = compileAndLoadAddon(dir, "addon_a", irA);
    const { addon: addonB } = compileAndLoadAddon(dir, "addon_b", irB);
    const instA = addonA.createInstance({ trap });
    const instB = addonB.createInstance({ trap });
    const alloc = createHostAlloc();

    // 1. Readonly OwnedStruct enforcement (mutable -> Ref<readonly> allowed; readonly -> Mut / stolen setter rejected!)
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

    // 2. Exclusive Mut aliasing protection (prevents UAF on Vec realloc!) + direct T013 slice overlap + disjoint fields allowed
    const v = instA.makeVec!(alloc, 4) as Vec<number>;
    const sl = v.borrowSlice(0, 4);
    expectTrapCode(() => instA.dangerPushAndRead!(v, sl), "T008");
    expectTrapCode(() => instA.copySlices!(v.borrowSlice(0, 3), v.borrowSlice(2, 4)), "T013");
    expect(instA.copySlices!(v.borrowSlice(0, 2), v.borrowSlice(2, 4))).toBe(2);
    // Cross-addon 128-bit type tag rejection + prototype method .call(wrongHandleType/null)
    expectTrapCode(() => instB.readVecB!(v), "T003");
    const vb = instB.makeVecB!(alloc) as Vec<number>;
    const pushA = Object.getPrototypeOf(v).push as (x: number) => void;
    expect(() => pushA.call(vb, 1)).toThrow(TypeError);
    expect(() => pushA.call(null, 1)).toThrow(TypeError);
    v.dispose();
    expectTrapCode(() => pushA.call(v, 1), "T008");
    vb.dispose();

    // 3. Nested OwnedStruct overwrite via view (`top.mid.leaf = newLeaf`) + disjoint field Mut borrow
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

    // 4. Forged ArenaBuf past a->offset traps T012 + Arena.create(0) + Arena.alloc(0)
    const ar = instA.makeArena!(alloc, 64) as Arena;
    const b0 = instA.allocArena!(ar, 1) as { arenaId: number; offset: number; length: number; gen: number };
    expect(instA.readArena!(ar, b0)).toBe(7);
    expectTrapCode(
      () => instA.readArena!(ar, { __triadArenaBuf: true, arenaId: b0.arenaId, offset: 32, length: 4, gen: b0.gen }),
      "T012",
    );
    ar.dispose();

    const ar0 = instA.makeArena!(alloc, 0) as Arena;
    const zeroBuf = instA.allocArena!(ar0, 0) as { length: number };
    expect(zeroBuf.length).toBe(0);
    expect(instA.allocArena!(ar0, 1)).toBeUndefined();
    expect(instA.viewArenaLen!(ar0, zeroBuf)).toBe(0);
    ar0.dispose();

    // 5. Result<T, never> / Result<never, E>, UTF-8 / embedded NUL / trigraph strings, Vec<Option>.pop() T003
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

    // 6. Resilient to JS mutating Symbol.for (uses N-API v9 node_api_symbol_for) & throwing opts.trap getter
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

    // 7. Worker thread teardown with live undisposed handles & child views exits cleanly (code 0, no crash/UAF)
    const workerExit = await new Promise<number>((res, rej) => {
      const w = new Worker(
        `
        import { workerData } from "node:worker_threads";
        const mod = { exports: {} };
        process.dlopen(mod, workerData.path);
        const inst = mod.exports.createInstance();
        const top = inst.makeTop(null);
        const aView = top.mid.leaf.a;
        const sl = aView.borrowSlice(0, 2);
        if (sl.length !== 2) throw new Error("bad slice");
      `,
        { eval: true, workerData: { path: pathA } },
      );
      w.on("exit", res);
      w.on("error", rej);
    });
    expect(workerExit).toBe(0);

    expect(instA.triad_live_allocs!()).toBe(0);
    expect(instA.triad_live_managed_handles!()).toBe(0);
    expect(instB.triad_live_allocs!()).toBe(0);
    expect(instB.triad_live_managed_handles!()).toBe(0);
  });

  test("regressions: JS getter reentrancy (handle methods + 2-phase wrappers), semantic handleKey/Slice/OwnedStruct compat, and Vec clear/pop slice_epoch invalidation", () => {
    const dir = makeTempDir("triad-napi-boost-reg-");
    const file = join(dir, "boost_reg.ts");
    writeFileSync(
      file,
      `
import {
  OwnedStruct, Pool, Vec, i32,
  type Alloc, type Handle, type Mut, type Pool as PoolT, type Ref, type Result, type Slice, type i32 as I32, type u32, type usize,
} from "@triad/core";

interface Pt { readonly x: I32; }
type Color = "red" | "green";

export function makePtVec(alloc: Alloc): Vec<Pt> {
  "use owned";
  const v = Vec.create<Pt>(alloc, 2);
  v.push({ x: 1 });
  v.push({ x: 2 });
  return v;
}
export function makeI32Vec(alloc: Alloc, n: usize): Vec<I32> {
  "use owned";
  return Vec.filled<I32>(alloc, n, 7);
}
export function makePtPool(alloc: Alloc): PoolT<Pt> {
  "use owned";
  return Pool.create<Pt>(alloc, 4);
}
export function makePtBox(alloc: Alloc): OwnedStruct<{ pt: Pt; items: Vec<I32>; other: Vec<I32> }> {
  "use owned";
  return OwnedStruct.create({
    pt: { x: 10 },
    items: Vec.filled<I32>(alloc, 3, 5),
    other: Vec.filled<I32>(alloc, 2, 9),
  });
}
export function consumeVec(v: Vec<I32>): usize {
  "use owned";
  return v.length;
}
export function takeVecAndPt(v: Vec<I32>, p: Pt): I32 {
  "use owned";
  let sum: I32 = p.x;
  for (let i: usize = 0; i < v.length; i += 1) sum += v.get(i);
  return sum;
}
export function takeSliceAndPt(s: Ref<Slice<I32>>, p: Pt): I32 {
  "use rt";
  return (s.length > 0 ? s.get(0) : 0) + p.x;
}
export function takeRefVecAndPt(v: Ref<Vec<I32>>, p: Pt): I32 {
  "use rt";
  return i32(v.length) + p.x;
}
export function takeResultAndPt(r: Result<Vec<I32>, I32>, p: Pt): I32 {
  "use owned";
  if (r.kind === "ok") return i32(r.value.length) + p.x;
  return r.error + p.x;
}

// Critical-2: identical C layouts with distinct semantic types
export function makeU32Vec(alloc: Alloc): Vec<u32> {
  "use owned";
  return Vec.filled<u32>(alloc, 3, 1);
}
export function makeColorVec(alloc: Alloc): Vec<Color> {
  "use owned";
  return Vec.filled<Color>(alloc, 3, "red");
}
export function readColorSlice(s: Ref<Slice<Color>>): Color {
  "use rt";
  return s.get(0);
}
export function makeNullOptVec(alloc: Alloc): Vec<I32 | null> {
  "use owned";
  const v = Vec.create<I32 | null>(alloc, 2);
  v.push(null);
  return v;
}
export function readUndefOptVec(v: Ref<Vec<I32 | undefined>>): usize {
  "use rt";
  return v.length;
}
export function makeU32Box(): OwnedStruct<{ x: u32 }> {
  "use owned";
  return OwnedStruct.create<{ x: u32 }>({ x: 1 });
}
export function readRoColorBox(b: Ref<OwnedStruct<{ readonly x: Color }>>): Color {
  "use rt";
  return b.x;
}
export function makeNullBox(): OwnedStruct<{ x: I32 | null }> {
  "use owned";
  return OwnedStruct.create<{ x: I32 | null }>({ x: null });
}
export function readRoUndefBox(b: Ref<OwnedStruct<{ readonly x: I32 | undefined }>>): boolean {
  "use rt";
  return b.x === undefined;
}
export function makeNestedMut(): OwnedStruct<{ inner: OwnedStruct<{ x: I32 }> }> {
  "use owned";
  return OwnedStruct.create({ inner: OwnedStruct.create<{ x: I32 }>({ x: 42 }) });
}
export function readNestedRo(b: Ref<OwnedStruct<{ readonly inner: OwnedStruct<{ readonly x: I32 }> }>>): I32 {
  "use rt";
  return b.inner.x;
}
export function mutNestedRo(b: Mut<OwnedStruct<{ inner: OwnedStruct<{ readonly x: I32 }> }>>): I32 {
  "use rt";
  return b.inner.x;
}
export function poolTouch(p: Ref<PoolT<Pt>>, h: Handle<Pt>): I32 {
  "use rt";
  return p.has(h) ? p.get(h).x : -1;
}
export function clearMutVec(v: Mut<Vec<I32>>): void {
  "use rt";
  v.clear();
}
export function popMutVec(v: Mut<Vec<I32>>): I32 {
  "use rt";
  return v.pop() ?? -1;
}
export function replaceBoxItems(
  alloc: Alloc,
  b: Mut<OwnedStruct<{ pt: Pt; items: Vec<I32>; other: Vec<I32> }>>,
): void {
  "use owned";
  b.items = Vec.filled<I32>(alloc, 2, 99);
}
export function takeOptBoxAndPt(
  b: OwnedStruct<{ pt: Pt; items: Vec<I32>; other: Vec<I32> }> | undefined,
  p: Pt,
): I32 {
  "use owned";
  return (b !== undefined ? i32(b.items.length) : 0) + p.x;
}
export function makeNestedRoInner(): OwnedStruct<{ inner: OwnedStruct<{ readonly x: I32 }> }> {
  "use owned";
  return OwnedStruct.create({ inner: OwnedStruct.create<{ readonly x: I32 }>({ x: 2 }) });
}
export function makeRoInner(): OwnedStruct<{ readonly x: I32 }> {
  "use owned";
  return OwnedStruct.create<{ readonly x: I32 }>({ x: 42 });
}
export function makeDeepMut(): OwnedStruct<{ readonly a: OwnedStruct<{ inner: OwnedStruct<{ x: I32 }> }> }> {
  "use owned";
  return OwnedStruct.create({ a: OwnedStruct.create({ inner: OwnedStruct.create<{ x: I32 }>({ x: 10 }) }) });
}
export function makeDeepRo(): OwnedStruct<{ readonly a: OwnedStruct<{ inner: OwnedStruct<{ readonly x: I32 }> }> }> {
  "use owned";
  return OwnedStruct.create({ a: OwnedStruct.create({ inner: OwnedStruct.create<{ readonly x: I32 }>({ x: 20 }) }) });
}
`,
    );

    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();

    // Must compile cleanly with -Wall -Wextra -Werror on BOTH GCC and Clang (no duplicate switch case!)
    compileNodeAddonPath(dir, "boost_reg_clang", ir!, "clang");
    const { addon } = compileAndLoadAddon(dir, "boost_reg_gcc", ir!);
    const inst = addon.createInstance({ trap });
    const alloc = createHostAlloc();

    // 1. Critical-1: Handle method JS getter reentrancy (dispose & realloc mid-call)
    {
      const v1 = inst.makePtVec!(alloc) as Vec<{ readonly x: number }>;
      expectTrapCode(() => v1.set(0, { get x() { v1.dispose(); return 9; } }), "T008");

      const v2 = inst.makePtVec!(alloc) as Vec<{ readonly x: number }>;
      v2.set(0, {
        get x() {
          for (let i = 0; i < 32; i++) v2.push({ x: i });
          return 77;
        },
      });
      expect(v2.get(0)).toEqual({ x: 77 });
      expect(v2.length).toBe(34);
      v2.dispose();

      const v3 = inst.makePtVec!(alloc) as Vec<{ readonly x: number }>;
      expectTrapCode(() => v3.fill({ get x() { v3.dispose(); return 5; } }), "T008");

      const v4 = inst.makePtVec!(alloc) as Vec<{ readonly x: number }>;
      expectTrapCode(() => v4.push({ get x() { v4.dispose(); return 5; } }), "T008");

      const v5 = inst.makePtVec!(alloc) as Vec<{ readonly x: number }>;
      v5.push({
        get x() {
          for (let i = 0; i < 32; i++) v5.push({ x: i });
          return 123;
        },
      });
      expect(v5.get(v5.length - 1)).toEqual({ x: 123 });
      v5.dispose();

      // Slice.set / Slice.fill getter reentrancy (dispose, clear+refill, realloc)
      const vs1 = inst.makePtVec!(alloc) as Vec<{ readonly x: number }>;
      const sl1 = vs1.borrowSlice(0, 2);
      expectTrapCode(() => sl1.set(0, { get x() { vs1.dispose(); return 9; } }), "T008");

      const vs2 = inst.makePtVec!(alloc) as Vec<{ readonly x: number }>;
      const sl2 = vs2.borrowSlice(0, 2);
      expectTrapCode(
        () =>
          sl2.set(0, {
            get x() {
              vs2.clear();
              vs2.push({ x: 1 });
              vs2.push({ x: 2 });
              return 9;
            },
          }),
        "T008",
      );
      vs2.dispose();

      const vs3 = inst.makePtVec!(alloc) as Vec<{ readonly x: number }>;
      const sl3 = vs3.borrowSlice(0, 2);
      sl3.set(1, {
        get x() {
          for (let i = 0; i < 32; i++) vs3.push({ x: i });
          return 88;
        },
      });
      expect(vs3.get(1)).toEqual({ x: 88 });
      expectTrapCode(() => sl3.fill({ get x() { vs3.dispose(); return 1; } }), "T008");

      // Pool insert/get/set/remove/has getter reentrancy
      const p1 = inst.makePtPool!(alloc) as Pool<{ readonly x: number }>;
      expectTrapCode(() => p1.insert({ get x() { p1.dispose(); return 1; } }), "T008");

      for (const op of ["get", "setH", "setV", "remove", "has"] as const) {
        const p = inst.makePtPool!(alloc) as Pool<{ readonly x: number }>;
        const h = p.insert({ x: 11 })! as unknown as { poolId: number; index: number; gen: number };
        const evilH = {
          poolId: h.poolId,
          index: h.index,
          get gen() {
            p.dispose();
            return h.gen;
          },
        } as unknown as Parameters<typeof p.get>[0];
        if (op === "get") expectTrapCode(() => p.get(evilH), "T008");
        else if (op === "setH") expectTrapCode(() => p.set(evilH, { x: 22 }), "T008");
        else if (op === "setV") expectTrapCode(() => p.set(h as never, { get x() { p.dispose(); return 22; } }), "T008");
        else if (op === "remove") expectTrapCode(() => p.remove(evilH), "T008");
        else expectTrapCode(() => p.has(evilH), "T008");
      }

      // OwnedStruct Copy-field setter getter reentrancy
      const st = inst.makePtBox!(alloc) as OwnedStruct<{ pt: { readonly x: number }; items: Vec<number>; other: Vec<number> }>;
      expectTrapCode(() => {
        st.pt = { get x() { st.dispose(); return 99; } };
      }, "T008");
    }

    // 2. Critical-1: Exported wrapper 2-phase reentrancy (move+dispose, move+reentrant-move, move+realloc, slice+dispose/realloc, ref+dispose, nested record, throwing getter)
    {
      const vm1 = inst.makeI32Vec!(alloc, 2) as Vec<number>;
      expectTrapCode(() => inst.takeVecAndPt!(vm1, { get x() { vm1.dispose(); return 1; } }), "T008");

      const vm2 = inst.makeI32Vec!(alloc, 2) as Vec<number>;
      expectTrapCode(() => inst.takeVecAndPt!(vm2, { get x() { inst.consumeVec!(vm2); return 1; } }), "T008");

      const vm3 = inst.makeI32Vec!(alloc, 2) as Vec<number>;
      const sumRealloc = inst.takeVecAndPt!(vm3, {
        get x() {
          for (let i = 0; i < 32; i++) vm3.push(1);
          return 100;
        },
      });
      // Original 2*7=14 + 32*1=32 + 100 = 146 (and vm3 is now moved!)
      expect(sumRealloc).toBe(146);
      expectTrapCode(() => vm3.length, "T008");

      const vs = inst.makeI32Vec!(alloc, 2) as Vec<number>;
      const sl = vs.borrowSlice(0, 2);
      expect(
        inst.takeSliceAndPt!(sl, {
          get x() {
            for (let i = 0; i < 32; i++) vs.push(1);
            return 3;
          },
        }),
      ).toBe(10);
      expectTrapCode(() => inst.takeSliceAndPt!(sl, { get x() { vs.dispose(); return 3; } }), "T008");

      const vr = inst.makeI32Vec!(alloc, 2) as Vec<number>;
      expectTrapCode(() => inst.takeRefVecAndPt!(vr, { get x() { vr.dispose(); return 1; } }), "T008");

      const vn = inst.makeI32Vec!(alloc, 2) as Vec<number>;
      expectTrapCode(
        () => inst.takeResultAndPt!({ kind: "ok", value: vn }, { get x() { vn.dispose(); return 1; } }),
        "T008",
      );

      const vt = inst.makeI32Vec!(alloc, 2) as Vec<number>;
      expect(() =>
        inst.takeVecAndPt!(vt, {
          get x(): number {
            throw new Error("getter-throw");
          },
        }),
      ).toThrow("getter-throw");
      // vt was NOT moved when Phase 1 threw -> still alive and disposable cleanly!
      expect(vt.length).toBe(2);
      vt.dispose();
    }

    // 3. Critical-2: Semantic handleKey, Slice class_compat, and OwnedStruct field compatibility
    {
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

      const vn = inst.makeNullOptVec!(alloc) as Vec<number | null>;
      expectTrapCode(() => inst.readUndefOptVec!(vn), "T003");
      vn.dispose();

      const bu = inst.makeU32Box!() as OwnedStruct<{ x: number }>;
      expectTrapCode(() => inst.readRoColorBox!(bu), "T003");
      bu.dispose();

      const bn = inst.makeNullBox!() as OwnedStruct<{ x: number | null }>;
      expectTrapCode(() => inst.readRoUndefBox!(bn), "T003");
      bn.dispose();

      const nested = inst.makeNestedMut!() as OwnedStruct<{ inner: OwnedStruct<{ x: number }> }>;
      expect(inst.readNestedRo!(nested)).toBe(42);
      expectTrapCode(() => inst.mutNestedRo!(nested), "T003");
      // Prototype setter/getter theft across covariant nested OwnedStruct classes must throw TypeError!
      const nestedRoInner = inst.makeNestedRoInner!() as OwnedStruct<{ inner: OwnedStruct<{ readonly x: number }> }>;
      const roInner = inst.makeRoInner!() as OwnedStruct<{ readonly x: number }>;
      const stolenSetInner = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(nestedRoInner), "inner")!.set!;
      expect(() => stolenSetInner.call(nested, roInner)).toThrow(TypeError);
      const deepMut = inst.makeDeepMut!() as OwnedStruct<{ readonly a: OwnedStruct<{ inner: OwnedStruct<{ x: number }> }> }>;
      const deepRo = inst.makeDeepRo!() as OwnedStruct<{ readonly a: OwnedStruct<{ inner: OwnedStruct<{ readonly x: number }> }> }>;
      const stolenGetDeepA = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(deepRo), "a")!.get!;
      expect(() => stolenGetDeepA.call(deepMut)).toThrow(TypeError);
      nested.dispose();
      nestedRoInner.dispose();
      roInner.dispose();
      deepMut.dispose();
      deepRo.dispose();
    }

    // 4. Low-10.1: Vec.clear() / Vec.pop() bump slice_epoch (no silent Slice revival; OwnedStruct views stay valid!)
    {
      const v = inst.makeI32Vec!(alloc, 2) as Vec<number>;
      const slClear = v.borrowSlice(0, 2);
      v.clear();
      v.push(10);
      v.push(20);
      expectTrapCode(() => slClear.get(0), "T008");

      const slPop = v.borrowSlice(0, 2);
      expect(v.pop()).toBe(20);
      v.push(30);
      expectTrapCode(() => slPop.get(0), "T008");
      v.dispose();

      // Empty pop does not spuriously invalidate valid empty slice
      const ve = inst.makeI32Vec!(alloc, 0) as Vec<number>;
      const slEmpty = ve.borrowSlice(0, 0);
      expect(ve.pop()).toBeUndefined();
      expect(slEmpty.length).toBe(0);
      ve.dispose();

      // OwnedStruct child view stays valid when sibling/own Vec clears, while Slice view invalidates!
      const st = inst.makePtBox!(alloc) as OwnedStruct<{ pt: { readonly x: number }; items: Vec<number>; other: Vec<number> }>;
      const itemsView = st.items;
      const otherView = st.other;
      const itemsSlice = itemsView.borrowSlice(0, 2);
      itemsView.clear();
      itemsView.push(1);
      itemsView.push(2);
      expectTrapCode(() => itemsSlice.get(0), "T008");
      expect(itemsView.length).toBe(2);
      expect(otherView.length).toBe(2);
      st.dispose();

      // 5. Mut<Vec> / Mut<OwnedStruct> C-side mutations invalidate JS Slices/views + Option<OwnedStruct>/view reentrancy
      const vClearC = inst.makeI32Vec!(alloc, 2) as Vec<number>;
      const slClearC = vClearC.borrowSlice(0, 2);
      inst.clearMutVec!(vClearC);
      vClearC.push(10);
      vClearC.push(20);
      expectTrapCode(() => slClearC.get(0), "T008");
      vClearC.dispose();

      const vPopC = inst.makeI32Vec!(alloc, 2) as Vec<number>;
      const slPopC = vPopC.borrowSlice(0, 2);
      expect(inst.popMutVec!(vPopC)).toBe(7);
      vPopC.push(30);
      expectTrapCode(() => slPopC.get(0), "T008");
      vPopC.dispose();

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

      const stOv = inst.makePtBox!(alloc) as OwnedStruct<{ pt: { readonly x: number }; items: Vec<number>; other: Vec<number> }>;
      const stOvView = stOv.items;
      const freshVec = inst.makeI32Vec!(alloc, 3) as Vec<number>;
      expectTrapCode(
        () =>
          inst.takeRefVecAndPt!(stOvView, {
            get x() {
              stOv.items = freshVec;
              return 1;
            },
          }),
        "T008",
      );
      stOv.dispose();
    }

    expect(inst.triad_live_allocs!()).toBe(0);
    expect(inst.triad_live_managed_handles!()).toBe(0);
  });
});
