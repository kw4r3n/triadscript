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

export function i32(x: number): i32 {
  return x | 0;
}

export function usize(x: number): usize {
  return x >>> 0;
}

export function f32(x: number): f32 {
  return Math.fround(x);
}

export function f64(x: number): f64 {
  return x;
}

export function i64(x: number | bigint): i64 {
  return BigInt.asIntN(64, typeof x === "bigint" ? x : BigInt(Math.trunc(x)));
}

export function u64(x: number | bigint): u64 {
  return BigInt.asUintN(64, typeof x === "bigint" ? x : BigInt(Math.trunc(x)));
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
export type OwnedStruct<T> = T;

export interface Slice<T> {
  readonly length: usize;
  get(i: usize): T;
  set(i: usize, value: T): void;
}

export interface Vec<T> extends Slice<T> {
  push(x: T): void;
}

export const Vec = {
  create<T>(_alloc: Alloc, _cap: usize): Vec<T> {
    throw new Error("Vec.create is a strict-layer native primitive compiled to C/Wasm");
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

export function requires(cond: boolean, pos?: Pos): void {
  if (!cond) {
    trap("T004", "requires violated", pos);
  }
}

export function ensures<R>(_pred: (r: R) => boolean): void {
  // Lowered by compiler in strict/rt and contract pass in managed.
}

export function invariant(cond: boolean, pos?: Pos): void {
  if (!cond) {
    trap("T010", "invariant violated", pos);
  }
}

export function panic(msg: string, pos?: Pos): never {
  return trap("T006", msg, pos);
}

export interface Test {
  ok(cond: boolean): void;
  eq<T>(a: T, b: T): void;
  eqSlice<T>(a: Slice<T>, b: Slice<T>): void;
  traps(code: TrapCode, fn: () => void): void;
  trapsAsync(code: TrapCode, fn: () => Promise<void>): Promise<void>;
}

export function test(_name: string, _fn: (t: Test) => void | Promise<void>): void {
  // Handled by triad test runner in Stage 1B.
}
