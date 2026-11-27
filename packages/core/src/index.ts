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

export interface Spawn extends Capability {
  readonly __triadSpawn: true;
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
  borrowSlice(start: usize, end: usize): Slice<T>;
}

export interface Vec<T> extends Slice<T>, Disposable {
  push(x: T): void;
  pop(): T | undefined;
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

export interface Arena extends Disposable {
  readonly remaining: usize;
  alloc<T>(len: usize, init: T): ArenaBuf<T> | undefined;
  view<T>(buf: ArenaBuf<T>): Slice<T>;
  reset(): void;
  dispose(): void;
}

export const Arena = {
  create(_alloc: Alloc, _bytes: usize): Arena {
    throw new Error("Arena.create is a strict-layer native primitive compiled to C/Wasm");
  },
};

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
  | "T013";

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

/** Returns true for a Trap or JS call-stack exhaustion RangeError. */
export function isTrap(e: unknown): boolean {
  return e instanceof Trap || isStackOverflowError(e);
}

/** Normalizes a Trap or JS call-stack exhaustion RangeError into a Trap (T006); returns undefined otherwise. */
export function asTrap(e: unknown): Trap | undefined {
  if (e instanceof Trap) return e;
  if (isStackOverflowError(e)) return new Trap("T006", e.message);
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

/** Realm-global symbol attached to opaque native handles (Vec, Slice, Pool, Arena, OwnedStruct) so `deepEq` compares by identity (`===`). */
export const NATIVE_HANDLE_SYMBOL: symbol = Symbol.for("triad.nativeHandle");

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

/** Test assertion handle passed to `test(name, (t) => ...)`. Trailing `pos` is injected by the compiler. */
export class Test {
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
    const { thrown, rejected } = await captureRun(() => fn());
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
): Promise<TestResult[]> {
  const needle = filter?.toLowerCase();
  const out: TestResult[] = [];
  for (const { name, fn, file } of [...testRegistry]) {
    if (needle !== undefined && !name.toLowerCase().includes(needle)) continue;
    const withFile = (r: TestResult): TestResult => (file !== undefined ? { file, ...r } : r);
    let res: TestResult;
    try {
      const rejected = await capturing(() => fn(new Test()));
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
      res = withFile({ name, ok: true });
    } catch (x) {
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
