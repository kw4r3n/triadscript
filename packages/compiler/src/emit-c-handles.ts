// Shared opaque-handle class registry, ABI header constants, compatibility/mutation metadata,
// and layout-dispatch C emitter helpers shared across Node-API, freestanding Wasm, and browser runtime.
import type { IrFn, IrModule } from "./ir.ts";
import {
  F32_T,
  canonicalStrictTypeKey,
  handleT,
  hasRawPtrStrictType,
  isMaterializableHandleType,
  isOwnedStrictType,
  isOwnedStructReadonlyCompat,
  optionT,
  sliceT,
  unwrapBorrow,
  vecT,
  type StrictType,
} from "./strict-types.ts";

export { isMaterializableHandleType };

/** Byte size of the shared `TriadRing` header (also mirrored in `packages/core/src/internal.ts`). */
export const RING_HDR_BYTES = 192;
/** Byte size of `triad_arena_meta` header preceding bump-allocated Arena storage. */
export const TRIAD_ARENA_HEADER_SIZE = 144;

export type HandleKind =
  | "vec"
  | "slice"
  | "pool"
  | "arena"
  | "ownedStruct"
  | "chandle"
  | "ringTx"
  | "ringRx";

export type WasmHandleKind = Exclude<HandleKind, "chandle">;

export interface HandleKindMeta {
  readonly kind: HandleKind;
  readonly kindEnum: string;
  readonly cEnumValue: number;
  readonly label: string;
}

export const HANDLE_KIND_META: Readonly<Record<HandleKind, HandleKindMeta>> = {
  vec: { kind: "vec", kindEnum: "TRIAD_HK_VEC", cEnumValue: 1, label: "TriadVec" },
  slice: { kind: "slice", kindEnum: "TRIAD_HK_SLICE", cEnumValue: 2, label: "TriadSlice" },
  pool: { kind: "pool", kindEnum: "TRIAD_HK_POOL", cEnumValue: 3, label: "TriadPool" },
  arena: { kind: "arena", kindEnum: "TRIAD_HK_ARENA", cEnumValue: 4, label: "TriadArena" },
  ownedStruct: { kind: "ownedStruct", kindEnum: "TRIAD_HK_OWNED_STRUCT", cEnumValue: 5, label: "TriadOwnedStruct" },
  chandle: { kind: "chandle", kindEnum: "TRIAD_HK_CHANDLE", cEnumValue: 6, label: "TriadCHandle" },
  ringTx: { kind: "ringTx", kindEnum: "TRIAD_HK_RING_TX", cEnumValue: 7, label: "TriadRingTx" },
  ringRx: { kind: "ringRx", kindEnum: "TRIAD_HK_RING_RX", cEnumValue: 8, label: "TriadRingRx" },
};

export interface CTypeLayoutLike {
  readonly id: number;
  readonly cName: string;
  readonly owned: boolean;
}

export interface CTypeRegistryLike {
  readonly layouts: readonly CTypeLayoutLike[];
  register(t: StrictType): unknown;
  layoutOf(t: StrictType): CTypeLayoutLike | undefined;
}

export function isOptionLikeType(t: StrictType): boolean {
  return t.k === "option" || t.k === "null" || t.k === "undefined";
}

export function isManagedCallableFn(fn: IrFn): boolean {
  return (
    !(fn.layer === "rt" && fn.unsafe) &&
    !hasRawPtrStrictType(fn.ret) &&
    fn.params.every((p) => !hasRawPtrStrictType(p.ty))
  );
}

export interface HandleClassRecord {
  readonly classId: number;
  readonly key: string;
  readonly kind: HandleKind;
  readonly kindEnum: string;
  readonly ty: StrictType;
  readonly layoutId: number;
  readonly cTypeName: string;
  readonly label: string;
  sliceClassId?: number;
}

export class HandleClassRegistry {
  readonly core: CTypeRegistryLike;
  private readonly byKey = new Map<string, HandleClassRecord>();
  readonly classes: HandleClassRecord[] = [];
  private readonly tag: string;
  private readonly onBoundaryType: (t: StrictType, dir: "both" | "out") => void;

  constructor(
    core: CTypeRegistryLike,
    tag: string,
    onBoundaryType: (t: StrictType, dir: "both" | "out") => void,
  ) {
    this.core = core;
    this.tag = tag;
    this.onBoundaryType = onBoundaryType;
  }

  register(t: StrictType): HandleClassRecord {
    const u = unwrapBorrow(t);
    const key = canonicalStrictTypeKey(u);
    const existing = this.byKey.get(key);
    if (existing) return existing;

    // Ensure core C types exist for handles (e.g. Slice<E> needs Vec<E> typedef for parent pointer).
    this.core.register(u);
    if (u.k === "slice") {
      this.core.register(vecT(u.elem));
    }

    const lay = this.core.layoutOf(u);
    if (!lay) throw new Error(`${this.tag}: missing core layout for handle '${key}'`);

    const kindKey: HandleKind | undefined =
      u.k === "record" ? (u.ownedStruct ? "ownedStruct" : undefined) : (u.k as HandleKind);
    const meta = kindKey && kindKey in HANDLE_KIND_META ? HANDLE_KIND_META[kindKey] : undefined;
    if (!meta) {
      throw new Error(`${this.tag}: unsupported handle type '${u.k}'`);
    }

    const spec: HandleClassRecord = {
      classId: this.classes.length,
      key,
      kind: meta.kind,
      kindEnum: meta.kindEnum,
      ty: u,
      layoutId: lay.id,
      cTypeName: lay.cName,
      label: meta.label,
    };
    this.byKey.set(key, spec);
    this.classes.push(spec);

    // Register dependencies for handle methods & fields.
    if (u.k === "vec") {
      const sl = this.register(sliceT(u.elem));
      spec.sliceClassId = sl.classId;
      this.onBoundaryType(u.elem, "both");
      this.onBoundaryType(optionT(u.elem, "undefined"), "out");
    } else if (u.k === "slice") {
      this.onBoundaryType(u.elem, "both");
    } else if (u.k === "pool") {
      this.onBoundaryType(u.elem, "both");
      this.onBoundaryType(handleT(u.elem), "both");
      this.onBoundaryType(optionT(handleT(u.elem), "undefined"), "out");
    } else if (u.k === "ringTx") {
      this.onBoundaryType(u.elem, "both");
    } else if (u.k === "ringRx") {
      this.onBoundaryType(u.elem, "both");
      this.onBoundaryType(optionT(u.elem, "undefined"), "out");
    } else if (u.k === "record" && u.ownedStruct) {
      for (const f of u.fields) {
        if (isOwnedStrictType(f.type)) {
          this.register(f.type);
        } else {
          this.onBoundaryType(f.type, f.readonly ? "out" : "both");
        }
      }
    }

    return spec;
  }
}

export interface ModuleBoundaryCallbacks {
  readonly onParam: (ty: StrictType) => void;
  readonly onReturn: (ty: StrictType) => void;
  readonly onRtState: (ty: StrictType) => void;
  readonly onExtraValue: (ty: StrictType) => void;
  readonly registerHandleClass: (ty: StrictType) => unknown;
}

export function collectModuleBoundaryHandles(
  mod: IrModule,
  coreReg: CTypeRegistryLike,
  extraNativeTypes: readonly StrictType[] | undefined,
  cb: ModuleBoundaryCallbacks,
): void {
  for (const fn of mod.fns) {
    if (!isManagedCallableFn(fn)) continue;
    for (const p of fn.params) cb.onParam(p.ty);
    if (fn.ret.k !== "void" && fn.ret.k !== "never") cb.onReturn(fn.ret);
  }
  for (const rk of mod.rtAudioKernels ?? []) {
    coreReg.register(sliceT(F32_T));
    coreReg.register(rk.stateTy);
    cb.onRtState(rk.stateTy);
  }
  for (const extraTy of extraNativeTypes ?? []) {
    const inner = extraTy.k === "ref" || extraTy.k === "mut" ? extraTy.inner : extraTy;
    if (inner.k === "slice") {
      cb.registerHandleClass(inner);
      cb.registerHandleClass(vecT(inner.elem));
    } else if (inner.k === "vec" || (inner.k === "record" && inner.ownedStruct)) {
      cb.registerHandleClass(inner);
    } else {
      cb.onExtraValue(inner);
    }
  }
}

export function visitBoundaryType(
  t: StrictType,
  visitHandle: (h: StrictType) => void,
  visitChild: (c: StrictType) => void,
): void {
  switch (t.k) {
    case "ref":
    case "mut":
      visitHandle(t.inner);
      if (t.inner.k === "slice") {
        visitHandle(vecT(t.inner.elem));
      }
      return;
    case "vec":
    case "slice":
    case "pool":
    case "arena":
    case "ringTx":
    case "ringRx":
    case "chandle":
      visitHandle(t);
      return;
    case "record":
      if (t.ownedStruct) {
        visitHandle(t);
      } else {
        for (const f of t.fields) visitChild(f.type);
      }
      return;
    case "option":
      visitChild(t.inner);
      return;
    case "result":
      if (t.ok.k !== "never") visitChild(t.ok);
      if (t.err.k !== "never") visitChild(t.err);
      return;
    case "taggedUnion":
      for (const v of t.variants) {
        for (const f of v.fields) visitChild(f.type);
      }
      return;
    default:
      return;
  }
}

export function isHandleClassCompat(
  src: HandleClassRecord,
  dst: HandleClassRecord,
  forMut = false,
): boolean {
  if (src.classId === dst.classId) return true;
  if (src.kind !== dst.kind || src.layoutId !== dst.layoutId) return false;
  if (src.kind === "ownedStruct" && src.ty.k === "record" && dst.ty.k === "record") {
    return isOwnedStructReadonlyCompat(src.ty, dst.ty, forMut);
  }
  return false;
}

export function hasMutableOwnedField(t: StrictType): boolean {
  if (t.k !== "record" || !t.ownedStruct) return false;
  return t.fields.some(
    (f) => (!f.readonly && isOwnedStrictType(f.type)) || hasMutableOwnedField(f.type),
  );
}

export function containsVecStrictType(t: StrictType): boolean {
  if (t.k === "vec") return true;
  if (t.k === "record" && t.ownedStruct) {
    return t.fields.some((f) => containsVecStrictType(f.type));
  }
  return false;
}

export function emitDropByLayoutSwitch(
  coreReg: CTypeRegistryLike,
  ctxExpr: string,
  ptrExpr: string,
): string[] {
  const ownedLayouts = coreReg.layouts.filter((l) => l.owned);
  return [
    "  switch (layout_id) {",
    ...ownedLayouts.map(
      (lay) =>
        `    case ${lay.id}u: triad_drop_${lay.id}(${ctxExpr}, (${lay.cName} *)${ptrExpr}); break;`,
    ),
    "    default: break;",
    "  }",
  ];
}

export function emitCountAllocsByLayoutSwitch(
  coreReg: CTypeRegistryLike,
  ptrExpr: string,
): string[] {
  const ownedLayouts = coreReg.layouts.filter((l) => l.owned);
  return [
    "  switch (layout_id) {",
    ...ownedLayouts.map(
      (lay) =>
        `    case ${lay.id}u: return triad_count_allocs_${lay.id}((const ${lay.cName} *)${ptrExpr});`,
    ),
    "    default: return 0;",
    "  }",
  ];
}
