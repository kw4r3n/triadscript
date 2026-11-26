// Stage 2A-2: Managed-layer local boundary ownership & borrowing checks.
// Enforces E3007 (no storing owned values in managed containers or capturing in closures)
// and local E3004/E3005/E3006/E3008 + T013 slice overlap checks at strict/rt call sites and Ref/Mut uses.
// Managed use-after-move / use-after-dispose is intentionally left to runtime T008 traps.
import {
  TYPE_ONLY_NODE_KINDS,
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

function getCoreAliasName(ctx: StrictCheckContext, tn: ts.TypeNode | undefined): string | undefined {
  if (!tn) return undefined;
  let cur: ts.TypeNode = tn;
  while (cur.kind === SyntaxKind.ParenthesizedType) {
    cur = (cur as ts.ParenthesizedTypeNode).type;
  }
  if (cur.kind !== SyntaxKind.TypeReference) return undefined;
  const tr = cur as ts.TypeReferenceNode;
  const sym = ctx.resolveSymbol(tr.typeName);
  if (!sym || !ctx.isTopLevelCoreExport(sym)) return undefined;
  return sym.name;
}

function borrowModeFromTypeNode(ctx: StrictCheckContext, tn: ts.TypeNode | undefined): "ref" | "mut" | undefined {
  const name = getCoreAliasName(ctx, tn);
  if (name === "Ref") return "ref";
  if (name === "Mut") return "mut";
  return undefined;
}

function isDirectOwnedTsType(ctx: StrictCheckContext, type: Type): boolean {
  const ownerSym = type.isTypeReference()
    ? (type.getTarget().getSymbol() ?? type.getSymbol())
    : type.getSymbol();
  if (ownerSym && DIRECT_OWNED_CORE_NAMES.has(ownerSym.name) && ctx.isTopLevelCoreExport(ownerSym)) {
    return true;
  }
  const aliasSym = type.getAliasSymbol();
  if (aliasSym && aliasSym.name === "OwnedStruct" && ctx.isTopLevelCoreExport(aliasSym)) {
    return true;
  }
  if ((type.flags & TypeFlags.Object) !== 0) {
    const marker = ctx.host.getPropertyOfType(type, "__triadOwnedStruct");
    if (marker && marker.declarations.some((d) => ctx.host.isTriadCorePath(d.path))) {
      return true;
    }
  }
  return false;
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
  private readonly strictTopSet: ReadonlySet<Node>;
  private readonly locals = new Map<number, ManagedLocal>();
  private readonly reportedCapture = new Set<string>();

  constructor(ctx: StrictCheckContext, strictTopFns: readonly ts.FunctionDeclaration[]) {
    this.ctx = ctx;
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
  ): { readonly call: ts.CallExpression; readonly pa: ts.PropertyAccessExpression; readonly method: "borrowSlice" | "view" } | undefined {
    const inner = unwrapParens(node);
    if (inner.kind !== SyntaxKind.CallExpression) return undefined;
    const call = inner as ts.CallExpression;
    const callee = unwrapParens(call.expression);
    if (callee.kind !== SyntaxKind.PropertyAccessExpression) return undefined;
    const pa = callee as ts.PropertyAccessExpression;
    if (pa.name.text !== "borrowSlice" && pa.name.text !== "view") return undefined;
    const recvTy = this.ctx.host.getTypeAtLocation(unwrapParens(pa.expression));
    if (!recvTy) return undefined;
    const ownerSym = recvTy.isTypeReference()
      ? (recvTy.getTarget().getSymbol() ?? recvTy.getSymbol())
      : recvTy.getSymbol();
    if (!ownerSym || !this.ctx.isTopLevelCoreExport(ownerSym)) return undefined;
    if (pa.name.text === "borrowSlice" && (ownerSym.name === "Vec" || ownerSym.name === "Slice")) {
      return { call, pa, method: "borrowSlice" };
    }
    if (pa.name.text === "view" && ownerSym.name === "Arena") {
      return { call, pa, method: "view" };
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
    if (inner.kind === SyntaxKind.PropertyAccessExpression && !(inner as ts.PropertyAccessExpression).questionDotToken) {
      const pa = inner as ts.PropertyAccessExpression;
      const base = this.placeOf(pa.expression, sliceAnchor);
      return base ? { ...base, path: [...base.path, pa.name.text] } : undefined;
    }
    const sc = this.sliceCallInfo(inner);
    if (sc) {
      const anchor = sliceAnchor ?? sc.pa.name;
      const base = this.placeOf(sc.pa.expression, anchor);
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
      if (fn.body) this.walkNode(fn.body, nextDepth, nextMinDepth);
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
        this.checkNoBorrowEscapeValue(vd.initializer);
        if (fnDepth === 0 && this.exprIsOwned(vd.initializer)) {
          this.emit(
            "E3007",
            vd,
            "Owned native value cannot be stored in a module top-level binding",
            { kind: "managed-container" },
          );
        }
        this.walkNode(vd.initializer, fnDepth, minCaptureDepth);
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

    // Binary expressions (assignments to Ref/Mut, managed containers/objects, and Ref field mutations)
    if (node.kind === SyntaxKind.BinaryExpression) {
      const bin = node as ts.BinaryExpression;
      const op = bin.operatorToken.kind;
      if (op >= SyntaxKind.FirstAssignment && op <= SyntaxKind.LastAssignment) {
        const lhs = unwrapParens(bin.left);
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
          const basePlace = this.placeOf(pa.expression);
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
          if (this.exprIsOwned(bin.right)) {
            this.emit(
              "E3007",
              bin.right,
              "Owned native value cannot be stored in a managed container",
              { kind: "managed-container" },
            );
          }
          this.checkNoBorrowEscapeValue(bin.right);
        }
        this.walkNode(bin.left, fnDepth, minCaptureDepth);
        this.walkNode(bin.right, fnDepth, minCaptureDepth);
        return;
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

  private checkNoBorrowEscapeValue(expr: Node): void {
    const inner = unwrapParens(expr);
    const sc = this.sliceCallInfo(inner);
    if (sc) {
      this.emit(
        "E3004",
        sc.pa.name,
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
    if (inner.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = inner as ts.PropertyAccessExpression;
      const basePlace = this.placeOf(pa.expression);
      if (basePlace?.borrow !== undefined && this.exprIsOwned(pa)) {
        this.emit(
          "E3004",
          pa,
          `Cannot extract owned field '${pa.name.text}' out of a '${basePlace.borrow === "ref" ? "Ref" : "Mut"}' borrow`,
          { variable: basePlace.name, field: pa.name.text, kind: "move-out-of-borrow" },
        );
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
          parent?.kind === SyntaxKind.PropertyAccessExpression &&
          unwrapParens((parent as ts.PropertyAccessExpression).expression) === node;
        if (!isReceiver) {
          this.emit(
            "E3004",
            sc.pa.name,
            `'${sc.method}' produces a borrowed 'Slice' and can only be used as a borrowed argument or method receiver`,
            { kind: "borrow-temp-position" },
          );
        }
        this.walkNode(sc.pa.expression, fnDepth, minCaptureDepth);
        for (const a of args) this.walkNode(a, fnDepth, minCaptureDepth);
        return;
      }
    }

    // 2. Call to a strict/rt function: check E3004 / E3005 / E3006 / E3008 + T013!
    if (node.kind === SyntaxKind.CallExpression) {
      const strictTarget = this.resolveStrictCallee(node);
      if (strictTarget) {
        this.walkNode(callee, fnDepth, minCaptureDepth);
        const uses: ManagedCallUse[] = [];
        const reportedE3005 = new Set<Node>();
        for (let i = 0; i < args.length; i++) {
          const arg = args[i]!;
          const pTy: StrictType | undefined = strictTarget.sig.params[i]?.type;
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
                this.walkNode(sc.pa.expression, fnDepth, minCaptureDepth);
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
          this.ctx.managedSliceGroups.set(node, groups);
        }
        return;
      }
    }

    // 3. Container mutator call on managed Array/Map/Set (`arr.push(v)`, `map.set(k, v)`, `set.add(v)`) -> E3007
    //    AND mutating method on a `Ref<...>` borrow in managed -> E3006.
    if (callee.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = callee as ts.PropertyAccessExpression;
      const recv = unwrapParens(pa.expression);
      const recvPlace = this.placeOf(recv);
      if (recvPlace?.borrow === "ref" && REF_MUTATING_METHODS.has(pa.name.text)) {
        this.emit(
          "E3006",
          pa.name,
          `Cannot call mutating method '.${pa.name.text}' through 'Ref' borrow '${recvPlace.name}'`,
          { variable: recvPlace.name, kind: "readonly-ref" },
        );
      }
      const recvTy = this.ctx.host.getTypeAtLocation(recv);
      const isManagedContainerMut =
        recvTy !== undefined &&
        isManagedCollectionTsType(this.ctx, recvTy) &&
        MANAGED_CONTAINER_MUTATORS.has(pa.name.text);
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
            this.walkNode(sc.pa.expression, fnDepth, minCaptureDepth);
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
    }
  }

  private getManagedCalleeParamBorrows(callee: Node): readonly ("ref" | "mut" | undefined)[] {
    if (callee.kind !== SyntaxKind.Identifier && callee.kind !== SyntaxKind.PropertyAccessExpression) {
      return [];
    }
    const sym = this.ctx.resolveSymbol(callee);
    const fn = sym?.declarations
      .map((d) => d.resolve())
      .find(
        (d): d is ts.FunctionDeclaration | ts.MethodDeclaration =>
          d?.kind === SyntaxKind.FunctionDeclaration || d?.kind === SyntaxKind.MethodDeclaration,
      );
    if (!fn) return [];
    return fn.parameters.map((p) => borrowModeFromTypeNode(this.ctx, p.type));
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
