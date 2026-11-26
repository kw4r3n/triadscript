// Type analysis predicates, capability inspection, external-any, strict/rt determinism, and contract/ambient helpers.
// Imports tsgo types/enums exclusively via ts-host.ts (never typescript/unstable/* directly).
import {
  ElementFlags,
  NodeBuilderFlags,
  NodeFlags,
  ObjectFlags,
  SignatureKind,
  SymbolFlags,
  SyntaxKind,
  TypeFlags,
  isErrorType,
  type Node,
  type Signature,
  type SourceFile,
  type TemplateLiteralType,
  type TsProjectHost,
  type TsSymbol,
  type Type,
  type ts as ast,
} from "./ts-host.ts";

export type TriadCorePrimitive = "requires" | "ensures" | "invariant" | "test" | "panic";

export const PRIMITIVE_OR_BOTTOM_FLAGS =
  TypeFlags.StringLike |
  TypeFlags.NumberLike |
  TypeFlags.BooleanLike |
  TypeFlags.BigIntLike |
  TypeFlags.ESSymbolLike |
  TypeFlags.Void |
  TypeFlags.Undefined |
  TypeFlags.Null |
  TypeFlags.Never |
  TypeFlags.Any |
  TypeFlags.Unknown;

export const GENERATOR_TYPE_NAMES = new Set(["Generator", "AsyncGenerator"]);

export const COVARIANT_ITERABLE_LIB_NAMES = new Set([
  "ReadonlySet",
  "Set",
  "WeakSet",
  "WeakRef",
  "ArrayLike",
  "Iterable",
  "Iterator",
  "IterableIterator",
  "AsyncIterable",
  "AsyncIterator",
  "AsyncIterableIterator",
  "Generator",
  "AsyncGenerator",
]);

export const ASYNC_ITERABLE_LIB_NAMES = new Set([
  "AsyncIterable",
  "AsyncIterator",
  "AsyncIterableIterator",
  "AsyncGenerator",
]);

export const ITERATOR_TRIPLE_LIB_NAMES = new Set([
  "Iterator",
  "IterableIterator",
  "Generator",
  "AsyncIterator",
  "AsyncIterableIterator",
  "AsyncGenerator",
]);

export interface SignatureTraversalOptions {
  readonly mode: "return-only" | "full" | "full-with-predicate";
}

export interface ObjectChildTraversalOptions {
  readonly includeBaseTypes?: boolean;
  readonly includeMapped?: boolean;
  readonly includeSignatures?: "none" | "return-only" | "full" | "full-with-predicate";
  readonly defaultLibTypeRefMode?: "args-only" | "args-gen-first";
  readonly skipProperty?: (prop: TsSymbol) => boolean;
  readonly onProperty?: (prop: TsSymbol) => boolean;
  readonly visitPropertyType?: (propType: Type, prop: TsSymbol) => boolean;
}

const DEFAULT_LIB_MAPPED_UTILITY_NAMES = new Set([
  "Readonly",
  "Partial",
  "Required",
  "Pick",
  "Omit",
  "Record",
]);

const NON_DETERMINISTIC_DEFAULT_LIB_NAMES = new Set([
  "Object",
  "Function",
  "FunctionConstructor",
  "Math",
  "JSON",
  "Date",
  "Promise",
  "PromiseLike",
  "WeakMap",
  "WeakSet",
  "WeakRef",
  "FinalizationRegistry",
]);

export function isWrapperType(type: Type): boolean {
  return (
    type.isTypeParameter() ||
    type.isIndexedAccessType() ||
    type.isConditionalType() ||
    type.isSubstitutionType()
  );
}

const CORE_PRIMITIVES = new Set<string>(["requires", "ensures", "invariant", "test", "panic"]);

const ARRAY_MUTATORS = new Set([
  "push",
  "pop",
  "shift",
  "unshift",
  "splice",
  "reverse",
  "sort",
  "fill",
  "copyWithin",
]);
const MAP_MUTATORS = new Set(["set", "delete", "clear"]);
const SET_MUTATORS = new Set(["add", "delete", "clear"]);
const TYPED_ARRAY_MUTATORS = new Set(["set", "fill", "copyWithin", "reverse", "sort"]);
const TYPED_ARRAY_NAMES = new Set([
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float16Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
]);
const OBJECT_MUTATORS = new Set([
  "assign",
  "defineProperty",
  "defineProperties",
  "setPrototypeOf",
  "freeze",
  "seal",
  "preventExtensions",
]);
const REFLECT_MUTATORS = new Set([
  "set",
  "deleteProperty",
  "defineProperty",
  "setPrototypeOf",
  "preventExtensions",
]);
const DATAVIEW_MUTATORS = new Set([
  "setInt8",
  "setUint8",
  "setInt16",
  "setUint16",
  "setInt32",
  "setUint32",
  "setFloat16",
  "setFloat32",
  "setFloat64",
  "setBigInt64",
  "setBigUint64",
]);
const ATOMICS_MUTATORS = new Set([
  "store",
  "add",
  "sub",
  "and",
  "or",
  "xor",
  "exchange",
  "compareExchange",
  "wait",
  "notify",
]);
const URL_SEARCH_PARAMS_MUTATORS = new Set(["append", "delete", "set", "sort"]);
const ARRAY_BUFFER_MUTATORS = new Set(["resize", "transfer", "transferToFixedLength"]);
const SHARED_ARRAY_BUFFER_MUTATORS = new Set(["grow"]);

/** Mutating methods on @triad/core native containers (single extensible table for contract purity). */
const CORE_CONTAINER_MUTATORS = new Map<string, ReadonlySet<string>>([
  ["Slice", new Set(["set"])],
  ["Vec", new Set(["set", "push", "pop", "clear"])],
  ["Pool", new Set(["set", "remove", "clear", "insert"])],
  ["Arena", new Set(["alloc", "reset"])],
]);

const TYPE_ONLY_DECL_KINDS = new Set<SyntaxKind>([
  SyntaxKind.InterfaceDeclaration,
  SyntaxKind.TypeAliasDeclaration,
  SyntaxKind.TypeParameter,
]);

const SAME_PRIMITIVE_MASKS = [
  TypeFlags.StringLike,
  TypeFlags.NumberLike,
  TypeFlags.BooleanLike,
  TypeFlags.BigIntLike,
  TypeFlags.ESSymbolLike,
] as const;

export function createTypeAnalyzer(host: TsProjectHost) {
  const {
    checker,
    emitter,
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
  } = host;

  const getUninstantiatedMappedValueType = (type: Type): Type | undefined => {
    if (!type.isObjectType() || (type.objectFlags & ObjectFlags.Mapped) === 0) return undefined;
    if (checker.getPropertiesOfType(type).length > 0) return undefined;
    const aliasSym = type.getAliasSymbol();
    const aliasArgs = type.getAliasTypeArguments();
    if (aliasSym && isPureDefaultLibrarySymbol(aliasSym) && aliasSym.name === "Record" && aliasArgs[1]) {
      return aliasArgs[1];
    }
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
    opts: SignatureTraversalOptions,
    visit: (t: Type) => boolean,
  ): boolean => {
    const ret = checker.getReturnTypeOfSignature(sig);
    if (ret && visit(ret)) return true;
    if (opts.mode === "return-only") return false;
    if (opts.mode === "full-with-predicate") {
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
    }
    return false;
  };

  const someObjectChildType = (
    type: Type,
    opts: ObjectChildTraversalOptions,
    visit: (t: Type) => boolean,
  ): boolean => {
    const includeBase = opts.includeBaseTypes ?? true;
    if (type.isTypeReference()) {
      const target = type.getTarget();
      const targetSym = target.getSymbol() ?? type.getSymbol();
      const typeArgs = safeGetTypeArguments(type);
      if (targetSym && isPureDefaultLibrarySymbol(targetSym)) {
        if (opts.defaultLibTypeRefMode === "args-gen-first" && GENERATOR_TYPE_NAMES.has(targetSym.name)) {
          return typeArgs[0] !== undefined && visit(typeArgs[0]);
        }
        return typeArgs.some((a) => a !== undefined && visit(a));
      }
      if (typeArgs.some((a) => a !== undefined && visit(a))) return true;
      if (includeBase && target.isClassOrInterface() && checker.getBaseTypes(target).some(visit)) {
        return true;
      }
    }
    if (type.isClassOrInterface()) {
      if (isPureDefaultLibrarySymbol(type.getSymbol())) return false;
      if (includeBase && checker.getBaseTypes(type).some(visit)) return true;
    }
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
        const mappedVal = getUninstantiatedMappedValueType(type);
        if (mappedVal && visit(mappedVal)) return true;
      }
    }
    const isNamedClassOrIface =
      type.isClassOrInterface() ||
      (type.isTypeReference() && type.getTarget().isClassOrInterface());
    const ownerSym = type.isTypeReference()
      ? (type.getTarget().getSymbol() ?? type.getSymbol())
      : type.getSymbol();
    for (const prop of props) {
      if (opts.skipProperty?.(prop)) continue;
      if (isNamedClassOrIface) {
        const parent = prop.getParent();
        if (parent && parent !== ownerSym && isPureDefaultLibrarySymbol(parent)) continue;
      }
      if (opts.onProperty?.(prop)) return true;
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
          if (someSignatureType(sig, { mode: sigMode }, visit)) return true;
        }
      }
    }
    return false;
  };

  const isClassMethodOrSetterSymbol = (sym: TsSymbol): boolean =>
    sym.declarations.length > 0 &&
    sym.declarations.every(
      (d) => d.kind === SyntaxKind.MethodDeclaration || d.kind === SyntaxKind.SetAccessor,
    );

  const isBaseCapabilityMarkerType = (type: Type): boolean => {
    if (type.getAliasSymbol()) return false;
    const sym = type.isTypeReference()
      ? (type.getTarget().getSymbol() ?? type.getSymbol())
      : type.getSymbol();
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

  const containsDirectAny = makeCachedTypePredicate((root, seen, cache) => {
    const visit = (type: Type): boolean => {
      const hit = cache.get(type.id);
      if (hit !== undefined) return hit;
      if (seen.has(type.id)) return false;
      seen.add(type.id);
      if (isAnyType(type)) return true;
      if (isWrapperType(type)) {
        const base = checker.getBaseConstraintOfType(type);
        return base ? visit(base) : false;
      }
      if (type.isUnionType() || type.isIntersectionType()) {
        return (type.getTypes() ?? []).some(visit);
      }
      if (getTupleTarget(type) && type.isTypeReference()) {
        return safeGetTypeArguments(type).some((a) => a !== undefined && visit(a));
      }
      if (type.isTypeReference()) {
        const targetSym = type.getTarget().getSymbol() ?? type.getSymbol();
        if (targetSym && isPureDefaultLibrarySymbol(targetSym)) {
          const args = safeGetTypeArguments(type);
          if (GENERATOR_TYPE_NAMES.has(targetSym.name)) {
            return args[0] !== undefined && visit(args[0]);
          }
          return args.some((a) => a !== undefined && visit(a));
        }
      }
      return false;
    };
    return visit(root);
  });

  const containsAnyValue = makeCachedTypePredicate((root, seen, cache) => {
    const visit = (type: Type): boolean => {
      const hit = cache.get(type.id);
      if (hit !== undefined) return hit;
      if (seen.has(type.id)) return false;
      seen.add(type.id);
      if (isAnyType(type)) return true;
      if (isWrapperType(type)) {
        const base = checker.getBaseConstraintOfType(type);
        return base ? visit(base) : false;
      }
      if (type.isUnionType() || type.isIntersectionType()) {
        return (type.getTypes() ?? []).some(visit);
      }
      if (getTupleTarget(type) && type.isTypeReference()) {
        return safeGetTypeArguments(type).some((a) => a !== undefined && visit(a));
      }
      if ((type.flags & TypeFlags.Object) !== 0) {
        return someObjectChildType(
          type,
          {
            includeMapped: false,
            includeSignatures: "return-only",
            defaultLibTypeRefMode: "args-gen-first",
          },
          visit,
        );
      }
      return false;
    };
    return visit(root);
  });

  const hasCapabilityMarker = makeCachedTypePredicate((root, seen, cache) => {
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
        if (base) return visit(base);
        if (type.isConditionalType()) {
          return visit(type.getTrueType()) || visit(type.getFalseType());
        }
        return false;
      }
      if ((type.flags & TypeFlags.Object) !== 0) {
        if (checker.getPropertyOfType(type, "__triadCapability") !== undefined) {
          return true;
        }
        return someObjectChildType(
          type,
          {
            includeSignatures: "full-with-predicate",
          },
          visit,
        );
      }
      return false;
    };
    return visit(root);
  });

  /** True if a value of `root` holds a Capability in data/container/field positions (excludes function/method signatures). */
  const hasHeldCapability = makeCachedTypePredicate((root, seen, cache) => {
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
        if (base) return visit(base);
        if (type.isConditionalType()) {
          return visit(type.getTrueType()) || visit(type.getFalseType());
        }
        return false;
      }
      if ((type.flags & TypeFlags.Object) !== 0) {
        if (checker.getPropertyOfType(type, "__triadCapability") !== undefined) {
          return true;
        }
        return someObjectChildType(
          type,
          {
            includeSignatures: "none",
            skipProperty: isClassMethodOrSetterSymbol,
          },
          visit,
        );
      }
      return false;
    };
    return visit(root);
  });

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
      if (isBuiltinPromiseSymbol(sym)) return true;
      if (getClassImplementsTypes(sym).some(visit)) return true;
      if (type.isTypeReference()) {
        const target = type.getTarget();
        const targetSym = target.getSymbol();
        if (isBuiltinPromiseSymbol(targetSym)) return true;
        if (getClassImplementsTypes(targetSym).some(visit)) return true;
        if (target.isClassOrInterface() && checker.getBaseTypes(target).some(visit)) return true;
      }
      if (type.isClassOrInterface() && checker.getBaseTypes(type).some(visit)) return true;
      return false;
    };
    return visit(root);
  });

  const isBooleanType = makeCachedTypePredicate((root, _seen, cache) => {
    const active = new Set<number>();
    const localTrue = new Set<number>();
    const visit = (type: Type): boolean => {
      const hit = cache.get(type.id);
      if (hit !== undefined) return hit;
      if (localTrue.has(type.id)) return true;
      if (active.has(type.id)) return false;
      active.add(type.id);
      let res = false;
      try {
        if ((type.flags & (TypeFlags.BooleanLike | TypeFlags.Never)) !== 0) {
          res = true;
        } else if (isWrapperType(type)) {
          const base = checker.getBaseConstraintOfType(type);
          if (base && visit(base)) {
            res = true;
          } else if (type.isConditionalType()) {
            res = visit(type.getTrueType()) && visit(type.getFalseType());
          }
        } else if (type.isUnionType()) {
          const members = type.getTypes() ?? [];
          res = members.length > 0 && members.every(visit);
        } else if (type.isIntersectionType()) {
          res = (type.getTypes() ?? []).some(visit);
        }
      } finally {
        active.delete(type.id);
      }
      if (res) localTrue.add(type.id);
      return res;
    };
    return visit(root);
  });

  const matchesPrimitiveMask = (type: Type, mask: number): boolean => {
    const active = new Set<number>();
    const localTrue = new Set<number>();
    const visit = (cur: Type): boolean => {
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
    return visit(type);
  };

  const isSafeStrictEqualityPair = (left: Type, right: Type): boolean =>
    SAME_PRIMITIVE_MASKS.some(
      (mask) => matchesPrimitiveMask(left, mask) && matchesPrimitiveMask(right, mask),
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
    const nn = checker.getNonNullableType(type) ?? type;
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
      const flags = tupleTarget.elementFlags;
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
    let foundNumberIdx = false;
    for (const idx of checker.getIndexInfosOfType(nn)) {
      if ((idx.keyType.flags & TypeFlags.Number) !== 0) {
        out.push(idx.valueType);
        foundNumberIdx = true;
      }
    }
    if (foundNumberIdx) return;
    for (const prop of checker.getPropertiesOfType(nn)) {
      if (prop.name !== "[Symbol.iterator]" && !String(prop.escapedName).startsWith("__@iterator")) {
        continue;
      }
      const iterFnType = safeGetTypeOfSymbol(prop);
      if (!iterFnType) continue;
      for (const sig of checker.getSignaturesOfType(iterFnType, SignatureKind.Call)) {
        const iterType = checker.getReturnTypeOfSignature(sig);
        if (!iterType) continue;
        const nextSym = checker.getPropertyOfType(iterType, "next");
        const nextType = nextSym ? safeGetTypeOfSymbol(nextSym) : undefined;
        if (!nextType) continue;
        for (const nextSig of checker.getSignaturesOfType(nextType, SignatureKind.Call)) {
          const resType = checker.getReturnTypeOfSignature(nextSig);
          if (!resType) continue;
          const members = resType.isUnionType() ? (resType.getTypes() ?? []) : [resType];
          for (const member of members) {
            const doneSym = checker.getPropertyOfType(member, "done");
            const doneType = doneSym ? safeGetTypeOfSymbol(doneSym) : undefined;
            if (doneType && doneType.isBooleanLiteralType() && doneType.value === true) continue;
            const valSym = checker.getPropertyOfType(member, "value");
            const valType = valSym ? safeGetTypeOfSymbol(valSym) : undefined;
            if (valType) out.push(valType);
          }
        }
      }
    }
  };

  const getIterableElementTypes = (type: Type, index: number, isRest = false): readonly Type[] => {
    const out: Type[] = [];
    collectIterableElementTypes(type, index, isRest, out);
    return out;
  };

  const getArrayElementType = (type: Type, index: number): Type | undefined =>
    getIterableElementTypes(type, index, false)[0];

  const hasIterableAnyOutsideIndices = (
    type: Type,
    startIndex: number,
    excludedRelIndices: ReadonlySet<number>,
    seen = new Set<number>(),
  ): boolean => {
    const nn = checker.getNonNullableType(type) ?? type;
    if (seen.has(nn.id)) return false;
    seen.add(nn.id);
    if (isAnyType(nn)) return true;
    if (isWrapperType(nn)) {
      const base = checker.getBaseConstraintOfType(nn);
      return base ? hasIterableAnyOutsideIndices(base, startIndex, excludedRelIndices, seen) : false;
    }
    if (nn.isUnionType() || nn.isIntersectionType()) {
      return (nn.getTypes() ?? []).some((m) =>
        hasIterableAnyOutsideIndices(m, startIndex, excludedRelIndices, seen),
      );
    }
    const tupleTarget = getTupleTarget(nn);
    if (tupleTarget && nn.isTypeReference()) {
      const args = safeGetTypeArguments(nn);
      const flags = tupleTarget.elementFlags;
      const firstVariadic = flags.findIndex(
        (f) => (f & (ElementFlags.Rest | ElementFlags.Variadic)) !== 0,
      );
      const fixedEnd = firstVariadic >= 0 ? firstVariadic : args.length;
      for (let i = startIndex; i < fixedEnd; i++) {
        if (excludedRelIndices.has(i - startIndex)) continue;
        const arg = args[i];
        if (arg && containsAnyValue(arg)) return true;
      }
      if (firstVariadic >= 0) {
        const restElems: Type[] = [];
        for (let i = firstVariadic; i < args.length; i++) {
          pushTupleElement(args[i], flags[i], restElems, new Set<number>());
        }
        if (restElems.some((t) => containsAnyValue(t))) return true;
      }
      return false;
    }
    return getIterableElementTypes(nn, startIndex, true).some((t) => containsAnyValue(t));
  };

  const parseCanonicalNumericKey = (name: string): number | undefined => {
    if (name.length === 0) return undefined;
    const n = Number(name);
    return Number.isFinite(n) && String(n) === name ? n : undefined;
  };

  const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const templatePlaceholderPattern = (type: Type, depth = 0): string => {
    if (depth > 4) return ".*";
    if (type.isStringLiteralType()) return escapeRegex(type.value);
    if (type.isNumberLiteralType()) return escapeRegex(String(type.value));
    if (type.isBooleanLiteralType()) return type.value ? "true" : "false";
    if (type.isUnionType()) {
      const parts = (type.getTypes() ?? []).map((m) => templatePlaceholderPattern(m, depth + 1));
      return parts.length > 0 ? `(?:${parts.join("|")})` : ".*";
    }
    if ((type.flags & TypeFlags.Number) !== 0) return "-?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?";
    if ((type.flags & TypeFlags.BigInt) !== 0) return "-?\\d+";
    if ((type.flags & TypeFlags.Boolean) !== 0) return "(?:true|false)";
    if (type.isTemplateLiteralType()) return templateLiteralRegexSource(type, depth + 1);
    return ".*";
  };

  const templateLiteralRegexSource = (tpl: TemplateLiteralType, depth = 0): string => {
    const texts = tpl.texts;
    const types = tpl.getTypes() ?? [];
    let src = escapeRegex(texts[0] ?? "");
    for (let i = 0; i < types.length; i++) {
      src += templatePlaceholderPattern(types[i]!, depth);
      src += escapeRegex(texts[i + 1] ?? "");
    }
    return src;
  };

  const matchesTemplateLiteralType = (name: string, tpl: TemplateLiteralType): boolean =>
    new RegExp(`^${templateLiteralRegexSource(tpl)}$`, "s").test(name);

  const isObjectLiteralPropInFile = (sym: TsSymbol, sf: SourceFile): boolean =>
    sym.declarations.some(
      (d) =>
        d.path === sf.path &&
        (d.kind === SyntaxKind.PropertyAssignment ||
          d.kind === SyntaxKind.ShorthandPropertyAssignment),
    );

  const isNonDefaultLibExternalSymbol = (sym: TsSymbol | undefined, sf: SourceFile): boolean =>
    sym !== undefined && isDeclaredOutsideFile(sym, sf) && !isPureDefaultLibrarySymbol(sym);

  const referencesExternalNonDefaultLibType = (
    type: Type,
    sf: SourceFile,
    seen = new Set<number>(),
  ): boolean => {
    const nn = checker.getNonNullableType(type) ?? type;
    if (seen.has(nn.id)) return false;
    seen.add(nn.id);
    if (
      isNonDefaultLibExternalSymbol(nn.getSymbol(), sf) ||
      isNonDefaultLibExternalSymbol(nn.getAliasSymbol(), sf)
    ) {
      return true;
    }
    if (nn.isUnionType() || nn.isIntersectionType()) {
      return (nn.getTypes() ?? []).some((m) => referencesExternalNonDefaultLibType(m, sf, seen));
    }
    if (nn.isTypeReference()) {
      if (isNonDefaultLibExternalSymbol(nn.getTarget().getSymbol(), sf)) return true;
      return safeGetTypeArguments(nn).some(
        (a) => a !== undefined && referencesExternalNonDefaultLibType(a, sf, seen),
      );
    }
    return false;
  };

  const isExternalPropertyValue = (propSym: TsSymbol, pt: Type, sf: SourceFile): boolean => {
    if (!isSymbolDeclaredOnlyInFile(propSym, sf)) return true;
    if (isObjectLiteralPropInFile(propSym, sf)) return false;
    return referencesExternalNonDefaultLibType(pt, sf);
  };

  const getStaticPropertyKey = (keyType: Type): string | undefined => {
    const nn = checker.getNonNullableType(keyType) ?? keyType;
    if (nn.isTypeParameter()) {
      const base = checker.getBaseConstraintOfType(nn);
      return base ? getStaticPropertyKey(base) : undefined;
    }
    if (nn.isStringLiteralType()) return nn.value;
    if (nn.isNumberLiteralType()) return String(nn.value);
    if ((nn.flags & TypeFlags.UniqueESSymbol) !== 0) {
      const sym = nn.getSymbol();
      return sym ? `__@${sym.name}@${sym.id}` : undefined;
    }
    return undefined;
  };

  const matchUniqueSymbolProperty = (nn: Type, keySym: TsSymbol): TsSymbol | undefined => {
    const exactName = `__@${keySym.name}@${keySym.id}`;
    const shortName = `__@${keySym.name}`;
    const bracketName = `[Symbol.${keySym.name}]`;
    for (const prop of checker.getPropertiesOfType(nn)) {
      if (prop.name === exactName || prop.name === shortName || prop.name === bracketName) {
        return prop;
      }
    }
    return undefined;
  };

  const getExternalPropertyTypes = (
    type: Type,
    name: string,
    sf: SourceFile,
    out: Type[] = [],
    seen = new Set<number>(),
  ): readonly Type[] => {
    const nn = checker.getNonNullableType(type) ?? type;
    if (seen.has(nn.id)) return out;
    seen.add(nn.id);
    if (isWrapperType(nn)) {
      const base = checker.getBaseConstraintOfType(nn);
      return base ? getExternalPropertyTypes(base, name, sf, out, seen) : out;
    }
    if (nn.isUnionType()) {
      for (const m of nn.getTypes() ?? []) {
        getExternalPropertyTypes(m, name, sf, out, seen);
      }
      return out;
    }
    const propSym = checker.getPropertyOfType(nn, name);
    if (propSym) {
      const pt = safeGetTypeOfSymbol(propSym);
      if (pt && isExternalPropertyValue(propSym, pt, sf)) {
        out.push(pt);
      }
      return out;
    }
    if (nn.isIntersectionType()) {
      for (const m of nn.getTypes() ?? []) {
        getExternalPropertyTypes(m, name, sf, out, seen);
      }
      return out;
    }
    const numVal = parseCanonicalNumericKey(name);
    if (numVal !== undefined) {
      if (Number.isInteger(numVal) && numVal >= 0) {
        const tupleTarget = getTupleTarget(nn);
        if (tupleTarget && nn.isTypeReference()) {
          collectIterableElementTypes(nn, numVal, false, out);
        } else if (
          nn.isTypeReference() &&
          (checker.isArrayType(nn) || checker.isArrayLikeType(nn))
        ) {
          const arg = safeGetTypeArguments(nn)[0];
          if (arg) out.push(arg);
        }
      }
      for (const idx of checker.getIndexInfosOfType(nn)) {
        if (idx.declaration?.path === sf.path && !referencesExternalNonDefaultLibType(idx.valueType, sf)) {
          continue;
        }
        if ((idx.keyType.flags & (TypeFlags.Number | TypeFlags.String)) !== 0) {
          out.push(idx.valueType);
        }
      }
      return out;
    }
    for (const idx of checker.getIndexInfosOfType(nn)) {
      if (idx.declaration?.path === sf.path && !referencesExternalNonDefaultLibType(idx.valueType, sf)) {
        continue;
      }
      if (
        (idx.keyType.flags & TypeFlags.String) !== 0 ||
        (idx.keyType.isTemplateLiteralType() && matchesTemplateLiteralType(name, idx.keyType))
      ) {
        out.push(idx.valueType);
      }
    }
    return out;
  };

  const getExternalComputedPropertyTypes = (
    type: Type,
    keyType: Type,
    sf: SourceFile,
    out: Type[] = [],
    seen = new Set<number>(),
  ): readonly Type[] => {
    const nn = checker.getNonNullableType(type) ?? type;
    const keyNn = checker.getNonNullableType(keyType) ?? keyType;
    if (keyNn.isTypeParameter()) {
      const base = checker.getBaseConstraintOfType(keyNn);
      return base ? getExternalComputedPropertyTypes(nn, base, sf, out, seen) : out;
    }
    if (keyNn.isUnionType()) {
      for (const km of keyNn.getTypes() ?? []) {
        getExternalComputedPropertyTypes(nn, km, sf, out, new Set(seen));
      }
      return out;
    }
    if (keyNn.isStringLiteralType()) {
      return getExternalPropertyTypes(nn, keyNn.value, sf, out, seen);
    }
    if (keyNn.isNumberLiteralType()) {
      return getExternalPropertyTypes(nn, String(keyNn.value), sf, out, seen);
    }
    if (seen.has(nn.id)) return out;
    seen.add(nn.id);
    if (isWrapperType(nn)) {
      const base = checker.getBaseConstraintOfType(nn);
      return base ? getExternalComputedPropertyTypes(base, keyNn, sf, out, seen) : out;
    }
    if (nn.isUnionType() || nn.isIntersectionType()) {
      for (const m of nn.getTypes() ?? []) {
        getExternalComputedPropertyTypes(m, keyNn, sf, out, seen);
      }
      return out;
    }
    if ((keyNn.flags & TypeFlags.UniqueESSymbol) !== 0) {
      const keySym = keyNn.getSymbol();
      if (keySym) {
        const propSym = matchUniqueSymbolProperty(nn, keySym);
        if (propSym) {
          const pt = safeGetTypeOfSymbol(propSym);
          if (pt && isExternalPropertyValue(propSym, pt, sf)) {
            out.push(pt);
          }
          return out;
        }
      }
    }
    const isNumKey = (keyNn.flags & TypeFlags.NumberLike) !== 0;
    if (isNumKey && getTupleTarget(nn) && nn.isTypeReference()) {
      collectIterableElementTypes(nn, 0, true, out);
    }
    for (const idx of checker.getIndexInfosOfType(nn)) {
      if (idx.declaration?.path === sf.path && !referencesExternalNonDefaultLibType(idx.valueType, sf)) {
        continue;
      }
      if (
        safeIsAssignableTo(keyNn, idx.keyType) ||
        (isNumKey && (idx.keyType.flags & TypeFlags.String) !== 0)
      ) {
        out.push(idx.valueType);
      }
    }
    return out;
  };

  const hasExternalAnyOutsideKeys = (
    type: Type,
    excludedKeys: ReadonlySet<string>,
    sf: SourceFile,
    seen = new Set<number>(),
  ): boolean => {
    const nn = checker.getNonNullableType(type) ?? type;
    if (seen.has(nn.id)) return false;
    seen.add(nn.id);
    if (isWrapperType(nn)) {
      const base = checker.getBaseConstraintOfType(nn);
      return base ? hasExternalAnyOutsideKeys(base, excludedKeys, sf, seen) : false;
    }
    if (!containsAnyValue(nn)) return false;
    if (isAnyType(nn)) return true;
    if (nn.isUnionType() || nn.isIntersectionType()) {
      return (nn.getTypes() ?? []).some((m) =>
        hasExternalAnyOutsideKeys(m, excludedKeys, sf, seen),
      );
    }
    if (getTupleTarget(nn) && nn.isTypeReference()) {
      const excludedIndices = new Set<number>();
      for (const k of excludedKeys) {
        const n = parseCanonicalNumericKey(k);
        if (n !== undefined && Number.isInteger(n) && n >= 0) excludedIndices.add(n);
      }
      return hasIterableAnyOutsideIndices(nn, 0, excludedIndices);
    }
    const ownerSym = nn.isTypeReference()
      ? (nn.getTarget().getSymbol() ?? nn.getSymbol())
      : nn.getSymbol();
    for (const prop of checker.getPropertiesOfType(nn)) {
      if (excludedKeys.has(prop.name)) continue;
      const parent = prop.getParent();
      if (parent && parent !== ownerSym && isPureDefaultLibrarySymbol(parent)) continue;
      const pt = safeGetTypeOfSymbol(prop);
      if (!pt || !isExternalPropertyValue(prop, pt, sf)) continue;
      if (containsAnyValue(pt)) return true;
    }
    for (const idx of checker.getIndexInfosOfType(nn)) {
      if (idx.declaration?.path === sf.path && !referencesExternalNonDefaultLibType(idx.valueType, sf)) {
        continue;
      }
      if (containsAnyValue(idx.valueType)) return true;
    }
    return false;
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

  const stringLiteralValuesCache = new Map<number, readonly string[]>();

  const getStringLiteralValues = (root: Type): readonly string[] => {
    const cached = stringLiteralValuesCache.get(root.id);
    if (cached !== undefined) return cached;
    const out = new Set<string>();
    const seen = new Set<number>();
    const visit = (type: Type): void => {
      const hit = stringLiteralValuesCache.get(type.id);
      if (hit !== undefined) {
        for (const s of hit) out.add(s);
        return;
      }
      if (seen.has(type.id)) return;
      seen.add(type.id);
      if (type.isStringLiteralType()) {
        out.add(type.value);
        return;
      }
      if (type.isUnionType() || type.isIntersectionType()) {
        for (const m of type.getTypes() ?? []) visit(m);
        return;
      }
      if (isWrapperType(type)) {
        const base = checker.getBaseConstraintOfType(type);
        if (base) visit(base);
        if (type.isConditionalType()) {
          visit(type.getTrueType());
          visit(type.getFalseType());
        }
      }
    };
    visit(root);
    const res = [...out];
    stringLiteralValuesCache.set(root.id, res);
    return res;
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
    if (!CORE_PRIMITIVES.has(resolved.name)) return undefined;
    if (!resolved.declarations.some((d) => isTriadCorePath(d.path))) return undefined;
    return resolved.name as TriadCorePrimitive;
  };

  const getTriadCoreMemberKind = (
    type: Type,
    memberName: string,
    seen = new Set<number>(),
  ): TriadCorePrimitive | undefined => {
    const nn = checker.getNonNullableType(type) ?? type;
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
    if (!CORE_PRIMITIVES.has(resolved.name)) return undefined;
    if (!resolved.declarations.some((d) => isTriadCorePath(d.path))) return undefined;
    return resolved.name as TriadCorePrimitive;
  };

  const isUntypedFunctionType = makeCachedTypePredicate((root, seen, cache) => {
    const visit = (type: Type): boolean => {
      const nn = checker.getNonNullableType(type) ?? type;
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
      const sym = nn.isTypeReference() ? (nn.getTarget().getSymbol() ?? nn.getSymbol()) : nn.getSymbol();
      if (
        sym !== undefined &&
        (sym.name === "Function" || sym.name === "FunctionConstructor") &&
        hasDefaultLibraryDeclaration(sym)
      ) {
        return true;
      }
      if (nn.isClassOrInterface() && checker.getBaseTypes(nn).some(visit)) return true;
      if (nn.isTypeReference()) {
        const target = nn.getTarget();
        if (target.isClassOrInterface() && checker.getBaseTypes(target).some(visit)) return true;
      }
      return false;
    };
    return visit(root);
  });

  const hasCallableOrConstructSignature = makeCachedTypePredicate((root, seen, cache) => {
    const visit = (type: Type): boolean => {
      const nn = checker.getNonNullableType(type) ?? type;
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

  const isReflectApplyOrConstruct = (callNode: ast.CallExpression): boolean => {
    let callee: Node = callNode.expression;
    while (callee.kind === SyntaxKind.ParenthesizedExpression) {
      callee = (callee as ast.ParenthesizedExpression).expression;
    }
    let methodNames: readonly string[] = [];
    let recvExpr: Node | undefined;
    if (callee.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = callee as ast.PropertyAccessExpression;
      methodNames = [pa.name.text];
      recvExpr = pa.expression;
    } else if (callee.kind === SyntaxKind.ElementAccessExpression) {
      const ea = callee as ast.ElementAccessExpression;
      const argType = safeGetTypeAtLocation(ea.argumentExpression);
      methodNames = argType ? getStringLiteralValues(argType) : [];
      recvExpr = ea.expression;
    }
    if (!recvExpr || !methodNames.some((m) => m === "apply" || m === "construct")) return false;
    const recvType = safeGetTypeAtLocation(recvExpr);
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

  const getDirectCorePrimitiveProps = (
    type: Type,
  ): readonly { readonly name: string; readonly primitive: Exclude<TriadCorePrimitive, "panic"> }[] => {
    const nn = checker.getNonNullableType(type) ?? type;
    if ((nn.flags & TypeFlags.Object) === 0) return [];
    const ownerSym = nn.isTypeReference()
      ? (nn.getTarget().getSymbol() ?? nn.getSymbol())
      : nn.getSymbol();
    if (isPureDefaultLibrarySymbol(ownerSym)) return [];
    const out: { readonly name: string; readonly primitive: Exclude<TriadCorePrimitive, "panic"> }[] =
      [];
    const isNamed =
      nn.isClassOrInterface() || (nn.isTypeReference() && nn.getTarget().isClassOrInterface());
    for (const prop of checker.getPropertiesOfType(nn)) {
      if (isNamed) {
        const parent = prop.getParent();
        if (parent && parent !== ownerSym && isPureDefaultLibrarySymbol(parent)) continue;
      }
      const resolved = resolveAliased(prop);
      if (
        (resolved.name === "requires" ||
          resolved.name === "ensures" ||
          resolved.name === "invariant" ||
          resolved.name === "test") &&
        resolved.declarations.some((d) => isTriadCorePath(d.path))
      ) {
        out.push({ name: prop.name, primitive: resolved.name });
      }
    }
    return out;
  };

  const isTriadTestType = makeCachedTypePredicate((root, _seen, cache) => {
    const active = new Set<number>();
    const localTrue = new Set<number>();
    const visit = (type: Type): boolean => {
      const nn = checker.getNonNullableType(type) ?? type;
      const hit = cache.get(nn.id);
      if (hit !== undefined) return hit;
      if (localTrue.has(nn.id)) return true;
      if (active.has(nn.id)) return false;
      active.add(nn.id);
      let res = false;
      try {
        if (isWrapperType(nn)) {
          const base = checker.getBaseConstraintOfType(nn);
          res = base ? visit(base) : false;
        } else if (nn.isUnionType()) {
          const members = nn.getTypes() ?? [];
          res = members.length > 0 && members.every(visit);
        } else if (nn.isIntersectionType()) {
          res = (nn.getTypes() ?? []).some(visit);
        } else {
          const sym = nn.getSymbol();
          if (sym?.name === "Test" && sym.declarations.some((d) => isTriadCorePath(d.path))) {
            res = true;
          } else if (nn.isClassOrInterface()) {
            res = checker.getBaseTypes(nn).some(visit);
          } else if (nn.isTypeReference()) {
            const target = nn.getTarget();
            if (target.isClassOrInterface()) {
              res = checker.getBaseTypes(target).some(visit);
            }
          }
        }
      } finally {
        active.delete(nn.id);
      }
      if (res) localTrue.add(nn.id);
      return res;
    };
    return visit(root);
  });

  const isMutatingContractCall = (
    recvType: Type,
    methodName: string,
    seen = new Set<number>(),
  ): boolean => {
    const nn = checker.getNonNullableType(recvType) ?? recvType;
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
    const sym = nn.isTypeReference()
      ? (nn.getTarget().getSymbol() ?? nn.getSymbol())
      : nn.getSymbol();
    if (sym) {
      if (hasDefaultLibraryDeclaration(sym)) {
        if ((sym.name === "Map" || sym.name === "WeakMap") && MAP_MUTATORS.has(methodName)) return true;
        if ((sym.name === "Set" || sym.name === "WeakSet") && SET_MUTATORS.has(methodName)) return true;
        if (TYPED_ARRAY_NAMES.has(sym.name) && TYPED_ARRAY_MUTATORS.has(methodName)) return true;
        if (sym.name === "ObjectConstructor" && OBJECT_MUTATORS.has(methodName)) return true;
        if (sym.name === "Reflect" && REFLECT_MUTATORS.has(methodName)) return true;
        if (sym.name === "DataView" && DATAVIEW_MUTATORS.has(methodName)) return true;
        if (sym.name === "Atomics" && ATOMICS_MUTATORS.has(methodName)) return true;
        if (sym.name === "URLSearchParams" && URL_SEARCH_PARAMS_MUTATORS.has(methodName)) return true;
        if (sym.name === "ArrayBuffer" && ARRAY_BUFFER_MUTATORS.has(methodName)) return true;
        if (sym.name === "SharedArrayBuffer" && SHARED_ARRAY_BUFFER_MUTATORS.has(methodName)) return true;
      }
      if (sym.declarations.some((d) => isTriadCorePath(d.path))) {
        if (CORE_CONTAINER_MUTATORS.get(sym.name)?.has(methodName)) return true;
      }
    }
    if (nn.isClassOrInterface()) {
      if (checker.getBaseTypes(nn).some((b) => isMutatingContractCall(b, methodName, seen))) {
        return true;
      }
    }
    if (nn.isTypeReference()) {
      const target = nn.getTarget();
      if (
        target.isClassOrInterface() &&
        checker.getBaseTypes(target).some((b) => isMutatingContractCall(b, methodName, seen))
      ) {
        return true;
      }
    }
    return false;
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
    const nn = checker.getNonNullableType(type) ?? type;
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
      const sym = nn.getTarget().getSymbol() ?? nn.getSymbol();
      if (sym && isPureDefaultLibrarySymbol(sym) && ASYNC_ITERABLE_LIB_NAMES.has(sym.name)) {
        const arg = safeGetTypeArguments(nn)[0];
        if (arg) {
          collectAwaitedTypes(arg, out);
          return;
        }
      }
    }
    let foundAsync = false;
    for (const prop of checker.getPropertiesOfType(nn)) {
      if (
        prop.name !== "[Symbol.asyncIterator]" &&
        !String(prop.escapedName).startsWith("__@asyncIterator")
      ) {
        continue;
      }
      const iterFnType = safeGetTypeOfSymbol(prop);
      if (!iterFnType) continue;
      for (const sig of checker.getSignaturesOfType(iterFnType, SignatureKind.Call)) {
        const iterType = checker.getReturnTypeOfSignature(sig);
        if (!iterType) continue;
        const nextSym = checker.getPropertyOfType(iterType, "next");
        const nextType = nextSym ? safeGetTypeOfSymbol(nextSym) : undefined;
        if (!nextType) continue;
        for (const nextSig of checker.getSignaturesOfType(nextType, SignatureKind.Call)) {
          const resType = checker.getReturnTypeOfSignature(nextSig);
          if (!resType) continue;
          for (const awaited of unwrapAwaitedTypes(resType)) {
            const members = awaited.isUnionType() ? (awaited.getTypes() ?? []) : [awaited];
            for (const member of members) {
              const doneSym = checker.getPropertyOfType(member, "done");
              const doneType = doneSym ? safeGetTypeOfSymbol(doneSym) : undefined;
              if (doneType && doneType.isBooleanLiteralType() && doneType.value === true) continue;
              const valSym = checker.getPropertyOfType(member, "value");
              const valType = valSym ? safeGetTypeOfSymbol(valSym) : undefined;
              if (valType) {
                collectAwaitedTypes(valType, out);
                foundAsync = true;
              }
            }
          }
        }
      }
    }
    if (!foundAsync) {
      for (const syncElem of getIterableElementTypes(nn, 0, true)) {
        collectAwaitedTypes(syncElem, out);
      }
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
      if (sig.parameters.length === 0) {
        if (!sig.hasRestParameter) return undefined;
        const rest = checker.getRestTypeOfSignature(sig);
        if (!rest) return undefined;
        const elem = getArrayElementType(rest, 0);
        if (elem && effectiveRets.every((rt) => canAcceptReturnType(rt, elem, sigTpIds))) {
          return undefined;
        }
        continue;
      }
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
      const ownerSym = type.isTypeReference()
        ? (type.getTarget().getSymbol() ?? type.getSymbol())
        : type.getSymbol();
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
        if (type.isClassOrInterface()) {
          for (const b of checker.getBaseTypes(type)) {
            collectCapabilityNamesInto(b, out, seen, true, dataOnly);
          }
        } else if (type.isTypeReference()) {
          const target = type.getTarget();
          if (target.isClassOrInterface()) {
            for (const b of checker.getBaseTypes(target)) {
              collectCapabilityNamesInto(b, out, seen, true, dataOnly);
            }
          }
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

  const collectFunctionCapabilities = (fnDecl: Node): readonly string[] => {
    const out = new Set<string>();
    const seen = new Set<number>();
    for (const sig of getAllFunctionSignatures(fnDecl)) {
      someSignatureType(sig, { mode: "full-with-predicate" }, (child) => {
        collectCapabilityNamesInto(child, out, seen, false, false);
        return false;
      });
    }
    return [...out].sort();
  };

  /** Minimal signature determinism check used only for `strict` / `rt` functions. */
  const isDeterministicStrictType = makeCachedTypePredicate((root, seen, cache) => {
    const visit = (type: Type): boolean => {
      const hit = cache.get(type.id);
      if (hit !== undefined) return hit;
      if (seen.has(type.id)) return true;
      seen.add(type.id);
      if (isErrorType(type)) return true;
      if (
        isAnyType(type) ||
        (type.flags & (TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0
      ) {
        return false;
      }
      if (type.isTypeParameter()) {
        const base = checker.getBaseConstraintOfType(type);
        return base ? visit(base) : true;
      }
      if (isWrapperType(type)) {
        const base = checker.getBaseConstraintOfType(type);
        if (base) return visit(base);
        if (type.isConditionalType()) {
          return visit(type.getTrueType()) && visit(type.getFalseType());
        }
        return false;
      }
      if (type.isUnionType() || type.isIntersectionType()) {
        return (type.getTypes() ?? []).every(visit);
      }
      if (getTupleTarget(type) && type.isTypeReference()) {
        return safeGetTypeArguments(type).every((a) => a === undefined || visit(a));
      }
      if ((type.flags & TypeFlags.Object) !== 0) {
        if (checker.getPropertyOfType(type, "__triadCapability") !== undefined) return false;
        if (
          checker.getSignaturesOfType(type, SignatureKind.Call).length > 0 ||
          checker.getSignaturesOfType(type, SignatureKind.Construct).length > 0
        ) {
          return false;
        }
        const isMapped = type.isObjectType() && (type.objectFlags & ObjectFlags.Mapped) !== 0;
        const ownerSym = type.isTypeReference()
          ? (type.getTarget().getSymbol() ?? type.getSymbol())
          : type.getSymbol();
        if (ownerSym && !isMapped) {
          if (isPureDefaultLibrarySymbol(ownerSym)) {
            if (NON_DETERMINISTIC_DEFAULT_LIB_NAMES.has(ownerSym.name)) return false;
            return type.isTypeReference()
              ? safeGetTypeArguments(type).every((a) => a === undefined || visit(a))
              : true;
          }
          // Only skip method traversal on named @triad/core containers (Slice/Vec/etc.), never anonymous `__type` literals like Result branches.
          const isNamedCoreContainer =
            ownerSym.name !== "Test" &&
            ownerSym.name !== "__type" &&
            ownerSym.name !== "__object" &&
            ownerSym.declarations.some((d) => isTriadCorePath(d.path));
          if (isNamedCoreContainer) {
            return type.isTypeReference()
              ? safeGetTypeArguments(type).every((a) => a === undefined || visit(a))
              : true;
          }
        }
        const props = checker.getPropertiesOfType(type);
        const idxs = checker.getIndexInfosOfType(type);
        if (props.length === 0 && idxs.length === 0) {
          if (
            !isMapped &&
            type.isObjectType() &&
            (type.objectFlags & ObjectFlags.Anonymous) !== 0
          ) {
            return false;
          }
          if (isMapped) {
            const aliasSym = type.getAliasSymbol();
            const aliasArgs = type.getAliasTypeArguments();
            const isConcreteEmptyPickOmit =
              aliasSym !== undefined &&
              isPureDefaultLibrarySymbol(aliasSym) &&
              (aliasSym.name === "Pick" || aliasSym.name === "Omit") &&
              aliasArgs.every((a) => !isWrapperType(a));
            if (
              isConcreteEmptyPickOmit ||
              ((type.objectFlags & ObjectFlags.CouldContainTypeVariables) === 0 &&
                aliasSym?.name !== "Record")
            ) {
              return false;
            }
          }
        }
        return !someObjectChildType(type, { includeSignatures: "none" }, (child) => !visit(child));
      }
      return true;
    };
    return visit(root);
  });

  const isDeterministicStrictFunction = (fnDecl: Node): boolean => {
    const sigs = getAllFunctionSignatures(fnDecl);
    if (sigs.length === 0) return false;
    for (const sig of sigs) {
      if (
        someSignatureType(
          sig,
          { mode: "full-with-predicate" },
          (child) => !isDeterministicStrictType(child),
        )
      ) {
        return false;
      }
    }
    return true;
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
      someSignatureType(sig, { mode: "full-with-predicate" }, (child) => {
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
    getUninstantiatedMappedValueType,
    someObjectChildType,
    containsDirectAny,
    containsAnyValue,
    hasCapabilityMarker,
    hasHeldCapability,
    getFunctionSignatureCapabilityType,
    isBuiltinPromiseSymbol,
    isPromiseType,
    isBooleanType,
    isSafeStrictEqualityPair,
    isAmbientGlobalSymbol,
    isDeclaredOutsideFile,
    isSymbolDeclaredOnlyInFile,
    pushTupleElement,
    collectIterableElementTypes,
    getIterableElementTypes,
    hasIterableAnyOutsideIndices,
    parseCanonicalNumericKey,
    matchesTemplateLiteralType,
    getStaticPropertyKey,
    getExternalPropertyTypes,
    getExternalComputedPropertyTypes,
    hasExternalAnyOutsideKeys,
    getBannedAmbientMemberTypeOwner,
    getStringLiteralValues,
    isModuleNamespaceType,
    getTriadCoreSymbolKind,
    getTriadCoreMemberKind,
    isUntypedFunctionType,
    hasCallableOrConstructSignature,
    isReflectApplyOrConstruct,
    getDirectCorePrimitiveProps,
    isTriadTestType,
    isMutatingContractCall,
    unwrapAwaitedTypes,
    getAsyncIterableElementTypes,
    checkEnsuresPredicateType,
    collectCapabilityNames,
    collectHeldCapabilityNames,
    collectConstructorCapabilities,
    collectFunctionCapabilities,
    isDeterministicStrictFunction,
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
