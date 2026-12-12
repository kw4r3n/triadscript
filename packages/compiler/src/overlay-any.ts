// Stage 1A external-any inflow, destructuring-any, for-of destructuring-any, and untyped Function invocation checks (E1004).
import {
  getStaticObjectLitPropKey,
  isAccessBase,
  isCallCallee,
  isDestructForOfSource,
  isObjectDestructSource,
  spanOverlapsAny,
  unwrapParens,
  type EmitNodeFn,
} from "./ast-utils.ts";
import {
  SyntaxKind,
  TypeFlags,
  type Node,
  type SourceFile,
  type TsProjectHost,
  type TsSymbol,
  type Type,
  type ts,
} from "./ts-host.ts";
import { getTypeAnalyzer } from "./type-analysis.ts";

export interface ExternalAnyCheck {
  readonly node: Node;
  readonly kind:
    | "param"
    | "call"
    | "prop"
    | "elem"
    | "await"
    | "id"
    | "shorthand"
    | "binding"
    | "for-of";
  readonly parentExpr?: Node;
  readonly quarantineTarget?: Node;
}

export interface DestructAssignCheck {
  readonly lhs: Node;
  readonly rhs: Node;
}

export interface ForOfDestructCheck {
  readonly lhs: Node;
  readonly expr: Node;
  readonly isAwait: boolean;
}

interface RunExternalAnyChecksParams {
  readonly host: TsProjectHost;
  readonly sf: SourceFile;
  readonly emitNode: EmitNodeFn;
  readonly typeOf: (n: Node) => Type | undefined;
  readonly e1004Spans: readonly { start: number; end: number }[];
  readonly e5001TargetNodes: ReadonlySet<Node>;
  readonly typeAnnotationChecks: readonly ts.TypeNode[];
  readonly externalAnyChecks: readonly ExternalAnyCheck[];
  readonly destructAssignChecks: readonly DestructAssignCheck[];
  readonly forOfDestructChecks: readonly ForOfDestructCheck[];
}

export function runExternalAnyChecks(params: RunExternalAnyChecksParams): void {
  const {
    host,
    sf,
    emitNode,
    typeOf,
    e1004Spans,
    e5001TargetNodes,
    typeAnnotationChecks,
    externalAnyChecks,
    destructAssignChecks,
    forOfDestructChecks,
  } = params;

  const ta = getTypeAnalyzer(host);

  // E1004 (Option A): Catch external .d.ts / lib `any` inflow while permitting safe evolving let / [].
  // shortcut: local `any` deduplication suppresses overlapping E1004 spans and direct local symbol/alias
  // declarations only (no deep composite/interface/generic AST type-node walking); cascading secondary
  // errors on local `any` types clear once the explicit `any` is fixed.
  const emittedExternalAnyNodes = new Set<Node>();
  const emittedAnnotationSpans: { readonly start: number; readonly end: number }[] = [];
  const hasAnyReportedE1004 = (): boolean =>
    e1004Spans.length > 0 || emittedAnnotationSpans.length > 0;
  const isWithinAnySpan = (start: number, end: number): boolean =>
    e1004Spans.some((s) => s.start <= start && end <= s.end) ||
    emittedAnnotationSpans.some((s) => s.start <= start && end <= s.end);
  const resolveTypeRefSym = (tr: ts.TypeReferenceNode): TsSymbol | undefined => {
    const loc = tr.typeName.kind === SyntaxKind.QualifiedName ? tr.typeName.right : tr.typeName;
    const rawSym = host.getSymbolAtLocation(loc);
    return rawSym ? host.resolveAliased(rawSym) : undefined;
  };
  const isSymbolLocallyReportedE1004 = (
    sym: TsSymbol | undefined,
    seenSyms = new Set<number>(),
  ): boolean => {
    if (!hasAnyReportedE1004() || !sym || !ta.isSymbolDeclaredOnlyInFile(sym, sf)) return false;
    if (seenSyms.has(sym.id)) return true;
    seenSyms.add(sym.id);
    return sym.declarations.some((d) => {
      const resolved = d.resolve();
      if (!resolved) return false;
      const start = resolved.getStart(sf);
      const end = resolved.getEnd();
      if (
        spanOverlapsAny(start, end, e1004Spans) ||
        emittedAnnotationSpans.some((s) => start <= s.start && s.end <= end)
      ) {
        return true;
      }
      const tn = (resolved as { readonly type?: ts.TypeNode }).type;
      return (
        tn?.kind === SyntaxKind.TypeReference &&
        isSymbolLocallyReportedE1004(resolveTypeRefSym(tn as ts.TypeReferenceNode), seenSyms)
      );
    });
  };
  const hasExternalAnyRef = (
    cur: Node,
    tpLocalIds?: ReadonlySet<number>,
    inCurrentSf = true,
  ): boolean => {
    if (cur.kind === SyntaxKind.ImportType || (!inCurrentSf && cur.kind === SyntaxKind.AnyKeyword)) {
      return true;
    }
    if (
      cur.kind === SyntaxKind.IndexedAccessType &&
      (!inCurrentSf || !spanOverlapsAny(cur.getStart(sf), cur.getEnd(), e1004Spans))
    ) {
      const idxTy = host.getTypeFromTypeNode(cur as ts.TypeNode);
      if (idxTy && ta.containsAnyValue(idxTy)) return true;
    }
    if (cur.kind === SyntaxKind.TypeReference) {
      const tr = cur as ts.TypeReferenceNode;
      if (!tr.typeArguments?.length) {
        const sym = resolveTypeRefSym(tr);
        if (
          sym &&
          !tpLocalIds?.has(sym.id) &&
          !host.isPureDefaultLibrarySymbol(sym) &&
          !isSymbolLocallyReportedE1004(sym)
        ) {
          const refTy = host.getTypeFromTypeNode(tr);
          if (refTy && ta.containsAnyValue(refTy)) return true;
        }
      }
    }
    let found = false;
    cur.forEachChild((c) => {
      if (!found && hasExternalAnyRef(c, tpLocalIds, inCurrentSf)) found = true;
    });
    return found;
  };
  const isLocalAnyTypeNode = (tn: ts.TypeNode): boolean => {
    if (!hasAnyReportedE1004()) return false;
    const start = tn.getStart(sf);
    const end = tn.getEnd();
    if (isWithinAnySpan(start, end)) return true;
    if (spanOverlapsAny(start, end, e1004Spans)) return !hasExternalAnyRef(tn);
    if (tn.kind !== SyntaxKind.TypeReference) return false;
    const tr = tn as ts.TypeReferenceNode;
    return !tr.typeArguments?.length && isSymbolLocallyReportedE1004(resolveTypeRefSym(tr));
  };
  const isLocalAnyDeclaredExpr = (expr: Node): boolean => {
    if (!hasAnyReportedE1004()) return false;
    const inner = unwrapParens(expr);
    return inner.kind === SyntaxKind.Identifier && isSymbolLocallyReportedE1004(host.getSymbolAtLocation(inner));
  };
  const isLocalAnyCallExpr = (expr: Node): boolean => {
    if (!hasAnyReportedE1004()) return false;
    const inner = unwrapParens(expr);
    if (
      inner.kind !== SyntaxKind.CallExpression &&
      inner.kind !== SyntaxKind.NewExpression &&
      inner.kind !== SyntaxKind.TaggedTemplateExpression
    ) {
      return false;
    }
    const callNode = inner as ts.CallExpression | ts.NewExpression | ts.TaggedTemplateExpression;
    const sigDecl = host.checker.getResolvedSignature(callNode)?.declaration;
    if (!sigDecl) return false;
    const resolved = sigDecl.resolve();
    if (!resolved) return false;
    const retTn = (resolved as { readonly type?: ts.TypeNode }).type;
    if (sigDecl.path === sf.path) {
      return (
        (retTn !== undefined && isLocalAnyTypeNode(retTn)) ||
        spanOverlapsAny(resolved.getStart(sf), resolved.getEnd(), e1004Spans)
      );
    }
    const callTypeArgs = callNode.typeArguments;
    const tpDecls = (resolved as ts.SignatureDeclaration).typeParameters;
    if (!callTypeArgs?.length || !tpDecls?.length || !retTn) return false;
    const tpLocalIds = new Set<number>();
    for (let i = 0; i < tpDecls.length && i < callTypeArgs.length; i++) {
      if (isLocalAnyTypeNode(callTypeArgs[i]!)) {
        const tpSym = host.getSymbolAtLocation(tpDecls[i]!.name);
        if (tpSym) tpLocalIds.add(host.resolveAliased(tpSym).id);
      }
    }
    return tpLocalIds.size > 0 && !hasExternalAnyRef(retTn, tpLocalIds, false);
  };

  // TS lib.es2015.collection.d.ts declares non-generic `new (): Map<any, any>` before `new <K, V>(...)`,
  // so 0-arg `new Map()` never gets contextual inference unlike `new Set()`. Safe when contextually typed without `any`.
  const isContextualEmptyMapNew = (expr: Node): boolean => {
    const inner = unwrapParens(expr);
    if (inner.kind !== SyntaxKind.NewExpression) return false;
    const ne = inner as ts.NewExpression;
    if (ne.arguments?.length || ne.typeArguments?.length) return false;
    const callee = unwrapParens(ne.expression);
    const symLoc =
      callee.kind === SyntaxKind.PropertyAccessExpression
        ? (callee as ts.PropertyAccessExpression).name
        : callee;
    const rawSym = host.getSymbolAtLocation(symLoc);
    const sym = rawSym ? host.resolveAliased(rawSym) : undefined;
    if (!sym || sym.name !== "Map" || !host.isPureDefaultLibrarySymbol(sym)) return false;
    const ctx = host.checker.getContextualType(ne);
    return (
      ctx !== undefined &&
      !host.isErrorType(ctx) &&
      !(ctx.flags & TypeFlags.TypeParameter) &&
      !ta.containsAnyValue(ctx)
    );
  };

  // shortcut: untyped Function detection checks direct call/new targets only; .call/.apply/.bind and Reflect.apply/construct are omitted.
  const isUntypedFunctionInvocation = (calleeExpr?: Node): boolean => {
    if (!calleeExpr) return false;
    const calleeType = typeOf(calleeExpr) ?? host.getTypeAtLocation(calleeExpr);
    return calleeType !== undefined && ta.isUntypedFunctionType(calleeType);
  };

function isSyntacticallyAnyFree(tn: ts.TypeNode): boolean {
  switch (tn.kind) {
    case SyntaxKind.StringKeyword:
    case SyntaxKind.NumberKeyword:
    case SyntaxKind.BooleanKeyword:
    case SyntaxKind.VoidKeyword:
    case SyntaxKind.UndefinedKeyword:
    case SyntaxKind.NullKeyword:
    case SyntaxKind.NeverKeyword:
    case SyntaxKind.BigIntKeyword:
    case SyntaxKind.SymbolKeyword:
    case SyntaxKind.UnknownKeyword:
    case SyntaxKind.ObjectKeyword:
    case SyntaxKind.LiteralType:
      return true;
    case SyntaxKind.ArrayType:
      return isSyntacticallyAnyFree((tn as ts.ArrayTypeNode).elementType);
    case SyntaxKind.ParenthesizedType:
    case SyntaxKind.OptionalType:
    case SyntaxKind.RestType:
    case SyntaxKind.TypeOperator:
      return isSyntacticallyAnyFree(
        (tn as ts.ParenthesizedTypeNode | ts.OptionalTypeNode | ts.RestTypeNode | ts.TypeOperatorNode).type,
      );
    case SyntaxKind.TupleType:
      return (tn as ts.TupleTypeNode).elements.every((el) =>
        el.kind === SyntaxKind.NamedTupleMember
          ? isSyntacticallyAnyFree((el as ts.NamedTupleMember).type)
          : isSyntacticallyAnyFree(el),
      );
    case SyntaxKind.UnionType:
    case SyntaxKind.IntersectionType:
      return (tn as ts.UnionTypeNode | ts.IntersectionTypeNode).types.every(isSyntacticallyAnyFree);
    default:
      return false;
  }
}

  const tpOrder = (tn: ts.TypeNode): number => (tn.parent?.kind === SyntaxKind.TypeParameter ? 0 : 1);
  const sortedTypeAnnotations = [...typeAnnotationChecks].sort(
    (a, b) => tpOrder(a) - tpOrder(b) || a.getEnd() - a.getStart(sf) - (b.getEnd() - b.getStart(sf)),
  );
  for (const tn of sortedTypeAnnotations) {
    const start = tn.getStart(sf);
    const end = tn.getEnd();
    if (
      isWithinAnySpan(start, end) ||
      emittedAnnotationSpans.some((s) => start <= s.start && s.end <= end)
    ) {
      continue;
    }
    if (isSyntacticallyAnyFree(tn)) continue;
    const t = host.getTypeFromTypeNode(tn);
    if (!t || host.isErrorType(t) || !ta.containsAnyValue(t)) continue;
    if (isLocalAnyTypeNode(tn)) continue;
    emittedAnnotationSpans.push({ start, end });
    emitNode(
      "E1004",
      tn,
      "External 'any' inflow is forbidden; narrow via an explicit ': unknown' boundary",
      { kind: "external-any" },
    );
  }

  const checkOrder = (kind: ExternalAnyCheck["kind"]): number =>
    kind === "binding" || kind === "for-of" ? 1 : 0;
  const sortedExternalAny = [...externalAnyChecks].sort(
    (a, b) =>
      checkOrder(a.kind) - checkOrder(b.kind) ||
      a.node.getEnd() - b.node.getEnd() ||
      b.node.getStart(sf) - a.node.getStart(sf),
  );
  for (const item of sortedExternalAny) {
    const t = typeOf(item.node);
    if (!t) continue;
    const start = item.node.getStart(sf);
    const end = item.node.getEnd();
    if (spanOverlapsAny(start, end, e1004Spans)) continue;
    if (e5001TargetNodes.has(item.node)) continue;
    if (item.parentExpr && e5001TargetNodes.has(unwrapParens(item.parentExpr))) continue;

    // Invoking untyped `Function` (e.g. via `typeof fn === "function"` or `: Function`)
    // passes unchecked `any[]` arguments and cannot be safely quarantined behind `: unknown`.
    if (item.kind === "call" && isUntypedFunctionInvocation(item.parentExpr)) {
      emittedExternalAnyNodes.add(item.node);
      emitNode(
        "E1004",
        item.node,
        "Calling untyped 'Function' is forbidden; narrow to a typed function signature instead",
        { kind: "untyped-function" },
      );
      continue;
    }

    if (item.quarantineTarget) {
      const qt = typeOf(item.quarantineTarget);
      if (qt && host.isUnknownType(qt)) continue;
    }

    const deferMemberCheck =
      item.kind !== "param" &&
      !host.isAnyType(t) &&
      (isAccessBase(item.node) ||
        isCallCallee(item.node) ||
        isObjectDestructSource(item.node) ||
        isDestructForOfSource(item.node));
    if (deferMemberCheck) continue;

    if (item.kind === "param") {
      if (!ta.containsAnyValue(t)) continue;
    } else if (item.kind === "id" || item.kind === "shorthand") {
      if (!ta.containsAnyValue(t)) continue;
      const sym =
        item.kind === "shorthand"
          ? host.getShorthandValueSymbol(item.node)
          : host.getSymbolAtLocation(item.node);
      if (!ta.isDeclaredOutsideFile(sym, sf)) {
        // Local variable narrowed to an `any`-bearing type by an external predicate (e.g. `Array.isArray(x)` or `isExtBox(x)`).
        if (!sym || host.isEvolvingArrayType(t)) continue;
        const declType = host.getDeclaredSymbolType(sym);
        if (!declType || ta.containsAnyValue(declType)) continue;
      }
    } else if (item.kind === "call") {
      if (!ta.containsAnyValue(t)) continue;
      if (isContextualEmptyMapNew(item.node)) continue;
      if (isLocalAnyCallExpr(item.node)) continue;
      if (item.parentExpr && isLocalAnyDeclaredExpr(item.parentExpr)) continue;
    } else if (item.kind === "prop") {
      if (!ta.containsAnyValue(t)) continue;
      if (item.parentExpr && isLocalAnyDeclaredExpr(item.parentExpr)) continue;
      const propSym = host.getSymbolAtLocation(item.node);
      if (ta.isSymbolDeclaredOnlyInFile(propSym, sf)) {
        // Local property narrowed to an `any`-bearing type by an external predicate (e.g. `Array.isArray(box.val)` or `isExtBox(box.val)`).
        if (!propSym || host.isEvolvingArrayType(t)) continue;
        const declType = host.getDeclaredSymbolType(propSym);
        if (!declType || ta.containsAnyValue(declType)) continue;
      }
    } else if (item.kind === "elem") {
      if (!ta.containsAnyValue(t)) continue;
      if (item.parentExpr && isLocalAnyDeclaredExpr(item.parentExpr)) continue;
    } else if (item.kind === "await") {
      if (!ta.containsAnyValue(t)) continue;
      if (item.parentExpr && emittedExternalAnyNodes.has(unwrapParens(item.parentExpr))) continue;
      if (item.parentExpr && isLocalAnyDeclaredExpr(item.parentExpr)) continue;
    } else if (item.kind === "binding") {
      if (!ta.containsAnyValue(t)) continue;
      const be = item.node as ts.BindingElement;
      const pat = item.parentExpr;
      if (pat?.kind === SyntaxKind.ObjectBindingPattern) {
        const containerType = typeOf(pat);
        const propName = be.propertyName
          ? getStaticObjectLitPropKey(be.propertyName)
          : be.name?.kind === SyntaxKind.Identifier
            ? (be.name as ts.Identifier).text
            : undefined;
        if (containerType && propName !== undefined) {
          const propSym = host.getPropertyOfType(containerType, propName);
          if (ta.isSymbolDeclaredOnlyInFile(propSym, sf)) continue;
        }
      } else if (pat?.kind === SyntaxKind.ArrayBindingPattern) {
        const init =
          pat.parent?.kind === SyntaxKind.VariableDeclaration
            ? (pat.parent as ts.VariableDeclaration).initializer
            : undefined;
        if (init && emittedExternalAnyNodes.has(unwrapParens(init))) continue;
        if (init && isLocalAnyDeclaredExpr(init)) continue;
      }
    } else if (item.kind === "for-of") {
      if (!ta.containsAnyValue(t)) continue;
      if (item.parentExpr && emittedExternalAnyNodes.has(unwrapParens(item.parentExpr))) continue;
      if (item.parentExpr && isLocalAnyDeclaredExpr(item.parentExpr)) continue;
    }

    emittedExternalAnyNodes.add(item.node);
    emitNode(
      "E1004",
      item.node,
      "External 'any' inflow is forbidden; narrow via an explicit ': unknown' boundary",
      { kind: "external-any" },
    );
  }

  // E1004: Catch external `any` flowing through non-declaring destructuring assignments and `for..of` destructuring.
  // shortcut: non-declaring destructuring assignments and `for..of` destructuring reject external `any` anywhere in the RHS/element type rather than decomposing per property or tuple slot; bind to `: unknown` first.
  const emitDestructExternalAny = (target: Node): void => {
    if (!spanOverlapsAny(target.getStart(sf), target.getEnd(), e1004Spans)) {
      emitNode(
        "E1004",
        target,
        "External 'any' inflow is forbidden; narrow via an explicit ': unknown' boundary",
        { kind: "external-any" },
      );
    }
  };

  const skipDestructSource = (expr: Node): boolean => {
    const inner =
      expr.kind === SyntaxKind.AwaitExpression
        ? unwrapParens((expr as ts.AwaitExpression).expression)
        : expr;
    return (
      emittedExternalAnyNodes.has(expr) ||
      emittedExternalAnyNodes.has(inner) ||
      isLocalAnyDeclaredExpr(expr) ||
      isLocalAnyDeclaredExpr(inner) ||
      isLocalAnyCallExpr(inner) ||
      spanOverlapsAny(expr.getStart(sf), expr.getEnd(), e1004Spans)
    );
  };

  for (const item of destructAssignChecks) {
    const rhs = unwrapParens(item.rhs);
    if (skipDestructSource(rhs)) continue;
    if (
      item.lhs.kind === SyntaxKind.ArrayLiteralExpression &&
      rhs.kind === SyntaxKind.ArrayLiteralExpression
    ) {
      continue;
    }
    const rhsType = typeOf(item.rhs);
    if (rhsType && ta.containsAnyValue(rhsType)) {
      emitDestructExternalAny(item.lhs);
    }
  }

  for (const item of forOfDestructChecks) {
    const expr = unwrapParens(item.expr);
    if (skipDestructSource(expr)) continue;
    const iterType = typeOf(item.expr);
    if (!iterType) continue;
    const elems = item.isAwait
      ? ta.getAsyncIterableElementTypes(iterType)
      : ta.getIterableElementTypes(iterType, 0, true);
    if (elems.some((elemType) => ta.containsAnyValue(elemType))) {
      emitDestructExternalAny(item.lhs);
    }
  }
}
