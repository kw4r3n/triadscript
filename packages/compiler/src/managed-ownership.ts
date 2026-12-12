// Stage 2A-2: Managed-layer local boundary ownership & borrowing checks.
// Enforces E3007 (no storing owned values in managed containers or capturing in closures)
// and local E3004/E3005/E3006/E3008 + T013 slice overlap checks at strict/rt call sites and Ref/Mut uses.
// Managed use-after-move / use-after-dispose is intentionally left to runtime T008 traps.
import {
  TYPE_ONLY_NODE_KINDS,
  borrowModeFromTypeNode,
  extractMemberKeys,
  extractSingleMemberKey,
  getCoreTypeAliasName,
  getSingleStringLiteralKey,
  isAsyncFn,
  isDeclarationOrMemberName,
  isParameterProperty,
  nonThisParams,
  unwrapParentParens,
  unwrapParens,
  unwrapTransparentExpr,
} from "./ast-utils.ts";
import {
  checkNestedBindingPatterns as checkNestedBindingPatternsImpl,
  checkNoBorrowEscapeValue as checkNoBorrowEscapeValueImpl,
  checkObjectBindingPattern as checkObjectBindingPatternImpl,
  checkWriteTarget as checkWriteTargetImpl,
  walkDestructAssignTargets as walkDestructAssignTargetsImpl,
} from "./managed-ownership-assign.ts";
import {
  directContextualParamBorrowsOf as directContextualParamBorrowsOfImpl,
  walkCallOrNew as walkCallOrNewImpl,
} from "./managed-ownership-borrows.ts";
import {
  forEachValueBranch,
  isSyncExemptCallback,
  type ManagedLocal,
  type ManagedOwnershipHost,
  type ManagedPlace,
} from "./managed-ownership-types.ts";
import { checkManagedSendTypeRef } from "./managed-spawn-rt.ts";
import {
  getFunctionDeclLayer,
  type ParsedFnSig,
  type StrictCheckContext,
} from "./strict-context.ts";
import { parseFnSig } from "./strict-resolve.ts";
import { getVarianceAnalyzer } from "./variance.ts";
import {
  NodeFlags,
  SignatureKind,
  SyntaxKind,
  getOwnerSymbol,
  type Node,
  type TsSymbol,
  type Type,
  type ts,
} from "./ts-host.ts";

class ManagedOwnershipChecker implements ManagedOwnershipHost {

  readonly ctx: StrictCheckContext;
  readonly va: ReturnType<typeof getVarianceAnalyzer>;
  readonly isOwnedType: (type: Type) => boolean;
  private readonly strictTopSet: ReadonlySet<Node>;
  readonly locals = new Map<number, ManagedLocal>();
  private readonly reportedCapture = new Set<string>();
  readonly contextualBorrowsCache = new Map<
    ts.FunctionLikeDeclaration,
    readonly ("ref" | "mut" | undefined)[] | undefined
  >();

  constructor(ctx: StrictCheckContext, strictTopFns: readonly ts.FunctionDeclaration[]) {
    this.ctx = ctx;
    this.va = getVarianceAnalyzer(ctx.host);
    this.isOwnedType = ctx.ta.isManagedOwnedType;
    this.strictTopSet = new Set<Node>(strictTopFns);
  }

  emit(code: string, node: Node, message: string, data?: Record<string, unknown>): void {
    this.ctx.emitStrict(code, node, message, data);
  }

  isOwnedTypeNode(tn: ts.TypeNode): boolean {
    const t = this.ctx.host.getTypeFromTypeNode(tn);
    return t !== undefined && this.isOwnedType(t);
  }

  exprIsOwned(node: Node): boolean {
    const t = this.ctx.host.getTypeAtLocation(unwrapParens(node));
    return t !== undefined && this.isOwnedType(t);
  }

  private isResourceWithOwnedPayload(type: Type): boolean {
    if (type.isUnionType()) {
      return this.ctx.host.getTypesOf(type).some((m) => this.isResourceWithOwnedPayload(m));
    }
    if (!this.ctx.ta.isResourceType(type)) return false;
    if (type.isTypeReference()) {
      const arg0 = this.ctx.host.getTypeArguments(type)[0];
      if (arg0 && this.ctx.ta.containsManagedOwnedPayload(arg0)) return true;
    }
    const getProp = this.ctx.host.getPropertyOfType(type, "get");
    const getTy = getProp ? this.ctx.host.getDeclaredSymbolType(getProp) : undefined;
    if (getTy) {
      for (const sig of this.ctx.host.checker.getSignaturesOfType(getTy, SignatureKind.Call)) {
        const ret = this.ctx.host.checker.getReturnTypeOfSignature(sig);
        if (ret && this.ctx.ta.containsManagedOwnedPayload(ret)) return true;
      }
    }
    return false;
  }

  symIdOf(node: Node): number | undefined {
    const sym = this.ctx.resolveSymbol(node);
    return sym?.id;
  }

  isSymbolDisposeKey(expr: Node): boolean {
    const inner = unwrapTransparentExpr(expr);
    if (inner.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = inner as ts.PropertyAccessExpression;
      const base = unwrapTransparentExpr(pa.expression);
      if (
        base.kind === SyntaxKind.Identifier &&
        (base as ts.Identifier).text === "Symbol" &&
        (pa.name.text === "dispose" || pa.name.text === "asyncDispose")
      ) {
        return true;
      }
    } else if (inner.kind === SyntaxKind.ElementAccessExpression) {
      const ea = inner as ts.ElementAccessExpression;
      const base = unwrapTransparentExpr(ea.expression);
      const key = getSingleStringLiteralKey(this.ctx.host, ea.argumentExpression);
      if (
        base.kind === SyntaxKind.Identifier &&
        (base as ts.Identifier).text === "Symbol" &&
        (key === "dispose" || key === "asyncDispose")
      ) {
        return true;
      }
    }
    return false;
  }

  borrowRootsOf(
    node: Node,
  ): readonly { readonly symId: number; readonly name: string; readonly borrow: "ref" | "mut" | undefined }[] {
    if (this.locals.size === 0) return [];
    const out: { readonly symId: number; readonly name: string; readonly borrow: "ref" | "mut" | undefined }[] = [];
    const seen = new Set<number>();
    const collect = (expr: Node): void => {
      forEachValueBranch(expr, (inner) => {
        if (inner.kind === SyntaxKind.Identifier) {
          const symId = this.symIdOf(inner);
          if (symId === undefined || seen.has(symId)) return;
          const loc = this.locals.get(symId);
          if (loc) {
            seen.add(symId);
            out.push({ symId, name: loc.name, borrow: loc.borrow });
          }
          return;
        }
        if (inner.kind === SyntaxKind.PropertyAccessExpression) {
          collect((inner as ts.PropertyAccessExpression).expression);
          return;
        }
        if (inner.kind === SyntaxKind.ElementAccessExpression) {
          collect((inner as ts.ElementAccessExpression).expression);
          return;
        }
        const sc = this.sliceCallInfo(inner);
        if (sc) collect(sc.recvExpr);
      });
    };
    collect(node);
    return out;
  }

  borrowRootOf(
    node: Node,
  ): { readonly symId: number; readonly name: string; readonly borrow: "ref" | "mut" | undefined } | undefined {
    const roots = this.borrowRootsOf(node);
    return roots.find((r) => r.borrow === "ref") ?? roots.find((r) => r.borrow === "mut") ?? roots[0];
  }

  checkMutOwnedStructInvariance(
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

  resolveStrictCallee(call: ts.CallExpression): { readonly fn: ts.FunctionDeclaration; readonly sig: ParsedFnSig } | undefined {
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
      const key = getSingleStringLiteralKey(this.ctx.host, ea.argumentExpression);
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

  sliceCallInfo(
    node: Node,
  ):
    | {
        readonly call: ts.CallExpression;
        readonly recvExpr: Node;
        readonly nameNode: Node;
        readonly method: "borrowSlice" | "borrow";
        readonly isSlice: boolean;
      }
    | undefined {
    const inner = unwrapTransparentExpr(node);
    if (inner.kind !== SyntaxKind.CallExpression) return undefined;
    const call = inner as ts.CallExpression;
    const mem = extractMemberKeys(this.ctx.host, call.expression, true);
    if (!mem) return undefined;
    const recvTy = this.ctx.host.getTypeAtLocation(unwrapTransparentExpr(mem.base));
    if (!recvTy) return undefined;
    const ownerSym = getOwnerSymbol(recvTy);
    if (!ownerSym || !this.ctx.isTopLevelCoreExport(ownerSym)) return undefined;
    if (mem.keys.includes("borrowSlice") && (ownerSym.name === "Vec" || ownerSym.name === "Slice")) {
      return { call, recvExpr: mem.base, nameNode: mem.keyNode, method: "borrowSlice", isSlice: true };
    }
    if (mem.keys.includes("borrow") && ownerSym.name === "Resource") {
      return { call, recvExpr: mem.base, nameNode: mem.keyNode, method: "borrow", isSlice: false };
    }
    return undefined;
  }

  placeOf(node: Node, sliceAnchor?: Node): ManagedPlace | undefined {
    if (this.locals.size === 0) return undefined;
    const inner = unwrapTransparentExpr(node);
    if (inner.kind === SyntaxKind.Identifier) {
      const id = inner as ts.Identifier;
      const symId = this.symIdOf(id);
      if (symId === undefined) return undefined;
      const loc = this.locals.get(symId);
      if (!loc) return undefined;
      return { symId, name: loc.name, path: [], slice: false, borrow: loc.borrow };
    }
    const mem = extractSingleMemberKey(this.ctx.host, inner, false);
    if (mem) {
      const base = this.placeOf(mem.base, sliceAnchor);
      return base ? { ...base, path: [...base.path, mem.key] } : undefined;
    }
    const sc = this.sliceCallInfo(inner);
    if (sc) {
      const anchor = sc.isSlice ? sliceAnchor ?? sc.nameNode : sliceAnchor;
      const base = this.placeOf(sc.recvExpr, anchor);
      return base
        ? { ...base, slice: sc.isSlice, ...(sc.isSlice && anchor ? { sliceAnchor: anchor } : {}) }
        : undefined;
    }
    return undefined;
  }

  private collectPendingBinding(
    name: ts.BindingName,
    fnDepth: number,
    out: { readonly id: ts.Identifier; readonly fnDepth: number; readonly borrow?: "ref" | "mut" }[],
    borrow?: "ref" | "mut",
  ): void {
    if (name.kind === SyntaxKind.Identifier) {
      out.push({ id: name as ts.Identifier, fnDepth, ...(borrow !== undefined ? { borrow } : {}) });
      return;
    }
    if (
      name.kind === SyntaxKind.ObjectBindingPattern ||
      name.kind === SyntaxKind.ArrayBindingPattern
    ) {
      for (const el of (name as ts.ObjectBindingPattern | ts.ArrayBindingPattern).elements) {
        if ((el as Node).kind !== SyntaxKind.BindingElement) continue;
        const beName = (el as ts.BindingElement).name;
        if (beName) this.collectPendingBinding(beName, fnDepth, out);
      }
    }
  }

  run(): void {
    this.walkTypePositions(this.ctx.sf);
    const pendingBindings: {
      readonly id: ts.Identifier;
      readonly fnDepth: number;
      readonly borrow?: "ref" | "mut";
    }[] = [];
    for (const stmt of this.ctx.sf.statements) {
      if (this.strictTopSet.has(stmt)) continue;
      this.collectLocals(stmt, 0, pendingBindings);
    }
    // Pre-batch all non-borrow binding identifier types in 1 tsgo IPC round-trip.
    const unborrowedIds: ts.Identifier[] = [];
    for (const b of pendingBindings) {
      if (b.borrow === undefined) unborrowedIds.push(b.id);
    }
    if (unborrowedIds.length > 0) this.ctx.host.batchGetTypes(unborrowedIds);
    const matchedBindings: {
      readonly id: ts.Identifier;
      readonly fnDepth: number;
      readonly owned: boolean;
      readonly resource: boolean;
      readonly slice: boolean;
      readonly borrow: "ref" | "mut" | undefined;
    }[] = [];
    for (const b of pendingBindings) {
      if (b.borrow !== undefined) {
        matchedBindings.push({
          id: b.id,
          fnDepth: b.fnDepth,
          owned: false,
          resource: false,
          slice: false,
          borrow: b.borrow,
        });
        continue;
      }
      const t = this.ctx.host.getTypeAtLocation(b.id);
      if (!t) continue;
      const owned = this.isOwnedType(t);
      const resource = this.ctx.ta.isResourceType(t);
      const slice =
        !owned &&
        !resource &&
        !this.ctx.host.isErrorType(t) &&
        this.ctx.ta.containsBareSliceType(t);
      if (!owned && !resource && !slice) continue;
      matchedBindings.push({
        id: b.id,
        fnDepth: b.fnDepth,
        owned,
        resource,
        slice,
        borrow: undefined,
      });
    }
    if (matchedBindings.length > 0) {
      this.ctx.host.batchGetSymbols(matchedBindings.map((b) => b.id));
      for (const b of matchedBindings) {
        const symId = this.symIdOf(b.id);
        if (symId === undefined) continue;
        this.locals.set(symId, {
          symId,
          name: b.id.text,
          fnDepth: b.fnDepth,
          owned: b.owned,
          resource: b.resource,
          slice: b.slice,
          borrow: b.borrow,
        });
      }
    }
    for (const stmt of this.ctx.sf.statements) {
      if (this.strictTopSet.has(stmt)) continue;
      this.walkNode(stmt, 0, 0);
    }
  }

  private collectBindingNameLocals(
    name: ts.BindingName | undefined,
    fnDepth: number,
    out: { readonly id: ts.Identifier; readonly fnDepth: number; readonly borrow?: "ref" | "mut" }[],
  ): void {
    if (!name) return;
    if (
      name.kind === SyntaxKind.ObjectBindingPattern ||
      name.kind === SyntaxKind.ArrayBindingPattern
    ) {
      for (const el of (name as ts.ObjectBindingPattern | ts.ArrayBindingPattern).elements) {
        if ((el as Node).kind !== SyntaxKind.BindingElement) continue;
        const be = el as ts.BindingElement;
        if (be.propertyName?.kind === SyntaxKind.ComputedPropertyName) {
          this.collectLocals((be.propertyName as ts.ComputedPropertyName).expression, fnDepth, out);
        }
        if (be.initializer) this.collectLocals(be.initializer, fnDepth, out);
        if (be.name) this.collectBindingNameLocals(be.name, fnDepth, out);
      }
    }
  }

  /** Pre-registers all managed parameters and variable bindings so hoisted closures see outer owned/borrowed locals. */
  private collectLocals(
    node: Node,
    fnDepth: number,
    out: { readonly id: ts.Identifier; readonly fnDepth: number; readonly borrow?: "ref" | "mut" }[],
  ): void {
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
      if ("name" in fn && fn.name?.kind === SyntaxKind.ComputedPropertyName) {
        this.collectLocals((fn.name as ts.ComputedPropertyName).expression, fnDepth, out);
      }
      const nextDepth = fnDepth + 1;
      const ctxBorrows = this.directContextualParamBorrowsOf(fn);
      const valStart = fn.parameters.length - nonThisParams(fn.parameters).length;
      for (let pi = 0; pi < fn.parameters.length; pi++) {
        const p = fn.parameters[pi]!;
        const bMode =
          borrowModeFromTypeNode(this.ctx.host, p.type) ??
          (!p.type && pi >= valStart ? ctxBorrows?.[pi - valStart] : undefined);
        this.collectPendingBinding(p.name, nextDepth, out, bMode);
        this.collectBindingNameLocals(p.name, nextDepth, out);
        if (p.initializer) this.collectLocals(p.initializer, nextDepth, out);
      }
      if (fn.body) this.collectLocals(fn.body, nextDepth, out);
      return;
    }
    if (node.kind === SyntaxKind.VariableDeclaration) {
      const vd = node as ts.VariableDeclaration;
      this.collectPendingBinding(vd.name, fnDepth, out);
      this.collectBindingNameLocals(vd.name, fnDepth, out);
      if (vd.initializer) this.collectLocals(vd.initializer, fnDepth, out);
      return;
    }
    node.forEachChild((c) => this.collectLocals(c, fnDepth, out));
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
          const innerCoreAlias = getCoreTypeAliasName(this.ctx.host, innerNode);
          const innerTy = this.ctx.host.getTypeFromTypeNode(innerNode);
          if (
            innerCoreAlias === "Ref" ||
            innerCoreAlias === "Mut" ||
            (innerTy !== undefined && !this.ctx.ta.isBorrowableManagedType(innerTy))
          ) {
            this.emit(
              "E4002",
              tr,
              `'${sym.name}<T>' can only wrap Slice, Vec, Pool, Arena, RingTx, RingRx, CHandle, or OwnedStruct`,
              { type: sym.name },
            );
          }
        }
        const parent = tr.parent;
        const isParamType =
          parent?.kind === SyntaxKind.Parameter &&
          (parent as ts.ParameterDeclaration).type === tr &&
          !isParameterProperty(parent as ts.ParameterDeclaration);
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
          const isGen =
            fnParent !== undefined &&
            "asteriskToken" in fnParent &&
            fnParent.asteriskToken !== undefined;
          if (fnParent && (isAsyncFn(fnParent) || isGen)) {
            this.emit(
              "E3004",
              tr,
              isGen
                ? `A generator function cannot take a '${sym.name}' borrow parameter`
                : `An 'async' function cannot take a '${sym.name}' borrow parameter`,
              { kind: isGen ? "generator-borrow" : "async-borrow", type: sym.name },
            );
          }
        }
      } else if (sym && this.ctx.isTopLevelCoreExport(sym) && checkManagedSendTypeRef(this.ctx, tr, sym)) {
        // Handled by managed-spawn-rt.ts (Port / RingTx / RingRx / RingPair Send checks).
      } else if (sym && this.ctx.isTopLevelCoreExport(sym) && sym.name === "Resource") {
        const parent = tr.parent;
        const isUsingVarType =
          parent?.kind === SyntaxKind.VariableDeclaration &&
          (parent as ts.VariableDeclaration).type === tr &&
          parent.parent?.kind === SyntaxKind.VariableDeclarationList &&
          (parent.parent.flags & NodeFlags.Using) !== 0;
        if (!isUsingVarType) {
          this.emit(
            "E3004",
            tr,
            "'Resource<T>' can only appear as a 'using' local binding",
            { kind: "resource-position" },
          );
        }
      } else if (
        sym &&
        this.ctx.host.isPureDefaultLibrarySymbol(sym) &&
        (sym.name === "Array" ||
          sym.name === "ReadonlyArray" ||
          sym.name === "Map" ||
          sym.name === "Set" ||
          sym.name === "WeakMap" ||
          sym.name === "WeakSet" ||
          sym.name === "Record")
      ) {
        for (const ta of tr.typeArguments ?? []) {
          if (this.isOwnedTypeNode(ta)) {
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
      if (this.isOwnedTypeNode(elem)) {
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
        if (this.isOwnedTypeNode(el)) {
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

  private walkBindingName(
    name: ts.BindingName | undefined,
    fnDepth: number,
    minCaptureDepth: number,
    checkTopLevelOwnedDefault: boolean,
  ): void {
    if (!name) return;
    if (
      name.kind === SyntaxKind.ObjectBindingPattern ||
      name.kind === SyntaxKind.ArrayBindingPattern
    ) {
      for (const el of (name as ts.ObjectBindingPattern | ts.ArrayBindingPattern).elements) {
        if ((el as Node).kind !== SyntaxKind.BindingElement) continue;
        const be = el as ts.BindingElement;
        if (be.propertyName?.kind === SyntaxKind.ComputedPropertyName) {
          this.walkNode((be.propertyName as ts.ComputedPropertyName).expression, fnDepth, minCaptureDepth);
        }
        if (be.initializer) {
          this.checkNoBorrowEscapeValue(be.initializer);
          if (checkTopLevelOwnedDefault && fnDepth === 0 && this.exprIsOwned(be.initializer)) {
            this.emit(
              "E3007",
              be,
              "Owned native value cannot be stored in a module top-level binding",
              { kind: "managed-container" },
            );
          }
          this.walkNode(be.initializer, fnDepth, minCaptureDepth);
        }
        if (be.name) {
          this.walkBindingName(be.name, fnDepth, minCaptureDepth, checkTopLevelOwnedDefault);
        }
      }
    }
  }

  walkNode(node: Node, fnDepth: number, minCaptureDepth: number): void {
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
      if ("name" in fn && fn.name?.kind === SyntaxKind.ComputedPropertyName) {
        this.walkNode((fn.name as ts.ComputedPropertyName).expression, fnDepth, minCaptureDepth);
      }
      const nextDepth = fnDepth + 1;
      const isGen = "asteriskToken" in fn && fn.asteriskToken !== undefined;
      const exempt = isSyncExemptCallback(this.ctx, fn) && !isAsyncFn(fn) && !isGen;
      const nextMinDepth = exempt ? minCaptureDepth : nextDepth;

      const ctxBorrows = this.directContextualParamBorrowsOf(fn);
      const valStart = fn.parameters.length - nonThisParams(fn.parameters).length;
      for (let pi = 0; pi < fn.parameters.length; pi++) {
        const p = fn.parameters[pi]!;
        const bMode =
          borrowModeFromTypeNode(this.ctx.host, p.type) ??
          (!p.type && pi >= valStart ? ctxBorrows?.[pi - valStart] : undefined);
        if (bMode !== undefined && !p.type) {
          const bLabel = bMode === "ref" ? "Ref" : "Mut";
          if (p.initializer) {
            this.emit("E3004", p, `A '${bLabel}' borrow parameter cannot have a default value`, {
              kind: "borrow-default",
              type: bLabel,
            });
          }
          if (isAsyncFn(fn) || isGen) {
            this.emit(
              "E3004",
              p,
              isGen
                ? `A generator function cannot take a '${bLabel}' borrow parameter`
                : `An 'async' function cannot take a '${bLabel}' borrow parameter`,
              { kind: isGen ? "generator-borrow" : "async-borrow", type: bLabel },
            );
          }
        }
        if (bMode === undefined) {
          const pTy =
            (p.type ? this.ctx.host.getTypeFromTypeNode(p.type) : undefined) ??
            this.ctx.host.getTypeAtLocation(p);
          if (pTy && !this.ctx.host.isErrorType(pTy) && this.ctx.ta.containsBareSliceType(pTy)) {
            const pName = p.name.kind === SyntaxKind.Identifier ? (p.name as ts.Identifier).text : undefined;
            this.emit(
              "E3004",
              p.type ?? p,
              pName
                ? `Parameter '${pName}' cannot have bare 'Slice<T>' type; use 'Ref<Slice<T>>' or 'Mut<Slice<T>>'`
                : "Parameter cannot have bare 'Slice<T>' type; use 'Ref<Slice<T>>' or 'Mut<Slice<T>>'",
              { kind: "slice-position", ...(pName ? { variable: pName } : {}) },
            );
          }
        }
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
        this.walkBindingName(p.name, nextDepth, nextMinDepth, false);
        if (fn.kind === SyntaxKind.Constructor && isParameterProperty(p)) {
          const pt = this.ctx.host.getTypeAtLocation(p);
          if (pt && this.isOwnedType(pt)) {
            this.emit(
              "E3007",
              p,
              "Owned native value cannot be stored in a managed class field",
              { kind: "managed-container" },
            );
          }
        }
        if (p.initializer) {
          this.checkNoBorrowEscapeValue(p.initializer);
          this.walkNode(p.initializer, nextDepth, nextMinDepth);
        }
      }
      if (fn.body) {
        if (fn.kind === SyntaxKind.ArrowFunction && fn.body.kind !== SyntaxKind.Block) {
          this.checkNoBorrowEscapeValue(fn.body);
        }
        this.walkNode(fn.body, nextDepth, nextMinDepth);
      }
      return;
    }

    // Class property declaration holding owned value -> E3007; instance field initializers run lazily at `new` so they act as a closure capture boundary.
    if (node.kind === SyntaxKind.PropertyDeclaration) {
      const pd = node as ts.PropertyDeclaration;
      if (pd.name.kind === SyntaxKind.ComputedPropertyName) {
        this.walkNode((pd.name as ts.ComputedPropertyName).expression, fnDepth, minCaptureDepth);
      }
      const pt = this.ctx.host.getTypeAtLocation(pd);
      if (pt && this.isOwnedType(pt)) {
        this.emit(
          "E3007",
          pd,
          "Owned native value cannot be stored in a managed class field",
          { kind: "managed-container" },
        );
      }
      if (pd.initializer) {
        this.checkNoBorrowEscapeValue(pd.initializer);
        const isStatic = !!pd.modifiers?.some((m) => m.kind === SyntaxKind.StaticKeyword);
        const initDepth = isStatic ? fnDepth : fnDepth + 1;
        const initMinDepth = isStatic ? minCaptureDepth : initDepth;
        this.walkNode(pd.initializer, initDepth, initMinDepth);
      }
      return;
    }

    // Variable declarations
    if (node.kind === SyntaxKind.VariableDeclaration) {
      const vd = node as ts.VariableDeclaration;
      const isUsingDecl =
        vd.parent?.kind === SyntaxKind.VariableDeclarationList &&
        (vd.parent.flags & NodeFlags.Using) !== 0;
      if (vd.initializer) {
        if (vd.name.kind === SyntaxKind.ObjectBindingPattern) {
          const initInner = unwrapTransparentExpr(vd.initializer);
          const initTy =
            this.ctx.host.getTypeAtLocation(vd.name) ?? this.ctx.host.getTypeAtLocation(initInner);
          if (initTy && this.ctx.ta.isResourceType(initTy)) {
            this.emit(
              "E3004",
              initInner,
              "'Resource<T>' cannot escape its 'using' binding; call '.borrow()', '.get()', or '.take()'",
              { kind: "resource-escape" },
            );
          }
          const borrowRoot = this.borrowRootOf(vd.initializer);
          let hasTempBorrowSource = false;
          let hasNestedOwnedFieldSource = false;
          forEachValueBranch(vd.initializer, (leaf) => {
            if (this.sliceCallInfo(leaf)) {
              hasTempBorrowSource = true;
              return;
            }
            if (
              leaf.kind === SyntaxKind.PropertyAccessExpression ||
              leaf.kind === SyntaxKind.ElementAccessExpression
            ) {
              const baseExpr =
                leaf.kind === SyntaxKind.PropertyAccessExpression
                  ? (leaf as ts.PropertyAccessExpression).expression
                  : (leaf as ts.ElementAccessExpression).expression;
              const baseTy = this.ctx.host.getTypeAtLocation(unwrapTransparentExpr(baseExpr));
              if (baseTy && this.ctx.ta.isOwnedStructOrUnionType(baseTy)) {
                hasNestedOwnedFieldSource = true;
              }
            }
          });
          const effectiveBorrow = borrowRoot?.borrow ?? (hasTempBorrowSource ? "ref" : undefined);
          const effectiveVarDecl =
            effectiveBorrow === undefined && !hasNestedOwnedFieldSource ? vd : undefined;
          this.checkObjectBindingPattern(
            vd.name as ts.ObjectBindingPattern,
            initTy,
            effectiveBorrow,
            borrowRoot?.name,
            effectiveVarDecl,
          );
        } else {
          if (vd.name.kind === SyntaxKind.ArrayBindingPattern) {
            this.checkNestedBindingPatterns(vd.name);
          }
          this.checkNoBorrowEscapeValue(vd.initializer, isUsingDecl);
        }
        this.walkBindingName(vd.name, fnDepth, minCaptureDepth, true);
        if (fnDepth === 0 && this.exprIsOwned(vd.initializer)) {
          this.emit(
            "E3007",
            vd,
            "Owned native value cannot be stored in a module top-level binding",
            { kind: "managed-container" },
          );
        }
        this.walkNode(vd.initializer, fnDepth, minCaptureDepth);
      } else {
        if (vd.name.kind === SyntaxKind.ObjectBindingPattern) {
          this.checkObjectBindingPattern(
            vd.name as ts.ObjectBindingPattern,
            this.ctx.host.getTypeAtLocation(vd.name),
            undefined,
            undefined,
          );
        } else if (vd.name.kind === SyntaxKind.ArrayBindingPattern) {
          this.checkNestedBindingPatterns(vd.name);
        }
        this.walkBindingName(vd.name, fnDepth, minCaptureDepth, true);
      }
      return;
    }

    // `export default <expr>` / `export = <expr>`: cannot export an owned value or borrow at module top level
    if (node.kind === SyntaxKind.ExportAssignment) {
      const ea = node as ts.ExportAssignment;
      this.checkNoBorrowEscapeValue(ea.expression);
      if (this.exprIsOwned(ea.expression)) {
        this.emit(
          "E3007",
          ea,
          "Owned native value cannot be stored in a module default export",
          { kind: "managed-container" },
        );
      }
      this.walkNode(ea.expression, fnDepth, minCaptureDepth);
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

    // Yield expression: cannot yield a Ref/Mut borrow, temporary borrowSlice/Resource.borrow, or Resource<T>
    if (node.kind === SyntaxKind.YieldExpression) {
      const ye = node as ts.YieldExpression;
      if (ye.expression) {
        this.checkNoBorrowEscapeValue(ye.expression);
        this.walkNode(ye.expression, fnDepth, minCaptureDepth);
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
          if (pa.name.kind === SyntaxKind.ComputedPropertyName) {
            this.walkNode((pa.name as ts.ComputedPropertyName).expression, fnDepth, minCaptureDepth);
          }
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
          const rhsPlace = this.placeOf(rhsInner) ?? this.borrowRootOf(rhsInner);
          if (rhsPlace?.borrow !== undefined) {
            this.emit(
              "E3004",
              lhs,
              `Cannot destructure-assign out of a '${rhsPlace.borrow === "ref" ? "Ref" : "Mut"}' borrow '${rhsPlace.name}'; use explicit member access or a 'const' binding`,
              { variable: rhsPlace.name, kind: "move-out-of-borrow" },
            );
          } else if (rhsTy && this.ctx.ta.isResourceType(rhsTy)) {
            this.emit(
              "E3004",
              rhsInner,
              "'Resource<T>' cannot escape its 'using' binding; call '.borrow()', '.get()', or '.take()'",
              { kind: "resource-escape" },
            );
          } else if (rhsTy && (this.ctx.ta.isOwnedStructOrUnionType(rhsTy) || this.isOwnedType(rhsTy))) {
            this.emit(
              "E3003",
              lhs,
              "Non-declaring destructuring assignment is not allowed on owned values or OwnedStruct; use a 'const' binding or explicit member access",
            );
          }
          this.walkDestructAssignTargets(lhs, fnDepth, minCaptureDepth);
          this.walkNode(bin.right, fnDepth, minCaptureDepth);
          return;
        }
        if (
          lhs.kind === SyntaxKind.Identifier ||
          lhs.kind === SyntaxKind.PropertyAccessExpression ||
          lhs.kind === SyntaxKind.ElementAccessExpression
        ) {
          this.checkWriteTarget(lhs, bin.right);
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
        const mem = extractSingleMemberKey(this.ctx.host, opTarget, true);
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

    // Non-declaring `for..of` / `for..in` targets
    if (node.kind === SyntaxKind.ForOfStatement || node.kind === SyntaxKind.ForInStatement) {
      const fi = node as ts.ForOfStatement | ts.ForInStatement;
      if (fi.initializer.kind !== SyntaxKind.VariableDeclarationList) {
        const initInner = unwrapParens(fi.initializer);
        if (
          initInner.kind === SyntaxKind.ObjectLiteralExpression ||
          initInner.kind === SyntaxKind.ArrayLiteralExpression
        ) {
          this.walkDestructAssignTargets(fi.initializer, fnDepth, minCaptureDepth);
        } else {
          this.checkWriteTarget(initInner);
          this.walkNode(fi.initializer, fnDepth, minCaptureDepth);
        }
      } else {
        this.walkNode(fi.initializer, fnDepth, minCaptureDepth);
      }
      this.walkNode(fi.expression, fnDepth, minCaptureDepth);
      this.walkNode(fi.statement, fnDepth, minCaptureDepth);
      return;
    }

    // Call / New expressions
    if (node.kind === SyntaxKind.CallExpression || node.kind === SyntaxKind.NewExpression) {
      this.walkCallOrNew(node as ts.CallExpression | ts.NewExpression, fnDepth, minCaptureDepth);
      return;
    }

    // Disallow `Resource<Owned>.get` (matching `strict`, where `.get()` is Copy/Ptr only)
    if (
      node.kind === SyntaxKind.PropertyAccessExpression ||
      node.kind === SyntaxKind.ElementAccessExpression
    ) {
      const mem = extractMemberKeys(this.ctx.host, node, true);
      if (mem && mem.keys.includes("get")) {
        const recvTy = this.ctx.host.getTypeAtLocation(unwrapParens(mem.base));
        if (recvTy && this.isResourceWithOwnedPayload(recvTy)) {
          this.emit(
            "E4002",
            mem.keyNode,
            "'Resource<T>.get()' cannot be called on an Owned payload; use '.borrow()' or '.take()'",
            { kind: "resource-get-owned" },
          );
        }
      }
    }

    // Identifier reference: check closure capture of owned values (E3007) or borrows (E3004)
    if (node.kind === SyntaxKind.Identifier) {
      const id = node as ts.Identifier;
      if (this.locals.size > 0 && !isDeclarationOrMemberName(id, false)) {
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
            } else if (loc.resource) {
              this.reportedCapture.add(capKey);
              this.emit(
                "E3004",
                id,
                `'Resource<T>' binding '${loc.name}' cannot be captured by a closure`,
                { variable: loc.name, kind: "resource-escape" },
              );
            } else if (loc.slice) {
              this.reportedCapture.add(capKey);
              this.emit(
                "E3004",
                id,
                `Borrowed 'Slice' '${loc.name}' cannot be captured by a closure`,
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

  checkObjectBindingPattern(
    obp: ts.ObjectBindingPattern,
    containerTy: Type | undefined,
    borrowMode: "ref" | "mut" | undefined,
    borrowVarName: string | undefined,
    varDecl?: ts.VariableDeclaration,
  ): void {
    checkObjectBindingPatternImpl(this, obp, containerTy, borrowMode, borrowVarName, varDecl);
  }

  checkNestedBindingPatterns(
    pat: ts.ObjectBindingPattern | ts.ArrayBindingPattern,
    borrowMode?: "ref" | "mut",
    borrowVarName?: string,
  ): boolean {
    return checkNestedBindingPatternsImpl(this, pat, borrowMode, borrowVarName);
  }

  checkWriteTarget(target: Node, rhs?: Node): void {
    checkWriteTargetImpl(this, target, rhs);
  }

  walkDestructAssignTargets(lhs: Node, fnDepth: number, minCaptureDepth: number): void {
    walkDestructAssignTargetsImpl(this, lhs, fnDepth, minCaptureDepth);
  }

  checkNoBorrowEscapeValue(expr: Node, allowUsingResource = false): void {
    checkNoBorrowEscapeValueImpl(this, expr, allowUsingResource);
  }

  walkCallOrNew(
    node: ts.CallExpression | ts.NewExpression,
    fnDepth: number,
    minCaptureDepth: number,
  ): void {
    walkCallOrNewImpl(this, node, fnDepth, minCaptureDepth);
  }

  directContextualParamBorrowsOf(
    fn: ts.FunctionLikeDeclaration,
  ): readonly ("ref" | "mut" | undefined)[] | undefined {
    return directContextualParamBorrowsOfImpl(this, fn);
  }

  nonParenParent(node: Node): Node | undefined {
    let cur = unwrapParentParens(node);
    while (cur.parent?.kind === SyntaxKind.SatisfiesExpression) {
      cur = unwrapParentParens(cur.parent);
    }
    return cur.parent;
  }
}

/** Runs Task 2A-2 managed-layer local boundary checks (E3007 + strict/rt call-site E3004/E3005/E3006/E3008 + T013). */
export function runManagedOwnershipChecks(
  ctx: StrictCheckContext,
  strictTopFns: readonly ts.FunctionDeclaration[],
): void {
  new ManagedOwnershipChecker(ctx, strictTopFns).run();
}
