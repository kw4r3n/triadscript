// Pure C11 expression, binary/cast/math/record/call/ptr codegen for emit-c-core.ts.
import {
  extractExactFloatLit,
  type IrBinOp,
  type IrExpr,
  type IrFn,
  type IrRange,
  type IrSlot,
  type IrSlotId,
} from "./ir.ts";
import {
  isFloatNum,
  isOwnedStrictType,
  isSignedIntNum,
  sliceT,
  unwrapBorrow,
  type NumType,
  type StrictType,
} from "./strict-types.ts";
import {
  CTypeRegistry,
  cFieldName,
  cFnName,
  cNumType,
  cStringLiteral,
  canonicalIntHelperName,
  emitCheckedCastCall,
  emitSaturatingCastCall,
} from "./emit-c-types.ts";
import {
  CONTAINER_CREATE_SPECS,
  CONTAINER_EXPR_SPECS,
  CONTAINER_PROP_FIELDS,
  EQ_STRUCT_FIELDS,
  INT_BINOP_SPECS,
  IR_ARITH_MUT,
  IR_CMP_MUT,
  IR_LOGIC_MUT,
  MATH_UNARY_C,
  arenaAllocElem,
  exprHasTagGuard,
  exprHasUnionRead,
  formatNumLit,
  isAllBitsZeroIrExpr,
  isVoidOrNever,
  type ContainerCreateNode,
  type ContainerCreateSpec,
  type ContainerExprNode,
  type ContainerOpSpec,
  type ContainerStmtNode,
  type UnwrapExpr,
} from "./emit-c-core-analysis.ts";

export interface FnExprEmitHost {
  readonly fn: IrFn;
  readonly fnByName: ReadonlyMap<string, IrFn>;
  readonly reg: CTypeRegistry;
  readonly slotMap: ReadonlyMap<IrSlotId, IrSlot>;
  readonly restrictSliceParams: ReadonlySet<IrSlotId>;
  readonly mutateEnabled: boolean;
  readonly inForStepDepth: number;
  suppressDirectLit: boolean;
  readonly activeTempCleanup: { readonly cVar: string; readonly ty: StrictType }[];
  canMutate(): boolean;
  addMutant(op: string, range: IrRange, isDeleteStmt?: boolean): number | undefined;
  emitExpr(e: IrExpr, out: string[], indent: string): string;
  emitExprSuppressingDirectLit(e: IrExpr, out: string[], indent: string): string;
  tmp(prefix?: string): string;
  emitTrapCheck(out: string[], indent: string): void;
  emitBranchOnFalse(okExpr: string, out: string[], indent: string): void;
  emitGotoCleanup(out: string[], indent: string): void;
  emitTrapIf(
    cond: string,
    code: number,
    line: number,
    col: number,
    msg: string,
    out: string[],
    indent: string,
  ): void;
  emitCondExpr(
    cond: IrExpr,
    suppressGuard: boolean,
    out: string[],
    indent: string,
    suppressDirect?: boolean,
  ): string;
  emitCondMutFlip(condC: string, mutId: number | undefined, out: string[], indent: string): string;
  emitLit(e: Extract<IrExpr, { readonly k: "lit" }>): string;
  emitPlaceField(target: IrExpr, member: string, out: string[], indent: string): string;
  emitUnwrapExpr(e: UnwrapExpr, out: string[], indent: string): string;
  emitTaggedWrap(
    ty: StrictType,
    inner: IrExpr,
    prefix: string,
    tagAssign: string,
    valField: string,
    out: string[],
    indent: string,
  ): string;
  emitLValueAddr(e: IrExpr, out: string[], indent: string): string;
  emitSliceArg(target: IrExpr, isVec: boolean, out: string[], indent: string): string;
  targetContainerPrefix(targetTy: StrictType): string;
  emitContainerOp<N extends ContainerExprNode | ContainerStmtNode>(
    node: N,
    spec: ContainerOpSpec<N>,
    retTy: StrictType | undefined,
    out: string[],
    indent: string,
  ): string;
}

export function emitContainerCreate(
  h: FnExprEmitHost,
  e: ContainerCreateNode,
  out: string[],
  indent: string,
): string {
  const spec = CONTAINER_CREATE_SPECS[e.k] as ContainerCreateSpec<ContainerCreateNode>;
  const argExpr = spec.arg(e);
  const arg = spec.suppressDirectLit
    ? h.emitExprSuppressingDirectLit(argExpr, out, indent)
    : h.emitExpr(argExpr, out, indent);
  if (argExpr.ty.k === "never") return h.reg.cZeroInit(e.ty);
  const t = h.tmp(spec.tmp);
  out.push(
    `${indent}${h.reg.cValType(e.ty)} ${t} = ${spec.fnName(e, h.reg)}(ctx, ${arg}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
  );
  h.emitTrapCheck(out, indent);
  return t;
}

export function emitEquality(ty: StrictType, l: string, r: string, isEq: boolean): string {
  const fields = EQ_STRUCT_FIELDS[unwrapBorrow(ty).k];
  if (fields) {
    const cmp = `(${fields.map((f) => `${l}.${f} == ${r}.${f}`).join(" && ")})`;
    return isEq ? cmp : `(!${cmp})`;
  }
  return `(${l} ${isEq ? "==" : "!="} ${r})`;
}

export function emitIntBinOp(
  h: FnExprEmitHost,
  op: IrBinOp,
  numName: string,
  isSigned: boolean,
  resTy: StrictType,
  l: string,
  r: string,
  checked: boolean,
  noMinDivOverflow: boolean,
  line: number,
  col: number,
  out: string[],
  indent: string,
): string {
  const emitFallible = (helper: string): string => {
    const t = h.tmp("op");
    out.push(`${indent}${h.reg.cValType(resTy)} ${t} = ${h.reg.cZeroInit(resTy)};`);
    h.emitBranchOnFalse(
      `triad_${helper}_${numName}(ctx, ${l}, ${r}, &${t}, ${line}, ${col}, __triad_file)`,
      out,
      indent,
    );
    return t;
  };
  if (op === "rem" || op === "%") {
    if (checked) return emitFallible("rem");
    if (isSigned) {
      return noMinDivOverflow
        ? `triad_rem_raw_unchecked_${numName}(${l}, ${r})`
        : `triad_rem_safe_unchecked_${numName}(${l}, ${r})`;
    }
    return `triad_rem_unchecked_${numName}(${l}, ${r})`;
  }
  const spec = INT_BINOP_SPECS[op];
  if (spec) {
    if (checked && spec.checked) return emitFallible(spec.checked);
    return `triad_${spec.unchecked}_${numName}(${l}, ${r})`;
  }
  return `(${l} ${op} ${r})`;
}

export function emitIrExpr(h: FnExprEmitHost, e: IrExpr, out: string[], indent: string): string {
  const skipDirect = h.suppressDirectLit;
  h.suppressDirectLit = false;
  switch (e.k) {
    case "lit": {
      const orig = h.emitLit(e);
      if (!skipDirect && h.canMutate() && e.range) {
        if (e.ty.k === "bool") {
          const isTrue = Boolean(e.value);
          const id = h.addMutant(isTrue ? "true -> false" : "false -> true", e.range);
          if (id !== undefined) {
            const t = h.tmp("ml");
            out.push(`${indent}bool ${t} = ${orig};`);
            out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
            out.push(`${indent}if (triad_mut_hit(ctx, ${id})) ${t} = ${isTrue ? "false" : "true"};`);
            out.push("#endif");
            return t;
          }
        } else if (
          e.ty.k === "num" &&
          ((typeof e.value === "number" && Number.isFinite(e.value)) || typeof e.value === "bigint")
        ) {
          const isZero = e.value === 0 || e.value === 0n;
          if (!isZero && h.inForStepDepth > 0) return orig;
          const op = isZero ? "0 -> 1" : "num -> 0";
          const id = h.addMutant(op, e.range);
          if (id !== undefined) {
            const altVal =
              typeof e.value === "bigint" ? (isZero ? 1n : 0n) : isZero ? 1 : 0;
            const alt = formatNumLit(altVal, e.ty.name);
            const t = h.tmp("ml");
            out.push(`${indent}${h.reg.cValType(e.ty)} ${t} = ${orig};`);
            out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
            out.push(`${indent}if (triad_mut_hit(ctx, ${id})) ${t} = ${alt};`);
            out.push("#endif");
            return t;
          }
        }
      }
      return orig;
    }

    case "var":
      return `s_${e.slot}`;

    case "move": {
      const t = h.tmp("mv");
      out.push(`${indent}${h.reg.cValType(e.ty)} ${t} = s_${e.slot};`);
      out.push(`${indent}triad_memset(&s_${e.slot}, 0, sizeof(s_${e.slot}));`);
      return t;
    }

    case "un": {
      const op =
        skipDirect && (e.op === "+" || e.op === "-")
          ? h.emitExprSuppressingDirectLit(e.expr, out, indent)
          : h.emitExpr(e.expr, out, indent);
      if (e.expr.ty.k === "never") return h.reg.cZeroInit(e.ty);
      if (e.op === "+") return op;
      if (e.op === "!") return `(!(${op}))`;
      if (e.op === "~") {
        const numName = e.ty.k === "num" ? canonicalIntHelperName(e.ty.name) : "i32";
        return `triad_bitnot_${numName}(${op})`;
      }
      // Unary `-`
      if (e.ty.k === "num" && isFloatNum(e.ty.name)) {
        return `(-(${op}))`;
      }
      const numName = e.ty.k === "num" ? canonicalIntHelperName(e.ty.name) : "i32";
      if (!e.checked) {
        return `triad_neg_unchecked_${numName}(${op})`;
      }
      const t = h.tmp("neg");
      out.push(`${indent}${h.reg.cValType(e.ty)} ${t} = ${h.reg.cZeroInit(e.ty)};`);
      h.emitBranchOnFalse(
        `triad_neg_${numName}(ctx, ${op}, &${t}, ${e.pos.line}, ${e.pos.col}, __triad_file)`,
        out,
        indent,
      );
      return t;
    }

    case "bin": {
      if (e.op === "&&" || e.op === "||") {
        const l = h.emitExpr(e.left, out, indent);
        if (e.left.ty.k === "never") return h.reg.cZeroInit(e.ty);
        const t = h.tmp("log");
        out.push(`${indent}bool ${t} = ${l};`);
        const altLogic = IR_LOGIC_MUT[e.op];
        const mutId =
          altLogic &&
          e.range &&
          !exprHasTagGuard(e.left) &&
          !exprHasTagGuard(e.right) &&
          !exprHasUnionRead(e.right)
            ? h.addMutant(`${e.op} -> ${altLogic}`, e.range)
            : undefined;
        if (mutId !== undefined) {
          const go = h.tmp("lgo");
          out.push(`${indent}bool ${go} = ${e.op === "&&" ? t : `!${t}`};`);
          out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
          out.push(`${indent}if (triad_mut_hit(ctx, ${mutId})) ${go} = !${go};`);
          out.push("#endif");
          out.push(`${indent}if (${go}) {`);
        } else {
          out.push(`${indent}if (${e.op === "&&" ? t : `!${t}`}) {`);
        }
        const r = h.emitExpr(e.right, out, indent + "  ");
        if (e.right.ty.k !== "never") out.push(`${indent}  ${t} = ${r};`);
        out.push(`${indent}}`);
        return t;
      }

      const l = h.emitExpr(e.left, out, indent);
      if (e.left.ty.k === "never") return h.reg.cZeroInit(e.ty);
      if (e.right.ty.k === "never") out.push(`${indent}(void)(${l});`);
      const r = h.emitExpr(e.right, out, indent);
      if (e.right.ty.k === "never") return h.reg.cZeroInit(e.ty);
      if (e.op === "===" || e.op === "!==" || e.op === "<" || e.op === "<=" || e.op === ">" || e.op === ">=") {
        const altCmp = IR_CMP_MUT[e.op];
        const mutId =
          altCmp &&
          e.range &&
          !exprHasTagGuard(e.left) &&
          !exprHasTagGuard(e.right)
            ? h.addMutant(`${e.op} -> ${altCmp}`, e.range)
            : undefined;
        if (mutId !== undefined) {
          if (e.op === "===" || e.op === "!==") {
            let lhs = l;
            if (lhs === r) {
              const tl = h.tmp("cmp");
              out.push(`${indent}${h.reg.cValType(unwrapBorrow(e.left.ty))} ${tl} = ${lhs};`);
              lhs = tl;
            }
            const tc = h.tmp("mcmp");
            out.push(`${indent}bool ${tc} = ${emitEquality(e.left.ty, lhs, r, e.op === "===")};`);
            out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
            out.push(`${indent}if (triad_mut_hit(ctx, ${mutId})) ${tc} = !${tc};`);
            out.push("#endif");
            return tc;
          }
          const tl = h.tmp("cmpl");
          const tr = h.tmp("cmpr");
          const tc = h.tmp("mcmp");
          out.push(`${indent}${h.reg.cValType(unwrapBorrow(e.left.ty))} ${tl} = ${l};`);
          out.push(`${indent}${h.reg.cValType(unwrapBorrow(e.right.ty))} ${tr} = ${r};`);
          out.push(`${indent}bool ${tc} = (${tl} ${e.op} ${tr});`);
          out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
          out.push(`${indent}if (triad_mut_hit(ctx, ${mutId})) ${tc} = (${tl} ${altCmp} ${tr});`);
          out.push("#endif");
          return tc;
        }
        let lhs = l;
        if (lhs === r) {
          const tl = h.tmp("cmp");
          out.push(`${indent}${h.reg.cValType(unwrapBorrow(e.left.ty))} ${tl} = ${lhs};`);
          lhs = tl;
        }
        if (e.op === "===" || e.op === "!==") {
          return emitEquality(e.left.ty, lhs, r, e.op === "===");
        }
        return `(${lhs} ${e.op} ${r})`;
      }

      const opTy = e.left.ty;
      const altArith = IR_ARITH_MUT[e.op];
      if (opTy.k === "num" && isFloatNum(opTy.name)) {
        if (altArith && e.range) {
          const mutId = h.addMutant(`${e.op} -> ${altArith}`, e.range);
          if (mutId !== undefined) {
            const tl = h.tmp("fal");
            const tr = h.tmp("far");
            const res = h.tmp("far_res");
            const cTy = h.reg.cValType(opTy);
            out.push(`${indent}${cTy} ${tl} = ${l};`);
            out.push(`${indent}${cTy} ${tr} = ${r};`);
            out.push(`${indent}${h.reg.cValType(e.ty)} ${res} = (${tl} ${e.op} ${tr});`);
            out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
            out.push(`${indent}if (triad_mut_hit(ctx, ${mutId})) ${res} = (${tl} ${altArith} ${tr});`);
            out.push("#endif");
            return res;
          }
        }
        if (e.op === "%") {
          return opTy.name === "f32" ? `fmodf(${l}, ${r})` : `fmod(${l}, ${r})`;
        }
        return `(${l} ${e.op} ${r})`;
      }

      const numName = opTy.k === "num" ? canonicalIntHelperName(opTy.name) : "i32";
      const isSigned = opTy.k === "num" ? isSignedIntNum(opTy.name) : true;
      if (altArith && e.range) {
        const mutId = h.addMutant(`${e.op} -> ${altArith}`, e.range);
        if (mutId !== undefined) {
          const tl = h.tmp("ial");
          const tr = h.tmp("iar");
          const res = h.tmp("iar_res");
          const cOpTy = h.reg.cValType(opTy);
          out.push(`${indent}${cOpTy} ${tl} = ${l};`);
          out.push(`${indent}${cOpTy} ${tr} = ${r};`);
          out.push(`${indent}${h.reg.cValType(e.ty)} ${res} = ${h.reg.cZeroInit(e.ty)};`);
          out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
          out.push(`${indent}if (triad_mut_hit(ctx, ${mutId})) {`);
          const altVal = emitIntBinOp(
            h,
            altArith,
            numName,
            isSigned,
            e.ty,
            tl,
            tr,
            e.checked,
            e.noMinDivOverflow === true,
            e.pos.line,
            e.pos.col,
            out,
            indent + "  ",
          );
          out.push(`${indent}  ${res} = ${altVal};`);
          out.push(`${indent}} else`);
          out.push("#endif");
          out.push(`${indent}{`);
          const origVal = emitIntBinOp(
            h,
            e.op,
            numName,
            isSigned,
            e.ty,
            tl,
            tr,
            e.checked,
            e.noMinDivOverflow === true,
            e.pos.line,
            e.pos.col,
            out,
            indent + "  ",
          );
          out.push(`${indent}  ${res} = ${origVal};`);
          out.push(`${indent}}`);
          return res;
        }
      }
      return emitIntBinOp(
        h,
        e.op,
        numName,
        isSigned,
        e.ty,
        l,
        r,
        e.checked,
        e.noMinDivOverflow === true,
        e.pos.line,
        e.pos.col,
        out,
        indent,
      );
    }

    case "cast": {
      const val = skipDirect
        ? h.emitExprSuppressingDirectLit(e.expr, out, indent)
        : h.emitExpr(e.expr, out, indent);
      if (e.expr.ty.k === "never") return h.reg.cZeroInit(e.ty);
      const fromNum: NumType = e.from.k === "num" ? e.from.name : e.to;
      if (e.saturating) {
        return emitSaturatingCastCall(fromNum, e.to, val);
      }
      if (!e.checked && (!isFloatNum(fromNum) || extractExactFloatLit(e.expr, e.from)?.kind === "int")) {
        return `((${cNumType(e.to)})(${val}))`;
      }
      const t = h.tmp("cast");
      const { expr, fallible } = emitCheckedCastCall(fromNum, e.to, val, e.pos.line, e.pos.col, t);
      if (!fallible) return expr;
      out.push(`${indent}${cNumType(e.to)} ${t} = ${h.reg.cZeroInit(e.ty)};`);
      h.emitBranchOnFalse(expr, out, indent);
      return t;
    }

    case "math": {
      const args: string[] = [];
      for (const a of e.args) {
        if (a.ty.k === "never") {
          for (const prev of args) out.push(`${indent}(void)(${prev});`);
        }
        args.push(h.emitExpr(a, out, indent));
        if (a.ty.k === "never") return h.reg.cZeroInit(e.ty);
      }
      switch (e.op) {
        case "abs":
        case "sqrt":
        case "floor":
        case "ceil":
        case "trunc":
        case "round":
        case "sign":
          return `${MATH_UNARY_C[e.op]!}(${args[0]!})`;
        case "fround":
          return `((float)(${args[0]!}))`;
        case "min":
        case "max": {
          if (args.length === 0) return e.op === "min" ? "((double)INFINITY)" : "(-(double)INFINITY)";
          const helper = e.op === "min" ? "triad_math_min2" : "triad_math_max2";
          let acc = args[0]!;
          for (let i = 1; i < args.length; i++) acc = `${helper}(${acc}, ${args[i]!})`;
          return acc;
        }
        case "isFinite":
          return `(isfinite(${args[0]!}) != 0)`;
        case "isNaN":
          return `(isnan(${args[0]!}) != 0)`;
        case "isInteger": {
          const a0 = h.tmp("mi");
          out.push(`${indent}double ${a0} = ${args[0]!};`);
          return `(isfinite(${a0}) && trunc(${a0}) == ${a0})`;
        }
      }
    }

    case "cond": {
      const hasUnionRead = exprHasUnionRead(e.then) || exprHasUnionRead(e.else);
      const c = h.emitCondExpr(e.cond, hasUnionRead && !exprHasTagGuard(e.cond), out, indent);
      if (e.cond.ty.k === "never") return h.reg.cZeroInit(e.ty);
      const condId =
        e.range && !hasUnionRead && !exprHasTagGuard(e.cond)
          ? h.addMutant("cond -> !cond", e.range)
          : undefined;
      const condExpr = h.emitCondMutFlip(c, condId, out, indent);
      if (isVoidOrNever(e.ty)) {
        out.push(`${indent}if (${condExpr}) {`);
        const tv = h.emitExpr(e.then, out, indent + "  ");
        if (!isVoidOrNever(e.then.ty)) out.push(`${indent}  (void)(${tv});`);
        out.push(`${indent}} else {`);
        const fv = h.emitExpr(e.else, out, indent + "  ");
        if (!isVoidOrNever(e.else.ty)) out.push(`${indent}  (void)(${fv});`);
        out.push(`${indent}}`);
        return "((uint8_t)0u)";
      }
      const t = h.tmp("cond");
      out.push(`${indent}${h.reg.cValType(e.ty)} ${t} = ${h.reg.cZeroInit(e.ty)};`);
      out.push(`${indent}if (${condExpr}) {`);
      const tv = h.emitExpr(e.then, out, indent + "  ");
      if (e.then.ty.k !== "never") out.push(`${indent}  ${t} = ${tv};`);
      out.push(`${indent}} else {`);
      const fv = h.emitExpr(e.else, out, indent + "  ");
      if (e.else.ty.k !== "never") out.push(`${indent}  ${t} = ${fv};`);
      out.push(`${indent}}`);
      return t;
    }

    case "recordLit":
    case "ownedStructCreate": {
      const cleanupStart = h.activeTempCleanup.length;
      const evalFields: { readonly name: string; readonly val: string; readonly raw: IrExpr }[] = [];
      for (const f of e.fields) {
        if (f.value.ty.k === "never") {
          for (const ef of evalFields) out.push(`${indent}(void)(${ef.val});`);
        }
        const fv = h.emitExpr(f.value, out, indent);
        if (f.value.ty.k === "never") {
          h.activeTempCleanup.length = cleanupStart;
          return h.reg.cZeroInit(e.ty);
        }
        if (isOwnedStrictType(f.value.ty)) {
          const ft = h.tmp("fld");
          out.push(`${indent}${h.reg.cValType(f.value.ty)} ${ft} = ${fv};`);
          h.activeTempCleanup.push({ cVar: ft, ty: f.value.ty });
          evalFields.push({ name: f.name, val: ft, raw: f.value });
        } else {
          evalFields.push({ name: f.name, val: fv, raw: f.value });
        }
      }
      const t = h.tmp("rec");
      out.push(`${indent}${h.reg.cValType(e.ty)} ${t} = ${h.reg.cZeroInit(e.ty)};`);
      if (e.ty.k === "taggedUnion") {
        const tuDisc = e.ty.discriminant;
        const kindField = e.fields.find((f) => f.name === tuDisc);
        const tagStr =
          kindField?.value.k === "lit" && typeof kindField.value.value === "string"
            ? kindField.value.value
            : kindField?.value.ty.k === "strLit"
              ? kindField.value.ty.value
              : "";
        const vIdx = e.ty.variants.findIndex((v) => v.tag === tagStr);
        const idx = vIdx >= 0 ? vIdx : 0;
        out.push(`${indent}${t}.tag = ${idx + 1}u;`);
        for (const ef of evalFields) {
          if (ef.raw.ty.k !== "never") {
            out.push(`${indent}${t}.u.v_${idx}.${cFieldName(ef.name)} = ${ef.val};`);
          }
        }
      } else {
        for (const ef of evalFields) {
          if (ef.raw.ty.k !== "never") {
            out.push(`${indent}${t}.${cFieldName(ef.name)} = ${ef.val};`);
          }
        }
      }
      h.activeTempCleanup.length = cleanupStart;
      return t;
    }

    case "fieldGet": {
      if (e.target.ty.k === "never") {
        h.emitExpr(e.target, out, indent);
        return h.reg.cZeroInit(e.ty);
      }
      const isCStruct = unwrapBorrow(e.target.ty).k === "cstruct";
      const fname = isCStruct ? e.field : cFieldName(e.field);
      const raw = `(${h.emitPlaceField(e.target, fname, out, indent)})`;
      if (isCStruct && e.ty.k === "num" && e.ty.name === "usize") {
        const t = h.tmp("csz");
        const line = e.pos?.line ?? 0;
        const col = e.pos?.col ?? 0;
        out.push(
          `${indent}uint32_t ${t} = triad_size_to_usize(ctx, (size_t)(${raw}), ${line}, ${col}, __triad_file);`,
        );
        h.emitTrapCheck(out, indent);
        return t;
      }
      return raw;
    }

    case "optionSome":
      return h.emitTaggedWrap(e.ty, e.value, "some", "some = true", "val", out, indent);

    case "optionNone":
      return h.reg.cZeroInit(e.ty);

    case "optionIsSome":
      if (e.target.ty.k === "never") {
        h.emitExpr(e.target, out, indent);
        return "false";
      }
      return `(${h.emitPlaceField(e.target, "some", out, indent)})`;

    case "resultOk":
      return h.emitTaggedWrap(e.ty, e.value, "ok", "tag = 1u", "u.ok", out, indent);

    case "resultErr":
      return h.emitTaggedWrap(e.ty, e.error, "err", "tag = 2u", "u.err", out, indent);

    case "resultIsOk":
      if (e.target.ty.k === "never") {
        h.emitExpr(e.target, out, indent);
        return "false";
      }
      return `(${h.emitPlaceField(e.target, "tag", out, indent)} == 1u)`;

    case "optionUnwrap":
    case "resultUnwrapOk":
    case "resultUnwrapErr":
    case "taggedFieldGet":
      return h.emitUnwrapExpr(e, out, indent);

    case "taggedKind": {
      if (e.target.ty.k === "never") {
        h.emitExpr(e.target, out, indent);
        return h.reg.cZeroInit(e.ty);
      }
      const rawTag = `(${h.emitPlaceField(e.target, "tag", out, indent)})`;
      if (e.ty.k === "strLit") {
        out.push(`${indent}(void)(${rawTag});`);
        return "((uint8_t)0u)";
      }
      const uTarget = unwrapBorrow(e.target.ty);
      if (uTarget.k === "result" && e.ty.k === "strLitUnion") {
        const okIdx = e.ty.values.indexOf("ok");
        const errIdx = e.ty.values.indexOf("err");
        return `((${rawTag} == 1u) ? ((uint32_t)${okIdx >= 0 ? okIdx : 0}u) : ((uint32_t)${errIdx >= 0 ? errIdx : 0}u))`;
      }
      if (uTarget.k === "taggedUnion" && e.ty.k === "strLitUnion") {
        const targetValues = e.ty.values;
        const exactMatch =
          uTarget.variants.length === targetValues.length &&
          uTarget.variants.every((v, i) => v.tag === targetValues[i]);
        if (exactMatch) {
          return `((uint32_t)(${rawTag} - 1u))`;
        }
        const tTag = h.tmp("kt");
        const tRes = h.tmp("kr");
        out.push(`${indent}uint32_t ${tTag} = ${rawTag};`);
        out.push(`${indent}uint32_t ${tRes} = UINT32_MAX;`);
        out.push(`${indent}switch (${tTag}) {`);
        for (let i = 0; i < uTarget.variants.length; i++) {
          const mapped = targetValues.indexOf(uTarget.variants[i]!.tag);
          if (mapped >= 0) {
            out.push(`${indent}  case ${i + 1}u: ${tRes} = ${mapped}u; break;`);
          }
        }
        out.push(`${indent}  default: break;`);
        out.push(`${indent}}`);
        return tRes;
      }
      return `((uint32_t)(${rawTag} - 1u))`;
    }

    case "vecCreate":
    case "poolCreate":
    case "ringCreate":
    case "arenaCreate":
      return emitContainerCreate(h, e, out, indent);

    case "vecFilled": {
      const len = h.emitExpr(e.len, out, indent);
      if (e.len.ty.k === "never") return h.reg.cZeroInit(e.ty);
      const vecTy = e.ty as Extract<StrictType, { readonly k: "vec" }>;
      if (!h.canMutate() && isAllBitsZeroIrExpr(e.value)) {
        const t = h.tmp("vec");
        out.push(
          `${indent}${h.reg.cValType(e.ty)} ${t} = ${h.reg.vecHelperPrefix(vecTy)}_filled_zero(ctx, ${len}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
        );
        h.emitTrapCheck(out, indent);
        return t;
      }
      if (e.value.ty.k === "never") out.push(`${indent}(void)(${len});`);
      const val = h.emitExpr(e.value, out, indent);
      if (e.value.ty.k === "never") return h.reg.cZeroInit(e.ty);
      const t = h.tmp("vec");
      out.push(
        `${indent}${h.reg.cValType(e.ty)} ${t} = ${h.reg.vecHelperPrefix(vecTy)}_filled(ctx, ${len}, ${val}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
      );
      h.emitTrapCheck(out, indent);
      return t;
    }

    case "arenaAlloc": {
      if (e.target.ty.k === "never") {
        h.emitExpr(e.target, out, indent);
        return h.reg.cZeroInit(e.ty);
      }
      const addr = h.emitLValueAddr(e.target, out, indent);
      if (e.len.ty.k === "never") out.push(`${indent}(void)(${addr});`);
      const len = h.emitExpr(e.len, out, indent);
      if (e.len.ty.k === "never") return h.reg.cZeroInit(e.ty);
      const elem = arenaAllocElem(e);
      if (!h.canMutate() && isAllBitsZeroIrExpr(e.init)) {
        const t = h.tmp("abuf");
        out.push(
          `${indent}${h.reg.cValType(e.ty)} ${t} = ${h.reg.arenaAllocFnName(elem)}_zero(${addr}, ${len});`,
        );
        return t;
      }
      if (e.init.ty.k === "never") {
        out.push(`${indent}(void)(${addr});`);
        out.push(`${indent}(void)(${len});`);
      }
      const init = h.emitExpr(e.init, out, indent);
      if (e.init.ty.k === "never") return h.reg.cZeroInit(e.ty);
      const t = h.tmp("abuf");
      out.push(
        `${indent}${h.reg.cValType(e.ty)} ${t} = ${h.reg.arenaAllocFnName(elem)}(${addr}, ${len}, ${init});`,
      );
      return t;
    }

    case "sliceGet": {
      if (e.target.ty.k === "never") {
        h.emitExpr(e.target, out, indent);
        return h.reg.cZeroInit(e.ty);
      }
      const restrictSlot =
        !e.isVec && e.target.k === "var" && h.restrictSliceParams.has(e.target.slot)
          ? e.target.slot
          : undefined;
      let dataExpr: string;
      let lenExpr: string;
      let slVar: string | undefined;
      if (restrictSlot !== undefined) {
        dataExpr = `__sp_${restrictSlot}`;
        lenExpr = `__rsl_${restrictSlot}`;
      } else {
        const recv = h.emitSliceArg(e.target, e.isVec, out, indent);
        const u = unwrapBorrow(e.target.ty);
        const slTy = u.k === "vec" ? sliceT(u.elem) : u;
        slVar = h.tmp("sl");
        out.push(`${indent}${h.reg.cValType(slTy)} ${slVar} = ${recv};`);
        dataExpr = `${slVar}.data`;
        lenExpr = `${slVar}.len`;
      }
      if (e.index.ty.k === "never") {
        if (slVar) out.push(`${indent}(void)(${slVar});`);
        h.emitExpr(e.index, out, indent);
        return h.reg.cZeroInit(e.ty);
      }
      const idxExpr = h.emitExpr(e.index, out, indent);
      const idx = h.tmp("sidx");
      out.push(`${indent}uint32_t ${idx} = ${idxExpr};`);
      if (e.checked) {
        h.emitTrapIf(`${idx} >= ${lenExpr}`, 2, e.pos.line, e.pos.col, "index out of bounds", out, indent);
      }
      const t = h.tmp("sget");
      out.push(`${indent}${h.reg.cValType(e.ty)} ${t} = ${dataExpr}[${idx}];`);
      return t;
    }

    case "vecPop":
    case "vecTryPush":
    case "vecSwapRemove":
    case "borrowSlice":
    case "poolInsert":
    case "poolGet":
    case "poolRemove":
    case "poolHas":
    case "poolFirstHandle":
    case "poolNextHandle":
    case "arenaView":
    case "arenaMark":
    case "ringPush":
    case "ringPop":
      return h.emitContainerOp(
        e,
        CONTAINER_EXPR_SPECS[e.k] as ContainerOpSpec<ContainerExprNode>,
        e.ty,
        out,
        indent,
      );

    case "containerProp": {
      if (e.target.ty.k === "never") {
        h.emitExpr(e.target, out, indent);
        return h.reg.cZeroInit(e.ty);
      }
      if (e.prop === "length" && e.target.k === "bytesLit") {
        return `((uint32_t)${Buffer.byteLength(e.target.text, "utf8")}u)`;
      }
      if (e.prop === "length" && e.target.k === "var" && h.restrictSliceParams.has(e.target.slot)) {
        return `__rsl_${e.target.slot}`;
      }
      const u = unwrapBorrow(e.target.ty);
      if (u.k === "slice" || u.k === "arenaBuf") {
        return `(${h.emitPlaceField(e.target, "len", out, indent)})`;
      }
      const addr = h.emitLValueAddr(e.target, out, indent);
      if (u.k === "ringTx" || u.k === "ringRx") {
        return `${h.targetContainerPrefix(u)}_cap(${addr})`;
      }
      if (e.prop === "remaining") return `(${addr}->cap - ${addr}->offset)`;
      return `(${addr}->${CONTAINER_PROP_FIELDS[e.prop]})`;
    }

    case "panic": {
      out.push(
        `${indent}triad_set_trap(ctx, 6, ${e.pos.line}, ${e.pos.col}, ${cStringLiteral(e.message)}, __triad_file);`,
      );
      h.emitGotoCleanup(out, indent);
      return "((uint8_t)0u)";
    }

    case "call": {
      const callee = h.fnByName.get(e.fn);
      const cleanupStart = h.activeTempCleanup.length;
      const argVars: {
        readonly expr: string;
        readonly isSliceVal: boolean;
        readonly isVecPtr: boolean;
        readonly elemCName?: string;
      }[] = [];

      for (let i = 0; i < e.args.length; i++) {
        const a = e.args[i]!;
        const pTy = callee?.params[i]?.ty;
        const uArg = unwrapBorrow(a.expr.ty);
        if (a.expr.ty.k === "never") {
          for (const av of argVars) out.push(`${indent}(void)${av.expr};`);
          h.emitExpr(a.expr, out, indent);
          h.activeTempCleanup.length = cleanupStart;
          return h.reg.cZeroInit(e.ty);
        }
        if (a.asSlice) {
          const slExpr = h.emitSliceArg(a.expr, true, out, indent);
          const slTy = sliceT((uArg as Extract<StrictType, { readonly k: "vec" }>).elem);
          const t = h.tmp("arg");
          out.push(`${indent}${h.reg.cValType(slTy)} ${t} = ${slExpr};`);
          argVars.push({
            expr: t,
            isSliceVal: true,
            isVecPtr: false,
            elemCName: h.reg.cValType((uArg as Extract<StrictType, { readonly k: "vec" }>).elem),
          });
        } else if (a.mode === "ref" || a.mode === "mut") {
          if (uArg.k === "slice") {
            const sv = h.emitExpr(a.expr, out, indent);
            const t = h.tmp("arg");
            out.push(`${indent}${h.reg.cValType(uArg)} ${t} = ${sv};`);
            argVars.push({
              expr: t,
              isSliceVal: true,
              isVecPtr: false,
              elemCName: h.reg.cValType(uArg.elem),
            });
          } else {
            const addr = h.emitLValueAddr(a.expr, out, indent);
            const cPtrTy = pTy ? h.reg.cValType(pTy) : `${a.mode === "ref" ? "const " : ""}${h.reg.cValType(uArg)} *`;
            const t = h.tmp("arg");
            out.push(`${indent}${cPtrTy} ${t} = ${addr};`);
            argVars.push({
              expr: t,
              isSliceVal: false,
              isVecPtr: uArg.k === "vec",
              ...(uArg.k === "vec" ? { elemCName: h.reg.cValType(uArg.elem) } : {}),
            });
          }
        } else {
          const v = h.emitExpr(a.expr, out, indent);
          const argTy = pTy ?? a.expr.ty;
          const t = h.tmp("arg");
          out.push(`${indent}${h.reg.cValType(argTy)} ${t} = ${v};`);
          if (a.mode === "move" && isOwnedStrictType(argTy)) {
            h.activeTempCleanup.push({ cVar: t, ty: argTy });
          }
          argVars.push({ expr: t, isSliceVal: false, isVecPtr: false });
        }
      }

      // Runtime T013 slice overlap checks BEFORE transferring ownership to callee!
      if (e.sliceOverlapGroups && e.sliceOverlapGroups.length > 0) {
        for (const grp of e.sliceOverlapGroups) {
          for (let i = 0; i < grp.length; i++) {
            for (let j = i + 1; j < grp.length; j++) {
              const a = grp[i]!;
              const b = grp[j]!;
              if (!a.mut && !b.mut) continue;
              const av = argVars[a.argIndex];
              const bv = argVars[b.argIndex];
              if (!av || !bv || !av.elemCName || !bv.elemCName) continue;
              const aPtr = av.isSliceVal ? `${av.expr}.data` : `${av.expr}->data`;
              const aBytes = av.isSliceVal
                ? `((size_t)${av.expr}.len * sizeof(${av.elemCName}))`
                : `((size_t)${av.expr}->len * sizeof(${av.elemCName}))`;
              const bPtr = bv.isSliceVal ? `${bv.expr}.data` : `${bv.expr}->data`;
              const bBytes = bv.isSliceVal
                ? `((size_t)${bv.expr}.len * sizeof(${bv.elemCName}))`
                : `((size_t)${bv.expr}->len * sizeof(${bv.elemCName}))`;
              const trapPos = a.mut ? a.pos : b.pos;
              h.emitTrapIf(
                `triad_ranges_overlap(${aPtr}, ${aBytes}, ${bPtr}, ${bBytes})`,
                13,
                trapPos.line,
                trapPos.col,
                "overlapping slice arguments",
                out,
                indent,
              );
            }
          }
        }
      }

      // Ownership of moved args transfers to callee upon entry.
      h.activeTempCleanup.length = cleanupStart;

      const callArgs = ["ctx", ...argVars.map((a) => a.expr)].join(", ");
      const cCallee = cFnName(e.fn);
      if (isVoidOrNever(e.ty)) {
        out.push(`${indent}${cCallee}(${callArgs});`);
        h.emitTrapCheck(out, indent);
        return "((uint8_t)0u)";
      }
      const tRes = h.tmp("call");
      out.push(`${indent}${h.reg.cValType(e.ty)} ${tRes} = ${cCallee}(${callArgs});`);
      h.emitTrapCheck(out, indent);
      return tRes;
    }

    case "cConst": {
      if (e.ty.k === "num" && e.ty.name === "usize") {
        const t = h.tmp("cconst");
        out.push(
          `${indent}uint32_t ${t} = triad_size_to_usize(ctx, (size_t)(${e.cName}), ${e.pos.line}, ${e.pos.col}, __triad_file);`,
        );
        h.emitTrapCheck(out, indent);
        return t;
      }
      if (e.ty.k === "bool") {
        return `((bool)((${e.cName}) != 0))`;
      }
      return `((${h.reg.cValType(e.ty)})(${e.cName}))`;
    }

    case "cCall": {
      const cArgs: string[] = [];
      for (let i = 0; i < e.args.length; i++) {
        const a = e.args[i]!;
        if (a.ty.k === "never") {
          for (const prev of cArgs) out.push(`${indent}(void)(${prev});`);
          h.emitExpr(a, out, indent);
          return h.reg.cZeroInit(e.ty);
        }
        const av = h.emitExpr(a, out, indent);
        const pTy = e.paramTypes[i];
        if (pTy?.k === "num" && pTy.name === "usize") {
          cArgs.push(`((size_t)(${av}))`);
        } else {
          cArgs.push(av);
        }
      }
      const callExpr = `${e.cName}(${cArgs.join(", ")})`;
      if (isVoidOrNever(e.ty)) {
        out.push(`${indent}${callExpr};`);
        out.push(`${indent}TRIAD_POLL_EXTERNAL_TRAP(ctx);`);
        h.emitTrapCheck(out, indent);
        return "((uint8_t)0u)";
      }
      if (e.ty.k === "num" && e.ty.name === "usize") {
        const tSz = h.tmp("csz");
        const tRes = h.tmp("cres");
        out.push(`${indent}size_t ${tSz} = (size_t)(${callExpr});`);
        out.push(`${indent}TRIAD_POLL_EXTERNAL_TRAP(ctx);`);
        h.emitTrapCheck(out, indent);
        out.push(
          `${indent}uint32_t ${tRes} = triad_size_to_usize(ctx, ${tSz}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
        );
        h.emitTrapCheck(out, indent);
        return tRes;
      }
      const tRes = h.tmp("cres");
      out.push(`${indent}${h.reg.cValType(e.ty)} ${tRes} = (${h.reg.cValType(e.ty)})(${callExpr});`);
      out.push(`${indent}TRIAD_POLL_EXTERNAL_TRAP(ctx);`);
      h.emitTrapCheck(out, indent);
      return tRes;
    }

    case "cStructLit": {
      const evalFields: { readonly name: string; readonly fieldTy: StrictType; readonly val: string }[] = [];
      for (const f of e.fields) {
        if (f.value.ty.k === "never") {
          for (const ef of evalFields) out.push(`${indent}(void)(${ef.val});`);
        }
        const fv = h.emitExpr(f.value, out, indent);
        if (f.value.ty.k === "never") return h.reg.cZeroInit(e.ty);
        evalFields.push({ name: f.name, fieldTy: f.fieldTy, val: fv });
      }
      const t = h.tmp("cs");
      out.push(`${indent}${h.reg.cValType(e.ty)} ${t} = ${h.reg.cZeroInit(e.ty)};`);
      for (const ef of evalFields) {
        const rhs =
          ef.fieldTy.k === "num" && ef.fieldTy.name === "usize" ? `((size_t)(${ef.val}))` : ef.val;
        out.push(`${indent}${t}.${ef.name} = ${rhs};`);
      }
      return t;
    }

    case "cfn":
      return `((${h.reg.cValType(e.ty)})${e.wrapperName})`;

    case "ptrBox": {
      const valTy = e.ty.k === "ptr" ? e.ty.inner : e.value.ty;
      const valC = h.reg.cValType(valTy);
      const ptrC = h.reg.cValType(e.ty);
      const v = h.emitExpr(e.value, out, indent);
      if (e.value.ty.k === "never") return "NULL";
      const cleanupStart = h.activeTempCleanup.length;
      const tVal = h.tmp("boxv");
      out.push(`${indent}${valC} ${tVal} = ${v};`);
      if (isOwnedStrictType(valTy)) {
        h.activeTempCleanup.push({ cVar: tVal, ty: valTy });
      }
      out.push(
        `${indent}if (TRIAD_UNLIKELY(!triad_ctx_check_budget_alloc(ctx, (uint64_t)sizeof(${valC}), ${e.pos.line}, ${e.pos.col}, __triad_file))) {`,
      );
      h.emitGotoCleanup(out, indent + "  ");
      out.push(`${indent}}`);
      const tPtr = h.tmp("boxp");
      out.push("#ifndef TRIAD_FREESTANDING");
      out.push(
        `${indent}${ptrC} ${tPtr} = (${ptrC})(_Alignof(${valC}) > _Alignof(max_align_t) ? triad_aligned_alloc(_Alignof(${valC}), (sizeof(${valC}) + _Alignof(${valC}) - 1u) & ~(_Alignof(${valC}) - 1u)) : triad_malloc(sizeof(${valC})));`,
      );
      out.push("#else");
      out.push(`${indent}${ptrC} ${tPtr} = (${ptrC})triad_malloc(sizeof(${valC}));`);
      out.push("#endif");
      h.emitTrapIf(`!${tPtr}`, 6, e.pos.line, e.pos.col, "out of memory", out, indent);
      out.push(
        `${indent}triad_ctx_on_alloc(ctx, (void *)${tPtr}, (uint64_t)sizeof(${valC}), __triad_file, ${e.pos.line}, ${e.pos.col});`,
      );
      out.push(`${indent}*${tPtr} = ${tVal};`);
      h.activeTempCleanup.length = cleanupStart;
      return tPtr;
    }

    case "ptrNull":
      return `((${h.reg.cValType(e.ty)})NULL)`;

    case "ptrSizeOf": {
      const t = h.tmp("sz");
      out.push(
        `${indent}uint32_t ${t} = triad_size_to_usize(ctx, sizeof(${h.reg.cValType(e.targetTy)}), ${e.pos.line}, ${e.pos.col}, __triad_file);`,
      );
      h.emitTrapCheck(out, indent);
      return t;
    }

    case "ptrIsNull": {
      const p = h.emitExpr(e.target, out, indent);
      if (e.target.ty.k === "never") return "false";
      return `((${p}) == NULL)`;
    }

    case "ptrCast": {
      const p = h.emitExpr(e.target, out, indent);
      if (e.target.ty.k === "never") return "NULL";
      const isConst = e.ty.k === "ptr" && e.ty.isConst;
      return `((${h.reg.cValType(e.ty)})(${isConst ? "const void *" : "void *"})(${p}))`;
    }

    case "ptrRead": {
      const p = h.emitExpr(e.target, out, indent);
      if (e.target.ty.k === "never") return h.reg.cZeroInit(e.ty);
      const tP = h.tmp("prp");
      out.push(`${indent}${h.reg.cValType(e.target.ty)} ${tP} = ${p};`);
      h.emitTrapIf(`!${tP}`, 15, e.pos.line, e.pos.col, "null pointer dereference in read", out, indent);
      const tV = h.tmp("prv");
      out.push(`${indent}${h.reg.cValType(e.ty)} ${tV} = *${tP};`);
      return tV;
    }

    case "ptrOffset": {
      const p = h.emitExpr(e.target, out, indent);
      if (e.target.ty.k === "never") return "NULL";
      if (e.count.ty.k === "never") out.push(`${indent}(void)(${p});`);
      const cnt = h.emitExpr(e.count, out, indent);
      if (e.count.ty.k === "never") return "NULL";
      const tP = h.tmp("pop");
      out.push(`${indent}${h.reg.cValType(e.ty)} ${tP} = ${p};`);
      h.emitTrapIf(`!${tP}`, 15, e.pos.line, e.pos.col, "null pointer arithmetic in offset", out, indent);
      return `(${tP} + (size_t)(${cnt}))`;
    }

    case "ptrSlice": {
      const p = h.emitExpr(e.target, out, indent);
      if (e.target.ty.k === "never") return h.reg.cZeroInit(e.ty);
      if (e.len.ty.k === "never") out.push(`${indent}(void)(${p});`);
      const len = h.emitExpr(e.len, out, indent);
      if (e.len.ty.k === "never") return h.reg.cZeroInit(e.ty);
      const tP = h.tmp("psp");
      const tL = h.tmp("psl");
      const isConst = e.target.ty.k === "ptr" && e.target.ty.isConst;
      const elemC = h.reg.cValType(e.ty.k === "slice" ? e.ty.elem : e.ty);
      out.push(`${indent}${h.reg.cValType(e.target.ty)} ${tP} = ${p};`);
      out.push(`${indent}uint32_t ${tL} = ${len};`);
      h.emitTrapIf(`!${tP} && ${tL} > 0u`, 15, e.pos.line, e.pos.col, "null pointer in slice", out, indent);
      return `((${h.reg.cValType(e.ty)}){ (${elemC} *)(${isConst ? "const void *" : "void *"})${tP}, ${tL} })`;
    }

    case "ptrBorrow": {
      const p = h.emitExpr(e.target, out, indent);
      if (e.target.ty.k === "never") return "NULL";
      const tP = h.tmp("pbp");
      out.push(`${indent}${h.reg.cValType(e.target.ty)} ${tP} = ${p};`);
      h.emitTrapIf(`!${tP}`, 15, e.pos.line, e.pos.col, "null pointer dereference in borrow", out, indent);
      return tP;
    }

    case "ptrUnbox": {
      const p = h.emitExpr(e.target, out, indent);
      if (e.target.ty.k === "never") return h.reg.cZeroInit(e.ty);
      const tP = h.tmp("ubp");
      const valC = h.reg.cValType(e.ty);
      out.push(`${indent}${h.reg.cValType(e.target.ty)} ${tP} = ${p};`);
      h.emitTrapIf(`!${tP}`, 15, e.pos.line, e.pos.col, "null pointer dereference in unbox", out, indent);
      const tV = h.tmp("ubv");
      out.push(`${indent}${valC} ${tV} = *${tP};`);
      out.push(`${indent}triad_ctx_on_free(ctx, (void *)${tP}, (uint64_t)sizeof(${valC}));`);
      out.push(
        "#ifndef TRIAD_FREESTANDING",
        `${indent}if (_Alignof(${valC}) > _Alignof(max_align_t)) triad_aligned_free((void *)${tP}); else triad_free((void *)${tP});`,
        "#else",
        `${indent}triad_free((void *)${tP});`,
        "#endif",
      );
      return tV;
    }

    case "bytesLit": {
      const byteLen = Buffer.byteLength(e.text, "utf8");
      const slTy = h.reg.cValType(e.ty);
      if (byteLen === 0) {
        return `((${slTy}){ NULL, 0u })`;
      }
      return `((${slTy}){ (uint8_t *)(const void *)(const char *)${cStringLiteral(e.text)}, ${byteLen}u })`;
    }

    case "ptrCstr":
      return `((const uint8_t *)(const char *)${cStringLiteral(e.text)})`;

    case "ptrOfSlice": {
      if (e.target.ty.k === "never") {
        h.emitExpr(e.target, out, indent);
        return "NULL";
      }
      const s = h.emitSliceArg(e.target, e.isVec, out, indent);
      const u = unwrapBorrow(e.target.ty);
      const slTy = u.k === "vec" ? sliceT(u.elem) : u;
      const tS = h.tmp("psl");
      out.push(`${indent}${h.reg.cValType(slTy)} ${tS} = ${s};`);
      return `((${h.reg.cValType(e.ty)})(${tS}.data))`;
    }

    case "cHandleCreate": {
      const p = h.emitExpr(e.ptr, out, indent);
      if (e.ptr.ty.k === "never") return h.reg.cZeroInit(e.ty);
      return `((${h.reg.cValType(e.ty)}){ .ptr = ${p} })`;
    }

    case "cHandleGet": {
      if (e.target.ty.k === "never") {
        h.emitExpr(e.target, out, indent);
        return "NULL";
      }
      return `(${h.emitPlaceField(e.target, "ptr", out, indent)})`;
    }

    case "resourceBorrow":
    case "resourceGet":
      return `(s_${e.slot}.val)`;

    case "resourceTake": {
      const t = h.tmp("rtk");
      out.push(`${indent}${h.reg.cValType(e.ty)} ${t} = s_${e.slot}.val;`);
      out.push(`${indent}s_${e.slot}.active = false;`);
      out.push(`${indent}triad_memset(&s_${e.slot}.val, 0, sizeof(s_${e.slot}.val));`);
      return t;
    }
  }
}
