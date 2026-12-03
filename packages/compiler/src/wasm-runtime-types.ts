// Shared public/internal types, Symbol constants, pure UTF-8/TypedArray helpers, and runtime core/codec interfaces for wasm-runtime*.ts.
import type { AllocStats, Pos, TrapCode } from "@kw4r3n/triad-core";
import type { WasmHandleKind } from "./emit-c-handles.ts";
import type { WasmRingHostTable } from "./wasm-runtime-ring.ts";
import type { StrictType } from "./strict-types.ts";

export type { WasmHandleKind };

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

export type TrapFn = (code: TrapCode, message: string, pos?: Pos) => never;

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
    readonly trap?: TrapFn;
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
  readonly direct?: boolean;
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
  readonly stateOffsetIdx: number;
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

export interface WasmMemory {
  readonly buffer: ArrayBuffer;
}
export interface WasmModule {}
export interface WasmInstance {
  readonly exports: Record<string, unknown>;
}
export interface WasmGlobal {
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
  readonly trap?: TrapFn;
  readonly forceMessagePortRing?: boolean;
  readonly containerIdBase?: number;
}

export const WASM_CTX_META_LEN = 22;

export interface WasmRawExports {
  readonly memory: WasmMemory;
  readonly triad_wasm_meta_ptr: () => number;
  readonly triad_wasm_ctx_ptr: () => number;
  readonly triad_wasm_init: () => void;
  readonly triad_wasm_set_container_id_base?: (base: number) => void;
  readonly triad_wasm_alloc: (size: number) => number;
  readonly triad_wasm_free: (ptr: number) => void;
  readonly triad_wasm_add_managed_handles: (delta: bigint) => void;
  readonly triad_wasm_set_alloc_budget: (liveLim: bigint, totalLim: bigint, forbidAny: number) => void;
  readonly triad_wasm_clear_trap: () => void;
  readonly triad_wasm_drop_by_layout: (layoutId: number, ptr: number) => void;
  readonly triad_wasm_count_allocs_by_layout: (layoutId: number, ptr: number) => bigint;
  readonly triad_wasm_ring_untrack?: (ringId: number, isTx: number, cap: number, elemSize: number) => void;
  readonly triad_wasm_ring_track?: (ringId: number, isTx: number, cap: number, elemSize: number) => void;
  readonly [key: string]: unknown;
}

export interface WasmHandleState {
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

export interface PendingMoveMarker {
  readonly __move: true;
  readonly handle: WasmHandleState;
}

export interface BorrowRecord {
  readonly root: WasmHandleState;
  readonly containerPtr: number;
  readonly containerBytes: number;
  readonly slicePtr: number;
  readonly sliceBytes: number;
  readonly isMut: boolean;
  readonly isSlice: boolean;
}

export interface WasmInstanceRuntime {
  readonly exports: WasmRawExports;
  readonly finalizer: FinalizationRegistry<WasmHandleState>;
  readonly throwTrap: (code: TrapCode, msg: string, pos?: Pos) => never;
  readonly bumpEpoch: (cur: number) => number;
  readonly isHandleValid: (h: WasmHandleState) => boolean;
}

/** Shared per-instance state and memory/handle primitives used by wasm-runtime codec, handle, and transfer modules. */
export interface WasmRuntimeCore {
  readonly schema: WasmModuleSchema;
  readonly exports: WasmRawExports;
  readonly meta: Uint32Array;
  readonly ctx: WasmInstanceRuntime;
  readonly moduleHandleMap: WeakMap<object, WasmHandleState>;
  readonly ctorToken: symbol;
  readonly ringHost: WasmRingHostTable;
  readonly handleCtors: Map<number, new (tok?: symbol) => object>;
  readonly getDv: () => DataView;
  readonly getU8: () => Uint8Array;
  readonly readCString: (ptr: number) => string;
  readonly throwTrap: (code: TrapCode, message: string, pos?: Pos) => never;
  readonly throwCoreTrap: () => never;
  readonly checkTrap: () => void;
  readonly bumpEpoch: (cur: number) => number;
  readonly isHandleValid: (h: WasmHandleState) => boolean;
  readonly disposeRootHandle: (h: WasmHandleState, unregister: boolean) => void;
  readonly layoutMetaOf: (t: StrictType) => { readonly id: number; readonly spec: WasmLayoutMetaSpec };
  readonly handleClassOf: (t: StrictType) => WasmHandleClassSchema;
  readonly allocScratch: (size: number) => number;
  readonly withScratch: <R>(size: number, fn: (ptr: number) => R) => R;
  readonly withScratch2: <R>(sizeA: number, sizeB: number, fn: (ptrA: number, ptrB: number) => R) => R;
  readonly unwrapHandle: (val: unknown) => WasmHandleState | undefined;
  readonly hasLiveBacking: (h: WasmHandleState) => boolean;
  readonly resolveSlice: (
    h: WasmHandleState,
    vecLayoutId: number,
    elemSize: number,
  ) => { readonly dataPtr: number; readonly len: number } | undefined;
  readonly classCompat: (srcCid: number, dstCid: number) => boolean;
  readonly classCompatMut: (srcCid: number, dstCid: number) => boolean;
}

/** JS <-> Wasm boundary validation, marshaling, handle wrapping, and slice helpers. */
export interface WasmRuntimeCodec {
  readonly validateU32: (val: unknown) => number;
  readonly validateU64: (val: unknown) => bigint;
  readonly validateUint8Array: (val: unknown) => Uint8Array;
  readonly validateJsValue: (
    t: StrictType,
    val: unknown,
    pendingMoves: WasmHandleState[] | null,
  ) => unknown;
  readonly writeValidatedValue: (t: StrictType, ptr: number, validated: unknown) => void;
  readonly readWasmValue: (t: StrictType, ptr: number) => unknown;
  readonly wrapRootHandle: (
    hc: WasmHandleClassSchema,
    srcPtr: number,
    preallocBoxPtr?: number,
  ) => object;
  readonly wrapViewHandle: (
    parent: WasmHandleState,
    parentObj: object,
    hc: WasmHandleClassSchema,
    payloadPtr: number,
    sliceOffset: number,
    sliceLen: number,
  ) => object;
  readonly wrapSliceHandle?: never;
  readonly readVecBacking: (
    payloadPtr: number,
    vecLayoutId: number,
  ) => { readonly dataPtr: number; readonly len: number };
  readonly unwrapSrcSlice: (
    rawSrc: unknown,
    slHc: WasmHandleClassSchema,
    vecHc: WasmHandleClassSchema,
    elemSz: number,
  ) => { readonly dataPtr: number; readonly len: number };
  readonly sliceByteRange: (h: WasmHandleState) => { readonly ptr: number; readonly bytes: number };
}

export const WasmApi = (globalThis as unknown as { readonly WebAssembly: WasmGlobal }).WebAssembly;
export const NATIVE_HANDLE_SYMBOL: symbol = Symbol.for("triad.nativeHandle");

export function decodeUtf8Fallback(bytes: Uint8Array): string {
  // shortcut: AudioWorkletGlobalScope lacks TextDecoder; assume valid UTF-8 from cStringLiteral (expand to WHATWG state machine if decoding untrusted external C strings without TextDecoder).
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const b0 = bytes[i++]!;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if (b0 >= 0xc2 && b0 <= 0xdf && i < bytes.length) {
      out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[i++]! & 0x3f));
    } else if (b0 >= 0xe0 && b0 <= 0xef && i + 1 < bytes.length) {
      out += String.fromCharCode(
        ((b0 & 0x0f) << 12) | ((bytes[i++]! & 0x3f) << 6) | (bytes[i++]! & 0x3f),
      );
    } else if (b0 >= 0xf0 && b0 <= 0xf4 && i + 2 < bytes.length) {
      const cp =
        ((b0 & 0x07) << 18) | ((bytes[i++]! & 0x3f) << 12) | ((bytes[i++]! & 0x3f) << 6) | (bytes[i++]! & 0x3f);
      out += cp <= 0x10ffff ? String.fromCodePoint(cp) : "\uFFFD";
    } else {
      out += "\uFFFD";
    }
  }
  return out;
}

const TextDecoderApi = (globalThis as unknown as { readonly TextDecoder?: TextDecoderCtor })
  .TextDecoder;
const UTF8_DECODER = TextDecoderApi ? new TextDecoderApi("utf-8") : undefined;
export const decodeUtf8 = (bytes: Uint8Array): string =>
  UTF8_DECODER ? UTF8_DECODER.decode(bytes) : decodeUtf8Fallback(bytes);

export const I64_MIN = -9223372036854775808n;
export const I64_MAX = 9223372036854775807n;
export const U64_MAX = 18446744073709551615n;

export const TYPED_ARRAY_PROTO = Object.getPrototypeOf(Uint8Array.prototype) as object;
export const typedArrayTagGetter = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, Symbol.toStringTag)?.get;
export const typedArrayBufferGetter = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTO, "buffer")?.get;
export const typedArrayByteOffsetGetter = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTO,
  "byteOffset",
)?.get;
export const typedArrayByteLengthGetter = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTO,
  "byteLength",
)?.get;

export const INT_BOUNDS: Readonly<Record<string, readonly [number, number]>> = {
  i8: [-128, 127],
  i16: [-32768, 32767],
  i32: [-2147483648, 2147483647],
  u8: [0, 255],
  u16: [0, 65535],
  u32: [0, 4294967295],
  usize: [0, 4294967295],
};

export function rangesOverlap(a0: number, lenA: number, b0: number, lenB: number): boolean {
  if (lenA === 0 || lenB === 0) return false;
  return a0 < b0 + lenB && b0 < a0 + lenA;
}
