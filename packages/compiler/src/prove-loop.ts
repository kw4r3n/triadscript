// IR loop modification-path analysis, early-exit detection, and synchronous
// algebraic counting-loop auto-invariant synthesis.
import { extractExactFloatLit, type IrExpr, type IrFn, type IrSlotId, type IrStmt } from "./ir.ts";
import { forEachIrStmtChild, someIrExpr, walkIrExpr, walkIrStmts } from "./ir-walk.ts";
import { INT_BOUNDS, isIntType, smtInt } from "./ir-rt-traps.ts";
import { unwrapBorrow } from "./strict-types.ts";

export function placePathOf(e: IrExpr): string | undefined {
  switch (e.k) {
    case "var":
    case "move":
      return `s${e.slot}`;
    case "fieldGet": {
      const base = placePathOf(e.target);
      return base ? `${base}.${e.field}` : undefined;
    }
    case "optionUnwrap": {
      const base = placePathOf(e.target);
      return base ? `optv(${base})` : undefined;
    }
    case "resultUnwrapOk": {
      const base = placePathOf(e.target);
      return base ? `ok(${base})` : undefined;
    }
    case "resultUnwrapErr": {
      const base = placePathOf(e.target);
      return base ? `err(${base})` : undefined;
    }
    case "taggedFieldGet": {
      const base = placePathOf(e.target);
      return base ? `${base}@${e.tag}.${e.field}` : undefined;
    }
    default:
      return undefined;
  }
}

export function isMutatingNonSliceArg(arg: {
  readonly mode: string;
  readonly asSlice: boolean;
  readonly expr: IrExpr;
}): boolean {
  if (arg.mode !== "mut") return false;
  if (arg.asSlice) return false;
  return unwrapBorrow(arg.expr.ty).k !== "slice";
}

export function pathIsInside(p: string, m: string): boolean {
  return (
    p === m ||
    p.startsWith(`${m}.`) ||
    p.startsWith(`${m}@`) ||
    p.includes(`(${m})`) ||
    p.includes(`(${m}.`) ||
    p.includes(`(${m}@`)
  );
}

export function rootSlotPathOf(p: string): string | undefined {
  return /(?:^|\()(s\d+)(?=$|[.@)])/.exec(p)?.[1];
}

export function remapParamModPath(
  modPath: string,
  paramRoot: string,
  argPath: string,
): string | undefined {
  const m = /(^|\()(s\d+)(?=$|[.@)])/.exec(modPath);
  if (!m || m[2] !== paramRoot) return undefined;
  const start = m.index + m[1]!.length;
  return modPath.slice(0, start) + argPath + modPath.slice(start + paramRoot.length);
}

export function envKeyMatchesPath(k: string, path: string): boolean {
  return (
    k === `val:${path}` ||
    k === `len:${path}` ||
    k === `opt:${path}` ||
    k === `res:${path}` ||
    k === `tag:${path}` ||
    k.includes(`:${path}.`) ||
    k.includes(`:${path}@`) ||
    k.includes(`(${path})`) ||
    k.includes(`(${path}.`) ||
    k.includes(`(${path}@`)
  );
}

interface FnModSummary {
  readonly modPaths: ReadonlySet<string>;
  readonly conservativeMutParams: boolean;
}

const fnModSummaryNoGraphCache = new WeakMap<IrFn, FnModSummary>();
const fnModSummaryByGraphCache = new WeakMap<ReadonlyMap<string, IrFn>, WeakMap<IrFn, FnModSummary>>();

function collectModPathsInternal(
  stmts: readonly IrStmt[],
  extraExprs: readonly IrExpr[] | undefined,
  fnByName: ReadonlyMap<string, IrFn> | undefined,
  visiting: Set<string> | undefined,
): { readonly paths: Set<string>; readonly conservative: boolean; readonly hitCycle: boolean } {
  const out = new Set<string>();
  let conservative = false;
  let hitCycle = false;

  const markTarget = (target: IrExpr): void => {
    const pp = placePathOf(target);
    if (pp) out.add(pp);
    else conservative = true;
  };

  const onExpr = (e: IrExpr): void => {
    switch (e.k) {
      case "vecPop":
      case "vecTryPush":
      case "vecSwapRemove":
      case "poolInsert":
      case "poolRemove":
      case "arenaAlloc":
      case "ringPush":
      case "ringPop":
        markTarget(e.target);
        return;
      case "cCall":
        conservative = true;
        return;
      case "call": {
        const callee = fnByName?.get(e.fn);
        for (let idx = 0; idx < e.args.length; idx++) {
          const a = e.args[idx]!;
          if (!isMutatingNonSliceArg(a)) continue;
          const pp = placePathOf(a.expr);
          if (!pp) {
            conservative = true;
            continue;
          }
          if (!callee || callee.unsafe || idx >= callee.params.length) {
            out.add(pp);
            continue;
          }
          if (visiting?.has(callee.name)) {
            out.add(pp);
            hitCycle = true;
            continue;
          }
          const sub = getFnModSummaryInternal(callee, fnByName, visiting);
          if (sub.hitCycle) hitCycle = true;
          if (sub.summary.conservativeMutParams) {
            out.add(pp);
            continue;
          }
          const paramRoot = `s${callee.params[idx]!.id}`;
          for (const cm of sub.summary.modPaths) {
            const remapped = remapParamModPath(cm, paramRoot, pp);
            if (remapped !== undefined) out.add(remapped);
          }
        }
        return;
      }
    }
  };
  const onStmt = (s: IrStmt): void => {
    switch (s.k) {
      case "let":
      case "assign":
      case "resourceInit":
        out.add(`s${s.slot}`);
        return;
      case "fieldAssign": {
        const base = placePathOf(s.target);
        if (base) out.add(`${base}.${s.field}`);
        else conservative = true;
        return;
      }
      case "vecPush":
      case "vecExtendFromSlice":
      case "vecClear":
      case "poolClear":
      case "arenaReset":
      case "arenaRewind":
        markTarget(s.target);
        return;
      case "ptrWrite":
        conservative = true;
        return;
    }
  };
  walkIrStmts(stmts, onExpr, onStmt);
  if (extraExprs) {
    for (const ex of extraExprs) walkIrExpr(ex, onExpr);
  }
  return { paths: out, conservative, hitCycle };
}

function getFnModSummaryInternal(
  fn: IrFn,
  fnByName: ReadonlyMap<string, IrFn> | undefined,
  visiting?: Set<string>,
): { readonly summary: FnModSummary; readonly hitCycle: boolean } {
  if (fn.unsafe) {
    return {
      summary: {
        modPaths: new Set(fn.params.map((p) => `s${p.id}`)),
        conservativeMutParams: true,
      },
      hitCycle: false,
    };
  }
  let graphMap: WeakMap<IrFn, FnModSummary>;
  if (fnByName) {
    let m = fnModSummaryByGraphCache.get(fnByName);
    if (!m) {
      m = new WeakMap();
      fnModSummaryByGraphCache.set(fnByName, m);
    }
    graphMap = m;
  } else {
    graphMap = fnModSummaryNoGraphCache;
  }
  const cached = graphMap.get(fn);
  if (cached) return { summary: cached, hitCycle: false };

  const nextVisiting = visiting ?? new Set<string>();
  nextVisiting.add(fn.name);
  try {
    const res = collectModPathsInternal(fn.body, undefined, fnByName, nextVisiting);
    const summary: FnModSummary = {
      modPaths: res.paths,
      conservativeMutParams: res.conservative,
    };
    if (!res.hitCycle) {
      graphMap.set(fn, summary);
    }
    return { summary, hitCycle: res.hitCycle };
  } finally {
    nextVisiting.delete(fn.name);
  }
}

export function collectModPathsFrom(
  stmts: readonly IrStmt[],
  extraExprs?: readonly IrExpr[],
  fnByName?: ReadonlyMap<string, IrFn>,
): Set<string> {
  return collectModPathsInternal(stmts, extraExprs, fnByName, undefined).paths;
}

export function getFnModPaths(
  fn: IrFn,
  fnByName?: ReadonlyMap<string, IrFn>,
): ReadonlySet<string> {
  const { summary } = getFnModSummaryInternal(fn, fnByName);
  if (!summary.conservativeMutParams) return summary.modPaths;
  const out = new Set(summary.modPaths);
  for (const p of fn.params) out.add(`s${p.id}`);
  return out;
}

export function resolveCallArgModPaths(
  callee: IrFn | undefined,
  argIdx: number,
  argPath: string,
  fnByName?: ReadonlyMap<string, IrFn>,
): readonly string[] {
  if (!callee || callee.unsafe || argIdx >= callee.params.length) {
    return [argPath];
  }
  const { summary } = getFnModSummaryInternal(callee, fnByName);
  if (summary.conservativeMutParams) {
    return [argPath];
  }
  const paramRoot = `s${callee.params[argIdx]!.id}`;
  const out = new Set<string>();
  for (const cm of summary.modPaths) {
    const remapped = remapParamModPath(cm, paramRoot, argPath);
    if (remapped !== undefined) out.add(remapped);
  }
  return [...out];
}

export function getCalleeMutatedParamSubpaths(
  target: IrFn,
  fnByName?: ReadonlyMap<string, IrFn>,
): readonly string[] {
  const { summary } = getFnModSummaryInternal(target, fnByName);
  if (summary.conservativeMutParams) {
    return target.params.map((p) => `s${p.id}`).sort();
  }
  const paramRoots = new Set(target.params.map((p) => `s${p.id}`));
  const out = new Set<string>();
  for (const m of summary.modPaths) {
    const root = rootSlotPathOf(m);
    if (root && paramRoots.has(root)) out.add(m);
  }
  return [...out].sort();
}

export function stmtsContainEarlyExit(
  stmts: readonly IrStmt[],
  inNestedBreakTarget = false,
): boolean {
  const isPanic = (e: IrExpr): boolean => e.k === "panic";
  for (const s of stmts) {
    if (s.k === "return") return true;
    if (s.k === "break") {
      if (!inNestedBreakTarget) return true;
      continue;
    }
    const childInNested =
      inNestedBreakTarget ||
      s.k === "switch" ||
      s.k === "while" ||
      s.k === "doWhile" ||
      s.k === "for";
    let found = false;
    forEachIrStmtChild(
      s,
      (e) => {
        if (!found && someIrExpr(e, isPanic)) found = true;
      },
      (sub) => {
        if (!found && stmtsContainEarlyExit(sub, childInNested)) found = true;
      },
      false,
    );
    if (found) return true;
  }
  return false;
}

function exprMentionsAnyModPath(e: IrExpr, modPaths: ReadonlySet<string>): boolean {
  const isPathMod = (p: string): boolean => {
    if (modPaths.has(p)) return true;
    for (const m of modPaths) {
      if (pathIsInside(p, m) || pathIsInside(m, p)) return true;
    }
    return false;
  };
  return someIrExpr(e, (x) => {
    const pp = placePathOf(x);
    if (pp && isPathMod(pp)) return true;
    return (x.k === "var" || x.k === "move") && isPathMod(`s${x.slot}`);
  });
}

/**
 * Returns true when `stmts` contains a `continue` targeting the enclosing loop
 * (ignoring nested loops, but descending into `switch` since `continue` targets the loop).
 */
export function stmtsContainContinue(stmts: readonly IrStmt[]): boolean {
  for (const s of stmts) {
    if (s.k === "continue") return true;
    if (s.k === "while" || s.k === "doWhile" || s.k === "for") continue;
    let found = false;
    forEachIrStmtChild(
      s,
      () => {},
      (sub) => {
        if (!found && stmtsContainContinue(sub)) found = true;
      },
      false,
    );
    if (found) return true;
  }
  return false;
}

function intLiteralBigInt(e: IrExpr): bigint | undefined {
  if (e.k === "cast") {
    const toB = INT_BOUNDS[e.to];
    if (!toB) return undefined;
    const inner = isIntType(e.from)
      ? intLiteralBigInt(e.expr)
      : (() => {
          const fl = extractExactFloatLit(e.expr, e.from);
          return fl?.kind === "int" ? fl.value : undefined;
        })();
    return inner !== undefined && (e.saturating || (inner >= toB.lo && inner <= toB.hi))
      ? inner < toB.lo
        ? toB.lo
        : inner > toB.hi
          ? toB.hi
          : inner
      : undefined;
  }
  if (e.k !== "lit") return undefined;
  if (typeof e.value === "bigint") return e.value;
  if (typeof e.value === "number" && Number.isSafeInteger(e.value)) return BigInt(e.value);
  return undefined;
}

/**
 * Synchronously synthesizes provably-sound algebraic range invariants for canonical counting
 * `for` / `while` loops (`i = i +/- k` with checked step, unmodified index `i`, invariant `exact` bound).
 */
export function synthesizeCountingAutoInvariants(
  s: Extract<IrStmt, { readonly k: "for" | "while" }>,
  initSlot: IrSlotId,
  initTerm: string,
  modPaths: ReadonlySet<string>,
  evalBoundExpr: (expr: IrExpr) => { readonly smt: string; readonly exact: boolean },
): { readonly templates: string[]; readonly unitStep: boolean } {
  if (!s.cond) return { templates: [], unitStep: false };

  let stepStmt: IrStmt | undefined;
  let bodyToCheck: readonly IrStmt[];
  if (s.k === "for") {
    if (!s.step || s.step.length !== 1) return { templates: [], unitStep: false };
    stepStmt = s.step[0]!;
    bodyToCheck = s.body;
  } else {
    if (s.body.length === 0) return { templates: [], unitStep: false };
    stepStmt = s.body[s.body.length - 1]!;
    bodyToCheck = s.body.slice(0, -1);
  }

  // Loop index must not be modified outside its canonical step.
  const bodyMods = collectModPathsFrom(bodyToCheck);
  if (bodyMods.has(`s${initSlot}`)) return { templates: [], unitStep: false };

  // Match canonical checked step: `i = i + k` or `i = i - k` with integer literal k > 0.
  const st0 = stepStmt;
  if (st0.k !== "assign" || st0.slot !== initSlot || st0.value.k !== "bin") {
    return { templates: [], unitStep: false };
  }
  const sb = st0.value;
  if (!sb.checked || (sb.op !== "+" && sb.op !== "-")) {
    return { templates: [], unitStep: false };
  }
  if (sb.left.k !== "var" || sb.left.slot !== initSlot) {
    return { templates: [], unitStep: false };
  }
  const rawStep = intLiteralBigInt(sb.right);
  if (rawStep === undefined || rawStep <= 0n) return { templates: [], unitStep: false };
  const step = sb.op === "+" ? rawStep : -rawStep;

  // Match condition: `(i [+|- c]) (<|<=|>|>=) bound` where `bound` mentions no loop-modified path.
  if (s.cond.k !== "bin") return { templates: [], unitStep: false };
  const cmp = s.cond.op;
  if (cmp !== "<" && cmp !== "<=" && cmp !== ">" && cmp !== ">=") {
    return { templates: [], unitStep: false };
  }

  let offset = 0n;
  const lhs = s.cond.left;
  if (lhs.k === "var" && lhs.slot === initSlot) {
    offset = 0n;
  } else if (
    lhs.k === "bin" &&
    (lhs.op === "+" || lhs.op === "-") &&
    lhs.left.k === "var" &&
    lhs.left.slot === initSlot
  ) {
    const cVal = intLiteralBigInt(lhs.right);
    if (cVal === undefined) return { templates: [], unitStep: false };
    offset = lhs.op === "+" ? cVal : -cVal;
  } else {
    return { templates: [], unitStep: false };
  }

  if (exprMentionsAnyModPath(s.cond.right, modPaths)) return { templates: [], unitStep: false };
  const bound = evalBoundExpr(s.cond.right);
  if (!bound.exact) return { templates: [], unitStep: false };

  const ph = `__I_s${initSlot}__`;
  const shift = offset - step;
  const shifted =
    shift === 0n ? ph : shift > 0n ? `(+ ${ph} ${smtInt(shift)})` : `(- ${ph} ${smtInt(-shift)})`;

  // Both templates hold identically at loop entry (`i = initTerm`) and across any checked step (`i' = i + step`).
  if (step > 0n && (cmp === "<" || cmp === "<=")) {
    return {
      templates: [`(>= ${ph} ${initTerm})`, `(or (= ${ph} ${initTerm}) (${cmp} ${shifted} ${bound.smt}))`],
      unitStep: step === 1n,
    };
  }
  if (step < 0n && (cmp === ">" || cmp === ">=")) {
    return {
      templates: [`(<= ${ph} ${initTerm})`, `(or (= ${ph} ${initTerm}) (${cmp} ${shifted} ${bound.smt}))`],
      unitStep: step === -1n,
    };
  }
  return { templates: [], unitStep: false };
}
