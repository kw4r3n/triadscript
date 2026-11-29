// Internal host/compiler/runtime APIs for TriadScript (`@triad/core/internal`).
// User TriadScript code is statically forbidden from importing this module (E5003).
import type { Alloc, Ffi, Port, Ref, Slice, Spawn } from "./index.ts";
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
import { Trap, asTrap, hostGlobals, trap, type Pos, type TrapCode } from "./trap.ts";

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
    if (waiters.length === 0) return;
    if (hasPendingError) {
      const err = pendingError;
      hasPendingError = false;
      pendingError = undefined;
      notifyErrorDelivered(err);
      while (waiters.length > 0) {
        waiters.shift()!.reject(err);
      }
      return;
    }
    while (waiters.length > 0) {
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
  readAt: (i: number) => string,
): string {
  const limit = Math.min(total, MAX_BUF_PREVIEW);
  const items: string[] = [];
  for (let i = 0; i < limit; i++) items.push(readAt(i));
  if (total > MAX_BUF_PREVIEW) {
    items.push(`... (${total - MAX_BUF_PREVIEW} more)`);
  }
  return `${label}(${total}) [${items.join(", ")}]`;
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
      const bytes = new Uint8Array(v, 0, Math.min(v.byteLength, MAX_BUF_PREVIEW));
      return formatBoundedPreview(label, v.byteLength, (i) => String(bytes[i]));
    }
    if (v instanceof DataView) {
      const bytes = new Uint8Array(v.buffer, v.byteOffset, Math.min(v.byteLength, MAX_BUF_PREVIEW));
      return formatBoundedPreview("DataView", v.byteLength, (i) => String(bytes[i]));
    }
    if (ArrayBuffer.isView(v)) {
      const ta = v as unknown as ArrayLike<number | bigint>;
      const ctorName = (v as { constructor?: { name?: string } }).constructor?.name ?? "TypedArray";
      return formatBoundedPreview(ctorName, ta.length, (i) => showVal(ta[i], seen));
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
      const limit = Math.min(v.byteLength, MAX_BUF_PREVIEW);
      const out: unknown[] = [...new Uint8Array(v, 0, limit)];
      if (v.byteLength > MAX_BUF_PREVIEW) out.push(`... (${v.byteLength - MAX_BUF_PREVIEW} more)`);
      return out;
    }
    if (v instanceof DataView) {
      const limit = Math.min(v.byteLength, MAX_BUF_PREVIEW);
      const out: unknown[] = [...new Uint8Array(v.buffer, v.byteOffset, limit)];
      if (v.byteLength > MAX_BUF_PREVIEW) out.push(`... (${v.byteLength - MAX_BUF_PREVIEW} more)`);
      return out;
    }
    if (ArrayBuffer.isView(v)) {
      const ta = v as unknown as ArrayLike<number | bigint>;
      const limit = Math.min(ta.length, MAX_BUF_PREVIEW);
      const elems: unknown[] = [];
      for (let i = 0; i < limit; i++) elems.push(safeDetailVal(ta[i], seen));
      if (ta.length > MAX_BUF_PREVIEW) elems.push(`... (${ta.length - MAX_BUF_PREVIEW} more)`);
      return elems;
    }
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      Object.defineProperty(out, k, {
        value: safeDetailVal(val, seen),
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

  /** Returns an `Alloc` capability for unit tests. */
  alloc(): Alloc {
    return createHostAlloc();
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
