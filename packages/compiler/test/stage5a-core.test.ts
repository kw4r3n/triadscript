import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import {
  Result,
  Trap,
  trap,
  type OwnedStruct,
  type Slice,
  type Vec,
} from "@kw4r3n/triad-core";
import { createHostAlloc, createHostJs } from "@kw4r3n/triad-core/internal";
import {
  ALLOC_STATS_SYMBOL,
  BUNDLED_CORE_ENTRY,
  BUNDLED_CORE_INTERNAL_ENTRY,
  WASM_LDFLAGS,
  checkFile as rawCheckFile,
  clearHeaderCheckCache,
  emitNodeAddonC,
  emitWasmBundle,
  loadWasmModule,
  lowerFileToIr,
  runTestFile,
} from "../src/index.ts";
import {
  NAPI_SHARED_FLAGS,
  REPO_ROOT as ROOT,
  expectTrapCode,
  hasClang,
  resolveTestWasmTools,
  useSharedTsSession,
  writeStrictConfig,
} from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-5a-core-");
const checkFile: typeof rawCheckFile = (file, opts) =>
  rawCheckFile(file, { session: getSession(), ...opts });

const TSC_BIN = join(ROOT, "node_modules/typescript/bin/tsc");

function compileNapiBytesAddon(dir: string, name: string, file: string, compiler = process.env.CC || "cc") {
  const { diagnostics, ir } = lowerFileToIr(file);
  expect(diagnostics).toEqual([]);
  const inc = resolve(process.execPath, "../../include/node");
  if (!existsSync(join(inc, "node_api.h"))) {
    throw new Error(`Node-API headers not found at ${inc}`);
  }
  const cSrc = emitNodeAddonC(ir!);
  const srcPath = join(dir, `${name}.c`);
  const outPath = join(dir, `${name}.node`);
  writeFileSync(srcPath, cSrc);
  execFileSync(
    compiler,
    [
      "-std=gnu11",
      "-O2",
      "-ffp-contract=off",
      "-fno-fast-math",
      ...(process.platform === "darwin" ? [] : ["-fexcess-precision=standard"]),
      ...NAPI_SHARED_FLAGS,
      "-Wall",
      "-Wextra",
      "-Werror",
      `-I${inc}`,
      srcPath,
      "-o",
      outPath,
      "-lm",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const mod = { exports: {} as { createInstance(opts?: { trap?: typeof trap }): Record<string, (...args: unknown[]) => unknown> } };
  process.dlopen(mod, outPath);
  return { cSrc, addon: mod.exports };
}

function compileWasmBytesAddon(dir: string, name: string, file: string) {
  const { diagnostics, ir } = lowerFileToIr(file);
  expect(diagnostics).toEqual([]);
  const bundle = emitWasmBundle(ir!);
  const srcPath = join(dir, `${name}.c`);
  const objPath = join(dir, `${name}.o`);
  const wasmPath = join(dir, `${name}.wasm`);
  writeFileSync(srcPath, bundle.code);
  const { clang: wasmClang, wasmLd } = resolveTestWasmTools();
  execFileSync(
    wasmClang,
    [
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
      "-c",
      srcPath,
      "-o",
      objPath,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  execFileSync(wasmLd, [...WASM_LDFLAGS, objPath, "-o", wasmPath], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { addon: loadWasmModule(wasmPath, bundle.schema) };
}

describe("Stage 5A Slice 5A-1: @kw4r3n/triad-core HostCaps/Js, u8 bulk bytes (C & Wasm parity), and static checks", () => {
  test("stock tsc --noEmit (types: []) accepts HostCaps, JsError, Js.try/tryAsync, Test.js(), and u8 byte methods while rejecting non-number element types", () => {
    const dir = makeTempDir("triad-5a-tsc-");
    const okFile = join(dir, "ok.ts");
    writeStrictConfig(dir, {
      paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] },
    });
    writeFileSync(
      okFile,
      `
import {
  Result, Vec, panic, test,
  type HostCaps, type Js, type JsError, type Mut, type Ref, type Slice, type Test, type u8,
} from "@kw4r3n/triad-core";

export async function main(host: HostCaps): Promise<number> {
  const r1: Result<number, JsError> = host.js.try(() => host.args.length);
  const r2: Result<number, JsError> = await host.js.tryAsync(async () => await Promise.resolve(1));
  if (r1.kind === "err" || r2.kind === "err") return 1;
  return r1.value + r2.value;
}

export function roundTripBytes(js: Js, v: Mut<Vec<u8>>, s: Ref<Slice<u8>>): Uint8Array {
  v.extendFromBytes(new Uint8Array([1, 2]));
  v.copyFromBytes(new Uint8Array(v.length));
  const out = s.toBytes();
  void js.try(() => out.byteLength);
  return out;
}

test("t.js() available", async (t: Test) => {
  const js = t.js();
  const r = js.try(() => 7);
  t.eq(r, Result.ok(7));
  const ra = await js.tryAsync(async () => await Promise.resolve(9));
  t.eq(ra, Result.ok(9));
  if (false) panic("unreachable");
});
`,
    );
    expect(() =>
      execFileSync(process.execPath, [TSC_BIN, "-p", join(dir, "tsconfig.json"), "--noEmit"], {
        stdio: "pipe",
      }),
    ).not.toThrow();

    // Non-number element types (string, bigint) must be rejected by `this: Slice<u8>` / `this: Vec<u8>`.
    const badFile = join(dir, "bad-elem.ts");
    writeFileSync(
      badFile,
      `
import type { Slice, Vec } from "@kw4r3n/triad-core";
export function badSlice(s: Slice<string>, v: Vec<bigint>): void {
  s.toBytes();
  s.copyFromBytes(new Uint8Array(0));
  v.extendFromBytes(new Uint8Array(0));
}
`,
    );
    let tscErr = "";
    try {
      execFileSync(process.execPath, [TSC_BIN, "-p", join(dir, "tsconfig.json"), "--noEmit"], {
        stdio: "pipe",
      });
      expect.unreachable("expected tsc to reject Slice<string>.toBytes / Vec<bigint>.extendFromBytes");
    } catch (e) {
      tscErr = (e as { stdout?: Buffer; stderr?: Buffer }).stdout?.toString() ?? "";
    }
    expect(tscErr).toContain("TS2684");
  });

  test("createHostJs() and Test.js(): try / tryAsync catch JS throws & rejections into JsError and rethrow Traps unchanged", async () => {
    const js = createHostJs();
    expect(js.__triadCapability).toBe(true);
    expect(js.__triadJs).toBe(true);

    expect(js.try(() => 42)).toEqual(Result.ok(42));
    const typeErr = new TypeError("bad input");
    const rErr = js.try(() => {
      throw typeErr;
    });
    expect(rErr.kind).toBe("err");
    if (rErr.kind === "err") {
      expect(rErr.error.name).toBe("TypeError");
      expect(rErr.error.message).toBe("bad input");
      expect(rErr.error.cause).toBe(typeErr);
    }

    const sym = Symbol("boom");
    const rSym = js.try(() => {
      throw sym;
    });
    expect(rSym).toEqual({
      kind: "err",
      error: { name: "Error", message: "Symbol(boom)", cause: sym },
    });

    const rNull = js.try(() => {
      throw null;
    });
    expect(rNull).toEqual({
      kind: "err",
      error: { name: "Error", message: "null", cause: null },
    });

    // Trap and stack-overflow RangeError must NOT be swallowed by try().
    const t004 = expectTrapCode(() => js.try(() => trap("T004", "precondition")), "T004");
    expect(t004).toBeInstanceOf(Trap);

    const stackErr = new RangeError("Maximum call stack size exceeded");
    let caughtStack: unknown;
    try {
      js.try(() => {
        throw stackErr;
      });
    } catch (e) {
      caughtStack = e;
    }
    expect(caughtStack).toBe(stackErr);

    // tryAsync: success, async rejection, sync throw, and Trap rethrow unchanged
    expect(await js.tryAsync(async () => await Promise.resolve("ok"))).toEqual(Result.ok("ok"));
    const asyncErr = new RangeError("async fail");
    const raErr = await js.tryAsync(async () => {
      await Promise.resolve();
      throw asyncErr;
    });
    expect(raErr).toEqual({
      kind: "err",
      error: { name: "RangeError", message: "async fail", cause: asyncErr },
    });

    const raSyncThrow = await js.tryAsync(() => {
      throw "sync non-error";
    });
    expect(raSyncThrow).toEqual({
      kind: "err",
      error: { name: "Error", message: "sync non-error", cause: "sync non-error" },
    });

    let caughtAsyncTrap: unknown;
    try {
      await js.tryAsync(async () => {
        await Promise.resolve();
        trap("T006", "async trap");
      });
    } catch (e) {
      caughtAsyncTrap = e;
    }
    expect(caughtAsyncTrap).toBeInstanceOf(Trap);
    expect((caughtAsyncTrap as Trap).code).toBe("T006");

    let caughtSyncAsyncTrap: unknown;
    try {
      await js.tryAsync(() => {
        trap("T008", "sync trap in tryAsync");
      });
    } catch (e) {
      caughtSyncAsyncTrap = e;
    }
    expect(caughtSyncAsyncTrap).toBeInstanceOf(Trap);
    expect((caughtSyncAsyncTrap as Trap).code).toBe("T008");

    // End-to-end via triad test runner: t.js() + traps detail omits actualCode on no trap
    const dir = makeTempDir("triad-5a-test-js-");
    const testFile = join(dir, "js-test.ts");
    writeFileSync(
      testFile,
      `
import { Result, panic, requires, test, type Test } from "@kw4r3n/triad-core";

function mustPos(n: number): number {
  requires(n > 0);
  return n;
}

test("t.js() try and tryAsync", async (t: Test) => {
  const js = t.js();
  t.eq(js.try(() => 10 + 2), Result.ok(12));
  const errRes = js.try(() => { return decodeURIComponent("%"); });
  t.ok(errRes.kind === "err" && errRes.error.name === "URIError");
  t.traps("T004", () => { void js.try(() => { mustPos(0); }); });
  t.traps("T006", () => { void js.try(() => { panic("sync boom"); }); });

  const asyncErr = await js.tryAsync(async () => {
    await Promise.resolve();
    return decodeURIComponent("%");
  });
  t.ok(asyncErr.kind === "err" && asyncErr.error.name === "URIError");
  await t.trapsAsync("T006", async () => {
    void (await js.tryAsync(async () => {
      await Promise.resolve();
      panic("async boom");
    }));
  });
});

test("traps no trap detail", (t: Test) => {
  t.traps("T004", () => {});
});
`,
    );
    const run = await runTestFile(testFile);
    expect(run.diagnostics).toEqual([]);
    const byName = new Map(run.results.map((r) => [r.name, r]));
    expect(byName.get("t.js() try and tryAsync")?.ok).toBe(true);
    const noTrapRes = byName.get("traps no trap detail");
    expect(noTrapRes?.ok).toBe(false);
    expect(noTrapRes?.detail).toEqual({ kind: "traps", expectedCode: "T004" });
    expect("actualCode" in (noTrapRes?.detail ?? {})).toBe(false);
  });

  test("static overlay/strict/ownership/contracts: E5003 (createHostJs), E3007 (Js.try/tryAsync capture), E3006 (Ref<Slice/Vec>), E4001 (strict/rt), E6002 (contracts)", () => {
    const dir = makeTempDir("triad-5a-diag-");

    // 1. E5003: createHostJs & @kw4r3n/triad-core/internal import
    const minterDir = join(dir, "minter-proj");
    mkdirSync(minterDir, { recursive: true });
    const minterCfg = writeStrictConfig(minterDir, {
      paths: {
        "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY],
        "@kw4r3n/triad-core/internal": [BUNDLED_CORE_INTERNAL_ENTRY],
      },
    });
    const minterFile = join(minterDir, "minter.ts");
    writeFileSync(
      minterFile,
      `
import type { Js } from "@kw4r3n/triad-core";
import { createHostJs } from "@kw4r3n/triad-core/internal";

export function mintJs(): Js {
  return createHostJs();
}
`,
    );
    const minterRes = checkFile(minterFile, { tsconfigPath: minterCfg });
    const minterE5003 = minterRes.diagnostics.filter((d) => d.code === "E5003");
    expect(minterE5003.some((d) => d.data?.kind === "internal-import")).toBe(true);
    expect(minterE5003.some((d) => d.data?.kind === "capability-mint" && d.data?.name === "createHostJs")).toBe(true);

    // 2. E3007: Js.try / Js.tryAsync are NOT sync-exempt callbacks and must reject owned-handle capture
    const e3007File = join(dir, "js-capture.ts");
    writeFileSync(
      e3007File,
      `
import { OwnedStruct, Vec, type Alloc, type Js, type u8, type usize } from "@kw4r3n/triad-core";

function makeBuf(alloc: Alloc): Vec<u8> {
  "use owned";
  return Vec.filled<u8>(alloc, usize(4), 1 as u8);
}

export async function badCapture(alloc: Alloc, js: Js): Promise<number> {
  using v = makeBuf(alloc);
  using box = OwnedStruct.create<{ n: usize }>({ n: 1 });
  const r1 = js.try(() => v.length);
  const r2 = await js.tryAsync(async () => box.n);
  return (r1.kind === "ok" ? r1.value : 0) + (r2.kind === "ok" ? r2.value : 0);
}
`,
    );
    const e3007Res = checkFile(e3007File);
    const e3007Diags = e3007Res.diagnostics.filter((d) => d.code === "E3007");
    expect(e3007Diags.length).toBe(2);

    // 3. E3006 (Ref<Slice<u8>> / Ref<Vec<u8>> mutating vs read-only toBytes) & E6002 (contracts)
    const refAndContractFile = join(dir, "ref-and-contract.ts");
    writeFileSync(
      refAndContractFile,
      `
import { ensures, invariant, requires, type Js, type Mut, type Ref, type Slice, type Vec, type u8 } from "@kw4r3n/triad-core";

export function okRefRead(s: Ref<Slice<u8>>, v: Ref<Vec<u8>>): Uint8Array {
  const a = s.toBytes();
  const b = v.toBytes();
  const c = v.borrowSlice(0, 1).toBytes();
  return a.length >= b.length ? a : c;
}

export function badRefMut(
  s: Ref<Slice<u8>>,
  v: Ref<Vec<u8>>,
  bytes: Uint8Array,
): void {
  s.copyFromBytes(bytes);
  v.copyFromBytes(bytes);
  v.borrowSlice(0, 1).copyFromBytes(bytes);
  v.extendFromBytes(bytes);
}

export function okMut(s: Mut<Slice<u8>>, v: Mut<Vec<u8>>, bytes: Uint8Array): void {
  s.copyFromBytes(bytes);
  v.copyFromBytes(bytes);
  v.extendFromBytes(bytes);
}

export function badContracts(
  js: Js,
  s: Mut<Slice<u8>>,
  v: Mut<Vec<u8>>,
  bytes: Uint8Array,
): number {
  requires((s.copyFromBytes(bytes), true));
  requires((v.copyFromBytes(bytes), true));
  requires((v.extendFromBytes(bytes), true));
  requires(js.try(() => 1).kind === "ok");
  ensures((_r: number) => (v.extendFromBytes(bytes), true));
  let i = 0;
  while (i < 1) {
    invariant((s.copyFromBytes(bytes), true));
    i += 1;
  }
  return i;
}
`,
    );
    const rcRes = checkFile(refAndContractFile);
    expect(rcRes.diagnostics.filter((d) => d.code === "E3006").length).toBe(4);
    expect(rcRes.diagnostics.filter((d) => d.code === "E6002").length).toBe(6);
    expect(rcRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // okRefRead and okMut must have zero diagnostics.
    expect(rcRes.diagnostics.filter((d) => d.range.start.line <= 10)).toEqual([]);
    expect(
      rcRes.diagnostics.filter((d) => d.range.start.line >= 24 && d.range.start.line <= 28),
    ).toEqual([]);

    // 4. E4001: toBytes / copyFromBytes / extendFromBytes forbidden in strict ("use owned") and "use rt"
    const strictFile = join(dir, "strict-bytes.ts");
    writeFileSync(
      strictFile,
      `
import { type Mut, type Ref, type Slice, type Vec, type u8 } from "@kw4r3n/triad-core";

export function badOwned(v: Mut<Vec<u8>>, s: Ref<Slice<u8>>, ms: Mut<Slice<u8>>): void {
  "use owned";
  const b1 = v.toBytes();
  const b2 = s.toBytes();
  ms.copyFromBytes(b1);
  v.copyFromBytes(b2);
  v.extendFromBytes(b1);
}

export function badRt(s: Ref<Slice<u8>>, ms: Mut<Slice<u8>>, v: Mut<Vec<u8>>): void {
  "use rt";
  const b = s.toBytes();
  ms.copyFromBytes(b);
  v.extendFromBytes(b);
}
`,
    );
    const strictRes = checkFile(strictFile);
    const e4001 = strictRes.diagnostics.filter((d) => d.code === "E4001");
    expect(e4001.length).toBe(8);
  });

  test("C and Wasm --backend=both parity: toBytes, copyFromBytes, extendFromBytes, empty buffers, T002, T003, T006 budget, T008 stale views, OwnedStruct views, and alloc counters", async () => {
    const dir = makeTempDir("triad-5a-both-");
    const parityFile = join(dir, "bytes_parity.ts");
    writeFileSync(
      parityFile,
      `
import {
  OwnedStruct, Vec, test, u8, usize,
  type Alloc, type Mut, type Ref, type Slice, type Test, type f32, type i32, type u8 as U8,
} from "@kw4r3n/triad-core";

export function makeU8Vec(alloc: Alloc, n: usize, fillVal: U8): Vec<U8> {
  "use owned";
  return Vec.filled<U8>(alloc, n, fillVal);
}

export function makeEmptyU8Vec(alloc: Alloc): Vec<U8> {
  "use owned";
  return Vec.create<U8>(alloc, usize(0));
}

export function makeU8Box(alloc: Alloc, n: usize): OwnedStruct<{ tag: i32; buf: Vec<U8> }> {
  "use owned";
  return OwnedStruct.create({ tag: 1, buf: Vec.filled<U8>(alloc, n, u8(7)) });
}

export function makeI32Vec(alloc: Alloc, n: usize): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, n, 42);
}

export function makeF32Vec(alloc: Alloc, n: usize): Vec<f32> {
  "use owned";
  return Vec.filled<f32>(alloc, n, 1.5);
}

export function sumSliceBytes(s: Ref<Slice<U8>>): usize {
  "use rt";
  let acc: usize = 0;
  for (let i: usize = 0; i < s.length; i += 1) {
    acc += usize(s.get(i));
  }
  return acc;
}

export function copySubBytes(s: Mut<Slice<U8>>, data: Uint8Array): void {
  s.copyFromBytes(data);
}

export function readSubBytes(s: Ref<Slice<U8>>): Uint8Array {
  return s.toBytes();
}

test("Vec<u8> and Slice<u8> roundtrips, detached copies, subarray, and empty cases", (t: Test) => {
  const alloc = t.alloc();
  using v = makeU8Vec(alloc, 4, u8(10));
  v.set(1, u8(20));
  v.set(2, u8(30));
  v.set(3, u8(40));

  const snap1 = v.toBytes();
  const snap2 = v.toBytes();
  t.ok(snap1 instanceof Uint8Array);
  t.ok(snap1 !== snap2);
  t.eq(Array.from(snap1), [10, 20, 30, 40]);

  // Mutating returned Uint8Array does not mutate Vec, and mutating Vec does not mutate snap2.
  snap1[0] = 99;
  t.eq(v.get(0), 10);
  v.set(0, u8(11));
  t.eq(snap2[0], 10);

  // copyFromBytes on Vec and sub-slice (non-zero offset + non-zero byteOffset Uint8Array)
  const backing = new Uint8Array([0, 55, 66, 77, 0]);
  const subArr = backing.subarray(1, 3);
  v.borrowSlice(1, 3).copyFromBytes(subArr);
  t.eq(Array.from(v.toBytes()), [11, 55, 66, 40]);
  t.eq(Array.from(v.borrowSlice(1, 3).toBytes()), [55, 66]);

  v.copyFromBytes(new Uint8Array([1, 2, 3, 4]));
  t.eq(sumSliceBytes(v), 10);

  // Empty Vec and empty Slice
  using emptyV = makeEmptyU8Vec(alloc);
  t.eq(emptyV.length, 0);
  const emptySnap = emptyV.toBytes();
  t.ok(emptySnap instanceof Uint8Array);
  t.eq(emptySnap.length, 0);
  emptyV.copyFromBytes(new Uint8Array(0));
  emptyV.copyFromBytes(new Uint8Array(new ArrayBuffer(0)));

  t.eq(v.borrowSlice(2, 2).toBytes().length, 0);
  v.borrowSlice(2, 2).copyFromBytes(new Uint8Array(0));

  // extendFromBytes: zero-length is a no-op with zero reallocs even under forbidAny budget
  const beforeEmptyExt = t.allocStats();
  t.withAllocBudget(0, () => {
    emptyV.extendFromBytes(new Uint8Array(0));
  });
  t.eq(t.allocStats().totalReallocs, beforeEmptyExt.totalReallocs);
  t.eq(emptyV.length, 0);
});

test("extendFromBytes capacity, allocStats parity, and T006 budget OOM rollback", (t: Test) => {
  const alloc = t.alloc();
  using v = makeEmptyU8Vec(alloc);
  const s0 = t.allocStats();
  t.eq(v.capacity, 4);
  t.eq(s0.liveBytes, 4);
  t.eq(s0.totalReallocs, 0);

  // Within initial capacity (4): zero reallocs, succeeds under 0 budget
  t.withAllocBudget(0, () => {
    v.extendFromBytes(new Uint8Array([10, 20, 30, 40]));
  });
  t.eq(v.length, 4);
  t.eq(t.allocStats().totalReallocs, 0);
  t.eq(Array.from(v.toBytes()), [10, 20, 30, 40]);

  // Crossing capacity -> doubles from 4 to 8
  v.extendFromBytes(new Uint8Array([50]));
  t.eq(v.length, 5);
  t.eq(v.capacity, 8);
  const s1 = t.allocStats();
  t.eq(s1.liveBytes, 8);
  t.eq(s1.totalReallocs, 1);
  t.eq(s1.totalAllocBytes - s0.totalAllocBytes, 8);

  // Exceeding cap=8 with budget tighter than next_cap=16 -> T006, Vec unchanged!
  v.extendFromBytes(new Uint8Array([60, 70, 80]));
  t.eq(v.length, 8);
  t.traps("T006", () => {
    t.withAllocBudget({ maxLiveDelta: 4 }, () => {
      v.extendFromBytes(new Uint8Array([90]));
    });
  });
  t.traps("T006", () => {
    t.withAllocBudget(0, () => {
      v.extendFromBytes(new Uint8Array([90]));
    });
  });
  t.traps("T006", () => {
    t.withAllocBudget({ maxTotalBytes: 12 }, () => {
      v.extendFromBytes(new Uint8Array([90]));
    });
  });
  t.eq(v.length, 8);
  t.eq(Array.from(v.toBytes()), [10, 20, 30, 40, 50, 60, 70, 80]);

  // Existing sub-slice stays valid after extendFromBytes growth!
  v.extendFromBytes(new Uint8Array([90, 100]));
  t.eq(Array.from(v.borrowSlice(2, 5).toBytes()), [30, 40, 50]);
  v.borrowSlice(2, 5).copyFromBytes(new Uint8Array([3, 4, 5]));
  t.eq(Array.from(v.toBytes()), [10, 20, 3, 4, 5, 60, 70, 80, 90, 100]);
});

test("T002 mismatch, T008 disposed, and OwnedStruct view in managed tests", (t: Test) => {
  const alloc = t.alloc();
  using v = makeU8Vec(alloc, 3, u8(1));
  v.reserve(8);
  t.eq(v.length, 3);
  t.eq(v.capacity, 8);

  t.traps("T002", () => { v.copyFromBytes(new Uint8Array(2)); });
  t.traps("T002", () => { v.copyFromBytes(new Uint8Array(4)); });
  t.traps("T002", () => { v.copyFromBytes(new Uint8Array(8)); });
  t.traps("T002", () => { v.copyFromBytes(new Uint8Array(0)); });
  t.traps("T002", () => { v.borrowSlice(0, 2).copyFromBytes(new Uint8Array(3)); });
  t.traps("T002", () => { v.borrowSlice(1, 1).copyFromBytes(new Uint8Array(1)); });

  const box = makeU8Box(alloc, 3);
  t.eq(Array.from(box.buf.toBytes()), [7, 7, 7]);
  box.buf.copyFromBytes(new Uint8Array([1, 2, 3]));
  box.buf.extendFromBytes(new Uint8Array([4, 5]));
  t.eq(Array.from(box.buf.toBytes()), [1, 2, 3, 4, 5]);
  box.dispose();

  const vDead = makeU8Vec(alloc, 2, u8(5));
  vDead.dispose();
  t.traps("T008", () => { vDead.toBytes(); });
  t.traps("T008", () => { vDead.copyFromBytes(new Uint8Array(2)); });
  t.traps("T008", () => { vDead.extendFromBytes(new Uint8Array(1)); });
});
`,
    );

    const bothRes = await runTestFile(parityFile, { backend: "both" });
    expect(bothRes.diagnostics).toEqual([]);
    expect(bothRes.results.every((r) => r.ok)).toBe(true);
    expect(bothRes.results.length).toBe(3);

    // Direct C & Wasm JS boundary parity: T003 non-Uint8Array, Buffer, detached Uint8Array, stale views (T008),
    // non-u8 handle exclusion, cross-instance prototype theft, Slice-only module compilation, and zero-length memcpy guards
    const cParity = compileNapiBytesAddon(dir, "bytes_parity_c", parityFile);
    const wParity = compileWasmBytesAddon(dir, "bytes_parity_w", parityFile);
    if (hasClang()) compileNapiBytesAddon(dir, "bytes_parity_clang", parityFile, "clang");

    for (const addon of [cParity.addon, wParity.addon]) {
      const inst1 = addon.createInstance({ trap });
      const inst2 = addon.createInstance({ trap });
      const alloc = createHostAlloc();

      const v = inst1.makeU8Vec!(alloc, 4, 1) as Vec<number>;
      v.copyFromBytes(Buffer.from([10, 20, 30, 40]));
      expect(Array.from(v.toBytes())).toEqual([10, 20, 30, 40]);

      const detached = new Uint8Array([1, 2, 3, 4]);
      structuredClone(detached, { transfer: [detached.buffer] });
      expectTrapCode(() => v.copyFromBytes(detached), "T002");
      v.extendFromBytes(detached);
      expect(v.length).toBe(4);

      const badArgs: unknown[] = [
        null,
        undefined,
        [1, 2, 3, 4],
        new Int8Array([1, 2, 3, 4]),
        new Uint8ClampedArray([1, 2, 3, 4]),
        new Uint16Array([1, 2, 3, 4]),
        new ArrayBuffer(4),
        new DataView(new ArrayBuffer(4)),
        new Proxy(new Uint8Array([1, 2, 3, 4]), {}),
        Object.defineProperty(new DataView(new ArrayBuffer(4)), Symbol.toStringTag, {
          value: "Uint8Array",
        }),
        { length: 4, [Symbol.toStringTag]: "Uint8Array" },
      ];
      for (const bad of badArgs) {
        expectTrapCode(() => v.copyFromBytes(bad as Uint8Array), "T003");
        expectTrapCode(() => v.borrowSlice(0, 4).copyFromBytes(bad as Uint8Array), "T003");
        expectTrapCode(() => v.extendFromBytes(bad as Uint8Array), "T003");
      }

      // Slice epoch invalidation on pop / swapRemove / clear (even after growing again!)
      const slPop = v.borrowSlice(0, 2);
      v.pop();
      expectTrapCode(() => slPop.toBytes(), "T008");
      expectTrapCode(() => slPop.copyFromBytes(new Uint8Array(2)), "T008");
      v.extendFromBytes(new Uint8Array([99]));
      expectTrapCode(() => slPop.toBytes(), "T008");

      const slSwap = v.borrowSlice(0, 2);
      v.swapRemove(0);
      expectTrapCode(() => slSwap.toBytes(), "T008");
      expectTrapCode(() => slSwap.copyFromBytes(new Uint8Array(2)), "T008");

      const slClear = v.borrowSlice(0, 2);
      v.clear();
      expectTrapCode(() => slClear.toBytes(), "T008");
      expectTrapCode(() => slClear.copyFromBytes(new Uint8Array(2)), "T008");

      // Slice stays valid when Vec grows via extendFromBytes
      v.extendFromBytes(new Uint8Array([5, 6, 7, 8]));
      const slGrow = v.borrowSlice(1, 3);
      v.extendFromBytes(new Uint8Array([9, 10, 11, 12]));
      expect(Array.from(slGrow.toBytes())).toEqual([6, 7]);
      slGrow.copyFromBytes(new Uint8Array([60, 70]));
      expect(Array.from(v.toBytes())).toEqual([5, 60, 70, 8, 9, 10, 11, 12]);

      // OwnedStruct view invalidated on parent dispose -> T008
      const box = inst1.makeU8Box!(alloc, 3) as OwnedStruct<{ tag: number; buf: Vec<number> }>;
      const bufView = box.buf;
      box.dispose();
      expectTrapCode(() => bufView.toBytes(), "T008");
      expectTrapCode(() => bufView.copyFromBytes(new Uint8Array(3)), "T008");
      expectTrapCode(() => bufView.extendFromBytes(new Uint8Array(1)), "T008");

      // Non-u8 handles must NOT expose toBytes / copyFromBytes / extendFromBytes
      const vi = inst1.makeI32Vec!(alloc, 2) as Vec<number>;
      const vf = inst1.makeF32Vec!(alloc, 2) as Vec<number>;
      const sli = vi.borrowSlice(0, 2);
      expect((vi as unknown as Record<string, unknown>)["toBytes"]).toBeUndefined();
      expect((vi as unknown as Record<string, unknown>)["copyFromBytes"]).toBeUndefined();
      expect((vi as unknown as Record<string, unknown>)["extendFromBytes"]).toBeUndefined();
      expect((vf as unknown as Record<string, unknown>)["toBytes"]).toBeUndefined();
      expect((vf as unknown as Record<string, unknown>)["copyFromBytes"]).toBeUndefined();
      expect((vf as unknown as Record<string, unknown>)["extendFromBytes"]).toBeUndefined();
      expect((sli as unknown as Record<string, unknown>)["toBytes"]).toBeUndefined();
      expect((sli as unknown as Record<string, unknown>)["copyFromBytes"]).toBeUndefined();
      vi.dispose();
      vf.dispose();

      // Cross-instance prototype theft -> TypeError
      const vOther = inst2.makeU8Vec!(alloc, 4, 2) as Vec<number>;
      const s1 = v.borrowSlice(1, 3);
      const sOther = vOther.borrowSlice(1, 3);
      const vecToBytes = Object.getPrototypeOf(v).toBytes as (this: unknown) => Uint8Array;
      const vecCopy = Object.getPrototypeOf(v).copyFromBytes as (this: unknown, src: Uint8Array) => void;
      const vecExtend = Object.getPrototypeOf(v).extendFromBytes as (this: unknown, src: Uint8Array) => void;
      const sliceToBytes = Object.getPrototypeOf(s1).toBytes as (this: unknown) => Uint8Array;
      expect(() => vecToBytes.call(vOther)).toThrow(TypeError);
      expect(() => vecToBytes.call(null)).toThrow(TypeError);
      expect(() => vecCopy.call(vOther, new Uint8Array(4))).toThrow(TypeError);
      expect(() => vecExtend.call(vOther, new Uint8Array(1))).toThrow(TypeError);
      expect(() => sliceToBytes.call(sOther)).toThrow(TypeError);

      vOther.dispose();
      v.dispose();
      const stats1 = (inst1 as unknown as Record<symbol, () => { liveAllocs: number; liveBytes: number }>)[
        ALLOC_STATS_SYMBOL
      ]!();
      expect(stats1.liveAllocs).toBe(0);
      expect(stats1.liveBytes).toBe(0);
      expect(inst2.triad_live_allocs!()).toBe(0);
    }

    // Slice<u8>-only module compilation under -Wall -Wextra -Werror + zero-length guard check
    const pureSliceFile = join(dir, "pure_slice_u8.ts");
    writeFileSync(
      pureSliceFile,
      `
import { u8, type Ref, type Slice, type u8 as U8 } from "@kw4r3n/triad-core";
export function headByte(s: Ref<Slice<U8>>): U8 {
  "use rt";
  return s.length > 0 ? s.get(0) : u8(0);
}
`,
    );
    const cPure = compileNapiBytesAddon(dir, "pure_slice_c", pureSliceFile);
    if (hasClang()) compileNapiBytesAddon(dir, "pure_slice_clang", pureSliceFile, "clang");
    compileWasmBytesAddon(dir, "pure_slice_w", pureSliceFile);
    expect(cPure.cSrc).toContain("if (dst_sl.len > 0u)");
    expect(cParity.cSrc).toContain("if (dst_sl.len > 0u)");
    expect(cParity.cSrc).toContain("if (src_len == 0u) return undef;");
  }, 60_000);

  test("headercheck uses __triad_hc_* prefix (zero __triad_sz_* remnants) and handles __triad_hc_* CType solo probes", () => {
    const hcSource = readFileSync(join(ROOT, "packages/compiler/src/headercheck.ts"), "utf8");
    expect(hcSource).not.toContain("__triad_sz_");
    expect(hcSource).toContain("__triad_hc_t");
    expect(hcSource).toContain("__triad_hc_chk");

    const dir = makeTempDir("triad-5a-hc-");
    const incDir = join(dir, "include");
    const pcDir = join(dir, "pkgconfig");
    mkdirSync(incDir, { recursive: true });
    mkdirSync(pcDir, { recursive: true });
    writeFileSync(
      join(incDir, "hc_probe.h"),
      `#include <stdint.h>\ntypedef struct { uint32_t a; uint32_t b; } __triad_hc_probe;\n`,
    );
    writeFileSync(
      join(pcDir, "triad_hc_5a.pc"),
      `Name: triad_hc_5a\nDescription: HC probe test\nVersion: 1.0.0\nCflags: -I${incDir}\nLibs:\n`,
    );
    writeFileSync(
      join(dir, "hc.c.d.ts"),
      `declare module "c:triad_hc_5a:hc_probe.h" {\n  import type { CStruct, u32 } from "@kw4r3n/triad-core";\n  export type __triad_hc_probe = CStruct<{ a: u32; b: u32 }>;\n}\n`,
    );
    const tsFile = join(dir, "use_hc.ts");
    writeFileSync(
      tsFile,
      `
import { Ptr, type CType, type usize } from "@kw4r3n/triad-core";
import "c:triad_hc_5a:hc_probe.h";

export function sizes(): usize {
  "use owned";
  "use unsafe";
  return Ptr.sizeOf<CType<"__triad_hc_probe">>() + Ptr.sizeOf<CType<"NoSuchHcType">>();
}
`,
    );

    const prevPkg = process.env.PKG_CONFIG_PATH;
    process.env.PKG_CONFIG_PATH = pcDir;
    clearHeaderCheckCache();
    try {
      const res = checkFile(tsFile);
      const e2009 = res.diagnostics.filter((d) => d.code === "E2009");
      expect(e2009.length).toBe(1);
      expect(e2009[0]?.data?.ctype).toBe("NoSuchHcType");
    } finally {
      if (prevPkg === undefined) delete process.env.PKG_CONFIG_PATH;
      else process.env.PKG_CONFIG_PATH = prevPkg;
      clearHeaderCheckCache();
    }
  });
});
