// Suite 3: Arena Multi-Alignment Bump Allocator + Generation Reset + Cross-Arena T012
import { describe, expect, test } from "vitest";
import { createHostAlloc, trap, type Arena, type ArenaBuf } from "@triad/core";
import type { NativeAddon } from "../../src/index.ts";
import {
  captureOutcome,
  defaultFormat,
  ok,
  runExhaustiveMbt,
  runRandomMbt,
  trapped,
  type MbtTarget,
  type Outcome,
  type StateMachineModel,
} from "../mbt.ts";
import { checkAllocAccounting, type CompiledMbtFixtures } from "./fixtures.ts";

export type ElemKind = "u8" | "i32" | "i64";

const ELEM_LAYOUT: Readonly<Record<ElemKind, { readonly size: number; readonly align: number }>> = {
  u8: { size: 1, align: 1 },
  i32: { size: 4, align: 4 },
  i64: { size: 8, align: 8 },
};

export interface BufModel {
  readonly id: number;
  readonly arenaIdx: 0 | 1;
  readonly arenaId: number;
  readonly kind: ElemKind;
  readonly gen: number;
  readonly offset: number;
  readonly len: number;
  readonly values: readonly (number | bigint)[];
}

export interface ArenaOne {
  readonly alive: boolean;
  readonly arenaId: number;
  readonly offset: number;
  readonly gen: number;
}

export interface ArenaState {
  readonly cap: number;
  readonly arenas: readonly [ArenaOne, ArenaOne];
  readonly nextArenaId: number;
  readonly nextBufId: number;
  readonly bufs: readonly BufModel[];
}

export type ArenaAction =
  | { readonly op: "alloc"; readonly arena: 0 | 1; readonly kind: ElemKind; readonly len: number; readonly init: number | bigint }
  | { readonly op: "read"; readonly arena: 0 | 1; readonly bufId: number; readonly idx: number }
  | { readonly op: "write"; readonly arena: 0 | 1; readonly bufId: number; readonly idx: number; readonly val: number | bigint }
  | { readonly op: "reset"; readonly arena: 0 | 1 }
  | { readonly op: "dispose"; readonly arena: 0 | 1 }
  | { readonly op: "recreate"; readonly arena: 0 | 1 };

export type ArenaBufStruct = {
  readonly arenaId: number;
  readonly offset: number;
  readonly length: number;
  readonly gen: number;
};

export type ArenaOutcome = Outcome<number | bigint | undefined | ArenaBufStruct>;

function isBufLive(s: ArenaState, arenaIdx: 0 | 1, b: BufModel): boolean {
  const a = s.arenas[arenaIdx];
  return a.alive && b.arenaIdx === arenaIdx && b.arenaId === a.arenaId && b.gen === a.gen;
}

export function makeArenaModel(
  cap: number,
  mode: "bfs" | "random",
): StateMachineModel<ArenaState, ArenaAction, ArenaOutcome> {
  return {
    name: `Arena(cap=${cap},${mode})`,
    init: () => ({
      cap,
      arenas: [
        { alive: true, arenaId: 1, offset: 0, gen: 1 },
        { alive: true, arenaId: 2, offset: 0, gen: 1 },
      ],
      nextArenaId: 3,
      nextBufId: 0,
      bufs: [],
    }),
    stateKey(s) {
      const part = (i: 0 | 1) => {
        const a = s.arenas[i];
        const liveKinds = s.bufs
          .filter((b) => b.arenaIdx === i && b.arenaId === a.arenaId && b.gen === a.gen)
          .map((b) => `${b.kind}:${b.len}`)
          .join(",");
        const hasStale = s.bufs.some(
          (b) => b.arenaIdx === i && (b.arenaId !== a.arenaId || b.gen !== a.gen),
        )
          ? "S"
          : "-";
        return `${a.alive ? "A" : "D"}:${a.offset}[${liveKinds}]${hasStale}`;
      };
      return `${part(0)}|${part(1)}`;
    },
    isActionEnabled(s, act) {
      if (act.op === "recreate") return !s.arenas[act.arena].alive;
      if (act.op === "read" || act.op === "write") return s.bufs.some((b) => b.id === act.bufId);
      return true;
    },
    actions(s) {
      const acts: ArenaAction[] = [];
      for (const aIdx of [0, 1] as const) {
        acts.push({ op: "alloc", arena: aIdx, kind: "u8", len: 1, init: (s.nextBufId * 7 + 1) & 0xff });
        acts.push({ op: "alloc", arena: aIdx, kind: "i32", len: 1, init: 1000 + s.nextBufId });
        acts.push({ op: "alloc", arena: aIdx, kind: "i64", len: 1, init: 9000000000n + BigInt(s.nextBufId) });
        if (mode === "random") {
          acts.push({ op: "alloc", arena: aIdx, kind: "u8", len: 0, init: 9 });
          acts.push({ op: "alloc", arena: aIdx, kind: "i32", len: 0, init: 0 });
          acts.push({ op: "alloc", arena: aIdx, kind: "i64", len: 0, init: 0n });
          acts.push({ op: "alloc", arena: aIdx, kind: "u8", len: 3, init: 42 });
          acts.push({ op: "alloc", arena: aIdx, kind: "i32", len: 2, init: -77 });
        } else if (aIdx === 0) {
          acts.push({ op: "alloc", arena: aIdx, kind: "i64", len: 0, init: 0n });
        }

        const a = s.arenas[aIdx];
        const liveMine = s.bufs.filter((b) => b.arenaIdx === aIdx && b.arenaId === a.arenaId && b.gen === a.gen);
        const staleMine = s.bufs.filter((b) => b.arenaIdx === aIdx && (b.arenaId !== a.arenaId || b.gen !== a.gen));
        const foreign = s.bufs.filter((b) => b.arenaIdx !== aIdx);
        const probes =
          mode === "bfs"
            ? [...liveMine.slice(-2), ...staleMine.slice(-1), ...foreign.slice(-1)]
            : [...liveMine, ...staleMine.slice(-2), ...foreign.slice(-2)];
        for (const b of probes) {
          acts.push({ op: "read", arena: aIdx, bufId: b.id, idx: 0 });
          if (b.len > 1) acts.push({ op: "read", arena: aIdx, bufId: b.id, idx: b.len - 1 });
          if (mode === "random") acts.push({ op: "read", arena: aIdx, bufId: b.id, idx: b.len }); // OOB T002
          const wVal =
            b.kind === "u8"
              ? (b.id * 19 + 3) & 0xff
              : b.kind === "i32"
                ? -200 - b.id
                : -5000000000n - BigInt(b.id);
          acts.push({ op: "write", arena: aIdx, bufId: b.id, idx: 0, val: wVal });
        }
        acts.push({ op: "reset", arena: aIdx });
        if (a.alive || mode === "random") acts.push({ op: "dispose", arena: aIdx });
        if (!a.alive) acts.push({ op: "recreate", arena: aIdx });
      }
      return acts;
    },
    step(s, act) {
      const a = s.arenas[act.arena];
      if (act.op === "dispose") {
        if (!a.alive) return { next: s, outcome: ok(undefined) };
        const nextArenas: [ArenaOne, ArenaOne] = [s.arenas[0], s.arenas[1]];
        nextArenas[act.arena] = { ...a, alive: false };
        return { next: { ...s, arenas: nextArenas }, outcome: ok(undefined) };
      }
      if (act.op === "recreate") {
        const nextArenas: [ArenaOne, ArenaOne] = [s.arenas[0], s.arenas[1]];
        nextArenas[act.arena] = { alive: true, arenaId: s.nextArenaId, offset: 0, gen: 1 };
        return {
          next: { ...s, arenas: nextArenas, nextArenaId: s.nextArenaId + 1 },
          outcome: ok(undefined),
        };
      }
      if (!a.alive) return { next: s, outcome: trapped("T008") };

      if (act.op === "reset") {
        const nextArenas: [ArenaOne, ArenaOne] = [s.arenas[0], s.arenas[1]];
        nextArenas[act.arena] = { ...a, offset: 0, gen: a.gen + 1 };
        return { next: { ...s, arenas: nextArenas }, outcome: ok(undefined) };
      }
      if (act.op === "alloc") {
        const { size, align } = ELEM_LAYOUT[act.kind];
        const aligned = Math.ceil(a.offset / align) * align;
        const end = aligned + act.len * size;
        if (end > s.cap) return { next: s, outcome: ok(undefined) };
        const nextArenas: [ArenaOne, ArenaOne] = [s.arenas[0], s.arenas[1]];
        nextArenas[act.arena] = { ...a, offset: end };
        const buf: BufModel = {
          id: s.nextBufId,
          arenaIdx: act.arena,
          arenaId: a.arenaId,
          kind: act.kind,
          gen: a.gen,
          offset: aligned,
          len: act.len,
          values: Array.from({ length: act.len }, () => act.init),
        };
        return {
          next: { ...s, arenas: nextArenas, nextBufId: s.nextBufId + 1, bufs: [...s.bufs, buf] },
          outcome: ok({ arenaId: a.arenaId, offset: aligned, length: act.len, gen: a.gen }),
        };
      }
      const b = s.bufs.find((x) => x.id === act.bufId)!;
      if (!isBufLive(s, act.arena, b)) return { next: s, outcome: trapped("T012") };
      if (act.idx >= b.len) return { next: s, outcome: trapped("T002") };
      if (act.op === "read") return { next: s, outcome: ok(b.values[act.idx]) };
      const nextValues = [...b.values];
      nextValues[act.idx] = act.val;
      const nextBufs = s.bufs.map((x) => (x.id === b.id ? { ...x, values: nextValues } : x));
      return { next: { ...s, bufs: nextBufs }, outcome: ok(undefined) };
    },
    invariants: [
      {
        name: "offsetWithinCap",
        check: (s) =>
          s.arenas[0].offset >= 0 &&
          s.arenas[0].offset <= s.cap &&
          s.arenas[1].offset >= 0 &&
          s.arenas[1].offset <= s.cap,
      },
      {
        name: "liveBufsAlignedAndDisjoint",
        check: (s) => {
          for (const aIdx of [0, 1] as const) {
            const live = s.bufs.filter((b) => isBufLive(s, aIdx, b));
            for (let i = 0; i < live.length; i++) {
              const bi = live[i]!;
              const li = ELEM_LAYOUT[bi.kind];
              if (bi.offset % li.align !== 0) return false;
              const endI = bi.offset + bi.len * li.size;
              if (endI > s.arenas[aIdx].offset) return false;
              for (let j = i + 1; j < live.length; j++) {
                const bj = live[j]!;
                const lj = ELEM_LAYOUT[bj.kind];
                const endJ = bj.offset + bj.len * lj.size;
                if (bi.len > 0 && bj.len > 0 && bi.offset < endJ && bj.offset < endI) {
                  return false;
                }
              }
            }
          }
          return true;
        },
      },
    ],
  };
}

function makeArenaTarget(
  name: string,
  addon: NativeAddon,
  cap: number,
): MbtTarget<ArenaState, ArenaAction, ArenaOutcome> {
  const inst = addon.createInstance({ trap });
  const alloc = createHostAlloc();
  const arenas: [Arena, Arena] = [
    inst.makeArena!(alloc, cap) as Arena,
    inst.makeArena!(alloc, cap) as Arena,
  ];
  const allArenas: Arena[] = [arenas[0], arenas[1]];
  const bufs = new Map<number, { readonly kind: ElemKind; readonly handle: ArenaBuf<unknown> }>();
  let nextBufId = 0;

  return {
    name,
    exec(act) {
      if (act.op === "recreate") {
        return captureOutcome(() => {
          const fresh = inst.makeArena!(alloc, cap) as Arena;
          arenas[act.arena] = fresh;
          allArenas.push(fresh);
          return undefined;
        });
      }
      const ar = arenas[act.arena];
      if (act.op === "dispose") {
        return captureOutcome(() => {
          ar.dispose();
          return undefined;
        });
      }
      if (act.op === "reset") {
        return captureOutcome(() => {
          ar.reset();
          return undefined;
        });
      }
      if (act.op === "alloc") {
        return captureOutcome(() => {
          const raw = (
            act.kind === "u8"
              ? inst.arenaAllocU8!(ar, act.len, act.init)
              : act.kind === "i32"
                ? inst.arenaAllocI32!(ar, act.len, act.init)
                : inst.arenaAllocI64!(ar, act.len, act.init)
          ) as (ArenaBuf<unknown> & ArenaBufStruct) | undefined;
          if (raw === undefined) return undefined;
          bufs.set(nextBufId++, { kind: act.kind, handle: raw });
          return { arenaId: raw.arenaId, offset: raw.offset, length: raw.length, gen: raw.gen };
        });
      }
      const entry = bufs.get(act.bufId)!;
      if (act.op === "read") {
        return captureOutcome(() => {
          if (entry.kind === "u8") return inst.arenaReadU8!(ar, entry.handle, act.idx) as number;
          if (entry.kind === "i32") return inst.arenaReadI32!(ar, entry.handle, act.idx) as number;
          return inst.arenaReadI64!(ar, entry.handle, act.idx) as bigint;
        });
      }
      return captureOutcome(() => {
        if (entry.kind === "u8") inst.arenaWriteU8!(ar, entry.handle, act.idx, act.val);
        else if (entry.kind === "i32") inst.arenaWriteI32!(ar, entry.handle, act.idx, act.val);
        else inst.arenaWriteI64!(ar, entry.handle, act.idx, act.val);
        return undefined;
      });
    },
    checkInvariants(s) {
      const expectedAllocs = (s.arenas[0].alive ? 1 : 0) + (s.arenas[1].alive ? 1 : 0);
      const allocErr = checkAllocAccounting(inst, expectedAllocs);
      if (allocErr) return allocErr;

      for (const aIdx of [0, 1] as const) {
        const ar = arenas[aIdx];
        const am = s.arenas[aIdx];
        if (!am.alive) {
          const rem = captureOutcome(() => ar.remaining);
          if (rem.kind !== "trap" || rem.code !== "T008") {
            return `disposed A${aIdx}.remaining expected T008, got ${defaultFormat(rem)}`;
          }
          continue;
        }
        const wantRem = s.cap - am.offset;
        if (ar.remaining !== wantRem) {
          return `A${aIdx}.remaining=${ar.remaining}, expected ${wantRem}`;
        }
        // Verify all live buffers retain exact values AND all stale/foreign buffers (even len=0!) trap T012!
        for (const b of s.bufs) {
          const entry = bufs.get(b.id)!;
          if (!isBufLive(s, aIdx, b)) {
            const staleRes = captureOutcome(() =>
              b.kind === "u8"
                ? inst.arenaViewLenU8!(ar, entry.handle)
                : b.kind === "i32"
                  ? inst.arenaViewLenI32!(ar, entry.handle)
                  : inst.arenaViewLenI64!(ar, entry.handle),
            );
            if (staleRes.kind !== "trap" || staleRes.code !== "T012") {
              return `A${aIdx} stale/foreign buf#${b.id} (len=${b.len}) view expected T012, got ${defaultFormat(staleRes)}`;
            }
            continue;
          }
          for (let i = 0; i < b.len; i++) {
            const got =
              b.kind === "u8"
                ? inst.arenaReadU8!(ar, entry.handle, i)
                : b.kind === "i32"
                  ? inst.arenaReadI32!(ar, entry.handle, i)
                  : inst.arenaReadI64!(ar, entry.handle, i);
            if (got !== b.values[i]) {
              return `A${aIdx} buf#${b.id}[${i}]=${String(got)}, expected ${String(b.values[i])}`;
            }
          }
        }
      }
      return undefined;
    },
    dispose(clean) {
      for (const a of allArenas) a.dispose();
      if (clean) {
        const err = checkAllocAccounting(inst, 0);
        if (err) throw new Error(`teardown leak on ${name}: ${err}`);
      }
    },
  };
}

export function registerArenaSuite(getFixtures: () => CompiledMbtFixtures): void {
  describe("Suite 3: Arena multi-alignment & generation state machine (C vs Wasm vs Model)", () => {
    test("exhaustive BFS + seeded random MBT: Arena alignment, zero-len aligned alloc, cap=0, reset generations, cross-arena T012, and zero leaks", () => {
      const fixtures = getFixtures();
      const observed = {
        outOfSpace: 0,
        t012: 0,
        t002: 0,
        t008: 0,
        allocU8: 0,
        allocI32: 0,
        allocI64: 0,
        zeroLenAlignedAlloc: 0,
        zeroLenAlignOverflow: 0,
      };
      const trackTarget = (
        name: string,
        addon: NativeAddon,
        cap: number,
      ): MbtTarget<ArenaState, ArenaAction, ArenaOutcome> => {
        const inner = makeArenaTarget(name, addon, cap);
        return {
          ...inner,
          exec(a) {
            const out = inner.exec(a);
            if (a.op === "alloc" && out.kind === "ok") {
              if (out.value === undefined) {
                observed.outOfSpace++;
                if (a.len === 0 && a.kind !== "u8") observed.zeroLenAlignOverflow++;
              } else {
                if (a.kind === "u8") observed.allocU8++;
                else if (a.kind === "i32") observed.allocI32++;
                else observed.allocI64++;
                if (a.len === 0 && a.kind !== "u8") observed.zeroLenAlignedAlloc++;
              }
            }
            if (out.kind === "trap" && out.code === "T012") observed.t012++;
            if (out.kind === "trap" && out.code === "T002") observed.t002++;
            if (out.kind === "trap" && out.code === "T008") observed.t008++;
            return out;
          },
        };
      };

      // Edge case: cap=0 Arena (len=0 allocs succeed at offset=0, any len>0 returns undefined, reset/dispose/T012 hold).
      const cap0BfsStats = runExhaustiveMbt(
        makeArenaModel(0, "bfs"),
        () => [
          trackTarget("C(Node-API)", fixtures.cAddon, 0),
          trackTarget("Wasm", fixtures.wasmAddon, 0),
        ],
        { maxDepth: 3, maxStates: 24, coverEdges: true, maxReplayTraces: 60 },
      );
      expect(cap0BfsStats.leavesTruncated).toBe(false);

      const bfsStats = runExhaustiveMbt(
        makeArenaModel(24, "bfs"),
        () => [
          trackTarget("C(Node-API)", fixtures.cAddon, 24),
          trackTarget("Wasm", fixtures.wasmAddon, 24),
        ],
        { maxDepth: 4, maxStates: 130, coverEdges: true, maxReplayTraces: 280 },
      );
      expect(bfsStats.leavesTruncated).toBe(false);
      expect(bfsStats.statesExplored).toBeGreaterThanOrEqual(50);
      expect(bfsStats.transitionsExplored).toBeGreaterThanOrEqual(400);

      // cap=27 (not a multiple of 8!) so len=0 i64 alignment padding past offset=24 genuinely overflows cap=27!
      const randStats = runRandomMbt(
        makeArenaModel(27, "random"),
        () => [
          trackTarget("C(Node-API)", fixtures.cAddon, 27),
          trackTarget("Wasm", fixtures.wasmAddon, 27),
        ],
        {
          seeds: Array.from({ length: 24 }, (_, i) => 3001 + i),
          steps: 45,
        },
      );
      expect(randStats.totalSteps).toBe(24 * 45);
      expect(randStats.uniqueStatesVisited).toBeGreaterThan(100);
      expect(observed.allocU8).toBeGreaterThan(0);
      expect(observed.allocI32).toBeGreaterThan(0);
      expect(observed.allocI64).toBeGreaterThan(0);
      expect(observed.zeroLenAlignedAlloc).toBeGreaterThan(0);
      expect(observed.zeroLenAlignOverflow).toBeGreaterThan(0);
      expect(observed.outOfSpace).toBeGreaterThan(0);
      expect(observed.t012).toBeGreaterThan(0);
      expect(observed.t002).toBeGreaterThan(0);
      expect(observed.t008).toBeGreaterThan(0);
    });
  });
}
