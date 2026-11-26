// Stage 2A-2: Managed-layer local boundary ownership & borrowing checks.
// Enforces E3007 (no storing owned values in managed containers or capturing in closures)
// and local E3004/E3005/E3006/E3008 + T013 slice overlap checks at strict/rt call sites and Ref/Mut uses.
// Managed use-after-move / use-after-dispose is intentionally left to runtime T008 traps.
import {
  TYPE_ONLY_NODE_KINDS,
  getStaticObjectLitPropKey,
  getStaticStringLiteral,
  isAsyncFn,
  rangeOfOffsets,
  unwrapParens,
} from "./ast-utils.ts";
import {
  getFunctionDeclLayer,
  type ParsedFnSig,
  type SliceOverlapArg,
  type SliceOverlapGroup,
  type StrictCheckContext,
} from "./strict-context.ts";
import { pathsOverlap } from "./strict-ownership.ts";
import { parseFnSig } from "./strict-resolve.ts";
import { isOwnedStrictType, type StrictType } from "./strict-types.ts";
import { getVarianceAnalyzer } from "./variance.ts";
import {
  SyntaxKind,
  TypeFlags,
  type Node,
  type TsSymbol,
  type Type,
  type ts,
} from "./ts-host.ts";

const DIRECT_OWNED_CORE_NAMES = new Set(["Vec", "Pool", "Arena"]);

const MANAGED_CONTAINER_MUTATORS = new Set([
  "push",
  "unshift",
  "splice",
  "fill",
  "set",
  "add",
]);

const REF_MUTATING_METHODS = new Set([
  "set",
  "fill",
  "push",
  "pop",
  "clear",
  "insert",
  "remove",
  "alloc",
  "reset",
  "dispose",
]);

interface ManagedLocal {
  readonly symId: number;
  readonly name: string;
  readonly fnDepth: number;
  readonly owned: boolean;
  readonly borrow: "ref" | "mut" | undefined;
}

interface ManagedPlace {
  readonly symId: number;
  readonly name: string;
  readonly path: readonly string[];
  readonly slice: boolean;
  readonly sliceAnchor?: Node;
  readonly borrow: "ref" | "mut" | undefined;
}

interface ManagedCallUse {
  readonly symId: number;
  readonly name: string;
  readonly mode: "ref" | "mut" | "move";
  readonly node: Node;
  readonly path: readonly string[];
  readonly slice: boolean;
  readonly argIndex: number;
  readonly sliceAnchor?: Node;
}

function getCoreAliasName(
  ctx: StrictCheckContext,
  tn: ts.TypeNode | undefined,
  seen = new Set<number>(),
): string | undefined {
  if (!tn) return undefined;
  let cur: ts.TypeNode = tn;
  while (cur.kind === SyntaxKind.ParenthesizedType) {
    cur = (cur as ts.ParenthesizedTypeNode).type;
  }
  if (cur.kind !== SyntaxKind.TypeReference) return undefined;
  const tr = cur as ts.TypeReferenceNode;
  const sym = ctx.resolveSymbol(tr.typeName);
  if (!sym) return undefined;
  if (ctx.isTopLevelCoreExport(sym)) return sym.name;
  if (seen.has(sym.id)) return undefined;
  seen.add(sym.id);
  for (const dHandle of sym.declarations) {
    const d = dHandle.resolve();
    if (d?.kind === SyntaxKind.TypeAliasDeclaration) {
      return getCoreAliasName(ctx, (d as ts.TypeAliasDeclaration).type, seen);
    }
  }
  return undefined;
}

function borrowModeFromTypeNode(ctx: StrictCheckContext, tn: ts.TypeNode | undefined): "ref" | "mut" | undefined {
  const name = getCoreAliasName(ctx, tn);
  if (name === "Ref") return "ref";
  if (name === "Mut") return "mut";
  return undefined;
}

function isOwnedStructTsType(ctx: StrictCheckContext, type: Type): boolean {
  const aliasSym = type.getAliasSymbol();
  if (aliasSym && aliasSym.name === "OwnedStruct" && ctx.isTopLevelCoreExport(aliasSym)) {
    return true;
  }
  if ((type.flags & (TypeFlags.Object | TypeFlags.Intersection)) !== 0) {
    const marker = ctx.host.getPropertyOfType(type, "__triadOwnedStruct");
    if (marker && marker.declarations.some((d) => ctx.host.isTriadCorePath(d.path))) {
      return true;
    }
  }
  if (type.isUnionType()) {
    return (type.getTypes() ?? []).some((m) => isOwnedStructTsType(ctx, m));
  }
  return false;
}

function isDirectOwnedTsType(ctx: StrictCheckContext, type: Type): boolean {
  const ownerSym = type.isTypeReference()
    ? (type.getTarget().getSymbol() ?? type.getSymbol())
    : type.getSymbol();
  if (ownerSym && DIRECT_OWNED_CORE_NAMES.has(ownerSym.name) && ctx.isTopLevelCoreExport(ownerSym)) {
    return true;
  }
  if (isOwnedStructTsType(ctx, type) && !type.isUnionType()) {
    return true;
  }
  return false;
}

/** True iff `type` is one of the 5 allowed inner types for `Ref<T>`/`Mut<T>`: Slice, Vec, Pool, Arena, or OwnedStruct. */
function isBorrowableManagedTsType(ctx: StrictCheckContext, type: Type): boolean {
  if (ctx.host.isErrorType(type)) return true;
  if (type.isUnionType()) return false;
  if (isDirectOwnedTsType(ctx, type)) return true;
  const ownerSym = type.isTypeReference()
    ? (type.getTarget().getSymbol() ?? type.getSymbol())
    : type.getSymbol();
  return ownerSym !== undefined && ownerSym.name === "Slice" && ctx.isTopLevelCoreExport(ownerSym);
}

/** True iff `type` is an owned strict/rt native type (Vec, Pool, Arena, OwnedStruct, or Result/Option containing one). */
function isManagedOwnedType(ctx: StrictCheckContext, root: Type, seen = new Set<number>()): boolean {
  if (seen.has(root.id)) return false;
  seen.add(root.id);
  if (isDirectOwnedTsType(ctx, root)) return true;
  if (root.isUnionType() || root.isIntersectionType()) {
    return (root.getTypes() ?? []).some((m) => isManagedOwnedType(ctx, m, seen));
  }
  // Check Result<Owned, E> alias or narrowed `{ kind: "ok"; value: Owned }` / `{ kind: "err"; error: Owned }`.
  const aliasSym = root.getAliasSymbol();
  if (aliasSym && aliasSym.name === "Result" && ctx.isTopLevelCoreExport(aliasSym)) {
    return root.getAliasTypeArguments().some((a) => isManagedOwnedType(ctx, a, seen));
  }
  if ((root.flags & TypeFlags.Object) !== 0) {
    const kindProp = ctx.host.getPropertyOfType(root, "kind");
    if (kindProp) {
      const kindTy = ctx.host.getDeclaredSymbolType(kindProp);
      if (kindTy?.isStringLiteralType() && (kindTy.value === "ok" || kindTy.value === "err")) {
        const payloadName = kindTy.value === "ok" ? "value" : "error";
        const payloadProp = ctx.host.getPropertyOfType(root, payloadName);
        if (payloadProp) {
          const payloadTy = ctx.host.getDeclaredSymbolType(payloadProp);
          if (payloadTy && isManagedOwnedType(ctx, payloadTy, seen)) return true;
        }
      }
    }
  }
  return false;
}

function isManagedCollectionTsType(ctx: StrictCheckContext, type: Type): boolean {
  if (type.isUnionType()) {
    return (type.getTypes() ?? []).some((m) => isManagedCollectionTsType(ctx, m));
  }
  const sym = type.isTypeReference()
    ? (type.getTarget().getSymbol() ?? type.getSymbol())
    : type.getSymbol();
  if (!sym) return false;
  if (ctx.host.isPureDefaultLibrarySymbol(sym)) {
    return sym.name === "Array" || sym.name === "ReadonlyArray" || sym.name === "Map" || sym.name === "Set";
  }
  return false;
}

function isOwnedTypeNode(ctx: StrictCheckContext, tn: ts.TypeNode): boolean {
  const t = ctx.host.getTypeFromTypeNode(tn);
  return t !== undefined && isManagedOwnedType(ctx, t);
}

function isParamProp(p: ts.ParameterDeclaration): boolean {
  return !!p.modifiers?.some(
    (m) =>
      m.kind === SyntaxKind.PublicKeyword ||
      m.kind === SyntaxKind.PrivateKeyword ||
      m.kind === SyntaxKind.ProtectedKeyword ||
      m.kind === SyntaxKind.ReadonlyKeyword,
  );
}

function isSyncExemptCallback(ctx: StrictCheckContext, fnNode: Node): boolean {
  let cur: Node = fnNode;
  while (cur.parent?.kind === SyntaxKind.ParenthesizedExpression) cur = cur.parent;
  const parent = cur.parent;
  if (parent?.kind !== SyntaxKind.CallExpression) return false;
  const call = parent as ts.CallExpression;
  const callee = unwrapParens(call.expression);
  // 1. `ensures((r) => ...)`
  if (
    call.arguments[0] === cur &&
    (callee.kind === SyntaxKind.Identifier || callee.kind === SyntaxKind.PropertyAccessExpression) &&
    ctx.resolveCoreName(callee) === "ensures"
  ) {
    return true;
  }
  // 2. `t.traps(code, () => ...)` on `@triad/core` `Test` (synchronous trap assertion)
  if (
    call.arguments[1] === cur &&
    callee.kind === SyntaxKind.PropertyAccessExpression &&
    (callee as ts.PropertyAccessExpression).name.text === "traps"
  ) {
    const recvTy = ctx.host.getTypeAtLocation(unwrapParens((callee as ts.PropertyAccessExpression).expression));
    const recvSym = recvTy?.getSymbol();
    if (recvSym?.name === "Test" && ctx.isTopLevelCoreExport(recvSym)) {
      return true;
    }
  }
  return false;
}

class ManagedOwnershipChecker {
  private readonly ctx: StrictCheckContext;
  private readonly va: ReturnType<typeof getVarianceAnalyzer>;
  private readonly strictTopSet: ReadonlySet<Node>;
  private readonly locals = new Map<number, ManagedLocal>();
  private readonly reportedCapture = new Set<string>();

  constructor(ctx: StrictCheckContext, strictTopFns: readonly ts.FunctionDeclaration[]) {
    this.ctx = ctx;
    this.va = getVarianceAnalyzer(ctx.host);
    this.strictTopSet = new Set<Node>(strictTopFns);
  }

  private emit(code: string, node: Node, message: string, data?: Record<string, unknown>): void {
    this.ctx.emitStrict(code, node, message, data);
  }

  private exprIsOwned(node: Node): boolean {
    const t = this.ctx.host.getTypeAtLocation(unwrapParens(node));
    return t !== undefined && isManagedOwnedType(this.ctx, t);
  }

  private symIdOf(node: Node): number | undefined {
    const sym = this.ctx.resolveSymbol(node);
    return sym?.id;
  }

  private staticOrLiteralKeyOf(expr: Node): string | undefined {
    const lit = getStaticStringLiteral(expr);
    if (lit !== undefined) return lit;
    const ty = this.ctx.host.getTypeAtLocation(unwrapParens(expr));
    return ty?.isStringLiteralType() ? ty.value : undefined;
  }

  private staticOrLiteralKeysOf(expr: Node): readonly string[] | undefined {
    const lit = getStaticStringLiteral(expr);
    if (lit !== undefined) return [lit];
    const ty = this.ctx.host.getTypeAtLocation(unwrapParens(expr));
    if (!ty) return undefined;
    if (ty.isStringLiteralType()) return [ty.value];
    if (ty.isUnionType()) {
      const members = ty.getTypes() ?? [];
      if (members.length > 0 && members.every((m) => m.isStringLiteralType())) {
        return members.map((m) => m.value);
      }
    }
    return undefined;
  }

  private memberAccessOf(
    node: Node,
    allowOptional = false,
  ): { readonly base: Node; readonly key: string; readonly keyNode: Node } | undefined {
    const inner = unwrapParens(node);
    if (inner.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = inner as ts.PropertyAccessExpression;
      if (!allowOptional && pa.questionDotToken) return undefined;
      return { base: pa.expression, key: pa.name.text, keyNode: pa.name };
    }
    if (inner.kind === SyntaxKind.ElementAccessExpression) {
      const ea = inner as ts.ElementAccessExpression;
      if (!allowOptional && ea.questionDotToken) return undefined;
      const key = this.staticOrLiteralKeyOf(ea.argumentExpression);
      if (key === undefined) return undefined;
      return { base: ea.expression, key, keyNode: ea.argumentExpression };
    }
    return undefined;
  }

  private memberKeysOf(
    node: Node,
    allowOptional = false,
  ): { readonly base: Node; readonly keys: readonly string[]; readonly keyNode: Node } | undefined {
    const inner = unwrapParens(node);
    if (inner.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = inner as ts.PropertyAccessExpression;
      if (!allowOptional && pa.questionDotToken) return undefined;
      return { base: pa.expression, keys: [pa.name.text], keyNode: pa.name };
    }
    if (inner.kind === SyntaxKind.ElementAccessExpression) {
      const ea = inner as ts.ElementAccessExpression;
      if (!allowOptional && ea.questionDotToken) return undefined;
      const keys = this.staticOrLiteralKeysOf(ea.argumentExpression);
      if (!keys) return undefined;
      return { base: ea.expression, keys, keyNode: ea.argumentExpression };
    }
    return undefined;
  }

  private borrowRootOf(
    node: Node,
  ): { readonly symId: number; readonly name: string; readonly borrow: "ref" | "mut" | undefined } | undefined {
    const inner = unwrapParens(node);
    if (inner.kind === SyntaxKind.Identifier) {
      const symId = this.symIdOf(inner);
      if (symId === undefined) return undefined;
      const loc = this.locals.get(symId);
      return loc ? { symId, name: loc.name, borrow: loc.borrow } : undefined;
    }
    if (inner.kind === SyntaxKind.PropertyAccessExpression) {
      return this.borrowRootOf((inner as ts.PropertyAccessExpression).expression);
    }
    if (inner.kind === SyntaxKind.ElementAccessExpression) {
      return this.borrowRootOf((inner as ts.ElementAccessExpression).expression);
    }
    if (inner.kind === SyntaxKind.NonNullExpression) {
      return this.borrowRootOf((inner as ts.NonNullExpression).expression);
    }
    const sc = this.sliceCallInfo(inner);
    if (sc) return this.borrowRootOf(sc.recvExpr);
    return undefined;
  }

  private checkMutOwnedStructInvariance(
    callNode: ts.CallExpression | ts.NewExpression,
    argIndex: number,
    argExpr: Node,
  ): void {
    const sig = this.ctx.host.checker.getResolvedSignature(callNode);
    if (!sig) return;
    const paramTy = this.ctx.host.checker.getParameterType(sig, argIndex);
    const argTy = this.ctx.host.getTypeAtLocation(argExpr);
    if (!paramTy || !argTy) return;
    if (this.va.findMutableVarianceViolation(argTy, paramTy)) return;
    const viol = this.va.findOwnedStructMutInvarianceViolation(argTy, paramTy);
    if (!viol) return;
    const fieldDesc = viol.field ? ` '${viol.field}'` : "";
    this.emit(
      "E2005",
      argExpr,
      `Unsafe readonly widening on OwnedStruct field${fieldDesc} under 'Mut' ('${viol.source}' as '${viol.target}')`,
      {
        kind: "owned-struct-readonly",
        context: "direct",
        ...(viol.field ? { field: viol.field } : {}),
        source: viol.source,
        target: viol.target,
      },
    );
  }

  private propKeyOf(propName: ts.PropertyName): string | undefined {
    const k = getStaticObjectLitPropKey(propName);
    if (k !== undefined) return k;
    if (propName.kind === SyntaxKind.ComputedPropertyName) {
      return this.staticOrLiteralKeyOf((propName as ts.ComputedPropertyName).expression);
    }
    return undefined;
  }

  private resolveStrictCallee(call: ts.CallExpression): { readonly fn: ts.FunctionDeclaration; readonly sig: ParsedFnSig } | undefined {
    const callee = unwrapParens(call.expression);
    let sym: TsSymbol | undefined;
    if (callee.kind === SyntaxKind.Identifier) {
      sym = this.ctx.resolveSymbol(callee);
    } else if (callee.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = callee as ts.PropertyAccessExpression;
      const recvTy = this.ctx.host.getTypeAtLocation(unwrapParens(pa.expression));
      if (recvTy && this.ctx.ta.isModuleNamespaceType(recvTy)) {
        sym = this.ctx.resolveSymbol(pa);
      }
    } else if (callee.kind === SyntaxKind.ElementAccessExpression) {
      const ea = callee as ts.ElementAccessExpression;
      const key = this.staticOrLiteralKeyOf(ea.argumentExpression);
      const recvTy = key !== undefined ? this.ctx.host.getTypeAtLocation(unwrapParens(ea.expression)) : undefined;
      if (key !== undefined && recvTy && this.ctx.ta.isModuleNamespaceType(recvTy)) {
        const prop = this.ctx.host.getPropertyOfType(recvTy, key);
        sym = prop ? this.ctx.host.resolveAliased(prop) : undefined;
      }
    }
    const fn = sym?.declarations
      .map((d) => d.resolve())
      .find(
        (d): d is ts.FunctionDeclaration =>
          d?.kind === SyntaxKind.FunctionDeclaration &&
          (d as ts.FunctionDeclaration).body !== undefined,
      );
    if (!fn) return undefined;
    const layer = getFunctionDeclLayer(fn);
    if (layer !== "strict" && layer !== "rt") return undefined;
    return { fn, sig: parseFnSig(this.ctx, fn, call) };
  }

  private sliceCallInfo(
    node: Node,
  ):
    | {
        readonly call: ts.CallExpression;
        readonly recvExpr: Node;
        readonly nameNode: Node;
        readonly method: "borrowSlice" | "view";
      }
    | undefined {
    const inner = unwrapParens(node);
    if (inner.kind !== SyntaxKind.CallExpression) return undefined;
    const call = inner as ts.CallExpression;
    const mem = this.memberKeysOf(call.expression, true);
    const method = mem?.keys.find((k): k is "borrowSlice" | "view" => k === "borrowSlice" || k === "view");
    if (!mem || !method) return undefined;
    const recvTy = this.ctx.host.getTypeAtLocation(unwrapParens(mem.base));
    if (!recvTy) return undefined;
    const ownerSym = recvTy.isTypeReference()
      ? (recvTy.getTarget().getSymbol() ?? recvTy.getSymbol())
      : recvTy.getSymbol();
    if (!ownerSym || !this.ctx.isTopLevelCoreExport(ownerSym)) return undefined;
    if (method === "borrowSlice" && (ownerSym.name === "Vec" || ownerSym.name === "Slice")) {
      return { call, recvExpr: mem.base, nameNode: mem.keyNode, method: "borrowSlice" };
    }
    return undefined;
  }

  private placeOf(node: Node, sliceAnchor?: Node): ManagedPlace | undefined {
    const inner = unwrapParens(node);
    if (inner.kind === SyntaxKind.Identifier) {
      const id = inner as ts.Identifier;
      const symId = this.symIdOf(id);
      if (symId === undefined) return undefined;
      const loc = this.locals.get(symId);
      if (!loc) return undefined;
      return { symId, name: loc.name, path: [], slice: false, borrow: loc.borrow };
    }
    const mem = this.memberAccessOf(inner, false);
    if (mem) {
      const base = this.placeOf(mem.base, sliceAnchor);
      return base ? { ...base, path: [...base.path, mem.key] } : undefined;
    }
    const sc = this.sliceCallInfo(inner);
    if (sc) {
      const anchor = sliceAnchor ?? sc.nameNode;
      const base = this.placeOf(sc.recvExpr, anchor);
      return base ? { ...base, slice: true, sliceAnchor: anchor } : undefined;
    }
    return undefined;
  }

  private registerBinding(name: ts.BindingName, fnDepth: number, borrow?: "ref" | "mut"): void {
    if (name.kind === SyntaxKind.Identifier) {
      const id = name as ts.Identifier;
      const symId = this.symIdOf(id);
      if (symId === undefined) return;
      const t = this.ctx.host.getTypeAtLocation(id);
      const owned = borrow === undefined && t !== undefined && isManagedOwnedType(this.ctx, t);
      this.locals.set(symId, { symId, name: id.text, fnDepth, owned, borrow });
      return;
    }
    if (
      name.kind === SyntaxKind.ObjectBindingPattern ||
      name.kind === SyntaxKind.ArrayBindingPattern
    ) {
      for (const el of (name as ts.ObjectBindingPattern | ts.ArrayBindingPattern).elements) {
        if ((el as Node).kind !== SyntaxKind.BindingElement) continue;
        const beName = (el as ts.BindingElement).name;
        if (beName) this.registerBinding(beName, fnDepth);
      }
    }
  }

  run(): void {
    this.walkTypePositions(this.ctx.sf);
    for (const stmt of this.ctx.sf.statements) {
      if (this.strictTopSet.has(stmt)) continue;
      this.collectLocals(stmt, 0);
    }
    for (const stmt of this.ctx.sf.statements) {
      if (this.strictTopSet.has(stmt)) continue;
      this.walkNode(stmt, 0, 0);
    }
  }

  /** Pre-registers all managed parameters and variable bindings so hoisted closures see outer owned/borrowed locals. */
  private collectLocals(node: Node, fnDepth: number): void {
    if (
      TYPE_ONLY_NODE_KINDS.has(node.kind) ||
      node.kind === SyntaxKind.ImportDeclaration ||
      node.kind === SyntaxKind.ExportDeclaration ||
      node.kind === SyntaxKind.ImportEqualsDeclaration ||
      this.strictTopSet.has(node)
    ) {
      return;
    }
    if (
      node.kind === SyntaxKind.FunctionDeclaration ||
      node.kind === SyntaxKind.FunctionExpression ||
      node.kind === SyntaxKind.ArrowFunction ||
      node.kind === SyntaxKind.MethodDeclaration ||
      node.kind === SyntaxKind.Constructor ||
      node.kind === SyntaxKind.GetAccessor ||
      node.kind === SyntaxKind.SetAccessor
    ) {
      const fn = node as ts.FunctionLikeDeclaration;
      const nextDepth = fnDepth + 1;
      for (const p of fn.parameters) {
        this.registerBinding(p.name, nextDepth, borrowModeFromTypeNode(this.ctx, p.type));
        if (p.initializer) this.collectLocals(p.initializer, nextDepth);
      }
      if (fn.body) this.collectLocals(fn.body, nextDepth);
      return;
    }
    if (node.kind === SyntaxKind.VariableDeclaration) {
      const vd = node as ts.VariableDeclaration;
      this.registerBinding(vd.name, fnDepth);
      if (vd.initializer) this.collectLocals(vd.initializer, fnDepth);
      return;
    }
    node.forEachChild((c) => this.collectLocals(c, fnDepth));
  }

  /** E3004 (`Ref`/`Mut` only on non-async params) & E3007 (managed container type annotations holding owned values). */
  private walkTypePositions(node: Node): void {
    if (this.strictTopSet.has(node)) return;
    if (node.kind === SyntaxKind.TypeReference) {
      const tr = node as ts.TypeReferenceNode;
      const sym = this.ctx.resolveSymbol(tr.typeName);
      if (sym && this.ctx.isTopLevelCoreExport(sym) && (sym.name === "Ref" || sym.name === "Mut")) {
        const innerNode = tr.typeArguments?.[0];
        if (innerNode) {
          const innerCoreAlias = getCoreAliasName(this.ctx, innerNode);
          const innerTy = this.ctx.host.getTypeFromTypeNode(innerNode);
          if (
            innerCoreAlias === "Ref" ||
            innerCoreAlias === "Mut" ||
            (innerTy !== undefined && !isBorrowableManagedTsType(this.ctx, innerTy))
          ) {
            this.emit(
              "E4002",
              tr,
              `'${sym.name}<T>' can only wrap Slice, Vec, Pool, Arena, or OwnedStruct`,
              { type: sym.name },
            );
          }
        }
        const parent = tr.parent;
        const isParamType =
          parent?.kind === SyntaxKind.Parameter &&
          (parent as ts.ParameterDeclaration).type === tr &&
          !isParamProp(parent as ts.ParameterDeclaration);
        if (!isParamType) {
          this.emit(
            "E3004",
            tr,
            `'${sym.name}' can only appear as the top-level type of a function parameter`,
            { kind: "borrow-position", type: sym.name },
          );
        } else {
          const param = parent as ts.ParameterDeclaration;
          if (param.initializer) {
            this.emit(
              "E3004",
              tr,
              `A '${sym.name}' borrow parameter cannot have a default value`,
              { kind: "borrow-default", type: sym.name },
            );
          }
          const fnParent = param.parent as ts.FunctionLikeDeclaration | undefined;
          if (fnParent && isAsyncFn(fnParent)) {
            this.emit(
              "E3004",
              tr,
              `An 'async' function cannot take a '${sym.name}' borrow parameter`,
              { kind: "async-borrow", type: sym.name },
            );
          }
        }
      } else if (
        sym &&
        this.ctx.host.isPureDefaultLibrarySymbol(sym) &&
        (sym.name === "Array" ||
          sym.name === "ReadonlyArray" ||
          sym.name === "Map" ||
          sym.name === "Set" ||
          sym.name === "Record")
      ) {
        for (const ta of tr.typeArguments ?? []) {
          if (isOwnedTypeNode(this.ctx, ta)) {
            this.emit(
              "E3007",
              ta,
              `Managed container '${sym.name}' cannot hold an owned native value`,
              { kind: "managed-container" },
            );
          }
        }
      }
    } else if (node.kind === SyntaxKind.ArrayType) {
      const elem = (node as ts.ArrayTypeNode).elementType;
      if (isOwnedTypeNode(this.ctx, elem)) {
        this.emit(
          "E3007",
          node,
          "Managed array type cannot hold an owned native value",
          { kind: "managed-container" },
        );
      }
    } else if (node.kind === SyntaxKind.TupleType) {
      const tt = node as ts.TupleTypeNode;
      for (const el of tt.elements) {
        if (isOwnedTypeNode(this.ctx, el)) {
          this.emit(
            "E3007",
            el,
            "Managed tuple type cannot hold an owned native value",
            { kind: "managed-container" },
          );
        }
      }
    }
    node.forEachChild((c) => this.walkTypePositions(c));
  }

  private walkNode(node: Node, fnDepth: number, minCaptureDepth: number): void {
    if (
      TYPE_ONLY_NODE_KINDS.has(node.kind) ||
      node.kind === SyntaxKind.ImportDeclaration ||
      node.kind === SyntaxKind.ExportDeclaration ||
      node.kind === SyntaxKind.ImportEqualsDeclaration ||
      this.strictTopSet.has(node)
    ) {
      return;
    }

    // Function-like declarations / expressions / arrows / methods
    if (
      node.kind === SyntaxKind.FunctionDeclaration ||
      node.kind === SyntaxKind.FunctionExpression ||
      node.kind === SyntaxKind.ArrowFunction ||
      node.kind === SyntaxKind.MethodDeclaration ||
      node.kind === SyntaxKind.Constructor ||
      node.kind === SyntaxKind.GetAccessor ||
      node.kind === SyntaxKind.SetAccessor
    ) {
      const fn = node as ts.FunctionLikeDeclaration;
      const nextDepth = fnDepth + 1;
      const exempt = isSyncExemptCallback(this.ctx, fn) && !isAsyncFn(fn);
      const nextMinDepth = exempt ? minCaptureDepth : nextDepth;

      for (const p of fn.parameters) {
        const bMode = borrowModeFromTypeNode(this.ctx, p.type);
        this.registerBinding(p.name, nextDepth, bMode);
        if (p.name.kind === SyntaxKind.ObjectBindingPattern) {
          this.checkObjectBindingPattern(
            p.name as ts.ObjectBindingPattern,
            this.ctx.host.getTypeAtLocation(p.name) ?? this.ctx.host.getTypeAtLocation(p),
            bMode,
            undefined,
          );
        } else if (p.name.kind === SyntaxKind.ArrayBindingPattern) {
          this.checkNestedBindingPatterns(p.name);
        }
        if (fn.kind === SyntaxKind.Constructor && isParamProp(p)) {
          const pt = this.ctx.host.getTypeAtLocation(p);
          if (pt && isManagedOwnedType(this.ctx, pt)) {
            this.emit(
              "E3007",
              p,
              "Owned native value cannot be stored in a managed class field",
              { kind: "managed-container" },
            );
          }
        }
        if (p.initializer) this.walkNode(p.initializer, nextDepth, nextMinDepth);
      }
      if (fn.body) {
        if (fn.kind === SyntaxKind.ArrowFunction && fn.body.kind !== SyntaxKind.Block) {
          this.checkNoBorrowEscapeValue(fn.body);
        }
        this.walkNode(fn.body, nextDepth, nextMinDepth);
      }
      return;
    }

    // Class property declaration holding owned value -> E3007
    if (node.kind === SyntaxKind.PropertyDeclaration) {
      const pd = node as ts.PropertyDeclaration;
      const pt = this.ctx.host.getTypeAtLocation(pd);
      if (pt && isManagedOwnedType(this.ctx, pt)) {
        this.emit(
          "E3007",
          pd,
          "Owned native value cannot be stored in a managed class field",
          { kind: "managed-container" },
        );
      }
      if (pd.initializer) this.walkNode(pd.initializer, fnDepth, minCaptureDepth);
      return;
    }

    // Variable declarations
    if (node.kind === SyntaxKind.VariableDeclaration) {
      const vd = node as ts.VariableDeclaration;
      if (vd.initializer) {
        if (vd.name.kind === SyntaxKind.ObjectBindingPattern) {
          const initInner = unwrapParens(vd.initializer);
          const initTy =
            this.ctx.host.getTypeAtLocation(vd.name) ?? this.ctx.host.getTypeAtLocation(initInner);
          const basePlace = this.placeOf(initInner);
          this.checkObjectBindingPattern(
            vd.name as ts.ObjectBindingPattern,
            initTy,
            basePlace?.borrow,
            basePlace?.name,
          );
        } else {
          if (vd.name.kind === SyntaxKind.ArrayBindingPattern) {
            this.checkNestedBindingPatterns(vd.name);
          }
          this.checkNoBorrowEscapeValue(vd.initializer);
        }
        if (fnDepth === 0 && this.exprIsOwned(vd.initializer)) {
          this.emit(
            "E3007",
            vd,
            "Owned native value cannot be stored in a module top-level binding",
            { kind: "managed-container" },
          );
        }
        this.walkNode(vd.initializer, fnDepth, minCaptureDepth);
      } else if (vd.name.kind === SyntaxKind.ObjectBindingPattern) {
        this.checkObjectBindingPattern(
          vd.name as ts.ObjectBindingPattern,
          this.ctx.host.getTypeAtLocation(vd.name),
          undefined,
          undefined,
        );
      } else if (vd.name.kind === SyntaxKind.ArrayBindingPattern) {
        this.checkNestedBindingPatterns(vd.name);
      }
      this.registerBinding(vd.name, fnDepth);
      return;
    }

    // Return statement: cannot return a Ref/Mut borrow or temporary borrowSlice/view
    if (node.kind === SyntaxKind.ReturnStatement) {
      const rs = node as ts.ReturnStatement;
      if (rs.expression) {
        this.checkNoBorrowEscapeValue(rs.expression);
        this.walkNode(rs.expression, fnDepth, minCaptureDepth);
      }
      return;
    }

    // Array literal: cannot contain owned values -> E3007
    if (node.kind === SyntaxKind.ArrayLiteralExpression) {
      const arr = node as ts.ArrayLiteralExpression;
      for (const el of arr.elements) {
        if (el.kind === SyntaxKind.OmittedExpression) continue;
        if (el.kind === SyntaxKind.SpreadElement) {
          const spExpr = (el as ts.SpreadElement).expression;
          this.checkNoBorrowEscapeValue(spExpr);
          if (this.exprIsOwned(spExpr)) {
            this.emit(
              "E3007",
              el,
              "Owned native value cannot be spread into a managed array",
              { kind: "managed-container" },
            );
          }
          this.walkNode(spExpr, fnDepth, minCaptureDepth);
          continue;
        }
        this.checkNoBorrowEscapeValue(el);
        if (this.exprIsOwned(el)) {
          this.emit(
            "E3007",
            el,
            "Owned native value cannot be stored in a managed array",
            { kind: "managed-container" },
          );
        }
        this.walkNode(el, fnDepth, minCaptureDepth);
      }
      return;
    }

    // Object literal: cannot contain owned values -> E3007
    if (node.kind === SyntaxKind.ObjectLiteralExpression) {
      const ol = node as ts.ObjectLiteralExpression;
      for (const prop of ol.properties) {
        if (prop.kind === SyntaxKind.PropertyAssignment) {
          const pa = prop as ts.PropertyAssignment;
          this.checkNoBorrowEscapeValue(pa.initializer);
          if (this.exprIsOwned(pa.initializer)) {
            this.emit(
              "E3007",
              pa.initializer,
              "Owned native value cannot be stored in a managed object literal",
              { kind: "managed-container" },
            );
          }
          this.walkNode(pa.initializer, fnDepth, minCaptureDepth);
        } else if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
          const sp = prop as ts.ShorthandPropertyAssignment;
          this.checkNoBorrowEscapeValue(sp.name);
          if (this.exprIsOwned(sp.name)) {
            this.emit(
              "E3007",
              sp,
              "Owned native value cannot be stored in a managed object literal",
              { kind: "managed-container" },
            );
          }
          this.walkNode(sp.name, fnDepth, minCaptureDepth);
        } else if (prop.kind === SyntaxKind.SpreadAssignment) {
          const spExpr = (prop as ts.SpreadAssignment).expression;
          this.checkNoBorrowEscapeValue(spExpr);
          if (this.exprIsOwned(spExpr)) {
            this.emit(
              "E3007",
              prop,
              "Owned native value cannot be spread into a managed object literal",
              { kind: "managed-container" },
            );
          }
          this.walkNode(spExpr, fnDepth, minCaptureDepth);
        } else {
          this.walkNode(prop, fnDepth, minCaptureDepth);
        }
      }
      return;
    }

    // Binary expressions (assignments to Ref/Mut, managed containers/objects, destructuring assignments, and Ref field mutations)
    if (node.kind === SyntaxKind.BinaryExpression) {
      const bin = node as ts.BinaryExpression;
      const op = bin.operatorToken.kind;
      if (op >= SyntaxKind.FirstAssignment && op <= SyntaxKind.LastAssignment) {
        const lhs = unwrapParens(bin.left);
        if (
          op === SyntaxKind.EqualsToken &&
          (lhs.kind === SyntaxKind.ObjectLiteralExpression || lhs.kind === SyntaxKind.ArrayLiteralExpression)
        ) {
          const rhsInner = unwrapParens(bin.right);
          const rhsTy = this.ctx.host.getTypeAtLocation(rhsInner);
          const rhsPlace = this.placeOf(rhsInner);
          this.walkDestructAssignLhs(
            lhs,
            rhsTy,
            rhsPlace?.borrow,
            rhsPlace?.name,
            fnDepth,
            minCaptureDepth,
          );
          this.walkNode(bin.right, fnDepth, minCaptureDepth);
          return;
        }
        if (lhs.kind === SyntaxKind.Identifier) {
          const place = this.placeOf(lhs);
          if (place?.borrow !== undefined) {
            this.emit("E3004", lhs, `Borrow parameter '${place.name}' cannot be reassigned`, {
              variable: place.name,
              kind: "reassign-borrow",
            });
          }
          this.checkNoBorrowEscapeValue(bin.right);
        } else if (lhs.kind === SyntaxKind.PropertyAccessExpression) {
          const pa = lhs as ts.PropertyAccessExpression;
          const basePlace = this.placeOf(pa.expression) ?? this.borrowRootOf(pa.expression);
          if (basePlace?.borrow === "ref") {
            this.emit(
              "E3006",
              pa,
              `Cannot mutate field '${pa.name.text}' through 'Ref' borrow '${basePlace.name}'`,
              { variable: basePlace.name, kind: "readonly-ref" },
            );
          } else {
            const baseTy = this.ctx.host.getTypeAtLocation(unwrapParens(pa.expression));
            const baseIsOwnedStruct = baseTy !== undefined && isDirectOwnedTsType(this.ctx, baseTy);
            if (!baseIsOwnedStruct && this.exprIsOwned(bin.right)) {
              this.emit(
                "E3007",
                bin.right,
                "Owned native value cannot be stored in a managed object property",
                { kind: "managed-container" },
              );
            }
          }
          this.checkNoBorrowEscapeValue(bin.right);
        } else if (lhs.kind === SyntaxKind.ElementAccessExpression) {
          const ea = lhs as ts.ElementAccessExpression;
          const staticKey = this.staticOrLiteralKeyOf(ea.argumentExpression);
          const basePlace = this.placeOf(ea.expression) ?? this.borrowRootOf(ea.expression);
          if (basePlace?.borrow === "ref") {
            this.emit(
              "E3006",
              ea,
              staticKey !== undefined
                ? `Cannot mutate field '${staticKey}' through 'Ref' borrow '${basePlace.name}'`
                : `Cannot mutate through 'Ref' borrow '${basePlace.name}'`,
              { variable: basePlace.name, kind: "readonly-ref" },
            );
          } else {
            const baseTy = this.ctx.host.getTypeAtLocation(unwrapParens(ea.expression));
            const baseIsOwnedStruct =
              staticKey !== undefined && baseTy !== undefined && isDirectOwnedTsType(this.ctx, baseTy);
            if (!baseIsOwnedStruct && this.exprIsOwned(bin.right)) {
              this.emit(
                "E3007",
                bin.right,
                "Owned native value cannot be stored in a managed container",
                { kind: "managed-container" },
              );
            }
          }
          this.checkNoBorrowEscapeValue(bin.right);
        }
        this.walkNode(bin.left, fnDepth, minCaptureDepth);
        this.walkNode(bin.right, fnDepth, minCaptureDepth);
        return;
      }
    }

    // Prefix / Postfix `++` / `--` mutating a `Ref` borrow field -> E3006
    if (
      node.kind === SyntaxKind.PostfixUnaryExpression ||
      (node.kind === SyntaxKind.PrefixUnaryExpression &&
        ((node as ts.PrefixUnaryExpression).operator === SyntaxKind.PlusPlusToken ||
          (node as ts.PrefixUnaryExpression).operator === SyntaxKind.MinusMinusToken))
    ) {
      const opTarget = unwrapParens((node as ts.PrefixUnaryExpression | ts.PostfixUnaryExpression).operand);
      if (
        opTarget.kind === SyntaxKind.PropertyAccessExpression ||
        opTarget.kind === SyntaxKind.ElementAccessExpression
      ) {
        const mem = this.memberAccessOf(opTarget, true);
        const baseExpr = mem
          ? mem.base
          : opTarget.kind === SyntaxKind.PropertyAccessExpression
            ? (opTarget as ts.PropertyAccessExpression).expression
            : (opTarget as ts.ElementAccessExpression).expression;
        const basePlace = this.placeOf(baseExpr) ?? this.borrowRootOf(baseExpr);
        if (basePlace?.borrow === "ref") {
          this.emit(
            "E3006",
            opTarget,
            mem
              ? `Cannot mutate field '${mem.key}' through 'Ref' borrow '${basePlace.name}'`
              : `Cannot mutate through 'Ref' borrow '${basePlace.name}'`,
            { variable: basePlace.name, kind: "readonly-ref" },
          );
        }
      }
    }

    // Call / New expressions
    if (node.kind === SyntaxKind.CallExpression || node.kind === SyntaxKind.NewExpression) {
      this.walkCallOrNew(node as ts.CallExpression | ts.NewExpression, fnDepth, minCaptureDepth);
      return;
    }

    // Identifier reference: check closure capture of owned values (E3007) or borrows (E3004)
    if (node.kind === SyntaxKind.Identifier) {
      const id = node as ts.Identifier;
      if (!this.isDeclOrMemberName(id)) {
        const symId = this.symIdOf(id);
        const loc = symId !== undefined ? this.locals.get(symId) : undefined;
        if (loc && loc.fnDepth < minCaptureDepth) {
          const capKey = `${fnDepth}:${loc.symId}`;
          if (!this.reportedCapture.has(capKey)) {
            if (loc.borrow !== undefined) {
              this.reportedCapture.add(capKey);
              this.emit(
                "E3004",
                id,
                `Borrow '${loc.name}' cannot be captured by a closure`,
                { variable: loc.name, kind: "closure-capture" },
              );
            } else if (loc.owned) {
              this.reportedCapture.add(capKey);
              this.emit(
                "E3007",
                id,
                `Owned value '${loc.name}' cannot be captured by a closure`,
                { variable: loc.name, kind: "closure-capture" },
              );
            }
          }
        }
      }
      return;
    }

    node.forEachChild((c) => this.walkNode(c, fnDepth, minCaptureDepth));
  }

  private checkObjectBindingPattern(
    obp: ts.ObjectBindingPattern,
    containerTy: Type | undefined,
    borrowMode: "ref" | "mut" | undefined,
    borrowVarName: string | undefined,
  ): void {
    const isOwnedStruct = containerTy !== undefined && isOwnedStructTsType(this.ctx, containerTy);
    for (const el of obp.elements) {
      if ((el as Node).kind !== SyntaxKind.BindingElement) continue;
      const be = el as ts.BindingElement;
      const fieldName = be.propertyName
        ? (this.propKeyOf(be.propertyName) ?? "<field>")
        : be.name?.kind === SyntaxKind.Identifier
          ? (be.name as ts.Identifier).text
          : "<field>";
      const elTy =
        (be.name ? this.ctx.host.getTypeAtLocation(be.name) : undefined) ??
        (containerTy && fieldName !== "<field>"
          ? (() => {
              const p = this.ctx.host.getPropertyOfType(containerTy, fieldName);
              return p ? this.ctx.host.getDeclaredSymbolType(p) : undefined;
            })()
          : undefined);
      if (isOwnedStruct && elTy && isManagedOwnedType(this.ctx, elTy)) {
        if (borrowMode !== undefined) {
          this.emit(
            "E3004",
            be,
            `Cannot extract owned field '${fieldName}' out of a '${borrowMode === "ref" ? "Ref" : "Mut"}' borrow`,
            { ...(borrowVarName ? { variable: borrowVarName } : {}), field: fieldName, kind: "move-out-of-borrow" },
          );
        } else {
          this.emit(
            "E3003",
            be,
            `Cannot partially move owned field '${fieldName}' out of OwnedStruct; borrow with 'Ref<T>'/'Mut<T>' or move the whole struct`,
            { field: fieldName },
          );
        }
        continue;
      }
      if (be.name?.kind === SyntaxKind.ObjectBindingPattern) {
        this.checkObjectBindingPattern(
          be.name as ts.ObjectBindingPattern,
          elTy,
          borrowMode,
          borrowVarName,
        );
      } else if (be.name?.kind === SyntaxKind.ArrayBindingPattern) {
        this.checkNestedBindingPatterns(be.name);
      }
    }
  }

  private checkNestedBindingPatterns(pat: ts.ArrayBindingPattern): void {
    for (const el of pat.elements) {
      if ((el as Node).kind !== SyntaxKind.BindingElement) continue;
      const be = el as ts.BindingElement;
      if (be.name?.kind === SyntaxKind.ObjectBindingPattern) {
        this.checkObjectBindingPattern(
          be.name as ts.ObjectBindingPattern,
          this.ctx.host.getTypeAtLocation(be.name),
          undefined,
          undefined,
        );
      } else if (be.name?.kind === SyntaxKind.ArrayBindingPattern) {
        this.checkNestedBindingPatterns(be.name);
      }
    }
  }

  private walkDestructAssignLhs(
    lhs: Node,
    containerTy: Type | undefined,
    borrowMode: "ref" | "mut" | undefined,
    borrowVarName: string | undefined,
    fnDepth: number,
    minCaptureDepth: number,
  ): void {
    const inner = unwrapParens(lhs);
    if (
      inner.kind === SyntaxKind.BinaryExpression &&
      (inner as ts.BinaryExpression).operatorToken.kind === SyntaxKind.EqualsToken
    ) {
      const b = inner as ts.BinaryExpression;
      this.walkDestructAssignLhs(b.left, containerTy, borrowMode, borrowVarName, fnDepth, minCaptureDepth);
      this.checkNoBorrowEscapeValue(b.right);
      this.walkNode(b.right, fnDepth, minCaptureDepth);
      return;
    }
    if (inner.kind === SyntaxKind.ObjectLiteralExpression) {
      const isOwnedStruct = containerTy !== undefined && isOwnedStructTsType(this.ctx, containerTy);
      for (const prop of (inner as ts.ObjectLiteralExpression).properties) {
        if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
          const sp = prop as ts.ShorthandPropertyAssignment;
          if (sp.name.kind !== SyntaxKind.Identifier) continue;
          const fieldName = (sp.name as ts.Identifier).text;
          const propSym = containerTy ? this.ctx.host.getPropertyOfType(containerTy, fieldName) : undefined;
          const propTy = propSym ? this.ctx.host.getDeclaredSymbolType(propSym) : undefined;
          if (isOwnedStruct && propTy && isManagedOwnedType(this.ctx, propTy)) {
            if (borrowMode !== undefined) {
              this.emit(
                "E3004",
                sp,
                `Cannot extract owned field '${fieldName}' out of a '${borrowMode === "ref" ? "Ref" : "Mut"}' borrow`,
                { ...(borrowVarName ? { variable: borrowVarName } : {}), field: fieldName, kind: "move-out-of-borrow" },
              );
            } else {
              this.emit(
                "E3003",
                sp,
                `Cannot partially move owned field '${fieldName}' out of OwnedStruct; borrow with 'Ref<T>'/'Mut<T>' or move the whole struct`,
                { field: fieldName },
              );
            }
          }
          const place = this.placeOf(sp.name);
          if (place?.borrow !== undefined) {
            this.emit("E3004", sp.name, `Borrow parameter '${place.name}' cannot be reassigned`, {
              variable: place.name,
              kind: "reassign-borrow",
            });
          }
          this.walkNode(sp.name, fnDepth, minCaptureDepth);
        } else if (prop.kind === SyntaxKind.PropertyAssignment) {
          const pa = prop as ts.PropertyAssignment;
          if (pa.name.kind === SyntaxKind.ComputedPropertyName) {
            this.walkNode((pa.name as ts.ComputedPropertyName).expression, fnDepth, minCaptureDepth);
          }
          const fieldName = this.propKeyOf(pa.name);
          const propSym =
            containerTy && fieldName ? this.ctx.host.getPropertyOfType(containerTy, fieldName) : undefined;
          const propTy = propSym ? this.ctx.host.getDeclaredSymbolType(propSym) : undefined;
          if (isOwnedStruct && fieldName && propTy && isManagedOwnedType(this.ctx, propTy)) {
            if (borrowMode !== undefined) {
              this.emit(
                "E3004",
                pa,
                `Cannot extract owned field '${fieldName}' out of a '${borrowMode === "ref" ? "Ref" : "Mut"}' borrow`,
                { ...(borrowVarName ? { variable: borrowVarName } : {}), field: fieldName, kind: "move-out-of-borrow" },
              );
            } else {
              this.emit(
                "E3003",
                pa,
                `Cannot partially move owned field '${fieldName}' out of OwnedStruct; borrow with 'Ref<T>'/'Mut<T>' or move the whole struct`,
                { field: fieldName },
              );
            }
          } else {
            this.walkDestructAssignLhs(
              pa.initializer,
              propTy,
              borrowMode,
              borrowVarName,
              fnDepth,
              minCaptureDepth,
            );
          }
        } else if (prop.kind === SyntaxKind.SpreadAssignment) {
          this.walkDestructAssignLhs(
            (prop as ts.SpreadAssignment).expression,
            undefined,
            undefined,
            undefined,
            fnDepth,
            minCaptureDepth,
          );
        }
      }
      return;
    }
    if (inner.kind === SyntaxKind.ArrayLiteralExpression) {
      for (const el of (inner as ts.ArrayLiteralExpression).elements) {
        if (el.kind === SyntaxKind.OmittedExpression) continue;
        const target = el.kind === SyntaxKind.SpreadElement ? (el as ts.SpreadElement).expression : el;
        this.walkDestructAssignLhs(target, undefined, undefined, undefined, fnDepth, minCaptureDepth);
      }
      return;
    }
    if (inner.kind === SyntaxKind.Identifier) {
      const place = this.placeOf(inner);
      if (place?.borrow !== undefined) {
        this.emit("E3004", inner, `Borrow parameter '${place.name}' cannot be reassigned`, {
          variable: place.name,
          kind: "reassign-borrow",
        });
      }
    } else if (
      (inner.kind === SyntaxKind.PropertyAccessExpression || inner.kind === SyntaxKind.ElementAccessExpression) &&
      containerTy &&
      isManagedOwnedType(this.ctx, containerTy)
    ) {
      const baseExpr =
        inner.kind === SyntaxKind.PropertyAccessExpression
          ? (inner as ts.PropertyAccessExpression).expression
          : (inner as ts.ElementAccessExpression).expression;
      const baseTy = this.ctx.host.getTypeAtLocation(unwrapParens(baseExpr));
      const baseIsOwnedStruct = baseTy !== undefined && isDirectOwnedTsType(this.ctx, baseTy);
      if (!baseIsOwnedStruct) {
        this.emit(
          "E3007",
          inner,
          "Owned native value cannot be stored in a managed object property",
          { kind: "managed-container" },
        );
      }
    }
    this.walkNode(inner, fnDepth, minCaptureDepth);
  }

  private checkNoBorrowEscapeValue(expr: Node): void {
    const inner = unwrapParens(expr);
    const sc = this.sliceCallInfo(inner);
    if (sc) {
      this.emit(
        "E3004",
        sc.nameNode,
        `'${sc.method}' produces a borrowed 'Slice' and can only be used as a borrowed argument or method receiver`,
        { kind: "borrow-temp-position" },
      );
      return;
    }
    if (inner.kind === SyntaxKind.Identifier) {
      const place = this.placeOf(inner);
      if (place?.borrow !== undefined) {
        this.emit(
          "E3004",
          inner,
          `Borrow '${place.name}' cannot be stored, returned, or passed by value`,
          { variable: place.name, kind: "borrow-escape" },
        );
      }
      return;
    }
    if (
      inner.kind === SyntaxKind.PropertyAccessExpression ||
      inner.kind === SyntaxKind.ElementAccessExpression
    ) {
      const mem = this.memberAccessOf(inner, true);
      const baseExpr = mem
        ? mem.base
        : inner.kind === SyntaxKind.PropertyAccessExpression
          ? (inner as ts.PropertyAccessExpression).expression
          : (inner as ts.ElementAccessExpression).expression;
      const fieldName = mem?.key;
      const basePlace = this.placeOf(baseExpr) ?? this.borrowRootOf(baseExpr);
      if (basePlace?.borrow !== undefined && this.exprIsOwned(inner)) {
        this.emit(
          "E3004",
          inner,
          fieldName !== undefined
            ? `Cannot extract owned field '${fieldName}' out of a '${basePlace.borrow === "ref" ? "Ref" : "Mut"}' borrow`
            : `Cannot extract owned field out of a '${basePlace.borrow === "ref" ? "Ref" : "Mut"}' borrow`,
          {
            variable: basePlace.name,
            ...(fieldName !== undefined ? { field: fieldName } : {}),
            kind: "move-out-of-borrow",
          },
        );
      } else if (this.exprIsOwned(inner)) {
        const baseTy = this.ctx.host.getTypeAtLocation(unwrapParens(baseExpr));
        if (baseTy && isOwnedStructTsType(this.ctx, baseTy)) {
          this.emit(
            "E3003",
            inner,
            fieldName !== undefined
              ? `Cannot partially move owned field '${fieldName}' out of OwnedStruct; borrow with 'Ref<T>'/'Mut<T>' or move the whole struct`
              : "Cannot partially move owned field out of OwnedStruct; borrow with 'Ref<T>'/'Mut<T>' or move the whole struct",
            fieldName !== undefined ? { field: fieldName } : undefined,
          );
        }
      }
      return;
    }
    if (inner.kind === SyntaxKind.ConditionalExpression) {
      const ce = inner as ts.ConditionalExpression;
      this.checkNoBorrowEscapeValue(ce.whenTrue);
      this.checkNoBorrowEscapeValue(ce.whenFalse);
      return;
    }
    if (inner.kind === SyntaxKind.BinaryExpression) {
      const bin = inner as ts.BinaryExpression;
      const op = bin.operatorToken.kind;
      if (op === SyntaxKind.EqualsToken) {
        this.checkNoBorrowEscapeValue(bin.left);
        return;
      }
      if (
        op === SyntaxKind.QuestionQuestionToken ||
        op === SyntaxKind.AmpersandAmpersandToken ||
        op === SyntaxKind.BarBarToken
      ) {
        this.checkNoBorrowEscapeValue(bin.left);
        this.checkNoBorrowEscapeValue(bin.right);
      }
    }
  }

  private walkCallOrNew(
    node: ts.CallExpression | ts.NewExpression,
    fnDepth: number,
    minCaptureDepth: number,
  ): void {
    const args = node.arguments ?? [];
    const callee = unwrapParens(node.expression);

    // 1. Standalone `v.borrowSlice(...)` or `arena.view(...)` outside borrowed-arg / receiver position -> E3004
    if (node.kind === SyntaxKind.CallExpression) {
      const sc = this.sliceCallInfo(node);
      if (sc) {
        const parent = this.nonParenParent(node);
        const isReceiver =
          (parent?.kind === SyntaxKind.PropertyAccessExpression &&
            unwrapParens((parent as ts.PropertyAccessExpression).expression) === node) ||
          (parent?.kind === SyntaxKind.ElementAccessExpression &&
            unwrapParens((parent as ts.ElementAccessExpression).expression) === node);
        if (!isReceiver) {
          this.emit(
            "E3004",
            sc.nameNode,
            `'${sc.method}' produces a borrowed 'Slice' and can only be used as a borrowed argument or method receiver`,
            { kind: "borrow-temp-position" },
          );
        }
        this.walkNode(sc.recvExpr, fnDepth, minCaptureDepth);
        if (unwrapParens(sc.call.expression).kind === SyntaxKind.ElementAccessExpression) {
          this.walkNode(sc.nameNode, fnDepth, minCaptureDepth);
        }
        for (const a of args) this.walkNode(a, fnDepth, minCaptureDepth);
        return;
      }
    }

    // 2. Call to a strict/rt function: check E3004 / E3005 / E3006 / E3008 + T013!
    if (node.kind === SyntaxKind.CallExpression) {
      const strictTarget = this.resolveStrictCallee(node);
      if (strictTarget) {
        this.walkNode(callee, fnDepth, minCaptureDepth);
        const resolvedCall = this.ctx.managedCallTargets.get(node);
        const paramList = resolvedCall?.concreteParams ?? strictTarget.sig.params;
        const uses: ManagedCallUse[] = [];
        const reportedE3005 = new Set<Node>();
        for (let i = 0; i < args.length; i++) {
          const arg = args[i]!;
          const pTy: StrictType | undefined = paramList[i]?.type;
          const bMode: "ref" | "mut" | undefined =
            pTy?.k === "ref" ? "ref" : pTy?.k === "mut" ? "mut" : undefined;
          if (bMode) {
            const inner = unwrapParens(arg);
            const place = this.placeOf(inner);
            if (!place) {
              this.emit(
                "E3008",
                inner,
                "A borrowed argument to a strict/rt function must be a variable, field path, or 'v.borrowSlice(start, end)'",
                { kind: "invalid-borrow-place" },
              );
              this.walkNode(arg, fnDepth, minCaptureDepth);
            } else {
              if (bMode === "mut" && place.borrow === "ref") {
                this.emit(
                  "E3006",
                  inner,
                  `'${place.name}' is borrowed as 'Ref' and cannot be passed as 'Mut'`,
                  { variable: place.name, kind: "readonly-ref" },
                );
              }
              if (bMode === "mut") {
                this.checkMutOwnedStructInvariance(node, i, inner);
              }
              uses.push({
                symId: place.symId,
                name: place.name,
                mode: bMode,
                node: inner,
                path: place.path,
                slice: place.slice,
                argIndex: i,
                ...(place.sliceAnchor ? { sliceAnchor: place.sliceAnchor } : {}),
              });
              // Walk inner subexpressions without falsely flagging borrowSlice/view as escaping!
              const sc = this.sliceCallInfo(inner);
              if (sc) {
                this.walkNode(sc.recvExpr, fnDepth, minCaptureDepth);
                if (unwrapParens(sc.call.expression).kind === SyntaxKind.ElementAccessExpression) {
                  this.walkNode(sc.nameNode, fnDepth, minCaptureDepth);
                }
                for (const sa of sc.call.arguments) this.walkNode(sa, fnDepth, minCaptureDepth);
              } else {
                this.walkNode(arg, fnDepth, minCaptureDepth);
              }
            }
          } else {
            this.checkNoBorrowEscapeValue(arg);
            const inner = unwrapParens(arg);
            const place = this.placeOf(inner);
            if (
              place &&
              place.path.length === 0 &&
              !place.slice &&
              (this.exprIsOwned(inner) || (pTy !== undefined && isOwnedStrictType(pTy)))
            ) {
              uses.push({
                symId: place.symId,
                name: place.name,
                mode: "move",
                node: inner,
                path: [],
                slice: false,
                argIndex: i,
              });
            }
            this.walkNode(arg, fnDepth, minCaptureDepth);
          }
        }

        // E3005 conflict check among arguments
        for (let j = 0; j < uses.length; j++) {
          const u = uses[j]!;
          const conflict = uses
            .slice(0, j)
            .find(
              (w) =>
                w.symId === u.symId &&
                (w.mode !== "ref" || u.mode !== "ref") &&
                !(w.slice && u.slice) &&
                pathsOverlap(w.path, u.path),
            );
          if (conflict && !reportedE3005.has(u.node)) {
            reportedE3005.add(u.node);
            const conflictPos = rangeOfOffsets(
              this.ctx.sf,
              conflict.node.getStart(this.ctx.sf),
              conflict.node.getEnd(),
            ).start;
            this.emit(
              "E3005",
              u.node,
              `'${u.name}' is borrowed/used mutably in another argument of this call`,
              { variable: u.name, conflictAt: conflictPos },
            );
          }
        }

        // T013 slice overlap groups at managed -> strict/rt boundary
        this.recordManagedSliceGroups(node, uses);
        return;
      }
    }

    // 3. Container mutator call on managed Array/Map/Set (`arr.push(v)`, `map.set(k, v)`, `set.add(v)`) -> E3007
    //    AND mutating method on a `Ref<...>` borrow in managed -> E3006.
    const calleeMem = this.memberKeysOf(callee, true);
    if (calleeMem) {
      const recv = unwrapParens(calleeMem.base);
      const recvPlace = this.placeOf(recv) ?? this.borrowRootOf(recv);
      const mutMethod = calleeMem.keys.find((k) => REF_MUTATING_METHODS.has(k));
      if (recvPlace?.borrow === "ref" && mutMethod !== undefined) {
        this.emit(
          "E3006",
          calleeMem.keyNode,
          `Cannot call mutating method '.${mutMethod}' through 'Ref' borrow '${recvPlace.name}'`,
          { variable: recvPlace.name, kind: "readonly-ref" },
        );
      }
      const recvTy = this.ctx.host.getTypeAtLocation(recv);
      const isManagedContainerMut =
        recvTy !== undefined &&
        isManagedCollectionTsType(this.ctx, recvTy) &&
        calleeMem.keys.some((k) => MANAGED_CONTAINER_MUTATORS.has(k));
      if (isManagedContainerMut) {
        for (const a of args) {
          if (this.exprIsOwned(a)) {
            this.emit(
              "E3007",
              a,
              "Owned native value cannot be stored in a managed container",
              { kind: "managed-container" },
            );
          }
        }
      }
    }

    // 4. `new Map(...)` / `new Set(...)` / `new Array(...)` with owned values or type args -> E3007
    if (node.kind === SyntaxKind.NewExpression) {
      const resTy = this.ctx.host.getTypeAtLocation(node);
      if (resTy && isManagedCollectionTsType(this.ctx, resTy)) {
        for (const ta of node.typeArguments ?? []) {
          if (isOwnedTypeNode(this.ctx, ta)) {
            this.emit(
              "E3007",
              ta,
              "Managed container cannot be instantiated with an owned native type",
              { kind: "managed-container" },
            );
          }
        }
        for (const a of args) {
          if (this.exprIsOwned(a)) {
            this.emit(
              "E3007",
              a,
              "Owned native value cannot be stored in a managed container",
              { kind: "managed-container" },
            );
          }
        }
      }
    }

    // 5. Generic managed call passing Ref/Mut borrow by value (when callee is NOT a strict/rt function):
    //    Enforce E3004 / E3005 / E3006 / E3008 when the managed callee takes Ref/Mut parameters.
    const managedCalleeParamBorrows = this.getManagedCalleeParamBorrows(callee);
    this.walkNode(callee, fnDepth, minCaptureDepth);
    const uses: ManagedCallUse[] = [];
    const reportedE3005 = new Set<Node>();
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      const expectedBorrow = managedCalleeParamBorrows[i];
      if (!expectedBorrow) {
        this.checkNoBorrowEscapeValue(arg);
        const inner = unwrapParens(arg);
        const place = this.placeOf(inner);
        if (place && place.path.length === 0 && !place.slice && this.exprIsOwned(inner)) {
          uses.push({
            symId: place.symId,
            name: place.name,
            mode: "move",
            node: inner,
            path: [],
            slice: false,
            argIndex: i,
          });
        }
        this.walkNode(arg, fnDepth, minCaptureDepth);
      } else {
        const inner = unwrapParens(arg);
        const place = this.placeOf(inner);
        if (!place) {
          this.emit(
            "E3008",
            inner,
            "A borrowed argument must be a variable, field path, or 'v.borrowSlice(start, end)'",
            { kind: "invalid-borrow-place" },
          );
          this.walkNode(arg, fnDepth, minCaptureDepth);
        } else {
          if (expectedBorrow === "mut" && place.borrow === "ref") {
            this.emit(
              "E3006",
              inner,
              `'${place.name}' is borrowed as 'Ref' and cannot be passed as 'Mut'`,
              { variable: place.name, kind: "readonly-ref" },
            );
          }
          if (expectedBorrow === "mut") {
            this.checkMutOwnedStructInvariance(node, i, inner);
          }
          uses.push({
            symId: place.symId,
            name: place.name,
            mode: expectedBorrow,
            node: inner,
            path: place.path,
            slice: place.slice,
            argIndex: i,
            ...(place.sliceAnchor ? { sliceAnchor: place.sliceAnchor } : {}),
          });
          const sc = this.sliceCallInfo(inner);
          if (sc) {
            this.walkNode(sc.recvExpr, fnDepth, minCaptureDepth);
            if (unwrapParens(sc.call.expression).kind === SyntaxKind.ElementAccessExpression) {
              this.walkNode(sc.nameNode, fnDepth, minCaptureDepth);
            }
            for (const sa of sc.call.arguments) this.walkNode(sa, fnDepth, minCaptureDepth);
          } else {
            this.walkNode(arg, fnDepth, minCaptureDepth);
          }
        }
      }
    }
    if (managedCalleeParamBorrows.some(Boolean)) {
      for (let j = 0; j < uses.length; j++) {
        const u = uses[j]!;
        const conflict = uses
          .slice(0, j)
          .find(
            (w) =>
              w.symId === u.symId &&
              (w.mode !== "ref" || u.mode !== "ref") &&
              !(w.slice && u.slice) &&
              pathsOverlap(w.path, u.path),
          );
        if (conflict && !reportedE3005.has(u.node)) {
          reportedE3005.add(u.node);
          const conflictPos = rangeOfOffsets(
            this.ctx.sf,
            conflict.node.getStart(this.ctx.sf),
            conflict.node.getEnd(),
          ).start;
          this.emit(
            "E3005",
            u.node,
            `'${u.name}' is borrowed/used mutably in another argument of this call`,
            { variable: u.name, conflictAt: conflictPos },
          );
        }
      }
      if (node.kind === SyntaxKind.CallExpression) {
        this.recordManagedSliceGroups(node, uses);
      }
    }
  }

  private recordManagedSliceGroups(call: ts.CallExpression, uses: readonly ManagedCallUse[]): void {
    const byRootPath = new Map<string, ManagedCallUse[]>();
    for (const u of uses) {
      if (!u.slice || u.argIndex < 0) continue;
      const k = `${u.symId}:${u.path.join(".")}`;
      let list = byRootPath.get(k);
      if (!list) {
        list = [];
        byRootPath.set(k, list);
      }
      list.push(u);
    }
    const groups: SliceOverlapGroup[] = [];
    for (const list of byRootPath.values()) {
      if (list.length < 2) continue;
      const sorted = [...list].sort((a, b) => a.argIndex - b.argIndex);
      if (sorted.some((u) => u.mode === "mut")) {
        const entries: SliceOverlapArg[] = sorted.map((u) => ({
          argIndex: u.argIndex,
          mut: u.mode === "mut",
          anchorNode: u.sliceAnchor ?? u.node,
        }));
        groups.push(entries);
      }
    }
    if (groups.length > 0) {
      this.ctx.managedSliceGroups.set(call, groups);
    }
  }

  private extractParamBorrowsFromTypeNode(
    tn: ts.TypeNode | undefined,
    seen = new Set<number>(),
  ): readonly ("ref" | "mut" | undefined)[] | undefined {
    if (!tn) return undefined;
    let cur: ts.TypeNode = tn;
    while (cur.kind === SyntaxKind.ParenthesizedType) {
      cur = (cur as ts.ParenthesizedTypeNode).type;
    }
    if (cur.kind === SyntaxKind.FunctionType) {
      return (cur as ts.FunctionTypeNode).parameters.map((p) => borrowModeFromTypeNode(this.ctx, p.type));
    }
    if (cur.kind === SyntaxKind.UnionType) {
      const members = (cur as ts.UnionTypeNode).types.filter(
        (m) =>
          m.kind !== SyntaxKind.UndefinedKeyword &&
          m.kind !== SyntaxKind.NullKeyword &&
          !(m.kind === SyntaxKind.LiteralType && (m as ts.LiteralTypeNode).literal.kind === SyntaxKind.NullKeyword),
      );
      if (members.length === 1) {
        return this.extractParamBorrowsFromTypeNode(members[0], seen);
      }
      return undefined;
    }
    if (cur.kind === SyntaxKind.TypeReference) {
      const sym = this.ctx.resolveSymbol((cur as ts.TypeReferenceNode).typeName);
      if (!sym || seen.has(sym.id)) return undefined;
      seen.add(sym.id);
      for (const dHandle of sym.declarations) {
        const d = dHandle.resolve();
        if (d?.kind === SyntaxKind.TypeAliasDeclaration) {
          const hit = this.extractParamBorrowsFromTypeNode((d as ts.TypeAliasDeclaration).type, seen);
          if (hit) return hit;
        }
      }
    }
    return undefined;
  }

  private resolveManagedCalleeSymbol(callee: Node): TsSymbol | undefined {
    const inner = unwrapParens(callee);
    if (inner.kind === SyntaxKind.Identifier || inner.kind === SyntaxKind.PropertyAccessExpression) {
      return this.ctx.resolveSymbol(inner);
    }
    if (inner.kind === SyntaxKind.ElementAccessExpression) {
      const ea = inner as ts.ElementAccessExpression;
      const key = this.staticOrLiteralKeyOf(ea.argumentExpression);
      if (key !== undefined) {
        const recvTy = this.ctx.host.getTypeAtLocation(unwrapParens(ea.expression));
        const prop = recvTy ? this.ctx.host.getPropertyOfType(recvTy, key) : undefined;
        if (prop) return this.ctx.host.resolveAliased(prop);
      }
      return this.ctx.resolveSymbol(inner);
    }
    return undefined;
  }

  private extractReturnTypeNode(tn: ts.TypeNode | undefined, seen = new Set<number>()): ts.TypeNode | undefined {
    if (!tn) return undefined;
    let cur: ts.TypeNode = tn;
    while (cur.kind === SyntaxKind.ParenthesizedType) {
      cur = (cur as ts.ParenthesizedTypeNode).type;
    }
    if (cur.kind === SyntaxKind.FunctionType) {
      return (cur as ts.FunctionTypeNode).type;
    }
    if (cur.kind === SyntaxKind.UnionType) {
      const members = (cur as ts.UnionTypeNode).types.filter(
        (m) =>
          m.kind !== SyntaxKind.UndefinedKeyword &&
          m.kind !== SyntaxKind.NullKeyword &&
          !(m.kind === SyntaxKind.LiteralType && (m as ts.LiteralTypeNode).literal.kind === SyntaxKind.NullKeyword),
      );
      return members.length === 1 ? this.extractReturnTypeNode(members[0], seen) : undefined;
    }
    if (cur.kind === SyntaxKind.TypeReference) {
      const sym = this.ctx.resolveSymbol((cur as ts.TypeReferenceNode).typeName);
      if (!sym || seen.has(sym.id)) return undefined;
      seen.add(sym.id);
      for (const dHandle of sym.declarations) {
        const d = dHandle.resolve();
        if (d?.kind === SyntaxKind.TypeAliasDeclaration) {
          const hit = this.extractReturnTypeNode((d as ts.TypeAliasDeclaration).type, seen);
          if (hit) return hit;
        }
      }
    }
    return undefined;
  }

  private getManagedCalleeParamBorrows(
    callee: Node,
    seenSyms = new Set<number>(),
  ): readonly ("ref" | "mut" | undefined)[] {
    const inner = unwrapParens(callee);
    if (inner.kind === SyntaxKind.ArrowFunction || inner.kind === SyntaxKind.FunctionExpression) {
      return (inner as ts.ArrowFunction | ts.FunctionExpression).parameters.map((p) =>
        borrowModeFromTypeNode(this.ctx, p.type),
      );
    }
    if (inner.kind === SyntaxKind.CallExpression) {
      const callCallee = unwrapParens((inner as ts.CallExpression).expression);
      if (callCallee.kind === SyntaxKind.ArrowFunction || callCallee.kind === SyntaxKind.FunctionExpression) {
        return this.extractParamBorrowsFromTypeNode((callCallee as ts.SignatureDeclaration).type) ?? [];
      }
      const sym = this.resolveManagedCalleeSymbol(callCallee);
      if (!sym || seenSyms.has(sym.id)) return [];
      seenSyms.add(sym.id);
      for (const dHandle of sym.declarations) {
        const d = dHandle.resolve();
        if (!d) continue;
        if (
          d.kind === SyntaxKind.FunctionDeclaration ||
          d.kind === SyntaxKind.MethodDeclaration ||
          d.kind === SyntaxKind.MethodSignature
        ) {
          const hit = this.extractParamBorrowsFromTypeNode((d as ts.SignatureDeclaration).type);
          if (hit) return hit;
        } else if (
          d.kind === SyntaxKind.VariableDeclaration ||
          d.kind === SyntaxKind.PropertyDeclaration ||
          d.kind === SyntaxKind.Parameter ||
          d.kind === SyntaxKind.PropertySignature
        ) {
          const retTn = this.extractReturnTypeNode(
            (d as ts.VariableDeclaration | ts.PropertyDeclaration | ts.ParameterDeclaration | ts.PropertySignatureDeclaration).type,
          );
          const hit = this.extractParamBorrowsFromTypeNode(retTn);
          if (hit) return hit;
        }
      }
      return [];
    }
    const sym = this.resolveManagedCalleeSymbol(inner);
    if (!sym || seenSyms.has(sym.id)) return [];
    seenSyms.add(sym.id);
    for (const dHandle of sym.declarations) {
      const d = dHandle.resolve();
      if (!d) continue;
      if (
        d.kind === SyntaxKind.FunctionDeclaration ||
        d.kind === SyntaxKind.MethodDeclaration ||
        d.kind === SyntaxKind.MethodSignature
      ) {
        return (d as ts.SignatureDeclaration).parameters.map((p: ts.ParameterDeclaration) =>
          borrowModeFromTypeNode(this.ctx, p.type),
        );
      }
      if (d.kind === SyntaxKind.VariableDeclaration || d.kind === SyntaxKind.PropertyDeclaration) {
        const decl = d as ts.VariableDeclaration | ts.PropertyDeclaration;
        const fromType = this.extractParamBorrowsFromTypeNode(decl.type);
        if (fromType) return fromType;
        if (decl.initializer) {
          const fromInit = this.getManagedCalleeParamBorrows(decl.initializer, seenSyms);
          if (fromInit.length > 0) return fromInit;
        }
      }
      if (d.kind === SyntaxKind.Parameter || d.kind === SyntaxKind.PropertySignature) {
        const fromType = this.extractParamBorrowsFromTypeNode(
          (d as ts.ParameterDeclaration | ts.PropertySignatureDeclaration).type,
        );
        if (fromType) return fromType;
      }
      if (d.kind === SyntaxKind.PropertyAssignment) {
        const fromInit = this.getManagedCalleeParamBorrows(
          (d as ts.PropertyAssignment).initializer,
          seenSyms,
        );
        if (fromInit.length > 0) return fromInit;
      }
    }
    return [];
  }

  private nonParenParent(node: Node): Node | undefined {
    let cur: Node = node;
    while (cur.parent?.kind === SyntaxKind.ParenthesizedExpression) cur = cur.parent;
    return cur.parent;
  }

  private isDeclOrMemberName(id: ts.Identifier): boolean {
    const p = id.parent;
    if (!p) return false;
    if (p.kind === SyntaxKind.PropertyAccessExpression && (p as ts.PropertyAccessExpression).name === id) return true;
    if (p.kind === SyntaxKind.PropertyAssignment && (p as ts.PropertyAssignment).name === id) return true;
    if (
      p.kind === SyntaxKind.BindingElement &&
      ((p as ts.BindingElement).name === id || (p as ts.BindingElement).propertyName === id)
    ) {
      return true;
    }
    if (p.kind === SyntaxKind.VariableDeclaration && (p as ts.VariableDeclaration).name === id) return true;
    if (p.kind === SyntaxKind.Parameter && (p as ts.ParameterDeclaration).name === id) return true;
    if (p.kind === SyntaxKind.FunctionDeclaration && (p as ts.FunctionDeclaration).name === id) return true;
    if (p.kind === SyntaxKind.MethodDeclaration && (p as ts.MethodDeclaration).name === id) return true;
    if (p.kind === SyntaxKind.PropertyDeclaration && (p as ts.PropertyDeclaration).name === id) return true;
    if (p.kind === SyntaxKind.ClassDeclaration && (p as ts.ClassDeclaration).name === id) return true;
    if (p.kind === SyntaxKind.LabeledStatement && (p as ts.LabeledStatement).label === id) return true;
    if (
      (p.kind === SyntaxKind.BreakStatement || p.kind === SyntaxKind.ContinueStatement) &&
      (p as ts.BreakStatement | ts.ContinueStatement).label === id
    ) {
      return true;
    }
    return false;
  }
}

/** Runs Task 2A-2 managed-layer local boundary checks (E3007 + strict/rt call-site E3004/E3005/E3006/E3008 + T013). */
export function runManagedOwnershipChecks(
  ctx: StrictCheckContext,
  strictTopFns: readonly ts.FunctionDeclaration[],
): void {
  new ManagedOwnershipChecker(ctx, strictTopFns).run();
}
