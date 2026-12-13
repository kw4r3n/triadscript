// Synchronous Typed-IR symbolic execution engine and SMT-LIB2 verification condition generator.
import type {
  IrExpr,
  IrFn,
  IrPos,
  IrRange,
  IrSlot,
  IrSlotId,
  IrStmt,
} from "./ir.ts";
import {
  MAX_U32,
  inBounds,
  intBoundOf,
  isContainerType,
  isIntType,
  isStrTagType,
  rangeFromPos,
  smtInt,
} from "./ir-rt-traps.ts";
import { envKeyMatchesPath, placePathOf } from "./prove-loop.ts";
import { checkIrExpr } from "./prove-smt-expr.ts";
import {
  checkIrEnsuresAtReturn,
  checkIrLoop,
  checkIrStmt,
  checkIrStmts,
  havocCallArgPaths as havocCallArgPathsImpl,
  havocModPaths as havocModPathsImpl,
} from "./prove-smt-stmt.ts";
import {
  type InternalNoMinDivQuery,
  type ObligationKind,
  type ObligationStatus,
  type PendingObligation,
  type ProverHost,
  type SymState,
  type TermVal,
} from "./prove-smt-types.ts";
import { unwrapBorrow, type StrictType } from "./strict-types.ts";

export type { ObligationKind, ObligationStatus, PendingObligation };

/** Synchronous symbolic executor generating SMT preamble and verification obligations for one `IrFn`. */
export class IrFnProver implements ProverHost {

  readonly fn: IrFn;
  readonly fnByName: ReadonlyMap<string, IrFn>;
  readonly preamble: string[] = [];
  readonly obligations: PendingObligation[] = [];
  readonly internalNoMinDivQueries: InternalNoMinDivQuery[] = [];
  nonLinear = false;

  vid = 0;
  slotById = new Map<IrSlotId, IrSlot>();
  readonly tagIds = new Map<string, bigint>();
  keySort = new Map<string, "Int" | "Bool">();
  pathTypes = new Map<string, StrictType>();
  pathDisplay = new Map<string, string>();
  loopDepth = 0;
  jumpFrames: { breaks: SymState[]; continues?: SymState[] }[] = [];
  ensuresReturns: { readonly st: SymState; readonly val: TermVal }[] | undefined;
  contractContext: { readonly kind: "T004" | "T005" | "T010"; readonly label: string } | undefined;
  suppressObligations = false;
  suppressedObligationCount = 0;

  constructor(fn: IrFn, fnByName: ReadonlyMap<string, IrFn>) {
    this.fn = fn;
    this.fnByName = fnByName;
    for (const s of fn.slots) this.slotById.set(s.id, s);
  }

  withContractContext<T>(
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

  withSuppressedObligations<T>(run: () => T): T {
    const prev = this.suppressObligations;
    this.suppressObligations = true;
    try {
      return run();
    } finally {
      this.suppressObligations = prev;
    }
  }

  withIsolatedContractScope<T>(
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

  tagId(s: string): bigint {
    let id = this.tagIds.get(s);
    if (id === undefined) {
      id = BigInt(this.tagIds.size + 1);
      this.tagIds.set(s, id);
    }
    return id;
  }

  fresh(sort: "Int" | "Bool", hint: string, bounds?: readonly [bigint, bigint]): string {
    const clean = hint.replace(/[^a-zA-Z0-9_]/g, "_") || "v";
    const name = `${clean}_${++this.vid}`;
    this.preamble.push(`(declare-const ${name} ${sort})`);
    if (bounds && sort === "Int") {
      this.preamble.push(`(assert ${inBounds(name, bounds[0], bounds[1])})`);
    }
    return name;
  }

  freshScalar(ty: StrictType, hint: string): string {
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

  setEnv(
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

  clearPathKeys(st: SymState, path: string): void {
    for (const k of st.env.keys()) {
      if (envKeyMatchesPath(k, path)) {
        st.env.delete(k);
        st.inexact.delete(k);
        st.havoced.delete(k);
      }
    }
  }

  initPath(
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

  bindPathFromVal(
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

  markPathInexact(st: SymState, path: string): void {
    for (const k of st.env.keys()) {
      if (envKeyMatchesPath(k, path)) st.inexact.add(k);
    }
  }

  readPathVal(st: Readonly<SymState>, path: string, ty: StrictType): TermVal {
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

  addObligation(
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
    if (this.suppressObligations) {
      this.suppressedObligationCount++;
      return;
    }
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

  joinInto(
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

  mergeCondVals(c: TermVal, tv: TermVal, fv: TermVal, ty: StrictType): TermVal {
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

  containerLenOf(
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

  updateContainerLen(
    target: IrExpr,
    st: SymState,
    newLen: string,
    exact: boolean,
    havoced: boolean,
  ): void {
    const pp = placePathOf(target);
    if (pp) this.setEnv(st, `len:${pp}`, "Int", newLen, exact, havoced);
  }

  allocFreshCalleeRet(ty: StrictType, hint: string): TermVal {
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

  checkExpr(e: IrExpr, p: string, st: SymState): TermVal {
    return checkIrExpr(this, e, p, st);
  }

  havocCallArgPaths(
    st: SymState,
    argRootPath: string,
    argRootTy: StrictType,
    targetPaths: readonly string[],
  ): void {
    havocCallArgPathsImpl(this, st, argRootPath, argRootTy, targetPaths);
  }

  havocModPaths(modPaths: ReadonlySet<string>, st: SymState, exactKeepPath?: string): void {
    havocModPathsImpl(this, modPaths, st, exactKeepPath);
  }

  checkLoop(
    s: Extract<IrStmt, { readonly k: "while" | "doWhile" | "for" }>,
    p: string,
    st: SymState,
  ): void {
    checkIrLoop(this, s, p, st);
  }

  checkEnsuresAtReturn(retVal: TermVal | undefined, st: SymState): void {
    checkIrEnsuresAtReturn(this, retVal, st);
  }

  checkStmts(stmts: readonly IrStmt[], prefix: string, st: SymState): void {
    checkIrStmts(this, stmts, prefix, st);
  }

  checkStmt(s: IrStmt, p: string, st: SymState): void {
    checkIrStmt(this, s, p, st);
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
