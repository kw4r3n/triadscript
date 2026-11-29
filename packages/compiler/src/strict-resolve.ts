// TypeNode, interface/alias hierarchy, module constant, signature resolution, and instantiated type validation for strict/rt.
import { isAsyncFn, unwrapConstExpr, unwrapParens } from "./ast-utils.ts";
import { C_IDENT, isCAbiParamType, isCAbiReturnType } from "./cdecl.ts";
import {
  ALLOWED_MATH_CONSTS,
  ALLOWED_NUMBER_CONSTS,
  MAX_MONO_DEPTH,
  RESERVED_OWNED_STRUCT_PROPS,
  getFunctionDeclLayer,
  getFunctionDeclUnsafe,
  getSourceFileOf,
  getStaticPropName,
  isResultLikeRecord,
  isSimpleLiteralExpr,
  type ParsedFnSig,
  type StrictCheckContext,
  type TypeResolveCtx,
} from "./strict-context.ts";
import {
  ALLOC_T,
  ARENA_MARK_T,
  ARENA_T,
  BOOL_T,
  ERR_T,
  F64_T,
  FFI_T,
  NEVER_T,
  NULL_T,
  NUM_TYPE_SET,
  UNDEF_T,
  VOID_T,
  arenaBufT,
  canonicalStrictTypeKey,
  chandleT,
  checkNumericLiteralRange,
  constPtrT,
  ctypeT,
  fnT,
  formatStrictType,
  handleT,
  hasPtrStrictType,
  hasRawPtrStrictType,
  isAssignableStrictType,
  isBorrowStrictType,
  isBorrowableStrictType,
  isCopyStrictType,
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
    if (m.kind !== SyntaxKind.PropertySignature) {
      ctx.emitStrict("E4002", tctx.reportNode, "Strict/rt records and structs cannot contain methods or index signatures");
      return false;
    }
    const ps = m as ts.PropertySignatureDeclaration;
    const name = getStaticPropName(ps.name);
    if (!name) {
      ctx.emitStrict("E4002", tctx.reportNode, "Computed property names are not allowed in strict/rt records");
      return false;
    }
    if (tctx.allowOwnedStructBody && RESERVED_OWNED_STRUCT_PROPS.has(name)) {
      ctx.emitStrict(
        "E4002",
        getSourceFileOf(ps) === ctx.sf ? ps : tctx.reportNode,
        `OwnedStruct field name '${name}' is reserved for native handle prototype methods`,
      );
      return false;
    }
    if (ps.postfixToken?.kind === SyntaxKind.QuestionToken) {
      ctx.emitStrict(
        "E4002",
        getSourceFileOf(ps) === ctx.sf ? ps : tctx.reportNode,
        `Optional property '${name}?' is not allowed in strict/rt; use '${name}: T | undefined'`,
      );
      return false;
    }
    const isReadonly = !!ps.modifiers?.some((mod) => mod.kind === SyntaxKind.ReadonlyKeyword);
    if (!tctx.allowOwnedStructBody && !isReadonly) {
      ctx.emitStrict(
        "E4002",
        getSourceFileOf(ps) === ctx.sf ? ps : tctx.reportNode,
        `Plain strict/rt record property '${name}' must be 'readonly'; use OwnedStruct<T> for mutable structs`,
      );
      return false;
    }
    if (!ps.type) {
      ctx.emitStrict("E4002", tctx.reportNode, `Property '${name}' in strict/rt requires an explicit type`);
      return false;
    }
    const ft = resolveTypeNode(ctx, ps.type, {
      ...tctx,
      allowOwnedStructBody: false,
      allowVoid: false,
      allowAlloc: false,
      allowFfi: false,
      allowPtrFn: false,
      allowCType: false,
      allowResource: false,
      reportNode: getSourceFileOf(ps.type) === ctx.sf ? ps.type : tctx.reportNode,
    });
    if (ft.k === "error") return false;
    if (tctx.allowOwnedStructBody) {
      if (!isValidOwnedStructFieldType(ft)) {
        ctx.emitStrict(
          "E4002",
          getSourceFileOf(ps.type) === ctx.sf ? ps.type : tctx.reportNode,
          `OwnedStruct field '${name}' has invalid type '${formatStrictType(ft)}'; only Copy or direct Owned types (Vec/Pool/Arena/OwnedStruct) are allowed`,
        );
        return false;
      }
    } else if (!isCopyStrictType(ft)) {
      ctx.emitStrict(
        "E4002",
        getSourceFileOf(ps.type) === ctx.sf ? ps.type : tctx.reportNode,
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
    const variants: TaggedVariant[] = [];
    const seenTags = new Set<string>();
    for (const m of members as Extract<StrictType, { readonly k: "record" }>[]) {
      const kindField = m.fields.find((f) => f.name === "kind");
      if (!kindField || kindField.type.k !== "strLit") {
        ctx.emitStrict(
          "E4002",
          reportNode,
          "Tagged union variants in strict/rt must each have a 'readonly kind' string literal discriminant",
        );
        return ERR_T;
      }
      const tag = kindField.type.value;
      if (seenTags.has(tag)) {
        ctx.emitStrict("E4002", reportNode, `Duplicate tagged union discriminant kind '${tag}'`);
        return ERR_T;
      }
      seenTags.add(tag);
      variants.push({ tag, fields: m.fields });
    }
    return taggedUnionT(variants);
  }
  ctx.emitStrict(
    "E4002",
    reportNode,
    "Unsupported union in strict/rt; use Result<T, E>, T | undefined, T | null, string literal unions, or kind-discriminated tagged unions",
  );
  return ERR_T;
}

function collectInterfaceHierarchy(
  ctx: StrictCheckContext,
  rootSym: TsSymbol,
  curSym: TsSymbol,
  curDecls: readonly ts.InterfaceDeclaration[],
  curTParams: ReadonlyMap<string, StrictType>,
  curStack: readonly { readonly symId: number; readonly argsKey: string }[],
  tctx: TypeResolveCtx,
  rNode: Node,
  fields: Map<string, StrictField>,
): boolean {
  for (const iface of curDecls) {
    for (const hc of iface.heritageClauses ?? []) {
      if (hc.token !== SyntaxKind.ExtendsKeyword) continue;
      for (const baseExpr of hc.types) {
        const baseSym = ctx.resolveSymbol(baseExpr.expression);
        if (!baseSym) return false;
        if (
          baseSym.name === "Capability" &&
          baseSym.declarations.some((d) => ctx.host.isTriadCorePath(d.path))
        ) {
          if (tctx.layer !== "rt") {
            ctx.emitStrict("E4002", rNode, `Capability interface '${rootSym.name}' is not allowed in strict/rt`);
          }
          return false;
        }
        const baseResolved = baseSym.declarations
          .map((d) => d.resolve())
          .filter((d): d is Node => d !== undefined);
        const baseIfaces = baseResolved.filter(
          (d): d is ts.InterfaceDeclaration => d.kind === SyntaxKind.InterfaceDeclaration,
        );
        const baseAlias = baseResolved.find(
          (d): d is ts.TypeAliasDeclaration => d.kind === SyntaxKind.TypeAliasDeclaration,
        );
        if (baseIfaces.length === 0 && !baseAlias) {
          ctx.emitStrict("E4002", rNode, `Interface '${curSym.name}' extends non-Native type '${baseSym.name}'`);
          return false;
        }
        const baseTypeParams = baseIfaces[0]?.typeParameters ?? baseAlias?.typeParameters ?? [];
        const baseBoundArgs: StrictType[] = [];
        const baseTParams = new Map<string, StrictType>();
        for (let i = 0; i < baseTypeParams.length; i++) {
          const btp = baseTypeParams[i]!;
          const argNode = baseExpr.typeArguments?.[i] ?? btp.defaultType;
          if (!argNode) {
            ctx.emitStrict("E4002", rNode, `Missing type argument for base '${baseSym.name}<${btp.name.text}>'`);
            return false;
          }
          const argTy = resolveTypeNode(ctx, argNode, {
            ...tctx,
            tparams: curTParams,
            allowOwnedStructBody: false,
            allowVoid: false,
            allowAlloc: false,
            allowFfi: false,
            allowPtrFn: false,
            allowCType: false,
            allowResource: false,
            reportNode: getSourceFileOf(argNode) === ctx.sf ? argNode : rNode,
            expansionStack: curStack,
          });
          if (argTy.k === "error") return false;
          baseBoundArgs.push(argTy);
          baseTParams.set(btp.name.text, argTy);
        }
        const baseArgsKey = baseBoundArgs.map(canonicalStrictTypeKey).join(",");
        const prevBase = curStack.find((e) => e.symId === baseSym.id);
        if (prevBase) {
          if (prevBase.argsKey !== baseArgsKey) {
            ctx.emitStrict("E4010", rNode, `Polymorphic recursive interface '${baseSym.name}' is not allowed in strict/rt`);
          } else {
            ctx.emitStrict(
              "E4002",
              rNode,
              `Recursive interface '${baseSym.name}' cannot be represented in strict/rt flat native layout`,
            );
          }
          return false;
        }
        if (curStack.length >= MAX_MONO_DEPTH) {
          ctx.emitStrict("E4010", rNode, `Interface inheritance depth exceeded for '${baseSym.name}'`);
          return false;
        }
        const baseStack = [...curStack, { symId: baseSym.id, argsKey: baseArgsKey }];
        if (baseIfaces.length > 0) {
          if (!collectInterfaceHierarchy(ctx, rootSym, baseSym, baseIfaces, baseTParams, baseStack, tctx, rNode, fields)) {
            return false;
          }
        } else if (baseAlias) {
          const aliasTy = resolveTypeNode(ctx, baseAlias.type, {
            ...tctx,
            tparams: baseTParams,
            reportNode: rNode,
            expansionStack: baseStack,
          });
          if (aliasTy.k === "error") return false;
          if (aliasTy.k !== "record" || aliasTy.ownedStruct) {
            ctx.emitStrict(
              "E4002",
              rNode,
              aliasTy.k === "record"
                ? `Interface '${curSym.name}' cannot extend OwnedStruct '${baseSym.name}'`
                : `Interface '${curSym.name}' extends non-record type '${baseSym.name}'`,
            );
            return false;
          }
          for (const f of aliasTy.fields) fields.set(f.name, f);
        }
      }
    }
    if (
      !resolveMembers(
        ctx,
        iface.members,
        { ...tctx, tparams: curTParams, reportNode: rNode, expansionStack: curStack },
        fields,
      )
    ) {
      return false;
    }
  }
  return true;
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
  if (NUM_TYPE_SET.has(name)) return numT(name as NumType);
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
    if (isBorrowStrictType(ok) || ok.k === "alloc" || ok.k === "ffi" || ok.k === "resource" || ok.k === "ctype" || ok.k === "fn") {
      ctx.emitStrict("E4002", rNode, `'Result' ok type cannot be '${formatStrictType(ok)}'`);
      return ERR_T;
    }
    if (isBorrowStrictType(err) || err.k === "alloc" || err.k === "ffi" || err.k === "resource" || err.k === "ctype" || err.k === "fn") {
      ctx.emitStrict("E4002", rNode, `'Result' error type cannot be '${formatStrictType(err)}'`);
      return ERR_T;
    }
    return resultT(ok, err);
  }
  if (ctx.hasRtCapabilityType(tr, tctx.layer)) return ERR_T;
  ctx.emitStrict("E4002", rNode, `'${name}' is not a Native type allowed in strict/rt`);
  return ERR_T;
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
    if (ctx.hasRtCapabilityType(tr, tctx.layer)) return ERR_T;
    ctx.emitStrict("E4002", rNode, `'${sym.name}' is not supported in strict/rt`);
    return ERR_T;
  }

  // 3. User-defined TypeAliasDeclaration / InterfaceDeclaration
  const resolvedDecls = sym.declarations
    .map((d) => d.resolve())
    .filter((d): d is Node => d !== undefined);
  const aliasDecl = resolvedDecls.find((d) => d.kind === SyntaxKind.TypeAliasDeclaration) as
    | ts.TypeAliasDeclaration
    | undefined;
  const ifaceDecls = resolvedDecls.filter(
    (d) => d.kind === SyntaxKind.InterfaceDeclaration,
  ) as ts.InterfaceDeclaration[];

  if (!aliasDecl && ifaceDecls.length === 0) {
    if (ctx.hasRtCapabilityType(tr, tctx.layer)) return ERR_T;
    ctx.emitStrict("E4002", rNode, `'${sym.name}' is not a Native type allowed in strict/rt`);
    return ERR_T;
  }

  const typeParams = aliasDecl?.typeParameters ?? ifaceDecls[0]?.typeParameters ?? [];
  const boundArgs: StrictType[] = [];
  const nextTParams = new Map<string, StrictType>();
  for (let i = 0; i < typeParams.length; i++) {
    const tp = typeParams[i]!;
    const argNode = tr.typeArguments?.[i] ?? tp.defaultType;
    if (!argNode) {
      ctx.emitStrict("E4002", rNode, `Missing type argument for '${sym.name}<${tp.name.text}>'`);
      return ERR_T;
    }
    const argTy = resolveTypeNode(ctx, argNode, {
      ...tctx,
      allowOwnedStructBody: false,
      allowVoid: false,
      allowAlloc: false,
      allowFfi: false,
      allowPtrFn: false,
      allowCType: false,
      allowResource: false,
      reportNode: getSourceFileOf(argNode) === ctx.sf ? argNode : rNode,
    });
    if (argTy.k === "error") return ERR_T;
    boundArgs.push(argTy);
    nextTParams.set(tp.name.text, argTy);
  }

  const argsKey = boundArgs.map(canonicalStrictTypeKey).join(",");
  const prevExp = tctx.expansionStack.find((e) => e.symId === sym.id);
  if (prevExp) {
    if (prevExp.argsKey !== argsKey) {
      ctx.emitStrict("E4010", rNode, `Polymorphic recursive type '${sym.name}' is not allowed in strict/rt`);
    } else {
      ctx.emitStrict("E4002", rNode, `Recursive type '${sym.name}' cannot be represented in strict/rt flat native layout`);
    }
    return ERR_T;
  }
  if (tctx.expansionStack.length >= MAX_MONO_DEPTH) {
    ctx.emitStrict("E4010", rNode, `Type alias expansion depth exceeded for '${sym.name}'`);
    return ERR_T;
  }

  const nextStack = [...tctx.expansionStack, { symId: sym.id, argsKey }];

  if (aliasDecl) {
    return resolveTypeNode(ctx, aliasDecl.type, {
      ...tctx,
      tparams: nextTParams,
      reportNode: rNode,
      expansionStack: nextStack,
    });
  }

  // InterfaceDeclaration(s): recursively collect fields (including generic & transitive extends) and reject Capability chains
  if (ctx.hasRtCapabilityType(tr, tctx.layer)) return ERR_T;
  const fields = new Map<string, StrictField>();
  if (!collectInterfaceHierarchy(ctx, sym, sym, ifaceDecls, nextTParams, nextStack, tctx, rNode, fields)) {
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
  switch (node.kind) {
    case SyntaxKind.ParenthesizedType:
      return resolveTypeNode(ctx, (node as ts.ParenthesizedTypeNode).type, tctx);
    case SyntaxKind.NumberKeyword:
      return F64_T;
    case SyntaxKind.BooleanKeyword:
      return BOOL_T;
    case SyntaxKind.VoidKeyword:
      if (tctx.allowVoid) return VOID_T;
      ctx.emitStrict("E4002", rNode, "'void' is only allowed as a return type or Result payload in strict/rt");
      return ERR_T;
    case SyntaxKind.NeverKeyword:
      return NEVER_T;
    case SyntaxKind.NullKeyword:
      return NULL_T;
    case SyntaxKind.UndefinedKeyword:
      return UNDEF_T;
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
    case SyntaxKind.LiteralType: {
      const lit = (node as ts.LiteralTypeNode).literal;
      if (lit.kind === SyntaxKind.NullKeyword) return NULL_T;
      if (lit.kind === SyntaxKind.StringLiteral || lit.kind === SyntaxKind.NoSubstitutionTemplateLiteral) {
        return strLitT((lit as ts.StringLiteral).text);
      }
      ctx.emitStrict("E4002", rNode, "Unsupported literal type in strict/rt");
      return ERR_T;
    }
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
      if (ctx.hasRtCapabilityType(node, tctx.layer)) return ERR_T;
      ctx.emitStrict("E4003", rNode, "Function values and callbacks are not supported in strict/rt; use Ptr<(...) => R> with cfn(...) for C callbacks");
      return ERR_T;
    }
    case SyntaxKind.ConstructorType:
      if (ctx.hasRtCapabilityType(node, tctx.layer)) return ERR_T;
      ctx.emitStrict("E4003", rNode, "Function values and callbacks are not supported in strict/rt");
      return ERR_T;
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
      if (ctx.hasRtCapabilityType(node, tctx.layer)) return ERR_T;
      ctx.emitStrict("E4002", rNode, "Non-Native TypeScript type syntax is not allowed in strict/rt");
      return ERR_T;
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
      const hasNull = resolved.some((m) => m.k === "null");
      const hasUndef = resolved.some((m) => m.k === "undefined");
      if (hasNull && hasUndef) {
        ctx.emitStrict("E4002", rNode, "Cannot mix 'null' and 'undefined' in the same strict/rt union");
        return ERR_T;
      }
      const nonNullish = resolved.filter((m) => m.k !== "null" && m.k !== "undefined");
      if (hasNull || hasUndef) {
        const nullish: "null" | "undefined" = hasNull ? "null" : "undefined";
        if (nonNullish.length === 0) return hasNull ? NULL_T : UNDEF_T;
        const inner = combineNonNullishUnion(ctx, nonNullish, rNode);
        if (inner.k === "error") return ERR_T;
        if (!isValidOptionInner(inner)) {
          ctx.emitStrict(
            "E4002",
            rNode,
            `Cannot form option type '${formatStrictType(inner)} | ${nullish}' in strict/rt`,
          );
          return ERR_T;
        }
        return optionT(inner, nullish);
      }
      return combineNonNullishUnion(ctx, nonNullish, rNode);
    }
    case SyntaxKind.TypeReference:
      return resolveTypeRef(ctx, node as ts.TypeReferenceNode, tctx, rNode);
    default:
      if (ctx.hasRtCapabilityType(node, tctx.layer)) return ERR_T;
      ctx.emitStrict("E4002", rNode, "Unsupported type in strict/rt");
      return ERR_T;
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
        if (inThisFile && (inferredRet.k === "alloc" || inferredRet.k === "ffi")) {
          ctx.emitStrict(
            "E4002",
            fn,
            `Strict/rt function cannot return capability '${inferredRet.k === "alloc" ? "Alloc" : "Ffi"}'`,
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

function validateModuleConstInit(
  ctx: StrictCheckContext,
  expr: Node,
  targetTy: StrictType | undefined,
  layer: "strict" | "rt",
  reportNode: Node,
  seen: Set<ts.VariableDeclaration>,
): StrictType | undefined {
  const inner = unwrapConstExpr(expr);
  const rSite = getSourceFileOf(inner) === ctx.sf ? inner : reportNode;

  const lit = isSimpleLiteralExpr(inner);
  if (lit) {
    if (targetTy) {
      const targetNum: NumType | undefined =
        targetTy.k === "num"
          ? targetTy.name
          : targetTy.k === "option" && targetTy.inner.k === "num"
            ? targetTy.inner.name
            : undefined;
      if (targetNum) {
        const err = checkNumericLiteralRange(targetNum, lit.raw, lit.negated, lit.isBigInt);
        if (err) ctx.emitStrict("E2008", rSite, err, { target: targetNum });
        return numT(targetNum);
      }
    }
    if (lit.isBigInt) return undefined;
    return F64_T;
  }

  if (inner.kind === SyntaxKind.TrueKeyword || inner.kind === SyntaxKind.FalseKeyword) {
    return BOOL_T;
  }
  if (inner.kind === SyntaxKind.NullKeyword) {
    return NULL_T;
  }
  if (inner.kind === SyntaxKind.StringLiteral || inner.kind === SyntaxKind.NoSubstitutionTemplateLiteral) {
    return strLitT((inner as ts.StringLiteral).text);
  }
  if (inner.kind === SyntaxKind.Identifier) {
    const id = inner as ts.Identifier;
    if (id.text === "undefined") return UNDEF_T;
    const sym = ctx.resolveSymbol(id);
    const vd = sym?.declarations
      .map((d) => d.resolve())
      .find((d): d is ts.VariableDeclaration => d?.kind === SyntaxKind.VariableDeclaration);
    if (
      vd &&
      vd.parent?.kind === SyntaxKind.VariableDeclarationList &&
      (vd.parent.flags & NodeFlags.Const) !== 0 &&
      vd.parent.parent?.parent?.kind === SyntaxKind.SourceFile &&
      !seen.has(vd)
    ) {
      return resolveModuleConstTypeInner(ctx, vd, layer, reportNode, seen);
    }
    return undefined;
  }
  if (inner.kind === SyntaxKind.PropertyAccessExpression) {
    const pa = inner as ts.PropertyAccessExpression;
    const base = unwrapParens(pa.expression);
    if (ctx.isAmbientDefaultLibId(base, "Math") && ALLOWED_MATH_CONSTS.has(pa.name.text)) {
      return F64_T;
    }
    if (ctx.isAmbientDefaultLibId(base, "Number") && ALLOWED_NUMBER_CONSTS.has(pa.name.text)) {
      return F64_T;
    }
    return undefined;
  }
  if (inner.kind === SyntaxKind.CallExpression) {
    const ce = inner as ts.CallExpression;
    const callee = unwrapParens(ce.expression);
    const coreName =
      callee.kind === SyntaxKind.Identifier || callee.kind === SyntaxKind.PropertyAccessExpression
        ? ctx.resolveCoreName(callee)
        : undefined;
    if (coreName && NUM_TYPE_SET.has(coreName) && ce.arguments.length === 1) {
      const arg = unwrapConstExpr(ce.arguments[0]!);
      const argLit = isSimpleLiteralExpr(arg);
      if (argLit) {
        if (argLit.isBigInt) {
          const asI64 = checkNumericLiteralRange("i64", argLit.raw, argLit.negated, true);
          const asU64 = checkNumericLiteralRange("u64", argLit.raw, argLit.negated, true);
          if (asI64 && asU64) ctx.emitStrict("E2008", rSite, asI64);
        } else {
          const v = Number(argLit.raw.replaceAll("_", ""));
          if (!Number.isFinite(v)) ctx.emitStrict("E2008", rSite, `Numeric literal '${argLit.raw}' is not finite`);
        }
        return numT(coreName as NumType);
      }
      const innerTy = validateModuleConstInit(ctx, arg, undefined, layer, reportNode, seen);
      if (innerTy && innerTy.k === "num") {
        return numT(coreName as NumType);
      }
    }
    return undefined;
  }
  if (inner.kind === SyntaxKind.ObjectLiteralExpression) {
    const ol = inner as ts.ObjectLiteralExpression;
    if (ol.properties.length === 0) return undefined;
    let targetRec: Extract<StrictType, { readonly k: "record" }> | undefined;
    const innerTarget = targetTy?.k === "option" ? targetTy.inner : targetTy;
    if (innerTarget?.k === "record" && !innerTarget.ownedStruct) targetRec = innerTarget;
    else if (innerTarget?.k === "taggedUnion") {
      for (const p of ol.properties) {
        if (p.kind === SyntaxKind.PropertyAssignment && getStaticPropName(p.name) === "kind") {
          const vInner = unwrapConstExpr((p as ts.PropertyAssignment).initializer);
          if (vInner.kind === SyntaxKind.StringLiteral) {
            const vr = innerTarget.variants.find((v) => v.tag === (vInner as ts.StringLiteral).text);
            if (vr) targetRec = recordT(vr.fields, false) as Extract<StrictType, { readonly k: "record" }>;
          }
        }
      }
    }
    const fields: StrictField[] = [];
    for (const p of ol.properties) {
      if (p.kind === SyntaxKind.PropertyAssignment) {
        const pa = p as ts.PropertyAssignment;
        const name = getStaticPropName(pa.name);
        if (!name) return undefined;
        const fTarget = targetRec?.fields.find((f) => f.name === name)?.type;
        const valTy = validateModuleConstInit(ctx, pa.initializer, fTarget, layer, reportNode, seen);
        if (!valTy || valTy.k === "error") return undefined;
        fields.push({ name, type: fTarget && isAssignableStrictType(valTy, fTarget) ? fTarget : valTy, readonly: true });
      } else if (p.kind === SyntaxKind.ShorthandPropertyAssignment) {
        const sp = p as ts.ShorthandPropertyAssignment;
        if (sp.name.kind !== SyntaxKind.Identifier) return undefined;
        const name = (sp.name as ts.Identifier).text;
        const fTarget = targetRec?.fields.find((f) => f.name === name)?.type;
        const valTy = validateModuleConstInit(ctx, sp.name, fTarget, layer, reportNode, seen);
        if (!valTy || valTy.k === "error") return undefined;
        fields.push({ name, type: fTarget && isAssignableStrictType(valTy, fTarget) ? fTarget : valTy, readonly: true });
      } else {
        return undefined;
      }
    }
    return recordT(fields, false);
  }
  return undefined;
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
    let alreadyReported = false;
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
        const initTy = validateModuleConstInit(ctx, vd.initializer, ty, layer, reportNode, seen);
        if (!initTy) {
          ctx.emitStrict(
            "E4002",
            reportNode,
            "Module constant initializer is not a compile-time constant literal readable from strict/rt",
          );
          ty = ERR_T;
          alreadyReported = true;
        } else if (initTy.k !== "error" && !isAssignableStrictType(initTy, ty) && isNumericMismatch(initTy, ty)) {
          ctx.emitStrict(
            "E2003",
            getSourceFileOf(vd.initializer) === ctx.sf ? vd.initializer : reportNode,
            `Numeric type mismatch in module constant: cannot use '${formatStrictType(initTy)}' as '${formatStrictType(ty)}'`,
          );
          ty = ERR_T;
          alreadyReported = true;
        }
      }
    } else if (vd.initializer) {
      const initTy = validateModuleConstInit(ctx, vd.initializer, undefined, layer, reportNode, seen);
      if (initTy) ty = initTy;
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
    }
    ctx.moduleConstCache.set(vd, ty);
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

/** True iff `t` is a valid inner type for `T | null` or `T | undefined` in strict/rt. */
export function isValidOptionInner(t: StrictType): boolean {
  return (
    !isBorrowStrictType(t) &&
    t.k !== "option" &&
    t.k !== "alloc" &&
    t.k !== "ffi" &&
    t.k !== "resource" &&
    t.k !== "ctype" &&
    t.k !== "fn" &&
    t.k !== "void" &&
    t.k !== "null" &&
    t.k !== "undefined"
  );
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
      if (!isValidOptionInner(t.inner)) {
        ctx.emitStrict("E4002", reportNode, `Invalid option type '${formatStrictType(t)}'`);
        return false;
      }
      return validateInstantiatedType(ctx, t.inner, reportNode);
    case "result":
      if (
        isBorrowStrictType(t.ok) ||
        t.ok.k === "alloc" ||
        t.ok.k === "ffi" ||
        t.ok.k === "resource" ||
        t.ok.k === "ctype" ||
        t.ok.k === "fn" ||
        isBorrowStrictType(t.err) ||
        t.err.k === "alloc" ||
        t.err.k === "ffi" ||
        t.err.k === "resource" ||
        t.err.k === "ctype" ||
        t.err.k === "fn"
      ) {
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
