// TypeNode, interface/alias hierarchy, module constant, signature resolution, and instantiated type validation for strict/rt.
import { isAsyncFn, unwrapConstExpr, unwrapParens } from "./ast-utils.ts";
import {
  bindEagerTypeParams,
  checkTypeExpansionCycle,
  extractTypeAliasOrInterfaces,
  isValidStrictOptionInner,
  parsePropertySignatureHeader,
  resolveBasicScalarOrLiteralTypeNode,
  resolveCoreNumTypeName,
  walkInterfaceHierarchyAst,
  type TypeExpansionEntry,
} from "./ast-type-resolve.ts";
import { C_IDENT, isCAbiParamType, isCAbiReturnType } from "./cdecl.ts";
import {
  ALLOWED_MATH_CONSTS,
  ALLOWED_NUMBER_CONSTS,
  MATH_CONST_VALUES,
  NUMBER_CONST_VALUES,
  RESERVED_OWNED_STRUCT_PROPS,
  getFunctionDeclLayer,
  getFunctionDeclUnsafe,
  getSourceFileOf,
  getStaticPropName,
  isResultLikeRecord,
  isSimpleLiteralExpr,
  parseLitValue,
  type ModuleConstValue,
  type ParsedFnSig,
  type StrictCheckContext,
  type TypeResolveCtx,
} from "./strict-context.ts";

export { isValidStrictOptionInner as isValidOptionInner };
import {
  ALLOC_T,
  ARENA_MARK_T,
  ARENA_T,
  BOOL_T,
  ERR_T,
  F64_T,
  FFI_T,
  I64_MAX,
  NEVER_T,
  NUM_TYPE_SET,
  UNDEF_T,
  VOID_T,
  arenaBufT,
  canonicalStrictTypeKey,
  chandleT,
  checkNumericLiteralRange,
  constPtrT,
  ctypeT,
  findCapabilityKindInStrictType,
  findUniqueTaggedDiscriminant,
  fnT,
  formatStrictType,
  handleT,
  hasPtrStrictType,
  hasRawPtrStrictType,
  isAssignableStrictType,
  isBigIntNum,
  isBorrowStrictType,
  isBorrowableStrictType,
  isCopyStrictType,
  isDisallowedResultPayloadStrictType,
  isFloatNum,
  isNumericMismatch,
  isOwnedStrictType,
  isPtrTargetStrictType,
  isSendStrictType,
  isValidOwnedStructFieldType,
  mutT,
  numT,
  optionT,
  poolT,
  ptrT,
  recordT,
  refT,
  resourceT,
  resultT,
  ringPairT,
  ringRxT,
  ringTxT,
  sliceT,
  strLitT,
  strLitUnionT,
  taggedUnionT,
  tparamT,
  vecT,
  type NumType,
  type StrictField,
  type StrictType,
  type TaggedVariant,
} from "./strict-types.ts";
import { NodeFlags, SyntaxKind, type Node, type TsSymbol, type ts } from "./ts-host.ts";

function resolveMembers(
  ctx: StrictCheckContext,
  members: readonly ts.TypeElement[],
  tctx: TypeResolveCtx,
  outFields: Map<string, StrictField>,
): boolean {
  for (const m of members) {
    const parsed = parsePropertySignatureHeader(m);
    if (!parsed.ok) {
      ctx.emitStrict(
        "E4002",
        tctx.reportNode,
        parsed.reason === "not-property"
          ? "Strict/rt records and structs cannot contain methods or index signatures"
          : "Computed property names are not allowed in strict/rt records",
      );
      return false;
    }
    const { name, optional, readonly: isReadonly, type: propType, site: ps } = parsed.prop;
    const propSite = getSourceFileOf(ps) === ctx.sf ? ps : tctx.reportNode;
    if (tctx.allowOwnedStructBody && RESERVED_OWNED_STRUCT_PROPS.has(name)) {
      ctx.emitStrict(
        "E4002",
        propSite,
        `OwnedStruct field name '${name}' is reserved for native handle prototype methods`,
      );
      return false;
    }
    if (optional) {
      ctx.emitStrict(
        "E4002",
        propSite,
        `Optional property '${name}?' is not allowed in strict/rt; use '${name}: T | undefined'`,
      );
      return false;
    }
    if (!tctx.allowOwnedStructBody && !isReadonly) {
      ctx.emitStrict(
        "E4002",
        propSite,
        `Plain strict/rt record property '${name}' must be 'readonly'; use OwnedStruct<T> for mutable structs`,
      );
      return false;
    }
    if (!propType) {
      ctx.emitStrict("E4002", tctx.reportNode, `Property '${name}' in strict/rt requires an explicit type`);
      return false;
    }
    const ft = resolveTypeNode(ctx, propType, {
      ...tctx,
      allowOwnedStructBody: false,
      allowVoid: false,
      allowAlloc: false,
      allowFfi: false,
      allowPtrFn: false,
      allowCType: false,
      allowResource: false,
      reportNode: getSourceFileOf(propType) === ctx.sf ? propType : tctx.reportNode,
    });
    if (ft.k === "error") return false;
    const typeSite = getSourceFileOf(propType) === ctx.sf ? propType : tctx.reportNode;
    if (tctx.allowOwnedStructBody) {
      if (!isValidOwnedStructFieldType(ft)) {
        ctx.emitStrict(
          "E4002",
          typeSite,
          `OwnedStruct field '${name}' has invalid type '${formatStrictType(ft)}'; only Copy or direct Owned types (Vec/Pool/Arena/OwnedStruct) are allowed`,
        );
        return false;
      }
    } else if (!isCopyStrictType(ft)) {
      ctx.emitStrict(
        "E4002",
        typeSite,
        `Plain strict/rt record field '${name}' must be Copy (got '${formatStrictType(ft)}'); use OwnedStruct<T> for owned fields`,
      );
      return false;
    }
    outFields.set(name, { name, type: ft, readonly: isReadonly });
  }
  return true;
}

function combineNonNullishUnion(
  ctx: StrictCheckContext,
  members: readonly StrictType[],
  reportNode: Node,
): StrictType {
  if (members.length === 1) return members[0]!;
  if (members.every((m) => m.k === "strLit")) {
    return strLitUnionT(members.map((m) => (m as Extract<StrictType, { readonly k: "strLit" }>).value));
  }
  if (members.every((m) => isResultLikeRecord(m))) {
    const recs = members as readonly Extract<StrictType, { readonly k: "record" }>[];
    const disc = findUniqueTaggedDiscriminant(recs);
    if (disc.kind === "none") {
      ctx.emitStrict(
        "E4002",
        reportNode,
        "Tagged union variants in strict/rt must share a unique 'readonly' string literal discriminant property",
      );
      return ERR_T;
    }
    if (disc.kind === "duplicate") {
      ctx.emitStrict(
        "E4002",
        reportNode,
        `Duplicate tagged union discriminant '${disc.discriminant}' value '${disc.tag}'`,
      );
      return ERR_T;
    }
    if (disc.kind === "ambiguous") {
      ctx.emitStrict(
        "E4002",
        reportNode,
        `Ambiguous tagged union discriminants (${disc.candidates.map((c) => `'${c}'`).join(", ")}); variants must have a single unique 'readonly' string literal discriminant`,
      );
      return ERR_T;
    }
    const variants: TaggedVariant[] = recs.map((m) => {
      const df = m.fields.find((f) => f.name === disc.discriminant)!;
      return {
        tag: (df.type as Extract<StrictType, { readonly k: "strLit" }>).value,
        fields: m.fields,
      };
    });
    return taggedUnionT(variants, disc.discriminant);
  }
  ctx.emitStrict(
    "E4002",
    reportNode,
    "Unsupported union in strict/rt; use Result<T, E>, T | undefined, string literal unions, or tagged unions with a unique readonly string literal discriminant",
  );
  return ERR_T;
}

function bindStrictTypeParams(
  ctx: StrictCheckContext,
  symName: string,
  typeParams: readonly ts.TypeParameterDeclaration[],
  typeArguments: readonly ts.TypeNode[] | undefined,
  parentTParams: ReadonlyMap<string, StrictType>,
  tctx: TypeResolveCtx,
  rNode: Node,
  expansionStack: readonly TypeExpansionEntry[],
  missingLabel: string,
): { readonly ok: true; readonly bound: Map<string, StrictType>; readonly argsKey: string } | { readonly ok: false } {
  const res = bindEagerTypeParams(typeParams, typeArguments, parentTParams, (argNode, scope) => {
    const ty = resolveTypeNode(ctx, argNode, {
      ...tctx,
      tparams: scope,
      allowOwnedStructBody: false,
      allowVoid: false,
      allowAlloc: false,
      allowFfi: false,
      allowPtrFn: false,
      allowCType: false,
      allowResource: false,
      reportNode: getSourceFileOf(argNode) === ctx.sf ? argNode : rNode,
      expansionStack,
    });
    return ty.k === "error" ? undefined : ty;
  });
  if (!res.ok) {
    if (res.missingParam) {
      ctx.emitStrict("E4002", rNode, `Missing type argument for ${missingLabel} '${symName}<${res.missingParam}>'`);
    }
    return { ok: false };
  }
  return { ok: true, bound: res.bound, argsKey: res.args.map(canonicalStrictTypeKey).join(",") };
}

function collectInterfaceHierarchy(
  ctx: StrictCheckContext,
  rootSym: TsSymbol,
  curSym: TsSymbol,
  curDecls: readonly ts.InterfaceDeclaration[],
  curTParams: ReadonlyMap<string, StrictType>,
  curStack: readonly TypeExpansionEntry[],
  tctx: TypeResolveCtx,
  rNode: Node,
  fields: Map<string, StrictField>,
): boolean {
  return walkInterfaceHierarchyAst(curSym, curDecls, curTParams, curStack, {
    host: ctx.host,
    onUnresolvedBase: () => {},
    onCapabilityBase: () => {
      if (tctx.layer !== "rt") {
        ctx.emitStrict("E4002", rNode, `Capability interface '${rootSym.name}' is not allowed in strict/rt`);
      }
    },
    onNonNativeBase: (cSym, baseSym) => {
      ctx.emitStrict("E4002", rNode, `Interface '${cSym.name}' extends non-Native type '${baseSym.name}'`);
    },
    bindBaseArgs: (_cSym, baseSym, typeParams, typeArgs, parentState, parentStack) => {
      const res = bindStrictTypeParams(
        ctx,
        baseSym.name,
        typeParams,
        typeArgs,
        parentState,
        tctx,
        rNode,
        parentStack,
        "base",
      );
      return res.ok ? { ok: true, nextState: res.bound, argsKey: res.argsKey } : { ok: false };
    },
    onCycle: (baseSym, kind) => {
      ctx.emitStrict(
        kind === "recursive" ? "E4002" : "E4010",
        rNode,
        kind === "polymorphic"
          ? `Polymorphic recursive interface '${baseSym.name}' is not allowed in strict/rt`
          : kind === "depth"
            ? `Interface inheritance depth exceeded for '${baseSym.name}'`
            : `Recursive interface '${baseSym.name}' cannot be represented in strict/rt flat native layout`,
      );
    },
    onBaseAlias: (cSym, baseSym, baseAlias, baseState, baseStack) => {
      const aliasTy = resolveTypeNode(ctx, baseAlias.type, {
        ...tctx,
        allowOwnedStructBody: false,
        tparams: baseState,
        reportNode: rNode,
        expansionStack: baseStack,
      });
      if (aliasTy.k === "error") return false;
      if (aliasTy.k !== "record" || aliasTy.ownedStruct) {
        ctx.emitStrict(
          "E4002",
          rNode,
          aliasTy.k === "record"
            ? `Interface '${cSym.name}' cannot extend OwnedStruct '${baseSym.name}'`
            : `Interface '${cSym.name}' extends non-record type '${baseSym.name}'`,
        );
        return false;
      }
      for (const f of aliasTy.fields) fields.set(f.name, f);
      return true;
    },
    onMembers: (members, _cSym, state, stack) =>
      resolveMembers(ctx, members, { ...tctx, tparams: state, reportNode: rNode, expansionStack: stack }, fields),
  });
}

export function validateOwnedStructFields(
  ctx: StrictCheckContext,
  fields: readonly StrictField[],
  reportNode: Node,
  typeMsgPrefix = "OwnedStruct",
): boolean {
  for (const f of fields) {
    if (RESERVED_OWNED_STRUCT_PROPS.has(f.name)) {
      ctx.emitStrict(
        "E4002",
        reportNode,
        `OwnedStruct field name '${f.name}' is reserved for native handle prototype methods`,
      );
      return false;
    }
    if (!isValidOwnedStructFieldType(f.type)) {
      ctx.emitStrict(
        "E4002",
        reportNode,
        `${typeMsgPrefix} field '${f.name}' has invalid type '${formatStrictType(f.type)}'`,
      );
      return false;
    }
  }
  return true;
}

function resolveCoreTypeRef(
  ctx: StrictCheckContext,
  tr: ts.TypeReferenceNode,
  sym: TsSymbol,
  tctx: TypeResolveCtx,
  rNode: Node,
  resolveArg: (
    idx: number,
    opts?: { allowOwnedStructBody?: boolean; allowVoid?: boolean; allowPtrFn?: boolean; allowCType?: boolean },
  ) => StrictType,
): StrictType {
  const name = sym.name;
  const numPrim = resolveCoreNumTypeName(name);
  if (numPrim) return numPrim;
  if (name === "Alloc") {
    if (tctx.layer === "rt") return ERR_T; // Overlay already emits E4006.
    if (tctx.allowAlloc) return ALLOC_T;
    ctx.emitStrict("E4002", rNode, "'Alloc' capability can only appear as a strict function parameter");
    return ERR_T;
  }
  if (name === "Ffi") {
    if (tctx.layer === "rt") return ERR_T; // Overlay already emits E4006.
    if (tctx.allowFfi) return FFI_T;
    ctx.emitStrict("E4002", rNode, "'Ffi' capability can only appear as a strict function parameter");
    return ERR_T;
  }
  if (name === "CType") {
    const arg0 = tr.typeArguments?.[0];
    if (
      tr.typeArguments?.length !== 1 ||
      !arg0 ||
      arg0.kind !== SyntaxKind.LiteralType ||
      (arg0 as ts.LiteralTypeNode).literal.kind !== SyntaxKind.StringLiteral
    ) {
      ctx.emitStrict("E4007", rNode, "'CType' requires a single string literal C type name");
      return ERR_T;
    }
    const cname = ((arg0 as ts.LiteralTypeNode).literal as ts.StringLiteral).text;
    if (!C_IDENT.test(cname)) {
      ctx.emitStrict("E4007", arg0, `'${cname}' is not a valid C type identifier`);
      return ERR_T;
    }
    if (!tctx.allowCType) {
      ctx.emitStrict(
        "E4007",
        rNode,
        `Opaque 'CType<"${cname}">' cannot be used by value; wrap in 'Ptr', 'ConstPtr', 'CHandle', or pass to 'Ptr.sizeOf'`,
      );
      return ERR_T;
    }
    return ctypeT(cname);
  }
  if (name === "CStruct") {
    ctx.emitStrict(
      "E4007",
      rNode,
      "'CStruct<T>' can only be declared inside 'declare module \"c:...\"' in '*.c.d.ts'",
    );
    return ERR_T;
  }
  if (name === "Ptr" || name === "ConstPtr") {
    const isConst = name === "ConstPtr";
    const inner = resolveArg(0, { allowVoid: true, allowPtrFn: !isConst, allowCType: true });
    if (inner.k === "error") return ERR_T;
    if (!isPtrTargetStrictType(inner, !isConst)) {
      ctx.emitStrict(
        "E4007",
        rNode,
        `'${name}<${formatStrictType(inner)}>' target type is not valid for '${name}'`,
      );
      return ERR_T;
    }
    return isConst ? constPtrT(inner) : ptrT(inner);
  }
  if (name === "CHandle") {
    const inner = resolveArg(0, { allowVoid: true, allowCType: true });
    if (inner.k === "error") return ERR_T;
    if (inner.k === "fn" || hasPtrStrictType(inner)) {
      ctx.emitStrict(
        "E4008",
        rNode,
        `'CHandle<${formatStrictType(inner)}>' cannot wrap function pointers or raw pointer types`,
      );
      return ERR_T;
    }
    if (!isPtrTargetStrictType(inner, false)) {
      ctx.emitStrict(
        "E4007",
        rNode,
        `'CHandle<${formatStrictType(inner)}>' target type is not valid for 'CHandle'`,
      );
      return ERR_T;
    }
    return chandleT(inner);
  }
  if (name === "Resource") {
    if (!tctx.allowResource) {
      ctx.emitStrict("E3004", rNode, "'Resource<T>' can only appear as a 'using' local binding");
      return ERR_T;
    }
    const inner = resolveArg(0);
    if (inner.k === "error") return ERR_T;
    if (
      inner.k === "resource" ||
      isBorrowStrictType(inner) ||
      inner.k === "alloc" ||
      inner.k === "ffi"
    ) {
      ctx.emitStrict(
        "E4002",
        rNode,
        `'Resource<${formatStrictType(inner)}>' cannot wrap '${formatStrictType(inner)}'`,
      );
      return ERR_T;
    }
    return resourceT(inner);
  }
  if (name === "Arena") return ARENA_T;
  if (name === "ArenaMark") return ARENA_MARK_T;
  if (name === "Vec" || name === "Slice" || name === "Pool" || name === "Handle" || name === "ArenaBuf") {
    const elem = resolveArg(0);
    if (elem.k === "error") return ERR_T;
    if (!isCopyStrictType(elem)) {
      ctx.emitStrict("E4002", rNode, `'${name}<${formatStrictType(elem)}>' element type must be Native & Copy`);
      return ERR_T;
    }
    if (name === "Vec") return vecT(elem);
    if (name === "Slice") return sliceT(elem);
    if (name === "Pool") return poolT(elem);
    if (name === "Handle") return handleT(elem);
    return arenaBufT(elem);
  }
  if (name === "RingTx" || name === "RingRx" || name === "RingPair") {
    const elem = resolveArg(0);
    if (elem.k === "error") return ERR_T;
    if (!isCopyStrictType(elem)) {
      ctx.emitStrict("E4002", rNode, `'${name}<${formatStrictType(elem)}>' element type must be Native & Copy & Send`);
      return ERR_T;
    }
    if (!isSendStrictType(elem)) {
      ctx.emitStrict("E2010", rNode, `'${name}<${formatStrictType(elem)}>' element type is not Send`);
      return ERR_T;
    }
    if (name === "RingTx") return ringTxT(elem);
    if (name === "RingRx") return ringRxT(elem);
    return ringPairT(elem);
  }
  if (name === "OwnedStruct") {
    const inner = resolveArg(0, { allowOwnedStructBody: true });
    if (inner.k === "error") return ERR_T;
    if (inner.k !== "record") {
      ctx.emitStrict("E4002", rNode, `'OwnedStruct<T>' requires a struct/record type (got '${formatStrictType(inner)}')`);
      return ERR_T;
    }
    if (!validateOwnedStructFields(ctx, inner.fields, rNode)) return ERR_T;
    return { ...inner, ownedStruct: true };
  }
  if (name === "Ref" || name === "Mut") {
    const inner = resolveArg(0);
    if (inner.k === "error") return ERR_T;
    if (!isBorrowableStrictType(inner)) {
      ctx.emitStrict(
        "E4002",
        rNode,
        `'${name}<T>' can only wrap Slice, Vec, Pool, Arena, RingTx, RingRx, CHandle, or OwnedStruct (got '${formatStrictType(inner)}')`,
      );
      return ERR_T;
    }
    return name === "Ref" ? refT(inner) : mutT(inner);
  }
  if (name === "Result") {
    const ok = resolveArg(0, { allowVoid: true });
    const err = resolveArg(1, { allowVoid: true });
    if (ok.k === "error" || err.k === "error") return ERR_T;
    if (isDisallowedResultPayloadStrictType(ok)) {
      ctx.emitStrict("E4002", rNode, `'Result' ok type cannot be '${formatStrictType(ok)}'`);
      return ERR_T;
    }
    if (isDisallowedResultPayloadStrictType(err)) {
      ctx.emitStrict("E4002", rNode, `'Result' error type cannot be '${formatStrictType(err)}'`);
      return ERR_T;
    }
    return resultT(ok, err);
  }
  return ctx.emitStrictUnlessRtCap(tr, tctx.layer, "E4002", rNode, `'${name}' is not a Native type allowed in strict/rt`);
}

function resolveTypeRef(
  ctx: StrictCheckContext,
  tr: ts.TypeReferenceNode,
  tctx: TypeResolveCtx,
  rNode: Node,
): StrictType {
  if (tr.typeName.kind === SyntaxKind.Identifier) {
    const tp = tctx.tparams.get((tr.typeName as ts.Identifier).text);
    if (tp) {
      if (tr.typeArguments && tr.typeArguments.length > 0) {
        ctx.emitStrict("E4002", rNode, "Type parameter cannot take type arguments");
        return ERR_T;
      }
      if (tctx.allowOwnedStructBody && tp.k === "record") {
        if (!validateOwnedStructFields(ctx, tp.fields, tctx.reportNode)) return ERR_T;
      }
      return tp;
    }
  }

  // 0. CStruct imported from ambient `*.c.d.ts` `declare module "c:..."`
  const cdecl = ctx.resolveCDecl(tr.typeName);
  if (cdecl?.k === "cstruct") {
    if (tr.typeArguments && tr.typeArguments.length > 0) {
      ctx.emitStrict("E4007", rNode, `CStruct '${cdecl.name}' takes no type arguments`);
      return ERR_T;
    }
    return cdecl.type;
  }

  const sym = ctx.resolveSymbol(tr.typeName);
  if (!sym) return ERR_T; // TS already reports unresolved name.

  const resolveArg = (
    idx: number,
    opts?: { allowOwnedStructBody?: boolean; allowVoid?: boolean; allowPtrFn?: boolean; allowCType?: boolean },
  ): StrictType => {
    const arg = tr.typeArguments?.[idx];
    if (!arg) {
      ctx.emitStrict("E4002", rNode, `Missing type argument #${idx + 1} for '${sym.name}'`);
      return ERR_T;
    }
    return resolveTypeNode(ctx, arg, {
      ...tctx,
      allowOwnedStructBody: opts?.allowOwnedStructBody ?? false,
      allowVoid: opts?.allowVoid ?? false,
      allowAlloc: false,
      allowFfi: false,
      allowPtrFn: opts?.allowPtrFn ?? false,
      allowCType: opts?.allowCType ?? false,
      allowResource: false,
      reportNode: getSourceFileOf(arg) === ctx.sf ? arg : rNode,
    });
  };

  // 1. @triad/core built-in native types
  if (sym.declarations.some((d) => ctx.host.isTriadCorePath(d.path))) {
    return resolveCoreTypeRef(ctx, tr, sym, tctx, rNode, resolveArg);
  }

  // 2. Default-lib / utility types (Array, Map, Set, Promise, Pick, Omit, Readonly, Record, Object, Math, Date, ...)
  if (ctx.host.isPureDefaultLibrarySymbol(sym)) {
    return ctx.emitStrictUnlessRtCap(tr, tctx.layer, "E4002", rNode, `'${sym.name}' is not supported in strict/rt`);
  }

  // 3. User-defined TypeAliasDeclaration / InterfaceDeclaration
  const { aliasDecl, ifaceDecls } = extractTypeAliasOrInterfaces(sym);

  if (!aliasDecl && ifaceDecls.length === 0) {
    return ctx.emitStrictUnlessRtCap(tr, tctx.layer, "E4002", rNode, `'${sym.name}' is not a Native type allowed in strict/rt`);
  }

  const typeParams = aliasDecl?.typeParameters ?? ifaceDecls[0]?.typeParameters ?? [];
  const boundRes = bindStrictTypeParams(
    ctx,
    sym.name,
    typeParams,
    tr.typeArguments,
    tctx.tparams,
    tctx,
    rNode,
    tctx.expansionStack,
    "type",
  );
  if (!boundRes.ok) return ERR_T;

  const cycle = checkTypeExpansionCycle(tctx.expansionStack, sym.id, boundRes.argsKey);
  if (cycle !== "ok") {
    ctx.emitStrict(
      cycle === "recursive" ? "E4002" : "E4010",
      rNode,
      cycle === "polymorphic"
        ? `Polymorphic recursive type '${sym.name}' is not allowed in strict/rt`
        : cycle === "depth"
          ? `Type alias expansion depth exceeded for '${sym.name}'`
          : `Recursive type '${sym.name}' cannot be represented in strict/rt flat native layout`,
    );
    return ERR_T;
  }

  const nextStack = [...tctx.expansionStack, { symId: sym.id, argsKey: boundRes.argsKey }];

  if (aliasDecl) {
    return resolveTypeNode(ctx, aliasDecl.type, {
      ...tctx,
      tparams: boundRes.bound,
      reportNode: rNode,
      expansionStack: nextStack,
    });
  }

  // InterfaceDeclaration(s): recursively collect fields (including generic & transitive extends) and reject Capability chains
  if (ctx.hasRtCapabilityType(tr, tctx.layer)) return ERR_T;
  const fields = new Map<string, StrictField>();
  if (!collectInterfaceHierarchy(ctx, sym, sym, ifaceDecls, boundRes.bound, nextStack, tctx, rNode, fields)) {
    return ERR_T;
  }
  if (fields.size === 0) {
    ctx.emitStrict("E4002", rNode, `Empty interface '${sym.name}' is not allowed in strict/rt`);
    return ERR_T;
  }
  return recordT([...fields.values()], tctx.allowOwnedStructBody);
}

export function resolveTypeNode(
  ctx: StrictCheckContext,
  node: ts.TypeNode,
  tctx: TypeResolveCtx,
): StrictType {
  const rNode = getSourceFileOf(node) === ctx.sf ? node : tctx.reportNode;
  const basic = resolveBasicScalarOrLiteralTypeNode(node);
  if (basic.ok) return basic.ty;
  if (basic.reason === "null-type") {
    ctx.emitStrict("E4002", rNode, "'null' is not allowed in strict/rt; use 'undefined'");
    return ERR_T;
  }
  if (basic.reason === "unsupported-literal") {
    ctx.emitStrict("E4002", rNode, "Unsupported literal type in strict/rt");
    return ERR_T;
  }
  switch (node.kind) {
    case SyntaxKind.ParenthesizedType:
      return resolveTypeNode(ctx, (node as ts.ParenthesizedTypeNode).type, tctx);
    case SyntaxKind.VoidKeyword:
      if (tctx.allowVoid) return VOID_T;
      ctx.emitStrict("E4002", rNode, "'void' is only allowed as a return type or Result payload in strict/rt");
      return ERR_T;
    case SyntaxKind.NeverKeyword:
      return NEVER_T;
    case SyntaxKind.AnyKeyword:
      return ERR_T; // Overlay already emits E1004.
    case SyntaxKind.BigIntKeyword:
      ctx.emitStrict("E4002", rNode, "Bare 'bigint' is forbidden in strict/rt; specify 'i64' or 'u64'");
      return ERR_T;
    case SyntaxKind.StringKeyword:
      ctx.emitStrict(
        "E4002",
        rNode,
        "'string' is managed-only and not allowed in strict/rt; use string literal unions or byte slices",
      );
      return ERR_T;
    case SyntaxKind.UnknownKeyword:
    case SyntaxKind.ObjectKeyword:
    case SyntaxKind.SymbolKeyword:
      ctx.emitStrict("E4002", rNode, "Non-Native type is not allowed in strict/rt");
      return ERR_T;
    case SyntaxKind.FunctionType: {
      if (tctx.allowPtrFn) {
        const ft = node as ts.FunctionTypeNode;
        if (ft.typeParameters && ft.typeParameters.length > 0) {
          ctx.emitStrict("E4007", rNode, "C function pointer types cannot have type parameters");
          return ERR_T;
        }
        const paramTypes: StrictType[] = [];
        for (const p of ft.parameters) {
          if (p.dotDotDotToken || p.questionToken) {
            ctx.emitStrict("E4007", getSourceFileOf(p) === ctx.sf ? p : rNode, "C function pointer parameters cannot be optional or rest");
            return ERR_T;
          }
          if (!p.type) {
            ctx.emitStrict("E4007", getSourceFileOf(p) === ctx.sf ? p : rNode, "C function pointer parameters require explicit types");
            return ERR_T;
          }
          const pt = resolveTypeNode(ctx, p.type, {
            ...tctx,
            allowOwnedStructBody: false,
            allowVoid: false,
            allowAlloc: false,
            allowFfi: false,
            allowPtrFn: false,
            allowCType: false,
            allowResource: false,
            reportNode: getSourceFileOf(p.type) === ctx.sf ? p.type : rNode,
          });
          if (pt.k === "error") return ERR_T;
          if (!isCAbiParamType(pt)) {
            ctx.emitStrict(
              "E4007",
              getSourceFileOf(p.type) === ctx.sf ? p.type : rNode,
              `C function pointer parameter type '${formatStrictType(pt)}' is not C-ABI compatible`,
            );
            return ERR_T;
          }
          paramTypes.push(pt);
        }
        if (!ft.type) {
          ctx.emitStrict("E4007", rNode, "C function pointer requires an explicit return type");
          return ERR_T;
        }
        const ftRetNode = ft.type;
        const rt = resolveTypeNode(ctx, ftRetNode, {
          ...tctx,
          allowOwnedStructBody: false,
          allowVoid: true,
          allowAlloc: false,
          allowFfi: false,
          allowPtrFn: false,
          allowCType: false,
          allowResource: false,
          reportNode: getSourceFileOf(ftRetNode) === ctx.sf ? ftRetNode : rNode,
        });
        if (rt.k === "error") return ERR_T;
        if (!isCAbiReturnType(rt)) {
          ctx.emitStrict(
            "E4007",
            getSourceFileOf(ftRetNode) === ctx.sf ? ftRetNode : rNode,
            `C function pointer return type '${formatStrictType(rt)}' is not C-ABI compatible`,
          );
          return ERR_T;
        }
        return fnT(paramTypes, rt);
      }
      return ctx.emitStrictUnlessRtCap(
        node,
        tctx.layer,
        "E4003",
        rNode,
        "Function values and callbacks are not supported in strict/rt; use Ptr<(...) => R> with cfn(...) for C callbacks",
      );
    }
    case SyntaxKind.ConstructorType:
      return ctx.emitStrictUnlessRtCap(node, tctx.layer, "E4003", rNode, "Function values and callbacks are not supported in strict/rt");
    case SyntaxKind.ArrayType:
    case SyntaxKind.TupleType:
    case SyntaxKind.IntersectionType:
    case SyntaxKind.ConditionalType:
    case SyntaxKind.MappedType:
    case SyntaxKind.IndexedAccessType:
    case SyntaxKind.TypeQuery:
    case SyntaxKind.TypeOperator:
    case SyntaxKind.TemplateLiteralType:
    case SyntaxKind.ImportType:
    case SyntaxKind.TypePredicate:
      return ctx.emitStrictUnlessRtCap(node, tctx.layer, "E4002", rNode, "Non-Native TypeScript type syntax is not allowed in strict/rt");
    case SyntaxKind.TypeLiteral: {
      const tl = node as ts.TypeLiteralNode;
      if (tl.members.length === 0) {
        ctx.emitStrict("E4002", rNode, "Empty object type '{}' is not allowed in strict/rt");
        return ERR_T;
      }
      const fields = new Map<string, StrictField>();
      if (!resolveMembers(ctx, tl.members, { ...tctx, reportNode: rNode }, fields)) return ERR_T;
      return recordT([...fields.values()], tctx.allowOwnedStructBody);
    }
    case SyntaxKind.UnionType: {
      const ut = node as ts.UnionTypeNode;
      const resolved: StrictType[] = [];
      const flatten = (t: StrictType): void => {
        if (t.k === "strLitUnion") {
          for (const v of t.values) resolved.push(strLitT(v));
        } else if (t.k === "taggedUnion") {
          for (const v of t.variants) resolved.push(recordT(v.fields, false));
        } else {
          resolved.push(t);
        }
      };
      for (const m of ut.types) {
        const mt = resolveTypeNode(ctx, m, {
          ...tctx,
          allowOwnedStructBody: false,
          allowVoid: false,
          allowAlloc: false,
          allowFfi: false,
          allowPtrFn: false,
          allowCType: false,
          allowResource: false,
          reportNode: getSourceFileOf(m) === ctx.sf ? m : rNode,
        });
        if (mt.k === "error") return ERR_T;
        flatten(mt);
      }
      const hasUndef = resolved.some((m) => m.k === "undefined");
      const nonUndef = resolved.filter((m) => m.k !== "undefined");
      if (hasUndef) {
        if (nonUndef.length === 0) return UNDEF_T;
        const inner = combineNonNullishUnion(ctx, nonUndef, rNode);
        if (inner.k === "error") return ERR_T;
        if (!isValidStrictOptionInner(inner)) {
          ctx.emitStrict(
            "E4002",
            rNode,
            `Cannot form option type '${formatStrictType(inner)} | undefined' in strict/rt`,
          );
          return ERR_T;
        }
        return optionT(inner);
      }
      return combineNonNullishUnion(ctx, nonUndef, rNode);
    }
    case SyntaxKind.TypeReference:
      return resolveTypeRef(ctx, node as ts.TypeReferenceNode, tctx, rNode);
    default:
      return ctx.emitStrictUnlessRtCap(node, tctx.layer, "E4002", rNode, "Unsupported type in strict/rt");
  }
}

/** Parse a strict/rt FunctionDeclaration signature (cached per declaration). */
export function parseFnSig(
  ctx: StrictCheckContext,
  fn: ts.FunctionDeclaration,
  reportSite?: Node,
): ParsedFnSig {
  const cached = ctx.parsedSigCache.get(fn);
  if (cached) return cached;
  const layer = getFunctionDeclLayer(fn);
  const strictLayer: "strict" | "rt" = layer === "rt" ? "rt" : "strict";
  const unsafe = getFunctionDeclUnsafe(fn);
  const name = fn.name?.text ?? "default";
  const inThisFile = getSourceFileOf(fn) === ctx.sf;
  const prevTop = ctx.activeCheckedTopFn;
  if (inThisFile) {
    ctx.activeCheckedTopFn = fn;
    if (unsafe) ctx.noteUnsafeOp(fn);
  }
  try {
    if (inThisFile) {
      if (isAsyncFn(fn)) {
        ctx.emitStrict("E4002", fn, `'async' function '${name}' is not allowed in strict/rt`);
      }
      if (fn.asteriskToken) {
        ctx.emitStrict("E4002", fn, `Generator function '${name}' is not allowed in strict/rt`);
      }
    }

    const tparams: { readonly name: string; readonly id: number }[] = [];
    const tpMap = new Map<string, StrictType>();
    for (const tp of fn.typeParameters ?? []) {
      const id = ctx.allocTParamId();
      tparams.push({ name: tp.name.text, id });
      tpMap.set(tp.name.text, tparamT(tp.name.text, id));
    }
    if (inThisFile) {
      for (const tp of fn.typeParameters ?? []) {
        if (tp.constraint) {
          resolveTypeNode(ctx, tp.constraint, {
            layer: strictLayer,
            tparams: tpMap,
            allowOwnedStructBody: false,
            allowVoid: false,
            allowAlloc: false,
            allowFfi: false,
            reportNode: tp.constraint,
            expansionStack: [],
          });
        }
      }
    }

    const params: { readonly name: string; readonly type: StrictType; readonly node: ts.ParameterDeclaration }[] = [];
    for (const p of fn.parameters) {
      const pReport = inThisFile ? p : reportSite ?? p;
      if (inThisFile) {
        if (p.dotDotDotToken) {
          ctx.emitStrict("E4002", p, "Rest parameters are not allowed in strict/rt");
        }
        if (p.questionToken || p.initializer) {
          ctx.emitStrict("E4002", p, "Optional or default parameters are not allowed in strict/rt");
        }
        if (p.name.kind !== SyntaxKind.Identifier) {
          ctx.emitStrict("E4002", p.name, "Parameter destructuring is not supported in strict/rt");
        }
      }
      const pName = p.name.kind === SyntaxKind.Identifier ? (p.name as ts.Identifier).text : "<destruct>";
      const pTy = p.type
        ? resolveTypeNode(ctx, p.type, {
            layer: strictLayer,
            tparams: tpMap,
            allowOwnedStructBody: false,
            allowVoid: false,
            allowAlloc: strictLayer === "strict",
            allowFfi: strictLayer === "strict",
            reportNode: inThisFile ? p.type : pReport,
            expansionStack: [],
          })
        : ERR_T;
      if (inThisFile && strictLayer === "rt" && isOwnedStrictType(pTy)) {
        ctx.emitStrict(
          "E4004",
          p,
          `Owned parameter '${pName}' of type '${formatStrictType(pTy)}' requires Drop and is forbidden in 'use rt'; borrow with Ref<T> or Mut<T>`,
        );
      }
      if (inThisFile && hasRawPtrStrictType(pTy)) {
        ctx.noteUnsafeOp(p.type ?? p);
        if (!unsafe) {
          ctx.emitStrict(
            "E4008",
            p.type ?? p,
            `Parameter '${pName}' uses raw C pointer/struct type '${formatStrictType(pTy)}', which requires '"use unsafe"'`,
          );
        }
      }
      params.push({ name: pName, type: pTy, node: p });
    }

    let ret: StrictType = VOID_T;
    const explicitRet = fn.type !== undefined;
    if (fn.type) {
      ret = resolveTypeNode(ctx, fn.type, {
        layer: strictLayer,
        tparams: tpMap,
        allowOwnedStructBody: false,
        allowVoid: true,
        allowAlloc: false,
        allowFfi: false,
        reportNode: inThisFile ? fn.type : reportSite ?? fn,
        expansionStack: [],
      });
      if (inThisFile && strictLayer === "rt" && isOwnedStrictType(ret)) {
        ctx.emitStrict(
          "E4004",
          fn.type,
          `Returning owned type '${formatStrictType(ret)}' is forbidden in 'use rt'`,
        );
      }
      if (inThisFile && hasRawPtrStrictType(ret)) {
        ctx.noteUnsafeOp(fn.type);
        if (!unsafe) {
          ctx.emitStrict(
            "E4008",
            fn.type,
            `Return type '${formatStrictType(ret)}' uses raw C pointer/struct type, which requires '"use unsafe"'`,
          );
        }
      }
    }

    const sig: ParsedFnSig = { decl: fn, name, layer: strictLayer, unsafe, tparams, params, ret, explicitRet };
    ctx.parsedSigCache.set(fn, sig);
    if (!explicitRet && fn.body && !ctx.inferringRetFns.has(fn)) {
      ctx.inferringRetFns.add(fn);
      try {
        const tpByName = new Map<string, StrictType>(tparams.map((tp) => [tp.name, tparamT(tp.name, tp.id)]));
        const inferredRet = ctx.hooks.checkFnBody(ctx, fn, sig, new Map(), tpByName, false);
        if (inThisFile) ctx.checkedBodyFns.add(fn);
        const retCapKind = inThisFile ? findCapabilityKindInStrictType(inferredRet) : undefined;
        if (retCapKind !== undefined) {
          ctx.emitStrict(
            "E4002",
            fn,
            `Strict/rt function cannot return capability '${retCapKind}'`,
          );
        }
        if (inThisFile && strictLayer === "rt" && isOwnedStrictType(inferredRet)) {
          ctx.emitStrict(
            "E4004",
            fn,
            `Returning owned type '${formatStrictType(inferredRet)}' is forbidden in 'use rt'`,
          );
        }
        if (inThisFile && hasRawPtrStrictType(inferredRet)) {
          ctx.noteUnsafeOp(fn);
          if (!unsafe) {
            ctx.emitStrict(
              "E4008",
              fn,
              `Inferred return type '${formatStrictType(inferredRet)}' uses raw C pointer/struct type, which requires '"use unsafe"'`,
            );
          }
        }
        const updatedSig: ParsedFnSig = { ...sig, ret: inferredRet };
        ctx.parsedSigCache.set(fn, updatedSig);
        return updatedSig;
      } finally {
        ctx.inferringRetFns.delete(fn);
      }
    }
    return sig;
  } finally {
    ctx.activeCheckedTopFn = prevTop;
  }
}

/** Hooks for evaluating compile-time constant AST expressions across type checking and IR lowering. */
export interface ConstExprEvalEnv {
  resolveCoreName(node: Node): string | undefined;
  isAmbientDefaultLibId(node: Node, expectedName: string): boolean;
  resolveModuleConst(
    id: ts.Identifier,
    targetTy: StrictType | undefined,
  ): { readonly ty: StrictType; readonly val?: ModuleConstValue } | undefined;
  onRangeError?(node: Node, msg: string, targetNum?: NumType): void;
  readonly allowObjectLit?: boolean;
  readonly allowUntypedBigInt?: boolean;
}

/** Single unified AST evaluator for compile-time constants (module consts and switch case labels). */
export function evaluateConstExprAst(
  env: ConstExprEvalEnv,
  expr: Node,
  targetTy: StrictType | undefined,
): ModuleConstValue | undefined {
  const inner = unwrapConstExpr(expr);

  const lit = isSimpleLiteralExpr(inner);
  if (lit) {
    const value = parseLitValue(lit.raw, lit.negated, lit.isBigInt);
    const targetNum: NumType | undefined =
      targetTy?.k === "num"
        ? targetTy.name
        : targetTy?.k === "option" && targetTy.inner.k === "num"
          ? targetTy.inner.name
          : undefined;
    if (targetNum) {
      const err = checkNumericLiteralRange(targetNum, lit.raw, lit.negated, lit.isBigInt);
      if (err) env.onRangeError?.(inner, err, targetNum);
      return { k: "lit", ty: numT(targetNum), value };
    }
    if (lit.isBigInt) {
      if (!env.allowUntypedBigInt) return undefined;
      const bigTy = typeof value === "bigint" && value > I64_MAX ? numT("u64") : numT("i64");
      return { k: "lit", ty: bigTy, value };
    }
    return { k: "lit", ty: F64_T, value };
  }

  if (inner.kind === SyntaxKind.TrueKeyword || inner.kind === SyntaxKind.FalseKeyword) {
    return { k: "lit", ty: BOOL_T, value: inner.kind === SyntaxKind.TrueKeyword };
  }
  if (inner.kind === SyntaxKind.StringLiteral || inner.kind === SyntaxKind.NoSubstitutionTemplateLiteral) {
    const text = (inner as ts.StringLiteral).text;
    return { k: "lit", ty: strLitT(text), value: text };
  }
  if (inner.kind === SyntaxKind.Identifier) {
    const id = inner as ts.Identifier;
    if (id.text === "undefined") return { k: "lit", ty: UNDEF_T, value: undefined };
    const mc = env.resolveModuleConst(id, targetTy);
    if (!mc) return undefined;
    if (mc.ty.k === "error") return { k: "lit", ty: ERR_T, value: 0 };
    return mc.val;
  }
  if (inner.kind === SyntaxKind.PropertyAccessExpression) {
    const pa = inner as ts.PropertyAccessExpression;
    const base = unwrapParens(pa.expression);
    const prop = pa.name.text;
    if (env.isAmbientDefaultLibId(base, "Math") && ALLOWED_MATH_CONSTS.has(prop)) {
      return { k: "lit", ty: F64_T, value: MATH_CONST_VALUES[prop]! };
    }
    if (env.isAmbientDefaultLibId(base, "Number") && ALLOWED_NUMBER_CONSTS.has(prop)) {
      return { k: "lit", ty: F64_T, value: NUMBER_CONST_VALUES[prop]! };
    }
    return undefined;
  }
  if (inner.kind === SyntaxKind.CallExpression) {
    const ce = inner as ts.CallExpression;
    const callee = unwrapParens(ce.expression);
    const coreName =
      callee.kind === SyntaxKind.Identifier || callee.kind === SyntaxKind.PropertyAccessExpression
        ? env.resolveCoreName(callee)
        : undefined;
    if (coreName && NUM_TYPE_SET.has(coreName) && ce.arguments.length === 1) {
      const to = coreName as NumType;
      const arg = unwrapConstExpr(ce.arguments[0]!);
      const argLit = isSimpleLiteralExpr(arg);
      if (argLit) {
        if (argLit.isBigInt) {
          const asI64 = checkNumericLiteralRange("i64", argLit.raw, argLit.negated, true);
          const asU64 = checkNumericLiteralRange("u64", argLit.raw, argLit.negated, true);
          if (asI64 && asU64) env.onRangeError?.(inner, asI64);
        } else {
          const v = Number(argLit.raw.replaceAll("_", ""));
          if (!Number.isFinite(v)) env.onRangeError?.(inner, `Numeric literal '${argLit.raw}' is not finite`);
        }
        const rawVal = parseLitValue(argLit.raw, argLit.negated, argLit.isBigInt);
        const inRangeExact =
          checkNumericLiteralRange(to, argLit.raw, argLit.negated, argLit.isBigInt) === undefined ||
          (!argLit.isBigInt &&
            isBigIntNum(to) &&
            typeof rawVal === "number" &&
            Number.isInteger(rawVal) &&
            checkNumericLiteralRange(to, `${BigInt(rawVal)}n`, false, true) === undefined) ||
          (argLit.isBigInt &&
            !isBigIntNum(to) &&
            !isFloatNum(to) &&
            typeof rawVal === "bigint" &&
            checkNumericLiteralRange(to, rawVal < 0n ? `${-rawVal}` : `${rawVal}`, rawVal < 0n, false) === undefined);
        if (inRangeExact) {
          const coerced = isBigIntNum(to)
            ? typeof rawVal === "bigint"
              ? rawVal
              : BigInt(rawVal)
            : to === "f32"
              ? Math.fround(Number(rawVal))
              : Number(rawVal);
          return { k: "lit", ty: numT(to), value: coerced };
        }
        const srcTy: StrictType = argLit.isBigInt
          ? typeof rawVal === "bigint" && rawVal > I64_MAX
            ? numT("u64")
            : numT("i64")
          : F64_T;
        return { k: "cast", ty: numT(to), to, expr: { k: "lit", ty: srcTy, value: rawVal } };
      }
      const innerVal = evaluateConstExprAst(env, arg, undefined);
      if (innerVal && (innerVal.ty.k === "num" || innerVal.ty.k === "error")) {
        if (innerVal.ty.k === "error") return { k: "lit", ty: ERR_T, value: 0 };
        return { k: "cast", ty: numT(to), to, expr: innerVal };
      }
    }
    return undefined;
  }
  if (env.allowObjectLit !== false && inner.kind === SyntaxKind.ObjectLiteralExpression) {
    const ol = inner as ts.ObjectLiteralExpression;
    if (ol.properties.length === 0) return undefined;
    let targetRec: Extract<StrictType, { readonly k: "record" }> | undefined;
    const innerTarget = targetTy?.k === "option" ? targetTy.inner : targetTy;
    if (innerTarget?.k === "record" && !innerTarget.ownedStruct) targetRec = innerTarget;
    else if (innerTarget?.k === "taggedUnion") {
      for (const p of ol.properties) {
        if (p.kind === SyntaxKind.PropertyAssignment && getStaticPropName(p.name) === innerTarget.discriminant) {
          const vInner = unwrapConstExpr((p as ts.PropertyAssignment).initializer);
          if (vInner.kind === SyntaxKind.StringLiteral) {
            const vr = innerTarget.variants.find((v) => v.tag === (vInner as ts.StringLiteral).text);
            if (vr) targetRec = recordT(vr.fields, false) as Extract<StrictType, { readonly k: "record" }>;
          }
        }
      }
    }
    const tyFields: StrictField[] = [];
    const valFields: { name: string; value: ModuleConstValue }[] = [];
    for (const p of ol.properties) {
      let name: string | undefined;
      let valNode: Node;
      if (p.kind === SyntaxKind.PropertyAssignment) {
        const pa = p as ts.PropertyAssignment;
        name = getStaticPropName(pa.name);
        valNode = pa.initializer;
      } else if (p.kind === SyntaxKind.ShorthandPropertyAssignment) {
        const sp = p as ts.ShorthandPropertyAssignment;
        if (sp.name.kind !== SyntaxKind.Identifier) return undefined;
        name = (sp.name as ts.Identifier).text;
        valNode = sp.name;
      } else {
        return undefined;
      }
      if (!name) return undefined;
      const fTarget = targetRec?.fields.find((f) => f.name === name)?.type;
      const val = evaluateConstExprAst(env, valNode, fTarget);
      if (!val || val.ty.k === "error") return undefined;
      valFields.push({ name, value: val });
      tyFields.push({ name, type: fTarget && isAssignableStrictType(val.ty, fTarget) ? fTarget : val.ty, readonly: true });
    }
    valFields.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const evalRecTy = recordT(tyFields, false);
    const recTy = targetRec && isAssignableStrictType(evalRecTy, targetRec) ? targetRec : evalRecTy;
    return { k: "rec", ty: recTy, fields: valFields };
  }
  return undefined;
}

function findTopLevelConstDecl(ctx: StrictCheckContext, id: ts.Identifier): ts.VariableDeclaration | undefined {
  const sym = ctx.resolveSymbol(id);
  const vd = sym?.declarations
    .map((d) => d.resolve())
    .find((d): d is ts.VariableDeclaration => d?.kind === SyntaxKind.VariableDeclaration);
  if (
    vd &&
    vd.parent?.kind === SyntaxKind.VariableDeclarationList &&
    (vd.parent.flags & NodeFlags.Const) !== 0 &&
    vd.parent.parent?.parent?.kind === SyntaxKind.SourceFile
  ) {
    return vd;
  }
  return undefined;
}

/** True iff `t` is valid directly in a strict/rt `switch` discriminant or constant `case` value (no floats/options/handles). */
export function isDirectSwitchType(t: StrictType): boolean {
  return (
    t.k === "bool" ||
    t.k === "strLit" ||
    t.k === "strLitUnion" ||
    (t.k === "num" && !isFloatNum(t.name))
  );
}

/** Evaluate a `switch` `case` expression in strict/rt checking; returns a literal `ModuleConstValue` iff valid constant. */
export function evalSwitchCaseConst(
  ctx: StrictCheckContext,
  expr: Node,
  targetTy: StrictType | undefined,
  layer: "strict" | "rt",
): ModuleConstValue | undefined {
  const val = evaluateConstExprAst(
    {
      resolveCoreName: (n) => ctx.resolveCoreName(n),
      isAmbientDefaultLibId: (n, expected) => ctx.isAmbientDefaultLibId(n, expected),
      resolveModuleConst: (id) => {
        const vd = findTopLevelConstDecl(ctx, id);
        if (!vd) return undefined;
        const ty = resolveModuleConstTypeInner(ctx, vd, layer, id, new Set());
        if (ty.k !== "error" && !isDirectSwitchType(ty)) return undefined;
        return { ty, val: ctx.moduleConstValues.get(vd) };
      },
      allowObjectLit: false,
      allowUntypedBigInt: true,
    },
    expr,
    targetTy,
  );
  if (!val || val.k !== "lit") return undefined;
  if (val.ty.k !== "error" && !isDirectSwitchType(val.ty)) return undefined;
  return val;
}

function resolveModuleConstTypeInner(
  ctx: StrictCheckContext,
  vd: ts.VariableDeclaration,
  layer: "strict" | "rt",
  reportNode: Node,
  seen: Set<ts.VariableDeclaration>,
): StrictType {
  const hit = ctx.moduleConstCache.get(vd);
  if (hit) return hit;
  seen.add(vd);
  try {
    let ty: StrictType = ERR_T;
    let resolvedVal: ModuleConstValue | undefined;
    let alreadyReported = false;
    const makeEnv = (): ConstExprEvalEnv => ({
      resolveCoreName: (n) => ctx.resolveCoreName(n),
      isAmbientDefaultLibId: (n, expected) => ctx.isAmbientDefaultLibId(n, expected),
      resolveModuleConst: (id) => {
        const refVd = findTopLevelConstDecl(ctx, id);
        if (!refVd || seen.has(refVd)) return undefined;
        const refTy = resolveModuleConstTypeInner(ctx, refVd, layer, reportNode, seen);
        return { ty: refTy, val: ctx.moduleConstValues.get(refVd) };
      },
      onRangeError: (node, msg, targetNum) => {
        const rSite = getSourceFileOf(node) === ctx.sf ? node : reportNode;
        ctx.emitStrict("E2008", rSite, msg, targetNum ? { target: targetNum } : undefined);
      },
    });
    if (vd.type) {
      ty = resolveTypeNode(ctx, vd.type, {
        layer,
        tparams: new Map(),
        allowOwnedStructBody: false,
        allowVoid: false,
        allowAlloc: false,
        reportNode,
        expansionStack: [],
      });
      if (ty.k === "error") {
        alreadyReported = true;
      } else if (!isCopyStrictType(ty)) {
        ctx.emitStrict(
          "E4002",
          reportNode,
          `Module constant of non-Copy type '${formatStrictType(ty)}' cannot be read in strict/rt`,
        );
        ty = ERR_T;
        alreadyReported = true;
      } else if (!vd.initializer) {
        ctx.emitStrict(
          "E4002",
          reportNode,
          "Module constant without a compile-time constant initializer cannot be read in strict/rt",
        );
        ty = ERR_T;
        alreadyReported = true;
      } else {
        resolvedVal = evaluateConstExprAst(makeEnv(), vd.initializer, ty);
        if (!resolvedVal) {
          ctx.emitStrict(
            "E4002",
            reportNode,
            "Module constant initializer is not a compile-time constant literal readable from strict/rt",
          );
          ty = ERR_T;
          alreadyReported = true;
        } else if (
          resolvedVal.ty.k !== "error" &&
          !isAssignableStrictType(resolvedVal.ty, ty) &&
          isNumericMismatch(resolvedVal.ty, ty)
        ) {
          ctx.emitStrict(
            "E2003",
            getSourceFileOf(vd.initializer) === ctx.sf ? vd.initializer : reportNode,
            `Numeric type mismatch in module constant: cannot use '${formatStrictType(resolvedVal.ty)}' as '${formatStrictType(ty)}'`,
          );
          ty = ERR_T;
          resolvedVal = undefined;
          alreadyReported = true;
        }
      }
    } else if (vd.initializer) {
      resolvedVal = evaluateConstExprAst(makeEnv(), vd.initializer, undefined);
      if (resolvedVal) ty = resolvedVal.ty;
    }
    if (ty.k === "error") {
      if (!alreadyReported) {
        ctx.emitStrict(
          "E4002",
          reportNode,
          "Module constant requires an explicit Native Copy type annotation and compile-time constant initializer to be read in strict/rt",
        );
      }
    } else if (!isCopyStrictType(ty)) {
      ctx.emitStrict(
        "E4002",
        reportNode,
        `Module constant of non-Copy type '${formatStrictType(ty)}' cannot be read in strict/rt`,
      );
      ty = ERR_T;
      resolvedVal = undefined;
    }
    ctx.moduleConstCache.set(vd, ty);
    if (resolvedVal && ty.k !== "error") {
      ctx.moduleConstValues.set(vd, resolvedVal);
    }
    return ty;
  } finally {
    seen.delete(vd);
  }
}

/** Resolve module-level Copy consts readable from strict/rt. */
export function resolveModuleConstType(
  ctx: StrictCheckContext,
  vd: ts.VariableDeclaration,
  layer: "strict" | "rt",
  reportNode: Node,
): StrictType {
  return resolveModuleConstTypeInner(ctx, vd, layer, reportNode, new Set());
}

/** Validate a monomorphized concrete type (catches e.g. Vec<Owned> or invalid Ref/Mut inner types when instantiated). */
export function validateInstantiatedType(
  ctx: StrictCheckContext,
  t: StrictType,
  reportNode: Node,
): boolean {
  switch (t.k) {
    case "vec":
    case "slice":
    case "pool":
    case "handle":
    case "arenaBuf":
      if (!isCopyStrictType(t.elem)) {
        ctx.emitStrict(
          "E4002",
          reportNode,
          `Instantiated '${formatStrictType(t)}' requires a Native & Copy element type`,
        );
        return false;
      }
      return validateInstantiatedType(ctx, t.elem, reportNode);
    case "ringTx":
    case "ringRx":
      if (!isCopyStrictType(t.elem)) {
        ctx.emitStrict(
          "E4002",
          reportNode,
          `Instantiated '${formatStrictType(t)}' requires a Native & Copy & Send element type`,
        );
        return false;
      }
      if (!isSendStrictType(t.elem)) {
        ctx.emitStrict(
          "E2010",
          reportNode,
          `Instantiated '${formatStrictType(t)}' element type is not Send`,
        );
        return false;
      }
      return validateInstantiatedType(ctx, t.elem, reportNode);
    case "ptr":
      if (!isPtrTargetStrictType(t.inner, !t.isConst)) {
        ctx.emitStrict(
          "E4007",
          reportNode,
          `Instantiated '${formatStrictType(t)}' has invalid pointer target type`,
        );
        return false;
      }
      return validateInstantiatedType(ctx, t.inner, reportNode);
    case "chandle":
      if (t.inner.k === "fn" || hasPtrStrictType(t.inner)) {
        ctx.emitStrict(
          "E4008",
          reportNode,
          `Instantiated '${formatStrictType(t)}' cannot wrap function pointers or raw pointer types`,
        );
        return false;
      }
      if (!isPtrTargetStrictType(t.inner, false)) {
        ctx.emitStrict(
          "E4007",
          reportNode,
          `Instantiated '${formatStrictType(t)}' has invalid CHandle target type`,
        );
        return false;
      }
      return validateInstantiatedType(ctx, t.inner, reportNode);
    case "record":
      if (t.ownedStruct) {
        if (!validateOwnedStructFields(ctx, t.fields, reportNode, "Instantiated OwnedStruct")) return false;
      }
      for (const f of t.fields) {
        if (!t.ownedStruct && !isCopyStrictType(f.type)) {
          ctx.emitStrict(
            "E4002",
            reportNode,
            `Instantiated plain record field '${f.name}' must be Copy (got '${formatStrictType(f.type)}')`,
          );
          return false;
        }
        if (!validateInstantiatedType(ctx, f.type, reportNode)) return false;
      }
      return true;
    case "ref":
    case "mut":
      if (!isBorrowableStrictType(t.inner) || t.inner.k === "tparam") {
        ctx.emitStrict(
          "E4002",
          reportNode,
          `Instantiated '${formatStrictType(t)}' can only wrap Slice, Vec, Pool, Arena, CHandle, or OwnedStruct`,
        );
        return false;
      }
      return validateInstantiatedType(ctx, t.inner, reportNode);
    case "option":
      if (!isValidStrictOptionInner(t.inner)) {
        ctx.emitStrict("E4002", reportNode, `Invalid option type '${formatStrictType(t)}'`);
        return false;
      }
      return validateInstantiatedType(ctx, t.inner, reportNode);
    case "result":
      if (isDisallowedResultPayloadStrictType(t.ok) || isDisallowedResultPayloadStrictType(t.err)) {
        ctx.emitStrict("E4002", reportNode, `Invalid Result type '${formatStrictType(t)}'`);
        return false;
      }
      return validateInstantiatedType(ctx, t.ok, reportNode) && validateInstantiatedType(ctx, t.err, reportNode);
    case "taggedUnion":
      for (const v of t.variants) {
        for (const f of v.fields) {
          if (!isCopyStrictType(f.type)) {
            ctx.emitStrict(
              "E4002",
              reportNode,
              `Instantiated tagged union variant '${v.tag}' field '${f.name}' must be Copy (got '${formatStrictType(f.type)}')`,
            );
            return false;
          }
          if (!validateInstantiatedType(ctx, f.type, reportNode)) return false;
        }
      }
      return true;
    default:
      return true;
  }
}
