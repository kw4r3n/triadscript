import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildSync, transformSync } from "esbuild";
import type { TestResult } from "@triad/core";
import { dedupeDiagnostics, type Diagnostic } from "./diagnostics.ts";
import { checkFiles } from "./overlay.ts";
import {
  SyntaxKind,
  createTsSession,
  resolvePackageExportsTarget,
  resolveTriadCoreEntry,
  type Node,
  type SourceFile,
  type TsHostSession,
  type TsProjectHost,
  type Type,
  type ts,
} from "./ts-host.ts";
import { getTypeAnalyzer, type TriadCorePrimitive } from "./type-analysis.ts";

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
}

export interface EmitManagedResult {
  readonly code: string;
  readonly map?: string;
  readonly localTsDeps: readonly string[];
}

export interface RunTestFileOptions {
  readonly all?: boolean;
  readonly filter?: string;
  readonly session?: TsHostSession;
  readonly tsconfigPath?: string;
  readonly skipTestFiles?: ReadonlySet<string>;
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

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isTsSourceFile(p: string): boolean {
  const lower = basename(p).toLowerCase();
  return lower.endsWith(".ts") && !lower.endsWith(".d.ts");
}

function unwrapParens(node: Node): Node {
  let cur = node;
  while (cur.kind === SyntaxKind.ParenthesizedExpression) {
    cur = (cur as ts.ParenthesizedExpression).expression;
  }
  return cur;
}

function pickUniquePrefix(text: string, base = "__triad_rt"): string {
  if (!text.includes(base)) return base;
  let i = 1;
  while (text.includes(`${base}_${i}`)) i++;
  return `${base}_${i}`;
}

function collectBoundNames(name: Node | undefined, out: Set<string>): void {
  if (!name) return;
  const inner = unwrapParens(name);
  if (inner.kind === SyntaxKind.Identifier) {
    out.add((inner as ts.Identifier).text);
    return;
  }
  if (
    inner.kind === SyntaxKind.ObjectBindingPattern ||
    inner.kind === SyntaxKind.ArrayBindingPattern
  ) {
    for (const el of (inner as ts.ObjectBindingPattern | ts.ArrayBindingPattern).elements) {
      if (el.kind === SyntaxKind.BindingElement) {
        collectBoundNames((el as ts.BindingElement).name, out);
      }
    }
    return;
  }
  if (inner.kind === SyntaxKind.ObjectLiteralExpression) {
    for (const prop of (inner as ts.ObjectLiteralExpression).properties) {
      if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
        const nm = (prop as ts.ShorthandPropertyAssignment).name;
        if (nm.kind === SyntaxKind.Identifier) out.add((nm as ts.Identifier).text);
      } else if (prop.kind === SyntaxKind.PropertyAssignment) {
        collectBoundNames((prop as ts.PropertyAssignment).initializer, out);
      } else if (prop.kind === SyntaxKind.SpreadAssignment) {
        collectBoundNames((prop as ts.SpreadAssignment).expression, out);
      }
    }
    return;
  }
  if (inner.kind === SyntaxKind.ArrayLiteralExpression) {
    for (const el of (inner as ts.ArrayLiteralExpression).elements) {
      if (el.kind === SyntaxKind.SpreadElement) {
        collectBoundNames((el as ts.SpreadElement).expression, out);
      } else if (el.kind !== SyntaxKind.OmittedExpression) {
        collectBoundNames(el, out);
      }
    }
    return;
  }
  if (
    inner.kind === SyntaxKind.BinaryExpression &&
    (inner as ts.BinaryExpression).operatorToken.kind === SyntaxKind.EqualsToken
  ) {
    collectBoundNames((inner as ts.BinaryExpression).left, out);
  }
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
    if (isTsSourceFile(real)) return { kind: "local-ts", path: real };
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

function hasLineTerminator(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    if (ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029) return true;
  }
  return false;
}

function escapeTemplateLineTerminators(s: string): string {
  return s.replace(/(\\*)(?:\r\n|\r|\n|\u2028|\u2029)/g, (match, slashes: string) => {
    // Odd backslash count means a JS LineContinuation (`\` + line terminator -> empty).
    if (slashes.length % 2 === 1) return slashes.slice(0, -1);
    const nl = match.slice(slashes.length);
    if (nl === "\u2028") return `${slashes}\\u2028`;
    if (nl === "\u2029") return `${slashes}\\u2029`;
    return `${slashes}\\n`;
  });
}

function flattenGapText(raw: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw.charCodeAt(i);
    if (ch === 47 && raw.charCodeAt(i + 1) === 47) {
      i += 2;
      while (i < raw.length) {
        const c = raw.charCodeAt(i);
        if (c === 10 || c === 13 || c === 0x2028 || c === 0x2029) break;
        i++;
      }
      out += " ";
    } else if (ch === 47 && raw.charCodeAt(i + 1) === 42) {
      const close = raw.indexOf("*/", i + 2);
      i = close < 0 ? raw.length : close + 2;
      out += " ";
    } else if (ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029) {
      out += " ";
      i++;
    } else {
      out += raw[i]!;
      i++;
    }
  }
  return out;
}

function flattenExprAstToSingleLine(sf: SourceFile, root: Node, renderNode: (n: Node) => string): string {
  const walk = (n: Node): string => {
    const kind = n.kind;
    if (kind === SyntaxKind.StringLiteral) {
      return sf.text
        .slice(n.getStart(sf), n.getEnd())
        .replace(/(\\*)(?:\r\n|\r|\n|\u2028|\u2029)/g, (m, slashes: string) =>
          slashes.length % 2 === 1 ? slashes.slice(0, -1) : m,
        );
    }
    if (
      kind === SyntaxKind.NoSubstitutionTemplateLiteral ||
      kind === SyntaxKind.TemplateHead ||
      kind === SyntaxKind.TemplateMiddle ||
      kind === SyntaxKind.TemplateTail
    ) {
      return escapeTemplateLineTerminators(sf.text.slice(n.getStart(sf), n.getEnd()));
    }
    if (kind === SyntaxKind.RegularExpressionLiteral) {
      return sf.text.slice(n.getStart(sf), n.getEnd());
    }
    const start = n.getStart(sf);
    const end = n.getEnd();
    const children: Node[] = [];
    n.forEachChild((c) => {
      if (c.getStart(sf) >= start && c.getEnd() <= end) children.push(c);
    });
    if (children.length === 0) {
      return flattenGapText(renderNode(n));
    }
    let out = "";
    let cur = start;
    for (const c of children) {
      const cs = c.getStart(sf);
      const ce = c.getEnd();
      if (cs < cur) continue;
      out += flattenGapText(sf.text.slice(cur, cs));
      out += walk(c);
      cur = ce;
    }
    out += flattenGapText(sf.text.slice(cur, end));
    if (
      (kind === SyntaxKind.VariableStatement ||
        kind === SyntaxKind.ExpressionStatement ||
        kind === SyntaxKind.ReturnStatement ||
        kind === SyntaxKind.BreakStatement ||
        kind === SyntaxKind.ContinueStatement ||
        kind === SyntaxKind.DoStatement ||
        kind === SyntaxKind.DebuggerStatement ||
        kind === SyntaxKind.TypeAliasDeclaration) &&
      !out.trimEnd().endsWith(";")
    ) {
      out += ";";
    }
    return out;
  };
  return walk(root);
}

function flattenExprToSingleLine(
  sf: SourceFile,
  expr: Node,
  rendered: string,
  renderNode: (n: Node) => string,
): string {
  if (!hasLineTerminator(rendered)) return rendered;
  try {
    const min = transformSync(`(${rendered});`, {
      loader: "ts",
      minifyWhitespace: true,
      legalComments: "none",
      target: "es2024",
    }).code.trim();
    const stripped = min.endsWith(";") ? min.slice(0, -1) : min;
    // If any line terminator remains (e.g. multiline template literal), use AST-aware flattener so only template chunks are escaped.
    return hasLineTerminator(stripped) ? flattenExprAstToSingleLine(sf, expr, renderNode) : stripped;
  } catch {
    return flattenExprAstToSingleLine(sf, expr, renderNode);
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

function isInsideNodeModules(p: string): boolean {
  return /(?:^|[\\/])node_modules(?:[\\/]|$)/.test(p);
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

function findForHeaderFirstSemicolon(text: string, forStmt: ts.ForStatement, sf: SourceFile): number {
  const skipComment = (pos: number): number => {
    if (text[pos] === "/" && text[pos + 1] === "/") {
      const nl = text.indexOf("\n", pos + 2);
      return nl < 0 ? text.length : nl + 1;
    }
    if (text[pos] === "/" && text[pos + 1] === "*") {
      const close = text.indexOf("*/", pos + 2);
      return close < 0 ? text.length : close + 2;
    }
    return pos;
  };
  let i = forStmt.initializer ? forStmt.initializer.getEnd() : forStmt.getStart(sf) + 3;
  if (!forStmt.initializer) {
    while (i < text.length) {
      const next = skipComment(i);
      if (next !== i) {
        i = next;
        continue;
      }
      if (text[i] === "(") {
        i++;
        break;
      }
      i++;
    }
  }
  while (i < text.length) {
    const next = skipComment(i);
    if (next !== i) {
      i = next;
      continue;
    }
    if (text[i] === ";") return i;
    i++;
  }
  return -1;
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
  readonly isAsync: boolean;
  readonly entries: readonly EnsuresEntry[];
  readonly body: ts.Block;
}

interface InvariantEntry {
  readonly stmt: ts.ExpressionStatement;
  readonly call: ts.CallExpression;
  readonly condExpr: ts.Expression;
}

interface LoopInvariantPlan {
  readonly kind: "while" | "for" | "do" | "for-iter";
  readonly loop: ts.Statement;
  readonly body: ts.Block;
  readonly entries: readonly InvariantEntry[];
  readonly preEntries: readonly InvariantEntry[];
  readonly outermostLabel?: ts.LabeledStatement;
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
  const posLit = (node: Node): string => {
    const lc = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    return `{file:${JSON.stringify(displayFile)},line:${lc.line + 1},col:${lc.character + 1}}`;
  };

  // Pre-scan imported binding/namespace names for fast @triad/core resolution.
  const importedBindingNames = new Set<string>();
  const importedNamespaceNames = new Set<string>();
  for (const stmt of sf.statements) {
    if (stmt.kind !== SyntaxKind.ImportDeclaration) continue;
    const ic = (stmt as ts.ImportDeclaration).importClause;
    if (!ic || ic.phaseModifier === SyntaxKind.TypeKeyword) continue;
    if (ic.name) importedBindingNames.add(ic.name.text);
    const nb = ic.namedBindings;
    if (nb?.kind === SyntaxKind.NamespaceImport) {
      importedNamespaceNames.add((nb as ts.NamespaceImport).name.text);
    } else if (nb?.kind === SyntaxKind.NamedImports) {
      for (const el of (nb as ts.NamedImports).elements) {
        if (!el.isTypeOnly) importedBindingNames.add(el.name.text);
      }
    }
  }
  const CORE_NAMES = new Set(["requires", "ensures", "invariant", "test", "panic"]);
  const coreCache = new Map<Node, TriadCorePrimitive | null>();
  const coreKindOf = (callee: Node): TriadCorePrimitive | undefined => {
    const inner = unwrapParens(callee);
    const cached = coreCache.get(inner);
    if (cached !== undefined) return cached ?? undefined;
    let mayMatch = false;
    if (inner.kind === SyntaxKind.Identifier) {
      const nm = (inner as ts.Identifier).text;
      mayMatch = CORE_NAMES.has(nm) || importedBindingNames.has(nm);
    } else if (inner.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = inner as ts.PropertyAccessExpression;
      const base = unwrapParens(pa.expression);
      mayMatch =
        CORE_NAMES.has(pa.name.text) ||
        (base.kind === SyntaxKind.Identifier &&
          (importedNamespaceNames.has((base as ts.Identifier).text) ||
            importedBindingNames.has((base as ts.Identifier).text)));
    }
    const res = mayMatch ? ta.getTriadCoreSymbolKind(inner) : undefined;
    coreCache.set(inner, res ?? null);
    return res;
  };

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

  // Pass 1: Collect all transforms, local TS deps, and Test receiver candidates.
  const localTsDeps: string[] = [];
  const localTsDepSet = new Set<string>();
  const specifierRewrites = new Map<Node, string>();

  const registerSpecifier = (lit: ts.StringLiteral): void => {
    const raw = lit.text;
    const local = resolveLocalSpecifier(raw, absFile);
    if (local?.kind === "local-ts" && !localTsDepSet.has(local.path)) {
      localTsDepSet.add(local.path);
      localTsDeps.push(local.path);
    }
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
  const loopPlans = new Map<Node, LoopInvariantPlan>();
  const loopWrappedTargets = new Map<Node, LoopInvariantPlan>();
  const loopCondOverrides = new Map<Node, readonly InvariantEntry[]>();
  const loopInvStmtRewrites = new Map<ts.ExpressionStatement, InvariantEntry>();
  const loopBodyEndInvs = new Map<ts.Block, readonly InvariantEntry[]>();
  const continueRewrites = new Map<ts.ContinueStatement, readonly InvariantEntry[]>();
  const testMethodCandidates: { call: ts.CallExpression; recvExpr: Node }[] = [];

  let ensuresSeq = 0;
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

  const registerContinuesInIterLoop = (
    body: ts.Block,
    outerLabels: ReadonlySet<string>,
    entries: readonly InvariantEntry[],
  ): void => {
    const walkCont = (n: Node, loopDepth: number): void => {
      if (n !== body && FUNCTION_BOUNDARY_KINDS.has(n.kind)) return;
      if (n.kind === SyntaxKind.ContinueStatement) {
        const cont = n as ts.ContinueStatement;
        if (cont.label === undefined) {
          if (loopDepth === 0) continueRewrites.set(cont, entries);
        } else if (outerLabels.has(cont.label.text)) {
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
    if (droppedTestStmts.has(n)) return;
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
          const plan: EnsuresFnPlan = { id: ensuresSeq++, isAsync, entries, body };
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
            loopPlans.set(w, { kind: "while", loop: w, body, entries, preEntries: [] });
          } else if (n.kind === SyntaxKind.ForStatement) {
            const f = n as ts.ForStatement;
            for (const e of entries) droppedStmts.add(e.stmt);
            if (f.condition) loopCondOverrides.set(f.condition, entries);
            loopPlans.set(f, { kind: "for", loop: f, body, entries, preEntries: [] });
          } else if (n.kind === SyntaxKind.DoStatement) {
            const d = n as ts.DoStatement;
            for (const e of entries) loopInvStmtRewrites.set(e.stmt, e);
            loopCondOverrides.set(d.expression, entries);
            loopPlans.set(d, { kind: "do", loop: d, body, entries, preEntries: [] });
          } else {
            // ForOfStatement / ForInStatement
            const fi = n as ts.ForOfStatement | ts.ForInStatement;
            const boundNames = new Set<string>();
            if (fi.initializer.kind === SyntaxKind.VariableDeclarationList) {
              for (const vd of (fi.initializer as ts.VariableDeclarationList).declarations) {
                collectBoundNames(vd.name, boundNames);
              }
            } else {
              collectBoundNames(fi.initializer, boundNames);
            }
            const preEntries = entries.filter((e) => !exprReferencesAnyName(e.condExpr, boundNames));
            const outerLabels = new Set<string>();
            let cur: Node = fi;
            let outermostLabel: ts.LabeledStatement | undefined;
            while (cur.parent?.kind === SyntaxKind.LabeledStatement) {
              const ls = cur.parent as ts.LabeledStatement;
              outerLabels.add(ls.label.text);
              outermostLabel = ls;
              cur = ls;
            }
            for (const e of entries) loopInvStmtRewrites.set(e.stmt, e);
            loopBodyEndInvs.set(body, entries);
            registerContinuesInIterLoop(body, outerLabels, entries);
            const plan: LoopInvariantPlan = {
              kind: "for-iter",
              loop: fi,
              body,
              entries,
              preEntries,
              ...(outermostLabel ? { outermostLabel } : {}),
            };
            loopPlans.set(fi, plan);
            if (preEntries.length > 0) {
              loopWrappedTargets.set(outermostLabel ?? fi, plan);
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
  for (const [k, plan] of loopPlans) {
    if (plan.kind === "for" && !(k as ts.ForStatement).condition) markDirty(k);
  }
  for (const n of loopWrappedTargets.keys()) markDirty(n);
  for (const n of loopCondOverrides.keys()) markDirty(n);
  for (const n of loopInvStmtRewrites.keys()) markDirty(n);
  for (const n of loopBodyEndInvs.keys()) markDirty(n);
  for (const n of continueRewrites.keys()) markDirty(n);
  for (const n of testMethodCalls) markDirty(n);

  const renderInvCallInPlace = (entry: InvariantEntry): string =>
    `${rtId}.invariant(${renderNode(entry.condExpr)}, ${posLit(entry.call)})`;
  const renderInvCallSingleLine = (entry: InvariantEntry): string => {
    const rendered = renderNode(entry.condExpr);
    const flat = flattenExprToSingleLine(sf, entry.condExpr, rendered, renderNode);
    return `${rtId}.invariant((${flat}), ${posLit(entry.call)})`;
  };

  const spliceChildren = (n: Node, start: number, end: number): string => {
    const parts: { s: number; e: number; text: string }[] = [];
    n.forEachChild((child) => {
      if (!dirtyNodes.has(child)) return;
      const cs = child.getStart(sf);
      const ce = child.getEnd();
      if (cs < start || ce > end) return;
      parts.push({ s: cs, e: ce, text: renderNode(child) });
    });
    if (parts.length === 0) return sf.text.slice(start, end);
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
        const cont = n as ts.ContinueStatement;
        const checks = contInvs.map((e) => `${renderInvCallSingleLine(e)};`).join(" ");
        const lbl = cont.label ? ` ${cont.label.text}` : "";
        return preserveNewlines(origText, `{ ${checks} continue${lbl}; }`);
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
      if (testMethodCalls.has(call)) {
        const calleeStr = renderNode(call.expression);
        const argsStr = call.arguments.map((a) => renderNode(a)).join(", ");
        const qdot = call.questionDotToken ? "?." : "";
        return preserveNewlines(origText, `${calleeStr}${qdot}(${argsStr}, ${posLit(call)})`);
      }
    }
    if (n.kind === SyntaxKind.ForStatement) {
      const f = n as ts.ForStatement;
      const plan = loopPlans.get(f);
      if (plan && !f.condition) {
        const start = f.getStart(sf);
        const end = f.getEnd();
        const semi = findForHeaderFirstSemicolon(sf.text, f, sf);
        if (semi >= start && semi < end) {
          const condExpr = ` (${plan.entries.map(renderInvCallSingleLine).join(", ")}, true)`;
          const parts: { s: number; e: number; text: string }[] = [
            { s: semi + 1, e: semi + 1, text: condExpr },
          ];
          f.forEachChild((child) => {
            if (!dirtyNodes.has(child)) return;
            const cs = child.getStart(sf);
            const ce = child.getEnd();
            if (cs < start || ce > end) return;
            parts.push({ s: cs, e: ce, text: renderNode(child) });
          });
          parts.sort((a, b) => a.s - b.s || a.e - b.e);
          let out = "";
          let cur = start;
          for (const p of parts) {
            if (p.s < cur) continue;
            out += sf.text.slice(cur, p.s) + p.text;
            cur = p.e;
          }
          return out + sf.text.slice(cur, end);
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
    const preWrap = loopWrappedTargets.get(n);
    if (preWrap && preWrap.preEntries.length > 0) {
      const preChecks = preWrap.preEntries.map((e) => `${renderInvCallSingleLine(e)};`).join(" ");
      return `{ ${preChecks} ${wrappedCond} }`;
    }
    return wrappedCond;
  };

  let patchedTs = dirtyNodes.has(sf) ? spliceChildren(sf, 0, sf.text.length) : sf.text;
  if (needsRuntime) {
    const importStmt = `import * as ${rtId} from ${JSON.stringify(coreSpecifier)};`;
    const insertOff = findRuntimeInsertOffset(sf);
    if (insertOff === 0) {
      patchedTs = `${importStmt} ${patchedTs}`;
    } else if (patchedTs[insertOff - 1] === "\n") {
      patchedTs = `${patchedTs.slice(0, insertOff)}${importStmt} ${patchedTs.slice(insertOff)}`;
    } else {
      // If sf was spliced, leading shebang/directives before first non-directive are verbatim in patchedTs.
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
    localTsDeps,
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

interface CoreTestRuntime {
  clearTests(): void;
  registeredTestCount(): number;
  runTests(filter?: string): Promise<TestResult[]>;
  capturing(f: () => unknown): Promise<unknown[]>;
  asTrap(e: unknown): { readonly code: TestResult["trap"] extends { readonly code: infer C } ? C : never; readonly message: string; readonly pos?: { readonly file: string; readonly line: number; readonly col: number } } | undefined;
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

async function runTestFileNow(
  entryFile: string,
  opts?: RunTestFileOptions,
): Promise<RunTestFileResult> {
  const absEntry = resolve(entryFile);
  const ownSession = opts?.session === undefined;
  const session = opts?.session ?? createTsSession();
  const all = opts?.all ?? false;

  try {
    const graphFiles = collectLocalTsGraph(absEntry, session, opts?.tsconfigPath);
    const checked = checkFiles(graphFiles, {
      session,
      ...(opts?.tsconfigPath ? { tsconfigPath: opts.tsconfigPath } : {}),
    });
    const diagnostics = dedupeDiagnostics(checked.diagnostics);
    if (diagnostics.some((d) => d.severity === "error")) {
      return { diagnostics, results: [], skipped: 0, files: graphFiles };
    }

    const coreEntry = resolveTriadCoreEntry(dirname(absEntry));
    const tmpDir = mkdtempSync(join(tmpdir(), "triad-test-"));
    try {
      let coreUrl = pathToFileURL(coreEntry).href;
      // Node forbids native TS type stripping under node_modules; transpile .ts core entries into tmpDir.
      if (isTsSourceFile(coreEntry) && isInsideNodeModules(coreEntry)) {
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

      const opened = session.openForFiles(graphFiles, opts?.tsconfigPath);
      const canonicalSkip = new Set<string>();
      for (const s of opts?.skipTestFiles ?? []) {
        canonicalSkip.add(safeRealpath(s));
      }

      for (const f of graphFiles) {
        const host = opened.hostsByFile.get(f)!;
        const realF = safeRealpath(f);
        const includeFileTests = all ? !canonicalSkip.has(realF) : f === absEntry;
        const displayFile = f === absEntry ? entryFile : f;

        const emitted = emitManagedJs(host, f, {
          includeTests: includeFileTests,
          displayFile,
          coreSpecifier: coreUrl,
          sourcemap: "inline",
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

      const coreMod = (await import(coreUrl)) as CoreTestRuntime;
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
            return { diagnostics, results: [modFailure], skipped: 0, files: graphFiles };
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
          return { diagnostics, results: [modFailure], skipped: 0, files: graphFiles };
        }

        const total = coreMod.registeredTestCount();
        const rawResults = await coreMod.runTests(opts?.filter);
        const results = all
          ? rawResults
          : rawResults.map(({ file: _f, ...rest }) => rest);
        const skipped = total - results.length;
        return { diagnostics, results, skipped, files: graphFiles };
      } finally {
        coreMod.clearTests();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    if (ownSession) session.close();
  }
}
