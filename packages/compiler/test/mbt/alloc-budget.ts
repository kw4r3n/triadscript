// Suite 6: Allocation Budget (`withAllocBudget` / `TriadCtx` budget limits) & OOM `T006` Unwind State Machine
import { trap, type Arena, type Pool, type Vec } from "@kw4r3n/triad-core";
import { Test, createHostAlloc } from "@kw4r3n/triad-core/internal";
import {
  ALLOC_LEAK_SITES_SYMBOL,
  ALLOC_STATS_SYMBOL,
  SET_ALLOC_BUDGET_SYMBOL,
  createAllocBudgetController,
  type AllocBudgetPrev,
  type NativeAddon,
} from "../../src/index.ts";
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

export interface BudgetFrame {
  readonly prevLiveLimit: number;
  readonly prevTotalLimit: number;
  readonly prevForbidAny: boolean;
}

export interface BudgetVecSlot {
  readonly vals: readonly number[];
  readonly cap: number;
}

export interface BudgetArenaSlot {
  readonly bytes: number;
}

export interface AllocBudgetState {
  readonly liveAllocs: number;
  readonly liveBytes: number;
  readonly peakBytes: number;
  readonly totalAllocs: number;
  readonly totalAllocBytes: number;
  readonly totalReallocs: number;
  readonly liveLimit: number;
  readonly totalLimit: number;
  readonly forbidAny: boolean;
  readonly budgetStack: readonly BudgetFrame[];
  readonly v0: BudgetVecSlot | undefined;
  readonly v1: BudgetVecSlot | undefined;
  readonly a0: BudgetArenaSlot | undefined;
}

export type BudgetSpec =
  | { readonly kind: "forbid" }
  | { readonly kind: "total"; readonly maxTotalBytes: number }
  | { readonly kind: "live"; readonly maxLiveDelta: number }
  | { readonly kind: "both"; readonly maxLiveDelta: number; readonly maxTotalBytes: number }
  | { readonly kind: "relaxAttempt" };

export type AllocBudgetAction =
  | { readonly op: "enterBudget"; readonly spec: BudgetSpec }
  | { readonly op: "exitBudget" }
  | { readonly op: "allocVec"; readonly slot: 0 | 1; readonly len: number; readonly init: number }
  | { readonly op: "allocArena"; readonly bytes: number }
  | { readonly op: "pushVec"; readonly slot: 0 | 1; readonly val: number }
  | { readonly op: "reserveVec"; readonly slot: 0 | 1; readonly minCap: number }
  | { readonly op: "multiUnwind" }
  | { readonly op: "multiUnwindRet" }
  | { readonly op: "dispose"; readonly slot: "v0" | "v1" | "a0" };

export type AllocBudgetOutcome = Outcome<number | undefined>;

function canAlloc(s: AllocBudgetState, bytes: number): boolean {
  if (s.forbidAny) return false;
  if (s.totalLimit >= 0 && (s.totalAllocBytes > s.totalLimit || bytes > s.totalLimit - s.totalAllocBytes)) {
    return false;
  }
  if (s.liveLimit >= 0 && (s.liveBytes > s.liveLimit || bytes > s.liveLimit - s.liveBytes)) {
    return false;
  }
  return true;
}

function canRealloc(s: AllocBudgetState, oldBytes: number, newBytes: number): boolean {
  const delta = newBytes > oldBytes ? newBytes - oldBytes : 0;
  if (s.forbidAny) return false;
  if (s.totalLimit >= 0 && (s.totalAllocBytes > s.totalLimit || newBytes > s.totalLimit - s.totalAllocBytes)) {
    return false;
  }
  if (s.liveLimit >= 0 && (s.liveBytes > s.liveLimit || delta > s.liveLimit - s.liveBytes)) {
    return false;
  }
  return true;
}

function applyAlloc(s: AllocBudgetState, bytes: number): AllocBudgetState {
  const liveBytes = s.liveBytes + bytes;
  return {
    ...s,
    liveAllocs: s.liveAllocs + 1,
    liveBytes,
    peakBytes: Math.max(s.peakBytes, liveBytes),
    totalAllocs: s.totalAllocs + 1,
    totalAllocBytes: s.totalAllocBytes + bytes,
  };
}

function applyRealloc(s: AllocBudgetState, oldBytes: number, newBytes: number): AllocBudgetState {
  const liveBytes = s.liveBytes + (newBytes - oldBytes);
  return {
    ...s,
    liveBytes,
    peakBytes: Math.max(s.peakBytes, liveBytes),
    totalReallocs: s.totalReallocs + 1,
    totalAllocBytes: s.totalAllocBytes + newBytes,
  };
}

function applyFree(s: AllocBudgetState, bytes: number): AllocBudgetState {
  return {
    ...s,
    liveAllocs: s.liveAllocs - 1,
    liveBytes: s.liveBytes - bytes,
  };
}

export function resolveNextBudget(
  s: Pick<AllocBudgetState, "liveBytes" | "totalAllocBytes" | "liveLimit" | "totalLimit" | "forbidAny">,
  spec: BudgetSpec,
): { readonly liveLimit: number; readonly totalLimit: number; readonly forbidAny: boolean } {
  let reqLive = -1;
  let reqTotal = -1;
  let reqForbid = false;
  switch (spec.kind) {
    case "forbid":
      reqTotal = s.totalAllocBytes;
      reqForbid = true;
      break;
    case "total":
      reqTotal = s.totalAllocBytes + spec.maxTotalBytes;
      reqForbid = spec.maxTotalBytes === 0;
      break;
    case "live":
      reqLive = s.liveBytes + spec.maxLiveDelta;
      break;
    case "both":
      reqLive = s.liveBytes + spec.maxLiveDelta;
      reqTotal = s.totalAllocBytes + spec.maxTotalBytes;
      reqForbid = spec.maxTotalBytes === 0;
      break;
    case "relaxAttempt":
      reqLive = s.liveBytes + 10_000;
      reqTotal = s.totalAllocBytes + 10_000;
      break;
  }
  const nextLive =
    s.liveLimit >= 0 && reqLive >= 0
      ? Math.min(s.liveLimit, reqLive)
      : s.liveLimit >= 0
        ? s.liveLimit
        : reqLive;
  const nextTotal =
    s.totalLimit >= 0 && reqTotal >= 0
      ? Math.min(s.totalLimit, reqTotal)
      : s.totalLimit >= 0
        ? s.totalLimit
        : reqTotal;
  return {
    liveLimit: nextLive,
    totalLimit: nextTotal,
    forbidAny: s.forbidAny || reqForbid,
  };
}

function slotBytes(s: AllocBudgetState): number {
  return (s.v0 ? s.v0.cap * 4 : 0) + (s.v1 ? s.v1.cap * 4 : 0) + (s.a0 ? s.a0.bytes : 0);
}

function slotCount(s: AllocBudgetState): number {
  return (s.v0 ? 1 : 0) + (s.v1 ? 1 : 0) + (s.a0 ? 1 : 0);
}

function remBucket(limit: number, cur: number): string {
  if (limit < 0) return "U";
  const rem = limit - cur;
  if (rem <= 0) return "0";
  if (rem < 16) return "1";
  if (rem < 32) return "16";
  if (rem < 48) return "32";
  if (rem < 64) return "48";
  if (rem < 80) return "64";
  if (rem < 96) return "80";
  return "96+";
}

export function makeAllocBudgetModel(
  mode: "bfs" | "random",
): StateMachineModel<AllocBudgetState, AllocBudgetAction, AllocBudgetOutcome> {
  return {
    name: `AllocBudget(${mode})`,
    init: () => ({
      liveAllocs: 0,
      liveBytes: 0,
      peakBytes: 0,
      totalAllocs: 0,
      totalAllocBytes: 0,
      totalReallocs: 0,
      liveLimit: -1,
      totalLimit: -1,
      forbidAny: false,
      budgetStack: [],
      v0: undefined,
      v1: undefined,
      a0: undefined,
    }),
    stateKey(s) {
      const vKey = (v: BudgetVecSlot | undefined) => (v ? `${v.vals.length}/${v.cap}` : "-");
      const aKey = s.a0 ? `A${s.a0.bytes}` : "-";
      const f = s.forbidAny ? "F" : ".";
      return `d${s.budgetStack.length}:${f}:L${remBucket(s.liveLimit, s.liveBytes)}:T${remBucket(s.totalLimit, s.totalAllocBytes)}|${vKey(s.v0)},${vKey(s.v1)},${aKey}`;
    },
    isActionEnabled(s, a) {
      switch (a.op) {
        case "enterBudget":
          return s.budgetStack.length < 3;
        case "exitBudget":
          return s.budgetStack.length > 0;
        case "allocVec":
          return (a.slot === 0 ? s.v0 : s.v1) === undefined;
        case "allocArena":
          return s.a0 === undefined;
        case "pushVec":
        case "reserveVec":
          return (a.slot === 0 ? s.v0 : s.v1) !== undefined;
        case "multiUnwind":
          return true;
        case "multiUnwindRet":
          return s.v0 === undefined;
        case "dispose":
          return s[a.slot] !== undefined;
      }
    },
    actions(s) {
      const acts: AllocBudgetAction[] = [];
      if (s.budgetStack.length < (mode === "bfs" ? 2 : 3)) {
        acts.push({ op: "enterBudget", spec: { kind: "forbid" } });
        acts.push({ op: "enterBudget", spec: { kind: "total", maxTotalBytes: 24 } });
        acts.push({ op: "enterBudget", spec: { kind: "total", maxTotalBytes: 56 } });
        acts.push({ op: "enterBudget", spec: { kind: "total", maxTotalBytes: 80 } });
        acts.push({ op: "enterBudget", spec: { kind: "live", maxLiveDelta: 16 } });
        if (mode === "random") {
          acts.push({ op: "enterBudget", spec: { kind: "live", maxLiveDelta: 0 } });
          acts.push({ op: "enterBudget", spec: { kind: "live", maxLiveDelta: 64 } });
          acts.push({ op: "enterBudget", spec: { kind: "both", maxLiveDelta: 80, maxTotalBytes: 96 } });
        }
        if (s.budgetStack.length > 0) {
          acts.push({ op: "enterBudget", spec: { kind: "relaxAttempt" } });
        }
      }
      if (s.budgetStack.length > 0) {
        acts.push({ op: "exitBudget" });
        if (mode === "random") acts.push({ op: "exitBudget" });
      }
      if (!s.v0) {
        acts.push({ op: "allocVec", slot: 0, len: 2, init: 10 }); // cap=4 (16B), 2 free push slots!
        if (mode === "random") {
          if (!s.forbidAny) acts.push({ op: "allocVec", slot: 0, len: 2, init: 10 });
          acts.push({ op: "allocVec", slot: 0, len: 4, init: 20 }); // cap=4 (16B), full -> next push reallocs!
        }
        acts.push({ op: "multiUnwindRet" });
      } else {
        acts.push({ op: "pushVec", slot: 0, val: 99 });
        if (mode === "random" && s.forbidAny && s.v0.vals.length < s.v0.cap) {
          acts.push({ op: "pushVec", slot: 0, val: 99 });
        }
        acts.push({ op: "reserveVec", slot: 0, minCap: s.v0.cap }); // no-op reserve (even under forbid!)
        if (s.v0.cap < 16) {
          acts.push({ op: "reserveVec", slot: 0, minCap: s.v0.cap + 4 });
        }
        acts.push({ op: "dispose", slot: "v0" });
      }
      if (mode === "random") {
        if (!s.v1) {
          acts.push({ op: "allocVec", slot: 1, len: 4, init: 30 });
        } else {
          acts.push({ op: "pushVec", slot: 1, val: 77 });
          acts.push({ op: "dispose", slot: "v1" });
        }
      }
      if (!s.a0) {
        acts.push({ op: "allocArena", bytes: 0 });
        if (mode === "random") acts.push({ op: "allocArena", bytes: 16 });
      } else {
        acts.push({ op: "dispose", slot: "a0" });
      }
      acts.push({ op: "multiUnwind" });
      if (mode === "random" && s.budgetStack.length > 0) {
        acts.push({ op: "multiUnwind" });
        acts.push({ op: "multiUnwind" });
      }
      return acts;
    },
    step(s, a) {
      if (a.op === "enterBudget") {
        const nextLim = resolveNextBudget(s, a.spec);
        const frame: BudgetFrame = {
          prevLiveLimit: s.liveLimit,
          prevTotalLimit: s.totalLimit,
          prevForbidAny: s.forbidAny,
        };
        return {
          next: {
            ...s,
            liveLimit: nextLim.liveLimit,
            totalLimit: nextLim.totalLimit,
            forbidAny: nextLim.forbidAny,
            budgetStack: [...s.budgetStack, frame],
          },
          outcome: ok(undefined),
        };
      }
      if (a.op === "exitBudget") {
        const top = s.budgetStack[s.budgetStack.length - 1]!;
        return {
          next: {
            ...s,
            liveLimit: top.prevLiveLimit,
            totalLimit: top.prevTotalLimit,
            forbidAny: top.prevForbidAny,
            budgetStack: s.budgetStack.slice(0, -1),
          },
          outcome: ok(undefined),
        };
      }
      if (a.op === "dispose") {
        const cur = s[a.slot]!;
        const bytes = a.slot === "a0" ? (cur as BudgetArenaSlot).bytes : (cur as BudgetVecSlot).cap * 4;
        const next = applyFree(s, bytes);
        return {
          next: { ...next, [a.slot]: undefined },
          outcome: ok(undefined),
        };
      }
      if (a.op === "allocVec") {
        const initCap = Math.max(4, a.len);
        const bytes = initCap * 4;
        if (!canAlloc(s, bytes)) return { next: s, outcome: trapped("T006") };
        const next = applyAlloc(s, bytes);
        const slotVal: BudgetVecSlot = {
          vals: Array.from({ length: a.len }, () => a.init),
          cap: initCap,
        };
        return {
          next: a.slot === 0 ? { ...next, v0: slotVal } : { ...next, v1: slotVal },
          outcome: ok(a.len),
        };
      }
      if (a.op === "allocArena") {
        if (!canAlloc(s, a.bytes)) return { next: s, outcome: trapped("T006") };
        const next = applyAlloc(s, a.bytes);
        return {
          next: { ...next, a0: { bytes: a.bytes } },
          outcome: ok(a.bytes),
        };
      }
      if (a.op === "pushVec") {
        const cur = (a.slot === 0 ? s.v0 : s.v1)!;
        if (cur.vals.length < cur.cap) {
          const updated: BudgetVecSlot = { vals: [...cur.vals, a.val], cap: cur.cap };
          return {
            next: a.slot === 0 ? { ...s, v0: updated } : { ...s, v1: updated },
            outcome: ok(updated.vals.length),
          };
        }
        const nextCap = cur.cap * 2;
        const oldBytes = cur.cap * 4;
        const newBytes = nextCap * 4;
        if (!canRealloc(s, oldBytes, newBytes)) {
          return { next: s, outcome: trapped("T006") };
        }
        const next = applyRealloc(s, oldBytes, newBytes);
        const updated: BudgetVecSlot = { vals: [...cur.vals, a.val], cap: nextCap };
        return {
          next: a.slot === 0 ? { ...next, v0: updated } : { ...next, v1: updated },
          outcome: ok(updated.vals.length),
        };
      }
      if (a.op === "reserveVec") {
        const cur = (a.slot === 0 ? s.v0 : s.v1)!;
        if (a.minCap <= cur.cap) {
          return { next: s, outcome: ok(cur.cap) };
        }
        const oldBytes = cur.cap * 4;
        const newBytes = a.minCap * 4;
        if (!canRealloc(s, oldBytes, newBytes)) {
          return { next: s, outcome: trapped("T006") };
        }
        const next = applyRealloc(s, oldBytes, newBytes);
        const updated: BudgetVecSlot = { vals: cur.vals, cap: a.minCap };
        return {
          next: a.slot === 0 ? { ...next, v0: updated } : { ...next, v1: updated },
          outcome: ok(a.minCap),
        };
      }
      if (a.op === "multiUnwind") {
        // Stage 1: v1 = Vec.filled<i32>(4, 11) -> 16B
        if (!canAlloc(s, 16)) return { next: s, outcome: trapped("T006") };
        let cur = applyAlloc(s, 16);
        // Stage 2: v2 = Vec.filled<i32>(8, 22) -> 32B
        if (!canAlloc(cur, 32)) {
          cur = applyFree(cur, 16);
          return { next: cur, outcome: trapped("T006") };
        }
        cur = applyAlloc(cur, 32);
        // Stage 3: a = Arena.create(16) -> 16B
        if (!canAlloc(cur, 16)) {
          cur = applyFree(applyFree(cur, 32), 16);
          return { next: cur, outcome: trapped("T006") };
        }
        cur = applyAlloc(cur, 16);
        // Stage 4: v1.push(33) realloc 16B -> 32B
        if (!canRealloc(cur, 16, 32)) {
          cur = applyFree(applyFree(applyFree(cur, 16), 32), 16);
          return { next: cur, outcome: trapped("T006") };
        }
        cur = applyRealloc(cur, 16, 32);
        // Normal exit drops a (16B), v2 (32B), v1 (32B)
        cur = applyFree(applyFree(applyFree(cur, 16), 32), 32);
        return { next: cur, outcome: ok(71) };
      }
      // multiUnwindRet: v1 (16B) -> v2 (32B) -> v1.push realloc (16B->32B) -> drop v2 (32B) -> return v1 (32B) into v0
      if (!canAlloc(s, 16)) return { next: s, outcome: trapped("T006") };
      let cur = applyAlloc(s, 16);
      if (!canAlloc(cur, 32)) {
        cur = applyFree(cur, 16);
        return { next: cur, outcome: trapped("T006") };
      }
      cur = applyAlloc(cur, 32);
      if (!canRealloc(cur, 16, 32)) {
        cur = applyFree(applyFree(cur, 32), 16);
        return { next: cur, outcome: trapped("T006") };
      }
      cur = applyRealloc(cur, 16, 32);
      cur = applyFree(cur, 32); // drop v2
      return {
        next: { ...cur, v0: { vals: [11, 11, 11, 11, 22], cap: 8 } },
        outcome: ok(5),
      };
    },
    invariants: [
      {
        name: "liveAllocsAndBytesMatchOwnedSlots",
        check: (s) => s.liveAllocs === slotCount(s) && s.liveBytes === slotBytes(s),
      },
      {
        name: "peakGeLiveAndCountersNonNegative",
        check: (s) =>
          s.liveAllocs >= 0 &&
          s.liveBytes >= 0 &&
          s.peakBytes >= s.liveBytes &&
          s.totalAllocs >= s.liveAllocs &&
          s.totalAllocBytes >= s.liveBytes &&
          s.totalReallocs >= 0,
      },
      {
        name: "nestedBudgetsOnlyTighten",
        check: (s) => {
          if (s.budgetStack.length === 0) {
            return s.liveLimit === -1 && s.totalLimit === -1 && !s.forbidAny;
          }
          const top = s.budgetStack[s.budgetStack.length - 1]!;
          if (top.prevForbidAny && !s.forbidAny) return false;
          if (top.prevLiveLimit >= 0 && (s.liveLimit < 0 || s.liveLimit > top.prevLiveLimit)) return false;
          if (top.prevTotalLimit >= 0 && (s.totalLimit < 0 || s.totalLimit > top.prevTotalLimit)) return false;
          return true;
        },
      },
    ],
  };
}

function budgetSpecToOpts(spec: BudgetSpec): { readonly maxLiveDelta?: number; readonly maxTotalBytes?: number } {
  switch (spec.kind) {
    case "forbid":
      return { maxTotalBytes: 0 };
    case "total":
      return { maxTotalBytes: spec.maxTotalBytes };
    case "live":
      return { maxLiveDelta: spec.maxLiveDelta };
    case "both":
      return { maxLiveDelta: spec.maxLiveDelta, maxTotalBytes: spec.maxTotalBytes };
    case "relaxAttempt":
      return { maxLiveDelta: 10_000, maxTotalBytes: 10_000 };
  }
}

function makeAllocBudgetTarget(
  name: string,
  addon: NativeAddon,
): MbtTarget<AllocBudgetState, AllocBudgetAction, AllocBudgetOutcome> {
  const inst = addon.createInstance({ trap });
  const alloc = createHostAlloc();
  // Drive the REAL production `createAllocBudgetController` from `test-runner.ts` rather than reimplementing it!
  const ctrl = createAllocBudgetController(
    () => inst[ALLOC_STATS_SYMBOL](),
    (liveLim, totalLim, forbidAny) => inst[SET_ALLOC_BUDGET_SYMBOL](liveLim, totalLim, forbidAny),
  );
  const stack: AllocBudgetPrev[] = [];
  let v0: Vec<number> | undefined;
  let v1: Vec<number> | undefined;
  let a0: Arena | undefined;
  let opSeq = 0;

  return {
    name,
    exec(a) {
      opSeq++;
      if (a.op === "enterBudget") {
        stack.push(ctrl.enter(budgetSpecToOpts(a.spec)));
        return ok(undefined);
      }
      if (a.op === "exitBudget") {
        ctrl.exit(stack.pop()!);
        return ok(undefined);
      }
      if (a.op === "dispose") {
        return captureOutcome(() => {
          if (a.slot === "v0") {
            v0!.dispose();
            v0 = undefined;
          } else if (a.slot === "v1") {
            v1!.dispose();
            v1 = undefined;
          } else {
            a0!.dispose();
            a0 = undefined;
          }
          return undefined;
        });
      }
      if (a.op === "allocVec") {
        return captureOutcome(() => {
          const v = inst.makeFilledVec!(alloc, a.len, a.init) as Vec<number>;
          if (a.slot === 0) v0 = v;
          else v1 = v;
          return v.length;
        });
      }
      if (a.op === "allocArena") {
        return captureOutcome(() => {
          a0 = inst.makeArena!(alloc, a.bytes) as Arena;
          return a0.capacity;
        });
      }
      if (a.op === "pushVec") {
        const target = (a.slot === 0 ? v0 : v1)!;
        // Alternate strict and managed push paths so BOTH are verified under tight budgets (incl. slice preservation on T006).
        if (opSeq % 2 === 0) {
          const preLen = target.length;
          const sl = target.borrowSlice(0, preLen);
          const out = captureOutcome(() => {
            target.push(a.val);
            return target.length;
          });
          if (sl.length !== preLen) {
            throw new Error(`Slice invalidated unexpectedly after managed push (outcome=${defaultFormat(out)})`);
          }
          return out;
        }
        return captureOutcome(() => inst.mutVecPush!(target, a.val) as number);
      }
      if (a.op === "reserveVec") {
        const target = (a.slot === 0 ? v0 : v1)!;
        if (opSeq % 2 === 0) {
          const preLen = target.length;
          const sl = target.borrowSlice(0, preLen);
          const out = captureOutcome(() => {
            target.reserve(a.minCap);
            return target.capacity;
          });
          if (sl.length !== preLen) {
            throw new Error(`Slice invalidated unexpectedly after managed reserve (outcome=${defaultFormat(out)})`);
          }
          return out;
        }
        return captureOutcome(() => inst.mutVecReserve!(target, a.minCap) as number);
      }
      if (a.op === "multiUnwind") {
        return captureOutcome(() => inst.budgetMultiUnwind!(alloc) as number);
      }
      return captureOutcome(() => {
        v0 = inst.budgetMultiUnwindRet!(alloc) as Vec<number>;
        return v0.length;
      });
    },
    checkInvariants(s) {
      const allocErr = checkAllocAccounting(inst, s.liveAllocs);
      if (allocErr) return allocErr;

      const st = inst[ALLOC_STATS_SYMBOL]();
      if (
        st.liveAllocs !== s.liveAllocs ||
        st.liveBytes !== s.liveBytes ||
        st.peakBytes !== s.peakBytes ||
        st.totalAllocs !== s.totalAllocs ||
        st.totalAllocBytes !== s.totalAllocBytes ||
        st.totalReallocs !== s.totalReallocs
      ) {
        return `allocStats=${defaultFormat(st)}, expected={liveAllocs:${s.liveAllocs},liveBytes:${s.liveBytes},peakBytes:${s.peakBytes},totalAllocs:${s.totalAllocs},totalAllocBytes:${s.totalAllocBytes},totalReallocs:${s.totalReallocs}}`;
      }
      const sites = inst[ALLOC_LEAK_SITES_SYMBOL]();
      if (sites.length !== s.liveAllocs) {
        return `allocLeakSites.length=${sites.length}, expected ${s.liveAllocs}`;
      }
      const siteBytesSum = sites.reduce((acc, x) => acc + x.bytes, 0);
      if (siteBytesSum !== s.liveBytes) {
        return `allocLeakSites bytes sum=${siteBytesSum}, expected ${s.liveBytes}`;
      }

      const checkVec = (label: string, h: Vec<number> | undefined, m: BudgetVecSlot | undefined): string | undefined => {
        if (!m) return undefined;
        if (!h) return `${label} missing concrete handle`;
        if (h.length !== m.vals.length || h.capacity !== m.cap) {
          return `${label} len/cap=(${h.length}/${h.capacity}), expected (${m.vals.length}/${m.cap})`;
        }
        for (let i = 0; i < m.vals.length; i++) {
          if (h.get(i) !== m.vals[i]) {
            return `${label}[${i}]=${h.get(i)}, expected ${m.vals[i]}`;
          }
        }
        return undefined;
      };
      const e0 = checkVec("v0", v0, s.v0);
      if (e0) return e0;
      const e1 = checkVec("v1", v1, s.v1);
      if (e1) return e1;
      if (s.a0 && (!a0 || a0.capacity !== s.a0.bytes)) {
        return `a0.capacity=${a0?.capacity}, expected ${s.a0.bytes}`;
      }
      return undefined;
    },
    dispose(clean) {
      inst[SET_ALLOC_BUDGET_SYMBOL](-1, -1, false);
      v0?.dispose();
      v1?.dispose();
      a0?.dispose();
      if (clean) {
        const err = checkAllocAccounting(inst, 0);
        if (err) throw new Error(`teardown leak on ${name}: ${err}`);
        const st = inst[ALLOC_STATS_SYMBOL]();
        if (st.liveBytes !== 0) {
          throw new Error(`teardown liveBytes=${st.liveBytes} on ${name}`);
        }
      }
    },
  };
}

export function registerAllocBudgetSuite(getFixtures: () => CompiledMbtFixtures, vt: VitestApi): void {
  const { describe, expect, test } = vt;
  describe("Suite 6: Allocation budget (withAllocBudget) & OOM T006 unwind state machine (C vs Wasm vs Model)", () => {
    test("exhaustive BFS + seeded random MBT: nested budgets, forbidAny, realloc preservation, multi-stage T006 unwind, exact allocStats/leakSites parity, and zero leaks", () => {
      const fixtures = getFixtures();
      interface BudgetWitnesses {
        multiStage1Trap: number;
        multiStage2Trap: number;
        multiStage3Trap: number;
        multiStage4Trap: number;
        multiSuccess: number;
        multiRetTrap: number;
        multiRetSuccess: number;
        reallocTrapPreserved: number;
        reallocSuccess: number;
        inCapPushUnderForbid: number;
        noopReserveUnderForbid: number;
        arena0UnderForbidTrap: number;
        arena0UnderZeroLiveOk: number;
        relaxAttemptHeldTight: number;
        exitBudget: number;
        exitRestoredAlloc: number;
        disposeRecoveredLiveDelta: number;
      }
      const makeCounter = (): BudgetWitnesses => ({
        multiStage1Trap: 0,
        multiStage2Trap: 0,
        multiStage3Trap: 0,
        multiStage4Trap: 0,
        multiSuccess: 0,
        multiRetTrap: 0,
        multiRetSuccess: 0,
        reallocTrapPreserved: 0,
        reallocSuccess: 0,
        inCapPushUnderForbid: 0,
        noopReserveUnderForbid: 0,
        arena0UnderForbidTrap: 0,
        arena0UnderZeroLiveOk: 0,
        relaxAttemptHeldTight: 0,
        exitBudget: 0,
        exitRestoredAlloc: 0,
        disposeRecoveredLiveDelta: 0,
      });

      const trackTarget = (
        name: string,
        addon: NativeAddon,
        w: BudgetWitnesses,
      ): MbtTarget<AllocBudgetState, AllocBudgetAction, AllocBudgetOutcome> => {
        const inner = makeAllocBudgetTarget(name, addon);
        let curState = makeAllocBudgetModel("random").init();
        let justRelaxedTight = false;
        let justExitedTrapBudget = false;
        let justDisposedUnderLiveLimit = false;
        return {
          ...inner,
          exec(a) {
            const before = curState;
            const { next } = makeAllocBudgetModel("random").step(before, a);
            const out = inner.exec(a);

            if (a.op === "enterBudget" && a.spec.kind === "relaxAttempt") {
              justRelaxedTight = before.forbidAny || before.totalLimit >= 0 || before.liveLimit >= 0;
            }
            if (a.op === "exitBudget") {
              w.exitBudget++;
              justExitedTrapBudget = before.forbidAny || before.totalLimit >= 0 || before.liveLimit >= 0;
            }
            if (a.op === "dispose" && before.liveLimit >= 0 && !before.forbidAny) {
              justDisposedUnderLiveLimit = true;
            }

            if (out.kind === "trap" && out.code === "T006" && justRelaxedTight) {
              w.relaxAttemptHeldTight++;
              justRelaxedTight = false;
            }
            if (
              out.kind === "ok" &&
              (a.op === "allocVec" || a.op === "multiUnwind" || a.op === "multiUnwindRet") &&
              justExitedTrapBudget
            ) {
              w.exitRestoredAlloc++;
              justExitedTrapBudget = false;
            }
            if (
              out.kind === "ok" &&
              (a.op === "allocVec" || a.op === "allocArena") &&
              justDisposedUnderLiveLimit &&
              before.liveLimit >= 0
            ) {
              w.disposeRecoveredLiveDelta++;
              justDisposedUnderLiveLimit = false;
            }

            if (a.op === "multiUnwind") {
              if (out.kind === "ok") {
                w.multiSuccess++;
              } else {
                const deltaAllocs = next.totalAllocs - before.totalAllocs;
                if (deltaAllocs === 0) w.multiStage1Trap++;
                else if (deltaAllocs === 1) w.multiStage2Trap++;
                else if (deltaAllocs === 2) w.multiStage3Trap++;
                else if (deltaAllocs === 3) w.multiStage4Trap++;
              }
            } else if (a.op === "multiUnwindRet") {
              if (out.kind === "ok") w.multiRetSuccess++;
              else w.multiRetTrap++;
            } else if (a.op === "pushVec") {
              const curV = a.slot === 0 ? before.v0 : before.v1;
              if (curV && curV.vals.length < curV.cap && before.forbidAny && out.kind === "ok") {
                w.inCapPushUnderForbid++;
              }
              if (curV && curV.vals.length === curV.cap) {
                if (out.kind === "trap" && out.code === "T006") w.reallocTrapPreserved++;
                else if (out.kind === "ok") w.reallocSuccess++;
              }
            } else if (a.op === "reserveVec") {
              const curV = a.slot === 0 ? before.v0 : before.v1;
              if (curV && a.minCap <= curV.cap && before.forbidAny && out.kind === "ok") {
                w.noopReserveUnderForbid++;
              } else if (curV && a.minCap > curV.cap) {
                if (out.kind === "trap" && out.code === "T006") w.reallocTrapPreserved++;
                else if (out.kind === "ok") w.reallocSuccess++;
              }
            } else if (a.op === "allocArena" && a.bytes === 0) {
              if (before.forbidAny && out.kind === "trap" && out.code === "T006") {
                w.arena0UnderForbidTrap++;
              } else if (!before.forbidAny && before.liveLimit === before.liveBytes && out.kind === "ok") {
                w.arena0UnderZeroLiveOk++;
              }
            }

            curState = next;
            return out;
          },
        };
      };

      const bfsW = makeCounter();
      const bfsStats = runExhaustiveMbt(
        makeAllocBudgetModel("bfs"),
        () => [
          trackTarget("C(Node-API)", fixtures.cAddon, bfsW),
          trackTarget("Wasm", fixtures.wasmAddon, bfsW),
        ],
        { maxDepth: 4, maxStates: 140, coverEdges: true, maxReplayTraces: 900 },
      );
      expect(bfsStats.leavesTruncated).toBe(false);
      expect(bfsStats.statesExplored).toBeGreaterThanOrEqual(80);
      expect(bfsStats.transitionsExplored).toBeGreaterThanOrEqual(600);
      expect(bfsW.multiStage1Trap).toBeGreaterThan(0);
      expect(bfsW.multiStage2Trap).toBeGreaterThan(0);
      expect(bfsW.multiStage3Trap).toBeGreaterThan(0);
      expect(bfsW.multiStage4Trap).toBeGreaterThan(0);
      expect(bfsW.multiSuccess).toBeGreaterThan(0);
      expect(bfsW.multiRetTrap).toBeGreaterThan(0);
      expect(bfsW.multiRetSuccess).toBeGreaterThan(0);
      expect(bfsW.reallocTrapPreserved).toBeGreaterThan(0);
      expect(bfsW.inCapPushUnderForbid).toBeGreaterThan(0);
      expect(bfsW.noopReserveUnderForbid).toBeGreaterThan(0);
      expect(bfsW.arena0UnderForbidTrap).toBeGreaterThan(0);
      expect(bfsW.relaxAttemptHeldTight).toBeGreaterThan(0);
      expect(bfsW.exitBudget).toBeGreaterThan(0);

      const randW = makeCounter();
      const randStats = runRandomMbt(
        makeAllocBudgetModel("random"),
        () => [
          trackTarget("C(Node-API)", fixtures.cAddon, randW),
          trackTarget("Wasm", fixtures.wasmAddon, randW),
        ],
        {
          seeds: Array.from({ length: 32 }, (_, i) => 7001 + i),
          steps: 55,
        },
      );
      expect(randStats.totalSteps).toBe(32 * 55);
      expect(randStats.uniqueStatesVisited).toBeGreaterThan(100);
      expect(randW.multiStage1Trap).toBeGreaterThan(0);
      expect(randW.multiStage2Trap).toBeGreaterThan(0);
      expect(randW.multiStage3Trap).toBeGreaterThan(0);
      expect(randW.multiStage4Trap).toBeGreaterThan(0);
      expect(randW.multiSuccess).toBeGreaterThan(0);
      expect(randW.reallocTrapPreserved).toBeGreaterThan(0);
      expect(randW.reallocSuccess).toBeGreaterThan(0);
      expect(randW.inCapPushUnderForbid).toBeGreaterThan(0);
      expect(randW.noopReserveUnderForbid).toBeGreaterThan(0);
      expect(randW.arena0UnderForbidTrap).toBeGreaterThan(0);
      expect(randW.arena0UnderZeroLiveOk).toBeGreaterThan(0);
      expect(randW.exitRestoredAlloc).toBeGreaterThan(0);
      expect(randW.disposeRecoveredLiveDelta).toBeGreaterThan(0);

      // Direct verification via real `@kw4r3n/triad-core/internal` `Test.withAllocBudget` + `createAllocBudgetController`:
      // covers T003 option validation, `{}`, `{ maxLiveDelta: 0 }` vs `0`, `Pool.create`, `Vec.filledZero` (`calloc`),
      // and managed `Vec.extendFromSlice` T006 preserving existing Vec & Slice on BOTH C and Wasm!
      for (const addon of [fixtures.cAddon, fixtures.wasmAddon]) {
        const inst = addon.createInstance({ trap });
        const alloc = createHostAlloc();
        const ctrl = createAllocBudgetController(
          () => inst[ALLOC_STATS_SYMBOL](),
          (l, tot, f) => inst[SET_ALLOC_BUDGET_SYMBOL](l, tot, f),
        );
        const t = new Test({
          allocStats: () => inst[ALLOC_STATS_SYMBOL](),
          withAllocBudget: ctrl.withAllocBudget,
        });
        expect(captureOutcome(() => t.withAllocBudget(-1, () => {}))).toEqual(trapped("T003"));
        expect(captureOutcome(() => t.withAllocBudget(1.5, () => {}))).toEqual(trapped("T003"));
        expect(captureOutcome(() => t.withAllocBudget({ maxLiveDelta: -2 }, () => {}))).toEqual(trapped("T003"));

        const baseV = inst.makeFilledVec!(alloc, 4, 11) as Vec<number>;
        const extSrc = inst.makeFilledVec!(alloc, 2, 22) as Vec<number>;
        const sl = baseV.borrowSlice(0, 4);
        try {
          // `{}` inherits outer budget (unlimited); `{ maxLiveDelta: 0 }` allows 0B Pool/Arena, rejects >0B calloc Vec
          t.withAllocBudget({}, () => {
            t.withAllocBudget({ maxLiveDelta: 0 }, () => {
              const p0 = inst.makePool!(alloc, 0) as Pool<number>;
              p0.dispose();
              expect(captureOutcome(() => inst.makeZeroVecI32!(alloc, 4))).toEqual(trapped("T006"));
              expect(captureOutcome(() => inst.makePool!(alloc, 4))).toEqual(trapped("T006"));
            });
            // `0` (forbidAny) rejects even 0B Pool.create & managed extendFromSlice realloc, preserving baseV & sl!
            t.withAllocBudget(0, () => {
              expect(captureOutcome(() => inst.makePool!(alloc, 0))).toEqual(trapped("T006"));
              expect(captureOutcome(() => baseV.extendFromSlice(extSrc))).toEqual(trapped("T006"));
            });
          });
          expect(baseV.length).toBe(4);
          expect(baseV.capacity).toBe(4);
          expect(sl.length).toBe(4);
          expect(sl.get(0)).toBe(11);
          // Budget fully restored after nested traps: calloc Vec & Pool(4) succeed cleanly!
          const zv = inst.makeZeroVecI32!(alloc, 4) as Vec<number>;
          const p4 = inst.makePool!(alloc, 4) as Pool<number>;
          expect(zv.get(0)).toBe(0);
          expect(p4.capacity).toBe(4);
          zv.dispose();
          p4.dispose();
        } finally {
          baseV.dispose();
          extSrc.dispose();
        }
        expect(checkAllocAccounting(inst, 0)).toBeUndefined();
        expect(inst[ALLOC_STATS_SYMBOL]().liveBytes).toBe(0);
      }
    }, 25_000);
  });
}
