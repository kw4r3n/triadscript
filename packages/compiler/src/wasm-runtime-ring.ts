// Zero-Node-dependency Wasm Ring<T> host table (`SharedArrayBuffer`, local queue, and MessagePort transfer).
import { RING_HDR_BYTES } from "./emit-c-handles.ts";

function copyRingBytes(dst: Uint8Array, dstOff: number, src: Uint8Array, srcOff: number, len: number): void {
  if (len <= 64) {
    for (let i = 0; i < len; i++) dst[dstOff + i] = src[srcOff + i]!;
  } else {
    dst.set(src.subarray(srcOff, srcOff + len), dstOff);
  }
}

interface HostMessagePortLike {
  postMessage(value: unknown, transfer?: unknown[]): void;
  close(): void;
  start?(): void;
  addEventListener?(event: string, listener: (ev: { readonly data: unknown }) => void): void;
  removeEventListener?(event: string, listener: (ev: { readonly data: unknown }) => void): void;
  on?(event: string, listener: (data: unknown) => void): void;
  off?(event: string, listener: (data: unknown) => void): void;
}

interface HostMessageChannelCtor {
  new (): { readonly port1: HostMessagePortLike; readonly port2: HostMessagePortLike };
}

type WasmRingHostEntry =
  | {
      readonly mode: "sab";
      readonly sab: SharedArrayBuffer;
      readonly ctrl: Int32Array;
      readonly data: Uint8Array;
      readonly cap: number;
      readonly mask: number;
      readonly elemSize: number;
      txAlive: boolean;
      rxAlive: boolean;
    }
  | {
      readonly mode: "local";
      readonly buf: Uint8Array;
      readonly cap: number;
      readonly mask: number;
      readonly elemSize: number;
      head: number;
      tail: number;
      txAlive: boolean;
      rxAlive: boolean;
    }
  | {
      readonly mode: "txPort";
      readonly port: HostMessagePortLike;
      readonly cap: number;
      readonly elemSize: number;
      inFlight: number;
      detach: () => void;
    }
  | {
      readonly mode: "rxPort";
      readonly port: HostMessagePortLike;
      readonly buf: Uint8Array;
      readonly cap: number;
      readonly mask: number;
      readonly elemSize: number;
      head: number;
      tail: number;
      unacked: number;
      readonly ackThreshold: number;
      detach: () => void;
    };

function attachPortListener(
  port: HostMessagePortLike,
  onMsg: (data: unknown) => void,
): () => void {
  if (typeof port.addEventListener === "function") {
    const fn = (ev: { readonly data: unknown }): void => onMsg(ev.data);
    port.addEventListener("message", fn);
    port.start?.();
    return () => port.removeEventListener?.("message", fn);
  }
  if (typeof port.on === "function") {
    port.on("message", onMsg);
    return () => port.off?.("message", onMsg);
  }
  return () => {};
}

export interface WasmRingHostTable {
  setMemoryGetter(getU8: () => Uint8Array): void;
  readonly envImports: {
    readonly triad_ring_create: (cap: number, elemSize: number, elemAlign: number) => number;
    readonly triad_ring_push: (ringId: number, valPtr: number, elemSize: number) => number;
    readonly triad_ring_pop: (ringId: number, outPtr: number, elemSize: number) => number;
    readonly triad_ring_drop: (ringId: number, isTx: number) => void;
  };
  packRing(ringId: number, isTx: boolean, classKey: string, transferList: unknown[]): unknown;
  unpackRing(
    tok: Record<string, unknown>,
    isTx: boolean,
    expectedElemSize: number,
  ): { readonly ringId: number; readonly cap: number } | undefined;
  reclaimRingToken(tok: Record<string, unknown>): void;
}

export function createWasmRingHostTable(forceMessagePortRing: boolean): WasmRingHostTable {
  const entries = new Map<number, WasmRingHostEntry>();
  let nextId = 1;
  let getU8: () => Uint8Array = () => new Uint8Array(0);
  const gSab = globalThis as unknown as {
    readonly crossOriginIsolated?: boolean;
    readonly SharedArrayBuffer?: unknown;
  };
  const useSab =
    !forceMessagePortRing &&
    typeof gSab.SharedArrayBuffer !== "undefined" &&
    (gSab.crossOriginIsolated === undefined || gSab.crossOriginIsolated === true);

  const allocId = (): number => {
    const id = nextId++;
    if (nextId > 0x3fffffff) nextId = 1;
    return id;
  };

  const claimSabPackedBit = (ctrl: Int32Array, isTx: boolean): boolean => {
    if (Atomics.load(ctrl, 32) <= 0) return false;
    const bit = isTx ? 1 : 2;
    let mask = Atomics.load(ctrl, 35);
    while ((mask & bit) !== 0) {
      const prev = Atomics.compareExchange(ctrl, 35, mask, mask & ~bit);
      if (prev === mask) return true;
      mask = prev;
    }
    return false;
  };

  const makeRxPortEntry = (
    port: HostMessagePortLike,
    cap: number,
    elemSize: number,
    initialBuf?: ArrayBuffer,
    initialCount = 0,
    initialUnacked = 0,
  ): Extract<WasmRingHostEntry, { readonly mode: "rxPort" }> => {
    const buf = new Uint8Array(cap * elemSize);
    if (initialBuf && initialCount > 0 && elemSize > 0) {
      const src = new Uint8Array(initialBuf);
      const copyLen = Math.min(src.length, initialCount * elemSize);
      buf.set(src.subarray(0, copyLen), 0);
    }
    const entry: Extract<WasmRingHostEntry, { readonly mode: "rxPort" }> = {
      mode: "rxPort",
      port,
      buf,
      cap,
      mask: cap - 1,
      elemSize,
      head: 0,
      tail: initialCount >>> 0,
      unacked: initialUnacked >>> 0,
      ackThreshold: Math.max(1, cap >> 2),
      detach: () => {},
    };
    entry.detach = attachPortListener(port, (msg) => {
      if (msg instanceof ArrayBuffer) {
        if (((entry.tail - entry.head) >>> 0) >= entry.cap) return;
        const idx = entry.tail & entry.mask;
        if (entry.elemSize > 0) {
          entry.buf.set(
            new Uint8Array(msg, 0, Math.min(msg.byteLength, entry.elemSize)),
            idx * entry.elemSize,
          );
        }
        entry.tail = (entry.tail + 1) >>> 0;
      } else if (ArrayBuffer.isView(msg)) {
        if (((entry.tail - entry.head) >>> 0) >= entry.cap) return;
        const idx = entry.tail & entry.mask;
        if (entry.elemSize > 0) {
          entry.buf.set(
            new Uint8Array(msg.buffer, msg.byteOffset, Math.min(msg.byteLength, entry.elemSize)),
            idx * entry.elemSize,
          );
        }
        entry.tail = (entry.tail + 1) >>> 0;
      }
    });
    return entry;
  };

  const makeTxPortEntry = (
    port: HostMessagePortLike,
    cap: number,
    elemSize: number,
    initialInFlight: number,
  ): Extract<WasmRingHostEntry, { readonly mode: "txPort" }> => {
    const entry: Extract<WasmRingHostEntry, { readonly mode: "txPort" }> = {
      mode: "txPort",
      port,
      cap,
      elemSize,
      inFlight: initialInFlight >>> 0,
      detach: () => {},
    };
    entry.detach = attachPortListener(port, (msg) => {
      if (typeof msg === "object" && msg !== null && typeof (msg as { ack?: unknown }).ack === "number") {
        const ack = (msg as { ack: number }).ack >>> 0;
        entry.inFlight = ack >= entry.inFlight ? 0 : entry.inFlight - ack;
      }
    });
    return entry;
  };

  return {
    setMemoryGetter(fn) {
      getU8 = fn;
    },
    envImports: {
      triad_ring_create(cap: number, elemSize: number, _elemAlign: number): number {
        const c = cap >>> 0;
        const es = elemSize >>> 0;
        const id = allocId();
        try {
          if (useSab) {
            const sab = new SharedArrayBuffer(RING_HDR_BYTES + c * es);
            const ctrl = new Int32Array(sab, 0, 40);
            Atomics.store(ctrl, 0, 0);
            Atomics.store(ctrl, 16, 0);
            Atomics.store(ctrl, 32, 2);
            ctrl[33] = c | 0;
            ctrl[34] = es | 0;
            entries.set(id, {
              mode: "sab",
              sab,
              ctrl,
              data: new Uint8Array(sab, RING_HDR_BYTES),
              cap: c,
              mask: c - 1,
              elemSize: es,
              txAlive: true,
              rxAlive: true,
            });
          } else {
            entries.set(id, {
              mode: "local",
              buf: new Uint8Array(c * es),
              cap: c,
              mask: c - 1,
              elemSize: es,
              head: 0,
              tail: 0,
              txAlive: true,
              rxAlive: true,
            });
          }
          return id;
        } catch {
          return 0;
        }
      },
      triad_ring_push(ringId: number, valPtr: number, elemSize: number): number {
        const entry = entries.get(ringId >>> 0);
        if (!entry) return 0;
        const ptr = valPtr >>> 0;
        const es = elemSize >>> 0;
        if (entry.mode === "sab") {
          const tail = Atomics.load(entry.ctrl, 16) >>> 0;
          const head = Atomics.load(entry.ctrl, 0) >>> 0;
          if (((tail - head) >>> 0) >= entry.cap) return 0;
          const idx = tail & entry.mask;
          if (es > 0) {
            copyRingBytes(entry.data, idx * es, getU8(), ptr, es);
          }
          Atomics.store(entry.ctrl, 16, (tail + 1) | 0);
          return 1;
        }
        if (entry.mode === "local") {
          if (((entry.tail - entry.head) >>> 0) >= entry.cap) return 0;
          const idx = entry.tail & entry.mask;
          if (es > 0) {
            copyRingBytes(entry.buf, idx * es, getU8(), ptr, es);
          }
          entry.tail = (entry.tail + 1) >>> 0;
          return 1;
        }
        if (entry.mode === "txPort") {
          if (entry.inFlight >= entry.cap) return 0;
          const copy = new Uint8Array(es);
          if (es > 0) copy.set(getU8().subarray(ptr, ptr + es));
          entry.port.postMessage(copy.buffer, [copy.buffer]);
          entry.inFlight++;
          return 1;
        }
        return 0;
      },
      triad_ring_pop(ringId: number, outPtr: number, elemSize: number): number {
        const entry = entries.get(ringId >>> 0);
        if (!entry) return 0;
        const ptr = outPtr >>> 0;
        const es = elemSize >>> 0;
        if (entry.mode === "sab") {
          const head = Atomics.load(entry.ctrl, 0) >>> 0;
          const tail = Atomics.load(entry.ctrl, 16) >>> 0;
          if (head === tail) return 0;
          const idx = head & entry.mask;
          if (es > 0) {
            copyRingBytes(getU8(), ptr, entry.data, idx * es, es);
          }
          Atomics.store(entry.ctrl, 0, (head + 1) | 0);
          return 1;
        }
        if (entry.mode === "local") {
          if (entry.head === entry.tail) return 0;
          const idx = entry.head & entry.mask;
          if (es > 0) {
            copyRingBytes(getU8(), ptr, entry.buf, idx * es, es);
          }
          entry.head = (entry.head + 1) >>> 0;
          return 1;
        }
        if (entry.mode === "rxPort") {
          if (entry.head === entry.tail) return 0;
          const idx = entry.head & entry.mask;
          if (es > 0) {
            copyRingBytes(getU8(), ptr, entry.buf, idx * es, es);
          }
          entry.head = (entry.head + 1) >>> 0;
          entry.unacked++;
          if (entry.unacked >= entry.ackThreshold || entry.head === entry.tail) {
            const ack = entry.unacked;
            entry.unacked = 0;
            try {
              entry.port.postMessage({ ack });
            } catch {
              // Sender closed
            }
          }
          return 1;
        }
        return 0;
      },
      triad_ring_drop(ringId: number, isTx: number): void {
        const id = ringId >>> 0;
        const entry = entries.get(id);
        if (!entry) return;
        if (entry.mode === "sab") {
          Atomics.sub(entry.ctrl, 32, 1);
          if (isTx !== 0) entry.txAlive = false;
          else entry.rxAlive = false;
          if (!entry.txAlive && !entry.rxAlive) entries.delete(id);
        } else if (entry.mode === "local") {
          if (isTx !== 0) entry.txAlive = false;
          else entry.rxAlive = false;
          if (!entry.txAlive && !entry.rxAlive) entries.delete(id);
        } else {
          entry.detach();
          try {
            entry.port.close();
          } catch {
            // Ignore already-closed port
          }
          entries.delete(id);
        }
      },
    },
    packRing(ringId: number, isTx: boolean, classKey: string, transferList: unknown[]): unknown {
      const id = ringId >>> 0;
      const entry = entries.get(id);
      if (!entry) return undefined;
      const kind = isTx ? "ringTx" : "ringRx";
      if (entry.mode === "sab") {
        if (isTx ? !entry.txAlive : !entry.rxAlive) return undefined;
        // Bit 1/2 = active packed transfer; bit 4/8 = sticky marker so cross-realm reclaim uses CAS without breaking synthetic test tokens.
        Atomics.or(entry.ctrl, 35, isTx ? 5 : 10);
        if (isTx) entry.txAlive = false;
        else entry.rxAlive = false;
        if (!entry.txAlive && !entry.rxAlive) entries.delete(id);
        return {
          __triadPackedHandle: true,
          kind,
          backend: "wasm",
          mode: "sab",
          classKey,
          sab: entry.sab,
          cap: entry.cap,
          elemSize: entry.elemSize,
        };
      }
      const pushTransfer = (items: readonly unknown[], onFail: () => void): void => {
        try {
          transferList.push(...items);
        } catch (err) {
          onFail();
          throw err;
        }
      };
      const snapshotQueueBytes = (qe: {
        readonly buf: Uint8Array;
        readonly mask: number;
        readonly elemSize: number;
        readonly head: number;
        readonly tail: number;
      }): { readonly count: number; readonly buffer: ArrayBuffer } => {
        const count = (qe.tail - qe.head) >>> 0;
        const bytes = new Uint8Array(count * qe.elemSize);
        for (let i = 0; i < count; i++) {
          const idx = (qe.head + i) & qe.mask;
          if (qe.elemSize > 0) {
            bytes.set(qe.buf.subarray(idx * qe.elemSize, (idx + 1) * qe.elemSize), i * qe.elemSize);
          }
        }
        return { count, buffer: bytes.buffer };
      };
      if (entry.mode === "local") {
        const McCtor = (globalThis as unknown as { MessageChannel?: HostMessageChannelCtor }).MessageChannel;
        if (!McCtor) return undefined;
        const ch = new McCtor();
        const closeChannel = (): void => {
          try { ch.port1.close(); } catch {}
          try { ch.port2.close(); } catch {}
        };
        const { count, buffer: initBuf } = snapshotQueueBytes(entry);
        if (isTx) {
          pushTransfer([ch.port1], closeChannel);
          if (entry.rxAlive) {
            entries.set(id, makeRxPortEntry(ch.port2, entry.cap, entry.elemSize, initBuf, count, 0));
          } else {
            entries.delete(id);
            ch.port2.close();
          }
          return {
            __triadPackedHandle: true,
            kind: "ringTx",
            backend: "wasm",
            mode: "port",
            classKey,
            port: ch.port1,
            cap: entry.cap,
            elemSize: entry.elemSize,
            initialInFlight: count,
          };
        }
        pushTransfer([ch.port2, initBuf], closeChannel);
        if (entry.txAlive) {
          entries.set(id, makeTxPortEntry(ch.port1, entry.cap, entry.elemSize, count));
        } else {
          entries.delete(id);
          ch.port1.close();
        }
        return {
          __triadPackedHandle: true,
          kind: "ringRx",
          backend: "wasm",
          mode: "port",
          classKey,
          port: ch.port2,
          cap: entry.cap,
          elemSize: entry.elemSize,
          initialBuf: initBuf,
          initialCount: count,
          initialUnacked: 0,
        };
      }
      const closePortEntry = (pe: Extract<WasmRingHostEntry, { readonly mode: "txPort" | "rxPort" }>): void => {
        pe.detach();
        try { pe.port.close(); } catch {}
        entries.delete(id);
      };
      if (entry.mode === "txPort" && isTx) {
        pushTransfer([entry.port], () => closePortEntry(entry));
        entry.detach();
        entries.delete(id);
        return {
          __triadPackedHandle: true,
          kind: "ringTx",
          backend: "wasm",
          mode: "port",
          classKey,
          port: entry.port,
          cap: entry.cap,
          elemSize: entry.elemSize,
          initialInFlight: entry.inFlight,
        };
      }
      if (entry.mode === "rxPort" && !isTx) {
        const { count, buffer: initBuf } = snapshotQueueBytes(entry);
        pushTransfer([entry.port, initBuf], () => closePortEntry(entry));
        entry.detach();
        entries.delete(id);
        return {
          __triadPackedHandle: true,
          kind: "ringRx",
          backend: "wasm",
          mode: "port",
          classKey,
          port: entry.port,
          cap: entry.cap,
          elemSize: entry.elemSize,
          initialBuf: initBuf,
          initialCount: count,
          initialUnacked: entry.unacked,
        };
      }
      return undefined;
    },
    unpackRing(
      tok: Record<string, unknown>,
      isTx: boolean,
      expectedElemSize: number,
    ): { readonly ringId: number; readonly cap: number } | undefined {
      if (tok.__triadRingConsumed === true) return undefined;
      if (typeof tok.cap !== "number" || !Number.isInteger(tok.cap) || tok.cap < 1 || tok.cap > 0x80000000) {
        return undefined;
      }
      const cap = tok.cap >>> 0;
      if ((cap & (cap - 1)) !== 0) return undefined;
      if (typeof tok.elemSize !== "number" || !Number.isInteger(tok.elemSize) || tok.elemSize !== expectedElemSize) {
        return undefined;
      }
      const elemSize = expectedElemSize >>> 0;
      const isValidCount = (v: unknown, max: number): v is number =>
        typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;
      if (tok.mode === "sab" && typeof SharedArrayBuffer !== "undefined" && tok.sab instanceof SharedArrayBuffer) {
        const sab = tok.sab;
        if (sab.byteLength < RING_HDR_BYTES + cap * elemSize) return undefined;
        const ctrl = new Int32Array(sab, 0, 40);
        if ((ctrl[33]! >>> 0) !== cap || (ctrl[34]! >>> 0) !== elemSize) return undefined;
        if (!claimSabPackedBit(ctrl, isTx)) return undefined;
        tok.__triadRingConsumed = true;
        const id = allocId();
        entries.set(id, {
          mode: "sab",
          sab,
          ctrl,
          data: new Uint8Array(sab, RING_HDR_BYTES),
          cap,
          mask: cap - 1,
          elemSize,
          txAlive: isTx,
          rxAlive: !isTx,
        });
        return { ringId: id, cap };
      }
      if (tok.mode === "port" && tok.port && typeof tok.port === "object") {
        const port = tok.port as HostMessagePortLike;
        if (isTx) {
          const rawInFlight = tok.initialInFlight === undefined ? 0 : tok.initialInFlight;
          if (!isValidCount(rawInFlight, cap)) return undefined;
          tok.__triadRingConsumed = true;
          const id = allocId();
          entries.set(id, makeTxPortEntry(port, cap, elemSize, rawInFlight));
          return { ringId: id, cap };
        }
        const rawCount = tok.initialCount === undefined ? 0 : tok.initialCount;
        const rawUnacked = tok.initialUnacked === undefined ? 0 : tok.initialUnacked;
        if (!isValidCount(rawCount, cap) || !isValidCount(rawUnacked, cap)) return undefined;
        if (rawCount === 0 && rawUnacked > 0) return undefined;
        const initBuf = tok.initialBuf instanceof ArrayBuffer ? tok.initialBuf : undefined;
        if (rawCount > 0 && elemSize > 0 && (!initBuf || initBuf.byteLength < rawCount * elemSize)) {
          return undefined;
        }
        tok.__triadRingConsumed = true;
        const id = allocId();
        entries.set(id, makeRxPortEntry(port, cap, elemSize, initBuf, rawCount, rawUnacked));
        return { ringId: id, cap };
      }
      return undefined;
    },
    reclaimRingToken(tok: Record<string, unknown>): void {
      if (tok.__triadRingConsumed === true) return;
      tok.__triadRingConsumed = true;
      if (tok.mode === "sab" && typeof SharedArrayBuffer !== "undefined" && tok.sab instanceof SharedArrayBuffer) {
        if (tok.sab.byteLength < RING_HDR_BYTES) return;
        if (tok.kind !== "ringTx" && tok.kind !== "ringRx") return;
        const ctrl = new Int32Array(tok.sab, 0, 40);
        if (claimSabPackedBit(ctrl, tok.kind === "ringTx")) {
          Atomics.sub(ctrl, 32, 1);
        }
      } else if (tok.mode === "port" && tok.port && typeof tok.port === "object") {
        try {
          (tok.port as HostMessagePortLike).close();
        } catch {
          // Ignore already-closed port
        }
      }
    },
  };
}
