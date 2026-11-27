// Shared compiled fixture for all TriadScript Stage 2 MBT suites.
// Built once in `beforeAll` so C (Node-API), freestanding Wasm, and pure C ASan/UBSan replay
// share a single compilation pass (~4-5s total test runtime).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LIVE_ALLOCS_SYMBOL,
  LIVE_MANAGED_HANDLES_SYMBOL,
  buildAndLoadNativeAddon,
  buildWasmBinary,
  emitNodeAddonC,
  emitWasmBundle,
  loadWasmModule,
  lowerFileToIr,
  type IrModule,
  type NativeAddon,
  type NativeInstance,
  type WasmModuleSchema,
} from "../../src/index.ts";

export type VitestApi = Pick<typeof import("vitest"), "describe" | "expect" | "test">;

export interface CompiledMbtFixtures {
  readonly dir: string;
  readonly ir: IrModule;
  readonly cAddon: NativeAddon;
  readonly wasmAddon: NativeAddon;
  readonly wasmBytes: Uint8Array;
  readonly wasmSchema: WasmModuleSchema;
}

const MBT_RUNTIME_SOURCE = `
import {
  Arena, OwnedStruct, Pool, Result, Vec, panic, wrapAdd,
  type Alloc, type Arena as ArenaT, type ArenaBuf, type Handle, type Mut, type Ref, type Slice,
  type i32, type i64, type u8, type usize,
} from "@triad/core";

export type Boxed = OwnedStruct<{ tag: i32; a: Vec<i32>; b: Vec<i32> }>;
export type Inner = OwnedStruct<{ leaf: Vec<i32>; n: i32 }>;
export type Outer = OwnedStruct<{ mid: Inner; tag: i32 }>;
export type ReadonlyBox = OwnedStruct<{ readonly items: Vec<i32>; count: i32 }>;

// ---- Suite 1: Pool<i32> ----
export function makePool(alloc: Alloc, cap: usize): Pool<i32> {
  "use owned";
  return Pool.create<i32>(alloc, cap);
}

export function poolInsertStrict(p: Mut<Pool<i32>>, v: i32): Handle<i32> | undefined {
  "use rt";
  return p.insert(v);
}

export function poolHasStrict(p: Ref<Pool<i32>>, h: Handle<i32>): boolean {
  "use rt";
  return p.has(h);
}

export function poolGetStrict(p: Ref<Pool<i32>>, h: Handle<i32>): i32 {
  "use rt";
  return p.get(h);
}

export function poolSetStrict(p: Mut<Pool<i32>>, h: Handle<i32>, v: i32): void {
  "use rt";
  p.set(h, v);
}

export function poolRemoveStrict(p: Mut<Pool<i32>>, h: Handle<i32>): i32 {
  "use rt";
  return p.remove(h);
}

// ---- Suite 2: Vec + Slice + OwnedStruct lifecycle ----
export function makeBox(alloc: Alloc): Boxed {
  "use owned";
  const a = Vec.create<i32>(alloc, 2);
  const b = Vec.create<i32>(alloc, 2);
  return OwnedStruct.create({ tag: 1, a, b });
}

export function makeVec(alloc: Alloc, cap: usize): Vec<i32> {
  "use owned";
  return Vec.create<i32>(alloc, cap);
}

export function makeFilledVec(alloc: Alloc, len: usize, v: i32): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, len, v);
}

export function mutVecPush(v: Mut<Vec<i32>>, x: i32): usize {
  "use owned";
  v.push(x);
  return v.length;
}

export function mutVecPop(v: Mut<Vec<i32>>): i32 | undefined {
  "use owned";
  return v.pop();
}

export function mutVecClear(v: Mut<Vec<i32>>): void {
  "use owned";
  v.clear();
}

export function mutVecClearAndTrap(v: Mut<Vec<i32>>): void {
  "use owned";
  v.clear();
  panic("forced-clear-trap");
}

export function mutBoxSetTag(st: Mut<Boxed>, tag: i32): i32 {
  "use rt";
  st.tag = tag;
  return st.tag;
}

export function copySlice(dst: Mut<Slice<i32>>, src: Ref<Slice<i32>>): usize {
  "use rt";
  const n: usize = dst.length < src.length ? dst.length : src.length;
  for (let i: usize = 0; i < n; i += 1) {
    dst.set(i, src.get(i));
  }
  return n;
}

export function aliasMutVecAndSlice(v: Mut<Vec<i32>>, s: Ref<Slice<i32>>): usize {
  "use owned";
  let acc: i32 = 0;
  for (let i: usize = 0; i < s.length; i += 1) {
    acc = wrapAdd(acc, s.get(i));
  }
  v.push(acc);
  return v.length;
}

export function consumeVecSum(v: Vec<i32>): i32 {
  "use owned";
  let acc: i32 = 0;
  for (let i: usize = 0; i < v.length; i += 1) {
    acc = wrapAdd(acc, v.get(i));
  }
  return acc;
}

// ---- Suite 2B: Nested OwnedStruct, readonly OwnedStruct, Option/Result atomic moves ----
export function makeOuter(alloc: Alloc, initVal: i32): Outer {
  "use owned";
  const leaf = Vec.filled<i32>(alloc, 2, initVal);
  const mid: Inner = OwnedStruct.create({ leaf, n: initVal });
  return OwnedStruct.create({ mid, tag: 1 });
}

export function makeInner(alloc: Alloc, initVal: i32): Inner {
  "use owned";
  const leaf = Vec.filled<i32>(alloc, 1, initVal);
  return OwnedStruct.create({ leaf, n: initVal });
}

export function mutInnerPush(m: Mut<Inner>, v: i32): usize {
  "use owned";
  m.leaf.push(v);
  m.n = wrapAdd(m.n, v);
  return m.leaf.length;
}

export function setOuterMid(o: Mut<Outer>, fresh: Inner): void {
  "use owned";
  o.mid = fresh;
}

export function setInnerLeaf(m: Mut<Inner>, fresh: Vec<i32>): void {
  "use owned";
  m.leaf = fresh;
}

export function makeReadonlyBox(alloc: Alloc, initVal: i32): ReadonlyBox {
  "use owned";
  const items = Vec.filled<i32>(alloc, 2, initVal);
  return OwnedStruct.create({ items, count: 0 });
}

export function mutReadonlyBoxBump(b: Mut<ReadonlyBox>, inc: i32): i32 {
  "use owned";
  b.count = wrapAdd(b.count, inc);
  return b.count;
}

export function takeVecAndI32(v: Vec<i32>, delta: i32): i32 {
  "use owned";
  let acc: i32 = delta;
  for (let i: usize = 0; i < v.length; i += 1) {
    acc = wrapAdd(acc, v.get(i));
  }
  return acc;
}

export function takeVecAndResultI32(v: Vec<i32>, r: Result<i32, "none">): i32 {
  "use owned";
  const base: i32 = r.kind === "ok" ? r.value : 0;
  return wrapAdd(consumeVecSum(v), base);
}

export function takeResultVec(r: Result<Vec<i32>, "none">): i32 {
  "use owned";
  if (r.kind === "err") return -1;
  return consumeVecSum(r.value);
}

export function takeOptionVec(v: Vec<i32> | undefined): i32 {
  "use owned";
  if (v === undefined) return -2;
  return consumeVecSum(v);
}

export function makeResultVec(alloc: Alloc, okFlag: boolean, v: i32): Result<Vec<i32>, "empty"> {
  "use owned";
  if (!okFlag) return Result.err<"empty">("empty");
  return Result.ok<Vec<i32>>(Vec.filled<i32>(alloc, 1, v));
}

export function outerTrapUnwind(alloc: Alloc, shouldTrap: boolean): i32 {
  "use owned";
  const o = makeOuter(alloc, 7);
  if (shouldTrap) {
    mutVecClearAndTrap(o.mid.leaf);
  }
  return o.mid.leaf.get(0) + o.tag;
}

// ---- Suite 3: Arena multi-alignment ----
export function makeArena(alloc: Alloc, bytes: usize): ArenaT {
  "use owned";
  return Arena.create(alloc, bytes);
}

export function arenaResetStrict(a: Mut<ArenaT>): void {
  "use rt";
  a.reset();
}

export function arenaAllocU8(a: Mut<ArenaT>, len: usize, init: u8): ArenaBuf<u8> | undefined {
  "use rt";
  return a.alloc<u8>(len, init);
}

export function arenaAllocI32(a: Mut<ArenaT>, len: usize, init: i32): ArenaBuf<i32> | undefined {
  "use rt";
  return a.alloc<i32>(len, init);
}

export function arenaAllocI64(a: Mut<ArenaT>, len: usize, init: i64): ArenaBuf<i64> | undefined {
  "use rt";
  return a.alloc<i64>(len, init);
}

export function arenaViewLenU8(a: Ref<ArenaT>, b: ArenaBuf<u8>): usize {
  "use rt";
  return a.view(b).length;
}

export function arenaViewLenI32(a: Ref<ArenaT>, b: ArenaBuf<i32>): usize {
  "use rt";
  return a.view(b).length;
}

export function arenaViewLenI64(a: Ref<ArenaT>, b: ArenaBuf<i64>): usize {
  "use rt";
  return a.view(b).length;
}

export function arenaReadU8(a: Ref<ArenaT>, b: ArenaBuf<u8>, idx: usize): u8 {
  "use rt";
  return a.view(b).get(idx);
}

export function arenaWriteU8(a: Mut<ArenaT>, b: ArenaBuf<u8>, idx: usize, v: u8): void {
  "use rt";
  a.view(b).set(idx, v);
}

export function arenaReadI32(a: Ref<ArenaT>, b: ArenaBuf<i32>, idx: usize): i32 {
  "use rt";
  return a.view(b).get(idx);
}

export function arenaWriteI32(a: Mut<ArenaT>, b: ArenaBuf<i32>, idx: usize, v: i32): void {
  "use rt";
  a.view(b).set(idx, v);
}

export function arenaReadI64(a: Ref<ArenaT>, b: ArenaBuf<i64>, idx: usize): i64 {
  "use rt";
  return a.view(b).get(idx);
}

export function arenaWriteI64(a: Mut<ArenaT>, b: ArenaBuf<i64>, idx: usize, v: i64): void {
  "use rt";
  a.view(b).set(idx, v);
}

// ---- Suite 4: Wasm allocator realloc via Vec<u8> ----
export function makeByteVec(alloc: Alloc, cap: usize): Vec<u8> {
  "use owned";
  return Vec.create<u8>(alloc, cap);
}
`;

export function compileMbtFixtures(): CompiledMbtFixtures {
  const dir = mkdtempSync(join(tmpdir(), "triad-mbt-"));
  try {
    const srcPath = join(dir, "mbt_runtime.ts");
    writeFileSync(srcPath, MBT_RUNTIME_SOURCE);

    const lowered = lowerFileToIr(srcPath);
    if (lowered.diagnostics.length > 0 || !lowered.ir) {
      throw new Error(
        `MBT fixture failed lowering:\n${lowered.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n")}`,
      );
    }
    const cCache = join(dir, "c-cache");
    const wCache = join(dir, "w-cache");
    const cAddon = buildAndLoadNativeAddon(emitNodeAddonC(lowered.ir), { cacheDir: cCache }).addon;
    const wBundle = emitWasmBundle(lowered.ir);
    const wBuild = buildWasmBinary(wBundle.code, { cacheDir: wCache });
    const wasmAddon = loadWasmModule(wBuild.path, wBundle.schema);
    const wasmBytes = new Uint8Array(readFileSync(wBuild.path));

    return { dir, ir: lowered.ir, cAddon, wasmAddon, wasmBytes, wasmSchema: wBundle.schema };
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

export function disposeMbtFixtures(fixtures: CompiledMbtFixtures): void {
  rmSync(fixtures.dir, { recursive: true, force: true });
}

export function checkAllocAccounting(inst: NativeInstance, expectedLiveAllocs: number): string | undefined {
  const liveAllocs = inst[LIVE_ALLOCS_SYMBOL]();
  const liveManaged = inst[LIVE_MANAGED_HANDLES_SYMBOL]();
  const strictInternal = liveAllocs - liveManaged;
  if (strictInternal !== 0) {
    return `strict_internal_live=${strictInternal} (live_allocs=${liveAllocs}, live_managed=${liveManaged})`;
  }
  if (liveAllocs !== expectedLiveAllocs) {
    return `live_allocs=${liveAllocs}, expected=${expectedLiveAllocs}`;
  }
  return undefined;
}
