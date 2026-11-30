// Suite 8: Resource.own / Resource.ownWith Static LIFO Unwind State Machine
// 1. Safe C vs Wasm differential BFS + random MBT (proves LIFO order via tight alloc-budget probes,
//    first-trap-wins, conditional take(), ensures T005, nested callee unwind, call_depth T006, 0 leaks).
// 2. Exact ordered global LIFO trace log BFS + random MBT on C Node-API (+ exported model for ASan replay).
import { trap, type RingPair, type RingRx, type RingTx, type TrapCode, type Vec } from "@kw4r3n/triad-core";
import { createHostAlloc } from "@kw4r3n/triad-core/internal";
import {
  ALLOC_STATS_SYMBOL,
  CONSUME_OWNED_STRUCT_SYMBOL,
  SET_ALLOC_BUDGET_SYMBOL,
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

export type CleanupTrapKind = 0 | 1 | 2; // 0=ok, 1=T001, 2=T006
export type MainExitMode = 0 | 1 | 2 | 3 | 4 | 5; // 0=normal, 1=earlyRet, 2=bodyT001, 3=bodyT006, 4=ensuresT005, 5=nestedCallee
export type LoopExitMode = 0 | 1 | 2 | 3 | 4 | 5; // 0=full, 1=continue, 2=break, 3=return, 4=bodyT001, 5=take

function cleanupTrapCode(tk: CleanupTrapKind): TrapCode | undefined {
  return tk === 1 ? "T001" : tk === 2 ? "T006" : undefined;
}

interface UnwindFrame {
  readonly id: number;
  readonly trapKind: CleanupTrapKind;
}

function unwindFrames(
  frames: readonly UnwindFrame[],
  initialTrap: TrapCode | undefined,
  log: number[],
): TrapCode | undefined {
  let activeTrap = initialTrap;
  for (let i = frames.length - 1; i >= 0; i--) {
    const f = frames[i]!;
    log.push(f.id);
    const ct = cleanupTrapCode(f.trapKind);
    if (activeTrap === undefined && ct !== undefined) {
      activeTrap = ct;
    }
  }
  return activeTrap;
}

export interface OrderedExecResult {
  readonly outcome: Outcome<number>;
  readonly log: readonly number[];
}

export function evalOrderedMain(
  depth: 1 | 2 | 3,
  t1: CleanupTrapKind,
  t2: CleanupTrapKind,
  t3: CleanupTrapKind,
  takeMask: number,
  exitMode: MainExitMode,
): OrderedExecResult {
  const frames: UnwindFrame[] = [];
  const log: number[] = [];
  if ((takeMask & 1) === 0) frames.push({ id: 1, trapKind: t1 });

  if (depth === 1) {
    if (exitMode === 2) {
      return { outcome: trapped(unwindFrames(frames, "T001", log)!), log };
    }
    if (exitMode === 3) {
      return { outcome: trapped(unwindFrames(frames, "T006", log)!), log };
    }
    if (exitMode === 5) {
      const calleeTrap = unwindFrames(
        [
          { id: 21, trapKind: t2 },
          { id: 22, trapKind: t3 },
        ],
        "T001",
        log,
      );
      return { outcome: trapped(unwindFrames(frames, calleeTrap, log)!), log };
    }
    const initTrap = exitMode === 4 ? ("T005" as const) : undefined;
    const finalTrap = unwindFrames(frames, initTrap, log);
    return { outcome: finalTrap ? trapped(finalTrap) : ok(71), log };
  }

  if (exitMode === 1 && depth === 2) {
    const finalTrap = unwindFrames(frames, undefined, log);
    return { outcome: finalTrap ? trapped(finalTrap) : ok(72), log };
  }

  if ((takeMask & 2) === 0) frames.push({ id: 2, trapKind: t2 });

  if (depth === 2) {
    if (exitMode === 2) {
      return { outcome: trapped(unwindFrames(frames, "T001", log)!), log };
    }
    if (exitMode === 3) {
      return { outcome: trapped(unwindFrames(frames, "T006", log)!), log };
    }
    if (exitMode === 5) {
      const calleeTrap = unwindFrames(
        [
          { id: 21, trapKind: 0 },
          { id: 22, trapKind: t3 },
        ],
        undefined,
        log,
      );
      const finalTrap = unwindFrames(frames, calleeTrap, log);
      return { outcome: finalTrap ? trapped(finalTrap) : ok(43), log };
    }
    const initTrap = exitMode === 4 ? ("T005" as const) : undefined;
    const finalTrap = unwindFrames(frames, initTrap, log);
    return { outcome: finalTrap ? trapped(finalTrap) : ok(73), log };
  }

  if (exitMode === 1) {
    const finalTrap = unwindFrames(frames, undefined, log);
    return { outcome: finalTrap ? trapped(finalTrap) : ok(74), log };
  }

  if ((takeMask & 4) === 0) frames.push({ id: 3, trapKind: t3 });

  if (exitMode === 2) {
    return { outcome: trapped(unwindFrames(frames, "T001", log)!), log };
  }
  if (exitMode === 3) {
    return { outcome: trapped(unwindFrames(frames, "T006", log)!), log };
  }
  if (exitMode === 5) {
    const calleeTrap = unwindFrames(
      [
        { id: 21, trapKind: 0 },
        { id: 22, trapKind: 2 },
      ],
      "T001",
      log,
    );
    return { outcome: trapped(unwindFrames(frames, calleeTrap, log)!), log };
  }
  const initTrap = exitMode === 4 ? ("T005" as const) : undefined;
  const finalTrap = unwindFrames(frames, initTrap, log);
  return { outcome: finalTrap ? trapped(finalTrap) : ok(75), log };
}

export function evalOrderedLoop(
  outerTrap: CleanupTrapKind,
  innerTrap: CleanupTrapKind,
  loopMode: LoopExitMode,
): OrderedExecResult {
  const log: number[] = [];
  const outerFrames: UnwindFrame[] = [{ id: 10, trapKind: outerTrap }];

  for (let i = 0; i < 3; i++) {
    const innerFrame: UnwindFrame = { id: 100 + i, trapKind: innerTrap };
    if (loopMode === 1 && i === 1) {
      const t = unwindFrames([innerFrame], undefined, log);
      if (t) return { outcome: trapped(unwindFrames(outerFrames, t, log)!), log };
      continue;
    }
    if (loopMode === 2 && i === 1) {
      const t = unwindFrames([innerFrame], undefined, log);
      if (t) return { outcome: trapped(unwindFrames(outerFrames, t, log)!), log };
      break;
    }
    if (loopMode === 3 && i === 1) {
      const t = unwindFrames([outerFrames[0]!, innerFrame], undefined, log);
      return { outcome: t ? trapped(t) : ok(111), log };
    }
    if (loopMode === 4 && i === 1) {
      const t = unwindFrames([outerFrames[0]!, innerFrame], "T001", log);
      return { outcome: trapped(t!), log };
    }
    if (loopMode === 5 && i === 1) {
      continue; // inner.take() skips cleanup for iteration 1!
    }
    const t = unwindFrames([innerFrame], undefined, log);
    if (t) return { outcome: trapped(unwindFrames(outerFrames, t, log)!), log };
  }

  const finalTrap = unwindFrames(outerFrames, undefined, log);
  return { outcome: finalTrap ? trapped(finalTrap) : ok(10), log };
}

// ---- Model 8A: Stateful Ordered Resource Unwind Machine (C Node-API & Pure C ASan Replay) ----

export interface ResourceOrderedState {
  readonly depth: 1 | 2 | 3;
  readonly t1: CleanupTrapKind;
  readonly t2: CleanupTrapKind;
  readonly t3: CleanupTrapKind;
  readonly takeMask: number;
  readonly exitMode: MainExitMode;
  readonly runs: number;
}

export type ResourceOrderedAction =
  | { readonly op: "setDepth"; readonly depth: 1 | 2 | 3 }
  | { readonly op: "setTraps"; readonly t1: CleanupTrapKind; readonly t2: CleanupTrapKind; readonly t3: CleanupTrapKind }
  | { readonly op: "toggleTake"; readonly bit: 1 | 2 | 4 }
  | { readonly op: "setExitMode"; readonly mode: MainExitMode }
  | { readonly op: "execMain" }
  | { readonly op: "execLoop"; readonly outerTrap: CleanupTrapKind; readonly innerTrap: CleanupTrapKind; readonly loopMode: LoopExitMode }
  | { readonly op: "execCallDepth"; readonly depth: 5 | 2200 };

export type ResourceOrderedOutcome = {
  readonly outcome: Outcome<number>;
  readonly log: readonly number[];
};

export function makeResourceOrderedModel(
  mode: "bfs" | "random",
): StateMachineModel<ResourceOrderedState, ResourceOrderedAction, ResourceOrderedOutcome> {
  return {
    name: `ResourceOrdered(${mode})`,
    init: () => ({
      depth: 3,
      t1: 0,
      t2: 0,
      t3: 0,
      takeMask: 0,
      exitMode: 0,
      runs: 0,
    }),
    stateKey(s) {
      return `d${s.depth}:t${s.t1}${s.t2}${s.t3}:m${s.takeMask}:e${s.exitMode}`;
    },
    actions(s) {
      const acts: ResourceOrderedAction[] = [];
      acts.push({ op: "execMain" });
      if (mode === "bfs") {
        if (s.depth !== 1) acts.push({ op: "setDepth", depth: 1 });
        if (s.depth !== 2) acts.push({ op: "setDepth", depth: 2 });
        if (s.depth !== 3) acts.push({ op: "setDepth", depth: 3 });
        acts.push({ op: "setTraps", t1: 0, t2: 2, t3: 0 });
        acts.push({ op: "setTraps", t1: 1, t2: 2, t3: 1 });
        acts.push({ op: "setTraps", t1: 0, t2: 0, t3: 2 });
        acts.push({ op: "toggleTake", bit: 2 });
        for (const em of [0, 1, 2, 3, 4, 5] as const) {
          if (em !== s.exitMode) acts.push({ op: "setExitMode", mode: em });
        }
        if (s.depth === 3 && s.takeMask === 0 && s.t1 === 0 && s.t2 === 0 && s.t3 === 0) {
          acts.push({ op: "execLoop", outerTrap: 0, innerTrap: 0, loopMode: 0 });
          acts.push({ op: "execLoop", outerTrap: 0, innerTrap: 0, loopMode: 1 });
          acts.push({ op: "execLoop", outerTrap: 0, innerTrap: 0, loopMode: 2 });
          acts.push({ op: "execLoop", outerTrap: 0, innerTrap: 0, loopMode: 3 });
          acts.push({ op: "execLoop", outerTrap: 2, innerTrap: 2, loopMode: 4 });
          acts.push({ op: "execLoop", outerTrap: 0, innerTrap: 0, loopMode: 5 });
          acts.push({ op: "execLoop", outerTrap: 1, innerTrap: 2, loopMode: 2 });
          acts.push({ op: "execCallDepth", depth: 5 });
          acts.push({ op: "execCallDepth", depth: 2200 });
        }
      } else {
        // Weight execMain so random walks execute scenarios frequently rather than spending most steps mutating config!
        for (let k = 0; k < 4; k++) acts.push({ op: "execMain" });
        for (const d of [1, 2, 3] as const) acts.push({ op: "setDepth", depth: d });
        const trapCombos: readonly [CleanupTrapKind, CleanupTrapKind, CleanupTrapKind][] = [
          [0, 0, 0],
          [0, 0, 0],
          [0, 0, 2],
          [0, 2, 0],
          [2, 0, 0],
          [1, 2, 0],
          [0, 1, 2],
          [2, 1, 2],
        ];
        for (const [t1, t2, t3] of trapCombos) acts.push({ op: "setTraps", t1, t2, t3 });
        for (const bit of [1, 2, 4] as const) acts.push({ op: "toggleTake", bit });
        for (const em of [0, 0, 1, 2, 3, 4, 5] as const) acts.push({ op: "setExitMode", mode: em });
        for (const lm of [0, 1, 2, 3, 4, 5] as const) {
          acts.push({ op: "execLoop", outerTrap: (lm % 3) as CleanupTrapKind, innerTrap: ((lm + 1) % 3) as CleanupTrapKind, loopMode: lm });
        }
        acts.push({ op: "execCallDepth", depth: 5 });
        acts.push({ op: "execCallDepth", depth: 2200 });
      }
      return acts;
    },
    step(s, a) {
      if (a.op === "setDepth") return { next: { ...s, depth: a.depth }, outcome: { outcome: ok(0), log: [] } };
      if (a.op === "setTraps") {
        return {
          next: { ...s, t1: a.t1, t2: a.t2, t3: a.t3 },
          outcome: { outcome: ok(0), log: [] },
        };
      }
      if (a.op === "toggleTake") {
        return { next: { ...s, takeMask: s.takeMask ^ a.bit }, outcome: { outcome: ok(0), log: [] } };
      }
      if (a.op === "setExitMode") {
        return { next: { ...s, exitMode: a.mode }, outcome: { outcome: ok(0), log: [] } };
      }
      if (a.op === "execMain") {
        const res = evalOrderedMain(s.depth, s.t1, s.t2, s.t3, s.takeMask, s.exitMode);
        return { next: { ...s, runs: s.runs + 1 }, outcome: res };
      }
      if (a.op === "execLoop") {
        const res = evalOrderedLoop(a.outerTrap, a.innerTrap, a.loopMode);
        return { next: { ...s, runs: s.runs + 1 }, outcome: res };
      }
      // execCallDepth
      if (a.depth === 5) {
        return { next: { ...s, runs: s.runs + 1 }, outcome: { outcome: ok(5), log: [2, 1] } };
      }
      return { next: { ...s, runs: s.runs + 1 }, outcome: { outcome: trapped("T006"), log: [2, 1] } };
    },
    invariants: [
      {
        name: "validScenarioParams",
        check: (s) =>
          (s.depth === 1 || s.depth === 2 || s.depth === 3) &&
          s.takeMask >= 0 &&
          s.takeMask <= 7 &&
          s.exitMode >= 0 &&
          s.exitMode <= 5,
      },
    ],
  };
}

function drainRing(rx: RingRx<number>): number[] {
  const out: number[] = [];
  for (;;) {
    const v = rx.pop();
    if (v === undefined) break;
    out.push(v);
  }
  return out;
}

function makeResourceOrderedTarget(
  addon: NativeAddon,
  onOutcome?: (a: ResourceOrderedAction, s: ResourceOrderedState, res: ResourceOrderedOutcome) => void,
): MbtTarget<ResourceOrderedState, ResourceOrderedAction, ResourceOrderedOutcome> {
  const inst = addon.createInstance({ trap });
  const alloc = createHostAlloc();
  let cfg: ResourceOrderedState = makeResourceOrderedModel("random").init();

  return {
    name: "C(OrderedResourceLIFO)",
    exec(a) {
      if (a.op === "setDepth") {
        cfg = { ...cfg, depth: a.depth };
        return { outcome: ok(0), log: [] };
      }
      if (a.op === "setTraps") {
        cfg = { ...cfg, t1: a.t1, t2: a.t2, t3: a.t3 };
        return { outcome: ok(0), log: [] };
      }
      if (a.op === "toggleTake") {
        cfg = { ...cfg, takeMask: cfg.takeMask ^ a.bit };
        return { outcome: ok(0), log: [] };
      }
      if (a.op === "setExitMode") {
        cfg = { ...cfg, exitMode: a.mode };
        return { outcome: ok(0), log: [] };
      }

      const pair = inst.makeResRing!(alloc, 16) as RingPair<number>;
      const { tx, rx } = inst[CONSUME_OWNED_STRUCT_SYMBOL]!(pair) as { tx: RingTx<number>; rx: RingRx<number> };
      let res: ResourceOrderedOutcome;
      try {
        if (a.op === "execMain") {
          const out = captureOutcome(() => {
            const v = inst.resOrderedMain!(
              alloc,
              tx,
              cfg.depth,
              cfg.t1,
              cfg.t2,
              cfg.t3,
              cfg.takeMask,
              cfg.exitMode,
            ) as Vec<number>;
            try {
              return v.get(0);
            } finally {
              v.dispose();
            }
          });
          res = { outcome: out, log: drainRing(rx) };
        } else if (a.op === "execLoop") {
          const out = captureOutcome(
            () => inst.resOrderedLoop!(alloc, tx, a.outerTrap, a.innerTrap, a.loopMode) as number,
          );
          res = { outcome: out, log: drainRing(rx) };
        } else {
          const out = captureOutcome(() => inst.resOrderedCallDepth!(alloc, tx, a.depth) as number);
          res = { outcome: out, log: drainRing(rx) };
        }
      } finally {
        rx.dispose();
      }
      onOutcome?.(a, cfg, res);
      return res;
    },
    checkInvariants() {
      const allocErr = checkAllocAccounting(inst, 0);
      if (allocErr) return allocErr;
      const st = inst[ALLOC_STATS_SYMBOL]();
      if (st.liveBytes !== 0) return `liveBytes=${st.liveBytes}, expected 0 after resource unwind`;
      return undefined;
    },
    dispose(clean) {
      if (clean) {
        const allocErr = checkAllocAccounting(inst, 0);
        if (allocErr) throw new Error(`teardown leak on C(OrderedResourceLIFO): ${allocErr}`);
      }
    },
  };
}

// ---- Model 8B: Safe C vs Wasm Differential Resource LIFO Unwind + Budget-Ordered LIFO Proof ----

interface SafeResourceState {
  readonly depth: 1 | 2 | 3;
  readonly t1: CleanupTrapKind;
  readonly t2: CleanupTrapKind;
  readonly t3: CleanupTrapKind;
  readonly takeMask: number;
  readonly exitMode: MainExitMode;
  readonly probeCap: 0 | 1 | 2; // 0=off, 1=allow 1st LIFO cleanup probe (proves r3 first!), 2=allow 1st+2nd LIFO probes (proves r3->r2 before r1!)
}

type SafeResourceAction =
  | { readonly op: "setDepth"; readonly depth: 1 | 2 | 3 }
  | { readonly op: "setTraps"; readonly t1: CleanupTrapKind; readonly t2: CleanupTrapKind; readonly t3: CleanupTrapKind }
  | { readonly op: "toggleTake"; readonly bit: 1 | 2 | 4 }
  | { readonly op: "setExitMode"; readonly mode: MainExitMode }
  | { readonly op: "setProbeCap"; readonly cap: 0 | 1 | 2 }
  | { readonly op: "execSafe" }
  | { readonly op: "execCallDepth"; readonly depth: 5 | 2200 };

interface SafeResourceOutcome {
  readonly outcome: Outcome<number>;
  readonly ran1: readonly number[];
  readonly ran2: readonly number[];
  readonly ran3: readonly number[];
}

function evalSafeMain(s: SafeResourceState): SafeResourceOutcome {
  const ran1: number[] = [];
  const ran2: number[] = [];
  const ran3: number[] = [];
  const pushTo = (id: number): void => {
    if (id === 1) ran1.push(1);
    else if (id === 2) ran2.push(2);
    else if (id === 3) ran3.push(3);
    else if (id === 21) {
      // Nested callee uses tx2 when depth===1, tx3 when depth===2
      if (s.depth === 1) ran2.push(21);
      else ran3.push(21);
    }
  };

  // In budget-probe mode (`probeCap > 0`), only the first `probeCap` LIFO cleanups succeed their 16B probe alloc!
  // Subsequent cleanups trap T006 BEFORE pushing to their RingTx!
  let probesRemaining = s.probeCap > 0 ? s.probeCap : 99;
  const unwindSafe = (frames: readonly UnwindFrame[], initTrap: TrapCode | undefined): TrapCode | undefined => {
    let activeTrap = initTrap;
    for (let i = frames.length - 1; i >= 0; i--) {
      const f = frames[i]!;
      if (s.probeCap > 0 && f.id <= 3) {
        if (probesRemaining > 0) {
          probesRemaining--;
          pushTo(f.id);
          const ct = cleanupTrapCode(f.trapKind);
          if (activeTrap === undefined && ct !== undefined) activeTrap = ct;
        } else {
          // Budget T006 traps before pushing to tx!
          if (activeTrap === undefined) activeTrap = "T006";
        }
      } else {
        pushTo(f.id);
        const ct = cleanupTrapCode(f.trapKind);
        if (activeTrap === undefined && ct !== undefined) activeTrap = ct;
      }
    }
    return activeTrap;
  };

  const frames: UnwindFrame[] = [];
  if ((s.takeMask & 1) === 0) frames.push({ id: 1, trapKind: s.t1 });

  if (s.depth === 1) {
    if (s.exitMode === 2) return { outcome: trapped(unwindSafe(frames, "T001")!), ran1, ran2, ran3 };
    if (s.exitMode === 3) return { outcome: trapped(unwindSafe(frames, "T006")!), ran1, ran2, ran3 };
    if (s.exitMode === 5) {
      const ct = unwindSafe([{ id: 21, trapKind: s.t2 }], "T001");
      return { outcome: trapped(unwindSafe(frames, ct)!), ran1, ran2, ran3 };
    }
    const finalTrap = unwindSafe(frames, s.exitMode === 4 ? "T005" : undefined);
    return { outcome: finalTrap ? trapped(finalTrap) : ok(71), ran1, ran2, ran3 };
  }

  if (s.exitMode === 1 && s.depth === 2) {
    const finalTrap = unwindSafe(frames, undefined);
    return { outcome: finalTrap ? trapped(finalTrap) : ok(72), ran1, ran2, ran3 };
  }

  if ((s.takeMask & 2) === 0) frames.push({ id: 2, trapKind: s.t2 });

  if (s.depth === 2) {
    if (s.exitMode === 2) return { outcome: trapped(unwindSafe(frames, "T001")!), ran1, ran2, ran3 };
    if (s.exitMode === 3) return { outcome: trapped(unwindSafe(frames, "T006")!), ran1, ran2, ran3 };
    if (s.exitMode === 5) {
      const ct = unwindSafe([{ id: 21, trapKind: s.t3 }], undefined);
      const finalTrap = unwindSafe(frames, ct);
      return { outcome: finalTrap ? trapped(finalTrap) : ok(21), ran1, ran2, ran3 };
    }
    const finalTrap = unwindSafe(frames, s.exitMode === 4 ? "T005" : undefined);
    return { outcome: finalTrap ? trapped(finalTrap) : ok(73), ran1, ran2, ran3 };
  }

  if (s.exitMode === 1) {
    const finalTrap = unwindSafe(frames, undefined);
    return { outcome: finalTrap ? trapped(finalTrap) : ok(74), ran1, ran2, ran3 };
  }

  if ((s.takeMask & 4) === 0) frames.push({ id: 3, trapKind: s.t3 });

  if (s.exitMode === 2) return { outcome: trapped(unwindSafe(frames, "T001")!), ran1, ran2, ran3 };
  if (s.exitMode === 3) return { outcome: trapped(unwindSafe(frames, "T006")!), ran1, ran2, ran3 };
  const finalTrap = unwindSafe(frames, s.exitMode === 4 ? "T005" : undefined);
  return { outcome: finalTrap ? trapped(finalTrap) : ok(75), ran1, ran2, ran3 };
}

function preCleanupBytesForSafeMain(s: SafeResourceState): number {
  // Each makeSafeResItem allocates 16B (Vec.filled(2)), tmp1 allocates 16B, and normal/ensures return allocates 16B.
  const hasRetAlloc = s.exitMode === 0 || s.exitMode === 1 || s.exitMode === 4;
  if (s.depth === 1) return 16 + 16 + (hasRetAlloc ? 16 : 0);
  if (s.depth === 2 && s.exitMode === 1) return 16 + 16 + 16;
  if (s.depth === 2) return 16 + 16 + 16 + (hasRetAlloc ? 16 : 0);
  if (s.exitMode === 1) return 16 + 16 + 16 + 16;
  return 16 + 16 + 16 + 16 + (hasRetAlloc ? 16 : 0);
}

function makeResourceSafeModel(
  mode: "bfs" | "random",
): StateMachineModel<SafeResourceState, SafeResourceAction, SafeResourceOutcome> {
  return {
    name: `ResourceSafeDiff(${mode})`,
    init: () => ({
      depth: 3,
      t1: 0,
      t2: 0,
      t3: 0,
      takeMask: 0,
      exitMode: 0,
      probeCap: 0,
    }),
    stateKey(s) {
      return `d${s.depth}:t${s.t1}${s.t2}${s.t3}:m${s.takeMask}:e${s.exitMode}:p${s.probeCap}`;
    },
    isActionEnabled(s, a) {
      if (a.op === "setProbeCap" && a.cap > 0) return s.exitMode !== 5;
      if (a.op === "setExitMode" && a.mode === 5) return s.probeCap === 0 && s.depth < 3;
      return true;
    },
    actions(s) {
      const acts: SafeResourceAction[] = [{ op: "execSafe" }];
      if (mode === "bfs") {
        if (s.depth !== 2) acts.push({ op: "setDepth", depth: 2 });
        if (s.depth !== 3) acts.push({ op: "setDepth", depth: 3 });
        if (s.depth !== 1 && s.probeCap === 0) acts.push({ op: "setDepth", depth: 1 });
        acts.push({ op: "setTraps", t1: 0, t2: 2, t3: 0 });
        acts.push({ op: "setTraps", t1: 1, t2: 2, t3: 1 });
        acts.push({ op: "toggleTake", bit: 2 });
        for (const em of [0, 1, 2, 4] as const) {
          if (em !== s.exitMode) acts.push({ op: "setExitMode", mode: em });
        }
        if (s.probeCap === 0 && s.depth < 3 && s.exitMode !== 5) {
          acts.push({ op: "setExitMode", mode: 5 });
        }
        if (s.exitMode !== 5) {
          for (const pc of [0, 1, 2] as const) {
            if (pc !== s.probeCap) acts.push({ op: "setProbeCap", cap: pc });
          }
        }
        if (s.depth === 3 && s.probeCap === 0 && s.takeMask === 0 && s.exitMode === 0 && s.t1 === 0 && s.t2 === 0 && s.t3 === 0) {
          acts.push({ op: "execCallDepth", depth: 5 });
          acts.push({ op: "execCallDepth", depth: 2200 });
        }
      } else {
        for (const d of [1, 2, 3] as const) acts.push({ op: "setDepth", depth: d });
        const combos: readonly [CleanupTrapKind, CleanupTrapKind, CleanupTrapKind][] = [
          [0, 0, 0],
          [0, 0, 2],
          [0, 2, 0],
          [1, 2, 0],
          [2, 1, 2],
        ];
        for (const [t1, t2, t3] of combos) acts.push({ op: "setTraps", t1, t2, t3 });
        for (const bit of [1, 2, 4] as const) acts.push({ op: "toggleTake", bit });
        for (const em of [0, 1, 2, 3, 4] as const) acts.push({ op: "setExitMode", mode: em });
        if (s.probeCap === 0 && s.depth < 3) acts.push({ op: "setExitMode", mode: 5 });
        if (s.exitMode !== 5) {
          for (const pc of [0, 1, 2] as const) acts.push({ op: "setProbeCap", cap: pc });
        }
        acts.push({ op: "execCallDepth", depth: 5 });
        acts.push({ op: "execCallDepth", depth: 2200 });
      }
      return acts;
    },
    step(s, a) {
      if (a.op === "setDepth") {
        const nextExit = a.depth === 3 && s.exitMode === 5 ? 0 : s.exitMode;
        return { next: { ...s, depth: a.depth, exitMode: nextExit }, outcome: { outcome: ok(0), ran1: [], ran2: [], ran3: [] } };
      }
      if (a.op === "setTraps") {
        return { next: { ...s, t1: a.t1, t2: a.t2, t3: a.t3 }, outcome: { outcome: ok(0), ran1: [], ran2: [], ran3: [] } };
      }
      if (a.op === "toggleTake") {
        return { next: { ...s, takeMask: s.takeMask ^ a.bit }, outcome: { outcome: ok(0), ran1: [], ran2: [], ran3: [] } };
      }
      if (a.op === "setExitMode") {
        return { next: { ...s, exitMode: a.mode }, outcome: { outcome: ok(0), ran1: [], ran2: [], ran3: [] } };
      }
      if (a.op === "setProbeCap") {
        return { next: { ...s, probeCap: a.cap }, outcome: { outcome: ok(0), ran1: [], ran2: [], ran3: [] } };
      }
      if (a.op === "execSafe") {
        return { next: s, outcome: evalSafeMain(s) };
      }
      if (a.depth === 5) {
        return { next: s, outcome: { outcome: ok(5), ran1: [1], ran2: [2], ran3: [] } };
      }
      return { next: s, outcome: { outcome: trapped("T006"), ran1: [1], ran2: [2], ran3: [] } };
    },
    invariants: [
      {
        name: "probeModeExclusiveOfCallee",
        check: (s) => !(s.probeCap > 0 && s.exitMode === 5),
      },
    ],
  };
}

function makeResourceSafeTarget(
  name: string,
  addon: NativeAddon,
  onWitness?: (ev: string) => void,
): MbtTarget<SafeResourceState, SafeResourceAction, SafeResourceOutcome> {
  const inst = addon.createInstance({ trap });
  const alloc = createHostAlloc();
  let cfg: SafeResourceState = makeResourceSafeModel("random").init();

  return {
    name,
    exec(a) {
      if (a.op === "setDepth") {
        cfg = { ...cfg, depth: a.depth, exitMode: a.depth === 3 && cfg.exitMode === 5 ? 0 : cfg.exitMode };
        return { outcome: ok(0), ran1: [], ran2: [], ran3: [] };
      }
      if (a.op === "setTraps") {
        cfg = { ...cfg, t1: a.t1, t2: a.t2, t3: a.t3 };
        return { outcome: ok(0), ran1: [], ran2: [], ran3: [] };
      }
      if (a.op === "toggleTake") {
        cfg = { ...cfg, takeMask: cfg.takeMask ^ a.bit };
        return { outcome: ok(0), ran1: [], ran2: [], ran3: [] };
      }
      if (a.op === "setExitMode") {
        cfg = { ...cfg, exitMode: a.mode };
        return { outcome: ok(0), ran1: [], ran2: [], ran3: [] };
      }
      if (a.op === "setProbeCap") {
        cfg = { ...cfg, probeCap: a.cap };
        return { outcome: ok(0), ran1: [], ran2: [], ran3: [] };
      }
      if (a.op === "execCallDepth") {
        const p1 = inst.makeRingI32!(alloc, 4) as RingPair<number>;
        const p2 = inst.makeRingI32!(alloc, 4) as RingPair<number>;
        const { tx: tx1, rx: rx1 } = inst[CONSUME_OWNED_STRUCT_SYMBOL]!(p1) as { tx: RingTx<number>; rx: RingRx<number> };
        const { tx: tx2, rx: rx2 } = inst[CONSUME_OWNED_STRUCT_SYMBOL]!(p2) as { tx: RingTx<number>; rx: RingRx<number> };
        try {
          const out = captureOutcome(() => inst.resSafeCallDepth!(alloc, tx1, tx2, a.depth) as number);
          if (out.kind === "trap" && out.code === "T006") onWitness?.("callDepthT006");
          return { outcome: out, ran1: drainRing(rx1), ran2: drainRing(rx2), ran3: [] };
        } finally {
          rx1.dispose();
          rx2.dispose();
        }
      }

      // execSafe
      const p1 = inst.makeRingI32!(alloc, 4) as RingPair<number>;
      const p2 = inst.makeRingI32!(alloc, 4) as RingPair<number>;
      const p3 = inst.makeRingI32!(alloc, 4) as RingPair<number>;
      const { tx: tx1, rx: rx1 } = inst[CONSUME_OWNED_STRUCT_SYMBOL]!(p1) as { tx: RingTx<number>; rx: RingRx<number> };
      const { tx: tx2, rx: rx2 } = inst[CONSUME_OWNED_STRUCT_SYMBOL]!(p2) as { tx: RingTx<number>; rx: RingRx<number> };
      const { tx: tx3, rx: rx3 } = inst[CONSUME_OWNED_STRUCT_SYMBOL]!(p3) as { tx: RingTx<number>; rx: RingRx<number> };
      const prevBudget =
        cfg.probeCap > 0
          ? inst[SET_ALLOC_BUDGET_SYMBOL](
              -1,
              inst[ALLOC_STATS_SYMBOL]().totalAllocBytes + preCleanupBytesForSafeMain(cfg) + cfg.probeCap * 16,
              false,
            )
          : undefined;
      try {
        const out = captureOutcome(() => {
          const v = inst.resSafeMain!(
            alloc,
            tx1,
            tx2,
            tx3,
            cfg.depth,
            cfg.t1,
            cfg.t2,
            cfg.t3,
            cfg.takeMask,
            cfg.exitMode,
            cfg.probeCap > 0 ? 1 : 0,
          ) as Vec<number>;
          try {
            return v.get(0);
          } finally {
            v.dispose();
          }
        });
        const ran1 = drainRing(rx1);
        const ran2 = drainRing(rx2);
        const ran3 = drainRing(rx3);
        if (cfg.probeCap === 1 && cfg.depth === 3 && cfg.takeMask === 0 && ran3.length === 1 && ran2.length === 0 && ran1.length === 0) {
          onWitness?.(cfg.exitMode === 2 ? "lifoOrderProvedOnTrapUnwind" : "lifoOrderProvedOnNormalExit");
        }
        if (cfg.probeCap === 2 && cfg.depth === 3 && cfg.takeMask === 0 && ran3.length === 1 && ran2.length === 1 && ran1.length === 0) {
          onWitness?.("lifoOrderProvedR3R2BeforeR1");
        }
        if (cfg.exitMode === 4 && out.kind === "trap" && out.code === "T005") onWitness?.("ensuresT005Unwind");
        if (cfg.exitMode === 5) onWitness?.("nestedCalleeUnwind");
        return { outcome: out, ran1, ran2, ran3 };
      } finally {
        if (prevBudget) {
          inst[SET_ALLOC_BUDGET_SYMBOL](
            prevBudget.prevLiveLimit,
            prevBudget.prevTotalLimit,
            prevBudget.prevForbidAny,
          );
        }
        rx1.dispose();
        rx2.dispose();
        rx3.dispose();
      }
    },
    checkInvariants() {
      const allocErr = checkAllocAccounting(inst, 0);
      if (allocErr) return allocErr;
      const st = inst[ALLOC_STATS_SYMBOL]();
      if (st.liveBytes !== 0) return `liveBytes=${st.liveBytes}, expected 0`;
      return undefined;
    },
    dispose(clean) {
      if (clean) {
        const allocErr = checkAllocAccounting(inst, 0);
        if (allocErr) throw new Error(`teardown leak on ${name}: ${allocErr}`);
      }
    },
  };
}

export function registerResourceSuite(getFixtures: () => CompiledMbtFixtures, vt: VitestApi): void {
  const { describe, expect, test } = vt;
  describe("Suite 8: Resource LIFO trap unwind state machine (C vs Wasm safe diff + C exact ordered log)", () => {
    test("exhaustive BFS + seeded random MBT: safe C vs Wasm differential Resource LIFO unwind, budget-proved LIFO ordering, ensures T005, take(), nested callee, call_depth T006, and zero leaks", () => {
      const fixtures = getFixtures();
      const w = {
        lifoOrderProvedOnNormalExit: 0,
        lifoOrderProvedOnTrapUnwind: 0,
        lifoOrderProvedR3R2BeforeR1: 0,
        ensuresT005Unwind: 0,
        nestedCalleeUnwind: 0,
        callDepthT006: 0,
      };
      const bump = (ev: string): void => {
        if (ev in w) (w as Record<string, number>)[ev]!++;
      };

      const bfsStats = runExhaustiveMbt(
        makeResourceSafeModel("bfs"),
        () => [
          makeResourceSafeTarget("C(Node-API)", fixtures.cAddon, bump),
          makeResourceSafeTarget("Wasm", fixtures.wasmAddon, bump),
        ],
        { maxDepth: 3, maxStates: 90, coverEdges: true, maxReplayTraces: 450 },
      );
      expect(bfsStats.leavesTruncated).toBe(false);
      expect(bfsStats.statesExplored).toBeGreaterThanOrEqual(45);

      const randStats = runRandomMbt(
        makeResourceSafeModel("random"),
        () => [
          makeResourceSafeTarget("C(Node-API)", fixtures.cAddon, bump),
          makeResourceSafeTarget("Wasm", fixtures.wasmAddon, bump),
        ],
        {
          seeds: Array.from({ length: 20 }, (_, i) => 8001 + i),
          steps: 35,
        },
      );
      expect(randStats.totalSteps).toBe(20 * 35);
      expect(w.lifoOrderProvedOnNormalExit).toBeGreaterThan(0);
      expect(w.lifoOrderProvedOnTrapUnwind).toBeGreaterThan(0);
      expect(w.lifoOrderProvedR3R2BeforeR1).toBeGreaterThan(0);
      expect(w.ensuresT005Unwind).toBeGreaterThan(0);
      expect(w.nestedCalleeUnwind).toBeGreaterThan(0);
      expect(w.callDepthT006).toBeGreaterThan(0);

      // Edge case: OOM T006 mid-way between `using r1` and `using r2` must clean r1, skip uninitialized r2/r3,
      // drop unmoved RingTx parameters tx2/tx3 cleanly, and leave 0 live allocs & 0 live bytes on BOTH C and Wasm!
      for (const addon of [fixtures.cAddon, fixtures.wasmAddon]) {
        const inst = addon.createInstance({ trap });
        const alloc = createHostAlloc();
        const p1 = inst.makeRingI32!(alloc, 4) as RingPair<number>;
        const p2 = inst.makeRingI32!(alloc, 4) as RingPair<number>;
        const p3 = inst.makeRingI32!(alloc, 4) as RingPair<number>;
        const { tx: tx1, rx: rx1 } = inst[CONSUME_OWNED_STRUCT_SYMBOL]!(p1) as { tx: RingTx<number>; rx: RingRx<number> };
        const { tx: tx2, rx: rx2 } = inst[CONSUME_OWNED_STRUCT_SYMBOL]!(p2) as { tx: RingTx<number>; rx: RingRx<number> };
        const { tx: tx3, rx: rx3 } = inst[CONSUME_OWNED_STRUCT_SYMBOL]!(p3) as { tx: RingTx<number>; rx: RingRx<number> };
        // Budget = 32B allows r1's Vec (16B) + tmp1 (16B), then traps T006 inside r2's makeSafeResItem (16B)!
        const prev = inst[SET_ALLOC_BUDGET_SYMBOL](-1, inst[ALLOC_STATS_SYMBOL]().totalAllocBytes + 32, false);
        try {
          const out = captureOutcome(() => {
            const v = inst.resSafeMain!(alloc, tx1, tx2, tx3, 3, 0, 0, 0, 0, 0, 0) as Vec<number>;
            v.dispose();
            return 0;
          });
          expect(out).toEqual(trapped("T006"));
          expect(drainRing(rx1)).toEqual([1]);
          expect(drainRing(rx2)).toEqual([]);
          expect(drainRing(rx3)).toEqual([]);
        } finally {
          inst[SET_ALLOC_BUDGET_SYMBOL](prev.prevLiveLimit, prev.prevTotalLimit, prev.prevForbidAny);
          rx1.dispose();
          rx2.dispose();
          rx3.dispose();
        }
        expect(checkAllocAccounting(inst, 0)).toBeUndefined();
        expect(inst[ALLOC_STATS_SYMBOL]().liveBytes).toBe(0);

        // Edge case: normal-exit Resource LIFO cleanup at exact TRIAD_MAX_CALL_DEPTH (2048) must run BOTH cleanups!
        {
          const mp1 = inst.makeRingI32!(alloc, 4) as RingPair<number>;
          const mp2 = inst.makeRingI32!(alloc, 4) as RingPair<number>;
          const { tx: mtx1, rx: mrx1 } = inst[CONSUME_OWNED_STRUCT_SYMBOL]!(mp1) as { tx: RingTx<number>; rx: RingRx<number> };
          const { tx: mtx2, rx: mrx2 } = inst[CONSUME_OWNED_STRUCT_SYMBOL]!(mp2) as { tx: RingTx<number>; rx: RingRx<number> };
          try {
            expect(inst.resSafeAtMaxDepth!(alloc, mtx1, mtx2, 2048)).toBe(42);
            expect(drainRing(mrx1)).toEqual([1]);
            expect(drainRing(mrx2)).toEqual([2]);
          } finally {
            mrx1.dispose();
            mrx2.dispose();
          }
          expect(checkAllocAccounting(inst, 0)).toBeUndefined();
          expect(inst[ALLOC_STATS_SYMBOL]().liveBytes).toBe(0);
        }

        // Edge case: recursive Resource cleanup (both trap-unwind & normal-exit) must cooperatively trap with 0 leaks (never SIGSEGV)!
        expect(captureOutcome(() => inst.resSafeRecursiveCleanupTrap!(alloc))).toEqual(trapped("T001"));
        expect(checkAllocAccounting(inst, 0)).toBeUndefined();
        expect(inst[ALLOC_STATS_SYMBOL]().liveBytes).toBe(0);

        expect(captureOutcome(() => inst.resSafeRecursiveCleanupNormal!(alloc))).toEqual(trapped("T006"));
        expect(checkAllocAccounting(inst, 0)).toBeUndefined();
        expect(inst[ALLOC_STATS_SYMBOL]().liveBytes).toBe(0);

        // Edge case: nested `using` inside a Resource cleanup function during BOTH normal exit and trap unwind!
        for (const bodyTrap of [false, true]) {
          const np1 = inst.makeRingI32!(alloc, 4) as RingPair<number>;
          const np2 = inst.makeRingI32!(alloc, 4) as RingPair<number>;
          const { tx: ntx1, rx: nrx1 } = inst[CONSUME_OWNED_STRUCT_SYMBOL]!(np1) as { tx: RingTx<number>; rx: RingRx<number> };
          const { tx: ntx2, rx: nrx2 } = inst[CONSUME_OWNED_STRUCT_SYMBOL]!(np2) as { tx: RingTx<number>; rx: RingRx<number> };
          try {
            const out = captureOutcome(() => {
              const v = inst.resSafeNestedUsingCleanup!(alloc, ntx1, ntx2, bodyTrap) as Vec<number>;
              v.dispose();
              return 0;
            });
            expect(out).toEqual(trapped(bodyTrap ? "T001" : "T006"));
            expect(drainRing(nrx1)).toEqual([11]);
            expect(drainRing(nrx2)).toEqual([21]);
          } finally {
            nrx1.dispose();
            nrx2.dispose();
          }
          expect(checkAllocAccounting(inst, 0)).toBeUndefined();
          expect(inst[ALLOC_STATS_SYMBOL]().liveBytes).toBe(0);
        }
      }
    }, 25_000);

    test("exhaustive BFS + seeded random MBT: exact ordered global LIFO log across main, nested callee, loop (continue/break/return/trap/take), first-trap-wins, and call_depth T006", () => {
      const fixtures = getFixtures();
      const w = {
        normalLifo321: 0,
        bodyTrapFirstWinsOverCleanupTrap: 0,
        normalExitCleanupTrapPropagates: 0,
        ensuresT005WinsOverCleanupTrap: 0,
        nestedCalleeLifo: 0,
        loopContinue: 0,
        loopBreak: 0,
        loopReturn: 0,
        loopBodyTrap: 0,
        loopTakeSkip: 0,
        callDepthT006Lifo21: 0,
      };
      const onOutcome = (a: ResourceOrderedAction, s: ResourceOrderedState, res: ResourceOrderedOutcome): void => {
        if (a.op === "execMain") {
          if (s.depth === 3 && s.takeMask === 0 && s.exitMode === 0 && res.outcome.kind === "ok" && res.log.join(",") === "3,2,1") {
            w.normalLifo321++;
          }
          if (s.exitMode === 2 && (s.t1 !== 0 || s.t2 !== 0 || s.t3 !== 0) && res.outcome.kind === "trap" && res.outcome.code === "T001") {
            w.bodyTrapFirstWinsOverCleanupTrap++;
          }
          if (s.exitMode === 0 && res.outcome.kind === "trap" && (res.outcome.code === "T001" || res.outcome.code === "T006")) {
            w.normalExitCleanupTrapPropagates++;
          }
          if (s.exitMode === 4 && (s.t1 !== 0 || s.t2 !== 0 || s.t3 !== 0) && res.outcome.kind === "trap" && res.outcome.code === "T005") {
            w.ensuresT005WinsOverCleanupTrap++;
          }
          if (s.exitMode === 5 && res.log.includes(22) && res.log.includes(21)) {
            w.nestedCalleeLifo++;
          }
        } else if (a.op === "execLoop") {
          if (a.loopMode === 1) w.loopContinue++;
          if (a.loopMode === 2) w.loopBreak++;
          if (a.loopMode === 3) w.loopReturn++;
          if (a.loopMode === 4) w.loopBodyTrap++;
          if (a.loopMode === 5) w.loopTakeSkip++;
        } else if (a.op === "execCallDepth" && a.depth === 2200 && res.outcome.kind === "trap" && res.outcome.code === "T006" && res.log.join(",") === "2,1") {
          w.callDepthT006Lifo21++;
        }
      };

      const bfsStats = runExhaustiveMbt(
        makeResourceOrderedModel("bfs"),
        () => [makeResourceOrderedTarget(fixtures.cResourceAddon, onOutcome)],
        { maxDepth: 3, maxStates: 90, coverEdges: true, maxReplayTraces: 400 },
      );
      expect(bfsStats.leavesTruncated).toBe(false);
      expect(bfsStats.statesExplored).toBeGreaterThanOrEqual(40);

      const randStats = runRandomMbt(
        makeResourceOrderedModel("random"),
        () => [makeResourceOrderedTarget(fixtures.cResourceAddon, onOutcome)],
        {
          seeds: Array.from({ length: 20 }, (_, i) => 8501 + i),
          steps: 35,
        },
      );
      expect(randStats.totalSteps).toBe(20 * 35);
      expect(w.normalLifo321).toBeGreaterThan(0);
      expect(w.bodyTrapFirstWinsOverCleanupTrap).toBeGreaterThan(0);
      expect(w.normalExitCleanupTrapPropagates).toBeGreaterThan(0);
      expect(w.ensuresT005WinsOverCleanupTrap).toBeGreaterThan(0);
      expect(w.nestedCalleeLifo).toBeGreaterThan(0);
      expect(w.loopContinue).toBeGreaterThan(0);
      expect(w.loopBreak).toBeGreaterThan(0);
      expect(w.loopReturn).toBeGreaterThan(0);
      expect(w.loopBodyTrap).toBeGreaterThan(0);
      expect(w.loopTakeSkip).toBeGreaterThan(0);
      expect(w.callDepthT006Lifo21).toBeGreaterThan(0);
    }, 25_000);
  });
}
