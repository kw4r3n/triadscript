// Container static constructors, method calls, and Resource checks for strict/rt.
import { getStaticStringLiteral, unwrapParens } from "./ast-utils.ts";
import {
  checkAssignCompat,
  errSite,
  lookupVar,
  resolveLocalType,
  type BodyCheckEnv,
  type BodyExprOps,
} from "./strict-body-state.ts";
import { getFunctionDeclLayer, resolveModuleFnDecl } from "./strict-context.ts";
import { parseFnSig, validateOwnedStructFields } from "./strict-resolve.ts";
import {
  ALLOC_T,
  ARENA_MARK_T,
  ARENA_T,
  BOOL_T,
  ERR_T,
  NEVER_T,
  USIZE_T,
  VOID_T,
  arenaBufT,
  chandleT,
  constPtrT,
  formatStrictType,
  handleT,
  hasPtrStrictType,
  hasRawPtrStrictType,
  isBorrowStrictType,
  isBorrowableStrictType,
  isBoxableStrictType,
  isCopyStrictType,
  isDisallowedResultPayloadStrictType,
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
  unwrapBorrow,
  vecT,
  type StrictType,
} from "./strict-types.ts";
import { SyntaxKind, safeRealpath, type Node, type ts } from "./ts-host.ts";

export function unwrapOption(t: StrictType | undefined): StrictType | undefined {
  return t?.k === "option" ? t.inner : t;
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

export function checkCoreStaticMethodCall(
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

export function checkContainerMethodCall(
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
