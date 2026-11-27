// Call expression checking for strict/rt: @triad/core primitives, container constructors/methods, Math/Number subset, user functions, and ensures predicates.
import { BANNED_AMBIENT_GLOBALS, BANNED_AMBIENT_MEMBERS, unwrapParens } from "./ast-utils.ts";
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
  RESERVED_OWNED_STRUCT_PROPS,
  STRICT_ONLY_ARITH_FNS,
  getFunctionDeclLayer,
  getSourceFileOf,
  isSimpleLiteralExpr,
  isSymbolDisposeExpr,
  unifyTParams,
} from "./strict-context.ts";
import { parseFnSig, resolveTypeNode } from "./strict-resolve.ts";
import {
  ALLOC_T,
  ARENA_T,
  BOOL_T,
  ERR_T,
  F32_T,
  F64_T,
  NEVER_T,
  NUM_TYPE_SET,
  USIZE_T,
  VOID_T,
  arenaBufT,
  checkNumericLiteralRange,
  containsTParam,
  formatStrictType,
  handleT,
  isAssignableStrictType,
  isBorrowStrictType,
  isCopyStrictType,
  isFloatNum,
  isIntNum,
  isNumType,
  isValidOwnedStructFieldType,
  numT,
  optionT,
  poolT,
  resultT,
  sliceT,
  substStrictType,
  unwrapBorrow,
  vecT,
  type NumType,
  type StrictType,
} from "./strict-types.ts";
import { SyntaxKind, type Node, type TsSymbol, type ts } from "./ts-host.ts";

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

function checkEnsuresPredicate(env: BodyCheckEnv, predNode: Node, ops: BodyExprOps): void {
  const inner = unwrapParens(predNode);
  const bindPredParam = (p: ts.ParameterDeclaration | undefined): void => {
    if (!p || p.name.kind !== SyntaxKind.Identifier) return;
    let pTy = env.expectedRet;
    if (p.type) {
      pTy = resolveLocalType(env, p.type);
      if (env.sig.explicitRet && env.expectedRet.k !== "error" && pTy.k !== "error") {
        checkAssignCompat(env, env.expectedRet, pTy, p.type, "'ensures' predicate parameter");
      }
    }
    declareVar(env, (p.name as ts.Identifier).text, pTy, true);
  };
  if (inner.kind === SyntaxKind.ArrowFunction) {
    const af = inner as ts.ArrowFunction;
    pushScope(env);
    env.retStack.push({ type: BOOL_T, explicit: true });
    try {
      bindPredParam(af.parameters[0]);
      if (af.body.kind === SyntaxKind.Block) {
        ops.checkBlockStmts(env, (af.body as ts.Block).statements, false);
      } else {
        ops.checkExpr(env, af.body, BOOL_T);
      }
    } finally {
      env.retStack.pop();
      popScope(env);
    }
    return;
  }
  if (inner.kind === SyntaxKind.FunctionExpression) {
    const fe = inner as ts.FunctionExpression;
    pushScope(env);
    env.retStack.push({ type: BOOL_T, explicit: true });
    try {
      bindPredParam(fe.parameters[0]);
      ops.checkBlockStmts(env, fe.body.statements, false);
    } finally {
      env.retStack.pop();
      popScope(env);
    }
    return;
  }
  ops.checkExpr(env, inner, undefined);
}

function checkCoreFunctionCall(
  env: BodyCheckEnv,
  call: ts.CallExpression,
  coreCalleeName: string,
  want: StrictType | undefined,
  ops: BodyExprOps,
): StrictType {
  if (coreCalleeName === "requires" || coreCalleeName === "invariant") {
    for (const arg of call.arguments) ops.checkExpr(env, arg, BOOL_T);
    return VOID_T;
  }
  if (coreCalleeName === "ensures") {
    const pred = call.arguments[0];
    if (pred) checkEnsuresPredicate(env, pred, ops);
    return VOID_T;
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
  if (NUM_TYPE_SET.has(coreCalleeName)) {
    const target = numT(coreCalleeName as NumType);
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
  if (coreCalleeName === "createHostAlloc") {
    if (env.layer === "rt") return ERR_T; // Overlay emits E4006.
    env.ctx.emitStrict("E4001", errSite(env, call), "'createHostAlloc' is managed-only and cannot be called in strict/rt");
    return ERR_T;
  }
  // Other @triad/core exports (e.g. Json, runTests, etc.)
  env.ctx.emitStrict(
    "E4001",
    errSite(env, call),
    `'@triad/core.${coreCalleeName}' is managed-only and cannot be called in strict/rt`,
  );
  return ERR_T;
}

function checkCoreStaticMethodCall(
  env: BodyCheckEnv,
  call: ts.CallExpression,
  coreRecv: string,
  methodName: string,
  want: StrictType | undefined,
  ops: BodyExprOps,
): StrictType | undefined {
  if (coreRecv === "Vec" && (methodName === "create" || methodName === "filled")) {
    if (env.layer === "rt") {
      env.ctx.emitStrict("E4004", errSite(env, call), `'Vec.${methodName}' allocates and is forbidden in 'use rt'`);
    }
    const allocArg = call.arguments[0];
    if (allocArg) {
      const at = ops.checkExpr(env, allocArg, ALLOC_T);
      if (at.k !== "error" && at.k !== "alloc" && at.k !== "never") {
        env.ctx.emitStrict("E4002", errSite(env, allocArg), `'Vec.${methodName}' requires an 'Alloc' capability`);
      }
    }
    const lenArg = call.arguments[1];
    if (lenArg) {
      const lt = ops.checkExpr(env, lenArg, USIZE_T);
      checkAssignCompat(env, lt, USIZE_T, lenArg, `'Vec.${methodName}' capacity/length`);
    }
    let elem: StrictType = ERR_T;
    if (call.typeArguments?.[0]) {
      elem = resolveLocalType(env, call.typeArguments[0]);
    } else if (want?.k === "vec") {
      elem = want.elem;
    } else if (want?.k === "option" && want.inner.k === "vec") {
      elem = want.inner.elem;
    }
    if (methodName === "filled" && call.arguments[2]) {
      const vt = ops.checkExpr(env, call.arguments[2], elem.k !== "error" ? elem : undefined);
      if (elem.k === "error") elem = vt;
      else checkAssignCompat(env, vt, elem, call.arguments[2], "'Vec.filled' value");
    }
    if (elem.k !== "error" && !isCopyStrictType(elem)) {
      env.ctx.emitStrict("E4002", errSite(env, call), `'Vec<${formatStrictType(elem)}>' element type must be Native & Copy`);
      return ERR_T;
    }
    return elem.k === "error" ? ERR_T : vecT(elem);
  }

  if (coreRecv === "Pool" && methodName === "create") {
    if (env.layer === "rt") {
      env.ctx.emitStrict("E4004", errSite(env, call), "'Pool.create' allocates and is forbidden in 'use rt'");
    }
    const allocArg = call.arguments[0];
    if (allocArg) {
      const at = ops.checkExpr(env, allocArg, ALLOC_T);
      if (at.k !== "error" && at.k !== "alloc" && at.k !== "never") {
        env.ctx.emitStrict("E4002", errSite(env, allocArg), "'Pool.create' requires an 'Alloc' capability");
      }
    }
    if (call.arguments[1]) {
      const ct = ops.checkExpr(env, call.arguments[1], USIZE_T);
      checkAssignCompat(env, ct, USIZE_T, call.arguments[1], "'Pool.create' capacity");
    }
    let elem: StrictType = ERR_T;
    if (call.typeArguments?.[0]) elem = resolveLocalType(env, call.typeArguments[0]);
    else if (want?.k === "pool") elem = want.elem;
    else if (want?.k === "option" && want.inner.k === "pool") elem = want.inner.elem;
    if (elem.k !== "error" && !isCopyStrictType(elem)) {
      env.ctx.emitStrict("E4002", errSite(env, call), `'Pool<${formatStrictType(elem)}>' element type must be Native & Copy`);
      return ERR_T;
    }
    return elem.k === "error" ? ERR_T : poolT(elem);
  }

  if (coreRecv === "Arena" && methodName === "create") {
    if (env.layer === "rt") {
      env.ctx.emitStrict("E4004", errSite(env, call), "'Arena.create' allocates and is forbidden in 'use rt'");
    }
    const allocArg = call.arguments[0];
    if (allocArg) {
      const at = ops.checkExpr(env, allocArg, ALLOC_T);
      if (at.k !== "error" && at.k !== "alloc" && at.k !== "never") {
        env.ctx.emitStrict("E4002", errSite(env, allocArg), "'Arena.create' requires an 'Alloc' capability");
      }
    }
    if (call.arguments[1]) {
      const bt = ops.checkExpr(env, call.arguments[1], USIZE_T);
      checkAssignCompat(env, bt, USIZE_T, call.arguments[1], "'Arena.create' byte size");
    }
    return ARENA_T;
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
        for (const f of parsed.fields) {
          if (RESERVED_OWNED_STRUCT_PROPS.has(f.name)) {
            env.ctx.emitStrict(
              "E4002",
              errSite(env, call.typeArguments[0]),
              `OwnedStruct field name '${f.name}' is reserved for native handle prototype methods`,
            );
            return ERR_T;
          }
          if (!isValidOwnedStructFieldType(f.type)) {
            env.ctx.emitStrict(
              "E4002",
              errSite(env, call.typeArguments[0]),
              `OwnedStruct field '${f.name}' has invalid type '${formatStrictType(f.type)}'`,
            );
            return ERR_T;
          }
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
    } else if (want?.k === "record" && want.ownedStruct) {
      target = want;
    } else if (want?.k === "option" && want.inner.k === "record" && want.inner.ownedStruct) {
      target = want.inner;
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
    for (const f of uAt.fields) {
      if (RESERVED_OWNED_STRUCT_PROPS.has(f.name)) {
        env.ctx.emitStrict(
          "E4002",
          errSite(env, arg),
          `OwnedStruct field name '${f.name}' is reserved for native handle prototype methods`,
        );
        return ERR_T;
      }
      if (!isValidOwnedStructFieldType(f.type)) {
        env.ctx.emitStrict(
          "E4002",
          errSite(env, arg),
          `OwnedStruct field '${f.name}' has invalid type '${formatStrictType(f.type)}'`,
        );
        return ERR_T;
      }
    }
    return { ...uAt, ownedStruct: true };
  }

  if (coreRecv === "Result" && (methodName === "ok" || methodName === "err")) {
    const isOk = methodName === "ok";
    let payloadWant: StrictType | undefined;
    if (call.typeArguments?.[0]) {
      payloadWant = resolveLocalType(env, call.typeArguments[0], { allowVoid: true });
    } else if (want?.k === "result") {
      payloadWant = isOk ? want.ok : want.err;
    } else if (want?.k === "option" && want.inner.k === "result") {
      payloadWant = isOk ? want.inner.ok : want.inner.err;
    }
    const arg = call.arguments[0];
    const valTy = arg ? ops.checkExpr(env, arg, payloadWant) : VOID_T;
    if (payloadWant && arg) {
      checkAssignCompat(env, valTy, payloadWant, arg, `'Result.${methodName}'`);
    }
    const finalPayload = payloadWant && payloadWant.k !== "error" ? payloadWant : valTy;
    if (isBorrowStrictType(finalPayload) || finalPayload.k === "alloc") {
      env.ctx.emitStrict(
        "E4002",
        errSite(env, call),
        `'Result.${methodName}' cannot hold '${formatStrictType(finalPayload)}' in strict/rt`,
      );
      return ERR_T;
    }
    return isOk ? resultT(finalPayload, NEVER_T) : resultT(NEVER_T, finalPayload);
  }

  if (coreRecv === "Json") {
    env.ctx.emitStrict("E4001", errSite(env, call), "'Json' is managed-only and cannot be called in strict/rt");
    return ERR_T;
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
      if (methodName === "pop") {
        if (elem.k === "option" || elem.k === "null" || elem.k === "undefined") {
          env.ctx.emitStrict(
            "E4002",
            errSite(env, call),
            `'Vec<${formatStrictType(elem)}>.pop()' is forbidden because the element type is already optional/nullish`,
          );
          return ERR_T;
        }
        return optionT(elem, "undefined");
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
      return optionT(hTy, "undefined");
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
      return elem.k === "error" ? ERR_T : optionT(arenaBufT(elem), "undefined");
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
    if (methodName === "reset") return VOID_T;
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

  const fnDecls = sym.declarations
    .map((d) => d.resolve())
    .filter((d): d is ts.FunctionDeclaration => d?.kind === SyntaxKind.FunctionDeclaration);
  const targetFn = fnDecls.find((d) => d.body !== undefined) ?? fnDecls[0];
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
      const at = ops.checkExpr(env, arg, undefined);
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

  const concreteRet = substStrictType(calleeSig.ret, inferred);
  env.callTargets.set(call, {
    fnDecl: targetFn,
    fnName: calleeSig.name,
    layer: calleeSig.layer,
    monoKey: env.ctx.getMonoKey(targetFn, concreteArgs),
    irName: env.ctx.getIrName(targetFn, concreteArgs),
    concreteParams: calleeSig.params.map((p) => ({
      name: p.name,
      type: substStrictType(p.type, inferred),
    })),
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

  // A. Direct `@triad/core` function calls (including namespace `core.f32(x)`, `core.divTrunc(...)`, `requires`, `ensures`, `invariant`, `panic`)
  const coreCalleeName =
    callee.kind === SyntaxKind.Identifier || callee.kind === SyntaxKind.PropertyAccessExpression
      ? env.ctx.resolveCoreName(callee)
      : undefined;

  if (coreCalleeName) {
    return checkCoreFunctionCall(env, call, coreCalleeName, want, ops);
  }

  // B. PropertyAccessExpression calls (Vec.create, Pool.create, Arena.create, OwnedStruct.create, Result.ok/err, Math.*, Number.*, container methods)
  if (callee.kind === SyntaxKind.PropertyAccessExpression) {
    const pa = callee as ts.PropertyAccessExpression;
    if (pa.questionDotToken) {
      env.ctx.emitStrict("E4002", errSite(env, pa), "Optional chaining '?.' is not supported in strict/rt");
      return ERR_T;
    }
    const methodName = pa.name.text;
    const recvNode = unwrapParens(pa.expression);

    // B1. @triad/core static namespace methods: Vec.*, Pool.*, Arena.*, OwnedStruct.*, Result.*, Json.*
    const coreRecv =
      recvNode.kind === SyntaxKind.Identifier || recvNode.kind === SyntaxKind.PropertyAccessExpression
        ? env.ctx.resolveCoreName(recvNode)
        : undefined;
    if (coreRecv) {
      const staticRes = checkCoreStaticMethodCall(env, call, coreRecv, methodName, want, ops);
      if (staticRes !== undefined) return staticRes;
    }

    // B2 & B3. Math.* and Number.* deterministic IEEE-754 subsets
    const mathOrNum = checkAmbientMathOrNumberCall(env, call, recvNode, methodName, ops);
    if (mathOrNum !== undefined) return mathOrNum;

    // B3b. User-module namespace function call (`import * as h from "./helper.ts"; h.rtHelper(x)`)
    const recvTsType = env.ctx.host.getTypeAtLocation(recvNode);
    if (recvTsType && env.ctx.ta.isModuleNamespaceType(recvTsType)) {
      const nsSym = env.ctx.resolveSymbol(pa);
      return checkDirectUserFnCall(env, call, nsSym, methodName, want, ops);
    }

    // B4 & B5. Container / OwnedStruct method calls (or rejected managed/ambient member call)
    const recvTy = ops.checkExpr(env, recvNode, undefined);
    const unwrapped = unwrapBorrow(recvTy);
    if (unwrapped.k === "error") return ERR_T;
    return checkContainerMethodCall(env, call, unwrapped, methodName, want, ops);
  }

  // C. Direct user function call (Identifier)
  if (callee.kind === SyntaxKind.Identifier) {
    const calleeId = callee as ts.Identifier;
    // Check if it's a local variable / parameter (indirect call -> E4003).
    if (lookupVar(env, calleeId.text)) {
      env.ctx.emitStrict(
        "E4003",
        errSite(env, call),
        `Indirect call through value '${calleeId.text}' is not supported in strict/rt`,
      );
      return ERR_T;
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
