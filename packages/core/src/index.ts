// Minimal @kw4r3n/triad-core types and public runtime helpers for TriadScript v0.
// Host/compiler/runtime internals live in `@kw4r3n/triad-core/internal`.
import {
  checkedBigInt,
  checkedInt,
  convF32,
  createFakeSpawnImpl,
  makeManagedResource,
  saturatingBigInt,
  saturatingInt,
} from "./internal.ts";
import { trap, type Pos } from "./trap.ts";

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

/** Signed 8-bit integer (`-128..127`); `number` in TS. In `strict`/`rt`, operators need identical width/sign (`E2003`); convert with `i8(x)`. */
export type i8 = number;
/** Signed 16-bit integer (`-32768..32767`); `number` in TS. Exact-width arithmetic in `strict`/`rt` (`E2003`). */
export type i16 = number;
/** Signed 32-bit integer; `number` in TS. Exact-width arithmetic in `strict`/`rt` (`E2003`); `/` is forbidden, use `divTrunc` (`E2007`). */
export type i32 = number;
/** Unsigned 8-bit integer (`0..255`); `number` in TS. Exact-width arithmetic in `strict`/`rt` (`E2003`). */
export type u8 = number;
/** Unsigned 16-bit integer (`0..65535`); `number` in TS. Exact-width arithmetic in `strict`/`rt` (`E2003`). */
export type u16 = number;
/** Unsigned 32-bit integer; `number` in TS. Exact-width arithmetic in `strict`/`rt` (`E2003`). */
export type u32 = number;
/** Index/length type (32-bit in v0, `0..2^32-1`); `number` in TS. Used for `Slice`/`Vec` indices and lengths. */
export type usize = number;
/** 32-bit float; `number` in TS. Exact-width arithmetic in `strict`/`rt` (`E2003`); convert with `f32(x)`. */
export type f32 = number;
/** 64-bit float; `number` in TS. Exact-width arithmetic in `strict`/`rt` (`E2003`). */
export type f64 = number;
/** Signed 64-bit integer; `bigint` in TS (literals `1n`). Exact-width arithmetic in `strict`/`rt` (`E2003`). */
export type i64 = bigint;
/** Unsigned 64-bit integer; `bigint` in TS (literals `1n`). Exact-width arithmetic in `strict`/`rt` (`E2003`). */
export type u64 = bigint;

/** Range-checked conversion to `i8`; traps `T003` on NaN/Inf/out-of-range (all layers). */
export function i8(x: number | bigint): i8 { return checkedInt("i8", x, -128, 127); }
/** Range-checked conversion to `i16`; traps `T003` on NaN/Inf/out-of-range (all layers). */
export function i16(x: number | bigint): i16 { return checkedInt("i16", x, -32768, 32767); }
/** Range-checked conversion to `i32`; traps `T003` on NaN/Inf/out-of-range (all layers). */
export function i32(x: number | bigint): i32 { return checkedInt("i32", x, -2147483648, 2147483647); }
/** Range-checked conversion to `u8`; traps `T003` on NaN/Inf/out-of-range (all layers). */
export function u8(x: number | bigint): u8 { return checkedInt("u8", x, 0, 255); }
/** Range-checked conversion to `u16`; traps `T003` on NaN/Inf/out-of-range (all layers). */
export function u16(x: number | bigint): u16 { return checkedInt("u16", x, 0, 65535); }
/** Range-checked conversion to `u32`; traps `T003` on NaN/Inf/out-of-range (all layers). */
export function u32(x: number | bigint): u32 { return checkedInt("u32", x, 0, 4294967295); }
/** Range-checked conversion to `usize`; traps `T003` on NaN/Inf/out-of-range (all layers). */
export function usize(x: number | bigint): usize { return checkedInt("usize", x, 0, 4294967295); }
/** Converts to `f32` (IEEE-754 single-precision rounding; oversized `bigint`s overflow to `±Infinity`). */
export function f32(x: number | bigint): f32 { return convF32(x); }
/** Converts `number | bigint` to `f64` (all layers). */
export function f64(x: number | bigint): f64 { return typeof x === "bigint" ? Number(x) : x; }
/** Range-checked conversion to `i64` (`bigint`); traps `T003` when out of range (all layers). */
export function i64(x: number | bigint): i64 { return checkedBigInt("i64", x, -9223372036854775808n, 9223372036854775807n); }
/** Range-checked conversion to `u64` (`bigint`); traps `T003` when out of range (all layers). */
export function u64(x: number | bigint): u64 { return checkedBigInt("u64", x, 0n, 18446744073709551615n); }

/** Saturating trap-free conversion to `i8` (`NaN` -> `0`, clamps to `-128..127`, truncates floats toward zero). */
export function satI8(x: number | bigint): i8 { return saturatingInt(x, -128, 127); }
/** Saturating trap-free conversion to `i16` (`NaN` -> `0`, clamps to `-32768..32767`, truncates floats toward zero). */
export function satI16(x: number | bigint): i16 { return saturatingInt(x, -32768, 32767); }
/** Saturating trap-free conversion to `i32` (`NaN` -> `0`, clamps to `-2147483648..2147483647`, truncates floats toward zero). */
export function satI32(x: number | bigint): i32 { return saturatingInt(x, -2147483648, 2147483647); }
/** Saturating trap-free conversion to `u8` (`NaN` -> `0`, clamps to `0..255`, truncates floats toward zero). */
export function satU8(x: number | bigint): u8 { return saturatingInt(x, 0, 255); }
/** Saturating trap-free conversion to `u16` (`NaN` -> `0`, clamps to `0..65535`, truncates floats toward zero). */
export function satU16(x: number | bigint): u16 { return saturatingInt(x, 0, 65535); }
/** Saturating trap-free conversion to `u32` (`NaN` -> `0`, clamps to `0..4294967295`, truncates floats toward zero). */
export function satU32(x: number | bigint): u32 { return saturatingInt(x, 0, 4294967295); }
/** Saturating trap-free conversion to `usize` (`NaN` -> `0`, clamps to `0..4294967295`, truncates floats toward zero). */
export function satUsize(x: number | bigint): usize { return saturatingInt(x, 0, 4294967295); }
/** Saturating trap-free conversion to `i64` (`NaN` -> `0n`, clamps to `i64` bounds, truncates floats toward zero). */
export function satI64(x: number | bigint): i64 {
  return saturatingBigInt(x, -9223372036854775808n, 9223372036854775807n, -(2 ** 63), 2 ** 63);
}
/** Saturating trap-free conversion to `u64` (`NaN` -> `0n`, clamps to `u64` bounds, truncates floats toward zero). */
export function satU64(x: number | bigint): u64 {
  return saturatingBigInt(x, 0n, 18446744073709551615n, 0, 2 ** 64);
}

/** `[strict/rt]` Integer truncating division; required instead of `/` on integers (`E2007`). Traps `T007` on zero divisor, `T001` on `MIN / -1`. */
export function divTrunc(a: number, b: number): number;
export function divTrunc(a: bigint, b: bigint): bigint;
export function divTrunc(_a: number | bigint, _b: number | bigint): number | bigint {
  throw new Error("divTrunc is a strict/rt-only native primitive compiled to C/Wasm");
}

/** `[strict/rt]` Integer remainder (sign of dividend). Traps `T007` on zero divisor. */
export function rem(a: number, b: number): number;
export function rem(a: bigint, b: bigint): bigint;
export function rem(_a: number | bigint, _b: number | bigint): number | bigint {
  throw new Error("rem is a strict/rt-only native primitive compiled to C/Wasm");
}

/** `[strict/rt]` Wrapping integer add (no `T001` overflow trap); both operands must have the same exact type. */
export function wrapAdd(a: number, b: number): number;
export function wrapAdd(a: bigint, b: bigint): bigint;
export function wrapAdd(_a: number | bigint, _b: number | bigint): number | bigint {
  throw new Error("wrapAdd is a strict/rt-only native primitive compiled to C/Wasm");
}

/** `[strict/rt]` Wrapping integer subtract (no `T001` overflow trap); both operands must have the same exact type. */
export function wrapSub(a: number, b: number): number;
export function wrapSub(a: bigint, b: bigint): bigint;
export function wrapSub(_a: number | bigint, _b: number | bigint): number | bigint {
  throw new Error("wrapSub is a strict/rt-only native primitive compiled to C/Wasm");
}

/** `[strict/rt]` Wrapping integer multiply (no `T001` overflow trap); both operands must have the same exact type. */
export function wrapMul(a: number, b: number): number;
export function wrapMul(a: bigint, b: bigint): bigint;
export function wrapMul(_a: number | bigint, _b: number | bigint): number | bigint {
  throw new Error("wrapMul is a strict/rt-only native primitive compiled to C/Wasm");
}

/** `[strict/rt]` Compile-time UTF-8 read-only byte slice literal (`Slice<u8>` in static rodata, zero allocation). Pass directly as `Ref<Slice<u8>>` or method receiver. */
export function bytes(_text: string): Slice<u8> {
  throw new Error("bytes is a strict/rt-only compile-time UTF-8 literal primitive");
}

// shortcut: string-keyed marker for simple tsgo IPC inspection in v0 spike; upgrade to unique symbol if namespace collision becomes a concern.
/** Marker for explicit authority; must be passed as a parameter. Forbidden in `"use rt"` (`E4006`), at module top level (`E5002`), and cannot be forged (`E5003`). */
export interface Capability {
  readonly __triadCapability: true;
}

/** Native heap allocation capability required by `Vec.create` / `Pool.create` / `Arena.create` / `Ring.create` / `Ptr.box`. */
export interface Alloc extends Capability {
  readonly __triadAlloc: true;
}

/** `[strict]` C FFI capability for calling `declare module "c:..."` functions; C backend only (`E4009`). */
export interface Ffi extends Capability {
  readonly __triadFfi: true;
}

/** Error value produced by `Js.try` / `Js.tryAsync` when the wrapped JS code throws. */
export interface JsError {
  readonly name: string;
  readonly message: string;
  readonly cause?: unknown;
}

/** `[managed]` JS interop capability; `try`/`tryAsync` turn thrown JS exceptions into `Result<T, JsError>` (`throw`/`try` are banned, `E1007`). */
export interface Js extends Capability {
  readonly __triadJs: true;
  try<T>(fn: () => T): Result<T, JsError>;
  tryAsync<T>(fn: () => Promise<T>): Promise<Result<T, JsError>>;
}

/** Bi-directional typed message channel between a parent and a spawned isolate. */
export interface Port<S, R> extends Disposable {
  readonly __triadPort?: (s: S) => R;
  send(msg: S): void;
  recv(): Promise<R | undefined>;
  close(): void;
  dispose(): void;
}

/** `[managed]` Parallel isolate capability; entry must be a top-level non-generic managed function (`E2011`) and crossing types must be `Send` (`E2010`). */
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
export interface FakeSpawn extends Spawn, AsyncDisposable {
  close(): Promise<void>;
  stop(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** DOM-free options subset for creating an `AudioWorkletNode` hosting an `RtAudioKernel`. */
export interface RtAudioWorkletOptions {
  readonly numberOfInputs?: number;
  readonly numberOfOutputs?: number;
  readonly outputChannelCount?: readonly number[];
  readonly channelCount?: number;
  readonly channelCountMode?: "max" | "clamped-max" | "explicit";
  readonly channelInterpretation?: "speakers" | "discrete";
  readonly processorOptions?: Readonly<Record<string, unknown>>;
}

/** DOM-free structural handle for an active browser `AudioWorkletNode`. */
export interface RtAudioWorkletNodeHandle {
  connect(destination: unknown): unknown;
  disconnect(): void;
  readonly port: {
    postMessage(message: unknown, transfer?: unknown[]): void;
    close(): void;
  };
}

/** Browser host capability for mounting a compiled `RtAudioKernel<S>` onto an `AudioWorklet`. */
export interface RtAudioWorkletHost {
  readonly workletUrl: string;
  createWorkletNode<S>(
    audioContext: unknown,
    kernel: RtAudioKernel<S>,
    initialState: S,
    options?: RtAudioWorkletOptions,
  ): Promise<RtAudioWorkletNodeHandle>;
  closeWorkletNode?(node: RtAudioWorkletNodeHandle): void;
}

/** Root host capabilities injected into `main(host: HostCaps)`. */
export interface HostCaps {
  readonly alloc: Alloc;
  readonly spawn: Spawn;
  readonly js: Js;
  readonly ffi?: Ffi;
  readonly audioWorklet?: RtAudioWorkletHost;
  readonly args: readonly string[];
}

/** Second-class shared (read-only) borrow; valid only as a top-level parameter type (`E3004`) and cannot be mutated or passed as `Mut` (`E3006`). */
export type Ref<T> = T;
/** Second-class exclusive mutable borrow; valid only as a top-level parameter type (`E3004`); overlapping borrows are `E3005` (`T013` at runtime). */
export type Mut<T> = T;
/** `[strict]` Owned mutable native record; moved on pass/assign (`E3001`), cleaned up via `using` or `.dispose()`. */
export type OwnedStruct<T> = T & Disposable & { dispose(): void; readonly __triadOwnedStruct: true };

/** `[strict]` Factory: `OwnedStruct.create<T>({ ... })` allocates an owned native record. */
export const OwnedStruct = {
  create<T extends object>(_init: T): OwnedStruct<T> {
    throw new Error("OwnedStruct.create is a strict-layer native primitive compiled to C/Wasm");
  },
};

/** Borrowed native view over contiguous elements; parameters must be `Ref<Slice<T>>` / `Mut<Slice<T>>` (`E3004`); out-of-bounds traps `T002`. */
export interface Slice<T> {
  readonly __triadSlice?: (x: T) => T;
  readonly length: usize;
  get(i: usize): T;
  set(i: usize, value: T): void;
  fill(value: T): void;
  copyFrom(src: Ref<Slice<T>>): void;
  borrowSlice(start: usize, end: usize): Slice<T>;
  toBytes(this: Slice<u8>): Uint8Array<ArrayBuffer>;
  copyFromBytes(this: Slice<u8>, src: Uint8Array): void;
}

/** `[strict]` Owned growable native buffer; move-only; allocation/growth/drop are forbidden in `"use rt"` (`E4004`). */
export interface Vec<T> extends Slice<T>, Disposable {
  readonly capacity: usize;
  push(x: T): void;
  tryPush(x: T): boolean;
  reserve(minCap: usize): void;
  pop(): T | undefined;
  swapRemove(i: usize): T;
  extendFromSlice(src: Ref<Slice<T>>): void;
  extendFromBytes(this: Vec<u8>, src: Uint8Array): void;
  clear(): void;
  dispose(): void;
}

/** `[strict]` Factories `Vec.create<T>(alloc, cap)` / `Vec.filled<T>(alloc, len, value)`. */
export const Vec = {
  create<T>(_alloc: Alloc, _cap: usize): Vec<T> {
    throw new Error("Vec.create is a strict-layer native primitive compiled to C/Wasm");
  },
  filled<T>(_alloc: Alloc, _len: usize, _value: T): Vec<T> {
    throw new Error("Vec.filled is a strict-layer native primitive compiled to C/Wasm");
  },
};

/** Generation-tagged `Pool<T>` slot reference; stale or foreign handles trap `T011`. */
export interface Handle<T> {
  readonly __triadHandle: true;
  readonly __triadElem?: (x: T) => T;
}

/** `[strict]` Owned fixed-capacity slot pool; `insert` returns `Handle<T> | undefined` when full. */
export interface Pool<T> extends Disposable {
  readonly __triadPool?: (x: T) => T;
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

/** `[strict]` Factory `Pool.create<T>(alloc, cap)`. */
export const Pool = {
  create<T>(_alloc: Alloc, _cap: usize): Pool<T> {
    throw new Error("Pool.create is a strict-layer native primitive compiled to C/Wasm");
  },
};

/** Arena-allocated buffer handle; use via `arena.view(buf)`; invalid after `reset`/`rewind` (`T012`). */
export interface ArenaBuf<T> {
  readonly length: usize;
  readonly __triadArenaBuf: true;
  readonly __triadElem?: (x: T) => T;
}

/** Arena position captured by `mark()` for `rewind(mark)`; stale or foreign marks trap `T012`. */
export interface ArenaMark {
  readonly __triadArenaMark: true;
}

/** `[strict]` Owned bump allocator; `alloc`/`mark` return `undefined` when exhausted. */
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

/** `[strict]` Factory `Arena.create(alloc, bytes)`. */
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

/** `[strict]` Factory `Ring.create<T>(alloc, cap)`; `cap` must be a power of 2 in `1..2^31` (`T014`). */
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
  cstr(_text: string): ConstPtr<u8> {
    throw new Error("Ptr.cstr is an unsafe native primitive compiled to C");
  },
  ofSlice<T>(_slice: Mut<Slice<T>>): Ptr<T> {
    throw new Error("Ptr.ofSlice is an unsafe native primitive compiled to C");
  },
  ofConstSlice<T>(_slice: Ref<Slice<T>>): ConstPtr<T> {
    throw new Error("Ptr.ofConstSlice is an unsafe native primitive compiled to C");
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
  /** Idempotently disposes the RT box and drops `S`. */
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

/** Typed error union; branch on `res.kind === "ok" | "err"` (no `.unwrap()`); an ignored value is `E2015`. */
export type Result<T, E> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "err"; readonly error: E };

/** Constructors `Result.ok(value)` / `Result.err(error)`. */
export const Result = {
  ok<T>(value: T): Result<T, never> {
    return { kind: "ok", value };
  },
  err<E>(error: E): Result<never, E> {
    return { kind: "err", error };
  },
};

/** Leading function precondition (`E6001`/`E6002`); violation traps `T004`. */
export function requires(cond: boolean, pos?: Pos): void {
  if (!cond) {
    trap("T004", "requires violated", pos);
  }
}

/** Leading postcondition `ensures((r: ReturnType) => ...)` (`E2006`/`E6001`/`E6002`); violation traps `T005`. */
export function ensures<R>(pred: (r: R) => boolean): void;
export function ensures<R>(pred: (r: R) => boolean, value: R, pos?: Pos): void;
export function ensures<R>(pred: (r: R) => boolean, value?: R, pos?: Pos): void {
  if (arguments.length >= 2 && !pred(value as R)) {
    trap("T005", "ensures violated", pos);
  }
}

/** Loop-body-leading invariant (`E6001`/`E6002`); violation traps `T010`. */
export function invariant(cond: boolean, pos?: Pos): void {
  if (!cond) {
    trap("T010", "invariant violated", pos);
  }
}

/** Unrecoverable bug trap (`T006`); use `Result` for expected errors. */
export function panic(msg: string, pos?: Pos): never {
  return trap("T006", msg, pos);
}

/** Creates an in-process deterministic `FakeSpawn` with deadlock (`T006`) detection and identical handle-move semantics. */
export function createFakeSpawn(): FakeSpawn {
  return createFakeSpawnImpl();
}
