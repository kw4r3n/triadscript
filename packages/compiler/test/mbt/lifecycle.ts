// Suite 2: Vec + Slice + OwnedStruct Handle Lifecycle, Views, Epochs, Overwrite, Move & T013
import { describe, expect, test } from "vitest";
import { createHostAlloc, trap, type OwnedStruct, type Slice, type Vec } from "@triad/core";
import { CHECK_SLICE_OVERLAP_SYMBOL, type NativeAddon } from "../../src/index.ts";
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

type BoxedHandle = OwnedStruct<{ tag: number; a: Vec<number>; b: Vec<number> }>;

interface ViewSpec {
  readonly field: "a" | "b";
  readonly instance: number;
  readonly epoch: number;
}

interface SliceSpec {
  readonly root: "st" | "extra";
  readonly field: "a" | "b" | "extra";
  readonly instance: number;
  readonly epoch: number;
  readonly sliceEpoch: number;
  readonly offset: number;
  readonly len: number;
}

interface LifecycleState {
  readonly stAlive: boolean;
  readonly stInstance: number;
  readonly stEpoch: number;
  readonly stSliceEpoch: number;
  readonly tag: number;
  readonly a: readonly number[];
  readonly b: readonly number[];
  readonly extraAlive: boolean;
  readonly extraInstance: number;
  readonly extraEpoch: number;
  readonly extraSliceEpoch: number;
  readonly extra: readonly number[];
  readonly viewA: ViewSpec | undefined;
  readonly viewB: ViewSpec | undefined;
  readonly sl1: SliceSpec | undefined;
  readonly sl2: SliceSpec | undefined;
}

type LifecycleAction =
  | { readonly op: "push"; readonly target: "a" | "b" | "extra"; readonly val: number }
  | { readonly op: "pushBatchA"; readonly count: number; readonly base: number }
  | { readonly op: "pop"; readonly target: "a" | "b" | "extra" }
  | { readonly op: "clear"; readonly target: "a" | "b" }
  | { readonly op: "refreshViews" }
  | {
      readonly op: "borrowSlice";
      readonly slot: 1 | 2;
      readonly src: "viewA" | "viewB" | "sl1" | "extra";
      readonly start: number;
      readonly end: number;
    }
  | { readonly op: "sliceGet"; readonly slot: 1 | 2; readonly idx: number }
  | { readonly op: "sliceSet"; readonly slot: 1 | 2; readonly idx: number; readonly val: number }
  | { readonly op: "sliceFill"; readonly slot: 1 | 2; readonly val: number }
  | { readonly op: "copySlice"; readonly dst: 1 | 2; readonly src: 1 | 2 }
  | { readonly op: "copyVecAndSlice"; readonly dstVec: "a" | "b"; readonly srcSlot: 1 | 2 }
  | { readonly op: "aliasMutVecAndSlice"; readonly sliceSlot: 1 | 2 }
  | { readonly op: "overwriteAWithExtra" }
  | { readonly op: "overwriteAWithViewB" }
  | { readonly op: "mutVecPush"; readonly val: number }
  | { readonly op: "mutVecClearTrap" }
  | { readonly op: "mutBoxSetTag"; readonly tag: number }
  | { readonly op: "consumeExtra" }
  | { readonly op: "recreateExtra" }
  | { readonly op: "recreateBox" }
  | { readonly op: "disposeViewA" }
  | { readonly op: "disposeRoot"; readonly root: "st" | "extra" };

type LifecycleOutcome = Outcome<number | undefined | "ok">;

function isViewValid(s: LifecycleState, v: ViewSpec | undefined): v is ViewSpec {
  return v !== undefined && s.stAlive && v.instance === s.stInstance && v.epoch === s.stEpoch;
}

function backingVec(s: LifecycleState, field: "a" | "b" | "extra"): readonly number[] {
  return field === "a" ? s.a : field === "b" ? s.b : s.extra;
}

function isSliceValid(s: LifecycleState, sl: SliceSpec | undefined): sl is SliceSpec {
  if (!sl) return false;
  if (sl.root === "st") {
    return (
      s.stAlive &&
      sl.instance === s.stInstance &&
      sl.epoch === s.stEpoch &&
      sl.sliceEpoch === s.stSliceEpoch
    );
  }
  return (
    s.extraAlive &&
    sl.instance === s.extraInstance &&
    sl.epoch === s.extraEpoch &&
    sl.sliceEpoch === s.extraSliceEpoch
  );
}

function slicesOverlap(a: SliceSpec, b: SliceSpec): boolean {
  if (a.root !== b.root || a.instance !== b.instance || a.field !== b.field) return false;
  if (a.len === 0 || b.len === 0) return false;
  return a.offset < b.offset + b.len && b.offset < a.offset + a.len;
}

function expectedLiveAllocs(s: LifecycleState): number {
  return (s.stAlive ? 2 : 0) + (s.extraAlive ? 1 : 0);
}

function sliceSummary(s: LifecycleState, sl: SliceSpec | undefined): string {
  if (!sl) return "-";
  const field = sl.field;
  return isSliceValid(s, sl) ? `${field}[${sl.offset}:${sl.offset + sl.len}]` : `DEAD(${field})`;
}

function makeLifecycleModel(
  mode: "bfs" | "random",
): StateMachineModel<LifecycleState, LifecycleAction, LifecycleOutcome> {
  const maxLen = mode === "bfs" ? 3 : 10; // random pushes past cap=4 to trigger real realloc!
  return {
    name: `HandleLifecycle(${mode})`,
    init: () => ({
      stAlive: true,
      stInstance: 1,
      stEpoch: 1,
      stSliceEpoch: 1,
      tag: 1,
      a: [10, 20],
      b: [30, 40],
      extraAlive: true,
      extraInstance: 1,
      extraEpoch: 1,
      extraSliceEpoch: 1,
      extra: [50, 60],
      viewA: { field: "a", instance: 1, epoch: 1 },
      viewB: { field: "b", instance: 1, epoch: 1 },
      sl1: undefined,
      sl2: undefined,
    }),
    stateKey(s) {
      return [
        s.stAlive ? "S1" : "S0",
        s.tag,
        `a(${s.a.length})`,
        `b(${s.b.length})`,
        s.extraAlive ? `E1(${s.extra.length})` : "E0",
        isViewValid(s, s.viewA) ? "vA1" : s.viewA ? "vA0" : "vA-",
        isViewValid(s, s.viewB) ? "vB1" : s.viewB ? "vB0" : "vB-",
        sliceSummary(s, s.sl1),
        sliceSummary(s, s.sl2),
      ].join("|");
    },
    isActionEnabled(s, a) {
      switch (a.op) {
        case "recreateExtra":
          return !s.extraAlive;
        case "recreateBox":
          return !s.stAlive;
        case "borrowSlice":
          if (a.src === "sl1") return s.sl1 !== undefined;
          if (a.src === "viewA") return s.viewA !== undefined;
          if (a.src === "viewB") return s.viewB !== undefined;
          return true;
        case "sliceGet":
        case "sliceSet":
        case "sliceFill":
          return a.slot === 1 ? s.sl1 !== undefined : s.sl2 !== undefined;
        case "copySlice":
          return s.sl1 !== undefined && s.sl2 !== undefined;
        case "copyVecAndSlice":
          return (
            (a.srcSlot === 1 ? s.sl1 !== undefined : s.sl2 !== undefined) &&
            (a.dstVec === "a" ? s.viewA !== undefined : s.viewB !== undefined)
          );
        case "aliasMutVecAndSlice":
          return s.viewA !== undefined && (a.sliceSlot === 1 ? s.sl1 !== undefined : s.sl2 !== undefined);
        default:
          return true;
      }
    },
    actions(s) {
      const acts: LifecycleAction[] = [];
      if (s.a.length < maxLen) acts.push({ op: "push", target: "a", val: 100 + s.a.length });
      if (mode === "random" && s.a.length < maxLen) {
        acts.push({ op: "pushBatchA", count: 3, base: 400 + s.a.length });
      }
      if (mode === "random" && s.b.length < maxLen) {
        acts.push({ op: "push", target: "b", val: 200 + s.b.length });
      }
      if (s.extra.length < maxLen) {
        acts.push({ op: "push", target: "extra", val: 300 + s.extra.length });
      }
      acts.push({ op: "pop", target: "a" });
      acts.push({ op: "clear", target: "a" });
      if (mode === "random") {
        acts.push({ op: "pop", target: "b" });
        acts.push({ op: "pop", target: "extra" });
        acts.push({ op: "clear", target: "b" });
      }
      if (s.stAlive && (!isViewValid(s, s.viewA) || !isViewValid(s, s.viewB))) {
        acts.push({ op: "refreshViews" });
      }

      // Borrow slices: valid disjoint, valid overlapping, empty [0,0], nested sub-slice, and OOB!
      if (s.viewA) {
        acts.push({ op: "borrowSlice", slot: 1, src: "viewA", start: 0, end: Math.min(2, s.a.length) });
        acts.push({
          op: "borrowSlice",
          slot: 2,
          src: "viewA",
          start: s.a.length >= 2 ? 1 : 0,
          end: s.a.length,
        });
        if (mode === "random") {
          acts.push({ op: "borrowSlice", slot: 2, src: "viewA", start: 0, end: 0 });
          acts.push({ op: "borrowSlice", slot: 1, src: "viewA", start: 0, end: s.a.length + 1 }); // T002
        }
      }
      if (s.viewB) {
        acts.push({ op: "borrowSlice", slot: 2, src: "viewB", start: 0, end: Math.min(2, s.b.length) });
      }
      if (s.sl1) {
        acts.push({ op: "borrowSlice", slot: 2, src: "sl1", start: 0, end: Math.min(1, s.sl1.len) });
        acts.push({ op: "sliceGet", slot: 1, idx: 0 });
        acts.push({ op: "sliceSet", slot: 1, idx: 0, val: 77 });
        if (mode === "random") {
          acts.push({ op: "sliceGet", slot: 1, idx: s.sl1.len }); // OOB T002 or stale T008
          acts.push({ op: "sliceFill", slot: 1, val: 88 });
        }
      }
      if (s.sl2) {
        acts.push({ op: "sliceGet", slot: 2, idx: 0 });
        if (mode === "random") acts.push({ op: "sliceSet", slot: 2, idx: 0, val: 99 });
      }
      if (s.sl1 && s.sl2) {
        acts.push({ op: "copySlice", dst: 1, src: 2 });
      }
      if (s.viewA && s.sl1) {
        acts.push({ op: "aliasMutVecAndSlice", sliceSlot: 1 });
        if (mode === "random") acts.push({ op: "copyVecAndSlice", dstVec: "a", srcSlot: 1 });
      }
      if (s.viewA && s.sl2) {
        acts.push({ op: "aliasMutVecAndSlice", sliceSlot: 2 });
        if (mode === "random") acts.push({ op: "copyVecAndSlice", dstVec: "b", srcSlot: 2 });
      }
      if (mode === "random") {
        acts.push({ op: "borrowSlice", slot: 2, src: "extra", start: 0, end: Math.min(2, s.extra.length) });
      }
      acts.push({ op: "overwriteAWithExtra" });
      acts.push({ op: "consumeExtra" });
      acts.push({ op: "disposeRoot", root: "extra" });
      if (!s.extraAlive) {
        acts.push({ op: "recreateExtra" });
      }
      if (!s.stAlive) {
        acts.push({ op: "recreateBox" });
      }
      if (s.viewB) acts.push({ op: "overwriteAWithViewB" });
      if (s.viewA) {
        acts.push({ op: "mutVecPush", val: 55 });
        acts.push({ op: "mutVecClearTrap" });
        acts.push({ op: "disposeViewA" });
      }
      acts.push({ op: "mutBoxSetTag", tag: (s.tag % 3) + 1 });
      acts.push({ op: "disposeRoot", root: "st" });
      return acts;
    },
    step(s, a) {
      switch (a.op) {
        case "push": {
          if (a.target === "extra") {
            if (!s.extraAlive) return { next: s, outcome: trapped("T008") };
            return { next: { ...s, extra: [...s.extra, a.val] }, outcome: ok(undefined) };
          }
          const view = a.target === "a" ? s.viewA : s.viewB;
          if (!isViewValid(s, view)) return { next: s, outcome: trapped("T008") };
          return a.target === "a"
            ? { next: { ...s, a: [...s.a, a.val] }, outcome: ok(undefined) }
            : { next: { ...s, b: [...s.b, a.val] }, outcome: ok(undefined) };
        }
        case "pushBatchA": {
          if (!isViewValid(s, s.viewA)) return { next: s, outcome: trapped("T008") };
          const added = Array.from({ length: a.count }, (_, i) => a.base + i);
          return { next: { ...s, a: [...s.a, ...added] }, outcome: ok(undefined) };
        }
        case "pop": {
          if (a.target === "extra") {
            if (!s.extraAlive) return { next: s, outcome: trapped("T008") };
            if (s.extra.length === 0) return { next: s, outcome: ok(undefined) };
            return {
              next: {
                ...s,
                extra: s.extra.slice(0, -1),
                extraSliceEpoch: s.extraSliceEpoch + 1,
              },
              outcome: ok(s.extra[s.extra.length - 1]),
            };
          }
          const view = a.target === "a" ? s.viewA : s.viewB;
          if (!isViewValid(s, view)) return { next: s, outcome: trapped("T008") };
          const vec = a.target === "a" ? s.a : s.b;
          if (vec.length === 0) return { next: s, outcome: ok(undefined) };
          const nextVec = vec.slice(0, -1);
          return {
            next: {
              ...s,
              ...(a.target === "a" ? { a: nextVec } : { b: nextVec }),
              stSliceEpoch: s.stSliceEpoch + 1,
            },
            outcome: ok(vec[vec.length - 1]),
          };
        }
        case "clear": {
          const view = a.target === "a" ? s.viewA : s.viewB;
          if (!isViewValid(s, view)) return { next: s, outcome: trapped("T008") };
          return {
            next: {
              ...s,
              ...(a.target === "a" ? { a: [] } : { b: [] }),
              stSliceEpoch: s.stSliceEpoch + 1,
            },
            outcome: ok(undefined),
          };
        }
        case "refreshViews": {
          if (!s.stAlive) return { next: s, outcome: trapped("T008") };
          return {
            next: {
              ...s,
              viewA: { field: "a", instance: s.stInstance, epoch: s.stEpoch },
              viewB: { field: "b", instance: s.stInstance, epoch: s.stEpoch },
            },
            outcome: ok("ok"),
          };
        }
        case "borrowSlice": {
          let created: SliceSpec;
          if (a.src === "viewA" || a.src === "viewB") {
            const v = a.src === "viewA" ? s.viewA : s.viewB;
            if (!isViewValid(s, v)) return { next: s, outcome: trapped("T008") };
            const vec = v.field === "a" ? s.a : s.b;
            if (a.start > a.end || a.end > vec.length) return { next: s, outcome: trapped("T002") };
            created = {
              root: "st",
              field: v.field,
              instance: s.stInstance,
              epoch: s.stEpoch,
              sliceEpoch: s.stSliceEpoch,
              offset: a.start,
              len: a.end - a.start,
            };
          } else if (a.src === "extra") {
            if (!s.extraAlive) return { next: s, outcome: trapped("T008") };
            if (a.start > a.end || a.end > s.extra.length) return { next: s, outcome: trapped("T002") };
            created = {
              root: "extra",
              field: "extra",
              instance: s.extraInstance,
              epoch: s.extraEpoch,
              sliceEpoch: s.extraSliceEpoch,
              offset: a.start,
              len: a.end - a.start,
            };
          } else {
            if (!isSliceValid(s, s.sl1)) return { next: s, outcome: trapped("T008") };
            if (a.start > a.end || a.end > s.sl1.len) return { next: s, outcome: trapped("T002") };
            created = {
              root: s.sl1.root,
              field: s.sl1.field,
              instance: s.sl1.instance,
              epoch: s.sl1.root === "st" ? s.stEpoch : s.extraEpoch,
              sliceEpoch: s.sl1.root === "st" ? s.stSliceEpoch : s.extraSliceEpoch,
              offset: s.sl1.offset + a.start,
              len: a.end - a.start,
            };
          }
          return {
            next: a.slot === 1 ? { ...s, sl1: created } : { ...s, sl2: created },
            outcome: ok("ok"),
          };
        }
        case "sliceGet": {
          const sl = a.slot === 1 ? s.sl1 : s.sl2;
          if (!isSliceValid(s, sl)) return { next: s, outcome: trapped("T008") };
          if (a.idx >= sl.len) return { next: s, outcome: trapped("T002") };
          return { next: s, outcome: ok(backingVec(s, sl.field)[sl.offset + a.idx]) };
        }
        case "sliceSet": {
          const sl = a.slot === 1 ? s.sl1 : s.sl2;
          if (!isSliceValid(s, sl)) return { next: s, outcome: trapped("T008") };
          if (a.idx >= sl.len) return { next: s, outcome: trapped("T002") };
          const copy = [...backingVec(s, sl.field)];
          copy[sl.offset + a.idx] = a.val;
          return {
            next:
              sl.field === "a"
                ? { ...s, a: copy }
                : sl.field === "b"
                  ? { ...s, b: copy }
                  : { ...s, extra: copy },
            outcome: ok(undefined),
          };
        }
        case "sliceFill": {
          const sl = a.slot === 1 ? s.sl1 : s.sl2;
          if (!isSliceValid(s, sl)) return { next: s, outcome: trapped("T008") };
          const copy = [...backingVec(s, sl.field)];
          for (let i = 0; i < sl.len; i++) copy[sl.offset + i] = a.val;
          return {
            next:
              sl.field === "a"
                ? { ...s, a: copy }
                : sl.field === "b"
                  ? { ...s, b: copy }
                  : { ...s, extra: copy },
            outcome: ok(undefined),
          };
        }
        case "copySlice": {
          const dst = a.dst === 1 ? s.sl1 : s.sl2;
          const src = a.src === 1 ? s.sl1 : s.sl2;
          if (!isSliceValid(s, dst) || !isSliceValid(s, src)) {
            return { next: s, outcome: trapped("T008") };
          }
          if (slicesOverlap(dst, src)) {
            return { next: s, outcome: trapped("T013") };
          }
          const n = Math.min(dst.len, src.len);
          const srcData = backingVec(s, src.field);
          const dstCopy = [...backingVec(s, dst.field)];
          for (let i = 0; i < n; i++) dstCopy[dst.offset + i] = srcData[src.offset + i]!;
          return {
            next:
              dst.field === "a"
                ? { ...s, a: dstCopy }
                : dst.field === "b"
                  ? { ...s, b: dstCopy }
                  : { ...s, extra: dstCopy },
            outcome: ok(n),
          };
        }
        case "copyVecAndSlice": {
          const view = a.dstVec === "a" ? s.viewA : s.viewB;
          const src = a.srcSlot === 1 ? s.sl1 : s.sl2;
          if (!isViewValid(s, view) || !isSliceValid(s, src)) {
            return { next: s, outcome: trapped("T008") };
          }
          const dstData = backingVec(s, a.dstVec);
          const dstAsSlice: SliceSpec = {
            root: "st",
            field: a.dstVec,
            instance: s.stInstance,
            epoch: s.stEpoch,
            sliceEpoch: s.stSliceEpoch,
            offset: 0,
            len: dstData.length,
          };
          if (slicesOverlap(dstAsSlice, src)) {
            return { next: s, outcome: trapped("T013") };
          }
          const n = Math.min(dstData.length, src.len);
          const srcData = backingVec(s, src.field);
          const dstCopy = [...dstData];
          for (let i = 0; i < n; i++) dstCopy[i] = srcData[src.offset + i]!;
          return {
            next: a.dstVec === "a" ? { ...s, a: dstCopy } : { ...s, b: dstCopy },
            outcome: ok(n),
          };
        }
        case "aliasMutVecAndSlice": {
          const sl = a.sliceSlot === 1 ? s.sl1 : s.sl2;
          if (!isViewValid(s, s.viewA) || !isSliceValid(s, sl)) {
            return { next: s, outcome: trapped("T008") };
          }
          // Same-container Mut<Vec> + Ref<Slice> aliasing traps T008 (even if slice is empty!).
          if (sl.root === "st" && sl.field === "a") {
            return { next: s, outcome: trapped("T008") };
          }
          // Disjoint field (`st.b`) or separate root (`extra`) succeeds and bumps ONLY `st.sliceEpoch`!
          const srcData = backingVec(s, sl.field);
          let sum = 0;
          for (let i = 0; i < sl.len; i++) sum = (sum + srcData[sl.offset + i]!) | 0;
          const nextA = [...s.a, sum];
          return {
            next: { ...s, a: nextA, stSliceEpoch: s.stSliceEpoch + 1 },
            outcome: ok(nextA.length),
          };
        }
        case "overwriteAWithExtra": {
          if (!s.stAlive || !s.extraAlive) {
            return { next: s, outcome: trapped("T008") };
          }
          return {
            next: {
              ...s,
              a: [...s.extra],
              extra: [],
              extraAlive: false,
              stEpoch: s.stEpoch + 1,
            },
            outcome: ok(undefined),
          };
        }
        case "overwriteAWithViewB": {
          // Assigning a parent-bound view (or same-root handle) to an OwnedStruct field MUST trap T008.
          return { next: s, outcome: trapped("T008") };
        }
        case "mutVecPush": {
          if (!isViewValid(s, s.viewA)) return { next: s, outcome: trapped("T008") };
          const nextA = [...s.a, a.val];
          return {
            next: { ...s, a: nextA, stSliceEpoch: s.stSliceEpoch + 1 },
            outcome: ok(nextA.length),
          };
        }
        case "mutVecClearTrap": {
          if (!isViewValid(s, s.viewA)) return { next: s, outcome: trapped("T008") };
          // Strict fn clears st.a, then panics T006; wrapper STILL bumps root sliceEpoch!
          return {
            next: { ...s, a: [], stSliceEpoch: s.stSliceEpoch + 1 },
            outcome: trapped("T006"),
          };
        }
        case "mutBoxSetTag": {
          if (!s.stAlive) return { next: s, outcome: trapped("T008") };
          // Boxed has mutable owned fields -> Mut<Boxed> bumps BOTH epoch and sliceEpoch!
          return {
            next: {
              ...s,
              tag: a.tag,
              stEpoch: s.stEpoch + 1,
              stSliceEpoch: s.stSliceEpoch + 1,
            },
            outcome: ok(a.tag),
          };
        }
        case "consumeExtra": {
          if (!s.extraAlive) return { next: s, outcome: trapped("T008") };
          let sum = 0;
          for (const x of s.extra) sum = (sum + x) | 0;
          return {
            next: { ...s, extra: [], extraAlive: false },
            outcome: ok(sum),
          };
        }
        case "recreateExtra": {
          if (s.extraAlive) return { next: s, outcome: ok("ok") };
          return {
            next: {
              ...s,
              extraAlive: true,
              extraInstance: s.extraInstance + 1,
              extraEpoch: 1,
              extraSliceEpoch: 1,
              extra: [70],
            },
            outcome: ok("ok"),
          };
        }
        case "recreateBox": {
          if (s.stAlive) return { next: s, outcome: ok("ok") };
          return {
            next: {
              ...s,
              stAlive: true,
              stInstance: s.stInstance + 1,
              stEpoch: 1,
              stSliceEpoch: 1,
              tag: 1,
              a: [10, 20],
              b: [30, 40],
            },
            outcome: ok("ok"),
          };
        }
        case "disposeViewA": {
          // Parent-bound views can NEVER be disposed -> always T008, parent untouched!
          return { next: s, outcome: trapped("T008") };
        }
        case "disposeRoot": {
          if (a.root === "st") {
            if (!s.stAlive) return { next: s, outcome: ok(undefined) };
            return { next: { ...s, stAlive: false }, outcome: ok(undefined) };
          }
          if (!s.extraAlive) return { next: s, outcome: ok(undefined) };
          return { next: { ...s, extraAlive: false }, outcome: ok(undefined) };
        }
      }
    },
    invariants: [
      {
        name: "nonNegativeExpectedAllocs",
        check: (s) => expectedLiveAllocs(s) >= 0 && expectedLiveAllocs(s) <= 3,
      },
      {
        // Non-tautological safety property: every epoch-valid slice MUST remain within its backing Vec!
        // Fails immediately if any shrinking transition forgets to bump sliceEpoch or epoch.
        name: "epochValidSliceInBounds",
        check: (s) =>
          (!isSliceValid(s, s.sl1) || s.sl1.offset + s.sl1.len <= backingVec(s, s.sl1.field).length) &&
          (!isSliceValid(s, s.sl2) || s.sl2.offset + s.sl2.len <= backingVec(s, s.sl2.field).length),
      },
    ],
  };
}

function makeLifecycleTarget(
  name: string,
  addon: NativeAddon,
): MbtTarget<LifecycleState, LifecycleAction, LifecycleOutcome> {
  const inst = addon.createInstance({ trap });
  const alloc = createHostAlloc();
  let st = inst.makeBox!(alloc) as BoxedHandle;
  st.a.push(10);
  st.a.push(20);
  st.b.push(30);
  st.b.push(40);
  let extra: Vec<number> = inst.makeVec!(alloc, 2) as Vec<number>;
  extra.push(50);
  extra.push(60);
  const allRoots: { dispose(): void }[] = [st, extra];
  let viewA: Vec<number> = st.a;
  let viewB: Vec<number> = st.b;
  let sl1: Slice<number> | undefined = undefined;
  let sl2: Slice<number> | undefined = undefined;

  return {
    name,
    exec(a) {
      switch (a.op) {
        case "push": {
          const v = a.target === "a" ? viewA : a.target === "b" ? viewB : extra;
          return captureOutcome(() => {
            v.push(a.val);
            return undefined;
          });
        }
        case "pushBatchA":
          return captureOutcome(() => {
            for (let i = 0; i < a.count; i++) viewA.push(a.base + i);
            return undefined;
          });
        case "pop": {
          const v = a.target === "a" ? viewA : a.target === "b" ? viewB : extra;
          return captureOutcome(() => v.pop());
        }
        case "clear": {
          const v = a.target === "a" ? viewA : viewB;
          return captureOutcome(() => {
            v.clear();
            return undefined;
          });
        }
        case "refreshViews":
          return captureOutcome(() => {
            viewA = st.a;
            viewB = st.b;
            return "ok" as const;
          });
        case "borrowSlice":
          return captureOutcome(() => {
            const target =
              a.src === "viewA" ? viewA : a.src === "viewB" ? viewB : a.src === "extra" ? extra : sl1!;
            const s = target.borrowSlice(a.start, a.end);
            if (a.slot === 1) sl1 = s;
            else sl2 = s;
            return "ok" as const;
          });
        case "sliceGet": {
          const sl = a.slot === 1 ? sl1! : sl2!;
          return captureOutcome(() => sl.get(a.idx));
        }
        case "sliceSet": {
          const sl = a.slot === 1 ? sl1! : sl2!;
          return captureOutcome(() => {
            sl.set(a.idx, a.val);
            return undefined;
          });
        }
        case "sliceFill": {
          const sl = a.slot === 1 ? sl1! : sl2!;
          return captureOutcome(() => {
            sl.fill(a.val);
            return undefined;
          });
        }
        case "copySlice": {
          const dst = a.dst === 1 ? sl1! : sl2!;
          const src = a.src === 1 ? sl1! : sl2!;
          return captureOutcome(() => inst.copySlice!(dst, src) as number);
        }
        case "copyVecAndSlice": {
          const dst = a.dstVec === "a" ? viewA : viewB;
          const src = a.srcSlot === 1 ? sl1! : sl2!;
          return captureOutcome(() => inst.copySlice!(dst, src) as number);
        }
        case "aliasMutVecAndSlice": {
          const sl = a.sliceSlot === 1 ? sl1! : sl2!;
          return captureOutcome(() => inst.aliasMutVecAndSlice!(viewA, sl) as number);
        }
        case "overwriteAWithExtra":
          return captureOutcome(() => {
            st.a = extra;
            return undefined;
          });
        case "overwriteAWithViewB":
          return captureOutcome(() => {
            st.a = viewB;
            return undefined;
          });
        case "mutVecPush":
          return captureOutcome(() => inst.mutVecPush!(viewA, a.val) as number);
        case "mutVecClearTrap":
          return captureOutcome(() => {
            inst.mutVecClearAndTrap!(viewA);
            return undefined;
          });
        case "mutBoxSetTag":
          return captureOutcome(() => inst.mutBoxSetTag!(st, a.tag) as number);
        case "consumeExtra":
          return captureOutcome(() => inst.consumeVecSum!(extra) as number);
        case "recreateExtra":
          return captureOutcome(() => {
            extra = inst.makeVec!(alloc, 2) as Vec<number>;
            extra.push(70);
            allRoots.push(extra);
            return "ok" as const;
          });
        case "recreateBox":
          return captureOutcome(() => {
            st = inst.makeBox!(alloc) as BoxedHandle;
            st.a.push(10);
            st.a.push(20);
            st.b.push(30);
            st.b.push(40);
            allRoots.push(st);
            return "ok" as const;
          });
        case "disposeViewA":
          return captureOutcome(() => {
            viewA.dispose();
            return undefined;
          });
        case "disposeRoot":
          return captureOutcome(() => {
            (a.root === "st" ? st : extra).dispose();
            return undefined;
          });
      }
    },
    checkInvariants(s) {
      const allocErr = checkAllocAccounting(inst, expectedLiveAllocs(s));
      if (allocErr) return allocErr;

      // Verify root OwnedStruct fields & views
      if (s.stAlive) {
        if (st.tag !== s.tag) return `st.tag=${st.tag}, expected ${s.tag}`;
        const curA = st.a;
        const curB = st.b;
        if (curA.length !== s.a.length) return `st.a.length=${curA.length}, expected ${s.a.length}`;
        for (let i = 0; i < s.a.length; i++) {
          if (curA.get(i) !== s.a[i]) return `st.a[${i}]=${curA.get(i)}, expected ${s.a[i]}`;
        }
        if (curB.length !== s.b.length) return `st.b.length=${curB.length}, expected ${s.b.length}`;
        for (let i = 0; i < s.b.length; i++) {
          if (curB.get(i) !== s.b[i]) return `st.b[${i}]=${curB.get(i)}, expected ${s.b[i]}`;
        }
      } else {
        const r = captureOutcome(() => st.tag);
        if (r.kind !== "trap" || r.code !== "T008") return `dead st.tag expected T008, got ${defaultFormat(r)}`;
      }

      // Verify stale views stay dead (no resurrection!)
      for (const [label, vSpec, vHandle] of [
        ["viewA", s.viewA, viewA],
        ["viewB", s.viewB, viewB],
      ] as const) {
        if (vSpec && !isViewValid(s, vSpec)) {
          const r = captureOutcome(() => vHandle.length);
          if (r.kind !== "trap" || r.code !== "T008") {
            return `stale ${label}.length expected T008, got ${defaultFormat(r)}`;
          }
        }
      }

      // Verify slices: valid ones match exact backing subrange; invalid ones stay dead (no resurrection!)
      for (const [label, slSpec, slHandle] of [
        ["sl1", s.sl1, sl1],
        ["sl2", s.sl2, sl2],
      ] as const) {
        if (!slSpec || !slHandle) continue;
        if (isSliceValid(s, slSpec)) {
          if (slHandle.length !== slSpec.len) {
            return `${label}.length=${slHandle.length}, expected ${slSpec.len}`;
          }
          const vec = backingVec(s, slSpec.field);
          for (let i = 0; i < slSpec.len; i++) {
            if (slHandle.get(i) !== vec[slSpec.offset + i]) {
              return `${label}[${i}]=${slHandle.get(i)}, expected ${vec[slSpec.offset + i]}`;
            }
          }
        } else {
          const r = captureOutcome(() => slHandle.length);
          if (r.kind !== "trap" || r.code !== "T008") {
            return `invalidated ${label}.length expected T008 (no resurrection!), got ${defaultFormat(r)}`;
          }
        }
      }

      // Verify managed CHECK_SLICE_OVERLAP_SYMBOL parity (T008 on stale, T013 on overlap, ok otherwise)
      if (s.sl1 && s.sl2 && sl1 && sl2) {
        const overlapRes = captureOutcome(() => {
          inst[CHECK_SLICE_OVERLAP_SYMBOL](sl1, sl2);
          return undefined;
        });
        if (!isSliceValid(s, s.sl1) || !isSliceValid(s, s.sl2)) {
          if (overlapRes.kind !== "trap" || overlapRes.code !== "T008") {
            return `CHECK_SLICE_OVERLAP_SYMBOL on stale slice expected T008, got ${defaultFormat(overlapRes)}`;
          }
        } else if (slicesOverlap(s.sl1, s.sl2)) {
          if (overlapRes.kind !== "trap" || overlapRes.code !== "T013") {
            return `CHECK_SLICE_OVERLAP_SYMBOL on overlapping slices expected T013, got ${defaultFormat(overlapRes)}`;
          }
        } else if (overlapRes.kind !== "ok") {
          return `CHECK_SLICE_OVERLAP_SYMBOL on disjoint slices unexpectedly trapped ${defaultFormat(overlapRes)}`;
        }
      }

      return undefined;
    },
    dispose(clean) {
      for (const r of allRoots) r.dispose();
      if (clean) {
        const err = checkAllocAccounting(inst, 0);
        if (err) throw new Error(`teardown leak on ${name}: ${err}`);
      }
    },
  };
}

export function registerLifecycleSuite(getFixtures: () => CompiledMbtFixtures): void {
  describe("Suite 2: Vec + Slice + OwnedStruct handle lifecycle & T013 state machine (C vs Wasm vs Model)", () => {
    test("exhaustive BFS + seeded random MBT: handle views, epoch/sliceEpoch invalidation, realloc, overwrite, T008/T013", () => {
      const fixtures = getFixtures();
      const observed = {
        t013: 0,
        t008: 0,
        t006: 0,
        t002: 0,
        disjointCopy: 0,
        aliasOk: 0,
        reallocWithLiveSlice: 0,
      };
      const trackTarget = (
        name: string,
        addon: NativeAddon,
      ): MbtTarget<LifecycleState, LifecycleAction, LifecycleOutcome> => {
        const inner = makeLifecycleTarget(name, addon);
        return {
          ...inner,
          exec(a) {
            const out = inner.exec(a);
            if (out.kind === "trap" && out.code === "T013") observed.t013++;
            if (out.kind === "trap" && out.code === "T008") observed.t008++;
            if (out.kind === "trap" && out.code === "T006") observed.t006++;
            if (out.kind === "trap" && out.code === "T002") observed.t002++;
            if ((a.op === "copySlice" || a.op === "copyVecAndSlice") && out.kind === "ok") {
              observed.disjointCopy++;
            }
            if (a.op === "aliasMutVecAndSlice" && out.kind === "ok") observed.aliasOk++;
            return out;
          },
          checkInvariants(s) {
            if (
              s.a.length >= 5 &&
              ((s.sl1?.field === "a" && isSliceValid(s, s.sl1)) || (s.sl2?.field === "a" && isSliceValid(s, s.sl2)))
            ) {
              observed.reallocWithLiveSlice++;
            }
            return inner.checkInvariants?.(s);
          },
        };
      };

      const bfsStats = runExhaustiveMbt(
        makeLifecycleModel("bfs"),
        () => [
          trackTarget("C(Node-API)", fixtures.cAddon),
          trackTarget("Wasm", fixtures.wasmAddon),
        ],
        { maxDepth: 4, maxStates: 140, coverEdges: true, maxReplayTraces: 300 },
      );
      expect(bfsStats.leavesTruncated).toBe(false);
      expect(bfsStats.statesExplored).toBeGreaterThanOrEqual(60);
      expect(bfsStats.transitionsExplored).toBeGreaterThanOrEqual(500);
      expect(bfsStats.stepsReplayed).toBeGreaterThanOrEqual(300);

      const randStats = runRandomMbt(
        makeLifecycleModel("random"),
        () => [
          trackTarget("C(Node-API)", fixtures.cAddon),
          trackTarget("Wasm", fixtures.wasmAddon),
        ],
        {
          seeds: Array.from({ length: 24 }, (_, i) => 2001 + i),
          steps: 50,
        },
      );
      expect(randStats.totalSteps).toBe(24 * 50);
      expect(randStats.uniqueStatesVisited).toBeGreaterThan(150);
      expect(observed.t013).toBeGreaterThan(0);
      expect(observed.t008).toBeGreaterThan(0);
      expect(observed.t006).toBeGreaterThan(0);
      expect(observed.t002).toBeGreaterThan(0);
      expect(observed.disjointCopy).toBeGreaterThan(0);
      expect(observed.aliasOk).toBeGreaterThan(0);
      expect(observed.reallocWithLiveSlice).toBeGreaterThan(0);
    });
  });
}
