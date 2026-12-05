// RT runtime trap-site extraction, leading-contract trap analysis, and `--release` check
// elimination pass over Typed IR using `ir-walk.ts` and `IrFn.leadingContractEnd`.
import type { Range } from "./diagnostics.ts";
import { emitCheckedCastCall } from "./emit-c-types.ts";
import {
  extractExactFloatLit,
  type IrEnsures,
  type IrExpr,
  type IrFn,
  type IrLoopInvariant,
  type IrModule,
  type IrPos,
  type IrRange,
  type IrStmt,
} from "./ir.ts";
import { mapIrExpr, mapIrStmt, mapIrStmts, type IrPathMapHooks } from "./ir-walk.ts";
import { isFloatNum, unwrapBorrow, type NumType, type StrictType } from "./strict-types.ts";

export const MAX_U32 = 4294967295n;

export interface TrapSite {
  readonly code: string;
  readonly line: number;
  readonly col: number;
}

export interface ProvedIrChecks {
  /** Per-IrFn (`fn.name`) set of IR node path keys whose obligations were all proved. */
  readonly provedPathsByFn: ReadonlyMap<string, ReadonlySet<string>>;
  /** Per-IrFn (`fn.name`) set of signed `rem`/`%` node path keys proved safe against `(MIN, -1)`. */
  readonly noMinDivRemPathsByFn: ReadonlyMap<string, ReadonlySet<string>>;
  /** IrFn names (`fn.name`) of completely private (`!externallyCallable`) callees whose `requires` were proved at all callers. */
  readonly provedPrivateRequires: ReadonlySet<string>;
}

export interface IntBound {
  readonly lo: bigint;
  readonly hi: bigint;
  readonly signed: boolean;
  readonly bits: number;
}

export const INT_BOUNDS: Readonly<Partial<Record<NumType, IntBound>>> = {
  i8: { lo: -128n, hi: 127n, signed: true, bits: 8 },
  i16: { lo: -32768n, hi: 32767n, signed: true, bits: 16 },
  i32: { lo: -2147483648n, hi: 2147483647n, signed: true, bits: 32 },
  i64: { lo: -9223372036854775808n, hi: 9223372036854775807n, signed: true, bits: 64 },
  u8: { lo: 0n, hi: 255n, signed: false, bits: 8 },
  u16: { lo: 0n, hi: 65535n, signed: false, bits: 16 },
  u32: { lo: 0n, hi: 4294967295n, signed: false, bits: 32 },
  u64: { lo: 0n, hi: 18446744073709551615n, signed: false, bits: 64 },
  usize: { lo: 0n, hi: 4294967295n, signed: false, bits: 32 },
};

export function intBoundOf(ty: StrictType): IntBound | undefined {
  const u = unwrapBorrow(ty);
  return u.k === "num" ? INT_BOUNDS[u.name] : undefined;
}

export function isIntType(ty: StrictType): boolean {
  return intBoundOf(ty) !== undefined;
}

export function isContainerType(ty: StrictType): boolean {
  const u = unwrapBorrow(ty);
  return u.k === "slice" || u.k === "vec" || u.k === "arenaBuf" || u.k === "pool";
}

export function isStrTagType(ty: StrictType): boolean {
  const u = unwrapBorrow(ty);
  return u.k === "strLit" || u.k === "strLitUnion";
}

export function smtInt(v: bigint): string {
  return v < 0n ? `(- ${-v})` : `${v}`;
}

export function inBounds(term: string, lo: bigint, hi: bigint): string {
  return `(and (>= ${term} ${smtInt(lo)}) (<= ${term} ${smtInt(hi)}))`;
}

export function truncDivSmt(l: string, r: string, signed: boolean, rConst?: bigint): string {
  if (!signed) {
    const rTerm = rConst !== undefined && rConst > 0n ? smtInt(rConst) : r;
    return `(div ${l} ${rTerm})`;
  }
  if (rConst !== undefined && rConst !== 0n) {
    if (rConst > 0n) {
      return `(ite (>= ${l} 0) (div ${l} ${rConst}) (- (div (- ${l}) ${rConst})))`;
    }
    const pos = -rConst;
    return `(ite (>= ${l} 0) (- (div ${l} ${pos})) (div (- ${l}) ${pos}))`;
  }
  return `(ite (>= ${l} 0) (ite (> ${r} 0) (div ${l} ${r}) (- (div ${l} (- ${r})))) (ite (> ${r} 0) (- (div (- ${l}) ${r})) (div (- ${l}) (- ${r}))))`;
}

export function truncRemSmt(l: string, r: string, signed: boolean, rConst?: bigint): string {
  const rTerm = rConst !== undefined && rConst !== 0n && (signed || rConst > 0n) ? smtInt(rConst) : r;
  return `(- ${l} (* ${rTerm} ${truncDivSmt(l, r, signed, rConst)}))`;
}

export function rangeFromPos(pos: IrPos, range?: IrRange): Range {
  return range
    ? { start: { line: range.start.line, col: range.start.col }, end: { line: range.end.line, col: range.end.col } }
    : { start: { line: pos.line, col: pos.col }, end: { line: pos.line, col: pos.col } };
}

export function isCastFallible(fromTy: StrictType, to: NumType): boolean {
  const fromNum: NumType = fromTy.k === "num" ? fromTy.name : to;
  return emitCheckedCastCall(fromNum, to, "0", 0, 0).fallible;
}

export function wrapBigIntToBound(v: bigint, b: IntBound): bigint {
  const mod = 1n << BigInt(b.bits);
  const u = ((v % mod) + mod) % mod;
  if (!b.signed) return u;
  const half = 1n << BigInt(b.bits - 1);
  return u >= half ? u - mod : u;
}

function buildRtTrapHooks(
  provedKeys: ReadonlySet<string>,
  onSite: (site: TrapSite) => void,
  opts?: {
    readonly onOpaqueInContract?: () => void;
    readonly trapFreeFns?: ReadonlySet<string>;
    readonly alwaysWalkClearedContracts?: boolean;
    readonly leadingReq?: { readonly end: number; readonly cleared: boolean };
    readonly shouldStop?: () => boolean;
  },
): IrPathMapHooks {
  const stop = opts?.shouldStop;
  const add = (code: string, pos: IrPos, pathKey: string): void => {
    if (provedKeys.has(`${code}@${pathKey}`)) return;
    onSite({ code, line: pos.line, col: pos.col });
  };

  return {
    ...(stop
      ? {
          preExpr(e) {
            return stop() ? e : undefined;
          },
        }
      : {}),
    onExpr(e, p) {
      if (stop?.()) return e;
      switch (e.k) {
        case "un":
          if (e.op === "-" && e.checked && intBoundOf(e.ty)?.signed) add("T001", e.pos, p);
          return e;
        case "bin":
          if (e.checked) {
            const b = intBoundOf(e.left.ty);
            if (b) {
              if (e.op === "+" || e.op === "-" || e.op === "*") add("T001", e.pos, p);
              else if (e.op === "divTrunc" || e.op === "/") {
                add("T007", e.pos, p);
                if (b.signed) add("T001", e.pos, p);
              } else if (e.op === "rem" || e.op === "%") add("T007", e.pos, p);
              else if (e.op === "<<" || e.op === ">>" || e.op === ">>>") add("T009", e.pos, p);
            }
          }
          return e;
        case "cast":
          if (e.checked && !e.saturating && isCastFallible(e.from, e.to)) add("T003", e.pos, p);
          return e;
        case "ownedStructCreate":
          add("T006", e.pos, p);
          return e;
        case "fieldGet":
          if (unwrapBorrow(e.target.ty).k === "cstruct" && e.ty.k === "num" && e.ty.name === "usize" && e.pos) {
            add("T003", e.pos, p);
          }
          return e;
        case "vecCreate":
        case "poolCreate":
        case "ringCreate":
          add(e.k === "ringCreate" ? "T014" : "T006", e.pos, p);
          return e;
        case "vecFilled":
        case "poolInsert":
        case "arenaCreate":
        case "ptrBox":
        case "panic":
          add("T006", e.pos, p);
          return e;
        case "vecSwapRemove":
        case "sliceGet":
        case "borrowSlice":
          if (e.checked) add("T002", e.pos, p);
          return e;
        case "poolGet":
        case "poolRemove":
        case "poolNextHandle":
          add("T011", e.pos, p);
          return e;
        case "arenaView":
          add("T012", e.pos, p);
          return e;
        case "call":
          if (e.sliceOverlapGroups) {
            for (const g of e.sliceOverlapGroups) {
              for (let j = 1; j < g.length; j++) {
                if (g.slice(0, j).some((w) => w.mut || g[j]!.mut)) {
                  onSite({ code: "T013", line: g[j]!.pos.line, col: g[j]!.pos.col });
                }
              }
            }
          }
          if (opts?.trapFreeFns && !opts.trapFreeFns.has(e.fn)) {
            opts.onOpaqueInContract?.();
          }
          return e;
        case "cConst":
          if (e.ty.k === "num" && e.ty.name === "usize") add("T003", e.pos, p);
          return e;
        case "cCall":
          if (e.ty.k === "num" && e.ty.name === "usize") add("T003", e.pos, p);
          opts?.onOpaqueInContract?.();
          return e;
        case "ptrRead":
        case "ptrBorrow":
        case "ptrUnbox":
        case "ptrOffset":
        case "ptrSlice":
          add("T015", e.pos, p);
          return e;
        default:
          return e;
      }
    },
    preInv(inv, ip) {
      if (stop?.()) return inv;
      if (inv.checked === false) return inv;
      const cleared = provedKeys.has(`T010@${ip}`);
      if (cleared && !opts?.alwaysWalkClearedContracts) return inv;
      return undefined;
    },
    onInv(inv, ip) {
      if (stop?.()) return inv;
      add("T010", inv.pos, ip);
      return inv;
    },
    preStmt(s, _p, i, prefix) {
      if (stop?.()) return s;
      if (s.k !== "requires") return undefined;
      if (s.checked === false) return s;
      const isLeadingReq = opts?.leadingReq !== undefined && prefix === "s" && i < opts.leadingReq.end;
      const cleared = opts?.leadingReq?.cleared === true && isLeadingReq;
      return cleared && !opts?.alwaysWalkClearedContracts ? s : undefined;
    },
    onStmt(s, p, i, prefix) {
      if (stop?.()) return s;
      switch (s.k) {
        case "vecPush":
        case "vecReserve":
        case "vecExtendFromSlice":
          add("T006", s.pos, p);
          return s;
        case "ptrWrite":
          add("T015", s.pos, p);
          return s;
        case "sliceSet":
          if (s.checked) add("T002", s.pos, p);
          return s;
        case "sliceCopyFrom":
          if (s.checked !== false) add("T002", s.pos, p);
          // T013 overlap check always stays in sliceCopyFrom even when T002 length match is proved.
          onSite({ code: "T013", line: s.pos.line, col: s.pos.col });
          return s;
        case "poolSet":
          add("T011", s.pos, p);
          return s;
        case "arenaRewind":
          add("T012", s.pos, p);
          return s;
        case "resourceDrop":
          if (opts?.trapFreeFns && !opts.trapFreeFns.has(s.cleanupFn)) {
            opts.onOpaqueInContract?.();
          }
          return s;
        case "requires": {
          const isLeadingReq = opts?.leadingReq !== undefined && prefix === "s" && i < opts.leadingReq.end;
          const cleared = opts?.leadingReq?.cleared === true && isLeadingReq;
          if (!cleared) onSite({ code: "T004", line: s.pos.line, col: s.pos.col });
          return s;
        }
        default:
          return s;
      }
    },
  };
}

function subtreeHasNonEliminatedTrap(
  kind: "expr" | "stmts" | "inv",
  node: IrExpr | readonly IrStmt[] | IrLoopInvariant,
  path: string,
  provedKeys: ReadonlySet<string>,
  trapFreeFns?: ReadonlySet<string>,
): boolean {
  let hasTrap = false;
  const hooks = buildRtTrapHooks(
    provedKeys,
    () => {
      hasTrap = true;
    },
    {
      onOpaqueInContract: () => {
        hasTrap = true;
      },
      shouldStop: () => hasTrap,
      ...(trapFreeFns ? { trapFreeFns } : {}),
    },
  );
  if (kind === "expr") {
    mapIrExpr(node as IrExpr, path, hooks);
  } else if (kind === "stmts") {
    mapIrStmts(node as readonly IrStmt[], path, hooks);
  } else {
    const inv = node as IrLoopInvariant;
    if (inv.pre) mapIrStmts(inv.pre, `${path}.pre`, hooks);
    if (!hasTrap) mapIrExpr(inv.cond, `${path}.c`, hooks);
  }
  return hasTrap;
}

/** True iff `fn`'s structured leading `requires` prefix contains any non-eliminated runtime trap. */
export function leadingContractHasTrap(
  fn: IrFn,
  cleared: ReadonlySet<string>,
  trapFreeFns?: ReadonlySet<string>,
): boolean {
  const end = fn.leadingContractEnd ?? 0;
  if (end <= 0) return false;
  let hasTrap = false;
  const hooks = buildRtTrapHooks(
    cleared,
    () => {
      hasTrap = true;
    },
    {
      onOpaqueInContract: () => {
        hasTrap = true;
      },
      alwaysWalkClearedContracts: true,
      leadingReq: { end, cleared: true },
      shouldStop: () => hasTrap,
      ...(trapFreeFns ? { trapFreeFns } : {}),
    },
  );
  for (let i = 0; i < end && !hasTrap; i++) {
    mapIrStmt(fn.body[i]!, `s.${i}`, hooks, i, "s");
  }
  return hasTrap;
}

/** Visits every loop invariant inside `stmts` along with its canonical prover path key. */
export function forEachLoopInvariant(
  stmts: readonly IrStmt[],
  prefix: string,
  visit: (ip: string, inv: IrLoopInvariant) => void,
): void {
  const walk = (ss: readonly IrStmt[], pfx: string): void => {
    for (let i = 0; i < ss.length; i++) {
      const s = ss[i]!;
      const p = `${pfx}.${i}`;
      switch (s.k) {
        case "if":
          walk(s.then, `${p}.t`);
          if (s.else) walk(s.else, `${p}.e`);
          break;
        case "while":
          if (s.invariants) {
            for (let ii = 0; ii < s.invariants.length; ii++) {
              visit(`${p}.inv.${ii}`, s.invariants[ii]!);
            }
          }
          walk(s.body, `${p}.b`);
          break;
        case "doWhile":
          if (s.invariants) {
            for (let ii = 0; ii < s.invariants.length; ii++) {
              visit(`${p}.inv.${ii}`, s.invariants[ii]!);
            }
          }
          walk(s.body, `${p}.b`);
          if (s.condPre) walk(s.condPre, `${p}.cp`);
          break;
        case "for":
          if (s.init) walk(s.init, `${p}.i`);
          if (s.invariants) {
            for (let ii = 0; ii < s.invariants.length; ii++) {
              visit(`${p}.inv.${ii}`, s.invariants[ii]!);
            }
          }
          if (s.step) walk(s.step, `${p}.u`);
          walk(s.body, `${p}.b`);
          break;
        case "switch":
          for (let ci = 0; ci < s.cases.length; ci++) {
            walk(s.cases[ci]!.body, `${p}.c.${ci}`);
          }
          break;
      }
    }
  };
  walk(stmts, prefix);
}

/** Filters proved contract path keys (`ens.*`, `*.inv.*`) whenever any sub-obligation or contract trap remains. */
export function filterContractProvedPaths(
  provedPaths: Set<string>,
  clearedTrapKeys: Set<string>,
  unprovedPaths: ReadonlySet<string>,
  fn?: IrFn,
  trapFreeFns?: ReadonlySet<string>,
): boolean {
  let changed = false;
  const blockPath = (pk: string): void => {
    if (provedPaths.delete(pk)) changed = true;
    if (clearedTrapKeys.delete(`T005@${pk}`)) changed = true;
    if (clearedTrapKeys.delete(`T010@${pk}`)) changed = true;
  };
  if (unprovedPaths.size > 0) {
    const hasUnprovedSub = (prefix: string): boolean => {
      const dot = `${prefix}.`;
      for (const up of unprovedPaths) {
        if (up.startsWith(dot)) return true;
      }
      return false;
    };
    for (const pk of [...provedPaths]) {
      if ((/^ens\.\d+$/.test(pk) || /\.inv\.\d+$/.test(pk)) && hasUnprovedSub(pk)) {
        blockPath(pk);
      }
    }
  }
  if (fn) {
    for (let ei = 0; ei < fn.ensures.length; ei++) {
      const pk = `ens.${ei}`;
      if (!provedPaths.has(pk) && !clearedTrapKeys.has(`T005@${pk}`)) continue;
      const ens = fn.ensures[ei]!;
      if (subtreeHasNonEliminatedTrap("stmts", ens.body, `${pk}.b`, clearedTrapKeys, trapFreeFns)) {
        blockPath(pk);
      }
    }
    let hasInv = false;
    for (const pk of provedPaths) {
      if (/\.inv\.\d+$/.test(pk)) {
        hasInv = true;
        break;
      }
    }
    if (!hasInv) {
      for (const ck of clearedTrapKeys) {
        if (ck.startsWith("T010@")) {
          hasInv = true;
          break;
        }
      }
    }
    if (hasInv) {
      forEachLoopInvariant(fn.body, "s", (ip, inv) => {
        if (!provedPaths.has(ip) && !clearedTrapKeys.has(`T010@${ip}`)) return;
        if (subtreeHasNonEliminatedTrap("inv", inv, ip, clearedTrapKeys, trapFreeFns)) {
          blockPath(ip);
        }
      });
    }
  }
  return changed;
}

/** Extracts all remaining runtime trap sites of an `IrFn` after filtering out proved path keys. */
export function extractRtTrapSites(
  fn: IrFn,
  provedKeys: ReadonlySet<string>,
  privateRequiresProved = false,
): TrapSite[] {
  const sites: TrapSite[] = [];
  const hooks = buildRtTrapHooks(provedKeys, (site) => sites.push(site), {
    alwaysWalkClearedContracts: true,
    leadingReq: { end: fn.leadingContractEnd ?? 0, cleared: privateRequiresProved },
  });

  fn.ensures.forEach((ens, ei) => {
    const ep = `ens.${ei}`;
    if (ens.checked === false) return;
    mapIrStmts(ens.body, `${ep}.b`, hooks);
    if (!provedKeys.has(`T005@${ep}`)) {
      sites.push({ code: "T005", line: ens.pos.line, col: ens.pos.col });
    }
  });
  mapIrStmts(fn.body, "s", hooks);
  return sites;
}

/** Applies proved SMT check results onto a cloned `IrModule`, flipping proved nodes to `checked: false`. */
export function applyProvedChecksToIr(
  ir: IrModule,
  proved: ProvedIrChecks,
): { readonly ir: IrModule; readonly eliminated: number } {
  let eliminated = 0;

  const rewriteFn = (fn: IrFn): IrFn => {
    const provedPaths = proved.provedPathsByFn.get(fn.name);
    const noMinDivRemPaths = proved.noMinDivRemPathsByFn.get(fn.name);
    const stripPrivateRequires =
      !fn.externallyCallable && proved.provedPrivateRequires.has(fn.name);
    if (
      (!provedPaths || provedPaths.size === 0) &&
      (!noMinDivRemPaths || noMinDivRemPaths.size === 0) &&
      !stripPrivateRequires
    ) {
      return fn;
    }

    const isProved = (p: string): boolean => provedPaths?.has(p) === true;
    const leadingEnd = fn.leadingContractEnd ?? 0;

    const hooks: IrPathMapHooks = {
      onExpr(e, p) {
        switch (e.k) {
          case "un": {
            const canDrop = e.checked && e.op === "-" && isProved(p);
            if (!canDrop) return e;
            eliminated++;
            return { ...e, checked: false };
          }
          case "bin": {
            const canDrop = e.checked && isProved(p);
            if (canDrop) eliminated++;
            const noMin =
              (e.op === "rem" || e.op === "%") &&
              intBoundOf(e.left.ty)?.signed === true &&
              noMinDivRemPaths?.has(p) === true;
            if (!canDrop && !noMin) return e;
            return {
              ...e,
              ...(canDrop ? { checked: false } : {}),
              ...(noMin ? { noMinDivOverflow: true } : {}),
            };
          }
          case "cast": {
            if (e.saturating) return e;
            const fromIsFloat = e.from.k === "num" && isFloatNum(e.from.name);
            const exactIntFloatLit = fromIsFloat && extractExactFloatLit(e.expr, e.from)?.kind === "int";
            const canDrop =
              e.checked && (!fromIsFloat || exactIntFloatLit) && isCastFallible(e.from, e.to) && isProved(p);
            if (!canDrop) return e;
            eliminated++;
            return { ...e, checked: false };
          }
          case "vecSwapRemove":
          case "sliceGet":
          case "borrowSlice": {
            if (!e.checked || !isProved(p)) return e;
            eliminated++;
            return { ...e, checked: false };
          }
          default:
            return e;
        }
      },
      preInv(inv, ip) {
        if (inv.checked !== false && isProved(ip)) {
          eliminated++;
          return { ...inv, checked: false };
        }
        return undefined;
      },
      onInv(inv) {
        return inv.checked === undefined ? { ...inv, checked: true } : inv;
      },
      preStmt(s, _p, i, prefix) {
        if (s.k === "requires" && stripPrivateRequires && prefix === "s" && i < leadingEnd && s.checked !== false) {
          eliminated++;
          return { ...s, checked: false };
        }
        return undefined;
      },
      onStmt(s, p) {
        switch (s.k) {
          case "sliceSet":
            if (s.checked && isProved(p)) {
              eliminated++;
              return { ...s, checked: false };
            }
            return s;
          case "sliceCopyFrom":
            if (s.checked !== false && isProved(p)) {
              eliminated++;
              return { ...s, checked: false };
            }
            return s.checked === undefined ? { ...s, checked: true } : s;
          case "requires":
            return s.checked === undefined ? { ...s, checked: true } : s;
          default:
            return s;
        }
      },
    };

    const ensures: IrEnsures[] = fn.ensures.map((ens, ei) => {
      const ep = `ens.${ei}`;
      if (ens.checked !== false && isProved(ep)) {
        eliminated++;
        return { ...ens, checked: false };
      }
      return {
        ...ens,
        body: mapIrStmts(ens.body, `${ep}.b`, hooks),
        checked: ens.checked ?? true,
      };
    });

    const body = mapIrStmts(fn.body, "s", hooks);
    return { ...fn, ensures, body };
  };

  return {
    ir: { ...ir, fns: ir.fns.map(rewriteFn) },
    eliminated,
  };
}
