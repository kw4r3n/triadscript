// Shared Trap types, error normalization, and host global references for @kw4r3n/triad-core and @kw4r3n/triad-core/internal.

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

const TRAP_BRAND = Symbol.for("triad.Trap");

export class Trap extends Error {
  readonly [TRAP_BRAND] = true;
  readonly code: TrapCode;
  readonly pos?: Pos;
  constructor(code: TrapCode, message: string, pos?: Pos) {
    super(message.startsWith(`${code}: `) ? message : `${code}: ${message}`);
    this.code = code;
    if (pos) this.pos = pos;
    this.name = "Trap";
  }
  static [Symbol.hasInstance](x: unknown): boolean {
    return typeof x === "object" && x !== null && TRAP_BRAND in x;
  }
}

export function trap(code: TrapCode, message: string, pos?: Pos): never {
  throw new Trap(code, message, pos);
}

export function defineDataProp(target: object, key: string | symbol, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function scheduleHostTurn(fn: () => void): void {
  if (typeof hostGlobals.setImmediate === "function") {
    hostGlobals.setImmediate(fn);
  } else if (typeof hostGlobals.setTimeout === "function") {
    hostGlobals.setTimeout(fn, 0);
  } else {
    void Promise.resolve().then(fn);
  }
}

export interface HostGlobals {
  readonly process?: {
    on?(event: string, listener: (reason: unknown) => void): void;
    off?(event: string, listener: (reason: unknown) => void): void;
  };
  readonly setImmediate?: (cb: () => void) => unknown;
  readonly setTimeout?: (cb: () => void, ms: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
  readonly addEventListener?: (
    event: string,
    listener: (ev: { preventDefault?(): void; readonly reason?: unknown }) => void,
  ) => void;
  readonly removeEventListener?: (
    event: string,
    listener: (ev: { preventDefault?(): void; readonly reason?: unknown }) => void,
  ) => void;
}

export const hostGlobals = globalThis as unknown as HostGlobals;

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
