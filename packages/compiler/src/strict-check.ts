// Stage 2A-1: strict ("use owned") and rt ("use rt") type, numeric width, layer, syntax, and finite monomorphization checker.
// Public entry point orchestrating type/signature resolution, body checking, monomorphization, managed-boundary checks, and RT recursion detection.
import {
  TYPE_ONLY_NODE_KINDS,
  getStaticObjectLitPropKey,
  getStaticStringLiteral,
  isDeclarationOrMemberName,
  unwrapParentParens,
  unwrapParens,
} from "./ast-utils.ts";
import { runManagedOwnershipChecks } from "./managed-ownership.ts";
import { checkFnBody } from "./strict-body.ts";
import {
  MAX_MONO_DEPTH,
  MAX_MONO_PER_FN,
  STRICT_ONLY_ARITH_FNS,
  STRICT_ONLY_CTORS,
  STRICT_ONLY_FFI_FNS,
  createStrictCheckContext,
  formatMonoKey,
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
  NUM_TYPE_SET,
  UNDEF_T,
  canonicalStrictTypeKey,
  containsTParam,
  formatStrictType,
  findCapabilityKindInStrictType,
  hasRawPtrStrictType,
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
import { NodeFlags, SyntaxKind, TypeFlags, getOwnerSymbol, safeRealpath, type Node, type TsSymbol, type Type, type ts } from "./ts-host.ts";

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
  const fullKey = formatMonoKey(calleeDecl, argsKey);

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

  // Validate instantiated parameter/return types against Copy / OwnedStruct / rt / unsafe rules.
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
    if (!sig.unsafe && hasRawPtrStrictType(pt)) {
      ctx.noteUnsafeOp(callNode);
      ctx.emitStrict(
        "E4008",
        callNode,
        `Instantiated parameter '${p.name}' of '${sig.name}' has raw C pointer/struct type '${formatStrictType(pt)}', which requires '"use unsafe"'`,
      );
    }
  }
  const instRet = substStrictType(sig.ret, substMap);
  validateInstantiatedType(ctx, instRet, callNode);
  const instRetCap = findCapabilityKindInStrictType(instRet);
  if (instRetCap !== undefined) {
    ctx.emitStrict(
      "E4002",
      callNode,
      `Instantiated function '${sig.name}' cannot return capability '${instRetCap}'`,
    );
  }
  if (sig.layer === "rt" && isOwnedStrictType(instRet)) {
    ctx.emitStrict(
      "E4004",
      callNode,
      `Instantiated 'use rt' return type '${formatStrictType(instRet)}' is owned`,
    );
  }
  if (!sig.unsafe && hasRawPtrStrictType(instRet)) {
    ctx.noteUnsafeOp(callNode);
    ctx.emitStrict(
      "E4008",
      callNode,
      `Instantiated return type '${formatStrictType(instRet)}' of '${sig.name}' uses raw C pointer/struct type, which requires '"use unsafe"'`,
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

function isCoreTypeNamed(ctx: StrictCheckContext, type: Type, names: ReadonlySet<string>): boolean {
  if (type.isUnionType()) {
    return (type.getTypes() ?? []).some((m) => isCoreTypeNamed(ctx, m, names));
  }
  const sym = getOwnerSymbol(type);
  return sym !== undefined && names.has(sym.name) && ctx.isTopLevelCoreExport(sym);
}

const CORE_PTR_NAMES = new Set(["Ptr", "ConstPtr"]);
const CORE_CHANDLE_NAMES = new Set(["CHandle"]);
const CORE_ARENA_NAMES = new Set(["Arena"]);
const CORE_NATIVE_CONTAINER_NAMES = new Set([
  "Vec",
  "Slice",
  "Pool",
  "Arena",
  "RingTx",
  "RingRx",
  "Ptr",
  "ConstPtr",
  "CHandle",
  "Resource",
]);

function isCoreNamespaceType(ctx: StrictCheckContext, type: Type): boolean {
  if (!ctx.ta.isModuleNamespaceType(type)) return false;
  const sym = type.getSymbol();
  const resolved = sym ? ctx.host.resolveAliased(sym) : undefined;
  return resolved !== undefined && resolved.declarations.some((d) => ctx.host.isTriadCorePath(d.path));
}

function isDirectUsingInitializer(node: Node): boolean {
  const cur = unwrapParentParens(node);
  const p = cur.parent;
  if (p?.kind !== SyntaxKind.VariableDeclaration || (p as ts.VariableDeclaration).initializer !== cur) {
    return false;
  }
  const vdl = p.parent;
  return vdl?.kind === SyntaxKind.VariableDeclarationList && (vdl.flags & NodeFlags.Using) !== 0;
}

function getCoreContainerElemTsType(
  ctx: StrictCheckContext,
  type: Type,
  name: "Vec" | "RingRx",
): Type | undefined {
  if (type.isUnionType()) {
    for (const m of type.getTypes() ?? []) {
      const hit = getCoreContainerElemTsType(ctx, m, name);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!type.isTypeReference()) return undefined;
  const sym = getOwnerSymbol(type);
  if (!sym || sym.name !== name || !ctx.isTopLevelCoreExport(sym)) return undefined;
  return ctx.host.getTypeArguments(type)[0];
}

function isOptionalTsType(type: Type): boolean {
  if ((type.flags & (TypeFlags.Null | TypeFlags.Undefined)) !== 0) return true;
  if (type.isUnionType()) {
    return (type.getTypes() ?? []).some((m) => (m.flags & (TypeFlags.Null | TypeFlags.Undefined)) !== 0);
  }
  return false;
}

function isDirectCallCallee(node: Node): boolean {
  const cur = unwrapParentParens(node);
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

function resolveCalleeTargetSymbol(
  ctx: StrictCheckContext,
  callee: Node,
  getRecvTy?: (recv: Node) => Type | undefined,
): TsSymbol | undefined {
  if (callee.kind === SyntaxKind.Identifier) {
    return ctx.resolveSymbol(callee);
  }
  if (callee.kind === SyntaxKind.PropertyAccessExpression) {
    const pa = callee as ts.PropertyAccessExpression;
    const recv = unwrapParens(pa.expression);
    const recvTsType = getRecvTy ? getRecvTy(recv) : ctx.host.getTypeAtLocation(recv);
    if (recvTsType && ctx.ta.isModuleNamespaceType(recvTsType)) {
      return ctx.resolveSymbol(pa);
    }
  } else if (callee.kind === SyntaxKind.ElementAccessExpression) {
    const ea = callee as ts.ElementAccessExpression;
    const memberName = getStaticStringLiteral(ea.argumentExpression);
    if (memberName !== undefined) {
      const recv = unwrapParens(ea.expression);
      const recvTsType = getRecvTy ? getRecvTy(recv) : ctx.host.getTypeAtLocation(recv);
      if (recvTsType && ctx.ta.isModuleNamespaceType(recvTsType)) {
        const propSym = ctx.host.getPropertyOfType(recvTsType, memberName);
        return propSym ? ctx.host.resolveAliased(propSym) : undefined;
      }
    }
  }
  return undefined;
}

function resolveManagedGenericCallArgs(
  ctx: StrictCheckContext,
  call: ts.CallExpression,
  targetFn: ts.FunctionDeclaration,
  calleeSig: ReturnType<typeof parseFnSig>,
  targetLayer: "strict" | "rt",
  reportAt: Node,
  state: ManagedInferState,
  argDepth: number,
): { readonly concreteArgs: StrictType[]; readonly missingNames: string[] } {
  const concreteArgs: StrictType[] = [];
  const missingNames: string[] = [];
  if (call.typeArguments && call.typeArguments.length > 0) {
    const resolvedByName = new Map<string, StrictType>();
    for (let i = 0; i < calleeSig.tparams.length; i++) {
      const tp = calleeSig.tparams[i]!;
      const explicitArg = call.typeArguments[i];
      const taNode = explicitArg ?? targetFn.typeParameters?.[i]?.defaultType;
      if (!taNode) {
        missingNames.push(tp.name);
        resolvedByName.set(tp.name, ERR_T);
        concreteArgs.push(ERR_T);
        continue;
      }
      const resolved = resolveTypeNode(ctx, taNode, {
        layer: targetLayer,
        tparams: explicitArg ? new Map() : resolvedByName,
        allowOwnedStructBody: false,
        allowVoid: false,
        allowAlloc: false,
        reportNode: explicitArg ?? reportAt,
        expansionStack: [],
      });
      if (resolved.k === "error") state.reportedTypeError = true;
      resolvedByName.set(tp.name, resolved);
      concreteArgs.push(resolved);
    }
    return { concreteArgs, missingNames };
  }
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
      argDepth === 0 ? call.arguments[i]! : reportAt,
      state,
      argDepth,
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
      argDepth === 0 ? call.arguments[idx]! : reportAt,
      state,
      argDepth,
    );
    unifyTParams(pTy, at, calleeTpIds, inferred);
  }
  const resolvedByName = new Map<string, StrictType>();
  for (let i = 0; i < calleeSig.tparams.length; i++) {
    const tp = calleeSig.tparams[i]!;
    let bound = inferred.get(tp.id);
    if (!bound) {
      const defNode = targetFn.typeParameters?.[i]?.defaultType;
      if (defNode) {
        bound = resolveTypeNode(ctx, defNode, {
          layer: targetLayer,
          tparams: resolvedByName,
          allowOwnedStructBody: false,
          allowVoid: false,
          allowAlloc: false,
          reportNode: reportAt,
          expansionStack: [],
        });
        if (bound.k === "error") state.reportedTypeError = true;
      }
    }
    if (!bound || bound.k === "error" || containsTParam(bound)) {
      missingNames.push(tp.name);
      resolvedByName.set(tp.name, ERR_T);
      concreteArgs.push(ERR_T);
    } else {
      resolvedByName.set(tp.name, bound);
      concreteArgs.push(bound);
    }
  }
  return { concreteArgs, missingNames };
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
  if (inner.kind === SyntaxKind.NullKeyword) {
    ctx.emitStrict("E4002", reportAt, "'null' is not allowed in strict/rt; use 'undefined'");
    state.reportedTypeError = true;
    return ERR_T;
  }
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
    const sym = resolveCalleeTargetSymbol(ctx, cCallee);
    const fnD = resolveStrictFnFromSymbol(sym);
    if (fnD) {
      const fSig = parseFnSig(ctx, fnD, reportAt);
      if (fSig.tparams.length === 0) return fSig.ret;
      const { concreteArgs, missingNames } = resolveManagedGenericCallArgs(
        ctx,
        ce,
        fnD,
        fSig,
        fSig.layer,
        reportAt,
        state,
        depth + 1,
      );
      if (missingNames.length > 0 || concreteArgs.some((a) => a.k === "error" || containsTParam(a))) {
        return ERR_T;
      }
      const subst = new Map<number, StrictType>();
      for (let i = 0; i < fSig.tparams.length; i++) {
        subst.set(fSig.tparams[i]!.id, concreteArgs[i]!);
      }
      return substStrictType(fSig.ret, subst);
    }
  }
  return ERR_T;
}

/** Phase 4: Check managed-layer call/value sites (E4001 strict-only primitives/Arena.alloc+view, E4002 Vec<Option>.pop & uninferrable generics, E4003 generic value refs, and record managedCallTargets). */
function checkManagedBoundary(ctx: StrictCheckContext, strictTopFns: readonly ts.FunctionDeclaration[]): void {
  const strictTopSet = new Set<Node>(strictTopFns);

  const checkManagedStrictFnRef = (
    targetFn: ts.FunctionDeclaration,
    reportNode: Node,
    verb: "called" | "referenced" | "destructured",
  ): boolean => {
    const fnName = targetFn.name?.text ?? "<fn>";
    if (targetFn.typeParameters && targetFn.typeParameters.length > 0) {
      if (verb !== "called") {
        ctx.emitStrict(
          "E4003",
          reportNode,
          `Generic strict/rt function '${fnName}' cannot be ${verb === "destructured" ? "destructured as a value" : "used as a first-class value"} in managed code; call it directly`,
          { fn: fnName },
        );
        return true;
      }
      return false;
    }
    const sig = parseFnSig(ctx, targetFn, reportNode);
    let blocked = false;
    if (sig.layer === "rt" && sig.unsafe) {
      ctx.emitStrict(
        "E4001",
        reportNode,
        `Managed code cannot ${verb === "called" ? "call" : verb === "destructured" ? "destructure" : "reference"} 'rt+unsafe' function '${sig.name}' (call from 'rt+unsafe' or pass to 'cfn')`,
        { callerLayer: "managed", calleeLayer: "rt+unsafe", callee: sig.name },
      );
      blocked = true;
    }
    if (sig.params.some((p) => hasRawPtrStrictType(p.type)) || hasRawPtrStrictType(sig.ret)) {
      ctx.noteUnsafeOp(reportNode);
      ctx.emitStrict(
        "E4008",
        reportNode,
        `Managed code cannot ${verb === "called" ? "call" : verb === "destructured" ? "destructure" : "reference"} '${sig.name}' because its signature uses raw C pointer/struct types`,
        { op: sig.name },
      );
      blocked = true;
    }
    if (!blocked && verb !== "called") {
      ctx.managedStrictFnRefs.add(targetFn);
    }
    return blocked;
  };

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
        if (
          STRICT_ONLY_ARITH_FNS.has(resolved.name) ||
          STRICT_ONLY_FFI_FNS.has(resolved.name) ||
          STRICT_ONLY_CTORS.has(resolved.name)
        ) {
          if (STRICT_ONLY_FFI_FNS.has(resolved.name) || resolved.name === "Ptr" || resolved.name === "CHandle") {
            ctx.noteUnsafeOp(reportNode);
          }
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
        if (targetFn && checkManagedStrictFnRef(targetFn, reportNode, verb)) {
          return true;
        }
      }
      return false;
    }
    if (isCoreTypeNamed(ctx, containerTy, CORE_PTR_NAMES)) {
      ctx.noteUnsafeOp(reportNode);
      ctx.emitStrict(
        "E4008",
        reportNode,
        `'Ptr.${memberName}' requires '"use unsafe"' in a strict/rt function and cannot be ${verb} in managed code`,
        { op: `Ptr.${memberName}` },
      );
      return true;
    }
    if (memberName === "get" && isCoreTypeNamed(ctx, containerTy, CORE_CHANDLE_NAMES)) {
      ctx.noteUnsafeOp(reportNode);
      ctx.emitStrict(
        "E4008",
        reportNode,
        `'CHandle.get' requires '"use unsafe"' in a strict/rt function and cannot be ${verb} in managed code`,
        { op: "CHandle.get" },
      );
      return true;
    }
    if (
      (memberName === "alloc" || memberName === "view" || memberName === "mark" || memberName === "rewind") &&
      isCoreTypeNamed(ctx, containerTy, CORE_ARENA_NAMES)
    ) {
      ctx.emitStrict(
        "E4001",
        reportNode,
        `'Arena.${memberName}' is a strict/rt-only method and cannot be ${verb} from managed code${verb === "called" ? '; call it inside a "use owned" or "use rt" function' : ""}`,
        { callee: `Arena.${memberName}`, callerLayer: "managed" },
      );
      return true;
    }
    if (memberName === "pop") {
      for (const kind of ["Vec", "RingRx"] as const) {
        const elemTy = getCoreContainerElemTsType(ctx, containerTy, kind);
        if (elemTy && isOptionalTsType(elemTy)) {
          ctx.emitStrict(
            "E4002",
            reportNode,
            `'${kind}<${ctx.host.typeToString(elemTy)}>.pop()' is forbidden because the element type is already optional`,
          );
          return true;
        }
      }
    }
    return false;
  };

  const checkBlanketContainerOrCoreNs = (
    containerTy: Type | undefined,
    memberName: string | undefined,
    reportNode: Node,
    verb: "referenced" | "destructured",
  ): boolean => {
    if (!containerTy) return false;
    if (memberName !== undefined && checkMemberOnType(containerTy, memberName, reportNode, verb)) {
      return true;
    }
    // shortcut: blanket-reject non-call bracket accesses and destructuring on @triad/core namespace & native containers instead of tracking dynamic/alias keys; keep OwnedStruct/RingPair destructuring intact.
    if (isCoreNamespaceType(ctx, containerTy)) {
      ctx.emitStrict(
        "E4001",
        reportNode,
        `'@triad/core' namespace cannot be ${verb === "destructured" ? "destructured" : "bracket-accessed without a direct call"} in managed code`,
        { callerLayer: "managed" },
      );
      return true;
    }
    if (isCoreTypeNamed(ctx, containerTy, CORE_NATIVE_CONTAINER_NAMES)) {
      ctx.emitStrict(
        "E4001",
        reportNode,
        `Native container cannot be ${verb === "destructured" ? "destructured" : "bracket-accessed without a direct call"} in managed code`,
        { callerLayer: "managed" },
      );
      return true;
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
    const props = (inner as ts.ObjectLiteralExpression).properties;
    if (props.length === 0) {
      checkBlanketContainerOrCoreNs(containerTy, undefined, inner, "destructured");
      return;
    }
    for (const prop of props) {
      if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
        const sp = prop as ts.ShorthandPropertyAssignment;
        if (sp.name.kind !== SyntaxKind.Identifier) continue;
        checkBlanketContainerOrCoreNs(containerTy, (sp.name as ts.Identifier).text, sp, "destructured");
      } else if (prop.kind === SyntaxKind.PropertyAssignment) {
        const pa = prop as ts.PropertyAssignment;
        const propName = getStaticObjectLitPropKey(pa.name);
        checkBlanketContainerOrCoreNs(containerTy, propName, pa, "destructured");
        if (!propName) continue;
        const propSym = ctx.host.getPropertyOfType(containerTy, propName);
        const propTy = propSym ? ctx.host.getDeclaredSymbolType(propSym) : undefined;
        walkDestructAssignPattern(pa.initializer, propTy);
      } else {
        checkBlanketContainerOrCoreNs(containerTy, undefined, prop, "destructured");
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
      const isProp = callee.kind === SyntaxKind.PropertyAccessExpression;
      const isElem = callee.kind === SyntaxKind.ElementAccessExpression;
      const calleeCoreCheckNeeded =
        callee.kind === SyntaxKind.Identifier ||
        (isProp &&
          (STRICT_ONLY_ARITH_FNS.has((callee as ts.PropertyAccessExpression).name.text) ||
            STRICT_ONLY_FFI_FNS.has((callee as ts.PropertyAccessExpression).name.text)));
      const coreName = calleeCoreCheckNeeded ? ctx.resolveCoreName(callee) : undefined;
      if (coreName && (STRICT_ONLY_ARITH_FNS.has(coreName) || STRICT_ONLY_FFI_FNS.has(coreName))) {
        if (STRICT_ONLY_FFI_FNS.has(coreName)) ctx.noteUnsafeOp(call);
        ctx.emitStrict(
          "E4001",
          call,
          `'${coreName}' is a strict/rt-only primitive and cannot be called from managed code`,
          { callee: coreName, callerLayer: "managed" },
        );
        for (const arg of call.arguments) walkManaged(arg);
        return;
      }
      if (callee.kind === SyntaxKind.Identifier) {
        const cdecl = ctx.resolveCDecl(callee);
        if (cdecl?.k === "cfn") {
          ctx.noteUnsafeOp(call);
          ctx.emitStrict(
            "E4008",
            call,
            `C function '${cdecl.name}' cannot be called from managed code; wrap it in a '"use owned"' + '"use unsafe"' function`,
            { op: cdecl.name },
          );
          for (const arg of call.arguments) walkManaged(arg);
          return;
        }
      }
      let cachedRecvTy: Type | undefined;
      let hasCachedRecvTy = false;
      const getRecvTy = (recvNode: Node): Type | undefined => {
        if (!hasCachedRecvTy) {
          cachedRecvTy = ctx.host.getTypeAtLocation(recvNode);
          hasCachedRecvTy = true;
        }
        return cachedRecvTy;
      };
      if (isProp || isElem) {
        const recv = unwrapParens(
          isProp
            ? (callee as ts.PropertyAccessExpression).expression
            : (callee as ts.ElementAccessExpression).expression,
        );
        const memberName = isProp
          ? (callee as ts.PropertyAccessExpression).name.text
          : getStaticStringLiteral((callee as ts.ElementAccessExpression).argumentExpression);
        if (memberName !== undefined) {
          if (
            memberName === "create" ||
            memberName === "filled" ||
            memberName === "box" ||
            memberName === "null" ||
            memberName === "sizeOf"
          ) {
            const coreRecv =
              recv.kind === SyntaxKind.Identifier || recv.kind === SyntaxKind.PropertyAccessExpression
                ? ctx.resolveCoreName(recv)
                : undefined;
            if (coreRecv && STRICT_ONLY_CTORS.get(coreRecv)?.has(memberName)) {
              if (coreRecv === "Ptr" || coreRecv === "CHandle") ctx.noteUnsafeOp(call);
              ctx.emitStrict(
                "E4001",
                call,
                `'${coreRecv}.${memberName}' is a strict-layer primitive and cannot be called directly from managed code; construct inside a "use owned" function`,
                { callee: `${coreRecv}.${memberName}`, callerLayer: "managed" },
              );
              for (const arg of call.arguments) walkManaged(arg);
              return;
            }
          }
          if (memberName === "own" || memberName === "ownWith") {
            const coreRecv =
              recv.kind === SyntaxKind.Identifier || recv.kind === SyntaxKind.PropertyAccessExpression
                ? ctx.resolveCoreName(recv)
                : undefined;
            if (coreRecv === "Resource") {
              if (!isDirectUsingInitializer(call)) {
                ctx.emitStrict(
                  "E3004",
                  call,
                  `'Resource.${memberName}' can only appear as the direct initializer of a 'using' declaration`,
                  { kind: "resource-position" },
                );
              }
              const arg0 = call.arguments[0];
              if (arg0) {
                const a0Ty = ctx.host.getTypeAtLocation(arg0);
                if (a0Ty && isCoreTypeNamed(ctx, a0Ty, CORE_PTR_NAMES)) {
                  ctx.noteUnsafeOp(call);
                  ctx.emitStrict(
                    "E4008",
                    call,
                    `'Resource.${memberName}' on raw 'Ptr'/'ConstPtr' requires '"use unsafe"' in a strict/rt function`,
                  );
                }
              }
            }
          }
          if (checkMemberOnType(getRecvTy(recv), memberName, call, "called")) {
            walkManaged(recv);
            for (const arg of call.arguments) walkManaged(arg);
            return;
          }
        }
      }

      // Record managedCallTargets and trigger monomorphization on managed calls to strict/rt functions (direct or module-namespace).
      const targetSym = resolveCalleeTargetSymbol(ctx, callee, getRecvTy);
      const targetFn = resolveStrictFnFromSymbol(targetSym);
      if (targetFn) {
        const targetLayer = getFunctionDeclLayer(targetFn) as "strict" | "rt";
        const calleeSig = parseFnSig(ctx, targetFn, call);
        if (calleeSig.layer === "rt" && calleeSig.unsafe) {
          ctx.emitStrict(
            "E4001",
            call,
            `Managed code cannot call 'rt+unsafe' function '${calleeSig.name}' (call from 'rt+unsafe' or pass to 'cfn')`,
            { callerLayer: "managed", calleeLayer: "rt+unsafe", callee: calleeSig.name },
          );
        }
        const hasRawSig =
          calleeSig.params.some((p) => hasRawPtrStrictType(p.type)) ||
          hasRawPtrStrictType(calleeSig.ret);
        if (hasRawSig) {
          ctx.noteUnsafeOp(call);
          ctx.emitStrict(
            "E4008",
            call,
            `Managed code cannot call '${calleeSig.name}' because its signature uses raw C pointer/struct types`,
            { op: calleeSig.name },
          );
        }
        if (calleeSig.tparams.length === 0) {
          ctx.managedCallTargets.set(call, {
            fnDecl: targetFn,
            fnName: calleeSig.name,
            layer: calleeSig.layer,
            unsafe: calleeSig.unsafe,
            monoKey: ctx.getMonoKey(targetFn, []),
            irName: ctx.getIrName(targetFn, []),
            concreteParams: calleeSig.params.map((p) => ({ name: p.name, type: p.type })),
            concreteRet: calleeSig.ret,
          });
        } else {
          const inferState: ManagedInferState = { reportedTypeError: false };
          const { concreteArgs, missingNames } = resolveManagedGenericCallArgs(
            ctx,
            call,
            targetFn,
            calleeSig,
            targetLayer,
            call,
            inferState,
            0,
          );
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
            const concreteParams = calleeSig.params.map((p) => ({
              name: p.name,
              type: substStrictType(p.type, substMap),
            }));
            const concreteRet = substStrictType(calleeSig.ret, substMap);
            if (
              !hasRawSig &&
              (concreteParams.some((p) => hasRawPtrStrictType(p.type)) || hasRawPtrStrictType(concreteRet))
            ) {
              ctx.noteUnsafeOp(call);
              ctx.emitStrict(
                "E4008",
                call,
                `Managed code cannot call '${calleeSig.name}' because its instantiated signature uses raw C pointer/struct types`,
                { op: calleeSig.name },
              );
            }
            ctx.managedCallTargets.set(call, {
              fnDecl: targetFn,
              fnName: calleeSig.name,
              layer: calleeSig.layer,
              unsafe: calleeSig.unsafe,
              monoKey: ctx.getMonoKey(targetFn, concreteArgs),
              irName: ctx.getIrName(targetFn, concreteArgs),
              concreteParams,
              concreteRet,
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
      const recv = unwrapParens(ea.expression);
      if (memberName !== undefined) {
        const coreRecv =
          recv.kind === SyntaxKind.Identifier || recv.kind === SyntaxKind.PropertyAccessExpression
            ? ctx.resolveCoreName(recv)
            : undefined;
        if (coreRecv && STRICT_ONLY_CTORS.get(coreRecv)?.has(memberName)) {
          if (coreRecv === "Ptr" || coreRecv === "CHandle") ctx.noteUnsafeOp(ea);
          ctx.emitStrict(
            "E4001",
            ea,
            `'${coreRecv}.${memberName}' is a strict-layer primitive and cannot be referenced from managed code`,
            { callee: `${coreRecv}.${memberName}`, callerLayer: "managed" },
          );
          return;
        }
      }
      if (!isDirectCallCallee(ea)) {
        const recvTy = ctx.host.getTypeAtLocation(recv);
        if (checkBlanketContainerOrCoreNs(recvTy, memberName, ea, "referenced")) {
          walkManaged(recv);
          walkManaged(ea.argumentExpression);
          return;
        }
      }
      node.forEachChild(walkManaged);
      return;
    }

    if (node.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = node as ts.PropertyAccessExpression;
      const coreName = ctx.resolveCoreName(pa);
      if (coreName && (STRICT_ONLY_ARITH_FNS.has(coreName) || STRICT_ONLY_FFI_FNS.has(coreName))) {
        if (STRICT_ONLY_FFI_FNS.has(coreName)) ctx.noteUnsafeOp(pa);
        ctx.emitStrict(
          "E4001",
          pa,
          `'${coreName}' is a strict/rt-only primitive and cannot be referenced from managed code`,
          { callee: coreName, callerLayer: "managed" },
        );
        return;
      }
      if (coreName && STRICT_ONLY_CTORS.has(coreName)) {
        if (coreName === "Ptr" || coreName === "CHandle") ctx.noteUnsafeOp(pa);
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
        if (coreRecv === "Ptr" || coreRecv === "CHandle") ctx.noteUnsafeOp(pa);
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
        !(ctx.ta.isModuleNamespaceType(recvTy) && isDirectCallCallee(pa)) &&
        (pa.name.text === "alloc" ||
          pa.name.text === "view" ||
          pa.name.text === "mark" ||
          pa.name.text === "rewind" ||
          pa.name.text === "pop" ||
          pa.name.text === "get" ||
          isCoreTypeNamed(ctx, recvTy, CORE_PTR_NAMES) ||
          ctx.ta.isModuleNamespaceType(recvTy))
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
      if (!isDeclarationOrMemberName(id, false)) {
        const coreName = ctx.resolveCoreName(id);
        if (coreName && (STRICT_ONLY_ARITH_FNS.has(coreName) || STRICT_ONLY_FFI_FNS.has(coreName))) {
          if (STRICT_ONLY_FFI_FNS.has(coreName)) ctx.noteUnsafeOp(id);
          ctx.emitStrict(
            "E4001",
            id,
            `'${coreName}' is a strict/rt-only primitive and cannot be referenced from managed code`,
            { callee: coreName, callerLayer: "managed" },
          );
          return;
        }
        if (coreName && STRICT_ONLY_CTORS.has(coreName)) {
          if (coreName === "Ptr" || coreName === "CHandle") ctx.noteUnsafeOp(id);
          ctx.emitStrict(
            "E4001",
            id,
            `'${coreName}' constructor namespace is strict-only and cannot be referenced from managed code`,
            { callee: coreName, callerLayer: "managed" },
          );
          return;
        }
        const cdecl = ctx.resolveCDecl(id);
        if (cdecl && (cdecl.k === "cfn" || cdecl.k === "cconst")) {
          ctx.noteUnsafeOp(id);
          ctx.emitStrict(
            "E4008",
            id,
            `C ${cdecl.k === "cfn" ? "function" : "constant"} '${cdecl.name}' cannot be used from managed code; wrap in a '"use owned"' + '"use unsafe"' function`,
            { op: cdecl.name },
          );
          return;
        }
        if (!isDirectCallCallee(id)) {
          const sym = ctx.resolveSymbol(id);
          const targetFn = resolveStrictFnFromSymbol(sym);
          if (targetFn && checkManagedStrictFnRef(targetFn, id, "referenced")) {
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
        if (obp.elements.length === 0) {
          checkBlanketContainerOrCoreNs(containerTy, undefined, obp, "destructured");
        } else {
          for (const el of obp.elements) {
            const propName = el.propertyName
              ? getStaticPropName(el.propertyName)
              : !el.dotDotDotToken && el.name?.kind === SyntaxKind.Identifier
                ? (el.name as ts.Identifier).text
                : undefined;
            checkBlanketContainerOrCoreNs(containerTy, propName, el, "destructured");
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
    file: safeRealpath(ctx.sf.fileName),
    validStrictFns,
    monomorphizations: ctx.monomorphizations,
    checkedBodies: ctx.checkedBodies,
    templateBodies: ctx.templateBodies,
    managedCallTargets: ctx.managedCallTargets,
    managedStrictFnRefs: ctx.managedStrictFnRefs,
    managedSliceGroups: ctx.managedSliceGroups,
    consumingDestructs: ctx.consumingDestructs,
    isolateEntries: ctx.isolateEntries,
    rtAudioKernels: ctx.rtAudioKernels,
    moduleConstTypes: ctx.moduleConstCache,
    moduleConstValues: ctx.moduleConstValues,
    errorFns: ctx.errorFns,
    unsafeOps: ctx.unsafeOps,
    ptrSizeOfs: ctx.ptrSizeOfs,
    importedCSpecs: ctx.importedCSpecs,
  };
}
