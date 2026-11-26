// Stage 2B-1: Production pure C11 core emitter for TriadScript typed IR (`IrModule`).
// Completely independent of Node-API and Wasm; uses cooperative `TriadCtx` trap unwinding,
// zero `-fwrapv` reliance, and flat idempotent Drop on all normal, early-exit, and trap paths.
import type {
  IrBinOp,
  IrDropStmt,
  IrEnsures,
  IrExpr,
  IrFn,
  IrLoopInvariant,
  IrModule,
  IrSlot,
  IrSlotId,
  IrStmt,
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
    case "panic":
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
    case "cond":
      registerExprTypes(e.cond, reg);
      registerExprTypes(e.then, reg);
      registerExprTypes(e.else, reg);
      return;
    case "recordLit":
    case "ownedStructCreate":
      for (const f of e.fields) registerExprTypes(f.value, reg);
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
    case "containerProp":
      registerExprTypes(e.target, reg);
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
  reg.register(d.ty);
  if (d.k === "dropField") registerExprTypes(d.target, reg);
}

function registerStmtTypes(stmts: readonly IrStmt[], reg: CTypeRegistry): void {
  for (const s of stmts) {
    switch (s.k) {
      case "drop":
      case "dropField":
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
      case "vecClear":
      case "arenaReset":
        registerExprTypes(s.target, reg);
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
      case "panic":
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
        if (s.default) registerStmtTypes(s.default, reg);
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
    for (const ens of fn.ensures) registerStmtTypes(ens.body, reg);
    registerStmtTypes(fn.body, reg);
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
      case "fieldGet": {
        const base = this.emitLValueAddr(e.target, out, indent);
        return `(&(${base}->${cFieldName(e.field)}))`;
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
        out.push(`${indent}memset(&s_${e.slot}, 0, sizeof(s_${e.slot}));`);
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
        if (e.checked && e.ty.k === "num" && isSignedIntNum(e.ty.name)) {
          const t = this.tmp("neg");
          out.push(
            `${indent}${this.reg.cValType(e.ty)} ${t} = triad_neg_${numName}(ctx, ${op}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
          );
          this.emitTrapCheck(out, indent);
          return t;
        }
        return `triad_wrap_neg_${numName}(${op})`;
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
        return this.emitIntBinOp(e.op, numName, e.ty, l, r, e.checked, e.pos.line, e.pos.col, out, indent);
      }

      case "cast": {
        const val = this.emitExpr(e.expr, out, indent);
        if (e.expr.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const fromNum: NumType = e.from.k === "num" ? e.from.name : e.to;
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
        if (isAddressablePlace(e.target)) {
          const addr = this.emitLValueAddr(e.target, out, indent);
          return `(${addr}->${cFieldName(e.field)})`;
        }
        const base = this.emitExpr(e.target, out, indent);
        return `(${base}.${cFieldName(e.field)})`;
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
        if (e.value.ty.k === "never") out.push(`${indent}(void)(${len});`);
        const val = this.emitExpr(e.value, out, indent);
        if (e.value.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const vecTy = e.ty as Extract<StrictType, { readonly k: "vec" }>;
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
        if (e.init.ty.k === "never") {
          out.push(`${indent}(void)(${addr});`);
          out.push(`${indent}(void)(${len});`);
        }
        const init = this.emitExpr(e.init, out, indent);
        if (e.init.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const elem =
          e.ty.k === "option" && e.ty.inner.k === "arenaBuf"
            ? e.ty.inner.elem
            : e.ty.k === "arenaBuf"
              ? e.ty.elem
              : e.init.ty;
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
        if (e.prop === "length") return `(${addr}->len)`;
        if (e.prop === "capacity") return `(${addr}->cap)`;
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
    }
  }

  private emitEquality(ty: StrictType, l: string, r: string, isEq: boolean): string {
    const u = unwrapBorrow(ty);
    if (u.k === "handle") {
      const cmp = `(${l}.pool_id == ${r}.pool_id && ${l}.index == ${r}.index && ${l}.gen == ${r}.gen)`;
      return isEq ? cmp : `(!${cmp})`;
    }
    if (u.k === "arenaBuf") {
      const cmp = `(${l}.arena_id == ${r}.arena_id && ${l}.offset == ${r}.offset && ${l}.len == ${r}.len && ${l}.gen == ${r}.gen)`;
      return isEq ? cmp : `(!${cmp})`;
    }
    return `(${l} ${isEq ? "==" : "!="} ${r})`;
  }

  private emitIntBinOp(
    op: IrBinOp,
    numName: string,
    resTy: StrictType,
    l: string,
    r: string,
    checked: boolean,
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
        return emitFallible("div");
      case "rem":
      case "%":
        return emitFallible("rem");
      case "<<":
        return emitFallible("shl");
      case ">>":
        return emitFallible("shr");
      case ">>>":
        return emitFallible("ushr");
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
          this.emitDrop(s, out, indent);
          break;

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
            out.push(`${indent}${addr}->${cFieldName(s.field)} = ${v};`);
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
          if (s.value.ty.k === "never") out.push(`${indent}(void)(${sl});`);
          const val = this.emitExpr(s.value, out, indent);
          if (s.value.ty.k === "never") break;
          const u = unwrapBorrow(s.target.ty);
          const slTy = u.k === "vec" ? sliceT(u.elem) : u;
          const pfx = this.reg.sliceHelperPrefix(slTy as Extract<StrictType, { readonly k: "slice" }>);
          out.push(`${indent}${pfx}_fill(${sl}, ${val});`);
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

        case "arenaReset": {
          if (s.target.ty.k === "never") {
            this.emitExpr(s.target, out, indent);
            break;
          }
          const addr = this.emitLValueAddr(s.target, out, indent);
          out.push(`${indent}triad_arena_reset(${addr});`);
          break;
        }

        case "requires": {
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

        case "panic": {
          out.push(
            `${indent}triad_set_trap(ctx, 6, ${s.pos.line}, ${s.pos.col}, ${cStringLiteral(s.message)}, __triad_file);`,
          );
          this.emitGotoCleanup(out, indent);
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
          const c = this.emitExpr(s.cond, out, indent + "      ");
          if (s.cond.ty.k !== "never") out.push(`${indent}      if (!(${c})) break;`);
          if (s.invariants && s.invariants.length > 0) {
            out.push(`${indent}    } else {`);
            this.emitInvariants(s.invariants, out, indent + "      ");
          }
          out.push(`${indent}    }`);
          out.push(`${indent}    ${firstVar} = false;`);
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
            const hasNextClause = ci < s.cases.length - 1 || s.default !== undefined;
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
          if (s.default) {
            out.push(`${indent}  default: {`);
            this.emitStmts(s.default, out, indent + "    ");
            out.push(`${indent}    break;`);
            out.push(`${indent}  }`);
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
      out.push(`  ${this.reg.cValType(s.ty)} s_${s.id} = ${this.reg.cZeroInit(s.ty)};`);
      out.push(`  (void)s_${s.id};`);
    }
    out.push(...bodyOut);
    // Ensure normal fallthrough never runs __triad_cleanup and satisfies -Wreturn-type.
    out.push(hasRetVal ? `  return ${this.reg.cZeroInit(this.fn.ret)};` : "  return;");

    if (this.usedCleanup) {
      out.push("__triad_cleanup:");
      if (hasRetVal && isOwnedStrictType(this.fn.ret)) {
        const retDrop = this.reg.dropFnName(this.fn.ret);
        if (retDrop) out.push(`  ${retDrop}(ctx, &__triad_ret);`);
      }
      for (let i = this.fn.ownedSlots.length - 1; i >= 0; i--) {
        const s = this.fn.ownedSlots[i]!;
        const dropFn = this.reg.dropFnName(s.ty);
        if (dropFn) out.push(`  ${dropFn}(ctx, &s_${s.id});`);
      }
      out.push(hasRetVal ? `  return ${this.reg.cZeroInit(this.fn.ret)};` : "  return;");
    }
    out.push("}");
    return out.join("\n");
  }
}

/** Emits pure C11 core source along with its populated `CTypeRegistry` (shared by Node-API and Wasm wrappers). */
export function emitCCoreBundle(mod: IrModule, opts?: EmitCCoreOptions): EmittedCCoreBundle {
  const includePreamble = opts?.includePreamble ?? true;
  const linkage = opts?.fnLinkage ?? "static TRIAD_UNUSED";
  const reg = opts?.registry ?? new CTypeRegistry();
  registerModuleTypes(mod, reg);

  const fnByName = new Map<string, IrFn>(mod.fns.map((f) => [f.name, f]));
  const emitters = mod.fns.map((fn) => new FnEmitter(fn, fnByName, reg));

  const sections: string[] = [];
  if (includePreamble) {
    sections.push(reg.emitPreamble());
  }
  sections.push(reg.emitTypeDefsAndHelpers());

  if (emitters.length > 0) {
    sections.push("/* ---- Forward Declarations ---- */");
    sections.push(emitters.map((em) => em.emitForwardDecl(linkage)).join("\n"));
    sections.push("");
    sections.push("/* ---- Function Definitions ---- */");
    for (const em of emitters) {
      sections.push(em.emitDefinition(linkage));
      sections.push("");
    }
  }

  return { code: sections.join("\n"), registry: reg };
}

/** Emits standalone pure C11 core code for an `IrModule` (Node-API and Wasm independent). */
export function emitCCore(mod: IrModule, opts?: EmitCCoreOptions): string {
  return emitCCoreBundle(mod, opts).code;
}
