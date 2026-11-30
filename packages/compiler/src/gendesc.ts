// Stage 4 Slice 4A: AST TypeNode -> runtime `GenDesc` + required native `StrictType` collector.
// Resolves TypeScript AST TypeNodes + alias/interface definitions so strict `NumType` (`i8..f64`,
// `i64`/`u64`) and native container shapes (`Vec`/`Slice`/`OwnedStruct`) are preserved accurately.
import type { GenDesc, GenNumType, GenRecField } from "@kw4r3n/triad-core/internal";
import {
  bindLazyTypeParams,
  extractTypeAliasOrInterfaces,
  isValidNativeCopyOptionInner,
  parsePropertySignatureHeader,
  resolveBasicScalarOrLiteralTypeNode,
  resolveCoreNumTypeName,
  resolveTypeRefTargetSymbol,
  unwrapParenTypeNode,
  walkInterfaceHierarchyAst,
  type BoundTypeNodeArg,
  type TypeExpansionEntry,
} from "./ast-type-resolve.ts";
import { MAX_MONO_DEPTH, RESERVED_OWNED_STRUCT_PROPS } from "./strict-context.ts";
import {
  NEVER_T,
  UNDEF_T,
  VOID_T,
  canonicalStrictTypeKey,
  findUniqueTaggedDiscriminant,
  isCopyStrictType,
  isMaterializableHandleType,
  isOwnedStrictType,
  optionT,
  recordT,
  resultT,
  strLitT,
  strLitUnionT,
  taggedUnionT,
  vecT,
  type StrictField,
  type StrictType,
  type TaggedVariant,
} from "./strict-types.ts";
import {
  SyntaxKind,
  type TsProjectHost,
  type TsSymbol,
  type ts,
} from "./ts-host.ts";

export type GenDescResolveResult =
  | {
      readonly ok: true;
      readonly desc: GenDesc;
      readonly nativeTypes: readonly StrictType[];
      readonly borrowMode?: "ref" | "mut";
      readonly topReadonly?: boolean;
    }
  | { readonly ok: false; readonly reason: string };

type ResolveMode = "managed" | "native" | "ownedStructBody" | "ownedStructField" | "borrowTarget";

interface ResolveState {
  readonly mode: ResolveMode;
  readonly allowBorrow: boolean;
  readonly allowVoid: boolean;
  readonly allowNever: boolean;
  readonly topLevel: boolean;
  readonly allowEmptyRecord?: boolean;
  readonly tparams: ReadonlyMap<string, BoundTypeNodeArg>;
  readonly expansionStack: readonly number[];
  readonly depth: number;
}

type InternalResult =
  | {
      readonly ok: true;
      readonly desc?: GenDesc;
      readonly strictTy?: StrictType;
      readonly isNever?: true;
    }
  | { readonly ok: false; readonly reason: string };

function isResultLikeStrictRecord(t: StrictType): t is Extract<StrictType, { readonly k: "record" }> {
  return t.k === "record" && !t.ownedStruct;
}

/** Emits a `GenDesc` as a compact JS literal expression. */
export const emitGenDesc = (d: GenDesc): string => JSON.stringify(d);

/** Converts a native `StrictType` into a runtime `GenDesc` and registers required native handle types. */
export function strictTypeToGenDesc(
  ty: StrictType,
  nativeTypes: Map<string, StrictType>,
  allowBorrow = true,
): GenDesc | undefined {
  switch (ty.k) {
    case "num":
      return { k: "num", t: ty.name as GenNumType };
    case "bool":
      return { k: "bool" };
    case "undefined":
    case "void":
      return { k: "undef" };
    case "strLit":
      return { k: "lit", v: [ty.value] };
    case "strLitUnion":
      return { k: "lit", v: [...ty.values] };
    case "option": {
      const inner = strictTypeToGenDesc(ty.inner, nativeTypes, false);
      return inner ? { k: "opt", nullish: "undefined", of: inner } : undefined;
    }
    case "result": {
      const branches: GenDesc[] = [];
      if (ty.ok.k !== "never") {
        const ok = strictTypeToGenDesc(ty.ok, nativeTypes, false);
        if (!ok) return undefined;
        branches.push({ k: "rec", f: [{ n: "kind", d: { k: "lit", v: ["ok"] } }, { n: "value", d: ok }] });
      }
      if (ty.err.k !== "never") {
        const err = strictTypeToGenDesc(ty.err, nativeTypes, false);
        if (!err) return undefined;
        branches.push({ k: "rec", f: [{ n: "kind", d: { k: "lit", v: ["err"] } }, { n: "error", d: err }] });
      }
      return branches.length === 0
        ? undefined
        : branches.length === 1
          ? branches[0]!
          : { k: "union", m: branches };
    }
    case "taggedUnion": {
      const variants: GenDesc[] = [];
      for (const v of ty.variants) {
        const fields: GenRecField[] = [];
        for (const f of v.fields) {
          const fd =
            f.name === ty.discriminant
              ? ({ k: "lit", v: [v.tag] } as const)
              : strictTypeToGenDesc(f.type, nativeTypes, false);
          if (!fd) return undefined;
          fields.push({ n: f.name, d: fd });
        }
        variants.push({ k: "rec", f: fields });
      }
      return variants.length > 0 ? { k: "union", m: variants } : undefined;
    }
    case "record": {
      if (ty.ownedStruct && !isMaterializableHandleType(ty)) return undefined;
      const fields: GenRecField[] = [];
      for (const f of ty.fields) {
        const fd = strictTypeToGenDesc(f.type, nativeTypes, false);
        if (!fd) return undefined;
        fields.push({ n: f.name, d: fd });
      }
      if (ty.ownedStruct) {
        const key = canonicalStrictTypeKey(ty);
        if (!nativeTypes.has(key)) nativeTypes.set(key, ty);
        return { k: "ownedStruct", f: fields, nativeKey: key };
      }
      return { k: "rec", f: fields };
    }
    case "vec": {
      if (!isCopyStrictType(ty.elem)) return undefined;
      const elem = strictTypeToGenDesc(ty.elem, nativeTypes, false);
      if (!elem) return undefined;
      const key = canonicalStrictTypeKey(ty);
      if (!nativeTypes.has(key)) nativeTypes.set(key, ty);
      return { k: "vec", of: elem, nativeKey: key };
    }
    case "ref":
    case "mut": {
      if (!allowBorrow) return undefined;
      if (ty.inner.k === "slice") {
        const sKey = canonicalStrictTypeKey(ty.inner);
        if (!nativeTypes.has(sKey)) nativeTypes.set(sKey, ty.inner);
        return strictTypeToGenDesc(vecT(ty.inner.elem), nativeTypes, false);
      }
      return strictTypeToGenDesc(ty.inner, nativeTypes, false);
    }
    default:
      return undefined;
  }
}

/**
 * Resolves a TypeScript AST `TypeNode` (including user type aliases and interfaces) into a
 * `GenDesc` for `t.forAll` and collects every required native `Vec<T>` / `OwnedStruct<T>` handle type.
 */
export function resolveGenDescFromTypeNode(
  host: TsProjectHost,
  rootNode: ts.TypeNode,
  opts?: { readonly allowBorrow?: boolean },
): GenDescResolveResult {
  const nativeTypesByKey = new Map<string, StrictType>();
  let borrowMode: "ref" | "mut" | undefined;
  let topReadonly = false;

  const fail = (reason: string): InternalResult => ({ ok: false, reason });
  const finishNative = (ty: StrictType, st: ResolveState): InternalResult => {
    if (st.mode !== "managed") return { ok: true, strictTy: ty };
    const desc = strictTypeToGenDesc(ty, nativeTypesByKey, false);
    return desc ? { ok: true, desc } : fail("native type cannot be generated by 't.forAll'");
  };

  const resolveMembers = (
    members: readonly ts.TypeElement[],
    st: ResolveState,
    outGen: Map<string, GenRecField>,
    outStrict: Map<string, StrictField>,
  ): { readonly ok: true } | { readonly ok: false; readonly reason: string } => {
    const isNativeRec = st.mode === "native" || st.mode === "ownedStructField";
    const isOsBody = st.mode === "ownedStructBody";
    for (const m of members) {
      const hdr = parsePropertySignatureHeader(m);
      if (!hdr.ok) {
        return {
          ok: false,
          reason:
            hdr.reason === "not-property"
              ? "object types with methods, call/construct, or index signatures cannot be generated"
              : "computed property names cannot be generated",
        };
      }
      const { name, optional: isOptional, readonly: isReadonly, type: propType } = hdr.prop;
      if (isOsBody && RESERVED_OWNED_STRUCT_PROPS.has(name)) {
        return { ok: false, reason: `OwnedStruct field name '${name}' is reserved` };
      }
      if (isOptional && (isNativeRec || isOsBody)) {
        return {
          ok: false,
          reason: `optional property '${name}?' is not allowed in native strict/rt layouts`,
        };
      }
      if (isNativeRec && !isReadonly) {
        return {
          ok: false,
          reason: `native record field '${name}' must be 'readonly'`,
        };
      }
      if (!propType) {
        return { ok: false, reason: `property '${name}' requires an explicit type annotation` };
      }
      const fieldMode: ResolveMode = isOsBody
        ? "ownedStructField"
        : isNativeRec
          ? "native"
          : "managed";
      const ft = resolveNode(propType, {
        mode: fieldMode,
        allowBorrow: false,
        allowVoid: false,
        allowNever: false,
        topLevel: false,
        tparams: st.tparams,
        expansionStack: st.expansionStack,
        depth: st.depth,
      });
      if (!ft.ok) return ft;
      if (isNativeRec) {
        if (!ft.strictTy || !isCopyStrictType(ft.strictTy)) {
          return { ok: false, reason: `native record field '${name}' must be Copy & Native` };
        }
        outStrict.set(name, { name, type: ft.strictTy, readonly: true });
      } else if (isOsBody) {
        if (
          !ft.strictTy ||
          (!isCopyStrictType(ft.strictTy) &&
            ft.strictTy.k !== "vec" &&
            !(ft.strictTy.k === "record" && ft.strictTy.ownedStruct))
        ) {
          return {
            ok: false,
            reason: `OwnedStruct field '${name}' must be Copy Native, Vec<T>, or OwnedStruct<T>`,
          };
        }
        outStrict.set(name, { name, type: ft.strictTy, readonly: isReadonly });
      } else {
        outGen.set(name, isOptional ? { n: name, d: ft.desc!, opt: true } : { n: name, d: ft.desc! });
      }
    }
    return { ok: true };
  };

  const bindTypeParams = (
    sym: TsSymbol,
    typeParams: readonly ts.TypeParameterDeclaration[],
    typeArguments: readonly ts.TypeNode[] | undefined,
    st: ResolveState,
    allowEmptyRecord?: boolean,
  ): { readonly ok: true; readonly nextSt: ResolveState } | { readonly ok: false; readonly reason: string } => {
    const res = bindLazyTypeParams(sym.id, typeParams, typeArguments, st.tparams, st.expansionStack);
    if (!res.ok) {
      return { ok: false, reason: `missing type argument for '${sym.name}<${res.missingParam}>'` };
    }
    return {
      ok: true,
      nextSt: {
        ...st,
        ...(allowEmptyRecord !== undefined ? { allowEmptyRecord } : {}),
        tparams: res.bound,
        expansionStack: [...st.expansionStack, sym.id],
        depth: st.depth + 1,
      },
    };
  };

  const collectInterfaceFields = (
    curSym: TsSymbol,
    curDecls: readonly ts.InterfaceDeclaration[],
    st: ResolveState,
    outGen: Map<string, GenRecField>,
    outStrict: Map<string, StrictField>,
  ): { readonly ok: true } | { readonly ok: false; readonly reason: string } => {
    let failReason: string | undefined;
    const ifaceSt: ResolveState = { ...st, topLevel: false };
    const stack: TypeExpansionEntry[] = ifaceSt.expansionStack.map((symId) => ({ symId, argsKey: "" }));
    const ok = walkInterfaceHierarchyAst(curSym, curDecls, ifaceSt, stack, {
      host,
      onUnresolvedBase(cs) {
        failReason = `unresolved base interface in '${cs.name}'`;
      },
      onDefaultLibBase(cs, baseSym, baseExpr, curSt) {
        if (baseSym.name !== "Readonly" || !host.isPureDefaultLibrarySymbol(baseSym)) {
          return "unhandled";
        }
        if (curSt.mode !== "managed") {
          failReason = "managed built-in type 'Readonly' is not allowed in native position";
          return "abort";
        }
        if (curSt.depth >= MAX_MONO_DEPTH) {
          failReason = `type expansion depth exceeded for '${baseSym.name}'`;
          return "abort";
        }
        const arg0 = baseExpr.typeArguments?.[0];
        if (!arg0) {
          failReason = "'Readonly' requires a type argument";
          return "abort";
        }
        const sub = resolveNode(arg0, { ...curSt, allowBorrow: false, topLevel: false, depth: curSt.depth + 1 });
        if (!sub.ok) {
          failReason = sub.reason;
          return "abort";
        }
        if (sub.desc?.k !== "rec") {
          failReason = `interface '${cs.name}' extends non-record alias '${baseSym.name}'`;
          return "abort";
        }
        for (const f of sub.desc.f) outGen.set(f.n, f);
        return "handled";
      },
      onCapabilityBase(cs) {
        failReason = `Capability interface '${cs.name}' cannot be generated`;
      },
      onNonNativeBase(cs, baseSym) {
        failReason = `interface '${cs.name}' extends non-generatable base '${baseSym.name}'`;
      },
      bindBaseArgs(_cs, baseSym, typeParams, typeArguments, parentSt, _parentStack, isBaseAlias) {
        if (parentSt.depth >= MAX_MONO_DEPTH) {
          failReason = `type expansion depth exceeded for '${baseSym.name}'`;
          return { ok: false };
        }
        const bound = bindTypeParams(
          baseSym,
          typeParams,
          typeArguments,
          parentSt,
          isBaseAlias ? true : undefined,
        );
        if (!bound.ok) {
          failReason = bound.reason;
          return { ok: false };
        }
        return { ok: true, nextState: bound.nextSt, argsKey: "" };
      },
      onCycle(baseSym, kind) {
        failReason =
          kind === "depth"
            ? `type expansion depth exceeded for '${baseSym.name}'`
            : `recursive interface '${baseSym.name}' cannot be generated`;
      },
      onBaseAlias(cs, baseSym, baseAlias, baseSt) {
        const sub = resolveNode(baseAlias.type, baseSt);
        if (!sub.ok) {
          failReason = sub.reason;
          return false;
        }
        if (baseSt.mode === "managed") {
          if (sub.desc?.k !== "rec") {
            failReason = `interface '${cs.name}' extends non-record alias '${baseSym.name}'`;
            return false;
          }
          for (const f of sub.desc.f) outGen.set(f.n, f);
          return true;
        }
        if (
          sub.strictTy?.k !== "record" ||
          sub.strictTy.ownedStruct !== (baseSt.mode === "ownedStructBody")
        ) {
          failReason = `interface '${cs.name}' extends non-record alias '${baseSym.name}'`;
          return false;
        }
        for (const sf of sub.strictTy.fields) outStrict.set(sf.name, sf);
        return true;
      },
      onMembers(members, _cs, memSt) {
        const res = resolveMembers(members, memSt, outGen, outStrict);
        if (!res.ok) {
          failReason = res.reason;
          return false;
        }
        return true;
      },
    });
    return ok ? { ok: true } : { ok: false, reason: failReason ?? `interface '${curSym.name}' cannot be generated` };
  };

  const finalizeRecord = (
    st: ResolveState,
    genMap: Map<string, GenRecField>,
    strictMap: Map<string, StrictField>,
  ): InternalResult => {
    if (st.mode === "managed") {
      return { ok: true, desc: { k: "rec", f: [...genMap.values()] } };
    }
    const isOs = st.mode === "ownedStructBody";
    if (strictMap.size === 0 && !st.allowEmptyRecord) {
      return fail(isOs ? "empty OwnedStruct '{}' is not allowed" : "empty native record '{}' is not allowed");
    }
    return { ok: true, strictTy: recordT([...strictMap.values()], isOs) };
  };

  const combineNativeNonNullish = (items: readonly StrictType[]): InternalResult => {
    if (items.length === 1) {
      return { ok: true, strictTy: items[0]! };
    }
    if (items.every((it) => it.k === "strLit")) {
      return {
        ok: true,
        strictTy: strLitUnionT(
          items.map((it) => (it as Extract<StrictType, { readonly k: "strLit" }>).value),
        ),
      };
    }
    if (items.every(isResultLikeStrictRecord)) {
      const recs = items as readonly Extract<StrictType, { readonly k: "record" }>[];
      const disc = findUniqueTaggedDiscriminant(recs);
      if (disc.kind === "none") {
        return fail("native tagged union variants must share a unique 'readonly' string literal discriminant property");
      }
      if (disc.kind === "duplicate") {
        return fail(`duplicate tagged union discriminant '${disc.discriminant}' value '${disc.tag}'`);
      }
      if (disc.kind === "ambiguous") {
        return fail(
          `ambiguous tagged union discriminants (${disc.candidates.map((c) => `'${c}'`).join(", ")}); variants must have a single unique 'readonly' string literal discriminant`,
        );
      }
      const variants: TaggedVariant[] = recs.map((rec) => {
        const df = rec.fields.find((f) => f.name === disc.discriminant)!;
        return {
          tag: (df.type as Extract<StrictType, { readonly k: "strLit" }>).value,
          fields: rec.fields,
        };
      });
      return { ok: true, strictTy: taggedUnionT(variants, disc.discriminant) };
    }
    return fail("unsupported union in native type position");
  };

  const resolveCoreRef = (
    tr: ts.TypeReferenceNode,
    sym: TsSymbol,
    st: ResolveState,
  ): InternalResult => {
    const name = sym.name;
    const argAt = (idx: number): ts.TypeNode | undefined => tr.typeArguments?.[idx];

    const numTy = resolveCoreNumTypeName(name);
    if (numTy) {
      if (st.mode === "borrowTarget") {
        return fail(`'Ref'/'Mut' cannot borrow primitive '${name}'`);
      }
      if (st.mode === "ownedStructBody") {
        return fail(`OwnedStruct requires a record type, got '${name}'`);
      }
      if (tr.typeArguments && tr.typeArguments.length > 0) {
        return fail(`numeric type '${name}' takes no type arguments`);
      }
      return st.mode === "managed"
        ? { ok: true, desc: { k: "num", t: name as GenNumType } }
        : { ok: true, strictTy: numTy };
    }

    if (name === "Ref" || name === "Mut") {
      if (!st.allowBorrow) {
        return fail(`'${name}<T>' is only allowed as a top-level parameter type`);
      }
      const arg0 = argAt(0);
      if (!arg0) return fail(`'${name}' requires a type argument`);
      if (st.topLevel) borrowMode = name === "Mut" ? "mut" : "ref";
      const res = resolveNode(arg0, {
        mode: "borrowTarget",
        allowBorrow: false,
        allowVoid: false,
        allowNever: false,
        topLevel: false,
        tparams: st.tparams,
        expansionStack: st.expansionStack,
        depth: st.depth,
      });
      return res.ok ? finishNative(res.strictTy!, st) : res;
    }

    if (name === "Slice" || name === "Vec") {
      if (name === "Slice") {
        if (st.mode !== "borrowTarget") {
          return fail("bare 'Slice<T>' cannot be generated; use 'Ref<Slice<T>>' or 'Mut<Slice<T>>'");
        }
      } else if (st.mode === "native" || st.mode === "ownedStructBody") {
        return fail("'Vec<T>' is not Copy and cannot appear in a Copy native position");
      }
      const arg0 = argAt(0);
      if (!arg0) return fail(`'${name}' requires an element type argument`);
      const elemRes = resolveNode(arg0, {
        mode: "native",
        allowBorrow: false,
        allowVoid: false,
        allowNever: false,
        topLevel: false,
        tparams: st.tparams,
        expansionStack: st.expansionStack,
        depth: st.depth,
      });
      if (!elemRes.ok) return elemRes;
      if (!elemRes.strictTy || !isCopyStrictType(elemRes.strictTy)) {
        return fail(`'${name}<T>' element type must be Copy & Native`);
      }
      return finishNative(vecT(elemRes.strictTy), st);
    }

    if (name === "OwnedStruct") {
      if (st.mode === "native" || st.mode === "ownedStructBody") {
        return fail("'OwnedStruct<T>' is not Copy and cannot appear in a Copy native position");
      }
      const arg0 = argAt(0);
      if (!arg0) return fail("'OwnedStruct' requires a struct record type argument");
      const res = resolveNode(arg0, {
        mode: "ownedStructBody",
        allowBorrow: false,
        allowVoid: false,
        allowNever: false,
        topLevel: false,
        tparams: st.tparams,
        expansionStack: st.expansionStack,
        depth: st.depth,
      });
      return res.ok ? finishNative(res.strictTy!, st) : res;
    }

    if (name === "Result") {
      if (st.mode === "borrowTarget" || st.mode === "ownedStructBody") {
        return fail(`'Result<T, E>' is not valid in ${st.mode === "borrowTarget" ? "Ref/Mut borrow" : "OwnedStruct body"} position`);
      }
      const arg0 = argAt(0);
      const arg1 = argAt(1);
      if (!arg0 || !arg1) return fail("'Result' requires 2 type arguments");
      const isNative = st.mode === "native" || st.mode === "ownedStructField";
      const childSt: ResolveState = {
        mode: isNative ? "native" : "managed",
        allowBorrow: false,
        allowVoid: true,
        allowNever: true,
        topLevel: false,
        tparams: st.tparams,
        expansionStack: st.expansionStack,
        depth: st.depth,
      };
      const okRes = resolveNode(arg0, childSt);
      if (!okRes.ok) return okRes;
      const errRes = resolveNode(arg1, childSt);
      if (!errRes.ok) return errRes;
      if (isNative) {
        if (
          !okRes.strictTy ||
          !errRes.strictTy ||
          isOwnedStrictType(okRes.strictTy) ||
          isOwnedStrictType(errRes.strictTy)
        ) {
          return fail("native 'Result<T, E>' payloads must be Copy & Native");
        }
        if (okRes.isNever && errRes.isNever) {
          return fail("uninhabited 'Result<never, never>' cannot be generated");
        }
        return { ok: true, strictTy: resultT(okRes.strictTy, errRes.strictTy) };
      }
      const branches: GenDesc[] = [];
      if (!okRes.isNever) {
        branches.push({
          k: "rec",
          f: [
            { n: "kind", d: { k: "lit", v: ["ok"] } },
            { n: "value", d: okRes.desc! },
          ],
        });
      }
      if (!errRes.isNever) {
        branches.push({
          k: "rec",
          f: [
            { n: "kind", d: { k: "lit", v: ["err"] } },
            { n: "error", d: errRes.desc! },
          ],
        });
      }
      if (branches.length === 0) {
        return fail("uninhabited 'Result<never, never>' cannot be generated");
      }
      return {
        ok: true,
        desc: branches.length === 1 ? branches[0]! : { k: "union", m: branches },
      };
    }

    return fail(`'@kw4r3n/triad-core' type '${name}' cannot be generated by 't.forAll'`);
  };

  const resolveTypeRef = (tr: ts.TypeReferenceNode, st: ResolveState): InternalResult => {
    if (tr.typeName.kind === SyntaxKind.Identifier) {
      const tpName = (tr.typeName as ts.Identifier).text;
      const bound = st.tparams.get(tpName);
      if (bound) {
        if (tr.typeArguments && tr.typeArguments.length > 0) {
          return fail(`type parameter '${tpName}' cannot take type arguments`);
        }
        return resolveNode(bound.node, {
          ...st,
          tparams: bound.tparams,
          expansionStack: bound.expansionStack,
        });
      }
    }

    const sym = resolveTypeRefTargetSymbol(host, tr.typeName);
    if (!sym) {
      return fail("unresolved type reference");
    }

    if (sym.declarations.some((d) => host.isTriadCorePath(d.path))) {
      return resolveCoreRef(tr, sym, st);
    }

    if (host.isPureDefaultLibrarySymbol(sym)) {
      if (st.mode !== "managed") {
        return fail(`managed built-in type '${sym.name}' is not allowed in native position`);
      }
      const arg0 = tr.typeArguments?.[0];
      const arg1 = tr.typeArguments?.[1];
      const childSt: ResolveState = { ...st, allowBorrow: false, allowVoid: false, allowNever: false, topLevel: false };
      if (sym.name === "Array" || sym.name === "ReadonlyArray") {
        if (st.topLevel && sym.name === "ReadonlyArray") topReadonly = true;
        if (!arg0) return fail(`'${sym.name}' requires an element type argument`);
        const el = resolveNode(arg0, childSt);
        return el.ok ? { ok: true, desc: { k: "arr", of: el.desc! } } : el;
      }
      if (sym.name === "Set" || sym.name === "ReadonlySet") {
        if (st.topLevel && sym.name === "ReadonlySet") topReadonly = true;
        if (!arg0) return fail(`'${sym.name}' requires an element type argument`);
        const el = resolveNode(arg0, childSt);
        return el.ok ? { ok: true, desc: { k: "set", of: el.desc! } } : el;
      }
      if (sym.name === "Map" || sym.name === "ReadonlyMap") {
        if (st.topLevel && sym.name === "ReadonlyMap") topReadonly = true;
        if (!arg0 || !arg1) return fail(`'${sym.name}' requires key and value type arguments`);
        const k = resolveNode(arg0, childSt);
        if (!k.ok) return k;
        const v = resolveNode(arg1, childSt);
        return v.ok ? { ok: true, desc: { k: "map", key: k.desc!, val: v.desc! } } : v;
      }
      if (sym.name === "Readonly") {
        if (st.topLevel) topReadonly = true;
        if (!arg0) return fail("'Readonly' requires a type argument");
        return resolveNode(arg0, { ...st, allowBorrow: false, topLevel: false });
      }
      return fail(`built-in type '${sym.name}' is not supported by 't.forAll'`);
    }

    const { aliasDecl, ifaceDecls } = extractTypeAliasOrInterfaces(sym);

    if (!aliasDecl && ifaceDecls.length === 0) {
      return fail(`type '${sym.name}' cannot be generated by 't.forAll'`);
    }

    if (st.expansionStack.includes(sym.id)) {
      return fail(`recursive type '${sym.name}' cannot be generated by 't.forAll'`);
    }
    if (st.depth >= MAX_MONO_DEPTH) {
      return fail(`type expansion depth exceeded for '${sym.name}'`);
    }

    const typeParams = aliasDecl?.typeParameters ?? ifaceDecls[0]?.typeParameters ?? [];
    const boundRes = bindTypeParams(sym, typeParams, tr.typeArguments, st);
    if (!boundRes.ok) return boundRes;
    const { nextSt } = boundRes;

    if (aliasDecl) {
      return resolveNode(aliasDecl.type, nextSt);
    }

    if (st.mode === "borrowTarget") {
      return fail(`'Ref'/'Mut' cannot borrow plain interface '${sym.name}'`);
    }
    const genMap = new Map<string, GenRecField>();
    const strictMap = new Map<string, StrictField>();
    const colRes = collectInterfaceFields(sym, ifaceDecls, nextSt, genMap, strictMap);
    if (!colRes.ok) return colRes;
    return finalizeRecord(nextSt, genMap, strictMap);
  };

  const resolveNode = (node: ts.TypeNode, st: ResolveState): InternalResult => {
    const isNativeLike = st.mode === "native" || st.mode === "ownedStructField";

    switch (node.kind) {
      case SyntaxKind.ParenthesizedType:
        return resolveNode(unwrapParenTypeNode(node), st);

      case SyntaxKind.TypeReference:
        return resolveTypeRef(node as ts.TypeReferenceNode, st);

      case SyntaxKind.TypeLiteral: {
        if (st.mode === "borrowTarget") {
          return fail("'Ref'/'Mut' cannot borrow plain object literal type");
        }
        const tl = node as ts.TypeLiteralNode;
        const genMap = new Map<string, GenRecField>();
        const strictMap = new Map<string, StrictField>();
        const res = resolveMembers(tl.members, st, genMap, strictMap);
        if (!res.ok) return res;
        return finalizeRecord(st, genMap, strictMap);
      }

      case SyntaxKind.NumberKeyword:
      case SyntaxKind.BooleanKeyword:
      case SyntaxKind.NullKeyword:
      case SyntaxKind.UndefinedKeyword:
      case SyntaxKind.LiteralType: {
        if (st.mode === "borrowTarget" || st.mode === "ownedStructBody") {
          if (node.kind === SyntaxKind.LiteralType) {
            return fail("literal type is not valid in this position");
          }
          const kw =
            node.kind === SyntaxKind.NumberKeyword
              ? "number"
              : node.kind === SyntaxKind.BooleanKeyword
                ? "boolean"
                : node.kind === SyntaxKind.NullKeyword
                  ? "null"
                  : "undefined";
          return fail(
            kw === "null" || kw === "undefined"
              ? `'${kw}' is not valid in this position`
              : `'${kw}' is not valid in ${st.mode === "borrowTarget" ? "Ref/Mut borrow" : "OwnedStruct body"} position`,
          );
        }
        const basic = resolveBasicScalarOrLiteralTypeNode(node);
        if (!basic.ok) {
          if (basic.reason === "null-type") {
            if (st.mode === "managed") return { ok: true, desc: { k: "null" } };
            return fail("'null' is not allowed in strict/rt; use 'undefined'");
          }
          return fail("only string literal types are supported by 't.forAll'");
        }
        return finishNative(basic.ty, st);
      }

      case SyntaxKind.StringKeyword:
        if (st.mode !== "managed") {
          return fail("'string' is managed-only and cannot appear in native position");
        }
        return { ok: true, desc: { k: "str" } };

      case SyntaxKind.VoidKeyword:
        if (st.allowVoid && st.mode !== "borrowTarget" && st.mode !== "ownedStructBody") {
          return st.mode === "managed"
            ? { ok: true, desc: { k: "undef" } }
            : { ok: true, strictTy: VOID_T };
        }
        return fail("'void' cannot be generated as a parameter type");

      case SyntaxKind.NeverKeyword:
        if (st.allowNever && st.mode !== "borrowTarget" && st.mode !== "ownedStructBody") {
          return st.mode === "managed"
            ? { ok: true, desc: { k: "undef" }, isNever: true }
            : { ok: true, strictTy: NEVER_T, isNever: true };
        }
        return fail("'never' is uninhabited and cannot be generated");

      case SyntaxKind.BigIntKeyword:
        return fail("bare 'bigint' has no fixed width; specify 'i64' or 'u64'");

      case SyntaxKind.TypeOperator: {
        const to = node as ts.TypeOperatorNode;
        if (to.operator === SyntaxKind.ReadonlyKeyword) {
          const inner = unwrapParenTypeNode(to.type);
          if (inner.kind === SyntaxKind.ArrayType || inner.kind === SyntaxKind.TupleType) {
            if (st.topLevel) topReadonly = true;
            return resolveNode(inner, { ...st, allowBorrow: false, topLevel: false });
          }
        }
        return fail("type operator is not supported by 't.forAll'");
      }

      case SyntaxKind.ArrayType: {
        if (st.mode !== "managed") {
          return fail("managed array 'T[]' cannot appear in native position");
        }
        const at = node as ts.ArrayTypeNode;
        const el = resolveNode(at.elementType, {
          ...st,
          allowBorrow: false,
          allowVoid: false,
          allowNever: false,
          topLevel: false,
        });
        return el.ok ? { ok: true, desc: { k: "arr", of: el.desc! } } : el;
      }

      case SyntaxKind.TupleType: {
        if (st.mode !== "managed") {
          return fail("managed tuple cannot appear in native position");
        }
        const tt = node as ts.TupleTypeNode;
        const elems: GenDesc[] = [];
        for (const el of tt.elements) {
          if (el.kind === SyntaxKind.OptionalType || el.kind === SyntaxKind.RestType) {
            return fail("optional and rest tuple elements are not supported by 't.forAll'");
          }
          let elType: ts.TypeNode = el;
          if (el.kind === SyntaxKind.NamedTupleMember) {
            const nm = el as ts.NamedTupleMember;
            if (nm.dotDotDotToken || nm.questionToken) {
              return fail("optional and rest tuple elements are not supported by 't.forAll'");
            }
            elType = nm.type;
          }
          const r = resolveNode(elType, {
            ...st,
            allowBorrow: false,
            allowVoid: false,
            allowNever: false,
            topLevel: false,
          });
          if (!r.ok) return r;
          elems.push(r.desc!);
        }
        return { ok: true, desc: { k: "tup", e: elems } };
      }

      case SyntaxKind.UnionType: {
        if (st.mode === "borrowTarget" || st.mode === "ownedStructBody") {
          return fail("union type is not valid in this position");
        }
        const ut = node as ts.UnionTypeNode;
        if (isNativeLike) {
          const items: StrictType[] = [];
          const pushNative = (strictTy: StrictType): void => {
            if (strictTy.k === "strLitUnion") {
              for (const v of strictTy.values) items.push(strLitT(v));
            } else if (strictTy.k === "taggedUnion") {
              for (const v of strictTy.variants) items.push(recordT(v.fields, false));
            } else {
              items.push(strictTy);
            }
          };
          for (const m of ut.types) {
            const mr = resolveNode(m, {
              mode: "native",
              allowBorrow: false,
              allowVoid: false,
              allowNever: true,
              topLevel: false,
              tparams: st.tparams,
              expansionStack: st.expansionStack,
              depth: st.depth,
            });
            if (!mr.ok) return mr;
            if (mr.isNever) continue;
            if (!mr.strictTy) return fail("non-native union member in native position");
            pushNative(mr.strictTy);
          }
          if (items.length === 0) return fail("uninhabited union cannot be generated");
          const hasUndef = items.some((x) => x.k === "undefined");
          const nonUndef = items.filter((x) => x.k !== "undefined");
          if (hasUndef) {
            if (nonUndef.length === 0) return { ok: true, strictTy: UNDEF_T };
            const inner = combineNativeNonNullish(nonUndef);
            if (!inner.ok) return inner;
            if (!inner.strictTy || !isValidNativeCopyOptionInner(inner.strictTy)) {
              return fail("invalid native option union inner type");
            }
            return { ok: true, strictTy: optionT(inner.strictTy) };
          }
          return combineNativeNonNullish(nonUndef);
        }

        // Managed union: flatten nested unions/opts, merge string literals, extract single nullish into `opt`.
        const rawDescs: GenDesc[] = [];
        const pushManaged = (d: GenDesc): void => {
          if (d.k === "union") {
            for (const sub of d.m) pushManaged(sub);
          } else if (d.k === "opt") {
            pushManaged(d.nullish === "null" ? { k: "null" } : { k: "undef" });
            pushManaged(d.of);
          } else {
            rawDescs.push(d);
          }
        };
        for (const m of ut.types) {
          const mr = resolveNode(m, {
            mode: "managed",
            allowBorrow: false,
            allowVoid: false,
            allowNever: true,
            topLevel: false,
            tparams: st.tparams,
            expansionStack: st.expansionStack,
            depth: st.depth,
          });
          if (!mr.ok) return mr;
          if (mr.isNever) continue;
          pushManaged(mr.desc!);
        }
        if (rawDescs.length === 0) return fail("uninhabited union cannot be generated");

        let hasNull = false;
        let hasUndef = false;
        const litVals: string[] = [];
        const litSeen = new Set<string>();
        const nonLitNonNullish: GenDesc[] = [];
        for (const d of rawDescs) {
          if (d.k === "null") {
            hasNull = true;
          } else if (d.k === "undef") {
            hasUndef = true;
          } else if (d.k === "lit") {
            for (const s of d.v) {
              if (!litSeen.has(s)) {
                litSeen.add(s);
                litVals.push(s);
              }
            }
          } else {
            nonLitNonNullish.push(d);
          }
        }
        const nonNullish: GenDesc[] =
          litVals.length > 0 ? [{ k: "lit", v: litVals }, ...nonLitNonNullish] : nonLitNonNullish;

        if (hasNull && hasUndef) {
          return {
            ok: true,
            desc: { k: "union", m: [{ k: "undef" }, { k: "null" }, ...nonNullish] },
          };
        }
        if (hasNull || hasUndef) {
          const nullish: "null" | "undefined" = hasNull ? "null" : "undefined";
          if (nonNullish.length === 0) {
            return { ok: true, desc: hasNull ? { k: "null" } : { k: "undef" } };
          }
          const inner: GenDesc =
            nonNullish.length === 1 ? nonNullish[0]! : { k: "union", m: nonNullish };
          return { ok: true, desc: { k: "opt", nullish, of: inner } };
        }
        return {
          ok: true,
          desc: nonNullish.length === 1 ? nonNullish[0]! : { k: "union", m: nonNullish },
        };
      }

      default:
        return fail("unsupported TypeScript type syntax for 't.forAll'");
    }
  };

  const res = resolveNode(rootNode, {
    mode: "managed",
    allowBorrow: opts?.allowBorrow ?? true,
    allowVoid: false,
    allowNever: false,
    topLevel: true,
    tparams: new Map(),
    expansionStack: [],
    depth: 0,
  });
  if (!res.ok) return res;
  return {
    ok: true,
    desc: res.desc!,
    nativeTypes: [...nativeTypesByKey.values()],
    ...(borrowMode ? { borrowMode } : {}),
    ...(topReadonly ? { topReadonly: true } : {}),
  };
}
