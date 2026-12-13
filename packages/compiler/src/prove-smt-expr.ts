// Typed-IR symbolic expression checker and SMT-LIB2 obligation generator for prove-smt.ts.
import { extractExactFloatLit, type IrExpr, type IrSlotId } from "./ir.ts";
import {
  INT_BOUNDS,
  MAX_U32,
  inBounds,
  intBoundOf,
  isCastFallible,
  isIntType,
  isStrTagType,
  smtInt,
  truncDivSmt,
  truncRemSmt,
  wrapBigIntToBound,
} from "./ir-rt-traps.ts";
import {
  getFnModPaths,
  isMutatingNonSliceArg,
  pathIsInside,
  placePathOf,
  resolveCallArgModPaths,
} from "./prove-loop.ts";
import {
  cloneState,
  type ProverHost,
  type SymState,
  type TermVal,
} from "./prove-smt-types.ts";
import { unwrapBorrow, type StrictType } from "./strict-types.ts";

function bitwiseTerm(
  h: ProverHost,
  ty: StrictType,
  op: "&" | "|" | "^",
  l: TermVal,
  r: TermVal,
): TermVal {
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
  const v = h.fresh("Int", "bit", [b.lo, b.hi]);
  if (op === "&") {
    const inB = `(and ${inBounds(l.smt, b.lo, b.hi)} ${inBounds(r.smt, b.lo, b.hi)})`;
    if (b.signed) {
      h.preamble.push(
        `(assert (=> ${inB} (and (=> (>= ${l.smt} 0) (and (>= ${v} 0) (<= ${v} ${l.smt}))) (=> (>= ${r.smt} 0) (and (>= ${v} 0) (<= ${v} ${r.smt}))))))`,
      );
    } else {
      h.preamble.push(`(assert (=> ${inB} (and (<= ${v} ${l.smt}) (<= ${v} ${r.smt}))))`);
    }
  }
  return { smt: v, exact: false };
}

function taggedKindFromVal(h: ProverHost, tv: TermVal): TermVal {
  if (tv.tag !== undefined) {
    return { smt: tv.tag, exact: tv.tagExact ?? tv.exact, havoced: tv.tagHavoced ?? tv.havoced };
  }
  if (tv.resOk !== undefined) {
    return {
      smt: `(ite ${tv.resOk} ${smtInt(h.tagId("ok"))} ${smtInt(h.tagId("err"))})`,
      exact: tv.resOkExact ?? tv.exact,
      havoced: tv.resOkHavoced ?? tv.havoced,
    };
  }
  return { smt: h.fresh("Int", "tag"), exact: false };
}

export function checkIrExpr(h: ProverHost, e: IrExpr, p: string, st: SymState): TermVal {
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
      if (typeof e.value === "string") return { smt: smtInt(h.tagId(e.value)), exact: true };
      return { smt: h.freshScalar(e.ty, "lit"), exact: false };
    }
    case "var":
    case "move":
      return h.readPathVal(st, `s${e.slot}`, e.ty);

    case "un": {
      const v = h.checkExpr(e.expr, `${p}.e`, st);
      if (st.terminated) return { smt: "0", exact: false };
      if (e.op === "+") return v;
      if (e.op === "!") return { smt: `(not ${v.smt})`, exact: v.exact, havoced: v.havoced };
      if (e.op === "~") {
        const b = intBoundOf(e.ty);
        if (b && v.constVal !== undefined) {
          const cv = wrapBigIntToBound(~v.constVal, b);
          return { smt: smtInt(cv), exact: v.exact, havoced: v.havoced, constVal: cv };
        }
        return { smt: h.freshScalar(e.ty, "bnot"), exact: false };
      }
      const b = intBoundOf(e.ty);
      if (b && b.signed) {
        const neg = `(- ${v.smt})`;
        if (e.checked) {
          const ok = inBounds(neg, b.lo, b.hi);
          h.addObligation("T001", "unary '-' overflow check", p, e.pos, e.range, st, ok, v.exact, v.havoced);
          st.assumptions.push(ok);
        }
        return {
          smt: neg,
          exact: v.exact,
          havoced: v.havoced,
          ...(v.constVal !== undefined ? { constVal: -v.constVal } : {}),
        };
      }
      return { smt: h.freshScalar(e.ty, "neg"), exact: false };
    }

    case "bin": {
      if (e.op === "&&") {
        const l = h.checkExpr(e.left, `${p}.l`, st);
        if (st.terminated) return { smt: "false", exact: false };
        const baseLen = st.assumptions.length;
        const rSt = cloneState(st);
        rSt.assumptions.push(l.smt);
        rSt.pathExact &&= l.exact;
        rSt.pathHavoced ||= Boolean(l.havoced);
        const r = h.checkExpr(e.right, `${p}.r`, rSt);
        const fSt = cloneState(st);
        fSt.assumptions.push(`(not ${l.smt})`);
        fSt.pathExact &&= l.exact;
        fSt.pathHavoced ||= Boolean(l.havoced);
        h.joinInto(st, rSt, fSt, l.smt, baseLen, l.exact, Boolean(l.havoced));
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
        const l = h.checkExpr(e.left, `${p}.l`, st);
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
        const r = h.checkExpr(e.right, `${p}.r`, rSt);
        h.joinInto(st, tSt, rSt, l.smt, baseLen, l.exact, Boolean(l.havoced));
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

      const l = h.checkExpr(e.left, `${p}.l`, st);
      if (st.terminated) return { smt: "0", exact: false };
      const r = h.checkExpr(e.right, `${p}.r`, st);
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
        return { smt: h.fresh("Bool", "eq"), exact: false };
      }
      if (e.op === "<" || e.op === "<=" || e.op === ">" || e.op === ">=") {
        if (isIntType(e.left.ty) && isIntType(e.right.ty)) {
          return { smt: `(${e.op} ${l.smt} ${r.smt})`, exact, havoced };
        }
        return { smt: h.fresh("Bool", "cmp"), exact: false };
      }

      const b = intBoundOf(e.left.ty);
      if (!b) return { smt: h.freshScalar(e.ty, "fbin"), exact: false };
      const typeName = e.left.ty.k === "num" ? e.left.ty.name : "i32";

      if (e.op === "+" || e.op === "-" || e.op === "*") {
        if (e.op === "*" && l.constVal === undefined && r.constVal === undefined) {
          h.nonLinear = true;
        }
        const resSmt = `(${e.op} ${l.smt} ${r.smt})`;
        if (e.checked) {
          const ok = inBounds(resSmt, b.lo, b.hi);
          h.addObligation("T001", `${typeName} '${e.op}' overflow check`, p, e.pos, e.range, st, ok, exact, havoced);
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
        return { smt: h.fresh("Int", "wrap", [b.lo, b.hi]), exact: false };
      }

      if (e.op === "divTrunc" || e.op === "/") {
        if (r.constVal === undefined) h.nonLinear = true;
        const nonZero = `(not (= ${r.smt} 0))`;
        if (e.checked) {
          h.addObligation("T007", "divTrunc divisor != 0", p, e.pos, e.range, st, nonZero, r.exact, r.havoced);
          if (b.signed) {
            const noMin = `(not (and (= ${l.smt} ${smtInt(b.lo)}) (= ${r.smt} (- 1))))`;
            h.addObligation("T001", "divTrunc signed MIN / -1 check", p, e.pos, e.range, st, noMin, exact, havoced);
            st.assumptions.push(nonZero, noMin);
          } else {
            st.assumptions.push(nonZero);
          }
        }
        if (r.constVal === 0n) return { smt: h.fresh("Int", "div0", [b.lo, b.hi]), exact: false };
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
        if (r.constVal === undefined) h.nonLinear = true;
        const nonZero = `(not (= ${r.smt} 0))`;
        if (e.checked) {
          h.addObligation("T007", `${e.op} divisor != 0`, p, e.pos, e.range, st, nonZero, r.exact, r.havoced);
          if (b.signed && !h.suppressObligations) {
            // Internal-only query for C11 UB elimination (`MIN % -1`); never emitted as a T001 user obligation!
            const noMin = `(not (and (= ${l.smt} ${smtInt(b.lo)}) (= ${r.smt} (- 1))))`;
            h.internalNoMinDivQueries.push({
              pathKey: p,
              goal: noMin,
              assumptions: [...st.assumptions, nonZero],
            });
          }
          st.assumptions.push(nonZero);
        }
        if (r.constVal === 0n) return { smt: h.fresh("Int", "rem0", [b.lo, b.hi]), exact: false };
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
          h.addObligation(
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
        return { smt: h.fresh("Int", "sh", [b.lo, b.hi]), exact: false };
      }

      if (e.op === "&" || e.op === "|" || e.op === "^") {
        return bitwiseTerm(h, e.left.ty, e.op, l, r);
      }
      return { smt: h.freshScalar(e.ty, "bin"), exact: false };
    }

    case "cast": {
      const v = h.checkExpr(e.expr, `${p}.e`, st);
      if (st.terminated) return { smt: "0", exact: false };
      const floatLit = extractExactFloatLit(e.expr, e.from);
      if (e.saturating) {
        const toB = INT_BOUNDS[e.to];
        if (toB && isIntType(e.from)) {
          if (v.constVal !== undefined) {
            const c = v.constVal < toB.lo ? toB.lo : v.constVal > toB.hi ? toB.hi : v.constVal;
            return { smt: smtInt(c), exact: v.exact, havoced: v.havoced, constVal: c };
          }
          const loS = smtInt(toB.lo);
          const hiS = smtInt(toB.hi);
          return {
            smt: `(ite (< ${v.smt} ${loS}) ${loS} (ite (> ${v.smt} ${hiS}) ${hiS} ${v.smt}))`,
            exact: v.exact,
            havoced: v.havoced,
          };
        }
        if (toB && floatLit?.kind === "int") {
          const c = floatLit.value < toB.lo ? toB.lo : floatLit.value > toB.hi ? toB.hi : floatLit.value;
          return { smt: smtInt(c), exact: true, constVal: c };
        }
        return { smt: h.freshScalar(e.ty, `sat_${e.to}`), exact: false };
      }
      if (!e.checked || !isCastFallible(e.from, e.to)) {
        if (isIntType(e.from) && isIntType(e.ty)) return v;
        if (floatLit?.kind === "int" && isIntType(e.ty)) {
          return { smt: smtInt(floatLit.value), exact: true, constVal: floatLit.value };
        }
        return { smt: h.freshScalar(e.ty, "cast"), exact: false };
      }
      const toB = INT_BOUNDS[e.to];
      if (toB && isIntType(e.from)) {
        const ok = inBounds(v.smt, toB.lo, toB.hi);
        h.addObligation("T003", `${e.to}(...) range check`, p, e.pos, e.range, st, ok, v.exact, v.havoced);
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
          h.addObligation("T003", `${e.to}(float) range/integrality check`, p, e.pos, e.range, st, "false", true, false);
          return { smt: h.freshScalar(e.ty, e.to), exact: false };
        }
        const smt = smtInt(floatLit.value);
        const ok = inBounds(smt, toB.lo, toB.hi);
        h.addObligation("T003", `${e.to}(...) range check`, p, e.pos, e.range, st, ok, true, false);
        st.assumptions.push(ok);
        return { smt, exact: true, constVal: floatLit.value };
      }
      // Non-literal or large float -> integer cast: unmodeled (always stays `unknown`, never falsely proved or failed).
      h.addObligation("T003", `${e.to}(float) range/integrality check`, p, e.pos, e.range, st, "false", false, false);
      return { smt: h.freshScalar(e.ty, e.to), exact: false };
    }

    case "math": {
      for (let i = 0; i < e.args.length; i++) {
        h.checkExpr(e.args[i]!, `${p}.a.${i}`, st);
        if (st.terminated) break;
      }
      return { smt: h.freshScalar(e.ty, `math_${e.op}`), exact: false };
    }

    case "cond": {
      const c = h.checkExpr(e.cond, `${p}.c`, st);
      if (st.terminated) return { smt: "0", exact: false };
      const baseLen = st.assumptions.length;
      const thenSt = cloneState(st);
      thenSt.assumptions.push(c.smt);
      thenSt.pathExact &&= c.exact;
      thenSt.pathHavoced ||= Boolean(c.havoced);
      const tv = h.checkExpr(e.then, `${p}.t`, thenSt);
      const elseSt = cloneState(st);
      elseSt.assumptions.push(`(not ${c.smt})`);
      elseSt.pathExact &&= c.exact;
      elseSt.pathHavoced ||= Boolean(c.havoced);
      const fv = h.checkExpr(e.else, `${p}.f`, elseSt);
      h.joinInto(st, thenSt, elseSt, c.smt, baseLen, c.exact, Boolean(c.havoced));
      if (thenSt.terminated && elseSt.terminated) return { smt: "0", exact: false };
      if (thenSt.terminated && !elseSt.terminated) return fv;
      if (elseSt.terminated && !thenSt.terminated) return tv;
      return h.mergeCondVals(c, tv, fv, e.ty);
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
        const fv = h.checkExpr(fl.value, `${p}.f.${i}`, st);
        if (st.terminated) return { smt: "0", exact: false };
        fields.set(fl.name, fv);
        if (disc !== undefined && fl.name === disc && fl.value.k === "lit" && typeof fl.value.value === "string") {
          tagName = fl.value.value;
          tag = smtInt(h.tagId(tagName));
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
      return { smt: h.fresh("Int", "rec"), exact: allExact, havoced: anyHavoced, fields };
    }

    case "cStructLit": {
      for (let i = 0; i < e.fields.length; i++) {
        h.checkExpr(e.fields[i]!.value, `${p}.f.${i}`, st);
        if (st.terminated) break;
      }
      return { smt: h.fresh("Int", "cstruct"), exact: false };
    }

    case "fieldGet": {
      const tv = h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      const pp = placePathOf(e);
      if (pp && h.pathTypes.has(pp)) return h.readPathVal(st, pp, e.ty);
      const fv = tv.fields?.get(e.field);
      if (fv) return fv;
      return { smt: h.freshScalar(e.ty, e.field), exact: false };
    }

    case "optionSome": {
      const v = h.checkExpr(e.value, `${p}.v`, st);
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
        smt: h.freshScalar(e.ty, "none"),
        exact: true,
        optSome: "false",
        optSomeExact: true,
        optSomeHavoced: false,
      };
    case "optionIsSome": {
      const tv = h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "false", exact: false };
      if (tv.optSome !== undefined) {
        return {
          smt: tv.optSome,
          exact: tv.optSomeExact ?? tv.exact,
          havoced: tv.optSomeHavoced ?? tv.havoced,
        };
      }
      return { smt: h.fresh("Bool", "isSome"), exact: false };
    }
    case "optionUnwrap": {
      const tv = h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      if (tv.optVal) return tv.optVal;
      const pp = placePathOf(e);
      if (pp) return h.readPathVal(st, pp, e.ty);
      return { smt: h.freshScalar(e.ty, "unwrap"), exact: false };
    }

    case "resultOk": {
      const v = h.checkExpr(e.value, `${p}.v`, st);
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
      const err = h.checkExpr(e.error, `${p}.e`, st);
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
      const tv = h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "false", exact: false };
      if (tv.resOk !== undefined) {
        return {
          smt: tv.resOk,
          exact: tv.resOkExact ?? tv.exact,
          havoced: tv.resOkHavoced ?? tv.havoced,
        };
      }
      return { smt: h.fresh("Bool", "isOk"), exact: false };
    }
    case "resultUnwrapOk": {
      const tv = h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      if (tv.resOkVal) return tv.resOkVal;
      const pp = placePathOf(e);
      if (pp) return h.readPathVal(st, pp, e.ty);
      return { smt: h.freshScalar(e.ty, "unwrapOk"), exact: false };
    }
    case "resultUnwrapErr": {
      const tv = h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      if (tv.resErrVal) return tv.resErrVal;
      const pp = placePathOf(e);
      if (pp) return h.readPathVal(st, pp, e.ty);
      return { smt: h.freshScalar(e.ty, "unwrapErr"), exact: false };
    }

    case "taggedKind": {
      const tv = h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      return taggedKindFromVal(h, tv);
    }
    case "taggedFieldGet": {
      const tv = h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      const pp = placePathOf(e);
      if (pp && h.pathTypes.has(pp)) return h.readPathVal(st, pp, e.ty);
      const fv = tv.fields?.get(`${e.tag}.${e.field}`) ?? tv.fields?.get(e.field);
      if (fv) return fv;
      return { smt: h.freshScalar(e.ty, e.field), exact: false };
    }

    case "vecCreate": {
      h.checkExpr(e.cap, `${p}.cap`, st);
      if (st.terminated) return { smt: "0", exact: false };
      return { smt: "0", exact: true, constVal: 0n, containerLen: "0", containerLenExact: true };
    }
    case "vecFilled": {
      const len = h.checkExpr(e.len, `${p}.len`, st);
      if (st.terminated) return { smt: "0", exact: false };
      h.checkExpr(e.value, `${p}.v`, st);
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
      const tv = h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      const cur = h.containerLenOf(e.target, tv, st);
      const nv = h.fresh("Int", "vpop", [0n, MAX_U32]);
      st.assumptions.push(`(= ${nv} (ite (> ${cur.smt} 0) (- ${cur.smt} 1) 0))`);
      h.updateContainerLen(e.target, st, nv, cur.exact, cur.havoced);
      const elemTy = e.ty.k === "option" ? e.ty.inner : e.ty;
      const optVal = h.allocFreshCalleeRet(elemTy, "pop");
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
      const tv = h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "false", exact: false };
      h.checkExpr(e.value, `${p}.v`, st);
      if (st.terminated) return { smt: "false", exact: false };
      const cur = h.containerLenOf(e.target, tv, st);
      const ok = h.fresh("Bool", "trypush");
      const nv = h.fresh("Int", "vtrypush", [0n, MAX_U32]);
      st.assumptions.push(`(= ${nv} (ite ${ok} (+ ${cur.smt} 1) ${cur.smt}))`);
      h.updateContainerLen(e.target, st, nv, false, cur.havoced);
      return { smt: ok, exact: false };
    }
    case "vecSwapRemove": {
      const tv = h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      const idx = h.checkExpr(e.index, `${p}.i`, st);
      if (st.terminated) return { smt: "0", exact: false };
      const cur = h.containerLenOf(e.target, tv, st);
      if (e.checked) {
        const ok = `(and (>= ${idx.smt} 0) (< ${idx.smt} ${cur.smt}))`;
        h.addObligation(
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
      const nv = h.fresh("Int", "vsrm", [0n, MAX_U32]);
      st.assumptions.push(`(= ${nv} (- ${cur.smt} 1))`);
      h.updateContainerLen(e.target, st, nv, cur.exact, cur.havoced);
      return { smt: h.freshScalar(e.ty, "srm"), exact: false };
    }
    case "sliceGet": {
      const tv = h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      const idx = h.checkExpr(e.index, `${p}.i`, st);
      if (st.terminated) return { smt: "0", exact: false };
      const cur = h.containerLenOf(e.target, tv, st);
      if (e.checked) {
        const ok = `(and (>= ${idx.smt} 0) (< ${idx.smt} ${cur.smt}))`;
        h.addObligation(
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
      return h.allocFreshCalleeRet(e.ty, "elem");
    }
    case "borrowSlice": {
      const tv = h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      const start = h.checkExpr(e.start, `${p}.s`, st);
      if (st.terminated) return { smt: "0", exact: false };
      const end = h.checkExpr(e.end, `${p}.e`, st);
      if (st.terminated) return { smt: "0", exact: false };
      const cur = h.containerLenOf(e.target, tv, st);
      if (e.checked) {
        const ok = `(and (>= ${start.smt} 0) (<= ${start.smt} ${end.smt}) (<= ${end.smt} ${cur.smt}))`;
        h.addObligation(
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
      h.checkExpr(e.cap, `${p}.cap`, st);
      if (st.terminated) return { smt: "0", exact: false };
      return { smt: "0", exact: true, containerLen: "0", containerLenExact: true };
    }
    case "poolInsert": {
      const tv = h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      h.checkExpr(e.value, `${p}.v`, st);
      if (st.terminated) return { smt: "0", exact: false };
      const cur = h.containerLenOf(e.target, tv, st);
      const nv = h.fresh("Int", "pinsert", [0n, MAX_U32]);
      st.assumptions.push(`(or (= ${nv} ${cur.smt}) (= ${nv} (+ ${cur.smt} 1)))`);
      h.updateContainerLen(e.target, st, nv, false, cur.havoced);
      const elemTy = e.ty.k === "option" ? e.ty.inner : e.ty;
      const optVal = h.allocFreshCalleeRet(elemTy, "handle");
      return {
        smt: optVal.smt,
        exact: false,
        optSome: `(= ${nv} (+ ${cur.smt} 1))`,
        optSomeExact: false,
        optSomeHavoced: cur.havoced,
        optVal,
      };
    }
    case "poolGet":
    case "poolHas":
    case "poolNextHandle": {
      h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      h.checkExpr(e.handle, `${p}.h`, st);
      if (st.terminated) return { smt: "0", exact: false };
      return h.allocFreshCalleeRet(e.ty, e.k);
    }
    case "poolRemove": {
      const tv = h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      h.checkExpr(e.handle, `${p}.h`, st);
      if (st.terminated) return { smt: "0", exact: false };
      const cur = h.containerLenOf(e.target, tv, st);
      const nv = h.fresh("Int", "premove", [0n, MAX_U32]);
      st.assumptions.push(`(= ${nv} (ite (> ${cur.smt} 0) (- ${cur.smt} 1) 0))`);
      h.updateContainerLen(e.target, st, nv, false, cur.havoced);
      return h.allocFreshCalleeRet(e.ty, "premove");
    }
    case "poolFirstHandle": {
      h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      return h.allocFreshCalleeRet(e.ty, "pfirst");
    }

    case "arenaCreate": {
      h.checkExpr(e.bytes, `${p}.b`, st);
      if (st.terminated) return { smt: "0", exact: false };
      return { smt: h.fresh("Int", "arena"), exact: false };
    }
    case "arenaAlloc": {
      h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      const len = h.checkExpr(e.len, `${p}.len`, st);
      if (st.terminated) return { smt: "0", exact: false };
      h.checkExpr(e.init, `${p}.init`, st);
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
          optSome: h.fresh("Bool", "arena_alloc_ok"),
          optSomeExact: false,
          optVal: bufVal,
        };
      }
      return bufVal;
    }
    case "arenaView": {
      h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      const buf = h.checkExpr(e.buf, `${p}.buf`, st);
      if (st.terminated) return { smt: "0", exact: false };
      const len = h.containerLenOf(e.buf, buf, st);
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
      h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      return { smt: h.fresh("Int", "mark"), exact: false };
    }

    case "ringCreate": {
      h.checkExpr(e.cap, `${p}.cap`, st);
      if (st.terminated) return { smt: "0", exact: false };
      return { smt: h.fresh("Int", "ring"), exact: false };
    }
    case "ringPush": {
      h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "false", exact: false };
      h.checkExpr(e.value, `${p}.v`, st);
      if (st.terminated) return { smt: "false", exact: false };
      return { smt: h.fresh("Bool", "rpush"), exact: false };
    }
    case "ringPop": {
      h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      return h.allocFreshCalleeRet(e.ty, "rpop");
    }

    case "containerProp": {
      const tv = h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      if (e.prop === "length") {
        const len = h.containerLenOf(e.target, tv, st);
        return { smt: len.smt, exact: len.exact, havoced: len.havoced };
      }
      const v = h.fresh("Int", e.prop, [0n, MAX_U32]);
      if (e.prop === "capacity") {
        const len = h.containerLenOf(e.target, tv, st);
        st.assumptions.push(`(>= ${v} ${len.smt})`);
      }
      return { smt: v, exact: false };
    }

    case "call": {
      const argVals: TermVal[] = [];
      for (let i = 0; i < e.args.length; i++) {
        argVals.push(h.checkExpr(e.args[i]!.expr, `${p}.a.${i}`, st));
        if (st.terminated) return { smt: "0", exact: false };
      }
      const callee = h.fnByName.get(e.fn);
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
          h.withIsolatedContractScope(callee, st, preBindings, true, (cSt) => {
            for (let k = 0; k < leadingEnd; k++) {
              const cs = callee.body[k]!;
              if (cs.k === "requires") {
                const cond = h.checkExpr(cs.cond, `${p}.req.${k}`, cSt);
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
                h.checkStmt(cs, `${p}.pre.${k}`, cSt);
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
            h.addObligation(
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
              const modTargets = resolveCallArgModPaths(callee, ai, pp, h.fnByName);
              h.havocCallArgPaths(st, pp, unwrapBorrow(a.expr.ty), modTargets);
            }
          }
        }

        const retTerm = h.allocFreshCalleeRet(e.ty, `${callee.sourceName}_ret`);
        if (callee.ensures.length > 0) {
          const calleeModPaths = getFnModPaths(callee, h.fnByName);
          const postArgs: TermVal[] = callee.params.map((param, idx) => {
            const arg = e.args[idx];
            if (arg && isMutatingNonSliceArg(arg)) {
              const pp = placePathOf(arg.expr);
              if (pp) return h.readPathVal(st, pp, param.ty);
              return h.allocFreshCalleeRet(param.ty, `post_${param.name}`);
            }
            const paramPath = `s${param.id}`;
            for (const m of calleeModPaths) {
              if (pathIsInside(m, paramPath)) {
                return h.allocFreshCalleeRet(param.ty, `post_${param.name}`);
              }
            }
            return argVals[idx] ?? h.allocFreshCalleeRet(param.ty, `arg_${param.name}`);
          });

          for (let ei = 0; ei < callee.ensures.length; ei++) {
            const ens = callee.ensures[ei]!;
            const ensBindings: (readonly [IrSlotId, StrictType, TermVal, string])[] = callee.params.map(
              (param, idx) => [param.id, param.ty, postArgs[idx]!, param.name] as const,
            );
            ensBindings.push([ens.resultSlot, callee.ret, retTerm, "__ret"]);
            const collected: { readonly st: SymState; readonly val: TermVal }[] = [];
            const savedReturns = h.ensuresReturns;
            h.ensuresReturns = collected;
            try {
              h.withIsolatedContractScope(callee, st, ensBindings, false, (cSt) => {
                h.checkStmts(ens.body, `${p}.ens.${ei}`, cSt);
              });
            } finally {
              h.ensuresReturns = savedReturns;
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
      return h.allocFreshCalleeRet(e.ty, "call");
    }

    case "cCall": {
      for (let i = 0; i < e.args.length; i++) {
        h.checkExpr(e.args[i]!, `${p}.a.${i}`, st);
        if (st.terminated) return { smt: "0", exact: false };
      }
      return h.allocFreshCalleeRet(e.ty, "ccall");
    }
    case "ptrBox":
      h.checkExpr(e.value, `${p}.v`, st);
      if (st.terminated) return { smt: "0", exact: false };
      return { smt: h.fresh("Int", "ptr"), exact: false };
    case "ptrOffset":
      h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      h.checkExpr(e.count, `${p}.c`, st);
      if (st.terminated) return { smt: "0", exact: false };
      return { smt: h.fresh("Int", "ptr"), exact: false };
    case "ptrSlice":
      h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      h.checkExpr(e.len, `${p}.len`, st);
      if (st.terminated) return { smt: "0", exact: false };
      return h.allocFreshCalleeRet(e.ty, "pslice");
    case "bytesLit": {
      const len = String(Buffer.byteLength(e.text, "utf8"));
      return {
        smt: len,
        exact: true,
        containerLen: len,
        containerLenExact: true,
      };
    }
    case "ptrCstr":
      return { smt: h.fresh("Int", "cstr"), exact: false };
    case "ptrOfSlice":
      h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      return { smt: h.fresh("Int", "ptrs"), exact: false };
    case "ptrIsNull":
    case "ptrCast":
    case "ptrRead":
    case "ptrBorrow":
    case "ptrUnbox":
    case "cHandleGet":
      h.checkExpr(e.target, `${p}.t`, st);
      if (st.terminated) return { smt: "0", exact: false };
      return h.allocFreshCalleeRet(e.ty, e.k);
    case "cHandleCreate":
      h.checkExpr(e.ptr, `${p}.p`, st);
      if (st.terminated) return { smt: "0", exact: false };
      return { smt: h.fresh("Int", "chandle"), exact: false };
    case "panic":
      if (h.contractContext) {
        h.addObligation(
          h.contractContext.kind,
          `${h.contractContext.label}: panic`,
          p,
          e.pos,
          undefined,
          st,
          "false",
          true,
        );
      }
      st.terminated = true;
      return { smt: h.freshScalar(e.ty, "panic"), exact: false };
    default:
      return { smt: h.freshScalar(e.ty, e.k), exact: false };
  }
}
