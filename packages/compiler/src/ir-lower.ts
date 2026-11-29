// Stage 2A-3: Production strict/rt AST + CheckedFnBody -> Typed IR lowerer.
// Assigns unique local slots (shadowing-safe) and inserts type-tagged flat `drop`
// across all control-flow paths: normal scope exit, overwrite, early return,
// loop break/continue, discarded owned temporaries, and trap-unwind cleanup lists.
import { resolve } from "node:path";
import { posOf, rangeOfNode, unwrapConstExpr, unwrapParens } from "./ast-utils.ts";
import { parseCSpec } from "./cdecl.ts";
import { dedupeDiagnostics, type Diagnostic } from "./diagnostics.ts";
import type {
  IrBinOp,
  IrCSpecRef,
  IrCallArg,
  IrCfnWrapper,
  IrDropStmt,
  IrEnsures,
  IrExpr,
  IrFn,
  IrLoopInvariant,
  IrMathOp,
  IrModule,
  IrPos,
  IrRange,
  IrResourceSlot,
  IrRtAudioKernel,
  IrSliceOverlapGroup,
  IrSlot,
  IrSlotId,
  IrStmt,
  IrSwitchCase,
} from "./ir.ts";
import {
  checkFilesWithStrict,
  checkLoadedSourceFileWithStrict,
  type CheckOptions,
  type OverlayResult,
} from "./overlay.ts";
import {
  ALLOWED_MATH_CONSTS,
  ALLOWED_MATH_UNARY,
  ALLOWED_MATH_VARIADIC,
  ALLOWED_NUMBER_CONSTS,
  ALLOWED_NUMBER_PREDS,
  STRICT_ONLY_ARITH_FNS,
  collectAssignedIdentNames,
  formatMonoKey,
  getSourceFileOf,
  getStaticPropName,
  isAmbientDefaultLibIdInHost,
  isSimpleLiteralExpr,
  resolveCoreNameInHost,
  type CheckedFnBody,
  type ResolvedResourceInit,
  type StrictCheckResult,
} from "./strict-context.ts";
import {
  ALLOC_T,
  BOOL_T,
  ERR_T,
  F32_T,
  F64_T,
  FFI_T,
  NEVER_T,
  NULL_T,
  NUM_TYPE_SET,
  UNDEF_T,
  USIZE_T,
  VOID_T,
  checkNumericLiteralRange,
  isAssignableStrictType,
  isBigIntNum,
  isFloatNum,
  isOwnedStrictType,
  isOwnedStructReadonlyCompat,
  isResultBranchRecord,
  isSignedIntNum,
  numT,
  ptrT,
  resourceT,
  sameStrictType,
  strLitT,
  strLitUnionT,
  unwrapBorrow,
  type NumType,
  type StrictType,
} from "./strict-types.ts";
import {
  SyntaxKind,
  createTsSession,
  safeRealpath,
  type Node,
  type SourceFile,
  type TsProjectHost,
  type ts,
} from "./ts-host.ts";
import { getTypeAnalyzer, type TypeAnalyzer } from "./type-analysis.ts";

interface ScopeEntry {
  readonly vars: Map<string, IrSlot>;
  readonly owned: IrSlot[];
}

interface ControlTarget {
  readonly loop: boolean;
  readonly breakScopeStart: number;
  readonly continueScopeStart: number;
  readonly breakLives: Set<IrSlotId>[];
  readonly continueLives: Set<IrSlotId>[];
  readonly deadOnLoopEntry: ReadonlySet<IrSlotId>;
  readonly reassignedDead: ReadonlySet<IrSlotId>;
}

const I64_MAX = 9223372036854775807n;

/** True iff `e` denotes an in-place projection of an existing slot/borrow (not a fresh owned rvalue temporary). */
function isPlaceExpr(e: IrExpr): boolean {
  switch (e.k) {
    case "var":
    case "borrowSlice":
    case "arenaView":
    case "resourceBorrow":
    case "ptrBorrow":
    case "ptrSlice":
      return true;
    case "fieldGet":
    case "optionUnwrap":
    case "resultUnwrapOk":
    case "resultUnwrapErr":
    case "taggedFieldGet":
      return isPlaceExpr(e.target);
    default:
      return false;
  }
}

const MATH_CONST_VALUES: Readonly<Record<string, number>> = {
  PI: Math.PI,
  E: Math.E,
};

const NUMBER_CONST_VALUES: Readonly<Record<string, number>> = {
  MAX_SAFE_INTEGER: Number.MAX_SAFE_INTEGER,
  MIN_SAFE_INTEGER: Number.MIN_SAFE_INTEGER,
  EPSILON: Number.EPSILON,
  POSITIVE_INFINITY: Number.POSITIVE_INFINITY,
  NEGATIVE_INFINITY: Number.NEGATIVE_INFINITY,
  NaN: Number.NaN,
  MAX_VALUE: Number.MAX_VALUE,
  MIN_VALUE: Number.MIN_VALUE,
};

function parseLitValue(
  raw: string,
  negated: boolean,
  isBigInt: boolean,
): number | bigint {
  const cleaned = raw.replaceAll("_", "");
  if (isBigInt) {
    const body = cleaned.endsWith("n") ? cleaned.slice(0, -1) : cleaned;
    const v = BigInt(body);
    return negated ? -v : v;
  }
  const n = Number(cleaned);
  return negated ? -n : n;
}

function mapBinOp(kind: SyntaxKind): IrBinOp | undefined {
  switch (kind) {
    case SyntaxKind.PlusToken:
    case SyntaxKind.PlusEqualsToken:
      return "+";
    case SyntaxKind.MinusToken:
    case SyntaxKind.MinusEqualsToken:
      return "-";
    case SyntaxKind.AsteriskToken:
    case SyntaxKind.AsteriskEqualsToken:
      return "*";
    case SyntaxKind.SlashToken:
    case SyntaxKind.SlashEqualsToken:
      return "/";
    case SyntaxKind.PercentToken:
    case SyntaxKind.PercentEqualsToken:
      return "%";
    case SyntaxKind.AmpersandToken:
    case SyntaxKind.AmpersandEqualsToken:
      return "&";
    case SyntaxKind.BarToken:
    case SyntaxKind.BarEqualsToken:
      return "|";
    case SyntaxKind.CaretToken:
    case SyntaxKind.CaretEqualsToken:
      return "^";
    case SyntaxKind.LessThanLessThanToken:
    case SyntaxKind.LessThanLessThanEqualsToken:
      return "<<";
    case SyntaxKind.GreaterThanGreaterThanToken:
    case SyntaxKind.GreaterThanGreaterThanEqualsToken:
      return ">>";
    case SyntaxKind.GreaterThanGreaterThanGreaterThanToken:
    case SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken:
      return ">>>";
    case SyntaxKind.LessThanToken:
      return "<";
    case SyntaxKind.LessThanEqualsToken:
      return "<=";
    case SyntaxKind.GreaterThanToken:
      return ">";
    case SyntaxKind.GreaterThanEqualsToken:
      return ">=";
    case SyntaxKind.EqualsEqualsEqualsToken:
      return "===";
    case SyntaxKind.ExclamationEqualsEqualsToken:
      return "!==";
    case SyntaxKind.AmpersandAmpersandToken:
      return "&&";
    case SyntaxKind.BarBarToken:
      return "||";
    default:
      return undefined;
  }
}

function isCheckedBinOp(op: IrBinOp, operandTy: StrictType): boolean {
  if (operandTy.k !== "num") return false;
  if (isFloatNum(operandTy.name)) return false;
  return (
    op === "+" ||
    op === "-" ||
    op === "*" ||
    op === "%" ||
    op === "divTrunc" ||
    op === "rem" ||
    op === "<<" ||
    op === ">>" ||
    op === ">>>"
  );
}

class FnLowerer {
  private readonly host: TsProjectHost;
  private readonly ta: TypeAnalyzer;
  private readonly body: CheckedFnBody;
  private readonly finalIrNameByKey: ReadonlyMap<string, string>;
  private readonly cfnWrapperNameByIrName: ReadonlyMap<string, string>;
  private readonly moduleConstTypes: ReadonlyMap<ts.VariableDeclaration, StrictType>;
  private readonly externallyCallable: boolean;
  private readonly sf: SourceFile;
  private nextSlotId = 0;
  private readonly allSlots: IrSlot[] = [];
  private readonly ownedSlots: IrSlot[] = [];
  private readonly resourceSlots: IrResourceSlot[] = [];
  private readonly resourceSlotById = new Map<IrSlotId, IrResourceSlot>();
  private readonly scopes: ScopeEntry[] = [];
  private readonly controls: ControlTarget[] = [];
  private readonly ensuresList: IrEnsures[] = [];
  private liveOwned = new Set<IrSlotId>();
  private returnTy: StrictType;
  private returnScopeStart = 0;
  private inEnsures = false;

  constructor(
    host: TsProjectHost,
    body: CheckedFnBody,
    finalIrNameByKey: ReadonlyMap<string, string>,
    cfnWrapperNameByIrName: ReadonlyMap<string, string>,
    moduleConstTypes: ReadonlyMap<ts.VariableDeclaration, StrictType>,
    externallyCallable: boolean,
  ) {
    this.host = host;
    this.ta = getTypeAnalyzer(host);
    this.body = body;
    this.finalIrNameByKey = finalIrNameByKey;
    this.cfnWrapperNameByIrName = cfnWrapperNameByIrName;
    this.moduleConstTypes = moduleConstTypes;
    this.externallyCallable = externallyCallable;
    this.sf = getSourceFileOf(body.fnDecl)!;
    this.returnTy = body.ret;
  }

  private pos(n: Node): IrPos {
    return posOf(this.sf, n.getStart(this.sf));
  }

  private range(n: Node): IrRange {
    return rangeOfNode(this.sf, n);
  }

  private exprTy(n: Node): StrictType {
    return this.body.exprTypes.get(n) ?? this.body.exprTypes.get(unwrapParens(n)) ?? ERR_T;
  }

  private resolveCoreName(node: Node): string | undefined {
    return resolveCoreNameInHost(this.host, this.ta, node);
  }

  private pushScope(): ScopeEntry {
    const frame: ScopeEntry = { vars: new Map(), owned: [] };
    this.scopes.push(frame);
    return frame;
  }

  private popScope(): ScopeEntry {
    return this.scopes.pop()!;
  }

  private allocSlot(name: string, ty: StrictType, isParam: boolean, trackInScope = true): IrSlot {
    const slot: IrSlot = { id: this.nextSlotId++, name, ty, isParam };
    this.allSlots.push(slot);
    if (isOwnedStrictType(ty)) {
      this.ownedSlots.push(slot);
      this.liveOwned.add(slot.id);
      if (trackInScope && this.scopes.length > 0) {
        this.scopes[this.scopes.length - 1]!.owned.push(slot);
      }
    }
    return slot;
  }

  private declareLocal(name: string, ty: StrictType, isParam = false): IrSlot {
    const slot = this.allocSlot(name, ty, isParam, true);
    this.scopes[this.scopes.length - 1]!.vars.set(name, slot);
    return slot;
  }

  private declareResourceLocal(
    name: string,
    resInit: ResolvedResourceInit,
    cleanupFn: string,
    pos: IrPos,
  ): IrSlot {
    const slot: IrSlot = { id: this.nextSlotId++, name, ty: resourceT(resInit.valType), isParam: false };
    this.allSlots.push(slot);
    this.liveOwned.add(slot.id);
    const rs: IrResourceSlot = {
      slot: slot.id,
      valTy: resInit.valType,
      ...(resInit.ctxType ? { ctxTy: resInit.ctxType } : {}),
      cleanupFn,
      pos,
    };
    this.resourceSlots.push(rs);
    this.resourceSlotById.set(slot.id, rs);
    const top = this.scopes[this.scopes.length - 1]!;
    top.vars.set(name, slot);
    top.owned.push(slot);
    return slot;
  }

  private makeDropStmt(s: IrSlot): IrDropStmt {
    const rs = this.resourceSlotById.get(s.id);
    if (rs) {
      return {
        k: "resourceDrop",
        slot: rs.slot,
        valTy: rs.valTy,
        ...(rs.ctxTy ? { ctxTy: rs.ctxTy } : {}),
        cleanupFn: rs.cleanupFn,
        pos: rs.pos,
      };
    }
    return { k: "drop", slot: s.id, ty: s.ty };
  }

  private lookupSlot(name: string): IrSlot | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const s = this.scopes[i]!.vars.get(name);
      if (s) return s;
    }
    return undefined;
  }

  private collectLiveDrops(fromScopeIndex: number): IrDropStmt[] {
    const drops: IrDropStmt[] = [];
    for (let i = this.scopes.length - 1; i >= fromScopeIndex; i--) {
      const owned = this.scopes[i]!.owned;
      for (let j = owned.length - 1; j >= 0; j--) {
        const s = owned[j]!;
        if (this.liveOwned.has(s.id) || this.isReassignedDeadInEnclosingLoop(s.id)) {
          drops.push(this.makeDropStmt(s));
        }
      }
    }
    return drops;
  }

  private emitScopeExitDrops(scope: ScopeEntry, out: IrStmt[]): void {
    for (let j = scope.owned.length - 1; j >= 0; j--) {
      const s = scope.owned[j]!;
      if (this.liveOwned.has(s.id)) {
        out.push(this.makeDropStmt(s));
        this.liveOwned.delete(s.id);
      }
    }
  }

  private findControlTarget(loopOnly: boolean): ControlTarget | undefined {
    for (let i = this.controls.length - 1; i >= 0; i--) {
      const c = this.controls[i]!;
      if (!loopOnly || c.loop) return c;
    }
    return undefined;
  }

  private makeLoopControlTarget(
    bodyScopeStart: number,
    loopAstNodes: readonly (Node | undefined)[],
  ): ControlTarget {
    const deadOnLoopEntry = new Set<IrSlotId>();
    const reassignedDead = new Set<IrSlotId>();
    const assignedNames = new Set<string>();
    for (const n of loopAstNodes) {
      if (n) collectAssignedIdentNames(n, assignedNames);
    }
    for (const sc of this.scopes) {
      for (const s of sc.owned) {
        if (!this.liveOwned.has(s.id)) {
          deadOnLoopEntry.add(s.id);
          if (s.ty.k !== "resource" && assignedNames.has(s.name)) {
            reassignedDead.add(s.id);
          }
        }
      }
    }
    return {
      loop: true,
      breakScopeStart: bodyScopeStart,
      continueScopeStart: bodyScopeStart,
      breakLives: [],
      continueLives: [],
      deadOnLoopEntry,
      reassignedDead,
    };
  }

  private isDeadOnEnclosingLoopEntry(slotId: IrSlotId): boolean {
    for (const c of this.controls) {
      if (c.loop && c.deadOnLoopEntry.has(slotId)) return true;
    }
    return false;
  }

  private isReassignedDeadInEnclosingLoop(slotId: IrSlotId): boolean {
    for (const c of this.controls) {
      if (c.loop && c.reassignedDead.has(slotId)) return true;
    }
    return false;
  }

  private recordSurvivingSlots(drops: readonly IrDropStmt[], dest: Set<IrSlotId>[]): void {
    const droppedIds = new Set(
      drops
        .filter(
          (d): d is Extract<IrDropStmt, { k: "drop" | "resourceDrop" }> =>
            d.k === "drop" || d.k === "resourceDrop",
        )
        .map((d) => d.slot),
    );
    const surviving = new Set<IrSlotId>();
    for (const id of this.liveOwned) {
      if (!droppedIds.has(id)) surviving.add(id);
    }
    for (const c of this.controls) {
      if (c.loop) {
        for (const id of c.reassignedDead) {
          if (!droppedIds.has(id)) surviving.add(id);
        }
      }
    }
    dest.push(surviving);
  }

  /** Materializes any embedded `ptrBorrow.target` into a temp slot so multi-use field bases evaluate side-effecting pointers once. */
  private materializePtrBorrows(expr: IrExpr, out: IrStmt[]): IrExpr {
    switch (expr.k) {
      case "ptrBorrow":
        if (expr.target.ty.k === "never") return expr;
        return { ...expr, target: this.snapshotCopy(expr.target, out, "__ptr") };
      case "fieldGet":
      case "optionUnwrap":
      case "resultUnwrapOk":
      case "resultUnwrapErr":
      case "taggedFieldGet": {
        const target = this.materializePtrBorrows(expr.target, out);
        return target === expr.target ? expr : { ...expr, target };
      }
      default:
        return expr;
    }
  }

  /** True for cheap side-effect-free projections that can be read multiple times when no mutation intervenes. */
  private isCheapPureExpr(expr: IrExpr): boolean {
    if (expr.k === "var" || expr.k === "lit") return true;
    if (expr.k === "optionUnwrap" || expr.k === "taggedKind") return this.isCheapPureExpr(expr.target);
    return false;
  }

  /** Returns true iff `pred` holds for any direct sub-expression of `expr`. */
  private anyIrExprChild(expr: IrExpr, pred: (child: IrExpr) => boolean): boolean {
    switch (expr.k) {
      case "lit":
      case "var":
      case "move":
      case "optionNone":
      case "cConst":
      case "cfn":
      case "ptrNull":
      case "ptrSizeOf":
      case "resourceBorrow":
      case "resourceGet":
      case "resourceTake":
      case "panic":
        return false;
      case "un":
      case "cast":
        return pred(expr.expr);
      case "bin":
        return pred(expr.left) || pred(expr.right);
      case "math":
      case "cCall":
        return expr.args.some(pred);
      case "call":
        return expr.args.some((a) => pred(a.expr));
      case "cond":
        return pred(expr.cond) || pred(expr.then) || pred(expr.else);
      case "recordLit":
      case "ownedStructCreate":
      case "cStructLit":
        return expr.fields.some((f) => pred(f.value));
      case "fieldGet":
      case "optionIsSome":
      case "optionUnwrap":
      case "resultIsOk":
      case "resultUnwrapOk":
      case "resultUnwrapErr":
      case "taggedKind":
      case "taggedFieldGet":
      case "containerProp":
      case "vecPop":
      case "poolFirstHandle":
      case "arenaMark":
      case "ringPop":
      case "ptrIsNull":
      case "ptrCast":
      case "ptrRead":
      case "ptrBorrow":
      case "ptrUnbox":
      case "cHandleGet":
        return pred(expr.target);
      case "ptrBox":
        return pred(expr.value);
      case "cHandleCreate":
        return pred(expr.ptr);
      case "ptrOffset":
        return pred(expr.target) || pred(expr.count);
      case "ptrSlice":
        return pred(expr.target) || pred(expr.len);
      case "vecTryPush":
      case "ringPush":
        return pred(expr.target) || pred(expr.value);
      case "vecSwapRemove":
        return pred(expr.target) || pred(expr.index);
      case "optionSome":
      case "resultOk":
        return pred(expr.value);
      case "resultErr":
        return pred(expr.error);
      case "vecCreate":
      case "poolCreate":
      case "ringCreate":
        return pred(expr.cap);
      case "vecFilled":
        return pred(expr.len) || pred(expr.value);
      case "sliceGet":
        return pred(expr.target) || pred(expr.index);
      case "borrowSlice":
        return pred(expr.target) || pred(expr.start) || pred(expr.end);
      case "poolInsert":
        return pred(expr.target) || pred(expr.value);
      case "poolGet":
      case "poolRemove":
      case "poolHas":
      case "poolNextHandle":
        return pred(expr.target) || pred(expr.handle);
      case "arenaCreate":
        return pred(expr.bytes);
      case "arenaAlloc":
        return pred(expr.target) || pred(expr.len) || pred(expr.init);
      case "arenaView":
        return pred(expr.target) || pred(expr.buf);
    }
  }

  /** True if evaluating `expr` may mutate local/container state (requires snapshotting prior reads). */
  private mayMutateState(expr: IrExpr): boolean {
    if (
      expr.k === "vecPop" ||
      expr.k === "vecTryPush" ||
      expr.k === "vecSwapRemove" ||
      expr.k === "poolInsert" ||
      expr.k === "poolRemove" ||
      expr.k === "arenaAlloc" ||
      expr.k === "arenaMark" ||
      expr.k === "ringPush" ||
      expr.k === "ringPop" ||
      expr.k === "cCall" ||
      expr.k === "ptrBox" ||
      expr.k === "ptrUnbox" ||
      expr.k === "resourceTake"
    ) {
      return true;
    }
    if (expr.k === "call" && expr.args.some((a) => a.mode === "mut")) return true;
    return this.anyIrExprChild(expr, (c) => this.mayMutateState(c));
  }

  /** True if evaluating `expr` may trap, allocate, mutate state, or call user code (order-sensitive). */
  private mayTrapOrMutate(expr: IrExpr): boolean {
    switch (expr.k) {
      case "panic":
      case "vecCreate":
      case "vecFilled":
      case "vecPop":
      case "vecTryPush":
      case "vecSwapRemove":
      case "poolCreate":
      case "poolInsert":
      case "poolGet":
      case "poolRemove":
      case "poolNextHandle":
      case "arenaCreate":
      case "arenaAlloc":
      case "arenaView":
      case "arenaMark":
      case "ringCreate":
      case "ringPush":
      case "ringPop":
      case "call":
      case "cCall":
      case "ptrBox":
      case "ptrSizeOf":
      case "ptrRead":
      case "ptrOffset":
      case "ptrSlice":
      case "ptrBorrow":
      case "ptrUnbox":
      case "resourceTake":
        return true;
      case "cConst":
        if (expr.ty.k === "num" && expr.ty.name === "usize") return true;
        break;
      case "fieldGet":
        if (unwrapBorrow(expr.target.ty).k === "cstruct" && expr.ty.k === "num" && expr.ty.name === "usize") {
          return true;
        }
        break;
      case "un":
      case "cast":
      case "sliceGet":
      case "borrowSlice":
        if (expr.checked) return true;
        break;
      case "bin":
        if (
          expr.checked ||
          expr.op === "divTrunc" ||
          expr.op === "rem" ||
          expr.op === "<<" ||
          expr.op === ">>" ||
          expr.op === ">>>"
        ) {
          return true;
        }
        break;
    }
    return this.anyIrExprChild(expr, (c) => this.mayTrapOrMutate(c));
  }

  /** True if any statement in `stmts` mutates a local variable or container. */
  private stmtsMayMutate(stmts: readonly IrStmt[]): boolean {
    for (const s of stmts) {
      switch (s.k) {
        case "assign":
        case "fieldAssign":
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
        case "resourceInit":
        case "resourceDrop":
          return true;
        case "let":
          if (s.init && this.mayMutateState(s.init)) return true;
          break;
        case "expr":
          if (this.mayMutateState(s.expr)) return true;
          break;
        case "if":
          if (
            this.mayMutateState(s.cond) ||
            this.stmtsMayMutate(s.then) ||
            (s.else !== undefined && this.stmtsMayMutate(s.else))
          ) {
            return true;
          }
          break;
        default:
          break;
      }
    }
    return false;
  }

  /** Materializes a non-cheap Copy expression into a temp slot so multi-read lowering evaluates it once. */
  private materializeCopy(expr: IrExpr, out: IrStmt[], name = "__tmp"): IrExpr {
    if (this.isCheapPureExpr(expr)) return expr;
    const tmp = this.allocSlot(name, expr.ty, false, false);
    out.push({ k: "let", slot: tmp.id, ty: expr.ty, init: expr });
    return { k: "var", ty: expr.ty, slot: tmp.id };
  }

  /** Snapshots any non-literal Copy expression (including mutable `var` slots) before a subsequent mutation or side effect. */
  private snapshotCopy(expr: IrExpr, out: IrStmt[], name = "__tmp"): IrExpr {
    if (expr.k === "lit") return expr;
    const tmp = this.allocSlot(name, expr.ty, false, false);
    out.push({ k: "let", slot: tmp.id, ty: expr.ty, init: expr });
    return { k: "var", ty: expr.ty, slot: tmp.id };
  }

  /** Snapshots a `borrowSlice`/`arenaView`/`ptrSlice` receiver or arg before evaluating mutating arguments. */
  private snapshotSlice(expr: IrExpr, out: IrStmt[]): IrExpr {
    if (expr.k !== "borrowSlice" && expr.k !== "arenaView" && expr.k !== "ptrSlice") return expr;
    const ty = unwrapBorrow(expr.ty);
    const tmp = this.allocSlot("__sl", ty, false, false);
    out.push({ k: "let", slot: tmp.id, ty, init: expr });
    return { k: "var", ty, slot: tmp.id };
  }

  /** Returns the underlying local slot id for a var or unwrapped option/tagged-kind projection. */
  private rootVarSlotOf(expr: IrExpr): IrSlotId | undefined {
    if (expr.k === "var") return expr.slot;
    if (expr.k === "optionUnwrap" || expr.k === "taggedKind") return this.rootVarSlotOf(expr.target);
    return undefined;
  }

  private coerceExpr(expr: IrExpr, targetTy: StrictType | undefined, out: IrStmt[]): IrExpr {
    if (!targetTy || targetTy.k === "error" || expr.ty.k === "error" || expr.ty.k === "never") return expr;
    if (sameStrictType(expr.ty, targetTy)) return expr;

    if (targetTy.k === "null" || targetTy.k === "undefined") {
      if (expr.ty.k === "option" && expr.ty.nullish === targetTy.k) {
        if (!this.isCheapPureExpr(expr)) out.push({ k: "expr", expr });
        return { k: "lit", ty: targetTy, value: targetTy.k === "null" ? null : undefined };
      }
    }

    if (targetTy.k === "option") {
      if (expr.ty.k === targetTy.nullish) {
        return { k: "optionNone", ty: targetTy };
      }
      if (expr.ty.k === "option") {
        const srcOwned = isOwnedStrictType(expr.ty);
        const srcSlot = this.allocSlot("__opt_c", expr.ty, false, false);
        out.push({ k: "let", slot: srcSlot.id, ty: expr.ty, init: expr });
        const dstSlot = this.allocSlot("__opt_r", targetTy, false, false);
        out.push({ k: "let", slot: dstSlot.id, ty: targetTy });
        const srcRef: IrExpr = srcOwned
          ? { k: "move", ty: expr.ty, slot: srcSlot.id }
          : { k: "var", ty: expr.ty, slot: srcSlot.id };
        const thenStmts: IrStmt[] = [];
        const coercedInner = this.coerceExpr(
          { k: "optionUnwrap", ty: expr.ty.inner, target: srcRef },
          targetTy.inner,
          thenStmts,
        );
        thenStmts.push({
          k: "assign",
          slot: dstSlot.id,
          ty: targetTy,
          value: { k: "optionSome", ty: targetTy, value: coercedInner },
        });
        out.push({
          k: "if",
          cond: { k: "optionIsSome", ty: BOOL_T, target: { k: "var", ty: expr.ty, slot: srcSlot.id } },
          then: thenStmts,
          else: [{ k: "assign", slot: dstSlot.id, ty: targetTy, value: { k: "optionNone", ty: targetTy } }],
        });
        if (srcOwned) this.liveOwned.delete(srcSlot.id);
        if (isOwnedStrictType(targetTy)) {
          this.liveOwned.delete(dstSlot.id);
          return { k: "move", ty: targetTy, slot: dstSlot.id };
        }
        return { k: "var", ty: targetTy, slot: dstSlot.id };
      }
      const inner = this.coerceExpr(expr, targetTy.inner, out);
      return { k: "optionSome", ty: targetTy, value: inner };
    }

    if (targetTy.k === "result") {
      if (expr.k === "resultOk") {
        return { k: "resultOk", ty: targetTy, value: this.coerceExpr(expr.value, targetTy.ok, out) };
      }
      if (expr.k === "resultErr") {
        return { k: "resultErr", ty: targetTy, error: this.coerceExpr(expr.error, targetTy.err, out) };
      }
      if (expr.ty.k === "result") {
        if (expr.ty.err.k === "never") {
          return {
            k: "resultOk",
            ty: targetTy,
            value: this.coerceExpr({ k: "resultUnwrapOk", ty: expr.ty.ok, target: expr }, targetTy.ok, out),
          };
        }
        if (expr.ty.ok.k === "never") {
          return {
            k: "resultErr",
            ty: targetTy,
            error: this.coerceExpr({ k: "resultUnwrapErr", ty: expr.ty.err, target: expr }, targetTy.err, out),
          };
        }
        const srcOwned = isOwnedStrictType(expr.ty);
        const srcSlot = this.allocSlot("__res_c", expr.ty, false, false);
        out.push({ k: "let", slot: srcSlot.id, ty: expr.ty, init: expr });
        const dstSlot = this.allocSlot("__res_r", targetTy, false, false);
        out.push({ k: "let", slot: dstSlot.id, ty: targetTy });
        const srcRef: IrExpr = srcOwned
          ? { k: "move", ty: expr.ty, slot: srcSlot.id }
          : { k: "var", ty: expr.ty, slot: srcSlot.id };
        const okStmts: IrStmt[] = [];
        const okVal = this.coerceExpr({ k: "resultUnwrapOk", ty: expr.ty.ok, target: srcRef }, targetTy.ok, okStmts);
        okStmts.push({ k: "assign", slot: dstSlot.id, ty: targetTy, value: { k: "resultOk", ty: targetTy, value: okVal } });
        const errStmts: IrStmt[] = [];
        const errVal = this.coerceExpr({ k: "resultUnwrapErr", ty: expr.ty.err, target: srcRef }, targetTy.err, errStmts);
        errStmts.push({ k: "assign", slot: dstSlot.id, ty: targetTy, value: { k: "resultErr", ty: targetTy, error: errVal } });
        out.push({
          k: "if",
          cond: { k: "resultIsOk", ty: BOOL_T, target: { k: "var", ty: expr.ty, slot: srcSlot.id } },
          then: okStmts,
          else: errStmts,
        });
        if (srcOwned) this.liveOwned.delete(srcSlot.id);
        if (isOwnedStrictType(targetTy)) {
          this.liveOwned.delete(dstSlot.id);
          return { k: "move", ty: targetTy, slot: dstSlot.id };
        }
        return { k: "var", ty: targetTy, slot: dstSlot.id };
      }
      const br = isResultBranchRecord(expr.ty);
      if (br === "ok" && expr.ty.k === "record") {
        const vf = expr.ty.fields.find((f) => f.name === "value");
        if (vf) {
          const rawVal =
            expr.k === "recordLit"
              ? expr.fields.find((f) => f.name === "value")!.value
              : ({ k: "fieldGet", ty: vf.type, target: expr, field: "value" } as const);
          return { k: "resultOk", ty: targetTy, value: this.coerceExpr(rawVal, targetTy.ok, out) };
        }
      } else if (br === "err" && expr.ty.k === "record") {
        const ef = expr.ty.fields.find((f) => f.name === "error");
        if (ef) {
          const rawErr =
            expr.k === "recordLit"
              ? expr.fields.find((f) => f.name === "error")!.value
              : ({ k: "fieldGet", ty: ef.type, target: expr, field: "error" } as const);
          return { k: "resultErr", ty: targetTy, error: this.coerceExpr(rawErr, targetTy.err, out) };
        }
      }
    }

    if (targetTy.k === "record" && !targetTy.ownedStruct) {
      if (expr.ty.k === "result") {
        const br = isResultBranchRecord(targetTy);
        if (br === "ok") {
          const vf = targetTy.fields.find((f) => f.name === "value");
          if (vf) {
            return {
              k: "recordLit",
              ty: targetTy,
              fields: [
                { name: "kind", value: { k: "lit", ty: strLitT("ok"), value: "ok" } },
                {
                  name: "value",
                  value: this.coerceExpr({ k: "resultUnwrapOk", ty: expr.ty.ok, target: expr }, vf.type, out),
                },
              ],
            };
          }
        } else if (br === "err") {
          const ef = targetTy.fields.find((f) => f.name === "error");
          if (ef) {
            return {
              k: "recordLit",
              ty: targetTy,
              fields: [
                {
                  name: "error",
                  value: this.coerceExpr({ k: "resultUnwrapErr", ty: expr.ty.err, target: expr }, ef.type, out),
                },
                { name: "kind", value: { k: "lit", ty: strLitT("err"), value: "err" } },
              ],
            };
          }
        }
      }
      if (expr.ty.k === "taggedUnion") {
        const kf = targetTy.fields.find((f) => f.name === "kind");
        if (kf?.type.k === "strLit") {
          const tag = kf.type.value;
          const variant = expr.ty.variants.find((v) => v.tag === tag);
          if (variant) {
            const base = this.materializeCopy(expr, out, "__tu");
            return {
              k: "recordLit",
              ty: targetTy,
              fields: targetTy.fields.map((f) => {
                if (f.name === "kind") return { name: "kind", value: { k: "lit", ty: f.type, value: tag } };
                const vf = variant.fields.find((x) => x.name === f.name);
                return {
                  name: f.name,
                  value: this.coerceExpr(
                    { k: "taggedFieldGet", ty: vf?.type ?? f.type, target: base, tag, field: f.name },
                    f.type,
                    out,
                  ),
                };
              }),
            };
          }
        }
      }
      if (expr.ty.k === "record" && !expr.ty.ownedStruct) {
        if (expr.k === "recordLit") {
          return {
            k: "recordLit",
            ty: targetTy,
            fields: expr.fields.map((ef) => {
              const tf = targetTy.fields.find((f) => f.name === ef.name);
              return { name: ef.name, value: this.coerceExpr(ef.value, tf?.type, out) };
            }),
          };
        }
        const base = this.materializeCopy(expr, out, "__rec");
        return {
          k: "recordLit",
          ty: targetTy,
          fields: targetTy.fields.map((tf) => {
            const sf = expr.ty.k === "record" ? expr.ty.fields.find((f) => f.name === tf.name) : undefined;
            return {
              name: tf.name,
              value: this.coerceExpr(
                { k: "fieldGet", ty: sf?.type ?? tf.type, target: base, field: tf.name },
                tf.type,
                out,
              ),
            };
          }),
        };
      }
    }

    if (targetTy.k === "taggedUnion") {
      if (expr.k === "recordLit") {
        const kindEntry = expr.fields.find((f) => f.name === "kind");
        const tag = kindEntry?.value.k === "lit" && typeof kindEntry.value.value === "string" ? kindEntry.value.value : undefined;
        const variant = tag !== undefined ? targetTy.variants.find((v) => v.tag === tag) : undefined;
        if (!variant) return { ...expr, ty: targetTy };
        return {
          k: "recordLit",
          ty: targetTy,
          fields: expr.fields.map((ef) => {
            const vf = variant.fields.find((f) => f.name === ef.name);
            return { name: ef.name, value: this.coerceExpr(ef.value, vf?.type, out) };
          }),
        };
      }
      if (expr.ty.k === "record" && !expr.ty.ownedStruct) {
        const kf = expr.ty.fields.find((f) => f.name === "kind");
        if (kf?.type.k === "strLit") {
          const tag = kf.type.value;
          const variant = targetTy.variants.find((v) => v.tag === tag);
          if (variant) {
            const base = this.materializeCopy(expr, out, "__tu");
            return {
              k: "recordLit",
              ty: targetTy,
              fields: variant.fields.map((vf) => {
                if (vf.name === "kind") return { name: "kind", value: { k: "lit", ty: vf.type, value: tag } };
                const sf = expr.ty.k === "record" ? expr.ty.fields.find((f) => f.name === vf.name) : undefined;
                return {
                  name: vf.name,
                  value: this.coerceExpr(
                    { k: "fieldGet", ty: sf?.type ?? vf.type, target: base, field: vf.name },
                    vf.type,
                    out,
                  ),
                };
              }),
            };
          }
        }
      }
      if (expr.ty.k === "taggedUnion") {
        const shared = expr.ty.variants.filter((sv) => targetTy.variants.some((tv) => tv.tag === sv.tag));
        if (shared.length > 0) {
          const base = this.materializeCopy(expr, out, "__tu");
          const kindTy = strLitUnionT(expr.ty.variants.map((v) => v.tag));
          const buildVariant = (sv: (typeof shared)[number], branchOut: IrStmt[]): IrExpr => {
            const tv = targetTy.variants.find((v) => v.tag === sv.tag)!;
            return {
              k: "recordLit",
              ty: targetTy,
              fields: tv.fields.map((f) => {
                if (f.name === "kind") return { name: "kind", value: { k: "lit", ty: f.type, value: sv.tag } };
                const sf = sv.fields.find((x) => x.name === f.name);
                return {
                  name: f.name,
                  value: this.coerceExpr(
                    { k: "taggedFieldGet", ty: sf?.type ?? f.type, target: base, tag: sv.tag, field: f.name },
                    f.type,
                    branchOut,
                  ),
                };
              }),
            };
          };
          if (shared.length === 1) return buildVariant(shared[0]!, out);
          const dstSlot = this.allocSlot("__tu_r", targetTy, false, false);
          out.push({ k: "let", slot: dstSlot.id, ty: targetTy });
          const buildBranch = (idx: number): IrStmt[] => {
            const sv = shared[idx]!;
            const stmts: IrStmt[] = [];
            const val = buildVariant(sv, stmts);
            stmts.push({ k: "assign", slot: dstSlot.id, ty: targetTy, value: val });
            if (idx === shared.length - 1) return stmts;
            return [
              {
                k: "if",
                cond: {
                  k: "bin",
                  ty: BOOL_T,
                  op: "===",
                  left: { k: "taggedKind", ty: kindTy, target: base },
                  right: { k: "lit", ty: kindTy, value: sv.tag },
                  checked: false,
                  pos: { line: 0, col: 0 },
                },
                then: stmts,
                else: buildBranch(idx + 1),
              },
            ];
          };
          out.push(...buildBranch(0));
          return { k: "var", ty: targetTy, slot: dstSlot.id };
        }
      }
    }

    if (targetTy.k === "strLitUnion") {
      if (expr.k === "lit" && typeof expr.value === "string") {
        return { ...expr, ty: targetTy };
      }
      if (expr.ty.k === "strLit") {
        if (!this.isCheapPureExpr(expr)) out.push({ k: "expr", expr });
        return { k: "lit", ty: targetTy, value: expr.ty.value };
      }
      if (expr.ty.k === "strLitUnion") {
        const shared = expr.ty.values.filter((v) => targetTy.values.includes(v));
        if (shared.length === 1) {
          if (!this.isCheapPureExpr(expr)) out.push({ k: "expr", expr });
          return { k: "lit", ty: targetTy, value: shared[0]! };
        }
        if (shared.length > 1) {
          const base = this.materializeCopy(expr, out, "__str");
          let acc: IrExpr = { k: "lit", ty: targetTy, value: shared[shared.length - 1]! };
          for (let i = shared.length - 2; i >= 0; i--) {
            const v = shared[i]!;
            acc = {
              k: "cond",
              ty: targetTy,
              cond: {
                k: "bin",
                ty: BOOL_T,
                op: "===",
                left: base,
                right: { k: "lit", ty: expr.ty, value: v },
                checked: false,
                pos: { line: 0, col: 0 },
              },
              then: { k: "lit", ty: targetTy, value: v },
              else: acc,
            };
          }
          return acc;
        }
      }
    }

    if (targetTy.k === "cstruct" && expr.ty.k === "record" && !expr.ty.ownedStruct) {
      if (expr.k === "recordLit") {
        return {
          k: "cStructLit",
          ty: targetTy,
          fields: targetTy.fields.map((tf) => {
            const ef = expr.fields.find((f) => f.name === tf.name);
            const val = ef ? this.coerceExpr(ef.value, tf.type, out) : ({ k: "lit", ty: tf.type, value: 0 } as const);
            return { name: tf.name, fieldTy: tf.type, value: val };
          }),
        };
      }
      const base = this.materializeCopy(expr, out, "__cs");
      return {
        k: "cStructLit",
        ty: targetTy,
        fields: targetTy.fields.map((tf) => {
          const sf = expr.ty.k === "record" ? expr.ty.fields.find((f) => f.name === tf.name) : undefined;
          return {
            name: tf.name,
            fieldTy: tf.type,
            value: this.coerceExpr(
              { k: "fieldGet", ty: sf?.type ?? tf.type, target: base, field: tf.name },
              tf.type,
              out,
            ),
          };
        }),
      };
    }

    if (targetTy.k === "strLit" && expr.ty.k === "strLitUnion") {
      if (!this.isCheapPureExpr(expr)) out.push({ k: "expr", expr });
      return { k: "lit", ty: targetTy, value: targetTy.value };
    }

    return expr;
  }

  /** Evaluates a receiver expression; if it produces a temporary owned value, binds it to a temp slot and schedules a drop. */
  private lowerReceiver(
    node: Node,
    out: IrStmt[],
    deferredDrops: IrDropStmt[],
  ): IrExpr {
    const inner = unwrapParens(node);
    const expr = this.lowerExpr(inner, false, undefined, out, deferredDrops);
    if (!isPlaceExpr(expr) && isOwnedStrictType(expr.ty)) {
      const tmp = this.allocSlot("__recv", expr.ty, false, false);
      out.push({ k: "let", slot: tmp.id, ty: tmp.ty, init: expr });
      deferredDrops.push({ k: "drop", slot: tmp.id, ty: tmp.ty });
      this.liveOwned.delete(tmp.id);
      return { k: "var", ty: tmp.ty, slot: tmp.id };
    }
    return expr;
  }

  private flushDeferredDrops(deferredDrops: IrDropStmt[], out: IrStmt[]): void {
    for (let i = deferredDrops.length - 1; i >= 0; i--) {
      out.push(deferredDrops[i]!);
    }
    deferredDrops.length = 0;
  }

  /** If `deferred` is non-empty, materializes `expr` into a temp slot before flushing `deferred` drops (prevents UAF). */
  private flushDeferredPreserving(
    expr: IrExpr,
    deferred: IrDropStmt[],
    out: IrStmt[],
  ): IrExpr {
    if (deferred.length === 0) return expr;
    const tmp = this.allocSlot("__tmp", expr.ty, false, false);
    out.push({ k: "let", slot: tmp.id, ty: expr.ty, init: expr });
    this.flushDeferredDrops(deferred, out);
    return { k: "var", ty: expr.ty, slot: tmp.id };
  }

  lower(): IrFn {
    const fn = this.body.fnDecl;
    const paramScope = this.pushScope();
    const params: IrSlot[] = [];
    for (const p of this.body.params) {
      params.push(this.declareLocal(p.name, p.type, true));
    }

    const bodyStmts: IrStmt[] = [];
    const { terminated } = this.lowerStmtList(fn.body!.statements, bodyStmts, true);
    if (!terminated) {
      if (this.ensuresList.length > 0) {
        // Decision 9: evaluate `ensures` BEFORE dropping owned slots, including implicit `void` fallthrough.
        bodyStmts.push({ k: "return", drops: this.collectLiveDrops(0) });
      } else {
        this.emitScopeExitDrops(paramScope, bodyStmts);
      }
    }
    this.popScope();

    return {
      name: this.finalIrNameByKey.get(this.body.key) ?? this.body.irName,
      sourceName: this.body.fnName,
      file: safeRealpath(this.sf.fileName),
      layer: this.body.layer,
      ...(this.body.unsafe ? { unsafe: true } : {}),
      externallyCallable: this.externallyCallable,
      range: this.range(fn),
      params,
      ret: this.body.ret,
      slots: this.allSlots,
      ownedSlots: this.ownedSlots,
      ...(this.resourceSlots.length > 0 ? { resourceSlots: this.resourceSlots } : {}),
      ensures: this.ensuresList,
      body: bodyStmts,
    };
  }

  private extractLoopInvariants(
    stmt: ts.Statement,
  ): { readonly invariants: IrLoopInvariant[]; readonly bodyStmts: readonly ts.Statement[] } {
    if (stmt.kind !== SyntaxKind.Block) {
      return { invariants: [], bodyStmts: [stmt] };
    }
    const stmts = (stmt as ts.Block).statements;
    const invariants: IrLoopInvariant[] = [];
    let i = 0;
    while (i < stmts.length) {
      const s = stmts[i]!;
      if (s.kind !== SyntaxKind.ExpressionStatement) break;
      const expr = unwrapParens((s as ts.ExpressionStatement).expression);
      if (expr.kind !== SyntaxKind.CallExpression) break;
      const call = expr as ts.CallExpression;
      if (call.questionDotToken) break;
      const callee = unwrapParens(call.expression);
      const coreName =
        callee.kind === SyntaxKind.Identifier || callee.kind === SyntaxKind.PropertyAccessExpression
          ? this.resolveCoreName(callee)
          : undefined;
      if (coreName !== "invariant") break;
      const invPre: IrStmt[] = [];
      const invDeferred: IrDropStmt[] = [];
      const rawCond = call.arguments[0]
        ? this.lowerExpr(call.arguments[0], false, BOOL_T, invPre, invDeferred)
        : ({ k: "lit", ty: BOOL_T, value: true } as const);
      const cond = this.flushDeferredPreserving(rawCond, invDeferred, invPre);
      invariants.push({
        ...(invPre.length > 0 ? { pre: invPre } : {}),
        cond,
        checked: true,
        pos: this.pos(call),
        range: this.range(call),
      });
      i++;
    }
    return { invariants, bodyStmts: stmts.slice(i) };
  }

  private isPureConstSwitchCaseNode(node: Node): boolean {
    const ty = this.exprTy(node);
    if (ty.k !== "error" && !this.isDirectSwitchDiscType(ty)) return false;
    const inner = unwrapConstExpr(node);
    if (isSimpleLiteralExpr(inner)) return true;
    if (
      inner.kind === SyntaxKind.TrueKeyword ||
      inner.kind === SyntaxKind.FalseKeyword ||
      inner.kind === SyntaxKind.StringLiteral ||
      inner.kind === SyntaxKind.NoSubstitutionTemplateLiteral
    ) {
      return true;
    }
    if (inner.kind === SyntaxKind.Identifier) {
      const id = inner as ts.Identifier;
      if (id.text === "undefined" || this.lookupSlot(id.text)) return false;
      const sym = this.host.getSymbolAtLocation(id);
      const resolved = sym ? this.host.resolveAliased(sym) : undefined;
      const vd = resolved?.declarations
        .map((d) => d.resolve())
        .find((d): d is ts.VariableDeclaration => d?.kind === SyntaxKind.VariableDeclaration);
      if (!vd?.initializer) return false;
      const init = unwrapConstExpr(vd.initializer);
      return (
        isSimpleLiteralExpr(init) !== undefined ||
        init.kind === SyntaxKind.TrueKeyword ||
        init.kind === SyntaxKind.FalseKeyword ||
        init.kind === SyntaxKind.StringLiteral ||
        init.kind === SyntaxKind.NoSubstitutionTemplateLiteral
      );
    }
    return false;
  }

  private isDirectSwitchDiscType(ty: StrictType): boolean {
    return (
      ty.k === "bool" ||
      ty.k === "strLit" ||
      ty.k === "strLitUnion" ||
      (ty.k === "num" && !isFloatNum(ty.name))
    );
  }

  private lowerStmtList(
    stmts: readonly ts.Statement[],
    out: IrStmt[],
    isFnTop: boolean,
  ): { readonly terminated: boolean } {
    let terminated = false;
    for (const s of stmts) {
      if (terminated) break;
      const res = this.lowerStmt(s, out, isFnTop);
      if (res.terminated) terminated = true;
    }
    return { terminated };
  }

  private lowerBlock(stmts: readonly ts.Statement[]): { readonly stmts: IrStmt[]; readonly terminated: boolean } {
    const scope = this.pushScope();
    const out: IrStmt[] = [];
    const { terminated } = this.lowerStmtList(stmts, out, false);
    if (!terminated) {
      this.emitScopeExitDrops(scope, out);
    }
    this.popScope();
    return { stmts: out, terminated };
  }

  private lowerStmtAsBlock(stmt: ts.Statement): { readonly stmts: IrStmt[]; readonly terminated: boolean } {
    if (stmt.kind === SyntaxKind.Block) {
      return this.lowerBlock((stmt as ts.Block).statements);
    }
    return this.lowerBlock([stmt]);
  }

  private lowerStmt(
    s: ts.Statement,
    out: IrStmt[],
    isFnTop: boolean,
  ): { readonly terminated: boolean } {
    switch (s.kind) {
      case SyntaxKind.EmptyStatement:
        return { terminated: false };

      case SyntaxKind.Block: {
        const blk = this.lowerBlock((s as ts.Block).statements);
        out.push(...blk.stmts);
        return { terminated: blk.terminated };
      }

      case SyntaxKind.VariableStatement:
        this.lowerVarDeclList((s as ts.VariableStatement).declarationList, out);
        return { terminated: false };

      case SyntaxKind.ExpressionStatement: {
        const expr = unwrapParens((s as ts.ExpressionStatement).expression);
        if (expr.kind === SyntaxKind.StringLiteral) return { terminated: false };
        return this.lowerExprStmt(expr, out, isFnTop);
      }

      case SyntaxKind.IfStatement: {
        const ifs = s as ts.IfStatement;
        const deferred: IrDropStmt[] = [];
        const cond = this.flushDeferredPreserving(
          this.lowerExpr(ifs.expression, false, BOOL_T, out, deferred),
          deferred,
          out,
        );

        const preLive = new Set(this.liveOwned);
        const thenRes = this.lowerStmtAsBlock(ifs.thenStatement);
        const thenLive = thenRes.terminated ? null : new Set(this.liveOwned);

        this.liveOwned = new Set(preLive);
        let elseRes: { readonly stmts: IrStmt[]; readonly terminated: boolean } | undefined;
        let elseLive: Set<IrSlotId> | null;
        if (ifs.elseStatement) {
          elseRes = this.lowerStmtAsBlock(ifs.elseStatement);
          elseLive = elseRes.terminated ? null : new Set(this.liveOwned);
        } else {
          elseLive = new Set(preLive);
        }

        // Union of live owned slots across reachable branches (idempotent drop on conditional move!).
        const merged = new Set<IrSlotId>();
        if (thenLive) for (const id of thenLive) merged.add(id);
        if (elseLive) for (const id of elseLive) merged.add(id);
        this.liveOwned = merged;

        out.push({
          k: "if",
          cond,
          then: thenRes.stmts,
          ...(elseRes ? { else: elseRes.stmts } : {}),
          range: { start: this.pos(ifs), end: this.range(ifs.expression).end },
        });
        return { terminated: thenRes.terminated && (elseRes?.terminated ?? false) };
      }

      case SyntaxKind.WhileStatement: {
        const ws = s as ts.WhileStatement;
        const { invariants, bodyStmts } = this.extractLoopInvariants(ws.statement);
        const ctrl = this.makeLoopControlTarget(this.scopes.length, [ws.expression, ws.statement]);
        this.controls.push(ctrl);

        const condPre: IrStmt[] = [];
        const condDeferred: IrDropStmt[] = [];
        const cond = this.flushDeferredPreserving(
          this.lowerExpr(ws.expression, false, BOOL_T, condPre, condDeferred),
          condDeferred,
          condPre,
        );

        const preLive = new Set(this.liveOwned);
        const bodyRes = this.lowerBlock(bodyStmts);
        this.controls.pop();
        // Loop might execute 0 times, exit via break, or reach condition via continue: union preLive + breakLives + continueLives + post-body live.
        for (const id of preLive) this.liveOwned.add(id);
        for (const bl of ctrl.breakLives) for (const id of bl) this.liveOwned.add(id);
        for (const cl of ctrl.continueLives) for (const id of cl) this.liveOwned.add(id);

        const invField = invariants.length > 0 ? { invariants } : {};
        if (condPre.length === 0) {
          out.push({ k: "while", cond, ...invField, body: bodyRes.stmts });
        } else {
          // Hoist side-effecting condition into `while (true) { <condPre>; if (!cond) break; <body> }`
          const body: IrStmt[] = [
            ...condPre,
            {
              k: "if",
              cond: { k: "un", ty: BOOL_T, op: "!", expr: cond, checked: false, pos: this.pos(ws.expression) },
              then: [{ k: "break", drops: [] }],
            },
            ...bodyRes.stmts,
          ];
          out.push({ k: "while", cond: { k: "lit", ty: BOOL_T, value: true }, ...invField, body });
        }
        return { terminated: false };
      }

      case SyntaxKind.DoStatement: {
        const ds = s as ts.DoStatement;
        const { invariants, bodyStmts } = this.extractLoopInvariants(ds.statement);
        const ctrl = this.makeLoopControlTarget(this.scopes.length, [ds.statement, ds.expression]);
        this.controls.push(ctrl);
        const bodyRes = this.lowerBlock(bodyStmts);
        for (const cl of ctrl.continueLives) for (const id of cl) this.liveOwned.add(id);
        const condPre: IrStmt[] = [];
        const condDeferred: IrDropStmt[] = [];
        const cond = this.flushDeferredPreserving(
          this.lowerExpr(ds.expression, false, BOOL_T, condPre, condDeferred),
          condDeferred,
          condPre,
        );
        this.controls.pop();
        for (const bl of ctrl.breakLives) for (const id of bl) this.liveOwned.add(id);
        out.push({
          k: "doWhile",
          body: bodyRes.stmts,
          ...(condPre.length > 0 ? { condPre } : {}),
          cond,
          ...(invariants.length > 0 ? { invariants } : {}),
        });
        return { terminated: false };
      }

      case SyntaxKind.ForStatement: {
        const fs = s as ts.ForStatement;
        const headerScope = this.pushScope();
        const initStmts: IrStmt[] = [];
        if (fs.initializer) {
          if (fs.initializer.kind === SyntaxKind.VariableDeclarationList) {
            this.lowerVarDeclList(fs.initializer as ts.VariableDeclarationList, initStmts);
          } else {
            this.lowerExprStmt(fs.initializer, initStmts, false);
          }
        }
        const { invariants, bodyStmts } = this.extractLoopInvariants(fs.statement);

        // Header scope drops run right after the `for` statement, so `break` only drops inner body scopes.
        const ctrl = this.makeLoopControlTarget(this.scopes.length, [fs.condition, fs.statement, fs.incrementor]);
        this.controls.push(ctrl);

        const condPre: IrStmt[] = [];
        const condDeferred: IrDropStmt[] = [];
        const cond = fs.condition
          ? this.flushDeferredPreserving(
              this.lowerExpr(fs.condition, false, BOOL_T, condPre, condDeferred),
              condDeferred,
              condPre,
            )
          : undefined;

        const preLive = new Set(this.liveOwned);
        const bodyRes = this.lowerBlock(bodyStmts);
        for (const cl of ctrl.continueLives) for (const id of cl) this.liveOwned.add(id);

        const stepStmts: IrStmt[] = [];
        if (fs.incrementor) {
          this.lowerExprStmt(fs.incrementor, stepStmts, false);
        }
        this.controls.pop();
        for (const id of preLive) this.liveOwned.add(id);
        for (const bl of ctrl.breakLives) for (const id of bl) this.liveOwned.add(id);

        const loopBody =
          condPre.length > 0 && cond
            ? [
                ...condPre,
                {
                  k: "if" as const,
                  cond: {
                    k: "un" as const,
                    ty: BOOL_T,
                    op: "!" as const,
                    expr: cond,
                    checked: false,
                    pos: this.pos(fs.condition!),
                  },
                  then: [{ k: "break" as const, drops: [] }],
                },
                ...bodyRes.stmts,
              ]
            : bodyRes.stmts;

        out.push({
          k: "for",
          ...(initStmts.length > 0 ? { init: initStmts } : {}),
          ...(cond && condPre.length === 0 ? { cond } : {}),
          ...(stepStmts.length > 0 ? { step: stepStmts } : {}),
          ...(invariants.length > 0 ? { invariants } : {}),
          body: loopBody,
        });
        this.emitScopeExitDrops(headerScope, out);
        this.popScope();
        return { terminated: false };
      }

      case SyntaxKind.SwitchStatement: {
        const sw = s as ts.SwitchStatement;
        const deferred: IrDropStmt[] = [];
        const disc = this.flushDeferredPreserving(
          this.lowerExpr(sw.expression, false, undefined, out, deferred),
          deferred,
          out,
        );

        const clauses = sw.caseBlock.clauses;
        const allPureConstCases =
          this.isDirectSwitchDiscType(disc.ty) &&
          clauses.every(
            (c) =>
              c.kind !== SyntaxKind.CaseClause ||
              this.isPureConstSwitchCaseNode((c as ts.CaseClause).expression),
          );

        const switchScopeStart = this.scopes.length;
        const ctrl: ControlTarget = {
          loop: false,
          breakScopeStart: switchScopeStart,
          continueScopeStart: switchScopeStart,
          breakLives: [],
          continueLives: [],
          deadOnLoopEntry: new Set(),
          reassignedDead: new Set(),
        };
        this.controls.push(ctrl);

        const finalizeSwitch = (
          swDisc: IrExpr,
          cases: IrSwitchCase[],
          pendingValues: IrExpr[],
          preLive: ReadonlySet<IrSlotId>,
          fallLive: Set<IrSlotId> | null,
          hasDefault: boolean,
          lastClauseFellThrough: boolean,
        ): { readonly terminated: boolean } => {
          if (pendingValues.length > 0) {
            cases.push({ values: pendingValues, body: [], fallthrough: false });
            lastClauseFellThrough = true;
            const combined = new Set(preLive);
            if (fallLive) for (const id of fallLive) combined.add(id);
            fallLive = combined;
          }
          this.controls.pop();
          const mergedLive = new Set<IrSlotId>();
          if (fallLive) for (const id of fallLive) mergedLive.add(id);
          for (const bl of ctrl.breakLives) for (const id of bl) mergedLive.add(id);
          if (!hasDefault) {
            for (const id of preLive) mergedLive.add(id);
          }
          this.liveOwned = mergedLive;
          out.push({ k: "switch", disc: swDisc, cases });
          return { terminated: hasDefault && !lastClauseFellThrough && ctrl.breakLives.length === 0 };
        };

        if (allPureConstCases) {
          const preLive = new Set(this.liveOwned);
          let fallLive: Set<IrSlotId> | null = null;
          const cases: IrSwitchCase[] = [];
          let pendingValues: IrExpr[] = [];
          let lastClauseFellThrough = false;
          let hasDefault = false;

          for (let ci = 0; ci < clauses.length; ci++) {
            const clause = clauses[ci]!;
            if (clause.kind === SyntaxKind.CaseClause) {
              const cc = clause as ts.CaseClause;
              const cDeferred: IrDropStmt[] = [];
              const rawVal = this.flushDeferredPreserving(
                this.lowerExpr(cc.expression, false, disc.ty, out, cDeferred),
                cDeferred,
                out,
              );
              const val = this.coerceExpr(rawVal, disc.ty, out);
              pendingValues.push(val);
              if (cc.statements.length === 0) continue; // grouped case labels
              this.liveOwned = new Set(preLive);
              if (fallLive) for (const id of fallLive) this.liveOwned.add(id);
              const blk = this.lowerBlock(cc.statements);
              fallLive = blk.terminated ? null : new Set(this.liveOwned);
              lastClauseFellThrough = !blk.terminated;
              cases.push({
                values: pendingValues,
                body: blk.stmts,
                fallthrough: !blk.terminated && ci < clauses.length - 1,
              });
              pendingValues = [];
            } else {
              hasDefault = true;
              this.liveOwned = new Set(preLive);
              if (fallLive) for (const id of fallLive) this.liveOwned.add(id);
              const blk = this.lowerBlock(clause.statements);
              fallLive = blk.terminated ? null : new Set(this.liveOwned);
              lastClauseFellThrough = !blk.terminated;
              if (pendingValues.length > 0) {
                cases.push({
                  values: pendingValues,
                  body: [],
                  fallthrough: true,
                });
                pendingValues = [];
              }
              cases.push({
                values: [],
                body: blk.stmts,
                fallthrough: !blk.terminated && ci < clauses.length - 1,
                isDefault: true,
              });
            }
          }
          return finalizeSwitch(disc, cases, pendingValues, preLive, fallLive, hasDefault, lastClauseFellThrough);
        }

        // Non-const case expressions or non-integer/bool/strLit discriminant:
        // Evaluate `case` expressions sequentially with short-circuiting into `__sw_idx`,
        // then dispatch via a pure integer `switch (__sw_idx)` preserving exact fallthrough & `break`.
        const i32T = numT("i32");
        let discRef = this.materializeCopy(disc, out, "__sw_disc");
        const idxSlot = this.allocSlot("__sw_idx", i32T, false, false);
        out.push({ k: "let", slot: idxSlot.id, ty: i32T, init: { k: "lit", ty: i32T, value: -1 } });
        const idxVar: IrExpr = { k: "var", ty: i32T, slot: idxSlot.id };
        const notMatchedCond = (pos: IrPos): IrExpr => ({
          k: "bin",
          ty: BOOL_T,
          op: "===",
          left: idxVar,
          right: { k: "lit", ty: i32T, value: -1 },
          checked: false,
          pos,
        });

        const mergedTestLive = new Set<IrSlotId>(this.liveOwned);
        let defIdx = -1;
        const caseWant =
          disc.ty.k === "num"
            ? disc.ty
            : disc.ty.k === "option" && disc.ty.inner.k === "num"
              ? disc.ty.inner
              : undefined;
        const loweredCases: {
          readonly ci: number;
          readonly cc: ts.CaseClause;
          readonly testBody: IrStmt[];
          readonly val: IrExpr;
        }[] = [];
        for (let ci = 0; ci < clauses.length; ci++) {
          const clause = clauses[ci]!;
          if (clause.kind === SyntaxKind.DefaultClause) {
            defIdx = ci;
            continue;
          }
          const cc = clause as ts.CaseClause;
          const testBody: IrStmt[] = [];
          const cDeferred: IrDropStmt[] = [];
          const rawVal = this.flushDeferredPreserving(
            this.lowerExpr(cc.expression, false, caseWant, testBody, cDeferred),
            cDeferred,
            testBody,
          );
          const val: IrExpr =
            rawVal.k === "lit" ? { k: "lit", ty: rawVal.ty, value: rawVal.value } : rawVal;
          loweredCases.push({ ci, cc, testBody, val });
          for (const id of this.liveOwned) mergedTestLive.add(id);
        }
        // Snapshot mutable discriminant `var` (including narrowed option/taggedKind projections) before case checks if any case mutates state or compares against the same slot.
        const discSlotId = this.rootVarSlotOf(discRef);
        if (discSlotId !== undefined) {
          if (
            loweredCases.some(
              (c) =>
                this.stmtsMayMutate(c.testBody) ||
                this.mayMutateState(c.val) ||
                this.rootVarSlotOf(c.val) === discSlotId,
            )
          ) {
            discRef = this.snapshotCopy(discRef, out, "__sw_disc");
          }
        }
        for (const c of loweredCases) {
          const cmp = this.lowerEqualityExpr(discRef, c.val, true, this.pos(c.cc.expression), c.testBody);
          c.testBody.push({
            k: "if",
            cond: cmp,
            then: [{ k: "assign", slot: idxSlot.id, ty: i32T, value: { k: "lit", ty: i32T, value: c.ci } }],
          });
          out.push({ k: "if", cond: notMatchedCond(this.pos(c.cc)), then: c.testBody });
        }
        if (defIdx >= 0) {
          out.push({
            k: "if",
            cond: notMatchedCond(this.pos(clauses[defIdx]!)),
            then: [{ k: "assign", slot: idxSlot.id, ty: i32T, value: { k: "lit", ty: i32T, value: defIdx } }],
          });
        }

        const preLive = new Set(mergedTestLive);
        let fallLive: Set<IrSlotId> | null = null;
        const cases: IrSwitchCase[] = [];
        let pendingValues: IrExpr[] = [];
        let lastClauseFellThrough = false;
        const hasDefault = defIdx >= 0;

        for (let ci = 0; ci < clauses.length; ci++) {
          const clause = clauses[ci]!;
          pendingValues.push({ k: "lit", ty: i32T, value: ci });
          if (clause.statements.length === 0 && ci < clauses.length - 1) continue;
          this.liveOwned = new Set(preLive);
          if (fallLive) for (const id of fallLive) this.liveOwned.add(id);
          const blk = this.lowerBlock(clause.statements);
          fallLive = blk.terminated ? null : new Set(this.liveOwned);
          lastClauseFellThrough = !blk.terminated;
          cases.push({
            values: pendingValues,
            body: blk.stmts,
            fallthrough: !blk.terminated && ci < clauses.length - 1,
          });
          pendingValues = [];
        }
        return finalizeSwitch(idxVar, cases, pendingValues, preLive, fallLive, hasDefault, lastClauseFellThrough);
      }

      case SyntaxKind.BreakStatement: {
        const target = this.findControlTarget(false);
        const drops = target ? this.collectLiveDrops(target.breakScopeStart) : [];
        if (target) this.recordSurvivingSlots(drops, target.breakLives);
        out.push({ k: "break", drops });
        return { terminated: true };
      }

      case SyntaxKind.ContinueStatement: {
        const target = this.findControlTarget(true);
        const drops = target ? this.collectLiveDrops(target.continueScopeStart) : [];
        if (target) this.recordSurvivingSlots(drops, target.continueLives);
        out.push({ k: "continue", drops });
        return { terminated: true };
      }

      case SyntaxKind.ReturnStatement: {
        const rs = s as ts.ReturnStatement;
        let value: IrExpr | undefined;
        const deferred: IrDropStmt[] = [];
        if (rs.expression) {
          const raw = this.lowerExpr(rs.expression, !this.inEnsures, this.returnTy, out, deferred);
          value = this.coerceExpr(raw, this.returnTy, out);
        }
        // Reverse deferred temporary drops come first, then enclosing scope live owned drops (bounded by returnScopeStart for ensures).
        const drops: IrDropStmt[] = [...deferred.reverse(), ...this.collectLiveDrops(this.returnScopeStart)];
        out.push({ k: "return", ...(value ? { value } : {}), drops });
        return { terminated: true };
      }

      default:
        return { terminated: false };
    }
  }

  private lowerVarDeclList(vdl: ts.VariableDeclarationList, out: IrStmt[]): void {
    for (const decl of vdl.declarations) {
      if (decl.name.kind === SyntaxKind.ObjectBindingPattern) {
        const dd = this.body.destructDecls.get(decl);
        if (!dd || !decl.initializer) continue;
        const deferred: IrDropStmt[] = [];
        if (dd.consumesOwned) {
          const raw = this.lowerExpr(decl.initializer, true, dd.initType, out, deferred);
          const initVal = this.coerceExpr(raw, dd.initType, out);
          const tmp = this.allocSlot("__destr", dd.initType, false, false);
          // Ownership of every field is transferred immediately via trap-free fieldGet into `bSlot`;
          // remove `tmp` from ownedSlots/liveOwned so trap unwind cannot double-drop extracted fields.
          const tmpIdx = this.ownedSlots.indexOf(tmp);
          if (tmpIdx >= 0) this.ownedSlots.splice(tmpIdx, 1);
          this.liveOwned.delete(tmp.id);
          out.push({ k: "let", slot: tmp.id, ty: dd.initType, init: initVal });
          const tmpExpr: IrExpr = { k: "var", ty: dd.initType, slot: tmp.id };
          for (const b of dd.bindings) {
            const bSlot = this.declareLocal(b.localName, b.type, false);
            out.push({
              k: "let",
              slot: bSlot.id,
              ty: b.type,
              init: { k: "fieldGet", ty: b.type, target: tmpExpr, field: b.fieldName },
            });
          }
        } else {
          let base: IrExpr;
          if (isOwnedStrictType(dd.initType) || dd.initType.k === "ref" || dd.initType.k === "mut") {
            base = this.lowerReceiver(decl.initializer, out, deferred);
          } else {
            const raw = this.lowerExpr(decl.initializer, false, dd.initType, out, deferred);
            base = this.materializeCopy(this.coerceExpr(raw, dd.initType, out), out, "__destr");
          }
          if (dd.bindings.length > 1) {
            base = this.materializePtrBorrows(base, out);
          }
          for (const b of dd.bindings) {
            const bSlot = this.declareLocal(b.localName, b.type, false);
            out.push({
              k: "let",
              slot: bSlot.id,
              ty: b.type,
              init: { k: "fieldGet", ty: b.type, target: base, field: b.fieldName },
            });
          }
        }
        this.flushDeferredDrops(deferred, out);
        continue;
      }
      if (decl.name.kind !== SyntaxKind.Identifier) continue;
      const name = (decl.name as ts.Identifier).text;
      const ty = this.body.varTypes.get(decl) ?? ERR_T;
      const initInner = decl.initializer ? unwrapParens(decl.initializer) : undefined;
      const resInit =
        initInner?.kind === SyntaxKind.CallExpression
          ? this.body.resourceInitCalls.get(initInner as ts.CallExpression)
          : undefined;
      if (resInit && initInner?.kind === SyntaxKind.CallExpression) {
        const initCall = initInner as ts.CallExpression;
        const deferred: IrDropStmt[] = [];
        let valExpr = this.coerceExpr(
          this.lowerExpr(initCall.arguments[0]!, true, resInit.valType, out, deferred),
          resInit.valType,
          out,
        );
        let ctxExpr: IrExpr | undefined;
        if (resInit.kind === "ownWith" && initCall.arguments[1]) {
          const cOut: IrStmt[] = [];
          ctxExpr = this.coerceExpr(
            this.lowerExpr(initCall.arguments[1], false, resInit.ctxType, cOut, deferred),
            resInit.ctxType,
            cOut,
          );
          if (cOut.length > 0 || this.mayMutateState(ctxExpr)) {
            if (!isOwnedStrictType(valExpr.ty)) {
              valExpr = this.snapshotCopy(valExpr, out, "__rval");
            } else {
              const tmp = this.allocSlot("__rval", valExpr.ty, false, false);
              out.push({ k: "let", slot: tmp.id, ty: valExpr.ty, init: valExpr });
              this.liveOwned.delete(tmp.id);
              valExpr = { k: "move", ty: valExpr.ty, slot: tmp.id };
            }
          }
          out.push(...cOut);
        }
        const cleanupKey = formatMonoKey(resInit.cleanupFn);
        const cleanupIrName =
          this.finalIrNameByKey.get(cleanupKey) ?? resInit.cleanupFn.name?.text ?? "anon";
        const slot = this.declareResourceLocal(name, resInit, cleanupIrName, this.pos(decl));
        out.push({
          k: "resourceInit",
          slot: slot.id,
          valTy: resInit.valType,
          value: valExpr,
          ...(resInit.ctxType && ctxExpr ? { ctxTy: resInit.ctxType, ctx: ctxExpr } : {}),
        });
        this.flushDeferredDrops(deferred, out);
        continue;
      }
      let init: IrExpr | undefined;
      const deferred: IrDropStmt[] = [];
      if (decl.initializer) {
        const raw = this.lowerExpr(decl.initializer, true, ty, out, deferred);
        init = this.coerceExpr(raw, ty, out);
      }
      const slot = this.declareLocal(name, ty, false);
      out.push({ k: "let", slot: slot.id, ty, ...(init ? { init } : {}), range: this.range(decl) });
      this.flushDeferredDrops(deferred, out);
    }
  }

  private lowerEnsures(call: ts.CallExpression): void {
    const pred = call.arguments[0];
    if (!pred) return;
    const inner = unwrapParens(pred);
    const savedLive = new Set(this.liveOwned);
    const savedReturnTy = this.returnTy;
    const savedReturnScopeStart = this.returnScopeStart;
    const savedInEnsures = this.inEnsures;
    const scope = this.pushScope();
    const out: IrStmt[] = [];
    let resultSlot: IrSlot;

    this.returnTy = BOOL_T;
    this.returnScopeStart = this.scopes.length - 1;
    this.inEnsures = true;
    try {
      if (inner.kind === SyntaxKind.ArrowFunction) {
        const af = inner as ts.ArrowFunction;
        const p0 = af.parameters[0];
        const pName = p0 && p0.name.kind === SyntaxKind.Identifier ? (p0.name as ts.Identifier).text : "__ret";
        resultSlot = this.declareLocal(pName, this.body.ret, false);
        // Do not drop resultSlot inside ensures (owned by caller return value).
        this.liveOwned.delete(resultSlot.id);
        if (af.body.kind === SyntaxKind.Block) {
          this.lowerStmtList((af.body as ts.Block).statements, out, false);
        } else {
          const deferred: IrDropStmt[] = [];
          const cond = this.lowerExpr(af.body, false, BOOL_T, out, deferred);
          out.push({ k: "return", value: cond, drops: [...deferred.reverse()] });
        }
      } else if (inner.kind === SyntaxKind.FunctionExpression) {
        const fe = inner as ts.FunctionExpression;
        const p0 = fe.parameters[0];
        const pName = p0 && p0.name.kind === SyntaxKind.Identifier ? (p0.name as ts.Identifier).text : "__ret";
        resultSlot = this.declareLocal(pName, this.body.ret, false);
        this.liveOwned.delete(resultSlot.id);
        this.lowerStmtList(fe.body.statements, out, false);
      } else {
        resultSlot = this.declareLocal("__ret", this.body.ret, false);
        this.liveOwned.delete(resultSlot.id);
      }

      // Remove ensures' resultSlot from ownedSlots if body.ret is owned (it borrows the return value).
      if (isOwnedStrictType(this.body.ret)) {
        const idx = this.ownedSlots.indexOf(resultSlot);
        if (idx >= 0) this.ownedSlots.splice(idx, 1);
        const sIdx = scope.owned.indexOf(resultSlot);
        if (sIdx >= 0) scope.owned.splice(sIdx, 1);
      }
    } finally {
      this.returnTy = savedReturnTy;
      this.returnScopeStart = savedReturnScopeStart;
      this.inEnsures = savedInEnsures;
      this.popScope();
      this.liveOwned = savedLive;
    }

    this.ensuresList.push({
      resultSlot: resultSlot.id,
      body: out,
      checked: true,
      pos: this.pos(call),
      range: this.range(call),
    });
  }

  private lowerExprStmt(
    expr: Node,
    out: IrStmt[],
    isFnTop: boolean,
  ): { readonly terminated: boolean } {
    const inner = unwrapParens(expr);

    // `void x;` -> evaluate if side-effecting, drop if owned temporary; plain local variable read is a no-op!
    if (inner.kind === SyntaxKind.VoidExpression) {
      const op = unwrapParens((inner as ts.VoidExpression).expression);
      if (op.kind === SyntaxKind.Identifier && this.lookupSlot((op as ts.Identifier).text)) {
        return { terminated: false };
      }
      return this.lowerExprStmt(op, out, false);
    }

    // Contract & panic calls + mutating container method calls
    if (inner.kind === SyntaxKind.CallExpression) {
      const call = inner as ts.CallExpression;
      const callee = unwrapParens(call.expression);
      const coreName =
        callee.kind === SyntaxKind.Identifier || callee.kind === SyntaxKind.PropertyAccessExpression
          ? this.resolveCoreName(callee)
          : undefined;
      if (coreName === "requires") {
        const preStart = out.length;
        const deferred: IrDropStmt[] = [];
        const cond = call.arguments[0]
          ? this.flushDeferredPreserving(
              this.lowerExpr(call.arguments[0], false, BOOL_T, out, deferred),
              deferred,
              out,
            )
          : ({ k: "lit", ty: BOOL_T, value: true } as const);
        for (let k = preStart; k < out.length; k++) {
          const st = out[k]!;
          if (st.k === "let" || st.k === "assign" || st.k === "expr" || st.k === "if") {
            out[k] = { ...st, fromContract: true };
          }
        }
        out.push({ k: "requires", cond, checked: true, pos: this.pos(call), range: this.range(call) });
        return { terminated: false };
      }
      if (coreName === "invariant") {
        // Loop invariants are elevated onto IR loop nodes by `extractLoopInvariants`.
        return { terminated: false };
      }
      if (coreName === "ensures" && isFnTop) {
        this.lowerEnsures(call);
        return { terminated: false };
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
        out.push({ k: "expr", expr: { k: "panic", ty: NEVER_T, message, pos: this.pos(call) } });
        return { terminated: true };
      }
    }

    // Statement-level assignments & ++/--
    if (inner.kind === SyntaxKind.BinaryExpression) {
      const bin = inner as ts.BinaryExpression;
      const op = bin.operatorToken.kind;
      if (op >= SyntaxKind.FirstAssignment && op <= SyntaxKind.LastAssignment) {
        const deferred: IrDropStmt[] = [];
        this.lowerAssignment(bin, false, out, deferred, this.range(bin), false);
        this.flushDeferredDrops(deferred, out);
        return { terminated: false };
      }
    }
    if (
      inner.kind === SyntaxKind.PrefixUnaryExpression ||
      inner.kind === SyntaxKind.PostfixUnaryExpression
    ) {
      const un = inner as ts.PrefixUnaryExpression | ts.PostfixUnaryExpression;
      if (un.operator === SyntaxKind.PlusPlusToken || un.operator === SyntaxKind.MinusMinusToken) {
        const deferred: IrDropStmt[] = [];
        this.lowerIncDec(
          un.operand,
          un.operator === SyntaxKind.PlusPlusToken ? "+" : "-",
          false,
          false,
          un,
          out,
          deferred,
          this.range(un),
        );
        this.flushDeferredDrops(deferred, out);
        return { terminated: false };
      }
    }

    // General expression statement (e.g. function call, discarded owned temporary!)
    const deferred: IrDropStmt[] = [];
    const e = this.lowerExpr(inner, false, undefined, out, deferred);
    if (!isPlaceExpr(e) && isOwnedStrictType(e.ty)) {
      const tmp = this.allocSlot("__discard", e.ty, false, false);
      out.push({ k: "let", slot: tmp.id, ty: tmp.ty, init: e });
      out.push({ k: "drop", slot: tmp.id, ty: tmp.ty });
      this.liveOwned.delete(tmp.id);
    } else if (!isPlaceExpr(e) && e.k !== "lit") {
      out.push({ k: "expr", expr: e, range: this.range(expr) });
    }
    this.flushDeferredDrops(deferred, out);
    return { terminated: e.ty.k === "never" };
  }

  private lowerIncDec(
    operand: Node,
    op: "+" | "-",
    isPostfix: boolean,
    needValue: boolean,
    node: Node,
    out: IrStmt[],
    deferred: IrDropStmt[],
    stmtRange?: IrRange,
  ): IrExpr {
    const target = unwrapParens(operand);
    const ty = this.exprTy(target);
    const one: IrExpr = { k: "lit", ty, value: ty.k === "num" && isBigIntNum(ty.name) ? 1n : 1 };
    const checked = isCheckedBinOp(op, ty);

    if (target.kind === SyntaxKind.Identifier) {
      const slot = this.lookupSlot((target as ts.Identifier).text)!;
      const cur: IrExpr = { k: "var", ty: slot.ty, slot: slot.id };
      let oldSlot: IrSlot | undefined;
      if (isPostfix && needValue) {
        oldSlot = this.allocSlot("__old", slot.ty, false, false);
        out.push({ k: "let", slot: oldSlot.id, ty: slot.ty, init: cur });
      }
      out.push({
        k: "assign",
        slot: slot.id,
        ty: slot.ty,
        value: { k: "bin", ty: slot.ty, op, left: cur, right: one, checked, pos: this.pos(node), range: this.range(node) },
        ...(stmtRange ? { range: stmtRange } : {}),
      });
      return oldSlot ? { k: "var", ty: oldSlot.ty, slot: oldSlot.id } : cur;
    }

    const pa = target as ts.PropertyAccessExpression;
    const base = this.materializePtrBorrows(this.lowerReceiver(pa.expression, out, deferred), out);
    const field = pa.name.text;
    const cur: IrExpr = { k: "fieldGet", ty, target: base, field };
    let oldSlot: IrSlot | undefined;
    if (isPostfix && needValue) {
      oldSlot = this.allocSlot("__old", ty, false, false);
      out.push({ k: "let", slot: oldSlot.id, ty, init: cur });
    }
    out.push({
      k: "fieldAssign",
      target: base,
      field,
      ty,
      value: { k: "bin", ty, op, left: cur, right: one, checked, pos: this.pos(node), range: this.range(node) },
      ...(stmtRange ? { range: stmtRange } : {}),
    });
    return oldSlot ? { k: "var", ty: oldSlot.ty, slot: oldSlot.id } : cur;
  }

  private lowerAssignment(
    bin: ts.BinaryExpression,
    moveResult: boolean,
    out: IrStmt[],
    deferred: IrDropStmt[],
    stmtRange?: IrRange,
    needValue = true,
  ): IrExpr {
    const op = bin.operatorToken.kind;
    const lhs = unwrapParens(bin.left);

    const target =
      lhs.kind === SyntaxKind.Identifier
        ? (() => {
            const slot = this.lookupSlot((lhs as ts.Identifier).text)!;
            const read = (): IrExpr => ({ k: "var", ty: slot.ty, slot: slot.id });
            const write = (value: IrExpr, dst: IrStmt[], range?: IrRange): void => {
              dst.push({ k: "assign", slot: slot.id, ty: slot.ty, value, ...(range ? { range } : {}) });
            };
            const finishVal = (): IrExpr => {
              if (moveResult && isOwnedStrictType(slot.ty)) {
                this.liveOwned.delete(slot.id);
                return { k: "move", ty: slot.ty, slot: slot.id };
              }
              return read();
            };
            return { kind: "slot" as const, slot, ty: slot.ty, read, write, finishVal };
          })()
        : (() => {
            const pa = lhs as ts.PropertyAccessExpression;
            const base = this.materializePtrBorrows(this.lowerReceiver(pa.expression, out, deferred), out);
            const field = pa.name.text;
            const fTy = this.exprTy(pa);
            const read = (): IrExpr => ({ k: "fieldGet", ty: fTy, target: base, field });
            const write = (value: IrExpr, dst: IrStmt[], range?: IrRange): void => {
              dst.push({ k: "fieldAssign", target: base, field, ty: fTy, value, ...(range ? { range } : {}) });
            };
            return { kind: "field" as const, base, field, ty: fTy, read, write, finishVal: read };
          })();

    // Nullish coalescing assignment `x ??= rhs`
    if (op === SyntaxKind.QuestionQuestionEqualsToken) {
      if (target.ty.k === "null" || target.ty.k === "undefined") {
        const rhsVal = this.coerceExpr(
          this.lowerExpr(bin.right, true, target.ty, out, deferred),
          target.ty,
          out,
        );
        target.write(rhsVal, out);
        return target.read();
      }
      if (target.ty.k !== "option") {
        return target.finishVal();
      }
      const preLive = new Set(this.liveOwned);
      const rhsBody: IrStmt[] = [];
      const rhsDeferred: IrDropStmt[] = [];
      const rhsVal = this.coerceExpr(
        this.lowerExpr(bin.right, true, target.ty, rhsBody, rhsDeferred),
        target.ty,
        rhsBody,
      );
      target.write(rhsVal, rhsBody);
      this.flushDeferredDrops(rhsDeferred, rhsBody);
      // RHS runs conditionally: union preLive so any owned var moved in RHS is still dropped idempotently if skipped.
      for (const id of preLive) this.liveOwned.add(id);
      if (target.kind === "slot" && isOwnedStrictType(target.ty)) {
        this.liveOwned.add(target.slot.id);
      }
      out.push({
        k: "if",
        cond: {
          k: "un",
          ty: BOOL_T,
          op: "!",
          expr: { k: "optionIsSome", ty: BOOL_T, target: target.read() },
          checked: false,
          pos: this.pos(bin),
        },
        then: rhsBody,
      });
      if (needValue && sameStrictType(this.exprTy(bin), target.ty.inner)) {
        return { k: "optionUnwrap", ty: target.ty.inner, target: target.finishVal() };
      }
      return target.finishVal();
    }

    // Logical assignments `x &&= rhs`, `x ||= rhs`
    if (op === SyntaxKind.AmpersandAmpersandEqualsToken || op === SyntaxKind.BarBarEqualsToken) {
      const isAnd = op === SyntaxKind.AmpersandAmpersandEqualsToken;
      const preLive = new Set(this.liveOwned);
      const rhsBody: IrStmt[] = [];
      const rhsDeferred: IrDropStmt[] = [];
      const rhsVal = this.lowerExpr(bin.right, false, BOOL_T, rhsBody, rhsDeferred);
      target.write(rhsVal, rhsBody);
      this.flushDeferredDrops(rhsDeferred, rhsBody);
      for (const id of preLive) this.liveOwned.add(id);
      const cur = target.read();
      out.push({
        k: "if",
        cond: isAnd ? cur : { k: "un", ty: BOOL_T, op: "!", expr: cur, checked: false, pos: this.pos(bin) },
        then: rhsBody,
      });
      return cur;
    }

    // Simple assignment `=` (with trap-safe overwrite drop for owned locals and OwnedStruct fields!)
    if (op === SyntaxKind.EqualsToken) {
      const rhs = this.coerceExpr(
        this.lowerExpr(bin.right, true, target.ty, out, deferred),
        target.ty,
        out,
      );
      const needsOverwriteDrop =
        isOwnedStrictType(target.ty) &&
        (target.kind === "field" ||
          this.liveOwned.has(target.slot.id) ||
          this.isDeadOnEnclosingLoopEntry(target.slot.id));
      if (needsOverwriteDrop) {
        // Trap-safe overwrite: evaluate RHS into temp slot first, drop old value, then move temp -> target.
        const tmp = this.allocSlot(target.kind === "slot" ? "__ow" : "__owf", target.ty, false, false);
        out.push({ k: "let", slot: tmp.id, ty: target.ty, init: rhs });
        out.push(
          target.kind === "slot"
            ? { k: "drop", slot: target.slot.id, ty: target.ty }
            : { k: "dropField", target: target.base, field: target.field, ty: target.ty },
        );
        target.write({ k: "move", ty: target.ty, slot: tmp.id }, out, stmtRange);
        this.liveOwned.delete(tmp.id);
        if (target.kind === "slot") this.liveOwned.add(target.slot.id);
      } else {
        target.write(rhs, out, stmtRange);
        if (target.kind === "slot" && isOwnedStrictType(target.ty)) this.liveOwned.add(target.slot.id);
      }
      return target.finishVal();
    }

    // Compound numeric/bitwise assignment (+=, -=, *=, /=, %=, &=, |=, ^=, <<=, >>=, >>>=)
    const irOp = mapBinOp(op)!;
    const cur = target.read();
    const rOut: IrStmt[] = [];
    const rhs = this.lowerExpr(bin.right, false, target.ty, rOut, deferred);
    const lhsVal =
      rOut.length > 0 || this.mayMutateState(rhs) ? this.snapshotCopy(cur, out, "__lhs") : cur;
    out.push(...rOut);
    target.write(
      {
        k: "bin",
        ty: target.ty,
        op: irOp,
        left: lhsVal,
        right: rhs,
        checked: isCheckedBinOp(irOp, target.ty),
        pos: this.pos(bin),
        range: this.range(bin),
      },
      out,
      stmtRange,
    );
    return cur;
  }

  private lowerModuleConstExpr(
    expr: Node,
    ty: StrictType | undefined,
    out: IrStmt[],
    seen: Set<ts.VariableDeclaration>,
    usePos: IrPos,
  ): IrExpr {
    const finish = (e: IrExpr): IrExpr => (ty ? this.coerceExpr(e, ty, out) : e);
    const init = unwrapConstExpr(expr);
    const lit = isSimpleLiteralExpr(init);
    if (lit) {
      const value = parseLitValue(lit.raw, lit.negated, lit.isBigInt);
      const litTy =
        ty?.k === "num"
          ? ty
          : ty?.k === "option" && ty.inner.k === "num"
            ? ty.inner
            : lit.isBigInt
              ? typeof value === "bigint" && value > I64_MAX
                ? numT("u64")
                : numT("i64")
              : F64_T;
      return finish({ k: "lit", ty: litTy, value });
    }
    if (init.kind === SyntaxKind.TrueKeyword) return finish({ k: "lit", ty: BOOL_T, value: true });
    if (init.kind === SyntaxKind.FalseKeyword) return finish({ k: "lit", ty: BOOL_T, value: false });
    if (init.kind === SyntaxKind.NullKeyword) return finish({ k: "lit", ty: NULL_T, value: null });
    if (init.kind === SyntaxKind.StringLiteral || init.kind === SyntaxKind.NoSubstitutionTemplateLiteral) {
      const text = (init as ts.StringLiteral).text;
      return finish({ k: "lit", ty: strLitT(text), value: text });
    }
    if (init.kind === SyntaxKind.Identifier) {
      const id = init as ts.Identifier;
      if (id.text === "undefined") {
        return finish({ k: "lit", ty: UNDEF_T, value: undefined });
      }
      return this.lowerModuleConst(id, ty, out, seen, usePos);
    }
    if (init.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = init as ts.PropertyAccessExpression;
      const base = unwrapParens(pa.expression);
      const prop = pa.name.text;
      if (isAmbientDefaultLibIdInHost(this.host, base, "Math") && ALLOWED_MATH_CONSTS.has(prop)) {
        return finish({ k: "lit", ty: F64_T, value: MATH_CONST_VALUES[prop]! });
      }
      if (isAmbientDefaultLibIdInHost(this.host, base, "Number") && ALLOWED_NUMBER_CONSTS.has(prop)) {
        return finish({ k: "lit", ty: F64_T, value: NUMBER_CONST_VALUES[prop]! });
      }
    }
    if (init.kind === SyntaxKind.CallExpression) {
      const ce = init as ts.CallExpression;
      const callee = unwrapParens(ce.expression);
      const coreName =
        callee.kind === SyntaxKind.Identifier || callee.kind === SyntaxKind.PropertyAccessExpression
          ? this.resolveCoreName(callee)
          : undefined;
      if (coreName && NUM_TYPE_SET.has(coreName) && ce.arguments.length === 1) {
        const to = coreName as NumType;
        const arg = unwrapConstExpr(ce.arguments[0]!);
        const argLit = isSimpleLiteralExpr(arg);
        if (argLit) {
          const rawVal = parseLitValue(argLit.raw, argLit.negated, argLit.isBigInt);
          const inRangeExact =
            checkNumericLiteralRange(to, argLit.raw, argLit.negated, argLit.isBigInt) === undefined ||
            (!argLit.isBigInt &&
              isBigIntNum(to) &&
              typeof rawVal === "number" &&
              Number.isInteger(rawVal) &&
              checkNumericLiteralRange(to, `${BigInt(rawVal)}n`, false, true) === undefined) ||
            (argLit.isBigInt &&
              !isBigIntNum(to) &&
              !isFloatNum(to) &&
              typeof rawVal === "bigint" &&
              checkNumericLiteralRange(to, rawVal < 0n ? `${-rawVal}` : `${rawVal}`, rawVal < 0n, false) === undefined);
          if (inRangeExact) {
            const coerced = isBigIntNum(to)
              ? typeof rawVal === "bigint"
                ? rawVal
                : BigInt(rawVal)
              : to === "f32"
                ? Math.fround(Number(rawVal))
                : Number(rawVal);
            return finish({ k: "lit", ty: numT(to), value: coerced });
          }
          const srcTy: StrictType = argLit.isBigInt
            ? typeof rawVal === "bigint" && rawVal > I64_MAX
              ? numT("u64")
              : numT("i64")
            : F64_T;
          const castExpr: IrExpr = {
            k: "cast",
            ty: numT(to),
            from: srcTy,
            to,
            expr: { k: "lit", ty: srcTy, value: rawVal },
            checked: true,
            pos: usePos,
          };
          return finish(castExpr);
        }
        const innerVal = this.lowerModuleConstExpr(arg, undefined, out, seen, usePos);
        const checked = !(innerVal.ty.k === "num" && innerVal.ty.name === to);
        const castExpr: IrExpr = {
          k: "cast",
          ty: numT(to),
          from: innerVal.ty,
          to,
          expr: innerVal,
          checked,
          pos: usePos,
        };
        return finish(castExpr);
      }
    }
    if (init.kind === SyntaxKind.ObjectLiteralExpression) {
      const ol = init as ts.ObjectLiteralExpression;
      const innerTy = ty?.k === "option" ? ty.inner : ty;
      const targetRec =
        innerTy?.k === "record"
          ? innerTy
          : innerTy?.k === "taggedUnion"
            ? (() => {
                for (const p of ol.properties) {
                  if (p.kind === SyntaxKind.PropertyAssignment && getStaticPropName(p.name) === "kind") {
                    const vInner = unwrapConstExpr((p as ts.PropertyAssignment).initializer);
                    if (vInner.kind === SyntaxKind.StringLiteral) {
                      const vr = innerTy.variants.find((v) => v.tag === (vInner as ts.StringLiteral).text);
                      if (vr) return { k: "record" as const, fields: vr.fields, ownedStruct: false };
                    }
                  }
                }
                return undefined;
              })()
            : undefined;
      const fields: { readonly name: string; readonly value: IrExpr }[] = [];
      for (const prop of ol.properties) {
        if (prop.kind === SyntaxKind.PropertyAssignment) {
          const pa = prop as ts.PropertyAssignment;
          const name = getStaticPropName(pa.name)!;
          const fTy = targetRec?.fields.find((f) => f.name === name)?.type;
          fields.push({ name, value: this.lowerModuleConstExpr(pa.initializer, fTy, out, seen, usePos) });
        } else if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
          const sp = prop as ts.ShorthandPropertyAssignment;
          const name = (sp.name as ts.Identifier).text;
          const fTy = targetRec?.fields.find((f) => f.name === name)?.type;
          fields.push({ name, value: this.lowerModuleConstExpr(sp.name, fTy, out, seen, usePos) });
        }
      }
      fields.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const recTy: StrictType =
        targetRec ?? {
          k: "record",
          fields: fields.map((f) => ({ name: f.name, type: f.value.ty, readonly: true })),
          ownedStruct: false,
        };
      return finish({ k: "recordLit", ty: recTy, fields });
    }
    throw new Error(`ir-lower: unsupported module constant initializer at ${this.sf.fileName}:${usePos.line}`);
  }

  private lowerModuleConst(
    id: ts.Identifier,
    ty: StrictType | undefined,
    out: IrStmt[],
    seen = new Set<ts.VariableDeclaration>(),
    usePos: IrPos = this.pos(id),
  ): IrExpr {
    const sym = this.host.getSymbolAtLocation(id);
    const resolved = sym ? this.host.resolveAliased(sym) : undefined;
    const vd = resolved?.declarations
      .map((d) => d.resolve())
      .find((d): d is ts.VariableDeclaration => d?.kind === SyntaxKind.VariableDeclaration);
    if (!vd?.initializer || seen.has(vd)) {
      throw new Error(`ir-lower: unlowerable module constant '${id.text}' at ${this.sf.fileName}:${usePos.line}`);
    }
    const ownTy = this.moduleConstTypes.get(vd) ?? ty;
    seen.add(vd);
    try {
      const val = this.lowerModuleConstExpr(vd.initializer, ownTy, out, seen, usePos);
      return ty ? this.coerceExpr(val, ty, out) : val;
    } finally {
      seen.delete(vd);
    }
  }

  private lowerExpr(
    node: Node,
    move: boolean,
    want: StrictType | undefined,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr {
    const inner = unwrapParens(node);
    const ty = this.exprTy(inner);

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
      return { k: "lit", ty: litTy, value, range: this.range(inner) };
    }

    switch (inner.kind) {
      case SyntaxKind.TrueKeyword:
        return { k: "lit", ty: BOOL_T, value: true, range: this.range(inner) };
      case SyntaxKind.FalseKeyword:
        return { k: "lit", ty: BOOL_T, value: false, range: this.range(inner) };
      case SyntaxKind.NullKeyword:
        return { k: "lit", ty: NULL_T, value: null };
      case SyntaxKind.StringLiteral:
      case SyntaxKind.NoSubstitutionTemplateLiteral:
        return { k: "lit", ty, value: (inner as ts.StringLiteral).text };

      case SyntaxKind.Identifier: {
        const id = inner as ts.Identifier;
        if (id.text === "undefined") return { k: "lit", ty: UNDEF_T, value: undefined };
        const cConst = this.body.cConstReads.get(inner) ?? this.body.cConstReads.get(node);
        if (cConst) {
          return { k: "cConst", ty: cConst.type, cName: cConst.name, pos: this.pos(id) };
        }
        const slot = this.lookupSlot(id.text);
        if (!slot) return this.lowerModuleConst(id, ty, out);

        // Check if variable was narrowed from `option(T)` to `null`/`undefined` or to `T`!
        const baseTy = unwrapBorrow(slot.ty);
        if (baseTy.k === "option") {
          if (ty.k === "null" || ty.k === "undefined") {
            return { k: "lit", ty, value: ty.k === "null" ? null : undefined };
          }
          if (ty.k !== "option" && ty.k !== "error") {
            const shouldMove = move && isOwnedStrictType(slot.ty);
            if (shouldMove) this.liveOwned.delete(slot.id);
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
          this.liveOwned.delete(slot.id);
          return { k: "move", ty: slot.ty, slot: slot.id };
        }
        return { k: "var", ty: slot.ty, slot: slot.id };
      }

      case SyntaxKind.PrefixUnaryExpression: {
        const un = inner as ts.PrefixUnaryExpression;
        if (un.operator === SyntaxKind.PlusPlusToken || un.operator === SyntaxKind.MinusMinusToken) {
          return this.lowerIncDec(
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
        const operand = this.lowerExpr(un.operand, false, op === "!" ? BOOL_T : ty, out, deferred);
        const checked = op === "-" && ty.k === "num" && isSignedIntNum(ty.name);
        return { k: "un", ty, op, expr: operand, checked, pos: this.pos(un), range: this.range(un) };
      }

      case SyntaxKind.PostfixUnaryExpression: {
        const un = inner as ts.PostfixUnaryExpression;
        return this.lowerIncDec(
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
        return this.lowerBinaryExpr(inner as ts.BinaryExpression, move, want, out, deferred);

      case SyntaxKind.ConditionalExpression: {
        const ce = inner as ts.ConditionalExpression;
        const cond = this.lowerExpr(ce.condition, false, BOOL_T, out, deferred);
        const resTy =
          want && want.k !== "error" && (ty.k === "error" || isAssignableStrictType(ty, want)) ? want : ty;

        const preLive = new Set(this.liveOwned);
        const branchMove = move || isOwnedStrictType(resTy);
        const tOut: IrStmt[] = [];
        const tDef: IrDropStmt[] = [];
        const tExpr = this.coerceExpr(this.lowerExpr(ce.whenTrue, branchMove, resTy, tOut, tDef), resTy, tOut);
        const tLive = new Set(this.liveOwned);

        this.liveOwned = new Set(preLive);
        const fOut: IrStmt[] = [];
        const fDef: IrDropStmt[] = [];
        const fExpr = this.coerceExpr(this.lowerExpr(ce.whenFalse, branchMove, resTy, fOut, fDef), resTy, fOut);
        const fLive = new Set(this.liveOwned);

        const merged = new Set<IrSlotId>();
        for (const id of tLive) merged.add(id);
        for (const id of fLive) merged.add(id);
        this.liveOwned = merged;

        if (tOut.length === 0 && fOut.length === 0 && tDef.length === 0 && fDef.length === 0 && !isOwnedStrictType(resTy)) {
          return { k: "cond", ty: resTy, cond, then: tExpr, else: fExpr, range: this.range(ce) };
        }

        const tmp = this.allocSlot("__cond", resTy, false, false);
        out.push({ k: "let", slot: tmp.id, ty: resTy });
        const thenBranch: IrStmt[] = [...tOut, { k: "assign", slot: tmp.id, ty: resTy, value: tExpr }];
        this.flushDeferredDrops(tDef, thenBranch);
        const elseBranch: IrStmt[] = [...fOut, { k: "assign", slot: tmp.id, ty: resTy, value: fExpr }];
        this.flushDeferredDrops(fDef, elseBranch);
        out.push({
          k: "if",
          cond,
          then: thenBranch,
          else: elseBranch,
          range: { start: this.pos(ce), end: this.range(ce.condition).end },
        });
        if (move && isOwnedStrictType(resTy)) {
          this.liveOwned.delete(tmp.id);
          return { k: "move", ty: resTy, slot: tmp.id };
        }
        if (isOwnedStrictType(resTy)) {
          deferred.push({ k: "drop", slot: tmp.id, ty: resTy });
          this.liveOwned.delete(tmp.id);
        }
        return { k: "var", ty: resTy, slot: tmp.id };
      }

      case SyntaxKind.PropertyAccessExpression:
        return this.lowerPropAccess(inner as ts.PropertyAccessExpression, move, out, deferred);

      case SyntaxKind.ObjectLiteralExpression:
        return this.lowerObjectLiteral(inner as ts.ObjectLiteralExpression, ty, false, out, deferred);

      case SyntaxKind.CallExpression:
        return this.lowerCallExpr(inner as ts.CallExpression, want, out, deferred);

      case SyntaxKind.SatisfiesExpression:
        return this.lowerExpr((inner as ts.SatisfiesExpression).expression, move, want, out, deferred);

      case SyntaxKind.VoidExpression: {
        const lowered = this.lowerExpr((inner as ts.VoidExpression).expression, false, undefined, out, deferred);
        if (!isPlaceExpr(lowered) && isOwnedStrictType(lowered.ty)) {
          const tmp = this.allocSlot("__discard", lowered.ty, false, false);
          out.push({ k: "let", slot: tmp.id, ty: tmp.ty, init: lowered });
          out.push({ k: "drop", slot: tmp.id, ty: tmp.ty });
          this.liveOwned.delete(tmp.id);
        } else if (!this.isCheapPureExpr(lowered)) {
          out.push({ k: "expr", expr: lowered });
        }
        return { k: "lit", ty: VOID_T, value: undefined };
      }

      default:
        return { k: "lit", ty: VOID_T, value: undefined };
    }
  }

  private lowerBinaryExpr(
    bin: ts.BinaryExpression,
    move: boolean,
    want: StrictType | undefined,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr {
    const op = bin.operatorToken.kind;
    if (op >= SyntaxKind.FirstAssignment && op <= SyntaxKind.LastAssignment) {
      return this.lowerAssignment(bin, move, out, deferred);
    }

    // Nullish coalescing `a ?? b`
    if (op === SyntaxKind.QuestionQuestionToken) {
      const ty = this.exprTy(bin);
      const resTy =
        want && want.k !== "error" && (ty.k === "error" || isAssignableStrictType(ty, want)) ? want : ty;
      const coalMove = move || isOwnedStrictType(resTy) || isOwnedStrictType(this.exprTy(bin.left));
      const lhsExpr = this.lowerExpr(bin.left, coalMove, undefined, out, deferred);
      if (lhsExpr.ty.k === "never") return lhsExpr;
      if (lhsExpr.ty.k === "null" || lhsExpr.ty.k === "undefined") {
        if (!this.isCheapPureExpr(lhsExpr)) out.push({ k: "expr", expr: lhsExpr });
        return this.coerceExpr(
          this.lowerExpr(bin.right, move || isOwnedStrictType(resTy), resTy, out, deferred),
          resTy,
          out,
        );
      }
      if (lhsExpr.ty.k !== "option") {
        return this.coerceExpr(lhsExpr, resTy, out);
      }
      const optSlot = this.allocSlot("__opt", lhsExpr.ty, false, false);
      out.push({ k: "let", slot: optSlot.id, ty: lhsExpr.ty, init: lhsExpr });

      const preLive = new Set(this.liveOwned);
      const rhsStmts: IrStmt[] = [];
      const rhsDef: IrDropStmt[] = [];
      const rhsExpr = this.coerceExpr(
        this.lowerExpr(bin.right, coalMove, resTy, rhsStmts, rhsDef),
        resTy,
        rhsStmts,
      );
      const afterRhs = new Set(this.liveOwned);
      const merged = new Set<IrSlotId>(preLive);
      for (const id of afterRhs) merged.add(id);
      this.liveOwned = merged;

      const resSlot = this.allocSlot("__coal", resTy, false, false);
      out.push({ k: "let", slot: resSlot.id, ty: resTy });

      const optOwned = isOwnedStrictType(lhsExpr.ty);
      const optRef: IrExpr = optOwned
        ? { k: "move", ty: lhsExpr.ty, slot: optSlot.id }
        : { k: "var", ty: lhsExpr.ty, slot: optSlot.id };
      const thenStmts: IrStmt[] = [];
      const someVal: IrExpr =
        resTy.k === "option"
          ? this.coerceExpr(optRef, resTy, thenStmts)
          : this.coerceExpr(
              { k: "optionUnwrap", ty: lhsExpr.ty.inner, target: optRef },
              resTy,
              thenStmts,
            );
      thenStmts.push({ k: "assign", slot: resSlot.id, ty: resTy, value: someVal });

      const elseStmts: IrStmt[] = [...rhsStmts, { k: "assign", slot: resSlot.id, ty: resTy, value: rhsExpr }];
      this.flushDeferredDrops(rhsDef, elseStmts);
      out.push({
        k: "if",
        cond: { k: "optionIsSome", ty: BOOL_T, target: { k: "var", ty: lhsExpr.ty, slot: optSlot.id } },
        then: thenStmts,
        else: elseStmts,
      });
      if (optOwned) this.liveOwned.delete(optSlot.id);

      if (move && isOwnedStrictType(resTy)) {
        this.liveOwned.delete(resSlot.id);
        return { k: "move", ty: resTy, slot: resSlot.id };
      }
      if (isOwnedStrictType(resTy)) {
        deferred.push({ k: "drop", slot: resSlot.id, ty: resTy });
        this.liveOwned.delete(resSlot.id);
      }
      return { k: "var", ty: resTy, slot: resSlot.id };
    }

    // Short-circuit `&&` / `||`
    if (op === SyntaxKind.AmpersandAmpersandToken || op === SyntaxKind.BarBarToken) {
      const irOp = op === SyntaxKind.AmpersandAmpersandToken ? "&&" : "||";
      const left = this.lowerExpr(bin.left, false, BOOL_T, out, deferred);
      const preLive = new Set(this.liveOwned);
      const rOut: IrStmt[] = [];
      const rDef: IrDropStmt[] = [];
      const right = this.lowerExpr(bin.right, false, BOOL_T, rOut, rDef);
      for (const id of preLive) this.liveOwned.add(id);

      if (rOut.length === 0 && rDef.length === 0) {
        return { k: "bin", ty: BOOL_T, op: irOp, left, right, checked: false, pos: this.pos(bin), range: this.range(bin) };
      }
      const tmp = this.allocSlot("__log", BOOL_T, false, false);
      out.push({ k: "let", slot: tmp.id, ty: BOOL_T, init: left });
      const cur: IrExpr = { k: "var", ty: BOOL_T, slot: tmp.id };
      const thenBranch: IrStmt[] = [...rOut, { k: "assign", slot: tmp.id, ty: BOOL_T, value: right }];
      this.flushDeferredDrops(rDef, thenBranch);
      out.push({
        k: "if",
        cond: irOp === "&&" ? cur : { k: "un", ty: BOOL_T, op: "!", expr: cur, checked: false, pos: this.pos(bin) },
        then: thenBranch,
      });
      return cur;
    }

    // Strict equality: `opt === undefined/null`, `res.kind === "ok"/"err"`, option comparisons, and aligned scalar equality.
    if (op === SyntaxKind.EqualsEqualsEqualsToken || op === SyntaxKind.ExclamationEqualsEqualsToken) {
      const isEq = op === SyntaxKind.EqualsEqualsEqualsToken;
      const optCheck = this.tryLowerOptionNullishCmp(bin.left, bin.right, isEq, bin, out, deferred) ??
        this.tryLowerOptionNullishCmp(bin.right, bin.left, isEq, bin, out, deferred);
      if (optCheck) return optCheck;

      const resCheck = this.tryLowerResultKindCmp(bin.left, bin.right, isEq, bin, out, deferred) ??
        this.tryLowerResultKindCmp(bin.right, bin.left, isEq, bin, out, deferred);
      if (resCheck) return resCheck;

      let left = this.lowerExpr(bin.left, false, undefined, out, deferred);
      const rightWant =
        left.ty.k === "num"
          ? left.ty
          : left.ty.k === "option" && left.ty.inner.k === "num"
            ? left.ty.inner
            : undefined;
      const rOut: IrStmt[] = [];
      const right = this.lowerExpr(bin.right, false, rightWant, rOut, deferred);
      if (rOut.length > 0 || this.mayMutateState(right)) {
        left = this.snapshotCopy(left, out, "__lhs");
      }
      out.push(...rOut);
      return this.lowerEqualityExpr(left, right, isEq, this.pos(bin), out, this.range(bin));
    }

    const irOp = mapBinOp(op)!;
    const resTy = this.exprTy(bin);
    let left = this.lowerExpr(bin.left, false, undefined, out, deferred);
    const rOut: IrStmt[] = [];
    const right = this.lowerExpr(bin.right, false, left.ty, rOut, deferred);
    if (rOut.length > 0 || this.mayMutateState(right)) {
      left = this.snapshotCopy(left, out, "__lhs");
    }
    out.push(...rOut);
    return {
      k: "bin",
      ty: resTy,
      op: irOp,
      left,
      right,
      checked: isCheckedBinOp(irOp, left.ty),
      pos: this.pos(bin),
      range: this.range(bin),
    };
  }

  private lowerScalarEq(l: IrExpr, r: IrExpr, isEq: boolean, pos: IrPos, out: IrStmt[], range?: IrRange): IrExpr {
    let left = l;
    let right = r;
    const preserveSideEffects = (): void => {
      if (!this.isCheapPureExpr(left)) out.push({ k: "expr", expr: left });
      if (!this.isCheapPureExpr(right)) out.push({ k: "expr", expr: right });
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
      right = this.coerceExpr(right, left.ty, out);
    } else if (left.ty.k === "strLit" && right.ty.k === "strLitUnion") {
      if (!right.ty.values.includes(left.ty.value)) {
        preserveSideEffects();
        return { k: "lit", ty: BOOL_T, value: !isEq };
      }
      left = this.coerceExpr(left, right.ty, out);
    } else if (left.ty.k === "strLitUnion" && right.ty.k === "strLitUnion" && !sameStrictType(left.ty, right.ty)) {
      const merged = strLitUnionT([...left.ty.values, ...right.ty.values]);
      left = this.coerceExpr(left, merged, out);
      right = this.coerceExpr(right, merged, out);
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

  private lowerEqualityExpr(
    left: IrExpr,
    right: IrExpr,
    isEq: boolean,
    pos: IrPos,
    out: IrStmt[],
    range?: IrRange,
  ): IrExpr {
    const isNullish = (t: StrictType): boolean => t.k === "null" || t.k === "undefined";
    if (isNullish(left.ty) && isNullish(right.ty)) {
      if (!this.isCheapPureExpr(left)) out.push({ k: "expr", expr: left });
      if (!this.isCheapPureExpr(right)) out.push({ k: "expr", expr: right });
      return { k: "lit", ty: BOOL_T, value: (left.ty.k === right.ty.k) === isEq };
    }
    if (left.ty.k === "option" && isNullish(right.ty)) {
      if (left.ty.nullish !== right.ty.k) {
        if (!this.isCheapPureExpr(left)) out.push({ k: "expr", expr: left });
        return { k: "lit", ty: BOOL_T, value: !isEq };
      }
      const isSome: IrExpr = { k: "optionIsSome", ty: BOOL_T, target: left };
      return isEq ? { k: "un", ty: BOOL_T, op: "!", expr: isSome, checked: false, pos } : isSome;
    }
    if (right.ty.k === "option" && isNullish(left.ty)) {
      if (right.ty.nullish !== left.ty.k) {
        if (!this.isCheapPureExpr(right)) out.push({ k: "expr", expr: right });
        return { k: "lit", ty: BOOL_T, value: !isEq };
      }
      const isSome: IrExpr = { k: "optionIsSome", ty: BOOL_T, target: right };
      return isEq ? { k: "un", ty: BOOL_T, op: "!", expr: isSome, checked: false, pos } : isSome;
    }
    if (left.ty.k === "option" && right.ty.k === "option") {
      const lRef = this.materializeCopy(left, out, "__eq_l");
      const rRef = this.materializeCopy(right, out, "__eq_r");
      const lSome: IrExpr = { k: "optionIsSome", ty: BOOL_T, target: lRef };
      const rSome: IrExpr = { k: "optionIsSome", ty: BOOL_T, target: rRef };
      const sameNullish = left.ty.nullish === right.ty.nullish;
      const valCmp = this.lowerScalarEq(
        { k: "optionUnwrap", ty: left.ty.inner, target: lRef },
        { k: "optionUnwrap", ty: right.ty.inner, target: rRef },
        isEq,
        pos,
        out,
      );
      if (isEq) {
        if (sameNullish) {
          return {
            k: "bin",
            ty: BOOL_T,
            op: "&&",
            left: { k: "bin", ty: BOOL_T, op: "===", left: lSome, right: rSome, checked: false, pos },
            right: {
              k: "bin",
              ty: BOOL_T,
              op: "||",
              left: { k: "un", ty: BOOL_T, op: "!", expr: lSome, checked: false, pos },
              right: valCmp,
              checked: false,
              pos,
            },
            checked: false,
            pos,
          };
        }
        return {
          k: "bin",
          ty: BOOL_T,
          op: "&&",
          left: { k: "bin", ty: BOOL_T, op: "&&", left: lSome, right: rSome, checked: false, pos },
          right: valCmp,
          checked: false,
          pos,
        };
      }
      if (sameNullish) {
        return {
          k: "bin",
          ty: BOOL_T,
          op: "||",
          left: { k: "bin", ty: BOOL_T, op: "!==", left: lSome, right: rSome, checked: false, pos },
          right: { k: "bin", ty: BOOL_T, op: "&&", left: lSome, right: valCmp, checked: false, pos },
          checked: false,
          pos,
        };
      }
      return {
        k: "bin",
        ty: BOOL_T,
        op: "||",
        left: {
          k: "bin",
          ty: BOOL_T,
          op: "||",
          left: { k: "un", ty: BOOL_T, op: "!", expr: lSome, checked: false, pos },
          right: { k: "un", ty: BOOL_T, op: "!", expr: rSome, checked: false, pos },
          checked: false,
          pos,
        },
        right: valCmp,
        checked: false,
        pos,
      };
    }
    if (left.ty.k === "option" || right.ty.k === "option") {
      const lRef = this.materializeCopy(left, out, "__eq_l");
      const rRef = this.materializeCopy(right, out, "__eq_r");
      const optRef = left.ty.k === "option" ? lRef : rRef;
      const valRef = left.ty.k === "option" ? rRef : lRef;
      const optInner = optRef.ty.k === "option" ? optRef.ty.inner : optRef.ty;
      const isSome: IrExpr = { k: "optionIsSome", ty: BOOL_T, target: optRef };
      const valCmp = this.lowerScalarEq(
        { k: "optionUnwrap", ty: optInner, target: optRef },
        valRef,
        isEq,
        pos,
        out,
      );
      return isEq
        ? { k: "bin", ty: BOOL_T, op: "&&", left: isSome, right: valCmp, checked: false, pos }
        : {
            k: "bin",
            ty: BOOL_T,
            op: "||",
            left: { k: "un", ty: BOOL_T, op: "!", expr: isSome, checked: false, pos },
            right: valCmp,
            checked: false,
            pos,
          };
    }
    return this.lowerScalarEq(left, right, isEq, pos, out, range);
  }

  private tryLowerOptionNullishCmp(
    optNode: Node,
    nullishNode: Node,
    isEq: boolean,
    bin: ts.BinaryExpression,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr | undefined {
    const nn = unwrapParens(nullishNode);
    const nullishKind: "null" | "undefined" | undefined =
      nn.kind === SyntaxKind.NullKeyword
        ? "null"
        : nn.kind === SyntaxKind.Identifier && (nn as ts.Identifier).text === "undefined"
          ? "undefined"
          : undefined;
    if (!nullishKind) return undefined;
    const optInner = unwrapParens(optNode);
    const slot =
      optInner.kind === SyntaxKind.Identifier ? this.lookupSlot((optInner as ts.Identifier).text) : undefined;
    const slotTy = slot ? unwrapBorrow(slot.ty) : undefined;
    const exprOptTy = unwrapBorrow(this.exprTy(optInner));
    const optTy =
      slotTy?.k === "option" ? slotTy : exprOptTy.k === "option" ? exprOptTy : undefined;
    if (!optTy || optTy.k !== "option") return undefined;
    const target: IrExpr =
      slot && slotTy?.k === "option"
        ? { k: "var", ty: slot.ty, slot: slot.id }
        : this.lowerReceiver(optInner, out, deferred);
    if (optTy.nullish !== nullishKind) {
      if (!this.isCheapPureExpr(target)) out.push({ k: "expr", expr: target });
      return { k: "lit", ty: BOOL_T, value: !isEq };
    }
    const isSome: IrExpr = { k: "optionIsSome", ty: BOOL_T, target };
    return isEq ? { k: "un", ty: BOOL_T, op: "!", expr: isSome, checked: false, pos: this.pos(bin) } : isSome;
  }

  private tryLowerResultKindCmp(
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
      base.kind === SyntaxKind.Identifier ? this.lookupSlot((base as ts.Identifier).text) : undefined;
    const slotIsDirectResult = baseSlot !== undefined && unwrapBorrow(baseSlot.ty).k === "result";
    const exprIsResult = unwrapBorrow(this.exprTy(base)).k === "result";
    if (!slotIsDirectResult && !exprIsResult) return undefined;
    const target: IrExpr = slotIsDirectResult
      ? { k: "var", ty: baseSlot!.ty, slot: baseSlot!.id }
      : this.lowerReceiver(base, out, deferred);
    const isOk: IrExpr = { k: "resultIsOk", ty: BOOL_T, target };
    const wantOk = (tag === "ok") === isEq;
    return wantOk ? isOk : { k: "un", ty: BOOL_T, op: "!", expr: isOk, checked: false, pos: this.pos(bin) };
  }

  private lowerPropAccess(
    pa: ts.PropertyAccessExpression,
    move: boolean,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr {
    const base = unwrapParens(pa.expression);
    const prop = pa.name.text;
    const ty = this.exprTy(pa);

    if (isAmbientDefaultLibIdInHost(this.host, base, "Math") && ALLOWED_MATH_CONSTS.has(prop)) {
      return { k: "lit", ty: F64_T, value: MATH_CONST_VALUES[prop]! };
    }
    if (isAmbientDefaultLibIdInHost(this.host, base, "Number") && ALLOWED_NUMBER_CONSTS.has(prop)) {
      return { k: "lit", ty: F64_T, value: NUMBER_CONST_VALUES[prop]! };
    }

    const baseSlot =
      base.kind === SyntaxKind.Identifier ? this.lookupSlot((base as ts.Identifier).text) : undefined;
    const baseExprTy = unwrapBorrow(this.exprTy(base));
    let baseUnderlying = unwrapBorrow(baseSlot ? baseSlot.ty : baseExprTy);
    if (
      baseUnderlying.k === "option" &&
      baseExprTy.k !== "option" &&
      baseExprTy.k !== "null" &&
      baseExprTy.k !== "undefined" &&
      baseExprTy.k !== "error"
    ) {
      baseUnderlying = unwrapBorrow(baseUnderlying.inner);
    }

    if (baseUnderlying.k === "vec" && (prop === "length" || prop === "capacity")) {
      const target = this.lowerReceiver(base, out, deferred);
      return { k: "containerProp", ty: USIZE_T, target, prop };
    }
    if ((baseUnderlying.k === "slice" || baseUnderlying.k === "arenaBuf") && prop === "length") {
      const target = this.lowerReceiver(base, out, deferred);
      return { k: "containerProp", ty: USIZE_T, target, prop: "length" };
    }
    if (baseUnderlying.k === "pool" && (prop === "length" || prop === "capacity")) {
      const target = this.lowerReceiver(base, out, deferred);
      return { k: "containerProp", ty: USIZE_T, target, prop };
    }
    if (
      baseUnderlying.k === "arena" &&
      (prop === "capacity" || prop === "used" || prop === "remaining")
    ) {
      const target = this.lowerReceiver(base, out, deferred);
      return { k: "containerProp", ty: USIZE_T, target, prop };
    }
    if ((baseUnderlying.k === "ringTx" || baseUnderlying.k === "ringRx") && prop === "capacity") {
      const target = this.lowerReceiver(base, out, deferred);
      return { k: "containerProp", ty: USIZE_T, target, prop: "capacity" };
    }

    // Result payload/kind access
    if (baseUnderlying.k === "result") {
      if (prop === "kind") {
        const target = this.lowerReceiver(base, out, deferred);
        return { k: "taggedKind", ty, target };
      }
      if (prop === "value" || prop === "error") {
        const shouldMove = move && isOwnedStrictType(ty);
        const target = shouldMove
          ? this.lowerExpr(base, true, undefined, out, deferred)
          : this.lowerReceiver(base, out, deferred);
        return prop === "value"
          ? { k: "resultUnwrapOk", ty, target }
          : { k: "resultUnwrapErr", ty, target };
      }
    }

    // Tagged union kind or variant/shared field access
    if (baseUnderlying.k === "taggedUnion") {
      const target = this.lowerReceiver(base, out, deferred);
      if (prop === "kind") return { k: "taggedKind", ty, target };
      const narrowed = baseExprTy;
      if (narrowed.k === "record") {
        const kindField = narrowed.fields.find((f) => f.name === "kind");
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
        const baseRef = this.materializeCopy(target, out, "__tu");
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
              pos: this.pos(pa),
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
      ? this.lowerExpr(base, true, undefined, out, deferred)
      : this.lowerReceiver(base, out, deferred);
    return { k: "fieldGet", ty, target, field: prop, pos: this.pos(pa) };
  }

  private lowerObjectLiteral(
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
      const tmp = this.allocSlot("__fld", f.value.ty, false, false);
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
      const val = this.coerceExpr(
        this.lowerExpr(e.exprNode, asOwnedStruct, e.fTy, fOut, deferred),
        e.fTy,
        fOut,
      );
      if (fOut.length > 0 || this.mayMutateState(val) || val.ty.k === "never") {
        for (let prev = 0; prev < fields.length; prev++) {
          materializeField(prev);
        }
      } else if (!isAlreadySorted && this.mayTrapOrMutate(val)) {
        // Materialize any earlier source field that will sort AFTER `e.name` and can also trap/allocate/call.
        for (let prev = 0; prev < fields.length; prev++) {
          if (fields[prev]!.name > e.name && this.mayTrapOrMutate(fields[prev]!.value)) {
            materializeField(prev);
          }
        }
      }
      out.push(...fOut);
      if (val.ty.k === "never") {
        for (const id of ownedTemps) this.liveOwned.delete(id);
        return val;
      }
      fields.push({ name: e.name, value: val, materialized: false });
    }
    for (const id of ownedTemps) this.liveOwned.delete(id);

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
      return { k: "ownedStructCreate", ty, fields: finalFields, pos: this.pos(ol) };
    }
    return { k: "recordLit", ty, fields: finalFields };
  }

  private lowerCallExpr(
    call: ts.CallExpression,
    want: StrictType | undefined,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr {
    const callee = unwrapParens(call.expression);
    const ty = this.exprTy(call);
    const pos = this.pos(call);

    // 1. `@triad/core` functions: numeric casts, divTrunc/rem/wrap*, cfn, cCallRt
    const coreName =
      callee.kind === SyntaxKind.Identifier || callee.kind === SyntaxKind.PropertyAccessExpression
        ? this.resolveCoreName(callee)
        : undefined;

    // 0. C FFI calls: direct `c_fn(ffi, ...)` or `cCallRt(c_fn, ...)`
    const cfnDecl = this.body.cFnCallTargets.get(call);
    if (cfnDecl) {
      const viaCCallRt = coreName === "cCallRt";
      if (!viaCCallRt) {
        const ffiNever = this.lowerCapArg(call.arguments[0], FFI_T, out, deferred);
        if (ffiNever) return ffiNever;
      }
      const cParams = cfnDecl.params.slice(1);
      const args: IrExpr[] = [];
      for (let i = 1; i < call.arguments.length; i++) {
        const pTy = cParams[i - 1];
        const aOut: IrStmt[] = [];
        const expr = this.coerceExpr(
          this.lowerExpr(call.arguments[i]!, false, pTy, aOut, deferred),
          pTy,
          aOut,
        );
        if (aOut.length > 0 || this.mayMutateState(expr) || expr.ty.k === "never") {
          for (let prev = 0; prev < args.length; prev++) {
            args[prev] = this.snapshotCopy(args[prev]!, out, "__carg");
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
        const targetFn = this.body.cfnTargets.get(call);
        if (!targetFn) return { k: "lit", ty: VOID_T, value: undefined };
        const monoKey = formatMonoKey(targetFn);
        const irName = this.finalIrNameByKey.get(monoKey) ?? targetFn.name?.text ?? "anon";
        const wrapperName = this.cfnWrapperNameByIrName.get(irName) ?? `triad_cfn_${irName}`;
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
      if (NUM_TYPE_SET.has(coreName)) {
        const to = coreName as NumType;
        const arg = call.arguments[0]!;
        const argLit = isSimpleLiteralExpr(arg);
        const litWant =
          argLit?.isBigInt &&
          (to === "i64" || to === "u64") &&
          checkNumericLiteralRange(to, argLit.raw, argLit.negated, true) === undefined
            ? numT(to)
            : undefined;
        const innerArg = this.lowerExpr(arg, false, litWant, out, deferred);
        const checked = !(innerArg.ty.k === "num" && innerArg.ty.name === to);
        const castTy = innerArg.ty.k === "never" ? NEVER_T : numT(to);
        return { k: "cast", ty: castTy, from: innerArg.ty, to, expr: innerArg, checked, pos, range: this.range(call) };
      }
      if (STRICT_ONLY_ARITH_FNS.has(coreName)) {
        const op = coreName as "divTrunc" | "rem" | "wrapAdd" | "wrapSub" | "wrapMul";
        const argWant = ty.k === "num" ? ty : want?.k === "num" ? want : undefined;
        let left = this.lowerExpr(call.arguments[0]!, false, argWant, out, deferred);
        const rOut: IrStmt[] = [];
        const right = this.lowerExpr(
          call.arguments[1]!,
          false,
          left.ty.k === "num" ? left.ty : argWant,
          rOut,
          deferred,
        );
        if (rOut.length > 0 || this.mayMutateState(right)) {
          left = this.snapshotCopy(left, out, "__lhs");
        }
        out.push(...rOut);
        const checked = op === "divTrunc" || op === "rem";
        const binTy = left.ty.k === "never" || right.ty.k === "never" ? NEVER_T : left.ty;
        return { k: "bin", ty: binTy, op, left, right, checked, pos, range: this.range(call) };
      }
    }

    // 2. PropertyAccess calls: static ctors, Math/Number, user namespace calls, container methods
    if (callee.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = callee as ts.PropertyAccessExpression;
      const recvNode = unwrapParens(pa.expression);
      const method = pa.name.text;

      // 2a. `@triad/core` static constructors
      const coreRecv =
        recvNode.kind === SyntaxKind.Identifier || recvNode.kind === SyntaxKind.PropertyAccessExpression
          ? this.resolveCoreName(recvNode)
          : undefined;
      if (coreRecv === "Vec" && method === "create") {
        const allocNever = this.lowerCapArg(call.arguments[0], ALLOC_T, out, deferred);
        if (allocNever) return allocNever;
        const cap = this.lowerExpr(call.arguments[1]!, false, USIZE_T, out, deferred);
        return { k: "vecCreate", ty, cap, pos };
      }
      if (coreRecv === "Vec" && method === "filled") {
        const allocNever = this.lowerCapArg(call.arguments[0], ALLOC_T, out, deferred);
        if (allocNever) return allocNever;
        let len = this.lowerExpr(call.arguments[1]!, false, USIZE_T, out, deferred);
        const elemTy = ty.k === "vec" ? ty.elem : undefined;
        const vOut: IrStmt[] = [];
        const value = this.coerceExpr(
          this.lowerExpr(call.arguments[2]!, false, elemTy, vOut, deferred),
          elemTy,
          vOut,
        );
        if (vOut.length > 0 || this.mayMutateState(value)) {
          len = this.snapshotCopy(len, out, "__arg");
        }
        out.push(...vOut);
        return { k: "vecFilled", ty, len, value, pos };
      }
      if (coreRecv === "Pool" && method === "create") {
        const allocNever = this.lowerCapArg(call.arguments[0], ALLOC_T, out, deferred);
        if (allocNever) return allocNever;
        const cap = this.lowerExpr(call.arguments[1]!, false, USIZE_T, out, deferred);
        return { k: "poolCreate", ty, cap, pos };
      }
      if (coreRecv === "Arena" && method === "create") {
        const allocNever = this.lowerCapArg(call.arguments[0], ALLOC_T, out, deferred);
        if (allocNever) return allocNever;
        const bytes = this.lowerExpr(call.arguments[1]!, false, USIZE_T, out, deferred);
        return { k: "arenaCreate", ty, bytes, pos };
      }
      if (coreRecv === "Ring" && method === "create") {
        const allocNever = this.lowerCapArg(call.arguments[0], ALLOC_T, out, deferred);
        if (allocNever) return allocNever;
        const cap = this.lowerExpr(call.arguments[1]!, false, USIZE_T, out, deferred);
        return { k: "ringCreate", ty, cap, pos };
      }
      if (coreRecv === "OwnedStruct" && method === "create") {
        const arg = unwrapParens(call.arguments[0]!);
        if (arg.kind === SyntaxKind.ObjectLiteralExpression) {
          return this.lowerObjectLiteral(arg as ts.ObjectLiteralExpression, ty, true, out, deferred);
        }
        const argTy = this.exprTy(arg);
        const isPlainRecArg = ty.k === "record" && ty.ownedStruct && argTy.k === "record" && !argTy.ownedStruct;
        const argWant = isPlainRecArg ? { ...ty, ownedStruct: false } : ty;
        const val = this.lowerExpr(arg, !isPlainRecArg, argWant, out, deferred);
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
        const baseRef = this.materializeCopy(val, out, "__os");
        const srcFields = val.ty.k === "record" ? val.ty.fields : undefined;
        const fields = recFields.map((f) => {
          const sf = srcFields?.find((x) => x.name === f.name);
          const rawGet: IrExpr = { k: "fieldGet", ty: sf?.type ?? f.type, target: baseRef, field: f.name };
          return { name: f.name, value: this.coerceExpr(rawGet, f.type, out) };
        });
        return { k: "ownedStructCreate", ty, fields, pos };
      }
      if (coreRecv === "Result" && (method === "ok" || method === "err")) {
        const resTy = want?.k === "result" ? want : ty;
        const payloadWant =
          resTy.k === "result" ? (method === "ok" ? resTy.ok : resTy.err) : undefined;
        const arg = call.arguments[0];
        const rawVal: IrExpr = arg
          ? this.lowerExpr(arg, true, payloadWant, out, deferred)
          : { k: "lit", ty: VOID_T, value: undefined };
        const val = this.coerceExpr(rawVal, payloadWant, out);
        return method === "ok"
          ? { k: "resultOk", ty: resTy, value: val }
          : { k: "resultErr", ty: resTy, error: val };
      }
      if (coreRecv === "Ptr") {
        if (method === "box") {
          const allocNever = this.lowerCapArg(call.arguments[0], ALLOC_T, out, deferred);
          if (allocNever) return allocNever;
          const valTy = ty.k === "ptr" ? ty.inner : undefined;
          const value = this.coerceExpr(
            this.lowerExpr(call.arguments[1]!, true, valTy, out, deferred),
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
          const targetTy = this.body.ptrSizeOfTargets.get(call) ?? ERR_T;
          return { k: "ptrSizeOf", ty: USIZE_T, targetTy, pos };
        }
      }
      if (coreRecv === "CHandle" && method === "create") {
        const ptrWant = ty.k === "chandle" ? ptrT(ty.inner) : undefined;
        const ptr = this.coerceExpr(
          this.lowerExpr(call.arguments[0]!, false, ptrWant, out, deferred),
          ptrWant,
          out,
        );
        if (ptr.ty.k === "never") return ptr;
        return { k: "cHandleCreate", ty, ptr };
      }

      // 2b. Math.* and Number.*
      if (isAmbientDefaultLibIdInHost(this.host, recvNode, "Math")) {
        if (ALLOWED_MATH_UNARY.has(method) || method === "fround" || ALLOWED_MATH_VARIADIC.has(method)) {
          const args: IrExpr[] = [];
          for (const a of call.arguments) {
            const aOut: IrStmt[] = [];
            const expr = this.lowerExpr(a, false, F64_T, aOut, deferred);
            if (aOut.length > 0 || this.mayMutateState(expr)) {
              for (let prev = 0; prev < args.length; prev++) {
                args[prev] = this.snapshotCopy(args[prev]!, out, "__arg");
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
      if (isAmbientDefaultLibIdInHost(this.host, recvNode, "Number") && ALLOWED_NUMBER_PREDS.has(method)) {
        const args = call.arguments.map((a) => this.lowerExpr(a, false, F64_T, out, deferred));
        return { k: "math", ty: BOOL_T, op: method as IrMathOp, args };
      }

      // 2c. User namespace call (`ns.helper(...)`)
      const userTarget = this.body.callTargets.get(call);
      if (userTarget) {
        return this.lowerUserCall(call, userTarget, out, deferred);
      }

      // 2d. Resource / Ptr / CHandle / Container methods (value-returning and void mutating)
      const recvTy = unwrapBorrow(this.exprTy(recvNode));
      if (recvTy.k === "resource") {
        const resSlot =
          recvNode.kind === SyntaxKind.Identifier
            ? this.lookupSlot((recvNode as ts.Identifier).text)
            : undefined;
        if (resSlot) {
          if (method === "borrow") {
            return { k: "resourceBorrow", ty: recvTy.inner, slot: resSlot.id };
          }
          if (method === "get") {
            return { k: "resourceGet", ty: recvTy.inner, slot: resSlot.id };
          }
          if (method === "take") {
            this.liveOwned.delete(resSlot.id);
            return { k: "resourceTake", ty: recvTy.inner, slot: resSlot.id };
          }
        }
      }
      let target = this.lowerReceiver(recvNode, out, deferred);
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
          const value = this.coerceExpr(
            this.lowerExpr(call.arguments[0]!, false, recvTy.inner, vOut, deferred),
            recvTy.inner,
            vOut,
          );
          if (vOut.length > 0 || this.mayMutateState(value)) {
            target = this.snapshotCopy(target, out, "__ptr");
          }
          out.push(...vOut);
          if (value.ty.k === "never") return value;
          out.push({ k: "ptrWrite", target, value, pos, range: this.range(call) });
          return { k: "lit", ty: VOID_T, value: undefined };
        }
        if (method === "offset") {
          const cOut: IrStmt[] = [];
          const count = this.lowerExpr(call.arguments[0]!, false, USIZE_T, cOut, deferred);
          if (cOut.length > 0 || this.mayMutateState(count)) {
            target = this.snapshotCopy(target, out, "__ptr");
          }
          out.push(...cOut);
          if (count.ty.k === "never") return count;
          return { k: "ptrOffset", ty, target, count, pos };
        }
        if (method === "slice") {
          const lOut: IrStmt[] = [];
          const len = this.lowerExpr(call.arguments[0]!, false, USIZE_T, lOut, deferred);
          if (lOut.length > 0 || this.mayMutateState(len)) {
            target = this.snapshotCopy(target, out, "__ptr");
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
      const voidRes = this.lowerMutatingContainerMethod(recvTy, target, method, call, pos, out, deferred);
      if (voidRes) return voidRes;
      if (recvTy.k === "vec" || recvTy.k === "slice") {
        const isVec = recvTy.k === "vec";
        if (method === "get") {
          const iOut: IrStmt[] = [];
          const index = this.lowerExpr(call.arguments[0]!, false, USIZE_T, iOut, deferred);
          if (iOut.length > 0 || this.mayMutateState(index)) {
            target = this.snapshotSlice(target, out);
          }
          out.push(...iOut);
          return { k: "sliceGet", ty: recvTy.elem, target, index, isVec, checked: true, pos, range: this.range(call) };
        }
        if (method === "borrowSlice") {
          const sOut: IrStmt[] = [];
          let start = this.lowerExpr(call.arguments[0]!, false, USIZE_T, sOut, deferred);
          if (sOut.length > 0 || this.mayMutateState(start)) {
            target = this.snapshotSlice(target, out);
          }
          out.push(...sOut);
          const eOut: IrStmt[] = [];
          const end = this.lowerExpr(call.arguments[1]!, false, USIZE_T, eOut, deferred);
          if (eOut.length > 0 || this.mayMutateState(end)) {
            target = this.snapshotSlice(target, out);
            start = this.snapshotCopy(start, out, "__arg");
          }
          out.push(...eOut);
          return { k: "borrowSlice", ty, target, start, end, isVec, checked: true, pos, range: this.range(call) };
        }
        if (isVec && method === "pop") {
          return { k: "vecPop", ty, target, pos };
        }
        if (isVec && method === "tryPush") {
          const value = this.coerceExpr(
            this.lowerExpr(call.arguments[0]!, false, recvTy.elem, out, deferred),
            recvTy.elem,
            out,
          );
          return { k: "vecTryPush", ty: BOOL_T, target, value };
        }
        if (isVec && method === "swapRemove") {
          const index = this.lowerExpr(call.arguments[0]!, false, USIZE_T, out, deferred);
          return { k: "vecSwapRemove", ty: recvTy.elem, target, index, checked: true, pos, range: this.range(call) };
        }
      }
      if (recvTy.k === "pool") {
        if (method === "insert") {
          const value = this.coerceExpr(
            this.lowerExpr(call.arguments[0]!, false, recvTy.elem, out, deferred),
            recvTy.elem,
            out,
          );
          return { k: "poolInsert", ty, target, value, pos };
        }
        if (method === "get") {
          const handle = this.lowerExpr(call.arguments[0]!, false, undefined, out, deferred);
          return { k: "poolGet", ty: recvTy.elem, target, handle, pos };
        }
        if (method === "remove") {
          const handle = this.lowerExpr(call.arguments[0]!, false, undefined, out, deferred);
          return { k: "poolRemove", ty: recvTy.elem, target, handle, pos };
        }
        if (method === "has") {
          const handle = this.lowerExpr(call.arguments[0]!, false, undefined, out, deferred);
          return { k: "poolHas", ty: BOOL_T, target, handle };
        }
        if (method === "firstHandle") {
          return { k: "poolFirstHandle", ty, target };
        }
        if (method === "nextHandle") {
          const handle = this.lowerExpr(call.arguments[0]!, false, undefined, out, deferred);
          return { k: "poolNextHandle", ty, target, handle, pos };
        }
      }
      if (recvTy.k === "arena") {
        if (method === "alloc") {
          let len = this.lowerExpr(call.arguments[0]!, false, USIZE_T, out, deferred);
          const elemTy = ty.k === "option" && ty.inner.k === "arenaBuf" ? ty.inner.elem : undefined;
          const iOut: IrStmt[] = [];
          const init = this.coerceExpr(
            this.lowerExpr(call.arguments[1]!, false, elemTy, iOut, deferred),
            elemTy,
            iOut,
          );
          if (iOut.length > 0 || this.mayMutateState(init)) {
            len = this.snapshotCopy(len, out, "__arg");
          }
          out.push(...iOut);
          return { k: "arenaAlloc", ty, target, len, init, pos };
        }
        if (method === "view") {
          const buf = this.lowerExpr(call.arguments[0]!, false, undefined, out, deferred);
          return { k: "arenaView", ty, target, buf, pos };
        }
        if (method === "mark") {
          return { k: "arenaMark", ty, target };
        }
      }
      if (recvTy.k === "ringTx" && method === "push") {
        const vOut: IrStmt[] = [];
        const rawVal = this.lowerExpr(call.arguments[0]!, false, recvTy.elem, vOut, deferred);
        const value = this.coerceExpr(rawVal, recvTy.elem, vOut);
        out.push(...vOut);
        return { k: "ringPush", ty: BOOL_T, target, value };
      }
      if (recvTy.k === "ringRx" && method === "pop") {
        return { k: "ringPop", ty, target };
      }
    }

    // 3. Direct user function call
    const userTarget = this.body.callTargets.get(call);
    if (userTarget) {
      return this.lowerUserCall(call, userTarget, out, deferred);
    }

    return { k: "lit", ty: VOID_T, value: undefined };
  }

  private lowerCapArg(
    arg: ts.Expression | undefined,
    capTy: StrictType,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr | undefined {
    if (!arg) return undefined;
    const lowered = this.lowerExpr(arg, false, capTy, out, deferred);
    if (lowered.ty.k === "never") return lowered;
    if (!this.isCheapPureExpr(lowered)) {
      out.push({ k: "expr", expr: lowered });
    }
    return undefined;
  }

  private lowerMutatingContainerMethod(
    recvTy: StrictType,
    target: IrExpr,
    method: string,
    call: ts.CallExpression,
    pos: IrPos,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr | undefined {
    if (recvTy.k === "vec" && method === "push") {
      const value = this.coerceExpr(
        this.lowerExpr(call.arguments[0]!, false, recvTy.elem, out, deferred),
        recvTy.elem,
        out,
      );
      out.push({ k: "vecPush", target, value, pos, range: this.range(call) });
      return { k: "lit", ty: VOID_T, value: undefined };
    }
    if (recvTy.k === "vec" && method === "reserve") {
      const minCap = this.lowerExpr(call.arguments[0]!, false, USIZE_T, out, deferred);
      out.push({ k: "vecReserve", target, minCap, pos, range: this.range(call) });
      return { k: "lit", ty: VOID_T, value: undefined };
    }
    if (recvTy.k === "vec" && method === "extendFromSlice") {
      const sOut: IrStmt[] = [];
      const src = this.lowerReceiver(call.arguments[0]!, sOut, deferred);
      out.push(...sOut);
      if (src.ty.k === "never") return src;
      const srcIsVec = unwrapBorrow(src.ty).k === "vec";
      out.push({ k: "vecExtendFromSlice", target, src, srcIsVec, pos, range: this.range(call) });
      return { k: "lit", ty: VOID_T, value: undefined };
    }
    if (recvTy.k === "vec" && method === "clear") {
      out.push({ k: "vecClear", target, range: this.range(call) });
      return { k: "lit", ty: VOID_T, value: undefined };
    }
    if ((recvTy.k === "vec" || recvTy.k === "slice") && method === "set") {
      const iOut: IrStmt[] = [];
      let index = this.lowerExpr(call.arguments[0]!, false, USIZE_T, iOut, deferred);
      if (iOut.length > 0 || this.mayMutateState(index)) {
        target = this.snapshotSlice(target, out);
      }
      out.push(...iOut);
      const vOut: IrStmt[] = [];
      const value = this.coerceExpr(
        this.lowerExpr(call.arguments[1]!, false, recvTy.elem, vOut, deferred),
        recvTy.elem,
        vOut,
      );
      if (vOut.length > 0 || this.mayMutateState(value)) {
        target = this.snapshotSlice(target, out);
        index = this.snapshotCopy(index, out, "__arg");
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
        range: this.range(call),
      });
      return { k: "lit", ty: VOID_T, value: undefined };
    }
    if ((recvTy.k === "vec" || recvTy.k === "slice") && method === "fill") {
      const vOut: IrStmt[] = [];
      const value = this.coerceExpr(
        this.lowerExpr(call.arguments[0]!, false, recvTy.elem, vOut, deferred),
        recvTy.elem,
        vOut,
      );
      if (vOut.length > 0 || this.mayMutateState(value)) {
        target = this.snapshotSlice(target, out);
      }
      out.push(...vOut);
      out.push({ k: "sliceFill", target, value, isVec: recvTy.k === "vec", range: this.range(call) });
      return { k: "lit", ty: VOID_T, value: undefined };
    }
    if ((recvTy.k === "vec" || recvTy.k === "slice") && method === "copyFrom") {
      const sOut: IrStmt[] = [];
      const src = this.lowerReceiver(call.arguments[0]!, sOut, deferred);
      if (sOut.length > 0 || this.mayMutateState(src)) {
        target = this.snapshotSlice(target, out);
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
        range: this.range(call),
      });
      return { k: "lit", ty: VOID_T, value: undefined };
    }
    if (recvTy.k === "pool" && method === "set") {
      let handle = this.lowerExpr(call.arguments[0]!, false, undefined, out, deferred);
      const vOut: IrStmt[] = [];
      const value = this.coerceExpr(
        this.lowerExpr(call.arguments[1]!, false, recvTy.elem, vOut, deferred),
        recvTy.elem,
        vOut,
      );
      if (vOut.length > 0 || this.mayMutateState(value)) {
        handle = this.snapshotCopy(handle, out, "__arg");
      }
      out.push(...vOut);
      out.push({ k: "poolSet", target, handle, value, pos, range: this.range(call) });
      return { k: "lit", ty: VOID_T, value: undefined };
    }
    if (recvTy.k === "pool" && method === "clear") {
      out.push({ k: "poolClear", target, range: this.range(call) });
      return { k: "lit", ty: VOID_T, value: undefined };
    }
    if (recvTy.k === "arena" && method === "reset") {
      out.push({ k: "arenaReset", target, range: this.range(call) });
      return { k: "lit", ty: VOID_T, value: undefined };
    }
    if (recvTy.k === "arena" && method === "rewind") {
      const mark = this.lowerExpr(call.arguments[0]!, false, undefined, out, deferred);
      out.push({ k: "arenaRewind", target, mark, pos, range: this.range(call) });
      return { k: "lit", ty: VOID_T, value: undefined };
    }
    return undefined;
  }

  private lowerUserCall(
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
      const expr = this.coerceExpr(
        this.lowerExpr(argNode, mode === "move", pTy, aOut, deferred),
        mode === "ref" || mode === "mut" ? undefined : pTy,
        aOut,
      );
      if (aOut.length > 0 || this.mayMutateState(expr) || expr.ty.k === "never") {
        for (let prev = 0; prev < args.length; prev++) {
          const pa = args[prev]!;
          if (pa.mode === "copy" && !isOwnedStrictType(pa.expr.ty)) {
            args[prev] = { ...pa, expr: this.snapshotCopy(pa.expr, out, "__arg") };
          } else if (
            pa.mode === "move" &&
            pa.expr.k !== "optionNone" &&
            pa.expr.ty.k !== "never" &&
            !(pa.expr.k === "move" && ownedTemps.has(pa.expr.slot))
          ) {
            const tmp = this.allocSlot("__arg", pa.expr.ty, false, false);
            out.push({ k: "let", slot: tmp.id, ty: pa.expr.ty, init: pa.expr });
            if (isOwnedStrictType(pa.expr.ty)) {
              ownedTemps.add(tmp.id);
              args[prev] = { ...pa, expr: { k: "move", ty: pa.expr.ty, slot: tmp.id } };
            } else {
              args[prev] = { ...pa, expr: { k: "var", ty: pa.expr.ty, slot: tmp.id } };
            }
          } else if (pa.mode === "ref" || pa.mode === "mut") {
            args[prev] = { ...pa, expr: this.snapshotSlice(pa.expr, out) };
          }
        }
      }
      out.push(...aOut);
      if (expr.ty.k === "never") {
        for (const id of ownedTemps) this.liveOwned.delete(id);
        return expr;
      }
      const unwrappedParam = pTy ? unwrapBorrow(pTy) : undefined;
      const unwrappedArg = unwrapBorrow(expr.ty);
      const asSlice = unwrappedParam?.k === "slice" && unwrappedArg.k === "vec";
      args.push({ expr, mode, asSlice });
    }
    for (const id of ownedTemps) this.liveOwned.delete(id);

    const rawGroups = this.body.sliceGroups.get(call);
    const sliceOverlapGroups: IrSliceOverlapGroup[] | undefined = rawGroups?.map((g) =>
      g.map((entry) => ({
        argIndex: entry.argIndex,
        mut: entry.mut,
        pos: this.pos(entry.anchorNode),
      })),
    );

    return {
      k: "call",
      ty: target.concreteRet,
      fn: this.finalIrNameByKey.get(target.monoKey) ?? target.irName,
      args,
      ...(sliceOverlapGroups && sliceOverlapGroups.length > 0 ? { sliceOverlapGroups } : {}),
      pos: this.pos(call),
      range: this.range(call),
    };
  }
}

function collectExportedTopFnDecls(sf: SourceFile): Set<ts.FunctionDeclaration> {
  const exportedNames = new Set<string>();
  const exportedDecls = new Set<ts.FunctionDeclaration>();
  for (const stmt of sf.statements) {
    if (stmt.kind === SyntaxKind.FunctionDeclaration) {
      const fn = stmt as ts.FunctionDeclaration;
      const isExp = !!fn.modifiers?.some((m) => m.kind === SyntaxKind.ExportKeyword);
      if (isExp) {
        exportedDecls.add(fn);
        if (fn.name) exportedNames.add(fn.name.text);
      }
    } else if (stmt.kind === SyntaxKind.ExportDeclaration) {
      const ed = stmt as ts.ExportDeclaration;
      if (!ed.isTypeOnly && !ed.moduleSpecifier && ed.exportClause?.kind === SyntaxKind.NamedExports) {
        for (const el of (ed.exportClause as ts.NamedExports).elements) {
          if (!el.isTypeOnly) {
            exportedNames.add((el.propertyName ?? el.name).text);
          }
        }
      }
    } else if (stmt.kind === SyntaxKind.ExportAssignment) {
      const ea = stmt as ts.ExportAssignment;
      const expr = unwrapParens(ea.expression);
      if (expr.kind === SyntaxKind.Identifier) {
        exportedNames.add((expr as ts.Identifier).text);
      }
    }
  }
  for (const stmt of sf.statements) {
    if (stmt.kind === SyntaxKind.FunctionDeclaration) {
      const fn = stmt as ts.FunctionDeclaration;
      if (fn.name && exportedNames.has(fn.name.text)) {
        exportedDecls.add(fn);
      }
    }
  }
  return exportedDecls;
}

/** Lowers all valid concrete strict/rt functions across multiple checked files (and reachable cross-file callees) into a single 1-TU `IrModule`. */
function lowerCheckedProgramToIrInner(
  entries: readonly { readonly host: TsProjectHost; readonly strict: StrictCheckResult }[],
  extDiagnostics?: Diagnostic[],
): IrModule {
  const bodiesByKey = new Map<string, CheckedFnBody>();
  const sourceEntryByKey = new Map<string, { readonly host: TsProjectHost; readonly strict: StrictCheckResult }>();
  const finalIrNameByKey = new Map<string, string>();
  const usedIrNames = new Set<string>();
  const queue: CheckedFnBody[] = [];
  const externalCache = new Map<string, { readonly host: TsProjectHost; readonly strict: StrictCheckResult }>();

  const allocUniqueIrName = (key: string, preferred: string): string => {
    const existing = finalIrNameByKey.get(key);
    if (existing) return existing;
    let candidate = preferred;
    let suffix = 2;
    while (usedIrNames.has(candidate)) {
      candidate = `${preferred}_${suffix++}`;
    }
    usedIrNames.add(candidate);
    finalIrNameByKey.set(key, candidate);
    return candidate;
  };

  const enqueue = (
    body: CheckedFnBody,
    entry: { readonly host: TsProjectHost; readonly strict: StrictCheckResult },
    preferredIrName?: string,
  ): void => {
    if (body.isTemplate || entry.strict.errorFns.has(body.fnDecl) || bodiesByKey.has(body.key)) return;
    bodiesByKey.set(body.key, body);
    sourceEntryByKey.set(body.key, entry);
    allocUniqueIrName(body.key, preferredIrName ?? body.irName);
    queue.push(body);
  };

  const discoverBody = (
    monoKey: string,
    fnDecl: ts.FunctionDeclaration,
    callerEntry: { readonly host: TsProjectHost; readonly strict: StrictCheckResult },
    preferredIrName?: string,
  ): void => {
    if (bodiesByKey.has(monoKey)) return;
    // Check caller's own StrictCheckResult first (cross-file generic monomorphizations live there!).
    const localMatch = callerEntry.strict.checkedBodies.find((b) => b.key === monoKey);
    if (localMatch) {
      enqueue(localMatch, callerEntry, preferredIrName ?? localMatch.irName);
      return;
    }
    const targetSf = getSourceFileOf(fnDecl);
    if (!targetSf) return;
    const realTarget = safeRealpath(targetSf.fileName);
    let extEntry = externalCache.get(realTarget);
    if (!extEntry) {
      const extChecked = checkLoadedSourceFileWithStrict(callerEntry.host, targetSf.fileName);
      if (extDiagnostics && extChecked.result.diagnostics.length > 0) {
        extDiagnostics.push(...extChecked.result.diagnostics);
      }
      extEntry = { host: callerEntry.host, strict: extChecked.strict };
      externalCache.set(realTarget, extEntry);
    }
    const match = extEntry.strict.checkedBodies.find((b) => b.key === monoKey);
    if (match) enqueue(match, extEntry, preferredIrName ?? match.irName);
  };

  // Pre-seed externalCache with each checked file's own entry (avoids re-checking files in multi-file graph).
  for (const entry of entries) {
    externalCache.set(entry.strict.file, entry);
  }

  for (const entry of entries) {
    for (const b of entry.strict.checkedBodies) enqueue(b, entry);
  }
  for (const entry of entries) {
    for (const target of entry.strict.managedCallTargets.values()) {
      discoverBody(target.monoKey, target.fnDecl, entry, target.irName);
    }
    for (const rk of entry.strict.rtAudioKernels.values()) {
      discoverBody(formatMonoKey(rk.fnDecl), rk.fnDecl, entry);
    }
    for (const refDecl of entry.strict.managedStrictFnRefs) {
      discoverBody(formatMonoKey(refDecl), refDecl, entry);
    }
  }

  // Phase 1: BFS-discover all reachable cross-file callees (including transitive cross-file generic monomorphizations,
  // Resource cleanup functions, and cfn trampoline targets) and assign globally unique IR names before lowering any body.
  let cursor = 0;
  while (cursor < queue.length) {
    const body = queue[cursor++]!;
    const callerEntry = sourceEntryByKey.get(body.key) ?? entries[0]!;
    for (const target of body.callTargets.values()) {
      discoverBody(target.monoKey, target.fnDecl, callerEntry, target.irName);
    }
    for (const resInit of body.resourceInitCalls.values()) {
      discoverBody(formatMonoKey(resInit.cleanupFn), resInit.cleanupFn, callerEntry);
    }
    for (const cfnTarget of body.cfnTargets.values()) {
      discoverBody(formatMonoKey(cfnTarget), cfnTarget, callerEntry);
    }
  }

  // Collect deduplicated referenced C header specs and cfn callback trampoline metadata.
  const cSpecSet = new Set<string>();
  for (const entry of externalCache.values()) {
    for (const sp of entry.strict.importedCSpecs) cSpecSet.add(sp);
  }
  const cfnWrappers: IrCfnWrapper[] = [];
  const cfnWrapperNameByIrName = new Map<string, string>();
  for (const body of queue) {
    for (const cf of body.cFnCallTargets.values()) cSpecSet.add(cf.spec);
    for (const cc of body.cConstReads.values()) cSpecSet.add(cc.spec);
    for (const targetFn of body.cfnTargets.values()) {
      const monoKey = formatMonoKey(targetFn);
      const irName = finalIrNameByKey.get(monoKey);
      const targetBody = bodiesByKey.get(monoKey);
      if (!irName || !targetBody || cfnWrapperNameByIrName.has(irName)) continue;
      const wrapperName = `triad_cfn_${cfnWrappers.length}`;
      cfnWrapperNameByIrName.set(irName, wrapperName);
      const targetSf = getSourceFileOf(targetFn);
      cfnWrappers.push({
        irName,
        wrapperName,
        params: targetBody.params.map((p) => p.type),
        ret: targetBody.ret,
        file: targetSf ? safeRealpath(targetSf.fileName) : "",
      });
    }
  }
  const cSpecs: IrCSpecRef[] = [];
  for (const spec of [...cSpecSet].sort()) {
    const parsed = parseCSpec(spec);
    if (parsed) cSpecs.push({ spec, pkg: parsed.pkg, header: parsed.header });
  }

  const rtAudioKernels: IrRtAudioKernel[] = [];
  const seenRtKernelIds = new Set<string>();
  for (const entry of externalCache.values()) {
    for (const rk of entry.strict.rtAudioKernels.values()) {
      const irName = finalIrNameByKey.get(rk.monoKey);
      if (!irName || seenRtKernelIds.has(irName)) continue;
      seenRtKernelIds.add(irName);
      rtAudioKernels.push({
        id: irName,
        irName,
        stateTy: rk.stateTy,
        stateByMut: rk.stateByMut,
      });
    }
  }

  // Collect external-callability metadata so Stage 4B `prove --release` only strips `requires` on completely private IR callees.
  const managedCalledKeys = new Set<string>();
  const managedRefDecls = new Set<ts.FunctionDeclaration>();
  for (const entry of externalCache.values()) {
    for (const target of entry.strict.managedCallTargets.values()) {
      managedCalledKeys.add(target.monoKey);
    }
    for (const refDecl of entry.strict.managedStrictFnRefs) {
      managedRefDecls.add(refDecl);
    }
  }
  const resourceCleanupKeys = new Set<string>();
  for (const body of queue) {
    for (const resInit of body.resourceInitCalls.values()) {
      resourceCleanupKeys.add(formatMonoKey(resInit.cleanupFn));
    }
  }
  const exportedDeclsBySf = new Map<SourceFile, Set<ts.FunctionDeclaration>>();

  // Phase 2: Lower every discovered body using the finalized global IR name table and build fileExports map.
  const fns: IrFn[] = [];
  const fileExports = new Map<string, Map<string, string>>();
  for (const body of queue) {
    const entry = sourceEntryByKey.get(body.key) ?? entries[0]!;
    const irName = finalIrNameByKey.get(body.key) ?? body.irName;
    const bodySf = getSourceFileOf(body.fnDecl);
    let expDecls = bodySf ? exportedDeclsBySf.get(bodySf) : undefined;
    if (bodySf && !expDecls) {
      expDecls = collectExportedTopFnDecls(bodySf);
      exportedDeclsBySf.set(bodySf, expDecls);
    }
    const externallyCallable =
      (body.typeArgs.length === 0 &&
        (expDecls?.has(body.fnDecl) === true || managedRefDecls.has(body.fnDecl))) ||
      managedCalledKeys.has(body.key) ||
      cfnWrapperNameByIrName.has(irName) ||
      seenRtKernelIds.has(irName) ||
      resourceCleanupKeys.has(body.key);
    const fn = new FnLowerer(
      entry.host,
      body,
      finalIrNameByKey,
      cfnWrapperNameByIrName,
      entry.strict.moduleConstTypes,
      externallyCallable,
    ).lower();
    fns.push(fn);
    if (body.typeArgs.length === 0) {
      let byName = fileExports.get(fn.file);
      if (!byName) {
        byName = new Map<string, string>();
        fileExports.set(fn.file, byName);
      }
      byName.set(fn.sourceName, fn.name);
    }
  }

  return {
    fns,
    fileExports,
    irNameByKey: finalIrNameByKey,
    ...(cSpecs.length > 0 ? { cSpecs } : {}),
    ...(cfnWrappers.length > 0 ? { cfnWrappers } : {}),
    ...(rtAudioKernels.length > 0 ? { rtAudioKernels } : {}),
  };
}

/** Lowers all valid concrete strict/rt functions (and reachable cross-file callees) across a checked program into a 1-TU `IrModule`. */
export function lowerCheckedProgramToIr(
  entries: readonly { readonly host: TsProjectHost; readonly strict: StrictCheckResult }[],
): IrModule {
  return lowerCheckedProgramToIrInner(entries);
}

/** Checks and lowers a loaded source file's strict/rt functions to typed IR (omitting IR when diagnostics exist). */
function lowerLoadedSourceFileToIr(
  host: TsProjectHost,
  absFile: string,
): { readonly result: OverlayResult; readonly ir?: IrModule; readonly extDiagnostics: Diagnostic[] } {
  const { result, strict } = checkLoadedSourceFileWithStrict(host, absFile);
  if (result.diagnostics.length > 0) return { result, extDiagnostics: [] };
  const extDiagnostics: Diagnostic[] = [];
  const ir = lowerCheckedProgramToIrInner([{ host, strict }], extDiagnostics);
  return { result, ir, extDiagnostics };
}

/** Checks and lowers a multi-file TriadScript program graph into a single 1-TU typed `IrModule`. */
export function lowerProgramToIr(
  graphFiles: readonly string[],
  opts?: CheckOptions,
): {
  readonly diagnostics: Diagnostic[];
  readonly ir?: IrModule;
  readonly strictByFile: ReadonlyMap<string, StrictCheckResult>;
} {
  if (graphFiles.length === 0) {
    return {
      diagnostics: [],
      ir: { fns: [], fileExports: new Map(), irNameByKey: new Map() },
      strictByFile: new Map(),
    };
  }
  const ownSession = opts?.session === undefined;
  const session = opts?.session ?? createTsSession();
  try {
    const absFiles = [...new Set(graphFiles.map((f) => resolve(f)))];
    const checked = checkFilesWithStrict(absFiles, {
      session,
      ...(opts?.tsconfigPath ? { tsconfigPath: opts.tsconfigPath } : {}),
    });
    const diagnostics = dedupeDiagnostics(checked.diagnostics);
    if (diagnostics.some((d) => d.severity === "error")) {
      return { diagnostics, strictByFile: checked.strictByFile };
    }
    const entries = absFiles.map((f) => ({
      host: checked.hostsByFile.get(f)!,
      strict: checked.strictByFile.get(f)!,
    }));
    const extDiagnostics: Diagnostic[] = [];
    const ir = lowerCheckedProgramToIrInner(entries, extDiagnostics);
    if (extDiagnostics.length > 0) {
      const merged = dedupeDiagnostics([...diagnostics, ...extDiagnostics]);
      if (merged.some((d) => d.severity === "error")) {
        return { diagnostics: merged, strictByFile: checked.strictByFile };
      }
      return { diagnostics: merged, ir, strictByFile: checked.strictByFile };
    }
    return { diagnostics, ir, strictByFile: checked.strictByFile };
  } finally {
    if (ownSession) session.close();
  }
}

/** Checks and lowers a TriadScript file to typed IR (convenience API managing TsHostSession). */
export function lowerFileToIr(
  filePath: string,
  opts?: CheckOptions,
): { readonly diagnostics: Diagnostic[]; readonly ir?: IrModule } {
  const ownSession = opts?.session === undefined;
  const session = opts?.session ?? createTsSession();
  try {
    const absFile = resolve(filePath);
    const opened = session.openForFiles([absFile], opts?.tsconfigPath);
    const host = opened.hostsByFile.get(absFile)!;
    const { result, ir, extDiagnostics } = lowerLoadedSourceFileToIr(host, absFile);
    const diagnostics = dedupeDiagnostics([
      ...opened.configDiagnostics,
      ...result.diagnostics,
      ...extDiagnostics,
    ]);
    return diagnostics.length > 0 ? { diagnostics } : { diagnostics, ...(ir ? { ir } : {}) };
  } finally {
    if (ownSession) session.close();
  }
}
