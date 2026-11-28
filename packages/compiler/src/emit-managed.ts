// Pure managed-layer TS -> ESM JS source rewriter (contracts, panic, test/Test positions,
// strict/rt bridge calls, and runtime T013 slice-overlap checks).
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { transformSync } from "esbuild";
import {
  FUNCTION_LIKE_SCOPE_KINDS,
  forEachBoundIdentifier,
  isAsyncFn,
  unwrapParens,
} from "./ast-utils.ts";
import {
  createCorePrimitiveResolver,
  extractLeadingRequiresCalls,
  type ForAllCallInfo,
} from "./contracts.ts";
import { emitGenDesc, resolveGenDescFromTypeNode } from "./gendesc.ts";
import type { IrModule } from "./ir.ts";
import {
  getFunctionDeclLayer,
  type SliceOverlapGroup,
  type StrictCheckResult,
} from "./strict-context.ts";
import { hasRawPtrStrictType } from "./strict-types.ts";
import {
  NodeFlags,
  SyntaxKind,
  resolveTriadCoreEntry,
  resolveTriadCoreInternalEntry,
  safeRealpath,
  type Node,
  type SourceFile,
  type TsProjectHost,
  type Type,
  type ts,
} from "./ts-host.ts";
import { getTypeAnalyzer, type TriadCorePrimitive } from "./type-analysis.ts";

export interface EmitManagedNativeBridge {
  /** Module specifier/URL for the synthesized `__triad_native.mjs` ESM bridge module. */
  readonly specifier: string;
  /** 1-TU lowered IR module (provides `fileExports` and `irNameByKey` for monomorphic and generic strict/rt targets). */
  readonly ir: IrModule;
  /** Per-file strict check result for this source file (provides `managedCallTargets` and `managedSliceGroups`). */
  readonly strict?: StrictCheckResult;
  /** When true (C backend), inserts external trap-bus checks at `await`, `for await`, and `await using` boundaries. */
  readonly checkTrapBus?: boolean;
  /** When true (browser non-ALS builds), captures & restores the active load context across `await`/`catch`/`finally`. */
  readonly preserveAsyncCtx?: boolean;
}

export interface EmitManagedOptions {
  /** Include top-level `test(...)` calls with file info (true for `triad test`, false for normal output). */
  readonly includeTests?: boolean;
  /** File path string embedded in runtime `Pos` and `test(..., file)` metadata. */
  readonly displayFile?: string;
  /** Module specifier/URL for `@triad/core` (defaults to project `node_modules/@triad/core` or bundled fallback). */
  readonly coreSpecifier?: string;
  /** Module specifier/URL for `@triad/core/internal` (defaults to project `node_modules/@triad/core/internal` or bundled fallback). */
  readonly coreInternalSpecifier?: string;
  /** Optional hook to rewrite import/export module specifiers. */
  readonly resolveImport?: (specifier: string, fromFile: string) => string | undefined;
  /** Sourcemap generation mode passed to esbuild (defaults to `true`, producing `.map`). */
  readonly sourcemap?: boolean | "inline" | "external";
  /** Optional 1-TU native bridge (replaces strict/rt declarations, rewrites generic calls, and inserts runtime T013 checks). */
  readonly native?: EmitManagedNativeBridge;
  /** Top-level managed function names in this file used as `Spawn.isolate` entry points (exported & registered statically). */
  readonly isolateEntryNames?: ReadonlySet<string>;
  /** Optional deterministic ID prefix for `registerIsolateEntry` (avoids collisions across files in bundled builds). */
  readonly isolatePrefix?: string;
  /** Optional pre-resolved `t.forAll(...)` call metadata from `overlay.ts` / `contracts.ts`. */
  readonly forAllCalls?: ReadonlyMap<ts.CallExpression, ForAllCallInfo>;
}

export interface EmitManagedResult {
  readonly code: string;
  readonly map?: string;
}

const TEST_METHOD_ARITY = new Map<string, readonly [number, number]>([
  ["ok", [1, 1]],
  ["eq", [2, 2]],
  ["eqSlice", [2, 2]],
  ["traps", [2, 2]],
  ["trapsAsync", [2, 2]],
  ["withAllocBudget", [2, 2]],
  ["ffi", [0, 0]],
  ["spawn", [0, 0]],
  ["forAll", [1, 2]],
]);

const LOOP_KINDS = new Set<SyntaxKind>([
  SyntaxKind.WhileStatement,
  SyntaxKind.DoStatement,
  SyntaxKind.ForStatement,
  SyntaxKind.ForOfStatement,
  SyntaxKind.ForInStatement,
]);

function pickUniquePrefix(text: string, base = "__triad_rt"): string {
  if (!text.includes(base)) return base;
  let i = 1;
  while (text.includes(`${base}_${i}`)) i++;
  return `${base}_${i}`;
}

function exprReferencesAnyName(node: Node, names: ReadonlySet<string>): boolean {
  if (names.size === 0) return false;
  let found = false;
  const walk = (n: Node): void => {
    if (found) return;
    if (n.kind === SyntaxKind.Identifier) {
      const id = n as ts.Identifier;
      const p = id.parent;
      const isMemberName =
        (p?.kind === SyntaxKind.PropertyAccessExpression &&
          (p as ts.PropertyAccessExpression).name === id) ||
        (p?.kind === SyntaxKind.PropertyAssignment && (p as ts.PropertyAssignment).name === id);
      if (!isMemberName && names.has(id.text)) {
        found = true;
        return;
      }
    }
    n.forEachChild(walk);
  };
  walk(node);
  return found;
}

function escapeTemplateLineTerminators(s: string): string {
  return s.replace(/(\\*)(?:\r\n|\r|\n|\u2028|\u2029)/g, (match, slashes: string) => {
    if (slashes.length % 2 === 1) return slashes.slice(0, -1);
    const nl = match.slice(slashes.length);
    if (nl === "\u2028") return `${slashes}\\u2028`;
    if (nl === "\u2029") return `${slashes}\\u2029`;
    return `${slashes}\\n`;
  });
}

// shortcut: fallback flattener for expressions esbuild cannot parse standalone (e.g. `super` / `this.#priv`) does not handle simultaneous multiline template literals or `//` inside strings.
function flattenExprToSingleLine(rendered: string): string {
  if (!/[\r\n\u2028\u2029]/.test(rendered)) return rendered;
  try {
    const min = transformSync(`(${rendered});`, {
      loader: "ts",
      minifyWhitespace: true,
      legalComments: "none",
      target: "es2024",
    }).code.trim();
    const stripped = min.endsWith(";") ? min.slice(0, -1) : min;
    return /[\r\n\u2028\u2029]/.test(stripped) ? escapeTemplateLineTerminators(stripped) : stripped;
  } catch {
    return rendered
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/\/\/[^\r\n\u2028\u2029]*/g, " ")
      .replace(/[\r\n\u2028\u2029]+/g, " ");
  }
}

function countNewlines(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) === 10) n++;
  }
  return n;
}

function preserveNewlines(orig: string, replacement: string): string {
  const diff = countNewlines(orig) - countNewlines(replacement);
  return diff > 0 ? replacement + "\n".repeat(diff) : replacement;
}

export function collectModuleSpecifiers(sf: SourceFile): ts.StringLiteral[] {
  const out: ts.StringLiteral[] = [];
  for (const stmt of sf.statements) {
    if (stmt.kind === SyntaxKind.ImportDeclaration) {
      const ms = (stmt as ts.ImportDeclaration).moduleSpecifier;
      if (ms.kind === SyntaxKind.StringLiteral) out.push(ms as ts.StringLiteral);
    } else if (stmt.kind === SyntaxKind.ExportDeclaration) {
      const ms = (stmt as ts.ExportDeclaration).moduleSpecifier;
      if (ms?.kind === SyntaxKind.StringLiteral) out.push(ms as ts.StringLiteral);
    }
  }
  return out;
}

function findRuntimeInsertOffset(sf: SourceFile): number {
  const text = sf.text;
  let offset = 0;
  if (text.startsWith("#!")) {
    const nl = text.indexOf("\n");
    offset = nl < 0 ? text.length : nl + 1;
  }
  for (const stmt of sf.statements) {
    if (
      stmt.kind === SyntaxKind.ExpressionStatement &&
      (stmt as ts.ExpressionStatement).expression.kind === SyntaxKind.StringLiteral
    ) {
      offset = stmt.getEnd();
    } else {
      break;
    }
  }
  return offset;
}

interface EnsuresEntry {
  readonly stmt: ts.ExpressionStatement;
  readonly call: ts.CallExpression;
  readonly predExpr: ts.Expression;
}

interface EnsuresFnPlan {
  readonly id: number;
  readonly entries: readonly EnsuresEntry[];
}

interface InvariantEntry {
  readonly stmt: ts.ExpressionStatement;
  readonly call: ts.CallExpression;
  readonly condExpr: ts.Expression;
}

/** Transforms contracts (`requires`/`ensures`/`invariant`), `panic`, `test`, `Test` positions, and module specifiers, then emits ESM JS via `esbuild.transformSync`. */
export function emitManagedJs(
  host: TsProjectHost,
  filePath: string,
  opts?: EmitManagedOptions,
): EmitManagedResult {
  const absFile = resolve(filePath);
  const sf = host.getSourceFile(absFile);
  if (!sf) {
    throw new Error(`emit-managed: source file not found in project: ${absFile}`);
  }
  const ta = getTypeAnalyzer(host);
  const includeTests = opts?.includeTests ?? false;
  const displayFile = opts?.displayFile ?? absFile;
  const coreSpecifier =
    opts?.coreSpecifier ?? pathToFileURL(resolveTriadCoreEntry(dirname(absFile))).href;
  const coreInternalSpecifier =
    opts?.coreInternalSpecifier ??
    pathToFileURL(resolveTriadCoreInternalEntry(dirname(absFile))).href;

  const rtId = pickUniquePrefix(sf.text, "__triad_rt");
  const rtInternalId = pickUniquePrefix(sf.text, "__triad_rti");
  const natId = pickUniquePrefix(sf.text, "__triad_nat");
  const posLit = (node: Node): string => {
    const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    return `{file:${JSON.stringify(displayFile)},line:${lc.line + 1},col:${lc.character + 1}}`;
  };

  const nativeBridge = opts?.native;
  const canonFile = safeRealpath(sf.fileName);
  const strictTopFns = new Set<ts.FunctionDeclaration>();
  const strictFnReplacements = new Map<
    ts.FunctionDeclaration,
    | { readonly kind: "bridge"; readonly prefix: string; readonly name: string; readonly irName: string }
    | { readonly kind: "genericStub"; readonly prefix: string; readonly name: string }
    | { readonly kind: "unmanagedStub"; readonly prefix: string; readonly name: string; readonly reason: string }
  >();
  let needsNative = false;
  let needsRuntime = false;

  for (const stmt of sf.statements) {
    if (stmt.kind !== SyntaxKind.FunctionDeclaration) continue;
    const fn = stmt as ts.FunctionDeclaration;
    if (!fn.body) continue;
    const layer = getFunctionDeclLayer(fn);
    if (layer !== "strict" && layer !== "rt") continue;
    strictTopFns.add(fn);

    const hasExport = !!fn.modifiers?.some((m) => m.kind === SyntaxKind.ExportKeyword);
    const hasDefault = !!fn.modifiers?.some((m) => m.kind === SyntaxKind.DefaultKeyword);
    const prefix = hasExport ? (hasDefault ? "export default " : "export ") : "";
    const name = fn.name?.text ?? "";
    const isGeneric = (fn.typeParameters?.length ?? 0) > 0;
    if (isGeneric) {
      strictFnReplacements.set(fn, { kind: "genericStub", prefix, name });
    } else {
      if (!nativeBridge) {
        throw new Error(
          `emit-managed: strict/rt function '${fn.name?.text ?? "<anon>"}' in ${absFile} requires options.native bridge`,
        );
      }
      const monoKey = `${fn.name?.text ?? "anon"}@${canonFile}:${fn.pos}`;
      const irName =
        nativeBridge.ir.irNameByKey.get(monoKey) ??
        (fn.name ? nativeBridge.ir.fileExports.get(canonFile)?.get(fn.name.text) : undefined);
      if (!irName) {
        throw new Error(
          `emit-managed: missing lowered IR function for strict/rt declaration '${fn.name?.text ?? "<anon>"}' in ${absFile}`,
        );
      }
      const irFn = nativeBridge.ir.fns.find((f) => f.name === irName);
      const isRtUnsafe = irFn?.layer === "rt" && irFn.unsafe === true;
      const isRawPtrSig =
        irFn !== undefined &&
        (hasRawPtrStrictType(irFn.ret) || irFn.params.some((p) => hasRawPtrStrictType(p.ty)));
      if (isRtUnsafe || isRawPtrSig) {
        const label = name || "<anonymous>";
        const reason = isRtUnsafe
          ? `'rt+unsafe' function '${label}' cannot be invoked from managed JS`
          : `Function '${label}' with raw C pointer/struct signature cannot be invoked from managed JS`;
        strictFnReplacements.set(fn, { kind: "unmanagedStub", prefix, name, reason });
        needsRuntime = true;
      } else {
        strictFnReplacements.set(fn, { kind: "bridge", prefix, name, irName });
        needsNative = true;
      }
    }
  }

  const coreKindOf = createCorePrimitiveResolver(sf, ta);

  const directCoreStmt = (
    stmt: ts.Statement,
  ): { stmt: ts.ExpressionStatement; call: ts.CallExpression; kind: TriadCorePrimitive } | undefined => {
    if (stmt.kind !== SyntaxKind.ExpressionStatement) return undefined;
    const es = stmt as ts.ExpressionStatement;
    if (es.expression.kind !== SyntaxKind.CallExpression) return undefined;
    const call = es.expression as ts.CallExpression;
    if (call.questionDotToken) return undefined;
    const kind = coreKindOf(call.expression);
    return kind ? { stmt: es, call, kind } : undefined;
  };

  // Pass 1: Collect all transforms and Test receiver candidates.
  const specifierRewrites = new Map<Node, string>();
  const registerSpecifier = (lit: ts.StringLiteral): void => {
    const raw = lit.text;
    const custom = opts?.resolveImport?.(raw, absFile);
    if (custom !== undefined) {
      if (custom !== raw) specifierRewrites.set(lit, custom);
      return;
    }
    if (raw === "@triad/core") {
      specifierRewrites.set(lit, coreSpecifier);
    }
  };

  for (const lit of collectModuleSpecifiers(sf)) {
    if (lit.text.startsWith("c:")) continue;
    registerSpecifier(lit);
  }

  const droppedStmts = new Set<Node>();
  const droppedTestStmts = new Set<Node>();
  const keptTestCalls = new Set<ts.CallExpression>();
  const requiresCalls = new Set<ts.CallExpression>();
  const panicCalls = new Set<ts.CallExpression>();
  const ensuresByBody = new Map<ts.Block, EnsuresFnPlan>();
  const ensuresStmtRewrites = new Map<
    ts.ExpressionStatement,
    { readonly plan: EnsuresFnPlan; readonly entryIndex: number; readonly isLast: boolean }
  >();
  const returnRewrites = new Map<
    ts.ReturnStatement,
    { readonly fnId: number; readonly isAsync: boolean; readonly ctxVar?: string }
  >();
  const forNoCondInvs = new Map<ts.ForStatement, readonly InvariantEntry[]>();
  const loopWrappedTargets = new Map<Node, readonly InvariantEntry[]>();
  const loopCondOverrides = new Map<Node, readonly InvariantEntry[]>();
  const loopInvStmtRewrites = new Map<ts.ExpressionStatement, InvariantEntry>();
  const loopBodyEndInvs = new Map<ts.Block, readonly InvariantEntry[]>();
  const continueRewrites = new Map<ts.ContinueStatement, readonly InvariantEntry[]>();
  const testMethodCandidates: { call: ts.CallExpression; recvExpr: Node; methodName: string }[] = [];
  const genericCallRewrites = new Map<ts.CallExpression, string>();
  const rtKernelRewrites = new Map<ts.CallExpression, string>();
  const sliceGroupCalls = new Map<ts.CallExpression, readonly SliceOverlapGroup[]>();
  const awaitExprs = new Set<ts.AwaitExpression>();
  const forAwaitBodies = new Set<ts.Block>();
  const forAwaitNonBlockBodies = new Set<ts.Statement>();
  const forAwaitWrappedTargets = new Set<Node>();
  const forAwaitUsingWrappedTargets = new Set<Node>();
  const firstAwaitUsingStmts = new Set<ts.VariableStatement>();
  const consumingVarDecls = new Set<ts.VariableDeclaration>();
  const enableTrapBusHooks = Boolean(nativeBridge?.checkTrapBus);
  const enableAsyncCtx = Boolean(nativeBridge?.preserveAsyncCtx);
  const asyncCtxInitBodies = new Map<ts.Block, string>();
  const asyncCtxInitExprBodies = new Map<Node, string>();
  const awaitCtxVar = new Map<ts.AwaitExpression, string>();
  const resumeCtxBlocks = new Map<ts.Block, string>();
  const forAwaitCtxVar = new Map<Node, string>();
  const forAwaitWrapCtxVar = new Map<Node, string>();
  const firstAwaitUsingCtxVar = new Map<ts.VariableStatement, string>();
  const usingResumeCtxStmts = new Map<ts.VariableStatement, string>();

  let ensuresSeq = 0;
  let sliceCheckSeq = 0;
  let awaitUsingSeq = 0;
  let usingGuardSeq = 0;
  let asyncCtxSeq = 0;
  let currentAsyncCtxVar: string | undefined;

  const hasSpreadArg = (call: ts.CallExpression): boolean =>
    call.arguments.some((a) => a.kind === SyntaxKind.SpreadElement);

  // Strip `import ... from "c:..."` declarations (compile-time C FFI bindings have no JS runtime module).
  for (const stmt of sf.statements) {
    if (stmt.kind === SyntaxKind.ImportDeclaration) {
      const ms = (stmt as ts.ImportDeclaration).moduleSpecifier;
      if (ms.kind === SyntaxKind.StringLiteral && (ms as ts.StringLiteral).text.startsWith("c:")) {
        droppedStmts.add(stmt);
      }
    }
  }

  // Top-level test(...) calls.
  for (const stmt of sf.statements) {
    const hit = directCoreStmt(stmt);
    if (hit?.kind !== "test" || hit.call.arguments.length !== 2 || hasSpreadArg(hit.call)) continue;
    if (includeTests) {
      keptTestCalls.add(hit.call);
      needsRuntime = true;
    } else {
      droppedStmts.add(hit.stmt);
      droppedTestStmts.add(hit.stmt);
    }
  }

  const registerReturnsInFn = (
    body: ts.Block,
    fnId: number,
    isAsync: boolean,
    ctxVar?: string,
  ): void => {
    const walkRet = (n: Node): void => {
      if (n !== body && FUNCTION_LIKE_SCOPE_KINDS.has(n.kind)) return;
      if (n.kind === SyntaxKind.ReturnStatement) {
        returnRewrites.set(n as ts.ReturnStatement, { fnId, isAsync, ...(ctxVar ? { ctxVar } : {}) });
        return;
      }
      n.forEachChild(walkRet);
    };
    walkRet(body);
  };

  // shortcut: labelled `continue label;` targeting an outer `for-of`/`for-in` with invariants is not rewritten.
  const registerContinuesInIterLoop = (
    body: ts.Block,
    entries: readonly InvariantEntry[],
  ): void => {
    const walkCont = (n: Node, loopDepth: number): void => {
      if (n !== body && FUNCTION_LIKE_SCOPE_KINDS.has(n.kind)) return;
      if (n.kind === SyntaxKind.ContinueStatement) {
        const cont = n as ts.ContinueStatement;
        if (cont.label === undefined && loopDepth === 0) {
          continueRewrites.set(cont, entries);
        }
        return;
      }
      const nextDepth = n !== body && LOOP_KINDS.has(n.kind) ? loopDepth + 1 : loopDepth;
      n.forEachChild((c) => walkCont(c, nextDepth));
    };
    walkCont(body, 0);
  };

  const scanNode = (n: Node): void => {
    if (droppedTestStmts.has(n) || strictTopFns.has(n as ts.FunctionDeclaration)) return;
    const isFnScope = FUNCTION_LIKE_SCOPE_KINDS.has(n.kind);
    const prevAsyncCtx = currentAsyncCtxVar;
    if (isFnScope) {
      const fnLike = n as ts.FunctionLikeDeclaration;
      if (enableAsyncCtx && isAsyncFn(fnLike) && fnLike.body) {
        const ctxVar = `${natId}_c${asyncCtxSeq++}`;
        currentAsyncCtxVar = ctxVar;
        if (fnLike.body.kind === SyntaxKind.Block) {
          asyncCtxInitBodies.set(fnLike.body as ts.Block, ctxVar);
        } else {
          asyncCtxInitExprBodies.set(fnLike.body, ctxVar);
        }
        needsNative = true;
      } else {
        currentAsyncCtxVar = undefined;
      }
    }
    try {
      if (currentAsyncCtxVar && n.kind === SyntaxKind.TryStatement) {
        const tsNode = n as ts.TryStatement;
        if (tsNode.catchClause?.block) {
          resumeCtxBlocks.set(tsNode.catchClause.block, currentAsyncCtxVar);
          needsNative = true;
        }
        if (tsNode.finallyBlock) {
          resumeCtxBlocks.set(tsNode.finallyBlock, currentAsyncCtxVar);
          needsNative = true;
        }
      }
      if (enableTrapBusHooks) {
        if (n.kind === SyntaxKind.AwaitExpression) {
          awaitExprs.add(n as ts.AwaitExpression);
          if (currentAsyncCtxVar) awaitCtxVar.set(n as ts.AwaitExpression, currentAsyncCtxVar);
          needsNative = true;
        } else if (n.kind === SyntaxKind.ForOfStatement) {
          const fo = n as ts.ForOfStatement;
          const isForAwait = fo.awaitModifier !== undefined;
          const hasAwaitUsingInit =
            fo.initializer.kind === SyntaxKind.VariableDeclarationList &&
            ((fo.initializer as ts.VariableDeclarationList).flags & NodeFlags.AwaitUsing) ===
              NodeFlags.AwaitUsing;
          if (isForAwait || hasAwaitUsingInit) {
            if (fo.statement.kind === SyntaxKind.Block) {
              forAwaitBodies.add(fo.statement as ts.Block);
            } else {
              forAwaitNonBlockBodies.add(fo.statement);
            }
            if (currentAsyncCtxVar) forAwaitCtxVar.set(fo.statement, currentAsyncCtxVar);
            let wrapTarget: Node = fo;
            while (wrapTarget.parent?.kind === SyntaxKind.LabeledStatement) {
              wrapTarget = wrapTarget.parent;
            }
            if (hasAwaitUsingInit) {
              forAwaitUsingWrappedTargets.add(wrapTarget);
            } else {
              forAwaitWrappedTargets.add(wrapTarget);
            }
            if (currentAsyncCtxVar) forAwaitWrapCtxVar.set(wrapTarget, currentAsyncCtxVar);
            needsNative = true;
          }
        } else if (
          n.kind === SyntaxKind.ForStatement &&
          (n as ts.ForStatement).initializer?.kind === SyntaxKind.VariableDeclarationList &&
          (((n as ts.ForStatement).initializer as ts.VariableDeclarationList).flags &
            NodeFlags.AwaitUsing) ===
            NodeFlags.AwaitUsing
        ) {
          let wrapTarget: Node = n;
          while (wrapTarget.parent?.kind === SyntaxKind.LabeledStatement) {
            wrapTarget = wrapTarget.parent;
          }
          forAwaitUsingWrappedTargets.add(wrapTarget);
          if (currentAsyncCtxVar) forAwaitWrapCtxVar.set(wrapTarget, currentAsyncCtxVar);
          needsNative = true;
        } else if (
          n.kind === SyntaxKind.Block ||
          n.kind === SyntaxKind.CaseClause ||
          n.kind === SyntaxKind.DefaultClause ||
          n.kind === SyntaxKind.SourceFile
        ) {
          const stmts = (n as ts.Block | ts.CaseClause | ts.DefaultClause | SourceFile).statements;
          for (const st of stmts) {
            if (
              st.kind === SyntaxKind.VariableStatement &&
              ((st as ts.VariableStatement).declarationList.flags & NodeFlags.AwaitUsing) ===
                NodeFlags.AwaitUsing
            ) {
              firstAwaitUsingStmts.add(st as ts.VariableStatement);
              if (currentAsyncCtxVar) {
                firstAwaitUsingCtxVar.set(st as ts.VariableStatement, currentAsyncCtxVar);
              }
              needsNative = true;
              break;
            }
          }
        }
      }
      if (
        currentAsyncCtxVar &&
        n.kind === SyntaxKind.VariableStatement &&
        ((n as ts.VariableStatement).declarationList.flags & NodeFlags.Using) !== 0
      ) {
        usingResumeCtxStmts.set(n as ts.VariableStatement, currentAsyncCtxVar);
        needsNative = true;
      }
      if (
        n.kind === SyntaxKind.VariableDeclaration &&
        nativeBridge?.strict?.consumingDestructs.has(n as ts.VariableDeclaration)
      ) {
        const vd = n as ts.VariableDeclaration;
        if (vd.initializer) {
          consumingVarDecls.add(vd);
          needsNative = true;
        }
      }
      if (
        n.kind === SyntaxKind.FunctionDeclaration ||
        n.kind === SyntaxKind.FunctionExpression ||
        n.kind === SyntaxKind.ArrowFunction ||
        n.kind === SyntaxKind.MethodDeclaration ||
        n.kind === SyntaxKind.GetAccessor
      ) {
        const fn = n as ts.FunctionLikeDeclaration;
        const isGen = "asteriskToken" in fn && fn.asteriskToken !== undefined;
        if (!isGen && fn.body?.kind === SyntaxKind.Block) {
          const body = fn.body as ts.Block;
          const stmts = body.statements;
          let i = 0;
          while (
            i < stmts.length &&
            stmts[i]!.kind === SyntaxKind.ExpressionStatement &&
            (stmts[i] as ts.ExpressionStatement).expression.kind === SyntaxKind.StringLiteral
          ) {
            i++;
          }
          while (i < stmts.length) {
            const hit = directCoreStmt(stmts[i]!);
            if (hit?.kind === "requires") i++;
            else break;
          }
          const entries: EnsuresEntry[] = [];
          while (i < stmts.length) {
            const hit = directCoreStmt(stmts[i]!);
            if (hit?.kind === "ensures" && hit.call.arguments.length === 1 && !hasSpreadArg(hit.call)) {
              entries.push({ stmt: hit.stmt, call: hit.call, predExpr: hit.call.arguments[0]! });
              i++;
            } else {
              break;
            }
          }
          if (entries.length > 0) {
            const isAsync = isAsyncFn(fn);
            const plan: EnsuresFnPlan = { id: ensuresSeq++, entries };
            ensuresByBody.set(body, plan);
            for (let k = 0; k < entries.length; k++) {
              ensuresStmtRewrites.set(entries[k]!.stmt, {
                plan,
                entryIndex: k,
                isLast: k === entries.length - 1,
              });
            }
            registerReturnsInFn(body, plan.id, isAsync, currentAsyncCtxVar);
            needsRuntime = true;
          }
        }
      } else if (LOOP_KINDS.has(n.kind)) {
        const loopStmt = n as
          | ts.WhileStatement
          | ts.DoStatement
          | ts.ForStatement
          | ts.ForOfStatement
          | ts.ForInStatement;
        if (loopStmt.statement.kind === SyntaxKind.Block) {
          const body = loopStmt.statement as ts.Block;
          const entries: InvariantEntry[] = [];
          for (const s of body.statements) {
            const hit = directCoreStmt(s);
            if (hit?.kind === "invariant" && hit.call.arguments.length === 1 && !hasSpreadArg(hit.call)) {
              entries.push({ stmt: hit.stmt, call: hit.call, condExpr: hit.call.arguments[0]! });
            } else {
              break;
            }
          }
          if (entries.length > 0) {
            needsRuntime = true;
            if (n.kind === SyntaxKind.WhileStatement) {
              const w = n as ts.WhileStatement;
              for (const e of entries) droppedStmts.add(e.stmt);
              loopCondOverrides.set(w.expression, entries);
            } else if (n.kind === SyntaxKind.ForStatement) {
              const f = n as ts.ForStatement;
              for (const e of entries) droppedStmts.add(e.stmt);
              if (f.condition) loopCondOverrides.set(f.condition, entries);
              else forNoCondInvs.set(f, entries);
            } else if (n.kind === SyntaxKind.DoStatement) {
              const d = n as ts.DoStatement;
              for (const e of entries) loopInvStmtRewrites.set(e.stmt, e);
              loopCondOverrides.set(d.expression, entries);
            } else {
              // ForOfStatement / ForInStatement
              const fi = n as ts.ForOfStatement | ts.ForInStatement;
              const boundNames = new Set<string>();
              if (fi.initializer.kind === SyntaxKind.VariableDeclarationList) {
                for (const vd of (fi.initializer as ts.VariableDeclarationList).declarations) {
                  forEachBoundIdentifier(vd.name, (id) => boundNames.add(id.text));
                }
              } else {
                // shortcut: non-declaring destructuring `for-of`/`for-in` initializers only track simple identifiers for pre-loop invariant hoisting.
                const initInner = unwrapParens(fi.initializer);
                if (initInner.kind === SyntaxKind.Identifier) {
                  boundNames.add((initInner as ts.Identifier).text);
                }
              }
              const preEntries = entries.filter((e) => !exprReferencesAnyName(e.condExpr, boundNames));
              for (const e of entries) loopInvStmtRewrites.set(e.stmt, e);
              loopBodyEndInvs.set(body, entries);
              registerContinuesInIterLoop(body, entries);
              if (preEntries.length > 0) {
                let wrapTarget: Node = fi;
                while (wrapTarget.parent?.kind === SyntaxKind.LabeledStatement) {
                  wrapTarget = wrapTarget.parent;
                }
                loopWrappedTargets.set(wrapTarget, preEntries);
              }
            }
          }
        }
      } else if (n.kind === SyntaxKind.CallExpression) {
        const call = n as ts.CallExpression;
        if (
          call.expression.kind === SyntaxKind.ImportKeyword &&
          call.arguments[0]?.kind === SyntaxKind.StringLiteral
        ) {
          registerSpecifier(call.arguments[0] as ts.StringLiteral);
        } else {
          const ck = coreKindOf(call.expression);
          if (ck === "requires" && call.arguments.length === 1 && !hasSpreadArg(call)) {
            requiresCalls.add(call);
            needsRuntime = true;
          } else if (ck === "panic" && call.arguments.length === 1 && !hasSpreadArg(call)) {
            panicCalls.add(call);
            needsRuntime = true;
          } else {
            const callee = unwrapParens(call.expression);
            if (callee.kind === SyntaxKind.PropertyAccessExpression) {
              const pa = callee as ts.PropertyAccessExpression;
              const arity = TEST_METHOD_ARITY.get(pa.name.text);
              if (
                arity !== undefined &&
                call.arguments.length >= arity[0] &&
                call.arguments.length <= arity[1] &&
                !call.arguments.some((a) => a.kind === SyntaxKind.SpreadElement)
              ) {
                testMethodCandidates.push({ call, recvExpr: pa.expression, methodName: pa.name.text });
              }
            }
            if (nativeBridge?.strict) {
              const rk = nativeBridge.strict.rtAudioKernels.get(call);
              if (rk) {
                const irName = nativeBridge.ir.irNameByKey.get(rk.monoKey);
                if (!irName) {
                  throw new Error(
                    `emit-managed: missing lowered IR function '${rk.monoKey}' for rtAudioKernel in ${absFile}`,
                  );
                }
                rtKernelRewrites.set(call, irName);
                needsNative = true;
              }
              const target = nativeBridge.strict.managedCallTargets.get(call);
              if (target && (target.fnDecl.typeParameters?.length ?? 0) > 0) {
                const irName = nativeBridge.ir.irNameByKey.get(target.monoKey);
                if (!irName) {
                  throw new Error(
                    `emit-managed: missing lowered IR instantiation '${target.monoKey}' for generic strict/rt call in ${absFile}`,
                  );
                }
                genericCallRewrites.set(call, irName);
                needsNative = true;
              }
              const groups = nativeBridge.strict.managedSliceGroups.get(call);
              if (groups && groups.length > 0) {
                sliceGroupCalls.set(call, groups);
                needsNative = true;
              }
            }
          }
        }
      }

      n.forEachChild(scanNode);
    } finally {
      if (isFnScope) currentAsyncCtxVar = prevAsyncCtx;
    }
  };

  scanNode(sf);

  // Batch-check Test receiver types for t.ok / t.eq / t.eqSlice / t.traps / t.trapsAsync / t.forAll.
  const testMethodCalls = new Set<ts.CallExpression>();
  const forAllCallPlans = new Map<
    ts.CallExpression,
    {
      readonly fnExpr: ts.ArrowFunction | ts.FunctionExpression;
      readonly descs: readonly import("@triad/core/internal").GenDesc[];
      readonly leadingRequires: readonly ts.CallExpression[];
    }
  >();
  if (testMethodCandidates.length > 0) {
    const recvNodes = testMethodCandidates.map((c) => c.recvExpr);
    const { types } = host.batchGetTypes(recvNodes);
    for (let i = 0; i < testMethodCandidates.length; i++) {
      const t: Type | undefined = types[i];
      if (!t || !ta.isTriadTestType(t)) continue;
      const cand = testMethodCandidates[i]!;
      if (cand.methodName === "forAll") {
        const preResolved = opts?.forAllCalls?.get(cand.call);
        if (preResolved) {
          forAllCallPlans.set(cand.call, preResolved);
        } else {
          const arg0 = cand.call.arguments[0];
          const fnInner = arg0 ? unwrapParens(arg0) : undefined;
          if (
            fnInner &&
            (fnInner.kind === SyntaxKind.ArrowFunction || fnInner.kind === SyntaxKind.FunctionExpression)
          ) {
            const fnExpr = fnInner as ts.ArrowFunction | ts.FunctionExpression;
            const isInvalidFn =
              isAsyncFn(fnExpr) ||
              (fnExpr.kind === SyntaxKind.FunctionExpression && fnExpr.asteriskToken !== undefined) ||
              (fnExpr.typeParameters !== undefined && fnExpr.typeParameters.length > 0) ||
              fnExpr.parameters.length === 0;
            const descs: import("@triad/core/internal").GenDesc[] = [];
            let allOk = !isInvalidFn;
            for (const p of fnExpr.parameters) {
              if (
                !allOk ||
                (p.name.kind === SyntaxKind.Identifier && (p.name as ts.Identifier).text === "this") ||
                p.dotDotDotToken !== undefined ||
                p.questionToken !== undefined ||
                p.initializer !== undefined ||
                !p.type
              ) {
                allOk = false;
                break;
              }
              const res = resolveGenDescFromTypeNode(host, p.type, { allowBorrow: true });
              if (!res.ok) {
                allOk = false;
                break;
              }
              descs.push(res.desc);
            }
            if (allOk) {
              forAllCallPlans.set(cand.call, {
                fnExpr,
                descs,
                leadingRequires: extractLeadingRequiresCalls(fnExpr, coreKindOf),
              });
            }
          }
        }
      } else {
        testMethodCalls.add(cand.call);
      }
    }
  }

  // Mark every ancestor of any modified node so Pass 2 only descends into dirty subtrees.
  const dirtyNodes = new Set<Node>();
  const markDirty = (n: Node | undefined): void => {
    let cur = n;
    while (cur && !dirtyNodes.has(cur)) {
      dirtyNodes.add(cur);
      cur = cur.parent;
    }
  };
  for (const n of specifierRewrites.keys()) markDirty(n);
  for (const n of droppedStmts) markDirty(n);
  for (const n of keptTestCalls) markDirty(n);
  for (const n of requiresCalls) markDirty(n);
  for (const n of panicCalls) markDirty(n);
  for (const n of ensuresByBody.keys()) markDirty(n);
  for (const n of ensuresStmtRewrites.keys()) markDirty(n);
  for (const n of returnRewrites.keys()) markDirty(n);
  for (const n of forNoCondInvs.keys()) markDirty(n);
  for (const n of loopWrappedTargets.keys()) markDirty(n);
  for (const n of loopCondOverrides.keys()) markDirty(n);
  for (const n of loopInvStmtRewrites.keys()) markDirty(n);
  for (const n of loopBodyEndInvs.keys()) markDirty(n);
  for (const n of continueRewrites.keys()) markDirty(n);
  for (const n of testMethodCalls) markDirty(n);
  for (const n of forAllCallPlans.keys()) markDirty(n);
  for (const n of strictFnReplacements.keys()) markDirty(n);
  for (const n of genericCallRewrites.keys()) markDirty(n);
  for (const n of rtKernelRewrites.keys()) markDirty(n);
  for (const n of sliceGroupCalls.keys()) markDirty(n);
  for (const n of awaitExprs) markDirty(n);
  for (const n of forAwaitBodies) markDirty(n);
  for (const n of forAwaitNonBlockBodies) markDirty(n);
  for (const n of forAwaitWrappedTargets) markDirty(n);
  for (const n of forAwaitUsingWrappedTargets) markDirty(n);
  for (const n of firstAwaitUsingStmts) markDirty(n);
  for (const n of usingResumeCtxStmts.keys()) markDirty(n);
  for (const n of consumingVarDecls) markDirty(n);
  for (const n of asyncCtxInitBodies.keys()) markDirty(n);
  for (const n of asyncCtxInitExprBodies.keys()) markDirty(n);
  for (const n of resumeCtxBlocks.keys()) markDirty(n);
  if (enableTrapBusHooks) {
    for (const r of returnRewrites.values()) {
      if (r.isAsync) needsNative = true;
    }
  }

  const renderInvCallInPlace = (entry: InvariantEntry): string =>
    `${rtId}.invariant(${renderNode(entry.condExpr)}, ${posLit(entry.call)})`;
  const renderInvCallSingleLine = (entry: InvariantEntry): string =>
    `${rtId}.invariant((${flattenExprToSingleLine(renderNode(entry.condExpr))}), ${posLit(entry.call)})`;

  const renderSliceCheckedCall = (
    call: ts.CallExpression,
    groups: readonly SliceOverlapGroup[],
    genericIrName: string | undefined,
    appendPos: boolean,
  ): string => {
    const id = sliceCheckSeq++;
    const paramNames: string[] = [];
    const argValues: string[] = [];
    const forwardedArgs: string[] = [];
    const argParamByIndex = new Map<number, string>();

    for (let i = 0; i < call.arguments.length; i++) {
      const arg = call.arguments[i]!;
      if (arg.kind === SyntaxKind.SpreadElement) {
        const pName = `${natId}_c${id}_s${i}`;
        paramNames.push(pName);
        argValues.push(`[...${renderNode((arg as ts.SpreadElement).expression)}]`);
        forwardedArgs.push(`...${pName}`);
      } else {
        const pName = `${natId}_c${id}_a${i}`;
        paramNames.push(pName);
        argValues.push(renderNode(arg));
        forwardedArgs.push(pName);
        argParamByIndex.set(i, pName);
      }
    }
    if (appendPos) {
      forwardedArgs.push(posLit(call));
    }

    const checks: string[] = [];
    for (const grp of groups) {
      for (let i = 0; i < grp.length; i++) {
        for (let j = i + 1; j < grp.length; j++) {
          const a = grp[i]!;
          const b = grp[j]!;
          if (!a.mut && !b.mut) continue;
          const pa = argParamByIndex.get(a.argIndex);
          const pb = argParamByIndex.get(b.argIndex);
          if (!pa || !pb) continue;
          const anchor = a.mut ? a.anchorNode : b.anchorNode;
          const lc = sf.getLineAndCharacterOfPosition(anchor.getStart(sf));
          checks.push(
            `${natId}.checkSliceOverlap(${pa}, ${pb}, ${JSON.stringify(displayFile)}, ${lc.line + 1}, ${lc.character + 1})`,
          );
        }
      }
    }

    const argsJoined = forwardedArgs.join(", ");
    const checksPrefix = checks.length > 0 ? `${checks.join(", ")}, ` : "";

    if (genericIrName !== undefined) {
      const valTail = argValues.length > 0 ? `, ${argValues.join(", ")}` : "";
      return `${natId}.run((${paramNames.join(", ")}) => (${checksPrefix}${natId}.inst[${JSON.stringify(genericIrName)}](${argsJoined}))${valTail})`;
    }

    const callee = unwrapParens(call.expression);
    if (callee.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = callee as ts.PropertyAccessExpression;
      const recv = unwrapParens(pa.expression);
      const propText = sf.text.slice(pa.name.getStart(sf), pa.name.getEnd());
      if (recv.kind === SyntaxKind.SuperKeyword) {
        const valTail = argValues.length > 0 ? `, ${argValues.join(", ")}` : "";
        return `${natId}.run((${paramNames.join(", ")}) => (${checksPrefix}super.${propText}(${argsJoined}))${valTail})`;
      }
      const recvParam = `${natId}_c${id}_r`;
      const allParams = [recvParam, ...paramNames].join(", ");
      const allValues = [renderNode(pa.expression), ...argValues].join(", ");
      return `${natId}.run((${allParams}) => (${checksPrefix}${recvParam}.${propText}(${argsJoined})), ${allValues})`;
    }

    if (callee.kind === SyntaxKind.ElementAccessExpression) {
      const ea = callee as ts.ElementAccessExpression;
      const recv = unwrapParens(ea.expression);
      const keyParam = `${natId}_c${id}_k`;
      if (recv.kind === SyntaxKind.SuperKeyword) {
        const allParams = [keyParam, ...paramNames].join(", ");
        const allValues = [renderNode(ea.argumentExpression), ...argValues].join(", ");
        return `${natId}.run((${allParams}) => (${checksPrefix}super[${keyParam}](${argsJoined})), ${allValues})`;
      }
      const recvParam = `${natId}_c${id}_r`;
      const allParams = [recvParam, keyParam, ...paramNames].join(", ");
      const allValues = [
        renderNode(ea.expression),
        renderNode(ea.argumentExpression),
        ...argValues,
      ].join(", ");
      return `${natId}.run((${allParams}) => (${checksPrefix}${recvParam}[${keyParam}](${argsJoined})), ${allValues})`;
    }

    const fnParam = `${natId}_c${id}_f`;
    const allParams = [fnParam, ...paramNames].join(", ");
    const allValues = [renderNode(call.expression), ...argValues].join(", ");
    return `${natId}.run((${allParams}) => (${checksPrefix}${fnParam}(${argsJoined})), ${allValues})`;
  };

  const spliceChildren = (
    n: Node,
    start: number,
    end: number,
    extra?: { s: number; e: number; text: string },
  ): string => {
    const parts: { s: number; e: number; text: string }[] = extra ? [extra] : [];
    n.forEachChild((child) => {
      if (!dirtyNodes.has(child)) return;
      const cs = child.getStart(sf);
      const ce = child.getEnd();
      if (cs < start || ce > end) return;
      parts.push({ s: cs, e: ce, text: renderNode(child) });
    });
    if (parts.length === 0) return sf.text.slice(start, end);
    if (extra) parts.sort((a, b) => a.s - b.s || a.e - b.e);
    let out = "";
    let cur = start;
    for (const p of parts) {
      if (p.s < cur) continue;
      out += sf.text.slice(cur, p.s) + p.text;
      cur = p.e;
    }
    return out + sf.text.slice(cur, end);
  };

  const renderNodeInner = (n: Node): string => {
    const origText = sf.text.slice(n.getStart(sf), n.getEnd());
    if (!dirtyNodes.has(n)) {
      return origText;
    }
    const specReplacement = specifierRewrites.get(n);
    if (specReplacement !== undefined) {
      return JSON.stringify(specReplacement);
    }
    if (droppedStmts.has(n)) {
      return preserveNewlines(origText, ";");
    }
    const strictRepl = strictFnReplacements.get(n as ts.FunctionDeclaration);
    if (strictRepl) {
      const namePart = strictRepl.name ? ` ${strictRepl.name}` : "";
      if (strictRepl.kind === "bridge") {
        const argParam = `${natId}_a`;
        return preserveNewlines(
          origText,
          `${strictRepl.prefix}function${namePart}(...${argParam}) { return ${natId}.inst[${JSON.stringify(strictRepl.irName)}](...${argParam}); }`,
        );
      }
      if (strictRepl.kind === "unmanagedStub") {
        return preserveNewlines(
          origText,
          `${strictRepl.prefix}function${namePart}() { ${rtId}.trap("T003", ${JSON.stringify(strictRepl.reason)}); }`,
        );
      }
      const label = strictRepl.name || "<anonymous>";
      return preserveNewlines(
        origText,
        `${strictRepl.prefix}function${namePart}() { throw new Error(${JSON.stringify(`Generic strict/rt function '${label}' cannot be invoked directly at runtime`)}); }`,
      );
    }
    const ensuresRewrite = ensuresStmtRewrites.get(n as ts.ExpressionStatement);
    if (ensuresRewrite) {
      const { plan, entryIndex, isLast } = ensuresRewrite;
      const fnId = plan.id;
      const entry = plan.entries[entryIndex]!;
      const predDecl = `const ${rtId}_p${fnId}_${entryIndex} = (${renderNode(entry.predExpr)});`;
      if (!isLast) {
        return preserveNewlines(origText, predDecl);
      }
      const retHelper = `${rtId}_ret${fnId}`;
      const valParam = `${rtId}_v${fnId}`;
      const checks = plan.entries.map(
        (e, idx) => `${rtId}.ensures(${rtId}_p${fnId}_${idx}, ${valParam}, ${posLit(e.call)});`,
      );
      return preserveNewlines(
        origText,
        `${predDecl} const ${retHelper} = (${valParam}) => { ${checks.join(" ")} return ${valParam}; };`,
      );
    }
    const invStmt = loopInvStmtRewrites.get(n as ts.ExpressionStatement);
    if (invStmt) {
      return preserveNewlines(origText, `${renderInvCallInPlace(invStmt)};`);
    }
    if (n.kind === SyntaxKind.AwaitExpression && awaitExprs.has(n as ts.AwaitExpression)) {
      const ae = n as ts.AwaitExpression;
      const cVar = awaitCtxVar.get(ae);
      return preserveNewlines(
        origText,
        cVar
          ? `(${natId}.afterAwait(await (${renderNode(ae.expression)}), ${cVar}))`
          : `(${natId}.afterAwait(await (${renderNode(ae.expression)})))`,
      );
    }
    if (
      n.kind === SyntaxKind.VariableStatement &&
      (firstAwaitUsingStmts.has(n as ts.VariableStatement) ||
        usingResumeCtxStmts.has(n as ts.VariableStatement))
    ) {
      const vs = n as ts.VariableStatement;
      const body = spliceChildren(vs, vs.getStart(sf), vs.getEnd());
      let prefix = "";
      let suffix = "";
      if (firstAwaitUsingStmts.has(vs)) {
        const cVar = firstAwaitUsingCtxVar.get(vs);
        const resumePrefix = cVar ? `${natId}.resumeCtx(${cVar}); ` : "";
        prefix = `await using ${natId}_au${awaitUsingSeq++} = { [Symbol.asyncDispose]() { ${resumePrefix}${natId}.checkTrapBus(); } }; `;
      }
      const usingCtx = usingResumeCtxStmts.get(vs);
      if (usingCtx) {
        const semi = body.trimEnd().endsWith(";") ? "" : ";";
        suffix = `${semi} using ${natId}_ug${usingGuardSeq++} = { [Symbol.dispose]() { ${natId}.resumeCtx(${usingCtx}); } };`;
      }
      return `${prefix}${body}${suffix}`;
    }
    if (n.kind === SyntaxKind.VariableDeclaration && consumingVarDecls.has(n as ts.VariableDeclaration)) {
      const vd = n as ts.VariableDeclaration;
      const init = vd.initializer!;
      const prefix = spliceChildren(vd, vd.getStart(sf), init.getStart(sf));
      const suffix = sf.text.slice(init.getEnd(), vd.getEnd());
      return `${prefix}${natId}.consumeOwnedStruct((${renderNode(init)}))${suffix}`;
    }
    if (n.kind === SyntaxKind.ReturnStatement) {
      const retInfo = returnRewrites.get(n as ts.ReturnStatement);
      if (retInfo) {
        const ret = n as ts.ReturnStatement;
        const retHelper = `${rtId}_ret${retInfo.fnId}`;
        if (!ret.expression) {
          return preserveNewlines(origText, `return ${retHelper}(undefined);`);
        }
        const renderedExpr = renderNode(ret.expression);
        const afterArg = retInfo.ctxVar ? `, ${retInfo.ctxVar}` : "";
        return preserveNewlines(
          origText,
          retInfo.isAsync
            ? enableTrapBusHooks
              ? `return ${retHelper}(${natId}.afterAwait(await (${renderedExpr})${afterArg}));`
              : `return ${retHelper}(await (${renderedExpr}));`
            : `return ${retHelper}((${renderedExpr}));`,
        );
      }
    }
    if (n.kind === SyntaxKind.ContinueStatement) {
      const contInvs = continueRewrites.get(n as ts.ContinueStatement);
      if (contInvs) {
        const checks = contInvs.map((e) => `${renderInvCallSingleLine(e)};`).join(" ");
        return preserveNewlines(origText, `{ ${checks} continue; }`);
      }
    }
    if (n.kind === SyntaxKind.CallExpression) {
      const call = n as ts.CallExpression;
      if (keptTestCalls.has(call)) {
        return preserveNewlines(
          origText,
          `${rtId}.test(${renderNode(call.arguments[0]!)}, ${renderNode(call.arguments[1]!)}, ${JSON.stringify(displayFile)})`,
        );
      }
      if (requiresCalls.has(call)) {
        return preserveNewlines(
          origText,
          `${rtId}.requires(${renderNode(call.arguments[0]!)}, ${posLit(call)})`,
        );
      }
      if (panicCalls.has(call)) {
        return preserveNewlines(
          origText,
          `${rtId}.panic(${renderNode(call.arguments[0]!)}, ${posLit(call)})`,
        );
      }
      const rtKernelId = rtKernelRewrites.get(call);
      if (rtKernelId !== undefined) {
        return preserveNewlines(origText, `${natId}.rtKernel(${JSON.stringify(rtKernelId)})`);
      }
      const sliceGroups = sliceGroupCalls.get(call);
      const genericIrName = genericCallRewrites.get(call);
      if (sliceGroups && sliceGroups.length > 0) {
        return preserveNewlines(
          origText,
          renderSliceCheckedCall(call, sliceGroups, genericIrName, testMethodCalls.has(call)),
        );
      }
      if (genericIrName !== undefined) {
        const argsStr = call.arguments.map((a) => renderNode(a)).join(", ");
        return preserveNewlines(
          origText,
          `${natId}.inst[${JSON.stringify(genericIrName)}](${argsStr})`,
        );
      }
      const forAllPlan = forAllCallPlans.get(call);
      if (forAllPlan) {
        const calleeStr = renderNode(call.expression);
        const fnStr = renderNode(call.arguments[0]!);
        const optsStr = call.arguments.length >= 2 ? renderNode(call.arguments[1]!) : "undefined";
        const qdot = call.questionDotToken ? "?." : "";
        const descsLit = `[${forAllPlan.descs.map(emitGenDesc).join(",")}]`;
        let prePart = "";
        if (forAllPlan.leadingRequires.length > 0) {
          const paramList = forAllPlan.fnExpr.parameters.map((p) => renderNode(p.name)).join(", ");
          const checks = forAllPlan.leadingRequires
            .map((rc) => `if (!(${flattenExprToSingleLine(renderNode(rc.arguments[0]!))})) return false;`)
            .join(" ");
          prePart = `,pre:${flattenExprToSingleLine(`(${paramList})=>{${checks} return true;}`)}`;
        }
        const metaStr = `{descs:${descsLit},pos:${posLit(call)}${prePart}}`;
        return preserveNewlines(origText, `${calleeStr}${qdot}(${fnStr}, ${optsStr}, ${metaStr})`);
      }
      if (testMethodCalls.has(call)) {
        const calleeStr = renderNode(call.expression);
        const argsStr = call.arguments.map((a) => renderNode(a)).join(", ");
        const qdot = call.questionDotToken ? "?." : "";
        return preserveNewlines(
          origText,
          `${calleeStr}${qdot}(${argsStr ? `${argsStr}, ` : ""}${posLit(call)})`,
        );
      }
    }
    if (n.kind === SyntaxKind.ForStatement) {
      const f = n as ts.ForStatement;
      const entries = forNoCondInvs.get(f);
      if (entries) {
        const start = f.getStart(sf);
        const end = f.getEnd();
        // shortcut: assumes no `;` inside comments before the first `;` of a conditionless `for (;;)` header.
        const searchFrom = f.initializer ? f.initializer.getEnd() : sf.text.indexOf("(", start) + 1;
        const semi = searchFrom > 0 ? sf.text.indexOf(";", searchFrom) : -1;
        if (semi >= start && semi < end) {
          const condExpr = ` (${entries.map(renderInvCallSingleLine).join(", ")}, true)`;
          return spliceChildren(f, start, end, { s: semi + 1, e: semi + 1, text: condExpr });
        }
      }
    }
    if (n.kind === SyntaxKind.Block) {
      const b = n as ts.Block;
      const ensPlan = ensuresByBody.get(b);
      const endInvs = loopBodyEndInvs.get(b);
      const isForAwaitBody = forAwaitBodies.has(b);
      const initCtxVar = asyncCtxInitBodies.get(b);
      const resumeVar = resumeCtxBlocks.get(b) ?? (isForAwaitBody ? forAwaitCtxVar.get(b) : undefined);
      if (ensPlan || endInvs || isForAwaitBody || initCtxVar || resumeVar) {
        const start = b.getStart(sf);
        const end = b.getEnd();
        const headParts: string[] = [];
        if (initCtxVar) headParts.push(`const ${initCtxVar} = ${natId}.captureCtx();`);
        if (resumeVar) headParts.push(`${natId}.resumeCtx(${resumeVar});`);
        if (isForAwaitBody) headParts.push(`${natId}.checkTrapBus();`);
        const inner =
          headParts.length > 0
            ? `{ ${headParts.join(" ")} ${spliceChildren(b, start + 1, end - 1)}`
            : spliceChildren(b, start, end - 1);
        const tailParts: string[] = [];
        if (endInvs) {
          tailParts.push(endInvs.map((e) => `${renderInvCallSingleLine(e)};`).join(" "));
        }
        if (ensPlan) {
          tailParts.push(`return ${rtId}_ret${ensPlan.id}(undefined);`);
        }
        if (tailParts.length === 0) {
          return `${inner} }`;
        }
        return `${inner}; ${tailParts.join(" ")} }`;
      }
    }

    return spliceChildren(n, n.getStart(sf), n.getEnd());
  };

  const renderNode = (n: Node): string => {
    const condInvs = loopCondOverrides.get(n);
    const rendered = renderNodeInner(n);
    const faBodyCtx = forAwaitCtxVar.get(n);
    const faBodyResume = faBodyCtx ? `${natId}.resumeCtx(${faBodyCtx}); ` : "";
    const bodyWrapped = forAwaitNonBlockBodies.has(n as ts.Statement)
      ? `{ ${faBodyResume}${natId}.checkTrapBus(); ${rendered} }`
      : rendered;
    const wrappedCond = condInvs
      ? `(${condInvs.map(renderInvCallSingleLine).join(", ")}, (${bodyWrapped}))`
      : bodyWrapped;
    const preEntries = loopWrappedTargets.get(n);
    let out = wrappedCond;
    if (preEntries && preEntries.length > 0) {
      const preChecks = preEntries.map((e) => `${renderInvCallSingleLine(e)};`).join(" ");
      out = `{ ${preChecks} ${out} }`;
    }
    const wrapCtx = forAwaitWrapCtxVar.get(n);
    const wrapResume = wrapCtx ? `${natId}.resumeCtx(${wrapCtx}); ` : "";
    if (forAwaitUsingWrappedTargets.has(n)) {
      out = `{ await using ${natId}_au${awaitUsingSeq++} = { [Symbol.asyncDispose]() { ${wrapResume}${natId}.checkTrapBus(); } }; ${out}; }`;
    } else if (forAwaitWrappedTargets.has(n)) {
      out = `{ ${out}; ${wrapResume}${natId}.checkTrapBus(); }`;
    }
    const exprCtxVar = asyncCtxInitExprBodies.get(n);
    if (exprCtxVar) {
      out = `{ const ${exprCtxVar} = ${natId}.captureCtx(); return (${out}); }`;
    }
    return out;
  };

  let needsInternalRuntime = false;
  const isolateExportSuffixes: string[] = [];
  if (opts?.isolateEntryNames && opts.isolateEntryNames.size > 0) {
    let isoIdx = 0;
    const prefix = opts.isolatePrefix ?? "";
    const seenIso = new Set<string>();
    for (const stmt of sf.statements) {
      if (stmt.kind !== SyntaxKind.FunctionDeclaration) continue;
      const fn = stmt as ts.FunctionDeclaration;
      if (!fn.body || !fn.name) continue;
      const name = fn.name.text;
      if (!opts.isolateEntryNames.has(name) || seenIso.has(name)) continue;
      seenIso.add(name);
      const exportName = `__triad_iso_${isoIdx++}`;
      const entryId = `${prefix}${exportName}_${name}`;
      needsInternalRuntime = true;
      isolateExportSuffixes.push(
        `export { ${name} as ${exportName} };\n${rtInternalId}.registerIsolateEntry(${JSON.stringify(entryId)}, ${name}, import.meta.url, ${JSON.stringify(exportName)});`,
      );
    }
  }

  let patchedTs = dirtyNodes.has(sf) ? spliceChildren(sf, 0, sf.text.length) : sf.text;
  if (isolateExportSuffixes.length > 0) {
    patchedTs = `${patchedTs}\n${isolateExportSuffixes.join("\n")}\n`;
  }
  const injectedImports: string[] = [];
  if (needsRuntime) {
    injectedImports.push(`import * as ${rtId} from ${JSON.stringify(coreSpecifier)};`);
  }
  if (needsInternalRuntime) {
    injectedImports.push(`import * as ${rtInternalId} from ${JSON.stringify(coreInternalSpecifier)};`);
  }
  if (needsNative && nativeBridge) {
    injectedImports.push(`import * as ${natId} from ${JSON.stringify(nativeBridge.specifier)};`);
  }
  if (injectedImports.length > 0) {
    const importStmt = injectedImports.join(" ");
    const insertOff = findRuntimeInsertOffset(sf);
    if (insertOff === 0) {
      patchedTs = `${importStmt} ${patchedTs}`;
    } else if (patchedTs[insertOff - 1] === "\n") {
      patchedTs = `${patchedTs.slice(0, insertOff)}${importStmt} ${patchedTs.slice(insertOff)}`;
    } else {
      const sep = patchedTs[insertOff - 1] === ";" ? " " : "; ";
      patchedTs = `${patchedTs.slice(0, insertOff)}${sep}${importStmt} ${patchedTs.slice(insertOff)}`;
    }
  }

  const smOpt = opts?.sourcemap === undefined ? true : opts.sourcemap;
  const esbuildRes = transformSync(patchedTs, {
    loader: "ts",
    format: "esm",
    target: "es2024",
    sourcefile: displayFile,
    sourcemap: smOpt,
  });

  return {
    code: esbuildRes.code,
    ...(esbuildRes.map ? { map: esbuildRes.map } : {}),
  };
}
