// Stage 2B-1: Production pure C11 core emitter for TriadScript typed IR (`IrModule`).
// Completely independent of Node-API and Wasm; uses cooperative `TriadCtx` trap unwinding,
// zero `-fwrapv` reliance, and flat idempotent Drop on all normal, early-exit, and trap paths.
import {
  extractExactFloatLit,
  type IrBinOp,
  type IrCfnWrapper,
  type IrDropStmt,
  type IrExpr,
  type IrFn,
  type IrLoopInvariant,
  type IrModule,
  type IrResourceSlot,
  type IrSlot,
  type IrSlotId,
  type IrStmt,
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
} from "./emit-c-types.ts";

export interface EmitCCoreOptions {
  /** If false, omits `#include` / runtime preamble (only emits typedefs + functions). Defaults to true. */
  readonly includePreamble?: boolean;
  /** Function linkage prefix (defaults to `"static TRIAD_UNUSED"`). */
  readonly fnLinkage?: string;
  /** Optional pre-populated type registry (used by wrapper emitters such as Node-API to guarantee layout ID alignment). */
  readonly registry?: CTypeRegistry;
}

export interface EmittedCCoreBundle {
  readonly code: string;
  readonly registry: CTypeRegistry;
}

function registerExprTypes(e: IrExpr, reg: CTypeRegistry): void {
  reg.register(e.ty);
  switch (e.k) {
    case "lit":
    case "var":
    case "move":
    case "optionNone":
    case "cConst":
    case "cfn":
    case "ptrNull":
    case "resourceBorrow":
    case "resourceGet":
    case "resourceTake":
    case "panic":
      return;
    case "ptrSizeOf":
      reg.register(e.targetTy);
      return;
    case "un":
      registerExprTypes(e.expr, reg);
      return;
    case "bin":
      registerExprTypes(e.left, reg);
      registerExprTypes(e.right, reg);
      return;
    case "cast":
      reg.register(e.from);
      registerExprTypes(e.expr, reg);
      return;
    case "math":
      for (const a of e.args) registerExprTypes(a, reg);
      return;
    case "cCall":
      for (const pt of e.paramTypes) reg.register(pt);
      for (const a of e.args) registerExprTypes(a, reg);
      return;
    case "cond":
      registerExprTypes(e.cond, reg);
      registerExprTypes(e.then, reg);
      registerExprTypes(e.else, reg);
      return;
    case "recordLit":
    case "ownedStructCreate":
      for (const f of e.fields) registerExprTypes(f.value, reg);
      return;
    case "cStructLit":
      for (const f of e.fields) {
        reg.register(f.fieldTy);
        registerExprTypes(f.value, reg);
      }
      return;
    case "fieldGet":
    case "optionIsSome":
    case "optionUnwrap":
    case "resultIsOk":
    case "resultUnwrapOk":
    case "resultUnwrapErr":
    case "taggedKind":
    case "taggedFieldGet":
    case "vecPop":
    case "poolFirstHandle":
    case "arenaMark":
    case "ringPop":
    case "containerProp":
    case "ptrIsNull":
    case "ptrCast":
    case "ptrRead":
    case "ptrBorrow":
    case "ptrUnbox":
    case "cHandleGet":
      registerExprTypes(e.target, reg);
      return;
    case "ptrBox":
      registerExprTypes(e.value, reg);
      return;
    case "cHandleCreate":
      registerExprTypes(e.ptr, reg);
      return;
    case "ptrOffset":
      registerExprTypes(e.target, reg);
      registerExprTypes(e.count, reg);
      return;
    case "ptrSlice":
      registerExprTypes(e.target, reg);
      registerExprTypes(e.len, reg);
      return;
    case "vecTryPush":
    case "ringPush":
      registerExprTypes(e.target, reg);
      registerExprTypes(e.value, reg);
      return;
    case "vecSwapRemove":
      registerExprTypes(e.target, reg);
      registerExprTypes(e.index, reg);
      return;
    case "optionSome":
    case "resultOk":
      registerExprTypes(e.value, reg);
      return;
    case "resultErr":
      registerExprTypes(e.error, reg);
      return;
    case "vecCreate":
    case "poolCreate":
    case "ringCreate":
      registerExprTypes(e.cap, reg);
      return;
    case "vecFilled":
      registerExprTypes(e.len, reg);
      registerExprTypes(e.value, reg);
      return;
    case "sliceGet":
      registerExprTypes(e.target, reg);
      registerExprTypes(e.index, reg);
      return;
    case "borrowSlice":
      registerExprTypes(e.target, reg);
      registerExprTypes(e.start, reg);
      registerExprTypes(e.end, reg);
      return;
    case "poolInsert":
      registerExprTypes(e.target, reg);
      registerExprTypes(e.value, reg);
      return;
    case "poolGet":
    case "poolRemove":
    case "poolHas":
    case "poolNextHandle":
      registerExprTypes(e.target, reg);
      registerExprTypes(e.handle, reg);
      return;
    case "arenaCreate":
      registerExprTypes(e.bytes, reg);
      return;
    case "arenaAlloc": {
      registerExprTypes(e.target, reg);
      registerExprTypes(e.len, reg);
      registerExprTypes(e.init, reg);
      const elem =
        e.ty.k === "option" && e.ty.inner.k === "arenaBuf"
          ? e.ty.inner.elem
          : e.ty.k === "arenaBuf"
            ? e.ty.elem
            : e.init.ty;
      reg.registerArenaElem(elem);
      return;
    }
    case "arenaView": {
      registerExprTypes(e.target, reg);
      registerExprTypes(e.buf, reg);
      const elem = e.ty.k === "slice" ? e.ty.elem : e.ty;
      reg.registerArenaElem(elem);
      return;
    }
    case "call":
      for (const a of e.args) {
        registerExprTypes(a.expr, reg);
        if (a.asSlice) {
          const u = unwrapBorrow(a.expr.ty);
          if (u.k === "vec") reg.register(sliceT(u.elem));
        }
      }
      return;
  }
}

function registerDropTypes(d: IrDropStmt, reg: CTypeRegistry): void {
  if (d.k === "resourceDrop") {
    reg.register(d.valTy);
    if (d.ctxTy) reg.register(d.ctxTy);
    return;
  }
  reg.register(d.ty);
  if (d.k === "dropField") registerExprTypes(d.target, reg);
}

function registerStmtTypes(stmts: readonly IrStmt[], reg: CTypeRegistry): void {
  for (const s of stmts) {
    switch (s.k) {
      case "drop":
      case "dropField":
      case "resourceDrop":
        registerDropTypes(s, reg);
        break;
      case "let":
        reg.register(s.ty);
        if (s.init) registerExprTypes(s.init, reg);
        break;
      case "assign":
        reg.register(s.ty);
        registerExprTypes(s.value, reg);
        break;
      case "fieldAssign":
        reg.register(s.ty);
        registerExprTypes(s.target, reg);
        registerExprTypes(s.value, reg);
        break;
      case "expr":
        registerExprTypes(s.expr, reg);
        break;
      case "vecPush":
        registerExprTypes(s.target, reg);
        registerExprTypes(s.value, reg);
        break;
      case "vecReserve":
        registerExprTypes(s.target, reg);
        registerExprTypes(s.minCap, reg);
        break;
      case "vecExtendFromSlice":
      case "sliceCopyFrom":
        registerExprTypes(s.target, reg);
        registerExprTypes(s.src, reg);
        break;
      case "vecClear":
      case "poolClear":
      case "arenaReset":
        registerExprTypes(s.target, reg);
        break;
      case "arenaRewind":
        registerExprTypes(s.target, reg);
        registerExprTypes(s.mark, reg);
        break;
      case "resourceInit":
        reg.register(s.valTy);
        registerExprTypes(s.value, reg);
        if (s.ctxTy) reg.register(s.ctxTy);
        if (s.ctx) registerExprTypes(s.ctx, reg);
        break;
      case "ptrWrite":
        registerExprTypes(s.target, reg);
        registerExprTypes(s.value, reg);
        break;
      case "sliceSet":
        registerExprTypes(s.target, reg);
        registerExprTypes(s.index, reg);
        registerExprTypes(s.value, reg);
        break;
      case "sliceFill":
        registerExprTypes(s.target, reg);
        registerExprTypes(s.value, reg);
        break;
      case "poolSet":
        registerExprTypes(s.target, reg);
        registerExprTypes(s.handle, reg);
        registerExprTypes(s.value, reg);
        break;
      case "requires":
        registerExprTypes(s.cond, reg);
        break;
      case "if":
        registerExprTypes(s.cond, reg);
        registerStmtTypes(s.then, reg);
        if (s.else) registerStmtTypes(s.else, reg);
        break;
      case "while":
        registerExprTypes(s.cond, reg);
        if (s.invariants) {
          for (const inv of s.invariants) {
            if (inv.pre) registerStmtTypes(inv.pre, reg);
            registerExprTypes(inv.cond, reg);
          }
        }
        registerStmtTypes(s.body, reg);
        break;
      case "doWhile":
        if (s.invariants) {
          for (const inv of s.invariants) {
            if (inv.pre) registerStmtTypes(inv.pre, reg);
            registerExprTypes(inv.cond, reg);
          }
        }
        registerStmtTypes(s.body, reg);
        if (s.condPre) registerStmtTypes(s.condPre, reg);
        registerExprTypes(s.cond, reg);
        break;
      case "for":
        if (s.init) registerStmtTypes(s.init, reg);
        if (s.cond) registerExprTypes(s.cond, reg);
        if (s.step) registerStmtTypes(s.step, reg);
        if (s.invariants) {
          for (const inv of s.invariants) {
            if (inv.pre) registerStmtTypes(inv.pre, reg);
            registerExprTypes(inv.cond, reg);
          }
        }
        registerStmtTypes(s.body, reg);
        break;
      case "switch":
        registerExprTypes(s.disc, reg);
        for (const c of s.cases) {
          for (const v of c.values) registerExprTypes(v, reg);
          registerStmtTypes(c.body, reg);
        }
        break;
      case "break":
      case "continue":
        for (const d of s.drops) registerDropTypes(d, reg);
        break;
      case "return":
        if (s.value) registerExprTypes(s.value, reg);
        for (const d of s.drops) registerDropTypes(d, reg);
        break;
    }
  }
}

export function registerModuleTypes(mod: IrModule, reg: CTypeRegistry): void {
  for (const fn of mod.fns) {
    for (const p of fn.params) reg.register(p.ty);
    reg.register(fn.ret);
    for (const s of fn.slots) reg.register(s.ty);
    for (const s of fn.ownedSlots) reg.register(s.ty);
    for (const rs of fn.resourceSlots ?? []) {
      reg.register(rs.valTy);
      if (rs.ctxTy) reg.register(rs.ctxTy);
    }
    for (const ens of fn.ensures) registerStmtTypes(ens.body, reg);
    registerStmtTypes(fn.body, reg);
  }
  for (const w of mod.cfnWrappers ?? []) {
    for (const p of w.params) reg.register(p);
    reg.register(w.ret);
  }
}

function formatFloatLit(v: number, isF32: boolean): string {
  if (Number.isNaN(v)) return isF32 ? "((float)NAN)" : "((double)NAN)";
  if (v === Infinity) return isF32 ? "((float)INFINITY)" : "((double)INFINITY)";
  if (v === -Infinity) return isF32 ? "(-(float)INFINITY)" : "(-(double)INFINITY)";
  if (Object.is(v, -0)) return isF32 ? "(-0.0f)" : "(-0.0)";
  const val = isF32 ? Math.fround(v) : v;
  let s = String(val);
  if (!s.includes(".") && !s.includes("e") && !s.includes("E")) s += ".0";
  return isF32 ? `${s}f` : s;
}

function formatNumLit(v: number | bigint, ty: NumType): string {
  if (ty === "f32") return formatFloatLit(Number(v), true);
  if (ty === "f64") return formatFloatLit(Number(v), false);
  const b = typeof v === "bigint" ? v : BigInt(v);
  switch (ty) {
    case "i8":
      return `((int8_t)(${b}))`;
    case "i16":
      return `((int16_t)(${b}))`;
    case "i32":
      if (b === -2147483648n) return "INT32_MIN";
      return `((int32_t)(${b}))`;
    case "i64":
      if (b === -9223372036854775808n) return "INT64_MIN";
      return `INT64_C(${b})`;
    case "u8":
      return `((uint8_t)(${b}u))`;
    case "u16":
      return `((uint16_t)(${b}u))`;
    case "u32":
    case "usize":
      return `((uint32_t)(${b}u))`;
    case "u64":
      return `UINT64_C(${b})`;
  }
}

function isAddressablePlace(e: IrExpr): boolean {
  switch (e.k) {
    case "var":
    case "resourceBorrow":
    case "ptrBorrow":
      return true;
    case "fieldGet":
    case "optionUnwrap":
    case "resultUnwrapOk":
    case "resultUnwrapErr":
    case "taggedFieldGet":
      return isAddressablePlace(e.target);
    default:
      return false;
  }
}

function isVoidOrNever(t: StrictType): boolean {
  return t.k === "void" || t.k === "never";
}

/**
 * Returns true iff `e` is a side-effect-free constant whose valid C/Wasm representation is all-bits-zero.
 * Deliberately rejects `-0.0` (sign bit 1), `Result` (`tag != 0`), and `taggedUnion` (`tag != 0`).
 */
export function isAllBitsZeroIrExpr(e: IrExpr): boolean {
  switch (e.k) {
    case "lit":
      switch (e.ty.k) {
        case "bool":
          return e.value === false;
        case "num":
          if (typeof e.value === "bigint") return e.value === 0n;
          return typeof e.value === "number" && e.value === 0 && !Object.is(e.value, -0);
        case "strLit":
        case "null":
        case "undefined":
        case "void":
          return true;
        case "strLitUnion":
          return e.ty.values.indexOf(String(e.value)) === 0;
        default:
          return false;
      }
    case "optionNone":
    case "ptrNull":
      return true;
    case "recordLit":
      return (
        e.ty.k === "record" &&
        !e.ty.ownedStruct &&
        e.fields.length === e.ty.fields.length &&
        e.fields.every((f) => isAllBitsZeroIrExpr(f.value))
      );
    case "cast":
      return e.expr.k === "lit" && isAllBitsZeroIrExpr(e.expr);
    default:
      return false;
  }
}

interface EnsuresReturnTarget {
  readonly okVar: string;
  readonly doneLabel: string;
  usedLabel: boolean;
}

class FnEmitter {
  private readonly fn: IrFn;
  private readonly fnByName: ReadonlyMap<string, IrFn>;
  private readonly reg: CTypeRegistry;
  private readonly slotMap: ReadonlyMap<IrSlotId, IrSlot>;
  private readonly resourceSlotById: ReadonlyMap<IrSlotId, IrResourceSlot>;
  private nextTmp = 0;
  private nextLabel = 0;
  private usedCleanup = false;
  private readonly activeTempCleanup: { readonly cVar: string; readonly ty: StrictType }[] = [];
  private ensuresTarget: EnsuresReturnTarget | undefined = undefined;

  constructor(fn: IrFn, fnByName: ReadonlyMap<string, IrFn>, reg: CTypeRegistry) {
    this.fn = fn;
    this.fnByName = fnByName;
    this.reg = reg;
    this.slotMap = new Map(fn.slots.map((s) => [s.id, s]));
    this.resourceSlotById = new Map((fn.resourceSlots ?? []).map((rs) => [rs.slot, rs]));
  }

  private tmp(prefix = "t"): string {
    return `__${prefix}_${this.nextTmp++}`;
  }

  private emitTrapCheck(out: string[], indent: string): void {
    this.usedCleanup = true;
    if (this.activeTempCleanup.length === 0) {
      out.push(`${indent}if (ctx->trap_code) goto __triad_cleanup;`);
      return;
    }
    out.push(`${indent}if (ctx->trap_code) {`);
    for (let i = this.activeTempCleanup.length - 1; i >= 0; i--) {
      const item = this.activeTempCleanup[i]!;
      const dropFn = this.reg.dropFnName(item.ty);
      if (dropFn) out.push(`${indent}  ${dropFn}(ctx, &${item.cVar});`);
    }
    out.push(`${indent}  goto __triad_cleanup;`);
    out.push(`${indent}}`);
  }

  private emitGotoCleanup(out: string[], indent: string): void {
    this.usedCleanup = true;
    for (let i = this.activeTempCleanup.length - 1; i >= 0; i--) {
      const item = this.activeTempCleanup[i]!;
      const dropFn = this.reg.dropFnName(item.ty);
      if (dropFn) out.push(`${indent}${dropFn}(ctx, &${item.cVar});`);
    }
    out.push(`${indent}goto __triad_cleanup;`);
  }

  private emitLit(e: Extract<IrExpr, { readonly k: "lit" }>): string {
    switch (e.ty.k) {
      case "bool":
        return e.value ? "true" : "false";
      case "num":
        return formatNumLit(e.value as number | bigint, e.ty.name);
      case "strLitUnion": {
        const idx = e.ty.values.indexOf(String(e.value));
        return idx >= 0 ? `((uint32_t)${idx}u)` : "UINT32_MAX";
      }
      default:
        return "((uint8_t)0u)";
    }
  }

  private emitLValueAddr(e: IrExpr, out: string[], indent: string): string {
    switch (e.k) {
      case "var": {
        const slot = this.slotMap.get(e.slot)!;
        if ((slot.ty.k === "ref" || slot.ty.k === "mut") && slot.ty.inner.k !== "slice") {
          return `s_${e.slot}`;
        }
        return `(&s_${e.slot})`;
      }
      case "resourceBorrow":
        return `(&s_${e.slot}.val)`;
      case "ptrBorrow":
        return this.emitExpr(e, out, indent);
      case "fieldGet": {
        const base = this.emitLValueAddr(e.target, out, indent);
        const fname = unwrapBorrow(e.target.ty).k === "cstruct" ? e.field : cFieldName(e.field);
        return `(&(${base}->${fname}))`;
      }
      case "optionUnwrap": {
        const base = this.emitLValueAddr(e.target, out, indent);
        return `(&(${base}->val))`;
      }
      case "resultUnwrapOk": {
        const base = this.emitLValueAddr(e.target, out, indent);
        return `(&(${base}->u.ok))`;
      }
      case "resultUnwrapErr": {
        const base = this.emitLValueAddr(e.target, out, indent);
        return `(&(${base}->u.err))`;
      }
      case "taggedFieldGet": {
        const base = this.emitLValueAddr(e.target, out, indent);
        const u = unwrapBorrow(e.target.ty);
        const vIdx = u.k === "taggedUnion" ? u.variants.findIndex((v) => v.tag === e.tag) : 0;
        return `(&(${base}->u.v_${vIdx >= 0 ? vIdx : 0}.${cFieldName(e.field)}))`;
      }
      default: {
        if ((e.ty.k === "ref" || e.ty.k === "mut") && e.ty.inner.k !== "slice") {
          return this.emitExpr(e, out, indent);
        }
        const v = this.emitExpr(e, out, indent);
        const t = this.tmp("lv");
        out.push(`${indent}${this.reg.cValType(e.ty)} ${t} = ${v};`);
        return `(&${t})`;
      }
    }
  }

  private emitSliceArg(target: IrExpr, isVec: boolean, out: string[], indent: string): string {
    if (isVec) {
      const addr = this.emitLValueAddr(target, out, indent);
      const u = unwrapBorrow(target.ty);
      if (u.k !== "vec") throw new Error(`emit-c: expected vec for isVec slice op, got ${u.k}`);
      return `${this.reg.vecHelperPrefix(u)}_as_slice(${addr})`;
    }
    return this.emitExpr(target, out, indent);
  }

  private emitExpr(e: IrExpr, out: string[], indent: string): string {
    switch (e.k) {
      case "lit":
        return this.emitLit(e);

      case "var":
        return `s_${e.slot}`;

      case "move": {
        const t = this.tmp("mv");
        out.push(`${indent}${this.reg.cValType(e.ty)} ${t} = s_${e.slot};`);
        out.push(`${indent}triad_memset(&s_${e.slot}, 0, sizeof(s_${e.slot}));`);
        return t;
      }

      case "un": {
        const op = this.emitExpr(e.expr, out, indent);
        if (e.expr.ty.k === "never") return this.reg.cZeroInit(e.ty);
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
        const t = this.tmp("neg");
        out.push(
          `${indent}${this.reg.cValType(e.ty)} ${t} = triad_neg_${numName}(ctx, ${op}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
        );
        this.emitTrapCheck(out, indent);
        return t;
      }

      case "bin": {
        if (e.op === "&&" || e.op === "||") {
          const l = this.emitExpr(e.left, out, indent);
          if (e.left.ty.k === "never") return this.reg.cZeroInit(e.ty);
          const t = this.tmp("log");
          out.push(`${indent}bool ${t} = ${l};`);
          out.push(`${indent}if (${e.op === "&&" ? t : `!${t}`}) {`);
          const r = this.emitExpr(e.right, out, indent + "  ");
          if (e.right.ty.k !== "never") out.push(`${indent}  ${t} = ${r};`);
          out.push(`${indent}}`);
          return t;
        }

        const l = this.emitExpr(e.left, out, indent);
        if (e.left.ty.k === "never") return this.reg.cZeroInit(e.ty);
        if (e.right.ty.k === "never") out.push(`${indent}(void)(${l});`);
        const r = this.emitExpr(e.right, out, indent);
        if (e.right.ty.k === "never") return this.reg.cZeroInit(e.ty);
        if (e.op === "===" || e.op === "!==" || e.op === "<" || e.op === "<=" || e.op === ">" || e.op === ">=") {
          let lhs = l;
          if (lhs === r) {
            const tl = this.tmp("cmp");
            out.push(`${indent}${this.reg.cValType(unwrapBorrow(e.left.ty))} ${tl} = ${lhs};`);
            lhs = tl;
          }
          if (e.op === "===" || e.op === "!==") {
            return this.emitEquality(e.left.ty, lhs, r, e.op === "===");
          }
          return `(${lhs} ${e.op} ${r})`;
        }

        const opTy = e.left.ty;
        if (opTy.k === "num" && isFloatNum(opTy.name)) {
          if (e.op === "%") {
            return opTy.name === "f32" ? `fmodf(${l}, ${r})` : `fmod(${l}, ${r})`;
          }
          return `(${l} ${e.op} ${r})`;
        }

        const numName = opTy.k === "num" ? canonicalIntHelperName(opTy.name) : "i32";
        const isSigned = opTy.k === "num" ? isSignedIntNum(opTy.name) : true;
        return this.emitIntBinOp(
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
        const val = this.emitExpr(e.expr, out, indent);
        if (e.expr.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const fromNum: NumType = e.from.k === "num" ? e.from.name : e.to;
        if (!e.checked && (!isFloatNum(fromNum) || extractExactFloatLit(e.expr, e.from)?.kind === "int")) {
          return `((${cNumType(e.to)})(${val}))`;
        }
        const { expr, fallible } = emitCheckedCastCall(fromNum, e.to, val, e.pos.line, e.pos.col);
        if (!fallible) return expr;
        const t = this.tmp("cast");
        out.push(`${indent}${cNumType(e.to)} ${t} = ${expr};`);
        this.emitTrapCheck(out, indent);
        return t;
      }

      case "math": {
        const args: string[] = [];
        for (const a of e.args) {
          if (a.ty.k === "never") {
            for (const prev of args) out.push(`${indent}(void)(${prev});`);
          }
          args.push(this.emitExpr(a, out, indent));
          if (a.ty.k === "never") return this.reg.cZeroInit(e.ty);
        }
        switch (e.op) {
          case "abs":
            return `fabs(${args[0]!})`;
          case "sqrt":
            return `sqrt(${args[0]!})`;
          case "floor":
            return `floor(${args[0]!})`;
          case "ceil":
            return `ceil(${args[0]!})`;
          case "trunc":
            return `trunc(${args[0]!})`;
          case "round":
            return `triad_math_round(${args[0]!})`;
          case "sign":
            return `triad_math_sign(${args[0]!})`;
          case "fround":
            return `((float)(${args[0]!}))`;
          case "min": {
            if (args.length === 0) return "((double)INFINITY)";
            let acc = args[0]!;
            for (let i = 1; i < args.length; i++) acc = `triad_math_min2(${acc}, ${args[i]!})`;
            return acc;
          }
          case "max": {
            if (args.length === 0) return "(-(double)INFINITY)";
            let acc = args[0]!;
            for (let i = 1; i < args.length; i++) acc = `triad_math_max2(${acc}, ${args[i]!})`;
            return acc;
          }
          case "isFinite":
            return `(isfinite(${args[0]!}) != 0)`;
          case "isNaN":
            return `(isnan(${args[0]!}) != 0)`;
          case "isInteger": {
            const a0 = this.tmp("mi");
            out.push(`${indent}double ${a0} = ${args[0]!};`);
            return `(isfinite(${a0}) && trunc(${a0}) == ${a0})`;
          }
        }
      }

      case "cond": {
        const c = this.emitExpr(e.cond, out, indent);
        if (e.cond.ty.k === "never") return this.reg.cZeroInit(e.ty);
        if (isVoidOrNever(e.ty)) {
          out.push(`${indent}if ((bool)(${c})) {`);
          const tv = this.emitExpr(e.then, out, indent + "  ");
          if (!isVoidOrNever(e.then.ty)) out.push(`${indent}  (void)(${tv});`);
          out.push(`${indent}} else {`);
          const fv = this.emitExpr(e.else, out, indent + "  ");
          if (!isVoidOrNever(e.else.ty)) out.push(`${indent}  (void)(${fv});`);
          out.push(`${indent}}`);
          return "((uint8_t)0u)";
        }
        const t = this.tmp("cond");
        out.push(`${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.cZeroInit(e.ty)};`);
        out.push(`${indent}if ((bool)(${c})) {`);
        const tv = this.emitExpr(e.then, out, indent + "  ");
        if (e.then.ty.k !== "never") out.push(`${indent}  ${t} = ${tv};`);
        out.push(`${indent}} else {`);
        const fv = this.emitExpr(e.else, out, indent + "  ");
        if (e.else.ty.k !== "never") out.push(`${indent}  ${t} = ${fv};`);
        out.push(`${indent}}`);
        return t;
      }

      case "recordLit":
      case "ownedStructCreate": {
        const cleanupStart = this.activeTempCleanup.length;
        const evalFields: { readonly name: string; readonly val: string; readonly raw: IrExpr }[] = [];
        for (const f of e.fields) {
          if (f.value.ty.k === "never") {
            for (const ef of evalFields) out.push(`${indent}(void)(${ef.val});`);
          }
          const fv = this.emitExpr(f.value, out, indent);
          if (f.value.ty.k === "never") {
            this.activeTempCleanup.length = cleanupStart;
            return this.reg.cZeroInit(e.ty);
          }
          if (isOwnedStrictType(f.value.ty)) {
            const ft = this.tmp("fld");
            out.push(`${indent}${this.reg.cValType(f.value.ty)} ${ft} = ${fv};`);
            this.activeTempCleanup.push({ cVar: ft, ty: f.value.ty });
            evalFields.push({ name: f.name, val: ft, raw: f.value });
          } else {
            evalFields.push({ name: f.name, val: fv, raw: f.value });
          }
        }
        const t = this.tmp("rec");
        out.push(`${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.cZeroInit(e.ty)};`);
        if (e.ty.k === "taggedUnion") {
          const kindField = e.fields.find((f) => f.name === "kind");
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
        this.activeTempCleanup.length = cleanupStart;
        return t;
      }

      case "fieldGet": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const isCStruct = unwrapBorrow(e.target.ty).k === "cstruct";
        const fname = isCStruct ? e.field : cFieldName(e.field);
        const raw = isAddressablePlace(e.target)
          ? `(${this.emitLValueAddr(e.target, out, indent)}->${fname})`
          : `(${this.emitExpr(e.target, out, indent)}.${fname})`;
        if (isCStruct && e.ty.k === "num" && e.ty.name === "usize") {
          const t = this.tmp("csz");
          const line = e.pos?.line ?? 0;
          const col = e.pos?.col ?? 0;
          out.push(
            `${indent}uint32_t ${t} = triad_size_to_usize(ctx, (size_t)(${raw}), ${line}, ${col}, __triad_file);`,
          );
          this.emitTrapCheck(out, indent);
          return t;
        }
        return raw;
      }

      case "optionSome": {
        const v = this.emitExpr(e.value, out, indent);
        if (e.value.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const t = this.tmp("some");
        out.push(`${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.cZeroInit(e.ty)};`);
        out.push(`${indent}${t}.some = true;`);
        out.push(`${indent}${t}.val = ${v};`);
        return t;
      }

      case "optionNone":
        return this.reg.cZeroInit(e.ty);

      case "optionIsSome": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return "false";
        }
        if (isAddressablePlace(e.target)) {
          return `(${this.emitLValueAddr(e.target, out, indent)}->some)`;
        }
        return `(${this.emitExpr(e.target, out, indent)}.some)`;
      }

      case "optionUnwrap": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        if (isAddressablePlace(e.target)) {
          return `(${this.emitLValueAddr(e.target, out, indent)}->val)`;
        }
        return `(${this.emitExpr(e.target, out, indent)}.val)`;
      }

      case "resultOk": {
        const v = this.emitExpr(e.value, out, indent);
        if (e.value.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const t = this.tmp("ok");
        out.push(`${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.cZeroInit(e.ty)};`);
        out.push(`${indent}${t}.tag = 1u;`);
        out.push(`${indent}${t}.u.ok = ${v};`);
        return t;
      }

      case "resultErr": {
        const v = this.emitExpr(e.error, out, indent);
        if (e.error.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const t = this.tmp("err");
        out.push(`${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.cZeroInit(e.ty)};`);
        out.push(`${indent}${t}.tag = 2u;`);
        out.push(`${indent}${t}.u.err = ${v};`);
        return t;
      }

      case "resultIsOk": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return "false";
        }
        if (isAddressablePlace(e.target)) {
          return `(${this.emitLValueAddr(e.target, out, indent)}->tag == 1u)`;
        }
        return `(${this.emitExpr(e.target, out, indent)}.tag == 1u)`;
      }

      case "resultUnwrapOk": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        if (isAddressablePlace(e.target)) {
          return `(${this.emitLValueAddr(e.target, out, indent)}->u.ok)`;
        }
        return `(${this.emitExpr(e.target, out, indent)}.u.ok)`;
      }

      case "resultUnwrapErr": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        if (isAddressablePlace(e.target)) {
          return `(${this.emitLValueAddr(e.target, out, indent)}->u.err)`;
        }
        return `(${this.emitExpr(e.target, out, indent)}.u.err)`;
      }

      case "taggedKind": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const rawTag = isAddressablePlace(e.target)
          ? `(${this.emitLValueAddr(e.target, out, indent)}->tag)`
          : `(${this.emitExpr(e.target, out, indent)}.tag)`;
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
          const tTag = this.tmp("kt");
          const tRes = this.tmp("kr");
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

      case "taggedFieldGet": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const u = unwrapBorrow(e.target.ty);
        const vIdx = u.k === "taggedUnion" ? u.variants.findIndex((v) => v.tag === e.tag) : 0;
        const idx = vIdx >= 0 ? vIdx : 0;
        if (isAddressablePlace(e.target)) {
          return `(${this.emitLValueAddr(e.target, out, indent)}->u.v_${idx}.${cFieldName(e.field)})`;
        }
        return `(${this.emitExpr(e.target, out, indent)}.u.v_${idx}.${cFieldName(e.field)})`;
      }

      case "vecCreate": {
        const cap = this.emitExpr(e.cap, out, indent);
        if (e.cap.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const vecTy = e.ty as Extract<StrictType, { readonly k: "vec" }>;
        const t = this.tmp("vec");
        out.push(
          `${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.vecHelperPrefix(vecTy)}_create(ctx, ${cap}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
        );
        this.emitTrapCheck(out, indent);
        return t;
      }

      case "vecFilled": {
        const len = this.emitExpr(e.len, out, indent);
        if (e.len.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const vecTy = e.ty as Extract<StrictType, { readonly k: "vec" }>;
        if (isAllBitsZeroIrExpr(e.value)) {
          const t = this.tmp("vec");
          out.push(
            `${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.vecHelperPrefix(vecTy)}_filled_zero(ctx, ${len}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
          );
          this.emitTrapCheck(out, indent);
          return t;
        }
        if (e.value.ty.k === "never") out.push(`${indent}(void)(${len});`);
        const val = this.emitExpr(e.value, out, indent);
        if (e.value.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const t = this.tmp("vec");
        out.push(
          `${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.vecHelperPrefix(vecTy)}_filled(ctx, ${len}, ${val}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
        );
        this.emitTrapCheck(out, indent);
        return t;
      }

      case "vecPop": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const addr = this.emitLValueAddr(e.target, out, indent);
        const vecTy = unwrapBorrow(e.target.ty) as Extract<StrictType, { readonly k: "vec" }>;
        const t = this.tmp("pop");
        out.push(`${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.vecHelperPrefix(vecTy)}_pop(${addr});`);
        return t;
      }

      case "vecTryPush": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return "false";
        }
        const addr = this.emitLValueAddr(e.target, out, indent);
        if (e.value.ty.k === "never") out.push(`${indent}(void)(${addr});`);
        const val = this.emitExpr(e.value, out, indent);
        if (e.value.ty.k === "never") return "false";
        const vecTy = unwrapBorrow(e.target.ty) as Extract<StrictType, { readonly k: "vec" }>;
        const t = this.tmp("tpush");
        out.push(`${indent}bool ${t} = ${this.reg.vecHelperPrefix(vecTy)}_try_push(${addr}, ${val});`);
        return t;
      }

      case "vecSwapRemove": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const addr = this.emitLValueAddr(e.target, out, indent);
        if (e.index.ty.k === "never") out.push(`${indent}(void)(${addr});`);
        const idx = this.emitExpr(e.index, out, indent);
        if (e.index.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const vecTy = unwrapBorrow(e.target.ty) as Extract<StrictType, { readonly k: "vec" }>;
        const t = this.tmp("srem");
        out.push(
          `${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.vecHelperPrefix(vecTy)}_swap_remove(ctx, ${addr}, ${idx}, ${e.checked ? "true" : "false"}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
        );
        if (e.checked) this.emitTrapCheck(out, indent);
        return t;
      }

      case "sliceGet": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const sl = this.emitSliceArg(e.target, e.isVec, out, indent);
        if (e.index.ty.k === "never") out.push(`${indent}(void)(${sl});`);
        const idx = this.emitExpr(e.index, out, indent);
        if (e.index.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const u = unwrapBorrow(e.target.ty);
        const slTy = u.k === "vec" ? sliceT(u.elem) : u;
        const pfx = this.reg.sliceHelperPrefix(slTy as Extract<StrictType, { readonly k: "slice" }>);
        const t = this.tmp("sget");
        out.push(
          `${indent}${this.reg.cValType(e.ty)} ${t} = ${pfx}_get(ctx, ${sl}, ${idx}, ${e.checked ? "true" : "false"}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
        );
        if (e.checked) this.emitTrapCheck(out, indent);
        return t;
      }

      case "borrowSlice": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const sl = this.emitSliceArg(e.target, e.isVec, out, indent);
        if (e.start.ty.k === "never") out.push(`${indent}(void)(${sl});`);
        const start = this.emitExpr(e.start, out, indent);
        if (e.start.ty.k === "never") return this.reg.cZeroInit(e.ty);
        if (e.end.ty.k === "never") {
          out.push(`${indent}(void)(${sl});`);
          out.push(`${indent}(void)(${start});`);
        }
        const end = this.emitExpr(e.end, out, indent);
        if (e.end.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const slTy = e.ty as Extract<StrictType, { readonly k: "slice" }>;
        const pfx = this.reg.sliceHelperPrefix(slTy);
        const t = this.tmp("bsl");
        out.push(
          `${indent}${this.reg.cValType(e.ty)} ${t} = ${pfx}_borrow(ctx, ${sl}, ${start}, ${end}, ${e.checked ? "true" : "false"}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
        );
        if (e.checked) this.emitTrapCheck(out, indent);
        return t;
      }

      case "poolCreate": {
        const cap = this.emitExpr(e.cap, out, indent);
        if (e.cap.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const poolTy = e.ty as Extract<StrictType, { readonly k: "pool" }>;
        const t = this.tmp("pool");
        out.push(
          `${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.poolHelperPrefix(poolTy)}_create(ctx, ${cap}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
        );
        this.emitTrapCheck(out, indent);
        return t;
      }

      case "poolInsert": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const addr = this.emitLValueAddr(e.target, out, indent);
        if (e.value.ty.k === "never") out.push(`${indent}(void)(${addr});`);
        const val = this.emitExpr(e.value, out, indent);
        if (e.value.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const poolTy = unwrapBorrow(e.target.ty) as Extract<StrictType, { readonly k: "pool" }>;
        const t = this.tmp("pins");
        out.push(`${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.poolHelperPrefix(poolTy)}_insert(${addr}, ${val});`);
        return t;
      }

      case "poolGet": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const addr = this.emitLValueAddr(e.target, out, indent);
        if (e.handle.ty.k === "never") out.push(`${indent}(void)(${addr});`);
        const h = this.emitExpr(e.handle, out, indent);
        if (e.handle.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const poolTy = unwrapBorrow(e.target.ty) as Extract<StrictType, { readonly k: "pool" }>;
        const t = this.tmp("pget");
        out.push(
          `${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.poolHelperPrefix(poolTy)}_get(ctx, ${addr}, ${h}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
        );
        this.emitTrapCheck(out, indent);
        return t;
      }

      case "poolRemove": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const addr = this.emitLValueAddr(e.target, out, indent);
        if (e.handle.ty.k === "never") out.push(`${indent}(void)(${addr});`);
        const h = this.emitExpr(e.handle, out, indent);
        if (e.handle.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const poolTy = unwrapBorrow(e.target.ty) as Extract<StrictType, { readonly k: "pool" }>;
        const t = this.tmp("prem");
        out.push(
          `${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.poolHelperPrefix(poolTy)}_remove(ctx, ${addr}, ${h}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
        );
        this.emitTrapCheck(out, indent);
        return t;
      }

      case "poolHas": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return "false";
        }
        const addr = this.emitLValueAddr(e.target, out, indent);
        if (e.handle.ty.k === "never") out.push(`${indent}(void)(${addr});`);
        const h = this.emitExpr(e.handle, out, indent);
        if (e.handle.ty.k === "never") return "false";
        const poolTy = unwrapBorrow(e.target.ty) as Extract<StrictType, { readonly k: "pool" }>;
        return `${this.reg.poolHelperPrefix(poolTy)}_has(${addr}, ${h})`;
      }

      case "poolFirstHandle": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const addr = this.emitLValueAddr(e.target, out, indent);
        const poolTy = unwrapBorrow(e.target.ty) as Extract<StrictType, { readonly k: "pool" }>;
        const t = this.tmp("pfh");
        out.push(
          `${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.poolHelperPrefix(poolTy)}_first_handle(${addr});`,
        );
        return t;
      }

      case "poolNextHandle": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const addr = this.emitLValueAddr(e.target, out, indent);
        if (e.handle.ty.k === "never") out.push(`${indent}(void)(${addr});`);
        const h = this.emitExpr(e.handle, out, indent);
        if (e.handle.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const poolTy = unwrapBorrow(e.target.ty) as Extract<StrictType, { readonly k: "pool" }>;
        const t = this.tmp("pnh");
        out.push(
          `${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.poolHelperPrefix(poolTy)}_next_handle(ctx, ${addr}, ${h}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
        );
        this.emitTrapCheck(out, indent);
        return t;
      }

      case "arenaCreate": {
        const bytes = this.emitExpr(e.bytes, out, indent);
        if (e.bytes.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const t = this.tmp("ar");
        out.push(
          `${indent}triad_arena ${t} = triad_arena_create(ctx, ${bytes}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
        );
        this.emitTrapCheck(out, indent);
        return t;
      }

      case "arenaAlloc": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const addr = this.emitLValueAddr(e.target, out, indent);
        if (e.len.ty.k === "never") out.push(`${indent}(void)(${addr});`);
        const len = this.emitExpr(e.len, out, indent);
        if (e.len.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const elem =
          e.ty.k === "option" && e.ty.inner.k === "arenaBuf"
            ? e.ty.inner.elem
            : e.ty.k === "arenaBuf"
              ? e.ty.elem
              : e.init.ty;
        if (isAllBitsZeroIrExpr(e.init)) {
          const t = this.tmp("abuf");
          out.push(
            `${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.arenaAllocFnName(elem)}_zero(${addr}, ${len});`,
          );
          return t;
        }
        if (e.init.ty.k === "never") {
          out.push(`${indent}(void)(${addr});`);
          out.push(`${indent}(void)(${len});`);
        }
        const init = this.emitExpr(e.init, out, indent);
        if (e.init.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const t = this.tmp("abuf");
        out.push(
          `${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.arenaAllocFnName(elem)}(${addr}, ${len}, ${init});`,
        );
        return t;
      }

      case "arenaView": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const addr = this.emitLValueAddr(e.target, out, indent);
        if (e.buf.ty.k === "never") out.push(`${indent}(void)(${addr});`);
        const buf = this.emitExpr(e.buf, out, indent);
        if (e.buf.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const elem = e.ty.k === "slice" ? e.ty.elem : e.ty;
        const t = this.tmp("avw");
        out.push(
          `${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.arenaViewFnName(elem)}(ctx, ${addr}, ${buf}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
        );
        this.emitTrapCheck(out, indent);
        return t;
      }

      case "arenaMark": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const addr = this.emitLValueAddr(e.target, out, indent);
        const t = this.tmp("amrk");
        out.push(`${indent}${this.reg.cValType(e.ty)} ${t} = triad_arena_mark(${addr});`);
        return t;
      }

      case "ringCreate": {
        const cap = this.emitExpr(e.cap, out, indent);
        if (e.cap.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const rec = e.ty as Extract<StrictType, { readonly k: "record" }>;
        const txTy = rec.fields.find((f) => f.name === "tx")!.type as Extract<StrictType, { readonly k: "ringTx" }>;
        const pfx = this.reg.ringTxHelperPrefix(txTy);
        const t = this.tmp("ring");
        out.push(
          `${indent}${this.reg.cValType(e.ty)} ${t} = ${pfx}_create_pair(ctx, ${cap}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
        );
        this.emitTrapCheck(out, indent);
        return t;
      }

      case "ringPush": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return "false";
        }
        const addr = this.emitLValueAddr(e.target, out, indent);
        const val = this.emitExpr(e.value, out, indent);
        if (e.value.ty.k === "never") return "false";
        const txTy = unwrapBorrow(e.target.ty) as Extract<StrictType, { readonly k: "ringTx" }>;
        const pfx = this.reg.ringTxHelperPrefix(txTy);
        const t = this.tmp("rpush");
        out.push(`${indent}bool ${t} = ${pfx}_push(${addr}, ${val});`);
        return t;
      }

      case "ringPop": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const addr = this.emitLValueAddr(e.target, out, indent);
        const rxTy = unwrapBorrow(e.target.ty) as Extract<StrictType, { readonly k: "ringRx" }>;
        const pfx = this.reg.ringRxHelperPrefix(rxTy);
        const t = this.tmp("rpop");
        out.push(`${indent}${this.reg.cValType(e.ty)} ${t} = ${pfx}_pop(${addr});`);
        return t;
      }

      case "containerProp": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const u = unwrapBorrow(e.target.ty);
        if (u.k === "slice" || u.k === "arenaBuf") {
          const val = isAddressablePlace(e.target)
            ? `(${this.emitLValueAddr(e.target, out, indent)}->len)`
            : `(${this.emitExpr(e.target, out, indent)}.len)`;
          return val;
        }
        const addr = this.emitLValueAddr(e.target, out, indent);
        if (u.k === "ringTx") return `${this.reg.ringTxHelperPrefix(u)}_cap(${addr})`;
        if (u.k === "ringRx") return `${this.reg.ringRxHelperPrefix(u)}_cap(${addr})`;
        if (e.prop === "length") return `(${addr}->len)`;
        if (e.prop === "capacity") return `(${addr}->cap)`;
        if (e.prop === "used") return `(${addr}->offset)`;
        return `(${addr}->cap - ${addr}->offset)`;
      }

      case "panic": {
        out.push(
          `${indent}triad_set_trap(ctx, 6, ${e.pos.line}, ${e.pos.col}, ${cStringLiteral(e.message)}, __triad_file);`,
        );
        this.emitGotoCleanup(out, indent);
        return "((uint8_t)0u)";
      }

      case "call": {
        const callee = this.fnByName.get(e.fn);
        const cleanupStart = this.activeTempCleanup.length;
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
            this.emitExpr(a.expr, out, indent);
            this.activeTempCleanup.length = cleanupStart;
            return this.reg.cZeroInit(e.ty);
          }
          if (a.asSlice) {
            const slExpr = this.emitSliceArg(a.expr, true, out, indent);
            const slTy = sliceT((uArg as Extract<StrictType, { readonly k: "vec" }>).elem);
            const t = this.tmp("arg");
            out.push(`${indent}${this.reg.cValType(slTy)} ${t} = ${slExpr};`);
            argVars.push({
              expr: t,
              isSliceVal: true,
              isVecPtr: false,
              elemCName: this.reg.cValType((uArg as Extract<StrictType, { readonly k: "vec" }>).elem),
            });
          } else if (a.mode === "ref" || a.mode === "mut") {
            if (uArg.k === "slice") {
              const sv = this.emitExpr(a.expr, out, indent);
              const t = this.tmp("arg");
              out.push(`${indent}${this.reg.cValType(uArg)} ${t} = ${sv};`);
              argVars.push({
                expr: t,
                isSliceVal: true,
                isVecPtr: false,
                elemCName: this.reg.cValType(uArg.elem),
              });
            } else {
              const addr = this.emitLValueAddr(a.expr, out, indent);
              const cPtrTy = pTy ? this.reg.cValType(pTy) : `${a.mode === "ref" ? "const " : ""}${this.reg.cValType(uArg)} *`;
              const t = this.tmp("arg");
              out.push(`${indent}${cPtrTy} ${t} = ${addr};`);
              argVars.push({
                expr: t,
                isSliceVal: false,
                isVecPtr: uArg.k === "vec",
                ...(uArg.k === "vec" ? { elemCName: this.reg.cValType(uArg.elem) } : {}),
              });
            }
          } else {
            const v = this.emitExpr(a.expr, out, indent);
            const argTy = pTy ?? a.expr.ty;
            const t = this.tmp("arg");
            out.push(`${indent}${this.reg.cValType(argTy)} ${t} = ${v};`);
            if (a.mode === "move" && isOwnedStrictType(argTy)) {
              this.activeTempCleanup.push({ cVar: t, ty: argTy });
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
                out.push(`${indent}if (triad_ranges_overlap(${aPtr}, ${aBytes}, ${bPtr}, ${bBytes})) {`);
                out.push(
                  `${indent}  triad_set_trap(ctx, 13, ${trapPos.line}, ${trapPos.col}, "overlapping slice arguments", __triad_file);`,
                );
                this.emitGotoCleanup(out, indent + "  ");
                out.push(`${indent}}`);
              }
            }
          }
        }

        // Ownership of moved args transfers to callee upon entry.
        this.activeTempCleanup.length = cleanupStart;

        const callArgs = ["ctx", ...argVars.map((a) => a.expr)].join(", ");
        const cCallee = cFnName(e.fn);
        if (isVoidOrNever(e.ty)) {
          out.push(`${indent}${cCallee}(${callArgs});`);
          this.emitTrapCheck(out, indent);
          return "((uint8_t)0u)";
        }
        const tRes = this.tmp("call");
        out.push(`${indent}${this.reg.cValType(e.ty)} ${tRes} = ${cCallee}(${callArgs});`);
        this.emitTrapCheck(out, indent);
        return tRes;
      }

      case "cConst": {
        if (e.ty.k === "num" && e.ty.name === "usize") {
          const t = this.tmp("cconst");
          out.push(
            `${indent}uint32_t ${t} = triad_size_to_usize(ctx, (size_t)(${e.cName}), ${e.pos.line}, ${e.pos.col}, __triad_file);`,
          );
          this.emitTrapCheck(out, indent);
          return t;
        }
        if (e.ty.k === "bool") {
          return `((bool)((${e.cName}) != 0))`;
        }
        return `((${this.reg.cValType(e.ty)})(${e.cName}))`;
      }

      case "cCall": {
        const cArgs: string[] = [];
        for (let i = 0; i < e.args.length; i++) {
          const a = e.args[i]!;
          if (a.ty.k === "never") {
            for (const prev of cArgs) out.push(`${indent}(void)(${prev});`);
            this.emitExpr(a, out, indent);
            return this.reg.cZeroInit(e.ty);
          }
          const av = this.emitExpr(a, out, indent);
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
          this.emitTrapCheck(out, indent);
          return "((uint8_t)0u)";
        }
        if (e.ty.k === "num" && e.ty.name === "usize") {
          const tSz = this.tmp("csz");
          const tRes = this.tmp("cres");
          out.push(`${indent}size_t ${tSz} = (size_t)(${callExpr});`);
          out.push(`${indent}TRIAD_POLL_EXTERNAL_TRAP(ctx);`);
          this.emitTrapCheck(out, indent);
          out.push(
            `${indent}uint32_t ${tRes} = triad_size_to_usize(ctx, ${tSz}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
          );
          this.emitTrapCheck(out, indent);
          return tRes;
        }
        const tRes = this.tmp("cres");
        out.push(`${indent}${this.reg.cValType(e.ty)} ${tRes} = (${this.reg.cValType(e.ty)})(${callExpr});`);
        out.push(`${indent}TRIAD_POLL_EXTERNAL_TRAP(ctx);`);
        this.emitTrapCheck(out, indent);
        return tRes;
      }

      case "cStructLit": {
        const evalFields: { readonly name: string; readonly fieldTy: StrictType; readonly val: string }[] = [];
        for (const f of e.fields) {
          if (f.value.ty.k === "never") {
            for (const ef of evalFields) out.push(`${indent}(void)(${ef.val});`);
          }
          const fv = this.emitExpr(f.value, out, indent);
          if (f.value.ty.k === "never") return this.reg.cZeroInit(e.ty);
          evalFields.push({ name: f.name, fieldTy: f.fieldTy, val: fv });
        }
        const t = this.tmp("cs");
        out.push(`${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.cZeroInit(e.ty)};`);
        for (const ef of evalFields) {
          const rhs =
            ef.fieldTy.k === "num" && ef.fieldTy.name === "usize" ? `((size_t)(${ef.val}))` : ef.val;
          out.push(`${indent}${t}.${ef.name} = ${rhs};`);
        }
        return t;
      }

      case "cfn":
        return `((${this.reg.cValType(e.ty)})${e.wrapperName})`;

      case "ptrBox": {
        const valTy = e.ty.k === "ptr" ? e.ty.inner : e.value.ty;
        const valC = this.reg.cValType(valTy);
        const ptrC = this.reg.cValType(e.ty);
        const v = this.emitExpr(e.value, out, indent);
        if (e.value.ty.k === "never") return "NULL";
        const cleanupStart = this.activeTempCleanup.length;
        const tVal = this.tmp("boxv");
        out.push(`${indent}${valC} ${tVal} = ${v};`);
        if (isOwnedStrictType(valTy)) {
          this.activeTempCleanup.push({ cVar: tVal, ty: valTy });
        }
        out.push(
          `${indent}if (!triad_ctx_check_budget_alloc(ctx, (uint64_t)sizeof(${valC}), ${e.pos.line}, ${e.pos.col}, __triad_file)) {`,
        );
        this.emitGotoCleanup(out, indent + "  ");
        out.push(`${indent}}`);
        const tPtr = this.tmp("boxp");
        out.push(`${indent}${ptrC} ${tPtr} = (${ptrC})triad_malloc(sizeof(${valC}));`);
        out.push(`${indent}if (!${tPtr}) {`);
        out.push(
          `${indent}  triad_set_trap(ctx, 6, ${e.pos.line}, ${e.pos.col}, "out of memory", __triad_file);`,
        );
        this.emitGotoCleanup(out, indent + "  ");
        out.push(`${indent}}`);
        out.push(
          `${indent}triad_ctx_on_alloc(ctx, (void *)${tPtr}, (uint64_t)sizeof(${valC}), __triad_file, ${e.pos.line}, ${e.pos.col});`,
        );
        out.push(`${indent}*${tPtr} = ${tVal};`);
        this.activeTempCleanup.length = cleanupStart;
        return tPtr;
      }

      case "ptrNull":
        return `((${this.reg.cValType(e.ty)})NULL)`;

      case "ptrSizeOf": {
        const t = this.tmp("sz");
        out.push(
          `${indent}uint32_t ${t} = triad_size_to_usize(ctx, sizeof(${this.reg.cValType(e.targetTy)}), ${e.pos.line}, ${e.pos.col}, __triad_file);`,
        );
        this.emitTrapCheck(out, indent);
        return t;
      }

      case "ptrIsNull": {
        const p = this.emitExpr(e.target, out, indent);
        if (e.target.ty.k === "never") return "false";
        return `((${p}) == NULL)`;
      }

      case "ptrCast": {
        const p = this.emitExpr(e.target, out, indent);
        if (e.target.ty.k === "never") return "NULL";
        const isConst = e.ty.k === "ptr" && e.ty.isConst;
        return `((${this.reg.cValType(e.ty)})(${isConst ? "const void *" : "void *"})(${p}))`;
      }

      case "ptrRead": {
        const p = this.emitExpr(e.target, out, indent);
        if (e.target.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const tP = this.tmp("prp");
        out.push(`${indent}${this.reg.cValType(e.target.ty)} ${tP} = ${p};`);
        out.push(`${indent}if (!${tP}) {`);
        out.push(
          `${indent}  triad_set_trap(ctx, 15, ${e.pos.line}, ${e.pos.col}, "null pointer dereference in read", __triad_file);`,
        );
        this.emitGotoCleanup(out, indent + "  ");
        out.push(`${indent}}`);
        const tV = this.tmp("prv");
        out.push(`${indent}${this.reg.cValType(e.ty)} ${tV} = *${tP};`);
        return tV;
      }

      case "ptrOffset": {
        const p = this.emitExpr(e.target, out, indent);
        if (e.target.ty.k === "never") return "NULL";
        if (e.count.ty.k === "never") out.push(`${indent}(void)(${p});`);
        const cnt = this.emitExpr(e.count, out, indent);
        if (e.count.ty.k === "never") return "NULL";
        const tP = this.tmp("pop");
        out.push(`${indent}${this.reg.cValType(e.ty)} ${tP} = ${p};`);
        out.push(`${indent}if (!${tP}) {`);
        out.push(
          `${indent}  triad_set_trap(ctx, 15, ${e.pos.line}, ${e.pos.col}, "null pointer arithmetic in offset", __triad_file);`,
        );
        this.emitGotoCleanup(out, indent + "  ");
        out.push(`${indent}}`);
        return `(${tP} + (size_t)(${cnt}))`;
      }

      case "ptrSlice": {
        const p = this.emitExpr(e.target, out, indent);
        if (e.target.ty.k === "never") return this.reg.cZeroInit(e.ty);
        if (e.len.ty.k === "never") out.push(`${indent}(void)(${p});`);
        const len = this.emitExpr(e.len, out, indent);
        if (e.len.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const tP = this.tmp("psp");
        const tL = this.tmp("psl");
        const isConst = e.target.ty.k === "ptr" && e.target.ty.isConst;
        const elemC = this.reg.cValType(e.ty.k === "slice" ? e.ty.elem : e.ty);
        out.push(`${indent}${this.reg.cValType(e.target.ty)} ${tP} = ${p};`);
        out.push(`${indent}uint32_t ${tL} = ${len};`);
        out.push(`${indent}if (!${tP} && ${tL} > 0u) {`);
        out.push(
          `${indent}  triad_set_trap(ctx, 15, ${e.pos.line}, ${e.pos.col}, "null pointer in slice", __triad_file);`,
        );
        this.emitGotoCleanup(out, indent + "  ");
        out.push(`${indent}}`);
        return `((${this.reg.cValType(e.ty)}){ (${elemC} *)(${isConst ? "const void *" : "void *"})${tP}, ${tL} })`;
      }

      case "ptrBorrow": {
        const p = this.emitExpr(e.target, out, indent);
        if (e.target.ty.k === "never") return "NULL";
        const tP = this.tmp("pbp");
        out.push(`${indent}${this.reg.cValType(e.target.ty)} ${tP} = ${p};`);
        out.push(`${indent}if (!${tP}) {`);
        out.push(
          `${indent}  triad_set_trap(ctx, 15, ${e.pos.line}, ${e.pos.col}, "null pointer dereference in borrow", __triad_file);`,
        );
        this.emitGotoCleanup(out, indent + "  ");
        out.push(`${indent}}`);
        return tP;
      }

      case "ptrUnbox": {
        const p = this.emitExpr(e.target, out, indent);
        if (e.target.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const tP = this.tmp("ubp");
        const valC = this.reg.cValType(e.ty);
        out.push(`${indent}${this.reg.cValType(e.target.ty)} ${tP} = ${p};`);
        out.push(`${indent}if (!${tP}) {`);
        out.push(
          `${indent}  triad_set_trap(ctx, 15, ${e.pos.line}, ${e.pos.col}, "null pointer dereference in unbox", __triad_file);`,
        );
        this.emitGotoCleanup(out, indent + "  ");
        out.push(`${indent}}`);
        const tV = this.tmp("ubv");
        out.push(`${indent}${valC} ${tV} = *${tP};`);
        out.push(`${indent}triad_ctx_on_free(ctx, (void *)${tP}, (uint64_t)sizeof(${valC}));`);
        out.push(`${indent}triad_free((void *)${tP});`);
        return tV;
      }

      case "cHandleCreate": {
        const p = this.emitExpr(e.ptr, out, indent);
        if (e.ptr.ty.k === "never") return this.reg.cZeroInit(e.ty);
        return `((${this.reg.cValType(e.ty)}){ .ptr = ${p} })`;
      }

      case "cHandleGet": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return "NULL";
        }
        if (isAddressablePlace(e.target)) {
          return `(${this.emitLValueAddr(e.target, out, indent)}->ptr)`;
        }
        return `(${this.emitExpr(e.target, out, indent)}.ptr)`;
      }

      case "resourceBorrow":
      case "resourceGet":
        return `(s_${e.slot}.val)`;

      case "resourceTake": {
        const t = this.tmp("rtk");
        out.push(`${indent}${this.reg.cValType(e.ty)} ${t} = s_${e.slot}.val;`);
        out.push(`${indent}s_${e.slot}.active = false;`);
        out.push(`${indent}triad_memset(&s_${e.slot}.val, 0, sizeof(s_${e.slot}.val));`);
        return t;
      }
    }
  }

  private emitEquality(ty: StrictType, l: string, r: string, isEq: boolean): string {
    const u = unwrapBorrow(ty);
    if (u.k === "handle") {
      const cmp = `(${l}.pool_id == ${r}.pool_id && ${l}.index == ${r}.index && ${l}.gen == ${r}.gen)`;
      return isEq ? cmp : `(!${cmp})`;
    }
    if (u.k === "arenaBuf") {
      const cmp = `(${l}.arena_id == ${r}.arena_id && ${l}.offset == ${r}.offset && ${l}.len == ${r}.len && ${l}.depth == ${r}.depth && ${l}.gen == ${r}.gen)`;
      return isEq ? cmp : `(!${cmp})`;
    }
    if (u.k === "arenaMark") {
      const cmp = `(${l}.arena_id == ${r}.arena_id && ${l}.offset == ${r}.offset && ${l}.depth == ${r}.depth && ${l}.gen == ${r}.gen)`;
      return isEq ? cmp : `(!${cmp})`;
    }
    return `(${l} ${isEq ? "==" : "!="} ${r})`;
  }

  private emitIntBinOp(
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
      const t = this.tmp("op");
      out.push(
        `${indent}${this.reg.cValType(resTy)} ${t} = triad_${helper}_${numName}(ctx, ${l}, ${r}, ${line}, ${col}, __triad_file);`,
      );
      this.emitTrapCheck(out, indent);
      return t;
    };
    switch (op) {
      case "+":
        return checked ? emitFallible("add") : `triad_wrap_add_${numName}(${l}, ${r})`;
      case "-":
        return checked ? emitFallible("sub") : `triad_wrap_sub_${numName}(${l}, ${r})`;
      case "*":
        return checked ? emitFallible("mul") : `triad_wrap_mul_${numName}(${l}, ${r})`;
      case "wrapAdd":
        return `triad_wrap_add_${numName}(${l}, ${r})`;
      case "wrapSub":
        return `triad_wrap_sub_${numName}(${l}, ${r})`;
      case "wrapMul":
        return `triad_wrap_mul_${numName}(${l}, ${r})`;
      case "divTrunc":
      case "/":
        return checked ? emitFallible("div") : `triad_div_unchecked_${numName}(${l}, ${r})`;
      case "rem":
      case "%":
        if (checked) return emitFallible("rem");
        if (isSigned) {
          return noMinDivOverflow
            ? `triad_rem_raw_unchecked_${numName}(${l}, ${r})`
            : `triad_rem_safe_unchecked_${numName}(${l}, ${r})`;
        }
        return `triad_rem_unchecked_${numName}(${l}, ${r})`;
      case "<<":
        return checked ? emitFallible("shl") : `triad_shl_unchecked_${numName}(${l}, ${r})`;
      case ">>":
        return checked ? emitFallible("shr") : `triad_shr_unchecked_${numName}(${l}, ${r})`;
      case ">>>":
        return checked ? emitFallible("ushr") : `triad_ushr_unchecked_${numName}(${l}, ${r})`;
      case "&":
        return `triad_bitand_${numName}(${l}, ${r})`;
      case "|":
        return `triad_bitor_${numName}(${l}, ${r})`;
      case "^":
        return `triad_bitxor_${numName}(${l}, ${r})`;
      default:
        return `(${l} ${op} ${r})`;
    }
  }

  private emitDrop(d: IrDropStmt, out: string[], indent: string): void {
    if (d.k === "resourceDrop") {
      const rv = this.tmp("rv");
      const cd = this.tmp("cd");
      const sl = this.tmp("sl");
      out.push(`${indent}if (s_${d.slot}.active) {`);
      out.push(`${indent}  s_${d.slot}.active = false;`);
      out.push(`${indent}  ${this.reg.cValType(d.valTy)} ${rv} = s_${d.slot}.val;`);
      out.push(`${indent}  triad_memset(&s_${d.slot}.val, 0, sizeof(s_${d.slot}.val));`);
      let rc = "";
      if (d.ctxTy) {
        rc = this.tmp("rc");
        out.push(`${indent}  ${this.reg.cValType(d.ctxTy)} ${rc} = s_${d.slot}.ctx;`);
        out.push(`${indent}  triad_memset(&s_${d.slot}.ctx, 0, sizeof(s_${d.slot}.ctx));`);
      }
      // Grant bounded call-depth/stack headroom once at top-level cleanup entry so normal-exit
      // Resource cleanup at call_depth == TRIAD_MAX_CALL_DEPTH still runs while recursive cleanups still trap T006.
      out.push(`${indent}  uint32_t ${cd} = ctx->call_depth;`);
      out.push(`${indent}  uintptr_t ${sl} = ctx->stack_limit;`);
      out.push(`${indent}  if (ctx->cleanup_depth == 0u) {`);
      out.push(`${indent}    if (ctx->call_depth > TRIAD_MAX_CALL_DEPTH - 256u) ctx->call_depth = TRIAD_MAX_CALL_DEPTH - 256u;`);
      out.push(`${indent}    if (ctx->stack_limit > ctx->stack_base) ctx->stack_limit = ctx->stack_base + (ctx->stack_limit - ctx->stack_base) / 2u;`);
      out.push(`${indent}  }`);
      out.push(`${indent}  ctx->cleanup_depth++;`);
      if (d.ctxTy) {
        out.push(`${indent}  ${cFnName(d.cleanupFn)}(ctx, ${rc}, ${rv});`);
      } else {
        out.push(`${indent}  ${cFnName(d.cleanupFn)}(ctx, ${rv});`);
      }
      out.push(`${indent}  ctx->cleanup_depth--;`);
      out.push(`${indent}  ctx->call_depth = ${cd};`);
      out.push(`${indent}  ctx->stack_limit = ${sl};`);
      this.emitTrapCheck(out, indent + "  ");
      out.push(`${indent}}`);
      return;
    }
    const dropFn = this.reg.dropFnName(d.ty);
    if (!dropFn) return;
    if (d.k === "drop") {
      out.push(`${indent}${dropFn}(ctx, &s_${d.slot});`);
    } else {
      const addr = this.emitLValueAddr(d.target, out, indent);
      out.push(`${indent}${dropFn}(ctx, &(${addr}->${cFieldName(d.field)}));`);
    }
  }

  private emitInvariants(invs: readonly IrLoopInvariant[] | undefined, out: string[], indent: string): void {
    if (!invs || invs.length === 0) return;
    for (const inv of invs) {
      if (inv.checked === false) continue;
      if (inv.pre && inv.pre.length > 0) {
        this.emitStmts(inv.pre, out, indent);
      }
      const c = this.emitExpr(inv.cond, out, indent);
      if (inv.cond.ty.k === "never") continue;
      out.push(`${indent}if (!(${c})) {`);
      out.push(
        `${indent}  triad_set_trap(ctx, 10, ${inv.pos.line}, ${inv.pos.col}, "invariant violated", __triad_file);`,
      );
      this.emitGotoCleanup(out, indent + "  ");
      out.push(`${indent}}`);
    }
  }

  private emitEnsuresChecks(out: string[], indent: string): void {
    if (this.fn.ensures.length === 0) return;
    const savedTarget = this.ensuresTarget;
    for (const ens of this.fn.ensures) {
      if (ens.checked === false) continue;
      const okVar = this.tmp("ens_ok");
      const doneLabel = `__triad_ens_done_${this.nextLabel++}`;
      const target: EnsuresReturnTarget = { okVar, doneLabel, usedLabel: false };
      out.push(`${indent}{`);
      out.push(`${indent}  bool ${okVar} = false;`);
      if (!isVoidOrNever(this.fn.ret)) {
        out.push(`${indent}  s_${ens.resultSlot} = __triad_ret;`);
      }
      this.ensuresTarget = target;
      this.emitStmts(ens.body, out, indent + "  ");
      this.ensuresTarget = savedTarget;
      if (target.usedLabel) {
        out.push(`${indent}${doneLabel}: ;`);
      }
      this.emitTrapCheck(out, indent + "  ");
      out.push(`${indent}  if (!${okVar}) {`);
      out.push(
        `${indent}    triad_set_trap(ctx, 5, ${ens.pos.line}, ${ens.pos.col}, "ensures violated", __triad_file);`,
      );
      this.emitGotoCleanup(out, indent + "    ");
      out.push(`${indent}  }`);
      out.push(`${indent}}`);
    }
  }

  private emitSwitchConstValue(v: IrExpr, isBoolDisc: boolean): string {
    if (v.k === "lit") {
      if (isBoolDisc) return v.value ? "1" : "0";
      return this.emitLit(v);
    }
    if (v.k === "un" && v.op === "+" && v.expr.k === "lit") {
      return this.emitSwitchConstValue(v.expr, isBoolDisc);
    }
    if (v.k === "un" && v.op === "-" && v.expr.k === "lit") {
      if (typeof v.expr.value === "number") {
        return this.emitLit({ ...v.expr, value: -v.expr.value });
      }
      if (typeof v.expr.value === "bigint") {
        return this.emitLit({ ...v.expr, value: -v.expr.value });
      }
      return `(-(${this.emitLit(v.expr)}))`;
    }
    throw new Error(`emit-c: non-constant switch case expression '${v.k}'`);
  }

  private emitStmts(stmts: readonly IrStmt[], out: string[], indent: string): void {
    for (const s of stmts) {
      switch (s.k) {
        case "drop":
        case "dropField":
        case "resourceDrop":
          this.emitDrop(s, out, indent);
          break;

        case "resourceInit": {
          const cleanupStart = this.activeTempCleanup.length;
          const v = this.emitExpr(s.value, out, indent);
          if (s.value.ty.k === "never") break;
          const tVal = this.tmp("rinit");
          out.push(`${indent}${this.reg.cValType(s.valTy)} ${tVal} = ${v};`);
          if (isOwnedStrictType(s.valTy)) {
            this.activeTempCleanup.push({ cVar: tVal, ty: s.valTy });
          }
          if (s.ctxTy && s.ctx) {
            const c = this.emitExpr(s.ctx, out, indent);
            if (s.ctx.ty.k === "never") {
              this.activeTempCleanup.length = cleanupStart;
              break;
            }
            out.push(`${indent}s_${s.slot}.ctx = ${c};`);
          }
          out.push(`${indent}s_${s.slot}.val = ${tVal};`);
          out.push(`${indent}s_${s.slot}.active = true;`);
          this.activeTempCleanup.length = cleanupStart;
          break;
        }

        case "ptrWrite": {
          if (s.target.ty.k === "never") {
            this.emitExpr(s.target, out, indent);
            break;
          }
          const p = this.emitExpr(s.target, out, indent);
          if (s.value.ty.k === "never") {
            out.push(`${indent}(void)(${p});`);
            this.emitExpr(s.value, out, indent);
            break;
          }
          const v = this.emitExpr(s.value, out, indent);
          const tP = this.tmp("pwp");
          out.push(`${indent}${this.reg.cValType(s.target.ty)} ${tP} = ${p};`);
          out.push(`${indent}if (!${tP}) {`);
          out.push(
            `${indent}  triad_set_trap(ctx, 15, ${s.pos.line}, ${s.pos.col}, "null pointer dereference in write", __triad_file);`,
          );
          this.emitGotoCleanup(out, indent + "  ");
          out.push(`${indent}}`);
          out.push(`${indent}*${tP} = ${v};`);
          break;
        }

        case "let":
          if (s.init) {
            const v = this.emitExpr(s.init, out, indent);
            if (s.init.ty.k !== "never") {
              out.push(`${indent}s_${s.slot} = ${v};`);
            }
          } else {
            out.push(`${indent}s_${s.slot} = ${this.reg.cZeroInit(s.ty)};`);
          }
          break;

        case "assign": {
          const v = this.emitExpr(s.value, out, indent);
          if (s.value.ty.k !== "never") {
            out.push(`${indent}s_${s.slot} = ${v};`);
          }
          break;
        }

        case "fieldAssign": {
          if (s.target.ty.k === "never") {
            this.emitExpr(s.target, out, indent);
            break;
          }
          const addr = this.emitLValueAddr(s.target, out, indent);
          if (s.value.ty.k === "never") out.push(`${indent}(void)(${addr});`);
          const v = this.emitExpr(s.value, out, indent);
          if (s.value.ty.k !== "never") {
            const isCStruct = unwrapBorrow(s.target.ty).k === "cstruct";
            const fname = isCStruct ? s.field : cFieldName(s.field);
            const rhs = isCStruct && s.ty.k === "num" && s.ty.name === "usize" ? `((size_t)(${v}))` : v;
            out.push(`${indent}${addr}->${fname} = ${rhs};`);
          }
          break;
        }

        case "expr": {
          const v = this.emitExpr(s.expr, out, indent);
          if (!isVoidOrNever(s.expr.ty)) {
            out.push(`${indent}(void)(${v});`);
          }
          break;
        }

        case "vecPush": {
          if (s.target.ty.k === "never") {
            this.emitExpr(s.target, out, indent);
            break;
          }
          const addr = this.emitLValueAddr(s.target, out, indent);
          if (s.value.ty.k === "never") out.push(`${indent}(void)(${addr});`);
          const val = this.emitExpr(s.value, out, indent);
          if (s.value.ty.k === "never") break;
          const vecTy = unwrapBorrow(s.target.ty) as Extract<StrictType, { readonly k: "vec" }>;
          out.push(
            `${indent}${this.reg.vecHelperPrefix(vecTy)}_push(ctx, ${addr}, ${val}, ${s.pos.line}, ${s.pos.col}, __triad_file);`,
          );
          this.emitTrapCheck(out, indent);
          break;
        }

        case "vecReserve": {
          if (s.target.ty.k === "never") {
            this.emitExpr(s.target, out, indent);
            break;
          }
          const addr = this.emitLValueAddr(s.target, out, indent);
          if (s.minCap.ty.k === "never") out.push(`${indent}(void)(${addr});`);
          const minCap = this.emitExpr(s.minCap, out, indent);
          if (s.minCap.ty.k === "never") break;
          const vecTy = unwrapBorrow(s.target.ty) as Extract<StrictType, { readonly k: "vec" }>;
          out.push(
            `${indent}${this.reg.vecHelperPrefix(vecTy)}_reserve(ctx, ${addr}, ${minCap}, ${s.pos.line}, ${s.pos.col}, __triad_file);`,
          );
          this.emitTrapCheck(out, indent);
          break;
        }

        case "vecExtendFromSlice": {
          if (s.target.ty.k === "never") {
            this.emitExpr(s.target, out, indent);
            break;
          }
          const addr = this.emitLValueAddr(s.target, out, indent);
          if (s.src.ty.k === "never") {
            out.push(`${indent}(void)(${addr});`);
            this.emitExpr(s.src, out, indent);
            break;
          }
          const srcSl = this.emitSliceArg(s.src, s.srcIsVec, out, indent);
          const vecTy = unwrapBorrow(s.target.ty) as Extract<StrictType, { readonly k: "vec" }>;
          out.push(
            `${indent}${this.reg.vecHelperPrefix(vecTy)}_extend_from_slice(ctx, ${addr}, ${srcSl}, ${s.pos.line}, ${s.pos.col}, __triad_file);`,
          );
          this.emitTrapCheck(out, indent);
          break;
        }

        case "vecClear": {
          if (s.target.ty.k === "never") {
            this.emitExpr(s.target, out, indent);
            break;
          }
          const addr = this.emitLValueAddr(s.target, out, indent);
          const vecTy = unwrapBorrow(s.target.ty) as Extract<StrictType, { readonly k: "vec" }>;
          out.push(`${indent}${this.reg.vecHelperPrefix(vecTy)}_clear(${addr});`);
          break;
        }

        case "sliceSet": {
          if (s.target.ty.k === "never") {
            this.emitExpr(s.target, out, indent);
            break;
          }
          const sl = this.emitSliceArg(s.target, s.isVec, out, indent);
          if (s.index.ty.k === "never") out.push(`${indent}(void)(${sl});`);
          const idx = this.emitExpr(s.index, out, indent);
          if (s.index.ty.k === "never") break;
          if (s.value.ty.k === "never") {
            out.push(`${indent}(void)(${sl});`);
            out.push(`${indent}(void)(${idx});`);
          }
          const val = this.emitExpr(s.value, out, indent);
          if (s.value.ty.k === "never") break;
          const u = unwrapBorrow(s.target.ty);
          const slTy = u.k === "vec" ? sliceT(u.elem) : u;
          const pfx = this.reg.sliceHelperPrefix(slTy as Extract<StrictType, { readonly k: "slice" }>);
          out.push(
            `${indent}${pfx}_set(ctx, ${sl}, ${idx}, ${val}, ${s.checked ? "true" : "false"}, ${s.pos.line}, ${s.pos.col}, __triad_file);`,
          );
          if (s.checked) this.emitTrapCheck(out, indent);
          break;
        }

        case "sliceFill": {
          if (s.target.ty.k === "never") {
            this.emitExpr(s.target, out, indent);
            break;
          }
          const sl = this.emitSliceArg(s.target, s.isVec, out, indent);
          const u = unwrapBorrow(s.target.ty);
          const slTy = u.k === "vec" ? sliceT(u.elem) : u;
          const pfx = this.reg.sliceHelperPrefix(slTy as Extract<StrictType, { readonly k: "slice" }>);
          if (isAllBitsZeroIrExpr(s.value)) {
            out.push(`${indent}${pfx}_fill_zero(${sl});`);
            break;
          }
          if (s.value.ty.k === "never") out.push(`${indent}(void)(${sl});`);
          const val = this.emitExpr(s.value, out, indent);
          if (s.value.ty.k === "never") break;
          out.push(`${indent}${pfx}_fill(${sl}, ${val});`);
          break;
        }

        case "sliceCopyFrom": {
          if (s.target.ty.k === "never") {
            this.emitExpr(s.target, out, indent);
            break;
          }
          const dstSl = this.emitSliceArg(s.target, s.targetIsVec, out, indent);
          if (s.src.ty.k === "never") {
            out.push(`${indent}(void)(${dstSl});`);
            this.emitExpr(s.src, out, indent);
            break;
          }
          const srcSl = this.emitSliceArg(s.src, s.srcIsVec, out, indent);
          const u = unwrapBorrow(s.target.ty);
          const slTy = u.k === "vec" ? sliceT(u.elem) : u;
          const pfx = this.reg.sliceHelperPrefix(slTy as Extract<StrictType, { readonly k: "slice" }>);
          const chk = s.checked !== false ? "true" : "false";
          out.push(
            `${indent}${pfx}_copy_from(ctx, ${dstSl}, ${srcSl}, ${chk}, ${s.pos.line}, ${s.pos.col}, __triad_file);`,
          );
          this.emitTrapCheck(out, indent);
          break;
        }

        case "poolSet": {
          if (s.target.ty.k === "never") {
            this.emitExpr(s.target, out, indent);
            break;
          }
          const addr = this.emitLValueAddr(s.target, out, indent);
          if (s.handle.ty.k === "never") out.push(`${indent}(void)(${addr});`);
          const h = this.emitExpr(s.handle, out, indent);
          if (s.handle.ty.k === "never") break;
          if (s.value.ty.k === "never") {
            out.push(`${indent}(void)(${addr});`);
            out.push(`${indent}(void)(${h});`);
          }
          const val = this.emitExpr(s.value, out, indent);
          if (s.value.ty.k === "never") break;
          const poolTy = unwrapBorrow(s.target.ty) as Extract<StrictType, { readonly k: "pool" }>;
          out.push(
            `${indent}${this.reg.poolHelperPrefix(poolTy)}_set(ctx, ${addr}, ${h}, ${val}, ${s.pos.line}, ${s.pos.col}, __triad_file);`,
          );
          this.emitTrapCheck(out, indent);
          break;
        }

        case "poolClear": {
          if (s.target.ty.k === "never") {
            this.emitExpr(s.target, out, indent);
            break;
          }
          const addr = this.emitLValueAddr(s.target, out, indent);
          const poolTy = unwrapBorrow(s.target.ty) as Extract<StrictType, { readonly k: "pool" }>;
          out.push(`${indent}${this.reg.poolHelperPrefix(poolTy)}_clear(${addr});`);
          break;
        }

        case "arenaReset": {
          if (s.target.ty.k === "never") {
            this.emitExpr(s.target, out, indent);
            break;
          }
          const addr = this.emitLValueAddr(s.target, out, indent);
          out.push(`${indent}triad_arena_reset(${addr});`);
          break;
        }

        case "arenaRewind": {
          if (s.target.ty.k === "never") {
            this.emitExpr(s.target, out, indent);
            break;
          }
          const addr = this.emitLValueAddr(s.target, out, indent);
          if (s.mark.ty.k === "never") out.push(`${indent}(void)(${addr});`);
          const mark = this.emitExpr(s.mark, out, indent);
          if (s.mark.ty.k === "never") break;
          out.push(
            `${indent}triad_arena_rewind(ctx, ${addr}, ${mark}, ${s.pos.line}, ${s.pos.col}, __triad_file);`,
          );
          this.emitTrapCheck(out, indent);
          break;
        }

        case "requires": {
          if (s.checked === false) break;
          const c = this.emitExpr(s.cond, out, indent);
          if (s.cond.ty.k === "never") break;
          out.push(`${indent}if (!(${c})) {`);
          out.push(
            `${indent}  triad_set_trap(ctx, 4, ${s.pos.line}, ${s.pos.col}, "requires violated", __triad_file);`,
          );
          this.emitGotoCleanup(out, indent + "  ");
          out.push(`${indent}}`);
          break;
        }

        case "if": {
          const c = this.emitExpr(s.cond, out, indent);
          if (s.cond.ty.k === "never") break;
          out.push(`${indent}if ((bool)(${c})) {`);
          this.emitStmts(s.then, out, indent + "  ");
          if (s.else) {
            out.push(`${indent}} else {`);
            this.emitStmts(s.else, out, indent + "  ");
          }
          out.push(`${indent}}`);
          break;
        }

        case "while": {
          out.push(`${indent}for (;;) {`);
          this.emitInvariants(s.invariants, out, indent + "  ");
          const c = this.emitExpr(s.cond, out, indent + "  ");
          if (s.cond.ty.k !== "never") out.push(`${indent}  if (!(${c})) break;`);
          this.emitStmts(s.body, out, indent + "  ");
          out.push(`${indent}}`);
          break;
        }

        case "doWhile": {
          const firstVar = this.tmp("dw_first");
          out.push(`${indent}{`);
          out.push(`${indent}  bool ${firstVar} = true;`);
          out.push(`${indent}  for (;;) {`);
          out.push(`${indent}    if (!${firstVar}) {`);
          this.emitInvariants(s.invariants, out, indent + "      ");
          if (s.condPre && s.condPre.length > 0) {
            this.emitStmts(s.condPre, out, indent + "      ");
          }
          const c = this.emitExpr(s.cond, out, indent + "      ");
          if (s.cond.ty.k !== "never") out.push(`${indent}      if (!(${c})) break;`);
          out.push(`${indent}    }`);
          out.push(`${indent}    ${firstVar} = false;`);
          this.emitInvariants(s.invariants, out, indent + "    ");
          this.emitStmts(s.body, out, indent + "    ");
          out.push(`${indent}  }`);
          out.push(`${indent}}`);
          break;
        }

        case "for": {
          const firstVar = this.tmp("for_first");
          out.push(`${indent}{`);
          if (s.init && s.init.length > 0) {
            this.emitStmts(s.init, out, indent + "  ");
          }
          out.push(`${indent}  bool ${firstVar} = true;`);
          out.push(`${indent}  for (;;) {`);
          if (s.step && s.step.length > 0) {
            out.push(`${indent}    if (!${firstVar}) {`);
            this.emitStmts(s.step, out, indent + "      ");
            out.push(`${indent}    }`);
          }
          out.push(`${indent}    ${firstVar} = false;`);
          this.emitInvariants(s.invariants, out, indent + "    ");
          if (s.cond) {
            const c = this.emitExpr(s.cond, out, indent + "    ");
            if (s.cond.ty.k !== "never") out.push(`${indent}    if (!(${c})) break;`);
          }
          this.emitStmts(s.body, out, indent + "    ");
          out.push(`${indent}  }`);
          out.push(`${indent}}`);
          break;
        }

        case "switch": {
          const disc = this.emitExpr(s.disc, out, indent);
          if (s.disc.ty.k === "never") break;
          const isBool = s.disc.ty.k === "bool";
          const seenLabels = new Set<string>();
          out.push(`${indent}switch (${isBool ? `(int)(${disc})` : disc}) {`);
          for (let ci = 0; ci < s.cases.length; ci++) {
            const c = s.cases[ci]!;
            const hasNextClause = ci < s.cases.length - 1;
            if (c.isDefault) {
              out.push(`${indent}  default:`);
            } else {
              for (const v of c.values) {
                const cv = this.emitSwitchConstValue(v, isBool);
                if (!seenLabels.has(cv)) {
                  seenLabels.add(cv);
                  out.push(`${indent}  case ${cv}:`);
                }
              }
            }
            if (c.body.length > 0) {
              out.push(`${indent}  {`);
              this.emitStmts(c.body, out, indent + "    ");
              out.push(`${indent}  }`);
              if (c.fallthrough && hasNextClause) {
                out.push(`${indent}    TRIAD_FALLTHROUGH;`);
              } else {
                out.push(`${indent}    break;`);
              }
            } else if (!c.fallthrough) {
              out.push(`${indent}    break;`);
            }
          }
          out.push(`${indent}}`);
          break;
        }

        case "break":
          for (const d of s.drops) this.emitDrop(d, out, indent);
          out.push(`${indent}break;`);
          break;

        case "continue":
          for (const d of s.drops) this.emitDrop(d, out, indent);
          out.push(`${indent}continue;`);
          break;

        case "return": {
          if (this.ensuresTarget) {
            const v = s.value ? this.emitExpr(s.value, out, indent) : "false";
            if (s.value?.ty.k === "never") break;
            // Assign predicate result BEFORE dropping ensures-local owned slots/temporaries!
            out.push(`${indent}${this.ensuresTarget.okVar} = ${v};`);
            for (const d of s.drops) this.emitDrop(d, out, indent);
            this.ensuresTarget.usedLabel = true;
            out.push(`${indent}goto ${this.ensuresTarget.doneLabel};`);
            break;
          }
          const hasRetVal = !isVoidOrNever(this.fn.ret);
          if (s.value) {
            const v = this.emitExpr(s.value, out, indent);
            if (s.value.ty.k === "never") break;
            if (hasRetVal) {
              out.push(`${indent}__triad_ret = ${v};`);
            } else if (!isVoidOrNever(s.value.ty)) {
              out.push(`${indent}(void)(${v});`);
            }
          }
          // Decision 9: evaluate `ensures` AFTER return value computation and BEFORE dropping owned slots!
          this.emitEnsuresChecks(out, indent);
          for (const d of s.drops) this.emitDrop(d, out, indent);
          out.push(`${indent}ctx->call_depth--;`);
          out.push(hasRetVal ? `${indent}return __triad_ret;` : `${indent}return;`);
          break;
        }
      }
    }
  }

  emitForwardDecl(linkage: string): string {
    const params = ["TriadCtx *ctx", ...this.fn.params.map((p) => `${this.reg.cValType(p.ty)} s_${p.id}`)];
    return `${linkage} ${this.reg.cRetType(this.fn.ret)} ${cFnName(this.fn.name)}(${params.join(", ")});`;
  }

  emitDefinition(linkage: string): string {
    const params = ["TriadCtx *ctx", ...this.fn.params.map((p) => `${this.reg.cValType(p.ty)} s_${p.id}`)];
    const hasRetVal = !isVoidOrNever(this.fn.ret);
    const bodyOut: string[] = [];
    this.usedCleanup = true;
    this.emitStmts(this.fn.body, bodyOut, "  ");

    const out: string[] = [];
    out.push(`${linkage} ${this.reg.cRetType(this.fn.ret)} ${cFnName(this.fn.name)}(${params.join(", ")}) {`);
    out.push("  (void)ctx;");
    out.push(`  static const char *const __triad_file = ${cStringLiteral(this.fn.file)};`);
    out.push("  (void)__triad_file;");
    for (const p of this.fn.params) {
      out.push(`  (void)s_${p.id};`);
    }
    if (hasRetVal) {
      out.push(`  ${this.reg.cValType(this.fn.ret)} __triad_ret = ${this.reg.cZeroInit(this.fn.ret)};`);
      out.push("  (void)__triad_ret;");
    }
    for (const s of this.fn.slots) {
      if (s.isParam) continue;
      const rs = this.resourceSlotById.get(s.id);
      if (rs) {
        const ctxField = rs.ctxTy ? ` ${this.reg.cValType(rs.ctxTy)} ctx;` : "";
        out.push(`  struct { bool active; ${this.reg.cValType(rs.valTy)} val;${ctxField} } s_${s.id} = {0};`);
      } else {
        out.push(`  ${this.reg.cValType(s.ty)} s_${s.id} = ${this.reg.cZeroInit(s.ty)};`);
      }
      out.push(`  (void)s_${s.id};`);
    }
    // Call-depth and C stack lower-bound guard (T006); jumps to __triad_cleanup so owned params still drop!
    out.push("  uintptr_t __triad_sp = triad_current_sp();");
    out.push("  ctx->call_depth++;");
    out.push(
      "  if (ctx->call_depth > TRIAD_MAX_CALL_DEPTH || (ctx->stack_limit != 0u && __triad_sp >= ctx->stack_base && __triad_sp < ctx->stack_limit)) {",
    );
    out.push('    triad_set_trap(ctx, 6, 0, 0, "call stack limit exceeded", __triad_file);');
    out.push("    goto __triad_cleanup;");
    out.push("  }");
    out.push(...bodyOut);
    // Ensure normal fallthrough never runs __triad_cleanup and satisfies -Wreturn-type.
    out.push("  ctx->call_depth--;");
    out.push(hasRetVal ? `  return ${this.reg.cZeroInit(this.fn.ret)};` : "  return;");

    if (this.usedCleanup) {
      out.push("__triad_cleanup:");
      if (hasRetVal && isOwnedStrictType(this.fn.ret)) {
        const retDrop = this.reg.dropFnName(this.fn.ret);
        if (retDrop) out.push(`  ${retDrop}(ctx, &__triad_ret);`);
      }
      // Interleave owned slots and Resource slots in exact reverse LIFO declaration order!
      type UnwindItem =
        | { readonly slotId: IrSlotId; readonly kind: "owned"; readonly slot: IrSlot }
        | { readonly slotId: IrSlotId; readonly kind: "resource"; readonly rs: IrResourceSlot };
      const unwindItems: UnwindItem[] = [
        ...this.fn.ownedSlots.map((slot) => ({ slotId: slot.id, kind: "owned" as const, slot })),
        ...(this.fn.resourceSlots ?? []).map((rs) => ({
          slotId: rs.slot,
          kind: "resource" as const,
          rs,
        })),
      ];
      unwindItems.sort((a, b) => b.slotId - a.slotId);
      for (const item of unwindItems) {
        if (item.kind === "owned") {
          const dropFn = this.reg.dropFnName(item.slot.ty);
          if (dropFn) out.push(`  ${dropFn}(ctx, &s_${item.slot.id});`);
        } else {
          const rs = item.rs;
          const rv = this.tmp("crv");
          out.push(`  if (s_${rs.slot}.active) {`);
          out.push(`    s_${rs.slot}.active = false;`);
          out.push(`    ${this.reg.cValType(rs.valTy)} ${rv} = s_${rs.slot}.val;`);
          out.push(`    triad_memset(&s_${rs.slot}.val, 0, sizeof(s_${rs.slot}.val));`);
          let rcVar = "";
          if (rs.ctxTy) {
            rcVar = this.tmp("crc");
            out.push(`    ${this.reg.cValType(rs.ctxTy)} ${rcVar} = s_${rs.slot}.ctx;`);
            out.push(`    triad_memset(&s_${rs.slot}.ctx, 0, sizeof(s_${rs.slot}.ctx));`);
          }
          // Decision 7 & Trap 1: save/clear trap and grant bounded headroom once at top-level unwind
          // so cleanup runs to completion without allowing recursive cleanups to bypass stack guards.
          out.push("    int32_t __tc = ctx->trap_code;");
          out.push("    int32_t __tl = ctx->trap_line;");
          out.push("    int32_t __tcol = ctx->trap_col;");
          out.push("    const char *__tm = ctx->trap_msg;");
          out.push("    const char *__tf = ctx->trap_file;");
          out.push("    uint32_t __cd = ctx->call_depth;");
          out.push("    uintptr_t __sl = ctx->stack_limit;");
          out.push("    triad_clear_trap(ctx);");
          out.push("    if (ctx->cleanup_depth == 0u) {");
          out.push("      if (ctx->call_depth > TRIAD_MAX_CALL_DEPTH - 256u) ctx->call_depth = TRIAD_MAX_CALL_DEPTH - 256u;");
          out.push("      if (ctx->stack_limit > ctx->stack_base) ctx->stack_limit = ctx->stack_base + (ctx->stack_limit - ctx->stack_base) / 2u;");
          out.push("    }");
          out.push("    ctx->cleanup_depth++;");
          out.push("    ctx->unwinding++;");
          if (rs.ctxTy) {
            out.push(`    ${cFnName(rs.cleanupFn)}(ctx, ${rcVar}, ${rv});`);
          } else {
            out.push(`    ${cFnName(rs.cleanupFn)}(ctx, ${rv});`);
          }
          out.push("    ctx->unwinding--;");
          out.push("    ctx->cleanup_depth--;");
          out.push("    ctx->call_depth = __cd;");
          out.push("    ctx->stack_limit = __sl;");
          out.push("    if (__tc) {");
          out.push("      ctx->trap_code = __tc;");
          out.push("      ctx->trap_line = __tl;");
          out.push("      ctx->trap_col = __tcol;");
          out.push("      ctx->trap_msg = __tm;");
          out.push("      ctx->trap_file = __tf;");
          out.push("    }");
          out.push("  }");
        }
      }
      out.push("  ctx->call_depth--;");
      out.push(hasRetVal ? `  return ${this.reg.cZeroInit(this.fn.ret)};` : "  return;");
    }
    out.push("}");
    return out.join("\n");
  }
}

function cfnAbiParamType(t: StrictType, reg: CTypeRegistry): string {
  if (t.k === "num" && t.name === "usize") return "size_t";
  return reg.cValType(t);
}

function cfnAbiRetType(t: StrictType, reg: CTypeRegistry): string {
  if (t.k === "void" || t.k === "never") return "void";
  if (t.k === "num" && t.name === "usize") return "size_t";
  return reg.cValType(t);
}

function emitCfnWrapperDecl(w: IrCfnWrapper, reg: CTypeRegistry): string {
  const params =
    w.params.length === 0 ? "void" : w.params.map((p, i) => `${cfnAbiParamType(p, reg)} a_${i}`).join(", ");
  return `static TRIAD_UNUSED ${cfnAbiRetType(w.ret, reg)} ${w.wrapperName}(${params});`;
}

function emitCfnWrapperDef(w: IrCfnWrapper, reg: CTypeRegistry): string {
  const hasRet = !isVoidOrNever(w.ret);
  const retIsUsize = w.ret.k === "num" && w.ret.name === "usize";
  const zeroRet = !hasRet ? "" : retIsUsize ? "0u" : reg.cZeroInit(w.ret);
  const params =
    w.params.length === 0 ? "void" : w.params.map((p, i) => `${cfnAbiParamType(p, reg)} a_${i}`).join(", ");
  const out: string[] = [
    `static TRIAD_UNUSED ${cfnAbiRetType(w.ret, reg)} ${w.wrapperName}(${params}) {`,
    "  TriadCtx local_ctx;",
    "  triad_ctx_init(&local_ctx);",
    "  triad_ctx_init_stack_limit(&local_ctx);",
    "  TRIAD_SYNC_EXT_TRAP_SEQ(&local_ctx);",
    `  static const char *const __triad_file = ${cStringLiteral(w.file)};`,
    "  (void)__triad_file;",
  ];
  const callArgs: string[] = ["&local_ctx"];
  for (let i = 0; i < w.params.length; i++) {
    const p = w.params[i]!;
    if (p.k === "num" && p.name === "usize") {
      out.push(`  uint32_t __p_${i} = triad_size_to_usize(&local_ctx, a_${i}, 0, 0, __triad_file);`);
      out.push("  if (local_ctx.trap_code) {");
      out.push("    TRIAD_PUBLISH_EXTERNAL_TRAP(&local_ctx);");
      out.push(hasRet ? `    return ${zeroRet};` : "    return;");
      out.push("  }");
      callArgs.push(`__p_${i}`);
    } else {
      callArgs.push(`a_${i}`);
    }
  }
  const cTarget = cFnName(w.irName);
  if (!hasRet) {
    out.push(`  ${cTarget}(${callArgs.join(", ")});`);
    out.push("  if (local_ctx.trap_code) TRIAD_PUBLISH_EXTERNAL_TRAP(&local_ctx);");
    out.push("  return;");
  } else {
    out.push(`  ${reg.cValType(w.ret)} __ret = ${cTarget}(${callArgs.join(", ")});`);
    out.push("  if (local_ctx.trap_code) {");
    out.push("    TRIAD_PUBLISH_EXTERNAL_TRAP(&local_ctx);");
    out.push(`    return ${zeroRet};`);
    out.push("  }");
    out.push(retIsUsize ? "  return (size_t)__ret;" : "  return __ret;");
  }
  out.push("}");
  return out.join("\n");
}

/** Emits pure C11 core source along with its populated `CTypeRegistry` (shared by Node-API and Wasm wrappers). */
export function emitCCoreBundle(mod: IrModule, opts?: EmitCCoreOptions): EmittedCCoreBundle {
  const includePreamble = opts?.includePreamble ?? true;
  const linkage = opts?.fnLinkage ?? "static TRIAD_UNUSED";
  const reg = opts?.registry ?? new CTypeRegistry();
  registerModuleTypes(mod, reg);

  const fnByName = new Map<string, IrFn>(mod.fns.map((f) => [f.name, f]));
  const emitters = mod.fns.map((fn) => new FnEmitter(fn, fnByName, reg));
  const cIncludes = mod.cSpecs ? [...new Set(mod.cSpecs.map((s) => s.header))] : undefined;
  const cfnWrappers = mod.cfnWrappers ?? [];

  const sections: string[] = [];
  if (includePreamble) {
    sections.push(reg.emitPreamble(cIncludes));
  }
  sections.push(reg.emitTypeDefsAndHelpers());

  if (emitters.length > 0 || cfnWrappers.length > 0) {
    sections.push("/* ---- Forward Declarations ---- */");
    if (emitters.length > 0) {
      sections.push(emitters.map((em) => em.emitForwardDecl(linkage)).join("\n"));
    }
    if (cfnWrappers.length > 0) {
      sections.push(cfnWrappers.map((w) => emitCfnWrapperDecl(w, reg)).join("\n"));
    }
    sections.push("");
    sections.push("/* ---- Function Definitions ---- */");
    for (const em of emitters) {
      sections.push(em.emitDefinition(linkage));
      sections.push("");
    }
    if (cfnWrappers.length > 0) {
      sections.push("/* ---- Zero-Alloc C Callback Trampolines (cfn) ---- */");
      for (const w of cfnWrappers) {
        sections.push(emitCfnWrapperDef(w, reg));
        sections.push("");
      }
    }
  }

  return { code: sections.join("\n"), registry: reg };
}

/** Emits standalone pure C11 core code for an `IrModule` (Node-API and Wasm independent). */
export function emitCCore(mod: IrModule, opts?: EmitCCoreOptions): string {
  return emitCCoreBundle(mod, opts).code;
}
