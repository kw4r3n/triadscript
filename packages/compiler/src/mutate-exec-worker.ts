// Ephemeral `node:worker_threads` executor for `triad mutate` (Phase 1 baseline + Phase 2 uncached mutants/witnesses)
// so dynamic `import()` of mutated JS/`.node` artifacts never leaks in long-lived processes such as `triad mcp`.
import { parentPort, workerData } from "node:worker_threads";
import type { AllocStats, Ffi, Spawn } from "@triad/core";
import type {
  GenDesc,
  NativeMaterializeHooks,
  RegisteredTest,
  TestAllocHooks,
} from "@triad/core/internal";
import type { AllocBudgetPrev, MutReachedSnapshot } from "./native.ts";
import type { StrictType } from "./strict-types.ts";

export type MutateWorkerStatus = "killed" | "survived" | "timeout";

export interface MutateWorkerWitness {
  readonly args: unknown[];
  readonly base: string;
  readonly mutant: string;
}

export interface MutateWorkerBaselineFailure {
  readonly test: string;
  readonly file?: string;
  readonly message: string;
  readonly trap?: string;
}

const WITNESS_TRIALS = 80;
const WITNESS_MAX_REJECTS = 400;
const WITNESS_STEP_LIMIT = 50_000;
const MAX_SNAPSHOT_ELEMS = 1024;

export interface WitnessPlan {
  readonly descs: readonly GenDesc[];
  readonly isMutWriteback: readonly boolean[];
  readonly isMovedByValue: readonly boolean[];
  readonly retStrictTy?: StrictType;
  readonly isManaged: boolean;
  readonly exportAlias?: string;
  readonly exportFile?: string;
}

export interface MutateWorkerInit {
  readonly coreUrl: string;
  readonly coreInternalUrl: string;
  readonly mutUrl: string;
  readonly nativeUrl?: string;
  readonly entryUrl: string;
  readonly entryFile: string;
  readonly entryReal: string;
  readonly all: boolean;
  readonly graphModules: readonly { readonly canon: string; readonly url: string }[];
  readonly witnessExportFiles: readonly string[];
  readonly baselineTimeoutMs: number;
  readonly timeoutMs?: number;
}

export interface MutateWorkerBaselineTest {
  readonly index: number;
  readonly name: string;
  readonly file?: string;
  readonly fnSource: string;
  readonly durationMs: number;
  readonly steps: number;
  readonly reachedFns: readonly number[];
  readonly reachedMutants: readonly number[];
}

export interface MutateWorkerReachingTest {
  readonly index: number;
  readonly durationMs: number;
  readonly steps: number;
}

export interface MutateWorkerMutantTask {
  readonly id: number;
  readonly isDeleteStmt: boolean;
  readonly reaching: readonly MutateWorkerReachingTest[];
}

export interface MutateWorkerTargetTask {
  readonly fnId: number;
  readonly targetName: string;
  readonly witness?: WitnessPlan;
  readonly mutants: readonly MutateWorkerMutantTask[];
}

export interface MutateWorkerMutantEntry {
  readonly status: MutateWorkerStatus;
  readonly killedBy?: string;
  readonly deadCode?: true;
  readonly witness?: MutateWorkerWitness;
}

export interface MutateWorkerTargetResult {
  readonly fnId: number;
  readonly mutants: readonly MutateWorkerMutantEntry[];
  readonly unreachedCount: number;
}

export type MutateWorkerCommand =
  | { readonly kind: "run-targets"; readonly tasks: readonly MutateWorkerTargetTask[] }
  | { readonly kind: "done" };

export type MutateWorkerReply =
  | {
      readonly kind: "baseline-failure";
      readonly baselineFailure: MutateWorkerBaselineFailure;
      readonly skippedTests: readonly string[];
    }
  | {
      readonly kind: "baseline";
      readonly skippedTests: readonly string[];
      readonly tests: readonly MutateWorkerBaselineTest[];
    }
  | {
      readonly kind: "targets";
      readonly results: readonly MutateWorkerTargetResult[];
    }
  | {
      readonly kind: "done";
    }
  | {
      readonly kind: "error";
      readonly name: string;
      readonly message: string;
      readonly stack?: string;
    };

class MutateSkippedTest extends Error {
  constructor(reason: string) {
    super(`skipped test (${reason})`);
    this.name = "MutateSkippedTest";
  }
}

interface MutControllerMod {
  readonly StepLimitReached: new (msg?: string) => Error;
  readonly OwnRequiresError: new (msg?: string) => Error;
  readonly arm: (mId: number, limit: number, rec: boolean, watch?: number) => number;
  readonly runWith: <T>(token: number, f: () => T) => T;
  readonly abort: (token?: number) => void;
  readonly readReached: () => MutReachedSnapshot;
}

interface MutNativeBridgeMod {
  readonly resetInstance: () => unknown;
  readonly disposeInstance: () => void;
  readonly inst: Record<string, (...args: unknown[]) => unknown>;
  readonly liveAllocs: () => number;
  readonly liveManagedHandles: () => number;
  readonly allocStats: () => AllocStats;
  readonly setAllocBudget: (live: number, total: number, forbid: boolean) => AllocBudgetPrev;
  readonly checkTrapBus: () => void;
  readonly materializeNative: (nativeKey: string, payload: unknown) => unknown;
  readonly disposeIfOwned: (handle: unknown) => void;
  readonly mutArm: (mId: number, limit: number, rec: boolean, watch?: number) => void;
  readonly mutReadReached: () => MutReachedSnapshot;
}

type WitnessOutcome =
  | { readonly kind: "own-req" }
  | { readonly kind: "timeout" }
  | { readonly kind: "trap"; readonly code: string }
  | { readonly kind: "throw"; readonly message: string }
  | { readonly kind: "ok"; readonly ret: unknown; readonly writebacks: readonly (readonly [number, unknown])[] };

function setOwnProp(obj: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function snapshotBoundedSeq(origLen: number, snapAt: (i: number) => unknown): unknown[] {
  const len = Math.min(origLen, MAX_SNAPSHOT_ELEMS);
  const out: unknown[] = [];
  for (let i = 0; i < len; i++) out.push(snapAt(i));
  if (origLen > MAX_SNAPSHOT_ELEMS) out.push({ __triadTruncatedLen: origLen });
  return out;
}

function snapshotSetItems(s: Set<unknown>, snapItem: (v: unknown) => unknown): unknown {
  const items: unknown[] = [];
  for (const v of s) {
    if (items.length >= MAX_SNAPSHOT_ELEMS) break;
    items.push(snapItem(v));
  }
  return {
    __triadSet: items,
    ...(s.size > MAX_SNAPSHOT_ELEMS ? { __triadTruncatedLen: s.size } : {}),
  };
}

function snapshotMapEntries(
  m: Map<unknown, unknown>,
  snapKey: (k: unknown) => unknown,
  snapVal: (v: unknown) => unknown,
): unknown {
  const entries: [unknown, unknown][] = [];
  for (const [k, v] of m) {
    if (entries.length >= MAX_SNAPSHOT_ELEMS) break;
    entries.push([snapKey(k), snapVal(v)]);
  }
  return {
    __triadMap: entries,
    ...(m.size > MAX_SNAPSHOT_ELEMS ? { __triadTruncatedLen: m.size } : {}),
  };
}

function formatSnapVal(v: unknown): string {
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  if (typeof v === "bigint") return `${v}n`;
  if (typeof v === "number") {
    if (Object.is(v, -0)) return "-0";
    return String(v);
  }
  if (typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(formatSnapVal).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.__triadTruncatedLen === "number" && Object.keys(o).length === 1) {
      return `...(${o.__triadTruncatedLen})`;
    }
    if (Array.isArray(o.__triadSet)) {
      const items = (o.__triadSet as unknown[]).map(formatSnapVal);
      if (typeof o.__triadTruncatedLen === "number") items.push(`...(${o.__triadTruncatedLen})`);
      return `Set(${items.join(",")})`;
    }
    if (Array.isArray(o.__triadMap)) {
      const pairs = (o.__triadMap as [unknown, unknown][]).map(
        ([k, val]) => `${formatSnapVal(k)}=>${formatSnapVal(val)}`,
      );
      if (typeof o.__triadTruncatedLen === "number") pairs.push(`...(${o.__triadTruncatedLen})`);
      return `Map(${pairs.join(",")})`;
    }
    const keys = Object.keys(o);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${formatSnapVal(o[k])}`).join(",")}}`;
  }
  return String(v);
}

async function executeMutateWorker(
  init: MutateWorkerInit,
  post: (msg: MutateWorkerReply) => void,
  nextCommand: () => Promise<MutateWorkerCommand>,
): Promise<MutateWorkerReply> {
  const coreMod = (await import(init.coreUrl)) as typeof import("@triad/core");
  const coreInternalMod = (await import(init.coreInternalUrl)) as typeof import("@triad/core/internal");
  const mutMod = (await import(init.mutUrl)) as MutControllerMod;
  const nativeMod = init.nativeUrl ? ((await import(init.nativeUrl)) as MutNativeBridgeMod) : undefined;
  const witnessExportFiles = new Set<string>(init.witnessExportFiles);

  const isNativeHandleObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && coreInternalMod.NATIVE_HANDLE_SYMBOL in v;
  const isDisposedHandleError = (err: unknown): boolean => coreMod.asTrap(err)?.code === "T008";

  const snapshotDynamic = (val: unknown, seen = new Set<unknown>()): unknown => {
    if (val === null || val === undefined || typeof val !== "object") return val;
    if (seen.has(val)) return "[Circular]";
    seen.add(val);
    try {
      if (isNativeHandleObj(val)) {
        const h = val as { readonly length?: unknown; get?: unknown; insert?: unknown };
        if (typeof h.length === "number" && typeof h.get === "function" && typeof h.insert !== "function") {
          const getFn = h.get as (this: unknown, idx: number) => unknown;
          return snapshotBoundedSeq(h.length, (i) => snapshotDynamic(getFn.call(val, i), seen));
        }
        const proto = Object.getPrototypeOf(val) as Record<string, unknown> | null;
        if (proto && proto !== Object.prototype) {
          const out: Record<string, unknown> = {};
          for (const name of Object.getOwnPropertyNames(proto)) {
            if (name === "constructor" || name === "dispose") continue;
            const desc = Object.getOwnPropertyDescriptor(proto, name);
            if (desc?.get) {
              setOwnProp(out, name, snapshotDynamic((val as Record<string, unknown>)[name], seen));
            }
          }
          return out;
        }
        return "[NativeHandle]";
      }
      if (Array.isArray(val)) {
        return snapshotBoundedSeq(val.length, (i) => snapshotDynamic(val[i], seen));
      }
      if (val instanceof Map) {
        return snapshotMapEntries(
          val,
          (k) => snapshotDynamic(k, seen),
          (v) => snapshotDynamic(v, seen),
        );
      }
      if (val instanceof Set) {
        return snapshotSetItems(val, (v) => snapshotDynamic(v, seen));
      }
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val)) {
        setOwnProp(out, k, snapshotDynamic(v, seen));
      }
      return out;
    } catch (err) {
      if (isDisposedHandleError(err)) return "[DisposedHandle]";
      throw err;
    } finally {
      seen.delete(val);
    }
  };

  const snapshotByGenDesc = (val: unknown, desc: GenDesc, seen = new Set<unknown>()): unknown => {
    if (val === null || val === undefined || typeof val !== "object") return val;
    if (seen.has(val)) return "[Circular]";
    seen.add(val);
    try {
      switch (desc.k) {
        case "vec": {
          const h = val as { readonly length: number; get(i: number): unknown };
          return snapshotBoundedSeq(h.length, (i) => snapshotByGenDesc(h.get(i), desc.of, seen));
        }
        case "ownedStruct": {
          const h = val as Record<string, unknown>;
          const out: Record<string, unknown> = {};
          for (const f of desc.f) {
            setOwnProp(out, f.n, snapshotByGenDesc(h[f.n], f.d, seen));
          }
          return out;
        }
        case "rec": {
          const o = val as Record<string, unknown>;
          const out: Record<string, unknown> = {};
          for (const f of desc.f) {
            if (f.opt && !Object.hasOwn(o, f.n)) continue;
            setOwnProp(out, f.n, snapshotByGenDesc(o[f.n], f.d, seen));
          }
          return out;
        }
        case "opt":
          return snapshotByGenDesc(val, desc.of, seen);
        case "union": {
          const o = val as Record<string, unknown>;
          if (typeof o.kind === "string") {
            const match = desc.m.find(
              (m) =>
                m.k === "rec" &&
                m.f.some((f) => f.n === "kind" && f.d.k === "lit" && f.d.v.includes(o.kind as string)),
            );
            if (match) return snapshotByGenDesc(val, match, seen);
          }
          return snapshotDynamic(val, seen);
        }
        case "arr": {
          const a = val as unknown[];
          return snapshotBoundedSeq(a.length, (i) => snapshotByGenDesc(a[i], desc.of, seen));
        }
        case "tup": {
          const a = val as unknown[];
          return desc.e.map((d, i) => snapshotByGenDesc(a[i], d, seen));
        }
        case "set":
          return snapshotSetItems(val as Set<unknown>, (item) => snapshotByGenDesc(item, desc.of, seen));
        case "map":
          return snapshotMapEntries(
            val as Map<unknown, unknown>,
            (k) => snapshotByGenDesc(k, desc.key, seen),
            (v) => snapshotByGenDesc(v, desc.val, seen),
          );
        default:
          return snapshotDynamic(val, seen);
      }
    } catch (err) {
      if (isDisposedHandleError(err)) return "[DisposedHandle]";
      throw err;
    } finally {
      seen.delete(val);
    }
  };

  const snapshotByStrictType = (val: unknown, ty: StrictType, seen = new Set<unknown>()): unknown => {
    if (val === null || val === undefined || typeof val !== "object") return val;
    if (seen.has(val)) return "[Circular]";
    seen.add(val);
    try {
      switch (ty.k) {
        case "vec":
        case "slice": {
          const h = val as { readonly length: number; get(i: number): unknown };
          return snapshotBoundedSeq(h.length, (i) => snapshotByStrictType(h.get(i), ty.elem, seen));
        }
        case "record": {
          const o = val as Record<string, unknown>;
          const out: Record<string, unknown> = {};
          for (const f of ty.fields) {
            setOwnProp(out, f.name, snapshotByStrictType(o[f.name], f.type, seen));
          }
          return out;
        }
        case "option":
          return snapshotByStrictType(val, ty.inner, seen);
        case "result": {
          const o = val as Record<string, unknown>;
          if (o.kind === "ok") return { kind: "ok", value: snapshotByStrictType(o.value, ty.ok, seen) };
          if (o.kind === "err") return { kind: "err", error: snapshotByStrictType(o.error, ty.err, seen) };
          return snapshotDynamic(val, seen);
        }
        case "taggedUnion": {
          const o = val as Record<string, unknown>;
          const v = ty.variants.find((vr) => vr.tag === o.kind);
          if (v) {
            const out: Record<string, unknown> = {};
            for (const f of v.fields) {
              setOwnProp(out, f.name, f.name === "kind" ? v.tag : snapshotByStrictType(o[f.name], f.type, seen));
            }
            return out;
          }
          return snapshotDynamic(val, seen);
        }
        case "ref":
        case "mut":
          return snapshotByStrictType(val, ty.inner, seen);
        default:
          return snapshotDynamic(val, seen);
      }
    } catch (err) {
      if (isDisposedHandleError(err)) return "[DisposedHandle]";
      throw err;
    } finally {
      seen.delete(val);
    }
  };

  const disposeHandlesInValue = (
    val: unknown,
    disposeIfOwned: (h: unknown) => void,
    seen = new Set<unknown>(),
  ): void => {
    if (val === null || val === undefined || typeof val !== "object") return;
    if (seen.has(val)) return;
    seen.add(val);
    if (isNativeHandleObj(val)) {
      disposeIfOwned(val);
      return;
    }
    if (Array.isArray(val)) {
      for (const el of val) disposeHandlesInValue(el, disposeIfOwned, seen);
      return;
    }
    if (val instanceof Map) {
      for (const [k, v] of val) {
        disposeHandlesInValue(k, disposeIfOwned, seen);
        disposeHandlesInValue(v, disposeIfOwned, seen);
      }
      return;
    }
    if (val instanceof Set) {
      for (const v of val) disposeHandlesInValue(v, disposeIfOwned, seen);
      return;
    }
    for (const v of Object.values(val)) {
      disposeHandlesInValue(v, disposeIfOwned, seen);
    }
  };

  const outcomesEqual = (a: WitnessOutcome, b: WitnessOutcome): boolean => {
    if (a.kind !== b.kind) return false;
    if (a.kind === "trap" && b.kind === "trap") return a.code === b.code;
    if (a.kind === "throw" && b.kind === "throw") return a.message === b.message;
    if (a.kind === "ok" && b.kind === "ok") {
      if (!coreInternalMod.deepEq(a.ret, b.ret)) return false;
      if (a.writebacks.length !== b.writebacks.length) return false;
      for (let i = 0; i < a.writebacks.length; i++) {
        if (a.writebacks[i]![0] !== b.writebacks[i]![0]) return false;
        if (!coreInternalMod.deepEq(a.writebacks[i]![1], b.writebacks[i]![1])) return false;
      }
      return true;
    }
    return true;
  };

  const formatWitnessOutcome = (o: WitnessOutcome, other?: WitnessOutcome): string => {
    if (o.kind === "trap") return `trap:${o.code}`;
    if (o.kind === "timeout") return "timeout";
    if (o.kind === "throw") return `throw:${o.message}`;
    if (o.kind === "own-req") return "own-req";
    const parts: string[] = [];
    const retMatchesOther = other?.kind === "ok" && coreInternalMod.deepEq(o.ret, other.ret);
    if (!retMatchesOther || o.writebacks.length === 0) {
      if (!(o.ret === undefined && o.writebacks.length > 0)) {
        parts.push(o.writebacks.length > 0 ? `ret=${formatSnapVal(o.ret)}` : formatSnapVal(o.ret));
      }
    }
    for (let i = 0; i < o.writebacks.length; i++) {
      const [idx, val] = o.writebacks[i]!;
      if (other?.kind === "ok" && other.writebacks[i] && coreInternalMod.deepEq(val, other.writebacks[i]![1])) {
        continue;
      }
      parts.push(`arg${idx}=${formatSnapVal(val)}`);
    }
    return parts.length > 0 ? parts.join("; ") : formatSnapVal(o.ret);
  };

  try {
    const importedModByCanon = new Map<string, Record<string, unknown>>();
    coreInternalMod.clearTests();
    mutMod.arm(0, 0, false, -1);
    nativeMod?.mutArm(0, 0, false, -1);
    try {
      const entryMod = (await import(init.entryUrl)) as Record<string, unknown>;
      importedModByCanon.set(init.entryReal, entryMod);
      for (const gm of init.graphModules) {
        if (importedModByCanon.has(gm.canon)) continue;
        if (init.all || witnessExportFiles.has(gm.canon)) {
          importedModByCanon.set(gm.canon, (await import(gm.url)) as Record<string, unknown>);
        }
      }
    } catch (x) {
      const tr = coreMod.asTrap(x);
      const msg = tr ? tr.message : x instanceof Error ? x.message : String(x);
      return {
        kind: "baseline-failure",
        baselineFailure: {
          test: "<module>",
          file: init.entryFile,
          message: msg,
          ...(tr ? { trap: tr.code } : {}),
        },
        skippedTests: [],
      };
    }

    const registeredTests: readonly RegisteredTest[] = coreInternalMod.getRegisteredTests();

    const makeTestAllocHooks = (): TestAllocHooks => {
      const budgetCtrl = nativeMod
        ? coreInternalMod.createAllocBudgetController(
            () => nativeMod.allocStats(),
            (live, total, forbid) => nativeMod.setAllocBudget(live, total, forbid),
          )
        : undefined;
      return {
        allocStats: nativeMod
          ? () => nativeMod.allocStats()
          : () => ({
              liveAllocs: 0,
              liveBytes: 0,
              peakBytes: 0,
              totalAllocs: 0,
              totalAllocBytes: 0,
              totalReallocs: 0,
            }),
        withAllocBudget: budgetCtrl ? budgetCtrl.withAllocBudget : (_o, fn) => fn(),
        ffi: (): Ffi => {
          throw new MutateSkippedTest("ffi");
        },
        spawn: (): Spawn => {
          throw new MutateSkippedTest("spawn");
        },
        checkTrapBus: () => nativeMod?.checkTrapBus(),
        ...(nativeMod ? { materializeNative: nativeMod.materializeNative } : {}),
        ...(nativeMod ? { disposeIfOwned: nativeMod.disposeIfOwned } : {}),
      };
    };

    // ---- Phase 1: Baseline ----
    const baselineTests: MutateWorkerBaselineTest[] = [];
    const skippedTests: string[] = [];

    for (let ti = 0; ti < registeredTests.length; ti++) {
      const entry = registeredTests[ti]!;
      nativeMod?.resetInstance();
      const runTok = mutMod.arm(0, 0, true, -1);
      nativeMod?.mutArm(0, 0, true, -1);
      const t0 = performance.now();
      let res: Awaited<ReturnType<typeof coreInternalMod.runSingleTest>>;
      try {
        res = await mutMod.runWith(runTok, () =>
          coreInternalMod.runSingleTest(entry, makeTestAllocHooks(), {
            ms: init.baselineTimeoutMs,
            onTimeout: () => mutMod.abort(runTok),
            createError: () => new mutMod.StepLimitReached("baseline test timed out"),
          }),
        );
      } catch (x) {
        if (x instanceof MutateSkippedTest) {
          skippedTests.push(entry.name);
          continue;
        }
        const tr = coreMod.asTrap(x);
        return {
          kind: "baseline-failure",
          baselineFailure: {
            test: entry.name,
            ...(entry.file !== undefined ? { file: entry.file } : {}),
            message: tr ? tr.message : x instanceof Error ? x.message : String(x),
            ...(tr ? { trap: tr.code } : {}),
          },
          skippedTests,
        };
      }
      const durationMs = performance.now() - t0;
      if (!res.ok) {
        return {
          kind: "baseline-failure",
          baselineFailure: {
            test: entry.name,
            ...(entry.file !== undefined ? { file: entry.file } : {}),
            message: res.failure ?? "test failed",
            ...(res.trap ? { trap: res.trap.code } : {}),
          },
          skippedTests,
        };
      }
      const strictInternalLive = nativeMod ? nativeMod.liveAllocs() - nativeMod.liveManagedHandles() : 0;
      if (strictInternalLive !== 0) {
        return {
          kind: "baseline-failure",
          baselineFailure: {
            test: entry.name,
            ...(entry.file !== undefined ? { file: entry.file } : {}),
            message: `native internal allocation leak: strictInternalLive=${strictInternalLive}`,
          },
          skippedTests,
        };
      }
      const jsR = mutMod.readReached();
      const cR = nativeMod?.mutReadReached();
      const reachedFns = new Set<number>(jsR.fns);
      const reachedMutants = new Set<number>(jsR.mutants);
      if (cR) {
        for (const f of cR.fns) reachedFns.add(f);
        for (const m of cR.mutants) reachedMutants.add(m);
      }
      baselineTests.push({
        index: ti,
        name: entry.name,
        ...(entry.file !== undefined ? { file: entry.file } : {}),
        fnSource: String(entry.fn),
        durationMs,
        steps: jsR.steps + (cR?.steps ?? 0),
        reachedFns: [...reachedFns],
        reachedMutants: [...reachedMutants],
      });
    }

    post({
      kind: "baseline",
      skippedTests,
      tests: baselineTests,
    });

    const cmd = await nextCommand();
    if (cmd.kind === "done") {
      return { kind: "done" };
    }

    // ---- Phase 2: Execute uncached mutants + witness search ----
    const findWitness = (task: MutateWorkerTargetTask, mutId: number): MutateWorkerWitness | undefined => {
      const plan = task.witness;
      if (!plan) return undefined;

      const callTarget = (args: unknown[]): unknown => {
        if (plan.isManaged) {
          const mod = importedModByCanon.get(plan.exportFile!);
          const fn = mod?.[plan.exportAlias!] as ((...a: unknown[]) => unknown) | undefined;
          if (typeof fn !== "function") {
            throw new Error(`missing managed witness alias '${plan.exportAlias}'`);
          }
          return fn(...args);
        }
        const fn = nativeMod?.inst[task.targetName];
        if (typeof fn !== "function") {
          throw new Error(`missing native witness fn '${task.targetName}'`);
        }
        return fn(...args);
      };

      const evalOnce = (mId: number, raw: readonly unknown[]): WitnessOutcome => {
        nativeMod?.resetInstance();
        mutMod.arm(mId, WITNESS_STEP_LIMIT, false, plan.isManaged ? task.fnId : -1);
        nativeMod?.mutArm(mId, WITNESS_STEP_LIMIT, false, plan.isManaged ? -1 : task.fnId);
        const hooks: NativeMaterializeHooks | undefined = nativeMod
          ? {
              materializeNative: nativeMod.materializeNative,
              disposeIfOwned: nativeMod.disposeIfOwned,
            }
          : undefined;
        const ownedHandles: unknown[] = [];
        let retVal: unknown;
        let hasRet = false;
        try {
          const args = coreInternalMod.materializeArgs(plan.descs, raw, hooks, ownedHandles);
          try {
            retVal = callTarget(args);
            hasRet = true;
            nativeMod?.checkTrapBus();
            const retSnap = plan.retStrictTy
              ? plan.retStrictTy.k === "void" || plan.retStrictTy.k === "never"
                ? undefined
                : snapshotByStrictType(retVal, plan.retStrictTy)
              : snapshotDynamic(retVal);
            const writebacks: [number, unknown][] = [];
            for (let i = 0; i < args.length; i++) {
              if (plan.isMovedByValue[i] || !plan.isMutWriteback[i]) continue;
              writebacks.push([i, snapshotByGenDesc(args[i], plan.descs[i]!)]);
            }
            return { kind: "ok", ret: retSnap, writebacks };
          } catch (x) {
            if (x instanceof mutMod.OwnRequiresError) return { kind: "own-req" };
            if (x instanceof mutMod.StepLimitReached) return { kind: "timeout" };
            const tr = coreMod.asTrap(x);
            if (tr) return { kind: "trap", code: tr.code };
            return { kind: "throw", message: x instanceof Error ? `${x.name}: ${x.message}` : String(x) };
          }
        } finally {
          if (hooks) {
            if (hasRet) disposeHandlesInValue(retVal, hooks.disposeIfOwned);
            for (let i = ownedHandles.length - 1; i >= 0; i--) {
              hooks.disposeIfOwned(ownedHandles[i]);
            }
          }
        }
      };

      let nonDeterministicDetected = false;
      const testCandidate = (
        raw: readonly unknown[],
      ):
        | { readonly diff: true; readonly base: WitnessOutcome; readonly mut: WitnessOutcome }
        | { readonly diff: false; readonly rejected: boolean } => {
        const base1 = evalOnce(0, raw);
        if (base1.kind === "own-req") return { diff: false, rejected: true };
        if (plan.isManaged) {
          const base2 = evalOnce(0, raw);
          if (base2.kind === "own-req") return { diff: false, rejected: true };
          if (!outcomesEqual(base1, base2)) {
            nonDeterministicDetected = true;
            return { diff: false, rejected: false };
          }
        }
        const rawMut = evalOnce(mutId, raw);
        const mut: WitnessOutcome = rawMut.kind === "own-req" ? { kind: "trap", code: "T004" } : rawMut;
        if (!outcomesEqual(base1, mut)) {
          return { diff: true, base: base1, mut };
        }
        return { diff: false, rejected: false };
      };

      if (plan.descs.length === 0) {
        const hit = testCandidate([]);
        if (!hit.diff) return undefined;
        return {
          args: [],
          base: formatWitnessOutcome(hit.base, hit.mut),
          mutant: formatWitnessOutcome(hit.mut, hit.base),
        };
      }

      const rng = coreInternalMod.createRng(
        (coreInternalMod.DEFAULT_FORALL_SEED ^ Math.imul(mutId, 0x9e3779b1)) >>> 0,
      );
      let trials = 0;
      let rejects = 0;
      while (trials < WITNESS_TRIALS && rejects < WITNESS_MAX_REJECTS) {
        const raw = coreInternalMod.generateRaw(
          plan.descs,
          rng,
          Math.min(20, 1 + Math.floor((trials + rejects) / 4)),
        );
        const hit = testCandidate(raw);
        if (nonDeterministicDetected) return undefined;
        if (hit.diff) {
          let bestBase = hit.base;
          let bestMut = hit.mut;
          const shrunk = coreInternalMod.shrinkRaw(plan.descs, raw, (cand) => {
            const r = testCandidate(cand);
            if (nonDeterministicDetected || !r.diff) return false;
            bestBase = r.base;
            bestMut = r.mut;
            return true;
          });
          if (nonDeterministicDetected) return undefined;
          return {
            args: coreInternalMod.formatArgs(plan.descs, shrunk),
            base: formatWitnessOutcome(bestBase, bestMut),
            mutant: formatWitnessOutcome(bestMut, bestBase),
          };
        }
        if (hit.rejected) rejects++;
        else trials++;
      }
      return undefined;
    };

    const results: MutateWorkerTargetResult[] = [];
    for (const task of cmd.tasks) {
      const mutants: MutateWorkerMutantEntry[] = [];
      let unreachedCount = 0;
      for (const m of task.mutants) {
        let status: MutateWorkerStatus = "survived";
        let killedBy: string | undefined;

        if (m.reaching.length === 0) {
          unreachedCount++;
        } else {
          for (const bt of m.reaching) {
            const entry = registeredTests[bt.index]!;
            const stepLimit = Math.max(bt.steps * 8 + 1000, 2000);
            const wallTimeoutMs =
              init.timeoutMs !== undefined
                ? init.timeoutMs
                : Math.max(2000, Math.ceil(bt.durationMs * 10 + 500));
            nativeMod?.resetInstance();
            const runTok = mutMod.arm(m.id, stepLimit, false, -1);
            nativeMod?.mutArm(m.id, stepLimit, false, -1);
            try {
              const res = await mutMod.runWith(runTok, () =>
                coreInternalMod.runSingleTest(entry, makeTestAllocHooks(), {
                  ms: wallTimeoutMs,
                  onTimeout: () => mutMod.abort(runTok),
                  createError: () => new mutMod.StepLimitReached("mutation wall-clock timeout"),
                }),
              );
              if (!res.ok) {
                status = "killed";
                killedBy = entry.name;
                break;
              }
              const strictInternalLive = nativeMod
                ? nativeMod.liveAllocs() - nativeMod.liveManagedHandles()
                : 0;
              if (strictInternalLive !== 0) {
                status = "killed";
                killedBy = entry.name;
                break;
              }
            } catch (x) {
              if (x instanceof MutateSkippedTest) {
                continue;
              }
              if (x instanceof mutMod.StepLimitReached) {
                status = "timeout";
                killedBy = undefined;
                break;
              }
              status = "killed";
              killedBy = entry.name;
              break;
            }
          }
        }

        let witness: MutateWorkerWitness | undefined;
        const deadCode = status === "survived" && m.isDeleteStmt ? (true as const) : undefined;
        if (status === "survived") {
          witness = findWitness(task, m.id);
        }
        mutants.push({
          status,
          ...(killedBy !== undefined ? { killedBy } : {}),
          ...(deadCode ? { deadCode: true } : {}),
          ...(witness ? { witness } : {}),
        });
      }
      results.push({ fnId: task.fnId, mutants, unreachedCount });
    }

    return { kind: "targets", results };
  } finally {
    try {
      mutMod.abort();
    } catch {
      // ignore teardown errors
    }
    try {
      nativeMod?.disposeInstance();
    } catch {
      // ignore teardown errors
    }
    try {
      coreInternalMod.clearTests();
    } catch {
      // ignore teardown errors
    }
  }
}

if (parentPort) {
  const port = parentPort;
  const cmdQueue: MutateWorkerCommand[] = [];
  const cmdWaiters: ((cmd: MutateWorkerCommand) => void)[] = [];
  let channelClosed = false;
  port.on("message", (cmd: MutateWorkerCommand) => {
    const w = cmdWaiters.shift();
    if (w) w(cmd);
    else cmdQueue.push(cmd);
  });
  port.on("close", () => {
    channelClosed = true;
    while (cmdWaiters.length > 0) {
      cmdWaiters.shift()!({ kind: "done" });
    }
  });
  const nextCommand = (): Promise<MutateWorkerCommand> => {
    const queued = cmdQueue.shift();
    if (queued) return Promise.resolve(queued);
    if (channelClosed) return Promise.resolve({ kind: "done" });
    return new Promise<MutateWorkerCommand>((res) => cmdWaiters.push(res));
  };

  void (async () => {
    let reply: MutateWorkerReply;
    try {
      reply = await executeMutateWorker(
        workerData as MutateWorkerInit,
        (msg) => port.postMessage(msg),
        nextCommand,
      );
    } catch (e) {
      reply =
        e instanceof Error
          ? {
              kind: "error",
              name: e.name,
              message: e.message,
              ...(e.stack !== undefined ? { stack: e.stack } : {}),
            }
          : { kind: "error", name: "Error", message: String(e) };
    }
    try {
      port.postMessage(reply);
    } catch (cloneErr) {
      port.postMessage({
        kind: "error",
        name: "Error",
        message: cloneErr instanceof Error ? cloneErr.message : String(cloneErr),
      } satisfies MutateWorkerReply);
    }
  })();
}
