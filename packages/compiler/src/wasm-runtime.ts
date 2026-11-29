// Zero-Node-dependency (`node:*`-free, compiler/tsgo-free, Browser/AudioWorklet-ready) Wasm JS host runtime.
// Provides full Node-API parity: unforgeable WeakMap handle identity, parent-bound views, FinalizationRegistry
// cleanup, 2-phase getter-reentrancy-safe wrappers, T003/T008/T013 checks, and live_allocs instrumentation.
import type { AllocStats, Pos, TrapCode, trap } from "@triad/core";
import {
  cLayoutKey,
  canonicalStrictTypeKey,
  handleT,
  isMaterializableHandleType,
  isOwnedStrictType,
  optionT,
  unwrapBorrow,
  vecT,
  type StrictType,
} from "./strict-types.ts";

export const LIVE_ALLOCS_SYMBOL = Symbol.for("triad.liveAllocs");
export const LIVE_MANAGED_HANDLES_SYMBOL = Symbol.for("triad.liveManagedHandles");
export const CHECK_SLICE_OVERLAP_SYMBOL = Symbol.for("triad.checkSliceOverlap");
export const ALLOC_STATS_SYMBOL = Symbol.for("triad.allocStats");
export const ALLOC_LEAK_SITES_SYMBOL = Symbol.for("triad.allocLeakSites");
export const SET_ALLOC_BUDGET_SYMBOL = Symbol.for("triad.setAllocBudget");
export const CHECK_TRAP_BUS_SYMBOL = Symbol.for("triad.checkTrapBus");
export const TRAP_BUS_PTR_SYMBOL = Symbol.for("triad.trapBusPtr");
export const RETAIN_TRAP_BUS_SYMBOL = Symbol.for("triad.retainTrapBus");
export const RELEASE_TRAP_BUS_SYMBOL = Symbol.for("triad.releaseTrapBus");
export const CONSUME_OWNED_STRUCT_SYMBOL = Symbol.for("triad.consumeOwnedStruct");
export const OWNS_HANDLE_SYMBOL = Symbol.for("triad.ownsHandle");
export const PACK_HANDLE_SYMBOL = Symbol.for("triad.packHandle");
export const UNPACK_HANDLE_SYMBOL = Symbol.for("triad.unpackHandle");
export const RECLAIM_RING_TOKEN_SYMBOL = Symbol.for("triad.reclaimRingToken");
export const RT_KERNEL_SYMBOL = Symbol.for("triad.rtKernel");
export const MATERIALIZE_NATIVE_SYMBOL = Symbol.for("triad.materializeNative");
export const DISPOSE_IF_OWNED_SYMBOL = Symbol.for("triad.disposeIfOwned");
export const MUT_CONTROL_SYMBOL = Symbol.for("triad.mutControl");

export interface MutReachedSnapshot {
  readonly steps: number;
  readonly fns: readonly number[];
  readonly mutants: readonly number[];
}

export interface MutControl {
  readonly arm: (mId: number, stepLimit: number, recording: boolean, watchFn?: number) => void;
  readonly readReached: () => MutReachedSnapshot;
}

export interface AllocLeakSite {
  readonly bytes: number;
  readonly file: string;
  readonly line: number;
  readonly col: number;
}

export interface AllocBudgetPrev {
  readonly prevLiveLimit: number;
  readonly prevTotalLimit: number;
  readonly prevForbidAny: boolean;
}

export type NativeInstance = {
  readonly [LIVE_ALLOCS_SYMBOL]: () => number;
  readonly [LIVE_MANAGED_HANDLES_SYMBOL]: () => number;
  readonly [CHECK_SLICE_OVERLAP_SYMBOL]: (
    a: unknown,
    b: unknown,
    file?: string,
    line?: number,
    col?: number,
  ) => void;
  readonly [ALLOC_STATS_SYMBOL]: () => AllocStats;
  readonly [ALLOC_LEAK_SITES_SYMBOL]: () => AllocLeakSite[];
  readonly [SET_ALLOC_BUDGET_SYMBOL]: (
    liveLimit: number,
    totalLimit: number,
    forbidAny: boolean,
  ) => AllocBudgetPrev;
  readonly [CHECK_TRAP_BUS_SYMBOL]?: () => void;
  readonly [TRAP_BUS_PTR_SYMBOL]?: bigint;
  readonly [RETAIN_TRAP_BUS_SYMBOL]?: () => bigint;
  readonly [RELEASE_TRAP_BUS_SYMBOL]?: () => void;
  readonly [CONSUME_OWNED_STRUCT_SYMBOL]?: (handle: unknown) => Record<string, unknown>;
  readonly [OWNS_HANDLE_SYMBOL]?: (handle: unknown) => boolean;
  readonly [PACK_HANDLE_SYMBOL]?: (handle: unknown, transferList: unknown[]) => unknown;
  readonly [UNPACK_HANDLE_SYMBOL]?: (token: unknown) => unknown;
  readonly [RECLAIM_RING_TOKEN_SYMBOL]?: (token: unknown) => void;
  readonly [RT_KERNEL_SYMBOL]?: (id: string) => unknown;
  readonly [MATERIALIZE_NATIVE_SYMBOL]?: (nativeKey: string, payload: unknown) => unknown;
  readonly [DISPOSE_IF_OWNED_SYMBOL]?: (handle: unknown) => void;
  readonly [MUT_CONTROL_SYMBOL]?: MutControl;
  readonly triad_live_allocs: () => number;
  readonly triad_live_managed_handles: () => number;
  readonly triad_check_slice_overlap: (
    a: unknown,
    b: unknown,
    file?: string,
    line?: number,
    col?: number,
  ) => void;
} & Record<string, (...args: unknown[]) => unknown>;

export interface NativeAddon {
  createInstance(opts?: {
    readonly trap?: typeof trap;
    readonly trapBusPtr?: bigint;
    readonly forceMessagePortRing?: boolean;
    readonly containerIdBase?: number;
    readonly onMutTimeout?: (msg: string, pos?: Pos) => never;
    readonly onOwnRequires?: (msg: string, pos?: Pos) => never;
  }): NativeInstance;
}

export interface AsyncNativeAddon {
  createInstance(opts?: InstantiateWasmOptions): Promise<NativeInstance>;
}

export type WasmHandleKind = "vec" | "slice" | "pool" | "arena" | "ownedStruct" | "ringTx" | "ringRx";

export type WasmLayoutMetaSpec =
  | {
      readonly k: "handle";
      readonly sizeIdx: number;
      readonly poolIdIdx: number;
      readonly indexIdx: number;
      readonly genIdx: number;
    }
  | {
      readonly k: "arenaBuf";
      readonly sizeIdx: number;
      readonly arenaIdIdx: number;
      readonly offsetIdx: number;
      readonly lenIdx: number;
      readonly depthIdx: number;
      readonly genIdx: number;
    }
  | {
      readonly k: "arenaMark";
      readonly sizeIdx: number;
      readonly arenaIdIdx: number;
      readonly offsetIdx: number;
      readonly depthIdx: number;
      readonly genIdx: number;
    }
  | {
      readonly k: "slice";
      readonly sizeIdx: number;
      readonly dataIdx: number;
      readonly lenIdx: number;
      readonly elemSizeIdx: number;
      readonly vecLayoutId: number;
    }
  | {
      readonly k: "vec";
      readonly sizeIdx: number;
      readonly dataIdx: number;
      readonly lenIdx: number;
      readonly capIdx: number;
      readonly elemSizeIdx: number;
    }
  | {
      readonly k: "pool";
      readonly sizeIdx: number;
      readonly bufIdx: number;
      readonly lenIdx: number;
      readonly capIdx: number;
      readonly freeTopIdx: number;
      readonly idIdx: number;
      readonly allocBytesIdx: number;
    }
  | {
      readonly k: "arena";
      readonly sizeIdx: number;
      readonly bufIdx: number;
      readonly capIdx: number;
      readonly offsetIdx: number;
      readonly depthIdx: number;
      readonly idIdx: number;
    }
  | {
      readonly k: "ringTx" | "ringRx";
      readonly sizeIdx: number;
      readonly ringIdIdx: number;
      readonly capIdx: number;
      readonly elemSizeIdx: number;
    }
  | {
      readonly k: "record";
      readonly sizeIdx: number;
      readonly fieldOffsetIdxs: readonly number[];
    }
  | {
      readonly k: "option";
      readonly sizeIdx: number;
      readonly someIdx: number;
      readonly valIdx: number;
    }
  | {
      readonly k: "result";
      readonly sizeIdx: number;
      readonly tagIdx: number;
      readonly okIdx: number;
      readonly errIdx: number;
    }
  | {
      readonly k: "taggedUnion";
      readonly sizeIdx: number;
      readonly tagIdx: number;
      readonly variantFieldOffsetIdxs: readonly (readonly number[])[];
    };

export interface WasmHandleClassSchema {
  readonly classId: number;
  readonly key: string;
  readonly kind: WasmHandleKind;
  readonly layoutId: number;
  readonly ty: StrictType;
  readonly label: string;
  readonly payloadSizeIdx: number;
  readonly compatTargets: readonly number[];
  readonly mutCompatTargets: readonly number[];
  readonly hasMutableOwnedField: boolean;
  readonly containsVec: boolean;
  readonly isSend?: boolean;
  readonly sliceClassId?: number;
  readonly vecLayoutId?: number;
  readonly elemSizeIdx?: number;
  readonly optElemSizeIdx?: number;
  readonly handleSizeIdx?: number;
  readonly optHandleSizeIdx?: number;
  readonly isOptionElem?: boolean;
}

export interface WasmFnParamSchema {
  readonly ty: StrictType;
  readonly mode: "value" | "ref" | "mut";
  readonly offsetIdx: number;
}

export interface WasmFnSchema {
  readonly index: number;
  readonly name: string;
  readonly exportName: string;
  readonly params: readonly WasmFnParamSchema[];
  readonly argsSizeIdx: number;
  readonly ret: StrictType;
  readonly retSizeIdx: number;
}

export interface WasmRtAudioKernelSchema {
  readonly id: string;
  readonly initFn: string;
  readonly renderFn: string;
  readonly freeFn: string;
  readonly stateType: StrictType;
  readonly stateSizeIdx: number;
  readonly stateOffsetIdx?: number;
}

export interface WasmModuleSchema {
  readonly metaLen: number;
  readonly layoutIdByKey: Readonly<Record<string, number>>;
  readonly layouts: Readonly<Record<number, WasmLayoutMetaSpec>>;
  readonly handleClassIdByKey: Readonly<Record<string, number>>;
  readonly handleClasses: readonly WasmHandleClassSchema[];
  readonly fns: readonly WasmFnSchema[];
  readonly hasArena: boolean;
  readonly rtAudioKernels?: readonly WasmRtAudioKernelSchema[];
}

interface WasmMemory {
  readonly buffer: ArrayBuffer;
}
export interface WasmModule {}
interface WasmInstance {
  readonly exports: Record<string, unknown>;
}
interface WasmGlobal {
  readonly Module: new (bytes: Uint8Array) => WasmModule;
  readonly Instance: new (
    mod: WasmModule,
    imports?: Record<string, Record<string, unknown>>,
  ) => WasmInstance;
  readonly compile: (bytes: Uint8Array) => Promise<WasmModule>;
  readonly instantiate: (
    mod: WasmModule,
    imports?: Record<string, Record<string, unknown>>,
  ) => Promise<WasmInstance>;
}

interface TextDecoderLike {
  decode(input: Uint8Array): string;
}

interface TextDecoderCtor {
  new (label: string): TextDecoderLike;
}

export type WasmModuleSource = WasmModule | ArrayBuffer | ArrayBufferView;

export interface CreateWasmAddonOptions {
  /** Optional custom wrapper for `WebAssembly.Instance` construction errors (used by Node build layer). */
  readonly wrapInstantiateError?: (error: unknown) => Error;
}

export interface InstantiateWasmOptions {
  readonly trap?: typeof trap;
  readonly forceMessagePortRing?: boolean;
  readonly containerIdBase?: number;
}

interface WasmRawExports {
  readonly memory: WasmMemory;
  readonly triad_wasm_meta_ptr: () => number;
  readonly triad_wasm_init: () => void;
  readonly triad_wasm_set_container_id_base?: (base: number) => void;
  readonly triad_wasm_alloc: (size: number) => number;
  readonly triad_wasm_free: (ptr: number) => void;
  readonly triad_wasm_live_allocs: () => bigint;
  readonly triad_wasm_live_managed_handles: () => bigint;
  readonly triad_wasm_add_managed_handles: (delta: bigint) => void;
  readonly triad_wasm_live_bytes: () => bigint;
  readonly triad_wasm_peak_bytes: () => bigint;
  readonly triad_wasm_total_allocs: () => bigint;
  readonly triad_wasm_total_alloc_bytes: () => bigint;
  readonly triad_wasm_total_reallocs: () => bigint;
  readonly triad_wasm_budget_live_limit: () => bigint;
  readonly triad_wasm_budget_total_limit: () => bigint;
  readonly triad_wasm_budget_forbid_alloc: () => number;
  readonly triad_wasm_set_alloc_budget: (liveLim: bigint, totalLim: bigint, forbidAny: number) => void;
  readonly triad_wasm_alloc_sites_len: () => number;
  readonly triad_wasm_alloc_site_bytes: (i: number) => bigint;
  readonly triad_wasm_alloc_site_file: (i: number) => number;
  readonly triad_wasm_alloc_site_line: (i: number) => number;
  readonly triad_wasm_alloc_site_col: (i: number) => number;
  readonly triad_wasm_trap_code: () => number;
  readonly triad_wasm_trap_line: () => number;
  readonly triad_wasm_trap_col: () => number;
  readonly triad_wasm_trap_msg: () => number;
  readonly triad_wasm_trap_file: () => number;
  readonly triad_wasm_clear_trap: () => void;
  readonly triad_wasm_drop_by_layout: (layoutId: number, ptr: number) => void;
  readonly triad_wasm_count_allocs_by_layout: (layoutId: number, ptr: number) => bigint;
  readonly triad_wasm_ring_untrack?: (ringId: number, isTx: number, cap: number, elemSize: number) => void;
  readonly triad_wasm_ring_track?: (ringId: number, isTx: number, cap: number, elemSize: number) => void;
  readonly [key: string]: unknown;
}

interface WasmHandleState {
  readonly kind: WasmHandleKind;
  readonly classId: number;
  readonly layoutId: number;
  readonly elemSize: number;
  readonly sliceOffset: number;
  readonly sliceLen: number;
  epoch: number;
  sliceEpoch: number;
  readonly isView: boolean;
  alive: boolean;
  readonly payloadSize: number;
  ownedAllocs: number;
  readonly ctx: WasmInstanceRuntime;
  readonly root: WasmHandleState;
  /** Strong JS ref to the root JS handle object (ONLY set on view handles, never on roots, so FinalizationRegistry heldValue never retains the root!). */
  rootHandle?: object;
  payloadPtr: number;
  readonly label: string;
}

interface PendingMoveMarker {
  readonly __move: true;
  readonly handle: WasmHandleState;
}

interface BorrowRecord {
  readonly root: WasmHandleState;
  readonly containerPtr: number;
  readonly containerBytes: number;
  readonly slicePtr: number;
  readonly sliceBytes: number;
  readonly isMut: boolean;
  readonly isSlice: boolean;
}

interface WasmInstanceRuntime {
  readonly exports: WasmRawExports;
  readonly finalizer: FinalizationRegistry<WasmHandleState>;
  readonly throwTrap: (code: TrapCode, msg: string, pos?: Pos) => never;
  readonly bumpEpoch: (cur: number) => number;
  readonly isHandleValid: (h: WasmHandleState) => boolean;
}

const WasmApi = (globalThis as unknown as { readonly WebAssembly: WasmGlobal }).WebAssembly;
const NATIVE_HANDLE_SYMBOL: symbol = Symbol.for("triad.nativeHandle");

function decodeUtf8Fallback(bytes: Uint8Array): string {
  // Exact WHATWG Encoding Standard UTF-8 decoder state machine (matches TextDecoder("utf-8")).
  let out = "";
  let cp = 0;
  let seen = 0;
  let needed = 0;
  let lower = 0x80;
  let upper = 0xbf;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!;
    if (needed === 0) {
      if (b < 0x80) {
        out += String.fromCharCode(b);
      } else if (b >= 0xc2 && b <= 0xdf) {
        needed = 1;
        cp = b & 0x1f;
      } else if (b >= 0xe0 && b <= 0xef) {
        if (b === 0xe0) lower = 0xa0;
        else if (b === 0xed) upper = 0x9f;
        needed = 2;
        cp = b & 0x0f;
      } else if (b >= 0xf0 && b <= 0xf4) {
        if (b === 0xf0) lower = 0x90;
        else if (b === 0xf4) upper = 0x8f;
        needed = 3;
        cp = b & 0x07;
      } else {
        out += "\uFFFD";
      }
      continue;
    }
    if (b < lower || b > upper) {
      cp = 0;
      needed = 0;
      seen = 0;
      lower = 0x80;
      upper = 0xbf;
      out += "\uFFFD";
      i--;
      continue;
    }
    lower = 0x80;
    upper = 0xbf;
    cp = (cp << 6) | (b & 0x3f);
    seen++;
    if (seen === needed) {
      out += cp <= 0xffff ? String.fromCharCode(cp) : String.fromCodePoint(cp);
      cp = 0;
      needed = 0;
      seen = 0;
    }
  }
  if (needed !== 0) out += "\uFFFD";
  return out;
}

const TextDecoderApi = (globalThis as unknown as { readonly TextDecoder?: TextDecoderCtor })
  .TextDecoder;
const UTF8_DECODER = TextDecoderApi ? new TextDecoderApi("utf-8") : undefined;
const decodeUtf8 = (bytes: Uint8Array): string =>
  UTF8_DECODER ? UTF8_DECODER.decode(bytes) : decodeUtf8Fallback(bytes);

const I64_MIN = -9223372036854775808n;
const I64_MAX = 9223372036854775807n;
const U64_MAX = 18446744073709551615n;

const INT_BOUNDS: Readonly<Record<string, readonly [number, number]>> = {
  i8: [-128, 127],
  i16: [-32768, 32767],
  i32: [-2147483648, 2147483647],
  u8: [0, 255],
  u16: [0, 65535],
  u32: [0, 4294967295],
  usize: [0, 4294967295],
};

function rangesOverlap(a0: number, lenA: number, b0: number, lenB: number): boolean {
  if (lenA === 0 || lenB === 0) return false;
  return a0 < b0 + lenB && b0 < a0 + lenA;
}

function isCompiledWasmModuleCheck(source: WasmModuleSource): source is WasmModule {
  return (
    source instanceof WasmApi.Module ||
    (typeof source === "object" &&
      source !== null &&
      Object.prototype.toString.call(source) === "[object WebAssembly.Module]")
  );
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

interface WasmRingHostTable {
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

function createWasmRingHostTable(forceMessagePortRing: boolean): WasmRingHostTable {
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
  const RING_HDR_BYTES = 192;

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
            entry.data.set(getU8().subarray(ptr, ptr + es), idx * es);
          }
          Atomics.store(entry.ctrl, 16, (tail + 1) | 0);
          return 1;
        }
        if (entry.mode === "local") {
          if (((entry.tail - entry.head) >>> 0) >= entry.cap) return 0;
          const idx = entry.tail & entry.mask;
          if (es > 0) {
            entry.buf.set(getU8().subarray(ptr, ptr + es), idx * es);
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
            getU8().set(entry.data.subarray(idx * es, (idx + 1) * es), ptr);
          }
          Atomics.store(entry.ctrl, 0, (head + 1) | 0);
          return 1;
        }
        if (entry.mode === "local") {
          if (entry.head === entry.tail) return 0;
          const idx = entry.head & entry.mask;
          if (es > 0) {
            getU8().set(entry.buf.subarray(idx * es, (idx + 1) * es), ptr);
          }
          entry.head = (entry.head + 1) >>> 0;
          return 1;
        }
        if (entry.mode === "rxPort") {
          if (entry.head === entry.tail) return 0;
          const idx = entry.head & entry.mask;
          if (es > 0) {
            getU8().set(entry.buf.subarray(idx * es, (idx + 1) * es), ptr);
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
      if (entry.mode === "local") {
        const McCtor = (globalThis as unknown as { MessageChannel?: HostMessageChannelCtor }).MessageChannel;
        if (!McCtor) return undefined;
        const ch = new McCtor();
        const count = (entry.tail - entry.head) >>> 0;
        const initBytes = new Uint8Array(count * entry.elemSize);
        for (let i = 0; i < count; i++) {
          const idx = (entry.head + i) & entry.mask;
          if (entry.elemSize > 0) {
            initBytes.set(
              entry.buf.subarray(idx * entry.elemSize, (idx + 1) * entry.elemSize),
              i * entry.elemSize,
            );
          }
        }
        if (isTx) {
          try {
            transferList.push(ch.port1);
          } catch (err) {
            try { ch.port1.close(); } catch {}
            try { ch.port2.close(); } catch {}
            throw err;
          }
          if (entry.rxAlive) {
            entries.set(id, makeRxPortEntry(ch.port2, entry.cap, entry.elemSize, initBytes.buffer, count, 0));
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
        try {
          transferList.push(ch.port2, initBytes.buffer);
        } catch (err) {
          try { ch.port1.close(); } catch {}
          try { ch.port2.close(); } catch {}
          throw err;
        }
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
          initialBuf: initBytes.buffer,
          initialCount: count,
          initialUnacked: 0,
        };
      }
      if (entry.mode === "txPort" && isTx) {
        transferList.push(entry.port);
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
        const count = (entry.tail - entry.head) >>> 0;
        const initBytes = new Uint8Array(count * entry.elemSize);
        for (let i = 0; i < count; i++) {
          const idx = (entry.head + i) & entry.mask;
          if (entry.elemSize > 0) {
            initBytes.set(
              entry.buf.subarray(idx * entry.elemSize, (idx + 1) * entry.elemSize),
              i * entry.elemSize,
            );
          }
        }
        transferList.push(entry.port, initBytes.buffer);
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
          initialBuf: initBytes.buffer,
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

function sourceToBytes(source: WasmModuleSource): Uint8Array {
  return source instanceof Uint8Array
    ? source
    : ArrayBuffer.isView(source)
      ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
      : source instanceof ArrayBuffer
        ? new Uint8Array(source)
        : (source as Uint8Array);
}

function toWasmModule(source: WasmModuleSource): WasmModule {
  if (isCompiledWasmModuleCheck(source)) return source;
  return new WasmApi.Module(sourceToBytes(source));
}

async function toWasmModuleAsync(source: WasmModuleSource): Promise<WasmModule> {
  if (isCompiledWasmModuleCheck(source)) return source;
  return await WasmApi.compile(sourceToBytes(source));
}

function buildWasmInstanceRuntime(
  wasmInst: WasmInstance,
  schema: WasmModuleSchema,
  moduleHandleMap: WeakMap<object, WasmHandleState>,
  ctorToken: symbol,
  compatSets: readonly Set<number>[],
  mutCompatSets: readonly Set<number>[],
  ringHost: WasmRingHostTable,
  trapFn: typeof trap | undefined,
  containerIdBase = 0,
): NativeInstance {
  const classCompat = (srcCid: number, dstCid: number): boolean =>
    srcCid === dstCid || (compatSets[srcCid]?.has(dstCid) ?? false);
  const classCompatMut = (srcCid: number, dstCid: number): boolean =>
    srcCid === dstCid || (mutCompatSets[srcCid]?.has(dstCid) ?? false);

  const exports = wasmInst.exports as unknown as WasmRawExports;
  const memory = exports.memory;
  exports.triad_wasm_init();
  if (containerIdBase !== 0) {
    exports.triad_wasm_set_container_id_base?.(containerIdBase >>> 0);
  }

  // Copy C-computed sizeof/offsetof metadata out of linear memory so memory.grow never detaches it.
  const metaPtr = exports.triad_wasm_meta_ptr() >>> 0;
  const meta = new Uint32Array(memory.buffer, metaPtr, schema.metaLen).slice();

  let cachedBuf = memory.buffer;
  let cachedDv = new DataView(cachedBuf);
  let cachedU8 = new Uint8Array(cachedBuf);
  const refreshViews = (): void => {
    if (memory.buffer !== cachedBuf) {
      cachedBuf = memory.buffer;
      cachedDv = new DataView(cachedBuf);
      cachedU8 = new Uint8Array(cachedBuf);
    }
  };
  const getDv = (): DataView => {
    refreshViews();
    return cachedDv;
  };
  const getU8 = (): Uint8Array => {
    refreshViews();
    return cachedU8;
  };
  ringHost.setMemoryGetter(getU8);

      const readCString = (ptr: number): string => {
        const u = getU8();
        let end = ptr;
        while (end < u.length && u[end] !== 0) end++;
        return decodeUtf8(u.subarray(ptr, end));
      };

      function throwTrap(code: TrapCode, message: string, pos?: Pos): never {
        if (trapFn) {
          trapFn(code, message, pos);
        }
        const text =
          pos && pos.line > 0
            ? `[${code}] ${message} at ${pos.file || "<native>"}:${pos.line}:${pos.col}`
            : `[${code}] ${message}`;
        const err = new Error(text) as Error & { code?: string };
        err.code = code;
        throw err;
      }

      function throwCoreTrap(): never {
        const rawCode = exports.triad_wasm_trap_code();
        const codeNum = rawCode !== 0 ? rawCode : 6;
        const line = exports.triad_wasm_trap_line();
        const col = exports.triad_wasm_trap_col();
        const msgPtr = exports.triad_wasm_trap_msg() >>> 0;
        const filePtr = exports.triad_wasm_trap_file() >>> 0;
        const msg = msgPtr !== 0 ? readCString(msgPtr) : "runtime trap";
        const file = filePtr !== 0 ? readCString(filePtr) : "";
        exports.triad_wasm_clear_trap();
        const codeStr = `T${String(codeNum).padStart(3, "0")}` as TrapCode;
        const pos: Pos | undefined = line > 0 ? { file, line, col } : undefined;
        return throwTrap(codeStr, msg, pos);
      }

      const checkTrap = (): void => {
        if (exports.triad_wasm_trap_code() !== 0) throwCoreTrap();
      };

      const bumpEpoch = (cur: number): number => {
        const next = (cur + 1) >>> 0;
        return next === 0 ? 1 : next;
      };

      const isHandleValid = (h: WasmHandleState): boolean => {
        if (!h.root.alive) return false;
        if (h.isView && h.epoch !== h.root.epoch) return false;
        if (h.kind === "slice" && h.sliceEpoch !== h.root.sliceEpoch) return false;
        return true;
      };

      const disposeRootHandle = (h: WasmHandleState, unregister: boolean): void => {
        if (!h.alive || h.isView) return;
        h.alive = false;
        const prevPtr = h.payloadPtr;
        h.payloadPtr = 0;
        h.ctx.exports.triad_wasm_add_managed_handles(-BigInt(h.ownedAllocs));
        h.ownedAllocs = 0;
        if (unregister) h.ctx.finalizer.unregister(h);
        if (prevPtr !== 0) {
          h.ctx.exports.triad_wasm_drop_by_layout(h.layoutId, prevPtr);
          h.ctx.exports.triad_wasm_free(prevPtr);
        }
      };

      const finalizer = new FinalizationRegistry<WasmHandleState>((h) => {
        disposeRootHandle(h, false);
      });

      const ctx: WasmInstanceRuntime = {
        exports,
        finalizer,
        throwTrap,
        bumpEpoch,
        isHandleValid,
      };

      const layoutMetaOf = (t: StrictType): { readonly id: number; readonly spec: WasmLayoutMetaSpec } => {
        const key = cLayoutKey(t);
        const id = schema.layoutIdByKey[key];
        if (id === undefined) throw new Error(`wasm runtime: missing layout for '${key}'`);
        const spec = schema.layouts[id];
        if (!spec) throw new Error(`wasm runtime: missing layout spec for id ${id}`);
        return { id, spec };
      };

      const handleClassOf = (t: StrictType): WasmHandleClassSchema => {
        const key = canonicalStrictTypeKey(unwrapBorrow(t));
        const cid = schema.handleClassIdByKey[key];
        if (cid === undefined) throw new Error(`wasm runtime: missing handle class for '${key}'`);
        return schema.handleClasses[cid]!;
      };

      const allocScratch = (size: number): number => {
        const p = exports.triad_wasm_alloc(size > 0 ? size : 1) >>> 0;
        if (p === 0) throwTrap("T006", "out of memory");
        return p;
      };

      const withScratch = <R>(size: number, fn: (ptr: number) => R): R => {
        const ptr = allocScratch(size);
        try {
          return fn(ptr);
        } finally {
          exports.triad_wasm_free(ptr);
        }
      };

      const withScratch2 = <R>(
        sizeA: number,
        sizeB: number,
        fn: (ptrA: number, ptrB: number) => R,
      ): R => {
        const ptrA = allocScratch(sizeA);
        let ptrB = 0;
        try {
          ptrB = allocScratch(sizeB);
          return fn(ptrA, ptrB);
        } finally {
          exports.triad_wasm_free(ptrA);
          if (ptrB !== 0) exports.triad_wasm_free(ptrB);
        }
      };

      const unwrapHandle = (val: unknown): WasmHandleState | undefined => {
        if (typeof val !== "object" || val === null) return undefined;
        return moduleHandleMap.get(val);
      };

      const hasLiveBacking = (h: WasmHandleState): boolean => {
        if (h.kind === "vec") {
          const spec = schema.layouts[h.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "vec" }>;
          return (getDv().getUint32(h.payloadPtr + meta[spec.dataIdx]!, true) >>> 0) !== 0;
        }
        if (h.kind === "pool") {
          const spec = schema.layouts[h.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "pool" }>;
          return (getDv().getUint32(h.payloadPtr + meta[spec.bufIdx]!, true) >>> 0) !== 0;
        }
        if (h.kind === "arena") {
          const spec = schema.layouts[h.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "arena" }>;
          return (getDv().getUint32(h.payloadPtr + meta[spec.bufIdx]!, true) >>> 0) !== 0;
        }
        if (h.kind === "ringTx" || h.kind === "ringRx") {
          const spec = schema.layouts[h.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "ringTx" | "ringRx" }>;
          return (getDv().getUint32(h.payloadPtr + meta[spec.ringIdIdx]!, true) >>> 0) !== 0;
        }
        return true;
      };

      const resolveSlice = (
        h: WasmHandleState,
        vecLayoutId: number,
        elemSize: number,
      ): { readonly dataPtr: number; readonly len: number } | undefined => {
        if (!isHandleValid(h)) return undefined;
        const vecSpec = schema.layouts[vecLayoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "vec" }>;
        const dv = getDv();
        const vData = dv.getUint32(h.payloadPtr + meta[vecSpec.dataIdx]!, true) >>> 0;
        const vLen = dv.getUint32(h.payloadPtr + meta[vecSpec.lenIdx]!, true) >>> 0;
        if (vData === 0 || h.sliceOffset + h.sliceLen > vLen) return undefined;
        const base = h.sliceOffset > 0 ? (vData + h.sliceOffset * elemSize) >>> 0 : vData;
        return { dataPtr: base, len: h.sliceLen };
      };

      const handleCtors: (new (tok?: symbol) => object)[] = [];

      const wrapRootHandle = (
        hc: WasmHandleClassSchema,
        srcPtr: number,
        preallocBoxPtr?: number,
      ): object => {
        const payloadSize = meta[hc.payloadSizeIdx]!;
        let boxPtr = preallocBoxPtr;
        if (boxPtr === undefined) {
          boxPtr = exports.triad_wasm_alloc(payloadSize) >>> 0;
          if (boxPtr === 0) {
            exports.triad_wasm_drop_by_layout(hc.layoutId, srcPtr);
            return throwTrap("T006", "out of memory");
          }
          const u8 = getU8();
          u8.copyWithin(boxPtr, srcPtr, srcPtr + payloadSize);
          u8.fill(0, srcPtr, srcPtr + payloadSize);
        }
        const ownedAllocs = Number(exports.triad_wasm_count_allocs_by_layout(hc.layoutId, boxPtr));
        exports.triad_wasm_add_managed_handles(BigInt(ownedAllocs));

        const Ctor = handleCtors[hc.classId]!;
        const obj = new Ctor(ctorToken);
        const elemSize = hc.elemSizeIdx !== undefined ? meta[hc.elemSizeIdx]! : 0;
        const state: WasmHandleState = {
          kind: hc.kind,
          classId: hc.classId,
          layoutId: hc.layoutId,
          elemSize,
          sliceOffset: 0,
          sliceLen: 0,
          epoch: 1,
          sliceEpoch: 1,
          isView: false,
          alive: true,
          payloadSize,
          ownedAllocs,
          ctx,
          root: undefined as unknown as WasmHandleState,
          payloadPtr: boxPtr,
          label: hc.label,
        };
        (state as { root: WasmHandleState }).root = state;
        moduleHandleMap.set(obj, state);
        finalizer.register(obj, state, state);
        return obj;
      };

      const wrapViewHandle = (
        parent: WasmHandleState,
        parentObj: object,
        hc: WasmHandleClassSchema,
        payloadPtr: number,
        sliceOffset: number,
        sliceLen: number,
      ): object => {
        const Ctor = handleCtors[hc.classId]!;
        const obj = new Ctor(ctorToken);
        const elemSize = hc.elemSizeIdx !== undefined ? meta[hc.elemSizeIdx]! : 0;
        const state: WasmHandleState = {
          kind: hc.kind,
          classId: hc.classId,
          layoutId: hc.layoutId,
          elemSize,
          sliceOffset,
          sliceLen,
          epoch: parent.root.epoch,
          sliceEpoch: parent.root.sliceEpoch,
          isView: true,
          alive: true,
          payloadSize: meta[hc.payloadSizeIdx]!,
          ownedAllocs: 0,
          ctx,
          root: parent.root,
          rootHandle: parent.isView ? parent.rootHandle! : parentObj,
          payloadPtr,
          label: hc.label,
        };
        moduleHandleMap.set(obj, state);
        return obj;
      };

      /* ---- Phase 1 JS Validation (may trigger JS getters; touches zero Wasm memory) ---- */

      const validateU32 = (val: unknown): number => {
        if (typeof val !== "number") {
          return throwTrap("T003", "expected number for integer boundary value");
        }
        if (!Number.isFinite(val) || Math.trunc(val) !== val || val < 0 || val > 4294967295) {
          return throwTrap("T003", "integer boundary value out of range or non-integer");
        }
        return val === 0 ? 0 : val;
      };

      const validateU64 = (val: unknown): bigint => {
        if (typeof val !== "bigint") {
          return throwTrap("T003", "expected bigint for u64 boundary value");
        }
        if (val < 0n || val > U64_MAX) {
          return throwTrap("T003", "bigint value out of u64 range");
        }
        return val;
      };

      const validateJsValue = (
        t: StrictType,
        val: unknown,
        pendingMoves: WasmHandleState[] | null,
      ): unknown => {
        switch (t.k) {
          case "alloc":
          case "void":
            return 0;
          case "never":
            return throwTrap("T003", "cannot pass value for never type");
          case "undefined":
            if (val !== undefined) return throwTrap("T003", "expected undefined");
            return 0;
          case "null":
            if (val !== null) return throwTrap("T003", "expected null");
            return 0;
          case "bool":
            if (typeof val !== "boolean") return throwTrap("T003", "expected boolean boundary value");
            return val;
          case "num": {
            const bounds = INT_BOUNDS[t.name];
            if (bounds) {
              if (typeof val !== "number") {
                return throwTrap("T003", "expected number for integer boundary value");
              }
              if (
                !Number.isFinite(val) ||
                Math.trunc(val) !== val ||
                val < bounds[0] ||
                val > bounds[1]
              ) {
                return throwTrap("T003", "integer boundary value out of range or non-integer");
              }
              return val === 0 ? 0 : val;
            }
            if (t.name === "i64") {
              if (typeof val !== "bigint") {
                return throwTrap("T003", "expected bigint for i64 boundary value");
              }
              if (val < I64_MIN || val > I64_MAX) {
                return throwTrap("T003", "bigint value out of i64 range");
              }
              return val;
            }
            if (t.name === "u64") {
              if (typeof val !== "bigint") {
                return throwTrap("T003", "expected bigint for u64 boundary value");
              }
              if (val < 0n || val > U64_MAX) {
                return throwTrap("T003", "bigint value out of u64 range");
              }
              return val;
            }
            if (typeof val !== "number") {
              return throwTrap("T003", "expected number for float boundary value");
            }
            return val;
          }
          case "strLit":
            if (typeof val !== "string") return throwTrap("T003", "expected string literal value");
            if (val !== t.value) return throwTrap("T003", "unexpected string literal value");
            return 0;
          case "strLitUnion": {
            if (typeof val !== "string") return throwTrap("T003", "expected string literal value");
            const idx = t.values.indexOf(val);
            if (idx < 0) return throwTrap("T003", "unexpected string literal value");
            return idx;
          }
          case "handle": {
            if (typeof val !== "object" || val === null) {
              return throwTrap("T003", "expected Handle object");
            }
            const o = val as Record<string, unknown>;
            const rawPid = o.poolId;
            const rawIdx = o.index;
            const rawGen = o.gen;
            return {
              poolId: validateU32(rawPid),
              index: validateU32(rawIdx),
              gen: validateU32(rawGen),
            };
          }
          case "arenaBuf": {
            if (typeof val !== "object" || val === null) {
              return throwTrap("T003", "expected ArenaBuf object");
            }
            const o = val as Record<string, unknown>;
            const rawAid = o.arenaId;
            const rawOff = o.offset;
            const rawLen = o.length;
            const rawDep = o.depth;
            const rawGen = o.gen;
            return {
              arenaId: validateU32(rawAid),
              offset: validateU32(rawOff),
              length: validateU32(rawLen),
              depth: validateU32(rawDep),
              gen: validateU64(rawGen),
            };
          }
          case "arenaMark": {
            if (typeof val !== "object" || val === null) {
              return throwTrap("T003", "expected ArenaMark object");
            }
            const o = val as Record<string, unknown>;
            const rawAid = o.arenaId;
            const rawOff = o.offset;
            const rawDep = o.depth;
            const rawGen = o.gen;
            return {
              arenaId: validateU32(rawAid),
              offset: validateU32(rawOff),
              depth: validateU32(rawDep),
              gen: validateU64(rawGen),
            };
          }
          case "vec":
          case "pool":
          case "arena":
          case "ringTx":
          case "ringRx":
          case "record": {
            if (t.k === "record" && !t.ownedStruct) {
              if (typeof val !== "object" || val === null) {
                return throwTrap("T003", "expected record object");
              }
              const o = val as Record<string, unknown>;
              const fields: unknown[] = [];
              for (const f of t.fields) {
                fields.push(validateJsValue(f.type, o[f.name], pendingMoves));
              }
              return fields;
            }
            const hc = handleClassOf(t);
            const h = unwrapHandle(val);
            if (!h) return throwTrap("T003", "expected native handle");
            if (h.kind !== hc.kind || h.layoutId !== hc.layoutId || !classCompat(h.classId, hc.classId)) {
              return throwTrap("T003", "native handle type mismatch");
            }
            if (h.ctx !== ctx) {
              return throwTrap("T008", "native handle belongs to a different instance");
            }
            if (h.isView || !h.alive) {
              return throwTrap("T008", "use of moved, disposed, or borrowed native handle");
            }
            if (!pendingMoves) {
              return throwTrap("T008", "cannot move handle in this context");
            }
            if (pendingMoves.includes(h)) {
              return throwTrap("T008", "handle moved more than once in single call");
            }
            pendingMoves.push(h);
            return { __move: true, handle: h } satisfies PendingMoveMarker;
          }
          case "option": {
            if (t.nullish === "null") {
              if (val === null) return { some: false };
            } else {
              if (val === undefined) return { some: false };
            }
            return { some: true, val: validateJsValue(t.inner, val, pendingMoves) };
          }
          case "result": {
            if (typeof val !== "object" || val === null) {
              return throwTrap("T003", "expected Result object");
            }
            const o = val as Record<string, unknown>;
            const kind = o.kind;
            if (typeof kind !== "string") return throwTrap("T003", "expected string literal value");
            if (kind === "ok") {
              if (t.ok.k === "never") return throwTrap("T003", "Result ok payload is never");
              return { tag: 1, val: validateJsValue(t.ok, o.value, pendingMoves) };
            }
            if (kind === "err") {
              if (t.err.k === "never") return throwTrap("T003", "Result err payload is never");
              return { tag: 2, val: validateJsValue(t.err, o.error, pendingMoves) };
            }
            return throwTrap("T003", "unexpected string literal value");
          }
          case "taggedUnion": {
            if (typeof val !== "object" || val === null) {
              return throwTrap("T003", "expected tagged union object");
            }
            const o = val as Record<string, unknown>;
            const kind = o.kind;
            if (typeof kind !== "string") return throwTrap("T003", "expected string literal value");
            const vIdx = t.variants.findIndex((v) => v.tag === kind);
            if (vIdx < 0) return throwTrap("T003", "unexpected string literal value");
            const variant = t.variants[vIdx]!;
            const fields: unknown[] = [];
            for (const f of variant.fields) {
              if (f.name === "kind") {
                fields.push(0);
              } else {
                fields.push(validateJsValue(f.type, o[f.name], pendingMoves));
              }
            }
            return { vIdx, fields };
          }
          default:
            return 0;
        }
      };

      /* ---- Phase 2 Wasm Memory Write (zero JS getters; atomic move commit) ---- */

      const writeValidatedValue = (t: StrictType, ptr: number, validated: unknown): void => {
        const dv = getDv();
        switch (t.k) {
          case "alloc":
          case "void":
          case "never":
          case "null":
          case "undefined":
          case "strLit":
            dv.setUint8(ptr, 0);
            return;
          case "bool":
            dv.setUint8(ptr, validated ? 1 : 0);
            return;
          case "num":
            switch (t.name) {
              case "i8":
                dv.setInt8(ptr, validated as number);
                return;
              case "i16":
                dv.setInt16(ptr, validated as number, true);
                return;
              case "i32":
                dv.setInt32(ptr, validated as number, true);
                return;
              case "u8":
                dv.setUint8(ptr, validated as number);
                return;
              case "u16":
                dv.setUint16(ptr, validated as number, true);
                return;
              case "u32":
              case "usize":
                dv.setUint32(ptr, validated as number, true);
                return;
              case "i64":
                dv.setBigInt64(ptr, validated as bigint, true);
                return;
              case "u64":
                dv.setBigUint64(ptr, validated as bigint, true);
                return;
              case "f32":
                dv.setFloat32(ptr, validated as number, true);
                return;
              case "f64":
                dv.setFloat64(ptr, validated as number, true);
                return;
            }
          case "strLitUnion":
            dv.setUint32(ptr, validated as number, true);
            return;
          case "handle": {
            const spec = layoutMetaOf(t).spec as Extract<WasmLayoutMetaSpec, { readonly k: "handle" }>;
            const h = validated as { poolId: number; index: number; gen: number };
            dv.setUint32(ptr + meta[spec.poolIdIdx]!, h.poolId, true);
            dv.setUint32(ptr + meta[spec.indexIdx]!, h.index, true);
            dv.setUint32(ptr + meta[spec.genIdx]!, h.gen, true);
            return;
          }
          case "arenaBuf": {
            const spec = layoutMetaOf(t).spec as Extract<WasmLayoutMetaSpec, { readonly k: "arenaBuf" }>;
            const b = validated as {
              arenaId: number;
              offset: number;
              length: number;
              depth: number;
              gen: bigint;
            };
            dv.setUint32(ptr + meta[spec.arenaIdIdx]!, b.arenaId, true);
            dv.setUint32(ptr + meta[spec.offsetIdx]!, b.offset, true);
            dv.setUint32(ptr + meta[spec.lenIdx]!, b.length, true);
            dv.setUint32(ptr + meta[spec.depthIdx]!, b.depth, true);
            dv.setBigUint64(ptr + meta[spec.genIdx]!, b.gen, true);
            return;
          }
          case "arenaMark": {
            const spec = layoutMetaOf(t).spec as Extract<WasmLayoutMetaSpec, { readonly k: "arenaMark" }>;
            const m = validated as { arenaId: number; offset: number; depth: number; gen: bigint };
            dv.setUint32(ptr + meta[spec.arenaIdIdx]!, m.arenaId, true);
            dv.setUint32(ptr + meta[spec.offsetIdx]!, m.offset, true);
            dv.setUint32(ptr + meta[spec.depthIdx]!, m.depth, true);
            dv.setBigUint64(ptr + meta[spec.genIdx]!, m.gen, true);
            return;
          }
          case "vec":
          case "pool":
          case "arena":
          case "ringTx":
          case "ringRx":
          case "record": {
            if (t.k === "record" && !t.ownedStruct) {
              const spec = layoutMetaOf(t).spec as Extract<WasmLayoutMetaSpec, { readonly k: "record" }>;
              const size = meta[spec.sizeIdx]!;
              getU8().fill(0, ptr, ptr + size);
              const fields = validated as unknown[];
              for (let i = 0; i < t.fields.length; i++) {
                writeValidatedValue(t.fields[i]!.type, ptr + meta[spec.fieldOffsetIdxs[i]!]!, fields[i]);
              }
              return;
            }
            const mh = (validated as PendingMoveMarker).handle;
            const u8 = getU8();
            u8.copyWithin(ptr, mh.payloadPtr, mh.payloadPtr + mh.payloadSize);
            u8.fill(0, mh.payloadPtr, mh.payloadPtr + mh.payloadSize);
            const oldPtr = mh.payloadPtr;
            mh.payloadPtr = 0;
            mh.alive = false;
            exports.triad_wasm_add_managed_handles(-BigInt(mh.ownedAllocs));
            mh.ownedAllocs = 0;
            finalizer.unregister(mh);
            exports.triad_wasm_free(oldPtr);
            return;
          }
          case "option": {
            const spec = layoutMetaOf(t).spec as Extract<WasmLayoutMetaSpec, { readonly k: "option" }>;
            const size = meta[spec.sizeIdx]!;
            getU8().fill(0, ptr, ptr + size);
            const opt = validated as { some: boolean; val?: unknown };
            if (opt.some) {
              getDv().setUint8(ptr + meta[spec.someIdx]!, 1);
              writeValidatedValue(t.inner, ptr + meta[spec.valIdx]!, opt.val);
            }
            return;
          }
          case "result": {
            const spec = layoutMetaOf(t).spec as Extract<WasmLayoutMetaSpec, { readonly k: "result" }>;
            const size = meta[spec.sizeIdx]!;
            getU8().fill(0, ptr, ptr + size);
            const res = validated as { tag: 1 | 2; val: unknown };
            getDv().setUint8(ptr + meta[spec.tagIdx]!, res.tag);
            if (res.tag === 1) {
              writeValidatedValue(t.ok, ptr + meta[spec.okIdx]!, res.val);
            } else {
              writeValidatedValue(t.err, ptr + meta[spec.errIdx]!, res.val);
            }
            return;
          }
          case "taggedUnion": {
            const spec = layoutMetaOf(t).spec as Extract<
              WasmLayoutMetaSpec,
              { readonly k: "taggedUnion" }
            >;
            const size = meta[spec.sizeIdx]!;
            getU8().fill(0, ptr, ptr + size);
            const tu = validated as { vIdx: number; fields: unknown[] };
            getDv().setUint32(ptr + meta[spec.tagIdx]!, tu.vIdx + 1, true);
            const variant = t.variants[tu.vIdx]!;
            const offs = spec.variantFieldOffsetIdxs[tu.vIdx]!;
            for (let i = 0; i < variant.fields.length; i++) {
              writeValidatedValue(variant.fields[i]!.type, ptr + meta[offs[i]!]!, tu.fields[i]);
            }
            return;
          }
          default:
            return;
        }
      };

      /* ---- Wasm -> JS Marshaler (drops remaining un-transferred owned fields on OOM) ---- */

      const readWasmValue = (t: StrictType, ptr: number): unknown => {
        const dv = getDv();
        switch (t.k) {
          case "void":
          case "never":
          case "undefined":
          case "alloc":
            return undefined;
          case "null":
            return null;
          case "bool":
            return dv.getUint8(ptr) !== 0;
          case "num":
            switch (t.name) {
              case "i8":
                return dv.getInt8(ptr);
              case "i16":
                return dv.getInt16(ptr, true);
              case "i32":
                return dv.getInt32(ptr, true);
              case "u8":
                return dv.getUint8(ptr);
              case "u16":
                return dv.getUint16(ptr, true);
              case "u32":
              case "usize":
                return dv.getUint32(ptr, true);
              case "i64":
                return dv.getBigInt64(ptr, true);
              case "u64":
                return dv.getBigUint64(ptr, true);
              case "f32":
                return dv.getFloat32(ptr, true);
              case "f64":
                return dv.getFloat64(ptr, true);
            }
          case "strLit":
            return t.value;
          case "strLitUnion": {
            const idx = dv.getUint32(ptr, true);
            return idx < t.values.length ? t.values[idx] : undefined;
          }
          case "handle": {
            const spec = layoutMetaOf(t).spec as Extract<WasmLayoutMetaSpec, { readonly k: "handle" }>;
            return {
              __triadHandle: true,
              poolId: dv.getUint32(ptr + meta[spec.poolIdIdx]!, true),
              index: dv.getUint32(ptr + meta[spec.indexIdx]!, true),
              gen: dv.getUint32(ptr + meta[spec.genIdx]!, true),
            };
          }
          case "arenaBuf": {
            const spec = layoutMetaOf(t).spec as Extract<WasmLayoutMetaSpec, { readonly k: "arenaBuf" }>;
            return {
              __triadArenaBuf: true,
              arenaId: dv.getUint32(ptr + meta[spec.arenaIdIdx]!, true),
              offset: dv.getUint32(ptr + meta[spec.offsetIdx]!, true),
              length: dv.getUint32(ptr + meta[spec.lenIdx]!, true),
              depth: dv.getUint32(ptr + meta[spec.depthIdx]!, true),
              gen: dv.getBigUint64(ptr + meta[spec.genIdx]!, true),
            };
          }
          case "arenaMark": {
            const spec = layoutMetaOf(t).spec as Extract<WasmLayoutMetaSpec, { readonly k: "arenaMark" }>;
            return {
              __triadArenaMark: true,
              arenaId: dv.getUint32(ptr + meta[spec.arenaIdIdx]!, true),
              offset: dv.getUint32(ptr + meta[spec.offsetIdx]!, true),
              depth: dv.getUint32(ptr + meta[spec.depthIdx]!, true),
              gen: dv.getBigUint64(ptr + meta[spec.genIdx]!, true),
            };
          }
          case "vec":
          case "pool":
          case "arena":
          case "ringTx":
          case "ringRx":
          case "record": {
            if (t.k === "record" && !t.ownedStruct) {
              const { id, spec } = layoutMetaOf(t);
              const rSpec = spec as Extract<WasmLayoutMetaSpec, { readonly k: "record" }>;
              const owned = isOwnedStrictType(t);
              const obj: Record<string, unknown> = {};
              try {
                for (let i = 0; i < t.fields.length; i++) {
                  const f = t.fields[i]!;
                  Object.defineProperty(obj, f.name, {
                    value: readWasmValue(f.type, ptr + meta[rSpec.fieldOffsetIdxs[i]!]!),
                    writable: true,
                    enumerable: true,
                    configurable: true,
                  });
                }
                return obj;
              } catch (e) {
                if (owned) exports.triad_wasm_drop_by_layout(id, ptr);
                throw e;
              }
            }
            return wrapRootHandle(handleClassOf(t), ptr);
          }
          case "option": {
            const { id, spec } = layoutMetaOf(t);
            const oSpec = spec as Extract<WasmLayoutMetaSpec, { readonly k: "option" }>;
            const some = dv.getUint8(ptr + meta[oSpec.someIdx]!) !== 0;
            if (!some) return t.nullish === "null" ? null : undefined;
            const owned = isOwnedStrictType(t);
            try {
              return readWasmValue(t.inner, ptr + meta[oSpec.valIdx]!);
            } catch (e) {
              if (owned) exports.triad_wasm_drop_by_layout(id, ptr);
              throw e;
            }
          }
          case "result": {
            const { id, spec } = layoutMetaOf(t);
            const rSpec = spec as Extract<WasmLayoutMetaSpec, { readonly k: "result" }>;
            const tag = dv.getUint8(ptr + meta[rSpec.tagIdx]!);
            const owned = isOwnedStrictType(t);
            try {
              if (tag === 1 && t.ok.k !== "never") {
                return { kind: "ok", value: readWasmValue(t.ok, ptr + meta[rSpec.okIdx]!) };
              }
              if (tag === 2 && t.err.k !== "never") {
                return { kind: "err", error: readWasmValue(t.err, ptr + meta[rSpec.errIdx]!) };
              }
              return throwTrap("T006", "uninitialized Result value");
            } catch (e) {
              if (owned) exports.triad_wasm_drop_by_layout(id, ptr);
              throw e;
            }
          }
          case "taggedUnion": {
            const { id, spec } = layoutMetaOf(t);
            const tuSpec = spec as Extract<WasmLayoutMetaSpec, { readonly k: "taggedUnion" }>;
            const tag = dv.getUint32(ptr + meta[tuSpec.tagIdx]!, true);
            if (tag < 1 || tag > t.variants.length) {
              return throwTrap("T006", "uninitialized tagged union value");
            }
            const vIdx = tag - 1;
            const variant = t.variants[vIdx]!;
            const offs = tuSpec.variantFieldOffsetIdxs[vIdx]!;
            const owned = isOwnedStrictType(t);
            const obj: Record<string, unknown> = {};
            try {
              for (let i = 0; i < variant.fields.length; i++) {
                const f = variant.fields[i]!;
                Object.defineProperty(obj, f.name, {
                  value: readWasmValue(f.type, ptr + meta[offs[i]!]!),
                  writable: true,
                  enumerable: true,
                  configurable: true,
                });
              }
              return obj;
            } catch (e) {
              if (owned) exports.triad_wasm_drop_by_layout(id, ptr);
              throw e;
            }
          }
          default:
            return undefined;
        }
      };

      /* ---- Shared Handle Methods (dispose, toString) ---- */

      function handleDispose(this: unknown): void {
        const h = unwrapHandle(this);
        if (!h) throw new TypeError("Invalid Triad native handle");
        if (h.isView) {
          h.ctx.throwTrap("T008", "cannot dispose parent-bound view");
        }
        disposeRootHandle(h, true);
      }

      function handleToString(this: unknown): string {
        const h = unwrapHandle(this);
        if (!h) return "[TriadHandle]";
        return `[${h.label}${h.ctx.isHandleValid(h) ? "" : "(disposed)"}]`;
      }

      /* ---- Define Per-Class Handle Constructors & Prototype Methods ---- */

      for (const hc of schema.handleClasses) {
        const Ctor = class {
          constructor(tok?: symbol) {
            if (tok !== ctorToken) {
              throw new TypeError("Triad native handles cannot be constructed directly");
            }
          }
        };
        Object.defineProperty(Ctor, "name", { value: hc.label });
        const proto = Ctor.prototype as Record<PropertyKey, unknown>;
        Object.defineProperty(proto, NATIVE_HANDLE_SYMBOL, {
          value: true,
          writable: false,
          enumerable: false,
          configurable: false,
        });
        const defineProtoMethod = (name: PropertyKey, value: unknown): void => {
          Object.defineProperty(proto, name, {
            value,
            writable: true,
            enumerable: false,
            configurable: true,
          });
        };
        defineProtoMethod("toString", handleToString);
        if (hc.kind !== "slice") {
          defineProtoMethod("dispose", handleDispose);
          if (typeof Symbol.dispose === "symbol") {
            defineProtoMethod(Symbol.dispose, handleDispose);
          }
        }

        const checkThis = (self: unknown): WasmHandleState => {
          const h = unwrapHandle(self);
          if (
            !h ||
            h.ctx !== ctx ||
            h.kind !== hc.kind ||
            h.layoutId !== hc.layoutId ||
            h.classId !== hc.classId
          ) {
            throw new TypeError("Invalid Triad handle receiver");
          }
          return h;
        };

        const aliveWhat =
          hc.kind === "vec"
            ? "Vec"
            : hc.kind === "pool"
              ? "Pool"
              : hc.kind === "arena"
                ? "Arena"
                : "native handle";
        const checkAlive = (h: WasmHandleState): void => {
          if (!isHandleValid(h) || !hasLiveBacking(h)) {
            throwTrap("T008", `use of moved or disposed ${aliveWhat}`);
          }
        };

        const defineGetter = <C, R>(
          name: string,
          check: (h: WasmHandleState) => C,
          getVal: (h: WasmHandleState, checked: C) => R,
        ): void => {
          Object.defineProperty(proto, name, {
            get(this: unknown): R {
              const h = checkThis(this);
              return getVal(h, check(h));
            },
            enumerable: false,
            configurable: false,
          });
        };

        // 2-phase handle method wrapper: checks receiver & liveness before AND after Phase-1 JS validation
        // so argument getters that dispose/move `this` always trap with T008 before touching Wasm memory.
        const defineHandleMethod = <A extends unknown[], V, C, R>(
          name: string,
          check: (h: WasmHandleState) => C,
          validate: (...args: A) => V,
          exec: (h: WasmHandleState, validated: V, checked: C, self: object) => R,
        ): void => {
          const fn = function (this: unknown, ...args: A): R {
            const h = checkThis(this);
            check(h);
            const validated = validate(...args);
            const checked = check(h);
            return exec(h, validated, checked, this as object);
          };
          Object.defineProperty(fn, "name", { value: name, configurable: true });
          defineProtoMethod(name, fn);
        };

        const defineZeroArgMethod = <C, R>(
          name: string,
          check: (h: WasmHandleState) => C,
          exec: (h: WasmHandleState, checked: C) => R,
        ): void => {
          const fn = function (this: unknown): R {
            const h = checkThis(this);
            return exec(h, check(h));
          };
          Object.defineProperty(fn, "name", { value: name, configurable: true });
          defineProtoMethod(name, fn);
        };

        const t = hc.ty;
        const unwrapSrcSlice = (
          rawSrc: unknown,
          slHc: WasmHandleClassSchema,
          vecHc: WasmHandleClassSchema,
          elemSz: number,
        ): { readonly dataPtr: number; readonly len: number } => {
          const sh = unwrapHandle(rawSrc);
          if (!sh) return throwTrap("T003", "expected Slice or Vec handle");
          if (sh.ctx !== ctx) {
            return throwTrap("T008", "native handle belongs to a different instance");
          }
          if (
            sh.kind === "slice" &&
            sh.layoutId === slHc.layoutId &&
            classCompat(sh.classId, slHc.classId)
          ) {
            const sl = resolveSlice(sh, vecHc.layoutId, elemSz);
            if (!sl) return throwTrap("T008", "use of invalidated Slice handle");
            return sl;
          }
          if (
            sh.kind === "vec" &&
            sh.layoutId === vecHc.layoutId &&
            classCompat(sh.classId, vecHc.classId)
          ) {
            if (!isHandleValid(sh) || !hasLiveBacking(sh)) {
              return throwTrap("T008", "use of moved or disposed Vec handle");
            }
            const vSpec = schema.layouts[vecHc.layoutId] as Extract<
              WasmLayoutMetaSpec,
              { readonly k: "vec" }
            >;
            const dv = getDv();
            return {
              dataPtr: dv.getUint32(sh.payloadPtr + meta[vSpec.dataIdx]!, true) >>> 0,
              len: dv.getUint32(sh.payloadPtr + meta[vSpec.lenIdx]!, true) >>> 0,
            };
          }
          return throwTrap("T003", "Slice/Vec element type mismatch");
        };

        if (t.k === "vec") {
          const vecSpec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "vec" }>;
          const dataOff = meta[vecSpec.dataIdx]!;
          const lenOff = meta[vecSpec.lenIdx]!;
          const capOff = meta[vecSpec.capIdx]!;
          const elemSize = meta[hc.elemSizeIdx!]!;
          const optElemSize = meta[hc.optElemSizeIdx!]!;
          const optElemTy = optionT(t.elem, "undefined");
          const optSpec = layoutMetaOf(optElemTy).spec as Extract<WasmLayoutMetaSpec, { readonly k: "option" }>;
          const optSomeOff = meta[optSpec.someIdx]!;
          const slHc = schema.handleClasses[hc.sliceClassId!]!;
          const pfx = `triad_wv_${hc.layoutId}`;
          const spfx = `triad_ws_${slHc.layoutId}`;
          const wGet = exports[`${pfx}_get`] as (vp: number, idx: number, rp: number) => void;
          const wSet = exports[`${pfx}_set`] as (vp: number, idx: number, ep: number) => void;
          const wFill = exports[`${pfx}_fill`] as (vp: number, ep: number) => void;
          const wCopyFrom = exports[`${spfx}_copy_from`] as (
            dp: number,
            dl: number,
            sp: number,
            sl: number,
          ) => void;
          const wPush = exports[`${pfx}_push`] as (vp: number, ep: number) => void;
          const wTryPush = exports[`${pfx}_try_push`] as (vp: number, ep: number) => number;
          const wReserve = exports[`${pfx}_reserve`] as (vp: number, minCap: number) => void;
          const wPop = exports[`${pfx}_pop`] as (vp: number, rp: number) => void;
          const wSwapRemove = exports[`${pfx}_swap_remove`] as (
            vp: number,
            idx: number,
            rp: number,
          ) => void;
          const wExtendFromSlice = exports[`${pfx}_extend_from_slice`] as (
            vp: number,
            sp: number,
            sl: number,
          ) => void;
          const wClear = exports[`${pfx}_clear`] as (vp: number) => void;
          const validateElem = (rawVal: unknown): unknown => validateJsValue(t.elem, rawVal, null);

          defineGetter("length", checkAlive, (h) => getDv().getUint32(h.payloadPtr + lenOff, true));
          defineGetter("capacity", checkAlive, (h) => getDv().getUint32(h.payloadPtr + capOff, true));
          defineHandleMethod("get", checkAlive, validateU32, (h, idx) =>
            withScratch(elemSize, (retPtr) => {
              wGet(h.payloadPtr, idx, retPtr);
              checkTrap();
              return readWasmValue(t.elem, retPtr);
            }),
          );
          defineHandleMethod(
            "set",
            checkAlive,
            (rawIdx: unknown, rawVal: unknown) => [validateU32(rawIdx), validateElem(rawVal)] as const,
            (h, [idx, val]) =>
              withScratch(elemSize, (valPtr) => {
                writeValidatedValue(t.elem, valPtr, val);
                wSet(h.payloadPtr, idx, valPtr);
                checkTrap();
              }),
          );
          defineHandleMethod("fill", checkAlive, validateElem, (h, val) =>
            withScratch(elemSize, (valPtr) => {
              writeValidatedValue(t.elem, valPtr, val);
              wFill(h.payloadPtr, valPtr);
            }),
          );
          defineHandleMethod(
            "copyFrom",
            checkAlive,
            (rawSrc: unknown) => unwrapSrcSlice(rawSrc, slHc, hc, elemSize),
            (h, src) => {
              const dv = getDv();
              const dstPtr = dv.getUint32(h.payloadPtr + dataOff, true) >>> 0;
              const dstLen = dv.getUint32(h.payloadPtr + lenOff, true) >>> 0;
              wCopyFrom(dstPtr, dstLen, src.dataPtr, src.len);
              checkTrap();
            },
          );
          defineHandleMethod(
            "borrowSlice",
            checkAlive,
            (rawStart: unknown, rawEnd: unknown) => [validateU32(rawStart), validateU32(rawEnd)] as const,
            (h, [start, end], _, self) => {
              const vLen = getDv().getUint32(h.payloadPtr + lenOff, true);
              if (start > end || end > vLen) {
                throwTrap("T002", "slice range out of bounds");
              }
              return wrapViewHandle(h, self, slHc, h.payloadPtr, start, end - start);
            },
          );
          defineHandleMethod("push", checkAlive, validateElem, (h, val) =>
            withScratch(elemSize, (valPtr) => {
              writeValidatedValue(t.elem, valPtr, val);
              wPush(h.payloadPtr, valPtr);
              checkTrap();
            }),
          );
          defineHandleMethod("tryPush", checkAlive, validateElem, (h, val) =>
            withScratch(elemSize, (valPtr) => {
              writeValidatedValue(t.elem, valPtr, val);
              return wTryPush(h.payloadPtr, valPtr) !== 0;
            }),
          );
          defineHandleMethod("reserve", checkAlive, validateU32, (h, minCap) => {
            wReserve(h.payloadPtr, minCap);
            checkTrap();
          });
          defineZeroArgMethod("pop", checkAlive, (h) => {
            if (hc.isOptionElem) {
              throwTrap("T003", "Vec<Option>.pop() is forbidden");
            }
            return withScratch(optElemSize, (retPtr) => {
              wPop(h.payloadPtr, retPtr);
              if (getDv().getUint8(retPtr + optSomeOff) !== 0) {
                h.root.sliceEpoch = bumpEpoch(h.root.sliceEpoch);
              }
              return readWasmValue(optElemTy, retPtr);
            });
          });
          defineHandleMethod("swapRemove", checkAlive, validateU32, (h, idx) =>
            withScratch(elemSize, (retPtr) => {
              wSwapRemove(h.payloadPtr, idx, retPtr);
              checkTrap();
              h.root.sliceEpoch = bumpEpoch(h.root.sliceEpoch);
              return readWasmValue(t.elem, retPtr);
            }),
          );
          defineHandleMethod(
            "extendFromSlice",
            checkAlive,
            (rawSrc: unknown) => unwrapSrcSlice(rawSrc, slHc, hc, elemSize),
            (h, src) => {
              wExtendFromSlice(h.payloadPtr, src.dataPtr, src.len);
              checkTrap();
            },
          );
          defineZeroArgMethod("clear", checkAlive, (h) => {
            wClear(h.payloadPtr);
            h.root.sliceEpoch = bumpEpoch(h.root.sliceEpoch);
          });
        } else if (t.k === "slice") {
          const elemSize = meta[hc.elemSizeIdx!]!;
          const vecLayoutId = hc.vecLayoutId!;
          const vecHc = handleClassOf(vecT(t.elem));
          const pfx = `triad_ws_${hc.layoutId}`;
          const wGet = exports[`${pfx}_get`] as (
            vp: number,
            off: number,
            len: number,
            idx: number,
            rp: number,
          ) => void;
          const wSet = exports[`${pfx}_set`] as (
            vp: number,
            off: number,
            len: number,
            idx: number,
            ep: number,
          ) => void;
          const wFill = exports[`${pfx}_fill`] as (
            vp: number,
            off: number,
            len: number,
            ep: number,
          ) => void;
          const wCopyFrom = exports[`${pfx}_copy_from`] as (
            dp: number,
            dl: number,
            sp: number,
            sl: number,
          ) => void;
          const validateElem = (rawVal: unknown): unknown => validateJsValue(t.elem, rawVal, null);

          const checkSlice = (h: WasmHandleState): { readonly dataPtr: number; readonly len: number } => {
            const sl = resolveSlice(h, vecLayoutId, elemSize);
            if (!sl) return throwTrap("T008", "use of invalidated Slice handle");
            return sl;
          };

          defineGetter("length", checkSlice, (_h, sl) => sl.len);
          defineHandleMethod("get", checkSlice, validateU32, (h, idx) =>
            withScratch(elemSize, (retPtr) => {
              wGet(h.payloadPtr, h.sliceOffset, h.sliceLen, idx, retPtr);
              checkTrap();
              return readWasmValue(t.elem, retPtr);
            }),
          );
          defineHandleMethod(
            "set",
            checkSlice,
            (rawIdx: unknown, rawVal: unknown) => [validateU32(rawIdx), validateElem(rawVal)] as const,
            (h, [idx, val]) =>
              withScratch(elemSize, (valPtr) => {
                writeValidatedValue(t.elem, valPtr, val);
                wSet(h.payloadPtr, h.sliceOffset, h.sliceLen, idx, valPtr);
                checkTrap();
              }),
          );
          defineHandleMethod("fill", checkSlice, validateElem, (h, val) =>
            withScratch(elemSize, (valPtr) => {
              writeValidatedValue(t.elem, valPtr, val);
              wFill(h.payloadPtr, h.sliceOffset, h.sliceLen, valPtr);
              checkTrap();
            }),
          );
          defineHandleMethod(
            "copyFrom",
            checkSlice,
            (rawSrc: unknown) => unwrapSrcSlice(rawSrc, hc, vecHc, elemSize),
            (_h, src, dst) => {
              wCopyFrom(dst.dataPtr, dst.len, src.dataPtr, src.len);
              checkTrap();
            },
          );
          defineHandleMethod(
            "borrowSlice",
            checkSlice,
            (rawStart: unknown, rawEnd: unknown) => [validateU32(rawStart), validateU32(rawEnd)] as const,
            (h, [start, end], sl, self) => {
              if (start > end || end > sl.len) {
                throwTrap("T002", "slice range out of bounds");
              }
              return wrapViewHandle(h, self, hc, h.payloadPtr, h.sliceOffset + start, end - start);
            },
          );
        } else if (t.k === "pool") {
          const poolSpec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "pool" }>;
          const lenOff = meta[poolSpec.lenIdx]!;
          const capOff = meta[poolSpec.capIdx]!;
          const elemSize = meta[hc.elemSizeIdx!]!;
          const handleTy = handleT(t.elem);
          const optHandleTy = optionT(handleTy, "undefined");
          const handleSize = meta[hc.handleSizeIdx!]!;
          const optHandleSize = meta[hc.optHandleSizeIdx!]!;
          const pfx = `triad_wp_${hc.layoutId}`;
          const wInsert = exports[`${pfx}_insert`] as (pp: number, vp: number, rp: number) => void;
          const wGet = exports[`${pfx}_get`] as (pp: number, hp: number, rp: number) => void;
          const wSet = exports[`${pfx}_set`] as (pp: number, hp: number, vp: number) => void;
          const wRemove = exports[`${pfx}_remove`] as (pp: number, hp: number, rp: number) => void;
          const wHas = exports[`${pfx}_has`] as (pp: number, hp: number) => number;
          const wClear = exports[`${pfx}_clear`] as (pp: number) => void;
          const wFirstHandle = exports[`${pfx}_first_handle`] as (pp: number, rp: number) => void;
          const wNextHandle = exports[`${pfx}_next_handle`] as (
            pp: number,
            hp: number,
            rp: number,
          ) => void;
          const validateElem = (rawVal: unknown): unknown => validateJsValue(t.elem, rawVal, null);
          const validateHandle = (rawHandle: unknown): unknown => validateJsValue(handleTy, rawHandle, null);

          defineGetter("length", checkAlive, (h) => getDv().getUint32(h.payloadPtr + lenOff, true));
          defineGetter("capacity", checkAlive, (h) => getDv().getUint32(h.payloadPtr + capOff, true));
          defineHandleMethod("insert", checkAlive, validateElem, (h, val) =>
            withScratch2(elemSize, optHandleSize, (valPtr, retPtr) => {
              writeValidatedValue(t.elem, valPtr, val);
              wInsert(h.payloadPtr, valPtr, retPtr);
              return readWasmValue(optHandleTy, retPtr);
            }),
          );
          defineHandleMethod("get", checkAlive, validateHandle, (h, ph) =>
            withScratch2(handleSize, elemSize, (hPtr, retPtr) => {
              writeValidatedValue(handleTy, hPtr, ph);
              wGet(h.payloadPtr, hPtr, retPtr);
              checkTrap();
              return readWasmValue(t.elem, retPtr);
            }),
          );
          defineHandleMethod(
            "set",
            checkAlive,
            (rawHandle: unknown, rawVal: unknown) => [validateHandle(rawHandle), validateElem(rawVal)] as const,
            (h, [ph, val]) =>
              withScratch2(handleSize, elemSize, (hPtr, valPtr) => {
                writeValidatedValue(handleTy, hPtr, ph);
                writeValidatedValue(t.elem, valPtr, val);
                wSet(h.payloadPtr, hPtr, valPtr);
                checkTrap();
              }),
          );
          defineHandleMethod("remove", checkAlive, validateHandle, (h, ph) =>
            withScratch2(handleSize, elemSize, (hPtr, retPtr) => {
              writeValidatedValue(handleTy, hPtr, ph);
              wRemove(h.payloadPtr, hPtr, retPtr);
              checkTrap();
              return readWasmValue(t.elem, retPtr);
            }),
          );
          defineHandleMethod("has", checkAlive, validateHandle, (h, ph) =>
            withScratch(handleSize, (hPtr) => {
              writeValidatedValue(handleTy, hPtr, ph);
              return wHas(h.payloadPtr, hPtr) !== 0;
            }),
          );
          defineZeroArgMethod("clear", checkAlive, (h) => {
            wClear(h.payloadPtr);
          });
          defineZeroArgMethod("firstHandle", checkAlive, (h) =>
            withScratch(optHandleSize, (retPtr) => {
              wFirstHandle(h.payloadPtr, retPtr);
              return readWasmValue(optHandleTy, retPtr);
            }),
          );
          defineHandleMethod("nextHandle", checkAlive, validateHandle, (h, ph) =>
            withScratch2(handleSize, optHandleSize, (hPtr, retPtr) => {
              writeValidatedValue(handleTy, hPtr, ph);
              wNextHandle(h.payloadPtr, hPtr, retPtr);
              checkTrap();
              return readWasmValue(optHandleTy, retPtr);
            }),
          );
        } else if (t.k === "arena") {
          const arSpec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "arena" }>;
          const capOff = meta[arSpec.capIdx]!;
          const offOff = meta[arSpec.offsetIdx]!;
          const wReset = exports.triad_wa_reset as (ap: number) => void;

          defineGetter("capacity", checkAlive, (h) => getDv().getUint32(h.payloadPtr + capOff, true));
          defineGetter("used", checkAlive, (h) => getDv().getUint32(h.payloadPtr + offOff, true));
          defineGetter("remaining", checkAlive, (h) => {
            const dv = getDv();
            return (
              (dv.getUint32(h.payloadPtr + capOff, true) - dv.getUint32(h.payloadPtr + offOff, true)) >>> 0
            );
          });
          defineZeroArgMethod("reset", checkAlive, (h) => {
            wReset(h.payloadPtr);
          });
        } else if (t.k === "ringTx") {
          const rSpec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "ringTx" | "ringRx" }>;
          const capOff = meta[rSpec.capIdx]!;
          const elemSize = meta[hc.elemSizeIdx!]!;
          const wPush = exports[`triad_wrt_${hc.layoutId}_push`] as (rp: number, vp: number) => number;
          const validateElem = (raw: unknown): unknown => validateJsValue(t.elem, raw, null);

          defineGetter("capacity", checkAlive, (h) => getDv().getUint32(h.payloadPtr + capOff, true));
          defineHandleMethod("push", checkAlive, validateElem, (h, val) =>
            withScratch(elemSize, (valPtr) => {
              writeValidatedValue(t.elem, valPtr, val);
              return wPush(h.payloadPtr, valPtr) !== 0;
            }),
          );
        } else if (t.k === "ringRx") {
          const rSpec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "ringTx" | "ringRx" }>;
          const capOff = meta[rSpec.capIdx]!;
          const optElemTy = optionT(t.elem, "undefined");
          const optElemSize = meta[hc.optElemSizeIdx!]!;
          const wPop = exports[`triad_wrr_${hc.layoutId}_pop`] as (rp: number, retp: number) => void;

          defineGetter("capacity", checkAlive, (h) => getDv().getUint32(h.payloadPtr + capOff, true));
          defineZeroArgMethod("pop", checkAlive, (h) => {
            if (hc.isOptionElem) {
              throwTrap("T003", "RingRx<Option>.pop() is forbidden");
            }
            return withScratch(optElemSize, (retPtr) => {
              wPop(h.payloadPtr, retPtr);
              return readWasmValue(optElemTy, retPtr);
            });
          });
        } else if (t.k === "record" && t.ownedStruct) {
          const recSpec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "record" }>;
          for (let fi = 0; fi < t.fields.length; fi++) {
            const f = t.fields[fi]!;
            const fieldOff = meta[recSpec.fieldOffsetIdxs[fi]!]!;
            if (isOwnedStrictType(f.type)) {
              const fhc = handleClassOf(f.type);
              const fieldSize = meta[fhc.payloadSizeIdx]!;
              const desc: PropertyDescriptor = {
                get(this: unknown): object {
                  const h = checkThis(this);
                  checkAlive(h);
                  return wrapViewHandle(h, this as object, fhc, (h.payloadPtr + fieldOff) >>> 0, 0, 0);
                },
                enumerable: false,
                configurable: false,
              };
              if (!f.readonly) {
                desc.set = function (this: unknown, rawVal: unknown): void {
                  const h = checkThis(this);
                  checkAlive(h);
                  const src = unwrapHandle(rawVal);
                  if (!src) {
                    throwTrap("T003", "expected native handle for OwnedStruct field assignment");
                  }
                  if (
                    src.kind !== fhc.kind ||
                    src.layoutId !== fhc.layoutId ||
                    !classCompat(src.classId, fhc.classId)
                  ) {
                    throwTrap("T003", "native handle type mismatch on OwnedStruct field assignment");
                  }
                  if (src.ctx !== h.ctx || src.isView || !src.alive || src.root === h.root) {
                    throwTrap("T008", "invalid move into OwnedStruct field");
                  }
                  const fieldPtr = (h.payloadPtr + fieldOff) >>> 0;
                  const oldAllocs = Number(
                    exports.triad_wasm_count_allocs_by_layout(fhc.layoutId, fieldPtr),
                  );
                  const newAllocs = src.ownedAllocs;
                  exports.triad_wasm_drop_by_layout(fhc.layoutId, fieldPtr);
                  const u8 = getU8();
                  u8.copyWithin(fieldPtr, src.payloadPtr, src.payloadPtr + fieldSize);
                  u8.fill(0, src.payloadPtr, src.payloadPtr + fieldSize);
                  const oldSrcPtr = src.payloadPtr;
                  src.payloadPtr = 0;
                  src.alive = false;
                  src.ownedAllocs = 0;
                  finalizer.unregister(src);
                  exports.triad_wasm_free(oldSrcPtr);
                  h.root.ownedAllocs += newAllocs - oldAllocs;
                  exports.triad_wasm_add_managed_handles(-BigInt(oldAllocs));
                  h.root.epoch = bumpEpoch(h.root.epoch);
                };
              }
              Object.defineProperty(proto, f.name, desc);
            } else {
              const desc: PropertyDescriptor = {
                get(this: unknown): unknown {
                  const h = checkThis(this);
                  checkAlive(h);
                  return readWasmValue(f.type, (h.payloadPtr + fieldOff) >>> 0);
                },
                enumerable: false,
                configurable: false,
              };
              if (!f.readonly) {
                desc.set = function (this: unknown, rawVal: unknown): void {
                  const h = checkThis(this);
                  checkAlive(h);
                  const val = validateJsValue(f.type, rawVal, null);
                  checkAlive(h);
                  writeValidatedValue(f.type, (h.payloadPtr + fieldOff) >>> 0, val);
                };
              }
              Object.defineProperty(proto, f.name, desc);
            }
          }
        }

        handleCtors.push(Ctor);
      }

      /* ---- Slice Byte-Range Helper & triad_check_slice_overlap ---- */

      const sliceByteRange = (h: WasmHandleState): { readonly ptr: number; readonly bytes: number } => {
        if (!isHandleValid(h)) {
          return throwTrap("T008", "use of moved or disposed Vec/Slice handle");
        }
        if (h.kind === "vec") {
          const spec = schema.layouts[h.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "vec" }>;
          const dv = getDv();
          const data = dv.getUint32(h.payloadPtr + meta[spec.dataIdx]!, true) >>> 0;
          const len = dv.getUint32(h.payloadPtr + meta[spec.lenIdx]!, true) >>> 0;
          if (data === 0) return throwTrap("T008", "use of moved or disposed Vec");
          return { ptr: data, bytes: len * h.elemSize };
        }
        if (h.kind === "slice") {
          const hc = schema.handleClasses[h.classId]!;
          const sl = resolveSlice(h, hc.vecLayoutId!, h.elemSize);
          if (!sl) return throwTrap("T008", "use of invalidated Slice handle");
          return { ptr: sl.dataPtr, bytes: sl.len * h.elemSize };
        }
        return throwTrap("T003", "expected Vec or Slice handle");
      };

      const triad_check_slice_overlap = function (
        a?: unknown,
        b?: unknown,
        file?: string,
        line?: number,
        col?: number,
      ): void {
        if (arguments.length < 2) {
          throwTrap("T003", "expected two Vec/Slice handles");
        }
        const ha = unwrapHandle(a);
        const hb = unwrapHandle(b);
        if (!ha || !hb) {
          throwTrap("T003", "expected Vec or Slice handles for overlap check");
        }
        if (ha.ctx !== ctx || hb.ctx !== ctx) {
          throwTrap("T008", "native handle belongs to a different instance");
        }
        const ra = sliceByteRange(ha);
        const rb = sliceByteRange(hb);
        if (rangesOverlap(ra.ptr, ra.bytes, rb.ptr, rb.bytes)) {
          const ln = typeof line === "number" && Number.isFinite(line) ? Math.trunc(line) : 0;
          const cl = typeof col === "number" && Number.isFinite(col) ? Math.trunc(col) : 0;
          const pos: Pos | undefined =
            ln > 0 ? { file: typeof file === "string" ? file : "", line: ln, col: cl } : undefined;
          throwTrap("T013", "overlapping slice arguments", pos);
        }
      };

      /* ---- Exported Function Wrappers (2-Phase Reentrancy Safe) ---- */

      const makeExportedFn = (fn: WasmFnSchema): ((...args: unknown[]) => unknown) => {
        const wasmThunk = exports[fn.exportName] as (argsPtr: number, retPtr: number) => void;
        const argsSize = fn.argsSizeIdx >= 0 ? meta[fn.argsSizeIdx]! : 0;
        const retSize = fn.retSizeIdx >= 0 ? meta[fn.retSizeIdx]! : 0;
        const paramMeta = fn.params.map((p) => {
          const off = meta[p.offsetIdx]!;
          if (p.mode === "ref" || p.mode === "mut") {
            const inner = unwrapBorrow(p.ty);
            if (inner.k === "slice") {
              const slHc = handleClassOf(inner);
              const vecHc = handleClassOf(vecT(inner.elem));
              const slSpec = schema.layouts[slHc.layoutId] as Extract<
                WasmLayoutMetaSpec,
                { readonly k: "slice" }
              >;
              const vecSpec = schema.layouts[vecHc.layoutId] as Extract<
                WasmLayoutMetaSpec,
                { readonly k: "vec" }
              >;
              return {
                kind: "sliceBorrow" as const,
                isMut: p.mode === "mut",
                off,
                slHc,
                vecHc,
                slDataOff: meta[slSpec.dataIdx]!,
                slLenOff: meta[slSpec.lenIdx]!,
                vecDataOff: meta[vecSpec.dataIdx]!,
                vecLenOff: meta[vecSpec.lenIdx]!,
                vecPayloadSize: meta[vecHc.payloadSizeIdx]!,
                elemSize: meta[slSpec.elemSizeIdx]!,
              };
            }
            const hc = handleClassOf(inner);
            return {
              kind: "ptrBorrow" as const,
              isMut: p.mode === "mut",
              off,
              hc,
              payloadSize: meta[hc.payloadSizeIdx]!,
            };
          }
          return { kind: "value" as const, off, ty: p.ty };
        });

        return (...jsArgs: unknown[]): unknown => {
          const pendingMoves: WasmHandleState[] = [];
          const phase1Values: unknown[] = new Array(paramMeta.length);
          const borrowHandles: (WasmHandleState | undefined)[] = new Array(paramMeta.length);

          // Phase 1: Validate all JS arguments and unwrap borrows (may run arbitrary JS getters; zero Wasm writes).
          for (let i = 0; i < paramMeta.length; i++) {
            const pm = paramMeta[i]!;
            const jsArg = i < jsArgs.length ? jsArgs[i] : undefined;
            if (pm.kind === "sliceBorrow") {
              const bh = unwrapHandle(jsArg);
              if (!bh) throwTrap("T003", "expected Slice or Vec handle");
              if (bh.ctx !== ctx) throwTrap("T008", "native handle belongs to a different instance");
              if (
                bh.kind === "slice" &&
                bh.layoutId === pm.slHc.layoutId &&
                classCompat(bh.classId, pm.slHc.classId)
              ) {
                if (!resolveSlice(bh, pm.vecHc.layoutId, pm.elemSize)) {
                  throwTrap("T008", "use of invalidated Slice handle");
                }
              } else if (
                bh.kind === "vec" &&
                bh.layoutId === pm.vecHc.layoutId &&
                classCompat(bh.classId, pm.vecHc.classId)
              ) {
                if (!isHandleValid(bh) || !hasLiveBacking(bh)) {
                  throwTrap("T008", "use of moved or disposed Vec handle");
                }
              } else {
                throwTrap("T003", "Slice/Vec element type mismatch");
              }
              borrowHandles[i] = bh;
            } else if (pm.kind === "ptrBorrow") {
              const bh = unwrapHandle(jsArg);
              if (!bh) throwTrap("T003", "expected native handle");
              const compat = pm.isMut ? classCompatMut : classCompat;
              if (
                bh.kind !== pm.hc.kind ||
                bh.layoutId !== pm.hc.layoutId ||
                !compat(bh.classId, pm.hc.classId)
              ) {
                throwTrap("T003", "native handle type mismatch");
              }
              if (bh.ctx !== ctx || !isHandleValid(bh) || !hasLiveBacking(bh)) {
                throwTrap("T008", "use of moved, disposed, or foreign native handle");
              }
              borrowHandles[i] = bh;
            } else {
              phase1Values[i] = validateJsValue(pm.ty, jsArg, pendingMoves);
            }
          }

          // Phase 2 (zero JS execution): Re-validate moves & borrows, resolve fresh slices, check aliasing/T013.
          for (const mh of pendingMoves) {
            if (mh.isView || !mh.alive) {
              throwTrap("T008", "use of moved, disposed, or borrowed native handle");
            }
          }

          const borrows: BorrowRecord[] = [];
          const resolvedSlices: ({ readonly dataPtr: number; readonly len: number } | undefined)[] =
            new Array(paramMeta.length);

          for (let i = 0; i < paramMeta.length; i++) {
            const pm = paramMeta[i]!;
            const bh = borrowHandles[i];
            if (!bh) continue;
            if (pm.kind === "sliceBorrow") {
              let sl: { readonly dataPtr: number; readonly len: number };
              if (bh.kind === "slice") {
                const r = resolveSlice(bh, pm.vecHc.layoutId, pm.elemSize);
                if (!r) throwTrap("T008", "use of invalidated Slice handle");
                sl = r;
              } else {
                if (!isHandleValid(bh) || !hasLiveBacking(bh)) {
                  throwTrap("T008", "use of moved or disposed Vec handle");
                }
                const dv = getDv();
                sl = {
                  dataPtr: dv.getUint32(bh.payloadPtr + pm.vecDataOff, true) >>> 0,
                  len: dv.getUint32(bh.payloadPtr + pm.vecLenOff, true) >>> 0,
                };
              }
              resolvedSlices[i] = sl;
              borrows.push({
                root: bh.root,
                containerPtr: bh.payloadPtr,
                containerBytes: pm.vecPayloadSize,
                slicePtr: sl.dataPtr,
                sliceBytes: sl.len * pm.elemSize,
                isMut: pm.isMut,
                isSlice: true,
              });
            } else if (pm.kind === "ptrBorrow") {
              if (!isHandleValid(bh) || !hasLiveBacking(bh)) {
                throwTrap("T008", "use of moved or disposed native handle");
              }
              borrows.push({
                root: bh.root,
                containerPtr: bh.payloadPtr,
                containerBytes: pm.payloadSize,
                slicePtr: 0,
                sliceBytes: 0,
                isMut: pm.isMut,
                isSlice: false,
              });
            }
          }

          for (let bi = 0; bi < borrows.length; bi++) {
            const a = borrows[bi]!;
            for (const mh of pendingMoves) {
              if (a.root === mh) {
                throwTrap("T008", "cannot borrow and move the same handle in one call");
              }
            }
            for (let bj = bi + 1; bj < borrows.length; bj++) {
              const b = borrows[bj]!;
              if (!a.isMut && !b.isMut) continue;
              if (a.root !== b.root) continue;
              if (a.isSlice && b.isSlice) {
                if (rangesOverlap(a.slicePtr, a.sliceBytes, b.slicePtr, b.sliceBytes)) {
                  throwTrap("T013", "overlapping slice arguments");
                }
              } else if (
                rangesOverlap(a.containerPtr, a.containerBytes, b.containerPtr, b.containerBytes)
              ) {
                throwTrap("T008", "exclusive mutable borrow aliasing violation");
              }
            }
          }

          // Allocate Wasm scratch BEFORE committing moves so OOM leaves all input handles untouched.
          const argsPtr = argsSize > 0 ? allocScratch(argsSize) : 0;
          let retPtr = 0;
          try {
            if (retSize > 0) retPtr = allocScratch(retSize);
            for (let i = 0; i < paramMeta.length; i++) {
              const pm = paramMeta[i]!;
              if (pm.kind === "sliceBorrow") {
                const sl = resolvedSlices[i]!;
                const dv = getDv();
                dv.setUint32(argsPtr + pm.off + pm.slDataOff, sl.dataPtr, true);
                dv.setUint32(argsPtr + pm.off + pm.slLenOff, sl.len, true);
              } else if (pm.kind === "ptrBorrow") {
                getDv().setUint32(argsPtr + pm.off, borrowHandles[i]!.payloadPtr, true);
              } else {
                writeValidatedValue(pm.ty, argsPtr + pm.off, phase1Values[i]);
              }
            }

            wasmThunk(argsPtr, retPtr);

            // Post-call epoch invalidations for Mut<Vec> and Mut<OwnedStruct>.
            for (let i = 0; i < paramMeta.length; i++) {
              const pm = paramMeta[i]!;
              if (pm.kind !== "ptrBorrow" || !pm.isMut) continue;
              const bh = borrowHandles[i]!;
              if (pm.hc.kind === "vec") {
                bh.root.sliceEpoch = bumpEpoch(bh.root.sliceEpoch);
              } else if (pm.hc.kind === "ownedStruct") {
                if (pm.hc.hasMutableOwnedField) {
                  bh.root.epoch = bumpEpoch(bh.root.epoch);
                  bh.root.sliceEpoch = bumpEpoch(bh.root.sliceEpoch);
                } else if (pm.hc.containsVec) {
                  bh.root.sliceEpoch = bumpEpoch(bh.root.sliceEpoch);
                }
              }
            }

            checkTrap();
            if (fn.ret.k === "void" || fn.ret.k === "never") return undefined;
            return readWasmValue(fn.ret, retPtr);
          } finally {
            if (argsPtr !== 0) exports.triad_wasm_free(argsPtr);
            if (retPtr !== 0) exports.triad_wasm_free(retPtr);
          }
        };
      };

      const inst: Record<PropertyKey, unknown> = {};
      const liveAllocsFn = (): number => Number(exports.triad_wasm_live_allocs());
      const liveManagedHandlesFn = (): number => Number(exports.triad_wasm_live_managed_handles());
      const allocStatsFn = (): AllocStats => ({
        liveAllocs: Number(exports.triad_wasm_live_allocs()),
        liveBytes: Number(exports.triad_wasm_live_bytes()),
        peakBytes: Number(exports.triad_wasm_peak_bytes()),
        totalAllocs: Number(BigInt.asUintN(64, exports.triad_wasm_total_allocs())),
        totalAllocBytes: Number(BigInt.asUintN(64, exports.triad_wasm_total_alloc_bytes())),
        totalReallocs: Number(BigInt.asUintN(64, exports.triad_wasm_total_reallocs())),
      });
      const allocLeakSitesFn = (): AllocLeakSite[] => {
        const len = exports.triad_wasm_alloc_sites_len() >>> 0;
        const sites: AllocLeakSite[] = [];
        for (let i = 0; i < len; i++) {
          const filePtr = exports.triad_wasm_alloc_site_file(i) >>> 0;
          sites.push({
            bytes: Number(BigInt.asUintN(64, exports.triad_wasm_alloc_site_bytes(i))),
            file: filePtr !== 0 ? readCString(filePtr) : "",
            line: exports.triad_wasm_alloc_site_line(i),
            col: exports.triad_wasm_alloc_site_col(i),
          });
        }
        return sites;
      };
      const clampBudget = (v: number, fallback: bigint): bigint => {
        if (typeof v !== "number" || !Number.isFinite(v)) {
          return v === Infinity ? 0x7fffffffffffffffn : fallback;
        }
        const t = Math.trunc(v);
        if (t >= 9223372036854775808) return 0x7fffffffffffffffn;
        if (t < -9223372036854775808) return -1n;
        return BigInt(t);
      };
      const setAllocBudgetFn = (
        liveLimit: number,
        totalLimit: number,
        forbidAny: boolean,
      ): AllocBudgetPrev => {
        const prevLiveBi = exports.triad_wasm_budget_live_limit();
        const prevTotalBi = exports.triad_wasm_budget_total_limit();
        const prev: AllocBudgetPrev = {
          prevLiveLimit: Number(prevLiveBi),
          prevTotalLimit: Number(prevTotalBi),
          prevForbidAny: exports.triad_wasm_budget_forbid_alloc() !== 0,
        };
        exports.triad_wasm_set_alloc_budget(
          clampBudget(liveLimit, prevLiveBi),
          clampBudget(totalLimit, prevTotalBi),
          forbidAny ? 1 : 0,
        );
        return prev;
      };
      const defineHookSym = (sym: symbol, fn: unknown): void => {
        Object.defineProperty(inst, sym, {
          value: fn,
          writable: false,
          enumerable: false,
          configurable: false,
        });
      };
      const defineExportFn = (name: string, fn: unknown): void => {
        Object.defineProperty(inst, name, {
          value: fn,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      };
      /* ---- Consuming OwnedStruct Destructuring & Native Handle Transfer (Stage 3C) ---- */

      const ARENA_HEADER_SIZE = 144;

      const consumeOwnedStructFn = (rawHandle: unknown): Record<string, unknown> => {
        const h = unwrapHandle(rawHandle);
        if (!h || h.kind !== "ownedStruct") {
          return throwTrap("T003", "expected OwnedStruct handle");
        }
        if (h.ctx !== ctx || h.isView || !h.alive) {
          return throwTrap("T008", "use of moved, borrowed, or disposed OwnedStruct handle");
        }
        const hc = schema.handleClasses[h.classId]!;
        if (hc.ty.k !== "record" || !hc.ty.ownedStruct) {
          return throwTrap("T003", "expected OwnedStruct handle");
        }
        const recSpec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "record" }>;
        const payloadPtr = h.payloadPtr;
        h.payloadPtr = 0;
        h.alive = false;
        exports.triad_wasm_add_managed_handles(-BigInt(h.ownedAllocs));
        h.ownedAllocs = 0;
        h.epoch = bumpEpoch(h.epoch);
        h.sliceEpoch = bumpEpoch(h.sliceEpoch);
        finalizer.unregister(h);

        const outObj: Record<string, unknown> = {};
        const fields = hc.ty.fields;
        try {
          for (let fi = 0; fi < fields.length; fi++) {
            const f = fields[fi]!;
            const fieldPtr = (payloadPtr + meta[recSpec.fieldOffsetIdxs[fi]!]!) >>> 0;
            const fv = readWasmValue(f.type, fieldPtr);
            if (isOwnedStrictType(f.type)) {
              const fSize = meta[layoutMetaOf(f.type).spec.sizeIdx]!;
              getU8().fill(0, fieldPtr, fieldPtr + fSize);
            }
            Object.defineProperty(outObj, f.name, {
              value: fv,
              writable: true,
              enumerable: true,
              configurable: true,
            });
          }
          return outObj;
        } catch (err) {
          exports.triad_wasm_drop_by_layout(hc.layoutId, payloadPtr);
          throw err;
        } finally {
          exports.triad_wasm_free(payloadPtr);
        }
      };

      const packPayload = (
        hc: WasmHandleClassSchema,
        payloadPtr: number,
        transferList: unknown[],
      ): Record<string, unknown> => {
        const t = hc.ty;
        const dv = getDv();
        const u8 = getU8();
        if (t.k === "vec") {
          const spec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "vec" }>;
          const dataPtr = dv.getUint32(payloadPtr + meta[spec.dataIdx]!, true) >>> 0;
          const len = dv.getUint32(payloadPtr + meta[spec.lenIdx]!, true) >>> 0;
          const cap = dv.getUint32(payloadPtr + meta[spec.capIdx]!, true) >>> 0;
          const elemSize = meta[spec.elemSizeIdx]!;
          const nbytes = len * elemSize;
          const ab = new ArrayBuffer(nbytes);
          if (nbytes > 0 && dataPtr !== 0) {
            new Uint8Array(ab).set(u8.subarray(dataPtr, dataPtr + nbytes));
          }
          if (Array.isArray(transferList)) transferList.push(ab);
          exports.triad_wasm_drop_by_layout(hc.layoutId, payloadPtr);
          return { __triadPackedHandle: true, kind: "vec", classKey: hc.key, len, cap, buf: ab };
        }
        if (t.k === "pool") {
          const spec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "pool" }>;
          const bufPtr = dv.getUint32(payloadPtr + meta[spec.bufIdx]!, true) >>> 0;
          const len = dv.getUint32(payloadPtr + meta[spec.lenIdx]!, true) >>> 0;
          const cap = dv.getUint32(payloadPtr + meta[spec.capIdx]!, true) >>> 0;
          const freeTop = dv.getUint32(payloadPtr + meta[spec.freeTopIdx]!, true) >>> 0;
          const id = dv.getUint32(payloadPtr + meta[spec.idIdx]!, true) >>> 0;
          const allocBytes = dv.getUint32(payloadPtr + meta[spec.allocBytesIdx]!, true) >>> 0;
          const ab = new ArrayBuffer(allocBytes);
          if (allocBytes > 0 && bufPtr !== 0) {
            new Uint8Array(ab).set(u8.subarray(bufPtr, bufPtr + allocBytes));
          }
          if (Array.isArray(transferList)) transferList.push(ab);
          exports.triad_wasm_drop_by_layout(hc.layoutId, payloadPtr);
          return {
            __triadPackedHandle: true,
            kind: "pool",
            classKey: hc.key,
            allocBytes,
            cap,
            len,
            freeTop,
            id,
            buf: ab,
          };
        }
        if (t.k === "arena") {
          const spec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "arena" }>;
          const bufPtr = dv.getUint32(payloadPtr + meta[spec.bufIdx]!, true) >>> 0;
          const cap = dv.getUint32(payloadPtr + meta[spec.capIdx]!, true) >>> 0;
          const offset = dv.getUint32(payloadPtr + meta[spec.offsetIdx]!, true) >>> 0;
          const depth = dv.getUint32(payloadPtr + meta[spec.depthIdx]!, true) >>> 0;
          const id = dv.getUint32(payloadPtr + meta[spec.idIdx]!, true) >>> 0;
          const nbytes = ARENA_HEADER_SIZE + cap;
          const ab = new ArrayBuffer(nbytes);
          if (bufPtr !== 0) {
            new Uint8Array(ab).set(u8.subarray(bufPtr, bufPtr + nbytes));
          }
          if (Array.isArray(transferList)) transferList.push(ab);
          exports.triad_wasm_drop_by_layout(hc.layoutId, payloadPtr);
          return {
            __triadPackedHandle: true,
            kind: "arena",
            classKey: hc.key,
            cap,
            offset,
            depth,
            id,
            buf: ab,
          };
        }
        if (t.k === "ringTx" || t.k === "ringRx") {
          const spec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "ringTx" | "ringRx" }>;
          const isTx = t.k === "ringTx";
          const ringId = dv.getUint32(payloadPtr + meta[spec.ringIdIdx]!, true) >>> 0;
          const cap = dv.getUint32(payloadPtr + meta[spec.capIdx]!, true) >>> 0;
          const elemSize = meta[spec.elemSizeIdx]!;
          if (ringId === 0) return throwTrap("T008", "use of moved Ring handle");
          const tok = ringHost.packRing(ringId, isTx, hc.key, Array.isArray(transferList) ? transferList : []);
          if (!tok) return throwTrap("T008", "failed to pack Ring handle");
          exports.triad_wasm_ring_untrack?.(ringId, isTx ? 1 : 0, cap, elemSize);
          dv.setUint32(payloadPtr + meta[spec.ringIdIdx]!, 0, true);
          dv.setUint32(payloadPtr + meta[spec.capIdx]!, 0, true);
          return tok as Record<string, unknown>;
        }
        if (t.k === "record" && t.ownedStruct) {
          const spec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "record" }>;
          const size = meta[spec.sizeIdx]!;
          const children: Record<string, unknown> = {};
          const reclaimPackedTree = (v: unknown): void => {
            if (!v || typeof v !== "object") return;
            const rec = v as Record<string, unknown>;
            if (rec.__triadPackedHandle !== true) return;
            if (rec.kind === "ringTx" || rec.kind === "ringRx") {
              ringHost.reclaimRingToken(rec);
            } else if (rec.kind === "ownedStruct" && rec.children && typeof rec.children === "object") {
              for (const child of Object.values(rec.children as Record<string, unknown>)) {
                reclaimPackedTree(child);
              }
            }
          };
          try {
            for (let fi = 0; fi < t.fields.length; fi++) {
              const f = t.fields[fi]!;
              if (!isOwnedStrictType(f.type)) continue;
              const fhc = handleClassOf(f.type);
              const fieldPtr = (payloadPtr + meta[spec.fieldOffsetIdxs[fi]!]!) >>> 0;
              children[f.name] = packPayload(fhc, fieldPtr, transferList);
            }
            const rawAb = new ArrayBuffer(size);
            new Uint8Array(rawAb).set(getU8().subarray(payloadPtr, payloadPtr + size));
            if (Array.isArray(transferList)) transferList.push(rawAb);
            getU8().fill(0, payloadPtr, payloadPtr + size);
            return {
              __triadPackedHandle: true,
              kind: "ownedStruct",
              classKey: hc.key,
              raw: rawAb,
              children,
            };
          } catch (err) {
            for (const child of Object.values(children)) {
              reclaimPackedTree(child);
            }
            throw err;
          }
        }
        return throwTrap("T003", "handle type is not Send and cannot be transferred");
      };

      const ownsHandleFn = (rawHandle: unknown): boolean => {
        const h = unwrapHandle(rawHandle);
        return h !== undefined && h.ctx === ctx;
      };

      const packHandleFn = (rawHandle: unknown, transferList: unknown[] = []): unknown => {
        const h = unwrapHandle(rawHandle);
        if (!h) return throwTrap("T003", "expected native handle to pack");
        if (h.ctx !== ctx || h.isView || !h.alive) {
          return throwTrap("T008", "use of moved, borrowed, or disposed handle on transfer");
        }
        const hc = schema.handleClasses[h.classId]!;
        if (hc.isSend === false || hc.kind === "slice") {
          return throwTrap("T003", "handle type is not Send and cannot be transferred");
        }
        const payloadPtr = h.payloadPtr;
        h.payloadPtr = 0;
        h.alive = false;
        exports.triad_wasm_add_managed_handles(-BigInt(h.ownedAllocs));
        h.ownedAllocs = 0;
        h.epoch = bumpEpoch(h.epoch);
        h.sliceEpoch = bumpEpoch(h.sliceEpoch);
        finalizer.unregister(h);
        try {
          return packPayload(hc, payloadPtr, transferList);
        } catch (err) {
          exports.triad_wasm_drop_by_layout(hc.layoutId, payloadPtr);
          throw err;
        } finally {
          exports.triad_wasm_free(payloadPtr);
        }
      };

      const unpackPayload = (
        hc: WasmHandleClassSchema,
        tok: Record<string, unknown>,
        dstPtr: number,
      ): void => {
        const t = hc.ty;
        if (t.k === "vec") {
          const spec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "vec" }>;
          const len = validateU32(tok.len);
          const cap = validateU32(tok.cap);
          const elemSize = meta[spec.elemSizeIdx]!;
          const nbytes = len * elemSize;
          if (nbytes >= 4294967296) throwTrap("T006", "allocation size overflow");
          const ab = tok.buf;
          if (!(ab instanceof ArrayBuffer)) throwTrap("T003", "expected ArrayBuffer in transferred Vec");
          if (ab.byteLength < nbytes) throwTrap("T003", "truncated transferred Vec buffer");
          const wRestore = exports[`triad_wv_${hc.layoutId}_restore`] as (
            dst: number,
            src: number,
            l: number,
            c: number,
          ) => void;
          withScratch(Math.max(1, nbytes), (srcPtr) => {
            if (nbytes > 0) getU8().set(new Uint8Array(ab, 0, nbytes), srcPtr);
            wRestore(dstPtr, srcPtr, len, cap);
            checkTrap();
          });
          return;
        }
        if (t.k === "pool") {
          const allocBytes = validateU32(tok.allocBytes);
          const cap = validateU32(tok.cap);
          const len = validateU32(tok.len);
          const freeTop = validateU32(tok.freeTop);
          const id = validateU32(tok.id);
          const ab = tok.buf;
          if (!(ab instanceof ArrayBuffer) || ab.byteLength < allocBytes) {
            throwTrap("T003", "invalid transferred Pool buffer");
          }
          const wRestore = exports[`triad_wp_${hc.layoutId}_restore`] as (
            dst: number,
            src: number,
            abLen: number,
            c: number,
            l: number,
            ft: number,
            pid: number,
          ) => void;
          withScratch(Math.max(1, allocBytes), (srcPtr) => {
            if (allocBytes > 0) getU8().set(new Uint8Array(ab, 0, allocBytes), srcPtr);
            wRestore(dstPtr, srcPtr, allocBytes, cap, len, freeTop, id);
            checkTrap();
          });
          return;
        }
        if (t.k === "arena") {
          const cap = validateU32(tok.cap);
          const offset = validateU32(tok.offset);
          const depth = validateU32(tok.depth);
          const id = validateU32(tok.id);
          const nbytes = ARENA_HEADER_SIZE + cap;
          if (nbytes >= 4294967296) throwTrap("T006", "allocation size overflow");
          const ab = tok.buf;
          if (!(ab instanceof ArrayBuffer) || ab.byteLength < nbytes) {
            throwTrap("T003", "invalid transferred Arena buffer");
          }
          const wRestore = exports.triad_wa_restore as (
            dst: number,
            src: number,
            c: number,
            off: number,
            dep: number,
            aid: number,
          ) => void;
          withScratch(nbytes, (srcPtr) => {
            getU8().set(new Uint8Array(ab, 0, nbytes), srcPtr);
            wRestore(dstPtr, srcPtr, cap, offset, depth, id);
            checkTrap();
          });
          return;
        }
        if (t.k === "ringTx" || t.k === "ringRx") {
          const spec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "ringTx" | "ringRx" }>;
          const isTx = t.k === "ringTx";
          const elemSize = meta[spec.elemSizeIdx]!;
          const unpacked = ringHost.unpackRing(tok, isTx, elemSize);
          if (!unpacked) throwTrap("T003", "invalid transferred Ring token");
          exports.triad_wasm_ring_track?.(unpacked.ringId, isTx ? 1 : 0, unpacked.cap, elemSize);
          const dv = getDv();
          dv.setUint32(dstPtr + meta[spec.ringIdIdx]!, unpacked.ringId, true);
          dv.setUint32(dstPtr + meta[spec.capIdx]!, unpacked.cap, true);
          return;
        }
        if (t.k === "record" && t.ownedStruct) {
          const spec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "record" }>;
          const size = meta[spec.sizeIdx]!;
          const rawAb = tok.raw;
          const children = tok.children as Record<string, unknown> | undefined;
          if (!(rawAb instanceof ArrayBuffer) || rawAb.byteLength < size || !children || typeof children !== "object") {
            throwTrap("T003", "invalid transferred OwnedStruct payload");
          }
          getU8().set(new Uint8Array(rawAb, 0, size), dstPtr);
          const ownedIdx: number[] = [];
          for (let fi = 0; fi < t.fields.length; fi++) {
            const f = t.fields[fi]!;
            if (!isOwnedStrictType(f.type)) continue;
            ownedIdx.push(fi);
            const fhc = handleClassOf(f.type);
            const fOff = meta[spec.fieldOffsetIdxs[fi]!]!;
            getU8().fill(0, dstPtr + fOff, dstPtr + fOff + meta[fhc.payloadSizeIdx]!);
          }
          let done = 0;
          try {
            for (const fi of ownedIdx) {
              const f = t.fields[fi]!;
              const fhc = handleClassOf(f.type);
              const fOff = meta[spec.fieldOffsetIdxs[fi]!]!;
              const ctok = children[f.name];
              if (!ctok || typeof ctok !== "object") {
                throwTrap("T003", "missing child token in transferred OwnedStruct");
              }
              unpackPayload(fhc, ctok as Record<string, unknown>, (dstPtr + fOff) >>> 0);
              done++;
            }
          } catch (err) {
            for (let k = done - 1; k >= 0; k--) {
              const fi = ownedIdx[k]!;
              const fhc = handleClassOf(t.fields[fi]!.type);
              const fOff = meta[spec.fieldOffsetIdxs[fi]!]!;
              exports.triad_wasm_drop_by_layout(fhc.layoutId, (dstPtr + fOff) >>> 0);
            }
            getU8().fill(0, dstPtr, dstPtr + size);
            throw err;
          }
          return;
        }
        throwTrap("T003", "unknown handle class on unpack");
      };

      const unpackHandleFn = (rawTok: unknown): unknown => {
        if (!rawTok || typeof rawTok !== "object") {
          return throwTrap("T003", "expected packed handle token");
        }
        const tok = rawTok as Record<string, unknown>;
        const ck = tok.classKey;
        if (typeof ck !== "string") {
          return throwTrap("T003", "missing classKey in packed handle token");
        }
        const cid = Object.hasOwn(schema.handleClassIdByKey, ck)
          ? schema.handleClassIdByKey[ck]
          : undefined;
        if (cid === undefined) {
          return throwTrap("T003", "incompatible handle classKey on unpack");
        }
        const hc = schema.handleClasses[cid]!;
        const payloadSize = meta[hc.payloadSizeIdx]!;
        return withScratch(payloadSize, (tmpPtr) => {
          getU8().fill(0, tmpPtr, tmpPtr + payloadSize);
          unpackPayload(hc, tok, tmpPtr);
          return wrapRootHandle(hc, tmpPtr);
        });
      };

      const reclaimRingTokenFn = (rawTok: unknown): void => {
        if (rawTok && typeof rawTok === "object") {
          ringHost.reclaimRingToken(rawTok as Record<string, unknown>);
        }
      };

      interface WasmRtBoxState {
        readonly kernelId: string;
        readonly freeFn: string;
        boxPtr: number;
        scratchPtr: number;
        scratchSamples: number;
        ownedAllocs: number;
        alive: boolean;
      }
      const rtBoxMap = new WeakMap<object, WasmRtBoxState>();
      const freeRtBox = (b: WasmRtBoxState, unregister = true): void => {
        if (!b.alive) return;
        b.alive = false;
        if (unregister) rtBoxFinalizer.unregister(b);
        if (b.scratchPtr !== 0) {
          exports.triad_wasm_free(b.scratchPtr);
          b.scratchPtr = 0;
          b.scratchSamples = 0;
        }
        if (b.ownedAllocs !== 0) {
          exports.triad_wasm_add_managed_handles(-BigInt(b.ownedAllocs));
          b.ownedAllocs = 0;
        }
        if (b.boxPtr !== 0) {
          (exports[b.freeFn] as (p: number) => void)(b.boxPtr);
          b.boxPtr = 0;
        }
      };
      const rtBoxFinalizer = new FinalizationRegistry<WasmRtBoxState>((b) => freeRtBox(b, false));

      const rtKernelMap = new Map<string, WasmRtAudioKernelSchema>();
      for (const ks of schema.rtAudioKernels ?? []) {
        rtKernelMap.set(ks.id, ks);
      }

      const rtKernelFn = (id: unknown): unknown => {
        if (typeof id !== "string") {
          return throwTrap("T003", "expected kernel id string");
        }
        const ks = rtKernelMap.get(id);
        if (!ks) {
          return throwTrap("T006", `unknown RT audio kernel id: ${id}`);
        }
        const stateSize = meta[ks.stateSizeIdx]!;
        const initWasm = exports[ks.initFn] as (p: number) => number;
        const renderWasm = exports[ks.renderFn] as (bp: number, op: number, s: number, f: number) => number;

        const renderBoxState = (b: WasmRtBoxState, out: unknown, framesRaw: unknown): void => {
          if (!b.alive) {
            throwTrap("T008", "use of freed RtAudioBox");
          }
          if (!(out instanceof Float32Array)) {
            throwTrap("T003", "expected Float32Array for RT audio output");
          }
          const frames = validateU32(framesRaw);
          const samples = out.length;
          if (samples > 0x3fffffff) {
            throwTrap("T006", "allocation size overflow");
          }
          if (samples > b.scratchSamples) {
            const nextPtr = exports.triad_wasm_alloc(samples * 4) >>> 0;
            if (nextPtr === 0) throwTrap("T006", "out of memory");
            if (b.scratchPtr !== 0) exports.triad_wasm_free(b.scratchPtr);
            b.scratchPtr = nextPtr;
            b.scratchSamples = samples;
          }
          if (samples > 0) {
            new Float32Array(memory.buffer, b.scratchPtr, samples).set(out);
          }
          const trapCode = renderWasm(b.boxPtr, b.scratchPtr, samples, frames) >>> 0;
          if (samples > 0) {
            out.set(new Float32Array(memory.buffer, b.scratchPtr, samples));
          }
          if (trapCode !== 0) checkTrap();
        };

        return {
          id: ks.id,
          renderCAddr: 0n,
          init(state: unknown): object {
            const pendingMoves: WasmHandleState[] = [];
            const validated = validateJsValue(ks.stateType, state, pendingMoves);
            for (const mh of pendingMoves) {
              if (mh.isView || !mh.alive) {
                return throwTrap("T008", "use of moved, disposed, or borrowed native handle");
              }
            }
            let ownedAllocs = 0;
            for (const mh of pendingMoves) ownedAllocs += mh.ownedAllocs;
            let boxPtr = 0;
            if (ks.stateOffsetIdx !== undefined) {
              boxPtr = initWasm(0) >>> 0;
              if (boxPtr === 0) {
                checkTrap();
                return throwTrap("T006", "out of memory allocating RtAudioBox");
              }
              const stateOff = meta[ks.stateOffsetIdx]!;
              try {
                writeValidatedValue(ks.stateType, (boxPtr + stateOff) >>> 0, validated);
              } catch (err) {
                (exports[ks.freeFn] as (bp: number) => void)(boxPtr);
                throw err;
              }
            } else {
              const allocSz = Math.max(1, stateSize);
              const tmpPtr = exports.triad_wasm_alloc(allocSz) >>> 0;
              if (tmpPtr === 0) return throwTrap("T006", "out of memory");
              try {
                getU8().fill(0, tmpPtr, tmpPtr + allocSz);
                writeValidatedValue(ks.stateType, tmpPtr, validated);
                boxPtr = initWasm(tmpPtr) >>> 0;
                if (boxPtr === 0) {
                  if (isOwnedStrictType(ks.stateType)) {
                    const layId = schema.layoutIdByKey[cLayoutKey(ks.stateType)];
                    if (layId !== undefined) exports.triad_wasm_drop_by_layout(layId, tmpPtr);
                  }
                  checkTrap();
                  return throwTrap("T006", "out of memory allocating RtAudioBox");
                }
              } finally {
                exports.triad_wasm_free(tmpPtr);
              }
            }
            if (ownedAllocs !== 0) {
              exports.triad_wasm_add_managed_handles(BigInt(ownedAllocs));
            }
            const bState: WasmRtBoxState = {
              kernelId: ks.id,
              freeFn: ks.freeFn,
              boxPtr,
              scratchPtr: 0,
              scratchSamples: 0,
              ownedAllocs,
              alive: true,
            };
            const boxObj: Record<string | symbol, unknown> = {
              get boxPtr(): bigint {
                return 0n;
              },
              get renderCAddr(): bigint {
                return 0n;
              },
              render(out: unknown, frames: unknown): void {
                renderBoxState(bState, out, frames);
              },
              free(): void {
                freeRtBox(bState);
              },
              dispose(): void {
                freeRtBox(bState);
              },
              [Symbol.dispose](): void {
                freeRtBox(bState);
              },
            };
            Object.defineProperty(boxObj, NATIVE_HANDLE_SYMBOL, { value: true, enumerable: false });
            rtBoxMap.set(boxObj, bState);
            rtBoxFinalizer.register(boxObj, bState, bState);
            return boxObj;
          },
          render(box: unknown, out: unknown, frames: unknown): void {
            const bState = typeof box === "object" && box !== null ? rtBoxMap.get(box) : undefined;
            if (!bState || bState.kernelId !== ks.id) {
              throwTrap("T003", "expected RtAudioBox for this kernel");
            }
            renderBoxState(bState, out, frames);
          },
          free(box: unknown): void {
            const bState = typeof box === "object" && box !== null ? rtBoxMap.get(box) : undefined;
            if (!bState || bState.kernelId !== ks.id) {
              throwTrap("T003", "expected RtAudioBox for this kernel");
            }
            freeRtBox(bState);
          },
        };
      };

      const disposeIfOwnedFn = (val: unknown): void => {
        const h = unwrapHandle(val);
        if (!h || h.ctx !== ctx || h.isView || !h.alive) return;
        disposeRootHandle(h, true);
      };

      const materializeNativeFn = (nativeKey: unknown, payload: unknown): unknown => {
        if (typeof nativeKey !== "string") {
          return throwTrap("T003", "expected string nativeKey for materializeNative");
        }
        const cid = Object.hasOwn(schema.handleClassIdByKey, nativeKey)
          ? schema.handleClassIdByKey[nativeKey]
          : undefined;
        if (cid === undefined) {
          return throwTrap("T003", `unknown native handle classKey '${nativeKey}'`);
        }
        const hc = schema.handleClasses[cid]!;
        if (!isMaterializableHandleType(hc.ty)) {
          return throwTrap("T003", `handle class '${nativeKey}' cannot be materialized`);
        }
        if (hc.kind === "vec" && hc.ty.k === "vec") {
          if (!Array.isArray(payload)) {
            return throwTrap("T003", "expected array payload for Vec materialization");
          }
          const len = payload.length;
          const elemTy = hc.ty.elem;
          const validatedElems = new Array<unknown>(len);
          for (let i = 0; i < len; i++) {
            validatedElems[i] = validateJsValue(elemTy, payload[i], null);
          }
          const elemSize = meta[hc.elemSizeIdx!]!;
          const payloadSize = meta[hc.payloadSizeIdx]!;
          const srcBytes = len * elemSize;
          if (srcBytes >= 4294967296) {
            return throwTrap("T006", "allocation size overflow");
          }
          const restoreFn = exports[`triad_wv_${hc.layoutId}_restore`] as (
            dst: number,
            src: number,
            l: number,
            c: number,
          ) => void;
          return withScratch2(Math.max(1, srcBytes), payloadSize, (srcPtr, dstPtr) => {
            if (srcBytes > 0) getU8().fill(0, srcPtr, srcPtr + srcBytes);
            for (let i = 0; i < len; i++) {
              writeValidatedValue(elemTy, (srcPtr + i * elemSize) >>> 0, validatedElems[i]);
            }
            getU8().fill(0, dstPtr, dstPtr + payloadSize);
            restoreFn(dstPtr, srcPtr, len, len);
            checkTrap();
            return wrapRootHandle(hc, dstPtr);
          });
        }
        if (hc.kind === "ownedStruct" && hc.ty.k === "record") {
          if (typeof payload !== "object" || payload === null) {
            return throwTrap("T003", "expected object payload for OwnedStruct materialization");
          }
          const recTy = hc.ty;
          const obj = payload as Record<string, unknown>;
          const pendingMoves: WasmHandleState[] = [];
          const validatedFields: unknown[] = [];
          for (const f of recTy.fields) {
            validatedFields.push(validateJsValue(f.type, obj[f.name], pendingMoves));
          }
          for (const mh of pendingMoves) {
            if (mh.isView || !mh.alive) {
              return throwTrap("T008", "use of moved, disposed, or borrowed native handle");
            }
          }
          const spec = layoutMetaOf(recTy).spec as Extract<WasmLayoutMetaSpec, { readonly k: "record" }>;
          const payloadSize = meta[hc.payloadSizeIdx]!;
          const boxPtr = exports.triad_wasm_alloc(payloadSize) >>> 0;
          if (boxPtr === 0) {
            return throwTrap("T006", "out of memory");
          }
          try {
            getU8().fill(0, boxPtr, boxPtr + payloadSize);
            for (let i = 0; i < recTy.fields.length; i++) {
              writeValidatedValue(
                recTy.fields[i]!.type,
                (boxPtr + meta[spec.fieldOffsetIdxs[i]!]!) >>> 0,
                validatedFields[i],
              );
            }
            return wrapRootHandle(hc, boxPtr, boxPtr);
          } catch (err) {
            exports.triad_wasm_free(boxPtr);
            throw err;
          }
        }
        return throwTrap("T003", `handle class '${nativeKey}' cannot be materialized`);
      };

      defineHookSym(LIVE_ALLOCS_SYMBOL, liveAllocsFn);
      defineHookSym(LIVE_MANAGED_HANDLES_SYMBOL, liveManagedHandlesFn);
      defineHookSym(CHECK_SLICE_OVERLAP_SYMBOL, triad_check_slice_overlap);
      defineHookSym(ALLOC_STATS_SYMBOL, allocStatsFn);
      defineHookSym(ALLOC_LEAK_SITES_SYMBOL, allocLeakSitesFn);
      defineHookSym(SET_ALLOC_BUDGET_SYMBOL, setAllocBudgetFn);
      defineHookSym(CHECK_TRAP_BUS_SYMBOL, () => {});
      defineHookSym(TRAP_BUS_PTR_SYMBOL, 0n);
      defineHookSym(RETAIN_TRAP_BUS_SYMBOL, () => 0n);
      defineHookSym(RELEASE_TRAP_BUS_SYMBOL, () => {});
      defineHookSym(CONSUME_OWNED_STRUCT_SYMBOL, consumeOwnedStructFn);
      defineHookSym(OWNS_HANDLE_SYMBOL, ownsHandleFn);
      defineHookSym(PACK_HANDLE_SYMBOL, packHandleFn);
      defineHookSym(UNPACK_HANDLE_SYMBOL, unpackHandleFn);
      defineHookSym(RECLAIM_RING_TOKEN_SYMBOL, reclaimRingTokenFn);
      defineHookSym(RT_KERNEL_SYMBOL, rtKernelFn);
      defineHookSym(MATERIALIZE_NATIVE_SYMBOL, materializeNativeFn);
      defineHookSym(DISPOSE_IF_OWNED_SYMBOL, disposeIfOwnedFn);

      const userFnNames = new Set(schema.fns.map((fn) => fn.name));
      if (!userFnNames.has("triad_live_allocs")) {
        defineExportFn("triad_live_allocs", liveAllocsFn);
      }
      if (!userFnNames.has("triad_live_managed_handles")) {
        defineExportFn("triad_live_managed_handles", liveManagedHandlesFn);
      }
      if (!userFnNames.has("triad_check_slice_overlap")) {
        defineExportFn("triad_check_slice_overlap", triad_check_slice_overlap);
      }
      for (const fn of schema.fns) {
        defineExportFn(fn.name, makeExportedFn(fn));
      }

      return inst as NativeInstance;
}

function prepareInstanceEnv(opts: InstantiateWasmOptions | undefined) {
  const trapFn =
    opts !== undefined && opts !== null && typeof opts === "object" && typeof opts.trap === "function"
      ? opts.trap
      : undefined;
  const forceMsgPort = !!(opts && typeof opts === "object" && opts.forceMessagePortRing);
  const containerIdBase =
    opts && typeof opts === "object" && typeof opts.containerIdBase === "number"
      ? opts.containerIdBase >>> 0
      : 0;
  const ringHost = createWasmRingHostTable(forceMsgPort);
  const imports = {
    env: {
      triad_fmod: (a: number, b: number): number => a % b,
      ...ringHost.envImports,
    },
  };
  return { trapFn, containerIdBase, ringHost, imports };
}

function wrapWasmInstantiateError(e: unknown, addonOpts?: CreateWasmAddonOptions): never {
  if (addonOpts?.wrapInstantiateError) {
    throw addonOpts.wrapInstantiateError(e);
  }
  throw new Error(`Wasm backend: failed to instantiate Wasm module: ${(e as Error).message}`);
}

/**
 * Wraps a compiled `WebAssembly.Module` (or raw Wasm bytes) and its `WasmModuleSchema` into a
 * multi-instance `NativeAddon` matching Node-API's per-addon handle identity isolation.
 */
export function createWasmAddon(
  source: WasmModuleSource,
  schema: WasmModuleSchema,
  addonOpts?: CreateWasmAddonOptions,
): NativeAddon {
  const wasmModule = toWasmModule(source);
  const moduleHandleMap = new WeakMap<object, WasmHandleState>();
  const ctorToken = Symbol("triad.wasmHandleCtor");
  const compatSets = schema.handleClasses.map((hc) => new Set<number>(hc.compatTargets));
  const mutCompatSets = schema.handleClasses.map((hc) => new Set<number>(hc.mutCompatTargets));

  return {
    createInstance(opts?: InstantiateWasmOptions): NativeInstance {
      const { trapFn, containerIdBase, ringHost, imports } = prepareInstanceEnv(opts);
      let wasmInst: WasmInstance;
      try {
        wasmInst = new WasmApi.Instance(wasmModule, imports);
      } catch (e) {
        wrapWasmInstantiateError(e, addonOpts);
      }
      return buildWasmInstanceRuntime(
        wasmInst,
        schema,
        moduleHandleMap,
        ctorToken,
        compatSets,
        mutCompatSets,
        ringHost,
        trapFn,
        containerIdBase,
      );
    },
  };
}

/**
 * Async counterpart to `createWasmAddon` (uses `WebAssembly.compile` / `WebAssembly.instantiate`
 * to avoid Browser main-thread 4 KiB synchronous Wasm compilation limits).
 */
export async function createWasmAddonAsync(
  source: WasmModuleSource,
  schema: WasmModuleSchema,
  addonOpts?: CreateWasmAddonOptions,
): Promise<AsyncNativeAddon> {
  const wasmModule = await toWasmModuleAsync(source);
  const moduleHandleMap = new WeakMap<object, WasmHandleState>();
  const ctorToken = Symbol("triad.wasmHandleCtor");
  const compatSets = schema.handleClasses.map((hc) => new Set<number>(hc.compatTargets));
  const mutCompatSets = schema.handleClasses.map((hc) => new Set<number>(hc.mutCompatTargets));

  return {
    async createInstance(opts?: InstantiateWasmOptions): Promise<NativeInstance> {
      const { trapFn, containerIdBase, ringHost, imports } = prepareInstanceEnv(opts);
      let wasmInst: WasmInstance;
      try {
        wasmInst = await WasmApi.instantiate(wasmModule, imports);
      } catch (e) {
        wrapWasmInstantiateError(e, addonOpts);
      }
      return buildWasmInstanceRuntime(
        wasmInst,
        schema,
        moduleHandleMap,
        ctorToken,
        compatSets,
        mutCompatSets,
        ringHost,
        trapFn,
        containerIdBase,
      );
    },
  };
}

/** Instantiates a compiled `WebAssembly.Module` (or raw Wasm bytes) with its ABI schema in one call. */
export function instantiateWasmModule(
  source: WasmModuleSource,
  schema: WasmModuleSchema,
  opts?: InstantiateWasmOptions,
): NativeInstance {
  return createWasmAddon(source, schema).createInstance(opts);
}

/** Async counterpart to `instantiateWasmModule` (Browser main-thread safe for > 4 KiB modules). */
export async function instantiateWasmModuleAsync(
  source: WasmModuleSource,
  schema: WasmModuleSchema,
  opts?: InstantiateWasmOptions,
): Promise<NativeInstance> {
  const addon = await createWasmAddonAsync(source, schema);
  return await addon.createInstance(opts);
}
