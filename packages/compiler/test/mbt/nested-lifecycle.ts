// Suite 2B: Nested OwnedStruct, readonly OwnedStruct sliceEpoch-only bump, Option/Result atomic moves & JS getter reentrancy
import { trap, type OwnedStruct, type Slice, type Vec } from "@kw4r3n/triad-core";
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

type InnerHandle = OwnedStruct<{ leaf: Vec<number>; n: number }>;
type OuterHandle = OwnedStruct<{ mid: InnerHandle; tag: number }>;
type ReadonlyBoxHandle = OwnedStruct<{ readonly items: Vec<number>; count: number }>;

export interface NestedState {
  readonly topAlive: boolean;
  readonly topInst: number;
  readonly topEpoch: number;
  readonly topSliceEpoch: number;
  readonly midN: number;
  readonly leaf: readonly number[];
  readonly midView: { readonly inst: number; readonly epoch: number };
  readonly leafView: { readonly inst: number; readonly epoch: number };
  readonly leafSl: { readonly inst: number; readonly epoch: number; readonly sliceEpoch: number; readonly len: number } | undefined;
  readonly rbAlive: boolean;
  readonly rbInst: number;
  readonly rbEpoch: number;
  readonly rbSliceEpoch: number;
  readonly rbMutEpoch: number;
  readonly rbCount: number;
  readonly rbItems: readonly number[];
  readonly rbView: { readonly inst: number; readonly epoch: number };
  readonly rbSl:
    | { readonly inst: number; readonly epoch: number; readonly sliceEpoch: number; readonly mutEpoch: number; readonly len: number }
    | undefined;
  readonly spareAlive: boolean;
  readonly spare: readonly number[];
  readonly seq: number;
}

export type NestedAction =
  | { readonly op: "refreshNested" }
  | { readonly op: "overwriteLeafThroughMid" }
  | { readonly op: "overwriteMid" }
  | { readonly op: "mutInnerPush"; readonly v: number }
  | { readonly op: "popLeaf" }
  | { readonly op: "clearLeaf" }
  | { readonly op: "borrowLeafSlice" }
  | { readonly op: "disposeMidView" }
  | { readonly op: "disposeTop" }
  | { readonly op: "recreateTop" }
  | { readonly op: "mutReadonlyBox"; readonly inc: number }
  | { readonly op: "borrowRbSlice" }
  | { readonly op: "pushRbViaView"; readonly v: number }
  | { readonly op: "popRbViaView" }
  | { readonly op: "clearRbViaView" }
  | { readonly op: "moveSpareFailT003" }
  | { readonly op: "moveSpareViaResult"; readonly okFlag: boolean }
  | { readonly op: "moveSpareViaOption"; readonly someFlag: boolean }
  | { readonly op: "probeResultVecErr" }
  | { readonly op: "reentrantDisposeSpareInResultGetter" }
  | { readonly op: "reentrantPhase2DisposeSpare" }
  | { readonly op: "recreateSpare" }
  | { readonly op: "recreateRb" }
  | { readonly op: "disposeRb" };

export type NestedOutcome = Outcome<number | "ok" | "empty" | undefined>;

const isMidValid = (s: NestedState) =>
  s.topAlive && s.midView.inst === s.topInst && s.midView.epoch === s.topEpoch;
const isLeafViewValid = (s: NestedState) =>
  s.topAlive && s.leafView.inst === s.topInst && s.leafView.epoch === s.topEpoch;
const isLeafSlValid = (s: NestedState) =>
  s.leafSl !== undefined &&
  s.topAlive &&
  s.leafSl.inst === s.topInst &&
  s.leafSl.epoch === s.topEpoch &&
  s.leafSl.sliceEpoch === s.topSliceEpoch;
const isRbViewValid = (s: NestedState) =>
  s.rbAlive && s.rbView.inst === s.rbInst && s.rbView.epoch === s.rbEpoch;
const isRbSlValid = (s: NestedState) =>
  s.rbSl !== undefined &&
  s.rbAlive &&
  s.rbSl.inst === s.rbInst &&
  s.rbSl.epoch === s.rbEpoch &&
  s.rbSl.sliceEpoch === s.rbSliceEpoch;
const expectedAllocs = (s: NestedState) =>
  (s.topAlive ? 1 : 0) + (s.rbAlive ? 1 : 0) + (s.spareAlive ? 1 : 0);

export function makeNestedModel(
  mode: "bfs" | "random",
): StateMachineModel<NestedState, NestedAction, NestedOutcome> {
  return {
    name: `NestedReadonlyReentrancy(${mode})`,
    init: () => ({
      topAlive: true,
      topInst: 1,
      topEpoch: 1,
      topSliceEpoch: 1,
      midN: 10,
      leaf: [10, 10],
      midView: { inst: 1, epoch: 1 },
      leafView: { inst: 1, epoch: 1 },
      leafSl: undefined,
      rbAlive: true,
      rbInst: 1,
      rbEpoch: 1,
      rbSliceEpoch: 1,
      rbMutEpoch: 1,
      rbCount: 0,
      rbItems: [5, 5],
      rbView: { inst: 1, epoch: 1 },
      rbSl: undefined,
      spareAlive: true,
      spare: [33],
      seq: 1,
    }),
    stateKey: (s) =>
      [
        s.topAlive ? `T1${s.topInst > 1 ? "R" : "O"}(${s.leaf.length})` : `T0${s.topInst > 1 ? "R" : "O"}`,
        isMidValid(s) ? "m1" : "m0",
        isLeafViewValid(s) ? "l1" : "l0",
        isLeafSlValid(s) ? "ls1" : s.leafSl ? "ls0" : "ls-",
        s.rbAlive ? `R1${s.rbInst > 1 ? "R" : "O"}(${s.rbItems.length})` : `R0${s.rbInst > 1 ? "R" : "O"}`,
        isRbViewValid(s) ? "rv1" : "rv0",
        isRbSlValid(s) ? "rs1" : s.rbSl ? "rs0" : "rs-",
        s.spareAlive ? "P1" : "P0",
      ].join("|"),
    isActionEnabled: (s, a) => {
      if (a.op === "recreateTop") return !s.topAlive;
      if (a.op === "recreateRb") return !s.rbAlive;
      if (a.op === "recreateSpare") return !s.spareAlive;
      return true;
    },
    actions(s) {
      const acts: NestedAction[] = [];
      if (s.topAlive) {
        if (!isMidValid(s) || !isLeafViewValid(s)) acts.push({ op: "refreshNested" });
        acts.push({ op: "overwriteLeafThroughMid" });
        acts.push({ op: "overwriteMid" });
        if (s.leaf.length < 5) acts.push({ op: "mutInnerPush", v: 3 + (s.seq % 7) });
        acts.push({ op: "popLeaf" });
        if (mode === "random" || s.leaf.length > 0) acts.push({ op: "clearLeaf" });
        acts.push({ op: "borrowLeafSlice" });
        acts.push({ op: "disposeMidView" });
        acts.push({ op: "disposeTop" });
      } else {
        acts.push({ op: "recreateTop" });
        acts.push({ op: "overwriteMid" });
      }

      if (s.rbAlive) {
        acts.push({ op: "mutReadonlyBox", inc: 1 });
        acts.push({ op: "borrowRbSlice" });
        if (s.rbItems.length < 5) acts.push({ op: "pushRbViaView", v: 20 + (s.seq % 5) });
        acts.push({ op: "popRbViaView" });
        if (mode === "random" || s.rbItems.length > 0) acts.push({ op: "clearRbViaView" });
        acts.push({ op: "disposeRb" });
      } else {
        acts.push({ op: "recreateRb" });
        acts.push({ op: "mutReadonlyBox", inc: 1 });
      }

      acts.push({ op: "moveSpareFailT003" });
      acts.push({ op: "moveSpareViaResult", okFlag: true });
      acts.push({ op: "reentrantPhase2DisposeSpare" });
      acts.push({ op: "reentrantDisposeSpareInResultGetter" });
      if (mode === "random") {
        acts.push({ op: "moveSpareViaResult", okFlag: false });
        acts.push({ op: "moveSpareViaOption", someFlag: true });
        acts.push({ op: "moveSpareViaOption", someFlag: false });
        acts.push({ op: "probeResultVecErr" });
      } else if (!s.spareAlive) {
        acts.push({ op: "probeResultVecErr" });
      }
      if (!s.spareAlive) acts.push({ op: "recreateSpare" });
      return acts;
    },
    step(s, a) {
      switch (a.op) {
        case "refreshNested":
          if (!s.topAlive) return { next: s, outcome: trapped("T008") };
          return {
            next: {
              ...s,
              midView: { inst: s.topInst, epoch: s.topEpoch },
              leafView: { inst: s.topInst, epoch: s.topEpoch },
            },
            outcome: ok("ok"),
          };
        case "overwriteLeafThroughMid":
          if (!isMidValid(s) || !s.spareAlive) return { next: s, outcome: trapped("T008") };
          return {
            next: {
              ...s,
              leaf: [...s.spare],
              spare: [],
              spareAlive: false,
              topEpoch: s.topEpoch + 1,
              seq: s.seq + 1,
            },
            outcome: ok(undefined),
          };
        case "overwriteMid": {
          if (!s.topAlive) return { next: s, outcome: trapped("T008") };
          const nv = 50 + s.seq;
          return {
            next: {
              ...s,
              midN: nv,
              leaf: [nv],
              topEpoch: s.topEpoch + 1,
              seq: s.seq + 1,
            },
            outcome: ok(undefined),
          };
        }
        case "mutInnerPush":
          if (!isMidValid(s)) return { next: s, outcome: trapped("T008") };
          return {
            next: {
              ...s,
              midN: (s.midN + a.v) | 0,
              leaf: [...s.leaf, a.v],
              topEpoch: s.topEpoch + 1,
              topSliceEpoch: s.topSliceEpoch + 1,
              seq: s.seq + 1,
            },
            outcome: ok(s.leaf.length + 1),
          };
        case "popLeaf":
          if (!isLeafViewValid(s)) return { next: s, outcome: trapped("T008") };
          if (s.leaf.length === 0) return { next: s, outcome: ok(undefined) };
          return {
            next: {
              ...s,
              leaf: s.leaf.slice(0, -1),
              topSliceEpoch: s.topSliceEpoch + 1,
            },
            outcome: ok(s.leaf[s.leaf.length - 1]),
          };
        case "clearLeaf":
          if (!isLeafViewValid(s)) return { next: s, outcome: trapped("T008") };
          return {
            next: {
              ...s,
              leaf: [],
              topSliceEpoch: s.topSliceEpoch + 1,
            },
            outcome: ok(undefined),
          };
        case "borrowLeafSlice":
          if (!isLeafViewValid(s)) return { next: s, outcome: trapped("T008") };
          return {
            next: {
              ...s,
              leafSl: {
                inst: s.topInst,
                epoch: s.topEpoch,
                sliceEpoch: s.topSliceEpoch,
                len: Math.min(1, s.leaf.length),
              },
            },
            outcome: ok("ok"),
          };
        case "disposeMidView":
          return { next: s, outcome: trapped("T008") };
        case "disposeTop":
          return { next: { ...s, topAlive: false }, outcome: ok(undefined) };
        case "recreateTop":
          return {
            next: {
              ...s,
              topAlive: true,
              topInst: s.topInst + 1,
              topEpoch: 1,
              topSliceEpoch: 1,
              midN: 10,
              leaf: [10, 10],
            },
            outcome: ok("ok"),
          };
        case "mutReadonlyBox":
          if (!s.rbAlive) return { next: s, outcome: trapped("T008") };
          // ReadonlyBox has NO mutable owned fields, only contains Vec -> bumps sliceEpoch ONLY (NOT epoch)!
          return {
            next: {
              ...s,
              rbCount: (s.rbCount + a.inc) | 0,
              rbSliceEpoch: s.rbSliceEpoch + 1,
              rbMutEpoch: s.rbMutEpoch + 1,
            },
            outcome: ok((s.rbCount + a.inc) | 0),
          };
        case "borrowRbSlice":
          if (!isRbViewValid(s)) return { next: s, outcome: trapped("T008") };
          return {
            next: {
              ...s,
              rbSl: {
                inst: s.rbInst,
                epoch: s.rbEpoch,
                sliceEpoch: s.rbSliceEpoch,
                mutEpoch: s.rbMutEpoch,
                len: Math.min(2, s.rbItems.length),
              },
            },
            outcome: ok("ok"),
          };
        case "pushRbViaView":
          if (!isRbViewValid(s)) return { next: s, outcome: trapped("T008") };
          return {
            next: { ...s, rbItems: [...s.rbItems, a.v], seq: s.seq + 1 },
            outcome: ok(undefined),
          };
        case "popRbViaView":
          if (!isRbViewValid(s)) return { next: s, outcome: trapped("T008") };
          if (s.rbItems.length === 0) return { next: s, outcome: ok(undefined) };
          return {
            next: {
              ...s,
              rbItems: s.rbItems.slice(0, -1),
              rbSliceEpoch: s.rbSliceEpoch + 1,
            },
            outcome: ok(s.rbItems[s.rbItems.length - 1]),
          };
        case "clearRbViaView":
          if (!isRbViewValid(s)) return { next: s, outcome: trapped("T008") };
          return {
            next: {
              ...s,
              rbItems: [],
              rbSliceEpoch: s.rbSliceEpoch + 1,
            },
            outcome: ok(undefined),
          };
        case "disposeRb":
          return { next: { ...s, rbAlive: false }, outcome: ok(undefined) };
        case "recreateRb":
          return {
            next: {
              ...s,
              rbAlive: true,
              rbInst: s.rbInst + 1,
              rbEpoch: 1,
              rbSliceEpoch: 1,
              rbMutEpoch: 1,
              rbCount: 0,
              rbItems: [5, 5],
              rbView: { inst: s.rbInst + 1, epoch: 1 },
            },
            outcome: ok("ok"),
          };
        case "moveSpareFailT003":
          // Phase 1 checks spare first (T008 if dead), then fails on arg 2 (1.5 -> T003) leaving spare ALIVE!
          if (!s.spareAlive) return { next: s, outcome: trapped("T008") };
          return { next: s, outcome: trapped("T003") };
        case "moveSpareViaResult": {
          if (!a.okFlag) return { next: s, outcome: ok(-1) };
          if (!s.spareAlive) return { next: s, outcome: trapped("T008") };
          const sum = s.spare.reduce((acc, x) => (acc + x) | 0, 0);
          return { next: { ...s, spare: [], spareAlive: false }, outcome: ok(sum) };
        }
        case "moveSpareViaOption": {
          if (!a.someFlag) return { next: s, outcome: ok(-2) };
          if (!s.spareAlive) return { next: s, outcome: trapped("T008") };
          const sum = s.spare.reduce((acc, x) => (acc + x) | 0, 0);
          return { next: { ...s, spare: [], spareAlive: false }, outcome: ok(sum) };
        }
        case "probeResultVecErr":
          return { next: s, outcome: ok("empty") };
        case "reentrantDisposeSpareInResultGetter": {
          // Getter runs on `kind`, disposes `spare`, then Phase 1 value validation rejects dead `spare` with T008!
          return {
            next: s.spareAlive ? { ...s, spare: [], spareAlive: false } : s,
            outcome: trapped("T008"),
          };
        }
        case "reentrantPhase2DisposeSpare": {
          // True Phase 2 reentrancy: arg 0 (`spare`) passes Phase 1 and queues in `pendingMoves`,
          // then arg 1's `kind` getter disposes `spare`, so Phase 2 re-validation rejects it with T008!
          return {
            next: s.spareAlive ? { ...s, spare: [], spareAlive: false } : s,
            outcome: trapped("T008"),
          };
        }
        case "recreateSpare": {
          const v = 30 + s.seq;
          return {
            next: { ...s, spareAlive: true, spare: [v], seq: s.seq + 1 },
            outcome: ok("ok"),
          };
        }
      }
    },
    invariants: [
      {
        // Non-tautological lifecycle/monotonicity invariants: dead spare is cleared, ReadonlyBox never bumps
        // rbEpoch (remains 1), and no cached view or slice can reference a future instance or epoch.
        name: "nestedEpochMonotonicityAndReadonlyEpochStable",
        check: (s) =>
          (s.spareAlive || s.spare.length === 0) &&
          s.rbEpoch === 1 &&
          s.midView.inst <= s.topInst &&
          s.leafView.inst <= s.topInst &&
          s.rbView.inst <= s.rbInst &&
          (s.midView.inst < s.topInst || s.midView.epoch <= s.topEpoch) &&
          (s.leafView.inst < s.topInst || s.leafView.epoch <= s.topEpoch) &&
          (s.rbView.inst < s.rbInst || s.rbView.epoch <= s.rbEpoch) &&
          (!s.leafSl ||
            (s.leafSl.inst <= s.topInst &&
              (s.leafSl.inst < s.topInst ||
                (s.leafSl.epoch <= s.topEpoch && s.leafSl.sliceEpoch <= s.topSliceEpoch)))) &&
          (!s.rbSl ||
            (s.rbSl.inst <= s.rbInst &&
              (s.rbSl.inst < s.rbInst ||
                (s.rbSl.epoch <= s.rbEpoch &&
                  s.rbSl.sliceEpoch <= s.rbSliceEpoch &&
                  s.rbSl.mutEpoch <= s.rbMutEpoch)))),
      },
      {
        // Non-tautological safety property (exercised by popLeaf/clearLeaf/popRbViaView/clearRbViaView):
        // every epoch-valid slice MUST remain within its backing Vec length!
        name: "epochValidSlicesInBounds",
        check: (s) =>
          (!isLeafSlValid(s) || s.leafSl!.len <= s.leaf.length) &&
          (!isRbSlValid(s) || s.rbSl!.len <= s.rbItems.length),
      },
    ],
  };
}

export function registerNestedLifecycleSuite(
  getFixtures: () => CompiledMbtFixtures,
  vt: VitestApi,
): void {
  const { describe, expect, test } = vt;
  describe("Suite 2B: Nested OwnedStruct, readonly OwnedStruct, Option/Result atomic moves & reentrancy (C vs Wasm vs Model)", () => {
    test("exhaustive BFS + seeded random MBT: nested OwnedStruct (top.mid.leaf), readonly OwnedStruct sliceEpoch-only bump, Option/Result atomic moves, and JS getter reentrancy", () => {
      const fixtures = getFixtures();
      interface NestedWitnesses {
        nestedLeafOverwrite: number;
        nestedMidOverwrite: number;
        readonlyViewKeptWhileSliceInvalidated: number;
        atomicMovePreservedOnT003: number;
        reentrantResultGetterT008: number;
        reentrantPhase2T008: number;
        makeResultVecErr: number;
        shrinkLeafOrRb: number;
        recreateTop: number;
        postRecreateTop: number;
        recreateRb: number;
        postRecreateRb: number;
      }
      const makeWitnesses = (): NestedWitnesses => ({
        nestedLeafOverwrite: 0,
        nestedMidOverwrite: 0,
        readonlyViewKeptWhileSliceInvalidated: 0,
        atomicMovePreservedOnT003: 0,
        reentrantResultGetterT008: 0,
        reentrantPhase2T008: 0,
        makeResultVecErr: 0,
        shrinkLeafOrRb: 0,
        recreateTop: 0,
        postRecreateTop: 0,
        recreateRb: 0,
        postRecreateRb: 0,
      });
      const TOP_OPS = new Set<NestedAction["op"]>([
        "refreshNested",
        "overwriteLeafThroughMid",
        "overwriteMid",
        "mutInnerPush",
        "popLeaf",
        "clearLeaf",
        "borrowLeafSlice",
        "disposeMidView",
        "disposeTop",
      ]);
      const RB_OPS = new Set<NestedAction["op"]>([
        "mutReadonlyBox",
        "borrowRbSlice",
        "pushRbViaView",
        "popRbViaView",
        "clearRbViaView",
        "disposeRb",
      ]);

      const makeNestedTarget = (
        name: string,
        addon: NativeAddon,
        w: NestedWitnesses,
      ): MbtTarget<NestedState, NestedAction, NestedOutcome> => {
        const inst = addon.createInstance({ trap });
        const alloc = createHostAlloc();
        let top = inst.makeOuter!(alloc, 10) as OuterHandle;
        let midView = top.mid;
        let leafView = midView.leaf;
        let leafSl: Slice<number> | undefined = undefined;
        let rb = inst.makeReadonlyBox!(alloc, 5) as ReadonlyBoxHandle;
        let rbView = rb.items;
        let oldRbView: Vec<number> | undefined = undefined;
        let rbSl: Slice<number> | undefined = undefined;
        let spare = inst.makeFilledVec!(alloc, 1, 33) as Vec<number>;
        const allRoots: { dispose(): void }[] = [top, rb, spare];
        let seq = 1;
        let recreatedTop = false;
        let recreatedRb = false;

        return {
          name,
          exec(a) {
            if (recreatedTop && TOP_OPS.has(a.op)) w.postRecreateTop++;
            if (recreatedRb && RB_OPS.has(a.op)) w.postRecreateRb++;
            switch (a.op) {
              case "refreshNested":
                return captureOutcome(() => {
                  midView = top.mid;
                  leafView = midView.leaf;
                  return "ok" as const;
                });
              case "overwriteLeafThroughMid":
                return captureOutcome(() => {
                  midView.leaf = spare;
                  seq++;
                  w.nestedLeafOverwrite++;
                  return undefined;
                });
              case "overwriteMid":
                return captureOutcome(() => {
                  const fresh = inst.makeInner!(alloc, 50 + seq) as InnerHandle;
                  allRoots.push(fresh);
                  try {
                    top.mid = fresh;
                    seq++;
                    w.nestedMidOverwrite++;
                    return undefined;
                  } catch (e) {
                    // Clean up fresh handle if top was dead so we never leak on failed assignment!
                    fresh.dispose();
                    throw e;
                  }
                });
              case "mutInnerPush":
                return captureOutcome(() => {
                  const r = inst.mutInnerPush!(midView, a.v) as number;
                  seq++;
                  return r;
                });
              case "popLeaf":
                return captureOutcome(() => {
                  const r = leafView.pop();
                  if (r !== undefined) w.shrinkLeafOrRb++;
                  return r;
                });
              case "clearLeaf":
                return captureOutcome(() => {
                  leafView.clear();
                  w.shrinkLeafOrRb++;
                  return undefined;
                });
              case "borrowLeafSlice":
                return captureOutcome(() => {
                  leafSl = leafView.borrowSlice(0, Math.min(1, leafView.length));
                  return "ok" as const;
                });
              case "disposeMidView":
                return captureOutcome(() => {
                  midView.dispose();
                  return undefined;
                });
              case "disposeTop":
                return captureOutcome(() => {
                  top.dispose();
                  return undefined;
                });
              case "recreateTop":
                return captureOutcome(() => {
                  top = inst.makeOuter!(alloc, 10) as OuterHandle;
                  allRoots.push(top);
                  recreatedTop = true;
                  w.recreateTop++;
                  return "ok" as const;
                });
              case "mutReadonlyBox":
                return captureOutcome(() => inst.mutReadonlyBoxBump!(rb, a.inc) as number);
              case "borrowRbSlice":
                return captureOutcome(() => {
                  rbSl = rbView.borrowSlice(0, Math.min(2, rbView.length));
                  return "ok" as const;
                });
              case "pushRbViaView":
                return captureOutcome(() => {
                  rbView.push(a.v);
                  seq++;
                  return undefined;
                });
              case "popRbViaView":
                return captureOutcome(() => {
                  const r = rbView.pop();
                  if (r !== undefined) w.shrinkLeafOrRb++;
                  return r;
                });
              case "clearRbViaView":
                return captureOutcome(() => {
                  rbView.clear();
                  w.shrinkLeafOrRb++;
                  return undefined;
                });
              case "disposeRb":
                return captureOutcome(() => {
                  rb.dispose();
                  return undefined;
                });
              case "recreateRb":
                return captureOutcome(() => {
                  oldRbView = rbView;
                  rb = inst.makeReadonlyBox!(alloc, 5) as ReadonlyBoxHandle;
                  rbView = rb.items;
                  allRoots.push(rb);
                  recreatedRb = true;
                  w.recreateRb++;
                  return "ok" as const;
                });
              case "moveSpareFailT003": {
                const out = captureOutcome(() => inst.takeVecAndI32!(spare, 1.5) as number);
                if (out.kind === "trap" && out.code === "T003") w.atomicMovePreservedOnT003++;
                return out;
              }
              case "moveSpareViaResult":
                return captureOutcome(() =>
                  inst.takeResultVec!(
                    a.okFlag ? { kind: "ok", value: spare } : { kind: "err", error: "none" },
                  ) as number,
                );
              case "moveSpareViaOption":
                return captureOutcome(() => inst.takeOptionVec!(a.someFlag ? spare : undefined) as number);
              case "probeResultVecErr":
                return captureOutcome(() => {
                  const res = inst.makeResultVec!(alloc, false, 0) as
                    | { kind: "ok"; value: Vec<number> }
                    | { kind: "err"; error: "empty" };
                  if (res.kind !== "err") {
                    res.value.dispose();
                    throw new Error(`expected err Result<Vec>, got ${defaultFormat(res)}`);
                  }
                  w.makeResultVecErr++;
                  return res.error;
                });
              case "reentrantDisposeSpareInResultGetter": {
                const wasAlive = captureOutcome(() => spare.length).kind === "ok";
                const out = captureOutcome(() =>
                  inst.takeResultVec!({
                    get kind() {
                      spare.dispose();
                      return "ok";
                    },
                    value: spare,
                  }) as number,
                );
                // Only witness genuine live->reentrant-dispose transitions (not pre-dead T008).
                if (wasAlive && out.kind === "trap" && out.code === "T008") {
                  w.reentrantResultGetterT008++;
                }
                return out;
              }
              case "reentrantPhase2DisposeSpare": {
                const wasAlive = captureOutcome(() => spare.length).kind === "ok";
                let getterRan = false;
                const out = captureOutcome(() =>
                  inst.takeVecAndResultI32!(spare, {
                    get kind() {
                      getterRan = true;
                      spare.dispose();
                      return "ok";
                    },
                    value: 1,
                  }) as number,
                );
                if (wasAlive && !getterRan) {
                  throw new Error("expected arg 2 getter to execute after live arg 1 passed Phase 1");
                }
                if (!wasAlive && getterRan) {
                  throw new Error("expected dead arg 1 to trap T008 before arg 2 getter ran");
                }
                if (wasAlive && getterRan && out.kind === "trap" && out.code === "T008") {
                  w.reentrantPhase2T008++;
                }
                return out;
              }
              case "recreateSpare":
                return captureOutcome(() => {
                  const res = inst.makeResultVec!(alloc, true, 30 + seq) as
                    | { kind: "ok"; value: Vec<number> }
                    | { kind: "err"; error: "empty" };
                  if (res.kind !== "ok") throw new Error("expected ok Result<Vec>");
                  spare = res.value;
                  allRoots.push(spare);
                  seq++;
                  return "ok" as const;
                });
            }
          },
          checkInvariants(s) {
            const allocErr = checkAllocAccounting(inst, expectedAllocs(s));
            if (allocErr) return allocErr;

            if (s.topAlive) {
              if (top.tag !== 1) return `top.tag=${top.tag}, expected 1`;
              if (top.mid.n !== s.midN) return `top.mid.n=${top.mid.n}, expected ${s.midN}`;
              const curLeaf = top.mid.leaf;
              if (curLeaf.length !== s.leaf.length) return `top.mid.leaf.length=${curLeaf.length}, expected ${s.leaf.length}`;
              for (let i = 0; i < s.leaf.length; i++) {
                if (curLeaf.get(i) !== s.leaf[i]) return `top.mid.leaf[${i}]=${curLeaf.get(i)}, expected ${s.leaf[i]}`;
              }
            } else {
              const rTag = captureOutcome(() => top.tag);
              if (rTag.kind !== "trap" || rTag.code !== "T008") return `dead top.tag expected T008, got ${defaultFormat(rTag)}`;
              const rMid = captureOutcome(() => top.mid);
              if (rMid.kind !== "trap" || rMid.code !== "T008") return `dead top.mid expected T008, got ${defaultFormat(rMid)}`;
            }
            if (isMidValid(s)) {
              if (midView.n !== s.midN) return `valid midView.n=${midView.n}, expected ${s.midN}`;
            } else {
              const r = captureOutcome(() => midView.n);
              if (r.kind !== "trap" || r.code !== "T008") return `stale midView.n expected T008, got ${defaultFormat(r)}`;
            }
            if (isLeafViewValid(s)) {
              if (leafView.length !== s.leaf.length) return `valid leafView.length=${leafView.length}, expected ${s.leaf.length}`;
              for (let i = 0; i < s.leaf.length; i++) {
                if (leafView.get(i) !== s.leaf[i]) return `valid leafView[${i}]=${leafView.get(i)}, expected ${s.leaf[i]}`;
              }
            } else {
              const r = captureOutcome(() => leafView.length);
              if (r.kind !== "trap" || r.code !== "T008") return `stale leafView.length expected T008, got ${defaultFormat(r)}`;
            }
            if ((s.leafSl !== undefined) !== (leafSl !== undefined)) {
              return `leafSl presence mismatch: model=${s.leafSl !== undefined}, concrete=${leafSl !== undefined}`;
            }
            if (s.leafSl && leafSl) {
              if (isLeafSlValid(s)) {
                if (leafSl.length !== s.leafSl.len) {
                  return `valid leafSl.length=${leafSl.length}, expected ${s.leafSl.len}`;
                }
                for (let i = 0; i < s.leafSl.len; i++) {
                  if (leafSl.get(i) !== s.leaf[i]) {
                    return `valid leafSl[${i}]=${leafSl.get(i)}, expected ${s.leaf[i]}`;
                  }
                }
              } else {
                const r = captureOutcome(() => leafSl!.length);
                if (r.kind !== "trap" || r.code !== "T008") return `stale leafSl.length expected T008, got ${defaultFormat(r)}`;
              }
            }

            if (s.rbAlive) {
              if (rb.count !== s.rbCount) return `rb.count=${rb.count}, expected ${s.rbCount}`;
            } else {
              const rCnt = captureOutcome(() => rb.count);
              if (rCnt.kind !== "trap" || rCnt.code !== "T008") return `dead rb.count expected T008, got ${defaultFormat(rCnt)}`;
              const rIt = captureOutcome(() => rb.items);
              if (rIt.kind !== "trap" || rIt.code !== "T008") return `dead rb.items expected T008, got ${defaultFormat(rIt)}`;
            }
            if (oldRbView) {
              const rOld = captureOutcome(() => oldRbView!.length);
              if (rOld.kind !== "trap" || rOld.code !== "T008") {
                return `oldRbView resurrected after recreateRb: got ${defaultFormat(rOld)}`;
              }
            }
            // ReadonlyBox: verify view stays valid with exact elements while slice is invalidated by Mut<ReadonlyBox>!
            if (isRbViewValid(s)) {
              if (rbView.length !== s.rbItems.length) return `rbView.length=${rbView.length}, expected ${s.rbItems.length}`;
              for (let i = 0; i < s.rbItems.length; i++) {
                if (rbView.get(i) !== s.rbItems[i]) return `rbView[${i}]=${rbView.get(i)}, expected ${s.rbItems[i]}`;
              }
            } else {
              const r = captureOutcome(() => rbView.length);
              if (r.kind !== "trap" || r.code !== "T008") return `stale rbView.length expected T008, got ${defaultFormat(r)}`;
            }
            if ((s.rbSl !== undefined) !== (rbSl !== undefined)) {
              return `rbSl presence mismatch: model=${s.rbSl !== undefined}, concrete=${rbSl !== undefined}`;
            }
            if (s.rbSl && rbSl) {
              if (isRbSlValid(s)) {
                if (rbSl.length !== s.rbSl.len) return `valid rbSl.length=${rbSl.length}, expected ${s.rbSl.len}`;
                for (let i = 0; i < s.rbSl.len; i++) {
                  if (rbSl.get(i) !== s.rbItems[i]) return `valid rbSl[${i}]=${rbSl.get(i)}, expected ${s.rbItems[i]}`;
                }
              } else {
                const r = captureOutcome(() => rbSl!.length);
                if (r.kind !== "trap" || r.code !== "T008") {
                  return `invalidated rbSl.length expected T008, got ${defaultFormat(r)}`;
                }
                // Count witness strictly when rbView is alive on the SAME rbInst & rbEpoch AND
                // ONLY mutReadonlyBox bumped rbSliceEpoch/rbMutEpoch since borrow (zero pop/clear interference).
                if (
                  isRbViewValid(s) &&
                  s.rbSl.inst === s.rbInst &&
                  s.rbSl.epoch === s.rbEpoch &&
                  s.rbSl.sliceEpoch !== s.rbSliceEpoch &&
                  s.rbSl.mutEpoch !== s.rbMutEpoch &&
                  s.rbSliceEpoch - s.rbSl.sliceEpoch === s.rbMutEpoch - s.rbSl.mutEpoch
                ) {
                  w.readonlyViewKeptWhileSliceInvalidated++;
                }
              }
            }
            if (s.spareAlive) {
              if (spare.length !== s.spare.length) return `spare.length=${spare.length}, expected ${s.spare.length}`;
              for (let i = 0; i < s.spare.length; i++) {
                if (spare.get(i) !== s.spare[i]) return `spare[${i}]=${spare.get(i)}, expected ${s.spare[i]}`;
              }
            } else {
              const r = captureOutcome(() => spare.length);
              if (r.kind !== "trap" || r.code !== "T008") return `dead spare.length expected T008, got ${defaultFormat(r)}`;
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
      };

      const bfsW = makeWitnesses();
      const bfsStats = runExhaustiveMbt(
        makeNestedModel("bfs"),
        () => [
          makeNestedTarget("C(Node-API)", fixtures.cAddon, bfsW),
          makeNestedTarget("Wasm", fixtures.wasmAddon, bfsW),
        ],
        { maxDepth: 4, maxStates: 100, coverEdges: true, maxReplayTraces: 1100 },
      );
      expect(bfsStats.leavesTruncated).toBe(false);
      expect(bfsStats.statesExplored).toBeGreaterThanOrEqual(40);
      expect(bfsStats.transitionsReplayed / bfsStats.transitionsExplored).toBeGreaterThanOrEqual(0.9);
      expect(bfsW.recreateTop).toBeGreaterThan(0);
      expect(bfsW.postRecreateTop).toBeGreaterThan(0);
      expect(bfsW.recreateRb).toBeGreaterThan(0);
      expect(bfsW.postRecreateRb).toBeGreaterThan(0);
      expect(bfsW.nestedLeafOverwrite).toBeGreaterThan(0);
      expect(bfsW.nestedMidOverwrite).toBeGreaterThan(0);
      expect(bfsW.readonlyViewKeptWhileSliceInvalidated).toBeGreaterThan(0);
      expect(bfsW.atomicMovePreservedOnT003).toBeGreaterThan(0);
      expect(bfsW.reentrantResultGetterT008).toBeGreaterThan(0);
      expect(bfsW.reentrantPhase2T008).toBeGreaterThan(0);
      expect(bfsW.makeResultVecErr).toBeGreaterThan(0);
      expect(bfsW.shrinkLeafOrRb).toBeGreaterThan(0);

      const randW = makeWitnesses();
      const randStats = runRandomMbt(
        makeNestedModel("random"),
        () => [
          makeNestedTarget("C(Node-API)", fixtures.cAddon, randW),
          makeNestedTarget("Wasm", fixtures.wasmAddon, randW),
        ],
        { seeds: Array.from({ length: 16 }, (_, i) => 2501 + i), steps: 40 },
      );
      expect(randStats.totalSteps).toBe(16 * 40);
      expect(randW.nestedLeafOverwrite).toBeGreaterThan(0);
      expect(randW.nestedMidOverwrite).toBeGreaterThan(0);
      expect(randW.readonlyViewKeptWhileSliceInvalidated).toBeGreaterThan(0);
      expect(randW.atomicMovePreservedOnT003).toBeGreaterThan(0);
      expect(randW.reentrantResultGetterT008).toBeGreaterThan(0);
      expect(randW.reentrantPhase2T008).toBeGreaterThan(0);
      expect(randW.makeResultVecErr).toBeGreaterThan(0);
      expect(randW.shrinkLeafOrRb).toBeGreaterThan(0);
      expect(randW.recreateTop).toBeGreaterThan(0);
      expect(randW.postRecreateTop).toBeGreaterThan(0);
      expect(randW.recreateRb).toBeGreaterThan(0);
      expect(randW.postRecreateRb).toBeGreaterThan(0);
    }, 20_000);
  });
}
