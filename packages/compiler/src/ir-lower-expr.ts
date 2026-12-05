// Typed-IR expression, binary/equality, module constant, property access, and object literal lowering.
import { unwrapParens } from "./ast-utils.ts";
import type { IrDropStmt, IrExpr, IrPos, IrRange, IrSlotId, IrStmt } from "./ir.ts";
import {
  isCheapPureExpr,
  isCheckedBinOp,
  isPlaceExpr,
  mapBinOp,
  mayMutateState,
  mayTrapOrMutate,
  type FnLowererHost,
} from "./ir-lower-types.ts";
import {
  ALLOWED_MATH_CONSTS,
  ALLOWED_NUMBER_CONSTS,
  MATH_CONST_VALUES,
  NUMBER_CONST_VALUES,
  getStaticPropName,
  isAmbientDefaultLibIdInHost,
  isSimpleLiteralExpr,
  parseLitValue,
  resolveCoreNameInHost,
  type ModuleConstValue,
} from "./strict-context.ts";
import { evaluateConstExprAst, type ConstExprEvalEnv } from "./strict-resolve.ts";
import {
  BOOL_T,
  F64_T,
  I64_MAX,
  UNDEF_T,
  USIZE_T,
  VOID_T,
  isAssignableStrictType,
  isOwnedStrictType,
  isResultBranchRecord,
  isSignedIntNum,
  numT,
  sameStrictType,
  strLitUnionT,
  unwrapBorrow,
  type StrictType,
} from "./strict-types.ts";
import { SyntaxKind, type Node, type ts } from "./ts-host.ts";

function lookupModuleConstDecl(h: FnLowererHost, id: ts.Identifier): ts.VariableDeclaration | undefined {
  const sym = h.host.getSymbolAtLocation(id);
  const resolved = sym ? h.host.resolveAliased(sym) : undefined;
  return resolved?.declarations
    .map((d) => d.resolve())
    .find((d): d is ts.VariableDeclaration => d?.kind === SyntaxKind.VariableDeclaration);
}

export function makeConstEvalEnv(h: FnLowererHost, seen = new Set<ts.VariableDeclaration>()): ConstExprEvalEnv {
  return {
    resolveCoreName: (n) => resolveCoreNameInHost(h.host, h.ta, n),
    isAmbientDefaultLibId: (n, expected) => isAmbientDefaultLibIdInHost(h.host, n, expected),
    resolveModuleConst: (id, targetTy) => {
      const vd = lookupModuleConstDecl(h, id);
      if (!vd || seen.has(vd)) return undefined;
      const ownTy = h.moduleConstTypes.get(vd) ?? targetTy;
      let val = h.moduleConstValues.get(vd);
      if (!val && vd.initializer) {
        seen.add(vd);
        try {
          val = evaluateConstExprAst(makeConstEvalEnv(h, seen), vd.initializer, ownTy);
        } finally {
          seen.delete(vd);
        }
      }
      return ownTy ? { ty: ownTy, val } : undefined;
    },
    allowUntypedBigInt: true,
  };
}

export function constValToIrExpr(h: FnLowererHost, v: ModuleConstValue, out: IrStmt[], usePos: IrPos): IrExpr {
  switch (v.k) {
    case "lit":
      return { k: "lit", ty: v.ty, value: v.value };
    case "cast": {
      const inner = constValToIrExpr(h, v.expr, out, usePos);
      const checked = v.saturating ? false : !(inner.ty.k === "num" && inner.ty.name === v.to);
      return {
        k: "cast",
        ty: v.ty,
        from: inner.ty,
        to: v.to,
        expr: inner,
        checked,
        ...(v.saturating ? { saturating: true } : {}),
        pos: usePos,
      };
    }
    case "rec":
      return {
        k: "recordLit",
        ty: v.ty,
        fields: v.fields.map((f) => {
          const rawField = constValToIrExpr(h, f.value, out, usePos);
          const fTy = v.ty.k === "record" ? v.ty.fields.find((tf) => tf.name === f.name)?.type : undefined;
          return { name: f.name, value: fTy ? h.coerceExpr(rawField, fTy, out) : rawField };
        }),
      };
  }
}

export function lowerModuleConst(
  h: FnLowererHost,
  id: ts.Identifier,
  ty: StrictType | undefined,
  out: IrStmt[],
  seen = new Set<ts.VariableDeclaration>(),
  usePos: IrPos = h.pos(id),
): IrExpr {
  const vd = lookupModuleConstDecl(h, id);
  if (!vd?.initializer || seen.has(vd)) {
    throw new Error(`ir-lower: unlowerable module constant '${id.text}' at ${h.sf.fileName}:${usePos.line}`);
  }
  const ownTy = h.moduleConstTypes.get(vd) ?? ty;
  let val = h.moduleConstValues.get(vd);
  if (!val) {
    seen.add(vd);
    try {
      val = evaluateConstExprAst(makeConstEvalEnv(h, seen), vd.initializer, ownTy);
    } finally {
      seen.delete(vd);
    }
  }
  if (!val) {
    throw new Error(`ir-lower: unsupported module constant initializer at ${h.sf.fileName}:${usePos.line}`);
  }
  const raw = constValToIrExpr(h, val, out, usePos);
  const ownCoerced = ownTy ? h.coerceExpr(raw, ownTy, out) : raw;
  return ty ? h.coerceExpr(ownCoerced, ty, out) : ownCoerced;
}

export function lowerIrExpr(
  h: FnLowererHost,
  node: Node,
  move: boolean,
  want: StrictType | undefined,
  out: IrStmt[],
  deferred: IrDropStmt[],
): IrExpr {
  const inner = unwrapParens(node);
  const ty = h.exprTy(inner);

  // Numeric & BigInt literals (including signed literals `-128`, `-9223372036854775808n`)
  const simpleLit = isSimpleLiteralExpr(inner);
  if (simpleLit) {
    const value = parseLitValue(simpleLit.raw, simpleLit.negated, simpleLit.isBigInt);
    const litTy =
      ty.k === "num"
        ? ty
        : want?.k === "num"
          ? want
          : want?.k === "option" && want.inner.k === "num"
            ? want.inner
            : simpleLit.isBigInt
              ? typeof value === "bigint" && value > I64_MAX
                ? numT("u64")
                : numT("i64")
              : F64_T;
    return { k: "lit", ty: litTy, value, range: h.range(inner) };
  }

  switch (inner.kind) {
    case SyntaxKind.TrueKeyword:
      return { k: "lit", ty: BOOL_T, value: true, range: h.range(inner) };
    case SyntaxKind.FalseKeyword:
      return { k: "lit", ty: BOOL_T, value: false, range: h.range(inner) };
    case SyntaxKind.StringLiteral:
    case SyntaxKind.NoSubstitutionTemplateLiteral:
      return { k: "lit", ty, value: (inner as ts.StringLiteral).text };

    case SyntaxKind.Identifier: {
      const id = inner as ts.Identifier;
      if (id.text === "undefined") return { k: "lit", ty: UNDEF_T, value: undefined };
      const cConst = h.body.cConstReads.get(inner) ?? h.body.cConstReads.get(node);
      if (cConst) {
        return { k: "cConst", ty: cConst.type, cName: cConst.name, pos: h.pos(id) };
      }
      const slot = h.lookupSlot(id.text);
      if (!slot) return lowerModuleConst(h, id, ty, out);

      // Check if variable was narrowed from `option(T)` to `undefined` or to `T`!
      const baseTy = unwrapBorrow(slot.ty);
      if (baseTy.k === "option") {
        if (ty.k === "undefined") {
          return { k: "lit", ty, value: undefined };
        }
        if (ty.k !== "option" && ty.k !== "error") {
          const shouldMove = move && isOwnedStrictType(slot.ty);
          if (shouldMove) h.liveOwned.delete(slot.id);
          return {
            k: "optionUnwrap",
            ty: baseTy.inner,
            target: shouldMove
              ? { k: "move", ty: slot.ty, slot: slot.id }
              : { k: "var", ty: slot.ty, slot: slot.id },
          };
        }
      }

      if (move && isOwnedStrictType(slot.ty)) {
        h.liveOwned.delete(slot.id);
        return { k: "move", ty: slot.ty, slot: slot.id };
      }
      return { k: "var", ty: slot.ty, slot: slot.id };
    }

    case SyntaxKind.PrefixUnaryExpression: {
      const un = inner as ts.PrefixUnaryExpression;
      if (un.operator === SyntaxKind.PlusPlusToken || un.operator === SyntaxKind.MinusMinusToken) {
        return h.lowerIncDec(
          un.operand,
          un.operator === SyntaxKind.PlusPlusToken ? "+" : "-",
          false,
          true,
          un,
          out,
          deferred,
        );
      }
      const op =
        un.operator === SyntaxKind.MinusToken
          ? "-"
          : un.operator === SyntaxKind.PlusToken
            ? "+"
            : un.operator === SyntaxKind.ExclamationToken
              ? "!"
              : "~";
      const operand = h.lowerExpr(un.operand, false, op === "!" ? BOOL_T : ty, out, deferred);
      const checked = op === "-" && ty.k === "num" && isSignedIntNum(ty.name);
      return { k: "un", ty, op, expr: operand, checked, pos: h.pos(un), range: h.range(un) };
    }

    case SyntaxKind.PostfixUnaryExpression: {
      const un = inner as ts.PostfixUnaryExpression;
      return h.lowerIncDec(
        un.operand,
        un.operator === SyntaxKind.PlusPlusToken ? "+" : "-",
        true,
        true,
        un,
        out,
        deferred,
      );
    }

    case SyntaxKind.BinaryExpression:
      return lowerBinaryExpr(h, inner as ts.BinaryExpression, move, want, out, deferred);

    case SyntaxKind.ConditionalExpression: {
      const ce = inner as ts.ConditionalExpression;
      const cond = h.lowerExpr(ce.condition, false, BOOL_T, out, deferred);
      const resTy =
        want && want.k !== "error" && (ty.k === "error" || isAssignableStrictType(ty, want)) ? want : ty;

      const preLive = new Set(h.liveOwned);
      const branchMove = move || isOwnedStrictType(resTy);
      const tOut: IrStmt[] = [];
      const tDef: IrDropStmt[] = [];
      const tExpr = h.coerceExpr(h.lowerExpr(ce.whenTrue, branchMove, resTy, tOut, tDef), resTy, tOut);
      const tLive = new Set(h.liveOwned);

      h.liveOwned = new Set(preLive);
      const fOut: IrStmt[] = [];
      const fDef: IrDropStmt[] = [];
      const fExpr = h.coerceExpr(h.lowerExpr(ce.whenFalse, branchMove, resTy, fOut, fDef), resTy, fOut);
      const fLive = new Set(h.liveOwned);

      const merged = new Set<IrSlotId>();
      for (const id of tLive) merged.add(id);
      for (const id of fLive) merged.add(id);
      h.liveOwned = merged;

      if (tOut.length === 0 && fOut.length === 0 && tDef.length === 0 && fDef.length === 0 && !isOwnedStrictType(resTy)) {
        return { k: "cond", ty: resTy, cond, then: tExpr, else: fExpr, range: h.range(ce) };
      }

      const tmp = h.allocSlot("__cond", resTy, false, false);
      out.push({ k: "let", slot: tmp.id, ty: resTy });
      const thenBranch: IrStmt[] = [...tOut, { k: "assign", slot: tmp.id, ty: resTy, value: tExpr }];
      h.flushDeferredDrops(tDef, thenBranch);
      const elseBranch: IrStmt[] = [...fOut, { k: "assign", slot: tmp.id, ty: resTy, value: fExpr }];
      h.flushDeferredDrops(fDef, elseBranch);
      out.push({
        k: "if",
        cond,
        then: thenBranch,
        else: elseBranch,
        range: { start: h.pos(ce), end: h.range(ce.condition).end },
      });
      if (move && isOwnedStrictType(resTy)) {
        h.liveOwned.delete(tmp.id);
        return { k: "move", ty: resTy, slot: tmp.id };
      }
      if (isOwnedStrictType(resTy)) {
        deferred.push({ k: "drop", slot: tmp.id, ty: resTy });
        h.liveOwned.delete(tmp.id);
      }
      return { k: "var", ty: resTy, slot: tmp.id };
    }

    case SyntaxKind.PropertyAccessExpression:
      return lowerPropAccess(h, inner as ts.PropertyAccessExpression, move, out, deferred);

    case SyntaxKind.ObjectLiteralExpression:
      return h.lowerObjectLiteral(inner as ts.ObjectLiteralExpression, ty, false, out, deferred);

    case SyntaxKind.CallExpression:
      return h.lowerCallExpr(inner as ts.CallExpression, want, out, deferred);

    case SyntaxKind.SatisfiesExpression:
      return h.lowerExpr((inner as ts.SatisfiesExpression).expression, move, want, out, deferred);

    case SyntaxKind.VoidExpression: {
      const lowered = h.lowerExpr((inner as ts.VoidExpression).expression, false, undefined, out, deferred);
      if (!isPlaceExpr(lowered) && isOwnedStrictType(lowered.ty)) {
        const tmp = h.allocSlot("__discard", lowered.ty, false, false);
        out.push({ k: "let", slot: tmp.id, ty: tmp.ty, init: lowered });
        out.push({ k: "drop", slot: tmp.id, ty: tmp.ty });
        h.liveOwned.delete(tmp.id);
      } else if (!isCheapPureExpr(lowered)) {
        out.push({ k: "expr", expr: lowered });
      }
      return { k: "lit", ty: VOID_T, value: undefined };
    }

    default:
      return { k: "lit", ty: VOID_T, value: undefined };
  }
}

function lowerBinaryExpr(
  h: FnLowererHost,
  bin: ts.BinaryExpression,
  move: boolean,
  want: StrictType | undefined,
  out: IrStmt[],
  deferred: IrDropStmt[],
): IrExpr {
  const op = bin.operatorToken.kind;
  if (op >= SyntaxKind.FirstAssignment && op <= SyntaxKind.LastAssignment) {
    return h.lowerAssignment(bin, move, out, deferred);
  }

  // Nullish coalescing `a ?? b`
  if (op === SyntaxKind.QuestionQuestionToken) {
    const ty = h.exprTy(bin);
    const resTy =
      want && want.k !== "error" && (ty.k === "error" || isAssignableStrictType(ty, want)) ? want : ty;
    const coalMove = move || isOwnedStrictType(resTy) || isOwnedStrictType(h.exprTy(bin.left));
    const lhsExpr = h.lowerExpr(bin.left, coalMove, undefined, out, deferred);
    if (lhsExpr.ty.k === "never") return lhsExpr;
    if (lhsExpr.ty.k === "undefined") {
      if (!isCheapPureExpr(lhsExpr)) out.push({ k: "expr", expr: lhsExpr });
      return h.coerceExpr(
        h.lowerExpr(bin.right, move || isOwnedStrictType(resTy), resTy, out, deferred),
        resTy,
        out,
      );
    }
    if (lhsExpr.ty.k !== "option") {
      return h.coerceExpr(lhsExpr, resTy, out);
    }
    const optSlot = h.allocSlot("__opt", lhsExpr.ty, false, false);
    out.push({ k: "let", slot: optSlot.id, ty: lhsExpr.ty, init: lhsExpr });

    const preLive = new Set(h.liveOwned);
    const rhsStmts: IrStmt[] = [];
    const rhsDef: IrDropStmt[] = [];
    const rhsExpr = h.coerceExpr(
      h.lowerExpr(bin.right, coalMove, resTy, rhsStmts, rhsDef),
      resTy,
      rhsStmts,
    );
    const afterRhs = new Set(h.liveOwned);
    const merged = new Set<IrSlotId>(preLive);
    for (const id of afterRhs) merged.add(id);
    h.liveOwned = merged;

    const resSlot = h.allocSlot("__coal", resTy, false, false);
    out.push({ k: "let", slot: resSlot.id, ty: resTy });

    const optOwned = isOwnedStrictType(lhsExpr.ty);
    const optRef: IrExpr = optOwned
      ? { k: "move", ty: lhsExpr.ty, slot: optSlot.id }
      : { k: "var", ty: lhsExpr.ty, slot: optSlot.id };
    const thenStmts: IrStmt[] = [];
    const someVal: IrExpr =
      resTy.k === "option"
        ? h.coerceExpr(optRef, resTy, thenStmts)
        : h.coerceExpr(
            { k: "optionUnwrap", ty: lhsExpr.ty.inner, target: optRef },
            resTy,
            thenStmts,
          );
    thenStmts.push({ k: "assign", slot: resSlot.id, ty: resTy, value: someVal });

    const elseStmts: IrStmt[] = [...rhsStmts, { k: "assign", slot: resSlot.id, ty: resTy, value: rhsExpr }];
    h.flushDeferredDrops(rhsDef, elseStmts);
    out.push({
      k: "if",
      cond: { k: "optionIsSome", ty: BOOL_T, target: { k: "var", ty: lhsExpr.ty, slot: optSlot.id } },
      then: thenStmts,
      else: elseStmts,
    });
    if (optOwned) h.liveOwned.delete(optSlot.id);

    if (move && isOwnedStrictType(resTy)) {
      h.liveOwned.delete(resSlot.id);
      return { k: "move", ty: resTy, slot: resSlot.id };
    }
    if (isOwnedStrictType(resTy)) {
      deferred.push({ k: "drop", slot: resSlot.id, ty: resTy });
      h.liveOwned.delete(resSlot.id);
    }
    return { k: "var", ty: resTy, slot: resSlot.id };
  }

  // Short-circuit `&&` / `||`
  if (op === SyntaxKind.AmpersandAmpersandToken || op === SyntaxKind.BarBarToken) {
    const irOp = op === SyntaxKind.AmpersandAmpersandToken ? "&&" : "||";
    const left = h.lowerExpr(bin.left, false, BOOL_T, out, deferred);
    const preLive = new Set(h.liveOwned);
    const rOut: IrStmt[] = [];
    const rDef: IrDropStmt[] = [];
    const right = h.lowerExpr(bin.right, false, BOOL_T, rOut, rDef);
    for (const id of preLive) h.liveOwned.add(id);

    if (rOut.length === 0 && rDef.length === 0) {
      return { k: "bin", ty: BOOL_T, op: irOp, left, right, checked: false, pos: h.pos(bin), range: h.range(bin) };
    }
    const tmp = h.allocSlot("__log", BOOL_T, false, false);
    out.push({ k: "let", slot: tmp.id, ty: BOOL_T, init: left });
    const cur: IrExpr = { k: "var", ty: BOOL_T, slot: tmp.id };
    const thenBranch: IrStmt[] = [...rOut, { k: "assign", slot: tmp.id, ty: BOOL_T, value: right }];
    h.flushDeferredDrops(rDef, thenBranch);
    out.push({
      k: "if",
      cond: irOp === "&&" ? cur : { k: "un", ty: BOOL_T, op: "!", expr: cur, checked: false, pos: h.pos(bin) },
      then: thenBranch,
    });
    return cur;
  }

  // Strict equality: `opt === undefined`, `res.kind === "ok"/"err"`, option comparisons, and aligned scalar equality.
  if (op === SyntaxKind.EqualsEqualsEqualsToken || op === SyntaxKind.ExclamationEqualsEqualsToken) {
    const isEq = op === SyntaxKind.EqualsEqualsEqualsToken;
    const optCheck = tryLowerOptionUndefCmp(h, bin.left, bin.right, isEq, bin, out, deferred) ??
      tryLowerOptionUndefCmp(h, bin.right, bin.left, isEq, bin, out, deferred);
    if (optCheck) return optCheck;

    const resCheck = tryLowerResultKindCmp(h, bin.left, bin.right, isEq, bin, out, deferred) ??
      tryLowerResultKindCmp(h, bin.right, bin.left, isEq, bin, out, deferred);
    if (resCheck) return resCheck;

    let left = h.lowerExpr(bin.left, false, undefined, out, deferred);
    const rightWant =
      left.ty.k === "num"
        ? left.ty
        : left.ty.k === "option" && left.ty.inner.k === "num"
          ? left.ty.inner
          : undefined;
    const rOut: IrStmt[] = [];
    const right = h.lowerExpr(bin.right, false, rightWant, rOut, deferred);
    if (rOut.length > 0 || mayMutateState(right)) {
      left = h.snapshotCopy(left, out, "__lhs");
    }
    out.push(...rOut);
    return lowerEqualityExpr(h, left, right, isEq, h.pos(bin), out, h.range(bin));
  }

  const irOp = mapBinOp(op)!;
  const resTy = h.exprTy(bin);
  let left = h.lowerExpr(bin.left, false, undefined, out, deferred);
  const rOut: IrStmt[] = [];
  const right = h.lowerExpr(bin.right, false, left.ty, rOut, deferred);
  if (rOut.length > 0 || mayMutateState(right)) {
    left = h.snapshotCopy(left, out, "__lhs");
  }
  out.push(...rOut);
  return {
    k: "bin",
    ty: resTy,
    op: irOp,
    left,
    right,
    checked: isCheckedBinOp(irOp, left.ty),
    pos: h.pos(bin),
    range: h.range(bin),
  };
}

function lowerScalarEq(
  h: FnLowererHost,
  l: IrExpr,
  r: IrExpr,
  isEq: boolean,
  pos: IrPos,
  out: IrStmt[],
  range?: IrRange,
): IrExpr {
  let left = l;
  let right = r;
  const preserveSideEffects = (): void => {
    if (!isCheapPureExpr(left)) out.push({ k: "expr", expr: left });
    if (!isCheapPureExpr(right)) out.push({ k: "expr", expr: right });
  };
  if (left.ty.k === "strLit" && right.ty.k === "strLit") {
    preserveSideEffects();
    return { k: "lit", ty: BOOL_T, value: (left.ty.value === right.ty.value) === isEq };
  }
  if (left.ty.k === "strLitUnion" && right.ty.k === "strLit") {
    if (!left.ty.values.includes(right.ty.value)) {
      preserveSideEffects();
      return { k: "lit", ty: BOOL_T, value: !isEq };
    }
    right = h.coerceExpr(right, left.ty, out);
  } else if (left.ty.k === "strLit" && right.ty.k === "strLitUnion") {
    if (!right.ty.values.includes(left.ty.value)) {
      preserveSideEffects();
      return { k: "lit", ty: BOOL_T, value: !isEq };
    }
    left = h.coerceExpr(left, right.ty, out);
  } else if (left.ty.k === "strLitUnion" && right.ty.k === "strLitUnion" && !sameStrictType(left.ty, right.ty)) {
    const merged = strLitUnionT([...left.ty.values, ...right.ty.values]);
    left = h.coerceExpr(left, merged, out);
    right = h.coerceExpr(right, merged, out);
  }
  return {
    k: "bin",
    ty: BOOL_T,
    op: isEq ? "===" : "!==",
    left,
    right,
    checked: false,
    pos,
    ...(range ? { range } : {}),
  };
}

function lowerOptVsUndef(
  target: IrExpr,
  isEq: boolean,
  pos: IrPos,
): IrExpr {
  const isSome: IrExpr = { k: "optionIsSome", ty: BOOL_T, target };
  return isEq ? { k: "un", ty: BOOL_T, op: "!", expr: isSome, checked: false, pos } : isSome;
}

function lowerEqualityExpr(
  h: FnLowererHost,
  left: IrExpr,
  right: IrExpr,
  isEq: boolean,
  pos: IrPos,
  out: IrStmt[],
  range?: IrRange,
): IrExpr {
  const mkBin = (op: "===" | "!==" | "&&" | "||", l: IrExpr, r: IrExpr): IrExpr => ({
    k: "bin",
    ty: BOOL_T,
    op,
    left: l,
    right: r,
    checked: false,
    pos,
  });
  const mkNot = (e: IrExpr): IrExpr => ({ k: "un", ty: BOOL_T, op: "!", expr: e, checked: false, pos });

  if (left.ty.k === "undefined" && right.ty.k === "undefined") {
    if (!isCheapPureExpr(left)) out.push({ k: "expr", expr: left });
    if (!isCheapPureExpr(right)) out.push({ k: "expr", expr: right });
    return { k: "lit", ty: BOOL_T, value: isEq };
  }
  if ((left.ty.k === "option" && right.ty.k === "undefined") || (right.ty.k === "option" && left.ty.k === "undefined")) {
    const opt = left.ty.k === "option" ? left : right;
    const nul = left.ty.k === "option" ? right : left;
    if (!isCheapPureExpr(nul)) out.push({ k: "expr", expr: nul });
    return lowerOptVsUndef(opt, isEq, pos);
  }
  if (left.ty.k === "option" && right.ty.k === "option") {
    const lRef = h.materializeCopy(left, out, "__eq_l");
    const rRef = h.materializeCopy(right, out, "__eq_r");
    const lSome: IrExpr = { k: "optionIsSome", ty: BOOL_T, target: lRef };
    const rSome: IrExpr = { k: "optionIsSome", ty: BOOL_T, target: rRef };
    const valCmp = lowerScalarEq(
      h,
      { k: "optionUnwrap", ty: left.ty.inner, target: lRef },
      { k: "optionUnwrap", ty: right.ty.inner, target: rRef },
      isEq,
      pos,
      out,
    );
    const tagCond = mkBin(isEq ? "===" : "!==", lSome, rSome);
    const bodyCond = isEq ? mkBin("||", mkNot(lSome), valCmp) : mkBin("&&", lSome, valCmp);
    return mkBin(isEq ? "&&" : "||", tagCond, bodyCond);
  }
  if (left.ty.k === "option" || right.ty.k === "option") {
    const lRef = h.materializeCopy(left, out, "__eq_l");
    const rRef = h.materializeCopy(right, out, "__eq_r");
    const optRef = left.ty.k === "option" ? lRef : rRef;
    const valRef = left.ty.k === "option" ? rRef : lRef;
    const optInner = optRef.ty.k === "option" ? optRef.ty.inner : optRef.ty;
    const isSome: IrExpr = { k: "optionIsSome", ty: BOOL_T, target: optRef };
    const valCmp = lowerScalarEq(
      h,
      { k: "optionUnwrap", ty: optInner, target: optRef },
      valRef,
      isEq,
      pos,
      out,
    );
    return isEq ? mkBin("&&", isSome, valCmp) : mkBin("||", mkNot(isSome), valCmp);
  }
  return lowerScalarEq(h, left, right, isEq, pos, out, range);
}

function tryLowerOptionUndefCmp(
  h: FnLowererHost,
  optNode: Node,
  undefNode: Node,
  isEq: boolean,
  bin: ts.BinaryExpression,
  out: IrStmt[],
  deferred: IrDropStmt[],
): IrExpr | undefined {
  const un = unwrapParens(undefNode);
  if (un.kind !== SyntaxKind.Identifier || (un as ts.Identifier).text !== "undefined") return undefined;
  const optInner = unwrapParens(optNode);
  const slot =
    optInner.kind === SyntaxKind.Identifier ? h.lookupSlot((optInner as ts.Identifier).text) : undefined;
  const slotTy = slot ? unwrapBorrow(slot.ty) : undefined;
  const exprOptTy = unwrapBorrow(h.exprTy(optInner));
  const optTy =
    slotTy?.k === "option" ? slotTy : exprOptTy.k === "option" ? exprOptTy : undefined;
  if (!optTy || optTy.k !== "option") return undefined;
  const target: IrExpr =
    slot && slotTy?.k === "option"
      ? { k: "var", ty: slot.ty, slot: slot.id }
      : h.lowerReceiver(optInner, out, deferred);
  return lowerOptVsUndef(target, isEq, h.pos(bin));
}

function tryLowerResultKindCmp(
  h: FnLowererHost,
  kindNode: Node,
  litNode: Node,
  isEq: boolean,
  bin: ts.BinaryExpression,
  out: IrStmt[],
  deferred: IrDropStmt[],
): IrExpr | undefined {
  const kn = unwrapParens(kindNode);
  const ln = unwrapParens(litNode);
  if (kn.kind !== SyntaxKind.PropertyAccessExpression || (kn as ts.PropertyAccessExpression).name.text !== "kind") {
    return undefined;
  }
  if (ln.kind !== SyntaxKind.StringLiteral) return undefined;
  const tag = (ln as ts.StringLiteral).text;
  if (tag !== "ok" && tag !== "err") return undefined;
  const base = unwrapParens((kn as ts.PropertyAccessExpression).expression);
  const baseSlot =
    base.kind === SyntaxKind.Identifier ? h.lookupSlot((base as ts.Identifier).text) : undefined;
  const slotIsDirectResult = baseSlot !== undefined && unwrapBorrow(baseSlot.ty).k === "result";
  const exprIsResult = unwrapBorrow(h.exprTy(base)).k === "result";
  if (!slotIsDirectResult && !exprIsResult) return undefined;
  const target: IrExpr = slotIsDirectResult
    ? { k: "var", ty: baseSlot!.ty, slot: baseSlot!.id }
    : h.lowerReceiver(base, out, deferred);
  const isOk: IrExpr = { k: "resultIsOk", ty: BOOL_T, target };
  const wantOk = (tag === "ok") === isEq;
  return wantOk ? isOk : { k: "un", ty: BOOL_T, op: "!", expr: isOk, checked: false, pos: h.pos(bin) };
}

function lowerPropAccess(
  h: FnLowererHost,
  pa: ts.PropertyAccessExpression,
  move: boolean,
  out: IrStmt[],
  deferred: IrDropStmt[],
): IrExpr {
  const base = unwrapParens(pa.expression);
  const prop = pa.name.text;
  const ty = h.exprTy(pa);

  if (isAmbientDefaultLibIdInHost(h.host, base, "Math") && ALLOWED_MATH_CONSTS.has(prop)) {
    return { k: "lit", ty: F64_T, value: MATH_CONST_VALUES[prop]! };
  }
  if (isAmbientDefaultLibIdInHost(h.host, base, "Number") && ALLOWED_NUMBER_CONSTS.has(prop)) {
    return { k: "lit", ty: F64_T, value: NUMBER_CONST_VALUES[prop]! };
  }

  const baseSlot =
    base.kind === SyntaxKind.Identifier ? h.lookupSlot((base as ts.Identifier).text) : undefined;
  const baseExprTy = unwrapBorrow(h.exprTy(base));
  let baseUnderlying = unwrapBorrow(baseSlot ? baseSlot.ty : baseExprTy);
  if (
    baseUnderlying.k === "option" &&
    baseExprTy.k !== "option" &&
    baseExprTy.k !== "undefined" &&
    baseExprTy.k !== "error"
  ) {
    baseUnderlying = unwrapBorrow(baseUnderlying.inner);
  }

  if (baseUnderlying.k === "vec" && (prop === "length" || prop === "capacity")) {
    const target = h.lowerReceiver(base, out, deferred);
    return { k: "containerProp", ty: USIZE_T, target, prop };
  }
  if ((baseUnderlying.k === "slice" || baseUnderlying.k === "arenaBuf") && prop === "length") {
    const target = h.lowerReceiver(base, out, deferred);
    return { k: "containerProp", ty: USIZE_T, target, prop: "length" };
  }
  if (baseUnderlying.k === "pool" && (prop === "length" || prop === "capacity")) {
    const target = h.lowerReceiver(base, out, deferred);
    return { k: "containerProp", ty: USIZE_T, target, prop };
  }
  if (
    baseUnderlying.k === "arena" &&
    (prop === "capacity" || prop === "used" || prop === "remaining")
  ) {
    const target = h.lowerReceiver(base, out, deferred);
    return { k: "containerProp", ty: USIZE_T, target, prop };
  }
  if ((baseUnderlying.k === "ringTx" || baseUnderlying.k === "ringRx") && prop === "capacity") {
    const target = h.lowerReceiver(base, out, deferred);
    return { k: "containerProp", ty: USIZE_T, target, prop: "capacity" };
  }

  // Result payload/kind access
  if (baseUnderlying.k === "result") {
    if (prop === "kind") {
      const target = h.lowerReceiver(base, out, deferred);
      return { k: "taggedKind", ty, target };
    }
    if (prop === "value" || prop === "error") {
      const shouldMove = move && isOwnedStrictType(ty);
      const target = shouldMove
        ? h.lowerExpr(base, true, undefined, out, deferred)
        : h.lowerReceiver(base, out, deferred);
      return prop === "value"
        ? { k: "resultUnwrapOk", ty, target }
        : { k: "resultUnwrapErr", ty, target };
    }
  }

  // Tagged union discriminant or variant/shared field access
  if (baseUnderlying.k === "taggedUnion") {
    const target = h.lowerReceiver(base, out, deferred);
    if (prop === baseUnderlying.discriminant) return { k: "taggedKind", ty, target };
    const narrowed = baseExprTy;
    if (narrowed.k === "record") {
      const kindField = narrowed.fields.find((f) => f.name === baseUnderlying.discriminant);
      if (kindField?.type.k === "strLit") {
        return { k: "taggedFieldGet", ty, target, tag: kindField.type.value, field: prop };
      }
    }
    // Shared field access across multiple active variants: dispatch on taggedKind so every taggedFieldGet has a concrete tag.
    const activeVariants =
      narrowed.k === "taggedUnion"
        ? narrowed.variants
        : baseUnderlying.variants.filter((v) => v.fields.some((f) => f.name === prop));
    if (activeVariants.length === 1) {
      return { k: "taggedFieldGet", ty, target, tag: activeVariants[0]!.tag, field: prop };
    }
    if (activeVariants.length > 1) {
      const baseRef = h.materializeCopy(target, out, "__tu");
      const kindTy = strLitUnionT(baseUnderlying.variants.map((v) => v.tag));
      let acc: IrExpr = {
        k: "taggedFieldGet",
        ty,
        target: baseRef,
        tag: activeVariants[activeVariants.length - 1]!.tag,
        field: prop,
      };
      for (let i = activeVariants.length - 2; i >= 0; i--) {
        const tag = activeVariants[i]!.tag;
        acc = {
          k: "cond",
          ty,
          cond: {
            k: "bin",
            ty: BOOL_T,
            op: "===",
            left: { k: "taggedKind", ty: kindTy, target: baseRef },
            right: { k: "lit", ty: kindTy, value: tag },
            checked: false,
            pos: h.pos(pa),
          },
          then: { k: "taggedFieldGet", ty, target: baseRef, tag, field: prop },
          else: acc,
        };
      }
      return acc;
    }
    throw new Error(`ir-lower: taggedUnion field '.${prop}' has no matching variant`);
  }

  // Narrowed Result branch record (`const okRec = r; return okRec.value;`): move whole record when extracting owned payload.
  const resBranch = isResultBranchRecord(baseUnderlying);
  const shouldMoveBranch =
    move &&
    resBranch !== undefined &&
    isOwnedStrictType(ty) &&
    ((resBranch === "ok" && prop === "value") || (resBranch === "err" && prop === "error"));
  const target = shouldMoveBranch
    ? h.lowerExpr(base, true, undefined, out, deferred)
    : h.lowerReceiver(base, out, deferred);
  return { k: "fieldGet", ty, target, field: prop, pos: h.pos(pa) };
}

export function lowerIrObjectLiteral(
  h: FnLowererHost,
  ol: ts.ObjectLiteralExpression,
  ty: StrictType,
  asOwnedStruct: boolean,
  out: IrStmt[],
  deferred: IrDropStmt[],
): IrExpr {
  const recFields = ty.k === "record" || ty.k === "cstruct" ? ty.fields : undefined;
  const entries: { readonly name: string; readonly exprNode: Node; readonly fTy: StrictType | undefined }[] = [];
  for (const prop of ol.properties) {
    if (prop.kind === SyntaxKind.PropertyAssignment) {
      const pa = prop as ts.PropertyAssignment;
      const name = getStaticPropName(pa.name)!;
      entries.push({ name, exprNode: pa.initializer, fTy: recFields?.find((f) => f.name === name)?.type });
    } else if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
      const sp = prop as ts.ShorthandPropertyAssignment;
      const name = (sp.name as ts.Identifier).text;
      entries.push({ name, exprNode: sp.name, fTy: recFields?.find((f) => f.name === name)?.type });
    }
  }
  let isAlreadySorted = true;
  for (let i = 1; i < entries.length; i++) {
    if (entries[i - 1]!.name > entries[i]!.name) {
      isAlreadySorted = false;
      break;
    }
  }

  const fields: { name: string; value: IrExpr; materialized: boolean }[] = [];
  const ownedTemps: IrSlotId[] = [];
  const materializeField = (idx: number): void => {
    const f = fields[idx]!;
    if (f.materialized || f.value.k === "lit" || f.value.ty.k === "never") return;
    const tmp = h.allocSlot("__fld", f.value.ty, false, false);
    out.push({ k: "let", slot: tmp.id, ty: f.value.ty, init: f.value });
    if (isOwnedStrictType(f.value.ty)) {
      ownedTemps.push(tmp.id);
      fields[idx] = { name: f.name, value: { k: "move", ty: f.value.ty, slot: tmp.id }, materialized: true };
    } else {
      fields[idx] = { name: f.name, value: { k: "var", ty: f.value.ty, slot: tmp.id }, materialized: true };
    }
  };

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    const fOut: IrStmt[] = [];
    const val = h.coerceExpr(
      h.lowerExpr(e.exprNode, asOwnedStruct, e.fTy, fOut, deferred),
      e.fTy,
      fOut,
    );
    if (fOut.length > 0 || mayMutateState(val) || val.ty.k === "never") {
      for (let prev = 0; prev < fields.length; prev++) {
        materializeField(prev);
      }
    } else if (!isAlreadySorted && mayTrapOrMutate(val)) {
      // Materialize any earlier source field that will sort AFTER `e.name` and can also trap/allocate/call.
      for (let prev = 0; prev < fields.length; prev++) {
        if (fields[prev]!.name > e.name && mayTrapOrMutate(fields[prev]!.value)) {
          materializeField(prev);
        }
      }
    }
    out.push(...fOut);
    if (val.ty.k === "never") {
      for (const id of ownedTemps) h.liveOwned.delete(id);
      return val;
    }
    fields.push({ name: e.name, value: val, materialized: false });
  }
  for (const id of ownedTemps) h.liveOwned.delete(id);

  if (ty.k === "cstruct") {
    return {
      k: "cStructLit",
      ty,
      fields: fields.map((f) => {
        const cf = ty.fields.find((x) => x.name === f.name);
        return { name: f.name, fieldTy: cf?.type ?? f.value.ty, value: f.value };
      }),
    };
  }

  fields.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const finalFields = fields.map((f) => ({ name: f.name, value: f.value }));
  if (asOwnedStruct) {
    return { k: "ownedStructCreate", ty, fields: finalFields, pos: h.pos(ol) };
  }
  return { k: "recordLit", ty, fields: finalFields };
}
