// Shared exhaustive traversal helpers over Typed IR (`IrExpr` and `IrStmt`).
import type { IrExpr, IrFn, IrStmt } from "./ir.ts";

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

/** Collects every callee function name directly called or referenced via Resource cleanup inside `fn`. */
export function collectDirectCalledFnNames(fn: IrFn): Set<string> {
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
  return out;
}
