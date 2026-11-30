// Type analysis predicates, capability inspection, external-any, strict/rt determinism, and contract/ambient helpers.
// Imports tsgo types/enums exclusively via ts-host.ts.
import { CORE_PRIMITIVE_NAMES, isTopLevelCoreExport, unwrapParens } from "./ast-utils.ts";
import {
  ElementFlags,
  NodeBuilderFlags,
  NodeFlags,
  ObjectFlags,
  SignatureKind,
  SymbolFlags,
  SyntaxKind,
  TypeFlags,
  getOwnerSymbol,
  isErrorType,
  type Node,
  type Signature,
  type SourceFile,
  type TsProjectHost,
  type TsSymbol,
  type Type,
  type ts as ast,
} from "./ts-host.ts";

export type TriadCorePrimitive = "requires" | "ensures" | "invariant" | "test" | "panic";

export const STRICT_PRIMITIVE_OR_NEVER_FLAGS =
  TypeFlags.StringLike |
  TypeFlags.NumberLike |
  TypeFlags.BooleanLike |
  TypeFlags.BigIntLike |
  TypeFlags.ESSymbolLike |
  TypeFlags.Void |
  TypeFlags.Undefined |
  TypeFlags.Null |
  TypeFlags.Never;

export const PRIMITIVE_OR_BOTTOM_FLAGS =
  STRICT_PRIMITIVE_OR_NEVER_FLAGS | TypeFlags.Any | TypeFlags.Unknown;

export const GENERATOR_TYPE_NAMES = new Set(["Generator", "AsyncGenerator"]);

// Default-lib iterator/iterable/generator interfaces whose trailing TReturn/TNext type arguments default to `any`.
export const ITERATOR_DEFAULT_ANY_LIB_NAMES = new Set([
  "Generator", "AsyncGenerator", "Iterable", "Iterator", "IterableIterator",
  "AsyncIterable", "AsyncIterator", "AsyncIterableIterator",
]);

export const COVARIANT_ITERABLE_LIB_NAMES = new Set([
  "ReadonlySet", "Set", "ArrayLike", "Iterable", "Iterator", "IterableIterator",
  "AsyncIterable", "AsyncIterator", "AsyncIterableIterator", "Generator", "AsyncGenerator",
]);

export const ASYNC_ITERABLE_LIB_NAMES = new Set([
  "AsyncIterable", "AsyncIterator", "AsyncIterableIterator", "AsyncGenerator",
]);

interface ObjectChildTraversalOptions {
  readonly includeBaseTypes?: boolean;
  readonly includeMapped?: boolean;
  readonly includeSignatures?: "none" | "return-only" | "full" | "full-with-predicate";
  readonly defaultLibTypeRefMode?: "args-only" | "args-gen-first";
  readonly skipProperty?: (prop: TsSymbol) => boolean;
  readonly visitPropertyType?: (propType: Type, prop: TsSymbol) => boolean;
}

const DEFAULT_LIB_MAPPED_UTILITY_NAMES = new Set([
  "Readonly", "Partial", "Required", "Pick", "Omit", "Record",
]);

/** `@triad/core` generic data/FFI interfaces whose structural children are solely their type arguments (prevents polymorphic self-recursion through methods like `ConstPtr<T>.cast<U>()`). */
const CORE_GENERIC_VALUE_TYPES = new Set([
  "Vec",
  "Slice",
  "Pool",
  "Handle",
  "ArenaBuf",
  "Ptr",
  "ConstPtr",
  "CHandle",
  "Resource",
  "CType",
  "RingTx",
  "RingRx",
  "Port",
]);

export function isWrapperType(type: Type): boolean {
  return (
    type.isTypeParameter() ||
    type.isIndexedAccessType() ||
    type.isConditionalType() ||
    type.isSubstitutionType()
  );
}

const ARRAY_MUTATORS = new Set(["push", "pop", "shift", "unshift", "splice", "reverse", "sort", "fill", "copyWithin"]);
const MAP_MUTATORS = new Set(["set", "delete", "clear"]);
const SET_MUTATORS = new Set(["add", "delete", "clear"]);
const TYPED_ARRAY_MUTATORS = new Set(["set", "fill", "copyWithin", "reverse", "sort"]);
const TYPED_ARRAY_NAMES = new Set([
  "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array",
  "Int32Array", "Uint32Array", "Float16Array", "Float32Array", "Float64Array",
  "BigInt64Array", "BigUint64Array",
]);
const OBJECT_MUTATORS = new Set(["assign", "defineProperty", "defineProperties", "setPrototypeOf", "freeze", "seal", "preventExtensions"]);
const REFLECT_MUTATORS = new Set(["set", "deleteProperty", "defineProperty", "setPrototypeOf", "preventExtensions"]);
const DATAVIEW_MUTATORS = new Set([
  "setInt8", "setUint8", "setInt16", "setUint16", "setInt32", "setUint32",
  "setFloat16", "setFloat32", "setFloat64", "setBigInt64", "setBigUint64",
]);
const ARRAY_BUFFER_MUTATORS = new Set(["resize", "transfer", "transferToFixedLength"]);
const SHARED_ARRAY_BUFFER_MUTATORS = new Set(["grow"]);

/** Mutating methods on @triad/core native containers (single extensible table for contract purity). */
const CORE_CONTAINER_MUTATORS = new Map<string, ReadonlySet<string>>([
  ["Slice", new Set(["set", "fill", "copyFrom", "copyFromBytes"])],
  ["Vec", new Set(["set", "fill", "copyFrom", "copyFromBytes", "push", "tryPush", "reserve", "pop", "swapRemove", "extendFromSlice", "extendFromBytes", "clear", "dispose"])],
  ["Pool", new Set(["set", "remove", "clear", "insert", "dispose"])],
  ["Arena", new Set(["alloc", "mark", "rewind", "reset", "dispose"])],
  ["Ptr", new Set(["write", "unbox"])],
  ["CHandle", new Set(["dispose"])],
  ["Resource", new Set(["take"])],
  ["RingTx", new Set(["push", "dispose"])],
  ["RingRx", new Set(["pop", "dispose"])],
  ["Port", new Set(["send", "close", "dispose"])],
]);

export const DIRECT_OWNED_CORE_NAMES = new Set([
  "Vec",
  "Pool",
  "Arena",
  "RingTx",
  "RingRx",
  "CHandle",
  "RtAudioBox",
]);

export const REF_MUTATING_METHODS = new Set([
  "set",
  "fill",
  "copyFrom",
  "copyFromBytes",
  "push",
  "tryPush",
  "reserve",
  "pop",
  "swapRemove",
  "extendFromSlice",
  "extendFromBytes",
  "clear",
  "insert",
  "remove",
  "alloc",
  "mark",
  "rewind",
  "reset",
  "dispose",
  "render",
]);

const NON_DETERMINISTIC_CORE_TYPE_NAMES = new Set([
  "CHandle",
  "Ptr",
  "ConstPtr",
  "CType",
  "CStruct",
  "RingTx",
  "RingRx",
  "Port",
]);

const NON_DETERMINISTIC_CORE_MARKERS = [
  "__triadCHandle",
  "__triadConstPtr",
  "__triadPtr",
  "__triadCType",
  "__triadCStruct",
  "__triadRingTx",
  "__triadRingRx",
  "__triadPort",
] as const;

const TYPE_ONLY_DECL_KINDS = new Set<SyntaxKind>([
  SyntaxKind.InterfaceDeclaration, SyntaxKind.TypeAliasDeclaration, SyntaxKind.TypeParameter,
]);

const SAME_PRIMITIVE_MASKS = [
  TypeFlags.StringLike, TypeFlags.NumberLike, TypeFlags.BooleanLike,
  TypeFlags.BigIntLike, TypeFlags.ESSymbolLike,
] as const;

function createTypeAnalyzer(host: TsProjectHost) {
  const {
    checker,
    emitter,
    isFromDefaultLibrary,
    isPureDefaultLibrarySymbol,
    hasDefaultLibraryDeclaration,
    isTriadCorePath,
    isAnyType,
    getTupleTarget,
    getNonNullableType,
    getDeclaredSymbolType: safeGetTypeOfSymbol,
    getTypeArguments: safeGetTypeArguments,
    getTypeAtLocation: safeGetTypeAtLocation,
    getTypeFromTypeNode: safeGetTypeFromTypeNode,
    isAssignableTo: safeIsAssignableTo,
    makeCachedTypePredicate,
    resolveAliased,
  } = host;

  const getBaseTypesOf = (type: Type): readonly Type[] => {
    if (type.isClassOrInterface()) return checker.getBaseTypes(type);
    if (type.isTypeReference()) {
      const target = type.getTarget();
      if (target.isClassOrInterface()) return checker.getBaseTypes(target);
    }
    return [];
  };

  const getMappedDeclValueType = (type: Type): Type | undefined => {
    for (const decl of type.getSymbol()?.declarations ?? []) {
      const resolved = decl.resolve();
      if (resolved?.kind === SyntaxKind.MappedType) {
        const valNode = (resolved as ast.MappedTypeNode).type;
        if (valNode) {
          const vt = safeGetTypeFromTypeNode(valNode);
          if (vt) return vt;
        }
      }
    }
    return undefined;
  };

  const someSignatureType = (
    sig: Signature,
    mode: "return-only" | "full" | "full-with-predicate",
    visit: (t: Type) => boolean,
  ): boolean => {
    const ret = checker.getReturnTypeOfSignature(sig);
    if (ret && visit(ret)) return true;
    if (mode === "return-only") return false;
    if (mode === "full-with-predicate") {
      const pred = checker.getTypePredicateOfSignature(sig);
      if (pred?.type && visit(pred.type)) return true;
    }
    const thisParam = sig.getThisParameter();
    if (thisParam) {
      const tt = safeGetTypeOfSymbol(thisParam);
      if (tt && visit(tt)) return true;
    }
    for (let i = 0; i < sig.parameters.length; i++) {
      const pt = checker.getParameterType(sig, i);
      if (pt && visit(pt)) return true;
    }
    if (sig.hasRestParameter) {
      const rest = checker.getRestTypeOfSignature(sig);
      if (rest && visit(rest)) return true;
      const params = sig.getParameters();
      const lastParam = params[params.length - 1];
      const restParamType = lastParam ? safeGetTypeOfSymbol(lastParam) : undefined;
      const visitRestTuple = (t: Type): boolean => {
        if (getTupleTarget(t) !== undefined) {
          return getIterableElementTypes(t, 0, true).some(visit);
        }
        if (t.isUnionType()) return (t.getTypes() ?? []).some(visitRestTuple);
        return false;
      };
      if (restParamType && visitRestTuple(restParamType)) return true;
    }
    return false;
  };


  const someObjectChildType = (
    type: Type,
    opts: ObjectChildTraversalOptions,
    visit: (t: Type) => boolean,
  ): boolean => {
    const includeBase = opts.includeBaseTypes ?? true;
    const ownerSym = getOwnerSymbol(type);
    if (type.isTypeReference()) {
      const typeArgs = safeGetTypeArguments(type);
      if (
        ownerSym &&
        CORE_GENERIC_VALUE_TYPES.has(ownerSym.name) &&
        ownerSym.declarations.some((d) => isTriadCorePath(d.path))
      ) {
        return typeArgs.some((a) => a !== undefined && visit(a));
      }
      if (ownerSym && isPureDefaultLibrarySymbol(ownerSym)) {
        if (
          opts.defaultLibTypeRefMode === "args-gen-first" &&
          ITERATOR_DEFAULT_ANY_LIB_NAMES.has(ownerSym.name)
        ) {
          return typeArgs[0] !== undefined && visit(typeArgs[0]);
        }
        return typeArgs.some((a) => a !== undefined && visit(a));
      }
      if (typeArgs.some((a) => a !== undefined && visit(a))) return true;
    } else if (type.isClassOrInterface() && isPureDefaultLibrarySymbol(type.getSymbol())) {
      // shortcut: built-in default-lib interfaces (including PropertyDescriptor) are not traversed member-by-member for external any.
      return false;
    }
    if (includeBase && getBaseTypesOf(type).some(visit)) return true;
    const props = checker.getPropertiesOfType(type);
    const idxs = checker.getIndexInfosOfType(type);
    if (
      opts.includeMapped !== false &&
      type.isObjectType() &&
      (type.objectFlags & ObjectFlags.Mapped) !== 0 &&
      props.length === 0 &&
      idxs.length === 0
    ) {
      const aliasSym = type.getAliasSymbol();
      const aliasArgs = type.getAliasTypeArguments();
      if (
        aliasSym &&
        isPureDefaultLibrarySymbol(aliasSym) &&
        DEFAULT_LIB_MAPPED_UTILITY_NAMES.has(aliasSym.name)
      ) {
        // Concrete empty Pick/Omit (e.g. `Omit<OnlyLog, "log">`) stripped all properties; only inspect uninstantiated generic Pick/Omit.
        const isConcreteEmptyPickOmit =
          (aliasSym.name === "Pick" || aliasSym.name === "Omit") &&
          aliasArgs.every((a) => !isWrapperType(a));
        if (!isConcreteEmptyPickOmit) {
          const inner = aliasSym.name === "Record" ? aliasArgs[1] : aliasArgs[0];
          if (inner && visit(inner)) return true;
        }
      } else {
        if (aliasArgs.some((a) => visit(a))) return true;
        const mappedVal = getMappedDeclValueType(type);
        if (mappedVal && visit(mappedVal)) return true;
      }
    }
    const isNamedClassOrIface =
      type.isClassOrInterface() ||
      (type.isTypeReference() && type.getTarget().isClassOrInterface());
    for (const prop of props) {
      if (opts.skipProperty?.(prop)) continue;
      if (isNamedClassOrIface) {
        const parent = prop.getParent();
        if (parent && parent !== ownerSym && isPureDefaultLibrarySymbol(parent)) continue;
      }
      const pt = safeGetTypeOfSymbol(prop);
      if (pt && (opts.visitPropertyType ? opts.visitPropertyType(pt, prop) : visit(pt))) return true;
    }
    for (const idx of idxs) {
      if (visit(idx.valueType)) return true;
    }
    const sigMode = opts.includeSignatures ?? "full";
    if (sigMode !== "none") {
      for (const kind of [SignatureKind.Call, SignatureKind.Construct]) {
        for (const sig of checker.getSignaturesOfType(type, kind)) {
          if (someSignatureType(sig, sigMode, visit)) return true;
        }
      }
    }
    return false;
  };


  const containsDataReachableType = (
    root: Type,
    matchLeaf: (t: Type) => boolean,
    opts: {
      readonly walkTypeParamBase: boolean;
      readonly walkResultAliasArgs: boolean;
      readonly walkDefaultLibNonRef: boolean;
      readonly walkOwnIndexInfos: boolean;
    },
  ): boolean => {
    const seen = new Set<number>();
    const visit = (type: Type): boolean => {
      if (seen.has(type.id)) return false;
      seen.add(type.id);
      if (matchLeaf(type)) return true;
      if (type.isUnionType() || type.isIntersectionType()) {
        return (type.getTypes() ?? []).some(visit);
      }
      if (opts.walkTypeParamBase && (type.flags & TypeFlags.TypeParameter) !== 0) {
        const base = checker.getBaseConstraintOfType(type);
        return base !== undefined && visit(base);
      }
      if ((type.flags & TypeFlags.Object) === 0) return false;
      const ownerSym = getOwnerSymbol(type);
      if (ownerSym && isTopLevelCoreExport(host, ownerSym)) {
        // Vec extends Slice but is Owned, not a bare Slice borrow; @triad/core wrappers are opaque unless Result.
        return false;
      }
      if (opts.walkResultAliasArgs) {
        const aliasSym = type.getAliasSymbol();
        if (aliasSym && aliasSym.name === "Result" && isTopLevelCoreExport(host, aliasSym)) {
          return type.getAliasTypeArguments().some(visit);
        }
      }
      if (checker.isTupleType(type) || checker.isArrayType(type)) {
        return type.isTypeReference()
          ? safeGetTypeArguments(type).some((a) => a !== undefined && visit(a))
          : false;
      }
      if (ownerSym && isPureDefaultLibrarySymbol(ownerSym)) {
        if (type.isTypeReference()) {
          return safeGetTypeArguments(type).some((a) => a !== undefined && visit(a));
        }
        if (opts.walkDefaultLibNonRef) {
          const aliasArgs = type.getAliasTypeArguments();
          if (aliasArgs.length > 0 && aliasArgs.some(visit)) return true;
          return checker.getIndexInfosOfType(type).some((idx) => visit(idx.valueType));
        }
        return false;
      }
      if (
        checker.getSignaturesOfType(type, SignatureKind.Call).length > 0 ||
        checker.getSignaturesOfType(type, SignatureKind.Construct).length > 0
      ) {
        return false;
      }
      for (const prop of checker.getPropertiesOfType(type)) {
        const pt = safeGetTypeOfSymbol(prop);
        if (pt && visit(pt)) return true;
      }
      if (opts.walkOwnIndexInfos) {
        for (const idx of checker.getIndexInfosOfType(type)) {
          if (visit(idx.valueType)) return true;
        }
      }
      return false;
    };
    return visit(root);
  };

  const isOwnedStructOrUnionType = (type: Type): boolean => {
    if (type.isUnionType()) {
      return (type.getTypes() ?? []).some(isOwnedStructOrUnionType);
    }
    return isOwnedStructType(type);
  };

  const isDirectOwnedType = (type: Type): boolean => {
    const ownerSym = getOwnerSymbol(type);
    if (ownerSym && DIRECT_OWNED_CORE_NAMES.has(ownerSym.name) && isTopLevelCoreExport(host, ownerSym)) {
      return true;
    }
    return isOwnedStructType(type);
  };

  const isResourceType = (type: Type): boolean => {
    if (type.isUnionType()) {
      return (type.getTypes() ?? []).some(isResourceType);
    }
    const ownerSym = getOwnerSymbol(type);
    return ownerSym !== undefined && ownerSym.name === "Resource" && isTopLevelCoreExport(host, ownerSym);
  };

  const isDirectSliceType = (type: Type): boolean => {
    const ownerSym = getOwnerSymbol(type);
    return ownerSym !== undefined && ownerSym.name === "Slice" && isTopLevelCoreExport(host, ownerSym);
  };

  /** True iff `type` is valid inside `Ref<T>`/`Mut<T>`: Slice, Vec, Pool, Arena, RingTx, RingRx, CHandle, RtAudioBox, or OwnedStruct. */
  const isBorrowableManagedType = (type: Type): boolean => {
    if (isErrorType(type)) return true;
    if (type.isUnionType()) return false;
    return isDirectOwnedType(type) || isDirectSliceType(type);
  };

  /** Cached per-host predicate: true iff `type` is an owned strict/rt native type or `Result` containing one. */
  const isManagedOwnedType = makeCachedTypePredicate((root, seen, cache) => {
    const check = (t: Type): boolean => {
      const hit = cache.get(t.id);
      if (hit !== undefined) return hit;
      if (seen.has(t.id)) return false;
      seen.add(t.id);
      if ((t.flags & (TypeFlags.Object | TypeFlags.UnionOrIntersection)) === 0) return false;
      if (isDirectOwnedType(t)) return true;
      if (t.isUnionType() || t.isIntersectionType()) {
        return (t.getTypes() ?? []).some(check);
      }
      // Check Result<Owned, E> alias or narrowed `{ kind: "ok"; value: Owned }` / `{ kind: "err"; error: Owned }`.
      const aliasSym = t.getAliasSymbol();
      if (aliasSym && aliasSym.name === "Result" && isTopLevelCoreExport(host, aliasSym)) {
        return t.getAliasTypeArguments().some(check);
      }
      if ((t.flags & TypeFlags.Object) !== 0) {
        const kindProp = checker.getPropertyOfType(t, "kind");
        if (kindProp) {
          const kindTy = safeGetTypeOfSymbol(kindProp);
          if (kindTy?.isStringLiteralType() && (kindTy.value === "ok" || kindTy.value === "err")) {
            const payloadName = kindTy.value === "ok" ? "value" : "error";
            const payloadProp = checker.getPropertyOfType(t, payloadName);
            if (payloadProp) {
              const payloadTy = safeGetTypeOfSymbol(payloadProp);
              if (payloadTy && check(payloadTy)) return true;
            }
          }
        }
      }
      return false;
    };
    return check(root);
  });

  const containsBareSliceType = (type: Type): boolean =>
    containsDataReachableType(type, isDirectSliceType, {
      walkTypeParamBase: true,
      walkResultAliasArgs: true,
      walkDefaultLibNonRef: true,
      walkOwnIndexInfos: true,
    });

  const containsManagedOwnedPayload = (type: Type): boolean =>
    containsDataReachableType(type, isManagedOwnedType, {
      walkTypeParamBase: false,
      walkResultAliasArgs: false,
      walkDefaultLibNonRef: false,
      walkOwnIndexInfos: false,
    });

  const isClassMethodOrSetterSymbol = (sym: TsSymbol): boolean =>
    sym.declarations.length > 0 &&
    sym.declarations.every(
      (d) => d.kind === SyntaxKind.MethodDeclaration || d.kind === SyntaxKind.SetAccessor,
    );

  const isBaseCapabilityMarkerType = (type: Type): boolean => {
    if (type.getAliasSymbol()) return false;
    const sym = getOwnerSymbol(type);
    return sym?.name === "Capability" && sym.declarations.some((d) => isTriadCorePath(d.path));
  };

  const getClassImplementsTypes = (sym: TsSymbol | undefined): readonly Type[] => {
    if (!sym || (sym.flags & SymbolFlags.Class) === 0) return [];
    const out: Type[] = [];
    for (const decl of sym.declarations) {
      if (decl.kind !== SyntaxKind.ClassDeclaration && decl.kind !== SyntaxKind.ClassExpression) {
        continue;
      }
      const resolved = decl.resolve() as ast.ClassLikeDeclaration | undefined;
      for (const hc of resolved?.heritageClauses ?? []) {
        if (hc.token !== SyntaxKind.ImplementsKeyword) continue;
        for (const expr of hc.types) {
          const ht = safeGetTypeAtLocation(expr);
          if (ht) out.push(ht);
        }
      }
    }
    return out;
  };

  const MAX_TYPE_WALK_DEPTH = 48;

  const containsDirectAny = makeCachedTypePredicate((root, seen, cache) => {
    const visit = (type: Type, depth = 0): boolean => {
      if (depth > MAX_TYPE_WALK_DEPTH) return false;
      const hit = cache.get(type.id);
      if (hit !== undefined) return hit;
      if (seen.has(type.id)) return false;
      seen.add(type.id);
      const next = (t: Type) => visit(t, depth + 1);
      if (isAnyType(type)) return true;
      if (isWrapperType(type)) {
        const base = checker.getBaseConstraintOfType(type);
        return base ? next(base) : false;
      }
      if (type.isUnionType() || type.isIntersectionType()) {
        return (type.getTypes() ?? []).some(next);
      }
      if (getTupleTarget(type) && type.isTypeReference()) {
        return safeGetTypeArguments(type).some((a) => a !== undefined && next(a));
      }
      if (type.isTypeReference()) {
        const targetSym = getOwnerSymbol(type);
        const args = safeGetTypeArguments(type);
        if (targetSym && isPureDefaultLibrarySymbol(targetSym)) {
          if (ITERATOR_DEFAULT_ANY_LIB_NAMES.has(targetSym.name)) {
            return args[0] !== undefined && next(args[0]);
          }
          return args.some((a) => a !== undefined && next(a));
        }
        if (args.some((a) => a !== undefined && next(a))) return true;
      }
      if (type.isObjectType()) {
        if (type.getAliasTypeArguments().some(next)) return true;
        if ((type.objectFlags & ObjectFlags.Mapped) !== 0) {
          const aliasSym = type.getAliasSymbol();
          if (!aliasSym || !isPureDefaultLibrarySymbol(aliasSym)) {
            for (const prop of checker.getPropertiesOfType(type)) {
              const pt = safeGetTypeOfSymbol(prop);
              if (pt && next(pt)) return true;
            }
            for (const idx of checker.getIndexInfosOfType(type)) {
              if (next(idx.valueType)) return true;
            }
          }
        }
        const sym = getOwnerSymbol(type);
        if (!sym || !isPureDefaultLibrarySymbol(sym)) {
          for (const kind of [SignatureKind.Call, SignatureKind.Construct]) {
            for (const sig of checker.getSignaturesOfType(type, kind)) {
              if (someSignatureType(sig, "full", next)) return true;
            }
          }
        }
      }
      return false;
    };
    return visit(root);
  });

  const containsAnyValue = makeCachedTypePredicate((root, seen, cache) => {
    const visit = (type: Type, depth = 0): boolean => {
      if (depth > MAX_TYPE_WALK_DEPTH) return false;
      const hit = cache.get(type.id);
      if (hit !== undefined) return hit;
      if (seen.has(type.id)) return false;
      seen.add(type.id);
      const next = (t: Type) => visit(t, depth + 1);
      if (isAnyType(type)) return true;
      if (isWrapperType(type)) {
        const base = checker.getBaseConstraintOfType(type);
        return base ? next(base) : false;
      }
      if (type.isUnionType() || type.isIntersectionType()) {
        return (type.getTypes() ?? []).some(next);
      }
      if (getTupleTarget(type) && type.isTypeReference()) {
        return safeGetTypeArguments(type).some((a) => a !== undefined && next(a));
      }
      if ((type.flags & TypeFlags.Object) !== 0) {
        return someObjectChildType(
          type,
          {
            includeMapped: false,
            includeSignatures: "return-only",
            defaultLibTypeRefMode: "args-gen-first",
          },
          next,
        );
      }
      return false;
    };
    return visit(root);
  });

  const makeCapabilityPredicate = (heldOnly: boolean) =>
    makeCachedTypePredicate((root, seen, cache) => {
      const visit = (type: Type, depth = 0): boolean => {
        if (depth > MAX_TYPE_WALK_DEPTH) return false;
        const hit = cache.get(type.id);
        if (hit !== undefined) return hit;
        if (seen.has(type.id)) return false;
        seen.add(type.id);
        const next = (t: Type) => visit(t, depth + 1);
        if (type.isUnionType() || type.isIntersectionType()) {
          return (type.getTypes() ?? []).some(next);
        }
        if (isWrapperType(type)) {
          const base = checker.getBaseConstraintOfType(type);
          if (base) return next(base);
          if (type.isConditionalType()) {
            return next(type.getTrueType()) || next(type.getFalseType());
          }
          return false;
        }
        if ((type.flags & TypeFlags.Object) !== 0) {
          if (checker.getPropertyOfType(type, "__triadCapability") !== undefined) return true;
          return someObjectChildType(
            type,
            heldOnly
              ? { includeSignatures: "none", skipProperty: isClassMethodOrSetterSymbol }
              : { includeSignatures: "full-with-predicate" },
            next,
          );
        }
        return false;
      };
      return visit(root);
    });

  const hasCapabilityMarker = makeCapabilityPredicate(false);
  /** True if a value of `root` holds a Capability in data/container/field positions (excludes function/method signatures). */
  const hasHeldCapability = makeCapabilityPredicate(true);

  const getFunctionSignatureCapabilityType = (fnDecl: Node): Type | undefined => {
    const sig = checker.getSignatureFromDeclaration(fnDecl);
    if (!sig) return undefined;
    const ret = checker.getReturnTypeOfSignature(sig);
    if (ret && hasCapabilityMarker(ret)) return ret;
    const pred = checker.getTypePredicateOfSignature(sig);
    if (pred?.type && hasCapabilityMarker(pred.type)) return pred.type;
    return undefined;
  };

  const isBuiltinPromiseSymbol = (sym: TsSymbol | undefined): boolean =>
    sym !== undefined &&
    (sym.name === "Promise" || sym.name === "PromiseLike") &&
    hasDefaultLibraryDeclaration(sym);

  const isPromiseType = makeCachedTypePredicate((root, seen, cache) => {
    const visit = (type: Type): boolean => {
      const hit = cache.get(type.id);
      if (hit !== undefined) return hit;
      if (seen.has(type.id)) return false;
      seen.add(type.id);
      if (type.isUnionType() || type.isIntersectionType()) {
        return (type.getTypes() ?? []).some(visit);
      }
      if (isWrapperType(type)) {
        const base = checker.getBaseConstraintOfType(type);
        return base ? visit(base) : false;
      }
      const sym = type.getSymbol();
      const ownerSym = getOwnerSymbol(type);
      if (isBuiltinPromiseSymbol(sym) || isBuiltinPromiseSymbol(ownerSym)) return true;
      if (getClassImplementsTypes(sym).some(visit)) return true;
      if (ownerSym !== sym && getClassImplementsTypes(ownerSym).some(visit)) return true;
      return getBaseTypesOf(type).some(visit);
    };
    return visit(root);
  });

  const isCoreResultVariantObject = (type: Type): boolean => {
    if ((type.flags & TypeFlags.Object) === 0) return false;
    const ownerSym = getOwnerSymbol(type);
    if (!ownerSym || !ownerSym.declarations.some((d) => isTriadCorePath(d.path))) return false;
    const kindProp = checker.getPropertyOfType(type, "kind");
    if (!kindProp) return false;
    const kindTy = safeGetTypeOfSymbol(kindProp);
    if (!kindTy?.isStringLiteralType()) return false;
    if (kindTy.value === "ok") {
      return checker.getPropertyOfType(type, "value") !== undefined;
    }
    if (kindTy.value === "err") {
      return checker.getPropertyOfType(type, "error") !== undefined;
    }
    return false;
  };

  /** Cached per-host predicate: true iff `type` is (or contains) `@triad/core` `Result<T, E>`. */
  const isResultType = makeCachedTypePredicate((root, seen, cache) => {
    const visit = (type: Type, depth = 0): boolean => {
      if (depth > MAX_TYPE_WALK_DEPTH) return false;
      if (isErrorType(type) || (type.flags & TypeFlags.Any) !== 0) return false;
      const hit = cache.get(type.id);
      if (hit !== undefined) return hit;
      if (seen.has(type.id)) return false;
      seen.add(type.id);
      const next = (t: Type): boolean => visit(t, depth + 1);
      if (isWrapperType(type)) {
        const base = checker.getBaseConstraintOfType(type);
        if (base) return next(base);
        if (type.isConditionalType()) {
          return next(type.getTrueType()) || next(type.getFalseType());
        }
        return false;
      }
      const aliasSym = type.getAliasSymbol();
      if (aliasSym?.name === "Result" && isTopLevelCoreExport(host, aliasSym)) return true;
      if (type.isUnionType() || type.isIntersectionType()) {
        return (type.getTypes() ?? []).some(next);
      }
      return isCoreResultVariantObject(type);
    };
    return visit(root);
  });

  const matchesTypeMask = (
    root: Type,
    mask: number,
    cache?: Map<number, boolean>,
  ): boolean => {
    const active = new Set<number>();
    const localTrue = new Set<number>();
    const visit = (cur: Type): boolean => {
      const hit = cache?.get(cur.id);
      if (hit !== undefined) return hit;
      if (localTrue.has(cur.id)) return true;
      if (active.has(cur.id)) return false;
      active.add(cur.id);
      let res = false;
      try {
        if (isErrorType(cur) || (cur.flags & TypeFlags.Any) !== 0) {
          res = false;
        } else if ((cur.flags & mask) !== 0) {
          res = true;
        } else if (isWrapperType(cur)) {
          const base = checker.getBaseConstraintOfType(cur);
          if (base && visit(base)) {
            res = true;
          } else if (cur.isConditionalType()) {
            res = visit(cur.getTrueType()) && visit(cur.getFalseType());
          }
        } else if (cur.isUnionType()) {
          const members = cur.getTypes() ?? [];
          res = members.length > 0 && members.every(visit);
        } else if (cur.isIntersectionType()) {
          res = (cur.getTypes() ?? []).some(visit);
        }
      } finally {
        active.delete(cur.id);
      }
      if (res) localTrue.add(cur.id);
      return res;
    };
    return visit(root);
  };

  const isBooleanType = makeCachedTypePredicate((root, _seen, cache) =>
    matchesTypeMask(root, TypeFlags.BooleanLike | TypeFlags.Never, cache),
  );

  const isSafeStrictEqualityPair = (left: Type, right: Type): boolean =>
    SAME_PRIMITIVE_MASKS.some(
      (mask) => matchesTypeMask(left, mask) && matchesTypeMask(right, mask),
    );

  const isAmbientGlobalSymbol = (sym: TsSymbol | undefined, sf: SourceFile): boolean => {
    if (!sym) return true;
    if ((sym.flags & SymbolFlags.Alias) !== 0) return false;
    if (sym.declarations.length === 0) return true;
    for (const decl of sym.declarations) {
      if (decl.path !== sf.path) continue;
      if (TYPE_ONLY_DECL_KINDS.has(decl.kind)) continue;
      const resolved = decl.resolve();
      if (!resolved || (resolved.flags & NodeFlags.Ambient) !== 0) continue;
      if (resolved.kind === SyntaxKind.ModuleDeclaration) {
        if (sym.valueDeclaration && sym.valueDeclaration.path === sf.path) return false;
        continue;
      }
      return false;
    }
    return true;
  };

  const isDeclaredOutsideFile = (sym: TsSymbol | undefined, sf: SourceFile): boolean => {
    if (!sym) return false;
    const target = resolveAliased(sym);
    if (target.declarations.length === 0) return false;
    return target.declarations.every((d) => d.path !== sf.path);
  };

  const isSymbolDeclaredOnlyInFile = (sym: TsSymbol | undefined, sf: SourceFile): boolean => {
    if (!sym) return false;
    const target = resolveAliased(sym);
    if (target.declarations.length === 0) return false;
    return target.declarations.every((d) => d.path === sf.path);
  };

  const pushTupleElement = (
    arg: Type | undefined,
    flag: ElementFlags | undefined,
    out: Type[],
    seen: Set<number>,
  ): void => {
    if (!arg) return;
    if (flag !== undefined && (flag & ElementFlags.Variadic) !== 0) {
      collectIterableElementTypes(arg, 0, true, out, seen);
    } else {
      out.push(arg);
    }
  };

  const collectIterableElementTypes = (
    type: Type,
    index: number,
    isRest: boolean,
    out: Type[],
    seen = new Set<number>(),
  ): void => {
    const nn = getNonNullableType(type);
    if (seen.has(nn.id)) return;
    seen.add(nn.id);
    if (isWrapperType(nn)) {
      const base = checker.getBaseConstraintOfType(nn);
      if (base) collectIterableElementTypes(base, index, isRest, out, seen);
      return;
    }
    if (nn.isUnionType() || nn.isIntersectionType()) {
      for (const m of nn.getTypes() ?? []) {
        collectIterableElementTypes(m, index, isRest, out, seen);
      }
      return;
    }
    const tupleTarget = getTupleTarget(nn);
    if (tupleTarget && nn.isTypeReference()) {
      const args = safeGetTypeArguments(nn);
      const flags = tupleTarget.elementFlags ?? [];
      const firstVariadic = flags.findIndex(
        (f) => (f & (ElementFlags.Rest | ElementFlags.Variadic)) !== 0,
      );
      if (isRest) {
        const start = firstVariadic >= 0 && firstVariadic < index ? firstVariadic : index;
        for (let i = start; i < args.length; i++) {
          pushTupleElement(args[i], flags[i], out, seen);
        }
      } else if (firstVariadic >= 0 && index >= firstVariadic) {
        for (let i = firstVariadic; i < args.length; i++) {
          pushTupleElement(args[i], flags[i], out, seen);
        }
      } else {
        pushTupleElement(args[index], flags[index], out, seen);
      }
      return;
    }
    if (nn.isTypeReference() && (checker.isArrayType(nn) || checker.isArrayLikeType(nn))) {
      const arg = safeGetTypeArguments(nn)[0];
      if (arg) out.push(arg);
      return;
    }
    // shortcut: iterable element extraction inspects Array/Tuple/COVARIANT_ITERABLE_LIB_NAMES type arguments; custom [Symbol.iterator] protocols are omitted.
    if (nn.isTypeReference()) {
      const sym = getOwnerSymbol(nn);
      if (
        sym &&
        isPureDefaultLibrarySymbol(sym) &&
        COVARIANT_ITERABLE_LIB_NAMES.has(sym.name) &&
        !ASYNC_ITERABLE_LIB_NAMES.has(sym.name)
      ) {
        const arg = safeGetTypeArguments(nn)[0];
        if (arg) out.push(arg);
        return;
      }
    }
    for (const idx of checker.getIndexInfosOfType(nn)) {
      if ((idx.keyType.flags & TypeFlags.Number) !== 0) {
        out.push(idx.valueType);
      }
    }
  };

  const getIterableElementTypes = (type: Type, index: number, isRest = false): readonly Type[] => {
    const out: Type[] = [];
    collectIterableElementTypes(type, index, isRest, out);
    return out;
  };

  const parseCanonicalNumericKey = (name: string): number | undefined => {
    if (name.length === 0) return undefined;
    const n = Number(name);
    return Number.isFinite(n) && String(n) === name ? n : undefined;
  };

  const ambientMathOrJsonCache = new Map<number, "Math" | "JSON" | null>();

  /** Fast cached check for ambient default-lib `Math` or `JSON` object types (0 IPC on ordinary types). */
  const getAmbientMathOrJsonOwner = (root: Type): "Math" | "JSON" | undefined => {
    const cached = ambientMathOrJsonCache.get(root.id);
    if (cached !== undefined) return cached ?? undefined;
    const seen = new Set<number>();
    const visit = (t: Type): "Math" | "JSON" | undefined => {
      if ((t.flags & PRIMITIVE_OR_BOTTOM_FLAGS) !== 0 || isErrorType(t)) return undefined;
      const hit = ambientMathOrJsonCache.get(t.id);
      if (hit !== undefined) return hit ?? undefined;
      if (seen.has(t.id)) return undefined;
      seen.add(t.id);
      if (t.isUnionType() || t.isIntersectionType()) {
        for (const m of t.getTypes() ?? []) {
          const r = visit(m);
          if (r) return r;
        }
        return undefined;
      }
      if (isWrapperType(t)) {
        const base = checker.getBaseConstraintOfType(t);
        if (base) {
          const r = visit(base);
          if (r) return r;
        }
        if (t.isConditionalType()) {
          return visit(t.getTrueType()) ?? visit(t.getFalseType());
        }
        return undefined;
      }
      const sym = t.getSymbol();
      if (sym) {
        if ((sym.name === "Math" || sym.name === "JSON") && hasDefaultLibraryDeclaration(sym)) {
          return sym.name;
        }
        if (isPureDefaultLibrarySymbol(sym)) return undefined;
      }
      for (const b of getBaseTypesOf(t)) {
        const r = visit(b);
        if (r) return r;
      }
      return undefined;
    };
    const res = visit(root);
    ambientMathOrJsonCache.set(root.id, res ?? null);
    return res;
  };

  const getBannedAmbientMemberTypeOwner = (
    type: Type,
    memberName: string,
    seen = new Set<number>(),
  ): "Math" | "JSON" | undefined => {
    if (seen.has(type.id)) return undefined;
    seen.add(type.id);
    const expectedOwner: "Math" | "JSON" | undefined =
      memberName === "random" ? "Math" : memberName === "parse" ? "JSON" : undefined;
    if (!expectedOwner) return undefined;
    if (type.isUnionType() || type.isIntersectionType()) {
      for (const m of type.getTypes() ?? []) {
        const hit = getBannedAmbientMemberTypeOwner(m, memberName, seen);
        if (hit) return hit;
      }
      return undefined;
    }
    if (isWrapperType(type)) {
      const base = checker.getBaseConstraintOfType(type);
      if (base) {
        const hit = getBannedAmbientMemberTypeOwner(base, memberName, seen);
        if (hit) return hit;
      }
      if (type.isConditionalType()) {
        return (
          getBannedAmbientMemberTypeOwner(type.getTrueType(), memberName, seen) ??
          getBannedAmbientMemberTypeOwner(type.getFalseType(), memberName, seen)
        );
      }
      return undefined;
    }
    const sym = type.getSymbol();
    if (sym && sym.name === expectedOwner && hasDefaultLibraryDeclaration(sym)) {
      return expectedOwner;
    }
    if ((type.flags & TypeFlags.Object) !== 0) {
      const prop = checker.getPropertyOfType(type, memberName);
      if (prop && hasDefaultLibraryDeclaration(prop) && prop.getParent()?.name === expectedOwner) {
        return expectedOwner;
      }
    }
    return undefined;
  };

  const isModuleNamespaceType = (type: Type): boolean => {
    const sym = type.getSymbol();
    return (
      sym !== undefined &&
      (sym.flags & (SymbolFlags.ValueModule | SymbolFlags.NamespaceModule)) !== 0 &&
      checker.getPropertyOfType(type, "__triadCapability") === undefined
    );
  };

  const getTriadCoreSymbolKind = (node: Node): TriadCorePrimitive | undefined => {
    const sym =
      node.kind === SyntaxKind.ShorthandPropertyAssignment
        ? checker.getShorthandAssignmentValueSymbol(node)
        : checker.getSymbolAtLocation(
            node.kind === SyntaxKind.PropertyAccessExpression
              ? (node as ast.PropertyAccessExpression).name
              : node,
          );
    if (!sym) return undefined;
    const resolved = resolveAliased(sym);
    if (!CORE_PRIMITIVE_NAMES.has(resolved.name)) return undefined;
    if (!resolved.declarations.some((d) => isTriadCorePath(d.path))) return undefined;
    return resolved.name as TriadCorePrimitive;
  };

  const getTriadCoreMemberKind = (
    type: Type,
    memberName: string,
    seen = new Set<number>(),
  ): TriadCorePrimitive | undefined => {
    const nn = getNonNullableType(type);
    if (seen.has(nn.id)) return undefined;
    seen.add(nn.id);
    if (isWrapperType(nn)) {
      const base = checker.getBaseConstraintOfType(nn);
      if (base) {
        const hit = getTriadCoreMemberKind(base, memberName, seen);
        if (hit) return hit;
      }
      if (nn.isConditionalType()) {
        return (
          getTriadCoreMemberKind(nn.getTrueType(), memberName, seen) ??
          getTriadCoreMemberKind(nn.getFalseType(), memberName, seen)
        );
      }
      return undefined;
    }
    if (nn.isUnionType() || nn.isIntersectionType()) {
      for (const m of nn.getTypes() ?? []) {
        const hit = getTriadCoreMemberKind(m, memberName, seen);
        if (hit) return hit;
      }
      return undefined;
    }
    const prop = checker.getPropertyOfType(nn, memberName);
    if (!prop) return undefined;
    const resolved = resolveAliased(prop);
    if (!CORE_PRIMITIVE_NAMES.has(resolved.name)) return undefined;
    if (!resolved.declarations.some((d) => isTriadCorePath(d.path))) return undefined;
    return resolved.name as TriadCorePrimitive;
  };

  const coreNamespacePrimitiveCache = new Map<number, Exclude<TriadCorePrimitive, "panic"> | null>();

  /** Fast cached check for module namespace types exposing `@triad/core` contract/test primitives (0 IPC on non-namespaces). */
  const getCoreNamespacePrimitive = (
    type: Type,
  ): Exclude<TriadCorePrimitive, "panic"> | undefined => {
    if ((type.flags & TypeFlags.Object) === 0) return undefined;
    const sym = type.getSymbol();
    if (!sym || (sym.flags & (SymbolFlags.ValueModule | SymbolFlags.NamespaceModule)) === 0) {
      return undefined;
    }
    const cached = coreNamespacePrimitiveCache.get(type.id);
    if (cached !== undefined) return cached ?? undefined;
    let found: Exclude<TriadCorePrimitive, "panic"> | undefined;
    for (const prop of checker.getPropertiesOfType(type)) {
      const resolved = resolveAliased(prop);
      if (
        (resolved.name === "requires" ||
          resolved.name === "ensures" ||
          resolved.name === "invariant" ||
          resolved.name === "test") &&
        resolved.declarations.some((d) => isTriadCorePath(d.path))
      ) {
        found = resolved.name;
        if (found !== "test") break;
      }
    }
    coreNamespacePrimitiveCache.set(type.id, found ?? null);
    return found;
  };

  const isUntypedFunctionType = makeCachedTypePredicate((root, seen, cache) => {
    const visit = (type: Type): boolean => {
      const nn = getNonNullableType(type);
      const hit = cache.get(nn.id);
      if (hit !== undefined) return hit;
      if (seen.has(nn.id)) return false;
      seen.add(nn.id);
      if (nn.isUnionType() || nn.isIntersectionType()) {
        return (nn.getTypes() ?? []).some(visit);
      }
      if (isWrapperType(nn)) {
        const base = checker.getBaseConstraintOfType(nn);
        if (base && visit(base)) return true;
        if (nn.isConditionalType()) {
          return visit(nn.getTrueType()) || visit(nn.getFalseType());
        }
        return false;
      }
      const sym = getOwnerSymbol(nn);
      if (
        sym !== undefined &&
        (sym.name === "Function" || sym.name === "FunctionConstructor") &&
        hasDefaultLibraryDeclaration(sym)
      ) {
        return true;
      }
      return getBaseTypesOf(nn).some(visit);
    };
    return visit(root);
  });

  const hasCallableOrConstructSignature = makeCachedTypePredicate((root, seen, cache) => {
    const visit = (type: Type): boolean => {
      const nn = getNonNullableType(type);
      const hit = cache.get(nn.id);
      if (hit !== undefined) return hit;
      if (seen.has(nn.id)) return false;
      seen.add(nn.id);
      if (isUntypedFunctionType(nn)) return true;
      if (nn.isUnionType() || nn.isIntersectionType()) {
        return (nn.getTypes() ?? []).some(visit);
      }
      if (isWrapperType(nn)) {
        const base = checker.getBaseConstraintOfType(nn);
        if (base && visit(base)) return true;
        if (nn.isConditionalType()) {
          return visit(nn.getTrueType()) || visit(nn.getFalseType());
        }
        return false;
      }
      if ((nn.flags & TypeFlags.Object) !== 0) {
        return (
          checker.getSignaturesOfType(nn, SignatureKind.Call).length > 0 ||
          checker.getSignaturesOfType(nn, SignatureKind.Construct).length > 0
        );
      }
      return false;
    };
    return visit(root);
  });

  // shortcut: only direct property access (`Reflect.apply` / `Reflect.construct`), not computed `Reflect["apply"]`.
  const isReflectApplyOrConstruct = (callNode: ast.CallExpression): boolean => {
    const callee = unwrapParens(callNode.expression);
    if (callee.kind !== SyntaxKind.PropertyAccessExpression) return false;
    const pa = callee as ast.PropertyAccessExpression;
    if (pa.name.text !== "apply" && pa.name.text !== "construct") return false;
    const recvType = safeGetTypeAtLocation(pa.expression);
    if (!recvType) return false;
    const sym = recvType.getSymbol();
    if (sym?.name === "Reflect" && hasDefaultLibraryDeclaration(sym)) return true;
    const sigDecl = checker.getResolvedSignature(callNode)?.declaration;
    if (sigDecl && isFromDefaultLibrary(sigDecl)) {
      const calleeSym = checker.getSymbolAtLocation(callee);
      if (calleeSym?.getParent()?.name === "Reflect") return true;
    }
    return false;
  };


  // shortcut: checks direct Test class and single-chain base types (no deep union/intersection/generic DAG traversal).
  const isTriadTestType = makeCachedTypePredicate((root, seen, cache) => {
    const visit = (type: Type): boolean => {
      const nn = getNonNullableType(type);
      const hit = cache.get(nn.id);
      if (hit !== undefined) return hit;
      if (seen.has(nn.id)) return false;
      seen.add(nn.id);
      const sym = nn.getSymbol();
      if (sym?.name === "Test" && sym.declarations.some((d) => isTriadCorePath(d.path))) return true;
      return nn.isClassOrInterface() && checker.getBaseTypes(nn).some(visit);
    };
    return visit(root);
  });

  const isMutatingContractCall = (
    recvType: Type,
    methodName: string,
    seen = new Set<number>(),
  ): boolean => {
    const nn = getNonNullableType(recvType);
    if (seen.has(nn.id)) return false;
    seen.add(nn.id);
    if (isWrapperType(nn)) {
      const base = checker.getBaseConstraintOfType(nn);
      return base ? isMutatingContractCall(base, methodName, seen) : false;
    }
    if (nn.isUnionType() || nn.isIntersectionType()) {
      return (nn.getTypes() ?? []).some((m) => isMutatingContractCall(m, methodName, seen));
    }
    if (
      ARRAY_MUTATORS.has(methodName) &&
      ((nn.isTypeReference() && checker.isArrayType(nn)) || getTupleTarget(nn) !== undefined)
    ) {
      return true;
    }
    const sym = getOwnerSymbol(nn);
    if (sym) {
      if (hasDefaultLibraryDeclaration(sym)) {
        if ((sym.name === "Map" || sym.name === "WeakMap") && MAP_MUTATORS.has(methodName)) return true;
        if ((sym.name === "Set" || sym.name === "WeakSet") && SET_MUTATORS.has(methodName)) return true;
        if (TYPED_ARRAY_NAMES.has(sym.name) && TYPED_ARRAY_MUTATORS.has(methodName)) return true;
        if (sym.name === "ObjectConstructor" && OBJECT_MUTATORS.has(methodName)) return true;
        if (sym.name === "Reflect" && REFLECT_MUTATORS.has(methodName)) return true;
        if (sym.name === "DataView" && DATAVIEW_MUTATORS.has(methodName)) return true;
        if (sym.name === "ArrayBuffer" && ARRAY_BUFFER_MUTATORS.has(methodName)) return true;
        if (sym.name === "SharedArrayBuffer" && SHARED_ARRAY_BUFFER_MUTATORS.has(methodName)) return true;
      }
      if (sym.declarations.some((d) => isTriadCorePath(d.path))) {
        if (CORE_CONTAINER_MUTATORS.get(sym.name)?.has(methodName)) return true;
        if (methodName === "dispose") return true;
      }
    }
    return getBaseTypesOf(nn).some((b) => isMutatingContractCall(b, methodName, seen));
  };

  const collectAwaitedTypes = (type: Type, out: Type[], seen = new Set<number>()): void => {
    if (seen.has(type.id)) {
      out.push(type);
      return;
    }
    seen.add(type.id);
    if (type.isUnionType()) {
      for (const m of type.getTypes() ?? []) {
        collectAwaitedTypes(m, out, seen);
      }
      return;
    }
    if (type.isTypeReference()) {
      const target = type.getTarget();
      if (isBuiltinPromiseSymbol(target.getSymbol()) || isBuiltinPromiseSymbol(type.getSymbol())) {
        const arg = safeGetTypeArguments(type)[0];
        if (arg) {
          collectAwaitedTypes(arg, out, seen);
          return;
        }
      }
    }
    out.push(type);
  };

  const unwrapAwaitedTypes = (type: Type): readonly Type[] => {
    const out: Type[] = [];
    collectAwaitedTypes(type, out);
    return out;
  };

  const collectAsyncIterableElementTypes = (
    type: Type,
    out: Type[],
    seen = new Set<number>(),
  ): void => {
    const nn = getNonNullableType(type);
    if (seen.has(nn.id)) return;
    seen.add(nn.id);
    if (isWrapperType(nn)) {
      const base = checker.getBaseConstraintOfType(nn);
      if (base) collectAsyncIterableElementTypes(base, out, seen);
      return;
    }
    if (nn.isUnionType() || nn.isIntersectionType()) {
      for (const m of nn.getTypes() ?? []) {
        collectAsyncIterableElementTypes(m, out, seen);
      }
      return;
    }
    if (nn.isTypeReference()) {
      const sym = getOwnerSymbol(nn);
      if (sym && isPureDefaultLibrarySymbol(sym) && ASYNC_ITERABLE_LIB_NAMES.has(sym.name)) {
        const arg = safeGetTypeArguments(nn)[0];
        if (arg) {
          collectAwaitedTypes(arg, out);
          return;
        }
      }
    }
    // shortcut: async iterable element extraction inspects AsyncIterable*/AsyncGenerator type arguments and sync fallback; custom [Symbol.asyncIterator] protocols are omitted.
    for (const syncElem of getIterableElementTypes(nn, 0, true)) {
      collectAwaitedTypes(syncElem, out);
    }
  };

  const getAsyncIterableElementTypes = (type: Type): readonly Type[] => {
    const out: Type[] = [];
    collectAsyncIterableElementTypes(type, out);
    return out;
  };

  const checkEnsuresPredicateType = (
    fnDecl: Node,
    predExpr: Node,
    isAsync: boolean,
    explicitTypeArg?: ast.TypeNode,
  ): { readonly expected: string; readonly actual: string } | undefined => {
    const fnSig = checker.getSignatureFromDeclaration(fnDecl);
    if (!fnSig) return undefined;
    const rawRet = checker.getReturnTypeOfSignature(fnSig);
    if (!rawRet || isErrorType(rawRet) || isAnyType(rawRet)) return undefined;
    const effectiveRets: Type[] = [];
    if (isAsync) {
      collectAwaitedTypes(rawRet, effectiveRets);
    } else {
      effectiveRets.push(rawRet);
    }
    if (effectiveRets.some((rt) => isErrorType(rt) || isAnyType(rt))) return undefined;

    const formatExpected = (): string =>
      effectiveRets.length === 1
        ? checker.typeToString(effectiveRets[0]!)
        : effectiveRets.map((rt) => checker.typeToString(rt)).join(" | ");

    if (explicitTypeArg) {
      const explicitType = safeGetTypeFromTypeNode(explicitTypeArg);
      if (
        explicitType &&
        !isErrorType(explicitType) &&
        !isAnyType(explicitType) &&
        !effectiveRets.every((rt) => safeIsAssignableTo(rt, explicitType))
      ) {
        return { expected: formatExpected(), actual: `(${checker.typeToString(explicitType)}) => boolean` };
      }
    }

    const predType = safeGetTypeAtLocation(predExpr);
    if (!predType || isErrorType(predType) || isAnyType(predType)) return undefined;
    const callSigs = checker.getSignaturesOfType(predType, SignatureKind.Call);
    if (callSigs.length === 0) return undefined;

    const canAcceptReturnType = (
      rt: Type,
      paramType: Type,
      sigTpIds: ReadonlySet<number>,
      seen = new Set<string>(),
    ): boolean => {
      const key = `${rt.id}:${paramType.id}`;
      if (seen.has(key)) return true;
      seen.add(key);
      if (isErrorType(paramType) || isAnyType(paramType)) return true;
      if (safeIsAssignableTo(rt, paramType)) return true;
      if (paramType.isTypeParameter() && sigTpIds.has(paramType.id)) {
        const constraint = checker.getBaseConstraintOfType(paramType);
        return !constraint || safeIsAssignableTo(rt, constraint);
      }
      if (paramType.isUnionType()) {
        return (paramType.getTypes() ?? []).some((m) => canAcceptReturnType(rt, m, sigTpIds, seen));
      }
      if (paramType.isTypeReference()) {
        const pArgs = safeGetTypeArguments(paramType);
        if (checker.isArrayType(paramType) || checker.isArrayLikeType(paramType)) {
          const pElem = pArgs[0];
          const rtElems =
            (rt.isTypeReference() && (checker.isArrayType(rt) || checker.isArrayLikeType(rt))) ||
            getTupleTarget(rt) !== undefined
              ? getIterableElementTypes(rt, 0, true)
              : [];
          if (pElem && rtElems.length > 0) {
            return rtElems.every((e) => canAcceptReturnType(e, pElem, sigTpIds, seen));
          }
        }
        if (rt.isTypeReference() && rt.getTarget().id === paramType.getTarget().id) {
          const rArgs = safeGetTypeArguments(rt);
          if (rArgs.length === pArgs.length && pArgs.length > 0) {
            return pArgs.every((pa, idx) => {
              const ra = rArgs[idx];
              return ra !== undefined && pa !== undefined && canAcceptReturnType(ra, pa, sigTpIds, seen);
            });
          }
        }
      }
      return false;
    };

    for (const sig of callSigs) {
      const sigTpIds = new Set<number>((sig.getTypeParameters() ?? []).map((tp) => tp.id));
      if (sig.parameters.length === 0) return undefined;
      const p0 = checker.getParameterType(sig, 0);
      if (p0 && effectiveRets.every((rt) => canAcceptReturnType(rt, p0, sigTpIds))) {
        return undefined;
      }
    }

    return { expected: formatExpected(), actual: checker.typeToString(predType) };
  };

  const capabilityNamesCache = new Map<number, readonly string[]>();

  const collectCapabilityNamesInto = (
    type: Type,
    out: Set<string>,
    seen: Set<number>,
    inCapBase: boolean,
    dataOnly = false,
  ): void => {
    // Exclude the root `Capability` marker when reached via inheritance (`FakeFs extends Fs extends Capability`),
    // while preserving it when `Capability` itself is used directly.
    if (inCapBase && isBaseCapabilityMarkerType(type)) return;
    if (seen.has(type.id)) return;
    if (!inCapBase && !dataOnly) {
      const cached = capabilityNamesCache.get(type.id);
      if (cached !== undefined) {
        seen.add(type.id);
        for (const name of cached) out.add(name);
        return;
      }
    }
    seen.add(type.id);
    if (type.isUnionType() || type.isIntersectionType()) {
      for (const m of type.getTypes() ?? []) {
        collectCapabilityNamesInto(m, out, seen, inCapBase, dataOnly);
      }
      return;
    }
    if (isWrapperType(type)) {
      const base = checker.getBaseConstraintOfType(type);
      if (base) {
        collectCapabilityNamesInto(base, out, seen, inCapBase, dataOnly);
        return;
      }
      if (type.isConditionalType()) {
        collectCapabilityNamesInto(type.getTrueType(), out, seen, inCapBase, dataOnly);
        collectCapabilityNamesInto(type.getFalseType(), out, seen, inCapBase, dataOnly);
      }
      return;
    }
    if ((type.flags & TypeFlags.Object) !== 0) {
      const isDirectCap = checker.getPropertyOfType(type, "__triadCapability") !== undefined;
      const ownerSym = getOwnerSymbol(type);
      const isClassType = ownerSym !== undefined && (ownerSym.flags & SymbolFlags.Class) !== 0;

      if (isDirectCap) {
        const aliasSym = type.getAliasSymbol();
        if (
          aliasSym &&
          isPureDefaultLibrarySymbol(aliasSym) &&
          DEFAULT_LIB_MAPPED_UTILITY_NAMES.has(aliasSym.name)
        ) {
          const aliasArgs = type.getAliasTypeArguments();
          const inner = aliasSym.name === "Record" ? aliasArgs[1] : aliasArgs[0];
          if (inner) {
            collectCapabilityNamesInto(inner, out, seen, inCapBase, dataOnly);
            return;
          }
        }
        const pickName = (nm: string | undefined): string | undefined =>
          nm && nm !== "__type" && nm !== "__object" && nm !== "__class" ? nm : undefined;
        const pickedAlias = pickName(aliasSym?.name);
        const pickedSym = pickName(ownerSym?.name);
        out.add(pickedAlias ?? pickedSym ?? "Capability");
        if (pickedAlias && pickedSym && pickedAlias !== pickedSym) {
          out.add(pickedSym);
        }

        // Walk the full named Capability inheritance chain (extends + class implements), excluding base `Capability`.
        for (const b of getBaseTypesOf(type)) {
          collectCapabilityNamesInto(b, out, seen, true, dataOnly);
        }
        if (isClassType) {
          for (const impl of getClassImplementsTypes(ownerSym)) {
            collectCapabilityNamesInto(impl, out, seen, true, dataOnly);
          }
        }
      }

      someObjectChildType(
        type,
        {
          includeBaseTypes: !isDirectCap,
          includeSignatures: dataOnly ? "return-only" : "full-with-predicate",
          skipProperty: (prop) =>
            prop.name === "__triadCapability" || (isClassType && isClassMethodOrSetterSymbol(prop)),
          ...(isClassType
            ? {
                visitPropertyType(pt) {
                  collectCapabilityNamesInto(pt, out, seen, false, true);
                  return false;
                },
              }
            : {}),
        },
        (child) => {
          collectCapabilityNamesInto(child, out, seen, false, dataOnly);
          return false;
        },
      );
    }
  };

  const collectCapabilityNames = (type: Type): readonly string[] => {
    const cached = capabilityNamesCache.get(type.id);
    if (cached !== undefined) return cached;
    const out = new Set<string>();
    collectCapabilityNamesInto(type, out, new Set<number>(), false, false);
    const res = [...out].sort();
    capabilityNamesCache.set(type.id, res);
    return res;
  };

  const collectHeldCapabilityNames = (type: Type): readonly string[] => {
    const out = new Set<string>();
    collectCapabilityNamesInto(type, out, new Set<number>(), false, true);
    return [...out].sort();
  };

  const getAllFunctionSignatures = (fnDecl: Node): readonly Signature[] => {
    const sigs: Signature[] = [];
    const seenIds = new Set<number>();
    const addSig = (s: Signature | undefined): void => {
      if (s && !seenIds.has(s.id)) {
        seenIds.add(s.id);
        sigs.push(s);
      }
    };
    const named = fnDecl as { readonly name?: Node };
    if (
      fnDecl.kind !== SyntaxKind.GetAccessor &&
      fnDecl.kind !== SyntaxKind.SetAccessor &&
      named.name
    ) {
      const sym = checker.getSymbolAtLocation(named.name);
      const symType = sym ? safeGetTypeOfSymbol(sym) : undefined;
      if (symType) {
        for (const s of checker.getSignaturesOfType(symType, SignatureKind.Call)) {
          addSig(s);
        }
      }
    }
    addSig(checker.getSignatureFromDeclaration(fnDecl));
    return sigs;
  };

  const hasNonDeterministicType = makeCachedTypePredicate((root, seen, cache) => {
    const check = (t: Type, depth = 0): boolean => {
      if (depth > MAX_TYPE_WALK_DEPTH) return false;
      const hit = cache.get(t.id);
      if (hit !== undefined) return hit;
      if (seen.has(t.id)) return false;
      seen.add(t.id);
      const next = (c: Type): boolean => check(c, depth + 1);
      if (t.isUnionType() || t.isIntersectionType()) {
        return (t.getTypes() ?? []).some(next);
      }
      if (isWrapperType(t)) {
        const base = checker.getBaseConstraintOfType(t);
        if (base) return next(base);
        if (t.isConditionalType()) {
          return next(t.getTrueType()) || next(t.getFalseType());
        }
        return false;
      }
      if ((t.flags & TypeFlags.Object) === 0) return false;
      const ownerSym = getOwnerSymbol(t);
      if (
        ownerSym &&
        NON_DETERMINISTIC_CORE_TYPE_NAMES.has(ownerSym.name) &&
        ownerSym.declarations.some((d) => isTriadCorePath(d.path))
      ) {
        return true;
      }
      const aliasSym = t.getAliasSymbol();
      if (
        aliasSym &&
        NON_DETERMINISTIC_CORE_TYPE_NAMES.has(aliasSym.name) &&
        aliasSym.declarations.some((d) => isTriadCorePath(d.path))
      ) {
        return true;
      }
      for (const marker of NON_DETERMINISTIC_CORE_MARKERS) {
        const prop = checker.getPropertyOfType(t, marker);
        if (prop && prop.declarations.some((d) => isTriadCorePath(d.path))) {
          return true;
        }
      }
      return someObjectChildType(t, { includeBaseTypes: true, includeSignatures: "full-with-predicate" }, next);
    };
    return check(root);
  });

  const SEND_TYPED_ARRAY_NAMES = new Set([
    "ArrayBuffer",
    "SharedArrayBuffer",
    "DataView",
    "Uint8Array",
    "Int8Array",
    "Uint8ClampedArray",
    "Int16Array",
    "Uint16Array",
    "Int32Array",
    "Uint32Array",
    "Float32Array",
    "Float64Array",
    "BigInt64Array",
    "BigUint64Array",
  ]);
  const NON_SEND_CORE_NAMES = new Set([
    "Ptr",
    "ConstPtr",
    "CType",
    "CStruct",
    "CHandle",
    "Resource",
    "Slice",
    "ArenaBuf",
    "ArenaMark",
  ]);
  const NON_SEND_CORE_MARKERS = [
    "__triadCapability",
    "__triadPtr",
    "__triadConstPtr",
    "__triadCType",
    "__triadCStruct",
    "__triadCHandle",
    "__triadResource",
    "__triadArenaBuf",
    "__triadArenaMark",
  ] as const;
  const SEND_CORE_GENERIC_1 = new Set(["Vec", "Pool", "Handle", "RingTx", "RingRx"]);

  const typeIncludesUndefined = (type: Type, seen = new Set<number>()): boolean => {
    if (seen.has(type.id)) return false;
    seen.add(type.id);
    if ((type.flags & TypeFlags.Undefined) !== 0) return true;
    if (type.isUnionType()) {
      return (type.getTypes() ?? []).some((m) => typeIncludesUndefined(m, seen));
    }
    return false;
  };


  const isOwnedStructType = (ty: Type): boolean => {
    if (ty.isUnionType()) return false;
    const aSym = ty.getAliasSymbol();
    if (aSym?.name === "OwnedStruct" && aSym.declarations.some((d) => isTriadCorePath(d.path))) {
      return true;
    }
    if ((ty.flags & (TypeFlags.Object | TypeFlags.Intersection)) !== 0) {
      const m = checker.getPropertyOfType(ty, "__triadOwnedStruct");
      return m !== undefined && m.declarations.some((d) => isTriadCorePath(d.path));
    }
    return false;
  };


  const isOwnedStructMetaProp = (prop: TsSymbol): boolean =>
    prop.name === "__triadOwnedStruct" ||
    prop.name === "dispose" ||
    prop.name.startsWith("__@") ||
    prop.name === "[Symbol.dispose]";

  const isSendType = makeCachedTypePredicate((root, seen, cache) => {
    const check = (t: Type): boolean => {
      const hit = cache.get(t.id);
      if (hit !== undefined) return hit;
      if (seen.has(t.id)) return true;
      seen.add(t.id);

      if (isErrorType(t) || (t.flags & TypeFlags.Never) !== 0) return true;
      if (
        (t.flags &
          (TypeFlags.Any |
            TypeFlags.Unknown |
            TypeFlags.ESSymbolLike |
            TypeFlags.NonPrimitive |
            TypeFlags.Void)) !==
        0
      ) {
        return false;
      }
      if (
        (t.flags &
          (TypeFlags.StringLike |
            TypeFlags.NumberLike |
            TypeFlags.BooleanLike |
            TypeFlags.BigIntLike |
            TypeFlags.Null |
            TypeFlags.Undefined |
            TypeFlags.EnumLike)) !==
        0
      ) {
        return true;
      }
      if (t.isUnionType()) {
        return (t.getTypes() ?? []).every(check);
      }

      if ((t.flags & (TypeFlags.Object | TypeFlags.Intersection)) !== 0) {
        for (const marker of NON_SEND_CORE_MARKERS) {
          const prop = checker.getPropertyOfType(t, marker);
          if (prop && (marker === "__triadCapability" || prop.declarations.some((d) => isTriadCorePath(d.path)))) {
            return false;
          }
        }
      }

      if (isOwnedStructType(t)) {
        for (const prop of checker.getPropertiesOfType(t)) {
          if (isOwnedStructMetaProp(prop)) continue;
          const pt = safeGetTypeOfSymbol(prop);
          if (pt && !check(pt)) return false;
        }
        return true;
      }

      if (t.isIntersectionType()) {
        const members = t.getTypes() ?? [];
        if (members.some((m) => !check(m))) return false;
        return true;
      }

      if ((t.flags & TypeFlags.Object) === 0) return false;

      // Functions / closures / constructors are not Send
      if (
        checker.getSignaturesOfType(t, SignatureKind.Call).length > 0 ||
        checker.getSignaturesOfType(t, SignatureKind.Construct).length > 0
      ) {
        return false;
      }

      const ownerSym = getOwnerSymbol(t);
      const aliasSym = t.getAliasSymbol();
      const isCoreOwner = ownerSym !== undefined && ownerSym.declarations.some((d) => isTriadCorePath(d.path));
      const isCoreAlias = aliasSym !== undefined && aliasSym.declarations.some((d) => isTriadCorePath(d.path));

      if (isCoreOwner && NON_SEND_CORE_NAMES.has(ownerSym.name)) return false;
      if (isCoreAlias && NON_SEND_CORE_NAMES.has(aliasSym.name)) return false;

      if (isCoreOwner && ownerSym.name === "Arena") return true;
      if (isCoreOwner && SEND_CORE_GENERIC_1.has(ownerSym.name)) {
        const targs = t.isTypeReference() ? safeGetTypeArguments(t) : [];
        return targs.length > 0 ? targs.every((ta) => ta === undefined || check(ta)) : true;
      }
      if (isCoreOwner && ownerSym.name === "Port") {
        const targs = t.isTypeReference() ? safeGetTypeArguments(t) : [];
        return targs.every((ta) => ta === undefined || (check(ta) && !typeIncludesUndefined(ta)));
      }
      if (isCoreAlias && aliasSym.name === "Result") {
        return t.getAliasTypeArguments().every(check);
      }

      if (ownerSym && host.isPureDefaultLibrarySymbol(ownerSym)) {
        if (SEND_TYPED_ARRAY_NAMES.has(ownerSym.name)) return true;
        if (ownerSym.name === "Array" || ownerSym.name === "ReadonlyArray") {
          const targs = t.isTypeReference() ? safeGetTypeArguments(t) : [];
          return targs.every((ta) => ta === undefined || check(ta));
        }
        return false;
      }

      if (checker.isTupleType(t) || checker.isArrayType(t)) {
        const targs = t.isTypeReference() ? safeGetTypeArguments(t) : [];
        return targs.every((ta) => ta === undefined || check(ta));
      }

      // Reject all class instances (structuredClone strips prototypes, packTransferMessage only traverses plain records, and FakeSpawn shares class references).
      if (ownerSym && (ownerSym.flags & SymbolFlags.Class) !== 0) {
        return false;
      }

      // Plain record / interface: reject empty object types (`{}`, empty interfaces, `Record<never, never>`, etc.)
      // because TS treats them as top-like supertypes accepting Capabilities, functions, and arbitrary non-Send objects.
      const props = checker.getPropertiesOfType(t);
      const idxs = checker.getIndexInfosOfType(t);
      if (props.length === 0 && idxs.length === 0) {
        return false;
      }
      for (const prop of props) {
        if (
          prop.declarations.some(
            (d) => d.kind === SyntaxKind.GetAccessor || d.kind === SyntaxKind.SetAccessor,
          )
        ) {
          return false;
        }
        const pt = safeGetTypeOfSymbol(prop);
        if (pt && !check(pt)) return false;
      }
      for (const idx of idxs) {
        if (!check(idx.valueType)) return false;
      }
      return true;
    };
    return check(root);
  });

  const hasNonDeterministicSignature = (fnDecl: Node): boolean => {
    if ("typeParameters" in fnDecl) {
      const tps = (fnDecl as ast.SignatureDeclaration).typeParameters;
      if (tps) {
        for (const tp of tps) {
          if (tp.constraint) {
            const ct = safeGetTypeFromTypeNode(tp.constraint);
            if (ct && hasNonDeterministicType(ct)) return true;
          }
        }
      }
    }
    for (const sig of getAllFunctionSignatures(fnDecl)) {
      if (someSignatureType(sig, "full-with-predicate", hasNonDeterministicType)) {
        return true;
      }
    }
    return false;
  };


  const collectFunctionCapabilities = (fnDecl: Node): readonly string[] => {
    const out = new Set<string>();
    const seen = new Set<number>();
    for (const sig of getAllFunctionSignatures(fnDecl)) {
      someSignatureType(sig, "full-with-predicate", (child) => {
        collectCapabilityNamesInto(child, out, seen, false, false);
        return false;
      });
    }
    return [...out].sort();
  };

  const getTypeAliasString = (decl: ast.TypeAliasDeclaration): string => {
    const sym = checker.getSymbolAtLocation(decl.name);
    if (sym) {
      const declT = checker.getDeclaredTypeOfSymbol(sym);
      if (!isErrorType(declT)) {
        return checker.typeToString(
          declT,
          decl,
          NodeBuilderFlags.NoTruncation | NodeBuilderFlags.InTypeAlias,
        );
      }
    }
    const fromNode = safeGetTypeFromTypeNode(decl.type);
    return fromNode
      ? checker.typeToString(
          fromNode,
          decl,
          NodeBuilderFlags.NoTruncation | NodeBuilderFlags.InTypeAlias,
        )
      : "unknown";
  };

  const getSourceFileOfNode = (node: Node): SourceFile | undefined => {
    let cur: Node | undefined = node;
    while (cur && cur.kind !== SyntaxKind.SourceFile) cur = cur.parent;
    return cur as SourceFile | undefined;
  };

  const getClassConstructorType = (classDecl: ast.ClassDeclaration): Type | undefined => {
    const sym = classDecl.name
      ? checker.getSymbolAtLocation(classDecl.name)
      : checker.getSymbolAtLocation(classDecl);
    let ctorType = sym ? safeGetTypeOfSymbol(sym) : undefined;
    if (!ctorType && !classDecl.name) {
      const sf = getSourceFileOfNode(classDecl);
      const modSym = sf ? checker.getSymbolAtLocation(sf) : undefined;
      const defExp = modSym
        ? checker.getExportsOfModule(modSym).find((s) => s.name === "default")
        : undefined;
      if (defExp) ctorType = safeGetTypeOfSymbol(defExp);
    }
    return ctorType ?? safeGetTypeAtLocation(classDecl);
  };

  const collectConstructorCapabilities = (classDecl: ast.ClassDeclaration): readonly string[] => {
    const ctorType = getClassConstructorType(classDecl);
    if (!ctorType) return [];
    const out = new Set<string>();
    const seen = new Set<number>();
    for (const sig of checker.getSignaturesOfType(ctorType, SignatureKind.Construct)) {
      someSignatureType(sig, "full-with-predicate", (child) => {
        collectCapabilityNamesInto(child, out, seen, false, false);
        return false;
      });
    }
    return [...out].sort();
  };

  const getConstructorSignatureString = (classDecl: ast.ClassDeclaration): string | undefined => {
    const ctorType = getClassConstructorType(classDecl);
    if (!ctorType) return undefined;
    const csigs = checker.getSignaturesOfType(ctorType, SignatureKind.Construct);
    if (csigs.length === 0) return undefined;
    const parts: string[] = [];
    for (const sig of csigs) {
      const fnNode = checker.signatureToSignatureDeclaration(
        sig,
        SyntaxKind.FunctionType,
        classDecl,
        NodeBuilderFlags.NoTruncation,
      );
      if (fnNode) parts.push(emitter.printNode(fnNode));
    }
    return parts.length > 0 ? parts.join(" | ") : undefined;
  };

  return {
    getOwnerSymbol,
    getBaseTypesOf,
    someObjectChildType,
    containsDirectAny,
    containsAnyValue,
    hasCapabilityMarker,
    hasHeldCapability,
    getFunctionSignatureCapabilityType,
    isBuiltinPromiseSymbol,
    isPromiseType,
    isResultType,
    isBooleanType,
    isSafeStrictEqualityPair,
    isAmbientGlobalSymbol,
    isDeclaredOutsideFile,
    isSymbolDeclaredOnlyInFile,
    collectIterableElementTypes,
    getIterableElementTypes,
    parseCanonicalNumericKey,
    getAmbientMathOrJsonOwner,
    getBannedAmbientMemberTypeOwner,
    isModuleNamespaceType,
    getTriadCoreSymbolKind,
    getTriadCoreMemberKind,
    getCoreNamespacePrimitive,
    isUntypedFunctionType,
    hasCallableOrConstructSignature,
    isReflectApplyOrConstruct,
    isTriadTestType,
    isMutatingContractCall,
    unwrapAwaitedTypes,
    getAsyncIterableElementTypes,
    checkEnsuresPredicateType,
    collectCapabilityNames,
    collectHeldCapabilityNames,
    collectConstructorCapabilities,
    collectFunctionCapabilities,
    hasNonDeterministicSignature,
    isOwnedStructType,
    isOwnedStructOrUnionType,
    isOwnedStructMetaProp,
    isDirectOwnedType,
    isResourceType,
    isDirectSliceType,
    isBorrowableManagedType,
    isManagedOwnedType,
    containsBareSliceType,
    containsManagedOwnedPayload,
    isSendType,
    typeIncludesUndefined,
    getTypeAliasString,
    getConstructorSignatureString,
  };
}

export type TypeAnalyzer = ReturnType<typeof createTypeAnalyzer>;

const typeAnalyzerByHost = new WeakMap<TsProjectHost, TypeAnalyzer>();

/** Returns the shared cached TypeAnalyzer for `host`. */
export function getTypeAnalyzer(host: TsProjectHost): TypeAnalyzer {
  let analyzer = typeAnalyzerByHost.get(host);
  if (!analyzer) {
    analyzer = createTypeAnalyzer(host);
    typeAnalyzerByHost.set(host, analyzer);
  }
  return analyzer;
}
