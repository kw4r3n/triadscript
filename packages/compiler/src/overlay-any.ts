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
  isTypeNode,
  type Node,
  type SourceFile,
  type TsProjectHost,
  type TsSymbol,
  type Type,
  type ts,
} from "./ts-host.ts";
import { ITERATOR_DEFAULT_ANY_LIB_NAMES, getTypeAnalyzer } from "./type-analysis.ts";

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
  // shortcut: local `any` deduplication checks local symbol declaration spans and any-bearing TypeParameter
  // constraints/defaults directly without instantiating generic AST type environments.
  const emittedExternalAnyNodes = new Set<Node>();
  const emittedAnnotationSpans: { readonly start: number; readonly end: number }[] = [];
  const isWithinAnySpan = (start: number, end: number): boolean =>
    e1004Spans.some((s) => s.start <= start && end <= s.end) ||
    emittedAnnotationSpans.some((s) => s.start <= start && end <= s.end);
  const typeNodeHasAny = (tn: ts.TypeNode): boolean => {
    const t = host.getTypeFromTypeNode(tn);
    return t === undefined || ta.containsAnyValue(t) || ta.containsDirectAny(t);
  };
  const isReportedLocalTypeParam = (tp: ts.TypeParameterDeclaration): boolean =>
    (tp.constraint !== undefined && typeNodeHasAny(tp.constraint)) ||
    (tp.defaultType !== undefined && typeNodeHasAny(tp.defaultType));
  const isSymbolLocallyReportedE1004 = (sym: TsSymbol | undefined): boolean => {
    if (!sym || !ta.isSymbolDeclaredOnlyInFile(sym, sf)) return false;
    return sym.declarations.some((d) => {
      const resolved = d.resolve();
      if (!resolved) return false;
      if (resolved.kind === SyntaxKind.TypeParameter) {
        return isReportedLocalTypeParam(resolved as ts.TypeParameterDeclaration);
      }
      return (
        spanOverlapsAny(resolved.getStart(sf), resolved.getEnd(), e1004Spans) ||
        emittedAnnotationSpans.some(
          (s) => resolved.getStart(sf) <= s.start && s.end <= resolved.getEnd(),
        )
      );
    });
  };
  const isLocalAnyTypeNode = (
    tn: ts.TypeNode,
    seenSyms = new Set<number>(),
    tpLocalAnyIds?: ReadonlySet<number>,
    inCurrentSf = true,
  ): boolean => {
    if (inCurrentSf && isWithinAnySpan(tn.getStart(sf), tn.getEnd())) return true;
    if (tn.kind === SyntaxKind.ImportType) return false;
    if (tn.kind === SyntaxKind.TypeQuery) {
      const tq = tn as ts.TypeQueryNode;
      const loc = tq.exprName.kind === SyntaxKind.QualifiedName ? tq.exprName.right : tq.exprName;
      const sym = host.getSymbolAtLocation(loc);
      return isSymbolLocallyReportedE1004(sym ? host.resolveAliased(sym) : undefined);
    }
    const scanChildTypeNodes = (
      root: Node,
      nestedSeen: Set<number>,
      nestedTpIds: ReadonlySet<number> | undefined,
      curSf: boolean,
    ): { readonly hasAnyChild: boolean; readonly allLocal: boolean } => {
      let hasAnyChild = false;
      let allLocal = true;
      const walk = (cur: Node): void => {
        if (!allLocal) return;
        cur.forEachChild((child) => {
          if (!allLocal) return;
          if (isTypeNode(child)) {
            const childTn = child as ts.TypeNode;
            if (typeNodeHasAny(childTn)) {
              hasAnyChild = true;
              if (!isLocalAnyTypeNode(childTn, nestedSeen, nestedTpIds, curSf)) allLocal = false;
            }
            return;
          }
          walk(child);
        });
      };
      walk(root);
      return { hasAnyChild, allLocal };
    };
    const isLocalInterfaceOrClass = (
      clsOrIface: ts.InterfaceDeclaration | ts.ClassDeclaration,
      nestedSeen: Set<number>,
    ): boolean => {
      for (const hc of clsOrIface.heritageClauses ?? []) {
        for (const bt of hc.types) {
          const bSym = host.getSymbolAtLocation(bt.expression);
          const bResolved = bSym ? host.resolveAliased(bSym) : undefined;
          if (!bResolved || !ta.isSymbolDeclaredOnlyInFile(bResolved, sf)) return false;
          if (
            bt.typeArguments?.some(
              (a) => typeNodeHasAny(a) && !isLocalAnyTypeNode(a, nestedSeen, tpLocalAnyIds, true),
            )
          ) {
            return false;
          }
          if (!nestedSeen.has(bResolved.id)) {
            nestedSeen.add(bResolved.id);
            const ok = bResolved.declarations.every((dh) => {
              const bd = dh.resolve();
              if (!bd) return false;
              if (bd.kind === SyntaxKind.TypeAliasDeclaration) {
                return isLocalAnyTypeNode((bd as ts.TypeAliasDeclaration).type, nestedSeen, tpLocalAnyIds, true);
              }
              return (
                (bd.kind === SyntaxKind.InterfaceDeclaration ||
                  bd.kind === SyntaxKind.ClassDeclaration) &&
                isLocalInterfaceOrClass(
                  bd as ts.InterfaceDeclaration | ts.ClassDeclaration,
                  nestedSeen,
                )
              );
            });
            if (!ok) return false;
          }
        }
      }
      return clsOrIface.members.every((m) => {
        if (!scanChildTypeNodes(m, nestedSeen, tpLocalAnyIds, true).allLocal) return false;
        const typedMember = m as { readonly type?: ts.TypeNode; readonly name?: Node };
        if (!typedMember.type && typedMember.name) {
          const mSym = host.getSymbolAtLocation(typedMember.name);
          const mt = mSym ? host.getDeclaredSymbolType(mSym) : undefined;
          if (mt && ta.containsAnyValue(mt) && !isWithinAnySpan(m.getStart(sf), m.getEnd())) {
            return false;
          }
        }
        return true;
      });
    };
    if (tn.kind === SyntaxKind.TypeReference) {
      const tr = tn as ts.TypeReferenceNode;
      const loc = tr.typeName.kind === SyntaxKind.QualifiedName ? tr.typeName.right : tr.typeName;
      const rawSym = host.getSymbolAtLocation(loc);
      const sym = rawSym ? host.resolveAliased(rawSym) : undefined;
      if (!sym) return false;
      if (tpLocalAnyIds?.has(sym.id)) return true;
      if (tr.typeArguments) {
        const rawArgs = tr.typeArguments;
        const args =
          host.isPureDefaultLibrarySymbol(sym) && ITERATOR_DEFAULT_ANY_LIB_NAMES.has(sym.name)
            ? rawArgs.slice(0, 1)
            : rawArgs;
        let sawAnyArg = false;
        for (const arg of args) {
          if (typeNodeHasAny(arg)) {
            sawAnyArg = true;
            if (!isLocalAnyTypeNode(arg, seenSyms, tpLocalAnyIds, inCurrentSf)) return false;
          }
        }
        if (host.isPureDefaultLibrarySymbol(sym)) return sawAnyArg;
      }
      if (isSymbolLocallyReportedE1004(sym)) return true;
      if (!ta.isSymbolDeclaredOnlyInFile(sym, sf) || seenSyms.has(sym.id)) return false;
      seenSyms.add(sym.id);
      return sym.declarations.every((dh) => {
        const d = dh.resolve();
        if (!d) return false;
        if (d.kind === SyntaxKind.TypeParameter) {
          return isReportedLocalTypeParam(d as ts.TypeParameterDeclaration);
        }
        if (d.kind === SyntaxKind.TypeAliasDeclaration) {
          return isLocalAnyTypeNode((d as ts.TypeAliasDeclaration).type, seenSyms, tpLocalAnyIds, true);
        }
        if (d.kind === SyntaxKind.InterfaceDeclaration || d.kind === SyntaxKind.ClassDeclaration) {
          return isLocalInterfaceOrClass(
            d as ts.InterfaceDeclaration | ts.ClassDeclaration,
            seenSyms,
          );
        }
        return false;
      });
    }
    const { hasAnyChild, allLocal } = scanChildTypeNodes(tn, seenSyms, tpLocalAnyIds, inCurrentSf);
    return hasAnyChild && allLocal;
  };
  const isLocalAnyDeclaredExpr = (expr: Node): boolean => {
    const inner = unwrapParens(expr);
    if (inner.kind !== SyntaxKind.Identifier) return false;
    const sym = host.getSymbolAtLocation(inner);
    if (isSymbolLocallyReportedE1004(sym)) return true;
    if (!sym || !ta.isSymbolDeclaredOnlyInFile(sym, sf)) return false;
    return (
      sym.declarations.length > 0 &&
      sym.declarations.every((dh) => {
        const tn = (dh.resolve() as { readonly type?: ts.TypeNode } | undefined)?.type;
        return tn !== undefined && isLocalAnyTypeNode(tn);
      })
    );
  };
  const isLocalAnyCallExpr = (expr: Node): boolean => {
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
      if (retTn) return isLocalAnyTypeNode(retTn);
      return spanOverlapsAny(resolved.getStart(sf), resolved.getEnd(), e1004Spans);
    }
    const callTypeArgs = callNode.typeArguments;
    const tpDecls = (resolved as ts.SignatureDeclaration).typeParameters;
    if (!callTypeArgs?.length || !tpDecls?.length || !retTn) return false;
    const tpLocalAnyIds = new Set<number>();
    for (let i = 0; i < tpDecls.length && i < callTypeArgs.length; i++) {
      const argTn = callTypeArgs[i]!;
      if (typeNodeHasAny(argTn)) {
        if (!isLocalAnyTypeNode(argTn)) return false;
        const tpSym = host.getSymbolAtLocation(tpDecls[i]!.name);
        if (tpSym) tpLocalAnyIds.add(host.resolveAliased(tpSym).id);
      }
    }
    return tpLocalAnyIds.size > 0 && isLocalAnyTypeNode(retTn, new Set(), tpLocalAnyIds, false);
  };

  // shortcut: untyped Function detection checks direct call/new targets only; .call/.apply/.bind and Reflect.apply/construct are omitted.
  const isUntypedFunctionInvocation = (calleeExpr?: Node): boolean => {
    if (!calleeExpr) return false;
    const calleeType = typeOf(calleeExpr) ?? host.getTypeAtLocation(calleeExpr);
    return calleeType !== undefined && ta.isUntypedFunctionType(calleeType);
  };

  const sortedTypeAnnotations = [...typeAnnotationChecks].sort(
    (a, b) => a.node.getEnd() - a.node.getStart(sf) - (b.node.getEnd() - b.node.getStart(sf)),
  );
  for (const item of sortedTypeAnnotations) {
    const start = item.node.getStart(sf);
    const end = item.node.getEnd();
    if (
      isWithinAnySpan(start, end) ||
      emittedAnnotationSpans.some((s) => start <= s.start && s.end <= end)
    ) {
      continue;
    }
    const t = host.getTypeFromTypeNode(item.node);
    if (!t || host.isErrorType(t)) continue;
    if (item.directOnly ? !ta.containsDirectAny(t) : !ta.containsAnyValue(t)) continue;
    if (isLocalAnyTypeNode(item.node)) continue;
    emittedAnnotationSpans.push({ start, end });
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
        // Local variable narrowed to `any` / `any[]` by an external predicate (e.g. `Array.isArray(x)`).
        if (!sym || !ta.containsDirectAny(t) || host.isEvolvingArrayType(t)) continue;
        const declType = host.getDeclaredSymbolType(sym);
        if (!declType || ta.containsAnyValue(declType)) continue;
      }
    } else if (item.kind === "call") {
      if (!ta.containsAnyValue(t)) continue;
      if (isLocalAnyCallExpr(item.node)) continue;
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
