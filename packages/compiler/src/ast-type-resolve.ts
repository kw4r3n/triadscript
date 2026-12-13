// Shared AST TypeNode, symbol/alias/interface hierarchy, and type-parameter binding helpers
// consumed by `ast-utils.ts`, `strict-resolve.ts` (Stage 2A-1), and `gendesc.ts`/`mutate.ts` (Stage 4A/4C).
import {
  BOOL_T,
  F64_T,
  NUM_TYPE_SET,
  UNDEF_T,
  findUniqueTaggedDiscriminant,
  isBorrowStrictType,
  isCopyStrictType,
  numT,
  recordT,
  strLitT,
  strLitUnionT,
  taggedUnionT,
  type NumType,
  type StrictType,
  type TaggedVariant,
} from "./strict-types.ts";
import { SyntaxKind, type Node, type TsProjectHost, type TsSymbol, type ts } from "./ts-host.ts";

export const MAX_MONO_DEPTH = 32;

export function getStaticPropName(name: ts.PropertyName): string | undefined {
  if (name.kind === SyntaxKind.Identifier || name.kind === SyntaxKind.StringLiteral) {
    return (name as ts.Identifier | ts.StringLiteral).text;
  }
  return undefined;
}

/** Entry in an AST type expansion cycle-detection stack. */
export interface TypeExpansionEntry {
  readonly symId: number;
  readonly argsKey: string;
}

/** Lazily-scoped bound type argument used when expanding AST TypeNodes across aliases/interfaces. */
export interface BoundTypeNodeArg {
  readonly node: ts.TypeNode;
  readonly tparams: ReadonlyMap<string, BoundTypeNodeArg>;
  readonly expansionStack: readonly number[];
}

/** Parsed header metadata of an interface or type-literal property signature. */
interface ParsedPropertySignatureHeader {
  readonly name: string;
  readonly optional: boolean;
  readonly readonly: boolean;
  readonly type: ts.TypeNode | undefined;
  readonly site: ts.PropertySignatureDeclaration;
}

/** Unwraps outer parenthesized type wrappers (`((T))` -> `T`). */
export function unwrapParenTypeNode(node: ts.TypeNode): ts.TypeNode {
  let cur = node;
  while (cur.kind === SyntaxKind.ParenthesizedType) {
    cur = (cur as ts.ParenthesizedTypeNode).type;
  }
  return cur;
}

/** Resolves the aliased declaration symbol for a `TypeReference` target name or `extends` expression. */
export function resolveTypeRefTargetSymbol(host: TsProjectHost, nameNode: Node): TsSymbol | undefined {
  const loc =
    nameNode.kind === SyntaxKind.QualifiedName
      ? (nameNode as ts.QualifiedName).right
      : nameNode.kind === SyntaxKind.PropertyAccessExpression
        ? (nameNode as ts.PropertyAccessExpression).name
        : nameNode;
  const sym = host.getSymbolAtLocation(loc);
  return sym ? host.resolveAliased(sym) : undefined;
}

/** Extracts `TypeAliasDeclaration` and `InterfaceDeclaration` declarations from a resolved symbol. */
export function extractTypeAliasOrInterfaces(sym: TsSymbol): {
  readonly aliasDecl: ts.TypeAliasDeclaration | undefined;
  readonly ifaceDecls: readonly ts.InterfaceDeclaration[];
} {
  const resolved = sym.declarations.map((d) => d.resolve()).filter((d): d is Node => d !== undefined);
  const aliasDecl = resolved.find(
    (d): d is ts.TypeAliasDeclaration => d.kind === SyntaxKind.TypeAliasDeclaration,
  );
  const ifaceDecls = resolved.filter(
    (d): d is ts.InterfaceDeclaration => d.kind === SyntaxKind.InterfaceDeclaration,
  );
  return { aliasDecl, ifaceDecls };
}

/** True iff `sym` refers to `@kw4r3n/triad-core`'s `Capability` marker interface. */
function isCapabilityBaseSymbol(host: TsProjectHost, sym: TsSymbol): boolean {
  return sym.name === "Capability" && sym.declarations.some((d) => host.isTriadCorePath(d.path));
}

/** Checks type expansion recursion / polymorphic recursion / depth limits against `stack`. */
export function checkTypeExpansionCycle(
  stack: readonly TypeExpansionEntry[],
  symId: number,
  argsKey: string,
  maxDepth = MAX_MONO_DEPTH,
): "ok" | "recursive" | "polymorphic" | "depth" {
  const prev = stack.find((e) => e.symId === symId);
  if (prev) return prev.argsKey !== argsKey ? "polymorphic" : "recursive";
  if (stack.length >= maxDepth) return "depth";
  return "ok";
}

/**
 * Eagerly binds `typeParams` to resolved values via `resolveArg`.
 * Returns `missingParam` when a required type argument is missing, or `resolvedError: true` when `resolveArg` fails.
 */
export function bindEagerTypeParams<T>(
  typeParams: readonly ts.TypeParameterDeclaration[],
  typeArguments: readonly ts.TypeNode[] | undefined,
  parentTParams: ReadonlyMap<string, T>,
  resolveArg: (argNode: ts.TypeNode, scopeTParams: ReadonlyMap<string, T>) => T | undefined,
):
  | { readonly ok: true; readonly bound: Map<string, T>; readonly args: readonly T[] }
  | { readonly ok: false; readonly missingParam?: string; readonly resolvedError?: true } {
  const bound = new Map<string, T>();
  const args: T[] = [];
  for (let i = 0; i < typeParams.length; i++) {
    const tp = typeParams[i]!;
    const explicitArg = typeArguments?.[i];
    const argNode = explicitArg ?? tp.defaultType;
    if (!argNode) return { ok: false, missingParam: tp.name.text };
    const scope = explicitArg ? parentTParams : new Map([...parentTParams, ...bound]);
    const val = resolveArg(argNode, scope);
    if (val === undefined) return { ok: false, resolvedError: true };
    args.push(val);
    bound.set(tp.name.text, val);
  }
  return { ok: true, bound, args };
}

/**
 * Lazily binds `typeParams` to AST `BoundTypeNodeArg` closures preserving each default/explicit arg's lexical scope.
 */
export function bindLazyTypeParams(
  symId: number,
  typeParams: readonly ts.TypeParameterDeclaration[],
  typeArguments: readonly ts.TypeNode[] | undefined,
  parentTParams: ReadonlyMap<string, BoundTypeNodeArg>,
  parentStack: readonly number[],
): { readonly ok: true; readonly bound: Map<string, BoundTypeNodeArg> } | { readonly ok: false; readonly missingParam: string } {
  const bound = new Map<string, BoundTypeNodeArg>();
  for (let i = 0; i < typeParams.length; i++) {
    const tp = typeParams[i]!;
    const explicitArg = typeArguments?.[i];
    const argNode = explicitArg ?? tp.defaultType;
    if (!argNode) return { ok: false, missingParam: tp.name.text };
    bound.set(tp.name.text, {
      node: argNode,
      tparams: explicitArg ? parentTParams : new Map(bound),
      expansionStack: explicitArg ? parentStack : [...parentStack, symId],
    });
  }
  return { ok: true, bound };
}

/**
 * Parses a property signature header (`name`, `?`, `readonly`, `type`) from a `TypeElement`,
 * rejecting methods/index signatures/computed keys uniformly.
 */
export function parsePropertySignatureHeader(
  member: ts.TypeElement,
  getPropName: (nameNode: ts.PropertyName) => string | undefined = getStaticPropName,
):
  | { readonly ok: true; readonly prop: ParsedPropertySignatureHeader }
  | { readonly ok: false; readonly reason: "not-property" | "computed-name" } {
  if (member.kind !== SyntaxKind.PropertySignature) {
    return { ok: false, reason: "not-property" };
  }
  const ps = member as ts.PropertySignatureDeclaration;
  const name = getPropName(ps.name);
  if (!name) return { ok: false, reason: "computed-name" };
  const optional = ps.postfixToken?.kind === SyntaxKind.QuestionToken;
  const isReadonly = !!ps.modifiers?.some((mod) => mod.kind === SyntaxKind.ReadonlyKeyword);
  return { ok: true, prop: { name, optional, readonly: isReadonly, type: ps.type, site: ps } };
}

/** Resolves primitive keyword/literal AST `TypeNode`s shared across strict and GenDesc resolution. */
export function resolveBasicScalarOrLiteralTypeNode(
  node: ts.TypeNode,
):
  | { readonly ok: true; readonly ty: StrictType }
  | { readonly ok: false; readonly reason: "null-type" | "unsupported-literal" | "not-basic" } {
  switch (node.kind) {
    case SyntaxKind.NumberKeyword:
      return { ok: true, ty: F64_T };
    case SyntaxKind.BooleanKeyword:
      return { ok: true, ty: BOOL_T };
    case SyntaxKind.NullKeyword:
      return { ok: false, reason: "null-type" };
    case SyntaxKind.UndefinedKeyword:
      return { ok: true, ty: UNDEF_T };
    case SyntaxKind.LiteralType: {
      const lit = (node as ts.LiteralTypeNode).literal;
      if (lit.kind === SyntaxKind.NullKeyword) return { ok: false, reason: "null-type" };
      if (lit.kind === SyntaxKind.StringLiteral || lit.kind === SyntaxKind.NoSubstitutionTemplateLiteral) {
        return { ok: true, ty: strLitT((lit as ts.StringLiteral).text) };
      }
      return { ok: false, reason: "unsupported-literal" };
    }
    default:
      return { ok: false, reason: "not-basic" };
  }
}

/** Resolves a `@kw4r3n/triad-core` numeric primitive name (`i8..u64`, `f32`, `f64`, `usize`) if applicable. */
export function resolveCoreNumTypeName(name: string): StrictType | undefined {
  return NUM_TYPE_SET.has(name) ? numT(name as NumType) : undefined;
}

/** True iff `t` is valid as the inner type of `T | undefined` in strict/rt. */
export function isValidStrictOptionInner(t: StrictType): boolean {
  return (
    !isBorrowStrictType(t) &&
    t.k !== "option" &&
    t.k !== "alloc" &&
    t.k !== "ffi" &&
    t.k !== "resource" &&
    t.k !== "ctype" &&
    t.k !== "fn" &&
    t.k !== "void" &&
    t.k !== "undefined"
  );
}

/** True iff `t` is a Copy native inner type valid inside `T | undefined` for `GenDesc`. */
export function isValidNativeCopyOptionInner(t: StrictType): boolean {
  return isValidStrictOptionInner(t) && t.k !== "never" && t.k !== "error" && isCopyStrictType(t);
}

/** Callbacks for traversing interface `extends` chains and collecting inherited members. */
interface InterfaceHierarchyWalkerOps<S> {
  readonly host: TsProjectHost;
  readonly maxDepth?: number;
  readonly onUnresolvedBase: (curSym: TsSymbol, baseExpr: ts.ExpressionWithTypeArguments) => void;
  readonly onDefaultLibBase?: (
    curSym: TsSymbol,
    baseSym: TsSymbol,
    baseExpr: ts.ExpressionWithTypeArguments,
    state: S,
    stack: readonly TypeExpansionEntry[],
  ) => "handled" | "abort" | "unhandled";
  readonly onCapabilityBase: (curSym: TsSymbol, baseSym: TsSymbol) => void;
  readonly onNonNativeBase: (curSym: TsSymbol, baseSym: TsSymbol) => void;
  readonly bindBaseArgs: (
    curSym: TsSymbol,
    baseSym: TsSymbol,
    typeParams: readonly ts.TypeParameterDeclaration[],
    typeArguments: readonly ts.TypeNode[] | undefined,
    parentState: S,
    parentStack: readonly TypeExpansionEntry[],
    isBaseAlias: boolean,
  ) => { readonly ok: true; readonly nextState: S; readonly argsKey: string } | { readonly ok: false };
  readonly onCycle: (baseSym: TsSymbol, kind: "recursive" | "polymorphic" | "depth") => void;
  readonly onBaseAlias: (
    curSym: TsSymbol,
    baseSym: TsSymbol,
    baseAlias: ts.TypeAliasDeclaration,
    baseState: S,
    baseStack: readonly TypeExpansionEntry[],
  ) => boolean;
  readonly onMembers: (
    members: readonly ts.TypeElement[],
    curSym: TsSymbol,
    state: S,
    stack: readonly TypeExpansionEntry[],
  ) => boolean;
}

/**
 * Recursively walks an interface declaration list's `extends` heritage clauses (including generic bases,
 * base type aliases, cycle/depth checks, and `Capability` rejection) before visiting each interface's own members.
 */
export function walkInterfaceHierarchyAst<S>(
  curSym: TsSymbol,
  curDecls: readonly ts.InterfaceDeclaration[],
  state: S,
  stack: readonly TypeExpansionEntry[],
  ops: InterfaceHierarchyWalkerOps<S>,
): boolean {
  for (const iface of curDecls) {
    for (const hc of iface.heritageClauses ?? []) {
      if (hc.token !== SyntaxKind.ExtendsKeyword) continue;
      for (const baseExpr of hc.types) {
        const baseSym = resolveTypeRefTargetSymbol(ops.host, baseExpr.expression);
        if (!baseSym) {
          ops.onUnresolvedBase(curSym, baseExpr);
          return false;
        }
        if (ops.onDefaultLibBase) {
          const libAction = ops.onDefaultLibBase(curSym, baseSym, baseExpr, state, stack);
          if (libAction === "abort") return false;
          if (libAction === "handled") continue;
        }
        if (isCapabilityBaseSymbol(ops.host, baseSym)) {
          ops.onCapabilityBase(curSym, baseSym);
          return false;
        }
        const { aliasDecl: baseAlias, ifaceDecls: baseIfaces } = extractTypeAliasOrInterfaces(baseSym);
        if (baseIfaces.length === 0 && !baseAlias) {
          ops.onNonNativeBase(curSym, baseSym);
          return false;
        }
        const baseTypeParams = baseIfaces[0]?.typeParameters ?? baseAlias?.typeParameters ?? [];
        const bound = ops.bindBaseArgs(
          curSym,
          baseSym,
          baseTypeParams,
          baseExpr.typeArguments,
          state,
          stack,
          baseIfaces.length === 0,
        );
        if (!bound.ok) return false;
        const cycle = checkTypeExpansionCycle(stack, baseSym.id, bound.argsKey, ops.maxDepth);
        if (cycle !== "ok") {
          ops.onCycle(baseSym, cycle);
          return false;
        }
        const baseStack = [...stack, { symId: baseSym.id, argsKey: bound.argsKey }];
        if (baseIfaces.length > 0) {
          if (!walkInterfaceHierarchyAst(baseSym, baseIfaces, bound.nextState, baseStack, ops)) {
            return false;
          }
        } else if (baseAlias) {
          if (!ops.onBaseAlias(curSym, baseSym, baseAlias, bound.nextState, baseStack)) {
            return false;
          }
        }
      }
    }
    if (!ops.onMembers(iface.members, curSym, state, stack)) return false;
  }
  return true;
}

/** Flattens nested string-literal and tagged unions into atomic native union members. */
export function flattenNativeUnionMember(t: StrictType, out: StrictType[]): void {
  if (t.k === "strLitUnion") {
    for (const v of t.values) out.push(strLitT(v));
  } else if (t.k === "taggedUnion") {
    for (const v of t.variants) out.push(recordT(v.fields, false));
  } else {
    out.push(t);
  }
}

export type CombineNativeUnionResult =
  | { readonly ok: true; readonly ty: StrictType }
  | { readonly ok: false; readonly reason: "none" | "duplicate" | "ambiguous" | "unsupported"; readonly discriminant?: string; readonly tag?: string; readonly candidates?: readonly string[] };

/** Combines non-nullish resolved union members into a single native `StrictType` (`strLitUnion`, `taggedUnion`, or singleton). */
export function combineNativeNonNullishUnion(members: readonly StrictType[]): CombineNativeUnionResult {
  if (members.length === 1) return { ok: true, ty: members[0]! };
  if (members.every((m) => m.k === "strLit")) {
    return {
      ok: true,
      ty: strLitUnionT(members.map((m) => (m as Extract<StrictType, { readonly k: "strLit" }>).value)),
    };
  }
  if (members.every((m): m is Extract<StrictType, { readonly k: "record" }> => m.k === "record" && !m.ownedStruct)) {
    const disc = findUniqueTaggedDiscriminant(members);
    if (disc.kind !== "ok") {
      return {
        ok: false,
        reason: disc.kind,
        ...(disc.kind === "duplicate" ? { discriminant: disc.discriminant, tag: disc.tag } : {}),
        ...(disc.kind === "ambiguous" ? { candidates: disc.candidates } : {}),
      };
    }
    const variants: TaggedVariant[] = members.map((m) => ({
      tag: (m.fields.find((f) => f.name === disc.discriminant)!.type as Extract<StrictType, { readonly k: "strLit" }>).value,
      fields: m.fields,
    }));
    return { ok: true, ty: taggedUnionT(variants, disc.discriminant) };
  }
  return { ok: false, reason: "unsupported" };
}
