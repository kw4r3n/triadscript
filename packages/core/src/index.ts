// Minimal @triad/core types and runtime helpers for TriadScript v0.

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
}

/** Deterministic in-process test double for `Spawn` with deadlock (`T006`) detection. */
export interface FakeSpawn extends Spawn {
  stop(): Promise<void>;
}

export function createHostAlloc(): Alloc {
  return { __triadCapability: true, __triadAlloc: true };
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

export interface Pos {
  readonly file: string;
  readonly line: number;
  readonly col: number;
}

export type TrapCode =
  | "T001"
  | "T002"
  | "T003"
  | "T004"
  | "T005"
  | "T006"
  | "T007"
  | "T008"
  | "T009"
  | "T010"
  | "T011"
  | "T012"
  | "T013"
  | "T014"
  | "T015";

export class Trap extends Error {
  readonly code: TrapCode;
  readonly pos?: Pos;
  constructor(code: TrapCode, message: string, pos?: Pos) {
    super(message.startsWith(`${code}: `) ? message : `${code}: ${message}`);
    this.code = code;
    if (pos) this.pos = pos;
    this.name = "Trap";
  }
}

export function trap(code: TrapCode, message: string, pos?: Pos): never {
  throw new Trap(code, message, pos);
}

interface HostGlobals {
  readonly process?: {
    on?(event: string, listener: (reason: unknown) => void): void;
    off?(event: string, listener: (reason: unknown) => void): void;
  };
  readonly setImmediate?: (cb: () => void) => unknown;
  readonly setTimeout?: (cb: () => void, ms: number) => unknown;
  readonly addEventListener?: (
    event: string,
    listener: (ev: { preventDefault?(): void; readonly reason?: unknown }) => void,
  ) => void;
  readonly removeEventListener?: (
    event: string,
    listener: (ev: { preventDefault?(): void; readonly reason?: unknown }) => void,
  ) => void;
}

const hostGlobals = globalThis as unknown as HostGlobals;

function isStackOverflowError(e: unknown): e is RangeError {
  return e instanceof RangeError && /call stack|stack size|recursion/i.test(e.message);
}

function isSuppressedErrorLike(
  e: unknown,
): e is Error & { readonly error: unknown; readonly suppressed: unknown } {
  if (typeof SuppressedError === "function" && e instanceof SuppressedError) return true;
  return e instanceof Error && e.name === "SuppressedError" && "error" in e && "suppressed" in e;
}

function asTrapInner(e: unknown, seen: Set<unknown>): Trap | undefined {
  if (e instanceof Trap) return e;
  if (isStackOverflowError(e)) return new Trap("T006", e.message);
  if (isSuppressedErrorLike(e)) {
    if (seen.has(e)) return undefined;
    seen.add(e);
    const first = asTrapInner(e.suppressed, seen);
    const second = asTrapInner(e.error, seen);
    // Preserve non-Trap errors if mixed; otherwise prioritize the first trap (`suppressed`).
    if (first !== undefined && second !== undefined) return first;
    return undefined;
  }
  return undefined;
}

/** Returns true for a Trap, JS call-stack exhaustion RangeError, or Trap-only SuppressedError. */
export function isTrap(e: unknown): boolean {
  return asTrap(e) !== undefined;
}

/** Normalizes a Trap, JS call-stack exhaustion RangeError (T006), or Trap-only SuppressedError into a Trap; returns undefined otherwise. */
export function asTrap(e: unknown): Trap | undefined {
  if (e instanceof Trap) return e;
  if (isStackOverflowError(e)) return new Trap("T006", e.message);
  if (isSuppressedErrorLike(e)) return asTrapInner(e, new Set());
  return undefined;
}

const rejectionSinks: unknown[][] = [];
const onNodeRejection = (reason: unknown): void => {
  rejectionSinks[rejectionSinks.length - 1]?.push(reason);
};
const onBrowserRejection = (ev: { preventDefault?(): void; readonly reason?: unknown }): void => {
  ev.preventDefault?.();
  onNodeRejection(ev.reason);
};

async function captureRun(
  f: () => unknown,
): Promise<{ readonly thrown?: { readonly value: unknown }; readonly rejected: unknown[] }> {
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
  rejectionSinks.push(sink);
  let thrown: { readonly value: unknown } | undefined;
  try {
    try {
      await f();
    } catch (err) {
      thrown = { value: err };
    }
    await new Promise<void>((r) => {
      if (typeof hostGlobals.setImmediate === "function") {
        hostGlobals.setImmediate(r);
      } else if (typeof hostGlobals.setTimeout === "function") {
        hostGlobals.setTimeout(r, 0);
      } else {
        r();
      }
    });
    return thrown !== undefined ? { thrown, rejected: sink } : { rejected: sink };
  } finally {
    const idx = rejectionSinks.lastIndexOf(sink);
    if (idx >= 0) rejectionSinks.splice(idx, 1);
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
export async function capturing(f: () => unknown): Promise<unknown[]> {
  const { thrown, rejected } = await captureRun(f);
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

export interface TestResult {
  readonly file?: string;
  readonly name: string;
  readonly ok: boolean;
  readonly failure?: string;
  readonly trap?: { readonly code: TrapCode; readonly pos?: Pos };
  readonly pos?: Pos;
  readonly detail?: Record<string, unknown>;
}

export class TestFailure extends Error {
  readonly pos?: Pos;
  readonly detail?: Record<string, unknown>;
  constructor(msg: string, pos?: Pos, detail?: Record<string, unknown>) {
    super(msg);
    this.name = "TestFailure";
    if (pos !== undefined) this.pos = pos;
    if (detail !== undefined) this.detail = detail;
  }
}

/** Realm-global symbol attached to opaque native handles (Vec, Slice, Pool, Arena, OwnedStruct, CHandle, RingTx, RingRx) so `deepEq` compares by identity (`===`). */
export const NATIVE_HANDLE_SYMBOL: symbol = Symbol.for("triad.nativeHandle");

/** Realm-global symbols for native handle transfer, consuming OwnedStruct destructuring, and static isolate registration. */
export const CONSUME_OWNED_STRUCT_SYMBOL: symbol = Symbol.for("triad.consumeOwnedStruct");
export const OWNS_HANDLE_SYMBOL: symbol = Symbol.for("triad.ownsHandle");
export const PACK_HANDLE_SYMBOL: symbol = Symbol.for("triad.packHandle");
export const UNPACK_HANDLE_SYMBOL: symbol = Symbol.for("triad.unpackHandle");
export const RECLAIM_RING_TOKEN_SYMBOL: symbol = Symbol.for("triad.reclaimRingToken");
export const RT_KERNEL_SYMBOL: symbol = Symbol.for("triad.rtKernel");
export const ISOLATE_ENTRY_SYMBOL: symbol = Symbol.for("triad.isolateEntry");

export interface IsolateEntryMeta {
  readonly id: string;
  readonly moduleUrl: string;
  readonly exportName: string;
}

export interface TransferNativeInstance {
  readonly [OWNS_HANDLE_SYMBOL]?: (handle: unknown) => boolean;
  readonly [PACK_HANDLE_SYMBOL]?: (handle: unknown, transferList: unknown[]) => unknown;
  readonly [UNPACK_HANDLE_SYMBOL]?: (token: unknown) => unknown;
  readonly [RECLAIM_RING_TOKEN_SYMBOL]?: (token: unknown) => void;
  readonly [key: symbol]: unknown;
}

interface GlobalTransferState {
  readonly isolateById: Map<string, (...args: unknown[]) => unknown>;
  activeNative?: TransferNativeInstance;
  readonly nativeInstances: Set<TransferNativeInstance>;
}

const GLOBAL_TRANSFER_KEY = Symbol.for("triad.globalTransferState");
function getGlobalTransferState(): GlobalTransferState {
  const g = globalThis as unknown as Record<symbol, GlobalTransferState | undefined>;
  let st = g[GLOBAL_TRANSFER_KEY];
  if (!st) {
    st = { isolateById: new Map(), nativeInstances: new Set() };
    g[GLOBAL_TRANSFER_KEY] = st;
  }
  return st;
}

/** Registers a static top-level managed isolate entry function for `Spawn.isolate`. */
export function registerIsolateEntry<F extends (...args: never[]) => unknown>(
  id: string,
  fn: F,
  moduleUrl: string,
  exportName: string,
): F {
  getGlobalTransferState().isolateById.set(id, fn as unknown as (...args: unknown[]) => unknown);
  if (!(ISOLATE_ENTRY_SYMBOL in fn)) {
    Object.defineProperty(fn, ISOLATE_ENTRY_SYMBOL, {
      value: { id, moduleUrl, exportName } satisfies IsolateEntryMeta,
      enumerable: false,
      configurable: true,
    });
  }
  return fn;
}

export function getIsolateEntryById(id: string): ((...args: unknown[]) => unknown) | undefined {
  return getGlobalTransferState().isolateById.get(id);
}

export function getIsolateEntryMeta(fn: unknown): IsolateEntryMeta | undefined {
  if (typeof fn !== "function") return undefined;
  return (fn as unknown as Record<symbol, IsolateEntryMeta | undefined>)[ISOLATE_ENTRY_SYMBOL];
}

export function registerActiveNativeInstance(inst: TransferNativeInstance): void {
  const st = getGlobalTransferState();
  st.activeNative = inst;
  st.nativeInstances.add(inst);
}

export function unregisterActiveNativeInstance(inst: TransferNativeInstance | undefined): void {
  if (!inst) return;
  const st = getGlobalTransferState();
  st.nativeInstances.delete(inst);
  if (st.activeNative === inst) {
    let last: TransferNativeInstance | undefined;
    for (const rem of st.nativeInstances) last = rem;
    if (last !== undefined) st.activeNative = last;
    else delete st.activeNative;
  }
}

export function getActiveNativeInstance(): TransferNativeInstance | undefined {
  return getGlobalTransferState().activeNative;
}

interface PackedHandleToken {
  readonly __triadPackedHandle: true;
  readonly kind: string;
  readonly [k: string]: unknown;
}

interface PackedPortToken {
  readonly __triadPackedPort: true;
  readonly port: unknown;
  readonly trapId?: number;
}

const PACK_PORT_SYMBOL = Symbol.for("triad.packPort");
const packedTokenOrigin = new WeakMap<object, TransferNativeInstance>();

function recordPackedTokenOrigin(tok: unknown, owner: TransferNativeInstance): void {
  if (tok && typeof tok === "object") {
    packedTokenOrigin.set(tok, owner);
  }
}

function isPackedHandleToken(v: unknown): v is PackedHandleToken {
  return typeof v === "object" && v !== null && (v as { readonly __triadPackedHandle?: unknown }).__triadPackedHandle === true;
}

function isPackedPortToken(v: unknown): v is PackedPortToken {
  return typeof v === "object" && v !== null && (v as { readonly __triadPackedPort?: unknown }).__triadPackedPort === true;
}

function isPlainRecord(v: object): boolean {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function packNativeHandleWithRegistry(
  val: object,
  transferList: unknown[],
  preferred?: TransferNativeInstance,
): unknown {
  if (
    preferred &&
    typeof preferred[PACK_HANDLE_SYMBOL] === "function" &&
    (typeof preferred[OWNS_HANDLE_SYMBOL] !== "function" || preferred[OWNS_HANDLE_SYMBOL]!(val) === true)
  ) {
    const tok = preferred[PACK_HANDLE_SYMBOL]!(val, transferList);
    recordPackedTokenOrigin(tok, preferred);
    return tok;
  }
  const st = getGlobalTransferState();
  const candidates: TransferNativeInstance[] = [];
  if (st.activeNative) candidates.push(st.activeNative);
  for (const inst of st.nativeInstances) {
    if (inst !== st.activeNative) candidates.push(inst);
  }
  // Pass 1: route directly to the instance that owns `val` via OWNS_HANDLE_SYMBOL.
  for (const inst of candidates) {
    if (inst === preferred) continue;
    if (
      typeof inst[OWNS_HANDLE_SYMBOL] === "function" &&
      inst[OWNS_HANDLE_SYMBOL]!(val) === true &&
      typeof inst[PACK_HANDLE_SYMBOL] === "function"
    ) {
      const tok = inst[PACK_HANDLE_SYMBOL]!(val, transferList);
      recordPackedTokenOrigin(tok, inst);
      return tok;
    }
  }
  // Pass 2: fallback for lightweight/mock TransferNativeInstance objects without OWNS_HANDLE_SYMBOL.
  let lastErr: unknown = undefined;
  let hasErr = false;
  for (const inst of candidates) {
    if (typeof inst[OWNS_HANDLE_SYMBOL] === "function") continue;
    if (typeof inst[PACK_HANDLE_SYMBOL] !== "function") continue;
    try {
      const tok = inst[PACK_HANDLE_SYMBOL]!(val, transferList);
      recordPackedTokenOrigin(tok, inst);
      return tok;
    } catch (err) {
      lastErr = err;
      hasErr = true;
    }
  }
  if (hasErr) throw lastErr;
  // If no registered instance owned `val` (e.g., foreign/unregistered handle), delegate to `preferred` for canonical T008/T003 error.
  if (preferred && typeof preferred[PACK_HANDLE_SYMBOL] === "function") {
    const tok = preferred[PACK_HANDLE_SYMBOL]!(val, transferList);
    recordPackedTokenOrigin(tok, preferred);
    return tok;
  }
  trap("T003", "Cannot transfer native handle without an active Triad native instance");
}

/** Recursively packs a `Send` message graph, moving native handles into transferable tokens. */
export function packTransferMessage(
  value: unknown,
  transferList: unknown[],
  inst?: TransferNativeInstance,
): unknown {
  const packed: unknown[] = [];
  const visiting = new Set<object>();
  const walk = (v: unknown): unknown => {
    if (v === null || v === undefined || typeof v !== "object") {
      return v;
    }
    if (NATIVE_HANDLE_SYMBOL in v) {
      const tok = packNativeHandleWithRegistry(v, transferList, inst);
      packed.push(tok);
      return tok;
    }
    if (PACK_PORT_SYMBOL in v) {
      const fn = (v as Record<symbol, (tl: unknown[]) => unknown>)[PACK_PORT_SYMBOL]!;
      const tok = fn(transferList);
      packed.push(tok);
      return tok;
    }
    if (Array.isArray(v)) {
      if (visiting.has(v)) trap("T003", "Cannot transfer cyclic object graph");
      visiting.add(v);
      try {
        return v.map(walk);
      } finally {
        visiting.delete(v);
      }
    }
    if (
      v instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer !== "undefined" && v instanceof SharedArrayBuffer) ||
      ArrayBuffer.isView(v)
    ) {
      return v;
    }
    if (isPlainRecord(v)) {
      if (visiting.has(v)) trap("T003", "Cannot transfer cyclic object graph");
      visiting.add(v);
      try {
        const out: Record<string, unknown> = Object.getPrototypeOf(v) === null ? Object.create(null) : {};
        for (const k of Object.keys(v)) {
          Object.defineProperty(out, k, {
            value: walk((v as Record<string, unknown>)[k]),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        return out;
      } finally {
        visiting.delete(v);
      }
    }
    return v;
  };
  try {
    return walk(value);
  } catch (err) {
    for (const tok of packed) {
      reclaimTransferTokens(tok, inst);
    }
    throw err;
  }
}

const consumedTransferTokens = new WeakSet<object>();

function disposeUnpackedResource(res: unknown): void {
  if (!res || typeof res !== "object") return;
  const r = res as { dispose?: () => void; close?: () => void };
  if (typeof r.dispose === "function") {
    try {
      r.dispose();
    } catch {
      // Ignore already-disposed handle
    }
  } else if (typeof r.close === "function") {
    try {
      r.close();
    } catch {
      // Ignore already-closed port
    }
  }
}

function disposeUnpackedGraph(value: unknown): void {
  const seen = new Set<object>();
  const walk = (v: unknown): void => {
    if (v === null || v === undefined || typeof v !== "object") return;
    if (seen.has(v)) return;
    seen.add(v);
    if (NATIVE_HANDLE_SYMBOL in v || PACK_PORT_SYMBOL in v) {
      disposeUnpackedResource(v);
      return;
    }
    if (Array.isArray(v)) {
      for (const el of v) walk(el);
      return;
    }
    if (isPlainRecord(v)) {
      for (const k of Object.keys(v)) walk((v as Record<string, unknown>)[k]);
    }
  };
  walk(value);
}

/** Recursively unpacks a transferred message graph on the receiving isolate's native instance. */
export function unpackTransferMessage(
  value: unknown,
  inst?: TransferNativeInstance,
  unpackPort?: (token: PackedPortToken) => Port<unknown, unknown>,
): unknown {
  const fallbackTarget = inst ?? getActiveNativeInstance();
  const unpackedResources: unknown[] = [];
  const visiting = new Set<object>();
  const walk = (v: unknown): unknown => {
    if (v === null || v === undefined || typeof v !== "object") return v;
    if (isPackedHandleToken(v)) {
      const target = inst ?? packedTokenOrigin.get(v) ?? fallbackTarget;
      if (!target || typeof target[UNPACK_HANDLE_SYMBOL] !== "function") {
        trap("T003", "Cannot unpack native handle without an active Triad native instance");
      }
      const handle = target[UNPACK_HANDLE_SYMBOL]!(v);
      consumedTransferTokens.add(v);
      unpackedResources.push(handle);
      return handle;
    }
    if (isPackedPortToken(v)) {
      if (unpackPort) {
        const port = unpackPort(v);
        consumedTransferTokens.add(v);
        unpackedResources.push(port);
        return port;
      }
      trap("T003", "Cannot unpack transferred Port in this runtime");
    }
    if (Array.isArray(v)) {
      if (visiting.has(v)) trap("T003", "Cannot unpack cyclic transfer message");
      visiting.add(v);
      try {
        return v.map(walk);
      } finally {
        visiting.delete(v);
      }
    }
    if (
      v instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer !== "undefined" && v instanceof SharedArrayBuffer) ||
      ArrayBuffer.isView(v)
    ) {
      return v;
    }
    if (isPlainRecord(v)) {
      if (visiting.has(v)) trap("T003", "Cannot unpack cyclic transfer message");
      visiting.add(v);
      try {
        const out: Record<string, unknown> = Object.getPrototypeOf(v) === null ? Object.create(null) : {};
        for (const k of Object.keys(v)) {
          Object.defineProperty(out, k, {
            value: walk((v as Record<string, unknown>)[k]),
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        return out;
      } finally {
        visiting.delete(v);
      }
    }
    return v;
  };
  try {
    return walk(value);
  } catch (err) {
    for (let i = unpackedResources.length - 1; i >= 0; i--) {
      disposeUnpackedResource(unpackedResources[i]);
    }
    reclaimTransferTokens(value, inst);
    throw err;
  }
}

/** Reclaims any unread native Ring tokens or MessagePorts inside a dropped/closed `Port` queue so 0 leaks occur. */
export function reclaimTransferTokens(
  value: unknown,
  inst?: TransferNativeInstance,
  opts?: { readonly cRingsOnly?: boolean },
): void {
  const cRingsOnly = Boolean(opts?.cRingsOnly);
  const fallbackTarget = inst ?? getActiveNativeInstance();
  const seen = new Set<object>();
  const walk = (v: unknown, inheritedInst?: TransferNativeInstance): void => {
    if (v === null || v === undefined || typeof v !== "object") return;
    if (seen.has(v)) return;
    seen.add(v);
    if (isPackedHandleToken(v)) {
      if (consumedTransferTokens.has(v)) return;
      const target = inheritedInst ?? inst ?? packedTokenOrigin.get(v) ?? fallbackTarget;
      if (v.kind === "ringTx" || v.kind === "ringRx") {
        const tokRec = v as {
          readonly backend?: unknown;
          readonly port?: { close?: () => void };
          readonly mode?: unknown;
          readonly sab?: unknown;
          __triadRingConsumed?: boolean;
        };
        if (tokRec.__triadRingConsumed === true) return;
        if (tokRec.backend === "c" || (tokRec.backend !== "wasm" && target && typeof target[RECLAIM_RING_TOKEN_SYMBOL] === "function")) {
          if (target && typeof target[RECLAIM_RING_TOKEN_SYMBOL] === "function") {
            consumedTransferTokens.add(v);
            target[RECLAIM_RING_TOKEN_SYMBOL]!(v);
            tokRec.__triadRingConsumed = true;
          }
          return;
        }
        if (cRingsOnly) return;
        consumedTransferTokens.add(v);
        if (
          tokRec.mode === "sab" &&
          typeof SharedArrayBuffer !== "undefined" &&
          tokRec.sab instanceof SharedArrayBuffer
        ) {
          Atomics.sub(new Int32Array(tokRec.sab, 0, 40), 32, 1);
        } else if (tokRec.port && typeof tokRec.port.close === "function") {
          try {
            tokRec.port.close();
          } catch {
            // Ignore already-closed port
          }
        }
        tokRec.__triadRingConsumed = true;
      } else if (v.kind === "ownedStruct" && typeof v.children === "object" && v.children !== null) {
        if (!cRingsOnly) consumedTransferTokens.add(v);
        for (const child of Object.values(v.children as Record<string, unknown>)) {
          walk(child, target);
        }
      }
      return;
    }
    if (isPackedPortToken(v)) {
      if (cRingsOnly || consumedTransferTokens.has(v)) return;
      consumedTransferTokens.add(v);
      const p = v.port as { close?: () => void } | undefined;
      try {
        p?.close?.();
      } catch {
        // Ignore already-closed port
      }
      return;
    }
    if (Array.isArray(v)) {
      for (const el of v) walk(el, inheritedInst);
      return;
    }
    if (isPlainRecord(v)) {
      for (const k of Object.keys(v)) walk((v as Record<string, unknown>)[k], inheritedInst);
    }
  };
  walk(value, inst);
}

export interface MessagePortLike {
  postMessage(value: unknown, transferList?: unknown[]): void;
  close(): void;
  start?(): void;
  on?(event: string, listener: (msg: unknown) => void): void;
  off?(event: string, listener: (msg: unknown) => void): void;
  addEventListener?(event: string, listener: (ev: { readonly data: unknown }) => void): void;
  removeEventListener?(event: string, listener: (ev: { readonly data: unknown }) => void): void;
}

export interface SerializedTrapPayload {
  readonly code: TrapCode;
  readonly message: string;
  readonly pos?: Pos;
}

interface PortWireEnvelope {
  readonly __triadPortMsg?: true;
  readonly __triadPortClose?: true;
  readonly payload?: unknown;
  readonly trap?: SerializedTrapPayload;
  readonly error?: { readonly name: string; readonly message: string };
}

export interface ManagedTriadPort<S, R> extends Port<S, R> {
  closeWithTrap(t: Trap): void;
  closeWithError(err: unknown): void;
  notifyPeerTrap(t: Trap): void;
  notifyPeerError(err: unknown): void;
  notifyPeerExited(): void;
}

/** Wraps a Node `worker_threads.MessagePort` or Web `MessagePort` as a TriadScript `Port<S, R>` with handle transfer & trap propagation. */
export function createMessagePortTriadPort<S, R>(
  rawPort: MessagePortLike,
  opts?: {
    readonly getInst?: () => TransferNativeInstance | undefined;
    readonly checkTrapBus?: () => void;
    readonly onExternalTrap?: (t: Trap) => void;
    readonly onErrorDelivered?: (err: unknown) => void;
    readonly trapId?: number;
    readonly onTrapIdDelivered?: (trapId: number) => void;
  },
): ManagedTriadPort<S, R> {
  const queue: unknown[] = [];
  const waiters: { resolve: (v: R | undefined) => void; reject: (e: unknown) => void }[] = [];
  let localClosed = false;
  let peerClosed = false;
  let pendingError: unknown = undefined;
  let hasPendingError = false;
  let movedOut = false;

  const getInst = (): TransferNativeInstance | undefined =>
    opts?.getInst ? opts.getInst() : getActiveNativeInstance();

  const notifyErrorDelivered = (err: unknown): void => {
    opts?.onErrorDelivered?.(err);
    if (opts?.trapId !== undefined) opts?.onTrapIdDelivered?.(opts.trapId);
  };

  const failWaiters = (err: unknown): void => {
    if (waiters.length > 0) {
      notifyErrorDelivered(err);
      while (waiters.length > 0) {
        waiters.shift()!.reject(err);
      }
      return;
    }
    if (!hasPendingError) {
      hasPendingError = true;
      pendingError = err;
    }
  };

  const finishWaiters = (): void => {
    while (waiters.length > 0) {
      const w = waiters.shift()!;
      if (hasPendingError) {
        w.reject(pendingError);
      } else {
        w.resolve(undefined);
      }
    }
  };

  const makeForwardedPort = (tok: PackedPortToken): ManagedTriadPort<unknown, unknown> =>
    createMessagePortTriadPort(tok.port as MessagePortLike, {
      ...(opts?.getInst ? { getInst: opts.getInst } : {}),
      ...(opts?.checkTrapBus ? { checkTrapBus: opts.checkTrapBus } : {}),
      ...(opts?.onTrapIdDelivered ? { onTrapIdDelivered: opts.onTrapIdDelivered } : {}),
      ...(tok.trapId !== undefined ? { trapId: tok.trapId } : {}),
    });

  const onMessage = (raw: unknown): void => {
    const env = raw as PortWireEnvelope | null | undefined;
    if (!env || typeof env !== "object") return;
    if (env.__triadPortClose) {
      peerClosed = true;
      if (env.trap) {
        const t = new Trap(env.trap.code, env.trap.message, env.trap.pos);
        opts?.onExternalTrap?.(t);
        failWaiters(t);
      } else if (env.error) {
        const e = new Error(env.error.message);
        e.name = env.error.name;
        failWaiters(e);
      } else if (queue.length === 0) {
        finishWaiters();
      }
      return;
    }
    if (env.__triadPortMsg) {
      if (localClosed || movedOut) {
        reclaimTransferTokens(env.payload, getInst());
        return;
      }
      if (waiters.length > 0) {
        const w = waiters.shift()!;
        try {
          opts?.checkTrapBus?.();
          const unpacked = unpackTransferMessage(env.payload, getInst(), makeForwardedPort) as R;
          w.resolve(unpacked);
        } catch (err) {
          reclaimTransferTokens(env.payload, getInst());
          w.reject(err);
        }
      } else {
        queue.push(env.payload);
      }
    }
  };

  let detachListener: (() => void) | undefined;
  if (typeof rawPort.on === "function") {
    rawPort.on("message", onMessage);
    detachListener = () => rawPort.off?.("message", onMessage);
  } else if (typeof rawPort.addEventListener === "function") {
    const webHandler = (ev: { readonly data: unknown }): void => onMessage(ev.data);
    rawPort.addEventListener("message", webHandler);
    rawPort.start?.();
    detachListener = () => rawPort.removeEventListener?.("message", webHandler);
  }

  const drainUnread = (): void => {
    const inst = getInst();
    while (queue.length > 0) {
      reclaimTransferTokens(queue.shift(), inst);
    }
  };

  const closeWithEnvelope = (env: PortWireEnvelope): void => {
    if (localClosed || movedOut) return;
    localClosed = true;
    drainUnread();
    try {
      rawPort.postMessage(env);
    } catch {
      // Peer already closed
    }
    detachListener?.();
    try {
      rawPort.close();
    } catch {
      // Ignore already-closed port
    }
    finishWaiters();
  };

  const portObj: ManagedTriadPort<S, R> = {
    send(msg: S): void {
      if (movedOut) trap("T008", "use of moved Port");
      if (localClosed) trap("T008", "send on closed Port");
      opts?.checkTrapBus?.();
      const transferList: unknown[] = [];
      const packed = packTransferMessage(msg, transferList, getInst());
      try {
        rawPort.postMessage({ __triadPortMsg: true, payload: packed } satisfies PortWireEnvelope, transferList);
      } catch (err) {
        reclaimTransferTokens(packed, getInst());
        throw err;
      }
    },
    async recv(): Promise<R | undefined> {
      if (movedOut) trap("T008", "use of moved Port");
      opts?.checkTrapBus?.();
      if (queue.length > 0) {
        const raw = queue.shift();
        if (localClosed) {
          reclaimTransferTokens(raw, getInst());
          return undefined;
        }
        try {
          opts?.checkTrapBus?.();
        } catch (err) {
          reclaimTransferTokens(raw, getInst());
          throw err;
        }
        const unpacked = unpackTransferMessage(raw, getInst(), makeForwardedPort) as R;
        try {
          opts?.checkTrapBus?.();
        } catch (err) {
          disposeUnpackedGraph(unpacked);
          throw err;
        }
        return unpacked;
      }
      if (hasPendingError) {
        const err = pendingError;
        hasPendingError = false;
        pendingError = undefined;
        notifyErrorDelivered(err);
        throw err;
      }
      if (peerClosed || localClosed) {
        opts?.checkTrapBus?.();
        return undefined;
      }
      const val = await new Promise<R | undefined>((resolve, reject) => {
        waiters.push({ resolve, reject });
      });
      try {
        opts?.checkTrapBus?.();
      } catch (err) {
        disposeUnpackedGraph(val);
        throw err;
      }
      return val;
    },
    close(): void {
      closeWithEnvelope({ __triadPortClose: true });
    },
    dispose(): void {
      this.close();
    },
    [Symbol.dispose](): void {
      this.close();
    },
    closeWithTrap(t: Trap): void {
      closeWithEnvelope({
        __triadPortClose: true,
        trap: { code: t.code, message: t.message, ...(t.pos ? { pos: t.pos } : {}) },
      });
    },
    closeWithError(err: unknown): void {
      const e = err instanceof Error ? err : new Error(String(err));
      closeWithEnvelope({ __triadPortClose: true, error: { name: e.name, message: e.message } });
    },
    notifyPeerTrap(t: Trap): void {
      peerClosed = true;
      failWaiters(t);
    },
    notifyPeerError(err: unknown): void {
      peerClosed = true;
      failWaiters(err);
    },
    notifyPeerExited(): void {
      peerClosed = true;
      if (queue.length === 0) finishWaiters();
    },
  };

  Object.defineProperty(portObj, PACK_PORT_SYMBOL, {
    value(transferList: unknown[]): PackedPortToken {
      if (movedOut || localClosed) trap("T008", "cannot transfer closed or moved Port");
      if (queue.length > 0 || waiters.length > 0) {
        trap("T008", "cannot transfer Port with pending unread messages or active recv()");
      }
      transferList.push(rawPort);
      movedOut = true;
      detachListener?.();
      return {
        __triadPackedPort: true,
        port: rawPort,
        ...(opts?.trapId !== undefined ? { trapId: opts.trapId } : {}),
      };
    },
    enumerable: false,
  });

  return portObj;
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
          w.reject(err);
        } else {
          w.resolve(undefined);
        }
      }
    }
  };

  const allPorts = new Set<FakePortState>();
  const runningTasks = new Set<Promise<void>>();
  let runnableIsolates = 0;
  let pendingScheduledStarts = 0;
  let deadlockCheckScheduled = false;
  let pendingTrap: Trap | undefined;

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
    let hasBlockedWaiter = false;
    for (const p of allPorts) {
      if (p.queue.length > 0 && p.waiters.length > 0) return;
      if (p.waiters.length > 0) hasBlockedWaiter = true;
    }
    if (!hasBlockedWaiter) return;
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
    return clone(packed);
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
          if (pendingTrap === err) pendingTrap = undefined;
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

  return {
    __triadCapability: true,
    __triadSpawn: true,
    isolate<S, R, Args extends readonly unknown[]>(
      entry: (port: Port<R, S>, ...args: Args) => Promise<void> | void,
      ...args: Args
    ): Port<S, R> {
      const packedArgs = args.map((a) => clonePlainOrPack(a));
      const { parent, child, parentSt, childSt } = makePair<S, R>();
      pendingScheduledStarts++;
      const task = new Promise<void>((resolveTask) => {
        void Promise.resolve().then(async () => {
          pendingScheduledStarts--;
          runnableIsolates++;
          try {
            const unpackedArgs = packedArgs.map((a) =>
              unpackTransferMessage(a, undefined, (tok) =>
                makePortHandle(tok.port as FakePortState, true),
              ),
            ) as unknown as Args;
            await entry(child, ...unpackedArgs);
          } catch (err) {
            const t = asTrap(err);
            if (parentSt.waiters.length > 0) {
              while (parentSt.waiters.length > 0) {
                parentSt.waiters.shift()!.reject(t ?? err);
              }
            } else {
              if (t && !pendingTrap) pendingTrap = t;
              parentSt.pendingError = { value: t ?? err };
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
      if (pendingTrap) {
        const t = pendingTrap;
        pendingTrap = undefined;
        throw t;
      }
    },
  };
}

// shortcut: Map/Set compare keys/values via SameValueZero (Map.has/Set.has) without structural object-key backtracking.
function deepEqInner(a: unknown, b: unknown, seen: Map<object, Set<object>>): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number") return a !== a && b !== b;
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
  if (a instanceof Date && b instanceof Date) {
    const ta = a.getTime();
    const tb = b.getTime();
    return ta === tb || (ta !== ta && tb !== tb);
  }
  if (a instanceof RegExp && b instanceof RegExp) {
    return a.source === b.source && a.flags === b.flags;
  }
  if (a instanceof Number && b instanceof Number) {
    const va = a.valueOf();
    const vb = b.valueOf();
    return va === vb || (va !== va && vb !== vb);
  }
  if ((a instanceof Boolean && b instanceof Boolean) || (a instanceof String && b instanceof String)) {
    return a.valueOf() === b.valueOf();
  }
  if (
    (a instanceof ArrayBuffer && b instanceof ArrayBuffer) ||
    (typeof SharedArrayBuffer !== "undefined" &&
      a instanceof SharedArrayBuffer &&
      b instanceof SharedArrayBuffer)
  ) {
    const ta = new Uint8Array(a);
    const tb = new Uint8Array(b);
    if (ta.length !== tb.length) return false;
    for (let i = 0; i < ta.length; i++) {
      if (ta[i] !== tb[i]) return false;
    }
    return true;
  }
  if (a instanceof DataView && b instanceof DataView) {
    if (a.byteLength !== b.byteLength) return false;
    const ta = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    const tb = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    for (let i = 0; i < ta.length; i++) {
      if (ta[i] !== tb[i]) return false;
    }
    return true;
  }
  if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
    const ta = a as unknown as ArrayLike<number | bigint>;
    const tb = b as unknown as ArrayLike<number | bigint>;
    if (ta.length !== tb.length) return false;
    for (let i = 0; i < ta.length; i++) {
      const x = ta[i];
      const y = tb[i];
      if (x !== y && !(x !== x && y !== y)) return false;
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

function showVal(v: unknown, seen = new Set<unknown>()): string {
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  if (typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") return Object.is(v, -0) ? "-0" : String(v);
  if (typeof v === "boolean") return String(v);
  if (typeof v === "bigint") return `${v}n`;
  if (typeof v !== "object") return safeToString(v);
  if (NATIVE_HANDLE_SYMBOL in v) return safeToString(v);
  if (seen.has(v)) return "[Circular]";
  seen.add(v);
  try {
    if (Array.isArray(v)) {
      const items: string[] = [];
      for (let i = 0; i < v.length; i++) items.push(i in v ? showVal(v[i], seen) : "<empty>");
      return `[${items.join(", ")}]`;
    }
    if (v instanceof Date) {
      return Number.isNaN(v.getTime()) ? "Invalid Date" : `Date(${v.toISOString()})`;
    }
    if (v instanceof RegExp) return v.toString();
    if (v instanceof Number || v instanceof Boolean || v instanceof String) {
      return `[${v.constructor.name}: ${showVal(v.valueOf(), seen)}]`;
    }
    if (v instanceof WeakMap) return "WeakMap { <items unknown> }";
    if (v instanceof WeakSet) return "WeakSet { <items unknown> }";
    if (v instanceof Error) {
      const base = `${v.name}(${JSON.stringify(v.message)})`;
      if (typeof AggregateError !== "undefined" && v instanceof AggregateError) {
        return `${base} [${v.errors.map((e) => showVal(e, seen)).join(", ")}]`;
      }
      return base;
    }
    if (v instanceof Map) {
      const entries = [...v.entries()].map(([k, val]) => `${showVal(k, seen)} => ${showVal(val, seen)}`);
      return `Map(${v.size}) { ${entries.join(", ")} }`;
    }
    if (v instanceof Set) {
      const vals = [...v.values()].map((val) => showVal(val, seen));
      return `Set(${v.size}) { ${vals.join(", ")} }`;
    }
    if (
      v instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer !== "undefined" && v instanceof SharedArrayBuffer)
    ) {
      const label = v instanceof ArrayBuffer ? "ArrayBuffer" : "SharedArrayBuffer";
      return `${label}(${v.byteLength}) [${[...new Uint8Array(v)].join(", ")}]`;
    }
    if (v instanceof DataView) {
      const bytes = new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
      return `DataView(${v.byteLength}) [${[...bytes].join(", ")}]`;
    }
    if (ArrayBuffer.isView(v)) {
      const ta = v as unknown as ArrayLike<number | bigint>;
      const elems: string[] = [];
      for (let i = 0; i < ta.length; i++) elems.push(showVal(ta[i], seen));
      const ctorName = (v as { constructor?: { name?: string } }).constructor?.name ?? "TypedArray";
      return `${ctorName}(${ta.length}) [${elems.join(", ")}]`;
    }
    const entries = Object.entries(v).map(([k, val]) => `${JSON.stringify(k)}: ${showVal(val, seen)}`);
    return `{ ${entries.join(", ")} }`;
  } catch {
    return safeToString(v);
  } finally {
    seen.delete(v);
  }
}

function safeDetailVal(v: unknown, seen = new Set<unknown>()): unknown {
  if (v === null || typeof v === "boolean" || typeof v === "string") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : String(v);
  if (typeof v === "bigint" || typeof v === "symbol" || typeof v === "function") return safeToString(v);
  if (typeof v !== "object") return undefined;
  if (NATIVE_HANDLE_SYMBOL in v) return safeToString(v);
  if (seen.has(v)) return "[Circular]";
  seen.add(v);
  try {
    if (Array.isArray(v)) return v.map((x) => safeDetailVal(x, seen));
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? "Invalid Date" : v.toISOString();
    if (v instanceof RegExp) return v.toString();
    if (v instanceof Number || v instanceof Boolean || v instanceof String) {
      return safeDetailVal(v.valueOf(), seen);
    }
    if (v instanceof WeakMap) return "[WeakMap]";
    if (v instanceof WeakSet) return "[WeakSet]";
    if (v instanceof Error) {
      const errObj: Record<string, unknown> = { name: v.name, message: v.message };
      if ("cause" in v) errObj.cause = safeDetailVal(v.cause, seen);
      if (typeof AggregateError !== "undefined" && v instanceof AggregateError) {
        errObj.errors = v.errors.map((x) => safeDetailVal(x, seen));
      }
      for (const [k, val] of Object.entries(v)) errObj[k] = safeDetailVal(val, seen);
      return errObj;
    }
    if (v instanceof Map) {
      return [...v.entries()].map(([k, val]) => [safeDetailVal(k, seen), safeDetailVal(val, seen)]);
    }
    if (v instanceof Set) return [...v.values()].map((x) => safeDetailVal(x, seen));
    if (
      v instanceof ArrayBuffer ||
      (typeof SharedArrayBuffer !== "undefined" && v instanceof SharedArrayBuffer)
    ) {
      return [...new Uint8Array(v)];
    }
    if (v instanceof DataView) {
      return [...new Uint8Array(v.buffer, v.byteOffset, v.byteLength)];
    }
    if (ArrayBuffer.isView(v)) {
      const ta = v as unknown as ArrayLike<number | bigint>;
      const elems: unknown[] = [];
      for (let i = 0; i < ta.length; i++) elems.push(safeDetailVal(ta[i], seen));
      return elems;
    }
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      out[k] = safeDetailVal(val, seen);
    }
    return out;
  } catch {
    return safeToString(v);
  } finally {
    seen.delete(v);
  }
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
      actualCode: null,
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
        actualCode: null,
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
}

export type TestFn = (t: Test) => void | Promise<void>;

const testRegistry: { readonly name: string; readonly fn: TestFn; readonly file?: string }[] = [];

/** Registers a test case. Stripped in normal output; emitted with `file` by `triad test`. */
export function test(name: string, fn: TestFn, file?: string): void {
  testRegistry.push(file !== undefined ? { name, fn, file } : { name, fn });
}

export function registeredTestCount(): number {
  return testRegistry.length;
}

export function clearTests(): void {
  testRegistry.length = 0;
}

/** Runs registered tests matching `filter` (case-insensitive substring) in registration order. */
export async function runTests(
  filter?: string,
  onAfterTest?: (result: TestResult) => void,
  allocHooks?: TestAllocHooks,
): Promise<TestResult[]> {
  const needle = filter?.toLowerCase();
  const out: TestResult[] = [];
  for (const { name, fn, file } of [...testRegistry]) {
    if (needle !== undefined && !name.toLowerCase().includes(needle)) continue;
    const withFile = (r: TestResult): TestResult => (file !== undefined ? { file, ...r } : r);
    let res: TestResult;
    try {
      const rejected = await capturing(() => fn(new Test(allocHooks)));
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
      res = withFile({ name, ok: true });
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
        res = withFile({
          name,
          ok: false,
          failure: x.message,
          ...(x.pos !== undefined ? { pos: x.pos } : {}),
          ...(x.detail !== undefined ? { detail: x.detail } : {}),
        });
      } else if (e) {
        res = withFile({
          name,
          ok: false,
          failure: e.message,
          trap: { code: e.code, ...(e.pos !== undefined ? { pos: e.pos } : {}) },
          ...(e.pos !== undefined ? { pos: e.pos } : {}),
        });
      } else {
        throw x;
      }
    }
    out.push(res);
    onAfterTest?.(res);
  }
  return out;
}
