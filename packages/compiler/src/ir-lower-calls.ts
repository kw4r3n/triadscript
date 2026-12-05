// Typed-IR call lowering (core intrinsics, C FFI, container/resource/ptr methods, and user function calls).
import { getStaticStringLiteral, unwrapParens } from "./ast-utils.ts";
import type {
  IrCallArg,
  IrDropStmt,
  IrExpr,
  IrMathOp,
  IrPos,
  IrSliceOverlapGroup,
  IrSlotId,
  IrStmt,
} from "./ir.ts";
import { isCheapPureExpr, mayMutateState, type FnLowererHost } from "./ir-lower-types.ts";
import {
  ALLOWED_MATH_UNARY,
  ALLOWED_MATH_VARIADIC,
  ALLOWED_NUMBER_PREDS,
  STRICT_ONLY_ARITH_FNS,
  formatMonoKey,
  isAmbientDefaultLibIdInHost,
  isSimpleLiteralExpr,
  parseLitValue,
  type CheckedFnBody,
} from "./strict-context.ts";
import {
  ALLOC_T,
  BOOL_T,
  ERR_T,
  F32_T,
  F64_T,
  FFI_T,
  NEVER_T,
  NUM_TYPE_SET,
  SAT_CAST_TARGETS,
  USIZE_T,
  VOID_T,
  checkNumericLiteralRange,
  constPtrT,
  isBigIntNum,
  isFloatNum,
  isOwnedStrictType,
  isOwnedStructReadonlyCompat,
  numT,
  ptrT,
  sliceT,
  unwrapBorrow,
  type NumType,
  type StrictType,
} from "./strict-types.ts";
import { SyntaxKind, type ts } from "./ts-host.ts";

export function lowerIrCallExpr(
  h: FnLowererHost,
  call: ts.CallExpression,
  want: StrictType | undefined,
  out: IrStmt[],
  deferred: IrDropStmt[],
): IrExpr {
  const callee = unwrapParens(call.expression);
  const ty = h.exprTy(call);
  const pos = h.pos(call);

  // 1. `@kw4r3n/triad-core` functions: numeric casts, divTrunc/rem/wrap*, cfn, cCallRt
  const coreName =
    callee.kind === SyntaxKind.Identifier || callee.kind === SyntaxKind.PropertyAccessExpression
      ? h.resolveCoreName(callee)
      : undefined;

  // 0. C FFI calls: direct `c_fn(ffi, ...)` or `cCallRt(c_fn, ...)`
  const cfnDecl = h.body.cFnCallTargets.get(call);
  if (cfnDecl) {
    const viaCCallRt = coreName === "cCallRt";
    if (!viaCCallRt) {
      const ffiNever = lowerCapArg(h, call.arguments[0], FFI_T, out, deferred);
      if (ffiNever) return ffiNever;
    }
    const cParams = cfnDecl.params.slice(1);
    const args: IrExpr[] = [];
    for (let i = 1; i < call.arguments.length; i++) {
      const pTy = cParams[i - 1];
      const aOut: IrStmt[] = [];
      const expr = h.coerceExpr(
        h.lowerExpr(call.arguments[i]!, false, pTy, aOut, deferred),
        pTy,
        aOut,
      );
      if (aOut.length > 0 || mayMutateState(expr) || expr.ty.k === "never") {
        for (let prev = 0; prev < args.length; prev++) {
          args[prev] = h.snapshotCopy(args[prev]!, out, "__carg");
        }
      }
      out.push(...aOut);
      if (expr.ty.k === "never") return expr;
      args.push(expr);
    }
    return {
      k: "cCall",
      ty: cfnDecl.ret,
      cName: cfnDecl.name,
      paramTypes: cParams,
      args,
      pos,
    };
  }

  if (coreName) {
    if (coreName === "cfn") {
      const targetFn = h.body.cfnTargets.get(call);
      if (!targetFn) return { k: "lit", ty: VOID_T, value: undefined };
      const monoKey = formatMonoKey(targetFn);
      const irName = h.finalIrNameByKey.get(monoKey) ?? targetFn.name?.text ?? "anon";
      const wrapperName = h.cfnWrapperNameByIrName.get(irName) ?? `triad_cfn_${irName}`;
      return { k: "cfn", ty, wrapperName };
    }
    if (coreName === "panic") {
      const msgArg = call.arguments[0];
      const msgInner = msgArg ? unwrapParens(msgArg) : undefined;
      const message =
        msgInner &&
        (msgInner.kind === SyntaxKind.StringLiteral ||
          msgInner.kind === SyntaxKind.NoSubstitutionTemplateLiteral)
          ? (msgInner as ts.StringLiteral).text
          : "panic";
      return { k: "panic", ty: NEVER_T, message, pos };
    }
    if (coreName === "bytes") {
      const text = call.arguments[0] ? (getStaticStringLiteral(call.arguments[0]) ?? "") : "";
      return { k: "bytesLit", ty: sliceT(numT("u8")), text };
    }
    const satTarget = SAT_CAST_TARGETS.get(coreName);
    if (NUM_TYPE_SET.has(coreName) || satTarget !== undefined) {
      const to = satTarget ?? (coreName as NumType);
      const saturating = satTarget !== undefined;
      const arg = call.arguments[0]!;
      const argLit = isSimpleLiteralExpr(arg);
      if (!saturating && argLit && !isFloatNum(to) && !(argLit.isBigInt && isBigIntNum(to))) {
        const rawVal = parseLitValue(argLit.raw, argLit.negated, argLit.isBigInt);
        const inRangeExact =
          (!argLit.isBigInt &&
            typeof rawVal === "number" &&
            Number.isSafeInteger(rawVal) &&
            (isBigIntNum(to)
              ? checkNumericLiteralRange(
                  to,
                  rawVal < 0 ? `${-BigInt(rawVal)}n` : `${BigInt(rawVal)}n`,
                  rawVal < 0,
                  true,
                ) === undefined
              : checkNumericLiteralRange(to, argLit.raw, argLit.negated, false) === undefined)) ||
          (argLit.isBigInt &&
            typeof rawVal === "bigint" &&
            checkNumericLiteralRange(
              to,
              rawVal < 0n ? `${-rawVal}` : `${rawVal}`,
              rawVal < 0n,
              false,
            ) === undefined);
        if (inRangeExact) {
          const value = isBigIntNum(to)
            ? typeof rawVal === "bigint"
              ? rawVal
              : BigInt(rawVal)
            : Number(rawVal) === 0
              ? 0
              : Number(rawVal);
          return { k: "lit", ty: numT(to), value, range: h.range(call) };
        }
      }
      const litWant =
        argLit?.isBigInt &&
        (to === "i64" || to === "u64") &&
        checkNumericLiteralRange(to, argLit.raw, argLit.negated, true) === undefined
          ? numT(to)
          : undefined;
      const innerArg = h.lowerExpr(arg, false, litWant, out, deferred);
      const checked = saturating ? false : !(innerArg.ty.k === "num" && innerArg.ty.name === to);
      const castTy = innerArg.ty.k === "never" ? NEVER_T : numT(to);
      return {
        k: "cast",
        ty: castTy,
        from: innerArg.ty,
        to,
        expr: innerArg,
        checked,
        ...(saturating ? { saturating: true } : {}),
        pos,
        range: h.range(call),
      };
    }
    if (STRICT_ONLY_ARITH_FNS.has(coreName)) {
      const op = coreName as "divTrunc" | "rem" | "wrapAdd" | "wrapSub" | "wrapMul";
      const argWant = ty.k === "num" ? ty : want?.k === "num" ? want : undefined;
      let left = h.lowerExpr(call.arguments[0]!, false, argWant, out, deferred);
      const rOut: IrStmt[] = [];
      const right = h.lowerExpr(
        call.arguments[1]!,
        false,
        left.ty.k === "num" ? left.ty : argWant,
        rOut,
        deferred,
      );
      if (rOut.length > 0 || mayMutateState(right)) {
        left = h.snapshotCopy(left, out, "__lhs");
      }
      out.push(...rOut);
      const checked = op === "divTrunc" || op === "rem";
      const binTy = left.ty.k === "never" || right.ty.k === "never" ? NEVER_T : left.ty;
      return { k: "bin", ty: binTy, op, left, right, checked, pos, range: h.range(call) };
    }
  }

  // 2. PropertyAccess calls: static ctors, Math/Number, user namespace calls, container methods
  if (callee.kind === SyntaxKind.PropertyAccessExpression) {
    const pa = callee as ts.PropertyAccessExpression;
    const recvNode = unwrapParens(pa.expression);
    const method = pa.name.text;

    // 2a. `@kw4r3n/triad-core` static constructors
    const coreRecv =
      recvNode.kind === SyntaxKind.Identifier || recvNode.kind === SyntaxKind.PropertyAccessExpression
        ? h.resolveCoreName(recvNode)
        : undefined;
    if (
      method === "create" &&
      (coreRecv === "Vec" || coreRecv === "Pool" || coreRecv === "Arena" || coreRecv === "Ring")
    ) {
      const allocNever = lowerCapArg(h, call.arguments[0], ALLOC_T, out, deferred);
      if (allocNever) return allocNever;
      const sizeArg = h.lowerExpr(call.arguments[1]!, false, USIZE_T, out, deferred);
      if (coreRecv === "Arena") return { k: "arenaCreate", ty, bytes: sizeArg, pos };
      const k = coreRecv === "Vec" ? "vecCreate" : coreRecv === "Pool" ? "poolCreate" : "ringCreate";
      return { k, ty, cap: sizeArg, pos };
    }
    if (coreRecv === "Vec" && method === "filled") {
      const allocNever = lowerCapArg(h, call.arguments[0], ALLOC_T, out, deferred);
      if (allocNever) return allocNever;
      let len = h.lowerExpr(call.arguments[1]!, false, USIZE_T, out, deferred);
      const elemTy = ty.k === "vec" ? ty.elem : undefined;
      const vOut: IrStmt[] = [];
      const value = h.coerceExpr(
        h.lowerExpr(call.arguments[2]!, false, elemTy, vOut, deferred),
        elemTy,
        vOut,
      );
      if (vOut.length > 0 || mayMutateState(value)) {
        len = h.snapshotCopy(len, out, "__arg");
      }
      out.push(...vOut);
      return { k: "vecFilled", ty, len, value, pos };
    }
    if (coreRecv === "OwnedStruct" && method === "create") {
      const arg = unwrapParens(call.arguments[0]!);
      if (arg.kind === SyntaxKind.ObjectLiteralExpression) {
        return h.lowerObjectLiteral(arg as ts.ObjectLiteralExpression, ty, true, out, deferred);
      }
      const argTy = h.exprTy(arg);
      const isPlainRecArg = ty.k === "record" && ty.ownedStruct && argTy.k === "record" && !argTy.ownedStruct;
      const argWant = isPlainRecArg ? { ...ty, ownedStruct: false } : ty;
      const val = h.lowerExpr(arg, !isPlainRecArg, argWant, out, deferred);
      if (
        val.ty.k === "never" ||
        (val.ty.k === "record" &&
          val.ty.ownedStruct &&
          ty.k === "record" &&
          ty.ownedStruct &&
          isOwnedStructReadonlyCompat(val.ty, ty, false))
      ) {
        return val;
      }
      // Owned structs cannot be shallow-copied field-by-field via `__os` without double-free.
      if (isOwnedStrictType(val.ty)) {
        return val;
      }
      const recFields = ty.k === "record" ? ty.fields : [];
      const baseRef = h.materializeCopy(val, out, "__os");
      const srcFields = val.ty.k === "record" ? val.ty.fields : undefined;
      const fields = recFields.map((f) => {
        const sf = srcFields?.find((x) => x.name === f.name);
        const rawGet: IrExpr = { k: "fieldGet", ty: sf?.type ?? f.type, target: baseRef, field: f.name };
        return { name: f.name, value: h.coerceExpr(rawGet, f.type, out) };
      });
      return { k: "ownedStructCreate", ty, fields, pos };
    }
    if (coreRecv === "Result" && (method === "ok" || method === "err")) {
      const resTy = want?.k === "result" ? want : ty;
      const payloadWant =
        resTy.k === "result" ? (method === "ok" ? resTy.ok : resTy.err) : undefined;
      const arg = call.arguments[0];
      const rawVal: IrExpr = arg
        ? h.lowerExpr(arg, true, payloadWant, out, deferred)
        : { k: "lit", ty: VOID_T, value: undefined };
      const val = h.coerceExpr(rawVal, payloadWant, out);
      return method === "ok"
        ? { k: "resultOk", ty: resTy, value: val }
        : { k: "resultErr", ty: resTy, error: val };
    }
    if (coreRecv === "Ptr") {
      if (method === "box") {
        const allocNever = lowerCapArg(h, call.arguments[0], ALLOC_T, out, deferred);
        if (allocNever) return allocNever;
        const valTy = ty.k === "ptr" ? ty.inner : undefined;
        const value = h.coerceExpr(
          h.lowerExpr(call.arguments[1]!, true, valTy, out, deferred),
          valTy,
          out,
        );
        if (value.ty.k === "never") return value;
        return { k: "ptrBox", ty, value, pos };
      }
      if (method === "null") {
        return { k: "ptrNull", ty };
      }
      if (method === "sizeOf") {
        const targetTy = h.body.ptrSizeOfTargets.get(call) ?? ERR_T;
        return { k: "ptrSizeOf", ty: USIZE_T, targetTy, pos };
      }
      if (method === "cstr") {
        const text = call.arguments[0] ? (getStaticStringLiteral(call.arguments[0]) ?? "") : "";
        return { k: "ptrCstr", ty: constPtrT(numT("u8")), text };
      }
      if (method === "ofSlice" || method === "ofConstSlice") {
        const target = h.lowerReceiver(call.arguments[0]!, out, deferred);
        if (target.ty.k === "never") return target;
        const isVec = unwrapBorrow(target.ty).k === "vec";
        return { k: "ptrOfSlice", ty, target, isVec };
      }
    }
    if (coreRecv === "CHandle" && method === "create") {
      const ptrWant = ty.k === "chandle" ? ptrT(ty.inner) : undefined;
      const ptr = h.coerceExpr(
        h.lowerExpr(call.arguments[0]!, false, ptrWant, out, deferred),
        ptrWant,
        out,
      );
      if (ptr.ty.k === "never") return ptr;
      return { k: "cHandleCreate", ty, ptr };
    }

    // 2b. Math.* and Number.*
    if (isAmbientDefaultLibIdInHost(h.host, recvNode, "Math")) {
      if (ALLOWED_MATH_UNARY.has(method) || method === "fround" || ALLOWED_MATH_VARIADIC.has(method)) {
        const args: IrExpr[] = [];
        for (const a of call.arguments) {
          const aOut: IrStmt[] = [];
          const expr = h.lowerExpr(a, false, F64_T, aOut, deferred);
          if (aOut.length > 0 || mayMutateState(expr)) {
            for (let prev = 0; prev < args.length; prev++) {
              args[prev] = h.snapshotCopy(args[prev]!, out, "__arg");
            }
          }
          out.push(...aOut);
          args.push(expr);
        }
        return {
          k: "math",
          ty: method === "fround" ? F32_T : F64_T,
          op: method as IrMathOp,
          args,
        };
      }
    }
    if (isAmbientDefaultLibIdInHost(h.host, recvNode, "Number") && ALLOWED_NUMBER_PREDS.has(method)) {
      const args = call.arguments.map((a) => h.lowerExpr(a, false, F64_T, out, deferred));
      return { k: "math", ty: BOOL_T, op: method as IrMathOp, args };
    }

    // 2c. User namespace call (`ns.helper(...)`)
    const userTarget = h.body.callTargets.get(call);
    if (userTarget) {
      return lowerUserCall(h, call, userTarget, out, deferred);
    }

    // 2d. Resource / Ptr / CHandle / Container methods (value-returning and void mutating)
    const recvTy = unwrapBorrow(h.exprTy(recvNode));
    if (recvTy.k === "resource") {
      const resSlot =
        recvNode.kind === SyntaxKind.Identifier
          ? h.lookupSlot((recvNode as ts.Identifier).text)
          : undefined;
      if (resSlot) {
        if (method === "borrow") {
          return { k: "resourceBorrow", ty: recvTy.inner, slot: resSlot.id };
        }
        if (method === "get") {
          return { k: "resourceGet", ty: recvTy.inner, slot: resSlot.id };
        }
        if (method === "take") {
          h.liveOwned.delete(resSlot.id);
          return { k: "resourceTake", ty: recvTy.inner, slot: resSlot.id };
        }
      }
    }
    let target = h.lowerReceiver(recvNode, out, deferred);
    if (recvTy.k === "ptr") {
      if (method === "isNull") {
        return { k: "ptrIsNull", ty: BOOL_T, target };
      }
      if (method === "cast") {
        return { k: "ptrCast", ty, target };
      }
      if (method === "read") {
        return { k: "ptrRead", ty, target, pos };
      }
      if (method === "write") {
        const vOut: IrStmt[] = [];
        const value = h.coerceExpr(
          h.lowerExpr(call.arguments[0]!, false, recvTy.inner, vOut, deferred),
          recvTy.inner,
          vOut,
        );
        if (vOut.length > 0 || mayMutateState(value)) {
          target = h.snapshotCopy(target, out, "__ptr");
        }
        out.push(...vOut);
        if (value.ty.k === "never") return value;
        out.push({ k: "ptrWrite", target, value, pos, range: h.range(call) });
        return { k: "lit", ty: VOID_T, value: undefined };
      }
      if (method === "offset") {
        const cOut: IrStmt[] = [];
        const count = h.lowerExpr(call.arguments[0]!, false, USIZE_T, cOut, deferred);
        if (cOut.length > 0 || mayMutateState(count)) {
          target = h.snapshotCopy(target, out, "__ptr");
        }
        out.push(...cOut);
        if (count.ty.k === "never") return count;
        return { k: "ptrOffset", ty, target, count, pos };
      }
      if (method === "slice") {
        const lOut: IrStmt[] = [];
        const len = h.lowerExpr(call.arguments[0]!, false, USIZE_T, lOut, deferred);
        if (lOut.length > 0 || mayMutateState(len)) {
          target = h.snapshotCopy(target, out, "__ptr");
        }
        out.push(...lOut);
        if (len.ty.k === "never") return len;
        return { k: "ptrSlice", ty, target, len, pos };
      }
      if (method === "borrow") {
        return { k: "ptrBorrow", ty, target, pos };
      }
      if (method === "unbox") {
        return { k: "ptrUnbox", ty, target, pos };
      }
    }
    if (recvTy.k === "chandle" && method === "get") {
      return { k: "cHandleGet", ty, target };
    }
    const voidRes = lowerMutatingContainerMethod(h, recvTy, target, method, call, pos, out, deferred);
    if (voidRes) return voidRes;
    if (recvTy.k === "vec" || recvTy.k === "slice") {
      const isVec = recvTy.k === "vec";
      if (method === "get") {
        const iOut: IrStmt[] = [];
        const index = h.lowerExpr(call.arguments[0]!, false, USIZE_T, iOut, deferred);
        if (iOut.length > 0 || mayMutateState(index)) {
          target = h.snapshotSlice(target, out);
        }
        out.push(...iOut);
        return { k: "sliceGet", ty: recvTy.elem, target, index, isVec, checked: true, pos, range: h.range(call) };
      }
      if (method === "borrowSlice") {
        const sOut: IrStmt[] = [];
        let start = h.lowerExpr(call.arguments[0]!, false, USIZE_T, sOut, deferred);
        if (sOut.length > 0 || mayMutateState(start)) {
          target = h.snapshotSlice(target, out);
        }
        out.push(...sOut);
        const eOut: IrStmt[] = [];
        const end = h.lowerExpr(call.arguments[1]!, false, USIZE_T, eOut, deferred);
        if (eOut.length > 0 || mayMutateState(end)) {
          target = h.snapshotSlice(target, out);
          start = h.snapshotCopy(start, out, "__arg");
        }
        out.push(...eOut);
        return { k: "borrowSlice", ty, target, start, end, isVec, checked: true, pos, range: h.range(call) };
      }
      if (isVec && method === "pop") {
        return { k: "vecPop", ty, target, pos };
      }
      if (isVec && method === "tryPush") {
        const value = h.coerceExpr(
          h.lowerExpr(call.arguments[0]!, false, recvTy.elem, out, deferred),
          recvTy.elem,
          out,
        );
        return { k: "vecTryPush", ty: BOOL_T, target, value };
      }
      if (isVec && method === "swapRemove") {
        const index = h.lowerExpr(call.arguments[0]!, false, USIZE_T, out, deferred);
        return { k: "vecSwapRemove", ty: recvTy.elem, target, index, checked: true, pos, range: h.range(call) };
      }
    }
    if (recvTy.k === "pool") {
      if (method === "insert") {
        const value = h.coerceExpr(
          h.lowerExpr(call.arguments[0]!, false, recvTy.elem, out, deferred),
          recvTy.elem,
          out,
        );
        return { k: "poolInsert", ty, target, value, pos };
      }
      if (method === "get") {
        const handle = h.lowerExpr(call.arguments[0]!, false, undefined, out, deferred);
        return { k: "poolGet", ty: recvTy.elem, target, handle, pos };
      }
      if (method === "remove") {
        const handle = h.lowerExpr(call.arguments[0]!, false, undefined, out, deferred);
        return { k: "poolRemove", ty: recvTy.elem, target, handle, pos };
      }
      if (method === "has") {
        const handle = h.lowerExpr(call.arguments[0]!, false, undefined, out, deferred);
        return { k: "poolHas", ty: BOOL_T, target, handle };
      }
      if (method === "firstHandle") {
        return { k: "poolFirstHandle", ty, target };
      }
      if (method === "nextHandle") {
        const handle = h.lowerExpr(call.arguments[0]!, false, undefined, out, deferred);
        return { k: "poolNextHandle", ty, target, handle, pos };
      }
    }
    if (recvTy.k === "arena") {
      if (method === "alloc") {
        let len = h.lowerExpr(call.arguments[0]!, false, USIZE_T, out, deferred);
        const elemTy = ty.k === "option" && ty.inner.k === "arenaBuf" ? ty.inner.elem : undefined;
        const iOut: IrStmt[] = [];
        const init = h.coerceExpr(
          h.lowerExpr(call.arguments[1]!, false, elemTy, iOut, deferred),
          elemTy,
          iOut,
        );
        if (iOut.length > 0 || mayMutateState(init)) {
          len = h.snapshotCopy(len, out, "__arg");
        }
        out.push(...iOut);
        return { k: "arenaAlloc", ty, target, len, init, pos };
      }
      if (method === "view") {
        const buf = h.lowerExpr(call.arguments[0]!, false, undefined, out, deferred);
        return { k: "arenaView", ty, target, buf, pos };
      }
      if (method === "mark") {
        return { k: "arenaMark", ty, target };
      }
    }
    if (recvTy.k === "ringTx" && method === "push") {
      const vOut: IrStmt[] = [];
      const rawVal = h.lowerExpr(call.arguments[0]!, false, recvTy.elem, vOut, deferred);
      const value = h.coerceExpr(rawVal, recvTy.elem, vOut);
      out.push(...vOut);
      return { k: "ringPush", ty: BOOL_T, target, value };
    }
    if (recvTy.k === "ringRx" && method === "pop") {
      return { k: "ringPop", ty, target };
    }
  }

  // 3. Direct user function call
  const userTarget = h.body.callTargets.get(call);
  if (userTarget) {
    return lowerUserCall(h, call, userTarget, out, deferred);
  }

  return { k: "lit", ty: VOID_T, value: undefined };
}

function lowerCapArg(
  h: FnLowererHost,
  arg: ts.Expression | undefined,
  capTy: StrictType,
  out: IrStmt[],
  deferred: IrDropStmt[],
): IrExpr | undefined {
  if (!arg) return undefined;
  const lowered = h.lowerExpr(arg, false, capTy, out, deferred);
  if (lowered.ty.k === "never") return lowered;
  if (!isCheapPureExpr(lowered)) {
    out.push({ k: "expr", expr: lowered });
  }
  return undefined;
}

function lowerMutatingContainerMethod(
  h: FnLowererHost,
  recvTy: StrictType,
  target: IrExpr,
  method: string,
  call: ts.CallExpression,
  pos: IrPos,
  out: IrStmt[],
  deferred: IrDropStmt[],
): IrExpr | undefined {
  if (recvTy.k === "vec" && method === "push") {
    const value = h.coerceExpr(
      h.lowerExpr(call.arguments[0]!, false, recvTy.elem, out, deferred),
      recvTy.elem,
      out,
    );
    out.push({ k: "vecPush", target, value, pos, range: h.range(call) });
    return { k: "lit", ty: VOID_T, value: undefined };
  }
  if (recvTy.k === "vec" && method === "reserve") {
    const minCap = h.lowerExpr(call.arguments[0]!, false, USIZE_T, out, deferred);
    out.push({ k: "vecReserve", target, minCap, pos, range: h.range(call) });
    return { k: "lit", ty: VOID_T, value: undefined };
  }
  if (recvTy.k === "vec" && method === "extendFromSlice") {
    const sOut: IrStmt[] = [];
    const src = h.lowerReceiver(call.arguments[0]!, sOut, deferred);
    out.push(...sOut);
    if (src.ty.k === "never") return src;
    const srcIsVec = unwrapBorrow(src.ty).k === "vec";
    out.push({ k: "vecExtendFromSlice", target, src, srcIsVec, pos, range: h.range(call) });
    return { k: "lit", ty: VOID_T, value: undefined };
  }
  if (recvTy.k === "vec" && method === "clear") {
    out.push({ k: "vecClear", target, range: h.range(call) });
    return { k: "lit", ty: VOID_T, value: undefined };
  }
  if ((recvTy.k === "vec" || recvTy.k === "slice") && method === "set") {
    const iOut: IrStmt[] = [];
    let index = h.lowerExpr(call.arguments[0]!, false, USIZE_T, iOut, deferred);
    if (iOut.length > 0 || mayMutateState(index)) {
      target = h.snapshotSlice(target, out);
    }
    out.push(...iOut);
    const vOut: IrStmt[] = [];
    const value = h.coerceExpr(
      h.lowerExpr(call.arguments[1]!, false, recvTy.elem, vOut, deferred),
      recvTy.elem,
      vOut,
    );
    if (vOut.length > 0 || mayMutateState(value)) {
      target = h.snapshotSlice(target, out);
      index = h.snapshotCopy(index, out, "__arg");
    }
    out.push(...vOut);
    out.push({
      k: "sliceSet",
      target,
      index,
      value,
      isVec: recvTy.k === "vec",
      checked: true,
      pos,
      range: h.range(call),
    });
    return { k: "lit", ty: VOID_T, value: undefined };
  }
  if ((recvTy.k === "vec" || recvTy.k === "slice") && method === "fill") {
    const vOut: IrStmt[] = [];
    const value = h.coerceExpr(
      h.lowerExpr(call.arguments[0]!, false, recvTy.elem, vOut, deferred),
      recvTy.elem,
      vOut,
    );
    if (vOut.length > 0 || mayMutateState(value)) {
      target = h.snapshotSlice(target, out);
    }
    out.push(...vOut);
    out.push({ k: "sliceFill", target, value, isVec: recvTy.k === "vec", range: h.range(call) });
    return { k: "lit", ty: VOID_T, value: undefined };
  }
  if ((recvTy.k === "vec" || recvTy.k === "slice") && method === "copyFrom") {
    const sOut: IrStmt[] = [];
    const src = h.lowerReceiver(call.arguments[0]!, sOut, deferred);
    if (sOut.length > 0 || mayMutateState(src)) {
      target = h.snapshotSlice(target, out);
    }
    out.push(...sOut);
    if (src.ty.k === "never") return src;
    const srcIsVec = unwrapBorrow(src.ty).k === "vec";
    out.push({
      k: "sliceCopyFrom",
      target,
      src,
      targetIsVec: recvTy.k === "vec",
      srcIsVec,
      checked: true,
      pos,
      range: h.range(call),
    });
    return { k: "lit", ty: VOID_T, value: undefined };
  }
  if (recvTy.k === "pool" && method === "set") {
    let handle = h.lowerExpr(call.arguments[0]!, false, undefined, out, deferred);
    const vOut: IrStmt[] = [];
    const value = h.coerceExpr(
      h.lowerExpr(call.arguments[1]!, false, recvTy.elem, vOut, deferred),
      recvTy.elem,
      vOut,
    );
    if (vOut.length > 0 || mayMutateState(value)) {
      handle = h.snapshotCopy(handle, out, "__arg");
    }
    out.push(...vOut);
    out.push({ k: "poolSet", target, handle, value, pos, range: h.range(call) });
    return { k: "lit", ty: VOID_T, value: undefined };
  }
  if (recvTy.k === "pool" && method === "clear") {
    out.push({ k: "poolClear", target, range: h.range(call) });
    return { k: "lit", ty: VOID_T, value: undefined };
  }
  if (recvTy.k === "arena" && method === "reset") {
    out.push({ k: "arenaReset", target, range: h.range(call) });
    return { k: "lit", ty: VOID_T, value: undefined };
  }
  if (recvTy.k === "arena" && method === "rewind") {
    const mark = h.lowerExpr(call.arguments[0]!, false, undefined, out, deferred);
    out.push({ k: "arenaRewind", target, mark, pos, range: h.range(call) });
    return { k: "lit", ty: VOID_T, value: undefined };
  }
  return undefined;
}

function lowerUserCall(
  h: FnLowererHost,
  call: ts.CallExpression,
  target: NonNullable<ReturnType<CheckedFnBody["callTargets"]["get"]>>,
  out: IrStmt[],
  deferred: IrDropStmt[],
): IrExpr {
  const args: IrCallArg[] = [];
  const ownedTemps = new Set<IrSlotId>();
  for (let i = 0; i < call.arguments.length; i++) {
    const argNode = call.arguments[i]!;
    const pTy = target.concreteParams[i]?.type;
    const mode: IrCallArg["mode"] =
      pTy?.k === "ref"
        ? "ref"
        : pTy?.k === "mut"
          ? "mut"
          : pTy && isOwnedStrictType(pTy)
            ? "move"
            : "copy";
    const aOut: IrStmt[] = [];
    const expr = h.coerceExpr(
      h.lowerExpr(argNode, mode === "move", pTy, aOut, deferred),
      mode === "ref" || mode === "mut" ? undefined : pTy,
      aOut,
    );
    if (aOut.length > 0 || mayMutateState(expr) || expr.ty.k === "never") {
      for (let prev = 0; prev < args.length; prev++) {
        const pa = args[prev]!;
        if (pa.mode === "copy" && !isOwnedStrictType(pa.expr.ty)) {
          args[prev] = { ...pa, expr: h.snapshotCopy(pa.expr, out, "__arg") };
        } else if (
          pa.mode === "move" &&
          pa.expr.k !== "optionNone" &&
          pa.expr.ty.k !== "never" &&
          !(pa.expr.k === "move" && ownedTemps.has(pa.expr.slot))
        ) {
          const tmp = h.allocSlot("__arg", pa.expr.ty, false, false);
          out.push({ k: "let", slot: tmp.id, ty: pa.expr.ty, init: pa.expr });
          if (isOwnedStrictType(pa.expr.ty)) {
            ownedTemps.add(tmp.id);
            args[prev] = { ...pa, expr: { k: "move", ty: pa.expr.ty, slot: tmp.id } };
          } else {
            args[prev] = { ...pa, expr: { k: "var", ty: pa.expr.ty, slot: tmp.id } };
          }
        } else if (pa.mode === "ref" || pa.mode === "mut") {
          args[prev] = { ...pa, expr: h.snapshotSlice(pa.expr, out) };
        }
      }
    }
    out.push(...aOut);
    if (expr.ty.k === "never") {
      for (const id of ownedTemps) h.liveOwned.delete(id);
      return expr;
    }
    const unwrappedParam = pTy ? unwrapBorrow(pTy) : undefined;
    const unwrappedArg = unwrapBorrow(expr.ty);
    const asSlice = unwrappedParam?.k === "slice" && unwrappedArg.k === "vec";
    args.push({ expr, mode, asSlice });
  }
  for (const id of ownedTemps) h.liveOwned.delete(id);

  const rawGroups = h.body.sliceGroups.get(call);
  const sliceOverlapGroups: IrSliceOverlapGroup[] | undefined = rawGroups?.map((g) =>
    g.map((entry) => ({
      argIndex: entry.argIndex,
      mut: entry.mut,
      pos: h.pos(entry.anchorNode),
    })),
  );

  return {
    k: "call",
    ty: target.concreteRet,
    fn: h.finalIrNameByKey.get(target.monoKey) ?? target.irName,
    args,
    ...(sliceOverlapGroups && sliceOverlapGroups.length > 0 ? { sliceOverlapGroups } : {}),
    pos: h.pos(call),
    range: h.range(call),
  };
}
