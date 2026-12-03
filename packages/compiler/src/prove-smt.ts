// Synchronous Typed-IR symbolic execution engine and SMT-LIB2 verification condition generator.
import type { Range } from "./diagnostics.ts";
import {
  extractExactFloatLit,
  type IrExpr,
  type IrFn,
  type IrLoopInvariant,
  type IrPos,
  type IrRange,
  type IrSlot,
  type IrSlotId,
  type IrStmt,
} from "./ir.ts";
import {
  INT_BOUNDS,
  MAX_U32,
  inBounds,
  intBoundOf,
  isCastFallible,
  isContainerType,
  isIntType,
  isStrTagType,
  rangeFromPos,
  smtInt,
  truncDivSmt,
  truncRemSmt,
  wrapBigIntToBound,
} from "./ir-rt-traps.ts";
import {
  collectModPathsFrom,
  envKeyMatchesPath,
  getFnModPaths,
  isMutatingNonSliceArg,
  pathIsInside,
  placePathOf,
  resolveCallArgModPaths,
  stmtsContainContinue,
  stmtsContainEarlyExit,
  synthesizeCountingAutoInvariants,
} from "./prove-loop.ts";
import { unwrapBorrow, type StrictType } from "./strict-types.ts";

export type ObligationKind = "T001" | "T002" | "T003" | "T004" | "T005" | "T007" | "T009" | "T010";
export type ObligationStatus = "proved" | "failed" | "unknown" | "timeout";

interface SymState {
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

const MAX_JOINED_LOOP_EXITS = 16;

function parentPlacePath(p: string): string | undefined {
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

function cloneState(s: SymState): SymState {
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

interface TermVal {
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

interface InternalNoMinDivQuery {
  readonly pathKey: string;
  readonly goal: string;
  readonly assumptions: readonly string[];
}

/** Synchronous symbolic executor generating SMT preamble and verification obligations for one `IrFn`. */
export class IrFnProver {
  readonly fn: IrFn;
  readonly fnByName: ReadonlyMap<string, IrFn>;
  readonly preamble: string[] = [];
  readonly obligations: PendingObligation[] = [];
  readonly internalNoMinDivQueries: InternalNoMinDivQuery[] = [];
  nonLinear = false;

  private vid = 0;
  private slotById = new Map<IrSlotId, IrSlot>();
  private readonly tagIds = new Map<string, bigint>();
  private keySort = new Map<string, "Int" | "Bool">();
  private pathTypes = new Map<string, StrictType>();
  private pathDisplay = new Map<string, string>();
  private loopDepth = 0;
  private jumpFrames: { breaks: SymState[]; continues?: SymState[] }[] = [];
  private ensuresReturns: { readonly st: SymState; readonly val: TermVal }[] | undefined;
  private contractContext: { readonly kind: "T004" | "T005" | "T010"; readonly label: string } | undefined;
  private suppressObligations = false;

  constructor(fn: IrFn, fnByName: ReadonlyMap<string, IrFn>) {
    this.fn = fn;
    this.fnByName = fnByName;
    for (const s of fn.slots) this.slotById.set(s.id, s);
  }

  private withContractContext<T>(
    ctx: { readonly kind: "T004" | "T005" | "T010"; readonly label: string } | undefined,
    run: () => T,
  ): T {
    const prev = this.contractContext;
    this.contractContext = ctx;
    try {
      return run();
    } finally {
      this.contractContext = prev;
    }
  }

  private withSuppressedObligations<T>(run: () => T): T {
    const prev = this.suppressObligations;
    this.suppressObligations = true;
    try {
      return run();
    } finally {
      this.suppressObligations = prev;
    }
  }

  private withIsolatedContractScope<T>(
    targetFn: IrFn,
    baseSt: SymState,
    bindings: readonly (readonly [IrSlotId, StrictType, TermVal, string])[],
    inheritBaseAssumptions: boolean,
    run: (cSt: SymState) => T,
  ): T {
    const prevSlots = this.slotById;
    const prevKeySort = this.keySort;
    const prevPathTypes = this.pathTypes;
    const prevPathDisplay = this.pathDisplay;
    this.slotById = new Map(targetFn.slots.map((sl) => [sl.id, sl]));
    this.keySort = new Map();
    this.pathTypes = new Map();
    this.pathDisplay = new Map();
    const cSt: SymState = {
      terminated: false,
      env: new Map(),
      inexact: new Set(),
      havoced: new Set(),
      assumptions: inheritBaseAssumptions ? [...baseSt.assumptions] : [],
      modelVars: new Map(baseSt.modelVars),
      pathExact: inheritBaseAssumptions ? baseSt.pathExact : true,
      pathHavoced: inheritBaseAssumptions ? baseSt.pathHavoced : false,
    };
    try {
      for (const [slotId, ty, val, name] of bindings) {
        this.bindPathFromVal(cSt, `s${slotId}`, ty, val, name, false);
      }
      return this.withSuppressedObligations(() => run(cSt));
    } finally {
      this.slotById = prevSlots;
      this.keySort = prevKeySort;
      this.pathTypes = prevPathTypes;
      this.pathDisplay = prevPathDisplay;
    }
  }

  private tagId(s: string): bigint {
    let id = this.tagIds.get(s);
    if (id === undefined) {
      id = BigInt(this.tagIds.size + 1);
      this.tagIds.set(s, id);
    }
    return id;
  }

  private fresh(sort: "Int" | "Bool", hint: string, bounds?: readonly [bigint, bigint]): string {
    const clean = hint.replace(/[^a-zA-Z0-9_]/g, "_") || "v";
    const name = `${clean}_${++this.vid}`;
    this.preamble.push(`(declare-const ${name} ${sort})`);
    if (bounds && sort === "Int") {
      this.preamble.push(`(assert ${inBounds(name, bounds[0], bounds[1])})`);
    }
    return name;
  }

  private freshScalar(ty: StrictType, hint: string): string {
    const u = unwrapBorrow(ty);
    const b = intBoundOf(u);
    if (b) return this.fresh("Int", hint, [b.lo, b.hi]);
    if (u.k === "bool") return this.fresh("Bool", hint);
    if (u.k === "strLit") return smtInt(this.tagId(u.value));
    if (u.k === "strLitUnion") {
      const sym = this.fresh("Int", hint);
      const eqs = u.values.map((v) => `(= ${sym} ${smtInt(this.tagId(v))})`);
      if (eqs.length > 0) {
        this.preamble.push(`(assert ${eqs.length === 1 ? eqs[0]! : `(or ${eqs.join(" ")})`})`);
      }
      return sym;
    }
    return this.fresh("Int", hint);
  }

  private setEnv(
    st: SymState,
    key: string,
    sort: "Int" | "Bool",
    val: string,
    exact: boolean,
    havoced = false,
  ): void {
    this.keySort.set(key, sort);
    st.env.set(key, val);
    if (exact) st.inexact.delete(key);
    else st.inexact.add(key);
    if (havoced) st.havoced.add(key);
    else st.havoced.delete(key);
  }

  private clearPathKeys(st: SymState, path: string): void {
    for (const k of [...st.env.keys()]) {
      if (envKeyMatchesPath(k, path)) {
        st.env.delete(k);
        st.inexact.delete(k);
        st.havoced.delete(k);
      }
    }
  }

  private initPath(
    st: SymState,
    path: string,
    ty: StrictType,
    display: string,
    recordInModel: boolean,
    markHavoced = false,
  ): void {
    const u = unwrapBorrow(ty);
    this.pathTypes.set(path, u);
    this.pathDisplay.set(path, display);

    const b = intBoundOf(u);
    if (b) {
      const sym = this.fresh("Int", display, [b.lo, b.hi]);
      this.setEnv(st, `val:${path}`, "Int", sym, true, markHavoced);
      if (recordInModel && !st.modelVars.has(display)) st.modelVars.set(display, sym);
      return;
    }
    if (u.k === "bool") {
      const sym = this.fresh("Bool", display);
      this.setEnv(st, `val:${path}`, "Bool", sym, true, markHavoced);
      if (recordInModel && !st.modelVars.has(display)) st.modelVars.set(display, sym);
      return;
    }
    if (u.k === "strLit") {
      this.setEnv(st, `val:${path}`, "Int", smtInt(this.tagId(u.value)), true, false);
      return;
    }
    if (u.k === "strLitUnion") {
      const sym = this.freshScalar(u, display);
      this.setEnv(st, `val:${path}`, "Int", sym, true, markHavoced);
      return;
    }
    if (isContainerType(u)) {
      const sym = this.fresh("Int", `${display}_len`, [0n, MAX_U32]);
      this.setEnv(st, `len:${path}`, "Int", sym, true, markHavoced);
      if (recordInModel && !st.modelVars.has(`${display}.length`)) {
        st.modelVars.set(`${display}.length`, sym);
      }
      return;
    }
    if (u.k === "option") {
      const optSym = this.fresh("Bool", `${display}_isSome`);
      this.setEnv(st, `opt:${path}`, "Bool", optSym, true, markHavoced);
      if (recordInModel && !st.modelVars.has(`${display}.isSome`)) {
        st.modelVars.set(`${display}.isSome`, optSym);
      }
      this.initPath(st, `optv(${path})`, u.inner, display, recordInModel, markHavoced);
      return;
    }
    if (u.k === "result") {
      const okSym = this.fresh("Bool", `${display}_isOk`);
      this.setEnv(st, `res:${path}`, "Bool", okSym, true, markHavoced);
      if (recordInModel && !st.modelVars.has(`${display}.isOk`)) {
        st.modelVars.set(`${display}.isOk`, okSym);
      }
      this.initPath(st, `ok(${path})`, u.ok, `${display}_ok`, false, markHavoced);
      this.initPath(st, `err(${path})`, u.err, `${display}_err`, false, markHavoced);
      return;
    }
    if (u.k === "record") {
      for (const f of u.fields) {
        this.initPath(st, `${path}.${f.name}`, f.type, `${display}.${f.name}`, recordInModel, markHavoced);
      }
      return;
    }
    if (u.k === "taggedUnion") {
      const tagSym = this.fresh("Int", `${display}_tag`);
      const eqs = u.variants.map((v) => `(= ${tagSym} ${smtInt(this.tagId(v.tag))})`);
      if (eqs.length > 0) {
        this.preamble.push(`(assert ${eqs.length === 1 ? eqs[0]! : `(or ${eqs.join(" ")})`})`);
      }
      this.setEnv(st, `tag:${path}`, "Int", tagSym, true, markHavoced);
      for (const v of u.variants) {
        for (const f of v.fields) {
          if (f.name === u.discriminant) continue;
          this.initPath(
            st,
            `${path}@${v.tag}.${f.name}`,
            f.type,
            `${display}.${f.name}`,
            false,
            markHavoced,
          );
        }
      }
    }
  }

  private bindPathFromVal(
    st: SymState,
    path: string,
    ty: StrictType,
    val: TermVal,
    display: string,
    recordInModel = false,
  ): void {
    const u = unwrapBorrow(ty);
    this.pathTypes.set(path, u);
    this.pathDisplay.set(path, display);

    if (intBoundOf(u) || isStrTagType(u)) {
      this.setEnv(st, `val:${path}`, "Int", val.smt, val.exact, Boolean(val.havoced));
      if (recordInModel && !st.modelVars.has(display) && val.exact && !val.havoced) {
        st.modelVars.set(display, val.smt);
      }
      return;
    }
    if (u.k === "bool") {
      this.setEnv(st, `val:${path}`, "Bool", val.smt, val.exact, Boolean(val.havoced));
      if (recordInModel && !st.modelVars.has(display) && val.exact && !val.havoced) {
        st.modelVars.set(display, val.smt);
      }
      return;
    }
    if (isContainerType(u)) {
      const len = val.containerLen ?? this.fresh("Int", `${display}_len`, [0n, MAX_U32]);
      const exact = val.containerLen !== undefined ? (val.containerLenExact ?? val.exact) : false;
      const hav = val.containerLen !== undefined ? Boolean(val.containerLenHavoced ?? val.havoced) : false;
      this.setEnv(st, `len:${path}`, "Int", len, exact, hav);
      return;
    }
    if (u.k === "option") {
      const optS = val.optSome ?? this.fresh("Bool", `${display}_isSome`);
      const optExact = val.optSome !== undefined ? (val.optSomeExact ?? val.exact) : false;
      const optHav = val.optSome !== undefined ? Boolean(val.optSomeHavoced ?? val.havoced) : false;
      this.setEnv(st, `opt:${path}`, "Bool", optS, optExact, optHav);
      if (val.optVal) {
        this.bindPathFromVal(st, `optv(${path})`, u.inner, val.optVal, display, false);
      } else {
        this.initPath(st, `optv(${path})`, u.inner, display, false, false);
        // When statically `none` (`optSome === "false"`), payload is unreachable so keep exact for clean branch joins.
        if (val.optSome !== "false") this.markPathInexact(st, `optv(${path})`);
      }
      return;
    }
    if (u.k === "result") {
      const resS = val.resOk ?? this.fresh("Bool", `${display}_isOk`);
      const resExact = val.resOk !== undefined ? (val.resOkExact ?? val.exact) : false;
      const resHav = val.resOk !== undefined ? Boolean(val.resOkHavoced ?? val.havoced) : false;
      this.setEnv(st, `res:${path}`, "Bool", resS, resExact, resHav);
      if (val.resOkVal) {
        this.bindPathFromVal(st, `ok(${path})`, u.ok, val.resOkVal, `${display}_ok`, false);
      } else {
        this.initPath(st, `ok(${path})`, u.ok, `${display}_ok`, false, false);
        if (val.resOk !== "false") this.markPathInexact(st, `ok(${path})`);
      }
      if (val.resErrVal) {
        this.bindPathFromVal(st, `err(${path})`, u.err, val.resErrVal, `${display}_err`, false);
      } else {
        this.initPath(st, `err(${path})`, u.err, `${display}_err`, false, false);
        if (val.resOk !== "true") this.markPathInexact(st, `err(${path})`);
      }
      return;
    }
    if (u.k === "record") {
      for (const f of u.fields) {
        const fv = val.fields?.get(f.name);
        if (fv) {
          this.bindPathFromVal(st, `${path}.${f.name}`, f.type, fv, `${display}.${f.name}`, false);
        } else {
          this.initPath(st, `${path}.${f.name}`, f.type, `${display}.${f.name}`, false, false);
          this.markPathInexact(st, `${path}.${f.name}`);
        }
      }
      return;
    }
    if (u.k === "taggedUnion") {
      const tagS = val.tag ?? this.freshScalar(u, `${display}_kind`);
      const tagExact = val.tag !== undefined ? (val.tagExact ?? val.exact) : false;
      const tagHav = val.tag !== undefined ? Boolean(val.tagHavoced ?? val.havoced) : false;
      this.setEnv(st, `tag:${path}`, "Int", tagS, tagExact, tagHav);
      const knownLiteralTag = val.tag !== undefined && /^\d+$/.test(val.tag) ? val.tag : undefined;
      for (const v of u.variants) {
        const unreachableVariant =
          knownLiteralTag !== undefined && knownLiteralTag !== smtInt(this.tagId(v.tag));
        for (const f of v.fields) {
          if (f.name === u.discriminant) continue;
          const fv = val.fields?.get(`${v.tag}.${f.name}`) ?? val.fields?.get(f.name);
          if (fv) {
            this.bindPathFromVal(st, `${path}@${v.tag}.${f.name}`, f.type, fv, `${display}.${f.name}`, false);
          } else {
            this.initPath(st, `${path}@${v.tag}.${f.name}`, f.type, `${display}.${f.name}`, false, false);
            if (!unreachableVariant) this.markPathInexact(st, `${path}@${v.tag}.${f.name}`);
          }
        }
      }
    }
  }

  private markPathInexact(st: SymState, path: string): void {
    for (const k of st.env.keys()) {
      if (envKeyMatchesPath(k, path)) st.inexact.add(k);
    }
  }

  private readPathVal(st: Readonly<SymState>, path: string, ty: StrictType): TermVal {
    const u = unwrapBorrow(ty);
    if (intBoundOf(u) || isStrTagType(u) || u.k === "bool") {
      const key = `val:${path}`;
      const sym = st.env.get(key);
      if (sym !== undefined) {
        return { smt: sym, exact: !st.inexact.has(key), havoced: st.havoced.has(key) };
      }
      if (u.k === "strLit") return { smt: smtInt(this.tagId(u.value)), exact: true };
      return { smt: this.freshScalar(u, path), exact: false };
    }
    if (isContainerType(u)) {
      const key = `len:${path}`;
      const sym = st.env.get(key);
      if (sym !== undefined) {
        const exact = !st.inexact.has(key);
        const havoced = st.havoced.has(key);
        return {
          smt: sym,
          exact,
          havoced,
          containerLen: sym,
          containerLenExact: exact,
          containerLenHavoced: havoced,
        };
      }
      const freshLen = this.fresh("Int", `${path}_len`, [0n, MAX_U32]);
      return {
        smt: freshLen,
        exact: false,
        containerLen: freshLen,
        containerLenExact: false,
      };
    }
    if (u.k === "option") {
      const key = `opt:${path}`;
      const optSome = st.env.get(key);
      const optSomeExact = optSome !== undefined && !st.inexact.has(key);
      const optSomeHavoced = st.havoced.has(key);
      const optVal = this.readPathVal(st, `optv(${path})`, u.inner);
      return {
        smt: optVal.smt,
        exact: optSomeExact && optVal.exact,
        havoced: optSomeHavoced || Boolean(optVal.havoced),
        ...(optSome !== undefined ? { optSome, optSomeExact, optSomeHavoced } : {}),
        optVal,
      };
    }
    if (u.k === "result") {
      const key = `res:${path}`;
      const resOk = st.env.get(key);
      const resOkExact = resOk !== undefined && !st.inexact.has(key);
      const resOkHavoced = st.havoced.has(key);
      const resOkVal = this.readPathVal(st, `ok(${path})`, u.ok);
      const resErrVal = this.readPathVal(st, `err(${path})`, u.err);
      return {
        smt: resOkVal.smt,
        exact: resOkExact,
        havoced: resOkHavoced,
        ...(resOk !== undefined ? { resOk, resOkExact, resOkHavoced } : {}),
        resOkVal,
        resErrVal,
      };
    }
    if (u.k === "record") {
      const fields = new Map<string, TermVal>();
      let allExact = true;
      let anyHavoced = false;
      for (const f of u.fields) {
        const fv = this.readPathVal(st, `${path}.${f.name}`, f.type);
        fields.set(f.name, fv);
        if (!fv.exact) allExact = false;
        if (fv.havoced) anyHavoced = true;
      }
      return { smt: this.fresh("Int", "rec"), exact: allExact, havoced: anyHavoced, fields };
    }
    if (u.k === "taggedUnion") {
      const key = `tag:${path}`;
      const tag = st.env.get(key);
      const tagExact = tag !== undefined && !st.inexact.has(key);
      const tagHavoced = st.havoced.has(key);
      const fields = new Map<string, TermVal>();
      for (const v of u.variants) {
        for (const f of v.fields) {
          if (f.name === u.discriminant) continue;
          fields.set(`${v.tag}.${f.name}`, this.readPathVal(st, `${path}@${v.tag}.${f.name}`, f.type));
        }
      }
      return {
        smt: tag ?? this.fresh("Int", "tag"),
        exact: tagExact,
        havoced: tagHavoced,
        ...(tag !== undefined ? { tag, tagExact, tagHavoced } : {}),
        fields,
      };
    }
    return { smt: this.freshScalar(u, path), exact: false };
  }

  private addObligation(
    kind: ObligationKind,
    label: string,
    pathKey: string,
    pos: IrPos,
    range: IrRange | undefined,
    st: SymState,
    goal: string,
    exact: boolean,
    havoced = false,
    calleeName?: string,
  ): void {
    if (this.suppressObligations) return;
    // Only T010 (explicit loop invariant inductiveness) treats loop-havoced vars/paths as exact;
    // all other obligations demote inexact/loop-havoced `sat` to `unknown` to prevent false counterexamples.
    const effectiveExact = exact && st.pathExact && (kind === "T010" || (!havoced && !st.pathHavoced));
    this.obligations.push({
      kind,
      label,
      pathKey,
      range: rangeFromPos(pos, range),
      goal,
      assumptions: [...st.assumptions],
      modelVars: new Map(st.modelVars),
      exact: effectiveExact,
      ...(calleeName !== undefined ? { calleeName } : {}),
    });
  }

  private joinInto(
    target: SymState,
    thenSt: SymState,
    elseSt: SymState,
    condSmt: string,
    baseAssumpLen: number,
    condExact = true,
    condHavoced = false,
  ): void {
    const basePathExact = target.pathExact;
    const basePathHavoced = target.pathHavoced;
    if (thenSt.terminated && elseSt.terminated) {
      target.terminated = true;
      return;
    }
    if (thenSt.terminated) {
      target.env = elseSt.env;
      target.inexact = elseSt.inexact;
      target.havoced = elseSt.havoced;
      target.assumptions = elseSt.assumptions;
      target.pathExact = elseSt.pathExact;
      target.pathHavoced = elseSt.pathHavoced;
      return;
    }
    if (elseSt.terminated) {
      target.env = thenSt.env;
      target.inexact = thenSt.inexact;
      target.havoced = thenSt.havoced;
      target.assumptions = thenSt.assumptions;
      target.pathExact = thenSt.pathExact;
      target.pathHavoced = thenSt.pathHavoced;
      return;
    }
    const base = target.assumptions.slice(0, baseAssumpLen);
    const exT = thenSt.assumptions.slice(baseAssumpLen);
    const exF = elseSt.assumptions.slice(baseAssumpLen);
    const thenBranch = exT.length ? `(and ${condSmt} ${exT.join(" ")})` : condSmt;
    const elseBranch = exF.length ? `(and (not ${condSmt}) ${exF.join(" ")})` : `(not ${condSmt})`;
    const eqsT: string[] = [];
    const eqsF: string[] = [];
    const nextEnv = new Map<string, string>();
    const nextInexact = new Set<string>();
    const nextHavoced = new Set<string>();
    for (const [k, tv] of thenSt.env) {
      const ev = elseSt.env.get(k);
      if (ev === undefined) continue;
      if (thenSt.inexact.has(k) || elseSt.inexact.has(k)) nextInexact.add(k);
      if (thenSt.havoced.has(k) || elseSt.havoced.has(k)) nextHavoced.add(k);
      if (tv === ev) {
        nextEnv.set(k, tv);
        continue;
      }
      if (!condExact) nextInexact.add(k);
      if (condHavoced) nextHavoced.add(k);
      const sort = this.keySort.get(k);
      if (!sort) continue;
      const jv = this.fresh(sort, k.startsWith("len:") ? "jlen" : "j");
      nextEnv.set(k, jv);
      eqsT.push(`(= ${jv} ${tv})`);
      eqsF.push(`(= ${jv} ${ev})`);
    }
    target.env = nextEnv;
    target.inexact = nextInexact;
    target.havoced = nextHavoced;
    target.assumptions = [...base];
    target.pathExact = condExact
      ? thenSt.pathExact && elseSt.pathExact
      : basePathExact && exT.length <= 1 && exF.length <= 1;
    target.pathHavoced = !condHavoced
      ? thenSt.pathHavoced || elseSt.pathHavoced
      : basePathHavoced || exT.length > 1 || exF.length > 1;
    if (eqsT.length || exT.length || exF.length) {
      const lhs = eqsT.length ? `(and ${thenBranch} ${eqsT.join(" ")})` : thenBranch;
      const rhs = eqsF.length ? `(and ${elseBranch} ${eqsF.join(" ")})` : elseBranch;
      target.assumptions.push(`(or ${lhs} ${rhs})`);
    }
  }

  private mergeCondVals(c: TermVal, tv: TermVal, fv: TermVal, ty: StrictType): TermVal {
    if (c.exact && (c.smt === "true" || c.smt === "false")) {
      const picked = c.smt === "true" ? tv : fv;
      return c.havoced && !picked.havoced ? { ...picked, havoced: true } : picked;
    }
    const u = unwrapBorrow(ty);
    const mergeTri = <K extends "containerLen" | "optSome" | "resOk" | "tag">(k: K) => {
      const tSmt = tv[k];
      const fSmt = fv[k];
      if (tSmt === undefined || fSmt === undefined) return undefined;
      return {
        smt: `(ite ${c.smt} ${tSmt} ${fSmt})`,
        exact: c.exact && (tv[`${k}Exact`] ?? tv.exact) && (fv[`${k}Exact`] ?? fv.exact),
        havoced: Boolean(c.havoced || tv[`${k}Havoced`] || tv.havoced || fv[`${k}Havoced`] || fv.havoced),
      };
    };
    const mergePayload = (
      tVal: TermVal | undefined,
      fVal: TermVal | undefined,
      innerTy: StrictType | undefined,
      tAbsent: boolean,
      fAbsent: boolean,
    ): TermVal | undefined =>
      innerTy && tVal && fVal
        ? this.mergeCondVals(c, tVal, fVal, innerTy)
        : tVal && fAbsent
          ? tVal
          : fVal && tAbsent
            ? fVal
            : undefined;
    const lenM = mergeTri("containerLen");
    const optM = mergeTri("optSome");
    const resM = mergeTri("resOk");
    const tagM = mergeTri("tag");
    const optVal = mergePayload(tv.optVal, fv.optVal, u.k === "option" ? u.inner : undefined, tv.optSome === "false", fv.optSome === "false");
    const resOkVal = mergePayload(tv.resOkVal, fv.resOkVal, u.k === "result" ? u.ok : undefined, tv.resOk === "false", fv.resOk === "false");
    const resErrVal = mergePayload(tv.resErrVal, fv.resErrVal, u.k === "result" ? u.err : undefined, tv.resOk === "true", fv.resOk === "true");
    let fields: Map<string, TermVal> | undefined;
    if (tv.fields || fv.fields) {
      const freshField = (f: { readonly name: string; readonly type: StrictType }): TermVal => ({
        smt: this.freshScalar(f.type, f.name),
        exact: false,
      });
      if (u.k === "record") {
        fields = new Map<string, TermVal>();
        for (const f of u.fields) {
          fields.set(
            f.name,
            this.mergeCondVals(c, tv.fields?.get(f.name) ?? freshField(f), fv.fields?.get(f.name) ?? freshField(f), f.type),
          );
        }
      } else if (u.k === "taggedUnion") {
        fields = new Map<string, TermVal>();
        for (const v of u.variants) {
          const vTag = smtInt(this.tagId(v.tag));
          const fvImpossible = fv.tag !== undefined && /^\d+$/.test(fv.tag) && fv.tag !== vTag;
          const tvImpossible = tv.tag !== undefined && /^\d+$/.test(tv.tag) && tv.tag !== vTag;
          for (const f of v.fields) {
            if (f.name === u.discriminant) continue;
            const k = `${v.tag}.${f.name}`;
            const tf = tv.fields?.get(k) ?? tv.fields?.get(f.name);
            const ff = fv.fields?.get(k) ?? fv.fields?.get(f.name);
            if (!tf && !ff) continue;
            fields.set(
              k,
              mergePayload(tf, ff, f.type, tvImpossible, fvImpossible) ??
                this.mergeCondVals(c, tf ?? freshField(f), ff ?? freshField(f), f.type),
            );
          }
        }
      }
    }
    return {
      smt:
        isIntType(u) || u.k === "bool" || isStrTagType(u)
          ? `(ite ${c.smt} ${tv.smt} ${fv.smt})`
          : this.freshScalar(u, "cond"),
      exact: c.exact && tv.exact && fv.exact,
      havoced: Boolean(c.havoced || tv.havoced || fv.havoced),
      ...(lenM ? { containerLen: lenM.smt, containerLenExact: lenM.exact, containerLenHavoced: lenM.havoced } : {}),
      ...(optM ? { optSome: optM.smt, optSomeExact: optM.exact, optSomeHavoced: optM.havoced } : {}),
      ...(optVal ? { optVal } : {}),
      ...(resM ? { resOk: resM.smt, resOkExact: resM.exact, resOkHavoced: resM.havoced } : {}),
      ...(resOkVal ? { resOkVal } : {}),
      ...(resErrVal ? { resErrVal } : {}),
      ...(tagM ? { tag: tagM.smt, tagExact: tagM.exact, tagHavoced: tagM.havoced } : {}),
      ...(fields ? { fields } : {}),
    };
  }

  private bitwiseTerm(ty: StrictType, op: "&" | "|" | "^", l: TermVal, r: TermVal): TermVal {
    const b = intBoundOf(ty)!;
    if (l.constVal !== undefined && r.constVal !== undefined) {
      const cv = op === "&" ? l.constVal & r.constVal : op === "|" ? l.constVal | r.constVal : l.constVal ^ r.constVal;
      const wrapped = wrapBigIntToBound(cv, b);
      return {
        smt: smtInt(wrapped),
        exact: l.exact && r.exact,
        havoced: Boolean(l.havoced || r.havoced),
        constVal: wrapped,
      };
    }
    const v = this.fresh("Int", "bit", [b.lo, b.hi]);
    if (op === "&") {
      const inB = `(and ${inBounds(l.smt, b.lo, b.hi)} ${inBounds(r.smt, b.lo, b.hi)})`;
      if (b.signed) {
        this.preamble.push(
          `(assert (=> ${inB} (and (=> (>= ${l.smt} 0) (and (>= ${v} 0) (<= ${v} ${l.smt}))) (=> (>= ${r.smt} 0) (and (>= ${v} 0) (<= ${v} ${r.smt}))))))`,
        );
      } else {
        this.preamble.push(`(assert (=> ${inB} (and (<= ${v} ${l.smt}) (<= ${v} ${r.smt}))))`);
      }
    }
    return { smt: v, exact: false };
  }

  private taggedKindFromVal(tv: TermVal): TermVal {
    if (tv.tag !== undefined) {
      return { smt: tv.tag, exact: tv.tagExact ?? tv.exact, havoced: tv.tagHavoced ?? tv.havoced };
    }
    if (tv.resOk !== undefined) {
      return {
        smt: `(ite ${tv.resOk} ${smtInt(this.tagId("ok"))} ${smtInt(this.tagId("err"))})`,
        exact: tv.resOkExact ?? tv.exact,
        havoced: tv.resOkHavoced ?? tv.havoced,
      };
    }
    return { smt: this.fresh("Int", "tag"), exact: false };
  }

  private containerLenOf(
    target: IrExpr,
    targetVal: TermVal,
    st: SymState,
  ): { readonly smt: string; readonly exact: boolean; readonly havoced: boolean } {
    if (targetVal.containerLen !== undefined) {
      return {
        smt: targetVal.containerLen,
        exact: targetVal.containerLenExact ?? targetVal.exact,
        havoced: Boolean(targetVal.containerLenHavoced ?? targetVal.havoced),
      };
    }
    const pp = placePathOf(target);
    if (pp && st.env.has(`len:${pp}`)) {
      return {
        smt: st.env.get(`len:${pp}`)!,
        exact: !st.inexact.has(`len:${pp}`),
        havoced: st.havoced.has(`len:${pp}`),
      };
    }
    return { smt: this.fresh("Int", "len", [0n, MAX_U32]), exact: false, havoced: false };
  }

  private updateContainerLen(
    target: IrExpr,
    st: SymState,
    newLen: string,
    exact: boolean,
    havoced: boolean,
  ): void {
    const pp = placePathOf(target);
    if (pp) this.setEnv(st, `len:${pp}`, "Int", newLen, exact, havoced);
  }

  private allocFreshCalleeRet(ty: StrictType, hint: string): TermVal {
    const u = unwrapBorrow(ty);
    if (intBoundOf(u) || u.k === "bool" || isStrTagType(u)) {
      return { smt: this.freshScalar(u, hint), exact: false };
    }
    if (isContainerType(u)) {
      const len = this.fresh("Int", `${hint}_len`, [0n, MAX_U32]);
      return { smt: len, exact: false, containerLen: len, containerLenExact: false };
    }
    if (u.k === "option") {
      const optSome = this.fresh("Bool", `${hint}_isSome`);
      const optVal = this.allocFreshCalleeRet(u.inner, `${hint}_val`);
      return { smt: optVal.smt, exact: false, optSome, optSomeExact: false, optVal };
    }
    if (u.k === "result") {
      const resOk = this.fresh("Bool", `${hint}_isOk`);
      const resOkVal = this.allocFreshCalleeRet(u.ok, `${hint}_ok`);
      const resErrVal = this.allocFreshCalleeRet(u.err, `${hint}_err`);
      return { smt: resOkVal.smt, exact: false, resOk, resOkExact: false, resOkVal, resErrVal };
    }
    if (u.k === "record") {
      const fields = new Map<string, TermVal>();
      for (const f of u.fields) {
        fields.set(f.name, this.allocFreshCalleeRet(f.type, `${hint}_${f.name}`));
      }
      return { smt: this.fresh("Int", hint), exact: false, fields };
    }
    if (u.k === "taggedUnion") {
      const tag = this.fresh("Int", `${hint}_tag`);
      const eqs = u.variants.map((v) => `(= ${tag} ${smtInt(this.tagId(v.tag))})`);
      if (eqs.length > 0) {
        this.preamble.push(`(assert ${eqs.length === 1 ? eqs[0]! : `(or ${eqs.join(" ")})`})`);
      }
      const fields = new Map<string, TermVal>();
      for (const v of u.variants) {
        for (const f of v.fields) {
          if (f.name === u.discriminant) continue;
          fields.set(`${v.tag}.${f.name}`, this.allocFreshCalleeRet(f.type, `${hint}_${f.name}`));
        }
      }
      return { smt: tag, exact: false, tag, tagExact: false, fields };
    }
    return { smt: this.fresh("Int", hint), exact: false };
  }

  private checkExpr(e: IrExpr, p: string, st: SymState): TermVal {
    if (st.terminated) return { smt: "0", exact: false };
    switch (e.k) {
      case "lit": {
        if (typeof e.value === "number" && Number.isInteger(e.value) && isIntType(e.ty)) {
          const bi = BigInt(e.value);
          return { smt: smtInt(bi), exact: true, constVal: bi };
        }
        if (typeof e.value === "bigint" && isIntType(e.ty)) {
          return { smt: smtInt(e.value), exact: true, constVal: e.value };
        }
        if (typeof e.value === "boolean") return { smt: e.value ? "true" : "false", exact: true };
        if (typeof e.value === "string") return { smt: smtInt(this.tagId(e.value)), exact: true };
        return { smt: this.freshScalar(e.ty, "lit"), exact: false };
      }
      case "var":
      case "move":
        return this.readPathVal(st, `s${e.slot}`, e.ty);

      case "un": {
        const v = this.checkExpr(e.expr, `${p}.e`, st);
        if (st.terminated) return { smt: "0", exact: false };
        if (e.op === "+") return v;
        if (e.op === "!") return { smt: `(not ${v.smt})`, exact: v.exact, havoced: v.havoced };
        if (e.op === "~") {
          const b = intBoundOf(e.ty);
          if (b && v.constVal !== undefined) {
            const cv = wrapBigIntToBound(~v.constVal, b);
            return { smt: smtInt(cv), exact: v.exact, havoced: v.havoced, constVal: cv };
          }
          return { smt: this.freshScalar(e.ty, "bnot"), exact: false };
        }
        const b = intBoundOf(e.ty);
        if (b && b.signed) {
          const neg = `(- ${v.smt})`;
          if (e.checked) {
            const ok = inBounds(neg, b.lo, b.hi);
            this.addObligation("T001", "unary '-' overflow check", p, e.pos, e.range, st, ok, v.exact, v.havoced);
            st.assumptions.push(ok);
          }
          return {
            smt: neg,
            exact: v.exact,
            havoced: v.havoced,
            ...(v.constVal !== undefined ? { constVal: -v.constVal } : {}),
          };
        }
        return { smt: this.freshScalar(e.ty, "neg"), exact: false };
      }

      case "bin": {
        if (e.op === "&&") {
          const l = this.checkExpr(e.left, `${p}.l`, st);
          if (st.terminated) return { smt: "false", exact: false };
          const baseLen = st.assumptions.length;
          const rSt = cloneState(st);
          rSt.assumptions.push(l.smt);
          rSt.pathExact &&= l.exact;
          rSt.pathHavoced ||= Boolean(l.havoced);
          const r = this.checkExpr(e.right, `${p}.r`, rSt);
          const fSt = cloneState(st);
          fSt.assumptions.push(`(not ${l.smt})`);
          fSt.pathExact &&= l.exact;
          fSt.pathHavoced ||= Boolean(l.havoced);
          this.joinInto(st, rSt, fSt, l.smt, baseLen, l.exact, Boolean(l.havoced));
          if (rSt.terminated && !st.terminated) {
            return { smt: "false", exact: l.exact, havoced: Boolean(l.havoced) };
          }
          if (st.terminated) return { smt: "false", exact: false };
          return {
            smt: `(and ${l.smt} ${r.smt})`,
            exact: l.exact && r.exact,
            havoced: Boolean(l.havoced || r.havoced),
          };
        }
        if (e.op === "||") {
          const l = this.checkExpr(e.left, `${p}.l`, st);
          if (st.terminated) return { smt: "false", exact: false };
          const baseLen = st.assumptions.length;
          const tSt = cloneState(st);
          tSt.assumptions.push(l.smt);
          tSt.pathExact &&= l.exact;
          tSt.pathHavoced ||= Boolean(l.havoced);
          const rSt = cloneState(st);
          rSt.assumptions.push(`(not ${l.smt})`);
          rSt.pathExact &&= l.exact;
          rSt.pathHavoced ||= Boolean(l.havoced);
          const r = this.checkExpr(e.right, `${p}.r`, rSt);
          this.joinInto(st, tSt, rSt, l.smt, baseLen, l.exact, Boolean(l.havoced));
          if (rSt.terminated && !st.terminated) {
            return { smt: "true", exact: l.exact, havoced: Boolean(l.havoced) };
          }
          if (st.terminated) return { smt: "false", exact: false };
          return {
            smt: `(or ${l.smt} ${r.smt})`,
            exact: l.exact && r.exact,
            havoced: Boolean(l.havoced || r.havoced),
          };
        }

        const l = this.checkExpr(e.left, `${p}.l`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const r = this.checkExpr(e.right, `${p}.r`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const exact = l.exact && r.exact;
        const havoced = Boolean(l.havoced || r.havoced);

        if (e.op === "===" || e.op === "!==") {
          const lt = unwrapBorrow(e.left.ty);
          const rt = unwrapBorrow(e.right.ty);
          if (
            (isIntType(lt) && isIntType(rt)) ||
            (lt.k === "bool" && rt.k === "bool") ||
            isStrTagType(lt) ||
            isStrTagType(rt)
          ) {
            const eq = `(= ${l.smt} ${r.smt})`;
            return { smt: e.op === "===" ? eq : `(not ${eq})`, exact, havoced };
          }
          return { smt: this.fresh("Bool", "eq"), exact: false };
        }
        if (e.op === "<" || e.op === "<=" || e.op === ">" || e.op === ">=") {
          if (isIntType(e.left.ty) && isIntType(e.right.ty)) {
            return { smt: `(${e.op} ${l.smt} ${r.smt})`, exact, havoced };
          }
          return { smt: this.fresh("Bool", "cmp"), exact: false };
        }

        const b = intBoundOf(e.left.ty);
        if (!b) return { smt: this.freshScalar(e.ty, "fbin"), exact: false };
        const typeName = e.left.ty.k === "num" ? e.left.ty.name : "i32";

        if (e.op === "+" || e.op === "-" || e.op === "*") {
          if (e.op === "*" && l.constVal === undefined && r.constVal === undefined) {
            this.nonLinear = true;
          }
          const resSmt = `(${e.op} ${l.smt} ${r.smt})`;
          if (e.checked) {
            const ok = inBounds(resSmt, b.lo, b.hi);
            this.addObligation("T001", `${typeName} '${e.op}' overflow check`, p, e.pos, e.range, st, ok, exact, havoced);
            st.assumptions.push(ok);
          }
          const constVal =
            l.constVal !== undefined && r.constVal !== undefined
              ? e.op === "+"
                ? l.constVal + r.constVal
                : e.op === "-"
                  ? l.constVal - r.constVal
                  : l.constVal * r.constVal
              : undefined;
          return { smt: resSmt, exact, havoced, ...(constVal !== undefined ? { constVal } : {}) };
        }

        if (e.op === "wrapAdd" || e.op === "wrapSub" || e.op === "wrapMul") {
          if (l.constVal !== undefined && r.constVal !== undefined) {
            const raw =
              e.op === "wrapAdd"
                ? l.constVal + r.constVal
                : e.op === "wrapSub"
                  ? l.constVal - r.constVal
                  : l.constVal * r.constVal;
            const wrapped = wrapBigIntToBound(raw, b);
            return { smt: smtInt(wrapped), exact, havoced, constVal: wrapped };
          }
          return { smt: this.fresh("Int", "wrap", [b.lo, b.hi]), exact: false };
        }

        if (e.op === "divTrunc" || e.op === "/") {
          if (r.constVal === undefined) this.nonLinear = true;
          const nonZero = `(not (= ${r.smt} 0))`;
          if (e.checked) {
            this.addObligation("T007", "divTrunc divisor != 0", p, e.pos, e.range, st, nonZero, r.exact, r.havoced);
            if (b.signed) {
              const noMin = `(not (and (= ${l.smt} ${smtInt(b.lo)}) (= ${r.smt} (- 1))))`;
              this.addObligation("T001", "divTrunc signed MIN / -1 check", p, e.pos, e.range, st, noMin, exact, havoced);
              st.assumptions.push(nonZero, noMin);
            } else {
              st.assumptions.push(nonZero);
            }
          }
          if (r.constVal === 0n) return { smt: this.fresh("Int", "div0", [b.lo, b.hi]), exact: false };
          const smt = truncDivSmt(l.smt, r.smt, b.signed, r.constVal);
          let constVal: bigint | undefined;
          if (
            l.constVal !== undefined &&
            r.constVal !== undefined &&
            r.constVal !== 0n &&
            !(b.signed && l.constVal === b.lo && r.constVal === -1n)
          ) {
            constVal = l.constVal / r.constVal;
          }
          return { smt, exact, havoced, ...(constVal !== undefined ? { constVal } : {}) };
        }

        if (e.op === "rem" || e.op === "%") {
          if (r.constVal === undefined) this.nonLinear = true;
          const nonZero = `(not (= ${r.smt} 0))`;
          if (e.checked) {
            this.addObligation("T007", `${e.op} divisor != 0`, p, e.pos, e.range, st, nonZero, r.exact, r.havoced);
            if (b.signed && !this.suppressObligations) {
              // Internal-only query for C11 UB elimination (`MIN % -1`); never emitted as a T001 user obligation!
              const noMin = `(not (and (= ${l.smt} ${smtInt(b.lo)}) (= ${r.smt} (- 1))))`;
              this.internalNoMinDivQueries.push({
                pathKey: p,
                goal: noMin,
                assumptions: [...st.assumptions, nonZero],
              });
            }
            st.assumptions.push(nonZero);
          }
          if (r.constVal === 0n) return { smt: this.fresh("Int", "rem0", [b.lo, b.hi]), exact: false };
          const smt = truncRemSmt(l.smt, r.smt, b.signed, r.constVal);
          const constVal =
            l.constVal !== undefined && r.constVal !== undefined && r.constVal !== 0n
              ? l.constVal % r.constVal
              : undefined;
          return { smt, exact, havoced, ...(constVal !== undefined ? { constVal } : {}) };
        }

        if (e.op === "<<" || e.op === ">>" || e.op === ">>>") {
          const bits = BigInt(b.bits);
          if (e.checked) {
            const ok = `(and (>= ${r.smt} 0) (< ${r.smt} ${smtInt(bits)}))`;
            this.addObligation(
              "T009",
              `shift count in [0, ${bits - 1n}]`,
              p,
              e.pos,
              e.range,
              st,
              ok,
              r.exact,
              r.havoced,
            );
            st.assumptions.push(ok);
          }
          if (
            l.constVal !== undefined &&
            r.constVal !== undefined &&
            r.constVal >= 0n &&
            r.constVal < bits
          ) {
            const mod = 1n << bits;
            const ul = ((l.constVal % mod) + mod) % mod;
            let cv: bigint;
            if (e.op === "<<") cv = wrapBigIntToBound(ul << r.constVal, b);
            else if (e.op === ">>>") cv = wrapBigIntToBound(ul >> r.constVal, b);
            else cv = b.signed ? l.constVal >> r.constVal : ul >> r.constVal;
            return { smt: smtInt(cv), exact, havoced, constVal: cv };
          }
          if (
            r.constVal !== undefined &&
            r.constVal >= 0n &&
            r.constVal < bits &&
            (e.op === ">>" || (e.op === ">>>" && !b.signed))
          ) {
            return {
              smt: `(div ${l.smt} ${1n << r.constVal})`,
              exact,
              havoced,
            };
          }
          return { smt: this.fresh("Int", "sh", [b.lo, b.hi]), exact: false };
        }

        if (e.op === "&" || e.op === "|" || e.op === "^") {
          return this.bitwiseTerm(e.left.ty, e.op, l, r);
        }
        return { smt: this.freshScalar(e.ty, "bin"), exact: false };
      }

      case "cast": {
        const v = this.checkExpr(e.expr, `${p}.e`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const floatLit = extractExactFloatLit(e.expr, e.from);
        if (!e.checked || !isCastFallible(e.from, e.to)) {
          if (isIntType(e.from) && isIntType(e.ty)) return v;
          if (floatLit?.kind === "int" && isIntType(e.ty)) {
            return { smt: smtInt(floatLit.value), exact: true, constVal: floatLit.value };
          }
          return { smt: this.freshScalar(e.ty, "cast"), exact: false };
        }
        const toB = INT_BOUNDS[e.to];
        if (toB && isIntType(e.from)) {
          const ok = inBounds(v.smt, toB.lo, toB.hi);
          this.addObligation("T003", `${e.to}(...) range check`, p, e.pos, e.range, st, ok, v.exact, v.havoced);
          st.assumptions.push(ok);
          return {
            smt: v.smt,
            exact: v.exact,
            havoced: v.havoced,
            ...(v.constVal !== undefined ? { constVal: v.constVal } : {}),
          };
        }
        if (toB && floatLit) {
          if (floatLit.kind === "invalid") {
            this.addObligation("T003", `${e.to}(float) range/integrality check`, p, e.pos, e.range, st, "false", true, false);
            return { smt: this.freshScalar(e.ty, e.to), exact: false };
          }
          const smt = smtInt(floatLit.value);
          const ok = inBounds(smt, toB.lo, toB.hi);
          this.addObligation("T003", `${e.to}(...) range check`, p, e.pos, e.range, st, ok, true, false);
          st.assumptions.push(ok);
          return { smt, exact: true, constVal: floatLit.value };
        }
        // Non-literal or large float -> integer cast: unmodeled (always stays `unknown`, never falsely proved or failed).
        this.addObligation("T003", `${e.to}(float) range/integrality check`, p, e.pos, e.range, st, "false", false, false);
        return { smt: this.freshScalar(e.ty, e.to), exact: false };
      }

      case "math": {
        for (let i = 0; i < e.args.length; i++) {
          this.checkExpr(e.args[i]!, `${p}.a.${i}`, st);
          if (st.terminated) break;
        }
        return { smt: this.freshScalar(e.ty, `math_${e.op}`), exact: false };
      }

      case "cond": {
        const c = this.checkExpr(e.cond, `${p}.c`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const baseLen = st.assumptions.length;
        const thenSt = cloneState(st);
        thenSt.assumptions.push(c.smt);
        thenSt.pathExact &&= c.exact;
        thenSt.pathHavoced ||= Boolean(c.havoced);
        const tv = this.checkExpr(e.then, `${p}.t`, thenSt);
        const elseSt = cloneState(st);
        elseSt.assumptions.push(`(not ${c.smt})`);
        elseSt.pathExact &&= c.exact;
        elseSt.pathHavoced ||= Boolean(c.havoced);
        const fv = this.checkExpr(e.else, `${p}.f`, elseSt);
        this.joinInto(st, thenSt, elseSt, c.smt, baseLen, c.exact, Boolean(c.havoced));
        if (thenSt.terminated && elseSt.terminated) return { smt: "0", exact: false };
        if (thenSt.terminated && !elseSt.terminated) return fv;
        if (elseSt.terminated && !thenSt.terminated) return tv;
        return this.mergeCondVals(c, tv, fv, e.ty);
      }

      case "recordLit":
      case "ownedStructCreate": {
        const fields = new Map<string, TermVal>();
        let allExact = true;
        let anyHavoced = false;
        const disc = e.ty.k === "taggedUnion" ? e.ty.discriminant : undefined;
        let tag: string | undefined;
        let tagExact = true;
        let tagName: string | undefined;
        for (let i = 0; i < e.fields.length; i++) {
          const fl = e.fields[i]!;
          const fv = this.checkExpr(fl.value, `${p}.f.${i}`, st);
          if (st.terminated) return { smt: "0", exact: false };
          fields.set(fl.name, fv);
          if (disc !== undefined && fl.name === disc && fl.value.k === "lit" && typeof fl.value.value === "string") {
            tagName = fl.value.value;
            tag = smtInt(this.tagId(tagName));
            tagExact = true;
          }
          if (!fv.exact) allExact = false;
          if (fv.havoced) anyHavoced = true;
        }
        if (e.ty.k === "taggedUnion" && tagName) {
          const taggedFields = new Map<string, TermVal>();
          for (const [fnm, fv] of fields) {
            if (fnm !== disc) taggedFields.set(`${tagName}.${fnm}`, fv);
          }
          return {
            smt: tag!,
            exact: allExact,
            havoced: anyHavoced,
            tag: tag!,
            tagExact,
            fields: taggedFields,
          };
        }
        return { smt: this.fresh("Int", "rec"), exact: allExact, havoced: anyHavoced, fields };
      }

      case "cStructLit": {
        for (let i = 0; i < e.fields.length; i++) {
          this.checkExpr(e.fields[i]!.value, `${p}.f.${i}`, st);
          if (st.terminated) break;
        }
        return { smt: this.fresh("Int", "cstruct"), exact: false };
      }

      case "fieldGet": {
        const tv = this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const pp = placePathOf(e);
        if (pp && this.pathTypes.has(pp)) return this.readPathVal(st, pp, e.ty);
        const fv = tv.fields?.get(e.field);
        if (fv) return fv;
        return { smt: this.freshScalar(e.ty, e.field), exact: false };
      }

      case "optionSome": {
        const v = this.checkExpr(e.value, `${p}.v`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return {
          smt: v.smt,
          exact: v.exact,
          havoced: v.havoced,
          optSome: "true",
          optSomeExact: true,
          optSomeHavoced: false,
          optVal: v,
        };
      }
      case "optionNone":
        return {
          smt: this.freshScalar(e.ty, "none"),
          exact: true,
          optSome: "false",
          optSomeExact: true,
          optSomeHavoced: false,
        };
      case "optionIsSome": {
        const tv = this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "false", exact: false };
        if (tv.optSome !== undefined) {
          return {
            smt: tv.optSome,
            exact: tv.optSomeExact ?? tv.exact,
            havoced: tv.optSomeHavoced ?? tv.havoced,
          };
        }
        return { smt: this.fresh("Bool", "isSome"), exact: false };
      }
      case "optionUnwrap": {
        const tv = this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        if (tv.optVal) return tv.optVal;
        const pp = placePathOf(e);
        if (pp) return this.readPathVal(st, pp, e.ty);
        return { smt: this.freshScalar(e.ty, "unwrap"), exact: false };
      }

      case "resultOk": {
        const v = this.checkExpr(e.value, `${p}.v`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return {
          smt: v.smt,
          exact: v.exact,
          havoced: v.havoced,
          resOk: "true",
          resOkExact: true,
          resOkHavoced: false,
          resOkVal: v,
        };
      }
      case "resultErr": {
        const err = this.checkExpr(e.error, `${p}.e`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return {
          smt: err.smt,
          exact: err.exact,
          havoced: err.havoced,
          resOk: "false",
          resOkExact: true,
          resOkHavoced: false,
          resErrVal: err,
        };
      }
      case "resultIsOk": {
        const tv = this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "false", exact: false };
        if (tv.resOk !== undefined) {
          return {
            smt: tv.resOk,
            exact: tv.resOkExact ?? tv.exact,
            havoced: tv.resOkHavoced ?? tv.havoced,
          };
        }
        return { smt: this.fresh("Bool", "isOk"), exact: false };
      }
      case "resultUnwrapOk": {
        const tv = this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        if (tv.resOkVal) return tv.resOkVal;
        const pp = placePathOf(e);
        if (pp) return this.readPathVal(st, pp, e.ty);
        return { smt: this.freshScalar(e.ty, "unwrapOk"), exact: false };
      }
      case "resultUnwrapErr": {
        const tv = this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        if (tv.resErrVal) return tv.resErrVal;
        const pp = placePathOf(e);
        if (pp) return this.readPathVal(st, pp, e.ty);
        return { smt: this.freshScalar(e.ty, "unwrapErr"), exact: false };
      }

      case "taggedKind": {
        const tv = this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return this.taggedKindFromVal(tv);
      }
      case "taggedFieldGet": {
        const tv = this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const pp = placePathOf(e);
        if (pp && this.pathTypes.has(pp)) return this.readPathVal(st, pp, e.ty);
        const fv = tv.fields?.get(`${e.tag}.${e.field}`) ?? tv.fields?.get(e.field);
        if (fv) return fv;
        return { smt: this.freshScalar(e.ty, e.field), exact: false };
      }

      case "vecCreate": {
        this.checkExpr(e.cap, `${p}.cap`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return { smt: "0", exact: true, constVal: 0n, containerLen: "0", containerLenExact: true };
      }
      case "vecFilled": {
        const len = this.checkExpr(e.len, `${p}.len`, st);
        if (st.terminated) return { smt: "0", exact: false };
        this.checkExpr(e.value, `${p}.v`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return {
          smt: len.smt,
          exact: len.exact,
          havoced: len.havoced,
          containerLen: len.smt,
          containerLenExact: len.exact,
          containerLenHavoced: len.havoced,
        };
      }
      case "vecPop": {
        const tv = this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const cur = this.containerLenOf(e.target, tv, st);
        const nv = this.fresh("Int", "vpop", [0n, MAX_U32]);
        st.assumptions.push(`(= ${nv} (ite (> ${cur.smt} 0) (- ${cur.smt} 1) 0))`);
        this.updateContainerLen(e.target, st, nv, cur.exact, cur.havoced);
        const elemTy = e.ty.k === "option" ? e.ty.inner : e.ty;
        const optVal = this.allocFreshCalleeRet(elemTy, "pop");
        return {
          smt: optVal.smt,
          exact: false,
          optSome: `(> ${cur.smt} 0)`,
          optSomeExact: cur.exact,
          optSomeHavoced: cur.havoced,
          optVal,
        };
      }
      case "vecTryPush": {
        const tv = this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "false", exact: false };
        this.checkExpr(e.value, `${p}.v`, st);
        if (st.terminated) return { smt: "false", exact: false };
        const cur = this.containerLenOf(e.target, tv, st);
        const ok = this.fresh("Bool", "trypush");
        const nv = this.fresh("Int", "vtrypush", [0n, MAX_U32]);
        st.assumptions.push(`(= ${nv} (ite ${ok} (+ ${cur.smt} 1) ${cur.smt}))`);
        this.updateContainerLen(e.target, st, nv, false, cur.havoced);
        return { smt: ok, exact: false };
      }
      case "vecSwapRemove": {
        const tv = this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const idx = this.checkExpr(e.index, `${p}.i`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const cur = this.containerLenOf(e.target, tv, st);
        if (e.checked) {
          const ok = `(and (>= ${idx.smt} 0) (< ${idx.smt} ${cur.smt}))`;
          this.addObligation(
            "T002",
            "swapRemove index in bounds [0, length)",
            p,
            e.pos,
            e.range,
            st,
            ok,
            idx.exact && cur.exact,
            Boolean(idx.havoced || cur.havoced),
          );
          st.assumptions.push(ok);
        }
        const nv = this.fresh("Int", "vsrm", [0n, MAX_U32]);
        st.assumptions.push(`(= ${nv} (- ${cur.smt} 1))`);
        this.updateContainerLen(e.target, st, nv, cur.exact, cur.havoced);
        return { smt: this.freshScalar(e.ty, "srm"), exact: false };
      }
      case "sliceGet": {
        const tv = this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const idx = this.checkExpr(e.index, `${p}.i`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const cur = this.containerLenOf(e.target, tv, st);
        if (e.checked) {
          const ok = `(and (>= ${idx.smt} 0) (< ${idx.smt} ${cur.smt}))`;
          this.addObligation(
            "T002",
            "index in bounds [0, length)",
            p,
            e.pos,
            e.range,
            st,
            ok,
            idx.exact && cur.exact,
            Boolean(idx.havoced || cur.havoced),
          );
          st.assumptions.push(ok);
        }
        return this.allocFreshCalleeRet(e.ty, "elem");
      }
      case "borrowSlice": {
        const tv = this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const start = this.checkExpr(e.start, `${p}.s`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const end = this.checkExpr(e.end, `${p}.e`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const cur = this.containerLenOf(e.target, tv, st);
        if (e.checked) {
          const ok = `(and (>= ${start.smt} 0) (<= ${start.smt} ${end.smt}) (<= ${end.smt} ${cur.smt}))`;
          this.addObligation(
            "T002",
            "slice bounds 0 <= start <= end <= length",
            p,
            e.pos,
            e.range,
            st,
            ok,
            start.exact && end.exact && cur.exact,
            Boolean(start.havoced || end.havoced || cur.havoced),
          );
          st.assumptions.push(ok);
        }
        const lenSmt = `(- ${end.smt} ${start.smt})`;
        const exact = start.exact && end.exact;
        const havoced = Boolean(start.havoced || end.havoced);
        return {
          smt: lenSmt,
          exact,
          havoced,
          containerLen: lenSmt,
          containerLenExact: exact,
          containerLenHavoced: havoced,
        };
      }

      case "poolCreate": {
        this.checkExpr(e.cap, `${p}.cap`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return { smt: "0", exact: true, containerLen: "0", containerLenExact: true };
      }
      case "poolInsert": {
        const tv = this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        this.checkExpr(e.value, `${p}.v`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const cur = this.containerLenOf(e.target, tv, st);
        const nv = this.fresh("Int", "pinsert", [0n, MAX_U32]);
        st.assumptions.push(`(or (= ${nv} ${cur.smt}) (= ${nv} (+ ${cur.smt} 1)))`);
        this.updateContainerLen(e.target, st, nv, false, cur.havoced);
        return { smt: this.fresh("Int", "handle"), exact: false };
      }
      case "poolGet":
      case "poolHas":
      case "poolNextHandle": {
        this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        this.checkExpr(e.handle, `${p}.h`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return this.allocFreshCalleeRet(e.ty, e.k);
      }
      case "poolRemove": {
        const tv = this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        this.checkExpr(e.handle, `${p}.h`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const cur = this.containerLenOf(e.target, tv, st);
        const nv = this.fresh("Int", "premove", [0n, MAX_U32]);
        st.assumptions.push(`(= ${nv} (ite (> ${cur.smt} 0) (- ${cur.smt} 1) 0))`);
        this.updateContainerLen(e.target, st, nv, false, cur.havoced);
        return this.allocFreshCalleeRet(e.ty, "premove");
      }
      case "poolFirstHandle": {
        this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return this.allocFreshCalleeRet(e.ty, "pfirst");
      }

      case "arenaCreate": {
        this.checkExpr(e.bytes, `${p}.b`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return { smt: this.fresh("Int", "arena"), exact: false };
      }
      case "arenaAlloc": {
        this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const len = this.checkExpr(e.len, `${p}.len`, st);
        if (st.terminated) return { smt: "0", exact: false };
        this.checkExpr(e.init, `${p}.init`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const bufVal: TermVal = {
          smt: len.smt,
          exact: len.exact,
          havoced: len.havoced,
          containerLen: len.smt,
          containerLenExact: len.exact,
          containerLenHavoced: len.havoced,
        };
        if (e.ty.k === "option") {
          return {
            smt: len.smt,
            exact: false,
            optSome: this.fresh("Bool", "arena_alloc_ok"),
            optSomeExact: false,
            optVal: bufVal,
          };
        }
        return bufVal;
      }
      case "arenaView": {
        this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const buf = this.checkExpr(e.buf, `${p}.buf`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const len = this.containerLenOf(e.buf, buf, st);
        return {
          smt: len.smt,
          exact: len.exact,
          havoced: len.havoced,
          containerLen: len.smt,
          containerLenExact: len.exact,
          containerLenHavoced: len.havoced,
        };
      }
      case "arenaMark": {
        this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return { smt: this.fresh("Int", "mark"), exact: false };
      }

      case "ringCreate": {
        this.checkExpr(e.cap, `${p}.cap`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return { smt: this.fresh("Int", "ring"), exact: false };
      }
      case "ringPush": {
        this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "false", exact: false };
        this.checkExpr(e.value, `${p}.v`, st);
        if (st.terminated) return { smt: "false", exact: false };
        return { smt: this.fresh("Bool", "rpush"), exact: false };
      }
      case "ringPop": {
        this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return this.allocFreshCalleeRet(e.ty, "rpop");
      }

      case "containerProp": {
        const tv = this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        if (e.prop === "length") {
          const len = this.containerLenOf(e.target, tv, st);
          return { smt: len.smt, exact: len.exact, havoced: len.havoced };
        }
        const v = this.fresh("Int", e.prop, [0n, MAX_U32]);
        if (e.prop === "capacity") {
          const len = this.containerLenOf(e.target, tv, st);
          st.assumptions.push(`(>= ${v} ${len.smt})`);
        }
        return { smt: v, exact: false };
      }

      case "call": {
        const argVals: TermVal[] = [];
        for (let i = 0; i < e.args.length; i++) {
          argVals.push(this.checkExpr(e.args[i]!.expr, `${p}.a.${i}`, st));
          if (st.terminated) return { smt: "0", exact: false };
        }
        const callee = this.fnByName.get(e.fn);
        if (callee) {
          const leadingEnd = callee.leadingContractEnd ?? 0;
          if (leadingEnd > 0) {
            const preBindings = callee.params
              .map((param, idx) => [param.id, param.ty, argVals[idx], param.name] as const)
              .filter((x): x is readonly [IrSlotId, StrictType, TermVal, string] => x[2] !== undefined);
            const pendingT004: {
              readonly cond: TermVal;
              readonly assumptions: readonly string[];
              readonly pathExact: boolean;
              readonly pathHavoced: boolean;
            }[] = [];
            this.withIsolatedContractScope(callee, st, preBindings, true, (cSt) => {
              for (let k = 0; k < leadingEnd; k++) {
                const cs = callee.body[k]!;
                if (cs.k === "requires") {
                  const cond = this.checkExpr(cs.cond, `${p}.req.${k}`, cSt);
                  pendingT004.push({
                    cond,
                    assumptions: [...cSt.assumptions],
                    pathExact: cSt.pathExact,
                    pathHavoced: cSt.pathHavoced,
                  });
                  cSt.assumptions.push(cond.smt);
                  cSt.pathExact &&= cond.exact;
                  cSt.pathHavoced ||= Boolean(cond.havoced);
                } else {
                  this.checkStmt(cs, `${p}.pre.${k}`, cSt);
                }
              }
            });
            for (const item of pendingT004) {
              const evalSt: SymState = {
                ...st,
                assumptions: [...item.assumptions],
                pathExact: item.pathExact,
                pathHavoced: item.pathHavoced,
              };
              this.addObligation(
                "T004",
                `requires for ${callee.sourceName}`,
                p,
                e.pos,
                e.range,
                evalSt,
                item.cond.smt,
                item.cond.exact,
                item.cond.havoced,
                callee.name,
              );
              st.assumptions.push(item.cond.smt);
              st.pathExact &&= item.cond.exact;
              st.pathHavoced ||= Boolean(item.cond.havoced);
            }
          }

          // Havoc only callee-mutated subpaths of non-slice mutable arguments BEFORE evaluating callee `ensures` postconditions.
          for (let ai = 0; ai < e.args.length; ai++) {
            const a = e.args[ai]!;
            if (isMutatingNonSliceArg(a)) {
              const pp = placePathOf(a.expr);
              if (pp) {
                const modTargets = resolveCallArgModPaths(callee, ai, pp, this.fnByName);
                this.havocCallArgPaths(st, pp, unwrapBorrow(a.expr.ty), modTargets);
              }
            }
          }

          const retTerm = this.allocFreshCalleeRet(e.ty, `${callee.sourceName}_ret`);
          if (callee.ensures.length > 0) {
            const calleeModPaths = getFnModPaths(callee, this.fnByName);
            const postArgs: TermVal[] = callee.params.map((param, idx) => {
              const arg = e.args[idx];
              if (arg && isMutatingNonSliceArg(arg)) {
                const pp = placePathOf(arg.expr);
                if (pp) return this.readPathVal(st, pp, param.ty);
                return this.allocFreshCalleeRet(param.ty, `post_${param.name}`);
              }
              const paramPath = `s${param.id}`;
              for (const m of calleeModPaths) {
                if (pathIsInside(m, paramPath)) {
                  return this.allocFreshCalleeRet(param.ty, `post_${param.name}`);
                }
              }
              return argVals[idx] ?? this.allocFreshCalleeRet(param.ty, `arg_${param.name}`);
            });

            for (let ei = 0; ei < callee.ensures.length; ei++) {
              const ens = callee.ensures[ei]!;
              const ensBindings: (readonly [IrSlotId, StrictType, TermVal, string])[] = callee.params.map(
                (param, idx) => [param.id, param.ty, postArgs[idx]!, param.name] as const,
              );
              ensBindings.push([ens.resultSlot, callee.ret, retTerm, "__ret"]);
              const collected: { readonly st: SymState; readonly val: TermVal }[] = [];
              const savedReturns = this.ensuresReturns;
              this.ensuresReturns = collected;
              try {
                this.withIsolatedContractScope(callee, st, ensBindings, false, (cSt) => {
                  this.checkStmts(ens.body, `${p}.ens.${ei}`, cSt);
                });
              } finally {
                this.ensuresReturns = savedReturns;
              }
              if (collected.length > 0) {
                const clauses = collected.map((item) => {
                  if (item.st.assumptions.length === 0) return item.val.smt;
                  const guard =
                    item.st.assumptions.length === 1
                      ? item.st.assumptions[0]!
                      : `(and ${item.st.assumptions.join(" ")})`;
                  return `(=> ${guard} ${item.val.smt})`;
                });
                st.assumptions.push(clauses.length === 1 ? clauses[0]! : `(and ${clauses.join(" ")})`);
                st.pathExact &&= collected.every((item) => item.st.pathExact && item.val.exact);
                st.pathHavoced ||= collected.some((item) => Boolean(item.st.pathHavoced || item.val.havoced));
              }
            }
          }
          return retTerm;
        }
        return this.allocFreshCalleeRet(e.ty, "call");
      }

      case "cCall": {
        for (let i = 0; i < e.args.length; i++) {
          this.checkExpr(e.args[i]!, `${p}.a.${i}`, st);
          if (st.terminated) return { smt: "0", exact: false };
        }
        return this.allocFreshCalleeRet(e.ty, "ccall");
      }
      case "ptrBox":
        this.checkExpr(e.value, `${p}.v`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return { smt: this.fresh("Int", "ptr"), exact: false };
      case "ptrOffset":
        this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        this.checkExpr(e.count, `${p}.c`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return { smt: this.fresh("Int", "ptr"), exact: false };
      case "ptrSlice":
        this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        this.checkExpr(e.len, `${p}.len`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return this.allocFreshCalleeRet(e.ty, "pslice");
      case "ptrIsNull":
      case "ptrCast":
      case "ptrRead":
      case "ptrBorrow":
      case "ptrUnbox":
      case "cHandleGet":
        this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return this.allocFreshCalleeRet(e.ty, e.k);
      case "cHandleCreate":
        this.checkExpr(e.ptr, `${p}.p`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return { smt: this.fresh("Int", "chandle"), exact: false };
      case "panic":
        if (this.contractContext) {
          this.addObligation(
            this.contractContext.kind,
            `${this.contractContext.label}: panic`,
            p,
            e.pos,
            undefined,
            st,
            "false",
            true,
          );
        }
        st.terminated = true;
        return { smt: this.freshScalar(e.ty, "panic"), exact: false };
      default:
        return { smt: this.freshScalar(e.ty, e.k), exact: false };
    }
  }

  private havocCallArgPaths(
    st: SymState,
    argRootPath: string,
    argRootTy: StrictType,
    targetPaths: readonly string[],
  ): void {
    if (targetPaths.length === 0) return;
    const resolved = new Set<string>();
    for (const tp of targetPaths) {
      let cur: string | undefined = tp;
      while (cur !== undefined && cur !== argRootPath && !this.pathTypes.has(cur)) {
        cur = parentPlacePath(cur);
      }
      resolved.add(
        cur !== undefined && (cur === argRootPath || this.pathTypes.has(cur)) ? cur : argRootPath,
      );
    }
    const sorted = [...resolved].sort((a, b) => a.length - b.length);
    const done: string[] = [];
    for (const p of sorted) {
      if (done.some((d) => pathIsInside(p, d))) continue;
      done.push(p);
      const ty = this.pathTypes.get(p) ?? (p === argRootPath ? argRootTy : undefined);
      if (!ty) continue;
      const disp = this.pathDisplay.get(p) ?? p;
      this.clearPathKeys(st, p);
      this.initPath(st, p, ty, disp, false, false);
      this.markPathInexact(st, p);
    }
  }

  private havocModPaths(modPaths: ReadonlySet<string>, st: SymState, exactKeepPath?: string): void {
    const pathsToHavoc = new Set<string>();
    for (const p of this.pathTypes.keys()) {
      for (const m of modPaths) {
        if (pathIsInside(p, m)) {
          pathsToHavoc.add(p);
          break;
        }
      }
    }
    const sorted = [...pathsToHavoc].sort((a, b) => a.length - b.length);
    const done = new Set<string>();
    for (const p of sorted) {
      let covered = false;
      for (const d of done) {
        if (pathIsInside(p, d)) {
          covered = true;
          break;
        }
      }
      if (covered) continue;
      done.add(p);
      const ty = this.pathTypes.get(p);
      if (!ty) continue;
      const disp = this.pathDisplay.get(p) ?? p;
      this.clearPathKeys(st, p);
      this.initPath(st, p, ty, `h_${disp}`, false, p !== exactKeepPath);
    }
  }

  private evalInvariantCond(
    inv: IrLoopInvariant,
    invPath: string,
    st: SymState,
    emitSubObligations: boolean,
  ): { readonly val: TermVal; readonly st: SymState } {
    const subSt = cloneState(st);
    if (emitSubObligations) {
      return this.withContractContext({ kind: "T010", label: "invariant" }, () => {
        if (inv.pre && inv.pre.length > 0) this.checkStmts(inv.pre, `${invPath}.pre`, subSt);
        const val = this.checkExpr(inv.cond, `${invPath}.c`, subSt);
        return { val, st: subSt };
      });
    }
    const baseLen = st.assumptions.length;
    const val = this.withSuppressedObligations(() => {
      if (inv.pre && inv.pre.length > 0) this.checkStmts(inv.pre, `${invPath}.pre`, subSt);
      return this.checkExpr(inv.cond, `${invPath}.c`, subSt);
    });
    for (let i = baseLen; i < subSt.assumptions.length; i++) {
      st.assumptions.push(subSt.assumptions[i]!);
    }
    return { val, st };
  }

  private checkLoop(
    s: Extract<IrStmt, { readonly k: "while" | "doWhile" | "for" }>,
    p: string,
    st: SymState,
  ): void {
    const isFor = s.k === "for";
    const isDo = s.k === "doWhile";
    const invs = s.invariants ?? [];

    let initSlot: IrSlotId | undefined;
    let initTerm: string | undefined;
    if (isFor && s.init && s.init.length > 0) {
      this.checkStmts(s.init, `${p}.i`, st);
      if (st.terminated) return;
      if (s.init.length === 1) {
        const i0 = s.init[0]!;
        if ((i0.k === "let" && i0.init) || i0.k === "assign") {
          const v = st.env.get(`val:s${i0.slot}`);
          if (intBoundOf(i0.ty) && v !== undefined && !st.inexact.has(`val:s${i0.slot}`) && !st.havoced.has(`val:s${i0.slot}`)) {
            initSlot = i0.slot;
            initTerm = v;
          }
        }
      }
    } else if (s.k === "while" && s.body.length > 0) {
      const last = s.body[s.body.length - 1]!;
      if (last.k === "assign") {
        const v = st.env.get(`val:s${last.slot}`);
        if (intBoundOf(last.ty) && v !== undefined && !st.inexact.has(`val:s${last.slot}`) && !st.havoced.has(`val:s${last.slot}`)) {
          initSlot = last.slot;
          initTerm = v;
        }
      }
    }

    for (let ii = 0; ii < invs.length; ii++) {
      const inv = invs[ii]!;
      const ip = `${p}.inv.${ii}`;
      const res = this.evalInvariantCond(inv, ip, st, true);
      if (!res.st.terminated) {
        this.addObligation("T010", "invariant (entry)", ip, inv.pos, inv.range, res.st, res.val.smt, res.val.exact, res.val.havoced);
      }
    }

    const loopStmts: IrStmt[] = [...s.body];
    if (isFor && s.step) loopStmts.push(...s.step);
    if (isDo && s.condPre) loopStmts.push(...s.condPre);
    const condExprAll = s.cond;
    const modPaths = collectModPathsFrom(loopStmts, condExprAll ? [condExprAll] : undefined, this.fnByName);
    const condModPaths = collectModPathsFrom(
      isDo && s.condPre ? s.condPre : [],
      condExprAll ? [condExprAll] : undefined,
      this.fnByName,
    );

    let autoTemplates: string[] = [];
    let keepCounterExact = false;
    if ((isFor || s.k === "while") && initSlot !== undefined && initTerm) {
      const synth = synthesizeCountingAutoInvariants(
        s,
        initSlot,
        initTerm,
        modPaths,
        (boundExpr) => this.withSuppressedObligations(() => this.checkExpr(boundExpr, `${p}.c.r`, cloneState(st))),
      );
      autoTemplates = synth.templates;
      keepCounterExact =
        synth.unitStep &&
        autoTemplates.length > 0 &&
        !stmtsContainEarlyExit(s.body) &&
        (isFor || !stmtsContainContinue(s.body));
    }

    const loopSt = cloneState(st);
    this.havocModPaths(modPaths, loopSt, keepCounterExact ? `s${initSlot}` : undefined);
    if (initSlot !== undefined && autoTemplates.length > 0) {
      const hv = loopSt.env.get(`val:s${initSlot}`);
      if (hv) {
        const ph = `__I_s${initSlot}__`;
        for (const tmpl of autoTemplates) loopSt.assumptions.push(tmpl.replaceAll(ph, hv));
      }
    }

    for (let ii = 0; ii < invs.length; ii++) {
      const inv = invs[ii]!;
      const ip = `${p}.inv.${ii}`;
      const res = this.evalInvariantCond(inv, ip, loopSt, false);
      loopSt.assumptions.push(res.val.smt);
      if (!res.val.exact) loopSt.pathExact = false;
      if (res.val.havoced) loopSt.pathHavoced = true;
    }

    const condExpr = isDo ? undefined : s.cond;
    let condVal: TermVal = { smt: "true", exact: true };
    let exitFalseSt: SymState;
    let bodySt: SymState;
    if (!isDo && condExpr) {
      condVal = this.checkExpr(condExpr, `${p}.c`, loopSt);
      exitFalseSt = cloneState(loopSt);
      bodySt = cloneState(loopSt);
      if (!loopSt.terminated) {
        exitFalseSt.assumptions.push(`(not ${condVal.smt})`);
        exitFalseSt.pathExact &&= condVal.exact;
        exitFalseSt.pathHavoced ||= Boolean(condVal.havoced);
        bodySt.assumptions.push(condVal.smt);
        bodySt.pathExact &&= condVal.exact;
        bodySt.pathHavoced ||= Boolean(condVal.havoced);
      }
    } else if (!isDo && !condExpr) {
      exitFalseSt = cloneState(loopSt);
      exitFalseSt.terminated = true;
      bodySt = cloneState(loopSt);
    } else {
      exitFalseSt = cloneState(loopSt);
      bodySt = cloneState(loopSt);
    }

    const breaks: SymState[] = [];
    const continues: SymState[] = [];
    this.jumpFrames.push({ breaks, continues });
    this.loopDepth++;
    try {
      this.checkStmts(s.body, `${p}.b`, bodySt);
    } finally {
      this.loopDepth--;
      this.jumpFrames.pop();
    }

    const backEdges: SymState[] = [...continues];
    if (!bodySt.terminated) backEdges.push(bodySt);
    const doCondMutates = isDo && ((s.condPre && s.condPre.length > 0) || condModPaths.size > 0);
    for (const be of backEdges) {
      if (isFor && s.step && s.step.length > 0) {
        this.checkStmts(s.step, `${p}.u`, be);
        if (be.terminated) continue;
      }
      if (isDo) {
        for (let ii = 0; ii < invs.length; ii++) {
          const inv = invs[ii]!;
          const ip = `${p}.inv.${ii}`;
          const res = this.evalInvariantCond(inv, ip, be, true);
          if (!res.st.terminated) {
            this.addObligation("T010", "invariant (step)", ip, inv.pos, inv.range, res.st, res.val.smt, res.val.exact, res.val.havoced);
          }
        }
        if (s.condPre && s.condPre.length > 0) {
          this.checkStmts(s.condPre, `${p}.cp`, be);
          if (be.terminated) continue;
        }
        const dc = this.checkExpr(s.cond, `${p}.c`, be);
        if (be.terminated) continue;
        be.assumptions.push(dc.smt);
        be.pathExact &&= dc.exact;
        be.pathHavoced ||= Boolean(dc.havoced);
        if (doCondMutates) {
          for (let ii = 0; ii < invs.length; ii++) {
            const inv = invs[ii]!;
            const ip = `${p}.inv.${ii}`;
            const res = this.evalInvariantCond(inv, ip, be, true);
            if (!res.st.terminated) {
              this.addObligation("T010", "invariant (post-cond)", ip, inv.pos, inv.range, res.st, res.val.smt, res.val.exact, res.val.havoced);
            }
          }
        }
      } else {
        for (let ii = 0; ii < invs.length; ii++) {
          const inv = invs[ii]!;
          const ip = `${p}.inv.${ii}`;
          const res = this.evalInvariantCond(inv, ip, be, true);
          if (!res.st.terminated) {
            this.addObligation("T010", "invariant (step)", ip, inv.pos, inv.range, res.st, res.val.smt, res.val.exact, res.val.havoced);
          }
        }
      }
    }

    const applyJoinedLoopExits = (exits: readonly SymState[]): void => {
      if (exits.length === 0) {
        st.terminated = true;
        return;
      }
      let acc = cloneState(exits[0]!);
      if (exits.length > 1) {
        for (let i = 1; i < exits.length; i++) {
          const merged = cloneState(loopSt);
          const sel = this.fresh("Bool", "loop_exit");
          this.joinInto(merged, acc, exits[i]!, sel, loopSt.assumptions.length, true, true);
          acc = merged;
        }
        if (exits.some((ex) => !ex.pathExact)) acc.pathExact = false;
        acc.pathHavoced = true;
      }
      st.env = acc.env;
      st.inexact = acc.inexact;
      st.havoced = acc.havoced;
      st.assumptions = acc.assumptions;
      st.pathExact = acc.pathExact;
      st.pathHavoced = acc.pathHavoced;
      st.terminated = false;
    };

    if (isDo && breaks.length === 0 && backEdges.length === 0) {
      st.terminated = true;
    } else if (!isDo && breaks.length > 0 && breaks.length <= MAX_JOINED_LOOP_EXITS) {
      const exits: SymState[] = [];
      if (!exitFalseSt.terminated) exits.push(exitFalseSt);
      for (const b of breaks) {
        const bx = cloneState(b);
        bx.terminated = false;
        exits.push(bx);
      }
      applyJoinedLoopExits(exits);
    } else if (
      isDo &&
      breaks.length > 0 &&
      backEdges.length === 0 &&
      breaks.length <= MAX_JOINED_LOOP_EXITS
    ) {
      const exits = breaks.map((b) => {
        const bx = cloneState(b);
        bx.terminated = false;
        return bx;
      });
      applyJoinedLoopExits(exits);
    } else if (breaks.length > 0 || isDo) {
      this.havocModPaths(modPaths, st);
      if (!isDo && !exitFalseSt.terminated) {
        if (!exitFalseSt.pathExact) st.pathExact = false;
        if (exitFalseSt.pathHavoced) st.pathHavoced = true;
      } else if (isDo) {
        if (!exitFalseSt.pathExact || backEdges.some((be) => !be.terminated && !be.pathExact)) {
          st.pathExact = false;
        }
        if (exitFalseSt.pathHavoced || backEdges.some((be) => !be.terminated && be.pathHavoced)) {
          st.pathHavoced = true;
        }
      }
      if (breaks.length > 0) {
        if (breaks.some((b) => !b.pathExact)) st.pathExact = false;
        if (breaks.some((b) => b.pathHavoced)) st.pathHavoced = true;
      }
      if (isDo && breaks.length === 0 && !doCondMutates) {
        for (let ii = 0; ii < invs.length; ii++) {
          const inv = invs[ii]!;
          const res = this.evalInvariantCond(inv, `${p}.inv.${ii}`, st, false);
          st.assumptions.push(res.val.smt);
          if (!res.val.exact) st.pathExact = false;
          if (res.val.havoced) st.pathHavoced = true;
        }
        const dc = this.withSuppressedObligations(() => this.checkExpr(s.cond, `${p}.c`, cloneState(st)));
        st.assumptions.push(`(not ${dc.smt})`);
        if (!dc.exact) st.pathExact = false;
        if (dc.havoced) st.pathHavoced = true;
      }
    } else if (exitFalseSt.terminated) {
      st.terminated = true;
    } else {
      st.env = exitFalseSt.env;
      st.inexact = exitFalseSt.inexact;
      st.havoced = exitFalseSt.havoced;
      st.assumptions = exitFalseSt.assumptions;
      st.pathExact = exitFalseSt.pathExact;
      st.pathHavoced = exitFalseSt.pathHavoced;
    }
  }

  private checkEnsuresAtReturn(retVal: TermVal | undefined, st: SymState): void {
    if (this.fn.ensures.length === 0) return;
    const savedReturns = this.ensuresReturns;
    for (let ei = 0; ei < this.fn.ensures.length; ei++) {
      const ens = this.fn.ensures[ei]!;
      const ep = `ens.${ei}`;
      const ensSt = cloneState(st);
      if (retVal && this.fn.ret.k !== "void" && this.fn.ret.k !== "never") {
        const slot = this.slotById.get(ens.resultSlot);
        this.bindPathFromVal(
          ensSt,
          `s${ens.resultSlot}`,
          slot?.ty ?? this.fn.ret,
          retVal,
          slot?.name ?? "__ret",
          false,
        );
      }
      const collected: { readonly st: SymState; readonly val: TermVal }[] = [];
      const savedOblLen = this.obligations.length;
      this.ensuresReturns = collected;
      try {
        this.withContractContext({ kind: "T005", label: "ensures" }, () =>
          this.checkStmts(ens.body, `${ep}.b`, ensSt),
        );
      } finally {
        this.ensuresReturns = savedReturns;
      }
      const emittedPanicT005 = this.obligations.slice(savedOblLen).some((o) => o.kind === "T005");
      if (collected.length === 0) {
        if (!emittedPanicT005) {
          this.addObligation("T005", "ensures postcondition", ep, ens.pos, ens.range, ensSt, "false", false, false);
        }
      } else {
        for (const item of collected) {
          this.addObligation(
            "T005",
            "ensures postcondition",
            ep,
            ens.pos,
            ens.range,
            item.st,
            item.val.smt,
            item.val.exact,
            item.val.havoced,
          );
        }
      }
    }
  }

  private checkStmts(stmts: readonly IrStmt[], prefix: string, st: SymState): void {
    for (let i = 0; i < stmts.length; i++) {
      if (st.terminated) break;
      this.checkStmt(stmts[i]!, `${prefix}.${i}`, st);
    }
  }

  private checkStmt(s: IrStmt, p: string, st: SymState): void {
    if (st.terminated) return;
    switch (s.k) {
      case "drop":
      case "dropField":
      case "resourceDrop":
        return;

      case "let": {
        const slot = this.slotById.get(s.slot);
        const name = slot?.name ?? `s${s.slot}`;
        if (s.init) {
          const v = this.checkExpr(s.init, `${p}.init`, st);
          if (st.terminated) return;
          this.bindPathFromVal(st, `s${s.slot}`, s.ty, v, name, this.loopDepth === 0);
        } else {
          this.initPath(st, `s${s.slot}`, s.ty, name, false, false);
        }
        return;
      }

      case "assign": {
        const v = this.checkExpr(s.value, `${p}.v`, st);
        if (st.terminated) return;
        const slot = this.slotById.get(s.slot);
        this.bindPathFromVal(st, `s${s.slot}`, s.ty, v, slot?.name ?? `s${s.slot}`, false);
        return;
      }

      case "fieldAssign": {
        this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        const v = this.checkExpr(s.value, `${p}.v`, st);
        if (st.terminated) return;
        const base = placePathOf(s.target);
        if (base) {
          const fp = `${base}.${s.field}`;
          const disp = this.pathDisplay.get(fp) ?? `${base}.${s.field}`;
          this.bindPathFromVal(st, fp, s.ty, v, disp, false);
        }
        return;
      }

      case "expr":
        this.checkExpr(s.expr, `${p}.x`, st);
        return;

      case "vecPush": {
        const tv = this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        this.checkExpr(s.value, `${p}.v`, st);
        if (st.terminated) return;
        const cur = this.containerLenOf(s.target, tv, st);
        const nv = this.fresh("Int", "vpush", [0n, MAX_U32]);
        st.assumptions.push(`(= ${nv} (+ ${cur.smt} 1))`);
        this.updateContainerLen(s.target, st, nv, cur.exact, cur.havoced);
        return;
      }

      case "vecReserve":
        this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        this.checkExpr(s.minCap, `${p}.m`, st);
        return;

      case "vecExtendFromSlice": {
        const tv = this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        const sv = this.checkExpr(s.src, `${p}.s`, st);
        if (st.terminated) return;
        const cur = this.containerLenOf(s.target, tv, st);
        const sl = this.containerLenOf(s.src, sv, st);
        const nv = this.fresh("Int", "vext", [0n, MAX_U32]);
        st.assumptions.push(`(= ${nv} (+ ${cur.smt} ${sl.smt}))`);
        this.updateContainerLen(s.target, st, nv, cur.exact && sl.exact, cur.havoced || sl.havoced);
        return;
      }

      case "vecClear":
      case "poolClear":
        this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        this.updateContainerLen(s.target, st, "0", true, false);
        return;

      case "sliceSet": {
        const tv = this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        const idx = this.checkExpr(s.index, `${p}.i`, st);
        if (st.terminated) return;
        this.checkExpr(s.value, `${p}.v`, st);
        if (st.terminated) return;
        const cur = this.containerLenOf(s.target, tv, st);
        if (s.checked) {
          const ok = `(and (>= ${idx.smt} 0) (< ${idx.smt} ${cur.smt}))`;
          this.addObligation(
            "T002",
            "index in bounds [0, length)",
            p,
            s.pos,
            s.range,
            st,
            ok,
            idx.exact && cur.exact,
            Boolean(idx.havoced || cur.havoced),
          );
          st.assumptions.push(ok);
        }
        return;
      }

      case "sliceFill":
        this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        this.checkExpr(s.value, `${p}.v`, st);
        return;

      case "sliceCopyFrom": {
        const tv = this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        const sv = this.checkExpr(s.src, `${p}.s`, st);
        if (st.terminated) return;
        const dstLen = this.containerLenOf(s.target, tv, st);
        const srcLen = this.containerLenOf(s.src, sv, st);
        if (s.checked !== false) {
          const ok = `(= ${dstLen.smt} ${srcLen.smt})`;
          this.addObligation(
            "T002",
            "copyFrom length match (dst.length === src.length)",
            p,
            s.pos,
            s.range,
            st,
            ok,
            dstLen.exact && srcLen.exact,
            dstLen.havoced || srcLen.havoced,
          );
          st.assumptions.push(ok);
        }
        return;
      }

      case "poolSet":
        this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        this.checkExpr(s.handle, `${p}.h`, st);
        if (st.terminated) return;
        this.checkExpr(s.value, `${p}.v`, st);
        return;

      case "arenaReset":
        this.checkExpr(s.target, `${p}.t`, st);
        return;

      case "arenaRewind":
        this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        this.checkExpr(s.mark, `${p}.m`, st);
        return;

      case "resourceInit":
        this.checkExpr(s.value, `${p}.v`, st);
        if (st.terminated) return;
        if (s.ctx) this.checkExpr(s.ctx, `${p}.c`, st);
        return;

      case "ptrWrite":
        this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        this.checkExpr(s.value, `${p}.v`, st);
        return;

      case "requires": {
        const cond = this.withContractContext({ kind: "T004", label: "requires" }, () =>
          this.checkExpr(s.cond, `${p}.c`, st),
        );
        if (st.terminated) return;
        st.assumptions.push(cond.smt);
        st.pathExact &&= cond.exact;
        st.pathHavoced ||= Boolean(cond.havoced);
        return;
      }

      case "if": {
        const cond = this.checkExpr(s.cond, `${p}.c`, st);
        if (st.terminated) return;
        const baseLen = st.assumptions.length;
        const thenSt = cloneState(st);
        thenSt.assumptions.push(cond.smt);
        thenSt.pathExact &&= cond.exact;
        thenSt.pathHavoced ||= Boolean(cond.havoced);
        this.checkStmts(s.then, `${p}.t`, thenSt);
        const elseSt = cloneState(st);
        elseSt.assumptions.push(`(not ${cond.smt})`);
        elseSt.pathExact &&= cond.exact;
        elseSt.pathHavoced ||= Boolean(cond.havoced);
        if (s.else) this.checkStmts(s.else, `${p}.e`, elseSt);
        this.joinInto(st, thenSt, elseSt, cond.smt, baseLen, cond.exact, Boolean(cond.havoced));
        return;
      }

      case "while":
      case "doWhile":
      case "for":
        this.checkLoop(s, p, st);
        return;

      case "switch": {
        const disc = this.checkExpr(s.disc, `${p}.d`, st);
        if (st.terminated) return;
        const discTy = unwrapBorrow(s.disc.ty);
        const branchStates: SymState[] = [];
        let seenDefault = false;
        const joinPair = (a: SymState, b: SymState): SymState => {
          const merged = cloneState(st);
          const dummy = this.fresh("Bool", "sw_br");
          this.joinInto(merged, a, b, dummy, st.assumptions.length, disc.exact, Boolean(disc.havoced));
          return merged;
        };

        const caseInfo: ({ readonly disj: string; readonly exact: boolean; readonly havoced: boolean } | undefined)[] =
          new Array(s.cases.length);
        const allNonDefaultNegs: string[] = [];
        let allNonDefaultExact = true;
        let allNonDefaultHavoced = false;
        for (let ci = 0; ci < s.cases.length; ci++) {
          const c = s.cases[ci]!;
          if (c.isDefault) continue;
          const caseConds: string[] = [];
          let cExact = disc.exact;
          let cHavoced = Boolean(disc.havoced);
          for (let vi = 0; vi < c.values.length; vi++) {
            const cv = this.checkExpr(c.values[vi]!, `${p}.cv.${ci}.${vi}`, st);
            const canEq = isIntType(discTy) || discTy.k === "bool" || isStrTagType(discTy);
            const eq = canEq ? `(= ${disc.smt} ${cv.smt})` : this.fresh("Bool", "case_eq");
            caseConds.push(eq);
            if (!canEq || !cv.exact) cExact = false;
            if (cv.havoced) cHavoced = true;
          }
          if (caseConds.length > 0) {
            const disj = caseConds.length === 1 ? caseConds[0]! : `(or ${caseConds.join(" ")})`;
            caseInfo[ci] = { disj, exact: cExact, havoced: cHavoced };
            allNonDefaultNegs.push(`(not ${disj})`);
            if (!cExact) allNonDefaultExact = false;
            if (cHavoced) allNonDefaultHavoced = true;
          }
        }

        const priorNegs: string[] = [];
        let priorExact = true;
        let priorHavoced = false;
        for (let ci = 0; ci < s.cases.length; ci++) {
          const c = s.cases[ci]!;
          const clSt = cloneState(st);
          if (c.isDefault) {
            seenDefault = true;
            for (const neg of allNonDefaultNegs) clSt.assumptions.push(neg);
            clSt.pathExact &&= allNonDefaultExact;
            clSt.pathHavoced ||= allNonDefaultHavoced;
          } else {
            for (const neg of priorNegs) clSt.assumptions.push(neg);
            clSt.pathExact &&= priorExact;
            clSt.pathHavoced ||= priorHavoced;
            const info = caseInfo[ci];
            if (info) {
              clSt.assumptions.push(info.disj);
              clSt.pathExact &&= info.exact;
              clSt.pathHavoced ||= info.havoced;
              priorNegs.push(`(not ${info.disj})`);
              if (!info.exact) priorExact = false;
              if (info.havoced) priorHavoced = true;
            }
          }
          const swBreaks: SymState[] = [];
          this.jumpFrames.push({ breaks: swBreaks });
          try {
            this.checkStmts(c.body, `${p}.c.${ci}`, clSt);
          } finally {
            this.jumpFrames.pop();
          }
          for (const br of swBreaks) {
            br.terminated = false;
            branchStates.push(br);
          }
          if (!clSt.terminated) branchStates.push(clSt);
        }
        if (!seenDefault) {
          const noMatchSt = cloneState(st);
          for (const neg of allNonDefaultNegs) noMatchSt.assumptions.push(neg);
          noMatchSt.pathExact &&= allNonDefaultExact;
          noMatchSt.pathHavoced ||= allNonDefaultHavoced;
          branchStates.push(noMatchSt);
        }
        if (branchStates.length === 0) {
          st.terminated = true;
          return;
        }
        let acc = branchStates[0]!;
        for (let i = 1; i < branchStates.length; i++) acc = joinPair(acc, branchStates[i]!);
        st.env = acc.env;
        st.inexact = acc.inexact;
        st.havoced = acc.havoced;
        st.assumptions = acc.assumptions;
        st.pathExact = acc.pathExact;
        st.pathHavoced = acc.pathHavoced;
        st.terminated = false;
        return;
      }

      case "break": {
        const frame = this.jumpFrames.at(-1);
        frame?.breaks.push(cloneState(st));
        st.terminated = true;
        return;
      }

      case "continue": {
        for (let i = this.jumpFrames.length - 1; i >= 0; i--) {
          if (this.jumpFrames[i]!.continues) {
            this.jumpFrames[i]!.continues!.push(cloneState(st));
            break;
          }
        }
        st.terminated = true;
        return;
      }

      case "return": {
        if (this.ensuresReturns) {
          const val = s.value
            ? this.checkExpr(s.value, `${p}.v`, st)
            : ({ smt: "false", exact: true } as const);
          if (!st.terminated) this.ensuresReturns.push({ st: cloneState(st), val });
          st.terminated = true;
          return;
        }
        const retVal = s.value ? this.checkExpr(s.value, `${p}.v`, st) : undefined;
        if (!st.terminated) this.checkEnsuresAtReturn(retVal, st);
        st.terminated = true;
        return;
      }
    }
  }

  run(): void {
    const st: SymState = {
      terminated: false,
      env: new Map(),
      inexact: new Set(),
      havoced: new Set(),
      assumptions: [],
      modelVars: new Map(),
      pathExact: true,
      pathHavoced: false,
    };
    for (const p of this.fn.params) {
      this.initPath(st, `s${p.id}`, p.ty, p.name, true, false);
    }
    this.checkStmts(this.fn.body, "s", st);
    if (!st.terminated) this.checkEnsuresAtReturn(undefined, st);
  }
}
