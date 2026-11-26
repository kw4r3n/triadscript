// Stage 1C AST value-flow mutable variance checks (E2005).
import {
  flattenFreshArrayElements,
  getStaticObjectLitPropKey,
  isAsyncFn,
  isPrimitiveLiteralExpr,
  scanLeadingLayerDirective,
  unwrapParens,
  type EmitFn,
  type Layer,
} from "./ast-utils.ts";
import {
  SyntaxKind,
  type Node,
  type SourceFile,
  type TsProjectHost,
  type Type,
  type ts,
} from "./ts-host.ts";
import { STRICT_PRIMITIVE_OR_NEVER_FLAGS, getTypeAnalyzer } from "./type-analysis.ts";
import { getVarianceAnalyzer, type VarianceViolation } from "./variance.ts";

export interface VarianceExprTargetCheck {
  readonly expr: Node;
  readonly targetTypeNode: ts.TypeNode;
}

export interface VarianceNodeTargetCheck {
  readonly expr: Node;
  readonly targetNode: Node;
}

export interface VarianceLhsAssignCheck {
  readonly lhs: Node;
  readonly rhs: Node;
}

export interface VarianceDestructAssignCheck {
  readonly lhs: Node;
  readonly rhs: Node;
}

export interface VarianceForOfCheck {
  readonly lhs: Node;
  readonly expr: Node;
  readonly isAwait: boolean;
}

export interface VarianceReturnCheck {
  readonly expr: Node;
  readonly fn: ts.FunctionLikeDeclaration;
  readonly isAsync: boolean;
}

export interface VarianceYieldCheck {
  readonly expr: Node;
  readonly isStar: boolean;
  readonly isAsync: boolean;
  readonly fn: ts.FunctionLikeDeclaration;
}

interface RunVarianceChecksParams {
  readonly host: TsProjectHost;
  readonly sf: SourceFile;
  readonly fileLayer: Layer;
  readonly emit: EmitFn;
  readonly typeOf: (n: Node) => Type | undefined;
  readonly varianceExprTargetChecks: readonly VarianceExprTargetCheck[];
  readonly varianceNodeTargetChecks: readonly VarianceNodeTargetCheck[];
  readonly varianceLhsAssignChecks: readonly VarianceLhsAssignCheck[];
  readonly varianceDestructAssignChecks: readonly VarianceDestructAssignCheck[];
  readonly varianceForOfChecks: readonly VarianceForOfCheck[];
  readonly varianceClassHeritageChecks: readonly (ts.ClassDeclaration | ts.ClassExpression)[];
  readonly varianceCallChecks: readonly (ts.CallExpression | ts.NewExpression)[];
  readonly varianceReturnChecks: readonly VarianceReturnCheck[];
  readonly varianceYieldChecks: readonly VarianceYieldCheck[];
}

type VarianceEmitContext = "assignment" | "contravariant-param" | "override";

function formatVarianceMessage(
  v: VarianceViolation,
  context: VarianceEmitContext,
): { readonly message: string; readonly contextTag: "direct" | "contravariant-param" | "override" | "nested" } {
  if (v.kind === "owned-struct-readonly") {
    const contextTag =
      context === "override"
        ? "override"
        : context === "contravariant-param" || v.position === "contravariant-param"
          ? "contravariant-param"
          : v.position === "nested"
            ? "nested"
            : "direct";
    const fieldDesc = v.field ? ` '${v.field}'` : "";
    return {
      contextTag,
      message: `Cannot strip 'readonly' from OwnedStruct field${fieldDesc} ('${v.source}' as '${v.target}'); keep the field 'readonly' on the target`,
    };
  }
  const label = v.kind === "mutable-tuple-covariance" ? "mutable tuple" : "mutable array";
  if (context === "override") {
    const kindDesc =
      v.position === "contravariant-param"
        ? "contravariant parameter override/implementation"
        : "covariant override/implementation";
    return {
      contextTag: "override",
      message: `Unsound ${kindDesc} of ${label} '${v.source}' for '${v.target}'; match the base/interface type or declare it 'readonly'`,
    };
  }
  if (context === "contravariant-param" || v.position === "contravariant-param") {
    return {
      contextTag: "contravariant-param",
      message: `Unsound contravariant parameter of ${label} '${v.source}' for '${v.target}'; widen the parameter to 'readonly' or match the element type`,
    };
  }
  if (v.position === "nested") {
    return {
      contextTag: "nested",
      message: `Unsound nested covariant use of ${label} '${v.source}' as '${v.target}'; make the nested array/tuple 'readonly' or copy the inner elements`,
    };
  }
  return {
    contextTag: "direct",
    message: `Unsound covariant use of ${label} '${v.source}' as '${v.target}'; use 'readonly' on the target or copy with '[...]'`,
  };
}

export function runVarianceChecks(params: RunVarianceChecksParams): void {
  const {
    host,
    sf,
    fileLayer,
    emit,
    typeOf,
    varianceExprTargetChecks,
    varianceNodeTargetChecks,
    varianceLhsAssignChecks,
    varianceDestructAssignChecks,
    varianceForOfChecks,
    varianceClassHeritageChecks,
    varianceCallChecks,
    varianceReturnChecks,
    varianceYieldChecks,
  } = params;

  const ta = getTypeAnalyzer(host);
  const va = getVarianceAnalyzer(host);

  const isInStrictOrRtBody = (node: Node): boolean => {
    if (fileLayer !== "managed") return true;
    let cur: Node | undefined = node;
    while (cur && cur !== sf) {
      if (cur.kind === SyntaxKind.FunctionDeclaration && cur.parent === sf) {
        const fd = cur as ts.FunctionDeclaration;
        if (fd.body && scanLeadingLayerDirective(fd.body.statements) !== undefined) return true;
      }
      cur = cur.parent;
    }
    return false;
  };

  const emittedVarianceSpans = new Set<string>();
  const extraReturnTargets = new Map<Node, Type[]>();
  const addExtraReturnTarget = (fnNode: Node, target: Type): void => {
    let arr = extraReturnTargets.get(fnNode);
    if (!arr) {
      arr = [];
      extraReturnTargets.set(fnNode, arr);
    }
    if (!arr.some((t) => t.id === target.id)) arr.push(target);
  };

  const emitVariance = (
    node: Node,
    v: VarianceViolation,
    context: VarianceEmitContext = "assignment",
  ): void => {
    // Strict/rt bodies check OwnedStruct readonly stripping in strict-body-state.ts (marking errorFns).
    if (v.kind === "owned-struct-readonly" && isInStrictOrRtBody(node)) return;
    const start = node.getStart(sf);
    const end = node.getEnd();
    const key = `${start}:${end}`;
    if (emittedVarianceSpans.has(key)) return;
    emittedVarianceSpans.add(key);
    const { message, contextTag } = formatVarianceMessage(v, context);
    emit("E2005", start, end, message, {
      kind: v.kind,
      context: contextTag,
      ...(v.field ? { field: v.field } : {}),
      source: v.source,
      target: v.target,
    });
  };

  const checkSpreadElemVariance = (
    spreadNode: ts.SpreadElement,
    elemTargets: readonly Type[],
    spreadType: Type,
    index: number,
    isRest: boolean,
  ): void => {
    for (const sElem of ta.getIterableElementTypes(spreadType, index, isRest)) {
      for (const te of elemTargets) {
        const v = va.findMutableVarianceViolation(sElem, te);
        if (v) {
          emitVariance(spreadNode, v);
          return;
        }
      }
    }
  };

  const getObjPropTargets = (mt: Type, name: ts.PropertyName): readonly Type[] => {
    const staticKey = getStaticObjectLitPropKey(name);
    if (staticKey !== undefined) return va.getTargetPropertyTypes(mt, staticKey);
    if (name.kind === SyntaxKind.ComputedPropertyName) {
      const kt = host.getTypeAtLocation((name as ts.ComputedPropertyName).expression);
      return kt ? va.getTargetComputedPropertyTypes(mt, kt) : [];
    }
    return [];
  };

  const checkObjSpreadExpr = (
    sp: ts.SpreadAssignment,
    expr: Node,
    mt: Type,
    excluded: ReadonlySet<string>,
    stripNullish = false,
  ): void => {
    const inner = unwrapParens(expr);
    if (inner.kind === SyntaxKind.SatisfiesExpression) {
      checkObjSpreadExpr(sp, (inner as ts.SatisfiesExpression).expression, mt, excluded, stripNullish);
      return;
    }
    if (inner.kind === SyntaxKind.ConditionalExpression) {
      const c = inner as ts.ConditionalExpression;
      checkObjSpreadExpr(sp, c.whenTrue, mt, excluded, stripNullish);
      checkObjSpreadExpr(sp, c.whenFalse, mt, excluded, stripNullish);
      return;
    }
    if (inner.kind === SyntaxKind.BinaryExpression) {
      const b = inner as ts.BinaryExpression;
      if (b.operatorToken.kind === SyntaxKind.CommaToken) {
        checkObjSpreadExpr(sp, b.right, mt, excluded, stripNullish);
        return;
      }
      if (b.operatorToken.kind === SyntaxKind.QuestionQuestionToken) {
        checkObjSpreadExpr(sp, b.left, mt, excluded, true);
        checkObjSpreadExpr(sp, b.right, mt, excluded, stripNullish);
        return;
      }
    }
    if (inner.kind === SyntaxKind.ObjectLiteralExpression) {
      checkObjLitProperties((inner as ts.ObjectLiteralExpression).properties, mt, excluded);
      return;
    }
    let spreadType = host.getTypeAtLocation(inner);
    if (!spreadType) return;
    if (stripNullish) spreadType = host.getNonNullableType(spreadType);
    const v = va.findMutableVarianceViolation(spreadType, mt, excluded);
    if (v) emitVariance(sp, v);
  };

  const checkContextualFn = (
    fn: ts.MethodDeclaration | ts.ArrowFunction | ts.FunctionExpression,
    fnType: Type | undefined,
    targetType: Type,
  ): void => {
    const fnIsAsync = isAsyncFn(fn);
    for (const ctxFn of va.getContextualFunctionTargets(targetType, fnType)) {
      for (let k = 0; k < fn.parameters.length; k++) {
        const p = fn.parameters[k]!;
        if (!p.type) continue;
        const inlineParamType = host.getTypeFromTypeNode(p.type);
        const ctxParamType = k < ctxFn.params.length ? ctxFn.params[k] : ctxFn.restElem;
        if (inlineParamType && ctxParamType) {
          const v = va.findMutableVarianceViolation(ctxParamType, inlineParamType);
          if (v) emitVariance(p, v, "contravariant-param");
        }
      }
      if (ctxFn.returnType) {
        const effRet = fnIsAsync ? va.unwrapPromiseType(ctxFn.returnType) : ctxFn.returnType;
        if (
          fn.kind === SyntaxKind.ArrowFunction &&
          (fn as ts.ArrowFunction).body.kind !== SyntaxKind.Block
        ) {
          checkValueFlow((fn as ts.ArrowFunction).body, effRet, false, fnIsAsync);
        } else if (va.containsMutableArrayOrTuple(effRet)) {
          addExtraReturnTarget(fn, effRet);
        }
      }
    }
  };

  const checkObjLitProperties = (
    props: readonly ts.ObjectLiteralElementLike[],
    mt: Type,
    inheritedExcluded?: ReadonlySet<string>,
  ): void => {
    // Track static property keys overwritten after each index so `{ ...src, xs: fresh }` ignores `src.xs`.
    const overwrittenAfter: Set<string>[] = Array.from({ length: props.length }, () => new Set<string>());
    const trailingKeys = new Set<string>(inheritedExcluded);
    for (let i = props.length - 1; i >= 0; i--) {
      overwrittenAfter[i] = new Set(trailingKeys);
      const p = props[i]!;
      if (p.kind === SyntaxKind.ShorthandPropertyAssignment) {
        const sp = p as ts.ShorthandPropertyAssignment;
        if (sp.name.kind === SyntaxKind.Identifier) trailingKeys.add((sp.name as ts.Identifier).text);
      } else if (
        p.kind === SyntaxKind.PropertyAssignment ||
        p.kind === SyntaxKind.MethodDeclaration ||
        p.kind === SyntaxKind.GetAccessor ||
        p.kind === SyntaxKind.SetAccessor
      ) {
        const key = getStaticObjectLitPropKey(
          (
            p as
              | ts.PropertyAssignment
              | ts.MethodDeclaration
              | ts.GetAccessorDeclaration
              | ts.SetAccessorDeclaration
          ).name,
        );
        if (key !== undefined) trailingKeys.add(key);
      }
    }
    for (let i = 0; i < props.length; i++) {
      const prop = props[i]!;
      const excl = overwrittenAfter[i]!;
      if (prop.kind === SyntaxKind.PropertyAssignment) {
        const pa = prop as ts.PropertyAssignment;
        const staticKey = getStaticObjectLitPropKey(pa.name);
        if (staticKey !== undefined && excl.has(staticKey)) continue;
        for (const pt of getObjPropTargets(mt, pa.name)) {
          checkValueFlow(pa.initializer, pt);
        }
      } else if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
        const sp = prop as ts.ShorthandPropertyAssignment;
        if (sp.name.kind === SyntaxKind.Identifier) {
          const nameText = (sp.name as ts.Identifier).text;
          if (excl.has(nameText)) continue;
          const valType = typeOf(sp) ?? host.getTypeAtLocation(sp);
          if (valType) {
            for (const pt of va.getTargetPropertyTypes(mt, nameText)) {
              const v = va.findMutableVarianceViolation(valType, pt);
              if (v) {
                emitVariance(sp, v);
                break;
              }
            }
          }
        }
      } else if (prop.kind === SyntaxKind.MethodDeclaration) {
        const md = prop as ts.MethodDeclaration;
        const staticKey = getStaticObjectLitPropKey(md.name);
        if (staticKey !== undefined && excl.has(staticKey)) continue;
        const mdType = host.getTypeAtLocation(md);
        for (const pt of getObjPropTargets(mt, md.name)) {
          checkContextualFn(md, mdType, pt);
        }
      } else if (prop.kind === SyntaxKind.GetAccessor) {
        const ga = prop as ts.GetAccessorDeclaration;
        const staticKey = getStaticObjectLitPropKey(ga.name);
        if (staticKey !== undefined && excl.has(staticKey)) continue;
        for (const pt of getObjPropTargets(mt, ga.name)) {
          if (va.containsMutableArrayOrTuple(pt)) {
            addExtraReturnTarget(ga, pt);
          }
        }
      } else if (prop.kind === SyntaxKind.SpreadAssignment) {
        const sp = prop as ts.SpreadAssignment;
        checkObjSpreadExpr(sp, sp.expression, mt, excl);
      }
    }
  };

  const checkValueFlow = (
    expr: Node,
    targetType: Type,
    stripSourceNullish = false,
    unwrapSourcePromise = false,
  ): void => {
    if (!va.containsMutableArrayOrTuple(targetType)) return;
    const inner = unwrapParens(expr);

    if (inner.kind === SyntaxKind.SatisfiesExpression) {
      checkValueFlow(
        (inner as ts.SatisfiesExpression).expression,
        targetType,
        stripSourceNullish,
        unwrapSourcePromise,
      );
      return;
    }
    if (inner.kind === SyntaxKind.ConditionalExpression) {
      const c = inner as ts.ConditionalExpression;
      checkValueFlow(c.whenTrue, targetType, stripSourceNullish, unwrapSourcePromise);
      checkValueFlow(c.whenFalse, targetType, stripSourceNullish, unwrapSourcePromise);
      return;
    }
    if (inner.kind === SyntaxKind.BinaryExpression) {
      const b = inner as ts.BinaryExpression;
      if (b.operatorToken.kind === SyntaxKind.CommaToken) {
        checkValueFlow(b.right, targetType, stripSourceNullish, unwrapSourcePromise);
        return;
      }
      if (b.operatorToken.kind === SyntaxKind.QuestionQuestionToken) {
        checkValueFlow(b.left, targetType, true, unwrapSourcePromise);
        checkValueFlow(b.right, targetType, stripSourceNullish, unwrapSourcePromise);
        return;
      }
    }

    if (inner.kind === SyntaxKind.ArrayLiteralExpression) {
      const litType = typeOf(inner) ?? host.getTypeAtLocation(inner);
      const matchedTargets = litType ? va.getMatchingUnionTargets(litType, targetType) : [targetType];
      const flatEls = flattenFreshArrayElements((inner as ts.ArrayLiteralExpression).elements);
      for (const mt of matchedTargets) {
        if (!va.containsMutableArrayOrTuple(mt)) continue;
        // shortcut: trailing fixed elements after a spread in variadic tuple literals are not individually aligned.
        let idx = 0;
        let sawSpread = false;
        for (const el of flatEls) {
          if (el.kind === SyntaxKind.OmittedExpression) {
            idx++;
            continue;
          }
          if (el.kind === SyntaxKind.SpreadElement) {
            const sp = el as ts.SpreadElement;
            const spreadType = host.getTypeAtLocation(sp.expression);
            if (spreadType) {
              const fixedLen = !sawSpread ? va.getFixedTupleLength(spreadType) : undefined;
              if (fixedLen !== undefined) {
                for (let k = 0; k < fixedLen; k++) {
                  checkSpreadElemVariance(
                    sp,
                    va.getTargetArrayElementTypes(mt, idx + k, false),
                    spreadType,
                    k,
                    false,
                  );
                }
                idx += fixedLen;
                continue;
              }
              checkSpreadElemVariance(
                sp,
                va.getTargetArrayElementTypes(mt, idx, true),
                spreadType,
                0,
                true,
              );
            }
            sawSpread = true;
            continue;
          }
          for (const te of va.getTargetArrayElementTypes(mt, idx, sawSpread)) {
            checkValueFlow(el, te);
          }
          idx++;
        }
      }
      return;
    }

    if (inner.kind === SyntaxKind.ObjectLiteralExpression) {
      const litType = typeOf(inner) ?? host.getTypeAtLocation(inner);
      const matchedTargets = litType ? va.getMatchingUnionTargets(litType, targetType) : [targetType];
      const props = (inner as ts.ObjectLiteralExpression).properties;
      for (const mt of matchedTargets) {
        if (!va.containsMutableArrayOrTuple(mt)) continue;
        checkObjLitProperties(props, mt);
      }
      return;
    }

    if (inner.kind === SyntaxKind.ArrowFunction || inner.kind === SyntaxKind.FunctionExpression) {
      const fn = inner as ts.ArrowFunction | ts.FunctionExpression;
      checkContextualFn(fn, typeOf(fn) ?? host.getTypeAtLocation(fn), targetType);
      return;
    }

    if (inner.kind === SyntaxKind.CallExpression || inner.kind === SyntaxKind.NewExpression) {
      const callOrNew = inner as ts.CallExpression | ts.NewExpression;
      const args = callOrNew.arguments;
      if (args && args.length === 1 && args[0]!.kind !== SyntaxKind.SpreadElement) {
        const freshBuiltin = va.getFreshBuiltinContainerTarget(
          callOrNew,
          targetType,
          unwrapSourcePromise,
        );
        if (freshBuiltin) {
          const arg0 = unwrapParens(args[0]!);
          if (freshBuiltin.kind === "promise") {
            checkValueFlow(arg0, freshBuiltin.target, false, true);
            return;
          }
          if (freshBuiltin.kind === "set" && arg0.kind === SyntaxKind.ArrayLiteralExpression) {
            for (const el of flattenFreshArrayElements(
              (arg0 as ts.ArrayLiteralExpression).elements,
            )) {
              if (el.kind === SyntaxKind.OmittedExpression) continue;
              if (el.kind === SyntaxKind.SpreadElement) {
                const sp = el as ts.SpreadElement;
                const st = host.getTypeAtLocation(sp.expression);
                if (st) checkSpreadElemVariance(sp, [freshBuiltin.elemTarget], st, 0, true);
              } else {
                checkValueFlow(el, freshBuiltin.elemTarget);
              }
            }
            return;
          }
          if (freshBuiltin.kind === "map" && arg0.kind === SyntaxKind.ArrayLiteralExpression) {
            const entries = flattenFreshArrayElements(
              (arg0 as ts.ArrayLiteralExpression).elements,
            );
            let allTupleLiterals = true;
            for (const ent of entries) {
              const innerEnt = unwrapParens(ent);
              if (innerEnt.kind !== SyntaxKind.ArrayLiteralExpression) {
                allTupleLiterals = false;
                break;
              }
              const pair = (innerEnt as ts.ArrayLiteralExpression).elements;
              if (pair.some((p) => p.kind === SyntaxKind.SpreadElement)) {
                allTupleLiterals = false;
                break;
              }
              if (pair[0] && freshBuiltin.keyTarget) checkValueFlow(pair[0], freshBuiltin.keyTarget);
              if (pair[1] && freshBuiltin.valTarget) checkValueFlow(pair[1], freshBuiltin.valTarget);
            }
            if (allTupleLiterals) return;
          }
        }
      }
    }

    let srcType = typeOf(inner) ?? host.getTypeAtLocation(inner);
    if (!srcType) return;
    if (stripSourceNullish) srcType = host.getNonNullableType(srcType);
    const candidates = unwrapSourcePromise ? ta.unwrapAwaitedTypes(srcType) : [srcType];
    for (const cand of candidates) {
      const violation = va.findMutableVarianceViolation(cand, targetType);
      if (violation) {
        emitVariance(inner, violation);
        return;
      }
    }
  };

  for (const item of varianceExprTargetChecks) {
    const targetType = host.getTypeFromTypeNode(item.targetTypeNode);
    if (targetType) checkValueFlow(item.expr, targetType);
  }

  for (const item of varianceNodeTargetChecks) {
    const targetType = typeOf(item.targetNode) ?? host.getTypeAtLocation(item.targetNode);
    if (targetType) checkValueFlow(item.expr, targetType);
  }

  for (const item of varianceLhsAssignChecks) {
    const targetType = va.getDeclaredTargetType(item.lhs);
    if (targetType) checkValueFlow(item.rhs, targetType);
  }

  const checkDestructAssignVariance = (
    lhsNode: Node,
    rhsType: Type | undefined,
    rhsExpr?: Node,
  ): void => {
    const inner = unwrapParens(lhsNode);
    if (
      inner.kind === SyntaxKind.BinaryExpression &&
      (inner as ts.BinaryExpression).operatorToken.kind === SyntaxKind.EqualsToken
    ) {
      const b = inner as ts.BinaryExpression;
      checkDestructAssignVariance(b.left, rhsType, rhsExpr);
      const leftInner = unwrapParens(b.left);
      if (
        leftInner.kind === SyntaxKind.ObjectLiteralExpression ||
        leftInner.kind === SyntaxKind.ArrayLiteralExpression
      ) {
        checkDestructAssignVariance(
          b.left,
          typeOf(b.right) ?? host.getTypeAtLocation(b.right),
          b.right,
        );
      } else {
        const defTarget = va.getDeclaredTargetType(b.left);
        if (defTarget) checkValueFlow(b.right, defTarget);
      }
      return;
    }
    if (inner.kind === SyntaxKind.ObjectLiteralExpression) {
      const objProps = (inner as ts.ObjectLiteralExpression).properties;
      const destructuredKeys = new Set<string>();
      for (const prop of objProps) {
        if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
          const sp = prop as ts.ShorthandPropertyAssignment;
          if (sp.name.kind === SyntaxKind.Identifier) {
            destructuredKeys.add((sp.name as ts.Identifier).text);
          }
        } else if (prop.kind === SyntaxKind.PropertyAssignment) {
          const key = getStaticObjectLitPropKey((prop as ts.PropertyAssignment).name);
          if (key !== undefined) destructuredKeys.add(key);
        }
      }
      for (const prop of objProps) {
        if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
          const sp = prop as ts.ShorthandPropertyAssignment;
          const targetSym = host.getShorthandValueSymbol(sp);
          const targetType = targetSym ? host.getDeclaredSymbolType(targetSym) : undefined;
          if (targetType && sp.objectAssignmentInitializer) {
            checkValueFlow(sp.objectAssignmentInitializer, targetType);
          }
          if (targetType && rhsType && sp.name.kind === SyntaxKind.Identifier) {
            for (const propType of va.getTargetPropertyTypes(
              rhsType,
              (sp.name as ts.Identifier).text,
            )) {
              const v = va.findMutableVarianceViolation(propType, targetType);
              if (v) {
                emitVariance(sp, v);
                break;
              }
            }
          }
        } else if (prop.kind === SyntaxKind.PropertyAssignment) {
          const pa = prop as ts.PropertyAssignment;
          if (!rhsType) {
            checkDestructAssignVariance(pa.initializer, undefined);
            continue;
          }
          const propTypes = getObjPropTargets(rhsType, pa.name);
          if (propTypes.length === 0) {
            checkDestructAssignVariance(pa.initializer, undefined);
          } else {
            for (const pt of propTypes) checkDestructAssignVariance(pa.initializer, pt);
          }
        } else if (prop.kind === SyntaxKind.SpreadAssignment && rhsType) {
          const sp = prop as ts.SpreadAssignment;
          const restExpr = unwrapParens(sp.expression);
          const restTarget = va.getDeclaredTargetType(restExpr);
          if (restTarget && va.containsMutableArrayOrTuple(restTarget)) {
            const v = va.findMutableVarianceViolation(rhsType, restTarget, destructuredKeys);
            if (v) emitVariance(restExpr, v);
          }
        }
      }
      return;
    }
    if (inner.kind === SyntaxKind.ArrayLiteralExpression) {
      const rhsArr =
        rhsExpr && unwrapParens(rhsExpr).kind === SyntaxKind.ArrayLiteralExpression
          ? (unwrapParens(rhsExpr) as ts.ArrayLiteralExpression)
          : undefined;
      const els = (inner as ts.ArrayLiteralExpression).elements;
      for (let i = 0; i < els.length; i++) {
        const el = els[i]!;
        if (el.kind === SyntaxKind.OmittedExpression) continue;
        if (el.kind === SyntaxKind.SpreadElement) {
          if (rhsType) {
            const spExpr = unwrapParens((el as ts.SpreadElement).expression);
            // shortcut: nested pattern inside array-rest assignment (`[, ...{ 0: x }]` / `[, ...[x]]`) is not variance-checked.
            if (
              spExpr.kind !== SyntaxKind.ArrayLiteralExpression &&
              spExpr.kind !== SyntaxKind.ObjectLiteralExpression
            ) {
              const restTargetType = va.getDeclaredTargetType(spExpr);
              if (restTargetType && va.containsMutableArrayOrTuple(restTargetType)) {
                const targetElems = va.getTargetArrayElementTypes(restTargetType, 0, true);
                for (const sElem of ta.getIterableElementTypes(rhsType, i, true)) {
                  for (const te of targetElems) {
                    const v = va.findMutableVarianceViolation(sElem, te);
                    if (v) {
                      emitVariance(spExpr, v);
                      break;
                    }
                  }
                }
              }
            }
          }
          continue;
        }
        const matchedRhsEl =
          rhsArr &&
          i < rhsArr.elements.length &&
          !rhsArr.elements.slice(0, i + 1).some((re) => re.kind === SyntaxKind.SpreadElement)
            ? rhsArr.elements[i]
            : undefined;
        if (matchedRhsEl && matchedRhsEl.kind !== SyntaxKind.OmittedExpression) {
          const elInner = unwrapParens(el);
          if (
            elInner.kind !== SyntaxKind.ObjectLiteralExpression &&
            elInner.kind !== SyntaxKind.ArrayLiteralExpression &&
            !(
              elInner.kind === SyntaxKind.BinaryExpression &&
              (elInner as ts.BinaryExpression).operatorToken.kind === SyntaxKind.EqualsToken
            )
          ) {
            const targetType = va.getDeclaredTargetType(elInner);
            if (targetType) checkValueFlow(matchedRhsEl, targetType);
            continue;
          }
          checkDestructAssignVariance(el, host.getTypeAtLocation(matchedRhsEl), matchedRhsEl);
          continue;
        }
        if (rhsType) {
          for (const elemType of ta.getIterableElementTypes(rhsType, i, false)) {
            checkDestructAssignVariance(el, elemType);
          }
        }
      }
      return;
    }
    if (!rhsType) return;
    const targetType = va.getDeclaredTargetType(inner);
    if (!targetType) return;
    const v = va.findMutableVarianceViolation(rhsType, targetType);
    if (v) emitVariance(inner, v);
  };

  for (const item of varianceDestructAssignChecks) {
    checkDestructAssignVariance(item.lhs, typeOf(item.rhs) ?? host.getTypeAtLocation(item.rhs), item.rhs);
  }

  for (const item of varianceForOfChecks) {
    const iterType = typeOf(item.expr) ?? host.getTypeAtLocation(item.expr);
    if (!iterType) continue;
    const elems = item.isAwait
      ? ta.getAsyncIterableElementTypes(iterType)
      : ta.getIterableElementTypes(iterType, 0, true);
    for (const elemType of elems) {
      checkDestructAssignVariance(item.lhs, elemType);
    }
  }

  const isAlwaysPrimitiveOp = (op: SyntaxKind): boolean => {
    switch (op) {
      case SyntaxKind.PlusToken:
      case SyntaxKind.MinusToken:
      case SyntaxKind.AsteriskToken:
      case SyntaxKind.AsteriskAsteriskToken:
      case SyntaxKind.SlashToken:
      case SyntaxKind.PercentToken:
      case SyntaxKind.LessThanToken:
      case SyntaxKind.LessThanEqualsToken:
      case SyntaxKind.GreaterThanToken:
      case SyntaxKind.GreaterThanEqualsToken:
      case SyntaxKind.EqualsEqualsToken:
      case SyntaxKind.ExclamationEqualsToken:
      case SyntaxKind.EqualsEqualsEqualsToken:
      case SyntaxKind.ExclamationEqualsEqualsToken:
      case SyntaxKind.AmpersandToken:
      case SyntaxKind.BarToken:
      case SyntaxKind.CaretToken:
      case SyntaxKind.LessThanLessThanToken:
      case SyntaxKind.GreaterThanGreaterThanToken:
      case SyntaxKind.GreaterThanGreaterThanGreaterThanToken:
      case SyntaxKind.InKeyword:
      case SyntaxKind.InstanceOfKeyword:
        return true;
      default:
        return false;
    }
  };

  const isSkippableFlowValue = (expr: Node): boolean => {
    const inner = unwrapParens(expr);
    if (isPrimitiveLiteralExpr(inner)) return true;
    switch (inner.kind) {
      case SyntaxKind.PrefixUnaryExpression:
      case SyntaxKind.PostfixUnaryExpression:
      case SyntaxKind.TypeOfExpression:
      case SyntaxKind.VoidExpression:
        return true;
      case SyntaxKind.SatisfiesExpression:
      case SyntaxKind.ConditionalExpression:
      case SyntaxKind.ArrayLiteralExpression:
      case SyntaxKind.ObjectLiteralExpression:
      case SyntaxKind.ArrowFunction:
      case SyntaxKind.FunctionExpression:
      case SyntaxKind.NewExpression:
        return false;
      case SyntaxKind.BinaryExpression: {
        const op = (inner as ts.BinaryExpression).operatorToken.kind;
        if (isAlwaysPrimitiveOp(op)) return true;
        if (op === SyntaxKind.CommaToken || op === SyntaxKind.QuestionQuestionToken) return false;
        break;
      }
    }
    const t = typeOf(inner);
    if (!t) return false;
    if ((t.flags & STRICT_PRIMITIVE_OR_NEVER_FLAGS) !== 0) return true;
    return !host.isAnyType(t) && !va.containsMutableArrayOrTuple(t);
  };

  for (const call of varianceCallChecks) {
    const innerCallee = unwrapParens(call.expression);
    const hasMemberReceiver =
      call.kind === SyntaxKind.CallExpression &&
      (innerCallee.kind === SyntaxKind.PropertyAccessExpression ||
        innerCallee.kind === SyntaxKind.ElementAccessExpression);
    const recvExpr = hasMemberReceiver
      ? (innerCallee as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression
      : undefined;
    const includeThis = recvExpr !== undefined && !isSkippableFlowValue(recvExpr);
    const args = call.arguments ?? [];
    const { thisTarget, argTargets } = va.getCallVarianceTargets(
      call,
      args,
      includeThis,
      isSkippableFlowValue,
    );

    if (recvExpr && thisTarget) {
      checkValueFlow(recvExpr, thisTarget);
    }
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      const t = argTargets[i];
      if (!t) continue;
      if (t.kind === "normal") {
        checkValueFlow(arg, t.target);
      } else if (t.kind === "spread-rest") {
        if (va.containsMutableArrayOrTuple(t.elemTarget)) {
          const sp = arg as ts.SpreadElement;
          const spreadType = host.getTypeAtLocation(sp.expression);
          if (spreadType) checkSpreadElemVariance(sp, [t.elemTarget], spreadType, 0, true);
        }
      } else if (t.kind === "spread-fixed") {
        const sp = arg as ts.SpreadElement;
        const spreadType = host.getTypeAtLocation(sp.expression);
        if (spreadType) {
          for (let k = 0; k < t.elemTargets.length; k++) {
            const te = t.elemTargets[k];
            if (te && va.containsMutableArrayOrTuple(te)) {
              checkSpreadElemVariance(sp, [te], spreadType, k, false);
            }
          }
        }
      }
    }
  }

  for (const cls of varianceClassHeritageChecks) {
    const heritage = va.getClassHeritageInfo(cls);
    const checkedMemberNames = new Set<string>();
    if (heritage.baseTypes.length > 0) {
      const checkOverride = (
        reportNode: Node,
        memberName: string,
        derivedType: Type | undefined,
        isSetter = false,
      ): void => {
        if (!derivedType) return;
        for (const bt of heritage.baseTypes) {
          const baseProp = host.getPropertyOfType(bt, memberName);
          if (!baseProp) continue;
          if (isSetter) {
            if (!va.containsMutableArrayOrTuple(derivedType)) continue;
            // shortcut: concrete setter overrides only (generic base setter type parameters are not substituted).
            const baseSetterType =
              va.getSetterParamTypeOfSymbol(baseProp) ?? host.getDeclaredSymbolType(baseProp);
            if (!baseSetterType) continue;
            const v = va.findMutableVarianceViolation(baseSetterType, derivedType);
            if (v) {
              emitVariance(reportNode, v, "override");
              return;
            }
            continue;
          }
          const baseType = host.getDeclaredSymbolType(baseProp);
          if (!baseType || !va.containsMutableArrayOrTuple(baseType)) continue;
          const v = va.findMutableVarianceViolation(derivedType, baseType);
          if (v) {
            emitVariance(reportNode, v, "override");
            return;
          }
        }
      };
      for (const member of cls.members) {
        if (member.kind === SyntaxKind.Constructor) {
          const ctor = member as ts.ConstructorDeclaration;
          for (const p of ctor.parameters) {
            const isParamProp = !!p.modifiers?.some(
              (m) =>
                m.kind === SyntaxKind.PublicKeyword ||
                m.kind === SyntaxKind.ProtectedKeyword ||
                m.kind === SyntaxKind.PrivateKeyword ||
                m.kind === SyntaxKind.ReadonlyKeyword,
            );
            if (!isParamProp || p.name.kind !== SyntaxKind.Identifier) continue;
            const pName = (p.name as ts.Identifier).text;
            checkedMemberNames.add(pName);
            checkOverride(p, pName, host.getTypeAtLocation(p));
          }
          continue;
        }
        const isStatic = !!(
          member as { readonly modifiers?: readonly ts.ModifierLike[] }
        ).modifiers?.some((m) => m.kind === SyntaxKind.StaticKeyword);
        if (isStatic) continue;
        if (
          member.kind === SyntaxKind.PropertyDeclaration ||
          member.kind === SyntaxKind.MethodDeclaration ||
          member.kind === SyntaxKind.GetAccessor
        ) {
          const m = member as
            | ts.PropertyDeclaration
            | ts.MethodDeclaration
            | ts.GetAccessorDeclaration;
          const key = getStaticObjectLitPropKey(m.name);
          if (key !== undefined) {
            checkedMemberNames.add(key);
            checkOverride(m, key, host.getTypeAtLocation(m));
          }
        } else if (member.kind === SyntaxKind.SetAccessor) {
          const sa = member as ts.SetAccessorDeclaration;
          const key = getStaticObjectLitPropKey(sa.name);
          const param = sa.parameters[0];
          if (key !== undefined && param) {
            checkedMemberNames.add(key);
            checkOverride(sa, key, host.getTypeAtLocation(param), true);
          }
        }
      }
    }
    for (const hv of va.getClassInheritedViolations(heritage, checkedMemberNames)) {
      emitVariance(hv.reportNode, hv.violation, "override");
    }
  }

  const returnTargetCache = new Map<ts.FunctionLikeDeclaration, Type | null>();
  for (const item of varianceReturnChecks) {
    let target = returnTargetCache.get(item.fn);
    if (target === undefined) {
      target = va.getFunctionReturnTarget(item.fn, item.isAsync) ?? null;
      returnTargetCache.set(item.fn, target);
    }
    if (target) checkValueFlow(item.expr, target, false, item.isAsync);
    for (const extraTarget of extraReturnTargets.get(item.fn) ?? []) {
      checkValueFlow(item.expr, extraTarget, false, item.isAsync);
    }
  }

  const yieldTargetCache = new Map<ts.FunctionLikeDeclaration, Type | null>();
  for (const item of varianceYieldChecks) {
    let target = yieldTargetCache.get(item.fn);
    if (target === undefined) {
      target = va.getGeneratorYieldTarget(item.fn) ?? null;
      yieldTargetCache.set(item.fn, target);
    }
    if (!target || !va.containsMutableArrayOrTuple(target)) continue;
    if (item.isStar) {
      const srcType = host.getTypeAtLocation(item.expr);
      if (srcType) {
        const elems = item.isAsync
          ? ta.getAsyncIterableElementTypes(srcType)
          : ta.getIterableElementTypes(srcType, 0, true);
        for (const sElem of elems) {
          const v = va.findMutableVarianceViolation(sElem, target);
          if (v) {
            emitVariance(item.expr, v);
            break;
          }
        }
      }
    } else {
      checkValueFlow(item.expr, target, false, item.isAsync);
    }
  }
}
