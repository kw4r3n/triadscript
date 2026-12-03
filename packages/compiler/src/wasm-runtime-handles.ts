// Pure ES2024 Wasm native handle constructor and prototype method definitions (Vec, Slice, Pool, Arena, Ring, OwnedStruct).
import type { Pos, TrapCode } from "@kw4r3n/triad-core";
import { handleT, isOwnedStrictType, optionT, vecT } from "./strict-types.ts";
import {
  NATIVE_HANDLE_SYMBOL,
  type WasmHandleState,
  type WasmLayoutMetaSpec,
  type WasmRuntimeCodec,
  type WasmRuntimeCore,
} from "./wasm-runtime-types.ts";

/** Defines unforgeable constructor classes & prototype methods for every `schema.handleClasses` entry. */
export function registerWasmHandleClasses(
  core: WasmRuntimeCore,
  codec: WasmRuntimeCodec,
): void {
  const {
    schema,
    exports,
    meta,
    ctx,
    ctorToken,
    handleCtors,
    getDv,
    getU8,
    bumpEpoch,
    isHandleValid,
    disposeRootHandle,
    layoutMetaOf,
    handleClassOf,
    withScratch,
    withScratch2,
    unwrapHandle,
    hasLiveBacking,
    resolveSlice,
    classCompat,
  } = core;
  function throwTrap(code: TrapCode, message: string, pos?: Pos): never {
    return core.throwTrap(code, message, pos);
  }
  const {
    validateU32,
    validateUint8Array,
    validateJsValue,
    writeValidatedValue,
    readWasmValue,
    wrapViewHandle,
    readVecBacking,
    unwrapSrcSlice,
  } = codec;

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

    if (t.k === "vec" || t.k === "slice") {
      const isVec = t.k === "vec";
      const isU8 = t.elem.k === "num" && t.elem.name === "u8";
      const vecHc = isVec ? hc : handleClassOf(vecT(t.elem));
      const slHc = isVec ? schema.handleClasses[hc.sliceClassId!]! : hc;
      const vecSpec = schema.layouts[vecHc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "vec" }>;
      const capOff = meta[vecSpec.capIdx]!;
      const elemSize = meta[hc.elemSizeIdx!]!;
      const vpfx = `triad_wv_${vecHc.layoutId}`;
      const spfx = `triad_ws_${slHc.layoutId}`;
      const opPfx = isVec ? vpfx : spfx;
      const wGet = exports[`${opPfx}_get`] as (...args: number[]) => void;
      const wSet = exports[`${opPfx}_set`] as (...args: number[]) => void;
      const wFill = exports[`${opPfx}_fill`] as (...args: number[]) => void;
      const wCopyFrom = exports[`${spfx}_copy_from`] as (
        dp: number,
        dl: number,
        sp: number,
        sl: number,
      ) => void;
      const validateElem = (rawVal: unknown): unknown => validateJsValue(t.elem, rawVal, null);
      const checkRecv = isVec
        ? (h: WasmHandleState): { readonly dataPtr: number; readonly len: number } => {
            checkAlive(h);
            return readVecBacking(h.payloadPtr, vecHc.layoutId);
          }
        : (h: WasmHandleState): { readonly dataPtr: number; readonly len: number } => {
            const sl = resolveSlice(h, vecHc.layoutId, elemSize);
            if (!sl) return throwTrap("T008", "use of invalidated Slice handle");
            return sl;
          };

      defineGetter("length", checkRecv, (_h, sl) => sl.len);
      if (isVec) {
        defineGetter("capacity", checkAlive, (h) => getDv().getUint32(h.payloadPtr + capOff, true));
      }
      defineHandleMethod("get", checkRecv, validateU32, (h, idx) =>
        withScratch(elemSize, (retPtr) => {
          if (isVec) wGet(h.payloadPtr, idx, retPtr);
          else wGet(h.payloadPtr, h.sliceOffset, h.sliceLen, idx, retPtr);
          core.checkTrap();
          return readWasmValue(t.elem, retPtr);
        }),
      );
      defineHandleMethod(
        "set",
        checkRecv,
        (rawIdx: unknown, rawVal: unknown) => [validateU32(rawIdx), validateElem(rawVal)] as const,
        (h, [idx, val]) =>
          withScratch(elemSize, (valPtr) => {
            writeValidatedValue(t.elem, valPtr, val);
            if (isVec) wSet(h.payloadPtr, idx, valPtr);
            else wSet(h.payloadPtr, h.sliceOffset, h.sliceLen, idx, valPtr);
            core.checkTrap();
          }),
      );
      defineHandleMethod("fill", checkRecv, validateElem, (h, val) =>
        withScratch(elemSize, (valPtr) => {
          writeValidatedValue(t.elem, valPtr, val);
          if (isVec) wFill(h.payloadPtr, valPtr);
          else wFill(h.payloadPtr, h.sliceOffset, h.sliceLen, valPtr);
          core.checkTrap();
        }),
      );
      defineHandleMethod(
        "copyFrom",
        checkRecv,
        (rawSrc: unknown) => unwrapSrcSlice(rawSrc, slHc, vecHc, elemSize),
        (_h, src, dst) => {
          wCopyFrom(dst.dataPtr, dst.len, src.dataPtr, src.len);
          core.checkTrap();
        },
      );
      defineHandleMethod(
        "borrowSlice",
        checkRecv,
        (rawStart: unknown, rawEnd: unknown) => [validateU32(rawStart), validateU32(rawEnd)] as const,
        (h, [start, end], sl, self) => {
          if (start > end || end > sl.len) {
            throwTrap("T002", "slice range out of bounds");
          }
          return wrapViewHandle(
            h,
            self,
            slHc,
            h.payloadPtr,
            (isVec ? 0 : h.sliceOffset) + start,
            end - start,
          );
        },
      );
      if (isU8) {
        defineZeroArgMethod("toBytes", checkRecv, (_h, sl) => {
          if (sl.len === 0) return new Uint8Array(0);
          return getU8().slice(sl.dataPtr, sl.dataPtr + sl.len);
        });
        defineHandleMethod(
          "copyFromBytes",
          checkRecv,
          validateUint8Array,
          (_h, src, dst) => {
            if (src.length !== dst.len) {
              throwTrap("T002", "byte length mismatch in copyFromBytes");
            }
            if (dst.len > 0) {
              getU8().set(src, dst.dataPtr);
            }
          },
        );
      }
      if (isVec) {
        const optElemSize = meta[hc.optElemSizeIdx!]!;
        const optElemTy = optionT(t.elem);
        const optSpec = layoutMetaOf(optElemTy).spec as Extract<WasmLayoutMetaSpec, { readonly k: "option" }>;
        const optSomeOff = meta[optSpec.someIdx]!;
        const wPush = exports[`${vpfx}_push`] as (vp: number, ep: number) => void;
        const wTryPush = exports[`${vpfx}_try_push`] as (vp: number, ep: number) => number;
        const wReserve = exports[`${vpfx}_reserve`] as (vp: number, minCap: number) => void;
        const wPop = exports[`${vpfx}_pop`] as (vp: number, rp: number) => void;
        const wSwapRemove = exports[`${vpfx}_swap_remove`] as (
          vp: number,
          idx: number,
          rp: number,
        ) => void;
        const wExtendFromSlice = exports[`${vpfx}_extend_from_slice`] as (
          vp: number,
          sp: number,
          sl: number,
        ) => void;
        const wClear = exports[`${vpfx}_clear`] as (vp: number) => void;

        defineHandleMethod("push", checkAlive, validateElem, (h, val) =>
          withScratch(elemSize, (valPtr) => {
            writeValidatedValue(t.elem, valPtr, val);
            wPush(h.payloadPtr, valPtr);
            core.checkTrap();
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
          core.checkTrap();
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
            core.checkTrap();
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
            core.checkTrap();
          },
        );
        if (isU8) {
          const lenOff = meta[vecSpec.lenIdx]!;
          defineHandleMethod(
            "extendFromBytes",
            checkAlive,
            validateUint8Array,
            (h, src) => {
              if (src.length === 0) return;
              const dv = getDv();
              const curLen = dv.getUint32(h.payloadPtr + lenOff, true) >>> 0;
              const curCap = dv.getUint32(h.payloadPtr + capOff, true) >>> 0;
              const need64 = curLen + src.length;
              if (src.length > 4294967295 || need64 > 4294967295) {
                throwTrap("T006", "allocation size overflow");
              }
              const needLen = need64 >>> 0;
              if (needLen > curCap) {
                const dbl = curCap > 0 ? curCap * 2 : 4;
                const nextCap = dbl > 4294967295 || dbl < needLen ? needLen : dbl;
                wReserve(h.payloadPtr, nextCap);
                core.checkTrap();
              }
              const backing = readVecBacking(h.payloadPtr, vecHc.layoutId);
              getU8().set(src, backing.dataPtr + curLen);
              getDv().setUint32(h.payloadPtr + lenOff, needLen, true);
            },
          );
        }
        defineZeroArgMethod("clear", checkAlive, (h) => {
          wClear(h.payloadPtr);
          h.root.sliceEpoch = bumpEpoch(h.root.sliceEpoch);
        });
      }
    } else if (t.k === "pool") {
      const poolSpec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "pool" }>;
      const lenOff = meta[poolSpec.lenIdx]!;
      const capOff = meta[poolSpec.capIdx]!;
      const elemSize = meta[hc.elemSizeIdx!]!;
      const handleTy = handleT(t.elem);
      const optHandleTy = optionT(handleTy);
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
          core.checkTrap();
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
            core.checkTrap();
          }),
      );
      defineHandleMethod("remove", checkAlive, validateHandle, (h, ph) =>
        withScratch2(handleSize, elemSize, (hPtr, retPtr) => {
          writeValidatedValue(handleTy, hPtr, ph);
          wRemove(h.payloadPtr, hPtr, retPtr);
          core.checkTrap();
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
          core.checkTrap();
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
      const optElemTy = optionT(t.elem);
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
              ctx.finalizer.unregister(src);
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

    handleCtors.set(hc.classId, Ctor);
  }
}
