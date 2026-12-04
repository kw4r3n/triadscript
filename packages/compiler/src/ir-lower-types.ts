// Shared types, pure IR/AST predicates, and FnLowererHost interface for ir-lower*.ts.
import type {
  IrBinOp,
  IrDropStmt,
  IrExpr,
  IrPos,
  IrRange,
  IrSlot,
  IrSlotId,
  IrStmt,
} from "./ir.ts";
import { someIrExpr } from "./ir-walk.ts";
import type { CheckedFnBody, ModuleConstValue } from "./strict-context.ts";
import { isFloatNum, unwrapBorrow, type StrictType } from "./strict-types.ts";
import { SyntaxKind, type Node, type SourceFile, type TsProjectHost, type ts } from "./ts-host.ts";
import type { TypeAnalyzer } from "./type-analysis.ts";

export interface ScopeEntry {
  readonly vars: Map<string, IrSlot>;
  readonly owned: IrSlot[];
}

export interface ControlTarget {
  readonly loop: boolean;
  readonly breakScopeStart: number;
  readonly continueScopeStart: number;
  readonly breakLives: Set<IrSlotId>[];
  readonly continueLives: Set<IrSlotId>[];
  readonly deadOnLoopEntry: ReadonlySet<IrSlotId>;
  readonly reassignedDead: ReadonlySet<IrSlotId>;
}

export interface FnLowererHost {
  readonly host: TsProjectHost;
  readonly ta: TypeAnalyzer;
  readonly body: CheckedFnBody;
  readonly finalIrNameByKey: ReadonlyMap<string, string>;
  readonly cfnWrapperNameByIrName: ReadonlyMap<string, string>;
  readonly moduleConstTypes: ReadonlyMap<ts.VariableDeclaration, StrictType>;
  readonly moduleConstValues: ReadonlyMap<ts.VariableDeclaration, ModuleConstValue>;
  readonly sf: SourceFile;
  liveOwned: Set<IrSlotId>;
  pos(n: Node): IrPos;
  range(n: Node): IrRange;
  exprTy(n: Node): StrictType;
  resolveCoreName(node: Node): string | undefined;
  allocSlot(name: string, ty: StrictType, isParam: boolean, trackInScope?: boolean): IrSlot;
  lookupSlot(name: string): IrSlot | undefined;
  materializeCopy(expr: IrExpr, out: IrStmt[], name?: string): IrExpr;
  snapshotCopy(expr: IrExpr, out: IrStmt[], name?: string): IrExpr;
  snapshotSlice(expr: IrExpr, out: IrStmt[]): IrExpr;
  coerceExpr(expr: IrExpr, targetTy: StrictType | undefined, out: IrStmt[]): IrExpr;
  lowerReceiver(node: Node, out: IrStmt[], deferredDrops: IrDropStmt[]): IrExpr;
  flushDeferredDrops(deferredDrops: IrDropStmt[], out: IrStmt[]): void;
  lowerExpr(
    node: Node,
    move: boolean,
    want: StrictType | undefined,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr;
  lowerIncDec(
    operand: Node,
    op: "+" | "-",
    isPostfix: boolean,
    needValue: boolean,
    node: Node,
    out: IrStmt[],
    deferred: IrDropStmt[],
    stmtRange?: IrRange,
  ): IrExpr;
  lowerAssignment(
    bin: ts.BinaryExpression,
    moveResult: boolean,
    out: IrStmt[],
    deferred: IrDropStmt[],
    stmtRange?: IrRange,
    needValue?: boolean,
  ): IrExpr;
  lowerObjectLiteral(
    ol: ts.ObjectLiteralExpression,
    ty: StrictType,
    asOwnedStruct: boolean,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr;
  lowerCallExpr(
    call: ts.CallExpression,
    want: StrictType | undefined,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr;
}

/** True iff `e` denotes an in-place projection of an existing slot/borrow (not a fresh owned rvalue temporary). */
export function isPlaceExpr(e: IrExpr): boolean {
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

export function mapBinOp(kind: SyntaxKind): IrBinOp | undefined {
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

export function isCheckedBinOp(op: IrBinOp, operandTy: StrictType): boolean {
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

/** True for cheap side-effect-free projections that can be read multiple times when no mutation intervenes. */
export function isCheapPureExpr(expr: IrExpr): boolean {
  if (expr.k === "var" || expr.k === "lit" || expr.k === "bytesLit" || expr.k === "ptrCstr") return true;
  if (expr.k === "optionUnwrap" || expr.k === "taggedKind") return isCheapPureExpr(expr.target);
  return false;
}

/** True if evaluating `expr` may mutate local/container state (requires snapshotting prior reads). */
export function mayMutateState(expr: IrExpr): boolean {
  return someIrExpr(
    expr,
    (e) =>
      e.k === "vecPop" ||
      e.k === "vecTryPush" ||
      e.k === "vecSwapRemove" ||
      e.k === "poolInsert" ||
      e.k === "poolRemove" ||
      e.k === "arenaAlloc" ||
      e.k === "arenaMark" ||
      e.k === "ringPush" ||
      e.k === "ringPop" ||
      e.k === "cCall" ||
      e.k === "ptrBox" ||
      e.k === "ptrUnbox" ||
      e.k === "resourceTake" ||
      (e.k === "call" && e.args.some((a) => a.mode === "mut")),
  );
}

/** True if evaluating `expr` may trap, allocate, mutate state, or call user code (order-sensitive). */
export function mayTrapOrMutate(expr: IrExpr): boolean {
  return someIrExpr(expr, (e) => {
    switch (e.k) {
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
        return e.ty.k === "num" && e.ty.name === "usize";
      case "fieldGet":
        return unwrapBorrow(e.target.ty).k === "cstruct" && e.ty.k === "num" && e.ty.name === "usize";
      case "un":
      case "cast":
      case "sliceGet":
      case "borrowSlice":
        return e.checked;
      case "bin":
        return (
          e.checked ||
          e.op === "divTrunc" ||
          e.op === "rem" ||
          e.op === "<<" ||
          e.op === ">>" ||
          e.op === ">>>"
        );
      default:
        return false;
    }
  });
}
