// Ephemeral `node:worker_threads` executor for `runTestFile` so dynamic `import()`
// of compiled test modules and native/Wasm addons never leaks across in-process runs.
import { parentPort, workerData } from "node:worker_threads";
import type { AllocStats, TestResult, Trap } from "@kw4r3n/triad-core";
import type { RegisteredTest, TestAllocHooks } from "@kw4r3n/triad-core/internal";
import type { NativeBuildErrorKind } from "./build-cache.ts";
import type { AllocBudgetPrev, AllocLeakSite } from "./wasm-runtime.ts";

export type TestBackend = "c" | "wasm" | "both";

export interface BackendTestSnapshot {
  readonly result: TestResult;
  readonly liveAllocs: number;
  readonly liveManagedHandles: number;
  readonly strictInternalLive: number;
  readonly leakSites?: readonly AllocLeakSite[];
}

export interface BackendTestRun {
  readonly snapshots: readonly BackendTestSnapshot[];
  readonly skipped: number;
}

export type SerializedWorkerError =
  | { readonly errorKind: "native-build" | "wasm-build"; readonly kind: NativeBuildErrorKind; readonly message: string }
  | { readonly errorKind: "error"; readonly name: string; readonly message: string; readonly stack?: string }
  | { readonly errorKind: "raw"; readonly value: unknown };

export interface TestExecWorkerInput {
  readonly mode: "js" | "c" | "wasm";
  readonly backend: TestBackend;
  readonly all: boolean;
  readonly entryFile: string;
  readonly absEntry: string;
  readonly graphFiles: readonly string[];
  readonly outUrlByFileEntries: readonly (readonly [string, string])[];
  readonly coreUrl: string;
  readonly coreInternalUrl: string;
  readonly workerUrl?: string;
  readonly spawnHostUrl?: string;
  readonly nativeUrl?: string;
  readonly hasNativeRuntime: boolean;
  readonly forceMessagePortRing: boolean;
  readonly filter?: string;
  readonly allowedTestFiles?: readonly string[];
}

export type TestExecWorkerReply =
  | { readonly ok: true; readonly run: BackendTestRun }
  | { readonly ok: false; readonly err: SerializedWorkerError };

interface CoreMod {
  readonly trap: (code: string, msg?: string) => never;
  readonly asTrap: (x: unknown) => Trap | undefined;
}

interface CoreInternalMod {
  readonly createAllocBudgetController: (
    readStats: () => AllocStats,
    setBudget: (liveLim: number, totalLim: number, forbidAny: boolean) => AllocBudgetPrev,
  ) => { readonly withAllocBudget: TestAllocHooks["withAllocBudget"] };
  readonly createHostFfi: () => unknown;
  readonly clearTests: () => void;
  readonly capturing: (fn: () => Promise<void> | void) => Promise<unknown[]>;
  readonly registeredTestCount: () => number;
  readonly getRegisteredTests: () => readonly RegisteredTest[];
  readonly runSingleTest: (entry: RegisteredTest, allocHooks?: TestAllocHooks) => Promise<TestResult>;
  readonly runTests: (
    filter: string | undefined,
    onResult: (r: TestResult) => void,
    allocHooks?: TestAllocHooks,
  ) => Promise<void>;
  readonly unregisterActiveNativeInstance: (inst: unknown) => void;
}

interface NativeBridgeMod {
  readonly inst?: unknown;
  readonly trapBusPtr?: bigint;
  readonly retainTrapBus?: () => bigint;
  readonly releaseTrapBus?: () => void;
  readonly checkNativeTrapBus?: () => void;
  readonly setHostTrapChecker?: (fn: (() => void) | null) => void;
  readonly liveAllocs?: () => number;
  readonly liveManagedHandles?: () => number;
  readonly allocStats?: () => AllocStats;
  readonly allocLeakSites?: () => readonly AllocLeakSite[];
  readonly setAllocBudget?: (liveLim: number, totalLim: number, forbidAny: boolean) => AllocBudgetPrev;
  readonly materializeNative?: TestAllocHooks["materializeNative"];
  readonly disposeIfOwned?: TestAllocHooks["disposeIfOwned"];
}

interface SpawnHostLike {
  readonly spawn: unknown;
  readonly checkTrap: () => void;
  readonly stop: () => Promise<void>;
}

const ZERO_ALLOC_STATS: AllocStats = {
  liveAllocs: 0,
  liveBytes: 0,
  peakBytes: 0,
  totalAllocs: 0,
  totalAllocBytes: 0,
  totalReallocs: 0,
};

type ModuleLoadResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly trapped: Trap; readonly suffix: string }
  | { readonly ok: false; readonly trapped: undefined; readonly error: unknown };

export async function loadModulesCapturing(
  capturing: (fn: () => Promise<void> | void) => Promise<unknown[]>,
  asTrap: (x: unknown) => Trap | undefined,
  load: () => Promise<void>,
): Promise<ModuleLoadResult> {
  try {
    const rejected = await capturing(load);
    if (rejected.length > 0) {
      const nonTrap = rejected.find((r) => asTrap(r) === undefined);
      if (nonTrap !== undefined) return { ok: false, trapped: undefined, error: nonTrap };
      const firstTrap = asTrap(rejected[0])!;
      if (rejected.length === 1) return { ok: false, trapped: firstTrap, suffix: "" };
      const extra = rejected.length - 1;
      return {
        ok: false,
        trapped: firstTrap,
        suffix: ` (+${extra} more unhandled rejection${extra === 1 ? "" : "s"})`,
      };
    }
    return { ok: true };
  } catch (error) {
    const trapped = asTrap(error);
    return trapped
      ? { ok: false, trapped, suffix: "" }
      : { ok: false, trapped: undefined, error };
  }
}

export function createWorkerAllocHooks(opts: {
  readonly createAllocBudgetController: (
    readStats: () => AllocStats,
    setBudget: (liveLim: number, totalLim: number, forbidAny: boolean) => AllocBudgetPrev,
  ) => { readonly withAllocBudget: TestAllocHooks["withAllocBudget"] };
  readonly native?: {
    readonly allocStats?: () => AllocStats;
    readonly setAllocBudget?: (liveLim: number, totalLim: number, forbidAny: boolean) => AllocBudgetPrev;
    readonly materializeNative?: TestAllocHooks["materializeNative"];
    readonly disposeIfOwned?: TestAllocHooks["disposeIfOwned"];
  };
  readonly ffi?: TestAllocHooks["ffi"];
  readonly spawn: TestAllocHooks["spawn"];
  readonly stopIsolates?: TestAllocHooks["stopIsolates"];
  readonly checkTrapBus: () => void;
}): TestAllocHooks {
  const { native } = opts;
  const hasNativeBudget = Boolean(native?.allocStats && native?.setAllocBudget);
  const budgetCtrl = hasNativeBudget
    ? opts.createAllocBudgetController(
        () => native!.allocStats!(),
        (liveLim, totalLim, forbidAny) => native!.setAllocBudget!(liveLim, totalLim, forbidAny),
      )
    : undefined;
  return {
    allocStats: hasNativeBudget ? () => native!.allocStats!() : () => ({ ...ZERO_ALLOC_STATS }),
    withAllocBudget: budgetCtrl ? budgetCtrl.withAllocBudget : (_o, fn) => fn(),
    ...(opts.ffi ? { ffi: opts.ffi } : {}),
    spawn: opts.spawn,
    ...(opts.stopIsolates ? { stopIsolates: opts.stopIsolates } : {}),
    checkTrapBus: opts.checkTrapBus,
    ...(hasNativeBudget && native?.materializeNative ? { materializeNative: native.materializeNative } : {}),
    ...(hasNativeBudget && native?.disposeIfOwned ? { disposeIfOwned: native.disposeIfOwned } : {}),
  } as TestAllocHooks;
}

class TaggedWorkerError extends Error {
  readonly payload: SerializedWorkerError;
  constructor(payload: SerializedWorkerError) {
    super(payload.errorKind === "raw" ? String(payload.value) : payload.message);
    this.payload = payload;
  }
}

function serializeWorkerError(err: unknown): SerializedWorkerError {
  if (err instanceof TaggedWorkerError) return err.payload;
  if (err instanceof Error) {
    return {
      errorKind: "error",
      name: err.name,
      message: err.message,
      ...(err.stack !== undefined ? { stack: err.stack } : {}),
    };
  }
  return { errorKind: "raw", value: err };
}

function sanitizeCloneable(v: unknown, seen = new Set<object>()): unknown {
  if (
    v === null ||
    v === undefined ||
    typeof v === "boolean" ||
    typeof v === "number" ||
    typeof v === "string" ||
    typeof v === "bigint"
  ) {
    return v;
  }
  if (typeof v === "symbol" || typeof v === "function") return String(v);
  if (typeof v !== "object") return String(v);
  if (seen.has(v)) return "[Circular]";
  seen.add(v);
  try {
    if (Array.isArray(v)) return v.map((x) => sanitizeCloneable(x, seen));
    if (v instanceof Date || v instanceof RegExp || v instanceof ArrayBuffer || ArrayBuffer.isView(v)) {
      return v;
    }
    if (v instanceof Map) {
      return new Map([...v.entries()].map(([k, val]) => [sanitizeCloneable(k, seen), sanitizeCloneable(val, seen)]));
    }
    if (v instanceof Set) {
      return new Set([...v.values()].map((val) => sanitizeCloneable(val, seen)));
    }
    if (v instanceof Error) {
      const errOut: Record<string, unknown> = {
        name: v.name,
        message: v.message,
        ...(v.stack !== undefined ? { stack: v.stack } : {}),
      };
      const rec = v as unknown as Record<string, unknown>;
      for (const k of Object.keys(v)) {
        try {
          Object.defineProperty(errOut, k, {
            value: sanitizeCloneable(rec[k], seen),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } catch {}
      }
      return errOut;
    }
    const proto = Object.getPrototypeOf(v);
    if (proto !== null && proto !== Object.prototype) {
      const rec = v as Record<string, unknown>;
      if (
        typeof rec.then === "function" ||
        v instanceof WeakMap ||
        v instanceof WeakSet ||
        typeof rec.postMessage === "function"
      ) {
        return Object.prototype.toString.call(v);
      }
    }
    const out: Record<string, unknown> = {};
    const rec = v as Record<string, unknown>;
    for (const k of Object.keys(v)) {
      let sv: unknown;
      try {
        sv = sanitizeCloneable(rec[k], seen);
      } catch {
        sv = "[Uncloneable]";
      }
      Object.defineProperty(out, k, { value: sv, enumerable: true, writable: true, configurable: true });
    }
    return out;
  } catch {
    return "[Uncloneable]";
  } finally {
    seen.delete(v);
  }
}

async function executeTestWorker(input: TestExecWorkerInput): Promise<BackendTestRun> {
  const {
    mode,
    backend,
    all,
    entryFile,
    absEntry,
    graphFiles,
    outUrlByFileEntries,
    coreUrl,
    coreInternalUrl,
    workerUrl,
    spawnHostUrl,
    nativeUrl,
    hasNativeRuntime,
    forceMessagePortRing,
    filter,
    allowedTestFiles,
  } = input;
  const outUrlByFile = new Map(outUrlByFileEntries);
  const coreMod = (await import(coreUrl)) as CoreMod;
  const coreInternalMod = (await import(coreInternalUrl)) as CoreInternalMod;
  let spawnHost: SpawnHostLike | undefined;
  let registeredNativeInst: unknown;
  let nativeMod: NativeBridgeMod | undefined;
  try {
    if (nativeUrl) {
      try {
        nativeMod = (await import(nativeUrl)) as NativeBridgeMod;
        registeredNativeInst = nativeMod.inst;
      } catch (e) {
        const rec = e && typeof e === "object" ? (e as { name?: unknown; kind?: unknown }) : undefined;
        const errName = rec?.name;
        const errKind: NativeBuildErrorKind = rec?.kind === "toolchain" ? "toolchain" : "compile";
        const msg = e instanceof Error ? e.message : String(e);
        if (errName === "WasmBuildError") {
          throw new TaggedWorkerError({ errorKind: "wasm-build", kind: errKind, message: msg });
        }
        if (errName === "NativeBuildError") {
          throw new TaggedWorkerError({ errorKind: "native-build", kind: errKind, message: msg });
        }
        if (mode === "wasm") {
          throw new TaggedWorkerError({
            errorKind: "wasm-build",
            kind: "compile",
            message: `Wasm backend: failed to load or instantiate Wasm module: ${msg}`,
          });
        }
        if (mode === "c") {
          throw new TaggedWorkerError({
            errorKind: "native-build",
            kind: "compile",
            message: `C backend: failed to load or instantiate Node-API addon: ${msg}`,
          });
        }
        throw e;
      }
    }

    let makeSpawnHost: () => SpawnHostLike;
    if (spawnHostUrl && workerUrl) {
      const { createNodeSpawnHost } = (await import(spawnHostUrl)) as {
        readonly createNodeSpawnHost: (opts: {
          readonly workerUrl: string;
          readonly getInst: () => unknown;
          readonly getTrapBusPtr: () => bigint;
          readonly retainTrapBus: () => bigint;
          readonly releaseTrapBus: () => void;
          readonly checkNativeTrapBus: () => void;
          readonly forceMessagePortRing: boolean;
        }) => SpawnHostLike;
      };
      makeSpawnHost = () =>
        createNodeSpawnHost({
          workerUrl,
          getInst: () => nativeMod?.inst,
          getTrapBusPtr: () => nativeMod?.trapBusPtr ?? 0n,
          retainTrapBus: () => nativeMod?.retainTrapBus?.() ?? 0n,
          releaseTrapBus: () => nativeMod?.releaseTrapBus?.(),
          checkNativeTrapBus: () => nativeMod?.checkNativeTrapBus?.(),
          forceMessagePortRing,
        });
    } else {
      makeSpawnHost = () => {
        let stopped = false;
        const failIso = () =>
          coreMod.trap(
            stopped ? "T008" : "T006",
            stopped
              ? "cannot spawn isolate on stopped Spawn host"
              : "Spawn.isolate requires a statically registered top-level managed function",
          );
        return {
          spawn: { isolate: failIso, isolateWithAlloc: failIso },
          checkTrap() {
            nativeMod?.checkNativeTrapBus?.();
          },
          async stop() {
            stopped = true;
          },
        };
      };
    }

    spawnHost = makeSpawnHost();
    let needFreshSpawnHost = false;
    const getSpawnHost = (): SpawnHostLike => {
      if (needFreshSpawnHost) {
        needFreshSpawnHost = false;
        spawnHost = makeSpawnHost();
      }
      return spawnHost!;
    };
    const stopIsolatesHook = async (): Promise<void> => {
      await spawnHost!.stop();
      needFreshSpawnHost = true;
    };
    nativeMod?.setHostTrapChecker?.(() => spawnHost!.checkTrap());

    const normalizeResult = (r: TestResult): TestResult => {
      if (all) return r;
      const { file: _f, ...rest } = r;
      return rest;
    };
    const captureSnap = (r: TestResult): BackendTestSnapshot => {
      const liveAllocs = hasNativeRuntime && nativeMod?.liveAllocs ? nativeMod.liveAllocs() : 0;
      const liveManagedHandles =
        hasNativeRuntime && nativeMod?.liveManagedHandles ? nativeMod.liveManagedHandles() : 0;
      const strictInternalLive = liveAllocs - liveManagedHandles;
      const leakSites =
        hasNativeRuntime &&
        nativeMod?.allocLeakSites &&
        (strictInternalLive !== 0 || (liveManagedHandles === 0 && liveAllocs !== 0))
          ? nativeMod.allocLeakSites()
          : undefined;
      return {
        result: r,
        liveAllocs,
        liveManagedHandles,
        strictInternalLive,
        ...(leakSites && leakSites.length > 0 ? { leakSites } : {}),
      };
    };

    const makeFfiCap = () => coreInternalMod.createHostFfi();
    const allowFfi = hasNativeRuntime ? mode === "c" : backend === "c";
    const allocHooks = createWorkerAllocHooks({
      createAllocBudgetController: coreInternalMod.createAllocBudgetController,
      ...(hasNativeRuntime && nativeMod ? { native: nativeMod } : {}),
      ...(allowFfi ? { ffi: makeFfiCap as TestAllocHooks["ffi"] } : {}),
      spawn: (() => getSpawnHost().spawn) as TestAllocHooks["spawn"],
      stopIsolates: stopIsolatesHook,
      checkTrapBus: () => spawnHost!.checkTrap(),
    });

    const buildModuleTrapSnap = (trapped: Trap, suffix = ""): BackendTestRun => {
      const modFailure: TestResult = {
        ...(all ? { file: trapped.pos?.file ?? entryFile } : {}),
        name: "<module>",
        ok: false,
        failure: `${trapped.message}${suffix}`,
        trap: { code: trapped.code, ...(trapped.pos ? { pos: trapped.pos } : {}) },
        ...(trapped.pos ? { pos: trapped.pos } : {}),
      };
      return { snapshots: [captureSnap(modFailure)], skipped: 0 };
    };

    coreInternalMod.clearTests();
    try {
      const loaded = await loadModulesCapturing(coreInternalMod.capturing, coreMod.asTrap, async () => {
        await import(outUrlByFile.get(absEntry)!);
        if (all) {
          for (const f of graphFiles) {
            if (f !== absEntry) await import(outUrlByFile.get(f)!);
          }
        }
      });
      if (!loaded.ok) {
        if (!loaded.trapped) throw loaded.error;
        return buildModuleTrapSnap(loaded.trapped, loaded.suffix);
      }
      if (allowedTestFiles !== undefined) {
        const allowedSet = new Set(allowedTestFiles);
        const eligible = coreInternalMod
          .getRegisteredTests()
          .filter((t) => t.file === undefined || allowedSet.has(t.file));
        const needle = filter?.toLowerCase();
        const snapshots: BackendTestSnapshot[] = [];
        for (const entry of eligible) {
          if (needle !== undefined && !entry.name.toLowerCase().includes(needle)) continue;
          const r = await coreInternalMod.runSingleTest(entry, allocHooks);
          snapshots.push(captureSnap(normalizeResult(r)));
        }
        return { snapshots, skipped: eligible.length - snapshots.length };
      }
      const total = coreInternalMod.registeredTestCount();
      const snapshots: BackendTestSnapshot[] = [];
      await coreInternalMod.runTests(
        filter,
        (r) => {
          snapshots.push(captureSnap(normalizeResult(r)));
        },
        allocHooks,
      );
      return { snapshots, skipped: total - snapshots.length };
    } finally {
      coreInternalMod.clearTests();
    }
  } finally {
    try {
      nativeMod?.setHostTrapChecker?.(null);
    } catch {}
    if (spawnHost) {
      try {
        await spawnHost.stop();
      } catch {}
    }
    if (registeredNativeInst !== undefined) {
      try {
        coreInternalMod.unregisterActiveNativeInstance(registeredNativeInst);
      } catch {}
    }
  }
}

if (parentPort && workerData && typeof workerData === "object" && "outUrlByFileEntries" in workerData) {
  void (async () => {
    let reply: TestExecWorkerReply;
    try {
      reply = { ok: true, run: await executeTestWorker(workerData as TestExecWorkerInput) };
    } catch (e) {
      reply = { ok: false, err: serializeWorkerError(e) };
    }
    try {
      parentPort!.postMessage(reply);
    } catch {
      try {
        parentPort!.postMessage(sanitizeCloneable(reply));
      } catch (cloneErr) {
        parentPort!.postMessage({
          ok: false,
          err: {
            errorKind: "error",
            name: "Error",
            message:
              !reply.ok && reply.err.errorKind === "raw"
                ? String(reply.err.value)
                : cloneErr instanceof Error
                  ? cloneErr.message
                  : String(cloneErr),
          },
        } satisfies TestExecWorkerReply);
      }
    }
  })();
}
