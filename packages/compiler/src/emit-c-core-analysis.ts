// Pure type-registration, IR mutation safety, restrict-slice analysis, and C emission spec tables (`emit-c-core.ts`).
import type {
  IrBinOp,
  IrDropStmt,
  IrExpr,
  IrFn,
  IrMathOp,
  IrModule,
  IrPos,
  IrSlotId,
  IrStmt,
} from "./ir.ts";
import {
  forEachIrExprChild,
  forEachIrStmtChild,
  someIrExpr,
  someIrExprInStmts,
  walkIrExpr,
  walkIrStmts,
} from "./ir-walk.ts";
import {
  isOwnedStrictType,
  sliceT,
  unwrapBorrow,
  type NumType,
  type StrictType,
} from "./strict-types.ts";
import { CTypeRegistry, cFieldName } from "./emit-c-types.ts";

export function arenaAllocElem(e: Extract<IrExpr, { readonly k: "arenaAlloc" }>): StrictType {
  if (e.ty.k === "option" && e.ty.inner.k === "arenaBuf") return e.ty.inner.elem;
  if (e.ty.k === "arenaBuf") return e.ty.elem;
  return e.init.ty;
}

function registerDropMeta(d: IrDropStmt, reg: CTypeRegistry): void {
  if (d.k === "resourceDrop") {
    reg.register(d.valTy);
    if (d.ctxTy) reg.register(d.ctxTy);
  } else {
    reg.register(d.ty);
  }
}

function registerExprExtraTypes(e: IrExpr, reg: CTypeRegistry): void {
  reg.register(e.ty);
  switch (e.k) {
    case "ptrSizeOf":
      reg.register(e.targetTy);
      return;
    case "cast":
      reg.register(e.from);
      return;
    case "cCall":
      for (const pt of e.paramTypes) reg.register(pt);
      return;
    case "cStructLit":
      for (const f of e.fields) reg.register(f.fieldTy);
      return;
    case "arenaAlloc":
      reg.registerArenaElem(arenaAllocElem(e));
      return;
    case "arenaView":
      reg.registerArenaElem(e.ty.k === "slice" ? e.ty.elem : e.ty);
      return;
    case "ptrOfSlice":
      if (e.isVec) {
        const u = unwrapBorrow(e.target.ty);
        if (u.k === "vec") reg.register(sliceT(u.elem));
      }
      return;
    case "call":
      for (const a of e.args) {
        if (a.asSlice) {
          const u = unwrapBorrow(a.expr.ty);
          if (u.k === "vec") reg.register(sliceT(u.elem));
        }
      }
      return;
  }
}

function registerStmtTypes(stmts: readonly IrStmt[], reg: CTypeRegistry): void {
  const onExpr = (e: IrExpr): void => registerExprExtraTypes(e, reg);
  const onStmt = (s: IrStmt): void => {
    switch (s.k) {
      case "drop":
      case "dropField":
      case "resourceDrop":
        registerDropMeta(s, reg);
        return;
      case "let":
      case "assign":
      case "fieldAssign":
        reg.register(s.ty);
        return;
      case "resourceInit":
        reg.register(s.valTy);
        if (s.ctxTy) reg.register(s.ctxTy);
        return;
      case "break":
      case "continue":
      case "return":
        // `forEachIrStmtChild` does not traverse `s.drops`, so register their types and `dropField.target` explicitly.
        for (const d of s.drops) {
          registerDropMeta(d, reg);
          if (d.k === "dropField") walkIrExpr(d.target, onExpr);
        }
        return;
    }
  };
  walkIrStmts(stmts, onExpr, onStmt);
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

export function formatNumLit(v: number | bigint, ty: NumType): string {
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

export function isAddressablePlace(e: IrExpr): boolean {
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

export function isVoidOrNever(t: StrictType): boolean {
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

// ---- Stage 4C IR mutation safety & static-equivalent analysis helpers

export const IR_ARITH_MUT: Readonly<Partial<Record<IrBinOp, IrBinOp>>> = {
  "+": "-",
  "-": "+",
  "*": "+",
  wrapAdd: "wrapSub",
  wrapSub: "wrapAdd",
  wrapMul: "wrapAdd",
};

export const IR_CMP_MUT: Readonly<Partial<Record<IrBinOp, IrBinOp>>> = {
  "<": "<=",
  "<=": "<",
  ">": ">=",
  ">=": ">",
  "===": "!==",
  "!==": "===",
};

export const IR_LOGIC_MUT: Readonly<Partial<Record<IrBinOp, IrBinOp>>> = {
  "&&": "||",
  "||": "&&",
};

const isTagGuardExpr = (e: IrExpr): boolean =>
  e.k === "optionIsSome" || e.k === "resultIsOk" || e.k === "taggedKind";

const isUnionReadExpr = (e: IrExpr): boolean =>
  e.k === "optionUnwrap" || e.k === "resultUnwrapOk" || e.k === "resultUnwrapErr" || e.k === "taggedFieldGet";

const isOwnershipTransferExpr = (e: IrExpr): boolean =>
  e.k === "move" || e.k === "resourceTake" || e.k === "ptrUnbox";

export const STMT_HAS_UNION_READ = 1;
const STMT_MAY_EXIT = 2;

const exprUnionReadCache = new WeakMap<IrExpr, boolean>();
const stmtSummaryCache = new WeakMap<IrStmt, number>();
const stmtsSummaryCache = new WeakMap<readonly IrStmt[], number>();

const MUTATING_OR_CALL_EXPR_KINDS: ReadonlySet<IrExpr["k"]> = new Set([
  "move",
  "ownedStructCreate",
  "vecCreate",
  "vecFilled",
  "vecPop",
  "vecTryPush",
  "vecSwapRemove",
  "poolCreate",
  "poolInsert",
  "poolRemove",
  "arenaCreate",
  "arenaAlloc",
  "ringCreate",
  "ringPush",
  "ringPop",
  "call",
  "cCall",
  "ptrBox",
  "ptrUnbox",
  "cHandleCreate",
  "resourceTake",
  "panic",
]);

export const isPureLoopCondExpr = (e: IrExpr): boolean =>
  !someIrExpr(e, (x) => MUTATING_OR_CALL_EXPR_KINDS.has(x.k));

export const exprHasTagGuard = (e: IrExpr): boolean => someIrExpr(e, isTagGuardExpr);

export function exprHasUnionRead(e: IrExpr): boolean {
  const hit = exprUnionReadCache.get(e);
  if (hit !== undefined) return hit;
  let res = isUnionReadExpr(e);
  if (!res) {
    forEachIrExprChild(e, (child) => {
      if (!res && exprHasUnionRead(child)) res = true;
    });
  }
  exprUnionReadCache.set(e, res);
  return res;
}

export function summarizeStmt(s: IrStmt): number {
  const hit = stmtSummaryCache.get(s);
  if (hit !== undefined) return hit;
  let flags = 0;
  if (
    s.k === "return" ||
    s.k === "break" ||
    s.k === "continue" ||
    (s.k === "expr" && s.expr.ty.k === "never")
  ) {
    flags |= STMT_MAY_EXIT;
  }
  forEachIrStmtChild(
    s,
    (e) => {
      if ((flags & STMT_HAS_UNION_READ) === 0 && exprHasUnionRead(e)) {
        flags |= STMT_HAS_UNION_READ;
      }
    },
    (ss) => {
      if ((summarizeStmts(ss) & STMT_HAS_UNION_READ) !== 0) {
        flags |= STMT_HAS_UNION_READ;
      }
    },
  );
  if (s.k === "if") {
    if (((summarizeStmts(s.then) | summarizeStmts(s.else)) & STMT_MAY_EXIT) !== 0) {
      flags |= STMT_MAY_EXIT;
    }
  } else if (s.k === "switch") {
    if (s.cases.some((c) => (summarizeStmts(c.body) & STMT_MAY_EXIT) !== 0)) {
      flags |= STMT_MAY_EXIT;
    }
  } else if (s.k === "while" || s.k === "doWhile" || s.k === "for") {
    if ((summarizeStmts(s.body) & STMT_MAY_EXIT) !== 0) {
      flags |= STMT_MAY_EXIT;
    }
  }
  stmtSummaryCache.set(s, flags);
  return flags;
}

function summarizeStmts(stmts: readonly IrStmt[] | undefined): number {
  if (!stmts || stmts.length === 0) return 0;
  const hit = stmtsSummaryCache.get(stmts);
  if (hit !== undefined) return hit;
  let flags = 0;
  for (const s of stmts) {
    flags |= summarizeStmt(s);
  }
  stmtsSummaryCache.set(stmts, flags);
  return flags;
}

export const stmtsHaveUnionRead = (stmts: readonly IrStmt[] | undefined): boolean =>
  (summarizeStmts(stmts) & STMT_HAS_UNION_READ) !== 0;
export const stmtsMayExit = (stmts: readonly IrStmt[] | undefined): boolean =>
  (summarizeStmts(stmts) & STMT_MAY_EXIT) !== 0;
export const stmtHasMoveOrTake = (s: IrStmt): boolean => someIrExprInStmts([s], isOwnershipTransferExpr);

export function typeContainsNarrowableOrOwned(t: StrictType): boolean {
  if (isOwnedStrictType(t)) return true;
  switch (t.k) {
    case "option":
    case "result":
    case "taggedUnion":
      return true;
    case "record":
      return t.fields.some((f) => typeContainsNarrowableOrOwned(f.type));
    case "ref":
    case "mut":
      return typeContainsNarrowableOrOwned(t.inner);
    default:
      return false;
  }
}

export interface EnsuresReturnTarget {
  readonly okVar: string;
  readonly doneLabel: string;
  usedLabel: boolean;
}

export type UnwrapExpr = Extract<
  IrExpr,
  { readonly k: "optionUnwrap" | "resultUnwrapOk" | "resultUnwrapErr" | "taggedFieldGet" }
>;

export interface UnwrapAccessSpec {
  readonly member: string;
  readonly mismatch: (acc: string, isPtr: boolean) => string;
}

const UNWRAP_FIXED_SPECS: Record<
  "optionUnwrap" | "resultUnwrapOk" | "resultUnwrapErr",
  UnwrapAccessSpec
> = {
  optionUnwrap: {
    member: "val",
    mismatch: (acc, isPtr) => (isPtr ? `!(${acc})->some` : `!${acc}.some`),
  },
  resultUnwrapOk: {
    member: "u.ok",
    mismatch: (acc, isPtr) => (isPtr ? `(${acc})->tag != 1u` : `${acc}.tag != 1u`),
  },
  resultUnwrapErr: {
    member: "u.err",
    mismatch: (acc, isPtr) => (isPtr ? `(${acc})->tag != 2u` : `${acc}.tag != 2u`),
  },
};

export function unwrapAccessSpec(e: UnwrapExpr): UnwrapAccessSpec {
  if (e.k !== "taggedFieldGet") return UNWRAP_FIXED_SPECS[e.k];
  const u = unwrapBorrow(e.target.ty);
  const vIdx = u.k === "taggedUnion" ? u.variants.findIndex((v) => v.tag === e.tag) : 0;
  const idx = vIdx >= 0 ? vIdx : 0;
  return {
    member: `u.v_${idx}.${cFieldName(e.field)}`,
    mismatch: (acc, isPtr) => (isPtr ? `(${acc})->tag != ${idx + 1}u` : `${acc}.tag != ${idx + 1}u`),
  };
}

export type ContainerCreateNode = Extract<
  IrExpr,
  { readonly k: "vecCreate" | "poolCreate" | "ringCreate" | "arenaCreate" }
>;

export interface ContainerCreateSpec<N extends ContainerCreateNode> {
  readonly tmp: string;
  readonly suppressDirectLit: boolean;
  readonly arg: (e: N) => IrExpr;
  readonly fnName: (e: N, reg: CTypeRegistry) => string;
}

export const CONTAINER_CREATE_SPECS: {
  readonly [K in ContainerCreateNode["k"]]: ContainerCreateSpec<
    Extract<ContainerCreateNode, { readonly k: K }>
  >;
} = {
  vecCreate: {
    tmp: "vec",
    suppressDirectLit: true,
    arg: (e) => e.cap,
    fnName: (e, reg) => `${reg.vecHelperPrefix(e.ty as Extract<StrictType, { readonly k: "vec" }>)}_create`,
  },
  poolCreate: {
    tmp: "pool",
    suppressDirectLit: true,
    arg: (e) => e.cap,
    fnName: (e, reg) => `${reg.poolHelperPrefix(e.ty as Extract<StrictType, { readonly k: "pool" }>)}_create`,
  },
  ringCreate: {
    tmp: "ring",
    suppressDirectLit: true,
    arg: (e) => e.cap,
    fnName: (e, reg) => {
      const rec = e.ty as Extract<StrictType, { readonly k: "record" }>;
      const txTy = rec.fields.find((f) => f.name === "tx")!.type as Extract<StrictType, { readonly k: "ringTx" }>;
      return `${reg.ringTxHelperPrefix(txTy)}_create_pair`;
    },
  },
  arenaCreate: {
    tmp: "ar",
    suppressDirectLit: false,
    arg: (e) => e.bytes,
    fnName: () => "triad_arena_create",
  },
};

export type ContainerExprNode = Extract<
  IrExpr,
  {
    readonly k:
      | "vecPop"
      | "vecTryPush"
      | "vecSwapRemove"
      | "borrowSlice"
      | "poolInsert"
      | "poolGet"
      | "poolRemove"
      | "poolHas"
      | "poolFirstHandle"
      | "poolNextHandle"
      | "arenaView"
      | "arenaMark"
      | "ringPush"
      | "ringPop";
  }
>;

export type ContainerStmtNode = Extract<
  IrStmt,
  {
    readonly k:
      | "vecPush"
      | "vecReserve"
      | "vecExtendFromSlice"
      | "vecClear"
      | "sliceCopyFrom"
      | "poolSet"
      | "poolClear"
      | "arenaReset"
      | "arenaRewind";
  }
>;

interface ContainerArgInput {
  readonly expr: IrExpr;
  readonly isVec?: boolean;
}

export interface ContainerOpSpec<N> {
  readonly method: string;
  readonly targetIsSlice?: (n: N) => boolean;
  readonly args: (n: N) => readonly ContainerArgInput[];
  readonly trap: "never" | "always" | "checked";
  readonly returnsOkBool?: boolean;
  readonly passChecked?: (n: N) => boolean;
  readonly pos?: (n: N) => IrPos;
  readonly tmpPrefix?: string;
  readonly customFn?: (n: N, reg: CTypeRegistry) => string;
}

export const CONTAINER_EXPR_SPECS: {
  readonly [K in ContainerExprNode["k"]]: ContainerOpSpec<Extract<ContainerExprNode, { readonly k: K }>>;
} = {
  vecPop: { method: "pop", args: () => [], trap: "never", tmpPrefix: "pop" },
  poolFirstHandle: { method: "first_handle", args: () => [], trap: "never", tmpPrefix: "pfh" },
  arenaMark: { method: "mark", args: () => [], trap: "never", tmpPrefix: "amrk" },
  ringPop: { method: "pop", args: () => [], trap: "never", tmpPrefix: "rpop" },
  vecTryPush: { method: "try_push", args: (e) => [{ expr: e.value }], trap: "never", tmpPrefix: "tpush" },
  poolInsert: { method: "insert", args: (e) => [{ expr: e.value }], trap: "never", tmpPrefix: "pins" },
  ringPush: { method: "push", args: (e) => [{ expr: e.value }], trap: "never", tmpPrefix: "rpush" },
  poolHas: { method: "has", args: (e) => [{ expr: e.handle }], trap: "never" },
  poolGet: { method: "get", args: (e) => [{ expr: e.handle }], trap: "always", pos: (e) => e.pos, tmpPrefix: "pget" },
  poolRemove: { method: "remove", args: (e) => [{ expr: e.handle }], trap: "always", pos: (e) => e.pos, tmpPrefix: "prem" },
  poolNextHandle: { method: "next_handle", args: (e) => [{ expr: e.handle }], trap: "always", pos: (e) => e.pos, tmpPrefix: "pnh" },
  arenaView: {
    method: "view",
    args: (e) => [{ expr: e.buf }],
    trap: "always",
    pos: (e) => e.pos,
    tmpPrefix: "avw",
    customFn: (e, reg) => reg.arenaViewFnName(e.ty.k === "slice" ? e.ty.elem : e.ty),
  },
  vecSwapRemove: {
    method: "swap_remove",
    args: (e) => [{ expr: e.index }],
    trap: "checked",
    passChecked: (e) => e.checked,
    pos: (e) => e.pos,
    tmpPrefix: "srem",
  },
  borrowSlice: {
    method: "borrow",
    targetIsSlice: (e) => e.isVec,
    args: (e) => [{ expr: e.start }, { expr: e.end }],
    trap: "checked",
    passChecked: (e) => e.checked,
    pos: (e) => e.pos,
    tmpPrefix: "bsl",
  },
};

export const CONTAINER_STMT_SPECS: {
  readonly [K in ContainerStmtNode["k"]]: ContainerOpSpec<Extract<ContainerStmtNode, { readonly k: K }>>;
} = {
  vecClear: { method: "clear", args: () => [], trap: "never" },
  poolClear: { method: "clear", args: () => [], trap: "never" },
  arenaReset: { method: "reset", args: () => [], trap: "never" },
  vecPush: { method: "push", args: (s) => [{ expr: s.value }], trap: "always", returnsOkBool: true, pos: (s) => s.pos },
  vecReserve: { method: "reserve", args: (s) => [{ expr: s.minCap }], trap: "always", pos: (s) => s.pos },
  vecExtendFromSlice: {
    method: "extend_from_slice",
    args: (s) => [{ expr: s.src, isVec: s.srcIsVec }],
    trap: "always",
    pos: (s) => s.pos,
  },
  arenaRewind: { method: "rewind", args: (s) => [{ expr: s.mark }], trap: "always", pos: (s) => s.pos },
  poolSet: { method: "set", args: (s) => [{ expr: s.handle }, { expr: s.value }], trap: "always", pos: (s) => s.pos },
  sliceCopyFrom: {
    method: "copy_from",
    targetIsSlice: (s) => s.targetIsVec,
    args: (s) => [{ expr: s.src, isVec: s.srcIsVec }],
    trap: "always", // T013 overlap check can still trap even when checked === false
    passChecked: (s) => s.checked !== false,
    pos: (s) => s.pos,
  },
};

export const CONTAINER_PROP_FIELDS = {
  length: "len",
  capacity: "cap",
  used: "offset",
} as const;

export const MATH_UNARY_C: Partial<Record<IrMathOp, string>> = {
  abs: "fabs",
  sqrt: "sqrt",
  floor: "floor",
  ceil: "ceil",
  trunc: "trunc",
  round: "triad_math_round",
  sign: "triad_math_sign",
};

export const EQ_STRUCT_FIELDS: Partial<Record<StrictType["k"], readonly string[]>> = {
  handle: ["pool_id", "index", "gen"],
  arenaBuf: ["arena_id", "offset", "len", "depth", "gen"],
  arenaMark: ["arena_id", "offset", "depth", "gen"],
};

export const INT_BINOP_SPECS: Partial<
  Record<IrBinOp, { readonly checked?: string; readonly unchecked: string }>
> = {
  "+": { checked: "add", unchecked: "wrap_add" },
  "-": { checked: "sub", unchecked: "wrap_sub" },
  "*": { checked: "mul", unchecked: "wrap_mul" },
  wrapAdd: { unchecked: "wrap_add" },
  wrapSub: { unchecked: "wrap_sub" },
  wrapMul: { unchecked: "wrap_mul" },
  divTrunc: { checked: "div", unchecked: "div_unchecked" },
  "/": { checked: "div", unchecked: "div_unchecked" },
  "<<": { checked: "shl", unchecked: "shl_unchecked" },
  ">>": { checked: "shr", unchecked: "shr_unchecked" },
  ">>>": { checked: "ushr", unchecked: "ushr_unchecked" },
  "&": { unchecked: "bitand" },
  "|": { unchecked: "bitor" },
  "^": { unchecked: "bitxor" },
};

function smallLeafFieldCount(t: StrictType): number {
  switch (t.k) {
    case "void":
    case "never":
    case "bool":
    case "num":
    case "undefined":
    case "strLit":
    case "strLitUnion":
    case "alloc":
    case "ffi":
    case "ptr":
    case "handle":
    case "arenaMark":
    case "arenaBuf":
    case "ref":
    case "mut":
      return 1;
    case "slice":
      return 2;
    case "option":
      return 1 + smallLeafFieldCount(t.inner);
    case "result":
      return 1 + Math.max(smallLeafFieldCount(t.ok), smallLeafFieldCount(t.err));
    case "record": {
      if (t.ownedStruct) return Infinity;
      let total = 0;
      for (const f of t.fields) {
        total += smallLeafFieldCount(f.type);
        if (total > 8) return Infinity;
      }
      return Math.max(total, 1);
    }
    default:
      return Infinity;
  }
}

// Pure zero-call functions with small value frames cannot recurse, so skipping C stack probes lets -O2/-O3 inline them cleanly.
export function isPureSmallLeafFn(fn: IrFn): boolean {
  if (fn.ownedSlots.length !== 0 || (fn.resourceSlots?.length ?? 0) !== 0) return false;
  if (smallLeafFieldCount(fn.ret) > 8) return false;
  let totalFields = 0;
  for (const p of fn.params) {
    const n = smallLeafFieldCount(p.ty);
    if (n > 8) return false;
    totalFields += n;
  }
  for (const s of fn.slots) {
    if (s.isParam) continue;
    const n = smallLeafFieldCount(s.ty);
    if (n > 8) return false;
    totalFields += n;
  }
  if (totalFields > 16) return false;
  if (someIrExprInStmts(fn.body, (e) => e.k === "call" || e.k === "cCall")) return false;
  return !fn.ensures.some((ens) => someIrExprInStmts(ens.body, (e) => e.k === "call" || e.k === "cCall"));
}

function typeHasPtrOrC(t: StrictType): boolean {
  switch (t.k) {
    case "ptr":
    case "chandle":
    case "cstruct":
    case "ctype":
      return true;
    case "ref":
    case "mut":
    case "option":
    case "resource":
      return typeHasPtrOrC(t.inner);
    case "vec":
    case "slice":
    case "pool":
    case "ringTx":
    case "ringRx":
    case "arenaBuf":
      return typeHasPtrOrC(t.elem);
    case "record":
      return t.fields.some((f) => typeHasPtrOrC(f.type));
    case "result":
      return typeHasPtrOrC(t.ok) || typeHasPtrOrC(t.err);
    case "taggedUnion":
      return t.variants.some((v) => v.fields.some((f) => typeHasPtrOrC(f.type)));
    case "fn":
      return t.params.some(typeHasPtrOrC) || typeHasPtrOrC(t.ret);
    default:
      return false;
  }
}

function isPtrOrCCallExpr(e: IrExpr): boolean {
  switch (e.k) {
    case "cCall":
    case "cConst":
    case "cStructLit":
    case "cfn":
    case "ptrBox":
    case "ptrNull":
    case "ptrSizeOf":
    case "ptrIsNull":
    case "ptrCast":
    case "ptrRead":
    case "ptrOffset":
    case "ptrSlice":
    case "ptrBorrow":
    case "ptrUnbox":
    case "ptrCstr":
    case "ptrOfSlice":
    case "cHandleCreate":
    case "cHandleGet":
      return true;
    default:
      return false;
  }
}

/**
 * Returns the set of `Ref<Slice<T>>` / `Mut<Slice<T>>` parameter slot IDs that can safely be bound
 * to local `restrict` pointers. Strictly requires `!fn.unsafe`, zero `Ptr`/`cCall` aliasing in the
 * function, no reassignment of the slice slot, and that every access to the slot goes exclusively
 * through the `restrict` binding (`sliceGet`, `sliceSet`, `sliceFill`, `containerProp("length")`).
 */
export function computeRestrictSliceParams(fn: IrFn): ReadonlySet<IrSlotId> {
  if (fn.unsafe) return new Set();
  const candidates = new Set<IrSlotId>();
  for (const p of fn.params) {
    if (typeHasPtrOrC(p.ty)) return new Set();
    if ((p.ty.k === "ref" || p.ty.k === "mut") && p.ty.inner.k === "slice") {
      candidates.add(p.id);
    }
  }
  if (candidates.size === 0) return candidates;
  if (typeHasPtrOrC(fn.ret)) return new Set();
  for (const s of fn.slots) {
    if (typeHasPtrOrC(s.ty)) return new Set();
  }
  if (
    someIrExprInStmts(fn.body, isPtrOrCCallExpr) ||
    fn.ensures.some((ens) => someIrExprInStmts(ens.body, isPtrOrCCallExpr))
  ) {
    return new Set();
  }

  const visitExpr = (e: IrExpr): void => {
    if (candidates.size === 0) return;
    if (e.k === "var") {
      candidates.delete(e.slot);
      return;
    }
    if (e.k === "sliceGet" && !e.isVec && e.target.k === "var" && candidates.has(e.target.slot)) {
      visitExpr(e.index);
      return;
    }
    if (e.k === "containerProp" && e.prop === "length" && e.target.k === "var" && candidates.has(e.target.slot)) {
      return;
    }
    forEachIrExprChild(e, visitExpr);
  };
  const visitStmts = (stmts: readonly IrStmt[]): void => {
    for (const s of stmts) {
      if (candidates.size === 0) return;
      if (s.k === "assign") {
        candidates.delete(s.slot);
        visitExpr(s.value);
        continue;
      }
      if (s.k === "sliceSet" && !s.isVec && s.target.k === "var" && candidates.has(s.target.slot)) {
        visitExpr(s.index);
        visitExpr(s.value);
        continue;
      }
      if (s.k === "sliceFill" && !s.isVec && s.target.k === "var" && candidates.has(s.target.slot)) {
        visitExpr(s.value);
        continue;
      }
      forEachIrStmtChild(s, visitExpr, visitStmts);
    }
  };
  visitStmts(fn.body);
  for (const ens of fn.ensures) visitStmts(ens.body);
  return candidates;
}

export function stmtsHaveDirectContinue(stmts: readonly IrStmt[] | undefined): boolean {
  if (!stmts) return false;
  for (const s of stmts) {
    if (s.k === "continue") return true;
    if (s.k === "if") {
      if (stmtsHaveDirectContinue(s.then) || stmtsHaveDirectContinue(s.else)) return true;
    } else if (s.k === "switch") {
      if (s.cases.some((c) => stmtsHaveDirectContinue(c.body))) return true;
    }
  }
  return false;
}
