// Suite 3: Arena Multi-Alignment Bump Allocator + 16-Level 64-bit Epoch Stack (mark/rewind) + Cross-Arena T012
import { trap, type Arena, type ArenaBuf, type ArenaMark } from "@kw4r3n/triad-core";
import { createHostAlloc } from "@kw4r3n/triad-core/internal";
import { PACK_HANDLE_SYMBOL, UNPACK_HANDLE_SYMBOL, type NativeAddon } from "../../src/index.ts";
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
import { checkAllocAccounting, type CompiledMbtFixtures, type VitestApi } from "./fixtures.ts";

export const ARENA_MAX_DEPTH = 16;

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
  readonly depth: number;
  readonly gen: bigint;
  readonly offset: number;
  readonly len: number;
  readonly values: readonly (number | bigint)[];
}

export interface MarkModel {
  readonly id: number;
  readonly arenaIdx: 0 | 1;
  readonly arenaId: number;
  readonly offset: number;
  readonly depth: number;
  readonly gen: bigint;
}

export interface ArenaOne {
  readonly alive: boolean;
  readonly arenaId: number;
  readonly offset: number;
  readonly depth: number;
  readonly nextGen: bigint;
  readonly epochAt: readonly bigint[];
}

export interface ArenaState {
  readonly cap: number;
  readonly arenas: readonly [ArenaOne, ArenaOne];
  readonly nextArenaId: number;
  readonly nextBufId: number;
  readonly bufs: readonly BufModel[];
  readonly nextMarkId: number;
  readonly marks: readonly MarkModel[];
}

export type ArenaAction =
  | {
      readonly op: "alloc";
      readonly arena: 0 | 1;
      readonly kind: ElemKind;
      readonly len: number;
      readonly init: number | bigint;
      readonly bufId: number;
    }
  | { readonly op: "read"; readonly arena: 0 | 1; readonly bufId: number; readonly idx: number }
  | {
      readonly op: "write";
      readonly arena: 0 | 1;
      readonly bufId: number;
      readonly kind: ElemKind;
      readonly idx: number;
      readonly val: number | bigint;
    }
  | { readonly op: "mark"; readonly arena: 0 | 1; readonly markId: number }
  | { readonly op: "rewind"; readonly arena: 0 | 1; readonly markId: number }
  | { readonly op: "reset"; readonly arena: 0 | 1; readonly via: "managed" | "strict" }
  | { readonly op: "dispose"; readonly arena: 0 | 1 }
  | { readonly op: "recreate"; readonly arena: 0 | 1 };

export type ArenaBufStruct = {
  readonly arenaId: number;
  readonly offset: number;
  readonly length: number;
  readonly depth: number;
  readonly gen: bigint;
};

export type ArenaMarkStruct = {
  readonly arenaId: number;
  readonly offset: number;
  readonly depth: number;
  readonly gen: bigint;
};

export type ArenaOutcome = Outcome<number | bigint | undefined | ArenaBufStruct | ArenaMarkStruct>;

const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

function makeFreshArenaOne(arenaId: number): ArenaOne {
  const epochAt = Array.from({ length: ARENA_MAX_DEPTH + 1 }, () => 0n);
  epochAt[0] = 1n;
  return { alive: true, arenaId, offset: 0, depth: 0, nextGen: 1n, epochAt };
}

function isValForKind(kind: ElemKind, val: number | bigint): boolean {
  if (kind === "u8") {
    return typeof val === "number" && !Object.is(val, -0) && Number.isInteger(val) && val >= 0 && val <= 255;
  }
  if (kind === "i32") return typeof val === "number" && !Object.is(val, -0) && (val | 0) === val;
  return typeof val === "bigint" && val >= I64_MIN && val <= I64_MAX;
}

export function isBufLive(s: ArenaState, arenaIdx: 0 | 1, b: BufModel): boolean {
  const a = s.arenas[arenaIdx];
  if (!a.alive || b.arenaIdx !== arenaIdx || b.arenaId !== a.arenaId) return false;
  if (b.depth > a.depth || b.depth > ARENA_MAX_DEPTH) return false;
  if (a.epochAt[b.depth] !== b.gen) return false;
  const end = b.offset + b.len * ELEM_LAYOUT[b.kind].size;
  return end <= a.offset;
}

export function isMarkLive(s: ArenaState, arenaIdx: 0 | 1, m: MarkModel): boolean {
  const a = s.arenas[arenaIdx];
  if (!a.alive || m.arenaIdx !== arenaIdx || m.arenaId !== a.arenaId) return false;
  if (m.depth === 0 || m.depth > a.depth || m.depth > ARENA_MAX_DEPTH || m.offset > a.offset) return false;
  return a.epochAt[m.depth] === m.gen;
}

function pickUniqueById<T extends { readonly id: number }>(candidates: readonly (T | undefined)[]): readonly T[] {
  const seen = new Set<number>();
  const out: T[] = [];
  for (const x of candidates) {
    if (!x || seen.has(x.id)) continue;
    seen.add(x.id);
    out.push(x);
  }
  return out;
}

function arenaInvariants(): StateMachineModel<ArenaState, ArenaAction, ArenaOutcome>["invariants"] {
  return [
    {
      name: "offsetWithinCap",
      check: (s) =>
        s.arenas[0].offset >= 0 &&
        s.arenas[0].offset <= s.cap &&
        s.arenas[1].offset >= 0 &&
        s.arenas[1].offset <= s.cap,
    },
    {
      name: "depthWithinMaxAndMonotonicEpochs",
      check: (s) => {
        for (const aIdx of [0, 1] as const) {
          const a = s.arenas[aIdx];
          if (a.depth < 0 || a.depth > ARENA_MAX_DEPTH) return false;
          if (a.epochAt[0]! < 1n || a.epochAt[0]! > a.nextGen) return false;
          for (let d = 1; d <= a.depth; d++) {
            if (a.epochAt[d]! <= a.epochAt[d - 1]! || a.epochAt[d]! > a.nextGen) return false;
          }
        }
        return true;
      },
    },
    {
      name: "liveMarksStrictlyNested",
      check: (s) => {
        for (const aIdx of [0, 1] as const) {
          const a = s.arenas[aIdx];
          if (!a.alive) continue;
          const liveMarks = s.marks.filter((m) => isMarkLive(s, aIdx, m)).sort((x, y) => x.depth - y.depth);
          if (liveMarks.length !== a.depth) return false;
          for (let i = 0; i < liveMarks.length; i++) {
            const m = liveMarks[i]!;
            if (m.depth !== i + 1) return false;
            if (m.offset > a.offset) return false;
            if (i > 0 && m.offset < liveMarks[i - 1]!.offset) return false;
          }
        }
        return true;
      },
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
  ];
}

function stepArena(s: ArenaState, act: ArenaAction): { readonly next: ArenaState; readonly outcome: ArenaOutcome } {
  const a = s.arenas[act.arena];
  if (act.op === "dispose") {
    if (!a.alive) return { next: s, outcome: ok(undefined) };
    const nextArenas: [ArenaOne, ArenaOne] = [s.arenas[0], s.arenas[1]];
    nextArenas[act.arena] = { ...a, alive: false };
    return { next: { ...s, arenas: nextArenas }, outcome: ok(undefined) };
  }
  if (act.op === "recreate") {
    const nextArenas: [ArenaOne, ArenaOne] = [s.arenas[0], s.arenas[1]];
    nextArenas[act.arena] = makeFreshArenaOne(s.nextArenaId);
    return {
      next: { ...s, arenas: nextArenas, nextArenaId: s.nextArenaId + 1 },
      outcome: ok(undefined),
    };
  }
  if (!a.alive) return { next: s, outcome: trapped("T008") };

  if (act.op === "reset") {
    const nextGen = a.nextGen + 1n;
    const nextEpochs = [...a.epochAt];
    nextEpochs[0] = nextGen;
    const nextArenas: [ArenaOne, ArenaOne] = [s.arenas[0], s.arenas[1]];
    nextArenas[act.arena] = { ...a, offset: 0, depth: 0, nextGen, epochAt: nextEpochs };
    return { next: { ...s, arenas: nextArenas }, outcome: ok(undefined) };
  }
  if (act.op === "mark") {
    if (a.depth >= ARENA_MAX_DEPTH) return { next: s, outcome: ok(undefined) };
    const newDepth = a.depth + 1;
    const gen = a.nextGen + 1n;
    const nextEpochs = [...a.epochAt];
    nextEpochs[newDepth] = gen;
    const nextArenas: [ArenaOne, ArenaOne] = [s.arenas[0], s.arenas[1]];
    nextArenas[act.arena] = { ...a, depth: newDepth, nextGen: gen, epochAt: nextEpochs };
    const mk: MarkModel = {
      id: act.markId,
      arenaIdx: act.arena,
      arenaId: a.arenaId,
      offset: a.offset,
      depth: newDepth,
      gen,
    };
    return {
      next: {
        ...s,
        arenas: nextArenas,
        nextMarkId: Math.max(s.nextMarkId, act.markId + 1),
        marks: [...s.marks, mk],
      },
      outcome: ok({ arenaId: a.arenaId, offset: a.offset, depth: newDepth, gen }),
    };
  }
  if (act.op === "rewind") {
    const m = s.marks.find((x) => x.id === act.markId)!;
    if (!isMarkLive(s, act.arena, m)) return { next: s, outcome: trapped("T012") };
    const nextArenas: [ArenaOne, ArenaOne] = [s.arenas[0], s.arenas[1]];
    nextArenas[act.arena] = { ...a, offset: m.offset, depth: m.depth - 1 };
    return { next: { ...s, arenas: nextArenas }, outcome: ok(undefined) };
  }
  if (act.op === "alloc") {
    const { size, align } = ELEM_LAYOUT[act.kind];
    const aligned = Math.ceil(a.offset / align) * align;
    const end = aligned + act.len * size;
    if (end > s.cap) return { next: s, outcome: ok(undefined) };
    const nextArenas: [ArenaOne, ArenaOne] = [s.arenas[0], s.arenas[1]];
    nextArenas[act.arena] = { ...a, offset: end };
    const gen = a.epochAt[a.depth]!;
    const buf: BufModel = {
      id: act.bufId,
      arenaIdx: act.arena,
      arenaId: a.arenaId,
      kind: act.kind,
      depth: a.depth,
      gen,
      offset: aligned,
      len: act.len,
      values: Array.from({ length: act.len }, () => act.init),
    };
    return {
      next: {
        ...s,
        arenas: nextArenas,
        nextBufId: Math.max(s.nextBufId, act.bufId + 1),
        bufs: [...s.bufs, buf],
      },
      outcome: ok({ arenaId: a.arenaId, offset: aligned, length: act.len, depth: a.depth, gen }),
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
}

export function makeArenaModel(
  cap: number,
  mode: "bfs" | "random",
): StateMachineModel<ArenaState, ArenaAction, ArenaOutcome> {
  return {
    name: `Arena(cap=${cap},${mode})`,
    init: () => ({
      cap,
      arenas: [makeFreshArenaOne(1), makeFreshArenaOne(2)],
      nextArenaId: 3,
      nextBufId: 0,
      bufs: [],
      nextMarkId: 0,
      marks: [],
    }),
    stateKey(s) {
      const part = (i: 0 | 1) => {
        const a = s.arenas[i];
        const liveKinds = s.bufs
          .filter((b) => isBufLive(s, i, b))
          .map((b) => `${b.kind}:${b.len}@${b.depth}`)
          .join(",");
        const hasStaleGen = s.bufs.some(
          (b) => b.arenaIdx === i && b.arenaId === a.arenaId && !isBufLive(s, i, b),
        );
        const hasStaleOldArena = s.bufs.some((b) => b.arenaIdx === i && b.arenaId !== a.arenaId);
        const hasStaleMark = s.marks.some(
          (m) => m.arenaIdx === i && m.arenaId === a.arenaId && !isMarkLive(s, i, m),
        );
        const staleTag = `${hasStaleGen ? "G" : ""}${hasStaleOldArena ? "P" : ""}${hasStaleMark ? "M" : ""}` || "-";
        const recreated = a.arenaId > 2 ? "R" : "O";
        return `${a.alive ? "A" : "D"}${recreated}:d${a.depth}:${a.offset}[${liveKinds}]${staleTag}`;
      };
      return `${part(0)}|${part(1)}`;
    },
    isActionEnabled(s, act) {
      if (act.op === "recreate") return !s.arenas[act.arena].alive;
      if (act.op === "alloc") return !s.bufs.some((b) => b.id === act.bufId) && isValForKind(act.kind, act.init);
      if (act.op === "mark") return !s.marks.some((m) => m.id === act.markId);
      if (act.op === "rewind") return s.marks.some((m) => m.id === act.markId);
      if (act.op === "read") return s.bufs.some((b) => b.id === act.bufId);
      if (act.op === "write") {
        const b = s.bufs.find((x) => x.id === act.bufId);
        return b !== undefined && b.kind === act.kind && isValForKind(b.kind, act.val);
      }
      return true;
    },
    actions(s) {
      const acts: ArenaAction[] = [];
      for (const aIdx of [0, 1] as const) {
        const a = s.arenas[aIdx];
        if (!a.alive && mode === "bfs") {
          acts.push({ op: "recreate", arena: aIdx });
          acts.push({ op: "alloc", arena: aIdx, kind: "u8", len: 1, init: 1, bufId: s.nextBufId });
          acts.push({ op: "mark", arena: aIdx, markId: s.nextMarkId });
          acts.push({ op: "reset", arena: aIdx, via: aIdx === 0 ? "managed" : "strict" });
          continue;
        }
        acts.push({ op: "alloc", arena: aIdx, kind: "u8", len: 1, init: (s.nextBufId * 7 + 1) & 0xff, bufId: s.nextBufId });
        acts.push({ op: "alloc", arena: aIdx, kind: "i32", len: 1, init: 1000 + s.nextBufId, bufId: s.nextBufId });
        acts.push({ op: "alloc", arena: aIdx, kind: "i64", len: 1, init: 9000000000n + BigInt(s.nextBufId), bufId: s.nextBufId });
        if (mode === "random") {
          acts.push({ op: "alloc", arena: aIdx, kind: "u8", len: 0, init: 9, bufId: s.nextBufId });
          acts.push({ op: "alloc", arena: aIdx, kind: "i32", len: 0, init: 0, bufId: s.nextBufId });
          acts.push({ op: "alloc", arena: aIdx, kind: "i64", len: 0, init: 0n, bufId: s.nextBufId });
          acts.push({ op: "alloc", arena: aIdx, kind: "u8", len: 3, init: 42, bufId: s.nextBufId });
          acts.push({ op: "alloc", arena: aIdx, kind: "i32", len: 2, init: -77, bufId: s.nextBufId });
          acts.push({ op: "alloc", arena: aIdx, kind: "i64", len: 2, init: 5000000000n + BigInt(s.nextBufId), bufId: s.nextBufId });
        } else if (aIdx === 0) {
          acts.push({ op: "alloc", arena: aIdx, kind: "i64", len: 0, init: 0n, bufId: s.nextBufId });
        }

        // Stage 3 Arena.mark() / rewind(): bounded depth in general 2-arena BFS, full 16-level stack in random & Suite 3B!
        if (mode === "random" || a.depth < 2) {
          acts.push({ op: "mark", arena: aIdx, markId: s.nextMarkId });
        }
        const liveMarks = s.marks.filter((m) => isMarkLive(s, aIdx, m));
        const staleMarksSameArena = s.marks.filter((m) => m.arenaIdx === aIdx && !isMarkLive(s, aIdx, m));
        const foreignMarks = s.marks.filter((m) => m.arenaIdx !== aIdx);
        const markProbes = pickUniqueById([
          liveMarks[0], // outermost live mark (tests skipping nested marks!)
          liveMarks[liveMarks.length - 1], // innermost live mark
          staleMarksSameArena[staleMarksSameArena.length - 1],
          foreignMarks[foreignMarks.length - 1],
        ]);
        for (const m of markProbes) {
          acts.push({ op: "rewind", arena: aIdx, markId: m.id });
        }

        const liveMine = s.bufs.filter((b) => isBufLive(s, aIdx, b));
        const staleSameArena = s.bufs.filter((b) => b.arenaIdx === aIdx && b.arenaId === a.arenaId && !isBufLive(s, aIdx, b));
        const staleOldArena = s.bufs.filter((b) => b.arenaIdx === aIdx && b.arenaId !== a.arenaId);
        const foreign = s.bufs.filter((b) => b.arenaIdx !== aIdx);
        const probes =
          mode === "bfs"
            ? pickUniqueById([
                liveMine[0],
                liveMine[liveMine.length - 1],
                staleSameArena[staleSameArena.length - 1],
                staleOldArena[staleOldArena.length - 1],
                foreign[foreign.length - 1],
              ])
            : pickUniqueById([
                ...liveMine.slice(-2),
                ...staleSameArena.slice(-2),
                ...staleOldArena.slice(-1),
                ...foreign.slice(-1),
              ]);
        for (const b of probes) {
          acts.push({ op: "read", arena: aIdx, bufId: b.id, idx: 0 });
          if (b.len > 1) acts.push({ op: "read", arena: aIdx, bufId: b.id, idx: b.len - 1 });
          if (mode === "random") acts.push({ op: "read", arena: aIdx, bufId: b.id, idx: b.len });
          const wVal =
            b.kind === "u8"
              ? (b.id * 19 + 3) & 0xff
              : b.kind === "i32"
                ? -200 - b.id
                : -5000000000n - BigInt(b.id);
          acts.push({ op: "write", arena: aIdx, bufId: b.id, kind: b.kind, idx: 0, val: wVal });
          if (b.len > 1) {
            const wVal2 =
              b.kind === "u8"
                ? (b.id * 23 + 11) & 0xff
                : b.kind === "i32"
                  ? -400 - b.id
                  : -7000000000n - BigInt(b.id);
            acts.push({ op: "write", arena: aIdx, bufId: b.id, kind: b.kind, idx: b.len - 1, val: wVal2 });
          }
          if (mode === "random") {
            acts.push({ op: "write", arena: aIdx, bufId: b.id, kind: b.kind, idx: b.len, val: wVal });
          }
        }
        if (mode === "random") {
          acts.push({ op: "reset", arena: aIdx, via: "managed" });
          acts.push({ op: "reset", arena: aIdx, via: "strict" });
        } else {
          acts.push({ op: "reset", arena: aIdx, via: (aIdx + Number(a.nextGen)) % 2 === 0 ? "managed" : "strict" });
        }
        if (a.alive || mode === "random") acts.push({ op: "dispose", arena: aIdx });
        if (!a.alive) acts.push({ op: "recreate", arena: aIdx });
      }
      return acts;
    },
    step: stepArena,
    invariants: arenaInvariants(),
  };
}

/** Focused 16-level 64-bit epoch stack model exercising depth 0..16, depth=16 overflow -> undefined,
 *  multi-level skip rewind, ABA same-depth buf & mark T012, double-rewind T012, and cross-arena mark T012. */
export function makeArenaMarkStackModel(
  cap: number,
  mode: "bfs" | "random",
): StateMachineModel<ArenaState, ArenaAction, ArenaOutcome> {
  return {
    name: `ArenaMarkStack16(cap=${cap},${mode})`,
    init: () => ({
      cap,
      arenas: [makeFreshArenaOne(1), makeFreshArenaOne(2)],
      nextArenaId: 3,
      nextBufId: 0,
      bufs: [],
      nextMarkId: 0,
      marks: [],
    }),
    stateKey(s) {
      const a0 = s.arenas[0];
      const hasStaleSameDepthBuf = s.bufs.some(
        (b) => b.arenaIdx === 0 && b.arenaId === a0.arenaId && b.depth <= a0.depth && a0.epochAt[b.depth] !== b.gen,
      );
      const hasStaleSameDepthMark = s.marks.some(
        (m) => m.arenaIdx === 0 && m.arenaId === a0.arenaId && m.depth <= a0.depth && a0.epochAt[m.depth] !== m.gen,
      );
      const hasLiveBuf = s.bufs.some((b) => isBufLive(s, 0, b));
      return `d${a0.depth}:o${a0.offset > 0 ? 1 : 0}:l${hasLiveBuf ? 1 : 0}${hasStaleSameDepthBuf ? "B" : ""}${hasStaleSameDepthMark ? "M" : ""}`;
    },
    isActionEnabled(s, act) {
      if (act.op === "alloc") return !s.bufs.some((b) => b.id === act.bufId) && isValForKind(act.kind, act.init);
      if (act.op === "mark") return !s.marks.some((m) => m.id === act.markId);
      if (act.op === "rewind") return s.marks.some((m) => m.id === act.markId);
      if (act.op === "read") return s.bufs.some((b) => b.id === act.bufId);
      return true;
    },
    actions(s) {
      const a0 = s.arenas[0];
      const acts: ArenaAction[] = [];
      // Always allow mark() on A0 (including at depth=16 to probe undefined!)
      acts.push({ op: "mark", arena: 0, markId: s.nextMarkId });
      if (mode === "random") {
        // Strong upward bias so random walks regularly climb all the way to depth=16 and probe depth=16 overflow -> undefined!
        if (a0.depth < ARENA_MAX_DEPTH) {
          for (let k = 0; k < 5; k++) acts.push({ op: "mark", arena: 0, markId: s.nextMarkId });
        } else {
          // At depth=16, probe mark() -> undefined repeatedly!
          for (let k = 0; k < 3; k++) acts.push({ op: "mark", arena: 0, markId: s.nextMarkId });
        }
        acts.push({ op: "alloc", arena: 0, kind: "u8", len: 1, init: (s.nextBufId + 1) & 0xff, bufId: s.nextBufId });
        acts.push({ op: "alloc", arena: 0, kind: "i32", len: 1, init: 100 + s.nextBufId, bufId: s.nextBufId });
        acts.push({ op: "alloc", arena: 0, kind: "i64", len: 0, init: 0n, bufId: s.nextBufId });
      } else if (a0.depth === 0 || a0.depth === 1 || a0.depth === 16) {
        acts.push({ op: "alloc", arena: 0, kind: "i32", len: 1, init: 100 + s.nextBufId, bufId: s.nextBufId });
      }

      const liveMarks = s.marks.filter((m) => isMarkLive(s, 0, m));
      const staleMarks = s.marks.filter((m) => m.arenaIdx === 0 && !isMarkLive(s, 0, m));
      const abaMarks = staleMarks.filter((m) => m.depth <= a0.depth && a0.epochAt[m.depth] !== m.gen);
      const midMark = liveMarks.length >= 3 ? liveMarks[Math.floor(liveMarks.length / 2)] : undefined;
      const rewindCandidates =
        mode === "bfs"
          ? a0.depth === ARENA_MAX_DEPTH
            ? [liveMarks[0], midMark, liveMarks[liveMarks.length - 1], abaMarks[abaMarks.length - 1]]
            : a0.depth === 2
              ? [liveMarks[0], liveMarks[liveMarks.length - 1], abaMarks[abaMarks.length - 1]]
              : [abaMarks[abaMarks.length - 1], staleMarks[staleMarks.length - 1]]
          : [
              a0.depth === ARENA_MAX_DEPTH ? liveMarks[0] : undefined,
              a0.depth === ARENA_MAX_DEPTH || (a0.depth >= 6 && s.nextMarkId % 4 === 0) ? midMark : undefined,
              a0.depth === ARENA_MAX_DEPTH || s.nextMarkId % 3 === 0 ? liveMarks[liveMarks.length - 1] : undefined,
              abaMarks[abaMarks.length - 1],
              staleMarks[staleMarks.length - 1],
            ];
      for (const m of pickUniqueById(rewindCandidates)) {
        acts.push({ op: "rewind", arena: 0, markId: m.id });
      }
      // Cross-arena rewind probe: pass A0's mark to A1 -> must trap T012!
      if (liveMarks.length > 0 && (mode === "random" || a0.depth === 1 || a0.depth === ARENA_MAX_DEPTH)) {
        acts.push({ op: "rewind", arena: 1, markId: liveMarks[liveMarks.length - 1]!.id });
      }

      const liveBufs = s.bufs.filter((b) => isBufLive(s, 0, b));
      const abaBufs = s.bufs.filter(
        (b) => b.arenaIdx === 0 && !isBufLive(s, 0, b) && b.depth <= a0.depth && a0.epochAt[b.depth] !== b.gen,
      );
      const staleBufs = s.bufs.filter((b) => b.arenaIdx === 0 && !isBufLive(s, 0, b));
      for (const b of pickUniqueById([
        liveBufs[0],
        liveBufs[liveBufs.length - 1],
        abaBufs[abaBufs.length - 1],
        staleBufs[staleBufs.length - 1],
      ])) {
        acts.push({ op: "read", arena: 0, bufId: b.id, idx: 0 });
      }

      if (a0.depth === ARENA_MAX_DEPTH || (mode === "random" && a0.depth >= 8 && s.nextMarkId % 3 === 0)) {
        acts.push({ op: "reset", arena: 0, via: "strict" });
      }
      return acts;
    },
    step: stepArena,
    invariants: arenaInvariants(),
  };
}

function makeArenaTarget(
  name: string,
  addon: NativeAddon,
  cap: number,
  onAllocPaddedZeroLen?: () => void,
): MbtTarget<ArenaState, ArenaAction, ArenaOutcome> {
  const inst = addon.createInstance({ trap });
  const alloc = createHostAlloc();
  const arenas: [Arena, Arena] = [
    inst.makeArena!(alloc, cap) as Arena,
    inst.makeArena!(alloc, cap) as Arena,
  ];
  const allArenas: Arena[] = [arenas[0], arenas[1]];
  const bufs = new Map<number, { readonly kind: ElemKind; readonly handle: ArenaBuf<unknown> }>();
  const marks = new Map<number, ArenaMark & ArenaMarkStruct>();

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
          if (act.via === "managed") ar.reset();
          else inst.arenaResetStrict!(ar);
          return undefined;
        });
      }
      if (act.op === "mark") {
        return captureOutcome(() => {
          const raw = inst.arenaMarkStrict!(ar) as (ArenaMark & ArenaMarkStruct) | undefined;
          if (raw === undefined) return undefined;
          marks.set(act.markId, raw);
          return {
            arenaId: raw.arenaId,
            offset: raw.offset,
            depth: raw.depth,
            gen: raw.gen,
          };
        });
      }
      if (act.op === "rewind") {
        const m = marks.get(act.markId)!;
        return captureOutcome(() => {
          inst.arenaRewindStrict!(ar, m);
          return undefined;
        });
      }
      if (act.op === "alloc") {
        const remBefore = captureOutcome(() => ar.remaining);
        const prevOffset = remBefore.kind === "ok" ? cap - remBefore.value : -1;
        return captureOutcome(() => {
          const raw = (
            act.kind === "u8"
              ? inst.arenaAllocU8!(ar, act.len, act.init)
              : act.kind === "i32"
                ? inst.arenaAllocI32!(ar, act.len, act.init)
                : inst.arenaAllocI64!(ar, act.len, act.init)
          ) as (ArenaBuf<unknown> & ArenaBufStruct) | undefined;
          if (raw === undefined) return undefined;
          if (act.len === 0 && act.kind !== "u8" && prevOffset >= 0 && raw.offset > prevOffset) {
            onAllocPaddedZeroLen?.();
          }
          bufs.set(act.bufId, { kind: act.kind, handle: raw });
          return {
            arenaId: raw.arenaId,
            offset: raw.offset,
            length: raw.length,
            depth: raw.depth,
            gen: raw.gen,
          };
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
          const capRes = captureOutcome(() => ar.capacity);
          if (capRes.kind !== "trap" || capRes.code !== "T008") {
            return `disposed A${aIdx}.capacity expected T008, got ${defaultFormat(capRes)}`;
          }
          const usedRes = captureOutcome(() => ar.used);
          if (usedRes.kind !== "trap" || usedRes.code !== "T008") {
            return `disposed A${aIdx}.used expected T008, got ${defaultFormat(usedRes)}`;
          }
          const rem = captureOutcome(() => ar.remaining);
          if (rem.kind !== "trap" || rem.code !== "T008") {
            return `disposed A${aIdx}.remaining expected T008, got ${defaultFormat(rem)}`;
          }
          const rst = captureOutcome(() => ar.reset());
          if (rst.kind !== "trap" || rst.code !== "T008") {
            return `disposed A${aIdx}.reset() expected T008, got ${defaultFormat(rst)}`;
          }
          const rstStrict = captureOutcome(() => inst.arenaResetStrict!(ar));
          if (rstStrict.kind !== "trap" || rstStrict.code !== "T008") {
            return `disposed arenaResetStrict(A${aIdx}) expected T008, got ${defaultFormat(rstStrict)}`;
          }
          const markDead = captureOutcome(() => inst.arenaMarkStrict!(ar));
          if (markDead.kind !== "trap" || markDead.code !== "T008") {
            return `disposed arenaMarkStrict(A${aIdx}) expected T008, got ${defaultFormat(markDead)}`;
          }
          continue;
        }
        if (ar.capacity !== s.cap) {
          return `A${aIdx}.capacity=${ar.capacity}, expected ${s.cap}`;
        }
        if (ar.used !== am.offset) {
          return `A${aIdx}.used=${ar.used}, expected ${am.offset}`;
        }
        const wantRem = s.cap - am.offset;
        if (ar.remaining !== wantRem) {
          return `A${aIdx}.remaining=${ar.remaining}, expected ${wantRem}`;
        }
        for (const b of s.bufs) {
          const entry = bufs.get(b.id)!;
          const viewLenRes = captureOutcome(() =>
            b.kind === "u8"
              ? (inst.arenaViewLenU8!(ar, entry.handle) as number)
              : b.kind === "i32"
                ? (inst.arenaViewLenI32!(ar, entry.handle) as number)
                : (inst.arenaViewLenI64!(ar, entry.handle) as number),
          );
          if (!isBufLive(s, aIdx, b)) {
            if (viewLenRes.kind !== "trap" || viewLenRes.code !== "T012") {
              return `A${aIdx} stale/foreign buf#${b.id} (len=${b.len}, depth=${b.depth}) view expected T012, got ${defaultFormat(viewLenRes)}`;
            }
            continue;
          }
          if (viewLenRes.kind !== "ok" || viewLenRes.value !== b.len) {
            return `A${aIdx} live buf#${b.id} viewLen=${defaultFormat(viewLenRes)}, expected ok(${b.len})`;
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

export function registerArenaSuite(getFixtures: () => CompiledMbtFixtures, vt: VitestApi): void {
  const { describe, expect, test } = vt;
  describe("Suite 3: Arena multi-alignment, 16-level mark/rewind epoch stack & generation state machine (C vs Wasm vs Model)", () => {
    test("exhaustive BFS + seeded random MBT: Arena alignment, zero-len aligned alloc, cap=0, mark/rewind, reset generations, cross-arena T012, and zero leaks", () => {
      const fixtures = getFixtures();
      interface ArenaWitnesses {
        outOfSpace: number;
        t012: number;
        t002: number;
        t008: number;
        allocU8: number;
        allocI32: number;
        allocI64: number;
        zeroLenAlignedAlloc: number;
        zeroLenAlignedPadding: number;
        zeroLenAlignOverflow: number;
        managedReset: number;
        strictReset: number;
        recreate: number;
        postRecreateOps: number;
        nonZeroWriteOk: number;
        oobWriteT002: number;
        markOk: number;
        rewindOk: number;
        rewindT012: number;
      }
      const makeCounter = (): ArenaWitnesses => ({
        outOfSpace: 0,
        t012: 0,
        t002: 0,
        t008: 0,
        allocU8: 0,
        allocI32: 0,
        allocI64: 0,
        zeroLenAlignedAlloc: 0,
        zeroLenAlignedPadding: 0,
        zeroLenAlignOverflow: 0,
        managedReset: 0,
        strictReset: 0,
        recreate: 0,
        postRecreateOps: 0,
        nonZeroWriteOk: 0,
        oobWriteT002: 0,
        markOk: 0,
        rewindOk: 0,
        rewindT012: 0,
      });
      const trackTarget = (
        name: string,
        addon: NativeAddon,
        cap: number,
        w: ArenaWitnesses,
      ): MbtTarget<ArenaState, ArenaAction, ArenaOutcome> => {
        const recreated = [false, false];
        const inner = makeArenaTarget(name, addon, cap, () => {
          w.zeroLenAlignedPadding++;
        });
        return {
          ...inner,
          exec(a) {
            const out = inner.exec(a);
            if (a.op === "recreate") {
              recreated[a.arena] = true;
              w.recreate++;
            } else if (recreated[a.arena]) {
              w.postRecreateOps++;
            }
            if (a.op === "reset" && out.kind === "ok") {
              if (a.via === "managed") w.managedReset++;
              else w.strictReset++;
            }
            if (a.op === "mark" && out.kind === "ok" && out.value !== undefined) w.markOk++;
            if (a.op === "rewind") {
              if (out.kind === "ok") w.rewindOk++;
              else if (out.code === "T012") w.rewindT012++;
            }
            if (a.op === "alloc" && out.kind === "ok") {
              if (out.value === undefined) {
                w.outOfSpace++;
                if (a.len === 0 && a.kind !== "u8") w.zeroLenAlignOverflow++;
              } else {
                if (a.kind === "u8") w.allocU8++;
                else if (a.kind === "i32") w.allocI32++;
                else w.allocI64++;
                if (a.len === 0 && a.kind !== "u8") w.zeroLenAlignedAlloc++;
              }
            }
            if (a.op === "write" && a.idx > 0 && out.kind === "ok") w.nonZeroWriteOk++;
            if (a.op === "write" && out.kind === "trap" && out.code === "T002") w.oobWriteT002++;
            if (out.kind === "trap" && out.code === "T012") w.t012++;
            if (out.kind === "trap" && out.code === "T002") w.t002++;
            if (out.kind === "trap" && out.code === "T008") w.t008++;
            return out;
          },
        };
      };

      const cap0W = makeCounter();
      const cap0BfsStats = runExhaustiveMbt(
        makeArenaModel(0, "bfs"),
        () => [
          trackTarget("C(Node-API)", fixtures.cAddon, 0, cap0W),
          trackTarget("Wasm", fixtures.wasmAddon, 0, cap0W),
        ],
        { maxDepth: 3, maxStates: 40, coverEdges: true, maxReplayTraces: 180 },
      );
      expect(cap0BfsStats.leavesTruncated).toBe(false);
      expect(cap0BfsStats.transitionsDropped).toBe(0);
      expect(cap0W.zeroLenAlignedAlloc).toBeGreaterThan(0);
      expect(cap0W.outOfSpace).toBeGreaterThan(0);
      expect(cap0W.t012).toBeGreaterThan(0);
      expect(cap0W.t008).toBeGreaterThan(0);
      expect(cap0W.recreate).toBeGreaterThan(0);
      expect(cap0W.postRecreateOps).toBeGreaterThan(0);
      expect(cap0W.markOk).toBeGreaterThan(0);
      expect(cap0W.rewindOk).toBeGreaterThan(0);

      const bfsW = makeCounter();
      const bfsStats = runExhaustiveMbt(
        makeArenaModel(24, "bfs"),
        () => [
          trackTarget("C(Node-API)", fixtures.cAddon, 24, bfsW),
          trackTarget("Wasm", fixtures.wasmAddon, 24, bfsW),
        ],
        { maxDepth: 4, maxStates: 130, coverEdges: true, maxReplayTraces: 1800 },
      );
      expect(bfsStats.leavesTruncated).toBe(false);
      expect(bfsStats.statesExplored).toBeGreaterThanOrEqual(50);
      expect(bfsStats.transitionsExplored).toBeGreaterThanOrEqual(400);
      expect(bfsStats.transitionsReplayed / bfsStats.transitionsExplored).toBeGreaterThanOrEqual(0.85);
      expect(bfsW.recreate).toBeGreaterThan(0);
      expect(bfsW.postRecreateOps).toBeGreaterThan(0);
      expect(bfsW.managedReset).toBeGreaterThan(0);
      expect(bfsW.strictReset).toBeGreaterThan(0);
      expect(bfsW.zeroLenAlignedPadding).toBeGreaterThan(0);
      expect(bfsW.markOk).toBeGreaterThan(0);
      expect(bfsW.rewindOk).toBeGreaterThan(0);

      const randW = makeCounter();
      const randStats = runRandomMbt(
        makeArenaModel(27, "random"),
        () => [
          trackTarget("C(Node-API)", fixtures.cAddon, 27, randW),
          trackTarget("Wasm", fixtures.wasmAddon, 27, randW),
        ],
        {
          seeds: Array.from({ length: 28 }, (_, i) => 3001 + i),
          steps: 55,
        },
      );
      expect(randStats.totalSteps).toBe(28 * 55);
      expect(randStats.uniqueStatesVisited).toBeGreaterThan(100);
      expect(randW.allocU8).toBeGreaterThan(0);
      expect(randW.allocI32).toBeGreaterThan(0);
      expect(randW.allocI64).toBeGreaterThan(0);
      expect(randW.zeroLenAlignedAlloc).toBeGreaterThan(0);
      expect(randW.zeroLenAlignedPadding).toBeGreaterThan(0);
      expect(randW.zeroLenAlignOverflow).toBeGreaterThan(0);
      expect(randW.outOfSpace).toBeGreaterThan(0);
      expect(randW.t012).toBeGreaterThan(0);
      expect(randW.t002).toBeGreaterThan(0);
      expect(randW.t008).toBeGreaterThan(0);
      expect(randW.managedReset).toBeGreaterThan(0);
      expect(randW.strictReset).toBeGreaterThan(0);
      expect(randW.nonZeroWriteOk).toBeGreaterThan(0);
      expect(randW.oobWriteT002).toBeGreaterThan(0);
      expect(randW.markOk).toBeGreaterThan(0);
      expect(randW.rewindOk).toBeGreaterThan(0);
      expect(randW.rewindT012).toBeGreaterThan(0);
    }, 25_000);

    test("Suite 3B: 16-level 64-bit Arena.mark/rewind epoch stack BFS + random MBT (depth=16 overflow -> undefined, multi-level skip rewind, ABA same-depth buf & mark T012, outer buf survival)", () => {
      const fixtures = getFixtures();
      const w = {
        depth16Reached: 0,
        depth16OverflowUndefined: 0,
        multiLevelSkipRewind: 0,
        abaSameDepthBufT012: 0,
        abaSameDepthMarkT012: 0,
        crossArenaMarkT012: 0,
        outerBufSurvivesRewind: 0,
        resetFromDeepMark: 0,
      };

      const makeTrackedStackTarget = (name: string, addon: NativeAddon) => {
        let curState = makeArenaMarkStackModel(64, "random").init();
        const inner = makeArenaTarget(name, addon, 64);
        return {
          ...inner,
          exec(a: ArenaAction) {
            const before = curState;
            const { next } = stepArena(before, a);
            const out = inner.exec(a);

            if (a.op === "mark" && a.arena === 0) {
              if (out.kind === "ok" && out.value === undefined && before.arenas[0].depth === ARENA_MAX_DEPTH) {
                w.depth16OverflowUndefined++;
              } else if (next.arenas[0].depth === ARENA_MAX_DEPTH) {
                w.depth16Reached++;
              }
            }
            if (a.op === "rewind") {
              const m = before.marks.find((x) => x.id === a.markId);
              if (out.kind === "ok" && m) {
                if (before.arenas[a.arena].depth - next.arenas[a.arena].depth >= 2) {
                  w.multiLevelSkipRewind++;
                }
                if (next.bufs.some((b) => isBufLive(next, a.arena, b) && b.depth <= next.arenas[a.arena].depth)) {
                  w.outerBufSurvivesRewind++;
                }
              } else if (out.kind === "trap" && out.code === "T012" && m) {
                if (m.arenaIdx !== a.arena) {
                  w.crossArenaMarkT012++;
                } else if (m.depth <= before.arenas[a.arena].depth && before.arenas[a.arena].epochAt[m.depth] !== m.gen) {
                  w.abaSameDepthMarkT012++;
                }
              }
            }
            if (a.op === "read" && out.kind === "trap" && out.code === "T012") {
              const b = before.bufs.find((x) => x.id === a.bufId);
              if (b && b.arenaIdx === a.arena && b.depth <= before.arenas[a.arena].depth && before.arenas[a.arena].epochAt[b.depth] !== b.gen) {
                w.abaSameDepthBufT012++;
              }
            }
            if (a.op === "reset" && before.arenas[a.arena].depth >= 4 && out.kind === "ok") {
              w.resetFromDeepMark++;
            }

            curState = next;
            return out;
          },
        };
      };

      // BFS with depth=19 reaches depth 0..16, hits depth=16 mark() -> undefined, rewinds across 16 levels, and checks ABA!
      const bfsStats = runExhaustiveMbt(
        makeArenaMarkStackModel(64, "bfs"),
        () => [
          makeTrackedStackTarget("C(Node-API)", fixtures.cAddon),
          makeTrackedStackTarget("Wasm", fixtures.wasmAddon),
        ],
        { maxDepth: 19, maxStates: 180, coverEdges: true, maxReplayTraces: 450 },
      );
      expect(bfsStats.leavesTruncated).toBe(false);
      expect(bfsStats.maxDepthReached).toBeGreaterThanOrEqual(17);
      expect(w.depth16Reached).toBeGreaterThan(0);
      expect(w.depth16OverflowUndefined).toBeGreaterThan(0);
      expect(w.multiLevelSkipRewind).toBeGreaterThan(0);
      expect(w.crossArenaMarkT012).toBeGreaterThan(0);

      const randStats = runRandomMbt(
        makeArenaMarkStackModel(64, "random"),
        () => [
          makeTrackedStackTarget("C(Node-API)", fixtures.cAddon),
          makeTrackedStackTarget("Wasm", fixtures.wasmAddon),
        ],
        {
          seeds: Array.from({ length: 24 }, (_, i) => 3501 + i),
          steps: 70,
        },
      );
      expect(randStats.totalSteps).toBe(24 * 70);
      expect(w.abaSameDepthBufT012).toBeGreaterThan(0);
      expect(w.abaSameDepthMarkT012).toBeGreaterThan(0);
      expect(w.outerBufSurvivesRewind).toBeGreaterThan(0);
      expect(w.resetFromDeepMark).toBeGreaterThan(0);

      // Forged ArenaMark / ArenaBuf boundary traps (T012) & corrupted transferred Arena meta validation (T003, 0 leaks) on C & Wasm!
      for (const addon of [fixtures.cAddon, fixtures.wasmAddon]) {
        const inst1 = addon.createInstance({ trap });
        const inst2 = addon.createInstance({ trap });
        const alloc = createHostAlloc();
        const ar = inst1.makeArena!(alloc, 32) as Arena;
        try {
          const m = inst1.arenaMarkStrict!(ar) as ArenaMark & ArenaMarkStruct;
          const b = inst1.arenaAllocI32!(ar, 2, 7) as ArenaBuf<number> & ArenaBufStruct;
          // Forged marks: depth=0, depth=17 (>16), offset > used
          expect(captureOutcome(() => inst1.arenaRewindStrict!(ar, { arenaId: m.arenaId, offset: 0, depth: 0, gen: 1n }))).toEqual(trapped("T012"));
          expect(captureOutcome(() => inst1.arenaRewindStrict!(ar, { arenaId: m.arenaId, offset: 0, depth: 17, gen: m.gen }))).toEqual(trapped("T012"));
          expect(captureOutcome(() => inst1.arenaRewindStrict!(ar, { arenaId: m.arenaId, offset: 99, depth: 1, gen: m.gen }))).toEqual(trapped("T012"));
          // Forged bufs: depth=17, unaligned i32 offset=1, uint32 end wraparound
          expect(captureOutcome(() => inst1.arenaViewLenI32!(ar, { arenaId: b.arenaId, offset: 0, length: 1, depth: 17, gen: b.gen }))).toEqual(trapped("T012"));
          expect(captureOutcome(() => inst1.arenaViewLenI32!(ar, { arenaId: b.arenaId, offset: 1, length: 1, depth: b.depth, gen: b.gen }))).toEqual(trapped("T012"));
          expect(captureOutcome(() => inst1.arenaViewLenI32!(ar, { arenaId: b.arenaId, offset: 0xfffffffc, length: 2, depth: b.depth, gen: b.gen }))).toEqual(trapped("T012"));
        } finally {
          ar.dispose();
        }
        // Corrupted Arena transfer tokens (zeroed meta, non-monotonic epoch_at, epoch_at > next_gen, id===0) must trap T003 with 0 leaks!
        const metaMutators: readonly ((tok: Record<string, unknown>, dv: DataView) => void)[] = [
          (_t, dv) => { for (let i = 0; i < 144; i++) dv.setUint8(i, 0); }, // zeroed meta (next_gen=0, epoch_at=0)
          (_t, dv) => { dv.setBigUint64(16, dv.getBigUint64(8, true), true); }, // epoch_at[1] == epoch_at[0] (non-strictly increasing)
          (_t, dv) => { dv.setBigUint64(16, dv.getBigUint64(0, true) + 5n, true); }, // epoch_at[1] > next_gen
          (t) => { t.id = 0; }, // id === 0
        ];
        for (const mutate of metaMutators) {
          const a = inst1.makeArena!(alloc, 32) as Arena;
          inst1.arenaMarkStrict!(a);
          const tok = inst1[PACK_HANDLE_SYMBOL]!(a, []) as Record<string, unknown>;
          mutate(tok, new DataView(tok.buf as ArrayBuffer));
          expect(captureOutcome(() => inst2[UNPACK_HANDLE_SYMBOL]!(tok))).toEqual(trapped("T003"));
        }
        expect(checkAllocAccounting(inst1, 0)).toBeUndefined();
        expect(checkAllocAccounting(inst2, 0)).toBeUndefined();
      }
    }, 25_000);
  });
}
