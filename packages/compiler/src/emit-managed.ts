import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildSync, transformSync } from "esbuild";
import { deepEq, type Pos, type TestResult } from "@triad/core";
import { TYPE_ONLY_NODE_KINDS, forEachBoundIdentifier, isTriadTsFile, unwrapParens } from "./ast-utils.ts";
import { createCorePrimitiveResolver } from "./contracts.ts";
import { dedupeDiagnostics, type Diagnostic } from "./diagnostics.ts";
import { emitNodeAddonC } from "./emit-c-napi.ts";
import { emitWasmBundle } from "./emit-c-wasm.ts";
import type { IrModule } from "./ir.ts";
import { lowerCheckedProgramToIr } from "./ir-lower.ts";
import { buildNativeAddon, type BuildNativeOptions } from "./native.ts";
import { checkFilesWithStrict } from "./overlay.ts";
import { buildWasmBinary, type BuildWasmOptions } from "./wasm.ts";
import {
  getFunctionDeclLayer,
  type SliceOverlapGroup,
  type StrictCheckResult,
} from "./strict-context.ts";
import {
  SyntaxKind,
  createTsSession,
  isInsideNodeModules,
  resolvePackageExportsTarget,
  resolveTriadCoreEntry,
  safeRealpath,
  type Node,
  type SourceFile,
  type TsHostSession,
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
}

export interface EmitManagedOptions {
  /** Include top-level `test(...)` calls with file info (true for `triad test`, false for normal output). */
  readonly includeTests?: boolean;
  /** File path string embedded in runtime `Pos` and `test(..., file)` metadata. */
  readonly displayFile?: string;
  /** Module specifier/URL for `@triad/core` (defaults to project `node_modules/@triad/core` or bundled fallback). */
  readonly coreSpecifier?: string;
  /** Optional hook to rewrite import/export module specifiers. */
  readonly resolveImport?: (specifier: string, fromFile: string) => string | undefined;
  /** Sourcemap generation mode passed to esbuild (defaults to `true`, producing `.map`). */
  readonly sourcemap?: boolean | "inline" | "external";
  /** Optional 1-TU native bridge (replaces strict/rt declarations, rewrites generic calls, and inserts runtime T013 checks). */
  readonly native?: EmitManagedNativeBridge;
}

export interface EmitManagedResult {
  readonly code: string;
  readonly map?: string;
}

export type TestBackend = "c" | "wasm" | "both";

export interface BackendTestSnapshot {
  readonly result: TestResult;
  readonly liveAllocs: number;
  readonly liveManagedHandles: number;
  readonly strictInternalLive: number;
}

export interface BackendTestRun {
  readonly snapshots: readonly BackendTestSnapshot[];
  readonly skipped: number;
}

export interface RunTestFileOptions {
  readonly all?: boolean;
  readonly filter?: string;
  readonly backend?: TestBackend;
  readonly session?: TsHostSession;
  readonly tsconfigPath?: string;
  readonly skipTestFiles?: ReadonlySet<string>;
  readonly nativeOptions?: BuildNativeOptions;
  readonly wasmOptions?: BuildWasmOptions;
}

export interface RunTestFileResult {
  readonly diagnostics: Diagnostic[];
  readonly results: TestResult[];
  readonly skipped: number;
  readonly files: readonly string[];
}

const TEST_METHOD_ARITY = new Map<string, number>([
  ["ok", 1],
  ["eq", 2],
  ["eqSlice", 2],
  ["traps", 2],
  ["trapsAsync", 2],
]);

const FUNCTION_BOUNDARY_KINDS = new Set<SyntaxKind>([
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.FunctionExpression,
  SyntaxKind.ArrowFunction,
  SyntaxKind.MethodDeclaration,
  SyntaxKind.Constructor,
  SyntaxKind.GetAccessor,
  SyntaxKind.SetAccessor,
  SyntaxKind.ClassStaticBlockDeclaration,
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

function resolveLocalSpecifier(
  spec: string,
  fromFile: string,
): { readonly kind: "local-ts" | "local-other"; readonly path: string } | undefined {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return undefined;
  const base = resolve(dirname(fromFile), spec);
  if (existsSync(base) && statSync(base).isFile()) {
    const real = safeRealpath(base);
    if (isTriadTsFile(real)) return { kind: "local-ts", path: real };
    if (basename(real).toLowerCase().endsWith(".d.ts")) return undefined;
    return { kind: "local-other", path: real };
  }
  if (spec.endsWith(".js") || spec.endsWith(".mjs")) {
    const tsCand = base.slice(0, -extname(base).length) + ".ts";
    if (existsSync(tsCand) && statSync(tsCand).isFile()) {
      return { kind: "local-ts", path: safeRealpath(tsCand) };
    }
  }
  for (const cand of [`${base}.ts`, join(base, "index.ts")]) {
    if (existsSync(cand) && statSync(cand).isFile()) {
      return { kind: "local-ts", path: safeRealpath(cand) };
    }
  }
  for (const cand of [`${base}.mjs`, `${base}.js`, join(base, "index.mjs"), join(base, "index.js")]) {
    if (existsSync(cand) && statSync(cand).isFile()) {
      return { kind: "local-other", path: safeRealpath(cand) };
    }
  }
  return undefined;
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

function resolveBareSpecifierFrom(spec: string, fromFile: string): string | undefined {
  if (spec.startsWith("node:") || spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/")) {
    return undefined;
  }
  // Try walking node_modules for ESM exports/module/main first, then Node's CJS resolver as fallback.
  const parts = spec.startsWith("@") ? spec.split("/").slice(0, 2) : spec.split("/").slice(0, 1);
  const pkgName = parts.join("/");
  const subPath = spec.length > pkgName.length ? `.${spec.slice(pkgName.length)}` : ".";
  let cur = dirname(resolve(fromFile));
  while (true) {
    const pkgDir = join(cur, "node_modules", pkgName);
    const pkgJsonPath = join(pkgDir, "package.json");
    if (existsSync(pkgJsonPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
          exports?: unknown;
          module?: unknown;
          main?: unknown;
        };
        const target = resolvePackageExportsTarget(pkg.exports, subPath);
        if (target) {
          const abs = resolve(pkgDir, target);
          if (existsSync(abs) && statSync(abs).isFile()) {
            return pathToFileURL(safeRealpath(abs)).href;
          }
        }
        if (pkg.exports === undefined) {
          if (subPath === ".") {
            for (const rel of [pkg.module, pkg.main, "index.mjs", "index.js"]) {
              if (typeof rel !== "string") continue;
              const abs = resolve(pkgDir, rel);
              if (existsSync(abs) && statSync(abs).isFile()) {
                return pathToFileURL(safeRealpath(abs)).href;
              }
            }
          } else {
            const relBase = resolve(pkgDir, subPath);
            for (const cand of [
              relBase,
              `${relBase}.mjs`,
              `${relBase}.js`,
              join(relBase, "index.mjs"),
              join(relBase, "index.js"),
            ]) {
              if (existsSync(cand) && statSync(cand).isFile()) {
                return pathToFileURL(safeRealpath(cand)).href;
              }
            }
          }
        }
      } catch {
        // fall through to createRequire
      }
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  try {
    const req = createRequire(resolve(fromFile));
    const resolved = req.resolve(spec);
    if (resolved && existsSync(resolved)) {
      return pathToFileURL(safeRealpath(resolved)).href;
    }
  } catch {
    // leave unresolved specifier as-is
  }
  return undefined;
}

function collectModuleSpecifiers(sf: SourceFile): ts.StringLiteral[] {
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

type OptionalChainStep =
  | { readonly kind: "prop"; readonly node: ts.PropertyAccessExpression; readonly optional: boolean }
  | { readonly kind: "elem"; readonly node: ts.ElementAccessExpression; readonly optional: boolean }
  | { readonly kind: "call"; readonly node: ts.CallExpression; readonly optional: boolean };

function collectOptionalChain(call: ts.CallExpression): {
  readonly base: Node;
  readonly steps: readonly OptionalChainStep[];
  readonly hasOptional: boolean;
} {
  const rev: OptionalChainStep[] = [];
  let cur: Node = call;
  let hasOptional = false;
  // Do not unwrap ParenthesizedExpression: parentheses terminate JS optional chains (`(a?.b).c()`).
  while (true) {
    if (cur.kind === SyntaxKind.CallExpression) {
      const ce = cur as ts.CallExpression;
      const optional = ce.questionDotToken !== undefined;
      if (optional) hasOptional = true;
      rev.push({ kind: "call", node: ce, optional });
      cur = ce.expression;
    } else if (cur.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = cur as ts.PropertyAccessExpression;
      const optional = pa.questionDotToken !== undefined;
      if (optional) hasOptional = true;
      rev.push({ kind: "prop", node: pa, optional });
      cur = pa.expression;
    } else if (cur.kind === SyntaxKind.ElementAccessExpression) {
      const ea = cur as ts.ElementAccessExpression;
      const optional = ea.questionDotToken !== undefined;
      if (optional) hasOptional = true;
      rev.push({ kind: "elem", node: ea, optional });
      cur = ea.expression;
    } else {
      break;
    }
  }
  const allSteps = rev.reverse();
  if (!hasOptional) return { base: cur, steps: allSteps, hasOptional: false };
  const firstOpt = allSteps.findIndex((s) => s.optional);
  const startIdx =
    firstOpt > 0 &&
    allSteps[firstOpt]!.kind === "call" &&
    (allSteps[firstOpt - 1]!.kind === "prop" || allSteps[firstOpt - 1]!.kind === "elem")
      ? firstOpt - 1
      : firstOpt;
  return {
    base: allSteps[startIdx]!.node.expression,
    steps: allSteps.slice(startIdx),
    hasOptional: true,
  };
}

function hasUnparenQuestionDot(expr: Node): boolean {
  let cur: Node = expr;
  while (true) {
    if (cur.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = cur as ts.PropertyAccessExpression;
      if (pa.questionDotToken) return true;
      cur = pa.expression;
    } else if (cur.kind === SyntaxKind.ElementAccessExpression) {
      const ea = cur as ts.ElementAccessExpression;
      if (ea.questionDotToken) return true;
      cur = ea.expression;
    } else if (cur.kind === SyntaxKind.CallExpression) {
      const ce = cur as ts.CallExpression;
      if (ce.questionDotToken) return true;
      cur = ce.expression;
    } else {
      return false;
    }
  }
}

function containsDirectAwaitOrYield(node: Node): boolean {
  let found = false;
  const walk = (n: Node): void => {
    if (found || TYPE_ONLY_NODE_KINDS.has(n.kind)) return;
    if (n.kind === SyntaxKind.AwaitExpression || n.kind === SyntaxKind.YieldExpression) {
      found = true;
      return;
    }
    if (FUNCTION_BOUNDARY_KINDS.has(n.kind)) return;
    n.forEachChild(walk);
  };
  walk(node);
  return found;
}

function renderNativeBridgeModule(coreUrl: string, addonPath: string): string {
  return [
    'import { createRequire } from "node:module";',
    `import { trap } from ${JSON.stringify(coreUrl)};`,
    `const __addon = createRequire(import.meta.url)(${JSON.stringify(addonPath)});`,
    "export const inst = __addon.createInstance({ trap });",
    "export const checkSliceOverlap = inst.triad_check_slice_overlap;",
    "export const liveAllocs = inst.triad_live_allocs;",
    "export const liveManagedHandles = inst.triad_live_managed_handles;",
    "export const run = (fn, ...args) => fn(...args);",
    "",
  ].join("\n");
}

function renderWasmBridgeModule(
  coreUrl: string,
  wasmModUrl: string,
  wasmPath: string,
  schemaPath: string,
): string {
  return [
    'import { readFileSync } from "node:fs";',
    `import { trap } from ${JSON.stringify(coreUrl)};`,
    `import { loadWasmModule } from ${JSON.stringify(wasmModUrl)};`,
    `const __schema = JSON.parse(readFileSync(${JSON.stringify(schemaPath)}, "utf8"));`,
    `const __addon = loadWasmModule(${JSON.stringify(wasmPath)}, __schema);`,
    "export const inst = __addon.createInstance({ trap });",
    "export const checkSliceOverlap = inst.triad_check_slice_overlap;",
    "export const liveAllocs = inst.triad_live_allocs;",
    "export const liveManagedHandles = inst.triad_live_managed_handles;",
    "export const run = (fn, ...args) => fn(...args);",
    "",
  ].join("\n");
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

  const rtId = pickUniquePrefix(sf.text, "__triad_rt");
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
  >();
  let needsNative = false;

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
      strictFnReplacements.set(fn, { kind: "bridge", prefix, name, irName });
      needsNative = true;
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
  const returnRewrites = new Map<ts.ReturnStatement, { readonly fnId: number; readonly isAsync: boolean }>();
  const forNoCondInvs = new Map<ts.ForStatement, readonly InvariantEntry[]>();
  const loopWrappedTargets = new Map<Node, readonly InvariantEntry[]>();
  const loopCondOverrides = new Map<Node, readonly InvariantEntry[]>();
  const loopInvStmtRewrites = new Map<ts.ExpressionStatement, InvariantEntry>();
  const loopBodyEndInvs = new Map<ts.Block, readonly InvariantEntry[]>();
  const continueRewrites = new Map<ts.ContinueStatement, readonly InvariantEntry[]>();
  const testMethodCandidates: { call: ts.CallExpression; recvExpr: Node }[] = [];
  const genericCallRewrites = new Map<ts.CallExpression, string>();
  const sliceGroupCalls = new Map<ts.CallExpression, readonly SliceOverlapGroup[]>();

  let ensuresSeq = 0;
  let sliceCheckSeq = 0;
  let needsRuntime = false;

  const hasSpreadArg = (call: ts.CallExpression): boolean =>
    call.arguments.some((a) => a.kind === SyntaxKind.SpreadElement);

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

  const registerReturnsInFn = (body: ts.Block, fnId: number, isAsync: boolean): void => {
    const walkRet = (n: Node): void => {
      if (n !== body && FUNCTION_BOUNDARY_KINDS.has(n.kind)) return;
      if (n.kind === SyntaxKind.ReturnStatement) {
        returnRewrites.set(n as ts.ReturnStatement, { fnId, isAsync });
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
      if (n !== body && FUNCTION_BOUNDARY_KINDS.has(n.kind)) return;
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
          const isAsync = !!fn.modifiers?.some((m) => m.kind === SyntaxKind.AsyncKeyword);
          const plan: EnsuresFnPlan = { id: ensuresSeq++, entries };
          ensuresByBody.set(body, plan);
          for (let k = 0; k < entries.length; k++) {
            ensuresStmtRewrites.set(entries[k]!.stmt, {
              plan,
              entryIndex: k,
              isLast: k === entries.length - 1,
            });
          }
          registerReturnsInFn(body, plan.id, isAsync);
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
              call.arguments.length === arity &&
              !call.arguments.some((a) => a.kind === SyntaxKind.SpreadElement)
            ) {
              testMethodCandidates.push({ call, recvExpr: pa.expression });
            }
          }
          if (nativeBridge?.strict) {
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
  };

  scanNode(sf);

  // Batch-check Test receiver types for t.ok / t.eq / t.eqSlice / t.traps / t.trapsAsync.
  const testMethodCalls = new Set<ts.CallExpression>();
  if (testMethodCandidates.length > 0) {
    const recvNodes = testMethodCandidates.map((c) => c.recvExpr);
    const { types } = host.batchGetTypes(recvNodes);
    for (let i = 0; i < testMethodCandidates.length; i++) {
      const t: Type | undefined = types[i];
      if (t && ta.isTriadTestType(t)) {
        testMethodCalls.add(testMethodCandidates[i]!.call);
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
  for (const n of strictFnReplacements.keys()) markDirty(n);
  for (const n of genericCallRewrites.keys()) markDirty(n);
  for (const n of sliceGroupCalls.keys()) markDirty(n);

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
    const checksSemi = checks.length > 0 ? `${checks.join("; ")}; ` : "";

    if (genericIrName !== undefined) {
      const valTail = argValues.length > 0 ? `, ${argValues.join(", ")}` : "";
      return `${natId}.run((${paramNames.join(", ")}) => (${checksPrefix}${natId}.inst[${JSON.stringify(genericIrName)}](${argsJoined}))${valTail})`;
    }

    const chain = collectOptionalChain(call);
    if (chain.hasOptional) {
      const stepHasAwaitOrYield = chain.steps.some((step) => {
        if (step.kind === "elem") return containsDirectAwaitOrYield(step.node.argumentExpression);
        if (step.kind === "call") return step.node.arguments.some(containsDirectAwaitOrYield);
        return false;
      });
      if (!stepHasAwaitOrYield) {
        const curVar = `${natId}_c${id}_v`;
        const recvVar = `${natId}_c${id}_r`;
        const stmts: string[] = [];
        const baseIsSuper = unwrapParens(chain.base).kind === SyntaxKind.SuperKeyword;
        let hasRecvVar = false;
        let activeRecv: string | undefined;

        for (let sIdx = 0; sIdx < chain.steps.length - 1; sIdx++) {
          const step = chain.steps[sIdx]!;
          const nextIsCall = chain.steps[sIdx + 1]!.kind === "call";
          if (step.kind === "prop") {
            const propText = sf.text.slice(step.node.name.getStart(sf), step.node.name.getEnd());
            if (sIdx === 0 && baseIsSuper) {
              stmts.push(`let ${curVar} = super.${propText};`);
              activeRecv = nextIsCall ? "this" : undefined;
            } else {
              if (step.optional) stmts.push(`if (${curVar} == null) return undefined;`);
              if (nextIsCall) {
                stmts.push(`${hasRecvVar ? "" : "let "}${recvVar} = ${curVar};`);
                hasRecvVar = true;
                activeRecv = recvVar;
              } else {
                activeRecv = undefined;
              }
              stmts.push(`${curVar} = ${curVar}.${propText};`);
            }
          } else if (step.kind === "elem") {
            const keyExpr = renderNode(step.node.argumentExpression);
            if (sIdx === 0 && baseIsSuper) {
              stmts.push(`let ${curVar} = super[${keyExpr}];`);
              activeRecv = nextIsCall ? "this" : undefined;
            } else {
              if (step.optional) stmts.push(`if (${curVar} == null) return undefined;`);
              if (nextIsCall) {
                stmts.push(`${hasRecvVar ? "" : "let "}${recvVar} = ${curVar};`);
                hasRecvVar = true;
                activeRecv = recvVar;
              } else {
                activeRecv = undefined;
              }
              stmts.push(`${curVar} = ${curVar}[${keyExpr}];`);
            }
          } else {
            if (step.optional) stmts.push(`if (${curVar} == null) return undefined;`);
            const midArgs = step.node.arguments.map((a) => renderNode(a)).join(", ");
            stmts.push(
              activeRecv !== undefined
                ? `${curVar} = ${curVar}.call(${activeRecv}${midArgs ? `, ${midArgs}` : ""});`
                : `${curVar} = ${curVar}(${midArgs});`,
            );
            activeRecv = undefined;
          }
        }

        const finalStep = chain.steps[chain.steps.length - 1]!;
        if (finalStep.optional) stmts.push(`if (${curVar} == null) return undefined;`);
        for (let i = 0; i < paramNames.length; i++) {
          stmts.push(`const ${paramNames[i]!} = ${argValues[i]!};`);
        }
        stmts.push(`if (typeof ${curVar} !== "function") return ${curVar}();`);
        for (const chk of checks) stmts.push(`${chk};`);
        stmts.push(
          activeRecv !== undefined
            ? `return ${curVar}.call(${activeRecv}${argsJoined ? `, ${argsJoined}` : ""});`
            : `return ${curVar}(${argsJoined});`,
        );

        return baseIsSuper
          ? `${natId}.run(() => { ${stmts.join(" ")} })`
          : `${natId}.run((${curVar}) => { ${stmts.join(" ")} }, ${renderNode(chain.base)})`;
      }
    }

    // shortcut: optional-chain calls whose arguments directly contain `await`/`yield` evaluate arguments before checking nullishness so outer `await`/`yield` stays valid.
    const callee = unwrapParens(call.expression);
    if (callee.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = callee as ts.PropertyAccessExpression;
      const recv = unwrapParens(pa.expression);
      const propText = sf.text.slice(pa.name.getStart(sf), pa.name.getEnd());
      if (recv.kind === SyntaxKind.SuperKeyword) {
        const valTail = argValues.length > 0 ? `, ${argValues.join(", ")}` : "";
        if (call.questionDotToken) {
          const fnParam = `${natId}_c${id}_f`;
          return `${natId}.run((${paramNames.join(", ")}) => { const ${fnParam} = super.${propText}; if (${fnParam} == null) return undefined; ${checksSemi}return ${fnParam}.call(this${argsJoined ? `, ${argsJoined}` : ""}); }${valTail})`;
        }
        return `${natId}.run((${paramNames.join(", ")}) => (${checksPrefix}super.${propText}(${argsJoined}))${valTail})`;
      }
      const recvParam = `${natId}_c${id}_r`;
      const allParams = [recvParam, ...paramNames].join(", ");
      const allValues = [renderNode(pa.expression), ...argValues].join(", ");
      const recvOpt =
        call.expression.kind !== SyntaxKind.ParenthesizedExpression &&
        (Boolean(pa.questionDotToken) || hasUnparenQuestionDot(pa.expression));
      if (call.questionDotToken || recvOpt) {
        const fnParam = `${natId}_c${id}_f`;
        const recvGuard = recvOpt ? `if (${recvParam} == null) return undefined; ` : "";
        const callGuard = call.questionDotToken ? `if (${fnParam} == null) return undefined; ` : "";
        return `${natId}.run((${allParams}) => { ${recvGuard}const ${fnParam} = ${recvParam}.${propText}; ${callGuard}if (typeof ${fnParam} !== "function") return ${fnParam}(); ${checksSemi}return ${fnParam}.call(${recvParam}${argsJoined ? `, ${argsJoined}` : ""}); }, ${allValues})`;
      }
      return `${natId}.run((${allParams}) => (${checksPrefix}${recvParam}.${propText}(${argsJoined})), ${allValues})`;
    }

    if (callee.kind === SyntaxKind.ElementAccessExpression) {
      const ea = callee as ts.ElementAccessExpression;
      const recv = unwrapParens(ea.expression);
      const keyParam = `${natId}_c${id}_k`;
      if (recv.kind === SyntaxKind.SuperKeyword) {
        const allParams = [keyParam, ...paramNames].join(", ");
        const allValues = [renderNode(ea.argumentExpression), ...argValues].join(", ");
        if (call.questionDotToken) {
          const fnParam = `${natId}_c${id}_f`;
          return `${natId}.run((${allParams}) => { const ${fnParam} = super[${keyParam}]; if (${fnParam} == null) return undefined; ${checksSemi}return ${fnParam}.call(this${argsJoined ? `, ${argsJoined}` : ""}); }, ${allValues})`;
        }
        return `${natId}.run((${allParams}) => (${checksPrefix}super[${keyParam}](${argsJoined})), ${allValues})`;
      }
      const recvParam = `${natId}_c${id}_r`;
      const allParams = [recvParam, keyParam, ...paramNames].join(", ");
      const allValues = [
        renderNode(ea.expression),
        renderNode(ea.argumentExpression),
        ...argValues,
      ].join(", ");
      const recvOpt =
        call.expression.kind !== SyntaxKind.ParenthesizedExpression &&
        (Boolean(ea.questionDotToken) || hasUnparenQuestionDot(ea.expression));
      if (call.questionDotToken || recvOpt) {
        const fnParam = `${natId}_c${id}_f`;
        const recvGuard = recvOpt ? `if (${recvParam} == null) return undefined; ` : "";
        const callGuard = call.questionDotToken ? `if (${fnParam} == null) return undefined; ` : "";
        return `${natId}.run((${allParams}) => { ${recvGuard}const ${fnParam} = ${recvParam}[${keyParam}]; ${callGuard}if (typeof ${fnParam} !== "function") return ${fnParam}(); ${checksSemi}return ${fnParam}.call(${recvParam}${argsJoined ? `, ${argsJoined}` : ""}); }, ${allValues})`;
      }
      return `${natId}.run((${allParams}) => (${checksPrefix}${recvParam}[${keyParam}](${argsJoined})), ${allValues})`;
    }

    const fnParam = `${natId}_c${id}_f`;
    const allParams = [fnParam, ...paramNames].join(", ");
    const allValues = [renderNode(call.expression), ...argValues].join(", ");
    const bareOpt =
      Boolean(call.questionDotToken) ||
      (call.expression.kind !== SyntaxKind.ParenthesizedExpression &&
        hasUnparenQuestionDot(call.expression));
    if (bareOpt) {
      return `${natId}.run((${allParams}) => { if (${fnParam} == null) return undefined; if (typeof ${fnParam} !== "function") return ${fnParam}(); ${checksSemi}return ${fnParam}(${argsJoined}); }, ${allValues})`;
    }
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
    if (n.kind === SyntaxKind.ReturnStatement) {
      const retInfo = returnRewrites.get(n as ts.ReturnStatement);
      if (retInfo) {
        const ret = n as ts.ReturnStatement;
        const retHelper = `${rtId}_ret${retInfo.fnId}`;
        if (!ret.expression) {
          return preserveNewlines(origText, `return ${retHelper}(undefined);`);
        }
        const renderedExpr = renderNode(ret.expression);
        return preserveNewlines(
          origText,
          retInfo.isAsync
            ? `return ${retHelper}(await (${renderedExpr}));`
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
      if (testMethodCalls.has(call)) {
        const calleeStr = renderNode(call.expression);
        const argsStr = call.arguments.map((a) => renderNode(a)).join(", ");
        const qdot = call.questionDotToken ? "?." : "";
        return preserveNewlines(origText, `${calleeStr}${qdot}(${argsStr}, ${posLit(call)})`);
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
      if (ensPlan || endInvs) {
        const start = b.getStart(sf);
        const end = b.getEnd();
        const inner = spliceChildren(b, start, end - 1);
        const tailParts: string[] = [];
        if (endInvs) {
          tailParts.push(endInvs.map((e) => `${renderInvCallSingleLine(e)};`).join(" "));
        }
        if (ensPlan) {
          tailParts.push(`return ${rtId}_ret${ensPlan.id}(undefined);`);
        }
        return `${inner}; ${tailParts.join(" ")} }`;
      }
    }

    return spliceChildren(n, n.getStart(sf), n.getEnd());
  };

  const renderNode = (n: Node): string => {
    const condInvs = loopCondOverrides.get(n);
    const rendered = renderNodeInner(n);
    const wrappedCond = condInvs
      ? `(${condInvs.map(renderInvCallSingleLine).join(", ")}, (${rendered}))`
      : rendered;
    const preEntries = loopWrappedTargets.get(n);
    if (preEntries && preEntries.length > 0) {
      const preChecks = preEntries.map((e) => `${renderInvCallSingleLine(e)};`).join(" ");
      return `{ ${preChecks} ${wrappedCond} }`;
    }
    return wrappedCond;
  };

  let patchedTs = dirtyNodes.has(sf) ? spliceChildren(sf, 0, sf.text.length) : sf.text;
  const injectedImports: string[] = [];
  if (needsRuntime) {
    injectedImports.push(`import * as ${rtId} from ${JSON.stringify(coreSpecifier)};`);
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

function collectLocalTsGraph(
  entryFile: string,
  session: TsHostSession,
  tsconfigPath?: string,
): string[] {
  const absEntry = resolve(entryFile);
  const visitedReal = new Set<string>([safeRealpath(absEntry)]);
  const ordered: string[] = [absEntry];
  let frontier: string[] = [absEntry];

  const addLocalDep = (spec: string, fromFile: string, nextFrontier: string[]): void => {
    const local = resolveLocalSpecifier(spec, fromFile);
    if (local?.kind !== "local-ts") return;
    if (visitedReal.has(local.path)) return;
    visitedReal.add(local.path);
    ordered.push(local.path);
    nextFrontier.push(local.path);
  };

  while (frontier.length > 0) {
    const opened = session.openForFiles(frontier, tsconfigPath);
    const nextFrontier: string[] = [];
    for (const file of frontier) {
      const host = opened.hostsByFile.get(file);
      const sf = host?.getSourceFile(file);
      if (!sf) continue;
      for (const lit of collectModuleSpecifiers(sf)) {
        addLocalDep(lit.text, file, nextFrontier);
      }
      // Also discover static dynamic `import("./local.ts")` calls.
      const scanDyn = (n: Node): void => {
        if (
          n.kind === SyntaxKind.CallExpression &&
          (n as ts.CallExpression).expression.kind === SyntaxKind.ImportKeyword &&
          (n as ts.CallExpression).arguments[0]?.kind === SyntaxKind.StringLiteral
        ) {
          const lit = (n as ts.CallExpression).arguments[0] as ts.StringLiteral;
          addLocalDep(lit.text, file, nextFrontier);
        }
        n.forEachChild(scanDyn);
      };
      scanDyn(sf);
    }
    frontier = nextFrontier;
  }

  return ordered;
}

// Serialize in-process test runs so shared `@triad/core` test registry and unhandledRejection hooks never interleave.
let testRunQueue: Promise<unknown> = Promise.resolve();
function runExclusive<T>(fn: () => Promise<T>): Promise<T> {
  const next = testRunQueue.then(fn);
  testRunQueue = next.catch(() => undefined);
  return next;
}

/** Checks, compiles (`esbuild.transformSync`), and executes `test(...)` cases for a TriadScript `.ts` entry file. */
export function runTestFile(
  entryFile: string,
  opts?: RunTestFileOptions,
): Promise<RunTestFileResult> {
  return runExclusive(() => runTestFileNow(entryFile, opts));
}

function samePos(a?: Pos, b?: Pos): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return a.file === b.file && a.line === b.line && a.col === b.col;
}

function summarizeBackendSnap(s: BackendTestSnapshot): Record<string, unknown> {
  return {
    ok: s.result.ok,
    ...(s.result.failure !== undefined ? { failure: s.result.failure } : {}),
    ...(s.result.trap !== undefined ? { trap: s.result.trap } : {}),
    ...(s.result.pos !== undefined ? { pos: s.result.pos } : {}),
    ...(s.result.detail !== undefined ? { detail: s.result.detail } : {}),
    liveAllocs: s.liveAllocs,
    liveManagedHandles: s.liveManagedHandles,
    strictInternalLive: s.strictInternalLive,
  };
}

/**
 * Compares C vs Wasm backend test runs for `--backend=both` differential verification.
 * Checks `ok`, `trap` (`code` + `pos`), `strict_internal_live` (`live_allocs - live_managed_handles === 0`),
 * and `live_allocs` when all managed handles have been disposed.
 */
export function compareDifferentialBackendRuns(
  cRun: BackendTestRun,
  wRun: BackendTestRun,
): { readonly results: TestResult[]; readonly skipped: number } {
  const results: TestResult[] = [];
  const count = Math.max(cRun.snapshots.length, wRun.snapshots.length);
  for (let i = 0; i < count; i++) {
    const cs = cRun.snapshots[i];
    const ws = wRun.snapshots[i];
    if (!cs || !ws || cs.result.name !== ws.result.name || cs.result.file !== ws.result.file) {
      const file = cs?.result.file ?? ws?.result.file;
      results.push({
        ...(file !== undefined ? { file } : {}),
        name: cs?.result.name ?? ws?.result.name ?? "<backend-mismatch>",
        ok: false,
        failure: "backend mismatch (c vs wasm): test list diverged",
        detail: {
          kind: "backend-mismatch",
          c: cs ? summarizeBackendSnap(cs) : null,
          wasm: ws ? summarizeBackendSnap(ws) : null,
        },
      });
      continue;
    }

    const reasons: string[] = [];
    if (cs.result.ok !== ws.result.ok) {
      reasons.push(`ok differs (c=${cs.result.ok}, wasm=${ws.result.ok})`);
    }
    const cTrap = cs.result.trap;
    const wTrap = ws.result.trap;
    if ((cTrap?.code ?? null) !== (wTrap?.code ?? null)) {
      reasons.push(`trap code differs (c=${cTrap?.code ?? "none"}, wasm=${wTrap?.code ?? "none"})`);
    } else if (cTrap && wTrap && !samePos(cTrap.pos, wTrap.pos)) {
      reasons.push("trap pos differs");
    }
    if (!cs.result.ok && !ws.result.ok && !cTrap && !wTrap) {
      if (
        cs.result.failure !== ws.result.failure ||
        !samePos(cs.result.pos, ws.result.pos) ||
        !deepEq(cs.result.detail, ws.result.detail)
      ) {
        reasons.push("failure differs");
      }
    }
    if (
      cs.liveAllocs < 0 ||
      ws.liveAllocs < 0 ||
      cs.liveManagedHandles < 0 ||
      ws.liveManagedHandles < 0
    ) {
      reasons.push(
        `negative allocation counter (c=${cs.liveAllocs}/${cs.liveManagedHandles}, wasm=${ws.liveAllocs}/${ws.liveManagedHandles})`,
      );
    }
    if (cs.strictInternalLive !== 0 || ws.strictInternalLive !== 0) {
      reasons.push(
        `strict_internal_live non-zero (c=${cs.strictInternalLive}, wasm=${ws.strictInternalLive})`,
      );
    }
    if (cs.liveManagedHandles === 0 && ws.liveManagedHandles === 0) {
      if (cs.liveAllocs !== ws.liveAllocs || cs.liveAllocs !== 0) {
        reasons.push(
          `live_allocs mismatch after full dispose (c=${cs.liveAllocs}, wasm=${ws.liveAllocs})`,
        );
      }
    }

    if (reasons.length > 0) {
      results.push({
        ...(cs.result.file !== undefined ? { file: cs.result.file } : {}),
        name: cs.result.name,
        ok: false,
        failure: `backend mismatch (c vs wasm): ${reasons.join("; ")}`,
        detail: {
          kind: "backend-mismatch",
          c: summarizeBackendSnap(cs),
          wasm: summarizeBackendSnap(ws),
        },
      });
    } else {
      results.push(cs.result);
    }
  }
  if (cRun.skipped !== wRun.skipped) {
    results.push({
      name: "<skipped>",
      ok: false,
      failure: `backend mismatch (c vs wasm): skipped count differs (c=${cRun.skipped}, wasm=${wRun.skipped})`,
      detail: {
        kind: "backend-mismatch",
        c: { skipped: cRun.skipped },
        wasm: { skipped: wRun.skipped },
      },
    });
  }
  return { results, skipped: cRun.skipped };
}

async function runTestFileNow(
  entryFile: string,
  opts?: RunTestFileOptions,
): Promise<RunTestFileResult> {
  const absEntry = resolve(entryFile);
  const ownSession = opts?.session === undefined;
  const session = opts?.session ?? createTsSession();
  const all = opts?.all ?? false;
  const backend: TestBackend = opts?.backend ?? "c";

  try {
    const graphFiles = collectLocalTsGraph(absEntry, session, opts?.tsconfigPath);
    const checked = checkFilesWithStrict(graphFiles, {
      session,
      ...(opts?.tsconfigPath ? { tsconfigPath: opts.tsconfigPath } : {}),
    });
    const diagnostics = dedupeDiagnostics(checked.diagnostics);
    if (diagnostics.some((d) => d.severity === "error")) {
      return { diagnostics, results: [], skipped: 0, files: graphFiles };
    }

    const irEntries = graphFiles.map((f) => {
      const absF = resolve(f);
      return {
        host: checked.hostsByFile.get(absF)!,
        strict: checked.strictByFile.get(absF)!,
      };
    });
    const ir = lowerCheckedProgramToIr(irEntries);
    const coreEntry = resolveTriadCoreEntry(dirname(absEntry));
    const canonicalSkip = new Set<string>();
    for (const s of opts?.skipTestFiles ?? []) {
      canonicalSkip.add(safeRealpath(s));
    }

    const runSingleBackend = async (mode: "js" | "c" | "wasm"): Promise<BackendTestRun> => {
      const tmpDir = mkdtempSync(join(tmpdir(), `triad-test-${mode}-`));
      try {
        let coreUrl = pathToFileURL(coreEntry).href;
        // Node forbids native TS type stripping under node_modules; transpile .ts core entries into tmpDir.
        if (isTriadTsFile(coreEntry) && isInsideNodeModules(coreEntry)) {
          const builtCore = buildSync({
            entryPoints: [coreEntry],
            bundle: true,
            format: "esm",
            target: "es2024",
            platform: "node",
            write: false,
          });
          const outCorePath = join(tmpDir, "__triad_core.mjs");
          writeFileSync(outCorePath, builtCore.outputFiles[0]!.text, "utf8");
          coreUrl = pathToFileURL(outCorePath).href;
        }

        let nativeUrl: string | undefined;
        if (mode === "c") {
          const cSource = emitNodeAddonC(ir);
          const built = buildNativeAddon(cSource, opts?.nativeOptions);
          const nativePath = join(tmpDir, "__triad_native.mjs");
          writeFileSync(nativePath, renderNativeBridgeModule(coreUrl, built.path), "utf8");
          nativeUrl = pathToFileURL(nativePath).href;
        } else if (mode === "wasm") {
          const wasmBundle = emitWasmBundle(ir);
          const built = buildWasmBinary(wasmBundle.code, opts?.wasmOptions);
          const schemaPath = join(tmpDir, "__triad_wasm_schema.json");
          writeFileSync(schemaPath, JSON.stringify(wasmBundle.schema), "utf8");

          const selfExt = extname(fileURLToPath(import.meta.url));
          const wasmCands =
            selfExt === ".ts"
              ? ["./wasm.ts", "./wasm.js", "./wasm.mjs"]
              : [`./wasm${selfExt}`, "./wasm.js", "./wasm.mjs", "./wasm.ts"];
          const wasmSrcPath =
            wasmCands
              .map((rel) => fileURLToPath(new URL(rel, import.meta.url)))
              .find((p) => existsSync(p)) ?? fileURLToPath(new URL("./wasm.ts", import.meta.url));
          let wasmModUrl = pathToFileURL(wasmSrcPath).href;
          if (isTriadTsFile(wasmSrcPath) && isInsideNodeModules(wasmSrcPath)) {
            const builtWasmRt = buildSync({
              entryPoints: [wasmSrcPath],
              bundle: true,
              format: "esm",
              target: "es2024",
              platform: "node",
              write: false,
            });
            const outWasmRtPath = join(tmpDir, "__triad_wasm_rt.mjs");
            writeFileSync(outWasmRtPath, builtWasmRt.outputFiles[0]!.text, "utf8");
            wasmModUrl = pathToFileURL(outWasmRtPath).href;
          }

          const nativePath = join(tmpDir, "__triad_native.mjs");
          writeFileSync(
            nativePath,
            renderWasmBridgeModule(coreUrl, wasmModUrl, built.path, schemaPath),
            "utf8",
          );
          nativeUrl = pathToFileURL(nativePath).href;
        }

        const outUrlByFile = new Map<string, string>();
        const outPathByFile = new Map<string, string>();
        const canonicalToGraph = new Map<string, string>();

        for (let i = 0; i < graphFiles.length; i++) {
          const f = graphFiles[i]!;
          const stem = basename(f, ".ts").replace(/[^a-zA-Z0-9._-]/g, "_");
          const outPath = join(tmpDir, `m${i}_${stem}.mjs`);
          outPathByFile.set(f, outPath);
          outUrlByFile.set(f, pathToFileURL(outPath).href);
          canonicalToGraph.set(safeRealpath(f), f);
        }

        for (const f of graphFiles) {
          const absF = resolve(f);
          const host = checked.hostsByFile.get(absF)!;
          const strict = checked.strictByFile.get(absF);
          const realF = safeRealpath(absF);
          const includeFileTests = all ? !canonicalSkip.has(realF) : f === absEntry;
          const displayFile = f === absEntry ? entryFile : f;

          const emitted = emitManagedJs(host, absF, {
            includeTests: includeFileTests,
            displayFile,
            coreSpecifier: coreUrl,
            sourcemap: "inline",
            ...(nativeUrl
              ? { native: { specifier: nativeUrl, ir, ...(strict ? { strict } : {}) } }
              : {}),
            resolveImport(spec, fromFile) {
              if (spec === "@triad/core") return coreUrl;
              const local = resolveLocalSpecifier(spec, fromFile);
              if (local) {
                if (local.kind === "local-ts") {
                  const targetGraphFile = canonicalToGraph.get(local.path) ?? resolve(local.path);
                  return outUrlByFile.get(targetGraphFile);
                }
                return pathToFileURL(local.path).href;
              }
              return resolveBareSpecifierFrom(spec, fromFile);
            },
          });
          writeFileSync(outPathByFile.get(f)!, emitted.code, "utf8");
        }

        const coreMod = (await import(coreUrl)) as typeof import("@triad/core");
        const nativeMod = nativeUrl
          ? ((await import(nativeUrl)) as {
              readonly liveAllocs: () => number;
              readonly liveManagedHandles: () => number;
            })
          : undefined;

        const normalizeResult = (r: TestResult): TestResult => {
          if (all) return r;
          const { file: _f, ...rest } = r;
          return rest;
        };

        const captureSnap = (r: TestResult): BackendTestSnapshot => {
          const liveAllocs = nativeMod ? nativeMod.liveAllocs() : 0;
          const liveManagedHandles = nativeMod ? nativeMod.liveManagedHandles() : 0;
          return {
            result: r,
            liveAllocs,
            liveManagedHandles,
            strictInternalLive: liveAllocs - liveManagedHandles,
          };
        };

        coreMod.clearTests();
        try {
          try {
            const rejected = await coreMod.capturing(async () => {
              await import(outUrlByFile.get(absEntry)!);
              if (all) {
                for (const f of graphFiles) {
                  if (f !== absEntry) {
                    await import(outUrlByFile.get(f)!);
                  }
                }
              }
            });
            if (rejected.length > 0) {
              const nonTrap = rejected.find((r) => coreMod.asTrap(r) === undefined);
              if (nonTrap !== undefined) throw nonTrap;
              if (rejected.length === 1) throw rejected[0];
              const firstTrap = coreMod.asTrap(rejected[0])!;
              const extra = rejected.length - 1;
              const suffix = ` (+${extra} more unhandled rejection${extra === 1 ? "" : "s"})`;
              const modFailure: TestResult = {
                ...(all ? { file: firstTrap.pos?.file ?? entryFile } : {}),
                name: "<module>",
                ok: false,
                failure: `${firstTrap.message}${suffix}`,
                trap: { code: firstTrap.code, ...(firstTrap.pos ? { pos: firstTrap.pos } : {}) },
                ...(firstTrap.pos ? { pos: firstTrap.pos } : {}),
              };
              return { snapshots: [captureSnap(modFailure)], skipped: 0 };
            }
          } catch (x) {
            const trapped = coreMod.asTrap(x);
            if (!trapped) throw x;
            const modFailure: TestResult = {
              ...(all ? { file: trapped.pos?.file ?? entryFile } : {}),
              name: "<module>",
              ok: false,
              failure: trapped.message,
              trap: { code: trapped.code, ...(trapped.pos ? { pos: trapped.pos } : {}) },
              ...(trapped.pos ? { pos: trapped.pos } : {}),
            };
            return { snapshots: [captureSnap(modFailure)], skipped: 0 };
          }

          const total = coreMod.registeredTestCount();
          const snapshots: BackendTestSnapshot[] = [];
          const rawResults = await coreMod.runTests(opts?.filter, (r) => {
            snapshots.push(captureSnap(normalizeResult(r)));
          });
          const results = rawResults.map(normalizeResult);
          const finalSnaps =
            snapshots.length === results.length ? snapshots : results.map(captureSnap);
          const skipped = total - results.length;
          return { snapshots: finalSnaps, skipped };
        } finally {
          coreMod.clearTests();
        }
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    // Pure-managed programs (`ir.fns.length === 0`) skip native/wasm compilation and run once as JS.
    if (ir.fns.length === 0) {
      const jsRun = await runSingleBackend("js");
      return {
        diagnostics,
        results: jsRun.snapshots.map((s) => s.result),
        skipped: jsRun.skipped,
        files: graphFiles,
      };
    }

    if (backend === "c" || backend === "wasm") {
      const run = await runSingleBackend(backend);
      return {
        diagnostics,
        results: run.snapshots.map((s) => s.result),
        skipped: run.skipped,
        files: graphFiles,
      };
    }

    const cRun = await runSingleBackend("c");
    const wRun = await runSingleBackend("wasm");
    const diff = compareDifferentialBackendRuns(cRun, wRun);
    return { diagnostics, results: diff.results, skipped: diff.skipped, files: graphFiles };
  } finally {
    if (ownSession) session.close();
  }
}
