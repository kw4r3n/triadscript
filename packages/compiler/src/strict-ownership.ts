// Stage 2A-2: Ownership, second-class borrowing, and T013 same-root slice overlap analysis for strict/rt functions.
// Covers E3001 (use after move), E3002 (move inside loop), E3003 (partial move),
// E3004 (borrow escape), E3005 (exclusive Mut aliasing), E3006 (Ref->Mut escalation),
// E3008 (invalid borrow place), and T013 runtime overlap groups.
import { rangeOfOffsets, unwrapParens } from "./ast-utils.ts";
import {
  getSourceFileOf,
  type CheckedFnBody,
  type SliceOverlapArg,
  type SliceOverlapGroup,
  type StrictCheckContext,
} from "./strict-context.ts";
import {
  ERR_T,
  isBorrowStrictType,
  isOwnedStrictType,
  isResultBranchRecord,
  unwrapBorrow,
  type StrictType,
} from "./strict-types.ts";
import { SyntaxKind, type Node, type SourceFile, type ts } from "./ts-host.ts";

/** Moved locals (by unique slot id) -> AST node where moved; `null` = unreachable control-flow path. */
type MoveState = Map<number, Node> | null;

type BorrowMode = "ref" | "mut";
type UseMode = "ref" | "mut" | "move";
type ExprCtx = "read" | "move";

interface LocalSlot {
  readonly id: number;
  readonly name: string;
  readonly type: StrictType;
  readonly borrow: BorrowMode | undefined;
  readonly declLoopDepth: number;
  readonly scopeDepth: number;
}

interface Place {
  readonly local: LocalSlot;
  readonly idNode: ts.Identifier;
  readonly path: readonly string[];
  readonly slice: boolean;
  readonly sliceAnchor?: Node;
}

interface ActiveBorrow {
  readonly local: LocalSlot;
  readonly mode: BorrowMode;
  readonly node: Node;
  readonly base: boolean;
  readonly path: readonly string[];
  readonly slice: boolean;
}

interface CallUse {
  readonly local: LocalSlot;
  readonly mode: UseMode;
  readonly node: Node;
  readonly path: readonly string[];
  readonly slice: boolean;
  readonly argIndex: number;
  readonly sliceAnchor?: Node;
}

interface ControlFrame {
  readonly loop: boolean;
  readonly depth: number;
  readonly breaks: MoveState[];
  readonly continues: MoveState[];
  readonly moves: { readonly local: LocalSlot; readonly node: Node }[];
}

const MUT_CONTAINER_METHODS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["vec", new Set(["set", "fill", "copyFrom", "push", "tryPush", "reserve", "pop", "swapRemove", "extendFromSlice", "clear"])],
  ["slice", new Set(["set", "fill", "copyFrom"])],
  ["pool", new Set(["insert", "set", "remove", "clear"])],
  ["arena", new Set(["alloc", "mark", "rewind", "reset"])],
  ["ringTx", new Set(["push"])],
  ["ringRx", new Set(["pop"])],
]);

const REF_CONTAINER_METHODS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["vec", new Set(["get"])],
  ["slice", new Set(["get"])],
  ["pool", new Set(["get", "has", "firstHandle", "nextHandle"])],
  ["arena", new Set([])],
  ["chandle", new Set(["get"])],
]);

const REF_ARG0_CONTAINER_METHODS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["vec", new Set(["copyFrom", "extendFromSlice"])],
  ["slice", new Set(["copyFrom"])],
]);

function copyState(s: MoveState): MoveState {
  return s ? new Map(s) : null;
}

function joinState(a: MoveState, b: MoveState): MoveState {
  if (!a) return copyState(b);
  if (!b) return copyState(a);
  const out = new Map<number, Node>(b);
  for (const [k, v] of a) out.set(k, v);
  return out;
}

interface SliceUseLike {
  readonly mode: UseMode;
  readonly node: Node;
  readonly path: readonly string[];
  readonly slice: boolean;
  readonly argIndex: number;
  readonly sliceAnchor?: Node;
}

/** Groups same-root + same-field-path slice arguments where >= 2 args and at least one is `Mut` (runtime T013). */
export function collectSliceOverlapGroups<T extends SliceUseLike>(
  uses: readonly T[],
  rootIdOf: (u: T) => number,
): SliceOverlapGroup[] {
  const byRootPath = new Map<string, T[]>();
  for (const u of uses) {
    if (!u.slice || u.argIndex < 0) continue;
    const k = `${rootIdOf(u)}:${u.path.join(".")}`;
    let list = byRootPath.get(k);
    if (!list) {
      list = [];
      byRootPath.set(k, list);
    }
    list.push(u);
  }
  const groups: SliceOverlapGroup[] = [];
  for (const list of byRootPath.values()) {
    if (list.length < 2) continue;
    const sorted = [...list].sort((a, b) => a.argIndex - b.argIndex);
    if (sorted.some((u) => u.mode === "mut")) {
      const entries: SliceOverlapArg[] = sorted.map((u) => ({
        argIndex: u.argIndex,
        mut: u.mode === "mut",
        anchorNode: u.sliceAnchor ?? u.node,
      }));
      groups.push(entries);
    }
  }
  return groups;
}

export function pathsOverlap(a: readonly string[], b: readonly string[]): boolean {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function borrowModeOf(t: StrictType): BorrowMode | undefined {
  if (t.k === "ref") return "ref";
  if (t.k === "mut") return "mut";
  return undefined;
}

function isTrueLit(e: Node): boolean {
  return unwrapParens(e).kind === SyntaxKind.TrueKeyword;
}

function posData(sf: SourceFile, node: Node): { readonly line: number; readonly col: number } {
  const r = rangeOfOffsets(sf, node.getStart(sf), node.getEnd());
  return r.start;
}

class StrictOwnershipChecker {
  private readonly ctx: StrictCheckContext;
  private readonly body: CheckedFnBody;
  private readonly bodySf: SourceFile;
  private readonly bodyInThisFile: boolean;
  private nextLocalId = 1;
  private readonly scopes: Map<string, LocalSlot>[] = [];
  private state: MoveState = new Map();
  private readonly frames: ControlFrame[] = [];
  private readonly active: ActiveBorrow[] = [];
  private callMark = 0;
  private readonly reportedE3005 = new Set<Node>();
  private contractScopeStart: number | undefined = undefined;
  private inEnsuresPred = false;
  private readonly ensuresOuterRefs: { readonly local: LocalSlot; readonly id: ts.Identifier }[] = [];
  private readonly reportedEnsuresMoved = new Set<Node>();

  constructor(ctx: StrictCheckContext, body: CheckedFnBody) {
    this.ctx = ctx;
    this.body = body;
    this.bodySf = getSourceFileOf(body.fnDecl) ?? ctx.sf;
    this.bodyInThisFile = this.bodySf === ctx.sf;
  }

  private site(node: Node): Node {
    return this.bodyInThisFile ? node : this.body.monoCallSite ?? node;
  }

  private emit(code: string, node: Node, message: string, data?: Record<string, unknown>): void {
    this.ctx.emitStrict(code, this.site(node), message, data);
  }

  private get loopDepth(): number {
    let d = 0;
    for (const f of this.frames) if (f.loop) d++;
    return d;
  }

  private exprType(node: Node): StrictType {
    return this.body.exprTypes.get(node) ?? this.body.exprTypes.get(unwrapParens(node)) ?? ERR_T;
  }

  private pushScope(): void {
    this.scopes.push(new Map());
  }

  private popScope(): void {
    this.scopes.pop();
  }

  private declareLocal(name: string, type: StrictType, borrowOverride?: BorrowMode): LocalSlot {
    const slot: LocalSlot = {
      id: this.nextLocalId++,
      name,
      type,
      borrow: borrowOverride ?? borrowModeOf(type),
      declLoopDepth: this.loopDepth,
      scopeDepth: this.scopes.length - 1,
    };
    this.scopes[this.scopes.length - 1]!.set(name, slot);
    return slot;
  }

  /** Inside contracts (`requires`/`invariant`/`ensures`), outer owned/borrowed locals are strictly read-only `Ref` borrows. */
  private effectiveBorrow(local: LocalSlot): BorrowMode | undefined {
    if (
      this.contractScopeStart !== undefined &&
      local.scopeDepth < this.contractScopeStart &&
      (local.borrow !== undefined || isOwnedStrictType(local.type))
    ) {
      return "ref";
    }
    return local.borrow;
  }

  private checkEnsuresOuterRefsLive(): void {
    if (!this.state || this.ensuresOuterRefs.length === 0) return;
    for (const ref of this.ensuresOuterRefs) {
      const movedAt = this.state.get(ref.local.id);
      if (!movedAt || this.reportedEnsuresMoved.has(ref.id)) continue;
      this.reportedEnsuresMoved.add(ref.id);
      this.emit(
        "E3001",
        ref.id,
        `Owned value '${ref.local.name}' referenced in 'ensures' may be moved before function returns`,
        {
          variable: ref.local.name,
          movedAt: posData(this.bodySf, movedAt),
          kind: "ensures-moved",
        },
      );
    }
  }

  private lookupLocal(name: string): LocalSlot | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const hit = this.scopes[i]!.get(name);
      if (hit) return hit;
    }
    return undefined;
  }

  run(): void {
    const fn = this.body.fnDecl;
    if (!fn.body) return;

    // Signature borrow-position checks (E3004):
    // - Return type cannot be Ref<T>, Mut<T>, or Slice<T>.
    // - Parameter cannot be bare Slice<T> (must be Ref<Slice<T>> or Mut<Slice<T>>).
    if (isBorrowStrictType(this.body.ret)) {
      this.emit(
        "E3004",
        fn.type ?? fn.name ?? fn,
        `Function '${this.body.fnName}' cannot return a borrow type ('Ref'/'Mut'/'Slice')`,
        { kind: "borrow-return" },
      );
    }

    this.pushScope();
    for (const p of this.body.params) {
      if (p.type.k === "slice") {
        this.emit(
          "E3004",
          p.node.type ?? p.node,
          `Parameter '${p.name}' cannot have bare 'Slice<T>' type; use 'Ref<Slice<T>>' or 'Mut<Slice<T>>'`,
          { kind: "slice-position", variable: p.name },
        );
      }
      this.declareLocal(p.name, p.type);
    }

    this.walkStmts(fn.body.statements);
    this.checkEnsuresOuterRefsLive();
    this.popScope();
  }

  private walkStmts(stmts: readonly ts.Statement[]): void {
    for (const s of stmts) this.walkStmt(s);
  }

  private walkStmt(s: ts.Statement): void {
    switch (s.kind) {
      case SyntaxKind.EmptyStatement:
        return;
      case SyntaxKind.Block:
        this.pushScope();
        this.walkStmts((s as ts.Block).statements);
        this.popScope();
        return;
      case SyntaxKind.VariableStatement:
        this.walkVarDeclList((s as ts.VariableStatement).declarationList);
        return;
      case SyntaxKind.ExpressionStatement: {
        const expr = (s as ts.ExpressionStatement).expression;
        if (expr.kind === SyntaxKind.StringLiteral) return;
        this.walkExpr(expr, "read");
        return;
      }
      case SyntaxKind.IfStatement: {
        const ifs = s as ts.IfStatement;
        this.walkExpr(ifs.expression, "read");
        const s0 = copyState(this.state);
        this.pushScope();
        this.walkStmt(ifs.thenStatement);
        this.popScope();
        const afterThen = this.state;
        this.state = s0;
        if (ifs.elseStatement) {
          this.pushScope();
          this.walkStmt(ifs.elseStatement);
          this.popScope();
        }
        this.state = joinState(afterThen, this.state);
        return;
      }
      case SyntaxKind.WhileStatement: {
        const ws = s as ts.WhileStatement;
        this.walkLoop(() => {
          this.walkExpr(ws.expression, "read");
          const out = isTrueLit(ws.expression) ? null : copyState(this.state);
          this.pushScope();
          this.walkStmt(ws.statement);
          this.popScope();
          return out;
        }, false);
        return;
      }
      case SyntaxKind.DoStatement: {
        const ds = s as ts.DoStatement;
        const once = unwrapParens(ds.expression).kind === SyntaxKind.FalseKeyword;
        this.walkLoop((f) => {
          this.pushScope();
          this.walkStmt(ds.statement);
          this.popScope();
          this.state = f.continues.reduce(joinState, this.state);
          f.continues.length = 0;
          this.walkExpr(ds.expression, "read");
          return isTrueLit(ds.expression) ? null : copyState(this.state);
        }, once);
        return;
      }
      case SyntaxKind.ForStatement: {
        const fs = s as ts.ForStatement;
        this.pushScope();
        if (fs.initializer) {
          if (fs.initializer.kind === SyntaxKind.VariableDeclarationList) {
            this.walkVarDeclList(fs.initializer as ts.VariableDeclarationList);
          } else {
            this.walkExpr(fs.initializer, "read");
          }
        }
        this.walkLoop((f) => {
          if (fs.condition) this.walkExpr(fs.condition, "read");
          const out = !fs.condition || isTrueLit(fs.condition) ? null : copyState(this.state);
          this.pushScope();
          this.walkStmt(fs.statement);
          this.popScope();
          this.state = f.continues.reduce(joinState, this.state);
          f.continues.length = 0;
          if (fs.incrementor) this.walkExpr(fs.incrementor, "read");
          return out;
        }, false);
        this.popScope();
        return;
      }
      case SyntaxKind.SwitchStatement: {
        const sw = s as ts.SwitchStatement;
        this.walkExpr(sw.expression, "read");
        const clauses = sw.caseBlock.clauses;
        let testState: MoveState = copyState(this.state);
        const entryStates: MoveState[] = [];
        let hasDefault = false;
        for (const c of clauses) {
          if (c.kind === SyntaxKind.CaseClause) {
            this.state = copyState(testState);
            this.walkExpr((c as ts.CaseClause).expression, "read");
            testState = copyState(this.state);
            entryStates.push(copyState(testState));
          } else {
            hasDefault = true;
            entryStates.push(null);
          }
        }
        const allTestsState = testState;
        const f = this.pushFrame(false);
        let fall: MoveState = null;
        for (let ci = 0; ci < clauses.length; ci++) {
          const c = clauses[ci]!;
          const entryState = c.kind === SyntaxKind.CaseClause ? entryStates[ci]! : allTestsState;
          this.state = joinState(entryState, fall);
          this.pushScope();
          this.walkStmts(c.statements);
          this.popScope();
          fall = this.state;
        }
        this.frames.pop();
        const baseOut = hasDefault ? fall : joinState(allTestsState, fall);
        this.state = f.breaks.reduce(joinState, clauses.length > 0 ? baseOut : allTestsState);
        return;
      }
      case SyntaxKind.BreakStatement: {
        const target = this.findTargetFrame(false);
        if (target) target.breaks.push(copyState(this.state));
        this.state = null;
        return;
      }
      case SyntaxKind.ContinueStatement: {
        const target = this.findTargetFrame(true);
        if (target) target.continues.push(copyState(this.state));
        this.state = null;
        return;
      }
      case SyntaxKind.ReturnStatement: {
        const rs = s as ts.ReturnStatement;
        if (rs.expression) this.walkExpr(rs.expression, "move");
        if (!this.inEnsuresPred) this.checkEnsuresOuterRefsLive();
        this.state = null;
        return;
      }
      default:
        return;
    }
  }

  private pushFrame(loop: boolean): ControlFrame {
    const f: ControlFrame = {
      loop,
      depth: this.loopDepth + (loop ? 1 : 0),
      breaks: [],
      continues: [],
      moves: [],
    };
    this.frames.push(f);
    return f;
  }

  private findTargetFrame(loopOnly: boolean): ControlFrame | undefined {
    for (let i = this.frames.length - 1; i >= 0; i--) {
      const f = this.frames[i]!;
      if (!loopOnly || f.loop) return f;
    }
    return undefined;
  }

  private walkLoop(iter: (f: ControlFrame) => MoveState, once: boolean): void {
    const f = this.pushFrame(true);
    const out = iter(f);
    const back = f.continues.reduce(joinState, this.state);
    if (!once) {
      for (const mv of f.moves) {
        if (back?.get(mv.local.id) === mv.node) {
          this.emit("E3002", mv.node, `'${mv.local.name}' is moved inside a loop`, {
            variable: mv.local.name,
          });
        }
      }
    }
    this.frames.pop();
    this.state = f.breaks.reduce(joinState, out ? joinState(out, back) : null);
  }

  private walkVarDeclList(vdl: ts.VariableDeclarationList): void {
    for (const decl of vdl.declarations) {
      if (decl.name.kind === SyntaxKind.ObjectBindingPattern) {
        const dd = this.body.destructDecls.get(decl);
        if (decl.initializer) {
          this.walkExpr(decl.initializer, dd?.consumesOwned ? "move" : "read");
        }
        if (dd) {
          for (const b of dd.bindings) {
            this.declareLocal(b.localName, b.type);
          }
        }
        continue;
      }
      if (decl.name.kind !== SyntaxKind.Identifier) continue;
      const name = (decl.name as ts.Identifier).text;
      const ty = this.body.varTypes.get(decl) ?? ERR_T;
      if (isBorrowStrictType(ty)) {
        if (decl.type) {
          this.emit(
            "E3004",
            decl.type,
            `Local variable '${name}' cannot hold a borrow type ('Ref'/'Mut'/'Slice')`,
            { variable: name, kind: "borrow-position" },
          );
          if (decl.initializer) this.walkPlace(decl.initializer);
        } else if (decl.initializer) {
          // Let initializer walk report the single specific E3004 (borrow-temp-position or borrow-escape).
          this.walkExpr(decl.initializer, "move");
        } else {
          this.emit(
            "E3004",
            decl,
            `Local variable '${name}' cannot hold a borrow type ('Ref'/'Mut'/'Slice')`,
            { variable: name, kind: "borrow-position" },
          );
        }
      } else if (decl.initializer) {
        this.walkExpr(decl.initializer, "move");
      }
      this.declareLocal(name, ty);
    }
  }

  /** Identifies temporary borrow-producing calls: `v.borrowSlice(...)`, `arena.view(...)`, `ptr.slice(...)`, `ptr.borrow()`, `res.borrow()`. */
  private tempBorrowCallInfo(
    node: Node,
  ):
    | {
        readonly call: ts.CallExpression;
        readonly pa: ts.PropertyAccessExpression;
        readonly method: "borrowSlice" | "view" | "slice" | "borrow";
        readonly kind: "slice" | "ptrSlice" | "ptrBorrow" | "resourceBorrow";
        readonly readOnly: boolean;
      }
    | undefined {
    const inner = unwrapParens(node);
    if (inner.kind !== SyntaxKind.CallExpression) return undefined;
    const call = inner as ts.CallExpression;
    const callee = unwrapParens(call.expression);
    if (callee.kind !== SyntaxKind.PropertyAccessExpression) return undefined;
    const pa = callee as ts.PropertyAccessExpression;
    const recvTy = unwrapBorrow(this.exprType(pa.expression));
    if (pa.name.text === "borrowSlice" && (recvTy.k === "vec" || recvTy.k === "slice")) {
      return { call, pa, method: "borrowSlice", kind: "slice", readOnly: false };
    }
    if (pa.name.text === "view" && recvTy.k === "arena") {
      return { call, pa, method: "view", kind: "slice", readOnly: false };
    }
    if (pa.name.text === "slice" && recvTy.k === "ptr") {
      return { call, pa, method: "slice", kind: "ptrSlice", readOnly: recvTy.isConst };
    }
    if (pa.name.text === "borrow" && recvTy.k === "ptr") {
      return { call, pa, method: "borrow", kind: "ptrBorrow", readOnly: recvTy.isConst };
    }
    if (pa.name.text === "borrow" && recvTy.k === "resource") {
      return { call, pa, method: "borrow", kind: "resourceBorrow", readOnly: false };
    }
    return undefined;
  }

  private isReadOnly(node: Node): boolean {
    const inner = unwrapParens(node);
    if (inner.kind === SyntaxKind.SatisfiesExpression) {
      return this.isReadOnly((inner as ts.SatisfiesExpression).expression);
    }
    if (inner.kind === SyntaxKind.Identifier) {
      const local = this.lookupLocal((inner as ts.Identifier).text);
      return local ? this.effectiveBorrow(local) === "ref" : false;
    }
    if (inner.kind === SyntaxKind.PropertyAccessExpression) {
      return this.isReadOnly((inner as ts.PropertyAccessExpression).expression);
    }
    if (inner.kind === SyntaxKind.ConditionalExpression) {
      const ce = inner as ts.ConditionalExpression;
      return this.isReadOnly(ce.whenTrue) || this.isReadOnly(ce.whenFalse);
    }
    const tb = this.tempBorrowCallInfo(inner);
    if (tb) return tb.readOnly || this.isReadOnly(tb.pa.expression);
    return false;
  }

  private placeOf(node: Node, sliceAnchor?: Node): Place | undefined {
    const inner = unwrapParens(node);
    if (inner.kind === SyntaxKind.SatisfiesExpression) {
      return this.placeOf((inner as ts.SatisfiesExpression).expression, sliceAnchor);
    }
    if (inner.kind === SyntaxKind.Identifier) {
      const id = inner as ts.Identifier;
      const local = this.lookupLocal(id.text);
      return local ? { local, idNode: id, path: [], slice: false } : undefined;
    }
    if (inner.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = inner as ts.PropertyAccessExpression;
      const base = this.placeOf(pa.expression, sliceAnchor);
      return base ? { ...base, path: [...base.path, pa.name.text] } : undefined;
    }
    const tb = this.tempBorrowCallInfo(inner);
    if (tb) {
      if (tb.kind === "slice") {
        const anchor = sliceAnchor ?? tb.pa.name;
        const base = this.placeOf(tb.pa.expression, anchor);
        return base ? { ...base, slice: true, sliceAnchor: anchor } : undefined;
      }
      if (tb.kind === "resourceBorrow") {
        return this.placeOf(tb.pa.expression, sliceAnchor);
      }
    }
    return undefined;
  }

  private walkPlace(node: Node): void {
    const inner = unwrapParens(node);
    if (inner.kind === SyntaxKind.SatisfiesExpression) {
      this.walkPlace((inner as ts.SatisfiesExpression).expression);
      return;
    }
    if (inner.kind === SyntaxKind.Identifier) {
      this.walkIdent(inner as ts.Identifier, "read");
      return;
    }
    if (inner.kind === SyntaxKind.PropertyAccessExpression) {
      this.walkPlace((inner as ts.PropertyAccessExpression).expression);
      return;
    }
    const tb = this.tempBorrowCallInfo(inner);
    if (tb) {
      this.walkPlace(tb.pa.expression);
      for (const arg of tb.call.arguments) this.walkExpr(arg, "read");
      return;
    }
    this.walkExpr(inner, "read");
  }

  private useCheck(id: ts.Identifier, local: LocalSlot): void {
    const movedAt = this.state?.get(local.id);
    if (!movedAt) return;
    this.emit("E3001", id, `Use of moved value '${local.name}'`, {
      variable: local.name,
      movedAt: posData(this.bodySf, movedAt),
    });
  }

  private emitExclusive(node: Node, local: LocalSlot, conflictNode?: Node, enclosing = false): void {
    if (this.reportedE3005.has(node)) return;
    this.reportedE3005.add(node);
    const msg = enclosing
      ? `'${local.name}' conflicts with an enclosing borrow or assignment`
      : `'${local.name}' is borrowed/used mutably in another argument of this call`;
    this.emit("E3005", node, msg, {
      variable: local.name,
      ...(conflictNode ? { conflictAt: posData(this.bodySf, conflictNode) } : {}),
    });
  }

  private markMoved(id: ts.Identifier, local: LocalSlot): void {
    if (!this.state) return;
    const activeHit = this.active.find((a) => a.local.id === local.id);
    if (activeHit?.base) {
      this.emit(
        "E3001",
        activeHit.node,
        `'${local.name}' is moved while this access to it is being evaluated`,
        { variable: local.name, movedAt: posData(this.bodySf, id) },
      );
    } else if (activeHit) {
      this.emitExclusive(id, local, activeHit.node);
    }
    this.state.set(local.id, id);
    for (const f of this.frames) {
      if (f.loop && f.depth > local.declLoopDepth) {
        f.moves.push({ local, node: id });
      }
    }
  }

  private walkIdent(id: ts.Identifier, ctx: ExprCtx): void {
    const local = this.lookupLocal(id.text);
    if (!local) return;
    const alreadyMoved = this.state?.get(local.id) !== undefined;
    this.useCheck(id, local);
    if (
      this.inEnsuresPred &&
      this.contractScopeStart !== undefined &&
      local.scopeDepth < this.contractScopeStart &&
      isOwnedStrictType(local.type) &&
      local.borrow === undefined &&
      !alreadyMoved
    ) {
      this.ensuresOuterRefs.push({ local, id });
    }
    if (ctx === "read") return;
    if (local.type.k === "resource") {
      this.emit(
        "E3004",
        id,
        `Resource '${local.name}' cannot be moved, returned, or stored; call '.borrow()', '.get()', or '.take()'`,
        { variable: local.name, kind: "resource-escape" },
      );
      return;
    }
    if (this.effectiveBorrow(local) !== undefined || local.type.k === "slice") {
      this.emit(
        "E3004",
        id,
        `Borrowed value '${local.name}' cannot be stored, returned, or passed by value`,
        { variable: local.name, kind: "borrow-escape" },
      );
      return;
    }
    if (!isOwnedStrictType(local.type)) return;
    this.markMoved(id, local);
  }

  private isPtrBorrowChain(node: Node): boolean {
    const inner = unwrapParens(node);
    const tb = this.tempBorrowCallInfo(inner);
    if (tb) {
      if (tb.kind === "ptrSlice" || tb.kind === "ptrBorrow") return true;
      if (tb.kind === "slice") return this.isPtrBorrowChain(tb.pa.expression);
      return false;
    }
    if (inner.kind === SyntaxKind.PropertyAccessExpression) {
      return this.isPtrBorrowChain((inner as ts.PropertyAccessExpression).expression);
    }
    return false;
  }

  private walkBorrow(
    expr: Node,
    mode: BorrowMode,
    uses: CallUse[],
    memberNode?: ts.Identifier,
    argIndex = -1,
  ): void {
    const inner = unwrapParens(expr);
    const place = this.placeOf(inner);
    if (!place) {
      if (this.isPtrBorrowChain(inner)) {
        if (mode === "mut" && this.isReadOnly(inner)) {
          this.emit(
            "E3006",
            memberNode ?? inner,
            "Cannot mutate or pass as 'Mut' through a 'ConstPtr' borrow",
            { kind: "readonly-ref" },
          );
        }
        this.walkPlace(inner);
        return;
      }
      if (!memberNode || mode === "mut" || isBorrowStrictType(this.exprType(inner))) {
        this.emit(
          "E3008",
          inner,
          memberNode
            ? "A mutable or borrowed method receiver must be a local variable, field path, or 'v.borrowSlice(start, end)'"
            : "A borrowed argument must be a local variable, field path, or 'v.borrowSlice(start, end)'",
          { kind: "invalid-borrow-place" },
        );
      }
      if (mode === "mut" && this.isReadOnly(inner)) {
        this.emit("E3006", memberNode ?? inner, "Cannot mutate through a 'Ref<T>' borrow", {
          kind: "readonly-ref",
        });
      }
      const branchPlaces: { readonly node: Node; readonly place: Place }[] = [];
      const collectBranchPlaces = (
        n: Node,
        pathSuffix: readonly string[] = [],
        sliceFlag = false,
        sliceAnchor?: Node,
      ): void => {
        const u = unwrapParens(n);
        if (u.kind === SyntaxKind.ConditionalExpression) {
          const ce = u as ts.ConditionalExpression;
          collectBranchPlaces(ce.whenTrue, pathSuffix, sliceFlag, sliceAnchor);
          collectBranchPlaces(ce.whenFalse, pathSuffix, sliceFlag, sliceAnchor);
          return;
        }
        if (u.kind === SyntaxKind.SatisfiesExpression) {
          collectBranchPlaces((u as ts.SatisfiesExpression).expression, pathSuffix, sliceFlag, sliceAnchor);
          return;
        }
        if (u.kind === SyntaxKind.PropertyAccessExpression) {
          const pa = u as ts.PropertyAccessExpression;
          collectBranchPlaces(pa.expression, [pa.name.text, ...pathSuffix], sliceFlag, sliceAnchor);
          return;
        }
        const tb = this.tempBorrowCallInfo(u);
        if (tb && (tb.kind === "slice" || tb.kind === "resourceBorrow")) {
          const nextSlice = sliceFlag || tb.kind === "slice";
          const nextAnchor = tb.kind === "slice" ? (sliceAnchor ?? tb.pa.name) : sliceAnchor;
          collectBranchPlaces(tb.pa.expression, pathSuffix, nextSlice, nextAnchor);
          return;
        }
        const bp = this.placeOf(u, sliceAnchor);
        if (bp) {
          branchPlaces.push({
            node: u,
            place: {
              ...bp,
              path: pathSuffix.length > 0 ? [...bp.path, ...pathSuffix] : bp.path,
              slice: bp.slice || sliceFlag,
              ...(bp.sliceAnchor ?? sliceAnchor ? { sliceAnchor: bp.sliceAnchor ?? sliceAnchor } : {}),
            },
          });
        }
      };
      collectBranchPlaces(inner);
      const activeSnap = this.active.length;
      for (const { node: bNode, place: bp } of branchPlaces) {
        const conflictIdx = this.active.findIndex(
          (a, i) =>
            i < activeSnap &&
            a.local.id === bp.local.id &&
            pathsOverlap(a.path, bp.path) &&
            (mode === "mut" || (i >= this.callMark && a.mode === "mut")) &&
            !(i >= this.callMark && a.slice && bp.slice),
        );
        if (conflictIdx >= 0) {
          this.emitExclusive(bNode, bp.local, this.active[conflictIdx]!.node, conflictIdx < this.callMark);
        }
        if (mode === "mut" && (this.effectiveBorrow(bp.local) === "ref" || this.isReadOnly(bNode))) {
          this.emit(
            "E3006",
            memberNode ?? bNode,
            `'${bp.local.name}' is borrowed as 'Ref' and cannot be passed as 'Mut' or mutated`,
            { variable: bp.local.name, kind: "readonly-ref" },
          );
        }
      }
      this.walkPlace(inner);
      for (const { node: bNode, place: bp } of branchPlaces) {
        this.active.push({
          local: bp.local,
          mode,
          node: bNode,
          base: false,
          path: bp.path,
          slice: bp.slice,
        });
        uses.push({
          local: bp.local,
          mode,
          node: bNode,
          path: bp.path,
          slice: bp.slice,
          argIndex,
          ...(bp.sliceAnchor ? { sliceAnchor: bp.sliceAnchor } : {}),
        });
      }
      return;
    }

    // Check active borrows:
    // - Within the same call (i >= callMark): either side `mut` conflicts unless BOTH are `slice` args (deferred to T013).
    // - Against an enclosing call/assignment (i < callMark): only an inner `mut` conflicts (so `v.set(i, v.get(j))` is allowed!).
    const conflictIdx = this.active.findIndex(
      (a, i) =>
        a.local.id === place.local.id &&
        pathsOverlap(a.path, place.path) &&
        (mode === "mut" || (i >= this.callMark && a.mode === "mut")) &&
        !(i >= this.callMark && a.slice && place.slice),
    );
    if (conflictIdx >= 0) {
      this.emitExclusive(inner, place.local, this.active[conflictIdx]!.node, conflictIdx < this.callMark);
    }

    this.active.push({
      local: place.local,
      mode,
      node: inner,
      base: false,
      path: place.path,
      slice: place.slice,
    });
    this.walkPlace(inner);

    if (mode === "mut" && (this.effectiveBorrow(place.local) === "ref" || this.isReadOnly(inner))) {
      this.emit(
        "E3006",
        memberNode ?? inner,
        `'${place.local.name}' is borrowed as 'Ref' and cannot be passed as 'Mut' or mutated`,
        { variable: place.local.name, kind: "readonly-ref" },
      );
    }

    uses.push({
      local: place.local,
      mode,
      node: inner,
      path: place.path,
      slice: place.slice,
      argIndex,
      ...(place.sliceAnchor ? { sliceAnchor: place.sliceAnchor } : {}),
    });
  }

  private walkAssignLhs(lhs: Node): void {
    const inner = unwrapParens(lhs);
    if (inner.kind === SyntaxKind.Identifier) {
      const id = inner as ts.Identifier;
      const local = this.lookupLocal(id.text);
      if (local) this.useCheck(id, local);
      return;
    }
    if (inner.kind !== SyntaxKind.PropertyAccessExpression) {
      this.walkExpr(inner, "read");
      return;
    }
    const pa = inner as ts.PropertyAccessExpression;
    const tb = this.tempBorrowCallInfo(pa.expression);
    if (tb && (tb.kind === "slice" || tb.kind === "ptrSlice")) {
      this.emit(
        "E3004",
        tb.pa.name,
        `'${tb.method}' can only be used as a borrowed argument or method receiver`,
        { kind: "borrow-temp-position" },
      );
    }
    const root = this.placeOf(pa.expression);
    if (!root && !this.isPtrBorrowChain(pa.expression) && this.exprType(pa.expression).k !== "error") {
      this.emit(
        "E3008",
        pa.expression,
        "Field assignment target must be a local variable, field path, or pointer/resource borrow",
        { kind: "invalid-borrow-place" },
      );
    }
    this.walkPlace(pa.expression);
    const target = this.placeOf(pa);
    if (root) {
      const conflict = this.active.find(
        (a) => a.local.id === root.local.id && (!target || pathsOverlap(a.path, target.path)),
      );
      if (conflict) this.emitExclusive(pa, root.local, conflict.node, true);
      this.active.push({
        local: root.local,
        mode: "mut",
        node: root.idNode,
        base: true,
        path: target?.path ?? root.path,
        slice: false,
      });
    }
    if ((!tb || tb.kind === "ptrBorrow" || tb.kind === "resourceBorrow") && this.isReadOnly(pa.expression)) {
      this.emit(
        "E3006",
        pa,
        root
          ? `Cannot mutate field '${pa.name.text}' through 'Ref' borrow '${root.local.name}'`
          : `Cannot mutate field '${pa.name.text}' through a 'Ref' borrow`,
        { ...(root ? { variable: root.local.name } : {}), kind: "readonly-ref" },
      );
    }
  }

  private walkBinary(bin: ts.BinaryExpression, ctx: ExprCtx): void {
    const op = bin.operatorToken.kind;

    if (op === SyntaxKind.EqualsToken) {
      const lhs = unwrapParens(bin.left);
      if (lhs.kind === SyntaxKind.Identifier) {
        const id = lhs as ts.Identifier;
        const local = this.lookupLocal(id.text);
        this.walkExpr(bin.right, "move");
        if (!local) return;
        if (this.effectiveBorrow(local) !== undefined) {
          this.emit(
            "E3004",
            id,
            `Borrow parameter '${local.name}' cannot be reassigned`,
            { variable: local.name, kind: "reassign-borrow" },
          );
          return;
        }
        const conflict = this.active.find((a) => a.local.id === local.id);
        if (conflict) this.emitExclusive(id, local, conflict.node, true);
        // Reassigning a `let` binding restores it as usable (live).
        this.state?.delete(local.id);
        if (ctx === "move") this.walkIdent(id, "move");
        return;
      }
      const mark = this.active.length;
      this.walkAssignLhs(lhs);
      this.walkExpr(bin.right, "move");
      this.active.length = mark;
      if (ctx === "move" && lhs.kind === SyntaxKind.PropertyAccessExpression && isOwnedStrictType(this.exprType(lhs))) {
        const pa = lhs as ts.PropertyAccessExpression;
        const basePlace = this.placeOf(pa.expression);
        const baseBorrow = basePlace ? this.effectiveBorrow(basePlace.local) : undefined;
        if (baseBorrow !== undefined) {
          this.emit(
            "E3004",
            pa,
            `Cannot move owned field '${pa.name.text}' out of a '${baseBorrow === "ref" ? "Ref" : "Mut"}' borrow`,
            { field: pa.name.text, kind: "move-out-of-borrow" },
          );
        } else {
          this.emit(
            "E3003",
            pa,
            `Cannot partially move owned field '${pa.name.text}' out of struct; borrow with 'Ref<T>'/'Mut<T>' or move the whole struct`,
            { field: pa.name.text },
          );
        }
      }
      return;
    }

    if (
      op === SyntaxKind.QuestionQuestionEqualsToken ||
      op === SyntaxKind.AmpersandAmpersandEqualsToken ||
      op === SyntaxKind.BarBarEqualsToken
    ) {
      const logical = op !== SyntaxKind.QuestionQuestionEqualsToken;
      const lhs = unwrapParens(bin.left);
      if (lhs.kind === SyntaxKind.Identifier) {
        const id = lhs as ts.Identifier;
        const local = this.lookupLocal(id.text);
        if (local) {
          this.useCheck(id, local);
          if (this.effectiveBorrow(local) !== undefined) {
            this.emit("E3004", id, `Borrow parameter '${local.name}' cannot be reassigned`, {
              variable: local.name,
              kind: "reassign-borrow",
            });
          } else {
            const conflict = this.active.find((a) => a.local.id === local.id);
            if (conflict) this.emitExclusive(id, local, conflict.node, true);
          }
        }
        const s0 = copyState(this.state);
        this.walkExpr(bin.right, logical ? "read" : "move");
        if (local && !logical && this.effectiveBorrow(local) === undefined) {
          this.state?.delete(local.id);
        }
        this.state = joinState(s0, this.state);
        if (ctx === "move" && local && !logical) this.walkIdent(id, "move");
        return;
      }
      const mark = this.active.length;
      this.walkAssignLhs(lhs);
      const s0 = copyState(this.state);
      this.walkExpr(bin.right, logical ? "read" : "move");
      this.state = joinState(s0, this.state);
      this.active.length = mark;
      return;
    }

    if (
      op === SyntaxKind.AmpersandAmpersandToken ||
      op === SyntaxKind.BarBarToken ||
      op === SyntaxKind.QuestionQuestionToken
    ) {
      const innerCtx: ExprCtx =
        op === SyntaxKind.QuestionQuestionToken
          ? isOwnedStrictType(this.exprType(bin)) || isOwnedStrictType(this.exprType(bin.left))
            ? "move"
            : ctx
          : "read";
      this.walkExpr(bin.left, innerCtx);
      const s0 = copyState(this.state);
      this.walkExpr(bin.right, innerCtx);
      this.state = joinState(s0, this.state);
      return;
    }

    if (op >= SyntaxKind.FirstCompoundAssignment && op <= SyntaxKind.LastCompoundAssignment) {
      const mark = this.active.length;
      this.walkAssignLhs(bin.left);
      this.walkExpr(bin.right, "read");
      this.active.length = mark;
      return;
    }

    this.walkExpr(bin.left, "read");
    this.walkExpr(bin.right, "read");
  }

  private walkCall(call: ts.CallExpression): void {
    const callee = unwrapParens(call.expression);

    // 1. Temporary borrow-producing call (`v.borrowSlice`, `arena.view`, `ptr.slice`, `ptr.borrow`, `res.borrow`) outside a valid borrow position -> E3004.
    const tb = this.tempBorrowCallInfo(call);
    if (tb) {
      this.emit(
        "E3004",
        tb.pa.name,
        `'${tb.method}' produces a temporary borrow and can only be used as a borrowed argument or method receiver`,
        { kind: "borrow-temp-position" },
      );
      this.walkPlace(tb.pa.expression);
      for (const a of call.arguments) this.walkExpr(a, "read");
      return;
    }

    // 1b. Direct C FFI call (`c_fn(...)` / `cCallRt(...)`) or `cfn(fn)`
    if (this.body.cfnTargets.has(call)) return;
    if (this.body.cFnCallTargets.has(call)) {
      for (const a of call.arguments) this.walkExpr(a, "read");
      return;
    }

    // 2. `@triad/core` functions: `requires`, `invariant`, `ensures`, `panic`, casts, arith primitives.
    const coreName =
      callee.kind === SyntaxKind.Identifier || callee.kind === SyntaxKind.PropertyAccessExpression
        ? this.ctx.resolveCoreName(callee)
        : undefined;
    if (coreName) {
      if (coreName === "ensures") {
        // Ensures predicate runs read-only on return value; do not mutate outer move state.
        const saved = copyState(this.state);
        const pred = call.arguments[0];
        if (pred) this.walkEnsuresPred(pred);
        this.state = saved;
        return;
      }
      if (coreName === "requires" || coreName === "invariant") {
        const saved = copyState(this.state);
        const prevContractScope = this.contractScopeStart;
        this.contractScopeStart = this.scopes.length;
        try {
          for (const a of call.arguments) this.walkExpr(a, "read");
        } finally {
          this.contractScopeStart = prevContractScope;
          this.state = saved;
        }
        return;
      }
      for (const a of call.arguments) this.walkExpr(a, "read");
      if (coreName === "panic") this.state = null;
      return;
    }

    // 3. `@triad/core` static constructors: `OwnedStruct.create`, `Result.ok`, `Result.err`, `Vec.create/filled`, `Pool.create`, `Arena.create`.
    if (callee.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = callee as ts.PropertyAccessExpression;
      const recv = unwrapParens(pa.expression);
      const coreRecv =
        recv.kind === SyntaxKind.Identifier || recv.kind === SyntaxKind.PropertyAccessExpression
          ? this.ctx.resolveCoreName(recv)
          : undefined;
      if (coreRecv === "OwnedStruct" && pa.name.text === "create") {
        for (const a of call.arguments) this.walkExpr(a, "move");
        return;
      }
      if (coreRecv === "Result" && (pa.name.text === "ok" || pa.name.text === "err")) {
        for (const a of call.arguments) this.walkExpr(a, "move");
        return;
      }
      if (coreRecv === "Ptr" && pa.name.text === "box") {
        if (call.arguments[0]) this.walkExpr(call.arguments[0], "read");
        if (call.arguments[1]) this.walkExpr(call.arguments[1], "move");
        return;
      }
      if (coreRecv === "Resource" && (pa.name.text === "own" || pa.name.text === "ownWith")) {
        if (call.arguments[0]) this.walkExpr(call.arguments[0], "move");
        if (pa.name.text === "ownWith" && call.arguments[1]) this.walkExpr(call.arguments[1], "read");
        return;
      }
      if (coreRecv === "Vec" || coreRecv === "Pool" || coreRecv === "Arena" || coreRecv === "Ptr" || coreRecv === "CHandle") {
        for (const a of call.arguments) this.walkExpr(a, "read");
        return;
      }
    }

    const uses: CallUse[] = [];
    const mark = this.active.length;
    const outerCallMark = this.callMark;
    this.callMark = mark;

    try {
      const target = this.body.callTargets.get(call);
      if (target) {
        // User strict/rt function call
        for (let i = 0; i < call.arguments.length; i++) {
          const arg = call.arguments[i]!;
          const pTy = target.concreteParams[i]?.type;
          const bMode = pTy ? borrowModeOf(pTy) : undefined;
          if (bMode) {
            this.walkBorrow(arg, bMode, uses, undefined, i);
          } else {
            const innerArg = unwrapParens(arg);
            if (innerArg.kind === SyntaxKind.Identifier) {
              const id = innerArg as ts.Identifier;
              const local = this.lookupLocal(id.text);
              const wasMoved = local ? this.state?.get(local.id) : undefined;
              this.walkExpr(arg, "move");
              if (local && !wasMoved && this.state?.get(local.id) === id) {
                uses.push({
                  local,
                  mode: "move",
                  node: id,
                  path: [],
                  slice: false,
                  argIndex: i,
                });
              }
            } else {
              this.walkExpr(arg, "move");
            }
          }
        }
      } else if (callee.kind === SyntaxKind.PropertyAccessExpression) {
        // Container method call or Math/Number
        const pa = callee as ts.PropertyAccessExpression;
        const recvNode = unwrapParens(pa.expression);
        const recvTy = unwrapBorrow(this.exprType(recvNode));
        const method = pa.name.text;
        const isMutMethod = MUT_CONTAINER_METHODS.get(recvTy.k)?.has(method) ?? false;
        const isRefMethod = REF_CONTAINER_METHODS.get(recvTy.k)?.has(method) ?? false;
        const hasRefArg0 = REF_ARG0_CONTAINER_METHODS.get(recvTy.k)?.has(method) ?? false;
        if (recvTy.k === "resource" && method === "take") {
          if (recvNode.kind === SyntaxKind.Identifier) {
            const id = recvNode as ts.Identifier;
            const local = this.lookupLocal(id.text);
            if (local) {
              this.useCheck(id, local);
              this.markMoved(id, local);
            }
          } else {
            this.walkExpr(recvNode, "read");
          }
        } else if (isMutMethod) {
          this.walkBorrow(recvNode, "mut", uses, pa.name as ts.Identifier);
        } else if (isRefMethod) {
          this.walkBorrow(recvNode, "ref", uses, pa.name as ts.Identifier);
        } else {
          this.walkExpr(recvNode, "read");
        }
        for (let i = 0; i < call.arguments.length; i++) {
          const a = call.arguments[i]!;
          if (i === 0 && hasRefArg0) {
            this.walkBorrow(a, "ref", uses, undefined, 0);
          } else {
            this.walkExpr(a, "read");
          }
        }
      } else {
        this.walkExpr(callee, "read");
        for (const a of call.arguments) this.walkExpr(a, "move");
      }

      // Pairwise conflict check within the same call (E3005) & T013 slice overlap group recording.
      for (let j = 0; j < uses.length; j++) {
        const u = uses[j]!;
        const conflict = uses
          .slice(0, j)
          .find(
            (w) =>
              w.local.id === u.local.id &&
              w.argIndex !== u.argIndex &&
              (w.mode !== "ref" || u.mode !== "ref") &&
              !(w.slice && u.slice) &&
              pathsOverlap(w.path, u.path),
          );
        if (conflict) {
          this.emitExclusive(u.node, u.local, conflict.node);
        }
      }

      // T013: group same-root + same-field-path slice arguments where >= 2 args and at least one is Mut.
      const groups = collectSliceOverlapGroups(uses, (u) => u.local.id);
      if (groups.length > 0) {
        this.body.sliceGroups.set(call, groups);
      }
    } finally {
      this.active.length = mark;
      this.callMark = outerCallMark;
    }

    if (this.exprType(call).k === "never") {
      this.state = null;
    }
  }

  private walkEnsuresPred(pred: Node): void {
    const inner = unwrapParens(pred);
    const prevContractScope = this.contractScopeStart;
    const prevInEnsures = this.inEnsuresPred;
    this.contractScopeStart = this.scopes.length;
    this.inEnsuresPred = true;
    const retBorrow: BorrowMode | undefined = isOwnedStrictType(this.body.ret) ? "ref" : undefined;
    try {
      if (inner.kind === SyntaxKind.ArrowFunction) {
        const af = inner as ts.ArrowFunction;
        this.pushScope();
        const p0 = af.parameters[0];
        if (p0 && p0.name.kind === SyntaxKind.Identifier) {
          this.declareLocal((p0.name as ts.Identifier).text, this.body.ret, retBorrow);
        }
        if (af.body.kind === SyntaxKind.Block) {
          this.walkStmts((af.body as ts.Block).statements);
        } else {
          this.walkExpr(af.body, "read");
        }
        this.popScope();
        return;
      }
      if (inner.kind === SyntaxKind.FunctionExpression) {
        const fe = inner as ts.FunctionExpression;
        this.pushScope();
        const p0 = fe.parameters[0];
        if (p0 && p0.name.kind === SyntaxKind.Identifier) {
          this.declareLocal((p0.name as ts.Identifier).text, this.body.ret, retBorrow);
        }
        this.walkStmts(fe.body.statements);
        this.popScope();
        return;
      }
      this.walkExpr(inner, "read");
    } finally {
      this.contractScopeStart = prevContractScope;
      this.inEnsuresPred = prevInEnsures;
    }
  }

  private walkExpr(node: Node, ctx: ExprCtx): void {
    const inner = unwrapParens(node);
    switch (inner.kind) {
      case SyntaxKind.Identifier:
        this.walkIdent(inner as ts.Identifier, ctx);
        return;
      case SyntaxKind.PropertyAccessExpression: {
        const pa = inner as ts.PropertyAccessExpression;
        const baseTy = this.exprType(pa.expression);
        const propTy = this.exprType(pa);
        const resBranch = isResultBranchRecord(baseTy);
        const isResultExtract =
          ctx === "move" &&
          resBranch !== undefined &&
          isOwnedStrictType(propTy) &&
          ((resBranch === "ok" && pa.name.text === "value") ||
            (resBranch === "err" && pa.name.text === "error"));
        if (isResultExtract) {
          const basePlace = this.placeOf(pa.expression);
          const baseBorrow = basePlace ? this.effectiveBorrow(basePlace.local) : undefined;
          if (baseBorrow !== undefined) {
            this.emit(
              "E3004",
              pa,
              `Cannot move owned Result payload '.${pa.name.text}' out of a '${baseBorrow === "ref" ? "Ref" : "Mut"}' borrow`,
              { field: pa.name.text, kind: "move-out-of-borrow" },
            );
            this.walkPlace(pa.expression);
          } else {
            this.walkExpr(pa.expression, "move");
          }
          return;
        }
        // `.length` / `.capacity` / `.remaining` / struct fields on a temporary borrow call (e.g. `v.borrowSlice(0, 2).length`, `r.borrow().x`, `p.borrow().x`) is a valid receiver!
        const tb = this.tempBorrowCallInfo(pa.expression);
        if (tb) {
          const mark = this.active.length;
          const basePlace = this.placeOf(pa.expression);
          if (basePlace) {
            this.active.push({
              local: basePlace.local,
              mode: "ref",
              node: unwrapParens(pa.expression),
              base: false,
              path: basePlace.path,
              slice: tb.kind === "slice",
            });
          }
          this.walkPlace(pa.expression);
          this.active.length = mark;
        } else {
          this.walkExpr(pa.expression, "read");
        }
        if (ctx === "move" && isOwnedStrictType(propTy)) {
          const basePlace = this.placeOf(pa.expression);
          const baseBorrow = basePlace ? this.effectiveBorrow(basePlace.local) : undefined;
          if (baseBorrow !== undefined) {
            this.emit(
              "E3004",
              pa,
              `Cannot move owned field '${pa.name.text}' out of a '${baseBorrow === "ref" ? "Ref" : "Mut"}' borrow`,
              { field: pa.name.text, kind: "move-out-of-borrow" },
            );
          } else {
            this.emit(
              "E3003",
              pa,
              `Cannot partially move owned field '${pa.name.text}' out of struct; borrow with 'Ref<T>'/'Mut<T>' or move the whole struct`,
              { field: pa.name.text },
            );
          }
        }
        return;
      }
      case SyntaxKind.CallExpression:
        this.walkCall(inner as ts.CallExpression);
        return;
      case SyntaxKind.BinaryExpression:
        this.walkBinary(inner as ts.BinaryExpression, ctx);
        return;
      case SyntaxKind.ConditionalExpression: {
        const ce = inner as ts.ConditionalExpression;
        this.walkExpr(ce.condition, "read");
        const branchCtx: ExprCtx = isOwnedStrictType(this.exprType(ce)) ? "move" : ctx;
        const s0 = copyState(this.state);
        this.walkExpr(ce.whenTrue, branchCtx);
        const afterTrue = this.state;
        this.state = s0;
        this.walkExpr(ce.whenFalse, branchCtx);
        this.state = joinState(afterTrue, this.state);
        return;
      }
      case SyntaxKind.PrefixUnaryExpression: {
        const un = inner as ts.PrefixUnaryExpression;
        if (un.operator === SyntaxKind.PlusPlusToken || un.operator === SyntaxKind.MinusMinusToken) {
          const mark = this.active.length;
          this.walkAssignLhs(un.operand);
          this.active.length = mark;
        } else {
          this.walkExpr(un.operand, "read");
        }
        return;
      }
      case SyntaxKind.PostfixUnaryExpression: {
        const un = inner as ts.PostfixUnaryExpression;
        const mark = this.active.length;
        this.walkAssignLhs(un.operand);
        this.active.length = mark;
        return;
      }
      case SyntaxKind.VoidExpression:
        this.walkExpr((inner as ts.VoidExpression).expression, "read");
        return;
      case SyntaxKind.SatisfiesExpression:
        this.walkExpr((inner as ts.SatisfiesExpression).expression, ctx);
        return;
      case SyntaxKind.ObjectLiteralExpression: {
        const ol = inner as ts.ObjectLiteralExpression;
        for (const prop of ol.properties) {
          if (prop.kind === SyntaxKind.PropertyAssignment) {
            this.walkExpr((prop as ts.PropertyAssignment).initializer, "move");
          } else if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
            this.walkIdent((prop as ts.ShorthandPropertyAssignment).name as ts.Identifier, "move");
          }
        }
        return;
      }
      default:
        return;
    }
  }
}

/** Runs Task 2A-2 ownership, borrowing, and T013 slice overlap checks across all checked strict/rt bodies. */
export function runStrictOwnershipChecks(ctx: StrictCheckContext): void {
  const checked = new Set<string>();
  const runBody = (body: CheckedFnBody): void => {
    if (checked.has(body.key)) return;
    checked.add(body.key);
    const prevTop = ctx.activeCheckedTopFn;
    if (getSourceFileOf(body.fnDecl) === ctx.sf) {
      ctx.activeCheckedTopFn = body.fnDecl;
    }
    try {
      new StrictOwnershipChecker(ctx, body).run();
    } finally {
      ctx.activeCheckedTopFn = prevTop;
    }
  };

  for (const body of ctx.checkedBodies) runBody(body);
  for (const body of ctx.templateBodies) runBody(body);
}
