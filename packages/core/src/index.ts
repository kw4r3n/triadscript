// Minimal @triad/core types and public runtime helpers for TriadScript v0.
// Host/compiler/runtime internals live in `@triad/core/internal`.
import {
  NATIVE_HANDLE_SYMBOL,
  PACK_PORT_SYMBOL,
  createHostAlloc,
  isPackedHandleToken,
  isPackedPortToken,
  isPlainRecord,
  packTransferMessage,
  reclaimTransferTokens,
  unpackTransferMessage,
  type PackedPortToken,
} from "./internal.ts";
import { Trap, asTrap, hostGlobals, trap, type Pos } from "./trap.ts";

export { Trap, asTrap, isTrap, trap, type Pos, type TrapCode } from "./trap.ts";
export {
  Test,
  TestFailure,
  deepEq,
  test,
  type AllocBudgetOptions,
  type AllocStats,
  type ForAllOptions,
  type GenDesc,
  type TestFn,
  type TestResult,
} from "./internal.ts";

export type i8 = number;
export type i16 = number;
export type i32 = number;
export type u8 = number;
export type u16 = number;
export type u32 = number;
export type usize = number;
export type f32 = number;
export type f64 = number;
export type i64 = bigint;
export type u64 = bigint;

const I64_MIN = -9223372036854775808n;
const I64_MAX = 9223372036854775807n;
const U64_MAX = 18446744073709551615n;

function checkedInt(name: string, x: number | bigint, min: number, max: number): number {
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

function checkedBigInt(name: string, x: number | bigint, min: bigint, max: bigint): bigint {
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

export function i8(x: number | bigint): i8 {
  return checkedInt("i8", x, -128, 127);
}

export function i16(x: number | bigint): i16 {
  return checkedInt("i16", x, -32768, 32767);
}

export function i32(x: number | bigint): i32 {
  return checkedInt("i32", x, -2147483648, 2147483647);
}

export function u8(x: number | bigint): u8 {
  return checkedInt("u8", x, 0, 255);
}

export function u16(x: number | bigint): u16 {
  return checkedInt("u16", x, 0, 65535);
}

export function u32(x: number | bigint): u32 {
  return checkedInt("u32", x, 0, 4294967295);
}

export function usize(x: number | bigint): usize {
  return checkedInt("usize", x, 0, 4294967295);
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

export function f32(x: number | bigint): f32 {
  return typeof x === "bigint" ? bigintToF32(x) : Math.fround(x);
}

export function f64(x: number | bigint): f64 {
  return typeof x === "bigint" ? Number(x) : x;
}

export function i64(x: number | bigint): i64 {
  return checkedBigInt("i64", x, I64_MIN, I64_MAX);
}

export function u64(x: number | bigint): u64 {
  return checkedBigInt("u64", x, 0n, U64_MAX);
}

export function divTrunc(a: number, b: number): number;
export function divTrunc(a: bigint, b: bigint): bigint;
export function divTrunc(_a: number | bigint, _b: number | bigint): number | bigint {
  throw new Error("divTrunc is a strict/rt-only native primitive compiled to C/Wasm");
}

export function rem(a: number, b: number): number;
export function rem(a: bigint, b: bigint): bigint;
export function rem(_a: number | bigint, _b: number | bigint): number | bigint {
  throw new Error("rem is a strict/rt-only native primitive compiled to C/Wasm");
}

export function wrapAdd(a: number, b: number): number;
export function wrapAdd(a: bigint, b: bigint): bigint;
export function wrapAdd(_a: number | bigint, _b: number | bigint): number | bigint {
  throw new Error("wrapAdd is a strict/rt-only native primitive compiled to C/Wasm");
}

export function wrapSub(a: number, b: number): number;
export function wrapSub(a: bigint, b: bigint): bigint;
export function wrapSub(_a: number | bigint, _b: number | bigint): number | bigint {
  throw new Error("wrapSub is a strict/rt-only native primitive compiled to C/Wasm");
}

export function wrapMul(a: number, b: number): number;
export function wrapMul(a: bigint, b: bigint): bigint;
export function wrapMul(_a: number | bigint, _b: number | bigint): number | bigint {
  throw new Error("wrapMul is a strict/rt-only native primitive compiled to C/Wasm");
}

// shortcut: string-keyed marker for simple tsgo IPC inspection in v0 spike; upgrade to unique symbol if namespace collision becomes a concern.
export interface Capability {
  readonly __triadCapability: true;
}

export interface Alloc extends Capability {
  readonly __triadAlloc: true;
}

export interface Ffi extends Capability {
  readonly __triadFfi: true;
}

export interface Js extends Capability {
  readonly __triadJs: true;
}

/** Bi-directional typed message channel between a parent and a spawned isolate. */
export interface Port<S, R> extends Disposable {
  readonly __triadPort?: (s: S) => R;
  send(msg: S): void;
  recv(): Promise<R | undefined>;
  close(): void;
  dispose(): void;
}

export interface Spawn extends Capability {
  readonly __triadSpawn: true;
  isolate<S, R, Args extends readonly unknown[]>(
    entry: (port: Port<R, S>, ...args: Args) => Promise<void> | void,
    ...args: Args
  ): Port<S, R>;
  isolateWithAlloc<S, R, Args extends readonly unknown[]>(
    alloc: Alloc,
    entry: (port: Port<R, S>, alloc: Alloc, ...args: Args) => Promise<void> | void,
    ...args: Args
  ): Port<S, R>;
}

/** Deterministic in-process test double for `Spawn` with deadlock (`T006`) detection. */
export interface FakeSpawn extends Spawn {
  stop(): Promise<void>;
}

export type Ref<T> = T;
export type Mut<T> = T;
export type OwnedStruct<T> = T & Disposable & { dispose(): void; readonly __triadOwnedStruct: true };

export const OwnedStruct = {
  create<T extends object>(_init: T): OwnedStruct<T> {
    throw new Error("OwnedStruct.create is a strict-layer native primitive compiled to C/Wasm");
  },
};

export interface Slice<T> {
  readonly length: usize;
  get(i: usize): T;
  set(i: usize, value: T): void;
  fill(value: T): void;
  copyFrom(src: Ref<Slice<T>>): void;
  borrowSlice(start: usize, end: usize): Slice<T>;
}

export interface Vec<T> extends Slice<T>, Disposable {
  readonly capacity: usize;
  push(x: T): void;
  tryPush(x: T): boolean;
  reserve(minCap: usize): void;
  pop(): T | undefined;
  swapRemove(i: usize): T;
  extendFromSlice(src: Ref<Slice<T>>): void;
  clear(): void;
  dispose(): void;
}

export const Vec = {
  create<T>(_alloc: Alloc, _cap: usize): Vec<T> {
    throw new Error("Vec.create is a strict-layer native primitive compiled to C/Wasm");
  },
  filled<T>(_alloc: Alloc, _len: usize, _value: T): Vec<T> {
    throw new Error("Vec.filled is a strict-layer native primitive compiled to C/Wasm");
  },
};

export interface Handle<T> {
  readonly __triadHandle: true;
  readonly __triadElem: T;
}

export interface Pool<T> extends Disposable {
  readonly length: usize;
  readonly capacity: usize;
  insert(value: T): Handle<T> | undefined;
  get(handle: Handle<T>): T;
  set(handle: Handle<T>, value: T): void;
  remove(handle: Handle<T>): T;
  has(handle: Handle<T>): boolean;
  clear(): void;
  firstHandle(): Handle<T> | undefined;
  nextHandle(handle: Handle<T>): Handle<T> | undefined;
  dispose(): void;
}

export const Pool = {
  create<T>(_alloc: Alloc, _cap: usize): Pool<T> {
    throw new Error("Pool.create is a strict-layer native primitive compiled to C/Wasm");
  },
};

export interface ArenaBuf<T> {
  readonly length: usize;
  readonly __triadArenaBuf: true;
  readonly __triadElem: T;
}

export interface ArenaMark {
  readonly __triadArenaMark: true;
}

export interface Arena extends Disposable {
  readonly capacity: usize;
  readonly used: usize;
  readonly remaining: usize;
  alloc<T>(len: usize, init: T): ArenaBuf<T> | undefined;
  view<T>(buf: ArenaBuf<T>): Slice<T>;
  mark(): ArenaMark | undefined;
  rewind(mark: ArenaMark): void;
  reset(): void;
  dispose(): void;
}

export const Arena = {
  create(_alloc: Alloc, _bytes: usize): Arena {
    throw new Error("Arena.create is a strict-layer native primitive compiled to C/Wasm");
  },
};

/** Producer end of a lock-free SPSC ring buffer (`Ring.create<T>`). */
export interface RingTx<T> extends Disposable {
  readonly __triadRingTx?: (x: T) => T;
  readonly capacity: usize;
  push(value: T): boolean;
  dispose(): void;
}

/** Consumer end of a lock-free SPSC ring buffer (`Ring.create<T>`). */
export interface RingRx<T> extends Disposable {
  readonly __triadRingRx?: (x: T) => T;
  readonly capacity: usize;
  pop(): T | undefined;
  dispose(): void;
}

/** Owned pair returned by `Ring.create<T>(alloc, cap)`. Destructure with `const { tx, rx } = Ring.create(...)`. */
export type RingPair<T> = OwnedStruct<{
  readonly tx: RingTx<T>;
  readonly rx: RingRx<T>;
}>;

export const Ring = {
  create<T>(_alloc: Alloc, _cap: usize): RingPair<T> {
    throw new Error("Ring.create is a strict-layer native primitive compiled to C/Wasm");
  },
};

/** Opaque named C type (e.g. `CType<"SDL_Window">`) for use behind `Ptr` / `ConstPtr` / `CHandle` / `CStruct`. */
export interface CType<Name extends string> {
  readonly __triadCType: Name;
}

/** C struct layout wrapper used in `declare module "c:<pkg>:<header>"` (`export type S = CStruct<{ ... }>`). */
export type CStruct<T extends object> = T & {
  readonly __triadCStruct?: true;
};

/** Read-only raw C pointer (`const T *`). Only usable inside `"use unsafe"` functions. */
export interface ConstPtr<T> {
  readonly __triadConstPtr?: (x: T) => T;
  isNull(): boolean;
  read(): T;
  offset(count: usize): ConstPtr<T>;
  slice(len: usize): Slice<T>;
  borrow(): T;
  cast<U>(): ConstPtr<U>;
}

/** Mutable raw C pointer (`T *`). Assignable to `ConstPtr<T>`, never vice versa. Only usable inside `"use unsafe"` functions. */
export interface Ptr<T> extends ConstPtr<T> {
  readonly __triadPtr?: (x: T) => T;
  write(val: T): void;
  offset(count: usize): Ptr<T>;
  unbox(): T;
  cast<U>(): Ptr<U>;
}

export const Ptr = {
  box<T>(_alloc: Alloc, _value: T): Ptr<T> {
    throw new Error("Ptr.box is an unsafe native primitive compiled to C");
  },
  null<T>(): Ptr<T> {
    throw new Error("Ptr.null is an unsafe native primitive compiled to C");
  },
  sizeOf<T>(): usize {
    throw new Error("Ptr.sizeOf is an unsafe native primitive compiled to C");
  },
};

/** Safe owned wrapper around a raw C pointer (`Ptr<T>`). Moves without auto-free; `.get()` requires `"use unsafe"`. */
export interface CHandle<T> extends Disposable {
  readonly __triadCHandle?: (x: T) => T;
  get(): Ptr<T>;
  dispose(): void;
}

export const CHandle = {
  create<T>(_ptr: Ptr<T>): CHandle<T> {
    throw new Error("CHandle.create is an unsafe native primitive compiled to C");
  },
};

/** Stack-scoped deterministic cleanup wrapper (`using r = Resource.own(val, cleanup)` / `Resource.ownWith(val, ctx, cleanup)`). */
export interface Resource<T> extends Disposable {
  readonly __triadResource?: (x: T) => T;
  borrow(): T;
  get(): T;
  take(): T;
  [Symbol.dispose](): void;
}

function containsNativeHandleValue(v: unknown, seen = new Set<object>()): boolean {
  if (typeof v !== "object" || v === null) return false;
  if (NATIVE_HANDLE_SYMBOL in v) return true;
  if (seen.has(v)) return false;
  seen.add(v);
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      if (containsNativeHandleValue(v[i], seen)) return true;
    }
    return false;
  }
  const proto = Object.getPrototypeOf(v);
  if (proto === Object.prototype || proto === null) {
    for (const k of Object.keys(v)) {
      if (containsNativeHandleValue((v as Record<string, unknown>)[k], seen)) return true;
    }
  }
  return false;
}

function makeManagedResource<T>(val: T, runCleanup: (v: T) => void): Resource<T> {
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

export const Resource = {
  own<T>(val: T, cleanup: (v: T) => void): Resource<T> {
    return makeManagedResource(val, cleanup);
  },
  ownWith<T, C>(val: T, ctx: C, cleanup: (ctx: C, v: T) => void): Resource<T> {
    return makeManagedResource(val, (v) => cleanup(ctx, v));
  },
};

/** Wraps a module-level non-generic `"use rt"` function as a C function pointer (`Ptr<F>`). Requires `"use unsafe"`. */
export function cfn<Args extends readonly unknown[], R>(
  _fn: (...args: Args) => R,
): Ptr<(...args: Args) => R> {
  throw new Error("cfn is an unsafe native primitive compiled to C");
}

/** Calls a `declare module "c:..."` C function from an `"use rt"` + `"use unsafe"` function without an `Ffi` parameter. */
export function cCallRt<Args extends readonly unknown[], R>(
  _fn: (ffi: Ffi, ...args: Args) => R,
  ..._args: Args
): R {
  throw new Error("cCallRt is an unsafe rt native primitive compiled to C");
}

/** Owned RT audio kernel state box returned by `RtAudioKernel.init(state)`. */
export interface RtAudioBox<S> extends Disposable {
  readonly __triadRtAudioBox?: (s: S) => void;
  /** Native pointer address (`TriadRtBox*`) for external C RT callbacks (`0n` on Wasm). */
  readonly boxPtr: bigint;
  /** Native C ABI function pointer address (`void (*)(void*, float*, uint32_t, uint32_t)`) (`0n` on Wasm). */
  readonly renderCAddr: bigint;
  /** Renders `frames` audio frames into `out` (`Float32Array`, interleaved samples). Zero-fills on trap. */
  render(out: Float32Array, frames: usize): void;
  /** Idempotently frees the RT box and drops `S`. */
  free(): void;
  dispose(): void;
  [Symbol.dispose](): void;
}

/** Compiled RT audio callback primitive bound to a validated top-level safe `"use rt"` render function. */
export interface RtAudioKernel<S> {
  readonly __triadRtAudioKernel?: (s: S) => void;
  /** Unique kernel identifier within the compiled module. */
  readonly id: string;
  /** Native C ABI function pointer address (`void (*)(void*, float*, uint32_t, uint32_t)`) (`0n` on Wasm). */
  readonly renderCAddr: bigint;
  /** Moves `state` into an RT-safe box (`RtAudioBox<S>`). */
  init(state: S): RtAudioBox<S>;
  /** Renders `frames` audio frames using `box` into `out`. */
  render(box: RtAudioBox<S>, out: Float32Array, frames: usize): void;
  /** Frees `box` and drops its state `S`. */
  free(box: RtAudioBox<S>): void;
}

/** Registers a top-level non-generic safe `"use rt"` audio render function as an RT audio kernel (`E2013`). */
export function rtAudioKernel<S>(
  _render: (state: Mut<S>, out: Mut<Slice<f32>>, frames: usize) => void,
): RtAudioKernel<S>;
export function rtAudioKernel<S>(
  _render: (state: S, out: Mut<Slice<f32>>, frames: usize) => void,
): RtAudioKernel<S>;
export function rtAudioKernel<S>(
  _render:
    | ((state: Mut<S>, out: Mut<Slice<f32>>, frames: usize) => void)
    | ((state: S, out: Mut<Slice<f32>>, frames: usize) => void),
): RtAudioKernel<S> {
  trap("T006", "rtAudioKernel() requires compiled TriadScript native or Wasm backend");
}

export type Result<T, E> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "err"; readonly error: E };

export const Result = {
  ok<T>(value: T): Result<T, never> {
    return { kind: "ok", value };
  },
  err<E>(error: E): Result<never, E> {
    return { kind: "err", error };
  },
};

// shortcut: Json lives in @triad/core until @triad/std is split out in Stage 5.
export interface JsonError {
  readonly code: string;
  readonly message: string;
}

export const Json = {
  parse(s: string): Result<unknown, JsonError> {
    try {
      return Result.ok(JSON.parse(s));
    } catch (e) {
      return Result.err({
        code: e instanceof Error ? e.name : "SyntaxError",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  },
};

export function requires(cond: boolean, pos?: Pos): void {
  if (!cond) {
    trap("T004", "requires violated", pos);
  }
}

export function ensures<R>(pred: (r: R) => boolean): void;
export function ensures<R>(pred: (r: R) => boolean, value: R, pos?: Pos): void;
export function ensures<R>(pred: (r: R) => boolean, value?: R, pos?: Pos): void {
  if (arguments.length >= 2 && !pred(value as R)) {
    trap("T005", "ensures violated", pos);
  }
}

export function invariant(cond: boolean, pos?: Pos): void {
  if (!cond) {
    trap("T010", "invariant violated", pos);
  }
}

export function panic(msg: string, pos?: Pos): never {
  return trap("T006", msg, pos);
}

/** Creates an in-process deterministic `FakeSpawn` with deadlock (`T006`) detection and identical handle-move semantics. */
export function createFakeSpawn(): FakeSpawn {
  interface FakePortState {
    readonly queue: unknown[];
    readonly waiters: {
      readonly resolve: (v: unknown) => void;
      readonly reject: (e: unknown) => void;
      readonly trackIsolateSuspend: boolean;
    }[];
    closed: boolean;
    peer: FakePortState;
    pendingError: { readonly value: unknown } | undefined;
    close(): void;
  }

  const closeFakePortState = (st: FakePortState): void => {
    if (st.closed) return;
    st.closed = true;
    while (st.queue.length > 0) {
      reclaimTransferTokens(st.queue.shift());
    }
    while (st.waiters.length > 0) {
      st.waiters.shift()!.resolve(undefined);
    }
    const peer = st.peer;
    if (peer.queue.length === 0) {
      while (peer.waiters.length > 0) {
        const w = peer.waiters.shift()!;
        if (peer.pendingError) {
          const err = peer.pendingError.value;
          peer.pendingError = undefined;
          errorPorts.delete(peer);
          w.reject(err);
        } else {
          w.resolve(undefined);
        }
      }
    }
  };

  const allPorts = new Set<FakePortState>();
  const runningTasks = new Set<Promise<void>>();
  const errorPorts = new Set<FakePortState>();
  let runnableIsolates = 0;
  let pendingScheduledStarts = 0;
  let deadlockCheckScheduled = false;

  const scheduleTurn = (cb: () => void): void => {
    if (typeof hostGlobals.setImmediate === "function") {
      hostGlobals.setImmediate(cb);
    } else if (typeof hostGlobals.setTimeout === "function") {
      hostGlobals.setTimeout(cb, 0);
    } else {
      void Promise.resolve().then(cb);
    }
  };

  const checkDeadlock = (): void => {
    deadlockCheckScheduled = false;
    if (pendingScheduledStarts > 0 || runnableIsolates > 0) return;
    let hasParentWaiter = false;
    for (const p of allPorts) {
      if (p.queue.length > 0 && p.waiters.length > 0) return;
      for (const w of p.waiters) {
        if (!w.trackIsolateSuspend) hasParentWaiter = true;
      }
    }
    // Only declare deadlock when the parent itself is blocked on Port.recv() (avoid false T006 while parent awaits timers/I/O).
    if (!hasParentWaiter) return;
    const dlTrap = new Trap("T006", "FakeSpawn deadlock: all isolates are blocked waiting on Port.recv()");
    for (const p of allPorts) {
      p.closed = true;
      while (p.queue.length > 0) {
        reclaimTransferTokens(p.queue.shift());
      }
      while (p.waiters.length > 0) {
        p.waiters.shift()!.reject(dlTrap);
      }
    }
  };

  const scheduleDeadlockCheck = (): void => {
    if (deadlockCheckScheduled) return;
    deadlockCheckScheduled = true;
    scheduleTurn(checkDeadlock);
  };

  const clonePlainOrPack = (v: unknown): unknown => {
    const tl: unknown[] = [];
    const packed = packTransferMessage(v, tl);
    // Deep-copy plain JS data so sender mutations cannot observe receiver objects.
    const visiting = new Set<object>();
    const clone = (x: unknown): unknown => {
      if (x === null || x === undefined || typeof x !== "object") return x;
      if (isPackedHandleToken(x) || isPackedPortToken(x)) return x;
      if (x instanceof ArrayBuffer) return x.slice(0);
      if (typeof SharedArrayBuffer !== "undefined" && x instanceof SharedArrayBuffer) return x;
      if (ArrayBuffer.isView(x)) {
        const Ctor = (x as unknown as { constructor: new (buf: ArrayBufferLike, off?: number, len?: number) => unknown }).constructor;
        if (typeof SharedArrayBuffer !== "undefined" && x.buffer instanceof SharedArrayBuffer) {
          if (x instanceof DataView) {
            return new DataView(x.buffer, x.byteOffset, x.byteLength);
          }
          return new Ctor(x.buffer, x.byteOffset, (x as unknown as { readonly length: number }).length);
        }
        const copyBuf = x.buffer.slice(x.byteOffset, x.byteOffset + x.byteLength);
        return new Ctor(copyBuf);
      }
      if (Array.isArray(x)) {
        if (visiting.has(x)) trap("T003", "Cannot transfer cyclic object graph");
        visiting.add(x);
        try {
          return x.map(clone);
        } finally {
          visiting.delete(x);
        }
      }
      if (isPlainRecord(x)) {
        if (visiting.has(x)) trap("T003", "Cannot transfer cyclic object graph");
        visiting.add(x);
        try {
          const out: Record<string, unknown> = Object.getPrototypeOf(x) === null ? Object.create(null) : {};
          for (const k of Object.keys(x)) {
            Object.defineProperty(out, k, {
              value: clone((x as Record<string, unknown>)[k]),
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
          return out;
        } finally {
          visiting.delete(x);
        }
      }
      return x;
    };
    try {
      return clone(packed);
    } catch (err) {
      reclaimTransferTokens(packed);
      throw err;
    }
  };

  const makePortHandle = <S, R>(st: FakePortState, trackIsolateSuspend = false): Port<S, R> => {
    let movedOut = false;
    const handle: Port<S, R> = {
      send(msg: S): void {
        if (movedOut) trap("T008", "use of moved Port");
        if (st.closed) trap("T008", "send on closed Port");
        const packed = clonePlainOrPack(msg);
        const peer = st.peer;
        if (peer.closed) {
          reclaimTransferTokens(packed);
          return;
        }
        if (peer.waiters.length > 0) {
          const w = peer.waiters.shift()!;
          try {
            w.resolve(
              unpackTransferMessage(packed, undefined, (tok) =>
                makePortHandle(tok.port as FakePortState, w.trackIsolateSuspend),
              ),
            );
          } catch (err) {
            reclaimTransferTokens(packed);
            w.reject(err);
          }
        } else {
          peer.queue.push(packed);
        }
      },
      async recv(): Promise<R | undefined> {
        if (movedOut) trap("T008", "use of moved Port");
        if (st.queue.length > 0) {
          const raw = st.queue.shift();
          if (st.closed) {
            reclaimTransferTokens(raw);
            return undefined;
          }
          return unpackTransferMessage(raw, undefined, (tok) =>
            makePortHandle(tok.port as FakePortState, trackIsolateSuspend),
          ) as R;
        }
        if (st.pendingError) {
          const err = st.pendingError.value;
          st.pendingError = undefined;
          errorPorts.delete(st);
          throw err;
        }
        if (st.peer.closed || st.closed) return undefined;
        if (trackIsolateSuspend) runnableIsolates--;
        try {
          return await new Promise<R | undefined>((resolve, reject) => {
            st.waiters.push({
              resolve: resolve as (v: unknown) => void,
              reject,
              trackIsolateSuspend,
            });
            scheduleDeadlockCheck();
          });
        } finally {
          if (trackIsolateSuspend) runnableIsolates++;
        }
      },
      close(): void {
        if (movedOut) return;
        closeFakePortState(st);
      },
      dispose(): void {
        this.close();
      },
      [Symbol.dispose](): void {
        this.close();
      },
    };
    Object.defineProperty(handle, PACK_PORT_SYMBOL, {
      value: (_transferList: unknown[]): PackedPortToken => {
        if (movedOut) trap("T008", "use of moved Port");
        if (st.closed) trap("T008", "cannot transfer closed Port");
        movedOut = true;
        return { __triadPackedPort: true, port: st };
      },
      enumerable: false,
    });
    return handle;
  };

  const makePair = <S, R>(): { readonly parent: Port<S, R>; readonly child: Port<R, S>; readonly parentSt: FakePortState; readonly childSt: FakePortState } => {
    const parentSt = {
      queue: [],
      waiters: [],
      closed: false,
      pendingError: undefined,
      close() { closeFakePortState(parentSt); },
    } as unknown as FakePortState;
    const childSt = {
      queue: [],
      waiters: [],
      closed: false,
      pendingError: undefined,
      close() { closeFakePortState(childSt); },
    } as unknown as FakePortState;
    parentSt.peer = childSt;
    childSt.peer = parentSt;
    allPorts.add(parentSt);
    allPorts.add(childSt);
    return {
      parent: makePortHandle<S, R>(parentSt, false),
      child: makePortHandle<R, S>(childSt, true),
      parentSt,
      childSt,
    };
  };

  const spawnEntry = <S, R, Args extends readonly unknown[]>(
    runEntry: (child: Port<R, S>, unpackedArgs: Args) => Promise<void> | void,
    args: Args,
  ): Port<S, R> => {
    // Pack all args in a single call so partial failure on arg[i] reclaims earlier packed rings/ports.
    const packedArgs = clonePlainOrPack(args) as unknown[];
    const { parent, child, parentSt, childSt } = makePair<S, R>();
    pendingScheduledStarts++;
    const task = new Promise<void>((resolveTask) => {
      void Promise.resolve().then(async () => {
        pendingScheduledStarts--;
        runnableIsolates++;
        try {
          // Unpack all args in a single call so partial failure disposes earlier unpacked handles and reclaims remaining tokens.
          const unpackedArgs = unpackTransferMessage(packedArgs, undefined, (tok) =>
            makePortHandle(tok.port as FakePortState, true),
          ) as Args;
          await runEntry(child, unpackedArgs);
        } catch (err) {
          const t = asTrap(err);
          const storedErr = t ?? err;
          if (parentSt.waiters.length > 0) {
            while (parentSt.waiters.length > 0) {
              parentSt.waiters.shift()!.reject(storedErr);
            }
          } else {
            parentSt.pendingError = { value: storedErr };
            errorPorts.add(parentSt);
          }
        } finally {
          runnableIsolates--;
          childSt.closed = true;
          while (childSt.queue.length > 0) {
            reclaimTransferTokens(childSt.queue.shift());
          }
          if (parentSt.queue.length === 0) {
            while (parentSt.waiters.length > 0) {
              const w = parentSt.waiters.shift()!;
              if (parentSt.pendingError) {
                const e = parentSt.pendingError.value;
                parentSt.pendingError = undefined;
                errorPorts.delete(parentSt);
                w.reject(e);
              } else {
                w.resolve(undefined);
              }
            }
          }
          scheduleDeadlockCheck();
          resolveTask();
        }
      });
    });
    runningTasks.add(task);
    void task.finally(() => {
      runningTasks.delete(task);
    });
    return parent;
  };

  return {
    __triadCapability: true,
    __triadSpawn: true,
    isolate<S, R, Args extends readonly unknown[]>(
      entry: (port: Port<R, S>, ...args: Args) => Promise<void> | void,
      ...args: Args
    ): Port<S, R> {
      return spawnEntry((child, unpackedArgs) => entry(child, ...unpackedArgs), args);
    },
    isolateWithAlloc<S, R, Args extends readonly unknown[]>(
      _alloc: Alloc,
      entry: (port: Port<R, S>, alloc: Alloc, ...args: Args) => Promise<void> | void,
      ...args: Args
    ): Port<S, R> {
      return spawnEntry(
        (child, unpackedArgs) => entry(child, createHostAlloc(), ...unpackedArgs),
        args,
      );
    },
    async stop(): Promise<void> {
      for (const p of allPorts) {
        p.closed = true;
        while (p.queue.length > 0) {
          reclaimTransferTokens(p.queue.shift());
        }
        while (p.waiters.length > 0) {
          p.waiters.shift()!.resolve(undefined);
        }
      }
      await Promise.all([...runningTasks]);
      allPorts.clear();
      if (errorPorts.size > 0) {
        let firstErr: { value: unknown } | undefined;
        for (const p of errorPorts) {
          if (p.pendingError) {
            if (!firstErr) firstErr = p.pendingError;
            p.pendingError = undefined;
          }
        }
        errorPorts.clear();
        if (firstErr) throw firstErr.value;
      }
    },
  };
}
