// Shared types, state helpers, and ProverHost interface for prove-smt*.ts.
import type { Range } from "./diagnostics.ts";
import type {
  IrExpr,
  IrFn,
  IrLoopInvariant,
  IrPos,
  IrRange,
  IrSlot,
  IrSlotId,
  IrStmt,
} from "./ir.ts";
import type { StrictType } from "./strict-types.ts";

export type ObligationKind = "T001" | "T002" | "T003" | "T004" | "T005" | "T007" | "T009" | "T010";
export type ObligationStatus = "proved" | "failed" | "unknown" | "timeout";

export interface SymState {
  terminated: boolean;
  env: Map<string, string>;
  /** Keys whose binding is over-approximated due to unmodeled ops (floats, sliceGet values, bitwise, call returns, etc.). */
  inexact: Set<string>;
  /** Keys whose binding is over-approximated solely due to loop havoc (demotes non-T010 `sat` -> `unknown`, keeps T010 inductive checks `failed`). */
  havoced: Set<string>;
  assumptions: string[];
  modelVars: Map<string, string>;
  /** False once control flow / `requires` on this path depends on an over-approximated (inexact) condition. */
  pathExact: boolean;
  /** True once control flow / `requires` on this path depends on a loop-havoced value. */
  pathHavoced: boolean;
}

export const MAX_JOINED_LOOP_EXITS = 16;

export function parentPlacePath(p: string): string | undefined {
  const lastClose = p.lastIndexOf(")");
  const baseOffset = lastClose >= 0 ? lastClose + 1 : 0;
  const suffix = p.slice(baseOffset);
  const atIdx = suffix.lastIndexOf("@");
  if (atIdx >= 0) return p.slice(0, baseOffset + atIdx);
  const dotIdx = suffix.lastIndexOf(".");
  if (dotIdx >= 0) return p.slice(0, baseOffset + dotIdx);
  if (p.startsWith("optv(") && p.endsWith(")")) return p.slice(5, -1);
  if (p.startsWith("ok(") && p.endsWith(")")) return p.slice(3, -1);
  if (p.startsWith("err(") && p.endsWith(")")) return p.slice(4, -1);
  return undefined;
}

export function cloneState(s: SymState): SymState {
  return {
    terminated: s.terminated,
    env: new Map(s.env),
    inexact: new Set(s.inexact),
    havoced: new Set(s.havoced),
    assumptions: [...s.assumptions],
    modelVars: new Map(s.modelVars),
    pathExact: s.pathExact,
    pathHavoced: s.pathHavoced,
  };
}

export interface TermVal {
  readonly smt: string;
  readonly exact: boolean;
  readonly havoced?: boolean;
  readonly constVal?: bigint;
  readonly containerLen?: string;
  readonly containerLenExact?: boolean;
  readonly containerLenHavoced?: boolean;
  readonly optSome?: string;
  readonly optSomeExact?: boolean;
  readonly optSomeHavoced?: boolean;
  readonly optVal?: TermVal;
  readonly resOk?: string;
  readonly resOkExact?: boolean;
  readonly resOkHavoced?: boolean;
  readonly resOkVal?: TermVal;
  readonly resErrVal?: TermVal;
  readonly tag?: string;
  readonly tagExact?: boolean;
  readonly tagHavoced?: boolean;
  readonly fields?: ReadonlyMap<string, TermVal>;
}

export interface PendingObligation {
  readonly kind: ObligationKind;
  readonly label: string;
  readonly pathKey: string;
  readonly range: Range;
  readonly goal: string;
  readonly assumptions: readonly string[];
  readonly modelVars: ReadonlyMap<string, string>;
  readonly exact: boolean;
  readonly calleeName?: string;
}

export interface InternalNoMinDivQuery {
  readonly pathKey: string;
  readonly goal: string;
  readonly assumptions: readonly string[];
}

export interface ProverHost {
  readonly fn: IrFn;
  readonly fnByName: ReadonlyMap<string, IrFn>;
  readonly preamble: string[];
  readonly obligations: PendingObligation[];
  readonly internalNoMinDivQueries: InternalNoMinDivQuery[];
  nonLinear: boolean;
  slotById: Map<IrSlotId, IrSlot>;
  pathTypes: Map<string, StrictType>;
  pathDisplay: Map<string, string>;
  loopDepth: number;
  jumpFrames: { breaks: SymState[]; continues?: SymState[] }[];
  ensuresReturns: { readonly st: SymState; readonly val: TermVal }[] | undefined;
  contractContext: { readonly kind: "T004" | "T005" | "T010"; readonly label: string } | undefined;
  suppressObligations: boolean;
  tagId(s: string): bigint;
  fresh(sort: "Int" | "Bool", hint: string, bounds?: readonly [bigint, bigint]): string;
  freshScalar(ty: StrictType, hint: string): string;
  setEnv(
    st: SymState,
    key: string,
    sort: "Int" | "Bool",
    val: string,
    exact: boolean,
    havoced?: boolean,
  ): void;
  clearPathKeys(st: SymState, path: string): void;
  initPath(
    st: SymState,
    path: string,
    ty: StrictType,
    display: string,
    recordInModel: boolean,
    markHavoced?: boolean,
  ): void;
  bindPathFromVal(
    st: SymState,
    path: string,
    ty: StrictType,
    val: TermVal,
    display: string,
    recordInModel?: boolean,
  ): void;
  markPathInexact(st: SymState, path: string): void;
  readPathVal(st: Readonly<SymState>, path: string, ty: StrictType): TermVal;
  addObligation(
    kind: ObligationKind,
    label: string,
    pathKey: string,
    pos: IrPos,
    range: IrRange | undefined,
    st: SymState,
    goal: string,
    exact: boolean,
    havoced?: boolean,
    calleeName?: string,
  ): void;
  joinInto(
    target: SymState,
    thenSt: SymState,
    elseSt: SymState,
    condSmt: string,
    baseAssumpLen: number,
    condExact?: boolean,
    condHavoced?: boolean,
  ): void;
  mergeCondVals(c: TermVal, tv: TermVal, fv: TermVal, ty: StrictType): TermVal;
  containerLenOf(
    target: IrExpr,
    targetVal: TermVal,
    st: SymState,
  ): { readonly smt: string; readonly exact: boolean; readonly havoced: boolean };
  updateContainerLen(
    target: IrExpr,
    st: SymState,
    newLen: string,
    exact: boolean,
    havoced: boolean,
  ): void;
  allocFreshCalleeRet(ty: StrictType, hint: string): TermVal;
  withContractContext<T>(
    ctx: { readonly kind: "T004" | "T005" | "T010"; readonly label: string } | undefined,
    run: () => T,
  ): T;
  readonly suppressedObligationCount: number;
  withSuppressedObligations<T>(run: () => T): T;
  withIsolatedContractScope<T>(
    targetFn: IrFn,
    baseSt: SymState,
    bindings: readonly (readonly [IrSlotId, StrictType, TermVal, string])[],
    inheritBaseAssumptions: boolean,
    run: (cSt: SymState) => T,
  ): T;
  checkExpr(e: IrExpr, p: string, st: SymState): TermVal;
  checkStmt(s: IrStmt, p: string, st: SymState): void;
  checkStmts(stmts: readonly IrStmt[], prefix: string, st: SymState): void;
  checkLoop(
    s: Extract<IrStmt, { readonly k: "while" | "doWhile" | "for" }>,
    p: string,
    st: SymState,
  ): void;
  checkEnsuresAtReturn(retVal: TermVal | undefined, st: SymState): void;
  havocCallArgPaths(
    st: SymState,
    argRootPath: string,
    argRootTy: StrictType,
    targetPaths: readonly string[],
  ): void;
  havocModPaths(modPaths: ReadonlySet<string>, st: SymState, exactKeepPath?: string): void;
}
