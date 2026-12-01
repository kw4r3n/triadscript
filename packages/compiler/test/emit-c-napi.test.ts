import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { describe, expect, test } from "vitest";
import {
  deepEq,
  trap,
  type Arena,
  type Handle,
  type OwnedStruct,
  type Pool,
  type Vec,
} from "@kw4r3n/triad-core";
import { createHostAlloc } from "@kw4r3n/triad-core/internal";
import {
  emitNodeAddonC,
  lowerFileToIr,
  type IrModule,
} from "../src/index.ts";
import {
  HANDLES_PARITY_TS,
  assertBoundaryMarshalCore,
  assertHandlesParity,
  assertReentrancyAndCompatCore,
  assertSecurityHardeningCore,
  type TriadBackendAddon,
} from "./backend-shared.ts";
import { NAPI_SHARED_FLAGS, createTempDirFactory, expectTrapCode, hasClang } from "./helpers.ts";

const makeTempDir = createTempDirFactory("triad-2b1-napi-");

const NAPI_CFLAGS = [
  "-std=gnu11",
  "-O2",
  "-ffp-contract=off",
  "-fno-fast-math",
  ...(process.platform === "darwin" ? [] : ["-fexcess-precision=standard"]),
  ...NAPI_SHARED_FLAGS,
  "-Wall",
  "-Wextra",
  "-Werror",
];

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
  readonly addon: TriadBackendAddon;
} {
  const outPath = compileNodeAddonPath(dir, name, ir, compiler);
  const mod = { exports: {} as TriadBackendAddon };
  process.dlopen(mod, outPath);
  return { path: outPath, addon: mod.exports };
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
} from "@kw4r3n/triad-core";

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
    assertBoundaryMarshalCore(addon, "marshal.ts");
  }, 30_000);

  test("managed handles (Vec/Slice/Pool/Arena/OwnedStruct), parent-bound views, idempotent dispose & using, T008, T013, NATIVE_HANDLE_SYMBOL, deepEq, t.eqSlice, and live_allocs === live_managed_handles", () => {
    const dir = makeTempDir("triad-napi-handles-");
    const file = join(dir, "handles.ts");
    writeFileSync(file, HANDLES_PARITY_TS);

    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    if (hasClang()) compileNodeAddonPath(dir, "handles_clang", ir!, "clang");
    const { addon } = compileAndLoadAddon(dir, "handles", ir!);
    assertHandlesParity(addon);
  }, 30_000);

  test("GC Finalizer reclaims undisposed handles and refcounted TriadCtx survives after instance is GC'd", () => {
    const dir = makeTempDir("triad-napi-gc-");
    const file = join(dir, "gc.ts");
    writeFileSync(
      file,
      `
import { OwnedStruct, Vec, type Alloc, type f32, type i32, type usize } from "@kw4r3n/triad-core";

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
      const waitUntil = (pred, label, maxAttempts = 100) => new Promise((res, rej) => {
        let n = 0;
        const tick = () => {
          for (let k = 0; k < 3; k++) globalThis.gc();
          if (pred()) return res();
          if (++n >= maxAttempts) return rej(new Error("GC timeout: " + label));
          setTimeout(tick, 10);
        };
        tick();
      });
      (async () => {
        await waitUntil(
          () => inst.triad_live_allocs() === 0 && inst.triad_live_managed_handles() === 0,
          "expected 0 after gc, got allocs=" + inst.triad_live_allocs() + " handles=" + inst.triad_live_managed_handles(),
        );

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
      })().catch((e) => { console.error(e); process.exit(1); });
    `;

    const out = execFileSync(process.execPath, ["--expose-gc", "-e", script], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(out.trim()).toBe("GC_FINALIZER_OK");
  }, 30_000);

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
} from "@kw4r3n/triad-core";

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
    if (hasClang()) compileNodeAddonPath(dir, "edges_clang", ir!, "clang");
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

    // 6. Option<Vec> (undefined; null traps T003) and Result<Vec, i32> as params + throwing JS getter safety
    expect(inst.consumeOptVec!(undefined)).toBe(0);
    expectTrapCode(() => inst.consumeOptVec!(null), "T003");
    const ov1 = inst.makePtVec!(alloc) as Vec<{ readonly x: number; readonly y: number }>;
    expect(inst.consumeOptVec!(ov1)).toBe(1);
    expectTrapCode(() => ov1.length, "T008");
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
import type { Ref, Slice, f32, usize } from "@kw4r3n/triad-core";
export function sliceLen(s: Ref<Slice<f32>>): usize { "use rt"; return s.length; }
`,
    );
    const sliceIr = lowerFileToIr(sliceOnlyFile).ir!;
    compileNodeAddonPath(dir, "slice_only_gcc", sliceIr, process.env.CC || "cc");
    if (hasClang()) compileNodeAddonPath(dir, "slice_only_clang", sliceIr, "clang");

    const emptyIr: IrModule = { fns: [], fileExports: new Map(), irNameByKey: new Map() };
    const { addon: emptyAddon } = compileAndLoadAddon(dir, "empty_gcc", emptyIr);
    if (hasClang()) compileNodeAddonPath(dir, "empty_clang", emptyIr, "clang");
    const emptyInst = emptyAddon.createInstance({ trap });
    expect(emptyInst.triad_live_allocs!()).toBe(0);
    expect(emptyInst.triad_live_managed_handles!()).toBe(0);
  }, 30_000);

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
} from "@kw4r3n/triad-core";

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
import { Vec, type Alloc, type Ref, type f32, type usize } from "@kw4r3n/triad-core";
export function makeVecB(alloc: Alloc): Vec<f32> { "use owned"; return Vec.filled<f32>(alloc, 4, 2); }
export function readVecB(v: Ref<Vec<f32>>): usize { "use rt"; return v.length + 100; }
`,
    );

    const irA = lowerFileToIr(fileA).ir!;
    const irB = lowerFileToIr(fileB).ir!;
    if (hasClang()) compileNodeAddonPath(dir, "addon_a_clang", irA, "clang");
    const { path: pathA, addon: addonA } = compileAndLoadAddon(dir, "addon_a", irA);
    const { addon: addonB } = compileAndLoadAddon(dir, "addon_b", irB);
    const instA = addonA.createInstance({ trap });
    const instB = addonB.createInstance({ trap });

    assertSecurityHardeningCore(addonA, instA, instB);

    // Worker thread teardown with live undisposed handles & child views exits cleanly (code 0, no crash/UAF)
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
  }, 30_000);

  test("regressions: JS getter reentrancy (handle methods + 2-phase wrappers), semantic handleKey/Slice/OwnedStruct compat, and Vec clear/pop slice_epoch invalidation", () => {
    const dir = makeTempDir("triad-napi-boost-reg-");
    const file = join(dir, "boost_reg.ts");
    writeFileSync(
      file,
      `
import {
  OwnedStruct, Pool, Vec, i32,
  type Alloc, type Handle, type Mut, type Pool as PoolT, type Ref, type Result, type Slice, type i32 as I32, type u32, type usize,
} from "@kw4r3n/triad-core";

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
export function makeU32OptVec(alloc: Alloc): Vec<u32 | undefined> {
  "use owned";
  const v = Vec.create<u32 | undefined>(alloc, 2);
  v.push(undefined);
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
export function makeU32OptBox(): OwnedStruct<{ x: u32 | undefined }> {
  "use owned";
  return OwnedStruct.create<{ x: u32 | undefined }>({ x: undefined });
}
export function makeUndefBox(): OwnedStruct<{ x: I32 | undefined }> {
  "use owned";
  return OwnedStruct.create<{ x: I32 | undefined }>({ x: undefined });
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
    if (hasClang()) compileNodeAddonPath(dir, "boost_reg_clang", ir!, "clang");
    const { addon } = compileAndLoadAddon(dir, "boost_reg_gcc", ir!);
    const inst = addon.createInstance({ trap });
    const alloc = createHostAlloc();

    assertReentrancyAndCompatCore(inst);

    // N-API-specific extra regressions: Vec.push realloc reentrancy, null-vs-undefined OwnedStruct,
    // stolen covariant nested OwnedStruct getters/setters, and JS-side Vec.clear/pop slice_epoch checks.
    const v5 = inst.makePtVec!(alloc) as Vec<{ readonly x: number }>;
    v5.push({
      get x() {
        for (let i = 0; i < 32; i++) v5.push({ x: i });
        return 123;
      },
    });
    expect(v5.get(v5.length - 1)).toEqual({ x: 123 });
    v5.dispose();

    const bn = inst.makeU32OptBox!() as OwnedStruct<{ x: number | undefined }>;
    expectTrapCode(() => inst.readRoUndefBox!(bn), "T003");
    bn.dispose();
    const buOpt = inst.makeUndefBox!() as OwnedStruct<{ x: number | undefined }>;
    expect(inst.readRoUndefBox!(buOpt)).toBe(true);
    buOpt.dispose();

    const nested = inst.makeNestedMut!() as OwnedStruct<{ inner: OwnedStruct<{ x: number }> }>;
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

    const ve = inst.makeI32Vec!(alloc, 0) as Vec<number>;
    const slEmpty = ve.borrowSlice(0, 0);
    expect(ve.pop()).toBeUndefined();
    expect(slEmpty.length).toBe(0);
    ve.dispose();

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

    expect(inst.triad_live_allocs!()).toBe(0);
    expect(inst.triad_live_managed_handles!()).toBe(0);
  }, 30_000);

  test("Phase 3 N-API wrapper trims: lazy undef, zero-TLS fast path, 64B stack/heap strLitUnion (>63B), and cold -O1 pragmas", () => {
    const dir = makeTempDir("triad-napi-p3-");
    const longLit = "a".repeat(80);
    const file = join(dir, "p3_napi.ts");
    writeFileSync(
      file,
      `
import { i32, type i32 as I32 } from "@kw4r3n/triad-core";

type Tag = "short" | "${longLit}";

export function add1(x: I32): I32 {
  "use rt";
  return x + i32(1);
}

export function noop(x: I32): void {
  "use rt";
  const _y = x + i32(1);
}

export function matchTag(t: Tag): I32 {
  "use rt";
  return t === "short" ? i32(1) : i32(2);
}
`,
    );

    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    const cSrc = emitNodeAddonC(ir!);
    expect(cSrc).toContain('#pragma GCC optimize("O1")');
    expect(cSrc).toContain("#pragma GCC reset_options");

    const add1Wrapper = cSrc.match(/static napi_value triad_napi_fn_add1\([\s\S]*?\n\}/);
    expect(add1Wrapper).not.toBeNull();
    expect(add1Wrapper![0]).not.toContain("triad_tls_trap_bus");
    expect(add1Wrapper![0]).toContain("if (TRIAD_UNLIKELY(argc < 1u)) napi_get_undefined(env, &undef);");

    if (hasClang()) compileNodeAddonPath(dir, "p3_napi_clang", ir!, "clang");
    const { addon } = compileAndLoadAddon(dir, "p3_napi_gcc", ir!);
    const inst = addon.createInstance({ trap });

    expect(inst.add1!(41)).toBe(42);
    expectTrapCode(() => inst.add1!(), "T003");
    expectTrapCode(() => inst.add1!("bad"), "T003");
    expect(inst.noop!(7)).toBeUndefined();
    expectTrapCode(() => inst.noop!(), "T003");
    expect(inst.matchTag!("short")).toBe(1);
    expect(inst.matchTag!(longLit)).toBe(2);
    expectTrapCode(() => inst.matchTag!("x".repeat(80)), "T003");
    expectTrapCode(() => inst.matchTag!(123), "T003");
    expectTrapCode(() => inst.matchTag!(), "T003");
  }, 30_000);
});
