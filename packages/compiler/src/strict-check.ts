// Stage 2A-1: strict ("use owned") and rt ("use rt") type, numeric width, layer, syntax, and finite monomorphization checker.
// Public entry point orchestrating type/signature resolution, body checking, monomorphization, managed-boundary checks, and RT recursion detection.
import { TYPE_ONLY_NODE_KINDS, unwrapParens } from "./ast-utils.ts";
import { runManagedOwnershipChecks } from "./managed-ownership.ts";
import { checkFnBody } from "./strict-body.ts";
import {
  MAX_MONO_DEPTH,
  MAX_MONO_PER_FN,
  STRICT_ONLY_ARITH_FNS,
  STRICT_ONLY_CTORS,
  createStrictCheckContext,
  getFnLocationKey,
  getFunctionDeclLayer,
  getSourceFileOf,
  getStaticPropName,
  isSimpleLiteralExpr,
  unifyTParams,
  type CheckedFnBody,
  type MonoInstantiation,
  type SliceOverlapArg,
  type SliceOverlapGroup,
  type StrictCheckContext,
  type StrictCheckParams,
  type StrictCheckResult,
} from "./strict-context.ts";
import { runStrictOwnershipChecks } from "./strict-ownership.ts";
import { parseFnSig, resolveTypeNode, validateInstantiatedType } from "./strict-resolve.ts";
import {
  BOOL_T,
  ERR_T,
  F64_T,
  NULL_T,
  NUM_TYPE_SET,
  UNDEF_T,
  canonicalStrictTypeKey,
  containsTParam,
  formatStrictType,
  isOwnedStrictType,
  numT,
  strLitT,
  strictTypeDepth,
  substStrictType,
  tparamT,
  type NumType,
  type StrictType,
} from "./strict-types.ts";
import { SyntaxKind, type Node, type TsSymbol, type ts } from "./ts-host.ts";

export type {
  CheckedFnBody,
  MonoInstantiation,
  SliceOverlapArg,
  SliceOverlapGroup,
  StrictCheckParams,
  StrictCheckResult,
};

function instantiateGenericFn(
  ctx: StrictCheckContext,
  calleeDecl: ts.FunctionDeclaration,
  concreteArgs: readonly StrictType[],
  callNode: Node,
): void {
  if (concreteArgs.some((a) => a.k === "error" || containsTParam(a))) return;
  const argsKey = concreteArgs.map(canonicalStrictTypeKey).join(",");
  const maxDepth = Math.max(0, ...concreteArgs.map(strictTypeDepth));
  const fullKey = `${calleeDecl.name?.text ?? "anon"}<${argsKey}>@${getFnLocationKey(calleeDecl)}`;

  const exactHit = ctx.monoStack.find((e) => e.fnDecl === calleeDecl && e.argsKey === argsKey);
  if (exactHit) return;

  // Detect strictly growing instantiation chain of length >= 2 (avoids false positives on finite concrete rec like f<T> -> f<Box<i32>>).
  const sameFnEntries = ctx.monoStack.filter((e) => e.fnDecl === calleeDecl);
  const hasTwoStepGrowth =
    sameFnEntries.length >= 2 &&
    sameFnEntries.some((first, idx) =>
      sameFnEntries
        .slice(idx + 1)
        .some((second) => first.maxDepth < second.maxDepth && second.maxDepth < maxDepth),
    );
  if (hasTwoStepGrowth) {
    const growingHit = sameFnEntries[sameFnEntries.length - 1]!;
    ctx.emitStrict(
      "E4010",
      callNode,
      `Polymorphic recursion detected in '${calleeDecl.name?.text ?? "<fn>"}': instantiated with '${argsKey}' while already instantiating '${growingHit.argsKey}'`,
    );
    return;
  }
  if (ctx.monoDone.has(fullKey)) return;

  const prevCount = ctx.monoCountByFn.get(calleeDecl) ?? 0;
  if (prevCount >= MAX_MONO_PER_FN || ctx.monoStack.length >= MAX_MONO_DEPTH) {
    ctx.emitStrict(
      "E4010",
      callNode,
      `Monomorphization limit exceeded for generic function '${calleeDecl.name?.text ?? "<fn>"}' (possible polymorphic recursion)`,
    );
    return;
  }

  ctx.monoCountByFn.set(calleeDecl, prevCount + 1);
  ctx.monoDone.add(fullKey);

  const sig = parseFnSig(ctx, calleeDecl, callNode);
  const substMap = new Map<number, StrictType>();
  const tpByName = new Map<string, StrictType>();
  for (let i = 0; i < sig.tparams.length; i++) {
    const tp = sig.tparams[i]!;
    const arg = concreteArgs[i] ?? ERR_T;
    substMap.set(tp.id, arg);
    tpByName.set(tp.name, arg);
  }

  // Validate instantiated parameter/return types against Copy / OwnedStruct / rt rules.
  for (const p of sig.params) {
    const pt = substStrictType(p.type, substMap);
    validateInstantiatedType(ctx, pt, callNode);
    if (sig.layer === "rt" && isOwnedStrictType(pt)) {
      ctx.emitStrict(
        "E4004",
        callNode,
        `Instantiated 'use rt' parameter '${p.name}' has owned type '${formatStrictType(pt)}', which requires Drop`,
      );
    }
  }
  const instRet = substStrictType(sig.ret, substMap);
  validateInstantiatedType(ctx, instRet, callNode);
  if (sig.layer === "rt" && isOwnedStrictType(instRet)) {
    ctx.emitStrict(
      "E4004",
      callNode,
      `Instantiated 'use rt' return type '${formatStrictType(instRet)}' is owned`,
    );
  }

  ctx.monomorphizations.push({
    fnDecl: calleeDecl,
    fnName: sig.name,
    layer: sig.layer,
    typeArgs: concreteArgs,
    key: fullKey,
  });

  if (!calleeDecl.body) return;
  ctx.monoStack.push({ fnDecl: calleeDecl, argsKey, maxDepth });
  try {
    checkFnBody(ctx, calleeDecl, sig, substMap, tpByName, true, callNode);
  } finally {
    ctx.monoStack.pop();
  }
}

/** Phase 1: Collect top-level strict/rt functions & detect overloads in `ctx.sf`. */
function collectTopLevelStrictFns(ctx: StrictCheckContext): ts.FunctionDeclaration[] {
  const topFnsByName = new Map<string, ts.FunctionDeclaration[]>();
  const strictTopFns: ts.FunctionDeclaration[] = [];

  for (const stmt of ctx.sf.statements) {
    if (stmt.kind !== SyntaxKind.FunctionDeclaration) continue;
    const fn = stmt as ts.FunctionDeclaration;
    if (fn.name) {
      let arr = topFnsByName.get(fn.name.text);
      if (!arr) {
        arr = [];
        topFnsByName.set(fn.name.text, arr);
      }
      arr.push(fn);
    } else {
      const layer = getFunctionDeclLayer(fn);
      if (layer === "strict" || layer === "rt") strictTopFns.push(fn);
    }
  }

  for (const [fnName, decls] of topFnsByName) {
    const impl = decls.find((d) => d.body !== undefined);
    const layer = impl ? getFunctionDeclLayer(impl) : ctx.fileLayer;
    if (layer !== "strict" && layer !== "rt") continue;
    if (decls.length > 1) {
      for (const d of decls) {
        if (!d.body) {
          if (impl) ctx.invalidStrictFns.add(impl);
          ctx.emitStrict(
            "E4002",
            d,
            `Function overloads on strict/rt function '${fnName}' are not supported in Stage 2`,
          );
        }
      }
    }
    if (impl) strictTopFns.push(impl);
  }

  return strictTopFns;
}

/** Phase 3: Structural polymorphic recursion check on generic templates (even without call sites). */
function checkStructuralPolymorphicRecursion(ctx: StrictCheckContext): void {
  for (const [startFn, startEdges] of ctx.genericCallEdges) {
    if (startEdges.length === 0 || getSourceFileOf(startFn) !== ctx.sf) continue;
    const startSig = parseFnSig(ctx, startFn);
    const initialArgs = startSig.tparams.map((tp) => tparamT(tp.name, tp.id));
    const initialKey = initialArgs.map(canonicalStrictTypeKey).join(",");
    const initialDepth = Math.max(0, ...initialArgs.map(strictTypeDepth));

    const visited = new Set<string>();
    const dfsGeneric = (
      curFn: ts.FunctionDeclaration,
      curSubst: ReadonlyMap<number, StrictType>,
      depth: number,
    ): void => {
      if (depth > MAX_MONO_DEPTH) return;
      for (const edge of ctx.genericCallEdges.get(curFn) ?? []) {
        const nextArgs = edge.argTypes.map((a) => substStrictType(a, curSubst));
        const nextKey = nextArgs.map(canonicalStrictTypeKey).join(",");
        if (edge.callee === startFn) {
          const maxDepth = Math.max(0, ...nextArgs.map(strictTypeDepth));
          const wrapsTypeParam = nextArgs.some((a) => containsTParam(a) && strictTypeDepth(a) > 0);
          if (nextKey !== initialKey && maxDepth > initialDepth && wrapsTypeParam) {
            ctx.activeCheckedTopFn = startFn;
            ctx.emitStrict(
              "E4010",
              edge.callNode,
              `Polymorphic recursion in generic function '${startSig.name}' is not allowed in strict/rt`,
            );
            ctx.activeCheckedTopFn = undefined;
            continue;
          }
        }
        // Qualify by source file + declaration position to prevent cross-file offset collisions.
        const stateKey = `${getFnLocationKey(edge.callee)}:${nextKey}`;
        if (visited.has(stateKey)) continue;
        visited.add(stateKey);
        const calleeSig = parseFnSig(ctx, edge.callee);
        const nextSubst = new Map<number, StrictType>();
        for (let i = 0; i < calleeSig.tparams.length; i++) {
          nextSubst.set(calleeSig.tparams[i]!.id, nextArgs[i] ?? ERR_T);
        }
        dfsGeneric(edge.callee, nextSubst, depth + 1);
      }
    };
    dfsGeneric(startFn, new Map(), 0);
  }
}

function inferManagedArgStrictType(
  ctx: StrictCheckContext,
  expr: Node,
  targetLayer: "strict" | "rt",
  reportAt: Node,
  depth = 0,
): StrictType {
  if (depth > 4) return ERR_T;
  const inner = unwrapParens(expr);
  const lit = isSimpleLiteralExpr(inner);
  if (lit && !lit.isBigInt) return F64_T;
  if (inner.kind === SyntaxKind.TrueKeyword || inner.kind === SyntaxKind.FalseKeyword) return BOOL_T;
  if (inner.kind === SyntaxKind.NullKeyword) return NULL_T;
  if (inner.kind === SyntaxKind.StringLiteral || inner.kind === SyntaxKind.NoSubstitutionTemplateLiteral) {
    return strLitT((inner as ts.StringLiteral).text);
  }
  if (inner.kind === SyntaxKind.Identifier) {
    const id = inner as ts.Identifier;
    if (id.text === "undefined") return UNDEF_T;
    const sym = ctx.resolveSymbol(id);
    const decl = sym?.declarations
      .map((d) => d.resolve())
      .find(
        (d): d is ts.VariableDeclaration | ts.ParameterDeclaration =>
          d?.kind === SyntaxKind.VariableDeclaration || d?.kind === SyntaxKind.Parameter,
      );
    if (decl?.type) {
      return resolveTypeNode(ctx, decl.type, {
        layer: targetLayer,
        tparams: new Map(),
        allowOwnedStructBody: false,
        allowVoid: false,
        allowAlloc: false,
        reportNode: reportAt,
        expansionStack: [],
      });
    }
    if (decl && decl.kind === SyntaxKind.VariableDeclaration && decl.initializer) {
      return inferManagedArgStrictType(ctx, decl.initializer, targetLayer, reportAt, depth + 1);
    }
    return ERR_T;
  }
  if (inner.kind === SyntaxKind.CallExpression) {
    const ce = inner as ts.CallExpression;
    const cCallee = unwrapParens(ce.expression);
    const coreName =
      cCallee.kind === SyntaxKind.Identifier || cCallee.kind === SyntaxKind.PropertyAccessExpression
        ? ctx.resolveCoreName(cCallee)
        : undefined;
    if (coreName && NUM_TYPE_SET.has(coreName)) return numT(coreName as NumType);
    const sym =
      cCallee.kind === SyntaxKind.Identifier || cCallee.kind === SyntaxKind.PropertyAccessExpression
        ? ctx.resolveSymbol(cCallee)
        : undefined;
    const fnD = sym?.declarations
      .map((d) => d.resolve())
      .find(
        (d): d is ts.FunctionDeclaration =>
          d?.kind === SyntaxKind.FunctionDeclaration &&
          (d as ts.FunctionDeclaration).body !== undefined,
      );
    if (fnD) {
      const fLayer = getFunctionDeclLayer(fnD);
      if (fLayer === "strict" || fLayer === "rt") {
        const fSig = parseFnSig(ctx, fnD, reportAt);
        if (fSig.tparams.length === 0) return fSig.ret;
      }
    }
  }
  return ERR_T;
}

function isNonValueIdentifier(id: ts.Identifier): boolean {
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
  if (p.kind === SyntaxKind.LabeledStatement && (p as ts.LabeledStatement).label === id) return true;
  if (
    (p.kind === SyntaxKind.BreakStatement || p.kind === SyntaxKind.ContinueStatement) &&
    (p as ts.BreakStatement | ts.ContinueStatement).label === id
  ) {
    return true;
  }
  return false;
}

/** Phase 4: Check managed-layer call/value sites (E4001 strict-only primitives & trigger generic monomorphization). */
function checkManagedBoundary(ctx: StrictCheckContext, strictTopFns: readonly ts.FunctionDeclaration[]): void {
  const strictTopSet = new Set<Node>(strictTopFns);

  const walkManaged = (node: Node): void => {
    if (
      TYPE_ONLY_NODE_KINDS.has(node.kind) ||
      node.kind === SyntaxKind.ImportDeclaration ||
      node.kind === SyntaxKind.ExportDeclaration ||
      node.kind === SyntaxKind.ImportEqualsDeclaration
    ) {
      return;
    }
    if (strictTopSet.has(node)) return;

    if (node.kind === SyntaxKind.CallExpression) {
      const call = node as ts.CallExpression;
      const callee = unwrapParens(call.expression);
      const coreName =
        callee.kind === SyntaxKind.Identifier || callee.kind === SyntaxKind.PropertyAccessExpression
          ? ctx.resolveCoreName(callee)
          : undefined;
      if (coreName && STRICT_ONLY_ARITH_FNS.has(coreName)) {
        ctx.emitStrict(
          "E4001",
          call,
          `'${coreName}' is a strict/rt-only primitive and cannot be called from managed code`,
          { callee: coreName, callerLayer: "managed" },
        );
        for (const arg of call.arguments) walkManaged(arg);
        return;
      }
      if (callee.kind === SyntaxKind.PropertyAccessExpression) {
        const pa = callee as ts.PropertyAccessExpression;
        const recv = unwrapParens(pa.expression);
        const coreRecv =
          recv.kind === SyntaxKind.Identifier || recv.kind === SyntaxKind.PropertyAccessExpression
            ? ctx.resolveCoreName(recv)
            : undefined;
        if (coreRecv && STRICT_ONLY_CTORS.get(coreRecv)?.has(pa.name.text)) {
          ctx.emitStrict(
            "E4001",
            call,
            `'${coreRecv}.${pa.name.text}' is a strict-layer primitive and cannot be called directly from managed code; construct inside a "use owned" function`,
            { callee: `${coreRecv}.${pa.name.text}`, callerLayer: "managed" },
          );
          for (const arg of call.arguments) walkManaged(arg);
          return;
        }
      }

      // Trigger monomorphization on managed calls to generic strict/rt functions (direct or module-namespace).
      let targetSym: TsSymbol | undefined;
      if (callee.kind === SyntaxKind.Identifier) {
        targetSym = ctx.resolveSymbol(callee);
      } else if (callee.kind === SyntaxKind.PropertyAccessExpression) {
        const pa = callee as ts.PropertyAccessExpression;
        const recvTsType = ctx.host.getTypeAtLocation(unwrapParens(pa.expression));
        if (recvTsType && ctx.ta.isModuleNamespaceType(recvTsType)) {
          targetSym = ctx.resolveSymbol(pa);
        }
      }
      const targetFn = targetSym?.declarations
        .map((d) => d.resolve())
        .find(
          (d): d is ts.FunctionDeclaration =>
            d?.kind === SyntaxKind.FunctionDeclaration &&
            (d as ts.FunctionDeclaration).body !== undefined,
        );
      if (targetFn && targetFn.typeParameters && targetFn.typeParameters.length > 0) {
        const targetLayer = getFunctionDeclLayer(targetFn);
        if (targetLayer === "strict" || targetLayer === "rt") {
          const calleeSig = parseFnSig(ctx, targetFn, call);
          let concreteArgs: StrictType[] = [];
          if (call.typeArguments && call.typeArguments.length > 0) {
            concreteArgs = call.typeArguments.map((taNode) =>
              resolveTypeNode(ctx, taNode, {
                layer: targetLayer,
                tparams: new Map(),
                allowOwnedStructBody: false,
                allowVoid: false,
                allowAlloc: false,
                reportNode: taNode,
                expansionStack: [],
              }),
            );
          } else {
            const calleeTpIds = new Set(calleeSig.tparams.map((tp) => tp.id));
            const inferred = new Map<number, StrictType>();
            for (let i = 0; i < call.arguments.length; i++) {
              const pTy = calleeSig.params[i]?.type;
              if (!pTy) continue;
              const at = inferManagedArgStrictType(ctx, call.arguments[i]!, targetLayer, call.arguments[i]!);
              unifyTParams(pTy, at, calleeTpIds, inferred);
            }
            concreteArgs = calleeSig.tparams.map((tp) => inferred.get(tp.id) ?? ERR_T);
          }
          if (concreteArgs.length === calleeSig.tparams.length) {
            instantiateGenericFn(ctx, targetFn, concreteArgs, call);
          }
        }
      }
      node.forEachChild(walkManaged);
      return;
    }

    if (node.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = node as ts.PropertyAccessExpression;
      const coreName = ctx.resolveCoreName(pa);
      if (coreName && STRICT_ONLY_ARITH_FNS.has(coreName)) {
        ctx.emitStrict(
          "E4001",
          pa,
          `'${coreName}' is a strict/rt-only primitive and cannot be referenced from managed code`,
          { callee: coreName, callerLayer: "managed" },
        );
        return;
      }
      if (coreName && STRICT_ONLY_CTORS.has(coreName)) {
        ctx.emitStrict(
          "E4001",
          pa,
          `'${coreName}' constructor namespace is strict-only and cannot be referenced from managed code`,
          { callee: coreName, callerLayer: "managed" },
        );
        return;
      }
      const recv = unwrapParens(pa.expression);
      const coreRecv =
        recv.kind === SyntaxKind.Identifier || recv.kind === SyntaxKind.PropertyAccessExpression
          ? ctx.resolveCoreName(recv)
          : undefined;
      if (coreRecv && STRICT_ONLY_CTORS.get(coreRecv)?.has(pa.name.text)) {
        ctx.emitStrict(
          "E4001",
          pa,
          `'${coreRecv}.${pa.name.text}' is a strict-layer primitive and cannot be referenced from managed code`,
          { callee: `${coreRecv}.${pa.name.text}`, callerLayer: "managed" },
        );
        return;
      }
      node.forEachChild(walkManaged);
      return;
    }

    if (node.kind === SyntaxKind.Identifier) {
      const id = node as ts.Identifier;
      if (!isNonValueIdentifier(id)) {
        const coreName = ctx.resolveCoreName(id);
        if (coreName && STRICT_ONLY_ARITH_FNS.has(coreName)) {
          ctx.emitStrict(
            "E4001",
            id,
            `'${coreName}' is a strict/rt-only primitive and cannot be referenced from managed code`,
            { callee: coreName, callerLayer: "managed" },
          );
          return;
        }
        if (coreName && STRICT_ONLY_CTORS.has(coreName)) {
          ctx.emitStrict(
            "E4001",
            id,
            `'${coreName}' constructor namespace is strict-only and cannot be referenced from managed code`,
            { callee: coreName, callerLayer: "managed" },
          );
          return;
        }
      }
      return;
    }

    if (node.kind === SyntaxKind.ObjectBindingPattern) {
      const obp = node as ts.ObjectBindingPattern;
      const parent = obp.parent;
      if (parent?.kind === SyntaxKind.VariableDeclaration) {
        const vd = parent as ts.VariableDeclaration;
        if (vd.initializer) {
          const initType = ctx.host.getTypeAtLocation(unwrapParens(vd.initializer));
          if (initType && ctx.ta.isModuleNamespaceType(initType)) {
            for (const el of obp.elements) {
              const propName = el.propertyName
                ? getStaticPropName(el.propertyName)
                : el.name?.kind === SyntaxKind.Identifier
                  ? (el.name as ts.Identifier).text
                  : undefined;
              if (!propName) continue;
              const propSym = ctx.host.getPropertyOfType(initType, propName);
              const resolved = propSym ? ctx.host.resolveAliased(propSym) : undefined;
              if (resolved && ctx.isTopLevelCoreExport(resolved)) {
                if (STRICT_ONLY_ARITH_FNS.has(resolved.name) || STRICT_ONLY_CTORS.has(resolved.name)) {
                  ctx.emitStrict(
                    "E4001",
                    el,
                    `'${resolved.name}' is a strict/rt-only primitive and cannot be destructured in managed code`,
                    { callee: resolved.name, callerLayer: "managed" },
                  );
                }
              }
            }
          }
        }
      }
    }

    node.forEachChild(walkManaged);
  };

  walkManaged(ctx.sf);
}

/** Phase 5: Detect direct and mutual recursion among "use rt" functions (E4005). */
function checkRtRecursion(ctx: StrictCheckContext): void {
  const canReach = (from: ts.FunctionDeclaration, target: ts.FunctionDeclaration): boolean => {
    const seen = new Set<ts.FunctionDeclaration>();
    const stack: ts.FunctionDeclaration[] = [from];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const edge of ctx.rtCallEdges.get(cur) ?? []) {
        if (edge.callee === target) return true;
        if (!seen.has(edge.callee)) {
          seen.add(edge.callee);
          stack.push(edge.callee);
        }
      }
    }
    return false;
  };

  for (const [caller, edges] of ctx.rtCallEdges) {
    if (getSourceFileOf(caller) !== ctx.sf) continue;
    for (const edge of edges) {
      if (edge.callee === caller || canReach(edge.callee, caller)) {
        ctx.invalidStrictFns.add(caller);
        ctx.activeCheckedTopFn = caller;
        ctx.emitStrict(
          "E4005",
          edge.callNode,
          `Recursion is forbidden in 'use rt' function '${caller.name?.text ?? "<fn>"}'`,
          { fn: caller.name?.text ?? "<fn>", callee: edge.callee.name?.text ?? "<fn>" },
        );
        ctx.activeCheckedTopFn = undefined;
      }
    }
  }
}

/** Runs strict/rt type, numeric width, layer, syntax, and finite monomorphization checks on `sf`. */
export function runStrictChecks(params: StrictCheckParams): StrictCheckResult {
  const ctx = createStrictCheckContext(params, { checkFnBody, instantiateGenericFn });

  // Phase 1: Collect top-level strict/rt functions & detect overloads in `sf`.
  const strictTopFns = collectTopLevelStrictFns(ctx);

  // Phase 2: Check all strict/rt functions (monomorphic + generic templates).
  for (const fn of strictTopFns) {
    ctx.activeCheckedTopFn = fn;
    const sig = parseFnSig(ctx, fn);
    if (ctx.checkedBodyFns.has(fn)) continue;
    const tpByName = new Map<string, StrictType>(sig.tparams.map((tp) => [tp.name, tparamT(tp.name, tp.id)]));
    checkFnBody(ctx, fn, sig, new Map(), tpByName, false);
  }
  ctx.activeCheckedTopFn = undefined;

  // Phase 3: Structural polymorphic recursion check on generic templates (even without call sites).
  checkStructuralPolymorphicRecursion(ctx);

  // Phase 4: Check managed-layer call/value sites (E4001 strict-only primitives & trigger generic monomorphization).
  checkManagedBoundary(ctx, strictTopFns);

  // Phase 5: Detect direct and mutual recursion among "use rt" functions (E4005).
  checkRtRecursion(ctx);

  // Phase 6: Task 2A-2 ownership, borrowing (E3001-E3008), managed boundary, and T013 slice overlap analysis.
  runStrictOwnershipChecks(ctx);
  runManagedOwnershipChecks(ctx, strictTopFns);

  const validStrictFns = new Set<ts.FunctionDeclaration>();
  for (const fn of strictTopFns) {
    if (!ctx.invalidStrictFns.has(fn)) validStrictFns.add(fn);
  }

  return {
    validStrictFns,
    monomorphizations: ctx.monomorphizations,
    checkedBodies: ctx.checkedBodies,
    managedSliceGroups: ctx.managedSliceGroups,
    errorFns: ctx.errorFns,
  };
}
