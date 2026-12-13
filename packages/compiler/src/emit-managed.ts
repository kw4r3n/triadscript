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
import { createCorePrimitiveResolver, type ForAllCallInfo } from "./contracts.ts";
import {
  JS_TYPE_ONLY_KINDS,
  LOOP_KINDS,
  collectManagedMutationPlan,
  hasSpreadArg,
  skipLeadingDirectives,
  type EmitManagedMutateOptions,
  type EmitManagedMutateTarget,
  type MutBinRewrite,
} from "./emit-managed-mutate.ts";
import type { IrFn, IrModule } from "./ir.ts";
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
  resolveTriadStdEntry,
  resolveTriadStdNodeEntry,
  safeRealpath,
  type Node,
  type SourceFile,
  type TsProjectHost,
  type Type,
  type ts,
} from "./ts-host.ts";
import { getTypeAnalyzer, type TriadCorePrimitive } from "./type-analysis.ts";

export type { EmitManagedMutateOptions, EmitManagedMutateTarget };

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
  /** True when the compiled program includes Spawn isolate entries. */
  readonly hasSpawn?: boolean;
}

export interface EmitManagedOptions {
  /** Include top-level `test(...)` calls with file info (true for `triad test`, false for normal output). */
  readonly includeTests?: boolean;
  /** File path string embedded in runtime `Pos` and `test(..., file)` metadata. */
  readonly displayFile?: string;
  /** Module specifier/URL for `@kw4r3n/triad-core` (defaults to project `node_modules/@kw4r3n/triad-core` or bundled fallback). */
  readonly coreSpecifier?: string;
  /** Module specifier/URL for `@kw4r3n/triad-core/internal` (defaults to project `node_modules/@kw4r3n/triad-core/internal` or bundled fallback). */
  readonly coreInternalSpecifier?: string;
  /** Module specifier/URL for `@kw4r3n/triad-std` (defaults to project `node_modules/@kw4r3n/triad-std` or bundled fallback). */
  readonly stdSpecifier?: string;
  /** Module specifier/URL for `@kw4r3n/triad-std/node` (defaults to project `node_modules/@kw4r3n/triad-std/node` or bundled fallback). */
  readonly stdNodeSpecifier?: string;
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

const isLineTermCode = (c: number): boolean =>
  c === 10 || c === 13 || c === 0x2028 || c === 0x2029;

const isHorizontalWs = (s: string, i: number): boolean => {
  const c = s.charCodeAt(i);
  if (isLineTermCode(c)) return false;
  return c === 32 || c === 9 || c === 11 || c === 12 || (c >= 0xa0 && /\s/.test(s[i]!));
};

function skipWsAndComments(text: string, pos: number, end = text.length): number {
  let i = pos;
  while (i < end) {
    if (isLineTermCode(text.charCodeAt(i)) || isHorizontalWs(text, i)) {
      i++;
      continue;
    }
    if (text.charCodeAt(i) === 47 && i + 1 < end) {
      const n = text.charCodeAt(i + 1);
      if (n === 47) {
        i += 2;
        while (i < end && !isLineTermCode(text.charCodeAt(i))) i++;
        continue;
      }
      if (n === 42) {
        const close = text.indexOf("*/", i + 2);
        i = close >= 0 && close + 2 <= end ? close + 2 : end;
        continue;
      }
    }
    break;
  }
  return i;
}

function findForHeaderFirstSemi(text: string, f: ts.ForStatement, sf: SourceFile): number {
  const start = f.getStart(sf);
  const end = f.getEnd();
  let pos = f.initializer ? f.initializer.getEnd() : skipWsAndComments(text, start + 3, end);
  if (!f.initializer) {
    if (pos >= end || text.charCodeAt(pos) !== 40) return -1;
    pos++;
  }
  pos = skipWsAndComments(text, pos, end);
  return pos < end && text.charCodeAt(pos) === 59 ? pos : -1;
}

function escapedNewlineAdvance(s: string, slashIdx: number, end: number): number {
  if (slashIdx + 1 >= end) return 0;
  const next = s.charCodeAt(slashIdx + 1);
  if (next === 13) return slashIdx + 2 < end && s.charCodeAt(slashIdx + 2) === 10 ? 3 : 2;
  return next === 10 || next === 0x2028 || next === 0x2029 ? 2 : 0;
}

function scanQuotedString(s: string, start: number): [string, number] {
  const quote = s.charCodeAt(start);
  let out = s[start]!;
  let i = start + 1;
  while (i < s.length) {
    const ch = s.charCodeAt(i);
    if (ch === 92 && i + 1 < s.length) {
      const skip = escapedNewlineAdvance(s, i, s.length);
      if (skip > 0) {
        i += skip;
        continue;
      }
      out += s.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === 0x2028 || ch === 0x2029) {
      out += ch === 0x2028 ? "\\u2028" : "\\u2029";
      i++;
      continue;
    }
    out += s[i]!;
    i++;
    if (ch === quote) break;
  }
  return [out, i];
}

function scanRegexLiteral(s: string, start: number): [string, number] {
  let i = start + 1;
  let inClass = false;
  while (i < s.length) {
    const ch = s.charCodeAt(i);
    if (isLineTermCode(ch)) break;
    if (ch === 92 && i + 1 < s.length) {
      i += 2;
      continue;
    }
    if (ch === 91) inClass = true;
    else if (ch === 93) inClass = false;
    else if (ch === 47 && !inClass) {
      i++;
      break;
    }
    i++;
  }
  while (i < s.length && /[a-zA-Z]/.test(s[i]!)) i++;
  return [s.slice(start, i), i];
}

const FLAT_ASI_KWS = new Set(["return", "throw", "break", "continue", "yield", "debugger"]);
const FLAT_CTRL_KWS = new Set(["if", "while", "for", "with", "catch"]);
const FLAT_INFIX_KWS = new Set(["in", "instanceof", "as", "satisfies"]);
const FLAT_OPEN_KWS = new Set([
  ...FLAT_CTRL_KWS,
  ...FLAT_INFIX_KWS,
  "else", "do", "try", "finally", "case", "default", "switch", "const", "let", "var",
  "function", "class", "import", "export", "extends", "implements", "typeof", "void",
  "delete", "await", "new", "of",
]);
const FLAT_NO_SEMI = new Set([";", ",", ")", "]", "}", ":"]);
const FLAT_RBRACE_CONT = new Set([
  "else", "catch", "finally", "while", ".", "?.", "(", "[", "`", "?", "extends", "implements", "=>",
]);
const FLAT_NUM_RE =
  /(?:0[xX][0-9a-fA-F_]+n?|0[bB][01_]+n?|0[oO][0-7_]+n?|(?:\d[\d_]*(?:\.(?!\.)[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?n?)/y;
const FLAT_IDENT_RE = /#?[\p{ID_Start}_$][\p{ID_Continue}$\u200c\u200d]*/yu;
const FLAT_OP_RE =
  />>>=|===|!==|>>>|\*\*=|<<=|>>=|&&=|\|\|=|\?\?=|\.\.\.|=>|==|!=|<=|>=|&&|\|\||\?\?|\*\*|<<|>>|[+\-*/%&|^]=/y;

/** Single-pass lexical JS/TS flattener: strips comments, escapes template newlines, preserves ASI. */
function flattenExprToSingleLine(rendered: string): string {
  if (!/[\r\n\u2028\u2029]|\/\/|\/\*/.test(rendered)) return rendered;
  type TokKind = "none" | "open" | "asiKw" | "value" | "close" | "rbrace";
  const len = rendered.length;
  let out = "";
  let i = 0;
  let prevKind = "none" as TokKind;
  let regexAllowed = true;
  let prevWasDot = false;
  let lastControlKw = false;
  let sawWs = false;
  let sawNl = false;
  let braceDepth = 0;
  const delimStack: ("(" | "[" | "{" | "${")[] = [];
  const parenCtrlStack: boolean[] = [];
  const tplBraceDepths: number[] = [];
  const curPrev = (): TokKind => prevKind;

  const emit = (tok: string, nextKind: TokKind, nextRegex: boolean, opts?: {
    isStmtStart?: boolean;
    isBinary?: boolean;
    isDot?: boolean;
    isControl?: boolean;
  }): void => {
    const isStmtStart = opts?.isStmtStart ?? false;
    const isBinary = opts?.isBinary ?? false;
    if (out.length > 0 && sawWs) {
      const top = delimStack[delimStack.length - 1];
      const asiZone = top === undefined || top === "{" || top === "${";
      let semi = false;
      if (sawNl && asiZone && !FLAT_NO_SEMI.has(tok)) {
        if (prevKind === "asiKw") semi = true;
        else if (prevKind === "rbrace") semi = !isBinary && !FLAT_RBRACE_CONT.has(tok) && isStmtStart;
        else if (prevKind === "value" || prevKind === "close") {
          semi = tok === "{" ? prevKind !== "close" : isStmtStart;
        }
      }
      out += semi ? "; " : " ";
    }
    out += tok;
    sawWs = false;
    sawNl = false;
    prevKind = nextKind;
    regexAllowed = nextRegex;
    prevWasDot = opts?.isDot ?? false;
    lastControlKw = opts?.isControl ?? false;
  };

  const scanTemplateChunk = (): void => {
    while (i < len) {
      const ch = rendered.charCodeAt(i);
      if (ch === 96) {
        out += "`";
        i++;
        prevKind = "value";
        regexAllowed = false;
        prevWasDot = false;
        lastControlKw = false;
        return;
      }
      if (ch === 36 && i + 1 < len && rendered.charCodeAt(i + 1) === 123) {
        out += "${";
        i += 2;
        braceDepth++;
        tplBraceDepths.push(braceDepth);
        delimStack.push("${");
        prevKind = "open";
        regexAllowed = true;
        prevWasDot = false;
        lastControlKw = false;
        sawWs = false;
        sawNl = false;
        return;
      }
      if (ch === 92 && i + 1 < len) {
        const skip = escapedNewlineAdvance(rendered, i, len);
        if (skip > 0) {
          i += skip;
          continue;
        }
        out += rendered.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch === 13) {
        out += "\\n";
        i += i + 1 < len && rendered.charCodeAt(i + 1) === 10 ? 2 : 1;
      } else if (ch === 10 || ch === 0x2028 || ch === 0x2029) {
        out += ch === 10 ? "\\n" : ch === 0x2028 ? "\\u2028" : "\\u2029";
        i++;
      } else {
        out += rendered[i++]!;
      }
    }
  };

  while (i < len) {
    const ch = rendered.charCodeAt(i);
    if (isLineTermCode(ch)) {
      sawWs = true;
      sawNl = true;
      i++;
      continue;
    }
    if (isHorizontalWs(rendered, i)) {
      sawWs = true;
      i++;
      continue;
    }
    if (ch === 47 && i + 1 < len) {
      const n = rendered.charCodeAt(i + 1);
      if (n === 47) {
        sawWs = true;
        i += 2;
        while (i < len && !isLineTermCode(rendered.charCodeAt(i))) i++;
        continue;
      }
      if (n === 42) {
        sawWs = true;
        const close = rendered.indexOf("*/", i + 2);
        const endPos = close >= 0 ? close + 2 : len;
        if (/[\r\n\u2028\u2029]/.test(rendered.slice(i + 2, endPos))) sawNl = true;
        i = endPos;
        continue;
      }
      if (regexAllowed) {
        const [reTok, nextIdx] = scanRegexLiteral(rendered, i);
        i = nextIdx;
        emit(reTok, "value", false, { isStmtStart: true });
        continue;
      }
    }
    if (ch === 34 || ch === 39) {
      const [strTok, nextIdx] = scanQuotedString(rendered, i);
      i = nextIdx;
      emit(strTok, "value", false, { isStmtStart: true });
      continue;
    }
    if (ch === 96) {
      emit("`", "open", false);
      i++;
      scanTemplateChunk();
      continue;
    }
    if (
      (ch >= 48 && ch <= 57) ||
      (ch === 46 && i + 1 < len && rendered.charCodeAt(i + 1) >= 48 && rendered.charCodeAt(i + 1) <= 57)
    ) {
      FLAT_NUM_RE.lastIndex = i;
      const m = FLAT_NUM_RE.exec(rendered);
      if (m) {
        i += m[0].length;
        emit(m[0], "value", false, { isStmtStart: true });
        continue;
      }
    }
    FLAT_IDENT_RE.lastIndex = i;
    const idM = FLAT_IDENT_RE.exec(rendered);
    if (idM) {
      const word = idM[0];
      i += word.length;
      const isKw = !prevWasDot && word.charCodeAt(0) !== 35;
      const isInfix = isKw && FLAT_INFIX_KWS.has(word);
      const nextKind: TokKind =
        isKw && FLAT_ASI_KWS.has(word)
          ? "asiKw"
          : isKw && FLAT_OPEN_KWS.has(word)
            ? "open"
            : "value";
      emit(word, nextKind, nextKind !== "value", {
        isStmtStart: !isInfix,
        isBinary: isInfix,
        isControl: isKw && FLAT_CTRL_KWS.has(word),
      });
      continue;
    }
    if (
      ch === 63 &&
      rendered.charCodeAt(i + 1) === 46 &&
      !(i + 2 < len && rendered.charCodeAt(i + 2) >= 48 && rendered.charCodeAt(i + 2) <= 57)
    ) {
      i += 2;
      emit("?.", "open", true, { isDot: true });
      continue;
    }
    if (
      i + 1 < len &&
      ((ch === 43 && rendered.charCodeAt(i + 1) === 43) ||
        (ch === 45 && rendered.charCodeAt(i + 1) === 45))
    ) {
      const tok = rendered.slice(i, i + 2);
      const isPostfix = !sawNl && (curPrev() === "value" || curPrev() === "close");
      i += 2;
      emit(tok, isPostfix ? "close" : "open", !isPostfix, { isStmtStart: true });
      continue;
    }
    FLAT_OP_RE.lastIndex = i;
    const opM = FLAT_OP_RE.exec(rendered);
    if (opM) {
      i += opM[0].length;
      emit(opM[0], "open", true, { isBinary: opM[0] !== "..." });
      continue;
    }

    const chStr = rendered[i++]!;
    if (ch === 40) {
      delimStack.push("(");
      parenCtrlStack.push(lastControlKw);
      emit("(", "open", true);
    } else if (ch === 91) {
      delimStack.push("[");
      emit("[", "open", true);
    } else if (ch === 123) {
      braceDepth++;
      delimStack.push("{");
      emit("{", "open", true, { isStmtStart: true });
    } else if (ch === 41) {
      if (delimStack[delimStack.length - 1] === "(") delimStack.pop();
      const isCtrl = parenCtrlStack.pop() ?? false;
      emit(")", isCtrl ? "open" : "close", isCtrl);
    } else if (ch === 93) {
      if (delimStack[delimStack.length - 1] === "[") delimStack.pop();
      emit("]", "close", false);
    } else if (ch === 125) {
      const topTpl = tplBraceDepths[tplBraceDepths.length - 1];
      if (topTpl !== undefined && braceDepth === topTpl) {
        emit("}", "close", false);
        tplBraceDepths.pop();
        braceDepth--;
        if (delimStack[delimStack.length - 1] === "${") delimStack.pop();
        scanTemplateChunk();
      } else {
        if (delimStack[delimStack.length - 1] === "{") delimStack.pop();
        braceDepth = Math.max(0, braceDepth - 1);
        emit("}", "rbrace", true);
      }
    } else if (ch === 33) {
      const isPostfixNonNull = !sawNl && (curPrev() === "value" || curPrev() === "close");
      emit("!", isPostfixNonNull ? "value" : "open", !isPostfixNonNull, { isStmtStart: true });
    } else {
      const isUnaryPrefix = ch === 126;
      emit(chStr, "open", ch !== 46, {
        isStmtStart: isUnaryPrefix,
        isBinary: !isUnaryPrefix && !FLAT_NO_SEMI.has(chStr) && ch !== 46,
        isDot: ch === 46,
      });
    }
  }
  return out;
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
  const dirEnd = skipLeadingDirectives(sf.statements);
  if (dirEnd > 0) offset = sf.statements[dirEnd - 1]!.getEnd();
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
  readonly wrapAfterUsing?: {
    readonly lastStmt: ts.ExpressionStatement;
    readonly isAsync: boolean;
    readonly ctxVar?: string;
  };
}

const irFnByNameCache = new WeakMap<IrModule, ReadonlyMap<string, IrFn>>();

function getIrFnByName(ir: IrModule, name: string): IrFn | undefined {
  let byName = irFnByNameCache.get(ir);
  if (!byName) {
    const m = new Map<string, IrFn>();
    for (const fn of ir.fns) m.set(fn.name, fn);
    irFnByNameCache.set(ir, m);
    byName = m;
  }
  return byName.get(name);
}

function blockContainsUsing(body: ts.Block): boolean {
  let found = false;
  const visit = (n: Node): void => {
    if (found) return;
    if (
      n !== body &&
      (FUNCTION_LIKE_SCOPE_KINDS.has(n.kind) ||
        n.kind === SyntaxKind.ClassDeclaration ||
        n.kind === SyntaxKind.ClassExpression)
    ) {
      return;
    }
    if (
      n.kind === SyntaxKind.VariableDeclarationList &&
      (((n as ts.VariableDeclarationList).flags & (NodeFlags.Using | NodeFlags.AwaitUsing)) !== 0)
    ) {
      found = true;
      return;
    }
    n.forEachChild(visit);
  };
  visit(body);
  return found;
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
  const stdSpecifier =
    opts?.stdSpecifier ?? pathToFileURL(resolveTriadStdEntry(dirname(absFile))).href;
  const stdNodeSpecifier =
    opts?.stdNodeSpecifier ?? pathToFileURL(resolveTriadStdNodeEntry(dirname(absFile))).href;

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
    | {
        readonly kind: "bridge";
        readonly prefix: string;
        readonly name: string;
        readonly irName: string;
        readonly paramCount: number;
      }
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
      const irFn = getIrFnByName(nativeBridge.ir, irName);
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
        const paramCount = irFn ? irFn.params.length : fn.parameters.length;
        strictFnReplacements.set(fn, { kind: "bridge", prefix, name, irName, paramCount });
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
    if (raw === "@kw4r3n/triad-core") {
      specifierRewrites.set(lit, coreSpecifier);
    } else if (raw === "@kw4r3n/triad-std") {
      specifierRewrites.set(lit, stdSpecifier);
    } else if (raw === "@kw4r3n/triad-std/node") {
      specifierRewrites.set(lit, stdNodeSpecifier);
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
  const wrapUsingClauses = new Set<ts.CaseClause | ts.DefaultClause>();
  const consumingVarDecls = new Set<ts.VariableDeclaration>();
  const hasModuleNativeOrSpawn =
    nativeBridge !== undefined &&
    (nativeBridge.ir.fns.length > 0 ||
      (nativeBridge.ir.rtAudioKernels?.length ?? 0) > 0 ||
      Boolean(nativeBridge.hasSpawn) ||
      (opts?.isolateEntryNames?.size ?? 0) > 0);
  const enableTrapBusHooks = Boolean(nativeBridge?.checkTrapBus);
  const enableAsyncCtx = Boolean(nativeBridge?.preserveAsyncCtx) && hasModuleNativeOrSpawn;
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

  const fnHasAwaitBoundary = (body: Node): boolean => {
    let found = false;
    const walk = (node: Node): void => {
      if (found || JS_TYPE_ONLY_KINDS.has(node.kind)) return;
      if (node !== body && FUNCTION_LIKE_SCOPE_KINDS.has(node.kind)) return;
      if (node.kind === SyntaxKind.AwaitExpression || node.kind === SyntaxKind.YieldExpression) {
        found = true;
        return;
      }
      if (node.kind === SyntaxKind.ForOfStatement) {
        const fo = node as ts.ForOfStatement;
        if (
          fo.awaitModifier !== undefined ||
          (fo.initializer.kind === SyntaxKind.VariableDeclarationList &&
            ((fo.initializer as ts.VariableDeclarationList).flags & NodeFlags.AwaitUsing) ===
              NodeFlags.AwaitUsing)
        ) {
          found = true;
          return;
        }
      } else if (node.kind === SyntaxKind.ForStatement) {
        const init = (node as ts.ForStatement).initializer;
        if (
          init?.kind === SyntaxKind.VariableDeclarationList &&
          ((init as ts.VariableDeclarationList).flags & NodeFlags.AwaitUsing) ===
            NodeFlags.AwaitUsing
        ) {
          found = true;
          return;
        }
      } else if (
        node.kind === SyntaxKind.VariableStatement &&
        ((node as ts.VariableStatement).declarationList.flags & NodeFlags.AwaitUsing) ===
          NodeFlags.AwaitUsing
      ) {
        found = true;
        return;
      }
      node.forEachChild(walk);
    };
    walk(body);
    return found;
  };

  const scanNode = (n: Node): void => {
    if (droppedTestStmts.has(n) || strictTopFns.has(n as ts.FunctionDeclaration)) return;
    const isFnScope = FUNCTION_LIKE_SCOPE_KINDS.has(n.kind);
    const prevAsyncCtx = currentAsyncCtxVar;
    if (isFnScope) {
      const fnLike = n as ts.FunctionLikeDeclaration;
      if (
        enableAsyncCtx &&
        isAsyncFn(fnLike) &&
        fnLike.body &&
        (fnLike.asteriskToken !== undefined || fnHasAwaitBoundary(fnLike.body))
      ) {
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
          const isSwitchClause =
            n.kind === SyntaxKind.CaseClause || n.kind === SyntaxKind.DefaultClause;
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
              if (isSwitchClause) {
                wrapUsingClauses.add(n as ts.CaseClause | ts.DefaultClause);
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
        if (
          n.parent?.kind === SyntaxKind.CaseClause ||
          n.parent?.kind === SyntaxKind.DefaultClause
        ) {
          wrapUsingClauses.add(n.parent as ts.CaseClause | ts.DefaultClause);
        }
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
          let i = skipLeadingDirectives(stmts);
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
            const hasUsing = blockContainsUsing(body);
            const plan: EnsuresFnPlan = {
              id: ensuresSeq++,
              entries,
              ...(hasUsing
                ? {
                    wrapAfterUsing: {
                      lastStmt: entries[entries.length - 1]!.stmt,
                      isAsync,
                      ...(currentAsyncCtxVar ? { ctxVar: currentAsyncCtxVar } : {}),
                    },
                  }
                : {}),
            };
            ensuresByBody.set(body, plan);
            for (let k = 0; k < entries.length; k++) {
              ensuresStmtRewrites.set(entries[k]!.stmt, {
                plan,
                entryIndex: k,
                isLast: k === entries.length - 1,
              });
            }
            if (hasUsing) {
              if (isAsync && enableTrapBusHooks) needsNative = true;
            } else {
              registerReturnsInFn(body, plan.id, isAsync, currentAsyncCtxVar);
            }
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
                !hasSpreadArg(call)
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
      readonly descs: readonly import("@kw4r3n/triad-core/internal").GenDesc[];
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
        }
      } else {
        testMethodCalls.add(cand.call);
      }
    }
  }

  // Stage 4C-2: Managed 1-build JS mutation instrumentation & loop/entry step fuel.
  const mutateOpt = opts?.mutate;
  let needsMut = false;
  let mutTargetBlocks = new Map<ts.Block, { readonly id: number; readonly watchRequires: boolean }>() as ReadonlyMap<
    ts.Block,
    { readonly id: number; readonly watchRequires: boolean }
  >;
  let mutStepBlocks = new Set<ts.Block>() as ReadonlySet<ts.Block>;
  let mutStepNonBlockBodies = new Set<ts.Statement>() as ReadonlySet<ts.Statement>;
  let mutStepExprBodies = new Set<Node>() as ReadonlySet<Node>;
  let watchedRequiresCalls = new Map<ts.CallExpression, number>() as ReadonlyMap<ts.CallExpression, number>;
  let mutBinRewrites = new Map<ts.BinaryExpression, MutBinRewrite>() as ReadonlyMap<
    ts.BinaryExpression,
    MutBinRewrite
  >;
  let mutLitRewrites = new Map<Node, { readonly id: number; readonly alt: string }>() as ReadonlyMap<
    Node,
    { readonly id: number; readonly alt: string }
  >;
  let mutCondWraps = new Map<Node, number>() as ReadonlyMap<Node, number>;
  let mutStmtDeletes = new Map<ts.ExpressionStatement, number>() as ReadonlyMap<
    ts.ExpressionStatement,
    number
  >;

  if (mutateOpt) {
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
    const plan = collectManagedMutationPlan({
      sf,
      canonFile,
      host,
      ta,
      mutateOpt,
      strictTopFns,
      droppedStmts,
      droppedTestStmts,
      keptTestCalls,
      requiresCalls,
      panicCalls,
      contractRootNodes,
      getDirectCoreStmt: directCoreStmt,
    });
    needsMut = plan.needsMut;
    mutTargetBlocks = plan.mutTargetBlocks;
    mutStepBlocks = plan.mutStepBlocks;
    mutStepNonBlockBodies = plan.mutStepNonBlockBodies;
    mutStepExprBodies = plan.mutStepExprBodies;
    watchedRequiresCalls = plan.watchedRequiresCalls;
    mutBinRewrites = plan.mutBinRewrites;
    mutLitRewrites = plan.mutLitRewrites;
    mutCondWraps = plan.mutCondWraps;
    mutStmtDeletes = plan.mutStmtDeletes;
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
  for (const n of wrapUsingClauses) markDirty(n);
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
        const argList =
          strictRepl.paramCount === 0
            ? ""
            : Array.from({ length: strictRepl.paramCount }, (_, i) => `${natId}_a${i}`).join(", ");
        return preserveNewlines(
          origText,
          `${strictRepl.prefix}function${namePart}(${argList}) { return ${natId}.inst[${JSON.stringify(strictRepl.irName)}](${argList}); }`,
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
        const descsLit = JSON.stringify(forAllPlan.descs);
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
        return body;
      }
    }
    if (n.kind === SyntaxKind.ForStatement) {
      const f = n as ts.ForStatement;
      const entries = forNoCondInvs.get(f);
      if (entries) {
        const start = f.getStart(sf);
        const end = f.getEnd();
        const semi = findForHeaderFirstSemi(sf.text, f, sf);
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
        if (ensPlan?.wrapAfterUsing) {
          const splitPos = ensPlan.wrapAfterUsing.lastStmt.getEnd();
          const prefix =
            headParts.length > 0
              ? `{ ${headParts.join(" ")} ${spliceChildren(b, start + 1, splitPos)}`
              : spliceChildren(b, start, splitPos);
          const rest = spliceChildren(b, splitPos, end - 1);
          const afterArg = ensPlan.wrapAfterUsing.ctxVar ? `, ${ensPlan.wrapAfterUsing.ctxVar}` : "";
          const iife = ensPlan.wrapAfterUsing.isAsync
            ? enableTrapBusHooks
              ? `${natId}.afterAwait(await (async () => {${rest}})()${afterArg})`
              : `await (async () => {${rest}})()`
            : `(() => {${rest}})()`;
          const watchClose = mutTarget?.watchRequires
            ? ` } finally { ${mutId}.leave(${mutTarget.id}); }`
            : "";
          return `${prefix} return ${rtId}_ret${ensPlan.id}(${iife});${watchClose} }`;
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

    if (
      (n.kind === SyntaxKind.CaseClause || n.kind === SyntaxKind.DefaultClause) &&
      wrapUsingClauses.has(n as ts.CaseClause | ts.DefaultClause)
    ) {
      const cc = n as ts.CaseClause | ts.DefaultClause;
      if (cc.statements.length > 0) {
        const stmtsStart = cc.statements[0]!.getStart(sf);
        const prefix = spliceChildren(cc, cc.getStart(sf), stmtsStart);
        const body = spliceChildren(cc, stmtsStart, cc.getEnd());
        return `${prefix}{ ${body} }`;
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
    const safePrefix = prefix.replace(/[^a-zA-Z0-9_$]/g, "_");
    const seenIso = new Set<string>();
    for (const stmt of sf.statements) {
      if (stmt.kind !== SyntaxKind.FunctionDeclaration) continue;
      const fn = stmt as ts.FunctionDeclaration;
      if (!fn.body || !fn.name) continue;
      const name = fn.name.text;
      if (!opts.isolateEntryNames.has(name) || seenIso.has(name)) continue;
      seenIso.add(name);
      const exportName = `__triad_iso_${safePrefix}${isoIdx++}`;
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
