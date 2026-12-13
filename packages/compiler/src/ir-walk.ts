// Shared exhaustive traversal helpers over Typed IR (`IrExpr` and `IrStmt`).
import type { IrExpr, IrFn, IrLoopInvariant, IrStmt, IrSwitchCase } from "./ir.ts";

/** Invokes `visit` on every direct child `IrExpr` of `e`. */
export function forEachIrExprChild(e: IrExpr, visit: (child: IrExpr) => void): void {
  switch (e.k) {
    case "lit":
    case "var":
    case "move":
    case "optionNone":
    case "cConst":
    case "cfn":
    case "ptrNull":
    case "ptrSizeOf":
    case "bytesLit":
    case "ptrCstr":
    case "resourceBorrow":
    case "resourceGet":
    case "resourceTake":
    case "panic":
      return;
    case "un":
    case "cast":
      visit(e.expr);
      return;
    case "bin":
      visit(e.left);
      visit(e.right);
      return;
    case "math":
    case "cCall":
      for (const a of e.args) visit(a);
      return;
    case "cond":
      visit(e.cond);
      visit(e.then);
      visit(e.else);
      return;
    case "recordLit":
    case "ownedStructCreate":
    case "cStructLit":
      for (const f of e.fields) visit(f.value);
      return;
    case "fieldGet":
    case "optionIsSome":
    case "optionUnwrap":
    case "resultIsOk":
    case "resultUnwrapOk":
    case "resultUnwrapErr":
    case "taggedKind":
    case "taggedFieldGet":
    case "vecPop":
    case "poolFirstHandle":
    case "arenaMark":
    case "ringPop":
    case "containerProp":
    case "ptrIsNull":
    case "ptrCast":
    case "ptrRead":
    case "ptrBorrow":
    case "ptrUnbox":
    case "ptrOfSlice":
    case "cHandleGet":
      visit(e.target);
      return;
    case "optionSome":
    case "resultOk":
    case "ptrBox":
      visit(e.value);
      return;
    case "resultErr":
      visit(e.error);
      return;
    case "cHandleCreate":
      visit(e.ptr);
      return;
    case "vecCreate":
    case "poolCreate":
    case "ringCreate":
      visit(e.cap);
      return;
    case "vecFilled":
      visit(e.len);
      visit(e.value);
      return;
    case "vecTryPush":
    case "poolInsert":
    case "ringPush":
      visit(e.target);
      visit(e.value);
      return;
    case "vecSwapRemove":
    case "sliceGet":
      visit(e.target);
      visit(e.index);
      return;
    case "borrowSlice":
      visit(e.target);
      visit(e.start);
      visit(e.end);
      return;
    case "poolGet":
    case "poolRemove":
    case "poolHas":
    case "poolNextHandle":
      visit(e.target);
      visit(e.handle);
      return;
    case "arenaCreate":
      visit(e.bytes);
      return;
    case "arenaAlloc":
      visit(e.target);
      visit(e.len);
      visit(e.init);
      return;
    case "arenaView":
      visit(e.target);
      visit(e.buf);
      return;
    case "ptrOffset":
      visit(e.target);
      visit(e.count);
      return;
    case "ptrSlice":
      visit(e.target);
      visit(e.len);
      return;
    case "call":
      for (const a of e.args) visit(a.expr);
      return;
    default: {
      const _exhaustive: never = e;
      void _exhaustive;
      return;
    }
  }
}

/** Invokes `visitExpr` / `visitStmts` on every direct child expression and statement list of `s`. */
export function forEachIrStmtChild(
  s: IrStmt,
  visitExpr: (e: IrExpr) => void,
  visitStmts: (ss: readonly IrStmt[]) => void,
  includeInvariants = true,
): void {
  switch (s.k) {
    case "drop":
    case "resourceDrop":
    case "break":
    case "continue":
      return;
    case "dropField":
    case "vecClear":
    case "poolClear":
    case "arenaReset":
      visitExpr(s.target);
      return;
    case "let":
      if (s.init) visitExpr(s.init);
      return;
    case "assign":
      visitExpr(s.value);
      return;
    case "fieldAssign":
    case "vecPush":
    case "sliceFill":
    case "ptrWrite":
      visitExpr(s.target);
      visitExpr(s.value);
      return;
    case "expr":
      visitExpr(s.expr);
      return;
    case "vecReserve":
      visitExpr(s.target);
      visitExpr(s.minCap);
      return;
    case "vecExtendFromSlice":
    case "sliceCopyFrom":
      visitExpr(s.target);
      visitExpr(s.src);
      return;
    case "sliceSet":
      visitExpr(s.target);
      visitExpr(s.index);
      visitExpr(s.value);
      return;
    case "poolSet":
      visitExpr(s.target);
      visitExpr(s.handle);
      visitExpr(s.value);
      return;
    case "arenaRewind":
      visitExpr(s.target);
      visitExpr(s.mark);
      return;
    case "resourceInit":
      visitExpr(s.value);
      if (s.ctx) visitExpr(s.ctx);
      return;
    case "requires":
      visitExpr(s.cond);
      return;
    case "if":
      visitExpr(s.cond);
      visitStmts(s.then);
      if (s.else) visitStmts(s.else);
      return;
    case "while":
      if (includeInvariants && s.invariants) {
        for (const inv of s.invariants) {
          if (inv.pre) visitStmts(inv.pre);
          visitExpr(inv.cond);
        }
      }
      visitExpr(s.cond);
      visitStmts(s.body);
      return;
    case "doWhile":
      if (includeInvariants && s.invariants) {
        for (const inv of s.invariants) {
          if (inv.pre) visitStmts(inv.pre);
          visitExpr(inv.cond);
        }
      }
      visitStmts(s.body);
      if (s.condPre) visitStmts(s.condPre);
      visitExpr(s.cond);
      return;
    case "for":
      if (s.init) visitStmts(s.init);
      if (includeInvariants && s.invariants) {
        for (const inv of s.invariants) {
          if (inv.pre) visitStmts(inv.pre);
          visitExpr(inv.cond);
        }
      }
      if (s.cond) visitExpr(s.cond);
      if (s.step) visitStmts(s.step);
      visitStmts(s.body);
      return;
    case "switch":
      visitExpr(s.disc);
      for (const c of s.cases) {
        for (const v of c.values) visitExpr(v);
        visitStmts(c.body);
      }
      return;
    case "return":
      if (s.value) visitExpr(s.value);
      return;
    default: {
      const _exhaustive: never = s;
      void _exhaustive;
      return;
    }
  }
}

/** Recursively walks `e` and all nested child expressions in pre-order. */
export function walkIrExpr(e: IrExpr, onExpr: (node: IrExpr) => void): void {
  onExpr(e);
  forEachIrExprChild(e, (child) => walkIrExpr(child, onExpr));
}

/** Recursively walks every statement and expression inside `stmts`. */
export function walkIrStmts(
  stmts: readonly IrStmt[],
  onExpr: (e: IrExpr) => void,
  onStmt?: (s: IrStmt) => void,
  includeInvariants = true,
): void {
  const visitExpr = (e: IrExpr): void => walkIrExpr(e, onExpr);
  const visitStmts = (ss: readonly IrStmt[]): void => {
    for (const s of ss) {
      onStmt?.(s);
      forEachIrStmtChild(s, visitExpr, visitStmts, includeInvariants);
    }
  };
  visitStmts(stmts);
}

/** True iff `pred` matches `e` or any nested child expression of `e`. */
export function someIrExpr(e: IrExpr, pred: (node: IrExpr) => boolean): boolean {
  let found = false;
  const visit = (cur: IrExpr): void => {
    if (found) return;
    if (pred(cur)) {
      found = true;
      return;
    }
    forEachIrExprChild(cur, visit);
  };
  visit(e);
  return found;
}

/** True iff `pred` matches any expression inside `stmts`. */
export function someIrExprInStmts(
  stmts: readonly IrStmt[],
  pred: (node: IrExpr) => boolean,
  includeInvariants = true,
): boolean {
  let found = false;
  const visitExpr = (e: IrExpr): void => {
    if (!found && someIrExpr(e, pred)) found = true;
  };
  const visitStmts = (ss: readonly IrStmt[]): void => {
    for (const s of ss) {
      if (found) return;
      forEachIrStmtChild(s, visitExpr, visitStmts, includeInvariants);
    }
  };
  visitStmts(stmts);
  return found;
}

const directCalledFnNamesCache = new WeakMap<IrFn, Set<string>>();

/**
 * Collects every callee function name directly called or referenced via Resource cleanup inside `fn`.
 * Results are memoized per `IrFn`; callers must treat the returned set as read-only.
 */
export function collectDirectCalledFnNames(fn: IrFn): Set<string> {
  const cached = directCalledFnNamesCache.get(fn);
  if (cached) return cached;
  const out = new Set<string>();
  const onExpr = (e: IrExpr): void => {
    if (e.k === "call") out.add(e.fn);
  };
  const onStmt = (s: IrStmt): void => {
    if (s.k === "resourceDrop") out.add(s.cleanupFn);
    else if (s.k === "break" || s.k === "continue" || s.k === "return") {
      for (const d of s.drops) {
        if (d.k === "resourceDrop") out.add(d.cleanupFn);
      }
    }
  };
  walkIrStmts(fn.body, onExpr, onStmt);
  for (const ens of fn.ensures) walkIrStmts(ens.body, onExpr, onStmt);
  for (const rs of fn.resourceSlots ?? []) out.add(rs.cleanupFn);
  directCalledFnNamesCache.set(fn, out);
  return out;
}

/** Hooks for path-aware read-only traversal or copy-on-write mapping of Typed IR. */
export interface IrPathMapHooks {
  readonly preExpr?: (e: IrExpr, path: string) => IrExpr | undefined;
  readonly onExpr?: (e: IrExpr, path: string) => IrExpr;
  readonly preStmt?: (s: IrStmt, path: string, index: number, prefix: string) => IrStmt | undefined;
  readonly onStmt?: (s: IrStmt, path: string, index: number, prefix: string) => IrStmt;
  readonly preInv?: (inv: IrLoopInvariant, path: string, index: number) => IrLoopInvariant | undefined;
  readonly onInv?: (inv: IrLoopInvariant, path: string, index: number) => IrLoopInvariant;
}

function mapArrayPreserve<T>(arr: readonly T[], fn: (item: T, index: number) => T): readonly T[] {
  let copy: T[] | undefined;
  for (let i = 0; i < arr.length; i++) {
    const orig = arr[i]!;
    const next = fn(orig, i);
    if (copy) copy.push(next);
    else if (next !== orig) {
      copy = arr.slice(0, i);
      copy.push(next);
    }
  }
  return copy ?? arr;
}

function mapFieldValues<T extends { readonly value: IrExpr }>(
  fields: readonly T[],
  path: string,
  rec: (child: IrExpr, childPath: string) => IrExpr,
): readonly T[] {
  return mapArrayPreserve(fields, (f, i) => {
    const value = rec(f.value, `${path}.f.${i}`);
    return value === f.value ? f : { ...f, value };
  });
}

/**
 * Recursively maps `e` with canonical prover path strings (`${p}.l`, `${p}.t`, `${p}.a.0`, ...),
 * preserving reference identity (`===`) when callbacks return nodes unchanged.
 */
export function mapIrExpr(
  e: IrExpr,
  path: string,
  hooksOrFn: IrPathMapHooks | ((expr: IrExpr, exprPath: string) => IrExpr),
): IrExpr {
  const hooks: IrPathMapHooks = typeof hooksOrFn === "function" ? { onExpr: hooksOrFn } : hooksOrFn;
  const pre = hooks.preExpr?.(e, path);
  if (pre !== undefined) return pre;

  const rec = (child: IrExpr, childPath: string): IrExpr => mapIrExpr(child, childPath, hooks);
  let next: IrExpr = e;

  switch (e.k) {
    case "lit":
    case "var":
    case "move":
    case "optionNone":
    case "cConst":
    case "cfn":
    case "ptrNull":
    case "ptrSizeOf":
    case "bytesLit":
    case "ptrCstr":
    case "resourceBorrow":
    case "resourceGet":
    case "resourceTake":
    case "panic":
      break;
    case "un":
    case "cast": {
      const expr = rec(e.expr, `${path}.e`);
      if (expr !== e.expr) next = { ...e, expr };
      break;
    }
    case "bin": {
      const left = rec(e.left, `${path}.l`);
      const right = rec(e.right, `${path}.r`);
      if (left !== e.left || right !== e.right) next = { ...e, left, right };
      break;
    }
    case "math":
    case "cCall": {
      const args = mapArrayPreserve(e.args, (a, i) => rec(a, `${path}.a.${i}`));
      if (args !== e.args) next = { ...e, args };
      break;
    }
    case "cond": {
      const cond = rec(e.cond, `${path}.c`);
      const thenExpr = rec(e.then, `${path}.t`);
      const elseExpr = rec(e.else, `${path}.f`);
      if (cond !== e.cond || thenExpr !== e.then || elseExpr !== e.else) {
        next = { ...e, cond, then: thenExpr, else: elseExpr };
      }
      break;
    }
    case "recordLit":
    case "ownedStructCreate": {
      const fields = mapFieldValues(e.fields, path, rec);
      if (fields !== e.fields) next = { ...e, fields };
      break;
    }
    case "cStructLit": {
      const fields = mapFieldValues(e.fields, path, rec);
      if (fields !== e.fields) next = { ...e, fields };
      break;
    }
    case "fieldGet":
    case "optionIsSome":
    case "optionUnwrap":
    case "resultIsOk":
    case "resultUnwrapOk":
    case "resultUnwrapErr":
    case "taggedKind":
    case "taggedFieldGet":
    case "vecPop":
    case "poolFirstHandle":
    case "arenaMark":
    case "ringPop":
    case "containerProp":
    case "ptrIsNull":
    case "ptrCast":
    case "ptrRead":
    case "ptrBorrow":
    case "ptrUnbox":
    case "ptrOfSlice":
    case "cHandleGet": {
      const target = rec(e.target, `${path}.t`);
      if (target !== e.target) next = { ...e, target };
      break;
    }
    case "optionSome":
    case "resultOk":
    case "ptrBox": {
      const value = rec(e.value, `${path}.v`);
      if (value !== e.value) next = { ...e, value };
      break;
    }
    case "resultErr": {
      const error = rec(e.error, `${path}.e`);
      if (error !== e.error) next = { ...e, error };
      break;
    }
    case "cHandleCreate": {
      const ptr = rec(e.ptr, `${path}.p`);
      if (ptr !== e.ptr) next = { ...e, ptr };
      break;
    }
    case "vecCreate":
    case "poolCreate":
    case "ringCreate": {
      const cap = rec(e.cap, `${path}.cap`);
      if (cap !== e.cap) next = { ...e, cap };
      break;
    }
    case "vecFilled": {
      const len = rec(e.len, `${path}.len`);
      const value = rec(e.value, `${path}.v`);
      if (len !== e.len || value !== e.value) next = { ...e, len, value };
      break;
    }
    case "vecTryPush":
    case "poolInsert":
    case "ringPush": {
      const target = rec(e.target, `${path}.t`);
      const value = rec(e.value, `${path}.v`);
      if (target !== e.target || value !== e.value) next = { ...e, target, value };
      break;
    }
    case "vecSwapRemove":
    case "sliceGet": {
      const target = rec(e.target, `${path}.t`);
      const index = rec(e.index, `${path}.i`);
      if (target !== e.target || index !== e.index) next = { ...e, target, index };
      break;
    }
    case "borrowSlice": {
      const target = rec(e.target, `${path}.t`);
      const start = rec(e.start, `${path}.s`);
      const end = rec(e.end, `${path}.e`);
      if (target !== e.target || start !== e.start || end !== e.end) next = { ...e, target, start, end };
      break;
    }
    case "poolGet":
    case "poolRemove":
    case "poolHas":
    case "poolNextHandle": {
      const target = rec(e.target, `${path}.t`);
      const handle = rec(e.handle, `${path}.h`);
      if (target !== e.target || handle !== e.handle) next = { ...e, target, handle };
      break;
    }
    case "arenaCreate": {
      const bytes = rec(e.bytes, `${path}.b`);
      if (bytes !== e.bytes) next = { ...e, bytes };
      break;
    }
    case "arenaAlloc": {
      const target = rec(e.target, `${path}.t`);
      const len = rec(e.len, `${path}.len`);
      const init = rec(e.init, `${path}.init`);
      if (target !== e.target || len !== e.len || init !== e.init) next = { ...e, target, len, init };
      break;
    }
    case "arenaView": {
      const target = rec(e.target, `${path}.t`);
      const buf = rec(e.buf, `${path}.buf`);
      if (target !== e.target || buf !== e.buf) next = { ...e, target, buf };
      break;
    }
    case "ptrOffset": {
      const target = rec(e.target, `${path}.t`);
      const count = rec(e.count, `${path}.c`);
      if (target !== e.target || count !== e.count) next = { ...e, target, count };
      break;
    }
    case "ptrSlice": {
      const target = rec(e.target, `${path}.t`);
      const len = rec(e.len, `${path}.len`);
      if (target !== e.target || len !== e.len) next = { ...e, target, len };
      break;
    }
    case "call": {
      const args = mapArrayPreserve(e.args, (a, i) => {
        const expr = rec(a.expr, `${path}.a.${i}`);
        return expr === a.expr ? a : { ...a, expr };
      });
      if (args !== e.args) next = { ...e, args };
      break;
    }
    default: {
      const _exhaustive: never = e;
      void _exhaustive;
      break;
    }
  }

  return hooks.onExpr ? hooks.onExpr(next, path) : next;
}

function mapLoopInvs(
  invs: readonly IrLoopInvariant[] | undefined,
  loopPath: string,
  hooks: IrPathMapHooks,
): readonly IrLoopInvariant[] | undefined {
  if (!invs) return undefined;
  return mapArrayPreserve(invs, (inv, ii) => {
    const ip = `${loopPath}.inv.${ii}`;
    const pre = hooks.preInv?.(inv, ip, ii);
    if (pre !== undefined) return pre;
    const mappedPre = inv.pre ? mapIrStmts(inv.pre, `${ip}.pre`, hooks) : undefined;
    const cond = mapIrExpr(inv.cond, `${ip}.c`, hooks);
    const updated =
      mappedPre === inv.pre && cond === inv.cond
        ? inv
        : { ...inv, ...(mappedPre ? { pre: mappedPre } : {}), cond };
    return hooks.onInv ? hooks.onInv(updated, ip, ii) : updated;
  });
}

/**
 * Recursively maps a single `IrStmt` with canonical prover path strings (`${prefix}.${index}`),
 * preserving reference identity (`===`) when callbacks return nodes unchanged.
 */
export function mapIrStmt(
  s: IrStmt,
  path: string,
  hooks: IrPathMapHooks,
  index = 0,
  prefix = "",
): IrStmt {
  const pre = hooks.preStmt?.(s, path, index, prefix);
  if (pre !== undefined) return pre;

  const me = (e: IrExpr, ep: string): IrExpr => mapIrExpr(e, ep, hooks);
  const ms = (ss: readonly IrStmt[], sp: string): readonly IrStmt[] => mapIrStmts(ss, sp, hooks);
  let next: IrStmt = s;

  switch (s.k) {
    case "drop":
    case "resourceDrop":
    case "break":
    case "continue":
      break;
    case "dropField":
    case "vecClear":
    case "poolClear":
    case "arenaReset": {
      const target = me(s.target, `${path}.t`);
      if (target !== s.target) next = { ...s, target };
      break;
    }
    case "let": {
      if (s.init) {
        const init = me(s.init, `${path}.init`);
        if (init !== s.init) next = { ...s, init };
      }
      break;
    }
    case "assign": {
      const value = me(s.value, `${path}.v`);
      if (value !== s.value) next = { ...s, value };
      break;
    }
    case "fieldAssign":
    case "vecPush":
    case "sliceFill":
    case "ptrWrite": {
      const target = me(s.target, `${path}.t`);
      const value = me(s.value, `${path}.v`);
      if (target !== s.target || value !== s.value) next = { ...s, target, value };
      break;
    }
    case "expr": {
      const expr = me(s.expr, `${path}.x`);
      if (expr !== s.expr) next = { ...s, expr };
      break;
    }
    case "vecReserve": {
      const target = me(s.target, `${path}.t`);
      const minCap = me(s.minCap, `${path}.m`);
      if (target !== s.target || minCap !== s.minCap) next = { ...s, target, minCap };
      break;
    }
    case "vecExtendFromSlice":
    case "sliceCopyFrom": {
      const target = me(s.target, `${path}.t`);
      const src = me(s.src, `${path}.s`);
      if (target !== s.target || src !== s.src) next = { ...s, target, src };
      break;
    }
    case "sliceSet": {
      const target = me(s.target, `${path}.t`);
      const indexExpr = me(s.index, `${path}.i`);
      const value = me(s.value, `${path}.v`);
      if (target !== s.target || indexExpr !== s.index || value !== s.value) {
        next = { ...s, target, index: indexExpr, value };
      }
      break;
    }
    case "poolSet": {
      const target = me(s.target, `${path}.t`);
      const handle = me(s.handle, `${path}.h`);
      const value = me(s.value, `${path}.v`);
      if (target !== s.target || handle !== s.handle || value !== s.value) {
        next = { ...s, target, handle, value };
      }
      break;
    }
    case "arenaRewind": {
      const target = me(s.target, `${path}.t`);
      const mark = me(s.mark, `${path}.m`);
      if (target !== s.target || mark !== s.mark) next = { ...s, target, mark };
      break;
    }
    case "resourceInit": {
      const value = me(s.value, `${path}.v`);
      const ctx = s.ctx ? me(s.ctx, `${path}.c`) : undefined;
      if (value !== s.value || ctx !== s.ctx) {
        next = { ...s, value, ...(ctx ? { ctx } : {}) };
      }
      break;
    }
    case "requires": {
      const cond = me(s.cond, `${path}.c`);
      if (cond !== s.cond) next = { ...s, cond };
      break;
    }
    case "if": {
      const cond = me(s.cond, `${path}.c`);
      const thenStmts = ms(s.then, `${path}.t`);
      const elseStmts = s.else ? ms(s.else, `${path}.e`) : undefined;
      if (cond !== s.cond || thenStmts !== s.then || elseStmts !== s.else) {
        next = { ...s, cond, then: thenStmts, ...(elseStmts ? { else: elseStmts } : {}) };
      }
      break;
    }
    case "while": {
      const invariants = mapLoopInvs(s.invariants, path, hooks);
      const cond = me(s.cond, `${path}.c`);
      const body = ms(s.body, `${path}.b`);
      if (invariants !== s.invariants || cond !== s.cond || body !== s.body) {
        next = { ...s, ...(invariants ? { invariants } : {}), cond, body };
      }
      break;
    }
    case "doWhile": {
      const invariants = mapLoopInvs(s.invariants, path, hooks);
      const body = ms(s.body, `${path}.b`);
      const condPre = s.condPre ? ms(s.condPre, `${path}.cp`) : undefined;
      const cond = me(s.cond, `${path}.c`);
      if (invariants !== s.invariants || body !== s.body || condPre !== s.condPre || cond !== s.cond) {
        next = { ...s, ...(invariants ? { invariants } : {}), body, ...(condPre ? { condPre } : {}), cond };
      }
      break;
    }
    case "for": {
      const init = s.init ? ms(s.init, `${path}.i`) : undefined;
      const invariants = mapLoopInvs(s.invariants, path, hooks);
      const cond = s.cond ? me(s.cond, `${path}.c`) : undefined;
      const step = s.step ? ms(s.step, `${path}.u`) : undefined;
      const body = ms(s.body, `${path}.b`);
      if (init !== s.init || invariants !== s.invariants || cond !== s.cond || step !== s.step || body !== s.body) {
        next = {
          ...s,
          ...(init ? { init } : {}),
          ...(invariants ? { invariants } : {}),
          ...(cond ? { cond } : {}),
          ...(step ? { step } : {}),
          body,
        };
      }
      break;
    }
    case "switch": {
      const disc = me(s.disc, `${path}.d`);
      const cases = mapArrayPreserve(s.cases, (c, ci): IrSwitchCase => {
        const values = mapArrayPreserve(c.values, (v, vi) => me(v, `${path}.cv.${ci}.${vi}`));
        const body = ms(c.body, `${path}.c.${ci}`);
        return values === c.values && body === c.body ? c : { ...c, values, body };
      });
      if (disc !== s.disc || cases !== s.cases) next = { ...s, disc, cases };
      break;
    }
    case "return": {
      if (s.value) {
        const value = me(s.value, `${path}.v`);
        if (value !== s.value) next = { ...s, value };
      }
      break;
    }
    default: {
      const _exhaustive: never = s;
      void _exhaustive;
      break;
    }
  }

  return hooks.onStmt ? hooks.onStmt(next, path, index, prefix) : next;
}

/**
 * Recursively maps a statement array with prover path prefix `${prefix}.${i}`,
 * preserving reference identity (`===`) when callbacks return nodes unchanged.
 */
export function mapIrStmts(
  stmts: readonly IrStmt[],
  prefix: string,
  hooks: IrPathMapHooks,
): readonly IrStmt[] {
  return mapArrayPreserve(stmts, (s, i) => mapIrStmt(s, `${prefix}.${i}`, hooks, i, prefix));
}

/**
 * Returns true when `stmts` contains a `continue` targeting the enclosing loop
 * (ignoring nested loops, descending into `if`/`switch` etc.).
 */
export function stmtsHaveDirectContinue(stmts: readonly IrStmt[] | undefined): boolean {
  if (!stmts) return false;
  for (const s of stmts) {
    if (s.k === "continue") return true;
    if (s.k === "while" || s.k === "doWhile" || s.k === "for") continue;
    let found = false;
    forEachIrStmtChild(
      s,
      () => {},
      (sub) => {
        if (!found && stmtsHaveDirectContinue(sub)) found = true;
      },
      false,
    );
    if (found) return true;
  }
  return false;
}
