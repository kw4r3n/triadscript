// Minimal @kw4r3n/triad-core types and public runtime helpers for TriadScript v0.
// Host/compiler/runtime internals live in `@kw4r3n/triad-core/internal`.
import {
  checkedBigInt,
  checkedInt,
  convF32,
  createFakeSpawnImpl,
  makeManagedResource,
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

export function i8(x: number | bigint): i8 { return checkedInt("i8", x, -128, 127); }
export function i16(x: number | bigint): i16 { return checkedInt("i16", x, -32768, 32767); }
export function i32(x: number | bigint): i32 { return checkedInt("i32", x, -2147483648, 2147483647); }
export function u8(x: number | bigint): u8 { return checkedInt("u8", x, 0, 255); }
export function u16(x: number | bigint): u16 { return checkedInt("u16", x, 0, 65535); }
export function u32(x: number | bigint): u32 { return checkedInt("u32", x, 0, 4294967295); }
export function usize(x: number | bigint): usize { return checkedInt("usize", x, 0, 4294967295); }
export function f32(x: number | bigint): f32 { return convF32(x); }
export function f64(x: number | bigint): f64 { return typeof x === "bigint" ? Number(x) : x; }
export function i64(x: number | bigint): i64 { return checkedBigInt("i64", x, -9223372036854775808n, 9223372036854775807n); }
export function u64(x: number | bigint): u64 { return checkedBigInt("u64", x, 0n, 18446744073709551615n); }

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

export interface JsError {
  readonly name: string;
  readonly message: string;
  readonly cause?: unknown;
}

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
  toBytes(this: Slice<u8>): Uint8Array<ArrayBuffer>;
  copyFromBytes(this: Slice<u8>, src: Uint8Array): void;
}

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
  return createFakeSpawnImpl();
}
