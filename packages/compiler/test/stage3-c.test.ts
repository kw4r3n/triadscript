import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  buildWasmBinary,
  checkFile,
  createWasmAddonAsync,
  emitCCoreBundle,
  emitWasmBundle,
  explainCode,
  instantiateWasmModuleAsync,
  lowerFileToIr,
  queryFile,
  runTestFile,
  CONSUME_OWNED_STRUCT_SYMBOL,
  LIVE_ALLOCS_SYMBOL,
  LIVE_MANAGED_HANDLES_SYMBOL,
  PACK_HANDLE_SYMBOL,
  RECLAIM_RING_TOKEN_SYMBOL,
  UNPACK_HANDLE_SYMBOL,
} from "../src/index.ts";

describe("Stage 3C: Ring<T>, Send (E2010/E2011), OwnedStruct destructuring, Spawn/Port, FakeSpawn, async Wasm", () => {
  test("1. Ring<T> ops, T014 bounds, and full-consuming OwnedStruct destructuring across strict/rt/managed (--backend=both)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3c-ring-diff-"));
    try {
      const entry = join(dir, "ring_diff.ts");
      writeFileSync(
        entry,
        `import {
  OwnedStruct,
  Ring,
  Vec,
  createHostAlloc,
  f32,
  i32,
  test,
  usize,
  type Alloc,
  type Mut,
  type RingPair,
  type RingRx,
  type RingTx,
  type Test,
} from "@triad/core";

type Sample = { readonly id: i32; readonly val: f32 };
type Boxed = { readonly tag: i32; readonly vec: Vec<i32>; readonly rx: RingRx<i32> };

function makeI32Ring(alloc: Alloc, cap: usize): RingPair<i32> {
  "use owned";
  return Ring.create<i32>(alloc, cap);
}

function makeSampleRing(alloc: Alloc, cap: usize): RingPair<Sample> {
  "use owned";
  return Ring.create<Sample>(alloc, cap);
}

function pushRt(tx: Mut<RingTx<i32>>, v: i32): boolean {
  "use rt";
  return tx.push(v);
}

function popRt(rx: Mut<RingRx<i32>>): i32 | undefined {
  "use rt";
  return rx.pop();
}

function strictDestructureRing(alloc: Alloc): i32 {
  "use owned";
  const { tx, rx } = Ring.create<i32>(alloc, 4);
  if (tx.capacity !== 4 || rx.capacity !== 4) return -1;
  let sum: i32 = 0;
  for (let round: i32 = 0; round < 5; round += 1) {
    for (let k: i32 = 1; k <= 4; k += 1) {
      if (!pushRt(tx, round * 10 + k)) return -2;
    }
    if (pushRt(tx, 999)) return -3; // full
    for (let k: i32 = 1; k <= 4; k += 1) {
      const v = popRt(rx);
      if (v === undefined) return -4;
      sum += v;
    }
    if (popRt(rx) !== undefined) return -5; // empty
  }
  return sum;
}

function makeMixedOwned(alloc: Alloc): OwnedStruct<Boxed> {
  "use owned";
  const { tx, rx } = Ring.create<i32>(alloc, 4);
  tx.push(i32(42));
  tx.push(i32(58));
  const v = Vec.filled<i32>(alloc, 3, i32(7));
  return OwnedStruct.create<Boxed>({ tag: i32(9), vec: v, rx });
}

function strictDestructureMixed(alloc: Alloc): i32 {
  "use owned";
  const { tag: t0, vec: v0, rx: r0 } = makeMixedOwned(alloc);
  const a = r0.pop();
  const b = r0.pop();
  return t0 + v0.get(0) + (a ?? 0) + (b ?? 0);
}

test("strict & rt Ring push/pop/wrap/capacity + destructuring", (t: Test) => {
  const alloc = createHostAlloc();
  // rounds 0..4, k 1..4 => sum = 5*(1+2+3+4) + 4*(0+10+20+30+40) = 50 + 400 = 450
  t.eq(strictDestructureRing(alloc), 450);
  // 9 + 7 + 42 + 58 = 116
  t.eq(strictDestructureMixed(alloc), 116);
});

test("managed Ring & consuming OwnedStruct destructuring + T008 on consumed parent + T014 bounds", (t: Test) => {
  const alloc = createHostAlloc();
  // Invalid capacities trap T014
  t.traps("T014", () => {
    using _r = makeI32Ring(alloc, usize(0));
  });
  t.traps("T014", () => {
    using _r = makeI32Ring(alloc, usize(3));
  });
  t.traps("T014", () => {
    using _r = makeI32Ring(alloc, usize(6));
  });
  t.traps("T014", () => {
    using _r = makeI32Ring(alloc, usize(0x80000001));
  });

  // Consuming destructuring from a local variable invalidates the parent (T008)
  {
    using pair = makeI32Ring(alloc, usize(4));
    const { tx, rx } = pair;
    using _tx = tx;
    using _rx = rx;
    t.traps("T008", () => {
      void pair.tx;
    });
    t.eq(_tx.capacity, 4);
    t.eq(_rx.capacity, 4);
    t.eq(_rx.pop(), undefined);
    t.eq(_tx.push(i32(10)), true);
    t.eq(_tx.push(i32(20)), true);
    t.eq(_tx.push(i32(30)), true);
    t.eq(_tx.push(i32(40)), true);
    t.eq(_tx.push(i32(50)), false);
    t.eq(_rx.pop(), 10);
    t.eq(_tx.push(i32(50)), true);
    t.eq(_rx.pop(), 20);
    t.eq(_rx.pop(), 30);
    t.eq(_rx.pop(), 40);
    t.eq(_rx.pop(), 50);
    t.eq(_rx.pop(), undefined);
  }

  // Copy-record element type in Ring<Sample> + renamed destructuring
  {
    const { tx: sTx, rx: sRx } = makeSampleRing(alloc, usize(2));
    using _sTx = sTx;
    using _sRx = sRx;
    t.eq(_sTx.push({ id: i32(1), val: f32(1.5) }), true);
    t.eq(_sTx.push({ id: i32(2), val: f32(2.5) }), true);
    t.eq(_sTx.push({ id: i32(3), val: f32(3.5) }), false);
    t.eq(_sRx.pop(), { id: 1, val: 1.5 });
    t.eq(_sRx.pop(), { id: 2, val: 2.5 });
    t.eq(_sRx.pop(), undefined);
  }

  // Managed consuming destructuring of mixed Copy + Owned fields
  {
    const { tag, vec, rx: mRx } = makeMixedOwned(alloc);
    using _vec = vec;
    using _mRx = mRx;
    t.eq(tag, 9);
    t.eq(_vec.length, 3);
    t.eq(_vec.get(2), 7);
    t.eq(_mRx.pop(), 42);
    t.eq(_mRx.pop(), 58);
    t.eq(_mRx.pop(), undefined);
  }
});
`,
        "utf8",
      );

      const res = await runTestFile(entry, { backend: "both" });
      expect(res.diagnostics).toEqual([]);
      expect(res.results).toHaveLength(2);
      for (const r of res.results) {
        expect(r.ok, `${r.name}: ${r.failure}`).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("2. 2-Worker SPSC Ring<T> stress test across real Node worker_threads on C, Wasm (COI SAB), and Wasm (non-COI credit MessagePort)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3c-workers-"));
    try {
      writeFileSync(
        join(dir, "yield.mjs"),
        `export function yieldTurn() { return new Promise((r) => setTimeout(r, 0)); }\n`,
        "utf8",
      );
      writeFileSync(
        join(dir, "yield.d.mts"),
        `export function yieldTurn(): Promise<void>;\n`,
        "utf8",
      );
      const entry = join(dir, "spsc_workers.ts");
      writeFileSync(
        entry,
        `import {
  Ring,
  createHostAlloc,
  i32,
  test,
  usize,
  type Alloc,
  type Mut,
  type Port,
  type RingPair,
  type RingRx,
  type RingTx,
  type Test,
} from "@triad/core";
import { yieldTurn } from "./yield.mjs";

function makeRing(alloc: Alloc, cap: usize): RingPair<i32> {
  "use owned";
  return Ring.create<i32>(alloc, cap);
}

function pushRt(tx: Mut<RingTx<i32>>, val: i32): boolean {
  "use rt";
  return tx.push(val);
}

function popRt(rx: Mut<RingRx<i32>>): i32 | undefined {
  "use rt";
  return rx.pop();
}

async function producerWorker(port: Port<i32, i32>, tx: RingTx<i32>, count: i32): Promise<void> {
  using w = tx;
  let fullHits: i32 = 0;
  for (let k = 0; k < count; k++) {
    while (!pushRt(w, i32(k + 1))) {
      fullHits = i32(fullHits + 1);
      await yieldTurn();
    }
  }
  port.send(fullHits);
}

async function consumerWorker(port: Port<{ readonly sum: number; readonly ok: boolean }, i32>, rx: RingRx<i32>, count: i32): Promise<void> {
  using r = rx;
  let sum = 0;
  let expected = 1;
  let ok = true;
  while (expected <= count) {
    const v = popRt(r);
    if (v === undefined) {
      await yieldTurn();
      continue;
    }
    if (v !== expected) ok = false;
    sum += v;
    expected++;
  }
  port.send({ sum, ok });
}

test("2-worker SPSC stress (cap=16, N=600)", async (t: Test) => {
  const alloc = createHostAlloc();
  const spawn = t.spawn();
  const N = 600;
  const { tx, rx } = makeRing(alloc, usize(16));
  using pProd = spawn.isolate(producerWorker, tx, i32(N));
  // Moved tx into isolate -> T008 on reuse
  t.traps("T008", () => {
    void tx.capacity;
  });
  using pCons = spawn.isolate(consumerWorker, rx, i32(N));
  t.traps("T008", () => {
    void rx.capacity;
  });

  const fullHits = await pProd.recv();
  const res = await pCons.recv();
  t.ok(fullHits !== undefined && fullHits >= 0);
  t.ok(res !== undefined && res.ok);
  t.eq(res?.sum, (N * (N + 1)) / 2);
});
`,
        "utf8",
      );

      // 1. Differential C vs Wasm (COI SharedArrayBuffer)
      const diffRes = await runTestFile(entry, { backend: "both" });
      expect(diffRes.diagnostics).toEqual([]);
      expect(diffRes.results).toHaveLength(1);
      expect(diffRes.results[0]!.ok, diffRes.results[0]!.failure).toBe(true);

      // 2. Wasm with forced non-COI credit-based MessagePort fallback
      const mpRes = await runTestFile(entry, { backend: "wasm", forceMessagePortRing: true });
      expect(mpRes.diagnostics).toEqual([]);
      expect(mpRes.results).toHaveLength(1);
      expect(mpRes.results[0]!.ok, mpRes.results[0]!.failure).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("3. Port<S, R> owned container transfers (Vec, Pool+Handle, Arena, nested OwnedStruct) & unread Ring token reclamation (--backend=both + non-COI)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3c-transfer-"));
    try {
      writeFileSync(
        join(dir, "sleep.mjs"),
        `export function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)); }\n`,
        "utf8",
      );
      writeFileSync(
        join(dir, "sleep.d.mts"),
        `export function sleepMs(ms: number): Promise<void>;\n`,
        "utf8",
      );
      const entry = join(dir, "transfer.ts");
      writeFileSync(
        entry,
        `import {
  Arena,
  OwnedStruct,
  Pool,
  Ring,
  Vec,
  createHostAlloc,
  f32,
  i32,
  panic,
  test,
  usize,
  type Alloc,
  type Handle,
  type Mut,
  type Port,
  type RingPair,
  type RingTx,
  type Test,
} from "@triad/core";
import { sleepMs } from "./sleep.mjs";

type Sub = { readonly scale: f32; readonly nums: Vec<i32> };
type Outer = { readonly tag: i32; readonly main: Vec<i32>; readonly sub: OwnedStruct<Sub> };
type PoolBox = { readonly pool: Pool<i32>; readonly h1: Handle<i32> };
type PoolRet = { readonly pool: Pool<i32>; readonly h1: Handle<i32>; readonly h2: Handle<i32> };

function makeVec(alloc: Alloc): Vec<i32> {
  "use owned";
  const v = Vec.create<i32>(alloc, 4);
  v.push(10);
  v.push(20);
  return v;
}

function makePoolBox(alloc: Alloc): OwnedStruct<PoolBox> {
  "use owned";
  const pool = Pool.create<i32>(alloc, 8);
  const h1 = pool.insert(100);
  if (h1 === undefined) {
    panic("pool insert failed");
  }
  return OwnedStruct.create<PoolBox>({ pool, h1 });
}

function wrapPoolRet(pool: Pool<i32>, h1: Handle<i32>, h2: Handle<i32>): OwnedStruct<PoolRet> {
  "use owned";
  return OwnedStruct.create<PoolRet>({ pool, h1, h2 });
}

function makeArena(alloc: Alloc): Arena {
  "use owned";
  const a = Arena.create(alloc, 256);
  const b = a.alloc<i32>(4, 7);
  void b;
  return a;
}

function makeOuter(alloc: Alloc): OwnedStruct<Outer> {
  "use owned";
  const main = Vec.filled<i32>(alloc, 2, 11);
  const nums = Vec.filled<i32>(alloc, 3, 22);
  const sub = OwnedStruct.create<Sub>({ scale: f32(2.5), nums });
  return OwnedStruct.create<Outer>({ tag: 77, main, sub });
}

function makeRing(alloc: Alloc): RingPair<i32> {
  "use owned";
  return Ring.create<i32>(alloc, 4);
}

function sumVec(v: Mut<Vec<i32>>): i32 {
  "use owned";
  v.push(30);
  let s: i32 = 0;
  for (let i: usize = 0; i < v.length; i += 1) {
    s += v.get(i);
  }
  return s;
}

async function vecWorker(port: Port<Vec<i32>, Vec<i32>>): Promise<void> {
  const v = await port.recv();
  if (v === undefined) return;
  v.push(30);
  v.push(40);
  port.send(v);
}

async function poolWorker(
  port: Port<OwnedStruct<PoolRet>, OwnedStruct<PoolBox>>,
): Promise<void> {
  const pkg = await port.recv();
  if (pkg === undefined) return;
  const { pool, h1 } = pkg;
  const oldVal = pool.get(h1);
  pool.set(h1, i32(oldVal + 1));
  const h2 = pool.insert(i32(999));
  if (h2 === undefined) {
    pool.dispose();
    return;
  }
  port.send(wrapPoolRet(pool, h1, h2));
}

async function arenaWorker(port: Port<Arena, Arena>): Promise<void> {
  const a = await port.recv();
  if (a === undefined) return;
  port.send(a);
}

async function outerWorker(port: Port<OwnedStruct<Outer>, OwnedStruct<Outer>>): Promise<void> {
  const o = await port.recv();
  if (o === undefined) return;
  o.main.push(99);
  port.send(o);
}

async function unreadRingSender(port: Port<RingTx<i32>, i32>): Promise<void> {
  const alloc = createHostAlloc();
  const { tx, rx } = makeRing(alloc);
  using _rx = rx;
  port.send(tx);
  // Wait for parent to close port without reading
  await port.recv();
}

test("transfer Vec, Pool+Handle, Arena, nested OwnedStruct across isolates", async (t: Test) => {
  const alloc = createHostAlloc();
  const spawn = t.spawn();

  // 1. Vec round-trip + T008 on moved sender handle
  {
    using p = spawn.isolate(vecWorker);
    const v = makeVec(alloc);
    p.send(v);
    t.traps("T008", () => {
      void v.length;
    });
    const back = await p.recv();
    t.ok(back !== undefined);
    if (back !== undefined) {
      using vb = back;
      t.eq(vb.length, 4);
      t.eq(vb.get(0), 10);
      t.eq(vb.get(3), 40);
      t.eq(sumVec(vb), 130);
    }
  }

  // 2. Pool + Handle preservation across isolates
  {
    using p = spawn.isolate(poolWorker);
    const box = makePoolBox(alloc);
    p.send(box);
    t.traps("T008", () => {
      void box.h1;
    });
    const back = await p.recv();
    t.ok(back !== undefined);
    if (back !== undefined) {
      const { pool: pb, h1, h2 } = back;
      using _pb = pb;
      t.eq(_pb.get(h1), 101);
      t.eq(_pb.get(h2), 999);
      t.eq(_pb.length, 2);
    }
  }

  // 3. Arena round-trip
  {
    using p = spawn.isolate(arenaWorker);
    const a = makeArena(alloc);
    const cap0 = a.capacity;
    const used0 = a.used;
    p.send(a);
    t.traps("T008", () => {
      void a.capacity;
    });
    const back = await p.recv();
    t.ok(back !== undefined);
    if (back !== undefined) {
      using ab = back;
      t.eq(ab.capacity, cap0);
      t.eq(ab.used, used0);
    }
  }

  // 4. Nested OwnedStruct round-trip
  {
    using p = spawn.isolate(outerWorker);
    const o = makeOuter(alloc);
    p.send(o);
    t.traps("T008", () => {
      void o.tag;
    });
    const back = await p.recv();
    t.ok(back !== undefined);
    if (back !== undefined) {
      const { tag, main, sub } = back;
      using _main = main;
      t.eq(tag, 77);
      t.eq(_main.length, 3);
      t.eq(_main.get(2), 99);
      const { scale, nums } = sub;
      using _nums = nums;
      t.eq(scale, 2.5);
      t.eq(_nums.length, 3);
      t.eq(_nums.get(0), 22);
    }
  }
});

test("unread RingTx in closed Port is reclaimed with 0 leaks", async (t: Test) => {
  const spawn = t.spawn();
  const p = spawn.isolate(unreadRingSender);
  // Give worker a moment to enqueue RingTx on parent's MessagePort, then close without calling recv()
  await sleepMs(40);
  p.close();
});
`,
        "utf8",
      );

      const bothRes = await runTestFile(entry, { backend: "both" });
      expect(bothRes.diagnostics).toEqual([]);
      expect(bothRes.results).toHaveLength(2);
      for (const r of bothRes.results) {
        expect(r.ok, `${r.name}: ${r.failure}`).toBe(true);
      }

      const mpRes = await runTestFile(entry, { backend: "wasm", forceMessagePortRing: true });
      expect(mpRes.diagnostics).toEqual([]);
      expect(mpRes.results).toHaveLength(2);
      for (const r of mpRes.results) {
        expect(r.ok, `${r.name}: ${r.failure}`).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("4. Isolate trap propagation (recv & background teardown) on C/Wasm + FakeSpawn (move T008 & 2/3-party deadlock T006)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3c-traps-"));
    try {
      const entry = join(dir, "isolate_traps.ts");
      writeFileSync(
        entry,
        `import {
  Vec,
  createFakeSpawn,
  createHostAlloc,
  i32,
  panic,
  test,
  type Alloc,
  type Port,
  type Test,
} from "@triad/core";

function overflowI32(x: i32): i32 {
  "use owned";
  return x + 1;
}

function makeVec(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, 2, 5);
}

async function crashingWorker(port: Port<i32, i32>): Promise<void> {
  void port;
  const _x = overflowI32(i32(2147483647));
  void _x;
}

async function bgPanicWorker(port: Port<i32, i32>): Promise<void> {
  void port;
  panic("background isolate crash");
}

async function fakeEchoVec(port: Port<Vec<i32>, Vec<i32>>): Promise<void> {
  const v = await port.recv();
  if (v === undefined) return;
  v.push(99);
  port.send(v);
}

async function fakeDeadlock2(port: Port<i32, i32>): Promise<void> {
  await port.recv();
}

async function fakeDeadlockRelay(port: Port<i32, i32>, next: Port<i32, i32>): Promise<void> {
  using _n = next;
  await next.recv();
  port.send(1);
}

test("caught worker T001 via port.recv() does not double-throw on teardown", async (t: Test) => {
  const spawn = t.spawn();
  await t.trapsAsync("T001", async () => {
    using p = spawn.isolate(crashingWorker);
    await p.recv();
  });
});

test("uncaught background worker trap surfaces at test teardown", async (t: Test) => {
  const spawn = t.spawn();
  using _p = spawn.isolate(bgPanicWorker);
  // Intentionally do not call _p.recv(); teardown stopIsolates + checkTrapBus must surface T006
});

test("FakeSpawn deterministic Vec move (T008) + 2-party & 3-party deadlock (T006)", async (t: Test) => {
  const alloc = createHostAlloc();
  // 1. Vec transfer + T008 on moved handle
  {
    const fake = createFakeSpawn();
    const p = fake.isolate(fakeEchoVec);
    const v = makeVec(alloc);
    p.send(v);
    t.traps("T008", () => {
      void v.length;
    });
    const back = await p.recv();
    t.ok(back !== undefined);
    if (back !== undefined) {
      using vb = back;
      t.eq(vb.length, 3);
      t.eq(vb.get(2), 99);
    }
    p.close();
    await fake.stop();
  }

  // 2. 2-party deadlock -> T006
  await t.trapsAsync("T006", async () => {
    const fake = createFakeSpawn();
    using p = fake.isolate(fakeDeadlock2);
    await p.recv();
    await fake.stop();
  });

  // 3. 3-party deadlock (main -> A -> B -> main) -> T006
  await t.trapsAsync("T006", async () => {
    const fake = createFakeSpawn();
    using pB = fake.isolate(fakeDeadlock2);
    using pA = fake.isolate(fakeDeadlockRelay, pB);
    await pA.recv();
    await fake.stop();
  });
});
`,
        "utf8",
      );

      const res = await runTestFile(entry, { backend: "both" });
      expect(res.diagnostics).toEqual([]);
      expect(res.results).toHaveLength(3);
      expect(res.results[0]!.ok, res.results[0]!.failure).toBe(true);
      // Test 2 MUST fail with T006 from uncaught background worker crash (matching on both C and Wasm!)
      expect(res.results[1]!.ok).toBe(false);
      expect(res.results[1]!.trap?.code).toBe("T006");
      expect(res.results[2]!.ok, res.results[2]!.failure).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("5. Static diagnostics: E2010 (Send/Port), E2011 (Spawn.isolate), E3003 (OwnedStruct destructuring), E4002/E4004, query.ts, explainCode", () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3c-diags-"));
    try {
      const file = join(dir, "diags.ts");
      writeFileSync(
        file,
        `import {
  OwnedStruct,
  Ring,
  Vec,
  type Alloc,
  type ArenaBuf,
  type Port,
  type Ptr,
  type Ref,
  type RingPair,
  type RingRx,
  type RingTx,
  type Spawn,
  type f32,
  type i32,
} from "@triad/core";

class WithMethod {
  x = 1;
  bump(): number { return this.x; }
}

function badStrictRing(
  alloc: Alloc,
  _p1: RingTx<ArenaBuf<f32>>,
  _p2: RingRx<Ptr<i32>>,
  _p3: RingPair<Vec<i32>>,
  rxOpt: RingRx<i32 | undefined>,
  rxNull: RingRx<i32 | null>,
): void {
  "use owned";
  const r1 = Ring.create<ArenaBuf<f32>>(alloc, 4);
  const r2 = Ring.create<Vec<i32>>(alloc, 4);
  void r1; void r2;
  const _a = rxOpt.pop();
  const _b = rxNull.pop();
  void _a; void _b;

  // E3003: partial, duplicate, rest, nested OwnedStruct destructuring in strict
  const p1 = Ring.create<i32>(alloc, 4);
  const { tx } = p1;
  void tx;
  const p2 = Ring.create<i32>(alloc, 4);
  const { tx: a1, tx: a2, rx: b1 } = p2;
  void a1; void a2; void b1;
  const p3 = Ring.create<i32>(alloc, 4);
  const { tx: t3, ...rest3 } = p3;
  void t3; void rest3;
}

function badRtRing(alloc: Alloc): void {
  "use rt";
  const p = Ring.create<i32>(alloc, 4);
  void p;
}

function strictFn(_p: Port<i32, i32>): void {
  "use owned";
}

function genericWorker<T>(_p: Port<T, T>): void {
  void _p;
}

export function okWorker(_p: Port<i32, i32>, _x: number): void {
  void _p; void _x;
}

export function nonDetRingReader(rx: RingRx<f32>): f32 | undefined {
  "use owned";
  return rx.pop();
}

export function badManagedSendAndIsolate(
  spawn: Spawn,
  alloc: Alloc,
  rVec: Ref<Vec<i32>>,
  _badPortUndef: Port<i32, i32 | undefined>,
  _badPortCap: Port<Alloc, i32>,
  _badPortRef: Port<Ref<Vec<i32>>, i32>,
  rxOpt: RingRx<i32 | undefined>,
): void {
  void rxOpt.pop();
  const localFn = (_p: Port<i32, i32>) => { void _p; };
  function nestedFn(_p: Port<i32, i32>): void { void _p; }

  // E2011: non-top-level / arrow / strict / generic worker targets
  using _a = spawn.isolate((_p: Port<i32, i32>) => {});
  using _b = spawn.isolate(localFn);
  using _c = spawn.isolate(nestedFn);
  using _d = spawn.isolate(strictFn);
  using _e = spawn.isolate(genericWorker);

  // E2010: non-Send arguments to spawn.isolate
  using _f = spawn.isolate(okWorker, alloc as unknown as number);
  void _f;
  using _g = spawn.isolate(okWorkerNonSend, alloc);
  using _h = spawn.isolate(okWorkerNonSend2, rVec);
  using _i = spawn.isolate(okWorkerNonSend3, new WithMethod());
  using _j = spawn.isolate(okWorkerNonSend4, () => 1);
  void _g; void _h; void _i; void _j;

  // E3003: partial / duplicate / rest OwnedStruct destructuring in managed
  using mp = makeRingPair(alloc);
  const { tx } = mp;
  void tx;
  using mp2 = makeRingPair(alloc);
  const { tx: x1, tx: x2, rx: y1 } = mp2;
  void x1; void x2; void y1;
  using mp3 = makeRingPair(alloc);
  const { tx: z1, ...rest } = mp3;
  void z1; void rest;
}

function makeRingPair(alloc: Alloc): RingPair<i32> {
  "use owned";
  return Ring.create<i32>(alloc, 4);
}

function okWorkerNonSend(_p: Port<i32, i32>, _a: Alloc): void { void _p; void _a; }
function okWorkerNonSend2(_p: Port<i32, i32>, _r: Ref<Vec<i32>>): void { void _p; void _r; }
function okWorkerNonSend3(_p: Port<i32, i32>, _w: WithMethod): void { void _p; void _w; }
function okWorkerNonSend4(_p: Port<i32, i32>, _cb: () => number): void { void _p; void _cb; }
`,
        "utf8",
      );

      const res = checkFile(file);
      const codes = (code: string) => res.diagnostics.filter((d) => d.code === code);
      expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
      // E2010: Ring<ArenaBuf>, Ring<Ptr>, Ring.create<ArenaBuf>, Port<i32, i32|undefined>, Port<Alloc, i32>, Port<Ref<Vec>, i32>, 4 non-Send isolate args
      expect(codes("E2010").length).toBeGreaterThanOrEqual(9);
      // E2011: arrow, localFn, nestedFn, strictFn, genericWorker
      expect(codes("E2011").length).toBeGreaterThanOrEqual(5);
      // E3003: 3 strict + 3 managed
      expect(codes("E3003").length).toBeGreaterThanOrEqual(6);
      // E4002: RingPair<Vec>, Ring.create<Vec>, strict rxOpt/rxNull.pop(), managed rxOpt.pop()
      expect(codes("E4002").length).toBeGreaterThanOrEqual(5);
      // E4004: Ring.create in rt
      expect(codes("E4004").length).toBeGreaterThanOrEqual(1);

      // query.ts: RingRx makes function non-deterministic
      const q = queryFile(file);
      const reader = q.symbols.find((s) => s.name === "nonDetRingReader");
      expect(reader).toBeDefined();
      expect(reader!.deterministic).toBe(false);

      // explainCode entries
      expect(explainCode("E2010")?.title).toBeTruthy();
      expect(explainCode("E2011")?.title).toBeTruthy();
      expect(explainCode("E2013")?.title).toBeTruthy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("6. Async Wasm instantiation (instantiateWasmModuleAsync / createWasmAddonAsync) + standalone ASan/UBSan/LSan C11 TriadRing pthread stress", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3c-async-asan-"));
    try {
      const file = join(dir, "ring_core.ts");
      writeFileSync(
        file,
        `import {
  Ring,
  i32,
  usize,
  type Alloc,
  type Mut,
  type RingPair,
  type RingRx,
  type RingTx,
} from "@triad/core";

export function makeRing(alloc: Alloc, cap: usize): RingPair<i32> {
  "use owned";
  return Ring.create<i32>(alloc, cap);
}

export function pushVal(tx: Mut<RingTx<i32>>, v: i32): boolean {
  "use rt";
  return tx.push(v);
}

export function popVal(rx: Mut<RingRx<i32>>): i32 | undefined {
  "use rt";
  return rx.pop();
}
`,
        "utf8",
      );

      const lowered = lowerFileToIr(file);
      expect(lowered.diagnostics).toEqual([]);
      const ir = lowered.ir!;

      // Part A: Async Wasm instantiation + consumeOwnedStruct + packHandle/unpackHandle/reclaimRingToken
      const wasmBundle = emitWasmBundle(ir);
      const builtWasm = buildWasmBinary(wasmBundle.code);
      const { readFileSync } = await import("node:fs");
      const bytes = readFileSync(builtWasm.path);

      const addonAsync = await createWasmAddonAsync(bytes, wasmBundle.schema);
      const instA = await addonAsync.createInstance();
      const instB = await instantiateWasmModuleAsync(bytes, wasmBundle.schema);

      const pair = instA.makeRing!(0, 8);
      const { tx, rx } = instA[CONSUME_OWNED_STRUCT_SYMBOL]!(pair) as { tx: unknown; rx: unknown };
      const tl: unknown[] = [];
      const rxTok = instA[PACK_HANDLE_SYMBOL]!(rx, tl);
      const rxB = instB[UNPACK_HANDLE_SYMBOL]!(rxTok);
      expect(instA.pushVal!(tx, 123)).toBe(true);
      expect(instA.pushVal!(tx, 456)).toBe(true);
      expect(instB.popVal!(rxB)).toBe(123);
      expect(instB.popVal!(rxB)).toBe(456);
      expect(instB.popVal!(rxB)).toBe(undefined);
      (tx as { dispose(): void }).dispose();
      (rxB as { dispose(): void }).dispose();
      expect(instA[LIVE_ALLOCS_SYMBOL]()).toBe(0);
      expect(instA[LIVE_MANAGED_HANDLES_SYMBOL]()).toBe(0);
      expect(instB[LIVE_ALLOCS_SYMBOL]()).toBe(0);
      expect(instB[LIVE_MANAGED_HANDLES_SYMBOL]()).toBe(0);

      // Reclaim an unread packed ring token -> 0 leaks
      const pair2 = instA.makeRing!(0, 4);
      const { tx: tx2, rx: rx2 } = instA[CONSUME_OWNED_STRUCT_SYMBOL]!(pair2) as {
        tx: { dispose(): void };
        rx: unknown;
      };
      const rx2Tok = instA[PACK_HANDLE_SYMBOL]!(rx2, []);
      instA[RECLAIM_RING_TOKEN_SYMBOL]!(rx2Tok);
      tx2.dispose();
      expect(instA[LIVE_ALLOCS_SYMBOL]()).toBe(0);
      expect(instA[LIVE_MANAGED_HANDLES_SYMBOL]()).toBe(0);

      // Part B: Pure C11 TriadRing cross-pthread stress under ASan + UBSan + LSan
      const cBundle = emitCCoreBundle(ir);
      const mainC = `${cBundle.code}
#include <assert.h>
#include <pthread.h>
#include <stdio.h>

typedef struct {
  TriadRing *r;
  int count;
} ThreadArg;

static void *prod_thread(void *arg) {
  ThreadArg *ta = (ThreadArg *)arg;
  for (int i = 1; i <= ta->count; i++) {
    int32_t v = (int32_t)i;
    while (!triad_ring_push_raw(ta->r, &v)) {}
  }
  return NULL;
}

static void *cons_thread(void *arg) {
  ThreadArg *ta = (ThreadArg *)arg;
  int64_t sum = 0;
  for (int i = 1; i <= ta->count; i++) {
    int32_t v = 0;
    while (!triad_ring_pop_raw(ta->r, &v)) {}
    assert(v == i);
    sum += v;
  }
  assert(sum == (int64_t)ta->count * (ta->count + 1) / 2);
  return NULL;
}

int main(void) {
  TriadCtx ctx = {0};
  ctx.budget_live_limit = -1;
  ctx.budget_total_limit = -1;
  const int N = 10000;
  TriadRing *r = triad_ring_create_raw(&ctx, 16u, (uint32_t)sizeof(int32_t), (uint32_t)_Alignof(int32_t), 1, 1, "asan.c");
  assert(r != NULL && ctx.trap_code == 0 && ctx.live_allocs == 2);
  ThreadArg ta = { r, N };
  pthread_t t1, t2;
  assert(pthread_create(&t1, NULL, prod_thread, &ta) == 0);
  assert(pthread_create(&t2, NULL, cons_thread, &ta) == 0);
  assert(pthread_join(t1, NULL) == 0);
  assert(pthread_join(t2, NULL) == 0);
  // Drop tx normally and reclaim rx as if unread in closed Port
  triad_ring_drop_raw(&ctx, r, true);
  triad_ring_untrack_raw(&ctx, r, false);
  assert(ctx.live_allocs == 0 && ctx.live_bytes == 0);
  triad_ring_reclaim_raw(r);
  // Invalid capacity traps T014 with 0 leaks
  TriadRing *bad = triad_ring_create_raw(&ctx, 3u, 4u, 4u, 2, 2, "asan.c");
  assert(bad == NULL && ctx.trap_code == 14 && ctx.live_allocs == 0);
  return 0;
}
`;
      const cPath = join(dir, "ring_asan.c");
      const binPath = join(dir, "ring_asan");
      writeFileSync(cPath, mainC, "utf8");
      execFileSync(
        process.env.CC || "cc",
        [
          "-std=gnu11",
          "-O1",
          "-g",
          "-pthread",
          "-fsanitize=address,undefined",
          "-fno-omit-frame-pointer",
          cPath,
          "-o",
          binPath,
          "-lm",
        ],
        { stdio: "pipe" },
      );
      execFileSync(binPath, [], {
        stdio: "pipe",
        env: {
          ...process.env,
          ASAN_OPTIONS: "detect_leaks=1",
          UBSAN_OPTIONS: "print_stacktrace=1:halt_on_error=1",
        },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
