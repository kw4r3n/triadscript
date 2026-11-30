// Suite 7: Ring<i32> Non-COI Credit-Based MessagePort SPSC & C/Wasm Differential Parity State Machine
import { trap, type RingPair, type RingRx, type RingTx } from "@kw4r3n/triad-core";
import { createHostAlloc } from "@kw4r3n/triad-core/internal";
import {
  CONSUME_OWNED_STRUCT_SYMBOL,
  PACK_HANDLE_SYMBOL,
  RECLAIM_RING_TOKEN_SYMBOL,
  UNPACK_HANDLE_SYMBOL,
  instantiateWasmModule,
  type NativeAddon,
  type NativeInstance,
} from "../../src/index.ts";
import {
  captureOutcome,
  defaultFormat,
  ok,
  runExhaustiveMbt,
  runRandomMbt,
  trapped,
  type MbtTarget,
  type Outcome,
  type StateMachineModel,
} from "../mbt.ts";
import { checkAllocAccounting, type CompiledMbtFixtures, type VitestApi } from "./fixtures.ts";

// ---- Deterministic Virtual MessageChannel for Exhaustive Non-COI Credit Protocol Interleaving ----

interface VirtualPort {
  peer: VirtualPort | null;
  readonly queue: unknown[];
  readonly listeners: Set<(ev: { readonly data: unknown }) => void>;
  closed: boolean;
  postMessage(value: unknown, _transfer?: unknown[]): void;
  close(): void;
  start(): void;
  addEventListener(event: string, listener: (ev: { readonly data: unknown }) => void): void;
  removeEventListener(event: string, listener: (ev: { readonly data: unknown }) => void): void;
}

class VirtualMessageChannelController {
  readonly channels: { readonly port1: VirtualPort; readonly port2: VirtualPort }[] = [];

  createCtor(): new () => { readonly port1: VirtualPort; readonly port2: VirtualPort } {
    const ctrl = this;
    return class VirtualMessageChannel {
      readonly port1: VirtualPort;
      readonly port2: VirtualPort;

      constructor() {
        const makePort = (): VirtualPort => {
          const p: VirtualPort = {
            peer: null,
            queue: [],
            listeners: new Set(),
            closed: false,
            postMessage(value: unknown): void {
              if (p.closed || !p.peer || p.peer.closed) return;
              p.peer.queue.push(value);
            },
            close(): void {
              p.closed = true;
              p.listeners.clear();
            },
            start(): void {},
            addEventListener(event: string, fn: (ev: { readonly data: unknown }) => void): void {
              if (event === "message") p.listeners.add(fn);
            },
            removeEventListener(event: string, fn: (ev: { readonly data: unknown }) => void): void {
              if (event === "message") p.listeners.delete(fn);
            },
          };
          return p;
        };
        this.port1 = makePort();
        this.port2 = makePort();
        this.port1.peer = this.port2;
        this.port2.peer = this.port1;
        ctrl.channels.push({ port1: this.port1, port2: this.port2 });
      }
    };
  }

  deliverOne(port: VirtualPort): boolean {
    if (port.queue.length === 0) return false;
    const msg = port.queue.shift();
    if (port.closed) return true;
    for (const fn of [...port.listeners]) {
      fn({ data: msg });
    }
    return true;
  }
}

function withVirtualMessageChannel<T>(ctrl: VirtualMessageChannelController, fn: () => T): T {
  const g = globalThis as unknown as { MessageChannel?: unknown };
  const prev = g.MessageChannel;
  g.MessageChannel = ctrl.createCtor();
  try {
    return fn();
  } finally {
    g.MessageChannel = prev;
  }
}

// ---- Model 7A: Non-COI Credit-Based MessagePort SPSC Protocol ----

export interface CreditRingState {
  readonly cap: number;
  readonly ackThreshold: number;
  readonly phase: "local" | "split";
  readonly txOwner: 0 | 1 | 2;
  readonly rxOwner: 0 | 1 | 2;
  readonly txAlive: boolean;
  readonly rxAlive: boolean;
  readonly localBuf: readonly number[];
  readonly txInFlight: number;
  readonly wireData: readonly number[];
  readonly rxBuf: readonly number[];
  readonly rxUnacked: number;
  readonly wireAck: readonly number[];
  readonly nextVal: number;
  readonly nextExpectedPop: number;
}

export type CreditRingAction =
  | { readonly op: "push"; readonly via: "managed" | "strict" }
  | { readonly op: "pop"; readonly via: "managed" | "strict" }
  | { readonly op: "splitPackRx" }
  | { readonly op: "splitPackTx" }
  | { readonly op: "deliverData" }
  | { readonly op: "deliverAck" }
  | { readonly op: "repackTx" }
  | { readonly op: "repackRx" }
  | { readonly op: "dropTx" }
  | { readonly op: "dropRx" };

export type CreditRingOutcome = Outcome<boolean | number | undefined>;

function nextOwnerIdx(cur: 0 | 1 | 2, other: 0 | 1 | 2): 0 | 1 | 2 {
  const cand = ((cur + 1) % 3) as 0 | 1 | 2;
  return cand === other ? (((cand + 1) % 3) as 0 | 1 | 2) : cand;
}

export function makeCreditRingModel(
  cap: number,
  mode: "bfs" | "random",
): StateMachineModel<CreditRingState, CreditRingAction, CreditRingOutcome> {
  const ackThreshold = Math.max(1, cap >> 2);
  return {
    name: `CreditRing(cap=${cap},ack=${ackThreshold},${mode})`,
    init: () => ({
      cap,
      ackThreshold,
      phase: "local",
      txOwner: 0,
      rxOwner: 0,
      txAlive: true,
      rxAlive: true,
      localBuf: [],
      txInFlight: 0,
      wireData: [],
      rxBuf: [],
      rxUnacked: 0,
      wireAck: [],
      nextVal: 1,
      nextExpectedPop: 1,
    }),
    stateKey(s) {
      if (s.phase === "local") {
        return `L:${s.txAlive ? "T" : "-"}${s.rxAlive ? "R" : "-"}:len=${s.localBuf.length}`;
      }
      const wAckSum = s.wireAck.reduce((a, b) => a + b, 0);
      return `S:${s.txAlive ? `T${s.txOwner}` : "-"}${s.rxAlive ? `R${s.rxOwner}` : "-"}:if=${s.txInFlight}:wd=${s.wireData.length}:rb=${s.rxBuf.length}:ua=${s.rxUnacked}:wa=${s.wireAck.length}/${wAckSum}`;
    },
    isActionEnabled(s, a) {
      switch (a.op) {
        case "push":
        case "pop":
        case "dropTx":
        case "dropRx":
          return true;
        case "splitPackRx":
          return s.phase === "local" && s.rxAlive;
        case "splitPackTx":
          return s.phase === "local" && s.txAlive;
        case "deliverData":
          return s.phase === "split" && s.wireData.length > 0;
        case "deliverAck":
          return s.phase === "split" && s.wireAck.length > 0;
        case "repackTx":
          return s.phase === "split" && s.txAlive;
        case "repackRx":
          return s.phase === "split" && s.rxAlive;
      }
    },
    actions(s) {
      const acts: CreditRingAction[] = [];
      const viaPush = s.nextVal % 2 === 0 ? "strict" : "managed";
      const viaPop = s.nextExpectedPop % 2 === 0 ? "strict" : "managed";
      if (s.txAlive || mode === "random") {
        acts.push({ op: "push", via: viaPush });
        if (mode === "random" && s.txAlive) {
          // Weight push higher in random walks so cap=8 genuinely hits credit exhaustion (inFlight === cap)!
          acts.push({ op: "push", via: viaPush === "strict" ? "managed" : "strict" });
          acts.push({ op: "push", via: viaPush });
        }
      }
      if (s.rxAlive || mode === "random") {
        acts.push({ op: "pop", via: viaPop });
        if (mode === "random" && s.rxAlive) {
          acts.push({ op: "pop", via: viaPop === "strict" ? "managed" : "strict" });
        }
      }
      if (s.phase === "local") {
        if (s.rxAlive) acts.push({ op: "splitPackRx" });
        if (s.txAlive) acts.push({ op: "splitPackTx" });
      } else {
        if (s.wireData.length > 0) {
          acts.push({ op: "deliverData" });
          if (mode === "random") acts.push({ op: "deliverData" });
        }
        if (s.wireAck.length > 0) acts.push({ op: "deliverAck" });
        if (s.txAlive && (mode === "random" || s.txOwner !== 2)) acts.push({ op: "repackTx" });
        if (s.rxAlive && (mode === "random" || s.rxOwner !== 2)) acts.push({ op: "repackRx" });
      }
      // In random mode, defer dropTx/dropRx until the channel has experienced traffic past capacity so
      // cap=8 walks thoroughly exercise backpressure, batched acks, and multi-hop repack before teardown!
      const allowDrop = mode === "bfs" || s.nextVal > s.cap + 2;
      if (s.txAlive && allowDrop) acts.push({ op: "dropTx" });
      if (s.rxAlive && allowDrop) acts.push({ op: "dropRx" });
      return acts;
    },
    step(s, a) {
      if (a.op === "dropTx") {
        if (!s.txAlive) return { next: s, outcome: ok(undefined) };
        return { next: { ...s, txAlive: false }, outcome: ok(undefined) };
      }
      if (a.op === "dropRx") {
        if (!s.rxAlive) return { next: s, outcome: ok(undefined) };
        return { next: { ...s, rxAlive: false }, outcome: ok(undefined) };
      }
      if (a.op === "push") {
        if (!s.txAlive) return { next: s, outcome: trapped("T008") };
        if (s.phase === "local") {
          if (s.localBuf.length >= s.cap) return { next: s, outcome: ok(false) };
          return {
            next: { ...s, localBuf: [...s.localBuf, s.nextVal], nextVal: s.nextVal + 1 },
            outcome: ok(true),
          };
        }
        if (s.txInFlight >= s.cap) return { next: s, outcome: ok(false) };
        const nextWireData = s.rxAlive ? [...s.wireData, s.nextVal] : s.wireData;
        return {
          next: {
            ...s,
            txInFlight: s.txInFlight + 1,
            wireData: nextWireData,
            nextVal: s.nextVal + 1,
          },
          outcome: ok(true),
        };
      }
      if (a.op === "pop") {
        if (!s.rxAlive) return { next: s, outcome: trapped("T008") };
        if (s.phase === "local") {
          if (s.localBuf.length === 0) return { next: s, outcome: ok(undefined) };
          const val = s.localBuf[0]!;
          return {
            next: {
              ...s,
              localBuf: s.localBuf.slice(1),
              nextExpectedPop: s.nextExpectedPop + 1,
            },
            outcome: ok(val),
          };
        }
        if (s.rxBuf.length === 0) return { next: s, outcome: ok(undefined) };
        const val = s.rxBuf[0]!;
        const nextRxBuf = s.rxBuf.slice(1);
        let nextUnacked = s.rxUnacked + 1;
        let nextWireAck = s.wireAck;
        if (nextUnacked >= s.ackThreshold || nextRxBuf.length === 0) {
          if (s.txAlive) nextWireAck = [...s.wireAck, nextUnacked];
          nextUnacked = 0;
        }
        return {
          next: {
            ...s,
            rxBuf: nextRxBuf,
            rxUnacked: nextUnacked,
            wireAck: nextWireAck,
            nextExpectedPop: s.nextExpectedPop + 1,
          },
          outcome: ok(val),
        };
      }
      if (a.op === "splitPackRx") {
        const count = s.localBuf.length;
        return {
          next: {
            ...s,
            phase: "split",
            rxOwner: 1,
            txInFlight: count,
            rxBuf: s.localBuf,
            rxUnacked: 0,
            localBuf: [],
            wireData: [],
            wireAck: [],
          },
          outcome: ok(undefined),
        };
      }
      if (a.op === "splitPackTx") {
        const count = s.localBuf.length;
        return {
          next: {
            ...s,
            phase: "split",
            txOwner: 1,
            txInFlight: count,
            rxBuf: s.localBuf,
            rxUnacked: 0,
            localBuf: [],
            wireData: [],
            wireAck: [],
          },
          outcome: ok(undefined),
        };
      }
      if (a.op === "deliverData") {
        const val = s.wireData[0]!;
        const nextWire = s.wireData.slice(1);
        const nextRxBuf = s.rxAlive ? [...s.rxBuf, val] : s.rxBuf;
        return {
          next: { ...s, wireData: nextWire, rxBuf: nextRxBuf },
          outcome: ok(undefined),
        };
      }
      if (a.op === "deliverAck") {
        const ack = s.wireAck[0]!;
        const nextWireAck = s.wireAck.slice(1);
        const nextInFlight = s.txAlive ? (ack >= s.txInFlight ? 0 : s.txInFlight - ack) : s.txInFlight;
        return {
          next: { ...s, wireAck: nextWireAck, txInFlight: nextInFlight },
          outcome: ok(undefined),
        };
      }
      if (a.op === "repackTx") {
        return {
          next: { ...s, txOwner: nextOwnerIdx(s.txOwner, s.rxOwner) },
          outcome: ok(undefined),
        };
      }
      // repackRx
      return {
        next: { ...s, rxOwner: nextOwnerIdx(s.rxOwner, s.txOwner) },
        outcome: ok(undefined),
      };
    },
    invariants: [
      {
        name: "creditConservationWhenBothAlive",
        check(s) {
          if (s.phase !== "split" || !s.txAlive || !s.rxAlive) return true;
          const ackSum = s.wireAck.reduce((a, b) => a + b, 0);
          return s.txInFlight === s.wireData.length + s.rxBuf.length + s.rxUnacked + ackSum;
        },
      },
      {
        name: "boundedCapacityNeverOverflowsRx",
        check(s) {
          if (s.phase === "local") return s.localBuf.length <= s.cap;
          if (s.txInFlight < 0 || s.txInFlight > s.cap) return false;
          if (s.rxBuf.length > s.cap) return false;
          if (s.txAlive && s.rxAlive && s.wireData.length + s.rxBuf.length > s.cap) return false;
          return true;
        },
      },
      {
        name: "strictFifoOrderWithoutLossOrDuplication",
        check(s) {
          if (!s.rxAlive) return true;
          const logical = s.phase === "local" ? s.localBuf : [...s.rxBuf, ...s.wireData];
          for (let i = 0; i < logical.length; i++) {
            if (logical[i] !== s.nextExpectedPop + i) return false;
          }
          if (s.txAlive && s.nextExpectedPop + logical.length !== s.nextVal) return false;
          return true;
        },
      },
      {
        name: "drainFlushPreventsCreditStarvation",
        check(s) {
          if (s.phase !== "split" || !s.rxAlive) return true;
          return s.rxBuf.length > 0 || s.rxUnacked === 0;
        },
      },
    ],
  };
}

function makeCreditRingTarget(
  fixtures: CompiledMbtFixtures,
  cap: number,
  onWitness?: (event: string) => void,
): MbtTarget<CreditRingState, CreditRingAction, CreditRingOutcome> {
  const insts: [NativeInstance, NativeInstance, NativeInstance] = [
    instantiateWasmModule(fixtures.wasmBytes, fixtures.wasmSchema, { trap, forceMessagePortRing: true }),
    instantiateWasmModule(fixtures.wasmBytes, fixtures.wasmSchema, { trap, forceMessagePortRing: true }),
    instantiateWasmModule(fixtures.wasmBytes, fixtures.wasmSchema, { trap, forceMessagePortRing: true }),
  ];
  const alloc = createHostAlloc();
  const pair = insts[0].makeRingI32!(alloc, cap) as RingPair<number>;
  const split = insts[0][CONSUME_OWNED_STRUCT_SYMBOL]!(pair) as { tx: RingTx<number>; rx: RingRx<number> };
  // Consumed pair must immediately trap T008 on reuse.
  const pairReuse = captureOutcome(() => (pair as unknown as { tx: unknown }).tx);
  if (pairReuse.kind !== "trap" || pairReuse.code !== "T008") {
    throw new Error(`consumed RingPair expected T008, got ${defaultFormat(pairReuse)}`);
  }

  let txHandle: RingTx<number> = split.tx;
  let rxHandle: RingRx<number> = split.rx;
  let txOwner: 0 | 1 | 2 = 0;
  let rxOwner: 0 | 1 | 2 = 0;
  let nextVal = 1;
  const ctrl = new VirtualMessageChannelController();
  let txPort: VirtualPort | null = null;
  let rxPort: VirtualPort | null = null;
  const allHandles: { dispose(): void }[] = [txHandle, rxHandle];

  return {
    name: `WasmNonCoiCreditRing(cap=${cap})`,
    exec(a) {
      if (a.op === "dropTx") {
        return captureOutcome(() => {
          txHandle.dispose();
          return undefined;
        });
      }
      if (a.op === "dropRx") {
        return captureOutcome(() => {
          rxHandle.dispose();
          return undefined;
        });
      }
      if (a.op === "push") {
        const val = nextVal;
        const out = captureOutcome(() =>
          a.via === "managed" ? txHandle.push(val) : (insts[txOwner].ringPushRt!(txHandle, val) as boolean),
        );
        if (out.kind === "ok" && out.value === true) nextVal++;
        if (out.kind === "ok" && out.value === false) onWitness?.("pushBackpressure");
        return out;
      }
      if (a.op === "pop") {
        const out = captureOutcome(() =>
          a.via === "managed" ? rxHandle.pop() : (insts[rxOwner].ringPopRt!(rxHandle) as number | undefined),
        );
        if (out.kind === "ok" && out.value !== undefined) onWitness?.("popValue");
        return out;
      }
      if (a.op === "splitPackRx") {
        return captureOutcome(() => {
          const transferList: unknown[] = [];
          const tok = withVirtualMessageChannel(ctrl, () =>
            insts[0][PACK_HANDLE_SYMBOL]!(rxHandle, transferList),
          );
          const ch = ctrl.channels[ctrl.channels.length - 1]!;
          txPort = ch.port1;
          rxPort = ch.port2;
          // Old rxHandle on inst[0] must trap T008 after pack!
          const stale = captureOutcome(() => rxHandle.capacity);
          if (stale.kind !== "trap" || stale.code !== "T008") {
            throw new Error(`packed rxHandle expected T008, got ${defaultFormat(stale)}`);
          }
          rxHandle = insts[1][UNPACK_HANDLE_SYMBOL]!(tok) as RingRx<number>;
          allHandles.push(rxHandle);
          rxOwner = 1;
          onWitness?.("splitPackRx");
          return undefined;
        });
      }
      if (a.op === "splitPackTx") {
        return captureOutcome(() => {
          const transferList: unknown[] = [];
          const tok = withVirtualMessageChannel(ctrl, () =>
            insts[0][PACK_HANDLE_SYMBOL]!(txHandle, transferList),
          );
          const ch = ctrl.channels[ctrl.channels.length - 1]!;
          txPort = ch.port1;
          rxPort = ch.port2;
          const stale = captureOutcome(() => txHandle.capacity);
          if (stale.kind !== "trap" || stale.code !== "T008") {
            throw new Error(`packed txHandle expected T008, got ${defaultFormat(stale)}`);
          }
          txHandle = insts[1][UNPACK_HANDLE_SYMBOL]!(tok) as RingTx<number>;
          allHandles.push(txHandle);
          txOwner = 1;
          onWitness?.("splitPackTx");
          return undefined;
        });
      }
      if (a.op === "deliverData") {
        if (!rxPort || !ctrl.deliverOne(rxPort)) {
          throw new Error("deliverData: concrete rxPort queue unexpectedly empty");
        }
        onWitness?.("deliverData");
        return ok(undefined);
      }
      if (a.op === "deliverAck") {
        if (!txPort || !ctrl.deliverOne(txPort)) {
          throw new Error("deliverAck: concrete txPort queue unexpectedly empty");
        }
        onWitness?.("deliverAck");
        return ok(undefined);
      }
      if (a.op === "repackTx") {
        return captureOutcome(() => {
          const nextIdx = nextOwnerIdx(txOwner, rxOwner);
          const transferList: unknown[] = [];
          const tok = insts[txOwner][PACK_HANDLE_SYMBOL]!(txHandle, transferList);
          const stale = captureOutcome(() => txHandle.capacity);
          if (stale.kind !== "trap" || stale.code !== "T008") {
            throw new Error(`repacked txHandle expected T008, got ${defaultFormat(stale)}`);
          }
          txHandle = insts[nextIdx][UNPACK_HANDLE_SYMBOL]!(tok) as RingTx<number>;
          allHandles.push(txHandle);
          txOwner = nextIdx;
          onWitness?.("repackTx");
          return undefined;
        });
      }
      // repackRx
      return captureOutcome(() => {
        const nextIdx = nextOwnerIdx(rxOwner, txOwner);
        const transferList: unknown[] = [];
        const tok = insts[rxOwner][PACK_HANDLE_SYMBOL]!(rxHandle, transferList);
        const stale = captureOutcome(() => rxHandle.capacity);
        if (stale.kind !== "trap" || stale.code !== "T008") {
          throw new Error(`repacked rxHandle expected T008, got ${defaultFormat(stale)}`);
        }
        rxHandle = insts[nextIdx][UNPACK_HANDLE_SYMBOL]!(tok) as RingRx<number>;
        allHandles.push(rxHandle);
        rxOwner = nextIdx;
        onWitness?.("repackRx");
        return undefined;
      });
    },
    checkInvariants(s) {
      // Exact allocation accounting across ALL 3 Wasm instances!
      for (const idx of [0, 1, 2] as const) {
        const expected = (s.txAlive && s.txOwner === idx ? 1 : 0) + (s.rxAlive && s.rxOwner === idx ? 1 : 0);
        const err = checkAllocAccounting(insts[idx], expected);
        if (err) return `inst[${idx}] ${err}`;
      }
      if (s.txAlive) {
        if (txHandle.capacity !== s.cap) return `tx.capacity=${txHandle.capacity}, expected ${s.cap}`;
      } else {
        const capRes = captureOutcome(() => txHandle.capacity);
        if (capRes.kind !== "trap" || capRes.code !== "T008") {
          return `disposed tx.capacity expected T008, got ${defaultFormat(capRes)}`;
        }
      }
      if (s.rxAlive) {
        if (rxHandle.capacity !== s.cap) return `rx.capacity=${rxHandle.capacity}, expected ${s.cap}`;
      } else {
        const capRes = captureOutcome(() => rxHandle.capacity);
        if (capRes.kind !== "trap" || capRes.code !== "T008") {
          return `disposed rx.capacity expected T008, got ${defaultFormat(capRes)}`;
        }
      }
      if (s.phase === "split") {
        // Exact wire queue length parity with virtual MessagePort queues!
        const actualWireData = rxPort ? rxPort.queue.length : 0;
        const actualWireAck = txPort ? txPort.queue.length : 0;
        if (s.rxAlive && actualWireData !== s.wireData.length) {
          return `rxPort.queue.length=${actualWireData}, expected wireData.length=${s.wireData.length}`;
        }
        if (s.txAlive && actualWireAck !== s.wireAck.length) {
          return `txPort.queue.length=${actualWireAck}, expected wireAck.length=${s.wireAck.length}`;
        }
      }
      return undefined;
    },
    dispose(clean) {
      for (const h of allHandles) h.dispose();
      if (clean) {
        for (const idx of [0, 1, 2] as const) {
          const err = checkAllocAccounting(insts[idx], 0);
          if (err) throw new Error(`teardown leak on inst[${idx}]: ${err}`);
        }
      }
    },
  };
}

// ---- Model 7B: Core SPSC Ring<i32> Parity (C TriadRing vs Wasm COI SAB vs Wasm non-COI local + ASan) ----

export interface RingCoreState {
  readonly cap: number;
  readonly txAlive: boolean;
  readonly rxAlive: boolean;
  readonly txOnSecond: boolean;
  readonly rxOnSecond: boolean;
  readonly buf: readonly number[];
  readonly nextVal: number;
}

export type RingCoreAction =
  | { readonly op: "push"; readonly via: "managed" | "strict" }
  | { readonly op: "pop"; readonly via: "managed" | "strict" }
  | { readonly op: "invalidCap"; readonly badCap: number }
  | { readonly op: "transferRxToSecond" }
  | { readonly op: "transferTxToSecond" }
  | { readonly op: "reclaimUnreadRing" }
  | { readonly op: "dropTx" }
  | { readonly op: "dropRx" };

export type RingCoreOutcome = Outcome<boolean | number | undefined>;

export function makeRingCoreModel(
  cap: number,
  mode: "bfs" | "random",
): StateMachineModel<RingCoreState, RingCoreAction, RingCoreOutcome> {
  return {
    name: `RingCore(cap=${cap},${mode})`,
    init: () => ({
      cap,
      txAlive: true,
      rxAlive: true,
      txOnSecond: false,
      rxOnSecond: false,
      buf: [],
      nextVal: 1,
    }),
    stateKey(s) {
      return `${s.txAlive ? (s.txOnSecond ? "T2" : "T1") : "-"}${s.rxAlive ? (s.rxOnSecond ? "R2" : "R1") : "-"}:len=${s.buf.length}`;
    },
    isActionEnabled(s, a) {
      if (a.op === "transferRxToSecond") return s.rxAlive && !s.rxOnSecond;
      if (a.op === "transferTxToSecond") return s.txAlive && !s.txOnSecond;
      return true;
    },
    actions(s) {
      const acts: RingCoreAction[] = [];
      const via = s.nextVal % 2 === 0 ? "strict" : "managed";
      if (s.txAlive || mode === "random") {
        acts.push({ op: "push", via });
        if (mode === "random" && s.txAlive) acts.push({ op: "push", via: via === "strict" ? "managed" : "strict" });
      }
      if (s.rxAlive || mode === "random") acts.push({ op: "pop", via });
      if (s.rxAlive && !s.rxOnSecond) acts.push({ op: "transferRxToSecond" });
      if (s.txAlive && !s.txOnSecond) acts.push({ op: "transferTxToSecond" });
      if (mode === "random" || (s.buf.length === 0 && !s.txOnSecond && !s.rxOnSecond)) {
        acts.push({ op: "invalidCap", badCap: s.nextVal % 3 === 0 ? 0 : s.nextVal % 3 === 1 ? 3 : 6 });
        acts.push({ op: "reclaimUnreadRing" });
      }
      const allowDrop = mode === "bfs" || s.nextVal > s.cap + 2;
      if (s.txAlive && allowDrop) acts.push({ op: "dropTx" });
      if (s.rxAlive && allowDrop) acts.push({ op: "dropRx" });
      return acts;
    },
    step(s, a) {
      if (a.op === "invalidCap") return { next: s, outcome: trapped("T014") };
      if (a.op === "reclaimUnreadRing") return { next: s, outcome: ok(undefined) };
      if (a.op === "dropTx") {
        if (!s.txAlive) return { next: s, outcome: ok(undefined) };
        return { next: { ...s, txAlive: false }, outcome: ok(undefined) };
      }
      if (a.op === "dropRx") {
        if (!s.rxAlive) return { next: s, outcome: ok(undefined) };
        return { next: { ...s, rxAlive: false }, outcome: ok(undefined) };
      }
      if (a.op === "transferRxToSecond") {
        return { next: { ...s, rxOnSecond: true }, outcome: ok(undefined) };
      }
      if (a.op === "transferTxToSecond") {
        return { next: { ...s, txOnSecond: true }, outcome: ok(undefined) };
      }
      if (a.op === "push") {
        if (!s.txAlive) return { next: s, outcome: trapped("T008") };
        if (s.buf.length >= s.cap) return { next: s, outcome: ok(false) };
        return {
          next: { ...s, buf: [...s.buf, s.nextVal], nextVal: s.nextVal + 1 },
          outcome: ok(true),
        };
      }
      // pop
      if (!s.rxAlive) return { next: s, outcome: trapped("T008") };
      if (s.buf.length === 0) return { next: s, outcome: ok(undefined) };
      const v = s.buf[0]!;
      return { next: { ...s, buf: s.buf.slice(1) }, outcome: ok(v) };
    },
    invariants: [
      {
        name: "lenWithinCapAndMonotonicValues",
        check(s) {
          if (s.buf.length > s.cap) return false;
          for (let i = 1; i < s.buf.length; i++) {
            if (s.buf[i]! !== s.buf[i - 1]! + 1) return false;
          }
          return true;
        },
      },
    ],
  };
}

function makeRingCoreTarget(
  name: string,
  addon: NativeAddon,
  cap: number,
): MbtTarget<RingCoreState, RingCoreAction, RingCoreOutcome> {
  const inst1 = addon.createInstance({ trap });
  const inst2 = addon.createInstance({ trap });
  const alloc = createHostAlloc();
  const pair = inst1.makeRingI32!(alloc, cap) as RingPair<number>;
  const split = inst1[CONSUME_OWNED_STRUCT_SYMBOL]!(pair) as { tx: RingTx<number>; rx: RingRx<number> };
  let tx = split.tx;
  let rx = split.rx;
  let txOnSecond = false;
  let rxOnSecond = false;
  let nextVal = 1;
  const allHandles: { dispose(): void }[] = [tx, rx];

  return {
    name,
    exec(a) {
      if (a.op === "invalidCap") {
        return captureOutcome(() => {
          const p = inst1.makeRingI32!(alloc, a.badCap) as RingPair<number>;
          p.dispose();
          return undefined;
        });
      }
      if (a.op === "reclaimUnreadRing") {
        return captureOutcome(() => {
          const tmpPair = inst1.makeRingI32!(alloc, 2) as RingPair<number>;
          const { tx: tTmp, rx: rTmp } = inst1[CONSUME_OWNED_STRUCT_SYMBOL]!(tmpPair) as {
            tx: RingTx<number>;
            rx: RingRx<number>;
          };
          tTmp.push(123);
          const xfer: unknown[] = [];
          const tok = inst1[PACK_HANDLE_SYMBOL]!(rTmp, xfer);
          // Reclaim unread token without ever unpacking!
          inst1[RECLAIM_RING_TOKEN_SYMBOL]!(tok);
          tTmp.dispose();
          return undefined;
        });
      }
      if (a.op === "dropTx") {
        return captureOutcome(() => {
          tx.dispose();
          return undefined;
        });
      }
      if (a.op === "dropRx") {
        return captureOutcome(() => {
          rx.dispose();
          return undefined;
        });
      }
      if (a.op === "transferRxToSecond") {
        return captureOutcome(() => {
          const xfer: unknown[] = [];
          const tok = inst1[PACK_HANDLE_SYMBOL]!(rx, xfer);
          rx = inst2[UNPACK_HANDLE_SYMBOL]!(tok) as RingRx<number>;
          allHandles.push(rx);
          rxOnSecond = true;
          return undefined;
        });
      }
      if (a.op === "transferTxToSecond") {
        return captureOutcome(() => {
          const xfer: unknown[] = [];
          const tok = inst1[PACK_HANDLE_SYMBOL]!(tx, xfer);
          tx = inst2[UNPACK_HANDLE_SYMBOL]!(tok) as RingTx<number>;
          allHandles.push(tx);
          txOnSecond = true;
          return undefined;
        });
      }
      if (a.op === "push") {
        const v = nextVal;
        const inst = txOnSecond ? inst2 : inst1;
        const out = captureOutcome(() =>
          a.via === "managed" ? tx.push(v) : (inst.ringPushRt!(tx, v) as boolean),
        );
        if (out.kind === "ok" && out.value === true) nextVal++;
        return out;
      }
      const inst = rxOnSecond ? inst2 : inst1;
      return captureOutcome(() =>
        a.via === "managed" ? rx.pop() : (inst.ringPopRt!(rx) as number | undefined),
      );
    },
    checkInvariants(s) {
      const exp1 = (s.txAlive && !s.txOnSecond ? 1 : 0) + (s.rxAlive && !s.rxOnSecond ? 1 : 0);
      const exp2 = (s.txAlive && s.txOnSecond ? 1 : 0) + (s.rxAlive && s.rxOnSecond ? 1 : 0);
      const e1 = checkAllocAccounting(inst1, exp1);
      if (e1) return `inst1 ${e1}`;
      const e2 = checkAllocAccounting(inst2, exp2);
      if (e2) return `inst2 ${e2}`;
      return undefined;
    },
    dispose(clean) {
      for (const h of allHandles) h.dispose();
      if (clean) {
        const e1 = checkAllocAccounting(inst1, 0);
        if (e1) throw new Error(`teardown leak on ${name} inst1: ${e1}`);
        const e2 = checkAllocAccounting(inst2, 0);
        if (e2) throw new Error(`teardown leak on ${name} inst2: ${e2}`);
      }
    },
  };
}

export function registerRingSpscSuite(getFixtures: () => CompiledMbtFixtures, vt: VitestApi): void {
  const { describe, expect, test } = vt;
  describe("Suite 7: Ring<i32> non-COI credit-based MessagePort SPSC & C/Wasm parity state machine", () => {
    test("exhaustive BFS + seeded random MBT: non-COI credit conservation, batched acks (cap=1,4,8), drain-flush, multi-hop repack, and zero leaks", () => {
      const fixtures = getFixtures();
      const makeWitnesses = () => ({
        pushBackpressure: 0,
        popValue: 0,
        splitPackRx: 0,
        splitPackTx: 0,
        deliverData: 0,
        deliverAck: 0,
        repackTx: 0,
        repackRx: 0,
        batchedAckGe2: 0,
        repackWithUnacked: 0,
      });

      const makeTrackedTarget = (cap: number, w: ReturnType<typeof makeWitnesses>) => {
        let curState = makeCreditRingModel(cap, "random").init();
        const inner = makeCreditRingTarget(fixtures, cap, (ev) => {
          if (ev in w) (w as Record<string, number>)[ev]!++;
        });
        return {
          ...inner,
          exec(a: CreditRingAction) {
            if (a.op === "repackRx" && curState.rxUnacked > 0) w.repackWithUnacked++;
            if (a.op === "deliverAck" && (curState.wireAck[0] ?? 0) >= 2) w.batchedAckGe2++;
            const { next } = makeCreditRingModel(cap, "random").step(curState, a);
            const out = inner.exec(a);
            curState = next;
            return out;
          },
        };
      };

      // 1. cap=1 BFS (tightest credit bound: 1 item in flight at any instant!)
      const w1 = makeWitnesses();
      const bfs1 = runExhaustiveMbt(
        makeCreditRingModel(1, "bfs"),
        () => [makeTrackedTarget(1, w1)],
        { maxDepth: 5, maxStates: 90, coverEdges: true, maxReplayTraces: 450 },
      );
      expect(bfs1.leavesTruncated).toBe(false);
      expect(w1.pushBackpressure).toBeGreaterThan(0);
      expect(w1.splitPackRx).toBeGreaterThan(0);
      expect(w1.splitPackTx).toBeGreaterThan(0);
      expect(w1.deliverData).toBeGreaterThan(0);
      expect(w1.deliverAck).toBeGreaterThan(0);
      expect(w1.repackTx).toBeGreaterThan(0);
      expect(w1.repackRx).toBeGreaterThan(0);

      // 2. cap=8 BFS + random (ackThreshold = 2! Exercises batched ack >= 2 AND multi-hop repackRx with unacked > 0!)
      const w8 = makeWitnesses();
      const bfs8 = runExhaustiveMbt(
        makeCreditRingModel(8, "bfs"),
        () => [makeTrackedTarget(8, w8)],
        { maxDepth: 5, maxStates: 110, coverEdges: true, maxReplayTraces: 500 },
      );
      expect(bfs8.leavesTruncated).toBe(false);
      expect(bfs8.statesExplored).toBeGreaterThanOrEqual(40);

      const randW8 = makeWitnesses();
      const rand8 = runRandomMbt(
        makeCreditRingModel(8, "random"),
        () => [makeTrackedTarget(8, randW8)],
        {
          seeds: Array.from({ length: 24 }, (_, i) => 7501 + i),
          steps: 55,
        },
      );
      expect(rand8.totalSteps).toBe(24 * 55);
      expect(randW8.pushBackpressure).toBeGreaterThan(0);
      expect(randW8.popValue).toBeGreaterThan(0);
      expect(randW8.splitPackRx).toBeGreaterThan(0);
      expect(randW8.splitPackTx).toBeGreaterThan(0);
      expect(randW8.deliverData).toBeGreaterThan(0);
      expect(randW8.deliverAck).toBeGreaterThan(0);
      expect(randW8.repackTx).toBeGreaterThan(0);
      expect(randW8.repackRx).toBeGreaterThan(0);
      expect(randW8.batchedAckGe2).toBeGreaterThan(0);
      expect(randW8.repackWithUnacked).toBeGreaterThan(0);

      // 3. cap=4 random walks
      const randW4 = makeWitnesses();
      const rand4 = runRandomMbt(
        makeCreditRingModel(4, "random"),
        () => [makeTrackedTarget(4, randW4)],
        {
          seeds: Array.from({ length: 16 }, (_, i) => 7601 + i),
          steps: 50,
        },
      );
      expect(rand4.totalSteps).toBe(16 * 50);
      expect(randW4.pushBackpressure).toBeGreaterThan(0);
      expect(randW4.deliverAck).toBeGreaterThan(0);
    }, 25_000);

    test("C (TriadRing) vs Wasm (COI SAB) differential BFS + random MBT AND real unmocked Node MessageChannel non-COI stress", async () => {
      const fixtures = getFixtures();
      const bfsStats = runExhaustiveMbt(
        makeRingCoreModel(2, "bfs"),
        () => [
          makeRingCoreTarget("C(TriadRing)", fixtures.cAddon, 2),
          makeRingCoreTarget("Wasm(SAB)", fixtures.wasmAddon, 2),
        ],
        { maxDepth: 5, maxStates: 80, coverEdges: true, maxReplayTraces: 350 },
      );
      expect(bfsStats.leavesTruncated).toBe(false);
      expect(bfsStats.statesExplored).toBeGreaterThanOrEqual(25);

      const randStats = runRandomMbt(
        makeRingCoreModel(4, "random"),
        () => [
          makeRingCoreTarget("C(TriadRing)", fixtures.cAddon, 4),
          makeRingCoreTarget("Wasm(SAB)", fixtures.wasmAddon, 4),
        ],
        {
          seeds: Array.from({ length: 16 }, (_, i) => 7701 + i),
          steps: 40,
        },
      );
      expect(randStats.totalSteps).toBe(16 * 40);

      // Real (unmocked!) Node MessageChannel end-to-end non-COI credit backpressure & drain check (cap=4 & cap=8).
      for (const cap of [4, 8] as const) {
        const instA = instantiateWasmModule(fixtures.wasmBytes, fixtures.wasmSchema, {
          trap,
          forceMessagePortRing: true,
        });
        const instB = instantiateWasmModule(fixtures.wasmBytes, fixtures.wasmSchema, {
          trap,
          forceMessagePortRing: true,
        });
        const alloc = createHostAlloc();
        const pair = instA.makeRingI32!(alloc, cap) as RingPair<number>;
        const { tx, rx: rxLocal } = instA[CONSUME_OWNED_STRUCT_SYMBOL]!(pair) as {
          tx: RingTx<number>;
          rx: RingRx<number>;
        };
        const xfer: unknown[] = [];
        const tok = instA[PACK_HANDLE_SYMBOL]!(rxLocal, xfer);
        const rx = instB[UNPACK_HANDLE_SYMBOL]!(tok) as RingRx<number>;
        try {
          const N = 40;
          let sent = 0;
          let backpressureHits = 0;
          const got: number[] = [];
          const deadline = Date.now() + 5000;
          while (got.length < N) {
            if (Date.now() > deadline) throw new Error(`real MessageChannel Ring(cap=${cap}) stalled at got=${got.length}/${N}`);
            while (sent < N) {
              if (tx.push(sent + 1)) {
                sent++;
              } else {
                backpressureHits++;
                break;
              }
            }
            for (;;) {
              const v = rx.pop();
              if (v === undefined) break;
              got.push(v);
            }
            if (got.length < N) {
              await new Promise((r) => setTimeout(r, 0));
            }
          }
          expect(backpressureHits).toBeGreaterThan(0);
          expect(got).toEqual(Array.from({ length: N }, (_, i) => i + 1));
        } finally {
          tx.dispose();
          rx.dispose();
        }
        expect(checkAllocAccounting(instA, 0)).toBeUndefined();
        expect(checkAllocAccounting(instB, 0)).toBeUndefined();
      }

      // Non-COI (mode="port") unread Ring token reclamation (both rx and tx tokens + idempotent double reclaim + peer drop)
      for (const packKind of ["rx", "tx"] as const) {
        const inst = instantiateWasmModule(fixtures.wasmBytes, fixtures.wasmSchema, {
          trap,
          forceMessagePortRing: true,
        });
        const alloc = createHostAlloc();
        const pair = inst.makeRingI32!(alloc, 4) as RingPair<number>;
        const { tx, rx } = inst[CONSUME_OWNED_STRUCT_SYMBOL]!(pair) as {
          tx: RingTx<number>;
          rx: RingRx<number>;
        };
        expect(tx.push(11)).toBe(true);
        expect(tx.push(22)).toBe(true);
        const xfer: unknown[] = [];
        const tok = inst[PACK_HANDLE_SYMBOL]!(packKind === "rx" ? rx : tx, xfer);
        inst[RECLAIM_RING_TOKEN_SYMBOL]!(tok);
        inst[RECLAIM_RING_TOKEN_SYMBOL]!(tok); // idempotent double reclaim!
        if (packKind === "rx") {
          tx.dispose();
        } else {
          // Even after packed tx token is reclaimed, rx still drains the 2 items pushed before pack!
          expect(rx.pop()).toBe(11);
          expect(rx.pop()).toBe(22);
          expect(rx.pop()).toBeUndefined();
          rx.dispose();
        }
        expect(checkAllocAccounting(inst, 0)).toBeUndefined();
      }

      // Wrapped-around local buffer split (both rx & tx), simultaneous pack-both before unpack,
      // push before rx unpack, AND wrapped-around rxPort repack with unacked > 0 on real Node MessageChannel!
      {
        const inst0 = instantiateWasmModule(fixtures.wasmBytes, fixtures.wasmSchema, { trap, forceMessagePortRing: true });
        const inst1 = instantiateWasmModule(fixtures.wasmBytes, fixtures.wasmSchema, { trap, forceMessagePortRing: true });
        const inst2 = instantiateWasmModule(fixtures.wasmBytes, fixtures.wasmSchema, { trap, forceMessagePortRing: true });
        const alloc = createHostAlloc();
        const pair = inst0.makeRingI32!(alloc, 8) as RingPair<number>;
        const { tx: tx0, rx: rx0 } = inst0[CONSUME_OWNED_STRUCT_SYMBOL]!(pair) as { tx: RingTx<number>; rx: RingRx<number> };
        // Advance local ring head/tail past cap=8 so localBuf wraps around index 0!
        for (let i = 1; i <= 6; i++) expect(tx0.push(i)).toBe(true);
        for (let i = 1; i <= 5; i++) expect(rx0.pop()).toBe(i);
        for (let i = 7; i <= 11; i++) expect(tx0.push(i)).toBe(true); // localBuf = [6,7,8,9,10,11] wrapped!
        const tokRx = inst0[PACK_HANDLE_SYMBOL]!(rx0, []);
        const tokTx = inst0[PACK_HANDLE_SYMBOL]!(tx0, []);
        const tx1 = inst1[UNPACK_HANDLE_SYMBOL]!(tokTx) as RingTx<number>;
        // Push 2 more BEFORE rx is unpacked -> hits full cap=8 credit limit!
        expect(tx1.push(12)).toBe(true);
        expect(tx1.push(13)).toBe(true);
        expect(tx1.push(14)).toBe(false);
        let rxActive = inst2[UNPACK_HANDLE_SYMBOL]!(tokRx) as RingRx<number>;
        try {
          // Wait for 12,13 to arrive on rxPort, pop 7 items (wrapping rxPort head past 0 -> leaves 13 + unacked=1 at cap=8!), then repackRx!
          const deadline = Date.now() + 5000;
          const got: number[] = [];
          while (got.length < 7) {
            if (Date.now() > deadline) throw new Error("wrapped rxPort test stalled before repack");
            const v = rxActive.pop();
            if (v !== undefined) got.push(v);
            else await new Promise((r) => setTimeout(r, 0));
          }
          expect(got).toEqual([6, 7, 8, 9, 10, 11, 12]);
          // Repack rx with 1 buffered item (13) and unacked=1 back onto inst0!
          const tokRx2 = inst2[PACK_HANDLE_SYMBOL]!(rxActive, []);
          rxActive = inst0[UNPACK_HANDLE_SYMBOL]!(tokRx2) as RingRx<number>;
          expect(rxActive.pop()).toBe(13);
          // Drain-flush ack must unblock tx1!
          let pushed14 = false;
          while (!pushed14) {
            if (Date.now() > deadline) throw new Error("wrapped rxPort repack ack stalled");
            if (tx1.push(14)) pushed14 = true;
            else await new Promise((r) => setTimeout(r, 0));
          }
          let got14: number | undefined;
          while (got14 === undefined) {
            if (Date.now() > deadline) throw new Error("wrapped rxPort final pop stalled");
            got14 = rxActive.pop();
            if (got14 === undefined) await new Promise((r) => setTimeout(r, 0));
          }
          expect(got14).toBe(14);
        } finally {
          tx1.dispose();
          rxActive.dispose();
        }
        expect(checkAllocAccounting(inst0, 0)).toBeUndefined();
        expect(checkAllocAccounting(inst1, 0)).toBeUndefined();
        expect(checkAllocAccounting(inst2, 0)).toBeUndefined();
      }

      // Corrupted Wasm Ring tokens must trap T003 cleanly (no uncaught RangeError, zero leaks) for both port & sab modes!
      {
        const instA = instantiateWasmModule(fixtures.wasmBytes, fixtures.wasmSchema, { trap, forceMessagePortRing: true });
        const instB = instantiateWasmModule(fixtures.wasmBytes, fixtures.wasmSchema, { trap, forceMessagePortRing: true });
        const alloc = createHostAlloc();
        const portMutations: readonly ((t: Record<string, unknown>) => void)[] = [
          (t) => { t.initialCount = 10; t.initialBuf = new ArrayBuffer(40); },
          (t) => { t.cap = 3; },
          (t) => { t.elemSize = 1; },
          (t) => { t.initialCount = 0; t.initialUnacked = 1; },
          (t) => { t.initialCount = 1; t.initialBuf = new ArrayBuffer(2); },
        ];
        for (const mutate of portMutations) {
          const pair = instA.makeRingI32!(alloc, 2) as RingPair<number>;
          const { tx, rx } = instA[CONSUME_OWNED_STRUCT_SYMBOL]!(pair) as { tx: RingTx<number>; rx: RingRx<number> };
          const tok = instA[PACK_HANDLE_SYMBOL]!(rx, []) as Record<string, unknown>;
          mutate(tok);
          expect(captureOutcome(() => instB[UNPACK_HANDLE_SYMBOL]!(tok))).toEqual(trapped("T003"));
          instA[RECLAIM_RING_TOKEN_SYMBOL]!(tok);
          tx.dispose();
        }
        // Corrupted tx token (initialInFlight > cap)
        {
          const pair = instA.makeRingI32!(alloc, 2) as RingPair<number>;
          const { tx, rx } = instA[CONSUME_OWNED_STRUCT_SYMBOL]!(pair) as { tx: RingTx<number>; rx: RingRx<number> };
          const tok = instA[PACK_HANDLE_SYMBOL]!(tx, []) as Record<string, unknown>;
          tok.initialInFlight = 5;
          expect(captureOutcome(() => instB[UNPACK_HANDLE_SYMBOL]!(tok))).toEqual(trapped("T003"));
          instA[RECLAIM_RING_TOKEN_SYMBOL]!(tok);
          rx.dispose();
        }
        expect(checkAllocAccounting(instA, 0)).toBeUndefined();
        expect(checkAllocAccounting(instB, 0)).toBeUndefined();

        // Corrupted SAB token (truncated SharedArrayBuffer & wrong elemSize)
        const sabA = fixtures.wasmAddon.createInstance({ trap });
        const sabB = fixtures.wasmAddon.createInstance({ trap });
        const sabPair = sabA.makeRingI32!(alloc, 4) as RingPair<number>;
        const { tx: sTx, rx: sRx } = sabA[CONSUME_OWNED_STRUCT_SYMBOL]!(sabPair) as { tx: RingTx<number>; rx: RingRx<number> };
        const sabTok = sabA[PACK_HANDLE_SYMBOL]!(sRx, []) as Record<string, unknown>;
        const badSabTok = { ...sabTok, sab: new SharedArrayBuffer(192) }; // too small for 4*4B data!
        expect(captureOutcome(() => sabB[UNPACK_HANDLE_SYMBOL]!(badSabTok))).toEqual(trapped("T003"));
        const badElemTok = { ...sabTok, elemSize: 1 };
        expect(captureOutcome(() => sabB[UNPACK_HANDLE_SYMBOL]!(badElemTok))).toEqual(trapped("T003"));
        sabA[RECLAIM_RING_TOKEN_SYMBOL]!(sabTok);
        sTx.dispose();
        expect(checkAllocAccounting(sabA, 0)).toBeUndefined();
        expect(checkAllocAccounting(sabB, 0)).toBeUndefined();
      }
    }, 25_000);
  });
}
