import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { buildSync } from "esbuild";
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
  NativeBuildError,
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
  pruneCacheDir,
  type IrModule,
} from "../src/index.ts";
import { numT, recordT, vecT } from "../src/strict-types.ts";
import { createTempDirFactory, expectTrapCode, REPO_ROOT as ROOT, runCli } from "./helpers.ts";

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
    execFileSync("clang", [...STRICT_WASM_CFLAGS, "-c", srcPath, "-o", objPath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    execFileSync("wasm-ld", [...WASM_LDFLAGS, objPath, "-o", wasmPath], {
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
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(WasmBuildError);
    expect(e).toBeInstanceOf(NativeBuildError);
    const err = e as WasmBuildError;
    expect(err.kind).toBe(kind);
    expect(err.exitCode).toBe(kind === "toolchain" ? 2 : 70);
    return err;
  }
  expect.unreachable(`expected WasmBuildError(${kind}) to be thrown`);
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
} from "@triad/core";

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
export function optNull(x: i32 | null): i32 | null { "use rt"; return x === null ? null : x + 2; }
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

    // T004 trap with genuine Trap instance + exact pos
    const t004 = expectTrapCode(() => inst.safeDiv!(-1, 2), "T004");
    expect(t004.pos?.file).toContain("marshal.ts");
    expect(t004.pos?.line).toBeGreaterThan(0);

    // T001 overflow on i64 BigInt
    expectTrapCode(() => inst.bigAdd!(I64_MAX, 1n), "T001");

    // T003 boundary marshaling checks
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
    expectTrapCode(() => inst.optNull!(undefined), "T003");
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

  test("32-bin allocator coalescing/splitting/reuse stress and OOM T006 without memory leak", () => {
    const dir = makeTempDir("triad-wasm-alloc-");
    const file = join(dir, "alloc_stress.ts");
    writeFileSync(
      file,
      `
import { Arena, Pool, Vec, type Alloc, type Arena as ArenaT, type f64, type i32, type usize } from "@triad/core";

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
  });

  test("full handle parity (Vec/Slice/Pool/Arena/OwnedStruct), parent-bound views, using, T008/T011/T013, NATIVE_HANDLE_SYMBOL, deepEq, and Test.eqSlice", () => {
    const dir = makeTempDir("triad-wasm-handles-");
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
`,
    );

    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    const { addon } = compileStrictWasm(dir, "handles", ir!);
    const inst = addon.createInstance({ trap });
    const inst2 = addon.createInstance({ trap });
    const alloc = createHostAlloc();

    // 1. Vec & Slice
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

    // 3. Arena (remaining, reset, dispose ONLY)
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
    cs.dispose();
    expectTrapCode(() => cs.count, "T008");
    cs.dispose();

    // 6. Result<Vec<f32>, i32>
    const rOk = inst.makeResultVec!(alloc, true) as { kind: "ok"; value: Vec<number> };
    expect(rOk.kind).toBe("ok");
    expect(rOk.value.length).toBe(3);
    rOk.value.dispose();
    expect(inst.triad_live_allocs!()).toBe(0);
    expect(inst.triad_live_managed_handles!()).toBe(0);
    expect(inst.makeResultVec!(alloc, false)).toEqual({ kind: "err", error: 404 });
  });

  test("FinalizationRegistry GC reclamation (undisposed handles, surviving child view pinning root, and instance GC)", () => {
    const dir = makeTempDir("triad-wasm-gc-");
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
    const { path: wasmPath, schema } = compileStrictWasm(dir, "gc_wasm", ir!);
    const schemaPath = join(dir, "gc_schema.json");
    writeFileSync(schemaPath, JSON.stringify(schema), "utf8");
    const wasmModPath = join(ROOT, "packages/compiler/src/wasm.ts");

    const script = `
      import { readFileSync } from "node:fs";
      import { loadWasmModule } from ${JSON.stringify(wasmModPath)};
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

      for (let k = 0; k < 5; k++) globalThis.gc();
      setTimeout(() => {
        for (let k = 0; k < 5; k++) globalThis.gc();
        // 20 temporary boxes collected; survivingView keeps its 1 root alive!
        if (survivingView.length !== 5 || inst.triad_live_allocs() !== 1 || inst.triad_live_managed_handles() !== 1) {
          throw new Error("expected 1 pinned alloc for survivingView, got allocs=" + inst.triad_live_allocs() + " handles=" + inst.triad_live_managed_handles());
        }
        survivingView = null;
        for (let k = 0; k < 5; k++) globalThis.gc();
        setTimeout(() => {
          for (let k = 0; k < 5; k++) globalThis.gc();
          if (inst.triad_live_allocs() !== 0 || inst.triad_live_managed_handles() !== 0) {
            throw new Error("expected 0 after view released, got allocs=" + inst.triad_live_allocs() + " handles=" + inst.triad_live_managed_handles());
          }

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
        }, 30);
      }, 30);
    `;

    const out = execFileSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", script], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(out.trim()).toBe("WASM_GC_FINALIZER_OK");
  });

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
} from "@triad/core";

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
export function makeNullOptVec(alloc: Alloc): Vec<I32 | null> {
  "use owned";
  const v = Vec.create<I32 | null>(alloc, 2);
  v.push(null);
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
import { Vec, type Alloc, type Ref, type f32, type usize } from "@triad/core";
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

    // 2. Exclusive Mut aliasing + T013 + cross-module isolation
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
    // Cross-instance prototype method theft within same Wasm module must throw TypeError (no linear-memory corruption!)
    const instA2 = addonA.createInstance({ trap });
    const vOtherInst = instA2.makeVec!(alloc, 4) as Vec<number>;
    expect(() => pushA.call(vOtherInst, 1)).toThrow(TypeError);
    expect(vOtherInst.length).toBe(4);
    vOtherInst.dispose();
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
    const b0 = instA.allocArena!(ar, 1) as { arenaId: number; offset: number; length: number; gen: number };
    expect(instA.readArena!(ar, b0)).toBe(7);
    expectTrapCode(
      () => instA.readArena!(ar, { __triadArenaBuf: true, arenaId: b0.arenaId, offset: 32, length: 4, gen: b0.gen }),
      "T012",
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

    // 6. JS getter reentrancy on handle methods AND 2-phase wrappers
    const v1 = instA.makePtVec!(alloc) as Vec<{ readonly x: number }>;
    expectTrapCode(() => v1.set(0, { get x() { v1.dispose(); return 9; } }), "T008");

    const v2 = instA.makePtVec!(alloc) as Vec<{ readonly x: number }>;
    v2.set(0, { get x() { for (let i = 0; i < 32; i++) v2.push({ x: i }); return 77; } });
    expect(v2.get(0)).toEqual({ x: 77 });
    expect(v2.length).toBe(34);
    v2.dispose();

    const v3 = instA.makePtVec!(alloc) as Vec<{ readonly x: number }>;
    expectTrapCode(() => v3.fill({ get x() { v3.dispose(); return 5; } }), "T008");

    const v4 = instA.makePtVec!(alloc) as Vec<{ readonly x: number }>;
    expectTrapCode(() => v4.push({ get x() { v4.dispose(); return 5; } }), "T008");

    const vs1 = instA.makePtVec!(alloc) as Vec<{ readonly x: number }>;
    const sl1 = vs1.borrowSlice(0, 2);
    expectTrapCode(() => sl1.set(0, { get x() { vs1.dispose(); return 9; } }), "T008");

    const vs2 = instA.makePtVec!(alloc) as Vec<{ readonly x: number }>;
    const sl2 = vs2.borrowSlice(0, 2);
    expectTrapCode(
      () => sl2.set(0, { get x() { vs2.clear(); vs2.push({ x: 1 }); vs2.push({ x: 2 }); return 9; } }),
      "T008",
    );
    vs2.dispose();

    const vs3 = instA.makePtVec!(alloc) as Vec<{ readonly x: number }>;
    const sl3 = vs3.borrowSlice(0, 2);
    sl3.set(1, { get x() { for (let i = 0; i < 32; i++) vs3.push({ x: i }); return 88; } });
    expect(vs3.get(1)).toEqual({ x: 88 });
    expectTrapCode(() => sl3.fill({ get x() { vs3.dispose(); return 1; } }), "T008");

    const p1 = instA.makePtPool!(alloc) as Pool<{ readonly x: number }>;
    expectTrapCode(() => p1.insert({ get x() { p1.dispose(); return 1; } }), "T008");

    for (const op of ["get", "setH", "setV", "remove", "has"] as const) {
      const p = instA.makePtPool!(alloc) as Pool<{ readonly x: number }>;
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

    const stR = instA.makePtBox!(alloc) as OwnedStruct<{ pt: { readonly x: number }; items: Vec<number>; other: Vec<number> }>;
    expectTrapCode(() => { stR.pt = { get x() { stR.dispose(); return 99; } }; }, "T008");

    const vm1 = instA.makeI32Vec!(alloc, 2) as Vec<number>;
    expectTrapCode(() => instA.takeVecAndPt!(vm1, { get x() { vm1.dispose(); return 1; } }), "T008");

    const vm2 = instA.makeI32Vec!(alloc, 2) as Vec<number>;
    expectTrapCode(() => instA.takeVecAndPt!(vm2, { get x() { instA.consumeVec!(vm2); return 1; } }), "T008");

    const vm3 = instA.makeI32Vec!(alloc, 2) as Vec<number>;
    expect(instA.takeVecAndPt!(vm3, { get x() { for (let i = 0; i < 32; i++) vm3.push(1); return 100; } })).toBe(146);
    expectTrapCode(() => vm3.length, "T008");

    const vsW = instA.makeI32Vec!(alloc, 2) as Vec<number>;
    const slW = vsW.borrowSlice(0, 2);
    expect(instA.takeSliceAndPt!(slW, { get x() { for (let i = 0; i < 32; i++) vsW.push(1); return 3; } })).toBe(10);
    expectTrapCode(() => instA.takeSliceAndPt!(slW, { get x() { vsW.dispose(); return 3; } }), "T008");

    const vrW = instA.makeI32Vec!(alloc, 2) as Vec<number>;
    expectTrapCode(() => instA.takeRefVecAndPt!(vrW, { get x() { vrW.dispose(); return 1; } }), "T008");

    const vnW = instA.makeI32Vec!(alloc, 2) as Vec<number>;
    expectTrapCode(() => instA.takeResultAndPt!({ kind: "ok", value: vnW }, { get x() { vnW.dispose(); return 1; } }), "T008");

    const vtW = instA.makeI32Vec!(alloc, 2) as Vec<number>;
    expect(() => instA.takeVecAndPt!(vtW, { get x(): number { throw new Error("getter-throw"); } })).toThrow("getter-throw");
    expect(vtW.length).toBe(2);
    vtW.dispose();

    // 7. Semantic handle compat + slice_epoch invalidation
    const vu = instA.makeU32Vec!(alloc) as Vec<number>;
    const vc = instA.makeColorVec!(alloc) as Vec<"red" | "green">;
    expect(instA.readColorSlice!(vc)).toBe("red");
    expectTrapCode(() => instA.readColorSlice!(vu), "T003");
    const su = vu.borrowSlice(0, 2);
    const sc = vc.borrowSlice(0, 2);
    expect(instA.readColorSlice!(sc)).toBe("red");
    expectTrapCode(() => instA.readColorSlice!(su), "T003");
    const colorSliceGet = Object.getPrototypeOf(sc).get as (i: number) => string;
    expect(() => colorSliceGet.call(su, 0)).toThrow(TypeError);
    vu.dispose();
    vc.dispose();

    const vn = instA.makeNullOptVec!(alloc) as Vec<number | null>;
    expectTrapCode(() => instA.readUndefOptVec!(vn), "T003");
    vn.dispose();

    const bu = instA.makeU32Box!() as OwnedStruct<{ x: number }>;
    expectTrapCode(() => instA.readRoColorBox!(bu), "T003");
    bu.dispose();

    const nested = instA.makeNestedMut!() as OwnedStruct<{ inner: OwnedStruct<{ x: number }> }>;
    expect(instA.readNestedRo!(nested)).toBe(42);
    expectTrapCode(() => instA.mutNestedRo!(nested), "T003");
    nested.dispose();

    const vClear = instA.makeI32Vec!(alloc, 2) as Vec<number>;
    const slClear = vClear.borrowSlice(0, 2);
    instA.clearMutVec!(vClear);
    vClear.push(10);
    vClear.push(20);
    expectTrapCode(() => slClear.get(0), "T008");
    vClear.dispose();

    const vPop = instA.makeI32Vec!(alloc, 2) as Vec<number>;
    const slPop = vPop.borrowSlice(0, 2);
    expect(instA.popMutVec!(vPop)).toBe(7);
    vPop.push(30);
    expectTrapCode(() => slPop.get(0), "T008");
    vPop.dispose();

    const stC = instA.makePtBox!(alloc) as OwnedStruct<{ pt: { readonly x: number }; items: Vec<number>; other: Vec<number> }>;
    const stCItemsView = stC.items;
    const stCSlice = stCItemsView.borrowSlice(0, 2);
    instA.replaceBoxItems!(alloc, stC);
    expectTrapCode(() => stCItemsView.get(0), "T008");
    expectTrapCode(() => stCSlice.get(0), "T008");
    expect(stC.items.get(0)).toBe(99);
    stC.dispose();

    const stOpt = instA.makePtBox!(alloc) as OwnedStruct<{ pt: { readonly x: number }; items: Vec<number>; other: Vec<number> }>;
    expectTrapCode(() => instA.takeOptBoxAndPt!(stOpt, { get x() { stOpt.dispose(); return 1; } }), "T008");

    const stOv = instA.makePtBox!(alloc) as OwnedStruct<{ pt: { readonly x: number }; items: Vec<number>; other: Vec<number> }>;
    const stOvView = stOv.items;
    const freshV = instA.makeI32Vec!(alloc, 3) as Vec<number>;
    expectTrapCode(() => instA.takeRefVecAndPt!(stOvView, { get x() { stOv.items = freshV; return 1; } }), "T008");
    stOv.dispose();

    // 8. Slice-only & empty IrModule compile cleanly under -Wall -Wextra -Werror
    const sliceOnlyFile = join(dir, "slice_only.ts");
    writeFileSync(sliceOnlyFile, `import type { Ref, Slice, f32, usize } from "@triad/core";\nexport function sliceLen(s: Ref<Slice<f32>>): usize { "use rt"; return s.length; }\n`);
    compileStrictWasm(dir, "slice_only", lowerFileToIr(sliceOnlyFile).ir!);

    const emptyIr: IrModule = { fns: [], fileExports: new Map(), irNameByKey: new Map() };
    const emptyWasm = compileStrictWasm(dir, "empty", emptyIr);
    const emptyInst = emptyWasm.addon.createInstance({ trap });
    expect(emptyInst.triad_live_allocs!()).toBe(0);
    expect(emptyInst.triad_live_managed_handles!()).toBe(0);

    // 9. Worker teardown with live undisposed handles exits cleanly
    const wasmModPath = join(ROOT, "packages/compiler/src/wasm.ts");
    const workerExit = await new Promise<number>((res, rej) => {
      const w = new Worker(
        `
        import { workerData } from "node:worker_threads";
        import { loadWasmModule } from ${JSON.stringify(wasmModPath)};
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
  });

  test("wasm.ts cached builder: 0o700 cache, atomic build, hit mtime touch, pruning, exit 2 (missing clang/wasm-ld/bad cache) vs exit 70 (compile/link/load), no --allow-undefined, and concurrent Workers", async () => {
    const dir = makeTempDir("triad-wasm-cache-");
    const tsFile = join(dir, "add.ts");
    writeFileSync(
      tsFile,
      `import type { i32 } from "@triad/core";
export function add(a: i32, b: i32): i32 {
  "use rt";
  return a + b;
}
`,
    );
    const { diagnostics, ir } = lowerFileToIr(tsFile);
    expect(diagnostics).toEqual([]);
    const bundle = emitWasmBundle(ir!);

    const cacheDir = join(dir, "cache", "triad-wasm");
    const first = buildWasmBinary(bundle.code, { cacheDir });
    expect(first.cached).toBe(false);
    expect(existsSync(first.path)).toBe(true);
    expect(statSync(cacheDir).mode & 0o777).toBe(0o700);
    expect(readdirSync(cacheDir).filter((n) => n.includes(".tmp"))).toEqual([]);

    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(first.path, oldTime, oldTime);
    const mtimeBefore = statSync(first.path).mtimeMs;

    const second = buildAndLoadWasmModule(ir!, { cacheDir });
    expect(second.cached).toBe(true);
    expect(second.path).toBe(first.path);
    expect(second.hash).toBe(first.hash);
    expect(statSync(first.path).mtimeMs).toBeGreaterThan(mtimeBefore);
    expect(second.addon.createInstance({ trap }).add!(19, 23)).toBe(42);

    // Path with spaces for clang / wasm-ld wrapper scripts
    const spDir = join(dir, "bin with spaces");
    mkdirSync(spDir);
    const spClang = join(spDir, "wrap clang.sh");
    const spLd = join(spDir, "wrap ld.sh");
    writeFileSync(spClang, '#!/bin/sh\nexec clang "$@"\n', { mode: 0o700 });
    writeFileSync(spLd, '#!/bin/sh\nexec wasm-ld "$@"\n', { mode: 0o700 });
    const spBuilt = buildAndLoadWasmModule(ir!, {
      clang: spClang,
      wasmLd: spLd,
      cacheDir: join(dir, "cache-sp"),
    });
    expect(spBuilt.addon.createInstance({ trap }).add!(10, 32)).toBe(42);

    // Pruning
    const pruneDir = ensureWasmCacheDir(join(dir, "prune-cache"));
    const stale = join(pruneDir, "old.wasm");
    const keep = join(pruneDir, "keep.wasm");
    const fresh = join(pruneDir, "fresh.wasm");
    for (const p of [stale, keep, fresh]) writeFileSync(p, "x");
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(stale, tenDaysAgo, tenDaysAgo);
    utimesSync(keep, tenDaysAgo, tenDaysAgo);
    pruneCacheDir(pruneDir, "keep.wasm", { maxEntries: 1, maxAgeMs: 7 * 864e5 });
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(keep)).toBe(true);
    expect(existsSync(fresh)).toBe(true);

    // Toolchain errors -> exit 2
    expectWasmError(() => buildWasmBinary("int x;", { clang: join(dir, "no-clang"), cacheDir }), "toolchain");
    expectWasmError(() => buildWasmBinary("int x;", { wasmLd: join(dir, "no-wasm-ld"), cacheDir }), "toolchain");
    expectWasmError(() => buildWasmBinary("int x;", { clang: "   ", cacheDir }), "toolchain");
    expectWasmError(() => buildWasmBinary("int x;", { wasmLd: "   ", cacheDir }), "toolchain");
    const nonExec = join(dir, "non-exec");
    writeFileSync(nonExec, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
    expectWasmError(() => buildWasmBinary("int x;", { clang: nonExec, cacheDir }), "toolchain");
    expectWasmError(() => buildWasmBinary("int x;", { wasmLd: nonExec, cacheDir }), "toolchain");

    // Insecure / read-only / file / symlink cache dir -> exit 2
    const badPerm = join(dir, "bad-perm");
    mkdirSync(badPerm, { mode: 0o755 });
    chmodSync(badPerm, 0o755);
    expectWasmError(() => ensureWasmCacheDir(badPerm), "toolchain");
    const roCache = join(dir, "ro-cache");
    mkdirSync(roCache, { mode: 0o700 });
    chmodSync(roCache, 0o500);
    try {
      expectWasmError(() => buildWasmBinary("int x;", { cacheDir: roCache }), "toolchain");
    } finally {
      chmodSync(roCache, 0o700);
    }
    const fileCache = join(dir, "file-cache");
    writeFileSync(fileCache, "x");
    expectWasmError(() => ensureWasmCacheDir(fileCache), "toolchain");
    const symTarget = join(dir, "sym-target");
    mkdirSync(symTarget, { mode: 0o700 });
    const symCache = join(dir, "sym-cache");
    symlinkSync(symTarget, symCache);
    expectWasmError(() => ensureWasmCacheDir(symCache), "toolchain");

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

    // Concurrent multi-Worker cold-cache builds succeed atomically
    const coldCache = join(dir, "cold-concurrent-wasm");
    const wasmModPath = join(ROOT, "packages/compiler/src/wasm.ts");
    const workerCode = `
      import { parentPort, workerData } from "node:worker_threads";
      import { buildWasmBinary, loadWasmModule } from ${JSON.stringify(wasmModPath)};
      const built = buildWasmBinary(workerData.cSrc, { cacheDir: workerData.cacheDir });
      const addon = loadWasmModule(built.path, workerData.schema);
      const inst = addon.createInstance();
      parentPort.postMessage({ val: inst.add(20, 22), hash: built.hash });
    `;
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        new Promise<{ val: number; hash: string }>((resP, rejP) => {
          const w = new Worker(workerCode, {
            eval: true,
            workerData: { cSrc: bundle.code, schema: bundle.schema, cacheDir: coldCache },
          });
          w.once("message", resP);
          w.once("error", rejP);
        }),
      ),
    );
    expect(new Set(results.map((r) => r.hash)).size).toBe(1);
    expect(results.every((r) => r.val === 42)).toBe(true);
    expect(readdirSync(coldCache).filter((n) => n.includes(".tmp"))).toEqual([]);

    // Overwriting a .wasm file at the same path invalidates loadWasmModule's compiled cache
    const tsFile2 = join(dir, "add2.ts");
    writeFileSync(
      tsFile2,
      `import type { i32 } from "@triad/core";\nexport function add(a: i32, b: i32): i32 { "use rt"; return a + b + 100; }\n`,
    );
    const bundle2 = emitWasmBundle(lowerFileToIr(tsFile2).ir!);
    const built2 = buildWasmBinary(bundle2.code, { cacheDir });
    const reusedPath = join(dir, "reused.wasm");
    writeFileSync(reusedPath, readFileSync(first.path));
    expect(loadWasmModule(reusedPath, bundle.schema).createInstance({ trap }).add!(1, 2)).toBe(3);
    writeFileSync(reusedPath, readFileSync(built2.path));
    expect(loadWasmModule(reusedPath, bundle2.schema).createInstance({ trap }).add!(1, 2)).toBe(103);

    // Non-wasm compiler (e.g. GCC rejecting --target=wasm32) classified as toolchain (exit 2)
    const fakeGcc = join(dir, "fake-gcc.sh");
    writeFileSync(
      fakeGcc,
      "#!/bin/sh\necho \"gcc: error: unrecognized command-line option '--target=wasm32'\" >&2\nexit 1\n",
      { mode: 0o700 },
    );
    expectWasmError(() => buildWasmBinary(bundle.code, { clang: fakeGcc, cacheDir }), "toolchain");

    // esbuild bundling fallback for wasm.ts (used under node_modules/@triad/compiler) has zero typescript/unstable dependency and runs end-to-end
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
  });

  test("real --max-memory linear-memory exhaustion (memory.grow -> -1), mid-compound-return OOM cleanup & memory.grow detachment, and stolen nested OwnedStruct accessor rejection", () => {
    const dir = makeTempDir("triad-wasm-maxmem-");
    const tsFile = join(dir, "oom_and_ro.ts");
    writeFileSync(
      tsFile,
      `
import { Arena, OwnedStruct, Pool, Vec, type Alloc, type Arena as ArenaT, type Pool as PoolT, type i32, type usize } from "@triad/core";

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
    execFileSync("clang", [...WASM_CFLAGS, "-c", srcPath, "-o", objPath], { stdio: "pipe" });
    // 2 MiB max linear memory (1 MiB stack + ~1 MiB heap) exercises genuine memory.grow() == -1!
    execFileSync("wasm-ld", [...WASM_LDFLAGS, "--max-memory=2097152", objPath, "-o", wasmPath], {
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
    execFileSync("clang", [...WASM_CFLAGS, "-c", sSrc, "-o", sObj], { stdio: "pipe" });
    execFileSync("wasm-ld", [...WASM_LDFLAGS, "--max-memory=2097152", sObj, "-o", sWasm], {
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
  });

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
import { Vec, panic, type Alloc, type i32, type usize } from "@triad/core";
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
    execFileSync(join(ROOT, "node_modules/.bin/tsc"), ["-p", rtTsconfig], {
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

    // Exercise the pure-JS UTF-8 fallback when TextDecoder is absent (AudioWorkletGlobalScope),
    // including malformed/overlong/truncated byte sequences for exact WHATWG TextDecoder parity.
    const badUtf8Bytes = new Uint8Array([
      0xc2, 0x41, 0xc0, 0x80, 0xe0, 0x80, 0xaf, 0xed, 0xa0, 0x80, 0xe2, 0x82, 0x41, 0xf0, 0x9f,
      0x94, 0x41, 0xe2, 0x82,
    ]);
    const badUtf8Expected = new TextDecoder("utf-8").decode(badUtf8Bytes);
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
    //     and verify test-runner.ts works from node_modules/@triad/compiler (.ts bundling + compiled .js/.mjs fallback).
    const corruptCacheHome = join(dir, "corrupt-xdg");
    const corruptWasmCache = join(corruptCacheHome, "triad-wasm");
    mkdirSync(corruptWasmCache, { recursive: true, mode: 0o700 });
    const cliTestTs = join(dir, "cli_corrupt.ts");
    writeFileSync(
      cliTestTs,
      `
import { test, type i32 } from "@triad/core";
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
    const nmTriad = join(nmRoot, "node_modules", "@triad");
    mkdirSync(nmTriad, { recursive: true });
    cpSync(join(ROOT, "packages/core"), join(nmTriad, "core"), { recursive: true });
    cpSync(join(ROOT, "packages/compiler/src"), join(nmTriad, "compiler/src"), { recursive: true });
    writeFileSync(
      join(nmTriad, "compiler/package.json"),
      JSON.stringify({ name: "@triad/compiler", type: "module" }),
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
import { createHostAlloc, test, Vec, type Alloc, type i32, type usize } from "@triad/core";
export function sumVec(alloc: Alloc): i32 {
  "use owned";
  const v = Vec.filled<i32>(alloc, 3, 4);
  let acc: i32 = 0;
  for (let i: usize = 0; i < v.length; i += 1) acc += v.get(i);
  return acc;
}
test("nm-sum", (t) => { t.eq(sumVec(createHostAlloc()), 12); });
`,
    );
    const nmCacheDir = join(dir, "nm-cache");
    mkdirSync(nmCacheDir, { mode: 0o700 });

    // (a) Compiled runner living inside node_modules/@triad/compiler/src/ next to wasm-runtime.ts -> triggers isInsideNodeModules(wasmRtPath) esbuild bundling.
    const nmSrcRunner = join(nmTriad, "compiler/src/run_entry.mjs");
    buildSync({
      entryPoints: [join(nmTriad, "compiler/src/test-runner.ts")],
      bundle: true,
      format: "esm",
      platform: "node",
      target: "es2024",
      packages: "external",
      outfile: nmSrcRunner,
    });
    // Build @triad/core dist/index.js so Node can import it from inside node_modules.
    mkdirSync(join(nmTriad, "core/dist"), { recursive: true });
    buildSync({
      entryPoints: [join(nmTriad, "core/src/index.ts")],
      bundle: true,
      format: "esm",
      platform: "node",
      target: "es2024",
      outfile: join(nmTriad, "core/dist/index.js"),
    });
    writeFileSync(
      join(nmTriad, "core/package.json"),
      JSON.stringify({
        name: "@triad/core",
        type: "module",
        exports: { ".": { types: "./src/index.ts", import: "./dist/index.js", default: "./dist/index.js" } },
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
          const b = await runTestFile(${JSON.stringify(nmAppFile)}, { backend: "both", wasmOptions: { cacheDir: ${JSON.stringify(nmCacheDir)} }, nativeOptions: { cacheDir: ${JSON.stringify(nmCacheDir)} } });
          console.log(JSON.stringify({ w: w.results, b: b.results }));
          `,
        ],
        { encoding: "utf8" },
      ),
    ) as { w: { ok: boolean }[]; b: { ok: boolean }[] };
    expect(nmSrcOut.w.every((r) => r.ok) && nmSrcOut.w.length === 1).toBe(true);
    expect(nmSrcOut.b.every((r) => r.ok) && nmSrcOut.b.length === 1).toBe(true);

    // (b) Compiled dist/ layout with test-runner.js + wasm-runtime.js and test-runner.mjs + wasm-runtime.mjs (no .ts wasm-runtime).
    const nmDist = join(nmTriad, "compiler/dist");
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

    // 3. Module boundary isolation checks: emit-managed.ts, build-cache.ts, and wasm-runtime.ts.
    const importsOf = (fileName: string): string[] => {
      const src = readFileSync(join(srcDir, fileName), "utf8");
      const specs: string[] = [];
      for (const m of src.matchAll(/^\s*(?:import|export)\b[^"']*?\bfrom\s+["']([^"']+)["']/gm)) {
        specs.push(m[1]!);
      }
      return specs;
    };
    const emitManagedImports = importsOf("emit-managed.ts");
    expect(emitManagedImports.join("\n")).not.toMatch(
      /test-runner|emit-c-|native|wasm|overlay|ir-lower|node:fs|node:module|node:os/,
    );
    const buildCacheImports = importsOf("build-cache.ts");
    expect(buildCacheImports.join("\n")).not.toMatch(/ts-host|typescript\/unstable/);
    const wasmRuntimeImports = importsOf("wasm-runtime.ts");
    expect(wasmRuntimeImports.join("\n")).not.toMatch(/node:|typescript\/unstable|ts-host|native|wasm-build/);

    // 4. Zero circular dependencies across all packages/compiler/src/*.ts modules.
    const tsFiles = readdirSync(srcDir).filter((f) => f.endsWith(".ts"));
    const graph = new Map<string, string[]>();
    for (const f of tsFiles) {
      const deps = importsOf(f)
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
  });
});
