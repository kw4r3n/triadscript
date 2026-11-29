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
  const isWithinAnySpan = (start: number, end: number): boolean =>
    e1004Spans.some((s) => s.start <= start && end <= s.end);
  type CallAnyCtx = {
    readonly call: ts.CallExpression | ts.NewExpression | ts.TaggedTemplateExpression;
    readonly sigDecl: ts.SignatureDeclaration;
    readonly tpIndexBySymId: ReadonlyMap<number, number>;
  };
  const nodeReferencesTypeParamIds = (node: Node, tpIndexBySymId: ReadonlyMap<number, number>): boolean => {
    if (tpIndexBySymId.size === 0) return false;
    let hit = false;
    const walk = (n: Node): void => {
      if (hit) return;
      if (n.kind === SyntaxKind.TypeReference) {
        const tr = n as ts.TypeReferenceNode;
        const loc = tr.typeName.kind === SyntaxKind.QualifiedName ? tr.typeName.right : tr.typeName;
        const sym = host.getSymbolAtLocation(loc);
        const resolved = sym ? host.resolveAliased(sym) : undefined;
        if (resolved && tpIndexBySymId.has(resolved.id)) {
          hit = true;
          return;
        }
      }
      n.forEachChild(walk);
    };
    walk(node);
    return hit;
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
            if (isWithinAnySpan(r.getStart(sf), r.getEnd())) return true;
            const tn = (r as { readonly type?: ts.TypeNode }).type;
            return tn !== undefined && isLocalAnyTypeNode(tn, seenSyms);
          });
        })
      );
    }
    return false;
  };
  const isLocalAnyTypeNode = (
    tn: ts.TypeNode,
    seenSyms = new Set<number>(),
    callCtx?: CallAnyCtx,
  ): boolean => {
    if (isWithinAnySpan(tn.getStart(sf), tn.getEnd())) return true;
    const isRelevantTypeNode = (child: ts.TypeNode): boolean => {
      const t = host.getTypeFromTypeNode(child);
      return (
        t === undefined ||
        ta.containsAnyValue(t) ||
        ta.containsDirectAny(t) ||
        (callCtx !== undefined && nodeReferencesTypeParamIds(child, callCtx.tpIndexBySymId))
      );
    };
    if (tn.kind === SyntaxKind.FunctionType || tn.kind === SyntaxKind.ConstructorType) {
      const retTn = (tn as ts.FunctionTypeNode | ts.ConstructorTypeNode).type;
      return !retTn || !isRelevantTypeNode(retTn) || isLocalAnyTypeNode(retTn, seenSyms, callCtx);
    }
    if (tn.kind === SyntaxKind.TypeLiteral) {
      return (tn as ts.TypeLiteralNode).members.every((m) => {
        const mTn = (m as { readonly type?: ts.TypeNode }).type;
        return !mTn || !isRelevantTypeNode(mTn) || isLocalAnyTypeNode(mTn, seenSyms, callCtx);
      });
    }
    if (tn.kind === SyntaxKind.TypeQuery) {
      const tq = tn as ts.TypeQueryNode;
      const loc = tq.exprName.kind === SyntaxKind.QualifiedName ? tq.exprName.right : tq.exprName;
      const rawSym = host.getSymbolAtLocation(loc);
      const sym = rawSym ? host.resolveAliased(rawSym) : undefined;
      if (!sym || !ta.isSymbolDeclaredOnlyInFile(sym, sf)) return false;
      if (isSymbolLocallyReportedE1004(sym)) return true;
      const dt = host.getDeclaredSymbolType(sym);
      return dt !== undefined && ta.containsAnyValue(dt) && isLocalAnyResolvedType(dt, seenSyms);
    }
    if (tn.kind === SyntaxKind.ImportType) return false;
    if (tn.kind === SyntaxKind.IndexedAccessType) {
      const iat = tn as ts.IndexedAccessTypeNode;
      return (
        isLocalAnyTypeNode(iat.objectType, seenSyms, callCtx) &&
        (!isRelevantTypeNode(iat.indexType) || isLocalAnyTypeNode(iat.indexType, seenSyms, callCtx))
      );
    }
    if (tn.kind === SyntaxKind.TypeReference) {
      const tr = tn as ts.TypeReferenceNode;
      const loc = tr.typeName.kind === SyntaxKind.QualifiedName ? tr.typeName.right : tr.typeName;
      const rawSym = host.getSymbolAtLocation(loc);
      const sym = rawSym ? host.resolveAliased(rawSym) : undefined;
      if (!sym) return false;
      if (host.isPureDefaultLibrarySymbol(sym)) {
        const rawArgs = tr.typeArguments ?? [];
        const args = ITERATOR_DEFAULT_ANY_LIB_NAMES.has(sym.name) ? rawArgs.slice(0, 1) : rawArgs;
        let sawAnyArg = false;
        for (const arg of args) {
          if (isRelevantTypeNode(arg)) {
            sawAnyArg = true;
            if (!isLocalAnyTypeNode(arg, seenSyms, callCtx)) return false;
          }
        }
        return sawAnyArg;
      }
      if (!ta.isSymbolDeclaredOnlyInFile(sym, sf)) return false;
      if (
        tr.typeArguments?.some(
          (arg) => isRelevantTypeNode(arg) && !isLocalAnyTypeNode(arg, seenSyms, callCtx),
        )
      ) {
        return false;
      }
      if (isSymbolLocallyReportedE1004(sym)) return true;
      if (seenSyms.has(sym.id)) return true;
      seenSyms.add(sym.id);
      return sym.declarations.every((dh) => {
        const d = dh.resolve();
        if (!d) return false;
        if (isWithinAnySpan(d.getStart(sf), d.getEnd())) return true;
        if (d.kind === SyntaxKind.TypeParameter) {
          const tp = d as ts.TypeParameterDeclaration;
          if (tp.constraint) {
            const ct = host.getTypeFromTypeNode(tp.constraint);
            if (
              ct !== undefined &&
              (ta.containsAnyValue(ct) || ta.containsDirectAny(ct)) &&
              !isLocalAnyTypeNode(tp.constraint, seenSyms, callCtx)
            ) {
              return false;
            }
            if (!callCtx) return true;
          }
          if (callCtx) {
            const tpIdx = callCtx.tpIndexBySymId.get(sym.id) ?? -1;
            if (tpIdx >= 0) {
              const explicitArg = callCtx.call.typeArguments?.[tpIdx];
              if (explicitArg) {
                return (
                  !isRelevantTypeNode(explicitArg) || isLocalAnyTypeNode(explicitArg, seenSyms)
                );
              }
              if (tp.defaultType) {
                return (
                  !isRelevantTypeNode(tp.defaultType) || isLocalAnyTypeNode(tp.defaultType, seenSyms)
                );
              }
              if (
                callCtx.call.kind === SyntaxKind.CallExpression ||
                callCtx.call.kind === SyntaxKind.NewExpression
              ) {
                let sawAnyArg = false;
                for (const arg of callCtx.call.arguments ?? []) {
                  const argType = typeOf(arg) ?? host.getTypeAtLocation(arg);
                  if (argType && (ta.containsAnyValue(argType) || ta.containsDirectAny(argType))) {
                    sawAnyArg = true;
                    if (
                      !isLocalAnyDeclaredExpr(arg) &&
                      !spanOverlapsAny(arg.getStart(sf), arg.getEnd(), e1004Spans)
                    ) {
                      return false;
                    }
                  }
                }
                return sawAnyArg;
              }
              return false;
            }
          }
          return true;
        }
        if (d.kind === SyntaxKind.TypeAliasDeclaration) {
          return isLocalAnyTypeNode((d as ts.TypeAliasDeclaration).type, seenSyms, callCtx);
        }
        if (d.kind === SyntaxKind.InterfaceDeclaration || d.kind === SyntaxKind.ClassDeclaration) {
          const dt = host.getTypeFromTypeNode(tn);
          return dt !== undefined && isLocalAnyResolvedType(dt, seenSyms);
        }
        return false;
      });
    }
    let hasChildTypeNode = false;
    let allChildrenLocal = true;
    const walkChildTypeNodes = (cur: Node): void => {
      if (!allChildrenLocal) return;
      cur.forEachChild((child) => {
        if (!allChildrenLocal) return;
        if (isTypeNode(child)) {
          hasChildTypeNode = true;
          const childTn = child as ts.TypeNode;
          if (isRelevantTypeNode(childTn) && !isLocalAnyTypeNode(childTn, seenSyms, callCtx)) {
            allChildrenLocal = false;
          }
          return;
        }
        walkChildTypeNodes(child);
      });
    };
    walkChildTypeNodes(tn);
    return hasChildTypeNode && allChildrenLocal;
  };
  const isLocalAnyDeclaredExpr = (expr: Node): boolean => {
    const inner = unwrapParens(expr);
    if (inner.kind !== SyntaxKind.Identifier) return false;
    const sym = host.getSymbolAtLocation(inner);
    if (!sym || !ta.isSymbolDeclaredOnlyInFile(sym, sf)) return false;
    if (isSymbolLocallyReportedE1004(sym)) return true;
    const declType = host.getDeclaredSymbolType(sym);
    if (!declType || !ta.containsAnyValue(declType)) return false;
    if (
      sym.declarations.length > 0 &&
      sym.declarations.every((dh) => {
        const r = dh.resolve();
        const tn = (r as { readonly type?: ts.TypeNode } | undefined)?.type;
        return tn !== undefined && isLocalAnyTypeNode(tn);
      })
    ) {
      return true;
    }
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
  const emittedAnnotationSpans: { readonly start: number; readonly end: number }[] = [];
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
        if (resolved) {
          const retTn = (resolved as { readonly type?: ts.TypeNode }).type;
          if (retTn) {
            const sig = resolved as ts.SignatureDeclaration;
            const tpIndexBySymId = new Map<number, number>();
            (sig.typeParameters ?? []).forEach((tp, idx) => {
              const s = host.getSymbolAtLocation(tp.name);
              if (s) tpIndexBySymId.set(s.id, idx);
            });
            const callCtx: CallAnyCtx = {
              call: item.node as ts.CallExpression | ts.NewExpression | ts.TaggedTemplateExpression,
              sigDecl: sig,
              tpIndexBySymId,
            };
            if (isLocalAnyTypeNode(retTn, new Set(), callCtx)) continue;
          } else if (spanOverlapsAny(resolved.getStart(sf), resolved.getEnd(), e1004Spans)) {
            continue;
          }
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
