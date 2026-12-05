// Internal host/compiler/runtime APIs for TriadScript (`@kw4r3n/triad-core/internal`).
// User TriadScript code is statically forbidden from importing this module (E5003).
import type { Resource } from "./index.ts";
import { containsNativeHandleValue } from "./internal-transfer.ts";
import { trap } from "./trap.ts";

export {
  DEFAULT_FORALL_SEED,
  createRng,
  formatArgs,
  generateRaw,
  materializeArgs,
  shrinkRaw,
  type GenDesc,
  type GenNumType,
  type GenRecField,
  type NativeMaterializeHooks,
} from "./arbitrary.ts";

export {
  CONSUME_OWNED_STRUCT_SYMBOL,
  DISPOSE_IF_OWNED_SYMBOL,
  MATERIALIZE_NATIVE_SYMBOL,
  NATIVE_HANDLE_SYMBOL,
  OWNS_HANDLE_SYMBOL,
  PACK_HANDLE_SYMBOL,
  PACK_PORT_SYMBOL,
  RECLAIM_RING_TOKEN_SYMBOL,
  RT_KERNEL_SYMBOL,
  UNPACK_HANDLE_SYMBOL,
  createHostAlloc,
  createHostFfi,
  createHostJs,
  createMessagePortTriadPort,
  disposeUnpackedGraph,
  getActiveNativeInstance,
  getIsolateEntryById,
  packTransferMessage,
  reclaimTransferTokens,
  registerActiveNativeInstance,
  registerIsolateEntry,
  unregisterActiveNativeInstance,
  unpackTransferMessage,
  type IsolateEntryMeta,
  type ManagedTriadPort,
  type MessagePortLike,
  type MessagePortTriadPortOptions,
  type PackedHandleToken,
  type PackedPortToken,
  type TransferNativeInstance,
} from "./internal-transfer.ts";

export {
  Test,
  TestFailure,
  capturing,
  clearTests,
  createAllocBudgetController,
  deepEq,
  getRegisteredTests,
  registeredTestCount,
  runSingleTest,
  runTests,
  test,
  type AllocBudgetController,
  type AllocBudgetOptions,
  type AllocBudgetPrev,
  type AllocStats,
  type CaptureTimeout,
  type ForAllMeta,
  type ForAllOptions,
  type RegisteredTest,
  type TestAllocHooks,
  type TestFn,
  type TestResult,
} from "./internal-test.ts";

export {
  createFakeSpawnImpl,
  createHostSpawnController,
  runWorkerIsolate,
  type HostSpawnController,
  type HostSpawnDriver,
  type HostSpawnLaunchRequest,
  type HostSpawnWorkerHandle,
  type HostWorkerControlMsg,
  type WorkerIsolateRunOptions,
} from "./internal-spawn.ts";

export function checkedInt(name: string, x: number | bigint, min: number, max: number): number {
  if (typeof x === "bigint") {
    if (x < BigInt(min) || x > BigInt(max)) {
      trap("T003", `${name}: value ${x}n out of range [${min}, ${max}]`);
    }
    return Number(x);
  }
  if (!Number.isInteger(x)) {
    trap("T003", `${name}: non-integer or non-finite value ${x}`);
  }
  if (x < min || x > max) {
    trap("T003", `${name}: value ${x} out of range [${min}, ${max}]`);
  }
  return x === 0 ? 0 : x;
}

export function checkedBigInt(name: string, x: number | bigint, min: bigint, max: bigint): bigint {
  if (typeof x === "bigint") {
    if (x < min || x > max) {
      trap("T003", `${name}: value ${x}n out of range [${min}n, ${max}n]`);
    }
    return x;
  }
  if (!Number.isInteger(x)) {
    trap("T003", `${name}: non-integer or non-finite value ${x}`);
  }
  const b = BigInt(x);
  if (b < min || b > max) {
    trap("T003", `${name}: value ${x} out of range [${min}n, ${max}n]`);
  }
  return b;
}

function bigintToF32(x: bigint): number {
  if (x === 0n) return 0;
  const neg = x < 0n;
  const abs = neg ? -x : x;
  if (abs <= 9007199254740991n) return Math.fround(Number(x));
  const bitLen = abs.toString(2).length;
  if (bitLen > 130) return neg ? -Infinity : Infinity;
  // Exact sticky-bit reduction into a 27-bit exact f64 prevents double rounding.
  const shift = BigInt(bitLen - 26);
  const hi = abs >> shift;
  const sticky = (abs & ((1n << shift) - 1n)) !== 0n ? 1n : 0n;
  const reduced = (hi << 1n) | sticky;
  const val = Number(reduced) * 2 ** Number(shift - 1n);
  return Math.fround(neg ? -val : val);
}

export function convF32(x: number | bigint): number {
  return typeof x === "bigint" ? bigintToF32(x) : Math.fround(x);
}

/** Saturating numeric conversion to an integer range `[min, max]` represented as `number` (`NaN` -> `0`). */
export function saturatingInt(x: number | bigint, min: number, max: number): number {
  if (typeof x === "bigint") {
    const bMin = BigInt(min);
    const bMax = BigInt(max);
    if (x <= bMin) return min;
    if (x >= bMax) return max;
    return Number(x);
  }
  if (Number.isNaN(x)) return 0;
  if (x <= min) return min;
  if (x >= max) return max;
  const t = Math.trunc(x);
  return t === 0 ? 0 : t;
}

/** Saturating numeric conversion to a 64-bit integer range `[min, max]` represented as `bigint` (`NaN` -> `0n`). */
export function saturatingBigInt(
  x: number | bigint,
  min: bigint,
  max: bigint,
  minFloat: number,
  maxExclFloat: number,
): bigint {
  if (typeof x === "bigint") {
    if (x <= min) return min;
    if (x >= max) return max;
    return x;
  }
  if (Number.isNaN(x)) return 0n;
  if (x <= minFloat) return min;
  if (x >= maxExclFloat) return max;
  return BigInt(Math.trunc(x));
}

export function makeManagedResource<T>(val: T, runCleanup: (v: T) => void): Resource<T> {
  let active = true;
  const ensureActive = (): T => {
    if (!active) trap("T008", "use of taken or disposed Resource");
    return val;
  };
  return {
    borrow(): T {
      return ensureActive();
    },
    get(): T {
      const v = ensureActive();
      if (containsNativeHandleValue(v)) {
        trap("T008", "Resource.get() cannot be called on an Owned native value; use .borrow() or .take()");
      }
      return v;
    },
    take(): T {
      const v = ensureActive();
      active = false;
      return v;
    },
    [Symbol.dispose](): void {
      if (!active) return;
      active = false;
      runCleanup(val);
    },
  };
}
