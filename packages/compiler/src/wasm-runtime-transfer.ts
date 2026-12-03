// Pure ES2024 Wasm OwnedStruct destructuring, Send handle pack/unpack, RtAudioBox kernel, and materializeNative hooks.
import type { Pos, TrapCode } from "@kw4r3n/triad-core";
import { TRIAD_ARENA_HEADER_SIZE } from "./emit-c-handles.ts";
import { isMaterializableHandleType, isOwnedStrictType } from "./strict-types.ts";
import {
  NATIVE_HANDLE_SYMBOL,
  typedArrayTagGetter,
  type WasmHandleClassSchema,
  type WasmHandleState,
  type WasmLayoutMetaSpec,
  type WasmRtAudioKernelSchema,
  type WasmRuntimeCodec,
  type WasmRuntimeCore,
} from "./wasm-runtime-types.ts";

export interface WasmTransferHooks {
  readonly consumeOwnedStructFn: (rawHandle: unknown) => Record<string, unknown>;
  readonly ownsHandleFn: (rawHandle: unknown) => boolean;
  readonly packHandleFn: (rawHandle: unknown, transferList?: unknown[]) => unknown;
  readonly unpackHandleFn: (rawTok: unknown) => unknown;
  readonly reclaimRingTokenFn: (rawTok: unknown) => void;
  readonly rtKernelFn: (id: unknown) => unknown;
  readonly disposeIfOwnedFn: (val: unknown) => void;
  readonly materializeNativeFn: (nativeKey: unknown, payload: unknown) => unknown;
}

/** Creates native-transfer, consuming destructuring, RT audio box, and materialization hooks for one Wasm instance. */
export function createWasmTransferHooks(
  core: WasmRuntimeCore,
  codec: WasmRuntimeCodec,
): WasmTransferHooks {
  const {
    schema,
    exports,
    meta,
    ctx,
    ringHost,
    getDv,
    getU8,
    checkTrap,
    bumpEpoch,
    disposeRootHandle,
    layoutMetaOf,
    handleClassOf,
    withScratch,
    withScratch2,
    unwrapHandle,
  } = core;
  function throwTrap(code: TrapCode, message: string, pos?: Pos): never {
    return core.throwTrap(code, message, pos);
  }
  const { validateU32, validateJsValue, writeValidatedValue, readWasmValue, wrapRootHandle } = codec;
  const memory = exports.memory;

  /* ---- Consuming OwnedStruct Destructuring & Native Handle Transfer (Stage 3C) ---- */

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
    ctx.finalizer.unregister(h);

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
    const u32At = (idx: number): number => dv.getUint32(payloadPtr + meta[idx]!, true) >>> 0;
    const packBufToken = (
      kind: "vec" | "pool" | "arena",
      srcPtr: number,
      nbytes: number,
      fields: Record<string, number>,
    ): Record<string, unknown> => {
      const ab = new ArrayBuffer(nbytes);
      if (nbytes > 0 && srcPtr !== 0) {
        new Uint8Array(ab).set(u8.subarray(srcPtr, srcPtr + nbytes));
      }
      if (Array.isArray(transferList)) transferList.push(ab);
      exports.triad_wasm_drop_by_layout(hc.layoutId, payloadPtr);
      return { __triadPackedHandle: true, kind, classKey: hc.key, ...fields, buf: ab };
    };
    if (t.k === "vec") {
      const spec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "vec" }>;
      const len = u32At(spec.lenIdx);
      return packBufToken("vec", u32At(spec.dataIdx), len * meta[spec.elemSizeIdx]!, {
        len,
        cap: u32At(spec.capIdx),
      });
    }
    if (t.k === "pool") {
      const spec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "pool" }>;
      const allocBytes = u32At(spec.allocBytesIdx);
      return packBufToken("pool", u32At(spec.bufIdx), allocBytes, {
        allocBytes,
        cap: u32At(spec.capIdx),
        len: u32At(spec.lenIdx),
        freeTop: u32At(spec.freeTopIdx),
        id: u32At(spec.idIdx),
      });
    }
    if (t.k === "arena") {
      const spec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "arena" }>;
      const cap = u32At(spec.capIdx);
      return packBufToken("arena", u32At(spec.bufIdx), TRIAD_ARENA_HEADER_SIZE + cap, {
        cap,
        offset: u32At(spec.offsetIdx),
        depth: u32At(spec.depthIdx),
        id: u32At(spec.idIdx),
      });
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
    ctx.finalizer.unregister(h);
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
    const restoreBuf = (
      nbytes: number,
      errMsg: string,
      restore: (srcPtr: number) => void,
    ): void => {
      if (nbytes >= 4294967296) throwTrap("T006", "allocation size overflow");
      const ab = tok.buf;
      if (!(ab instanceof ArrayBuffer) || ab.byteLength < nbytes) {
        throwTrap("T003", errMsg);
      }
      withScratch(Math.max(1, nbytes), (srcPtr) => {
        if (nbytes > 0) getU8().set(new Uint8Array(ab, 0, nbytes), srcPtr);
        restore(srcPtr);
        checkTrap();
      });
    };
    if (t.k === "vec") {
      const spec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "vec" }>;
      const len = validateU32(tok.len);
      const cap = validateU32(tok.cap);
      const wRestore = exports[`triad_wv_${hc.layoutId}_restore`] as (
        dst: number, src: number, l: number, c: number,
      ) => void;
      restoreBuf(len * meta[spec.elemSizeIdx]!, "invalid transferred Vec buffer", (srcPtr) => {
        wRestore(dstPtr, srcPtr, len, cap);
      });
      return;
    }
    if (t.k === "pool") {
      const allocBytes = validateU32(tok.allocBytes);
      const cap = validateU32(tok.cap);
      const len = validateU32(tok.len);
      const freeTop = validateU32(tok.freeTop);
      const id = validateU32(tok.id);
      const wRestore = exports[`triad_wp_${hc.layoutId}_restore`] as (
        dst: number, src: number, abLen: number, c: number, l: number, ft: number, pid: number,
      ) => void;
      restoreBuf(allocBytes, "invalid transferred Pool buffer", (srcPtr) => {
        wRestore(dstPtr, srcPtr, allocBytes, cap, len, freeTop, id);
      });
      return;
    }
    if (t.k === "arena") {
      const cap = validateU32(tok.cap);
      const offset = validateU32(tok.offset);
      const depth = validateU32(tok.depth);
      const id = validateU32(tok.id);
      const wRestore = exports.triad_wa_restore as (
        dst: number, src: number, c: number, off: number, dep: number, aid: number,
      ) => void;
      restoreBuf(TRIAD_ARENA_HEADER_SIZE + cap, "invalid transferred Arena buffer", (srcPtr) => {
        wRestore(dstPtr, srcPtr, cap, offset, depth, id);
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

  const isFloat32Array = (val: unknown): val is Float32Array => {
    if (val instanceof Float32Array) return true;
    if (!ArrayBuffer.isView(val)) return false;
    if (typedArrayTagGetter) {
      try {
        return typedArrayTagGetter.call(val) === "Float32Array";
      } catch {
        return false;
      }
    }
    return Object.prototype.toString.call(val) === "[object Float32Array]";
  };

  interface WasmRtBoxState {
    readonly kernelId: string;
    readonly freeFn: string;
    boxPtr: number;
    scratchPtr: number;
    scratchSamples: number;
    scratchView: Float32Array | null;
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
      b.scratchView = null;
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
    const initWasm = exports[ks.initFn] as () => number;
    const renderWasm = exports[ks.renderFn] as (bp: number, op: number, s: number, f: number) => number;

    const getScratchView = (b: WasmRtBoxState): Float32Array => {
      if (
        b.scratchView === null ||
        b.scratchView.buffer !== memory.buffer ||
        b.scratchView.byteOffset !== b.scratchPtr ||
        b.scratchView.length !== b.scratchSamples
      ) {
        b.scratchView = new Float32Array(memory.buffer, b.scratchPtr, b.scratchSamples);
      }
      return b.scratchView;
    };

    const renderBoxState = (b: WasmRtBoxState, out: unknown, framesRaw: unknown): void => {
      if (!b.alive) {
        throwTrap("T008", "use of freed RtAudioBox");
      }
      if (!isFloat32Array(out)) {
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
        b.scratchView = null;
      }
      if (samples > 0) {
        getScratchView(b).set(out);
      }
      const trapCode = renderWasm(b.boxPtr, b.scratchPtr, samples, frames) >>> 0;
      if (samples > 0) {
        const view = getScratchView(b);
        out.set(samples === view.length ? view : view.subarray(0, samples));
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
        const boxPtr = initWasm() >>> 0;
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
        if (ownedAllocs !== 0) {
          exports.triad_wasm_add_managed_handles(BigInt(ownedAllocs));
        }
        const bState: WasmRtBoxState = {
          kernelId: ks.id,
          freeFn: ks.freeFn,
          boxPtr,
          scratchPtr: 0,
          scratchSamples: 0,
          scratchView: null,
          ownedAllocs,
          alive: true,
        };
        const unwrapBoxThis = (self: unknown): WasmRtBoxState => {
          const rState = typeof self === "object" && self !== null ? rtBoxMap.get(self) : undefined;
          if (!rState || rState.kernelId !== ks.id) {
            return throwTrap("T003", "expected RtAudioBox");
          }
          return rState;
        };
        const boxObj: Record<string | symbol, unknown> = {
          get boxPtr(): bigint {
            return 0n;
          },
          get renderCAddr(): bigint {
            return 0n;
          },
          render(this: unknown, out: unknown, frames: unknown): void {
            renderBoxState(unwrapBoxThis(this), out, frames);
          },
          dispose(this: unknown): void {
            freeRtBox(unwrapBoxThis(this));
          },
          [Symbol.dispose](this: unknown): void {
            freeRtBox(unwrapBoxThis(this));
          },
        };
        Object.defineProperty(boxObj, NATIVE_HANDLE_SYMBOL, { value: true, enumerable: false });
        rtBoxMap.set(boxObj, bState);
        rtBoxFinalizer.register(boxObj, bState, bState);
        return boxObj;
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
      getU8().fill(0, boxPtr, boxPtr + payloadSize);
      try {
        for (let i = 0; i < recTy.fields.length; i++) {
          writeValidatedValue(
            recTy.fields[i]!.type,
            (boxPtr + meta[spec.fieldOffsetIdxs[i]!]!) >>> 0,
            validatedFields[i],
          );
        }
        return wrapRootHandle(hc, boxPtr, boxPtr);
      } catch (err) {
        exports.triad_wasm_drop_by_layout(hc.layoutId, boxPtr);
        exports.triad_wasm_free(boxPtr);
        throw err;
      }
    }
    return throwTrap("T003", `handle class '${nativeKey}' cannot be materialized`);
  };

  return {
    consumeOwnedStructFn,
    ownsHandleFn,
    packHandleFn,
    unpackHandleFn,
    reclaimRingTokenFn,
    rtKernelFn,
    disposeIfOwnedFn,
    materializeNativeFn,
  };
}
