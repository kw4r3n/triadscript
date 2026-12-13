// Internal TriadScript test harness, deepEq/formatting, allocation budget, and property-based `forAll` runner.
import type { Alloc, Ffi, Js, Ref, Slice, Spawn } from "./index.ts";
import {
  DEFAULT_FORALL_SEED,
  createRng,
  formatArgs,
  generateRaw,
  materializeArgs,
  shrinkRaw,
  type GenDesc,
  type NativeMaterializeHooks,
} from "./arbitrary.ts";
import { NATIVE_HANDLE_SYMBOL, createHostAlloc, createHostJs } from "./internal-transfer.ts";
import { Trap, asTrap, hostGlobals, trap, type Pos, type TrapCode } from "./trap.ts";

interface GlobalTestRuntimeState {
  readonly testRegistry: { readonly name: string; readonly fn: TestFn; readonly file?: string }[];
  readonly rejectionSinks: unknown[][];
  readonly onNodeRejection: (reason: unknown) => void;
  readonly onBrowserRejection: (ev: { preventDefault?(): void; readonly reason?: unknown }) => void;
}

const GLOBAL_TEST_RUNTIME_KEY = Symbol.for("triad.testRuntimeState");
function getGlobalTestRuntimeState(): GlobalTestRuntimeState {
  const g = globalThis as unknown as Record<symbol, GlobalTestRuntimeState | undefined>;
  let st = g[GLOBAL_TEST_RUNTIME_KEY];
  if (!st) {
    const rejectionSinks: unknown[][] = [];
    const onNodeRejection = (reason: unknown): void => {
      rejectionSinks[rejectionSinks.length - 1]?.push(reason);
    };
    const onBrowserRejection = (ev: { preventDefault?(): void; readonly reason?: unknown }): void => {
      ev.preventDefault?.();
      onNodeRejection(ev.reason);
    };
    st = { testRegistry: [], rejectionSinks, onNodeRejection, onBrowserRejection };
    g[GLOBAL_TEST_RUNTIME_KEY] = st;
  }
  return st;
}

export interface CaptureTimeout {
  readonly ms: number;
  readonly onTimeout?: () => void;
  readonly createError: () => Error;
}

async function captureRun(
  f: () => unknown,
  timeout?: CaptureTimeout,
): Promise<{ readonly thrown?: { readonly value: unknown }; readonly rejected: unknown[] }> {
  const rt = getGlobalTestRuntimeState();
  const { rejectionSinks, onNodeRejection, onBrowserRejection } = rt;
  const sink: unknown[] = [];
  const proc = hostGlobals.process;
  const hasNodeProcess = proc !== undefined && typeof proc.on === "function";
  if (rejectionSinks.length === 0) {
    if (hasNodeProcess) {
      proc.on?.("unhandledRejection", onNodeRejection);
    } else {
      hostGlobals.addEventListener?.("unhandledrejection", onBrowserRejection);
    }
  }
  const sinkBaseLen = rejectionSinks.length;
  rejectionSinks.push(sink);
  let thrown: { readonly value: unknown } | undefined;
  let timer: unknown;
  let timedOut = false;
  try {
    try {
      if (timeout !== undefined && typeof hostGlobals.setTimeout === "function") {
        const workP = Promise.resolve().then(() => f());
        workP.catch(() => {});
        await Promise.race([
          workP,
          new Promise<never>((_res, rej) => {
            timer = hostGlobals.setTimeout!(() => {
              timedOut = true;
              timeout.onTimeout?.();
              rej(timeout.createError());
            }, timeout.ms);
          }),
        ]);
      } else {
        await f();
      }
    } catch (err) {
      thrown = { value: err };
    }
    if (!timedOut) {
      await new Promise<void>((r) => {
        if (typeof hostGlobals.setImmediate === "function") {
          hostGlobals.setImmediate(r);
        } else if (typeof hostGlobals.setTimeout === "function") {
          hostGlobals.setTimeout(r, 0);
        } else {
          r();
        }
      });
    }
    return thrown !== undefined ? { thrown, rejected: sink } : { rejected: sink };
  } finally {
    if (timer !== undefined) hostGlobals.clearTimeout?.(timer);
    if (timedOut) {
      if (rejectionSinks.length > sinkBaseLen) {
        rejectionSinks.length = sinkBaseLen;
      }
    } else {
      const idx = rejectionSinks.lastIndexOf(sink);
      if (idx >= 0) rejectionSinks.splice(idx, 1);
    }
    if (rejectionSinks.length === 0) {
      if (hasNodeProcess) {
        proc.off?.("unhandledRejection", onNodeRejection);
      } else {
        hostGlobals.removeEventListener?.("unhandledrejection", onBrowserRejection);
      }
    }
  }
}

/** Runs `f`, drains pending microtasks/macrotask once, and returns any unhandled rejections captured. */
export async function capturing(f: () => unknown, timeout?: CaptureTimeout): Promise<unknown[]> {
  const { thrown, rejected } = await captureRun(f, timeout);
  if (thrown !== undefined) {
    const errors = [thrown.value, ...rejected];
    const fatal = errors.find((r) => !(r instanceof TestFailure) && asTrap(r) === undefined);
    if (fatal !== undefined) throw fatal;
    const nonTrap = errors.find((r) => asTrap(r) === undefined);
    if (nonTrap !== undefined) throw nonTrap;
    throw thrown.value;
  }
  return rejected;
}

export interface TestResult {
  readonly file?: string;
  readonly name: string;
  readonly ok: boolean;
  readonly failure?: string;
  readonly trap?: { readonly code: TrapCode; readonly pos?: Pos };
  readonly pos?: Pos;
  readonly detail?: Record<string, unknown>;
}

const TEST_FAILURE_BRAND = Symbol.for("triad.TestFailure");

export class TestFailure extends Error {
  readonly [TEST_FAILURE_BRAND] = true;
  readonly pos?: Pos;
  readonly detail?: Record<string, unknown>;
  constructor(msg: string, pos?: Pos, detail?: Record<string, unknown>) {
    super(msg);
    this.name = "TestFailure";
    if (pos !== undefined) this.pos = pos;
    if (detail !== undefined) this.detail = detail;
  }
  static [Symbol.hasInstance](x: unknown): boolean {
    return typeof x === "object" && x !== null && TEST_FAILURE_BRAND in x;
  }
}

function readByteSlice(v: unknown): { readonly label: string; readonly bytes: Uint8Array } | undefined {
  if (v instanceof ArrayBuffer) return { label: "ArrayBuffer", bytes: new Uint8Array(v) };
  if (typeof SharedArrayBuffer !== "undefined" && v instanceof SharedArrayBuffer) {
    return { label: "SharedArrayBuffer", bytes: new Uint8Array(v) };
  }
  if (v instanceof DataView) {
    return { label: "DataView", bytes: new Uint8Array(v.buffer, v.byteOffset, v.byteLength) };
  }
  return undefined;
}

function sameValueZero(a: unknown, b: unknown): boolean {
  return a === b || (typeof a === "number" && typeof b === "number" && a !== a && b !== b);
}

// shortcut: Map/Set compare keys/values via SameValueZero (Map.has/Set.has) without structural object-key backtracking.
function deepEqInner(a: unknown, b: unknown, seen: Map<object, Set<object>>): boolean {
  if (sameValueZero(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (NATIVE_HANDLE_SYMBOL in a || NATIVE_HANDLE_SYMBOL in b) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  if (a instanceof WeakMap || a instanceof WeakSet) return false;

  const prev = seen.get(a);
  if (prev?.has(b)) return true;
  if (prev) prev.add(b);
  else seen.set(a, new Set([b]));

  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if ((i in a) !== (i in b) || !deepEqInner(a[i], b[i], seen)) return false;
    }
    return true;
  }
  if (a instanceof Date && b instanceof Date) return sameValueZero(a.getTime(), b.getTime());
  if (a instanceof RegExp && b instanceof RegExp) return a.source === b.source && a.flags === b.flags;
  if (
    (a instanceof Number && b instanceof Number) ||
    (a instanceof Boolean && b instanceof Boolean) ||
    (a instanceof String && b instanceof String)
  ) {
    return sameValueZero(a.valueOf(), b.valueOf());
  }
  const ba = readByteSlice(a);
  const bb = readByteSlice(b);
  if (ba && bb) {
    if (ba.bytes.length !== bb.bytes.length) return false;
    for (let i = 0; i < ba.bytes.length; i++) {
      if (ba.bytes[i] !== bb.bytes[i]) return false;
    }
    return true;
  }
  if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
    const ta = a as unknown as ArrayLike<number | bigint>;
    const tb = b as unknown as ArrayLike<number | bigint>;
    if (ta.length !== tb.length) return false;
    for (let i = 0; i < ta.length; i++) {
      if (!sameValueZero(ta[i], tb[i])) return false;
    }
    return true;
  }
  if (a instanceof Error && b instanceof Error) {
    if (a.name !== b.name || a.message !== b.message) return false;
    if (("cause" in a) !== ("cause" in b)) return false;
    if ("cause" in a && !deepEqInner(a.cause, b.cause, seen)) return false;
    if (
      typeof AggregateError !== "undefined" &&
      a instanceof AggregateError &&
      b instanceof AggregateError &&
      !deepEqInner(a.errors, b.errors, seen)
    ) {
      return false;
    }
    if (
      typeof SuppressedError !== "undefined" &&
      a instanceof SuppressedError &&
      b instanceof SuppressedError &&
      (!deepEqInner(a.error, b.error, seen) || !deepEqInner(a.suppressed, b.suppressed, seen))
    ) {
      return false;
    }
  }
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false;
    for (const [k, v] of a) {
      if (!b.has(k) || !deepEqInner(v, b.get(k), seen)) return false;
    }
    return true;
  }
  if (a instanceof Set && b instanceof Set) {
    if (a.size !== b.size) return false;
    for (const v of a) {
      if (!b.has(v)) return false;
    }
    return true;
  }
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  return ka.every((k) => Object.hasOwn(b, k) && deepEqInner(ra[k], rb[k], seen));
}

/** SameValueZero for numbers; structural equality for arrays, objects, Map, Set, Date, RegExp, Error, ArrayBuffer, SharedArrayBuffer, DataView, boxed primitives, and typed arrays. */
export function deepEq(a: unknown, b: unknown): boolean {
  return deepEqInner(a, b, new Map());
}

const MAX_BUF_PREVIEW = 64;

function safeToString(v: unknown): string {
  if (typeof v === "symbol") return v.toString();
  try {
    return String(v);
  } catch {
    try {
      return Object.prototype.toString.call(v);
    } catch {
      return "[Unprintable]";
    }
  }
}

function formatBoundedPreview(
  label: string,
  total: number,
  asText: boolean,
  readAt: (i: number) => unknown,
): unknown {
  const limit = Math.min(total, MAX_BUF_PREVIEW);
  const items: unknown[] = [];
  for (let i = 0; i < limit; i++) items.push(readAt(i));
  if (total > MAX_BUF_PREVIEW) items.push(`... (${total - MAX_BUF_PREVIEW} more)`);
  return asText ? `${label}(${total}) [${items.join(", ")}]` : items;
}

function formatValue(v: unknown, asText: boolean, seen = new Set<unknown>()): unknown {
  if (v === null) return asText ? "null" : null;
  if (v === undefined) return asText ? "undefined" : undefined;
  if (typeof v === "string") return asText ? JSON.stringify(v) : v;
  if (typeof v === "number") {
    return asText ? (Object.is(v, -0) ? "-0" : String(v)) : Number.isFinite(v) ? v : String(v);
  }
  if (typeof v === "boolean") return asText ? String(v) : v;
  if (typeof v === "bigint") return asText ? `${v}n` : safeToString(v);
  if (typeof v !== "object") return safeToString(v);
  if (NATIVE_HANDLE_SYMBOL in v) return safeToString(v);
  if (seen.has(v)) return "[Circular]";
  seen.add(v);
  const rec = (x: unknown): unknown => formatValue(x, asText, seen);
  try {
    if (Array.isArray(v)) {
      const items: unknown[] = [];
      for (let i = 0; i < v.length; i++) {
        items.push(i in v ? rec(v[i]) : asText ? "<empty>" : undefined);
      }
      return asText ? `[${items.join(", ")}]` : items;
    }
    if (v instanceof Date) {
      if (Number.isNaN(v.getTime())) return "Invalid Date";
      return asText ? `Date(${v.toISOString()})` : v.toISOString();
    }
    if (v instanceof RegExp) return v.toString();
    if (v instanceof Number || v instanceof Boolean || v instanceof String) {
      const inner = rec(v.valueOf());
      return asText ? `[${v.constructor.name}: ${inner}]` : inner;
    }
    if (v instanceof WeakMap) return asText ? "WeakMap { <items unknown> }" : "[WeakMap]";
    if (v instanceof WeakSet) return asText ? "WeakSet { <items unknown> }" : "[WeakSet]";
    if (v instanceof Error) {
      if (asText) {
        const base = `${v.name}(${JSON.stringify(v.message)})`;
        if (typeof AggregateError !== "undefined" && v instanceof AggregateError) {
          return `${base} [${v.errors.map((e) => rec(e)).join(", ")}]`;
        }
        if (typeof SuppressedError !== "undefined" && v instanceof SuppressedError) {
          return `${base} { error: ${rec(v.error)}, suppressed: ${rec(v.suppressed)} }`;
        }
        return base;
      }
      const errObj: Record<string, unknown> = { name: v.name, message: v.message };
      if ("cause" in v) errObj.cause = rec(v.cause);
      if (typeof AggregateError !== "undefined" && v instanceof AggregateError) {
        errObj.errors = v.errors.map((x) => rec(x));
      }
      if (typeof SuppressedError !== "undefined" && v instanceof SuppressedError) {
        errObj.error = rec(v.error);
        errObj.suppressed = rec(v.suppressed);
      }
      for (const [k, val] of Object.entries(v)) errObj[k] = rec(val);
      return errObj;
    }
    if (v instanceof Map) {
      if (asText) {
        const entries = [...v.entries()].map(([k, val]) => `${rec(k)} => ${rec(val)}`);
        return `Map(${v.size}) { ${entries.join(", ")} }`;
      }
      return [...v.entries()].map(([k, val]) => [rec(k), rec(val)]);
    }
    if (v instanceof Set) {
      const vals = [...v.values()].map((val) => rec(val));
      return asText ? `Set(${v.size}) { ${vals.join(", ")} }` : vals;
    }
    const bv = readByteSlice(v);
    if (bv) {
      return formatBoundedPreview(bv.label, bv.bytes.length, asText, (i) => bv.bytes[i]!);
    }
    if (ArrayBuffer.isView(v)) {
      const ta = v as unknown as ArrayLike<number | bigint>;
      const ctorName = (v as { constructor?: { name?: string } }).constructor?.name ?? "TypedArray";
      return formatBoundedPreview(ctorName, ta.length, asText, (i) => rec(ta[i]));
    }
    if (asText) {
      const entries = Object.entries(v).map(([k, val]) => `${JSON.stringify(k)}: ${rec(val)}`);
      return `{ ${entries.join(", ")} }`;
    }
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      Object.defineProperty(out, k, {
        value: rec(val),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } catch {
    return safeToString(v);
  } finally {
    seen.delete(v);
  }
}

function showVal(v: unknown): string {
  return formatValue(v, true) as string;
}

function safeDetailVal(v: unknown): unknown {
  return formatValue(v, false);
}

export interface AllocStats {
  readonly liveAllocs: number;
  readonly liveBytes: number;
  readonly peakBytes: number;
  readonly totalAllocs: number;
  readonly totalAllocBytes: number;
  readonly totalReallocs: number;
}

export interface AllocBudgetOptions {
  readonly maxLiveDelta?: number;
  readonly maxTotalBytes?: number;
}

export interface AllocBudgetPrev {
  readonly prevLiveLimit: number;
  readonly prevTotalLimit: number;
  readonly prevForbidAny: boolean;
}

export interface AllocBudgetController {
  readonly enter: (bOpts: AllocBudgetOptions) => AllocBudgetPrev;
  readonly exit: (prev: AllocBudgetPrev) => void;
  readonly withAllocBudget: (bOpts: AllocBudgetOptions, fn: () => void) => void;
}

/** Tightening-only scoped allocation budget controller shared by `triad test`, `triad mutate`, and MBT harnesses. */
export function createAllocBudgetController(
  allocStats: () => AllocStats,
  setAllocBudget: (liveLimit: number, totalLimit: number, forbidAny: boolean) => AllocBudgetPrev,
): AllocBudgetController {
  let curLiveLimit = -1;
  let curTotalLimit = -1;
  let curForbidAny = false;
  const enter = (bOpts: AllocBudgetOptions): AllocBudgetPrev => {
    const base = allocStats();
    const reqLive =
      bOpts.maxLiveDelta !== undefined
        ? Math.min(Number.MAX_SAFE_INTEGER, base.liveBytes + bOpts.maxLiveDelta)
        : -1;
    const reqTotal =
      bOpts.maxTotalBytes !== undefined
        ? Math.min(Number.MAX_SAFE_INTEGER, base.totalAllocBytes + bOpts.maxTotalBytes)
        : -1;
    const reqForbid = bOpts.maxTotalBytes === 0;
    const nextLive =
      curLiveLimit >= 0 && reqLive >= 0
        ? Math.min(curLiveLimit, reqLive)
        : curLiveLimit >= 0
          ? curLiveLimit
          : reqLive;
    const nextTotal =
      curTotalLimit >= 0 && reqTotal >= 0
        ? Math.min(curTotalLimit, reqTotal)
        : curTotalLimit >= 0
          ? curTotalLimit
          : reqTotal;
    const nextForbid = curForbidAny || reqForbid;
    const prev = setAllocBudget(nextLive, nextTotal, nextForbid);
    curLiveLimit = nextLive;
    curTotalLimit = nextTotal;
    curForbidAny = nextForbid;
    return prev;
  };
  const exit = (prev: AllocBudgetPrev): void => {
    setAllocBudget(prev.prevLiveLimit, prev.prevTotalLimit, prev.prevForbidAny);
    curLiveLimit = prev.prevLiveLimit;
    curTotalLimit = prev.prevTotalLimit;
    curForbidAny = prev.prevForbidAny;
  };
  return {
    enter,
    exit,
    withAllocBudget(bOpts, fn) {
      const prev = enter(bOpts);
      try {
        fn();
      } finally {
        exit(prev);
      }
    },
  };
}

export interface ForAllOptions {
  readonly runs?: number;
  readonly seed?: number;
  readonly maxRejections?: number;
}

export interface ForAllMeta {
  readonly descs: readonly GenDesc[];
  readonly pos?: Pos;
  readonly pre?: (...args: unknown[]) => boolean;
}

export interface TestAllocHooks {
  readonly allocStats: () => AllocStats;
  readonly withAllocBudget: (
    opts: { readonly maxLiveDelta?: number; readonly maxTotalBytes?: number },
    fn: () => void,
  ) => void;
  readonly ffi?: () => Ffi;
  readonly spawn?: () => Spawn;
  readonly stopIsolates?: () => Promise<void>;
  readonly checkTrapBus?: () => void;
  readonly materializeNative?: (nativeKey: string, payload: unknown) => unknown;
  readonly disposeIfOwned?: (handle: unknown) => void;
}

const ZERO_ALLOC_STATS: AllocStats = {
  liveAllocs: 0,
  liveBytes: 0,
  peakBytes: 0,
  totalAllocs: 0,
  totalAllocBytes: 0,
  totalReallocs: 0,
};

function normalizeBudgetOptions(
  opts: number | AllocBudgetOptions,
  pos?: Pos,
): { readonly maxLiveDelta?: number; readonly maxTotalBytes?: number } {
  const checkNonNegInt = (label: string, v: number): number => {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
      trap("T003", `withAllocBudget: ${label} must be a non-negative integer`, pos);
    }
    return v === 0 ? 0 : v;
  };
  if (typeof opts === "number") {
    return { maxTotalBytes: checkNonNegInt("budget", opts) };
  }
  if (typeof opts !== "object" || opts === null) {
    trap("T003", "withAllocBudget: options must be a non-negative integer or object", pos);
  }
  const out: { maxLiveDelta?: number; maxTotalBytes?: number } = {};
  if (opts.maxLiveDelta !== undefined) {
    out.maxLiveDelta = checkNonNegInt("maxLiveDelta", opts.maxLiveDelta);
  }
  if (opts.maxTotalBytes !== undefined) {
    out.maxTotalBytes = checkNonNegInt("maxTotalBytes", opts.maxTotalBytes);
  }
  return out;
}

interface NormalizedForAllOptions {
  readonly runs: number;
  readonly seed: number;
  readonly maxRejections: number;
}

function normalizeForAllOptions(opts: ForAllOptions | undefined, pos?: Pos): NormalizedForAllOptions {
  if (opts === undefined) {
    return { runs: 100, seed: DEFAULT_FORALL_SEED, maxRejections: 1000 };
  }
  if (typeof opts !== "object" || opts === null) {
    trap("T003", "t.forAll: options must be an object", pos);
  }
  const checkNonNegInt = (label: string, v: number): number => {
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
      trap("T003", `t.forAll: ${label} must be a non-negative integer`, pos);
    }
    return v === 0 ? 0 : v;
  };
  let runs = 100;
  let seed = DEFAULT_FORALL_SEED;
  let maxRejections = 1000;
  if (opts.runs !== undefined) runs = checkNonNegInt("runs", opts.runs);
  if (opts.seed !== undefined) {
    if (typeof opts.seed !== "number" || !Number.isInteger(opts.seed)) {
      trap("T003", "t.forAll: seed must be an integer", pos);
    }
    seed = opts.seed === 0 ? 0 : opts.seed;
  }
  if (opts.maxRejections !== undefined) {
    maxRejections = checkNonNegInt("maxRejections", opts.maxRejections);
  }
  return { runs, seed, maxRejections };
}

type ForAllTrial =
  | { readonly kind: "ok" }
  | { readonly kind: "skip" }
  | { readonly kind: "fail"; readonly reason: string; readonly trap?: Trap; readonly pos?: Pos };

/** Test assertion handle passed to `test(name, (t) => ...)`. Trailing `pos` is injected by the compiler. */
export class Test {
  private readonly allocHooks: TestAllocHooks | undefined;

  constructor(allocHooks?: TestAllocHooks) {
    this.allocHooks = allocHooks;
  }

  ok(cond: boolean, pos?: Pos): void {
    if (!cond) {
      throw new TestFailure("t.ok: condition is false", pos);
    }
  }

  eq<T>(a: T, b: T, pos?: Pos): void {
    if (!deepEq(a, b)) {
      throw new TestFailure(`t.eq: ${showVal(a)} !== ${showVal(b)}`, pos, {
        kind: "eq",
        actual: safeDetailVal(a),
        expected: safeDetailVal(b),
      });
    }
  }

  eqSlice<T>(a: Ref<Slice<T>>, b: Ref<Slice<T>>, pos?: Pos): void {
    const aLen = a.length;
    const bLen = b.length;
    if (aLen !== bLen) {
      throw new TestFailure(`t.eqSlice: length ${aLen} !== ${bLen}`, pos, {
        kind: "eqSlice",
        actualLength: aLen,
        expectedLength: bLen,
      });
    }
    for (let i = 0; i < aLen; i++) {
      const av = a.get(i);
      const bv = b.get(i);
      if (!deepEq(av, bv)) {
        throw new TestFailure(`t.eqSlice: [${i}] ${showVal(av)} !== ${showVal(bv)}`, pos, {
          kind: "eqSlice",
          index: i,
          actualLength: aLen,
          expectedLength: bLen,
          actual: safeDetailVal(av),
          expected: safeDetailVal(bv),
        });
      }
    }
  }

  /** Fails unless `fn` traps with exactly `code`. Other exceptions propagate. */
  traps(code: TrapCode, fn: () => void, pos?: Pos): void {
    try {
      fn();
      this.allocHooks?.checkTrapBus?.();
    } catch (x) {
      const e = asTrap(x);
      if (!e) throw x;
      if (e.code === code) return;
      throw new TestFailure(`t.traps: expected ${code}, got ${e.code}`, pos, {
        kind: "traps",
        expectedCode: code,
        actualCode: e.code,
      });
    }
    throw new TestFailure(`t.traps: expected ${code}, no trap`, pos, {
      kind: "traps",
      expectedCode: code,
    });
  }

  /** Async counterpart to `traps`: catches async traps and unhandled rejections during `fn`. */
  async trapsAsync(code: TrapCode, fn: () => Promise<void>, pos?: Pos): Promise<void> {
    const { thrown, rejected } = await captureRun(async () => {
      await fn();
      this.allocHooks?.checkTrapBus?.();
    });
    const errors = thrown !== undefined ? [thrown.value, ...rejected] : rejected;
    const nonTrap = errors.find((r) => asTrap(r) === undefined);
    if (nonTrap !== undefined) throw nonTrap;
    const traps = errors.map((r) => asTrap(r)!);
    const mismatch = traps.find((t) => t.code !== code);
    const caught = mismatch ?? traps[0];
    if (!caught) {
      throw new TestFailure(`t.trapsAsync: expected ${code}, no trap`, pos, {
        kind: "trapsAsync",
        expectedCode: code,
      });
    }
    if (caught.code === code) return;
    throw new TestFailure(`t.trapsAsync: expected ${code}, got ${caught.code}`, pos, {
      kind: "trapsAsync",
      expectedCode: code,
      actualCode: caught.code,
    });
  }

  /** Returns current native allocation counters (all zeros for pure managed modules). */
  allocStats(): AllocStats {
    return this.allocHooks ? this.allocHooks.allocStats() : { ...ZERO_ALLOC_STATS };
  }

  /** Runs `fn` with a relative native allocation budget; traps `T006` if exceeded and restores the outer budget on exit. */
  withAllocBudget(opts: number | AllocBudgetOptions, fn: () => void, pos?: Pos): void {
    const norm = normalizeBudgetOptions(opts, pos);
    if (this.allocHooks) {
      this.allocHooks.withAllocBudget(norm, fn);
    } else {
      fn();
    }
  }

  /** Returns an `Alloc` capability for unit tests. */
  alloc(): Alloc {
    return createHostAlloc();
  }

  /** Returns a `Js` capability for unit tests. */
  js(): Js {
    return createHostJs();
  }

  /** Returns an `Ffi` capability for C FFI unit tests (`triad test --backend=c` only). */
  ffi(pos?: Pos): Ffi {
    if (this.allocHooks?.ffi) {
      return this.allocHooks.ffi();
    }
    trap("T006", "t.ffi() is only available when running with '--backend=c'", pos);
  }

  /** Returns a `Spawn` capability backed by real isolate workers for unit tests. */
  spawn(pos?: Pos): Spawn {
    if (this.allocHooks?.spawn) {
      return this.allocHooks.spawn();
    }
    trap("T006", "t.spawn() is not available in this test environment", pos);
  }

  /**
   * Synchronous property-based testing with deterministic PRNG and minimal counterexample shrinking.
   * Defaults: `runs = 100`, `maxRejections = 1000`, fixed seed. Compiler injects type descriptors & `pre`.
   */
  forAll<Args extends readonly unknown[]>(
    fn: (...args: Args) => boolean | void,
    opts?: ForAllOptions,
  ): void;
  forAll(
    fn: (...args: never[]) => boolean | void,
    opts?: ForAllOptions,
    meta?: ForAllMeta,
  ): void {
    const pos = meta?.pos;
    if (!meta || !Array.isArray(meta.descs)) {
      trap("T006", "t.forAll() requires compiled TriadScript test runner metadata", pos);
    }
    const { runs, seed, maxRejections } = normalizeForAllOptions(opts, pos);
    const { descs, pre } = meta;
    const hooks: NativeMaterializeHooks | undefined =
      this.allocHooks?.materializeNative && this.allocHooks?.disposeIfOwned
        ? {
            materializeNative: this.allocHooks.materializeNative,
            disposeIfOwned: this.allocHooks.disposeIfOwned,
          }
        : undefined;
    const callFn = fn as unknown as (...args: unknown[]) => boolean | void;

    const runTrial = (raw: readonly unknown[]): ForAllTrial => {
      const ownedHandles: unknown[] = [];
      try {
        const args = materializeArgs(descs, raw, hooks, ownedHandles);
        try {
          if (pre && !pre(...args)) return { kind: "skip" };
          const res = callFn(...args);
          this.allocHooks?.checkTrapBus?.();
          if (res === false) return { kind: "fail", reason: "returned false" };
          return { kind: "ok" };
        } catch (x) {
          if (x instanceof TestFailure) {
            return { kind: "fail", reason: x.message, ...(x.pos ? { pos: x.pos } : {}) };
          }
          const tr = asTrap(x);
          if (tr) {
            return { kind: "fail", reason: tr.code, trap: tr, ...(tr.pos ? { pos: tr.pos } : {}) };
          }
          throw x;
        }
      } finally {
        if (hooks) {
          for (let i = ownedHandles.length - 1; i >= 0; i--) {
            hooks.disposeIfOwned(ownedHandles[i]);
          }
        }
      }
    };

    const rng = createRng(seed);
    let passed = 0;
    let rejected = 0;
    while (passed < runs) {
      const raw = generateRaw(descs, rng, Math.min(30, 1 + Math.floor((passed + rejected) / 3)));
      const res = runTrial(raw);
      if (res.kind === "skip") {
        if (++rejected >= maxRejections) {
          throw new TestFailure(
            `t.forAll: gave up after ${rejected} precondition rejections (${passed} passed)`,
            pos,
            { kind: "forAll", passed, rejected },
          );
        }
        continue;
      }
      if (res.kind === "fail") {
        let lastFail = res;
        const shrunk = shrinkRaw(descs, raw, (cand) => {
          const r = runTrial(cand);
          if (r.kind === "fail") {
            lastFail = r;
            return true;
          }
          return false;
        });
        const counterexample = formatArgs(descs, shrunk);
        const reason = lastFail.trap ? lastFail.trap.code : lastFail.reason;
        throw new TestFailure(
          `t.forAll: counterexample ${JSON.stringify(counterexample)} (${reason})`,
          pos,
          {
            kind: "forAll",
            counterexample: safeDetailVal(counterexample),
            reason,
            ...(lastFail.trap
              ? {
                  trap: {
                    code: lastFail.trap.code,
                    ...(lastFail.trap.pos ? { pos: lastFail.trap.pos } : {}),
                  },
                }
              : {}),
          },
        );
      }
      passed++;
    }
  }
}

export type TestFn = (t: Test) => void | Promise<void>;

export interface RegisteredTest {
  readonly name: string;
  readonly fn: TestFn;
  readonly file?: string;
}

/** Registers a test case. Stripped in normal output; emitted with `file` by `triad test`. */
export function test(name: string, fn: TestFn, file?: string): void {
  getGlobalTestRuntimeState().testRegistry.push(file !== undefined ? { name, fn, file } : { name, fn });
}

export function registeredTestCount(): number {
  return getGlobalTestRuntimeState().testRegistry.length;
}

export function getRegisteredTests(): readonly RegisteredTest[] {
  return [...getGlobalTestRuntimeState().testRegistry];
}

export function clearTests(): void {
  getGlobalTestRuntimeState().testRegistry.length = 0;
}

/** Runs a single registered test entry (used by both `runTests` and `mutate`). */
export async function runSingleTest(
  entry: RegisteredTest,
  allocHooks?: TestAllocHooks,
  timeout?: CaptureTimeout,
): Promise<TestResult> {
  const { name, fn, file } = entry;
  const withFile = (r: TestResult): TestResult => (file !== undefined ? { file, ...r } : r);
  try {
    const rejected = await capturing(() => fn(new Test(allocHooks)), timeout);
    if (rejected.length > 0) {
      const nonTrap = rejected.find((r) => !(r instanceof TestFailure) && asTrap(r) === undefined);
      if (nonTrap !== undefined) throw nonTrap;
      if (rejected.length === 1) throw rejected[0];
      const extra = rejected.length - 1;
      const suffix = ` (+${extra} more unhandled rejection${extra === 1 ? "" : "s"})`;
      const first = rejected[0];
      if (first instanceof TestFailure) {
        throw new TestFailure(`${first.message}${suffix}`, first.pos, first.detail);
      }
      const firstTrap = asTrap(first)!;
      throw new Trap(firstTrap.code, `${firstTrap.message}${suffix}`, firstTrap.pos);
    }
    await allocHooks?.stopIsolates?.();
    allocHooks?.checkTrapBus?.();
    return withFile({ name, ok: true });
  } catch (x) {
    try {
      await allocHooks?.stopIsolates?.();
    } catch {
      // Test already failed; ensure isolates are cleaned up without masking the primary failure.
    }
    try {
      allocHooks?.checkTrapBus?.();
    } catch {
      // Test already failed; drain any pending external trap so it does not leak into the next test.
    }
    const e = asTrap(x);
    if (x instanceof TestFailure) {
      return withFile({
        name,
        ok: false,
        failure: x.message,
        ...(x.pos !== undefined ? { pos: x.pos } : {}),
        ...(x.detail !== undefined ? { detail: x.detail } : {}),
      });
    }
    if (e) {
      return withFile({
        name,
        ok: false,
        failure: e.message,
        trap: { code: e.code, ...(e.pos !== undefined ? { pos: e.pos } : {}) },
        ...(e.pos !== undefined ? { pos: e.pos } : {}),
      });
    }
    throw x;
  }
}

/** Runs registered tests matching `filter` (case-insensitive substring) in registration order. */
export async function runTests(
  filter?: string,
  onAfterTest?: (result: TestResult) => void,
  allocHooks?: TestAllocHooks,
): Promise<TestResult[]> {
  const needle = filter?.toLowerCase();
  const out: TestResult[] = [];
  for (const entry of [...getGlobalTestRuntimeState().testRegistry]) {
    if (needle !== undefined && !entry.name.toLowerCase().includes(needle)) continue;
    const res = await runSingleTest(entry, allocHooks);
    out.push(res);
    onAfterTest?.(res);
  }
  return out;
}
