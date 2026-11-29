// Expression and statement checking for strict/rt function bodies.
import { BANNED_AMBIENT_GLOBALS, BANNED_AMBIENT_MEMBERS, unwrapParens } from "./ast-utils.ts";
import {
  applyNarrowings,
  checkAssignCompat,
  clearNarrowing,
  createBodyCheckEnv,
  currentRet,
  declareVar,
  errSite,
  extractNarrowing,
  lookupVar,
  popScope,
  pushScope,
  recordInferredReturn,
  recordJumpMutations,
  resolveLocalType,
  setNarrowing,
  stmtAlwaysTerminates,
  type BodyCheckEnv,
  type JumpTarget,
  type NarrowingSet,
} from "./strict-body-state.ts";
import { checkCall, type BodyExprOps } from "./strict-calls.ts";
import {
  ALLOWED_MATH_CONSTS,
  ALLOWED_NUMBER_CONSTS,
  RESERVED_OWNED_STRUCT_PROPS,
  collectAssignedIdentNames,
  getFieldOfStrictType,
  getSourceFileOf,
  getStaticPropName,
  isSimpleLiteralExpr,
  isSymbolDisposeExpr,
  narrowTaggedByKind,
  type CheckedDestructBinding,
  type ParsedFnSig,
  type StrictCheckContext,
} from "./strict-context.ts";
import { evalSwitchCaseConst, isDirectSwitchType, isValidOptionInner, resolveModuleConstType } from "./strict-resolve.ts";
import {
  BOOL_T,
  ERR_T,
  F64_T,
  NULL_T,
  UNDEF_T,
  USIZE_T,
  VOID_T,
  checkNumericLiteralRange,
  containsTParam,
  formatStrictType,
  hasRawPtrStrictType,
  isAssignableStrictType,
  isBigIntNum,
  isBorrowStrictType,
  isCopyStrictType,
  isEquatableScalarStrictType,
  isFloatNum,
  isIntNum,
  isNumType,
  isNumericMismatch,
  isOwnedStrictType,
  isUnsignedIntNum,
  isValidOwnedStructFieldType,
  joinStrictTypes,
  numT,
  optionT,
  recordT,
  sameStrictType,
  strLitT,
  substStrictType,
  taggedUnionT,
  unwrapBorrow,
  type NumType,
  type StrictField,
  type StrictType,
} from "./strict-types.ts";
import { NodeFlags, SyntaxKind, type Node, type ts } from "./ts-host.ts";

function checkNumericLit(
  env: BodyCheckEnv,
  node: Node,
  raw: string,
  negated: boolean,
  isBigInt: boolean,
  want: StrictType | undefined,
): StrictType {
  const targetNum: NumType | undefined =
    want?.k === "num"
      ? want.name
      : want?.k === "option" && want.inner.k === "num"
        ? want.inner.name
        : undefined;
  if (isBigInt) {
    if (!targetNum) {
      env.ctx.emitStrict(
        "E4002",
        errSite(env, node),
        `BigInt literal '${negated ? "-" : ""}${raw}' requires explicit 'i64' or 'u64' type in strict/rt`,
      );
      return ERR_T;
    }
    const err = checkNumericLiteralRange(targetNum, raw, negated, true);
    if (err) {
      env.ctx.emitStrict("E2008", errSite(env, node), err, { target: targetNum });
      return ERR_T;
    }
    return numT(targetNum);
  }
  const chosen: NumType = targetNum ?? "f64";
  const err = checkNumericLiteralRange(chosen, raw, negated, false);
  if (err) {
    env.ctx.emitStrict("E2008", errSite(env, node), err, { target: chosen });
    return ERR_T;
  }
  return numT(chosen);
}

function checkStrictEqualityTypes(
  env: BodyCheckEnv,
  node: Node,
  op: SyntaxKind.EqualsEqualsEqualsToken | SyntaxKind.ExclamationEqualsEqualsToken,
  lt: StrictType,
  rt: StrictType,
): void {
  if (lt.k === "error" || rt.k === "error" || lt.k === "never" || rt.k === "never") return;
  if (env.isTemplate && (containsTParam(lt) || containsTParam(rt))) return;

  const isNullish = (t: StrictType): boolean => t.k === "null" || t.k === "undefined";
  if (isNullish(lt) && isNullish(rt)) return;
  if (isNullish(lt) || isNullish(rt)) {
    const other = isNullish(lt) ? rt : lt;
    if (other.k === "option") return;
    if (!isEquatableScalarStrictType(other)) {
      const opStr = op === SyntaxKind.EqualsEqualsEqualsToken ? "===" : "!==";
      env.ctx.emitStrict(
        "E4002",
        errSite(env, node),
        `Strict equality '${opStr}' is not allowed on '${formatStrictType(lt)}' and '${formatStrictType(rt)}' in strict/rt`,
      );
    }
    return;
  }

  const lBase = lt.k === "option" ? lt.inner : lt;
  const rBase = rt.k === "option" ? rt.inner : rt;
  if (!isEquatableScalarStrictType(lBase) || !isEquatableScalarStrictType(rBase)) {
    const opStr = op === SyntaxKind.EqualsEqualsEqualsToken ? "===" : "!==";
    env.ctx.emitStrict(
      "E4002",
      errSite(env, node),
      `Strict equality '${opStr}' is not allowed on '${formatStrictType(lt)}' and '${formatStrictType(rt)}' in strict/rt; only scalars, Handle<T>, ArenaBuf<T>, ArenaMark, and their Option/nullish comparisons are supported`,
    );
    return;
  }
  if (isNumType(lBase) && isNumType(rBase) && lBase.name !== rBase.name) {
    env.ctx.emitStrict(
      "E2003",
      errSite(env, node),
      `Mixed numeric types in equality: '${lBase.name}' and '${rBase.name}'`,
      { left: lBase.name, right: rBase.name },
    );
    return;
  }
  if (
    ((lBase.k === "handle" && rBase.k === "handle") || (lBase.k === "arenaBuf" && rBase.k === "arenaBuf")) &&
    !sameStrictType(lBase.elem, rBase.elem)
  ) {
    if (isNumericMismatch(lBase.elem, rBase.elem)) {
      env.ctx.emitStrict(
        "E2003",
        errSite(env, node),
        `Mismatched numeric element types in equality: '${formatStrictType(lBase)}' and '${formatStrictType(rBase)}'`,
      );
    } else {
      env.ctx.emitStrict(
        "E4002",
        errSite(env, node),
        `Mismatched handle/buffer types in equality: '${formatStrictType(lBase)}' and '${formatStrictType(rBase)}'`,
      );
    }
  }
}

function checkNumericBinaryPair(
  env: BodyCheckEnv,
  bin: ts.BinaryExpression,
  op: SyntaxKind,
  lt: StrictType,
  rt: StrictType,
): StrictType {
  if (lt.k === "error" || rt.k === "error") return ERR_T;
  if (lt.k === "never" && (rt.k === "never" || isNumType(rt))) return lt;
  if (rt.k === "never" && isNumType(lt)) return rt;
  if (env.isTemplate && (lt.k === "tparam" || rt.k === "tparam")) {
    return lt.k === "tparam" ? lt : rt;
  }
  if (!isNumType(lt) || !isNumType(rt)) {
    env.ctx.emitStrict(
      "E2003",
      errSite(env, bin),
      `Operator requires matching numeric operands (got '${formatStrictType(lt)}' and '${formatStrictType(rt)}')`,
    );
    return ERR_T;
  }
  if (lt.name !== rt.name) {
    env.ctx.emitStrict(
      "E2003",
      errSite(env, bin),
      `Mixed numeric types '${lt.name}' and '${rt.name}' in operator`,
      { left: lt.name, right: rt.name },
    );
    return ERR_T;
  }
  if (op === SyntaxKind.SlashToken || op === SyntaxKind.SlashEqualsToken) {
    if (isIntNum(lt.name)) {
      env.ctx.emitStrict(
        "E2007",
        errSite(env, bin),
        `Integer '/' operator is forbidden in strict/rt for '${lt.name}'; use 'divTrunc(a, b)'`,
        { type: lt.name },
      );
      return lt;
    }
  }
  const isBitwise =
    op === SyntaxKind.AmpersandToken ||
    op === SyntaxKind.BarToken ||
    op === SyntaxKind.CaretToken ||
    op === SyntaxKind.LessThanLessThanToken ||
    op === SyntaxKind.GreaterThanGreaterThanToken ||
    op === SyntaxKind.GreaterThanGreaterThanGreaterThanToken ||
    op === SyntaxKind.AmpersandEqualsToken ||
    op === SyntaxKind.BarEqualsToken ||
    op === SyntaxKind.CaretEqualsToken ||
    op === SyntaxKind.LessThanLessThanEqualsToken ||
    op === SyntaxKind.GreaterThanGreaterThanEqualsToken ||
    op === SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken;
  if (isBitwise && isFloatNum(lt.name)) {
    env.ctx.emitStrict("E2003", errSite(env, bin), `Bitwise operator is not allowed on float type '${lt.name}'`);
    return ERR_T;
  }
  return lt;
}

function checkBinaryOp(
  env: BodyCheckEnv,
  bin: ts.BinaryExpression,
  want: StrictType | undefined,
): StrictType {
  const op = bin.operatorToken.kind;

  // Loose equality (overlay emits E1002).
  if (op === SyntaxKind.EqualsEqualsToken || op === SyntaxKind.ExclamationEqualsToken) {
    checkExpr(env, bin.left, undefined);
    checkExpr(env, bin.right, undefined);
    return BOOL_T;
  }

  // Logical && / || with short-circuit narrowing
  if (op === SyntaxKind.AmpersandAmpersandToken || op === SyntaxKind.BarBarToken) {
    checkExpr(env, bin.left, BOOL_T);
    const narr = extractNarrowing(env, bin.left);
    const branchNarr = narr
      ? op === SyntaxKind.AmpersandAmpersandToken
        ? narr.thenNarrow
        : narr.elseNarrow
      : undefined;
    if (branchNarr && branchNarr.size > 0) {
      pushScope(env);
      applyNarrowings(env, branchNarr);
      checkExpr(env, bin.right, BOOL_T);
      const mutated = popScope(env);
      for (const v of mutated) clearNarrowing(env, v);
    } else {
      checkExpr(env, bin.right, BOOL_T);
    }
    return BOOL_T;
  }

  // Nullish coalescing ??
  if (op === SyntaxKind.QuestionQuestionToken) {
    const lt = checkExpr(env, bin.left, undefined);
    const rhsWant =
      lt.k === "option"
        ? lt.inner
        : lt.k === "null" || lt.k === "undefined" || lt.k === "error" || lt.k === "never"
          ? want
          : lt;
    const rt = checkExpr(env, bin.right, rhsWant);
    if (lt.k === "option" && rt.k !== "error") {
      if (rt.k === "option") {
        checkAssignCompat(env, rt.inner, lt.inner, bin.right, "'??' fallback");
        return optionT(lt.inner, rt.nullish);
      }
      if (rt.k === "null" || rt.k === "undefined") {
        return optionT(lt.inner, rt.k);
      }
      checkAssignCompat(env, rt, lt.inner, bin.right, "'??' fallback");
      return lt.inner;
    }
    if (lt.k === "null" || lt.k === "undefined" || lt.k === "error") {
      return rt.k !== "error" ? rt : lt;
    }
    return lt;
  }

  // Assignments (=, +=, -=, *=, /=, %=, bitwise=, &&=, ||=, ??=)
  if (
    op === SyntaxKind.EqualsToken ||
    op === SyntaxKind.PlusEqualsToken ||
    op === SyntaxKind.MinusEqualsToken ||
    op === SyntaxKind.AsteriskEqualsToken ||
    op === SyntaxKind.AsteriskAsteriskEqualsToken ||
    op === SyntaxKind.SlashEqualsToken ||
    op === SyntaxKind.PercentEqualsToken ||
    op === SyntaxKind.AmpersandEqualsToken ||
    op === SyntaxKind.BarEqualsToken ||
    op === SyntaxKind.CaretEqualsToken ||
    op === SyntaxKind.LessThanLessThanEqualsToken ||
    op === SyntaxKind.GreaterThanGreaterThanEqualsToken ||
    op === SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken ||
    op === SyntaxKind.AmpersandAmpersandEqualsToken ||
    op === SyntaxKind.BarBarEqualsToken ||
    op === SyntaxKind.QuestionQuestionEqualsToken
  ) {
    const lhsInner = unwrapParens(bin.left);
    if (
      lhsInner.kind === SyntaxKind.ObjectLiteralExpression ||
      lhsInner.kind === SyntaxKind.ArrayLiteralExpression
    ) {
      env.ctx.emitStrict("E4002", errSite(env, bin.left), "Destructuring assignment is not supported in strict/rt");
      return ERR_T;
    }
    if (op === SyntaxKind.AsteriskAsteriskEqualsToken) {
      env.ctx.emitStrict("E4001", errSite(env, bin), "Exponentiation '**=' is non-deterministic and not allowed in strict/rt");
      return ERR_T;
    }
    const lhsIdentName = lhsInner.kind === SyntaxKind.Identifier ? (lhsInner as ts.Identifier).text : undefined;
    const clearLhsNarrowing = (): void => {
      if (lhsIdentName !== undefined) clearNarrowing(env, lhsIdentName);
    };
    const decl = lhsIdentName !== undefined ? lookupVar(env, lhsIdentName) : undefined;
    const lt = decl ? decl.type : checkExpr(env, bin.left, undefined);
    if (decl) {
      env.exprTypes.set(bin.left, lt);
      if (lhsInner !== bin.left) env.exprTypes.set(lhsInner, lt);
    }
    if (op === SyntaxKind.EqualsToken) {
      // Evaluate RHS while pre-assignment narrowing of `lhs` is still active (e.g. `cur = p.nextHandle(cur)`),
      // while typing the assignment target against the un-narrowed declared slot type.
      const rt = checkExpr(env, bin.right, lt.k !== "error" ? lt : undefined);
      clearLhsNarrowing();
      checkAssignCompat(env, rt, lt, bin.right, "assignment");
      return lt;
    }
    clearLhsNarrowing();
    if (op === SyntaxKind.AmpersandAmpersandEqualsToken || op === SyntaxKind.BarBarEqualsToken) {
      checkExpr(env, bin.right, BOOL_T);
      return BOOL_T;
    }
    if (op === SyntaxKind.QuestionQuestionEqualsToken) {
      const inner = lt.k === "option" ? lt.inner : lt;
      const rt = checkExpr(env, bin.right, inner.k !== "error" ? inner : undefined);
      if (lt.k === "option") {
        checkAssignCompat(env, rt, lt, bin.right, "'??='");
        if (rt.k === "error") return lt;
        if (rt.k === "option") return optionT(lt.inner, rt.nullish);
        if (rt.k === "null" || rt.k === "undefined") return optionT(lt.inner, rt.k);
        return lt.inner;
      }
      return lt;
    }
    const rt = checkExpr(env, bin.right, lt.k !== "error" ? lt : undefined);
    if (op === SyntaxKind.SlashEqualsToken) {
      if (lt.k === "num" && isIntNum(lt.name) && (rt.k === "error" || (rt.k === "num" && rt.name === lt.name))) {
        env.ctx.emitStrict("E2007", errSite(env, bin), "Integer '/=' is forbidden in strict/rt; use 'divTrunc'");
        return lt;
      }
    }
    return checkNumericBinaryPair(env, bin, op, lt, rt);
  }

  // Exponentiation **
  if (op === SyntaxKind.AsteriskAsteriskToken) {
    env.ctx.emitStrict("E4001", errSite(env, bin), "Exponentiation '**' is non-deterministic and not allowed in strict/rt");
    return ERR_T;
  }

  // Comparisons (<, <=, >, >=) and strict equality (===, !==)
  const isRel =
    op === SyntaxKind.LessThanToken ||
    op === SyntaxKind.LessThanEqualsToken ||
    op === SyntaxKind.GreaterThanToken ||
    op === SyntaxKind.GreaterThanEqualsToken;
  const isEq =
    op === SyntaxKind.EqualsEqualsEqualsToken ||
    op === SyntaxKind.ExclamationEqualsEqualsToken;
  if (isRel || isEq) {
    const lLit = isSimpleLiteralExpr(bin.left);
    const rLit = isSimpleLiteralExpr(bin.right);
    const numHint = (t: StrictType): StrictType | undefined =>
      t.k === "num" ? t : isEq && t.k === "option" && t.inner.k === "num" ? t.inner : undefined;
    let lt: StrictType;
    let rt: StrictType;
    if (lLit && !rLit) {
      rt = checkExpr(env, bin.right, undefined);
      lt = checkExpr(env, bin.left, numHint(rt));
    } else {
      lt = checkExpr(env, bin.left, undefined);
      rt = checkExpr(env, bin.right, numHint(lt));
    }
    if (lt.k === "error" || rt.k === "error") return BOOL_T;
    if (isRel) {
      if (lt.k === "never" && (rt.k === "never" || isNumType(rt))) return lt;
      if (rt.k === "never" && isNumType(lt)) return rt;
      if (!isNumType(lt) || !isNumType(rt)) {
        if (!env.isTemplate || (lt.k !== "tparam" && rt.k !== "tparam")) {
          env.ctx.emitStrict(
            "E2003",
            errSite(env, bin),
            `Relational operator requires matching numeric operands (got '${formatStrictType(lt)}' and '${formatStrictType(rt)}')`,
          );
        }
      } else if (lt.name !== rt.name) {
        env.ctx.emitStrict(
          "E2003",
          errSite(env, bin),
          `Mixed numeric types in comparison: '${lt.name}' and '${rt.name}'`,
          { left: lt.name, right: rt.name },
        );
      }
    } else {
      checkStrictEqualityTypes(env, bin, op, lt, rt);
    }
    return BOOL_T;
  }

  // Arithmetic (+, -, *, /, %) and bitwise (&, |, ^, <<, >>, >>>)
  if (
    op === SyntaxKind.PlusToken ||
    op === SyntaxKind.MinusToken ||
    op === SyntaxKind.AsteriskToken ||
    op === SyntaxKind.SlashToken ||
    op === SyntaxKind.PercentToken ||
    op === SyntaxKind.AmpersandToken ||
    op === SyntaxKind.BarToken ||
    op === SyntaxKind.CaretToken ||
    op === SyntaxKind.LessThanLessThanToken ||
    op === SyntaxKind.GreaterThanGreaterThanToken ||
    op === SyntaxKind.GreaterThanGreaterThanGreaterThanToken
  ) {
    const lLit = isSimpleLiteralExpr(bin.left);
    const rLit = isSimpleLiteralExpr(bin.right);
    const numWant =
      want?.k === "num" ? want : want?.k === "option" && want.inner.k === "num" ? want.inner : undefined;
    let lt: StrictType;
    let rt: StrictType;
    if (lLit && !rLit) {
      rt = checkExpr(env, bin.right, numWant);
      lt = checkExpr(env, bin.left, rt.k === "num" ? rt : numWant);
    } else {
      lt = checkExpr(env, bin.left, numWant);
      rt = checkExpr(env, bin.right, lt.k === "num" ? lt : numWant);
    }
    return checkNumericBinaryPair(env, bin, op, lt, rt);
  }

  // Comma operator or unsupported binary ops (in, instanceof)
  env.ctx.emitStrict("E4002", errSite(env, bin), "Unsupported binary operator in strict/rt");
  return ERR_T;
}

function checkObjectLiteral(
  env: BodyCheckEnv,
  ol: ts.ObjectLiteralExpression,
  want: StrictType | undefined,
  asOwnedStruct: boolean,
): StrictType {
  // Determine target record or CStruct fields if `want` provides contextual typing.
  let targetRec: Extract<StrictType, { readonly k: "record" }> | undefined;
  let targetCStruct: Extract<StrictType, { readonly k: "cstruct" }> | undefined;
  const wantInner = want?.k === "option" ? want.inner : want;
  if (wantInner?.k === "cstruct") {
    targetCStruct = wantInner;
    if (asOwnedStruct) {
      env.ctx.emitStrict(
        "E4007",
        errSite(env, ol),
        `'OwnedStruct.create' cannot construct CStruct '${wantInner.name}'`,
      );
      return ERR_T;
    }
    env.ctx.noteUnsafeOp(errSite(env, ol));
    if (!env.unsafe) {
      env.ctx.emitStrict(
        "E4008",
        errSite(env, ol),
        `Constructing CStruct '${wantInner.name}' requires '"use unsafe"'`,
      );
    }
  } else if (wantInner?.k === "record") {
    targetRec = wantInner;
  } else if (wantInner?.k === "taggedUnion") {
    // Match by `kind` string literal property in the object literal.
    for (const p of ol.properties) {
      if (p.kind === SyntaxKind.PropertyAssignment) {
        const pa = p as ts.PropertyAssignment;
        if (getStaticPropName(pa.name) === "kind") {
          const initInner = unwrapParens(pa.initializer);
          if (initInner.kind === SyntaxKind.StringLiteral) {
            const v = wantInner.variants.find((vr) => vr.tag === (initInner as ts.StringLiteral).text);
            if (v) targetRec = recordT(v.fields, false) as Extract<StrictType, { readonly k: "record" }>;
          }
        }
      }
    }
  }
  const targetFields = targetCStruct?.fields ?? targetRec?.fields;

  if (ol.properties.length === 0) {
    env.ctx.emitStrict("E4002", errSite(env, ol), "Empty object literal '{}' is not allowed in strict/rt");
    return ERR_T;
  }

  const fields: StrictField[] = [];
  const seenNames = new Set<string>();
  const validateFieldValue = (
    name: string,
    valTy: StrictType,
    targetField: StrictField | undefined,
    reportAt: Node,
  ): void => {
    seenNames.add(name);
    if (asOwnedStruct && RESERVED_OWNED_STRUCT_PROPS.has(name)) {
      env.ctx.emitStrict(
        "E4002",
        errSite(env, reportAt),
        `OwnedStruct field name '${name}' is reserved for native handle prototype methods`,
      );
      return;
    }
    if (targetCStruct && !targetField) {
      env.ctx.emitStrict(
        "E4007",
        errSite(env, reportAt),
        `CStruct '${targetCStruct.name}' has no field '${name}'`,
      );
      return;
    }
    if (targetField) {
      checkAssignCompat(env, valTy, targetField.type, reportAt, `field '${name}'`);
    } else if (!asOwnedStruct && valTy.k !== "error" && !isCopyStrictType(valTy)) {
      env.ctx.emitStrict(
        "E4002",
        errSite(env, reportAt),
        `Plain record field '${name}' must be Copy (got '${formatStrictType(valTy)}'); use OwnedStruct.create(...) for owned structs`,
      );
    } else if (asOwnedStruct && valTy.k !== "error" && !isValidOwnedStructFieldType(valTy)) {
      env.ctx.emitStrict(
        "E4002",
        errSite(env, reportAt),
        `OwnedStruct field '${name}' has invalid type '${formatStrictType(valTy)}'`,
      );
    }
  };

  for (const prop of ol.properties) {
    if (prop.kind === SyntaxKind.PropertyAssignment) {
      const pa = prop as ts.PropertyAssignment;
      const name = getStaticPropName(pa.name);
      if (!name) {
        env.ctx.emitStrict("E4002", errSite(env, pa), "Computed property names are not allowed in strict/rt object literals");
        return ERR_T;
      }
      const targetField = targetFields?.find((f) => f.name === name);
      const valTy = checkExpr(env, pa.initializer, targetField?.type);
      validateFieldValue(name, valTy, targetField, pa.initializer);
      fields.push({
        name,
        type: targetField?.type ?? valTy,
        readonly: targetField ? targetField.readonly : !asOwnedStruct,
      });
    } else if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
      const sp = prop as ts.ShorthandPropertyAssignment;
      if (sp.name.kind !== SyntaxKind.Identifier) {
        env.ctx.emitStrict("E4002", errSite(env, sp), "Invalid shorthand property in strict/rt object literal");
        return ERR_T;
      }
      const name = (sp.name as ts.Identifier).text;
      const targetField = targetFields?.find((f) => f.name === name);
      const valTy = checkExpr(env, sp.name, targetField?.type);
      validateFieldValue(name, valTy, targetField, sp);
      fields.push({
        name,
        type: targetField?.type ?? valTy,
        readonly: targetField ? targetField.readonly : !asOwnedStruct,
      });
    } else {
      env.ctx.emitStrict(
        "E4002",
        errSite(env, prop),
        "Object spreads, methods, and accessors are not supported in strict/rt object literals",
      );
      return ERR_T;
    }
  }
  if (targetCStruct) {
    for (const f of targetCStruct.fields) {
      if (!seenNames.has(f.name)) {
        env.ctx.emitStrict(
          "E4007",
          errSite(env, ol),
          `CStruct '${targetCStruct.name}' literal is missing required field '${f.name}'`,
        );
      }
    }
    return targetCStruct;
  }
  return recordT(fields, asOwnedStruct);
}

function checkIdentifierExpr(env: BodyCheckEnv, id: ts.Identifier): StrictType {
  if (id.text === "undefined") return UNDEF_T;
  const local = lookupVar(env, id.text);
  if (local) return local.narrowed ?? local.type;
  const sym = env.ctx.resolveSymbol(id);
  if (!sym) return ERR_T;
  if (
    BANNED_AMBIENT_GLOBALS.has(id.text) &&
    env.ctx.ta.isAmbientGlobalSymbol(sym, getSourceFileOf(id) ?? env.ctx.sf)
  ) {
    return ERR_T; // Overlay already emits E5001.
  }
  if (env.ctx.hasRtCapabilityType(id, env.layer)) return ERR_T; // Overlay already emits E4006.
  const coreName = env.ctx.resolveCoreName(id);
  if (coreName) {
    if (coreName === "createHostAlloc") return ERR_T;
    env.ctx.emitStrict("E4003", errSite(env, id), `'${coreName}' cannot be used as a first-class value in strict/rt`);
    return ERR_T;
  }
  const cdecl = env.ctx.resolveCDecl(id);
  if (cdecl?.k === "cconst") {
    env.ctx.noteUnsafeOp(errSite(env, id));
    if (!env.unsafe) {
      env.ctx.emitStrict(
        "E4008",
        errSite(env, id),
        `Reading C constant '${cdecl.name}' requires '"use unsafe"'`,
      );
    }
    if (env.inContractDepth > 0) {
      env.ctx.emitStrict("E6002", errSite(env, id), `Contract cannot refer to C constant '${cdecl.name}'`);
    }
    env.cConstReads.set(id, cdecl);
    return cdecl.type;
  }
  if (cdecl?.k === "cfn") {
    env.ctx.emitStrict(
      "E4003",
      errSite(env, id),
      `C function '${cdecl.name}' can only be called directly or via 'cCallRt'`,
    );
    return ERR_T;
  }
  const vd = sym.declarations
    .map((d) => d.resolve())
    .find((d): d is ts.VariableDeclaration => d?.kind === SyntaxKind.VariableDeclaration);
  if (vd) {
    const vdl = vd.parent;
    if (
      vdl?.kind === SyntaxKind.VariableDeclarationList &&
      (vdl.flags & NodeFlags.Const) !== 0 &&
      vdl.parent?.parent?.kind === SyntaxKind.SourceFile
    ) {
      return resolveModuleConstType(env.ctx, vd, env.layer, errSite(env, id));
    }
  }
  const fnD = sym.declarations
    .map((d) => d.resolve())
    .find((d) => d?.kind === SyntaxKind.FunctionDeclaration);
  if (fnD) {
    env.ctx.emitStrict("E4003", errSite(env, id), `Function '${id.text}' cannot be used as a first-class value in strict/rt`);
    return ERR_T;
  }
  env.ctx.emitStrict("E4002", errSite(env, id), `Non-Native binding '${id.text}' cannot be referenced in strict/rt`);
  return ERR_T;
}

function checkPrefixUnaryExpr(
  env: BodyCheckEnv,
  un: ts.PrefixUnaryExpression,
  want: StrictType | undefined,
): StrictType {
  if (un.operator === SyntaxKind.MinusToken) {
    const lit = isSimpleLiteralExpr(un);
    if (lit) return checkNumericLit(env, un, lit.raw, true, lit.isBigInt, want);
    const ot = checkExpr(env, un.operand, want);
    if (ot.k === "never") return ot;
    if (ot.k === "num" && isUnsignedIntNum(ot.name)) {
      env.ctx.emitStrict("E2003", errSite(env, un), `Unary '-' cannot be applied to unsigned integer type '${ot.name}'`);
      return ERR_T;
    }
    if (ot.k !== "error" && !isNumType(ot) && !(env.isTemplate && ot.k === "tparam")) {
      env.ctx.emitStrict("E2003", errSite(env, un), `Unary '-' requires a numeric operand (got '${formatStrictType(ot)}')`);
      return ERR_T;
    }
    return ot;
  }
  if (un.operator === SyntaxKind.PlusToken) {
    const lit = isSimpleLiteralExpr(un);
    if (lit) return checkNumericLit(env, un, lit.raw, false, lit.isBigInt, want);
    const ot = checkExpr(env, un.operand, want);
    if (ot.k === "never") return ot;
    if (ot.k === "num" && isBigIntNum(ot.name)) {
      env.ctx.emitStrict("E2003", errSite(env, un), `Unary '+' is not allowed on '${ot.name}'`);
      return ERR_T;
    }
    if (ot.k !== "error" && !isNumType(ot) && !(env.isTemplate && ot.k === "tparam")) {
      env.ctx.emitStrict("E2003", errSite(env, un), `Unary '+' requires a numeric operand (got '${formatStrictType(ot)}')`);
      return ERR_T;
    }
    return ot;
  }
  if (un.operator === SyntaxKind.ExclamationToken) {
    checkExpr(env, un.operand, BOOL_T);
    return BOOL_T;
  }
  if (un.operator === SyntaxKind.TildeToken) {
    const ot = checkExpr(env, un.operand, want);
    if (ot.k === "num" && isFloatNum(ot.name)) {
      env.ctx.emitStrict("E2003", errSite(env, un), `Bitwise '~' is not allowed on float type '${ot.name}'`);
      return ERR_T;
    }
    return ot;
  }
  if (un.operator === SyntaxKind.PlusPlusToken || un.operator === SyntaxKind.MinusMinusToken) {
    const opInner = unwrapParens(un.operand);
    if (opInner.kind === SyntaxKind.Identifier) clearNarrowing(env, (opInner as ts.Identifier).text);
    const ot = checkExpr(env, un.operand, undefined);
    if (ot.k !== "error" && !isNumType(ot) && !(env.isTemplate && ot.k === "tparam")) {
      env.ctx.emitStrict("E2003", errSite(env, un), "'++'/'--' requires a numeric operand");
      return ERR_T;
    }
    return ot;
  }
  return ERR_T;
}

function checkConditionalExpr(
  env: BodyCheckEnv,
  ce: ts.ConditionalExpression,
  want: StrictType | undefined,
): StrictType {
  checkExpr(env, ce.condition, BOOL_T);
  const narr = extractNarrowing(env, ce.condition);
  const tLit = isSimpleLiteralExpr(ce.whenTrue);
  const fLit = isSimpleLiteralExpr(ce.whenFalse);
  const evalBranch = (
    branch: Node,
    branchWant: StrictType | undefined,
    branchNarr?: ReadonlyMap<string, StrictType>,
  ): { readonly ty: StrictType; readonly mutated: Set<string> } => {
    pushScope(env);
    if (branchNarr && branchNarr.size > 0) applyNarrowings(env, branchNarr);
    const ty = checkExpr(env, branch, branchWant);
    const mutated = popScope(env);
    return { ty, mutated };
  };
  let tRes: { readonly ty: StrictType; readonly mutated: Set<string> };
  let fRes: { readonly ty: StrictType; readonly mutated: Set<string> };
  if (tLit && !fLit) {
    fRes = evalBranch(ce.whenFalse, want, narr?.elseNarrow);
    tRes = evalBranch(
      ce.whenTrue,
      want ?? (fRes.ty.k !== "error" ? fRes.ty : undefined),
      narr?.thenNarrow,
    );
  } else {
    tRes = evalBranch(ce.whenTrue, want, narr?.thenNarrow);
    fRes = evalBranch(
      ce.whenFalse,
      want ?? (tRes.ty.k !== "error" ? tRes.ty : undefined),
      narr?.elseNarrow,
    );
  }
  for (const v of tRes.mutated) clearNarrowing(env, v);
  for (const v of fRes.mutated) clearNarrowing(env, v);
  const tt = tRes.ty;
  const ft = fRes.ty;
  if (tt.k === "error" || ft.k === "error") return tt.k !== "error" ? tt : ft;
  if (tt.k === "never") return ft;
  if (ft.k === "never") return tt;
  const checkCondResult = (res: StrictType): StrictType => {
    if (isBorrowStrictType(res) || res.k === "resource") {
      env.ctx.emitStrict(
        "E3004",
        errSite(env, ce),
        "Conditional expression cannot produce a borrowed 'Ref'/'Mut' or 'Resource' value",
        { kind: "borrow-escape" },
      );
    }
    return res;
  };
  if (sameStrictType(tt, ft)) return checkCondResult(tt);
  if (want && isAssignableStrictType(tt, want) && isAssignableStrictType(ft, want)) return checkCondResult(want);
  const joined = joinStrictTypes(tt, ft);
  if (joined) return checkCondResult(joined);
  if (
    (tt.k === "null" && (ft.k === "undefined" || (ft.k === "option" && ft.nullish === "undefined"))) ||
    (ft.k === "null" && (tt.k === "undefined" || (tt.k === "option" && tt.nullish === "undefined"))) ||
    (tt.k === "undefined" && ft.k === "option" && ft.nullish === "null") ||
    (ft.k === "undefined" && tt.k === "option" && tt.nullish === "null") ||
    (tt.k === "option" && ft.k === "option" && tt.nullish !== ft.nullish)
  ) {
    env.ctx.emitStrict("E4002", errSite(env, ce), "Cannot mix 'null' and 'undefined' in the same strict/rt union");
    return ERR_T;
  }
  const formCondOption = (inner: StrictType, nullish: "null" | "undefined"): StrictType => {
    if (!isValidOptionInner(inner)) {
      env.ctx.emitStrict(
        "E4002",
        errSite(env, ce),
        `Cannot form option type '${formatStrictType(inner)} | ${nullish}' in strict/rt`,
      );
      return ERR_T;
    }
    return optionT(inner, nullish);
  };
  if (tt.k === "null" && ft.k !== "option") return formCondOption(ft, "null");
  if (ft.k === "null" && tt.k !== "option") return formCondOption(tt, "null");
  if (tt.k === "undefined" && ft.k !== "option") return formCondOption(ft, "undefined");
  if (ft.k === "undefined" && tt.k !== "option") return formCondOption(tt, "undefined");
  if (isNumericMismatch(tt, ft)) {
    env.ctx.emitStrict(
      "E2003",
      errSite(env, ce),
      `Conditional branches have mismatched numeric types '${formatStrictType(tt)}' and '${formatStrictType(ft)}'`,
    );
    return ERR_T;
  }
  if (env.isTemplate && (containsTParam(tt) || containsTParam(ft))) {
    return tt;
  }
  env.ctx.emitStrict(
    "E4002",
    errSite(env, ce),
    `Conditional branches have incompatible types '${formatStrictType(tt)}' and '${formatStrictType(ft)}' in strict/rt; add an explicit type annotation`,
  );
  return ERR_T;
}

function checkPropertyAccessExpr(env: BodyCheckEnv, pa: ts.PropertyAccessExpression): StrictType {
  if (pa.questionDotToken) {
    env.ctx.emitStrict("E4002", errSite(env, pa), "Optional chaining '?.' is not supported in strict/rt");
    return ERR_T;
  }
  const base = unwrapParens(pa.expression);
  const prop = pa.name.text;
  if (env.ctx.isAmbientDefaultLibId(base, "Math")) {
    if (BANNED_AMBIENT_MEMBERS.get("Math")?.has(prop)) return ERR_T;
    if (ALLOWED_MATH_CONSTS.has(prop)) return F64_T;
    env.ctx.emitStrict("E4001", errSite(env, pa), `'Math.${prop}' is not allowed in strict/rt`);
    return ERR_T;
  }
  if (env.ctx.isAmbientDefaultLibId(base, "Number")) {
    if (ALLOWED_NUMBER_CONSTS.has(prop)) return F64_T;
    env.ctx.emitStrict("E4001", errSite(env, pa), `'Number.${prop}' is not allowed in strict/rt`);
    return ERR_T;
  }
  const baseTy = checkExpr(env, base, undefined);
  const u = unwrapBorrow(baseTy);
  if (u.k === "error") return ERR_T;
  if (prop === "dispose") {
    env.ctx.emitStrict("E4001", errSite(env, pa), "'.dispose' is managed-only and not allowed in strict/rt");
    return ERR_T;
  }
  if (u.k === "vec") {
    if (prop === "length" || prop === "capacity") return USIZE_T;
  }
  if (u.k === "slice" || u.k === "arenaBuf") {
    if (prop === "length") return USIZE_T;
  }
  if (u.k === "pool") {
    if (prop === "length" || prop === "capacity") return USIZE_T;
  }
  if (u.k === "arena") {
    if (prop === "capacity" || prop === "used" || prop === "remaining") return USIZE_T;
  }
  if (u.k === "ringTx" || u.k === "ringRx") {
    if (prop === "capacity") return USIZE_T;
  }
  if (u.k === "cstruct") {
    env.ctx.noteUnsafeOp(errSite(env, pa));
    if (!env.unsafe) {
      env.ctx.emitStrict(
        "E4008",
        errSite(env, pa),
        `Accessing field '.${prop}' on CStruct '${u.name}' requires '"use unsafe"'`,
      );
    }
  }
  const f = getFieldOfStrictType(u, prop);
  if (f) {
    if (hasRawPtrStrictType(f.type)) {
      env.ctx.noteUnsafeOp(errSite(env, pa));
      if (!env.unsafe) {
        env.ctx.emitStrict(
          "E4008",
          errSite(env, pa),
          `Accessing raw C pointer/struct field '.${prop}' requires '"use unsafe"'`,
        );
      }
    }
    return f.type;
  }
  if (env.isTemplate && u.k === "tparam") return ERR_T;
  env.ctx.emitStrict(
    "E4002",
    errSite(env, pa),
    `Property '.${prop}' is not accessible on '${formatStrictType(u)}' in strict/rt`,
  );
  return ERR_T;
}

const bodyExprOps: BodyExprOps = {
  checkExpr,
  checkObjectLiteral,
  checkBlockStmts,
};

function checkExpr(env: BodyCheckEnv, node: Node, want: StrictType | undefined): StrictType {
  const ty = checkExprInner(env, node, want);
  env.exprTypes.set(node, ty);
  return ty;
}

function checkExprInner(env: BodyCheckEnv, node: Node, want: StrictType | undefined): StrictType {
  switch (node.kind) {
    case SyntaxKind.ParenthesizedExpression:
      return checkExpr(env, (node as ts.ParenthesizedExpression).expression, want);
    case SyntaxKind.NumericLiteral:
      return checkNumericLit(env, node, (node as ts.NumericLiteral).text, false, false, want);
    case SyntaxKind.BigIntLiteral:
      return checkNumericLit(env, node, (node as ts.BigIntLiteral).text, false, true, want);
    case SyntaxKind.TrueKeyword:
    case SyntaxKind.FalseKeyword:
      return BOOL_T;
    case SyntaxKind.NullKeyword:
      return NULL_T;
    case SyntaxKind.StringLiteral:
    case SyntaxKind.NoSubstitutionTemplateLiteral:
      return strLitT((node as ts.StringLiteral).text);
    case SyntaxKind.Identifier:
      return checkIdentifierExpr(env, node as ts.Identifier);
    case SyntaxKind.VoidExpression:
      checkExpr(env, (node as ts.VoidExpression).expression, undefined);
      return VOID_T;
    case SyntaxKind.PrefixUnaryExpression:
      return checkPrefixUnaryExpr(env, node as ts.PrefixUnaryExpression, want);
    case SyntaxKind.PostfixUnaryExpression: {
      const un = node as ts.PostfixUnaryExpression;
      const opInner = unwrapParens(un.operand);
      if (opInner.kind === SyntaxKind.Identifier) clearNarrowing(env, (opInner as ts.Identifier).text);
      const ot = checkExpr(env, un.operand, undefined);
      if (ot.k !== "error" && !isNumType(ot) && !(env.isTemplate && ot.k === "tparam")) {
        env.ctx.emitStrict("E2003", errSite(env, un), "'++'/'--' requires a numeric operand");
        return ERR_T;
      }
      return ot;
    }
    case SyntaxKind.BinaryExpression:
      return checkBinaryOp(env, node as ts.BinaryExpression, want);
    case SyntaxKind.ConditionalExpression:
      return checkConditionalExpr(env, node as ts.ConditionalExpression, want);
    case SyntaxKind.PropertyAccessExpression:
      return checkPropertyAccessExpr(env, node as ts.PropertyAccessExpression);
    case SyntaxKind.ElementAccessExpression: {
      const ea = node as ts.ElementAccessExpression;
      if (isSymbolDisposeExpr(ea.argumentExpression)) {
        env.ctx.emitStrict(
          "E4001",
          errSite(env, ea),
          "'[Symbol.dispose]' is only allowed at the managed boundary; strict/rt uses automatic flat Drop",
        );
        return ERR_T;
      }
      env.ctx.emitStrict(
        "E4002",
        errSite(env, ea),
        "Bracket indexing '[i]' is not allowed in strict/rt; use '.get(i)' / '.set(i, v)'",
      );
      return ERR_T;
    }
    case SyntaxKind.CallExpression:
      return checkCall(env, node as ts.CallExpression, want, bodyExprOps);
    case SyntaxKind.ObjectLiteralExpression:
      return checkObjectLiteral(env, node as ts.ObjectLiteralExpression, want, false);
    case SyntaxKind.AsExpression:
    case SyntaxKind.TypeAssertionExpression:
    case SyntaxKind.NonNullExpression:
      return ERR_T; // Overlay already emits E1005 / E1006.
    case SyntaxKind.SatisfiesExpression: {
      const sat = node as ts.SatisfiesExpression;
      const target = resolveLocalType(env, sat.type);
      const et = checkExpr(env, sat.expression, target);
      checkAssignCompat(env, et, target, sat.expression, "'satisfies'");
      return et;
    }
    case SyntaxKind.ArrowFunction:
    case SyntaxKind.FunctionExpression:
      return env.ctx.emitStrictUnlessRtCap(
        node,
        env.layer,
        "E4003",
        errSite(env, node),
        "Closures and function expressions are not supported in strict/rt",
      );
    case SyntaxKind.ArrayLiteralExpression:
      env.ctx.emitStrict("E4002", errSite(env, node), "Array literals are managed-only and not allowed in strict/rt; use Vec");
      return ERR_T;
    case SyntaxKind.NewExpression:
    case SyntaxKind.ClassExpression:
    case SyntaxKind.AwaitExpression:
    case SyntaxKind.YieldExpression:
    case SyntaxKind.TemplateExpression:
    case SyntaxKind.TaggedTemplateExpression:
    case SyntaxKind.RegularExpressionLiteral:
    case SyntaxKind.TypeOfExpression:
    case SyntaxKind.DeleteExpression:
    case SyntaxKind.ThisKeyword:
    case SyntaxKind.SuperKeyword:
      return env.ctx.emitStrictUnlessRtCap(
        node,
        env.layer,
        "E4002",
        errSite(env, node),
        "Managed-only expression is not allowed in strict/rt",
      );
    default:
      env.ctx.emitStrict("E4002", errSite(env, node), "Unsupported expression syntax in strict/rt");
      return ERR_T;
  }
}

function checkVarDeclList(env: BodyCheckEnv, vdl: ts.VariableDeclarationList): void {
  const isAwaitUsing = (vdl.flags & NodeFlags.AwaitUsing) === NodeFlags.AwaitUsing;
  const isUsing = (vdl.flags & NodeFlags.Using) !== 0 && !isAwaitUsing;
  if (isAwaitUsing) {
    env.ctx.emitStrict(
      "E4002",
      errSite(env, vdl),
      "'await using' is not allowed in strict/rt",
    );
    return;
  }
  const isConst = isUsing || (vdl.flags & NodeFlags.Const) !== 0;
  for (const decl of vdl.declarations) {
    if (decl.name.kind === SyntaxKind.ObjectBindingPattern) {
      if (isUsing) {
        env.ctx.emitStrict("E4002", errSite(env, decl.name), "'using' cannot use destructuring in strict/rt");
        continue;
      }
      const obp = decl.name as ts.ObjectBindingPattern;
      const explicitTy = decl.type ? resolveLocalType(env, decl.type) : undefined;
      if (!decl.initializer) {
        env.ctx.emitStrict(
          "E4002",
          errSite(env, decl),
          "Destructuring declaration requires an initializer in strict/rt",
        );
        continue;
      }
      const actualInit = checkExpr(env, decl.initializer, explicitTy);
      let initTy: StrictType;
      if (explicitTy) {
        checkAssignCompat(env, actualInit, explicitTy, decl.initializer, "destructuring initializer");
        initTy = explicitTy;
      } else {
        initTy = actualInit;
      }
      const uInit = unwrapBorrow(initTy);
      if (uInit.k === "error") continue;
      if (uInit.k !== "record" || !uInit.ownedStruct) {
        env.ctx.emitStrict(
          "E4002",
          errSite(env, obp),
          `Destructuring in strict/rt is only supported on OwnedStruct (got '${formatStrictType(initTy)}')`,
        );
        continue;
      }
      const isBorrowedInit = initTy.k === "ref" || initTy.k === "mut";
      const bindings: CheckedDestructBinding[] = [];
      const extractedOwned = new Set<string>();
      const boundFields = new Set<string>();
      let hasInvalid = false;
      for (const el of obp.elements) {
        if (el.dotDotDotToken) {
          env.ctx.emitStrict(
            "E3003",
            errSite(env, el),
            "Rest pattern ('...') is not allowed in strict/rt destructuring",
          );
          hasInvalid = true;
          continue;
        }
        if (el.initializer) {
          env.ctx.emitStrict("E4002", errSite(env, el), "Default values are not allowed in strict/rt destructuring");
          hasInvalid = true;
          continue;
        }
        if (!el.name || el.name.kind !== SyntaxKind.Identifier) {
          env.ctx.emitStrict(
            "E3003",
            errSite(env, el.name ?? el),
            "Nested destructuring is not allowed in strict/rt; use flat '{ a, b } = ...'",
          );
          hasInvalid = true;
          continue;
        }
        const localName = (el.name as ts.Identifier).text;
        const fieldName = el.propertyName ? getStaticPropName(el.propertyName) : localName;
        if (fieldName === undefined) {
          env.ctx.emitStrict(
            "E4002",
            errSite(env, el),
            "Computed property destructuring is not supported in strict/rt",
          );
          hasInvalid = true;
          continue;
        }
        const field = uInit.fields.find((f) => f.name === fieldName);
        if (!field) {
          env.ctx.emitStrict(
            "E4002",
            errSite(env, el),
            `Property '${fieldName}' does not exist on '${formatStrictType(uInit)}'`,
          );
          hasInvalid = true;
          continue;
        }
        const fOwned = isOwnedStrictType(field.type);
        if (fOwned) {
          if (isBorrowedInit) {
            env.ctx.emitStrict(
              "E3004",
              errSite(env, el),
              `Cannot move owned field '${fieldName}' out of a '${initTy.k === "ref" ? "Ref" : "Mut"}' borrow`,
              { field: fieldName, kind: "move-out-of-borrow" },
            );
            hasInvalid = true;
            continue;
          }
          if (extractedOwned.has(fieldName)) {
            env.ctx.emitStrict(
              "E3003",
              errSite(env, el),
              `Duplicate extraction of owned field '${fieldName}' in destructuring`,
              { field: fieldName },
            );
            hasInvalid = true;
            continue;
          }
          extractedOwned.add(fieldName);
          if (env.layer === "rt") {
            env.ctx.emitStrict(
              "E4004",
              errSite(env, el),
              `Owned local '${localName}' of type '${formatStrictType(field.type)}' requires Drop and is forbidden in 'use rt'`,
            );
          }
        }
        if (hasRawPtrStrictType(field.type)) {
          env.ctx.noteUnsafeOp(errSite(env, el));
          if (!env.unsafe) {
            env.ctx.emitStrict(
              "E4008",
              errSite(env, el),
              `Destructured field '${fieldName}' of raw C pointer/struct type requires '"use unsafe"'`,
            );
          }
        }
        boundFields.add(fieldName);
        bindings.push({ fieldName, localName, type: field.type, element: el });
        declareVar(env, localName, field.type, isConst);
      }
      if (!hasInvalid && extractedOwned.size > 0) {
        const missing = uInit.fields.filter((f) => !boundFields.has(f.name));
        if (missing.length > 0) {
          env.ctx.emitStrict(
            "E3003",
            errSite(env, obp),
            `Destructuring OwnedStruct must consume all fields together (missing: ${missing.map((m) => `'${m.name}'`).join(", ")})`,
            { missing: missing.map((m) => m.name) },
          );
        }
      }
      env.varTypes.set(decl, initTy);
      env.destructDecls.set(decl, {
        initType: initTy,
        consumesOwned: extractedOwned.size > 0,
        bindings,
      });
      continue;
    }
    if (decl.name.kind !== SyntaxKind.Identifier) {
      env.ctx.emitStrict("E4002", errSite(env, decl.name), "Destructuring declarations are not supported in strict/rt");
      continue;
    }
    const name = (decl.name as ts.Identifier).text;
    const explicitTy = decl.type
      ? resolveLocalType(env, decl.type, { allowResource: isUsing })
      : undefined;
    if (isUsing && decl.initializer) {
      env.usingInitNodes.add(decl.initializer);
      env.usingInitNodes.add(unwrapParens(decl.initializer));
    }
    let finalTy: StrictType;
    if (decl.initializer) {
      const initTy = checkExpr(env, decl.initializer, explicitTy);
      if (explicitTy) {
        checkAssignCompat(env, initTy, explicitTy, decl.initializer, `initializer of '${name}'`);
        finalTy = explicitTy;
      } else {
        finalTy = initTy;
      }
    } else {
      finalTy = explicitTy ?? ERR_T;
    }
    if (isUsing) {
      if (finalTy.k !== "resource" && finalTy.k !== "error") {
        env.ctx.emitStrict(
          "E4002",
          errSite(env, decl),
          `'using' in strict/rt requires a 'Resource.own(...)' or 'Resource.ownWith(...)' initializer (got '${formatStrictType(finalTy)}'); plain owned containers use automatic flat Drop`,
        );
      } else if (finalTy.k === "resource" && env.layer === "rt" && isOwnedStrictType(finalTy.inner)) {
        env.ctx.emitStrict(
          "E4004",
          errSite(env, decl),
          `Owned Resource payload '${formatStrictType(finalTy.inner)}' is forbidden in 'use rt'`,
        );
      }
    } else if (env.layer === "rt" && isOwnedStrictType(finalTy)) {
      env.ctx.emitStrict(
        "E4004",
        errSite(env, decl),
        `Owned local '${name}' of type '${formatStrictType(finalTy)}' requires Drop and is forbidden in 'use rt'`,
      );
    }
    if (hasRawPtrStrictType(finalTy) && !(isUsing && !decl.type)) {
      env.ctx.noteUnsafeOp(errSite(env, decl.type ?? decl));
      if (!env.unsafe) {
        env.ctx.emitStrict(
          "E4008",
          errSite(env, decl.type ?? decl),
          `Local '${name}' of raw C pointer/struct type '${formatStrictType(finalTy)}' requires '"use unsafe"'`,
        );
      }
    }
    env.varTypes.set(decl, finalTy);
    declareVar(env, name, finalTy, isConst);
  }
}

function checkIfStmt(env: BodyCheckEnv, ifs: ts.IfStatement): void {
  checkExpr(env, ifs.expression, BOOL_T);
  const narr = extractNarrowing(env, ifs.expression);
  pushScope(env);
  if (narr && narr.thenNarrow.size > 0) applyNarrowings(env, narr.thenNarrow);
  checkStmt(env, ifs.thenStatement, false);
  const thenMutated = popScope(env);
  const thenTerminates = stmtAlwaysTerminates(env, ifs.thenStatement);

  let elseMutated = new Set<string>();
  let elseTerminates = false;
  if (ifs.elseStatement) {
    pushScope(env);
    if (narr && narr.elseNarrow.size > 0) applyNarrowings(env, narr.elseNarrow);
    checkStmt(env, ifs.elseStatement, false);
    elseMutated = popScope(env);
    elseTerminates = stmtAlwaysTerminates(env, ifs.elseStatement);
  }

  if (!thenTerminates) {
    for (const v of thenMutated) clearNarrowing(env, v);
  }
  if (!elseTerminates) {
    for (const v of elseMutated) clearNarrowing(env, v);
  }

  if (narr) {
    if (thenTerminates && !elseTerminates) {
      for (const [k, v] of narr.elseNarrow) {
        if (!elseMutated.has(k)) setNarrowing(env, k, v);
      }
    } else if (ifs.elseStatement && elseTerminates && !thenTerminates) {
      for (const [k, v] of narr.thenNarrow) {
        if (!thenMutated.has(k)) setNarrowing(env, k, v);
      }
    }
  }
}

function checkSwitchStmt(env: BodyCheckEnv, sw: ts.SwitchStatement): void {
  const discExpr = unwrapParens(sw.expression);
  const discTy = checkExpr(env, discExpr, undefined);
  const discBase = discTy.k === "option" ? discTy.inner : discTy;
  let discValid = true;
  if (
    discTy.k !== "error" &&
    discTy.k !== "never" &&
    !(env.isTemplate && containsTParam(discTy)) &&
    !isDirectSwitchType(discTy)
  ) {
    discValid = false;
    env.ctx.emitStrict(
      "E4002",
      errSite(env, discExpr),
      `Switch discriminant of type '${formatStrictType(discTy)}' is not supported in strict/rt; only integer, boolean, and string literal types are allowed`,
    );
  }
  const caseWant = discBase.k === "num" ? discBase : undefined;
  // Check if switching on `x.kind` for tagged union / Result narrowing.
  let kindVarName: string | undefined;
  let kindBaseType: StrictType | undefined;
  if (
    discExpr.kind === SyntaxKind.PropertyAccessExpression &&
    (discExpr as ts.PropertyAccessExpression).name.text === "kind"
  ) {
    const base = unwrapParens((discExpr as ts.PropertyAccessExpression).expression);
    if (base.kind === SyntaxKind.Identifier) {
      const name = (base as ts.Identifier).text;
      const v = lookupVar(env, name);
      const cur = v?.narrowed ?? v?.type;
      if (cur && (unwrapBorrow(cur).k === "result" || unwrapBorrow(cur).k === "taggedUnion")) {
        kindVarName = name;
        kindBaseType = cur;
      }
    }
  }
  const matchedTags = new Set<string>();
  let pendingTags: string[] = [];
  let pendingGroupValid = true;
  let prevCanFallthrough = false;
  let fallthroughMutated = new Set<string>();
  const switchMutated = new Set<string>();
  const breakTarget: JumpTarget = { minScopeIdx: env.scopes.length, mutated: new Set() };
  env.breakTargets.push(breakTarget);
  const clauses = sw.caseBlock.clauses;
  try {
    for (let ci = 0; ci < clauses.length; ci++) {
      const clause = clauses[ci]!;
      const isLastClause = ci === clauses.length - 1;
      if (clause.kind === SyntaxKind.CaseClause) {
        const cc = clause as ts.CaseClause;
        const ct = checkExpr(env, cc.expression, caseWant);
        if (discValid) {
          checkStrictEqualityTypes(env, cc.expression, SyntaxKind.EqualsEqualsEqualsToken, discTy, ct);
          if (
            ct.k !== "error" &&
            !(env.isTemplate && containsTParam(ct)) &&
            evalSwitchCaseConst(env.ctx, cc.expression, caseWant, env.layer) === undefined
          ) {
            env.ctx.emitStrict(
              "E4002",
              errSite(env, cc.expression),
              "Non-constant 'switch' case expressions are not allowed in strict/rt; use 'if' / 'else if' chains",
            );
            pendingGroupValid = false;
          }
        }
        const caseExprMutated = new Set<string>();
        collectAssignedIdentNames(cc.expression, caseExprMutated);
        for (const v of caseExprMutated) switchMutated.add(v);
        if (kindVarName) {
          if (ct.k === "strLit") {
            if (!pendingTags.includes(ct.value)) pendingTags.push(ct.value);
          } else {
            pendingGroupValid = false;
          }
        }
        if (cc.statements.length === 0) continue; // grouped empty case labels
        pushScope(env);
        for (const v of fallthroughMutated) clearNarrowing(env, v);
        const canNarrowClause = !prevCanFallthrough && pendingGroupValid && pendingTags.length > 0;
        if (kindVarName && kindBaseType && canNarrowClause) {
          if (pendingTags.length === 1) {
            const split = narrowTaggedByKind(kindBaseType, pendingTags[0]!);
            if (split) setNarrowing(env, kindVarName, split.matched);
          } else {
            const u = unwrapBorrow(kindBaseType);
            if (u.k === "taggedUnion") {
              const matched = u.variants.filter((v) => pendingTags.includes(v.tag));
              if (matched.length === 1) setNarrowing(env, kindVarName, recordT(matched[0]!.fields, false));
              else if (matched.length > 1) setNarrowing(env, kindVarName, taggedUnionT(matched));
            }
          }
        }
        const clauseTags = pendingTags;
        pendingTags = [];
        pendingGroupValid = true;
        checkBlockStmts(env, cc.statements, false);
        const clauseMutated = popScope(env);
        for (const v of clauseMutated) switchMutated.add(v);
        const terminates = cc.statements.some((s) => stmtAlwaysTerminates(env, s));
        if (!terminates && !isLastClause) {
          env.ctx.emitStrict(
            "E4002",
            errSite(env, cc),
            "Implicit fallthrough from a non-empty 'switch' case is not allowed in strict/rt; end the clause with 'break', 'return', or 'continue'",
          );
        }
        if (terminates) {
          prevCanFallthrough = false;
          fallthroughMutated = new Set<string>();
          if (canNarrowClause) {
            for (const tag of clauseTags) matchedTags.add(tag);
          }
        } else {
          prevCanFallthrough = true;
          for (const v of clauseMutated) fallthroughMutated.add(v);
        }
      } else {
        const dc = clause as ts.DefaultClause;
        pendingTags = [];
        pendingGroupValid = true;
        pushScope(env);
        for (const v of fallthroughMutated) clearNarrowing(env, v);
        if (kindVarName && kindBaseType && !prevCanFallthrough && matchedTags.size > 0) {
          let rem = kindBaseType;
          for (const t of matchedTags) {
            const split = narrowTaggedByKind(rem, t);
            if (split) rem = split.rest;
          }
          setNarrowing(env, kindVarName, rem);
        }
        checkBlockStmts(env, dc.statements, false);
        const clauseMutated = popScope(env);
        for (const v of clauseMutated) switchMutated.add(v);
        const defTerminates = dc.statements.some((s) => stmtAlwaysTerminates(env, s));
        if (!defTerminates && !isLastClause) {
          env.ctx.emitStrict(
            "E4002",
            errSite(env, dc),
            "Implicit fallthrough from 'default' into a subsequent 'case' is not allowed in strict/rt; end 'default' with 'break', 'return', or 'continue' or place it last",
          );
        }
        if (defTerminates) {
          prevCanFallthrough = false;
          fallthroughMutated = new Set<string>();
        } else {
          prevCanFallthrough = true;
          for (const v of clauseMutated) fallthroughMutated.add(v);
        }
      }
    }
  } finally {
    env.breakTargets.pop();
  }
  for (const v of breakTarget.mutated) switchMutated.add(v);
  for (const v of switchMutated) clearNarrowing(env, v);
}

function leadingInvariantCount(env: BodyCheckEnv, stmt: ts.Statement): number {
  if (stmt.kind !== SyntaxKind.Block) return 0;
  const stmts = (stmt as ts.Block).statements;
  let count = 0;
  while (count < stmts.length) {
    const s = stmts[count]!;
    if (s.kind !== SyntaxKind.ExpressionStatement) break;
    const expr = unwrapParens((s as ts.ExpressionStatement).expression);
    if (expr.kind !== SyntaxKind.CallExpression) break;
    const call = expr as ts.CallExpression;
    if (call.questionDotToken) break;
    const callee = unwrapParens(call.expression);
    if (
      (callee.kind !== SyntaxKind.Identifier && callee.kind !== SyntaxKind.PropertyAccessExpression) ||
      env.ctx.resolveCoreName(callee) !== "invariant"
    ) {
      break;
    }
    count++;
  }
  return count;
}

function checkLoopBodyAfterInvariants(env: BodyCheckEnv, stmt: ts.Statement, invCount: number): void {
  if (invCount > 0 && stmt.kind === SyntaxKind.Block) {
    pushScope(env);
    checkBlockStmts(env, (stmt as ts.Block).statements.slice(invCount), false);
    const mutated = popScope(env);
    for (const v of mutated) clearNarrowing(env, v);
    return;
  }
  checkStmt(env, stmt, false);
}

function checkStmt(env: BodyCheckEnv, stmt: ts.Statement, isLeadingPrologue: boolean): void {
  switch (stmt.kind) {
    case SyntaxKind.EmptyStatement:
      return;
    case SyntaxKind.Block: {
      pushScope(env);
      checkBlockStmts(env, (stmt as ts.Block).statements, false);
      const mutated = popScope(env);
      for (const v of mutated) clearNarrowing(env, v);
      return;
    }
    case SyntaxKind.VariableStatement:
      checkVarDeclList(env, (stmt as ts.VariableStatement).declarationList);
      return;
    case SyntaxKind.ExpressionStatement: {
      const expr = (stmt as ts.ExpressionStatement).expression;
      if (isLeadingPrologue && expr.kind === SyntaxKind.StringLiteral) return;
      checkExpr(env, expr, undefined);
      return;
    }
    case SyntaxKind.IfStatement:
      checkIfStmt(env, stmt as ts.IfStatement);
      return;
    case SyntaxKind.WhileStatement: {
      const ws = stmt as ts.WhileStatement;
      const loopMutated = new Set<string>();
      collectAssignedIdentNames(ws.statement, loopMutated);
      collectAssignedIdentNames(ws.expression, loopMutated);
      for (const v of loopMutated) clearNarrowing(env, v);
      const invCount = leadingInvariantCount(env, ws.statement);
      if (invCount > 0) {
        const invStmts = (ws.statement as ts.Block).statements.slice(0, invCount);
        for (const is of invStmts) checkStmt(env, is, false);
      }
      checkExpr(env, ws.expression, BOOL_T);
      const narr = extractNarrowing(env, ws.expression);
      pushScope(env);
      if (narr && narr.thenNarrow.size > 0) applyNarrowings(env, narr.thenNarrow);
      env.breakTargets.push(undefined);
      env.continueTargets.push(undefined);
      try {
        checkLoopBodyAfterInvariants(env, ws.statement, invCount);
      } finally {
        env.breakTargets.pop();
        env.continueTargets.pop();
      }
      const mutated = popScope(env);
      for (const v of mutated) clearNarrowing(env, v);
      return;
    }
    case SyntaxKind.DoStatement: {
      const ds = stmt as ts.DoStatement;
      const loopMutated = new Set<string>();
      collectAssignedIdentNames(ds.statement, loopMutated);
      collectAssignedIdentNames(ds.expression, loopMutated);
      for (const v of loopMutated) clearNarrowing(env, v);
      pushScope(env);
      env.breakTargets.push(undefined);
      env.continueTargets.push(undefined);
      try {
        checkStmt(env, ds.statement, false);
      } finally {
        env.breakTargets.pop();
        env.continueTargets.pop();
      }
      const mutated = popScope(env);
      for (const v of mutated) clearNarrowing(env, v);
      checkExpr(env, ds.expression, BOOL_T);
      return;
    }
    case SyntaxKind.ForStatement: {
      const fs = stmt as ts.ForStatement;
      pushScope(env);
      if (fs.initializer) {
        if (fs.initializer.kind === SyntaxKind.VariableDeclarationList) {
          checkVarDeclList(env, fs.initializer as ts.VariableDeclarationList);
        } else {
          checkExpr(env, fs.initializer, undefined);
        }
      }
      const loopMutated = new Set<string>();
      collectAssignedIdentNames(fs.statement, loopMutated);
      if (fs.condition) collectAssignedIdentNames(fs.condition, loopMutated);
      if (fs.incrementor) collectAssignedIdentNames(fs.incrementor, loopMutated);
      for (const v of loopMutated) clearNarrowing(env, v);
      const invCount = leadingInvariantCount(env, fs.statement);
      if (invCount > 0) {
        const invStmts = (fs.statement as ts.Block).statements.slice(0, invCount);
        for (const is of invStmts) checkStmt(env, is, false);
      }
      let condNarr: NarrowingSet | undefined;
      if (fs.condition) {
        checkExpr(env, fs.condition, BOOL_T);
        condNarr = extractNarrowing(env, fs.condition);
      }
      pushScope(env);
      if (condNarr && condNarr.thenNarrow.size > 0) applyNarrowings(env, condNarr.thenNarrow);
      const continueTarget: JumpTarget = { minScopeIdx: env.scopes.length - 1, mutated: new Set() };
      env.breakTargets.push(undefined);
      env.continueTargets.push(continueTarget);
      try {
        checkLoopBodyAfterInvariants(env, fs.statement, invCount);
      } finally {
        env.breakTargets.pop();
        env.continueTargets.pop();
      }
      const bodyMutated = popScope(env);
      for (const v of continueTarget.mutated) bodyMutated.add(v);
      for (const v of bodyMutated) clearNarrowing(env, v);
      if (fs.incrementor) {
        const incNarr = new Map<string, StrictType>();
        if (condNarr) {
          for (const [k, v] of condNarr.thenNarrow) {
            if (!bodyMutated.has(k)) incNarr.set(k, v);
          }
        }
        pushScope(env);
        if (incNarr.size > 0) applyNarrowings(env, incNarr);
        checkExpr(env, fs.incrementor, undefined);
        const incMutated = popScope(env);
        for (const v of incMutated) clearNarrowing(env, v);
      }
      const outerMutated = popScope(env);
      for (const v of outerMutated) clearNarrowing(env, v);
      return;
    }
    case SyntaxKind.SwitchStatement:
      checkSwitchStmt(env, stmt as ts.SwitchStatement);
      return;
    case SyntaxKind.BreakStatement:
    case SyntaxKind.ContinueStatement: {
      const bc = stmt as ts.BreakStatement | ts.ContinueStatement;
      if (bc.label) {
        env.ctx.emitStrict("E4002", errSite(env, bc), "Labeled break/continue is not supported in strict/rt");
      } else if (stmt.kind === SyntaxKind.BreakStatement) {
        recordJumpMutations(env, env.breakTargets[env.breakTargets.length - 1]);
      } else {
        recordJumpMutations(env, env.continueTargets[env.continueTargets.length - 1]);
      }
      return;
    }
    case SyntaxKind.ReturnStatement: {
      const rs = stmt as ts.ReturnStatement;
      const retInfo = currentRet(env);
      if (!rs.expression) {
        if (retInfo.explicit) {
          if (retInfo.type.k !== "void" && retInfo.type.k !== "error") {
            env.ctx.emitStrict("E2003", errSite(env, rs), `Missing return value for '${formatStrictType(retInfo.type)}'`);
          }
        } else if (env.retStack.length === 1) {
          recordInferredReturn(env, VOID_T, rs);
        }
        return;
      }
      const rt = checkExpr(env, rs.expression, retInfo.explicit ? retInfo.type : undefined);
      if (retInfo.explicit) {
        checkAssignCompat(env, rt, retInfo.type, rs.expression, "return value");
      } else if (env.retStack.length === 1) {
        recordInferredReturn(env, rt, rs.expression);
      }
      return;
    }
    case SyntaxKind.ThrowStatement:
    case SyntaxKind.TryStatement:
      return; // Overlay already emits E1007.
    case SyntaxKind.ForOfStatement:
    case SyntaxKind.ForInStatement:
      env.ctx.emitStrict(
        "E4002",
        errSite(env, stmt),
        "'for..of' / 'for..in' is not supported in strict/rt; use indexed 'for' loop",
      );
      return;
    case SyntaxKind.LabeledStatement:
      env.ctx.emitStrict("E4002", errSite(env, stmt), "Labeled statements are not supported in strict/rt");
      return;
    case SyntaxKind.FunctionDeclaration:
      env.ctx.emitStrictUnlessRtCap(
        stmt,
        env.layer,
        "E4003",
        errSite(env, stmt),
        "Nested function declarations are not supported in strict/rt",
      );
      return;
    case SyntaxKind.ClassDeclaration:
      env.ctx.emitStrictUnlessRtCap(
        stmt,
        env.layer,
        "E4002",
        errSite(env, stmt),
        "Class declarations are not allowed inside strict/rt functions",
      );
      return;
    default:
      env.ctx.emitStrict("E4002", errSite(env, stmt), "Unsupported statement syntax in strict/rt");
      return;
  }
}

function checkBlockStmts(
  env: BodyCheckEnv,
  stmts: readonly ts.Statement[],
  allowPrologue: boolean,
): void {
  let inPrologue = allowPrologue;
  for (const s of stmts) {
    if (
      inPrologue &&
      (s.kind !== SyntaxKind.ExpressionStatement ||
        (s as ts.ExpressionStatement).expression.kind !== SyntaxKind.StringLiteral)
    ) {
      inPrologue = false;
    }
    checkStmt(env, s, inPrologue);
  }
}

/** Core body checker (used for monomorphic fns, generic templates, and concrete monomorphizations). */
export function checkFnBody(
  ctx: StrictCheckContext,
  fnDecl: ts.FunctionDeclaration,
  sig: ParsedFnSig,
  substMap: ReadonlyMap<number, StrictType>,
  tpByName: ReadonlyMap<string, StrictType>,
  isMonomorphizing: boolean,
  monoCallSite?: Node,
): StrictType {
  if (!fnDecl.body) return substStrictType(sig.ret, substMap);
  const env = createBodyCheckEnv(ctx, fnDecl, sig, substMap, tpByName, isMonomorphizing, monoCallSite);
  checkBlockStmts(env, fnDecl.body.statements, true);
  const finalRet = sig.explicitRet ? env.expectedRet : env.inferredRet ?? VOID_T;
  const concreteParams = sig.params.map((p) => ({
    name: p.name,
    type: substStrictType(p.type, substMap),
    node: p.node,
  }));
  const key = env.isTemplate
    ? `template:${ctx.getMonoKey(fnDecl, [])}`
    : ctx.getMonoKey(fnDecl, env.typeArgs);
  const irName = env.isTemplate ? sig.name : ctx.getIrName(fnDecl, env.typeArgs);
  ctx.registerCheckedBody({
    key,
    irName,
    fnDecl,
    fnName: sig.name,
    layer: sig.layer,
    unsafe: env.unsafe,
    isTemplate: env.isTemplate,
    typeArgs: env.typeArgs,
    params: concreteParams,
    ret: finalRet,
    exprTypes: env.exprTypes,
    varTypes: env.varTypes,
    destructDecls: env.destructDecls,
    callTargets: env.callTargets,
    cFnCallTargets: env.cFnCallTargets,
    cConstReads: env.cConstReads,
    cfnTargets: env.cfnTargets,
    resourceInitCalls: env.resourceInitCalls,
    ptrSizeOfTargets: env.ptrSizeOfTargets,
    sliceGroups: new Map(),
    ...(monoCallSite ? { monoCallSite } : {}),
  });
  return finalRet;
}
