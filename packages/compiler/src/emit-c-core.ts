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
  type IrMathOp,
  type IrModule,
  type IrMutantSpec,
  type IrPos,
  type IrRange,
  type IrResourceSlot,
  type IrSlot,
  type IrSlotId,
  type IrStmt,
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

export type { IrMutantSpec } from "./ir.ts";

export interface EmitCCoreMutateOptions {
  /** Eligible IrFn names (`IrFn.name`) -> assigned sequential function ID (0..N-1). */
  readonly targetFnIds: ReadonlyMap<string, number>;
  /** Optional `// triad-equivalent[op,...]: reason` suppression check. */
  readonly isSuppressed?: (file: string, line: number, op: string) => boolean;
  /** Mutable output array collecting every emitted IR mutant (1-based `id`). */
  readonly mutants: IrMutantSpec[];
}

export interface EmitCCoreOptions {
  /** If false, omits `#include` / runtime preamble (only emits typedefs + functions). Defaults to true. */
  readonly includePreamble?: boolean;
  /** Function linkage prefix (defaults to `"static TRIAD_UNUSED"`). */
  readonly fnLinkage?: string;
  /** Optional pre-populated type registry (used by wrapper emitters such as Node-API to guarantee layout ID alignment). */
  readonly registry?: CTypeRegistry;
  /** Optional Stage 4C single-build IR mutation instrumentation (`#if defined(TRIAD_MUTATE) && TRIAD_MUTATE`). */
  readonly mutate?: EmitCCoreMutateOptions;
}

export interface EmittedCCoreBundle {
  readonly code: string;
  readonly registry: CTypeRegistry;
}

function arenaAllocElem(e: Extract<IrExpr, { readonly k: "arenaAlloc" }>): StrictType {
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
function isAllBitsZeroIrExpr(e: IrExpr): boolean {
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

const IR_ARITH_MUT: Readonly<Partial<Record<IrBinOp, IrBinOp>>> = {
  "+": "-",
  "-": "+",
  "*": "+",
  wrapAdd: "wrapSub",
  wrapSub: "wrapAdd",
  wrapMul: "wrapAdd",
};

const IR_CMP_MUT: Readonly<Partial<Record<IrBinOp, IrBinOp>>> = {
  "<": "<=",
  "<=": "<",
  ">": ">=",
  ">=": ">",
  "===": "!==",
  "!==": "===",
};

const IR_LOGIC_MUT: Readonly<Partial<Record<IrBinOp, IrBinOp>>> = {
  "&&": "||",
  "||": "&&",
};

const isTagGuardExpr = (e: IrExpr): boolean =>
  e.k === "optionIsSome" || e.k === "resultIsOk" || e.k === "taggedKind";

const isUnionReadExpr = (e: IrExpr): boolean =>
  e.k === "optionUnwrap" || e.k === "resultUnwrapOk" || e.k === "resultUnwrapErr" || e.k === "taggedFieldGet";

const isOwnershipTransferExpr = (e: IrExpr): boolean =>
  e.k === "move" || e.k === "resourceTake" || e.k === "ptrUnbox";

const STMT_HAS_UNION_READ = 1;
const STMT_MAY_EXIT = 2;

const exprUnionReadCache = new WeakMap<IrExpr, boolean>();
const stmtSummaryCache = new WeakMap<IrStmt, number>();
const stmtsSummaryCache = new WeakMap<readonly IrStmt[], number>();

const exprHasTagGuard = (e: IrExpr): boolean => someIrExpr(e, isTagGuardExpr);

function exprHasUnionRead(e: IrExpr): boolean {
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

function summarizeStmt(s: IrStmt): number {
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

const stmtsHaveUnionRead = (stmts: readonly IrStmt[] | undefined): boolean =>
  (summarizeStmts(stmts) & STMT_HAS_UNION_READ) !== 0;
const stmtsMayExit = (stmts: readonly IrStmt[] | undefined): boolean =>
  (summarizeStmts(stmts) & STMT_MAY_EXIT) !== 0;
const stmtHasMoveOrTake = (s: IrStmt): boolean => someIrExprInStmts([s], isOwnershipTransferExpr);

function typeContainsNarrowableOrOwned(t: StrictType): boolean {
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

interface EnsuresReturnTarget {
  readonly okVar: string;
  readonly doneLabel: string;
  usedLabel: boolean;
}

type UnwrapExpr = Extract<
  IrExpr,
  { readonly k: "optionUnwrap" | "resultUnwrapOk" | "resultUnwrapErr" | "taggedFieldGet" }
>;

interface UnwrapAccessSpec {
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

function unwrapAccessSpec(e: UnwrapExpr): UnwrapAccessSpec {
  if (e.k !== "taggedFieldGet") return UNWRAP_FIXED_SPECS[e.k];
  const u = unwrapBorrow(e.target.ty);
  const vIdx = u.k === "taggedUnion" ? u.variants.findIndex((v) => v.tag === e.tag) : 0;
  const idx = vIdx >= 0 ? vIdx : 0;
  return {
    member: `u.v_${idx}.${cFieldName(e.field)}`,
    mismatch: (acc, isPtr) => (isPtr ? `(${acc})->tag != ${idx + 1}u` : `${acc}.tag != ${idx + 1}u`),
  };
}

type ContainerCreateNode = Extract<
  IrExpr,
  { readonly k: "vecCreate" | "poolCreate" | "ringCreate" | "arenaCreate" }
>;

interface ContainerCreateSpec<N extends ContainerCreateNode> {
  readonly tmp: string;
  readonly suppressDirectLit: boolean;
  readonly arg: (e: N) => IrExpr;
  readonly fnName: (e: N, reg: CTypeRegistry) => string;
}

const CONTAINER_CREATE_SPECS: {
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

type ContainerExprNode = Extract<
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

type ContainerStmtNode = Extract<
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

interface ContainerOpSpec<N> {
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

const CONTAINER_EXPR_SPECS: {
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

const CONTAINER_STMT_SPECS: {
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

const CONTAINER_PROP_FIELDS = {
  length: "len",
  capacity: "cap",
  used: "offset",
} as const;

const MATH_UNARY_C: Partial<Record<IrMathOp, string>> = {
  abs: "fabs",
  sqrt: "sqrt",
  floor: "floor",
  ceil: "ceil",
  trunc: "trunc",
  round: "triad_math_round",
  sign: "triad_math_sign",
};

const EQ_STRUCT_FIELDS: Partial<Record<StrictType["k"], readonly string[]>> = {
  handle: ["pool_id", "index", "gen"],
  arenaBuf: ["arena_id", "offset", "len", "depth", "gen"],
  arenaMark: ["arena_id", "offset", "depth", "gen"],
};

const INT_BINOP_SPECS: Partial<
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
function isPureSmallLeafFn(fn: IrFn): boolean {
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
function computeRestrictSliceParams(fn: IrFn): ReadonlySet<IrSlotId> {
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

function stmtsHaveDirectContinue(stmts: readonly IrStmt[] | undefined): boolean {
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

class FnEmitter {
  private readonly fn: IrFn;
  private readonly fnByName: ReadonlyMap<string, IrFn>;
  private readonly reg: CTypeRegistry;
  private readonly slotMap: ReadonlyMap<IrSlotId, IrSlot>;
  private readonly resourceSlotById: ReadonlyMap<IrSlotId, IrResourceSlot>;
  private readonly restrictSliceParams: ReadonlySet<IrSlotId>;
  private readonly mutate: EmitCCoreMutateOptions | undefined;
  private readonly fnId: number;
  private readonly isLeafInline: boolean;
  private nextTmp = 0;
  private nextLabel = 0;
  private usedCleanup = false;
  private inContractDepth = 0;
  private inForStepDepth = 0;
  private suppressDirectLit = false;
  private readonly activeTempCleanup: { readonly cVar: string; readonly ty: StrictType }[] = [];
  private ensuresTarget: EnsuresReturnTarget | undefined = undefined;

  constructor(
    fn: IrFn,
    fnByName: ReadonlyMap<string, IrFn>,
    reg: CTypeRegistry,
    mutate?: EmitCCoreMutateOptions,
    cfnTargetNames?: ReadonlySet<string>,
  ) {
    this.fn = fn;
    this.fnByName = fnByName;
    this.reg = reg;
    this.mutate = mutate;
    this.fnId = mutate && !fn.unsafe ? (mutate.targetFnIds.get(fn.name) ?? -1) : -1;
    // Keep stack-limit/call-depth probes on cfn targets (may run on tight foreign C pthread stacks).
    this.isLeafInline =
      mutate === undefined && !cfnTargetNames?.has(fn.name) && isPureSmallLeafFn(fn);
    this.restrictSliceParams = computeRestrictSliceParams(fn);
    this.slotMap = new Map(fn.slots.map((s) => [s.id, s]));
    this.resourceSlotById = new Map((fn.resourceSlots ?? []).map((rs) => [rs.slot, rs]));
  }

  private effectiveLinkage(linkage: string): string {
    return this.isLeafInline && linkage === "static TRIAD_UNUSED"
      ? "static inline TRIAD_UNUSED"
      : linkage;
  }

  private get mutateEnabled(): boolean {
    return this.mutate !== undefined;
  }

  private canMutate(): boolean {
    return this.mutate !== undefined && this.fnId >= 0 && this.inContractDepth === 0;
  }

  private addMutant(op: string, range: IrRange, isDeleteStmt = false): number | undefined {
    if (!this.canMutate()) return undefined;
    if (this.mutate!.isSuppressed?.(this.fn.file, range.start.line, op)) return undefined;
    const id = this.mutate!.mutants.length + 1;
    this.mutate!.mutants.push({
      id,
      fnId: this.fnId,
      fn: this.fn.name,
      sourceName: this.fn.sourceName,
      file: this.fn.file,
      op,
      range,
      isDeleteStmt,
    });
    return id;
  }

  private emitExprSuppressingDirectLit(e: IrExpr, out: string[], indent: string): string {
    const prev = this.suppressDirectLit;
    this.suppressDirectLit = true;
    try {
      return this.emitExpr(e, out, indent);
    } finally {
      this.suppressDirectLit = prev;
    }
  }

  private tmp(prefix = "t"): string {
    return `__${prefix}_${this.nextTmp++}`;
  }

  private emitDropActiveTemps(out: string[], indent: string): void {
    for (let i = this.activeTempCleanup.length - 1; i >= 0; i--) {
      const item = this.activeTempCleanup[i]!;
      const dropFn = this.reg.dropFnName(item.ty);
      if (dropFn) out.push(`${indent}${dropFn}(ctx, &${item.cVar});`);
    }
  }

  private emitTrapCheck(out: string[], indent: string): void {
    this.usedCleanup = true;
    if (this.activeTempCleanup.length === 0) {
      out.push(`${indent}if (TRIAD_UNLIKELY(ctx->trap_code)) goto __triad_cleanup;`);
      return;
    }
    out.push(`${indent}if (TRIAD_UNLIKELY(ctx->trap_code)) {`);
    this.emitDropActiveTemps(out, indent + "  ");
    out.push(`${indent}  goto __triad_cleanup;`);
    out.push(`${indent}}`);
  }

  private emitBranchOnFalse(okExpr: string, out: string[], indent: string): void {
    this.usedCleanup = true;
    if (this.activeTempCleanup.length === 0) {
      out.push(`${indent}if (TRIAD_UNLIKELY(!${okExpr})) goto __triad_cleanup;`);
      return;
    }
    out.push(`${indent}if (TRIAD_UNLIKELY(!${okExpr})) {`);
    this.emitDropActiveTemps(out, indent + "  ");
    out.push(`${indent}  goto __triad_cleanup;`);
    out.push(`${indent}}`);
  }

  private emitGotoCleanup(out: string[], indent: string): void {
    this.usedCleanup = true;
    this.emitDropActiveTemps(out, indent);
    out.push(`${indent}goto __triad_cleanup;`);
  }

  private emitTrapIf(
    cond: string,
    code: number,
    line: number,
    col: number,
    msg: string,
    out: string[],
    indent: string,
  ): void {
    out.push(`${indent}if (TRIAD_UNLIKELY(${cond})) {`);
    out.push(`${indent}  triad_set_trap(ctx, ${code}, ${line}, ${col}, ${cStringLiteral(msg)}, __triad_file);`);
    this.emitGotoCleanup(out, indent + "  ");
    out.push(`${indent}}`);
  }

  private emitMutStep(out: string[], indent: string): void {
    if (!this.mutateEnabled) return;
    out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
    out.push(`${indent}if (!triad_mut_step(ctx, __triad_file)) goto __triad_cleanup;`);
    out.push("#endif");
  }

  private emitCondExpr(
    cond: IrExpr,
    suppressGuard: boolean,
    out: string[],
    indent: string,
    suppressDirect = false,
  ): string {
    if (suppressGuard) this.inContractDepth++;
    try {
      return suppressDirect
        ? this.emitExprSuppressingDirectLit(cond, out, indent)
        : this.emitExpr(cond, out, indent);
    } finally {
      if (suppressGuard) this.inContractDepth--;
    }
  }

  private emitCondMutFlip(condC: string, mutId: number | undefined, out: string[], indent: string): string {
    if (mutId === undefined) return `(bool)(${condC})`;
    const tc = this.tmp("mc");
    out.push(`${indent}bool ${tc} = (bool)(${condC});`);
    out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
    out.push(`${indent}if (triad_mut_hit(ctx, ${mutId})) ${tc} = !${tc};`);
    out.push("#endif");
    return tc;
  }

  /** Defense-in-depth runtime tag guard emitted only under `TRIAD_MUTATE` to make C11 union-read UB impossible even under aliased-boolean mutations. */
  private emitMutUnionGuard(
    mismatchCond: string,
    dropTemp: { readonly cVar: string; readonly ty: StrictType } | undefined,
    out: string[],
    indent: string,
  ): void {
    if (!this.mutateEnabled) return;
    out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
    out.push(`${indent}if (${mismatchCond}) {`);
    if (dropTemp && isOwnedStrictType(dropTemp.ty)) {
      const dropFn = this.reg.dropFnName(dropTemp.ty);
      if (dropFn) out.push(`${indent}  ${dropFn}(ctx, &${dropTemp.cVar});`);
    }
    out.push(`${indent}  triad_set_trap(ctx, 8, 0, 0, "mutated union tag mismatch", __triad_file);`);
    this.emitGotoCleanup(out, indent + "  ");
    out.push(`${indent}}`);
    out.push("#endif");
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

  private emitPlaceField(target: IrExpr, member: string, out: string[], indent: string): string {
    if (isAddressablePlace(target)) {
      return `${this.emitLValueAddr(target, out, indent)}->${member}`;
    }
    return `${this.emitExpr(target, out, indent)}.${member}`;
  }

  private emitUnwrapExpr(e: UnwrapExpr, out: string[], indent: string): string {
    if (e.target.ty.k === "never") {
      this.emitExpr(e.target, out, indent);
      return this.reg.cZeroInit(e.ty);
    }
    const spec = unwrapAccessSpec(e);
    if (isAddressablePlace(e.target)) {
      const base = this.emitLValueAddr(e.target, out, indent);
      this.emitMutUnionGuard(spec.mismatch(base, true), undefined, out, indent);
      return `(${base}->${spec.member})`;
    }
    if (this.mutateEnabled) {
      const tTy = unwrapBorrow(e.target.ty);
      const v = this.emitExpr(e.target, out, indent);
      const tmp = this.tmp("uv");
      out.push(`${indent}${this.reg.cValType(tTy)} ${tmp} = ${v};`);
      this.emitMutUnionGuard(spec.mismatch(tmp, false), { cVar: tmp, ty: tTy }, out, indent);
      return `(${tmp}.${spec.member})`;
    }
    return `(${this.emitExpr(e.target, out, indent)}.${spec.member})`;
  }

  private emitTaggedWrap(
    ty: StrictType,
    inner: IrExpr,
    prefix: string,
    tagAssign: string,
    valField: string,
    out: string[],
    indent: string,
  ): string {
    const v = this.emitExpr(inner, out, indent);
    if (inner.ty.k === "never") return this.reg.cZeroInit(ty);
    const t = this.tmp(prefix);
    out.push(`${indent}${this.reg.cValType(ty)} ${t} = ${this.reg.cZeroInit(ty)};`);
    out.push(`${indent}${t}.${tagAssign};`);
    out.push(`${indent}${t}.${valField} = ${v};`);
    return t;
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
      case "optionUnwrap":
      case "resultUnwrapOk":
      case "resultUnwrapErr":
      case "taggedFieldGet": {
        const spec = unwrapAccessSpec(e);
        const base = this.emitLValueAddr(e.target, out, indent);
        this.emitMutUnionGuard(spec.mismatch(base, true), undefined, out, indent);
        return `(&(${base}->${spec.member}))`;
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

  private slicePrefix(targetTy: StrictType): string {
    const u = unwrapBorrow(targetTy);
    const slTy = u.k === "vec" ? sliceT(u.elem) : u;
    return this.reg.sliceHelperPrefix(slTy as Extract<StrictType, { readonly k: "slice" }>);
  }

  private targetContainerPrefix(targetTy: StrictType): string {
    const u = unwrapBorrow(targetTy);
    switch (u.k) {
      case "vec":
        return this.reg.vecHelperPrefix(u);
      case "pool":
        return this.reg.poolHelperPrefix(u);
      case "ringTx":
        return this.reg.ringTxHelperPrefix(u);
      case "ringRx":
        return this.reg.ringRxHelperPrefix(u);
      case "arena":
        return "triad_arena";
      default:
        throw new Error(`emit-c: unexpected container type '${u.k}'`);
    }
  }

  private emitContainerCreate(e: ContainerCreateNode, out: string[], indent: string): string {
    const spec = CONTAINER_CREATE_SPECS[e.k] as ContainerCreateSpec<ContainerCreateNode>;
    const argExpr = spec.arg(e);
    const arg = spec.suppressDirectLit
      ? this.emitExprSuppressingDirectLit(argExpr, out, indent)
      : this.emitExpr(argExpr, out, indent);
    if (argExpr.ty.k === "never") return this.reg.cZeroInit(e.ty);
    const t = this.tmp(spec.tmp);
    out.push(
      `${indent}${this.reg.cValType(e.ty)} ${t} = ${spec.fnName(e, this.reg)}(ctx, ${arg}, ${e.pos.line}, ${e.pos.col}, __triad_file);`,
    );
    this.emitTrapCheck(out, indent);
    return t;
  }

  private emitContainerOp<N extends ContainerExprNode | ContainerStmtNode>(
    node: N,
    spec: ContainerOpSpec<N>,
    retTy: StrictType | undefined,
    out: string[],
    indent: string,
  ): string {
    const fallback = retTy ? this.reg.cZeroInit(retTy) : "";
    if (node.target.ty.k === "never") {
      this.emitExpr(node.target, out, indent);
      return fallback;
    }
    const isSliceTarget = spec.targetIsSlice !== undefined;
    const recv = isSliceTarget
      ? this.emitSliceArg(node.target, spec.targetIsSlice!(node), out, indent)
      : this.emitLValueAddr(node.target, out, indent);
    const evaled: string[] = [recv];
    for (const arg of spec.args(node)) {
      if (arg.expr.ty.k === "never") {
        for (const prev of evaled) out.push(`${indent}(void)(${prev});`);
        this.emitExpr(arg.expr, out, indent);
        return fallback;
      }
      evaled.push(
        arg.isVec !== undefined
          ? this.emitSliceArg(arg.expr, arg.isVec, out, indent)
          : this.emitExpr(arg.expr, out, indent),
      );
    }

    const fnName = spec.customFn
      ? spec.customFn(node, this.reg)
      : `${isSliceTarget ? this.slicePrefix(node.target.ty) : this.targetContainerPrefix(node.target.ty)}_${spec.method}`;

    const checked = spec.passChecked ? spec.passChecked(node) : false;
    const callArgs: string[] = [];
    if (spec.pos !== undefined || spec.trap !== "never") callArgs.push("ctx");
    callArgs.push(...evaled);
    if (spec.passChecked) callArgs.push(checked ? "true" : "false");
    if (spec.pos) {
      const p = spec.pos(node);
      callArgs.push(String(p.line), String(p.col), "__triad_file");
    }
    const callExpr = `${fnName}(${callArgs.join(", ")})`;
    const needsTrapCheck = spec.trap === "always" || (spec.trap === "checked" && checked);

    if (!retTy) {
      if (spec.returnsOkBool) {
        this.emitBranchOnFalse(callExpr, out, indent);
        return "";
      }
      out.push(`${indent}${callExpr};`);
      if (needsTrapCheck) this.emitTrapCheck(out, indent);
      return "";
    }
    if (!spec.tmpPrefix) return callExpr;
    const t = this.tmp(spec.tmpPrefix);
    out.push(`${indent}${this.reg.cValType(retTy)} ${t} = ${callExpr};`);
    if (needsTrapCheck) this.emitTrapCheck(out, indent);
    return t;
  }

  private emitExpr(e: IrExpr, out: string[], indent: string): string {
    const skipDirect = this.suppressDirectLit;
    this.suppressDirectLit = false;
    switch (e.k) {
      case "lit": {
        const orig = this.emitLit(e);
        if (!skipDirect && this.canMutate() && e.range) {
          if (e.ty.k === "bool") {
            const isTrue = Boolean(e.value);
            const id = this.addMutant(isTrue ? "true -> false" : "false -> true", e.range);
            if (id !== undefined) {
              const t = this.tmp("ml");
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
            if (!isZero && this.inForStepDepth > 0) return orig;
            const op = isZero ? "0 -> 1" : "num -> 0";
            const id = this.addMutant(op, e.range);
            if (id !== undefined) {
              const altVal =
                typeof e.value === "bigint" ? (isZero ? 1n : 0n) : isZero ? 1 : 0;
              const alt = formatNumLit(altVal, e.ty.name);
              const t = this.tmp("ml");
              out.push(`${indent}${this.reg.cValType(e.ty)} ${t} = ${orig};`);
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
        const t = this.tmp("mv");
        out.push(`${indent}${this.reg.cValType(e.ty)} ${t} = s_${e.slot};`);
        out.push(`${indent}triad_memset(&s_${e.slot}, 0, sizeof(s_${e.slot}));`);
        return t;
      }

      case "un": {
        const op =
          skipDirect && (e.op === "+" || e.op === "-")
            ? this.emitExprSuppressingDirectLit(e.expr, out, indent)
            : this.emitExpr(e.expr, out, indent);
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
        out.push(`${indent}${this.reg.cValType(e.ty)} ${t} = ${this.reg.cZeroInit(e.ty)};`);
        this.emitBranchOnFalse(
          `triad_neg_${numName}(ctx, ${op}, &${t}, ${e.pos.line}, ${e.pos.col}, __triad_file)`,
          out,
          indent,
        );
        return t;
      }

      case "bin": {
        if (e.op === "&&" || e.op === "||") {
          const l = this.emitExpr(e.left, out, indent);
          if (e.left.ty.k === "never") return this.reg.cZeroInit(e.ty);
          const t = this.tmp("log");
          out.push(`${indent}bool ${t} = ${l};`);
          const altLogic = IR_LOGIC_MUT[e.op];
          const mutId =
            altLogic &&
            e.range &&
            !exprHasTagGuard(e.left) &&
            !exprHasTagGuard(e.right) &&
            !exprHasUnionRead(e.right)
              ? this.addMutant(`${e.op} -> ${altLogic}`, e.range)
              : undefined;
          if (mutId !== undefined) {
            const go = this.tmp("lgo");
            out.push(`${indent}bool ${go} = ${e.op === "&&" ? t : `!${t}`};`);
            out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
            out.push(`${indent}if (triad_mut_hit(ctx, ${mutId})) ${go} = !${go};`);
            out.push("#endif");
            out.push(`${indent}if (${go}) {`);
          } else {
            out.push(`${indent}if (${e.op === "&&" ? t : `!${t}`}) {`);
          }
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
          const altCmp = IR_CMP_MUT[e.op];
          const mutId =
            altCmp &&
            e.range &&
            !exprHasTagGuard(e.left) &&
            !exprHasTagGuard(e.right)
              ? this.addMutant(`${e.op} -> ${altCmp}`, e.range)
              : undefined;
          if (mutId !== undefined) {
            if (e.op === "===" || e.op === "!==") {
              let lhs = l;
              if (lhs === r) {
                const tl = this.tmp("cmp");
                out.push(`${indent}${this.reg.cValType(unwrapBorrow(e.left.ty))} ${tl} = ${lhs};`);
                lhs = tl;
              }
              const tc = this.tmp("mcmp");
              out.push(`${indent}bool ${tc} = ${this.emitEquality(e.left.ty, lhs, r, e.op === "===")};`);
              out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
              out.push(`${indent}if (triad_mut_hit(ctx, ${mutId})) ${tc} = !${tc};`);
              out.push("#endif");
              return tc;
            }
            const tl = this.tmp("cmpl");
            const tr = this.tmp("cmpr");
            const tc = this.tmp("mcmp");
            out.push(`${indent}${this.reg.cValType(unwrapBorrow(e.left.ty))} ${tl} = ${l};`);
            out.push(`${indent}${this.reg.cValType(unwrapBorrow(e.right.ty))} ${tr} = ${r};`);
            out.push(`${indent}bool ${tc} = (${tl} ${e.op} ${tr});`);
            out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
            out.push(`${indent}if (triad_mut_hit(ctx, ${mutId})) ${tc} = (${tl} ${altCmp} ${tr});`);
            out.push("#endif");
            return tc;
          }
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
        const altArith = IR_ARITH_MUT[e.op];
        if (opTy.k === "num" && isFloatNum(opTy.name)) {
          if (altArith && e.range) {
            const mutId = this.addMutant(`${e.op} -> ${altArith}`, e.range);
            if (mutId !== undefined) {
              const tl = this.tmp("fal");
              const tr = this.tmp("far");
              const res = this.tmp("far_res");
              const cTy = this.reg.cValType(opTy);
              out.push(`${indent}${cTy} ${tl} = ${l};`);
              out.push(`${indent}${cTy} ${tr} = ${r};`);
              out.push(`${indent}${this.reg.cValType(e.ty)} ${res} = (${tl} ${e.op} ${tr});`);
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
          const mutId = this.addMutant(`${e.op} -> ${altArith}`, e.range);
          if (mutId !== undefined) {
            const tl = this.tmp("ial");
            const tr = this.tmp("iar");
            const res = this.tmp("iar_res");
            const cOpTy = this.reg.cValType(opTy);
            out.push(`${indent}${cOpTy} ${tl} = ${l};`);
            out.push(`${indent}${cOpTy} ${tr} = ${r};`);
            out.push(`${indent}${this.reg.cValType(e.ty)} ${res} = ${this.reg.cZeroInit(e.ty)};`);
            out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
            out.push(`${indent}if (triad_mut_hit(ctx, ${mutId})) {`);
            const altVal = this.emitIntBinOp(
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
            const origVal = this.emitIntBinOp(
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
        const val = skipDirect
          ? this.emitExprSuppressingDirectLit(e.expr, out, indent)
          : this.emitExpr(e.expr, out, indent);
        if (e.expr.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const fromNum: NumType = e.from.k === "num" ? e.from.name : e.to;
        if (!e.checked && (!isFloatNum(fromNum) || extractExactFloatLit(e.expr, e.from)?.kind === "int")) {
          return `((${cNumType(e.to)})(${val}))`;
        }
        const t = this.tmp("cast");
        const { expr, fallible } = emitCheckedCastCall(fromNum, e.to, val, e.pos.line, e.pos.col, t);
        if (!fallible) return expr;
        out.push(`${indent}${cNumType(e.to)} ${t} = ${this.reg.cZeroInit(e.ty)};`);
        this.emitBranchOnFalse(expr, out, indent);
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
            const a0 = this.tmp("mi");
            out.push(`${indent}double ${a0} = ${args[0]!};`);
            return `(isfinite(${a0}) && trunc(${a0}) == ${a0})`;
          }
        }
      }

      case "cond": {
        const hasUnionRead = exprHasUnionRead(e.then) || exprHasUnionRead(e.else);
        const c = this.emitCondExpr(e.cond, hasUnionRead && !exprHasTagGuard(e.cond), out, indent);
        if (e.cond.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const condId =
          e.range && !hasUnionRead && !exprHasTagGuard(e.cond)
            ? this.addMutant("cond -> !cond", e.range)
            : undefined;
        const condExpr = this.emitCondMutFlip(c, condId, out, indent);
        if (isVoidOrNever(e.ty)) {
          out.push(`${indent}if (${condExpr}) {`);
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
        out.push(`${indent}if (${condExpr}) {`);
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
        const raw = `(${this.emitPlaceField(e.target, fname, out, indent)})`;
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

      case "optionSome":
        return this.emitTaggedWrap(e.ty, e.value, "some", "some = true", "val", out, indent);

      case "optionNone":
        return this.reg.cZeroInit(e.ty);

      case "optionIsSome":
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return "false";
        }
        return `(${this.emitPlaceField(e.target, "some", out, indent)})`;

      case "resultOk":
        return this.emitTaggedWrap(e.ty, e.value, "ok", "tag = 1u", "u.ok", out, indent);

      case "resultErr":
        return this.emitTaggedWrap(e.ty, e.error, "err", "tag = 2u", "u.err", out, indent);

      case "resultIsOk":
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return "false";
        }
        return `(${this.emitPlaceField(e.target, "tag", out, indent)} == 1u)`;

      case "optionUnwrap":
      case "resultUnwrapOk":
      case "resultUnwrapErr":
      case "taggedFieldGet":
        return this.emitUnwrapExpr(e, out, indent);

      case "taggedKind": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const rawTag = `(${this.emitPlaceField(e.target, "tag", out, indent)})`;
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

      case "vecCreate":
      case "poolCreate":
      case "ringCreate":
      case "arenaCreate":
        return this.emitContainerCreate(e, out, indent);

      case "vecFilled": {
        const len = this.emitExpr(e.len, out, indent);
        if (e.len.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const vecTy = e.ty as Extract<StrictType, { readonly k: "vec" }>;
        if (!this.canMutate() && isAllBitsZeroIrExpr(e.value)) {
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

      case "arenaAlloc": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const addr = this.emitLValueAddr(e.target, out, indent);
        if (e.len.ty.k === "never") out.push(`${indent}(void)(${addr});`);
        const len = this.emitExpr(e.len, out, indent);
        if (e.len.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const elem = arenaAllocElem(e);
        if (!this.canMutate() && isAllBitsZeroIrExpr(e.init)) {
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

      case "sliceGet": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const restrictSlot =
          !e.isVec && e.target.k === "var" && this.restrictSliceParams.has(e.target.slot)
            ? e.target.slot
            : undefined;
        let dataExpr: string;
        let lenExpr: string;
        let slVar: string | undefined;
        if (restrictSlot !== undefined) {
          dataExpr = `__sp_${restrictSlot}`;
          lenExpr = `__rsl_${restrictSlot}`;
        } else {
          const recv = this.emitSliceArg(e.target, e.isVec, out, indent);
          const u = unwrapBorrow(e.target.ty);
          const slTy = u.k === "vec" ? sliceT(u.elem) : u;
          slVar = this.tmp("sl");
          out.push(`${indent}${this.reg.cValType(slTy)} ${slVar} = ${recv};`);
          dataExpr = `${slVar}.data`;
          lenExpr = `${slVar}.len`;
        }
        if (e.index.ty.k === "never") {
          if (slVar) out.push(`${indent}(void)(${slVar});`);
          this.emitExpr(e.index, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        const idxExpr = this.emitExpr(e.index, out, indent);
        const idx = this.tmp("sidx");
        out.push(`${indent}uint32_t ${idx} = ${idxExpr};`);
        if (e.checked) {
          this.emitTrapIf(`${idx} >= ${lenExpr}`, 2, e.pos.line, e.pos.col, "index out of bounds", out, indent);
        }
        const t = this.tmp("sget");
        out.push(`${indent}${this.reg.cValType(e.ty)} ${t} = ${dataExpr}[${idx}];`);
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
        return this.emitContainerOp(
          e,
          CONTAINER_EXPR_SPECS[e.k] as ContainerOpSpec<ContainerExprNode>,
          e.ty,
          out,
          indent,
        );

      case "containerProp": {
        if (e.target.ty.k === "never") {
          this.emitExpr(e.target, out, indent);
          return this.reg.cZeroInit(e.ty);
        }
        if (e.prop === "length" && e.target.k === "var" && this.restrictSliceParams.has(e.target.slot)) {
          return `__rsl_${e.target.slot}`;
        }
        const u = unwrapBorrow(e.target.ty);
        if (u.k === "slice" || u.k === "arenaBuf") {
          return `(${this.emitPlaceField(e.target, "len", out, indent)})`;
        }
        const addr = this.emitLValueAddr(e.target, out, indent);
        if (u.k === "ringTx" || u.k === "ringRx") {
          return `${this.targetContainerPrefix(u)}_cap(${addr})`;
        }
        if (e.prop === "remaining") return `(${addr}->cap - ${addr}->offset)`;
        return `(${addr}->${CONTAINER_PROP_FIELDS[e.prop]})`;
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
                this.emitTrapIf(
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
          `${indent}if (TRIAD_UNLIKELY(!triad_ctx_check_budget_alloc(ctx, (uint64_t)sizeof(${valC}), ${e.pos.line}, ${e.pos.col}, __triad_file))) {`,
        );
        this.emitGotoCleanup(out, indent + "  ");
        out.push(`${indent}}`);
        const tPtr = this.tmp("boxp");
        out.push("#ifndef TRIAD_FREESTANDING");
        out.push(
          `${indent}${ptrC} ${tPtr} = (${ptrC})(_Alignof(${valC}) > _Alignof(max_align_t) ? triad_aligned_alloc(_Alignof(${valC}), (sizeof(${valC}) + _Alignof(${valC}) - 1u) & ~(_Alignof(${valC}) - 1u)) : triad_malloc(sizeof(${valC})));`,
        );
        out.push("#else");
        out.push(`${indent}${ptrC} ${tPtr} = (${ptrC})triad_malloc(sizeof(${valC}));`);
        out.push("#endif");
        this.emitTrapIf(`!${tPtr}`, 6, e.pos.line, e.pos.col, "out of memory", out, indent);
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
        this.emitTrapIf(`!${tP}`, 15, e.pos.line, e.pos.col, "null pointer dereference in read", out, indent);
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
        this.emitTrapIf(`!${tP}`, 15, e.pos.line, e.pos.col, "null pointer arithmetic in offset", out, indent);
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
        this.emitTrapIf(`!${tP} && ${tL} > 0u`, 15, e.pos.line, e.pos.col, "null pointer in slice", out, indent);
        return `((${this.reg.cValType(e.ty)}){ (${elemC} *)(${isConst ? "const void *" : "void *"})${tP}, ${tL} })`;
      }

      case "ptrBorrow": {
        const p = this.emitExpr(e.target, out, indent);
        if (e.target.ty.k === "never") return "NULL";
        const tP = this.tmp("pbp");
        out.push(`${indent}${this.reg.cValType(e.target.ty)} ${tP} = ${p};`);
        this.emitTrapIf(`!${tP}`, 15, e.pos.line, e.pos.col, "null pointer dereference in borrow", out, indent);
        return tP;
      }

      case "ptrUnbox": {
        const p = this.emitExpr(e.target, out, indent);
        if (e.target.ty.k === "never") return this.reg.cZeroInit(e.ty);
        const tP = this.tmp("ubp");
        const valC = this.reg.cValType(e.ty);
        out.push(`${indent}${this.reg.cValType(e.target.ty)} ${tP} = ${p};`);
        this.emitTrapIf(`!${tP}`, 15, e.pos.line, e.pos.col, "null pointer dereference in unbox", out, indent);
        const tV = this.tmp("ubv");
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
        return `(${this.emitPlaceField(e.target, "ptr", out, indent)})`;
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
    const fields = EQ_STRUCT_FIELDS[unwrapBorrow(ty).k];
    if (fields) {
      const cmp = `(${fields.map((f) => `${l}.${f} == ${r}.${f}`).join(" && ")})`;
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
      out.push(`${indent}${this.reg.cValType(resTy)} ${t} = ${this.reg.cZeroInit(resTy)};`);
      this.emitBranchOnFalse(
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

  private emitResourceCleanup(
    out: string[],
    indent: string,
    res: {
      readonly slot: IrSlotId;
      readonly valTy: StrictType;
      readonly ctxTy?: StrictType;
      readonly cleanupFn: string;
    },
    unwind: boolean,
  ): void {
    const rv = this.tmp(unwind ? "crv" : "rv");
    const cd = this.tmp("cd");
    const sl = this.tmp("sl");
    out.push(`${indent}if (s_${res.slot}.active) {`);
    out.push(`${indent}  s_${res.slot}.active = false;`);
    out.push(`${indent}  ${this.reg.cValType(res.valTy)} ${rv} = s_${res.slot}.val;`);
    out.push(`${indent}  triad_memset(&s_${res.slot}.val, 0, sizeof(s_${res.slot}.val));`);
    let rc = "";
    if (res.ctxTy) {
      rc = this.tmp(unwind ? "crc" : "rc");
      out.push(`${indent}  ${this.reg.cValType(res.ctxTy)} ${rc} = s_${res.slot}.ctx;`);
      out.push(`${indent}  triad_memset(&s_${res.slot}.ctx, 0, sizeof(s_${res.slot}.ctx));`);
    }
    let tc = "";
    let tl = "";
    let tcol = "";
    let tm = "";
    let tf = "";
    if (unwind) {
      tc = this.tmp("tc");
      tl = this.tmp("tl");
      tcol = this.tmp("tcol");
      tm = this.tmp("tm");
      tf = this.tmp("tf");
      out.push(
        `${indent}  int32_t ${tc} = ctx->trap_code;`,
        `${indent}  int32_t ${tl} = ctx->trap_line;`,
        `${indent}  int32_t ${tcol} = ctx->trap_col;`,
        `${indent}  const char *${tm} = ctx->trap_msg;`,
        `${indent}  const char *${tf} = ctx->trap_file;`,
        `${indent}  triad_clear_trap(ctx);`,
      );
    }
    // Grant bounded call-depth/stack headroom once at top-level cleanup entry so normal-exit/unwind
    // Resource cleanup at call_depth == TRIAD_MAX_CALL_DEPTH still runs while recursive cleanups still trap T006.
    out.push(`${indent}  uint32_t ${cd} = ctx->call_depth;`);
    out.push(`${indent}  uintptr_t ${sl} = ctx->stack_limit;`);
    out.push(`${indent}  if (ctx->cleanup_depth == 0u) {`);
    out.push(`${indent}    if (ctx->call_depth > TRIAD_MAX_CALL_DEPTH - 256u) ctx->call_depth = TRIAD_MAX_CALL_DEPTH - 256u;`);
    out.push(`${indent}    if (ctx->stack_limit > ctx->stack_base) ctx->stack_limit = ctx->stack_base + (ctx->stack_limit - ctx->stack_base) / 2u;`);
    out.push(`${indent}  }`);
    let msl = "";
    if (this.mutateEnabled) {
      msl = this.tmp("msl");
      out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
      out.push(`${indent}  uint64_t ${msl} = triad_mut_grant_cleanup_headroom(ctx);`);
      out.push("#endif");
    }
    out.push(`${indent}  ctx->cleanup_depth++;`);
    if (unwind) out.push(`${indent}  ctx->unwinding++;`);
    if (res.ctxTy) {
      out.push(`${indent}  ${cFnName(res.cleanupFn)}(ctx, ${rc}, ${rv});`);
    } else {
      out.push(`${indent}  ${cFnName(res.cleanupFn)}(ctx, ${rv});`);
    }
    if (unwind) out.push(`${indent}  ctx->unwinding--;`);
    out.push(`${indent}  ctx->cleanup_depth--;`);
    if (this.mutateEnabled) {
      out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
      out.push(`${indent}  ctx->mut_step_limit = ${msl};`);
      out.push("#endif");
    }
    out.push(`${indent}  ctx->call_depth = ${cd};`);
    out.push(`${indent}  ctx->stack_limit = ${sl};`);
    if (unwind) {
      out.push(
        `${indent}  if (${tc}) {`,
        `${indent}    ctx->trap_code = ${tc};`,
        `${indent}    ctx->trap_line = ${tl};`,
        `${indent}    ctx->trap_col = ${tcol};`,
        `${indent}    ctx->trap_msg = ${tm};`,
        `${indent}    ctx->trap_file = ${tf};`,
        `${indent}  }`,
      );
    } else {
      this.emitTrapCheck(out, indent + "  ");
    }
    out.push(`${indent}}`);
  }

  private emitDrop(d: IrDropStmt, out: string[], indent: string): void {
    if (d.k === "resourceDrop") {
      this.emitResourceCleanup(out, indent, d, false);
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
    this.inContractDepth++;
    try {
      for (const inv of invs) {
        if (inv.checked === false) continue;
        if (inv.pre && inv.pre.length > 0) {
          this.emitStmts(inv.pre, out, indent);
        }
        const c = this.emitExpr(inv.cond, out, indent);
        if (inv.cond.ty.k === "never") continue;
        this.emitTrapIf(`!(${c})`, 10, inv.pos.line, inv.pos.col, "invariant violated", out, indent);
      }
    } finally {
      this.inContractDepth--;
    }
  }

  private emitEnsuresChecks(out: string[], indent: string): void {
    if (this.fn.ensures.length === 0) return;
    this.inContractDepth++;
    const savedTarget = this.ensuresTarget;
    try {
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
        this.emitTrapIf(`!${okVar}`, 5, ens.pos.line, ens.pos.col, "ensures violated", out, indent + "  ");
        out.push(`${indent}}`);
      }
    } finally {
      this.ensuresTarget = savedTarget;
      this.inContractDepth--;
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

  private stmtRangeOf(s: IrStmt): IrRange | undefined {
    return "range" in s ? s.range : undefined;
  }

  private isDeletableStmt(s: IrStmt): boolean {
    if (this.stmtRangeOf(s) === undefined) return false;
    if (stmtHasMoveOrTake(s)) return false;
    if (someIrExprInStmts([s], (e) => e.ty.k === "never")) return false;
    switch (s.k) {
      case "expr":
        return !isOwnedStrictType(s.expr.ty);
      case "assign": {
        const slotTy = this.slotMap.get(s.slot)?.ty;
        return slotTy !== undefined && !typeContainsNarrowableOrOwned(slotTy);
      }
      case "fieldAssign": {
        const targetU = unwrapBorrow(s.target.ty);
        const discField = targetU.k === "taggedUnion" ? targetU.discriminant : "kind";
        return s.field !== discField && !typeContainsNarrowableOrOwned(s.ty);
      }
      case "vecPush":
      case "vecReserve":
      case "vecExtendFromSlice":
      case "vecClear":
      case "sliceSet":
      case "sliceFill":
      case "sliceCopyFrom":
      case "poolSet":
      case "poolClear":
      case "arenaReset":
      case "arenaRewind":
      case "ptrWrite":
        return true;
      default:
        return false;
    }
  }

  private emitStmts(
    stmts: readonly IrStmt[],
    out: string[],
    indent: string,
    stmtOpts?: {
      readonly inLoopHeader?: boolean;
      readonly leadingRequires?: boolean;
      readonly subsequentUnionRead?: boolean;
    },
  ): void {
    const isContractPreStmt = (st: IrStmt): boolean =>
      "fromContract" in st && st.fromContract === true;
    let leadingContractEnd = 0;
    if (stmtOpts?.leadingRequires) {
      let lastReq = -1;
      for (let k = 0; k < stmts.length; k++) {
        const st = stmts[k]!;
        if (st.k === "requires") {
          lastReq = k;
        } else if (isContractPreStmt(st)) {
          continue;
        } else if (
          this.stmtRangeOf(st) !== undefined ||
          st.k === "return" ||
          st.k === "break" ||
          st.k === "continue" ||
          st.k === "while" ||
          st.k === "doWhile" ||
          st.k === "for" ||
          st.k === "switch"
        ) {
          break;
        }
      }
      leadingContractEnd = lastReq + 1;
    }

    let hasUnionReadAfter: boolean[] | undefined;
    if (this.canMutate()) {
      hasUnionReadAfter = new Array<boolean>(stmts.length);
      let tailHasUnion = stmtOpts?.subsequentUnionRead === true;
      for (let i = stmts.length - 1; i >= 0; i--) {
        hasUnionReadAfter[i] = tailHasUnion;
        if (!tailHasUnion && (summarizeStmt(stmts[i]!) & STMT_HAS_UNION_READ) !== 0) {
          tailHasUnion = true;
        }
      }
    }

    for (let i = 0; i < stmts.length; i++) {
      const s = stmts[i]!;
      const inLeadingContract = i < leadingContractEnd;
      const inContractStmt = inLeadingContract || isContractPreStmt(s);
      if (inContractStmt) this.inContractDepth++;
      try {
        const stmtRange = this.stmtRangeOf(s);
        const delId =
          !stmtOpts?.inLoopHeader && stmtRange !== undefined && this.isDeletableStmt(s)
            ? this.addMutant("delete-stmt", stmtRange, true)
            : undefined;
        let innerIndent = indent;
        if (delId !== undefined) {
          out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
          out.push(`${indent}if (!triad_mut_hit(ctx, ${delId}))`);
          out.push("#endif");
          out.push(`${indent}{`);
          innerIndent = indent + "  ";
        }
        switch (s.k) {
          case "drop":
          case "dropField":
          case "resourceDrop":
            this.emitDrop(s, out, innerIndent);
            break;

          case "resourceInit": {
            const cleanupStart = this.activeTempCleanup.length;
            const v = this.emitExpr(s.value, out, innerIndent);
            if (s.value.ty.k === "never") break;
            const tVal = this.tmp("rinit");
            out.push(`${innerIndent}${this.reg.cValType(s.valTy)} ${tVal} = ${v};`);
            if (isOwnedStrictType(s.valTy)) {
              this.activeTempCleanup.push({ cVar: tVal, ty: s.valTy });
            }
            if (s.ctxTy && s.ctx) {
              const c = this.emitExpr(s.ctx, out, innerIndent);
              if (s.ctx.ty.k === "never") {
                this.activeTempCleanup.length = cleanupStart;
                break;
              }
              out.push(`${innerIndent}s_${s.slot}.ctx = ${c};`);
            }
            out.push(`${innerIndent}s_${s.slot}.val = ${tVal};`);
            out.push(`${innerIndent}s_${s.slot}.active = true;`);
            this.activeTempCleanup.length = cleanupStart;
            break;
          }

          case "ptrWrite": {
            if (s.target.ty.k === "never") {
              this.emitExpr(s.target, out, innerIndent);
              break;
            }
            const p = this.emitExpr(s.target, out, innerIndent);
            if (s.value.ty.k === "never") {
              out.push(`${innerIndent}(void)(${p});`);
              this.emitExpr(s.value, out, innerIndent);
              break;
            }
            const v = this.emitExpr(s.value, out, innerIndent);
            const tP = this.tmp("pwp");
            out.push(`${innerIndent}${this.reg.cValType(s.target.ty)} ${tP} = ${p};`);
            this.emitTrapIf(`!${tP}`, 15, s.pos.line, s.pos.col, "null pointer dereference in write", out, innerIndent);
            out.push(`${innerIndent}*${tP} = ${v};`);
            break;
          }

          case "let":
            if (s.init) {
              const v = this.emitExpr(s.init, out, innerIndent);
              if (s.init.ty.k !== "never") {
                out.push(`${innerIndent}s_${s.slot} = ${v};`);
              }
            } else {
              out.push(`${innerIndent}s_${s.slot} = ${this.reg.cZeroInit(s.ty)};`);
            }
            break;

          case "assign": {
            const v = this.emitExpr(s.value, out, innerIndent);
            if (s.value.ty.k !== "never") {
              out.push(`${innerIndent}s_${s.slot} = ${v};`);
            }
            break;
          }

          case "fieldAssign": {
            if (s.target.ty.k === "never") {
              this.emitExpr(s.target, out, innerIndent);
              break;
            }
            const addr = this.emitLValueAddr(s.target, out, innerIndent);
            if (s.value.ty.k === "never") out.push(`${innerIndent}(void)(${addr});`);
            const v = this.emitExpr(s.value, out, innerIndent);
            if (s.value.ty.k !== "never") {
              const isCStruct = unwrapBorrow(s.target.ty).k === "cstruct";
              const fname = isCStruct ? s.field : cFieldName(s.field);
              const rhs = isCStruct && s.ty.k === "num" && s.ty.name === "usize" ? `((size_t)(${v}))` : v;
              out.push(`${innerIndent}${addr}->${fname} = ${rhs};`);
            }
            break;
          }

          case "expr": {
            const v = this.emitExpr(s.expr, out, innerIndent);
            if (!isVoidOrNever(s.expr.ty)) {
              out.push(`${innerIndent}(void)(${v});`);
            }
            break;
          }

          case "sliceSet": {
            if (s.target.ty.k === "never") {
              this.emitExpr(s.target, out, innerIndent);
              break;
            }
            const restrictSlot =
              !s.isVec && s.target.k === "var" && this.restrictSliceParams.has(s.target.slot)
                ? s.target.slot
                : undefined;
            let dataExpr: string;
            let lenExpr: string;
            let slVar: string | undefined;
            if (restrictSlot !== undefined) {
              dataExpr = `__sp_${restrictSlot}`;
              lenExpr = `__rsl_${restrictSlot}`;
            } else {
              const recv = this.emitSliceArg(s.target, s.isVec, out, innerIndent);
              const u = unwrapBorrow(s.target.ty);
              const slTy = u.k === "vec" ? sliceT(u.elem) : u;
              slVar = this.tmp("sl");
              out.push(`${innerIndent}${this.reg.cValType(slTy)} ${slVar} = ${recv};`);
              dataExpr = `${slVar}.data`;
              lenExpr = `${slVar}.len`;
            }
            if (s.index.ty.k === "never") {
              if (slVar) out.push(`${innerIndent}(void)(${slVar});`);
              this.emitExpr(s.index, out, innerIndent);
              break;
            }
            const idxExpr = this.emitExpr(s.index, out, innerIndent);
            const idx = this.tmp("sidx");
            out.push(`${innerIndent}uint32_t ${idx} = ${idxExpr};`);
            if (s.value.ty.k === "never") {
              if (slVar) out.push(`${innerIndent}(void)(${slVar});`);
              out.push(`${innerIndent}(void)(${idx});`);
              this.emitExpr(s.value, out, innerIndent);
              break;
            }
            const valExpr = this.emitExpr(s.value, out, innerIndent);
            if (s.checked) {
              this.emitTrapIf(`${idx} >= ${lenExpr}`, 2, s.pos.line, s.pos.col, "index out of bounds", out, innerIndent);
            }
            out.push(`${innerIndent}${dataExpr}[${idx}] = ${valExpr};`);
            break;
          }

          case "vecPush":
          case "vecReserve":
          case "vecExtendFromSlice":
          case "vecClear":
          case "sliceCopyFrom":
          case "poolSet":
          case "poolClear":
          case "arenaReset":
          case "arenaRewind":
            this.emitContainerOp(
              s,
              CONTAINER_STMT_SPECS[s.k] as ContainerOpSpec<ContainerStmtNode>,
              undefined,
              out,
              innerIndent,
            );
            break;

          case "sliceFill": {
            if (s.target.ty.k === "never") {
              this.emitExpr(s.target, out, innerIndent);
              break;
            }
            const restrictSlot =
              !s.isVec && s.target.k === "var" && this.restrictSliceParams.has(s.target.slot)
                ? s.target.slot
                : undefined;
            const pfx = this.slicePrefix(s.target.ty);
            const sl =
              restrictSlot !== undefined
                ? `((${this.reg.cValType(unwrapBorrow(s.target.ty))}){ __sp_${restrictSlot}, __rsl_${restrictSlot} })`
                : this.emitSliceArg(s.target, s.isVec, out, innerIndent);
            if (!this.canMutate() && isAllBitsZeroIrExpr(s.value)) {
              out.push(`${innerIndent}${pfx}_fill_zero(${sl});`);
              break;
            }
            if (s.value.ty.k === "never") out.push(`${innerIndent}(void)(${sl});`);
            const val = this.emitExpr(s.value, out, innerIndent);
            if (s.value.ty.k === "never") break;
            out.push(`${innerIndent}${pfx}_fill(${sl}, ${val});`);
            break;
          }

          case "requires": {
            if (s.checked === false) break;
            const c = this.emitCondExpr(s.cond, true, out, innerIndent);
            if (s.cond.ty.k === "never") break;
            out.push(`${innerIndent}if (TRIAD_UNLIKELY(!(${c}))) {`);
            if (inLeadingContract && this.mutateEnabled && this.fnId >= 0) {
              out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
              out.push(`${innerIndent}  if (__triad_watched && ctx->mut_watch_depth == 1u) {`);
              out.push(
                `${innerIndent}    triad_set_trap(ctx, TRIAD_TRAP_OWN_REQ, ${s.pos.line}, ${s.pos.col}, "own requires violated", __triad_file);`,
              );
              out.push(`${innerIndent}  } else`);
              out.push("#endif");
              out.push(`${innerIndent}  {`);
              out.push(
                `${innerIndent}    triad_set_trap(ctx, 4, ${s.pos.line}, ${s.pos.col}, "requires violated", __triad_file);`,
              );
              out.push(`${innerIndent}  }`);
            } else {
              out.push(
                `${innerIndent}  triad_set_trap(ctx, 4, ${s.pos.line}, ${s.pos.col}, "requires violated", __triad_file);`,
              );
            }
            this.emitGotoCleanup(out, innerIndent + "  ");
            out.push(`${innerIndent}}`);
            break;
          }

          case "if": {
            const subUnionAfter = hasUnionReadAfter?.[i] === true;
            const hasUnionRead =
              this.canMutate() &&
              (stmtsHaveUnionRead(s.then) ||
                stmtsHaveUnionRead(s.else) ||
                ((stmtsMayExit(s.then) || stmtsMayExit(s.else)) && subUnionAfter));
            const c = this.emitCondExpr(s.cond, hasUnionRead && !exprHasTagGuard(s.cond), out, innerIndent);
            if (s.cond.ty.k === "never") break;
            const unsafeFlip = !this.canMutate() || exprHasTagGuard(s.cond) || hasUnionRead;
            const ifMutId =
              !unsafeFlip && s.range ? this.addMutant("cond -> !cond", s.range) : undefined;
            const condExpr = this.emitCondMutFlip(c, ifMutId, out, innerIndent);
            out.push(`${innerIndent}if (${condExpr}) {`);
            this.emitStmts(s.then, out, innerIndent + "  ", {
              subsequentUnionRead: subUnionAfter,
            });
            if (s.else) {
              out.push(`${innerIndent}} else {`);
              this.emitStmts(s.else, out, innerIndent + "  ", {
                subsequentUnionRead: subUnionAfter,
              });
            }
            out.push(`${innerIndent}}`);
            break;
          }

          case "while": {
            const subUnionAfter = hasUnionReadAfter?.[i] === true;
            out.push(`${innerIndent}for (;;) {`);
            this.emitMutStep(out, innerIndent + "  ");
            this.emitInvariants(s.invariants, out, innerIndent + "  ");
            const isWhileTrue =
              s.cond.k === "lit" && s.cond.ty.k === "bool" && s.cond.value === true;
            const c = this.emitCondExpr(
              s.cond,
              this.canMutate() && stmtsHaveUnionRead(s.body) && !exprHasTagGuard(s.cond),
              out,
              innerIndent + "  ",
              isWhileTrue,
            );
            if (s.cond.ty.k !== "never") out.push(`${innerIndent}  if (!(${c})) break;`);
            this.emitStmts(s.body, out, innerIndent + "  ", {
              subsequentUnionRead: subUnionAfter,
            });
            out.push(`${innerIndent}}`);
            break;
          }

          case "doWhile": {
            const subUnionAfter = hasUnionReadAfter?.[i] === true;
            const firstVar = this.tmp("dw_first");
            out.push(`${innerIndent}{`);
            out.push(`${innerIndent}  bool ${firstVar} = true;`);
            out.push(`${innerIndent}  for (;;) {`);
            this.emitMutStep(out, innerIndent + "    ");
            out.push(`${innerIndent}    if (!${firstVar}) {`);
            this.emitInvariants(s.invariants, out, innerIndent + "      ");
            if (s.condPre && s.condPre.length > 0) {
              this.emitStmts(s.condPre, out, innerIndent + "      ", { inLoopHeader: true });
            }
            const isDoWhileTrue =
              s.cond.k === "lit" && s.cond.ty.k === "bool" && s.cond.value === true;
            const c = isDoWhileTrue
              ? this.emitExprSuppressingDirectLit(s.cond, out, innerIndent + "      ")
              : this.emitExpr(s.cond, out, innerIndent + "      ");
            if (s.cond.ty.k !== "never") out.push(`${innerIndent}      if (!(${c})) break;`);
            out.push(`${innerIndent}    }`);
            out.push(`${innerIndent}    ${firstVar} = false;`);
            this.emitInvariants(s.invariants, out, innerIndent + "    ");
            this.emitStmts(s.body, out, innerIndent + "    ", {
              subsequentUnionRead: subUnionAfter,
            });
            out.push(`${innerIndent}  }`);
            out.push(`${innerIndent}}`);
            break;
          }

          case "for": {
            const subUnionAfter = hasUnionReadAfter?.[i] === true;
            const hasCheckedInvariants =
              s.invariants !== undefined && s.invariants.some((inv) => inv.checked !== false);
            const hasStep = s.step !== undefined && s.step.length > 0;
            if (!hasCheckedInvariants && !this.mutateEnabled && (!hasStep || !stmtsHaveDirectContinue(s.body))) {
              out.push(`${innerIndent}{`);
              if (s.init && s.init.length > 0) {
                this.emitStmts(s.init, out, innerIndent + "  ", { inLoopHeader: true });
              }
              if (s.cond) {
                const condPre: string[] = [];
                const c = this.emitCondExpr(s.cond, false, condPre, innerIndent + "    ");
                if (condPre.length === 0 && s.cond.ty.k !== "never") {
                  out.push(`${innerIndent}  while (${c}) {`);
                } else {
                  out.push(`${innerIndent}  for (;;) {`);
                  out.push(...condPre);
                  if (s.cond.ty.k !== "never") out.push(`${innerIndent}    if (!(${c})) break;`);
                }
              } else {
                out.push(`${innerIndent}  for (;;) {`);
              }
              this.emitStmts(s.body, out, innerIndent + "    ", {
                subsequentUnionRead: subUnionAfter,
              });
              if (hasStep) {
                this.inForStepDepth++;
                try {
                  this.emitStmts(s.step!, out, innerIndent + "    ", { inLoopHeader: true });
                } finally {
                  this.inForStepDepth--;
                }
              }
              out.push(`${innerIndent}  }`);
              out.push(`${innerIndent}}`);
              break;
            }
            const firstVar = this.tmp("for_first");
            out.push(`${innerIndent}{`);
            if (s.init && s.init.length > 0) {
              this.emitStmts(s.init, out, innerIndent + "  ", { inLoopHeader: true });
            }
            out.push(`${innerIndent}  bool ${firstVar} = true;`);
            out.push(`${innerIndent}  for (;;) {`);
            this.emitMutStep(out, innerIndent + "    ");
            if (hasStep) {
              out.push(`${innerIndent}    if (!${firstVar}) {`);
              this.inForStepDepth++;
              try {
                this.emitStmts(s.step!, out, innerIndent + "      ", { inLoopHeader: true });
              } finally {
                this.inForStepDepth--;
              }
              out.push(`${innerIndent}    }`);
            }
            out.push(`${innerIndent}    ${firstVar} = false;`);
            this.emitInvariants(s.invariants, out, innerIndent + "    ");
            if (s.cond) {
              const c = this.emitCondExpr(
                s.cond,
                this.canMutate() && stmtsHaveUnionRead(s.body) && !exprHasTagGuard(s.cond),
                out,
                innerIndent + "    ",
              );
              if (s.cond.ty.k !== "never") out.push(`${innerIndent}    if (!(${c})) break;`);
            }
            this.emitStmts(s.body, out, innerIndent + "    ", {
              subsequentUnionRead: subUnionAfter,
            });
            out.push(`${innerIndent}  }`);
            out.push(`${innerIndent}}`);
            break;
          }

          case "switch": {
            const disc = this.emitExpr(s.disc, out, innerIndent);
            if (s.disc.ty.k === "never") break;
            const isBool = s.disc.ty.k === "bool";
            const seenLabels = new Set<string>();
            out.push(`${innerIndent}switch (${isBool ? `(int)(${disc})` : disc}) {`);
            for (let ci = 0; ci < s.cases.length; ci++) {
              const c = s.cases[ci]!;
              const hasNextClause = ci < s.cases.length - 1;
              if (c.isDefault) {
                out.push(`${innerIndent}  default:`);
              } else {
                for (const v of c.values) {
                  const cv = this.emitSwitchConstValue(v, isBool);
                  if (!seenLabels.has(cv)) {
                    seenLabels.add(cv);
                    out.push(`${innerIndent}  case ${cv}:`);
                  }
                }
              }
              if (c.body.length > 0) {
                out.push(`${innerIndent}  {`);
                this.emitStmts(c.body, out, innerIndent + "    ", {
                  subsequentUnionRead: hasUnionReadAfter?.[i] === true,
                });
                out.push(`${innerIndent}  }`);
                out.push(`${innerIndent}    break;`);
              } else if (!hasNextClause) {
                out.push(`${innerIndent}    break;`);
              }
            }
            out.push(`${innerIndent}}`);
            break;
          }

          case "break":
            for (const d of s.drops) this.emitDrop(d, out, innerIndent);
            out.push(`${innerIndent}break;`);
            break;

          case "continue":
            for (const d of s.drops) this.emitDrop(d, out, innerIndent);
            out.push(`${innerIndent}continue;`);
            break;

          case "return": {
            if (this.ensuresTarget) {
              const v = s.value ? this.emitExpr(s.value, out, innerIndent) : "false";
              if (s.value?.ty.k === "never") break;
              // Assign predicate result BEFORE dropping ensures-local owned slots/temporaries!
              out.push(`${innerIndent}${this.ensuresTarget.okVar} = ${v};`);
              for (const d of s.drops) this.emitDrop(d, out, innerIndent);
              this.ensuresTarget.usedLabel = true;
              out.push(`${innerIndent}goto ${this.ensuresTarget.doneLabel};`);
              break;
            }
            const hasRetVal = !isVoidOrNever(this.fn.ret);
            if (s.value) {
              const v = this.emitExpr(s.value, out, innerIndent);
              if (s.value.ty.k === "never") break;
              if (hasRetVal) {
                out.push(`${innerIndent}__triad_ret = ${v};`);
              } else if (!isVoidOrNever(s.value.ty)) {
                out.push(`${innerIndent}(void)(${v});`);
              }
            }
            // Decision 9: evaluate `ensures` AFTER return value computation and BEFORE dropping owned slots!
            this.emitEnsuresChecks(out, innerIndent);
            for (const d of s.drops) this.emitDrop(d, out, innerIndent);
            if (this.mutateEnabled && this.fnId >= 0) {
              out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
              out.push(`${innerIndent}if (__triad_watched) ctx->mut_watch_depth--;`);
              out.push("#endif");
            }
            if (!this.isLeafInline) out.push(`${innerIndent}ctx->call_depth--;`);
            out.push(hasRetVal ? `${innerIndent}return __triad_ret;` : `${innerIndent}return;`);
            break;
          }
        }
        if (delId !== undefined) {
          out.push(`${indent}}`);
        }
      } finally {
        if (inContractStmt) this.inContractDepth--;
      }
    }
  }

  emitForwardDecl(linkage: string): string {
    const params = ["TriadCtx *ctx", ...this.fn.params.map((p) => `${this.reg.cValType(p.ty)} s_${p.id}`)];
    return `${this.effectiveLinkage(linkage)} ${this.reg.cRetType(this.fn.ret)} ${cFnName(this.fn.name)}(${params.join(", ")});`;
  }

  emitDefinition(linkage: string): string {
    const params = ["TriadCtx *restrict ctx", ...this.fn.params.map((p) => `${this.reg.cValType(p.ty)} s_${p.id}`)];
    const hasRetVal = !isVoidOrNever(this.fn.ret);
    const bodyOut: string[] = [];
    this.usedCleanup = !this.isLeafInline;
    this.emitStmts(this.fn.body, bodyOut, "  ", { leadingRequires: true });

    const out: string[] = [];
    out.push(`${this.effectiveLinkage(linkage)} ${this.reg.cRetType(this.fn.ret)} ${cFnName(this.fn.name)}(${params.join(", ")}) {`);
    out.push("  (void)ctx;");
    out.push(`  static const char *const __triad_file = ${cStringLiteral(this.fn.file)};`);
    out.push("  (void)__triad_file;");
    for (const p of this.fn.params) {
      out.push(`  (void)s_${p.id};`);
      if (this.restrictSliceParams.has(p.id) && (p.ty.k === "ref" || p.ty.k === "mut") && p.ty.inner.k === "slice") {
        const eType = this.reg.cValType(p.ty.inner.elem);
        const q = p.ty.k === "ref" ? "const " : "";
        out.push(`  ${q}${eType} *restrict __sp_${p.id} = s_${p.id}.data;`);
        out.push(`  const uint32_t __rsl_${p.id} = s_${p.id}.len;`);
        out.push(`  (void)__sp_${p.id}; (void)__rsl_${p.id};`);
      }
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
    if (this.mutateEnabled && this.fnId >= 0) {
      out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
      out.push("  bool __triad_watched = false;");
      out.push("  (void)__triad_watched;");
      out.push("#endif");
    }
    if (!this.isLeafInline) {
      // Call-depth and C stack lower-bound guard (T006); jumps to __triad_cleanup so owned params still drop!
      out.push("  uintptr_t __triad_sp = triad_current_sp();");
      out.push("  ctx->call_depth++;");
      out.push(
        "  if (TRIAD_UNLIKELY(ctx->call_depth > TRIAD_MAX_CALL_DEPTH || (ctx->stack_limit != 0u && __triad_sp >= ctx->stack_base && __triad_sp < ctx->stack_limit))) {",
      );
      out.push('    triad_set_trap(ctx, 6, 0, 0, "call stack limit exceeded", __triad_file);');
      out.push("    goto __triad_cleanup;");
      out.push("  }");
    }
    if (this.mutateEnabled) {
      out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
      if (this.fnId >= 0) {
        out.push(`  triad_mut_mark_fn(ctx, ${this.fnId});`);
        out.push(`  if (ctx->mut_watch_fn == ${this.fnId}) { __triad_watched = true; ctx->mut_watch_depth++; }`);
      }
      out.push("  if (!triad_mut_step(ctx, __triad_file)) goto __triad_cleanup;");
      out.push("#endif");
    }
    out.push(...bodyOut);
    // Ensure normal fallthrough never runs __triad_cleanup and satisfies -Wreturn-type.
    if (this.mutateEnabled && this.fnId >= 0) {
      out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
      out.push("  if (__triad_watched) ctx->mut_watch_depth--;");
      out.push("#endif");
    }
    if (!this.isLeafInline) out.push("  ctx->call_depth--;");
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
          this.emitResourceCleanup(out, "  ", item.rs, true);
        }
      }
      if (this.mutateEnabled && this.fnId >= 0) {
        out.push("#if defined(TRIAD_MUTATE) && TRIAD_MUTATE");
        out.push("  if (__triad_watched) ctx->mut_watch_depth--;");
        out.push("#endif");
      }
      if (!this.isLeafInline) out.push("  ctx->call_depth--;");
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
      out.push("  if (TRIAD_UNLIKELY(local_ctx.trap_code)) {");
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
    out.push("  if (TRIAD_UNLIKELY(local_ctx.trap_code)) TRIAD_PUBLISH_EXTERNAL_TRAP(&local_ctx);");
    out.push("  return;");
  } else {
    out.push(`  ${reg.cValType(w.ret)} __ret = ${cTarget}(${callArgs.join(", ")});`);
    out.push("  if (TRIAD_UNLIKELY(local_ctx.trap_code)) {");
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

  const cfnWrappers = mod.cfnWrappers ?? [];
  const cfnTargetNames = new Set<string>(cfnWrappers.map((w) => w.irName));
  const fnByName = new Map<string, IrFn>(mod.fns.map((f) => [f.name, f]));
  const emitters = mod.fns.map((fn) => new FnEmitter(fn, fnByName, reg, opts?.mutate, cfnTargetNames));
  const cIncludes = mod.cSpecs ? [...new Set(mod.cSpecs.map((s) => s.header))] : undefined;

  // Emit function definitions before assembling preamble so TRIAD_MUT_FN_COUNT / TRIAD_MUT_COUNT match emitted mutants.
  const fnDefs = emitters.map((em) => em.emitDefinition(linkage));

  const sections: string[] = [];
  if (opts?.mutate) {
    let maxFnCount = 1;
    for (const id of opts.mutate.targetFnIds.values()) {
      if (id + 1 > maxFnCount) maxFnCount = id + 1;
    }
    const maxMutCount = Math.max(opts.mutate.mutants.length, 1);
    sections.push(
      "#if defined(TRIAD_MUTATE) && TRIAD_MUTATE",
      `#define TRIAD_MUT_FN_COUNT ${maxFnCount}u`,
      `#define TRIAD_MUT_COUNT ${maxMutCount}u`,
      "#endif",
      "",
    );
  }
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
    for (const def of fnDefs) {
      sections.push(def);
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
