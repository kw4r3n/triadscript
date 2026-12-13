import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import { trap, type Arena, type Pool, type Vec } from "@kw4r3n/triad-core";
import { RT_KERNEL_SYMBOL, createHostAlloc, reclaimTransferTokens } from "@kw4r3n/triad-core/internal";
import {
  BUNDLED_CORE_ENTRY,
  CONSUME_OWNED_STRUCT_SYMBOL,
  CTypeRegistry,
  LIVE_ALLOCS_SYMBOL,
  LIVE_MANAGED_HANDLES_SYMBOL,
  MATERIALIZE_NATIVE_SYMBOL,
  NativeBuildError,
  PACK_HANDLE_SYMBOL,
  RECLAIM_RING_TOKEN_SYMBOL,
  SET_ALLOC_BUDGET_SYMBOL,
  UNPACK_HANDLE_SYMBOL,
  WASM_CFLAGS,
  WASM_LDFLAGS,
  applyProvedChecksToIr,
  cFnName,
  checkFile,
  clearHeaderCheckCache,
  emitCCore,
  emitNodeAddonC,
  emitWasmBundle,
  loadWasmModule,
  lowerFileToIr,
  proveFile,
  proveIrModule,
  runTestFile,
  sanitizeCflags,
  sanitizeLdflags,
  shutdownSmt,
} from "../src/index.ts";
import type { IrFn, IrModule } from "../src/ir.ts";
import { runSmtBatch } from "../src/smt.ts";
import {
  arenaBufT,
  canonicalStrictTypeKey,
  cstructT,
  numT,
  optionT,
  poolT,
  recordT,
  sliceT,
  vecT,
} from "../src/strict-types.ts";
import {
  ASAN_CFLAGS,
  HAS_ASAN,
  TEST_ASAN_OPTIONS,
  compileTestNodeAddon,
  createTempDirFactory,
  expectBuildError,
  expectTrapCode,
  hasClang,
  resolveTestWasmTools,
  writeNodeShim,
} from "./helpers.ts";

const makeTempDir = createTempDirFactory("triad-review-pc-");
const req = createRequire(import.meta.url);
const origPkgConfigPath = process.env.PKG_CONFIG_PATH;
const origCc = process.env.CC;

afterEach(() => {
  if (origPkgConfigPath === undefined) delete process.env.PKG_CONFIG_PATH;
  else process.env.PKG_CONFIG_PATH = origPkgConfigPath;
  if (origCc === undefined) delete process.env.CC;
  else process.env.CC = origCc;
  clearHeaderCheckCache();
});

afterAll(async () => {
  await shutdownSmt();
});

function writeTsconfig(dir: string): void {
  writeFileSync(
    join(dir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2024",
          lib: ["ES2024", "ESNext.Disposable"],
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          allowImportingTsExtensions: true,
          types: [],
          paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] },
        },
        include: ["*.ts", "*.c.d.ts"],
      },
      null,
      2,
    ),
  );
}

function makeFakeCPkg(
  dir: string,
  pkgName: string,
  headerName: string,
  headerBody: string,
): { readonly pcDir: string } {
  const incDir = join(dir, "include");
  const pcDir = join(dir, "pkgconfig");
  mkdirSync(incDir, { recursive: true });
  mkdirSync(pcDir, { recursive: true });
  writeFileSync(join(incDir, headerName), headerBody);
  writeFileSync(
    join(pcDir, `${pkgName}.pc`),
    `Name: ${pkgName}\nDescription: test pkg\nVersion: 1.0.0\nCflags: -I${incDir.replaceAll("\\", "/")}\nLibs:\n`,
  );
  return { pcDir };
}

function compileWasmAddon(dir: string, name: string, file: string) {
  const lowered = lowerFileToIr(file);
  expect(lowered.diagnostics).toEqual([]);
  const ir = lowered.ir!;
  const bundle = emitWasmBundle(ir);
  const srcPath = join(dir, `${name}.c`);
  const objPath = join(dir, `${name}.o`);
  const wasmPath = join(dir, `${name}.wasm`);
  writeFileSync(srcPath, bundle.code);
  const { clang: wasmClang, wasmLd } = resolveTestWasmTools();
  execFileSync(wasmClang, [...WASM_CFLAGS, "-c", srcPath, "-o", objPath], { stdio: "pipe" });
  execFileSync(wasmLd, [...WASM_LDFLAGS, objPath, "-o", wasmPath], { stdio: "pipe" });
  return loadWasmModule(wasmPath, bundle.schema);
}

function compileNapiAddon(dir: string, name: string, file: string) {
  const lowered = lowerFileToIr(file);
  expect(lowered.diagnostics).toEqual([]);
  const cSrc = emitNodeAddonC(lowered.ir!);
  const srcPath = join(dir, `${name}.c`);
  const outPath = join(dir, `${name}.node`);
  writeFileSync(srcPath, cSrc);
  compileTestNodeAddon({ srcPath, outPath, cc: hasClang() ? "clang" : undefined });
  return req(outPath) as {
    createInstance(opts?: { trap?: typeof trap }): Record<PropertyKey, (...a: unknown[]) => unknown>;
  };
}

describe("Codegen & Prover review regressions", () => {
  test("4.1.1 mutated non-Mut callee param in ensures is NOT falsely proved at call site", async () => {
    const dir = makeTempDir("triad-411-");
    writeTsconfig(dir);
    const file = join(dir, "mut_param.ts");
    writeFileSync(
      file,
      `import { divTrunc, ensures, i32, type i32 as I32 } from "@kw4r3n/triad-core";

function mutateParam(x: I32): I32 {
  "use rt";
  ensures((r: I32) => r === x + i32(1));
  x = i32(-1);
  return i32(0);
}

export function caller(): I32 {
  "use rt";
  const r = mutateParam(i32(1));
  return divTrunc(i32(10), r);
}
`,
    );

    const res = await proveFile(file, { cache: false });
    const callerRes = res.functions.find((f) => f.fn === "caller");
    expect(callerRes).toBeDefined();
    const divObl = callerRes!.obligations.find((o) => o.kind === "T007");
    expect(divObl).toBeDefined();
    expect(divObl!.status).not.toBe("proved");

    const ir = lowerFileToIr(file).ir!;
    const pr = await proveIrModule(ir, { cache: false });
    const applied = applyProvedChecksToIr(ir, pr.proved);
    const irCaller = applied.ir.fns.find((f) => f.sourceName === "caller")!;
    const retStmt = irCaller.body.find((s) => s.k === "return");
    expect(retStmt?.k === "return" && retStmt.value?.k === "bin" && retStmt.value.checked).toBe(true);
  });

  test("4.1.2 dead-branch bitwise in ensures does NOT poison caller state to falsely prove divTrunc(10, 0)", async () => {
    const dir = makeTempDir("triad-412-");
    writeTsconfig(dir);
    const file = join(dir, "dead_bit.ts");
    writeFileSync(
      file,
      `import { divTrunc, ensures, i32, u32, type i32 as I32, type u32 as U32 } from "@kw4r3n/triad-core";

function deadBitwiseCallee(x: U32, y: U32): U32 {
  "use rt";
  ensures((_r: U32) => (x === u32(0) ? true : ((x - u32(1)) & y) <= y));
  return u32(1);
}

export function callerDeadBitwise(y: U32): I32 {
  "use rt";
  void deadBitwiseCallee(u32(0), y);
  return divTrunc(i32(10), i32(0));
}

export function deadArmInBody(x: U32, y: U32): I32 {
  "use rt";
  if (x === u32(0) && x === u32(1)) {
    const _b = x & y;
    void _b;
  }
  return divTrunc(i32(10), i32(0));
}
`,
    );

    const res = await proveFile(file, { cache: false });
    const callerRes = res.functions.find((f) => f.fn === "callerDeadBitwise");
    expect(callerRes).toBeDefined();
    const divObl = callerRes!.obligations.find((o) => o.kind === "T007");
    expect(divObl?.status).not.toBe("proved");
    expect(divObl?.status).toBe("unknown");

    const bodyRes = res.functions.find((f) => f.fn === "deadArmInBody");
    expect(bodyRes?.obligations.find((o) => o.kind === "T007")?.status).toBe("failed");
  });

  test("4.1.3 contracts with panic / pool.get / trapping callees are NOT stripped and retain RT trap sites", async () => {
    const dir = makeTempDir("triad-413-");
    writeTsconfig(dir);
    const file = join(dir, "contract_traps.ts");
    writeFileSync(
      file,
      `import {
  ensures,
  i32,
  invariant,
  panic,
  requires,
  type Handle,
  type Pool,
  type Ref,
  type i32 as I32,
} from "@kw4r3n/triad-core";

export function poolGetInContracts(p: Ref<Pool<I32>>, h: Handle<I32>, n: I32): I32 {
  "use rt";
  ensures((_r: I32) => p.get(h) >= i32(0) || true);
  let i = i32(0);
  while (i < n) {
    invariant(p.get(h) >= i32(0) || true);
    i = i + i32(1);
  }
  return i;
}

function trappingInner(x: I32): I32 {
  "use rt";
  if (x < i32(0)) panic("inner trap");
  return x;
}

function trappingMiddle(x: I32): I32 {
  "use rt";
  return trappingInner(x);
}

function privateReqWithTrap(x: I32): I32 {
  "use rt";
  requires(trappingMiddle(x) >= i32(0) || true);
  return x;
}

export function callerOfTrapping(x: I32): I32 {
  "use rt";
  ensures((r: I32) => trappingMiddle(r) >= i32(0) || true);
  return privateReqWithTrap(x);
}
`,
    );

    const lowered = lowerFileToIr(file);
    expect(lowered.diagnostics).toEqual([]);
    const ir = lowered.ir!;
    const pr = await proveIrModule(ir, { cache: false });

    const poolFn = pr.functions.find((f) => f.fn === "poolGetInContracts")!;
    expect(poolFn.remainingRtTrapSites?.some((s) => s.code === "T005")).toBe(true);
    expect(poolFn.remainingRtTrapSites?.some((s) => s.code === "T010")).toBe(true);
    expect(poolFn.remainingRtTrapSites?.some((s) => s.code === "T011")).toBe(true);

    const privReqFn = pr.functions.find((f) => f.fn === "privateReqWithTrap")!;
    expect(pr.proved.provedPrivateRequires.has("privateReqWithTrap")).toBe(false);
    expect(privReqFn.remainingRtTrapSites?.some((s) => s.code === "T004")).toBe(true);

    const callerFn = pr.functions.find((f) => f.fn === "callerOfTrapping")!;
    expect(callerFn.remainingRtTrapSites?.some((s) => s.code === "T005")).toBe(true);

    const applied = applyProvedChecksToIr(ir, pr.proved);
    for (const fnName of ["poolGetInContracts", "callerOfTrapping"]) {
      const fn = applied.ir.fns.find((f) => f.sourceName === fnName)!;
      expect(fn.ensures.every((e) => e.checked !== false)).toBe(true);
    }
    const cCode = emitCCore(applied.ir);
    expect(cCode).toContain("trappingInner");

    // Cache hit pass must preserve the exact same contract-trap protection & remainingRtTrapSites
    const cacheFile = join(dir, ".triad-cache", "prove.json");
    const missRun = await proveIrModule(ir, { cache: true, cacheFile });
    const hitRun = await proveIrModule(ir, { cache: true, cacheFile });
    expect(hitRun.functions.every((f) => f.cached)).toBe(true);
    expect(hitRun.proved.provedPrivateRequires.has("privateReqWithTrap")).toBe(false);
    expect(hitRun.functions.find((f) => f.fn === "callerOfTrapping")!.remainingRtTrapSites).toEqual(
      missRun.functions.find((f) => f.fn === "callerOfTrapping")!.remainingRtTrapSites,
    );

    // Synthetic IR: direct `panic` inside `ensures` / `invariant` must fail T005/T010 and keep checks
    const i32Ty = numT("i32");
    const pos = { line: 1, col: 1 };
    const xSlot = { id: 1, name: "x", ty: i32Ty, isParam: true };
    const rSlot = { id: 2, name: "r", ty: i32Ty, isParam: false };
    const panicExpr = { k: "panic", ty: { k: "bool" }, message: "boom", pos } as const;
    const panicIrFn: IrFn = {
      name: "synth_panic_contract",
      sourceName: "synth_panic_contract",
      file,
      layer: "rt",
      unsafe: false,
      externallyCallable: true,
      params: [xSlot],
      ret: i32Ty,
      slots: [xSlot, rSlot],
      ownedSlots: [],
      ensures: [
        {
          pos,
          resultSlot: 2,
          body: [{ k: "return", value: panicExpr, drops: [] }],
          checked: true,
        },
      ],
      body: [{ k: "return", value: { k: "var", slot: 1, ty: i32Ty }, drops: [] }],
    };
    const synthMod: IrModule = {
      fns: [panicIrFn],
      fileExports: new Map(),
      irNameByKey: new Map(),
    };
    const synthPr = await proveIrModule(synthMod, { cache: false });
    const synthRes = synthPr.functions[0]!;
    expect(synthRes.summary.failed).toBeGreaterThanOrEqual(1);
    expect(synthRes.remainingRtTrapSites?.some((s) => s.code === "T005")).toBe(true);
    expect(synthRes.remainingRtTrapSites?.some((s) => s.code === "T006")).toBe(true);
    const synthApplied = applyProvedChecksToIr(synthMod, synthPr.proved);
    expect(synthApplied.ir.fns[0]!.ensures[0]!.checked).not.toBe(false);
  });

  test("4.2.1 inexact callee contract propagates pathExact=false into caller (demoting impossible check to unknown)", async () => {
    const dir = makeTempDir("triad-421-");
    writeTsconfig(dir);
    const file = join(dir, "inexact_contract.ts");
    writeFileSync(
      file,
      `import { divTrunc, ensures, i32, type i32 as I32 } from "@kw4r3n/triad-core";

function helperMut(x: I32): I32 {
  "use rt";
  ensures((_r: I32) => x === i32(1));
  x = i32(1);
  return x;
}

export function callerInexact(): I32 {
  "use rt";
  void helperMut(i32(0));
  return divTrunc(i32(10), i32(0));
}
`,
    );

    const res = await proveFile(file, { cache: false });
    const callerRes = res.functions.find((f) => f.fn === "callerInexact");
    expect(callerRes).toBeDefined();
    const divObl = callerRes!.obligations.find((o) => o.kind === "T007");
    expect(divObl).toBeDefined();
    expect(divObl!.status).toBe("unknown");
    expect(divObl!.counterexample).toBeUndefined();
  });

  test("3.1 & 3.5 headercheck validates unsigned const without + promotion and rejects void/printf/SEEK_SET in Ptr.sizeOf", () => {
    const dir = makeTempDir("triad-31-35-hc-");
    const pkg = makeFakeCPkg(
      dir,
      "triad_hdr_rev",
      "hdr_rev.h",
      `#ifndef HDR_REV_H
#define HDR_REV_H
#include <stdint.h>
#include <stdio.h>
extern const uint8_t EXT_U8;
#endif
`,
    );
    process.env.PKG_CONFIG_PATH = pkg.pcDir;

    // Valid u8 declaration + bad Ptr.sizeOf sites (tested together so spec stays ok and sizeOf probes run)
    const okDir = join(dir, "ok");
    mkdirSync(okDir);
    writeTsconfig(okDir);
    writeFileSync(
      join(okDir, "ok.c.d.ts"),
      `declare module "c:triad_hdr_rev:hdr_rev.h" {
  import type { u8 } from "@kw4r3n/triad-core";
  export const EXT_U8: u8;
}
`,
    );
    const okApp = join(okDir, "app.ts");
    writeFileSync(
      okApp,
      `import { EXT_U8 } from "c:triad_hdr_rev:hdr_rev.h";
import type { u8 } from "@kw4r3n/triad-core";
export function getExt(): u8 { "use owned"; "use unsafe"; return EXT_U8; }
`,
    );
    expect(checkFile(okApp).diagnostics.filter((d) => d.code === "E2009")).toEqual([]);

    const szApp = join(okDir, "bad_sizeof.ts");
    writeFileSync(
      szApp,
      `import { Ptr, type CType, type u8, type usize } from "@kw4r3n/triad-core";
import { EXT_U8 } from "c:triad_hdr_rev:hdr_rev.h";
export function getExt(): u8 { "use owned"; "use unsafe"; return EXT_U8; }
export function szVoid(): usize { "use owned"; return Ptr.sizeOf<CType<"void">>(); }
export function szPrintf(): usize { "use owned"; return Ptr.sizeOf<CType<"printf">>(); }
export function szSeek(): usize { "use owned"; return Ptr.sizeOf<CType<"SEEK_SET">>(); }
`,
    );
    const szE2009 = checkFile(szApp).diagnostics.filter((d) => d.code === "E2009");
    expect(szE2009.some((d) => d.message.includes("'void'"))).toBe(true);
    expect(szE2009.some((d) => d.message.includes("'printf'"))).toBe(true);
    expect(szE2009.some((d) => d.message.includes("'SEEK_SET'"))).toBe(true);

    // Invalid i8 declaration (would pass if signedness probe had `+`)
    const badDir = join(dir, "bad");
    mkdirSync(badDir);
    writeTsconfig(badDir);
    writeFileSync(
      join(badDir, "bad.c.d.ts"),
      `declare module "c:triad_hdr_rev:hdr_rev.h" {
  import type { i8 } from "@kw4r3n/triad-core";
  export const EXT_U8: i8;
}
`,
    );
    const badApp = join(badDir, "app.ts");
    writeFileSync(
      badApp,
      `import type { i8 } from "@kw4r3n/triad-core";
import { EXT_U8 } from "c:triad_hdr_rev:hdr_rev.h";
export function badConst(): i8 { "use owned"; "use unsafe"; return EXT_U8; }
`,
    );
    const badE2009 = checkFile(badApp).diagnostics.filter((d) => d.code === "E2009");
    expect(badE2009.some((d) => d.message.includes("EXT_U8"))).toBe(true);
  });

  test("3.2, 3.3, 3.4 Wasm unpackPayload overflow/non-u32 traps, prototype/NUL classKey & rtKernel rejection, and SAB Ring claim/reclaim guards", () => {
    const dir = makeTempDir("triad-3234-wasm-");
    writeTsconfig(dir);
    const tsFile = join(dir, "wasm_hard.ts");
    writeFileSync(
      tsFile,
      `import {
  Arena,
  OwnedStruct,
  Pool,
  Ring,
  Vec,
  f32,
  i32,
  rtAudioKernel,
  usize,
  type Alloc,
  type Arena as ArenaT,
  type Mut,
  type Pool as PoolT,
  type RingPair,
  type Slice,
} from "@kw4r3n/triad-core";

export function makeVec(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, usize(2), i32(7));
}
export function makePool(alloc: Alloc): PoolT<i32> {
  "use owned";
  return Pool.create<i32>(alloc, usize(4));
}
export function makeArena(alloc: Alloc): ArenaT {
  "use owned";
  return Arena.create(alloc, usize(64));
}
export function makeBox(): OwnedStruct<{ x: i32 }> {
  "use owned";
  return OwnedStruct.create<{ x: i32 }>({ x: i32(5) });
}
export function makePair(alloc: Alloc): RingPair<i32> {
  "use owned";
  return Ring.create<i32>(alloc, usize(4));
}
function renderFn(_st: Mut<Vec<f32>>, _out: Mut<Slice<f32>>, _frames: usize): void {
  "use rt";
}
export function mkF32Vec(alloc: Alloc): Vec<f32> {
  "use owned";
  return Vec.filled<f32>(alloc, usize(1), f32(0));
}
export const k = rtAudioKernel(renderFn);
`,
    );

    const addon = compileWasmAddon(dir, "wasm_hard", tsFile);
    const inst = addon.createInstance({ trap }) as Record<PropertyKey, (...a: unknown[]) => unknown>;
    const instB = addon.createInstance({ trap }) as Record<PropertyKey, (...a: unknown[]) => unknown>;
    const alloc = createHostAlloc();

    // 3.3: prototype key "toString" and NUL byte in classKey / rtKernel rejected
    expectTrapCode(() => inst[UNPACK_HANDLE_SYMBOL]!({ classKey: "toString" }), "T003");
    const box = inst.makeBox!();
    const boxTok = inst[PACK_HANDLE_SYMBOL]!(box, []) as { classKey: string };
    expectTrapCode(() => inst[UNPACK_HANDLE_SYMBOL]!({ ...boxTok, classKey: `${boxTok.classKey}\0x` }), "T003");
    expectTrapCode(() => inst[RT_KERNEL_SYMBOL]!("__proto__"), "T006");
    expectTrapCode(() => inst[RT_KERNEL_SYMBOL]!("constructor\0"), "T006");

    // 3.2: unpackPayload validates u32 and checks nbytes >= 2^32
    const v = inst.makeVec!(alloc) as Vec<number>;
    const vTok = inst[PACK_HANDLE_SYMBOL]!(v, []) as Record<string, unknown>;
    expectTrapCode(() => inst[UNPACK_HANDLE_SYMBOL]!({ ...vTok, len: 0x4000_0000 }), "T006");
    expectTrapCode(() => inst[UNPACK_HANDLE_SYMBOL]!({ ...vTok, len: -1 }), "T003");
    expectTrapCode(() => inst[UNPACK_HANDLE_SYMBOL]!({ ...vTok, cap: 1.5 }), "T003");
    const vOk = inst[UNPACK_HANDLE_SYMBOL]!(vTok) as Vec<number>;
    vOk.dispose();

    const p = inst.makePool!(alloc) as Pool<number>;
    const pTok = inst[PACK_HANDLE_SYMBOL]!(p, []) as Record<string, unknown>;
    expectTrapCode(() => inst[UNPACK_HANDLE_SYMBOL]!({ ...pTok, freeTop: -1 }), "T003");
    const pOk = inst[UNPACK_HANDLE_SYMBOL]!(pTok) as Pool<number>;
    pOk.dispose();

    const a = inst.makeArena!(alloc) as Arena;
    const aTok = inst[PACK_HANDLE_SYMBOL]!(a, []) as Record<string, unknown>;
    expectTrapCode(() => inst[UNPACK_HANDLE_SYMBOL]!({ ...aTok, cap: 0xffff_fffe }), "T006");
    expectTrapCode(() => inst[UNPACK_HANDLE_SYMBOL]!({ ...aTok, offset: 0x1_0000_0000 }), "T003");
    const aOk = inst[UNPACK_HANDLE_SYMBOL]!(aTok) as Arena;
    aOk.dispose();

    // 3.2: renderBoxState samples > 0x3fffffff overflow guard
    const kern = inst[RT_KERNEL_SYMBOL]!("renderFn") as {
      init(s: unknown): { render(out: Float32Array, frames: number): void; dispose(): void };
    };
    const stVec = inst.mkF32Vec!(alloc);
    const rtBox = kern.init(stVec);
    const hugeOut = new Float32Array(0);
    Object.defineProperty(hugeOut, "length", { value: 0x4000_0000 });
    expectTrapCode(() => rtBox.render(hugeOut, 0), "T006");
    rtBox.dispose();

    // 3.4: SAB Ring double-unpack and post-unpack/double reclaim guards
    const pair1 = inst.makePair!(alloc);
    const { tx: tx1, rx: rx1 } = inst[CONSUME_OWNED_STRUCT_SYMBOL]!(pair1) as {
      tx: { dispose(): void };
      rx: unknown;
    };
    const rxTok = inst[PACK_HANDLE_SYMBOL]!(rx1, []) as { sab: SharedArrayBuffer } & Record<string, unknown>;
    const ctrl1 = new Int32Array(rxTok.sab, 0, 36);
    expect(Atomics.load(ctrl1, 32)).toBe(2);
    const rxUnpacked = instB[UNPACK_HANDLE_SYMBOL]!(rxTok) as { dispose(): void };
    // Second unpack of same SAB rx token must fail
    expectTrapCode(() => instB[UNPACK_HANDLE_SYMBOL]!(rxTok), "T003");
    // Reclaiming already-unpacked SAB rx token must be ignored and must NOT decrement refcount
    inst[RECLAIM_RING_TOKEN_SYMBOL]!(rxTok);
    expect(Atomics.load(ctrl1, 32)).toBe(2);
    rxUnpacked.dispose();
    expect(Atomics.load(ctrl1, 32)).toBe(1);
    tx1.dispose();
    expect(Atomics.load(ctrl1, 32)).toBe(0);

    // Reclaiming an unclaimed token twice: second attempt must NOT decrement refcount again
    const pair2 = inst.makePair!(alloc);
    const { tx: tx2, rx: rx2 } = inst[CONSUME_OWNED_STRUCT_SYMBOL]!(pair2) as {
      tx: { dispose(): void };
      rx: unknown;
    };
    const rx2Tok = inst[PACK_HANDLE_SYMBOL]!(rx2, []) as { sab: SharedArrayBuffer } & Record<string, unknown>;
    const ctrl2 = new Int32Array(rx2Tok.sab, 0, 36);
    inst[RECLAIM_RING_TOKEN_SYMBOL]!(rx2Tok);
    expect(Atomics.load(ctrl2, 32)).toBe(1);
    inst[RECLAIM_RING_TOKEN_SYMBOL]!(rx2Tok);
    expect(Atomics.load(ctrl2, 32)).toBe(1);
    expectTrapCode(() => instB[UNPACK_HANDLE_SYMBOL]!(rx2Tok), "T003");
    tx2.dispose();
    expect(Atomics.load(ctrl2, 32)).toBe(0);

    // Round 1 (Finding 4): cross-realm reclaimTransferTokens enforces ctrl[35] CAS even with inst === undefined
    const pair3 = inst.makePair!(alloc);
    const { tx: tx3, rx: rx3 } = inst[CONSUME_OWNED_STRUCT_SYMBOL]!(pair3) as {
      tx: { dispose(): void };
      rx: unknown;
    };
    const rx3Tok = inst[PACK_HANDLE_SYMBOL]!(rx3, []) as { sab: SharedArrayBuffer } & Record<string, unknown>;
    const ctrl3 = new Int32Array(rx3Tok.sab, 0, 40);
    const realmCloneA = { ...rx3Tok };
    const realmCloneB = { ...rx3Tok };
    reclaimTransferTokens(realmCloneA, undefined);
    expect(Atomics.load(ctrl3, 32)).toBe(1);
    reclaimTransferTokens(realmCloneB, inst as never);
    expect(Atomics.load(ctrl3, 32)).toBe(1);
    expectTrapCode(() => instB[UNPACK_HANDLE_SYMBOL]!(rx3Tok), "T003");
    tx3.dispose();
    expect(Atomics.load(ctrl3, 32)).toBe(0);
    // Undersized SAB token must not throw RangeError
    reclaimTransferTokens(
      { __triadPackedHandle: true, kind: "ringRx", backend: "wasm", mode: "sab", sab: new SharedArrayBuffer(16) },
      undefined,
    );

    expect(inst[LIVE_ALLOCS_SYMBOL]!()).toBe(0);
    expect(instB[LIVE_ALLOCS_SYMBOL]!()).toBe(0);
    expect(inst[LIVE_MANAGED_HANDLES_SYMBOL]!()).toBe(0);

    // 3.8: setAllocBudget clamps NaN/Infinity/out-of-range doubles without RangeError or UB
    const prevBudget = inst[SET_ALLOC_BUDGET_SYMBOL]!(Number.NaN, 1e30, false) as {
      prevLiveLimit: number;
      prevTotalLimit: number;
      prevForbidAny: boolean;
    };
    const nextBudget = inst[SET_ALLOC_BUDGET_SYMBOL]!(-1e30, Number.POSITIVE_INFINITY, false) as {
      prevLiveLimit: number;
      prevTotalLimit: number;
      prevForbidAny: boolean;
    };
    expect(nextBudget.prevLiveLimit).toBe(prevBudget.prevLiveLimit);
    expect(nextBudget.prevTotalLimit).toBeGreaterThan(0);
    inst[SET_ALLOC_BUDGET_SYMBOL]!(prevBudget.prevLiveLimit, prevBudget.prevTotalLimit, prevBudget.prevForbidAny);
  });

  test("3.3 & 3.7 N-API exact-length/NUL rejection and frozen Ring token unpack/reclaim without pending JS exception", () => {
    const dir = makeTempDir("triad-3337-napi-");
    writeTsconfig(dir);
    const tsFile = join(dir, "napi_hard.ts");
    writeFileSync(
      tsFile,
      `import { OwnedStruct, Ring, i32, rtAudioKernel, usize, type Alloc, type Mut, type RingPair, type Slice, type f32 } from "@kw4r3n/triad-core";

export function makeBox(): OwnedStruct<{ x: i32 }> {
  "use owned";
  return OwnedStruct.create<{ x: i32 }>({ x: i32(1) });
}
export function makePair(alloc: Alloc): RingPair<i32> {
  "use owned";
  return Ring.create<i32>(alloc, usize(4));
}
function napiKern(_st: Mut<OwnedStruct<{ x: i32 }>>, _out: Mut<Slice<f32>>, _frames: usize): void {
  "use rt";
}
export const k = rtAudioKernel(napiKern);
`,
    );

    const addon = compileNapiAddon(dir, "napi_hard", tsFile);
    const inst = addon.createInstance({ trap });
    const instB = addon.createInstance({ trap });
    const alloc = createHostAlloc();

    // 3.3: NUL-byte in classKey and kernelId must be rejected cleanly
    const box = inst.makeBox!();
    const boxTok = inst[PACK_HANDLE_SYMBOL]!(box, []) as { classKey: string };
    expectTrapCode(() => inst[UNPACK_HANDLE_SYMBOL]!({ ...boxTok, classKey: `${boxTok.classKey}\0trailing` }), "T003");
    expectTrapCode(() => inst[RT_KERNEL_SYMBOL]!("napiKern\0extra"), "T006");
    expectTrapCode(() => inst[RT_KERNEL_SYMBOL]!("x".repeat(512)), "T006");

    // 3.7: frozen Ring token unpack & reclaim must clear napi_set_named_property error before continuing
    const pair1 = inst.makePair!(alloc);
    const { tx: tx1, rx: rx1 } = inst[CONSUME_OWNED_STRUCT_SYMBOL]!(pair1) as {
      tx: { dispose(): void };
      rx: unknown;
    };
    const rxTok1 = Object.freeze(inst[PACK_HANDLE_SYMBOL]!(rx1, []) as Record<string, unknown>);
    const rxB = instB[UNPACK_HANDLE_SYMBOL]!(rxTok1) as { dispose(): void };
    rxB.dispose();
    tx1.dispose();

    const pair2 = inst.makePair!(alloc);
    const { tx: tx2, rx: rx2 } = inst[CONSUME_OWNED_STRUCT_SYMBOL]!(pair2) as {
      tx: { dispose(): void };
      rx: unknown;
    };
    const rxTok2 = Object.freeze(inst[PACK_HANDLE_SYMBOL]!(rx2, []) as Record<string, unknown>);
    inst[RECLAIM_RING_TOKEN_SYMBOL]!(rxTok2);
    tx2.dispose();

    // 3.8: N-API setAllocBudget clamps NaN/Infinity/out-of-range doubles cleanly (no signed-overflow UB)
    const prevNapiBudget = inst[SET_ALLOC_BUDGET_SYMBOL]!(Number.NaN, 1e30, false) as {
      prevLiveLimit: number;
      prevTotalLimit: number;
      prevForbidAny: boolean;
    };
    const nextNapiBudget = inst[SET_ALLOC_BUDGET_SYMBOL]!(-1e30, Number.POSITIVE_INFINITY, false) as {
      prevLiveLimit: number;
      prevTotalLimit: number;
      prevForbidAny: boolean;
    };
    expect(nextNapiBudget.prevLiveLimit).toBe(prevNapiBudget.prevLiveLimit);
    expect(nextNapiBudget.prevTotalLimit).toBeGreaterThan(0);
    inst[SET_ALLOC_BUDGET_SYMBOL]!(
      prevNapiBudget.prevLiveLimit,
      prevNapiBudget.prevTotalLimit,
      prevNapiBudget.prevForbidAny,
    );

    // Ensure no lingering pending JS exception breaks subsequent N-API calls
    const okBox = inst.makeBox!() as { dispose(): void };
    okBox.dispose();
    expect(inst[LIVE_ALLOCS_SYMBOL]!()).toBe(0);
    expect(instB[LIVE_ALLOCS_SYMBOL]!()).toBe(0);
  });

  test("Round 1: trapFreeFns tracks Resource cleanupFn and cCall so trapping contract helpers are NOT stripped", async () => {
    const dir = makeTempDir("triad-r1-trapfree-");
    writeTsconfig(dir);
    const file = join(dir, "res_trap.ts");
    writeFileSync(
      file,
      `import { OwnedStruct, Resource, ensures, i32, panic, type i32 as I32 } from "@kw4r3n/triad-core";

function trapCleanup(s: OwnedStruct<{ v: I32 }>): void {
  "use owned";
  if (s.v < i32(0)) panic("cleanup trap");
}

function helperWithResource(x: I32): I32 {
  "use owned";
  using _r = Resource.own(OwnedStruct.create<{ v: I32 }>({ v: x }), trapCleanup);
  return x;
}

export function callerOfResourceHelper(x: I32): I32 {
  "use owned";
  ensures((r: I32) => (helperWithResource(r) === i32(0) && false) || r === x);
  return x;
}
`,
    );

    const lowered = lowerFileToIr(file);
    expect(lowered.diagnostics).toEqual([]);
    const ir = lowered.ir!;
    const pr = await proveIrModule(ir, { cache: false });

    const applied = applyProvedChecksToIr(ir, pr.proved);
    const irCaller = applied.ir.fns.find((f) => f.sourceName === "callerOfResourceHelper")!;
    expect(irCaller.ensures[0]!.checked).not.toBe(false);
    const cCode = emitCCore(applied.ir);
    expect(cCode).toContain("trapCleanup");

    // Synthetic IR: non-unsafe helper containing resourceDrop or cCall must NOT be in trapFreeFns
    const i32Ty = numT("i32");
    const pos = { line: 1, col: 1 };
    const xSlot = { id: 1, name: "x", ty: i32Ty, isParam: true };
    const trapCleanupFn: IrFn = {
      name: "rt_cleanup",
      sourceName: "rt_cleanup",
      file,
      layer: "rt",
      unsafe: false,
      externallyCallable: false,
      params: [xSlot],
      ret: { k: "void" },
      slots: [xSlot],
      ownedSlots: [],
      ensures: [],
      body: [{ k: "expr", expr: { k: "panic", ty: { k: "never" }, message: "boom", pos }, range: { start: pos, end: pos } }],
    };
    const resHelperFn: IrFn = {
      name: "rt_res_helper",
      sourceName: "rt_res_helper",
      file,
      layer: "rt",
      unsafe: false,
      externallyCallable: false,
      params: [xSlot],
      ret: i32Ty,
      slots: [xSlot],
      ownedSlots: [],
      ensures: [],
      body: [
        { k: "resourceDrop", slot: 1, valTy: i32Ty, cleanupFn: "rt_cleanup", pos },
        { k: "return", value: { k: "var", ty: i32Ty, slot: 1 }, drops: [] },
      ],
    };
    const cHelperFn: IrFn = {
      name: "c_helper",
      sourceName: "c_helper",
      file,
      layer: "rt",
      unsafe: false,
      externallyCallable: false,
      params: [xSlot],
      ret: i32Ty,
      slots: [xSlot],
      ownedSlots: [],
      ensures: [],
      body: [
        {
          k: "return",
          value: { k: "cCall", ty: i32Ty, cName: "c_ext", paramTypes: [], args: [], pos },
          drops: [],
        },
      ],
    };
    const mkCaller = (name: string, callee: string): IrFn => ({
      name,
      sourceName: name,
      file,
      layer: "rt",
      unsafe: false,
      externallyCallable: true,
      params: [xSlot],
      ret: i32Ty,
      slots: [xSlot],
      ownedSlots: [],
      ensures: [
        {
          pos,
          resultSlot: 1,
          checked: true,
          body: [
            {
              k: "return",
              value: {
                k: "bin",
                ty: { k: "bool" },
                op: "||",
                checked: false,
                pos,
                left: {
                  k: "bin",
                  ty: { k: "bool" },
                  op: "&&",
                  checked: false,
                  pos,
                  left: {
                    k: "bin",
                    ty: { k: "bool" },
                    op: "===",
                    checked: false,
                    pos,
                    left: {
                      k: "call",
                      ty: i32Ty,
                      fn: callee,
                      args: [{ expr: { k: "var", ty: i32Ty, slot: 1 }, mode: "copy", asSlice: false }],
                      pos,
                    },
                    right: { k: "lit", ty: i32Ty, value: 0 },
                  },
                  right: { k: "lit", ty: { k: "bool" }, value: false },
                },
                right: {
                  k: "bin",
                  ty: { k: "bool" },
                  op: "===",
                  checked: false,
                  pos,
                  left: { k: "var", ty: i32Ty, slot: 1 },
                  right: { k: "var", ty: i32Ty, slot: 1 },
                },
              },
              drops: [],
            },
          ],
        },
      ],
      body: [{ k: "return", value: { k: "var", ty: i32Ty, slot: 1 }, drops: [] }],
    });
    const mod: IrModule = {
      fns: [trapCleanupFn, resHelperFn, cHelperFn, mkCaller("caller_res", "rt_res_helper"), mkCaller("caller_c", "c_helper")],
      fileExports: new Map(),
      irNameByKey: new Map(),
    };
    const synthPr = await proveIrModule(mod, { cache: false });
    expect(
      synthPr.functions.find((f) => f.fn === "caller_res")!.remainingRtTrapSites?.some((s) => s.code === "T005"),
    ).toBe(true);
    expect(
      synthPr.functions.find((f) => f.fn === "caller_c")!.remainingRtTrapSites?.some((s) => s.code === "T005"),
    ).toBe(true);
    const synthApplied = applyProvedChecksToIr(mod, synthPr.proved);
    expect(synthApplied.ir.fns[3]!.ensures[0]!.checked).not.toBe(false);
    expect(synthApplied.ir.fns[4]!.ensures[0]!.checked).not.toBe(false);
  });

  test("Round 1: shutdownSmt drains queued runWasm before tearing down Wasm threads", async () => {
    const prevSmt = process.env.TRIAD_SMT;
    process.env.TRIAD_SMT = "wasm";
    try {
      await shutdownSmt();
      const pending = runSmtBatch(
        "(declare-const x Int)",
        [{ assertion: "(and (> x 0) (< x 0))" }],
        { logic: "QF_LIA" },
      );
      await shutdownSmt();
      const res = await pending;
      expect(res.map((r) => r.status)).toEqual(["unsat"]);
      await shutdownSmt();
    } finally {
      if (prevSmt === undefined) delete process.env.TRIAD_SMT;
      else process.env.TRIAD_SMT = prevSmt;
    }
  });

  test("Round 2: cvc5 multi-query batch elapsed > 0.9*timeoutMs preserves genuine unknown without false timeout rewrite", async () => {
    const dir = makeTempDir("triad-r2-cvc5-");
    const argsLog = join(dir, "cvc5-args.log");
    const cvc5Shim = writeNodeShim(
      dir,
      "fake-cvc5-slow",
      `import { appendFileSync, readFileSync } from "node:fs";
if (process.argv.includes("--version")) {
  console.log("FakeCvc5 2.0");
  process.exit(0);
}
appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
const input = readFileSync(0, "utf8");
const end = Date.now() + 70;
while (Date.now() < end) {}
for (const m of input.matchAll(/\\(echo "(__TRIAD_Q_\\d+__)"\\)/g)) {
  console.log('"' + m[1] + '"');
  console.log("unknown");
}
`,
    );

    const prevSmt = process.env.TRIAD_SMT;
    process.env.TRIAD_SMT = cvc5Shim;
    try {
      const multi = await runSmtBatch(
        "(declare-const x Int)",
        [
          { assertion: "(= (* x x) 2)" },
          { assertion: "(= (* x x) 3)" },
        ],
        { logic: "QF_NIA", timeoutMs: 40 },
      );
      expect(multi.map((r) => r.status)).toEqual(["unknown", "unknown"]);

      const single = await runSmtBatch(
        "(declare-const x Int)",
        [{ assertion: "(= (* x x) 2)" }],
        { logic: "QF_NIA", timeoutMs: 40 },
      );
      expect(single.map((r) => r.status)).toEqual(["timeout"]);

      const logged = readFileSync(argsLog, "utf8");
      expect(logged).toContain('"--produce-models"');
    } finally {
      if (prevSmt === undefined) delete process.env.TRIAD_SMT;
      else process.env.TRIAD_SMT = prevSmt;
    }
  });

  test("Tier 1 C/Wasm boundary fixes: Wasm materializeNative catch drop, N-API direct write + reclaim pending exception + trapBus drain, RtAudioBox receiver, txPort postMessage guard", async () => {
    const dir = makeTempDir("triad-t1-boundary-");
    writeTsconfig(dir);
    const tsFile = join(dir, "t1_boundary.ts");
    writeFileSync(
      tsFile,
      `import {
  OwnedStruct,
  Ring,
  Vec,
  f32,
  i32,
  rtAudioKernel,
  usize,
  type Alloc,
  type Mut,
  type OwnedStruct as OwnedStructT,
  type RingPair,
  type RingTx,
  type Slice,
} from "@kw4r3n/triad-core";

export function makeVec(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, usize(2), i32(9));
}
export function makeState(alloc: Alloc): OwnedStructT<{ v: Vec<i32>; x: i32 }> {
  "use owned";
  return OwnedStruct.create<{ v: Vec<i32>; x: i32 }>({ v: makeVec(alloc), x: i32(1) });
}
export function makePair(alloc: Alloc): RingPair<i32> {
  "use owned";
  return Ring.create<i32>(alloc, usize(4));
}
export function sendOne(tx: Mut<RingTx<i32>>, val: i32): boolean {
  "use owned";
  return tx.push(val);
}
export function mkF32Vec(alloc: Alloc): Vec<f32> {
  "use owned";
  return Vec.filled<f32>(alloc, usize(1), f32(0));
}
function renderVec(_st: Mut<Vec<f32>>, _out: Mut<Slice<f32>>, _frames: usize): void {
  "use rt";
}
function renderScalar(_st: f32, _out: Mut<Slice<f32>>, _frames: usize): void {
  "use rt";
}
export const kVec = rtAudioKernel(renderVec);
export const kScalar = rtAudioKernel(renderScalar);
`,
    );

    const alloc = createHostAlloc();
    const stateKey = canonicalStrictTypeKey(
      recordT(
        [
          { name: "v", type: vecT(numT("i32")), readonly: false },
          { name: "x", type: numT("i32"), readonly: false },
        ],
        true,
      ),
    );

    // 1. Wasm materializeNative ownedStruct catch drops moved fields & leaves zero leaks
    const wAddon = compileWasmAddon(dir, "t1_wasm", tsFile);
    const wInst = wAddon.createInstance({ trap }) as Record<PropertyKey, (...a: unknown[]) => unknown>;
    const vFail = wInst.makeVec!(alloc);
    expect(wInst[LIVE_ALLOCS_SYMBOL]!()).toBe(1);
    expect(wInst[LIVE_MANAGED_HANDLES_SYMBOL]!()).toBe(1);
    const origRegister = FinalizationRegistry.prototype.register;
    let failOnce = true;
    FinalizationRegistry.prototype.register = function (target, heldValue, unregisterToken) {
      if (failOnce) {
        failOnce = false;
        throw new Error("inject wrap failure");
      }
      return origRegister.call(this, target, heldValue, unregisterToken);
    };
    try {
      expect(() => wInst[MATERIALIZE_NATIVE_SYMBOL]!(stateKey, { v: vFail, x: 7 })).toThrow(/inject wrap failure/);
    } finally {
      FinalizationRegistry.prototype.register = origRegister;
    }
    expect(wInst[LIVE_ALLOCS_SYMBOL]!()).toBe(0);
    expect(wInst[LIVE_MANAGED_HANDLES_SYMBOL]!()).toBe(0);

    const vOk = wInst.makeVec!(alloc);
    const wBox = wInst[MATERIALIZE_NATIVE_SYMBOL]!(stateKey, { v: vOk, x: 7 }) as { dispose(): void };
    wBox.dispose();
    expect(wInst[LIVE_ALLOCS_SYMBOL]!()).toBe(0);
    expect(wInst[LIVE_MANAGED_HANDLES_SYMBOL]!()).toBe(0);

    // 2. N-API materializeNative direct write (single memcpy, no subtract/readd) & drainTrapBus Option 1 & triad_rt_render_c without stack_limit
    const lowered = lowerFileToIr(tsFile);
    expect(lowered.diagnostics).toEqual([]);
    const rawCSrc = emitNodeAddonC(lowered.ir!);
    const matStart = rawCSrc.indexOf("static napi_value triad_napi_materialize_native(");
    const matEnd = rawCSrc.indexOf("\nstatic ", matStart + 1);
    expect(matStart).toBeGreaterThan(-1);
    const matSrc = rawCSrc.slice(matStart, matEnd > matStart ? matEnd : undefined);
    expect(matSrc).not.toContain("nctx->core.live_managed_handles -= h->owned_allocs;");
    expect(matSrc).toContain(", NULL,");
    const rtRenderStart = rawCSrc.indexOf("static void triad_rt_render_c_");
    const rtRenderEnd = rawCSrc.indexOf("\n}", rtRenderStart);
    expect(rtRenderStart).toBeGreaterThan(-1);
    expect(rawCSrc.slice(rtRenderStart, rtRenderEnd)).not.toContain("triad_ctx_init_stack_limit");
    const patchedCSrc = rawCSrc
      .replace(
        "static napi_value triad_napi_check_trap_bus(napi_env env, napi_callback_info info) {",
        [
          "static napi_value triad_test_probe_drain_bus(napi_env env, napi_callback_info info) {",
          "  void *raw = NULL;",
          "  napi_get_cb_info(env, info, NULL, NULL, NULL, &raw);",
          "  TriadNapiCtx *nctx = (TriadNapiCtx *)raw;",
          "  TriadCtx fake = {0};",
          "  fake.trap_code = 7;",
          '  fake.trap_msg = "ext";',
          "  triad_trap_bus_publish(nctx->trap_bus, &fake);",
          '  triad_set_trap(&nctx->core, 1, 0, 0, "local", NULL);',
          "  bool r1 = triad_napi_drain_trap_bus(nctx);",
          "  uint32_t s1 = atomic_load_explicit(&nctx->trap_bus->state, memory_order_acquire);",
          "  int32_t c1 = nctx->core.trap_code;",
          "  triad_clear_trap(&nctx->core);",
          "  bool r2 = triad_napi_drain_trap_bus(nctx);",
          "  uint32_t s2 = atomic_load_explicit(&nctx->trap_bus->state, memory_order_acquire);",
          "  int32_t c2 = nctx->core.trap_code;",
          "  triad_clear_trap(&nctx->core);",
          "  napi_value out = NULL;",
          "  napi_get_boolean(env, r1 && s1 == 0u && c1 == 1 && !r2 && s2 == 0u && c2 == 0, &out);",
          "  return out;",
          "}",
          "static napi_value triad_napi_check_trap_bus(napi_env env, napi_callback_info info) {",
        ].join("\n"),
      )
      .replace(
        "  for (size_t i = 0u; i < sizeof(TRIAD_INST_SYM_HOOKS) / sizeof(TRIAD_INST_SYM_HOOKS[0]); i++) {",
        [
          '  if (!triad_napi_attach_fn(env, inst, "__probeDrainBus", triad_test_probe_drain_bus, nctx)) return NULL;',
          "  for (size_t i = 0u; i < sizeof(TRIAD_INST_SYM_HOOKS) / sizeof(TRIAD_INST_SYM_HOOKS[0]); i++) {",
        ].join("\n"),
      );
    const probeSrcPath = join(dir, "t1_napi_probe.c");
    const probeOutPath = join(dir, "t1_napi_probe.node");
    writeFileSync(probeSrcPath, patchedCSrc);
    compileTestNodeAddon({ srcPath: probeSrcPath, outPath: probeOutPath, cc: hasClang() ? "clang" : undefined });
    const cAddon = req(probeOutPath) as {
      createInstance(opts?: { trap?: typeof trap }): Record<PropertyKey, (...a: unknown[]) => unknown>;
    };
    const cInst = cAddon.createInstance({ trap });
    const cv = cInst.makeVec!(alloc);
    const cBox = cInst[MATERIALIZE_NATIVE_SYMBOL]!(stateKey, { v: cv, x: 11 }) as { dispose(): void };
    expect(cInst[LIVE_ALLOCS_SYMBOL]!()).toBe(1);
    expect(cInst[LIVE_MANAGED_HANDLES_SYMBOL]!()).toBe(1);
    cBox.dispose();
    expect(cInst[LIVE_ALLOCS_SYMBOL]!()).toBe(0);
    expect(cInst[LIVE_MANAGED_HANDLES_SYMBOL]!()).toBe(0);

    // 3. N-API drainTrapBus Option 1 first-trap-wins preserves local trap & clears bus->state == 0
    expect(cInst.__probeDrainBus!()).toBe(true);

    // 4. N-API reclaimRingToken propagates throwing getter exception cleanly without pending-exception crash
    expect(() =>
      cInst[RECLAIM_RING_TOKEN_SYMBOL]!({
        get ptr() {
          throw new Error("boom ptr");
        },
        kind: "ringTx",
      }),
    ).toThrow("boom ptr");
    expect(() =>
      cInst[RECLAIM_RING_TOKEN_SYMBOL]!({
        ptr: 0n,
        get kind() {
          throw new Error("boom kind");
        },
      }),
    ).toThrow("boom kind");
    (cInst.makeVec!(alloc) as { dispose(): void }).dispose();

    // 5. RtAudioBox receiver `this` parity (T003 on wrong `this` or mismatched kernel box)
    for (const inst of [wInst, cInst] as const) {
      const k1 = inst[RT_KERNEL_SYMBOL]!("renderVec") as {
        init(s: unknown): {
          render(out: Float32Array, frames: number): void;
          dispose(): void;
          [Symbol.dispose](): void;
        };
      };
      const k2 = inst[RT_KERNEL_SYMBOL]!("renderScalar") as {
        init(s: unknown): { dispose(): void; [Symbol.dispose](): void };
      };
      const b1 = k1.init(inst.mkF32Vec!(alloc));
      const b2 = k2.init(0);
      expect("free" in k1).toBe(false);
      expect("render" in k1).toBe(false);
      expect("free" in b1).toBe(false);
      expectTrapCode(() => b1.render.call({}, new Float32Array(2), 1), "T003");
      expectTrapCode(() => b1.render.call(b2, new Float32Array(2), 1), "T003");
      expectTrapCode(() => b1.dispose.call({}), "T003");
      expectTrapCode(() => b1[Symbol.dispose].call({}), "T003");
      expectTrapCode(() => b1.dispose.call(b2), "T003");
      expectTrapCode(() => b1[Symbol.dispose].call(b2), "T003");
      b1.dispose();
      b2.dispose();
      expect(inst[LIVE_ALLOCS_SYMBOL]!()).toBe(0);

      const b3 = k1.init(inst.mkF32Vec!(alloc));
      expect(inst[LIVE_ALLOCS_SYMBOL]!()).toBeGreaterThan(0);
      b3[Symbol.dispose]();
      expect(inst[LIVE_ALLOCS_SYMBOL]!()).toBe(0);
    }

    // 6. Wasm txPort.postMessage failure propagates without leaking inFlight, and packRing txPort/rxPort rollback closes port
    const wPort1 = wAddon.createInstance({ trap, forceMessagePortRing: true }) as Record<
      PropertyKey,
      (...a: unknown[]) => unknown
    >;
    const wPort2 = wAddon.createInstance({ trap, forceMessagePortRing: true }) as Record<
      PropertyKey,
      (...a: unknown[]) => unknown
    >;
    const pair = wPort1[CONSUME_OWNED_STRUCT_SYMBOL]!(wPort1.makePair!(alloc)) as {
      tx: { dispose(): void };
      rx: { dispose(): void };
    };
    const txTok = wPort1[PACK_HANDLE_SYMBOL]!(pair.tx, []) as {
      port: { postMessage: (...a: unknown[]) => void; close: () => void };
    };
    const origPost = txTok.port.postMessage.bind(txTok.port);
    let throwOnce = true;
    txTok.port.postMessage = (...args: unknown[]) => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error("closed port");
      }
      origPost(...args);
    };
    const tx2 = wPort2[UNPACK_HANDLE_SYMBOL]!(txTok) as { push(v: number): boolean; dispose(): void };
    expect(() => tx2.push(42)).toThrow("closed port");
    expect(tx2.push(43)).toBe(true);
    const rxTok = wPort1[PACK_HANDLE_SYMBOL]!(pair.rx, []) as { port: { close: () => void } };
    const rx2 = wPort2[UNPACK_HANDLE_SYMBOL]!(rxTok) as { dispose(): void };
    let txClosed = false;
    const origTxClose = txTok.port.close.bind(txTok.port);
    txTok.port.close = () => {
      txClosed = true;
      origTxClose();
    };
    expect(() => wPort2[PACK_HANDLE_SYMBOL]!(tx2, Object.freeze([]) as unknown as unknown[])).toThrow();
    expect(txClosed).toBe(true);
    let rxClosed = false;
    const origRxClose = rxTok.port.close.bind(rxTok.port);
    rxTok.port.close = () => {
      rxClosed = true;
      origRxClose();
    };
    expect(() => wPort2[PACK_HANDLE_SYMBOL]!(rx2, Object.freeze([]) as unknown as unknown[])).toThrow();
    expect(rxClosed).toBe(true);
    expect(wPort1[LIVE_ALLOCS_SYMBOL]!()).toBe(0);
    expect(wPort2[LIVE_ALLOCS_SYMBOL]!()).toBe(0);
  }, 30_000);

  test("Tier 1 Arena _Alignof>16 CStruct (ASan/UBSan), cfn keeps stack_limit, headercheck ENOENT + f32 constants, and non-Linux flag pruning", () => {
    const dir = makeTempDir("triad-t1-hc-arena-");
    const pkg = makeFakeCPkg(
      dir,
      "triad_t1_hc",
      "t1_hc.h",
      `#ifndef T1_HC_H
#define T1_HC_H
#include <stdint.h>
typedef struct __attribute__((aligned(32))) Align32Box {
  int32_t tag;
  int32_t val;
} Align32Box;
typedef int32_t (*T1Cb)(int32_t);
int32_t t1_call_cb(T1Cb cb, int32_t x);
#define OK_F32 1.5f
#define HUGE_F32 1e300
extern const double EXT_DBL;
extern const long double EXT_LDBL;
#endif
`,
    );
    process.env.PKG_CONFIG_PATH = pkg.pcDir;

    // 1. Arena with _Alignof(E) == 32 under ASan + UBSan + -Werror, plus cfn keeps triad_ctx_init_stack_limit
    const okDir = join(dir, "ok");
    mkdirSync(okDir);
    writeTsconfig(okDir);
    writeFileSync(
      join(okDir, "t1.c.d.ts"),
      `declare module "c:triad_t1_hc:t1_hc.h" {
  import type { CStruct, Ffi, Ptr, f32, i32 } from "@kw4r3n/triad-core";
  export type Align32Box = CStruct<{ tag: i32; val: i32 }>;
  export const OK_F32: f32;
  export function t1_call_cb(ffi: Ffi, cb: Ptr<(x: i32) => i32>, x: i32): i32;
}
`,
    );
    const okApp = join(okDir, "app.ts");
    writeFileSync(
      okApp,
      `import { cfn, f32, i32, type Ffi, type f32 as F32, type i32 as I32 } from "@kw4r3n/triad-core";
import { OK_F32, t1_call_cb, type Align32Box } from "c:triad_t1_hc:t1_hc.h";

function addOne(x: I32): I32 {
  "use rt";
  return x + i32(1);
}

export function getOkF32(ffi: Ffi): F32 {
  "use owned";
  "use unsafe";
  const _res = t1_call_cb(ffi, cfn(addOne), i32(5));
  void _res;
  return OK_F32 === f32(1.5) ? OK_F32 : f32(0);
}

export function touchBox(b: Align32Box): I32 {
  "use owned";
  "use unsafe";
  return b.val;
}
`,
    );
    expect(checkFile(okApp).diagnostics.filter((d) => d.code === "E2009")).toEqual([]);
    const lowered = lowerFileToIr(okApp);
    expect(lowered.diagnostics).toEqual([]);
    const coreC = emitCCore(lowered.ir!);
    const cfnStart = coreC.indexOf("/* ---- Zero-Alloc C Callback Trampolines (cfn) ---- */");
    expect(cfnStart).toBeGreaterThan(-1);
    expect(coreC.slice(cfnStart)).toContain("triad_ctx_init_stack_limit(&local_ctx);");

    const reg = new CTypeRegistry();
    const align32Ty = cstructT("Align32Box", "c:triad_t1_hc:t1_hc.h", [
      { name: "tag", type: numT("i32"), readonly: false },
      { name: "val", type: numT("i32"), readonly: false },
    ]);
    reg.register({ k: "arena" });
    reg.registerArenaElem(align32Ty);
    const allocFn = reg.arenaAllocFnName(align32Ty);
    const viewFn = reg.arenaViewFnName(align32Ty);
    const dropArenaFn = reg.dropFnName({ k: "arena" })!;
    const sliceTyName = reg.cValType(sliceT(align32Ty));
    const optBufTyName = reg.cValType(optionT(arenaBufT(align32Ty)));
    const coreAlignC = emitCCore(
      {
        fns: [],
        fileExports: new Map(),
        irNameByKey: new Map(),
        cSpecs: [{ spec: "c:triad_t1_hc:t1_hc.h", pkg: "triad_t1_hc", header: "t1_hc.h" }],
      },
      { registry: reg },
    );

    const asanSrc = join(dir, "align32_asan.c");
    const asanBin = join(dir, "align32_asan.bin");
    writeFileSync(
      asanSrc,
      `${coreAlignC}
#include <assert.h>
int main(void) {
  TriadCtx ctx;
  triad_ctx_init(&ctx);
  triad_arena a = triad_arena_create(&ctx, 256u, 1, 1, "t");
  assert(ctx.trap_code == 0);
  ${optBufTyName} ob = ${allocFn}(&a, 2u, (Align32Box){ .tag = 7, .val = 42 });
  assert(ob.some);
  ${sliceTyName} sl = ${viewFn}(&ctx, &a, ob.val, 1, 1, "t");
  assert(ctx.trap_code == 0);
  assert(sl.len == 2u);
  assert((((uintptr_t)sl.data) % _Alignof(Align32Box)) == 0u);
  assert(sl.data[1].tag == 7 && sl.data[1].val == 42);
  ${dropArenaFn}(&ctx, &a);
  assert(ctx.live_allocs == 0);
  triad_ctx_destroy(&ctx);
  return 0;
}
`,
    );
    if (HAS_ASAN) {
      const compiler = process.env.CC || "cc";
      execFileSync(compiler, [...ASAN_CFLAGS, `-I${join(dir, "include")}`, asanSrc, "-o", asanBin, "-lm"], {
        stdio: "pipe",
      });
      execFileSync(asanBin, [], {
        env: { ...process.env, ASAN_OPTIONS: TEST_ASAN_OPTIONS },
        stdio: "pipe",
      });
    }

    // 2. headercheck rejects out-of-range f32 (1e300), extern double as f32, and extern long double as f64
    const badDir = join(dir, "bad");
    mkdirSync(badDir);
    writeTsconfig(badDir);
    writeFileSync(
      join(badDir, "bad_hc.c.d.ts"),
      `declare module "c:triad_t1_hc:t1_hc.h" {
  import type { f32, f64 } from "@kw4r3n/triad-core";
  export const HUGE_F32: f32;
  export const EXT_DBL: f32;
  export const EXT_LDBL: f64;
}
`,
    );
    const badApp = join(badDir, "bad.ts");
    writeFileSync(
      badApp,
      `import { HUGE_F32, EXT_DBL, EXT_LDBL } from "c:triad_t1_hc:t1_hc.h";
export function checkBad(): void {
  "use owned";
  "use unsafe";
  void HUGE_F32;
  void EXT_DBL;
  void EXT_LDBL;
}
`,
    );
    const badE2009 = checkFile(badApp).diagnostics.filter((d) => d.code === "E2009");
    expect(badE2009.some((d) => d.message.includes("HUGE_F32"))).toBe(true);
    expect(badE2009.some((d) => d.message.includes("EXT_DBL"))).toBe(true);
    expect(badE2009.some((d) => d.message.includes("EXT_LDBL"))).toBe(true);

    // 3. headercheck probeC missing CC (ENOENT) throws NativeBuildError("toolchain") instead of E2009
    process.env.CC = join(dir, "missing-cc-binary");
    clearHeaderCheckCache();
    expectBuildError(() => checkFile(okApp), NativeBuildError, "toolchain");

    // 4. Flag allowlist pruning in sanitizeCflags / sanitizeLdflags (preserves macOS -framework while blocking unsafe flags)
    expect(
      sanitizeCflags(["-fobjc-arc", "-fms-extensions", "-fblocks", "-fshort-wchar", "-fPIC", "-Wall"]),
    ).toEqual(["-fPIC", "-Wall"]);
    expect(
      sanitizeLdflags(["-framework", "CoreAudio", "-framework", "-evil", "-framework", "@resp", "-lz", "-pthread"]),
    ).toEqual(["-framework", "CoreAudio", "-lz", "-pthread"]);
  });

  test("Ptr.box<Align32Box> and triad_arena_restore preserve >16B alignment under ASan/UBSan", () => {
    const dir = makeTempDir("triad-align32-box-");
    const pkg = makeFakeCPkg(
      dir,
      "triad_align32_box",
      "align32_box.h",
      `#ifndef ALIGN32_BOX_H
#define ALIGN32_BOX_H
#include <stdint.h>
typedef struct __attribute__((aligned(32))) Align32Box {
  int32_t tag;
  int32_t val;
} Align32Box;
#endif
`,
    );
    process.env.PKG_CONFIG_PATH = pkg.pcDir;

    writeTsconfig(dir);
    writeFileSync(
      join(dir, "align32.c.d.ts"),
      `declare module "c:triad_align32_box:align32_box.h" {
  import type { CStruct, i32 } from "@kw4r3n/triad-core";
  export type Align32Box = CStruct<{ tag: i32; val: i32 }>;
}
`,
    );
    const app = join(dir, "app.ts");
    writeFileSync(
      app,
      `import { Ptr, type Alloc, type i32 } from "@kw4r3n/triad-core";
import type { Align32Box } from "c:triad_align32_box:align32_box.h";

export function boxRoundtrip(alloc: Alloc, tag: i32, val: i32): i32 {
  "use owned";
  "use unsafe";
  const b: Align32Box = { tag, val };
  const p = Ptr.box(alloc, b);
  const out = p.unbox();
  return out.tag + out.val;
}
`,
    );
    const lowered = lowerFileToIr(app);
    expect(lowered.diagnostics).toEqual([]);
    const ir = lowered.ir!;
    const reg = new CTypeRegistry();
    const align32Ty = cstructT("Align32Box", "c:triad_align32_box:align32_box.h", [
      { name: "tag", type: numT("i32"), readonly: false },
      { name: "val", type: numT("i32"), readonly: false },
    ]);
    reg.register({ k: "arena" });
    reg.registerArenaElem(align32Ty);
    const allocFn = reg.arenaAllocFnName(align32Ty);
    const viewFn = reg.arenaViewFnName(align32Ty);
    const dropArenaFn = reg.dropFnName({ k: "arena" })!;
    const sliceTyName = reg.cValType(sliceT(align32Ty));
    const optBufTyName = reg.cValType(optionT(arenaBufT(align32Ty)));
    const coreC = emitCCore(ir, { registry: reg });
    const boxFn = cFnName(ir.fns.find((f) => f.sourceName === "boxRoundtrip")!.name);

    const src = join(dir, "box_align32_asan.c");
    const bin = join(dir, "box_align32_asan.bin");
    writeFileSync(
      src,
      `${coreC}
#include <assert.h>
int main(void) {
  TriadCtx ctx;
  triad_ctx_init(&ctx);
  void *decoys[64];
  for (int i = 0; i < 64; i++) {
    decoys[i] = malloc(16u);
    int32_t s = ${boxFn}(&ctx, 0u, i, 100);
    assert(ctx.trap_code == 0);
    assert(s == i + 100);
  }
  triad_arena a = triad_arena_create(&ctx, 256u, 1, 1, "t");
  assert(ctx.trap_code == 0);
  assert((((uintptr_t)a.buf) % _Alignof(Align32Box)) == 0u);
  ${optBufTyName} ob = ${allocFn}(&a, 2u, (Align32Box){ .tag = 11, .val = 29 });
  assert(ob.some);
  uint8_t snapshot[TRIAD_ARENA_HEADER_SIZE + 256u];
  memcpy(snapshot, a.buf, sizeof(snapshot));
  uint32_t saved_cap = a.cap, saved_off = a.offset, saved_dep = a.depth, saved_id = a.id;
  ${dropArenaFn}(&ctx, &a);
  for (int i = 0; i < 16; i++) {
    void *d = malloc(16u);
    triad_arena restored = triad_arena_restore(&ctx, snapshot, saved_cap, saved_off, saved_dep, saved_id, 1, 1, "t");
    assert(ctx.trap_code == 0);
    assert((((uintptr_t)restored.buf) % _Alignof(Align32Box)) == 0u);
    ${sliceTyName} sl = ${viewFn}(&ctx, &restored, ob.val, 1, 1, "t");
    assert(ctx.trap_code == 0);
    assert(sl.len == 2u);
    assert((((uintptr_t)sl.data) % _Alignof(Align32Box)) == 0u);
    assert(sl.data[1].tag == 11 && sl.data[1].val == 29);
    ${dropArenaFn}(&ctx, &restored);
    free(d);
  }
  for (int i = 0; i < 64; i++) free(decoys[i]);
  assert(ctx.live_allocs == 0);
  triad_ctx_destroy(&ctx);
  return 0;
}
`,
    );
    if (HAS_ASAN) {
      const compiler = process.env.CC || "cc";
      execFileSync(compiler, [...ASAN_CFLAGS, `-I${join(dir, "include")}`, src, "-o", bin, "-lm"], {
        stdio: "pipe",
      });
      execFileSync(bin, [], {
        env: { ...process.env, ASAN_OPTIONS: TEST_ASAN_OPTIONS },
        stdio: "pipe",
      });
    }
  });

  test("Audit regression (#6): managed ensures with using / await using runs postcondition after disposal", async () => {
    const dir = makeTempDir("triad-ens-using-");
    writeTsconfig(dir);
    const testFile = join(dir, "ens_using.test.ts");
    writeFileSync(
      testFile,
      [
        `import { ensures, test, type Test } from "@kw4r3n/triad-core";`,
        ``,
        `function syncUsingEnsures(state: { disposed: boolean }): number {`,
        `  ensures((r: number) => state.disposed && r === 7);`,
        `  using _res = { [Symbol.dispose]() { state.disposed = true; } };`,
        `  return 7;`,
        `}`,
        ``,
        `async function asyncUsingEnsures(state: { disposed: boolean }): Promise<number> {`,
        `  ensures((r: number) => state.disposed && r === 9);`,
        `  await using _res = { async [Symbol.asyncDispose]() { await Promise.resolve(); state.disposed = true; } };`,
        `  return 9;`,
        `}`,
        ``,
        `test("ensures runs after using/await using disposal", async (t: Test) => {`,
        `  t.eq(syncUsingEnsures({ disposed: false }), 7);`,
        `  t.eq(await asyncUsingEnsures({ disposed: false }), 9);`,
        `});`,
        ``,
      ].join("\n"),
      "utf8",
    );
    const run = await runTestFile(testFile, { backend: "c" });
    expect(run.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(run.results.length).toBe(1);
    expect(run.results[0]!.ok).toBe(true);
  }, 30_000);

  test("Audit regression (#7): over-aligned Vec/Pool C helpers align buffers and guard Vec._restore null src", () => {
    const dir = makeTempDir("triad-overalign-vp-");
    makeFakeCPkg(
      dir,
      "triad_align32_vp",
      "align32_vp.h",
      `#ifndef ALIGN32_VP_H
#define ALIGN32_VP_H
#include <stdint.h>
typedef struct __attribute__((aligned(32))) Align32Item {
  int32_t tag;
  int32_t val;
} Align32Item;
#endif
`,
    );
    const reg = new CTypeRegistry();
    const itemTy = cstructT("Align32Item", "c:triad_align32_vp:align32_vp.h", [
      { name: "tag", type: numT("i32"), readonly: false },
      { name: "val", type: numT("i32"), readonly: false },
    ]);
    const vecTy = vecT(itemTy);
    const poolTy = poolT(itemTy);
    reg.register(vecTy);
    reg.register(poolTy);
    const vecLay = reg.layoutOf(vecTy)!;
    const poolLay = reg.layoutOf(poolTy)!;
    const vecPfx = `triad_vec_${vecLay.id}`;
    const poolPfx = `triad_pool_${poolLay.id}`;
    const dropVecFn = reg.dropFnName(vecTy)!;
    const dropPoolFn = reg.dropFnName(poolTy)!;
    const coreC = `${reg.emitPreamble(["align32_vp.h"])}\n${reg.emitTypeDefsAndHelpers()}`;
    const src = join(dir, "harness.c");
    const bin = join(dir, "harness");
    writeFileSync(
      src,
      `${coreC}
#include <assert.h>
int main(void) {
  TriadCtx ctx;
  triad_ctx_init(&ctx);
  ${vecLay.cName} v = ${vecPfx}_create(&ctx, 2u, 1, 1, "t");
  assert(ctx.trap_code == 0);
  assert((((uintptr_t)v.data) % _Alignof(Align32Item)) == 0u);
  for (int32_t i = 0; i < 8; i++) {
    assert(${vecPfx}_push(&ctx, &v, (Align32Item){ .tag = 10 + i, .val = 20 + i }, 1, 1, "t"));
  }
  assert((((uintptr_t)v.data) % _Alignof(Align32Item)) == 0u);
  assert(v.len == 8u && v.data[7].tag == 17 && v.data[7].val == 27);
  ${dropVecFn}(&ctx, &v);

  ${poolLay.cName} p = ${poolPfx}_create(&ctx, 4u, 1, 1, "t");
  assert(ctx.trap_code == 0);
  assert((((uintptr_t)p.values) % _Alignof(Align32Item)) == 0u);
  ${reg.cValType(optionT({ k: "handle", elem: itemTy }))} oh = ${poolPfx}_insert(&p, (Align32Item){ .tag = 13, .val = 29 });
  assert(oh.some);
  Align32Item got = ${poolPfx}_get(&ctx, &p, oh.val, 1, 1, "t");
  assert(ctx.trap_code == 0 && got.tag == 13 && got.val == 29);
  ${dropPoolFn}(&ctx, &p);

  (void)${vecPfx}_restore(&ctx, NULL, 1u, 4u, 1, 1, "t");
  assert(ctx.trap_code == 3);
  triad_clear_trap(&ctx);
  assert(ctx.live_allocs == 0);
  triad_ctx_destroy(&ctx);
  return 0;
}
`,
    );
    if (HAS_ASAN && hasClang()) {
      execFileSync(process.env.CC || "clang", [...ASAN_CFLAGS, `-I${join(dir, "include")}`, src, "-o", bin, "-lm"], {
        stdio: "pipe",
      });
      execFileSync(bin, [], {
        env: { ...process.env, ASAN_OPTIONS: TEST_ASAN_OPTIONS },
        stdio: "pipe",
      });
    }
  }, 30_000);

  test("Audit regression (#9): empty-init counting for-loop and pool.insert length proof", async () => {
    const dir = makeTempDir("triad-prover-w3-");
    writeTsconfig(dir);
    const src = join(dir, "prove_w3.ts");
    writeFileSync(
      src,
      [
        `import { Pool, i32, requires, usize, type Alloc, type Ref, type Slice, type i32 as I32 } from "@kw4r3n/triad-core";`,
        ``,
        `function requireAtLeastOne(n: usize): void {`,
        `  "use rt";`,
        `  requires(n >= usize(1));`,
        `}`,
        ``,
        `export function sumEmptyInitFor(s: Ref<Slice<I32>>): I32 {`,
        `  "use rt";`,
        `  let last: I32 = i32(0);`,
        `  let i = usize(0);`,
        `  for (; i < s.length; i = i + usize(1)) {`,
        `    last = s.get(i);`,
        `  }`,
        `  return last;`,
        `}`,
        ``,
        `export function poolInsertLen(alloc: Alloc, val: I32): I32 {`,
        `  "use owned";`,
        `  const p = Pool.create<I32>(alloc, usize(4));`,
        `  const h = p.insert(val);`,
        `  if (h !== undefined) {`,
        `    requireAtLeastOne(p.length);`,
        `    return p.get(h);`,
        `  }`,
        `  return i32(0);`,
        `}`,
        ``,
      ].join("\n"),
      "utf8",
    );
    const proved = await proveFile(src, { cache: false });
    expect(proved.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const byFn = new Map(proved.functions.map((f) => [f.fn, f]));
    expect(byFn.get("sumEmptyInitFor")!.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    expect(byFn.get("poolInsertLen")!.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
  }, 30_000);
});
