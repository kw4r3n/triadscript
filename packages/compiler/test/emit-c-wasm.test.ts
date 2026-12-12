import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { Worker } from "node:worker_threads";
import { buildSync } from "esbuild";
import { describe, expect, test } from "vitest";
import {
  Trap,
  trap,
  type OwnedStruct,
  type Vec,
} from "@kw4r3n/triad-core";
import { createHostAlloc } from "@kw4r3n/triad-core/internal";
import {
  NativeBuildError,
  RT_KERNEL_SYMBOL,
  WASM_CFLAGS,
  WASM_LDFLAGS,
  WasmBuildError,
  buildAndLoadWasmModule,
  buildWasmBinary,
  cStringLiteral,
  emitWasmBundle,
  ensureWasmCacheDir,
  loadWasmModule,
  lowerFileToIr,
  type IrModule,
} from "../src/index.ts";
import { numT, recordT, vecT } from "../src/strict-types.ts";
import {
  HANDLES_PARITY_TS,
  assertBoundaryMarshalCore,
  assertCachedBuilderContract,
  assertHandlesParity,
  assertReentrancyAndCompatCore,
  assertSecurityHardeningCore,
} from "./backend-shared.ts";
import {
  createTempDirFactory,
  expectBuildError,
  expectTrapCode,
  REPO_ROOT as ROOT,
  resolveTestWasmTools,
  runCli,
} from "./helpers.ts";

const makeTempDir = createTempDirFactory("triad-2c1-wasm-");

const STRICT_WASM_CFLAGS = [
  "--target=wasm32",
  "-std=gnu11",
  "-O2",
  "-nostdlib",
  "-ffreestanding",
  "-ffp-contract=off",
  "-fno-fast-math",
  "-fexcess-precision=standard",
  "-Wall",
  "-Wextra",
  "-Werror",
];

function compileStrictWasm(dir: string, name: string, ir: IrModule) {
  const bundle = emitWasmBundle(ir);
  const srcPath = join(dir, `${name}.c`);
  const objPath = join(dir, `${name}.o`);
  const wasmPath = join(dir, `${name}.wasm`);
  writeFileSync(srcPath, bundle.code);
  try {
    const { clang: wasmClang, wasmLd } = resolveTestWasmTools();
    execFileSync(wasmClang, [...STRICT_WASM_CFLAGS, "-c", srcPath, "-o", objPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    execFileSync(wasmLd, [...WASM_LDFLAGS, objPath, "-o", wasmPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e: unknown) {
    const err = e as { stderr?: Buffer; message?: string };
    throw new Error(
      `Strict Wasm compile/link failed for ${name}:\n${err.stderr?.toString() ?? err.message}\n--- source: ${srcPath} ---`,
    );
  }
  const bytes = readFileSync(wasmPath);
  const WasmNs = (
    globalThis as unknown as {
      WebAssembly: {
        Module: {
          new (b: Uint8Array): unknown;
          imports(m: unknown): { module: string; name: string; kind: string }[];
        };
      };
    }
  ).WebAssembly;
  const wasmMod = new WasmNs.Module(bytes);
  const imports = WasmNs.Module.imports(wasmMod);
  // Only explicit env.triad_fmod (if float % is used) is permitted — zero libc/compiler-rt!
  for (const imp of imports) {
    expect(imp).toEqual({ module: "env", name: "triad_fmod", kind: "function" });
  }
  return {
    path: wasmPath,
    bytes,
    imports,
    schema: bundle.schema,
    addon: loadWasmModule(wasmPath, bundle.schema),
  };
}

function expectWasmError(fn: () => unknown, kind: "toolchain" | "compile"): WasmBuildError {
  const err = expectBuildError(fn, WasmBuildError, kind);
  expect(err).toBeInstanceOf(NativeBuildError);
  return err;
}

describe("Stage 2C-1: Production Freestanding Wasm backend & host runtime", () => {
  test("boundary marshaling, 32-bit split 64-bit checked mul (zero __multi3/__muloti4), fmod/fmodf, T003 checks, and Trap pos", () => {
    const dir = makeTempDir("triad-wasm-marshal-");
    const file = join(dir, "marshal.ts");
    writeFileSync(
      file,
      `
import {
  Result, divTrunc, f32, f64, requires, wrapMul,
  type f32 as F32, type f64 as F64, type i8, type i16, type i32, type i64,
  type u8, type u16, type u32, type u64, type usize,
} from "@kw4r3n/triad-core";

type Mode = "fast" | "safe";
type Pt = { readonly x: i32; readonly y: F32 };
type Ev = { readonly kind: "a"; readonly v: i32 } | { readonly kind: "b"; readonly msg: Mode };

export function sumAllNums(
  a: i8, b: i16, c: i32, d: u8, e: u16, f: u32, g: usize, h: F32, j: F64,
): F64 {
  "use rt";
  return f64(a) + f64(b) + f64(c) + f64(d) + f64(e) + f64(f) + f64(g) + f64(h) + j;
}

export function bigAdd(a: i64, b: i64): i64 { "use rt"; return a + b; }
export function bigMul(a: i64, b: i64): i64 { "use rt"; return a * b; }
export function bigWrapMul(a: i64, b: i64): i64 { "use rt"; return wrapMul(a, b); }
export function ubigAdd(a: u64, b: u64): u64 { "use rt"; return a + b; }
export function ubigMul(a: u64, b: u64): u64 { "use rt"; return a * b; }
export function ubigWrapMul(a: u64, b: u64): u64 { "use rt"; return wrapMul(a, b); }
export function fmod64(a: F64, b: F64): F64 { "use rt"; return a % b; }
export function fmod32(a: F32, b: F32): F32 { "use rt"; return a % b; }
export function echoBool(b: boolean): boolean { "use rt"; return !b; }
export function echoMode(m: Mode): Mode { "use rt"; return m === "fast" ? "safe" : "fast"; }
export function optUndef(x: i32 | undefined): i32 | undefined { "use rt"; return x === undefined ? undefined : x + 1; }
export function echoPt(p: Pt): Pt { "use rt"; return { x: p.x + 1, y: p.y + f32(0.5) }; }
export function echoEv(e: Ev): Ev {
  "use rt";
  if (e.kind === "a") return { kind: "a", v: e.v * 2 };
  return { kind: "b", msg: e.msg === "fast" ? "safe" : "fast" };
}
export function safeDiv(a: i32, b: i32): Result<i32, Mode> {
  "use rt";
  requires(a >= 0);
  if (b === 0) return Result.err<Mode>("safe");
  return Result.ok<i32>(divTrunc(a, b));
}
export function unwrapOrZero(r: Result<i32, Mode>): i32 {
  "use rt";
  return r.kind === "ok" ? r.value : -1;
}
`,
    );

    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    const { addon, imports } = compileStrictWasm(dir, "marshal", ir!);
    expect(imports).toEqual([{ module: "env", name: "triad_fmod", kind: "function" }]);
    const inst = addon.createInstance({ trap });

    // Valid marshaling round-trips
    expect(inst.sumAllNums!(-128, -32768, 100, 255, 65535, 1000, 50, 1.5, 0.25)).toBe(
      -128 - 32768 + 100 + 255 + 65535 + 1000 + 50 + 1.5 + 0.25,
    );
    expect(inst.bigAdd!(9000000000000000000n, 7n)).toBe(9000000000000000007n);
    expect(inst.ubigAdd!(18446744073709551610n, 5n)).toBe(18446744073709551615n);

    // 32-bit split 64-bit checked multiplication boundaries (INT64_MIN, 2^31*2^32, U64 max)
    const I64_MIN = -9223372036854775808n;
    const I64_MAX = 9223372036854775807n;
    expect(inst.bigMul!(I64_MIN, 1n)).toBe(I64_MIN);
    expect(inst.bigMul!(I64_MIN, 0n)).toBe(0n);
    expect(inst.bigMul!(I64_MAX, 1n)).toBe(I64_MAX);
    expect(inst.bigMul!(-2147483648n, 4294967296n)).toBe(I64_MIN);
    expect(inst.bigMul!(4294967296n, -2147483648n)).toBe(I64_MIN);
    expect(inst.bigMul!(-3000000000n, -3000000000n)).toBe(9000000000000000000n);
    expectTrapCode(() => inst.bigMul!(I64_MIN, -1n), "T001");
    expectTrapCode(() => inst.bigMul!(I64_MIN, 2n), "T001");
    expectTrapCode(() => inst.bigMul!(2147483648n, 4294967296n), "T001");
    expectTrapCode(() => inst.bigMul!(4294967296n, 4294967296n), "T001");
    expect(inst.bigWrapMul!(I64_MIN, -1n)).toBe(I64_MIN);

    expect(inst.ubigMul!(4294967295n, 4294967295n)).toBe(18446744065119617025n);
    expect(inst.ubigMul!(4294967296n, 4294967295n)).toBe(18446744069414584320n);
    expect(inst.ubigMul!(0n, 18446744073709551615n)).toBe(0n);
    expectTrapCode(() => inst.ubigMul!(4294967296n, 4294967296n), "T001");
    expectTrapCode(() => inst.ubigMul!(18446744073709551615n, 2n), "T001");
    expect(inst.ubigWrapMul!(4294967296n, 4294967296n)).toBe(0n);

    // Float fmod / fmodf via explicit env.triad_fmod host import
    expect(inst.fmod64!(7.5, 2.5)).toBe(0);
    expect(inst.fmod64!(-7.5, 2.0)).toBe(-1.5);
    expect(Number.isNaN(inst.fmod64!(5.0, 0.0) as number)).toBe(true);
    expect(inst.fmod32!(5.5, 2.0)).toBe(1.5);
    expect(inst.fmod32!(-5.5, 2.0)).toBe(-1.5);

    assertBoundaryMarshalCore(addon, "marshal.ts");
  }, 30_000);

  test("32-bin allocator coalescing/splitting/reuse stress and OOM T006 without memory leak", () => {
    const dir = makeTempDir("triad-wasm-alloc-");
    const file = join(dir, "alloc_stress.ts");
    writeFileSync(
      file,
      `
import { Arena, Pool, Vec, type Alloc, type Arena as ArenaT, type f64, type i32, type usize } from "@kw4r3n/triad-core";

export function stressCoalesce(alloc: Alloc, rounds: usize): i32 {
  "use owned";
  let acc: i32 = 0;
  for (let r: usize = 0; r < rounds; r += 1) {
    const v1 = Vec.filled<i32>(alloc, 4, 1);     // 16B bin 0
    const v2 = Vec.filled<i32>(alloc, 12, 2);    // 48B bin 2
    const v3 = Vec.filled<i32>(alloc, 28, 3);    // 112B bin 6
    const v4 = Vec.filled<f64>(alloc, 64, 1.5);  // 512B bin 9
    const v5 = Vec.filled<i32>(alloc, 2048, 5);  // 8192B bin 13
    const p = Pool.create<i32>(alloc, 16);
    const a = Arena.create(alloc, 4096);
    const h = p.insert(7);
    if (h !== undefined) acc += p.get(h);
    const ab = a.alloc<i32>(32, 4);
    if (ab !== undefined) acc += a.view(ab).get(31);
    for (let k: usize = 0; k < 40; k += 1) v1.push(1);
    acc += v1.get(0) + v2.get(0) + v3.get(0) + v5.get(0) + (v4.length > 0 ? 1 : 0);
  }
  return acc;
}

export function oomVec(alloc: Alloc, cap: usize): Vec<i32> {
  "use owned";
  return Vec.create<i32>(alloc, cap);
}

export function oomArena(alloc: Alloc, bytes: usize): ArenaT {
  "use owned";
  return Arena.create(alloc, bytes);
}

export function oomPool(alloc: Alloc, cap: usize): Pool<i32> {
  "use owned";
  return Pool.create<i32>(alloc, cap);
}
`,
    );

    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    const { addon, imports } = compileStrictWasm(dir, "alloc_stress", ir!);
    expect(imports).toEqual([]);
    const inst = addon.createInstance({ trap });
    const alloc = createHostAlloc();

    // Run 300 rounds (each allocating ~20 KiB -> ~6 MiB gross); coalescing & tail reclaim keep memory bounded!
    expect(inst.stressCoalesce!(alloc, 300)).toBe(300 * (7 + 4 + 1 + 2 + 3 + 5 + 1));
    expect(inst.triad_live_allocs!()).toBe(0);
    expect(inst.triad_live_managed_handles!()).toBe(0);

    // OOM / size overflow paths trap T006 cleanly with 0 leaked allocations
    expectTrapCode(() => inst.oomVec!(alloc, 1073741824), "T006");
    expectTrapCode(() => inst.oomArena!(alloc, 4294967295), "T006");
    expectTrapCode(() => inst.oomArena!(alloc, 4294967280), "T006");
    expectTrapCode(() => inst.oomPool!(alloc, 1073741824), "T006");
    expect(inst.triad_live_allocs!()).toBe(0);
    expect(inst.triad_live_managed_handles!()).toBe(0);
  }, 30_000);

  test("full handle parity (Vec/Slice/Pool/Arena/OwnedStruct), parent-bound views, using, T008/T011/T013, NATIVE_HANDLE_SYMBOL, deepEq, and Test.eqSlice", () => {
    const dir = makeTempDir("triad-wasm-handles-");
    const file = join(dir, "handles.ts");
    writeFileSync(file, HANDLES_PARITY_TS);

    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    const { addon } = compileStrictWasm(dir, "handles", ir!);
    assertHandlesParity(addon);
  }, 30_000);

  test("FinalizationRegistry GC reclamation (undisposed handles, surviving child view pinning root, and instance GC)", () => {
    const dir = makeTempDir("triad-wasm-gc-");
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
    const { path: wasmPath, schema } = compileStrictWasm(dir, "gc_wasm", ir!);
    const schemaPath = join(dir, "gc_schema.json");
    writeFileSync(schemaPath, JSON.stringify(schema), "utf8");
    const wasmModPath = join(ROOT, "packages/compiler/src/wasm-build.ts");

    const script = `
      import { readFileSync } from "node:fs";
      import { loadWasmModule } from ${JSON.stringify(pathToFileURL(wasmModPath).href)};
      const schema = JSON.parse(readFileSync(${JSON.stringify(schemaPath)}, "utf8"));
      const addon = loadWasmModule(${JSON.stringify(wasmPath)}, schema);

      // Case A: undisposed handles reclaimed by FinalizationRegistry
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

      // Case C: root handle goes out of scope while child view stays alive -> root stays pinned!
      let survivingView = (() => {
        const b = inst.makeBox(null, 5);
        return b.items;
      })();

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
      await waitUntil(
        () => survivingView.length === 5 && inst.triad_live_allocs() === 1 && inst.triad_live_managed_handles() === 1,
        "expected 1 pinned alloc for survivingView, got allocs=" + inst.triad_live_allocs() + " handles=" + inst.triad_live_managed_handles(),
      );
      survivingView = null;
      await waitUntil(
        () => inst.triad_live_allocs() === 0 && inst.triad_live_managed_handles() === 0,
        "expected 0 after view released, got allocs=" + inst.triad_live_allocs() + " handles=" + inst.triad_live_managed_handles(),
      );

      // Case B: drop instance object BEFORE handle & detached function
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
      console.log("WASM_GC_FINALIZER_OK");
    `;

    const out = execFileSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", script], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(out.trim()).toBe("WASM_GC_FINALIZER_OK");
  }, 30_000);

  test("security, lifetime hardening, 2-phase getter reentrancy, semantic handle compat, slice_epoch, Slice-only & empty IrModule, and Worker teardown", async () => {
    const dir = makeTempDir("triad-wasm-hardening-");
    const fileA = join(dir, "mod_a.ts");
    const fileB = join(dir, "mod_b.ts");

    writeFileSync(
      fileA,
      `
import {
  Arena, OwnedStruct, Pool, Result, Vec, i32,
  type Alloc, type Arena as ArenaT, type ArenaBuf, type Handle, type Mut, type Pool as PoolT, type Ref, type Slice, type f32, type i32 as I32, type u32, type usize,
} from "@kw4r3n/triad-core";

interface Pt { readonly x: I32; }
type Color = "red" | "green";
interface Leaf { a: Vec<f32>; b: Vec<f32>; }
interface Mid { leaf: OwnedStruct<Leaf>; }
interface Top { mid: OwnedStruct<Mid>; }

export function makeRoBox(alloc: Alloc): OwnedStruct<{ readonly x: I32; readonly items: Vec<f32> }> {
  "use owned";
  return OwnedStruct.create({ x: 10, items: Vec.filled<f32>(alloc, 2, 1) });
}
export function makeMutBox(alloc: Alloc): OwnedStruct<{ x: I32; items: Vec<f32> }> {
  "use owned";
  return OwnedStruct.create({ x: 20, items: Vec.filled<f32>(alloc, 2, 1) });
}
export function readRoBox(b: Ref<OwnedStruct<{ readonly x: I32; readonly items: Vec<f32> }>>): I32 { "use rt"; return b.x; }
export function mutateBox(b: Mut<OwnedStruct<{ x: I32; items: Vec<f32> }>>): void { "use owned"; b.x = 99; }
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
export function pushTwo(a: Mut<Vec<f32>>, b: Mut<Vec<f32>>): void { "use owned"; a.push(10); b.push(20); }
export function makeVec(alloc: Alloc, n: usize): Vec<f32> { "use owned"; return Vec.filled<f32>(alloc, n, 1); }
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
export function makeArena(alloc: Alloc, bytes: usize): ArenaT { "use owned"; return Arena.create(alloc, bytes); }
export function allocArena(a: Mut<ArenaT>, n: usize): ArenaBuf<I32> | undefined { "use owned"; return a.alloc<I32>(n, 7); }
export function readArena(a: Ref<ArenaT>, b: ArenaBuf<I32>): I32 { "use rt"; return a.view(b).get(0); }
export function viewArenaLen(a: Ref<ArenaT>, b: ArenaBuf<I32>): usize { "use rt"; return a.view(b).length; }
export function okOnly(x: I32): Result<I32, never> { "use rt"; return Result.ok<I32>(x); }
export function errOnly(x: I32): Result<never, I32> { "use rt"; return Result.err<I32>(x); }
export function echoStr(s: "日本語" | "a\\0b" | "x??=y"): "日本語" | "a\\0b" | "x??=y" { "use rt"; return s; }
export function makeOptVec(alloc: Alloc): Vec<I32 | undefined> {
  "use owned";
  const v = Vec.create<I32 | undefined>(alloc, 4);
  v.push(1);
  v.push(undefined);
  return v;
}
export function makePtVec(alloc: Alloc): Vec<Pt> {
  "use owned";
  const v = Vec.create<Pt>(alloc, 2);
  v.push({ x: 1 });
  v.push({ x: 2 });
  return v;
}
export function makeI32Vec(alloc: Alloc, n: usize): Vec<I32> { "use owned"; return Vec.filled<I32>(alloc, n, 7); }
export function makePtPool(alloc: Alloc): PoolT<Pt> { "use owned"; return Pool.create<Pt>(alloc, 4); }
export function makePtBox(alloc: Alloc): OwnedStruct<{ pt: Pt; items: Vec<I32>; other: Vec<I32> }> {
  "use owned";
  return OwnedStruct.create({ pt: { x: 10 }, items: Vec.filled<I32>(alloc, 3, 5), other: Vec.filled<I32>(alloc, 2, 9) });
}
export function consumeVec(v: Vec<I32>): usize { "use owned"; return v.length; }
export function takeVecAndPt(v: Vec<I32>, p: Pt): I32 {
  "use owned";
  let sum: I32 = p.x;
  for (let i: usize = 0; i < v.length; i += 1) sum += v.get(i);
  return sum;
}
export function takeSliceAndPt(s: Ref<Slice<I32>>, p: Pt): I32 { "use rt"; return (s.length > 0 ? s.get(0) : 0) + p.x; }
export function takeRefVecAndPt(v: Ref<Vec<I32>>, p: Pt): I32 { "use rt"; return i32(v.length) + p.x; }
export function takeResultAndPt(r: Result<Vec<I32>, I32>, p: Pt): I32 {
  "use owned";
  if (r.kind === "ok") return i32(r.value.length) + p.x;
  return r.error + p.x;
}
export function makeU32Vec(alloc: Alloc): Vec<u32> { "use owned"; return Vec.filled<u32>(alloc, 3, 1); }
export function makeColorVec(alloc: Alloc): Vec<Color> { "use owned"; return Vec.filled<Color>(alloc, 3, "red"); }
export function readColorSlice(s: Ref<Slice<Color>>): Color { "use rt"; return s.get(0); }
export function makeU32OptVec(alloc: Alloc): Vec<u32 | undefined> {
  "use owned";
  const v = Vec.create<u32 | undefined>(alloc, 2);
  v.push(undefined);
  return v;
}
export function readUndefOptVec(v: Ref<Vec<I32 | undefined>>): usize { "use rt"; return v.length; }
export function makeU32Box(): OwnedStruct<{ x: u32 }> { "use owned"; return OwnedStruct.create<{ x: u32 }>({ x: 1 }); }
export function readRoColorBox(b: Ref<OwnedStruct<{ readonly x: Color }>>): Color { "use rt"; return b.x; }
export function makeNestedMut(): OwnedStruct<{ inner: OwnedStruct<{ x: I32 }> }> {
  "use owned";
  return OwnedStruct.create({ inner: OwnedStruct.create<{ x: I32 }>({ x: 42 }) });
}
export function readNestedRo(b: Ref<OwnedStruct<{ readonly inner: OwnedStruct<{ readonly x: I32 }> }>>): I32 { "use rt"; return b.inner.x; }
export function mutNestedRo(b: Mut<OwnedStruct<{ inner: OwnedStruct<{ readonly x: I32 }> }>>): I32 { "use rt"; return b.inner.x; }
export function clearMutVec(v: Mut<Vec<I32>>): void { "use rt"; v.clear(); }
export function popMutVec(v: Mut<Vec<I32>>): I32 { "use rt"; return v.pop() ?? -1; }
export function replaceBoxItems(alloc: Alloc, b: Mut<OwnedStruct<{ pt: Pt; items: Vec<I32>; other: Vec<I32> }>>): void {
  "use owned";
  b.items = Vec.filled<I32>(alloc, 2, 99);
}
export function takeOptBoxAndPt(b: OwnedStruct<{ pt: Pt; items: Vec<I32>; other: Vec<I32> }> | undefined, p: Pt): I32 {
  "use owned";
  return (b !== undefined ? i32(b.items.length) : 0) + p.x;
}
export function echoHandle(h: Handle<Pt>): Handle<Pt> { "use rt"; return h; }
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
    const { path: pathA, schema: schemaA, addon: addonA } = compileStrictWasm(dir, "mod_a", irA);
    const { addon: addonB } = compileStrictWasm(dir, "mod_b", irB);
    const instA = addonA.createInstance({ trap });
    const instB = addonB.createInstance({ trap });
    const alloc = createHostAlloc();

    assertSecurityHardeningCore(addonA, instA, instB);

    // Wasm-specific: cross-instance prototype method theft within same Wasm module must throw TypeError (no linear-memory corruption!)
    const vSameMod = instA.makeVec!(alloc, 4) as Vec<number>;
    const pushSameMod = Object.getPrototypeOf(vSameMod).push as (x: number) => void;
    const instA2 = addonA.createInstance({ trap });
    const vOtherInst = instA2.makeVec!(alloc, 4) as Vec<number>;
    expect(() => pushSameMod.call(vOtherInst, 1)).toThrow(TypeError);
    expect(vOtherInst.length).toBe(4);
    vOtherInst.dispose();
    vSameMod.dispose();

    assertReentrancyAndCompatCore(instA);

    // 8. Slice-only & empty IrModule compile cleanly under -Wall -Wextra -Werror
    const sliceOnlyFile = join(dir, "slice_only.ts");
    writeFileSync(sliceOnlyFile, `import type { Ref, Slice, f32, usize } from "@kw4r3n/triad-core";\nexport function sliceLen(s: Ref<Slice<f32>>): usize { "use rt"; return s.length; }\n`);
    compileStrictWasm(dir, "slice_only", lowerFileToIr(sliceOnlyFile).ir!);

    const emptyIr: IrModule = { fns: [], fileExports: new Map(), irNameByKey: new Map() };
    const emptyWasm = compileStrictWasm(dir, "empty", emptyIr);
    const emptyInst = emptyWasm.addon.createInstance({ trap });
    expect(emptyInst.triad_live_allocs!()).toBe(0);
    expect(emptyInst.triad_live_managed_handles!()).toBe(0);

    // 9. Worker teardown with live undisposed handles exits cleanly
    const wasmModPath = join(ROOT, "packages/compiler/src/wasm-build.ts");
    const workerExit = await new Promise<number>((res, rej) => {
      const w = new Worker(
        `
        import { workerData } from "node:worker_threads";
        import { loadWasmModule } from ${JSON.stringify(pathToFileURL(wasmModPath).href)};
        const addon = loadWasmModule(workerData.path, workerData.schema);
        const inst = addon.createInstance();
        const top = inst.makeTop(null);
        const aView = top.mid.leaf.a;
        const sl = aView.borrowSlice(0, 2);
        if (sl.length !== 2) throw new Error("bad slice");
      `,
        { eval: true, workerData: { path: pathA, schema: schemaA } },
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

  test("wasm.ts cached builder: 0o700 cache, atomic build, hit mtime touch, pruning, exit 2 (missing clang/wasm-ld/bad cache/write failure) vs exit 70 (compile/link/load), no --allow-undefined, and concurrent Workers", async () => {
    const dir = makeTempDir("triad-wasm-cache-");
    const tsFile = join(dir, "add.ts");
    writeFileSync(
      tsFile,
      `import type { i32 } from "@kw4r3n/triad-core";
export function add(a: i32, b: i32): i32 {
  "use rt";
  return a + b;
}
`,
    );
    const { diagnostics, ir } = lowerFileToIr(tsFile);
    expect(diagnostics).toEqual([]);
    const bundle = emitWasmBundle(ir!);
    const wasmModPath = join(ROOT, "packages/compiler/src/wasm-build.ts");

    const { firstPath, cacheDir } = await assertCachedBuilderContract({
      dir,
      ext: ".wasm",
      ErrorCtor: WasmBuildError,
      ensureDir: ensureWasmCacheDir,
      buildOnce: (cd) => buildWasmBinary(bundle.code, { cacheDir: cd }),
      buildAndVerifyHit: (cd) => {
        const res = buildAndLoadWasmModule(ir!, { cacheDir: cd });
        expect(res.addon.createInstance({ trap }).add!(19, 23)).toBe(42);
        return res;
      },
      workerCode: `
        import { parentPort, workerData } from "node:worker_threads";
        import { buildWasmBinary, loadWasmModule } from ${JSON.stringify(pathToFileURL(wasmModPath).href)};
        const built = buildWasmBinary(workerData.cSrc, { cacheDir: workerData.cacheDir });
        const addon = loadWasmModule(built.path, workerData.schema);
        const inst = addon.createInstance();
        parentPort.postMessage({ val: inst.add(20, 22), hash: built.hash });
      `,
      workerData: (cd) => ({ cSrc: bundle.code, schema: bundle.schema, cacheDir: cd }),
      expectedWorkerVal: 42,
    });

    // Path with spaces for clang / wasm-ld wrapper scripts (POSIX shell wrappers)
    if (process.platform !== "win32") {
      const { clang: wasmClang, wasmLd } = resolveTestWasmTools();
      const spDir = join(dir, "bin with spaces");
      mkdirSync(spDir);
      const spClang = join(spDir, "wrap clang.sh");
      const spLd = join(spDir, "wrap ld.sh");
      writeFileSync(spClang, `#!/bin/sh\nexec ${JSON.stringify(wasmClang)} "$@"\n`, { mode: 0o700 });
      writeFileSync(spLd, `#!/bin/sh\nexec ${JSON.stringify(wasmLd)} "$@"\n`, { mode: 0o700 });
      const spBuilt = buildAndLoadWasmModule(ir!, {
        clang: spClang,
        wasmLd: spLd,
        cacheDir: join(dir, "cache-sp"),
      });
      expect(spBuilt.addon.createInstance({ trap }).add!(10, 32)).toBe(42);
    }

    // Toolchain errors -> exit 2
    expectWasmError(() => buildWasmBinary("int x;", { clang: join(dir, "no-clang"), cacheDir }), "toolchain");
    expectWasmError(() => buildWasmBinary("int x;", { wasmLd: join(dir, "no-wasm-ld"), cacheDir }), "toolchain");
    expectWasmError(() => buildWasmBinary("int x;", { clang: "   ", cacheDir }), "toolchain");
    expectWasmError(() => buildWasmBinary("int x;", { wasmLd: "   ", cacheDir }), "toolchain");
    if (process.platform !== "win32") {
      const nonExec = join(dir, "non-exec");
      writeFileSync(nonExec, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
      expectWasmError(() => buildWasmBinary("int x;", { clang: nonExec, cacheDir }), "toolchain");
      expectWasmError(() => buildWasmBinary("int x;", { wasmLd: nonExec, cacheDir }), "toolchain");
    }

    // Compile error (broken C) -> exit 70, zero .tmp leftovers
    const compileErr = expectWasmError(() => buildWasmBinary("int broken( { return ;", { cacheDir }), "compile");
    expect(compileErr.message).toContain("failed to compile");
    expect(readdirSync(cacheDir).filter((n) => n.includes(".tmp"))).toEqual([]);

    // Link error (undeclared host import rejected because --allow-undefined is NEVER passed!) -> exit 70
    const linkErr = expectWasmError(
      () =>
        buildWasmBinary(
          'extern int undefined_symbol_forbidden(void);\n__attribute__((export_name("f"))) int f(void) { return undefined_symbol_forbidden(); }\n',
          { cacheDir },
        ),
      "compile",
    );
    expect(linkErr.message).toContain("failed to link");
    expect(readdirSync(cacheDir).filter((n) => n.includes(".tmp"))).toEqual([]);

    // Corrupt .wasm binary -> exit 70
    const bogusWasm = join(dir, "corrupt.wasm");
    writeFileSync(bogusWasm, "not a wasm binary");
    expectWasmError(() => loadWasmModule(bogusWasm, bundle.schema), "compile");

    // Overwriting a .wasm file at the same path invalidates loadWasmModule's compiled cache
    const tsFile2 = join(dir, "add2.ts");
    writeFileSync(
      tsFile2,
      `import type { i32 } from "@kw4r3n/triad-core";\nexport function add(a: i32, b: i32): i32 { "use rt"; return a + b + 100; }\n`,
    );
    const bundle2 = emitWasmBundle(lowerFileToIr(tsFile2).ir!);
    const built2 = buildWasmBinary(bundle2.code, { cacheDir });
    const reusedPath = join(dir, "reused.wasm");
    writeFileSync(reusedPath, readFileSync(firstPath));
    expect(loadWasmModule(reusedPath, bundle.schema).createInstance({ trap }).add!(1, 2)).toBe(3);
    writeFileSync(reusedPath, readFileSync(built2.path));
    expect(loadWasmModule(reusedPath, bundle2.schema).createInstance({ trap }).add!(1, 2)).toBe(103);

    // Non-wasm compiler (e.g. GCC rejecting --target=wasm32) classified as toolchain (exit 2)
    if (process.platform !== "win32") {
      const fakeGcc = join(dir, "fake-gcc.sh");
      writeFileSync(
        fakeGcc,
        "#!/bin/sh\necho \"gcc: error: unrecognized command-line option '--target=wasm32'\" >&2\nexit 1\n",
        { mode: 0o700 },
      );
      expectWasmError(() => buildWasmBinary(bundle.code, { clang: fakeGcc, cacheDir }), "toolchain");
    }

    // esbuild bundling fallback for wasm.ts (used under node_modules/@kw4r3n/triad-compiler) has zero typescript/unstable dependency and runs end-to-end
    const bundledWasmRt = buildSync({
      entryPoints: [wasmModPath],
      bundle: true,
      format: "esm",
      target: "es2024",
      platform: "node",
      write: false,
    });
    const bundledText = bundledWasmRt.outputFiles[0]!.text;
    expect(bundledText.includes("typescript/unstable")).toBe(false);
    const bundledFile = join(dir, "bundled_wasm_rt.mjs");
    writeFileSync(bundledFile, bundledText, "utf8");
    const bundledMod = (await import(pathToFileURL(bundledFile).href)) as {
      readonly loadWasmModule: typeof loadWasmModule;
    };
    expect(bundledMod.loadWasmModule(built2.path, bundle2.schema).createInstance({ trap }).add!(10, 5)).toBe(115);
  }, 30_000);

  test("real --max-memory linear-memory exhaustion (memory.grow -> -1), mid-compound-return OOM cleanup & memory.grow detachment, and stolen nested OwnedStruct accessor rejection", () => {
    const dir = makeTempDir("triad-wasm-maxmem-");
    const tsFile = join(dir, "oom_and_ro.ts");
    writeFileSync(
      tsFile,
      `
import { Arena, OwnedStruct, Pool, Vec, type Alloc, type Arena as ArenaT, type Pool as PoolT, type i32, type usize } from "@kw4r3n/triad-core";

export function makeVec(alloc: Alloc, n: usize): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, n, 42);
}
export function pushMany(v: Vec<i32>, extra: usize): Vec<i32> {
  "use owned";
  for (let i: usize = 0; i < extra; i += 1) v.push(99);
  return v;
}
export function makePairOwned(alloc: Alloc, n1: usize, n2: usize): OwnedStruct<{ a: Vec<i32>; b: Vec<i32> }> {
  "use owned";
  return OwnedStruct.create({ a: Vec.filled<i32>(alloc, n1, 1), b: Vec.filled<i32>(alloc, n2, 2) });
}
export function makePool(alloc: Alloc, cap: usize): PoolT<i32> { "use owned"; return Pool.create<i32>(alloc, cap); }
export function makeArena(alloc: Alloc, bytes: usize): ArenaT { "use owned"; return Arena.create(alloc, bytes); }
export function makeOuterMut(): OwnedStruct<{ inner: OwnedStruct<{ x: i32 }> }> {
  "use owned";
  return OwnedStruct.create({ inner: OwnedStruct.create<{ x: i32 }>({ x: 1 }) });
}
export function makeOuterRoInner(): OwnedStruct<{ inner: OwnedStruct<{ readonly x: i32 }> }> {
  "use owned";
  return OwnedStruct.create({ inner: OwnedStruct.create<{ readonly x: i32 }>({ x: 2 }) });
}
export function makeRoInner(): OwnedStruct<{ readonly x: i32 }> {
  "use owned";
  return OwnedStruct.create<{ readonly x: i32 }>({ x: 42 });
}
export function makeDeepMut(): OwnedStruct<{ readonly a: OwnedStruct<{ inner: OwnedStruct<{ x: i32 }> }> }> {
  "use owned";
  return OwnedStruct.create({ a: OwnedStruct.create({ inner: OwnedStruct.create<{ x: i32 }>({ x: 10 }) }) });
}
export function makeDeepRo(): OwnedStruct<{ readonly a: OwnedStruct<{ inner: OwnedStruct<{ readonly x: i32 }> }> }> {
  "use owned";
  return OwnedStruct.create({ a: OwnedStruct.create({ inner: OwnedStruct.create<{ readonly x: i32 }>({ x: 20 }) }) });
}
`,
    );

    const { diagnostics, ir } = lowerFileToIr(tsFile);
    expect(diagnostics).toEqual([]);
    const bundle = emitWasmBundle(ir!);
    const srcPath = join(dir, "maxmem.c");
    const objPath = join(dir, "maxmem.o");
    const wasmPath = join(dir, "maxmem.wasm");
    writeFileSync(srcPath, bundle.code);
    const { clang: wasmClang, wasmLd } = resolveTestWasmTools();
    execFileSync(wasmClang, [...WASM_CFLAGS, "-c", srcPath, "-o", objPath], { stdio: "pipe" });
    // 2 MiB max linear memory (1 MiB stack + ~1 MiB heap) exercises genuine memory.grow() == -1!
    execFileSync(wasmLd, [...WASM_LDFLAGS, "--max-memory=2097152", objPath, "-o", wasmPath], {
      stdio: "pipe",
    });

    const inst = loadWasmModule(wasmPath, bundle.schema).createInstance({ trap });
    const alloc = createHostAlloc();

    // 1. Real memory.grow failure on Vec, OwnedStruct 2nd field, Pool, Arena, strict push, host push, and heap packing
    expectTrapCode(() => inst.makeVec!(alloc, 400000), "T006");
    expectTrapCode(() => inst.makePairOwned!(alloc, 100000, 200000), "T006");
    expectTrapCode(() => inst.makePool!(alloc, 200000), "T006");
    expectTrapCode(() => inst.makeArena!(alloc, 1500000), "T006");
    expect(inst.triad_live_allocs!()).toBe(0);
    expect(inst.triad_live_managed_handles!()).toBe(0);

    const vMove = inst.makeVec!(alloc, 100000) as Vec<number>;
    expectTrapCode(() => inst.pushMany!(vMove, 300000), "T006");
    expect(inst.triad_live_allocs!()).toBe(0);
    expect(inst.triad_live_managed_handles!()).toBe(0);

    const vHost = inst.makeVec!(alloc, 150000) as Vec<number>;
    expectTrapCode(() => {
      for (let i = 0; i < 200000; i++) vHost.push(i);
    }, "T006");
    vHost.dispose();
    expect(inst.triad_live_allocs!()).toBe(0);

    const chunks: Vec<number>[] = [];
    let sz = 16000;
    while (sz >= 16) {
      try {
        chunks.push(inst.makeVec!(alloc, sz) as Vec<number>);
      } catch (e) {
        expect(e).toBeInstanceOf(Trap);
        expect((e as Trap).code).toBe("T006");
        sz = Math.floor(sz / 2);
      }
    }
    for (const n of [1, 2, 4, 8, 16, 32]) {
      try {
        chunks.push(inst.makeVec!(alloc, n) as Vec<number>);
      } catch (e) {
        expect(e).toBeInstanceOf(Trap);
        expect((e as Trap).code).toBe("T006");
      }
    }
    expect(inst.triad_live_allocs!() - inst.triad_live_managed_handles!()).toBe(0);
    for (const c of chunks) c.dispose();
    expect(inst.triad_live_allocs!()).toBe(0);
    expect(inst.triad_live_managed_handles!()).toBe(0);

    // 2. Stolen covariant setter & 3-level stolen getter on nested OwnedStruct rejected with TypeError
    const outerMut = inst.makeOuterMut!() as OwnedStruct<{ inner: OwnedStruct<{ x: number }> }>;
    const outerRo = inst.makeOuterRoInner!() as OwnedStruct<{ inner: OwnedStruct<{ readonly x: number }> }>;
    const roInner = inst.makeRoInner!() as OwnedStruct<{ readonly x: number }>;
    const stolenSet = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(outerRo), "inner")!.set!;
    expect(() => stolenSet.call(outerMut, roInner)).toThrow(TypeError);
    const deepMut = inst.makeDeepMut!() as OwnedStruct<{ readonly a: OwnedStruct<{ inner: OwnedStruct<{ x: number }> }> }>;
    const deepRo = inst.makeDeepRo!() as OwnedStruct<{ readonly a: OwnedStruct<{ inner: OwnedStruct<{ readonly x: number }> }> }>;
    const stolenGet = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(deepRo), "a")!.get!;
    expect(() => stolenGet.call(deepMut)).toThrow(TypeError);
    outerMut.dispose();
    outerRo.dispose();
    roInner.dispose();
    deepMut.dispose();
    deepRo.dispose();

    // 3. Synthetic multi-field owned compound return: exercises readWasmValue mid-return memory.grow & partial-transfer OOM drop
    const vecI32 = vecT(numT("i32"));
    const pairTy = recordT(
      [
        { name: "a", type: vecI32, readonly: true },
        { name: "b", type: vecI32, readonly: true },
        { name: "c", type: vecI32, readonly: true },
        { name: "tail", type: numT("i64"), readonly: true },
      ],
      false,
    );
    const pos = { line: 1, col: 1 };
    const nSlot = { id: 0, name: "n", ty: numT("usize"), isParam: true };
    const synthIr: IrModule = {
      fns: [
        {
          name: "makeCompound",
          sourceName: "makeCompound",
          file: "synthetic.ts",
          layer: "strict",
          params: [nSlot],
          ret: pairTy,
          slots: [nSlot],
          ownedSlots: [],
          ensures: [],
          body: [
            {
              k: "return",
              value: {
                k: "recordLit",
                ty: pairTy,
                fields: [
                  {
                    name: "a",
                    value: {
                      k: "vecFilled",
                      ty: vecI32,
                      len: { k: "var", slot: 0, ty: numT("usize") },
                      value: { k: "lit", value: 11, ty: numT("i32") },
                      pos,
                    },
                  },
                  {
                    name: "b",
                    value: {
                      k: "vecFilled",
                      ty: vecI32,
                      len: { k: "lit", value: 4, ty: numT("usize") },
                      value: { k: "lit", value: 22, ty: numT("i32") },
                      pos,
                    },
                  },
                  {
                    name: "c",
                    value: {
                      k: "vecFilled",
                      ty: vecI32,
                      len: { k: "lit", value: 4, ty: numT("usize") },
                      value: { k: "lit", value: 33, ty: numT("i32") },
                      pos,
                    },
                  },
                  { name: "tail", value: { k: "lit", value: 9876543210123n, ty: numT("i64") } },
                ],
              },
              drops: [],
            },
          ],
        },
        {
          name: "makePad",
          sourceName: "makePad",
          file: "synthetic.ts",
          layer: "strict",
          params: [nSlot],
          ret: vecI32,
          slots: [nSlot],
          ownedSlots: [],
          ensures: [],
          body: [
            {
              k: "return",
              value: {
                k: "vecFilled",
                ty: vecI32,
                len: { k: "var", slot: 0, ty: numT("usize") },
                value: { k: "lit", value: 1, ty: numT("i32") },
                pos,
              },
              drops: [],
            },
          ],
        },
      ],
      fileExports: new Map(),
      irNameByKey: new Map(),
    };

    const synthBundle = emitWasmBundle(synthIr);
    const sSrc = join(dir, "synth.c");
    const sObj = join(dir, "synth.o");
    const sWasm = join(dir, "synth.wasm");
    writeFileSync(sSrc, synthBundle.code);
    execFileSync(wasmClang, [...WASM_CFLAGS, "-c", sSrc, "-o", sObj], { stdio: "pipe" });
    execFileSync(wasmLd, [...WASM_LDFLAGS, "--max-memory=2097152", sObj, "-o", sWasm], {
      stdio: "pipe",
    });
    const sInst = loadWasmModule(sWasm, synthBundle.schema).createInstance({ trap });

    // Trigger page growth right around 64 KiB boundaries during readWasmValue!
    for (const fillLen of [4, 16300, 16360, 16372, 16376]) {
      const rec = sInst.makeCompound!(fillLen) as { a: Vec<number>; b: Vec<number>; c: Vec<number>; tail: bigint };
      expect(rec.a.length).toBe(fillLen);
      expect(rec.b.get(0)).toBe(22);
      expect(rec.c.get(0)).toBe(33);
      expect(rec.tail).toBe(9876543210123n);
      rec.a.dispose();
      rec.b.dispose();
      rec.c.dispose();
    }
    expect(sInst.triad_live_allocs!()).toBe(0);

    // Pack heap tightly so makeCompound hits OOM mid-return (either in strict or wrapRootHandle) and drops un-transferred fields!
    const pads: Vec<number>[] = [];
    let padSz = 16000;
    while (padSz >= 4) {
      try {
        pads.push(sInst.makePad!(padSz) as Vec<number>);
      } catch {
        padSz = Math.floor(padSz / 2);
      }
    }
    // Free just enough small pads to probe partial-transfer OOM boundaries cleanly
    for (let k = 0; k < Math.min(pads.length, 4); k++) {
      pads.pop()!.dispose();
      try {
        const rec = sInst.makeCompound!(4) as { a: Vec<number>; b: Vec<number>; c: Vec<number> };
        rec.a.dispose();
        rec.b.dispose();
        rec.c.dispose();
      } catch (e) {
        expect(e).toBeInstanceOf(Trap);
        expect((e as Trap).code).toBe("T006");
      }
      expect(sInst.triad_live_allocs!() - sInst.triad_live_managed_handles!()).toBe(0);
    }
    for (const p of pads) p.dispose();
    expect(sInst.triad_live_allocs!() - sInst.triad_live_managed_handles!()).toBe(0);
  }, 30_000);

  test("wasm-runtime.ts is zero-Node/Browser/AudioWorklet-ready, emit-managed.ts is isolated, and compiler/src has zero circular deps", async () => {
    const dir = makeTempDir("triad-arch-invariants-");
    const srcDir = join(ROOT, "packages/compiler/src");

    // 1. esbuild bundle of wasm-runtime.ts under platform="browser" and platform="neutral" has zero node:* / typescript/unstable / Buffer.
    const wasmRtSrc = join(srcDir, "wasm-runtime.ts");
    for (const platform of ["browser", "neutral"] as const) {
      const res = buildSync({
        entryPoints: [wasmRtSrc],
        bundle: true,
        format: "esm",
        target: "es2024",
        platform,
        write: false,
      });
      const text = res.outputFiles[0]!.text;
      expect(text).not.toMatch(/["']node:/);
      expect(text).not.toContain("typescript/unstable");
      expect(text).not.toMatch(/\bBuffer\b/);
    }

    // 2. End-to-end execution of bundled wasm-runtime.mjs (Uint8Array, ArrayBuffer, and AudioWorklet TextDecoder-free trap decode).
    const tsFile = join(dir, "rt_smoke.ts");
    writeFileSync(
      tsFile,
      `
import { Vec, panic, type Alloc, type i32, type usize } from "@kw4r3n/triad-core";
export function makeSum(alloc: Alloc, n: usize, v: i32): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, n, v);
}
export function boomUtf8(): i32 {
  "use rt";
  panic("日本語🔥trap");
}
`,
    );
    const ir = lowerFileToIr(tsFile).ir!;
    const { bytes, schema } = compileStrictWasm(dir, "rt_smoke", ir);
    const bundled = buildSync({
      entryPoints: [wasmRtSrc],
      bundle: true,
      format: "esm",
      target: "es2024",
      platform: "browser",
      write: false,
    }).outputFiles[0]!.text;
    const bundledPath = join(dir, "wasm_runtime_browser.mjs");
    writeFileSync(bundledPath, bundled, "utf8");

    const rtMod = (await import(pathToFileURL(bundledPath).href)) as {
      readonly createWasmAddon: (
        src: ArrayBuffer | ArrayBufferView,
        s: typeof schema,
      ) => {
        createInstance(opts?: { readonly trap?: typeof trap }): Record<string, (...args: unknown[]) => unknown>;
      };
      readonly instantiateWasmModule: (
        src: ArrayBuffer | ArrayBufferView,
        s: typeof schema,
        opts?: { readonly trap?: typeof trap },
      ) => Record<string, (...args: unknown[]) => unknown>;
    };
    const rawU8 = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const rawAb = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const padded = new ArrayBuffer(bytes.byteLength + 17);
    new Uint8Array(padded, 13, bytes.byteLength).set(rawU8);
    const subU8 = new Uint8Array(padded, 13, bytes.byteLength);
    const subDv = new DataView(padded, 13, bytes.byteLength);
    for (const src of [rawU8, rawAb, subU8, subDv]) {
      const inst = rtMod.instantiateWasmModule(src, schema, { trap });
      const v = inst.makeSum!(createHostAlloc(), 3, 7) as Vec<number>;
      expect(v.length).toBe(3);
      expect(v.get(2)).toBe(7);
      const vProto = Object.getPrototypeOf(v) as Record<string, { name?: string }>;
      expect(vProto.get?.name).toBe("get");
      expect(vProto.set?.name).toBe("set");
      expect(vProto.push?.name).toBe("push");
      expect(vProto.pop?.name).toBe("pop");
      expect(vProto.clear?.name).toBe("clear");
      expect(vProto.borrowSlice?.name).toBe("borrowSlice");
      v.dispose();
      expect(inst.triad_live_allocs!()).toBe(0);
      const t = expectTrapCode(() => inst.boomUtf8!(), "T006");
      expect(t.message).toContain("日本語🔥trap");
    }
    expect(() => rtMod.instantiateWasmModule(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0xff]), schema)).toThrow();

    // Verify wasm-runtime.ts typechecks cleanly under pure ES2024 with zero @types/node or DOM lib.
    const rtTsconfig = join(dir, "tsconfig.wasm-rt.json");
    writeFileSync(
      rtTsconfig,
      JSON.stringify({
        compilerOptions: {
          target: "ES2024",
          lib: ["ES2024", "ESNext.Disposable"],
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noUncheckedIndexedAccess: true,
          allowImportingTsExtensions: true,
          verbatimModuleSyntax: true,
          noEmit: true,
          skipLibCheck: true,
          types: [],
        },
        files: [wasmRtSrc],
      }),
    );
    execFileSync(process.execPath, [join(ROOT, "node_modules/typescript/bin/tsc"), "-p", rtTsconfig], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

    // Verify createWasmAddon from browser bundle preserves per-addon cross-instance T008 detection and throwing trap getter.
    const browserAddon = rtMod.createWasmAddon(rawU8, schema);
    expect(() =>
      browserAddon.createInstance({
        get trap(): typeof trap {
          throw new Error("browser-trap-getter");
        },
      }),
    ).toThrow("browser-trap-getter");
    const bi1 = browserAddon.createInstance({ trap });
    const bi2 = browserAddon.createInstance({ trap });
    const bv1 = bi1.makeSum!(createHostAlloc(), 2, 5) as Vec<number>;
    expectTrapCode(() => bi2.triad_check_slice_overlap!(bv1, bv1), "T008");
    bv1.dispose();
    expect(bi1.triad_live_allocs!()).toBe(0);

    // Exercise the pure-JS UTF-8 fallback when TextDecoder is absent (AudioWorkletGlobalScope):
    // valid 1/2/3/4-byte sequences decode cleanly, and out-of-range/truncated bytes yield U+FFFD without throwing.
    const badUtf8Bytes = new Uint8Array([0xc3, 0xa9, 0x41, 0xf4, 0x9f, 0x80, 0x80, 0xe2, 0x82]);
    const badUtf8Expected = "éA\uFFFD\uFFFD\uFFFD";
    const badBundle = emitWasmBundle(ir);
    const badC = badBundle.code.replace(
      cStringLiteral("日本語🔥trap"),
      `"${Array.from(badUtf8Bytes, (b) => `\\${b.toString(8).padStart(3, "0")}`).join("")}"`,
    );
    expect(badC).not.toBe(badBundle.code);
    const badBuilt = buildWasmBinary(badC, { cacheDir: dir });
    const badWasmU8 = new Uint8Array(readFileSync(badBuilt.path));

    const workerRes = await new Promise<{ trapMsg: string; trapCode: string; badMsg: string }>((resP, rejP) => {
      const w = new Worker(
        `
        import { parentPort, workerData } from "node:worker_threads";
        delete globalThis.TextDecoder;
        const { instantiateWasmModule } = await import(workerData.rtUrl);
        const inst = instantiateWasmModule(workerData.bytes, workerData.schema);
        let trapMsg = "", trapCode = "", badMsg = "";
        try {
          inst.boomUtf8();
        } catch (e) {
          trapMsg = e.message;
          trapCode = e.code;
        }
        const badInst = instantiateWasmModule(workerData.badBytes, workerData.schema);
        try {
          badInst.boomUtf8();
        } catch (e) {
          badMsg = e.message;
        }
        parentPort.postMessage({ trapMsg, trapCode, badMsg });
        `,
        {
          eval: true,
          workerData: {
            rtUrl: pathToFileURL(bundledPath).href,
            bytes: rawU8,
            badBytes: badWasmU8,
            schema,
          },
        },
      );
      w.once("message", resP);
      w.once("error", rejP);
    });
    expect(workerRes.trapCode).toBe("T006");
    expect(workerRes.trapMsg).toContain("日本語🔥trap");
    expect(workerRes.badMsg).toContain(badUtf8Expected);

    // 2b. Verify corrupt cached .wasm fails with WASM_COMPILE_ERROR (exit 70), not INTERNAL,
    //     and verify test-runner.ts works from node_modules/@kw4r3n/triad-compiler (.ts bundling + compiled .js/.mjs fallback).
    const corruptCacheHome = join(dir, "corrupt-xdg");
    const corruptWasmCache = join(corruptCacheHome, "triad-wasm");
    mkdirSync(corruptWasmCache, { recursive: true, mode: 0o700 });
    const cliTestTs = join(dir, "cli_corrupt.ts");
    writeFileSync(
      cliTestTs,
      `
import { test, type i32 } from "@kw4r3n/triad-core";
export function add(a: i32, b: i32): i32 { "use rt"; return a + b; }
test("add", (t) => { t.eq(add(2, 3), 5); });
`,
    );
    const cliIr = lowerFileToIr(cliTestTs).ir!;
    const cliBuilt = buildWasmBinary(emitWasmBundle(cliIr).code, { cacheDir: corruptWasmCache });
    writeFileSync(cliBuilt.path, new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0xff]));
    const prevXdg = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = corruptCacheHome;
    try {
      const cliRes = await runCli(["test", "--backend=wasm", "--json", cliTestTs]);
      expect(cliRes.code).toBe(70);
      const errJson = JSON.parse(cliRes.stderr.trim()) as { kind: string; code: string; message: string };
      expect(errJson.kind).toBe("error");
      expect(errJson.code).toBe("WASM_COMPILE_ERROR");
      expect(errJson.message).toContain("Wasm backend:");
    } finally {
      if (prevXdg === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevXdg;
    }

    const nmRoot = join(dir, "nm_app");
    const nmTriad = join(nmRoot, "node_modules", "@kw4r3n");
    mkdirSync(nmTriad, { recursive: true });
    cpSync(join(ROOT, "packages/core"), join(nmTriad, "triad-core"), { recursive: true });
    cpSync(join(ROOT, "packages/compiler/src"), join(nmTriad, "triad-compiler/src"), { recursive: true });
    writeFileSync(
      join(nmTriad, "triad-compiler/package.json"),
      JSON.stringify({ name: "@kw4r3n/triad-compiler", type: "module" }),
    );
    symlinkSync(
      join(ROOT, "packages/compiler/node_modules/typescript"),
      join(nmRoot, "node_modules/typescript"),
    );
    symlinkSync(
      join(ROOT, "packages/compiler/node_modules/esbuild"),
      join(nmRoot, "node_modules/esbuild"),
    );
    const nmAppFile = join(nmRoot, "app.ts");
    writeFileSync(
      nmAppFile,
      `
import { test, Vec, type Alloc, type i32, type usize } from "@kw4r3n/triad-core";
export function sumVec(alloc: Alloc): i32 {
  "use owned";
  const v = Vec.filled<i32>(alloc, 3, 4);
  let acc: i32 = 0;
  for (let i: usize = 0; i < v.length; i += 1) acc += v.get(i);
  return acc;
}
test("nm-sum", (t) => { t.eq(sumVec(t.alloc()), 12); });
`,
    );
    const nmCacheDir = join(dir, "nm-cache");
    mkdirSync(nmCacheDir, { mode: 0o700 });

    // (a) Compiled runner living inside node_modules/@kw4r3n/triad-compiler/src/ next to wasm-runtime.ts -> triggers isInsideNodeModules(wasmRtPath) esbuild bundling.
    const nmSrcRunner = join(nmTriad, "triad-compiler/src/run_entry.mjs");
    buildSync({
      entryPoints: [join(nmTriad, "triad-compiler/src/test-runner.ts")],
      bundle: true,
      format: "esm",
      platform: "node",
      target: "es2024",
      packages: "external",
      outfile: nmSrcRunner,
    });
    // Build @kw4r3n/triad-core dist/index.js & dist/internal.js so Node can import them from inside node_modules.
    mkdirSync(join(nmTriad, "triad-core/dist"), { recursive: true });
    buildSync({
      entryPoints: [join(nmTriad, "triad-core/src/index.ts")],
      bundle: true,
      format: "esm",
      platform: "node",
      target: "es2024",
      outfile: join(nmTriad, "triad-core/dist/index.js"),
    });
    buildSync({
      entryPoints: [join(nmTriad, "triad-core/src/internal.ts")],
      bundle: true,
      format: "esm",
      platform: "node",
      target: "es2024",
      outfile: join(nmTriad, "triad-core/dist/internal.js"),
    });
    buildSync({
      entryPoints: [join(nmTriad, "triad-core/src/internal-native-build.ts")],
      bundle: true,
      format: "esm",
      platform: "node",
      target: "es2024",
      outfile: join(nmTriad, "triad-core/dist/internal-native-build.js"),
    });
    writeFileSync(
      join(nmTriad, "triad-core/package.json"),
      JSON.stringify({
        name: "@kw4r3n/triad-core",
        type: "module",
        exports: {
          ".": { types: "./src/index.ts", import: "./dist/index.js", default: "./dist/index.js" },
          "./internal": {
            types: "./src/internal.ts",
            import: "./dist/internal.js",
            default: "./dist/internal.js",
          },
          "./internal/native-build": {
            types: "./src/internal-native-build.ts",
            import: "./dist/internal-native-build.js",
            default: "./dist/internal-native-build.js",
          },
        },
      }),
    );
    const nmSrcOut = JSON.parse(
      execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import { runTestFile } from ${JSON.stringify(pathToFileURL(nmSrcRunner).href)};
          const w = await runTestFile(${JSON.stringify(nmAppFile)}, { backend: "wasm", wasmOptions: { cacheDir: ${JSON.stringify(nmCacheDir)} } });
          const b = process.platform === "win32"
            ? w
            : await runTestFile(${JSON.stringify(nmAppFile)}, { backend: "both", wasmOptions: { cacheDir: ${JSON.stringify(nmCacheDir)} }, nativeOptions: { cacheDir: ${JSON.stringify(nmCacheDir)} } });
          console.log(JSON.stringify({ w: w.results, b: b.results }));
          `,
        ],
        { encoding: "utf8" },
      ),
    ) as { w: { ok: boolean }[]; b: { ok: boolean }[] };
    expect(nmSrcOut.w.every((r) => r.ok) && nmSrcOut.w.length === 1).toBe(true);
    expect(nmSrcOut.b.every((r) => r.ok) && nmSrcOut.b.length === 1).toBe(true);

    // (b) Compiled dist/ layout with test-runner.js + wasm-runtime.js and test-runner.mjs + wasm-runtime.mjs (no .ts wasm-runtime).
    const nmDist = join(nmTriad, "triad-compiler/dist");
    mkdirSync(nmDist, { recursive: true });
    buildSync({
      entryPoints: [join(srcDir, "test-runner.ts")],
      bundle: true,
      format: "esm",
      platform: "node",
      target: "es2024",
      packages: "external",
      outfile: join(nmDist, "test-runner.js"),
    });
    buildSync({
      entryPoints: [wasmRtSrc],
      bundle: true,
      format: "esm",
      platform: "neutral",
      target: "es2024",
      outfile: join(nmDist, "wasm-runtime.js"),
    });
    for (const ext of [".js", ".mjs"] as const) {
      if (ext === ".mjs") {
        renameSync(join(nmDist, "test-runner.js"), join(nmDist, "test-runner.mjs"));
        renameSync(join(nmDist, "wasm-runtime.js"), join(nmDist, "wasm-runtime.mjs"));
      }
      const distOut = JSON.parse(
        execFileSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `
            import { runTestFile } from ${JSON.stringify(pathToFileURL(join(nmDist, `test-runner${ext}`)).href)};
            const w = await runTestFile(${JSON.stringify(nmAppFile)}, { backend: "wasm", wasmOptions: { cacheDir: ${JSON.stringify(nmCacheDir)} } });
            console.log(JSON.stringify(w.results));
            `,
          ],
          { encoding: "utf8" },
        ),
      ) as { ok: boolean }[];
      expect(distOut.length).toBe(1);
      expect(distOut[0]!.ok).toBe(true);
    }

    // 3. Module boundary isolation checks: emit-managed.ts, build-cache.ts, and wasm-runtime*.ts.
    const importsOf = (dirPath: string, fileName: string, runtimeOnly = false): string[] => {
      const src = readFileSync(join(dirPath, fileName), "utf8");
      const specs: string[] = [];
      for (const m of src.matchAll(/^(\s*(?:import|export)\b[^"']*?)\bfrom\s+["']([^"']+)["']/gm)) {
        if (runtimeOnly && /^\s*(?:import|export)\s+type\b/.test(m[1]!)) continue;
        specs.push(m[2]!);
      }
      return specs;
    };
    const emitManagedImports = importsOf(srcDir, "emit-managed.ts");
    expect(emitManagedImports.join("\n")).not.toMatch(
      /test-runner|emit-c-|native|wasm|overlay|ir-lower|node:fs|node:module|node:os/,
    );
    const buildCacheImports = importsOf(srcDir, "build-cache.ts");
    expect(buildCacheImports.join("\n")).not.toMatch(/ts-host|typescript\/unstable/);
    for (const wasmRtFile of [
      "wasm-runtime.ts",
      "wasm-runtime-types.ts",
      "wasm-runtime-ring.ts",
      "wasm-runtime-codec.ts",
      "wasm-runtime-handles.ts",
      "wasm-runtime-transfer.ts",
    ]) {
      const imports = importsOf(srcDir, wasmRtFile);
      expect(imports.join("\n")).not.toMatch(/node:|typescript\/unstable|ts-host|native|wasm-build/);
    }

    // 4. Zero circular dependencies across all packages/compiler/src/*.ts and runtime packages/core/src/*.ts modules.
    const assertAcyclicDir = (dirPath: string, runtimeOnly = false): void => {
      const tsFiles = readdirSync(dirPath).filter((f) => f.endsWith(".ts"));
      const graph = new Map<string, string[]>();
      for (const f of tsFiles) {
        const deps = importsOf(dirPath, f, runtimeOnly)
          .filter((s) => s.startsWith("./"))
          .map((s) => s.slice(2));
        graph.set(f, deps);
      }
      const state = new Map<string, "visiting" | "done">();
      const cycles: string[] = [];
      const dfs = (u: string, stack: string[]): void => {
        state.set(u, "visiting");
        stack.push(u);
        for (const v of graph.get(u) ?? []) {
          if (state.get(v) === "visiting") {
            cycles.push([...stack.slice(stack.indexOf(v)), v].join(" -> "));
          } else if (!state.has(v) && graph.has(v)) {
            dfs(v, stack);
          }
        }
        stack.pop();
        state.set(u, "done");
      };
      for (const f of tsFiles) {
        if (!state.has(f)) dfs(f, []);
      }
      expect(cycles).toEqual([]);
    };
    assertAcyclicDir(srcDir);
    assertAcyclicDir(join(ROOT, "packages/core/src"), true);
  }, 30_000);

  test("Phase 3 Wasm speedups: in-place triad_realloc (tail + adjacent coalesce), word-loop memcpy/memmove/memset, direct thunks, shared scratch reentrancy, and cross-realm RtAudioBox scratchView cache", () => {
    const dir = makeTempDir("triad-p3-wasm-perf-");

    // 1. Direct unit test of triad_wasm.h in-place triad_realloc (tail + adjacent coalesce + split) & word-loop memcpy/memmove/memset
    const wasmHeaderSrc = readFileSync(join(ROOT, "packages/compiler/src/c/triad_wasm.h"), "utf8");
    const preamble = wasmHeaderSrc.split("/* @TRIAD_WASM_EXPORTS@ */")[0]!;
    const memTestC = `
${preamble}
TRIAD_EXP(t_malloc) uint32_t t_malloc(uint32_t n) { return (uint32_t)(uintptr_t)triad_malloc(n); }
TRIAD_EXP(t_realloc) uint32_t t_realloc(uint32_t p, uint32_t n) { return (uint32_t)(uintptr_t)triad_realloc((void *)(uintptr_t)p, n); }
TRIAD_EXP(t_free) void t_free(uint32_t p) { triad_free((void *)(uintptr_t)p); }
TRIAD_EXP(t_memcpy) void t_memcpy(uint32_t d, uint32_t s, uint32_t n) { (void)memcpy((void *)(uintptr_t)d, (const void *)(uintptr_t)s, n); }
TRIAD_EXP(t_memmove) void t_memmove(uint32_t d, uint32_t s, uint32_t n) { (void)memmove((void *)(uintptr_t)d, (const void *)(uintptr_t)s, n); }
TRIAD_EXP(t_memset) void t_memset(uint32_t d, int32_t c, uint32_t n) { (void)memset((void *)(uintptr_t)d, c, n); }
`;
    const memCPath = join(dir, "mem_ops.c");
    const memOPath = join(dir, "mem_ops.o");
    const memWPath = join(dir, "mem_ops.wasm");
    writeFileSync(memCPath, memTestC);
    const { clang: wasmClang, wasmLd } = resolveTestWasmTools();
    execFileSync(wasmClang, [...STRICT_WASM_CFLAGS, "-c", memCPath, "-o", memOPath], { stdio: "pipe" });
    execFileSync(wasmLd, [...WASM_LDFLAGS, memOPath, "-o", memWPath], { stdio: "pipe" });
    const WasmNs = (
      globalThis as unknown as {
        WebAssembly: {
          Module: new (b: Uint8Array) => unknown;
          Instance: new (
            m: unknown,
            imp: Record<string, Record<string, unknown>>,
          ) => {
            exports: {
              memory: { buffer: ArrayBuffer };
              t_malloc: (n: number) => number;
              t_realloc: (p: number, n: number) => number;
              t_free: (p: number) => void;
              t_memcpy: (d: number, s: number, n: number) => void;
              t_memmove: (d: number, s: number, n: number) => void;
              t_memset: (d: number, c: number, n: number) => void;
            };
          };
        };
      }
    ).WebAssembly;
    const rawInst = new WasmNs.Instance(new WasmNs.Module(readFileSync(memWPath)), {
      env: {
        triad_fmod: (a: number, b: number) => a % b,
        triad_ring_create: () => 0,
        triad_ring_push: () => 0,
        triad_ring_pop: () => 0,
        triad_ring_drop: () => {},
      },
    });
    const ex = rawInst.exports;
    const u8 = (): Uint8Array => new Uint8Array(ex.memory.buffer);

    // 1a. Tail block expands in-place across multiple sizes including Wasm memory.grow!
    const basePtr = ex.t_malloc(32) >>> 0;
    for (let i = 0; i < 32; i++) u8()[basePtr + i] = (i * 7 + 3) & 0xff;
    const grown1 = ex.t_realloc(basePtr, 128) >>> 0;
    expect(grown1).toBe(basePtr);
    const grown2 = ex.t_realloc(grown1, 131072) >>> 0; // crosses 64 KiB page boundary
    expect(grown2).toBe(basePtr);
    for (let i = 0; i < 32; i++) expect(u8()[grown2 + i]).toBe((i * 7 + 3) & 0xff);
    ex.t_free(grown2);

    // 1b. Adjacent free-block coalescing in triad_realloc (with split remainder) + pinned tail intact
    const blkA = ex.t_malloc(32) >>> 0;
    const blkB = ex.t_malloc(256) >>> 0;
    const blkC = ex.t_malloc(32) >>> 0;
    for (let i = 0; i < 32; i++) {
      u8()[blkA + i] = 0xa0 + i;
      u8()[blkC + i] = 0xc0 + i;
    }
    ex.t_free(blkB);
    // Grow blkA from 32 -> 128: coalesces with freed blkB in-place and splits remainder back to free list
    const blkA2 = ex.t_realloc(blkA, 128) >>> 0;
    expect(blkA2).toBe(blkA);
    for (let i = 0; i < 32; i++) {
      expect(u8()[blkA2 + i]).toBe(0xa0 + i);
      expect(u8()[blkC + i]).toBe(0xc0 + i);
    }
    // Allocate a block from the split remainder and verify it doesn't overlap blkA2 or blkC
    const blkRem = ex.t_malloc(64) >>> 0;
    expect(blkRem).toBeGreaterThanOrEqual(blkA2 + 128);
    expect(blkRem + 64).toBeLessThanOrEqual(blkC - 16);
    ex.t_free(blkRem);
    ex.t_free(blkA2);
    ex.t_free(blkC);
    // Full heap retraction back to basePtr
    const probe = ex.t_malloc(16) >>> 0;
    expect(probe).toBe(basePtr);
    ex.t_free(probe);

    // 1c. Word-loop memset, memcpy, and overlapping memmove (forward & backward, aligned & unaligned)
    const scratch = ex.t_malloc(256) >>> 0;
    for (const off of [0, 1, 3, 7, 8]) {
      for (const len of [0, 1, 7, 8, 9, 15, 16, 17, 31, 32, 63]) {
        u8().fill(0xee, scratch, scratch + 128);
        ex.t_memset(scratch + off, 0x5a, len);
        for (let i = 0; i < 128; i++) {
          expect(u8()[scratch + i]).toBe(i >= off && i < off + len ? 0x5a : 0xee);
        }
      }
    }
    for (const dstOff of [0, 1, 5, 8]) {
      for (const srcOff of [0, 1, 5, 8]) {
        for (const len of [0, 1, 7, 8, 15, 24, 37]) {
          const srcBase = scratch + 128 + srcOff;
          const dstBase = scratch + dstOff;
          u8().fill(0xcc, scratch, scratch + 128);
          for (let i = 0; i < len; i++) u8()[srcBase + i] = (i * 19 + 11) & 0xff;
          ex.t_memcpy(dstBase, srcBase, len);
          for (let i = 0; i < 128; i++) {
            const want = i >= dstOff && i < dstOff + len ? ((i - dstOff) * 19 + 11) & 0xff : 0xcc;
            expect(u8()[scratch + i]).toBe(want);
          }
        }
      }
    }
    // Overlapping memmove: both d < s (shift left) and d > s (shift right), aligned deltas (8, 16) and unaligned deltas (1, 3, 9)
    for (const delta of [-16, -9, -8, -3, -1, 0, 1, 3, 8, 9, 16]) {
      for (const start of [24, 25, 29]) {
        for (const len of [0, 1, 7, 8, 15, 16, 25, 40]) {
          const ref = new Uint8Array(128);
          for (let i = 0; i < 128; i++) ref[i] = (i * 31 + 5) & 0xff;
          u8().set(ref, scratch);
          const dstOff = start + delta;
          ref.copyWithin(dstOff, start, start + len);
          ex.t_memmove(scratch + dstOff, scratch + start, len);
          for (let i = 0; i < 128; i++) {
            expect(u8()[scratch + i]).toBe(ref[i]);
          }
        }
      }
    }
    ex.t_free(scratch);

    // 2. Direct Wasm thunks + shared scratch reentrancy + cross-realm RtAudioBox scratchView cache
    const tsFile = join(dir, "direct_and_rt.ts");
    writeFileSync(
      tsFile,
      `
import {
  Vec,
  f32,
  f64,
  i8,
  i16,
  i32,
  i64,
  panic,
  rtAudioKernel,
  u8,
  u16,
  u32,
  u64,
  usize,
  type Alloc,
  type Mut,
  type Ref,
  type Slice,
} from "@kw4r3n/triad-core";

export function constU32Max(): u32 { "use rt"; return u32(0xFFFFFFFF); }
export function constU64Max(): u64 { "use rt"; return u64(18446744073709551615n); }
export function addScalars(a: i8, b: i16, c: i32, d: boolean): i32 {
  "use rt";
  return d ? i32(i32(a) + i32(b) + c) : i32(c - i32(a));
}
export function mix5(a: u8, b: u16, c: u32, d: i64, e: f64): f64 {
  "use rt";
  return f64(u32(a) + u32(b)) + f64(c) + f64(d) + e;
}
export function echoU64(x: u64): u64 { "use rt"; return x; }
export function isNeg(x: i32): boolean { "use rt"; return x < 0; }
export function allocAndSum(alloc: Alloc, n: usize): i32 {
  "use owned";
  const v = Vec.filled<i32>(alloc, n, 3);
  let s: i32 = 0;
  for (let i: usize = 0; i < v.length; i += 1) s += v.get(i);
  return s;
}
export function makeI32Vec(alloc: Alloc, n: usize, fill: i32): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, n, fill);
}
export function sumSlice(s: Ref<Slice<i32>>): i32 {
  "use rt";
  let acc: i32 = 0;
  for (let i: usize = 0; i < s.length; i += 1) acc += s.get(i);
  return acc;
}
export function addSlices(dst: Mut<Slice<i32>>, src: Ref<Slice<i32>>): void {
  "use rt";
  const n = dst.length < src.length ? dst.length : src.length;
  for (let i: usize = 0; i < n; i += 1) dst.set(i, i32(dst.get(i) + src.get(i)));
}
export function pushToVec(v: Mut<Vec<i32>>, x: i32, failAfter: boolean): void {
  "use owned";
  v.push(x);
  if (failAfter) panic("after-push-trap");
}
export function vecAndSlice(v: Mut<Vec<i32>>, s: Ref<Slice<i32>>): i32 {
  "use owned";
  v.push(i32(s.length));
  return i32(v.length);
}
export function sumPair(p: { readonly a: i32; readonly b: i32 }): i32 {
  "use rt";
  return i32(p.a + p.b);
}
export function renderGain(gain: f32, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  for (let i: usize = 0; i < out.length; i += 1) {
    out.set(i, f32(out.get(i) * gain + f32(1.0)));
  }
  void frames;
}
export const gainKernel = rtAudioKernel(renderGain);
`,
    );
    const ir = lowerFileToIr(tsFile).ir!;
    const { bytes, schema } = compileStrictWasm(dir, "direct_and_rt", ir);
    const fnByName = new Map(schema.fns.map((f) => [f.name, f]));
    // Verify direct thunk classification
    for (const directName of [
      "constU32Max",
      "constU64Max",
      "addScalars",
      "mix5",
      "echoU64",
      "isNeg",
      "allocAndSum",
      "sumSlice",
      "addSlices",
      "pushToVec",
      "vecAndSlice",
    ]) {
      expect(fnByName.get(directName)?.direct, directName).toBe(true);
    }
    expect(fnByName.get("makeI32Vec")?.direct).toBeUndefined();
    expect(fnByName.get("sumPair")?.direct).toBeUndefined();

    const addon = loadWasmModule(join(dir, "direct_and_rt.wasm"), schema);
    const inst = addon.createInstance({ trap });
    const inst2 = addon.createInstance({ trap });
    const alloc = createHostAlloc();

    // High-bit unsigned returns (must NOT sign-extend to negative)
    expect(inst.constU32Max!()).toBe(0xffffffff);
    expect(inst.constU64Max!()).toBe(18446744073709551615n);
    expect(inst.echoU64!(18446744073709551615n)).toBe(18446744073709551615n);
    expect(inst.addScalars!(-10, -20, 100, true)).toBe(70);
    expect(inst.addScalars!(-10, -20, 100, false)).toBe(110);
    expect(inst.mix5!(255, 65535, 10, -5n, 0.5)).toBe(65795.5);
    expect(inst.isNeg!(-1)).toBe(true);
    expect(inst.isNeg!(0)).toBe(false);
    expect(inst.isNeg!(-0)).toBe(false);
    expect(inst.allocAndSum!(alloc, 5)).toBe(15);

    // Direct scalar validation traps
    expectTrapCode(() => inst.addScalars!(128, 0, 0, true), "T003");
    expectTrapCode(() => inst.addScalars!(0, 0, 1.5, true), "T003");
    expectTrapCode(() => inst.addScalars!(0, 0, 0, 1 as unknown as boolean), "T003");
    expectTrapCode(() => inst.echoU64!(-1n), "T003");
    expectTrapCode(() => inst.allocAndSum!(alloc, -1), "T003");

    // Direct single-slice, 2-slice T013 overlap, Mut<Vec> epoch invalidation (even on trap!), and cross-instance T008
    const v1 = inst.makeI32Vec!(alloc, 4, 10) as Vec<number>;
    const vOther = inst2.makeI32Vec!(alloc, 4, 1) as Vec<number>;
    expect(inst.sumSlice!(v1)).toBe(40);
    expectTrapCode(() => inst.sumSlice!(vOther), "T008");
    const slAll = v1.borrowSlice(0, 4);
    const slLo = v1.borrowSlice(0, 2);
    const slHi = v1.borrowSlice(2, 4);
    expect(inst.sumSlice!(slLo)).toBe(20);
    // Disjoint 2-slice direct call succeeds
    inst.addSlices!(slHi, slLo);
    expect(v1.get(2)).toBe(20);
    expect(v1.get(3)).toBe(20);
    // Overlapping 2-slice direct call traps T013
    expectTrapCode(() => inst.addSlices!(slAll, slHi), "T013");
    // Mut<Vec> + Ref<Slice> on same Vec traps T008
    expectTrapCode(() => inst.vecAndSlice!(v1, slLo), "T008");
    // Mut<Vec> direct call invalidates borrowed slice even when Wasm traps after push
    expectTrapCode(() => inst.pushToVec!(v1, 99, true), "T006");
    expectTrapCode(() => inst.sumSlice!(slLo), "T008");
    expect(v1.length).toBe(5);
    expect(v1.get(4)).toBe(99);

    // Shared scratch reentrancy: getter on sumPair argument re-enters sumPair AND Vec.push/get (exercises scratchInUse fallback)
    let nestedSum = 0;
    const reentrantPair = {
      get a(): number {
        nestedSum = inst.sumPair!({ a: 100, b: 200 }) as number;
        v1.push(7);
        return v1.get(v1.length - 1);
      },
      b: 5,
    };
    expect(inst.sumPair!(reentrantPair)).toBe(12);
    expect(nestedSum).toBe(300);

    // RtAudioBox cross-realm Float32Array + cached scratchView across varying sizes & memory.grow
    const kernel = (
      inst[RT_KERNEL_SYMBOL] as (id: string) => {
        init: (state: unknown) => { render: (out: unknown, frames: number) => void; dispose: () => void };
      }
    )(schema.rtAudioKernels![0]!.id);
    const box = kernel.init(2.0);
    const sameRealm = new Float32Array([1, 2, 3, 4]);
    box.render(sameRealm, 4);
    expect(Array.from(sameRealm)).toEqual([3, 5, 7, 9]);
    // Smaller buffer after larger buffer (must not throw RangeError on cached scratchView!)
    const smaller = new Float32Array([10, 20]);
    box.render(smaller, 2);
    expect(Array.from(smaller)).toEqual([21, 41]);
    // Cross-realm Float32Array accepted
    const crossRealm = runInNewContext("new Float32Array([0.5, 1.5, 2.5, 3.5])") as Float32Array;
    expect(crossRealm instanceof Float32Array).toBe(false);
    box.render(crossRealm, 4);
    expect(Array.from(crossRealm)).toEqual([2, 4, 6, 8]);
    // Force memory.grow in the instance, then render again to ensure cached scratchView refreshes cleanly
    const bigGrow = inst.makeI32Vec!(alloc, 32768, 1) as Vec<number>;
    const afterGrow = new Float32Array([4, 5, 6, 7]);
    box.render(afterGrow, 4);
    expect(Array.from(afterGrow)).toEqual([9, 11, 13, 15]);
    // Forged objects and non-Float32Array TypedArrays rejected with T003
    expectTrapCode(() => box.render({ [Symbol.toStringTag]: "Float32Array", length: 4 }, 4), "T003");
    expectTrapCode(() => box.render(new Int32Array(4), 4), "T003");
    box.dispose();
    bigGrow.dispose();
    v1.dispose();
    vOther.dispose();
    expect(inst.triad_live_allocs!()).toBe(0);
    expect(inst2.triad_live_allocs!()).toBe(0);
    void bytes;
  }, 30_000);
});
