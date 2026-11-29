// Pure managed-layer TS -> ESM JS source rewriter (contracts, panic, test/Test positions,
// strict/rt bridge calls, and runtime T013 slice-overlap checks).
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { transformSync } from "esbuild";
import {
  FUNCTION_LIKE_SCOPE_KINDS,
  forEachBoundIdentifier,
  isAsyncFn,
  rangeOfNode,
  unwrapParens,
} from "./ast-utils.ts";
import {
  createCorePrimitiveResolver,
  extractLeadingRequiresCalls,
  type ForAllCallInfo,
} from "./contracts.ts";
import { emitGenDesc, resolveGenDescFromTypeNode } from "./gendesc.ts";
import type { IrModule, IrMutantSpec, IrRange } from "./ir.ts";
import {
  getFunctionDeclLayer,
  type SliceOverlapGroup,
  type StrictCheckResult,
} from "./strict-context.ts";
import { hasRawPtrStrictType } from "./strict-types.ts";
import {
  NodeFlags,
  SyntaxKind,
  TypeFlags,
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

export interface EmitManagedMutateTarget {
  readonly id: number;
  readonly name: string;
  readonly sourceName: string;
  readonly watchRequires?: boolean;
}

export interface EmitManagedMutateOptions {
  /** Module specifier/URL for the synthesized `__triad_mut.mjs` shared JS mutation controller. */
  readonly runtimeSpecifier: string;
  /** Target managed AST nodes (`FunctionDeclaration` / `MethodDeclaration`) -> target metadata. */
  readonly targets: ReadonlyMap<Node, EmitManagedMutateTarget>;
  /** Optional `// triad-equivalent[op,...]: reason` suppression check. */
  readonly isSuppressed?: (file: string, line: number, op: string) => boolean;
  /** Shared mutable mutant list (new JS mutants are appended with sequential 1-based IDs). */
  readonly mutants: IrMutantSpec[];
  /** Non-exported/top-level managed function names -> internal witness export aliases (`__triad_mut_fn_N`). */
  readonly witnessExports?: ReadonlyMap<string, string>;
}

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
  /** Optional Stage 4C-2 thin JS 1-build mutation instrumentation for `managed` functions & class methods. */
  readonly mutate?: EmitManagedMutateOptions;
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

function exprReferencesIdent(node: Node, target: ReadonlySet<string> | string): boolean {
  if (typeof target !== "string" && target.size === 0) return false;
  let found = false;
  const walk = (n: Node): void => {
    if (found || JS_TYPE_ONLY_KINDS.has(n.kind)) return;
    if (n.kind === SyntaxKind.Identifier) {
      const id = n as ts.Identifier;
      const p = id.parent;
      const isMemberName =
        (p?.kind === SyntaxKind.PropertyAccessExpression &&
          (p as ts.PropertyAccessExpression).name === id) ||
        (p?.kind === SyntaxKind.PropertyAssignment && (p as ts.PropertyAssignment).name === id);
      if (!isMemberName && (typeof target === "string" ? id.text === target : target.has(id.text))) {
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

// ---- Stage 4C-2 Managed JS Mutation Helpers ----

const JS_TYPE_ONLY_KINDS = new Set<SyntaxKind>([
  SyntaxKind.TypeReference,
  SyntaxKind.FunctionType,
  SyntaxKind.ConstructorType,
  SyntaxKind.TypeQuery,
  SyntaxKind.TypeLiteral,
  SyntaxKind.ArrayType,
  SyntaxKind.TupleType,
  SyntaxKind.OptionalType,
  SyntaxKind.RestType,
  SyntaxKind.UnionType,
  SyntaxKind.IntersectionType,
  SyntaxKind.ConditionalType,
  SyntaxKind.InferType,
  SyntaxKind.ParenthesizedType,
  SyntaxKind.ThisType,
  SyntaxKind.TypeOperator,
  SyntaxKind.IndexedAccessType,
  SyntaxKind.MappedType,
  SyntaxKind.LiteralType,
  SyntaxKind.NamedTupleMember,
  SyntaxKind.TemplateLiteralType,
  SyntaxKind.ImportType,
  SyntaxKind.TypePredicate,
  SyntaxKind.ExpressionWithTypeArguments,
  SyntaxKind.TypeParameter,
  SyntaxKind.PropertySignature,
  SyntaxKind.MethodSignature,
  SyntaxKind.CallSignature,
  SyntaxKind.ConstructSignature,
  SyntaxKind.IndexSignature,
  SyntaxKind.TypeAliasDeclaration,
  SyntaxKind.InterfaceDeclaration,
  SyntaxKind.Decorator,
]);

const JS_ARITH_BIN_OPS = new Map<SyntaxKind, { readonly op: string; readonly helper: string }>([
  [SyntaxKind.PlusToken, { op: "+ -> -", helper: "add" }],
  [SyntaxKind.MinusToken, { op: "- -> +", helper: "sub" }],
  [SyntaxKind.AsteriskToken, { op: "* -> +", helper: "mul" }],
]);

const JS_CMP_BIN_OPS = new Map<SyntaxKind, { readonly op: string; readonly helper: string }>([
  [SyntaxKind.LessThanToken, { op: "< -> <=", helper: "lt" }],
  [SyntaxKind.LessThanEqualsToken, { op: "<= -> <", helper: "le" }],
  [SyntaxKind.GreaterThanToken, { op: "> -> >=", helper: "gt" }],
  [SyntaxKind.GreaterThanEqualsToken, { op: ">= -> >", helper: "ge" }],
  [SyntaxKind.EqualsEqualsEqualsToken, { op: "=== -> !==", helper: "eq" }],
  [SyntaxKind.ExclamationEqualsEqualsToken, { op: "!== -> ===", helper: "ne" }],
]);

function isPureNumericJsType(t: Type | undefined): boolean {
  if (!t) return false;
  if ((t.flags & TypeFlags.NumberLike) !== 0) return true;
  if (t.isUnionType()) {
    const parts = t.getTypes() ?? [];
    return parts.length > 0 && parts.every((p) => isPureNumericJsType(p));
  }
  return false;
}

function isPureBigIntJsType(t: Type | undefined): boolean {
  if (!t) return false;
  if ((t.flags & TypeFlags.BigIntLike) !== 0) return true;
  if (t.isUnionType()) {
    const parts = t.getTypes() ?? [];
    return parts.length > 0 && parts.every((p) => isPureBigIntJsType(p));
  }
  return false;
}

function isUnionOrNullishJsType(t: Type | undefined): boolean {
  if (!t) return false;
  if ((t.flags & (TypeFlags.Null | TypeFlags.Undefined)) !== 0) return true;
  if (t.isUnionType()) {
    const parts = t.getTypes() ?? [];
    // Exclude plain `boolean` (`true | false`) from narrowing-union classification.
    if ((t.flags & TypeFlags.Boolean) !== 0) return false;
    return parts.length > 1;
  }
  return false;
}

function isNullOrUndefinedExpr(node: Node): boolean {
  const inner = unwrapParens(node);
  if (inner.kind === SyntaxKind.NullKeyword || inner.kind === SyntaxKind.VoidExpression) return true;
  return inner.kind === SyntaxKind.Identifier && (inner as ts.Identifier).text === "undefined";
}

function isTypeOfExpr(node: Node): boolean {
  return unwrapParens(node).kind === SyntaxKind.TypeOfExpression;
}

function isStaticNarrowingCheck(node: Node): boolean {
  const inner = unwrapParens(node);
  if (inner.kind === SyntaxKind.PrefixUnaryExpression) {
    const pu = inner as ts.PrefixUnaryExpression;
    if (pu.operator === SyntaxKind.ExclamationToken) return isStaticNarrowingCheck(pu.operand);
  }
  if (inner.kind === SyntaxKind.BinaryExpression) {
    const bin = inner as ts.BinaryExpression;
    const op = bin.operatorToken.kind;
    if (op === SyntaxKind.InstanceOfKeyword || op === SyntaxKind.InKeyword) return true;
    if (
      op === SyntaxKind.EqualsEqualsEqualsToken ||
      op === SyntaxKind.ExclamationEqualsEqualsToken ||
      op === SyntaxKind.EqualsEqualsToken ||
      op === SyntaxKind.ExclamationEqualsToken
    ) {
      if (
        isNullOrUndefinedExpr(bin.left) ||
        isNullOrUndefinedExpr(bin.right) ||
        isTypeOfExpr(bin.left) ||
        isTypeOfExpr(bin.right)
      ) {
        return true;
      }
    }
    if (op === SyntaxKind.AmpersandAmpersandToken || op === SyntaxKind.BarBarToken) {
      return isStaticNarrowingCheck(bin.left) || isStaticNarrowingCheck(bin.right);
    }
  }
  if (inner.kind === SyntaxKind.CallExpression) {
    const ce = unwrapParens((inner as ts.CallExpression).expression);
    if (ce.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = ce as ts.PropertyAccessExpression;
      const recv = unwrapParens(pa.expression);
      if (
        pa.name.text === "isArray" &&
        recv.kind === SyntaxKind.Identifier &&
        (recv as ts.Identifier).text === "Array"
      ) {
        return true;
      }
    }
  }
  return false;
}

function exprHasJsOwnershipOp(node: Node): boolean {
  let found = false;
  const walk = (n: Node): void => {
    if (found || JS_TYPE_ONLY_KINDS.has(n.kind)) return;
    if (n.kind === SyntaxKind.CallExpression) {
      const ce = unwrapParens((n as ts.CallExpression).expression);
      if (ce.kind === SyntaxKind.Identifier && (ce as ts.Identifier).text === "move") {
        found = true;
        return;
      }
      if (ce.kind === SyntaxKind.PropertyAccessExpression) {
        const name = (ce as ts.PropertyAccessExpression).name.text;
        if (name === "dispose" || name === "move") {
          found = true;
          return;
        }
      }
      if (ce.kind === SyntaxKind.ElementAccessExpression) {
        const arg = unwrapParens((ce as ts.ElementAccessExpression).argumentExpression);
        if (arg.kind === SyntaxKind.PropertyAccessExpression) {
          const pa = arg as ts.PropertyAccessExpression;
          if (pa.name.text === "dispose" || pa.name.text === "asyncDispose") {
            found = true;
            return;
          }
        }
      }
    }
    n.forEachChild(walk);
  };
  walk(node);
  return found;
}

function containsAwaitYieldSuperOrArgs(node: Node): boolean {
  let found = false;
  const walk = (n: Node): void => {
    if (found || JS_TYPE_ONLY_KINDS.has(n.kind)) return;
    if (n !== node && FUNCTION_LIKE_SCOPE_KINDS.has(n.kind)) return;
    if (
      n.kind === SyntaxKind.AwaitExpression ||
      n.kind === SyntaxKind.YieldExpression ||
      n.kind === SyntaxKind.SuperKeyword ||
      (n.kind === SyntaxKind.Identifier && (n as ts.Identifier).text === "arguments")
    ) {
      found = true;
      return;
    }
    n.forEachChild(walk);
  };
  walk(node);
  return found;
}

type JsInitFlow = "read" | "assigned" | "exited" | "escape" | "none";

function jsFlowStmts(stmts: readonly ts.Statement[], name: string): JsInitFlow {
  for (const s of stmts) {
    const r = jsFlowStmt(s, name);
    if (r === "read" || r === "assigned" || r === "exited") return r;
    if (r === "escape") return "none";
  }
  return "none";
}

function jsFlowStmt(s: ts.Statement, name: string): JsInitFlow {
  if (s.kind === SyntaxKind.Block) return jsFlowStmts((s as ts.Block).statements, name);
  if (s.kind === SyntaxKind.ExpressionStatement) {
    const expr = unwrapParens((s as ts.ExpressionStatement).expression);
    if (expr.kind === SyntaxKind.BinaryExpression) {
      const bin = expr as ts.BinaryExpression;
      if (bin.operatorToken.kind === SyntaxKind.EqualsToken) {
        const lhs = unwrapParens(bin.left);
        if (lhs.kind === SyntaxKind.Identifier && (lhs as ts.Identifier).text === name) {
          return exprReferencesIdent(bin.right, name) ? "read" : "assigned";
        }
      }
    }
    return exprReferencesIdent(expr, name) ? "read" : "none";
  }
  if (s.kind === SyntaxKind.ReturnStatement || s.kind === SyntaxKind.ThrowStatement) {
    const e = (s as ts.ReturnStatement | ts.ThrowStatement).expression;
    return e && exprReferencesIdent(e, name) ? "read" : "exited";
  }
  if (s.kind === SyntaxKind.BreakStatement || s.kind === SyntaxKind.ContinueStatement) {
    return "escape";
  }
  if (s.kind === SyntaxKind.IfStatement) {
    const ifs = s as ts.IfStatement;
    if (exprReferencesIdent(ifs.expression, name)) return "read";
    const t = jsFlowStmt(ifs.thenStatement, name);
    const e = ifs.elseStatement ? jsFlowStmt(ifs.elseStatement, name) : "none";
    if (t === "read" || e === "read") return "read";
    if (t === "escape" || e === "escape") return "escape";
    if ((t === "assigned" && (e === "assigned" || e === "exited")) || (e === "assigned" && t === "exited")) {
      return "assigned";
    }
    if (t === "exited" && e === "exited") return "exited";
    return "none";
  }
  return exprReferencesIdent(s, name) ? "read" : "none";
}

function unwrapDirectLitTarget(node: Node): Node {
  let cur = unwrapParens(node);
  while (
    cur.kind === SyntaxKind.AsExpression ||
    cur.kind === SyntaxKind.SatisfiesExpression ||
    cur.kind === SyntaxKind.TypeAssertionExpression ||
    cur.kind === SyntaxKind.NonNullExpression
  ) {
    cur = unwrapParens((cur as ts.AsExpression).expression);
  }
  return cur;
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
  const mutId = pickUniquePrefix(sf.text, "__triad_mut");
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

  const registerContinuesInIterLoop = (
    loopNode: ts.ForOfStatement | ts.ForInStatement,
    body: ts.Block,
    entries: readonly InvariantEntry[],
  ): void => {
    const ownLabels = new Set<string>();
    let cur: Node | undefined = loopNode.parent;
    while (cur?.kind === SyntaxKind.LabeledStatement) {
      ownLabels.add((cur as ts.LabeledStatement).label.text);
      cur = cur.parent;
    }
    const walkCont = (n: Node, loopDepth: number): void => {
      if (n !== body && FUNCTION_LIKE_SCOPE_KINDS.has(n.kind)) return;
      if (n.kind === SyntaxKind.ContinueStatement) {
        const cont = n as ts.ContinueStatement;
        if (cont.label === undefined ? loopDepth === 0 : ownLabels.has(cont.label.text)) {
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
              const preEntries = entries.filter((e) => !exprReferencesIdent(e.condExpr, boundNames));
              for (const e of entries) loopInvStmtRewrites.set(e.stmt, e);
              loopBodyEndInvs.set(body, entries);
              registerContinuesInIterLoop(fi, body, entries);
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

  // Stage 4C-2: Managed 1-build JS mutation instrumentation & loop/entry step fuel.
  const mutateOpt = opts?.mutate;
  let needsMut = false;
  const mutTargetBlocks = new Map<ts.Block, { readonly id: number; readonly watchRequires: boolean }>();
  const mutStepBlocks = new Set<ts.Block>();
  const mutStepNonBlockBodies = new Set<ts.Statement>();
  const mutStepExprBodies = new Set<Node>();
  const watchedRequiresCalls = new Map<ts.CallExpression, number>();
  type MutBinRewrite =
    | { readonly id: number; readonly kind: "helper"; readonly helper: string }
    | { readonly id: number; readonly kind: "assignHelper"; readonly helper: string; readonly ident: string }
    | {
        readonly id: number;
        readonly kind: "logic";
        readonly origOp: "&&" | "||";
        readonly altOp: "&&" | "||";
        readonly directBranch: boolean;
      };
  const mutBinRewrites = new Map<ts.BinaryExpression, MutBinRewrite>();
  const mutLitRewrites = new Map<Node, { readonly id: number; readonly alt: string }>();
  const mutCondWraps = new Map<Node, number>();
  const mutStmtDeletes = new Map<ts.ExpressionStatement, number>();

  if (mutateOpt) {
    const NATIVE_OWNED_NAMES = new Set([
      "Vec",
      "Pool",
      "Arena",
      "OwnedStruct",
      "RingTx",
      "RingRx",
      "CHandle",
      "Resource",
      "Port",
      "Ptr",
      "RtAudioBox",
    ]);
    const isNativeOwnedType = (t: Type | undefined, seen = new Set<number>()): boolean => {
      if (!t || seen.has(t.id)) return false;
      seen.add(t.id);
      if (t.isUnionType() || t.isIntersectionType()) {
        return (t.getTypes() ?? []).some((m) => isNativeOwnedType(m, seen));
      }
      const sym = ta.getOwnerSymbol(t);
      if (sym !== undefined && NATIVE_OWNED_NAMES.has(sym.name)) return true;
      const aliasSym = t.getAliasSymbol();
      if (aliasSym?.name === "Result") {
        return t.getAliasTypeArguments().some((a) => isNativeOwnedType(a, seen));
      }
      if ((t.flags & TypeFlags.Object) !== 0) {
        const kindProp = host.getPropertyOfType(t, "kind");
        if (kindProp) {
          const kindTy = host.getDeclaredSymbolType(kindProp);
          if (kindTy?.isStringLiteralType() && (kindTy.value === "ok" || kindTy.value === "err")) {
            const payloadProp = host.getPropertyOfType(t, kindTy.value === "ok" ? "value" : "error");
            const payloadTy = payloadProp ? host.getDeclaredSymbolType(payloadProp) : undefined;
            if (isNativeOwnedType(payloadTy, seen)) return true;
          }
        }
      }
      return false;
    };

    // Map strict/rt function names to per-parameter borrow flags (conservatively false if any overload/same-name fn moves).
    const strictParamIsBorrow = new Map<string, boolean[]>();
    if (nativeBridge) {
      for (const fn of nativeBridge.ir.fns) {
        const flags = fn.params.map((p) => p.ty.k === "ref" || p.ty.k === "mut");
        for (const key of [fn.sourceName, fn.name]) {
          const prev = strictParamIsBorrow.get(key);
          if (!prev) {
            strictParamIsBorrow.set(key, [...flags]);
          } else {
            const len = Math.max(prev.length, flags.length);
            for (let i = 0; i < len; i++) {
              prev[i] = Boolean(prev[i]) && Boolean(flags[i]);
            }
          }
        }
      }
    }

    // 1. Collect step-fuel locations across the whole managed file (skipping strict/rt & dropped tests).
    const testCallbackNodes = new Set<Node>();
    for (const tc of keptTestCalls) {
      if (tc.arguments[1]) testCallbackNodes.add(unwrapParens(tc.arguments[1]));
    }
    const contractRootNodes = new Set<Node>([
      ...requiresCalls,
      ...ensuresStmtRewrites.keys(),
      ...loopInvStmtRewrites.keys(),
    ]);
    for (const entries of loopCondOverrides.values()) {
      for (const e of entries) contractRootNodes.add(e.call);
    }
    for (const entries of forNoCondInvs.values()) {
      for (const e of entries) contractRootNodes.add(e.call);
    }
    for (const entries of loopWrappedTargets.values()) {
      for (const e of entries) contractRootNodes.add(e.call);
    }

    const scanFuel = (n: Node): void => {
      if (
        droppedTestStmts.has(n) ||
        strictTopFns.has(n as ts.FunctionDeclaration) ||
        JS_TYPE_ONLY_KINDS.has(n.kind) ||
        contractRootNodes.has(n)
      ) {
        return;
      }
      const target = mutateOpt.targets.get(n);
      if (target) {
        const fnLike = n as ts.FunctionLikeDeclaration;
        if (fnLike.body?.kind === SyntaxKind.Block) {
          const body = fnLike.body as ts.Block;
          let hasLeadReq = false;
          if (target.watchRequires) {
            const stmts = body.statements;
            let k = 0;
            while (
              k < stmts.length &&
              stmts[k]!.kind === SyntaxKind.ExpressionStatement &&
              (stmts[k] as ts.ExpressionStatement).expression.kind === SyntaxKind.StringLiteral
            ) {
              k++;
            }
            for (; k < stmts.length; k++) {
              const hit = directCoreStmt(stmts[k]!);
              if (hit?.kind === "requires" && hit.call.arguments.length === 1 && !hasSpreadArg(hit.call)) {
                watchedRequiresCalls.set(hit.call, target.id);
                hasLeadReq = true;
              } else if (hit?.kind === "ensures") {
                continue;
              } else {
                break;
              }
            }
          }
          mutTargetBlocks.set(body, { id: target.id, watchRequires: hasLeadReq });
          needsMut = true;
        }
      } else if (FUNCTION_LIKE_SCOPE_KINDS.has(n.kind) && !testCallbackNodes.has(n)) {
        const fnLike = n as ts.FunctionLikeDeclaration;
        if (fnLike.kind !== SyntaxKind.Constructor && fnLike.body) {
          if (fnLike.body.kind === SyntaxKind.Block) {
            mutStepBlocks.add(fnLike.body as ts.Block);
            needsMut = true;
          } else {
            mutStepExprBodies.add(fnLike.body);
            needsMut = true;
          }
        }
      } else if (LOOP_KINDS.has(n.kind)) {
        const lp = n as
          | ts.WhileStatement
          | ts.DoStatement
          | ts.ForStatement
          | ts.ForOfStatement
          | ts.ForInStatement;
        if (lp.statement.kind === SyntaxKind.Block) {
          mutStepBlocks.add(lp.statement as ts.Block);
        } else {
          mutStepNonBlockBodies.add(lp.statement);
        }
        needsMut = true;
      }
      n.forEachChild(scanFuel);
    };
    scanFuel(sf);

    // 2. Collect mutation candidates inside each target managed function / class method body.
    type RawCand =
      | {
          readonly kind: "arith";
          readonly target: EmitManagedMutateTarget;
          readonly bin: ts.BinaryExpression;
          readonly op: string;
          readonly helper: string;
          readonly assignIdent?: string;
          readonly checkNumPair?: readonly [Node, Node];
        }
      | {
          readonly kind: "cmp";
          readonly target: EmitManagedMutateTarget;
          readonly bin: ts.BinaryExpression;
          readonly op: string;
          readonly helper: string;
          readonly discObjs: readonly Node[];
        }
      | {
          readonly kind: "logic";
          readonly target: EmitManagedMutateTarget;
          readonly bin: ts.BinaryExpression;
          readonly origOp: "&&" | "||";
          readonly altOp: "&&" | "||";
          readonly directBranch: boolean;
          readonly leftNode: Node;
        }
      | {
          readonly kind: "cond";
          readonly target: EmitManagedMutateTarget;
          readonly condExpr: Node;
          readonly range: IrRange;
          readonly checkNodes: readonly Node[];
        }
      | {
          readonly kind: "lit";
          readonly target: EmitManagedMutateTarget;
          readonly node: Node;
          readonly op: string;
          readonly alt: string;
        }
      | {
          readonly kind: "del";
          readonly target: EmitManagedMutateTarget;
          readonly stmt: ts.ExpressionStatement;
          readonly exprNode: Node;
          readonly lhsNode?: Node;
          readonly ownedCheckNodes: readonly Node[];
        };

    const rawCands: RawCand[] = [];
    const typeQuerySet = new Set<Node>();
    const qType = (node: Node): void => {
      typeQuerySet.add(node);
    };

    const collectDiscObjs = (expr: Node, out: Node[]): void => {
      const inner = unwrapParens(expr);
      if (inner.kind === SyntaxKind.PrefixUnaryExpression) {
        collectDiscObjs((inner as ts.PrefixUnaryExpression).operand, out);
        return;
      }
      if (inner.kind === SyntaxKind.BinaryExpression) {
        const b = inner as ts.BinaryExpression;
        const op = b.operatorToken.kind;
        if (
          op === SyntaxKind.EqualsEqualsEqualsToken ||
          op === SyntaxKind.ExclamationEqualsEqualsToken ||
          op === SyntaxKind.EqualsEqualsToken ||
          op === SyntaxKind.ExclamationEqualsToken
        ) {
          const l = unwrapParens(b.left);
          const r = unwrapParens(b.right);
          if (l.kind === SyntaxKind.PropertyAccessExpression) {
            out.push((l as ts.PropertyAccessExpression).expression);
          }
          if (r.kind === SyntaxKind.PropertyAccessExpression) {
            out.push((r as ts.PropertyAccessExpression).expression);
          }
        } else if (op === SyntaxKind.AmpersandAmpersandToken || op === SyntaxKind.BarBarToken) {
          collectDiscObjs(b.left, out);
          collectDiscObjs(b.right, out);
        }
      }
    };

    const walkTarget = (target: EmitManagedMutateTarget, rootBody: ts.Block): void => {
      const skippedLitNodes = new Set<Node>();
      const handledNegOperands = new Set<Node>();
      const constGuardAliases = new Set<string>();
      let inForStepDepth = 0;

      const markStmtListSkips = (stmts: readonly ts.Statement[]): void => {
        for (let i = 0; i < stmts.length; i++) {
          const st = stmts[i]!;
          if (st.kind !== SyntaxKind.VariableStatement) continue;
          const dl = (st as ts.VariableStatement).declarationList;
          const isLet = (dl.flags & (NodeFlags.Const | NodeFlags.Using | NodeFlags.AwaitUsing)) === 0;
          const isConst = (dl.flags & NodeFlags.Const) !== 0;
          for (const vd of dl.declarations) {
            if (!vd.initializer || vd.name.kind !== SyntaxKind.Identifier) continue;
            const name = (vd.name as ts.Identifier).text;
            if (isConst) {
              if (isStaticNarrowingCheck(vd.initializer)) {
                constGuardAliases.add(name);
              } else {
                const objs: Node[] = [];
                collectDiscObjs(vd.initializer, objs);
                if (objs.length > 0) constGuardAliases.add(name);
              }
            }
            if (isLet && jsFlowStmts(stmts.slice(i + 1), name) === "assigned") {
              skippedLitNodes.add(unwrapDirectLitTarget(vd.initializer));
            }
          }
        }
      };

      const visit = (n: Node): void => {
        if (
          JS_TYPE_ONLY_KINDS.has(n.kind) ||
          contractRootNodes.has(n) ||
          droppedStmts.has(n) ||
          droppedTestStmts.has(n) ||
          strictTopFns.has(n as ts.FunctionDeclaration) ||
          n.kind === SyntaxKind.ImportDeclaration ||
          n.kind === SyntaxKind.ExportDeclaration ||
          n.kind === SyntaxKind.EnumDeclaration
        ) {
          return;
        }
        // Skip nested target functions (they are visited under their own target ID).
        if (n !== rootBody && mutateOpt.targets.has(n)) return;

        if (
          n.kind === SyntaxKind.Block ||
          n.kind === SyntaxKind.CaseClause ||
          n.kind === SyntaxKind.DefaultClause
        ) {
          markStmtListSkips((n as ts.Block | ts.CaseClause | ts.DefaultClause).statements);
        }

        if (n.kind === SyntaxKind.CaseClause) {
          const cc = n as ts.CaseClause;
          skippedLitNodes.add(unwrapDirectLitTarget(cc.expression));
          for (const st of cc.statements) visit(st);
          return;
        }

        if (
          n.kind === SyntaxKind.AsExpression ||
          n.kind === SyntaxKind.SatisfiesExpression ||
          n.kind === SyntaxKind.TypeAssertionExpression
        ) {
          visit((n as ts.AsExpression).expression);
          return;
        }

        if (n.kind === SyntaxKind.VariableDeclaration) {
          const vd = n as ts.VariableDeclaration;
          if (vd.initializer) visit(vd.initializer);
          return;
        }

        if (n.kind === SyntaxKind.Parameter) {
          const p = n as ts.ParameterDeclaration;
          if (p.initializer) visit(p.initializer);
          return;
        }

        if (n.kind === SyntaxKind.PropertyAssignment || n.kind === SyntaxKind.PropertyDeclaration) {
          const prop = n as ts.PropertyAssignment | ts.PropertyDeclaration;
          if (prop.name.kind === SyntaxKind.ComputedPropertyName) {
            visit((prop.name as ts.ComputedPropertyName).expression);
          }
          if (prop.initializer) visit(prop.initializer);
          return;
        }

        if (n.kind === SyntaxKind.PropertyAccessExpression) {
          visit((n as ts.PropertyAccessExpression).expression);
          return;
        }

        if (n.kind === SyntaxKind.CallExpression || n.kind === SyntaxKind.NewExpression) {
          const call = n as ts.CallExpression;
          if (n.kind === SyntaxKind.CallExpression) {
            if (keptTestCalls.has(call) || requiresCalls.has(call) || panicCalls.has(call)) return;
            const callee = unwrapParens(call.expression);
            if (callee.kind === SyntaxKind.PropertyAccessExpression && call.arguments.length >= 1) {
              const pa = callee as ts.PropertyAccessExpression;
              if (pa.name.text === "create") {
                const recv = unwrapParens(pa.expression);
                const recvName =
                  recv.kind === SyntaxKind.Identifier
                    ? (recv as ts.Identifier).text
                    : recv.kind === SyntaxKind.PropertyAccessExpression
                      ? (recv as ts.PropertyAccessExpression).name.text
                      : "";
                if (recvName === "Vec" || recvName === "Pool" || recvName === "Ring") {
                  skippedLitNodes.add(unwrapDirectLitTarget(call.arguments[0]!));
                }
              }
            }
          }
          visit(call.expression);
          for (const arg of call.arguments ?? []) visit(arg);
          return;
        }

        if (n.kind === SyntaxKind.WhileStatement || n.kind === SyntaxKind.DoStatement) {
          const lp = n as ts.WhileStatement | ts.DoStatement;
          const unwrapped = unwrapDirectLitTarget(lp.expression);
          if (unwrapped.kind === SyntaxKind.TrueKeyword) {
            skippedLitNodes.add(unwrapped);
          }
          visit(lp.expression);
          visit(lp.statement);
          return;
        }

        if (n.kind === SyntaxKind.ForStatement) {
          const fs = n as ts.ForStatement;
          if (fs.initializer) visit(fs.initializer);
          if (fs.condition) visit(fs.condition);
          if (fs.incrementor) {
            inForStepDepth++;
            try {
              visit(fs.incrementor);
            } finally {
              inForStepDepth--;
            }
          }
          visit(fs.statement);
          return;
        }

        if (n.kind === SyntaxKind.ExpressionStatement) {
          const es = n as ts.ExpressionStatement;
          const expr = unwrapParens(es.expression);
          const isSpecial =
            expr.kind === SyntaxKind.StringLiteral ||
            (expr.kind === SyntaxKind.CallExpression &&
              (keptTestCalls.has(expr as ts.CallExpression) ||
                requiresCalls.has(expr as ts.CallExpression) ||
                panicCalls.has(expr as ts.CallExpression)));
          if (!isSpecial && !exprHasJsOwnershipOp(expr)) {
            let lhsNode: Node | undefined;
            let skipDel = false;
            if (expr.kind === SyntaxKind.BinaryExpression) {
              const b = expr as ts.BinaryExpression;
              const op = b.operatorToken.kind;
              if (op >= SyntaxKind.FirstAssignment && op <= SyntaxKind.LastAssignment) {
                const lhs = unwrapParens(b.left);
                if (
                  lhs.kind === SyntaxKind.PropertyAccessExpression &&
                  (lhs as ts.PropertyAccessExpression).name.text === "kind"
                ) {
                  skipDel = true;
                } else {
                  lhsNode = lhs;
                  qType(lhs);
                }
              }
            }
            if (!skipDel) {
              const ownedCheckNodes: Node[] = [];
              const collectOwnedChecks = (node: Node): void => {
                if (JS_TYPE_ONLY_KINDS.has(node.kind) || FUNCTION_LIKE_SCOPE_KINDS.has(node.kind)) return;
                if (node.kind === SyntaxKind.CallExpression || node.kind === SyntaxKind.NewExpression) {
                  const ce = node as ts.CallExpression | ts.NewExpression;
                  const callee = unwrapParens(ce.expression);
                  let borrowFlags: readonly boolean[] | undefined;
                  if (node.kind === SyntaxKind.CallExpression) {
                    if (callee.kind === SyntaxKind.Identifier) {
                      borrowFlags = strictParamIsBorrow.get((callee as ts.Identifier).text);
                    } else if (callee.kind === SyntaxKind.PropertyAccessExpression) {
                      const pa = callee as ts.PropertyAccessExpression;
                      if (pa.name.text === "close" || pa.name.text === "free") {
                        ownedCheckNodes.push(pa.expression);
                        qType(pa.expression);
                      }
                    }
                  }
                  const args = ce.arguments ?? [];
                  for (let ai = 0; ai < args.length; ai++) {
                    if (borrowFlags?.[ai] === true) continue;
                    const arg = args[ai]!;
                    ownedCheckNodes.push(arg);
                    qType(arg);
                  }
                }
                node.forEachChild(collectOwnedChecks);
              };
              collectOwnedChecks(expr);
              qType(expr);
              rawCands.push({
                kind: "del",
                target,
                stmt: es,
                exprNode: expr,
                ...(lhsNode ? { lhsNode } : {}),
                ownedCheckNodes,
              });
            }
          }
          visit(es.expression);
          return;
        }

        if (n.kind === SyntaxKind.IfStatement) {
          const ifs = n as ts.IfStatement;
          const cond = ifs.expression;
          const innerCond = unwrapParens(cond);
          const isGuardAlias =
            (innerCond.kind === SyntaxKind.Identifier &&
              constGuardAliases.has((innerCond as ts.Identifier).text)) ||
            (innerCond.kind === SyntaxKind.PrefixUnaryExpression &&
              (innerCond as ts.PrefixUnaryExpression).operator === SyntaxKind.ExclamationToken &&
              unwrapParens((innerCond as ts.PrefixUnaryExpression).operand).kind === SyntaxKind.Identifier &&
              constGuardAliases.has(
                (unwrapParens((innerCond as ts.PrefixUnaryExpression).operand) as ts.Identifier).text,
              ));
          if (!isStaticNarrowingCheck(cond) && !isGuardAlias) {
            const checkNodes: Node[] = [cond];
            collectDiscObjs(cond, checkNodes);
            for (const cn of checkNodes) qType(cn);
            const sPos = sf.getLineAndCharacterOfPosition(ifs.getStart(sf));
            const ePos = sf.getLineAndCharacterOfPosition(cond.getEnd());
            rawCands.push({
              kind: "cond",
              target,
              condExpr: cond,
              range: {
                start: { line: sPos.line + 1, col: sPos.character + 1 },
                end: { line: ePos.line + 1, col: ePos.character + 1 },
              },
              checkNodes,
            });
          }
          visit(ifs.expression);
          visit(ifs.thenStatement);
          if (ifs.elseStatement) visit(ifs.elseStatement);
          return;
        }

        if (n.kind === SyntaxKind.ConditionalExpression) {
          const ce = n as ts.ConditionalExpression;
          const cond = ce.condition;
          const innerCond = unwrapParens(cond);
          const isGuardAlias =
            innerCond.kind === SyntaxKind.Identifier &&
            constGuardAliases.has((innerCond as ts.Identifier).text);
          if (!isStaticNarrowingCheck(cond) && !isGuardAlias) {
            const checkNodes: Node[] = [cond];
            collectDiscObjs(cond, checkNodes);
            for (const cn of checkNodes) qType(cn);
            rawCands.push({
              kind: "cond",
              target,
              condExpr: cond,
              range: rangeOfNode(sf, ce),
              checkNodes,
            });
          }
          visit(ce.condition);
          visit(ce.whenTrue);
          visit(ce.whenFalse);
          return;
        }

        if (n.kind === SyntaxKind.BinaryExpression) {
          const bin = n as ts.BinaryExpression;
          const op = bin.operatorToken.kind;
          const arith = JS_ARITH_BIN_OPS.get(op);
          if (arith) {
            if (op === SyntaxKind.PlusToken) {
              qType(bin.left);
              qType(bin.right);
              rawCands.push({
                kind: "arith",
                target,
                bin,
                op: arith.op,
                helper: arith.helper,
                checkNumPair: [bin.left, bin.right],
              });
            } else {
              rawCands.push({ kind: "arith", target, bin, op: arith.op, helper: arith.helper });
            }
          } else if (
            (op === SyntaxKind.PlusEqualsToken ||
              op === SyntaxKind.MinusEqualsToken ||
              op === SyntaxKind.AsteriskEqualsToken) &&
            unwrapParens(bin.left).kind === SyntaxKind.Identifier
          ) {
            const ident = (unwrapParens(bin.left) as ts.Identifier).text;
            const info =
              op === SyntaxKind.PlusEqualsToken
                ? { op: "+ -> -", helper: "add" }
                : op === SyntaxKind.MinusEqualsToken
                  ? { op: "- -> +", helper: "sub" }
                  : { op: "* -> +", helper: "mul" };
            if (op === SyntaxKind.PlusEqualsToken) {
              qType(bin.left);
              qType(bin.right);
              rawCands.push({
                kind: "arith",
                target,
                bin,
                op: info.op,
                helper: info.helper,
                assignIdent: ident,
                checkNumPair: [bin.left, bin.right],
              });
            } else {
              rawCands.push({
                kind: "arith",
                target,
                bin,
                op: info.op,
                helper: info.helper,
                assignIdent: ident,
              });
            }
          } else {
            const cmp = JS_CMP_BIN_OPS.get(op);
            if (cmp) {
              const isEq =
                op === SyntaxKind.EqualsEqualsEqualsToken ||
                op === SyntaxKind.ExclamationEqualsEqualsToken;
              if (
                !isEq ||
                (!isNullOrUndefinedExpr(bin.left) &&
                  !isNullOrUndefinedExpr(bin.right) &&
                  !isTypeOfExpr(bin.left) &&
                  !isTypeOfExpr(bin.right))
              ) {
                const discObjs: Node[] = [];
                if (isEq) {
                  collectDiscObjs(bin, discObjs);
                  for (const o of discObjs) qType(o);
                }
                rawCands.push({ kind: "cmp", target, bin, op: cmp.op, helper: cmp.helper, discObjs });
              }
            } else if (
              op === SyntaxKind.AmpersandAmpersandToken ||
              op === SyntaxKind.BarBarToken
            ) {
              const innerL = unwrapParens(bin.left);
              const isAlias =
                innerL.kind === SyntaxKind.Identifier &&
                constGuardAliases.has((innerL as ts.Identifier).text);
              if (!isStaticNarrowingCheck(bin.left) && !isAlias) {
                qType(bin.left);
                const origOp = op === SyntaxKind.AmpersandAmpersandToken ? "&&" : "||";
                const altOp = origOp === "&&" ? "||" : "&&";
                rawCands.push({
                  kind: "logic",
                  target,
                  bin,
                  origOp,
                  altOp,
                  directBranch: containsAwaitYieldSuperOrArgs(bin.right),
                  leftNode: bin.left,
                });
              }
            }
          }
          visit(bin.left);
          visit(bin.right);
          return;
        }

        if (n.kind === SyntaxKind.PrefixUnaryExpression) {
          const pu = n as ts.PrefixUnaryExpression;
          if (
            pu.operator === SyntaxKind.MinusToken &&
            (pu.operand.kind === SyntaxKind.NumericLiteral || pu.operand.kind === SyntaxKind.BigIntLiteral)
          ) {
            if (!skippedLitNodes.has(pu) && !skippedLitNodes.has(pu.operand)) {
              const isBig = pu.operand.kind === SyntaxKind.BigIntLiteral;
              const rawStr = (pu.operand as ts.NumericLiteral | ts.BigIntLiteral).text.replace(/_/g, "");
              const isZero = isBig ? BigInt(rawStr.slice(0, -1)) === 0n : Number(rawStr) === 0;
              if (isZero || inForStepDepth === 0) {
                handledNegOperands.add(pu.operand);
                rawCands.push({
                  kind: "lit",
                  target,
                  node: pu,
                  op: isZero ? "0 -> 1" : "num -> 0",
                  alt: isBig ? (isZero ? "1n" : "0n") : isZero ? "1" : "0",
                });
                return;
              }
            }
            handledNegOperands.add(pu.operand);
            return;
          }
        }

        if (
          (n.kind === SyntaxKind.NumericLiteral || n.kind === SyntaxKind.BigIntLiteral) &&
          !handledNegOperands.has(n) &&
          !skippedLitNodes.has(n)
        ) {
          const isBig = n.kind === SyntaxKind.BigIntLiteral;
          const rawStr = (n as ts.NumericLiteral | ts.BigIntLiteral).text.replace(/_/g, "");
          const isFiniteVal = isBig ? true : Number.isFinite(Number(rawStr));
          if (isFiniteVal) {
            const isZero = isBig ? BigInt(rawStr.slice(0, -1)) === 0n : Number(rawStr) === 0;
            if (isZero || inForStepDepth === 0) {
              rawCands.push({
                kind: "lit",
                target,
                node: n,
                op: isZero ? "0 -> 1" : "num -> 0",
                alt: isBig ? (isZero ? "1n" : "0n") : isZero ? "1" : "0",
              });
            }
          }
          return;
        }

        if (
          (n.kind === SyntaxKind.TrueKeyword || n.kind === SyntaxKind.FalseKeyword) &&
          !skippedLitNodes.has(n)
        ) {
          const isTrue = n.kind === SyntaxKind.TrueKeyword;
          rawCands.push({
            kind: "lit",
            target,
            node: n,
            op: isTrue ? "true -> false" : "false -> true",
            alt: isTrue ? "false" : "true",
          });
          return;
        }

        if (FUNCTION_LIKE_SCOPE_KINDS.has(n.kind)) {
          const fnLike = n as ts.FunctionLikeDeclaration;
          for (const p of fnLike.parameters) {
            if (p.initializer) visit(p.initializer);
          }
          if (fnLike.body) visit(fnLike.body);
          return;
        }

        n.forEachChild(visit);
      };

      visit(rootBody);
    };

    for (const [node, target] of mutateOpt.targets) {
      const fnLike = node as ts.FunctionLikeDeclaration;
      if (fnLike.body?.kind === SyntaxKind.Block) {
        walkTarget(target, fnLike.body as ts.Block);
      }
    }

    // 3. Single batch type query for all managed mutation guards.
    const typeByNode = new Map<Node, Type | undefined>();
    if (typeQuerySet.size > 0) {
      const qNodes = [...typeQuerySet];
      const { types } = host.batchGetTypes(qNodes);
      for (let i = 0; i < qNodes.length; i++) {
        typeByNode.set(qNodes[i]!, types[i]);
      }
    }

    const addManagedMutant = (
      target: EmitManagedMutateTarget,
      op: string,
      range: IrRange,
      isDeleteStmt = false,
    ): number | undefined => {
      if (mutateOpt.isSuppressed?.(canonFile, range.start.line, op)) return undefined;
      const id = mutateOpt.mutants.length + 1;
      mutateOpt.mutants.push({
        id,
        fnId: target.id,
        fn: target.name,
        sourceName: target.sourceName,
        file: canonFile,
        op,
        range,
        isDeleteStmt,
      });
      needsMut = true;
      return id;
    };

    for (const c of rawCands) {
      switch (c.kind) {
        case "arith": {
          if (c.checkNumPair) {
            const lt = typeByNode.get(c.checkNumPair[0]);
            const rt = typeByNode.get(c.checkNumPair[1]);
            const ok =
              (isPureNumericJsType(lt) && isPureNumericJsType(rt)) ||
              (isPureBigIntJsType(lt) && isPureBigIntJsType(rt));
            if (!ok) break;
          }
          const id = addManagedMutant(c.target, c.op, rangeOfNode(sf, c.bin));
          if (id !== undefined) {
            mutBinRewrites.set(
              c.bin,
              c.assignIdent !== undefined
                ? { id, kind: "assignHelper", helper: c.helper, ident: c.assignIdent }
                : { id, kind: "helper", helper: c.helper },
            );
          }
          break;
        }
        case "cmp": {
          if (c.discObjs.some((o) => isUnionOrNullishJsType(typeByNode.get(o)))) break;
          const id = addManagedMutant(c.target, c.op, rangeOfNode(sf, c.bin));
          if (id !== undefined) {
            mutBinRewrites.set(c.bin, { id, kind: "helper", helper: c.helper });
          }
          break;
        }
        case "logic": {
          if (isUnionOrNullishJsType(typeByNode.get(c.leftNode))) break;
          const id = addManagedMutant(c.target, `${c.origOp} -> ${c.altOp}`, rangeOfNode(sf, c.bin));
          if (id !== undefined) {
            mutBinRewrites.set(c.bin, {
              id,
              kind: "logic",
              origOp: c.origOp,
              altOp: c.altOp,
              directBranch: c.directBranch,
            });
          }
          break;
        }
        case "cond": {
          if (c.checkNodes.some((n) => isUnionOrNullishJsType(typeByNode.get(n)))) break;
          const id = addManagedMutant(c.target, "cond -> !cond", c.range);
          if (id !== undefined) {
            mutCondWraps.set(c.condExpr, id);
          }
          break;
        }
        case "lit": {
          const id = addManagedMutant(c.target, c.op, rangeOfNode(sf, c.node));
          if (id !== undefined) {
            mutLitRewrites.set(c.node, { id, alt: c.alt });
          }
          break;
        }
        case "del": {
          const et = typeByNode.get(c.exprNode);
          if (et && ((et.flags & TypeFlags.Never) !== 0 || isNativeOwnedType(et))) break;
          if (c.lhsNode) {
            const lt = typeByNode.get(c.lhsNode);
            if (isUnionOrNullishJsType(lt) || isNativeOwnedType(lt) || (lt && ta.hasCapabilityMarker(lt))) {
              break;
            }
          }
          if (c.ownedCheckNodes.some((node) => isNativeOwnedType(typeByNode.get(node)))) break;
          const id = addManagedMutant(c.target, "delete-stmt", rangeOfNode(sf, c.stmt), true);
          if (id !== undefined) {
            mutStmtDeletes.set(c.stmt, id);
          }
          break;
        }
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
  for (const n of mutTargetBlocks.keys()) markDirty(n);
  for (const n of mutStepBlocks) markDirty(n);
  for (const n of mutStepNonBlockBodies) markDirty(n);
  for (const n of mutStepExprBodies) markDirty(n);
  for (const n of watchedRequiresCalls.keys()) markDirty(n);
  for (const n of mutBinRewrites.keys()) markDirty(n);
  for (const n of mutLitRewrites.keys()) markDirty(n);
  for (const n of mutCondWraps.keys()) markDirty(n);
  for (const n of mutStmtDeletes.keys()) markDirty(n);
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
    const callQdot = call.questionDotToken ? "?." : "";
    if (callee.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = callee as ts.PropertyAccessExpression;
      const recv = unwrapParens(pa.expression);
      const propText = sf.text.slice(pa.name.getStart(sf), pa.name.getEnd());
      if (recv.kind === SyntaxKind.SuperKeyword) {
        const valTail = argValues.length > 0 ? `, ${argValues.join(", ")}` : "";
        return `${natId}.run((${paramNames.join(", ")}) => (${checksPrefix}super.${propText}${callQdot}(${argsJoined}))${valTail})`;
      }
      const recvParam = `${natId}_c${id}_r`;
      const allParams = [recvParam, ...paramNames].join(", ");
      const allValues = [renderNode(pa.expression), ...argValues].join(", ");
      const paQdot = pa.questionDotToken ? "?." : ".";
      const callExpr =
        pa.questionDotToken
          ? `(${recvParam} == null ? undefined : (${checksPrefix}${recvParam}.${propText}${callQdot}(${argsJoined})))`
          : `(${checksPrefix}${recvParam}${paQdot}${propText}${callQdot}(${argsJoined}))`;
      return `${natId}.run((${allParams}) => ${callExpr}, ${allValues})`;
    }

    if (callee.kind === SyntaxKind.ElementAccessExpression) {
      const ea = callee as ts.ElementAccessExpression;
      const recv = unwrapParens(ea.expression);
      const keyParam = `${natId}_c${id}_k`;
      if (recv.kind === SyntaxKind.SuperKeyword) {
        const allParams = [keyParam, ...paramNames].join(", ");
        const allValues = [renderNode(ea.argumentExpression), ...argValues].join(", ");
        return `${natId}.run((${allParams}) => (${checksPrefix}super[${keyParam}]${callQdot}(${argsJoined})), ${allValues})`;
      }
      const recvParam = `${natId}_c${id}_r`;
      const allParams = [recvParam, keyParam, ...paramNames].join(", ");
      const allValues = [
        renderNode(ea.expression),
        renderNode(ea.argumentExpression),
        ...argValues,
      ].join(", ");
      const callExpr = ea.questionDotToken
        ? `(${recvParam} == null ? undefined : (${checksPrefix}${recvParam}[${keyParam}]${callQdot}(${argsJoined})))`
        : `(${checksPrefix}${recvParam}[${keyParam}]${callQdot}(${argsJoined}))`;
      return `${natId}.run((${allParams}) => ${callExpr}, ${allValues})`;
    }

    const fnParam = `${natId}_c${id}_f`;
    const allParams = [fnParam, ...paramNames].join(", ");
    const allValues = [renderNode(call.expression), ...argValues].join(", ");
    const callExpr = call.questionDotToken
      ? `(${fnParam} == null ? undefined : (${checksPrefix}${fnParam}(${argsJoined})))`
      : `(${checksPrefix}${fnParam}(${argsJoined}))`;
    return `${natId}.run((${allParams}) => ${callExpr}, ${allValues})`;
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
          ? `${natId}.afterAwait(await (${renderNode(ae.expression)}), ${cVar})`
          : `${natId}.afterAwait(await (${renderNode(ae.expression)}))`,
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
      const cont = n as ts.ContinueStatement;
      const contInvs = continueRewrites.get(cont);
      if (contInvs) {
        const checks = contInvs.map((e) => `${renderInvCallSingleLine(e)};`).join(" ");
        const stmt = cont.label ? `continue ${cont.label.text};` : "continue;";
        return preserveNewlines(origText, `{ ${checks} ${stmt} }`);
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
        const watchFnId = watchedRequiresCalls.get(call);
        if (watchFnId !== undefined) {
          return preserveNewlines(
            origText,
            `${mutId}.ownReq(${watchFnId}, ${renderNode(call.arguments[0]!)}, ${posLit(call)})`,
          );
        }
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
    const mutLit = mutLitRewrites.get(n);
    if (mutLit) {
      return preserveNewlines(origText, `${mutId}.lit(${mutLit.id}, ${origText}, ${mutLit.alt})`);
    }
    if (n.kind === SyntaxKind.BinaryExpression) {
      const mutBin = mutBinRewrites.get(n as ts.BinaryExpression);
      if (mutBin) {
        const bin = n as ts.BinaryExpression;
        const rStr = renderNode(bin.right);
        const bareStmtExpr =
          n.parent?.kind === SyntaxKind.ExpressionStatement && !origText.startsWith("(");
        if (mutBin.kind === "assignHelper") {
          const expr = `${mutBin.ident} = ${mutId}.${mutBin.helper}(${mutBin.id}, ${mutBin.ident}, (${rStr}))`;
          return preserveNewlines(origText, bareStmtExpr ? expr : `(${expr})`);
        }
        const lStr = renderNode(bin.left);
        if (mutBin.kind === "helper") {
          return preserveNewlines(
            origText,
            `${mutId}.${mutBin.helper}(${mutBin.id}, (${lStr}), (${rStr}))`,
          );
        }
        if (mutBin.directBranch) {
          const expr = `${mutId}.hit(${mutBin.id}) ? ((${lStr}) ${mutBin.altOp} (${rStr})) : ((${lStr}) ${mutBin.origOp} (${rStr}))`;
          return preserveNewlines(origText, bareStmtExpr ? expr : `(${expr})`);
        }
        const mv = `${mutId}_v`;
        const cond =
          mutBin.origOp === "&&"
            ? `(${mutId}.hit(${mutBin.id}) ? !${mv} : ${mv})`
            : `(${mutId}.hit(${mutBin.id}) ? ${mv} : !${mv})`;
        const iife = `((${mv}) => (${cond} ? (${rStr}) : ${mv}))(${lStr})`;
        return preserveNewlines(origText, bareStmtExpr ? `void ${iife}` : `(${iife})`);
      }
    }
    if (n.kind === SyntaxKind.ExpressionStatement) {
      const delId = mutStmtDeletes.get(n as ts.ExpressionStatement);
      if (delId !== undefined) {
        const body = spliceChildren(n, n.getStart(sf), n.getEnd());
        return preserveNewlines(origText, `{ if (!${mutId}.hit(${delId})) { ${body} } }`);
      }
      if (
        !origText.startsWith("(") &&
        (n.parent?.kind === SyntaxKind.Block ||
          n.parent?.kind === SyntaxKind.SourceFile ||
          n.parent?.kind === SyntaxKind.CaseClause ||
          n.parent?.kind === SyntaxKind.DefaultClause)
      ) {
        const body = spliceChildren(n, n.getStart(sf), n.getEnd());
        if (body.trimStart().startsWith("(")) {
          return preserveNewlines(origText, `;${body}`);
        }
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
      const mutTarget = mutTargetBlocks.get(b);
      const mutStep = !mutTarget && mutStepBlocks.has(b);
      if (ensPlan || endInvs || isForAwaitBody || initCtxVar || resumeVar || mutTarget || mutStep) {
        const start = b.getStart(sf);
        const end = b.getEnd();
        const headParts: string[] = [];
        if (initCtxVar) headParts.push(`const ${initCtxVar} = ${natId}.captureCtx();`);
        if (resumeVar) headParts.push(`${natId}.resumeCtx(${resumeVar});`);
        if (isForAwaitBody) headParts.push(`${natId}.checkTrapBus();`);
        if (mutTarget) {
          if (mutTarget.watchRequires) {
            headParts.push(`${mutId}.fn(${mutTarget.id}); ${mutId}.enter(${mutTarget.id}); try {`);
          } else {
            headParts.push(`${mutId}.fn(${mutTarget.id});`);
          }
        } else if (mutStep) {
          headParts.push(`${mutId}.step();`);
        }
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
        const watchClose = mutTarget?.watchRequires
          ? ` } finally { ${mutId}.leave(${mutTarget.id}); }`
          : "";
        if (tailParts.length === 0 && !watchClose) {
          return `${inner} }`;
        }
        if (tailParts.length === 0) {
          return `${inner}${watchClose} }`;
        }
        return `${inner}; ${tailParts.join(" ")}${watchClose} }`;
      }
    }

    return spliceChildren(n, n.getStart(sf), n.getEnd());
  };

  const renderNode = (n: Node): string => {
    const condInvs = loopCondOverrides.get(n);
    const renderedRaw = renderNodeInner(n);
    const mutCondId = mutCondWraps.get(n);
    const rendered =
      mutCondId !== undefined ? `${mutId}.cond(${mutCondId}, (${renderedRaw}))` : renderedRaw;
    const faBodyCtx = forAwaitCtxVar.get(n);
    const faBodyResume = faBodyCtx ? `${natId}.resumeCtx(${faBodyCtx}); ` : "";
    const isFaNonBlock = forAwaitNonBlockBodies.has(n as ts.Statement);
    const isMutStepNonBlock = mutStepNonBlockBodies.has(n as ts.Statement);
    const bodyWrapped = isFaNonBlock
      ? `{ ${faBodyResume}${natId}.checkTrapBus(); ${isMutStepNonBlock ? `${mutId}.step(); ` : ""}${rendered} }`
      : isMutStepNonBlock
        ? `{ ${mutId}.step(); ${rendered} }`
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
    if (mutStepExprBodies.has(n)) {
      out = `(${mutId}.step(), (${out}))`;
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
  const witnessExportSuffixes: string[] = [];
  if (mutateOpt?.witnessExports && mutateOpt.witnessExports.size > 0) {
    for (const [origName, aliasName] of mutateOpt.witnessExports) {
      witnessExportSuffixes.push(`export { ${origName} as ${aliasName} };`);
    }
  }

  let patchedTs = dirtyNodes.has(sf) ? spliceChildren(sf, 0, sf.text.length) : sf.text;
  if (isolateExportSuffixes.length > 0) {
    patchedTs = `${patchedTs}\n${isolateExportSuffixes.join("\n")}\n`;
  }
  if (witnessExportSuffixes.length > 0) {
    patchedTs = `${patchedTs}\n${witnessExportSuffixes.join("\n")}\n`;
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
  if (needsMut && mutateOpt) {
    injectedImports.push(`import * as ${mutId} from ${JSON.stringify(mutateOpt.runtimeSpecifier)};`);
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
