// Stage 2A-1: strict ("use owned") and rt ("use rt") type, numeric width, layer, syntax, and finite monomorphization checker.
// Public entry point orchestrating type/signature resolution, body checking, monomorphization, managed-boundary checks, and RT recursion detection.
import {
  TYPE_ONLY_NODE_KINDS,
  getStaticObjectLitPropKey,
  getStaticStringLiteral,
  unwrapParens,
} from "./ast-utils.ts";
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
  type ResolvedUserCallTarget,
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
  sliceT,
  strLitT,
  strictTypeDepth,
  substStrictType,
  tparamT,
  unwrapBorrow,
  type NumType,
  type StrictType,
} from "./strict-types.ts";
import { SyntaxKind, TypeFlags, safeRealpath, type Node, type TsSymbol, type Type, type ts } from "./ts-host.ts";

export type {
  CheckedFnBody,
  MonoInstantiation,
  ResolvedUserCallTarget,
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

interface ManagedInferState {
  reportedTypeError: boolean;
}

function isCoreArenaTsType(ctx: StrictCheckContext, type: Type): boolean {
  if (type.isUnionType()) {
    return (type.getTypes() ?? []).some((m) => isCoreArenaTsType(ctx, m));
  }
  const sym = type.isTypeReference()
    ? (type.getTarget().getSymbol() ?? type.getSymbol())
    : type.getSymbol();
  return sym !== undefined && sym.name === "Arena" && ctx.isTopLevelCoreExport(sym);
}

function getCoreVecElemTsType(ctx: StrictCheckContext, type: Type): Type | undefined {
  if (type.isUnionType()) {
    for (const m of type.getTypes() ?? []) {
      const hit = getCoreVecElemTsType(ctx, m);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!type.isTypeReference()) return undefined;
  const sym = type.getTarget().getSymbol() ?? type.getSymbol();
  if (!sym || sym.name !== "Vec" || !ctx.isTopLevelCoreExport(sym)) return undefined;
  return ctx.host.getTypeArguments(type)[0];
}

function isNullishOrOptionTsType(type: Type): boolean {
  if ((type.flags & (TypeFlags.Null | TypeFlags.Undefined)) !== 0) return true;
  if (type.isUnionType()) {
    return (type.getTypes() ?? []).some((m) => (m.flags & (TypeFlags.Null | TypeFlags.Undefined)) !== 0);
  }
  return false;
}

function isDirectCallCallee(node: Node): boolean {
  let cur = node;
  while (cur.parent?.kind === SyntaxKind.ParenthesizedExpression) cur = cur.parent;
  return cur.parent?.kind === SyntaxKind.CallExpression && (cur.parent as ts.CallExpression).expression === cur;
}

function resolveStrictFnFromSymbol(sym: TsSymbol | undefined): ts.FunctionDeclaration | undefined {
  const fn = sym?.declarations
    .map((d) => d.resolve())
    .find(
      (d): d is ts.FunctionDeclaration =>
        d?.kind === SyntaxKind.FunctionDeclaration && (d as ts.FunctionDeclaration).body !== undefined,
    );
  if (!fn) return undefined;
  const layer = getFunctionDeclLayer(fn);
  return layer === "strict" || layer === "rt" ? fn : undefined;
}

function inferManagedArgStrictType(
  ctx: StrictCheckContext,
  expr: Node,
  targetLayer: "strict" | "rt",
  reportAt: Node,
  state: ManagedInferState,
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
      const resolved = resolveTypeNode(ctx, decl.type, {
        layer: targetLayer,
        tparams: new Map(),
        allowOwnedStructBody: false,
        allowVoid: false,
        allowAlloc: false,
        reportNode: reportAt,
        expansionStack: [],
      });
      if (resolved.k === "error") state.reportedTypeError = true;
      return resolved;
    }
    if (decl && decl.kind === SyntaxKind.VariableDeclaration && decl.initializer) {
      return inferManagedArgStrictType(ctx, decl.initializer, targetLayer, reportAt, state, depth + 1);
    }
    return ERR_T;
  }
  if (inner.kind === SyntaxKind.CallExpression) {
    const ce = inner as ts.CallExpression;
    const prevTarget = ctx.managedCallTargets.get(ce);
    if (prevTarget) return prevTarget.concreteRet;
    const cCallee = unwrapParens(ce.expression);
    const coreName =
      cCallee.kind === SyntaxKind.Identifier || cCallee.kind === SyntaxKind.PropertyAccessExpression
        ? ctx.resolveCoreName(cCallee)
        : undefined;
    if (coreName && NUM_TYPE_SET.has(coreName)) return numT(coreName as NumType);
    if (cCallee.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = cCallee as ts.PropertyAccessExpression;
      if (pa.name.text === "borrowSlice") {
        const recvTy = unwrapBorrow(
          inferManagedArgStrictType(ctx, pa.expression, targetLayer, reportAt, state, depth + 1),
        );
        if (recvTy.k === "vec" || recvTy.k === "slice") return sliceT(recvTy.elem);
      }
    }
    const sym =
      cCallee.kind === SyntaxKind.Identifier || cCallee.kind === SyntaxKind.PropertyAccessExpression
        ? ctx.resolveSymbol(cCallee)
        : undefined;
    const fnD = resolveStrictFnFromSymbol(sym);
    if (fnD) {
      const fSig = parseFnSig(ctx, fnD, reportAt);
      if (fSig.tparams.length === 0) return fSig.ret;
      const subst = new Map<number, StrictType>();
      if (ce.typeArguments && ce.typeArguments.length === fSig.tparams.length) {
        for (let i = 0; i < fSig.tparams.length; i++) {
          const ta = resolveTypeNode(ctx, ce.typeArguments[i]!, {
            layer: fSig.layer,
            tparams: new Map(),
            allowOwnedStructBody: false,
            allowVoid: false,
            allowAlloc: false,
            reportNode: reportAt,
            expansionStack: [],
          });
          if (ta.k === "error") {
            state.reportedTypeError = true;
            return ERR_T;
          }
          subst.set(fSig.tparams[i]!.id, ta);
        }
      } else {
        const tpIds = new Set(fSig.tparams.map((tp) => tp.id));
        const deferredLit: number[] = [];
        for (let i = 0; i < ce.arguments.length; i++) {
          const pTy = fSig.params[i]?.type;
          if (!pTy) continue;
          if (isSimpleLiteralExpr(ce.arguments[i]!)) {
            deferredLit.push(i);
            continue;
          }
          const at = inferManagedArgStrictType(ctx, ce.arguments[i]!, fSig.layer, reportAt, state, depth + 1);
          unifyTParams(pTy, at, tpIds, subst);
        }
        for (const idx of deferredLit) {
          const pTy = fSig.params[idx]?.type;
          if (!pTy) continue;
          const at = inferManagedArgStrictType(ctx, ce.arguments[idx]!, fSig.layer, reportAt, state, depth + 1);
          unifyTParams(pTy, at, tpIds, subst);
        }
        if (fSig.tparams.some((tp) => !subst.has(tp.id))) return ERR_T;
      }
      return substStrictType(fSig.ret, subst);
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

/** Phase 4: Check managed-layer call/value sites (E4001 strict-only primitives/Arena.alloc+view, E4002 Vec<Option>.pop & uninferrable generics, E4003 generic value refs, and record managedCallTargets). */
function checkManagedBoundary(ctx: StrictCheckContext, strictTopFns: readonly ts.FunctionDeclaration[]): void {
  const strictTopSet = new Set<Node>(strictTopFns);

  const checkMemberOnType = (
    containerTy: Type | undefined,
    memberName: string,
    reportNode: Node,
    verb: "called" | "referenced" | "destructured",
  ): boolean => {
    if (!containerTy) return false;
    if (ctx.ta.isModuleNamespaceType(containerTy)) {
      const propSym = ctx.host.getPropertyOfType(containerTy, memberName);
      const resolved = propSym ? ctx.host.resolveAliased(propSym) : undefined;
      if (resolved && ctx.isTopLevelCoreExport(resolved)) {
        if (STRICT_ONLY_ARITH_FNS.has(resolved.name) || STRICT_ONLY_CTORS.has(resolved.name)) {
          ctx.emitStrict(
            "E4001",
            reportNode,
            `'${resolved.name}' is a strict/rt-only primitive and cannot be ${verb} in managed code`,
            { callee: resolved.name, callerLayer: "managed" },
          );
          return true;
        }
      } else {
        const targetFn = resolveStrictFnFromSymbol(resolved);
        if (targetFn && targetFn.typeParameters && targetFn.typeParameters.length > 0) {
          ctx.emitStrict(
            "E4003",
            reportNode,
            `Generic strict/rt function '${targetFn.name?.text ?? memberName}' cannot be ${verb === "destructured" ? "destructured as a value" : "used as a first-class value"} in managed code; call it directly`,
            { fn: targetFn.name?.text ?? memberName },
          );
          return true;
        }
      }
      return false;
    }
    if ((memberName === "alloc" || memberName === "view") && isCoreArenaTsType(ctx, containerTy)) {
      ctx.emitStrict(
        "E4001",
        reportNode,
        `'Arena.${memberName}' is a strict/rt-only method and cannot be ${verb} from managed code${verb === "called" ? '; call it inside a "use owned" or "use rt" function' : ""}`,
        { callee: `Arena.${memberName}`, callerLayer: "managed" },
      );
      return true;
    }
    if (memberName === "pop") {
      const elemTy = getCoreVecElemTsType(ctx, containerTy);
      if (elemTy && isNullishOrOptionTsType(elemTy)) {
        ctx.emitStrict(
          "E4002",
          reportNode,
          `'Vec<${ctx.host.typeToString(elemTy)}>.pop()' is forbidden because the element type is already optional/nullish`,
        );
        return true;
      }
    }
    return false;
  };

  const walkDestructAssignPattern = (lhs: Node, containerTy: Type | undefined): void => {
    const inner = unwrapParens(lhs);
    if (
      inner.kind === SyntaxKind.BinaryExpression &&
      (inner as ts.BinaryExpression).operatorToken.kind === SyntaxKind.EqualsToken
    ) {
      walkDestructAssignPattern((inner as ts.BinaryExpression).left, containerTy);
      return;
    }
    if (inner.kind !== SyntaxKind.ObjectLiteralExpression || !containerTy) return;
    for (const prop of (inner as ts.ObjectLiteralExpression).properties) {
      if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
        const sp = prop as ts.ShorthandPropertyAssignment;
        if (sp.name.kind !== SyntaxKind.Identifier) continue;
        checkMemberOnType(containerTy, (sp.name as ts.Identifier).text, sp, "destructured");
      } else if (prop.kind === SyntaxKind.PropertyAssignment) {
        const pa = prop as ts.PropertyAssignment;
        const propName = getStaticObjectLitPropKey(pa.name);
        if (!propName) continue;
        checkMemberOnType(containerTy, propName, pa, "destructured");
        const propSym = ctx.host.getPropertyOfType(containerTy, propName);
        const propTy = propSym ? ctx.host.getDeclaredSymbolType(propSym) : undefined;
        walkDestructAssignPattern(pa.initializer, propTy);
      }
    }
  };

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
      if (
        callee.kind === SyntaxKind.PropertyAccessExpression ||
        callee.kind === SyntaxKind.ElementAccessExpression
      ) {
        const isProp = callee.kind === SyntaxKind.PropertyAccessExpression;
        const recv = unwrapParens(
          isProp
            ? (callee as ts.PropertyAccessExpression).expression
            : (callee as ts.ElementAccessExpression).expression,
        );
        const memberName = isProp
          ? (callee as ts.PropertyAccessExpression).name.text
          : getStaticStringLiteral((callee as ts.ElementAccessExpression).argumentExpression);
        if (memberName !== undefined) {
          const coreRecv =
            recv.kind === SyntaxKind.Identifier || recv.kind === SyntaxKind.PropertyAccessExpression
              ? ctx.resolveCoreName(recv)
              : undefined;
          if (coreRecv && STRICT_ONLY_CTORS.get(coreRecv)?.has(memberName)) {
            ctx.emitStrict(
              "E4001",
              call,
              `'${coreRecv}.${memberName}' is a strict-layer primitive and cannot be called directly from managed code; construct inside a "use owned" function`,
              { callee: `${coreRecv}.${memberName}`, callerLayer: "managed" },
            );
            for (const arg of call.arguments) walkManaged(arg);
            return;
          }
          const recvTy = ctx.host.getTypeAtLocation(recv);
          if (
            memberName === "alloc" ||
            memberName === "view" ||
            memberName === "pop" ||
            (!isProp && recvTy && ctx.ta.isModuleNamespaceType(recvTy))
          ) {
            if (checkMemberOnType(recvTy, memberName, call, isProp ? "called" : "referenced")) {
              walkManaged(recv);
              for (const arg of call.arguments) walkManaged(arg);
              return;
            }
          }
        }
      }

      // Record managedCallTargets and trigger monomorphization on managed calls to strict/rt functions (direct or module-namespace).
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
      const targetFn = resolveStrictFnFromSymbol(targetSym);
      if (targetFn) {
        const targetLayer = getFunctionDeclLayer(targetFn) as "strict" | "rt";
        const calleeSig = parseFnSig(ctx, targetFn, call);
        if (calleeSig.tparams.length === 0) {
          ctx.managedCallTargets.set(call, {
            fnDecl: targetFn,
            fnName: calleeSig.name,
            layer: calleeSig.layer,
            monoKey: ctx.getMonoKey(targetFn, []),
            irName: ctx.getIrName(targetFn, []),
            concreteParams: calleeSig.params.map((p) => ({ name: p.name, type: p.type })),
            concreteRet: calleeSig.ret,
          });
        } else {
          let concreteArgs: StrictType[] = [];
          let missingNames: string[] = [];
          const inferState: ManagedInferState = { reportedTypeError: false };
          if (call.typeArguments && call.typeArguments.length > 0) {
            for (let i = 0; i < calleeSig.tparams.length; i++) {
              const taNode = call.typeArguments[i] ?? targetFn.typeParameters?.[i]?.defaultType;
              if (!taNode) {
                missingNames.push(calleeSig.tparams[i]!.name);
                concreteArgs.push(ERR_T);
                continue;
              }
              const resolved = resolveTypeNode(ctx, taNode, {
                layer: targetLayer,
                tparams: new Map(),
                allowOwnedStructBody: false,
                allowVoid: false,
                allowAlloc: false,
                reportNode: taNode,
                expansionStack: [],
              });
              if (resolved.k === "error") inferState.reportedTypeError = true;
              concreteArgs.push(resolved);
            }
          } else {
            const calleeTpIds = new Set(calleeSig.tparams.map((tp) => tp.id));
            const inferred = new Map<number, StrictType>();
            const deferredLit: number[] = [];
            for (let i = 0; i < call.arguments.length; i++) {
              const pTy = calleeSig.params[i]?.type;
              if (!pTy) continue;
              if (isSimpleLiteralExpr(call.arguments[i]!)) {
                deferredLit.push(i);
                continue;
              }
              const at = inferManagedArgStrictType(
                ctx,
                call.arguments[i]!,
                targetLayer,
                call.arguments[i]!,
                inferState,
              );
              unifyTParams(pTy, at, calleeTpIds, inferred);
            }
            for (const idx of deferredLit) {
              const pTy = calleeSig.params[idx]?.type;
              if (!pTy) continue;
              const at = inferManagedArgStrictType(
                ctx,
                call.arguments[idx]!,
                targetLayer,
                call.arguments[idx]!,
                inferState,
              );
              unifyTParams(pTy, at, calleeTpIds, inferred);
            }
            for (const tp of calleeSig.tparams) {
              const bound = inferred.get(tp.id);
              if (!bound || bound.k === "error" || containsTParam(bound)) {
                missingNames.push(tp.name);
                concreteArgs.push(ERR_T);
              } else {
                concreteArgs.push(bound);
              }
            }
          }
          if (missingNames.length > 0) {
            if (!inferState.reportedTypeError) {
              ctx.emitStrict(
                "E4002",
                call,
                `Cannot infer type argument${missingNames.length > 1 ? "s" : ""} '${missingNames.join(", ")}' for generic strict/rt function '${calleeSig.name}' from managed code; specify explicit type arguments`,
                { fn: calleeSig.name, missingTypeParams: missingNames },
              );
            }
          } else if (
            concreteArgs.length === calleeSig.tparams.length &&
            !concreteArgs.some((a) => a.k === "error" || containsTParam(a))
          ) {
            instantiateGenericFn(ctx, targetFn, concreteArgs, call);
            const substMap = new Map<number, StrictType>();
            for (let i = 0; i < calleeSig.tparams.length; i++) {
              substMap.set(calleeSig.tparams[i]!.id, concreteArgs[i]!);
            }
            ctx.managedCallTargets.set(call, {
              fnDecl: targetFn,
              fnName: calleeSig.name,
              layer: calleeSig.layer,
              monoKey: ctx.getMonoKey(targetFn, concreteArgs),
              irName: ctx.getIrName(targetFn, concreteArgs),
              concreteParams: calleeSig.params.map((p) => ({
                name: p.name,
                type: substStrictType(p.type, substMap),
              })),
              concreteRet: substStrictType(calleeSig.ret, substMap),
            });
          }
        }
      }
      node.forEachChild(walkManaged);
      return;
    }

    if (node.kind === SyntaxKind.ElementAccessExpression) {
      const ea = node as ts.ElementAccessExpression;
      const memberName = getStaticStringLiteral(ea.argumentExpression);
      if (memberName !== undefined) {
        const recv = unwrapParens(ea.expression);
        const coreRecv =
          recv.kind === SyntaxKind.Identifier || recv.kind === SyntaxKind.PropertyAccessExpression
            ? ctx.resolveCoreName(recv)
            : undefined;
        if (coreRecv && STRICT_ONLY_CTORS.get(coreRecv)?.has(memberName)) {
          ctx.emitStrict(
            "E4001",
            ea,
            `'${coreRecv}.${memberName}' is a strict-layer primitive and cannot be referenced from managed code`,
            { callee: `${coreRecv}.${memberName}`, callerLayer: "managed" },
          );
          return;
        }
        const recvTy = ctx.host.getTypeAtLocation(recv);
        if (checkMemberOnType(recvTy, memberName, ea, "referenced")) {
          walkManaged(recv);
          return;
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
      const recvTy = ctx.host.getTypeAtLocation(recv);
      if (
        recvTy &&
        (pa.name.text === "alloc" ||
          pa.name.text === "view" ||
          pa.name.text === "pop" ||
          (ctx.ta.isModuleNamespaceType(recvTy) && !isDirectCallCallee(pa)))
      ) {
        if (checkMemberOnType(recvTy, pa.name.text, pa, "referenced")) {
          walkManaged(recv);
          return;
        }
      }
      node.forEachChild(walkManaged);
      return;
    }

    if (node.kind === SyntaxKind.BinaryExpression) {
      const bin = node as ts.BinaryExpression;
      if (bin.operatorToken.kind === SyntaxKind.EqualsToken) {
        const lhs = unwrapParens(bin.left);
        if (lhs.kind === SyntaxKind.ObjectLiteralExpression) {
          const rhsTy = ctx.host.getTypeAtLocation(unwrapParens(bin.right));
          walkDestructAssignPattern(lhs, rhsTy);
        }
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
        if (!isDirectCallCallee(id)) {
          const rawSym =
            id.parent?.kind === SyntaxKind.ShorthandPropertyAssignment
              ? ctx.host.getShorthandValueSymbol(id.parent)
              : ctx.host.getSymbolAtLocation(id);
          const sym = rawSym ? ctx.host.resolveAliased(rawSym) : undefined;
          const targetFn = resolveStrictFnFromSymbol(sym);
          if (targetFn && targetFn.typeParameters && targetFn.typeParameters.length > 0) {
            ctx.emitStrict(
              "E4003",
              id,
              `Generic strict/rt function '${targetFn.name?.text ?? id.text}' cannot be used as a first-class value in managed code; call it directly`,
              { fn: targetFn.name?.text ?? id.text },
            );
            return;
          }
        }
      }
      return;
    }

    if (node.kind === SyntaxKind.ObjectBindingPattern) {
      const obp = node as ts.ObjectBindingPattern;
      let containerTy = ctx.host.getTypeAtLocation(obp);
      if (!containerTy && obp.parent?.kind === SyntaxKind.VariableDeclaration) {
        const vd = obp.parent as ts.VariableDeclaration;
        if (vd.initializer) containerTy = ctx.host.getTypeAtLocation(unwrapParens(vd.initializer));
      }
      if (containerTy) {
        for (const el of obp.elements) {
          const propName = el.propertyName
            ? getStaticPropName(el.propertyName)
            : el.name?.kind === SyntaxKind.Identifier
              ? (el.name as ts.Identifier).text
              : undefined;
          if (!propName) continue;
          checkMemberOnType(containerTy, propName, el, "destructured");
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
    file: safeRealpath(ctx.sf.fileName),
    validStrictFns,
    monomorphizations: ctx.monomorphizations,
    checkedBodies: ctx.checkedBodies,
    managedCallTargets: ctx.managedCallTargets,
    managedSliceGroups: ctx.managedSliceGroups,
    moduleConstTypes: ctx.moduleConstCache,
    errorFns: ctx.errorFns,
  };
}
