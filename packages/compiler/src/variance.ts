// Stage 1C mutable array/tuple variance core and decoupled Math/JSON/@triad/core structural upcast checks.
// Imports tsgo types/enums exclusively via ts-host.ts (never typescript/unstable/* directly).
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
  ITERATOR_TRIPLE_LIB_NAMES,
  PRIMITIVE_OR_BOTTOM_FLAGS,
  getTypeAnalyzer,
  isWrapperType,
  type TriadCorePrimitive,
  type TypeAnalyzer,
} from "./type-analysis.ts";

export type VariancePosition = "direct" | "contravariant-param" | "nested";

export interface VarianceViolation {
  readonly kind: "mutable-array-covariance" | "mutable-tuple-covariance";
  readonly source: string;
  readonly target: string;
  readonly position: VariancePosition;
}

export type RestrictedUpcastViolation =
  | { readonly kind: "ambient"; readonly owner: "Math" | "JSON"; readonly member: "random" | "parse" }
  | { readonly kind: "core"; readonly primitive: Exclude<TriadCorePrimitive, "panic"> };

export type CallArgTarget =
  | { readonly kind: "normal"; readonly target: Type }
  | { readonly kind: "spread-rest"; readonly elemTarget: Type }
  | { readonly kind: "spread-fixed"; readonly elemTargets: readonly (Type | undefined)[] };

export interface CallVarianceTargets {
  readonly thisTarget?: Type;
  readonly argTargets: readonly (CallArgTarget | undefined)[];
  readonly restrictedConstraintViolations: readonly {
    readonly reportNode: Node;
    readonly violation: RestrictedUpcastViolation;
  }[];
}

export type ClassHeritageViolation =
  | { readonly kind: "variance"; readonly reportNode: Node; readonly violation: VarianceViolation }
  | {
      readonly kind: "restricted";
      readonly reportNode: Node;
      readonly violation: RestrictedUpcastViolation;
    };

export interface TargetTypeWithSubst {
  readonly target: Type;
  readonly subst?: ReadonlyMap<number, Type>;
}

export interface ContextualFunctionTargets {
  readonly params: readonly (Type | undefined)[];
  readonly restElem?: Type;
  readonly returnType?: Type;
}

export function createVarianceAnalyzer(host: TsProjectHost, analysis: TypeAnalyzer) {
  const {
    checker,
    isFromDefaultLibrary,
    isPureDefaultLibrarySymbol,
    hasDefaultLibraryDeclaration,
    isTriadCorePath,
    isAnyType,
    getTupleTarget,
    getDeclaredSymbolType: safeGetTypeOfSymbol,
    getTypeArguments: safeGetTypeArguments,
    getTypeAtLocation: safeGetTypeAtLocation,
    getTypeFromTypeNode: safeGetTypeFromTypeNode,
    isAssignableTo: safeIsAssignableTo,
    makeCachedTypePredicate,
    resolveAliased,
    getPropertyOfType,
  } = host;
  const {
    getUninstantiatedMappedValueType,
    someObjectChildType,
    isBuiltinPromiseSymbol,
    isPromiseType,
    pushTupleElement,
    collectIterableElementTypes,
    getIterableElementTypes,
    getAsyncIterableElementTypes,
    parseCanonicalNumericKey,
    matchesTemplateLiteralType,
    getBannedAmbientMemberTypeOwner,
    getTriadCoreMemberKind,
    getDirectCorePrimitiveProps,
  } = analysis;

  const isMutableArrayType = (type: Type): type is TypeReference => {
    if (!type.isTypeReference() || getTupleTarget(type) !== undefined) return false;
    if (!checker.isArrayType(type)) return false;
    const sym = type.getTarget().getSymbol() ?? type.getSymbol();
    return sym?.name === "Array" && hasDefaultLibraryDeclaration(sym);
  };

  const isReadonlyArrayType = (type: Type): type is TypeReference => {
    if (!type.isTypeReference() || getTupleTarget(type) !== undefined) return false;
    if (!checker.isArrayType(type)) return false;
    const sym = type.getTarget().getSymbol() ?? type.getSymbol();
    return sym?.name === "ReadonlyArray" && hasDefaultLibraryDeclaration(sym);
  };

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
        readonly lastVar: number;
        readonly trailingCount: number;
      }
    | undefined => {
    const tt = getTupleTarget(type);
    if (!tt || !type.isTypeReference()) return undefined;
    const args = safeGetTypeArguments(type);
    const flags = tt.elementFlags ?? [];
    const firstVar = flags.findIndex(
      (f) => (f & (ElementFlags.Rest | ElementFlags.Variadic)) !== 0,
    );
    let lastVar = -1;
    for (let i = flags.length - 1; i >= 0; i--) {
      if (((flags[i] ?? 0) & (ElementFlags.Rest | ElementFlags.Variadic)) !== 0) {
        lastVar = i;
        break;
      }
    }
    const trailingCount = lastVar >= 0 ? flags.length - 1 - lastVar : 0;
    return { tt, args, flags, firstVar, lastVar, trailingCount };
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
    if (isMutableArrayType(type)) return true;
    if (type.isClassOrInterface()) {
      return checker.getBaseTypes(type).some((b) => extendsMutableArray(b, seen));
    }
    if (type.isTypeReference()) {
      const tgt = type.getTarget();
      if (tgt.isClassOrInterface()) {
        return checker.getBaseTypes(tgt).some((b) => extendsMutableArray(b, seen));
      }
    }
    return false;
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
      if (type.isClassOrInterface()) {
        for (const b of checker.getBaseTypes(type)) {
          const e = getMutableArrayElementType(b, seen);
          if (e) return e;
        }
      }
      for (const idx of checker.getIndexInfosOfType(type)) {
        if ((idx.keyType.flags & TypeFlags.Number) !== 0) return idx.valueType;
      }
    }
    return undefined;
  };

  const containsMutableArrayOrTuple = makeCachedTypePredicate((root, seen, cache) => {
    const visit = (t: Type): boolean => {
      if ((t.flags & PRIMITIVE_OR_BOTTOM_FLAGS) !== 0 || isErrorType(t)) return false;
      const hit = cache.get(t.id);
      if (hit !== undefined) return hit;
      if (seen.has(t.id)) return false;
      seen.add(t.id);
      if (isMutableArrayType(t) || isMutableTupleType(t)) return true;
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

  // --- Decoupled restricted Math / JSON / @triad/core structural upcast checks (E5001/E6001/E6003) ---

  const containsRestrictedAmbientOrCore = makeCachedTypePredicate((root, seen, cache) => {
    const visit = (t: Type): boolean => {
      if ((t.flags & PRIMITIVE_OR_BOTTOM_FLAGS) !== 0 || isErrorType(t)) return false;
      const hit = cache.get(t.id);
      if (hit !== undefined) return hit;
      if (seen.has(t.id)) return false;
      seen.add(t.id);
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
      if (getTupleTarget(t) && t.isTypeReference()) {
        return safeGetTypeArguments(t).some((a) => a !== undefined && visit(a));
      }
      if ((t.flags & TypeFlags.Object) !== 0) {
        const sym = t.getSymbol();
        if (sym && (sym.name === "Math" || sym.name === "JSON") && hasDefaultLibraryDeclaration(sym)) {
          return true;
        }
        return someObjectChildType(
          t,
          {
            includeSignatures: "full",
            onProperty(prop) {
              if (
                (prop.name === "random" &&
                  hasDefaultLibraryDeclaration(prop) &&
                  prop.getParent()?.name === "Math") ||
                (prop.name === "parse" &&
                  hasDefaultLibraryDeclaration(prop) &&
                  prop.getParent()?.name === "JSON")
              ) {
                return true;
              }
              if (!isPureDefaultLibrarySymbol(prop)) {
                const resolved = resolveAliased(prop);
                if (
                  (resolved.name === "requires" ||
                    resolved.name === "ensures" ||
                    resolved.name === "invariant" ||
                    resolved.name === "test") &&
                  resolved.declarations.some((d) => isTriadCorePath(d.path))
                ) {
                  return true;
                }
              }
              return false;
            },
          },
          visit,
        );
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
      if (
        (idx.keyType.flags & TypeFlags.String) !== 0 ||
        (idx.keyType.isTemplateLiteralType() && matchesTemplateLiteralType(name, idx.keyType))
      ) {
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

  const findRestrictedValueUpcast = (
    source: Type,
    target: Type,
    seen = new Set<string>(),
    excludedTargetProps?: ReadonlySet<string>,
  ): RestrictedUpcastViolation | undefined => {
    if (source.id === target.id) return undefined;
    if (isErrorType(source) || isErrorType(target) || isAnyType(source) || isAnyType(target)) {
      return undefined;
    }
    if ((source.flags & TypeFlags.Never) !== 0) return undefined;
    if (!containsRestrictedAmbientOrCore(source) && !containsRestrictedAmbientOrCore(target)) {
      return undefined;
    }

    const exclSuffix =
      excludedTargetProps && excludedTargetProps.size > 0
        ? `:${[...excludedTargetProps].sort().join(",")}`
        : "";
    const key = `${source.id}:${target.id}${exclSuffix}`;
    if (seen.has(key)) return undefined;
    seen.add(key);

    if (source.isUnionType()) {
      for (const sm of source.getTypes() ?? []) {
        const v = findRestrictedValueUpcast(sm, target, seen, excludedTargetProps);
        if (v) return v;
      }
      return undefined;
    }

    if (target.isUnionType()) {
      let firstViolation: RestrictedUpcastViolation | undefined;
      for (const tm of target.getTypes() ?? []) {
        if (excludedTargetProps === undefined && !safeIsAssignableTo(source, tm)) continue;
        const v = findRestrictedValueUpcast(source, tm, seen, excludedTargetProps);
        if (!v) return undefined;
        if (!firstViolation) firstViolation = v;
      }
      return firstViolation;
    }

    if (getBannedAmbientMemberTypeOwner(source, "random") === "Math") {
      return getBannedAmbientMemberTypeOwner(target, "random") !== "Math"
        ? { kind: "ambient", owner: "Math", member: "random" }
        : undefined;
    }
    if (getBannedAmbientMemberTypeOwner(source, "parse") === "JSON") {
      return getBannedAmbientMemberTypeOwner(target, "parse") !== "JSON"
        ? { kind: "ambient", owner: "JSON", member: "parse" }
        : undefined;
    }

    const coreProps = getDirectCorePrimitiveProps(source);
    if (coreProps.length > 0) {
      for (const cp of coreProps) {
        if (
          getPropertyOfType(target, cp.name) !== undefined &&
          getTriadCoreMemberKind(target, cp.name) !== cp.primitive
        ) {
          return { kind: "core", primitive: cp.primitive };
        }
      }
      for (const cp of coreProps) {
        if (getTriadCoreMemberKind(target, cp.name) !== cp.primitive) {
          return { kind: "core", primitive: cp.primitive };
        }
      }
      return undefined;
    }

    if (target.isIntersectionType()) {
      for (const tm of target.getTypes() ?? []) {
        const v = findRestrictedValueUpcast(source, tm, seen, excludedTargetProps);
        if (v) return v;
      }
      return undefined;
    }
    if (source.isIntersectionType()) {
      for (const sm of source.getTypes() ?? []) {
        const v = findRestrictedValueUpcast(sm, target, seen, excludedTargetProps);
        if (v) return v;
      }
    }
    if (isWrapperType(source)) {
      const base = checker.getBaseConstraintOfType(source);
      if (base && base.id !== source.id) {
        return findRestrictedValueUpcast(base, target, seen, excludedTargetProps);
      }
      return undefined;
    }

    if (isMutableArrayType(target) || isReadonlyArrayType(target)) {
      const tElem = safeGetTypeArguments(target)[0];
      if (tElem) {
        for (const sElem of getIterableElementTypes(source, 0, true)) {
          const v = findRestrictedValueUpcast(sElem, tElem, seen);
          if (v) return v;
        }
      }
      return undefined;
    }

    if (getTupleTarget(target) !== undefined && target.isTypeReference()) {
      const tLayout = getTupleLayout(target)!;
      const leadEnd = tLayout.firstVar >= 0 ? tLayout.firstVar : tLayout.args.length;
      for (let i = 0; i < leadEnd; i++) {
        const tArg = tLayout.args[i];
        if (!tArg) continue;
        for (const sElem of getIterableElementTypes(source, i, false)) {
          const v = findRestrictedValueUpcast(sElem, tArg, seen);
          if (v) return v;
        }
      }
      if (tLayout.firstVar >= 0) {
        for (let j = tLayout.firstVar; j <= tLayout.lastVar; j++) {
          const tArg = tLayout.args[j];
          if (!tArg) continue;
          for (const sElem of getIterableElementTypes(source, tLayout.firstVar, true)) {
            const v = findRestrictedValueUpcast(sElem, tArg, seen);
            if (v) return v;
          }
        }
      }
      return undefined;
    }

    if (target.isTypeReference()) {
      const tSym = target.getTarget().getSymbol() ?? target.getSymbol();
      if (tSym && isPureDefaultLibrarySymbol(tSym)) {
        const tArgs = safeGetTypeArguments(target);
        if (isBuiltinPromiseSymbol(tSym) && tArgs[0]) {
          const sInner = unwrapPromiseOnce(source);
          return sInner.id !== source.id
            ? findRestrictedValueUpcast(sInner, tArgs[0]!, seen)
            : undefined;
        }
        if (
          (tSym.name === "Map" || tSym.name === "ReadonlyMap" || tSym.name === "WeakMap") &&
          source.isTypeReference()
        ) {
          const sArgs = safeGetTypeArguments(source);
          for (let i = 0; i < Math.min(sArgs.length, tArgs.length); i++) {
            if (sArgs[i] && tArgs[i]) {
              const v = findRestrictedValueUpcast(sArgs[i]!, tArgs[i]!, seen);
              if (v) return v;
            }
          }
          return undefined;
        }
        if (COVARIANT_ITERABLE_LIB_NAMES.has(tSym.name) && tArgs[0]) {
          for (const sElem of getIterableElementTypes(source, 0, true)) {
            const v = findRestrictedValueUpcast(sElem, tArgs[0]!, seen);
            if (v) return v;
          }
          return undefined;
        }
        return undefined;
      }
    }

    if ((target.flags & TypeFlags.Object) !== 0) {
      if (target.isClassOrInterface() && isPureDefaultLibrarySymbol(target.getSymbol())) {
        return undefined;
      }
      for (const kind of [SignatureKind.Call, SignatureKind.Construct]) {
        const tSigs = checker.getSignaturesOfType(target, kind);
        const sSigs = checker.getSignaturesOfType(source, kind);
        if (tSigs.length === 0 || sSigs.length === 0) continue;
        for (const tSig of tSigs) {
          for (const sSig of sSigs) {
            const sRet = checker.getReturnTypeOfSignature(sSig);
            const tRet = checker.getReturnTypeOfSignature(tSig);
            if (sRet && tRet) {
              const rv = findRestrictedValueUpcast(sRet, tRet, seen);
              if (rv) return rv;
            }
            const sThis = sSig.getThisParameter();
            const tThis = tSig.getThisParameter();
            if (sThis && tThis) {
              const sThisT = safeGetTypeOfSymbol(sThis);
              const tThisT = safeGetTypeOfSymbol(tThis);
              if (sThisT && tThisT) {
                const tv = findRestrictedValueUpcast(tThisT, sThisT, seen);
                if (tv) return tv;
              }
            }
            const maxParams = Math.max(sSig.parameters.length, tSig.parameters.length);
            for (let i = 0; i < maxParams; i++) {
              const sParam =
                i < sSig.parameters.length || sSig.hasRestParameter
                  ? checker.getParameterType(sSig, i)
                  : undefined;
              const tParam =
                i < tSig.parameters.length || tSig.hasRestParameter
                  ? checker.getParameterType(tSig, i)
                  : undefined;
              if (sParam && tParam) {
                const pv = findRestrictedValueUpcast(tParam, sParam, seen);
                if (pv) return pv;
              }
            }
          }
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
        if (!tPropType) continue;
        const sPropType = getSourcePropTypeForKey(source, tProp.name);
        if (sPropType) {
          const pv = findRestrictedValueUpcast(sPropType, tPropType, seen);
          if (pv) return pv;
        }
      }
      for (const tIdx of checker.getIndexInfosOfType(target)) {
        const isStrIdx = (tIdx.keyType.flags & TypeFlags.String) !== 0;
        const isNumIdx = (tIdx.keyType.flags & TypeFlags.Number) !== 0;
        for (const sProp of checker.getPropertiesOfType(source)) {
          if (excludedTargetProps?.has(sProp.name)) continue;
          const matchesKey =
            isStrIdx ||
            (isNumIdx && parseCanonicalNumericKey(sProp.name) !== undefined) ||
            (tIdx.keyType.isTemplateLiteralType() &&
              matchesTemplateLiteralType(sProp.name, tIdx.keyType));
          if (!matchesKey) continue;
          const sPropType = safeGetTypeOfSymbol(sProp);
          if (sPropType) {
            const pv = findRestrictedValueUpcast(sPropType, tIdx.valueType, seen);
            if (pv) return pv;
          }
        }
        for (const sIdx of checker.getIndexInfosOfType(source)) {
          if (safeIsAssignableTo(sIdx.keyType, tIdx.keyType)) {
            const iv = findRestrictedValueUpcast(sIdx.valueType, tIdx.valueType, seen);
            if (iv) return iv;
          }
        }
      }
    }

    return undefined;
  };

  /** Compact restricted-upcast check for constrained generic calls (e.g. `wrap(Math)`), independent of array variance. */
  const collectCallRestrictedConstraintViolations = (
    sig: Signature,
    callNode: ast.CallExpression | ast.NewExpression,
    args: readonly Node[],
  ): readonly { readonly reportNode: Node; readonly violation: RestrictedUpcastViolation }[] => {
    const targetSig = sig.target !== undefined ? sig.getTarget() : undefined;
    const tps = targetSig?.getTypeParameters();
    if (!targetSig || !tps || tps.length === 0) return [];
    const constraints = new Map<number, Type>();
    for (const tp of tps) {
      const c = checker.getBaseConstraintOfType(tp);
      if (c && !isErrorType(c) && !isAnyType(c) && (c.flags & TypeFlags.Unknown) === 0) {
        constraints.set(tp.id, c);
      }
    }
    if (constraints.size === 0) return [];

    const out: { readonly reportNode: Node; readonly violation: RestrictedUpcastViolation }[] = [];
    const reportedTpIds = new Set<number>();
    const explicitTypeArgs = callNode.typeArguments;
    if (explicitTypeArgs && explicitTypeArgs.length > 0) {
      const len = Math.min(tps.length, explicitTypeArgs.length);
      for (let i = 0; i < len; i++) {
        const tp = tps[i]!;
        const c = constraints.get(tp.id);
        if (!c) continue;
        const argType = safeGetTypeFromTypeNode(explicitTypeArgs[i]!);
        if (!argType || !containsRestrictedAmbientOrCore(argType)) continue;
        const ru = findRestrictedValueUpcast(argType, c);
        if (ru) {
          reportedTpIds.add(tp.id);
          out.push({ reportNode: explicitTypeArgs[i]!, violation: ru });
        }
      }
    }
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg.kind === SyntaxKind.SpreadElement) continue;
      const uninstParam = checker.getParameterType(targetSig, i);
      if (!uninstParam || reportedTpIds.has(uninstParam.id)) continue;
      const c = constraints.get(uninstParam.id);
      if (!c) continue;
      const argType = safeGetTypeAtLocation(arg);
      if (!argType || !containsRestrictedAmbientOrCore(argType)) continue;
      const ru = findRestrictedValueUpcast(argType, c);
      if (ru) {
        out.push({ reportNode: arg, violation: ru });
      }
    }
    return out;
  };

  /** Compact restricted-upcast check for constrained generic heritage type args (e.g. `class Sub extends Holder<typeof Math>`). */
  const collectHeritageRestrictedConstraintViolations = (
    clauses: readonly ast.HeritageClause[] | undefined,
    out: ClassHeritageViolation[],
  ): void => {
    for (const hc of clauses ?? []) {
      for (const exprWithArgs of hc.types) {
        const ht = safeGetTypeAtLocation(exprWithArgs);
        if (!ht || !ht.isTypeReference()) continue;
        const target = ht.getTarget();
        if (!target.isClassOrInterface()) continue;
        const tps = target.getTypeParameters();
        if (tps.length === 0) continue;
        const tArgs = safeGetTypeArguments(ht);
        const len = Math.min(tps.length, tArgs.length);
        for (let i = 0; i < len; i++) {
          const c = checker.getBaseConstraintOfType(tps[i]!);
          const arg = tArgs[i];
          if (!c || !arg || isErrorType(c) || isAnyType(c) || (c.flags & TypeFlags.Unknown) !== 0) {
            continue;
          }
          if (!containsRestrictedAmbientOrCore(arg)) continue;
          const ru = findRestrictedValueUpcast(arg, c);
          if (ru) {
            out.push({
              kind: "restricted",
              reportNode: exprWithArgs.typeArguments?.[i] ?? exprWithArgs,
              violation: ru,
            });
          }
        }
      }
    }
  };

  // --- Core mutable array & mutable tuple variance check (E2005) ---

  const isSignatureCompatible = (sSig: Signature, tSig: Signature): boolean => {
    let sRequired = 0;
    for (const p of sSig.getParameters()) {
      const decl = p.valueDeclaration?.resolve();
      if (decl?.kind === SyntaxKind.Parameter) {
        const pd = decl as ast.ParameterDeclaration;
        if (!pd.questionToken && !pd.initializer && !pd.dotDotDotToken) sRequired++;
      } else {
        sRequired++;
      }
    }
    if (!tSig.hasRestParameter && tSig.parameters.length < sRequired) return false;
    const checkCount = Math.min(sSig.parameters.length, tSig.parameters.length);
    for (let i = 0; i < checkCount; i++) {
      const sp = checker.getParameterType(sSig, i);
      const tp = checker.getParameterType(tSig, i);
      if (
        sp &&
        tp &&
        !sp.isTypeParameter() &&
        !tp.isTypeParameter() &&
        !safeIsAssignableTo(tp, sp)
      ) {
        return false;
      }
    }
    const sRet = checker.getReturnTypeOfSignature(sSig);
    const tRet = checker.getReturnTypeOfSignature(tSig);
    if (
      sRet &&
      tRet &&
      !sRet.isTypeParameter() &&
      !tRet.isTypeParameter() &&
      (tRet.flags & TypeFlags.Void) === 0 &&
      !safeIsAssignableTo(sRet, tRet)
    ) {
      return false;
    }
    return true;
  };

  const checkSignaturePairVariance = (
    sSig: Signature,
    tSig: Signature,
    seen: Set<string>,
  ): VarianceViolation | undefined => {
    const sRet = checker.getReturnTypeOfSignature(sSig);
    const tRet = checker.getReturnTypeOfSignature(tSig);
    if (sRet && tRet) {
      const rv = findMutableVarianceViolation(sRet, tRet, seen, undefined, undefined, "nested");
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
          undefined,
          "contravariant-param",
        );
        if (tv) return { ...tv, position: "contravariant-param" };
      }
    }
    const maxParams = Math.max(sSig.parameters.length, tSig.parameters.length);
    for (let i = 0; i < maxParams; i++) {
      const sParam =
        i < sSig.parameters.length || sSig.hasRestParameter
          ? checker.getParameterType(sSig, i)
          : undefined;
      const tParam =
        i < tSig.parameters.length || tSig.hasRestParameter
          ? checker.getParameterType(tSig, i)
          : undefined;
      if (sParam && tParam) {
        // Contravariant parameter position: caller passes `tParam` into `sParam`.
        const pv = findMutableVarianceViolation(
          tParam,
          sParam,
          seen,
          undefined,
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

  const typeContainsTypeParamIds = (
    root: Type,
    paramIds: ReadonlySet<number>,
    seen = new Set<number>(),
  ): boolean => {
    if (paramIds.size === 0 || seen.has(root.id)) return false;
    seen.add(root.id);
    if (root.isTypeParameter()) return paramIds.has(root.id);
    if (root.isUnionType() || root.isIntersectionType()) {
      return (root.getTypes() ?? []).some((m) => typeContainsTypeParamIds(m, paramIds, seen));
    }
    if (root.isTypeReference()) {
      return safeGetTypeArguments(root).some(
        (a) => a !== undefined && typeContainsTypeParamIds(a, paramIds, seen),
      );
    }
    if ((root.flags & TypeFlags.Object) !== 0) {
      for (const prop of checker.getPropertiesOfType(root)) {
        const pt = safeGetTypeOfSymbol(prop);
        if (pt && typeContainsTypeParamIds(pt, paramIds, seen)) return true;
      }
      for (const sig of checker.getSignaturesOfType(root, SignatureKind.Call)) {
        const ret = checker.getReturnTypeOfSignature(sig);
        if (ret && typeContainsTypeParamIds(ret, paramIds, seen)) return true;
        for (const p of sig.getParameters()) {
          const pt = safeGetTypeOfSymbol(p);
          if (pt && typeContainsTypeParamIds(pt, paramIds, seen)) return true;
        }
      }
    }
    return false;
  };

  const findMutableVarianceViolation = (
    source: Type,
    target: Type,
    seen = new Set<string>(),
    excludedTargetProps?: ReadonlySet<string>,
    targetSubst?: ReadonlyMap<number, Type>,
    position: VariancePosition = "direct",
  ): VarianceViolation | undefined => {
    if (targetSubst && targetSubst.size > 0 && target.isTypeParameter()) {
      const mapped = targetSubst.get(target.id);
      if (mapped) {
        return findMutableVarianceViolation(source, mapped, seen, excludedTargetProps, undefined, position);
      }
    }
    if (source.id === target.id) return undefined;
    if (isErrorType(source) || isErrorType(target) || isAnyType(source) || isAnyType(target)) {
      return undefined;
    }
    if ((source.flags & TypeFlags.Never) !== 0 || (target.flags & TypeFlags.Unknown) !== 0) {
      return undefined;
    }
    const substIds =
      targetSubst && targetSubst.size > 0 ? new Set(targetSubst.keys()) : undefined;
    if (
      !containsMutableArrayOrTuple(target) &&
      !(substIds && typeContainsTypeParamIds(target, substIds))
    ) {
      return undefined;
    }

    const exclSuffix =
      excludedTargetProps && excludedTargetProps.size > 0
        ? `:${[...excludedTargetProps].sort().join(",")}`
        : "";
    const substSuffix =
      targetSubst && targetSubst.size > 0
        ? `#${[...targetSubst.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([k, v]) => `${k}=${v.id}`)
            .join(",")}`
        : "";
    const key = `${source.id}:${target.id}${exclSuffix}${substSuffix}`;
    if (seen.has(key)) return undefined;
    seen.add(key);

    if (excludedTargetProps === undefined && !substIds && !safeIsAssignableTo(source, target)) {
      return undefined;
    }

    if (source.isUnionType()) {
      for (const sm of source.getTypes() ?? []) {
        const v = findMutableVarianceViolation(sm, target, seen, excludedTargetProps, targetSubst, position);
        if (v) return v;
      }
      return undefined;
    }

    if (target.isUnionType()) {
      let firstViolation: VarianceViolation | undefined;
      for (const tm of target.getTypes() ?? []) {
        if (excludedTargetProps === undefined && !substIds && !safeIsAssignableTo(source, tm)) {
          continue;
        }
        const v = findMutableVarianceViolation(source, tm, seen, excludedTargetProps, targetSubst, position);
        if (
          !v &&
          excludedTargetProps === undefined &&
          !substIds &&
          isExactConstituentMatch(source, tm)
        ) {
          return undefined;
        }
        if (v && !firstViolation) firstViolation = v;
      }
      return firstViolation;
    }

    if (target.isIntersectionType()) {
      for (const tm of target.getTypes() ?? []) {
        const v = findMutableVarianceViolation(source, tm, seen, excludedTargetProps, targetSubst, position);
        if (v) return v;
      }
      return undefined;
    }

    if (isMutableArrayType(target)) {
      const rawTElem = safeGetTypeArguments(target)[0];
      const tElem =
        rawTElem && targetSubst?.get(rawTElem.id) ? targetSubst.get(rawTElem.id)! : rawTElem;
      if (tElem && isAnyType(tElem)) return undefined;
      const tElemNeedsSubst =
        tElem !== undefined && substIds !== undefined && typeContainsTypeParamIds(tElem, substIds);
      const targetStr =
        rawTElem && tElem && tElem !== rawTElem
          ? `${checker.typeToString(tElem)}[]`
          : checker.typeToString(target);
      if (hasMutableTupleConstituent(source)) {
        if (substIds || !safeIsAssignableTo(target, source)) {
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
        const elemBad = tElemNeedsSubst
          ? findMutableVarianceViolation(sElem, tElem, seen, undefined, targetSubst, "nested") !== undefined
          : !safeIsAssignableTo(tElem, sElem) ||
            findMutableVarianceViolation(sElem, tElem, seen, undefined, undefined, "nested") !== undefined;
        if (elemBad) {
          return {
            kind: "mutable-array-covariance",
            source: checker.typeToString(source),
            target: targetStr,
            position,
          };
        }
        return undefined;
      }
      if (!substIds && !safeIsAssignableTo(target, source)) {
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
      if (substIds) {
        const tLayout = getTupleLayout(target);
        const sLayout = getTupleLayout(source);
        if (tLayout && sLayout) {
          const fixedLen = Math.min(tLayout.args.length, sLayout.args.length);
          for (let i = 0; i < fixedLen; i++) {
            const rawT = tLayout.args[i];
            const sArg = sLayout.args[i];
            if (!rawT || !sArg) continue;
            const resolvedT = targetSubst?.get(rawT.id) ?? rawT;
            const needsSub = typeContainsTypeParamIds(resolvedT, substIds);
            const bad = needsSub
              ? findMutableVarianceViolation(sArg, resolvedT, seen, undefined, targetSubst, "nested") !== undefined
              : !safeIsAssignableTo(resolvedT, sArg) ||
                findMutableVarianceViolation(sArg, resolvedT, seen, undefined, undefined, "nested") !== undefined;
            if (bad) {
              return {
                kind: "mutable-tuple-covariance",
                source: checker.typeToString(source),
                target: checker.typeToString(target),
                position,
              };
            }
          }
        }
        return undefined;
      }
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
        if (excludedTargetProps !== undefined || substIds || safeIsAssignableTo(sm, target)) {
          const v = findMutableVarianceViolation(sm, target, seen, excludedTargetProps, targetSubst, position);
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
          const v = findMutableVarianceViolation(sElem, tElem, seen, undefined, targetSubst, nestedPos);
          if (v) return v;
        }
      }
      return undefined;
    }

    if (isReadonlyTupleType(target) && target.isTypeReference()) {
      const tLayout = getTupleLayout(target)!;
      const sLayout = getTupleLayout(source);
      const leadEnd = tLayout.firstVar >= 0 ? tLayout.firstVar : tLayout.args.length;
      for (let i = 0; i < leadEnd; i++) {
        const tArg = tLayout.args[i];
        if (!tArg) continue;
        for (const sElem of getIterableElementTypes(source, i, false)) {
          const v = findMutableVarianceViolation(sElem, tArg, seen, undefined, undefined, nestedPos);
          if (v) return v;
        }
      }
      if (tLayout.firstVar >= 0) {
        const sMidElems: Type[] = [];
        if (sLayout) {
          const sStart =
            sLayout.firstVar >= 0 && sLayout.firstVar < tLayout.firstVar
              ? sLayout.firstVar
              : tLayout.firstVar;
          const sEnd =
            sLayout.lastVar < 0
              ? Math.max(sStart, sLayout.args.length - tLayout.trailingCount)
              : Math.max(
                  sStart,
                  sLayout.args.length - Math.min(tLayout.trailingCount, sLayout.trailingCount),
                );
          for (let j = sStart; j < sEnd; j++) {
            pushTupleElement(sLayout.args[j], sLayout.flags[j], sMidElems, new Set<number>());
          }
        } else {
          sMidElems.push(...getIterableElementTypes(source, tLayout.firstVar, true));
        }
        for (let j = tLayout.firstVar; j <= tLayout.lastVar; j++) {
          const tArg = tLayout.args[j];
          if (!tArg) continue;
          const f = tLayout.flags[j] ?? 0;
          const tTargets =
            (f & ElementFlags.Variadic) !== 0 ? getIterableElementTypes(tArg, 0, true) : [tArg];
          for (const sElem of sMidElems) {
            for (const tv of tTargets) {
              const v = findMutableVarianceViolation(sElem, tv, seen, undefined, undefined, nestedPos);
              if (v) return v;
            }
          }
        }
        for (let k = 0; k < tLayout.trailingCount; k++) {
          const tArg = tLayout.args[tLayout.args.length - 1 - k];
          if (!tArg) continue;
          let sTrailElems: readonly Type[];
          if (
            sLayout &&
            sLayout.args.length - 1 - k >= 0 &&
            (sLayout.lastVar < 0 || sLayout.args.length - 1 - k > sLayout.lastVar)
          ) {
            const sArg = sLayout.args[sLayout.args.length - 1 - k];
            sTrailElems = sArg ? [sArg] : [];
          } else {
            sTrailElems = getIterableElementTypes(source, 0, true);
          }
          for (const sElem of sTrailElems) {
            const v = findMutableVarianceViolation(sElem, tArg, seen, undefined, undefined, nestedPos);
            if (v) return v;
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
              return findMutableVarianceViolation(sInner, tInner, seen, undefined, undefined, nestedPos);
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
                  const v = findMutableVarianceViolation(
                    sArgs[i]!,
                    tArgs[i]!,
                    seen,
                    undefined,
                    undefined,
                    nestedPos,
                  );
                  if (v) return v;
                }
              }
            }
          }
          return undefined;
        }
        if (tSym.name === "WeakMap") {
          if (source.isTypeReference()) {
            const sSym = source.getTarget().getSymbol() ?? source.getSymbol();
            if (sSym && isPureDefaultLibrarySymbol(sSym) && sSym.name === "WeakMap") {
              const sArgs = safeGetTypeArguments(source);
              if (sArgs[1] && tArgs[1]) {
                return findMutableVarianceViolation(
                  sArgs[1]!,
                  tArgs[1]!,
                  seen,
                  undefined,
                  undefined,
                  nestedPos,
                );
              }
            }
          }
          return undefined;
        }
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
                const v0 = findMutableVarianceViolation(
                  sArgs[0]!,
                  tElem,
                  seen,
                  undefined,
                  undefined,
                  nestedPos,
                );
                if (v0) return v0;
              }
              if (ITERATOR_TRIPLE_LIB_NAMES.has(tSym.name) && ITERATOR_TRIPLE_LIB_NAMES.has(sSym.name)) {
                if (sArgs[1] && tArgs[1]) {
                  const v1 = findMutableVarianceViolation(
                    sArgs[1]!,
                    tArgs[1]!,
                    seen,
                    undefined,
                    undefined,
                    nestedPos,
                  );
                  if (v1) return v1;
                }
                if (sArgs[2] && tArgs[2]) {
                  // TNext is contravariant (caller passes tArgs[2] into .next(...) of source).
                  const v2 = findMutableVarianceViolation(
                    tArgs[2]!,
                    sArgs[2]!,
                    seen,
                    undefined,
                    undefined,
                    "contravariant-param",
                  );
                  if (v2) return { ...v2, position: "contravariant-param" };
                }
              }
              return undefined;
            }
          }
          if (tElem && tSym.name !== "WeakSet" && tSym.name !== "WeakRef") {
            const elems = ASYNC_ITERABLE_LIB_NAMES.has(tSym.name)
              ? getAsyncIterableElementTypes(source)
              : getIterableElementTypes(source, 0, true);
            for (const sElem of elems) {
              const v = findMutableVarianceViolation(sElem, tElem, seen, undefined, undefined, nestedPos);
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
        return findMutableVarianceViolation(base, target, seen, excludedTargetProps, undefined, position);
      }
      return undefined;
    }

    if ((target.flags & TypeFlags.Object) !== 0) {
      if (target.isClassOrInterface() && isPureDefaultLibrarySymbol(target.getSymbol())) {
        return undefined;
      }
      const tMappedVal = getUninstantiatedMappedValueType(target);
      if (tMappedVal) {
        const sAlias = source.getAliasSymbol();
        const tAlias = target.getAliasSymbol();
        if (
          sAlias &&
          tAlias &&
          sAlias === tAlias &&
          isPureDefaultLibrarySymbol(tAlias) &&
          (tAlias.name === "Readonly" || tAlias.name === "Partial" || tAlias.name === "Required")
        ) {
          const sArg = source.getAliasTypeArguments()[0];
          const tArg = target.getAliasTypeArguments()[0];
          if (sArg && tArg) {
            const mv = findMutableVarianceViolation(sArg, tArg, seen, undefined, undefined, nestedPos);
            if (mv) return mv;
          }
        }
        const sMappedVal = getUninstantiatedMappedValueType(source);
        if (sMappedVal) {
          const mv = findMutableVarianceViolation(sMappedVal, tMappedVal, seen, undefined, undefined, nestedPos);
          if (mv) return mv;
        } else {
          for (const sIdx of checker.getIndexInfosOfType(source)) {
            const mv = findMutableVarianceViolation(sIdx.valueType, tMappedVal, seen, undefined, undefined, nestedPos);
            if (mv) return mv;
          }
        }
      }
      for (const kind of [SignatureKind.Call, SignatureKind.Construct]) {
        const tSigs = checker.getSignaturesOfType(target, kind);
        const sSigs = checker.getSignaturesOfType(source, kind);
        if (tSigs.length === 0 || sSigs.length === 0) continue;
        for (const tSig of tSigs) {
          const matching =
            sSigs.length === 1 ? sSigs : sSigs.filter((sSig) => isSignatureCompatible(sSig, tSig));
          if (matching.length === 0) continue;
          let firstViolation: VarianceViolation | undefined;
          let anyClean = false;
          for (const sSig of matching) {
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
        if (
          !tPropType ||
          (!containsMutableArrayOrTuple(tPropType) &&
            !(substIds && typeContainsTypeParamIds(tPropType, substIds)))
        ) {
          continue;
        }
        const sPropType = getSourcePropTypeForKey(source, tProp.name);
        if (sPropType) {
          const pv = findMutableVarianceViolation(
            sPropType,
            tPropType,
            seen,
            undefined,
            targetSubst,
            nestedPos,
          );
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
          if (
            !containsMutableArrayOrTuple(tIdx.valueType) &&
            !(substIds && typeContainsTypeParamIds(tIdx.valueType, substIds))
          ) {
            continue;
          }
          const isStrIdx = (tIdx.keyType.flags & TypeFlags.String) !== 0;
          const isNumIdx = (tIdx.keyType.flags & TypeFlags.Number) !== 0;
          for (const sProp of checker.getPropertiesOfType(source)) {
            if (excludedTargetProps?.has(sProp.name)) continue;
            if (sIsNamed) {
              const parent = sProp.getParent();
              if (parent && parent !== sOwner && isPureDefaultLibrarySymbol(parent)) continue;
            }
            const matchesKey =
              isStrIdx ||
              (isNumIdx && parseCanonicalNumericKey(sProp.name) !== undefined) ||
              (tIdx.keyType.isTemplateLiteralType() &&
                matchesTemplateLiteralType(sProp.name, tIdx.keyType));
            if (!matchesKey) continue;
            const sPropType = safeGetTypeOfSymbol(sProp);
            if (sPropType) {
              const pv = findMutableVarianceViolation(
                sPropType,
                tIdx.valueType,
                seen,
                undefined,
                targetSubst,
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
                targetSubst,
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

  const isCompoundLogicalAssignLhs = (node: Node): boolean => {
    let cur = node;
    while (cur.parent?.kind === SyntaxKind.ParenthesizedExpression) {
      cur = cur.parent;
    }
    const p = cur.parent;
    if (!p || p.kind !== SyntaxKind.BinaryExpression) return false;
    const bin = p as ast.BinaryExpression;
    if (bin.left !== cur) return false;
    const op = bin.operatorToken.kind;
    return (
      op === SyntaxKind.QuestionQuestionEqualsToken ||
      op === SyntaxKind.BarBarEqualsToken ||
      op === SyntaxKind.AmpersandAmpersandEqualsToken
    );
  };

  const getInstantiatedSetterTarget = (
    baseType: Type,
    prop: TsSymbol,
  ): TargetTypeWithSubst | undefined => {
    const setPt = getSetterParamTypeOfSymbol(prop);
    if (!setPt) return undefined;
    const nnBase = checker.getNonNullableType(baseType) ?? baseType;
    if (nnBase.isTypeReference()) {
      const target = nnBase.getTarget();
      const targetParams = target.isClassOrInterface() ? (target.getTypeParameters() ?? []) : [];
      if (targetParams.length > 0) {
        const args = safeGetTypeArguments(nnBase);
        const paramMap = new Map<number, Type>();
        const count = Math.min(targetParams.length, args.length);
        for (let i = 0; i < count; i++) {
          if (args[i]) paramMap.set(targetParams[i]!.id, args[i]!);
        }
        if (setPt.isTypeParameter()) {
          const mapped = paramMap.get(setPt.id);
          if (mapped && !isErrorType(mapped)) return { target: mapped };
        }
        if (typeContainsTypeParamIds(setPt, new Set(paramMap.keys()))) {
          return { target: setPt, subst: paramMap };
        }
      }
    }
    return { target: setPt };
  };

  const findSetterOverrideVarianceViolation = (
    baseType: Type,
    baseProp: TsSymbol,
    derivedSetterParam: Type,
  ): VarianceViolation | undefined => {
    if (!containsMutableArrayOrTuple(derivedSetterParam)) return undefined;
    const baseSetter = baseProp.declarations.some((d) => d.kind === SyntaxKind.SetAccessor)
      ? getInstantiatedSetterTarget(baseType, baseProp)
      : undefined;
    if (!baseSetter) {
      const propType = safeGetTypeOfSymbol(baseProp);
      return propType ? findMutableVarianceViolation(propType, derivedSetterParam) : undefined;
    }
    if (!baseSetter.subst) {
      return findMutableVarianceViolation(baseSetter.target, derivedSetterParam);
    }
    const { target: sRaw, subst } = baseSetter;
    if (isMutableArrayType(sRaw) && isMutableArrayType(derivedSetterParam)) {
      const rawSElem = safeGetTypeArguments(sRaw)[0];
      const sElem = rawSElem ? (subst.get(rawSElem.id) ?? rawSElem) : undefined;
      const tElem = safeGetTypeArguments(derivedSetterParam)[0];
      if (
        sElem &&
        tElem &&
        !isAnyType(tElem) &&
        safeIsAssignableTo(sElem, tElem) &&
        (!safeIsAssignableTo(tElem, sElem) ||
          findMutableVarianceViolation(
            sElem,
            tElem,
            new Set<string>(),
            undefined,
            undefined,
            "nested",
          ) !== undefined)
      ) {
        return {
          kind: "mutable-array-covariance",
          source: `${checker.typeToString(sElem)}[]`,
          target: checker.typeToString(derivedSetterParam),
          position: "direct",
        };
      }
    }
    const sLayout = getTupleLayout(sRaw);
    const tLayout = getTupleLayout(derivedSetterParam);
    if (sLayout && !sLayout.tt.readonly && tLayout && !tLayout.tt.readonly) {
      const fixedLen = Math.min(sLayout.args.length, tLayout.args.length);
      for (let i = 0; i < fixedLen; i++) {
        const rawS = sLayout.args[i];
        const tArg = tLayout.args[i];
        if (!rawS || !tArg) continue;
        const sArg = subst.get(rawS.id) ?? rawS;
        if (
          safeIsAssignableTo(sArg, tArg) &&
          (!safeIsAssignableTo(tArg, sArg) ||
            findMutableVarianceViolation(
              sArg,
              tArg,
              new Set<string>(),
              undefined,
              undefined,
              "nested",
            ) !== undefined)
        ) {
          return {
            kind: "mutable-tuple-covariance",
            source: checker.typeToString(sRaw),
            target: checker.typeToString(derivedSetterParam),
            position: "direct",
          };
        }
      }
    }
    return undefined;
  };

  const getDeclaredTargetTypeWithSubst = (lhsExpr: Node): TargetTypeWithSubst | undefined => {
    let cur = lhsExpr;
    while (cur.kind === SyntaxKind.ParenthesizedExpression) {
      cur = (cur as ast.ParenthesizedExpression).expression;
    }
    if (cur.kind === SyntaxKind.Identifier) {
      const sym = checker.getSymbolAtLocation(cur);
      if (sym) {
        const symType = safeGetTypeOfSymbol(sym);
        if (symType && !isErrorType(symType)) return { target: symType };
      }
    } else if (cur.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = cur as ast.PropertyAccessExpression;
      const baseType = getDeclaredTargetType(pa.expression);
      if (baseType) {
        const prop = getPropertyOfType(baseType, pa.name.text);
        if (prop) {
          if (prop.declarations.some((d) => d.kind === SyntaxKind.SetAccessor)) {
            if (isCompoundLogicalAssignLhs(pa)) {
              const setTarget = getInstantiatedSetterTarget(baseType, prop);
              if (setTarget) return setTarget;
            }
            const locType = safeGetTypeAtLocation(pa);
            if (locType && !isErrorType(locType)) return { target: locType };
            const setTarget = getInstantiatedSetterTarget(baseType, prop);
            if (setTarget) return setTarget;
          }
          const propType = safeGetTypeOfSymbol(prop);
          if (propType && !isErrorType(propType)) return { target: propType };
        }
      }
    }
    const fallback = safeGetTypeAtLocation(cur);
    return fallback ? { target: fallback } : undefined;
  };

  const getDeclaredTargetType = (lhsExpr: Node): Type | undefined => {
    const res = getDeclaredTargetTypeWithSubst(lhsExpr);
    return res && !res.subst ? res.target : undefined;
  };

  const getTargetPropertyTypes = (
    targetType: Type,
    propName: string,
    out: Type[] = [],
    seen = new Set<number>(),
  ): readonly Type[] => {
    const nn = checker.getNonNullableType(targetType) ?? targetType;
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
      } else if (
        (idx.keyType.flags & TypeFlags.String) !== 0 ||
        (idx.keyType.isTemplateLiteralType() && matchesTemplateLiteralType(propName, idx.keyType))
      ) {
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
    const nn = checker.getNonNullableType(targetType) ?? targetType;
    const keyNn = checker.getNonNullableType(keyType) ?? keyType;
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
    trailingFixedCount = 0,
  ): readonly Type[] => {
    const out: Type[] = [];
    const seen = new Set<number>();
    const visit = (t: Type): void => {
      const nn = checker.getNonNullableType(t) ?? t;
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
        if (isRest && trailingFixedCount > 0 && layout.trailingCount > 0) {
          const start =
            layout.firstVar >= 0 && layout.firstVar < index ? layout.firstVar : index;
          const end = Math.max(
            start,
            layout.args.length - Math.min(trailingFixedCount, layout.trailingCount),
          );
          for (let i = start; i < end; i++) {
            pushTupleElement(layout.args[i], layout.flags[i], out, new Set<number>());
          }
          return;
        }
        collectIterableElementTypes(nn, index, isRest, out);
      } else if (nn.isTypeReference() && (checker.isArrayType(nn) || checker.isArrayLikeType(nn))) {
        collectIterableElementTypes(nn, index, isRest, out);
      } else if (nn.isTypeReference()) {
        const sym = nn.getTarget().getSymbol() ?? nn.getSymbol();
        if (sym && isPureDefaultLibrarySymbol(sym) && COVARIANT_ITERABLE_LIB_NAMES.has(sym.name)) {
          const elemArg = safeGetTypeArguments(nn)[0];
          if (elemArg) out.push(elemArg);
        }
      }
    };
    visit(targetType);
    return out;
  };

  const getTupleTrailingCount = (targetType: Type): number => {
    const nn = checker.getNonNullableType(targetType) ?? targetType;
    return getTupleLayout(nn)?.trailingCount ?? 0;
  };

  const getTargetTrailingElementTypes = (
    targetType: Type,
    offsetFromEnd: number,
  ): readonly Type[] => {
    const out: Type[] = [];
    const nn = checker.getNonNullableType(targetType) ?? targetType;
    const layout = getTupleLayout(nn);
    if (!layout || offsetFromEnd < 0 || offsetFromEnd >= layout.trailingCount) return out;
    const arg = layout.args[layout.args.length - 1 - offsetFromEnd];
    if (arg) out.push(arg);
    return out;
  };

  const computeCallArgumentTargets = (
    sig: Signature,
    args: readonly Node[],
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
      } else {
        const pt = checker.getParameterType(sig, paramPos);
        out.push(pt ? { kind: "normal", target: pt } : undefined);
        paramPos += 1;
      }
    }
    return out;
  };

  const getCallArgumentTargets = (
    callNode: Node,
    args: readonly Node[],
  ): readonly (CallArgTarget | undefined)[] => {
    const sig = checker.getResolvedSignature(callNode);
    return sig ? computeCallArgumentTargets(sig, args) : [];
  };

  const getCallVarianceTargets = (
    callNode: ast.CallExpression | ast.NewExpression,
    args: readonly Node[],
    includeThis: boolean,
  ): CallVarianceTargets => {
    const sig = checker.getResolvedSignature(callNode);
    if (!sig) return { argTargets: [], restrictedConstraintViolations: [] };
    const thisParam = includeThis ? sig.getThisParameter() : undefined;
    const thisTarget = thisParam ? safeGetTypeOfSymbol(thisParam) : undefined;
    const argTargets = args.length > 0 ? computeCallArgumentTargets(sig, args) : [];
    const restrictedConstraintViolations = collectCallRestrictedConstraintViolations(
      sig,
      callNode,
      args,
    );
    return {
      ...(thisTarget ? { thisTarget } : {}),
      argTargets,
      restrictedConstraintViolations,
    };
  };

  const getClassInheritedViolations = (
    classNode: ast.ClassLikeDeclaration,
    checkedMemberNames: ReadonlySet<string>,
  ): readonly ClassHeritageViolation[] => {
    const out: ClassHeritageViolation[] = [];
    collectHeritageRestrictedConstraintViolations(classNode.heritageClauses, out);

    let clsType: Type | undefined;
    if (classNode.name) {
      const s = checker.getSymbolAtLocation(classNode.name);
      clsType = s ? checker.getDeclaredTypeOfSymbol(s) : undefined;
    } else {
      const ctorType = safeGetTypeAtLocation(classNode);
      const csig = ctorType ? checker.getSignaturesOfType(ctorType, SignatureKind.Construct)[0] : undefined;
      clsType = csig ? checker.getReturnTypeOfSignature(csig) : undefined;
    }
    if (!clsType || isErrorType(clsType)) return out;
    const clsHasRestricted = containsRestrictedAmbientOrCore(clsType);
    const clsBaseTypes = clsType.isClassOrInterface() ? checker.getBaseTypes(clsType) : [];

    for (const hc of classNode.heritageClauses ?? []) {
      for (const exprWithArgs of hc.types) {
        const bt = safeGetTypeAtLocation(exprWithArgs);
        if (!bt || isErrorType(bt) || isAnyType(bt)) continue;
        const btHasVar = containsMutableArrayOrTuple(bt);
        const btHasRes = clsHasRestricted || containsRestrictedAmbientOrCore(bt);
        if (!btHasVar && !btHasRes) continue;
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
          if (!baseType) continue;
          const propHasVar = btHasVar && containsMutableArrayOrTuple(baseType);
          const derivedProp = checker.getPropertyOfType(clsType, baseProp.name);
          if (!derivedProp) continue;
          const derivedType = safeGetTypeOfSymbol(derivedProp);
          if (derivedType) {
            if (propHasVar) {
              const v = findMutableVarianceViolation(derivedType, baseType);
              if (v) {
                out.push({ kind: "variance", reportNode: exprWithArgs, violation: v });
                break;
              }
            }
            if (btHasRes) {
              const ru = findRestrictedValueUpcast(derivedType, baseType);
              if (ru) {
                out.push({ kind: "restricted", reportNode: exprWithArgs, violation: ru });
                break;
              }
            }
          }
          if (propHasVar && derivedProp.declarations.some((d) => d.kind === SyntaxKind.SetAccessor)) {
            let setTarget: TargetTypeWithSubst | undefined;
            for (const base of clsBaseTypes) {
              if (getPropertyOfType(base, baseProp.name)) {
                setTarget = getInstantiatedSetterTarget(base, derivedProp);
                if (setTarget) break;
              }
            }
            if (!setTarget) {
              const rawPt = getSetterParamTypeOfSymbol(derivedProp);
              if (rawPt) setTarget = { target: rawPt };
            }
            if (setTarget) {
              const sv = findMutableVarianceViolation(
                baseType,
                setTarget.target,
                new Set<string>(),
                undefined,
                setTarget.subst,
              );
              if (sv) {
                out.push({ kind: "variance", reportNode: exprWithArgs, violation: sv });
                break;
              }
            }
          }
        }
      }
    }
    return out;
  };

  const getInterfaceRestrictedViolations = (
    ifaceNode: ast.InterfaceDeclaration,
  ): readonly ClassHeritageViolation[] => {
    const out: ClassHeritageViolation[] = [];
    collectHeritageRestrictedConstraintViolations(ifaceNode.heritageClauses, out);
    return out;
  };

  const getClassBaseTypes = (classNode: ast.ClassLikeDeclaration): readonly Type[] => {
    const out: Type[] = [];
    const seen = new Set<number>();
    const addType = (t: Type | undefined): void => {
      if (!t || isErrorType(t) || isAnyType(t) || seen.has(t.id)) return;
      seen.add(t.id);
      out.push(t);
    };
    const clsType = classNode.name
      ? (() => {
          const s = checker.getSymbolAtLocation(classNode.name);
          return s ? checker.getDeclaredTypeOfSymbol(s) : undefined;
        })()
      : safeGetTypeAtLocation(classNode);
    if (clsType && clsType.isClassOrInterface()) {
      for (const b of checker.getBaseTypes(clsType)) addType(b);
    }
    for (const hc of classNode.heritageClauses ?? []) {
      if (hc.token !== SyntaxKind.ImplementsKeyword) continue;
      for (const exprWithArgs of hc.types) {
        addType(safeGetTypeAtLocation(exprWithArgs));
      }
    }
    return out;
  };

  const sigToContextualTarget = (sig: Signature): ContextualFunctionTargets => {
    const params: (Type | undefined)[] = [];
    const fixedCount = sig.hasRestParameter ? Math.max(0, sig.parameters.length - 1) : sig.parameters.length;
    for (let i = 0; i < fixedCount; i++) params.push(checker.getParameterType(sig, i));
    const restElem = sig.hasRestParameter ? checker.getParameterType(sig, fixedCount) : undefined;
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
    const nn = checker.getNonNullableType(targetType) ?? targetType;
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
    const nn = checker.getNonNullableType(targetType) ?? targetType;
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
    const nn = checker.getNonNullableType(type) ?? type;
    const tt = getTupleTarget(nn);
    if (!tt) return undefined;
    return tt.elementFlags.every((f) => (f & (ElementFlags.Rest | ElementFlags.Variadic)) === 0)
      ? tt.elementFlags.length
      : undefined;
  };

  const getMatchingUnionTargets = (sourceType: Type, targetType: Type): readonly Type[] => {
    const nn = checker.getNonNullableType(targetType) ?? targetType;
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

  return {
    containsMutableArrayOrTuple,
    findMutableVarianceViolation: (
      s: Type,
      t: Type,
      excluded?: ReadonlySet<string>,
      targetSubst?: ReadonlyMap<number, Type>,
    ) => findMutableVarianceViolation(s, t, new Set<string>(), excluded, targetSubst, "direct"),
    containsRestrictedAmbientOrCore,
    findRestrictedValueUpcast: (s: Type, t: Type, excluded?: ReadonlySet<string>) =>
      findRestrictedValueUpcast(s, t, new Set<string>(), excluded),
    getDeclaredTargetType,
    getDeclaredTargetTypeWithSubst,
    findSetterOverrideVarianceViolation,
    getTargetPropertyTypes: (t: Type, name: string) => getTargetPropertyTypes(t, name),
    getTargetComputedPropertyTypes: (t: Type, k: Type) => getTargetComputedPropertyTypes(t, k),
    getTargetArrayElementTypes,
    getTupleTrailingCount,
    getTargetTrailingElementTypes,
    getFreshBuiltinContainerTarget,
    getCallArgumentTargets,
    getCallVarianceTargets,
    getClassBaseTypes,
    getClassInheritedViolations,
    getInterfaceRestrictedViolations,
    getFunctionReturnTarget,
    getGeneratorYieldTarget,
    getContextualFunctionTargets,
    getFixedTupleLength,
    getMatchingUnionTargets,
    unwrapPromiseType: unwrapPromiseOnce,
  };
}

export type VarianceAnalyzer = ReturnType<typeof createVarianceAnalyzer>;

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
