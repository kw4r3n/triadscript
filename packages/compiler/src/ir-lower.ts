// Stage 2A-3: Production strict/rt AST + CheckedFnBody -> Typed IR lowerer.
// Assigns unique local slots (shadowing-safe) and inserts type-tagged flat `drop`
// across all control-flow paths: normal scope exit, overwrite, early return,
// loop break/continue, discarded owned temporaries, and trap-unwind cleanup lists.
import { resolve } from "node:path";
import { unwrapParens } from "./ast-utils.ts";
import type { Diagnostic } from "./diagnostics.ts";
import type {
  IrBinOp,
  IrCallArg,
  IrDropStmt,
  IrEnsures,
  IrExpr,
  IrFn,
  IrMathOp,
  IrModule,
  IrPos,
  IrSliceOverlapGroup,
  IrSlot,
  IrSlotId,
  IrStmt,
  IrSwitchCase,
} from "./ir.ts";
import { checkLoadedSourceFileWithStrict, type CheckOptions, type OverlayResult } from "./overlay.ts";
import {
  ALLOWED_MATH_CONSTS,
  ALLOWED_MATH_UNARY,
  ALLOWED_MATH_VARIADIC,
  ALLOWED_NUMBER_CONSTS,
  ALLOWED_NUMBER_PREDS,
  STRICT_ONLY_ARITH_FNS,
  getSourceFileOf,
  getStaticPropName,
  isSimpleLiteralExpr,
  type CheckedFnBody,
  type StrictCheckResult,
} from "./strict-context.ts";
import {
  BOOL_T,
  ERR_T,
  F32_T,
  F64_T,
  NEVER_T,
  NULL_T,
  NUM_TYPE_SET,
  UNDEF_T,
  USIZE_T,
  VOID_T,
  isBigIntNum,
  isFloatNum,
  isOwnedStrictType,
  isSignedIntNum,
  numT,
  sameStrictType,
  unwrapBorrow,
  type NumType,
  type StrictType,
} from "./strict-types.ts";
import {
  SyntaxKind,
  createTsSession,
  type Node,
  type SourceFile,
  type TsProjectHost,
  type ts,
} from "./ts-host.ts";

interface ScopeEntry {
  readonly vars: Map<string, IrSlot>;
  readonly owned: IrSlot[];
}

interface ControlTarget {
  readonly loop: boolean;
  readonly breakScopeStart: number;
  readonly continueScopeStart: number;
  readonly breakLives: Set<IrSlotId>[];
  readonly deadOnLoopEntry: ReadonlySet<IrSlotId>;
}

const I64_MAX = 9223372036854775807n;

/** True iff `e` denotes an in-place projection of an existing slot/borrow (not a fresh owned rvalue temporary). */
function isPlaceExpr(e: IrExpr): boolean {
  switch (e.k) {
    case "var":
    case "borrowSlice":
    case "arenaView":
      return true;
    case "fieldGet":
    case "optionUnwrap":
    case "resultUnwrapOk":
    case "resultUnwrapErr":
    case "taggedFieldGet":
      return isPlaceExpr(e.target);
    default:
      return false;
  }
}

const MATH_CONST_VALUES: Readonly<Record<string, number>> = {
  PI: Math.PI,
  E: Math.E,
};

const NUMBER_CONST_VALUES: Readonly<Record<string, number>> = {
  MAX_SAFE_INTEGER: Number.MAX_SAFE_INTEGER,
  MIN_SAFE_INTEGER: Number.MIN_SAFE_INTEGER,
  EPSILON: Number.EPSILON,
  POSITIVE_INFINITY: Number.POSITIVE_INFINITY,
  NEGATIVE_INFINITY: Number.NEGATIVE_INFINITY,
  NaN: Number.NaN,
  MAX_VALUE: Number.MAX_VALUE,
  MIN_VALUE: Number.MIN_VALUE,
};

function posOf(sf: SourceFile, node: Node): IrPos {
  const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
  return { line: lc.line + 1, col: lc.character + 1 };
}

function parseLitValue(
  raw: string,
  negated: boolean,
  isBigInt: boolean,
): number | bigint {
  const cleaned = raw.replaceAll("_", "");
  if (isBigInt) {
    const body = cleaned.endsWith("n") ? cleaned.slice(0, -1) : cleaned;
    const v = BigInt(body);
    return negated ? -v : v;
  }
  const n = Number(cleaned);
  return negated ? -n : n;
}

function mapBinOp(kind: SyntaxKind): IrBinOp | undefined {
  switch (kind) {
    case SyntaxKind.PlusToken:
    case SyntaxKind.PlusEqualsToken:
      return "+";
    case SyntaxKind.MinusToken:
    case SyntaxKind.MinusEqualsToken:
      return "-";
    case SyntaxKind.AsteriskToken:
    case SyntaxKind.AsteriskEqualsToken:
      return "*";
    case SyntaxKind.SlashToken:
    case SyntaxKind.SlashEqualsToken:
      return "/";
    case SyntaxKind.PercentToken:
    case SyntaxKind.PercentEqualsToken:
      return "%";
    case SyntaxKind.AmpersandToken:
    case SyntaxKind.AmpersandEqualsToken:
      return "&";
    case SyntaxKind.BarToken:
    case SyntaxKind.BarEqualsToken:
      return "|";
    case SyntaxKind.CaretToken:
    case SyntaxKind.CaretEqualsToken:
      return "^";
    case SyntaxKind.LessThanLessThanToken:
    case SyntaxKind.LessThanLessThanEqualsToken:
      return "<<";
    case SyntaxKind.GreaterThanGreaterThanToken:
    case SyntaxKind.GreaterThanGreaterThanEqualsToken:
      return ">>";
    case SyntaxKind.GreaterThanGreaterThanGreaterThanToken:
    case SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken:
      return ">>>";
    case SyntaxKind.LessThanToken:
      return "<";
    case SyntaxKind.LessThanEqualsToken:
      return "<=";
    case SyntaxKind.GreaterThanToken:
      return ">";
    case SyntaxKind.GreaterThanEqualsToken:
      return ">=";
    case SyntaxKind.EqualsEqualsEqualsToken:
      return "===";
    case SyntaxKind.ExclamationEqualsEqualsToken:
      return "!==";
    case SyntaxKind.AmpersandAmpersandToken:
      return "&&";
    case SyntaxKind.BarBarToken:
      return "||";
    default:
      return undefined;
  }
}

function isCheckedBinOp(op: IrBinOp, operandTy: StrictType): boolean {
  if (operandTy.k !== "num") return false;
  if (isFloatNum(operandTy.name)) return false;
  return (
    op === "+" ||
    op === "-" ||
    op === "*" ||
    op === "%" ||
    op === "divTrunc" ||
    op === "rem" ||
    op === "<<" ||
    op === ">>" ||
    op === ">>>"
  );
}

class FnLowerer {
  private readonly host: TsProjectHost;
  private readonly body: CheckedFnBody;
  private readonly finalIrNameByKey: ReadonlyMap<string, string>;
  private readonly sf: SourceFile;
  private nextSlotId = 0;
  private readonly allSlots: IrSlot[] = [];
  private readonly ownedSlots: IrSlot[] = [];
  private readonly scopes: ScopeEntry[] = [];
  private readonly controls: ControlTarget[] = [];
  private readonly ensuresList: IrEnsures[] = [];
  private liveOwned = new Set<IrSlotId>();

  constructor(
    host: TsProjectHost,
    body: CheckedFnBody,
    finalIrNameByKey: ReadonlyMap<string, string>,
  ) {
    this.host = host;
    this.body = body;
    this.finalIrNameByKey = finalIrNameByKey;
    this.sf = getSourceFileOf(body.fnDecl)!;
  }

  private pos(n: Node): IrPos {
    return posOf(this.sf, n);
  }

  private exprTy(n: Node): StrictType {
    return this.body.exprTypes.get(n) ?? this.body.exprTypes.get(unwrapParens(n)) ?? ERR_T;
  }

  private resolveCoreName(node: Node): string | undefined {
    const loc =
      node.kind === SyntaxKind.PropertyAccessExpression
        ? (node as ts.PropertyAccessExpression).name
        : node;
    const sym = this.host.getSymbolAtLocation(loc);
    const resolved = sym ? this.host.resolveAliased(sym) : undefined;
    if (!resolved) return undefined;
    const isCore = resolved.declarations.some((d) => this.host.isTriadCorePath(d.path));
    return isCore ? resolved.name : undefined;
  }

  private isAmbientDefaultLibId(node: Node, expectedName: string): boolean {
    const inner = unwrapParens(node);
    if (inner.kind !== SyntaxKind.Identifier || (inner as ts.Identifier).text !== expectedName) {
      return false;
    }
    const sym = this.host.getSymbolAtLocation(inner);
    return sym !== undefined && this.host.hasDefaultLibraryDeclaration(sym);
  }

  private pushScope(): ScopeEntry {
    const frame: ScopeEntry = { vars: new Map(), owned: [] };
    this.scopes.push(frame);
    return frame;
  }

  private popScope(): ScopeEntry {
    return this.scopes.pop()!;
  }

  private allocSlot(name: string, ty: StrictType, isParam: boolean, trackInScope = true): IrSlot {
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

  private lookupSlot(name: string): IrSlot | undefined {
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
        if (this.liveOwned.has(s.id)) {
          drops.push({ k: "drop", slot: s.id, ty: s.ty });
        }
      }
    }
    return drops;
  }

  private emitScopeExitDrops(scope: ScopeEntry, out: IrStmt[]): void {
    for (let j = scope.owned.length - 1; j >= 0; j--) {
      const s = scope.owned[j]!;
      if (this.liveOwned.has(s.id)) {
        out.push({ k: "drop", slot: s.id, ty: s.ty });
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

  /** Owned slots declared in enclosing scopes that are dead on entry to a loop (could become live on iter 2+). */
  private collectDeadOuterOwned(): Set<IrSlotId> {
    const dead = new Set<IrSlotId>();
    for (const sc of this.scopes) {
      for (const s of sc.owned) {
        if (!this.liveOwned.has(s.id)) dead.add(s.id);
      }
    }
    return dead;
  }

  private isDeadOnEnclosingLoopEntry(slotId: IrSlotId): boolean {
    for (const c of this.controls) {
      if (c.loop && c.deadOnLoopEntry.has(slotId)) return true;
    }
    return false;
  }

  private coerceExpr(expr: IrExpr, targetTy: StrictType | undefined): IrExpr {
    if (!targetTy || targetTy.k === "error" || expr.ty.k === "error") return expr;
    if (sameStrictType(expr.ty, targetTy)) return expr;

    if (targetTy.k === "option") {
      if (expr.ty.k === "null" || expr.ty.k === "undefined") {
        return { k: "optionNone", ty: targetTy };
      }
      if (expr.ty.k !== "option" && expr.ty.k !== "never") {
        const inner = this.coerceExpr(expr, targetTy.inner);
        return { k: "optionSome", ty: targetTy, value: inner };
      }
    }

    if (targetTy.k === "result") {
      if (expr.k === "resultOk") {
        return { k: "resultOk", ty: targetTy, value: this.coerceExpr(expr.value, targetTy.ok) };
      }
      if (expr.k === "resultErr") {
        return { k: "resultErr", ty: targetTy, error: this.coerceExpr(expr.error, targetTy.err) };
      }
    }

    if (targetTy.k === "taggedUnion" && expr.k === "recordLit") {
      return { ...expr, ty: targetTy };
    }

    return expr;
  }

  /** Evaluates a receiver expression; if it produces a temporary owned value, binds it to a temp slot and schedules a drop. */
  private lowerReceiver(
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

  private flushDeferredDrops(deferredDrops: IrDropStmt[], out: IrStmt[]): void {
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
      this.emitScopeExitDrops(paramScope, bodyStmts);
    }
    this.popScope();

    return {
      name: this.finalIrNameByKey.get(this.body.key) ?? this.body.irName,
      sourceName: this.body.fnName,
      layer: this.body.layer,
      params,
      ret: this.body.ret,
      slots: this.allSlots,
      ownedSlots: this.ownedSlots,
      ensures: this.ensuresList,
      body: bodyStmts,
    };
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
        });
        return { terminated: thenRes.terminated && (elseRes?.terminated ?? false) };
      }

      case SyntaxKind.WhileStatement: {
        const ws = s as ts.WhileStatement;
        const condPre: IrStmt[] = [];
        const condDeferred: IrDropStmt[] = [];
        const cond = this.flushDeferredPreserving(
          this.lowerExpr(ws.expression, false, BOOL_T, condPre, condDeferred),
          condDeferred,
          condPre,
        );

        const bodyScopeStart = this.scopes.length;
        const ctrl: ControlTarget = {
          loop: true,
          breakScopeStart: bodyScopeStart,
          continueScopeStart: bodyScopeStart,
          breakLives: [],
          deadOnLoopEntry: this.collectDeadOuterOwned(),
        };
        this.controls.push(ctrl);
        const preLive = new Set(this.liveOwned);
        const bodyRes = this.lowerStmtAsBlock(ws.statement);
        this.controls.pop();
        // Loop might execute 0 times or exit via break: union preLive + breakLives + post-body live.
        for (const id of preLive) this.liveOwned.add(id);
        for (const bl of ctrl.breakLives) for (const id of bl) this.liveOwned.add(id);

        if (condPre.length === 0) {
          out.push({ k: "while", cond, body: bodyRes.stmts });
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
          out.push({ k: "while", cond: { k: "lit", ty: BOOL_T, value: true }, body });
        }
        return { terminated: false };
      }

      case SyntaxKind.DoStatement: {
        const ds = s as ts.DoStatement;
        const bodyScopeStart = this.scopes.length;
        const ctrl: ControlTarget = {
          loop: true,
          breakScopeStart: bodyScopeStart,
          continueScopeStart: bodyScopeStart,
          breakLives: [],
          deadOnLoopEntry: this.collectDeadOuterOwned(),
        };
        this.controls.push(ctrl);
        const bodyRes = this.lowerStmtAsBlock(ds.statement);
        this.controls.pop();
        for (const bl of ctrl.breakLives) for (const id of bl) this.liveOwned.add(id);
        const condPre: IrStmt[] = [];
        const condDeferred: IrDropStmt[] = [];
        const cond = this.flushDeferredPreserving(
          this.lowerExpr(ds.expression, false, BOOL_T, condPre, condDeferred),
          condDeferred,
          condPre,
        );
        if (condPre.length > 0) {
          // Use a `__first` guard inside `while (true)` so `continue` in `body` still executes `condPre` before testing `cond`.
          const firstSlot = this.allocSlot("__first", BOOL_T, false, false);
          out.push({
            k: "let",
            slot: firstSlot.id,
            ty: BOOL_T,
            init: { k: "lit", ty: BOOL_T, value: true },
          });
          const firstVar: IrExpr = { k: "var", ty: BOOL_T, slot: firstSlot.id };
          const guardBody: IrStmt[] = [
            ...condPre,
            {
              k: "if",
              cond: {
                k: "un",
                ty: BOOL_T,
                op: "!",
                expr: cond,
                checked: false,
                pos: this.pos(ds.expression),
              },
              then: [{ k: "break", drops: [] }],
            },
          ];
          out.push({
            k: "while",
            cond: { k: "lit", ty: BOOL_T, value: true },
            body: [
              {
                k: "if",
                cond: {
                  k: "un",
                  ty: BOOL_T,
                  op: "!",
                  expr: firstVar,
                  checked: false,
                  pos: this.pos(ds),
                },
                then: guardBody,
              },
              {
                k: "assign",
                slot: firstSlot.id,
                ty: BOOL_T,
                value: { k: "lit", ty: BOOL_T, value: false },
              },
              ...bodyRes.stmts,
            ],
          });
        } else {
          out.push({ k: "doWhile", body: bodyRes.stmts, cond });
        }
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

        const condPre: IrStmt[] = [];
        const condDeferred: IrDropStmt[] = [];
        const cond = fs.condition
          ? this.flushDeferredPreserving(
              this.lowerExpr(fs.condition, false, BOOL_T, condPre, condDeferred),
              condDeferred,
              condPre,
            )
          : undefined;

        const bodyScopeStart = this.scopes.length;
        const ctrl: ControlTarget = {
          loop: true,
          // Header scope drops run right after the `for` statement, so `break` only drops inner body scopes.
          breakScopeStart: bodyScopeStart,
          continueScopeStart: bodyScopeStart,
          breakLives: [],
          deadOnLoopEntry: this.collectDeadOuterOwned(),
        };
        this.controls.push(ctrl);
        const preLive = new Set(this.liveOwned);
        const bodyRes = this.lowerStmtAsBlock(fs.statement);
        this.controls.pop();

        const stepStmts: IrStmt[] = [];
        if (fs.incrementor) {
          this.lowerExprStmt(fs.incrementor, stepStmts, false);
        }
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

        const switchScopeStart = this.scopes.length;
        const ctrl: ControlTarget = {
          loop: false,
          breakScopeStart: switchScopeStart,
          continueScopeStart: switchScopeStart,
          breakLives: [],
          deadOnLoopEntry: new Set(),
        };
        this.controls.push(ctrl);
        const preLive = new Set(this.liveOwned);
        const mergedLive = new Set<IrSlotId>();
        let fallLive: Set<IrSlotId> | null = null;
        const cases: IrSwitchCase[] = [];
        let defaultBody: IrStmt[] | undefined;
        let pendingValues: IrExpr[] = [];
        let lastClauseFellThrough = false;
        let hasDefault = false;
        const clauses = sw.caseBlock.clauses;

        for (let ci = 0; ci < clauses.length; ci++) {
          const clause = clauses[ci]!;
          if (clause.kind === SyntaxKind.CaseClause) {
            const cc = clause as ts.CaseClause;
            const cDeferred: IrDropStmt[] = [];
            const val = this.flushDeferredPreserving(
              this.lowerExpr(cc.expression, false, disc.ty, out, cDeferred),
              cDeferred,
              out,
            );
            pendingValues.push(val);
            if (cc.statements.length === 0) continue; // grouped case labels
            this.liveOwned = new Set(preLive);
            if (fallLive) for (const id of fallLive) this.liveOwned.add(id);
            const blk = this.lowerBlock(cc.statements);
            fallLive = blk.terminated ? null : new Set(this.liveOwned);
            lastClauseFellThrough = !blk.terminated;
            cases.push({
              values: pendingValues,
              body: blk.stmts,
              fallthrough: !blk.terminated,
            });
            pendingValues = [];
          } else {
            hasDefault = true;
            this.liveOwned = new Set(preLive);
            if (fallLive) for (const id of fallLive) this.liveOwned.add(id);
            const blk = this.lowerBlock(clause.statements);
            fallLive = blk.terminated ? null : new Set(this.liveOwned);
            lastClauseFellThrough = !blk.terminated;
            if (pendingValues.length > 0) {
              cases.push({
                values: pendingValues,
                body: [],
                fallthrough: true,
              });
              pendingValues = [];
            }
            const isTrailing = ci === clauses.length - 1;
            if (isTrailing) {
              defaultBody = blk.stmts;
            } else {
              // Preserve source order and fallthrough semantics when `default:` precedes other cases.
              cases.push({
                values: [],
                body: blk.stmts,
                fallthrough: !blk.terminated,
                isDefault: true,
              });
            }
          }
        }
        if (pendingValues.length > 0) {
          cases.push({ values: pendingValues, body: [], fallthrough: false });
          lastClauseFellThrough = true;
          fallLive = new Set(preLive);
        }
        this.controls.pop();
        if (fallLive) for (const id of fallLive) mergedLive.add(id);
        for (const bl of ctrl.breakLives) for (const id of bl) mergedLive.add(id);
        if (!hasDefault) {
          for (const id of preLive) mergedLive.add(id);
        }
        this.liveOwned = mergedLive;

        out.push({
          k: "switch",
          disc,
          cases,
          ...(defaultBody !== undefined ? { default: defaultBody } : {}),
        });
        const switchTerminates =
          hasDefault && !lastClauseFellThrough && ctrl.breakLives.length === 0;
        return { terminated: switchTerminates };
      }

      case SyntaxKind.BreakStatement: {
        const target = this.findControlTarget(false);
        const drops = target ? this.collectLiveDrops(target.breakScopeStart) : [];
        if (target) {
          // Record live slots that survive past the target construct (excluding dropped inner slots).
          const droppedIds = new Set(
            drops.filter((d): d is Extract<IrDropStmt, { k: "drop" }> => d.k === "drop").map((d) => d.slot),
          );
          const surviving = new Set<IrSlotId>();
          for (const id of this.liveOwned) {
            if (!droppedIds.has(id)) surviving.add(id);
          }
          target.breakLives.push(surviving);
        }
        out.push({ k: "break", drops });
        return { terminated: true };
      }

      case SyntaxKind.ContinueStatement: {
        const target = this.findControlTarget(true);
        const drops = target ? this.collectLiveDrops(target.continueScopeStart) : [];
        out.push({ k: "continue", drops });
        return { terminated: true };
      }

      case SyntaxKind.ReturnStatement: {
        const rs = s as ts.ReturnStatement;
        let value: IrExpr | undefined;
        const deferred: IrDropStmt[] = [];
        if (rs.expression) {
          const raw = this.lowerExpr(rs.expression, true, this.body.ret, out, deferred);
          value = this.coerceExpr(raw, this.body.ret);
        }
        // Reverse deferred temporary drops come first, then enclosing scope live owned drops.
        const drops: IrDropStmt[] = [...deferred.reverse(), ...this.collectLiveDrops(0)];
        out.push({ k: "return", ...(value ? { value } : {}), drops });
        return { terminated: true };
      }

      default:
        return { terminated: false };
    }
  }

  private lowerVarDeclList(vdl: ts.VariableDeclarationList, out: IrStmt[]): void {
    for (const decl of vdl.declarations) {
      if (decl.name.kind !== SyntaxKind.Identifier) continue;
      const name = (decl.name as ts.Identifier).text;
      const ty = this.body.varTypes.get(decl) ?? ERR_T;
      let init: IrExpr | undefined;
      const deferred: IrDropStmt[] = [];
      if (decl.initializer) {
        const raw = this.lowerExpr(decl.initializer, true, ty, out, deferred);
        init = this.coerceExpr(raw, ty);
      }
      const slot = this.declareLocal(name, ty, false);
      out.push({ k: "let", slot: slot.id, ty, ...(init ? { init } : {}) });
      this.flushDeferredDrops(deferred, out);
    }
  }

  private lowerEnsures(call: ts.CallExpression): void {
    const pred = call.arguments[0];
    if (!pred) return;
    const inner = unwrapParens(pred);
    const savedLive = new Set(this.liveOwned);
    const scope = this.pushScope();
    const out: IrStmt[] = [];
    let resultSlot: IrSlot;

    if (inner.kind === SyntaxKind.ArrowFunction) {
      const af = inner as ts.ArrowFunction;
      const p0 = af.parameters[0];
      const pName = p0 && p0.name.kind === SyntaxKind.Identifier ? (p0.name as ts.Identifier).text : "__ret";
      resultSlot = this.declareLocal(pName, this.body.ret, false);
      // Do not drop resultSlot inside ensures (owned by caller return value).
      this.liveOwned.delete(resultSlot.id);
      if (af.body.kind === SyntaxKind.Block) {
        this.lowerStmtList((af.body as ts.Block).statements, out, false);
      } else {
        const deferred: IrDropStmt[] = [];
        const cond = this.lowerExpr(af.body, false, BOOL_T, out, deferred);
        out.push({ k: "return", value: cond, drops: [...deferred.reverse()] });
      }
    } else if (inner.kind === SyntaxKind.FunctionExpression) {
      const fe = inner as ts.FunctionExpression;
      const p0 = fe.parameters[0];
      const pName = p0 && p0.name.kind === SyntaxKind.Identifier ? (p0.name as ts.Identifier).text : "__ret";
      resultSlot = this.declareLocal(pName, this.body.ret, false);
      this.liveOwned.delete(resultSlot.id);
      this.lowerStmtList(fe.body.statements, out, false);
    } else {
      resultSlot = this.declareLocal("__ret", this.body.ret, false);
      this.liveOwned.delete(resultSlot.id);
    }

    // Remove ensures' resultSlot from ownedSlots if body.ret is owned (it borrows the return value).
    if (isOwnedStrictType(this.body.ret)) {
      const idx = this.ownedSlots.indexOf(resultSlot);
      if (idx >= 0) this.ownedSlots.splice(idx, 1);
      const sIdx = scope.owned.indexOf(resultSlot);
      if (sIdx >= 0) scope.owned.splice(sIdx, 1);
    }

    this.popScope();
    this.liveOwned = savedLive;
    this.ensuresList.push({
      resultSlot: resultSlot.id,
      body: out,
      pos: this.pos(call),
    });
  }

  private lowerExprStmt(
    expr: Node,
    out: IrStmt[],
    isFnTop: boolean,
  ): { readonly terminated: boolean } {
    const inner = unwrapParens(expr);

    // `void x;` -> evaluate if side-effecting, drop if owned temporary; plain variable read is a no-op!
    if (inner.kind === SyntaxKind.VoidExpression) {
      const op = unwrapParens((inner as ts.VoidExpression).expression);
      if (op.kind === SyntaxKind.Identifier) return { terminated: false };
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
      if (coreName === "requires" || coreName === "invariant") {
        const deferred: IrDropStmt[] = [];
        const cond = call.arguments[0]
          ? this.lowerExpr(call.arguments[0], false, BOOL_T, out, deferred)
          : ({ k: "lit", ty: BOOL_T, value: true } as const);
        out.push({ k: coreName, cond, pos: this.pos(call) });
        this.flushDeferredDrops(deferred, out);
        return { terminated: false };
      }
      if (coreName === "ensures" && isFnTop) {
        this.lowerEnsures(call);
        return { terminated: false };
      }
      if (coreName === "panic") {
        const msgArg = call.arguments[0];
        const msgInner = msgArg ? unwrapParens(msgArg) : undefined;
        const message =
          msgInner &&
          (msgInner.kind === SyntaxKind.StringLiteral ||
            msgInner.kind === SyntaxKind.NoSubstitutionTemplateLiteral)
            ? (msgInner as ts.StringLiteral).text
            : "panic";
        out.push({ k: "panic", message, pos: this.pos(call) });
        return { terminated: true };
      }

      if (callee.kind === SyntaxKind.PropertyAccessExpression) {
        const pa = callee as ts.PropertyAccessExpression;
        const recvNode = unwrapParens(pa.expression);
        const recvTy = unwrapBorrow(this.exprTy(recvNode));
        const method = pa.name.text;
        const deferred: IrDropStmt[] = [];

        if (recvTy.k === "vec" && method === "push") {
          const target = this.lowerReceiver(recvNode, out, deferred);
          const value = this.coerceExpr(
            this.lowerExpr(call.arguments[0]!, false, recvTy.elem, out, deferred),
            recvTy.elem,
          );
          out.push({ k: "vecPush", target, value, pos: this.pos(call) });
          this.flushDeferredDrops(deferred, out);
          return { terminated: false };
        }
        if (recvTy.k === "vec" && method === "clear") {
          const target = this.lowerReceiver(recvNode, out, deferred);
          out.push({ k: "vecClear", target });
          this.flushDeferredDrops(deferred, out);
          return { terminated: false };
        }
        if ((recvTy.k === "vec" || recvTy.k === "slice") && method === "set") {
          const target = this.lowerReceiver(recvNode, out, deferred);
          const index = this.lowerExpr(call.arguments[0]!, false, USIZE_T, out, deferred);
          const value = this.coerceExpr(
            this.lowerExpr(call.arguments[1]!, false, recvTy.elem, out, deferred),
            recvTy.elem,
          );
          out.push({
            k: "sliceSet",
            target,
            index,
            value,
            isVec: recvTy.k === "vec",
            checked: true,
            pos: this.pos(call),
          });
          this.flushDeferredDrops(deferred, out);
          return { terminated: false };
        }
        if ((recvTy.k === "vec" || recvTy.k === "slice") && method === "fill") {
          const target = this.lowerReceiver(recvNode, out, deferred);
          const value = this.coerceExpr(
            this.lowerExpr(call.arguments[0]!, false, recvTy.elem, out, deferred),
            recvTy.elem,
          );
          out.push({ k: "sliceFill", target, value, isVec: recvTy.k === "vec" });
          this.flushDeferredDrops(deferred, out);
          return { terminated: false };
        }
        if (recvTy.k === "pool" && method === "set") {
          const target = this.lowerReceiver(recvNode, out, deferred);
          const handle = this.lowerExpr(call.arguments[0]!, false, undefined, out, deferred);
          const value = this.coerceExpr(
            this.lowerExpr(call.arguments[1]!, false, recvTy.elem, out, deferred),
            recvTy.elem,
          );
          out.push({ k: "poolSet", target, handle, value, pos: this.pos(call) });
          this.flushDeferredDrops(deferred, out);
          return { terminated: false };
        }
        if (recvTy.k === "arena" && method === "reset") {
          const target = this.lowerReceiver(recvNode, out, deferred);
          out.push({ k: "arenaReset", target });
          this.flushDeferredDrops(deferred, out);
          return { terminated: false };
        }
      }
    }

    // Statement-level assignments & ++/--
    if (inner.kind === SyntaxKind.BinaryExpression) {
      const bin = inner as ts.BinaryExpression;
      const op = bin.operatorToken.kind;
      if (op >= SyntaxKind.FirstAssignment && op <= SyntaxKind.LastAssignment) {
        const deferred: IrDropStmt[] = [];
        this.lowerAssignment(bin, false, out, deferred);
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
        this.lowerIncDec(un.operand, un.operator === SyntaxKind.PlusPlusToken ? "+" : "-", false, false, un, out, deferred);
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
      out.push({ k: "expr", expr: e });
    }
    this.flushDeferredDrops(deferred, out);
    return { terminated: e.ty.k === "never" };
  }

  private lowerIncDec(
    operand: Node,
    op: "+" | "-",
    isPostfix: boolean,
    needValue: boolean,
    node: Node,
    out: IrStmt[],
    deferred: IrDropStmt[],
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
        value: { k: "bin", ty: slot.ty, op, left: cur, right: one, checked, pos: this.pos(node) },
      });
      return oldSlot ? { k: "var", ty: oldSlot.ty, slot: oldSlot.id } : cur;
    }

    const pa = target as ts.PropertyAccessExpression;
    const base = this.lowerReceiver(pa.expression, out, deferred);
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
      value: { k: "bin", ty, op, left: cur, right: one, checked, pos: this.pos(node) },
    });
    return oldSlot ? { k: "var", ty: oldSlot.ty, slot: oldSlot.id } : cur;
  }

  private lowerAssignment(
    bin: ts.BinaryExpression,
    moveResult: boolean,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr {
    const op = bin.operatorToken.kind;
    const lhs = unwrapParens(bin.left);

    // Nullish coalescing assignment `x ??= rhs`
    if (op === SyntaxKind.QuestionQuestionEqualsToken) {
      if (lhs.kind === SyntaxKind.Identifier) {
        const slot = this.lookupSlot((lhs as ts.Identifier).text)!;
        const innerTy = slot.ty.k === "option" ? slot.ty.inner : slot.ty;
        const preLive = new Set(this.liveOwned);
        const rhsBody: IrStmt[] = [];
        const rhsDeferred: IrDropStmt[] = [];
        const rhsVal = this.coerceExpr(
          this.lowerExpr(bin.right, true, innerTy, rhsBody, rhsDeferred),
          slot.ty,
        );
        rhsBody.push({ k: "assign", slot: slot.id, ty: slot.ty, value: rhsVal });
        this.flushDeferredDrops(rhsDeferred, rhsBody);
        // RHS runs conditionally: union preLive so any owned var moved in RHS is still dropped idempotently if skipped.
        for (const id of preLive) this.liveOwned.add(id);
        if (isOwnedStrictType(slot.ty)) this.liveOwned.add(slot.id);
        out.push({
          k: "if",
          cond: {
            k: "un",
            ty: BOOL_T,
            op: "!",
            expr: { k: "optionIsSome", ty: BOOL_T, target: { k: "var", ty: slot.ty, slot: slot.id } },
            checked: false,
            pos: this.pos(bin),
          },
          then: rhsBody,
        });
        if (moveResult && isOwnedStrictType(slot.ty)) {
          this.liveOwned.delete(slot.id);
          return { k: "move", ty: slot.ty, slot: slot.id };
        }
        return { k: "var", ty: slot.ty, slot: slot.id };
      }
      const pa = lhs as ts.PropertyAccessExpression;
      const base = this.lowerReceiver(pa.expression, out, deferred);
      const field = pa.name.text;
      const fTy = this.exprTy(pa);
      const innerTy = fTy.k === "option" ? fTy.inner : fTy;
      const preLive = new Set(this.liveOwned);
      const rhsBody: IrStmt[] = [];
      const rhsDeferred: IrDropStmt[] = [];
      const rhsVal = this.coerceExpr(
        this.lowerExpr(bin.right, true, innerTy, rhsBody, rhsDeferred),
        fTy,
      );
      rhsBody.push({ k: "fieldAssign", target: base, field, ty: fTy, value: rhsVal });
      this.flushDeferredDrops(rhsDeferred, rhsBody);
      for (const id of preLive) this.liveOwned.add(id);
      out.push({
        k: "if",
        cond: {
          k: "un",
          ty: BOOL_T,
          op: "!",
          expr: { k: "optionIsSome", ty: BOOL_T, target: { k: "fieldGet", ty: fTy, target: base, field } },
          checked: false,
          pos: this.pos(bin),
        },
        then: rhsBody,
      });
      return { k: "fieldGet", ty: fTy, target: base, field };
    }

    // Logical assignments `x &&= rhs`, `x ||= rhs`
    if (op === SyntaxKind.AmpersandAmpersandEqualsToken || op === SyntaxKind.BarBarEqualsToken) {
      const isAnd = op === SyntaxKind.AmpersandAmpersandEqualsToken;
      if (lhs.kind === SyntaxKind.Identifier) {
        const slot = this.lookupSlot((lhs as ts.Identifier).text)!;
        const preLive = new Set(this.liveOwned);
        const rhsBody: IrStmt[] = [];
        const rhsDeferred: IrDropStmt[] = [];
        const rhsVal = this.lowerExpr(bin.right, false, BOOL_T, rhsBody, rhsDeferred);
        rhsBody.push({ k: "assign", slot: slot.id, ty: BOOL_T, value: rhsVal });
        this.flushDeferredDrops(rhsDeferred, rhsBody);
        for (const id of preLive) this.liveOwned.add(id);
        const cur: IrExpr = { k: "var", ty: BOOL_T, slot: slot.id };
        out.push({
          k: "if",
          cond: isAnd ? cur : { k: "un", ty: BOOL_T, op: "!", expr: cur, checked: false, pos: this.pos(bin) },
          then: rhsBody,
        });
        return cur;
      }
      const pa = lhs as ts.PropertyAccessExpression;
      const base = this.lowerReceiver(pa.expression, out, deferred);
      const field = pa.name.text;
      const preLive = new Set(this.liveOwned);
      const rhsBody: IrStmt[] = [];
      const rhsDeferred: IrDropStmt[] = [];
      const rhsVal = this.lowerExpr(bin.right, false, BOOL_T, rhsBody, rhsDeferred);
      rhsBody.push({ k: "fieldAssign", target: base, field, ty: BOOL_T, value: rhsVal });
      this.flushDeferredDrops(rhsDeferred, rhsBody);
      for (const id of preLive) this.liveOwned.add(id);
      const cur: IrExpr = { k: "fieldGet", ty: BOOL_T, target: base, field };
      out.push({
        k: "if",
        cond: isAnd ? cur : { k: "un", ty: BOOL_T, op: "!", expr: cur, checked: false, pos: this.pos(bin) },
        then: rhsBody,
      });
      return cur;
    }

    // Simple assignment `=` (with trap-safe overwrite drop for owned locals and OwnedStruct fields!)
    if (op === SyntaxKind.EqualsToken) {
      if (lhs.kind === SyntaxKind.Identifier) {
        const slot = this.lookupSlot((lhs as ts.Identifier).text)!;
        const rhs = this.coerceExpr(this.lowerExpr(bin.right, true, slot.ty, out, deferred), slot.ty);
        if (
          isOwnedStrictType(slot.ty) &&
          (this.liveOwned.has(slot.id) || this.isDeadOnEnclosingLoopEntry(slot.id))
        ) {
          // Trap-safe overwrite: evaluate RHS into temp slot first, drop old slot, then move temp -> slot.
          const tmp = this.allocSlot("__ow", slot.ty, false, false);
          out.push({ k: "let", slot: tmp.id, ty: slot.ty, init: rhs });
          out.push({ k: "drop", slot: slot.id, ty: slot.ty });
          out.push({
            k: "assign",
            slot: slot.id,
            ty: slot.ty,
            value: { k: "move", ty: slot.ty, slot: tmp.id },
          });
          this.liveOwned.delete(tmp.id);
          this.liveOwned.add(slot.id);
        } else {
          out.push({ k: "assign", slot: slot.id, ty: slot.ty, value: rhs });
          if (isOwnedStrictType(slot.ty)) this.liveOwned.add(slot.id);
        }
        if (moveResult && isOwnedStrictType(slot.ty)) {
          this.liveOwned.delete(slot.id);
          return { k: "move", ty: slot.ty, slot: slot.id };
        }
        return { k: "var", ty: slot.ty, slot: slot.id };
      }

      const pa = lhs as ts.PropertyAccessExpression;
      const base = this.lowerReceiver(pa.expression, out, deferred);
      const field = pa.name.text;
      const fTy = this.exprTy(pa);
      const rhs = this.coerceExpr(this.lowerExpr(bin.right, true, fTy, out, deferred), fTy);
      if (isOwnedStrictType(fTy)) {
        const tmp = this.allocSlot("__owf", fTy, false, false);
        out.push({ k: "let", slot: tmp.id, ty: fTy, init: rhs });
        out.push({ k: "dropField", target: base, field, ty: fTy });
        out.push({
          k: "fieldAssign",
          target: base,
          field,
          ty: fTy,
          value: { k: "move", ty: fTy, slot: tmp.id },
        });
        this.liveOwned.delete(tmp.id);
      } else {
        out.push({ k: "fieldAssign", target: base, field, ty: fTy, value: rhs });
      }
      return { k: "fieldGet", ty: fTy, target: base, field };
    }

    // Compound numeric/bitwise assignment (+=, -=, *=, /=, %=, &=, |=, ^=, <<=, >>=, >>>=)
    const irOp = mapBinOp(op)!;
    if (lhs.kind === SyntaxKind.Identifier) {
      const slot = this.lookupSlot((lhs as ts.Identifier).text)!;
      const rhs = this.lowerExpr(bin.right, false, slot.ty, out, deferred);
      const cur: IrExpr = { k: "var", ty: slot.ty, slot: slot.id };
      out.push({
        k: "assign",
        slot: slot.id,
        ty: slot.ty,
        value: {
          k: "bin",
          ty: slot.ty,
          op: irOp,
          left: cur,
          right: rhs,
          checked: isCheckedBinOp(irOp, slot.ty),
          pos: this.pos(bin),
        },
      });
      return cur;
    }

    const pa = lhs as ts.PropertyAccessExpression;
    const base = this.lowerReceiver(pa.expression, out, deferred);
    const field = pa.name.text;
    const fTy = this.exprTy(pa);
    const rhs = this.lowerExpr(bin.right, false, fTy, out, deferred);
    const cur: IrExpr = { k: "fieldGet", ty: fTy, target: base, field };
    out.push({
      k: "fieldAssign",
      target: base,
      field,
      ty: fTy,
      value: {
        k: "bin",
        ty: fTy,
        op: irOp,
        left: cur,
        right: rhs,
        checked: isCheckedBinOp(irOp, fTy),
        pos: this.pos(bin),
      },
    });
    return cur;
  }

  private lowerModuleConst(id: ts.Identifier, ty: StrictType): IrExpr {
    const sym = this.host.getSymbolAtLocation(id);
    const resolved = sym ? this.host.resolveAliased(sym) : undefined;
    const vd = resolved?.declarations
      .map((d) => d.resolve())
      .find((d): d is ts.VariableDeclaration => d?.kind === SyntaxKind.VariableDeclaration);
    if (vd?.initializer) {
      const init = unwrapParens(vd.initializer);
      const lit = isSimpleLiteralExpr(init);
      if (lit) {
        return { k: "lit", ty, value: parseLitValue(lit.raw, lit.negated, lit.isBigInt) };
      }
      if (init.kind === SyntaxKind.TrueKeyword) return { k: "lit", ty: BOOL_T, value: true };
      if (init.kind === SyntaxKind.FalseKeyword) return { k: "lit", ty: BOOL_T, value: false };
      if (init.kind === SyntaxKind.StringLiteral || init.kind === SyntaxKind.NoSubstitutionTemplateLiteral) {
        return { k: "lit", ty, value: (init as ts.StringLiteral).text };
      }
      if (init.kind === SyntaxKind.CallExpression) {
        const ce = init as ts.CallExpression;
        const argLit = ce.arguments[0] ? isSimpleLiteralExpr(ce.arguments[0]) : undefined;
        if (argLit) {
          const rawVal = parseLitValue(argLit.raw, argLit.negated, argLit.isBigInt);
          const coerced =
            ty.k === "num" && isBigIntNum(ty.name)
              ? typeof rawVal === "bigint"
                ? rawVal
                : BigInt(Math.trunc(rawVal))
              : Number(rawVal);
          return { k: "lit", ty, value: coerced };
        }
      }
    }
    return { k: "lit", ty, value: ty.k === "num" && isBigIntNum(ty.name) ? 0n : 0 };
  }

  private lowerExpr(
    node: Node,
    move: boolean,
    want: StrictType | undefined,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr {
    const inner = unwrapParens(node);
    const ty = this.exprTy(inner);

    // Numeric & BigInt literals (including signed literals `-128`, `-9223372036854775808n`)
    const simpleLit = isSimpleLiteralExpr(inner);
    if (simpleLit) {
      const value = parseLitValue(simpleLit.raw, simpleLit.negated, simpleLit.isBigInt);
      const litTy =
        ty.k === "num"
          ? ty
          : want?.k === "num"
            ? want
            : want?.k === "option" && want.inner.k === "num"
              ? want.inner
              : simpleLit.isBigInt
                ? typeof value === "bigint" && value > I64_MAX
                  ? numT("u64")
                  : numT("i64")
                : F64_T;
      return { k: "lit", ty: litTy, value };
    }

    switch (inner.kind) {
      case SyntaxKind.TrueKeyword:
        return { k: "lit", ty: BOOL_T, value: true };
      case SyntaxKind.FalseKeyword:
        return { k: "lit", ty: BOOL_T, value: false };
      case SyntaxKind.NullKeyword:
        return { k: "lit", ty: NULL_T, value: null };
      case SyntaxKind.StringLiteral:
      case SyntaxKind.NoSubstitutionTemplateLiteral:
        return { k: "lit", ty, value: (inner as ts.StringLiteral).text };

      case SyntaxKind.Identifier: {
        const id = inner as ts.Identifier;
        if (id.text === "undefined") return { k: "lit", ty: UNDEF_T, value: undefined };
        const slot = this.lookupSlot(id.text);
        if (!slot) return this.lowerModuleConst(id, ty);

        // Check if variable was narrowed from `option(T)` to `T`!
        const baseTy = unwrapBorrow(slot.ty);
        if (
          baseTy.k === "option" &&
          ty.k !== "option" &&
          ty.k !== "null" &&
          ty.k !== "undefined" &&
          ty.k !== "error"
        ) {
          const shouldMove = move && isOwnedStrictType(slot.ty);
          if (shouldMove) this.liveOwned.delete(slot.id);
          return {
            k: "optionUnwrap",
            ty,
            target: shouldMove
              ? { k: "move", ty: slot.ty, slot: slot.id }
              : { k: "var", ty: slot.ty, slot: slot.id },
          };
        }

        if (move && isOwnedStrictType(slot.ty)) {
          this.liveOwned.delete(slot.id);
          return { k: "move", ty: slot.ty, slot: slot.id };
        }
        return { k: "var", ty: slot.ty, slot: slot.id };
      }

      case SyntaxKind.PrefixUnaryExpression: {
        const un = inner as ts.PrefixUnaryExpression;
        if (un.operator === SyntaxKind.PlusPlusToken || un.operator === SyntaxKind.MinusMinusToken) {
          return this.lowerIncDec(
            un.operand,
            un.operator === SyntaxKind.PlusPlusToken ? "+" : "-",
            false,
            true,
            un,
            out,
            deferred,
          );
        }
        const op =
          un.operator === SyntaxKind.MinusToken
            ? "-"
            : un.operator === SyntaxKind.PlusToken
              ? "+"
              : un.operator === SyntaxKind.ExclamationToken
                ? "!"
                : "~";
        const operand = this.lowerExpr(un.operand, false, op === "!" ? BOOL_T : ty, out, deferred);
        const checked = op === "-" && ty.k === "num" && isSignedIntNum(ty.name);
        return { k: "un", ty, op, expr: operand, checked, pos: this.pos(un) };
      }

      case SyntaxKind.PostfixUnaryExpression: {
        const un = inner as ts.PostfixUnaryExpression;
        return this.lowerIncDec(
          un.operand,
          un.operator === SyntaxKind.PlusPlusToken ? "+" : "-",
          true,
          true,
          un,
          out,
          deferred,
        );
      }

      case SyntaxKind.BinaryExpression:
        return this.lowerBinaryExpr(inner as ts.BinaryExpression, move, want, out, deferred);

      case SyntaxKind.ConditionalExpression: {
        const ce = inner as ts.ConditionalExpression;
        const cond = this.lowerExpr(ce.condition, false, BOOL_T, out, deferred);
        const resTy = want && want.k !== "error" ? want : ty;

        const preLive = new Set(this.liveOwned);
        const branchMove = move || isOwnedStrictType(resTy);
        const tOut: IrStmt[] = [];
        const tDef: IrDropStmt[] = [];
        const tExpr = this.coerceExpr(this.lowerExpr(ce.whenTrue, branchMove, resTy, tOut, tDef), resTy);
        const tLive = new Set(this.liveOwned);

        this.liveOwned = new Set(preLive);
        const fOut: IrStmt[] = [];
        const fDef: IrDropStmt[] = [];
        const fExpr = this.coerceExpr(this.lowerExpr(ce.whenFalse, branchMove, resTy, fOut, fDef), resTy);
        const fLive = new Set(this.liveOwned);

        const merged = new Set<IrSlotId>();
        for (const id of tLive) merged.add(id);
        for (const id of fLive) merged.add(id);
        this.liveOwned = merged;

        if (tOut.length === 0 && fOut.length === 0 && tDef.length === 0 && fDef.length === 0 && !isOwnedStrictType(resTy)) {
          return { k: "cond", ty: resTy, cond, then: tExpr, else: fExpr };
        }

        const tmp = this.allocSlot("__cond", resTy, false, false);
        out.push({ k: "let", slot: tmp.id, ty: resTy });
        const thenBranch: IrStmt[] = [...tOut, { k: "assign", slot: tmp.id, ty: resTy, value: tExpr }];
        this.flushDeferredDrops(tDef, thenBranch);
        const elseBranch: IrStmt[] = [...fOut, { k: "assign", slot: tmp.id, ty: resTy, value: fExpr }];
        this.flushDeferredDrops(fDef, elseBranch);
        out.push({ k: "if", cond, then: thenBranch, else: elseBranch });
        if (move && isOwnedStrictType(resTy)) {
          this.liveOwned.delete(tmp.id);
          return { k: "move", ty: resTy, slot: tmp.id };
        }
        if (isOwnedStrictType(resTy)) {
          deferred.push({ k: "drop", slot: tmp.id, ty: resTy });
          this.liveOwned.delete(tmp.id);
        }
        return { k: "var", ty: resTy, slot: tmp.id };
      }

      case SyntaxKind.PropertyAccessExpression:
        return this.lowerPropAccess(inner as ts.PropertyAccessExpression, move, out, deferred);

      case SyntaxKind.ObjectLiteralExpression:
        return this.lowerObjectLiteral(inner as ts.ObjectLiteralExpression, ty, false, out, deferred);

      case SyntaxKind.CallExpression:
        return this.lowerCallExpr(inner as ts.CallExpression, want, out, deferred);

      case SyntaxKind.SatisfiesExpression:
        return this.lowerExpr((inner as ts.SatisfiesExpression).expression, move, want, out, deferred);

      case SyntaxKind.VoidExpression:
        this.lowerExpr((inner as ts.VoidExpression).expression, false, undefined, out, deferred);
        return { k: "lit", ty: VOID_T, value: undefined };

      default:
        return { k: "lit", ty: VOID_T, value: undefined };
    }
  }

  private lowerBinaryExpr(
    bin: ts.BinaryExpression,
    move: boolean,
    want: StrictType | undefined,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr {
    const op = bin.operatorToken.kind;
    if (op >= SyntaxKind.FirstAssignment && op <= SyntaxKind.LastAssignment) {
      return this.lowerAssignment(bin, move, out, deferred);
    }

    // Nullish coalescing `a ?? b`
    if (op === SyntaxKind.QuestionQuestionToken) {
      const resTy = want && want.k !== "error" ? want : this.exprTy(bin);
      const coalMove = move || isOwnedStrictType(resTy) || isOwnedStrictType(this.exprTy(bin.left));
      const lhsExpr = this.lowerExpr(bin.left, coalMove, undefined, out, deferred);
      const optSlot = this.allocSlot("__opt", lhsExpr.ty, false, false);
      out.push({ k: "let", slot: optSlot.id, ty: lhsExpr.ty, init: lhsExpr });

      const preLive = new Set(this.liveOwned);
      const rhsStmts: IrStmt[] = [];
      const rhsDef: IrDropStmt[] = [];
      const rhsExpr = this.coerceExpr(
        this.lowerExpr(bin.right, coalMove, resTy, rhsStmts, rhsDef),
        resTy,
      );
      const afterRhs = new Set(this.liveOwned);
      const merged = new Set<IrSlotId>(preLive);
      for (const id of afterRhs) merged.add(id);
      this.liveOwned = merged;

      const resSlot = this.allocSlot("__coal", resTy, false, false);
      out.push({ k: "let", slot: resSlot.id, ty: resTy });

      const optOwned = isOwnedStrictType(lhsExpr.ty);
      const optRef: IrExpr = optOwned
        ? { k: "move", ty: lhsExpr.ty, slot: optSlot.id }
        : { k: "var", ty: lhsExpr.ty, slot: optSlot.id };
      const someVal: IrExpr =
        resTy.k === "option"
          ? optRef
          : this.coerceExpr({ k: "optionUnwrap", ty: resTy, target: optRef }, resTy);

      const elseStmts: IrStmt[] = [...rhsStmts, { k: "assign", slot: resSlot.id, ty: resTy, value: rhsExpr }];
      this.flushDeferredDrops(rhsDef, elseStmts);
      out.push({
        k: "if",
        cond: { k: "optionIsSome", ty: BOOL_T, target: { k: "var", ty: lhsExpr.ty, slot: optSlot.id } },
        then: [{ k: "assign", slot: resSlot.id, ty: resTy, value: someVal }],
        else: elseStmts,
      });
      if (optOwned) this.liveOwned.delete(optSlot.id);

      if (move && isOwnedStrictType(resTy)) {
        this.liveOwned.delete(resSlot.id);
        return { k: "move", ty: resTy, slot: resSlot.id };
      }
      if (isOwnedStrictType(resTy)) {
        deferred.push({ k: "drop", slot: resSlot.id, ty: resTy });
        this.liveOwned.delete(resSlot.id);
      }
      return { k: "var", ty: resTy, slot: resSlot.id };
    }

    // Short-circuit `&&` / `||`
    if (op === SyntaxKind.AmpersandAmpersandToken || op === SyntaxKind.BarBarToken) {
      const irOp = op === SyntaxKind.AmpersandAmpersandToken ? "&&" : "||";
      const left = this.lowerExpr(bin.left, false, BOOL_T, out, deferred);
      const preLive = new Set(this.liveOwned);
      const rOut: IrStmt[] = [];
      const rDef: IrDropStmt[] = [];
      const right = this.lowerExpr(bin.right, false, BOOL_T, rOut, rDef);
      for (const id of preLive) this.liveOwned.add(id);

      if (rOut.length === 0 && rDef.length === 0) {
        return { k: "bin", ty: BOOL_T, op: irOp, left, right, checked: false, pos: this.pos(bin) };
      }
      const tmp = this.allocSlot("__log", BOOL_T, false, false);
      out.push({ k: "let", slot: tmp.id, ty: BOOL_T, init: left });
      const cur: IrExpr = { k: "var", ty: BOOL_T, slot: tmp.id };
      const thenBranch: IrStmt[] = [...rOut, { k: "assign", slot: tmp.id, ty: BOOL_T, value: right }];
      this.flushDeferredDrops(rDef, thenBranch);
      out.push({
        k: "if",
        cond: irOp === "&&" ? cur : { k: "un", ty: BOOL_T, op: "!", expr: cur, checked: false, pos: this.pos(bin) },
        then: thenBranch,
      });
      return cur;
    }

    // Strict equality special cases: `opt === undefined/null`, `res.kind === "ok"/"err"`
    if (op === SyntaxKind.EqualsEqualsEqualsToken || op === SyntaxKind.ExclamationEqualsEqualsToken) {
      const isEq = op === SyntaxKind.EqualsEqualsEqualsToken;
      const optCheck = this.tryLowerOptionNullishCmp(bin.left, bin.right, isEq, bin, out, deferred) ??
        this.tryLowerOptionNullishCmp(bin.right, bin.left, isEq, bin, out, deferred);
      if (optCheck) return optCheck;

      const resCheck = this.tryLowerResultKindCmp(bin.left, bin.right, isEq, bin, out, deferred) ??
        this.tryLowerResultKindCmp(bin.right, bin.left, isEq, bin, out, deferred);
      if (resCheck) return resCheck;
    }

    const irOp = mapBinOp(op)!;
    const resTy = this.exprTy(bin);
    const left = this.lowerExpr(bin.left, false, undefined, out, deferred);
    const right = this.lowerExpr(bin.right, false, left.ty, out, deferred);
    return {
      k: "bin",
      ty: resTy,
      op: irOp,
      left,
      right,
      checked: isCheckedBinOp(irOp, left.ty),
      pos: this.pos(bin),
    };
  }

  private tryLowerOptionNullishCmp(
    optNode: Node,
    nullishNode: Node,
    isEq: boolean,
    bin: ts.BinaryExpression,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr | undefined {
    const nn = unwrapParens(nullishNode);
    const isNullish =
      nn.kind === SyntaxKind.NullKeyword ||
      (nn.kind === SyntaxKind.Identifier && (nn as ts.Identifier).text === "undefined");
    if (!isNullish) return undefined;
    const optInner = unwrapParens(optNode);
    // Check slot or expr type is option
    let isOpt = this.exprTy(optInner).k === "option";
    if (!isOpt && optInner.kind === SyntaxKind.Identifier) {
      const s = this.lookupSlot((optInner as ts.Identifier).text);
      if (s && unwrapBorrow(s.ty).k === "option") isOpt = true;
    }
    if (!isOpt) return undefined;
    const target =
      optInner.kind === SyntaxKind.Identifier && this.lookupSlot((optInner as ts.Identifier).text)
        ? ({
            k: "var",
            ty: this.lookupSlot((optInner as ts.Identifier).text)!.ty,
            slot: this.lookupSlot((optInner as ts.Identifier).text)!.id,
          } as const)
        : this.lowerReceiver(optInner, out, deferred);
    const isSome: IrExpr = { k: "optionIsSome", ty: BOOL_T, target };
    return isEq ? { k: "un", ty: BOOL_T, op: "!", expr: isSome, checked: false, pos: this.pos(bin) } : isSome;
  }

  private tryLowerResultKindCmp(
    kindNode: Node,
    litNode: Node,
    isEq: boolean,
    bin: ts.BinaryExpression,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr | undefined {
    const kn = unwrapParens(kindNode);
    const ln = unwrapParens(litNode);
    if (kn.kind !== SyntaxKind.PropertyAccessExpression || (kn as ts.PropertyAccessExpression).name.text !== "kind") {
      return undefined;
    }
    if (ln.kind !== SyntaxKind.StringLiteral) return undefined;
    const tag = (ln as ts.StringLiteral).text;
    if (tag !== "ok" && tag !== "err") return undefined;
    const base = unwrapParens((kn as ts.PropertyAccessExpression).expression);
    let isResult = unwrapBorrow(this.exprTy(base)).k === "result";
    if (!isResult && base.kind === SyntaxKind.Identifier) {
      const s = this.lookupSlot((base as ts.Identifier).text);
      if (s && unwrapBorrow(s.ty).k === "result") isResult = true;
    }
    if (!isResult) return undefined;
    const target =
      base.kind === SyntaxKind.Identifier && this.lookupSlot((base as ts.Identifier).text)
        ? ({
            k: "var",
            ty: this.lookupSlot((base as ts.Identifier).text)!.ty,
            slot: this.lookupSlot((base as ts.Identifier).text)!.id,
          } as const)
        : this.lowerReceiver(base, out, deferred);
    const isOk: IrExpr = { k: "resultIsOk", ty: BOOL_T, target };
    const wantOk = (tag === "ok") === isEq;
    return wantOk ? isOk : { k: "un", ty: BOOL_T, op: "!", expr: isOk, checked: false, pos: this.pos(bin) };
  }

  private lowerPropAccess(
    pa: ts.PropertyAccessExpression,
    move: boolean,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr {
    const base = unwrapParens(pa.expression);
    const prop = pa.name.text;
    const ty = this.exprTy(pa);

    if (this.isAmbientDefaultLibId(base, "Math") && ALLOWED_MATH_CONSTS.has(prop)) {
      return { k: "lit", ty: F64_T, value: MATH_CONST_VALUES[prop]! };
    }
    if (this.isAmbientDefaultLibId(base, "Number") && ALLOWED_NUMBER_CONSTS.has(prop)) {
      return { k: "lit", ty: F64_T, value: NUMBER_CONST_VALUES[prop]! };
    }

    const baseSlot =
      base.kind === SyntaxKind.Identifier ? this.lookupSlot((base as ts.Identifier).text) : undefined;
    const baseUnderlying = unwrapBorrow(baseSlot ? baseSlot.ty : this.exprTy(base));

    if (
      (baseUnderlying.k === "vec" || baseUnderlying.k === "slice" || baseUnderlying.k === "arenaBuf") &&
      prop === "length"
    ) {
      const target = this.lowerReceiver(base, out, deferred);
      return { k: "containerProp", ty: USIZE_T, target, prop: "length" };
    }
    if (baseUnderlying.k === "pool" && (prop === "length" || prop === "capacity")) {
      const target = this.lowerReceiver(base, out, deferred);
      return { k: "containerProp", ty: USIZE_T, target, prop };
    }
    if (baseUnderlying.k === "arena" && prop === "remaining") {
      const target = this.lowerReceiver(base, out, deferred);
      return { k: "containerProp", ty: USIZE_T, target, prop: "remaining" };
    }

    // Result payload/kind access
    if (baseUnderlying.k === "result") {
      if (prop === "kind") {
        const target = this.lowerReceiver(base, out, deferred);
        return { k: "taggedKind", ty, target };
      }
      if (prop === "value" || prop === "error") {
        const shouldMove = move && isOwnedStrictType(ty);
        const target = shouldMove
          ? this.lowerExpr(base, true, undefined, out, deferred)
          : this.lowerReceiver(base, out, deferred);
        return prop === "value"
          ? { k: "resultUnwrapOk", ty, target }
          : { k: "resultUnwrapErr", ty, target };
      }
    }

    // Tagged union kind or narrowed variant field access
    if (baseUnderlying.k === "taggedUnion") {
      const target = this.lowerReceiver(base, out, deferred);
      if (prop === "kind") return { k: "taggedKind", ty, target };
      const narrowed = unwrapBorrow(this.exprTy(base));
      const kindField = narrowed.k === "record" ? narrowed.fields.find((f) => f.name === "kind") : undefined;
      const tag = kindField?.type.k === "strLit" ? kindField.type.value : "";
      return { k: "taggedFieldGet", ty, target, tag, field: prop };
    }

    const target = this.lowerReceiver(base, out, deferred);
    return { k: "fieldGet", ty, target, field: prop };
  }

  private lowerObjectLiteral(
    ol: ts.ObjectLiteralExpression,
    ty: StrictType,
    asOwnedStruct: boolean,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr {
    const recFields = ty.k === "record" ? ty.fields : undefined;
    const fields: { readonly name: string; readonly value: IrExpr }[] = [];
    for (const prop of ol.properties) {
      if (prop.kind === SyntaxKind.PropertyAssignment) {
        const pa = prop as ts.PropertyAssignment;
        const name = getStaticPropName(pa.name)!;
        const fTy = recFields?.find((f) => f.name === name)?.type;
        const val = this.coerceExpr(
          this.lowerExpr(pa.initializer, asOwnedStruct, fTy, out, deferred),
          fTy,
        );
        fields.push({ name, value: val });
      } else if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
        const sp = prop as ts.ShorthandPropertyAssignment;
        const name = (sp.name as ts.Identifier).text;
        const fTy = recFields?.find((f) => f.name === name)?.type;
        const val = this.coerceExpr(
          this.lowerExpr(sp.name, asOwnedStruct, fTy, out, deferred),
          fTy,
        );
        fields.push({ name, value: val });
      }
    }
    fields.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    if (asOwnedStruct) {
      return { k: "ownedStructCreate", ty, fields, pos: this.pos(ol) };
    }
    return { k: "recordLit", ty, fields };
  }

  private lowerCallExpr(
    call: ts.CallExpression,
    want: StrictType | undefined,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr {
    const callee = unwrapParens(call.expression);
    const ty = this.exprTy(call);
    const pos = this.pos(call);

    // 1. `@triad/core` functions: numeric casts, divTrunc/rem/wrap*
    const coreName =
      callee.kind === SyntaxKind.Identifier || callee.kind === SyntaxKind.PropertyAccessExpression
        ? this.resolveCoreName(callee)
        : undefined;
    if (coreName) {
      if (coreName === "panic") {
        const msgArg = call.arguments[0];
        const msgInner = msgArg ? unwrapParens(msgArg) : undefined;
        const message =
          msgInner &&
          (msgInner.kind === SyntaxKind.StringLiteral ||
            msgInner.kind === SyntaxKind.NoSubstitutionTemplateLiteral)
            ? (msgInner as ts.StringLiteral).text
            : "panic";
        out.push({ k: "panic", message, pos });
        return { k: "lit", ty: NEVER_T, value: undefined };
      }
      if (NUM_TYPE_SET.has(coreName)) {
        const to = coreName as NumType;
        const arg = call.arguments[0]!;
        const argLit = isSimpleLiteralExpr(arg);
        const litWant =
          argLit?.isBigInt && (to === "i64" || to === "u64")
            ? numT(to)
            : undefined;
        const innerArg = this.lowerExpr(arg, false, litWant, out, deferred);
        const checked = !(innerArg.ty.k === "num" && innerArg.ty.name === to);
        return { k: "cast", ty: numT(to), from: innerArg.ty, to, expr: innerArg, checked, pos };
      }
      if (STRICT_ONLY_ARITH_FNS.has(coreName)) {
        const op = coreName as "divTrunc" | "rem" | "wrapAdd" | "wrapSub" | "wrapMul";
        const left = this.lowerExpr(call.arguments[0]!, false, ty, out, deferred);
        const right = this.lowerExpr(call.arguments[1]!, false, left.ty, out, deferred);
        const checked = op === "divTrunc" || op === "rem";
        return { k: "bin", ty: left.ty, op, left, right, checked, pos };
      }
    }

    // 2. PropertyAccess calls: static ctors, Math/Number, user namespace calls, container methods
    if (callee.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = callee as ts.PropertyAccessExpression;
      const recvNode = unwrapParens(pa.expression);
      const method = pa.name.text;

      // 2a. `@triad/core` static constructors
      const coreRecv =
        recvNode.kind === SyntaxKind.Identifier || recvNode.kind === SyntaxKind.PropertyAccessExpression
          ? this.resolveCoreName(recvNode)
          : undefined;
      if (coreRecv === "Vec" && method === "create") {
        const cap = this.lowerExpr(call.arguments[1]!, false, USIZE_T, out, deferred);
        return { k: "vecCreate", ty, cap, pos };
      }
      if (coreRecv === "Vec" && method === "filled") {
        const len = this.lowerExpr(call.arguments[1]!, false, USIZE_T, out, deferred);
        const elemTy = ty.k === "vec" ? ty.elem : undefined;
        const value = this.coerceExpr(
          this.lowerExpr(call.arguments[2]!, false, elemTy, out, deferred),
          elemTy,
        );
        return { k: "vecFilled", ty, len, value, pos };
      }
      if (coreRecv === "Pool" && method === "create") {
        const cap = this.lowerExpr(call.arguments[1]!, false, USIZE_T, out, deferred);
        return { k: "poolCreate", ty, cap, pos };
      }
      if (coreRecv === "Arena" && method === "create") {
        const bytes = this.lowerExpr(call.arguments[1]!, false, USIZE_T, out, deferred);
        return { k: "arenaCreate", ty, bytes, pos };
      }
      if (coreRecv === "OwnedStruct" && method === "create") {
        const arg = unwrapParens(call.arguments[0]!);
        if (arg.kind === SyntaxKind.ObjectLiteralExpression) {
          return this.lowerObjectLiteral(arg as ts.ObjectLiteralExpression, ty, true, out, deferred);
        }
        const val = this.lowerExpr(arg, true, ty, out, deferred);
        return { k: "ownedStructCreate", ty, fields: [{ name: "__copy", value: val }], pos };
      }
      if (coreRecv === "Result" && (method === "ok" || method === "err")) {
        const resTy = want?.k === "result" ? want : ty;
        const payloadWant =
          resTy.k === "result" ? (method === "ok" ? resTy.ok : resTy.err) : undefined;
        const arg = call.arguments[0];
        const rawVal: IrExpr = arg
          ? this.lowerExpr(arg, true, payloadWant, out, deferred)
          : { k: "lit", ty: VOID_T, value: undefined };
        const val = this.coerceExpr(rawVal, payloadWant);
        return method === "ok"
          ? { k: "resultOk", ty: resTy, value: val }
          : { k: "resultErr", ty: resTy, error: val };
      }

      // 2b. Math.* and Number.*
      if (this.isAmbientDefaultLibId(recvNode, "Math")) {
        if (ALLOWED_MATH_UNARY.has(method) || method === "fround" || ALLOWED_MATH_VARIADIC.has(method)) {
          const args = call.arguments.map((a) => this.lowerExpr(a, false, F64_T, out, deferred));
          return {
            k: "math",
            ty: method === "fround" ? F32_T : F64_T,
            op: method as IrMathOp,
            args,
          };
        }
      }
      if (this.isAmbientDefaultLibId(recvNode, "Number") && ALLOWED_NUMBER_PREDS.has(method)) {
        const args = call.arguments.map((a) => this.lowerExpr(a, false, F64_T, out, deferred));
        return { k: "math", ty: BOOL_T, op: method as IrMathOp, args };
      }

      // 2c. User namespace call (`ns.helper(...)`)
      const userTarget = this.body.callTargets.get(call);
      if (userTarget) {
        return this.lowerUserCall(call, userTarget, out, deferred);
      }

      // 2d. Container methods returning values
      const recvTy = unwrapBorrow(this.exprTy(recvNode));
      const target = this.lowerReceiver(recvNode, out, deferred);
      if (recvTy.k === "vec" || recvTy.k === "slice") {
        const isVec = recvTy.k === "vec";
        if (method === "get") {
          const index = this.lowerExpr(call.arguments[0]!, false, USIZE_T, out, deferred);
          return { k: "sliceGet", ty: recvTy.elem, target, index, isVec, checked: true, pos };
        }
        if (method === "borrowSlice") {
          const start = this.lowerExpr(call.arguments[0]!, false, USIZE_T, out, deferred);
          const end = this.lowerExpr(call.arguments[1]!, false, USIZE_T, out, deferred);
          return { k: "borrowSlice", ty, target, start, end, isVec, checked: true, pos };
        }
        if (isVec && method === "pop") {
          return { k: "vecPop", ty, target, pos };
        }
      }
      if (recvTy.k === "pool") {
        if (method === "insert") {
          const value = this.coerceExpr(
            this.lowerExpr(call.arguments[0]!, false, recvTy.elem, out, deferred),
            recvTy.elem,
          );
          return { k: "poolInsert", ty, target, value, pos };
        }
        if (method === "get") {
          const handle = this.lowerExpr(call.arguments[0]!, false, undefined, out, deferred);
          return { k: "poolGet", ty: recvTy.elem, target, handle, pos };
        }
        if (method === "remove") {
          const handle = this.lowerExpr(call.arguments[0]!, false, undefined, out, deferred);
          return { k: "poolRemove", ty: recvTy.elem, target, handle, pos };
        }
        if (method === "has") {
          const handle = this.lowerExpr(call.arguments[0]!, false, undefined, out, deferred);
          return { k: "poolHas", ty: BOOL_T, target, handle };
        }
      }
      if (recvTy.k === "arena") {
        if (method === "alloc") {
          const len = this.lowerExpr(call.arguments[0]!, false, USIZE_T, out, deferred);
          const elemTy = ty.k === "option" && ty.inner.k === "arenaBuf" ? ty.inner.elem : undefined;
          const init = this.coerceExpr(
            this.lowerExpr(call.arguments[1]!, false, elemTy, out, deferred),
            elemTy,
          );
          return { k: "arenaAlloc", ty, target, len, init, pos };
        }
        if (method === "view") {
          const buf = this.lowerExpr(call.arguments[0]!, false, undefined, out, deferred);
          return { k: "arenaView", ty, target, buf, pos };
        }
      }
    }

    // 3. Direct user function call
    const userTarget = this.body.callTargets.get(call);
    if (userTarget) {
      return this.lowerUserCall(call, userTarget, out, deferred);
    }

    return { k: "lit", ty: VOID_T, value: undefined };
  }

  private lowerUserCall(
    call: ts.CallExpression,
    target: NonNullable<ReturnType<CheckedFnBody["callTargets"]["get"]>>,
    out: IrStmt[],
    deferred: IrDropStmt[],
  ): IrExpr {
    const args: IrCallArg[] = [];
    for (let i = 0; i < call.arguments.length; i++) {
      const argNode = call.arguments[i]!;
      const pTy = target.concreteParams[i]?.type;
      const mode: IrCallArg["mode"] =
        pTy?.k === "ref"
          ? "ref"
          : pTy?.k === "mut"
            ? "mut"
            : pTy && isOwnedStrictType(pTy)
              ? "move"
              : "copy";
      const expr = this.coerceExpr(
        this.lowerExpr(argNode, mode === "move", pTy, out, deferred),
        mode === "ref" || mode === "mut" ? undefined : pTy,
      );
      const unwrappedParam = pTy ? unwrapBorrow(pTy) : undefined;
      const unwrappedArg = unwrapBorrow(expr.ty);
      const asSlice = unwrappedParam?.k === "slice" && unwrappedArg.k === "vec";
      args.push({ expr, mode, asSlice });
    }

    const rawGroups = this.body.sliceGroups.get(call);
    const sliceOverlapGroups: IrSliceOverlapGroup[] | undefined = rawGroups?.map((g) =>
      g.map((entry) => ({
        argIndex: entry.argIndex,
        mut: entry.mut,
        pos: this.pos(entry.anchorNode),
      })),
    );

    return {
      k: "call",
      ty: target.concreteRet,
      fn: this.finalIrNameByKey.get(target.monoKey) ?? target.irName,
      args,
      ...(sliceOverlapGroups && sliceOverlapGroups.length > 0 ? { sliceOverlapGroups } : {}),
      pos: this.pos(call),
    };
  }
}

/** Lowers all valid concrete strict/rt functions (and reachable cross-file callees) from `strict` into an `IrModule`. */
export function lowerCheckedToIr(host: TsProjectHost, strict: StrictCheckResult): IrModule {
  const bodiesByKey = new Map<string, CheckedFnBody>();
  const sourceResultByKey = new Map<string, StrictCheckResult>();
  const finalIrNameByKey = new Map<string, string>();
  const usedIrNames = new Set<string>();
  const queue: CheckedFnBody[] = [];
  const externalCache = new Map<string, StrictCheckResult>();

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
    sourceResult: StrictCheckResult,
    preferredIrName?: string,
  ): void => {
    if (body.isTemplate || sourceResult.errorFns.has(body.fnDecl) || bodiesByKey.has(body.key)) return;
    bodiesByKey.set(body.key, body);
    sourceResultByKey.set(body.key, sourceResult);
    allocUniqueIrName(body.key, preferredIrName ?? body.irName);
    queue.push(body);
  };

  for (const b of strict.checkedBodies) enqueue(b, strict);

  // Phase 1: BFS-discover all reachable cross-file callees (including transitive cross-file generic monomorphizations)
  // and assign globally unique IR names before lowering any body.
  let cursor = 0;
  while (cursor < queue.length) {
    const body = queue[cursor++]!;
    const callerResult = sourceResultByKey.get(body.key) ?? strict;
    for (const target of body.callTargets.values()) {
      if (bodiesByKey.has(target.monoKey)) continue;
      // Check caller's own StrictCheckResult first (cross-file generic monomorphizations live there!).
      const localMatch = callerResult.checkedBodies.find((b) => b.key === target.monoKey);
      if (localMatch) {
        enqueue(localMatch, callerResult, target.irName);
        continue;
      }
      const targetSf = getSourceFileOf(target.fnDecl);
      if (!targetSf) continue;
      let extStrict = externalCache.get(targetSf.path);
      if (!extStrict) {
        extStrict = checkLoadedSourceFileWithStrict(host, targetSf.path).strict;
        externalCache.set(targetSf.path, extStrict);
      }
      const match = extStrict.checkedBodies.find((b) => b.key === target.monoKey);
      if (match) enqueue(match, extStrict, target.irName);
    }
  }

  // Phase 2: Lower every discovered body using the finalized global IR name table.
  const fns: IrFn[] = [];
  for (const body of queue) {
    fns.push(new FnLowerer(host, body, finalIrNameByKey).lower());
  }

  return { fns };
}

/** Checks and lowers a loaded source file's strict/rt functions to typed IR (omitting IR when diagnostics exist). */
export function lowerLoadedSourceFileToIr(
  host: TsProjectHost,
  absFile: string,
): { readonly result: OverlayResult; readonly ir?: IrModule } {
  const { result, strict } = checkLoadedSourceFileWithStrict(host, absFile);
  if (result.diagnostics.length > 0) return { result };
  return { result, ir: lowerCheckedToIr(host, strict) };
}

/** Checks and lowers a TriadScript file to typed IR (convenience API managing TsHostSession). */
export function lowerFileToIr(
  filePath: string,
  opts?: CheckOptions,
): { readonly diagnostics: Diagnostic[]; readonly ir?: IrModule } {
  const ownSession = opts?.session === undefined;
  const session = opts?.session ?? createTsSession();
  try {
    const absFile = resolve(filePath);
    const opened = session.openForFiles([absFile], opts?.tsconfigPath);
    const host = opened.hostsByFile.get(absFile)!;
    const { result, ir } = lowerLoadedSourceFileToIr(host, absFile);
    const diagnostics = [...opened.configDiagnostics, ...result.diagnostics];
    return diagnostics.length > 0 ? { diagnostics } : { diagnostics, ...(ir ? { ir } : {}) };
  } finally {
    if (ownSession) session.close();
  }
}
