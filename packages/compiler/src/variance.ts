// Stage 1C mutable array/tuple variance core (E2005).
// Imports tsgo types/enums exclusively via ts-host.ts.
import { unwrapParens } from "./ast-utils.ts";
import {
  ElementFlags,
  SignatureKind,
  SyntaxKind,
  TypeFlags,
  isErrorType,
  type Node,
  type Signature,
  type TsProjectHost,
  type TsSymbol,
  type TupleType,
  type Type,
  type TypeReference,
  type ts as ast,
} from "./ts-host.ts";
import {
  ASYNC_ITERABLE_LIB_NAMES,
  COVARIANT_ITERABLE_LIB_NAMES,
  GENERATOR_TYPE_NAMES,
  PRIMITIVE_OR_BOTTOM_FLAGS,
  getTypeAnalyzer,
  isWrapperType,
  type TypeAnalyzer,
} from "./type-analysis.ts";

type VariancePosition = "direct" | "contravariant-param" | "nested";

export interface VarianceViolation {
  readonly kind: "mutable-array-covariance" | "mutable-tuple-covariance" | "owned-struct-readonly";
  readonly source: string;
  readonly target: string;
  readonly position: VariancePosition;
  readonly field?: string;
}

type CallArgTarget =
  | { readonly kind: "normal"; readonly target: Type }
  | { readonly kind: "spread-rest"; readonly elemTarget: Type }
  | { readonly kind: "spread-fixed"; readonly elemTargets: readonly (Type | undefined)[] };

interface CallVarianceTargets {
  readonly thisTarget?: Type;
  readonly argTargets: readonly (CallArgTarget | undefined)[];
}

interface ClassHeritageInfo {
  readonly clsType?: Type;
  readonly baseTypes: readonly Type[];
  readonly heritageTypes: readonly { readonly expr: ast.ExpressionWithTypeArguments; readonly type: Type }[];
}

interface ClassHeritageViolation {
  readonly reportNode: Node;
  readonly violation: VarianceViolation;
}

interface ContextualFunctionTargets {
  readonly params: readonly (Type | undefined)[];
  readonly restElem?: Type;
  readonly returnType?: Type;
}

function createVarianceAnalyzer(host: TsProjectHost, analysis: TypeAnalyzer) {
  const {
    checker,
    isFromDefaultLibrary,
    isPureDefaultLibrarySymbol,
    hasDefaultLibraryDeclaration,
    isAnyType,
    getTupleTarget,
    getNonNullableType,
    getDeclaredSymbolType: safeGetTypeOfSymbol,
    getTypeArguments: safeGetTypeArguments,
    getTypeAtLocation: safeGetTypeAtLocation,
    getTypeFromTypeNode: safeGetTypeFromTypeNode,
    isAssignableTo: safeIsAssignableTo,
    makeCachedTypePredicate,
    getPropertyOfType,
  } = host;
  const {
    getOwnerSymbol,
    getBaseTypesOf,
    someObjectChildType,
    isBuiltinPromiseSymbol,
    isPromiseType,
    collectIterableElementTypes,
    getIterableElementTypes,
    getAsyncIterableElementTypes,
    parseCanonicalNumericKey,
  } = analysis;

  const isDefaultLibArrayType = (type: Type, name: "Array" | "ReadonlyArray"): type is TypeReference => {
    if (!type.isTypeReference() || getTupleTarget(type) !== undefined) return false;
    if (!checker.isArrayType(type)) return false;
    const sym = getOwnerSymbol(type);
    return sym?.name === name && hasDefaultLibraryDeclaration(sym);
  };

  const isMutableArrayType = (type: Type): type is TypeReference => isDefaultLibArrayType(type, "Array");
  const isReadonlyArrayType = (type: Type): type is TypeReference => isDefaultLibArrayType(type, "ReadonlyArray");

  const isMutableTupleType = (type: Type): boolean => {
    const tt = getTupleTarget(type);
    return tt !== undefined && !tt.readonly;
  };

  const isReadonlyTupleType = (type: Type): boolean => {
    const tt = getTupleTarget(type);
    return tt !== undefined && tt.readonly;
  };

  const getTupleLayout = (
    type: Type,
  ):
    | {
        readonly tt: TupleType;
        readonly args: readonly (Type | undefined)[];
        readonly flags: readonly ElementFlags[];
        readonly firstVar: number;
      }
    | undefined => {
    const tt = getTupleTarget(type);
    if (!tt || !type.isTypeReference()) return undefined;
    const args = safeGetTypeArguments(type);
    const flags = tt.elementFlags ?? [];
    const firstVar = flags.findIndex(
      (f) => (f & (ElementFlags.Rest | ElementFlags.Variadic)) !== 0,
    );
    return { tt, args, flags, firstVar };
  };

  const isVariadicOnlyMutableTuple = (type: Type): boolean => {
    const layout = getTupleLayout(type);
    return (
      layout !== undefined &&
      !layout.tt.readonly &&
      layout.flags.length === 1 &&
      ((layout.flags[0] ?? 0) & ElementFlags.Rest) !== 0
    );
  };

  const hasMutableTupleConstituent = (type: Type): boolean => {
    if (isMutableTupleType(type)) return !isVariadicOnlyMutableTuple(type);
    if (type.isIntersectionType()) {
      return (type.getTypes() ?? []).some(hasMutableTupleConstituent);
    }
    return false;
  };

  const extendsMutableArray = (type: Type, seen = new Set<number>()): boolean => {
    if (seen.has(type.id)) return false;
    seen.add(type.id);
    return isMutableArrayType(type) || getBaseTypesOf(type).some((b) => extendsMutableArray(b, seen));
  };

  const getMutableArrayElementType = (type: Type, seen = new Set<number>()): Type | undefined => {
    if (seen.has(type.id)) return undefined;
    seen.add(type.id);
    if (isMutableArrayType(type)) return safeGetTypeArguments(type)[0];
    if (type.isIntersectionType()) {
      for (const sm of type.getTypes() ?? []) {
        const e = getMutableArrayElementType(sm, seen);
        if (e) return e;
      }
      return undefined;
    }
    if (extendsMutableArray(type)) {
      for (const b of getBaseTypesOf(type)) {
        const e = getMutableArrayElementType(b, seen);
        if (e) return e;
      }
      for (const idx of checker.getIndexInfosOfType(type)) {
        if ((idx.keyType.flags & TypeFlags.Number) !== 0) return idx.valueType;
      }
    }
    return undefined;
  };

  const CHECK_FLAGS_READONLY = 1 << 3;
  const CHECK_FLAGS_SYNTHETIC = (1 << 1) | (1 << 2);
  const CHECK_FLAGS_MAPPED = 1 << 18;

  const isReadonlyPropertySymbol = (prop: TsSymbol): boolean => {
    if ((prop.checkFlags & CHECK_FLAGS_READONLY) !== 0) return true;
    // Mapped/synthetic symbols encode final readonly status in CheckFlags.Readonly (even when `-readonly` strips an underlying decl modifier).
    if ((prop.checkFlags & (CHECK_FLAGS_MAPPED | CHECK_FLAGS_SYNTHETIC)) !== 0) return false;
    return prop.declarations.some((d) => {
      const r = d.resolve();
      if (!r) return false;
      const mods = (r as { readonly modifiers?: readonly Node[] }).modifiers;
      if (mods?.some((m) => m.kind === SyntaxKind.ReadonlyKeyword)) return true;
      return (
        r.kind === SyntaxKind.GetAccessor &&
        !prop.declarations.some((od) => od.kind === SyntaxKind.SetAccessor)
      );
    });
  };

  const isOwnedStructType = (t: Type): boolean => {
    if (t.isUnionType()) return false;
    const aliasSym = t.getAliasSymbol();
    if (aliasSym?.name === "OwnedStruct" && aliasSym.declarations.some((d) => host.isTriadCorePath(d.path))) {
      return true;
    }
    if ((t.flags & (TypeFlags.Object | TypeFlags.Intersection)) !== 0) {
      const marker = checker.getPropertyOfType(t, "__triadOwnedStruct");
      if (marker && marker.declarations.some((d) => host.isTriadCorePath(d.path))) {
        return true;
      }
    }
    return false;
  };

  const isOwnedStructMetaProp = (prop: TsSymbol): boolean => {
    if (prop.name === "__triadOwnedStruct" || prop.name === "dispose") return true;
    if (prop.name.startsWith("__@dispose") || prop.name === "[Symbol.dispose]") return true;
    return (
      prop.declarations.length > 0 &&
      prop.declarations.every((d) => host.isTriadCorePath(d.path) || isFromDefaultLibrary(d))
    );
  };

  const containsMutableArrayOrTuple = makeCachedTypePredicate((root, seen, cache) => {
    const visit = (t: Type): boolean => {
      if ((t.flags & PRIMITIVE_OR_BOTTOM_FLAGS) !== 0 || isErrorType(t)) return false;
      const hit = cache.get(t.id);
      if (hit !== undefined) return hit;
      if (seen.has(t.id)) return false;
      seen.add(t.id);
      if (isMutableArrayType(t) || isMutableTupleType(t) || isOwnedStructType(t)) return true;
      if (t.isUnionType() || t.isIntersectionType()) {
        return (t.getTypes() ?? []).some(visit);
      }
      if (isWrapperType(t)) {
        const base = checker.getBaseConstraintOfType(t);
        if (base && visit(base)) return true;
        if (t.isConditionalType()) {
          return visit(t.getTrueType()) || visit(t.getFalseType());
        }
        return false;
      }
      if ((t.flags & TypeFlags.Object) !== 0) {
        return someObjectChildType(t, { includeSignatures: "full" }, visit);
      }
      return false;
    };
    return visit(root);
  });

  const getSourcePropTypeForKey = (source: Type, name: string): Type | undefined => {
    const prop = checker.getPropertyOfType(source, name);
    if (prop) return safeGetTypeOfSymbol(prop);
    const numVal = parseCanonicalNumericKey(name);
    for (const idx of checker.getIndexInfosOfType(source)) {
      if (numVal !== undefined && (idx.keyType.flags & (TypeFlags.Number | TypeFlags.String)) !== 0) {
        return idx.valueType;
      }
      if ((idx.keyType.flags & TypeFlags.String) !== 0) {
        return idx.valueType;
      }
    }
    return undefined;
  };

  const unwrapPromiseOnce = (type: Type): Type => {
    let cur = type;
    const seen = new Set<number>();
    while (!seen.has(cur.id)) {
      seen.add(cur.id);
      if (cur.isTypeReference()) {
        const targetSym = cur.getTarget().getSymbol() ?? cur.getSymbol();
        if (isBuiltinPromiseSymbol(targetSym)) {
          const arg = safeGetTypeArguments(cur)[0];
          if (arg) {
            cur = arg;
            continue;
          }
        }
      }
      break;
    }
    return cur;
  };

  // --- Core mutable array & mutable tuple variance check (E2005) ---

  const getSignatureParamLayout = (
    sig: Signature,
  ): { readonly fixedCount: number; readonly hasUnboundedRest: boolean } => {
    if (!sig.hasRestParameter) {
      return { fixedCount: sig.parameters.length, hasUnboundedRest: false };
    }
    const lead = Math.max(0, sig.parameters.length - 1);
    const params = sig.getParameters();
    const last = params[params.length - 1];
    const restType = last ? safeGetTypeOfSymbol(last) : undefined;
    const fixedTupleLen = restType ? getFixedTupleLength(restType) : undefined;
    if (fixedTupleLen !== undefined) {
      return { fixedCount: lead + fixedTupleLen, hasUnboundedRest: false };
    }
    return { fixedCount: lead, hasUnboundedRest: true };
  };

  const checkSignaturePairVariance = (
    sSig: Signature,
    tSig: Signature,
    seen: Set<string>,
  ): VarianceViolation | undefined => {
    const sRet = checker.getReturnTypeOfSignature(sSig);
    const tRet = checker.getReturnTypeOfSignature(tSig);
    if (sRet && tRet) {
      const rv = findMutableVarianceViolation(sRet, tRet, seen, undefined, "nested");
      if (rv) return rv;
    }
    const sThis = sSig.getThisParameter();
    const tThis = tSig.getThisParameter();
    if (sThis && tThis) {
      const sThisType = safeGetTypeOfSymbol(sThis);
      const tThisType = safeGetTypeOfSymbol(tThis);
      if (sThisType && tThisType) {
        const tv = findMutableVarianceViolation(
          tThisType,
          sThisType,
          seen,
          undefined,
          "contravariant-param",
        );
        if (tv) return { ...tv, position: "contravariant-param" };
      }
    }
    const sLay = getSignatureParamLayout(sSig);
    const tLay = getSignatureParamLayout(tSig);
    const maxParams = Math.max(
      sLay.fixedCount + (sLay.hasUnboundedRest ? 1 : 0),
      tLay.fixedCount + (tLay.hasUnboundedRest ? 1 : 0),
    );
    for (let i = 0; i < maxParams; i++) {
      const sParam =
        i < sLay.fixedCount || sLay.hasUnboundedRest
          ? checker.getParameterType(sSig, i)
          : undefined;
      const tParam =
        i < tLay.fixedCount || tLay.hasUnboundedRest
          ? checker.getParameterType(tSig, i)
          : undefined;
      if (sParam && tParam) {
        // Contravariant parameter position: caller passes `tParam` into `sParam`.
        const pv = findMutableVarianceViolation(
          tParam,
          sParam,
          seen,
          undefined,
          "contravariant-param",
        );
        if (pv) return { ...pv, position: "contravariant-param" };
      }
    }
    return undefined;
  };

  const isExactConstituentMatch = (source: Type, tm: Type): boolean => {
    if (safeIsAssignableTo(tm, source)) return true;
    if (isMutableArrayType(tm) || isMutableTupleType(tm)) return true;
    if (source.isIntersectionType()) {
      return (source.getTypes() ?? []).some((sm) => safeIsAssignableTo(tm, sm));
    }
    return false;
  };

  const findMutableVarianceViolation = (
    source: Type,
    target: Type,
    seen = new Set<string>(),
    excludedTargetProps?: ReadonlySet<string>,
    position: VariancePosition = "direct",
  ): VarianceViolation | undefined => {
    if (source.id === target.id) return undefined;
    if (isErrorType(source) || isErrorType(target) || isAnyType(source) || isAnyType(target)) {
      return undefined;
    }
    if ((source.flags & TypeFlags.Never) !== 0 || (target.flags & TypeFlags.Unknown) !== 0) {
      return undefined;
    }
    if (!containsMutableArrayOrTuple(target)) {
      return undefined;
    }

    const exclSuffix =
      excludedTargetProps && excludedTargetProps.size > 0
        ? `:${[...excludedTargetProps].sort().join(",")}`
        : "";
    const key = `${source.id}:${target.id}${exclSuffix}`;
    if (seen.has(key)) return undefined;
    seen.add(key);

    if (excludedTargetProps === undefined && !safeIsAssignableTo(source, target)) {
      return undefined;
    }

    if (source.isUnionType()) {
      for (const sm of source.getTypes() ?? []) {
        const v = findMutableVarianceViolation(sm, target, seen, excludedTargetProps, position);
        if (v) return v;
      }
      return undefined;
    }

    if (target.isUnionType()) {
      let firstViolation: VarianceViolation | undefined;
      for (const tm of target.getTypes() ?? []) {
        if (excludedTargetProps === undefined && !safeIsAssignableTo(source, tm)) {
          continue;
        }
        const v = findMutableVarianceViolation(source, tm, seen, excludedTargetProps, position);
        if (!v && excludedTargetProps === undefined && isExactConstituentMatch(source, tm)) {
          return undefined;
        }
        if (v && !firstViolation) firstViolation = v;
      }
      return firstViolation;
    }

    if (isOwnedStructType(target)) {
      if (isOwnedStructType(source)) {
        const nestedPos: VariancePosition =
          position === "contravariant-param" ? "contravariant-param" : "nested";
        for (const tProp of checker.getPropertiesOfType(target)) {
          if (excludedTargetProps?.has(tProp.name) || isOwnedStructMetaProp(tProp)) continue;
          const sProp = checker.getPropertyOfType(source, tProp.name);
          if (!sProp) continue;
          if (isReadonlyPropertySymbol(sProp) && !isReadonlyPropertySymbol(tProp)) {
            return {
              kind: "owned-struct-readonly",
              source: checker.typeToString(source),
              target: checker.typeToString(target),
              position,
              field: tProp.name,
            };
          }
          const tPropType = safeGetTypeOfSymbol(tProp);
          const sPropType = safeGetTypeOfSymbol(sProp);
          if (tPropType && sPropType && containsMutableArrayOrTuple(tPropType)) {
            const pv = findMutableVarianceViolation(sPropType, tPropType, seen, undefined, nestedPos);
            if (pv) return pv;
          }
        }
      }
      return undefined;
    }

    if (target.isIntersectionType()) {
      for (const tm of target.getTypes() ?? []) {
        const v = findMutableVarianceViolation(source, tm, seen, excludedTargetProps, position);
        if (v) return v;
      }
      return undefined;
    }

    if (isMutableArrayType(target)) {
      const tElem = safeGetTypeArguments(target)[0];
      if (tElem && isAnyType(tElem)) return undefined;
      const targetStr = checker.typeToString(target);
      if (hasMutableTupleConstituent(source)) {
        if (!safeIsAssignableTo(target, source)) {
          return {
            kind: "mutable-tuple-covariance",
            source: checker.typeToString(source),
            target: targetStr,
            position,
          };
        }
        return undefined;
      }
      const sElem = getMutableArrayElementType(source);
      if (tElem && sElem) {
        if (
          !safeIsAssignableTo(tElem, sElem) ||
          findMutableVarianceViolation(sElem, tElem, seen, undefined, "nested") !== undefined
        ) {
          return {
            kind: "mutable-array-covariance",
            source: checker.typeToString(source),
            target: targetStr,
            position,
          };
        }
        return undefined;
      }
      if (!safeIsAssignableTo(target, source)) {
        return {
          kind: isMutableTupleType(source)
            ? "mutable-tuple-covariance"
            : "mutable-array-covariance",
          source: checker.typeToString(source),
          target: targetStr,
          position,
        };
      }
      return undefined;
    }

    if (isMutableTupleType(target)) {
      if (source.isIntersectionType()) {
        for (const sm of source.getTypes() ?? []) {
          if (isMutableTupleType(sm) && safeIsAssignableTo(sm, target)) {
            if (safeIsAssignableTo(target, sm)) return undefined;
            return {
              kind: "mutable-tuple-covariance",
              source: checker.typeToString(sm),
              target: checker.typeToString(target),
              position,
            };
          }
        }
      }
      if (!safeIsAssignableTo(target, source)) {
        return {
          kind: "mutable-tuple-covariance",
          source: checker.typeToString(source),
          target: checker.typeToString(target),
          position,
        };
      }
      return undefined;
    }

    if (source.isIntersectionType()) {
      for (const sm of source.getTypes() ?? []) {
        if (excludedTargetProps !== undefined || safeIsAssignableTo(sm, target)) {
          const v = findMutableVarianceViolation(sm, target, seen, excludedTargetProps, position);
          if (v) return v;
        }
      }
    }

    const nestedPos: VariancePosition =
      position === "contravariant-param" ? "contravariant-param" : "nested";

    if (isReadonlyArrayType(target)) {
      const tElem = safeGetTypeArguments(target)[0];
      if (tElem) {
        for (const sElem of getIterableElementTypes(source, 0, true)) {
          const v = findMutableVarianceViolation(sElem, tElem, seen, undefined, nestedPos);
          if (v) return v;
        }
      }
      return undefined;
    }

    if (isReadonlyTupleType(target) && target.isTypeReference()) {
      // shortcut: trailing fixed elements after a rest element in variadic tuples are not individually aligned.
      const tLayout = getTupleLayout(target)!;
      const leadEnd = tLayout.firstVar >= 0 ? tLayout.firstVar : tLayout.args.length;
      for (let i = 0; i < leadEnd; i++) {
        const tArg = tLayout.args[i];
        if (!tArg) continue;
        for (const sElem of getIterableElementTypes(source, i, false)) {
          const v = findMutableVarianceViolation(sElem, tArg, seen, undefined, nestedPos);
          if (v) return v;
        }
      }
      if (tLayout.firstVar >= 0 && tLayout.firstVar === tLayout.args.length - 1) {
        const tArg = tLayout.args[tLayout.firstVar];
        if (tArg) {
          const f = tLayout.flags[tLayout.firstVar] ?? 0;
          const tTargets =
            (f & ElementFlags.Variadic) !== 0 ? getIterableElementTypes(tArg, 0, true) : [tArg];
          for (const sElem of getIterableElementTypes(source, tLayout.firstVar, true)) {
            for (const tv of tTargets) {
              const v = findMutableVarianceViolation(sElem, tv, seen, undefined, nestedPos);
              if (v) return v;
            }
          }
        }
      }
      return undefined;
    }

    if (target.isTypeReference()) {
      const tSym = target.getTarget().getSymbol() ?? target.getSymbol();
      if (tSym && isPureDefaultLibrarySymbol(tSym)) {
        const tArgs = safeGetTypeArguments(target);
        if (isBuiltinPromiseSymbol(tSym)) {
          const tInner = tArgs[0];
          if (tInner) {
            const sInner = unwrapPromiseOnce(source);
            if (sInner.id !== source.id) {
              return findMutableVarianceViolation(sInner, tInner, seen, undefined, nestedPos);
            }
          }
          return undefined;
        }
        if (tSym.name === "ReadonlyMap" || tSym.name === "Map") {
          if (source.isTypeReference()) {
            const sSym = source.getTarget().getSymbol() ?? source.getSymbol();
            if (
              sSym &&
              isPureDefaultLibrarySymbol(sSym) &&
              (sSym.name === "Map" || sSym.name === "ReadonlyMap")
            ) {
              const sArgs = safeGetTypeArguments(source);
              for (let i = 0; i < 2; i++) {
                if (sArgs[i] && tArgs[i]) {
                  const v = findMutableVarianceViolation(sArgs[i]!, tArgs[i]!, seen, undefined, nestedPos);
                  if (v) return v;
                }
              }
            }
          }
          return undefined;
        }
        // shortcut: WeakMap/WeakSet/WeakRef and Generator TReturn/TNext are not variance-checked.
        if (COVARIANT_ITERABLE_LIB_NAMES.has(tSym.name)) {
          const tElem = tArgs[0];
          if (source.isTypeReference()) {
            const sSym = source.getTarget().getSymbol() ?? source.getSymbol();
            if (
              sSym &&
              isPureDefaultLibrarySymbol(sSym) &&
              COVARIANT_ITERABLE_LIB_NAMES.has(sSym.name)
            ) {
              const sArgs = safeGetTypeArguments(source);
              if (tElem && sArgs[0]) {
                return findMutableVarianceViolation(sArgs[0]!, tElem, seen, undefined, nestedPos);
              }
              return undefined;
            }
          }
          if (tElem) {
            const elems = ASYNC_ITERABLE_LIB_NAMES.has(tSym.name)
              ? getAsyncIterableElementTypes(source)
              : getIterableElementTypes(source, 0, true);
            for (const sElem of elems) {
              const v = findMutableVarianceViolation(sElem, tElem, seen, undefined, nestedPos);
              if (v) return v;
            }
          }
          return undefined;
        }
        return undefined;
      }
    }

    if (isWrapperType(source)) {
      const base = checker.getBaseConstraintOfType(source);
      if (base && base.id !== source.id) {
        return findMutableVarianceViolation(base, target, seen, excludedTargetProps, position);
      }
      return undefined;
    }

    if ((target.flags & TypeFlags.Object) !== 0) {
      if (target.isClassOrInterface() && isPureDefaultLibrarySymbol(target.getSymbol())) {
        return undefined;
      }
      // shortcut: uninstantiated generic mapped types (`Record<K, Sub[]>`) and multi-overload source disambiguation are omitted.
      for (const kind of [SignatureKind.Call, SignatureKind.Construct]) {
        const tSigs = checker.getSignaturesOfType(target, kind);
        const sSigs = checker.getSignaturesOfType(source, kind);
        if (tSigs.length === 0 || sSigs.length === 0) continue;
        for (const tSig of tSigs) {
          let firstViolation: VarianceViolation | undefined;
          let anyClean = false;
          for (const sSig of sSigs) {
            const sv = checkSignaturePairVariance(sSig, tSig, seen);
            if (!sv) {
              anyClean = true;
              break;
            }
            if (!firstViolation) firstViolation = sv;
          }
          if (!anyClean && firstViolation) return firstViolation;
        }
      }
      const isNamedClassOrIface =
        target.isClassOrInterface() ||
        (target.isTypeReference() && target.getTarget().isClassOrInterface());
      const ownerSym = target.isTypeReference()
        ? (target.getTarget().getSymbol() ?? target.getSymbol())
        : target.getSymbol();
      for (const tProp of checker.getPropertiesOfType(target)) {
        if (excludedTargetProps?.has(tProp.name)) continue;
        if (isNamedClassOrIface) {
          const parent = tProp.getParent();
          if (parent && parent !== ownerSym && isPureDefaultLibrarySymbol(parent)) continue;
        }
        const tPropType = safeGetTypeOfSymbol(tProp);
        if (!tPropType || !containsMutableArrayOrTuple(tPropType)) continue;
        const sPropType = getSourcePropTypeForKey(source, tProp.name);
        if (sPropType) {
          const pv = findMutableVarianceViolation(sPropType, tPropType, seen, undefined, nestedPos);
          if (pv) return pv;
        }
      }
      const tIdxInfos = checker.getIndexInfosOfType(target);
      if (tIdxInfos.length > 0) {
        const sIsNamed =
          source.isClassOrInterface() ||
          (source.isTypeReference() && source.getTarget().isClassOrInterface());
        const sOwner = source.isTypeReference()
          ? (source.getTarget().getSymbol() ?? source.getSymbol())
          : source.getSymbol();
        for (const tIdx of tIdxInfos) {
          if (!containsMutableArrayOrTuple(tIdx.valueType)) continue;
          const isStrIdx = (tIdx.keyType.flags & TypeFlags.String) !== 0;
          const isNumIdx = (tIdx.keyType.flags & TypeFlags.Number) !== 0;
          for (const sProp of checker.getPropertiesOfType(source)) {
            if (excludedTargetProps?.has(sProp.name)) continue;
            if (sIsNamed) {
              const parent = sProp.getParent();
              if (parent && parent !== sOwner && isPureDefaultLibrarySymbol(parent)) continue;
            }
            const matchesKey =
              isStrIdx || (isNumIdx && parseCanonicalNumericKey(sProp.name) !== undefined);
            if (!matchesKey) continue;
            const sPropType = safeGetTypeOfSymbol(sProp);
            if (sPropType) {
              const pv = findMutableVarianceViolation(
                sPropType,
                tIdx.valueType,
                seen,
                undefined,
                nestedPos,
              );
              if (pv) return pv;
            }
          }
          for (const sIdx of checker.getIndexInfosOfType(source)) {
            if (safeIsAssignableTo(sIdx.keyType, tIdx.keyType)) {
              const iv = findMutableVarianceViolation(
                sIdx.valueType,
                tIdx.valueType,
                seen,
                undefined,
                nestedPos,
              );
              if (iv) return iv;
            }
          }
        }
      }
    }

    return undefined;
  };

  // --- Target extraction helpers (LHS, destructuring, calls, returns, yields, heritage) ---

  const getSetterParamTypeOfSymbol = (prop: TsSymbol): Type | undefined => {
    for (const dh of prop.declarations) {
      if (dh.kind !== SyntaxKind.SetAccessor) continue;
      const resolved = dh.resolve() as ast.SetAccessorDeclaration | undefined;
      const param = resolved?.parameters[0];
      if (!param) continue;
      const pt = param.type ? safeGetTypeFromTypeNode(param.type) : safeGetTypeAtLocation(param);
      if (pt && !isErrorType(pt)) return pt;
    }
    return undefined;
  };

  const isNullishAssignLhs = (node: Node): boolean => {
    let cur = node;
    while (cur.parent?.kind === SyntaxKind.ParenthesizedExpression) {
      cur = cur.parent;
    }
    const p = cur.parent;
    return (
      p?.kind === SyntaxKind.BinaryExpression &&
      (p as ast.BinaryExpression).left === cur &&
      (p as ast.BinaryExpression).operatorToken.kind === SyntaxKind.QuestionQuestionEqualsToken
    );
  };

  // shortcut: generic asymmetric setters (`set xs(v: T[])`) are not manually substituted via targetSubst.
  const getDeclaredTargetType = (lhsExpr: Node): Type | undefined => {
    const cur = unwrapParens(lhsExpr);
    if (cur.kind === SyntaxKind.Identifier) {
      const sym = checker.getSymbolAtLocation(cur);
      if (sym) {
        const symType = safeGetTypeOfSymbol(sym);
        if (symType && !isErrorType(symType)) return symType;
      }
    } else if (cur.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = cur as ast.PropertyAccessExpression;
      const baseType = getDeclaredTargetType(pa.expression);
      if (baseType) {
        const prop = getPropertyOfType(baseType, pa.name.text);
        if (prop) {
          if (prop.declarations.some((d) => d.kind === SyntaxKind.SetAccessor)) {
            if (isNullishAssignLhs(pa)) {
              const setPt = getSetterParamTypeOfSymbol(prop);
              if (setPt) return setPt;
            }
            const locType = safeGetTypeAtLocation(pa);
            if (locType && !isErrorType(locType)) return locType;
            const setPt = getSetterParamTypeOfSymbol(prop);
            if (setPt) return setPt;
          }
          const propType = safeGetTypeOfSymbol(prop);
          if (propType && !isErrorType(propType)) return propType;
        }
      }
    }
    return safeGetTypeAtLocation(cur);
  };

  const getTargetPropertyTypes = (
    targetType: Type,
    propName: string,
    out: Type[] = [],
    seen = new Set<number>(),
  ): readonly Type[] => {
    const nn = getNonNullableType(targetType);
    if (seen.has(nn.id)) return out;
    seen.add(nn.id);
    if (isWrapperType(nn)) {
      const base = checker.getBaseConstraintOfType(nn);
      return base ? getTargetPropertyTypes(base, propName, out, seen) : out;
    }
    if (nn.isUnionType() || nn.isIntersectionType()) {
      for (const m of nn.getTypes() ?? []) getTargetPropertyTypes(m, propName, out, seen);
      return out;
    }
    if ((nn.flags & TypeFlags.Object) === 0) return out;
    const prop = checker.getPropertyOfType(nn, propName);
    if (prop) {
      const pt = safeGetTypeOfSymbol(prop);
      if (pt) out.push(pt);
      return out;
    }
    const numVal = parseCanonicalNumericKey(propName);
    for (const idx of checker.getIndexInfosOfType(nn)) {
      if (numVal !== undefined && (idx.keyType.flags & (TypeFlags.Number | TypeFlags.String)) !== 0) {
        out.push(idx.valueType);
      } else if ((idx.keyType.flags & TypeFlags.String) !== 0) {
        out.push(idx.valueType);
      }
    }
    return out;
  };

  const getTargetComputedPropertyTypes = (
    targetType: Type,
    keyType: Type,
    out: Type[] = [],
    seen = new Set<number>(),
  ): readonly Type[] => {
    const nn = getNonNullableType(targetType);
    const keyNn = getNonNullableType(keyType);
    if (keyNn.isStringLiteralType()) return getTargetPropertyTypes(nn, keyNn.value, out, seen);
    if (keyNn.isNumberLiteralType()) return getTargetPropertyTypes(nn, String(keyNn.value), out, seen);
    if (keyNn.isUnionType()) {
      for (const km of keyNn.getTypes() ?? []) {
        getTargetComputedPropertyTypes(nn, km, out, new Set(seen));
      }
      return out;
    }
    if (seen.has(nn.id)) return out;
    seen.add(nn.id);
    if (nn.isUnionType() || nn.isIntersectionType()) {
      for (const m of nn.getTypes() ?? []) getTargetComputedPropertyTypes(m, keyNn, out, seen);
      return out;
    }
    if ((nn.flags & TypeFlags.Object) === 0) return out;
    const isNumKey = (keyNn.flags & TypeFlags.NumberLike) !== 0;
    for (const idx of checker.getIndexInfosOfType(nn)) {
      if (
        safeIsAssignableTo(keyNn, idx.keyType) ||
        (isNumKey && (idx.keyType.flags & TypeFlags.String) !== 0)
      ) {
        out.push(idx.valueType);
      }
    }
    return out;
  };

  const getTargetArrayElementTypes = (
    targetType: Type,
    index: number,
    isRest = false,
  ): readonly Type[] => {
    const out: Type[] = [];
    const seen = new Set<number>();
    const visit = (t: Type): void => {
      const nn = getNonNullableType(t);
      if (seen.has(nn.id)) return;
      seen.add(nn.id);
      if (isWrapperType(nn)) {
        const base = checker.getBaseConstraintOfType(nn);
        if (base) visit(base);
        return;
      }
      if (nn.isUnionType() || nn.isIntersectionType()) {
        for (const m of nn.getTypes() ?? []) visit(m);
        return;
      }
      const layout = getTupleLayout(nn);
      if (layout) {
        if (
          layout.firstVar >= 0 &&
          layout.firstVar < layout.flags.length - 1 &&
          (isRest || index >= layout.firstVar)
        ) {
          return;
        }
        collectIterableElementTypes(nn, index, isRest, out);
      } else if (nn.isTypeReference() && (checker.isArrayType(nn) || checker.isArrayLikeType(nn))) {
        collectIterableElementTypes(nn, index, isRest, out);
      } else if (nn.isTypeReference()) {
        const sym = getOwnerSymbol(nn);
        if (sym && isPureDefaultLibrarySymbol(sym) && COVARIANT_ITERABLE_LIB_NAMES.has(sym.name)) {
          const elemArg = safeGetTypeArguments(nn)[0];
          if (elemArg) out.push(elemArg);
        }
      }
    };
    visit(targetType);
    return out;
  };

  const computeCallArgumentTargets = (
    sig: Signature,
    args: readonly Node[],
    isSkippableArg?: (arg: Node) => boolean,
  ): readonly (CallArgTarget | undefined)[] => {
    const out: (CallArgTarget | undefined)[] = [];
    let paramPos = 0;
    for (const arg of args) {
      if (arg.kind === SyntaxKind.SpreadElement) {
        const spreadType = safeGetTypeAtLocation((arg as ast.SpreadElement).expression);
        const tt = spreadType ? getTupleTarget(spreadType) : undefined;
        const isFixedTuple =
          tt !== undefined &&
          tt.elementFlags.every((f) => (f & (ElementFlags.Rest | ElementFlags.Variadic)) === 0);
        if (isFixedTuple) {
          const len = tt.elementFlags.length;
          const elemTargets: (Type | undefined)[] = [];
          for (let k = 0; k < len; k++) {
            elemTargets.push(checker.getParameterType(sig, paramPos + k));
          }
          out.push({ kind: "spread-fixed", elemTargets });
          paramPos += len;
        } else {
          const elemTarget = checker.getParameterType(sig, paramPos);
          out.push(elemTarget ? { kind: "spread-rest", elemTarget } : undefined);
          paramPos += 1;
        }
      } else if (isSkippableArg?.(arg)) {
        out.push(undefined);
        paramPos += 1;
      } else {
        const pt = checker.getParameterType(sig, paramPos);
        out.push(pt ? { kind: "normal", target: pt } : undefined);
        paramPos += 1;
      }
    }
    return out;
  };

  const getCallVarianceTargets = (
    callNode: ast.CallExpression | ast.NewExpression,
    args: readonly Node[],
    includeThis: boolean,
    isSkippableArg?: (arg: Node) => boolean,
  ): CallVarianceTargets => {
    const needsArgs = args.some((a) => a.kind === SyntaxKind.SpreadElement || !isSkippableArg?.(a));
    if (!includeThis && !needsArgs) return { argTargets: [] };
    const sig = checker.getResolvedSignature(callNode);
    if (!sig) return { argTargets: [] };
    const thisParam = includeThis ? sig.getThisParameter() : undefined;
    const thisTarget = thisParam ? safeGetTypeOfSymbol(thisParam) : undefined;
    const argTargets = needsArgs ? computeCallArgumentTargets(sig, args, isSkippableArg) : [];
    return {
      ...(thisTarget ? { thisTarget } : {}),
      argTargets,
    };
  };

  const getClassHeritageInfo = (classNode: ast.ClassLikeDeclaration): ClassHeritageInfo => {
    let clsType: Type | undefined;
    if (classNode.name) {
      const s = checker.getSymbolAtLocation(classNode.name);
      clsType = s ? checker.getDeclaredTypeOfSymbol(s) : undefined;
    } else {
      const ctorType = safeGetTypeAtLocation(classNode);
      const csig = ctorType ? checker.getSignaturesOfType(ctorType, SignatureKind.Construct)[0] : undefined;
      clsType = csig ? checker.getReturnTypeOfSignature(csig) : undefined;
    }
    const baseTypes: Type[] = [];
    const seenBase = new Set<number>();
    const addBase = (t: Type | undefined): void => {
      if (!t || isErrorType(t) || isAnyType(t) || seenBase.has(t.id)) return;
      seenBase.add(t.id);
      baseTypes.push(t);
    };
    if (clsType && !isErrorType(clsType) && clsType.isClassOrInterface()) {
      for (const b of checker.getBaseTypes(clsType)) addBase(b);
    }
    const heritageTypes: { readonly expr: ast.ExpressionWithTypeArguments; readonly type: Type }[] = [];
    for (const hc of classNode.heritageClauses ?? []) {
      for (const expr of hc.types) {
        const bt = safeGetTypeAtLocation(expr);
        if (!bt || isErrorType(bt) || isAnyType(bt)) continue;
        heritageTypes.push({ expr, type: bt });
        if (hc.token === SyntaxKind.ImplementsKeyword) addBase(bt);
      }
    }
    return {
      ...(clsType && !isErrorType(clsType) ? { clsType } : {}),
      baseTypes,
      heritageTypes,
    };
  };

  const getClassInheritedViolations = (
    info: ClassHeritageInfo,
    checkedMemberNames: ReadonlySet<string>,
  ): readonly ClassHeritageViolation[] => {
    const out: ClassHeritageViolation[] = [];
    const clsType = info.clsType;
    if (!clsType) return out;
    for (const { expr, type: bt } of info.heritageTypes) {
      if (!containsMutableArrayOrTuple(bt)) continue;
      const btOwner = bt.isTypeReference() ? (bt.getTarget().getSymbol() ?? bt.getSymbol()) : bt.getSymbol();
      const btIsNamed =
        bt.isClassOrInterface() || (bt.isTypeReference() && bt.getTarget().isClassOrInterface());
      for (const baseProp of checker.getPropertiesOfType(bt)) {
        if (checkedMemberNames.has(baseProp.name)) continue;
        if (btIsNamed) {
          const parent = baseProp.getParent();
          if (parent && parent !== btOwner && isPureDefaultLibrarySymbol(parent)) continue;
        }
        const baseType = safeGetTypeOfSymbol(baseProp);
        if (!baseType || !containsMutableArrayOrTuple(baseType)) continue;
        const derivedProp = checker.getPropertyOfType(clsType, baseProp.name);
        if (!derivedProp) continue;
        const derivedType = safeGetTypeOfSymbol(derivedProp);
        if (!derivedType) continue;
        const v = findMutableVarianceViolation(derivedType, baseType);
        if (v) {
          out.push({ reportNode: expr, violation: v });
          break;
        }
      }
    }
    return out;
  };

  const sigToContextualTarget = (sig: Signature): ContextualFunctionTargets => {
    const params: (Type | undefined)[] = [];
    const { fixedCount, hasUnboundedRest } = getSignatureParamLayout(sig);
    for (let i = 0; i < fixedCount; i++) params.push(checker.getParameterType(sig, i));
    const restElem = hasUnboundedRest ? checker.getParameterType(sig, fixedCount) : undefined;
    const returnType = checker.getReturnTypeOfSignature(sig);
    return {
      params,
      ...(restElem ? { restElem } : {}),
      ...(returnType ? { returnType } : {}),
    };
  };

  const getContextualFunctionTargets = (
    targetType: Type,
    fnType?: Type,
  ): readonly ContextualFunctionTargets[] => {
    const nn = getNonNullableType(targetType);
    const candidates = nn.isUnionType()
      ? (nn.getTypes() ?? []).filter((m) => {
          const sigs = checker.getSignaturesOfType(m, SignatureKind.Call);
          if (sigs.length === 0) return false;
          return !fnType || safeIsAssignableTo(fnType, m);
        })
      : [nn];
    const out: ContextualFunctionTargets[] = [];
    for (const c of candidates) {
      for (const sig of checker.getSignaturesOfType(c, SignatureKind.Call)) {
        out.push(sigToContextualTarget(sig));
      }
    }
    return out;
  };

  const getFunctionReturnTarget = (fnDecl: Node, isAsync: boolean): Type | undefined => {
    let raw: Type | undefined;
    const typedFn = fnDecl as ast.FunctionLikeDeclaration;
    if (typedFn.type) {
      raw = safeGetTypeFromTypeNode(typedFn.type);
    } else if (
      fnDecl.kind === SyntaxKind.ArrowFunction ||
      fnDecl.kind === SyntaxKind.FunctionExpression
    ) {
      const ctx = checker.getContextualType(fnDecl as ast.Expression);
      if (ctx) {
        const fnType = safeGetTypeAtLocation(fnDecl);
        const targets = getContextualFunctionTargets(ctx, fnType);
        if (targets.length === 1 && targets[0]!.returnType) {
          raw = targets[0]!.returnType;
        }
      }
    }
    if (!raw) {
      const sig = checker.getSignatureFromDeclaration(fnDecl);
      if (sig) raw = checker.getReturnTypeOfSignature(sig);
    }
    if (!raw || isErrorType(raw) || isAnyType(raw)) return undefined;
    return isAsync ? unwrapPromiseOnce(raw) : raw;
  };

  const getGeneratorYieldTarget = (fnDecl: Node): Type | undefined => {
    const raw = getFunctionReturnTarget(fnDecl, false);
    if (!raw || !raw.isTypeReference()) return undefined;
    const sym = raw.getTarget().getSymbol() ?? raw.getSymbol();
    if (
      sym &&
      isPureDefaultLibrarySymbol(sym) &&
      (GENERATOR_TYPE_NAMES.has(sym.name) || COVARIANT_ITERABLE_LIB_NAMES.has(sym.name))
    ) {
      return safeGetTypeArguments(raw)[0];
    }
    return undefined;
  };

  const getFreshBuiltinContainerTarget = (
    callOrNew: ast.CallExpression | ast.NewExpression,
    targetType: Type,
    unwrapSourcePromise: boolean,
  ):
    | { readonly kind: "promise"; readonly target: Type }
    | { readonly kind: "map"; readonly keyTarget?: Type; readonly valTarget?: Type }
    | { readonly kind: "set"; readonly elemTarget: Type }
    | undefined => {
    const nn = getNonNullableType(targetType);
    if (callOrNew.kind === SyntaxKind.CallExpression) {
      const callee = callOrNew.expression;
      if (
        callee.kind === SyntaxKind.PropertyAccessExpression &&
        (callee as ast.PropertyAccessExpression).name.text === "resolve"
      ) {
        const sigDecl = checker.getResolvedSignature(callOrNew)?.declaration;
        if (sigDecl && isFromDefaultLibrary(sigDecl)) {
          const ret = safeGetTypeAtLocation(callOrNew);
          if (ret && isPromiseType(ret)) {
            if (unwrapSourcePromise) return { kind: "promise", target: nn };
            if (nn.isTypeReference()) {
              const tSym = nn.getTarget().getSymbol() ?? nn.getSymbol();
              if (isBuiltinPromiseSymbol(tSym)) {
                const inner = safeGetTypeArguments(nn)[0];
                if (inner) return { kind: "promise", target: inner };
              }
            }
          }
        }
      }
      return undefined;
    }
    const sigDecl = checker.getResolvedSignature(callOrNew)?.declaration;
    if (!sigDecl || !isFromDefaultLibrary(sigDecl) || !nn.isTypeReference()) return undefined;
    const tSym = nn.getTarget().getSymbol() ?? nn.getSymbol();
    if (!tSym || !isPureDefaultLibrarySymbol(tSym)) return undefined;
    const tArgs = safeGetTypeArguments(nn);
    if (tSym.name === "Map" || tSym.name === "ReadonlyMap") {
      const ret = safeGetTypeAtLocation(callOrNew);
      const rSym = ret?.isTypeReference()
        ? (ret.getTarget().getSymbol() ?? ret.getSymbol())
        : undefined;
      if (rSym?.name === "Map") {
        return {
          kind: "map",
          ...(tArgs[0] ? { keyTarget: tArgs[0] } : {}),
          ...(tArgs[1] ? { valTarget: tArgs[1] } : {}),
        };
      }
    }
    if (tSym.name === "Set" || tSym.name === "ReadonlySet") {
      const ret = safeGetTypeAtLocation(callOrNew);
      const rSym = ret?.isTypeReference()
        ? (ret.getTarget().getSymbol() ?? ret.getSymbol())
        : undefined;
      if (rSym?.name === "Set" && tArgs[0]) {
        return { kind: "set", elemTarget: tArgs[0] };
      }
    }
    return undefined;
  };

  const getFixedTupleLength = (type: Type): number | undefined => {
    const nn = getNonNullableType(type);
    const tt = getTupleTarget(nn);
    if (!tt) return undefined;
    return tt.elementFlags.every((f) => (f & (ElementFlags.Rest | ElementFlags.Variadic)) === 0)
      ? tt.elementFlags.length
      : undefined;
  };

  const getMatchingUnionTargets = (sourceType: Type, targetType: Type): readonly Type[] => {
    const nn = getNonNullableType(targetType);
    if (!nn.isUnionType()) return [nn];
    const members = nn.getTypes() ?? [];
    const matching = members.filter((tm) => safeIsAssignableTo(sourceType, tm));
    if (matching.length === 0) return [nn];
    const exact = matching.filter(
      (tm) =>
        isExactConstituentMatch(sourceType, tm) &&
        findMutableVarianceViolation(sourceType, tm) === undefined,
    );
    return exact.length > 0 ? exact : matching;
  };

  /** Checks `Mut<OwnedStruct<...>>` invariance: widening a mutable nested `OwnedStruct` field to `readonly` is unsound under `Mut`. */
  const findOwnedStructMutInvarianceViolation = (
    source: Type,
    target: Type,
    seen = new Set<string>(),
  ): VarianceViolation | undefined => {
    if (source.id === target.id) return undefined;
    if (isErrorType(source) || isErrorType(target) || isAnyType(source) || isAnyType(target)) {
      return undefined;
    }
    const key = `${source.id}:${target.id}`;
    if (seen.has(key)) return undefined;
    seen.add(key);
    if (!isOwnedStructType(source) || !isOwnedStructType(target)) return undefined;
    for (const tProp of checker.getPropertiesOfType(target)) {
      if (isOwnedStructMetaProp(tProp)) continue;
      const sProp = checker.getPropertyOfType(source, tProp.name);
      if (!sProp) continue;
      const tPropType = safeGetTypeOfSymbol(tProp);
      const sPropType = safeGetTypeOfSymbol(sProp);
      if (!tPropType || !sPropType || !isOwnedStructType(tPropType) || !isOwnedStructType(sPropType)) {
        continue;
      }
      if (!isReadonlyPropertySymbol(tProp)) {
        const rev = findMutableVarianceViolation(tPropType, sPropType);
        if (rev?.kind === "owned-struct-readonly") {
          return {
            kind: "owned-struct-readonly",
            source: checker.typeToString(source),
            target: checker.typeToString(target),
            position: "direct",
            field: tProp.name,
          };
        }
      }
      const nested = findOwnedStructMutInvarianceViolation(sPropType, tPropType, seen);
      if (nested) {
        return {
          ...nested,
          source: checker.typeToString(source),
          target: checker.typeToString(target),
          field: nested.field ? `${tProp.name}.${nested.field}` : tProp.name,
        };
      }
    }
    return undefined;
  };

  return {
    containsMutableArrayOrTuple,
    findMutableVarianceViolation: (s: Type, t: Type, excluded?: ReadonlySet<string>) =>
      findMutableVarianceViolation(s, t, new Set<string>(), excluded, "direct"),
    findOwnedStructMutInvarianceViolation: (s: Type, t: Type) =>
      findOwnedStructMutInvarianceViolation(s, t),
    getDeclaredTargetType,
    getSetterParamTypeOfSymbol,
    getTargetPropertyTypes: (t: Type, name: string) => getTargetPropertyTypes(t, name),
    getTargetComputedPropertyTypes: (t: Type, k: Type) => getTargetComputedPropertyTypes(t, k),
    getTargetArrayElementTypes,
    getFreshBuiltinContainerTarget,
    getCallVarianceTargets,
    getClassHeritageInfo,
    getClassInheritedViolations,
    getFunctionReturnTarget,
    getGeneratorYieldTarget,
    getContextualFunctionTargets,
    getFixedTupleLength,
    getMatchingUnionTargets,
    unwrapPromiseType: unwrapPromiseOnce,
  };
}

type VarianceAnalyzer = ReturnType<typeof createVarianceAnalyzer>;

const varianceAnalyzerByHost = new WeakMap<TsProjectHost, VarianceAnalyzer>();

/** Returns the shared cached VarianceAnalyzer for `host`. */
export function getVarianceAnalyzer(host: TsProjectHost): VarianceAnalyzer {
  let analyzer = varianceAnalyzerByHost.get(host);
  if (!analyzer) {
    analyzer = createVarianceAnalyzer(host, getTypeAnalyzer(host));
    varianceAnalyzerByHost.set(host, analyzer);
  }
  return analyzer;
}
