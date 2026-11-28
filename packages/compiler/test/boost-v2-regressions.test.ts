import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import {
  Trap,
  asTrap,
  createFakeSpawn,
  trap,
} from "@triad/core";
import {
  PACK_HANDLE_SYMBOL,
  RECLAIM_RING_TOKEN_SYMBOL,
  UNPACK_HANDLE_SYMBOL,
  createHostAlloc,
  createMessagePortTriadPort,
  registerActiveNativeInstance,
  registerIsolateEntry,
  unregisterActiveNativeInstance,
  type MessagePortLike,
} from "@triad/core/internal";
import {
  LIVE_ALLOCS_SYMBOL,
  TRAP_BUS_PTR_SYMBOL,
  buildBrowserLibrary,
  buildNativeAddon,
  buildNodeLibrary,
  buildWasmBinary,
  checkFile,
  checkFilesWithStrict,
  clearHeaderCheckCache,
  createTsSession,
  emitCCoreBundle,
  emitNodeAddonC,
  emitWasmBundle,
  explainCode,
  instantiateWasmModule,
  loadNativeAddon,
  lowerCheckedProgramToIr,
  pkgConfigLibs,
  queryFile,
  runTestFile,
  type IrModule,
} from "../src/index.ts";
import { getToolVersionFingerprint } from "../src/build-cache.ts";
import { collectCDecls } from "../src/cdecl.ts";
import { BOOL_T, VOID_T, mutT, numT, vecT } from "../src/strict-types.ts";
import { writeStrictConfig } from "./helpers.ts";

const I32_T = numT("i32");

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CORE_INDEX = join(REPO_ROOT, "packages/core/src/index.ts");
const CORE_INTERNAL = join(REPO_ROOT, "packages/core/src/internal.ts");

function makeTempDir(prefix = "triad-boost-v2-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeProjectConfig(dir: string): string {
  return writeStrictConfig(dir, {
    paths: {
      "@triad/core": [CORE_INDEX],
      "@triad/core/internal": [CORE_INTERNAL],
    },
  });
}

describe("Boost v2 regressions (H1-H11, M1-M8, L1-L6)", () => {
  test("H1: @triad/core/internal separation & E5003 capability minting/forgery + Spawn.isolateWithAlloc", async () => {
    const dir = makeTempDir("triad-h1-");
    try {
      const cfg = writeProjectConfig(dir);
      const badFile = join(dir, "bad-h1.ts");
      writeFileSync(
        badFile,
        `
import { createFakeSpawn, test, type Alloc, type Capability, type Ffi, type Spawn } from "@triad/core";
import { createHostAlloc } from "@triad/core/internal";

export interface MyLog extends Capability {
  readonly __myLog: true;
  info(msg: string): void;
}

export function forgeHostCaps(): { a: Alloc; f: Ffi; s: Spawn; l: MyLog; fs: Spawn } {
  const a: Alloc = { __triadCapability: true, __triadAlloc: true };
  const f: Ffi = { __triadCapability: true, __triadFfi: true };
  const s = { ["__triadSpawn"]: true } as unknown as Spawn;
  const l: MyLog = { __triadCapability: true, __myLog: true, info(_m: string): void {} };
  const fs = createFakeSpawn();
  void createHostAlloc();
  return { a, f, s, l, fs };
}

class ForgedAllocClass {
  readonly __triadAlloc = true as const;
}
void ForgedAllocClass;

export function dynamicImportInternal(): Promise<unknown> {
  return import("@triad/core/internal");
}

export function definePropForge(): void {
  const obj: Record<string, boolean> = {};
  Object.defineProperty(obj, "__triadAlloc", { value: true });
  Reflect.set(obj, "__triadFfi", true);
}

test("test block allows fake custom capability and createFakeSpawn but blocks host capability forgery", (t) => {
  const fakeLog: MyLog = { __triadCapability: true, __myLog: true, info(_m: string): void {} };
  const fs = createFakeSpawn();
  const forgedAlloc: Alloc = { __triadCapability: true, __triadAlloc: true };
  void fakeLog;
  void fs;
  void forgedAlloc;
  t.ok(true);
});
`,
        "utf8",
      );

      const res = checkFile(badFile, { tsconfigPath: cfg });
      const e5003 = res.diagnostics.filter((d) => d.code === "E5003");
      // Static import, object literal __triadAlloc/__triadFfi/__triadSpawn, custom __triadCapability outside test,
      // createFakeSpawn outside test, createHostAlloc call, class field __triadAlloc, dynamic import,
      // Object.defineProperty, Reflect.set, forgedAlloc inside test => >= 11
      expect(e5003.length).toBeGreaterThanOrEqual(11);
      expect(e5003.some((d) => d.data?.kind === "internal-import")).toBe(true);
      expect(e5003.some((d) => d.data?.kind === "capability-mint")).toBe(true);
      expect(e5003.some((d) => d.data?.kind === "capability-forge")).toBe(true);
      expect(explainCode("E5003")?.code).toBe("E5003");

      // Valid usage: non-host custom fake inside test, t.alloc(), and Spawn.isolateWithAlloc E2E!
      const okFile = join(dir, "ok-h1.ts");
      writeFileSync(
        okFile,
        `
import { Vec, i32, test, type Alloc, type Capability, type Port, type Test, type i32 as I32 } from "@triad/core";

export interface AppLog extends Capability {
  readonly __appLog: true;
  write(msg: string): void;
}

function sumVec(alloc: Alloc, n: I32): I32 {
  "use owned";
  const v = Vec.filled<I32>(alloc, 3, n);
  return v.get(0) + v.get(1) + v.get(2);
}

async function allocWorker(port: Port<I32, I32>, alloc: Alloc, base: I32): Promise<void> {
  port.send(sumVec(alloc, base));
}

test("t.alloc(), custom fake capability, and isolateWithAlloc work cleanly", async (t: Test) => {
  const logs: string[] = [];
  const fakeLog: AppLog = { __triadCapability: true, __appLog: true, write(m: string): void { logs.push(m); } };
  fakeLog.write("hi");
  t.eq(logs.length, 1);
  const alloc = t.alloc();
  const sp = t.spawn();
  using p = sp.isolateWithAlloc(alloc, allocWorker, i32(14));
  t.eq(await p.recv(), 42);
});
`,
        "utf8",
      );
      const run = await runTestFile(okFile, { backend: "both", tsconfigPath: cfg });
      expect(run.diagnostics).toEqual([]);
      expect(run.results).toEqual([
        { name: "t.alloc(), custom fake capability, and isolateWithAlloc work cleanly", ok: true },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  test("H2, H4, H8, H9, H11, M3, L2: managed ownership, borrow escapes, generators, bare Slice, indirect/self alias, nested destructuring, anonymous isolate, destructured/spread spawn", () => {
    const dir = makeTempDir("triad-managed-");
    try {
      const cfg = writeProjectConfig(dir);

      // H2: conditional, comma, satisfies, Symbol.dispose on Ref, RtAudioBox.free/render on Ref
      const h2File = join(dir, "h2.ts");
      writeFileSync(
        h2File,
        `
import { type Mut, type Ref, type RtAudioBox, type Vec, type i32 } from "@triad/core";

function noop(): void {}

export function badH2(
  cond: boolean,
  p: Ref<Vec<i32>>,
  m: Mut<Vec<i32>>,
  box: Ref<RtAudioBox<i32>>,
): { a: Vec<i32>; b: Vec<i32>; c: Vec<i32> } {
  // (a) conditional borrow escape & mutating call
  const a = cond ? p : p;
  (cond ? p : p).push(1 as i32);
  // (b) comma expression borrow escape & mutating call
  const b = (noop(), m);
  (noop(), p).push(2 as i32);
  // (c) satisfies borrow escape & mutating call
  const c = p satisfies Vec<i32>;
  (p satisfies Vec<i32>).push(3 as i32);
  // (d) Symbol.dispose on Ref<Vec>
  p[Symbol.dispose]();
  // (e) Ref<RtAudioBox>.free() / .render()
  const out = new Float32Array(4);
  box.render(out, 4);
  box.free();
  return { a, b, c };
}
`,
        "utf8",
      );
      const h2Res = checkFile(h2File, { tsconfigPath: cfg });
      expect(h2Res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
      expect(h2Res.diagnostics.filter((d) => d.code === "E3004").length).toBeGreaterThanOrEqual(3);
      expect(h2Res.diagnostics.filter((d) => d.code === "E3006").length).toBeGreaterThanOrEqual(6);

      // H4: managed `using r = Resource.own(...)` closure capture escape vs sync-exempt t.traps allowed
      const h4File = join(dir, "h4.ts");
      writeFileSync(
        h4File,
        `
import { Resource, Vec, test, type Alloc, type Test, type i32 } from "@triad/core";

function makeVec(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, 2, 7);
}
function dropVec(v: Vec<i32>): void {
  "use owned";
  void v.length;
}

export function badH4(alloc: Alloc): () => i32 {
  using r = Resource.own(makeVec(alloc), dropVec);
  return () => r.borrow().get(0);
}

test("sync-exempt t.traps may use outer using Resource", (t: Test) => {
  const alloc = t.alloc();
  using r = Resource.own(makeVec(alloc), dropVec);
  t.traps("T002", () => {
    void r.borrow().get(99);
  });
});
`,
        "utf8",
      );
      const h4Res = checkFile(h4File, { tsconfigPath: cfg });
      expect(h4Res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
      const h4E3004 = h4Res.diagnostics.filter((d) => d.code === "E3004");
      expect(h4E3004.length).toBe(1);
      expect(h4E3004[0]!.data?.kind).toBe("resource-escape");

      // H8: generator Ref/Mut params & yield borrow escapes
      const h8File = join(dir, "h8.ts");
      writeFileSync(
        h8File,
        `
import { Vec, type Alloc, type Mut, type Ref, type i32 } from "@triad/core";

function makeVec(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, 2, 1);
}

export function* badGen(v: Ref<Vec<i32>>, m: Mut<Vec<i32>>, alloc: Alloc): Generator<unknown> {
  yield v;
  yield m;
  using local = makeVec(alloc);
  yield local.borrowSlice(0, 1);
}

export function* okGen(n: number): Generator<number> {
  yield n + 1;
}
`,
        "utf8",
      );
      const h8Res = checkFile(h8File, { tsconfigPath: cfg });
      expect(h8Res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
      const h8E3004 = h8Res.diagnostics.filter((d) => d.code === "E3004");
      expect(h8E3004.filter((d) => d.data?.kind === "generator-borrow").length).toBe(2);
      expect(h8E3004.length).toBeGreaterThanOrEqual(5);

      // H9: bare Slice parameter rejected, Ref<Slice>/Mut<Slice> (explicit & contextual) allowed
      const h9File = join(dir, "h9.ts");
      writeFileSync(
        h9File,
        `
import { type Mut, type Ref, type Slice, type i32 } from "@triad/core";

export function badBareSlice(s: Slice<i32>): i32 {
  return s.get(0);
}

export const badContextualBare: (s: Slice<i32>) => i32 = (s) => s.get(0);
export const okContextualRef: (s: Ref<Slice<i32>>) => i32 = (s) => s.get(0);
export const okContextualMut: (s: Mut<Slice<i32>>) => void = (s) => { s.set(0, 1 as i32); };
`,
        "utf8",
      );
      const h9Res = checkFile(h9File, { tsconfigPath: cfg });
      expect(h9Res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
      const h9SlicePos = h9Res.diagnostics.filter(
        (d) => d.code === "E3004" && d.data?.kind === "slice-position",
      );
      expect(h9SlicePos.length).toBe(2);

      // H11(a,b,c): indirect Mut aliasing, self-aliasing extendFromSlice/copyFrom, nested OwnedStruct destructuring
      const h11File = join(dir, "h11.ts");
      writeFileSync(
        h11File,
        `
import { OwnedStruct, Resource, Vec, type Alloc, type Mut, type Ref, type i32 } from "@triad/core";

type Inner = OwnedStruct<{ v1: Vec<i32>; v2: Vec<i32> }>;
type Outer = OwnedStruct<{ inner: Inner }>;

function makeVec(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, 4, 1);
}
function makeOuter(alloc: Alloc): Outer {
  "use owned";
  return OwnedStruct.create({
    inner: OwnedStruct.create({
      v1: Vec.filled<i32>(alloc, 2, 1),
      v2: Vec.filled<i32>(alloc, 2, 2),
    }),
  });
}
function makeInner(alloc: Alloc): Inner {
  "use owned";
  return OwnedStruct.create({
    v1: Vec.filled<i32>(alloc, 2, 1),
    v2: Vec.filled<i32>(alloc, 2, 2),
  });
}
function dropInner(x: Inner): void {
  "use owned";
  void x.v1.length;
}
function mutateBoth(a: Mut<Vec<i32>>, b: Ref<Vec<i32>>): void {
  a.set(0, b.get(0));
}

export function badH11(alloc: Alloc, cond: boolean): void {
  using v = makeVec(alloc);
  // (a) indirect Mut aliasing via conditional
  (cond ? mutateBoth : mutateBoth)(v, v);
  // (b) self-aliasing extendFromSlice & copyFrom
  v.extendFromSlice(v);
  v.copyFrom(v);
  v.extendFromSlice(v.borrowSlice(0, 2));
  // disjoint slice copyFrom is allowed (uses T013)
  v.borrowSlice(0, 2).copyFrom(v.borrowSlice(2, 4));
  // (c) consuming destructuring of nested OwnedStruct view & Resource.borrow()
  using o = makeOuter(alloc);
  const { v1, v2 } = o.inner;
  void v1;
  void v2;
  using r = Resource.own(makeInner(alloc), dropInner);
  const { v1: rv1, v2: rv2 } = r.borrow();
  void rv1;
  void rv2;
}
`,
        "utf8",
      );
      const h11Res = checkFile(h11File, { tsconfigPath: cfg });
      expect(h11Res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
      expect(h11Res.diagnostics.filter((d) => d.code === "E3005").length).toBe(4);
      expect(h11Res.diagnostics.filter((d) => d.code === "E3003").length).toBeGreaterThanOrEqual(2);
      expect(h11Res.diagnostics.filter((d) => d.code === "E3004").length).toBeGreaterThanOrEqual(2);

      // M3 + L2: anonymous export default isolate entry, destructured spawn.isolate, and spread non-Send args
      const m3l2File = join(dir, "m3l2.ts");
      writeFileSync(
        m3l2File,
        `
import { type Port, type Spawn, type i32 } from "@triad/core";

export default async function (port: Port<i32, i32>): Promise<void> {
  port.send(1 as i32);
}

async function namedWorker(port: Port<i32, i32>, ...args: unknown[]): Promise<void> {
  void args;
  port.send(1 as i32);
}

import anonEntry from "./m3l2.ts";

export function badSpawnCalls(sp: Spawn, fns: (() => void)[]): void {
  using p1 = sp.isolate(anonEntry);
  const { isolate } = sp;
  using p2 = isolate(async (port: Port<i32, i32>) => {
    port.send(1 as i32);
  });
  using p3 = sp.isolate(namedWorker, ...fns);
  void p1;
  void p2;
  void p3;
}
`,
        "utf8",
      );
      const m3l2Res = checkFile(m3l2File, { tsconfigPath: cfg });
      expect(m3l2Res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
      expect(m3l2Res.diagnostics.filter((d) => d.code === "E2011").length).toBeGreaterThanOrEqual(2);
      expect(m3l2Res.diagnostics.some((d) => d.code === "E2011" && d.data?.kind === "anonymous-entry")).toBe(true);
      expect(m3l2Res.diagnostics.some((d) => d.code === "E2010")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("H3, H5, H7, L3, L5(strict-check), M5: strict conditional borrow, generic unsafe monomorphization, non-generic first-class rt+unsafe/raw-ptr refs, cross-file RT recursion, CHandle/Ptr non-call refs, and CStruct invalidity propagation", () => {
    const dir = makeTempDir("triad-strict-v2-");
    try {
      const cfg = writeProjectConfig(dir);

      // H3: strict conditional borrow rejected statically & emitLValueAddr defense-in-depth
      const h3File = join(dir, "h3.ts");
      writeFileSync(
        h3File,
        `
import { type Mut, type OwnedStruct, type Ref, type Vec, type i32, type usize } from "@triad/core";

export function badStrictCondBorrow(
  cond: boolean,
  m1: Mut<Vec<i32>>,
  m2: Mut<Vec<i32>>,
  r1: Ref<Vec<i32>>,
  r2: Ref<Vec<i32>>,
  s1: Mut<OwnedStruct<{ x: i32 }>>,
  s2: Mut<OwnedStruct<{ x: i32 }>>,
): usize {
  "use owned";
  (cond ? m1 : m2).push(1);
  (cond ? m1 : m2).copyFrom(m1);
  (cond ? r1 : r2).push(2);
  (cond ? s1 : s2).x = 3;
  return (cond ? r1 : r2).length;
}
`,
        "utf8",
      );
      const h3Res = checkFile(h3File, { tsconfigPath: cfg });
      expect(h3Res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
      expect(h3Res.diagnostics.filter((d) => d.code === "E3004").length).toBeGreaterThanOrEqual(5);
      expect(h3Res.diagnostics.filter((d) => d.code === "E3008").length).toBeGreaterThanOrEqual(4);
      expect(h3Res.diagnostics.filter((d) => d.code === "E3005").length).toBeGreaterThanOrEqual(1);
      expect(h3Res.diagnostics.filter((d) => d.code === "E3006").length).toBeGreaterThanOrEqual(1);

      // H3 defense-in-depth: emitLValueAddr on an IR `cond` expression of type `mut(vec(i32))` must NOT emit `&__lv_` double pointer
      const syntheticMod: IrModule = {
        fns: [
          {
            name: "cond_mut_probe",
            sourceName: "cond_mut_probe",
            file: "probe.ts",
            layer: "strict",
            params: [
              { id: 0, name: "c", ty: BOOL_T, isParam: true },
              { id: 1, name: "m1", ty: mutT(vecT(I32_T)), isParam: true },
              { id: 2, name: "m2", ty: mutT(vecT(I32_T)), isParam: true },
            ],
            ret: VOID_T,
            slots: [
              { id: 0, name: "c", ty: BOOL_T, isParam: true },
              { id: 1, name: "m1", ty: mutT(vecT(I32_T)), isParam: true },
              { id: 2, name: "m2", ty: mutT(vecT(I32_T)), isParam: true },
            ],
            ownedSlots: [],
            ensures: [],
            body: [
              {
                k: "vecPush",
                target: {
                  k: "cond",
                  ty: mutT(vecT(I32_T)),
                  cond: { k: "var", slot: 0, ty: BOOL_T },
                  then: { k: "var", slot: 1, ty: mutT(vecT(I32_T)) },
                  else: { k: "var", slot: 2, ty: mutT(vecT(I32_T)) },
                },
                value: { k: "lit", ty: I32_T, value: 1 },
                pos: { line: 1, col: 1 },
              },
              { k: "return", drops: [] },
            ],
          },
        ],
        fileExports: new Map(),
        irNameByKey: new Map(),
      };
      const cCore = emitCCoreBundle(syntheticMod).code;
      expect(cCore).not.toMatch(/&__lv_\d+/);

      // H5, H7, L5(strict-check): generic unsafe monomorphization + first-class rt+unsafe/raw-ptr refs + CHandle.get/Ptr.* non-call refs
      const defsFile = join(dir, "unsafe-defs.ts");
      writeFileSync(
        defsFile,
        `
import { type CHandle, type Ptr, type i32 } from "@triad/core";

export function ignoreUnsafe<T>(_x: T | undefined): i32 {
  "use owned";
  "use unsafe";
  return 1;
}

export function secretRtUnsafe(x: i32): i32 {
  "use rt";
  "use unsafe";
  return x;
}

export function takeRawPtr(_p: Ptr<i32>): i32 {
  "use owned";
  "use unsafe";
  return 2;
}

export function safeStrictCaller(): i32 {
  "use owned";
  return ignoreUnsafe<Ptr<i32>>(undefined);
}

export function unsafeStrictCaller(): i32 {
  "use owned";
  "use unsafe";
  return ignoreUnsafe<Ptr<i32>>(undefined);
}

export function okManagedSafeMono(): i32 {
  return ignoreUnsafe<i32>(undefined);
}

export function badManagedRefs(h: CHandle<i32>, p: Ptr<i32>): void {
  void ignoreUnsafe<Ptr<i32>>(undefined);
  const f1 = secretRtUnsafe;
  const f2 = takeRawPtr;
  const g1 = h.get;
  const g2 = h["get"];
  const { get } = h;
  const r1 = p.read;
  const { read } = p;
  void f1;
  void f2;
  void g1;
  void g2;
  void get;
  void r1;
  void read;
}
`,
        "utf8",
      );
      const nsFile = join(dir, "unsafe-ns.ts");
      writeFileSync(
        nsFile,
        `
import * as defs from "./unsafe-defs.ts";

export function badNsRefs(): void {
  const a = defs.secretRtUnsafe;
  const b = defs["secretRtUnsafe"];
  const { secretRtUnsafe, takeRawPtr } = defs;
  void a;
  void b;
  void secretRtUnsafe;
  void takeRawPtr;
}
`,
        "utf8",
      );
      const defsRes = checkFile(defsFile, { tsconfigPath: cfg });
      expect(defsRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
      // safeStrictCaller (H5) + badManagedRefs ignoreUnsafe<Ptr<i32>> (H5) + takeRawPtr ref (H7) + 5 CHandle/Ptr refs (L5) => >= 8 E4008
      expect(defsRes.diagnostics.filter((d) => d.code === "E4008").length).toBeGreaterThanOrEqual(8);
      // secretRtUnsafe ref (H7) => 1 E4001
      expect(defsRes.diagnostics.filter((d) => d.code === "E4001").length).toBe(1);

      const nsRes = checkFile(nsFile, { tsconfigPath: cfg });
      expect(nsRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
      expect(nsRes.diagnostics.filter((d) => d.code === "E4001").length).toBe(3);
      expect(nsRes.diagnostics.filter((d) => d.code === "E4008").length).toBe(1);

      // L3: cross-file RT recursion via Resource cleanup and rt+unsafe cfn(fn)
      const rtA = join(dir, "rt-a.ts");
      const rtB = join(dir, "rt-b.ts");
      writeFileSync(
        rtB,
        `
import { Resource, cfn, type Ptr, type i32 } from "@triad/core";
import { entryRes, entryCfn } from "./rt-a.ts";

export function extResHelper(p: Ptr<i32>): void {
  "use rt";
  "use unsafe";
  using r = Resource.own(p, entryRes);
  void r;
}

export function extCfnHelper(x: i32): i32 {
  "use rt";
  "use unsafe";
  const fp = cfn(entryCfn);
  void fp;
  return x;
}
`,
        "utf8",
      );
      writeFileSync(
        rtA,
        `
import { type Ptr, type i32 } from "@triad/core";
import { extResHelper, extCfnHelper } from "./rt-b.ts";

export function entryRes(p: Ptr<i32>): void {
  "use rt";
  "use unsafe";
  extResHelper(p);
}

export function entryCfn(x: i32): i32 {
  "use rt";
  "use unsafe";
  return extCfnHelper(x);
}
`,
        "utf8",
      );
      const l3Res = checkFile(rtA, { tsconfigPath: cfg });
      expect(l3Res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
      expect(l3Res.diagnostics.filter((d) => d.code === "E4005").length).toBeGreaterThanOrEqual(2);

      // M5: CStruct invalidity propagation (cyclic & non-cyclic, forward & backward) + valid Ptr<Node>
      const cdeclFile = join(dir, "bad-structs.c.d.ts");
      writeFileSync(
        cdeclFile,
        `
declare module "c:m5pkg:m5.h" {
  import type { CStruct, Ffi, Ptr, i32 } from "@triad/core";

  // Forward-declared dependent structs before invalid target
  export type DepOnBad = CStruct<{ b: BadStruct }>;
  export type PtrDepOnBad = CStruct<{ p: Ptr<BadStruct> }>;
  export type BadStruct = CStruct<{ s: string }>;

  // Dependent struct on cyclic structs
  export type CycDep = CStruct<{ a: CycA }>;
  export type CycA = CStruct<{ b: CycB }>;
  export type CycB = CStruct<{ a: CycA }>;

  // Valid self-referential pointer struct must remain valid
  export type ValidNode = CStruct<{ val: i32; next: Ptr<ValidNode> }>;

  export function fnBad(ffi: Ffi, x: DepOnBad): void;
  export function fnPtrBad(ffi: Ffi, x: Ptr<BadStruct>): void;
  export function fnCycDep(ffi: Ffi, x: CycDep): void;
  export function fnValidNode(ffi: Ffi, x: Ptr<ValidNode>): i32;
}
`,
        "utf8",
      );
      const userM5 = join(dir, "use-m5.ts");
      writeFileSync(userM5, `export const ok = 1;\n`, "utf8");
      const session = createTsSession();
      try {
        const checkedM5 = checkFilesWithStrict([userM5], { session, tsconfigPath: cfg });
        const host = checkedM5.hostsByFile.get(resolve(userM5))!;
        const reg = collectCDecls(host);
        const spec = reg.specs.get("c:m5pkg:m5.h");
        expect(spec).toBeDefined();
        expect(spec!.structs.get("BadStruct")?.validLayout).toBe(false);
        expect(spec!.structs.get("DepOnBad")?.validLayout).toBe(false);
        expect(spec!.structs.get("PtrDepOnBad")?.validLayout).toBe(false);
        expect(spec!.structs.get("CycA")?.validLayout).toBe(false);
        expect(spec!.structs.get("CycB")?.validLayout).toBe(false);
        expect(spec!.structs.get("CycDep")?.validLayout).toBe(false);
        expect(spec!.structs.get("ValidNode")?.validLayout).toBe(true);
        expect(spec!.fns.get("fnBad")?.validSignature).toBe(false);
        expect(spec!.fns.get("fnPtrBad")?.validSignature).toBe(false);
        expect(spec!.fns.get("fnCycDep")?.validSignature).toBe(false);
        expect(spec!.fns.get("fnValidNode")?.validSignature).toBe(true);
      } finally {
        session.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("H10 & L4: isSendType rejects {} / empty interfaces / Record<never,never> (E2010), and hasNonDeterministicType checks type param constraints", () => {
    const dir = makeTempDir("triad-h10l4-");
    try {
      const cfg = writeProjectConfig(dir);
      const file = join(dir, "h10l4.ts");
      writeFileSync(
        file,
        `
import { type Port, type RingTx, type Spawn, type i32 } from "@triad/core";

interface EmptyIface {}

async function workerEmpty(port: Port<i32, i32>, x: {}): Promise<void> {
  void x;
  port.send(1 as i32);
}

async function workerEmptyIface(port: Port<i32, i32>, x: EmptyIface): Promise<void> {
  void x;
  port.send(1 as i32);
}

async function workerRecNever(port: Port<i32, i32>, x: Record<never, never>): Promise<void> {
  void x;
  port.send(1 as i32);
}

export function badSendEmpty(sp: Spawn, a: {}, b: EmptyIface, c: Record<never, never>): void {
  using p1 = sp.isolate(workerEmpty, a);
  using p2 = sp.isolate(workerEmptyIface, b);
  using p3 = sp.isolate(workerRecNever, c);
  void p1;
  void p2;
  void p3;
}

export function nonDetGeneric<T extends RingTx<i32>>(_x: T): i32 {
  "use rt";
  return 1;
}

export function detGeneric<T extends i32>(x: T): i32 {
  "use rt";
  return x;
}
`,
        "utf8",
      );
      const res = checkFile(file, { tsconfigPath: cfg });
      expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
      expect(res.diagnostics.filter((d) => d.code === "E2010").length).toBeGreaterThanOrEqual(3);

      const q = queryFile(file, { tsconfigPath: cfg });
      const ndSym = q.symbols.find((s) => s.name === "nonDetGeneric");
      const dSym = q.symbols.find((s) => s.name === "detGeneric");
      expect(ndSym?.deterministic).toBe(false);
      expect(dSym?.deterministic).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("H6: Wasm shadow stack exhaustion cooperatively unwinds via T006 with 0 leaks and instance recovery (redzone < TRIAD_MAX_CALL_DEPTH + C/Wasm parity)", async () => {
    const dir = makeTempDir("triad-h6-");
    try {
      const cfg = writeProjectConfig(dir);
      const file = join(dir, "stack-overflow.ts");
      // Each recursive frame allocates a ~4 KiB OwnedStruct on the shadow stack (address taken via Ref<BigBox>
      // before and after the recursive call so -O2 cannot SROA it away) plus a heap-allocated Vec.
      // At n = 400 (well below TRIAD_MAX_CALL_DEPTH = 2048!), 400 * 4 KiB = 1.6 MiB exceeds the 1 MiB Wasm shadow stack,
      // proving the software redzone guard fires T006, drops every frame's Vec with 0 leaks, and keeps the Wasm instance healthy!
      writeFileSync(
        file,
        `
import { OwnedStruct, Vec, f64, i32, test, type Alloc, type OwnedStruct as OS, type Ref, type Test, type f64 as F64, type i32 as I32 } from "@triad/core";

type Chunk8 = {
  readonly a0: F64; readonly a1: F64; readonly a2: F64; readonly a3: F64;
  readonly a4: F64; readonly a5: F64; readonly a6: F64; readonly a7: F64;
};
type Chunk64 = {
  readonly c0: Chunk8; readonly c1: Chunk8; readonly c2: Chunk8; readonly c3: Chunk8;
  readonly c4: Chunk8; readonly c5: Chunk8; readonly c6: Chunk8; readonly c7: Chunk8;
};
type BigBox = OS<{
  readonly b0: Chunk64; readonly b1: Chunk64; readonly b2: Chunk64; readonly b3: Chunk64;
  readonly b4: Chunk64; readonly b5: Chunk64; readonly b6: Chunk64; readonly b7: Chunk64;
  readonly v: Vec<I32>;
}>;

function makeChunk8(v: F64): Chunk8 {
  "use rt";
  return { a0: v, a1: v + 1, a2: v + 2, a3: v + 3, a4: v + 4, a5: v + 5, a6: v + 6, a7: v + 7 };
}
function makeChunk64(v: F64): Chunk64 {
  "use rt";
  const c = makeChunk8(v);
  return { c0: c, c1: c, c2: c, c3: c, c4: c, c5: c, c6: c, c7: c };
}
function pickBox(b: Ref<BigBox>, sel: I32): I32 {
  "use rt";
  const c = sel === 0 ? b.b0 : sel === 1 ? b.b1 : sel === 2 ? b.b2 : sel === 3 ? b.b3 : sel === 4 ? b.b4 : sel === 5 ? b.b5 : sel === 6 ? b.b6 : b.b7;
  const x = sel === 0 ? c.c0 : sel === 1 ? c.c1 : sel === 2 ? c.c2 : sel === 3 ? c.c3 : sel === 4 ? c.c4 : sel === 5 ? c.c5 : sel === 6 ? c.c6 : c.c7;
  return i32(x.a0 + x.a7) + b.v.get(0);
}

export function deepBigStack(alloc: Alloc, n: I32): I32 {
  "use owned";
  const c = makeChunk64(f64(n));
  const box: BigBox = OwnedStruct.create({
    b0: c, b1: c, b2: c, b3: c, b4: c, b5: c, b6: c, b7: c,
    v: Vec.filled<I32>(alloc, 4, n),
  });
  const pre = pickBox(box, n & 7);
  if (n <= 0) return pre;
  const sub = deepBigStack(alloc, n - 1);
  return sub + pickBox(box, (n + 1) & 7) - pre + box.v.get(0);
}

test("Wasm shadow stack redzone traps T006 before call_depth limit, drops all owned locals, and recovers cleanly", (t: Test) => {
  const alloc = t.alloc();
  t.eq(deepBigStack(alloc, i32(5)), 22);
  t.traps("T006", () => {
    deepBigStack(alloc, i32(400));
  });
  // Same Wasm instance must remain completely healthy with 0 leaks after unwind!
  t.eq(deepBigStack(alloc, i32(6)), 28);
});
`,
        "utf8",
      );
      const wasmRun = await runTestFile(file, { backend: "wasm", tsconfigPath: cfg });
      expect(wasmRun.diagnostics).toEqual([]);
      expect(wasmRun.results).toEqual([
        {
          name: "Wasm shadow stack redzone traps T006 before call_depth limit, drops all owned locals, and recovers cleanly",
          ok: true,
        },
      ]);

      // Also verify C & Wasm differential parity on deep recursion (n = 2500 hits stack/depth guard on BOTH)
      const bothFile = join(dir, "stack-both.ts");
      writeFileSync(
        bothFile,
        `
import { Vec, i32, test, type Alloc, type Test, type i32 as I32 } from "@triad/core";

export function deepOwned(alloc: Alloc, n: I32): I32 {
  "use owned";
  const v = Vec.filled<I32>(alloc, 2, n);
  if (n <= 0) return v.get(0);
  return deepOwned(alloc, n - 1) + v.get(0);
}

test("deep recursion traps T006 with 0 leaks and recovery in both C and Wasm", (t: Test) => {
  const alloc = t.alloc();
  t.eq(deepOwned(alloc, i32(5)), 15);
  t.traps("T006", () => {
    deepOwned(alloc, i32(2500));
  });
  t.eq(deepOwned(alloc, i32(6)), 21);
});
`,
        "utf8",
      );
      const bothRun = await runTestFile(bothFile, { backend: "both", tsconfigPath: cfg });
      expect(bothRun.diagnostics).toEqual([]);
      expect(bothRun.results).toEqual([
        {
          name: "deep recursion traps T006 with 0 leaks and recovery in both C and Wasm",
          ok: true,
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  test("M4 & M6 (C/N-API + Wasm): crafted Pool restore tokens trap T003 with 0 leaks, and N-API raw BigInt pointers (trapBusPtr/Ring) are validated", () => {
    const dir = makeTempDir("triad-m4m6-");
    try {
      const cfg = writeProjectConfig(dir);
      const file = join(dir, "pool-ring.ts");
      writeFileSync(
        file,
        `
import { Pool, Ring, type Alloc, type Pool as PoolT, type RingPair, type RingTx, type i32 } from "@triad/core";

export function makePool(alloc: Alloc): PoolT<i32> {
  "use owned";
  const p = Pool.create<i32>(alloc, 4);
  void p.insert(10);
  return p;
}

export function makeRing(alloc: Alloc): RingPair<i32> {
  "use owned";
  return Ring.create<i32>(alloc, 4);
}

export function takeTx(tx: RingTx<i32>): void {
  "use owned";
  void tx.capacity;
}
`,
        "utf8",
      );

      const session = createTsSession();
      try {
        const checked = checkFilesWithStrict([file], { session, tsconfigPath: cfg });
        expect(checked.diagnostics).toEqual([]);
        const ir = lowerCheckedProgramToIr([
          { host: checked.hostsByFile.get(resolve(file))!, strict: checked.strictByFile.get(resolve(file))! },
        ]);

        // Build BOTH C/Node-API addon and Wasm module
        const addonPath = buildNativeAddon(emitNodeAddonC(ir), { cacheDir: join(dir, "cache-c") }).path;
        const addon = loadNativeAddon(addonPath);
        const wasmBundle = emitWasmBundle(ir);
        const wasmPath = buildWasmBinary(wasmBundle.code, { cacheDir: join(dir, "cache-w") }).path;
        const wasmBytes = readFileSync(wasmPath);

        const cInst = addon.createInstance({ trap }) as Record<string | symbol, unknown>;
        const wInst = instantiateWasmModule(wasmBytes, wasmBundle.schema, { trap }) as unknown as Record<
          string | symbol,
          unknown
        >;
        const makePoolFnName = ir.fileExports.get(resolve(file))?.get("makePool") ?? "makePool";
        const makeRingFnName = ir.fileExports.get(resolve(file))?.get("makeRing") ?? "makeRing";

        // Helper to test crafted Pool tokens on BOTH C and Wasm instances
        const verifyCraftedPoolTokens = (inst: Record<string | symbol, unknown>): void => {
          const alloc = createHostAlloc();
          const pack = inst[PACK_HANDLE_SYMBOL] as (h: unknown, tl: unknown[]) => Record<string, unknown>;
          const unpack = inst[UNPACK_HANDLE_SYMBOL] as (tok: unknown) => unknown;
          const liveAllocs = inst[LIVE_ALLOCS_SYMBOL] as () => number;
          const makePool = inst[makePoolFnName] as (a: unknown) => unknown;

          const makeValidPacked = (): Record<string, unknown> => {
            const p = makePool(alloc);
            return pack(p, []);
          };

          // Pool<i32> cap=4 layout: values[4] (16B) | gens[4] (16B) | free_stack[4] (16B) | used[4] (4B) = 52B
          const corruptCases: ((tok: Record<string, unknown>) => void)[] = [
            // 1. OOB free_stack[0] = 999
            (tok) => {
              const dv = new DataView(tok.buf as ArrayBuffer);
              dv.setUint32(32, 999, true);
            },
            // 2. duplicate free_stack indices [0, 0]
            (tok) => {
              const dv = new DataView(tok.buf as ArrayBuffer);
              dv.setUint32(32, 1, true);
              dv.setUint32(36, 1, true);
            },
            // 3. free_stack references an occupied slot (slot 0 has used[0] == 1)
            (tok) => {
              const dv = new DataView(tok.buf as ArrayBuffer);
              dv.setUint32(32, 0, true);
            },
            // 4. invalid used byte (used[1] = 2)
            (tok) => {
              const u8 = new Uint8Array(tok.buf as ArrayBuffer);
              u8[49] = 2;
            },
            // 5. used_count !== len
            (tok) => {
              tok.len = 2;
              tok.freeTop = 2;
            },
            // 6. len + freeTop > cap
            (tok) => {
              tok.len = 2;
              tok.freeTop = 3;
            },
            // 7. gens[0] == 0
            (tok) => {
              const dv = new DataView(tok.buf as ArrayBuffer);
              dv.setUint32(16, 0, true);
            },
          ];

          for (const mutate of corruptCases) {
            const tok = makeValidPacked();
            mutate(tok);
            let caught: unknown;
            try {
              unpack(tok);
            } catch (e) {
              caught = e;
            }
            const t = asTrap(caught);
            expect(t?.code).toBe("T003");
          }
          expect(liveAllocs()).toBe(0);
        };

        verifyCraftedPoolTokens(cInst);
        verifyCraftedPoolTokens(wInst);

        // M6 (C/N-API): invalid trapBusPtr & invalid/unpacked/reclaimed Ring BigInt pointers must trap T003 (never segfault!)
        for (const badBus of [0x12345678n, 1n << 80n, -1n, 0n, "not-a-bigint" as unknown as bigint]) {
          let err: unknown;
          try {
            addon.createInstance({ trap, trapBusPtr: badBus });
          } catch (e) {
            err = e;
          }
          expect(asTrap(err)?.code).toBe("T003");
        }
        // Valid live trapBusPtr succeeds
        const validBusPtr = cInst[TRAP_BUS_PTR_SYMBOL] as bigint;
        expect(validBusPtr).not.toBe(0n);
        const childInst = addon.createInstance({ trap, trapBusPtr: validBusPtr });
        expect(childInst).toBeDefined();

        // Crafted / bogus Ring BigInt pointer on unpack & reclaim
        const cPack = cInst[PACK_HANDLE_SYMBOL] as (h: unknown, tl: unknown[]) => Record<string, unknown>;
        const cUnpack = cInst[UNPACK_HANDLE_SYMBOL] as (tok: unknown) => { dispose(): void };
        const cReclaim = cInst[RECLAIM_RING_TOKEN_SYMBOL] as (tok: unknown) => void;
        const cLiveAllocs = cInst[LIVE_ALLOCS_SYMBOL] as () => number;

        let ringErr: unknown;
        try {
          cUnpack({
            __triadPackedHandle: true,
            kind: "ringTx",
            backend: "c",
            classKey: "ringTx<i32>",
            ptr: 0xdeadbeefn,
            cap: 4,
          });
        } catch (e) {
          ringErr = e;
        }
        expect(asTrap(ringErr)?.code).toBe("T003");

        // Bogus Ring BigInt on reclaim must be a safe no-op
        expect(() => cReclaim({ kind: "ringTx", ptr: 0xdeadbeefn })).not.toThrow();

        // Double-unpack of a real packed Ring token must reject the second unpack with T003!
        const pair = (cInst[makeRingFnName] as (a: unknown) => { tx: { dispose(): void }; rx: { dispose(): void }; dispose(): void })(
          createHostAlloc(),
        );
        const packedPair = cPack(pair, []);
        const txTok = (packedPair.children as Record<string, Record<string, unknown>>).tx!;
        const rxTok = (packedPair.children as Record<string, Record<string, unknown>>).rx!;
        const savedTxPtr = txTok.ptr as bigint;
        const unpackedTx = cUnpack(txTok);
        // Re-attempt unpacking with the saved pointer (already claimed!) -> T003
        let doubleErr: unknown;
        try {
          cUnpack({ ...txTok, ptr: savedTxPtr });
        } catch (e) {
          doubleErr = e;
        }
        expect(asTrap(doubleErr)?.code).toBe("T003");
        unpackedTx.dispose();
        const unpackedRx = cUnpack(rxTok);
        unpackedRx.dispose();
        expect(cLiveAllocs()).toBe(0);
      } finally {
        session.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  test("M1 & M6 (Node + Browser builds): multi-load()/stop() isolation, concurrent async browser load() without ALS collisions, and browser worker pre-claim SAB Ring reclaim", async () => {
    const dir = makeTempDir("triad-m1m6-build-");
    try {
      const cfg = writeProjectConfig(dir);
      writeFileSync(
        join(dir, "delay.mjs"),
        `export function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }
export function delayReject(ms) { return new Promise((_, rej) => setTimeout(() => rej(new Error("expected-reject")), ms)); }\n`,
        "utf8",
      );
      writeFileSync(
        join(dir, "delay.d.mts"),
        `export function delay(ms: number): Promise<void>;
export function delayReject(ms: number): Promise<void>;\n`,
        "utf8",
      );
      const entry = join(dir, "app.ts");
      writeFileSync(
        entry,
        `
import { Ring, Vec, i32, type Alloc, type Port, type RingPair, type RingRx, type RingTx, type Spawn, type i32 as I32 } from "@triad/core";
import { delay } from "./delay.mjs";

function makeFilled(alloc: Alloc, val: I32): Vec<I32> {
  "use owned";
  return Vec.filled<I32>(alloc, 4, val);
}

function sumOwned(v: Vec<I32>): I32 {
  "use owned";
  return v.get(0) + v.get(1) + v.get(2) + v.get(3);
}

function makeRingPair(alloc: Alloc): RingPair<I32> {
  "use owned";
  return Ring.create<I32>(alloc, 4);
}

export async function asyncWork(alloc: Alloc, val: I32, ms: number): Promise<I32> {
  using v = makeFilled(alloc, val);
  await delay(ms);
  return sumOwned(v);
}

export async function asyncCatchWork(alloc: Alloc, val: I32, ms: number): Promise<I32> {
  using v = makeFilled(alloc, val);
  await delay(ms);
  const first = v.get(0);
  await delay(ms);
  return first + sumOwned(v);
}

export function syncSum(alloc: Alloc, val: I32): I32 {
  return sumOwned(makeFilled(alloc, val));
}

async function ringWorker(port: Port<I32, I32>, rx: RingRx<I32>): Promise<void> {
  void rx;
  port.send(i32(1));
}

export function spawnWithRing(alloc: Alloc, sp: Spawn): Port<I32, I32> {
  using pair = makeRingPair(alloc);
  const { tx, rx } = pair;
  void tx;
  return sp.isolate(ringWorker, rx);
}

export function makeTxAndSpawn(alloc: Alloc, sp: Spawn, onReady: (tx: RingTx<I32>, port: Port<I32, I32>) => void): void {
  const { tx, rx } = makeRingPair(alloc);
  const port = sp.isolate(ringWorker, rx);
  onReady(tx, port);
}
`,
        "utf8",
      );

      // 1. Node build: multi-load() + stop(b) must leave (a) working cleanly (even outside ALS!)
      const nodeOut = join(dir, "dist-node");
      const nodeRes = await buildNodeLibrary({
        entryFile: entry,
        outDir: nodeOut,
        target: "node",
        backend: "wasm",
        tsconfigPath: cfg,
      });
      expect(nodeRes.diagnostics).toEqual([]);
      const nodeMod = (await import(pathToFileURL(join(nodeOut, "app.js")).href)) as {
        load: () => Promise<{
          exports: {
            asyncWork: (a: unknown, v: number, ms: number) => Promise<number>;
            syncSum: (a: unknown, v: number) => number;
          };
          createHostCaps: () => { alloc: unknown; spawn: unknown };
          stop: () => Promise<void>;
        }>;
      };
      const nodeA = await nodeMod.load();
      const nodeB = await nodeMod.load();
      await nodeB.stop();
      // Stopping B must NOT break A!
      const capsA = nodeA.createHostCaps();
      expect(nodeA.exports.syncSum(capsA.alloc, 10)).toBe(40);
      expect(await nodeA.exports.asyncWork(capsA.alloc, 7, 10)).toBe(28);
      await nodeA.stop();

      // 2. Browser build: verify concurrent async multi-load() (NO ALS!) + stop(b) + async Worker error SAB Ring reclaim!
      const browserOut = join(dir, "dist-browser");
      const browserRes = await buildBrowserLibrary({
        entryFile: entry,
        outDir: browserOut,
        target: "browser",
        backend: "wasm",
        tsconfigPath: cfg,
      });
      expect(browserRes.diagnostics).toEqual([]);
      const workerCode = readFileSync(join(browserOut, "triad-worker.js"), "utf8");
      expect(workerCode).toContain("__triadArgsClaimed");

      const browserMod = (await import(pathToFileURL(join(browserOut, "app.js")).href)) as {
        load: (opts?: { wasmBytes?: Uint8Array }) => Promise<{
          exports: {
            asyncWork: (a: unknown, v: number, ms: number) => Promise<number>;
            asyncCatchWork: (a: unknown, v: number, ms: number) => Promise<number>;
            syncSum: (a: unknown, v: number) => number;
            makeTxAndSpawn: (
              a: unknown,
              sp: unknown,
              onReady: (tx: { dispose(): void }, port: { close(): void }) => void,
            ) => void;
          };
          createHostCaps: () => { alloc: unknown; spawn: unknown };
          stop: () => Promise<void>;
        }>;
      };
      const wasmBytes = readFileSync(join(browserOut, "module.wasm"));
      const brA = await browserMod.load({ wasmBytes });
      const brB = await browserMod.load({ wasmBytes });
      const bCapsA = brA.createHostCaps();
      const bCapsB = brB.createHostCaps();

      // Interleaved concurrent async calls on TWO browser instances (zero ALS!) —
      // previously brA resumed onto brB's Wasm instance and trapped T008!
      const [rA1, rB1, rA2, rB2] = await Promise.all([
        brA.exports.asyncWork(bCapsA.alloc, 3, 25),
        brB.exports.asyncWork(bCapsB.alloc, 5, 5),
        brA.exports.asyncCatchWork(bCapsA.alloc, 9, 20),
        brB.exports.asyncCatchWork(bCapsB.alloc, 11, 5),
      ]);
      expect([rA1, rB1, rA2, rB2]).toEqual([12, 20, 45, 55]);

      // Stopping brB must NOT break brA!
      await brB.stop();
      expect(brA.exports.syncSum(bCapsA.alloc, 8)).toBe(32);
      expect(await brA.exports.asyncWork(bCapsA.alloc, 6, 10)).toBe(24);

      // M6 (Browser): simulate async Worker startup error BEFORE __triadArgsClaimed -> SAB Ring refcount must drop!
      const prevWorker = (globalThis as Record<string, unknown>).Worker;
      const prevCoi = (globalThis as Record<string, unknown>).crossOriginIsolated;
      let capturedSab: SharedArrayBuffer | undefined;
      let fireWorkerError: (() => void) | undefined;
      class FakeErrorWorker {
        private listeners = new Map<string, ((ev: unknown) => void)[]>();
        terminated = false;
        addEventListener(type: string, fn: (ev: unknown) => void): void {
          const arr = this.listeners.get(type) ?? [];
          arr.push(fn);
          this.listeners.set(type, arr);
        }
        postMessage(msg: { readonly args?: readonly { readonly sab?: SharedArrayBuffer }[] }): void {
          capturedSab = msg.args?.[0]?.sab;
          fireWorkerError = () => {
            for (const fn of this.listeners.get("error") ?? []) {
              fn({ message: "simulated startup failure before claim" });
            }
          };
        }
        terminate(): void {
          this.terminated = true;
        }
      }
      try {
        (globalThis as Record<string, unknown>).Worker = FakeErrorWorker;
        (globalThis as Record<string, unknown>).crossOriginIsolated = true;
        let heldTx: { dispose(): void } | undefined;
        let heldPort: { close(): void } | undefined;
        brA.exports.makeTxAndSpawn(bCapsA.alloc, bCapsA.spawn, (tx, port) => {
          heldTx = tx;
          heldPort = port;
        });
        expect(capturedSab).toBeInstanceOf(SharedArrayBuffer);
        const ctrl = new Int32Array(capturedSab!, 0, 40);
        // Before worker error: refcount == 2 (tx in parent + unclaimed rx token)
        expect(Atomics.load(ctrl, 32)).toBe(2);
        // Trigger async Worker error BEFORE worker sends __triadArgsClaimed -> parent reclaims rx token!
        fireWorkerError?.();
        expect(Atomics.load(ctrl, 32)).toBe(1);
        heldTx?.dispose();
        heldPort?.close();
        expect(Atomics.load(ctrl, 32)).toBe(0);
      } finally {
        if (prevWorker === undefined) delete (globalThis as Record<string, unknown>).Worker;
        else (globalThis as Record<string, unknown>).Worker = prevWorker;
        if (prevCoi === undefined) delete (globalThis as Record<string, unknown>).crossOriginIsolated;
        else (globalThis as Record<string, unknown>).crossOriginIsolated = prevCoi;
      }
      // Drain expected worker startup error on stop
      try {
        await brA.stop();
      } catch {
        // expected simulated worker startup error surfaced on stop()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  test("M2, L1, L5(Wasm txPort), L6: FakeSpawn timer non-deadlock + partial multi-arg reclaim, finishWaiters/makeForwardedPort, Wasm txPort postMessage credit safety, showVal preview bound", async () => {
    // M2a: FakeSpawn must NOT trigger false T006 deadlock when parent awaits setTimeout while isolate waits on recv()
    const fakeSpawn = createFakeSpawn();
    const echo = async (port: { recv: () => Promise<number | undefined>; send: (v: number) => void }): Promise<void> => {
      const x = await port.recv();
      if (x !== undefined) port.send(x + 1);
    };
    registerIsolateEntry("test_m2_echo", echo, "test://m2", "echo");
    const p = fakeSpawn.isolate(echo);
    await new Promise((r) => setTimeout(r, 40));
    p.send(41);
    expect(await p.recv()).toBe(42);
    p.close();
    await fakeSpawn.stop();

    // M2b: FakeSpawn multi-arg partial pack failure must reclaim earlier SAB Ring tokens cleanly!
    const sab = new SharedArrayBuffer(256);
    const ctrl = new Int32Array(sab, 0, 40);
    Atomics.store(ctrl, 32, 2);
    let packCalls = 0;
    const fakeRingHandle = {
      [Symbol.for("triad.nativeHandle")]: true,
      dispose(): void {},
    };
    const fakeInst = {
      [Symbol.for("triad.ownsHandle")]: (h: unknown) => h === fakeRingHandle,
      [Symbol.for("triad.packHandle")]: () => {
        packCalls++;
        return { __triadPackedHandle: true, kind: "ringRx", backend: "wasm", mode: "sab", sab };
      },
      [Symbol.for("triad.unpackHandle")]: () => fakeRingHandle,
      [Symbol.for("triad.reclaimRingToken")]: () => {},
    };
    registerActiveNativeInstance(fakeInst);
    try {
      const dummyWorker = async (_port: unknown, _a: unknown, _b: unknown): Promise<void> => {};
      registerIsolateEntry("test_m2_partial", dummyWorker, "test://m2", "dummyWorker");
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      let packErr: unknown;
      try {
        fakeSpawn.isolate(dummyWorker, fakeRingHandle, cyclic);
      } catch (e) {
        packErr = e;
      }
      expect(asTrap(packErr)?.code).toBe("T003");
      expect(packCalls).toBe(1);
      // Earlier ring token MUST have been reclaimed (refcount decremented 2 -> 1)!
      expect(Atomics.load(ctrl, 32)).toBe(1);
    } finally {
      unregisterActiveNativeInstance(fakeInst);
    }

    // L1: finishWaiters clears hasPendingError & calls notifyErrorDelivered; makeForwardedPort preserves onExternalTrap when trapId is undefined
    const delivered: unknown[] = [];
    const extTraps: Trap[] = [];
    const mc1 = new MessageChannel();
    const mp1 = createMessagePortTriadPort<unknown, unknown>(mc1.port1 as unknown as MessagePortLike, {
      onErrorDelivered(err) {
        delivered.push(err);
      },
      onExternalTrap(t) {
        extTraps.push(t);
      },
    });
    // Forward an untracked port (no trapId) over mc1.port2 -> mc1.port1
    const mcFwd = new MessageChannel();
    const fwdSender = createMessagePortTriadPort<unknown, unknown>(mcFwd.port1 as unknown as MessagePortLike);
    const recvP = mp1.recv();
    const peer1 = createMessagePortTriadPort<unknown, unknown>(mc1.port2 as unknown as MessagePortLike);
    peer1.send(fwdSender);
    const receivedFwd = (await recvP) as { recv: () => Promise<unknown>; close: () => void };
    // Peer of forwarded port closes with trap -> must invoke preserved onExternalTrap!
    const fwdPeer = createMessagePortTriadPort<unknown, unknown>(mcFwd.port2 as unknown as MessagePortLike);
    fwdPeer.closeWithTrap(new Trap("T006", "fwd-untracked-boom"));
    await expect(receivedFwd.recv()).rejects.toThrow(/fwd-untracked-boom/);
    expect(extTraps.some((t) => t.message.includes("fwd-untracked-boom"))).toBe(true);
    receivedFwd.close();
    mp1.close();
    peer1.close();

    // L1 finishWaiters path: queue a pending error, have a waiter, then close() -> notifyErrorDelivered runs and error is cleared
    const mc2 = new MessageChannel();
    const delivered2: unknown[] = [];
    const mp2 = createMessagePortTriadPort<unknown, unknown>(mc2.port1 as unknown as MessagePortLike, {
      onErrorDelivered(err) {
        delivered2.push(err);
      },
    });
    mp2.notifyPeerError(new Error("pending-err"));
    // Trigger recv() which consumes pendingError and calls notifyErrorDelivered
    await expect(mp2.recv()).rejects.toThrow("pending-err");
    expect(delivered2.length).toBe(1);
    mp2.close();
    mc2.port2.close();

    // L5 (Wasm non-COI txPort credit safety): if postMessage throws, inFlight must NOT increment!
    const dir = makeTempDir("triad-l5-wasm-");
    try {
      const cfg = writeProjectConfig(dir);
      const ringFile = join(dir, "ring-l5.ts");
      writeFileSync(
        ringFile,
        `
import { Ring, type Alloc, type RingPair, type i32 } from "@triad/core";
export function makeTinyRing(alloc: Alloc): RingPair<i32> {
  "use owned";
  return Ring.create<i32>(alloc, 1);
}
`,
        "utf8",
      );
      const session = createTsSession();
      try {
        const checked = checkFilesWithStrict([ringFile], { session, tsconfigPath: cfg });
        const ir = lowerCheckedProgramToIr([
          {
            host: checked.hostsByFile.get(resolve(ringFile))!,
            strict: checked.strictByFile.get(resolve(ringFile))!,
          },
        ]);
        const wb = emitWasmBundle(ir);
        const wasmBytes = readFileSync(buildWasmBinary(wb.code, { cacheDir: join(dir, "wcache") }).path);
        const w1 = instantiateWasmModule(wasmBytes, wb.schema, { trap, forceMessagePortRing: true }) as unknown as Record<
          string | symbol,
          unknown
        >;
        const w2 = instantiateWasmModule(wasmBytes, wb.schema, { trap, forceMessagePortRing: true }) as unknown as Record<
          string | symbol,
          unknown
        >;
        const fnName = ir.fileExports.get(resolve(ringFile))?.get("makeTinyRing") ?? "makeTinyRing";
        const pair = (w1[fnName] as (a: unknown) => { tx: { dispose(): void }; rx: { dispose(): void } })(
          createHostAlloc(),
        );
        const packed = (w1[PACK_HANDLE_SYMBOL] as (h: unknown, tl: unknown[]) => { children: { tx: { port: MessagePortLike }; rx: unknown } })(
          pair,
          [],
        );
        // Monkey-patch tx port's postMessage to throw once, then succeed!
        const txPort = packed.children.tx.port;
        const origPost = txPort.postMessage.bind(txPort);
        let shouldFail = true;
        txPort.postMessage = ((...args: Parameters<MessagePortLike["postMessage"]>) => {
          if (shouldFail) {
            shouldFail = false;
            throw new Error("simulated postMessage failure");
          }
          return origPost(...args);
        }) as typeof txPort.postMessage;

        const tx = (w2[UNPACK_HANDLE_SYMBOL] as (t: unknown) => { push(v: number): boolean; dispose(): void })(
          packed.children.tx,
        );
        const rx = (w2[UNPACK_HANDLE_SYMBOL] as (t: unknown) => { dispose(): void })(packed.children.rx);
        // First push throws inside postMessage; capacity is 1, so if inFlight had leaked, second push would return false!
        expect(() => tx.push(123)).toThrow("simulated postMessage failure");
        expect(tx.push(456)).toBe(true);
        tx.dispose();
        rx.dispose();
      } finally {
        session.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // L6: bounded showVal output for huge Uint8Array / ArrayBuffer + explain T015 + unsigned containerIdBase
    expect(explainCode("T015")?.code).toBe("T015");
    const { runTests, clearTests } = await import("@triad/core/internal");
    const { test: regTest } = await import("@triad/core");
    clearTests();
    regTest("huge buffer preview is bounded", (t) => {
      const huge = new Uint8Array(100_000);
      huge[0] = 1;
      t.eq(huge, new Uint8Array(1));
    });
    const r = await runTests();
    clearTests();
    expect(r[0]?.ok).toBe(false);
    expect(r[0]?.failure?.length ?? 0).toBeLessThan(1024);
    expect(r[0]?.failure).toContain("(99936 more)");
    // Verify unsigned shift for threadId=4095
    expect((((((4095 - 1) % 4095) + 1) << 20) >>> 0)).toBe(0xfff00000);
  }, 45_000);

  test("M7 & M8: C header edits invalidate headercheck & native build caches, clearHeaderCheckCache clears pkgLibsCache, tool version fingerprint, and E4009 catches t['ffi'] / { ffi } = t", async () => {
    const dir = makeTempDir("triad-m7m8-");
    try {
      // M7a: tool version fingerprint
      expect(getToolVersionFingerprint("cc").length).toBeGreaterThan(0);

      // M7b: custom pkg-config + header edit invalidates BOTH headercheck & buildNativeAddon without clearing cache!
      const incDir = join(dir, "inc");
      const pcDir = join(dir, "pc");
      const cacheDir = join(dir, "cache");
      mkdirSync(incDir, { recursive: true });
      mkdirSync(pcDir, { recursive: true });
      const hdrPath = join(incDir, "m7hdr.h");
      writeFileSync(hdrPath, `#define M7_VAL 10\nstatic inline int m7_fn(int x) { return x + M7_VAL; }\n`, "utf8");
      const pcPath = join(pcDir, "m7pkg.pc");
      writeFileSync(
        pcPath,
        `Name: m7pkg\nDescription: test\nVersion: 1.0\nCflags: -I${incDir}\nLibs: -lm\n`,
        "utf8",
      );

      const prevPc = process.env.PKG_CONFIG_PATH;
      process.env.PKG_CONFIG_PATH = prevPc ? `${pcDir}:${prevPc}` : pcDir;
      try {
        clearHeaderCheckCache();
        expect(pkgConfigLibs("m7pkg")).toEqual(["-lm"]);
        // Edit .pc Libs and verify clearHeaderCheckCache() also clears pkgLibsCache!
        writeFileSync(
          pcPath,
          `Name: m7pkg\nDescription: test\nVersion: 1.0\nCflags: -I${incDir}\nLibs: -lpthread\n`,
          "utf8",
        );
        expect(pkgConfigLibs("m7pkg")).toEqual(["-lm"]); // still cached before clear
        clearHeaderCheckCache();
        expect(pkgConfigLibs("m7pkg")).toEqual(["-lpthread"]); // cleared!

        // Headercheck + native build cache invalidation on header edit (WITHOUT calling clearHeaderCheckCache!)
        const cfg = writeProjectConfig(dir);
        writeFileSync(
          join(dir, "m7.c.d.ts"),
          `
declare module "c:m7pkg:m7hdr.h" {
  import type { Ffi, i32 } from "@triad/core";
  export const M7_VAL: i32;
  export function m7_fn(ffi: Ffi, x: i32): i32;
}
`,
          "utf8",
        );
        const srcFile = join(dir, "m7.ts");
        writeFileSync(
          srcFile,
          `
import { M7_VAL, m7_fn } from "c:m7pkg:m7hdr.h";
import { type Ffi, type i32 } from "@triad/core";
export function callM7(ffi: Ffi, x: i32): i32 {
  "use owned";
  "use unsafe";
  return m7_fn(ffi, x) + M7_VAL;
}
`,
          "utf8",
        );

        const r1 = checkFile(srcFile, { tsconfigPath: cfg });
        expect(r1.diagnostics).toEqual([]);

        const dummyC = `#include <m7hdr.h>\nint probe_m7(void) { return M7_VAL; }\n`;
        const b1 = buildNativeAddon(dummyC, { cacheDir, extraCflags: [`-I${incDir}`] });
        expect(b1.cached).toBe(false);
        const b1Cached = buildNativeAddon(dummyC, { cacheDir, extraCflags: [`-I${incDir}`] });
        expect(b1Cached.cached).toBe(true);

        // Now modify header so m7_fn signature breaks & M7_VAL changes — DO NOT clearHeaderCheckCache()!
        writeFileSync(
          hdrPath,
          `#define M7_VAL 99\nstatic inline int m7_fn(int x, int y) { return x + y + M7_VAL; }\n`,
          "utf8",
        );
        // 1) headercheck must immediately detect the broken header signature (E2009)
        const r2 = checkFile(srcFile, { tsconfigPath: cfg });
        expect(r2.diagnostics.some((d) => d.code === "E2009")).toBe(true);
        // 2) native build cache hash must change immediately (miss -> recompile)
        const b2 = buildNativeAddon(dummyC, { cacheDir, extraCflags: [`-I${incDir}`] });
        expect(b2.hash).not.toBe(b1.hash);
        expect(b2.cached).toBe(false);
      } finally {
        if (prevPc === undefined) delete process.env.PKG_CONFIG_PATH;
        else process.env.PKG_CONFIG_PATH = prevPc;
        clearHeaderCheckCache();
      }

      // M8: E4009 detects t["ffi"](), t[`ffi`](), const f = t.ffi, const { ffi } = t, ({ ffi } = t), and ({ ffi }) => ...
      const cfg = writeProjectConfig(dir);
      const m8File = join(dir, "m8-ffi.ts");
      writeFileSync(
        m8File,
        `
import { test, type Ffi, type Test } from "@triad/core";

test("bracket and destructured ffi accesses", (t: Test) => {
  const f1 = t["ffi"]();
  const f2 = t[\`ffi\`]();
  const fnRef = t.ffi;
  const { ffi } = t;
  const { ffi: getFfi } = t;
  let assignedFfi: () => Ffi;
  ({ ffi: assignedFfi } = t);
  void f1;
  void f2;
  void fnRef;
  void ffi;
  void getFfi;
  void assignedFfi;
});

test("param destructured ffi", ({ ffi }: Test) => {
  void ffi();
});
`,
        "utf8",
      );
      const m8Run = await runTestFile(m8File, { backend: "wasm", tsconfigPath: cfg });
      const e4009 = m8Run.diagnostics.filter((d) => d.code === "E4009");
      expect(e4009.length).toBeGreaterThanOrEqual(7);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  test("Review hardening: H1/H2/H3/H4/H7/H8/H9/H11/M1/M6/M8 bypasses and runtime stubs", async () => {
    const dir = makeTempDir("triad-review-hardening-");
    try {
      const cfg = writeProjectConfig(dir);

      // 1. H1 bypasses: bracket/alias namespace minting, aliased Object.defineProperty/Reflect.set, const-var dynamic import
      writeFileSync(join(dir, "re-spawn.ts"), `export { createFakeSpawn as alias } from "@triad/core";\n`, "utf8");
      const h1BypassFile = join(dir, "h1-bypasses.ts");
      writeFileSync(
        h1BypassFile,
        `
import * as core from "@triad/core";
import * as re from "./re-spawn.ts";

export function badH1Bypasses(): unknown {
  const s1 = core["createFakeSpawn"]();
  const { alias } = re;
  const f1 = (re).alias;
  const f2 = re["alias"];
  let f3: typeof re.alias;
  ({ alias: f3 } = re);
  const o: Record<string, boolean> = {};
  Object["defineProperty"](o, "__triadAlloc", { value: true });
  Reflect["set"](o, "__triadFfi", true);
  const dp = Object.defineProperty;
  dp(o, "__triadSpawn", { value: true });
  const k = "__triadJs";
  const rset = Reflect.set;
  rset(o, k, true);
  const p = "@triad/core/internal";
  const modP: Promise<unknown> = import(p);
  return [s1, alias(), f1(), f2(), f3(), o, modP];
}
`,
        "utf8",
      );
      const h1Res = checkFile(h1BypassFile, { tsconfigPath: cfg });
      expect(h1Res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
      const h1E5003 = h1Res.diagnostics.filter((d) => d.code === "E5003");
      // 1 core["createFakeSpawn"] + 4 re-export alias forms + 4 defineProperty/Reflect.set + 1 const-var dynamic import = 10
      expect(h1E5003.length).toBeGreaterThanOrEqual(10);
      expect(h1E5003.filter((d) => d.data?.kind === "capability-mint").length).toBeGreaterThanOrEqual(5);
      expect(h1E5003.filter((d) => d.data?.kind === "capability-forge").length).toBeGreaterThanOrEqual(4);
      expect(h1E5003.some((d) => d.data?.kind === "internal-import")).toBe(true);

      // 2. H2, H4, H8, H9, H11 managed bypasses + non-regression on borrowSlice satisfies Slice
      const mngFile = join(dir, "mng-bypasses.ts");
      writeFileSync(
        mngFile,
        `
import { Resource, Vec, i32, usize, type Alloc, type Mut, type Ref, type Slice, type Vec as V, type i32 as I32 } from "@triad/core";

function mkVec(a: Alloc): V<I32> {
  "use owned";
  return Vec.filled<I32>(a, 2, 1);
}
function dropVec(v: V<I32>): void {
  "use owned";
  void v.length;
}
function takeSlice(s: Ref<Slice<I32>>): I32 {
  return s.get(usize(0));
}
function mutBoth(a: Mut<V<I32>>, b: Ref<V<I32>>): void {
  a.set(usize(0), b.get(usize(0)));
}

// H2: satisfies-wrapped mutating method & Symbol.dispose on Ref
export function badH2Sat(v: Ref<V<I32>>): void {
  (v.push satisfies (x: I32) => void)(i32(1));
  (v[Symbol.dispose] satisfies () => void)();
}
// H2 valid: borrowSlice satisfies Slice in borrowed arg position must have 0 diagnostics
export function okBorrowSliceSat(v: Ref<V<I32>>): I32 {
  return takeSlice(v.borrowSlice(usize(0), usize(1)) satisfies Slice<I32>);
}
// H8: contextually typed generator and async borrows
export const badCtxGen: (v: Ref<V<I32>>) => Generator<I32> = function* (v) {
  yield v.get(usize(0));
};
export const badCtxAsync: (v: Ref<V<I32>>) => Promise<I32> = async (v) => {
  await Promise.resolve();
  return v.get(usize(0));
};
// H4: class instance field initializers capturing Resource & Ref<Slice>
export function badClassFieldCapture(a: Alloc, s: Ref<Slice<I32>>): unknown {
  using r = Resource.own(mkVec(a), dropVec);
  class Escaper {
    x = r.borrow().get(usize(0));
    y = s;
  }
  return Escaper;
}
// H9: Record<string, Slice>, Partial<{ s: Slice }>, and <T extends Slice>
export function badBareSliceRecord(m: Record<string, Slice<I32>>): () => I32 | undefined {
  return () => m["a"]?.get(usize(0));
}
export function badBareSlicePartial(p: Partial<{ s: Slice<I32> }>): () => I32 | undefined {
  return () => p.s?.get(usize(0));
}
export function badBareSliceTParam<T extends Slice<I32>>(s: T): () => I32 {
  return () => s.get(usize(0));
}
// H11: .call() aliasing & .apply() rejection (while non-aliasing .call(v, v2) stays valid)
export function badDotCallAliasing(a: Alloc): void {
  using v = mkVec(a);
  using v2 = mkVec(a);
  mutBoth.call(undefined, v, v);
  v.extendFromSlice.call(v, v);
  v.extendFromSlice.call(v, v2);
  mutBoth.apply(undefined, [v, v2]);
}
`,
        "utf8",
      );
      const mngRes = checkFile(mngFile, { tsconfigPath: cfg });
      expect(mngRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
      expect(mngRes.diagnostics.filter((d) => d.code === "E3006").length).toBe(2);
      expect(mngRes.diagnostics.some((d) => d.code === "E3004" && d.data?.kind === "generator-borrow")).toBe(true);
      expect(mngRes.diagnostics.some((d) => d.code === "E3004" && d.data?.kind === "async-borrow")).toBe(true);
      expect(mngRes.diagnostics.some((d) => d.code === "E3004" && d.data?.kind === "resource-escape")).toBe(true);
      expect(mngRes.diagnostics.filter((d) => d.code === "E3004" && d.data?.kind === "slice-position").length).toBe(3);
      expect(mngRes.diagnostics.filter((d) => d.code === "E3005").length).toBe(2);
      expect(mngRes.diagnostics.some((d) => d.code === "E3008")).toBe(true);
      // Confirm okBorrowSliceSat line has zero diagnostics
      const okLine = readFileSync(mngFile, "utf8").split("\n").findIndex((l) => l.includes("return takeSlice(")) + 1;
      expect(mngRes.diagnostics.filter((d) => d.range.start.line === okLine)).toEqual([]);

      // 3. H3: strict satisfies-wrapped conditional borrow & borrowSlice on conditional
      const h3SatFile = join(dir, "h3-sat.ts");
      writeFileSync(
        h3SatFile,
        `
import { type Mut, type Ref, type Slice, type Vec, type i32 } from "@triad/core";

function take2(a: Mut<Slice<i32>>, b: Ref<Vec<i32>>): void {
  "use owned";
  a.set(0, b.get(0));
}
export function badH3Sat(
  cond: boolean,
  m1: Mut<Vec<i32>>,
  m2: Mut<Vec<i32>>,
  r1: Ref<Vec<i32>>,
  r2: Ref<Vec<i32>>,
): void {
  "use owned";
  ((cond ? m1 : m2) satisfies Vec<i32>).copyFrom(m1);
  ((cond ? r1 : r2) satisfies Vec<i32>).push(1);
  take2((cond ? m1 : m2).borrowSlice(0, 2), m1);
}
`,
        "utf8",
      );
      const h3SatRes = checkFile(h3SatFile, { tsconfigPath: cfg });
      expect(h3SatRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
      expect(h3SatRes.diagnostics.filter((d) => d.code === "E3005").length).toBe(2);
      expect(h3SatRes.diagnostics.filter((d) => d.code === "E3006").length).toBeGreaterThanOrEqual(2);

      // 4. M8: const-var bracket & destructuring + nested destructuring assignment
      const m8DynFile = join(dir, "m8-dyn.ts");
      writeFileSync(
        m8DynFile,
        `
import { test, type Test } from "@triad/core";

test("const-key and nested ffi accesses", (t: Test) => {
  const k = "ffi";
  const f1 = t[k]();
  const { [k]: f2 } = t;
  let f3: Test["ffi"];
  ({ a: { ffi: f3 } } = { a: t });
  void [f1, f2, f3];
});
`,
        "utf8",
      );
      const m8DynRun = await runTestFile(m8DynFile, { backend: "wasm", tsconfigPath: cfg });
      expect(m8DynRun.diagnostics.filter((d) => d.code === "E4009").length).toBe(3);

      // 5. H7 runtime: external JS calling exported rt+unsafe stub traps T003 on BOTH Node (C) and Browser (Wasm)
      const h7RtFile = join(dir, "h7-rt-stub.ts");
      writeFileSync(
        h7RtFile,
        `
import { i32, type i32 as I32 } from "@triad/core";
export function secretRtUnsafe(x: I32): I32 {
  "use rt";
  "use unsafe";
  return x + i32(1);
}
export function safeAdd(x: I32): I32 {
  "use rt";
  return x + i32(1);
}
`,
        "utf8",
      );
      const h7NodeOut = join(dir, "dist-h7-node");
      const h7NodeRes = await buildNodeLibrary({
        entryFile: h7RtFile,
        outDir: h7NodeOut,
        target: "node",
        backend: "c",
        tsconfigPath: cfg,
      });
      expect(h7NodeRes.diagnostics).toEqual([]);
      const h7NodeMod = (await import(pathToFileURL(join(h7NodeOut, "app.js")).href)) as {
        load: () => Promise<{ exports: { secretRtUnsafe: (x: number) => number; safeAdd: (x: number) => number }; stop: () => Promise<void> }>;
      };
      const h7NodeApp = await h7NodeMod.load();
      try {
        expect(h7NodeApp.exports.safeAdd(41)).toBe(42);
        let caught: unknown;
        try {
          h7NodeApp.exports.secretRtUnsafe(1);
        } catch (e) {
          caught = e;
        }
        expect(asTrap(caught)?.code).toBe("T003");
      } finally {
        await h7NodeApp.stop();
      }

      // 6. M1 & M6 (Browser): sync reentrancy after await, Resource dispose on await rejection, and stop() timeout SAB Ring reclaim!
      writeFileSync(
        join(dir, "ext.mjs"),
        `export function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }
export function failAfter(ms) { return new Promise((_, rej) => setTimeout(() => rej(new Error("expected-boom")), ms)); }\n`,
        "utf8",
      );
      writeFileSync(
        join(dir, "ext.d.mts"),
        `export function delay(ms: number): Promise<void>;
export function failAfter(ms: number): Promise<void>;\n`,
        "utf8",
      );
      const brEntry = join(dir, "br-hardening.ts");
      writeFileSync(
        brEntry,
        `
import { Resource, Ring, Vec, i32, type Alloc, type Port, type RingPair, type RingRx, type RingTx, type Spawn, type Vec as V, type i32 as I32 } from "@triad/core";
import { delay, failAfter } from "./ext.mjs";

function makeV(alloc: Alloc, val: I32): V<I32> {
  "use owned";
  return Vec.filled<I32>(alloc, 2, val);
}
function sumV(v: V<I32>): I32 {
  "use owned";
  return v.get(0) + v.get(1);
}
function makeRing(alloc: Alloc): RingPair<I32> {
  "use owned";
  return Ring.create<I32>(alloc, 4);
}
export function syncPing(alloc: Alloc): I32 {
  return sumV(makeV(alloc, i32(1)));
}
export async function asyncThenSyncCb(alloc: Alloc, cb: () => void): Promise<I32> {
  using v = makeV(alloc, i32(10));
  await delay(10);
  cb();
  return sumV(v);
}
export async function asyncRejectWithResource(alloc: Alloc): Promise<I32> {
  using r = Resource.own(makeV(alloc, i32(5)), (v) => { void sumV(v); });
  await failAfter(15);
  return r.borrow().get(0);
}
async function hangWorker(port: Port<I32, I32>, rx: RingRx<I32>): Promise<void> {
  void rx;
  port.send(i32(1));
}
export function spawnHangRing(alloc: Alloc, sp: Spawn, onReady: (tx: RingTx<I32>, port: Port<I32, I32>) => void): void {
  const { tx, rx } = makeRing(alloc);
  const port = sp.isolate(hangWorker, rx);
  onReady(tx, port);
}
`,
        "utf8",
      );
      const brOut = join(dir, "dist-br-hard");
      const brBuild = await buildBrowserLibrary({
        entryFile: brEntry,
        outDir: brOut,
        target: "browser",
        backend: "wasm",
        tsconfigPath: cfg,
      });
      expect(brBuild.diagnostics).toEqual([]);
      const brMod = (await import(pathToFileURL(join(brOut, "app.js")).href)) as {
        load: (opts?: { wasmBytes?: Uint8Array; stopTimeoutMs?: number }) => Promise<{
          exports: {
            syncPing: (a: unknown) => number;
            asyncThenSyncCb: (a: unknown, cb: () => void) => Promise<number>;
            asyncRejectWithResource: (a: unknown) => Promise<number>;
            spawnHangRing: (
              a: unknown,
              sp: unknown,
              onReady: (tx: { dispose(): void }, port: { close(): void }) => void,
            ) => void;
          };
          createHostCaps: () => { alloc: unknown; spawn: unknown };
          stop: () => Promise<void>;
        }>;
      };
      const wasmBytes = readFileSync(join(brOut, "module.wasm"));
      const brA = await brMod.load({ wasmBytes, stopTimeoutMs: 25 });
      const brB = await brMod.load({ wasmBytes, stopTimeoutMs: 25 });
      const capsA = brA.createHostCaps();
      const capsB = brB.createHostCaps();

      // M1a: sync callback into brB after await in brA must NOT clobber brA's resumed ctx!
      const v1 = await brA.exports.asyncThenSyncCb(capsA.alloc, () => {
        expect(brB.exports.syncPing(capsB.alloc)).toBe(2);
      });
      expect(v1).toBe(20);

      // M1b: rejection in brA after brB ran must dispose brA's Resource on brA (clean original error, NOT SuppressedError/T003)!
      let rejErr: unknown;
      try {
        const p = brA.exports.asyncRejectWithResource(capsA.alloc);
        setTimeout(() => {
          brB.exports.syncPing(capsB.alloc);
        }, 5);
        await p;
      } catch (e) {
        rejErr = e;
      }
      expect(rejErr).toBeInstanceOf(Error);
      expect((rejErr as Error).name).toBe("Error");
      expect((rejErr as Error).message).toBe("expected-boom");

      // M6: stop() forced-termination timeout reclaims unclaimed SAB Ring refcount!
      const prevWorker = (globalThis as Record<string, unknown>).Worker;
      const prevCoi = (globalThis as Record<string, unknown>).crossOriginIsolated;
      let hangSab: SharedArrayBuffer | undefined;
      let terminated = false;
      class FakeHangingWorker {
        addEventListener(): void {}
        postMessage(msg: { readonly args?: readonly { readonly sab?: SharedArrayBuffer }[] }): void {
          hangSab = msg.args?.[0]?.sab;
        }
        terminate(): void {
          terminated = true;
        }
      }
      let heldTx: { dispose(): void } | undefined;
      let heldPort: { close(): void } | undefined;
      try {
        (globalThis as Record<string, unknown>).Worker = FakeHangingWorker;
        (globalThis as Record<string, unknown>).crossOriginIsolated = true;
        brA.exports.spawnHangRing(capsA.alloc, capsA.spawn, (tx, port) => {
          heldTx = tx;
          heldPort = port;
        });
        expect(hangSab).toBeInstanceOf(SharedArrayBuffer);
        const ctrl = new Int32Array(hangSab!, 0, 40);
        expect(Atomics.load(ctrl, 32)).toBe(2);
        await brA.stop();
        expect(terminated).toBe(true);
        // Forced-termination timeout MUST have reclaimed the unclaimed rx half (2 -> 1)!
        expect(Atomics.load(ctrl, 32)).toBe(1);
        heldTx?.dispose();
        heldPort?.close();
        expect(Atomics.load(ctrl, 32)).toBe(0);
      } finally {
        if (prevWorker === undefined) delete (globalThis as Record<string, unknown>).Worker;
        else (globalThis as Record<string, unknown>).Worker = prevWorker;
        if (prevCoi === undefined) delete (globalThis as Record<string, unknown>).crossOriginIsolated;
        else (globalThis as Record<string, unknown>).crossOriginIsolated = prevCoi;
      }
      await brB.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);
});
