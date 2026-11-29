// Shared opaque-handle class registry, compatibility/mutation metadata, and layout-dispatch C emitter
// helpers used by both Node-API (`emit-c-napi.ts`) and freestanding Wasm (`emit-c-wasm.ts`) wrappers.
import type { IrFn } from "./ir.ts";
import {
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
import type { CTypeRegistry } from "./emit-c-types.ts";

export function isManagedCallableFn(fn: IrFn): boolean {
  return (
    !(fn.layer === "rt" && fn.unsafe) &&
    !hasRawPtrStrictType(fn.ret) &&
    fn.params.every((p) => !hasRawPtrStrictType(p.ty))
  );
}

type HandleKind = "vec" | "slice" | "pool" | "arena" | "ownedStruct" | "chandle" | "ringTx" | "ringRx";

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
  readonly core: CTypeRegistry;
  private readonly byKey = new Map<string, HandleClassRecord>();
  readonly classes: HandleClassRecord[] = [];
  private readonly tag: string;
  private readonly onBoundaryType: (t: StrictType, dir: "both" | "out") => void;

  constructor(
    core: CTypeRegistry,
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

    let kind: HandleKind;
    let kindEnum: string;
    let label: string;
    if (u.k === "vec") {
      kind = "vec";
      kindEnum = "TRIAD_HK_VEC";
      label = "TriadVec";
    } else if (u.k === "slice") {
      kind = "slice";
      kindEnum = "TRIAD_HK_SLICE";
      label = "TriadSlice";
    } else if (u.k === "pool") {
      kind = "pool";
      kindEnum = "TRIAD_HK_POOL";
      label = "TriadPool";
    } else if (u.k === "arena") {
      kind = "arena";
      kindEnum = "TRIAD_HK_ARENA";
      label = "TriadArena";
    } else if (u.k === "chandle") {
      kind = "chandle";
      kindEnum = "TRIAD_HK_CHANDLE";
      label = "TriadCHandle";
    } else if (u.k === "ringTx") {
      kind = "ringTx";
      kindEnum = "TRIAD_HK_RING_TX";
      label = "TriadRingTx";
    } else if (u.k === "ringRx") {
      kind = "ringRx";
      kindEnum = "TRIAD_HK_RING_RX";
      label = "TriadRingRx";
    } else if (u.k === "record" && u.ownedStruct) {
      kind = "ownedStruct";
      kindEnum = "TRIAD_HK_OWNED_STRUCT";
      label = "TriadOwnedStruct";
    } else {
      throw new Error(`${this.tag}: unsupported handle type '${u.k}'`);
    }

    const spec: HandleClassRecord = {
      classId: this.classes.length,
      key,
      kind,
      kindEnum,
      ty: u,
      layoutId: lay.id,
      cTypeName: lay.cName,
      label,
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
  coreReg: CTypeRegistry,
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
  coreReg: CTypeRegistry,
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
