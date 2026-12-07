// Zero-Node-dependency (`node:*`-free, compiler/tsgo-free, Browser/AudioWorklet-ready) Wasm JS host runtime.
// Provides full Node-API parity: unforgeable WeakMap handle identity, parent-bound views, FinalizationRegistry
// cleanup, 2-phase getter-reentrancy-safe wrappers, T003/T008/T013 checks, and live_allocs instrumentation.
import type { AllocStats, Pos, TrapCode, trap } from "@kw4r3n/triad-core";
import { createWasmCodec } from "./wasm-runtime-codec.ts";
import { registerWasmHandleClasses } from "./wasm-runtime-handles.ts";
import { createWasmRingHostTable, type WasmRingHostTable } from "./wasm-runtime-ring.ts";
import { createWasmTransferHooks } from "./wasm-runtime-transfer.ts";
import {
  ALLOC_LEAK_SITES_SYMBOL,
  ALLOC_STATS_SYMBOL,
  CHECK_SLICE_OVERLAP_SYMBOL,
  CHECK_TRAP_BUS_SYMBOL,
  CONSUME_OWNED_STRUCT_SYMBOL,
  DISPOSE_IF_OWNED_SYMBOL,
  I64_MAX,
  I64_MIN,
  INT_BOUNDS,
  LIVE_ALLOCS_SYMBOL,
  LIVE_MANAGED_HANDLES_SYMBOL,
  MATERIALIZE_NATIVE_SYMBOL,
  MUT_CONTROL_SYMBOL,
  OWNS_HANDLE_SYMBOL,
  PACK_HANDLE_SYMBOL,
  RECLAIM_RING_TOKEN_SYMBOL,
  RELEASE_TRAP_BUS_SYMBOL,
  RETAIN_TRAP_BUS_SYMBOL,
  RT_KERNEL_SYMBOL,
  SET_ALLOC_BUDGET_SYMBOL,
  TRAP_BUS_PTR_SYMBOL,
  U64_MAX,
  UNPACK_HANDLE_SYMBOL,
  WASM_CTX_META_LEN,
  WasmApi,
  decodeUtf8,
  rangesOverlap,
  type AllocBudgetPrev,
  type AllocLeakSite,
  type AsyncNativeAddon,
  type BorrowRecord,
  type CreateWasmAddonOptions,
  type InstantiateWasmOptions,
  type MutControl,
  type MutReachedSnapshot,
  type NativeAddon,
  type NativeInstance,
  type WasmFnSchema,
  type WasmHandleClassSchema,
  type WasmHandleKind,
  type WasmHandleState,
  type WasmInstance,
  type WasmInstanceRuntime,
  type WasmLayoutMetaSpec,
  type WasmModule,
  type WasmModuleSchema,
  type WasmModuleSource,
  type WasmRawExports,
  type WasmRuntimeCore,
} from "./wasm-runtime-types.ts";
import {
  cLayoutKey,
  canonicalStrictTypeKey,
  unwrapBorrow,
  vecT,
  type StrictType,
} from "./strict-types.ts";

export {
  LIVE_ALLOCS_SYMBOL,
  LIVE_MANAGED_HANDLES_SYMBOL,
  CHECK_SLICE_OVERLAP_SYMBOL,
  ALLOC_STATS_SYMBOL,
  ALLOC_LEAK_SITES_SYMBOL,
  SET_ALLOC_BUDGET_SYMBOL,
  CHECK_TRAP_BUS_SYMBOL,
  TRAP_BUS_PTR_SYMBOL,
  RETAIN_TRAP_BUS_SYMBOL,
  RELEASE_TRAP_BUS_SYMBOL,
  CONSUME_OWNED_STRUCT_SYMBOL,
  OWNS_HANDLE_SYMBOL,
  PACK_HANDLE_SYMBOL,
  UNPACK_HANDLE_SYMBOL,
  RECLAIM_RING_TOKEN_SYMBOL,
  RT_KERNEL_SYMBOL,
  MATERIALIZE_NATIVE_SYMBOL,
  DISPOSE_IF_OWNED_SYMBOL,
  MUT_CONTROL_SYMBOL,
  WASM_CTX_META_LEN,
} from "./wasm-runtime-types.ts";

export type {
  AllocBudgetPrev,
  AllocLeakSite,
  AsyncNativeAddon,
  CreateWasmAddonOptions,
  InstantiateWasmOptions,
  MutControl,
  MutReachedSnapshot,
  NativeAddon,
  NativeInstance,
  WasmFnParamSchema,
  WasmFnSchema,
  WasmHandleClassSchema,
  WasmHandleKind,
  WasmLayoutMetaSpec,
  WasmModule,
  WasmModuleSchema,
  WasmModuleSource,
  WasmRtAudioKernelSchema,
} from "./wasm-runtime-types.ts";

function isCompiledWasmModuleCheck(source: WasmModuleSource): source is WasmModule {
  return (
    source instanceof WasmApi.Module ||
    (typeof source === "object" &&
      source !== null &&
      Object.prototype.toString.call(source) === "[object WebAssembly.Module]")
  );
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
  const ctxPtr = exports.triad_wasm_ctx_ptr() >>> 0;
  const [
    ctxTrapCodeOff = 0, ctxTrapLineOff = 0, ctxTrapColOff = 0, ctxTrapMsgOff = 0, ctxTrapFileOff = 0,
    ctxLiveAllocsOff = 0, ctxLiveManagedHandlesOff = 0, ctxLiveBytesOff = 0, ctxPeakBytesOff = 0,
    ctxTotalAllocsOff = 0, ctxTotalAllocBytesOff = 0, ctxTotalReallocsOff = 0,
    ctxBudgetLiveLimitOff = 0, ctxBudgetTotalLimitOff = 0, ctxBudgetForbidAllocOff = 0,
    ctxAllocSitesOff = 0, ctxAllocSitesLenOff = 0, allocSiteSize = 0,
    allocSiteBytesOff = 0, allocSiteFileOff = 0, allocSiteLineOff = 0, allocSiteColOff = 0,
  ] = meta;
  const trapCodeI32Idx = (ctxPtr + ctxTrapCodeOff) >>> 2;

  let cachedBuf = memory.buffer;
  let cachedDv = new DataView(cachedBuf);
  let cachedU8 = new Uint8Array(cachedBuf);
  let cachedI32 = new Int32Array(cachedBuf);
  const refreshViews = (): void => {
    if (memory.buffer !== cachedBuf) {
      cachedBuf = memory.buffer;
      cachedDv = new DataView(cachedBuf);
      cachedU8 = new Uint8Array(cachedBuf);
      cachedI32 = new Int32Array(cachedBuf);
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
    const dv = getDv();
    const rawCode = dv.getInt32(ctxPtr + ctxTrapCodeOff, true);
    const codeNum = rawCode !== 0 ? rawCode : 6;
    const line = dv.getInt32(ctxPtr + ctxTrapLineOff, true);
    const col = dv.getInt32(ctxPtr + ctxTrapColOff, true);
    const msgPtr = dv.getUint32(ctxPtr + ctxTrapMsgOff, true) >>> 0;
    const filePtr = dv.getUint32(ctxPtr + ctxTrapFileOff, true) >>> 0;
    const msg = msgPtr !== 0 ? readCString(msgPtr) : "runtime trap";
    const file = filePtr !== 0 ? readCString(filePtr) : "";
    exports.triad_wasm_clear_trap();
    const codeStr = `T${String(codeNum).padStart(3, "0")}` as TrapCode;
    const pos: Pos | undefined = line > 0 ? { file, line, col } : undefined;
    return throwTrap(codeStr, msg, pos);
  }

  const checkTrap = (): void => {
    if (memory.buffer !== cachedBuf) refreshViews();
    if (cachedI32[trapCodeI32Idx] !== 0) throwCoreTrap();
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

  const layoutMetaCache = new WeakMap<StrictType, { readonly id: number; readonly spec: WasmLayoutMetaSpec }>();
  const layoutMetaOf = (t: StrictType): { readonly id: number; readonly spec: WasmLayoutMetaSpec } => {
    const cached = layoutMetaCache.get(t);
    if (cached !== undefined) return cached;
    const key = cLayoutKey(t);
    const id = schema.layoutIdByKey[key];
    if (id === undefined) throw new Error(`wasm runtime: missing layout for '${key}'`);
    const spec = schema.layouts[id];
    if (!spec) throw new Error(`wasm runtime: missing layout spec for id ${id}`);
    const res = { id, spec };
    layoutMetaCache.set(t, res);
    return res;
  };

  const handleClassCache = new WeakMap<StrictType, WasmHandleClassSchema>();
  const handleClassOf = (t: StrictType): WasmHandleClassSchema => {
    const cached = handleClassCache.get(t);
    if (cached !== undefined) return cached;
    const key = canonicalStrictTypeKey(unwrapBorrow(t));
    const cid = schema.handleClassIdByKey[key];
    if (cid === undefined) throw new Error(`wasm runtime: missing handle class for '${key}'`);
    const res = schema.handleClasses[cid]!;
    handleClassCache.set(t, res);
    return res;
  };

  const SHARED_SCRATCH_SIZE = 256;
  const sharedScratchPtr = exports.triad_wasm_alloc(SHARED_SCRATCH_SIZE) >>> 0;
  let scratchInUse = false;

  const allocScratch = (size: number): number => {
    const p = exports.triad_wasm_alloc(size > 0 ? size : 1) >>> 0;
    if (p === 0) throwTrap("T006", "out of memory");
    return p;
  };

  const withScratch = <R>(size: number, fn: (ptr: number) => R): R => {
    const need = size > 0 ? size : 1;
    if (!scratchInUse && sharedScratchPtr !== 0 && need <= SHARED_SCRATCH_SIZE) {
      scratchInUse = true;
      try {
        return fn(sharedScratchPtr);
      } finally {
        scratchInUse = false;
      }
    }
    const ptr = allocScratch(need);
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
    const needA = sizeA > 0 ? sizeA : 1;
    const needB = sizeB > 0 ? sizeB : 1;
    const offB = (needA + 15) & ~15;
    if (!scratchInUse && sharedScratchPtr !== 0 && offB + needB <= SHARED_SCRATCH_SIZE) {
      scratchInUse = true;
      try {
        return fn(sharedScratchPtr, (sharedScratchPtr + offB) >>> 0);
      } finally {
        scratchInUse = false;
      }
    }
    const ptrA = allocScratch(needA);
    let ptrB = 0;
    try {
      ptrB = allocScratch(needB);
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

  const core: WasmRuntimeCore = {
    schema,
    exports,
    meta,
    ctx,
    moduleHandleMap,
    ctorToken,
    ringHost,
    handleCtors: new Map<number, new (tok?: symbol) => object>(),
    getDv,
    getU8,
    readCString,
    throwTrap,
    throwCoreTrap,
    checkTrap,
    bumpEpoch,
    isHandleValid,
    disposeRootHandle,
    layoutMetaOf,
    handleClassOf,
    allocScratch,
    withScratch,
    withScratch2,
    unwrapHandle,
    hasLiveBacking,
    resolveSlice,
    classCompat,
    classCompatMut,
  };

  const codec = createWasmCodec(core);
  const { validateJsValue, writeValidatedValue, readWasmValue, sliceByteRange } = codec;
  registerWasmHandleClasses(core, codec);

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

  /* ---- Exported Function Wrappers (Direct Fast-Path + 2-Phase Reentrancy Safe) ---- */

  const makeDirectScalarValidator = (ty: StrictType): ((val: unknown) => number | bigint) => {
    if (ty.k === "bool") {
      return (val: unknown): number => {
        if (typeof val !== "boolean") return throwTrap("T003", "expected boolean boundary value");
        return val ? 1 : 0;
      };
    }
    if (ty.k === "num") {
      switch (ty.name) {
        case "i32":
          return (val: unknown): number => {
            if (typeof val !== "number") {
              return throwTrap("T003", "expected number for integer boundary value");
            }
            if ((val | 0) !== val) {
              return throwTrap("T003", "integer boundary value out of range or non-integer");
            }
            return val | 0;
          };
        case "u32":
        case "usize":
          return (val: unknown): number => {
            if (typeof val !== "number") {
              return throwTrap("T003", "expected number for integer boundary value");
            }
            if ((val >>> 0) !== val) {
              return throwTrap("T003", "integer boundary value out of range or non-integer");
            }
            return val >>> 0;
          };
        case "i8":
        case "i16":
        case "u8":
        case "u16": {
          const [lo, hi] = INT_BOUNDS[ty.name]!;
          return (val: unknown): number => {
            if (typeof val !== "number") {
              return throwTrap("T003", "expected number for integer boundary value");
            }
            if ((val | 0) !== val || val < lo || val > hi) {
              return throwTrap("T003", "integer boundary value out of range or non-integer");
            }
            return val | 0;
          };
        }
        case "i64":
          return (val: unknown): bigint => {
            if (typeof val !== "bigint") {
              return throwTrap("T003", "expected bigint for i64 boundary value");
            }
            if (val < I64_MIN || val > I64_MAX) {
              return throwTrap("T003", "bigint value out of i64 range");
            }
            return val;
          };
        case "u64":
          return (val: unknown): bigint => {
            if (typeof val !== "bigint") {
              return throwTrap("T003", "expected bigint for u64 boundary value");
            }
            if (val < 0n || val > U64_MAX) {
              return throwTrap("T003", "bigint value out of u64 range");
            }
            return val;
          };
        case "f32":
        case "f64":
          return (val: unknown): number => {
            if (typeof val !== "number") {
              return throwTrap("T003", "expected number for float boundary value");
            }
            return val;
          };
      }
    }
    return () => 0;
  };

  const makeDirectExportedFn = (fn: WasmFnSchema): ((...args: unknown[]) => unknown) => {
    const directThunk = exports[fn.exportName] as (...args: (number | bigint)[]) => unknown;
    const retKind =
      fn.ret.k === "void" || fn.ret.k === "never"
        ? 0
        : fn.ret.k === "bool"
          ? 1
          : fn.ret.k === "num" && (fn.ret.name === "u32" || fn.ret.name === "usize")
            ? 2
            : fn.ret.k === "num" && fn.ret.name === "u64"
              ? 3
              : 4;
    const finishDirect = (raw: unknown): unknown => {
      if (memory.buffer !== cachedBuf) refreshViews();
      if (cachedI32[trapCodeI32Idx] !== 0) throwCoreTrap();
      if (retKind === 4) return raw;
      if (retKind === 0) return undefined;
      if (retKind === 1) return raw !== 0;
      if (retKind === 2) return (raw as number) >>> 0;
      return BigInt.asUintN(64, raw as bigint);
    };

    type DirectParam =
      | { readonly kind: "alloc" }
      | { readonly kind: "scalar"; readonly validate: (v: unknown) => number | bigint }
      | {
          readonly kind: "sliceBorrow";
          readonly isMut: boolean;
          readonly slHc: WasmHandleClassSchema;
          readonly vecHc: WasmHandleClassSchema;
          readonly vecDataOff: number;
          readonly vecLenOff: number;
          readonly vecPayloadSize: number;
          readonly elemSize: number;
        }
      | {
          readonly kind: "vecBorrow";
          readonly isMut: boolean;
          readonly hc: WasmHandleClassSchema;
          readonly vecDataOff: number;
          readonly payloadSize: number;
        };

    const dParams: DirectParam[] = [];
    let wasmArity = 0;
    let borrowCount = 0;
    let hasMutBorrow = false;
    let hasMutVec = false;
    let hasAlloc = false;

    for (const p of fn.params) {
      if (p.ty.k === "alloc") {
        hasAlloc = true;
        dParams.push({ kind: "alloc" });
      } else if (p.mode === "ref" || p.mode === "mut") {
        const inner = unwrapBorrow(p.ty);
        const isMut = p.mode === "mut";
        borrowCount++;
        if (isMut) hasMutBorrow = true;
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
          wasmArity += 2;
          dParams.push({
            kind: "sliceBorrow",
            isMut,
            slHc,
            vecHc,
            vecDataOff: meta[vecSpec.dataIdx]!,
            vecLenOff: meta[vecSpec.lenIdx]!,
            vecPayloadSize: meta[vecHc.payloadSizeIdx]!,
            elemSize: meta[slSpec.elemSizeIdx]!,
          });
        } else {
          const hc = handleClassOf(inner);
          const vecSpec = schema.layouts[hc.layoutId] as Extract<
            WasmLayoutMetaSpec,
            { readonly k: "vec" }
          >;
          wasmArity += 1;
          if (isMut) hasMutVec = true;
          dParams.push({
            kind: "vecBorrow",
            isMut,
            hc,
            vecDataOff: meta[vecSpec.dataIdx]!,
            payloadSize: meta[hc.payloadSizeIdx]!,
          });
        }
      } else {
        wasmArity += 1;
        dParams.push({ kind: "scalar", validate: makeDirectScalarValidator(p.ty) });
      }
    }

    // Ultra-hot zero-alloc positional fast paths for pure scalars (0..4 args, no alloc/borrows).
    if (borrowCount === 0 && !hasAlloc && dParams.length <= 4) {
      if (dParams.length === 0) {
        return (): unknown => finishDirect(directThunk());
      }
      if (dParams.length === 1) {
        const v0 = (dParams[0] as Extract<DirectParam, { readonly kind: "scalar" }>).validate;
        return (a0?: unknown): unknown => finishDirect(directThunk(v0(a0)));
      }
      if (dParams.length === 2) {
        const v0 = (dParams[0] as Extract<DirectParam, { readonly kind: "scalar" }>).validate;
        const v1 = (dParams[1] as Extract<DirectParam, { readonly kind: "scalar" }>).validate;
        return (a0?: unknown, a1?: unknown): unknown => finishDirect(directThunk(v0(a0), v1(a1)));
      }
      if (dParams.length === 3) {
        const v0 = (dParams[0] as Extract<DirectParam, { readonly kind: "scalar" }>).validate;
        const v1 = (dParams[1] as Extract<DirectParam, { readonly kind: "scalar" }>).validate;
        const v2 = (dParams[2] as Extract<DirectParam, { readonly kind: "scalar" }>).validate;
        return (a0?: unknown, a1?: unknown, a2?: unknown): unknown =>
          finishDirect(directThunk(v0(a0), v1(a1), v2(a2)));
      }
      const v0 = (dParams[0] as Extract<DirectParam, { readonly kind: "scalar" }>).validate;
      const v1 = (dParams[1] as Extract<DirectParam, { readonly kind: "scalar" }>).validate;
      const v2 = (dParams[2] as Extract<DirectParam, { readonly kind: "scalar" }>).validate;
      const v3 = (dParams[3] as Extract<DirectParam, { readonly kind: "scalar" }>).validate;
      return (a0?: unknown, a1?: unknown, a2?: unknown, a3?: unknown): unknown =>
        finishDirect(directThunk(v0(a0), v1(a1), v2(a2), v3(a3)));
    }

    // Ultra-hot zero-alloc fast path for single borrowed Slice parameter (e.g. sum(s), fill(s)).
    if (dParams.length === 1 && dParams[0]!.kind === "sliceBorrow") {
      const pm = dParams[0]!;
      return (jsArg?: unknown): unknown => {
        const bh = unwrapHandle(jsArg);
        if (!bh) throwTrap("T003", "expected Slice or Vec handle");
        if (bh.ctx !== ctx) throwTrap("T008", "native handle belongs to a different instance");
        if (memory.buffer !== cachedBuf) refreshViews();
        let dataPtr: number;
        let len: number;
        if (
          bh.kind === "slice" &&
          bh.layoutId === pm.slHc.layoutId &&
          classCompat(bh.classId, pm.slHc.classId)
        ) {
          if (!isHandleValid(bh)) throwTrap("T008", "use of invalidated Slice handle");
          const vData = cachedDv.getUint32(bh.payloadPtr + pm.vecDataOff, true) >>> 0;
          const vLen = cachedDv.getUint32(bh.payloadPtr + pm.vecLenOff, true) >>> 0;
          if (vData === 0 || bh.sliceOffset + bh.sliceLen > vLen) {
            throwTrap("T008", "use of invalidated Slice handle");
          }
          dataPtr = bh.sliceOffset > 0 ? (vData + bh.sliceOffset * pm.elemSize) >>> 0 : vData;
          len = bh.sliceLen;
        } else if (
          bh.kind === "vec" &&
          bh.layoutId === pm.vecHc.layoutId &&
          classCompat(bh.classId, pm.vecHc.classId)
        ) {
          if (!isHandleValid(bh)) throwTrap("T008", "use of moved or disposed Vec handle");
          dataPtr = cachedDv.getUint32(bh.payloadPtr + pm.vecDataOff, true) >>> 0;
          if (dataPtr === 0) throwTrap("T008", "use of moved or disposed Vec handle");
          len = cachedDv.getUint32(bh.payloadPtr + pm.vecLenOff, true) >>> 0;
        } else {
          throwTrap("T003", "Slice/Vec element type mismatch");
        }
        return finishDirect(directThunk(dataPtr, len));
      };
    }

    const needsAliasCheck = borrowCount >= 2 && hasMutBorrow;
    const wasmArgs: (number | bigint)[] = new Array(wasmArity);
    const bRoots: (WasmHandleState | undefined)[] = needsAliasCheck ? new Array(borrowCount) : [];
    const bContainerPtr: number[] = needsAliasCheck ? new Array(borrowCount) : [];
    const bContainerBytes: number[] = needsAliasCheck ? new Array(borrowCount) : [];
    const bSlicePtr: number[] = needsAliasCheck ? new Array(borrowCount) : [];
    const bSliceBytes: number[] = needsAliasCheck ? new Array(borrowCount) : [];
    const bIsMut: boolean[] = needsAliasCheck ? new Array(borrowCount) : [];
    const bIsSlice: boolean[] = needsAliasCheck ? new Array(borrowCount) : [];
    const mutVecHandles: (WasmHandleState | undefined)[] = hasMutVec ? new Array(borrowCount) : [];

    return (...jsArgs: unknown[]): unknown => {
      let wi = 0;
      let bi = 0;
      let mvi = 0;
      if (borrowCount > 0 && memory.buffer !== cachedBuf) refreshViews();
      try {
        for (let i = 0; i < dParams.length; i++) {
          const pm = dParams[i]!;
          const jsArg = i < jsArgs.length ? jsArgs[i] : undefined;
          if (pm.kind === "alloc") continue;
          if (pm.kind === "scalar") {
            wasmArgs[wi++] = pm.validate(jsArg);
          } else if (pm.kind === "sliceBorrow") {
            const bh = unwrapHandle(jsArg);
            if (!bh) throwTrap("T003", "expected Slice or Vec handle");
            if (bh.ctx !== ctx) throwTrap("T008", "native handle belongs to a different instance");
            let dataPtr: number;
            let len: number;
            if (
              bh.kind === "slice" &&
              bh.layoutId === pm.slHc.layoutId &&
              classCompat(bh.classId, pm.slHc.classId)
            ) {
              if (!isHandleValid(bh)) throwTrap("T008", "use of invalidated Slice handle");
              const vData = cachedDv.getUint32(bh.payloadPtr + pm.vecDataOff, true) >>> 0;
              const vLen = cachedDv.getUint32(bh.payloadPtr + pm.vecLenOff, true) >>> 0;
              if (vData === 0 || bh.sliceOffset + bh.sliceLen > vLen) {
                throwTrap("T008", "use of invalidated Slice handle");
              }
              dataPtr = bh.sliceOffset > 0 ? (vData + bh.sliceOffset * pm.elemSize) >>> 0 : vData;
              len = bh.sliceLen;
            } else if (
              bh.kind === "vec" &&
              bh.layoutId === pm.vecHc.layoutId &&
              classCompat(bh.classId, pm.vecHc.classId)
            ) {
              if (!isHandleValid(bh)) throwTrap("T008", "use of moved or disposed Vec handle");
              dataPtr = cachedDv.getUint32(bh.payloadPtr + pm.vecDataOff, true) >>> 0;
              if (dataPtr === 0) throwTrap("T008", "use of moved or disposed Vec handle");
              len = cachedDv.getUint32(bh.payloadPtr + pm.vecLenOff, true) >>> 0;
            } else {
              throwTrap("T003", "Slice/Vec element type mismatch");
            }
            wasmArgs[wi++] = dataPtr;
            wasmArgs[wi++] = len;
            if (needsAliasCheck) {
              bRoots[bi] = bh.root;
              bContainerPtr[bi] = bh.payloadPtr;
              bContainerBytes[bi] = pm.vecPayloadSize;
              bSlicePtr[bi] = dataPtr;
              bSliceBytes[bi] = len * pm.elemSize;
              bIsMut[bi] = pm.isMut;
              bIsSlice[bi] = true;
              bi++;
            }
          } else {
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
            if (
              bh.ctx !== ctx ||
              !isHandleValid(bh) ||
              (cachedDv.getUint32(bh.payloadPtr + pm.vecDataOff, true) >>> 0) === 0
            ) {
              throwTrap("T008", "use of moved, disposed, or foreign native handle");
            }
            wasmArgs[wi++] = bh.payloadPtr;
            if (needsAliasCheck) {
              bRoots[bi] = bh.root;
              bContainerPtr[bi] = bh.payloadPtr;
              bContainerBytes[bi] = pm.payloadSize;
              bSlicePtr[bi] = 0;
              bSliceBytes[bi] = 0;
              bIsMut[bi] = pm.isMut;
              bIsSlice[bi] = false;
              bi++;
            }
            if (pm.isMut) {
              mutVecHandles[mvi++] = bh;
            }
          }
        }

        if (needsAliasCheck) {
          for (let a = 0; a < bi; a++) {
            const aMut = bIsMut[a]!;
            const aRoot = bRoots[a]!;
            const aSlice = bIsSlice[a]!;
            for (let b = a + 1; b < bi; b++) {
              if (!aMut && !bIsMut[b]!) continue;
              if (aRoot !== bRoots[b]!) continue;
              if (aSlice && bIsSlice[b]!) {
                if (rangesOverlap(bSlicePtr[a]!, bSliceBytes[a]!, bSlicePtr[b]!, bSliceBytes[b]!)) {
                  throwTrap("T013", "overlapping slice arguments");
                }
              } else if (
                rangesOverlap(bContainerPtr[a]!, bContainerBytes[a]!, bContainerPtr[b]!, bContainerBytes[b]!)
              ) {
                throwTrap("T008", "exclusive mutable borrow aliasing violation");
              }
            }
          }
        }
      } catch (err) {
        for (let k = 0; k < mvi; k++) mutVecHandles[k] = undefined;
        throw err;
      } finally {
        for (let k = 0; k < bi; k++) bRoots[k] = undefined;
      }

      let raw: unknown;
      try {
        switch (wasmArity) {
          case 0:
            raw = directThunk();
            break;
          case 1:
            raw = directThunk(wasmArgs[0]!);
            break;
          case 2:
            raw = directThunk(wasmArgs[0]!, wasmArgs[1]!);
            break;
          case 3:
            raw = directThunk(wasmArgs[0]!, wasmArgs[1]!, wasmArgs[2]!);
            break;
          case 4:
            raw = directThunk(wasmArgs[0]!, wasmArgs[1]!, wasmArgs[2]!, wasmArgs[3]!);
            break;
          case 5:
            raw = directThunk(wasmArgs[0]!, wasmArgs[1]!, wasmArgs[2]!, wasmArgs[3]!, wasmArgs[4]!);
            break;
          case 6:
            raw = directThunk(
              wasmArgs[0]!,
              wasmArgs[1]!,
              wasmArgs[2]!,
              wasmArgs[3]!,
              wasmArgs[4]!,
              wasmArgs[5]!,
            );
            break;
          default:
            raw = directThunk(...wasmArgs);
            break;
        }
        for (let k = 0; k < mvi; k++) {
          const bh = mutVecHandles[k]!;
          bh.root.sliceEpoch = bumpEpoch(bh.root.sliceEpoch);
        }
      } finally {
        for (let k = 0; k < mvi; k++) mutVecHandles[k] = undefined;
      }

      return finishDirect(raw);
    };
  };

  const makeExportedFn = (fn: WasmFnSchema): ((...args: unknown[]) => unknown) => {
    if (fn.direct) return makeDirectExportedFn(fn);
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
      const alignedArgs = argsSize > 0 ? (argsSize + 15) & ~15 : 0;
      const totalScratch = alignedArgs + retSize;
      const useShared =
        totalScratch > 0 &&
        !scratchInUse &&
        sharedScratchPtr !== 0 &&
        totalScratch <= SHARED_SCRATCH_SIZE;
      let argsPtr = 0;
      let retPtr = 0;
      if (useShared) {
        scratchInUse = true;
        argsPtr = argsSize > 0 ? sharedScratchPtr : 0;
        retPtr = retSize > 0 ? (sharedScratchPtr + alignedArgs) >>> 0 : 0;
      } else {
        argsPtr = argsSize > 0 ? allocScratch(argsSize) : 0;
      }
      try {
        if (!useShared && retSize > 0) retPtr = allocScratch(retSize);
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
        if (useShared) {
          scratchInUse = false;
        } else {
          if (argsPtr !== 0) exports.triad_wasm_free(argsPtr);
          if (retPtr !== 0) exports.triad_wasm_free(retPtr);
        }
      }
    };
  };

  const inst: Record<PropertyKey, unknown> = {};
  const liveAllocsFn = (): number => Number(getDv().getBigInt64(ctxPtr + ctxLiveAllocsOff, true));
  const liveManagedHandlesFn = (): number =>
    Number(getDv().getBigInt64(ctxPtr + ctxLiveManagedHandlesOff, true));
  const allocStatsFn = (): AllocStats => {
    const dv = getDv();
    return {
      liveAllocs: Number(dv.getBigInt64(ctxPtr + ctxLiveAllocsOff, true)),
      liveBytes: Number(dv.getBigInt64(ctxPtr + ctxLiveBytesOff, true)),
      peakBytes: Number(dv.getBigInt64(ctxPtr + ctxPeakBytesOff, true)),
      totalAllocs: Number(dv.getBigUint64(ctxPtr + ctxTotalAllocsOff, true)),
      totalAllocBytes: Number(dv.getBigUint64(ctxPtr + ctxTotalAllocBytesOff, true)),
      totalReallocs: Number(dv.getBigUint64(ctxPtr + ctxTotalReallocsOff, true)),
    };
  };
  const allocLeakSitesFn = (): AllocLeakSite[] => {
    if (ctxAllocSitesOff === 0xffffffff) return [];
    const dv = getDv();
    const len = dv.getUint32(ctxPtr + ctxAllocSitesLenOff, true) >>> 0;
    const arrPtr = dv.getUint32(ctxPtr + ctxAllocSitesOff, true) >>> 0;
    const sites: AllocLeakSite[] = [];
    if (arrPtr === 0) return sites;
    for (let i = 0; i < len; i++) {
      const base = (arrPtr + i * allocSiteSize) >>> 0;
      const filePtr = dv.getUint32(base + allocSiteFileOff, true) >>> 0;
      sites.push({
        bytes: Number(dv.getBigUint64(base + allocSiteBytesOff, true)),
        file: filePtr !== 0 ? readCString(filePtr) : "",
        line: dv.getInt32(base + allocSiteLineOff, true),
        col: dv.getInt32(base + allocSiteColOff, true),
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
    const dv = getDv();
    const prevLiveBi = dv.getBigInt64(ctxPtr + ctxBudgetLiveLimitOff, true);
    const prevTotalBi = dv.getBigInt64(ctxPtr + ctxBudgetTotalLimitOff, true);
    const prev: AllocBudgetPrev = {
      prevLiveLimit: Number(prevLiveBi),
      prevTotalLimit: Number(prevTotalBi),
      prevForbidAny: dv.getUint8(ctxPtr + ctxBudgetForbidAllocOff) !== 0,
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

  const transferHooks = createWasmTransferHooks(core, codec);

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
  defineHookSym(CONSUME_OWNED_STRUCT_SYMBOL, transferHooks.consumeOwnedStructFn);
  defineHookSym(OWNS_HANDLE_SYMBOL, transferHooks.ownsHandleFn);
  defineHookSym(PACK_HANDLE_SYMBOL, transferHooks.packHandleFn);
  defineHookSym(UNPACK_HANDLE_SYMBOL, transferHooks.unpackHandleFn);
  defineHookSym(RECLAIM_RING_TOKEN_SYMBOL, transferHooks.reclaimRingTokenFn);
  defineHookSym(RT_KERNEL_SYMBOL, transferHooks.rtKernelFn);
  defineHookSym(MATERIALIZE_NATIVE_SYMBOL, transferHooks.materializeNativeFn);
  defineHookSym(DISPOSE_IF_OWNED_SYMBOL, transferHooks.disposeIfOwnedFn);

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

function createAddonRuntimeBuilder(schema: WasmModuleSchema) {
  const moduleHandleMap = new WeakMap<object, WasmHandleState>();
  const ctorToken = Symbol("triad.wasmHandleCtor");
  const compatSets = schema.handleClasses.map((hc) => new Set<number>(hc.compatTargets));
  const mutCompatSets = schema.handleClasses.map((hc) => new Set<number>(hc.mutCompatTargets));
  return (wasmInst: WasmInstance, env: ReturnType<typeof prepareInstanceEnv>): NativeInstance =>
    buildWasmInstanceRuntime(
      wasmInst,
      schema,
      moduleHandleMap,
      ctorToken,
      compatSets,
      mutCompatSets,
      env.ringHost,
      env.trapFn,
      env.containerIdBase,
    );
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
  const finish = createAddonRuntimeBuilder(schema);
  return {
    createInstance(opts?: InstantiateWasmOptions): NativeInstance {
      const env = prepareInstanceEnv(opts);
      let wasmInst: WasmInstance;
      try {
        wasmInst = new WasmApi.Instance(wasmModule, env.imports);
      } catch (e) {
        wrapWasmInstantiateError(e, addonOpts);
      }
      return finish(wasmInst, env);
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
  const finish = createAddonRuntimeBuilder(schema);
  return {
    async createInstance(opts?: InstantiateWasmOptions): Promise<NativeInstance> {
      const env = prepareInstanceEnv(opts);
      let wasmInst: WasmInstance;
      try {
        wasmInst = await WasmApi.instantiate(wasmModule, env.imports);
      } catch (e) {
        wrapWasmInstantiateError(e, addonOpts);
      }
      return finish(wasmInst, env);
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
