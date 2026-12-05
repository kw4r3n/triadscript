// Call expression checking for strict/rt: @kw4r3n/triad-core primitives, container constructors/methods, Math/Number subset, user functions, C FFI, Resource, and ensures predicates.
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
} from "./strict-body-state.ts";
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
import { parseFnSig, resolveTypeNode, validateOwnedStructFields } from "./strict-resolve.ts";
import {
  ALLOC_T,
  ARENA_MARK_T,
  ARENA_T,
  BOOL_T,
  ERR_T,
  F32_T,
  F64_T,
  NEVER_T,
  NUM_TYPE_SET,
  SAT_CAST_TARGETS,
  USIZE_T,
  VOID_T,
  arenaBufT,
  chandleT,
  checkNumericLiteralRange,
  constPtrT,
  containsTParam,
  fnT,
  formatStrictType,
  handleT,
  hasPtrStrictType,
  hasRawPtrStrictType,
  isAssignableStrictType,
  isBorrowStrictType,
  isBorrowableStrictType,
  isBoxableStrictType,
  isCopyStrictType,
  isDisallowedResultPayloadStrictType,
  isFloatNum,
  isIntNum,
  isNumType,
  isOwnedStrictType,
  isPtrTargetStrictType,
  isSendStrictType,
  mutT,
  numT,
  optionT,
  poolT,
  ptrT,
  refT,
  resourceT,
  resultT,
  ringPairT,
  sameStrictType,
  sliceT,
  substStrictType,
  unwrapBorrow,
  vecT,
  type NumType,
  type StrictType,
} from "./strict-types.ts";
import { SyntaxKind, safeRealpath, type Node, type TsSymbol, type ts } from "./ts-host.ts";

export interface BodyExprOps {
  readonly checkExpr: (env: BodyCheckEnv, node: Node, want: StrictType | undefined) => StrictType;
  readonly checkObjectLiteral: (
    env: BodyCheckEnv,
    ol: ts.ObjectLiteralExpression,
    want: StrictType | undefined,
    asOwnedStruct: boolean,
  ) => StrictType;
  readonly checkBlockStmts: (
    env: BodyCheckEnv,
    stmts: readonly ts.Statement[],
    allowPrologue: boolean,
  ) => void;
}

function unwrapOption(t: StrictType | undefined): StrictType | undefined {
  return t?.k === "option" ? t.inner : t;
}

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

function checkAllocatingCtorHeader(
  env: BodyCheckEnv,
  call: ts.CallExpression,
  ctorName: string,
  sizeLabel: string | undefined,
  ops: BodyExprOps,
): void {
  if (env.layer === "rt") {
    env.ctx.emitStrict("E4004", errSite(env, call), `'${ctorName}' allocates and is forbidden in 'use rt'`);
  }
  const allocArg = call.arguments[0];
  if (allocArg) {
    const at = ops.checkExpr(env, allocArg, ALLOC_T);
    if (at.k !== "error" && at.k !== "alloc" && at.k !== "never") {
      env.ctx.emitStrict("E4002", errSite(env, allocArg), `'${ctorName}' requires an 'Alloc' capability`);
    }
  }
  if (sizeLabel !== undefined && call.arguments[1]) {
    const ct = ops.checkExpr(env, call.arguments[1], USIZE_T);
    checkAssignCompat(env, ct, USIZE_T, call.arguments[1], `'${ctorName}' ${sizeLabel}`);
  }
}

function checkCoreStaticMethodCall(
  env: BodyCheckEnv,
  call: ts.CallExpression,
  coreRecv: string,
  methodName: string,
  want: StrictType | undefined,
  ops: BodyExprOps,
): StrictType | undefined {
  const wantInner = unwrapOption(want);
  if (coreRecv === "Vec" && (methodName === "create" || methodName === "filled")) {
    checkAllocatingCtorHeader(env, call, `Vec.${methodName}`, "capacity/length", ops);
    let elem: StrictType = ERR_T;
    if (call.typeArguments?.[0]) {
      elem = resolveLocalType(env, call.typeArguments[0]);
    } else if (wantInner?.k === "vec") {
      elem = wantInner.elem;
    }
    if (methodName === "filled" && call.arguments[2]) {
      const vt = ops.checkExpr(env, call.arguments[2], elem.k !== "error" ? elem : undefined);
      if (elem.k === "error") elem = vt;
      else checkAssignCompat(env, vt, elem, call.arguments[2], "'Vec.filled' value");
    }
    if (elem.k === "error") {
      if (!call.typeArguments?.[0] && want?.k !== "error") {
        env.ctx.emitStrict(
          "E4002",
          errSite(env, call),
          `'Vec.${methodName}' requires a type argument or contextual 'Vec<T>' type`,
        );
      }
      return ERR_T;
    }
    if (!isCopyStrictType(elem)) {
      env.ctx.emitStrict("E4002", errSite(env, call), `'Vec<${formatStrictType(elem)}>' element type must be Native & Copy`);
      return ERR_T;
    }
    return vecT(elem);
  }

  if (coreRecv === "Pool" && methodName === "create") {
    checkAllocatingCtorHeader(env, call, "Pool.create", "capacity", ops);
    let elem: StrictType = ERR_T;
    if (call.typeArguments?.[0]) elem = resolveLocalType(env, call.typeArguments[0]);
    else if (wantInner?.k === "pool") elem = wantInner.elem;
    if (elem.k === "error") {
      if (!call.typeArguments?.[0] && want?.k !== "error") {
        env.ctx.emitStrict("E4002", errSite(env, call), "'Pool.create' requires a type argument or contextual 'Pool<T>' type");
      }
      return ERR_T;
    }
    if (!isCopyStrictType(elem)) {
      env.ctx.emitStrict("E4002", errSite(env, call), `'Pool<${formatStrictType(elem)}>' element type must be Native & Copy`);
      return ERR_T;
    }
    return poolT(elem);
  }

  if (coreRecv === "Arena" && methodName === "create") {
    checkAllocatingCtorHeader(env, call, "Arena.create", "byte size", ops);
    return ARENA_T;
  }

  if (coreRecv === "Ring" && methodName === "create") {
    checkAllocatingCtorHeader(env, call, "Ring.create", "capacity", ops);
    let elem: StrictType = ERR_T;
    if (call.typeArguments?.[0]) {
      elem = resolveLocalType(env, call.typeArguments[0]);
    } else if (wantInner?.k === "record" && wantInner.ownedStruct) {
      const txField = wantInner.fields.find((f) => f.name === "tx");
      if (txField?.type.k === "ringTx") elem = txField.type.elem;
    }
    if (elem.k === "error") {
      if (!call.typeArguments?.[0] && want?.k !== "error") {
        env.ctx.emitStrict("E4002", errSite(env, call), "'Ring.create' requires a type argument or contextual 'RingPair<T>' type");
      }
      return ERR_T;
    }
    if (!isCopyStrictType(elem)) {
      env.ctx.emitStrict(
        "E4002",
        errSite(env, call),
        `'Ring<${formatStrictType(elem)}>' element type must be Native & Copy & Send`,
      );
      return ERR_T;
    }
    if (!isSendStrictType(elem)) {
      env.ctx.emitStrict(
        "E2010",
        errSite(env, call),
        `'Ring<${formatStrictType(elem)}>' element type is not Send`,
      );
      return ERR_T;
    }
    return ringPairT(elem);
  }

  if (coreRecv === "OwnedStruct" && methodName === "create") {
    if (env.layer === "rt") {
      env.ctx.emitStrict(
        "E4004",
        errSite(env, call),
        "'OwnedStruct.create' creates an owned value and is forbidden in 'use rt'",
      );
    }
    let target: StrictType | undefined;
    if (call.typeArguments?.[0]) {
      const parsed = resolveLocalType(env, call.typeArguments[0], { allowOwnedStructBody: true });
      if (parsed.k === "error") {
        if (call.arguments[0]) ops.checkExpr(env, call.arguments[0], undefined);
        return ERR_T;
      }
      if (parsed.k === "record") {
        if (!validateOwnedStructFields(env.ctx, parsed.fields, errSite(env, call.typeArguments[0]))) {
          return ERR_T;
        }
        target = { ...parsed, ownedStruct: true };
      } else {
        env.ctx.emitStrict(
          "E4002",
          errSite(env, call.typeArguments[0]),
          "'OwnedStruct.create<T>' requires a struct/record type",
        );
        return ERR_T;
      }
    } else if (wantInner?.k === "record" && wantInner.ownedStruct) {
      target = wantInner;
    }
    const arg = call.arguments[0];
    if (!arg) return target ?? ERR_T;
    const innerArg = unwrapParens(arg);
    if (innerArg.kind === SyntaxKind.ObjectLiteralExpression) {
      return ops.checkObjectLiteral(env, innerArg as ts.ObjectLiteralExpression, target, true);
    }
    const at = ops.checkExpr(env, arg, target);
    if (target) {
      const targetCompat =
        target.k === "record" && target.ownedStruct && at.k === "record" && !at.ownedStruct
          ? { ...target, ownedStruct: false }
          : target;
      checkAssignCompat(env, at, targetCompat, arg, "'OwnedStruct.create'");
      return target;
    }
    if (at.k === "error") return ERR_T;
    const uAt = unwrapBorrow(at);
    if (uAt.k !== "record") {
      env.ctx.emitStrict(
        "E4002",
        errSite(env, arg),
        `'OwnedStruct.create' requires a struct/record value (got '${formatStrictType(at)}')`,
      );
      return ERR_T;
    }
    if (!validateOwnedStructFields(env.ctx, uAt.fields, errSite(env, arg))) {
      return ERR_T;
    }
    return { ...uAt, ownedStruct: true };
  }

  if (coreRecv === "Result" && (methodName === "ok" || methodName === "err")) {
    const isOk = methodName === "ok";
    let payloadWant: StrictType | undefined;
    if (call.typeArguments?.[0]) {
      payloadWant = resolveLocalType(env, call.typeArguments[0], { allowVoid: true });
    } else if (wantInner?.k === "result") {
      payloadWant = isOk ? wantInner.ok : wantInner.err;
    }
    const arg = call.arguments[0];
    const valTy = arg ? ops.checkExpr(env, arg, payloadWant) : VOID_T;
    if (payloadWant && arg) {
      checkAssignCompat(env, valTy, payloadWant, arg, `'Result.${methodName}'`);
    }
    const finalPayload = payloadWant && payloadWant.k !== "error" ? payloadWant : valTy;
    if (isDisallowedResultPayloadStrictType(finalPayload)) {
      env.ctx.emitStrict(
        "E4002",
        errSite(env, call),
        `'Result.${methodName}' cannot hold '${formatStrictType(finalPayload)}' in strict/rt`,
      );
      return ERR_T;
    }
    return isOk ? resultT(finalPayload, NEVER_T) : resultT(NEVER_T, finalPayload);
  }

  if (coreRecv === "Ptr") {
    env.ctx.noteUnsafeOp(errSite(env, call));
    if (!env.unsafe) {
      env.ctx.emitStrict("E4008", errSite(env, call), `'Ptr.${methodName}' requires '"use unsafe"'`, {
        op: `Ptr.${methodName}`,
      });
    }
    if (env.inContractDepth > 0) {
      env.ctx.emitStrict("E6002", errSite(env, call), `Contract cannot call 'Ptr.${methodName}'`);
    }
    if (methodName === "box") {
      checkAllocatingCtorHeader(env, call, "Ptr.box", undefined, ops);
      let target: StrictType = ERR_T;
      if (call.typeArguments?.[0]) {
        target = resolveLocalType(env, call.typeArguments[0]);
      } else if (wantInner?.k === "ptr") {
        target = wantInner.inner;
      }
      const valArg = call.arguments[1];
      if (valArg) {
        const vt = ops.checkExpr(env, valArg, target.k !== "error" ? target : undefined);
        if (target.k === "error") target = vt;
        else checkAssignCompat(env, vt, target, valArg, "'Ptr.box' value");
      }
      if (target.k !== "error" && !(env.isTemplate && target.k === "tparam")) {
        const anchor = call.typeArguments?.[0] ?? valArg ?? call;
        if (isBorrowStrictType(target) || target.k === "resource") {
          env.ctx.emitStrict(
            "E3004",
            errSite(env, anchor),
            `'Ptr.box' cannot box borrow or Resource type '${formatStrictType(target)}'`,
          );
          return ERR_T;
        }
        if (!isBoxableStrictType(target)) {
          env.ctx.emitStrict(
            "E4007",
            errSite(env, anchor),
            `'${formatStrictType(target)}' cannot be boxed with 'Ptr.box'`,
          );
          return ERR_T;
        }
      }
      return target.k === "error" ? ERR_T : ptrT(target);
    }
    if (methodName === "null") {
      let target: StrictType = ERR_T;
      if (call.typeArguments?.[0]) {
        target = resolveLocalType(env, call.typeArguments[0], {
          allowVoid: true,
          allowPtrFn: true,
          allowCType: true,
        });
      } else if (wantInner?.k === "ptr") {
        target = wantInner.inner;
      }
      if (target.k === "error") {
        if (!call.typeArguments?.[0] && want?.k !== "error") {
          env.ctx.emitStrict("E4007", errSite(env, call), "'Ptr.null' requires a type argument or contextual 'Ptr<T>' type");
        }
        return ERR_T;
      }
      if (!isPtrTargetStrictType(target, true)) {
        env.ctx.emitStrict(
          "E4007",
          errSite(env, call.typeArguments?.[0] ?? call),
          `'Ptr.null<${formatStrictType(target)}>' target type is not valid behind 'Ptr'`,
        );
        return ERR_T;
      }
      return ptrT(target);
    }
    if (methodName === "sizeOf") {
      const ta = call.typeArguments?.[0];
      if (!ta) {
        env.ctx.emitStrict("E4007", errSite(env, call), "'Ptr.sizeOf<T>()' requires a type argument");
        return USIZE_T;
      }
      const target = resolveLocalType(env, ta, { allowCType: true });
      const okSize =
        target.k === "error" ||
        target.k === "cstruct" ||
        target.k === "ctype" ||
        target.k === "ptr" ||
        (isCopyStrictType(target) &&
          target.k !== "undefined" &&
          target.k !== "never");
      if (!okSize) {
        env.ctx.emitStrict(
          "E4007",
          errSite(env, ta),
          `'Ptr.sizeOf' cannot size '${formatStrictType(target)}'`,
        );
      } else {
        if (target.k !== "error") env.ptrSizeOfTargets.set(call, target);
        if (target.k === "ctype") {
          env.ctx.ptrSizeOfs.push({
            sf: env.ctx.sf,
            file: safeRealpath(env.ctx.sf.fileName),
            node: errSite(env, ta),
            cname: target.name,
            importedCSpecs: env.ctx.importedCSpecs,
          });
        }
      }
      return USIZE_T;
    }
    if (methodName === "cstr") {
      if (call.typeArguments && call.typeArguments.length > 0) {
        env.ctx.emitStrict("E4001", errSite(env, call), "'Ptr.cstr' does not take type arguments");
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
          "'Ptr.cstr' requires a single static string literal argument",
        );
      } else if (text.includes("\0")) {
        env.ctx.emitStrict(
          "E4007",
          errSite(env, call.arguments[0]!),
          "'Ptr.cstr' literal cannot contain interior NUL bytes; use 'bytes(...)' for embedded NUL bytes",
        );
      } else if (Buffer.byteLength(text, "utf8") > 0x7fffffff) {
        env.ctx.emitStrict(
          "E4007",
          errSite(env, call.arguments[0]!),
          "'Ptr.cstr' literal exceeds maximum byte length",
        );
      }
      return constPtrT(numT("u8"));
    }
    if (methodName === "ofSlice" || methodName === "ofConstSlice") {
      const isConst = methodName === "ofConstSlice";
      let wantElem: StrictType | undefined;
      if (call.typeArguments?.[0]) {
        wantElem = resolveLocalType(env, call.typeArguments[0], { allowCType: true });
      } else if (wantInner?.k === "ptr") {
        wantElem = wantInner.inner;
      }
      const arg = call.arguments[0];
      if (!arg || call.arguments.length !== 1) {
        env.ctx.emitStrict(
          "E4007",
          errSite(env, call),
          `'Ptr.${methodName}' expects exactly 1 Slice or Vec argument`,
        );
        return ERR_T;
      }
      const wantArg =
        wantElem && wantElem.k !== "error"
          ? isConst
            ? refT(sliceT(wantElem))
            : mutT(sliceT(wantElem))
          : undefined;
      const argTy = ops.checkExpr(env, arg, wantArg);
      if (argTy.k === "error" || argTy.k === "never") return ERR_T;
      const unwrapped = unwrapBorrow(argTy);
      if (unwrapped.k !== "slice" && unwrapped.k !== "vec") {
        env.ctx.emitStrict(
          "E4007",
          errSite(env, arg),
          `'Ptr.${methodName}' requires a 'Slice<T>' or 'Vec<T>' argument (got '${formatStrictType(argTy)}')`,
        );
        return ERR_T;
      }
      const elem = unwrapped.elem;
      if (wantElem && wantElem.k !== "error" && !sameStrictType(wantElem, elem)) {
        env.ctx.emitStrict(
          "E4007",
          errSite(env, call.typeArguments?.[0] ?? arg),
          `'Ptr.${methodName}' element type mismatch: expected '${formatStrictType(wantElem)}', got '${formatStrictType(elem)}'`,
        );
        return ERR_T;
      }
      if (!isPtrTargetStrictType(elem, false) || (elem.k === "num" && elem.name === "usize")) {
        env.ctx.emitStrict(
          "E4007",
          errSite(env, call.typeArguments?.[0] ?? arg),
          `'Ptr.${methodName}' cannot create raw pointer to '${formatStrictType(elem)}'`,
        );
        return ERR_T;
      }
      return isConst ? constPtrT(elem) : ptrT(elem);
    }
    env.ctx.emitStrict("E4001", errSite(env, call), `'Ptr.${methodName}' is not a valid Ptr operation`);
    return ERR_T;
  }

  if (coreRecv === "CHandle" && methodName === "create") {
    env.ctx.noteUnsafeOp(errSite(env, call));
    if (!env.unsafe) {
      env.ctx.emitStrict("E4008", errSite(env, call), "'CHandle.create' requires '\"use unsafe\"'", {
        op: "CHandle.create",
      });
    }
    if (env.inContractDepth > 0) {
      env.ctx.emitStrict("E6002", errSite(env, call), "Contract cannot call 'CHandle.create'");
    }
    if (env.layer === "rt") {
      env.ctx.emitStrict("E4004", errSite(env, call), "'CHandle.create' produces an owned value and is forbidden in 'use rt'");
    }
    let target: StrictType = ERR_T;
    if (call.typeArguments?.[0]) {
      target = resolveLocalType(env, call.typeArguments[0], { allowVoid: true, allowCType: true });
    } else if (wantInner?.k === "chandle") {
      target = wantInner.inner;
    }
    const ptrArg = call.arguments[0];
    if (ptrArg) {
      const pt = ops.checkExpr(env, ptrArg, target.k !== "error" ? ptrT(target) : undefined);
      if (pt.k === "ptr") {
        if (pt.isConst) {
          env.ctx.emitStrict(
            "E4007",
            errSite(env, ptrArg),
            "'CHandle.create' requires mutable 'Ptr<T>', not 'ConstPtr<T>'",
          );
          return ERR_T;
        }
        if (target.k === "error") target = pt.inner;
        else checkAssignCompat(env, pt, ptrT(target), ptrArg, "'CHandle.create' pointer");
      } else if (pt.k !== "error" && pt.k !== "never") {
        env.ctx.emitStrict(
          "E4007",
          errSite(env, ptrArg),
          `'CHandle.create' requires 'Ptr<T>' (got '${formatStrictType(pt)}')`,
        );
        return ERR_T;
      }
    }
    if (target.k !== "error") {
      const anchor = call.typeArguments?.[0] ?? ptrArg ?? call;
      if (target.k === "fn" || hasPtrStrictType(target)) {
        env.ctx.emitStrict(
          "E4008",
          errSite(env, anchor),
          `'CHandle<${formatStrictType(target)}>' cannot wrap function pointers or raw pointer types`,
        );
        return ERR_T;
      }
      if (!isPtrTargetStrictType(target, false)) {
        env.ctx.emitStrict(
          "E4007",
          errSite(env, anchor),
          `'CHandle<${formatStrictType(target)}>' target type is not valid`,
        );
        return ERR_T;
      }
    }
    return target.k === "error" ? ERR_T : chandleT(target);
  }

  if (coreRecv === "Resource" && (methodName === "own" || methodName === "ownWith")) {
    if (env.inContractDepth > 0) {
      env.ctx.emitStrict("E6002", errSite(env, call), `Contract cannot call 'Resource.${methodName}'`);
    }
    if (!env.usingInitNodes.has(call)) {
      env.ctx.emitStrict(
        "E3004",
        errSite(env, call),
        `'Resource.${methodName}' can only appear as the direct initializer of a 'using' declaration`,
        { kind: "resource-position" },
      );
    }
    const isWith = methodName === "ownWith";
    const wantArgs = isWith ? 3 : 2;
    if (call.arguments.length !== wantArgs) {
      env.ctx.emitStrict(
        "E4002",
        errSite(env, call),
        `'Resource.${methodName}' expects ${wantArgs} arguments`,
      );
      return ERR_T;
    }
    const valArg = call.arguments[0]!;
    const ctxArg = isWith ? call.arguments[1]! : undefined;
    const cleanupArg = call.arguments[wantArgs - 1]!;

    const cleanupFn = resolveModuleFnDecl(env.ctx, cleanupArg, {
      isLocalVar: (name) => lookupVar(env, name) !== undefined,
    });
    let cleanupSig = undefined;
    if (!cleanupFn) {
      env.ctx.emitStrict(
        "E4003",
        errSite(env, cleanupArg),
        `'Resource.${methodName}' cleanup must be the name of a module-level strict/rt function`,
      );
    } else {
      const cleanupLayer = getFunctionDeclLayer(cleanupFn);
      if (cleanupLayer === "managed") {
        env.ctx.emitStrict(
          "E4001",
          errSite(env, cleanupArg),
          `'${env.layer}' function cannot use managed function '${cleanupFn.name?.text ?? "<fn>"}' as Resource cleanup`,
          { callerLayer: env.layer, calleeLayer: "managed" },
        );
      } else if (env.layer === "rt" && cleanupLayer !== "rt") {
        env.ctx.emitStrict(
          "E4001",
          errSite(env, cleanupArg),
          `'use rt' function cannot use 'use owned' function '${cleanupFn.name?.text ?? "<fn>"}' as Resource cleanup`,
          { callerLayer: "rt", calleeLayer: "strict" },
        );
      } else {
        cleanupSig = parseFnSig(env.ctx, cleanupFn, errSite(env, cleanupArg));
        if (cleanupSig.tparams.length > 0) {
          env.ctx.emitStrict(
            "E4003",
            errSite(env, cleanupArg),
            `Generic function '${cleanupSig.name}' cannot be used as Resource cleanup`,
          );
        }
        if (cleanupSig.layer === "rt" && cleanupSig.unsafe && !(env.layer === "rt" && env.unsafe)) {
          env.ctx.emitStrict(
            "E4001",
            errSite(env, cleanupArg),
            `'rt+unsafe' function '${cleanupSig.name}' can only be used as Resource cleanup from 'rt+unsafe'`,
            { callerLayer: env.layer, calleeLayer: "rt+unsafe" },
          );
        }
        if (
          cleanupSig.params.some((p) => hasRawPtrStrictType(p.type)) ||
          hasRawPtrStrictType(cleanupSig.ret)
        ) {
          env.ctx.noteUnsafeOp(errSite(env, cleanupArg));
          if (!env.unsafe) {
            env.ctx.emitStrict(
              "E4008",
              errSite(env, cleanupArg),
              `Cleanup function '${cleanupSig.name}' uses raw C pointer/struct types and requires '"use unsafe"'`,
            );
          }
        }
        if (env.layer === "rt" && cleanupSig.layer === "rt") {
          env.ctx.recordRtEdge(env.fnDecl, cleanupFn, errSite(env, cleanupArg));
        }
      }
    }

    const valParamIdx = isWith ? 1 : 0;
    const cleanupValTy =
      cleanupSig && cleanupSig.tparams.length === 0 && cleanupSig.params.length === (isWith ? 2 : 1)
        ? cleanupSig.params[valParamIdx]?.type
        : undefined;
    let valTy: StrictType = ERR_T;
    if (call.typeArguments?.[0]) {
      valTy = resolveLocalType(env, call.typeArguments[0]);
      const actualVal = ops.checkExpr(env, valArg, valTy);
      checkAssignCompat(env, actualVal, valTy, valArg, `'Resource.${methodName}' value`);
    } else if (want?.k === "resource") {
      valTy = want.inner;
      const actualVal = ops.checkExpr(env, valArg, valTy);
      checkAssignCompat(env, actualVal, valTy, valArg, `'Resource.${methodName}' value`);
    } else {
      const hint = cleanupValTy && !isBorrowStrictType(cleanupValTy) ? cleanupValTy : undefined;
      valTy = ops.checkExpr(env, valArg, hint);
    }
    if (valTy.k !== "error") {
      if (valTy.k === "ptr") {
        env.ctx.noteUnsafeOp(errSite(env, valArg));
        if (!env.unsafe) {
          env.ctx.emitStrict(
            "E4008",
            errSite(env, valArg),
            `'Resource.${methodName}' on '${formatStrictType(valTy)}' requires '"use unsafe"'`,
          );
        }
      } else if (!isOwnedStrictType(valTy)) {
        env.ctx.emitStrict(
          "E4002",
          errSite(env, call.typeArguments?.[0] ?? valArg),
          `'Resource.${methodName}' requires an Owned value or (in '"use unsafe"') Ptr/ConstPtr (got '${formatStrictType(valTy)}')`,
        );
      }
    }

    let ctxTy: StrictType | undefined;
    if (isWith && ctxArg) {
      const cleanupCtxTy =
        cleanupSig && cleanupSig.tparams.length === 0 && cleanupSig.params.length === 2
          ? cleanupSig.params[0]?.type
          : undefined;
      if (call.typeArguments?.[1]) {
        ctxTy = resolveLocalType(env, call.typeArguments[1], {
          allowAlloc: env.layer === "strict",
          allowFfi: env.layer === "strict",
        });
        const actualCtx = ops.checkExpr(env, ctxArg, ctxTy);
        checkAssignCompat(env, actualCtx, ctxTy, ctxArg, "'Resource.ownWith' context");
      } else {
        const hint = cleanupCtxTy && !isBorrowStrictType(cleanupCtxTy) ? cleanupCtxTy : undefined;
        ctxTy = ops.checkExpr(env, ctxArg, hint);
      }
      if (ctxTy.k !== "error") {
        const cNode = call.typeArguments?.[1] ?? ctxArg;
        if (hasRawPtrStrictType(ctxTy)) {
          env.ctx.noteUnsafeOp(errSite(env, cNode));
          if (!env.unsafe) {
            env.ctx.emitStrict(
              "E4008",
              errSite(env, cNode),
              "'Resource.ownWith' context with raw C pointer/struct requires '\"use unsafe\"'",
            );
          }
        }
        const isCap = ctxTy.k === "alloc" || ctxTy.k === "ffi";
        if (env.layer === "rt") {
          if (!isCopyStrictType(ctxTy) && !isCap) {
            env.ctx.emitStrict(
              "E4002",
              errSite(env, cNode),
              `'Resource.ownWith' context in 'use rt' must be Copy & Native (got '${formatStrictType(ctxTy)}')`,
            );
          }
        } else if (!isCap && !isCopyStrictType(ctxTy)) {
          env.ctx.emitStrict(
            "E4002",
            errSite(env, cNode),
            `'Resource.ownWith' context in 'use owned' must be Alloc/Ffi or Copy & Native (got '${formatStrictType(ctxTy)}')`,
          );
        }
      }
    }

    if (
      cleanupSig &&
      cleanupSig.tparams.length === 0 &&
      valTy.k !== "error" &&
      (!isWith || (ctxTy !== undefined && ctxTy.k !== "error"))
    ) {
      const expectedParams = isWith ? [ctxTy!, valTy] : [valTy];
      const okSig =
        cleanupSig.params.length === expectedParams.length &&
        cleanupSig.params.every(
          (p, i) => !isBorrowStrictType(p.type) && sameStrictType(p.type, expectedParams[i]!),
        ) &&
        cleanupSig.ret.k === "void";
      if (!okSig) {
        env.ctx.emitStrict(
          "E4002",
          errSite(env, cleanupArg),
          `Cleanup function '${cleanupSig.name}' must have signature (${expectedParams.map(formatStrictType).join(", ")}) => void`,
        );
      }
    }

    if (valTy.k === "error") return ERR_T;
    if (cleanupFn) {
      env.resourceInitCalls.set(call, {
        kind: methodName,
        valType: valTy,
        ...(ctxTy ? { ctxType: ctxTy } : {}),
        cleanupFn,
      });
    }
    return resourceT(valTy);
  }

  return undefined;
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

function checkContainerMethodCall(
  env: BodyCheckEnv,
  call: ts.CallExpression,
  unwrapped: StrictType,
  methodName: string,
  want: StrictType | undefined,
  ops: BodyExprOps,
): StrictType {
  if (methodName === "dispose") {
    env.ctx.emitStrict(
      "E4001",
      errSite(env, call),
      "'.dispose()' is only allowed at the managed boundary; strict/rt uses automatic flat Drop",
    );
    return VOID_T;
  }

  if (unwrapped.k === "vec" || unwrapped.k === "slice") {
    const elem = unwrapped.elem;
    if (methodName === "get") {
      if (call.arguments[0]) {
        const it = ops.checkExpr(env, call.arguments[0], USIZE_T);
        checkAssignCompat(env, it, USIZE_T, call.arguments[0], "'.get' index");
      }
      return elem;
    }
    if (methodName === "set") {
      if (call.arguments[0]) {
        const it = ops.checkExpr(env, call.arguments[0], USIZE_T);
        checkAssignCompat(env, it, USIZE_T, call.arguments[0], "'.set' index");
      }
      if (call.arguments[1]) {
        const vt = ops.checkExpr(env, call.arguments[1], elem);
        checkAssignCompat(env, vt, elem, call.arguments[1], "'.set' value");
      }
      return VOID_T;
    }
    if (methodName === "fill") {
      if (call.arguments[0]) {
        const vt = ops.checkExpr(env, call.arguments[0], elem);
        checkAssignCompat(env, vt, elem, call.arguments[0], "'.fill' value");
      }
      return VOID_T;
    }
    if (methodName === "copyFrom") {
      if (call.arguments[0]) {
        const wantSrc = refT(sliceT(elem));
        const st = ops.checkExpr(env, call.arguments[0], wantSrc);
        checkAssignCompat(env, st, wantSrc, call.arguments[0], "'.copyFrom' source", true);
      }
      return VOID_T;
    }
    if (methodName === "borrowSlice") {
      if (call.arguments[0]) {
        const st = ops.checkExpr(env, call.arguments[0], USIZE_T);
        checkAssignCompat(env, st, USIZE_T, call.arguments[0], "'.borrowSlice' start");
      }
      if (call.arguments[1]) {
        const et = ops.checkExpr(env, call.arguments[1], USIZE_T);
        checkAssignCompat(env, et, USIZE_T, call.arguments[1], "'.borrowSlice' end");
      }
      return sliceT(elem);
    }
    if (methodName === "toBytes" || methodName === "copyFromBytes") {
      env.ctx.emitStrict(
        "E4001",
        errSite(env, call),
        `'.${methodName}()' is managed-only and cannot be called in strict/rt`,
      );
      return ERR_T;
    }
    if (unwrapped.k === "vec") {
      if (methodName === "push") {
        if (env.layer === "rt") {
          env.ctx.emitStrict("E4004", errSite(env, call), "'Vec.push' can allocate and is forbidden in 'use rt'");
        }
        if (call.arguments[0]) {
          const vt = ops.checkExpr(env, call.arguments[0], elem);
          checkAssignCompat(env, vt, elem, call.arguments[0], "'Vec.push' value");
        }
        return VOID_T;
      }
      if (methodName === "tryPush") {
        if (call.arguments[0]) {
          const vt = ops.checkExpr(env, call.arguments[0], elem);
          checkAssignCompat(env, vt, elem, call.arguments[0], "'Vec.tryPush' value");
        }
        return BOOL_T;
      }
      if (methodName === "reserve") {
        if (env.layer === "rt") {
          env.ctx.emitStrict("E4004", errSite(env, call), "'Vec.reserve' can allocate and is forbidden in 'use rt'");
        }
        if (call.arguments[0]) {
          const ct = ops.checkExpr(env, call.arguments[0], USIZE_T);
          checkAssignCompat(env, ct, USIZE_T, call.arguments[0], "'Vec.reserve' capacity");
        }
        return VOID_T;
      }
      if (methodName === "pop") {
        if (elem.k === "option" || elem.k === "undefined") {
          env.ctx.emitStrict(
            "E4002",
            errSite(env, call),
            `'Vec<${formatStrictType(elem)}>.pop()' is forbidden because the element type is already optional`,
          );
          return ERR_T;
        }
        return optionT(elem);
      }
      if (methodName === "swapRemove") {
        if (call.arguments[0]) {
          const it = ops.checkExpr(env, call.arguments[0], USIZE_T);
          checkAssignCompat(env, it, USIZE_T, call.arguments[0], "'Vec.swapRemove' index");
        }
        return elem;
      }
      if (methodName === "extendFromSlice") {
        if (env.layer === "rt") {
          env.ctx.emitStrict(
            "E4004",
            errSite(env, call),
            "'Vec.extendFromSlice' can allocate and is forbidden in 'use rt'",
          );
        }
        if (call.arguments[0]) {
          const wantSrc = refT(sliceT(elem));
          const st = ops.checkExpr(env, call.arguments[0], wantSrc);
          checkAssignCompat(env, st, wantSrc, call.arguments[0], "'Vec.extendFromSlice' source", true);
        }
        return VOID_T;
      }
      if (methodName === "extendFromBytes") {
        env.ctx.emitStrict(
          "E4001",
          errSite(env, call),
          "'Vec.extendFromBytes()' is managed-only and cannot be called in strict/rt",
        );
        return ERR_T;
      }
      if (methodName === "clear") return VOID_T;
    }
  }

  if (unwrapped.k === "pool") {
    const elem = unwrapped.elem;
    const hTy = handleT(elem);
    if (methodName === "insert") {
      if (call.arguments[0]) {
        const vt = ops.checkExpr(env, call.arguments[0], elem);
        checkAssignCompat(env, vt, elem, call.arguments[0], "'Pool.insert' value");
      }
      return optionT(hTy);
    }
    if (methodName === "get") {
      if (call.arguments[0]) {
        const ht = ops.checkExpr(env, call.arguments[0], hTy);
        checkAssignCompat(env, ht, hTy, call.arguments[0], "'Pool.get' handle");
      }
      return elem;
    }
    if (methodName === "set") {
      if (call.arguments[0]) {
        const ht = ops.checkExpr(env, call.arguments[0], hTy);
        checkAssignCompat(env, ht, hTy, call.arguments[0], "'Pool.set' handle");
      }
      if (call.arguments[1]) {
        const vt = ops.checkExpr(env, call.arguments[1], elem);
        checkAssignCompat(env, vt, elem, call.arguments[1], "'Pool.set' value");
      }
      return VOID_T;
    }
    if (methodName === "remove") {
      if (call.arguments[0]) {
        const ht = ops.checkExpr(env, call.arguments[0], hTy);
        checkAssignCompat(env, ht, hTy, call.arguments[0], "'Pool.remove' handle");
      }
      return elem;
    }
    if (methodName === "has") {
      if (call.arguments[0]) {
        const ht = ops.checkExpr(env, call.arguments[0], hTy);
        checkAssignCompat(env, ht, hTy, call.arguments[0], "'Pool.has' handle");
      }
      return BOOL_T;
    }
    if (methodName === "clear") return VOID_T;
    if (methodName === "firstHandle") return optionT(hTy);
    if (methodName === "nextHandle") {
      if (call.arguments[0]) {
        const ht = ops.checkExpr(env, call.arguments[0], hTy);
        checkAssignCompat(env, ht, hTy, call.arguments[0], "'Pool.nextHandle' handle");
      }
      return optionT(hTy);
    }
  }

  if (unwrapped.k === "arena") {
    if (methodName === "alloc") {
      if (call.arguments[0]) {
        const lt = ops.checkExpr(env, call.arguments[0], USIZE_T);
        checkAssignCompat(env, lt, USIZE_T, call.arguments[0], "'Arena.alloc' length");
      }
      let elem: StrictType = ERR_T;
      if (call.typeArguments?.[0]) {
        elem = resolveLocalType(env, call.typeArguments[0]);
      } else if (want?.k === "option" && want.inner.k === "arenaBuf") {
        elem = want.inner.elem;
      }
      if (call.arguments[1]) {
        const it = ops.checkExpr(env, call.arguments[1], elem.k !== "error" ? elem : undefined);
        if (elem.k === "error") elem = it;
        else checkAssignCompat(env, it, elem, call.arguments[1], "'Arena.alloc' init value");
      }
      if (elem.k !== "error" && !isCopyStrictType(elem)) {
        env.ctx.emitStrict(
          "E4002",
          errSite(env, call),
          `'Arena.alloc<${formatStrictType(elem)}>' element type must be Native & Copy`,
        );
        return ERR_T;
      }
      return elem.k === "error" ? ERR_T : optionT(arenaBufT(elem));
    }
    if (methodName === "view") {
      const arg = call.arguments[0];
      let elem: StrictType = call.typeArguments?.[0] ? resolveLocalType(env, call.typeArguments[0]) : ERR_T;
      if (arg) {
        const bt = ops.checkExpr(env, arg, elem.k !== "error" ? arenaBufT(elem) : undefined);
        if (elem.k === "error" && bt.k === "arenaBuf") elem = bt.elem;
        else if (elem.k !== "error") checkAssignCompat(env, bt, arenaBufT(elem), arg, "'Arena.view' buffer");
      }
      return elem.k === "error" ? ERR_T : sliceT(elem);
    }
    if (methodName === "mark") return optionT(ARENA_MARK_T);
    if (methodName === "rewind") {
      if (call.arguments[0]) {
        const mt = ops.checkExpr(env, call.arguments[0], ARENA_MARK_T);
        checkAssignCompat(env, mt, ARENA_MARK_T, call.arguments[0], "'Arena.rewind' mark");
      }
      return VOID_T;
    }
    if (methodName === "reset") return VOID_T;
  }

  if (unwrapped.k === "ringTx") {
    if (methodName === "push") {
      if (call.arguments[0]) {
        const vt = ops.checkExpr(env, call.arguments[0], unwrapped.elem);
        checkAssignCompat(env, vt, unwrapped.elem, call.arguments[0], "'RingTx.push' value");
      }
      return BOOL_T;
    }
  }

  if (unwrapped.k === "ringRx") {
    if (methodName === "pop") {
      const elem = unwrapped.elem;
      if (elem.k === "option" || elem.k === "undefined") {
        env.ctx.emitStrict(
          "E4002",
          errSite(env, call),
          `'RingRx<${formatStrictType(elem)}>.pop()' is forbidden because the element type is already optional`,
        );
        return ERR_T;
      }
      return optionT(elem);
    }
  }

  if (unwrapped.k === "ptr") {
    env.ctx.noteUnsafeOp(errSite(env, call));
    if (!env.unsafe) {
      env.ctx.emitStrict("E4008", errSite(env, call), `'${unwrapped.isConst ? "ConstPtr" : "Ptr"}.${methodName}' requires '"use unsafe"'`, {
        op: `Ptr.${methodName}`,
      });
    }
    if (env.inContractDepth > 0) {
      env.ctx.emitStrict("E6002", errSite(env, call), `Contract cannot call 'Ptr.${methodName}'`);
    }
    const target = unwrapped.inner;
    if (methodName === "isNull") return BOOL_T;
    if (methodName === "cast") {
      const ta = call.typeArguments?.[0];
      if (!ta) {
        env.ctx.emitStrict("E4007", errSite(env, call), "'Ptr.cast<U>()' requires a target type argument");
        return ERR_T;
      }
      const next = resolveLocalType(env, ta, { allowVoid: true, allowCType: true });
      if (next.k === "error") return ERR_T;
      if (next.k === "fn" || !isPtrTargetStrictType(next, false)) {
        env.ctx.emitStrict(
          "E4007",
          errSite(env, ta),
          `Cannot cast pointer to '${formatStrictType(next)}'`,
        );
        return ERR_T;
      }
      return unwrapped.isConst ? constPtrT(next) : ptrT(next);
    }
    const isReadablePointee =
      target.k === "cstruct" ||
      (isCopyStrictType(target) &&
        target.k !== "undefined" &&
        target.k !== "never");
    if (methodName === "read") {
      if (!isReadablePointee) {
        env.ctx.emitStrict(
          "E4007",
          errSite(env, call),
          `'${unwrapped.isConst ? "ConstPtr" : "Ptr"}<${formatStrictType(target)}>.read()' requires a Copy or CStruct pointee`,
        );
        return ERR_T;
      }
      return target;
    }
    if (methodName === "write") {
      if (unwrapped.isConst) {
        env.ctx.emitStrict("E4007", errSite(env, call), "Cannot call '.write()' on 'ConstPtr<T>'");
        return VOID_T;
      }
      if (!isReadablePointee) {
        env.ctx.emitStrict(
          "E4007",
          errSite(env, call),
          `'Ptr<${formatStrictType(target)}>.write()' requires a Copy or CStruct pointee`,
        );
        return VOID_T;
      }
      if (call.arguments[0]) {
        const vt = ops.checkExpr(env, call.arguments[0], target);
        checkAssignCompat(env, vt, target, call.arguments[0], "'Ptr.write' value");
      }
      return VOID_T;
    }
    if (methodName === "offset") {
      if (!isReadablePointee) {
        env.ctx.emitStrict(
          "E4007",
          errSite(env, call),
          `'${unwrapped.isConst ? "ConstPtr" : "Ptr"}<${formatStrictType(target)}>.offset()' requires a sized Copy or CStruct pointee`,
        );
      }
      if (call.arguments[0]) {
        const nt = ops.checkExpr(env, call.arguments[0], USIZE_T);
        checkAssignCompat(env, nt, USIZE_T, call.arguments[0], "'Ptr.offset' count");
      }
      return unwrapped;
    }
    if (methodName === "slice") {
      if (call.arguments[0]) {
        const lt = ops.checkExpr(env, call.arguments[0], USIZE_T);
        checkAssignCompat(env, lt, USIZE_T, call.arguments[0], "'Ptr.slice' length");
      }
      if (!isCopyStrictType(target)) {
        env.ctx.emitStrict(
          "E4007",
          errSite(env, call),
          `'${unwrapped.isConst ? "ConstPtr" : "Ptr"}<${formatStrictType(target)}>.slice()' requires a Native & Copy element type`,
        );
        return ERR_T;
      }
      return sliceT(target);
    }
    if (methodName === "borrow") {
      if (!isBorrowableStrictType(target)) {
        env.ctx.emitStrict(
          "E4007",
          errSite(env, call),
          `'${unwrapped.isConst ? "ConstPtr" : "Ptr"}<${formatStrictType(target)}>.borrow()' requires a borrowable pointee (Vec, Pool, Arena, CHandle, or OwnedStruct)`,
        );
        return ERR_T;
      }
      return unwrapped.isConst ? refT(target) : mutT(target);
    }
    if (methodName === "unbox") {
      if (unwrapped.isConst) {
        env.ctx.emitStrict("E4007", errSite(env, call), "Cannot call '.unbox()' on 'ConstPtr<T>'");
        return ERR_T;
      }
      if (env.layer === "rt") {
        env.ctx.emitStrict("E4004", errSite(env, call), "'Ptr.unbox' frees heap memory and is forbidden in 'use rt'");
      }
      if (!isBoxableStrictType(target)) {
        env.ctx.emitStrict(
          "E4007",
          errSite(env, call),
          `'Ptr<${formatStrictType(target)}>.unbox()' requires a boxable Native value pointee`,
        );
        return ERR_T;
      }
      return target;
    }
  }

  if (unwrapped.k === "chandle") {
    if (methodName === "get") {
      env.ctx.noteUnsafeOp(errSite(env, call));
      if (!env.unsafe) {
        env.ctx.emitStrict("E4008", errSite(env, call), "'CHandle.get()' requires '\"use unsafe\"'", {
          op: "CHandle.get",
        });
      }
      if (env.inContractDepth > 0) {
        env.ctx.emitStrict("E6002", errSite(env, call), "Contract cannot call 'CHandle.get()'");
      }
      return ptrT(unwrapped.inner);
    }
  }

  if (unwrapped.k === "resource") {
    if (methodName === "borrow") {
      if (!isOwnedStrictType(unwrapped.inner)) {
        env.ctx.emitStrict(
          "E4002",
          errSite(env, call),
          `'Resource<${formatStrictType(unwrapped.inner)}>.borrow()' requires an Owned payload; use '.get()' for Ptr/ConstPtr`,
        );
        return ERR_T;
      }
      return unwrapped.inner;
    }
    if (methodName === "get") {
      if (!isCopyStrictType(unwrapped.inner)) {
        env.ctx.emitStrict(
          "E4002",
          errSite(env, call),
          `'Resource<${formatStrictType(unwrapped.inner)}>.get()' requires a Ptr/ConstPtr payload; use '.borrow()' or '.take()' for Owned values`,
        );
        return ERR_T;
      }
      return unwrapped.inner;
    }
    if (methodName === "take") {
      if (env.inContractDepth > 0) {
        env.ctx.emitStrict("E6002", errSite(env, call), "Contract cannot call 'Resource.take()'");
      }
      return unwrapped.inner;
    }
  }

  env.ctx.emitStrict("E4001", errSite(env, call), `Method '.${methodName}' is not allowed in strict/rt`);
  return ERR_T;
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
