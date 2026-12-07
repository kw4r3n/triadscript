// Shared compiled fixture for all TriadScript Stage 2 & Stage 3 MBT suites.
// Built once in `beforeAll` so C (Node-API), freestanding Wasm, and pure C ASan/UBSan replay
// share a single compilation pass (~5-7s total test runtime).
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeRmSync } from "../helpers.ts";
import {
  LIVE_ALLOCS_SYMBOL,
  LIVE_MANAGED_HANDLES_SYMBOL,
  buildAndLoadNativeAddon,
  buildWasmBinary,
  createTsSession,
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
  readonly cResourceIr: IrModule;
  readonly cResourceAddon: NativeAddon;
}

const MBT_RUNTIME_SOURCE = `
import {
  Arena, OwnedStruct, Pool, Resource, Result, Ring, Vec, ensures, panic, wrapAdd,
  type Alloc, type Arena as ArenaT, type ArenaBuf, type ArenaMark, type Handle, type Mut,
  type Ref, type RingPair, type RingRx, type RingTx, type Slice,
  type i32, type i64, type u8, type usize,
} from "@kw4r3n/triad-core";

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

export function poolClearStrict(p: Mut<Pool<i32>>): void {
  "use rt";
  p.clear();
}

export function poolFirstHandleStrict(p: Ref<Pool<i32>>): Handle<i32> | undefined {
  "use rt";
  return p.firstHandle();
}

export function poolNextHandleStrict(p: Ref<Pool<i32>>, h: Handle<i32>): Handle<i32> | undefined {
  "use rt";
  return p.nextHandle(h);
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

export function arenaMarkStrict(a: Mut<ArenaT>): ArenaMark | undefined {
  "use rt";
  return a.mark();
}

export function arenaRewindStrict(a: Mut<ArenaT>, m: ArenaMark): void {
  "use rt";
  a.rewind(m);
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

// ---- Suite 6: Allocation budget (withAllocBudget) OOM T006 unwind ----
export function makeZeroVecI32(alloc: Alloc, len: usize): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, len, 0);
}

export function mutVecReserve(v: Mut<Vec<i32>>, minCap: usize): usize {
  "use owned";
  v.reserve(minCap);
  return v.capacity;
}

export function budgetMultiUnwind(alloc: Alloc): i32 {
  "use owned";
  const v1 = Vec.filled<i32>(alloc, 4, 11);
  const v2 = Vec.filled<i32>(alloc, 8, 22);
  const a = Arena.create(alloc, 16);
  v1.push(33);
  const b = a.alloc<i32>(2, 5);
  const extra: i32 = b === undefined ? 0 : a.view(b).get(0);
  return v1.get(0) + v2.get(0) + v1.get(4) + extra;
}

export function budgetMultiUnwindRet(alloc: Alloc): Vec<i32> {
  "use owned";
  const v1 = Vec.filled<i32>(alloc, 4, 11);
  const v2 = Vec.filled<i32>(alloc, 8, 22);
  v1.push(v2.get(0));
  return v1;
}

// ---- Suite 7: Ring<i32> SPSC (COI SAB, non-COI credit MessagePort, pure C TriadRing) ----
export function makeRingI32(alloc: Alloc, cap: usize): RingPair<i32> {
  "use owned";
  return Ring.create<i32>(alloc, cap);
}

export function ringPushRt(tx: Mut<RingTx<i32>>, val: i32): boolean {
  "use rt";
  return tx.push(val);
}

export function ringPopRt(rx: Mut<RingRx<i32>>): i32 | undefined {
  "use rt";
  return rx.pop();
}

// ---- Suite 8: Safe Resource LIFO trap unwinding (C & Wasm differential) ----
type SafeResItem = OwnedStruct<{
  readonly id: i32;
  readonly trapKind: i32;
  readonly allocBytesProbe: i32;
  readonly buf: Vec<i32>;
  readonly tx: RingTx<i32>;
}>;

function makeSafeResItem(
  alloc: Alloc,
  id: i32,
  trapKind: i32,
  allocBytesProbe: i32,
  tx: RingTx<i32>,
): SafeResItem {
  "use owned";
  const buf = Vec.filled<i32>(alloc, 2, id);
  return OwnedStruct.create({ id, trapKind, allocBytesProbe, buf, tx });
}

function cleanSafeResWithAlloc(alloc: Alloc, item: SafeResItem): void {
  "use owned";
  const id = item.id;
  const tk = item.trapKind;
  if (item.allocBytesProbe > 0) {
    // Allocate a probe Vec<i32> (16B) before pushing to tx so a tight alloc budget proves which cleanup ran FIRST (LIFO)!
    const probe = Vec.filled<i32>(alloc, 4, id);
    item.tx.push(id + probe.get(0) - id);
  } else {
    item.tx.push(id);
  }
  if (tk === 1) {
    const huge: i32 = 2147483647;
    const boom: i32 = huge + 1;
    void boom;
  } else if (tk === 2) {
    panic("safe-res-cleanup-trap");
  }
}

function cleanSafeResOwn(item: SafeResItem): void {
  "use owned";
  const id = item.id;
  const tk = item.trapKind;
  item.tx.push(id);
  if (tk === 1) {
    const huge: i32 = 2147483647;
    const boom: i32 = huge + 1;
    void boom;
  } else if (tk === 2) {
    panic("safe-res-own-trap");
  }
}

function safeNestedCallee(alloc: Alloc, txC: RingTx<i32>, cTrap: i32, bodyTrap: i32): i32 {
  "use owned";
  using c1 = Resource.own(makeSafeResItem(alloc, 21, cTrap, 0, txC), cleanSafeResOwn);
  if (bodyTrap === 1) {
    const huge: i32 = 2147483647;
    const boom: i32 = huge + c1.borrow().id;
    return boom;
  }
  if (bodyTrap === 2) panic("safe-callee-trap");
  return c1.borrow().id;
}

export function resSafeMain(
  alloc: Alloc,
  tx1: RingTx<i32>,
  tx2: RingTx<i32>,
  tx3: RingTx<i32>,
  depth: i32,
  t1: i32,
  t2: i32,
  t3: i32,
  takeMask: i32,
  exitMode: i32,
  allocProbe: i32,
): Vec<i32> {
  "use owned";
  ensures((r: Vec<i32>) => exitMode !== 4 || r.length === 999);
  using r1 = Resource.ownWith(makeSafeResItem(alloc, 1, t1, allocProbe, tx1), alloc, cleanSafeResWithAlloc);
  const tmp1 = Vec.filled<i32>(alloc, 2, 10);
  if ((takeMask & 1) !== 0) {
    const taken1 = r1.take();
    void taken1;
  }
  if (depth === 1) {
    if (exitMode === 2) {
      const huge: i32 = 2147483647;
      const boom: i32 = huge + tmp1.get(0);
      return Vec.filled<i32>(alloc, 1, boom);
    }
    if (exitMode === 3) panic("safe-body-d1");
    if (exitMode === 5) {
      const n = safeNestedCallee(alloc, tx2, t2, 1);
      return Vec.filled<i32>(alloc, 1, n);
    }
    return Vec.filled<i32>(alloc, 2, 71);
  }
  if (exitMode === 1 && depth === 2) {
    return Vec.filled<i32>(alloc, 2, 72);
  }
  using r2 = Resource.ownWith(makeSafeResItem(alloc, 2, t2, allocProbe, tx2), alloc, cleanSafeResWithAlloc);
  if ((takeMask & 2) !== 0) {
    const taken2 = r2.take();
    void taken2;
  }
  if (depth === 2) {
    if (exitMode === 2) {
      const huge: i32 = 2147483647;
      const boom: i32 = huge + tmp1.get(0);
      return Vec.filled<i32>(alloc, 1, boom);
    }
    if (exitMode === 3) panic("safe-body-d2");
    if (exitMode === 5) {
      const n = safeNestedCallee(alloc, tx3, t3, 0);
      return Vec.filled<i32>(alloc, 1, n);
    }
    return Vec.filled<i32>(alloc, 2, 73);
  }
  if (exitMode === 1) {
    return Vec.filled<i32>(alloc, 2, 74);
  }
  using r3 = Resource.ownWith(makeSafeResItem(alloc, 3, t3, allocProbe, tx3), alloc, cleanSafeResWithAlloc);
  if ((takeMask & 4) !== 0) {
    const taken3 = r3.take();
    void taken3;
  }
  if (exitMode === 2) {
    const huge: i32 = 2147483647;
    const boom: i32 = huge + tmp1.get(0);
    return Vec.filled<i32>(alloc, 1, boom);
  }
  if (exitMode === 3) panic("safe-body-d3");
  return Vec.filled<i32>(alloc, 2, 75);
}

function recurseBoomSafe(n: i32): i32 {
  "use owned";
  if (n <= 0) return 0;
  return 1 + recurseBoomSafe(n - 1);
}

export function resSafeCallDepth(alloc: Alloc, tx1: RingTx<i32>, tx2: RingTx<i32>, depth: i32): i32 {
  "use owned";
  using _r1 = Resource.own(makeSafeResItem(alloc, 1, 0, 0, tx1), cleanSafeResOwn);
  using _r2 = Resource.own(makeSafeResItem(alloc, 2, 0, 0, tx2), cleanSafeResOwn);
  return recurseBoomSafe(depth);
}

// Normal-exit Resource cleanup at exact TRIAD_MAX_CALL_DEPTH (2048): must run both cleanups cleanly!
export function resSafeAtMaxDepth(alloc: Alloc, tx1: RingTx<i32>, tx2: RingTx<i32>, n: i32): i32 {
  "use owned";
  if (n > 1) return resSafeAtMaxDepth(alloc, tx1, tx2, n - 1);
  using _r1 = Resource.own(
    OwnedStruct.create({ id: 1, trapKind: 0, allocBytesProbe: 0, buf: Vec.filled<i32>(alloc, 2, 1), tx: tx1 }),
    cleanSafeResOwn,
  );
  using _r2 = Resource.own(
    OwnedStruct.create({ id: 2, trapKind: 0, allocBytesProbe: 0, buf: Vec.filled<i32>(alloc, 2, 2), tx: tx2 }),
    cleanSafeResOwn,
  );
  return 42;
}

// Recursive Resource cleanup (both trap-unwind and normal-exit): must cooperatively trap instead of SIGSEGV!
type RecResBox = OwnedStruct<{ readonly n: i32; readonly buf: Vec<i32> }>;

function badCleanTrapT001(box: RecResBox): void {
  "use owned";
  using _r = Resource.own(box, badCleanTrapT001);
  const huge: i32 = 2147483647;
  const boom: i32 = huge + 1;
  void boom;
}

export function resSafeRecursiveCleanupTrap(alloc: Alloc): void {
  "use owned";
  badCleanTrapT001(OwnedStruct.create({ n: 1, buf: Vec.filled<i32>(alloc, 2, 5) }));
}

function badCleanNormal(box: RecResBox): void {
  "use owned";
  using _r = Resource.own(box, badCleanNormal);
  void _r;
}

export function resSafeRecursiveCleanupNormal(alloc: Alloc): void {
  "use owned";
  badCleanNormal(OwnedStruct.create({ n: 1, buf: Vec.filled<i32>(alloc, 2, 5) }));
}

// Nested \`using\` inside a Resource cleanup function (exercised on both normal exit and trap unwind)
function cleanOuterWithNestedUsing(alloc: Alloc, item: SafeResItem): void {
  "use owned";
  const { id, trapKind, allocBytesProbe, buf, tx } = item;
  void trapKind;
  void allocBytesProbe;
  void buf;
  using _inner = Resource.own(
    OwnedStruct.create({
      id: id * 10 + 1,
      trapKind: 0,
      allocBytesProbe: 0,
      buf: Vec.filled<i32>(alloc, 2, 99),
      tx,
    }),
    cleanSafeResOwn,
  );
  panic("outer-cleanup-trap");
}

export function resSafeNestedUsingCleanup(
  alloc: Alloc,
  tx1: RingTx<i32>,
  tx2: RingTx<i32>,
  bodyTrap: boolean,
): Vec<i32> {
  "use owned";
  using _r1 = Resource.ownWith(
    makeSafeResItem(alloc, 1, 0, 0, tx1),
    alloc,
    cleanOuterWithNestedUsing,
  );
  using _r2 = Resource.ownWith(
    makeSafeResItem(alloc, 2, 0, 0, tx2),
    alloc,
    cleanOuterWithNestedUsing,
  );
  if (bodyTrap) {
    const huge: i32 = 2147483647;
    const boom: i32 = huge + 1;
    return Vec.filled<i32>(alloc, 1, boom);
  }
  return Vec.filled<i32>(alloc, 2, 55);
}
`;

// C-only exact ordered LIFO trace log fixture (uses Ptr.box<ResTraceLog>, C Node-API + ASan/UBSan/LSan pure C core).
const MBT_C_RESOURCE_SOURCE = `
import {
  OwnedStruct, Ptr, Resource, Ring, Vec, ensures, panic,
  type Alloc, type Ptr as PtrT, type RingPair, type RingTx, type i32, type usize,
} from "@kw4r3n/triad-core";

type ResTraceLog = {
  readonly len: i32;
  readonly e0: i32;
  readonly e1: i32;
  readonly e2: i32;
  readonly e3: i32;
  readonly e4: i32;
  readonly e5: i32;
  readonly e6: i32;
  readonly e7: i32;
};

type ResItem = OwnedStruct<{ readonly id: i32; readonly trapKind: i32; readonly buf: Vec<i32> }>;

export function makeResRing(alloc: Alloc, cap: usize): RingPair<i32> {
  "use owned";
  return Ring.create<i32>(alloc, cap);
}

function resLogAppend(p: PtrT<ResTraceLog>, code: i32): void {
  "use owned";
  "use unsafe";
  const cur = p.read();
  const n = cur.len;
  p.write({
    len: n < 8 ? n + 1 : 8,
    e0: n === 0 ? code : cur.e0,
    e1: n === 1 ? code : cur.e1,
    e2: n === 2 ? code : cur.e2,
    e3: n === 3 ? code : cur.e3,
    e4: n === 4 ? code : cur.e4,
    e5: n === 5 ? code : cur.e5,
    e6: n === 6 ? code : cur.e6,
    e7: n === 7 ? code : cur.e7,
  });
}

function resLogFlushAndUnbox(p: PtrT<ResTraceLog>, tx: RingTx<i32>): void {
  "use owned";
  "use unsafe";
  const log = p.unbox();
  if (log.len > 0) tx.push(log.e0);
  if (log.len > 1) tx.push(log.e1);
  if (log.len > 2) tx.push(log.e2);
  if (log.len > 3) tx.push(log.e3);
  if (log.len > 4) tx.push(log.e4);
  if (log.len > 5) tx.push(log.e5);
  if (log.len > 6) tx.push(log.e6);
  if (log.len > 7) tx.push(log.e7);
}

function makeResItem(alloc: Alloc, id: i32, trapKind: i32): ResItem {
  "use owned";
  const buf = Vec.filled<i32>(alloc, 2, id);
  return OwnedStruct.create({ id, trapKind, buf });
}

function cleanResItem(log: PtrT<ResTraceLog>, item: ResItem): void {
  "use owned";
  "use unsafe";
  const id = item.id;
  const tk = item.trapKind;
  resLogAppend(log, id);
  if (tk === 1) {
    const huge: i32 = 2147483647;
    const boom: i32 = huge + 1;
    void boom;
  } else if (tk === 2) {
    panic("res-cleanup-trap");
  }
}

function resNestedCallee(alloc: Alloc, log: PtrT<ResTraceLog>, c1Trap: i32, c2Trap: i32, bodyTrap: i32): i32 {
  "use owned";
  "use unsafe";
  using c1 = Resource.ownWith(makeResItem(alloc, 21, c1Trap), log, cleanResItem);
  using c2 = Resource.ownWith(makeResItem(alloc, 22, c2Trap), log, cleanResItem);
  if (bodyTrap === 1) {
    const huge: i32 = 2147483647;
    const boom: i32 = huge + c2.borrow().id;
    return boom;
  }
  if (bodyTrap === 2) panic("callee-body-trap");
  return c1.borrow().id + c2.borrow().id;
}

export function resOrderedMain(
  alloc: Alloc,
  tx: RingTx<i32>,
  depth: i32,
  t1: i32,
  t2: i32,
  t3: i32,
  takeMask: i32,
  exitMode: i32,
): Vec<i32> {
  "use owned";
  "use unsafe";
  ensures((r: Vec<i32>) => exitMode !== 4 || r.length === 999);
  const logPtr = Ptr.box<ResTraceLog>(alloc, {
    len: 0, e0: 0, e1: 0, e2: 0, e3: 0, e4: 0, e5: 0, e6: 0, e7: 0,
  });
  using _flush = Resource.ownWith(tx, logPtr, resLogFlushAndUnbox);
  using r1 = Resource.ownWith(makeResItem(alloc, 1, t1), logPtr, cleanResItem);
  const tmp1 = Vec.filled<i32>(alloc, 2, 10);
  if ((takeMask & 1) !== 0) {
    const taken1 = r1.take();
    void taken1;
  }
  if (depth === 1) {
    if (exitMode === 2) {
      const huge: i32 = 2147483647;
      const boom: i32 = huge + tmp1.get(0);
      return Vec.filled<i32>(alloc, 1, boom);
    }
    if (exitMode === 3) panic("body-trap-d1");
    if (exitMode === 5) {
      const n = resNestedCallee(alloc, logPtr, t2, t3, 1);
      return Vec.filled<i32>(alloc, 1, n);
    }
    return Vec.filled<i32>(alloc, 2, 71);
  }
  if (exitMode === 1 && depth === 2) {
    return Vec.filled<i32>(alloc, 2, 72);
  }
  using r2 = Resource.ownWith(makeResItem(alloc, 2, t2), logPtr, cleanResItem);
  if ((takeMask & 2) !== 0) {
    const taken2 = r2.take();
    void taken2;
  }
  if (depth === 2) {
    if (exitMode === 2) {
      const huge: i32 = 2147483647;
      const boom: i32 = huge + tmp1.get(0);
      return Vec.filled<i32>(alloc, 1, boom);
    }
    if (exitMode === 3) panic("body-trap-d2");
    if (exitMode === 5) {
      const n = resNestedCallee(alloc, logPtr, 0, t3, 0);
      return Vec.filled<i32>(alloc, 1, n);
    }
    return Vec.filled<i32>(alloc, 2, 73);
  }
  if (exitMode === 1) {
    return Vec.filled<i32>(alloc, 2, 74);
  }
  using r3 = Resource.ownWith(makeResItem(alloc, 3, t3), logPtr, cleanResItem);
  if ((takeMask & 4) !== 0) {
    const taken3 = r3.take();
    void taken3;
  }
  if (exitMode === 2) {
    const huge: i32 = 2147483647;
    const boom: i32 = huge + tmp1.get(0);
    return Vec.filled<i32>(alloc, 1, boom);
  }
  if (exitMode === 3) panic("body-trap-d3");
  if (exitMode === 5) {
    const n = resNestedCallee(alloc, logPtr, 0, 2, 1);
    return Vec.filled<i32>(alloc, 1, n);
  }
  return Vec.filled<i32>(alloc, 2, 75);
}

export function resOrderedLoop(
  alloc: Alloc,
  tx: RingTx<i32>,
  outerTrap: i32,
  innerTrap: i32,
  loopMode: i32,
): i32 {
  "use owned";
  "use unsafe";
  const logPtr = Ptr.box<ResTraceLog>(alloc, {
    len: 0, e0: 0, e1: 0, e2: 0, e3: 0, e4: 0, e5: 0, e6: 0, e7: 0,
  });
  using _flush = Resource.ownWith(tx, logPtr, resLogFlushAndUnbox);
  using outer = Resource.ownWith(makeResItem(alloc, 10, outerTrap), logPtr, cleanResItem);
  for (let i: i32 = 0; i < 3; i += 1) {
    using inner = Resource.ownWith(makeResItem(alloc, 100 + i, innerTrap), logPtr, cleanResItem);
    if (loopMode === 1 && i === 1) continue;
    if (loopMode === 2 && i === 1) break;
    if (loopMode === 3 && i === 1) return outer.borrow().id + inner.borrow().id;
    if (loopMode === 4 && i === 1) {
      const huge: i32 = 2147483647;
      const boom: i32 = huge + inner.borrow().id;
      return boom;
    }
    if (loopMode === 5 && i === 1) {
      const taken = inner.take();
      void taken;
    }
  }
  return outer.borrow().id;
}

function recurseBoomOrd(n: i32): i32 {
  "use owned";
  if (n <= 0) return 0;
  return 1 + recurseBoomOrd(n - 1);
}

export function resOrderedCallDepth(alloc: Alloc, tx: RingTx<i32>, depth: i32): i32 {
  "use owned";
  "use unsafe";
  const logPtr = Ptr.box<ResTraceLog>(alloc, {
    len: 0, e0: 0, e1: 0, e2: 0, e3: 0, e4: 0, e5: 0, e6: 0, e7: 0,
  });
  using _flush = Resource.ownWith(tx, logPtr, resLogFlushAndUnbox);
  using _r1 = Resource.ownWith(makeResItem(alloc, 1, 0), logPtr, cleanResItem);
  using _r2 = Resource.ownWith(makeResItem(alloc, 2, 0), logPtr, cleanResItem);
  return recurseBoomOrd(depth);
}
`;

export function compileMbtFixtures(): CompiledMbtFixtures {
  const dir = mkdtempSync(join(tmpdir(), "triad-mbt-"));
  try {
    const srcPath = join(dir, "mbt_runtime.ts");
    const cResPath = join(dir, "mbt_c_resource.ts");
    writeFileSync(srcPath, MBT_RUNTIME_SOURCE);
    writeFileSync(cResPath, MBT_C_RESOURCE_SOURCE);

    const tsSession = createTsSession(dir);
    let lowered: ReturnType<typeof lowerFileToIr>;
    let loweredRes: ReturnType<typeof lowerFileToIr>;
    try {
      lowered = lowerFileToIr(srcPath, { session: tsSession });
      if (lowered.diagnostics.length > 0 || !lowered.ir) {
        throw new Error(
          `MBT fixture failed lowering:\n${lowered.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n")}`,
        );
      }
      loweredRes = lowerFileToIr(cResPath, { session: tsSession });
      if (loweredRes.diagnostics.length > 0 || !loweredRes.ir) {
        throw new Error(
          `MBT C resource fixture failed lowering:\n${loweredRes.diagnostics.map((d) => `${d.code}: ${d.message}`).join("\n")}`,
        );
      }
    } finally {
      tsSession.close();
    }
    const cCache = join(dir, "c-cache");
    const wCache = join(dir, "w-cache");
    const cAddon = buildAndLoadNativeAddon(emitNodeAddonC(lowered.ir), { cacheDir: cCache }).addon;
    const cResourceAddon = buildAndLoadNativeAddon(emitNodeAddonC(loweredRes.ir), { cacheDir: cCache }).addon;
    const wBundle = emitWasmBundle(lowered.ir);
    const wBuild = buildWasmBinary(wBundle.code, { cacheDir: wCache });
    const wasmAddon = loadWasmModule(wBuild.path, wBundle.schema);
    const wasmBytes = new Uint8Array(readFileSync(wBuild.path));

    return {
      dir,
      ir: lowered.ir,
      cAddon,
      wasmAddon,
      wasmBytes,
      wasmSchema: wBundle.schema,
      cResourceIr: loweredRes.ir,
      cResourceAddon,
    };
  } catch (e) {
    safeRmSync(dir);
    throw e;
  }
}

export function disposeMbtFixtures(fixtures: CompiledMbtFixtures): void {
  safeRmSync(fixtures.dir);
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
