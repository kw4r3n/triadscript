// Suite 4: Freestanding Wasm 32-Bin Segregated Free-List Coalescing Allocator & triad_realloc
import { describe, expect, test } from "vitest";
import { createHostAlloc, trap, type Vec } from "@triad/core";
import type { NativeAddon } from "../../src/index.ts";
import {
  captureOutcome,
  ok,
  runExhaustiveMbt,
  runRandomMbt,
  type MbtTarget,
  type Outcome,
  type StateMachineModel,
} from "../mbt.ts";
import { checkAllocAccounting, type CompiledMbtFixtures } from "./fixtures.ts";

interface RawSlotModel {
  readonly size: number;
  readonly tag: number;
}

interface RawAllocState {
  readonly slots: readonly (RawSlotModel | undefined)[];
  readonly nextTag: number;
}

type RawAllocAction =
  | { readonly op: "alloc"; readonly slot: number; readonly size: number }
  | { readonly op: "free"; readonly slot: number }
  | { readonly op: "freeAll" };

interface RawWasmExports {
  readonly memory: { readonly buffer: ArrayBuffer };
  readonly triad_wasm_alloc: (size: number) => number;
  readonly triad_wasm_free: (ptr: number) => void;
}

interface RawWasmNamespace {
  readonly Module: new (bytes: Uint8Array) => object;
  readonly Instance: new (
    mod: object,
    imports: Record<string, Record<string, unknown>>,
  ) => { readonly exports: RawWasmExports };
}

const WasmNs = (globalThis as unknown as { readonly WebAssembly: RawWasmNamespace }).WebAssembly;

function patternByte(tag: number, idx: number): number {
  return (tag * 37 + idx * 13 + 7) & 0xff;
}

function makeRawAllocModel(
  numSlots: number,
  sizes: readonly number[],
): StateMachineModel<RawAllocState, RawAllocAction, "ok"> {
  return {
    name: `WasmAllocator(slots=${numSlots})`,
    init: () => ({ slots: Array.from({ length: numSlots }, () => undefined), nextTag: 1 }),
    stateKey: (s) => s.slots.map((x) => (x ? String(x.size) : "-")).join(","),
    actions(s) {
      const acts: RawAllocAction[] = [];
      let live = 0;
      for (let i = 0; i < numSlots; i++) {
        if (s.slots[i]) {
          live++;
          acts.push({ op: "free", slot: i });
        } else {
          for (const sz of sizes) {
            acts.push({ op: "alloc", slot: i, size: sz });
          }
        }
      }
      if (live >= 2) acts.push({ op: "freeAll" });
      return acts;
    },
    step(s, a) {
      if (a.op === "alloc") {
        const next = [...s.slots];
        next[a.slot] = { size: a.size, tag: s.nextTag };
        return { next: { slots: next, nextTag: s.nextTag + 1 }, outcome: "ok" };
      }
      if (a.op === "free") {
        const next = [...s.slots];
        next[a.slot] = undefined;
        return { next: { ...s, slots: next }, outcome: "ok" };
      }
      return {
        next: { ...s, slots: Array.from({ length: numSlots }, () => undefined) },
        outcome: "ok",
      };
    },
    invariants: [
      {
        name: "validSizes",
        check: (s) => s.slots.every((x) => x === undefined || x.size >= 0),
      },
    ],
    formatAction: (a) =>
      a.op === "alloc" ? `alloc(slot=${a.slot}, size=${a.size})` : a.op === "free" ? `free(slot=${a.slot})` : "freeAll()",
  };
}

function makeRawWasmAllocTarget(
  wasmMod: object,
  numSlots: number,
  onRetract?: () => void,
): MbtTarget<RawAllocState, RawAllocAction, "ok"> {
  const inst = new WasmNs.Instance(wasmMod, {
    env: { triad_fmod: (a: number, b: number) => a % b },
  });
  const exp = inst.exports;
  const live: ({ readonly ptr: number; readonly size: number; readonly tag: number } | undefined)[] =
    Array.from({ length: numSlots }, () => undefined);
  // Measure baseline initial heap pointer once via alloc(16)+free.
  const basePtr = exp.triad_wasm_alloc(16) >>> 0;
  exp.triad_wasm_free(basePtr);
  let nextTag = 1;

  return {
    name: "WasmSegregatedAllocator",
    exec(a) {
      if (a.op === "alloc") {
        const ptr = exp.triad_wasm_alloc(a.size) >>> 0;
        const tag = nextTag++;
        if (ptr === 0) throw new Error(`unexpected NULL from triad_wasm_alloc(${a.size})`);
        const u8 = new Uint8Array(exp.memory.buffer);
        for (let i = 0; i < a.size; i++) u8[ptr + i] = patternByte(tag, i);
        live[a.slot] = { ptr, size: a.size, tag };
        return "ok";
      }
      if (a.op === "free") {
        const cur = live[a.slot]!;
        exp.triad_wasm_free(cur.ptr);
        live[a.slot] = undefined;
        return "ok";
      }
      for (let i = 0; i < numSlots; i++) {
        const cur = live[i];
        if (cur) {
          exp.triad_wasm_free(cur.ptr);
          live[i] = undefined;
        }
      }
      return "ok";
    },
    checkInvariants(s) {
      const u8 = new Uint8Array(exp.memory.buffer);
      const blocks: { readonly slot: number; readonly ptr: number; readonly size: number; readonly tag: number }[] = [];
      for (let i = 0; i < numSlots; i++) {
        const ms = s.slots[i];
        const ls = live[i];
        if ((ms === undefined) !== (ls === undefined)) {
          return `slot ${i} occupancy mismatch`;
        }
        if (!ms || !ls) continue;
        if (ls.ptr === 0 || ls.ptr % 16 !== 0) {
          return `slot ${i} misaligned or null ptr=0x${ls.ptr.toString(16)}`;
        }
        if (ls.ptr + ls.size > u8.byteLength) {
          return `slot ${i} out of linear memory bounds (${ls.ptr}+${ls.size} > ${u8.byteLength})`;
        }
        for (let b = 0; b < ls.size; b++) {
          const want = patternByte(ls.tag, b);
          if (u8[ls.ptr + b] !== want) {
            return `slot ${i} memory corruption at byte ${b}: got ${u8[ls.ptr + b]}, expected ${want}`;
          }
        }
        blocks.push({ slot: i, ptr: ls.ptr, size: ls.size, tag: ls.tag });
      }

      // Disjointness of all live blocks INCLUDING each block's 16-byte `triad_blk` header and 16B-aligned payload!
      for (let i = 0; i < blocks.length; i++) {
        const a = blocks[i]!;
        const alignedA = a.size === 0 ? 16 : (a.size + 15) & ~15;
        const startA = a.ptr - 16;
        const endA = a.ptr + alignedA;
        for (let j = i + 1; j < blocks.length; j++) {
          const b = blocks[j]!;
          const alignedB = b.size === 0 ? 16 : (b.size + 15) & ~15;
          const startB = b.ptr - 16;
          const endB = b.ptr + alignedB;
          if (startA < endB && startB < endA) {
            return `overlapping live blocks (incl. 16B header): slot ${a.slot}[${startA},${endA}) & slot ${b.slot}[${startB},${endB})`;
          }
        }
      }

      // Reclamation invariant: once all blocks are freed, full coalescing + tail retraction MUST
      // return the heap cursor back to `basePtr`!
      if (blocks.length === 0) {
        const probe = exp.triad_wasm_alloc(16) >>> 0;
        exp.triad_wasm_free(probe);
        if (probe !== basePtr) {
          return `heap did not retract after freeing all blocks: probe=0x${probe.toString(16)}, expected base=0x${basePtr.toString(16)}`;
        }
        onRetract?.();
      }
      return undefined;
    },
    dispose(clean) {
      for (let i = 0; i < numSlots; i++) {
        const cur = live[i];
        if (cur) {
          exp.triad_wasm_free(cur.ptr);
          live[i] = undefined;
        }
      }
      if (clean) {
        const probe = exp.triad_wasm_alloc(16) >>> 0;
        exp.triad_wasm_free(probe);
        if (probe !== basePtr) {
          throw new Error(`teardown heap leak: probe=0x${probe.toString(16)} !== base=0x${basePtr.toString(16)}`);
        }
      }
    },
  };
}

export function registerWasmAllocatorSuite(getFixtures: () => CompiledMbtFixtures): void {
  describe("Suite 4: Freestanding Wasm 32-bin coalescing allocator state machine", () => {
    test("exhaustive BFS + seeded random MBT + direct lim=16u bin-7 overflow witness: alignment, 16B-header non-overlap, byte integrity, split/coalesce, and exact tail retraction", () => {
      const fixtures = getFixtures();
      const wasmMod = new WasmNs.Module(fixtures.wasmBytes);
      let retracts = 0;

      // Exhaustive BFS over 4 slots spanning 0-byte, exact bin (16B), and segregated bin (160B):
      // exercises every forward/backward/both-sides coalesce, block split, and tail-retraction order!
      const bfsStats = runExhaustiveMbt(
        makeRawAllocModel(4, [0, 16, 160]),
        () => [makeRawWasmAllocTarget(wasmMod, 4, () => retracts++)],
        { maxDepth: 5, maxStates: 160, coverEdges: true, maxReplayTraces: 320 },
      );
      expect(bfsStats.leavesTruncated).toBe(false);
      expect(bfsStats.statesExplored).toBeGreaterThanOrEqual(80);
      expect(bfsStats.transitionsExplored).toBeGreaterThanOrEqual(500);

      // Deep seeded random walks across 10 slots and 13 sizes spanning exact bins (0..112B) & power-of-2 bins (128..2048B)
      const randStats = runRandomMbt(
        makeRawAllocModel(10, [0, 1, 16, 32, 48, 80, 112, 128, 176, 240, 256, 512, 2048]),
        () => [makeRawWasmAllocTarget(wasmMod, 10, () => retracts++)],
        {
          seeds: Array.from({ length: 30 }, (_, i) => 4001 + i),
          steps: 60,
        },
      );
      expect(randStats.totalSteps).toBe(30 * 60);

      // Direct instrumented witness for `triad_malloc`'s 16-block scan cap (`lim = 16u`) in non-exact bin 7 (128..240B):
      //   Case 1: 20 non-adjacent free 128B blocks in bin 7 + 1 free 256B block in bin 8 -> alloc(240) exhausts
      //           `lim = 16u` in bin 7 and MUST fall back to bin 8 (returning the exact 256B block pointer!).
      //   Case 2: 18 free 128B blocks ahead of 1 free 240B block in bin 7 (position #19 > lim=16) with bin 8 empty ->
      //           alloc(240) stops at lim=16 and grows cleanly from heap without corrupting any pinned block!
      {
        const inst = new WasmNs.Instance(wasmMod, {
          env: { triad_fmod: (a: number, b: number) => a % b },
        });
        const exp = inst.exports;
        const basePtr = exp.triad_wasm_alloc(16) >>> 0;
        exp.triad_wasm_free(basePtr);

        // Case 1: 20 non-adjacent 128B blocks separated by 16B pins, plus one 256B block pinned by a trailing 16B block.
        const holes: number[] = [];
        const pins: { readonly ptr: number; readonly tag: number }[] = [];
        let tag = 1;
        for (let i = 0; i < 20; i++) {
          const h = exp.triad_wasm_alloc(128) >>> 0;
          const p = exp.triad_wasm_alloc(16) >>> 0;
          const u8 = new Uint8Array(exp.memory.buffer);
          const t = tag++;
          for (let b = 0; b < 16; b++) u8[p + b] = patternByte(t, b);
          holes.push(h);
          pins.push({ ptr: p, tag: t });
        }
        const blk256 = exp.triad_wasm_alloc(256) >>> 0;
        const tailPin = exp.triad_wasm_alloc(16) >>> 0;
        {
          const u8 = new Uint8Array(exp.memory.buffer);
          const t = tag++;
          for (let b = 0; b < 16; b++) u8[tailPin + b] = patternByte(t, b);
          pins.push({ ptr: tailPin, tag: t });
        }
        // Free all 20 128B blocks (entering bin 7 LIFO) and the 256B block (entering bin 8).
        for (const h of holes) exp.triad_wasm_free(h);
        exp.triad_wasm_free(blk256);

        // Inspect raw Wasm triad_blk headers { uint32_t size; uint32_t free; ... } to prove 20 free bin-7 blocks exist!
        const u32 = new Uint32Array(exp.memory.buffer);
        let freeBin7Count = 0;
        for (const h of holes) {
          const sz = u32[(h - 16) >>> 2]!;
          const isFree = u32[(h - 12) >>> 2]!;
          if (sz === 128 && isFree === 1) freeBin7Count++;
        }
        expect(freeBin7Count).toBe(20);
        expect(u32[(blk256 - 16) >>> 2]).toBe(256);
        expect(u32[(blk256 - 12) >>> 2]).toBe(1);

        // Request 240B (bin 7): MUST exhaust lim=16u and reuse blk256 from bin 8!
        const fallbackPtr = exp.triad_wasm_alloc(240) >>> 0;
        expect(fallbackPtr).toBe(blk256);

        // Case 2: Place one 240B free block in bin 7, then push 18 smaller 128B free blocks in front of it (LIFO).
        // Now bin 7 head has 18 blocks of 128B before the 240B block (at depth 19 > lim=16) and bin 8 is empty!
        const deep240 = exp.triad_wasm_alloc(240) >>> 0;
        const deepPin = exp.triad_wasm_alloc(16) >>> 0;
        {
          const u8 = new Uint8Array(exp.memory.buffer);
          const t = tag++;
          for (let b = 0; b < 16; b++) u8[deepPin + b] = patternByte(t, b);
          pins.push({ ptr: deepPin, tag: t });
        }
        const front128: number[] = [];
        for (let i = 0; i < 18; i++) {
          front128.push(exp.triad_wasm_alloc(128) >>> 0);
          const p = exp.triad_wasm_alloc(16) >>> 0;
          const u8 = new Uint8Array(exp.memory.buffer);
          const t = tag++;
          for (let b = 0; b < 16; b++) u8[p + b] = patternByte(t, b);
          pins.push({ ptr: p, tag: t });
        }
        exp.triad_wasm_free(deep240); // pushed first -> deepest in bin 7
        for (const f of front128) exp.triad_wasm_free(f); // pushed after -> 18 blocks ahead of deep240!
        const pastCapPtr = exp.triad_wasm_alloc(240) >>> 0;
        expect(pastCapPtr).not.toBe(0);
        expect(pastCapPtr).not.toBe(deep240); // proves lim=16u stopped before reaching depth 19!
        expect(pastCapPtr % 16).toBe(0);

        // Verify every pinned block kept its exact bytes, free everything, and assert exact tail retraction to basePtr!
        const finalU8 = new Uint8Array(exp.memory.buffer);
        for (const pin of pins) {
          for (let b = 0; b < 16; b++) {
            expect(finalU8[pin.ptr + b]).toBe(patternByte(pin.tag, b));
          }
        }
        exp.triad_wasm_free(fallbackPtr);
        exp.triad_wasm_free(pastCapPtr);
        for (const pin of pins) exp.triad_wasm_free(pin.ptr);
        const probe = exp.triad_wasm_alloc(16) >>> 0;
        exp.triad_wasm_free(probe);
        expect(probe).toBe(basePtr);
        retracts++;
      }

      expect(retracts).toBeGreaterThan(20);
    });

    test("exhaustive BFS + seeded random MBT: interleaved Vec<u8> growth (in-place + relocating triad_realloc) across C and Wasm", () => {
      const fixtures = getFixtures();
      interface ReallocState {
        readonly vecs: readonly (readonly number[] | undefined)[];
        readonly initCaps: readonly (number | undefined)[];
        readonly seq: number;
      }
      type ReallocAction =
        | { readonly op: "create"; readonly slot: number; readonly cap: number }
        | { readonly op: "pushBatch"; readonly slot: number; readonly count: number }
        | { readonly op: "clear"; readonly slot: number }
        | { readonly op: "dispose"; readonly slot: number };

      const numSlots = 4;
      const makeReallocModel = (
        mode: "bfs" | "random",
      ): StateMachineModel<ReallocState, ReallocAction, Outcome<number | undefined>> => ({
        name: `VecReallocInterleaved(${mode})`,
        init: () => ({
          vecs: [undefined, undefined, undefined, undefined],
          initCaps: [undefined, undefined, undefined, undefined],
          seq: 1,
        }),
        stateKey: (s) => s.vecs.map((v) => (v ? String(v.length) : "-")).join(","),
        isActionEnabled: (s, a) => (a.op === "create" ? s.vecs[a.slot] === undefined : s.vecs[a.slot] !== undefined),
        actions(s) {
          const acts: ReallocAction[] = [];
          const slotsToUse = mode === "bfs" ? 2 : numSlots;
          for (let i = 0; i < slotsToUse; i++) {
            const v = s.vecs[i];
            if (!v) {
              acts.push({ op: "create", slot: i, cap: 0 });
              if (mode === "random" || i === 0) acts.push({ op: "create", slot: i, cap: 16 });
            } else {
              if (v.length < (mode === "bfs" ? 40 : 200)) {
                acts.push({ op: "pushBatch", slot: i, count: 5 });
                acts.push({ op: "pushBatch", slot: i, count: 33 });
              }
              acts.push({ op: "clear", slot: i });
              acts.push({ op: "dispose", slot: i });
            }
          }
          return acts;
        },
        step(s, a) {
          const next = [...s.vecs];
          const nextCaps = [...s.initCaps];
          if (a.op === "create") {
            next[a.slot] = [];
            nextCaps[a.slot] = a.cap;
            return { next: { ...s, vecs: next, initCaps: nextCaps }, outcome: ok(0) };
          }
          if (a.op === "pushBatch") {
            const cur = [...s.vecs[a.slot]!];
            let seq = s.seq;
            for (let k = 0; k < a.count; k++) cur.push((seq++ * 29 + a.slot * 7) & 0xff);
            next[a.slot] = cur;
            return { next: { vecs: next, initCaps: nextCaps, seq }, outcome: ok(cur.length) };
          }
          if (a.op === "clear") {
            next[a.slot] = [];
            return { next: { ...s, vecs: next }, outcome: ok(0) };
          }
          next[a.slot] = undefined;
          nextCaps[a.slot] = undefined;
          return { next: { ...s, vecs: next, initCaps: nextCaps }, outcome: ok(undefined) };
        },
        invariants: [{ name: "slotCountFixed", check: (s) => s.vecs.length === numSlots }],
      });

      const witnesses = { inPlaceGrowth: 0, relocatingGrowth: 0 };
      const makeTarget = (
        name: string,
        addon: NativeAddon,
      ): MbtTarget<ReallocState, ReallocAction, Outcome<number | undefined>> => {
        const inst = addon.createInstance({ trap });
        const alloc = createHostAlloc();
        const vecs: (Vec<number> | undefined)[] = [undefined, undefined, undefined, undefined];
        let seq = 1;
        return {
          name,
          exec(a) {
            if (a.op === "create") {
              return captureOutcome(() => {
                vecs[a.slot] = inst.makeByteVec!(alloc, a.cap) as Vec<number>;
                return vecs[a.slot]!.length;
              });
            }
            const v = vecs[a.slot]!;
            if (a.op === "pushBatch") {
              return captureOutcome(() => {
                for (let k = 0; k < a.count; k++) v.push((seq++ * 29 + a.slot * 7) & 0xff);
                return v.length;
              });
            }
            if (a.op === "clear") {
              return captureOutcome(() => {
                v.clear();
                return v.length;
              });
            }
            return captureOutcome(() => {
              v.dispose();
              vecs[a.slot] = undefined;
              return undefined;
            });
          },
          checkInvariants(s) {
            const liveCount = s.vecs.filter((v) => v !== undefined).length;
            const allocErr = checkAllocAccounting(inst, liveCount);
            if (allocErr) return allocErr;
            for (let i = 0; i < numSlots; i++) {
              const mv = s.vecs[i];
              const cv = vecs[i];
              if (!mv || !cv) continue;
              // cap=0 allocates init_cap=4 inside a 16B Wasm block: growing 4->8->16 exercises in-place triad_realloc (b->size >= n)!
              if (s.initCaps[i] === 0 && mv.length >= 5 && mv.length <= 16) witnesses.inPlaceGrowth++;
              if (mv.length >= 64) witnesses.relocatingGrowth++;
              if (cv.length !== mv.length) return `slot ${i} len=${cv.length}, expected ${mv.length}`;
              for (let k = 0; k < mv.length; k++) {
                if (cv.get(k) !== mv[k]) return `slot ${i}[${k}]=${cv.get(k)}, expected ${mv[k]}`;
              }
            }
            return undefined;
          },
          dispose(clean) {
            for (let i = 0; i < numSlots; i++) {
              vecs[i]?.dispose();
              vecs[i] = undefined;
            }
            if (clean) {
              const err = checkAllocAccounting(inst, 0);
              if (err) throw new Error(`teardown leak on ${name}: ${err}`);
            }
          },
        };
      };

      const bfsStats = runExhaustiveMbt(
        makeReallocModel("bfs"),
        () => [
          makeTarget("C(Node-API)", fixtures.cAddon),
          makeTarget("Wasm", fixtures.wasmAddon),
        ],
        { maxDepth: 5, maxStates: 100, coverEdges: true, maxReplayTraces: 220 },
      );
      expect(bfsStats.leavesTruncated).toBe(false);
      expect(bfsStats.statesExplored).toBeGreaterThanOrEqual(50);

      const stats = runRandomMbt(
        makeReallocModel("random"),
        () => [
          makeTarget("C(Node-API)", fixtures.cAddon),
          makeTarget("Wasm", fixtures.wasmAddon),
        ],
        {
          seeds: Array.from({ length: 15 }, (_, i) => 5001 + i),
          steps: 35,
        },
      );
      expect(stats.totalSteps).toBe(15 * 35);
      expect(witnesses.inPlaceGrowth).toBeGreaterThan(0);
      expect(witnesses.relocatingGrowth).toBeGreaterThan(0);
    });
  });
}
