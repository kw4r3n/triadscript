// Pure ES2024 Wasm boundary JS validation, linear-memory marshaling, handle wrapping, and Vec/Slice codec.
import { isOwnedStrictType, type NumType, type StrictField, type StrictType } from "./strict-types.ts";
import {
  I64_MAX,
  I64_MIN,
  INT_BOUNDS,
  U64_MAX,
  typedArrayBufferGetter,
  typedArrayByteLengthGetter,
  typedArrayByteOffsetGetter,
  typedArrayTagGetter,
  type PendingMoveMarker,
  type WasmHandleClassSchema,
  type WasmHandleState,
  type WasmLayoutMetaSpec,
  type WasmRuntimeCodec,
  type WasmRuntimeCore,
} from "./wasm-runtime-types.ts";

const NUM_WRITERS: Readonly<Record<NumType, (dv: DataView, ptr: number, v: unknown) => void>> = {
  i8: (dv, p, v) => dv.setInt8(p, v as number),
  i16: (dv, p, v) => dv.setInt16(p, v as number, true),
  i32: (dv, p, v) => dv.setInt32(p, v as number, true),
  u8: (dv, p, v) => dv.setUint8(p, v as number),
  u16: (dv, p, v) => dv.setUint16(p, v as number, true),
  u32: (dv, p, v) => dv.setUint32(p, v as number, true),
  usize: (dv, p, v) => dv.setUint32(p, v as number, true),
  i64: (dv, p, v) => dv.setBigInt64(p, v as bigint, true),
  u64: (dv, p, v) => dv.setBigUint64(p, v as bigint, true),
  f32: (dv, p, v) => dv.setFloat32(p, v as number, true),
  f64: (dv, p, v) => dv.setFloat64(p, v as number, true),
};

const NUM_READERS: Readonly<Record<NumType, (dv: DataView, ptr: number) => unknown>> = {
  i8: (dv, p) => dv.getInt8(p),
  i16: (dv, p) => dv.getInt16(p, true),
  i32: (dv, p) => dv.getInt32(p, true),
  u8: (dv, p) => dv.getUint8(p),
  u16: (dv, p) => dv.getUint16(p, true),
  u32: (dv, p) => dv.getUint32(p, true),
  usize: (dv, p) => dv.getUint32(p, true),
  i64: (dv, p) => dv.getBigInt64(p, true),
  u64: (dv, p) => dv.getBigUint64(p, true),
  f32: (dv, p) => dv.getFloat32(p, true),
  f64: (dv, p) => dv.getFloat64(p, true),
};

/** Creates the 2-phase JS<->Wasm marshaling codec bound to one `WasmRuntimeCore`. */
export function createWasmCodec(core: WasmRuntimeCore): WasmRuntimeCodec {
  const {
    schema,
    exports,
    meta,
    ctx,
    moduleHandleMap,
    ctorToken,
    handleCtors,
    getDv,
    getU8,
    throwTrap,
    isHandleValid,
    layoutMetaOf,
    handleClassOf,
    unwrapHandle,
    hasLiveBacking,
    resolveSlice,
    classCompat,
  } = core;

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

    const Ctor = handleCtors.get(hc.classId)!;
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
    ctx.finalizer.register(obj, state, state);
    exports.triad_wasm_add_managed_handles(BigInt(ownedAllocs));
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
    const Ctor = handleCtors.get(hc.classId)!;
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

  const validateUint8Array = (val: unknown): Uint8Array => {
    if (
      !ArrayBuffer.isView(val) ||
      !typedArrayTagGetter ||
      !typedArrayBufferGetter ||
      !typedArrayByteOffsetGetter ||
      !typedArrayByteLengthGetter
    ) {
      return throwTrap("T003", "expected Uint8Array");
    }
    let tag: unknown;
    try {
      tag = typedArrayTagGetter.call(val);
    } catch {
      return throwTrap("T003", "expected Uint8Array");
    }
    if (tag !== "Uint8Array") {
      return throwTrap("T003", "expected Uint8Array");
    }
    const len = typedArrayByteLengthGetter.call(val) as number;
    if (len === 0) return new Uint8Array(0);
    const buf = typedArrayBufferGetter.call(val) as ArrayBufferLike;
    const off = typedArrayByteOffsetGetter.call(val) as number;
    return new Uint8Array(buf, off, len);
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
        if (val === undefined) return { some: false };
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
        const disc = o[t.discriminant];
        if (typeof disc !== "string") return throwTrap("T003", "expected string literal value");
        const vIdx = t.variants.findIndex((v) => v.tag === disc);
        if (vIdx < 0) return throwTrap("T003", "unexpected string literal value");
        const variant = t.variants[vIdx]!;
        const fields: unknown[] = [];
        for (const f of variant.fields) {
          if (f.name === t.discriminant) {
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
      case "undefined":
      case "strLit":
        dv.setUint8(ptr, 0);
        return;
      case "bool":
        dv.setUint8(ptr, validated ? 1 : 0);
        return;
      case "num":
        NUM_WRITERS[t.name](dv, ptr, validated);
        return;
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
      case "arenaBuf":
      case "arenaMark": {
        const spec = layoutMetaOf(t).spec as Extract<
          WasmLayoutMetaSpec,
          { readonly k: "arenaBuf" | "arenaMark" }
        >;
        const m = validated as {
          arenaId: number;
          offset: number;
          length?: number;
          depth: number;
          gen: bigint;
        };
        dv.setUint32(ptr + meta[spec.arenaIdIdx]!, m.arenaId, true);
        dv.setUint32(ptr + meta[spec.offsetIdx]!, m.offset, true);
        if (spec.k === "arenaBuf") dv.setUint32(ptr + meta[spec.lenIdx]!, m.length!, true);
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
          getU8().fill(0, ptr, ptr + meta[spec.sizeIdx]!);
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
        ctx.finalizer.unregister(mh);
        exports.triad_wasm_free(oldPtr);
        return;
      }
      case "option": {
        const spec = layoutMetaOf(t).spec as Extract<WasmLayoutMetaSpec, { readonly k: "option" }>;
        getU8().fill(0, ptr, ptr + meta[spec.sizeIdx]!);
        const opt = validated as { some: boolean; val?: unknown };
        if (opt.some) {
          getDv().setUint8(ptr + meta[spec.someIdx]!, 1);
          writeValidatedValue(t.inner, ptr + meta[spec.valIdx]!, opt.val);
        }
        return;
      }
      case "result": {
        const spec = layoutMetaOf(t).spec as Extract<WasmLayoutMetaSpec, { readonly k: "result" }>;
        getU8().fill(0, ptr, ptr + meta[spec.sizeIdx]!);
        const res = validated as { tag: 1 | 2; val: unknown };
        getDv().setUint8(ptr + meta[spec.tagIdx]!, res.tag);
        writeValidatedValue(
          res.tag === 1 ? t.ok : t.err,
          ptr + meta[res.tag === 1 ? spec.okIdx : spec.errIdx]!,
          res.val,
        );
        return;
      }
      case "taggedUnion": {
        const spec = layoutMetaOf(t).spec as Extract<
          WasmLayoutMetaSpec,
          { readonly k: "taggedUnion" }
        >;
        getU8().fill(0, ptr, ptr + meta[spec.sizeIdx]!);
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

  const withOwnedDrop = <R>(t: StrictType, id: number, ptr: number, fn: () => R): R => {
    const owned = isOwnedStrictType(t);
    try {
      return fn();
    } catch (e) {
      if (owned) exports.triad_wasm_drop_by_layout(id, ptr);
      throw e;
    }
  };

  const readFieldsObj = (
    fields: readonly StrictField[],
    offsetIdxs: readonly number[],
    ptr: number,
  ): Record<string, unknown> => {
    const obj: Record<string, unknown> = {};
    for (let i = 0; i < fields.length; i++) {
      const f = fields[i]!;
      const val = readWasmValue(f.type, ptr + meta[offsetIdxs[i]!]!);
      if (f.name === "__proto__") {
        Object.defineProperty(obj, f.name, {
          value: val,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      } else {
        obj[f.name] = val;
      }
    }
    return obj;
  };

  const readWasmValue = (t: StrictType, ptr: number): unknown => {
    const dv = getDv();
    switch (t.k) {
      case "void":
      case "never":
      case "undefined":
      case "alloc":
        return undefined;
      case "bool":
        return dv.getUint8(ptr) !== 0;
      case "num":
        return NUM_READERS[t.name](dv, ptr);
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
      case "arenaBuf":
      case "arenaMark": {
        const spec = layoutMetaOf(t).spec as Extract<
          WasmLayoutMetaSpec,
          { readonly k: "arenaBuf" | "arenaMark" }
        >;
        const base = {
          arenaId: dv.getUint32(ptr + meta[spec.arenaIdIdx]!, true),
          offset: dv.getUint32(ptr + meta[spec.offsetIdx]!, true),
          depth: dv.getUint32(ptr + meta[spec.depthIdx]!, true),
          gen: dv.getBigUint64(ptr + meta[spec.genIdx]!, true),
        };
        return spec.k === "arenaBuf"
          ? { __triadArenaBuf: true, ...base, length: dv.getUint32(ptr + meta[spec.lenIdx]!, true) }
          : { __triadArenaMark: true, ...base };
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
          return withOwnedDrop(t, id, ptr, () => readFieldsObj(t.fields, rSpec.fieldOffsetIdxs, ptr));
        }
        return wrapRootHandle(handleClassOf(t), ptr);
      }
      case "option": {
        const { id, spec } = layoutMetaOf(t);
        const oSpec = spec as Extract<WasmLayoutMetaSpec, { readonly k: "option" }>;
        if (dv.getUint8(ptr + meta[oSpec.someIdx]!) === 0) {
          return undefined;
        }
        return withOwnedDrop(t, id, ptr, () => readWasmValue(t.inner, ptr + meta[oSpec.valIdx]!));
      }
      case "result": {
        const { id, spec } = layoutMetaOf(t);
        const rSpec = spec as Extract<WasmLayoutMetaSpec, { readonly k: "result" }>;
        const tag = dv.getUint8(ptr + meta[rSpec.tagIdx]!);
        return withOwnedDrop(t, id, ptr, () => {
          if (tag === 1 && t.ok.k !== "never") {
            return { kind: "ok", value: readWasmValue(t.ok, ptr + meta[rSpec.okIdx]!) };
          }
          if (tag === 2 && t.err.k !== "never") {
            return { kind: "err", error: readWasmValue(t.err, ptr + meta[rSpec.errIdx]!) };
          }
          return throwTrap("T006", "uninitialized Result value");
        });
      }
      case "taggedUnion": {
        const { id, spec } = layoutMetaOf(t);
        const tuSpec = spec as Extract<WasmLayoutMetaSpec, { readonly k: "taggedUnion" }>;
        const tag = dv.getUint32(ptr + meta[tuSpec.tagIdx]!, true);
        if (tag < 1 || tag > t.variants.length) {
          return throwTrap("T006", "uninitialized tagged union value");
        }
        const vIdx = tag - 1;
        return withOwnedDrop(t, id, ptr, () =>
          readFieldsObj(t.variants[vIdx]!.fields, tuSpec.variantFieldOffsetIdxs[vIdx]!, ptr),
        );
      }
      default:
        return undefined;
    }
  };

  /* ---- Shared Vec / Slice Helpers ---- */

  const readVecBacking = (
    payloadPtr: number,
    vecLayoutId: number,
  ): { readonly dataPtr: number; readonly len: number } => {
    const vSpec = schema.layouts[vecLayoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "vec" }>;
    const dv = getDv();
    return {
      dataPtr: dv.getUint32(payloadPtr + meta[vSpec.dataIdx]!, true) >>> 0,
      len: dv.getUint32(payloadPtr + meta[vSpec.lenIdx]!, true) >>> 0,
    };
  };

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
      return readVecBacking(sh.payloadPtr, vecHc.layoutId);
    }
    return throwTrap("T003", "Slice/Vec element type mismatch");
  };

  const sliceByteRange = (h: WasmHandleState): { readonly ptr: number; readonly bytes: number } => {
    if (!isHandleValid(h)) {
      return throwTrap("T008", "use of moved or disposed Vec/Slice handle");
    }
    if (h.kind === "vec") {
      const v = readVecBacking(h.payloadPtr, h.layoutId);
      if (v.dataPtr === 0) return throwTrap("T008", "use of moved or disposed Vec");
      return { ptr: v.dataPtr, bytes: v.len * h.elemSize };
    }
    if (h.kind === "slice") {
      const hc = schema.handleClasses[h.classId]!;
      const sl = resolveSlice(h, hc.vecLayoutId!, h.elemSize);
      if (!sl) return throwTrap("T008", "use of invalidated Slice handle");
      return { ptr: sl.dataPtr, bytes: sl.len * h.elemSize };
    }
    return throwTrap("T003", "expected Vec or Slice handle");
  };

  return {
    validateU32,
    validateU64,
    validateUint8Array,
    validateJsValue,
    writeValidatedValue,
    readWasmValue,
    wrapRootHandle,
    wrapViewHandle,
    readVecBacking,
    unwrapSrcSlice,
    sliceByteRange,
  };
}
