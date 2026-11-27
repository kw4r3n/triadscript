// Suite 1: Pool<i32> Generational Handles (ABA reuse, stale T011, cross-pool T011, strict+managed)
import { describe, expect, test } from "vitest";
import { createHostAlloc, trap, type Handle, type Pool } from "@triad/core";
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

export interface PoolToken {
  readonly id: number;
  readonly poolIdx: 0 | 1;
  readonly poolId: number;
  readonly index: number;
  readonly gen: number;
  readonly alive: boolean;
  readonly value: number;
}

export interface PoolOneModel {
  readonly alive: boolean;
  readonly poolId: number;
  readonly gens: readonly number[];
  readonly freeStack: readonly number[];
}

export interface PoolState {
  readonly pools: readonly [PoolOneModel, PoolOneModel];
  readonly nextPoolId: number;
  readonly cap: number;
  readonly nextTokenId: number;
  readonly tokens: readonly PoolToken[];
}

export type PoolAction =
  | { readonly op: "insert"; readonly pool: 0 | 1; readonly via: "managed" | "strict"; readonly val: number }
  | { readonly op: "has"; readonly pool: 0 | 1; readonly via: "managed" | "strict"; readonly tok: number }
  | { readonly op: "get"; readonly pool: 0 | 1; readonly via: "managed" | "strict"; readonly tok: number }
  | { readonly op: "set"; readonly pool: 0 | 1; readonly via: "managed" | "strict"; readonly tok: number; readonly val: number }
  | { readonly op: "remove"; readonly pool: 0 | 1; readonly via: "managed" | "strict"; readonly tok: number }
  | { readonly op: "dispose"; readonly pool: 0 | 1 }
  | { readonly op: "recreate"; readonly pool: 0 | 1 };

export type PoolHandleStruct = { readonly poolId: number; readonly index: number; readonly gen: number };
export type PoolOutcome = Outcome<number | boolean | PoolHandleStruct | undefined>;

function makeFreshPoolModel(poolId: number, cap: number): PoolOneModel {
  return {
    alive: true,
    poolId,
    gens: Array.from({ length: cap }, () => 1),
    freeStack: Array.from({ length: cap }, (_, i) => cap - 1 - i),
  };
}

function liveTokensFor(s: PoolState, pool: 0 | 1): readonly PoolToken[] {
  const pid = s.pools[pool].poolId;
  return s.tokens.filter((t) => t.poolIdx === pool && t.poolId === pid && t.alive);
}

export function makePoolModel(
  cap: number,
  mode: "bfs" | "random",
): StateMachineModel<PoolState, PoolAction, PoolOutcome> {
  const vals = mode === "bfs" ? [11, 22] : [-500, 0, 7, 42, 9999];
  return {
    name: `Pool(cap=${cap},${mode})`,
    init: () => ({
      pools: [makeFreshPoolModel(1, cap), makeFreshPoolModel(2, cap)],
      nextPoolId: 3,
      cap,
      nextTokenId: 0,
      tokens: [],
    }),
    stateKey(s) {
      // Canonical key capturing pool liveness, per-pool live multiset, and stale-token presence.
      const part = (p: 0 | 1) => {
        const live = liveTokensFor(s, p)
          .map((t) => t.value)
          .sort((a, b) => a - b)
          .join(".");
        const stale = s.tokens.some((t) => t.poolIdx === p && !t.alive) ? "S" : "-";
        return `${s.pools[p].alive ? "A" : "D"}[${live}]${stale}`;
      };
      return `${part(0)}|${part(1)}`;
    },
    isActionEnabled(s, a) {
      if (a.op === "recreate") return !s.pools[a.pool].alive;
      if (a.op === "insert" || a.op === "dispose") return true;
      return s.tokens.some((t) => t.id === a.tok);
    },
    actions(s) {
      const acts: PoolAction[] = [];
      const pools: readonly (0 | 1)[] = [0, 1];
      for (const p of pools) {
        const v = vals[(s.nextTokenId + p) % vals.length]!;
        acts.push({ op: "insert", pool: p, via: "managed", val: v });
        if (mode === "random" || p === 0) {
          acts.push({ op: "insert", pool: p, via: "strict", val: vals[(s.nextTokenId + 1) % vals.length]! });
        }
        // Pick representative tokens: live on this pool, stale on this pool, and foreign-pool token!
        const liveMine = liveTokensFor(s, p);
        const staleMine = s.tokens.filter((t) => t.poolIdx === p && !t.alive);
        const foreign = s.tokens.filter((t) => t.poolIdx !== p);
        const probeTokens =
          mode === "bfs"
            ? [...liveMine.slice(0, 2), ...staleMine.slice(-1), ...foreign.slice(0, 1)]
            : [...liveMine, ...staleMine.slice(-3), ...foreign.slice(-2)];
        for (const tok of probeTokens) {
          const altVia = tok.id % 2 === 0 ? "managed" : "strict";
          acts.push({ op: "has", pool: p, via: altVia, tok: tok.id });
          acts.push({ op: "get", pool: p, via: "managed", tok: tok.id });
          if (mode === "random" || tok.poolIdx === p) {
            acts.push({ op: "get", pool: p, via: "strict", tok: tok.id });
          }
          acts.push({ op: "set", pool: p, via: altVia, tok: tok.id, val: vals[(tok.id + 1) % vals.length]! });
          acts.push({ op: "remove", pool: p, via: altVia, tok: tok.id });
        }
        if (s.pools[p].alive || mode === "random") {
          acts.push({ op: "dispose", pool: p });
        }
        if (!s.pools[p].alive) {
          acts.push({ op: "recreate", pool: p });
        }
      }
      return acts;
    },
    step(s, a) {
      const pm = s.pools[a.pool];
      if (a.op === "dispose") {
        if (!pm.alive) return { next: s, outcome: ok(undefined) };
        const nextPools: [PoolOneModel, PoolOneModel] = [s.pools[0], s.pools[1]];
        nextPools[a.pool] = { ...pm, alive: false };
        const nextTokens = s.tokens.map((t) => (t.poolIdx === a.pool ? { ...t, alive: false } : t));
        return { next: { ...s, pools: nextPools, tokens: nextTokens }, outcome: ok(undefined) };
      }
      if (a.op === "recreate") {
        const nextPools: [PoolOneModel, PoolOneModel] = [s.pools[0], s.pools[1]];
        nextPools[a.pool] = makeFreshPoolModel(s.nextPoolId, s.cap);
        return {
          next: { ...s, pools: nextPools, nextPoolId: s.nextPoolId + 1 },
          outcome: ok(undefined),
        };
      }
      if (!pm.alive) {
        return { next: s, outcome: trapped("T008") };
      }
      if (a.op === "insert") {
        if (pm.freeStack.length === 0) {
          return { next: s, outcome: ok(undefined) };
        }
        const idx = pm.freeStack[pm.freeStack.length - 1]!;
        const gen = pm.gens[idx]!;
        const nextPools: [PoolOneModel, PoolOneModel] = [s.pools[0], s.pools[1]];
        nextPools[a.pool] = { ...pm, freeStack: pm.freeStack.slice(0, -1) };
        const tok: PoolToken = {
          id: s.nextTokenId,
          poolIdx: a.pool,
          poolId: pm.poolId,
          index: idx,
          gen,
          alive: true,
          value: a.val,
        };
        return {
          next: {
            ...s,
            pools: nextPools,
            nextTokenId: s.nextTokenId + 1,
            tokens: [...s.tokens, tok],
          },
          outcome: ok({ poolId: pm.poolId, index: idx, gen }),
        };
      }
      const tok = s.tokens.find((t) => t.id === a.tok);
      const valid =
        tok !== undefined &&
        tok.alive &&
        tok.poolIdx === a.pool &&
        tok.poolId === pm.poolId &&
        pm.gens[tok.index] === tok.gen;
      if (a.op === "has") {
        return { next: s, outcome: ok(valid) };
      }
      if (!valid) {
        return { next: s, outcome: trapped("T011") };
      }
      if (a.op === "get") {
        return { next: s, outcome: ok(tok.value) };
      }
      if (a.op === "set") {
        const nextTokens = s.tokens.map((t) => (t.id === a.tok ? { ...t, value: a.val } : t));
        return { next: { ...s, tokens: nextTokens }, outcome: ok(undefined) };
      }
      // remove: increment slot generation & push slot index back on LIFO freeStack
      const nextGens = [...pm.gens];
      nextGens[tok.index] = pm.gens[tok.index]! + 1;
      const nextPools: [PoolOneModel, PoolOneModel] = [s.pools[0], s.pools[1]];
      nextPools[a.pool] = { ...pm, gens: nextGens, freeStack: [...pm.freeStack, tok.index] };
      const nextTokens = s.tokens.map((t) => (t.id === a.tok ? { ...t, alive: false } : t));
      return { next: { ...s, pools: nextPools, tokens: nextTokens }, outcome: ok(tok.value) };
    },
    invariants: [
      {
        name: "liveCountAndFreeStackSumToCapacity",
        check: (s) =>
          ([0, 1] as const).every(
            (p) =>
              !s.pools[p].alive ||
              liveTokensFor(s, p).length + s.pools[p].freeStack.length === s.cap,
          ),
      },
      {
        name: "disposedPoolHasNoLiveTokens",
        check: (s) =>
          (s.pools[0].alive || liveTokensFor(s, 0).length === 0) &&
          (s.pools[1].alive || liveTokensFor(s, 1).length === 0),
      },
      {
        name: "uniqueTokenIdsAndUniqueActiveSlots",
        check: (s) => {
          if (new Set(s.tokens.map((t) => t.id)).size !== s.tokens.length) return false;
          for (const p of [0, 1] as const) {
            const live = liveTokensFor(s, p);
            if (new Set(live.map((t) => t.index)).size !== live.length) return false;
          }
          return true;
        },
      },
    ],
    formatAction(a) {
      switch (a.op) {
        case "insert":
          return `P${a.pool}.insert[${a.via}](${a.val})`;
        case "has":
          return `P${a.pool}.has[${a.via}](h${a.tok})`;
        case "get":
          return `P${a.pool}.get[${a.via}](h${a.tok})`;
        case "set":
          return `P${a.pool}.set[${a.via}](h${a.tok}, ${a.val})`;
        case "remove":
          return `P${a.pool}.remove[${a.via}](h${a.tok})`;
        case "dispose":
          return `P${a.pool}.dispose()`;
        case "recreate":
          return `P${a.pool}.recreate()`;
      }
    },
  };
}

function makePoolTarget(
  name: string,
  addon: NativeAddon,
  cap: number,
  onAbaReuse?: () => void,
): MbtTarget<PoolState, PoolAction, PoolOutcome> {
  const inst = addon.createInstance({ trap });
  const alloc = createHostAlloc();
  const pools: [Pool<number>, Pool<number>] = [
    inst.makePool!(alloc, cap) as Pool<number>,
    inst.makePool!(alloc, cap) as Pool<number>,
  ];
  const allPools: Pool<number>[] = [pools[0], pools[1]];
  const handles = new Map<number, Handle<number> & PoolHandleStruct>();
  // Track highest generation seen per concrete (poolId, slotIndex) to assert monotonic ABA generation safety!
  const maxGenSeen = new Map<string, number>();
  let nextTokId = 0;

  return {
    name,
    exec(a) {
      if (a.op === "recreate") {
        return captureOutcome(() => {
          const fresh = inst.makePool!(alloc, cap) as Pool<number>;
          pools[a.pool] = fresh;
          allPools.push(fresh);
          return undefined;
        });
      }
      const p = pools[a.pool];
      if (a.op === "dispose") {
        return captureOutcome(() => {
          p.dispose();
          return undefined;
        });
      }
      if (a.op === "insert") {
        return captureOutcome(() => {
          const h = (
            a.via === "managed" ? p.insert(a.val) : inst.poolInsertStrict!(p, a.val)
          ) as (Handle<number> & PoolHandleStruct) | undefined;
          if (h === undefined) return undefined;
          const slotKey = `${h.poolId}:${h.index}`;
          const prevGen = maxGenSeen.get(slotKey) ?? 0;
          if (h.gen <= prevGen) {
            throw new Error(`ABA generation violation on ${slotKey}: got gen=${h.gen} <= prev=${prevGen}`);
          }
          if (prevGen > 0) onAbaReuse?.();
          maxGenSeen.set(slotKey, h.gen);
          handles.set(nextTokId++, h);
          return { poolId: h.poolId, index: h.index, gen: h.gen };
        });
      }
      const h = handles.get(a.tok)!;
      if (a.op === "has") {
        return captureOutcome(() =>
          a.via === "managed" ? p.has(h) : (inst.poolHasStrict!(p, h) as boolean),
        );
      }
      if (a.op === "get") {
        return captureOutcome(() =>
          a.via === "managed" ? p.get(h) : (inst.poolGetStrict!(p, h) as number),
        );
      }
      if (a.op === "set") {
        return captureOutcome(() => {
          if (a.via === "managed") p.set(h, a.val);
          else inst.poolSetStrict!(p, h, a.val);
          return undefined;
        });
      }
      return captureOutcome(() =>
        a.via === "managed" ? p.remove(h) : (inst.poolRemoveStrict!(p, h) as number),
      );
    },
    checkInvariants(s) {
      const expectedAllocs = (s.pools[0].alive ? 1 : 0) + (s.pools[1].alive ? 1 : 0);
      const allocErr = checkAllocAccounting(inst, expectedAllocs);
      if (allocErr) return allocErr;

      for (const pIdx of [0, 1] as const) {
        const p = pools[pIdx];
        if (!s.pools[pIdx].alive) {
          const lenRes = captureOutcome(() => p.length);
          if (lenRes.kind !== "trap" || lenRes.code !== "T008") {
            return `disposed P${pIdx}.length expected T008, got ${defaultFormat(lenRes)}`;
          }
          continue;
        }
        const expectedLive = liveTokensFor(s, pIdx);
        if (p.capacity !== s.cap) return `P${pIdx}.capacity=${p.capacity}, expected ${s.cap}`;
        if (p.length !== expectedLive.length) {
          return `P${pIdx}.length=${p.length}, expected ${expectedLive.length}`;
        }
        // Every token ever issued must agree on has() and live values!
        for (const tok of s.tokens) {
          const h = handles.get(tok.id)!;
          const shouldBeLive = tok.alive && tok.poolIdx === pIdx && tok.poolId === s.pools[pIdx].poolId;
          if (p.has(h) !== shouldBeLive) {
            return `P${pIdx}.has(h${tok.id})=${p.has(h)}, expected ${shouldBeLive}`;
          }
          if (shouldBeLive && p.get(h) !== tok.value) {
            return `P${pIdx}.get(h${tok.id})=${p.get(h)}, expected ${tok.value}`;
          }
        }
      }
      return undefined;
    },
    dispose(clean) {
      for (const p of allPools) p.dispose();
      if (clean) {
        const err = checkAllocAccounting(inst, 0);
        if (err) throw new Error(`teardown leak on ${name}: ${err}`);
      }
    },
  };
}

export function registerPoolSuite(getFixtures: () => CompiledMbtFixtures): void {
  describe("Suite 1: Pool<i32> generational handle state machine (C vs Wasm vs Model)", () => {
    test("exhaustive BFS + seeded random MBT: Pool generational ABA safety, cross-pool T011, cap=0, and zero leaks", () => {
      const fixtures = getFixtures();
      // Track transition witnesses to prove key error/ABA/full-pool paths actually executed (not vacuously green!).
      const observed = { full: 0, t011: 0, t008: 0, abaReuse: 0 };
      const trackTarget = (name: string, addon: NativeAddon, cap: number): MbtTarget<PoolState, PoolAction, PoolOutcome> => {
        const inner = makePoolTarget(name, addon, cap, () => {
          observed.abaReuse++;
        });
        return {
          ...inner,
          exec(a) {
            const out = inner.exec(a);
            if (a.op === "insert" && out.kind === "ok" && out.value === undefined) observed.full++;
            if (out.kind === "trap" && out.code === "T011") observed.t011++;
            if (out.kind === "trap" && out.code === "T008") observed.t008++;
            return out;
          },
        };
      };

      // Edge case: zero-capacity Pool (every insert returns undefined, dispose/recreate/T008 still hold).
      const cap0BfsStats = runExhaustiveMbt(
        makePoolModel(0, "bfs"),
        () => [
          trackTarget("C(Node-API)", fixtures.cAddon, 0),
          trackTarget("Wasm", fixtures.wasmAddon, 0),
        ],
        { maxDepth: 3, maxStates: 20, coverEdges: true, maxReplayTraces: 40 },
      );
      expect(cap0BfsStats.leavesTruncated).toBe(false);

      const bfsStats = runExhaustiveMbt(
        makePoolModel(2, "bfs"),
        () => [
          trackTarget("C(Node-API)", fixtures.cAddon, 2),
          trackTarget("Wasm", fixtures.wasmAddon, 2),
        ],
        { maxDepth: 4, maxStates: 120, coverEdges: true, maxReplayTraces: 260 },
      );
      expect(bfsStats.leavesTruncated).toBe(false);
      expect(bfsStats.statesExplored).toBeGreaterThanOrEqual(40);
      expect(bfsStats.transitionsExplored).toBeGreaterThanOrEqual(300);
      expect(bfsStats.stepsReplayed).toBeGreaterThanOrEqual(200);

      const randStats = runRandomMbt(
        makePoolModel(3, "random"),
        () => [
          trackTarget("C(Node-API)", fixtures.cAddon, 3),
          trackTarget("Wasm", fixtures.wasmAddon, 3),
        ],
        {
          seeds: Array.from({ length: 20 }, (_, i) => 1001 + i),
          steps: 45,
        },
      );
      expect(randStats.totalSteps).toBe(20 * 45);
      expect(randStats.uniqueStatesVisited).toBeGreaterThan(100);
      expect(observed.full).toBeGreaterThan(0);
      expect(observed.t011).toBeGreaterThan(0);
      expect(observed.t008).toBeGreaterThan(0);
      expect(observed.abaReuse).toBeGreaterThan(0);
    });
  });
}
