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

export interface TypeAnnotationAnyCheck {
  readonly node: ts.TypeNode;
  readonly directOnly: boolean;
}

interface RunExternalAnyChecksParams {
  readonly host: TsProjectHost;
  readonly sf: SourceFile;
  readonly emitNode: EmitNodeFn;
  readonly typeOf: (n: Node) => Type | undefined;
  readonly e1004Spans: readonly { start: number; end: number }[];
  readonly e5001TargetNodes: ReadonlySet<Node>;
  readonly typeAnnotationChecks: readonly TypeAnnotationAnyCheck[];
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
  const emittedExternalAnyNodes = new Set<Node>();
  const isSymbolLocallyReportedE1004 = (sym: TsSymbol | undefined): boolean => {
    if (!sym || !ta.isSymbolDeclaredOnlyInFile(sym, sf)) return false;
    return sym.declarations.some((d) => {
      const resolved = d.resolve();
      return (
        resolved !== undefined &&
        spanOverlapsAny(resolved.getStart(sf), resolved.getEnd(), e1004Spans)
      );
    });
  };
  const unwrapTypeNode = (tn: ts.TypeNode): ts.TypeNode => {
    let cur = tn;
    while (true) {
      if (cur.kind === SyntaxKind.ParenthesizedType) {
        cur = (cur as ts.ParenthesizedTypeNode).type;
      } else if (cur.kind === SyntaxKind.TypeOperator) {
        cur = (cur as ts.TypeOperatorNode).type;
      } else if (cur.kind === SyntaxKind.NamedTupleMember) {
        cur = (cur as ts.NamedTupleMember).type;
      } else if (cur.kind === SyntaxKind.OptionalType || cur.kind === SyntaxKind.RestType) {
        cur = (cur as ts.OptionalTypeNode | ts.RestTypeNode).type;
      } else {
        return cur;
      }
    }
  };
  const isLocalAnyResolvedType = (declType: Type, seenSyms = new Set<number>()): boolean => {
    if (
      isSymbolLocallyReportedE1004(declType.getAliasSymbol()) ||
      isSymbolLocallyReportedE1004(declType.getSymbol())
    ) {
      return true;
    }
    const typeSym = declType.getSymbol() ?? declType.getAliasSymbol();
    if (
      (declType.isClassOrInterface() || (declType.flags & TypeFlags.Object) !== 0) &&
      ta.isSymbolDeclaredOnlyInFile(typeSym, sf)
    ) {
      const props = host.checker.getPropertiesOfType(declType);
      return (
        props.length > 0 &&
        props.every((p) => {
          if (!ta.isSymbolDeclaredOnlyInFile(p, sf)) return false;
          const pt = host.getDeclaredSymbolType(p);
          if (!pt || !ta.containsAnyValue(pt)) return true;
          return p.declarations.some((d) => {
            const r = d.resolve();
            if (!r) return false;
            if (spanOverlapsAny(r.getStart(sf), r.getEnd(), e1004Spans)) return true;
            const tn = (r as { readonly type?: ts.TypeNode }).type;
            return tn !== undefined && isLocalAnyTypeNode(tn, seenSyms);
          });
        })
      );
    }
    return false;
  };
  const isLocalAnyTypeNode = (tn: ts.TypeNode, seenSyms = new Set<number>()): boolean => {
    if (spanOverlapsAny(tn.getStart(sf), tn.getEnd(), e1004Spans)) return true;
    const inner = unwrapTypeNode(tn);
    if (inner !== tn && isLocalAnyTypeNode(inner, seenSyms)) return true;
    if (inner.kind === SyntaxKind.ArrayType) {
      return isLocalAnyTypeNode((inner as ts.ArrayTypeNode).elementType, seenSyms);
    }
    if (inner.kind === SyntaxKind.TupleType) {
      return (inner as ts.TupleTypeNode).elements.every((el) => {
        const t = host.getTypeFromTypeNode(el);
        return !t || !ta.containsAnyValue(t) || isLocalAnyTypeNode(el, seenSyms);
      });
    }
    if (inner.kind === SyntaxKind.UnionType || inner.kind === SyntaxKind.IntersectionType) {
      return (inner as ts.UnionTypeNode | ts.IntersectionTypeNode).types.every((m) => {
        const t = host.getTypeFromTypeNode(m);
        return !t || !ta.containsAnyValue(t) || isLocalAnyTypeNode(m, seenSyms);
      });
    }
    if (inner.kind === SyntaxKind.TypeLiteral) {
      return (inner as ts.TypeLiteralNode).members.every((m) => {
        const mTn = (m as { readonly type?: ts.TypeNode }).type;
        if (!mTn) return true;
        const t = host.getTypeFromTypeNode(mTn);
        return !t || !ta.containsAnyValue(t) || isLocalAnyTypeNode(mTn, seenSyms);
      });
    }
    if (inner.kind === SyntaxKind.TypeReference) {
      const tr = inner as ts.TypeReferenceNode;
      const loc = tr.typeName.kind === SyntaxKind.QualifiedName ? tr.typeName.right : tr.typeName;
      const rawSym = host.getSymbolAtLocation(loc);
      const sym = rawSym ? host.resolveAliased(rawSym) : undefined;
      if (!sym || !ta.isSymbolDeclaredOnlyInFile(sym, sf)) return false;
      if (
        tr.typeArguments?.some((arg) => {
          const at = host.getTypeFromTypeNode(arg);
          return at !== undefined && ta.containsAnyValue(at) && !isLocalAnyTypeNode(arg, seenSyms);
        })
      ) {
        return false;
      }
      if (isSymbolLocallyReportedE1004(sym)) return true;
      if (seenSyms.has(sym.id)) return true;
      seenSyms.add(sym.id);
      return sym.declarations.every((dh) => {
        const d = dh.resolve();
        if (!d) return false;
        if (spanOverlapsAny(d.getStart(sf), d.getEnd(), e1004Spans)) return true;
        if (d.kind === SyntaxKind.TypeAliasDeclaration) {
          return isLocalAnyTypeNode((d as ts.TypeAliasDeclaration).type, seenSyms);
        }
        if (d.kind === SyntaxKind.InterfaceDeclaration || d.kind === SyntaxKind.ClassDeclaration) {
          const dt = host.getTypeFromTypeNode(inner);
          return dt !== undefined && isLocalAnyResolvedType(dt, seenSyms);
        }
        return false;
      });
    }
    return false;
  };
  const isLocalAnyDeclaredExpr = (expr: Node): boolean => {
    const inner = unwrapParens(expr);
    if (inner.kind !== SyntaxKind.Identifier) return false;
    const sym = host.getSymbolAtLocation(inner);
    if (!sym || !ta.isSymbolDeclaredOnlyInFile(sym, sf)) return false;
    if (isSymbolLocallyReportedE1004(sym)) return true;
    const declType = host.getDeclaredSymbolType(sym);
    if (!declType || !ta.containsAnyValue(declType)) return false;
    return isLocalAnyResolvedType(declType);
  };

  // shortcut: only direct `.call`/`.apply`/`.bind` and `Reflect.apply`/`Reflect.construct`, not dynamic `u[k]`.
  const isUntypedFunctionInvocation = (callNode: Node, calleeExpr?: Node): boolean => {
    if (calleeExpr) {
      const calleeType = typeOf(calleeExpr) ?? host.getTypeAtLocation(calleeExpr);
      if (calleeType && ta.isUntypedFunctionType(calleeType)) return true;
    }
    if (callNode.kind === SyntaxKind.CallExpression) {
      const call = callNode as ts.CallExpression;
      const innerCallee = unwrapParens(call.expression);
      if (innerCallee.kind === SyntaxKind.PropertyAccessExpression) {
        const pa = innerCallee as ts.PropertyAccessExpression;
        if (pa.name.text === "call" || pa.name.text === "apply" || pa.name.text === "bind") {
          const recvType = typeOf(pa.expression) ?? host.getTypeAtLocation(pa.expression);
          if (recvType && ta.isUntypedFunctionType(recvType)) return true;
        }
      }
      if (ta.isReflectApplyOrConstruct(call)) {
        const firstArg = call.arguments[0];
        if (firstArg) {
          const arg0Type = typeOf(firstArg) ?? host.getTypeAtLocation(firstArg);
          if (arg0Type && ta.isUntypedFunctionType(arg0Type)) return true;
        }
      }
    }
    return false;
  };

  const sortedTypeAnnotations = [...typeAnnotationChecks].sort(
    (a, b) => a.node.getEnd() - a.node.getStart(sf) - (b.node.getEnd() - b.node.getStart(sf)),
  );
  for (const item of sortedTypeAnnotations) {
    const start = item.node.getStart(sf);
    const end = item.node.getEnd();
    if (spanOverlapsAny(start, end, e1004Spans)) continue;
    const t = host.getTypeFromTypeNode(item.node);
    if (!t || host.isErrorType(t)) continue;
    if (item.directOnly ? !ta.containsDirectAny(t) : !ta.containsAnyValue(t)) continue;
    if (isLocalAnyTypeNode(item.node)) continue;
    emitNode(
      "E1004",
      item.node,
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

    // Invoking untyped `Function` (e.g. via `typeof fn === "function"` or `(() => {}).constructor`)
    // passes unchecked `any[]` arguments and cannot be safely quarantined behind `: unknown`.
    if (item.kind === "call" && isUntypedFunctionInvocation(item.node, item.parentExpr)) {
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
        // Local variable narrowed to `any` / `any[]` by an external predicate (e.g. `Array.isArray(x)`).
        if (!sym || !ta.containsDirectAny(t) || host.isEvolvingArrayType(t)) continue;
        const declType = host.getDeclaredSymbolType(sym);
        if (!declType || ta.containsAnyValue(declType)) continue;
      }
    } else if (item.kind === "call") {
      if (!ta.containsAnyValue(t)) continue;
      const sigDecl = host.checker.getResolvedSignature(item.node)?.declaration;
      if (sigDecl?.path === sf.path) {
        const resolved = sigDecl.resolve();
        if (resolved && spanOverlapsAny(resolved.getStart(sf), resolved.getEnd(), e1004Spans)) {
          continue;
        }
      }
      if (item.parentExpr && isLocalAnyDeclaredExpr(item.parentExpr)) continue;
    } else if (item.kind === "prop") {
      if (!ta.containsAnyValue(t)) continue;
      if (item.parentExpr && isLocalAnyDeclaredExpr(item.parentExpr)) continue;
      const propSym = host.getSymbolAtLocation(item.node);
      if (ta.isSymbolDeclaredOnlyInFile(propSym, sf)) {
        // Local property narrowed to `any` / `any[]` by an external predicate (e.g. `Array.isArray(box.val)`).
        if (!propSym || !ta.containsDirectAny(t) || host.isEvolvingArrayType(t)) continue;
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

  const skipDestructSource = (expr: Node): boolean =>
    emittedExternalAnyNodes.has(expr) ||
    (expr.kind === SyntaxKind.AwaitExpression &&
      emittedExternalAnyNodes.has(unwrapParens((expr as ts.AwaitExpression).expression))) ||
    isLocalAnyDeclaredExpr(expr) ||
    spanOverlapsAny(expr.getStart(sf), expr.getEnd(), e1004Spans);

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
