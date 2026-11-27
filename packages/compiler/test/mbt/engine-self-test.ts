// Suite 0: MBT Engine Self-Verification
// Proves invariants, BFS shortest counterexample traces, shrinking, formatting, and early-stop guards work.
import {
  MbtError,
  deepOutcomeEq,
  defaultFormat,
  exploreFiniteStates,
  ok,
  replayTrace,
  runExhaustiveMbt,
  runRandomMbt,
  trapped,
  type MbtTarget,
  type StateMachineModel,
} from "../mbt.ts";
import type { VitestApi } from "./fixtures.ts";
import { makeArenaModel, type ArenaAction, type ArenaOutcome, type ArenaState } from "./arena.ts";
import { makePoolModel, type PoolAction, type PoolOutcome, type PoolState } from "./pool.ts";

export function registerEngineSelfTests(vt: VitestApi): void {
  const { describe, expect, test } = vt;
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

    test("multi-target differential, duplicate target.name rejection, target-invariant/target-error, dispose(false) error preservation, and pre-exec model invariants", () => {
      type Act = "inc" | "fail";
      const simpleModel: StateMachineModel<number, Act, number> = {
        name: "MultiTargetModel",
        init: () => 0,
        stateKey: String,
        actions: () => ["inc", "fail"],
        step: (s, a) => ({ next: a === "inc" ? s + 1 : s, outcome: a === "inc" ? s + 1 : s }),
        invariants: [{ name: "s<=2", check: (s) => s <= 2 }],
      };

      // 1. Target 1 agrees with model, Target 2 diverges -> reports Target 2 with both actuals recorded.
      let t2Caught: unknown;
      try {
        replayTrace(simpleModel, ["inc", "fail"], () => [
          {
            name: "T1",
            exec: (() => {
              let x = 0;
              return (a: Act) => (a === "inc" ? ++x : x);
            })(),
          },
          {
            name: "T2",
            exec: (() => {
              let x = 0;
              return (a: Act) => (a === "inc" ? ++x : -999);
            })(),
          },
        ]);
      } catch (e) {
        t2Caught = e;
      }
      expect(t2Caught).toBeInstanceOf(MbtError);
      const t2Err = t2Caught as MbtError<Act, number>;
      expect(t2Err.failure.kind).toBe("outcome-mismatch");
      expect(t2Err.failure.reason).toContain("T2");
      expect(t2Err.failure.trace[1]!.actuals).toEqual({ T1: 1, T2: -999 });
      expect(t2Err.message).toContain("T1=1, T2=-999");

      // 2. Duplicate target.name is rejected loudly with plain Error AND disposes all targets cleanly.
      const disposed: boolean[] = [];
      let dupCaught: unknown;
      try {
        runRandomMbt(
          simpleModel,
          () => [
            { name: "Same", exec: () => 999, dispose: (c) => disposed.push(c) },
            { name: "Same", exec: () => 1, dispose: (c) => disposed.push(c) },
          ],
          { seeds: [1], steps: 2, shrink: true },
        );
      } catch (e) {
        dupCaught = e;
      }
      expect(dupCaught).toBeInstanceOf(Error);
      expect(dupCaught).not.toBeInstanceOf(MbtError);
      expect((dupCaught as Error).message).toContain("duplicate target name 'Same'");
      expect(disposed).toEqual([false, false]);

      // 3. target-invariant (init + mid-trace with shrink) and target-error in checkInvariants (init + mid-trace).
      let initTiCaught: unknown;
      try {
        replayTrace(simpleModel, [], () => [
          { name: "InitBad", exec: () => 0, checkInvariants: () => "bad initial state" },
        ]);
      } catch (e) {
        initTiCaught = e;
      }
      expect((initTiCaught as MbtError).failure.kind).toBe("target-invariant");
      expect((initTiCaught as MbtError).failure.trace).toEqual([]);

      let midTiCaught: unknown;
      try {
        runRandomMbt(
          simpleModel,
          () => [
            {
              name: "MidBad",
              exec: (() => {
                let x = 0;
                return (a: Act) => (a === "inc" ? ++x : x);
              })(),
              checkInvariants: (s) => (s >= 2 ? "concrete counter drift" : undefined),
            },
          ],
          { seeds: [1, 2, 3], steps: 10, shrink: true },
        );
      } catch (e) {
        midTiCaught = e;
      }
      expect(midTiCaught).toBeInstanceOf(MbtError);
      expect((midTiCaught as MbtError<Act, number>).failure.kind).toBe("target-invariant");
      expect((midTiCaught as MbtError<Act, number>).failure.trace.map((t) => t.action)).toEqual(["inc", "inc"]);

      let initTeCaught: unknown;
      try {
        replayTrace(simpleModel, [], () => [
          {
            name: "InitThrow",
            exec: () => 0,
            checkInvariants: () => {
              throw new Error("init inv boom");
            },
          },
        ]);
      } catch (e) {
        initTeCaught = e;
      }
      expect((initTeCaught as MbtError).failure.kind).toBe("target-error");
      expect((initTeCaught as MbtError).message).toContain("init inv boom");

      let midTeCaught: unknown;
      try {
        replayTrace(simpleModel, ["inc"], () => [
          {
            name: "MidThrow",
            exec: () => 1,
            checkInvariants: (s) => {
              if (s === 1) throw new Error("mid inv boom");
              return undefined;
            },
          },
        ]);
      } catch (e) {
        midTeCaught = e;
      }
      expect((midTeCaught as MbtError).failure.kind).toBe("target-error");
      expect((midTeCaught as MbtError).message).toContain("mid inv boom");

      // 4. dispose(false) throwing does NOT mask the original failure AND still runs dispose on later targets.
      let secondDisposed = false;
      let maskedCheck: unknown;
      try {
        replayTrace(simpleModel, ["fail"], () => [
          {
            name: "DivergeAndThrowDispose",
            exec: () => 42,
            dispose(clean) {
              expect(clean).toBe(false);
              throw new Error("dispose noise");
            },
          },
          {
            name: "SecondTarget",
            exec: () => 0,
            dispose(clean) {
              expect(clean).toBe(false);
              secondDisposed = true;
            },
          },
        ]);
      } catch (e) {
        maskedCheck = e;
      }
      expect(maskedCheck).toBeInstanceOf(MbtError);
      expect((maskedCheck as MbtError).failure.kind).toBe("outcome-mismatch");
      expect((maskedCheck as MbtError).message).toContain("DivergeAndThrowDispose");
      expect(secondDisposed).toBe(true);

      // 5. checkModelInvariants runs BEFORE target.exec so invariant-violating steps never execute on targets.
      let execCalls = 0;
      let preExecCaught: unknown;
      try {
        replayTrace(simpleModel, ["inc", "inc", "inc"], () => [
          {
            name: "Counter",
            exec: () => ++execCalls,
          },
        ]);
      } catch (e) {
        preExecCaught = e;
      }
      expect(preExecCaught).toBeInstanceOf(MbtError);
      expect((preExecCaught as MbtError).failure.kind).toBe("model-invariant");
      expect((preExecCaught as MbtError).failure.trace).toHaveLength(3);
      expect(execCalls).toBe(2); // step 3 violated s<=2 before target.exec was called!

      // 6. Null-prototype `actuals` prevents prototype pollution even for a target named "__proto__".
      let protoCaught: unknown;
      try {
        replayTrace(simpleModel, ["fail"], () => [{ name: "__proto__", exec: () => 999 }]);
      } catch (e) {
        protoCaught = e;
      }
      expect(protoCaught).toBeInstanceOf(MbtError);
      const pe = protoCaught as MbtError<Act, number>;
      expect(pe.failure.kind).toBe("outcome-mismatch");
      expect(Object.hasOwn(pe.failure.trace[0]!.actuals!, "__proto__")).toBe(true);
      expect(pe.failure.trace[0]!.actuals!["__proto__"]).toBe(999);
    });

    test("options & regression suite: shrink:false, actionKey, maxShrinkAttempts, coverEdges:false, non-injective formatAction, sliding-window shrink, frontier coverage, and Pool ABA BFS+shrink", () => {
      // 1. shrink: false preserves full unshrunk trace; maxShrinkAttempts caps shrink replay calls.
      type BinA = "a" | "b";
      const binModel: StateMachineModel<number, BinA, BinA> = {
        name: "ShrinkOptions",
        init: () => 0,
        stateKey: String,
        actions: () => ["a", "b"],
        step: (s, a) => ({ next: a === "b" ? s + 1 : s, outcome: a }),
        invariants: [],
      };
      const makeSecondBBug = () => {
        let bs = 0;
        return {
          name: "Bug",
          exec: (a: BinA) => (a === "b" && ++bs === 2 ? ("a" as BinA) : a),
        };
      };
      let unshrunk: unknown;
      try {
        runRandomMbt(binModel, () => [makeSecondBBug()], { seeds: [1], steps: 15, shrink: false });
      } catch (e) {
        unshrunk = e;
      }
      const unshrunkErr = unshrunk as MbtError<BinA, BinA>;
      expect(unshrunkErr.failure.originalSteps).toBeUndefined();
      expect(unshrunkErr.failure.trace.length).toBeGreaterThan(2);

      const cappedExecLens: number[] = [];
      let cappedCaught: unknown;
      try {
        runRandomMbt(
          binModel,
          () => {
            let calls = 0;
            const idx = cappedExecLens.length;
            cappedExecLens.push(0);
            const inner = makeSecondBBug();
            return [
              {
                name: inner.name,
                exec(a) {
                  cappedExecLens[idx] = ++calls;
                  return inner.exec(a);
                },
              },
            ];
          },
          { seeds: [1], steps: 15, shrink: true, maxShrinkAttempts: 1 },
        );
      } catch (e) {
        cappedCaught = e;
      }
      expect(cappedCaught).toBeInstanceOf(MbtError);
      expect(cappedExecLens).toHaveLength(2); // 1 initial replay + 1 actual shrink attempt (no empty-trace waste)
      expect(cappedExecLens[1]).toBeGreaterThan(0); // shrink budget went to a real non-empty candidate, not []!

      // Deterministic 1-attempt outcome-mismatch shrink: trace ["a","a","b","b"] MUST shrink to ["b","b"] in 1 attempt
      // (would fail if outcome-mismatch wasted attempt #1 probing impossible []).
      const fixedFourModel: StateMachineModel<number, BinA, BinA> = {
        name: "FixedFourShrinkBudget",
        init: () => 0,
        stateKey: String,
        actions: (s) => (s < 2 ? ["a"] : ["b"]),
        isActionEnabled: () => true,
        step: (s, a) => ({ next: s + 1, outcome: a }),
        invariants: [],
      };
      const budgetLens: number[] = [];
      let budgetCaught: unknown;
      try {
        runRandomMbt(
          fixedFourModel,
          () => {
            let calls = 0;
            const idx = budgetLens.length;
            budgetLens.push(0);
            const inner = makeSecondBBug();
            return [
              {
                name: inner.name,
                exec(a) {
                  budgetLens[idx] = ++calls;
                  return inner.exec(a);
                },
              },
            ];
          },
          { seeds: [1], steps: 4, shrink: true, maxShrinkAttempts: 1 },
        );
      } catch (e) {
        budgetCaught = e;
      }
      expect(budgetCaught).toBeInstanceOf(MbtError);
      const budgetErr = budgetCaught as MbtError<BinA, BinA>;
      expect(budgetErr.failure.kind).toBe("outcome-mismatch");
      expect(budgetErr.failure.originalSteps).toBe(4);
      expect(budgetErr.failure.trace.map((t) => t.action)).toEqual(["b", "b"]);
      expect(budgetLens).toEqual([4, 2]);

      // Mid-trace model-invariant breach must be rejected by isEnabledTrace when shrinking non-model-invariant failures,
      // AND shrinking to length 1 must exit the inner loop immediately without probing [].
      type GuardA = "ok" | "boom" | "bad";
      const invGuardModel: StateMachineModel<number, GuardA, GuardA> = {
        name: "SkipModelInvDuringOutcomeShrink",
        init: () => 0,
        stateKey: String,
        actions: (s) => (s === 0 ? ["ok"] : s === 1 ? ["boom"] : ["bad"]),
        isActionEnabled: () => true,
        step: (s, a) => {
          if (a === "ok") return { next: s + 1, outcome: a };
          if (a === "boom") return { next: s === 0 ? -1 : 2, outcome: a };
          return { next: s, outcome: a };
        },
        invariants: [{ name: "nonNegative", check: (s) => s >= 0 }],
      };
      const invGuardTraces: GuardA[][] = [];
      let invGuardCaught: unknown;
      try {
        runRandomMbt(
          invGuardModel,
          () => {
            const executed: GuardA[] = [];
            invGuardTraces.push(executed);
            return [
              {
                name: "BadOnBad",
                exec(a) {
                  executed.push(a);
                  return a === "bad" ? "ok" : a;
                },
              },
            ];
          },
          { seeds: [1], steps: 3, shrink: true },
        );
      } catch (e) {
        invGuardCaught = e;
      }
      expect(invGuardCaught).toBeInstanceOf(MbtError);
      const invGuardErr = invGuardCaught as MbtError<GuardA, GuardA>;
      expect(invGuardErr.failure.kind).toBe("outcome-mismatch");
      expect(invGuardErr.failure.trace.map((t) => t.action)).toEqual(["bad"]);
      // Replay 0: ["ok","boom","bad"]; ["boom","bad"] skipped by isEnabledTrace (model-invariant breach);
      // Replay 1: ["ok","bad"]; Replay 2: ["ok"]; Replay 3: ["bad"] -> stops immediately (no [] probe!).
      expect(invGuardTraces).toEqual([["ok", "boom", "bad"], ["ok", "bad"], ["ok"], ["bad"]]);

      // model-invariant shrinking must NOT waste maxShrinkAttempts probing [] or non-breaching candidates!
      const invBudgetModel: StateMachineModel<number, BinA, BinA> = {
        name: "ModelInvShrinkBudget",
        init: () => 0,
        stateKey: String,
        actions: (s) => (s < 2 ? ["a"] : ["b"]),
        isActionEnabled: () => true,
        step: (s, a) => ({ next: a === "b" ? s + 10 : s + 1, outcome: a }),
        invariants: [{ name: "s<20", check: (s) => s < 20 }],
      };
      const invBudgetRuns: BinA[][] = [];
      let invBudgetCaught: unknown;
      try {
        runRandomMbt(
          invBudgetModel,
          () => {
            const seen: BinA[] = [];
            invBudgetRuns.push(seen);
            return [{ name: "T", exec: (a) => (seen.push(a), a) }];
          },
          { seeds: [1], steps: 4, shrink: true, maxShrinkAttempts: 1 },
        );
      } catch (e) {
        invBudgetCaught = e;
      }
      expect(invBudgetCaught).toBeInstanceOf(MbtError);
      const invBudgetErr = invBudgetCaught as MbtError<BinA, BinA>;
      expect(invBudgetErr.failure.kind).toBe("model-invariant");
      expect(invBudgetErr.failure.originalSteps).toBe(4);
      expect(invBudgetErr.failure.trace.map((t) => t.action)).toEqual(["b", "b"]);
      // Replay 0 executes ["a","a","b"] (step 4 breaches pre-exec); attempt #1 replays ["b","b"] (executes ["b"]).
      expect(invBudgetRuns).toEqual([["a", "a", "b"], ["b"]]);

      // 2. Non-injective formatAction must NOT break isEnabledTrace or tried deduplication; custom actionKey works.
      type CollideA = { readonly op: "good"; readonly tag: number } | { readonly op: "bad"; readonly tag: number };
      const collideModel: StateMachineModel<number, CollideA, string> = {
        name: "NonInjectiveFormat",
        init: () => 0,
        stateKey: String,
        // State 0 only enables "good"; state >=1 enables "good" and "bad".
        actions: (s) =>
          s === 0
            ? [{ op: "good", tag: 1 }]
            : [
                { op: "good", tag: 1 },
                { op: "bad", tag: 2 },
              ],
        step: (s, a) => ({ next: a.op === "good" ? s + 1 : s, outcome: a.op }),
        invariants: [],
        // Intentionally colliding display formatter!
        formatAction: () => "op",
      };
      let collideCaught: unknown;
      try {
        runRandomMbt(
          collideModel,
          () => [
            {
              name: "BadTarget",
              exec: (a) => (a.op === "bad" ? "WRONG" : a.op),
            },
          ],
          { seeds: [1], steps: 12, shrink: true },
        );
      } catch (e) {
        collideCaught = e;
      }
      expect(collideCaught).toBeInstanceOf(MbtError);
      const collideErr = collideCaught as MbtError<CollideA, string>;
      // Must NOT illegally shrink to ["bad"] (which is disabled at state 0!); minimal legal trace is ["good", "bad"]!
      expect(collideErr.failure.trace.map((t) => t.action.op)).toEqual(["good", "bad"]);

      // Custom actionKey: strips volatile `seq` field so actions(s) matching works despite changing payload.
      type KeyedA = { readonly op: "step" | "boom"; readonly seq: number };
      const keyedModel: StateMachineModel<number, KeyedA, string> = {
        name: "CustomActionKey",
        init: () => 0,
        stateKey: String,
        actions: (s) => [
          { op: "step", seq: s },
          ...(s >= 1 ? ([{ op: "boom", seq: s }] as const) : []),
        ],
        actionKey: (a) => a.op,
        step: (s, a) => ({ next: s + 1, outcome: a.op }),
        invariants: [],
      };
      let keyedCaught: unknown;
      try {
        runRandomMbt(
          keyedModel,
          () => [{ name: "Boom", exec: (a) => (a.op === "boom" ? "FAIL" : a.op) }],
          { seeds: [2], steps: 12, shrink: true },
        );
      } catch (e) {
        keyedCaught = e;
      }
      expect((keyedCaught as MbtError<KeyedA, string>).failure.trace.map((t) => t.action.op)).toEqual([
        "step",
        "boom",
      ]);

      // 3. Sliding-window shrinker deletes odd-indexed pairs (len=4, len=6 where chunk=3 previously skipped chunk=2, and len=5 after single removal).
      type PairA = "init" | "dispose" | "recreate" | "noise" | "trigger";
      const pairModel: StateMachineModel<{ readonly alive: boolean; readonly armed: boolean }, PairA, string> = {
        name: "PairShrink",
        init: () => ({ alive: true, armed: false }),
        stateKey: (s) => `${s.alive}:${s.armed}`,
        isActionEnabled: (s, a) => {
          if (a === "dispose") return s.alive;
          if (a === "recreate") return !s.alive;
          return s.alive;
        },
        actions: (s) => (s.alive ? ["init", "dispose", "noise", "trigger"] : ["recreate"]),
        step: (s, a) => {
          if (a === "init") return { next: { ...s, armed: true }, outcome: "ok" };
          if (a === "dispose") return { next: { ...s, alive: false }, outcome: "ok" };
          if (a === "recreate") return { next: { ...s, alive: true }, outcome: "ok" };
          return { next: s, outcome: "ok" };
        },
        invariants: [],
      };
      const makePairBugTarget = (): MbtTarget<{ readonly alive: boolean; readonly armed: boolean }, PairA, string> => {
        let armed = false;
        return {
          name: "PairBug",
          exec(a) {
            if (a === "init") armed = true;
            if (a === "trigger" && armed) return "BUG";
            return "ok";
          },
        };
      };
      // Deterministic trace generator via seed: craft models that emit fixed length 4, 5, and 6 failing traces!
      const fixedTraces: readonly (readonly PairA[])[] = [
        ["init", "dispose", "recreate", "trigger"], // length 4, odd-indexed pair at [1,2]
        ["init", "dispose", "noise", "recreate", "trigger"], // length 5, pair exposed after removing noise
        ["init", "dispose", "recreate", "noise", "noise", "trigger"], // length 6, chunk=3 -> must visit chunk=2!
      ];
      for (const fixed of fixedTraces) {
        let idx = 0;
        const fixedModel: StateMachineModel<{ readonly alive: boolean; readonly armed: boolean }, PairA, string> = {
          ...pairModel,
          actions: () => (idx < fixed.length ? [fixed[idx++]!] : []),
        };
        let pairCaught: unknown;
        try {
          runRandomMbt(fixedModel, () => [makePairBugTarget()], { seeds: [1], steps: fixed.length, shrink: true });
        } catch (e) {
          pairCaught = e;
        }
        expect(pairCaught).toBeInstanceOf(MbtError);
        expect((pairCaught as MbtError<PairA, string>).failure.trace.map((t) => t.action)).toEqual([
          "init",
          "trigger",
        ]);
      }

      // 4. coverEdges: false vs true AND frontier edge coverage past maxStates.
      const frontierModel: StateMachineModel<number, "stay" | "s1" | "s2" | "s3", number> = {
        name: "FrontierModel",
        init: () => 0,
        stateKey: String,
        actions: (s) => (s === 0 ? ["stay", "s1", "s2", "s3"] : []),
        step: (s, a) => {
          const next = a === "stay" ? s : a === "s1" ? 1 : a === "s2" ? 2 : 3;
          return { next, outcome: next };
        },
        invariants: [],
      };
      // maxStates=2 visits only {0, 1}; s2 and s3 are frontier edges beyond maxStates!
      const withEdges = exploreFiniteStates(frontierModel, {
        maxDepth: 2,
        maxStates: 2,
        coverEdges: true,
        maxReplayTraces: 20,
      });
      expect(withEdges.truncated).toBe(true);
      expect(withEdges.transitionsExplored).toBe(4);
      expect(withEdges.transitionsReplayed).toBe(4);
      expect(withEdges.transitionsDropped).toBe(0);

      const withoutEdges = exploreFiniteStates(frontierModel, {
        maxDepth: 2,
        maxStates: 2,
        coverEdges: false,
        maxReplayTraces: 20,
      });
      expect(withoutEdges.transitionsExplored).toBe(4);
      expect(withoutEdges.transitionsReplayed).toBe(1); // only tree edge 0->1
      expect(withoutEdges.transitionsDropped).toBe(3); // stay + frontier s2 + frontier s3

      // Bug ONLY reachable on frontier transition "s3" MUST be caught by runExhaustiveMbt when coverEdges: true!
      let frontierBug: unknown;
      try {
        runExhaustiveMbt(
          frontierModel,
          () => [{ name: "FrontierBug", exec: (a) => (a === "s3" ? 999 : a === "s2" ? 2 : a === "s1" ? 1 : 0) }],
          { maxDepth: 2, maxStates: 2, coverEdges: true, maxReplayTraces: 20 },
        );
      } catch (e) {
        frontierBug = e;
      }
      expect(frontierBug).toBeInstanceOf(MbtError);
      expect((frontierBug as MbtError).failure.trace.map((t) => t.action)).toEqual(["s3"]);

      // 5. exploreFiniteStates edge-accounting boundaries & distinct frontier-state prioritization.
      const dupEdgeModel: StateMachineModel<number, "stay" | "go" | "f1a" | "f1b" | "f2" | "back", number> = {
        name: "DupFrontierAccounting",
        init: () => 0,
        stateKey: String,
        // Both f1a and f1b reach unseen frontier state 2; f2 reaches distinct unseen frontier state 3!
        actions: (s) => (s === 0 ? ["stay", "stay", "go", "f1a", "f1b", "f2"] : ["back"]),
        step: (s, a) => {
          if (a === "stay") return { next: s, outcome: 0 };
          if (a === "go") return { next: 1, outcome: 1 };
          if (a === "f1a" || a === "f1b") return { next: 2, outcome: 2 };
          if (a === "f2") return { next: 3, outcome: 3 };
          return { next: 0, outcome: 0 };
        },
        invariants: [],
      };
      for (const opts of [
        { maxDepth: 0, maxStates: 10, coverEdges: true, maxReplayTraces: 10 },
        { maxDepth: 2, maxStates: 1, coverEdges: true, maxReplayTraces: 10 },
        { maxDepth: 2, maxStates: 2, coverEdges: true, maxReplayTraces: 0 },
        { maxDepth: 2, maxStates: 2, coverEdges: true, maxReplayTraces: 1 },
        { maxDepth: 2, maxStates: 2, coverEdges: false, maxReplayTraces: 10 },
      ]) {
        const st = exploreFiniteStates(dupEdgeModel, opts);
        expect(st.transitionsReplayed).toBeGreaterThanOrEqual(0);
        expect(st.transitionsDropped).toBeGreaterThanOrEqual(0);
        expect(st.transitionsReplayed + st.transitionsDropped).toBe(st.transitionsExplored);
      }
      // With maxStates=2 and maxReplayTraces=4 (1 leaf ["go"] + 1 internal self-loop ["stay","stay"] + 2 frontier slots),
      // distinct unseen frontier states {2, 3} MUST both be covered (f1a and f2) ahead of duplicate f1b -> state 2!
      const prio = exploreFiniteStates(dupEdgeModel, {
        maxDepth: 2,
        maxStates: 2,
        coverEdges: true,
        maxReplayTraces: 4,
      });
      expect(prio.coveringTraces).toContainEqual(["f1a"]);
      expect(prio.coveringTraces).toContainEqual(["f2"]);
      expect(prio.transitionsReplayed + prio.transitionsDropped).toBe(prio.transitionsExplored);

      // 6. Pool(cap=2, bfs) catches ABA get/remove + recreate poolId reuse + disposed capacity, AND random shrinks to 4 steps!
      const makeBuggyPoolTarget = (
        cap: number,
        bug: "aba-get" | "aba-remove" | "recreate-id" | "disposed-cap",
      ): MbtTarget<PoolState, PoolAction, PoolOutcome> => {
        const mk = (id: number) => ({
          alive: true,
          poolId: id,
          gens: Array.from({ length: cap }, () => 1),
          occ: Array.from({ length: cap }, () => false),
          vals: Array.from({ length: cap }, () => 0),
          freeStack: Array.from({ length: cap }, (_, i) => cap - 1 - i),
        });
        const pools = [mk(1), mk(2)];
        let nextPoolId = 3;
        const handles = new Map<number, { poolId: number; index: number; gen: number }>();
        return {
          name: `BuggyPool(${bug})`,
          exec(a) {
            if (a.op === "recreate") {
              pools[a.pool] = mk(bug === "recreate-id" ? pools[a.pool]!.poolId : nextPoolId++);
              return ok(undefined);
            }
            const p = pools[a.pool]!;
            if (a.op === "dispose") {
              p.alive = false;
              return ok(undefined);
            }
            if (!p.alive) return trapped("T008");
            if (a.op === "insert") {
              if (p.freeStack.length === 0) return ok(undefined);
              const index = p.freeStack.pop()!;
              const gen = p.gens[index]!;
              p.occ[index] = true;
              p.vals[index] = a.val;
              const h = { poolId: p.poolId, index, gen };
              handles.set(a.tokId, h);
              return ok(h);
            }
            const h = handles.get(a.tok)!;
            const valid = h.poolId === p.poolId && p.occ[h.index] && p.gens[h.index] === h.gen;
            if (a.op === "has") return ok(valid);
            if (a.op === "get" && bug === "aba-get") {
              if (h.poolId !== p.poolId || !p.occ[h.index]) return trapped("T011");
              return ok(p.vals[h.index]!);
            }
            if (a.op === "remove" && bug === "aba-remove") {
              if (h.poolId !== p.poolId || !p.occ[h.index]) return trapped("T011");
              const v = p.vals[h.index]!;
              p.occ[h.index] = false;
              p.gens[h.index] = p.gens[h.index]! + 1;
              p.freeStack.push(h.index);
              return ok(v);
            }
            if (!valid) return trapped("T011");
            if (a.op === "get") return ok(p.vals[h.index]!);
            if (a.op === "set") {
              p.vals[h.index] = a.val;
              return ok(undefined);
            }
            const v = p.vals[h.index]!;
            p.occ[h.index] = false;
            p.gens[h.index] = p.gens[h.index]! + 1;
            p.freeStack.push(h.index);
            return ok(v);
          },
          checkInvariants(s) {
            if (bug === "disposed-cap" && (!s.pools[0].alive || !s.pools[1].alive)) {
              return "disposed capacity failed to trap T008";
            }
            return undefined;
          },
        };
      };

      for (const bug of ["aba-get", "aba-remove", "recreate-id", "disposed-cap"] as const) {
        let caught: unknown;
        try {
          runExhaustiveMbt(makePoolModel(2, "bfs"), () => [makeBuggyPoolTarget(2, bug)], {
            maxDepth: 5,
            maxStates: 160,
            coverEdges: true,
            maxReplayTraces: 650,
          });
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(MbtError);
        const err = caught as MbtError<PoolAction, PoolOutcome>;
        expect(err.failure.kind).toBe(bug === "disposed-cap" ? "target-invariant" : "outcome-mismatch");
        if (bug === "aba-get") {
          const ops = err.failure.trace.map((t) => t.action.op);
          expect(ops.slice(0, 3)).toEqual(["insert", "remove", "insert"]);
          expect(ops[ops.length - 1]).toBe("get");
          expect(err.failure.trace[err.failure.trace.length - 1]!.expected).toEqual(trapped("T011"));
        }
      }

      let abaRandCaught: unknown;
      try {
        runRandomMbt(makePoolModel(2, "random"), () => [makeBuggyPoolTarget(2, "aba-get")], {
          seeds: Array.from({ length: 15 }, (_, i) => 7001 + i),
          steps: 45,
          shrink: true,
        });
      } catch (e) {
        abaRandCaught = e;
      }
      expect(abaRandCaught).toBeInstanceOf(MbtError);
      const abaRandErr = abaRandCaught as MbtError<PoolAction, PoolOutcome>;
      expect(abaRandErr.failure.kind).toBe("outcome-mismatch");
      expect(abaRandErr.failure.trace.map((t) => t.action.op)).toEqual(["insert", "remove", "insert", "get"]);

      // 7. Arena(cap=27, random) shrinks an injected non-zero write bug cleanly to 3 steps thanks to explicit bufId!
      const makeBuggyArenaTarget = (): MbtTarget<ArenaState, ArenaAction, ArenaOutcome> => {
        const ars = [
          { alive: true, id: 1, off: 0, gen: 1 },
          { alive: true, id: 2, off: 0, gen: 1 },
        ];
        let nextId = 3;
        const bufs = new Map<
          number,
          { arenaIdx: 0 | 1; arenaId: number; gen: number; len: number; vals: (number | bigint)[] }
        >();
        const lay = { u8: [1, 1], i32: [4, 4], i64: [8, 8] } as const;
        return {
          name: "BuggyArenaWrite",
          exec(act) {
            if (act.op === "recreate") {
              ars[act.arena] = { alive: true, id: nextId++, off: 0, gen: 1 };
              return ok(undefined);
            }
            const a = ars[act.arena]!;
            if (act.op === "dispose") {
              a.alive = false;
              return ok(undefined);
            }
            if (!a.alive) return trapped("T008");
            if (act.op === "reset") {
              a.off = 0;
              a.gen++;
              return ok(undefined);
            }
            if (act.op === "alloc") {
              const [sz, al] = lay[act.kind];
              const aligned = Math.ceil(a.off / al) * al;
              const end = aligned + act.len * sz;
              if (end > 27) return ok(undefined);
              a.off = end;
              bufs.set(act.bufId, {
                arenaIdx: act.arena,
                arenaId: a.id,
                gen: a.gen,
                len: act.len,
                vals: Array.from({ length: act.len }, () => act.init),
              });
              return ok({ arenaId: a.id, offset: aligned, length: act.len, gen: a.gen });
            }
            const b = bufs.get(act.bufId)!;
            if (b.arenaIdx !== act.arena || b.arenaId !== a.id || b.gen !== a.gen) return trapped("T012");
            if (act.idx >= b.len) return trapped("T002");
            if (act.op === "write") {
              // INJECTED BUG: non-zero idx write corrupts index 0!
              b.vals[act.idx > 0 ? 0 : act.idx] = act.val;
              return ok(undefined);
            }
            return ok(b.vals[act.idx]);
          },
        };
      };
      let arenaShrinkCaught: unknown;
      try {
        runRandomMbt(makeArenaModel(27, "random"), () => [makeBuggyArenaTarget()], {
          seeds: [3001, 3002, 3003, 3004, 3005],
          steps: 50,
          shrink: true,
        });
      } catch (e) {
        arenaShrinkCaught = e;
      }
      expect(arenaShrinkCaught).toBeInstanceOf(MbtError);
      const arenaShrinkErr = arenaShrinkCaught as MbtError<ArenaAction, ArenaOutcome>;
      expect(arenaShrinkErr.failure.kind).toBe("outcome-mismatch");
      expect(arenaShrinkErr.failure.originalSteps).toBeGreaterThan(3);
      expect(arenaShrinkErr.failure.trace.map((t) => t.action.op)).toEqual(["alloc", "write", "read"]);

      // Arena isActionEnabled must reject cross-kind write (e.g. failed alloc reuse across ElemKind) & out-of-range values.
      const arenaModel = makeArenaModel(27, "random");
      const sWithU8 = arenaModel.step(arenaModel.init(), {
        op: "alloc",
        arena: 0,
        kind: "u8",
        len: 1,
        init: 5,
        bufId: 0,
      }).next;
      expect(
        arenaModel.isActionEnabled!(sWithU8, { op: "write", arena: 0, bufId: 0, kind: "u8", idx: 0, val: 42 }),
      ).toBe(true);
      expect(
        arenaModel.isActionEnabled!(sWithU8, { op: "write", arena: 0, bufId: 0, kind: "i64", idx: 0, val: -5000000000n }),
      ).toBe(false);
      expect(
        arenaModel.isActionEnabled!(sWithU8, { op: "write", arena: 0, bufId: 0, kind: "i32", idx: 0, val: 42 }),
      ).toBe(false);
      expect(
        arenaModel.isActionEnabled!(sWithU8, { op: "write", arena: 0, bufId: 0, kind: "u8", idx: 0, val: 256 }),
      ).toBe(false);
      expect(
        arenaModel.isActionEnabled!(sWithU8, { op: "write", arena: 0, bufId: 0, kind: "u8", idx: 0, val: -1 }),
      ).toBe(false);
      expect(
        arenaModel.isActionEnabled!(sWithU8, { op: "write", arena: 0, bufId: 0, kind: "u8", idx: 0, val: -0 }),
      ).toBe(false);
      const sWithI32 = arenaModel.step(sWithU8, { op: "alloc", arena: 0, kind: "i32", len: 1, init: 0, bufId: 1 }).next;
      expect(
        arenaModel.isActionEnabled!(sWithI32, { op: "write", arena: 0, bufId: 1, kind: "i32", idx: 0, val: 2147483648 }),
      ).toBe(false);
      expect(
        arenaModel.isActionEnabled!(sWithI32, { op: "write", arena: 0, bufId: 1, kind: "i32", idx: 0, val: -0 }),
      ).toBe(false);
      const sWithI64 = arenaModel.step(sWithI32, { op: "alloc", arena: 0, kind: "i64", len: 1, init: 0n, bufId: 2 }).next;
      expect(
        arenaModel.isActionEnabled!(sWithI64, { op: "write", arena: 0, bufId: 2, kind: "i64", idx: 0, val: 1n << 63n }),
      ).toBe(false);

      // End-to-end shrinking when an OOS i64 alloc causes bufId=1 to be reused for a u8 buffer:
      // deleting the blocking i64 alloc turns the OOS alloc into a live i64 bufId=1, and isActionEnabled must
      // reject pairing it with the u8 write so a strict-typed target never crashes with a TypeError!
      const oosReuseTrace: readonly ArenaAction[] = [
        { op: "alloc", arena: 0, kind: "i64", len: 2, init: 10n, bufId: 0 }, // offset=16
        { op: "alloc", arena: 0, kind: "i64", len: 2, init: 20n, bufId: 1 }, // OOS (32 > 27)
        { op: "alloc", arena: 0, kind: "u8", len: 2, init: 5, bufId: 1 }, // succeeds as u8!
        { op: "write", arena: 0, bufId: 1, kind: "u8", idx: 1, val: 99 }, // triggers idx>0 bug
        { op: "read", arena: 0, bufId: 1, idx: 1 },
      ];
      let oosIdx = 0;
      const oosModel: StateMachineModel<ArenaState, ArenaAction, ArenaOutcome> = {
        ...arenaModel,
        actions: () => (oosIdx < oosReuseTrace.length ? [oosReuseTrace[oosIdx++]!] : []),
      };
      const makeStrictTypedBuggyArena = (): MbtTarget<ArenaState, ArenaAction, ArenaOutcome> => {
        const inner = makeBuggyArenaTarget();
        const kinds = new Map<number, "u8" | "i32" | "i64">();
        return {
          name: "StrictTypedBuggyArena",
          exec(act) {
            if (act.op === "write" && kinds.get(act.bufId) !== act.kind) {
              throw new TypeError(`cross-kind write reached target: buf#${act.bufId} is ${kinds.get(act.bufId)}, got ${act.kind}`);
            }
            const res = inner.exec(act);
            if (act.op === "alloc" && res.kind === "ok" && res.value !== undefined) {
              kinds.set(act.bufId, act.kind);
            }
            return res;
          },
        };
      };
      let oosCaught: unknown;
      try {
        runRandomMbt(oosModel, () => [makeStrictTypedBuggyArena()], { seeds: [1], steps: oosReuseTrace.length, shrink: true });
      } catch (e) {
        oosCaught = e;
      }
      expect(oosCaught).toBeInstanceOf(MbtError);
      const oosErr = oosCaught as MbtError<ArenaAction, ArenaOutcome>;
      expect(oosErr.failure.kind).toBe("outcome-mismatch");
      expect(oosErr.failure.trace.map((t) => t.action)).toEqual([
        { op: "alloc", arena: 0, kind: "u8", len: 2, init: 5, bufId: 1 },
        { op: "write", arena: 0, bufId: 1, kind: "u8", idx: 1, val: 99 },
        { op: "read", arena: 0, bufId: 1, idx: 1 },
      ]);
    });
  });
}
