// Stage 4 Slice 4A: AST TypeNode -> runtime `GenDesc` + required native `StrictType` collector.
// Resolves TypeScript AST TypeNodes + alias/interface definitions so strict `NumType` (`i8..f64`,
// `i64`/`u64`) and native container shapes (`Vec`/`Slice`/`OwnedStruct`) are preserved accurately.
import type { GenDesc, GenNumType, GenRecField } from "@triad/core/internal";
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
  | { readonly ok: true; readonly desc: GenDesc; readonly nativeTypes: readonly StrictType[] }
  | { readonly ok: false; readonly reason: string };

type ResolveMode = "managed" | "native" | "ownedStructBody" | "ownedStructField" | "borrowTarget";

interface ResolveState {
  readonly mode: ResolveMode;
  readonly allowBorrow: boolean;
  readonly allowVoid: boolean;
  readonly allowNever: boolean;
  readonly allowEmptyRecord?: boolean;
  readonly tparams: ReadonlyMap<string, BoundTypeNodeArg>;
  readonly expansionStack: readonly number[];
  readonly depth: number;
}

type InternalResult =
  | {
      readonly ok: true;
      readonly desc: GenDesc;
      readonly strictTy?: StrictType;
      readonly isNever?: true;
    }
  | { readonly ok: false; readonly reason: string };

function isResultLikeStrictRecord(t: StrictType): t is Extract<StrictType, { readonly k: "record" }> {
  return t.k === "record" && !t.ownedStruct;
}

/** Emits a `GenDesc` as a compact JS literal expression. */
export const emitGenDesc = (d: GenDesc): string => JSON.stringify(d);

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
  const registerNative = (t: StrictType): void => {
    const key = canonicalStrictTypeKey(t);
    if (!nativeTypesByKey.has(key)) nativeTypesByKey.set(key, t);
  };

  const fail = (reason: string): InternalResult => ({ ok: false, reason });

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
      }
      outGen.set(name, isOptional ? { n: name, d: ft.desc, opt: true } : { n: name, d: ft.desc });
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
    const stack: TypeExpansionEntry[] = st.expansionStack.map((symId) => ({ symId, argsKey: "" }));
    const ok = walkInterfaceHierarchyAst(curSym, curDecls, st, stack, {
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
        const sub = resolveNode(arg0, { ...curSt, allowBorrow: false, depth: curSt.depth + 1 });
        if (!sub.ok) {
          failReason = sub.reason;
          return "abort";
        }
        if (sub.desc.k !== "rec") {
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
        if (
          (sub.desc.k !== "rec" && sub.desc.k !== "ownedStruct") ||
          (sub.desc.k === "ownedStruct") !== (baseSt.mode === "ownedStructBody")
        ) {
          failReason = `interface '${cs.name}' extends non-record alias '${baseSym.name}'`;
          return false;
        }
        for (const f of sub.desc.f) outGen.set(f.n, f);
        if (sub.strictTy?.k === "record") {
          for (const sf of sub.strictTy.fields) outStrict.set(sf.name, sf);
        }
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
    if (st.mode === "ownedStructBody") {
      if (strictMap.size === 0) {
        if (st.allowEmptyRecord) {
          return { ok: true, desc: { k: "ownedStruct", f: [], nativeKey: "" }, strictTy: recordT([], true) };
        }
        return fail("empty OwnedStruct '{}' is not allowed");
      }
      const osTy = recordT([...strictMap.values()], true);
      if (osTy.k !== "record") return fail("invalid OwnedStruct layout");
      const sortedGen: GenRecField[] = osTy.fields.map((sf) => genMap.get(sf.name)!);
      return {
        ok: true,
        desc: { k: "ownedStruct", f: sortedGen, nativeKey: canonicalStrictTypeKey(osTy) },
        strictTy: osTy,
      };
    }
    if (st.mode === "native" || st.mode === "ownedStructField") {
      if (strictMap.size === 0) {
        if (st.allowEmptyRecord) {
          return { ok: true, desc: { k: "rec", f: [] }, strictTy: recordT([], false) };
        }
        return fail("empty native record '{}' is not allowed");
      }
      const recTy = recordT([...strictMap.values()], false);
      if (recTy.k !== "record") return fail("invalid native record layout");
      const sortedGen: GenRecField[] = recTy.fields.map((sf) => genMap.get(sf.name)!);
      return {
        ok: true,
        desc: { k: "rec", f: sortedGen },
        strictTy: recTy,
      };
    }
    return {
      ok: true,
      desc: { k: "rec", f: [...genMap.values()] },
    };
  };

  const combineNativeNonNullish = (
    items: readonly { readonly desc: GenDesc; readonly strictTy: StrictType }[],
  ): InternalResult => {
    if (items.length === 1) {
      return { ok: true, desc: items[0]!.desc, strictTy: items[0]!.strictTy };
    }
    if (items.every((it) => it.strictTy.k === "strLit")) {
      const vals = [
        ...new Set(
          items.map((it) => (it.strictTy as Extract<StrictType, { readonly k: "strLit" }>).value),
        ),
      ].sort();
      return {
        ok: true,
        desc: { k: "lit", v: vals },
        strictTy: strLitUnionT(vals),
      };
    }
    if (items.every((it) => isResultLikeStrictRecord(it.strictTy))) {
      const recs = items.map((it) => it.strictTy as Extract<StrictType, { readonly k: "record" }>);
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
      const variants: TaggedVariant[] = [];
      const descByTag = new Map<string, GenDesc>();
      for (let i = 0; i < recs.length; i++) {
        const rec = recs[i]!;
        const df = rec.fields.find((f) => f.name === disc.discriminant)!;
        const tag = (df.type as Extract<StrictType, { readonly k: "strLit" }>).value;
        variants.push({ tag, fields: rec.fields });
        descByTag.set(tag, items[i]!.desc);
      }
      const tu = taggedUnionT(variants, disc.discriminant);
      const sortedDescs =
        tu.k === "taggedUnion" ? tu.variants.map((v) => descByTag.get(v.tag)!) : items.map((i) => i.desc);
      return {
        ok: true,
        desc: { k: "union", m: sortedDescs },
        strictTy: tu,
      };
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
      return { ok: true, desc: { k: "num", t: name as GenNumType }, strictTy: numTy };
    }

    if (name === "Ref" || name === "Mut") {
      if (!st.allowBorrow) {
        return fail(`'${name}<T>' is only allowed as a top-level parameter type`);
      }
      const arg0 = argAt(0);
      if (!arg0) return fail(`'${name}' requires a type argument`);
      return resolveNode(arg0, {
        mode: "borrowTarget",
        allowBorrow: false,
        allowVoid: false,
        allowNever: false,
        tparams: st.tparams,
        expansionStack: st.expansionStack,
        depth: st.depth,
      });
    }

    if (name === "Slice") {
      if (st.mode !== "borrowTarget") {
        return fail("bare 'Slice<T>' cannot be generated; use 'Ref<Slice<T>>' or 'Mut<Slice<T>>'");
      }
      const arg0 = argAt(0);
      if (!arg0) return fail("'Slice' requires an element type argument");
      const elemRes = resolveNode(arg0, {
        mode: "native",
        allowBorrow: false,
        allowVoid: false,
        allowNever: false,
        tparams: st.tparams,
        expansionStack: st.expansionStack,
        depth: st.depth,
      });
      if (!elemRes.ok) return elemRes;
      if (!elemRes.strictTy || !isCopyStrictType(elemRes.strictTy)) {
        return fail("'Slice<T>' element type must be Copy & Native");
      }
      const vTy = vecT(elemRes.strictTy);
      registerNative(vTy);
      return {
        ok: true,
        desc: { k: "vec", of: elemRes.desc, nativeKey: canonicalStrictTypeKey(vTy) },
        strictTy: vTy,
      };
    }

    if (name === "Vec") {
      if (st.mode === "native" || st.mode === "ownedStructBody") {
        return fail("'Vec<T>' is not Copy and cannot appear in a Copy native position");
      }
      const arg0 = argAt(0);
      if (!arg0) return fail("'Vec' requires an element type argument");
      const elemRes = resolveNode(arg0, {
        mode: "native",
        allowBorrow: false,
        allowVoid: false,
        allowNever: false,
        tparams: st.tparams,
        expansionStack: st.expansionStack,
        depth: st.depth,
      });
      if (!elemRes.ok) return elemRes;
      if (!elemRes.strictTy || !isCopyStrictType(elemRes.strictTy)) {
        return fail("'Vec<T>' element type must be Copy & Native");
      }
      const vTy = vecT(elemRes.strictTy);
      registerNative(vTy);
      return {
        ok: true,
        desc: { k: "vec", of: elemRes.desc, nativeKey: canonicalStrictTypeKey(vTy) },
        strictTy: vTy,
      };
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
        tparams: st.tparams,
        expansionStack: st.expansionStack,
        depth: st.depth,
      });
      if (res.ok && res.strictTy) registerNative(res.strictTy);
      return res;
    }

    if (name === "Result") {
      if (st.mode === "borrowTarget" || st.mode === "ownedStructBody") {
        return fail(`'Result<T, E>' is not valid in ${st.mode === "borrowTarget" ? "Ref/Mut borrow" : "OwnedStruct body"} position`);
      }
      const arg0 = argAt(0);
      const arg1 = argAt(1);
      if (!arg0 || !arg1) return fail("'Result' requires 2 type arguments");
      const isNative = st.mode === "native" || st.mode === "ownedStructField";
      const childMode: ResolveMode = isNative ? "native" : "managed";
      const okRes = resolveNode(arg0, {
        mode: childMode,
        allowBorrow: false,
        allowVoid: true,
        allowNever: true,
        tparams: st.tparams,
        expansionStack: st.expansionStack,
        depth: st.depth,
      });
      if (!okRes.ok) return okRes;
      const errRes = resolveNode(arg1, {
        mode: childMode,
        allowBorrow: false,
        allowVoid: true,
        allowNever: true,
        tparams: st.tparams,
        expansionStack: st.expansionStack,
        depth: st.depth,
      });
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
      }
      const branches: GenDesc[] = [];
      if (!okRes.isNever) {
        branches.push({
          k: "rec",
          f: [
            { n: "kind", d: { k: "lit", v: ["ok"] } },
            { n: "value", d: okRes.desc },
          ],
        });
      }
      if (!errRes.isNever) {
        branches.push({
          k: "rec",
          f: [
            { n: "kind", d: { k: "lit", v: ["err"] } },
            { n: "error", d: errRes.desc },
          ],
        });
      }
      if (branches.length === 0) {
        return fail("uninhabited 'Result<never, never>' cannot be generated");
      }
      const desc: GenDesc = branches.length === 1 ? branches[0]! : { k: "union", m: branches };
      return {
        ok: true,
        desc,
        ...(isNative ? { strictTy: resultT(okRes.strictTy!, errRes.strictTy!) } : {}),
      };
    }

    return fail(`'@triad/core' type '${name}' cannot be generated by 't.forAll'`);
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
      if (sym.name === "Array" || sym.name === "ReadonlyArray") {
        if (!arg0) return fail(`'${sym.name}' requires an element type argument`);
        const el = resolveNode(arg0, { ...st, allowBorrow: false, allowVoid: false, allowNever: false });
        if (!el.ok) return el;
        return { ok: true, desc: { k: "arr", of: el.desc } };
      }
      if (sym.name === "Set" || sym.name === "ReadonlySet") {
        if (!arg0) return fail(`'${sym.name}' requires an element type argument`);
        const el = resolveNode(arg0, { ...st, allowBorrow: false, allowVoid: false, allowNever: false });
        if (!el.ok) return el;
        return { ok: true, desc: { k: "set", of: el.desc } };
      }
      if (sym.name === "Map" || sym.name === "ReadonlyMap") {
        if (!arg0 || !arg1) return fail(`'${sym.name}' requires key and value type arguments`);
        const k = resolveNode(arg0, { ...st, allowBorrow: false, allowVoid: false, allowNever: false });
        if (!k.ok) return k;
        const v = resolveNode(arg1, { ...st, allowBorrow: false, allowVoid: false, allowNever: false });
        if (!v.ok) return v;
        return { ok: true, desc: { k: "map", key: k.desc, val: v.desc } };
      }
      if (sym.name === "Readonly") {
        if (!arg0) return fail("'Readonly' requires a type argument");
        return resolveNode(arg0, { ...st, allowBorrow: false });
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
        const ty = basic.ty;
        const desc: GenDesc =
          ty.k === "num"
            ? { k: "num", t: ty.name as GenNumType }
            : ty.k === "bool"
              ? { k: "bool" }
              : ty.k === "undefined"
                ? { k: "undef" }
                : { k: "lit", v: [(ty as Extract<StrictType, { readonly k: "strLit" }>).value] };
        return { ok: true, desc, strictTy: ty };
      }

      case SyntaxKind.StringKeyword:
        if (st.mode !== "managed") {
          return fail("'string' is managed-only and cannot appear in native position");
        }
        return { ok: true, desc: { k: "str" } };

      case SyntaxKind.VoidKeyword:
        if (st.allowVoid && st.mode !== "borrowTarget" && st.mode !== "ownedStructBody") {
          return { ok: true, desc: { k: "undef" }, strictTy: VOID_T };
        }
        return fail("'void' cannot be generated as a parameter type");

      case SyntaxKind.NeverKeyword:
        if (st.allowNever && st.mode !== "borrowTarget" && st.mode !== "ownedStructBody") {
          return { ok: true, desc: { k: "undef" }, strictTy: NEVER_T, isNever: true };
        }
        return fail("'never' is uninhabited and cannot be generated");

      case SyntaxKind.BigIntKeyword:
        return fail("bare 'bigint' has no fixed width; specify 'i64' or 'u64'");

      case SyntaxKind.TypeOperator: {
        const to = node as ts.TypeOperatorNode;
        if (to.operator === SyntaxKind.ReadonlyKeyword) {
          const inner = unwrapParenTypeNode(to.type);
          if (inner.kind === SyntaxKind.ArrayType || inner.kind === SyntaxKind.TupleType) {
            return resolveNode(inner, { ...st, allowBorrow: false });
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
        });
        if (!el.ok) return el;
        return { ok: true, desc: { k: "arr", of: el.desc } };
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
          });
          if (!r.ok) return r;
          elems.push(r.desc);
        }
        return { ok: true, desc: { k: "tup", e: elems } };
      }

      case SyntaxKind.UnionType: {
        if (st.mode === "borrowTarget" || st.mode === "ownedStructBody") {
          return fail("union type is not valid in this position");
        }
        const ut = node as ts.UnionTypeNode;
        if (isNativeLike) {
          const items: { readonly desc: GenDesc; readonly strictTy: StrictType }[] = [];
          const pushNative = (desc: GenDesc, strictTy: StrictType): void => {
            if (strictTy.k === "strLitUnion") {
              for (const v of strictTy.values) {
                items.push({ desc: { k: "lit", v: [v] }, strictTy: strLitT(v) });
              }
            } else if (strictTy.k === "taggedUnion" && desc.k === "union") {
              for (let i = 0; i < strictTy.variants.length; i++) {
                const v = strictTy.variants[i]!;
                items.push({ desc: desc.m[i]!, strictTy: recordT(v.fields, false) });
              }
            } else {
              items.push({ desc, strictTy });
            }
          };
          for (const m of ut.types) {
            const mr = resolveNode(m, {
              mode: "native",
              allowBorrow: false,
              allowVoid: false,
              allowNever: true,
              tparams: st.tparams,
              expansionStack: st.expansionStack,
              depth: st.depth,
            });
            if (!mr.ok) return mr;
            if (mr.isNever) continue;
            if (!mr.strictTy) return fail("non-native union member in native position");
            pushNative(mr.desc, mr.strictTy);
          }
          if (items.length === 0) return fail("uninhabited union cannot be generated");
          const hasUndef = items.some((x) => x.strictTy.k === "undefined");
          const nonUndef = items.filter((x) => x.strictTy.k !== "undefined");
          if (hasUndef) {
            if (nonUndef.length === 0) {
              return { ok: true, desc: { k: "undef" }, strictTy: UNDEF_T };
            }
            const inner = combineNativeNonNullish(nonUndef);
            if (!inner.ok) return inner;
            if (!inner.strictTy || !isValidNativeCopyOptionInner(inner.strictTy)) {
              return fail("invalid native option union inner type");
            }
            return {
              ok: true,
              desc: { k: "opt", nullish: "undefined", of: inner.desc },
              strictTy: optionT(inner.strictTy),
            };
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
            tparams: st.tparams,
            expansionStack: st.expansionStack,
            depth: st.depth,
          });
          if (!mr.ok) return mr;
          if (mr.isNever) continue;
          pushManaged(mr.desc);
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
    tparams: new Map(),
    expansionStack: [],
    depth: 0,
  });
  if (!res.ok) return res;
  return { ok: true, desc: res.desc, nativeTypes: [...nativeTypesByKey.values()] };
}
