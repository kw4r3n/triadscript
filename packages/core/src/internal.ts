// Internal host/compiler/runtime APIs for TriadScript (`@triad/core/internal`).
// User TriadScript code is statically forbidden from importing this module (E5003).
import type { Alloc, FakeSpawn, Ffi, Js, JsError, Port, Ref, Resource, Result, Slice, Spawn } from "./index.ts";
import {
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
import { Trap, asTrap, hostGlobals, isTrap, trap, type Pos, type TrapCode } from "./trap.ts";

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
};

export function createHostAlloc(): Alloc {
  return { __triadCapability: true, __triadAlloc: true };
}

export function createHostFfi(): Ffi {
  return { __triadCapability: true, __triadFfi: true };
}

function toJsError(e: unknown): JsError {
  return {
    name: e instanceof Error ? e.name : "Error",
    message: e instanceof Error ? e.message : String(e),
    cause: e,
  };
}

export function createHostJs(): Js {
  return {
    __triadCapability: true,
    __triadJs: true,
    try<T>(fn: () => T): Result<T, JsError> {
      try {
        return { kind: "ok", value: fn() };
      } catch (e) {
        if (isTrap(e)) throw e;
        return { kind: "err", error: toJsError(e) };
      }
    },
    async tryAsync<T>(fn: () => Promise<T>): Promise<Result<T, JsError>> {
      try {
        return { kind: "ok", value: await fn() };
      } catch (e) {
        if (isTrap(e)) throw e;
        return { kind: "err", error: toJsError(e) };
      }
    },
  };
}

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

/** Realm-global symbol attached to opaque native handles (Vec, Slice, Pool, Arena, OwnedStruct, CHandle, RingTx, RingRx) so `deepEq` compares by identity (`===`). */
export const NATIVE_HANDLE_SYMBOL: symbol = Symbol.for("triad.nativeHandle");

/** Realm-global symbols for native handle transfer, consuming OwnedStruct destructuring, and static isolate registration. */
export const CONSUME_OWNED_STRUCT_SYMBOL: symbol = Symbol.for("triad.consumeOwnedStruct");
export const OWNS_HANDLE_SYMBOL: symbol = Symbol.for("triad.ownsHandle");
export const PACK_HANDLE_SYMBOL: symbol = Symbol.for("triad.packHandle");
export const UNPACK_HANDLE_SYMBOL: symbol = Symbol.for("triad.unpackHandle");
export const RECLAIM_RING_TOKEN_SYMBOL: symbol = Symbol.for("triad.reclaimRingToken");
export const RT_KERNEL_SYMBOL: symbol = Symbol.for("triad.rtKernel");
const ISOLATE_ENTRY_SYMBOL: symbol = Symbol.for("triad.isolateEntry");
export const MATERIALIZE_NATIVE_SYMBOL: symbol = Symbol.for("triad.materializeNative");
export const DISPOSE_IF_OWNED_SYMBOL: symbol = Symbol.for("triad.disposeIfOwned");
const TRAP_BUS_PTR_SYMBOL: symbol = Symbol.for("triad.trapBusPtr");

function isWasmNativeInstance(candidate: TransferNativeInstance | undefined): boolean {
  return candidate !== undefined && candidate[TRAP_BUS_PTR_SYMBOL] === 0n;
}

function isCNativeInstance(candidate: TransferNativeInstance | undefined): boolean {
  return (
    candidate !== undefined &&
    typeof candidate[RECLAIM_RING_TOKEN_SYMBOL] === "function" &&
    typeof candidate[TRAP_BUS_PTR_SYMBOL] === "bigint" &&
    candidate[TRAP_BUS_PTR_SYMBOL] !== 0n
  );
}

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

export interface PackedHandleToken {
  readonly __triadPackedHandle: true;
  readonly kind: string;
  readonly [k: string]: unknown;
}

export interface PackedPortToken {
  readonly __triadPackedPort: true;
  readonly port: unknown;
  readonly trapId?: number;
}

export const PACK_PORT_SYMBOL = Symbol.for("triad.packPort");
const packedTokenOrigin = new WeakMap<object, TransferNativeInstance>();

function recordPackedTokenOrigin(tok: unknown, owner: TransferNativeInstance): void {
  if (tok && typeof tok === "object") {
    packedTokenOrigin.set(tok, owner);
  }
}

export function isPackedHandleToken(v: unknown): v is PackedHandleToken {
  return typeof v === "object" && v !== null && (v as { readonly __triadPackedHandle?: unknown }).__triadPackedHandle === true;
}

export function isPackedPortToken(v: unknown): v is PackedPortToken {
  return typeof v === "object" && v !== null && (v as { readonly __triadPackedPort?: unknown }).__triadPackedPort === true;
}

export function isPlainRecord(v: object): boolean {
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

export function disposeUnpackedGraph(value: unknown): void {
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
      const origin = packedTokenOrigin.get(v);
      const target = origin ?? inheritedInst ?? inst ?? fallbackTarget;
      if (v.kind === "ringTx" || v.kind === "ringRx") {
        const tokRec = v as {
          readonly backend?: unknown;
          readonly port?: { close?: () => void };
          readonly mode?: unknown;
          readonly sab?: unknown;
          __triadRingConsumed?: boolean;
        };
        if (tokRec.__triadRingConsumed === true) return;
        if (tokRec.backend === "c") {
          let cTarget =
            target && !isWasmNativeInstance(target) && typeof target[RECLAIM_RING_TOKEN_SYMBOL] === "function"
              ? target
              : undefined;
          if (!cTarget) {
            const st = getGlobalTransferState();
            if (isCNativeInstance(st.activeNative)) {
              cTarget = st.activeNative;
            } else {
              for (const cand of st.nativeInstances) {
                if (isCNativeInstance(cand)) {
                  cTarget = cand;
                  break;
                }
              }
            }
          }
          if (cTarget && typeof cTarget[RECLAIM_RING_TOKEN_SYMBOL] === "function") {
            consumedTransferTokens.add(v);
            cTarget[RECLAIM_RING_TOKEN_SYMBOL]!(v);
            tokRec.__triadRingConsumed = true;
          }
          return;
        }
        if (tokRec.backend !== "wasm" && target && typeof target[RECLAIM_RING_TOKEN_SYMBOL] === "function") {
          consumedTransferTokens.add(v);
          target[RECLAIM_RING_TOKEN_SYMBOL]!(v);
          tokRec.__triadRingConsumed = true;
          return;
        }
        if (cRingsOnly) return;
        consumedTransferTokens.add(v);
        if (
          tokRec.mode === "sab" &&
          typeof SharedArrayBuffer !== "undefined" &&
          tokRec.sab instanceof SharedArrayBuffer
        ) {
          if (tokRec.sab.byteLength >= 192) {
            const ctrl = new Int32Array(tokRec.sab, 0, 40);
            const isTx = v.kind === "ringTx";
            const bit = isTx ? 1 : 2;
            const stickyMask = isTx ? 5 : 10;
            if ((Atomics.load(ctrl, 35) & stickyMask) !== 0) {
              if (Atomics.load(ctrl, 32) > 0) {
                let mask = Atomics.load(ctrl, 35);
                while ((mask & bit) !== 0) {
                  const prev = Atomics.compareExchange(ctrl, 35, mask, mask & ~bit);
                  if (prev === mask) {
                    if (Atomics.load(ctrl, 32) > 0) Atomics.sub(ctrl, 32, 1);
                    break;
                  }
                  mask = prev;
                }
              }
            } else if (Atomics.load(ctrl, 32) > 0) {
              Atomics.sub(ctrl, 32, 1);
            }
          }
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

interface SerializedTrapPayload {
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

export interface MessagePortTriadPortOptions {
  readonly getInst?: () => TransferNativeInstance | undefined;
  readonly checkTrapBus?: () => void;
  readonly onExternalTrap?: (t: Trap) => void;
  readonly onErrorDelivered?: (err: unknown) => void;
  readonly trapId?: number;
  readonly onTrapIdDelivered?: (trapId: number) => void;
}

class FifoQueue<T> {
  #items: T[] = [];
  #head = 0;

  get size(): number {
    return this.#items.length - this.#head;
  }

  push(item: T): void {
    this.#items.push(item);
  }

  shift(): T | undefined {
    if (this.#head >= this.#items.length) return undefined;
    const item = this.#items[this.#head]!;
    this.#items[this.#head] = undefined as unknown as T;
    this.#head += 1;
    if (this.#head === this.#items.length) {
      this.#items.length = 0;
      this.#head = 0;
    } else if (this.#head > 64 && this.#head * 2 >= this.#items.length) {
      this.#items.splice(0, this.#head);
      this.#head = 0;
    }
    return item;
  }

  some(pred: (item: T) => boolean): boolean {
    for (let i = this.#head; i < this.#items.length; i += 1) {
      if (pred(this.#items[i]!)) return true;
    }
    return false;
  }
}

/** Wraps a Node `worker_threads.MessagePort` or Web `MessagePort` as a TriadScript `Port<S, R>` with handle transfer & trap propagation. */
export function createMessagePortTriadPort<S, R>(
  rawPort: MessagePortLike,
  opts?: MessagePortTriadPortOptions,
): ManagedTriadPort<S, R> {
  const queue = new FifoQueue<unknown>();
  const waiters = new FifoQueue<{ resolve: (v: R | undefined) => void; reject: (e: unknown) => void }>();
  let localClosed = false;
  let peerClosed = false;
  let pendingError: unknown = undefined;
  let hasPendingError = false;
  let errorDelivered = false;
  let movedOut = false;

  const getInst = (): TransferNativeInstance | undefined =>
    opts?.getInst ? opts.getInst() : getActiveNativeInstance();

  const notifyErrorDelivered = (err: unknown): void => {
    errorDelivered = true;
    opts?.onErrorDelivered?.(err);
    if (opts?.trapId !== undefined) opts?.onTrapIdDelivered?.(opts.trapId);
  };

  const failWaiters = (err: unknown): void => {
    if (localClosed || movedOut || errorDelivered || hasPendingError) return;
    if (waiters.size > 0) {
      notifyErrorDelivered(err);
      while (waiters.size > 0) {
        waiters.shift()!.reject(err);
      }
      return;
    }
    hasPendingError = true;
    pendingError = err;
  };

  const finishWaiters = (): void => {
    if (waiters.size === 0) return;
    if (hasPendingError) {
      const err = pendingError;
      hasPendingError = false;
      pendingError = undefined;
      notifyErrorDelivered(err);
      while (waiters.size > 0) {
        waiters.shift()!.reject(err);
      }
      return;
    }
    while (waiters.size > 0) {
      waiters.shift()!.resolve(undefined);
    }
  };

  const makeForwardedPort = (tok: PackedPortToken): ManagedTriadPort<unknown, unknown> =>
    createMessagePortTriadPort(tok.port as MessagePortLike, {
      ...(opts?.getInst ? { getInst: opts.getInst } : {}),
      ...(opts?.checkTrapBus ? { checkTrapBus: opts.checkTrapBus } : {}),
      // Preserve onExternalTrap only when the forwarded port does not already carry its own worker trapId.
      ...(opts?.onExternalTrap && tok.trapId === undefined ? { onExternalTrap: opts.onExternalTrap } : {}),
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
      } else if (queue.size === 0) {
        finishWaiters();
      }
      return;
    }
    if (env.__triadPortMsg) {
      if (localClosed || movedOut) {
        reclaimTransferTokens(env.payload, getInst());
        return;
      }
      if (waiters.size > 0) {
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
    while (queue.size > 0) {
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
      if (queue.size > 0) {
        const raw = queue.shift();
        if (localClosed) {
          reclaimTransferTokens(raw, getInst());
          return undefined;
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
      if (queue.size === 0) finishWaiters();
    },
  };

  Object.defineProperty(portObj, PACK_PORT_SYMBOL, {
    value(transferList: unknown[]): PackedPortToken {
      if (movedOut || localClosed) trap("T008", "cannot transfer closed or moved Port");
      if (queue.size > 0 || waiters.size > 0) {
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
        return base;
      }
      const errObj: Record<string, unknown> = { name: v.name, message: v.message };
      if ("cause" in v) errObj.cause = rec(v.cause);
      if (typeof AggregateError !== "undefined" && v instanceof AggregateError) {
        errObj.errors = v.errors.map((x) => rec(x));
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

export function createFakeSpawnImpl(): FakeSpawn {
  interface FakePortWaiter {
    readonly resolve: (v: unknown) => void;
    readonly reject: (e: unknown) => void;
    readonly trackIsolateSuspend: boolean;
  }

  interface FakePortState {
    readonly queue: FifoQueue<unknown>;
    readonly waiters: FifoQueue<FakePortWaiter>;
    closed: boolean;
    peer: FakePortState;
    pendingError: { readonly value: unknown } | undefined;
    close(): void;
  }

  const closeFakePortState = (st: FakePortState): void => {
    if (st.closed) return;
    st.closed = true;
    while (st.queue.size > 0) {
      reclaimTransferTokens(st.queue.shift());
    }
    while (st.waiters.size > 0) {
      st.waiters.shift()!.resolve(undefined);
    }
    const peer = st.peer;
    if (peer.queue.size === 0) {
      while (peer.waiters.size > 0) {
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
      if (p.queue.size > 0 && p.waiters.size > 0) return;
      if (p.waiters.some((w) => !w.trackIsolateSuspend)) hasParentWaiter = true;
    }
    // Only declare deadlock when the parent itself is blocked on Port.recv() (avoid false T006 while parent awaits timers/I/O).
    if (!hasParentWaiter) return;
    const dlTrap = new Trap("T006", "FakeSpawn deadlock: all isolates are blocked waiting on Port.recv()");
    for (const p of allPorts) {
      p.closed = true;
      while (p.queue.size > 0) {
        reclaimTransferTokens(p.queue.shift());
      }
      while (p.waiters.size > 0) {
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
        if (peer.waiters.size > 0) {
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
        if (st.queue.size > 0) {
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
        if (st.queue.size > 0 || st.waiters.size > 0) {
          trap("T008", "cannot transfer Port with pending unread messages or active recv()");
        }
        movedOut = true;
        return { __triadPackedPort: true, port: st };
      },
      enumerable: false,
    });
    return handle;
  };

  const makePair = <S, R>(): { readonly parent: Port<S, R>; readonly child: Port<R, S>; readonly parentSt: FakePortState; readonly childSt: FakePortState } => {
    const parentSt = {
      queue: new FifoQueue<unknown>(),
      waiters: new FifoQueue<FakePortWaiter>(),
      closed: false,
      pendingError: undefined,
      close() { closeFakePortState(parentSt); },
    } as unknown as FakePortState;
    const childSt = {
      queue: new FifoQueue<unknown>(),
      waiters: new FifoQueue<FakePortWaiter>(),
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
          if (parentSt.waiters.size > 0) {
            while (parentSt.waiters.size > 0) {
              parentSt.waiters.shift()!.reject(storedErr);
            }
          } else {
            parentSt.pendingError = { value: storedErr };
            errorPorts.add(parentSt);
          }
        } finally {
          runnableIsolates--;
          childSt.closed = true;
          while (childSt.queue.size > 0) {
            reclaimTransferTokens(childSt.queue.shift());
          }
          if (parentSt.queue.size === 0) {
            while (parentSt.waiters.size > 0) {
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
        while (p.queue.size > 0) {
          reclaimTransferTokens(p.queue.shift());
        }
        while (p.waiters.size > 0) {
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

export interface HostWorkerControlMsg {
  readonly __triadDone?: true;
  readonly __triadArgsClaimed?: true;
  readonly __triadChildReclaimedNonC?: true;
  readonly __triadTrap?: { readonly code: TrapCode; readonly message: string; readonly pos?: Pos };
  readonly __triadError?: { readonly name: string; readonly message: string };
}

export interface HostSpawnLaunchRequest {
  readonly meta: IsolateEntryMeta;
  readonly withAlloc: boolean;
  readonly packedArgs: unknown[];
  readonly transferList: unknown[];
  readonly bindPort: (rawPort: MessagePortLike) => ManagedTriadPort<unknown, unknown>;
  readonly onControlMsg: (msg: HostWorkerControlMsg) => void;
  readonly onWorkerError: (err: Error) => void;
  readonly onWorkerExit: (code: number) => void;
}

export interface HostSpawnWorkerHandle {
  readonly donePromise: Promise<void>;
  readonly isDone: () => boolean;
  readonly terminate: () => Promise<void>;
}

export interface HostSpawnDriver {
  readonly getInst?: () => TransferNativeInstance | undefined;
  readonly checkNativeTrapBus?: () => void;
  readonly stopTimeoutMs?: number;
  readonly launch: (req: HostSpawnLaunchRequest) => HostSpawnWorkerHandle;
}

export interface HostSpawnController {
  readonly spawn: Spawn;
  readonly checkTrap: () => void;
  readonly stop: () => Promise<void>;
}

interface WorkerTrapState {
  readonly id: number;
  trap?: Trap;
  error?: Error;
  delivered: boolean;
}

/** Shared parent-side Spawn coordinator for Node `worker_threads` and Browser Web Workers. */
export function createHostSpawnController(driver: HostSpawnDriver): HostSpawnController {
  interface TrackedHandle {
    readonly port: ManagedTriadPort<unknown, unknown>;
    readonly handle: HostSpawnWorkerHandle;
  }
  const workers: TrackedHandle[] = [];
  const trapStates: WorkerTrapState[] = [];
  const trapStateById = new Map<number, WorkerTrapState>();
  let nextTrapId = 1;
  let stopped = false;
  const stopTimeoutMs = driver.stopTimeoutMs ?? 3000;

  const removeTrapState = (st: WorkerTrapState): void => {
    trapStateById.delete(st.id);
    const idx = trapStates.indexOf(st);
    if (idx !== -1) trapStates.splice(idx, 1);
  };
  const onTrapIdDelivered = (id: number): void => {
    const st = trapStateById.get(id);
    if (st) {
      st.delivered = true;
      removeTrapState(st);
    }
  };

  const checkTrap = (): void => {
    driver.checkNativeTrapBus?.();
    for (let i = 0; i < trapStates.length; i++) {
      const st = trapStates[i]!;
      if (st.delivered) {
        trapStates.splice(i, 1);
        i--;
        trapStateById.delete(st.id);
        continue;
      }
      if (st.trap) {
        st.delivered = true;
        removeTrapState(st);
        throw st.trap;
      }
      if (st.error) {
        st.delivered = true;
        removeTrapState(st);
        throw st.error;
      }
    }
  };

  const spawnIsolate = <S, R, Args extends readonly unknown[]>(
    withAlloc: boolean,
    entry: unknown,
    args: Args,
  ): Port<S, R> => {
    if (stopped) {
      trap("T008", "cannot spawn isolate on stopped Spawn host");
    }
    const meta = getIsolateEntryMeta(entry);
    if (!meta) {
      trap(
        "T006",
        "Spawn.isolate requires a statically registered top-level managed function",
      );
    }
    checkTrap();
    const inst = driver.getInst?.();
    const transferList: unknown[] = [];
    const packedArgs = packTransferMessage(args, transferList, inst) as unknown[];
    const trapId = nextTrapId++;
    const wState: WorkerTrapState = { id: trapId, delivered: false };
    let boundPort: ManagedTriadPort<unknown, unknown> | undefined;
    let tracked: TrackedHandle | undefined;
    let argsClaimed = false;
    let childReclaimedNonC = false;
    let argsReclaimed = false;
    let doneReceived = false;

    const reclaimArgsOnce = (): void => {
      if (argsClaimed || argsReclaimed) return;
      argsReclaimed = true;
      try {
        reclaimTransferTokens(
          packedArgs,
          inst,
          childReclaimedNonC ? { cRingsOnly: true } : undefined,
        );
      } catch {
        // ignore reclaim failures during teardown
      }
    };

    const bindPort = (rawPort: MessagePortLike): ManagedTriadPort<unknown, unknown> => {
      boundPort = createMessagePortTriadPort<unknown, unknown>(rawPort, {
        ...(driver.getInst ? { getInst: driver.getInst } : {}),
        checkTrapBus: checkTrap,
        trapId,
        onTrapIdDelivered,
        onExternalTrap(t) {
          if (!wState.trap) wState.trap = t;
        },
        onErrorDelivered() {
          wState.delivered = true;
          removeTrapState(wState);
        },
      });
      return boundPort;
    };

    let handle: HostSpawnWorkerHandle;
    try {
      handle = driver.launch({
        meta,
        withAlloc,
        packedArgs,
        transferList,
        bindPort,
        onControlMsg(msg) {
          if (msg.__triadArgsClaimed) argsClaimed = true;
          if (msg.__triadChildReclaimedNonC) childReclaimedNonC = true;
          if (msg.__triadDone) doneReceived = true;
          if (msg.__triadTrap) {
            const t = new Trap(msg.__triadTrap.code, msg.__triadTrap.message, msg.__triadTrap.pos);
            if (!wState.trap) wState.trap = t;
            boundPort?.notifyPeerTrap(t);
          } else if (msg.__triadError) {
            const e = new Error(msg.__triadError.message);
            e.name = msg.__triadError.name;
            if (!wState.error) wState.error = e;
            boundPort?.notifyPeerError(e);
          }
        },
        onWorkerError(err) {
          if (!wState.error && !wState.trap) wState.error = err;
          boundPort?.notifyPeerError(err);
        },
        onWorkerExit(code) {
          if (tracked) {
            const wi = workers.indexOf(tracked);
            if (wi !== -1) workers.splice(wi, 1);
          }
          reclaimArgsOnce();
          if (code !== 0 && !wState.trap && !wState.error) {
            const t = new Trap("T006", `Isolate worker exited with code ${code}`);
            wState.trap = t;
            boundPort?.notifyPeerTrap(t);
          }
          if (code === 0 && !wState.trap && !wState.error) {
            removeTrapState(wState);
          }
          if (!doneReceived || code !== 0) {
            boundPort?.notifyPeerExited();
          }
        },
      });
    } catch (err) {
      reclaimTransferTokens(packedArgs, inst);
      if (boundPort) {
        try {
          boundPort.close();
        } catch {
          // ignore
        }
      }
      throw err;
    }

    if (!boundPort) {
      throw new Error("HostSpawnDriver.launch() must call req.bindPort(rawPort)");
    }
    trapStates.push(wState);
    trapStateById.set(trapId, wState);
    tracked = { port: boundPort, handle };
    workers.push(tracked);
    return boundPort as Port<S, R>;
  };

  const spawn: Spawn = {
    __triadCapability: true,
    __triadSpawn: true,
    isolate<S, R, Args extends readonly unknown[]>(
      entry: (port: Port<R, S>, ...args: Args) => void | Promise<void>,
      ...args: Args
    ): Port<S, R> {
      return spawnIsolate(false, entry, args);
    },
    isolateWithAlloc<S, R, Args extends readonly unknown[]>(
      _alloc: Alloc,
      entry: (port: Port<R, S>, alloc: Alloc, ...args: Args) => void | Promise<void>,
      ...args: Args
    ): Port<S, R> {
      return spawnIsolate(true, entry, args);
    },
  };

  const stop = async (): Promise<void> => {
    stopped = true;
    const active = workers.splice(0, workers.length);
    for (const w of active) {
      w.port.close();
    }
    const pending = active.filter((w) => !w.handle.isDone());
    if (pending.length > 0) {
      if (typeof hostGlobals.setTimeout === "function") {
        let timer: unknown;
        await Promise.race([
          Promise.all(pending.map((w) => w.handle.donePromise)),
          new Promise<void>((res) => {
            timer = hostGlobals.setTimeout!(res, stopTimeoutMs);
          }),
        ]);
        if (timer !== undefined) hostGlobals.clearTimeout?.(timer);
      }
      await Promise.all(
        pending
          .filter((w) => !w.handle.isDone())
          .map((w) => w.handle.terminate().catch(() => undefined)),
      );
    }
    // Prune already-delivered trap states while preserving undelivered traps for the caller's checkTrap().
    for (let i = trapStates.length - 1; i >= 0; i--) {
      if (trapStates[i]!.delivered || (!trapStates[i]!.trap && !trapStates[i]!.error)) {
        trapStates.splice(i, 1);
      }
    }
    for (const [id, st] of trapStateById) {
      if (st.delivered || (!st.trap && !st.error)) trapStateById.delete(id);
    }
  };

  return { spawn, checkTrap, stop };
}

const CHECK_TRAP_BUS_SYMBOL = Symbol.for("triad.checkTrapBus");

export interface WorkerIsolateRunOptions {
  readonly childPort: MessagePortLike | undefined;
  readonly args: unknown[];
  readonly withAlloc?: boolean;
  readonly entryId?: string;
  readonly loadRuntime?: () => Promise<{ readonly stop: () => Promise<void> } | undefined>;
  readonly loadEntry: () =>
    | Promise<((...args: unknown[]) => unknown) | undefined>
    | ((...args: unknown[]) => unknown)
    | undefined;
  readonly enableCheckTrapBus?: boolean;
  readonly isNonCBorrowReclaim?: boolean;
  readonly postControlMsg: (msg: HostWorkerControlMsg) => void;
}

/** Shared worker-side isolate execution & teardown loop for Node and Browser workers. */
export async function runWorkerIsolate(opts: WorkerIsolateRunOptions): Promise<void> {
  let loaded: { readonly stop: () => Promise<void> } | undefined;
  let port: ManagedTriadPort<unknown, unknown> | undefined;
  let argsUnpacked = false;
  let checkTrapBus: (() => void) | undefined = opts.enableCheckTrapBus ? () => {} : undefined;
  try {
    if (opts.loadRuntime) {
      loaded = await opts.loadRuntime();
    }
    const fn = await opts.loadEntry();
    if (typeof fn !== "function") {
      throw new Error(`Triad isolate entry not found: ${opts.entryId ?? "unknown"}`);
    }
    const getInst = (): TransferNativeInstance | undefined => getActiveNativeInstance();
    const inst = getInst();
    if (opts.enableCheckTrapBus) {
      const rawCheck = inst?.[CHECK_TRAP_BUS_SYMBOL];
      if (typeof rawCheck === "function") checkTrapBus = () => (rawCheck as () => void)();
    }
    const makePortOpts = (trapId?: number): MessagePortTriadPortOptions => ({
      getInst,
      ...(checkTrapBus ? { checkTrapBus } : {}),
      ...(trapId !== undefined ? { trapId } : {}),
    });
    if (!opts.childPort) {
      throw new Error("Triad isolate worker missing childPort");
    }
    port = createMessagePortTriadPort(opts.childPort, makePortOpts());
    opts.postControlMsg({ __triadArgsClaimed: true });
    const unpackedArgs = unpackTransferMessage(opts.args, inst, (tok) =>
      createMessagePortTriadPort(tok.port as MessagePortLike, makePortOpts(tok.trapId)),
    ) as unknown[];
    argsUnpacked = true;
    if (opts.withAlloc) {
      await fn(port, createHostAlloc(), ...unpackedArgs);
    } else {
      await fn(port, ...unpackedArgs);
    }
    checkTrapBus?.();
    if (loaded) {
      const l = loaded;
      loaded = undefined;
      await l.stop();
    }
    port.close();
    opts.postControlMsg({ __triadDone: true });
  } catch (err) {
    let reclaimMeta: HostWorkerControlMsg = {};
    if (!argsUnpacked) {
      const reclaimInst = getActiveNativeInstance();
      try {
        reclaimTransferTokens(opts.args, reclaimInst);
      } catch {
        // ignore reclaim failures during error teardown
      }
      reclaimMeta =
        opts.isNonCBorrowReclaim && !reclaimInst
          ? { __triadChildReclaimedNonC: true }
          : { __triadArgsClaimed: true };
    }
    if (loaded) {
      const l = loaded;
      loaded = undefined;
      try {
        await l.stop();
      } catch {
        // preserve original isolate failure
      }
    }
    if (!port && opts.childPort) {
      port = createMessagePortTriadPort(opts.childPort);
    }
    const t = asTrap(err);
    if (t) {
      port?.closeWithTrap(t);
      opts.postControlMsg({
        ...reclaimMeta,
        __triadTrap: { code: t.code, message: t.message, ...(t.pos ? { pos: t.pos } : {}) },
      });
    } else {
      const e = err instanceof Error ? err : new Error(String(err));
      port?.closeWithError(e);
      opts.postControlMsg({
        ...reclaimMeta,
        __triadError: { name: e.name, message: e.message },
      });
    }
  }
}
