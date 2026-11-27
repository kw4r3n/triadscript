// Suite 0: MBT Engine Self-Verification
// Proves invariants, BFS shortest counterexample traces, shrinking, formatting, and early-stop guards work.
import { describe, expect, test } from "vitest";
import {
  MbtError,
  deepOutcomeEq,
  defaultFormat,
  exploreFiniteStates,
  runExhaustiveMbt,
  runRandomMbt,
  type MbtTarget,
  type StateMachineModel,
} from "../mbt.ts";

export function registerEngineSelfTests(): void {
  describe("MBT harness self-verification", () => {
    test("BFS finds shortest counterexample for a broken model invariant", () => {
      type Action = "inc" | "dec" | "jump";
      const buggyModel: StateMachineModel<number, Action, number> = {
        name: "BuggyCounter",
        init: () => 0,
        stateKey: (s) => String(s),
        actions: () => ["inc", "dec", "jump"],
        step: (s, a) => {
          const next = a === "inc" ? s + 1 : a === "dec" ? Math.max(0, s - 1) : s + 2;
          return { next, outcome: next };
        },
        invariants: [{ name: "bounded<=3", check: (s) => s <= 3 }],
      };

      let caught: unknown;
      try {
        exploreFiniteStates(buggyModel, { maxDepth: 6, maxStates: 100 });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(MbtError);
      const err = caught as MbtError<Action, number>;
      expect(err.failure.kind).toBe("model-invariant");
      // Shortest path from 0 to >3 is jump(2) -> jump(4) (2 steps), NOT inc*4 (4 steps)!
      expect(err.failure.trace.map((t) => t.action)).toEqual(["jump", "jump"]);
      expect(err.message).toContain("bounded<=3");
    });

    test("exhaustive MBT detects target divergence and random MBT shrinks a long failing trace", () => {
      type S = { readonly items: readonly number[] };
      type A = { readonly op: "push"; readonly v: number } | { readonly op: "pop" };
      const stackModel: StateMachineModel<S, A, number | undefined> = {
        name: "BoundedStack",
        init: () => ({ items: [] }),
        stateKey: (s) => s.items.join(","),
        actions: (s) => [
          ...(s.items.length < 3 ? ([{ op: "push", v: 1 }, { op: "push", v: 2 }] as const) : []),
          { op: "pop" },
        ],
        step: (s, a) => {
          if (a.op === "push") return { next: { items: [...s.items, a.v] }, outcome: undefined };
          if (s.items.length === 0) return { next: s, outcome: undefined };
          return {
            next: { items: s.items.slice(0, -1) },
            outcome: s.items[s.items.length - 1],
          };
        },
        invariants: [{ name: "len<=3", check: (s) => s.items.length <= 3 }],
        formatAction: (a) => (a.op === "push" ? `push(${a.v})` : "pop()"),
      };

      // Buggy target: pops wrong element whenever top two elements are [1, 2].
      const makeBuggyTarget = (): MbtTarget<S, A, number | undefined> => {
        const arr: number[] = [];
        return {
          name: "BuggyStackImpl",
          exec(a) {
            if (a.op === "push") {
              arr.push(a.v);
              return undefined;
            }
            if (arr.length >= 2 && arr[arr.length - 2] === 1 && arr[arr.length - 1] === 2) {
              arr.pop();
              return 999; // injected bug!
            }
            return arr.pop();
          },
        };
      };

      // 1. Exhaustive BFS catches exact minimal 3-step sequence: push(1), push(2), pop().
      let bfsCaught: unknown;
      try {
        runExhaustiveMbt(stackModel, () => [makeBuggyTarget()], { maxDepth: 4, maxStates: 64 });
      } catch (e) {
        bfsCaught = e;
      }
      expect(bfsCaught).toBeInstanceOf(MbtError);
      const bfsErr = bfsCaught as MbtError<A, number | undefined>;
      expect(bfsErr.failure.kind).toBe("outcome-mismatch");
      expect(bfsErr.failure.trace.map((t) => t.action)).toEqual([
        { op: "push", v: 1 },
        { op: "push", v: 2 },
        { op: "pop" },
      ]);

      // 2. Random MBT hits the bug in a longer trace and shrinks it down to the exact 3-step core!
      let randCaught: unknown;
      try {
        runRandomMbt(stackModel, () => [makeBuggyTarget()], {
          seeds: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
          steps: 30,
          shrink: true,
        });
      } catch (e) {
        randCaught = e;
      }
      expect(randCaught).toBeInstanceOf(MbtError);
      const randErr = randCaught as MbtError<A, number | undefined>;
      expect(randErr.failure.kind).toBe("outcome-mismatch");
      expect(randErr.failure.trace.map((t) => t.action)).toEqual([
        { op: "push", v: 1 },
        { op: "push", v: 2 },
        { op: "pop" },
      ]);
      expect(randErr.failure.seed).toBeDefined();
    });

    test("random shrinker preserves state-dependent action legality and reports teardown leaks cleanly", () => {
      // Model with dependent IDs: `use(id)` is only enabled after `alloc` has created `id`.
      type DepS = { readonly nextId: number; readonly live: readonly number[] };
      type DepA = { readonly op: "alloc" } | { readonly op: "use"; readonly id: number };
      const depModel: StateMachineModel<DepS, DepA, number> = {
        name: "DependentIds",
        init: () => ({ nextId: 0, live: [] }),
        stateKey: (s) => `${s.nextId}:${s.live.join(",")}`,
        actions: (s) => [
          ...(s.nextId < 5 ? ([{ op: "alloc" }] as const) : []),
          ...s.live.map((id) => ({ op: "use" as const, id })),
        ],
        step: (s, a) => {
          if (a.op === "alloc") {
            return {
              next: { nextId: s.nextId + 1, live: [...s.live, s.nextId] },
              outcome: s.nextId,
            };
          }
          return { next: s, outcome: a.id };
        },
        invariants: [{ name: "nonEmptyLiveWhenIdPositive", check: (s) => s.live.length === s.nextId }],
      };

      // Bug triggers when `use(1)` is called (requires at least 2 allocs first!).
      let caught: unknown;
      try {
        runRandomMbt(
          depModel,
          () => [
            {
              name: "BuggyDep",
              exec: (() => {
                let n = 0;
                return (a: DepA) => {
                  if (a.op === "alloc") return n++;
                  return a.id === 1 ? -1 : a.id;
                };
              })(),
            },
          ],
          { seeds: [1, 2, 3, 4, 5], steps: 20, shrink: true },
        );
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(MbtError);
      const depErr = caught as MbtError<DepA, number>;
      expect(depErr.failure.kind).toBe("outcome-mismatch");
      // Minimal legal trace is alloc(0), alloc(1), use(1) — shrinker MUST NOT delete allocs needed for id=1!
      expect(depErr.failure.trace.map((t) => t.action)).toEqual([
        { op: "alloc" },
        { op: "alloc" },
        { op: "use", id: 1 },
      ]);

      // Teardown failure reporting (e.g. leak detected during clean dispose)
      let tdCaught: unknown;
      try {
        runExhaustiveMbt(
          depModel,
          () => [
            {
              name: "LeakyTarget",
              exec: (() => {
                let n = 0;
                return (a: DepA) => (a.op === "alloc" ? n++ : a.id);
              })(),
              dispose(clean) {
                if (clean) throw new Error("simulated live_allocs=1 leak");
              },
            },
          ],
          { maxDepth: 1, maxStates: 4 },
        );
      } catch (e) {
        tdCaught = e;
      }
      expect(tdCaught).toBeInstanceOf(MbtError);
      expect((tdCaught as MbtError).failure.kind).toBe("teardown");
      expect((tdCaught as MbtError).message).toContain("simulated live_allocs=1 leak");
    });

    test("hardened engine guarantees: target-error shrinking, 0-step teardown shrinking, isActionEnabled, leaf-prioritized BFS, deepOutcomeEq, and early invariant stop", () => {
      // 1. deepOutcomeEq distinguishes distinct Map/Set instances
      expect(deepOutcomeEq(new Map([[1, 2]]), new Map([[3, 4]]))).toBe(false);
      expect(deepOutcomeEq(new Set([1]), new Set([2]))).toBe(false);
      expect(deepOutcomeEq(-0, 0)).toBe(false);
      expect(deepOutcomeEq(NaN, NaN)).toBe(true);

      // 2. Unexpected thrown target Error -> MbtError("target-error") WITH seed + trace shrinking!
      type ErrA = "a" | "b";
      const errModel: StateMachineModel<number, ErrA, ErrA> = {
        name: "TargetErrorModel",
        init: () => 0,
        stateKey: String,
        actions: () => ["a", "b"],
        step: (s, a) => ({ next: a === "b" ? s + 1 : s, outcome: a }),
        invariants: [],
      };
      let errCaught: unknown;
      try {
        runRandomMbt(
          errModel,
          () => [
            {
              name: "CrashingTarget",
              exec: (() => {
                let bs = 0;
                return (a: ErrA) => {
                  if (a === "b" && ++bs === 2) throw new Error("simulated wasm trap");
                  return a;
                };
              })(),
            },
          ],
          { seeds: [1, 2, 3, 4], steps: 20, shrink: true },
        );
      } catch (e) {
        errCaught = e;
      }
      expect(errCaught).toBeInstanceOf(MbtError);
      const te = errCaught as MbtError<ErrA, ErrA>;
      expect(te.failure.kind).toBe("target-error");
      expect(te.failure.seed).toBeDefined();
      expect(te.failure.trace.map((t) => t.action)).toEqual(["b", "b"]);

      // 3. 0-step teardown failure shrinks all the way to [] even from steps=1 AND dependent [a, b]
      const depTdModel: StateMachineModel<number, "a" | "b", string> = {
        name: "ZeroStepTeardown",
        init: () => 0,
        stateKey: String,
        actions: (s) => (s === 0 ? ["a"] : ["b"]),
        step: (s, a) => ({ next: s + 1, outcome: a }),
        invariants: [],
      };
      for (const steps of [1, 2]) {
        let caught: unknown;
        try {
          runRandomMbt(
            depTdModel,
            () => [
              {
                name: "AlwaysLeaks",
                exec: (a) => a,
                dispose(clean) {
                  if (clean) throw new Error("always leaks");
                },
              },
            ],
            { seeds: [1], steps, shrink: true },
          );
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(MbtError);
        expect((caught as MbtError).failure.kind).toBe("teardown");
        expect((caught as MbtError).failure.trace).toEqual([]);
      }

      // 4. isActionEnabled unblocks shrinking when actions(s) embeds state-counter payloads (as in Suites 1-3)
      type CntS = { readonly nextId: number; readonly p0: number; readonly p1: number };
      type CntA = { readonly op: "ins"; readonly pool: 0 | 1; readonly val: number };
      const counterModel: StateMachineModel<CntS, CntA, number> = {
        name: "CounterPayloadModel",
        init: () => ({ nextId: 0, p0: 0, p1: 0 }),
        stateKey: (s) => `${s.p0}:${s.p1}`,
        actions: (s) => [
          { op: "ins", pool: 0, val: 10 + s.nextId },
          { op: "ins", pool: 1, val: 10 + s.nextId },
        ],
        isActionEnabled: () => true,
        step: (s, a) => {
          const next =
            a.pool === 0
              ? { nextId: s.nextId + 1, p0: s.p0 + 1, p1: s.p1 }
              : { nextId: s.nextId + 1, p0: s.p0, p1: s.p1 + 1 };
          return { next, outcome: a.pool === 0 ? next.p0 : next.p1 };
        },
        invariants: [],
      };
      let cntCaught: unknown;
      try {
        runRandomMbt(
          counterModel,
          () => [
            {
              name: "BugOnP1Eq2",
              exec: (() => {
                let p0 = 0;
                let p1 = 0;
                return (a: CntA) => (a.pool === 0 ? ++p0 : ++p1 === 2 ? -999 : p1);
              })(),
            },
          ],
          { seeds: [3], steps: 20, shrink: true },
        );
      } catch (e) {
        cntCaught = e;
      }
      expect(cntCaught).toBeInstanceOf(MbtError);
      const ce = cntCaught as MbtError<CntA, number>;
      expect(ce.failure.originalSteps).toBeGreaterThan(2);
      expect(ce.failure.trace.map((t) => t.action.pool)).toEqual([1, 1]);

      // 5. exploreFiniteStates prioritizes BFS spanning-tree leaves ahead of shallow self-loops & reports tracesTruncated
      const leafModel: StateMachineModel<number, "noop" | "a" | "b", number> = {
        name: "LeafPriority",
        init: () => 0,
        stateKey: String,
        actions: (s) => (s < 10 ? ["noop", "a", "b"] : ["noop"]),
        step: (s, a) =>
          a === "noop"
            ? { next: s, outcome: 0 }
            : a === "a"
              ? { next: s + 1, outcome: 1 }
              : { next: s + 2, outcome: 2 },
        invariants: [],
      };
      const leafStats = exploreFiniteStates(leafModel, {
        maxDepth: 4,
        maxStates: 15,
        coverEdges: true,
        maxReplayTraces: 3,
      });
      expect(leafStats.tracesTruncated).toBe(true);
      const tinyLeafStats = exploreFiniteStates(leafModel, {
        maxDepth: 4,
        maxStates: 15,
        coverEdges: true,
        maxReplayTraces: 1,
      });
      expect(tinyLeafStats.leavesTruncated).toBe(true);
      const maxStateReached = Math.max(
        ...leafStats.coveringTraces.map((tr) =>
          tr.reduce((acc, a) => (a === "a" ? acc + 1 : a === "b" ? acc + 2 : acc), 0),
        ),
      );
      expect(maxStateReached).toBeGreaterThanOrEqual(5);

      // 6. runRandomMbt stops generation immediately on model-invariant breach before corrupted state crashes stateKey()/actions()
      const corruptModel: StateMachineModel<number, "inc", number> = {
        name: "EarlyStopOnModelInv",
        init: () => 0,
        stateKey: (s) => {
          if (s > 2) throw new TypeError("corrupted state should never reach stateKey()");
          return String(s);
        },
        actions: (s) => {
          if (s > 2) throw new TypeError("corrupted state should never reach actions()");
          return ["inc"];
        },
        step: (s) => ({ next: s + 1, outcome: s + 1 }),
        invariants: [{ name: "s<=2", check: (s) => s <= 2 }],
      };
      let invCaught: unknown;
      try {
        runRandomMbt(
          corruptModel,
          () => [
            {
              name: "OK",
              exec: (() => {
                let n = 0;
                return () => ++n;
              })(),
            },
          ],
          { seeds: [1], steps: 10, shrink: true },
        );
      } catch (e) {
        invCaught = e;
      }
      expect(invCaught).toBeInstanceOf(MbtError);
      expect((invCaught as MbtError).failure.kind).toBe("model-invariant");
      expect((invCaught as MbtError).failure.trace).toHaveLength(3);

      // Broken initial state must also never reach stateKey() or actions()
      let initInvCaught: unknown;
      try {
        runRandomMbt(
          { ...corruptModel, name: "EarlyStopOnInitInv", init: () => 5 },
          () => [{ name: "OK", exec: () => 0 }],
          { seeds: [1], steps: 5, shrink: true },
        );
      } catch (e) {
        initInvCaught = e;
      }
      expect(initInvCaught).toBeInstanceOf(MbtError);
      expect((initInvCaught as MbtError).failure.kind).toBe("model-invariant");
      expect((initInvCaught as MbtError).failure.trace).toEqual([]);
    });

    test("isEnabledTrace stops on model-invariant breach so shrinking traces with trailing steps never crashes", () => {
      // Regression test: when deleting earlier "dec" steps makes a shrunk candidate break `s <= 2`
      // BEFORE the end of `cand` (leaving trailing steps after the breach), `isEnabledTrace` must
      // stop cleanly instead of calling `actions()`, `isActionEnabled()`, or `step()` on corrupted state.
      type Act = "dec" | "inc" | "jump";
      const makeGuardedModel = (useIsActionEnabled: boolean): StateMachineModel<number, Act, number> => ({
        name: useIsActionEnabled ? "ShrinkEarlyStopGuard" : "ShrinkEarlyStopActions",
        init: () => 0,
        stateKey: String,
        actions: (s) => {
          if (s > 2) throw new TypeError("corrupted state reached actions()");
          return ["dec", "inc", "jump"];
        },
        ...(useIsActionEnabled
          ? {
              isActionEnabled: (s: number) => {
                if (s > 2) throw new TypeError("corrupted state reached isActionEnabled()");
                return true;
              },
            }
          : {}),
        step: (s, a) => {
          if (s > 2) throw new TypeError("corrupted state reached step()");
          const next = a === "dec" ? Math.max(0, s - 1) : a === "inc" ? s + 1 : s + 2;
          return { next, outcome: next };
        },
        invariants: [{ name: "s<=2", check: (s) => s <= 2 }],
      });

      const makeSyncTarget = (): MbtTarget<number, Act, number> => {
        let cur = 0;
        return {
          name: "SyncTarget",
          exec(a) {
            cur = a === "dec" ? Math.max(0, cur - 1) : a === "inc" ? cur + 1 : cur + 2;
            return cur;
          },
        };
      };

      // Seed 59 generates a 15-step walk ending in [..., "jump", "dec", "inc", "inc"], so delta-debugging
      // specifically probes candidate ["jump", "inc", "inc"] (breaches s<=2 at step 2 with trailing "inc").
      // Without the early invariant check in `isEnabledTrace`, both variants crash with TypeError!
      for (const useIsActionEnabled of [false, true]) {
        let caught: unknown;
        try {
          runRandomMbt(makeGuardedModel(useIsActionEnabled), () => [makeSyncTarget()], {
            seeds: [59],
            steps: 20,
            shrink: true,
          });
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(MbtError);
        const err = caught as MbtError<Act, number>;
        expect(err.failure.kind).toBe("model-invariant");
        expect(err.failure.originalSteps).toBe(15);
        expect(err.failure.trace.map((t) => t.action)).toEqual(["jump", "inc"]);
      }

      // Also verify non-invariant failures ("outcome-mismatch") do not crash when a shrunk candidate
      // accidentally trips a model invariant with trailing steps:
      // Seed 1 produces ["jump", "dec", "dec", "jump", "bug"]; deleting one "dec" probes
      // ["jump", "dec", "jump", "bug"], which breaches `s <= 2` at step 3 with trailing step "bug".
      type MismatchAct = "dec" | "jump" | "bug";
      let invariantBreachedDuringShrink = 0;
      const mismatchModel: StateMachineModel<number, MismatchAct, number> = {
        name: "OutcomeMismatchAroundInvariantBreach",
        init: () => 0,
        stateKey: String,
        actions: (s) => {
          if (s > 2) throw new TypeError("corrupted state reached actions()");
          return s === 0 ? ["jump"] : s === 2 ? ["dec", "bug"] : ["dec"];
        },
        isActionEnabled: (s) => {
          if (s > 2) throw new TypeError("corrupted state reached isActionEnabled()");
          return true;
        },
        step: (s, a) => {
          if (s > 2) throw new TypeError("corrupted state reached step()");
          const next = a === "dec" ? Math.max(0, s - 1) : a === "jump" ? s + 2 : s;
          return { next, outcome: next };
        },
        invariants: [
          {
            name: "s<=2",
            check: (s) => {
              if (s > 2) invariantBreachedDuringShrink++;
              return s <= 2;
            },
          },
        ],
      };
      let mismatchCaught: unknown;
      try {
        runRandomMbt(
          mismatchModel,
          () => [
            {
              name: "BugAfterTwoJumps",
              exec: (() => {
                let cur = 0;
                let jumps = 0;
                return (a: MismatchAct) => {
                  if (a === "dec") cur = Math.max(0, cur - 1);
                  else if (a === "jump") {
                    cur += 2;
                    jumps++;
                  } else if (jumps >= 2) {
                    return -999;
                  }
                  return cur;
                };
              })(),
            },
          ],
          { seeds: [1], steps: 10, shrink: true },
        );
      } catch (e) {
        mismatchCaught = e;
      }
      expect(mismatchCaught).toBeInstanceOf(MbtError);
      const me = mismatchCaught as MbtError<MismatchAct, number>;
      expect(me.failure.kind).toBe("outcome-mismatch");
      expect(invariantBreachedDuringShrink).toBeGreaterThan(0);
      expect(me.failure.trace.map((t) => t.action)).toEqual(["jump", "dec", "dec", "jump", "bug"]);
    });

    test("defaultFormat preserves undefined, -0, NaN, Infinity, -Infinity, bigint, Map, and Set unambiguously", () => {
      const samples: readonly [unknown, string][] = [
        [undefined, "undefined"],
        [null, "null"],
        [-0, "-0"],
        [0, "0"],
        [NaN, "NaN"],
        [Infinity, "Infinity"],
        [-Infinity, "-Infinity"],
        [42n, "42n"],
        ["42n", '"42n"'],
        [new Map([[1, 2]]), "Map{1=>2}"],
        [new Map([[3, 4]]), "Map{3=>4}"],
        [new Set([1, 2]), "Set{1,2}"],
        [new Set([3]), "Set{3}"],
        [{}, "{}"],
        [
          { u: undefined, negZ: -0, nan: NaN, inf: Infinity, ninf: -Infinity, b: 9n },
          '{"u":undefined,"negZ":-0,"nan":NaN,"inf":Infinity,"ninf":-Infinity,"b":9n}',
        ],
        [[undefined, -0, NaN], "[undefined,-0,NaN]"],
        [new Date(0), "Date(1970-01-01T00:00:00.000Z)"],
        [new Date(NaN), "Date(Invalid)"],
        [/abc/gi, "/abc/gi"],
        [new RangeError("bad"), 'RangeError("bad")'],
        [new Uint8Array([1, 2]), "Uint8Array[1,2]"],
        [new Int32Array([1, 2]), "Int32Array[1,2]"],
        [new Float64Array([-0, NaN, Infinity]), "Float64Array[-0,NaN,Infinity]"],
        [new BigInt64Array([-1n, 2n]), "BigInt64Array[-1n,2n]"],
        [new DataView(new Uint8Array([10, 20, 30]).buffer, 1, 2), "DataView[20,30]"],
        [new Uint8Array([4, 5]).buffer, "ArrayBuffer[4,5]"],
      ];
      for (const [val, expected] of samples) {
        expect(defaultFormat(val)).toBe(expected);
      }
      // All distinct samples serialize to distinct keys (no JSON.stringify collisions).
      expect(new Set(samples.map(([v]) => defaultFormat(v))).size).toBe(samples.length);

      // Cycle safety (objects, Map, Set) and DAG non-cyclic reuse
      const cyclic: Record<string, unknown> = { a: 1 };
      cyclic.self = cyclic;
      expect(defaultFormat(cyclic)).toBe('{"a":1,"self":[Circular]}');
      const cyclicMap = new Map<unknown, unknown>();
      cyclicMap.set(cyclicMap, 1);
      expect(defaultFormat(cyclicMap)).toBe("Map{[Circular]=>1}");
      const cyclicSet = new Set<unknown>();
      cyclicSet.add(cyclicSet);
      expect(defaultFormat(cyclicSet)).toBe("Set{[Circular]}");
      const shared = { k: -0 };
      expect(defaultFormat([shared, shared])).toBe('[{"k":-0},{"k":-0}]');

      // Verify formatFailure + default actionKey preserve special values end-to-end without collision.
      type SpecialAction = number | undefined | bigint | Map<number, number> | Set<number>;
      const specialModel: StateMachineModel<number, SpecialAction, SpecialAction> = {
        name: "SpecialValues",
        init: () => 0,
        stateKey: String,
        actions: () => [undefined, -0, 0, NaN, Infinity, -Infinity, 1n, new Map([[1, 2]]), new Set([1])],
        step: (s, a) => ({ next: s + 1, outcome: a }),
        invariants: [],
      };
      let specialCaught: unknown;
      try {
        runRandomMbt(
          specialModel,
          () => [
            {
              name: "NegZeroToPosZero",
              exec: (a) => (Object.is(a, -0) ? 0 : a),
            },
          ],
          { seeds: [1, 2, 3, 4, 5], steps: 15, shrink: true },
        );
      } catch (e) {
        specialCaught = e;
      }
      expect(specialCaught).toBeInstanceOf(MbtError);
      const se = specialCaught as MbtError<SpecialAction, SpecialAction>;
      expect(se.failure.kind).toBe("outcome-mismatch");
      expect(se.failure.trace).toHaveLength(1);
      expect(Object.is(se.failure.trace[0]!.action, -0)).toBe(true);
      expect(se.message).toContain("model=-0 | NegZeroToPosZero=0");
    });
  });
}
