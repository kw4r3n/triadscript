// Reusable TLA+/Quint-inspired finite-state model checker and Model-Based Testing (MBT) harness.
// Supports:
//   1. Declarative invariant rules checked on every reachable state.
//   2. Exhaustive bounded BFS state-space exploration with shortest counterexample traces.
//   3. Model-Based Testing replaying BFS covering traces and seeded random walks against
//      one or more concrete runtime targets (e.g. C Node-API and freestanding Wasm simultaneously),
//      with automatic counterexample trace shrinking on random-walk failures.
import { isDeepStrictEqual } from "node:util";
import { Trap, type TrapCode } from "@triad/core";

export type Outcome<T = unknown> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "trap"; readonly code: TrapCode };

export function ok<T>(value: T): Outcome<T> {
  return { kind: "ok", value };
}

export function trapped(code: TrapCode): Outcome<never> {
  return { kind: "trap", code };
}

/** Captures a normal return value or Triad `Trap` code; rethrows unexpected host exceptions. */
export function captureOutcome<T>(fn: () => T): Outcome<T> {
  try {
    return { kind: "ok", value: fn() };
  } catch (e: unknown) {
    if (e instanceof Trap) {
      return { kind: "trap", code: e.code };
    }
    throw e;
  }
}

export interface InvariantRule<S> {
  readonly name: string;
  readonly check: (state: S) => boolean;
}

export interface StateMachineModel<S, A, O> {
  readonly name: string;
  init(): S;
  stateKey(state: S): string;
  actions(state: S): readonly A[];
  step(state: S, action: A): { readonly next: S; readonly outcome: O };
  readonly invariants: readonly InvariantRule<S>[];
  /** Optional TLA+ enabling guard for `action` in `state` (used during trace shrinking). */
  isActionEnabled?(state: S, action: A): boolean;
  formatAction?(action: A): string;
  formatState?(state: S): string;
  actionKey?(action: A): string;
}

export interface MbtTarget<S, A, O> {
  readonly name: string;
  exec(action: A): O;
  /** Returns a violation message if concrete target state disagrees with `modelState`. */
  checkInvariants?(modelState: S): string | undefined;
  /** Cleans up resources. When `clean` is true, may assert post-teardown invariants (e.g. zero leaks). */
  dispose?(clean: boolean): void;
}

export interface TraceStep<A, O> {
  readonly step: number;
  readonly action: A;
  readonly expected: O;
  readonly actuals?: Readonly<Record<string, O>>;
}

export interface MbtFailure<A, O> {
  readonly model: string;
  readonly kind:
    | "model-invariant"
    | "outcome-mismatch"
    | "target-invariant"
    | "target-error"
    | "teardown";
  readonly reason: string;
  readonly seed?: number;
  readonly originalSteps?: number;
  readonly trace: readonly TraceStep<A, O>[];
  readonly finalState?: string;
}

export class MbtError<A = unknown, O = unknown> extends Error {
  readonly failure: MbtFailure<A, O>;

  constructor(failure: MbtFailure<A, O>, formatAction?: (a: A) => string) {
    super(formatFailure(failure, formatAction));
    this.name = "MbtError";
    this.failure = failure;
  }
}

export interface ExploreOptions {
  readonly maxDepth: number;
  readonly maxStates: number;
  /** When true (default), covering traces also probe self-loops and back-edges up to `maxReplayTraces`. */
  readonly coverEdges?: boolean;
  readonly maxReplayTraces?: number;
}

export interface ExploreStats<A> {
  readonly statesExplored: number;
  readonly transitionsExplored: number;
  readonly transitionsReplayed: number;
  readonly transitionsDropped: number;
  readonly maxDepthReached: number;
  readonly truncated: boolean;
  readonly leavesTruncated: boolean;
  readonly tracesTruncated: boolean;
  readonly coveringTraces: readonly (readonly A[])[];
}

export interface RandomMbtOptions {
  readonly seeds: readonly number[];
  readonly steps: number;
  readonly shrink?: boolean;
  readonly maxShrinkAttempts?: number;
}

export interface RandomMbtStats {
  readonly seedsRun: number;
  readonly totalSteps: number;
  readonly uniqueStatesVisited: number;
}

export interface ExhaustiveMbtStats {
  readonly statesExplored: number;
  readonly transitionsExplored: number;
  readonly transitionsReplayed: number;
  readonly transitionsDropped: number;
  readonly maxDepthReached: number;
  readonly truncated: boolean;
  readonly leavesTruncated: boolean;
  readonly tracesTruncated: boolean;
  readonly tracesReplayed: number;
  readonly stepsReplayed: number;
}

/** Deterministic Mulberry32 PRNG for 100% reproducible random exploration. */
export function createPrng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function deepOutcomeEq(a: unknown, b: unknown): boolean {
  return isDeepStrictEqual(a, b);
}

export function defaultFormat(v: unknown): string {
  return formatValue(v, new Set());
}

function formatValue(v: unknown, seen: Set<object>): string {
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean":
      return v ? "true" : "false";
    case "number":
      return Object.is(v, -0) ? "-0" : String(v);
    case "bigint":
      return `${v}n`;
    case "string":
      return JSON.stringify(v);
    case "symbol":
      return String(v);
    case "function":
      return `[Function ${v.name || "anonymous"}]`;
  }
  if (seen.has(v)) return "[Circular]";
  seen.add(v);
  try {
    if (Array.isArray(v)) {
      return `[${Array.from(v, (el) => formatValue(el, seen)).join(",")}]`;
    }
    if (v instanceof Date) {
      return Number.isNaN(v.getTime()) ? "Date(Invalid)" : `Date(${v.toISOString()})`;
    }
    if (v instanceof RegExp) {
      return String(v);
    }
    if (v instanceof Error) {
      return `${v.name}(${JSON.stringify(v.message)})`;
    }
    if (ArrayBuffer.isView(v)) {
      const elems =
        v instanceof DataView
          ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
          : (v as unknown as ArrayLike<number | bigint>);
      const tag = v.constructor?.name || "TypedArray";
      return `${tag}[${Array.from(elems, (el) => formatValue(el, seen)).join(",")}]`;
    }
    if (v instanceof ArrayBuffer) {
      return `ArrayBuffer[${Array.from(new Uint8Array(v), (el) => formatValue(el, seen)).join(",")}]`;
    }
    if (v instanceof Map) {
      return `Map{${[...v.entries()].map(([k, val]) => `${formatValue(k, seen)}=>${formatValue(val, seen)}`).join(",")}}`;
    }
    if (v instanceof Set) {
      return `Set{${[...v.values()].map((val) => formatValue(val, seen)).join(",")}}`;
    }
    return `{${Object.entries(v).map(([k, val]) => `${JSON.stringify(k)}:${formatValue(val, seen)}`).join(",")}}`;
  } finally {
    seen.delete(v);
  }
}

function formatFailure<A, O>(f: MbtFailure<A, O>, formatAction?: (a: A) => string): string {
  const fmtA = formatAction ?? defaultFormat;
  const metaParts: string[] = [`${f.trace.length} step${f.trace.length === 1 ? "" : "s"}`];
  if (f.originalSteps !== undefined && f.originalSteps !== f.trace.length) {
    metaParts.push(`shrunk from ${f.originalSteps}`);
  }
  if (f.seed !== undefined) metaParts.push(`seed=${f.seed}`);
  const lines = [
    `[MBT:${f.model}] ${f.kind}: ${f.reason}`,
    `Counterexample trace (${metaParts.join(", ")}):`,
  ];
  if (f.trace.length === 0) {
    lines.push("  (initial state)");
  } else {
    for (let i = 0; i < f.trace.length; i++) {
      const e = f.trace[i]!;
      const isLast = i === f.trace.length - 1;
      let line = `  ${e.step}. ${fmtA(e.action)} => model=${defaultFormat(e.expected)}`;
      if (e.actuals) {
        const parts = Object.entries(e.actuals).map(([k, v]) => `${k}=${defaultFormat(v)}`);
        line += ` | ${parts.join(", ")}`;
      }
      if (isLast) line += "  <-- FAILED";
      lines.push(line);
    }
  }
  if (f.finalState) lines.push(`Final model state: ${f.finalState}`);
  return lines.join("\n");
}

function checkModelInvariants<S>(model: StateMachineModel<S, unknown, unknown>, state: S): string | undefined {
  for (const inv of model.invariants) {
    if (!inv.check(state)) return `invariant '${inv.name}' violated`;
  }
  return undefined;
}

/**
 * Exhaustive bounded BFS state-space exploration (TLA+/Quint model checking).
 * Verifies every invariant in every reachable state up to `maxDepth`/`maxStates` and
 * returns a shortest counterexample trace on the first violation.
 */
export function exploreFiniteStates<S, A, O>(
  model: StateMachineModel<S, A, O>,
  opts: ExploreOptions,
): ExploreStats<A> {
  const initState = model.init();
  const initFail = checkModelInvariants(model, initState);
  if (initFail) {
    throw new MbtError<A, O>(
      {
        model: model.name,
        kind: "model-invariant",
        reason: `${initFail} in initial state`,
        trace: [],
        finalState: model.formatState?.(initState),
      },
      model.formatAction,
    );
  }

  interface Node {
    readonly id: number;
    readonly parent: Node | null;
    readonly state: S;
    readonly key: string;
    readonly trace: readonly A[];
    readonly steps: readonly TraceStep<A, O>[];
    readonly depth: number;
    hasTreeChild: boolean;
    selfLoops: A[];
  }

  interface EdgeTrace {
    readonly parent: Node;
    readonly trace: readonly A[];
  }

  const initKey = model.stateKey(initState);
  const root: Node = {
    id: 0,
    parent: null,
    state: initState,
    key: initKey,
    trace: [],
    steps: [],
    depth: 0,
    hasTreeChild: false,
    selfLoops: [],
  };
  const visited = new Set<string>([initKey]);
  const queue: Node[] = [root];
  const seenFrontierKeys = new Set<string>();
  const primaryFrontierEdges: EdgeTrace[] = [];
  const secondaryFrontierEdges: EdgeTrace[] = [];
  const backEdges: EdgeTrace[] = [];
  const coverEdges = opts.coverEdges ?? true;
  const maxReplayTraces = opts.maxReplayTraces ?? 250;

  let head = 0;
  let transitionsExplored = 0;
  let maxDepthReached = 0;
  let truncated = false;
  let edgesTruncated = false;

  while (head < queue.length) {
    const cur = queue[head++]!;
    if (cur.depth > maxDepthReached) maxDepthReached = cur.depth;
    if (cur.depth >= opts.maxDepth) {
      if (model.actions(cur.state).length > 0) truncated = true;
      continue;
    }

    for (const action of model.actions(cur.state)) {
      const { next, outcome } = model.step(cur.state, action);
      transitionsExplored++;
      const nextStep: TraceStep<A, O> = {
        step: cur.steps.length + 1,
        action,
        expected: outcome,
      };
      const invFail = checkModelInvariants(model, next);
      if (invFail) {
        throw new MbtError<A, O>(
          {
            model: model.name,
            kind: "model-invariant",
            reason: `${invFail} at step ${nextStep.step}`,
            trace: [...cur.steps, nextStep],
            finalState: model.formatState?.(next),
          },
          model.formatAction,
        );
      }

      const nextKey = model.stateKey(next);
      if (next === cur.state) {
        // True no-op self-loop (e.g. trap / full / empty boundary); safe to chain at this state.
        if (coverEdges) cur.selfLoops.push(action);
      } else if (!visited.has(nextKey)) {
        if (visited.size >= opts.maxStates) {
          truncated = true;
          if (coverEdges) {
            if (!seenFrontierKeys.has(nextKey)) {
              seenFrontierKeys.add(nextKey);
              if (primaryFrontierEdges.length < maxReplayTraces) {
                primaryFrontierEdges.push({ parent: cur, trace: [...cur.trace, action] });
              } else {
                edgesTruncated = true;
              }
            } else if (primaryFrontierEdges.length + secondaryFrontierEdges.length < maxReplayTraces) {
              secondaryFrontierEdges.push({ parent: cur, trace: [...cur.trace, action] });
            } else {
              edgesTruncated = true;
            }
          }
        } else {
          visited.add(nextKey);
          cur.hasTreeChild = true;
          queue.push({
            id: queue.length,
            parent: cur,
            state: next,
            key: nextKey,
            trace: [...cur.trace, action],
            steps: [...cur.steps, nextStep],
            depth: cur.depth + 1,
            hasTreeChild: false,
            selfLoops: [],
          });
        }
      } else if (coverEdges) {
        if (backEdges.length < maxReplayTraces) {
          backEdges.push({ parent: cur, trace: [...cur.trace, action] });
        } else {
          edgesTruncated = true;
        }
      }
    }
  }

  // Build compact covering traces in strict priority order so spanning-tree leaves (100% of
  // discovered states) are never evicted by internal self-loop probes, frontier edges, or back-edges:
  //   1. BFS spanning-tree leaves (with any self-loops on that leaf appended)
  //   2. Internal nodes with self-loops
  //   3. Frontier edges (transitions reaching unseen states past maxStates)
  //   4. Back-edges (transitions to already-visited states)
  const coveringTraces: (readonly A[])[] = [];
  const coveredNodes = new Set<number>();
  const markPath = (node: Node): void => {
    let cur: Node | null = node;
    while (cur !== null && !coveredNodes.has(cur.id)) {
      coveredNodes.add(cur.id);
      cur = cur.parent;
    }
  };
  let leavesTruncated = false;
  let tracesTruncated = edgesTruncated;
  let extraTransitionsReplayed = 0;

  for (const node of queue) {
    if (node.hasTreeChild) continue;
    const t = node.selfLoops.length > 0 ? [...node.trace, ...node.selfLoops] : node.trace;
    if (t.length === 0) continue;
    if (coveringTraces.length >= maxReplayTraces) {
      leavesTruncated = true;
      tracesTruncated = true;
      break;
    }
    coveringTraces.push(t);
    markPath(node);
    extraTransitionsReplayed += node.selfLoops.length;
  }
  if (coverEdges) {
    for (const node of queue) {
      if (!node.hasTreeChild || node.selfLoops.length === 0) continue;
      if (coveringTraces.length >= maxReplayTraces) {
        tracesTruncated = true;
        break;
      }
      coveringTraces.push([...node.trace, ...node.selfLoops]);
      markPath(node);
      extraTransitionsReplayed += node.selfLoops.length;
    }
    for (const fe of primaryFrontierEdges) {
      if (coveringTraces.length >= maxReplayTraces) {
        tracesTruncated = true;
        break;
      }
      coveringTraces.push(fe.trace);
      markPath(fe.parent);
      extraTransitionsReplayed++;
    }
    for (const fe of secondaryFrontierEdges) {
      if (coveringTraces.length >= maxReplayTraces) {
        tracesTruncated = true;
        break;
      }
      coveringTraces.push(fe.trace);
      markPath(fe.parent);
      extraTransitionsReplayed++;
    }
    for (const be of backEdges) {
      if (coveringTraces.length >= maxReplayTraces) {
        tracesTruncated = true;
        break;
      }
      coveringTraces.push(be.trace);
      markPath(be.parent);
      extraTransitionsReplayed++;
    }
  }
  if (coveringTraces.length === 0) coveringTraces.push([]);

  const treeEdgesReplayed = coveredNodes.size - (coveredNodes.has(0) ? 1 : 0);
  const transitionsReplayed = treeEdgesReplayed + extraTransitionsReplayed;
  const transitionsDropped = transitionsExplored - transitionsReplayed;

  return {
    statesExplored: visited.size,
    transitionsExplored,
    transitionsReplayed,
    transitionsDropped,
    maxDepthReached,
    truncated,
    leavesTruncated,
    tracesTruncated,
    coveringTraces,
  };
}

/**
 * Replays a concrete action trace simultaneously against the reference model and all targets,
 * checking model invariants, outcome parity across all targets, concrete target invariants,
 * and clean teardown (e.g. zero leaks).
 */
export function replayTrace<S, A, O>(
  model: StateMachineModel<S, A, O>,
  trace: readonly A[],
  createTargets: () => readonly MbtTarget<S, A, O>[],
  meta?: { readonly seed?: number; readonly originalSteps?: number },
): void {
  let state = model.init();
  const initInv = checkModelInvariants(model, state);
  if (initInv) {
    throw new MbtError<A, O>(
      {
        model: model.name,
        kind: "model-invariant",
        reason: `${initInv} in initial state`,
        seed: meta?.seed,
        originalSteps: meta?.originalSteps,
        trace: [],
        finalState: model.formatState?.(state),
      },
      model.formatAction,
    );
  }

  const targets = createTargets();
  const history: TraceStep<A, O>[] = [];
  let clean = false;

  try {
    const seenTargetNames = new Set<string>();
    for (const target of targets) {
      if (seenTargetNames.has(target.name)) {
        throw new Error(`[MBT:${model.name}] duplicate target name '${target.name}'`);
      }
      seenTargetNames.add(target.name);
    }

    for (const target of targets) {
      let viol: string | undefined;
      try {
        viol = target.checkInvariants?.(state);
      } catch (e: unknown) {
        if (e instanceof MbtError) throw e;
        throw new MbtError<A, O>(
          {
            model: model.name,
            kind: "target-error",
            reason: `target '${target.name}' initial checkInvariants threw: ${e instanceof Error ? e.message : String(e)}`,
            seed: meta?.seed,
            originalSteps: meta?.originalSteps,
            trace: [],
            finalState: model.formatState?.(state),
          },
          model.formatAction,
        );
      }
      if (viol) {
        throw new MbtError<A, O>(
          {
            model: model.name,
            kind: "target-invariant",
            reason: `target '${target.name}' initial invariant failed: ${viol}`,
            seed: meta?.seed,
            originalSteps: meta?.originalSteps,
            trace: [],
            finalState: model.formatState?.(state),
          },
          model.formatAction,
        );
      }
    }

    for (let i = 0; i < trace.length; i++) {
      const action = trace[i]!;
      const { next, outcome: expected } = model.step(state, action);
      const invFail = checkModelInvariants(model, next);
      if (invFail) {
        history.push({ step: i + 1, action, expected });
        state = next;
        throw new MbtError<A, O>(
          {
            model: model.name,
            kind: "model-invariant",
            reason: `${invFail} at step ${i + 1}`,
            seed: meta?.seed,
            originalSteps: meta?.originalSteps,
            trace: history,
            finalState: model.formatState?.(state),
          },
          model.formatAction,
        );
      }

      const actuals = Object.create(null) as Record<string, O>;
      for (const target of targets) {
        try {
          actuals[target.name] = target.exec(action);
        } catch (e: unknown) {
          if (e instanceof MbtError) throw e;
          history.push({ step: i + 1, action, expected, actuals });
          throw new MbtError<A, O>(
            {
              model: model.name,
              kind: "target-error",
              reason: `target '${target.name}' threw at step ${i + 1}: ${e instanceof Error ? e.message : String(e)}`,
              seed: meta?.seed,
              originalSteps: meta?.originalSteps,
              trace: history,
              finalState: model.formatState?.(next),
            },
            model.formatAction,
          );
        }
      }
      const entry: TraceStep<A, O> = {
        step: i + 1,
        action,
        expected,
        actuals,
      };
      history.push(entry);
      state = next;

      for (const target of targets) {
        const actual = actuals[target.name]!;
        if (!deepOutcomeEq(actual, expected)) {
          throw new MbtError<A, O>(
            {
              model: model.name,
              kind: "outcome-mismatch",
              reason: `target '${target.name}' diverged from model at step ${entry.step}`,
              seed: meta?.seed,
              originalSteps: meta?.originalSteps,
              trace: history,
              finalState: model.formatState?.(state),
            },
            model.formatAction,
          );
        }
      }

      for (const target of targets) {
        let viol: string | undefined;
        try {
          viol = target.checkInvariants?.(state);
        } catch (e: unknown) {
          if (e instanceof MbtError) throw e;
          throw new MbtError<A, O>(
            {
              model: model.name,
              kind: "target-error",
              reason: `target '${target.name}' checkInvariants threw at step ${entry.step}: ${e instanceof Error ? e.message : String(e)}`,
              seed: meta?.seed,
              originalSteps: meta?.originalSteps,
              trace: history,
              finalState: model.formatState?.(state),
            },
            model.formatAction,
          );
        }
        if (viol) {
          throw new MbtError<A, O>(
            {
              model: model.name,
              kind: "target-invariant",
              reason: `target '${target.name}' invariant failed at step ${entry.step}: ${viol}`,
              seed: meta?.seed,
              originalSteps: meta?.originalSteps,
              trace: history,
              finalState: model.formatState?.(state),
            },
            model.formatAction,
          );
        }
      }
    }

    clean = true;
  } finally {
    let teardownErr: unknown = undefined;
    for (const target of targets) {
      try {
        target.dispose?.(clean);
      } catch (e: unknown) {
        if (clean && teardownErr === undefined) teardownErr = e;
      }
    }
    if (clean && teardownErr !== undefined) {
      if (teardownErr instanceof MbtError) throw teardownErr;
      throw new MbtError<A, O>(
        {
          model: model.name,
          kind: "teardown",
          reason: teardownErr instanceof Error ? teardownErr.message : String(teardownErr),
          seed: meta?.seed,
          originalSteps: meta?.originalSteps,
          trace: history,
          finalState: model.formatState?.(state),
        },
        model.formatAction,
      );
    }
  }
}

/** Runs exhaustive BFS model checking, then replays all covering traces against concrete targets. */
export function runExhaustiveMbt<S, A, O>(
  model: StateMachineModel<S, A, O>,
  createTargets: () => readonly MbtTarget<S, A, O>[],
  opts: ExploreOptions,
): ExhaustiveMbtStats {
  const stats = exploreFiniteStates(model, opts);
  let stepsReplayed = 0;
  for (const trace of stats.coveringTraces) {
    replayTrace(model, trace, createTargets);
    stepsReplayed += trace.length;
  }
  return {
    statesExplored: stats.statesExplored,
    transitionsExplored: stats.transitionsExplored,
    transitionsReplayed: stats.transitionsReplayed,
    transitionsDropped: stats.transitionsDropped,
    maxDepthReached: stats.maxDepthReached,
    truncated: stats.truncated,
    leavesTruncated: stats.leavesTruncated,
    tracesTruncated: stats.tracesTruncated,
    tracesReplayed: stats.coveringTraces.length,
    stepsReplayed,
  };
}

function isEnabledTrace<S, A, O>(
  model: StateMachineModel<S, A, O>,
  trace: readonly A[],
  expectModelInvariantBreach: boolean,
): boolean {
  const keyFn = model.actionKey ?? defaultFormat;
  let s = model.init();
  if (checkModelInvariants(model, s)) return expectModelInvariantBreach;
  for (const a of trace) {
    if (model.isActionEnabled) {
      if (!model.isActionEnabled(s, a)) return false;
    } else {
      const want = keyFn(a);
      const enabled = model.actions(s);
      if (!enabled.some((cand) => keyFn(cand) === want)) return false;
    }
    s = model.step(s, a).next;
    // On invariant breach, replayTrace aborts immediately with "model-invariant":
    // accept early when shrinking a model-invariant failure, otherwise reject to avoid a wasted attempt.
    if (checkModelInvariants(model, s)) return expectModelInvariantBreach;
  }
  // When shrinking a model-invariant failure, a candidate that never breaches any invariant cannot reproduce it.
  return !expectModelInvariantBreach;
}

function shrinkFailingTrace<S, A, O>(
  model: StateMachineModel<S, A, O>,
  initialTrace: readonly A[],
  initialErr: MbtError<A, O>,
  createTargets: () => readonly MbtTarget<S, A, O>[],
  seed: number,
  maxAttempts: number,
): MbtError<A, O> {
  const originalSteps = initialErr.failure.trace.length;
  let bestTrace = initialTrace.slice(0, originalSteps);
  let bestErr = initialErr;
  const targetKind = initialErr.failure.kind;
  const keyFn = model.actionKey ?? defaultFormat;
  const tried = new Set<string>([bestTrace.map(keyFn).join("\0")]);
  let attempts = 0;

  const tryCandidate = (cand: readonly A[]): boolean => {
    if (attempts >= maxAttempts || cand.length >= bestTrace.length) return false;
    const sig = cand.map(keyFn).join("\0");
    if (tried.has(sig)) return false;
    tried.add(sig);
    if (!isEnabledTrace(model, cand, targetKind === "model-invariant")) return false;
    attempts++;
    try {
      replayTrace(model, cand, createTargets, { seed, originalSteps });
      return false;
    } catch (e: unknown) {
      if (e instanceof MbtError && e.failure.kind === targetKind) {
        bestTrace = cand.slice(0, e.failure.trace.length);
        bestErr = e as MbtError<A, O>;
        tried.add(bestTrace.map(keyFn).join("\0"));
        return true;
      }
      return false;
    }
  };

  // Probe the empty trace first so 0-step-reproducible teardown/init failures shrink immediately to [].
  // Skip outcome-mismatch (requires >= 1 action) and model-invariant (init() already passed when trace.length > 0).
  if (bestTrace.length > 0 && targetKind !== "outcome-mismatch" && targetKind !== "model-invariant") {
    tryCandidate([]);
  }

  // Delta-debugging chunk deletion with sliding-window passes for small chunks (chunk <= 2) until fixed point.
  let anyReduced = true;
  while (anyReduced && attempts < maxAttempts && bestTrace.length > 1) {
    anyReduced = false;
    let chunk = Math.max(1, Math.floor(bestTrace.length / 2));
    while (chunk >= 1 && attempts < maxAttempts && bestTrace.length > 1) {
      let reduced = false;
      for (let start = 0; start < bestTrace.length && attempts < maxAttempts && bestTrace.length > 1; ) {
        const step = chunk <= 2 ? 1 : chunk;
        const end = Math.min(bestTrace.length, start + chunk);
        if (step === 1 && end - start < chunk) break;
        const cand = [...bestTrace.slice(0, start), ...bestTrace.slice(end)];
        if (tryCandidate(cand)) {
          reduced = true;
          anyReduced = true;
          chunk = Math.min(chunk, Math.max(1, Math.floor(bestTrace.length / 2)));
        } else {
          start += step;
        }
      }
      if (!reduced) chunk = chunk === 3 ? 2 : Math.floor(chunk / 2);
    }
  }

  return new MbtError<A, O>(
    {
      ...bestErr.failure,
      seed,
      originalSteps,
    },
    model.formatAction,
  );
}

/**
 * Runs deterministic seeded random walks against the reference model and concrete targets.
 * When a trace fails and `shrink !== false`, automatically shrinks it to a minimal legal counterexample.
 */
export function runRandomMbt<S, A, O>(
  model: StateMachineModel<S, A, O>,
  createTargets: () => readonly MbtTarget<S, A, O>[],
  opts: RandomMbtOptions,
): RandomMbtStats {
  const uniqueStates = new Set<string>();
  let totalSteps = 0;
  const doShrink = opts.shrink ?? true;
  const maxShrinkAttempts = opts.maxShrinkAttempts ?? 120;

  for (const seed of opts.seeds) {
    const rng = createPrng(seed);
    let state = model.init();
    const trace: A[] = [];
    // Check invariants before stateKey()/actions() so corrupted states cannot crash trace generation.
    if (!checkModelInvariants(model, state)) {
      uniqueStates.add(model.stateKey(state));
      for (let step = 0; step < opts.steps; step++) {
        const acts = model.actions(state);
        if (acts.length === 0) break;
        const picked = acts[Math.floor(rng() * acts.length)]!;
        trace.push(picked);
        state = model.step(state, picked).next;
        if (checkModelInvariants(model, state)) break;
        uniqueStates.add(model.stateKey(state));
      }
    }
    totalSteps += trace.length;

    try {
      replayTrace(model, trace, createTargets, { seed });
    } catch (e: unknown) {
      if (e instanceof MbtError) {
        if (doShrink && e.failure.trace.length > 0) {
          throw shrinkFailingTrace(model, trace, e as MbtError<A, O>, createTargets, seed, maxShrinkAttempts);
        }
        throw e;
      }
      throw e;
    }
  }

  return {
    seedsRun: opts.seeds.length,
    totalSteps,
    uniqueStatesVisited: uniqueStates.size,
  };
}
