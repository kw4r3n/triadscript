// Stage 1C AST value-flow mutable variance (E2005) and restricted Math/JSON/@triad/core upcast checks.
import {
  flattenFreshArrayElements,
  getStaticObjectLitPropKey,
  isAsyncFn,
  unwrapParens,
  type EmitFn,
} from "./ast-utils.ts";
import {
  SyntaxKind,
  type Node,
  type SourceFile,
  type TsProjectHost,
  type Type,
  type ts,
} from "./ts-host.ts";
import { getTypeAnalyzer, type TriadCorePrimitive } from "./type-analysis.ts";
import {
  getVarianceAnalyzer,
  type RestrictedUpcastViolation,
  type VarianceViolation,
} from "./variance.ts";

export interface RunVarianceAndUpcastChecksParams {
  readonly host: TsProjectHost;
  readonly sf: SourceFile;
  readonly emit: EmitFn;
  readonly emitAmbient: (targetNode: Node, label: string, idStart?: number) => void;
  readonly emitCoreMemberValueRef: (
    kind: TriadCorePrimitive,
    targetNode: Node,
    reason: string,
  ) => boolean;
  readonly typeOf: (n: Node) => Type | undefined;
  readonly varianceExprTargetChecks: readonly {
    expr: Node;
    targetTypeNode: ts.TypeNode;
    isSatisfies?: boolean;
  }[];
  readonly varianceNodeTargetChecks: readonly { expr: Node; targetNode: Node }[];
  readonly varianceLhsAssignChecks: readonly { lhs: Node; rhs: Node }[];
  readonly varianceDestructAssignChecks: readonly { lhs: Node; rhs: Node }[];
  readonly varianceForOfChecks: readonly { lhs: Node; expr: Node; isAwait: boolean }[];
  readonly varianceClassHeritageChecks: readonly (ts.ClassDeclaration | ts.ClassExpression)[];
  readonly varianceInterfaceHeritageChecks: readonly ts.InterfaceDeclaration[];
  readonly varianceCallChecks: readonly (ts.CallExpression | ts.NewExpression)[];
  readonly varianceTaggedTemplateChecks: readonly ts.TaggedTemplateExpression[];
  readonly varianceReturnChecks: readonly {
    expr: Node;
    fn: ts.FunctionLikeDeclaration;
    isAsync: boolean;
  }[];
  readonly varianceYieldChecks: readonly {
    expr: Node;
    isStar: boolean;
    isAsync: boolean;
    fn: ts.FunctionLikeDeclaration;
  }[];
}

type VarianceEmitContext = "assignment" | "contravariant-param" | "override";

function formatVarianceMessage(
  v: VarianceViolation,
  context: VarianceEmitContext,
): { readonly message: string; readonly contextTag: "direct" | "contravariant-param" | "override" | "nested" } {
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

export function runVarianceAndUpcastChecks(params: RunVarianceAndUpcastChecksParams): void {
  const {
    host,
    sf,
    emit,
    emitAmbient,
    emitCoreMemberValueRef,
    typeOf,
    varianceExprTargetChecks,
    varianceNodeTargetChecks,
    varianceLhsAssignChecks,
    varianceDestructAssignChecks,
    varianceForOfChecks,
    varianceClassHeritageChecks,
    varianceInterfaceHeritageChecks,
    varianceCallChecks,
    varianceTaggedTemplateChecks,
    varianceReturnChecks,
    varianceYieldChecks,
  } = params;

  const ta = getTypeAnalyzer(host);
  const va = getVarianceAnalyzer(host);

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
    const start = node.getStart(sf);
    const end = node.getEnd();
    const key = `${start}:${end}`;
    if (emittedVarianceSpans.has(key)) return;
    emittedVarianceSpans.add(key);
    const { message, contextTag } = formatVarianceMessage(v, context);
    emit("E2005", start, end, message, {
      kind: v.kind,
      context: contextTag,
      source: v.source,
      target: v.target,
    });
  };

  const emittedRestrictedUpcastSpans = new Set<string>();
  const emitRestrictedUpcast = (node: Node, v: RestrictedUpcastViolation): void => {
    const start = node.getStart(sf);
    const end = node.getEnd();
    const key = `${start}:${end}`;
    if (emittedRestrictedUpcastSpans.has(key)) return;
    emittedRestrictedUpcastSpans.add(key);
    if (v.kind === "ambient") {
      emitAmbient(node, `${v.owner}.${v.member}`);
    } else {
      emitCoreMemberValueRef(
        v.primitive,
        node,
        "cannot be upcast or exposed from '@triad/core' via structural subtyping",
      );
    }
  };

  const checkSpreadElemVariance = (
    spreadNode: ts.SpreadElement,
    elemTargets: readonly Type[],
    spreadType: Type,
    index: number,
    isRest: boolean,
    checkRestricted = false,
  ): void => {
    for (const sElem of ta.getIterableElementTypes(spreadType, index, isRest)) {
      for (const te of elemTargets) {
        const v = va.findMutableVarianceViolation(sElem, te);
        if (v) {
          emitVariance(spreadNode, v);
          return;
        }
        if (checkRestricted) {
          const ru = va.findRestrictedValueUpcast(sElem, te);
          if (ru) {
            emitRestrictedUpcast(spreadNode, ru);
            return;
          }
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
    isSatisfies = false,
  ): void => {
    const inner = unwrapParens(expr);
    if (inner.kind === SyntaxKind.SatisfiesExpression) {
      checkObjSpreadExpr(
        sp,
        (inner as ts.SatisfiesExpression).expression,
        mt,
        excluded,
        stripNullish,
        isSatisfies,
      );
      return;
    }
    if (inner.kind === SyntaxKind.ConditionalExpression) {
      const c = inner as ts.ConditionalExpression;
      checkObjSpreadExpr(sp, c.whenTrue, mt, excluded, stripNullish, isSatisfies);
      checkObjSpreadExpr(sp, c.whenFalse, mt, excluded, stripNullish, isSatisfies);
      return;
    }
    if (inner.kind === SyntaxKind.BinaryExpression) {
      const b = inner as ts.BinaryExpression;
      if (b.operatorToken.kind === SyntaxKind.CommaToken) {
        checkObjSpreadExpr(sp, b.right, mt, excluded, stripNullish, isSatisfies);
        return;
      }
      if (b.operatorToken.kind === SyntaxKind.QuestionQuestionToken) {
        checkObjSpreadExpr(sp, b.left, mt, excluded, true, isSatisfies);
        checkObjSpreadExpr(sp, b.right, mt, excluded, stripNullish, isSatisfies);
        return;
      }
    }
    if (inner.kind === SyntaxKind.ObjectLiteralExpression) {
      checkObjLitProperties((inner as ts.ObjectLiteralExpression).properties, mt, excluded, isSatisfies);
      return;
    }
    let spreadType = host.getTypeAtLocation(inner);
    if (!spreadType) return;
    if (stripNullish) spreadType = host.getNonNullableType(spreadType);
    const v = va.findMutableVarianceViolation(spreadType, mt, excluded);
    if (v) emitVariance(sp, v);
    if (!isSatisfies) {
      const ru = va.findRestrictedValueUpcast(spreadType, mt, excluded);
      if (ru) emitRestrictedUpcast(sp, ru);
    }
  };

  const checkObjLitProperties = (
    props: readonly ts.ObjectLiteralElementLike[],
    mt: Type,
    inheritedExcluded?: ReadonlySet<string>,
    isSatisfies = false,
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
      } else if (p.kind === SyntaxKind.PropertyAssignment) {
        const key = getStaticObjectLitPropKey((p as ts.PropertyAssignment).name);
        if (key !== undefined) trailingKeys.add(key);
      } else if (
        p.kind === SyntaxKind.MethodDeclaration ||
        p.kind === SyntaxKind.GetAccessor ||
        p.kind === SyntaxKind.SetAccessor
      ) {
        const key = getStaticObjectLitPropKey(
          (p as ts.MethodDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration).name,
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
          checkValueFlow(pa.initializer, pt, false, false, isSatisfies);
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
              if (!isSatisfies) {
                const ru = va.findRestrictedValueUpcast(valType, pt);
                if (ru) {
                  emitRestrictedUpcast(sp, ru);
                  break;
                }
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
          for (const ctxFn of va.getContextualFunctionTargets(pt, mdType)) {
            for (let k = 0; k < md.parameters.length; k++) {
              const p = md.parameters[k]!;
              if (!p.type) continue;
              const inlineParamType = host.getTypeFromTypeNode(p.type);
              const ctxParamType = k < ctxFn.params.length ? ctxFn.params[k] : ctxFn.restElem;
              if (inlineParamType && ctxParamType) {
                const v = va.findMutableVarianceViolation(ctxParamType, inlineParamType);
                if (v) emitVariance(p, v, "contravariant-param");
                if (!isSatisfies) {
                  const ru = va.findRestrictedValueUpcast(ctxParamType, inlineParamType);
                  if (ru) emitRestrictedUpcast(p, ru);
                }
              }
            }
            if (ctxFn.returnType && (!isSatisfies || va.containsMutableArrayOrTuple(ctxFn.returnType))) {
              addExtraReturnTarget(
                md,
                isAsyncFn(md) ? va.unwrapPromiseType(ctxFn.returnType) : ctxFn.returnType,
              );
            }
          }
        }
      } else if (prop.kind === SyntaxKind.GetAccessor) {
        const ga = prop as ts.GetAccessorDeclaration;
        const staticKey = getStaticObjectLitPropKey(ga.name);
        if (staticKey !== undefined && excl.has(staticKey)) continue;
        for (const pt of getObjPropTargets(mt, ga.name)) {
          if (!isSatisfies || va.containsMutableArrayOrTuple(pt)) {
            addExtraReturnTarget(ga, pt);
          }
        }
      } else if (prop.kind === SyntaxKind.SpreadAssignment) {
        const sp = prop as ts.SpreadAssignment;
        checkObjSpreadExpr(sp, sp.expression, mt, excl, false, isSatisfies);
      }
    }
  };

  const checkValueFlow = (
    expr: Node,
    targetType: Type,
    stripSourceNullish = false,
    unwrapSourcePromise = false,
    isSatisfies = false,
    targetSubst?: ReadonlyMap<number, Type>,
  ): void => {
    const inner = unwrapParens(expr);
    const hasSubst = targetSubst !== undefined && targetSubst.size > 0;
    const checkVar = hasSubst || va.containsMutableArrayOrTuple(targetType);
    let checkRestricted = false;
    if (!isSatisfies) {
      if (
        inner.kind === SyntaxKind.ArrayLiteralExpression ||
        inner.kind === SyntaxKind.ObjectLiteralExpression ||
        inner.kind === SyntaxKind.ArrowFunction ||
        inner.kind === SyntaxKind.FunctionExpression ||
        inner.kind === SyntaxKind.ConditionalExpression ||
        inner.kind === SyntaxKind.SatisfiesExpression ||
        inner.kind === SyntaxKind.BinaryExpression ||
        va.containsRestrictedAmbientOrCore(targetType)
      ) {
        checkRestricted = true;
      } else {
        const quickSrc = typeOf(inner) ?? host.getTypeAtLocation(inner);
        if (quickSrc && va.containsRestrictedAmbientOrCore(quickSrc)) {
          checkRestricted = true;
        }
      }
    }
    if (!checkVar && !checkRestricted) return;

    if (inner.kind === SyntaxKind.SatisfiesExpression) {
      checkValueFlow(
        (inner as ts.SatisfiesExpression).expression,
        targetType,
        stripSourceNullish,
        unwrapSourcePromise,
        isSatisfies,
        targetSubst,
      );
      return;
    }
    if (inner.kind === SyntaxKind.ConditionalExpression) {
      const c = inner as ts.ConditionalExpression;
      checkValueFlow(c.whenTrue, targetType, stripSourceNullish, unwrapSourcePromise, isSatisfies, targetSubst);
      checkValueFlow(c.whenFalse, targetType, stripSourceNullish, unwrapSourcePromise, isSatisfies, targetSubst);
      return;
    }
    if (inner.kind === SyntaxKind.BinaryExpression) {
      const b = inner as ts.BinaryExpression;
      if (b.operatorToken.kind === SyntaxKind.CommaToken) {
        checkValueFlow(b.right, targetType, stripSourceNullish, unwrapSourcePromise, isSatisfies, targetSubst);
        return;
      }
      if (b.operatorToken.kind === SyntaxKind.QuestionQuestionToken) {
        checkValueFlow(b.left, targetType, true, unwrapSourcePromise, isSatisfies, targetSubst);
        checkValueFlow(b.right, targetType, stripSourceNullish, unwrapSourcePromise, isSatisfies, targetSubst);
        return;
      }
    }

    if (inner.kind === SyntaxKind.ArrayLiteralExpression) {
      const litType = typeOf(inner) ?? host.getTypeAtLocation(inner);
      const matchedTargets =
        litType && !hasSubst ? va.getMatchingUnionTargets(litType, targetType) : [targetType];
      const flatEls = flattenFreshArrayElements((inner as ts.ArrayLiteralExpression).elements);
      let lastSpreadIdx = -1;
      for (let i = flatEls.length - 1; i >= 0; i--) {
        if (flatEls[i]!.kind === SyntaxKind.SpreadElement) {
          lastSpreadIdx = i;
          break;
        }
      }
      for (const mt of matchedTargets) {
        if (!hasSubst && !va.containsMutableArrayOrTuple(mt) && !checkRestricted) continue;
        const tupleTrailing = va.getTupleTrailingCount(mt);
        const trailingNonSpread = lastSpreadIdx >= 0 ? flatEls.length - 1 - lastSpreadIdx : 0;
        const matchedTrailing =
          lastSpreadIdx >= 0 ? Math.min(trailingNonSpread, tupleTrailing) : 0;
        const mainEnd = flatEls.length - matchedTrailing;
        let idx = 0;
        let sawSpread = false;
        for (let i = 0; i < mainEnd; i++) {
          const el = flatEls[i]!;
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
                  const te = va
                    .getTargetArrayElementTypes(mt, idx + k, false)
                    .map((t) => targetSubst?.get(t.id) ?? t);
                  checkSpreadElemVariance(sp, te, spreadType, k, false, checkRestricted);
                }
                idx += fixedLen;
                continue;
              }
              const te = va
                .getTargetArrayElementTypes(mt, idx, true, matchedTrailing)
                .map((t) => targetSubst?.get(t.id) ?? t);
              checkSpreadElemVariance(sp, te, spreadType, 0, true, checkRestricted);
            }
            sawSpread = true;
            continue;
          }
          for (const rawTe of va.getTargetArrayElementTypes(mt, idx, sawSpread, matchedTrailing)) {
            const mappedTe = targetSubst?.get(rawTe.id);
            checkValueFlow(
              el,
              mappedTe ?? rawTe,
              false,
              false,
              isSatisfies,
              mappedTe ? undefined : targetSubst,
            );
          }
          idx++;
        }
        for (let k = 0; k < matchedTrailing; k++) {
          const el = flatEls[flatEls.length - 1 - k]!;
          if (el.kind === SyntaxKind.OmittedExpression) continue;
          for (const rawTe of va.getTargetTrailingElementTypes(mt, k)) {
            const mappedTe = targetSubst?.get(rawTe.id);
            checkValueFlow(
              el,
              mappedTe ?? rawTe,
              false,
              false,
              isSatisfies,
              mappedTe ? undefined : targetSubst,
            );
          }
        }
      }
      return;
    }

    if (inner.kind === SyntaxKind.ObjectLiteralExpression) {
      const litType = typeOf(inner) ?? host.getTypeAtLocation(inner);
      const matchedTargets = litType ? va.getMatchingUnionTargets(litType, targetType) : [targetType];
      const props = (inner as ts.ObjectLiteralExpression).properties;
      for (const mt of matchedTargets) {
        if (!va.containsMutableArrayOrTuple(mt) && !checkRestricted) continue;
        checkObjLitProperties(props, mt, undefined, isSatisfies);
      }
      return;
    }

    if (inner.kind === SyntaxKind.ArrowFunction || inner.kind === SyntaxKind.FunctionExpression) {
      const fn = inner as ts.ArrowFunction | ts.FunctionExpression;
      const fnType = typeOf(fn) ?? host.getTypeAtLocation(fn);
      const fnIsAsync = isAsyncFn(fn);
      for (const ctxFn of va.getContextualFunctionTargets(targetType, fnType)) {
        for (let i = 0; i < fn.parameters.length; i++) {
          const p = fn.parameters[i]!;
          if (!p.type) continue;
          const inlineParamType = host.getTypeFromTypeNode(p.type);
          const ctxParamType = i < ctxFn.params.length ? ctxFn.params[i] : ctxFn.restElem;
          if (inlineParamType && ctxParamType) {
            // Contravariant parameter position: caller supplies `ctxParamType` into `inlineParamType`.
            const v = va.findMutableVarianceViolation(ctxParamType, inlineParamType);
            if (v) emitVariance(p, v, "contravariant-param");
            if (!isSatisfies) {
              const ru = va.findRestrictedValueUpcast(ctxParamType, inlineParamType);
              if (ru) emitRestrictedUpcast(p, ru);
            }
          }
        }
        if (ctxFn.returnType) {
          const effRet = fnIsAsync ? va.unwrapPromiseType(ctxFn.returnType) : ctxFn.returnType;
          if (
            inner.kind === SyntaxKind.ArrowFunction &&
            (fn as ts.ArrowFunction).body.kind !== SyntaxKind.Block
          ) {
            checkValueFlow((fn as ts.ArrowFunction).body, effRet, false, fnIsAsync, isSatisfies);
          } else {
            addExtraReturnTarget(fn, effRet);
          }
        }
      }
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
            checkValueFlow(arg0, freshBuiltin.target, false, true, isSatisfies);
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
                if (st) {
                  checkSpreadElemVariance(sp, [freshBuiltin.elemTarget], st, 0, true, !isSatisfies);
                }
              } else {
                checkValueFlow(el, freshBuiltin.elemTarget, false, false, isSatisfies);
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
              if (pair[0] && freshBuiltin.keyTarget) {
                checkValueFlow(pair[0], freshBuiltin.keyTarget, false, false, isSatisfies);
              }
              if (pair[1] && freshBuiltin.valTarget) {
                checkValueFlow(pair[1], freshBuiltin.valTarget, false, false, isSatisfies);
              }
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
      if (checkVar) {
        const violation = va.findMutableVarianceViolation(cand, targetType, undefined, targetSubst);
        if (violation) {
          emitVariance(inner, violation);
          return;
        }
      }
      if (checkRestricted) {
        const ru = va.findRestrictedValueUpcast(cand, targetType);
        if (ru) {
          emitRestrictedUpcast(inner, ru);
          return;
        }
      }
    }
  };

  for (const item of varianceExprTargetChecks) {
    const targetType = host.getTypeFromTypeNode(item.targetTypeNode);
    if (targetType) checkValueFlow(item.expr, targetType, false, false, !!item.isSatisfies);
  }

  for (const item of varianceNodeTargetChecks) {
    const targetType = typeOf(item.targetNode) ?? host.getTypeAtLocation(item.targetNode);
    if (targetType) checkValueFlow(item.expr, targetType);
  }

  for (const item of varianceLhsAssignChecks) {
    const targetInfo = va.getDeclaredTargetTypeWithSubst(item.lhs);
    if (targetInfo) {
      checkValueFlow(item.rhs, targetInfo.target, false, false, false, targetInfo.subst);
    }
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
              const ru = va.findRestrictedValueUpcast(propType, targetType);
              if (ru) {
                emitRestrictedUpcast(sp, ru);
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
          if (restTarget) {
            if (va.containsMutableArrayOrTuple(restTarget)) {
              const v = va.findMutableVarianceViolation(rhsType, restTarget, destructuredKeys);
              if (v) emitVariance(restExpr, v);
            }
            const ru = va.findRestrictedValueUpcast(rhsType, restTarget, destructuredKeys);
            if (ru) emitRestrictedUpcast(restExpr, ru);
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
            if (spExpr.kind === SyntaxKind.ArrayLiteralExpression) {
              const nestedEls = (spExpr as ts.ArrayLiteralExpression).elements;
              for (let j = 0; j < nestedEls.length; j++) {
                const nel = nestedEls[j]!;
                if (nel.kind === SyntaxKind.OmittedExpression) continue;
                for (const sElem of ta.getIterableElementTypes(
                  rhsType,
                  i + j,
                  nel.kind === SyntaxKind.SpreadElement,
                )) {
                  checkDestructAssignVariance(nel, sElem);
                }
              }
              continue;
            }
            if (spExpr.kind === SyntaxKind.ObjectLiteralExpression) {
              for (const nProp of (spExpr as ts.ObjectLiteralExpression).properties) {
                if (nProp.kind === SyntaxKind.PropertyAssignment) {
                  const pa = nProp as ts.PropertyAssignment;
                  const k = getStaticObjectLitPropKey(pa.name);
                  const numK = k !== undefined ? Number(k) : NaN;
                  if (Number.isInteger(numK) && numK >= 0) {
                    for (const sElem of ta.getIterableElementTypes(rhsType, i + numK, false)) {
                      checkDestructAssignVariance(pa.initializer, sElem);
                    }
                  }
                }
              }
              continue;
            }
            const restTargetType = va.getDeclaredTargetType(spExpr);
            if (restTargetType) {
              const checkRestVar = va.containsMutableArrayOrTuple(restTargetType);
              const checkRestRes =
                va.containsRestrictedAmbientOrCore(rhsType) ||
                va.containsRestrictedAmbientOrCore(restTargetType);
              if (checkRestVar || checkRestRes) {
                const targetElems = va.getTargetArrayElementTypes(restTargetType, 0, true);
                for (const sElem of ta.getIterableElementTypes(rhsType, i, true)) {
                  for (const te of targetElems) {
                    if (checkRestVar) {
                      const v = va.findMutableVarianceViolation(sElem, te);
                      if (v) {
                        emitVariance(spExpr, v);
                        break;
                      }
                    }
                    if (checkRestRes) {
                      const ru = va.findRestrictedValueUpcast(sElem, te);
                      if (ru) {
                        emitRestrictedUpcast(spExpr, ru);
                        break;
                      }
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
    const ru = va.findRestrictedValueUpcast(rhsType, targetType);
    if (ru) emitRestrictedUpcast(inner, ru);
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

  for (const call of varianceCallChecks) {
    const innerCallee = unwrapParens(call.expression);
    const hasMemberReceiver =
      call.kind === SyntaxKind.CallExpression &&
      (innerCallee.kind === SyntaxKind.PropertyAccessExpression ||
        innerCallee.kind === SyntaxKind.ElementAccessExpression);
    const args = call.arguments ?? [];
    const { thisTarget, argTargets, restrictedConstraintViolations } = va.getCallVarianceTargets(
      call,
      args,
      hasMemberReceiver,
    );

    if (hasMemberReceiver && thisTarget) {
      checkValueFlow(
        (innerCallee as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression,
        thisTarget,
      );
    }
    for (const rv of restrictedConstraintViolations) {
      emitRestrictedUpcast(rv.reportNode, rv.violation);
    }
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      const t = argTargets[i];
      if (!t) continue;
      if (t.kind === "normal") {
        checkValueFlow(arg, t.target);
      } else if (t.kind === "spread-rest") {
        const sp = arg as ts.SpreadElement;
        const spreadType = host.getTypeAtLocation(sp.expression);
        if (spreadType) {
          const checkRes =
            va.containsRestrictedAmbientOrCore(spreadType) ||
            va.containsRestrictedAmbientOrCore(t.elemTarget);
          if (va.containsMutableArrayOrTuple(t.elemTarget) || checkRes) {
            checkSpreadElemVariance(sp, [t.elemTarget], spreadType, 0, true, checkRes);
          }
        }
      } else if (t.kind === "spread-fixed") {
        const sp = arg as ts.SpreadElement;
        const spreadType = host.getTypeAtLocation(sp.expression);
        if (spreadType) {
          const checkSpreadRes = va.containsRestrictedAmbientOrCore(spreadType);
          for (let k = 0; k < t.elemTargets.length; k++) {
            const te = t.elemTargets[k];
            if (!te) continue;
            const checkRes = checkSpreadRes || va.containsRestrictedAmbientOrCore(te);
            if (va.containsMutableArrayOrTuple(te) || checkRes) {
              checkSpreadElemVariance(sp, [te], spreadType, k, false, checkRes);
            }
          }
        }
      }
    }
  }

  for (const tpl of varianceTaggedTemplateChecks) {
    if (tpl.template.kind !== SyntaxKind.TemplateExpression) continue;
    const spans = (tpl.template as ts.TemplateExpression).templateSpans;
    const fakeArgs: Node[] = [tpl.template, ...spans.map((s) => s.expression)];
    const targets = va.getCallArgumentTargets(tpl, fakeArgs);
    for (let i = 0; i < spans.length; i++) {
      const t = targets[i + 1];
      if (t?.kind === "normal") {
        checkValueFlow(spans[i]!.expression, t.target);
      }
    }
  }

  for (const cls of varianceClassHeritageChecks) {
    const baseTypes = va.getClassBaseTypes(cls);
    const checkedMemberNames = new Set<string>();
    if (baseTypes.length > 0) {
      const checkOverride = (
        reportNode: Node,
        memberName: string,
        derivedType: Type | undefined,
        isSetter = false,
      ): void => {
        if (!derivedType) return;
        for (const bt of baseTypes) {
          const baseProp = host.getPropertyOfType(bt, memberName);
          if (!baseProp) continue;
          if (isSetter) {
            const v = va.findSetterOverrideVarianceViolation(bt, baseProp, derivedType);
            if (v) {
              emitVariance(reportNode, v, "override");
              return;
            }
            const baseType = host.getDeclaredSymbolType(baseProp);
            if (baseType) {
              const ru = va.findRestrictedValueUpcast(baseType, derivedType);
              if (ru) {
                emitRestrictedUpcast(reportNode, ru);
                return;
              }
            }
            continue;
          }
          const baseType = host.getDeclaredSymbolType(baseProp);
          if (!baseType) continue;
          if (va.containsMutableArrayOrTuple(baseType)) {
            const v = va.findMutableVarianceViolation(derivedType, baseType);
            if (v) {
              emitVariance(reportNode, v, "override");
              return;
            }
          }
          const ru = va.findRestrictedValueUpcast(derivedType, baseType);
          if (ru) {
            emitRestrictedUpcast(reportNode, ru);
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
        if (member.kind === SyntaxKind.PropertyDeclaration) {
          const pd = member as ts.PropertyDeclaration;
          const key = getStaticObjectLitPropKey(pd.name);
          if (key !== undefined) {
            checkedMemberNames.add(key);
            checkOverride(pd, key, host.getTypeAtLocation(pd));
          }
        } else if (member.kind === SyntaxKind.MethodDeclaration) {
          const md = member as ts.MethodDeclaration;
          const key = getStaticObjectLitPropKey(md.name);
          if (key !== undefined) {
            checkedMemberNames.add(key);
            checkOverride(md, key, host.getTypeAtLocation(md));
          }
        } else if (member.kind === SyntaxKind.GetAccessor) {
          const ga = member as ts.GetAccessorDeclaration;
          const key = getStaticObjectLitPropKey(ga.name);
          if (key !== undefined) {
            checkedMemberNames.add(key);
            checkOverride(ga, key, host.getTypeAtLocation(ga));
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
    for (const hv of va.getClassInheritedViolations(cls, checkedMemberNames)) {
      if (hv.kind === "variance") {
        emitVariance(hv.reportNode, hv.violation, "override");
      } else {
        emitRestrictedUpcast(hv.reportNode, hv.violation);
      }
    }
  }

  for (const iface of varianceInterfaceHeritageChecks) {
    for (const hv of va.getInterfaceRestrictedViolations(iface)) {
      if (hv.kind === "restricted") {
        emitRestrictedUpcast(hv.reportNode, hv.violation);
      }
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
    if (!target) continue;
    if (item.isStar) {
      const srcType = host.getTypeAtLocation(item.expr);
      if (srcType) {
        const checkVar = va.containsMutableArrayOrTuple(target);
        const checkRes =
          va.containsRestrictedAmbientOrCore(srcType) ||
          va.containsRestrictedAmbientOrCore(target);
        if (checkVar || checkRes) {
          const elems = item.isAsync
            ? ta.getAsyncIterableElementTypes(srcType)
            : ta.getIterableElementTypes(srcType, 0, true);
          for (const sElem of elems) {
            if (checkVar) {
              const v = va.findMutableVarianceViolation(sElem, target);
              if (v) {
                emitVariance(item.expr, v);
                break;
              }
            }
            if (checkRes) {
              const ru = va.findRestrictedValueUpcast(sElem, target);
              if (ru) {
                emitRestrictedUpcast(item.expr, ru);
                break;
              }
            }
          }
        }
      }
    } else {
      checkValueFlow(item.expr, target, false, item.isAsync);
    }
  }
}
