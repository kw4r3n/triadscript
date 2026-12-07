import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { splitShellFlags } from "../src/build-cache.ts";
import { main as cliMain } from "../src/cli.ts";
import {
  buildProject,
  checkFile,
  clearHeaderCheckCache,
  emitCCoreBundle,
  emitNodeAddonC,
  lowerFileToIr,
  pkgConfigExists,
  runTestFile,
  sanitizeCflags,
  sanitizeLdflags,
} from "../src/index.ts";
import { createNodeSpawnHost, renderNodeWorkerBootstrapModule } from "../src/spawn-node.ts";
import { cstructT, hasPtrStrictType, numT, ptrT, sameStrictType } from "../src/strict-types.ts";
import { TEST_ASAN_OPTIONS } from "./helpers.ts";

describe("Stage 3 Regressions & Hardening (review fixes + edge cases)", () => {
  let cLibDir = "";
  let prevPkgConfigPath: string | undefined;

  beforeAll(() => {
    cLibDir = mkdtempSync(join(tmpdir(), "triad-3reg-clib-"));
    writeFileSync(
      join(cLibDir, "reglib.h"),
      `#ifndef REGLIB_H
#define REGLIB_H
#include <stdint.h>
typedef int32_t (*RegInnerFn)(int32_t);
RegInnerFn reg_get_inner_fn(void);
int32_t reg_add(int32_t a, int32_t b);
#endif
`,
      "utf8",
    );
    writeFileSync(
      join(cLibDir, "reglib.c"),
      `#include "reglib.h"
static int32_t reg_inc(int32_t x) { return x + 1; }
RegInnerFn reg_get_inner_fn(void) { return reg_inc; }
int32_t reg_add(int32_t a, int32_t b) { return a + b; }
`,
      "utf8",
    );
    execFileSync(
      process.env.CC || "cc",
      [
        "-std=gnu11",
        "-O2",
        "-shared",
        "-fPIC",
        join(cLibDir, "reglib.c"),
        "-o",
        join(cLibDir, "libreglib.so"),
      ],
      { stdio: "pipe" },
    );
    writeFileSync(
      join(cLibDir, "reglib.pc"),
      [
        `prefix=${cLibDir}`,
        "Name: reglib",
        "Description: TriadScript Stage 3 regression C FFI fixture",
        "Version: 1.0.0",
        `Cflags: -I${cLibDir}`,
        `Libs: -L${cLibDir} -Wl,-rpath,${cLibDir} -lreglib`,
        "",
      ].join("\n"),
      "utf8",
    );
    prevPkgConfigPath = process.env.PKG_CONFIG_PATH;
    process.env.PKG_CONFIG_PATH = prevPkgConfigPath ? `${cLibDir}:${prevPkgConfigPath}` : cLibDir;
    clearHeaderCheckCache();
  });

  afterAll(() => {
    if (prevPkgConfigPath === undefined) delete process.env.PKG_CONFIG_PATH;
    else process.env.PKG_CONFIG_PATH = prevPkgConfigPath;
    clearHeaderCheckCache();
    if (cLibDir) rmSync(cLibDir, { recursive: true, force: true });
  });

  test("1. Consuming OwnedStruct/Ring destructuring + trap unwind has 0 double-free / 0 leaks (--backend=both + ASan/UBSan)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3reg-destr-"));
    try {
      const file = join(dir, "destr_trap.ts");
      writeFileSync(
        file,
        `import {
  OwnedStruct,
  Ring,
  Vec,
  i32,
  panic,
  test,
  type Alloc,
  type Test,
} from "@kw4r3n/triad-core";

export function destrVecTrap(a: Alloc): i32 {
  "use owned";
  const s = OwnedStruct.create({ v1: Vec.create<i32>(a, 4), v2: Vec.create<i32>(a, 4) });
  const { v1, v2 } = s;
  v1.push(i32(1));
  v2.push(i32(2));
  panic("boom-vec");
}

export function destrRingTrap(a: Alloc): i32 {
  "use owned";
  const { tx, rx } = Ring.create<i32>(a, 4);
  void tx.push(i32(7));
  void rx.pop();
  panic("boom-ring");
}

test("strict destructuring followed by trap unwinds cleanly without double-free", (t: Test) => {
  const a = t.alloc();
  t.traps("T006", () => { void destrVecTrap(a); });
  t.traps("T006", () => { void destrRingTrap(a); });
});
`,
        "utf8",
      );

      const res = await runTestFile(file, { backend: "both" });
      expect(res.diagnostics).toEqual([]);
      expect(res.results).toHaveLength(1);
      expect(res.results[0]!.ok, res.results[0]!.failure).toBe(true);

      // Verify standalone C core under ASan + UBSan + LSan!
      const lowered = lowerFileToIr(file);
      expect(lowered.diagnostics).toEqual([]);
      const ir = lowered.ir!;
      const bundle = emitCCoreBundle(ir);
      const harness = `
#include <assert.h>
#include <stdio.h>
int main(void) {
  TriadCtx ctx;
  triad_ctx_init(&ctx);
  (void)triad_fn_destrVecTrap(&ctx, 0u);
  assert(ctx.trap_code == 6 && ctx.live_allocs == 0 && ctx.live_bytes == 0);
  triad_clear_trap(&ctx);
  (void)triad_fn_destrRingTrap(&ctx, 0u);
  assert(ctx.trap_code == 6 && ctx.live_allocs == 0 && ctx.live_bytes == 0);
  triad_clear_trap(&ctx);
  triad_ctx_destroy(&ctx);
  printf("DESTR_ASAN_OK\\n");
  return 0;
}
`;
      const cPath = join(dir, "destr_asan.c");
      const binPath = join(dir, "destr_asan");
      writeFileSync(cPath, `${bundle.code}\n${harness}`, "utf8");
      execFileSync(
        process.env.CC || "cc",
        ["-std=gnu11", "-O1", "-g", "-fsanitize=address,undefined", "-fno-omit-frame-pointer", cPath, "-lm", "-pthread", "-o", binPath],
        { stdio: "pipe" },
      );
      const asanOut = execFileSync(binPath, { encoding: "utf8", env: { ...process.env, ASAN_OPTIONS: TEST_ASAN_OPTIONS } });
      expect(asanOut.trim()).toBe("DESTR_ASAN_OK");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("2. Multi-Ring move args (maxMovesInType), aligned i64/nested Ring<T>, and >512B classKey transfer (--backend=both)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3reg-ring-"));
    try {
      const hugeFields = Array.from({ length: 30 }, (_, i) => `readonly very_long_field_name_number_${i}: Vec<i32>`).join("; ");
      const hugeInits = Array.from({ length: 30 }, (_, i) => `very_long_field_name_number_${i}: Vec.create<i32>(a, 1)`).join(", ");
      const file = join(dir, "ring_moves_and_ck.ts");
      writeFileSync(
        file,
        `import {
  OwnedStruct,
  Ring,
  Vec,
  f64,
  i32,
  i64,
  test,
  type Alloc,
  type Port,
  type RingPair,
  type RingRx,
  type RingTx,
  type Test,
} from "@kw4r3n/triad-core";

type AlignedEvent = { readonly tag: i32; readonly ts: i64; readonly nested: { readonly x: f64; readonly y: i32 } };
type Huge = { ${hugeFields} };

function mkI32Ring(a: Alloc): RingPair<i32> {
  "use owned";
  return Ring.create<i32>(a, 4);
}
function mkAlignedRing(a: Alloc): RingPair<AlignedEvent> {
  "use owned";
  return Ring.create<AlignedEvent>(a, 4);
}
function takeTwoRingTx(t1: RingTx<i32>, t2: RingTx<i32>): i32 {
  "use owned";
  void t1.push(i32(10));
  void t2.push(i32(20));
  return i32(30);
}
function takeTwoRingRx(r1: RingRx<i32>, r2: RingRx<i32>): i32 {
  "use owned";
  const a = r1.pop() ?? i32(0);
  const b = r2.pop() ?? i32(0);
  return a + b;
}
function mkHuge(a: Alloc): OwnedStruct<Huge> {
  "use owned";
  return OwnedStruct.create<Huge>({ ${hugeInits} });
}

async function alignedWorker(p: Port<i64, i32>, rx: RingRx<AlignedEvent>): Promise<void> {
  using r = rx;
  let sum: i64 = 0n;
  let got = 0;
  while (got < 6) {
    const v = r.pop();
    if (v === undefined) {
      await Promise.resolve();
      continue;
    }
    sum = i64(sum + v.ts + i64(v.tag) + i64(v.nested.y));
    got++;
  }
  p.send(sum);
}

async function hugeWorker(p: Port<i32, i32>, h: OwnedStruct<Huge>): Promise<void> {
  using _h = h;
  p.send(i32(_h.very_long_field_name_number_0.capacity));
}

test("multi-RingTx/RingRx move args, aligned i64/nested Ring<T>, and >512B classKey unpack", async (t: Test) => {
  const a = t.alloc();
  const { tx: tx1, rx: rx1 } = mkI32Ring(a);
  const { tx: tx2, rx: rx2 } = mkI32Ring(a);
  t.eq(takeTwoRingTx(tx1, tx2), 30);
  t.eq(takeTwoRingRx(rx1, rx2), 30);

  const sp = t.spawn();
  const { tx: aTx, rx: aRx } = mkAlignedRing(a);
  using _aTx = aTx;
  using ap = sp.isolate(alignedWorker, aRx);
  let sent = 0;
  while (sent < 6) {
    if (_aTx.push({ tag: i32(sent), ts: i64(BigInt(sent) * 1000000000000n), nested: { x: f64(sent), y: i32(10) } })) {
      sent++;
    } else {
      await Promise.resolve();
    }
  }
  t.eq(await ap.recv(), 15000000000075n);

  const huge = mkHuge(a);
  using hp = sp.isolate(hugeWorker, huge);
  const cap = await hp.recv();
  t.ok(cap !== undefined && cap >= 1);
});
`,
        "utf8",
      );
      const res = await runTestFile(file, { backend: "both" });
      expect(res.diagnostics).toEqual([]);
      expect(res.results).toHaveLength(1);
      expect(res.results[0]!.ok, res.results[0]!.failure).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("3. Cross-worker Pool & Arena container ID disjointness (T011/T012 intact both directions, --backend=both)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3reg-cid-"));
    try {
      const file = join(dir, "container_id_disjoint.ts");
      writeFileSync(
        file,
        `import {
  Arena,
  Pool,
  i32,
  test,
  type Alloc,
  type ArenaBuf,
  type Mut,
  type Pool as PoolT,
  type Port,
  type Test,
} from "@kw4r3n/triad-core";

function mkPool(a: Alloc): PoolT<i32> { "use owned"; return Pool.create<i32>(a, 4); }
function mkArena(a: Alloc): Arena { "use owned"; return Arena.create(a, 256); }
function allocArenaVal(ar: Mut<Arena>, v: i32): ArenaBuf<i32> | undefined {
  "use owned";
  return ar.alloc<i32>(1, v);
}
function readArenaVal(ar: Mut<Arena>, b: ArenaBuf<i32>): i32 {
  "use owned";
  return ar.view(b).get(0);
}

async function workerPool(port: Port<PoolT<i32>, PoolT<i32>>, a: Alloc): Promise<void> {
  const lp = mkPool(a);
  const lh = lp.insert(i32(777));
  const fp = await port.recv();
  if (fp !== undefined) {
    using _fp = fp;
    if (lh !== undefined && _fp.has(lh)) {
      lp.dispose();
      return;
    }
    port.send(lp);
  } else {
    lp.dispose();
  }
}

async function workerArena(port: Port<Arena, Arena>, a: Alloc): Promise<void> {
  const la = mkArena(a);
  const lb = allocArenaVal(la, i32(555));
  const fa = await port.recv();
  if (fa !== undefined) {
    using _fa = fa;
    void lb;
    port.send(la);
  } else {
    la.dispose();
  }
}

test("cross-worker Pool & Arena container IDs never collide in either direction", async (t: Test) => {
  const a = t.alloc();
  const sp = t.spawn();

  const pMain = mkPool(a);
  const hMain = pMain.insert(i32(111));
  t.ok(hMain !== undefined);
  using portP = sp.isolateWithAlloc(a, workerPool);
  portP.send(pMain);
  const wp = await portP.recv();
  t.ok(wp !== undefined);
  if (wp !== undefined) {
    using _wp = wp;
    using pMain2 = mkPool(a);
    const h2 = pMain2.insert(i32(222));
    t.ok(h2 !== undefined);
    if (h2 !== undefined) {
      t.eq(_wp.has(h2), false);
      t.traps("T011", () => { void _wp.get(h2); });
    }
  }

  const aMain = mkArena(a);
  const bMain = allocArenaVal(aMain, i32(333));
  t.ok(bMain !== undefined);
  using portA = sp.isolateWithAlloc(a, workerArena);
  portA.send(aMain);
  const wa = await portA.recv();
  t.ok(wa !== undefined);
  if (wa !== undefined && bMain !== undefined) {
    using _wa = wa;
    t.traps("T012", () => { void readArenaVal(_wa, bMain); });
    using aMain2 = mkArena(a);
    const b2 = allocArenaVal(aMain2, i32(444));
    t.ok(b2 !== undefined);
    if (b2 !== undefined) {
      t.traps("T012", () => { void readArenaVal(_wa, b2); });
    }
  }
});
`,
        "utf8",
      );
      const res = await runTestFile(file, { backend: "both" });
      expect(res.diagnostics).toEqual([]);
      expect(res.results).toHaveLength(1);
      expect(res.results[0]!.ok, res.results[0]!.failure).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("4. Real-Worker Port-over-Port forwarding, forwarded trapId isolation, and FakeSpawn transferred Port + unread reclaim", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3reg-ports-"));
    try {
      writeFileSync(join(dir, "delay.mjs"), "export function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }\n", "utf8");
      writeFileSync(join(dir, "delay.d.mts"), "export function delay(ms: number): Promise<void>;\n", "utf8");

      const file = join(dir, "port_forwarding.ts");
      writeFileSync(
        file,
        `import { createFakeSpawn, i32, panic, test, type Port, type Test } from "@kw4r3n/triad-core";
import { delay } from "./delay.mjs";

async function echoWorker(p: Port<i32, i32>): Promise<void> {
  const v = await p.recv();
  if (v !== undefined) p.send(i32(v + 10));
}

async function relayWorker(p: Port<i32, Port<i32, i32>>): Promise<void> {
  const peer = await p.recv();
  if (peer !== undefined) {
    using pr = peer;
    pr.send(i32(32));
    const reply = await pr.recv();
    p.send(reply ?? i32(-1));
  }
}

async function workerBTrap(p: Port<i32, i32>): Promise<void> {
  const v = await p.recv();
  void v;
  panic("boomB");
}

async function workerARelayThenTrap(p: Port<Port<i32, i32>, i32>, bPort: Port<i32, i32>): Promise<void> {
  p.send(bPort);
  const go = await p.recv();
  void go;
  panic("boomA");
}

async function fakeSlowWorker(p: Port<i32, i32>): Promise<void> {
  await delay(20);
  p.send(i32(99));
}

async function fakeRelayWorker(p: Port<Port<i32, i32>, i32>, target: Port<i32, i32>): Promise<void> {
  await Promise.resolve();
  p.send(target);
}

async function fakeWaitClosedPeer(p: Port<i32, i32>): Promise<void> {
  const v = await p.recv();
  if (v === undefined) {
    // Peer was closed via reclaimTransferTokens -> exit cleanly without hanging!
    return;
  }
  p.send(v);
}

test("real worker Port-over-Port forwarding and sender T008", async (t: Test) => {
  const sp = t.spawn();
  const echoPort = sp.isolate(echoWorker);
  using relayPort = sp.isolate(relayWorker);
  relayPort.send(echoPort);
  t.traps("T008", () => { echoPort.send(i32(1)); });
  t.eq(await relayPort.recv(), 42);
});

test("forwarded Port trapId isolation does not duplicate or swallow carrier worker trap", async (t: Test) => {
  const sp = t.spawn();
  const bPort = sp.isolate(workerBTrap);
  using aPort = sp.isolate(workerARelayThenTrap, bPort);
  const fwd = await aPort.recv();
  t.ok(fwd !== undefined);
  if (fwd !== undefined) {
    using f = fwd;
    f.send(i32(1));
    await t.trapsAsync("T006", async () => {
      await f.recv();
    });
  }
  aPort.send(i32(1));
  await t.trapsAsync("T006", async () => {
    await aPort.recv();
  });
});

test("FakeSpawn transferred Port to main avoids false deadlock and reclaims unread queued Ports", async (t: Test) => {
  const fs = createFakeSpawn();
  const slowPort = fs.isolate(fakeSlowWorker);
  using relayPort = fs.isolate(fakeRelayWorker, slowPort);
  const forwarded = await relayPort.recv();
  t.ok(forwarded !== undefined);
  if (forwarded !== undefined) {
    using fwd = forwarded;
    t.eq(await fwd.recv(), 99);
  }

  // Unread transferred FakePort in closed peer queue must close its peer so fakeWaitClosedPeer finishes cleanly!
  const orphanPort = fs.isolate(fakeWaitClosedPeer);
  using holderPort = fs.isolate(fakeRelayWorker, orphanPort);
  // Let fakeRelayWorker enqueue orphanPort into holderPort's queue via microtasks (before setImmediate deadlock check), then close unread!
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  holderPort.close();
  await fs.stop();
});
`,
        "utf8",
      );
      const res = await runTestFile(file, { backend: "both" });
      expect(res.diagnostics).toEqual([]);
      expect(res.results).toHaveLength(3);
      for (const r of res.results) {
        expect(r.ok, `${r.name}: ${r.failure}`).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("5. TriadRtBox type-tag & cross-instance free, concurrent async multi-load(), C FFI node build, non-COI credit backpressure, multi-file rtAudioKernel + zero-len Float32Array", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3reg-build-"));
    try {
      writeFileSync(join(dir, "delay.mjs"), "export function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }\n", "utf8");
      writeFileSync(join(dir, "delay.d.mts"), "export function delay(ms: number): Promise<void>;\n", "utf8");

      writeFileSync(
        join(dir, "k1.ts"),
        `import { f32, type Mut, type Slice, type usize } from "@kw4r3n/triad-core";
export function render(g: f32, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  for (let i: usize = 0; i < frames; i += 1) out.set(i, g);
}
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "k2.ts"),
        `import { f32, type Mut, type Slice, type usize } from "@kw4r3n/triad-core";
export function render(g: f32, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  for (let i: usize = 0; i < frames; i += 1) out.set(i, g * f32(2.0));
}
`,
        "utf8",
      );

      // Part A: Concurrent async multi-load() + TriadRtBox cross-instance free + wrong handle + colliding kernels + zero-len Float32Array + non-COI credit backpressure
      const entryA = join(dir, "multi_load_app.ts");
      writeFileSync(
        entryA,
        `import {
  Ring,
  Vec,
  f32,
  i32,
  rtAudioKernel,
  usize,
  type Alloc,
  type Mut,
  type Port,
  type RingPair,
  type RingRx,
  type Spawn,
  type Vec as VecT,
} from "@kw4r3n/triad-core";
import { delay } from "./delay.mjs";
import * as k1 from "./k1.ts";
import * as k2 from "./k2.ts";

export const kern1 = rtAudioKernel(k1.render);
export const kern2 = rtAudioKernel(k2.render);

export function makeVecWith(a: Alloc, val: i32): VecT<i32> {
  "use owned";
  const v = Vec.create<i32>(a, 4);
  v.push(val);
  return v;
}
export function readVec(v: Mut<VecT<i32>>): i32 {
  "use owned";
  return v.get(0);
}
export async function asyncRoundtrip(a: Alloc, val: i32, ms: number): Promise<i32> {
  using v = makeVecWith(a, val);
  await delay(ms);
  return readVec(v);
}

export function mkRing(a: Alloc, cap: usize): RingPair<i32> {
  "use owned";
  return Ring.create<i32>(a, cap);
}

async function delayedConsumer(p: Port<i32, i32>, rx: RingRx<i32>): Promise<void> {
  using r = rx;
  const go = await p.recv();
  if (go === undefined) return;
  let sum: i32 = 0;
  let got = 0;
  while (got < 6) {
    const v = r.pop();
    if (v === undefined) {
      await delay(5);
      continue;
    }
    sum = i32(sum + v);
    got++;
  }
  p.send(sum);
}

export async function testCredit(
  a: Alloc,
  sp: Spawn,
): Promise<{ readonly saturatedFalse: boolean; readonly resumedTrue: boolean; readonly sum: number }> {
  const { tx, rx } = mkRing(a, usize(4));
  using _tx = tx;
  using p = sp.isolate(delayedConsumer, rx);
  const ok1 = _tx.push(i32(1)) && _tx.push(i32(2)) && _tx.push(i32(3)) && _tx.push(i32(4));
  const fifth = _tx.push(i32(5));
  p.send(i32(1));
  let resumed = false;
  for (let i = 0; i < 40; i++) {
    if (_tx.push(i32(5))) {
      resumed = true;
      break;
    }
    await delay(10);
  }
  while (!_tx.push(i32(6))) {
    await delay(10);
  }
  const sum = (await p.recv()) ?? -1;
  return { saturatedFalse: ok1 && !fifth, resumedTrue: resumed, sum };
}
`,
        "utf8",
      );

      for (const backend of ["c", "wasm"] as const) {
        const outDir = join(dir, `dist-multi-${backend}`);
        const built = await buildProject({ entryFile: entryA, outDir, target: "node", backend, mode: "lib" });
        expect(built.diagnostics).toEqual([]);
        const mod = (await import(pathToFileURL(join(outDir, "app.js")).href)) as {
          load: (o?: { forceMessagePortRing?: boolean }) => Promise<{
            exports: {
              kern1: { init(s: number): { render(b: Float32Array, f: number): void; dispose(): void } };
              kern2: { init(s: number): { render(b: Float32Array, f: number): void; dispose(): void } };
              makeVecWith(a: unknown, v: number): { dispose(): void };
              asyncRoundtrip(a: unknown, v: number, ms: number): Promise<number>;
              testCredit(a: unknown, s: unknown): Promise<{ saturatedFalse: boolean; resumedTrue: boolean; sum: number }>;
            };
            createHostCaps: () => { alloc: unknown; spawn: unknown; ffi?: Record<string, unknown> };
            stop: () => Promise<void>;
          }>;
        };

        const app1 = await mod.load(backend === "wasm" ? { forceMessagePortRing: true } : undefined);
        const app2 = await mod.load(backend === "wasm" ? { forceMessagePortRing: true } : undefined);
        const c1 = app1.createHostCaps();
        const c2 = app2.createHostCaps();
        if (backend === "c") {
          expect(c1.ffi).toEqual({ __triadCapability: true, __triadFfi: true });
        } else {
          expect(c1.ffi).toBeUndefined();
        }

        // Concurrent interleaved async calls on two load() instances remain completely isolated!
        const [r1, r2] = await Promise.all([
          app1.exports.asyncRoundtrip(c1.alloc, 101, 25),
          app2.exports.asyncRoundtrip(c2.alloc, 202, 5),
        ]);
        expect([r1, r2]).toEqual([101, 202]);

        // TriadRtBox: wrong handle type-tag -> T003; cross-instance render -> T008/T003; colliding multi-file kernels + zero-len Float32Array!
        const v1 = app1.exports.makeVecWith(c1.alloc, 7);
        const b1 = app1.exports.kern1.init(0.25);
        const b2 = app1.exports.kern2.init(0.25);
        const b1App2 = app2.exports.kern1.init(0.25);
        expect("free" in app1.exports.kern1).toBe(false);
        expect("render" in app1.exports.kern1).toBe(false);
        expect("free" in b1).toBe(false);
        expect(() => b1.render.call(v1, new Float32Array(2), 2)).toThrow(/T003/);
        expect(() => b1App2.render.call(b1, new Float32Array(2), 2)).toThrow(backend === "c" ? /T008/ : /T003/);
        const o1 = new Float32Array(2);
        const o2 = new Float32Array(2);
        b1.render(o1, 2);
        b2.render(o2, 2);
        b1.render(new Float32Array(0), 0);
        expect(Array.from(o1)).toEqual([0.25, 0.25]);
        expect(Array.from(o2)).toEqual([0.5, 0.5]);
        b1.dispose();
        b2.dispose();
        b1App2.dispose();
        v1.dispose();

        if (backend === "wasm") {
          const creditRes = await app1.exports.testCredit(c1.alloc, c1.spawn);
          expect(creditRes).toEqual({ saturatedFalse: true, resumedTrue: true, sum: 21 });
        }

        await app1.stop();
        await app2.stop();
      }

      // Part B: triad build --target=node --backend=c with real C FFI shared library (including fn returning fn-ptr!)
      writeFileSync(
        join(dir, "reglib.c.d.ts"),
        `declare module "c:reglib:reglib.h" {
  import type { Ffi, Ptr, i32 } from "@kw4r3n/triad-core";
  export function reg_get_inner_fn(ffi: Ffi): Ptr<(x: i32) => i32>;
  export function reg_add(ffi: Ffi, a: i32, b: i32): i32;
}
`,
        "utf8",
      );
      const entryFfi = join(dir, "ffi_build_app.ts");
      writeFileSync(
        entryFfi,
        `import { type Ffi, type i32 } from "@kw4r3n/triad-core";
import { reg_add, reg_get_inner_fn } from "c:reglib:reglib.h";
export function callReg(ffi: Ffi, a: i32, b: i32): i32 {
  "use owned";
  "use unsafe";
  const fp = reg_get_inner_fn(ffi);
  if (fp.isNull()) return -1;
  return reg_add(ffi, a, b);
}
`,
        "utf8",
      );
      const outFfi = join(dir, "dist-ffi");
      const builtFfi = await buildProject({
        entryFile: entryFfi,
        outDir: outFfi,
        target: "node",
        backend: "c",
        mode: "lib",
      });
      expect(builtFfi.diagnostics).toEqual([]);
      const modFfi = (await import(pathToFileURL(join(outFfi, "app.js")).href)) as {
        load: () => Promise<{
          exports: { callReg: (ffi: unknown, a: number, b: number) => number };
          createHostCaps: () => { ffi?: Record<string, unknown> };
          stop: () => Promise<void>;
        }>;
      };
      const appFfi = await modFfi.load();
      const capsFfi = appFfi.createHostCaps();
      expect(capsFfi.ffi).toEqual({ __triadCapability: true, __triadFfi: true });
      expect(appFfi.exports.callReg(capsFfi.ffi, 19, 23)).toBe(42);
      await appFfi.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("6. Ptr/ConstPtr.slice().borrowSlice() chain (E3006 on ConstPtr), OwnedStruct & Capability Send (E2010), and triad query unsafe text tag", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3reg-fe-"));
    try {
      const fPtr = join(dir, "ptr_chain.ts");
      writeFileSync(
        fPtr,
        `import { f32, type ConstPtr, type Mut, type Ptr, type Ref, type Slice } from "@kw4r3n/triad-core";
function takeRef(s: Ref<Slice<f32>>): f32 { "use owned"; return s.get(0); }
function takeMut(s: Mut<Slice<f32>>): void { "use owned"; s.set(0, f32(1)); }
export function okChain(p: Ptr<f32>): f32 {
  "use owned";
  "use unsafe";
  takeMut(p.slice(4).borrowSlice(0, 2));
  return takeRef(p.slice(4).borrowSlice(0, 2));
}
export function badChain(cp: ConstPtr<f32>): void {
  "use owned";
  "use unsafe";
  takeMut(cp.slice(4).borrowSlice(0, 2));
}
`,
        "utf8",
      );
      const rPtr = checkFile(fPtr);
      expect(rPtr.diagnostics.map((d) => d.code)).toEqual(["E3006"]);

      const fSend = join(dir, "owned_cap_send.ts");
      writeFileSync(
        fSend,
        `import { type Alloc, type OwnedStruct, type Port, type i32 } from "@kw4r3n/triad-core";
export type BadPort = Port<OwnedStruct<{ readonly x: i32 }> & Alloc, i32>;
`,
        "utf8",
      );
      const rSend = checkFile(fSend);
      expect(rSend.diagnostics.some((d) => d.code === "E2010")).toBe(true);

      const fQuery = join(dir, "clean_unsafe.ts");
      writeFileSync(
        fQuery,
        `import { type i32 } from "@kw4r3n/triad-core";
export function okUnsafe(x: i32): i32 {
  "use owned";
  "use unsafe";
  return x;
}
`,
        "utf8",
      );
      let qOut = "";
      const qCode = await cliMain(["query", fQuery], (s) => { qOut += s; }, () => {});
      expect(qCode).toBe(0);
      expect(qOut).toContain("okUnsafe");
      expect(qOut).toContain("[strict unsafe deterministic=false]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("7. TriadTrapBus C11 drain CAS (2u -> 3u -> 0u) is race-free under ThreadSanitizer with concurrent publishers and drainers", () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3reg-trapbus-tsan-"));
    try {
      const f = join(dir, "tiny.ts");
      writeFileSync(
        f,
        `import { type i32 } from "@kw4r3n/triad-core";
export function inc(x: i32): i32 {
  "use owned";
  return x + 1;
}
`,
        "utf8",
      );
      const lowered = lowerFileToIr(f);
      expect(lowered.diagnostics).toEqual([]);
      const napiC = emitNodeAddonC(lowered.ir!);
      const startMarker = "/* ---- Independent Atomic-Refcounted External Trap Bus (Decision 7) ---- */";
      const endMarker = "typedef struct TriadHandle {";
      const startIdx = napiC.indexOf(startMarker);
      const endIdx = napiC.indexOf(endMarker, startIdx);
      expect(startIdx).toBeGreaterThan(-1);
      expect(endIdx).toBeGreaterThan(startIdx);
      const busSlice = napiC.slice(startIdx, endIdx);
      expect(busSlice).toContain(
        "atomic_compare_exchange_strong_explicit(&bus->state, &expected, 3u, memory_order_acq_rel, memory_order_relaxed)",
      );

      const harnessC = `#include <assert.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define TRIAD_UNUSED __attribute__((unused))
typedef pthread_mutex_t TriadMutex;
#define TRIAD_MUTEX_INIT PTHREAD_MUTEX_INITIALIZER
#define triad_mutex_lock(m) pthread_mutex_lock((m))
#define triad_mutex_unlock(m) pthread_mutex_unlock((m))
typedef void *napi_env;
typedef void *napi_ref;
typedef struct TriadCtx {
  int32_t trap_code;
  int32_t trap_line;
  int32_t trap_col;
  const char *trap_file;
  const char *trap_msg;
  uint32_t unwinding;
  uint64_t ext_trap_seq;
} TriadCtx;

${busSlice}

static TriadTrapBus *g_bus = NULL;
static _Atomic int g_pub_done = 0;
static _Atomic int g_drained_count = 0;

static void *publisher_thread(void *arg) {
  int id = *(int *)arg;
  for (int i = 1; i <= 15000; i++) {
    char file_buf[64];
    char msg_buf[64];
    int code = (id == 0) ? 2 : 6;
    snprintf(file_buf, sizeof(file_buf), "file_%d_%d.ts", id, i);
    snprintf(msg_buf, sizeof(msg_buf), "msg_%d_%d", id, i);
    TriadCtx ctx = { code, i, id, file_buf, msg_buf };
    triad_trap_bus_publish(g_bus, &ctx);
  }
  atomic_fetch_add_explicit(&g_pub_done, 1, memory_order_release);
  return NULL;
}

static void *drainer_thread(void *arg) {
  (void)arg;
  TriadNapiCtx nctx;
  memset(&nctx, 0, sizeof(nctx));
  nctx.trap_bus = g_bus;
  for (;;) {
    memset(&nctx.core, 0, sizeof(nctx.core));
    if (triad_napi_drain_trap_bus(&nctx)) {
      int id = nctx.core.trap_col;
      int i = nctx.core.trap_line;
      int want_code = (id == 0) ? 2 : 6;
      char want_file[64];
      char want_msg[64];
      snprintf(want_file, sizeof(want_file), "file_%d_%d.ts", id, i);
      snprintf(want_msg, sizeof(want_msg), "msg_%d_%d", id, i);
      assert(nctx.core.trap_code == want_code);
      assert(nctx.core.trap_file != NULL && strcmp(nctx.core.trap_file, want_file) == 0);
      assert(nctx.core.trap_msg != NULL && strcmp(nctx.core.trap_msg, want_msg) == 0);
      atomic_fetch_add_explicit(&g_drained_count, 1, memory_order_relaxed);
    } else if (atomic_load_explicit(&g_pub_done, memory_order_acquire) >= 2 &&
               atomic_load_explicit(&g_bus->state, memory_order_acquire) == 0u) {
      break;
    }
  }
  return NULL;
}

int main(void) {
  g_bus = triad_trap_bus_create();
  assert(g_bus != NULL);
  int id0 = 0, id1 = 1;
  pthread_t p0, p1, d0, d1;
  assert(pthread_create(&d0, NULL, drainer_thread, NULL) == 0);
  assert(pthread_create(&d1, NULL, drainer_thread, NULL) == 0);
  assert(pthread_create(&p0, NULL, publisher_thread, &id0) == 0);
  assert(pthread_create(&p1, NULL, publisher_thread, &id1) == 0);
  pthread_join(p0, NULL);
  pthread_join(p1, NULL);
  pthread_join(d0, NULL);
  pthread_join(d1, NULL);
  int drained = atomic_load(&g_drained_count);
  assert(drained > 0);

  /* Verify Option 1 first-trap-wins drain: when nctx->core.trap_code != 0, draining preserves the first trap AND clears the bus so subsequent calls are not contaminated. */
  TriadCtx ext = { 2, 77, 3, "keep.ts", "must be drained" };
  triad_trap_bus_publish(g_bus, &ext);
  assert(atomic_load_explicit(&g_bus->state, memory_order_acquire) == 2u);
  TriadNapiCtx busy_nctx;
  memset(&busy_nctx, 0, sizeof(busy_nctx));
  busy_nctx.trap_bus = g_bus;
  busy_nctx.core.trap_code = 6;
  assert(triad_napi_drain_trap_bus(&busy_nctx) == true);
  assert(busy_nctx.core.trap_code == 6);
  assert(atomic_load_explicit(&g_bus->state, memory_order_acquire) == 0u);
  TriadNapiCtx clean_nctx;
  memset(&clean_nctx, 0, sizeof(clean_nctx));
  clean_nctx.trap_bus = g_bus;
  assert(triad_napi_drain_trap_bus(&clean_nctx) == false);
  /* Fresh publish after drain still surfaces cleanly on a clean context. */
  TriadCtx ext2 = { 2, 88, 4, "fresh.ts", "fresh trap" };
  triad_trap_bus_publish(g_bus, &ext2);
  assert(triad_napi_drain_trap_bus(&clean_nctx) == true);
  assert(clean_nctx.core.trap_code == 2);
  assert(strcmp(clean_nctx.core.trap_msg, "fresh trap") == 0);
  assert(atomic_load_explicit(&g_bus->state, memory_order_acquire) == 0u);

  triad_trap_bus_release(g_bus);
  printf("TRAPBUS_TSAN_OK:%d\\n", drained);
  return 0;
}
`;
      const cPath = join(dir, "trapbus_tsan.c");
      const binPath = join(dir, "trapbus_tsan");
      writeFileSync(cPath, harnessC, "utf8");
      execFileSync(
        process.env.CC || "cc",
        ["-std=gnu11", "-O1", "-g", "-fsanitize=thread", cPath, "-pthread", "-o", binPath],
        { stdio: "pipe" },
      );
      const out = execFileSync(binPath, { encoding: "utf8" }).trim();
      expect(out).toMatch(/^TRAPBUS_TSAN_OK:[1-9]\d*$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("8. Real system third-party C library FFI integration (zlib: *.c.d.ts + headercheck + triad test --backend=c + triad build --target=node --backend=c)", async () => {
    if (!pkgConfigExists("zlib")) return;
    const dir = mkdtempSync(join(tmpdir(), "triad-3reg-zlib-"));
    try {
      const cdeclPath = join(dir, "zlib.c.d.ts");
      writeFileSync(
        cdeclPath,
        `declare module "c:zlib:zlib.h" {
  import type { CType, ConstPtr, Ffi, Ptr, i32, u32, u64, u8 } from "@kw4r3n/triad-core";
  export const Z_OK: i32;
  export const Z_BUF_ERROR: i32;
  export const Z_BEST_COMPRESSION: i32;
  export function adler32(ffi: Ffi, adler: u64, buf: ConstPtr<u8>, len: u32): u64;
  export function crc32(ffi: Ffi, crc: u64, buf: ConstPtr<u8>, len: u32): u64;
  export function compressBound(ffi: Ffi, sourceLen: u64): u64;
  export function compress(ffi: Ffi, dest: Ptr<u8>, destLen: Ptr<CType<"uLongf">>, source: ConstPtr<u8>, sourceLen: u64): i32;
  export function uncompress(ffi: Ffi, dest: Ptr<u8>, destLen: Ptr<CType<"uLongf">>, source: ConstPtr<u8>, sourceLen: u64): i32;
}
`,
        "utf8",
      );

      const appPath = join(dir, "zlib_app.ts");
      writeFileSync(
        appPath,
        `import {
  Ptr,
  i32,
  test,
  u32,
  u64,
  u8,
  usize,
  type Alloc,
  type CType,
  type Ffi,
  type Test,
} from "@kw4r3n/triad-core";
import {
  Z_BEST_COMPRESSION,
  Z_BUF_ERROR,
  Z_OK,
  adler32,
  compress,
  compressBound,
  crc32,
  uncompress,
} from "c:zlib:zlib.h";

type Buf64 = {
  readonly a: u64;
  readonly b: u64;
  readonly c: u64;
  readonly d: u64;
  readonly e: u64;
  readonly f: u64;
  readonly g: u64;
  readonly h: u64;
};

type ZlibSummary = {
  readonly crc: u64;
  readonly adler: u64;
  readonly bound: u64;
  readonly compRc: i32;
  readonly uncompRc: i32;
  readonly smallRc: i32;
  readonly outLen: u64;
  readonly matched: boolean;
  readonly zStreamBytes: usize;
  readonly okCode: i32;
  readonly bufErrCode: i32;
  readonly bestLevel: i32;
};

function zeroBuf64(): Buf64 {
  "use owned";
  return {
    a: u64(0n),
    b: u64(0n),
    c: u64(0n),
    d: u64(0n),
    e: u64(0n),
    f: u64(0n),
    g: u64(0n),
    h: u64(0n),
  };
}

export function zlibRoundtrip(alloc: Alloc, ffi: Ffi): ZlibSummary {
  "use owned";
  "use unsafe";

  // 1. Standard IEEE 802.3 CRC-32 check vector: crc32("123456789") == 0xcbf43926
  const crcBox = Ptr.box<Buf64>(alloc, zeroBuf64());
  const crcPtr = crcBox.cast<u8>();
  for (let i: usize = 0; i < usize(9); i += 1) {
    crcPtr.offset(i).write(u8(usize(49) + i)); // '1'..'9'
  }
  const crc = crc32(ffi, u64(0n), crcPtr, u32(9));
  void crcBox.unbox();

  // 2. Standard RFC 1950 Adler-32 check vector: adler32("Wikipedia") == 0x11e60398
  const adlerBox = Ptr.box<Buf64>(alloc, zeroBuf64());
  const adlerPtr = adlerBox.cast<u8>();
  adlerPtr.offset(usize(0)).write(u8(87));  // 'W'
  adlerPtr.offset(usize(1)).write(u8(105)); // 'i'
  adlerPtr.offset(usize(2)).write(u8(107)); // 'k'
  adlerPtr.offset(usize(3)).write(u8(105)); // 'i'
  adlerPtr.offset(usize(4)).write(u8(112)); // 'p'
  adlerPtr.offset(usize(5)).write(u8(101)); // 'e'
  adlerPtr.offset(usize(6)).write(u8(100)); // 'd'
  adlerPtr.offset(usize(7)).write(u8(105)); // 'i'
  adlerPtr.offset(usize(8)).write(u8(97));  // 'a'
  const adler = adler32(ffi, u64(1n), adlerPtr, u32(9));
  void adlerBox.unbox();

  // 3. compressBound + compress + uncompress round-trip on 32 bytes + Z_BUF_ERROR negative check
  const srcBox = Ptr.box<Buf64>(alloc, zeroBuf64());
  const dstBox = Ptr.box<Buf64>(alloc, zeroBuf64());
  const outBox = Ptr.box<Buf64>(alloc, zeroBuf64());
  const srcPtr = srcBox.cast<u8>();
  const dstPtr = dstBox.cast<u8>();
  const outPtr = outBox.cast<u8>();
  for (let i: usize = 0; i < usize(32); i += 1) {
    srcPtr.offset(i).write(u8((i * usize(7) + usize(13)) % usize(251)));
  }
  const bound = compressBound(ffi, u64(32n));

  const smallLenBox = Ptr.box<u64>(alloc, u64(2n));
  const smallRc = compress(ffi, dstPtr, smallLenBox.cast<CType<"uLongf">>(), srcPtr, u64(32n));
  void smallLenBox.unbox();

  const compLenBox = Ptr.box<u64>(alloc, u64(64n));
  const compRc = compress(ffi, dstPtr, compLenBox.cast<CType<"uLongf">>(), srcPtr, u64(32n));
  const compLen = compLenBox.unbox();

  const outLenBox = Ptr.box<u64>(alloc, u64(64n));
  const uncompRc = uncompress(ffi, outPtr, outLenBox.cast<CType<"uLongf">>(), dstPtr, compLen);
  const outLen = outLenBox.unbox();

  let matched = outLen === u64(32n);
  for (let i: usize = 0; i < usize(32); i += 1) {
    if (outPtr.offset(i).read() !== srcPtr.offset(i).read()) matched = false;
  }
  void srcBox.unbox();
  void dstBox.unbox();
  void outBox.unbox();

  return {
    crc,
    adler,
    bound,
    compRc,
    uncompRc,
    smallRc,
    outLen,
    matched,
    zStreamBytes: Ptr.sizeOf<CType<"z_stream">>(),
    okCode: Z_OK,
    bufErrCode: Z_BUF_ERROR,
    bestLevel: Z_BEST_COMPRESSION,
  };
}

test("system zlib FFI checksums, compress/uncompress round-trip, and constants", (t: Test) => {
  const res = zlibRoundtrip(t.alloc(), t.ffi());
  t.eq(res.crc, 0xcbf43926n);
  t.eq(res.adler, 0x11e60398n);
  t.ok(res.bound >= 32n && res.bound <= 64n);
  t.eq(res.okCode, 0);
  t.eq(res.bufErrCode, -5);
  t.eq(res.compRc, res.okCode);
  t.eq(res.uncompRc, res.okCode);
  t.eq(res.smallRc, res.bufErrCode);
  t.eq(res.outLen, 32n);
  t.eq(res.matched, true);
  t.ok(res.zStreamBytes > usize(0));
  t.eq(res.bestLevel, 9);
});
`,
        "utf8",
      );

      // 1. headercheck + overlay check
      const checked = checkFile(appPath);
      expect(checked.diagnostics).toEqual([]);

      // 2. triad test --backend=c (real link against system -lz + zero leak verification)
      const testRes = await runTestFile(appPath, { backend: "c" });
      expect(testRes.diagnostics).toEqual([]);
      expect(testRes.results).toHaveLength(1);
      expect(testRes.results[0]!.ok, testRes.results[0]!.failure).toBe(true);

      // 3. triad build --target=node --backend=c (--mode=lib) + real runtime load/call/stop
      const outDir = join(dir, "dist-zlib");
      const built = await buildProject({
        entryFile: appPath,
        outDir,
        target: "node",
        backend: "c",
        mode: "lib",
      });
      expect(built.diagnostics).toEqual([]);
      const mod = (await import(pathToFileURL(join(outDir, "app.js")).href)) as {
        load: () => Promise<{
          exports: {
            zlibRoundtrip: (
              alloc: unknown,
              ffi: unknown,
            ) => {
              crc: bigint;
              adler: bigint;
              compRc: number;
              uncompRc: number;
              smallRc: number;
              matched: boolean;
              zStreamBytes: number;
            };
          };
          createHostCaps: () => { alloc: unknown; ffi?: Record<string, unknown> };
          stop: () => Promise<void>;
        }>;
      };
      const app = await mod.load();
      const caps = app.createHostCaps();
      const summary = app.exports.zlibRoundtrip(caps.alloc, caps.ffi);
      await app.stop();
      expect(summary.crc).toBe(0xcbf43926n);
      expect(summary.adler).toBe(0x11e60398n);
      expect(summary.compRc).toBe(0);
      expect(summary.uncompRc).toBe(0);
      expect(summary.smallRc).toBe(-5);
      expect(summary.matched).toBe(true);
      expect(summary.zStreamBytes).toBeGreaterThan(0);

      // 4. Negative headercheck against real system zlib.h -> E2009 anchored to *.c.d.ts!
      writeFileSync(
        join(dir, "bad_zlib_check.c.d.ts"),
        `declare module "c:zlib:zlib.h" {
  import type { Ffi, f64 } from "@kw4r3n/triad-core";
  export function zlibCompileFlags(ffi: Ffi, wrongArg: f64): f64;
}
`,
        "utf8",
      );
      const badMain = join(dir, "bad_zlib_main.ts");
      writeFileSync(
        badMain,
        `import { f64, type Ffi } from "@kw4r3n/triad-core";
import { zlibCompileFlags } from "c:zlib:zlib.h";
export function bad(ffi: Ffi): f64 {
  "use owned";
  "use unsafe";
  return zlibCompileFlags(ffi, f64(1.0));
}
`,
        "utf8",
      );
      const badRes = checkFile(badMain);
      expect(
        badRes.diagnostics.some(
          (d) => d.code === "E2009" && d.file.endsWith("bad_zlib_check.c.d.ts") && d.message.includes("zlibCompileFlags"),
        ),
      ).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("9. Transfer token reclamation idempotency, inst=undefined SAB fallback, and partial unpackTransferMessage safety (JS + real C TriadRing*)", async () => {
    const core = { ...(await import("@kw4r3n/triad-core")), ...(await import("@kw4r3n/triad-core/internal")) };

    // 1. inst === undefined COI SharedArrayBuffer fallback decrements ctrl[32] exactly once (idempotent on repeat calls).
    const sab = new SharedArrayBuffer(256);
    const ctrl = new Int32Array(sab, 0, 40);
    Atomics.store(ctrl, 32, 2);
    const sabTok = { __triadPackedHandle: true, kind: "ringRx", backend: "wasm", mode: "sab", sab, cap: 4, elemSize: 4 };
    core.reclaimTransferTokens(sabTok, undefined);
    expect(Atomics.load(ctrl, 32)).toBe(1);
    core.reclaimTransferTokens(sabTok, undefined);
    expect(Atomics.load(ctrl, 32)).toBe(1);

    // 2. Partial unpackTransferMessage failure disposes already-unpacked handles and reclaims only untouched tokens (never double-reclaims!).
    const disposedIds: string[] = [];
    const reclaimedIds: string[] = [];
    const fakeInst = {
      [core.UNPACK_HANDLE_SYMBOL](tok: Record<string, unknown>) {
        if (tok.bad) throw new Error("corrupt second token");
        return {
          dispose() {
            disposedIds.push(String(tok.id));
          },
        };
      },
      [core.RECLAIM_RING_TOKEN_SYMBOL](tok: Record<string, unknown>) {
        reclaimedIds.push(String(tok.id));
      },
    };
    const partialPayload = [
      { __triadPackedHandle: true, kind: "ringRx", id: "first_unpacked" },
      { __triadPackedHandle: true, kind: "ringRx", id: "second_bad", bad: true },
      { __triadPackedHandle: true, kind: "ringRx", id: "third_untouched" },
    ];
    expect(() => core.unpackTransferMessage(partialPayload, fakeInst as never)).toThrow("corrupt second token");
    // Follow-up caller reclaim must be a complete no-op (zero double-reclaim).
    core.reclaimTransferTokens(partialPayload, fakeInst as never);
    expect(disposedIds).toEqual(["first_unpacked"]);
    expect(reclaimedIds).toEqual(["second_bad", "third_untouched"]);

    // 3. Real C Node-API addon: partial unpack failure with real TriadRing* handles + repeated reclaimTransferTokens -> 0 double-free, 0 leaks!
    const dir = mkdtempSync(join(tmpdir(), "triad-3reg-ring-reclaim-"));
    try {
      const f = join(dir, "ring_reclaim.ts");
      writeFileSync(
        f,
        `import { Ring, i32, usize, type Alloc, type RingPair } from "@kw4r3n/triad-core";
export function makePair(alloc: Alloc): RingPair<i32> {
  "use owned";
  return Ring.create<i32>(alloc, usize(4));
}
`,
        "utf8",
      );
      const outDir = join(dir, "dist-c");
      const built = await buildProject({ entryFile: f, outDir, target: "node", backend: "c", mode: "lib" });
      expect(built.diagnostics).toEqual([]);
      const mod = (await import(pathToFileURL(join(outDir, "app.js")).href)) as {
        load: () => Promise<{
          exports: { makePair: (alloc: unknown) => { tx: { dispose(): void }; rx: { dispose(): void } } };
          createHostCaps: () => { alloc: unknown };
          stop: () => Promise<void>;
        }>;
        __triadWorkerRuntime: {
          getActiveNativeInstance: () => Record<PropertyKey, (...args: unknown[]) => unknown>;
        };
      };
      const app = await mod.load();
      const inst = mod.__triadWorkerRuntime.getActiveNativeInstance();
      const consumeOs = inst[Symbol.for("triad.consumeOwnedStruct")] as (
        h: unknown,
      ) => { tx: { dispose(): void }; rx: unknown };
      const caps = app.createHostCaps();
      const p1 = consumeOs(app.exports.makePair(caps.alloc));
      const p2 = consumeOs(app.exports.makePair(caps.alloc));
      const tl: unknown[] = [];
      const packed1 = core.packTransferMessage(p1.rx, tl, inst as never) as Record<string, unknown>;
      const packed2 = core.packTransferMessage(p2.rx, tl, inst as never) as Record<string, unknown>;
      const badTok = { __triadPackedHandle: true, kind: "ringRx", classKey: "nonexistent::RingRx", ptr: 0n };
      const graph = [packed1, badTok, packed2];
      expect(() => core.unpackTransferMessage(graph, inst as never)).toThrow();
      // Calling reclaimTransferTokens again must NOT double-free either packed1 or packed2!
      core.reclaimTransferTokens(graph, inst as never);
      expect(packed1.ptr).toBe(0n);
      expect(packed2.ptr).toBe(0n);
      p1.tx.dispose();
      p2.tx.dispose();
      const liveAllocs = (inst[Symbol.for("triad.liveAllocs")] as () => number)();
      const liveHandles = (inst[Symbol.for("triad.liveManagedHandles")] as () => number)();
      expect(liveAllocs).toBe(0);
      expect(liveHandles).toBe(0);
      await app.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("10. Self-referential & mutually recursive Ptr<CStruct> (CTypeRegistry + sameStrictType + hasPtrStrictType + C backend execution)", async () => {
    // 1. Direct unit tests for sameStrictType / hasPtrStrictType on distinct cyclic CStruct objects
    const fA1: { name: string; type: ReturnType<typeof numT> | ReturnType<typeof ptrT>; readonly: boolean }[] = [];
    const fA2: { name: string; type: ReturnType<typeof numT> | ReturnType<typeof ptrT>; readonly: boolean }[] = [];
    const fDiff: { name: string; type: ReturnType<typeof numT> | ReturnType<typeof ptrT>; readonly: boolean }[] = [];
    const nodeA1 = cstructT("RecNode", "c:rec:rec.h", fA1);
    const nodeA2 = cstructT("RecNode", "c:rec:rec.h", fA2);
    const nodeDiff = cstructT("RecNode", "c:rec:rec.h", fDiff);
    fA1.push({ name: "next", type: ptrT(cstructT("RecNode", "c:rec:rec.h", fA1)), readonly: false });
    fA1.push({ name: "val", type: numT("i32"), readonly: false });
    fA2.push({ name: "next", type: ptrT(cstructT("RecNode", "c:rec:rec.h", fA2)), readonly: false });
    fA2.push({ name: "val", type: numT("i32"), readonly: false });
    fDiff.push({ name: "next", type: ptrT(cstructT("RecNode", "c:rec:rec.h", fDiff)), readonly: false });
    fDiff.push({ name: "val", type: numT("f64"), readonly: false });

    expect(sameStrictType(nodeA1, nodeA2)).toBe(true);
    expect(sameStrictType(nodeA1, nodeDiff)).toBe(false);
    expect(hasPtrStrictType(nodeA1)).toBe(true);

    // 2. End-to-end headercheck + IR lowering + C codegen + real execution with self-referential & mutual CStruct
    const dir = mkdtempSync(join(tmpdir(), "triad-3reg-recstruct-"));
    const savedPkg = process.env.PKG_CONFIG_PATH;
    try {
      writeFileSync(
        join(dir, "reclib.h"),
        `#ifndef RECLIB_H
#define RECLIB_H
#include <stdint.h>
typedef struct RecNode RecNode;
struct RecNode {
  RecNode *next;
  int32_t val;
};
typedef struct MutA MutA;
typedef struct MutB MutB;
struct MutA {
  MutB *b;
  int32_t x;
};
struct MutB {
  MutA *a;
  int32_t y;
};
RecNode *rec_make_list(void);
void rec_free_list(RecNode *head);
int32_t rec_sum_mut(MutA *a);
#endif
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "reclib.c"),
        `#include "reclib.h"
#include <stdlib.h>
RecNode *rec_make_list(void) {
  RecNode *n2 = (RecNode *)calloc(1, sizeof(RecNode));
  RecNode *n1 = (RecNode *)calloc(1, sizeof(RecNode));
  n2->next = NULL; n2->val = 30;
  n1->next = n2;   n1->val = 12;
  return n1;
}
void rec_free_list(RecNode *head) {
  while (head) { RecNode *nxt = head->next; free(head); head = nxt; }
}
int32_t rec_sum_mut(MutA *a) {
  return (a ? a->x : 0) + (a && a->b ? a->b->y : 0);
}
`,
        "utf8",
      );
      execFileSync(
        process.env.CC || "cc",
        ["-std=gnu11", "-O2", "-shared", "-fPIC", join(dir, "reclib.c"), "-o", join(dir, "libreclib.so")],
        { stdio: "pipe" },
      );
      writeFileSync(
        join(dir, "reclib.pc"),
        `prefix=${dir}\nName: reclib\nDescription: recursive CStruct fixture\nVersion: 1.0.0\nCflags: -I${dir}\nLibs: -L${dir} -Wl,-rpath,${dir} -lreclib\n`,
        "utf8",
      );
      process.env.PKG_CONFIG_PATH = savedPkg ? `${dir}:${savedPkg}` : dir;
      clearHeaderCheckCache();

      writeFileSync(
        join(dir, "reclib.c.d.ts"),
        `declare module "c:reclib:reclib.h" {
  import type { Ffi, Ptr, CStruct, i32 } from "@kw4r3n/triad-core";
  export type RecNode = CStruct<{ next: Ptr<RecNode>; val: i32 }>;
  export type MutA = CStruct<{ b: Ptr<MutB>; x: i32 }>;
  export type MutB = CStruct<{ a: Ptr<MutA>; y: i32 }>;
  export function rec_make_list(ffi: Ffi): Ptr<RecNode>;
  export function rec_free_list(ffi: Ffi, head: Ptr<RecNode>): void;
  export function rec_sum_mut(ffi: Ffi, a: Ptr<MutA>): i32;
}
`,
        "utf8",
      );
      const entry = join(dir, "rec_app.ts");
      writeFileSync(
        entry,
        `import { Ptr, Resource, i32, test, type Alloc, type Ffi, type Test } from "@kw4r3n/triad-core";
import { rec_free_list, rec_make_list, rec_sum_mut, type MutA, type MutB, type RecNode } from "c:reclib:reclib.h";

function freeList(ffi: Ffi, p: Ptr<RecNode>): void {
  "use owned";
  "use unsafe";
  rec_free_list(ffi, p);
}

function sumList(ffi: Ffi): i32 {
  "use owned";
  "use unsafe";
  using list = Resource.ownWith(rec_make_list(ffi), ffi, freeList);
  let cur = list.get();
  let total = i32(0);
  while (!cur.isNull()) {
    const node = cur.read();
    total = total + node.val;
    cur = node.next;
  }
  return total;
}

function testMutual(alloc: Alloc, ffi: Ffi): i32 {
  "use owned";
  "use unsafe";
  const pb = Ptr.box<MutB>(alloc, { a: Ptr.null<MutA>(), y: i32(25) });
  const pa = Ptr.box<MutA>(alloc, { b: pb, x: i32(17) });
  const res = rec_sum_mut(ffi, pa);
  void pa.unbox();
  void pb.unbox();
  return res;
}

test("self-referential and mutually recursive Ptr<CStruct>", (t: Test) => {
  const ffi = t.ffi();
  t.eq(sumList(ffi), 42);
  t.eq(testMutual(t.alloc(), ffi), 42);
});
`,
        "utf8",
      );

      const checked = checkFile(entry);
      expect(checked.diagnostics).toEqual([]);
      const lowered = lowerFileToIr(entry);
      expect(lowered.diagnostics).toEqual([]);
      expect(emitCCoreBundle(lowered.ir!).code).toContain("RecNode");
      expect(emitNodeAddonC(lowered.ir!)).toContain("MutA");

      const res = await runTestFile(entry, { backend: "c" });
      expect(res.diagnostics).toEqual([]);
      expect(res.results).toHaveLength(1);
      expect(res.results[0]!.ok, res.results[0]!.failure).toBe(true);
    } finally {
      if (savedPkg === undefined) delete process.env.PKG_CONFIG_PATH;
      else process.env.PKG_CONFIG_PATH = savedPkg;
      clearHeaderCheckCache();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("11. Managed Resource<Owned>.get() is rejected statically (E4002) and at runtime (T008), while Copy .get() and .borrow()/.take() work", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3reg-resget-"));
    try {
      const file = join(dir, "res_get.ts");
      writeFileSync(
        file,
        `import { Resource, Vec, i32, type Alloc } from "@kw4r3n/triad-core";

function mkVec(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.create<i32>(alloc, 4);
}

export function badManagedResourceGet(alloc: Alloc): void {
  using r = Resource.own(mkVec(alloc), (v) => v.dispose());
  const escaped = r.get();
  void escaped;
  const tearOff = r.get;
  void tearOff;
  const { get } = r;
  void get;
}

export function okManagedResource(alloc: Alloc): number {
  using rNum = Resource.own(42, () => {});
  using rVec = Resource.own(mkVec(alloc), (v) => v.dispose());
  const n = rNum.get();
  const len = rVec.borrow().length;
  using taken = rVec.take();
  return n + len + taken.length;
}
`,
        "utf8",
      );
      const checked = checkFile(file);
      const e4002 = checked.diagnostics.filter((d) => d.code === "E4002");
      const e3004 = checked.diagnostics.filter((d) => d.code === "E3004");
      expect(e4002.length).toBeGreaterThanOrEqual(2);
      expect(e3004.length).toBeGreaterThanOrEqual(1);
      // okManagedResource must produce zero errors (all errors are in badManagedResourceGet lines 8..16)
      for (const d of checked.diagnostics) {
        expect(d.range.start.line).toBeLessThanOrEqual(16);
      }

      // Runtime defense-in-depth in @kw4r3n/triad-core makeManagedResource
      const core = { ...(await import("@kw4r3n/triad-core")), ...(await import("@kw4r3n/triad-core/internal")) };
      const fakeHandle = { [core.NATIVE_HANDLE_SYMBOL]: true, tag: 1 };
      let cleaned = 0;
      const rOwned = core.Resource.own(fakeHandle, () => { cleaned++; });
      expect(rOwned.borrow()).toBe(fakeHandle);
      expect(() => rOwned.get()).toThrow(/T008/);
      expect(rOwned.take()).toBe(fakeHandle);
      rOwned[Symbol.dispose]();
      expect(cleaned).toBe(0);

      const rResOwned = core.Resource.own(core.Result.ok(fakeHandle), () => {});
      expect(() => rResOwned.get()).toThrow(/T008/);

      const rCopy = core.Resource.own(99, () => {});
      expect(rCopy.get()).toBe(99);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("12. Option 1: cCall immediate synchronous cfn trap unwind prevents post-trap Mut mutation/panic and drains bus cleanly without contamination", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3reg-ccall-opt1-"));
    const savedPkg = process.env.PKG_CONFIG_PATH;
    try {
      writeFileSync(
        join(dir, "cbopt1.h"),
        `#ifndef CBOPT1_H
#define CBOPT1_H
#include <stdint.h>
int32_t cb1_invoke(int32_t (*cb)(int32_t), int32_t x);
int32_t cb1_invoke_nested(int32_t (*cb)(int32_t), int32_t x);
#endif
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "cbopt1.c"),
        `#include "cbopt1.h"
int32_t cb1_invoke(int32_t (*cb)(int32_t), int32_t x) { return cb(x); }
int32_t cb1_invoke_nested(int32_t (*cb)(int32_t), int32_t x) { return cb(x); }
`,
        "utf8",
      );
      execFileSync(
        process.env.CC || "cc",
        ["-std=gnu11", "-O2", "-shared", "-fPIC", join(dir, "cbopt1.c"), "-o", join(dir, "libcbopt1.so")],
        { stdio: "pipe" },
      );
      writeFileSync(
        join(dir, "cbopt1.pc"),
        `prefix=${dir}\nName: cbopt1\nDescription: cCall Option 1 fixture\nVersion: 1.0.0\nCflags: -I${dir}\nLibs: -L${dir} -Wl,-rpath,${dir} -lcbopt1\n`,
        "utf8",
      );
      process.env.PKG_CONFIG_PATH = savedPkg ? `${dir}:${savedPkg}` : dir;
      clearHeaderCheckCache();

      writeFileSync(
        join(dir, "cbopt1.c.d.ts"),
        `declare module "c:cbopt1:cbopt1.h" {
  import type { Ffi, Ptr, i32 } from "@kw4r3n/triad-core";
  export function cb1_invoke(ffi: Ffi, cb: Ptr<(x: i32) => i32>, x: i32): i32;
  export function cb1_invoke_nested(ffi: Ffi, cb: Ptr<(x: i32) => i32>, x: i32): i32;
}
`,
        "utf8",
      );
      const entry = join(dir, "opt1_app.ts");
      writeFileSync(
        entry,
        `import { Ptr, Resource, Vec, cCallRt, cfn, i32, panic, test, type Alloc, type Ffi, type Mut, type Test } from "@kw4r3n/triad-core";
import { cb1_invoke, cb1_invoke_nested } from "c:cbopt1:cbopt1.h";

function mkVec(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.create<i32>(alloc, 4);
}

function dropBox(p: Ptr<i32>): void {
  "use owned";
  "use unsafe";
  void p.unbox();
}

function rtAddOne(x: i32): i32 {
  "use rt";
  return x + i32(1); // T001 overflow on INT32_MAX!
}

function rtOuter(x: i32): i32 {
  "use rt";
  "use unsafe";
  const inner = cCallRt(cb1_invoke_nested, cfn(rtAddOne), x);
  // Must NOT reach here when rtAddOne trapped!
  if (inner === i32(0)) panic("nested-post-trap");
  return inner + i32(10);
}

function callAndMutateAfter(alloc: Alloc, ffi: Ffi, out: Mut<Vec<i32>>, x: i32): i32 {
  "use owned";
  "use unsafe";
  // Both owned local Vec and Resource<Ptr<i32>> must unwind cleanly on immediate cCall trap!
  const localV = Vec.filled<i32>(alloc, 4, i32(7));
  using resP = Resource.own(Ptr.box<i32>(alloc, i32(99)), dropBox);
  const r = cb1_invoke(ffi, cfn(rtAddOne), x);
  // Post-trap lines MUST NOT execute when rtAddOne trapped!
  out.push(r + localV.get(0) + resP.get().read());
  if (x === i32(2147483647)) panic("must-not-run");
  return r;
}

function callNested(ffi: Ffi, x: i32): i32 {
  "use owned";
  "use unsafe";
  const r = cb1_invoke(ffi, cfn(rtOuter), x);
  if (x === i32(2147483647)) panic("outer-must-not-run");
  return r;
}

test("cCall immediately unwinds on synchronous cfn trap, leaves Mut untouched, and keeps bus clean", (t: Test) => {
  const alloc = t.alloc();
  const ffi = t.ffi();
  using out = mkVec(alloc);

  // Normal path works
  t.eq(callAndMutateAfter(alloc, ffi, out, i32(10)), 11);
  t.eq(out.length, 1);

  // Synchronous cfn T001 trap unwinds immediately: T001 wins (NOT T006), out.length stays 1 (no post-trap push!), 0 leaks!
  t.traps("T001", () => {
    void callAndMutateAfter(alloc, ffi, out, i32(2147483647));
  });
  t.eq(out.length, 1);

  // Subsequent normal call has zero stale bus contamination!
  t.eq(callAndMutateAfter(alloc, ffi, out, i32(20)), 21);
  t.eq(out.length, 2);

  // Nested cfn -> cCallRt -> inner cfn trap preserves exact inner T001 (NOT outer T006)
  t.eq(callNested(ffi, i32(5)), 16);
  t.traps("T001", () => {
    void callNested(ffi, i32(2147483647));
  });
  t.eq(callNested(ffi, i32(6)), 17);
});
`,
        "utf8",
      );

      const res = await runTestFile(entry, { backend: "c" });
      expect(res.diagnostics).toEqual([]);
      expect(res.results).toHaveLength(1);
      expect(res.results[0]!.ok, res.results[0]!.failure).toBe(true);
      // Verify cfn trampoline initializes stack_limit (P2 #16)
      const lowered = lowerFileToIr(entry);
      expect(lowered.diagnostics).toEqual([]);
      expect(emitCCoreBundle(lowered.ir!).code).toContain("triad_ctx_init_stack_limit(&local_ctx);");
    } finally {
      if (savedPkg === undefined) delete process.env.PKG_CONFIG_PATH;
      else process.env.PKG_CONFIG_PATH = savedPkg;
      clearHeaderCheckCache();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("13. RtAudioBox dispose / Symbol.dispose idempotency (--backend=both), C codegen hardening checks, and TSan stress for concurrent renderC/dispose & bus registry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3reg-rtbox-"));
    try {
      const file = join(dir, "rtbox_idem.ts");
      writeFileSync(
        file,
        `import { Vec, f32, i32, rtAudioKernel, test, usize, type Alloc, type Mut, type Slice, type Test } from "@kw4r3n/triad-core";

function mkState(alloc: Alloc): Vec<f32> {
  "use owned";
  const v = Vec.create<f32>(alloc, 4);
  v.push(f32(0.5));
  return v;
}

function renderGain(st: Mut<Vec<f32>>, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  const g = st.get(0);
  for (let i: usize = 0; i < frames; i += 1) {
    out.set(i, g);
  }
}

function renderTrapOob(st: Mut<Vec<f32>>, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  const bad = st.get(usize(99));
  if (frames > usize(0)) out.set(0, bad);
}

const gainK = rtAudioKernel(renderGain);
const trapK = rtAudioKernel(renderTrapOob);

test("dispose and Symbol.dispose idempotency match across C and Wasm, render after dispose traps T008, and RT trap silences output", (t: Test) => {
  const alloc = t.alloc();
  const out = new Float32Array(4);

  // box.dispose twice
  const b1 = gainK.init(mkState(alloc));
  b1.render(out, usize(4));
  t.eq(out[0], 0.5);
  b1.dispose();
  b1.dispose();
  t.traps("T008", () => { b1.render(out, usize(4)); });

  // box[Symbol.dispose]() then box.dispose()
  const b2 = gainK.init(mkState(alloc));
  b2[Symbol.dispose]();
  b2.dispose();
  t.traps("T008", () => { b2.render(out, usize(4)); });

  // using box = kernel.init(...) releases on scope exit
  t.eq(t.allocStats().liveAllocs, 0);
  {
    using bUsing = gainK.init(mkState(alloc));
    bUsing.render(out, usize(4));
    t.eq(out[0], 0.5);
    t.ok(t.allocStats().liveAllocs > 0);
  }
  t.eq(t.allocStats().liveAllocs, 0);

  // RT OOB trap silences output
  out.fill(1.0);
  using b3 = trapK.init(mkState(alloc));
  t.traps("T002", () => { b3.render(out, usize(4)); });
  t.eq(out[0], 0);
});
`,
        "utf8",
      );

      const res = await runTestFile(file, { backend: "both" });
      expect(res.diagnostics).toEqual([]);
      expect(res.results).toHaveLength(1);
      expect(res.results[0]!.ok, res.results[0]!.failure).toBe(true);

      // Verify C codegen invariants directly on emitted Node-API C source
      const lowered = lowerFileToIr(file);
      expect(lowered.diagnostics).toEqual([]);
      const napiC = emitNodeAddonC(lowered.ir!);
      expect(napiC).not.toContain("triad_last_trap_bus");
      const tagIdx = napiC.indexOf("napi_type_tag_object(env, obj, &TRIAD_RT_BOX_TAG)");
      const wrapIdx = napiC.indexOf("napi_wrap(env, obj, box, triad_rt_box_finalize");
      expect(tagIdx).toBeGreaterThan(-1);
      expect(wrapIdx).toBeGreaterThan(tagIdx);
      const rtRenderStart = napiC.indexOf("static void triad_rt_render_c_");
      const rtRenderEnd = napiC.indexOf("static napi_value triad_rt_box_get_ptr_", rtRenderStart);
      expect(rtRenderStart).toBeGreaterThan(-1);
      expect(rtRenderEnd).toBeGreaterThan(rtRenderStart);
      expect(napiC.slice(rtRenderStart, rtRenderEnd)).not.toContain("triad_ctx_init_stack_limit(&local_ctx);");
      const rtEnterStart = napiC.indexOf("static TRIAD_UNUSED bool triad_rt_render_enter(");
      const rtEnterEnd = napiC.indexOf("static TRIAD_UNUSED void triad_rt_render_exit(", rtEnterStart);
      expect(rtEnterStart).toBeGreaterThan(-1);
      expect(rtEnterEnd).toBeGreaterThan(rtEnterStart);
      expect(napiC.slice(rtEnterStart, rtEnterEnd)).not.toContain("triad_ctx_init_stack_limit(");
      expect(napiC).toContain('triad_napi_attach_fn(env, obj, "init", kd->init_cb, nctx)');
      expect(napiC).toContain('triad_napi_attach_cb(env, obj, "render", NULL, "render"');
      expect(napiC).not.toContain('triad_napi_attach_fn(env, obj, "render"');
      expect(napiC).not.toContain('triad_napi_attach_fn(env, obj, "free"');
      expect(napiC).not.toContain('{ "free",');

      // Standalone ThreadSanitizer test: concurrent TriadTrapBus create/release/publish (TLS == NULL)
      // AND concurrent TriadRtBox rt_state renderC / release_state race stress!
      const startMarker = "/* ---- Independent Atomic-Refcounted External Trap Bus (Decision 7) ---- */";
      const endMarker = "typedef struct TriadHandle {";
      const startIdx = napiC.indexOf(startMarker);
      const endIdx = napiC.indexOf(endMarker, startIdx);
      const busSlice = napiC.slice(startIdx, endIdx);

      const tsanC = `#include <assert.h>
#include <pthread.h>
#include <sched.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define TRIAD_UNUSED __attribute__((unused))
typedef pthread_mutex_t TriadMutex;
#define TRIAD_MUTEX_INIT PTHREAD_MUTEX_INITIALIZER
#define triad_mutex_lock(m) pthread_mutex_lock((m))
#define triad_mutex_unlock(m) pthread_mutex_unlock((m))
typedef void *napi_env;
typedef void *napi_ref;
typedef struct TriadCtx {
  int32_t trap_code;
  int32_t trap_line;
  int32_t trap_col;
  const char *trap_file;
  const char *trap_msg;
  uint32_t unwinding;
  uint64_t ext_trap_seq;
} TriadCtx;

${busSlice}

static _Atomic bool g_stop_bus_test = false;
static void *bus_churn_thread(void *arg) {
  (void)arg;
  for (int i = 0; i < 4000; i++) {
    TriadTrapBus *b = triad_trap_bus_create();
    assert(b != NULL);
    TriadNapiCtx nctx;
    memset(&nctx, 0, sizeof(nctx));
    nctx.trap_bus = b;
    (void)triad_napi_drain_trap_bus(&nctx);
    triad_trap_bus_promote(b);
    triad_trap_bus_release(b);
  }
  atomic_store_explicit(&g_stop_bus_test, true, memory_order_release);
  return NULL;
}
static void *bus_ext_pub_thread(void *arg) {
  (void)arg;
  /* triad_tls_trap_bus is NULL on this thread -> exercises mutex-protected triad_active_buses */
  TriadCtx c = { 1, 10, 2, "ext.ts", "ext trap" };
  while (!atomic_load_explicit(&g_stop_bus_test, memory_order_acquire)) {
    triad_publish_external_trap_ctx(&c);
  }
  return NULL;
}

typedef struct SimRtBox {
  TriadTrapBus *trap_bus;
  _Atomic uint32_t rt_state;
  _Atomic bool trapped;
  int32_t *payload;
} SimRtBox;

static void sim_render(SimRtBox *box, float *out, uint32_t n, bool do_trap) {
  uint32_t expected = 1u;
  if (!atomic_compare_exchange_strong_explicit(&box->rt_state, &expected, 3u, memory_order_acq_rel, memory_order_acquire)) {
    memset(out, 0, (size_t)n * sizeof(float));
    return;
  }
  if (atomic_load_explicit(&box->trapped, memory_order_acquire)) {
    memset(out, 0, (size_t)n * sizeof(float));
    atomic_fetch_and_explicit(&box->rt_state, ~2u, memory_order_release);
    return;
  }
  (*box->payload)++;
  out[0] = (float)(*box->payload);
  if (do_trap) {
    atomic_store_explicit(&box->trapped, true, memory_order_release);
    memset(out, 0, (size_t)n * sizeof(float));
    TriadCtx c = { 2, 1, 1, "rt.ts", "rt oob" };
    if (box->trap_bus) triad_trap_bus_publish(box->trap_bus, &c);
  }
  atomic_fetch_and_explicit(&box->rt_state, ~2u, memory_order_release);
}

static void sim_release(SimRtBox *box) {
  uint32_t prev = atomic_fetch_and_explicit(&box->rt_state, ~1u, memory_order_acq_rel);
  if ((prev & 1u) == 0u) return;
  while ((atomic_load_explicit(&box->rt_state, memory_order_acquire) & 2u) != 0u) {
    sched_yield();
  }
  free(box->payload);
  box->payload = NULL;
  if (box->trap_bus) {
    triad_trap_bus_release(box->trap_bus);
    box->trap_bus = NULL;
  }
}

static SimRtBox *g_box = NULL;
static void *rt_render_thread(void *arg) {
  (void)arg;
  float buf[4];
  for (int i = 0; i < 200; i++) {
    sim_render(g_box, buf, 4u, i == 100);
  }
  return NULL;
}

int main(void) {
  pthread_t t_churn, t_pub1, t_pub2;
  assert(pthread_create(&t_pub1, NULL, bus_ext_pub_thread, NULL) == 0);
  assert(pthread_create(&t_pub2, NULL, bus_ext_pub_thread, NULL) == 0);
  assert(pthread_create(&t_churn, NULL, bus_churn_thread, NULL) == 0);
  pthread_join(t_churn, NULL);
  pthread_join(t_pub1, NULL);
  pthread_join(t_pub2, NULL);

  TriadTrapBus *root_bus = triad_trap_bus_create();
  for (int iter = 0; iter < 500; iter++) {
    SimRtBox box;
    box.trap_bus = root_bus;
    triad_trap_bus_retain(root_bus);
    atomic_init(&box.rt_state, 1u);
    atomic_init(&box.trapped, false);
    box.payload = (int32_t *)calloc(1u, sizeof(int32_t));
    g_box = &box;
    pthread_t rt;
    assert(pthread_create(&rt, NULL, rt_render_thread, NULL) == 0);
    if ((iter & 1) == 0) sched_yield();
    sim_release(&box);
    sim_release(&box); /* idempotent */
    pthread_join(rt, NULL);
    assert(box.payload == NULL && box.trap_bus == NULL);
  }
  triad_trap_bus_release(root_bus);
  printf("RTBOX_AND_BUS_TSAN_OK\\n");
  return 0;
}
`;
      const cPath = join(dir, "rtbox_tsan.c");
      const binPath = join(dir, "rtbox_tsan");
      writeFileSync(cPath, tsanC, "utf8");
      execFileSync(
        process.env.CC || "cc",
        ["-std=gnu11", "-O1", "-g", "-fsanitize=thread", cPath, "-pthread", "-o", binPath],
        { stdio: "pipe" },
      );
      expect(execFileSync(binPath, { encoding: "utf8" }).trim()).toBe("RTBOX_AND_BUS_TSAN_OK");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  test("14. SuppressedError recursive unwrapping in asTrap()/isTrap() + await using & for (await using ...) trap hooks", async () => {
    const core = { ...(await import("@kw4r3n/triad-core")), ...(await import("@kw4r3n/triad-core/internal")) };
    const t1 = new core.Trap("T001", "first trap");
    const t2 = new core.Trap("T002", "second trap");
    const t3 = new core.Trap("T006", "third trap");
    const jsErr = new TypeError("not a trap");

    const supAllTraps = new SuppressedError(t2, t1, "both traps");
    expect(core.isTrap(supAllTraps)).toBe(true);
    expect(core.asTrap(supAllTraps)).toBe(t1);

    const supNested = new SuppressedError(t3, supAllTraps, "nested traps");
    expect(core.isTrap(supNested)).toBe(true);
    expect(core.asTrap(supNested)).toBe(t1);

    const supMixed1 = new SuppressedError(t1, jsErr, "first non-trap");
    expect(core.isTrap(supMixed1)).toBe(false);
    expect(core.asTrap(supMixed1)).toBeUndefined();

    const supMixed2 = new SuppressedError(jsErr, t1, "second non-trap");
    expect(core.isTrap(supMixed2)).toBe(false);
    expect(core.asTrap(supMixed2)).toBeUndefined();

    // Esbuild-style polyfilled SuppressedError object (Error with name="SuppressedError", .error, .suppressed)
    const polySup = Object.assign(new Error("poly"), { name: "SuppressedError", error: t2, suppressed: t1 });
    expect(core.asTrap(polySup)).toBe(t1);

    // Cyclic SuppressedError terminates safely
    const cyc = Object.assign(new Error("cyc"), { name: "SuppressedError", error: t1, suppressed: null as unknown });
    cyc.suppressed = cyc;
    expect(core.asTrap(cyc)).toBeUndefined();

    // Real end-to-end test: nested using/await using traps AND `for (await using ...)` trap bus hook!
    const dir = mkdtempSync(join(tmpdir(), "triad-3reg-awaitusing-"));
    const savedPkg = process.env.PKG_CONFIG_PATH;
    try {
      writeFileSync(
        join(dir, "dtrap.h"),
        `#ifndef DTRAP_H
#define DTRAP_H
#include <stdint.h>
void dtrap_start_delayed(int32_t (*cb)(int32_t), int32_t x, int32_t ms);
void dtrap_wait(void);
#endif
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "dtrap.c"),
        `#include "dtrap.h"
#include <pthread.h>
#include <stdlib.h>
#include <unistd.h>
typedef struct { int32_t (*cb)(int32_t); int32_t x; int32_t ms; } Arg;
static pthread_t g_th;
static int g_active = 0;
static void *th_main(void *p) {
  Arg *a = (Arg *)p;
  if (a->ms > 0) usleep((useconds_t)a->ms * 1000u);
  (void)a->cb(a->x);
  free(a);
  return NULL;
}
void dtrap_start_delayed(int32_t (*cb)(int32_t), int32_t x, int32_t ms) {
  if (g_active) { pthread_join(g_th, NULL); g_active = 0; }
  Arg *a = (Arg *)malloc(sizeof(Arg));
  a->cb = cb; a->x = x; a->ms = ms;
  if (pthread_create(&g_th, NULL, th_main, a) == 0) g_active = 1;
  else free(a);
}
void dtrap_wait(void) {
  if (g_active) { pthread_join(g_th, NULL); g_active = 0; }
}
`,
        "utf8",
      );
      execFileSync(
        process.env.CC || "cc",
        ["-std=gnu11", "-O2", "-shared", "-fPIC", "-pthread", join(dir, "dtrap.c"), "-o", join(dir, "libdtrap.so")],
        { stdio: "pipe" },
      );
      writeFileSync(
        join(dir, "dtrap.pc"),
        `prefix=${dir}\nName: dtrap\nDescription: delayed trap fixture\nVersion: 1.0.0\nCflags: -I${dir}\nLibs: -L${dir} -Wl,-rpath,${dir} -ldtrap -pthread\n`,
        "utf8",
      );
      process.env.PKG_CONFIG_PATH = savedPkg ? `${dir}:${savedPkg}` : dir;
      clearHeaderCheckCache();

      writeFileSync(
        join(dir, "dtrap.c.d.ts"),
        `declare module "c:dtrap:dtrap.h" {
  import type { Ffi, Ptr, i32 } from "@kw4r3n/triad-core";
  export function dtrap_start_delayed(ffi: Ffi, cb: Ptr<(x: i32) => i32>, x: i32, ms: i32): void;
  export function dtrap_wait(ffi: Ffi): void;
}
`,
        "utf8",
      );
      writeFileSync(join(dir, "sleep.mjs"), "export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));\n", "utf8");
      writeFileSync(join(dir, "sleep.d.mts"), "export function sleep(ms: number): Promise<void>;\n", "utf8");
      const entry = join(dir, "for_await_using.ts");
      writeFileSync(
        entry,
        `import { cfn, i32, panic, test, type Ffi, type Test } from "@kw4r3n/triad-core";
import { dtrap_start_delayed, dtrap_wait } from "c:dtrap:dtrap.h";
import { sleep } from "./sleep.mjs";

function rtBoom(x: i32): i32 {
  "use rt";
  return x + i32(1);
}

function triggerDelayed(ffi: Ffi, ms: i32): void {
  "use owned";
  "use unsafe";
  dtrap_start_delayed(ffi, cfn(rtBoom), i32(2147483647), ms);
}

function waitDelayed(ffi: Ffi): void {
  "use owned";
  "use unsafe";
  dtrap_wait(ffi);
}

test("nested await using SuppressedError unwraps to first trap AND for (await using ...) surfaces external trap", async (t: Test) => {
  const ffi = t.ffi();

  // 1. Nested await using where body throws T006 and asyncDispose triggers T001 -> SuppressedError unwraps to T006 (first trap)!
  await t.trapsAsync("T006", async () => {
    await using _r = {
      async [Symbol.asyncDispose](): Promise<void> {
        triggerDelayed(ffi, i32(5));
        await sleep(30);
      },
    };
    panic("body-first");
  });
  waitDelayed(ffi);

  // 2. for (await using r of items) catches external trap triggered during asyncDispose at loop exit!
  await t.trapsAsync("T001", async () => {
    const items = [
      {
        [Symbol.asyncDispose](): Promise<void> {
          triggerDelayed(ffi, i32(5));
          return sleep(35);
        },
      },
    ];
    for (await using _item of items) {
      void _item;
    }
    t.ok(false);
  });
  waitDelayed(ffi);
});
`,
        "utf8",
      );

      const res = await runTestFile(entry, { backend: "c" });
      expect(res.diagnostics).toEqual([]);
      expect(res.results).toHaveLength(1);
      expect(res.results[0]!.ok, res.results[0]!.failure).toBe(true);
    } finally {
      if (savedPkg === undefined) delete process.env.PKG_CONFIG_PATH;
      else process.env.PKG_CONFIG_PATH = savedPkg;
      clearHeaderCheckCache();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("15. isSendType rejects all class types (data-only class, get accessor class, class PortBox) and getter records with E2010", () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3reg-class-send-"));
    try {
      const file = join(dir, "class_send.ts");
      writeFileSync(
        file,
        `import { type Port, type Spawn, type i32 } from "@kw4r3n/triad-core";

class DataOnly {
  x = 1;
}

class WithGetter {
  get val(): number { return 1; }
}

class PortBox {
  p: Port<i32, i32>;
  constructor(p: Port<i32, i32>) { this.p = p; }
}

type GetterRec = { get v(): number };

export type Bad1 = Port<DataOnly, i32>;
export type Bad2 = Port<WithGetter, i32>;
export type Bad3 = Port<PortBox, i32>;
export type Bad4 = Port<GetterRec, i32>;
export type Good = Port<{ readonly x: number; readonly p: Port<i32, i32> }, i32>;

function wData(_p: Port<i32, i32>, _d: DataOnly): void { void _p; void _d; }
function wBox(_p: Port<i32, i32>, _b: PortBox): void { void _p; void _b; }

export function trySpawn(sp: Spawn, p: Port<i32, i32>): void {
  using _a = sp.isolate(wData, new DataOnly());
  using _b = sp.isolate(wBox, new PortBox(p));
  void _a; void _b;
}
`,
        "utf8",
      );
      const checked = checkFile(file);
      expect(checked.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
      const e2010 = checked.diagnostics.filter((d) => d.code === "E2010");
      // Bad1, Bad2, Bad3, Bad4 + 2 isolate args = 6 E2010 diagnostics (Good produces 0!)
      expect(e2010.length).toBeGreaterThanOrEqual(6);
      expect(e2010.some((d) => d.range.start.line === 22)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("16. load()/stop() nativeInstances cleanup, multi-instance FakeSpawn, mid-pack failure rollback (C & Wasm), Port.recv() queued trap cleanup, cycle detection, and pre-unpack worker reclaim", async () => {
    const core = { ...(await import("@kw4r3n/triad-core")), ...(await import("@kw4r3n/triad-core/internal")) };
    const getGlobalState = () =>
      (globalThis as unknown as Record<symbol, { nativeInstances: Set<unknown> } | undefined>)[
        Symbol.for("triad.globalTransferState")
      ];

    const dir = mkdtempSync(join(tmpdir(), "triad-3reg-multiinst-"));
    try {
      const f = join(dir, "app.ts");
      writeFileSync(
        f,
        `import { OwnedStruct, Ring, Vec, i32, usize, type Alloc, type Mut, type Ref, type RingTx } from "@kw4r3n/triad-core";

export function makeVec(alloc: Alloc, n: i32): Vec<i32> {
  "use owned";
  const v = Vec.create<i32>(alloc, 4);
  v.push(n);
  v.push(n + i32(1));
  return v;
}

export function sumVec(v: Ref<Vec<i32>>): i32 {
  "use owned";
  return v.get(0) + v.get(1);
}

export function makeComposite(alloc: Alloc): OwnedStruct<{ readonly v1: Vec<i32>; readonly r1: RingTx<i32>; readonly v2: Vec<i32> }> {
  "use owned";
  const { tx, rx } = Ring.create<i32>(alloc, usize(4));
  void rx;
  return OwnedStruct.create({ v1: Vec.filled<i32>(alloc, 2, i32(1)), r1: tx, v2: Vec.filled<i32>(alloc, 2, i32(2)) });
}

export function pushOne(v: Mut<Vec<i32>>, x: i32): void {
  "use owned";
  v.push(x);
}
`,
        "utf8",
      );

      for (const backend of ["c", "wasm"] as const) {
        const outDir = join(dir, `dist-${backend}`);
        const built = await buildProject({ entryFile: f, outDir, target: "node", backend, mode: "lib" });
        expect(built.diagnostics).toEqual([]);

        const mod = (await import(pathToFileURL(join(outDir, "app.js")).href)) as {
          load: () => Promise<{
            exports: {
              makeVec: (alloc: unknown, n: number) => Disposable & { dispose(): void };
              sumVec: (v: unknown) => number;
              makeComposite: (alloc: unknown) => Disposable & { dispose(): void };
            };
            createHostCaps: () => { alloc: unknown; spawn: unknown };
            stop: () => Promise<void>;
          }>;
          __triadWorkerRuntime: {
            getActiveNativeInstance: () => Record<PropertyKey, (...args: unknown[]) => unknown>;
          };
        };

        const beforeCount = getGlobalState()?.nativeInstances.size ?? 0;
        const app1 = await mod.load();
        const inst1 = mod.__triadWorkerRuntime.getActiveNativeInstance();
        const app2 = await mod.load();
        const inst2 = mod.__triadWorkerRuntime.getActiveNativeInstance();
        expect(inst1).not.toBe(inst2);
        expect(getGlobalState()!.nativeInstances.size).toBe(beforeCount + 2);

        // 1. Multi-instance FakeSpawn: activeNative is inst2, yet packing & unpacking app1's Vec works!
        const fakeSp = core.createFakeSpawn();
        const v1 = app1.exports.makeVec(app1.createHostCaps().alloc, 10);
        const port = fakeSp.isolate(async (p, vec) => {
          using hv = vec as Disposable;
          p.send(app1.exports.sumVec(hv));
        }, v1);
        expect(await port.recv()).toBe(21);
        port.close();
        await fakeSp.stop();
        expect((inst1[Symbol.for("triad.liveAllocs")] as () => number)()).toBe(0);
        expect((inst2[Symbol.for("triad.liveAllocs")] as () => number)()).toBe(0);

        // 2. Mid-pack failure rollback (frozen transferList AND real Array with prototype setter throwing on push index 1/2 after v1+r1!) -> 0 native leaks!
        const makeFailAtPush = (idx: number): unknown[] => {
          const arr: unknown[] = [];
          const proto = Object.create(Array.prototype) as object;
          Object.defineProperty(proto, idx, {
            set() {
              throw new Error(`mid-pack-boom-${idx}`);
            },
            configurable: true,
          });
          Object.setPrototypeOf(arr, proto);
          return arr;
        };
        const frozenTl = Object.freeze([]) as unknown as unknown[];
        const vFail = app1.exports.makeVec(app1.createHostCaps().alloc, 5);
        expect(() => core.packTransferMessage(vFail, frozenTl, inst1 as never)).toThrow();
        for (const tl of [frozenTl, makeFailAtPush(1), makeFailAtPush(2)]) {
          const compFail = app1.exports.makeComposite(app1.createHostCaps().alloc);
          expect(() => core.packTransferMessage(compFail, tl, inst1 as never)).toThrow();
        }
        expect((inst1[Symbol.for("triad.liveAllocs")] as () => number)()).toBe(0);
        expect((inst1[Symbol.for("triad.liveManagedHandles")] as () => number)()).toBe(0);

        // 3. Cycle detection in packTransferMessage (reclaims earlier handle cleanly!), unpackTransferMessage, reclaimTransferTokens
        const vBeforeCycle = app1.exports.makeVec(app1.createHostCaps().alloc, 7);
        const cycObj: Record<string, unknown> = { first: vBeforeCycle };
        cycObj.self = cycObj;
        expect(() => core.packTransferMessage(cycObj, [], inst1 as never)).toThrow(/T003/);
        expect((inst1[Symbol.for("triad.liveAllocs")] as () => number)()).toBe(0);

        const cycUnpack: Record<string, unknown> = {};
        cycUnpack.self = cycUnpack;
        expect(() => core.unpackTransferMessage(cycUnpack, inst1 as never)).toThrow(/T003/);
        expect(() => core.reclaimTransferTokens(cycUnpack, inst1 as never)).not.toThrow();

        // 4. C backend retainTrapBus / releaseTrapBus on sync & async spawn failure never leaks
        if (backend === "c") {
          const retainFn = inst1[Symbol.for("triad.retainTrapBus")] as () => bigint;
          const releaseFn = inst1[Symbol.for("triad.releaseTrapBus")] as () => void;
          expect(typeof retainFn).toBe("function");
          expect(typeof releaseFn).toBe("function");
          const dummyEntry = core.registerIsolateEntry("dummy_fail", () => {}, "file:///x.mjs", "dummy");

          // 4a. Synchronous new Worker() throw (invalid URL scheme) releases retained bus immediately
          let retainedSync = 0;
          let releasedSync = 0;
          const badHostSync = createNodeSpawnHost({
            workerUrl: "http://invalid.example/triad_worker.mjs",
            getInst: () => inst1 as never,
            retainTrapBus: () => {
              retainedSync++;
              return retainFn();
            },
            releaseTrapBus: () => {
              releasedSync++;
              releaseFn();
            },
          });
          expect(() => badHostSync.spawn.isolate(dummyEntry)).toThrow();
          expect(retainedSync).toBe(1);
          expect(releasedSync).toBe(1);

          // 4b. Asynchronous Worker startup failure (missing file URL) releases retained bus on exit
          let retainedAsync = 0;
          let releasedAsync = 0;
          const badHostAsync = createNodeSpawnHost({
            workerUrl: "file:///nonexistent_triad_worker_path.mjs",
            getInst: () => inst1 as never,
            retainTrapBus: () => {
              retainedAsync++;
              return retainFn();
            },
            releaseTrapBus: () => {
              releasedAsync++;
              releaseFn();
            },
          });
          const pFail = badHostAsync.spawn.isolate(dummyEntry);
          await expect(pFail.recv()).rejects.toThrow();
          pFail.close();
          await badHostAsync.stop();
          expect(retainedAsync).toBe(1);
          expect(releasedAsync).toBe(1);
        }

        // 5. stop() unregisters native instances completely (0 Set leak!)
        await app1.stop();
        expect(getGlobalState()!.nativeInstances.size).toBe(beforeCount + 1);
        await app2.stop();
        expect(getGlobalState()!.nativeInstances.size).toBe(beforeCount);
      }

      // 6. Port.recv() queued-message path: checkTrapBus throws BEFORE unpack (reclaims queued tokens)
      //    AND throws AFTER unpack (disposes unpacked handles -> 0 leaks!)
      {
        const { MessageChannel } = await import("node:worker_threads");
        const { port1, port2 } = new MessageChannel();
        let trapMode: "none" | "before" | "after" = "none";
        let checkCount = 0;
        let disposed = 0;
        let reclaimed = 0;
        const fakeInst = {
          [core.UNPACK_HANDLE_SYMBOL]() {
            return {
              [core.NATIVE_HANDLE_SYMBOL]: true,
              dispose() {
                disposed++;
              },
            };
          },
          [core.RECLAIM_RING_TOKEN_SYMBOL]() {
            reclaimed++;
          },
        };
        const p = core.createMessagePortTriadPort<unknown, unknown>(port1 as never, {
          getInst: () => fakeInst as never,
          checkTrapBus() {
            checkCount++;
            if (trapMode === "before" && checkCount === 1) {
              core.trap("T001", "trap-before-unpack");
            }
            if (trapMode === "after" && checkCount === 2) {
              core.trap("T001", "trap-after-unpack");
            }
          },
        });
        port2.postMessage({
          __triadPortMsg: true,
          payload: { __triadPackedHandle: true, kind: "ringRx", id: "q1" },
        });
        port2.postMessage({
          __triadPortMsg: true,
          payload: { __triadPackedHandle: true, kind: "ringRx", id: "q2" },
        });
        await new Promise((r) => setTimeout(r, 20));

        trapMode = "before";
        checkCount = 0;
        await expect(p.recv()).rejects.toThrow(/T001/);
        expect(reclaimed).toBe(0);
        expect(disposed).toBe(0);

        trapMode = "after";
        checkCount = 0;
        await expect(p.recv()).rejects.toThrow(/T001/);
        expect(disposed).toBe(1);
        p.close();
        expect(reclaimed).toBe(1);
        port2.close();
      }

      // 7. Node worker bootstrap pre-unpack failure reclaims SAB Ring token cleanly!
      {
        const { Worker, MessageChannel } = await import("node:worker_threads");
        const corePath = join(process.cwd(), "packages/core/src/index.ts");
        const coreInternalPath = join(process.cwd(), "packages/core/src/internal.ts");
        const wPath = join(dir, "fail_worker.mjs");
        writeFileSync(
          wPath,
          renderNodeWorkerBootstrapModule(
            pathToFileURL(corePath).href,
            pathToFileURL(coreInternalPath).href,
          ),
          "utf8",
        );
        const sab = new SharedArrayBuffer(256);
        const ctrl = new Int32Array(sab, 0, 40);
        Atomics.store(ctrl, 32, 2);
        const { port1, port2 } = new MessageChannel();
        const w = new Worker(new URL(pathToFileURL(wPath).href), {
          workerData: {
            moduleUrl: "file:///definitely_missing_triad_worker_module.mjs",
            exportName: "missingFn",
            entryId: "missingFn",
            trapBusPtr: 0n,
            forceMessagePortRing: false,
            args: [{ __triadPackedHandle: true, kind: "ringRx", backend: "wasm", mode: "sab", sab, cap: 4, elemSize: 4 }],
            childPort: port2,
          },
          transferList: [port2],
        });
        const msg = await new Promise<Record<string, unknown>>((resolve) => {
          w.once("message", (m) => resolve(m as Record<string, unknown>));
        });
        await new Promise<void>((resolve) => w.once("exit", () => resolve()));
        port1.close();
        expect(msg.__triadError).toBeDefined();
        expect(Atomics.load(ctrl, 32)).toBe(1);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45_000);

  test("17. Two-token cflags preservation across multiple c: specs in headercheck + sanitizeCflags/sanitizeLdflags allowlist hardening", () => {
    // 1. Flag sanitizer allowlist hardening (blocks -fpass-plugin=, file-writing -f*, arbitrary -Xlinker)
    expect(
      sanitizeCflags([
        "-I",
        "/usr/include/a",
        "-I/usr/include/b",
        "-D",
        "FOO=1",
        "-DBAR=2",
        "-pthread",
        "-fPIC",
        "-fno-strict-aliasing",
        "-std=gnu11",
        "-Wall",
        "-O2",
        // Malicious / unsafe flags that MUST be stripped:
        "-fpass-plugin=/tmp/evil.so",
        "-fplugin=/tmp/evil.so",
        "-fdump-tree-all",
        "-fopt-info=/tmp/overwrite",
        "-fsave-optimization-record=/tmp/out",
        "-fstack-usage",
        "-fcallgraph-info",
        "-fprofile-generate",
        "-fsanitize=address",
        "-Wp,-MD,/tmp/dep",
        "-Wl,--plugin,/tmp/evil.so",
        "@/tmp/response.rsp",
        "-I",
        "@/tmp/resp",
      ]),
    ).toEqual([
      "-I",
      "/usr/include/a",
      "-I/usr/include/b",
      "-D",
      "FOO=1",
      "-DBAR=2",
      "-pthread",
      "-fPIC",
      "-fno-strict-aliasing",
      "-std=gnu11",
      "-Wall",
      "-O2",
    ]);

    expect(
      sanitizeLdflags([
        "-L",
        "/opt/lib",
        "-l",
        "z",
        "-lm",
        "-pthread",
        "-Wl,-rpath,/opt/lib",
        "-Xlinker",
        "--as-needed",
        "-Xlinker",
        "-rpath",
        "-Xlinker",
        "/opt/rpath",
        // Malicious / unsafe -Xlinker payloads MUST be stripped (including their operands!):
        "-Xlinker",
        "--plugin",
        "-Xlinker",
        "/tmp/evil.so",
        "-Xlinker",
        "-o",
        "-Xlinker",
        "/tmp/pwn",
        "-Xlinker",
        "-Map=/tmp/map.txt",
        "-Xlinker",
        "--script=/tmp/evil.ld",
        "-L",
        "@/tmp/resp",
      ]),
    ).toEqual([
      "-L",
      "/opt/lib",
      "-l",
      "z",
      "-lm",
      "-pthread",
      "-Wl,-rpath,/opt/lib",
      "-Xlinker",
      "--as-needed",
      "-Xlinker",
      "-rpath",
      "-Xlinker",
      "/opt/rpath",
    ]);

    // 2. headercheck preserves separate two-token `-I <dir>` flags across multiple `c:` specs for Ptr.sizeOf<CType<...>>()
    const dir = mkdtempSync(join(tmpdir(), "triad-3reg-twotok-"));
    const savedPkg = process.env.PKG_CONFIG_PATH;
    try {
      const inc1 = join(dir, "inc1");
      const inc2 = join(dir, "inc2");
      mkdirSync(inc1, { recursive: true });
      mkdirSync(inc2, { recursive: true });
      writeFileSync(join(inc1, "h1.h"), "#include <stdint.h>\ntypedef struct { int32_t a; } H1Struct;\nint32_t h1_fn(void);\n", "utf8");
      writeFileSync(join(inc2, "h2.h"), "#include <stdint.h>\ntypedef struct { int64_t b; int32_t c; } H2Struct;\nint32_t h2_fn(void);\n", "utf8");
      // Intentionally use TWO-TOKEN `-I <dir>` and `-D <macro>` in BOTH .pc files!
      writeFileSync(
        join(dir, "pkgone.pc"),
        `Name: pkgone\nDescription: one\nVersion: 1.0\nCflags: -I ${inc1} -D PKG_ONE=1\nLibs:\n`,
        "utf8",
      );
      writeFileSync(
        join(dir, "pkgtwo.pc"),
        `Name: pkgtwo\nDescription: two\nVersion: 1.0\nCflags: -I ${inc2} -D PKG_TWO=1\nLibs:\n`,
        "utf8",
      );
      process.env.PKG_CONFIG_PATH = savedPkg ? `${dir}:${savedPkg}` : dir;
      clearHeaderCheckCache();

      writeFileSync(
        join(dir, "both.c.d.ts"),
        `declare module "c:pkgone:h1.h" {
  import type { Ffi, i32 } from "@kw4r3n/triad-core";
  export function h1_fn(ffi: Ffi): i32;
}
declare module "c:pkgtwo:h2.h" {
  import type { Ffi, i32 } from "@kw4r3n/triad-core";
  export function h2_fn(ffi: Ffi): i32;
}
`,
        "utf8",
      );
      const entry = join(dir, "use_both.ts");
      writeFileSync(
        entry,
        `import { Ptr, type CType, type Ffi, type usize } from "@kw4r3n/triad-core";
import { h1_fn } from "c:pkgone:h1.h";
import { h2_fn } from "c:pkgtwo:h2.h";

export function sizes(ffi: Ffi): usize {
  "use owned";
  "use unsafe";
  void h1_fn(ffi);
  void h2_fn(ffi);
  return Ptr.sizeOf<CType<"H1Struct">>() + Ptr.sizeOf<CType<"H2Struct">>();
}
`,
        "utf8",
      );
      const checked = checkFile(entry);
      expect(checked.diagnostics).toEqual([]);
    } finally {
      if (savedPkg === undefined) delete process.env.PKG_CONFIG_PATH;
      else process.env.PKG_CONFIG_PATH = savedPkg;
      clearHeaderCheckCache();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("18. Review hardening: Option 1 cleanup cCall/clobber/pthread-unwind, tight-stack cfn T006, Wasm txPort/rxPort rollback, C packHandle JS reentrancy, worker pre-unpack C Ring reclaim, -Wl comma injection, Resource({get}=r)/nested-handle, registry preferred routing, and --expose-gc RtAudioBox survival", async () => {
    const core = { ...(await import("@kw4r3n/triad-core")), ...(await import("@kw4r3n/triad-core/internal")) };

    // 1. P2 #14: sanitizeLdflags blocks -Wl comma injection and leading-dash args
    expect(
      sanitizeLdflags([
        "-Wl,-rpath,/tmp,--plugin,/tmp/evil.so",
        "-Wl,-rpath=/tmp,-o,/tmp/pwn",
        "-Wl,-rpath-link,/tmp,--script=/tmp/evil.ld",
        "-Xlinker",
        "-rpath=-bad",
        "-l",
        "-bad",
        "-L",
        "-bad",
        "-Wl,-rpath,/opt/safe",
        "-Wl,-rpath-link=/opt/safe2",
        "-l:libfoo.so",
      ]),
    ).toEqual(["-Wl,-rpath,/opt/safe", "-Wl,-rpath-link=/opt/safe2", "-l:libfoo.so"]);

    // 2. P0 #4: runtime Resource.get() rejects native handles inside plain records & arrays, and static rejects ({ get } = r) & Resource<{ v: Vec<i32> }>.get()
    {
      const fakeHandle = { [core.NATIVE_HANDLE_SYMBOL]: true };
      const rObj = core.Resource.own({ kind: "has", v: fakeHandle }, () => {});
      expect(() => rObj.get()).toThrow(/T008/);
      rObj[Symbol.dispose]();
      const rArr = core.Resource.own([fakeHandle], () => {});
      expect(() => rArr.get()).toThrow(/T008/);
      rArr[Symbol.dispose]();
    }

    // 3. P1 #8: packTransferMessage routes via OWNS_HANDLE_SYMBOL even when explicit `preferred` belongs to a different instance
    {
      const h1 = { [core.NATIVE_HANDLE_SYMBOL]: true };
      const inst1 = {
        [core.OWNS_HANDLE_SYMBOL]: (h: unknown) => h === h1,
        [core.PACK_HANDLE_SYMBOL]: () => ({ __triadPackedHandle: true, kind: "vec", owner: 1 }),
      };
      const inst2 = {
        [core.OWNS_HANDLE_SYMBOL]: () => false,
        [core.PACK_HANDLE_SYMBOL]: () => core.trap("T008", "wrong instance"),
      };
      core.registerActiveNativeInstance(inst1 as never);
      core.registerActiveNativeInstance(inst2 as never);
      try {
        const packed = core.packTransferMessage(h1, [], inst2 as never) as { owner: number };
        expect(packed.owner).toBe(1);
      } finally {
        core.unregisterActiveNativeInstance(inst1 as never);
        core.unregisterActiveNativeInstance(inst2 as never);
      }

      // PACK_PORT_SYMBOL does not mark port movedOut if transferList.push throws
      const { MessageChannel } = await import("node:worker_threads");
      const { port1, port2 } = new MessageChannel();
      const p = core.createMessagePortTriadPort<number, number>(port1 as never);
      expect(() => core.packTransferMessage(p, Object.freeze([]) as unknown as unknown[])).toThrow();
      // Port must still be usable after failed transferList.push
      p.send(42);
      p.close();
      port2.close();
    }

    const dir = mkdtempSync(join(tmpdir(), "triad-3reg-hardening-"));
    const savedPkg = process.env.PKG_CONFIG_PATH;
    try {
      // 4. P0 #4 static check: ({ get } = r) and Resource<{ v: Vec<i32> }>.get()
      const resStaticFile = join(dir, "res_static.ts");
      writeFileSync(
        resStaticFile,
        `import { Resource, Vec, i32, type Alloc } from "@kw4r3n/triad-core";
function mkVec(alloc: Alloc): Vec<i32> { "use owned"; return Vec.create<i32>(alloc, 4); }
export function testDestructAndNested(alloc: Alloc, box: { readonly v: Vec<i32> }): void {
  using r1 = Resource.own(mkVec(alloc), (v) => v.dispose());
  let get: () => Vec<i32>;
  ({ get } = r1);
  void get;
  using r2 = Resource.own(box, (b) => b.v.dispose());
  const escaped = r2.get();
  void escaped;
}
`,
        "utf8",
      );
      const resStaticCheck = checkFile(resStaticFile);
      expect(resStaticCheck.diagnostics.some((d) => d.code === "E3004" && d.range.start.line === 6)).toBe(true);
      expect(resStaticCheck.diagnostics.some((d) => d.code === "E4002" && d.range.start.line === 9)).toBe(true);

      // 5. P1 #5 Option 1 reentrancy/cleanup/pthread + P2 #16 tight-stack cfn T006
      writeFileSync(
        join(dir, "h18.h"),
        `#ifndef H18_H
#define H18_H
#include <stdint.h>
int32_t h18_call(int32_t (*cb)(int32_t), int32_t x);
int32_t h18_call_pthread(int32_t (*cb)(int32_t), int32_t x);
void h18_run_small_stack(void (*cb)(void));
int32_t h18_small_rc(void);
int32_t h18_small_size(void);
int32_t h18_small_sp_off(void);
int32_t *h18_dummy_ptr(void);
void h18_log_step(int32_t step);
int32_t h18_get_steps(void);
void h18_reset_steps(void);
#endif
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "h18.c"),
        `#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#include "h18.h"
#include <limits.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <unistd.h>
static _Atomic int32_t g_steps = 0;
static int32_t g_dummy = 0;
int32_t *h18_dummy_ptr(void) { return &g_dummy; }
int32_t h18_call(int32_t (*cb)(int32_t), int32_t x) { return cb(x); }
typedef struct { int32_t (*cb)(int32_t); int32_t x; int32_t ret; } Arg;
static void *th_call(void *p) { Arg *a = (Arg *)p; a->ret = a->cb(a->x); return NULL; }
int32_t h18_call_pthread(int32_t (*cb)(int32_t), int32_t x) {
  Arg a = { cb, x, 0 };
  pthread_t t;
  if (pthread_create(&t, NULL, th_call, &a) == 0) pthread_join(t, NULL);
  return a.ret;
}
static uintptr_t g_small_base = 0;
static size_t g_small_size = 0;
static uintptr_t g_small_sp = 0;
static int32_t g_small_rc = 0;
static void *volatile g_stack_sink = NULL;
static __attribute__((noinline)) void th_descend(void (*cb)(void), uintptr_t base, uintptr_t target_sp, int depth) {
  char chunk[4096];
  chunk[0] = 1;
  chunk[sizeof(chunk) - 1] = 2;
  g_stack_sink = chunk;
  uintptr_t cur = (uintptr_t)chunk;
  if (depth < 256 && cur > target_sp && cur > base + 8192u) {
    th_descend(cb, base, target_sp, depth + 1);
  } else {
    g_small_sp = cur;
    cb();
  }
  g_stack_sink = NULL;
}
static void *th_small(void *p) {
  void (*cb)(void) = (void (*)(void))p;
  uintptr_t base = 0;
  size_t stack_size = 0;
#if defined(__APPLE__)
  pthread_t self = pthread_self();
  void *top = pthread_get_stackaddr_np(self);
  stack_size = pthread_get_stacksize_np(self);
  if (top != NULL && stack_size > 0u) base = (uintptr_t)top - (uintptr_t)stack_size;
#elif defined(__linux__)
  pthread_attr_t attr;
  if (pthread_getattr_np(pthread_self(), &attr) == 0) {
    void *addr = NULL;
    if (pthread_attr_getstack(&attr, &addr, &stack_size) == 0 && addr != NULL) {
      base = (uintptr_t)addr;
    }
    pthread_attr_destroy(&attr);
  }
#endif
  g_small_base = base;
  g_small_size = stack_size;
  if (base != 0 && stack_size > 0u) {
    size_t redzone = stack_size > (256u * 1024u) ? (128u * 1024u) : (stack_size / 4u);
    size_t margin = redzone > 8192u ? 4096u : (redzone / 4u);
    th_descend(cb, base, base + (uintptr_t)(redzone - margin), 0);
  } else {
    cb();
  }
  return NULL;
}
void h18_run_small_stack(void (*cb)(void)) {
  g_small_base = 0;
  g_small_size = 0;
  g_small_sp = 0;
  g_small_rc = 0;
  pthread_attr_t attr;
  pthread_attr_init(&attr);
  size_t sz = 64 * 1024;
  if (sz < (size_t)PTHREAD_STACK_MIN) sz = (size_t)PTHREAD_STACK_MIN;
  long pg = sysconf(_SC_PAGESIZE);
  if (pg > 0) {
    size_t p = (size_t)pg;
    sz = (sz + p - 1u) & ~(p - 1u);
  }
  int rc = pthread_attr_setstacksize(&attr, sz);
  if (rc != 0) {
    g_small_rc = rc;
    pthread_attr_destroy(&attr);
    return;
  }
  pthread_t t;
  rc = pthread_create(&t, &attr, th_small, (void *)cb);
  if (rc == 0) pthread_join(t, NULL);
  else g_small_rc = rc;
  pthread_attr_destroy(&attr);
}
int32_t h18_small_rc(void) { return g_small_rc; }
int32_t h18_small_size(void) { return (int32_t)g_small_size; }
int32_t h18_small_sp_off(void) { return (int32_t)(g_small_sp - g_small_base); }
void h18_log_step(int32_t step) { atomic_fetch_or(&g_steps, step); }
int32_t h18_get_steps(void) { return atomic_load(&g_steps); }
void h18_reset_steps(void) { atomic_store(&g_steps, 0); }
`,
        "utf8",
      );
      execFileSync(
        process.env.CC || "cc",
        ["-std=gnu11", "-O2", "-shared", "-fPIC", "-pthread", join(dir, "h18.c"), "-o", join(dir, "libh18.so")],
        { stdio: "pipe" },
      );
      writeFileSync(
        join(dir, "h18.pc"),
        `prefix=${dir}\nName: h18\nDescription: h18\nVersion: 1\nCflags: -I${dir}\nLibs: -L${dir} -Wl,-rpath,${dir} -lh18 -pthread\n`,
        "utf8",
      );
      process.env.PKG_CONFIG_PATH = savedPkg ? `${dir}:${savedPkg}` : dir;
      clearHeaderCheckCache();

      writeFileSync(
        join(dir, "h18.c.d.ts"),
        `declare module "c:h18:h18.h" {
  import type { Ffi, Ptr, i32 } from "@kw4r3n/triad-core";
  export function h18_call(ffi: Ffi, cb: Ptr<(x: i32) => i32>, x: i32): i32;
  export function h18_call_pthread(ffi: Ffi, cb: Ptr<(x: i32) => i32>, x: i32): i32;
  export function h18_run_small_stack(ffi: Ffi, cb: Ptr<() => void>): void;
  export function h18_small_rc(ffi: Ffi): i32;
  export function h18_small_size(ffi: Ffi): i32;
  export function h18_small_sp_off(ffi: Ffi): i32;
  export function h18_dummy_ptr(ffi: Ffi): Ptr<i32>;
  export function h18_log_step(ffi: Ffi, step: i32): void;
  export function h18_get_steps(ffi: Ffi): i32;
  export function h18_reset_steps(ffi: Ffi): void;
}
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "catch.mjs"),
        'export function catchMsg(fn) { try { fn(); return "NO_THROW"; } catch (e) { return e instanceof Error ? e.message : String(e); } }\n',
        "utf8",
      );
      writeFileSync(join(dir, "catch.d.mts"), "export function catchMsg(fn: () => void): string;\n", "utf8");
      const h18Entry = join(dir, "h18_app.ts");
      writeFileSync(
        h18Entry,
        `import { Resource, cCallRt, cfn, i32, panic, test, type Ffi, type Ptr, type Test } from "@kw4r3n/triad-core";
import { h18_call, h18_call_pthread, h18_dummy_ptr, h18_get_steps, h18_log_step, h18_reset_steps, h18_run_small_stack, h18_small_rc, h18_small_size, h18_small_sp_off } from "c:h18:h18.h";
import { catchMsg } from "./catch.mjs";

function rtBoom(x: i32): i32 { "use rt"; return x + i32(1); }
function rtBoomSecond(_x: i32): i32 { "use rt"; panic("CLOBBERED_MSG"); }
function rtStackCheck(): void { "use rt"; }

function rtCleanupTwoCCalls(_v: Ptr<i32>): void {
  "use rt";
  "use unsafe";
  cCallRt(h18_log_step, i32(1));
  cCallRt(h18_log_step, i32(2));
}

function mainCleanupTriggerSecondTrap(ffi: Ffi, _v: Ptr<i32>): void {
  "use owned";
  "use unsafe";
  h18_log_step(ffi, i32(1));
  void h18_call(ffi, cfn(rtBoomSecond), i32(0));
  h18_log_step(ffi, i32(2));
}

function rtOuterNestedCleanup(x: i32): i32 {
  "use rt";
  "use unsafe";
  using _r = Resource.own(cCallRt(h18_dummy_ptr), rtCleanupTwoCCalls);
  const res = cCallRt(h18_call, cfn(rtBoom), x);
  cCallRt(h18_log_step, i32(4));
  return res;
}

function callMain(ffi: Ffi, x: i32): i32 { "use owned"; "use unsafe"; return h18_call(ffi, cfn(rtOuterNestedCleanup), x); }
function callMainClobber(ffi: Ffi, x: i32): i32 {
  "use owned";
  "use unsafe";
  using _r = Resource.ownWith(h18_dummy_ptr(ffi), ffi, mainCleanupTriggerSecondTrap);
  return h18_call(ffi, cfn(rtBoom), x);
}
function callPthread(ffi: Ffi, x: i32): i32 { "use owned"; "use unsafe"; return h18_call_pthread(ffi, cfn(rtOuterNestedCleanup), x); }
function callSmallStack(ffi: Ffi): void { "use owned"; "use unsafe"; h18_run_small_stack(ffi, cfn(rtStackCheck)); }
function smallRc(ffi: Ffi): i32 { "use owned"; "use unsafe"; return h18_small_rc(ffi); }
function smallSize(ffi: Ffi): i32 { "use owned"; "use unsafe"; return h18_small_size(ffi); }
function smallSpOff(ffi: Ffi): i32 { "use owned"; "use unsafe"; return h18_small_sp_off(ffi); }
function reset(ffi: Ffi): void { "use owned"; "use unsafe"; h18_reset_steps(ffi); }
function steps(ffi: Ffi): i32 { "use owned"; "use unsafe"; return h18_get_steps(ffi); }

test("nested cfn cleanup runs all cCalls, main cleanup never clobbers first trap, foreign pthread unwinds immediately, and tight-stack cfn hits T006", (t: Test) => {
  const ffi = t.ffi();
  reset(ffi);
  t.traps("T001", () => { void callMain(ffi, i32(2147483647)); });
  t.eq(steps(ffi), 3);

  reset(ffi);
  const msg = catchMsg(() => { void callMainClobber(ffi, i32(2147483647)); });
  t.eq(msg, "T001: integer overflow");
  t.eq(steps(ffi), 3);

  reset(ffi);
  t.traps("T001", () => { void callPthread(ffi, i32(2147483647)); });
  t.eq(steps(ffi), 3);

  const smallMsg = catchMsg(() => { callSmallStack(ffi); });
  if (!smallMsg.startsWith("T006:")) {
    t.eq(
      smallMsg + " (rc=" + String(smallRc(ffi)) + " size=" + String(smallSize(ffi)) + " spOff=" + String(smallSpOff(ffi)) + ")",
      "T006:...",
    );
  }
});
`,
        "utf8",
      );
      const h18Res = await runTestFile(h18Entry, { backend: "c" });
      expect(h18Res.diagnostics).toEqual([]);
      expect(h18Res.results).toHaveLength(1);
      expect(h18Res.results[0]!.ok, h18Res.results[0]!.failure).toBe(true);

      // 6. Wasm non-SAB txPort/rxPort rollback + C packHandle JS reentrancy + C Ring worker pre-unpack reclaim + --expose-gc RtAudioBox survival
      const rtAppFile = join(dir, "rt_pack_app.ts");
      writeFileSync(
        rtAppFile,
        `import { OwnedStruct, Ring, Vec, f32, i32, rtAudioKernel, usize, type Alloc, type Mut, type RingPair, type Slice } from "@kw4r3n/triad-core";
export function makePair(alloc: Alloc): RingPair<i32> { "use owned"; return Ring.create<i32>(alloc, usize(4)); }
export function makeComp(alloc: Alloc): OwnedStruct<{ readonly v1: Vec<i32>; readonly v2: Vec<i32> }> {
  "use owned";
  return OwnedStruct.create({ v1: Vec.filled<i32>(alloc, 2, i32(11)), v2: Vec.filled<i32>(alloc, 2, i32(22)) });
}
export function readComp(c: OwnedStruct<{ readonly v1: Vec<i32>; readonly v2: Vec<i32> }>): i32 {
  "use owned";
  return c.v1.get(0) + c.v2.get(0);
}
function renderTone(st: Mut<Vec<f32>>, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  const g = st.get(0);
  for (let i: usize = 0; i < frames; i += 1) out.set(i, g);
}
export function mkF32Vec(alloc: Alloc): Vec<f32> {
  "use owned";
  const v = Vec.create<f32>(alloc, 4);
  v.push(f32(0.5));
  return v;
}
export const toneK = rtAudioKernel(renderTone);
`,
        "utf8",
      );

      // 6a. Wasm non-SAB txPort & rxPort mid-pack rollback closes MessagePort (0 port leaks, 0 alloc leaks)
      const outWasm = join(dir, "dist-wasm");
      const builtW = await buildProject({ entryFile: rtAppFile, outDir: outWasm, target: "node", backend: "wasm", mode: "lib" });
      expect(builtW.diagnostics).toEqual([]);
      const wmod = (await import(pathToFileURL(join(outWasm, "app.js")).href)) as {
        load: (opts?: Record<string, unknown>) => Promise<{
          exports: { makePair: (a: unknown) => unknown };
          createHostCaps: () => { alloc: unknown };
          stop: () => Promise<void>;
        }>;
        __triadWorkerRuntime: { getActiveNativeInstance: () => Record<PropertyKey, (...a: unknown[]) => unknown> };
      };
      const wapp1 = await wmod.load({ forceMessagePortRing: true });
      const winst1 = wmod.__triadWorkerRuntime.getActiveNativeInstance();
      const wapp2 = await wmod.load({ forceMessagePortRing: true });
      const winst2 = wmod.__triadWorkerRuntime.getActiveNativeInstance();
      const consumeW = winst1[Symbol.for("triad.consumeOwnedStruct")] as (h: unknown) => {
        tx: { dispose(): void };
        rx: { dispose(): void };
      };
      for (const side of ["tx", "rx"] as const) {
        const pair = consumeW(wapp1.exports.makePair(wapp1.createHostCaps().alloc));
        const target = side === "tx" ? pair.tx : pair.rx;
        const other = side === "tx" ? pair.rx : pair.tx;
        const tok = core.packTransferMessage(target, [], winst1 as never) as { port: { close(): void } };
        let portClosed = false;
        const origClose = tok.port.close.bind(tok.port);
        tok.port.close = () => {
          portClosed = true;
          return origClose();
        };
        const moved = core.unpackTransferMessage(tok, winst2 as never);
        expect(() => core.packTransferMessage(moved, Object.freeze([]) as unknown as unknown[], winst2 as never)).toThrow();
        expect(portClosed).toBe(true);
        other.dispose();
      }
      expect((winst1[Symbol.for("triad.liveAllocs")] as () => number)()).toBe(0);
      expect((winst2[Symbol.for("triad.liveAllocs")] as () => number)()).toBe(0);
      await wapp2.stop();
      await wapp1.stop();

      // 6b. C backend: packHandle JS reentrancy cannot corrupt payload via transferList setter
      const outC = join(dir, "dist-c");
      const builtC = await buildProject({ entryFile: rtAppFile, outDir: outC, target: "node", backend: "c", mode: "lib" });
      expect(builtC.diagnostics).toEqual([]);
      const cmod = (await import(pathToFileURL(join(outC, "app.js")).href)) as {
        load: () => Promise<{
          exports: {
            makePair: (a: unknown) => unknown;
            makeComp: (a: unknown) => { dispose(): void };
            readComp: (c: unknown) => number;
            toneK: { id: string };
          };
          createHostCaps: () => { alloc: unknown };
          stop: () => Promise<void>;
        }>;
        __triadWorkerRuntime: { getActiveNativeInstance: () => Record<PropertyKey, (...a: unknown[]) => unknown> };
      };
      const capp = await cmod.load();
      const cinst = cmod.__triadWorkerRuntime.getActiveNativeInstance();
      const comp = capp.exports.makeComp(capp.createHostCaps().alloc);
      const evilTl: unknown[] = [];
      const evilProto = Object.create(Array.prototype) as object;
      Object.defineProperty(evilProto, 0, {
        set(v: unknown) {
          comp.dispose();
          Object.defineProperty(this, 0, { value: v, writable: true, enumerable: true, configurable: true });
        },
        configurable: true,
      });
      Object.setPrototypeOf(evilTl, evilProto);
      const packedComp = core.packTransferMessage(comp, evilTl, cinst as never);
      const unpackedComp = core.unpackTransferMessage(packedComp, cinst as never);
      expect(capp.exports.readComp(unpackedComp)).toBe(33);
      expect((cinst[Symbol.for("triad.liveAllocs")] as () => number)()).toBe(0);

      // 6c. Real Node Worker pre-unpack import() failure carrying real C RingRx reclaims TriadRing* on parent exactly once
      const consumeC = cinst[Symbol.for("triad.consumeOwnedStruct")] as (h: unknown) => {
        tx: { dispose(): void };
        rx: unknown;
      };
      const cPair = consumeC(capp.exports.makePair(capp.createHostCaps().alloc));
      const corePath = join(process.cwd(), "packages/core/src/index.ts");
      const coreInternalPath = join(process.cwd(), "packages/core/src/internal.ts");
      const wPath = join(dir, "c_ring_fail_worker.mjs");
      writeFileSync(
        wPath,
        renderNodeWorkerBootstrapModule(
          pathToFileURL(corePath).href,
          pathToFileURL(coreInternalPath).href,
        ),
        "utf8",
      );
      const origReclaim = cinst[core.RECLAIM_RING_TOKEN_SYMBOL] as (tok: unknown) => void;
      const origOwns = cinst[core.OWNS_HANDLE_SYMBOL] as (h: unknown) => boolean;
      const origPack = cinst[core.PACK_HANDLE_SYMBOL] as (h: unknown, tl: unknown[]) => unknown;
      let parentReclaimCalls = 0;
      let reclaimedTokenPtrAfter: unknown = -1n;
      const wrappedInst = {
        [core.OWNS_HANDLE_SYMBOL]: (h: unknown) => origOwns(h),
        [core.PACK_HANDLE_SYMBOL]: (h: unknown, tl: unknown[]) => origPack(h, tl),
        [core.RECLAIM_RING_TOKEN_SYMBOL]: (tok: unknown) => {
          parentReclaimCalls++;
          origReclaim(tok);
          reclaimedTokenPtrAfter = (tok as { ptr?: unknown }).ptr;
        },
      };
      const failEntry = core.registerIsolateEntry(
        "c_ring_preunpack_fail",
        (_p: unknown, _rx: unknown) => {},
        "file:///definitely_missing_c_ring_mod.mjs",
        "missing",
      );
      const cHost = createNodeSpawnHost({
        workerUrl: pathToFileURL(wPath).href,
        getInst: () => wrappedInst as never,
        retainTrapBus: () => (cinst[Symbol.for("triad.retainTrapBus")] as () => bigint)(),
        releaseTrapBus: () => (cinst[Symbol.for("triad.releaseTrapBus")] as () => void)(),
      });
      const pFail = cHost.spawn.isolate(failEntry, cPair.rx);
      await expect(pFail.recv()).rejects.toThrow();
      pFail.close();
      await cHost.stop();
      expect(parentReclaimCalls).toBe(1);
      expect(reclaimedTokenPtrAfter).toBe(0n);
      cPair.tx.dispose();
      expect((cinst[Symbol.for("triad.liveAllocs")] as () => number)()).toBe(0);
      const toneKid = capp.exports.toneK.id;
      await capp.stop();

      // 6d. P0 #2: Forced --expose-gc survival of RtAudioKernel, detached callbacks, and disposed RtAudioBox after inst GC
      const gcScript = `
import { createRequire } from "node:module";
import * as core from ${JSON.stringify(pathToFileURL(corePath).href)};
const addon = createRequire(import.meta.url)(${JSON.stringify(join(outC, "native.node"))});
let inst = addon.createInstance({ trap: core.trap });
let kernel = inst[Symbol.for("triad.rtKernel")](${JSON.stringify(toneKid)});
const boxAlive = kernel.init(inst.mkF32Vec(0));
const boxFreed = kernel.init(inst.mkF32Vec(0));
if ("free" in kernel || "render" in kernel || "free" in boxAlive) throw new Error("unexpected legacy RT method");
boxFreed.dispose();
const detachedInit = kernel.init;
const detachedBoxRender = boxAlive.render;
const detachedBoxDispose = boxAlive.dispose;
const extraVec = inst.mkF32Vec(0);
inst = null;
kernel = null;
for (let i = 0; i < 15; i++) {
  global.gc();
  await new Promise((r) => setTimeout(r, 5));
}
const out = new Float32Array(4);
boxAlive.render(out, 4);
if (out[0] !== 0.5) throw new Error("bad render 1");
out.fill(0);
detachedBoxRender.call(boxAlive, out, 4);
if (out[0] !== 0.5) throw new Error("bad render 2");
let freedTrapped = false;
try { boxFreed.render(out, 4); } catch (e) { freedTrapped = /T008/.test(String(e)); }
if (!freedTrapped) throw new Error("freed box did not trap T008");
const boxNew = detachedInit(extraVec);
out.fill(0);
boxNew.render(out, 4);
if (out[0] !== 0.5) throw new Error("bad render 3");
boxNew.dispose();
detachedBoxDispose.call(boxAlive);
detachedBoxDispose.call(boxAlive);
console.log("EXPOSE_GC_RTBOX_OK");
`;
      const gcScriptPath = join(dir, "gc_rtbox_check.mjs");
      writeFileSync(gcScriptPath, gcScript, "utf8");
      const gcOut = execFileSync(process.execPath, ["--expose-gc", gcScriptPath], { encoding: "utf8" }).trim();
      expect(gcOut).toBe("EXPOSE_GC_RTBOX_OK");
    } finally {
      if (savedPkg === undefined) delete process.env.PKG_CONFIG_PATH;
      else process.env.PKG_CONFIG_PATH = savedPkg;
      clearHeaderCheckCache();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("FakeSpawn PACK_PORT_SYMBOL T008 parity and O(1) FifoQueue burst/compaction correctness on real & fake Ports", async () => {
    const { MessageChannel } = await import("node:worker_threads");
    const core = await import("@kw4r3n/triad-core");
    const internal = await import("@kw4r3n/triad-core/internal");

    // 1. FakeSpawn T008 parity: cannot transfer a Port with active recv() or unread queued messages
    {
      const fs = core.createFakeSpawn();
      let resolveGate!: () => void;
      const gate = new Promise<void>((r) => { resolveGate = r; });

      const pActive = fs.isolate<number, string, []>(async (port) => {
        await gate;
        port.send("secret-for-child2");
      });
      // Register an active waiter on pActive before attempting to transfer it
      const pendingRecv = pActive.recv();
      expect(() =>
        fs.isolate<void, void, [typeof pActive]>(async (_p, transferred) => {
          transferred.close();
        }, pActive),
      ).toThrow(/T008/);
      resolveGate();
      expect(await pendingRecv).toBe("secret-for-child2");
      pActive.close();

      // Unread queued message blocks transfer with T008; once drained, transfer succeeds!
      const pQueued = fs.isolate<number, number, []>(async (port) => {
        port.send(101);
        const ack = await port.recv();
        if (ack !== undefined) port.send(ack + 1);
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(() =>
        fs.isolate<void, void, [typeof pQueued]>(async (_p, transferred) => {
          transferred.close();
        }, pQueued),
      ).toThrow(/T008/);

      // Drain unread message -> queue is now empty (even with advanced head cursor) -> transfer succeeds!
      expect(await pQueued.recv()).toBe(101);
      const relayPort = fs.isolate<void, number, [typeof pQueued]>(async (relay, transferred) => {
        using pr = transferred;
        pr.send(200);
        const reply = await pr.recv();
        relay.send(reply ?? -1);
      }, pQueued);
      expect(await relayPort.recv()).toBe(201);
      relayPort.close();
      await fs.stop();
    }

    // 2. Burst FIFO ordering & compaction across head > 64 boundary for FakeSpawn
    {
      const N = 2000;
      const fs = core.createFakeSpawn();
      const port = fs.isolate<number, number, []>(async (child) => {
        for (let i = 0; i < N; i++) child.send(i);
        // Wait for ack after partial drain, then send another batch crossing compaction threshold
        const nextBase = await child.recv();
        if (nextBase !== undefined) {
          for (let i = 0; i < 200; i++) child.send(nextBase + i);
        }
      });
      for (let i = 0; i < N; i++) {
        expect(await port.recv()).toBe(i);
      }
      port.send(N);
      for (let i = 0; i < 200; i++) {
        expect(await port.recv()).toBe(N + i);
      }
      expect(await port.recv()).toBeUndefined();
      port.close();
      await fs.stop();
    }

    // 3. Burst FIFO ordering, compaction, & post-drain T008 check on real MessagePortTriadPort
    {
      const ch = new MessageChannel();
      const tx = internal.createMessagePortTriadPort<number, number>(
        ch.port1 as unknown as import("@kw4r3n/triad-core/internal").MessagePortLike,
      );
      const rx = internal.createMessagePortTriadPort<number, number>(
        ch.port2 as unknown as import("@kw4r3n/triad-core/internal").MessagePortLike,
      );
      try {
        const N = 1500;
        for (let i = 0; i < N; i++) tx.send(i);
        // Allow Node MessageChannel events to populate rx's JS FifoQueue before partial drain
        await new Promise((r) => setTimeout(r, 50));
        // Drain first 100 (triggers head advancement & compaction), then verify T008 still fires while unread remain
        for (let i = 0; i < 100; i++) {
          expect(await rx.recv()).toBe(i);
        }
        const packFn = (rx as unknown as Record<symbol, (tl: unknown[]) => unknown>)[internal.PACK_PORT_SYMBOL]!;
        expect(() => packFn([])).toThrow(/T008/);
        for (let i = 100; i < N; i++) {
          expect(await rx.recv()).toBe(i);
        }
        // Now queue is empty after draining N > 64 items -> transfer must succeed!
        const tl: unknown[] = [];
        const tok = packFn(tl);
        expect(tok).toBeDefined();
        expect(tl).toHaveLength(1);
      } finally {
        tx.close();
        try { rx.close(); } catch {}
        try { ch.port2.close(); } catch {}
      }
    }
  }, 30_000);

  test("19. Cross-platform Phase 1: macOS sanitizeLdflags allowlist, Windows splitShellFlags, and LP64 long/unsigned long headercheck", () => {
    // 1. macOS linker flags allowed while injection vectors stay stripped
    expect(
      sanitizeLdflags([
        "-F/opt/fw",
        "-F",
        "/Library/Frameworks",
        "-framework",
        "CoreAudio",
        "-weak_framework",
        "Metal",
        "-Wl,-framework,Cocoa",
        "-Wl,-weak_framework,AudioToolbox",
        "/opt/homebrew/lib/libSDL3.dylib",
        "C:/msys64/ucrt64/lib/libSDL3.dll.a",
        "C:\\libs\\foo.lib",
        "-Wl,-rpath,@loader_path/../lib",
        "-Xlinker",
        "-rpath",
        "-Xlinker",
        "@loader_path/../lib",
        // Unsafe payloads MUST be stripped (including their operands):
        "-framework",
        "-evil",
        "-framework",
        "@/tmp/resp",
        "-framework",
        "../bad",
        "-weak_framework",
        "-x",
        "-F",
        "-bad",
        "-F",
        "@/tmp/resp",
        "-Wl,-framework,Bad,--plugin,x",
        "-Wl,-T,evil.lds",
        "-Xlinker",
        "-rpath",
        "-Xlinker",
        "@/tmp/resp",
      ]),
    ).toEqual([
      "-F/opt/fw",
      "-F",
      "/Library/Frameworks",
      "-framework",
      "CoreAudio",
      "-weak_framework",
      "Metal",
      "-Wl,-framework,Cocoa",
      "-Wl,-weak_framework,AudioToolbox",
      "/opt/homebrew/lib/libSDL3.dylib",
      "C:/msys64/ucrt64/lib/libSDL3.dll.a",
      "C:\\libs\\foo.lib",
      "-Wl,-rpath,@loader_path/../lib",
      "-Xlinker",
      "-rpath",
      "-Xlinker",
      "@loader_path/../lib",
    ]);

    // 2. splitShellFlags preserves Windows backslash paths while keeping POSIX escapes when isWin=false
    expect(splitShellFlags("C:\\LLVM\\bin\\clang.exe --version", true)).toEqual([
      "C:\\LLVM\\bin\\clang.exe",
      "--version",
    ]);
    expect(splitShellFlags('"C:\\Program Files\\LLVM\\bin\\clang.exe" --version', true)).toEqual([
      "C:\\Program Files\\LLVM\\bin\\clang.exe",
      "--version",
    ]);
    expect(splitShellFlags('"C:\\Program Files\\foo\\"bar" --x', true)).toEqual([
      'C:\\Program Files\\foo"bar',
      "--x",
    ]);
    expect(splitShellFlags('cc\\ 1 -D\\"x\\"', false)).toEqual(["cc 1", '-D"x"']);

    // 3. headercheck accepts LP64 by-value `long`/`unsigned long` declared as `i64`/`u64`, while still rejecting width mismatches
    const dir = mkdtempSync(join(tmpdir(), "triad-3reg-lp64-"));
    const savedPkg = process.env.PKG_CONFIG_PATH;
    try {
      const incDir = join(dir, "inc");
      mkdirSync(incDir, { recursive: true });
      writeFileSync(
        join(incDir, "lp64.h"),
        `#ifndef LP64_H
#define LP64_H
#include <stdint.h>
typedef unsigned long fake_ulong;
typedef long fake_long;
fake_ulong lp64_u64(fake_ulong x);
fake_long lp64_i64(fake_long x);
fake_ulong *lp64_ptr(fake_ulong *p);
#endif
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "lp64pkg.pc"),
        `Name: lp64pkg\nDescription: lp64 test\nVersion: 1.0\nCflags: -I${incDir}\nLibs:\n`,
        "utf8",
      );
      process.env.PKG_CONFIG_PATH = savedPkg ? `${dir}:${savedPkg}` : dir;
      clearHeaderCheckCache();

      writeFileSync(
        join(dir, "lp64.c.d.ts"),
        `declare module "c:lp64pkg:lp64.h" {
  import type { Ffi, i64, u64 } from "@kw4r3n/triad-core";
  export function lp64_u64(ffi: Ffi, x: u64): u64;
  export function lp64_i64(ffi: Ffi, x: i64): i64;
}
`,
        "utf8",
      );
      const okEntry = join(dir, "ok_lp64.ts");
      writeFileSync(
        okEntry,
        `import type { Ffi, i64, u64 } from "@kw4r3n/triad-core";
import { lp64_i64, lp64_u64 } from "c:lp64pkg:lp64.h";
export function run(ffi: Ffi, a: u64, b: i64): u64 {
  "use owned";
  "use unsafe";
  void lp64_i64(ffi, b);
  return lp64_u64(ffi, a);
}
`,
        "utf8",
      );
      expect(checkFile(okEntry).diagnostics).toEqual([]);

      const badDir = join(dir, "bad");
      mkdirSync(badDir, { recursive: true });
      writeFileSync(
        join(badDir, "lp64_bad.c.d.ts"),
        `declare module "c:lp64pkg:lp64.h" {
  import type { Ffi, Ptr, u32 } from "@kw4r3n/triad-core";
  export function lp64_u64(ffi: Ffi, x: u32): u32;
  export function lp64_ptr(ffi: Ffi, p: Ptr<u32>): Ptr<u32>;
}
`,
        "utf8",
      );
      const badEntry = join(badDir, "bad_lp64.ts");
      writeFileSync(
        badEntry,
        `import type { Ffi, Ptr, u32 } from "@kw4r3n/triad-core";
import { lp64_ptr, lp64_u64 } from "c:lp64pkg:lp64.h";
export function runBad(ffi: Ffi, a: u32, p: Ptr<u32>): u32 {
  "use owned";
  "use unsafe";
  void lp64_ptr(ffi, p);
  return lp64_u64(ffi, a);
}
`,
        "utf8",
      );
      const badDiags = checkFile(badEntry).diagnostics.filter((d) => d.code === "E2009");
      expect(badDiags.length).toBeGreaterThanOrEqual(2);
    } finally {
      if (savedPkg === undefined) delete process.env.PKG_CONFIG_PATH;
      else process.env.PKG_CONFIG_PATH = savedPkg;
      clearHeaderCheckCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
