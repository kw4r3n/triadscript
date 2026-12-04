// Stage 2A-3: Production strict/rt AST + CheckedFnBody -> Typed IR lowerer.
// Assigns unique local slots (shadowing-safe) and inserts type-tagged flat `drop`
// across all control-flow paths: normal scope exit, overwrite, early return,
// loop break/continue, discarded owned temporaries, and trap-unwind cleanup lists.
import { resolve } from "node:path";
import { posOf, rangeOfNode, unwrapParens } from "./ast-utils.ts";
import { collectCDecls, parseCSpec, type MergedCSpec } from "./cdecl.ts";
import { dedupeDiagnostics, type Diagnostic } from "./diagnostics.ts";
import type {
  IrCSpecRef,
  IrCfnWrapper,
  IrDropStmt,
  IrEnsures,
  IrExpr,
  IrFn,
  IrLoopInvariant,
  IrModule,
  IrPos,
  IrRange,
  IrResourceSlot,
  IrRtAudioKernel,
  IrSlot,
  IrSlotId,
  IrStmt,
  IrSwitchCase,
} from "./ir.ts";
import { coerceIrExpr } from "./ir-lower-coerce.ts";
import { lowerIrCallExpr } from "./ir-lower-calls.ts";
import {
  constValToIrExpr,
  lowerIrExpr,
  lowerIrObjectLiteral,
  makeConstEvalEnv,
} from "./ir-lower-expr.ts";
import {
  isCheapPureExpr,
  isCheckedBinOp,
  isPlaceExpr,
  mapBinOp,
  mayMutateState,
  type ControlTarget,
  type FnLowererHost,
  type ScopeEntry,
} from "./ir-lower-types.ts";
import {
  checkFilesWithStrict,
  checkLoadedSourceFileWithStrict,
  type CheckOptions,
} from "./overlay.ts";
import {
  collectAssignedIdentNames,
  formatMonoKey,
  getSourceFileOf,
  parseLitValue,
  resolveCoreNameInHost,
  type CheckedFnBody,
  type ModuleConstValue,
  type StrictCheckResult,
  type ResolvedResourceInit,
} from "./strict-context.ts";
import { evaluateConstExprAst } from "./strict-resolve.ts";
import {
  BOOL_T,
  ERR_T,
  NEVER_T,
  isBigIntNum,
  isOwnedStrictType,
  resourceT,
  sameStrictType,
  unwrapBorrow,
  type StrictType,
} from "./strict-types.ts";
import {
  SyntaxKind,
  createTsSession,
  safeRealpath,
  type Node,
  type SourceFile,
  type TsProjectHost,
  type ts,
} from "./ts-host.ts";
import { getTypeAnalyzer, type TypeAnalyzer } from "./type-analysis.ts";

class FnLowerer implements FnLowererHost {
  readonly host: TsProjectHost;
  readonly ta: TypeAnalyzer;
  readonly body: CheckedFnBody;
  readonly finalIrNameByKey: ReadonlyMap<string, string>;
  readonly cfnWrapperNameByIrName: ReadonlyMap<string, string>;
  readonly moduleConstTypes: ReadonlyMap<ts.VariableDeclaration, StrictType>;
  readonly moduleConstValues: ReadonlyMap<ts.VariableDeclaration, ModuleConstValue>;
  private readonly externallyCallable: boolean;
  readonly sf: SourceFile;
  private nextSlotId = 0;
  private readonly allSlots: IrSlot[] = [];
  private readonly ownedSlots: IrSlot[] = [];
  private readonly resourceSlots: IrResourceSlot[] = [];
  private readonly resourceSlotById = new Map<IrSlotId, IrResourceSlot>();
  private readonly scopes: ScopeEntry[] = [];
  private readonly controls: ControlTarget[] = [];
  private readonly ensuresList: IrEnsures[] = [];
  liveOwned = new Set<IrSlotId>();
  private returnTy: StrictType;
  private returnScopeStart = 0;
  private inEnsures = false;
  private inLeadingContract = true;
  private leadingContractEnd = 0;

  constructor(
    host: TsProjectHost,
    body: CheckedFnBody,
    finalIrNameByKey: ReadonlyMap<string, string>,
    cfnWrapperNameByIrName: ReadonlyMap<string, string>,
    moduleConstTypes: ReadonlyMap<ts.VariableDeclaration, StrictType>,
    moduleConstValues: ReadonlyMap<ts.VariableDeclaration, ModuleConstValue>,
    externallyCallable: boolean,
  ) {
    this.host = host;
    this.ta = getTypeAnalyzer(host);
    this.body = body;
    this.finalIrNameByKey = finalIrNameByKey;
    this.cfnWrapperNameByIrName = cfnWrapperNameByIrName;
    this.moduleConstTypes = moduleConstTypes;
    this.moduleConstValues = moduleConstValues;
    this.externallyCallable = externallyCallable;
    this.sf = getSourceFileOf(body.fnDecl)!;
    this.returnTy = body.ret;
  }

  pos(n: Node): IrPos {
    return posOf(this.sf, n.getStart(this.sf));
  }

  range(n: Node): IrRange {
    return rangeOfNode(this.sf, n);
  }

  exprTy(n: Node): StrictType {
    return this.body.exprTypes.get(n) ?? this.body.exprTypes.get(unwrapParens(n)) ?? ERR_T;
  }

  resolveCoreName(node: Node): string | undefined {
    return resolveCoreNameInHost(this.host, this.ta, node);
  }

  private pushScope(): ScopeEntry {
    const frame: ScopeEntry = { vars: new Map(), owned: [] };
    this.scopes.push(frame);
    return frame;
  }

  private popScope(): ScopeEntry {
    return this.scopes.pop()!;
  }

  allocSlot(name: string, ty: StrictType, isParam: boolean, trackInScope = true): IrSlot {
    const slot: IrSlot = { id: this.nextSlotId++, name, ty, isParam };
    this.allSlots.push(slot);
    if (isOwnedStrictType(ty)) {
      this.ownedSlots.push(slot);
      this.liveOwned.add(slot.id);
      if (trackInScope && this.scopes.length > 0) {
        this.scopes[this.scopes.length - 1]!.owned.push(slot);
      }
    }
    return slot;
  }

  private declareLocal(name: string, ty: StrictType, isParam = false): IrSlot {
    const slot = this.allocSlot(name, ty, isParam, true);
    this.scopes[this.scopes.length - 1]!.vars.set(name, slot);
    return slot;
  }

  private declareResourceLocal(
    name: string,
    resInit: ResolvedResourceInit,
    cleanupFn: string,
    pos: IrPos,
  ): IrSlot {
    const slot: IrSlot = { id: this.nextSlotId++, name, ty: resourceT(resInit.valType), isParam: false };
    this.allSlots.push(slot);
    this.liveOwned.add(slot.id);
    const rs: IrResourceSlot = {
      slot: slot.id,
      valTy: resInit.valType,
      ...(resInit.ctxType ? { ctxTy: resInit.ctxType } : {}),
      cleanupFn,
      pos,
    };
    this.resourceSlots.push(rs);
    this.resourceSlotById.set(slot.id, rs);
    const top = this.scopes[this.scopes.length - 1]!;
    top.vars.set(name, slot);
    top.owned.push(slot);
    return slot;
  }

  private makeDropStmt(s: IrSlot): IrDropStmt {
    const rs = this.resourceSlotById.get(s.id);
    if (rs) {
      return {
        k: "resourceDrop",
        slot: rs.slot,
        valTy: rs.valTy,
        ...(rs.ctxTy ? { ctxTy: rs.ctxTy } : {}),
        cleanupFn: rs.cleanupFn,
        pos: rs.pos,
      };
    }
    return { k: "drop", slot: s.id, ty: s.ty };
  }

  lookupSlot(name: string): IrSlot | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const s = this.scopes[i]!.vars.get(name);
      if (s) return s;
    }
    return undefined;
  }

  private collectLiveDrops(fromScopeIndex: number): IrDropStmt[] {
    const drops: IrDropStmt[] = [];
    for (let i = this.scopes.length - 1; i >= fromScopeIndex; i--) {
      const owned = this.scopes[i]!.owned;
      for (let j = owned.length - 1; j >= 0; j--) {
        const s = owned[j]!;
        if (this.liveOwned.has(s.id) || this.isReassignedDeadInEnclosingLoop(s.id)) {
          drops.push(this.makeDropStmt(s));
        }
      }
    }
    return drops;
  }

  private emitScopeExitDrops(scope: ScopeEntry, out: IrStmt[]): void {
    for (let j = scope.owned.length - 1; j >= 0; j--) {
      const s = scope.owned[j]!;
      if (this.liveOwned.has(s.id)) {
        out.push(this.makeDropStmt(s));
        this.liveOwned.delete(s.id);
      }
    }
  }

  private findControlTarget(loopOnly: boolean): ControlTarget | undefined {
    for (let i = this.controls.length - 1; i >= 0; i--) {
      const c = this.controls[i]!;
      if (!loopOnly || c.loop) return c;
    }
    return undefined;
  }

  private makeLoopControlTarget(
    bodyScopeStart: number,
    loopAstNodes: readonly (Node | undefined)[],
  ): ControlTarget {
    const deadOnLoopEntry = new Set<IrSlotId>();
    const reassignedDead = new Set<IrSlotId>();
    const assignedNames = new Set<string>();
    for (const n of loopAstNodes) {
      if (n) collectAssignedIdentNames(n, assignedNames);
    }
    for (const sc of this.scopes) {
      for (const s of sc.owned) {
        if (!this.liveOwned.has(s.id)) {
          deadOnLoopEntry.add(s.id);
          if (s.ty.k !== "resource" && assignedNames.has(s.name)) {
            reassignedDead.add(s.id);
          }
        }
      }
    }
    return {
      loop: true,
      breakScopeStart: bodyScopeStart,
      continueScopeStart: bodyScopeStart,
      breakLives: [],
      continueLives: [],
      deadOnLoopEntry,
      reassignedDead,
    };
  }

  private isDeadOnEnclosingLoopEntry(slotId: IrSlotId): boolean {
    for (const c of this.controls) {
      if (c.loop && c.deadOnLoopEntry.has(slotId)) return true;
    }
    return false;
  }

  private isReassignedDeadInEnclosingLoop(slotId: IrSlotId): boolean {
    for (const c of this.controls) {
      if (c.loop && c.reassignedDead.has(slotId)) return true;
    }
    return false;
  }

  private recordSurvivingSlots(drops: readonly IrDropStmt[], dest: Set<IrSlotId>[]): void {
    const droppedIds = new Set(
      drops
        .filter(
          (d): d is Extract<IrDropStmt, { k: "drop" | "resourceDrop" }> =>
            d.k === "drop" || d.k === "resourceDrop",
        )
        .map((d) => d.slot),
    );
    const surviving = new Set<IrSlotId>();
    for (const id of this.liveOwned) {
      if (!droppedIds.has(id)) surviving.add(id);
    }
    for (const c of this.controls) {
      if (c.loop) {
        for (const id of c.reassignedDead) {
          if (!droppedIds.has(id)) surviving.add(id);
        }
      }
    }
    dest.push(surviving);
  }

  /** Materializes any embedded `ptrBorrow.target` into a temp slot so multi-use field bases evaluate side-effecting pointers once. */
  private materializePtrBorrows(expr: IrExpr, out: IrStmt[]): IrExpr {
    switch (expr.k) {
      case "ptrBorrow":
        if (expr.target.ty.k === "never") return expr;
        return { ...expr, target: this.snapshotCopy(expr.target, out, "__ptr") };
      case "fieldGet":
      case "optionUnwrap":
      case "resultUnwrapOk":
      case "resultUnwrapErr":
      case "taggedFieldGet": {
        const target = this.materializePtrBorrows(expr.target, out);
        return target === expr.target ? expr : { ...expr, target };
      }
      default:
        return expr;
    }
  }

  /** Materializes a non-cheap Copy expression into a temp slot so multi-read lowering evaluates it once. */
  materializeCopy(expr: IrExpr, out: IrStmt[], name = "__tmp"): IrExpr {
    if (isCheapPureExpr(expr)) return expr;
    const tmp = this.allocSlot(name, expr.ty, false, false);
    out.push({ k: "let", slot: tmp.id, ty: expr.ty, init: expr });
    return { k: "var", ty: expr.ty, slot: tmp.id };
  }

  /** Snapshots any non-literal Copy expression (including mutable `var` slots) before a subsequent mutation or side effect. */
  snapshotCopy(expr: IrExpr, out: IrStmt[], name = "__tmp"): IrExpr {
    if (expr.k === "lit") return expr;
    const tmp = this.allocSlot(name, expr.ty, false, false);
    out.push({ k: "let", slot: tmp.id, ty: expr.ty, init: expr });
    return { k: "var", ty: expr.ty, slot: tmp.id };
  }

  /** Snapshots a `borrowSlice`/`arenaView`/`ptrSlice` receiver or arg before evaluating mutating arguments. */
  snapshotSlice(expr: IrExpr, out: IrStmt[]): IrExpr {
    if (expr.k !== "borrowSlice" && expr.k !== "arenaView" && expr.k !== "ptrSlice") return expr;
    const ty = unwrapBorrow(expr.ty);
    const tmp = this.allocSlot("__sl", ty, false, false);
    out.push({ k: "let", slot: tmp.id, ty, init: expr });
    return { k: "var", ty, slot: tmp.id };
  }

  coerceExpr(expr: IrExpr, targetTy: StrictType | undefined, out: IrStmt[]): IrExpr {
    return coerceIrExpr(this, expr, targetTy, out);
  }

  /** Evaluates a receiver expression; if it produces a temporary owned value, binds it to a temp slot and schedules a drop. */
  lowerReceiver(
    node: Node,
    out: IrStmt[],
    deferredDrops: IrDropStmt[],
  ): IrExpr {
    const inner = unwrapParens(node);
    const expr = this.lowerExpr(inner, false, undefined, out, deferredDrops);
    if (!isPlaceExpr(expr) && isOwnedStrictType(expr.ty)) {
      const tmp = this.allocSlot("__recv", expr.ty, false, false);
      out.push({ k: "let", slot: tmp.id, ty: tmp.ty, init: expr });
      deferredDrops.push({ k: "drop", slot: tmp.id, ty: tmp.ty });
      this.liveOwned.delete(tmp.id);
      return { k: "var", ty: tmp.ty, slot: tmp.id };
    }
    return expr;
  }

  flushDeferredDrops(deferredDrops: IrDropStmt[], out: IrStmt[]): void {
    for (let i = deferredDrops.length - 1; i >= 0; i--) {
      out.push(deferredDrops[i]!);
    }
    deferredDrops.length = 0;
  }

  /** If `deferred` is non-empty, materializes `expr` into a temp slot before flushing `deferred` drops (prevents UAF). */
  private flushDeferredPreserving(
    expr: IrExpr,
    deferred: IrDropStmt[],
    out: IrStmt[],
  ): IrExpr {
    if (deferred.length === 0) return expr;
    const tmp = this.allocSlot("__tmp", expr.ty, false, false);
    out.push({ k: "let", slot: tmp.id, ty: expr.ty, init: expr });
    this.flushDeferredDrops(deferred, out);
    return { k: "var", ty: expr.ty, slot: tmp.id };
  }

  lower(): IrFn {
    const fn = this.body.fnDecl;
    const paramScope = this.pushScope();
    const params: IrSlot[] = [];
    for (const p of this.body.params) {
      params.push(this.declareLocal(p.name, p.type, true));
    }

    const bodyStmts: IrStmt[] = [];
    const { terminated } = this.lowerStmtList(fn.body!.statements, bodyStmts, true);
    if (!terminated) {
      if (this.ensuresList.length > 0) {
        // Decision 9: evaluate `ensures` BEFORE dropping owned slots, including implicit `void` fallthrough.
        bodyStmts.push({ k: "return", drops: this.collectLiveDrops(0) });
      } else {
        this.emitScopeExitDrops(paramScope, bodyStmts);
      }
    }
    this.popScope();

    return {
      name: this.finalIrNameByKey.get(this.body.key) ?? this.body.irName,
      sourceName: this.body.fnName,
      file: safeRealpath(this.sf.fileName),
      layer: this.body.layer,
      ...(this.body.unsafe ? { unsafe: true } : {}),
      externallyCallable: this.externallyCallable,
      range: this.range(fn),
      params,
      ret: this.body.ret,
      slots: this.allSlots,
      ownedSlots: this.ownedSlots,
      ...(this.resourceSlots.length > 0 ? { resourceSlots: this.resourceSlots } : {}),
      ensures: this.ensuresList,
      leadingContractEnd: this.leadingContractEnd,
      body: bodyStmts,
    };
  }

  private extractLoopInvariants(
    stmt: ts.Statement,
  ): { readonly invariants: IrLoopInvariant[]; readonly bodyStmts: readonly ts.Statement[] } {
    if (stmt.kind !== SyntaxKind.Block) {
      return { invariants: [], bodyStmts: [stmt] };
    }
    const stmts = (stmt as ts.Block).statements;
    const invariants: IrLoopInvariant[] = [];
    let i = 0;
    while (i < stmts.length) {
      const s = stmts[i]!;
      if (s.kind !== SyntaxKind.ExpressionStatement) break;
      const expr = unwrapParens((s as ts.ExpressionStatement).expression);
      if (expr.kind !== SyntaxKind.CallExpression) break;
      const call = expr as ts.CallExpression;
      if (call.questionDotToken) break;
      const callee = unwrapParens(call.expression);
      const coreName =
        callee.kind === SyntaxKind.Identifier || callee.kind === SyntaxKind.PropertyAccessExpression
          ? this.resolveCoreName(callee)
          : undefined;
      if (coreName !== "invariant") break;
      const invPre: IrStmt[] = [];
      const invDeferred: IrDropStmt[] = [];
      const rawCond = call.arguments[0]
        ? this.lowerExpr(call.arguments[0], false, BOOL_T, invPre, invDeferred)
        : ({ k: "lit", ty: BOOL_T, value: true } as const);
      const cond = this.flushDeferredPreserving(rawCond, invDeferred, invPre);
      invariants.push({
        ...(invPre.length > 0 ? { pre: invPre } : {}),
        cond,
        checked: true,
        pos: this.pos(call),
        range: this.range(call),
      });
      i++;
    }
    return { invariants, bodyStmts: stmts.slice(i) };
  }

  private lowerStmtList(
    stmts: readonly ts.Statement[],
    out: IrStmt[],
    isFnTop: boolean,
  ): { readonly terminated: boolean } {
    let terminated = false;
    for (const s of stmts) {
      if (terminated) break;
      const res = this.lowerStmt(s, out, isFnTop);
      if (res.terminated) terminated = true;
    }
    return { terminated };
  }

  private lowerBlock(stmts: readonly ts.Statement[]): { readonly stmts: IrStmt[]; readonly terminated: boolean } {
    const scope = this.pushScope();
    const out: IrStmt[] = [];
    const { terminated } = this.lowerStmtList(stmts, out, false);
    if (!terminated) {
      this.emitScopeExitDrops(scope, out);
    }
    this.popScope();
    return { stmts: out, terminated };
  }

  private lowerStmtAsBlock(stmt: ts.Statement): { readonly stmts: IrStmt[]; readonly terminated: boolean } {
    if (stmt.kind === SyntaxKind.Block) {
      return this.lowerBlock((stmt as ts.Block).statements);
    }
    return this.lowerBlock([stmt]);
  }

  private lowerStmt(
    s: ts.Statement,
    out: IrStmt[],
    isFnTop: boolean,
  ): { readonly terminated: boolean } {
    if (isFnTop && s.kind !== SyntaxKind.EmptyStatement && s.kind !== SyntaxKind.ExpressionStatement) {
      this.inLeadingContract = false;
    }
    switch (s.kind) {
      case SyntaxKind.EmptyStatement:
        return { terminated: false };

      case SyntaxKind.Block: {
        const blk = this.lowerBlock((s as ts.Block).statements);
        out.push(...blk.stmts);
        return { terminated: blk.terminated };
      }

      case SyntaxKind.VariableStatement:
        this.lowerVarDeclList((s as ts.VariableStatement).declarationList, out);
        return { terminated: false };

      case SyntaxKind.ExpressionStatement: {
        const expr = unwrapParens((s as ts.ExpressionStatement).expression);
        if (expr.kind === SyntaxKind.StringLiteral) return { terminated: false };
        return this.lowerExprStmt(expr, out, isFnTop);
      }

      case SyntaxKind.IfStatement: {
        const ifs = s as ts.IfStatement;
        const deferred: IrDropStmt[] = [];
        const cond = this.flushDeferredPreserving(
          this.lowerExpr(ifs.expression, false, BOOL_T, out, deferred),
          deferred,
          out,
        );

        const preLive = new Set(this.liveOwned);
        const thenRes = this.lowerStmtAsBlock(ifs.thenStatement);
        const thenLive = thenRes.terminated ? null : new Set(this.liveOwned);

        this.liveOwned = new Set(preLive);
        let elseRes: { readonly stmts: IrStmt[]; readonly terminated: boolean } | undefined;
        let elseLive: Set<IrSlotId> | null;
        if (ifs.elseStatement) {
          elseRes = this.lowerStmtAsBlock(ifs.elseStatement);
          elseLive = elseRes.terminated ? null : new Set(this.liveOwned);
        } else {
          elseLive = new Set(preLive);
        }

        // Union of live owned slots across reachable branches (idempotent drop on conditional move!).
        const merged = new Set<IrSlotId>();
        if (thenLive) for (const id of thenLive) merged.add(id);
        if (elseLive) for (const id of elseLive) merged.add(id);
        this.liveOwned = merged;

        out.push({
          k: "if",
          cond,
          then: thenRes.stmts,
          ...(elseRes ? { else: elseRes.stmts } : {}),
          range: { start: this.pos(ifs), end: this.range(ifs.expression).end },
        });
        return { terminated: thenRes.terminated && (elseRes?.terminated ?? false) };
      }

      case SyntaxKind.WhileStatement: {
        const ws = s as ts.WhileStatement;
        const { invariants, bodyStmts } = this.extractLoopInvariants(ws.statement);
        const ctrl = this.makeLoopControlTarget(this.scopes.length, [ws.expression, ws.statement]);
        this.controls.push(ctrl);

        const condPre: IrStmt[] = [];
        const condDeferred: IrDropStmt[] = [];
        const cond = this.flushDeferredPreserving(
          this.lowerExpr(ws.expression, false, BOOL_T, condPre, condDeferred),
          condDeferred,
          condPre,
        );

        const preLive = new Set(this.liveOwned);
        const bodyRes = this.lowerBlock(bodyStmts);
        this.controls.pop();
        // Loop might execute 0 times, exit via break, or reach condition via continue: union preLive + breakLives + continueLives + post-body live.
        for (const id of preLive) this.liveOwned.add(id);
        for (const bl of ctrl.breakLives) for (const id of bl) this.liveOwned.add(id);
        for (const cl of ctrl.continueLives) for (const id of cl) this.liveOwned.add(id);

        const invField = invariants.length > 0 ? { invariants } : {};
        if (condPre.length === 0) {
          out.push({ k: "while", cond, ...invField, body: bodyRes.stmts });
        } else {
          // Hoist side-effecting condition into `while (true) { <condPre>; if (!cond) break; <body> }`
          const body: IrStmt[] = [
            ...condPre,
            {
              k: "if",
              cond: { k: "un", ty: BOOL_T, op: "!", expr: cond, checked: false, pos: this.pos(ws.expression) },
              then: [{ k: "break", drops: [] }],
            },
            ...bodyRes.stmts,
          ];
          out.push({ k: "while", cond: { k: "lit", ty: BOOL_T, value: true }, ...invField, body });
        }
        return { terminated: false };
      }

      case SyntaxKind.DoStatement: {
        const ds = s as ts.DoStatement;
        const { invariants, bodyStmts } = this.extractLoopInvariants(ds.statement);
        const ctrl = this.makeLoopControlTarget(this.scopes.length, [ds.statement, ds.expression]);
        this.controls.push(ctrl);
        const bodyRes = this.lowerBlock(bodyStmts);
        for (const cl of ctrl.continueLives) for (const id of cl) this.liveOwned.add(id);
        const condPre: IrStmt[] = [];
        const condDeferred: IrDropStmt[] = [];
        const cond = this.flushDeferredPreserving(
          this.lowerExpr(ds.expression, false, BOOL_T, condPre, condDeferred),
          condDeferred,
          condPre,
        );
        this.controls.pop();
        for (const bl of ctrl.breakLives) for (const id of bl) this.liveOwned.add(id);
        out.push({
          k: "doWhile",
          body: bodyRes.stmts,
          ...(condPre.length > 0 ? { condPre } : {}),
          cond,
          ...(invariants.length > 0 ? { invariants } : {}),
        });
        return { terminated: false };
      }

      case SyntaxKind.ForStatement: {
        const fs = s as ts.ForStatement;
        const headerScope = this.pushScope();
        const initStmts: IrStmt[] = [];
        if (fs.initializer) {
          if (fs.initializer.kind === SyntaxKind.VariableDeclarationList) {
            this.lowerVarDeclList(fs.initializer as ts.VariableDeclarationList, initStmts);
          } else {
            this.lowerExprStmt(fs.initializer, initStmts, false);
          }
        }
        const { invariants, bodyStmts } = this.extractLoopInvariants(fs.statement);

        // Header scope drops run right after the `for` statement, so `break` only drops inner body scopes.
        const ctrl = this.makeLoopControlTarget(this.scopes.length, [fs.condition, fs.statement, fs.incrementor]);
        this.controls.push(ctrl);

        const condPre: IrStmt[] = [];
        const condDeferred: IrDropStmt[] = [];
        const cond = fs.condition
          ? this.flushDeferredPreserving(
              this.lowerExpr(fs.condition, false, BOOL_T, condPre, condDeferred),
              condDeferred,
              condPre,
            )
          : undefined;

        const preLive = new Set(this.liveOwned);
        const bodyRes = this.lowerBlock(bodyStmts);
        for (const cl of ctrl.continueLives) for (const id of cl) this.liveOwned.add(id);

        const stepStmts: IrStmt[] = [];
        if (fs.incrementor) {
          this.lowerExprStmt(fs.incrementor, stepStmts, false);
        }
        this.controls.pop();
        for (const id of preLive) this.liveOwned.add(id);
        for (const bl of ctrl.breakLives) for (const id of bl) this.liveOwned.add(id);

        const loopBody =
          condPre.length > 0 && cond
            ? [
                ...condPre,
                {
                  k: "if" as const,
                  cond: {
                    k: "un" as const,
                    ty: BOOL_T,
                    op: "!" as const,
                    expr: cond,
                    checked: false,
                    pos: this.pos(fs.condition!),
                  },
                  then: [{ k: "break" as const, drops: [] }],
                },
                ...bodyRes.stmts,
              ]
            : bodyRes.stmts;

        out.push({
          k: "for",
          ...(initStmts.length > 0 ? { init: initStmts } : {}),
          ...(cond && condPre.length === 0 ? { cond } : {}),
          ...(stepStmts.length > 0 ? { step: stepStmts } : {}),
          ...(invariants.length > 0 ? { invariants } : {}),
          body: loopBody,
        });
        this.emitScopeExitDrops(headerScope, out);
        this.popScope();
        return { terminated: false };
      }

      case SyntaxKind.SwitchStatement: {
        const sw = s as ts.SwitchStatement;
        const deferred: IrDropStmt[] = [];
        const disc = this.flushDeferredPreserving(
          this.lowerExpr(sw.expression, false, undefined, out, deferred),
          deferred,
          out,
        );

        const clauses = sw.caseBlock.clauses;
        const switchScopeStart = this.scopes.length;
        const ctrl: ControlTarget = {
          loop: false,
          breakScopeStart: switchScopeStart,
          continueScopeStart: switchScopeStart,
          breakLives: [],
          continueLives: [],
          deadOnLoopEntry: new Set(),
          reassignedDead: new Set(),
        };
        this.controls.push(ctrl);

        const preLive = new Set(this.liveOwned);
        const cases: IrSwitchCase[] = [];
        let pendingValues: IrExpr[] = [];
        let exitLive: Set<IrSlotId> | null = null;
        let hasDefault = false;

        for (let ci = 0; ci < clauses.length; ci++) {
          const clause = clauses[ci]!;
          if (clause.kind === SyntaxKind.CaseClause) {
            const cc = clause as ts.CaseClause;
            const valConst = evaluateConstExprAst(makeConstEvalEnv(this), cc.expression, disc.ty);
            if (valConst) {
              const rawVal = constValToIrExpr(this, valConst, out, this.pos(cc.expression));
              pendingValues.push(this.coerceExpr(rawVal, disc.ty, out));
            }
            if (cc.statements.length === 0) continue; // grouped case labels
            this.liveOwned = new Set(preLive);
            const blk = this.lowerBlock(cc.statements);
            exitLive = blk.terminated ? null : new Set(this.liveOwned);
            cases.push({ values: pendingValues, body: blk.stmts });
            pendingValues = [];
          } else {
            hasDefault = true;
            pendingValues = [];
            this.liveOwned = new Set(preLive);
            const blk = this.lowerBlock(clause.statements);
            exitLive = blk.terminated ? null : new Set(this.liveOwned);
            cases.push({ values: [], body: blk.stmts, isDefault: true });
          }
        }
        if (pendingValues.length > 0) {
          cases.push({ values: pendingValues, body: [] });
          exitLive = new Set(preLive);
        }
        this.controls.pop();
        const mergedLive = new Set<IrSlotId>();
        if (exitLive) for (const id of exitLive) mergedLive.add(id);
        for (const bl of ctrl.breakLives) for (const id of bl) mergedLive.add(id);
        if (!hasDefault) for (const id of preLive) mergedLive.add(id);
        this.liveOwned = mergedLive;
        out.push({ k: "switch", disc, cases });
        return { terminated: hasDefault && !exitLive && ctrl.breakLives.length === 0 };
      }

      case SyntaxKind.BreakStatement: {
        const target = this.findControlTarget(false);
        const drops = target ? this.collectLiveDrops(target.breakScopeStart) : [];
        if (target) this.recordSurvivingSlots(drops, target.breakLives);
        out.push({ k: "break", drops });
        return { terminated: true };
      }

      case SyntaxKind.ContinueStatement: {
        const target = this.findControlTarget(true);
        const drops = target ? this.collectLiveDrops(target.continueScopeStart) : [];
        if (target) this.recordSurvivingSlots(drops, target.continueLives);
        out.push({ k: "continue", drops });
        return { terminated: true };
      }

      case SyntaxKind.ReturnStatement: {
        const rs = s as ts.ReturnStatement;
        let value: IrExpr | undefined;
        const deferred: IrDropStmt[] = [];
        if (rs.expression) {
          const raw = this.lowerExpr(rs.expression, !this.inEnsures, this.returnTy, out, deferred);
          value = this.coerceExpr(raw, this.returnTy, out);
        }
        // Reverse deferred temporary drops come first, then enclosing scope live owned drops (bounded by returnScopeStart for ensures).
        const drops: IrDropStmt[] = [...deferred.reverse(), ...this.collectLiveDrops(this.returnScopeStart)];
        out.push({ k: "return", ...(value ? { value } : {}), drops });
        return { terminated: true };
      }

      default:
        return { terminated: false };
    }
  }

  private lowerVarDeclList(vdl: ts.VariableDeclarationList, out: IrStmt[]): void {
    for (const decl of vdl.declarations) {
      if (decl.name.kind === SyntaxKind.ObjectBindingPattern) {
        const dd = this.body.destructDecls.get(decl);
        if (!dd || !decl.initializer) continue;
        const deferred: IrDropStmt[] = [];
        if (dd.consumesOwned) {
          const raw = this.lowerExpr(decl.initializer, true, dd.initType, out, deferred);
          const initVal = this.coerceExpr(raw, dd.initType, out);
          const tmp = this.allocSlot("__destr", dd.initType, false, false);
          // Ownership of every field is transferred immediately via trap-free fieldGet into `bSlot`;
          // remove `tmp` from ownedSlots/liveOwned so trap unwind cannot double-drop extracted fields.
          const tmpIdx = this.ownedSlots.indexOf(tmp);
          if (tmpIdx >= 0) this.ownedSlots.splice(tmpIdx, 1);
          this.liveOwned.delete(tmp.id);
          out.push({ k: "let", slot: tmp.id, ty: dd.initType, init: initVal });
          const tmpExpr: IrExpr = { k: "var", ty: dd.initType, slot: tmp.id };
          for (const b of dd.bindings) {
            const bSlot = this.declareLocal(b.localName, b.type, false);
            out.push({
              k: "let",
              slot: bSlot.id,
              ty: b.type,
              init: { k: "fieldGet", ty: b.type, target: tmpExpr, field: b.fieldName },
            });
          }
        } else {
          let base: IrExpr;
          if (isOwnedStrictType(dd.initType) || dd.initType.k === "ref" || dd.initType.k === "mut") {
            base = this.lowerReceiver(decl.initializer, out, deferred);
          } else {
            const raw = this.lowerExpr(decl.initializer, false, dd.initType, out, deferred);
            base = this.materializeCopy(this.coerceExpr(raw, dd.initType, out), out, "__destr");
          }
          if (dd.bindings.length > 1) {
            base = this.materializePtrBorrows(base, out);
          }
          for (const b of dd.bindings) {
            const bSlot = this.declareLocal(b.localName, b.type, false);
            out.push({
              k: "let",
              slot: bSlot.id,
              ty: b.type,
              init: { k: "fieldGet", ty: b.type, target: base, field: b.fieldName },
            });
          }
        }
        this.flushDeferredDrops(deferred, out);
        continue;
      }
      if (decl.name.kind !== SyntaxKind.Identifier) continue;
      const name = (decl.name as ts.Identifier).text;
      const ty = this.body.varTypes.get(decl) ?? ERR_T;
      const initInner = decl.initializer ? unwrapParens(decl.initializer) : undefined;
      const resInit =
        initInner?.kind === SyntaxKind.CallExpression
          ? this.body.resourceInitCalls.get(initInner as ts.CallExpression)
          : undefined;
      if (resInit && initInner?.kind === SyntaxKind.CallExpression) {
        const initCall = initInner as ts.CallExpression;
        const deferred: IrDropStmt[] = [];
        let valExpr = this.coerceExpr(
          this.lowerExpr(initCall.arguments[0]!, true, resInit.valType, out, deferred),
          resInit.valType,
          out,
        );
        let ctxExpr: IrExpr | undefined;
        if (resInit.kind === "ownWith" && initCall.arguments[1]) {
          const cOut: IrStmt[] = [];
          ctxExpr = this.coerceExpr(
            this.lowerExpr(initCall.arguments[1], false, resInit.ctxType, cOut, deferred),
            resInit.ctxType,
            cOut,
          );
          if (cOut.length > 0 || mayMutateState(ctxExpr)) {
            if (!isOwnedStrictType(valExpr.ty)) {
              valExpr = this.snapshotCopy(valExpr, out, "__rval");
            } else {
              const tmp = this.allocSlot("__rval", valExpr.ty, false, false);
              out.push({ k: "let", slot: tmp.id, ty: valExpr.ty, init: valExpr });
              this.liveOwned.delete(tmp.id);
              valExpr = { k: "move", ty: valExpr.ty, slot: tmp.id };
            }
          }
          out.push(...cOut);
        }
        const cleanupKey = formatMonoKey(resInit.cleanupFn);
        const cleanupIrName =
          this.finalIrNameByKey.get(cleanupKey) ?? resInit.cleanupFn.name?.text ?? "anon";
        const slot = this.declareResourceLocal(name, resInit, cleanupIrName, this.pos(decl));
        out.push({
          k: "resourceInit",
          slot: slot.id,
          valTy: resInit.valType,
          value: valExpr,
          ...(resInit.ctxType && ctxExpr ? { ctxTy: resInit.ctxType, ctx: ctxExpr } : {}),
        });
        this.flushDeferredDrops(deferred, out);
        continue;
      }
      let init: IrExpr | undefined;
      const deferred: IrDropStmt[] = [];
      if (decl.initializer) {
        const raw = this.lowerExpr(decl.initializer, true, ty, out, deferred);
        init = this.coerceExpr(raw, ty, out);
      }
      const slot = this.declareLocal(name, ty, false);
      out.push({ k: "let", slot: slot.id, ty, ...(init ? { init } : {}), range: this.range(decl) });
      this.flushDeferredDrops(deferred, out);
    }
  }

  private lowerEnsures(call: ts.CallExpression): void {
    const pred = call.arguments[0];
    if (!pred) return;
    const inner = unwrapParens(pred);
    const savedLive = new Set(this.liveOwned);
    const savedReturnTy = this.returnTy;
    const savedReturnScopeStart = this.returnScopeStart;
    const savedInEnsures = this.inEnsures;
    const scope = this.pushScope();
    const out: IrStmt[] = [];
    let resultSlot: IrSlot;

    this.returnTy = BOOL_T;
    this.returnScopeStart = this.scopes.length - 1;
    this.inEnsures = true;
    try {
      const fnExpr =
        inner.kind === SyntaxKind.ArrowFunction || inner.kind === SyntaxKind.FunctionExpression
          ? (inner as ts.ArrowFunction | ts.FunctionExpression)
          : undefined;
      const p0 = fnExpr?.parameters[0];
      const pName = p0 && p0.name.kind === SyntaxKind.Identifier ? (p0.name as ts.Identifier).text : "__ret";
      resultSlot = this.declareLocal(pName, this.body.ret, false);
      // Do not drop resultSlot inside ensures (owned by caller return value).
      this.liveOwned.delete(resultSlot.id);
      if (fnExpr) {
        if (fnExpr.body.kind === SyntaxKind.Block) {
          this.lowerStmtList((fnExpr.body as ts.Block).statements, out, false);
        } else {
          const deferred: IrDropStmt[] = [];
          const cond = this.lowerExpr(fnExpr.body, false, BOOL_T, out, deferred);
          out.push({ k: "return", value: cond, drops: [...deferred.reverse()] });
        }
      }

      // Remove ensures' resultSlot from ownedSlots if body.ret is owned (it borrows the return value).
      if (isOwnedStrictType(this.body.ret)) {
        const idx = this.ownedSlots.indexOf(resultSlot);
        if (idx >= 0) this.ownedSlots.splice(idx, 1);
        const sIdx = scope.owned.indexOf(resultSlot);
        if (sIdx >= 0) scope.owned.splice(sIdx, 1);
      }
    } finally {
      this.returnTy = savedReturnTy;
      this.returnScopeStart = savedReturnScopeStart;
      this.inEnsures = savedInEnsures;
      this.popScope();
      this.liveOwned = savedLive;
    }

    this.ensuresList.push({
      resultSlot: resultSlot.id,
      body: out,
      checked: true,
      pos: this.pos(call),
      range: this.range(call),
    });
  }

  private lowerExprStmt(
    expr: Node,
    out: IrStmt[],
    isFnTop: boolean,
  ): { readonly terminated: boolean } {
    const inner = unwrapParens(expr);

    // `void x;` -> evaluate if side-effecting, drop if owned temporary; plain local variable read is a no-op!
    if (inner.kind === SyntaxKind.VoidExpression) {
      if (isFnTop) this.inLeadingContract = false;
      const op = unwrapParens((inner as ts.VoidExpression).expression);
      if (op.kind === SyntaxKind.Identifier && this.lookupSlot((op as ts.Identifier).text)) {
        return { terminated: false };
      }
      return this.lowerExprStmt(op, out, false);
    }

    // Contract & panic calls + mutating container method calls
    if (inner.kind === SyntaxKind.CallExpression) {
      const call = inner as ts.CallExpression;
      const callee = unwrapParens(call.expression);
      const coreName =
        callee.kind === SyntaxKind.Identifier || callee.kind === SyntaxKind.PropertyAccessExpression
          ? this.resolveCoreName(callee)
          : undefined;
      if (coreName === "requires") {
        const preStart = out.length;
        const deferred: IrDropStmt[] = [];
        const cond = call.arguments[0]
          ? this.flushDeferredPreserving(
              this.lowerExpr(call.arguments[0], false, BOOL_T, out, deferred),
              deferred,
              out,
            )
          : ({ k: "lit", ty: BOOL_T, value: true } as const);
        for (let k = preStart; k < out.length; k++) {
          const st = out[k]!;
          if (st.k === "let" || st.k === "assign" || st.k === "expr" || st.k === "if") {
            out[k] = { ...st, fromContract: true };
          }
        }
        out.push({ k: "requires", cond, checked: true, pos: this.pos(call), range: this.range(call) });
        if (isFnTop && this.inLeadingContract) this.leadingContractEnd = out.length;
        return { terminated: false };
      }
      if (coreName === "invariant") {
        // Loop invariants are elevated onto IR loop nodes by `extractLoopInvariants`.
        if (isFnTop) this.inLeadingContract = false;
        return { terminated: false };
      }
      if (coreName === "ensures" && isFnTop) {
        this.lowerEnsures(call);
        return { terminated: false };
      }
      if (coreName === "panic") {
        if (isFnTop) this.inLeadingContract = false;
        const msgArg = call.arguments[0];
        const msgInner = msgArg ? unwrapParens(msgArg) : undefined;
        const message =
          msgInner &&
          (msgInner.kind === SyntaxKind.StringLiteral ||
            msgInner.kind === SyntaxKind.NoSubstitutionTemplateLiteral)
            ? (msgInner as ts.StringLiteral).text
            : "panic";
        out.push({ k: "expr", expr: { k: "panic", ty: NEVER_T, message, pos: this.pos(call) } });
        return { terminated: true };
      }
    }

    if (isFnTop) this.inLeadingContract = false;

    // Statement-level assignments & ++/--
    if (inner.kind === SyntaxKind.BinaryExpression) {
      const bin = inner as ts.BinaryExpression;
      const op = bin.operatorToken.kind;
      if (op >= SyntaxKind.FirstAssignment && op <= SyntaxKind.LastAssignment) {
        const deferred: IrDropStmt[] = [];
        this.lowerAssignment(bin, false, out, deferred, this.range(bin), false);
        this.flushDeferredDrops(deferred, out);
        return { terminated: false };
      }
    }
    if (
      inner.kind === SyntaxKind.PrefixUnaryExpression ||
      inner.kind === SyntaxKind.PostfixUnaryExpression
    ) {
      const un = inner as ts.PrefixUnaryExpression | ts.PostfixUnaryExpression;
      if (un.operator === SyntaxKind.PlusPlusToken || un.operator === SyntaxKind.MinusMinusToken) {
        const deferred: IrDropStmt[] = [];
        this.lowerIncDec(
          un.operand,
          un.operator === SyntaxKind.PlusPlusToken ? "+" : "-",
          false,
          false,
          un,
          out,
          deferred,
          this.range(un),
        );
        this.flushDeferredDrops(deferred, out);
        return { terminated: false };
      }
    }

    // General expression statement (e.g. function call, discarded owned temporary!)
    const deferred: IrDropStmt[] = [];
    const e = this.lowerExpr(inner, false, undefined, out, deferred);
    if (!isPlaceExpr(e) && isOwnedStrictType(e.ty)) {
      const tmp = this.allocSlot("__discard", e.ty, false, false);
      out.push({ k: "let", slot: tmp.id, ty: tmp.ty, init: e });
      out.push({ k: "drop", slot: tmp.id, ty: tmp.ty });
      this.liveOwned.delete(tmp.id);
    } else if (!isPlaceExpr(e) && e.k !== "lit") {
      out.push({ k: "expr", expr: e, range: this.range(expr) });
    }
    this.flushDeferredDrops(deferred, out);
    return { terminated: e.ty.k === "never" };
  }

  lowerIncDec(
    operand: Node,
    op: "+" | "-",
    isPostfix: boolean,
    needValue: boolean,
    node: Node,
    out: IrStmt[],
    deferred: IrDropStmt[],
    stmtRange?: IrRange,
  ): IrExpr {
    const target = unwrapParens(operand);
    const ty = this.exprTy(target);
    const one: IrExpr = { k: "lit", ty, value: ty.k === "num" && isBigIntNum(ty.name) ? 1n : 1 };
    const checked = isCheckedBinOp(op, ty);

    if (target.kind === SyntaxKind.Identifier) {
      const slot = this.lookupSlot((target as ts.Identifier).text)!;
      const cur: IrExpr = { k: "var", ty: slot.ty, slot: slot.id };
      let oldSlot: IrSlot | undefined;
      if (isPostfix && needValue) {
        oldSlot = this.allocSlot("__old", slot.ty, false, false);
        out.push({ k: "let", slot: oldSlot.id, ty: slot.ty, init: cur });
      }
      out.push({
        k: "assign",
        slot: slot.id,
        ty: slot.ty,
        value: { k: "bin", ty: slot.ty, op, left: cur, right: one, checked, pos: this.pos(node), range: this.range(node) },
        ...(stmtRange ? { range: stmtRange } : {}),
      });
      return oldSlot ? { k: "var", ty: oldSlot.ty, slot: oldSlot.id } : cur;
    }

    const pa = target as ts.PropertyAccessExpression;
    const base = this.materializePtrBorrows(this.lowerReceiver(pa.expression, out, deferred), out);
    const field = pa.name.text;
    const cur: IrExpr = { k: "fieldGet", ty, target: base, field };
    let oldSlot: IrSlot | undefined;
    if (isPostfix && needValue) {
      oldSlot = this.allocSlot("__old", ty, false, false);
      out.push({ k: "let", slot: oldSlot.id, ty, init: cur });
    }
    out.push({
      k: "fieldAssign",
      target: base,
      field,
      ty,
      value: { k: "bin", ty, op, left: cur, right: one, checked, pos: this.pos(node), range: this.range(node) },
      ...(stmtRange ? { range: stmtRange } : {}),
    });
    return oldSlot ? { k: "var", ty: oldSlot.ty, slot: oldSlot.id } : cur;
  }

  lowerAssignment(
    bin: ts.BinaryExpression,
    moveResult: boolean,
    out: IrStmt[],
    deferred: IrDropStmt[],
    stmtRange?: IrRange,
    needValue = true,
  ): IrExpr {
    const op = bin.operatorToken.kind;
    const lhs = unwrapParens(bin.left);

    const target =
      lhs.kind === SyntaxKind.Identifier
        ? (() => {
            const slot = this.lookupSlot((lhs as ts.Identifier).text)!;
            const read = (): IrExpr => ({ k: "var", ty: slot.ty, slot: slot.id });
            const write = (value: IrExpr, dst: IrStmt[], range?: IrRange): void => {
              dst.push({ k: "assign", slot: slot.id, ty: slot.ty, value, ...(range ? { range } : {}) });
            };
            const finishVal = (): IrExpr => {
              if (moveResult && isOwnedStrictType(slot.ty)) {
                this.liveOwned.delete(slot.id);
                return { k: "move", ty: slot.ty, slot: slot.id };
              }
              return read();
            };
            return { kind: "slot" as const, slot, ty: slot.ty, read, write, finishVal };
          })()
        : (() => {
            const pa = lhs as ts.PropertyAccessExpression;
            const base = this.materializePtrBorrows(this.lowerReceiver(pa.expression, out, deferred), out);
            const field = pa.name.text;
            const fTy = this.exprTy(pa);
            const read = (): IrExpr => ({ k: "fieldGet", ty: fTy, target: base, field });
            const write = (value: IrExpr, dst: IrStmt[], range?: IrRange): void => {
              dst.push({ k: "fieldAssign", target: base, field, ty: fTy, value, ...(range ? { range } : {}) });
            };
            return { kind: "field" as const, base, field, ty: fTy, read, write, finishVal: read };
          })();

    // Nullish coalescing assignment `x ??= rhs`
    if (op === SyntaxKind.QuestionQuestionEqualsToken) {
      if (target.ty.k === "undefined") {
        const rhsVal = this.coerceExpr(
          this.lowerExpr(bin.right, true, target.ty, out, deferred),
          target.ty,
          out,
        );
        target.write(rhsVal, out);
        return target.read();
      }
      if (target.ty.k !== "option") {
        return target.finishVal();
      }
      const preLive = new Set(this.liveOwned);
      const rhsBody: IrStmt[] = [];
      const rhsDeferred: IrDropStmt[] = [];
      const rhsVal = this.coerceExpr(
        this.lowerExpr(bin.right, true, target.ty, rhsBody, rhsDeferred),
        target.ty,
        rhsBody,
      );
      target.write(rhsVal, rhsBody);
      this.flushDeferredDrops(rhsDeferred, rhsBody);
      // RHS runs conditionally: union preLive so any owned var moved in RHS is still dropped idempotently if skipped.
      for (const id of preLive) this.liveOwned.add(id);
      if (target.kind === "slot" && isOwnedStrictType(target.ty)) {
        this.liveOwned.add(target.slot.id);
      }
      out.push({
        k: "if",
        cond: {
          k: "un",
          ty: BOOL_T,
          op: "!",
          expr: { k: "optionIsSome", ty: BOOL_T, target: target.read() },
          checked: false,
          pos: this.pos(bin),
        },
        then: rhsBody,
      });
      if (needValue && sameStrictType(this.exprTy(bin), target.ty.inner)) {
        return { k: "optionUnwrap", ty: target.ty.inner, target: target.finishVal() };
      }
      return target.finishVal();
    }

    // Logical assignments `x &&= rhs`, `x ||= rhs`
    if (op === SyntaxKind.AmpersandAmpersandEqualsToken || op === SyntaxKind.BarBarEqualsToken) {
      const isAnd = op === SyntaxKind.AmpersandAmpersandEqualsToken;
      const preLive = new Set(this.liveOwned);
      const rhsBody: IrStmt[] = [];
      const rhsDeferred: IrDropStmt[] = [];
      const rhsVal = this.lowerExpr(bin.right, false, BOOL_T, rhsBody, rhsDeferred);
      target.write(rhsVal, rhsBody);
      this.flushDeferredDrops(rhsDeferred, rhsBody);
      for (const id of preLive) this.liveOwned.add(id);
      const cur = target.read();
      out.push({
        k: "if",
        cond: isAnd ? cur : { k: "un", ty: BOOL_T, op: "!", expr: cur, checked: false, pos: this.pos(bin) },
        then: rhsBody,
      });
      return cur;
    }

    // Simple assignment `=` (with trap-safe overwrite drop for owned locals and OwnedStruct fields!)
    if (op === SyntaxKind.EqualsToken) {
      const rhs = this.coerceExpr(
        this.lowerExpr(bin.right, true, target.ty, out, deferred),
        target.ty,
        out,
      );
      const needsOverwriteDrop =
        isOwnedStrictType(target.ty) &&
        (target.kind === "field" ||
          this.liveOwned.has(target.slot.id) ||
          this.isDeadOnEnclosingLoopEntry(target.slot.id));
      if (needsOverwriteDrop) {
        // Trap-safe overwrite: evaluate RHS into temp slot first, drop old value, then move temp -> target.
        const tmp = this.allocSlot(target.kind === "slot" ? "__ow" : "__owf", target.ty, false, false);
        out.push({ k: "let", slot: tmp.id, ty: target.ty, init: rhs });
        out.push(
          target.kind === "slot"
            ? { k: "drop", slot: target.slot.id, ty: target.ty }
            : { k: "dropField", target: target.base, field: target.field, ty: target.ty },
        );
        target.write({ k: "move", ty: target.ty, slot: tmp.id }, out, stmtRange);
        this.liveOwned.delete(tmp.id);
        if (target.kind === "slot") this.liveOwned.add(target.slot.id);
      } else {
        target.write(rhs, out, stmtRange);
        if (target.kind === "slot" && isOwnedStrictType(target.ty)) this.liveOwned.add(target.slot.id);
      }
      return target.finishVal();
    }

    // Compound numeric/bitwise assignment (+=, -=, *=, /=, %=, &=, |=, ^=, <<=, >>=, >>>=)
    const irOp = mapBinOp(op)!;
    const cur = target.read();
    const rOut: IrStmt[] = [];
    const rhs = this.lowerExpr(bin.right, false, target.ty, rOut, deferred);
    const lhsVal =
      rOut.length > 0 || mayMutateState(rhs) ? this.snapshotCopy(cur, out, "__lhs") : cur;
    out.push(...rOut);
    target.write(
      {
        k: "bin",
        ty: target.ty,
        op: irOp,
        left: lhsVal,
        right: rhs,
        checked: isCheckedBinOp(irOp, target.ty),
        pos: this.pos(bin),
        range: this.range(bin),
      },
      out,
      stmtRange,
    );
    return cur;
  }

  lowerExpr(
    node: Node,
    move: boolean,
    want: StrictType | undefined,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr {
    return lowerIrExpr(this, node, move, want, out, deferred);
  }

  lowerObjectLiteral(
    ol: ts.ObjectLiteralExpression,
    ty: StrictType,
    asOwnedStruct: boolean,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr {
    return lowerIrObjectLiteral(this, ol, ty, asOwnedStruct, out, deferred);
  }

  lowerCallExpr(
    call: ts.CallExpression,
    want: StrictType | undefined,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr {
    return lowerIrCallExpr(this, call, want, out, deferred);
  }
}

function collectExportedTopFnDecls(sf: SourceFile): Set<ts.FunctionDeclaration> {
  const exportedNames = new Set<string>();
  const exportedDecls = new Set<ts.FunctionDeclaration>();
  for (const stmt of sf.statements) {
    if (stmt.kind === SyntaxKind.FunctionDeclaration) {
      const fn = stmt as ts.FunctionDeclaration;
      const isExp = !!fn.modifiers?.some((m) => m.kind === SyntaxKind.ExportKeyword);
      if (isExp) {
        exportedDecls.add(fn);
        if (fn.name) exportedNames.add(fn.name.text);
      }
    } else if (stmt.kind === SyntaxKind.ExportDeclaration) {
      const ed = stmt as ts.ExportDeclaration;
      if (!ed.isTypeOnly && !ed.moduleSpecifier && ed.exportClause?.kind === SyntaxKind.NamedExports) {
        for (const el of (ed.exportClause as ts.NamedExports).elements) {
          if (!el.isTypeOnly) {
            exportedNames.add((el.propertyName ?? el.name).text);
          }
        }
      }
    } else if (stmt.kind === SyntaxKind.ExportAssignment) {
      const ea = stmt as ts.ExportAssignment;
      const expr = unwrapParens(ea.expression);
      if (expr.kind === SyntaxKind.Identifier) {
        exportedNames.add((expr as ts.Identifier).text);
      }
    }
  }
  for (const stmt of sf.statements) {
    if (stmt.kind === SyntaxKind.FunctionDeclaration) {
      const fn = stmt as ts.FunctionDeclaration;
      if (fn.name && exportedNames.has(fn.name.text)) {
        exportedDecls.add(fn);
      }
    }
  }
  return exportedDecls;
}

/** Lowers all valid concrete strict/rt functions across multiple checked files (and reachable cross-file callees) into a single 1-TU `IrModule`. */
function lowerCheckedProgramToIrInner(
  entries: readonly { readonly host: TsProjectHost; readonly strict: StrictCheckResult }[],
  extDiagnostics?: Diagnostic[],
): IrModule {
  const bodiesByKey = new Map<string, CheckedFnBody>();
  const sourceEntryByKey = new Map<string, { readonly host: TsProjectHost; readonly strict: StrictCheckResult }>();
  const finalIrNameByKey = new Map<string, string>();
  const usedIrNames = new Set<string>();
  const queue: CheckedFnBody[] = [];
  const externalCache = new Map<string, { readonly host: TsProjectHost; readonly strict: StrictCheckResult }>();

  const allocUniqueIrName = (key: string, preferred: string): string => {
    const existing = finalIrNameByKey.get(key);
    if (existing) return existing;
    let candidate = preferred;
    let suffix = 2;
    while (usedIrNames.has(candidate)) {
      candidate = `${preferred}_${suffix++}`;
    }
    usedIrNames.add(candidate);
    finalIrNameByKey.set(key, candidate);
    return candidate;
  };

  const enqueue = (
    body: CheckedFnBody,
    entry: { readonly host: TsProjectHost; readonly strict: StrictCheckResult },
    preferredIrName?: string,
  ): void => {
    if (body.isTemplate || entry.strict.errorFns.has(body.fnDecl) || bodiesByKey.has(body.key)) return;
    bodiesByKey.set(body.key, body);
    sourceEntryByKey.set(body.key, entry);
    allocUniqueIrName(body.key, preferredIrName ?? body.irName);
    queue.push(body);
  };

  const checkedBodyMapByStrict = new Map<StrictCheckResult, Map<string, CheckedFnBody>>();
  const lookupCheckedBody = (strict: StrictCheckResult, monoKey: string): CheckedFnBody | undefined => {
    let byKey = checkedBodyMapByStrict.get(strict);
    if (!byKey) {
      byKey = new Map<string, CheckedFnBody>();
      for (const b of strict.checkedBodies) {
        if (!byKey.has(b.key)) byKey.set(b.key, b);
      }
      checkedBodyMapByStrict.set(strict, byKey);
    }
    return byKey.get(monoKey);
  };

  const discoverBody = (
    monoKey: string,
    fnDecl: ts.FunctionDeclaration,
    callerEntry: { readonly host: TsProjectHost; readonly strict: StrictCheckResult },
    preferredIrName?: string,
  ): void => {
    if (bodiesByKey.has(monoKey)) return;
    // Check caller's own StrictCheckResult first (cross-file generic monomorphizations live there!).
    const localMatch = lookupCheckedBody(callerEntry.strict, monoKey);
    if (localMatch) {
      enqueue(localMatch, callerEntry, preferredIrName ?? localMatch.irName);
      return;
    }
    const targetSf = getSourceFileOf(fnDecl);
    if (!targetSf) return;
    const realTarget = safeRealpath(targetSf.fileName);
    let extEntry = externalCache.get(realTarget);
    if (!extEntry) {
      const extChecked = checkLoadedSourceFileWithStrict(callerEntry.host, targetSf.fileName);
      if (extDiagnostics && extChecked.result.diagnostics.length > 0) {
        extDiagnostics.push(...extChecked.result.diagnostics);
      }
      extEntry = { host: callerEntry.host, strict: extChecked.strict };
      externalCache.set(realTarget, extEntry);
    }
    const match = lookupCheckedBody(extEntry.strict, monoKey);
    if (match) enqueue(match, extEntry, preferredIrName ?? match.irName);
  };

  // Pre-seed externalCache with each checked file's own entry (avoids re-checking files in multi-file graph).
  for (const entry of entries) {
    externalCache.set(entry.strict.file, entry);
  }

  for (const entry of entries) {
    for (const b of entry.strict.checkedBodies) enqueue(b, entry);
  }
  for (const entry of entries) {
    for (const target of entry.strict.managedCallTargets.values()) {
      discoverBody(target.monoKey, target.fnDecl, entry, target.irName);
    }
    for (const rk of entry.strict.rtAudioKernels.values()) {
      discoverBody(formatMonoKey(rk.fnDecl), rk.fnDecl, entry);
    }
    for (const refDecl of entry.strict.managedStrictFnRefs) {
      discoverBody(formatMonoKey(refDecl), refDecl, entry);
    }
  }

  // Phase 1: BFS-discover all reachable cross-file callees (including transitive cross-file generic monomorphizations,
  // Resource cleanup functions, and cfn trampoline targets) and assign globally unique IR names before lowering any body.
  let cursor = 0;
  while (cursor < queue.length) {
    const body = queue[cursor++]!;
    const callerEntry = sourceEntryByKey.get(body.key) ?? entries[0]!;
    for (const target of body.callTargets.values()) {
      discoverBody(target.monoKey, target.fnDecl, callerEntry, target.irName);
    }
    for (const resInit of body.resourceInitCalls.values()) {
      discoverBody(formatMonoKey(resInit.cleanupFn), resInit.cleanupFn, callerEntry);
    }
    for (const cfnTarget of body.cfnTargets.values()) {
      discoverBody(formatMonoKey(cfnTarget), cfnTarget, callerEntry);
    }
  }

  // Collect deduplicated referenced C header specs and cfn callback trampoline metadata.
  const cSpecSet = new Set<string>();
  for (const entry of externalCache.values()) {
    for (const sp of entry.strict.importedCSpecs) cSpecSet.add(sp);
  }
  const cfnWrappers: IrCfnWrapper[] = [];
  const cfnWrapperNameByIrName = new Map<string, string>();
  for (const body of queue) {
    for (const cf of body.cFnCallTargets.values()) cSpecSet.add(cf.spec);
    for (const cc of body.cConstReads.values()) cSpecSet.add(cc.spec);
    for (const targetFn of body.cfnTargets.values()) {
      const monoKey = formatMonoKey(targetFn);
      const irName = finalIrNameByKey.get(monoKey);
      const targetBody = bodiesByKey.get(monoKey);
      if (!irName || !targetBody || cfnWrapperNameByIrName.has(irName)) continue;
      const wrapperName = `triad_cfn_${cfnWrappers.length}`;
      cfnWrapperNameByIrName.set(irName, wrapperName);
      const targetSf = getSourceFileOf(targetFn);
      cfnWrappers.push({
        irName,
        wrapperName,
        params: targetBody.params.map((p) => p.type),
        ret: targetBody.ret,
        file: targetSf ? safeRealpath(targetSf.fileName) : "",
      });
    }
  }
  const mergedBySpec = new Map<string, MergedCSpec>();
  for (const entry of externalCache.values()) {
    if (entry.strict.importedCSpecs.length === 0) continue;
    const reg = collectCDecls(entry.host);
    for (const sp of entry.strict.importedCSpecs) {
      const m = reg.specs.get(sp);
      if (m && !mergedBySpec.has(sp)) mergedBySpec.set(sp, m);
    }
  }
  const cSpecs: IrCSpecRef[] = [];
  for (const spec of [...cSpecSet].sort()) {
    const parsed = parseCSpec(spec);
    if (!parsed) continue;
    let merged = mergedBySpec.get(spec);
    if (!merged && parsed.kind === "local") {
      for (const entry of entries) {
        const m = collectCDecls(entry.host).specs.get(spec);
        if (m) {
          merged = m;
          break;
        }
      }
    }
    if (parsed.kind === "local") {
      const pkgs = merged?.extraPkgs ?? parsed.pkgs;
      cSpecs.push({
        spec,
        pkg: parsed.pkg,
        header: parsed.header,
        kind: "local",
        ...(pkgs.length > 0 ? { pkgs } : {}),
        ...(merged?.localDir ? { includeDir: merged.localDir } : {}),
        ...(merged?.localSourcePath ? { sourceFile: merged.localSourcePath } : {}),
      });
    } else {
      cSpecs.push({
        spec,
        pkg: parsed.pkg,
        header: parsed.header,
        kind: "pkg",
        pkgs: [parsed.pkg],
      });
    }
  }

  const rtAudioKernels: IrRtAudioKernel[] = [];
  const seenRtKernelIds = new Set<string>();
  for (const entry of externalCache.values()) {
    for (const rk of entry.strict.rtAudioKernels.values()) {
      const irName = finalIrNameByKey.get(rk.monoKey);
      if (!irName || seenRtKernelIds.has(irName)) continue;
      seenRtKernelIds.add(irName);
      rtAudioKernels.push({
        id: irName,
        irName,
        stateTy: rk.stateTy,
        stateByMut: rk.stateByMut,
      });
    }
  }

  // Collect external-callability metadata so Stage 4B `prove --release` only strips `requires` on completely private IR callees.
  const managedCalledKeys = new Set<string>();
  const managedRefDecls = new Set<ts.FunctionDeclaration>();
  for (const entry of externalCache.values()) {
    for (const target of entry.strict.managedCallTargets.values()) {
      managedCalledKeys.add(target.monoKey);
    }
    for (const refDecl of entry.strict.managedStrictFnRefs) {
      managedRefDecls.add(refDecl);
    }
  }
  const resourceCleanupKeys = new Set<string>();
  for (const body of queue) {
    for (const resInit of body.resourceInitCalls.values()) {
      resourceCleanupKeys.add(formatMonoKey(resInit.cleanupFn));
    }
  }
  const exportedDeclsBySf = new Map<SourceFile, Set<ts.FunctionDeclaration>>();

  // Phase 2: Lower every discovered body using the finalized global IR name table and build fileExports map.
  const fns: IrFn[] = [];
  const fileExports = new Map<string, Map<string, string>>();
  for (const body of queue) {
    const entry = sourceEntryByKey.get(body.key) ?? entries[0]!;
    const irName = finalIrNameByKey.get(body.key) ?? body.irName;
    const bodySf = getSourceFileOf(body.fnDecl);
    let expDecls = bodySf ? exportedDeclsBySf.get(bodySf) : undefined;
    if (bodySf && !expDecls) {
      expDecls = collectExportedTopFnDecls(bodySf);
      exportedDeclsBySf.set(bodySf, expDecls);
    }
    const externallyCallable =
      (body.typeArgs.length === 0 &&
        (expDecls?.has(body.fnDecl) === true || managedRefDecls.has(body.fnDecl))) ||
      managedCalledKeys.has(body.key) ||
      cfnWrapperNameByIrName.has(irName) ||
      seenRtKernelIds.has(irName) ||
      resourceCleanupKeys.has(body.key);
    const fn = new FnLowerer(
      entry.host,
      body,
      finalIrNameByKey,
      cfnWrapperNameByIrName,
      entry.strict.moduleConstTypes,
      entry.strict.moduleConstValues,
      externallyCallable,
    ).lower();
    fns.push(fn);
    if (body.typeArgs.length === 0) {
      let byName = fileExports.get(fn.file);
      if (!byName) {
        byName = new Map<string, string>();
        fileExports.set(fn.file, byName);
      }
      byName.set(fn.sourceName, fn.name);
    }
  }

  return {
    fns,
    fileExports,
    irNameByKey: finalIrNameByKey,
    ...(cSpecs.length > 0 ? { cSpecs } : {}),
    ...(cfnWrappers.length > 0 ? { cfnWrappers } : {}),
    ...(rtAudioKernels.length > 0 ? { rtAudioKernels } : {}),
  };
}

/** Lowers all valid concrete strict/rt functions (and reachable cross-file callees) across a checked program into a 1-TU `IrModule`. */
export function lowerCheckedProgramToIr(
  entries: readonly { readonly host: TsProjectHost; readonly strict: StrictCheckResult }[],
): IrModule {
  return lowerCheckedProgramToIrInner(entries);
}

/** Checks and lowers a multi-file TriadScript program graph into a single 1-TU typed `IrModule`. */
export function lowerProgramToIr(
  graphFiles: readonly string[],
  opts?: CheckOptions,
): {
  readonly diagnostics: Diagnostic[];
  readonly ir?: IrModule;
  readonly strictByFile: ReadonlyMap<string, StrictCheckResult>;
} {
  if (graphFiles.length === 0) {
    return {
      diagnostics: [],
      ir: { fns: [], fileExports: new Map(), irNameByKey: new Map() },
      strictByFile: new Map(),
    };
  }
  const ownSession = opts?.session === undefined;
  const session = opts?.session ?? createTsSession();
  try {
    const absFiles = [...new Set(graphFiles.map((f) => resolve(f)))];
    const checked = checkFilesWithStrict(absFiles, {
      session,
      ...(opts?.tsconfigPath ? { tsconfigPath: opts.tsconfigPath } : {}),
    });
    const diagnostics = dedupeDiagnostics(checked.diagnostics);
    if (diagnostics.some((d) => d.severity === "error")) {
      return { diagnostics, strictByFile: checked.strictByFile };
    }
    const entries = absFiles.map((f) => ({
      host: checked.hostsByFile.get(f)!,
      strict: checked.strictByFile.get(f)!,
    }));
    const extDiagnostics: Diagnostic[] = [];
    const ir = lowerCheckedProgramToIrInner(entries, extDiagnostics);
    if (extDiagnostics.length > 0) {
      const merged = dedupeDiagnostics([...diagnostics, ...extDiagnostics]);
      if (merged.some((d) => d.severity === "error")) {
        return { diagnostics: merged, strictByFile: checked.strictByFile };
      }
      return { diagnostics: merged, ir, strictByFile: checked.strictByFile };
    }
    return { diagnostics, ir, strictByFile: checked.strictByFile };
  } finally {
    if (ownSession) session.close();
  }
}

/** Checks and lowers a TriadScript file to typed IR (convenience API managing TsHostSession). */
export function lowerFileToIr(
  filePath: string,
  opts?: CheckOptions,
): { readonly diagnostics: Diagnostic[]; readonly ir?: IrModule } {
  const { diagnostics, ir } = lowerProgramToIr([filePath], opts);
  return ir ? { diagnostics, ir } : { diagnostics };
}
