// Canonical strict/rt type model, assignability, substitution, and numeric literal range checks.
// Pure module with zero AST or tsgo dependency; shared across strict-check, ownership (2A-2), and IR lowering (2A-3).

export type NumType =
  | "i8"
  | "i16"
  | "i32"
  | "i64"
  | "u8"
  | "u16"
  | "u32"
  | "u64"
  | "usize"
  | "f32"
  | "f64";

export interface NumMeta {
  readonly kind: "int" | "float";
  readonly bits: 8 | 16 | 32 | 64;
  readonly signed: boolean;
  readonly cType: string;
  readonly wasmCType: string;
  readonly min?: bigint;
  readonly max?: bigint;
}

export const NUM_META: Readonly<Record<NumType, NumMeta>> = {
  i8: { kind: "int", bits: 8, signed: true, cType: "int8_t", wasmCType: "int32_t", min: -128n, max: 127n },
  i16: { kind: "int", bits: 16, signed: true, cType: "int16_t", wasmCType: "int32_t", min: -32768n, max: 32767n },
  i32: { kind: "int", bits: 32, signed: true, cType: "int32_t", wasmCType: "int32_t", min: -2147483648n, max: 2147483647n },
  i64: { kind: "int", bits: 64, signed: true, cType: "int64_t", wasmCType: "int64_t", min: -9223372036854775808n, max: 9223372036854775807n },
  u8: { kind: "int", bits: 8, signed: false, cType: "uint8_t", wasmCType: "uint32_t", min: 0n, max: 255n },
  u16: { kind: "int", bits: 16, signed: false, cType: "uint16_t", wasmCType: "uint32_t", min: 0n, max: 65535n },
  u32: { kind: "int", bits: 32, signed: false, cType: "uint32_t", wasmCType: "uint32_t", min: 0n, max: 4294967295n },
  u64: { kind: "int", bits: 64, signed: false, cType: "uint64_t", wasmCType: "uint64_t", min: 0n, max: 18446744073709551615n },
  usize: { kind: "int", bits: 32, signed: false, cType: "uint32_t", wasmCType: "uint32_t", min: 0n, max: 4294967295n },
  f32: { kind: "float", bits: 32, signed: true, cType: "float", wasmCType: "float" },
  f64: { kind: "float", bits: 64, signed: true, cType: "double", wasmCType: "double" },
};

const NUM_TYPES: readonly NumType[] = Object.keys(NUM_META) as NumType[];

export const NUM_TYPE_SET: ReadonlySet<string> = new Set<string>(NUM_TYPES);

/** Mapping from `@kw4r3n/triad-core` saturating conversion helper name to target integer `NumType`. */
export const SAT_CAST_TARGETS: ReadonlyMap<string, NumType> = new Map<string, NumType>([
  ["satI8", "i8"],
  ["satI16", "i16"],
  ["satI32", "i32"],
  ["satI64", "i64"],
  ["satU8", "u8"],
  ["satU16", "u16"],
  ["satU32", "u32"],
  ["satU64", "u64"],
  ["satUsize", "usize"],
]);

export interface StrictField {
  readonly name: string;
  readonly type: StrictType;
  readonly readonly: boolean;
}

export interface TaggedVariant {
  readonly tag: string;
  readonly fields: readonly StrictField[];
}

export type StrictType =
  | { readonly k: "error" }
  | { readonly k: "num"; readonly name: NumType }
  | { readonly k: "bool" }
  | { readonly k: "void" }
  | { readonly k: "never" }
  | { readonly k: "alloc" }
  | { readonly k: "ffi" }
  | { readonly k: "undefined" }
  | { readonly k: "strLit"; readonly value: string }
  | { readonly k: "strLitUnion"; readonly values: readonly string[] }
  | { readonly k: "record"; readonly fields: readonly StrictField[]; readonly ownedStruct: boolean }
  | { readonly k: "vec"; readonly elem: StrictType }
  | { readonly k: "slice"; readonly elem: StrictType }
  | { readonly k: "pool"; readonly elem: StrictType }
  | { readonly k: "handle"; readonly elem: StrictType }
  | { readonly k: "arena" }
  | { readonly k: "arenaBuf"; readonly elem: StrictType }
  | { readonly k: "arenaMark" }
  | { readonly k: "ringTx"; readonly elem: StrictType }
  | { readonly k: "ringRx"; readonly elem: StrictType }
  | { readonly k: "ctype"; readonly name: string }
  | {
      readonly k: "cstruct";
      readonly name: string;
      readonly spec: string;
      readonly fields: readonly StrictField[];
    }
  | { readonly k: "fn"; readonly params: readonly StrictType[]; readonly ret: StrictType }
  | { readonly k: "ptr"; readonly inner: StrictType; readonly isConst: boolean }
  | { readonly k: "chandle"; readonly inner: StrictType }
  | { readonly k: "resource"; readonly inner: StrictType }
  | { readonly k: "ref"; readonly inner: StrictType }
  | { readonly k: "mut"; readonly inner: StrictType }
  | { readonly k: "option"; readonly inner: StrictType }
  | { readonly k: "result"; readonly ok: StrictType; readonly err: StrictType }
  | { readonly k: "taggedUnion"; readonly discriminant: string; readonly variants: readonly TaggedVariant[] }
  | { readonly k: "tparam"; readonly name: string; readonly id: number };

export const ERR_T: StrictType = { k: "error" };
export const BOOL_T: StrictType = { k: "bool" };
export const VOID_T: StrictType = { k: "void" };
export const NEVER_T: StrictType = { k: "never" };
export const ALLOC_T: StrictType = { k: "alloc" };
export const FFI_T: StrictType = { k: "ffi" };
export const UNDEF_T: StrictType = { k: "undefined" };
export const ARENA_T: StrictType = { k: "arena" };
export const ARENA_MARK_T: StrictType = { k: "arenaMark" };

const numCache = new Map<NumType, Extract<StrictType, { readonly k: "num" }>>();
export function numT(name: NumType): Extract<StrictType, { readonly k: "num" }> {
  let t = numCache.get(name);
  if (!t) {
    t = { k: "num", name };
    numCache.set(name, t);
  }
  return t;
}

export const F64_T = numT("f64");
export const F32_T = numT("f32");
export const USIZE_T = numT("usize");

export const strLitT = (value: string): StrictType => ({ k: "strLit", value });

export function strLitUnionT(values: readonly string[]): StrictType {
  const uniq = [...new Set(values)].sort();
  if (uniq.length === 1) return strLitT(uniq[0]!);
  return { k: "strLitUnion", values: uniq };
}

export function recordT(fields: readonly StrictField[], ownedStruct = false): StrictType {
  const sorted = [...fields].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { k: "record", fields: sorted, ownedStruct };
}

export const vecT = (elem: StrictType): StrictType => ({ k: "vec", elem });
export const sliceT = (elem: StrictType): StrictType => ({ k: "slice", elem });
export const poolT = (elem: StrictType): StrictType => ({ k: "pool", elem });
export const handleT = (elem: StrictType): StrictType => ({ k: "handle", elem });
export const arenaBufT = (elem: StrictType): StrictType => ({ k: "arenaBuf", elem });
export const ringTxT = (elem: StrictType): Extract<StrictType, { readonly k: "ringTx" }> => ({
  k: "ringTx",
  elem,
});
export const ringRxT = (elem: StrictType): Extract<StrictType, { readonly k: "ringRx" }> => ({
  k: "ringRx",
  elem,
});
export const ringPairT = (elem: StrictType): StrictType =>
  recordT(
    [
      { name: "tx", type: ringTxT(elem), readonly: true },
      { name: "rx", type: ringRxT(elem), readonly: true },
    ],
    true,
  );
export const ctypeT = (name: string): StrictType => ({ k: "ctype", name });
export const cstructT = (
  name: string,
  spec: string,
  fields: readonly StrictField[],
): Extract<StrictType, { readonly k: "cstruct" }> => ({ k: "cstruct", name, spec, fields });
export const fnT = (params: readonly StrictType[], ret: StrictType): Extract<StrictType, { readonly k: "fn" }> => ({
  k: "fn",
  params,
  ret,
});
export const ptrT = (inner: StrictType): Extract<StrictType, { readonly k: "ptr" }> => ({
  k: "ptr",
  inner,
  isConst: false,
});
export const constPtrT = (inner: StrictType): Extract<StrictType, { readonly k: "ptr" }> => ({
  k: "ptr",
  inner,
  isConst: true,
});
export const chandleT = (inner: StrictType): Extract<StrictType, { readonly k: "chandle" }> => ({
  k: "chandle",
  inner,
});
export const resourceT = (inner: StrictType): Extract<StrictType, { readonly k: "resource" }> => ({
  k: "resource",
  inner,
});
export const refT = (inner: StrictType): StrictType => ({ k: "ref", inner });
export const mutT = (inner: StrictType): StrictType => ({ k: "mut", inner });
export const optionT = (inner: StrictType): StrictType => ({
  k: "option",
  inner,
});
export const resultT = (ok: StrictType, err: StrictType): StrictType => ({ k: "result", ok, err });

export function taggedUnionT(variants: readonly TaggedVariant[], discriminant: string): StrictType {
  const sorted = [...variants]
    .map((v) => ({
      tag: v.tag,
      fields: [...v.fields].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    }))
    .sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));
  return { k: "taggedUnion", discriminant, variants: sorted };
}

type TaggedDiscriminantResult =
  | { readonly kind: "ok"; readonly discriminant: string }
  | { readonly kind: "none" }
  | { readonly kind: "ambiguous"; readonly candidates: readonly string[] }
  | { readonly kind: "duplicate"; readonly discriminant: string; readonly tag: string };

/**
 * Finds the unique common `readonly` string-literal property whose literal values
 * uniquely distinguish all variants of a strict/rt tagged union.
 */
export function findUniqueTaggedDiscriminant(
  records: readonly Extract<StrictType, { readonly k: "record" }>[],
): TaggedDiscriminantResult {
  if (records.length === 0) return { kind: "none" };
  const first = records[0]!;
  const common = first.fields
    .filter(
      (f) =>
        f.readonly &&
        f.type.k === "strLit" &&
        records.every((r) =>
          r.fields.some((rf) => rf.name === f.name && rf.readonly && rf.type.k === "strLit"),
        ),
    )
    .map((f) => f.name)
    .sort();
  if (common.length === 0) return { kind: "none" };

  const distinct: string[] = [];
  let firstDup: { readonly discriminant: string; readonly tag: string } | undefined;
  for (const prop of common) {
    const seen = new Set<string>();
    let dupTag: string | undefined;
    for (const r of records) {
      const rf = r.fields.find((f) => f.name === prop)!;
      const tag = (rf.type as Extract<StrictType, { readonly k: "strLit" }>).value;
      if (seen.has(tag)) {
        dupTag = tag;
        break;
      }
      seen.add(tag);
    }
    if (dupTag === undefined) {
      distinct.push(prop);
    } else if (!firstDup) {
      firstDup = { discriminant: prop, tag: dupTag };
    }
  }
  if (distinct.length === 1) return { kind: "ok", discriminant: distinct[0]! };
  if (distinct.length > 1) return { kind: "ambiguous", candidates: distinct };
  if (common.length > 1) return { kind: "ambiguous", candidates: common };
  return { kind: "duplicate", discriminant: firstDup!.discriminant, tag: firstDup!.tag };
}

export const tparamT = (name: string, id: number): StrictType => ({ k: "tparam", name, id });

export function isNumType(t: StrictType): t is Extract<StrictType, { readonly k: "num" }> {
  return t.k === "num";
}

export function isFloatNum(name: NumType): boolean {
  return name === "f32" || name === "f64";
}

export function isIntNum(name: NumType): boolean {
  return !isFloatNum(name);
}

export function isSignedIntNum(name: NumType): boolean {
  return name === "i8" || name === "i16" || name === "i32" || name === "i64";
}

export function isUnsignedIntNum(name: NumType): boolean {
  return name === "u8" || name === "u16" || name === "u32" || name === "u64" || name === "usize";
}

export function isBigIntNum(name: NumType): boolean {
  return name === "i64" || name === "u64";
}

function isDirectOwnedStrictType(t: StrictType): boolean {
  return (
    t.k === "vec" ||
    t.k === "pool" ||
    t.k === "arena" ||
    t.k === "ringTx" ||
    t.k === "ringRx" ||
    t.k === "chandle" ||
    (t.k === "record" && t.ownedStruct)
  );
}

export function isOwnedStrictType(t: StrictType): boolean {
  if (isDirectOwnedStrictType(t)) return true;
  if (t.k === "record") return t.fields.some((f) => isOwnedStrictType(f.type));
  if (t.k === "option") return isOwnedStrictType(t.inner);
  if (t.k === "result") return isOwnedStrictType(t.ok) || isOwnedStrictType(t.err);
  if (t.k === "taggedUnion") {
    return t.variants.some((v) => v.fields.some((f) => isOwnedStrictType(f.type)));
  }
  return false;
}

/** True iff `t` is allowed inside `Ref<T>` or `Mut<T>`: strictly `Slice`, `Vec`, `Pool`, `Arena`, `RingTx`, `RingRx`, `CHandle`, or `OwnedStruct` (`tparam` is re-validated upon monomorphization). */
export function isBorrowableStrictType(t: StrictType): boolean {
  return (
    t.k === "error" ||
    t.k === "tparam" ||
    t.k === "slice" ||
    t.k === "vec" ||
    t.k === "pool" ||
    t.k === "arena" ||
    t.k === "ringTx" ||
    t.k === "ringRx" ||
    t.k === "chandle" ||
    (t.k === "record" && t.ownedStruct)
  );
}

/** True iff `t` supports strict equality (`===`/`!==`) directly in `strict`/`rt`: scalars, string literals/unions, `Handle<T>`, `ArenaBuf<T>`, and `ArenaMark`. */
export function isEquatableScalarStrictType(t: StrictType): boolean {
  return (
    t.k === "num" ||
    t.k === "bool" ||
    t.k === "strLit" ||
    t.k === "strLitUnion" ||
    t.k === "handle" ||
    t.k === "arenaBuf" ||
    t.k === "arenaMark"
  );
}

/** True iff `t` is a narrowed `Result` branch record (`{ kind: "ok"; value: ... }` or `{ kind: "err"; error: ... }`). */
export function isResultBranchRecord(t: StrictType): "ok" | "err" | undefined {
  if (t.k !== "record" || t.ownedStruct) return undefined;
  const kf = t.fields.find((f) => f.name === "kind");
  if (kf?.type.k !== "strLit") return undefined;
  if (kf.type.value === "ok" && t.fields.some((f) => f.name === "value")) return "ok";
  if (kf.type.value === "err" && t.fields.some((f) => f.name === "error")) return "err";
  return undefined;
}

/** Joins two compatible branch types (e.g. `Result<T, never>` + `Result<never, E>` -> `Result<T, E>`, or string literal unions). */
export function joinStrictTypes(a: StrictType, b: StrictType): StrictType | undefined {
  if (sameStrictType(a, b)) return a;
  if (a.k === "never") return b;
  if (b.k === "never") return a;
  if (isAssignableStrictType(a, b)) return b;
  if (isAssignableStrictType(b, a)) return a;
  if (a.k === "option" && b.k === "option") {
    const inner = joinStrictTypes(a.inner, b.inner);
    if (inner) return optionT(inner);
  }
  if (a.k === "result" && b.k === "result") {
    const ok = joinStrictTypes(a.ok, b.ok);
    const err = joinStrictTypes(a.err, b.err);
    if (ok && err) return resultT(ok, err);
  }
  if (
    (a.k === "strLit" || a.k === "strLitUnion") &&
    (b.k === "strLit" || b.k === "strLitUnion")
  ) {
    const av = a.k === "strLit" ? [a.value] : a.values;
    const bv = b.k === "strLit" ? [b.value] : b.values;
    return strLitUnionT([...av, ...bv]);
  }
  return undefined;
}

export function isBorrowStrictType(t: StrictType): boolean {
  return t.k === "ref" || t.k === "mut" || t.k === "slice";
}

export function findCapabilityKindInStrictType(t: StrictType): "Alloc" | "Ffi" | undefined {
  let found: "Alloc" | "Ffi" | undefined;
  someStrictType(t, (u) => {
    if (u.k === "alloc") {
      found = "Alloc";
      return "match";
    }
    if (u.k === "ffi") {
      found = "Ffi";
      return "match";
    }
    return "recurse";
  });
  return found;
}

export function isDisallowedResultPayloadStrictType(t: StrictType): boolean {
  return (
    isBorrowStrictType(t) ||
    t.k === "alloc" ||
    t.k === "ffi" ||
    t.k === "resource" ||
    t.k === "ctype" ||
    t.k === "fn" ||
    findCapabilityKindInStrictType(t) !== undefined
  );
}

export function unwrapBorrow(t: StrictType): StrictType {
  return t.k === "ref" || t.k === "mut" ? t.inner : t;
}

/** True iff `t` is a Copy Native type (valid as container element, plain record field, etc.). `tparam` is checked again after monomorphization. */
export function isCopyStrictType(t: StrictType): boolean {
  switch (t.k) {
    case "error":
    case "num":
    case "bool":
    case "undefined":
    case "never":
    case "strLit":
    case "strLitUnion":
    case "handle":
    case "arenaBuf":
    case "arenaMark":
    case "ptr":
    case "tparam":
      return true;
    case "record":
      return !t.ownedStruct && t.fields.every((f) => isCopyStrictType(f.type));
    case "option":
      return isCopyStrictType(t.inner);
    case "result":
      return isCopyStrictType(t.ok) && isCopyStrictType(t.err);
    case "taggedUnion":
      return t.variants.every((v) => v.fields.every((f) => isCopyStrictType(f.type)));
    case "vec":
    case "slice":
    case "pool":
    case "arena":
    case "ringTx":
    case "ringRx":
    case "chandle":
    case "resource":
    case "ctype":
    case "cstruct":
    case "fn":
    case "ref":
    case "mut":
    case "alloc":
    case "ffi":
    case "void":
      return false;
  }
}

/** True iff `t` is valid as a `Send` type across `Ring<T>` / `Spawn.isolate` / `Port<S, R>` (excludes `ArenaBuf`, `ArenaMark`, `Ptr*`, `CHandle`, `CType`, `CStruct`, `fn`, `Resource`, borrows, and capabilities). */
export function isSendStrictType(t: StrictType): boolean {
  switch (t.k) {
    case "error":
    case "tparam":
    case "num":
    case "bool":
    case "undefined":
    case "never":
    case "strLit":
    case "strLitUnion":
    case "arena":
      return true;
    case "handle":
    case "vec":
    case "pool":
    case "ringTx":
    case "ringRx":
      return isSendStrictType(t.elem);
    case "record":
      return t.fields.every((f) => isSendStrictType(f.type));
    case "option":
      return isSendStrictType(t.inner);
    case "result":
      return isSendStrictType(t.ok) && isSendStrictType(t.err);
    case "taggedUnion":
      return t.variants.every((v) => v.fields.every((f) => isSendStrictType(f.type)));
    case "arenaBuf":
    case "arenaMark":
    case "ptr":
    case "chandle":
    case "ctype":
    case "cstruct":
    case "fn":
    case "resource":
    case "slice":
    case "ref":
    case "mut":
    case "alloc":
    case "ffi":
    case "void":
      return false;
  }
}

/** True iff `t` is valid as an `rtAudioKernel<S>` state type: `Native & Send`, excluding `Ptr*`, `CType`, `CStruct`, `CHandle`, `ArenaBuf`, `ArenaMark`, `Result<Owned, E>`, `Option<Owned>`, `void`, `never`, and capabilities/borrows. */
export function isValidRtAudioStateStrictType(t: StrictType): boolean {
  if (!isSendStrictType(t)) return false;
  switch (t.k) {
    case "error":
    case "tparam":
    case "never":
      return false;
    case "option":
      return !isOwnedStrictType(t.inner) && isValidRtAudioStateStrictType(t.inner);
    case "result":
      return (
        !isOwnedStrictType(t.ok) &&
        !isOwnedStrictType(t.err) &&
        isValidRtAudioStateStrictType(t.ok) &&
        isValidRtAudioStateStrictType(t.err)
      );
    case "record":
      return t.fields.every((f) => isValidRtAudioStateStrictType(f.type));
    case "taggedUnion":
      return t.variants.every((v) => v.fields.every((f) => isValidRtAudioStateStrictType(f.type)));
    default:
      return true;
  }
}

/** True iff `t` is valid as a field inside `OwnedStruct<T>` (Copy, direct Owned, or CType/CStruct; NO Slice, Resource, or owned union/option). */
export function isValidOwnedStructFieldType(t: StrictType): boolean {
  if (t.k === "error" || t.k === "tparam") return true;
  if (isCopyStrictType(t)) return true;
  return isDirectOwnedStrictType(t);
}

/** True iff `t` is valid behind `Ptr<T>` / `ConstPtr<T>`. Function types (`fn`) are `Ptr`-only (`allowFn = true`). */
export function isPtrTargetStrictType(t: StrictType, allowFn = false): boolean {
  switch (t.k) {
    case "error":
    case "tparam":
    case "num":
    case "bool":
    case "void":
    case "undefined":
    case "strLit":
    case "strLitUnion":
    case "ctype":
    case "cstruct":
    case "vec":
    case "pool":
    case "handle":
    case "arena":
    case "arenaBuf":
    case "arenaMark":
    case "ringTx":
    case "ringRx":
    case "chandle":
      return true;
    case "ptr":
      return isPtrTargetStrictType(t.inner, !t.isConst);
    case "fn":
      return allowFn;
    case "record":
      return t.fields.every((f) => isPtrTargetStrictType(f.type, false));
    case "option":
      return isPtrTargetStrictType(t.inner, false);
    case "result":
      return isPtrTargetStrictType(t.ok, false) && isPtrTargetStrictType(t.err, false);
    case "taggedUnion":
      return t.variants.every((v) => v.fields.every((f) => isPtrTargetStrictType(f.type, false)));
    case "slice":
    case "ref":
    case "mut":
    case "resource":
    case "alloc":
    case "ffi":
    case "never":
      return false;
  }
}

/** Decision 5: `Ptr.box<T>` accepts ALL Native value types (`Copy`, `Vec`, `Pool`, `Arena`, `CHandle`, `OwnedStruct`, `CStruct`, `Option`/`Result`/`taggedUnion` of Native); excludes borrows (`Ref`/`Mut`/`Slice`), `Resource`, `void`/`never`, capabilities, `CType`, and `fn`. */
export function isBoxableStrictType(t: StrictType): boolean {
  switch (t.k) {
    case "error":
    case "tparam":
    case "num":
    case "bool":
    case "undefined":
    case "strLit":
    case "strLitUnion":
    case "handle":
    case "arenaBuf":
    case "arenaMark":
    case "ptr":
    case "vec":
    case "pool":
    case "arena":
    case "ringTx":
    case "ringRx":
    case "chandle":
    case "cstruct":
      return true;
    case "record":
      return t.fields.every((f) => isBoxableStrictType(f.type));
    case "option":
      return isBoxableStrictType(t.inner);
    case "result":
      return isBoxableStrictType(t.ok) && isBoxableStrictType(t.err);
    case "taggedUnion":
      return t.variants.every((v) => v.fields.every((f) => isBoxableStrictType(f.type)));
    case "slice":
    case "ref":
    case "mut":
    case "resource":
    case "alloc":
    case "ffi":
    case "ctype":
    case "fn":
    case "void":
    case "never":
      return false;
  }
}

function someStrictType(
  t: StrictType,
  classify: (u: StrictType) => "match" | "stop" | "recurse",
  seen?: Set<string>,
): boolean {
  const verdict = classify(t);
  if (verdict === "match") return true;
  if (verdict === "stop") return false;
  switch (t.k) {
    case "record":
      return t.fields.some((f) => someStrictType(f.type, classify, seen));
    case "cstruct": {
      const ck = `${t.spec}\0${t.name}`;
      if (seen?.has(ck)) return false;
      const nextSeen = seen ?? new Set<string>();
      nextSeen.add(ck);
      return t.fields.some((f) => someStrictType(f.type, classify, nextSeen));
    }
    case "option":
    case "ref":
    case "mut":
    case "ptr":
    case "resource":
    case "chandle":
      return someStrictType(t.inner, classify, seen);
    case "vec":
    case "slice":
    case "pool":
    case "handle":
    case "arenaBuf":
    case "ringTx":
    case "ringRx":
      return someStrictType(t.elem, classify, seen);
    case "result":
      return someStrictType(t.ok, classify, seen) || someStrictType(t.err, classify, seen);
    case "taggedUnion":
      return t.variants.some((v) => v.fields.some((f) => someStrictType(f.type, classify, seen)));
    case "fn":
      return t.params.some((p) => someStrictType(p, classify, seen)) || someStrictType(t.ret, classify, seen);
    default:
      return false;
  }
}

/** True iff `t` mentions raw `Ptr`, `ConstPtr`, `CType`, or `CStruct` outside a `CHandle` wrapper (used for `E4008` unsafe call enforcement). */
export function hasRawPtrStrictType(t: StrictType): boolean {
  return someStrictType(t, (u) =>
    u.k === "ptr" || u.k === "ctype" || u.k === "cstruct"
      ? "match"
      : u.k === "chandle"
        ? "stop"
        : "recurse",
  );
}

/** True iff `t` mentions `Ptr`, `ConstPtr`, or `CHandle` anywhere (used to forbid nested pointers inside `CHandle<T>`). */
export function hasPtrStrictType(t: StrictType): boolean {
  return someStrictType(t, (u) => (u.k === "ptr" || u.k === "chandle" ? "match" : "recurse"));
}

/** True iff `t` mentions `Ptr`, `ConstPtr`, `CType`, `CStruct`, or `CHandle` anywhere (for determinism classification). */
export function hasAnyPtrOrCHandleStrictType(t: StrictType): boolean {
  return someStrictType(t, (u) =>
    u.k === "ptr" || u.k === "ctype" || u.k === "cstruct" || u.k === "chandle" ? "match" : "recurse",
  );
}

/** True iff `t` is a `Vec<E>` or `OwnedStruct<T>` that can be materialized from JS values via `Symbol.for("triad.materializeNative")`. */
export function isMaterializableHandleType(t: StrictType): boolean {
  if (t.k === "vec") {
    return !hasAnyPtrOrCHandleStrictType(t.elem);
  }
  if (t.k === "record" && t.ownedStruct) {
    return t.fields.every((f) => {
      const ft = f.type;
      if (hasAnyPtrOrCHandleStrictType(ft)) return false;
      if (ft.k === "pool" || ft.k === "arena" || ft.k === "ringTx" || ft.k === "ringRx") return false;
      if (ft.k === "vec" || (ft.k === "record" && ft.ownedStruct)) {
        return isMaterializableHandleType(ft);
      }
      return true;
    });
  }
  return false;
}

function sameFields(
  a: readonly StrictField[],
  b: readonly StrictField[],
  seen?: Set<string>,
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const fa = a[i]!;
    const fb = b[i]!;
    if (
      fa.name !== fb.name ||
      fa.readonly !== fb.readonly ||
      !sameStrictTypeInner(fa.type, fb.type, seen)
    ) {
      return false;
    }
  }
  return true;
}

function sameStrictTypeInner(a: StrictType, b: StrictType, seen?: Set<string>): boolean {
  if (a === b) return true;
  if (a.k !== b.k) return false;
  switch (a.k) {
    case "error":
    case "bool":
    case "void":
    case "never":
    case "alloc":
    case "ffi":
    case "undefined":
    case "arena":
    case "arenaMark":
      return true;
    case "num":
      return a.name === (b as Extract<StrictType, { readonly k: "num" }>).name;
    case "strLit":
      return a.value === (b as Extract<StrictType, { readonly k: "strLit" }>).value;
    case "strLitUnion": {
      const bv = (b as Extract<StrictType, { readonly k: "strLitUnion" }>).values;
      return a.values.length === bv.length && a.values.every((v, i) => v === bv[i]);
    }
    case "record": {
      const br = b as Extract<StrictType, { readonly k: "record" }>;
      return a.ownedStruct === br.ownedStruct && sameFields(a.fields, br.fields, seen);
    }
    case "ctype":
      return a.name === (b as Extract<StrictType, { readonly k: "ctype" }>).name;
    case "cstruct": {
      const bc = b as Extract<StrictType, { readonly k: "cstruct" }>;
      if (a.name !== bc.name || a.spec !== bc.spec) return false;
      const ck = `${a.spec}\0${a.name}`;
      if (seen?.has(ck)) return true;
      const nextSeen = seen ?? new Set<string>();
      nextSeen.add(ck);
      try {
        return sameFields(a.fields, bc.fields, nextSeen);
      } finally {
        nextSeen.delete(ck);
      }
    }
    case "fn": {
      const bf = b as Extract<StrictType, { readonly k: "fn" }>;
      return (
        a.params.length === bf.params.length &&
        a.params.every((p, i) => sameStrictTypeInner(p, bf.params[i]!, seen)) &&
        sameStrictTypeInner(a.ret, bf.ret, seen)
      );
    }
    case "ptr": {
      const bp = b as Extract<StrictType, { readonly k: "ptr" }>;
      return a.isConst === bp.isConst && sameStrictTypeInner(a.inner, bp.inner, seen);
    }
    case "chandle":
    case "resource":
      return sameStrictTypeInner(a.inner, (b as typeof a).inner, seen);
    case "vec":
    case "slice":
    case "pool":
    case "handle":
    case "arenaBuf":
    case "ringTx":
    case "ringRx":
      return sameStrictTypeInner(a.elem, (b as typeof a).elem, seen);
    case "ref":
    case "mut":
      return sameStrictTypeInner(a.inner, (b as typeof a).inner, seen);
    case "option": {
      const bo = b as Extract<StrictType, { readonly k: "option" }>;
      return sameStrictTypeInner(a.inner, bo.inner, seen);
    }
    case "result": {
      const br = b as Extract<StrictType, { readonly k: "result" }>;
      return sameStrictTypeInner(a.ok, br.ok, seen) && sameStrictTypeInner(a.err, br.err, seen);
    }
    case "taggedUnion": {
      const bu = b as Extract<StrictType, { readonly k: "taggedUnion" }>;
      if (a.discriminant !== bu.discriminant || a.variants.length !== bu.variants.length) return false;
      return a.variants.every(
        (v, i) => v.tag === bu.variants[i]!.tag && sameFields(v.fields, bu.variants[i]!.fields, seen),
      );
    }
    case "tparam":
      return a.id === (b as Extract<StrictType, { readonly k: "tparam" }>).id;
  }
}

export function sameStrictType(a: StrictType, b: StrictType): boolean {
  return sameStrictTypeInner(a, b, undefined);
}

const canonicalKeyCache = new WeakMap<StrictType, string>();

export function canonicalStrictTypeKey(t: StrictType): string {
  const hit = canonicalKeyCache.get(t);
  if (hit !== undefined) return hit;
  const res = computeCanonicalStrictTypeKey(t);
  canonicalKeyCache.set(t, res);
  return res;
}

function computeCanonicalStrictTypeKey(t: StrictType): string {
  switch (t.k) {
    case "error":
      return "<err>";
    case "num":
      return t.name;
    case "bool":
      return "boolean";
    case "void":
      return "void";
    case "never":
      return "never";
    case "alloc":
      return "Alloc";
    case "ffi":
      return "Ffi";
    case "undefined":
      return "undefined";
    case "arena":
      return "Arena";
    case "arenaMark":
      return "ArenaMark";
    case "ctype":
      return `CType<${JSON.stringify(t.name)}>`;
    case "cstruct":
      return `CStruct<${JSON.stringify(t.spec)}:${t.name}>`;
    case "fn":
      return `(${t.params.map(canonicalStrictTypeKey).join(",")})=>${canonicalStrictTypeKey(t.ret)}`;
    case "ptr":
      return `${t.isConst ? "ConstPtr" : "Ptr"}<${canonicalStrictTypeKey(t.inner)}>`;
    case "chandle":
      return `CHandle<${canonicalStrictTypeKey(t.inner)}>`;
    case "resource":
      return `Resource<${canonicalStrictTypeKey(t.inner)}>`;
    case "strLit":
      return JSON.stringify(t.value);
    case "strLitUnion":
      return t.values.map((v) => JSON.stringify(v)).join("|");
    case "record": {
      const body = `{${t.fields.map((f) => `${f.readonly ? "ro:" : ""}${f.name}:${canonicalStrictTypeKey(f.type)}`).join(",")}}`;
      return t.ownedStruct ? `OwnedStruct<${body}>` : body;
    }
    case "vec":
      return `Vec<${canonicalStrictTypeKey(t.elem)}>`;
    case "slice":
      return `Slice<${canonicalStrictTypeKey(t.elem)}>`;
    case "pool":
      return `Pool<${canonicalStrictTypeKey(t.elem)}>`;
    case "handle":
      return `Handle<${canonicalStrictTypeKey(t.elem)}>`;
    case "arenaBuf":
      return `ArenaBuf<${canonicalStrictTypeKey(t.elem)}>`;
    case "ringTx":
      return `RingTx<${canonicalStrictTypeKey(t.elem)}>`;
    case "ringRx":
      return `RingRx<${canonicalStrictTypeKey(t.elem)}>`;
    case "ref":
      return `Ref<${canonicalStrictTypeKey(t.inner)}>`;
    case "mut":
      return `Mut<${canonicalStrictTypeKey(t.inner)}>`;
    case "option":
      return `(${canonicalStrictTypeKey(t.inner)}|undefined)`;
    case "result":
      return `Result<${canonicalStrictTypeKey(t.ok)},${canonicalStrictTypeKey(t.err)}>`;
    case "taggedUnion":
      return `TU<${JSON.stringify(t.discriminant)}>(${t.variants.map((v) => `{${v.fields.map((f) => `${f.name}:${canonicalStrictTypeKey(f.type)}`).join(",")}}`).join("|")})`;
    case "tparam":
      return `$T${t.id}`;
  }
}

const formatTypeCache = new WeakMap<StrictType, string>();

export function formatStrictType(t: StrictType): string {
  const hit = formatTypeCache.get(t);
  if (hit !== undefined) return hit;
  const res = computeFormatStrictType(t);
  formatTypeCache.set(t, res);
  return res;
}

function computeFormatStrictType(t: StrictType): string {
  switch (t.k) {
    case "error":
      return "<error>";
    case "num":
      return t.name;
    case "bool":
      return "boolean";
    case "void":
      return "void";
    case "never":
      return "never";
    case "alloc":
      return "Alloc";
    case "ffi":
      return "Ffi";
    case "undefined":
      return "undefined";
    case "arena":
      return "Arena";
    case "arenaMark":
      return "ArenaMark";
    case "ctype":
      return `CType<${JSON.stringify(t.name)}>`;
    case "cstruct":
      return t.name;
    case "fn":
      return `(${t.params.map(formatStrictType).join(", ")}) => ${formatStrictType(t.ret)}`;
    case "ptr":
      return `${t.isConst ? "ConstPtr" : "Ptr"}<${formatStrictType(t.inner)}>`;
    case "chandle":
      return `CHandle<${formatStrictType(t.inner)}>`;
    case "resource":
      return `Resource<${formatStrictType(t.inner)}>`;
    case "strLit":
      return JSON.stringify(t.value);
    case "strLitUnion":
      return t.values.map((v) => JSON.stringify(v)).join(" | ");
    case "record": {
      const body = `{ ${t.fields.map((f) => `${f.readonly ? "readonly " : ""}${f.name}: ${formatStrictType(f.type)}`).join("; ")} }`;
      return t.ownedStruct ? `OwnedStruct<${body}>` : body;
    }
    case "vec":
      return `Vec<${formatStrictType(t.elem)}>`;
    case "slice":
      return `Slice<${formatStrictType(t.elem)}>`;
    case "pool":
      return `Pool<${formatStrictType(t.elem)}>`;
    case "handle":
      return `Handle<${formatStrictType(t.elem)}>`;
    case "arenaBuf":
      return `ArenaBuf<${formatStrictType(t.elem)}>`;
    case "ringTx":
      return `RingTx<${formatStrictType(t.elem)}>`;
    case "ringRx":
      return `RingRx<${formatStrictType(t.elem)}>`;
    case "ref":
      return `Ref<${formatStrictType(t.inner)}>`;
    case "mut":
      return `Mut<${formatStrictType(t.inner)}>`;
    case "option":
      return `${formatStrictType(t.inner)} | undefined`;
    case "result":
      return `Result<${formatStrictType(t.ok)}, ${formatStrictType(t.err)}>`;
    case "taggedUnion":
      return t.variants
        .map(
          (v) =>
            `{ ${v.fields.map((f) => `${f.readonly ? "readonly " : ""}${f.name}: ${formatStrictType(f.type)}`).join("; ")} }`,
        )
        .join(" | ");
    case "tparam":
      return t.name;
  }
}

export function substStrictType(t: StrictType, map: ReadonlyMap<number, StrictType>): StrictType {
  if (map.size === 0) return t;
  switch (t.k) {
    case "tparam":
      return map.get(t.id) ?? t;
    case "record":
      return recordT(
        t.fields.map((f) => ({ ...f, type: substStrictType(f.type, map) })),
        t.ownedStruct,
      );
    case "fn":
      return fnT(
        t.params.map((p) => substStrictType(p, map)),
        substStrictType(t.ret, map),
      );
    case "ptr":
      return t.isConst ? constPtrT(substStrictType(t.inner, map)) : ptrT(substStrictType(t.inner, map));
    case "chandle":
      return chandleT(substStrictType(t.inner, map));
    case "resource":
      return resourceT(substStrictType(t.inner, map));
    case "vec":
      return vecT(substStrictType(t.elem, map));
    case "slice":
      return sliceT(substStrictType(t.elem, map));
    case "pool":
      return poolT(substStrictType(t.elem, map));
    case "handle":
      return handleT(substStrictType(t.elem, map));
    case "arenaBuf":
      return arenaBufT(substStrictType(t.elem, map));
    case "ringTx":
      return ringTxT(substStrictType(t.elem, map));
    case "ringRx":
      return ringRxT(substStrictType(t.elem, map));
    case "ref":
      return refT(substStrictType(t.inner, map));
    case "mut":
      return mutT(substStrictType(t.inner, map));
    case "option":
      return optionT(substStrictType(t.inner, map));
    case "result":
      return resultT(substStrictType(t.ok, map), substStrictType(t.err, map));
    case "taggedUnion":
      return taggedUnionT(
        t.variants.map((v) => ({
          tag: v.tag,
          fields: v.fields.map((f) => ({ ...f, type: substStrictType(f.type, map) })),
        })),
        t.discriminant,
      );
    default:
      return t;
  }
}

export function containsTParam(t: StrictType): boolean {
  return someStrictType(t, (u) => (u.k === "tparam" ? "match" : "recurse"));
}

export function strictTypeDepth(t: StrictType): number {
  switch (t.k) {
    case "record":
      return 1 + Math.max(0, ...t.fields.map((f) => strictTypeDepth(f.type)));
    case "fn":
      return 1 + Math.max(strictTypeDepth(t.ret), ...t.params.map(strictTypeDepth));
    case "ptr":
    case "chandle":
    case "resource":
    case "ref":
    case "mut":
    case "option":
      return 1 + strictTypeDepth(t.inner);
    case "vec":
    case "slice":
    case "pool":
    case "handle":
    case "arenaBuf":
    case "ringTx":
    case "ringRx":
      return 1 + strictTypeDepth(t.elem);
    case "result":
      return 1 + Math.max(strictTypeDepth(t.ok), strictTypeDepth(t.err));
    case "taggedUnion":
      return 1 + Math.max(0, ...t.variants.flatMap((v) => v.fields.map((f) => strictTypeDepth(f.type))));
    default:
      return 0;
  }
}

/** True iff OwnedStruct `src` is semantically compatible with `dst` (identical field types, directional mutable->readonly widening only; mutable nested OwnedStruct fields are invariant under `Mut`). */
export function isOwnedStructReadonlyCompat(
  src: Extract<StrictType, { readonly k: "record" }>,
  dst: Extract<StrictType, { readonly k: "record" }>,
  underMut = false,
): boolean {
  if (!src.ownedStruct || !dst.ownedStruct || src.fields.length !== dst.fields.length) return false;
  for (let i = 0; i < src.fields.length; i++) {
    const sf = src.fields[i]!;
    const df = dst.fields[i]!;
    if (sf.name !== df.name) return false;
    if (sf.readonly && !df.readonly) return false;
    if (
      sf.type.k === "record" &&
      sf.type.ownedStruct &&
      df.type.k === "record" &&
      df.type.ownedStruct
    ) {
      if (underMut && !df.readonly) {
        if (!sameStrictType(sf.type, df.type)) return false;
      } else if (!isOwnedStructReadonlyCompat(sf.type, df.type, underMut)) {
        return false;
      }
    } else if (!sameStrictType(sf.type, df.type)) {
      return false;
    }
  }
  return true;
}

interface StrictTypePairWalkOpts {
  readonly unwrapBorrow?: boolean;
  readonly unwrapLeftOption?: boolean;
  readonly unwrapLeftResult?: boolean;
  readonly unwrapLeftTaggedUnion?: boolean;
  readonly includeContainers?: boolean;
  readonly includeFn?: boolean;
  readonly includeCStruct?: boolean;
}

type PairStep<R> = { readonly hit: R } | "stop" | "recurse";

/**
 * Shared structural pair traversal over compatible `(src, dst)` strict types.
 * Matches record/cstruct/taggedUnion target fields by name (independent of extra width-subtyped fields)
 * and guards recursive `CStruct` cycles so assignability/numeric/readonly checks cannot drift.
 */
function findStrictTypePair<R>(
  src: StrictType,
  dst: StrictType,
  visit: (s: StrictType, d: StrictType) => PairStep<R>,
  opts: StrictTypePairWalkOpts,
  seen?: Set<string>,
): R | undefined {
  if (src.k === "error" || dst.k === "error" || src.k === "never") return undefined;
  const s = opts.unwrapBorrow ? unwrapBorrow(src) : src;
  const d = opts.unwrapBorrow ? unwrapBorrow(dst) : dst;
  const step = visit(s, d);
  if (step === "stop") return undefined;
  if (step !== "recurse") return step.hit;

  const rec = (a: StrictType, b: StrictType, nextSeen = seen): R | undefined =>
    findStrictTypePair(a, b, visit, opts, nextSeen);

  const matchFieldsByName = (
    sFields: readonly StrictField[],
    dFields: readonly StrictField[],
    nextSeen = seen,
  ): R | undefined => {
    for (const df of dFields) {
      const sf = sFields.find((f) => f.name === df.name);
      if (sf) {
        const hit = rec(sf.type, df.type, nextSeen);
        if (hit !== undefined) return hit;
      }
    }
    return undefined;
  };

  if (d.k === "option") {
    if (s.k === "option") return rec(s.inner, d.inner);
    if (s.k === "undefined") return undefined;
    return rec(s, d.inner);
  }
  if (opts.unwrapLeftOption && s.k === "option") {
    if (d.k === "undefined") return undefined;
    return rec(s.inner, d);
  }

  if (d.k === "result") {
    if (s.k === "result") return rec(s.ok, d.ok) ?? rec(s.err, d.err);
    const br = isResultBranchRecord(s);
    if (br === "ok" && s.k === "record") {
      const vf = s.fields.find((f) => f.name === "value");
      return vf ? rec(vf.type, d.ok) : undefined;
    }
    if (br === "err" && s.k === "record") {
      const ef = s.fields.find((f) => f.name === "error");
      return ef ? rec(ef.type, d.err) : undefined;
    }
    return undefined;
  }
  if (opts.unwrapLeftResult && s.k === "result") {
    const br = isResultBranchRecord(d);
    if (br === "ok" && d.k === "record") {
      const vf = d.fields.find((f) => f.name === "value");
      return vf ? rec(s.ok, vf.type) : undefined;
    }
    if (br === "err" && d.k === "record") {
      const ef = d.fields.find((f) => f.name === "error");
      return ef ? rec(s.err, ef.type) : undefined;
    }
    return undefined;
  }

  if (
    (s.k === "record" && d.k === "record") ||
    (opts.includeCStruct &&
      (s.k === "record" || s.k === "cstruct") &&
      (d.k === "record" || d.k === "cstruct"))
  ) {
    if (s.k === "cstruct" && d.k === "cstruct") {
      const ck = `${s.spec}\0${s.name}\x01${d.spec}\0${d.name}`;
      if (seen?.has(ck)) return undefined;
      const nextSeen = seen ?? new Set<string>();
      nextSeen.add(ck);
      try {
        return matchFieldsByName(s.fields, d.fields, nextSeen);
      } finally {
        nextSeen.delete(ck);
      }
    }
    return matchFieldsByName(s.fields, d.fields);
  }

  if (d.k === "taggedUnion") {
    if (s.k === "record" && !s.ownedStruct) {
      const kf = s.fields.find((f) => f.name === d.discriminant);
      if (kf?.type.k === "strLit") {
        const tag = kf.type.value;
        const dv = d.variants.find((v) => v.tag === tag);
        if (dv) return matchFieldsByName(s.fields, dv.fields);
      }
      return undefined;
    }
    if (s.k === "taggedUnion") {
      if (s.discriminant !== d.discriminant) return undefined;
      for (const sv of s.variants) {
        const dv = d.variants.find((v) => v.tag === sv.tag);
        if (dv) {
          const hit = matchFieldsByName(sv.fields, dv.fields);
          if (hit !== undefined) return hit;
        }
      }
    }
    return undefined;
  }
  if (opts.unwrapLeftTaggedUnion && s.k === "taggedUnion" && d.k === "record" && !d.ownedStruct) {
    const kf = d.fields.find((f) => f.name === s.discriminant);
    if (kf?.type.k === "strLit") {
      const tag = kf.type.value;
      const sv = s.variants.find((v) => v.tag === tag);
      if (sv) return matchFieldsByName(sv.fields, d.fields);
    }
    return undefined;
  }

  if (
    (s.k === "handle" && d.k === "handle") ||
    (s.k === "arenaBuf" && d.k === "arenaBuf") ||
    (opts.includeContainers &&
      ((s.k === "vec" && (d.k === "vec" || d.k === "slice")) ||
        (s.k === "slice" && d.k === "slice") ||
        (s.k === "pool" && d.k === "pool") ||
        (s.k === "ringTx" && d.k === "ringTx") ||
        (s.k === "ringRx" && d.k === "ringRx")))
  ) {
    return rec(s.elem, d.elem);
  }

  if (
    (s.k === "ptr" && d.k === "ptr") ||
    (s.k === "chandle" && d.k === "chandle") ||
    (s.k === "resource" && d.k === "resource")
  ) {
    return rec(s.inner, d.inner);
  }

  if (opts.includeFn && s.k === "fn" && d.k === "fn") {
    const n = Math.min(s.params.length, d.params.length);
    for (let i = 0; i < n; i++) {
      const hit = rec(d.params[i]!, s.params[i]!);
      if (hit !== undefined) return hit;
    }
    return rec(s.ret, d.ret);
  }

  return undefined;
}

/** Finds the first field name where assigning `src` to `dst` strips `readonly` on an OwnedStruct (or widens a mutable nested OwnedStruct under `Mut`). */
export function findOwnedStructReadonlyViolation(
  src: StrictType,
  dst: StrictType,
  isArg = false,
  underMutOverride?: boolean,
): string | undefined {
  if (src.k === "error" || dst.k === "error" || src.k === "never") return undefined;
  const underMut = underMutOverride ?? (isArg && dst.k === "mut");
  const unwrapBoth = isArg || ((src.k === "ref" || src.k === "mut") && (dst.k === "ref" || dst.k === "mut"));
  const s0 = unwrapBoth ? unwrapBorrow(src) : src;
  const d0 = unwrapBoth ? unwrapBorrow(dst) : dst;
  return findStrictTypePair<string>(
    s0,
    d0,
    (s, d) => {
      if (s.k === "record" && d.k === "record" && s.ownedStruct && d.ownedStruct) {
        if (s.fields.length !== d.fields.length) return "stop";
        for (let i = 0; i < s.fields.length; i++) {
          const sf = s.fields[i]!;
          const df = d.fields[i]!;
          if (sf.name !== df.name) return "stop";
          if (sf.readonly && !df.readonly) return { hit: sf.name };
          if (
            sf.type.k === "record" &&
            sf.type.ownedStruct &&
            df.type.k === "record" &&
            df.type.ownedStruct
          ) {
            const nested = findOwnedStructReadonlyViolation(sf.type, df.type, false, underMut);
            if (nested) return { hit: `${sf.name}.${nested}` };
            if (
              underMut &&
              !df.readonly &&
              !sameStrictType(sf.type, df.type) &&
              isOwnedStructReadonlyCompat(sf.type, df.type, false)
            ) {
              return { hit: sf.name };
            }
          }
        }
        return "stop";
      }
      return "recurse";
    },
    {},
  );
}

export function isAssignableStrictType(src: StrictType, dst: StrictType, isArg = false): boolean {
  if (src.k === "error" || dst.k === "error" || sameStrictType(src, dst)) return true;
  if (src.k === "never") return true;

  if (src.k === "ptr" && dst.k === "ptr" && !src.isConst && dst.isConst) {
    return sameStrictType(src.inner, dst.inner);
  }

  if (src.k === "record" && !src.ownedStruct && dst.k === "cstruct") {
    if (src.fields.length !== dst.fields.length) return false;
    return dst.fields.every((df) => {
      const sf = src.fields.find((f) => f.name === df.name);
      return sf !== undefined && isAssignableStrictType(sf.type, df.type, false);
    });
  }

  if (src.k === "record" && dst.k === "record" && src.ownedStruct && dst.ownedStruct) {
    return isOwnedStructReadonlyCompat(src, dst, false);
  }

  if (dst.k === "option") {
    if (src.k === "undefined") return true;
    if (src.k === "option") {
      return isAssignableStrictType(src.inner, dst.inner, false);
    }
    return isAssignableStrictType(src, dst.inner, false);
  }

  if (dst.k === "result") {
    if (src.k === "result") {
      return (
        isAssignableStrictType(src.ok, dst.ok, false) &&
        isAssignableStrictType(src.err, dst.err, false)
      );
    }
    const br = isResultBranchRecord(src);
    if (br === "ok" && src.k === "record") {
      const vf = src.fields.find((f) => f.name === "value");
      if (vf) return isAssignableStrictType(vf.type, dst.ok, false);
    } else if (br === "err" && src.k === "record") {
      const ef = src.fields.find((f) => f.name === "error");
      if (ef) return isAssignableStrictType(ef.type, dst.err, false);
    }
  }

  if (dst.k === "strLitUnion") {
    if (src.k === "strLit") return dst.values.includes(src.value);
    if (src.k === "strLitUnion") return src.values.every((v) => dst.values.includes(v));
  }

  if (dst.k === "taggedUnion") {
    if (src.k === "record" && !src.ownedStruct) {
      const kindField = src.fields.find((f) => f.name === dst.discriminant);
      if (kindField?.type.k === "strLit") {
        const tagVal = kindField.type.value;
        const variant = dst.variants.find((v) => v.tag === tagVal);
        if (variant && variant.fields.length === src.fields.length) {
          return variant.fields.every((vf, i) => {
            const sf = src.fields[i]!;
            return sf.name === vf.name && isAssignableStrictType(sf.type, vf.type, false);
          });
        }
      }
      return false;
    }
    if (src.k === "taggedUnion") {
      if (src.discriminant !== dst.discriminant) return false;
      return src.variants.every((sv) => {
        const dv = dst.variants.find((v) => v.tag === sv.tag);
        return (
          dv !== undefined &&
          dv.fields.length === sv.fields.length &&
          dv.fields.every((df, i) => {
            const sf = sv.fields[i]!;
            return sf.name === df.name && isAssignableStrictType(sf.type, df.type, false);
          })
        );
      });
    }
  }

  if (isArg) {
    if (dst.k === "ref") {
      if (src.k === "ref" || src.k === "mut") {
        return isAssignableStrictType(src.inner, dst.inner, true);
      }
      return isAssignableStrictType(src, dst.inner, true);
    }
    if (dst.k === "mut") {
      const srcInner = src.k === "mut" ? src.inner : src.k === "ref" ? undefined : src;
      // Note: Ref<T> -> Mut<T> is disallowed (Task 2A-2 emits dedicated E3006; here accept only non-Ref or let ownership check it).
      if (!srcInner) return false;
      if (srcInner.k === "record" && dst.inner.k === "record" && srcInner.ownedStruct && dst.inner.ownedStruct) {
        return isOwnedStructReadonlyCompat(srcInner, dst.inner, true);
      }
      return isAssignableStrictType(srcInner, dst.inner, true);
    }
    if (dst.k === "slice" && src.k === "vec") {
      return sameStrictType(src.elem, dst.elem);
    }
  }

  return false;
}

/**
 * True iff `src` and `dst` are incompatible due to an `OwnedStruct` layout/ownership distinction
 * (width subtyping or `OwnedStruct` vs plain record, directly or inside `Ref`/`Mut`/`Option`/`Result`/`taggedUnion`/records),
 * excluding pure `readonly`-stripping caught by `findOwnedStructReadonlyViolation`.
 */
export function hasOwnedStructAssignMismatch(
  src: StrictType,
  dst: StrictType,
  isArg = false,
): boolean {
  const underMut = isArg && dst.k === "mut";
  let isTop = true;
  return (
    findStrictTypePair<true>(
      src,
      dst,
      (s, d) => {
        const curIsArg = isTop && isArg;
        const curUnderMut = isTop && underMut;
        isTop = false;
        if (s.k === "record" && d.k === "record") {
          if (s.ownedStruct !== d.ownedStruct) return { hit: true };
          if (s.ownedStruct && d.ownedStruct) {
            return !isOwnedStructReadonlyCompat(s, d, curUnderMut) ? { hit: true } : "stop";
          }
        }
        const isContPair =
          (s.k === "vec" && (d.k === "vec" || d.k === "slice")) ||
          (s.k === "slice" && d.k === "slice") ||
          (s.k === "pool" && d.k === "pool") ||
          (s.k === "handle" && d.k === "handle") ||
          (s.k === "arenaBuf" && d.k === "arenaBuf") ||
          (s.k === "ringTx" && d.k === "ringTx") ||
          (s.k === "ringRx" && d.k === "ringRx") ||
          (s.k === "ptr" && d.k === "ptr") ||
          (s.k === "chandle" && d.k === "chandle") ||
          (s.k === "resource" && d.k === "resource");
        if (isContPair && !isAssignableStrictType(s, d, curIsArg)) {
          return { hit: true };
        }
        return "recurse";
      },
      { unwrapBorrow: true, includeContainers: true },
    ) === true
  );
}

/** True if a mismatch between `src` and `dst` is specifically a numeric width/signedness mismatch (E2003), including nested compound types. */
export function isNumericMismatch(src: StrictType, dst: StrictType): boolean {
  return (
    findStrictTypePair<true>(
      src,
      dst,
      (s, d) =>
        s.k === "num" && d.k === "num" ? (s.name !== d.name ? { hit: true } : "stop") : "recurse",
      {
        unwrapBorrow: true,
        unwrapLeftOption: true,
        unwrapLeftResult: true,
        unwrapLeftTaggedUnion: true,
        includeContainers: true,
        includeFn: true,
        includeCStruct: true,
      },
    ) === true
  );
}

export const I64_MAX = NUM_META.i64.max!;

export const INT_RANGES: Readonly<Record<string, readonly [bigint, bigint]>> = Object.fromEntries(
  NUM_TYPES.flatMap((k) => {
    const m = NUM_META[k];
    return m.kind === "int" ? [[k, [m.min!, m.max!] as const]] : [];
  }),
);

/** Validates a numeric or bigint literal against `target`. Returns an error description if out of range (E2008), else undefined. */
export function checkNumericLiteralRange(
  target: NumType,
  rawText: string,
  negated: boolean,
  isBigInt: boolean,
): string | undefined {
  const cleaned = rawText.replaceAll("_", "");
  if (isBigInt) {
    if (!isBigIntNum(target)) {
      return `bigint literal '${negated ? "-" : ""}${rawText}' is not valid for '${target}'`;
    }
    const body = cleaned.endsWith("n") ? cleaned.slice(0, -1) : cleaned;
    let val: bigint;
    try {
      val = BigInt(body);
    } catch {
      return `invalid bigint literal '${rawText}'`;
    }
    if (negated) val = -val;
    const [min, max] = INT_RANGES[target]!;
    if (val < min || val > max) {
      return `literal ${val}n is out of range for '${target}' (${min}n..${max}n)`;
    }
    return undefined;
  }

  const numVal = Number(cleaned) * (negated ? -1 : 1);
  if (!Number.isFinite(numVal)) {
    return `literal '${negated ? "-" : ""}${rawText}' overflows '${target}'`;
  }
  if (target === "f64") return undefined;
  if (target === "f32") {
    if (!Number.isFinite(Math.fround(numVal))) {
      return `literal '${negated ? "-" : ""}${rawText}' overflows 'f32'`;
    }
    return undefined;
  }
  if (isBigIntNum(target)) {
    return `number literal '${negated ? "-" : ""}${rawText}' cannot be used for '${target}'; use a bigint literal (e.g. '${negated ? "-" : ""}${rawText}n')`;
  }
  if (!Number.isInteger(numVal)) {
    return `non-integer literal '${negated ? "-" : ""}${rawText}' cannot be used for integer type '${target}'`;
  }
  const big = BigInt(numVal);
  const [min, max] = INT_RANGES[target]!;
  if (big < min || big > max) {
    return `literal ${numVal} is out of range for '${target}' (${min}..${max})`;
  }
  return undefined;
}

const cLayoutKeyCache = new WeakMap<StrictType, string>();

/**
 * Canonical C/Wasm ABI layout key.
 * Ignores `readonly` flags on record/taggedUnion fields (identical memory layout in C, allowing
 * `OwnedStruct<{ x: i32 }>` pass-through to `OwnedStruct<{ readonly x: i32 }>`).
 */
export function cLayoutKey(t: StrictType): string {
  const hit = cLayoutKeyCache.get(t);
  if (hit !== undefined) return hit;
  const res = computeCLayoutKey(t);
  cLayoutKeyCache.set(t, res);
  return res;
}

export type ContainerUsizeProp = "length" | "capacity" | "used" | "remaining";

/** Returns the valid `usize` scalar container property for `k`, or `undefined`. */
export function getContainerUsizeProp(k: StrictType["k"], prop: string): ContainerUsizeProp | undefined {
  if (prop === "length" && (k === "vec" || k === "slice" || k === "arenaBuf" || k === "pool")) return "length";
  if (prop === "capacity" && (k === "vec" || k === "pool" || k === "arena" || k === "ringTx" || k === "ringRx")) {
    return "capacity";
  }
  if (k === "arena" && (prop === "used" || prop === "remaining")) return prop;
  return undefined;
}

function computeCLayoutKey(t: StrictType): string {
  switch (t.k) {
    case "error":
    case "void":
    case "never":
    case "alloc":
    case "ffi":
    case "undefined":
    case "strLit":
      return "unit";
    case "ctype":
      return `CType<${JSON.stringify(t.name)}>`;
    case "cstruct":
      return `CStruct<${JSON.stringify(t.spec)}:${t.name}>`;
    case "fn":
      return `Fn<(${t.params.map(cLayoutKey).join(",")})=>${cLayoutKey(t.ret)}>`;
    case "ptr":
      return `${t.isConst ? "ConstPtr" : "Ptr"}<${cLayoutKey(t.inner)}>`;
    case "chandle":
      return `CHandle<${cLayoutKey(t.inner)}>`;
    case "resource":
      return `Resource<${cLayoutKey(t.inner)}>`;
    case "bool":
      return "bool";
    case "num":
      return t.name === "usize" ? "u32" : t.name;
    case "strLitUnion":
      return "u32";
    case "arena":
      return "Arena";
    case "arenaMark":
      return "ArenaMark";
    case "arenaBuf":
      return "ArenaBuf";
    case "vec":
      return `Vec<${cLayoutKey(t.elem)}>`;
    case "slice":
      return `Slice<${cLayoutKey(t.elem)}>`;
    case "pool":
      return `Pool<${cLayoutKey(t.elem)}>`;
    case "handle":
      return `Handle<${cLayoutKey(t.elem)}>`;
    case "ringTx":
      return `RingTx<${cLayoutKey(t.elem)}>`;
    case "ringRx":
      return `RingRx<${cLayoutKey(t.elem)}>`;
    case "record": {
      const body = t.fields.map((f) => `${JSON.stringify(f.name)}:${cLayoutKey(f.type)}`).join(",");
      return t.ownedStruct ? `OwnedStruct<{${body}}>` : `Rec<{${body}}>`;
    }
    case "option":
      return `Opt<${cLayoutKey(t.inner)}>`;
    case "result":
      return `Res<${cLayoutKey(t.ok)},${cLayoutKey(t.err)}>`;
    case "taggedUnion":
      return `TU<${JSON.stringify(t.discriminant)}:${t.variants
        .map(
          (v) =>
            `${JSON.stringify(v.tag)}:{${v.fields.map((f) => `${JSON.stringify(f.name)}:${cLayoutKey(f.type)}`).join(",")}}`,
        )
        .join("|")}>`;
    case "ref":
      return `Ref<${cLayoutKey(t.inner)}>`;
    case "mut":
      return `Mut<${cLayoutKey(t.inner)}>`;
    case "tparam":
      throw new Error(`emit-c: unexpected unresolved type parameter '${t.name}'`);
  }
}
