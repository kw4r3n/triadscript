// Typed-IR symbolic statement, loop invariant/exit, ensures, and path-havoc verification logic for prove-smt.ts.
import type { IrLoopInvariant, IrSlotId, IrStmt } from "./ir.ts";
import { MAX_U32, intBoundOf, isIntType, isStrTagType } from "./ir-rt-traps.ts";
import {
  collectModPathsFrom,
  pathIsInside,
  placePathOf,
  stmtsContainContinue,
  stmtsContainEarlyExit,
  synthesizeCountingAutoInvariants,
} from "./prove-loop.ts";
import {
  MAX_JOINED_LOOP_EXITS,
  cloneState,
  parentPlacePath,
  type ProverHost,
  type SymState,
  type TermVal,
} from "./prove-smt-types.ts";
import { unwrapBorrow, type StrictType } from "./strict-types.ts";

export function havocCallArgPaths(
  h: ProverHost,
  st: SymState,
  argRootPath: string,
  argRootTy: StrictType,
  targetPaths: readonly string[],
): void {
  if (targetPaths.length === 0) return;
  const resolved = new Set<string>();
  for (const tp of targetPaths) {
    let cur: string | undefined = tp;
    while (cur !== undefined && cur !== argRootPath && !h.pathTypes.has(cur)) {
      cur = parentPlacePath(cur);
    }
    resolved.add(
      cur !== undefined && (cur === argRootPath || h.pathTypes.has(cur)) ? cur : argRootPath,
    );
  }
  const sorted = [...resolved].sort((a, b) => a.length - b.length);
  const done: string[] = [];
  for (const p of sorted) {
    if (done.some((d) => pathIsInside(p, d))) continue;
    done.push(p);
    const ty = h.pathTypes.get(p) ?? (p === argRootPath ? argRootTy : undefined);
    if (!ty) continue;
    const disp = h.pathDisplay.get(p) ?? p;
    h.clearPathKeys(st, p);
    h.initPath(st, p, ty, disp, false, false);
    h.markPathInexact(st, p);
  }
}

export function havocModPaths(
  h: ProverHost,
  modPaths: ReadonlySet<string>,
  st: SymState,
  exactKeepPath?: string,
): void {
  const pathsToHavoc = new Set<string>();
  for (const p of h.pathTypes.keys()) {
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
    const ty = h.pathTypes.get(p);
    if (!ty) continue;
    const disp = h.pathDisplay.get(p) ?? p;
    h.clearPathKeys(st, p);
    h.initPath(st, p, ty, `h_${disp}`, false, p !== exactKeepPath);
  }
}

function evalInvariantCond(
  h: ProverHost,
  inv: IrLoopInvariant,
  invPath: string,
  st: SymState,
  emitSubObligations: boolean,
): { readonly val: TermVal; readonly st: SymState } {
  const subSt = cloneState(st);
  if (emitSubObligations) {
    return h.withContractContext({ kind: "T010", label: "invariant" }, () => {
      if (inv.pre && inv.pre.length > 0) h.checkStmts(inv.pre, `${invPath}.pre`, subSt);
      const val = h.checkExpr(inv.cond, `${invPath}.c`, subSt);
      return { val, st: subSt };
    });
  }
  const baseLen = st.assumptions.length;
  const val = h.withSuppressedObligations(() => {
    if (inv.pre && inv.pre.length > 0) h.checkStmts(inv.pre, `${invPath}.pre`, subSt);
    return h.checkExpr(inv.cond, `${invPath}.c`, subSt);
  });
  for (let i = baseLen; i < subSt.assumptions.length; i++) {
    st.assumptions.push(subSt.assumptions[i]!);
  }
  return { val, st };
}

export function checkIrLoop(
  h: ProverHost,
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
    h.checkStmts(s.init, `${p}.i`, st);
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
  } else if (isFor && (!s.init || s.init.length === 0) && s.step && s.step.length === 1) {
    const st0 = s.step[0]!;
    if (st0.k === "assign") {
      const v = st.env.get(`val:s${st0.slot}`);
      if (intBoundOf(st0.ty) && v !== undefined && !st.inexact.has(`val:s${st0.slot}`) && !st.havoced.has(`val:s${st0.slot}`)) {
        initSlot = st0.slot;
        initTerm = v;
      }
    }
  }

  for (let ii = 0; ii < invs.length; ii++) {
    const inv = invs[ii]!;
    const ip = `${p}.inv.${ii}`;
    const res = evalInvariantCond(h, inv, ip, st, true);
    if (!res.st.terminated) {
      h.addObligation("T010", "invariant (entry)", ip, inv.pos, inv.range, res.st, res.val.smt, res.val.exact, res.val.havoced);
    }
  }

  const loopStmts: IrStmt[] = [...s.body];
  if (isFor && s.step) loopStmts.push(...s.step);
  if (isDo && s.condPre) loopStmts.push(...s.condPre);
  const condExprAll = s.cond;
  const modPaths = collectModPathsFrom(loopStmts, condExprAll ? [condExprAll] : undefined, h.fnByName);
  const condModPaths = collectModPathsFrom(
    isDo && s.condPre ? s.condPre : [],
    condExprAll ? [condExprAll] : undefined,
    h.fnByName,
  );

  let autoTemplates: string[] = [];
  let keepCounterExact = false;
  if ((isFor || s.k === "while") && initSlot !== undefined && initTerm) {
    const synth = synthesizeCountingAutoInvariants(
      s,
      initSlot,
      initTerm,
      modPaths,
      (boundExpr) => {
        const subSt = cloneState(st);
        const baseLen = subSt.assumptions.length;
        const prevSuppressed = h.suppressedObligationCount;
        const val = h.withSuppressedObligations(() => h.checkExpr(boundExpr, `${p}.c.r`, subSt));
        if (!subSt.terminated && h.suppressedObligationCount === prevSuppressed) {
          for (let i = baseLen; i < subSt.assumptions.length; i++) st.assumptions.push(subSt.assumptions[i]!);
        }
        return val;
      },
    );
    autoTemplates = synth.templates;
    keepCounterExact =
      synth.unitStep &&
      autoTemplates.length > 0 &&
      !stmtsContainEarlyExit(s.body) &&
      (isFor || !stmtsContainContinue(s.body));
  }

  const loopSt = cloneState(st);
  h.havocModPaths(modPaths, loopSt, keepCounterExact ? `s${initSlot}` : undefined);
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
    const res = evalInvariantCond(h, inv, ip, loopSt, false);
    loopSt.assumptions.push(res.val.smt);
    if (!res.val.exact) loopSt.pathExact = false;
    if (res.val.havoced) loopSt.pathHavoced = true;
  }

  const condExpr = isDo ? undefined : s.cond;
  let condVal: TermVal = { smt: "true", exact: true };
  let exitFalseSt: SymState;
  let bodySt: SymState;
  if (!isDo && condExpr) {
    condVal = h.checkExpr(condExpr, `${p}.c`, loopSt);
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
  h.jumpFrames.push({ breaks, continues });
  h.loopDepth++;
  try {
    h.checkStmts(s.body, `${p}.b`, bodySt);
  } finally {
    h.loopDepth--;
    h.jumpFrames.pop();
  }

  const backEdges: SymState[] = [...continues];
  if (!bodySt.terminated) backEdges.push(bodySt);
  const doCondMutates = isDo && ((s.condPre && s.condPre.length > 0) || condModPaths.size > 0);
  for (const be of backEdges) {
    if (isFor && s.step && s.step.length > 0) {
      h.checkStmts(s.step, `${p}.u`, be);
      if (be.terminated) continue;
    }
    if (isDo) {
      for (let ii = 0; ii < invs.length; ii++) {
        const inv = invs[ii]!;
        const ip = `${p}.inv.${ii}`;
        const res = evalInvariantCond(h, inv, ip, be, true);
        if (!res.st.terminated) {
          h.addObligation("T010", "invariant (step)", ip, inv.pos, inv.range, res.st, res.val.smt, res.val.exact, res.val.havoced);
        }
      }
      if (s.condPre && s.condPre.length > 0) {
        h.checkStmts(s.condPre, `${p}.cp`, be);
        if (be.terminated) continue;
      }
      const dc = h.checkExpr(s.cond, `${p}.c`, be);
      if (be.terminated) continue;
      be.assumptions.push(dc.smt);
      be.pathExact &&= dc.exact;
      be.pathHavoced ||= Boolean(dc.havoced);
      if (doCondMutates) {
        for (let ii = 0; ii < invs.length; ii++) {
          const inv = invs[ii]!;
          const ip = `${p}.inv.${ii}`;
          const res = evalInvariantCond(h, inv, ip, be, true);
          if (!res.st.terminated) {
            h.addObligation("T010", "invariant (post-cond)", ip, inv.pos, inv.range, res.st, res.val.smt, res.val.exact, res.val.havoced);
          }
        }
      }
    } else {
      for (let ii = 0; ii < invs.length; ii++) {
        const inv = invs[ii]!;
        const ip = `${p}.inv.${ii}`;
        const res = evalInvariantCond(h, inv, ip, be, true);
        if (!res.st.terminated) {
          h.addObligation("T010", "invariant (step)", ip, inv.pos, inv.range, res.st, res.val.smt, res.val.exact, res.val.havoced);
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
        const sel = h.fresh("Bool", "loop_exit");
        h.joinInto(merged, acc, exits[i]!, sel, loopSt.assumptions.length, true, true);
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
  } else if (isDo && backEdges.length === 0 && breaks.length === 0) {
    st.terminated = true;
  } else if (breaks.length > 0 || isDo) {
    h.havocModPaths(modPaths, st);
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
        const res = evalInvariantCond(h, inv, `${p}.inv.${ii}`, st, false);
        st.assumptions.push(res.val.smt);
        if (!res.val.exact) st.pathExact = false;
        if (res.val.havoced) st.pathHavoced = true;
      }
      const condSt = cloneState(st);
      const condBaseLen = condSt.assumptions.length;
      const dc = h.withSuppressedObligations(() => h.checkExpr(s.cond, `${p}.c`, condSt));
      if (!condSt.terminated) {
        for (let i = condBaseLen; i < condSt.assumptions.length; i++) st.assumptions.push(condSt.assumptions[i]!);
      }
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

export function checkIrEnsuresAtReturn(
  h: ProverHost,
  retVal: TermVal | undefined,
  st: SymState,
): void {
  if (h.fn.ensures.length === 0) return;
  const savedReturns = h.ensuresReturns;
  for (let ei = 0; ei < h.fn.ensures.length; ei++) {
    const ens = h.fn.ensures[ei]!;
    const ep = `ens.${ei}`;
    const ensSt = cloneState(st);
    if (retVal && h.fn.ret.k !== "void" && h.fn.ret.k !== "never") {
      const slot = h.slotById.get(ens.resultSlot);
      h.bindPathFromVal(
        ensSt,
        `s${ens.resultSlot}`,
        slot?.ty ?? h.fn.ret,
        retVal,
        slot?.name ?? "__ret",
        false,
      );
    }
    const collected: { readonly st: SymState; readonly val: TermVal }[] = [];
    const savedOblLen = h.obligations.length;
    h.ensuresReturns = collected;
    try {
      h.withContractContext({ kind: "T005", label: "ensures" }, () =>
        h.checkStmts(ens.body, `${ep}.b`, ensSt),
      );
    } finally {
      h.ensuresReturns = savedReturns;
    }
    const emittedPanicT005 = h.obligations.slice(savedOblLen).some((o) => o.kind === "T005");
    if (collected.length === 0) {
      if (!emittedPanicT005) {
        h.addObligation("T005", "ensures postcondition", ep, ens.pos, ens.range, ensSt, "false", false, false);
      }
    } else {
      for (const item of collected) {
        h.addObligation(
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

export function checkIrStmts(h: ProverHost, stmts: readonly IrStmt[], prefix: string, st: SymState): void {
  for (let i = 0; i < stmts.length; i++) {
    if (st.terminated) break;
    h.checkStmt(stmts[i]!, `${prefix}.${i}`, st);
  }
}

export function checkIrStmt(h: ProverHost, s: IrStmt, p: string, st: SymState): void {
  if (st.terminated) return;
  switch (s.k) {
    case "drop":
    case "dropField":
    case "resourceDrop":
      return;

    case "let": {
      const slot = h.slotById.get(s.slot);
      const name = slot?.name ?? `s${s.slot}`;
      if (s.init) {
        const v = h.checkExpr(s.init, `${p}.init`, st);
        if (st.terminated) return;
        h.bindPathFromVal(st, `s${s.slot}`, s.ty, v, name, h.loopDepth === 0);
      } else {
        h.initPath(st, `s${s.slot}`, s.ty, name, false, false);
      }
      return;
    }

    case "assign": {
      const v = h.checkExpr(s.value, `${p}.v`, st);
      if (st.terminated) return;
      const slot = h.slotById.get(s.slot);
      h.bindPathFromVal(st, `s${s.slot}`, s.ty, v, slot?.name ?? `s${s.slot}`, false);
      return;
    }

    case "fieldAssign": {
      h.checkExpr(s.target, `${p}.t`, st);
      if (st.terminated) return;
      const v = h.checkExpr(s.value, `${p}.v`, st);
      if (st.terminated) return;
      const base = placePathOf(s.target);
      if (base) {
        const fp = `${base}.${s.field}`;
        const disp = h.pathDisplay.get(fp) ?? `${base}.${s.field}`;
        h.bindPathFromVal(st, fp, s.ty, v, disp, false);
      }
      return;
    }

    case "expr":
      h.checkExpr(s.expr, `${p}.x`, st);
      return;

    case "vecPush": {
      const tv = h.checkExpr(s.target, `${p}.t`, st);
      if (st.terminated) return;
      h.checkExpr(s.value, `${p}.v`, st);
      if (st.terminated) return;
      const cur = h.containerLenOf(s.target, tv, st);
      const nv = h.fresh("Int", "vpush", [0n, MAX_U32]);
      st.assumptions.push(`(= ${nv} (+ ${cur.smt} 1))`);
      h.updateContainerLen(s.target, st, nv, cur.exact, cur.havoced);
      return;
    }

    case "vecReserve":
      h.checkExpr(s.target, `${p}.t`, st);
      if (st.terminated) return;
      h.checkExpr(s.minCap, `${p}.m`, st);
      return;

    case "vecExtendFromSlice": {
      const tv = h.checkExpr(s.target, `${p}.t`, st);
      if (st.terminated) return;
      const sv = h.checkExpr(s.src, `${p}.s`, st);
      if (st.terminated) return;
      const cur = h.containerLenOf(s.target, tv, st);
      const sl = h.containerLenOf(s.src, sv, st);
      const nv = h.fresh("Int", "vext", [0n, MAX_U32]);
      st.assumptions.push(`(= ${nv} (+ ${cur.smt} ${sl.smt}))`);
      h.updateContainerLen(s.target, st, nv, cur.exact && sl.exact, cur.havoced || sl.havoced);
      return;
    }

    case "vecClear":
    case "poolClear":
      h.checkExpr(s.target, `${p}.t`, st);
      if (st.terminated) return;
      h.updateContainerLen(s.target, st, "0", true, false);
      return;

    case "sliceSet": {
      const tv = h.checkExpr(s.target, `${p}.t`, st);
      if (st.terminated) return;
      const idx = h.checkExpr(s.index, `${p}.i`, st);
      if (st.terminated) return;
      h.checkExpr(s.value, `${p}.v`, st);
      if (st.terminated) return;
      const cur = h.containerLenOf(s.target, tv, st);
      if (s.checked) {
        const ok = `(and (>= ${idx.smt} 0) (< ${idx.smt} ${cur.smt}))`;
        h.addObligation(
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
      h.checkExpr(s.target, `${p}.t`, st);
      if (st.terminated) return;
      h.checkExpr(s.value, `${p}.v`, st);
      return;

    case "sliceCopyFrom": {
      const tv = h.checkExpr(s.target, `${p}.t`, st);
      if (st.terminated) return;
      const sv = h.checkExpr(s.src, `${p}.s`, st);
      if (st.terminated) return;
      const dstLen = h.containerLenOf(s.target, tv, st);
      const srcLen = h.containerLenOf(s.src, sv, st);
      if (s.checked !== false) {
        const ok = `(= ${dstLen.smt} ${srcLen.smt})`;
        h.addObligation(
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
      h.checkExpr(s.target, `${p}.t`, st);
      if (st.terminated) return;
      h.checkExpr(s.handle, `${p}.h`, st);
      if (st.terminated) return;
      h.checkExpr(s.value, `${p}.v`, st);
      return;

    case "arenaReset":
      h.checkExpr(s.target, `${p}.t`, st);
      return;

    case "arenaRewind":
      h.checkExpr(s.target, `${p}.t`, st);
      if (st.terminated) return;
      h.checkExpr(s.mark, `${p}.m`, st);
      return;

    case "resourceInit":
      h.checkExpr(s.value, `${p}.v`, st);
      if (st.terminated) return;
      if (s.ctx) h.checkExpr(s.ctx, `${p}.c`, st);
      return;

    case "ptrWrite":
      h.checkExpr(s.target, `${p}.t`, st);
      if (st.terminated) return;
      h.checkExpr(s.value, `${p}.v`, st);
      return;

    case "requires": {
      const cond = h.withContractContext({ kind: "T004", label: "requires" }, () =>
        h.checkExpr(s.cond, `${p}.c`, st),
      );
      if (st.terminated) return;
      st.assumptions.push(cond.smt);
      st.pathExact &&= cond.exact;
      st.pathHavoced ||= Boolean(cond.havoced);
      return;
    }

    case "if": {
      const cond = h.checkExpr(s.cond, `${p}.c`, st);
      if (st.terminated) return;
      const baseLen = st.assumptions.length;
      const thenSt = cloneState(st);
      thenSt.assumptions.push(cond.smt);
      thenSt.pathExact &&= cond.exact;
      thenSt.pathHavoced ||= Boolean(cond.havoced);
      h.checkStmts(s.then, `${p}.t`, thenSt);
      const elseSt = cloneState(st);
      elseSt.assumptions.push(`(not ${cond.smt})`);
      elseSt.pathExact &&= cond.exact;
      elseSt.pathHavoced ||= Boolean(cond.havoced);
      if (s.else) h.checkStmts(s.else, `${p}.e`, elseSt);
      h.joinInto(st, thenSt, elseSt, cond.smt, baseLen, cond.exact, Boolean(cond.havoced));
      return;
    }

    case "while":
    case "doWhile":
    case "for":
      h.checkLoop(s, p, st);
      return;

    case "switch": {
      const disc = h.checkExpr(s.disc, `${p}.d`, st);
      if (st.terminated) return;
      const discTy = unwrapBorrow(s.disc.ty);
      const branchStates: SymState[] = [];
      let seenDefault = false;
      const joinPair = (a: SymState, b: SymState): SymState => {
        const merged = cloneState(st);
        const dummy = h.fresh("Bool", "sw_br");
        h.joinInto(merged, a, b, dummy, st.assumptions.length, disc.exact, Boolean(disc.havoced));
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
          const cv = h.checkExpr(c.values[vi]!, `${p}.cv.${ci}.${vi}`, st);
          const canEq = isIntType(discTy) || discTy.k === "bool" || isStrTagType(discTy);
          const eq = canEq ? `(= ${disc.smt} ${cv.smt})` : h.fresh("Bool", "case_eq");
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
        h.jumpFrames.push({ breaks: swBreaks });
        try {
          h.checkStmts(c.body, `${p}.c.${ci}`, clSt);
        } finally {
          h.jumpFrames.pop();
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
      const frame = h.jumpFrames.at(-1);
      frame?.breaks.push(cloneState(st));
      st.terminated = true;
      return;
    }

    case "continue": {
      for (let i = h.jumpFrames.length - 1; i >= 0; i--) {
        if (h.jumpFrames[i]!.continues) {
          h.jumpFrames[i]!.continues!.push(cloneState(st));
          break;
        }
      }
      st.terminated = true;
      return;
    }

    case "return": {
      if (h.ensuresReturns) {
        const val = s.value
          ? h.checkExpr(s.value, `${p}.v`, st)
          : ({ smt: "false", exact: true } as const);
        if (!st.terminated) h.ensuresReturns.push({ st: cloneState(st), val });
        st.terminated = true;
        return;
      }
      const retVal = s.value ? h.checkExpr(s.value, `${p}.v`, st) : undefined;
      if (!st.terminated) h.checkEnsuresAtReturn(retVal, st);
      st.terminated = true;
      return;
    }
  }
}
