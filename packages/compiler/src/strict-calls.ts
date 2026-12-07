// Call expression checking for strict/rt: @kw4r3n/triad-core primitives, Math/Number subset, user functions, C FFI, and ensures predicates.
import {
  BANNED_AMBIENT_GLOBALS,
  BANNED_AMBIENT_MEMBERS,
  getSourceFileOf,
  getStaticStringLiteral,
  unwrapParens,
} from "./ast-utils.ts";
import { isCAbiParamType, isCAbiReturnType, type CFnDecl } from "./cdecl.ts";
import {
  checkAssignCompat,
  declareVar,
  errSite,
  lookupVar,
  popScope,
  pushScope,
  resolveLocalType,
  type BodyCheckEnv,
  type BodyExprOps,
} from "./strict-body-state.ts";
import {
  checkContainerMethodCall,
  checkCoreStaticMethodCall,
  unwrapOption,
} from "./strict-calls-containers.ts";
import {
  ALLOWED_MATH_UNARY,
  ALLOWED_MATH_VARIADIC,
  ALLOWED_NUMBER_PREDS,
  STRICT_ONLY_ARITH_FNS,
  getFunctionDeclLayer,
  isSimpleLiteralExpr,
  isSymbolDisposeExpr,
  resolveFnDeclFromSymbol,
  resolveModuleFnDecl,
  unifyTParams,
} from "./strict-context.ts";
import { parseFnSig, resolveTypeNode } from "./strict-resolve.ts";
import {
  BOOL_T,
  ERR_T,
  F32_T,
  F64_T,
  NEVER_T,
  NUM_TYPE_SET,
  SAT_CAST_TARGETS,
  VOID_T,
  checkNumericLiteralRange,
  containsTParam,
  fnT,
  formatStrictType,
  hasRawPtrStrictType,
  isAssignableStrictType,
  isFloatNum,
  isIntNum,
  isNumType,
  numT,
  ptrT,
  sliceT,
  substStrictType,
  unwrapBorrow,
  type NumType,
  type StrictType,
} from "./strict-types.ts";
import { SyntaxKind, type Node, type TsSymbol, type ts } from "./ts-host.ts";

export type { BodyExprOps } from "./strict-body-state.ts";

function checkEnsuresPredicate(env: BodyCheckEnv, predNode: Node, ops: BodyExprOps): void {
  const inner = unwrapParens(predNode);
  if (inner.kind === SyntaxKind.ArrowFunction || inner.kind === SyntaxKind.FunctionExpression) {
    const fn = inner as ts.ArrowFunction | ts.FunctionExpression;
    pushScope(env);
    env.retStack.push({ type: BOOL_T, explicit: true });
    try {
      const p = fn.parameters[0];
      if (p && p.name.kind === SyntaxKind.Identifier) {
        let pTy = env.expectedRet;
        if (p.type) {
          pTy = resolveLocalType(env, p.type);
          if (env.sig.explicitRet && env.expectedRet.k !== "error" && pTy.k !== "error") {
            checkAssignCompat(env, env.expectedRet, pTy, p.type, "'ensures' predicate parameter");
          }
        }
        declareVar(env, (p.name as ts.Identifier).text, pTy, true);
      }
      if (fn.body.kind === SyntaxKind.Block) {
        ops.checkBlockStmts(env, (fn.body as ts.Block).statements, false);
      } else {
        ops.checkExpr(env, fn.body, BOOL_T);
      }
    } finally {
      env.retStack.pop();
      popScope(env);
    }
    return;
  }
  ops.checkExpr(env, inner, undefined);
}

function checkDirectCFnCall(
  env: BodyCheckEnv,
  call: ts.CallExpression,
  cdecl: CFnDecl,
  viaCCallRt: boolean,
  ops: BodyExprOps,
): StrictType {
  env.ctx.noteUnsafeOp(errSite(env, call));
  if (!env.unsafe) {
    env.ctx.emitStrict(
      "E4008",
      errSite(env, call),
      viaCCallRt
        ? `'cCallRt(${cdecl.name}, ...)' requires '"use unsafe"'`
        : `Calling C function '${cdecl.name}' requires '"use unsafe"'`,
      { op: viaCCallRt ? "cCallRt" : cdecl.name },
    );
  }
  if (env.inContractDepth > 0) {
    env.ctx.emitStrict(
      "E6002",
      errSite(env, call),
      `Contract cannot call C function '${cdecl.name}'`,
      { kind: "nondet-call", name: cdecl.name },
    );
  }
  if (!viaCCallRt && env.layer === "rt") {
    env.ctx.emitStrict(
      "E4001",
      errSite(env, call),
      `Cannot call C function '${cdecl.name}' directly from 'use rt'; use 'cCallRt(${cdecl.name}, ...)' instead`,
      { callee: cdecl.name, callerLayer: "rt" },
    );
  }
  const argOffset = viaCCallRt ? 1 : 0;
  const paramOffset = viaCCallRt ? 1 : 0;
  const expectedCount = Math.max(0, cdecl.params.length - paramOffset);
  const actualCount = Math.max(0, call.arguments.length - argOffset);
  if (actualCount !== expectedCount) {
    env.ctx.emitStrict(
      "E4007",
      errSite(env, call),
      `C function '${cdecl.name}' expects ${expectedCount} argument(s)${viaCCallRt ? " after callee" : ""}, got ${actualCount}`,
    );
  }
  for (let i = argOffset; i < call.arguments.length; i++) {
    const arg = call.arguments[i]!;
    const pTy = cdecl.params[i - argOffset + paramOffset];
    const at = ops.checkExpr(env, arg, pTy);
    if (pTy) {
      checkAssignCompat(env, at, pTy, arg, `argument ${i + 1 - argOffset} of C function '${cdecl.name}'`, true);
    }
  }
  env.cFnCallTargets.set(call, cdecl);
  return cdecl.ret;
}

function checkCoreFunctionCall(
  env: BodyCheckEnv,
  call: ts.CallExpression,
  coreCalleeName: string,
  want: StrictType | undefined,
  ops: BodyExprOps,
): StrictType {
  if (coreCalleeName === "requires" || coreCalleeName === "invariant") {
    env.inContractDepth++;
    try {
      for (const arg of call.arguments) ops.checkExpr(env, arg, BOOL_T);
    } finally {
      env.inContractDepth--;
    }
    return VOID_T;
  }
  if (coreCalleeName === "ensures") {
    const pred = call.arguments[0];
    if (pred) {
      env.inContractDepth++;
      try {
        checkEnsuresPredicate(env, pred, ops);
      } finally {
        env.inContractDepth--;
      }
    }
    return VOID_T;
  }
  if (coreCalleeName === "cfn") {
    env.ctx.noteUnsafeOp(errSite(env, call));
    if (!env.unsafe) {
      env.ctx.emitStrict("E4008", errSite(env, call), "'cfn' requires '\"use unsafe\"'", { op: "cfn" });
    }
    if (env.inContractDepth > 0) {
      env.ctx.emitStrict("E6002", errSite(env, call), "Contract cannot call 'cfn'");
    }
    const arg0 = call.arguments[0];
    if (!arg0 || call.arguments.length !== 1) {
      env.ctx.emitStrict("E4007", errSite(env, call), "'cfn' expects exactly 1 argument");
      return ERR_T;
    }
    const targetFn = resolveModuleFnDecl(env.ctx, arg0, {
      isLocalVar: (name) => lookupVar(env, name) !== undefined,
    });
    if (!targetFn) {
      env.ctx.emitStrict(
        "E4003",
        errSite(env, arg0),
        "'cfn' takes the name of a module-level non-generic 'use rt' function",
      );
      return ERR_T;
    }
    const targetLayer = getFunctionDeclLayer(targetFn);
    if (targetLayer !== "rt") {
      env.ctx.emitStrict(
        "E4001",
        errSite(env, arg0),
        `'cfn' requires a 'use rt' function, not '${targetLayer}' function '${targetFn.name?.text ?? "<fn>"}'`,
        { callerLayer: env.layer, calleeLayer: targetLayer },
      );
      return ERR_T;
    }
    const sig = parseFnSig(env.ctx, targetFn, errSite(env, arg0));
    if (sig.tparams.length > 0) {
      env.ctx.emitStrict("E4003", errSite(env, arg0), `'cfn' cannot take generic function '${sig.name}'`);
      return ERR_T;
    }
    const badParam = sig.params.find((p) => !isCAbiParamType(p.type));
    if (badParam || !isCAbiReturnType(sig.ret)) {
      env.ctx.emitStrict(
        "E4007",
        errSite(env, arg0),
        `Signature of '${sig.name}' cannot cross the C ABI boundary in 'cfn'`,
      );
      return ERR_T;
    }
    if (env.layer === "rt") {
      env.ctx.recordRtEdge(env.fnDecl, targetFn, errSite(env, arg0));
    }
    env.cfnTargets.set(call, targetFn);
    return ptrT(fnT(sig.params.map((p) => p.type), sig.ret));
  }
  if (coreCalleeName === "cCallRt") {
    env.ctx.noteUnsafeOp(errSite(env, call));
    if (env.layer !== "rt") {
      env.ctx.emitStrict(
        "E4001",
        errSite(env, call),
        "'cCallRt' is only allowed inside '\"use rt\"' + '\"use unsafe\"' functions; call C functions directly with 'Ffi' in '\"use owned\"'",
        { callee: "cCallRt", callerLayer: env.layer },
      );
    }
    const arg0 = call.arguments[0];
    if (!arg0) {
      env.ctx.emitStrict("E4007", errSite(env, call), "'cCallRt' requires a C function as its first argument");
      return ERR_T;
    }
    const cdecl = env.ctx.resolveCDecl(unwrapParens(arg0));
    if (cdecl?.k !== "cfn") {
      env.ctx.emitStrict(
        "E4003",
        errSite(env, arg0),
        "First argument to 'cCallRt' must be a C function imported from '\"c:...\"'",
      );
      for (let i = 1; i < call.arguments.length; i++) ops.checkExpr(env, call.arguments[i]!, undefined);
      return ERR_T;
    }
    return checkDirectCFnCall(env, call, cdecl, true, ops);
  }
  if (coreCalleeName === "panic") {
    // Allow string literal message argument in panic("...").
    const msg = call.arguments[0];
    if (msg) {
      const inner = unwrapParens(msg);
      if (inner.kind !== SyntaxKind.StringLiteral && inner.kind !== SyntaxKind.NoSubstitutionTemplateLiteral) {
        env.ctx.emitStrict("E4002", errSite(env, msg), "'panic' message in strict/rt must be a string literal");
      }
    }
    return NEVER_T;
  }
  if (coreCalleeName === "test") {
    return VOID_T; // Overlay emits E6003.
  }
  if (coreCalleeName === "bytes") {
    if (call.typeArguments && call.typeArguments.length > 0) {
      env.ctx.emitStrict("E4001", errSite(env, call), "'bytes' does not take type arguments");
      return ERR_T;
    }
    const text =
      call.arguments.length === 1 && call.arguments[0]
        ? getStaticStringLiteral(call.arguments[0])
        : undefined;
    if (text === undefined) {
      env.ctx.emitStrict(
        "E4007",
        errSite(env, call.arguments[0] ?? call),
        "'bytes' requires a single static string literal argument",
      );
      return sliceT(numT("u8"));
    }
    if (Buffer.byteLength(text, "utf8") > 0x7fffffff) {
      env.ctx.emitStrict("E4007", errSite(env, call.arguments[0]!), "'bytes' literal exceeds maximum byte length");
    }
    return sliceT(numT("u8"));
  }
  const castTargetName = NUM_TYPE_SET.has(coreCalleeName)
    ? (coreCalleeName as NumType)
    : SAT_CAST_TARGETS.get(coreCalleeName);
  if (castTargetName) {
    const target = numT(castTargetName);
    const arg = call.arguments[0];
    if (arg) {
      const lit = isSimpleLiteralExpr(arg);
      if (lit) {
        if (lit.isBigInt) {
          // BigInt literal passed to numeric conversion (e.g. i32(1n) or i64(1n)): allowed as numeric cast.
          const asI64 = checkNumericLiteralRange("i64", lit.raw, lit.negated, true);
          const asU64 = checkNumericLiteralRange("u64", lit.raw, lit.negated, true);
          if (asI64 && asU64) {
            env.ctx.emitStrict("E2008", errSite(env, arg), asI64);
          }
        } else {
          // Number literal passed to conversion: check finite (runtime cast handles range/truncation).
          const v = Number(lit.raw.replaceAll("_", ""));
          if (!Number.isFinite(v)) {
            env.ctx.emitStrict("E2008", errSite(env, arg), `Numeric literal '${lit.raw}' is not finite`);
          }
        }
      } else {
        const at = ops.checkExpr(env, arg, undefined);
        if (at.k !== "error" && at.k !== "never" && !isNumType(at) && !(env.isTemplate && at.k === "tparam")) {
          env.ctx.emitStrict(
            "E2003",
            errSite(env, arg),
            `Numeric conversion '${coreCalleeName}(...)' requires a numeric argument (got '${formatStrictType(at)}')`,
          );
        }
      }
    }
    return target;
  }
  if (STRICT_ONLY_ARITH_FNS.has(coreCalleeName)) {
    if (call.arguments.length !== 2) {
      env.ctx.emitStrict("E2003", errSite(env, call), `'${coreCalleeName}' requires exactly 2 integer arguments`);
      return ERR_T;
    }
    const a0 = call.arguments[0]!;
    const a1 = call.arguments[1]!;
    const numWant = want?.k === "num" ? want : undefined;
    const l0 = isSimpleLiteralExpr(a0);
    const l1 = isSimpleLiteralExpr(a1);
    let t0: StrictType;
    let t1: StrictType;
    if (l0 && !l1) {
      t1 = ops.checkExpr(env, a1, numWant);
      t0 = ops.checkExpr(env, a0, t1.k === "num" ? t1 : numWant);
    } else {
      t0 = ops.checkExpr(env, a0, numWant);
      t1 = ops.checkExpr(env, a1, t0.k === "num" ? t0 : numWant);
    }
    if (t0.k === "error" || t1.k === "error") return ERR_T;
    if (t0.k === "never" && (t1.k === "never" || (isNumType(t1) && isIntNum(t1.name)))) return t0;
    if (t1.k === "never" && isNumType(t0) && isIntNum(t0.name)) return t1;
    if (env.isTemplate && (t0.k === "tparam" || t1.k === "tparam")) {
      return t0.k === "tparam" ? t0 : t1;
    }
    if (!isNumType(t0) || !isNumType(t1) || !isIntNum(t0.name) || !isIntNum(t1.name)) {
      env.ctx.emitStrict(
        "E2003",
        errSite(env, call),
        `'${coreCalleeName}' requires matching integer arguments (got '${formatStrictType(t0)}' and '${formatStrictType(t1)}')`,
      );
      return ERR_T;
    }
    if (t0.name !== t1.name) {
      env.ctx.emitStrict(
        "E2003",
        errSite(env, call),
        `'${coreCalleeName}' requires matching integer widths (got '${t0.name}' and '${t1.name}')`,
      );
      return ERR_T;
    }
    return t0;
  }
  if (coreCalleeName === "rtAudioKernel") {
    env.ctx.emitStrict(
      "E2013",
      errSite(env, call),
      "'rtAudioKernel' must be called in the managed layer (cannot be called inside strict/rt)",
    );
    return ERR_T;
  }
  if (coreCalleeName === "createHostAlloc") {
    if (env.layer === "rt") return ERR_T; // Overlay emits E4006.
    env.ctx.emitStrict("E4001", errSite(env, call), "'createHostAlloc' is managed-only and cannot be called in strict/rt");
    return ERR_T;
  }
  // Other @kw4r3n/triad-core exports (e.g. runTests, etc.)
  env.ctx.emitStrict(
    "E4001",
    errSite(env, call),
    `'@kw4r3n/triad-core.${coreCalleeName}' is managed-only and cannot be called in strict/rt`,
  );
  return ERR_T;
}

function checkAmbientMathOrNumberCall(
  env: BodyCheckEnv,
  call: ts.CallExpression,
  recvNode: Node,
  methodName: string,
  ops: BodyExprOps,
): StrictType | undefined {
  // Math.* deterministic IEEE-754 subset (Decision 3)
  if (env.ctx.isAmbientDefaultLibId(recvNode, "Math")) {
    if (BANNED_AMBIENT_MEMBERS.get("Math")?.has(methodName)) return ERR_T; // Overlay already emits E5001.
    if (ALLOWED_MATH_UNARY.has(methodName)) {
      const arg = call.arguments[0];
      if (arg) {
        const at = ops.checkExpr(env, arg, F64_T);
        checkAssignCompat(env, at, F64_T, arg, `'Math.${methodName}'`);
      }
      return F64_T;
    }
    if (methodName === "fround") {
      const arg = call.arguments[0];
      if (arg) {
        const at = ops.checkExpr(env, arg, F64_T);
        checkAssignCompat(env, at, F64_T, arg, "'Math.fround'");
      }
      return F32_T;
    }
    if (ALLOWED_MATH_VARIADIC.has(methodName)) {
      for (const arg of call.arguments) {
        const at = ops.checkExpr(env, arg, F64_T);
        checkAssignCompat(env, at, F64_T, arg, `'Math.${methodName}'`);
      }
      return F64_T;
    }
    env.ctx.emitStrict(
      "E4001",
      errSite(env, call),
      `'Math.${methodName}' is not in the deterministic IEEE-754 strict/rt subset`,
      { member: `Math.${methodName}` },
    );
    return ERR_T;
  }

  // Number.* deterministic IEEE-754 subset (Decision 3)
  if (env.ctx.isAmbientDefaultLibId(recvNode, "Number")) {
    if (ALLOWED_NUMBER_PREDS.has(methodName)) {
      const arg = call.arguments[0];
      if (arg) {
        const at = ops.checkExpr(env, arg, F64_T);
        if (at.k !== "error" && !(at.k === "num" && isFloatNum(at.name))) {
          checkAssignCompat(env, at, F64_T, arg, `'Number.${methodName}'`);
        }
      }
      return BOOL_T;
    }
    env.ctx.emitStrict(
      "E4001",
      errSite(env, call),
      `'Number.${methodName}' is not in the strict/rt subset`,
      { member: `Number.${methodName}` },
    );
    return ERR_T;
  }

  return undefined;
}

function checkDirectUserFnCall(
  env: BodyCheckEnv,
  call: ts.CallExpression,
  sym: TsSymbol | undefined,
  calleeName: string,
  want: StrictType | undefined,
  ops: BodyExprOps,
): StrictType {
  if (!sym) return ERR_T;
  if (env.ctx.hasRtCapabilityType(call, env.layer)) return ERR_T; // Overlay already emits E4006.

  const targetFn = resolveFnDeclFromSymbol(sym);
  if (!targetFn) {
    env.ctx.emitStrict("E4001", errSite(env, call), `Callee '${calleeName}' is not a strict/rt function`);
    return ERR_T;
  }

  const targetLayer = getFunctionDeclLayer(targetFn);
  if (targetLayer === "managed") {
    env.ctx.emitStrict(
      "E4001",
      errSite(env, call),
      `'${env.layer}' function '${env.sig.name}' cannot call managed function '${calleeName}'`,
      { callerLayer: env.layer, calleeLayer: "managed", callee: calleeName },
    );
    return ERR_T;
  }
  if (env.layer === "rt" && targetLayer === "strict") {
    env.ctx.emitStrict(
      "E4001",
      errSite(env, call),
      `'use rt' function '${env.sig.name}' cannot call 'use owned' function '${calleeName}'`,
      { callerLayer: "rt", calleeLayer: "strict", callee: calleeName },
    );
    return ERR_T;
  }

  if (env.layer === "rt" && targetLayer === "rt") {
    env.ctx.recordRtEdge(env.fnDecl, targetFn, errSite(env, call));
  }

  const calleeSig = parseFnSig(env.ctx, targetFn, errSite(env, call));

  if (calleeSig.layer === "rt" && calleeSig.unsafe && !(env.layer === "rt" && env.unsafe)) {
    env.ctx.emitStrict(
      "E4001",
      errSite(env, call),
      `'${env.layer}' function '${env.sig.name}' cannot call 'rt+unsafe' function '${calleeSig.name}' (call from 'rt+unsafe' or pass to 'cfn')`,
      { callerLayer: env.layer, calleeLayer: "rt+unsafe", callee: calleeSig.name },
    );
  }
  const hasRawSig =
    calleeSig.params.some((p) => hasRawPtrStrictType(p.type)) ||
    hasRawPtrStrictType(calleeSig.ret);
  if (hasRawSig) {
    env.ctx.noteUnsafeOp(errSite(env, call));
    if (!env.unsafe) {
      env.ctx.emitStrict(
        "E4008",
        errSite(env, call),
        `Calling '${calleeSig.name}' with raw C pointer/struct in its signature requires '"use unsafe"'`,
        { op: calleeSig.name },
      );
    }
  }
  if (env.inContractDepth > 0 && calleeSig.unsafe) {
    env.ctx.emitStrict(
      "E6002",
      errSite(env, call),
      `Contract cannot call '"use unsafe"' function '${calleeSig.name}'`,
      { kind: "nondet-call", name: calleeSig.name },
    );
  }

  // Handle monomorphic vs generic callee.
  if (calleeSig.tparams.length === 0) {
    for (let i = 0; i < call.arguments.length; i++) {
      const pTy = calleeSig.params[i]?.type;
      const at = ops.checkExpr(env, call.arguments[i]!, pTy);
      if (pTy) {
        checkAssignCompat(env, at, pTy, call.arguments[i]!, `argument ${i + 1} of '${calleeSig.name}'`, true);
      }
    }
    env.callTargets.set(call, {
      fnDecl: targetFn,
      fnName: calleeSig.name,
      layer: calleeSig.layer,
      unsafe: calleeSig.unsafe,
      monoKey: env.ctx.getMonoKey(targetFn, []),
      irName: env.ctx.getIrName(targetFn, []),
      concreteParams: calleeSig.params.map((p) => ({ name: p.name, type: p.type })),
      concreteRet: calleeSig.ret,
    });
    return calleeSig.ret;
  }

  // Generic callee: resolve explicit type args or infer from arguments / return want.
  const calleeTpIds = new Set(calleeSig.tparams.map((tp) => tp.id));
  const inferred = new Map<number, StrictType>();
  const pass1Checked = new Map<number, StrictType>();
  if (call.typeArguments && call.typeArguments.length > 0) {
    for (let i = 0; i < calleeSig.tparams.length; i++) {
      const taNode = call.typeArguments[i];
      if (taNode) {
        inferred.set(calleeSig.tparams[i]!.id, resolveLocalType(env, taNode));
      }
    }
  } else {
    // Pass 1: infer from non-literal arguments whose parameter types actually contain type parameters.
    const deferredLitIdx: number[] = [];
    for (let i = 0; i < call.arguments.length; i++) {
      const arg = call.arguments[i]!;
      const pTy = calleeSig.params[i]?.type;
      if (!pTy || !containsTParam(pTy)) continue;
      if (isSimpleLiteralExpr(arg)) {
        deferredLitIdx.push(i);
        continue;
      }
      const substP = substStrictType(pTy, inferred);
      const at = ops.checkExpr(env, arg, containsTParam(substP) ? undefined : substP);
      pass1Checked.set(i, at);
      unifyTParams(pTy, at, calleeTpIds, inferred);
    }
    // Pass 1b: infer remaining from contextual return type `want`.
    if (want) {
      unifyTParams(calleeSig.ret, want, calleeTpIds, inferred);
    }
    // Pass 1c: infer any still-unbound from literal arguments.
    for (const idx of deferredLitIdx) {
      const pTy = calleeSig.params[idx]?.type;
      if (!pTy) continue;
      const substP = substStrictType(pTy, inferred);
      const at = ops.checkExpr(env, call.arguments[idx]!, containsTParam(substP) ? undefined : substP);
      pass1Checked.set(idx, at);
      unifyTParams(pTy, at, calleeTpIds, inferred);
    }
  }

  // Fill any omitted or still-unbound type parameters from their defaultType (with preceding callee type params in scope).
  const resolvedByName = new Map<string, StrictType>();
  for (let i = 0; i < calleeSig.tparams.length; i++) {
    const tp = calleeSig.tparams[i]!;
    let bound = inferred.get(tp.id);
    if (!bound) {
      const defNode = targetFn.typeParameters?.[i]?.defaultType;
      if (defNode) {
        bound = resolveTypeNode(env.ctx, defNode, {
          layer: calleeSig.layer,
          tparams: resolvedByName,
          allowOwnedStructBody: false,
          allowVoid: false,
          allowAlloc: false,
          reportNode: errSite(env, call),
          expansionStack: [],
        });
        inferred.set(tp.id, bound);
      }
    }
    if (bound) {
      resolvedByName.set(tp.name, bound);
    } else {
      // Mask unbound type params so subsequent defaultType resolutions cannot capture an outer type of the same name.
      resolvedByName.set(tp.name, ERR_T);
    }
  }

  const missingNames: string[] = [];
  const concreteArgs: StrictType[] = [];
  for (const tp of calleeSig.tparams) {
    const bound = inferred.get(tp.id);
    if (!bound) {
      missingNames.push(tp.name);
      concreteArgs.push(ERR_T);
    } else {
      concreteArgs.push(bound);
    }
  }

  // Check all arguments against substituted parameter types (reuse pass 1 result if already assignable).
  for (let i = 0; i < call.arguments.length; i++) {
    const rawP = calleeSig.params[i]?.type;
    const pTy = rawP ? substStrictType(rawP, inferred) : undefined;
    const prevAt = pass1Checked.get(i);
    if (prevAt && pTy && !containsTParam(pTy) && isAssignableStrictType(prevAt, pTy, true)) {
      continue;
    }
    const at = ops.checkExpr(env, call.arguments[i]!, pTy && !containsTParam(pTy) ? pTy : undefined);
    if (pTy && !containsTParam(pTy)) {
      checkAssignCompat(env, at, pTy, call.arguments[i]!, `argument ${i + 1} of '${calleeSig.name}'`, true);
    }
  }

  if (missingNames.length > 0) {
    env.ctx.emitStrict(
      "E4002",
      errSite(env, call),
      `Cannot infer type argument${missingNames.length > 1 ? "s" : ""} '${missingNames.join(", ")}' for generic function '${calleeSig.name}'; specify explicit type arguments`,
      { fn: calleeSig.name, missingTypeParams: missingNames },
    );
  }
  if (concreteArgs.some((a) => a.k === "error")) {
    return ERR_T;
  }

  if (env.isTemplate) {
    env.ctx.recordGenericEdge(env.fnDecl, targetFn, concreteArgs, errSite(env, call));
  } else {
    env.ctx.hooks.instantiateGenericFn(env.ctx, targetFn, concreteArgs, errSite(env, call));
  }

  const concreteParams = calleeSig.params.map((p) => ({
    name: p.name,
    type: substStrictType(p.type, inferred),
  }));
  const concreteRet = substStrictType(calleeSig.ret, inferred);
  if (
    !hasRawSig &&
    (concreteParams.some((p) => hasRawPtrStrictType(p.type)) || hasRawPtrStrictType(concreteRet))
  ) {
    env.ctx.noteUnsafeOp(errSite(env, call));
    if (!env.unsafe) {
      env.ctx.emitStrict(
        "E4008",
        errSite(env, call),
        `Calling '${calleeSig.name}' with raw C pointer/struct in its instantiated signature requires '"use unsafe"'`,
        { op: calleeSig.name },
      );
    }
  }
  env.callTargets.set(call, {
    fnDecl: targetFn,
    fnName: calleeSig.name,
    layer: calleeSig.layer,
    unsafe: calleeSig.unsafe,
    monoKey: env.ctx.getMonoKey(targetFn, concreteArgs),
    irName: env.ctx.getIrName(targetFn, concreteArgs),
    concreteParams,
    concreteRet,
  });

  return concreteRet;
}

export function checkCall(
  env: BodyCheckEnv,
  call: ts.CallExpression,
  want: StrictType | undefined,
  ops: BodyExprOps,
): StrictType {
  if (call.questionDotToken) {
    env.ctx.emitStrict("E4002", errSite(env, call), "Optional chaining calls '?.' are not supported in strict/rt");
    return ERR_T;
  }
  if (call.arguments.some((a) => a.kind === SyntaxKind.SpreadElement)) {
    env.ctx.emitStrict("E4002", errSite(env, call), "Spread arguments are not supported in strict/rt");
    return ERR_T;
  }

  const callee = unwrapParens(call.expression);

  // Fast-path: local variable / parameter callee cannot be @kw4r3n/triad-core or a module function (indirect call -> E4003).
  if (callee.kind === SyntaxKind.Identifier && lookupVar(env, (callee as ts.Identifier).text)) {
    env.ctx.emitStrict(
      "E4003",
      errSite(env, call),
      `Indirect call through value '${(callee as ts.Identifier).text}' is not supported in strict/rt`,
    );
    return ERR_T;
  }

  // Fast-path: method call on a local variable receiver (`v.get(i)`, `v.set(i, x)`, `v.push(x)`, ...) skips all @kw4r3n/triad-core/Math/namespace IPC.
  if (callee.kind === SyntaxKind.PropertyAccessExpression) {
    const pa = callee as ts.PropertyAccessExpression;
    if (pa.questionDotToken) {
      env.ctx.emitStrict("E4002", errSite(env, pa), "Optional chaining '?.' is not supported in strict/rt");
      return ERR_T;
    }
    const methodName = pa.name.text;
    const recvNode = unwrapParens(pa.expression);
    const recvIsLocal =
      recvNode.kind === SyntaxKind.Identifier && lookupVar(env, (recvNode as ts.Identifier).text) !== undefined;
    if (!recvIsLocal) {
      // A. `@kw4r3n/triad-core` namespace function calls (`core.f32(x)`, `core.divTrunc(...)`, etc.)
      if (
        recvNode.kind === SyntaxKind.Identifier ||
        recvNode.kind === SyntaxKind.PropertyAccessExpression
      ) {
        const coreCalleeName = env.ctx.resolveCoreName(pa);
        if (coreCalleeName) {
          return checkCoreFunctionCall(env, call, coreCalleeName, want, ops);
        }
        // B1. @kw4r3n/triad-core static namespace methods: Vec.*, Pool.*, Arena.*, OwnedStruct.*, Result.*, Resource.*
        const coreRecv = env.ctx.resolveCoreName(recvNode);
        if (coreRecv) {
          const staticRes = checkCoreStaticMethodCall(env, call, coreRecv, methodName, want, ops);
          if (staticRes !== undefined) return staticRes;
        }
      }

      // B2 & B3. Math.* and Number.* deterministic IEEE-754 subsets
      const mathOrNum = checkAmbientMathOrNumberCall(env, call, recvNode, methodName, ops);
      if (mathOrNum !== undefined) return mathOrNum;

      // B3b. User-module namespace function call (`import * as h from "./helper.ts"; h.rtHelper(x)`)
      if (
        recvNode.kind === SyntaxKind.Identifier ||
        recvNode.kind === SyntaxKind.PropertyAccessExpression
      ) {
        const recvTsType = env.ctx.host.getTypeAtLocation(recvNode);
        if (recvTsType && env.ctx.ta.isModuleNamespaceType(recvTsType)) {
          const nsSym = env.ctx.resolveSymbol(pa);
          return checkDirectUserFnCall(env, call, nsSym, methodName, want, ops);
        }
      }
    }

    // B4 & B5. Container / OwnedStruct method calls (or rejected managed/ambient member call)
    const recvTy = ops.checkExpr(env, recvNode, undefined);
    const unwrapped = unwrapBorrow(recvTy);
    if (unwrapped.k === "error") return ERR_T;
    return checkContainerMethodCall(env, call, unwrapped, methodName, want, ops);
  }

  // A & C. Direct `@kw4r3n/triad-core` function call, C FFI call, or user function call (Identifier)
  if (callee.kind === SyntaxKind.Identifier) {
    const calleeId = callee as ts.Identifier;
    const coreCalleeName = env.ctx.resolveCoreName(calleeId);
    if (coreCalleeName) {
      return checkCoreFunctionCall(env, call, coreCalleeName, want, ops);
    }
    const cdecl = env.ctx.resolveCDecl(calleeId);
    if (cdecl?.k === "cfn") {
      return checkDirectCFnCall(env, call, cdecl, false, ops);
    }
    const sym = env.ctx.resolveSymbol(calleeId);
    if (!sym) return ERR_T;
    if (
      BANNED_AMBIENT_GLOBALS.has(calleeId.text) &&
      env.ctx.ta.isAmbientGlobalSymbol(sym, getSourceFileOf(calleeId) ?? env.ctx.sf)
    ) {
      return ERR_T; // Overlay already emits E5001.
    }
    return checkDirectUserFnCall(env, call, sym, calleeId.text, want, ops);
  }

  // C2. ElementAccessExpression calls (e.g. `v[Symbol.dispose]()`)
  if (callee.kind === SyntaxKind.ElementAccessExpression) {
    const ea = callee as ts.ElementAccessExpression;
    if (isSymbolDisposeExpr(ea.argumentExpression)) {
      env.ctx.emitStrict(
        "E4001",
        errSite(env, call),
        "'[Symbol.dispose]()' is only allowed at the managed boundary; strict/rt uses automatic flat Drop",
      );
      return VOID_T;
    }
  }

  // D. Indirect call on arbitrary expression
  env.ctx.emitStrict("E4003", errSite(env, call), "Indirect function calls are not supported in strict/rt");
  return ERR_T;
}
