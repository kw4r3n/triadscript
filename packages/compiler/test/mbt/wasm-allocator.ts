// Suite 4: Freestanding Wasm 32-Bin Segregated Free-List Coalescing Allocator & triad_realloc
import { trap, type Vec } from "@kw4r3n/triad-core";
import { createHostAlloc } from "@kw4r3n/triad-core/internal";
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
import { checkAllocAccounting, type CompiledMbtFixtures, type VitestApi } from "./fixtures.ts";

interface RawSlotModel {
  readonly size: number;
  readonly req: number;
  readonly tag: number;
}

interface PhysBlockModel {
  readonly id: number;
  readonly req: number;
  readonly free: boolean;
  readonly slot: number | undefined;
}

interface RawAllocState {
  readonly slots: readonly (RawSlotModel | undefined)[];
  readonly blocks: readonly PhysBlockModel[];
  readonly freeBins: readonly (readonly number[])[];
  readonly nextBlockId: number;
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

interface AllocatorWitnesses {
  reuse: number;
  split: number;
  forwardCoalesce: number;
  backwardCoalesce: number;
  bothSidesCoalesce: number;
  retracts: number;
  memoryGrown: number;
}

const WasmNs = (globalThis as unknown as { readonly WebAssembly: RawWasmNamespace }).WebAssembly;

const RAW_WASM_ENV_IMPORTS = {
  env: {
    triad_fmod: (a: number, b: number): number => a % b,
    triad_ring_create: (): number => 0,
    triad_ring_push: (): number => 0,
    triad_ring_pop: (): number => 0,
    triad_ring_drop: (): void => {},
  },
};

function patternByte(tag: number, idx: number): number {
  return (tag * 37 + idx * 13 + 7) & 0xff;
}

function alignReq(size: number): number {
  return size === 0 ? 16 : (size + 15) & ~15;
}

function binOf(req: number): number {
  return req <= 112 ? (req >> 4) - 1 : 31 - Math.clz32(req);
}

function emptyBins(): (readonly number[])[] {
  return Array.from({ length: 32 }, () => []);
}

function binAdd(bins: number[][], req: number, id: number): void {
  const k = binOf(req);
  bins[k] = [id, ...bins[k]!];
}

function binDel(bins: number[][], req: number, id: number): void {
  const k = binOf(req);
  bins[k] = bins[k]!.filter((x) => x !== id);
}

function modelAllocBlock(
  blocksIn: readonly PhysBlockModel[],
  binsIn: readonly (readonly number[])[],
  nextBlockId: number,
  slot: number,
  req: number,
): { readonly blocks: readonly PhysBlockModel[]; readonly freeBins: readonly (readonly number[])[]; readonly nextBlockId: number } {
  const blocks = [...blocksIn];
  const bins = binsIn.map((b) => [...b]);
  const k = binOf(req);
  let chosenId: number | undefined;
  const binK = bins[k]!;
  if (binK.length > 0) {
    if (k < 7) {
      chosenId = binK[0];
    } else {
      const lim = Math.min(16, binK.length);
      for (let i = 0; i < lim; i++) {
        const id = binK[i]!;
        const blk = blocks.find((b) => b.id === id)!;
        if (blk.req >= req) {
          chosenId = id;
          break;
        }
      }
    }
  }
  if (chosenId === undefined) {
    for (let hi = k + 1; hi < 32; hi++) {
      if (bins[hi]!.length > 0) {
        chosenId = bins[hi]![0];
        break;
      }
    }
  }

  let nid = nextBlockId;
  if (chosenId !== undefined) {
    const idx = blocks.findIndex((b) => b.id === chosenId);
    const b = blocks[idx]!;
    binDel(bins, b.req, b.id);
    if (b.req - req >= 32) {
      const remReq = b.req - req - 16;
      const remId = nid++;
      blocks.splice(
        idx,
        1,
        { id: b.id, req, free: false, slot },
        { id: remId, req: remReq, free: true, slot: undefined },
      );
      binAdd(bins, remReq, remId);
    } else {
      blocks[idx] = { id: b.id, req: b.req, free: false, slot };
    }
  } else {
    blocks.push({ id: nid++, req, free: false, slot });
  }
  return { blocks, freeBins: bins, nextBlockId: nid };
}

function modelFreeBlock(
  blocksIn: readonly PhysBlockModel[],
  binsIn: readonly (readonly number[])[],
  slot: number,
): { readonly blocks: readonly PhysBlockModel[]; readonly freeBins: readonly (readonly number[])[] } {
  const blocks = [...blocksIn];
  const bins = binsIn.map((b) => [...b]);
  let idx = blocks.findIndex((b) => !b.free && b.slot === slot);
  if (idx < 0) return { blocks, freeBins: bins };
  let cur: PhysBlockModel = { id: blocks[idx]!.id, req: blocks[idx]!.req, free: true, slot: undefined };
  blocks[idx] = cur;

  while (idx + 1 < blocks.length && blocks[idx + 1]!.free) {
    const nx = blocks[idx + 1]!;
    binDel(bins, nx.req, nx.id);
    cur = { id: cur.id, req: cur.req + 16 + nx.req, free: true, slot: undefined };
    blocks.splice(idx, 2, cur);
  }
  while (idx > 0 && blocks[idx - 1]!.free) {
    const pv = blocks[idx - 1]!;
    binDel(bins, pv.req, pv.id);
    cur = { id: pv.id, req: pv.req + 16 + cur.req, free: true, slot: undefined };
    blocks.splice(idx - 1, 2, cur);
    idx--;
  }
  if (idx === blocks.length - 1) {
    blocks.pop();
  } else {
    binAdd(bins, cur.req, cur.id);
  }
  return { blocks, freeBins: bins };
}

export function makeRawAllocModel(
  numSlots: number,
  sizes: readonly number[],
  mode: "bfs" | "random",
): StateMachineModel<RawAllocState, RawAllocAction, "ok"> {
  return {
    name: `WasmAllocator(slots=${numSlots},${mode})`,
    init: () => ({
      slots: Array.from({ length: numSlots }, () => undefined),
      blocks: [],
      freeBins: emptyBins(),
      nextBlockId: 1,
      nextTag: 1,
    }),
    stateKey: (s) =>
      s.blocks.length === 0
        ? "EMPTY"
        : s.blocks.map((b) => `${b.free ? "F" : "L"}${b.req}`).join(","),
    isActionEnabled: (s, a) => {
      if (a.op === "alloc") return s.slots[a.slot] === undefined;
      if (a.op === "free") return s.slots[a.slot] !== undefined;
      return s.slots.some((x) => x !== undefined);
    },
    actions(s) {
      const acts: RawAllocAction[] = [];
      let live = 0;
      const firstEmpty = s.slots.indexOf(undefined);
      for (let i = 0; i < numSlots; i++) {
        if (s.slots[i]) {
          live++;
          acts.push({ op: "free", slot: i });
        } else if (mode === "random" || i === firstEmpty) {
          // In BFS, allocating into the lowest empty slot removes symmetric slot-index permutations
          // so BFS reaches depth 7 (split, forward/backward/both-sides coalesce, and tail retraction).
          for (const sz of sizes) {
            acts.push({ op: "alloc", slot: i, size: sz });
          }
          if (mode === "bfs" && s.blocks.length === 0) {
            acts.push({ op: "alloc", slot: i, size: 0 });
          }
        }
      }
      if (live >= 2 && (mode === "random" || live === numSlots)) acts.push({ op: "freeAll" });
      return acts;
    },
    step(s, a) {
      if (a.op === "alloc") {
        const req = alignReq(a.size);
        const nextSlots = [...s.slots];
        nextSlots[a.slot] = { size: a.size, req, tag: s.nextTag };
        const res = modelAllocBlock(s.blocks, s.freeBins, s.nextBlockId, a.slot, req);
        return {
          next: {
            slots: nextSlots,
            blocks: res.blocks,
            freeBins: res.freeBins,
            nextBlockId: res.nextBlockId,
            nextTag: s.nextTag + 1,
          },
          outcome: "ok",
        };
      }
      if (a.op === "free") {
        const nextSlots = [...s.slots];
        nextSlots[a.slot] = undefined;
        const res = modelFreeBlock(s.blocks, s.freeBins, a.slot);
        return {
          next: { ...s, slots: nextSlots, blocks: res.blocks, freeBins: res.freeBins },
          outcome: "ok",
        };
      }
      return {
        next: {
          ...s,
          slots: Array.from({ length: numSlots }, () => undefined),
          blocks: [],
          freeBins: emptyBins(),
        },
        outcome: "ok",
      };
    },
    invariants: [
      {
        name: "noAdjacentFreeBlocks",
        check: (s) => {
          for (let i = 1; i < s.blocks.length; i++) {
            if (s.blocks[i - 1]!.free && s.blocks[i]!.free) return false;
          }
          return true;
        },
      },
      {
        name: "tailNeverFree",
        check: (s) => s.blocks.length === 0 || !s.blocks[s.blocks.length - 1]!.free,
      },
      {
        name: "liveSlotsMatchBlocks",
        check: (s) => {
          const liveBlocks = s.blocks.filter((b) => !b.free);
          const liveSlots = s.slots.map((v, idx) => (v ? { idx, req: v.req } : undefined)).filter((x) => x !== undefined);
          if (liveBlocks.length !== liveSlots.length) return false;
          for (const ls of liveSlots) {
            const blk = liveBlocks.find((b) => b.slot === ls.idx);
            if (!blk || blk.req < ls.req) return false;
          }
          return true;
        },
      },
    ],
    formatAction: (a) =>
      a.op === "alloc" ? `alloc(slot=${a.slot}, size=${a.size})` : a.op === "free" ? `free(slot=${a.slot})` : "freeAll()",
  };
}

interface PhysicalBlkView {
  readonly hdr: number;
  readonly size: number;
  readonly free: number;
  readonly prev: number;
  readonly next: number;
}

function walkPhysicalBlocks(u32: Uint32Array, baseHdr: number, memBytes: number): PhysicalBlkView[] | string {
  const out: PhysicalBlkView[] = [];
  let cur = baseHdr;
  let prev = 0;
  let guard = 0;
  while (cur !== 0) {
    if (++guard > 4096) return "cycle or excessive length in triad_blk physical list";
    if (cur % 16 !== 0 || cur + 16 > memBytes) {
      return `corrupted triad_blk header ptr=0x${cur.toString(16)} (memBytes=${memBytes})`;
    }
    const size = u32[cur >>> 2]!;
    const free = u32[(cur + 4) >>> 2]!;
    const blkPrev = u32[(cur + 8) >>> 2]!;
    const blkNext = u32[(cur + 12) >>> 2]!;
    if (size < 16 || size % 16 !== 0) {
      return `invalid triad_blk size=${size} at 0x${cur.toString(16)}`;
    }
    if (free !== 0 && free !== 1) {
      return `invalid triad_blk free flag=${free} at 0x${cur.toString(16)}`;
    }
    if (blkPrev !== prev) {
      return `triad_blk prev mismatch at 0x${cur.toString(16)}: got 0x${blkPrev.toString(16)}, expected 0x${prev.toString(16)}`;
    }
    if (cur + 16 + size > memBytes) {
      return `triad_blk payload exceeds linear memory at 0x${cur.toString(16)} (size=${size})`;
    }
    if (blkNext !== 0 && blkNext !== cur + 16 + size) {
      return `non-contiguous triad_blk next at 0x${cur.toString(16)}: got 0x${blkNext.toString(16)}, expected 0x${(cur + 16 + size).toString(16)}`;
    }
    if (out.length > 0 && out[out.length - 1]!.free === 1 && free === 1) {
      return `adjacent free blocks not coalesced at 0x${out[out.length - 1]!.hdr.toString(16)} and 0x${cur.toString(16)}`;
    }
    out.push({ hdr: cur, size, free, prev: blkPrev, next: blkNext });
    prev = cur;
    cur = blkNext;
  }

  // Also validate the 32-bin segregated free-list (`triad_fnode` {fprev, fnext} at hdr+16) in Wasm linear memory:
  // every free block must link only to same-bin free blocks with symmetric back-pointers, <=1 head per bin, and no cycles.
  const freeByHdr = new Map<number, PhysicalBlkView>();
  for (const b of out) {
    if (b.free === 1) freeByHdr.set(b.hdr, b);
  }
  const headsPerBin = new Map<number, number[]>();
  for (const b of freeByHdr.values()) {
    const fprev = u32[(b.hdr + 16) >>> 2]!;
    const fnext = u32[(b.hdr + 20) >>> 2]!;
    const bin = binOf(b.size);
    if (fprev === b.hdr || fnext === b.hdr) {
      return `triad_fnode self-loop on free block 0x${b.hdr.toString(16)}`;
    }
    if (fprev === 0) {
      const hs = headsPerBin.get(bin) ?? [];
      hs.push(b.hdr);
      headsPerBin.set(bin, hs);
    } else {
      const pb = freeByHdr.get(fprev);
      if (!pb) return `triad_fnode fprev=0x${fprev.toString(16)} from 0x${b.hdr.toString(16)} is not a live free block`;
      if (binOf(pb.size) !== bin) {
        return `triad_fnode cross-bin fprev from 0x${b.hdr.toString(16)} (bin ${bin}) to 0x${fprev.toString(16)} (bin ${binOf(pb.size)})`;
      }
      if (u32[(fprev + 20) >>> 2]! !== b.hdr) {
        return `triad_fnode asymmetric fprev->fnext at 0x${b.hdr.toString(16)}`;
      }
    }
    if (fnext !== 0) {
      const nb = freeByHdr.get(fnext);
      if (!nb) return `triad_fnode fnext=0x${fnext.toString(16)} from 0x${b.hdr.toString(16)} is not a live free block`;
      if (binOf(nb.size) !== bin) {
        return `triad_fnode cross-bin fnext from 0x${b.hdr.toString(16)} (bin ${bin}) to 0x${fnext.toString(16)} (bin ${binOf(nb.size)})`;
      }
      if (u32[(fnext + 16) >>> 2]! !== b.hdr) {
        return `triad_fnode asymmetric fnext->fprev at 0x${b.hdr.toString(16)}`;
      }
    }
  }
  const visitedFree = new Set<number>();
  for (const [bin, heads] of headsPerBin) {
    if (heads.length !== 1) {
      return `bin ${bin} has ${heads.length} free-list heads (expected 1)`;
    }
    let node = heads[0]!;
    while (node !== 0) {
      if (visitedFree.has(node)) return `cycle detected in bin ${bin} free list at 0x${node.toString(16)}`;
      visitedFree.add(node);
      node = u32[(node + 20) >>> 2]!;
    }
  }
  if (visitedFree.size !== freeByHdr.size) {
    return `unreachable free block cycle: ${freeByHdr.size - visitedFree.size} free blocks not reachable from bin heads`;
  }

  return out;
}

function makeRawWasmAllocTarget(
  wasmMod: object,
  numSlots: number,
  w?: AllocatorWitnesses,
): MbtTarget<RawAllocState, RawAllocAction, "ok"> {
  const inst = new WasmNs.Instance(wasmMod, RAW_WASM_ENV_IMPORTS);
  const exp = inst.exports;
  const live: ({ readonly ptr: number; readonly size: number; readonly tag: number } | undefined)[] =
    Array.from({ length: numSlots }, () => undefined);
  // Measure baseline initial heap pointer once via alloc(16)+free.
  const basePtr = exp.triad_wasm_alloc(16) >>> 0;
  exp.triad_wasm_free(basePtr);
  const baseHdr = basePtr - 16;
  const initialMemBytes = exp.memory.buffer.byteLength;
  let nextTag = 1;
  let seenAlloc = false;

  return {
    name: "WasmSegregatedAllocator",
    exec(a) {
      if (a.op === "alloc") {
        // Snapshot free blocks before alloc so reuse and split are witnessed directly from Wasm headers.
        const prevFreeSizes = new Map<number, number>();
        if (live.some((x) => x !== undefined)) {
          const u32Before = new Uint32Array(exp.memory.buffer);
          const physBefore = walkPhysicalBlocks(u32Before, baseHdr, exp.memory.buffer.byteLength);
          if (Array.isArray(physBefore)) {
            for (const b of physBefore) {
              if (b.free === 1) prevFreeSizes.set(b.hdr, b.size);
            }
          }
        }
        const ptr = exp.triad_wasm_alloc(a.size) >>> 0;
        const tag = nextTag++;
        if (ptr === 0) throw new Error(`unexpected NULL from triad_wasm_alloc(${a.size})`);
        seenAlloc = true;
        if (w) {
          const hdr = ptr - 16;
          const prevSz = prevFreeSizes.get(hdr);
          if (prevSz !== undefined) {
            w.reuse++;
            const u32After = new Uint32Array(exp.memory.buffer);
            const newSz = u32After[hdr >>> 2]!;
            if (newSz < prevSz) w.split++;
          }
          if (exp.memory.buffer.byteLength > initialMemBytes) w.memoryGrown++;
        }
        const u8 = new Uint8Array(exp.memory.buffer);
        for (let i = 0; i < a.size; i++) u8[ptr + i] = patternByte(tag, i);
        live[a.slot] = { ptr, size: a.size, tag };
        return "ok";
      }
      if (a.op === "free") {
        const cur = live[a.slot]!;
        if (w) {
          const u32 = new Uint32Array(exp.memory.buffer);
          const hdr = cur.ptr - 16;
          const prevHdr = u32[(hdr + 8) >>> 2]!;
          const nextHdr = u32[(hdr + 12) >>> 2]!;
          const prevFree = prevHdr !== 0 && u32[(prevHdr + 4) >>> 2]! === 1;
          const nextFree = nextHdr !== 0 && u32[(nextHdr + 4) >>> 2]! === 1;
          if (prevFree && nextFree) w.bothSidesCoalesce++;
          else if (nextFree) w.forwardCoalesce++;
          else if (prevFree) w.backwardCoalesce++;
        }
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
      const u32 = new Uint32Array(exp.memory.buffer);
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
        const alignedA = alignReq(a.size);
        const startA = a.ptr - 16;
        const endA = a.ptr + alignedA;
        for (let j = i + 1; j < blocks.length; j++) {
          const b = blocks[j]!;
          const alignedB = alignReq(b.size);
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
        // Only witness real retraction after at least one allocation occurred (no step-0 false positive!).
        if (seenAlloc) {
          w && (w.retracts += 1);
          seenAlloc = false;
        }
        return undefined;
      }

      // Walk the full physical triad_blk doubly-linked list in Wasm linear memory:
      // verifies prev/next integrity, contiguity, zero adjacent free blocks, non-free tail,
      // exact live-pointer match, AND parity with the model's physical block sequence!
      const phys = walkPhysicalBlocks(u32, baseHdr, u8.byteLength);
      if (typeof phys === "string") return phys;
      if (phys.length === 0) return "non-empty live set produced empty physical block list";
      if (phys[phys.length - 1]!.free !== 0) {
        return `tail triad_blk at 0x${phys[phys.length - 1]!.hdr.toString(16)} is free (failed tail retraction)`;
      }
      const livePtrs = new Set(blocks.map((b) => b.ptr));
      const physLivePtrs = new Set(phys.filter((b) => b.free === 0).map((b) => b.hdr + 16));
      if (physLivePtrs.size !== livePtrs.size || [...livePtrs].some((p) => !physLivePtrs.has(p))) {
        return `physical live block set (${physLivePtrs.size}) diverged from tracked live slots (${livePtrs.size})`;
      }
      if (phys.length !== s.blocks.length) {
        return `physical block count=${phys.length} diverged from model blocks=${s.blocks.length}`;
      }
      for (let i = 0; i < phys.length; i++) {
        const p = phys[i]!;
        const m = s.blocks[i]!;
        if (p.size !== m.req || (p.free === 1) !== m.free) {
          return `physical block[${i}]={size:${p.size},free:${p.free}} diverged from model={req:${m.req},free:${m.free}}`;
        }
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

export function registerWasmAllocatorSuite(
  getFixtures: () => CompiledMbtFixtures,
  vt: VitestApi,
): void {
  const { describe, expect, test } = vt;
  describe("Suite 4: Freestanding Wasm 32-bin coalescing allocator state machine", () => {
    test("exhaustive BFS + seeded random MBT + direct lim=16u bin-7 overflow witness: alignment, 16B-header non-overlap, physical triad_blk invariants, split/coalesce, memory.grow, and exact tail retraction", () => {
      const fixtures = getFixtures();
      const wasmMod = new WasmNs.Module(fixtures.wasmBytes);
      const makeWitness = (): AllocatorWitnesses => ({
        reuse: 0,
        split: 0,
        forwardCoalesce: 0,
        backwardCoalesce: 0,
        bothSidesCoalesce: 0,
        retracts: 0,
        memoryGrown: 0,
      });

      // Exhaustive BFS over 4 slots with physical-layout stateKey & lowest-empty-slot symmetry reduction:
      // reaches reuse, split, forward/backward/both-sides coalesce, and tail retraction in BFS itself!
      const bfsW = makeWitness();
      const bfsStats = runExhaustiveMbt(
        makeRawAllocModel(4, [16, 160], "bfs"),
        () => [makeRawWasmAllocTarget(wasmMod, 4, bfsW)],
        { maxDepth: 7, maxStates: 240, coverEdges: true, maxReplayTraces: 900 },
      );
      expect(bfsStats.leavesTruncated).toBe(false);
      expect(bfsStats.statesExplored).toBeGreaterThanOrEqual(80);
      expect(bfsStats.transitionsExplored).toBeGreaterThanOrEqual(500);
      expect(bfsStats.transitionsReplayed / bfsStats.transitionsExplored).toBeGreaterThanOrEqual(0.85);
      expect(bfsW.reuse).toBeGreaterThan(0);
      expect(bfsW.split).toBeGreaterThan(0);
      expect(bfsW.forwardCoalesce).toBeGreaterThan(0);
      expect(bfsW.backwardCoalesce).toBeGreaterThan(0);
      expect(bfsW.bothSidesCoalesce).toBeGreaterThan(0);
      expect(bfsW.retracts).toBeGreaterThan(0);

      // Deep seeded random walks across 10 slots and 14 sizes spanning exact bins (0..112B),
      // power-of-2 bins (128..2048B), and 32 KiB allocations crossing Wasm memory.grow!
      const randW = makeWitness();
      const randStats = runRandomMbt(
        makeRawAllocModel(10, [0, 1, 16, 32, 48, 80, 112, 128, 176, 240, 256, 512, 2048, 32768], "random"),
        () => [makeRawWasmAllocTarget(wasmMod, 10, randW)],
        {
          seeds: Array.from({ length: 24 }, (_, i) => 4001 + i),
          steps: 55,
        },
      );
      expect(randStats.totalSteps).toBe(24 * 55);
      expect(randW.reuse).toBeGreaterThan(0);
      expect(randW.split).toBeGreaterThan(0);
      expect(randW.forwardCoalesce).toBeGreaterThan(0);
      expect(randW.backwardCoalesce).toBeGreaterThan(0);
      expect(randW.bothSidesCoalesce).toBeGreaterThan(0);
      expect(randW.retracts).toBeGreaterThan(0);
      expect(randW.memoryGrown).toBeGreaterThan(0);

      // Direct two-sided boundary witness for `triad_malloc`'s 16-block scan cap (`lim = 16u`) in non-exact bin 7 (128..240B):
      //   Case 1 (exact hit at #16): 15 free 128B blocks ahead of 1 free 240B block (`hit240`) in bin 7 + 1 free 256B block
      //           in bin 8 -> alloc(240) scans 16 nodes, MUST reuse `hit240` (and leave `blk256` free in bin 8).
      //   Case 2 (exact miss at #17): 16 free 128B blocks ahead of 1 free 240B block (`deep240`) in bin 7 + 1 free 256B block
      //           in bin 8 -> alloc(240) stops at lim=16, MUST skip `deep240` and fall back to `blk256`; a second alloc(240)
      //           with bin 8 empty MUST also skip `deep240` and grow cleanly from heap without corrupting any pinned block!
      {
        const inst = new WasmNs.Instance(wasmMod, RAW_WASM_ENV_IMPORTS);
        const exp = inst.exports;
        const basePtr = exp.triad_wasm_alloc(16) >>> 0;
        exp.triad_wasm_free(basePtr);

        let tag = 1;
        const allocPin = (pins: { readonly ptr: number; readonly tag: number }[]): void => {
          const p = exp.triad_wasm_alloc(16) >>> 0;
          const u8 = new Uint8Array(exp.memory.buffer);
          const t = tag++;
          for (let b = 0; b < 16; b++) u8[p + b] = patternByte(t, b);
          pins.push({ ptr: p, tag: t });
        };
        const assertPinsIntact = (pins: readonly { readonly ptr: number; readonly tag: number }[]): void => {
          const u8 = new Uint8Array(exp.memory.buffer);
          for (const pin of pins) {
            for (let b = 0; b < 16; b++) {
              expect(u8[pin.ptr + b]).toBe(patternByte(pin.tag, b));
            }
          }
        };

        // Case 1: 15 free 128B blocks ahead of `hit240` (position #16 === lim=16u) + `blk256` in bin 8.
        {
          const pins: { readonly ptr: number; readonly tag: number }[] = [];
          const hit240 = exp.triad_wasm_alloc(240) >>> 0;
          allocPin(pins);
          const front15: number[] = [];
          for (let i = 0; i < 15; i++) {
            front15.push(exp.triad_wasm_alloc(128) >>> 0);
            allocPin(pins);
          }
          const blk256 = exp.triad_wasm_alloc(256) >>> 0;
          allocPin(pins);

          // Free hit240 first, then 15x 128B (LIFO head push puts hit240 at 1-based index #16 in bin 7).
          exp.triad_wasm_free(hit240);
          for (const h of front15) exp.triad_wasm_free(h);
          exp.triad_wasm_free(blk256);

          const u32 = new Uint32Array(exp.memory.buffer);
          expect(front15.filter((h) => u32[(h - 16) >>> 2] === 128 && u32[(h - 12) >>> 2] === 1)).toHaveLength(15);
          expect(u32[(hit240 - 16) >>> 2]).toBe(240);
          expect(u32[(hit240 - 12) >>> 2]).toBe(1);
          expect(u32[(blk256 - 16) >>> 2]).toBe(256);
          expect(u32[(blk256 - 12) >>> 2]).toBe(1);

          const hitPtr = exp.triad_wasm_alloc(240) >>> 0;
          expect(hitPtr).toBe(hit240);
          const u32Hit = new Uint32Array(exp.memory.buffer);
          expect(u32Hit[(hitPtr - 12) >>> 2]).toBe(0);
          expect(u32Hit[(blk256 - 12) >>> 2]).toBe(1); // bin 8 untouched!
          new Uint8Array(exp.memory.buffer, hitPtr, 240).fill(0x5a);

          assertPinsIntact(pins);
          exp.triad_wasm_free(hitPtr);
          for (const pin of pins) exp.triad_wasm_free(pin.ptr);
          const probe = exp.triad_wasm_alloc(16) >>> 0;
          exp.triad_wasm_free(probe);
          expect(probe).toBe(basePtr);
        }

        // Case 2: 16 free 128B blocks ahead of `deep240` (position #17 > lim=16u) + `blk256` in bin 8.
        {
          const pins: { readonly ptr: number; readonly tag: number }[] = [];
          const deep240 = exp.triad_wasm_alloc(240) >>> 0;
          allocPin(pins);
          const front16: number[] = [];
          for (let i = 0; i < 16; i++) {
            front16.push(exp.triad_wasm_alloc(128) >>> 0);
            allocPin(pins);
          }
          const blk256 = exp.triad_wasm_alloc(256) >>> 0;
          allocPin(pins);

          // Free deep240 first, then 16x 128B (LIFO puts deep240 at 1-based index #17, just past lim=16u).
          exp.triad_wasm_free(deep240);
          for (const h of front16) exp.triad_wasm_free(h);
          exp.triad_wasm_free(blk256);

          const u32 = new Uint32Array(exp.memory.buffer);
          expect(front16.filter((h) => u32[(h - 16) >>> 2] === 128 && u32[(h - 12) >>> 2] === 1)).toHaveLength(16);
          expect(u32[(deep240 - 16) >>> 2]).toBe(240);
          expect(u32[(deep240 - 12) >>> 2]).toBe(1);
          expect(u32[(blk256 - 16) >>> 2]).toBe(256);
          expect(u32[(blk256 - 12) >>> 2]).toBe(1);

          // With blk256 in bin 8, lim=16 stops before deep240 and falls back to blk256.
          const fallbackPtr = exp.triad_wasm_alloc(240) >>> 0;
          expect(fallbackPtr).not.toBe(deep240);
          expect(fallbackPtr).toBe(blk256);
          new Uint8Array(exp.memory.buffer, fallbackPtr, 240).fill(0xa5);
          expect(new Uint32Array(exp.memory.buffer)[(deep240 - 12) >>> 2]).toBe(1);

          // Now bin 8 is empty while deep240 is still #17 in bin 7: alloc(240) must grow cleanly without reusing deep240.
          const pastCapPtr = exp.triad_wasm_alloc(240) >>> 0;
          expect(pastCapPtr).not.toBe(0);
          expect(pastCapPtr).not.toBe(deep240);
          expect(pastCapPtr % 16).toBe(0);
          new Uint8Array(exp.memory.buffer, pastCapPtr, 240).fill(0x3c);
          const u32After = new Uint32Array(exp.memory.buffer);
          expect(u32After[(pastCapPtr - 12) >>> 2]).toBe(0);
          expect(u32After[(deep240 - 12) >>> 2]).toBe(1);

          assertPinsIntact(pins);
          exp.triad_wasm_free(fallbackPtr);
          exp.triad_wasm_free(pastCapPtr);
          for (const pin of pins) exp.triad_wasm_free(pin.ptr);
          const probe = exp.triad_wasm_alloc(16) >>> 0;
          exp.triad_wasm_free(probe);
          expect(probe).toBe(basePtr);
        }
      }
    }, 20_000);

    test("exhaustive BFS + seeded random MBT: interleaved Vec<u8> growth (in-place + relocating triad_realloc + memory.grow) across C and Wasm", () => {
      const fixtures = getFixtures();
      interface ReallocState {
        readonly vecs: readonly (readonly number[] | undefined)[];
        readonly caps: readonly (number | undefined)[];
        readonly initCaps: readonly (number | undefined)[];
        readonly cleared: readonly boolean[];
        readonly reusedSlot: readonly boolean[];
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
      ): StateMachineModel<ReallocState, ReallocAction, Outcome<number | undefined>> => {
        const slotsToUse = mode === "bfs" ? 2 : numSlots;
        return {
          name: `VecReallocInterleaved(${mode})`,
          init: () => ({
            vecs: [undefined, undefined, undefined, undefined],
            caps: [undefined, undefined, undefined, undefined],
            initCaps: [undefined, undefined, undefined, undefined],
            cleared: [false, false, false, false],
            reusedSlot: [false, false, false, false],
            seq: 1,
          }),
          // Include initCap, current cap, length, cleared flag, and disposed/reused slot flag
          // so cap=16, clear->push, and dispose->create never collide in BFS!
          stateKey: (s) =>
            s.vecs
              .slice(0, slotsToUse)
              .map((v, i) =>
                v === undefined
                  ? s.reusedSlot[i]
                    ? "D"
                    : "-"
                  : `${s.initCaps[i]}:${s.caps[i]}:${v.length}:${s.cleared[i] ? "C" : ""}${s.reusedSlot[i] ? "R" : ""}`,
              )
              .join(","),
          isActionEnabled: (s, a) => (a.op === "create" ? s.vecs[a.slot] === undefined : s.vecs[a.slot] !== undefined),
          actions(s) {
            const acts: ReallocAction[] = [];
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
            const nextCaps = [...s.caps];
            const nextInitCaps = [...s.initCaps];
            const nextCleared = [...s.cleared];
            const nextReused = [...s.reusedSlot];
            if (a.op === "create") {
              next[a.slot] = [];
              nextCaps[a.slot] = a.cap < 4 ? 4 : a.cap;
              nextInitCaps[a.slot] = a.cap;
              nextCleared[a.slot] = false;
              return {
                next: { ...s, vecs: next, caps: nextCaps, initCaps: nextInitCaps, cleared: nextCleared },
                outcome: ok(0),
              };
            }
            if (a.op === "pushBatch") {
              const cur = [...s.vecs[a.slot]!];
              let cap = s.caps[a.slot]!;
              let seq = s.seq;
              for (let k = 0; k < a.count; k++) {
                if (cur.length >= cap) cap *= 2;
                cur.push((seq++ * 29 + a.slot * 7) & 0xff);
              }
              next[a.slot] = cur;
              nextCaps[a.slot] = cap;
              return {
                next: { ...s, vecs: next, caps: nextCaps, seq },
                outcome: ok(cur.length),
              };
            }
            if (a.op === "clear") {
              next[a.slot] = [];
              nextCleared[a.slot] = true;
              return { next: { ...s, vecs: next, cleared: nextCleared }, outcome: ok(0) };
            }
            next[a.slot] = undefined;
            nextCaps[a.slot] = undefined;
            nextInitCaps[a.slot] = undefined;
            nextCleared[a.slot] = false;
            nextReused[a.slot] = true;
            return {
              next: {
                ...s,
                vecs: next,
                caps: nextCaps,
                initCaps: nextInitCaps,
                cleared: nextCleared,
                reusedSlot: nextReused,
              },
              outcome: ok(undefined),
            };
          },
          invariants: [
            {
              name: "lenWithinCap",
              check: (s) =>
                s.vecs.every((v, i) => {
                  if (v === undefined) return true;
                  const c = s.caps[i]!;
                  return c >= 4 && (c & (c - 1)) === 0 && v.length <= c;
                }),
            },
            {
              name: "slotFieldsConsistent",
              check: (s) =>
                s.vecs.every(
                  (v, i) =>
                    (v === undefined) === (s.caps[i] === undefined) &&
                    (v === undefined) === (s.initCaps[i] === undefined) &&
                    (v !== undefined || !s.cleared[i]),
                ),
            },
          ],
        };
      };

      interface ReallocWitnesses {
        inPlaceGrowth: number;
        relocatingGrowth: number;
        postCap16Push: number;
        postClearPush: number;
        postDisposeCreate: number;
      }
      const makeW = (): ReallocWitnesses => ({
        inPlaceGrowth: 0,
        relocatingGrowth: 0,
        postCap16Push: 0,
        postClearPush: 0,
        postDisposeCreate: 0,
      });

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
                for (let k = 0; k < a.count; k++) {
                  v.push((seq++ * 29 + a.slot * 7) & 0xff);
                }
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
              if (!mv && !cv) continue;
              if (!mv || !cv) {
                return `slot ${i} presence mismatch: model=${mv !== undefined}, concrete=${cv !== undefined}`;
              }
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

      // Direct Wasm linear-memory target that observes actual Vec<u8> `{ data, len, cap }` words
      // in linear memory before/after every push to witness genuine in-place vs relocating realloc.
      const WasmApi = (globalThis as unknown as { WebAssembly: RawWasmNamespace }).WebAssembly;
      const wasmModForRealloc = new WasmApi.Module(fixtures.wasmBytes);
      const makeByteVecSpec = fixtures.wasmSchema.fns.find((f) => f.name === "makeByteVec")!;
      const byteVecHc = fixtures.wasmSchema.handleClasses.find(
        (h) => h.kind === "vec" && h.ty.k === "vec" && h.ty.elem.k === "num" && h.ty.elem.name === "u8",
      )!;
      const byteVecLayout = fixtures.wasmSchema.layouts[byteVecHc.layoutId] as {
        readonly k: "vec";
        readonly sizeIdx: number;
        readonly dataIdx: number;
        readonly lenIdx: number;
        readonly capIdx: number;
      };

      const makeWasmRawObserverTarget = (
        w: ReallocWitnesses,
      ): MbtTarget<ReallocState, ReallocAction, Outcome<number | undefined>> => {
        const rawInst = new WasmApi.Instance(wasmModForRealloc, RAW_WASM_ENV_IMPORTS);
        const exp = rawInst.exports as unknown as {
          readonly memory: { readonly buffer: ArrayBuffer };
          readonly triad_wasm_init: () => void;
          readonly triad_wasm_meta_ptr: () => number;
          readonly triad_wasm_alloc: (size: number) => number;
          readonly triad_wasm_free: (ptr: number) => void;
          readonly triad_wasm_live_allocs: () => bigint;
          readonly triad_wasm_drop_by_layout: (layoutId: number, ptr: number) => void;
          readonly [k: string]: unknown;
        };
        exp.triad_wasm_init();
        const meta = new Uint32Array(
          exp.memory.buffer,
          exp.triad_wasm_meta_ptr() >>> 0,
          fixtures.wasmSchema.metaLen,
        ).slice();
        const argsSize = meta[makeByteVecSpec.argsSizeIdx]!;
        const capArgOff = meta[makeByteVecSpec.params[1]!.offsetIdx]!;
        const vecSize = meta[byteVecLayout.sizeIdx]!;
        const dataOff = meta[byteVecLayout.dataIdx]!;
        const lenOff = meta[byteVecLayout.lenIdx]!;
        const capOff = meta[byteVecLayout.capIdx]!;
        const callMake = exp[makeByteVecSpec.exportName] as (argsPtr: number, retPtr: number) => void;
        const callPush = exp[`triad_wv_${byteVecHc.layoutId}_push`] as (vPtr: number, valPtr: number) => void;
        const callClear = exp[`triad_wv_${byteVecHc.layoutId}_clear`] as (vPtr: number) => void;

        const argsPtr = exp.triad_wasm_alloc(Math.max(argsSize, 1)) >>> 0;
        const valPtr = exp.triad_wasm_alloc(1) >>> 0;
        const slotPtrs: (number | undefined)[] = [undefined, undefined, undefined, undefined];
        const initCaps: (number | undefined)[] = [undefined, undefined, undefined, undefined];
        const cleared = [false, false, false, false];
        const disposed = [false, false, false, false];
        let seq = 1;
        const dv = (): DataView => new DataView(exp.memory.buffer);
        const u8 = (): Uint8Array => new Uint8Array(exp.memory.buffer);

        return {
          name: "Wasm(LinearMem)",
          exec(a) {
            if (a.op === "create") {
              const vPtr = exp.triad_wasm_alloc(vecSize) >>> 0;
              u8().fill(0, argsPtr, argsPtr + argsSize);
              dv().setUint32(argsPtr + capArgOff, a.cap >>> 0, true);
              callMake(argsPtr, vPtr);
              slotPtrs[a.slot] = vPtr;
              initCaps[a.slot] = a.cap;
              cleared[a.slot] = false;
              if (disposed[a.slot]) w.postDisposeCreate++;
              return ok(dv().getUint32(vPtr + lenOff, true));
            }
            const vPtr = slotPtrs[a.slot]!;
            if (a.op === "pushBatch") {
              if (initCaps[a.slot] === 16) w.postCap16Push++;
              if (cleared[a.slot]) w.postClearPush++;
              for (let k = 0; k < a.count; k++) {
                const prevData = dv().getUint32(vPtr + dataOff, true);
                const prevCap = dv().getUint32(vPtr + capOff, true);
                u8()[valPtr] = (seq++ * 29 + a.slot * 7) & 0xff;
                callPush(vPtr, valPtr);
                const nextData = dv().getUint32(vPtr + dataOff, true);
                const nextCap = dv().getUint32(vPtr + capOff, true);
                if (nextCap > prevCap && prevData !== 0) {
                  if (nextData === prevData) w.inPlaceGrowth++;
                  else w.relocatingGrowth++;
                }
              }
              return ok(dv().getUint32(vPtr + lenOff, true));
            }
            if (a.op === "clear") {
              callClear(vPtr);
              cleared[a.slot] = true;
              return ok(dv().getUint32(vPtr + lenOff, true));
            }
            exp.triad_wasm_drop_by_layout(byteVecHc.layoutId, vPtr);
            exp.triad_wasm_free(vPtr);
            slotPtrs[a.slot] = undefined;
            initCaps[a.slot] = undefined;
            cleared[a.slot] = false;
            disposed[a.slot] = true;
            return ok(undefined);
          },
          checkInvariants(s) {
            const liveCount = s.vecs.filter((v) => v !== undefined).length;
            const liveAllocs = Number(exp.triad_wasm_live_allocs());
            if (liveAllocs !== liveCount) {
              return `Wasm(LinearMem) live_allocs=${liveAllocs}, expected=${liveCount}`;
            }
            const view = dv();
            const bytes = u8();
            for (let i = 0; i < numSlots; i++) {
              const mv = s.vecs[i];
              const vp = slotPtrs[i];
              if (!mv && vp === undefined) continue;
              if (!mv || vp === undefined) return `slot ${i} presence mismatch`;
              const len = view.getUint32(vp + lenOff, true);
              const cap = view.getUint32(vp + capOff, true);
              const dataPtr = view.getUint32(vp + dataOff, true);
              if (len !== mv.length) return `slot ${i} len=${len}, expected ${mv.length}`;
              if (cap !== s.caps[i]) return `slot ${i} cap=${cap}, expected ${s.caps[i]}`;
              for (let k = 0; k < mv.length; k++) {
                if (bytes[dataPtr + k] !== mv[k]) {
                  return `slot ${i}[${k}]=${bytes[dataPtr + k]}, expected ${mv[k]}`;
                }
              }
            }
            return undefined;
          },
          dispose(clean) {
            for (let i = 0; i < numSlots; i++) {
              const vp = slotPtrs[i];
              if (vp !== undefined) {
                exp.triad_wasm_drop_by_layout(byteVecHc.layoutId, vp);
                exp.triad_wasm_free(vp);
                slotPtrs[i] = undefined;
              }
            }
            exp.triad_wasm_free(argsPtr);
            exp.triad_wasm_free(valPtr);
            if (clean && exp.triad_wasm_live_allocs() !== 0n) {
              throw new Error(`Wasm(LinearMem) teardown leak: live_allocs=${exp.triad_wasm_live_allocs()}`);
            }
          },
        };
      };

      const bfsW = makeW();
      const bfsStats = runExhaustiveMbt(
        makeReallocModel("bfs"),
        () => [
          makeTarget("C(Node-API)", fixtures.cAddon),
          makeTarget("Wasm", fixtures.wasmAddon),
          makeWasmRawObserverTarget(bfsW),
        ],
        { maxDepth: 5, maxStates: 140, coverEdges: true, maxReplayTraces: 700 },
      );
      expect(bfsStats.leavesTruncated).toBe(false);
      expect(bfsStats.statesExplored).toBeGreaterThanOrEqual(50);
      expect(bfsStats.transitionsReplayed / bfsStats.transitionsExplored).toBeGreaterThanOrEqual(0.85);
      expect(bfsW.inPlaceGrowth).toBeGreaterThan(0);
      expect(bfsW.relocatingGrowth).toBeGreaterThan(0);
      expect(bfsW.postCap16Push).toBeGreaterThan(0);
      expect(bfsW.postClearPush).toBeGreaterThan(0);
      expect(bfsW.postDisposeCreate).toBeGreaterThan(0);

      const randW = makeW();
      const stats = runRandomMbt(
        makeReallocModel("random"),
        () => [
          makeTarget("C(Node-API)", fixtures.cAddon),
          makeTarget("Wasm", fixtures.wasmAddon),
          makeWasmRawObserverTarget(randW),
        ],
        {
          seeds: Array.from({ length: 15 }, (_, i) => 5001 + i),
          steps: 35,
        },
      );
      expect(stats.totalSteps).toBe(15 * 35);
      expect(randW.inPlaceGrowth).toBeGreaterThan(0);
      expect(randW.relocatingGrowth).toBeGreaterThan(0);
      expect(randW.postCap16Push).toBeGreaterThan(0);
      expect(randW.postClearPush).toBeGreaterThan(0);
      expect(randW.postDisposeCreate).toBeGreaterThan(0);

      // Direct C vs Wasm differential witness for interleaved Vec<u8> growth crossing Wasm memory.grow (>128 KiB)!
      {
        const cInst = fixtures.cAddon.createInstance({ trap });
        const wInst = fixtures.wasmAddon.createInstance({ trap });
        const alloc = createHostAlloc();
        const cA = cInst.makeByteVec!(alloc, 0) as Vec<number>;
        const cB = cInst.makeByteVec!(alloc, 16) as Vec<number>;
        const wA = wInst.makeByteVec!(alloc, 0) as Vec<number>;
        const wB = wInst.makeByteVec!(alloc, 16) as Vec<number>;
        try {
          const totalBytes = 75_000;
          for (let i = 0; i < totalBytes; i++) {
            const bA = (i * 31 + 3) & 0xff;
            const bB = (i * 17 + 11) & 0xff;
            cA.push(bA);
            wA.push(bA);
            cB.push(bB);
            wB.push(bB);
          }
          expect(cA.length).toBe(totalBytes);
          expect(wA.length).toBe(totalBytes);
          expect(cB.length).toBe(totalBytes);
          expect(wB.length).toBe(totalBytes);
          // Spot-check boundaries across every power-of-2 realloc & 64 KiB Wasm page growth.
          for (const idx of [0, 1, 3, 4, 15, 16, 4095, 16384, 32767, 32768, 65535, 65536, totalBytes - 1]) {
            const wantA = (idx * 31 + 3) & 0xff;
            const wantB = (idx * 17 + 11) & 0xff;
            expect(cA.get(idx)).toBe(wantA);
            expect(wA.get(idx)).toBe(wantA);
            expect(cB.get(idx)).toBe(wantB);
            expect(wB.get(idx)).toBe(wantB);
          }
          expect(checkAllocAccounting(cInst, 2)).toBeUndefined();
          expect(checkAllocAccounting(wInst, 2)).toBeUndefined();
        } finally {
          cA.dispose();
          cB.dispose();
          wA.dispose();
          wB.dispose();
        }
        expect(checkAllocAccounting(cInst, 0)).toBeUndefined();
        expect(checkAllocAccounting(wInst, 0)).toBeUndefined();
      }
    }, 20_000);
  });
}
