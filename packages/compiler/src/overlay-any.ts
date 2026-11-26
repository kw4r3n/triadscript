// Stage 1A external-any inflow, destructuring-any, for-of destructuring-any, and untyped Function invocation checks (E1004).
import {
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
  readonly ambientBaseId?: ts.Identifier;
}

export interface ForOfDestructCheck {
  readonly lhs: Node;
  readonly expr: Node;
  readonly isAwait: boolean;
}

export interface RunExternalAnyChecksParams {
  readonly host: TsProjectHost;
  readonly sf: SourceFile;
  readonly emitNode: EmitNodeFn;
  readonly typeOf: (n: Node) => Type | undefined;
  readonly e1004Spans: readonly { start: number; end: number }[];
  readonly e5001TargetNodes: ReadonlySet<Node>;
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
  const isLocalAnyDeclaredExpr = (expr: Node): boolean => {
    const inner = unwrapParens(expr);
    if (inner.kind !== SyntaxKind.Identifier) return false;
    const sym = host.getSymbolAtLocation(inner);
    if (!sym || !ta.isSymbolDeclaredOnlyInFile(sym, sf)) return false;
    if (isSymbolLocallyReportedE1004(sym)) return true;
    const declType = host.getDeclaredSymbolType(sym);
    if (!declType || !ta.containsAnyValue(declType)) return false;
    return (
      isSymbolLocallyReportedE1004(declType.getAliasSymbol()) ||
      isSymbolLocallyReportedE1004(declType.getSymbol())
    );
  };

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
      } else if (innerCallee.kind === SyntaxKind.ElementAccessExpression) {
        const ea = innerCallee as ts.ElementAccessExpression;
        const argType = typeOf(ea.argumentExpression) ?? host.getTypeAtLocation(ea.argumentExpression);
        if (
          argType &&
          ta
            .getStringLiteralValues(argType)
            .some((m) => m === "call" || m === "apply" || m === "bind")
        ) {
          const recvType = typeOf(ea.expression) ?? host.getTypeAtLocation(ea.expression);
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

  const checkOrder = (kind: (typeof externalAnyChecks)[number]["kind"]): number =>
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
      if (host.getResolvedCallSourcePath(item.node) === sf.path) continue;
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
        const propName =
          !be.propertyName && be.name?.kind === SyntaxKind.Identifier
            ? (be.name as ts.Identifier).text
            : be.propertyName &&
                (be.propertyName.kind === SyntaxKind.Identifier ||
                  be.propertyName.kind === SyntaxKind.StringLiteral ||
                  be.propertyName.kind === SyntaxKind.NoSubstitutionTemplateLiteral)
              ? (
                  be.propertyName as
                    | ts.Identifier
                    | ts.StringLiteral
                    | ts.NoSubstitutionTemplateLiteral
                ).text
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

  // E1004: Catch external `any` flowing through destructuring assignments (e.g. `({ a } = extObj)`).
  const getDestructObjectPropTypes = (
    prop: ts.ObjectLiteralElementLike,
    rhsType: Type,
    destructuredKeys: Set<string>,
  ): readonly Type[] => {
    if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
      const sp = prop as ts.ShorthandPropertyAssignment;
      if (sp.name.kind !== SyntaxKind.Identifier) return [];
      const key = (sp.name as ts.Identifier).text;
      destructuredKeys.add(key);
      return ta.getExternalPropertyTypes(rhsType, key, sf);
    }
    if (prop.kind === SyntaxKind.PropertyAssignment) {
      const name = (prop as ts.PropertyAssignment).name;
      if (
        name.kind === SyntaxKind.Identifier ||
        name.kind === SyntaxKind.StringLiteral ||
        name.kind === SyntaxKind.NoSubstitutionTemplateLiteral
      ) {
        const key = (name as ts.Identifier | ts.StringLiteral | ts.NoSubstitutionTemplateLiteral).text;
        destructuredKeys.add(key);
        return ta.getExternalPropertyTypes(rhsType, key, sf);
      }
      if (name.kind === SyntaxKind.NumericLiteral) {
        const key = String(Number((name as ts.NumericLiteral).text));
        destructuredKeys.add(key);
        return ta.getExternalPropertyTypes(rhsType, key, sf);
      }
      if (name.kind === SyntaxKind.ComputedPropertyName) {
        const ct = typeOf((name as ts.ComputedPropertyName).expression);
        if (ct) {
          const staticKey = ta.getStaticPropertyKey(ct);
          if (staticKey !== undefined) destructuredKeys.add(staticKey);
          return ta.getExternalComputedPropertyTypes(rhsType, ct, sf);
        }
      }
    }
    return [];
  };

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

  const checkDestructObjectPropTarget = (
    prop: ts.ObjectLiteralElementLike,
    propTypes: readonly Type[],
  ): void => {
    for (const propType of propTypes) {
      if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
        const sym = host.getShorthandValueSymbol(prop);
        const targetType = (sym ? host.getDeclaredSymbolType(sym) : undefined) ?? typeOf(prop);
        if (targetType && host.isUnknownType(targetType)) continue;
        if (ta.containsAnyValue(propType)) {
          emitDestructExternalAny(prop);
        }
      } else if (prop.kind === SyntaxKind.PropertyAssignment) {
        checkDestructAssignExternalAny((prop as ts.PropertyAssignment).initializer, propType, prop);
      }
    }
  };

  const checkArraySliceObjectDestruct = (
    objLit: ts.ObjectLiteralExpression,
    rhsType: Type,
    startIndex: number,
  ): void => {
    const destructuredIndices = new Set<number>();
    const spreadProps: ts.SpreadAssignment[] = [];
    for (const prop of objLit.properties) {
      if (prop.kind === SyntaxKind.SpreadAssignment) {
        spreadProps.push(prop as ts.SpreadAssignment);
        continue;
      }
      if (e5001TargetNodes.has(prop)) continue;
      let staticKey: string | undefined;
      if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
        const sp = prop as ts.ShorthandPropertyAssignment;
        if (sp.name.kind === SyntaxKind.Identifier) staticKey = (sp.name as ts.Identifier).text;
      } else if (prop.kind === SyntaxKind.PropertyAssignment) {
        const name = (prop as ts.PropertyAssignment).name;
        if (
          name.kind === SyntaxKind.Identifier ||
          name.kind === SyntaxKind.StringLiteral ||
          name.kind === SyntaxKind.NoSubstitutionTemplateLiteral
        ) {
          staticKey = (name as ts.Identifier | ts.StringLiteral | ts.NoSubstitutionTemplateLiteral)
            .text;
        } else if (name.kind === SyntaxKind.NumericLiteral) {
          staticKey = String(Number((name as ts.NumericLiteral).text));
        } else if (name.kind === SyntaxKind.ComputedPropertyName) {
          const ct = typeOf((name as ts.ComputedPropertyName).expression);
          if (ct) staticKey = ta.getStaticPropertyKey(ct);
        }
      }
      if (staticKey === "length") continue;
      if (staticKey !== undefined) {
        const relIdx = Number(staticKey);
        if (Number.isInteger(relIdx) && relIdx >= 0 && String(relIdx) === staticKey) {
          destructuredIndices.add(relIdx);
          checkDestructObjectPropTarget(
            prop,
            ta.getIterableElementTypes(rhsType, startIndex + relIdx, false),
          );
          continue;
        }
      }
      checkDestructObjectPropTarget(prop, ta.getIterableElementTypes(rhsType, startIndex, true));
    }
    for (const sp of spreadProps) {
      if (e5001TargetNodes.has(sp)) continue;
      const restTarget = unwrapParens(sp.expression);
      const restType = typeOf(restTarget);
      if (restType && host.isUnknownType(restType)) continue;
      if (ta.hasIterableAnyOutsideIndices(rhsType, startIndex, destructuredIndices)) {
        emitDestructExternalAny(sp);
      }
    }
  };

  const checkDestructAssignExternalAny = (
    lhsNode: Node,
    rhsType: Type | undefined,
    reportNode?: Node,
    tupleOffset = 0,
  ): void => {
    const inner = unwrapParens(lhsNode);
    if (
      inner.kind === SyntaxKind.BinaryExpression &&
      (inner as ts.BinaryExpression).operatorToken.kind === SyntaxKind.EqualsToken
    ) {
      const b = inner as ts.BinaryExpression;
      if (rhsType) checkDestructAssignExternalAny(b.left, rhsType, reportNode, tupleOffset);
      const defRhs = unwrapParens(b.right);
      if (
        !emittedExternalAnyNodes.has(defRhs) &&
        !(
          defRhs.kind === SyntaxKind.AwaitExpression &&
          emittedExternalAnyNodes.has(unwrapParens((defRhs as ts.AwaitExpression).expression))
        ) &&
        !isLocalAnyDeclaredExpr(defRhs) &&
        !spanOverlapsAny(defRhs.getStart(sf), defRhs.getEnd(), e1004Spans)
      ) {
        checkDestructAssignExternalAny(b.left, typeOf(b.right), reportNode, tupleOffset);
      }
      return;
    }
    if (inner.kind === SyntaxKind.ObjectLiteralExpression) {
      if (rhsType && host.isAnyType(rhsType)) {
        emitDestructExternalAny(reportNode ?? inner);
        return;
      }
      const destructuredKeys = new Set<string>();
      const spreadProps: ts.SpreadAssignment[] = [];
      for (const prop of (inner as ts.ObjectLiteralExpression).properties) {
        if (prop.kind === SyntaxKind.SpreadAssignment) {
          spreadProps.push(prop as ts.SpreadAssignment);
          continue;
        }
        if (e5001TargetNodes.has(prop)) continue;
        const propTypes = rhsType ? getDestructObjectPropTypes(prop, rhsType, destructuredKeys) : [];
        if (propTypes.length > 0) {
          checkDestructObjectPropTarget(prop, propTypes);
        } else if (prop.kind === SyntaxKind.PropertyAssignment) {
          // Even when the outer property is local/non-external, descend to inspect nested defaults (e.g. `({ a: { bad: x } = extObj } = outer)`).
          checkDestructAssignExternalAny((prop as ts.PropertyAssignment).initializer, undefined, prop);
        }
      }
      if (rhsType) {
        for (const sp of spreadProps) {
          if (e5001TargetNodes.has(sp)) continue;
          const restTarget = unwrapParens(sp.expression);
          const restType = typeOf(restTarget);
          if (restType && host.isUnknownType(restType)) continue;
          if (ta.hasExternalAnyOutsideKeys(rhsType, destructuredKeys, sf)) {
            emitDestructExternalAny(sp);
          }
        }
      }
      return;
    }
    if (inner.kind === SyntaxKind.ArrayLiteralExpression) {
      if (rhsType && host.isAnyType(rhsType)) {
        emitDestructExternalAny(reportNode ?? inner);
        return;
      }
      const els = (inner as ts.ArrayLiteralExpression).elements;
      for (let i = 0; i < els.length; i++) {
        const el = els[i]!;
        if (el.kind === SyntaxKind.OmittedExpression) continue;
        if (el.kind === SyntaxKind.SpreadElement) {
          const spreadTarget = unwrapParens((el as ts.SpreadElement).expression);
          if (spreadTarget.kind === SyntaxKind.ArrayLiteralExpression) {
            checkDestructAssignExternalAny(spreadTarget, rhsType, undefined, tupleOffset + i);
          } else if (spreadTarget.kind === SyntaxKind.ObjectLiteralExpression) {
            if (rhsType) {
              checkArraySliceObjectDestruct(
                spreadTarget as ts.ObjectLiteralExpression,
                rhsType,
                tupleOffset + i,
              );
            }
          } else if (rhsType) {
            for (const restElemType of ta.getIterableElementTypes(rhsType, tupleOffset + i, true)) {
              checkDestructAssignExternalAny(spreadTarget, restElemType);
            }
          }
          continue;
        }
        const elemTypes = rhsType ? ta.getIterableElementTypes(rhsType, tupleOffset + i, false) : [];
        if (elemTypes.length > 0) {
          for (const elemType of elemTypes) {
            checkDestructAssignExternalAny(el, elemType);
          }
        } else {
          checkDestructAssignExternalAny(el, undefined);
        }
      }
      return;
    }
    if (!rhsType) return;
    // Leaf assignment target (Identifier, PropertyAccessExpression, ElementAccessExpression, etc.)
    const targetType = typeOf(inner);
    if (targetType && host.isUnknownType(targetType)) return;
    if (ta.containsAnyValue(rhsType)) {
      emitDestructExternalAny(reportNode ?? inner);
    }
  };

  for (const item of destructAssignChecks) {
    const rhs = unwrapParens(item.rhs);
    if (
      emittedExternalAnyNodes.has(rhs) ||
      (rhs.kind === SyntaxKind.AwaitExpression &&
        emittedExternalAnyNodes.has(unwrapParens((rhs as ts.AwaitExpression).expression))) ||
      isLocalAnyDeclaredExpr(rhs) ||
      spanOverlapsAny(rhs.getStart(sf), rhs.getEnd(), e1004Spans)
    ) {
      continue;
    }
    if (
      item.lhs.kind === SyntaxKind.ArrayLiteralExpression &&
      rhs.kind === SyntaxKind.ArrayLiteralExpression
    ) {
      continue;
    }
    checkDestructAssignExternalAny(item.lhs, typeOf(item.rhs));
  }

  for (const item of forOfDestructChecks) {
    const expr = unwrapParens(item.expr);
    if (
      emittedExternalAnyNodes.has(expr) ||
      (expr.kind === SyntaxKind.AwaitExpression &&
        emittedExternalAnyNodes.has(unwrapParens((expr as ts.AwaitExpression).expression))) ||
      isLocalAnyDeclaredExpr(expr) ||
      spanOverlapsAny(expr.getStart(sf), expr.getEnd(), e1004Spans)
    ) {
      continue;
    }
    const iterType = typeOf(item.expr);
    if (!iterType) continue;
    const elems = item.isAwait
      ? ta.getAsyncIterableElementTypes(iterType)
      : ta.getIterableElementTypes(iterType, 0, true);
    for (const elemType of elems) {
      checkDestructAssignExternalAny(item.lhs, elemType);
    }
  }
}
