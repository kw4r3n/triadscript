// Suite 1: Pool<i32> Generational Handles (ABA reuse, stale T011, cross-pool T011, strict+managed)
import { trap, type Handle, type Pool } from "@kw4r3n/triad-core";
import { createHostAlloc } from "@kw4r3n/triad-core/internal";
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
import { checkAllocAccounting, type CompiledMbtFixtures, type VitestApi } from "./fixtures.ts";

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
  | { readonly op: "insert"; readonly pool: 0 | 1; readonly via: "managed" | "strict"; readonly val: number; readonly tokId: number }
  | { readonly op: "has"; readonly pool: 0 | 1; readonly via: "managed" | "strict"; readonly tok: number }
  | { readonly op: "get"; readonly pool: 0 | 1; readonly via: "managed" | "strict"; readonly tok: number }
  | { readonly op: "set"; readonly pool: 0 | 1; readonly via: "managed" | "strict"; readonly tok: number; readonly val: number }
  | { readonly op: "remove"; readonly pool: 0 | 1; readonly via: "managed" | "strict"; readonly tok: number }
  | { readonly op: "clear"; readonly pool: 0 | 1; readonly via: "managed" | "strict" }
  | { readonly op: "firstHandle"; readonly pool: 0 | 1; readonly via: "managed" | "strict" }
  | { readonly op: "nextHandle"; readonly pool: 0 | 1; readonly via: "managed" | "strict"; readonly tok: number }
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

function pickUniqueTokens(candidates: readonly (PoolToken | undefined)[]): readonly PoolToken[] {
  const seen = new Set<number>();
  const out: PoolToken[] = [];
  for (const t of candidates) {
    if (!t || seen.has(t.id)) continue;
    seen.add(t.id);
    out.push(t);
  }
  return out;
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
      // When cap === 0, seed one out-of-range probe handle matching P0's initial poolId (index=0 >= cap=0)
      // so has/get/set/remove are exercised against NULL-backed cap=0 pools (same-poolId, cross-pool, and old-poolId).
      nextTokenId: cap === 0 ? 1 : 0,
      tokens:
        cap === 0
          ? [{ id: 0, poolIdx: 0, poolId: 1, index: 0, gen: 1, alive: false, value: 0 }]
          : [],
    }),
    stateKey(s) {
      // Canonical structural key dropping values while distinguishing per-slot occupancy,
      // ABA re-occupied slots ('B'), empty stale slots ('e'), old-poolId stale tokens ('P'), and recreated pools ('R').
      const part = (p: 0 | 1) => {
        const pm = s.pools[p];
        const liveSlots = new Set(liveTokensFor(s, p).map((t) => t.index));
        const staleSamePoolSlots = new Set(
          s.tokens
            .filter((t) => t.poolIdx === p && t.poolId === pm.poolId && !t.alive)
            .map((t) => t.index),
        );
        let slots = "";
        for (let i = 0; i < s.cap; i++) {
          const isLive = liveSlots.has(i);
          const hasStale = staleSamePoolSlots.has(i);
          slots += isLive ? (hasStale ? "B" : "L") : hasStale ? "e" : ".";
        }
        const hasOldPoolStale = s.tokens.some((t) => t.poolIdx === p && t.poolId !== pm.poolId)
          ? "P"
          : "-";
        const recreated = pm.poolId > 2 ? "R" : "O";
        return `${pm.alive ? "A" : "D"}${recreated}[${slots}]${hasOldPoolStale}`;
      };
      return `${part(0)}|${part(1)}`;
    },
    isActionEnabled(s, a) {
      if (a.op === "recreate") return !s.pools[a.pool].alive;
      if (a.op === "dispose" || a.op === "clear" || a.op === "firstHandle") return true;
      if (a.op === "insert") return !s.tokens.some((t) => t.id === a.tokId);
      return s.tokens.some((t) => t.id === a.tok);
    },
    actions(s) {
      const acts: PoolAction[] = [];
      const pools: readonly (0 | 1)[] = [0, 1];
      for (const p of pools) {
        const pm = s.pools[p];
        const v = vals[(s.nextTokenId + p) % vals.length]!;
        acts.push({ op: "insert", pool: p, via: "managed", val: v, tokId: s.nextTokenId });
        if (mode === "random" || p === 0) {
          acts.push({
            op: "insert",
            pool: p,
            via: "strict",
            val: vals[(s.nextTokenId + 1) % vals.length]!,
            tokId: s.nextTokenId,
          });
        }
        if (pm.alive || mode === "random") {
          const liveMine = liveTokensFor(s, p);
          const liveSlotSet = new Set(liveMine.map((t) => t.index));
          const staleMine = s.tokens.filter((t) => t.poolIdx === p && !t.alive);
          const staleAba = staleMine.filter((t) => t.poolId === pm.poolId && liveSlotSet.has(t.index));
          const staleEmpty = staleMine.filter((t) => t.poolId === pm.poolId && !liveSlotSet.has(t.index));
          const staleOldPool = staleMine.filter((t) => t.poolId !== pm.poolId);
          const foreign = s.tokens.filter((t) => t.poolIdx !== p);
          const foreignLive = foreign.filter((t) => t.alive);
          const probeTokens =
            mode === "bfs"
              ? pickUniqueTokens([
                  liveMine[0],
                  liveMine[1],
                  staleAba[staleAba.length - 1],
                  staleEmpty[staleEmpty.length - 1],
                  staleOldPool[staleOldPool.length - 1],
                  foreignLive[0] ?? foreign[0],
                ])
              : pickUniqueTokens([
                  ...liveMine,
                  ...staleAba.slice(-2),
                  ...staleEmpty.slice(-2),
                  ...staleOldPool.slice(-2),
                  ...foreign.slice(-2),
                ]);
          for (const tok of probeTokens) {
            // Mix `tok.id + p` so even cap=0 (single probe tok.id=0) exercises both managed and strict paths;
            // on cap=0 P0, also emit strict has/set/remove so same-poolId NULL-backed strict paths are covered!
            const altVia = (tok.id + p) % 2 === 0 ? "managed" : "strict";
            acts.push({ op: "has", pool: p, via: altVia, tok: tok.id });
            acts.push({ op: "get", pool: p, via: "managed", tok: tok.id });
            if (mode === "random" || tok.poolIdx === p) {
              acts.push({ op: "get", pool: p, via: "strict", tok: tok.id });
            }
            acts.push({ op: "set", pool: p, via: altVia, tok: tok.id, val: vals[(tok.id + 1) % vals.length]! });
            acts.push({ op: "remove", pool: p, via: altVia, tok: tok.id });
            acts.push({ op: "nextHandle", pool: p, via: altVia, tok: tok.id });
            if (s.cap === 0 && p === 0 && altVia === "managed") {
              acts.push({ op: "has", pool: p, via: "strict", tok: tok.id });
              acts.push({ op: "set", pool: p, via: "strict", tok: tok.id, val: vals[(tok.id + 1) % vals.length]! });
              acts.push({ op: "remove", pool: p, via: "strict", tok: tok.id });
              acts.push({ op: "nextHandle", pool: p, via: "strict", tok: tok.id });
            }
          }
          const iterVia = (s.nextTokenId + p) % 2 === 0 ? "managed" : "strict";
          acts.push({ op: "firstHandle", pool: p, via: iterVia });
          acts.push({ op: "clear", pool: p, via: iterVia });
          if (mode === "random") {
            acts.push({ op: "firstHandle", pool: p, via: iterVia === "managed" ? "strict" : "managed" });
            acts.push({ op: "clear", pool: p, via: iterVia === "managed" ? "strict" : "managed" });
          }
        } else if (s.tokens.length > 0) {
          // Dead pool in BFS: still probe one handle op for T008 without redundant blowup.
          acts.push({ op: "get", pool: p, via: "managed", tok: s.tokens[s.tokens.length - 1]!.id });
          acts.push({ op: "clear", pool: p, via: "strict" });
        }
        if (pm.alive || mode === "random") {
          acts.push({ op: "dispose", pool: p });
        }
        if (!pm.alive) {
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
      if (a.op === "clear") {
        const live = liveTokensFor(s, a.pool);
        if (live.length === 0) return { next: s, outcome: ok(undefined) };
        const liveIdxSet = new Set(live.map((t) => t.index));
        const nextGens = [...pm.gens];
        const nextFree = [...pm.freeStack];
        for (let i = 0; i < s.cap; i++) {
          if (liveIdxSet.has(i)) {
            nextGens[i] = pm.gens[i]! + 1;
            nextFree.push(i);
          }
        }
        const nextPools: [PoolOneModel, PoolOneModel] = [s.pools[0], s.pools[1]];
        nextPools[a.pool] = { ...pm, gens: nextGens, freeStack: nextFree };
        const nextTokens = s.tokens.map((t) =>
          t.poolIdx === a.pool && t.poolId === pm.poolId && t.alive ? { ...t, alive: false } : t,
        );
        return { next: { ...s, pools: nextPools, tokens: nextTokens }, outcome: ok(undefined) };
      }
      if (a.op === "firstHandle") {
        const live = liveTokensFor(s, a.pool).slice().sort((x, y) => x.index - y.index);
        if (live.length === 0) return { next: s, outcome: ok(undefined) };
        const first = live[0]!;
        return { next: s, outcome: ok({ poolId: first.poolId, index: first.index, gen: first.gen }) };
      }
      if (a.op === "nextHandle") {
        const tok = s.tokens.find((t) => t.id === a.tok);
        // nextHandle accepts a removed/stale-gen handle from the SAME pool (remove-during-iteration),
        // trapping T011 only when poolId mismatches, index >= cap, or gen === 0.
        if (!tok || tok.poolId !== pm.poolId || tok.index >= s.cap || tok.gen === 0) {
          return { next: s, outcome: trapped("T011") };
        }
        const nextLive = liveTokensFor(s, a.pool)
          .filter((t) => t.index > tok.index)
          .sort((x, y) => x.index - y.index);
        if (nextLive.length === 0) return { next: s, outcome: ok(undefined) };
        const nxt = nextLive[0]!;
        return { next: s, outcome: ok({ poolId: nxt.poolId, index: nxt.index, gen: nxt.gen }) };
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
          id: a.tokId,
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
            nextTokenId: Math.max(s.nextTokenId, a.tokId + 1),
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
        tok.index < s.cap &&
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
          return `P${a.pool}.insert[${a.via}](${a.val})->h${a.tokId}`;
        case "has":
          return `P${a.pool}.has[${a.via}](h${a.tok})`;
        case "get":
          return `P${a.pool}.get[${a.via}](h${a.tok})`;
        case "set":
          return `P${a.pool}.set[${a.via}](h${a.tok}, ${a.val})`;
        case "remove":
          return `P${a.pool}.remove[${a.via}](h${a.tok})`;
        case "clear":
          return `P${a.pool}.clear[${a.via}]()`;
        case "firstHandle":
          return `P${a.pool}.firstHandle[${a.via}]()`;
        case "nextHandle":
          return `P${a.pool}.nextHandle[${a.via}](h${a.tok})`;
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
  if (cap === 0) {
    handles.set(0, { poolId: 1, index: 0, gen: 1 } as unknown as Handle<number> & PoolHandleStruct);
  }
  // Track highest generation seen per concrete (poolId, slotIndex) to assert monotonic ABA generation safety!
  const maxGenSeen = new Map<string, number>();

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
      if (a.op === "clear") {
        return captureOutcome(() => {
          if (a.via === "managed") p.clear();
          else inst.poolClearStrict!(p);
          return undefined;
        });
      }
      if (a.op === "firstHandle") {
        return captureOutcome(() => {
          const raw = (
            a.via === "managed" ? p.firstHandle() : inst.poolFirstHandleStrict!(p)
          ) as (Handle<number> & PoolHandleStruct) | undefined;
          if (raw === undefined) return undefined;
          return { poolId: raw.poolId, index: raw.index, gen: raw.gen };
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
          handles.set(a.tokId, h);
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
      if (a.op === "nextHandle") {
        return captureOutcome(() => {
          const raw = (
            a.via === "managed" ? p.nextHandle(h) : inst.poolNextHandleStrict!(p, h)
          ) as (Handle<number> & PoolHandleStruct) | undefined;
          if (raw === undefined) return undefined;
          return { poolId: raw.poolId, index: raw.index, gen: raw.gen };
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
          const capRes = captureOutcome(() => p.capacity);
          if (capRes.kind !== "trap" || capRes.code !== "T008") {
            return `disposed P${pIdx}.capacity expected T008, got ${defaultFormat(capRes)}`;
          }
          const clrRes = captureOutcome(() => p.clear());
          if (clrRes.kind !== "trap" || clrRes.code !== "T008") {
            return `disposed P${pIdx}.clear() expected T008, got ${defaultFormat(clrRes)}`;
          }
          const fhRes = captureOutcome(() => p.firstHandle());
          if (fhRes.kind !== "trap" || fhRes.code !== "T008") {
            return `disposed P${pIdx}.firstHandle() expected T008, got ${defaultFormat(fhRes)}`;
          }
          continue;
        }
        const expectedLive = liveTokensFor(s, pIdx);
        if (p.capacity !== s.cap) return `P${pIdx}.capacity=${p.capacity}, expected ${s.cap}`;
        if (p.length !== expectedLive.length) {
          return `P${pIdx}.length=${p.length}, expected ${expectedLive.length}`;
        }
        // Full firstHandle -> nextHandle traversal must yield exact live handles in ascending slot index order!
        const sortedExpected = expectedLive.slice().sort((x, y) => x.index - y.index);
        const traversed: PoolHandleStruct[] = [];
        let cur = p.firstHandle() as (Handle<number> & PoolHandleStruct) | undefined;
        while (cur !== undefined) {
          traversed.push({ poolId: cur.poolId, index: cur.index, gen: cur.gen });
          if (traversed.length > s.cap) return `P${pIdx} firstHandle/nextHandle cycle detected`;
          cur = p.nextHandle(cur) as (Handle<number> & PoolHandleStruct) | undefined;
        }
        if (traversed.length !== sortedExpected.length) {
          return `P${pIdx} traversal len=${traversed.length}, expected ${sortedExpected.length}`;
        }
        for (let i = 0; i < sortedExpected.length; i++) {
          const got = traversed[i]!;
          const want = sortedExpected[i]!;
          if (got.poolId !== want.poolId || got.index !== want.index || got.gen !== want.gen) {
            return `P${pIdx} traversal[${i}]=${defaultFormat(got)}, expected {poolId:${want.poolId},index:${want.index},gen:${want.gen}}`;
          }
        }
        // Every token ever issued must agree on has(), live get() values, and stale/foreign get() -> T011!
        for (const tok of s.tokens) {
          const h = handles.get(tok.id)!;
          const shouldBeLive = tok.alive && tok.poolIdx === pIdx && tok.poolId === s.pools[pIdx].poolId;
          if (p.has(h) !== shouldBeLive) {
            return `P${pIdx}.has(h${tok.id})=${p.has(h)}, expected ${shouldBeLive}`;
          }
          if (shouldBeLive) {
            if (p.get(h) !== tok.value) {
              return `P${pIdx}.get(h${tok.id})=${p.get(h)}, expected ${tok.value}`;
            }
          } else {
            const staleGet = captureOutcome(() => p.get(h));
            if (staleGet.kind !== "trap" || staleGet.code !== "T011") {
              return `P${pIdx}.get(stale/foreign h${tok.id}) expected T011, got ${defaultFormat(staleGet)}`;
            }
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

export function registerPoolSuite(getFixtures: () => CompiledMbtFixtures, vt: VitestApi): void {
  const { describe, expect, test } = vt;
  describe("Suite 1: Pool<i32> generational handle state machine (C vs Wasm vs Model)", () => {
    test("exhaustive BFS + seeded random MBT: Pool generational ABA safety, cross-pool T011, cap=0, and zero leaks", () => {
      const fixtures = getFixtures();
      interface PoolWitnesses {
        full: number;
        t011: number;
        abaStaleT011: number;
        oldPoolOccupiedT011: number;
        t008: number;
        abaReuse: number;
        has: number;
        get: number;
        set: number;
        remove: number;
        clearNonEmpty: number;
        clearEmpty: number;
        firstHandleSome: number;
        firstHandleNone: number;
        nextHandleSome: number;
        nextHandleNone: number;
        nextHandleAfterRemove: number;
        nextHandleT011: number;
        strictHandleOps: number;
        managedHandleOps: number;
        recreate: number;
        postRecreateOps: number;
      }
      const makeCounter = (): PoolWitnesses => ({
        full: 0,
        t011: 0,
        abaStaleT011: 0,
        oldPoolOccupiedT011: 0,
        t008: 0,
        abaReuse: 0,
        has: 0,
        get: 0,
        set: 0,
        remove: 0,
        clearNonEmpty: 0,
        clearEmpty: 0,
        firstHandleSome: 0,
        firstHandleNone: 0,
        nextHandleSome: 0,
        nextHandleNone: 0,
        nextHandleAfterRemove: 0,
        nextHandleT011: 0,
        strictHandleOps: 0,
        managedHandleOps: 0,
        recreate: 0,
        postRecreateOps: 0,
      });
      const trackTarget = (
        name: string,
        addon: NativeAddon,
        cap: number,
        w: PoolWitnesses,
      ): MbtTarget<PoolState, PoolAction, PoolOutcome> => {
        const recreated = [false, false];
        const curPoolId = [1, 2];
        let nextPid = 3;
        const liveSlotGen: [Map<number, number>, Map<number, number>] = [new Map(), new Map()];
        const tokMeta = new Map<number, { readonly poolIdx: 0 | 1; readonly poolId: number; readonly index: number; readonly gen: number }>();
        if (cap === 0) tokMeta.set(0, { poolIdx: 0, poolId: 1, index: 0, gen: 1 });
        const inner = makePoolTarget(name, addon, cap, () => {
          w.abaReuse++;
        });
        return {
          ...inner,
          exec(a) {
            const out = inner.exec(a);
            if (a.op === "recreate") {
              recreated[a.pool] = true;
              curPoolId[a.pool] = nextPid++;
              liveSlotGen[a.pool].clear();
              w.recreate++;
            } else if (a.op === "dispose") {
              liveSlotGen[a.pool].clear();
              if (recreated[a.pool]) w.postRecreateOps++;
            } else {
              if (recreated[a.pool]) w.postRecreateOps++;
            }
            if (a.op === "insert" && out.kind === "ok" && out.value !== undefined) {
              const h = out.value as PoolHandleStruct;
              tokMeta.set(a.tokId, { poolIdx: a.pool, poolId: h.poolId, index: h.index, gen: h.gen });
              liveSlotGen[a.pool].set(h.index, h.gen);
            }
            if (a.op === "remove" && out.kind === "ok") {
              const m = tokMeta.get(a.tok);
              if (m) liveSlotGen[a.pool].delete(m.index);
            }
            if (a.op === "clear" && out.kind === "ok") {
              if (liveSlotGen[a.pool].size > 0) w.clearNonEmpty++;
              else w.clearEmpty++;
              liveSlotGen[a.pool].clear();
            }
            if (a.op === "firstHandle" && out.kind === "ok") {
              if (out.value !== undefined) w.firstHandleSome++;
              else w.firstHandleNone++;
            }
            if (a.op === "nextHandle") {
              if (out.kind === "ok") {
                if (out.value !== undefined) w.nextHandleSome++;
                else w.nextHandleNone++;
                const m = tokMeta.get(a.tok);
                if (m && m.poolIdx === a.pool && m.poolId === curPoolId[a.pool] && liveSlotGen[a.pool].get(m.index) !== m.gen) {
                  w.nextHandleAfterRemove++;
                }
              } else if (out.code === "T011") {
                w.nextHandleT011++;
              }
            }
            if (a.op === "has" || a.op === "get" || a.op === "set" || a.op === "remove" || a.op === "nextHandle") {
              if (a.via === "strict") w.strictHandleOps++;
              else w.managedHandleOps++;
            }
            if (a.op === "has") w.has++;
            if (a.op === "get") w.get++;
            if (a.op === "set") w.set++;
            if (a.op === "remove") w.remove++;
            if (a.op === "insert" && out.kind === "ok" && out.value === undefined) w.full++;
            if (out.kind === "trap" && out.code === "T011") {
              w.t011++;
              if (a.op === "get" || a.op === "set" || a.op === "remove") {
                const m = tokMeta.get(a.tok);
                if (m && m.poolIdx === a.pool) {
                  const occGen = liveSlotGen[a.pool].get(m.index);
                  if (occGen !== undefined) {
                    if (m.poolId === curPoolId[a.pool] && occGen > m.gen) w.abaStaleT011++;
                    else if (m.poolId !== curPoolId[a.pool]) w.oldPoolOccupiedT011++;
                  }
                }
              }
            }
            if (out.kind === "trap" && out.code === "T008") w.t008++;
            return out;
          },
        };
      };

      // Edge case: zero-capacity Pool (every insert returns undefined, has/get/set/remove probe cap=0 bounds via BOTH managed & strict).
      const cap0W = makeCounter();
      const cap0BfsStats = runExhaustiveMbt(
        makePoolModel(0, "bfs"),
        () => [
          trackTarget("C(Node-API)", fixtures.cAddon, 0, cap0W),
          trackTarget("Wasm", fixtures.wasmAddon, 0, cap0W),
        ],
        { maxDepth: 3, maxStates: 32, coverEdges: true, maxReplayTraces: 140 },
      );
      expect(cap0BfsStats.leavesTruncated).toBe(false);
      expect(cap0BfsStats.transitionsDropped).toBe(0);
      expect(cap0W.full).toBeGreaterThan(0);
      expect(cap0W.has).toBeGreaterThan(0);
      expect(cap0W.get).toBeGreaterThan(0);
      expect(cap0W.set).toBeGreaterThan(0);
      expect(cap0W.remove).toBeGreaterThan(0);
      expect(cap0W.strictHandleOps).toBeGreaterThan(0);
      expect(cap0W.managedHandleOps).toBeGreaterThan(0);
      expect(cap0W.t011).toBeGreaterThan(0);
      expect(cap0W.t008).toBeGreaterThan(0);
      expect(cap0W.recreate).toBeGreaterThan(0);
      expect(cap0W.postRecreateOps).toBeGreaterThan(0);
      expect(cap0W.clearEmpty).toBeGreaterThan(0);
      expect(cap0W.firstHandleNone).toBeGreaterThan(0);
      expect(cap0W.nextHandleT011).toBeGreaterThan(0);

      // Cap=2 BFS (depth 5): reaches ABA re-occupancy (insert->remove->insert->stale T011),
      // Pool.clear/firstHandle/nextHandle (incl. remove-during-iteration), AND recreated-pool old-poolId T011!
      const bfsW = makeCounter();
      const bfsStats = runExhaustiveMbt(
        makePoolModel(2, "bfs"),
        () => [
          trackTarget("C(Node-API)", fixtures.cAddon, 2, bfsW),
          trackTarget("Wasm", fixtures.wasmAddon, 2, bfsW),
        ],
        { maxDepth: 5, maxStates: 160, coverEdges: true, maxReplayTraces: 900 },
      );
      expect(bfsStats.leavesTruncated).toBe(false);
      expect(bfsStats.statesExplored).toBeGreaterThanOrEqual(120);
      expect(bfsStats.transitionsExplored).toBeGreaterThanOrEqual(1000);
      expect(bfsStats.transitionsDropped).toBe(0);
      expect(bfsW.abaReuse).toBeGreaterThan(0);
      expect(bfsW.abaStaleT011).toBeGreaterThan(0);
      expect(bfsW.oldPoolOccupiedT011).toBeGreaterThan(0);
      expect(bfsW.recreate).toBeGreaterThan(0);
      expect(bfsW.postRecreateOps).toBeGreaterThan(0);
      expect(bfsW.full).toBeGreaterThan(0);
      expect(bfsW.t011).toBeGreaterThan(0);
      expect(bfsW.t008).toBeGreaterThan(0);
      expect(bfsW.clearNonEmpty).toBeGreaterThan(0);
      expect(bfsW.clearEmpty).toBeGreaterThan(0);
      expect(bfsW.firstHandleSome).toBeGreaterThan(0);
      expect(bfsW.firstHandleNone).toBeGreaterThan(0);
      expect(bfsW.nextHandleSome).toBeGreaterThan(0);
      expect(bfsW.nextHandleNone).toBeGreaterThan(0);
      expect(bfsW.nextHandleAfterRemove).toBeGreaterThan(0);
      expect(bfsW.nextHandleT011).toBeGreaterThan(0);

      const randW = makeCounter();
      const randStats = runRandomMbt(
        makePoolModel(3, "random"),
        () => [
          trackTarget("C(Node-API)", fixtures.cAddon, 3, randW),
          trackTarget("Wasm", fixtures.wasmAddon, 3, randW),
        ],
        {
          seeds: Array.from({ length: 24 }, (_, i) => 1001 + i),
          steps: 50,
        },
      );
      expect(randStats.totalSteps).toBe(24 * 50);
      expect(randStats.uniqueStatesVisited).toBeGreaterThan(100);
      expect(randW.full).toBeGreaterThan(0);
      expect(randW.t011).toBeGreaterThan(0);
      expect(randW.abaStaleT011).toBeGreaterThan(0);
      expect(randW.t008).toBeGreaterThan(0);
      expect(randW.abaReuse).toBeGreaterThan(0);
      expect(randW.recreate).toBeGreaterThan(0);
      expect(randW.clearNonEmpty).toBeGreaterThan(0);
      expect(randW.firstHandleSome).toBeGreaterThan(0);
      expect(randW.nextHandleSome).toBeGreaterThan(0);
      expect(randW.nextHandleAfterRemove).toBeGreaterThan(0);
      expect(randW.nextHandleT011).toBeGreaterThan(0);

      // Forged Pool handles on a live non-empty Pool: gen===0, index===cap, and index===UINT32_MAX must trap T011 on both managed & strict!
      for (const addon of [fixtures.cAddon, fixtures.wasmAddon]) {
        const inst = addon.createInstance({ trap });
        const alloc = createHostAlloc();
        const p = inst.makePool!(alloc, 3) as Pool<number>;
        try {
          const h0 = p.insert(10) as Handle<number> & PoolHandleStruct;
          const forged = [
            { poolId: h0.poolId, index: h0.index, gen: 0 },
            { poolId: h0.poolId, index: 3, gen: 1 },
            { poolId: h0.poolId, index: 0xffffffff, gen: 1 },
          ] as unknown as (Handle<number> & PoolHandleStruct)[];
          for (const fh of forged) {
            expect(captureOutcome(() => p.nextHandle(fh))).toEqual(trapped("T011"));
            expect(captureOutcome(() => inst.poolNextHandleStrict!(p, fh))).toEqual(trapped("T011"));
          }
        } finally {
          p.dispose();
        }
        expect(checkAllocAccounting(inst, 0)).toBeUndefined();
      }
    }, 25_000);
  });
}
