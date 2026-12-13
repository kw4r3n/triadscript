// Internal host capability, native handle transfer, isolate registry, and MessagePort bridge APIs.
import type { Alloc, Ffi, Js, JsError, Port, Result } from "./index.ts";
import { Trap, isTrap, trap, type Pos, type TrapCode } from "./trap.ts";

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

const MAP_GRAPH_UNHANDLED = Symbol("triad.mapGraphUnhandled");

function mapTransferGraph(
  value: unknown,
  onSpecial: (v: object) => unknown,
  cycleMsg: string,
): unknown {
  const visiting = new Set<object>();
  const walk = (v: unknown): unknown => {
    if (v === null || v === undefined || typeof v !== "object") return v;
    const special = onSpecial(v);
    if (special !== MAP_GRAPH_UNHANDLED) return special;
    if (Array.isArray(v)) {
      if (visiting.has(v)) trap("T003", cycleMsg);
      visiting.add(v);
      try {
        return v.map(walk);
      } finally {
        visiting.delete(v);
      }
    }
    if (isPlainRecord(v)) {
      if (visiting.has(v)) trap("T003", cycleMsg);
      visiting.add(v);
      try {
        const out: Record<string, unknown> = Object.getPrototypeOf(v) === null ? Object.create(null) : {};
        for (const k of Object.keys(v)) {
          const mapped = walk((v as Record<string, unknown>)[k]);
          if (k === "__proto__") {
            Object.defineProperty(out, k, {
              value: mapped,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          } else {
            out[k] = mapped;
          }
        }
        return out;
      } finally {
        visiting.delete(v);
      }
    }
    return v;
  };
  return walk(value);
}

/** Recursively packs a `Send` message graph, moving native handles into transferable tokens. */
export function packTransferMessage(
  value: unknown,
  transferList: unknown[],
  inst?: TransferNativeInstance,
  cloneBuffers?: boolean,
): unknown {
  const packed: unknown[] = [];
  try {
    return mapTransferGraph(
      value,
      (v) => {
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
        if (cloneBuffers) {
          if (v instanceof ArrayBuffer) return v.slice(0);
          if (typeof SharedArrayBuffer !== "undefined" && v instanceof SharedArrayBuffer) return v;
          if (ArrayBuffer.isView(v)) {
            const Ctor = (
              v as unknown as { constructor: new (buf: ArrayBufferLike, off?: number, len?: number) => unknown }
            ).constructor;
            if (typeof SharedArrayBuffer !== "undefined" && v.buffer instanceof SharedArrayBuffer) {
              return v instanceof DataView
                ? new DataView(v.buffer, v.byteOffset, v.byteLength)
                : new Ctor(v.buffer, v.byteOffset, (v as unknown as { readonly length: number }).length);
            }
            return new Ctor(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
          }
        }
        return MAP_GRAPH_UNHANDLED;
      },
      "Cannot transfer cyclic object graph",
    );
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
  try {
    return mapTransferGraph(
      value,
      (v) => {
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
        return MAP_GRAPH_UNHANDLED;
      },
      "Cannot unpack cyclic transfer message",
    );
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
      const p = v.port as { postMessage?: (msg: unknown) => void; close?: () => void } | undefined;
      try {
        p?.postMessage?.({ __triadPortClose: true });
      } catch {
        // Ignore already-closed port
      }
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

export class FifoQueue<T> {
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

export function containsNativeHandleValue(v: unknown, seen = new Set<object>()): boolean {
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
