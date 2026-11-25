import { resolve } from "node:path";
import type { Diagnostic, Fix, Range } from "./diagnostics.ts";
import {
  NodeFlags,
  SyntaxKind,
  createTsSession,
  type Node,
  type SourceFile,
  type TriadCorePrimitive,
  type TsHostSession,
  type TsProjectHost,
  type TsSymbol,
  type Type,
  type VarianceViolation,
  type ts,
} from "./ts-host.ts";

export interface OverlayTiming {
  readonly startupMs: number;
  readonly snapshotMs: number;
  readonly semanticMs: number;
  readonly batchTypesMs: number;
  readonly batchSymbolsMs: number;
  readonly typeNodeCount: number;
  readonly symbolNodeCount: number;
}

export interface OverlayResult {
  readonly diagnostics: Diagnostic[];
  readonly timing: OverlayTiming;
}

export interface CheckOptions {
  readonly session?: TsHostSession;
  readonly tsconfigPath?: string;
}

export const BANNED_AMBIENT_GLOBALS = new Set([
  "console",
  "process",
  "fetch",
  "globalThis",
  "window",
  "document",
  "setTimeout",
  "setInterval",
  "setImmediate",
  "queueMicrotask",
  "Date",
  "performance",
  "crypto",
  "eval",
  "Function",
  "require",
  "XMLHttpRequest",
  "WebSocket",
  "localStorage",
  "sessionStorage",
]);

const BANNED_AMBIENT_MEMBERS = new Map<string, Set<string>>([
  ["Math", new Set(["random"])],
  ["JSON", new Set(["parse"])],
]);

export const BANNED_MEMBER_NAMES = new Set(["random", "parse"]);

const CORE_PRIMITIVE_NAMES = new Set(["requires", "ensures", "invariant", "test", "panic"]);

const ALL_ASSIGNMENT_OPS = new Set<SyntaxKind>([
  SyntaxKind.EqualsToken,
  SyntaxKind.PlusEqualsToken,
  SyntaxKind.MinusEqualsToken,
  SyntaxKind.AsteriskEqualsToken,
  SyntaxKind.AsteriskAsteriskEqualsToken,
  SyntaxKind.SlashEqualsToken,
  SyntaxKind.PercentEqualsToken,
  SyntaxKind.LessThanLessThanEqualsToken,
  SyntaxKind.GreaterThanGreaterThanEqualsToken,
  SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  SyntaxKind.AmpersandEqualsToken,
  SyntaxKind.BarEqualsToken,
  SyntaxKind.CaretEqualsToken,
  SyntaxKind.BarBarEqualsToken,
  SyntaxKind.AmpersandAmpersandEqualsToken,
  SyntaxKind.QuestionQuestionEqualsToken,
]);

const SUPPRESSED_AMBIENT_TS_CODES = new Set([2304, 2552, 2580, 2583, 2584, 2591]);

const IMPLICIT_ANY_TS_CODES = new Set([
  7005,
  7006,
  7008,
  7009,
  7010,
  7011,
  7013,
  7015,
  7017,
  7018,
  7019,
  7020,
  7022,
  7023,
  7024,
  7025,
  7031,
  7032,
  7033,
  7034,
  7052,
  7053,
  7055,
  7057,
]);

const TYPE_ONLY_NODE_KINDS = new Set<SyntaxKind>([
  SyntaxKind.InterfaceDeclaration,
  SyntaxKind.TypeAliasDeclaration,
  SyntaxKind.TypeReference,
  SyntaxKind.TypeParameter,
  SyntaxKind.TypeQuery,
  SyntaxKind.TypeOperator,
  SyntaxKind.IndexedAccessType,
  SyntaxKind.ConditionalType,
  SyntaxKind.MappedType,
  SyntaxKind.FunctionType,
  SyntaxKind.ConstructorType,
  SyntaxKind.TypeLiteral,
  SyntaxKind.UnionType,
  SyntaxKind.IntersectionType,
  SyntaxKind.TupleType,
  SyntaxKind.ArrayType,
  SyntaxKind.ParenthesizedType,
  SyntaxKind.OptionalType,
  SyntaxKind.RestType,
  SyntaxKind.NamedTupleMember,
  SyntaxKind.ImportType,
  SyntaxKind.TemplateLiteralType,
  SyntaxKind.TypePredicate,
  SyntaxKind.LiteralType,
  SyntaxKind.PropertySignature,
  SyntaxKind.MethodSignature,
  SyntaxKind.CallSignature,
  SyntaxKind.ConstructSignature,
  SyntaxKind.IndexSignature,
]);

export type Layer = "managed" | "strict" | "rt";

function posOf(sf: SourceFile, offset: number): { line: number; col: number } {
  const lc = sf.getLineAndCharacterOfPosition(offset);
  return { line: lc.line + 1, col: lc.character + 1 };
}

function rangeOfOffsets(sf: SourceFile, start: number, end: number): Range {
  return { start: posOf(sf, start), end: posOf(sf, end) };
}

function rangeOfNode(sf: SourceFile, node: Node): Range {
  return rangeOfOffsets(sf, node.getStart(sf), node.getEnd());
}

export function directiveKind(stmt: ts.Statement): Layer | undefined {
  if (stmt.kind !== SyntaxKind.ExpressionStatement) return undefined;
  const expr = (stmt as ts.ExpressionStatement).expression;
  if (expr.kind !== SyntaxKind.StringLiteral) return undefined;
  const text = (expr as ts.StringLiteral).text;
  if (text === "use rt") return "rt";
  if (text === "use owned") return "strict";
  return undefined;
}

export function scanLeadingLayerDirective(
  statements: readonly ts.Statement[],
): { readonly layer: Layer; readonly stmt: ts.Statement } | undefined {
  for (const stmt of statements) {
    if (
      stmt.kind !== SyntaxKind.ExpressionStatement ||
      (stmt as ts.ExpressionStatement).expression.kind !== SyntaxKind.StringLiteral
    ) {
      break;
    }
    const dir = directiveKind(stmt);
    if (dir !== undefined) return { layer: dir, stmt };
  }
  return undefined;
}

function isAsConst(node: ts.AsExpression): boolean {
  const ty = node.type;
  if (ty.kind === SyntaxKind.TypeReference) {
    const tr = ty as ts.TypeReferenceNode;
    return tr.typeName.kind === SyntaxKind.Identifier && (tr.typeName as ts.Identifier).text === "const";
  }
  return false;
}

function unwrapParens(node: Node): Node {
  let cur = node;
  while (cur.kind === SyntaxKind.ParenthesizedExpression) {
    cur = (cur as ts.ParenthesizedExpression).expression;
  }
  return cur;
}

function unwrapTrailingExpr(expr: Node): Node {
  let cur = expr;
  while (true) {
    if (cur.kind === SyntaxKind.ParenthesizedExpression) {
      cur = (cur as ts.ParenthesizedExpression).expression;
    } else if (
      cur.kind === SyntaxKind.BinaryExpression &&
      (cur as ts.BinaryExpression).operatorToken.kind === SyntaxKind.CommaToken
    ) {
      cur = (cur as ts.BinaryExpression).right;
    } else {
      return cur;
    }
  }
}

function isAssignmentExpr(node: Node): boolean {
  if (node.kind !== SyntaxKind.BinaryExpression) return false;
  const op = (node as ts.BinaryExpression).operatorToken.kind;
  return (
    op === SyntaxKind.EqualsToken ||
    op === SyntaxKind.QuestionQuestionEqualsToken ||
    op === SyntaxKind.BarBarEqualsToken ||
    op === SyntaxKind.AmpersandAmpersandEqualsToken
  );
}

function isAccessBase(node: Node): boolean {
  let cur = node;
  while (cur.parent?.kind === SyntaxKind.ParenthesizedExpression) {
    cur = cur.parent;
  }
  const p = cur.parent;
  if (!p) return false;
  if (p.kind === SyntaxKind.PropertyAccessExpression) {
    return (p as ts.PropertyAccessExpression).expression === cur;
  }
  if (p.kind === SyntaxKind.ElementAccessExpression) {
    return (p as ts.ElementAccessExpression).expression === cur;
  }
  return false;
}

function isCallCallee(node: Node): boolean {
  let cur = node;
  while (cur.parent?.kind === SyntaxKind.ParenthesizedExpression) {
    cur = cur.parent;
  }
  const p = cur.parent;
  if (!p) return false;
  if (p.kind === SyntaxKind.CallExpression || p.kind === SyntaxKind.NewExpression) {
    return (p as ts.CallExpression | ts.NewExpression).expression === cur;
  }
  if (p.kind === SyntaxKind.TaggedTemplateExpression) {
    return (p as ts.TaggedTemplateExpression).tag === cur;
  }
  return false;
}

function isStandaloneExprStmt(node: Node): boolean {
  let cur = node;
  while (cur.parent?.kind === SyntaxKind.ParenthesizedExpression) {
    cur = cur.parent;
  }
  return cur.parent?.kind === SyntaxKind.ExpressionStatement;
}

function isObjectDestructSource(node: Node): boolean {
  let cur = node;
  while (cur.parent?.kind === SyntaxKind.ParenthesizedExpression) {
    cur = cur.parent;
  }
  const p = cur.parent;
  if (!p) return false;
  if (
    p.kind === SyntaxKind.VariableDeclaration &&
    (p as ts.VariableDeclaration).initializer === cur &&
    (p as ts.VariableDeclaration).name.kind === SyntaxKind.ObjectBindingPattern
  ) {
    return true;
  }
  if (
    p.kind === SyntaxKind.BinaryExpression &&
    (p as ts.BinaryExpression).operatorToken.kind === SyntaxKind.EqualsToken &&
    (p as ts.BinaryExpression).right === cur &&
    (p as ts.BinaryExpression).left.kind === SyntaxKind.ObjectLiteralExpression &&
    isStandaloneExprStmt(p)
  ) {
    return true;
  }
  return false;
}

function forEachBoundIdentifier(
  name: ts.BindingName | undefined,
  cb: (id: ts.Identifier) => void,
): void {
  if (!name) return;
  if (name.kind === SyntaxKind.Identifier) {
    cb(name as ts.Identifier);
    return;
  }
  if (
    name.kind === SyntaxKind.ObjectBindingPattern ||
    name.kind === SyntaxKind.ArrayBindingPattern
  ) {
    const pat = name as ts.ObjectBindingPattern | ts.ArrayBindingPattern;
    for (const el of pat.elements) {
      if (el.kind === SyntaxKind.BindingElement) {
        forEachBoundIdentifier((el as ts.BindingElement).name, cb);
      }
    }
  }
}

function getQuarantineTargetNode(node: Node): Node | undefined {
  let cur = node;
  while (
    cur.parent?.kind === SyntaxKind.ParenthesizedExpression ||
    cur.parent?.kind === SyntaxKind.AwaitExpression
  ) {
    cur = cur.parent;
  }
  const p = cur.parent;
  if (!p) return undefined;
  if (
    p.kind === SyntaxKind.VariableDeclaration &&
    (p as ts.VariableDeclaration).initializer === cur &&
    (p as ts.VariableDeclaration).type !== undefined
  ) {
    return p;
  }
  if (
    p.kind === SyntaxKind.BinaryExpression &&
    (p as ts.BinaryExpression).operatorToken.kind === SyntaxKind.EqualsToken &&
    (p as ts.BinaryExpression).right === cur &&
    isStandaloneExprStmt(p)
  ) {
    return (p as ts.BinaryExpression).left;
  }
  return undefined;
}

function isDeclarationOrMemberName(id: ts.Identifier): boolean {
  const p = id.parent;
  if (!p) return false;
  switch (p.kind) {
    case SyntaxKind.PropertyAccessExpression:
      return (p as ts.PropertyAccessExpression).name === id;
    case SyntaxKind.PropertyAssignment:
      return (p as ts.PropertyAssignment).name === id;
    case SyntaxKind.ShorthandPropertyAssignment:
      return (p as ts.ShorthandPropertyAssignment).name === id;
    case SyntaxKind.PropertyDeclaration:
    case SyntaxKind.MethodDeclaration:
    case SyntaxKind.GetAccessor:
    case SyntaxKind.SetAccessor:
      return (p as { readonly name?: Node }).name === id;
    case SyntaxKind.VariableDeclaration:
    case SyntaxKind.Parameter:
    case SyntaxKind.FunctionDeclaration:
    case SyntaxKind.FunctionExpression:
    case SyntaxKind.ClassDeclaration:
    case SyntaxKind.ClassExpression:
    case SyntaxKind.EnumDeclaration:
    case SyntaxKind.EnumMember:
    case SyntaxKind.ModuleDeclaration:
      return (p as { readonly name?: Node }).name === id;
    case SyntaxKind.BindingElement: {
      const be = p as ts.BindingElement;
      return be.name === id || be.propertyName === id;
    }
    case SyntaxKind.ImportClause:
    case SyntaxKind.ImportSpecifier:
    case SyntaxKind.NamespaceImport:
    case SyntaxKind.ExportSpecifier:
      return true;
    case SyntaxKind.LabeledStatement:
      return (p as ts.LabeledStatement).label === id;
    case SyntaxKind.BreakStatement:
    case SyntaxKind.ContinueStatement:
      return (p as ts.BreakStatement | ts.ContinueStatement).label === id;
    default:
      return false;
  }
}

function spanOverlapsAny(
  start: number,
  end: number,
  spans: readonly { start: number; end: number }[],
): boolean {
  return spans.some((s) => start === s.start || (start >= s.start && start < s.end) || (s.start >= start && s.start < end));
}

function hasContainedSpan(
  start: number,
  end: number,
  spans: readonly { start: number; end: number }[],
): boolean {
  return spans.some((s) => s.start >= start && s.end <= end);
}

export function checkLoadedSourceFile(host: TsProjectHost, absFile: string): OverlayResult {
  const sf = host.getSourceFile(absFile);
  if (!sf) {
    throw new Error(`overlay: source file not found in project: ${absFile}`);
  }

  const syntaxDiags = host.getSyntacticDiagnostics(absFile);
  const { diags: semanticDiags, elapsedMs: semanticMs } = host.getSemanticDiagnostics(absFile);

  const out: Diagnostic[] = [];
  const e1004Spans: { start: number; end: number }[] = [];

  const emit = (
    code: string,
    start: number,
    end: number,
    message: string,
    data?: Record<string, unknown>,
    fixes?: Fix[],
  ): void => {
    const range = rangeOfOffsets(sf, start, end);
    if (code === "E1004") {
      e1004Spans.push({ start, end });
    }
    out.push({
      code,
      severity: "error",
      message,
      file: absFile,
      range,
      ...(data ? { data } : {}),
      ...(fixes && fixes.length > 0 ? { fixes } : {}),
    });
  };

  const emitNode = (
    code: string,
    node: Node,
    message: string,
    data?: Record<string, unknown>,
    fixes?: Fix[],
  ): void => {
    emit(code, node.getStart(sf), node.getEnd(), message, data, fixes);
  };

  for (const d of syntaxDiags) {
    emit(`TS${d.code}`, d.pos, Math.max(d.pos, d.end), d.text);
  }

  // Scan leading file-level directives ("use owned" / "use rt").
  const acceptedDirectiveStmts = new Set<Node>();
  let fileLayer: Layer = "managed";
  let seenFileLayerDirective = false;
  for (const stmt of sf.statements) {
    if (
      stmt.kind !== SyntaxKind.ExpressionStatement ||
      (stmt as ts.ExpressionStatement).expression.kind !== SyntaxKind.StringLiteral
    ) {
      break;
    }
    const dir = directiveKind(stmt);
    if (dir !== undefined) {
      if (!seenFileLayerDirective) {
        seenFileLayerDirective = true;
        fileLayer = dir;
        acceptedDirectiveStmts.add(stmt);
      }
    }
  }

  // Pre-scan top-level named FunctionDeclarations so overload declarations inherit "use rt".
  const rtOverloadFnNames = new Set<string>();
  for (const stmt of sf.statements) {
    if (stmt.kind !== SyntaxKind.FunctionDeclaration) continue;
    const fn = stmt as ts.FunctionDeclaration;
    if (!fn.name || !fn.body) continue;
    for (const bodyStmt of fn.body.statements) {
      if (
        bodyStmt.kind !== SyntaxKind.ExpressionStatement ||
        (bodyStmt as ts.ExpressionStatement).expression.kind !== SyntaxKind.StringLiteral
      ) {
        break;
      }
      const dir = directiveKind(bodyStmt);
      if (dir !== undefined) {
        if (dir === "rt") {
          rtOverloadFnNames.add(fn.name.text);
        }
        break;
      }
    }
  }

  // Pre-scan imported binding/namespace names so @triad/core symbol lookups skip unrelated local identifiers.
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

  const coreKindCache = new Map<Node, TriadCorePrimitive | null>();
  const resolveCorePrimitiveNode = (node: Node): TriadCorePrimitive | undefined => {
    const cached = coreKindCache.get(node);
    if (cached !== undefined) return cached ?? undefined;
    let mayMatch = false;
    if (node.kind === SyntaxKind.Identifier) {
      const name = (node as ts.Identifier).text;
      mayMatch = CORE_PRIMITIVE_NAMES.has(name) || importedBindingNames.has(name);
    } else if (node.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = node as ts.PropertyAccessExpression;
      const base = unwrapParens(pa.expression);
      mayMatch =
        CORE_PRIMITIVE_NAMES.has(pa.name.text) ||
        (base.kind === SyntaxKind.Identifier &&
          (importedNamespaceNames.has((base as ts.Identifier).text) ||
            importedBindingNames.has((base as ts.Identifier).text)));
    }
    const kind = mayMatch ? host.getTriadCoreSymbolKind(node) : undefined;
    coreKindCache.set(node, kind ?? null);
    return kind;
  };

  const resolveCoreCallKind = (call: ts.CallExpression): TriadCorePrimitive | undefined => {
    const inner = unwrapParens(call.expression);
    if (inner.kind === SyntaxKind.Identifier || inner.kind === SyntaxKind.PropertyAccessExpression) {
      return resolveCorePrimitiveNode(inner);
    }
    return undefined;
  };

  const allowedContractCalls = new Set<Node>();
  const allowedTestCalls = new Set<Node>();
  const handledCoreCallees = new Set<Node>();
  const reportedCoreCalls = new Set<Node>();
  const ensuresTypeChecks: {
    fn: ts.FunctionLikeDeclaration;
    predExpr: Node;
    isAsync: boolean;
    explicitTypeArg?: ts.TypeNode;
  }[] = [];

  const extractDirectCoreStmtCall = (
    stmt: ts.Statement,
  ): { call: ts.CallExpression; kind: TriadCorePrimitive } | undefined => {
    if (stmt.kind !== SyntaxKind.ExpressionStatement) return undefined;
    const expr = (stmt as ts.ExpressionStatement).expression;
    if (expr.kind !== SyntaxKind.CallExpression) return undefined;
    const call = expr as ts.CallExpression;
    if (call.questionDotToken) return undefined;
    const callee = call.expression;
    if (callee.kind === SyntaxKind.PropertyAccessExpression && (callee as ts.PropertyAccessExpression).questionDotToken) {
      return undefined;
    }
    if (callee.kind !== SyntaxKind.Identifier && callee.kind !== SyntaxKind.PropertyAccessExpression) {
      return undefined;
    }
    const kind = resolveCorePrimitiveNode(callee);
    return kind ? { call, kind } : undefined;
  };

  // Top-level test(...) declarations (E6003).
  for (const stmt of sf.statements) {
    const hit = extractDirectCoreStmtCall(stmt);
    if (hit?.kind !== "test") continue;
    handledCoreCallees.add(hit.call.expression);
    const hasSpread = hit.call.arguments.some((a) => a.kind === SyntaxKind.SpreadElement);
    if (hit.call.arguments.length === 2 && !hasSpread) {
      allowedTestCalls.add(hit.call);
    } else {
      reportedCoreCalls.add(hit.call);
      emitNode("E6003", hit.call, "'test(...)' requires exactly 2 arguments (name, fn)", {
        kind: "arity",
      });
    }
  }

  const markFunctionPrologueContracts = (fn: ts.FunctionLikeDeclaration): void => {
    if (!fn.body || fn.body.kind !== SyntaxKind.Block) return;
    const isGenerator = "asteriskToken" in fn && fn.asteriskToken !== undefined;
    const allowsEnsures =
      !isGenerator && fn.kind !== SyntaxKind.Constructor && fn.kind !== SyntaxKind.SetAccessor;
    const isAsync = !!fn.modifiers?.some((m) => m.kind === SyntaxKind.AsyncKeyword);
    const stmts = (fn.body as ts.Block).statements;
    let i = 0;
    while (
      i < stmts.length &&
      stmts[i]!.kind === SyntaxKind.ExpressionStatement &&
      (stmts[i] as ts.ExpressionStatement).expression.kind === SyntaxKind.StringLiteral
    ) {
      i++;
    }
    let seenEnsures = false;
    for (; i < stmts.length; i++) {
      const hit = extractDirectCoreStmtCall(stmts[i]!);
      if (!hit) break;
      if (hit.kind === "requires" && !seenEnsures) {
        handledCoreCallees.add(hit.call.expression);
        const hasSpread = hit.call.arguments.some((a) => a.kind === SyntaxKind.SpreadElement);
        if (hit.call.arguments.length === 1 && !hasSpread) {
          allowedContractCalls.add(hit.call);
        } else {
          reportedCoreCalls.add(hit.call);
          emitNode("E6001", hit.call, "'requires' takes exactly 1 boolean condition argument", {
            contract: "requires",
            kind: "arity",
          });
        }
      } else if (hit.kind === "ensures" && allowsEnsures) {
        seenEnsures = true;
        handledCoreCallees.add(hit.call.expression);
        const hasSpread = hit.call.arguments.some((a) => a.kind === SyntaxKind.SpreadElement);
        if (hit.call.arguments.length === 1 && !hasSpread) {
          allowedContractCalls.add(hit.call);
          const explicitTypeArg = hit.call.typeArguments?.[0];
          ensuresTypeChecks.push({
            fn,
            predExpr: hit.call.arguments[0]!,
            isAsync,
            ...(explicitTypeArg ? { explicitTypeArg } : {}),
          });
        } else {
          reportedCoreCalls.add(hit.call);
          emitNode("E6001", hit.call, "'ensures' takes exactly 1 predicate argument", {
            contract: "ensures",
            kind: "arity",
          });
        }
      } else {
        break;
      }
    }
  };

  const markLoopPrologueInvariants = (loopBody: ts.Statement): void => {
    if (loopBody.kind !== SyntaxKind.Block) return;
    for (const stmt of (loopBody as ts.Block).statements) {
      const hit = extractDirectCoreStmtCall(stmt);
      if (hit?.kind !== "invariant") break;
      handledCoreCallees.add(hit.call.expression);
      const hasSpread = hit.call.arguments.some((a) => a.kind === SyntaxKind.SpreadElement);
      if (hit.call.arguments.length === 1 && !hasSpread) {
        allowedContractCalls.add(hit.call);
      } else {
        reportedCoreCalls.add(hit.call);
        emitNode("E6001", hit.call, "'invariant' takes exactly 1 boolean condition argument", {
          contract: "invariant",
          kind: "arity",
        });
      }
    }
  };

  // Top-level mutable / resource bindings (E5002): forbids let, var, using, await using.
  for (const stmt of sf.statements) {
    if (stmt.kind === SyntaxKind.VariableStatement) {
      const declList = (stmt as ts.VariableStatement).declarationList;
      const flags = declList.flags;
      const isConstOnly = (flags & NodeFlags.Const) !== 0 && (flags & NodeFlags.Using) === 0;
      if (!isConstOnly) {
        emitNode(
          "E5002",
          declList,
          "Mutable or resource top-level binding is forbidden; use const or pass state explicitly",
        );
      }
    }
  }

  const typeNodes: Node[] = [];
  const typeIndex = new Map<Node, number>();
  const queueType = (n: Node): void => {
    if (!typeIndex.has(n)) {
      typeIndex.set(n, typeNodes.length);
      typeNodes.push(n);
    }
  };

  const boolChecks: Node[] = [];
  const promiseChecks: Node[] = [];
  const eqChecks: { bin: ts.BinaryExpression; op: "==" | "!=" }[] = [];

  const rtParamChecks: {
    node: ts.ParameterDeclaration;
    fnName: string;
    rtRootId: number;
    ownerFnName?: ts.Identifier;
  }[] = [];
  const rtSigChecks: {
    fn: ts.FunctionLikeDeclaration;
    reportNode: Node;
    explicitReturn: boolean;
    fnName: string;
    rtRootId: number;
    ownerFnName?: ts.Identifier;
  }[] = [];
  const rtDeclChecks: {
    node: ts.VariableDeclaration | ts.PropertyDeclaration | ts.ClassDeclaration | ts.ClassExpression;
    fnName: string;
    rtRootId: number;
  }[] = [];
  const rtExprChecks: {
    node: Node;
    fnName: string;
    rtRootId: number;
    isShorthand?: boolean;
    skipIfNamespace?: boolean;
  }[] = [];

  const globalIdChecks: {
    id: ts.Identifier;
    targetNode: Node;
    shorthandNode?: Node;
  }[] = [];

  const memberPropChecks: {
    baseExpr: Node;
    memberName: string;
    targetNode: Node;
    ambientBaseId?: ts.Identifier;
  }[] = [];

  const memberElemChecks: {
    baseExpr: Node;
    argExpr: Node;
    targetNode: Node;
    ambientBaseId?: ts.Identifier;
  }[] = [];

  const memberDestructChecks: {
    containerNode: Node;
    staticMember?: string;
    computedExpr?: Node;
    targetNode: Node;
    ambientBaseId?: ts.Identifier;
  }[] = [];

  const destructAssignChecks: {
    lhs: Node;
    rhs: Node;
    ambientBaseId?: ts.Identifier;
  }[] = [];

  const externalAnyChecks: {
    node: Node;
    kind:
      | "param"
      | "call"
      | "prop"
      | "elem"
      | "await"
      | "id"
      | "shorthand"
      | "binding"
      | "for-of";
    parentExpr?: Node;
    quarantineTarget?: Node;
  }[] = [];

  const contractCapChecks: {
    node: Node;
    contractRootId: number;
    isShorthand?: boolean;
    skipIfNamespace?: boolean;
  }[] = [];
  const contractMutChecks: {
    recvExpr: Node;
    methodName: string;
    targetNode: Node;
  }[] = [];
  const contractElemMutChecks: {
    recvExpr: Node;
    argExpr: Node;
    targetNode: Node;
  }[] = [];
  const contractPromiseCallChecks: Node[] = [];
  const coreMemberDestructChecks: {
    containerNode: Node;
    staticMember?: string;
    computedExpr?: Node;
    targetNode: Node;
  }[] = [];
  const coreNamespaceElemChecks: {
    baseExpr: Node;
    argExpr: Node;
    targetNode: Node;
  }[] = [];
  const deferredCorePropChecks: ts.PropertyAccessExpression[] = [];
  const varianceExprTargetChecks: { expr: Node; targetTypeNode: ts.TypeNode }[] = [];
  const varianceNodeTargetChecks: { expr: Node; targetNode: Node }[] = [];
  const varianceLhsAssignChecks: { lhs: Node; rhs: Node }[] = [];
  const varianceDestructAssignChecks: { lhs: Node; rhs: Node }[] = [];
  const varianceForOfChecks: { lhs: Node; expr: Node; isAwait: boolean }[] = [];
  const varianceClassHeritageChecks: (ts.ClassDeclaration | ts.ClassExpression)[] = [];
  const varianceCallChecks: (ts.CallExpression | ts.NewExpression)[] = [];
  const varianceTaggedTemplateChecks: ts.TaggedTemplateExpression[] = [];
  const varianceReturnChecks: { expr: Node; fn: ts.FunctionLikeDeclaration; isAsync: boolean }[] = [];
  const varianceYieldChecks: {
    expr: Node;
    isStar: boolean;
    isAsync: boolean;
    fn: ts.FunctionLikeDeclaration;
  }[] = [];
  let contractRootCounter = 0;

  const queueDestructAssignTypes = (lhsNode: Node): void => {
    const inner = unwrapParens(lhsNode);
    if (
      inner.kind === SyntaxKind.BinaryExpression &&
      (inner as ts.BinaryExpression).operatorToken.kind === SyntaxKind.EqualsToken
    ) {
      const b = inner as ts.BinaryExpression;
      queueType(b.right);
      queueDestructAssignTypes(b.left);
      return;
    }
    if (inner.kind === SyntaxKind.ObjectLiteralExpression) {
      for (const prop of (inner as ts.ObjectLiteralExpression).properties) {
        if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
          queueType(prop);
        } else if (prop.kind === SyntaxKind.PropertyAssignment) {
          const pa = prop as ts.PropertyAssignment;
          if (pa.name.kind === SyntaxKind.ComputedPropertyName) {
            queueType((pa.name as ts.ComputedPropertyName).expression);
          }
          queueDestructAssignTypes(pa.initializer);
        } else if (prop.kind === SyntaxKind.SpreadAssignment) {
          queueDestructAssignTypes((prop as ts.SpreadAssignment).expression);
        }
      }
      return;
    }
    if (inner.kind === SyntaxKind.ArrayLiteralExpression) {
      for (const el of (inner as ts.ArrayLiteralExpression).elements) {
        if (el.kind === SyntaxKind.OmittedExpression) continue;
        if (el.kind === SyntaxKind.SpreadElement) {
          queueDestructAssignTypes((el as ts.SpreadElement).expression);
        } else {
          queueDestructAssignTypes(el);
        }
      }
      return;
    }
    queueType(inner);
  };

  let rtRootCounter = 0;

  const queueRtFunctionChecks = (
    fn: ts.FunctionLikeDeclaration,
    fnName: string,
    rtRootId: number,
    ownerFnName?: ts.Identifier,
  ): void => {
    for (const p of fn.parameters) {
      queueType(p);
      rtParamChecks.push({ node: p, fnName, rtRootId, ...(ownerFnName ? { ownerFnName } : {}) });
    }
    if (fn.kind !== SyntaxKind.Constructor && fn.kind !== SyntaxKind.SetAccessor) {
      const nameNode = "name" in fn && fn.name ? (fn.name as Node) : undefined;
      rtSigChecks.push({
        fn,
        reportNode: fn.type ?? nameNode ?? fn,
        explicitReturn: fn.type !== undefined,
        fnName,
        rtRootId,
        ...(ownerFnName ? { ownerFnName } : {}),
      });
    }
  };

  const queueExternalAny = (
    node: Node,
    kind: (typeof externalAnyChecks)[number]["kind"],
    parentExpr?: Node,
  ): void => {
    queueType(node);
    if (parentExpr) queueType(parentExpr);
    const quarantineTarget =
      kind === "call" || kind === "prop" || kind === "elem" || kind === "await" || kind === "id"
        ? getQuarantineTargetNode(node)
        : undefined;
    if (quarantineTarget) queueType(quarantineTarget);
    externalAnyChecks.push({
      node,
      kind,
      ...(parentExpr ? { parentExpr } : {}),
      ...(quarantineTarget ? { quarantineTarget } : {}),
    });
  };

  const ambientMemberIdOf = (expr: Node): ts.Identifier | undefined => {
    const inner = unwrapParens(expr);
    if (inner.kind === SyntaxKind.Identifier && BANNED_AMBIENT_MEMBERS.has((inner as ts.Identifier).text)) {
      return inner as ts.Identifier;
    }
    return undefined;
  };

  const isAsyncFn = (fn: ts.FunctionLikeDeclaration): boolean =>
    !!fn.modifiers?.some((m) => m.kind === SyntaxKind.AsyncKeyword);

  const visit = (
    node: Node,
    currentLayer: Layer,
    inType: boolean,
    rtRootId: number | undefined,
    rtFnName: string | undefined,
    contractRootId: number | undefined,
    enclosingFn: ts.FunctionLikeDeclaration | undefined,
  ): void => {
    let nextLayer = currentLayer;
    let nextInType = inType || TYPE_ONLY_NODE_KINDS.has(node.kind);
    let nextRtRootId = rtRootId;
    let nextRtFnName = rtFnName;
    const nextContractRootId = contractRootId;
    let nextEnclosingFn = enclosingFn;

    if (node.kind === SyntaxKind.HeritageClause) {
      const hc = node as ts.HeritageClause;
      if (hc.token === SyntaxKind.ImplementsKeyword) {
        nextInType = true;
      }
    }

    if (node.kind === SyntaxKind.FunctionDeclaration) {
      const fn = node as ts.FunctionDeclaration;
      nextEnclosingFn = fn;
      if (!nextInType) {
        if (nextContractRootId === undefined) markFunctionPrologueContracts(fn);
        if (nextContractRootId !== undefined && isAsyncFn(fn)) {
          emitNode("E6002", fn, "Contract expression cannot contain async functions", {
            kind: "async",
          });
        }
      }
      const isTopLevelNamed = node.parent === sf && fn.name !== undefined;
      let fnDirective: Layer | undefined;
      if (isTopLevelNamed && fn.body) {
        let seenFnDirective = false;
        for (const stmt of fn.body.statements) {
          if (
            stmt.kind !== SyntaxKind.ExpressionStatement ||
            (stmt as ts.ExpressionStatement).expression.kind !== SyntaxKind.StringLiteral
          ) {
            break;
          }
          const dir = directiveKind(stmt);
          if (dir !== undefined) {
            if (!seenFnDirective) {
              seenFnDirective = true;
              if (!(currentLayer === "rt" && dir === "strict")) {
                fnDirective = dir;
                acceptedDirectiveStmts.add(stmt);
              }
            }
          }
        }
      } else if (isTopLevelNamed && !fn.body && fn.name && rtOverloadFnNames.has(fn.name.text)) {
        fnDirective = "rt";
      }
      nextLayer = fnDirective ?? currentLayer;
      if (!nextInType) {
        for (const p of fn.parameters) {
          if (!p.type) queueExternalAny(p, "param");
          if (p.initializer) {
            if (p.type) {
              varianceExprTargetChecks.push({ expr: p.initializer, targetTypeNode: p.type });
            } else {
              queueType(p);
              varianceNodeTargetChecks.push({ expr: p.initializer, targetNode: p });
            }
          }
          if (nextContractRootId !== undefined) {
            queueType(p);
            contractCapChecks.push({ node: p, contractRootId: nextContractRootId });
          }
        }
      }
      if (nextLayer === "rt") {
        nextRtFnName = fn.name?.text ?? rtFnName ?? "<anon>";
        if (nextRtRootId === undefined) {
          nextRtRootId = ++rtRootCounter;
        }
        const nestedOwner = currentLayer === "rt" && fn.name ? fn.name : undefined;
        queueRtFunctionChecks(fn, nextRtFnName, nextRtRootId, nestedOwner);
      }
    } else if (
      node.kind === SyntaxKind.FunctionExpression ||
      node.kind === SyntaxKind.ArrowFunction ||
      node.kind === SyntaxKind.MethodDeclaration ||
      node.kind === SyntaxKind.Constructor ||
      node.kind === SyntaxKind.GetAccessor ||
      node.kind === SyntaxKind.SetAccessor
    ) {
      const fn = node as ts.FunctionLikeDeclaration;
      nextEnclosingFn = fn;
      if (!nextInType) {
        if (nextContractRootId === undefined) markFunctionPrologueContracts(fn);
        if (nextContractRootId !== undefined && isAsyncFn(fn)) {
          emitNode("E6002", fn, "Contract expression cannot contain async functions", {
            kind: "async",
          });
        }
        if (
          node.kind === SyntaxKind.ArrowFunction &&
          (fn as ts.ArrowFunction).body.kind !== SyntaxKind.Block
        ) {
          varianceReturnChecks.push({
            expr: (fn as ts.ArrowFunction).body,
            fn,
            isAsync: isAsyncFn(fn),
          });
        }
        for (const p of fn.parameters) {
          if (!p.type) queueExternalAny(p, "param");
          if (p.initializer) {
            if (p.type) {
              varianceExprTargetChecks.push({ expr: p.initializer, targetTypeNode: p.type });
            } else {
              queueType(p);
              varianceNodeTargetChecks.push({ expr: p.initializer, targetNode: p });
            }
          }
          if (nextContractRootId !== undefined) {
            queueType(p);
            contractCapChecks.push({ node: p, contractRootId: nextContractRootId });
          }
        }
      }
      if (nextLayer === "rt") {
        nextRtFnName =
          ("name" in fn && fn.name && fn.name.kind === SyntaxKind.Identifier
            ? (fn.name as ts.Identifier).text
            : undefined) ??
          rtFnName ??
          "<anon>";
        if (nextRtRootId === undefined) {
          nextRtRootId = ++rtRootCounter;
        }
        queueRtFunctionChecks(fn, nextRtFnName, nextRtRootId);
      }
    } else if (
      node.kind === SyntaxKind.ClassDeclaration ||
      node.kind === SyntaxKind.ClassExpression
    ) {
      const cls = node as ts.ClassDeclaration | ts.ClassExpression;
      if (!nextInType && cls.heritageClauses && cls.heritageClauses.length > 0) {
        varianceClassHeritageChecks.push(cls);
      }
      if (nextLayer === "rt" && nextRtRootId !== undefined && nextRtFnName) {
        queueType(node);
        rtDeclChecks.push({
          node: cls,
          fnName: nextRtFnName,
          rtRootId: nextRtRootId,
        });
      }
    } else if (node.kind === SyntaxKind.ClassStaticBlockDeclaration) {
      nextEnclosingFn = undefined;
      if (nextLayer === "rt") {
        nextRtFnName = rtFnName ?? "<static>";
        if (nextRtRootId === undefined) {
          nextRtRootId = ++rtRootCounter;
        }
      }
    } else if (node.kind === SyntaxKind.PropertyDeclaration) {
      const pd = node as ts.PropertyDeclaration;
      if (pd.postfixToken?.kind === SyntaxKind.ExclamationToken) {
        emitNode(
          "E1006",
          pd.postfixToken,
          "Definite assignment assertion '!' is forbidden; initialize explicitly",
          { kind: "definite-assignment" },
        );
      }
      if (!nextInType && pd.type && pd.initializer) {
        varianceExprTargetChecks.push({ expr: pd.initializer, targetTypeNode: pd.type });
      }
      if (nextLayer === "rt" && nextRtRootId !== undefined && nextRtFnName) {
        queueType(pd);
        rtDeclChecks.push({ node: pd, fnName: nextRtFnName, rtRootId: nextRtRootId });
      }
    } else if (node.kind === SyntaxKind.VariableDeclarationList) {
      const vdl = node as ts.VariableDeclarationList;
      if (nextContractRootId !== undefined && (vdl.flags & NodeFlags.Using) !== 0) {
        emitNode("E6002", vdl, "Contract expression cannot use 'using' / 'await using'", {
          kind: "resource",
        });
      }
      if ((vdl.flags & (NodeFlags.Let | NodeFlags.Const | NodeFlags.Using)) === 0) {
        const kwStart = vdl.getStart(sf);
        const isTopLevelVar =
          vdl.parent?.kind === SyntaxKind.VariableStatement && vdl.parent.parent === sf;
        emitNode(
          "E1001",
          vdl,
          "'var' is forbidden; use 'const' or 'let'",
          { kind: "var" },
          isTopLevelVar
            ? undefined
            : [
                {
                  title: "Replace 'var' with 'let'",
                  edits: [{ range: rangeOfOffsets(sf, kwStart, kwStart + 3), newText: "let" }],
                },
              ],
        );
      }
    } else if (node.kind === SyntaxKind.VariableDeclaration) {
      const vd = node as ts.VariableDeclaration;
      if (vd.exclamationToken) {
        emitNode(
          "E1006",
          vd.exclamationToken,
          "Definite assignment assertion '!' is forbidden; initialize explicitly",
          { kind: "definite-assignment" },
        );
      }
      if (!nextInType && vd.type && vd.initializer) {
        varianceExprTargetChecks.push({ expr: vd.initializer, targetTypeNode: vd.type });
      }
      if (!nextInType && !vd.type && vd.parent?.parent?.kind === SyntaxKind.ForOfStatement) {
        const forOf = vd.parent.parent as ts.ForOfStatement;
        queueExternalAny(vd, "for-of", forOf.expression);
      }
      if (nextLayer === "rt" && nextRtRootId !== undefined && nextRtFnName) {
        queueType(vd);
        rtDeclChecks.push({ node: vd, fnName: nextRtFnName, rtRootId: nextRtRootId });
      }
    } else if (!nextInType && node.kind === SyntaxKind.BindingElement) {
      const be = node as ts.BindingElement;
      if (be.initializer) {
        queueType(be);
        varianceNodeTargetChecks.push({ expr: be.initializer, targetNode: be });
      }
      const pat = be.parent;
      if (pat?.kind === SyntaxKind.ObjectBindingPattern) {
        const initExpr =
          pat.parent?.kind === SyntaxKind.VariableDeclaration
            ? (pat.parent as ts.VariableDeclaration).initializer
            : undefined;
        const ambientBaseId = initExpr ? ambientMemberIdOf(initExpr) : undefined;
        if (!be.propertyName) {
          if (be.name?.kind === SyntaxKind.Identifier) {
            queueType(pat);
            coreMemberDestructChecks.push({
              containerNode: pat,
              staticMember: be.name.text,
              targetNode: be,
            });
            if (BANNED_MEMBER_NAMES.has(be.name.text)) {
              memberDestructChecks.push({
                containerNode: pat,
                staticMember: be.name.text,
                targetNode: be,
                ...(ambientBaseId ? { ambientBaseId } : {}),
              });
            }
          }
        } else if (
          be.propertyName.kind === SyntaxKind.Identifier ||
          be.propertyName.kind === SyntaxKind.StringLiteral ||
          be.propertyName.kind === SyntaxKind.NoSubstitutionTemplateLiteral
        ) {
          const nameText = (
            be.propertyName as ts.Identifier | ts.StringLiteral | ts.NoSubstitutionTemplateLiteral
          ).text;
          queueType(pat);
          coreMemberDestructChecks.push({
            containerNode: pat,
            staticMember: nameText,
            targetNode: be,
          });
          if (BANNED_MEMBER_NAMES.has(nameText)) {
            memberDestructChecks.push({
              containerNode: pat,
              staticMember: nameText,
              targetNode: be,
              ...(ambientBaseId ? { ambientBaseId } : {}),
            });
          }
        } else if (be.propertyName.kind === SyntaxKind.ComputedPropertyName) {
          const expr = (be.propertyName as ts.ComputedPropertyName).expression;
          queueType(pat);
          queueType(expr);
          coreMemberDestructChecks.push({
            containerNode: pat,
            computedExpr: expr,
            targetNode: be,
          });
          memberDestructChecks.push({
            containerNode: pat,
            computedExpr: expr,
            targetNode: be,
            ...(ambientBaseId ? { ambientBaseId } : {}),
          });
        }
      }
      if (
        pat &&
        (pat.kind === SyntaxKind.ObjectBindingPattern ||
          pat.kind === SyntaxKind.ArrayBindingPattern)
      ) {
        queueExternalAny(be, "binding", pat);
      }
    } else if (node.kind === SyntaxKind.AnyKeyword) {
      emitNode("E1004", node, "'any' is forbidden; use 'unknown' and narrow explicitly", {
        kind: "explicit",
      });
    } else if (node.kind === SyntaxKind.AsExpression) {
      const asExpr = node as ts.AsExpression;
      if (!isAsConst(asExpr)) {
        emitNode(
          "E1005",
          node,
          "'as' type assertions are forbidden; use type narrowing or validated casts",
          { kind: "as" },
        );
      }
      visit(
        asExpr.expression,
        nextLayer,
        nextInType,
        nextRtRootId,
        nextRtFnName,
        nextContractRootId,
        nextEnclosingFn,
      );
      visit(
        asExpr.type,
        nextLayer,
        true,
        nextRtRootId,
        nextRtFnName,
        nextContractRootId,
        nextEnclosingFn,
      );
      return;
    } else if (node.kind === SyntaxKind.TypeAssertionExpression) {
      const ta = node as ts.TypeAssertion;
      emitNode(
        "E1005",
        node,
        "Angle-bracket '<T>' type assertions are forbidden; use type narrowing or validated casts",
        { kind: "angle-bracket" },
      );
      visit(ta.type, nextLayer, true, nextRtRootId, nextRtFnName, nextContractRootId, nextEnclosingFn);
      visit(
        ta.expression,
        nextLayer,
        nextInType,
        nextRtRootId,
        nextRtFnName,
        nextContractRootId,
        nextEnclosingFn,
      );
      return;
    } else if (node.kind === SyntaxKind.SatisfiesExpression) {
      const sat = node as ts.SatisfiesExpression;
      if (!nextInType) {
        varianceExprTargetChecks.push({ expr: sat.expression, targetTypeNode: sat.type });
      }
      visit(
        sat.expression,
        nextLayer,
        nextInType,
        nextRtRootId,
        nextRtFnName,
        nextContractRootId,
        nextEnclosingFn,
      );
      visit(sat.type, nextLayer, true, nextRtRootId, nextRtFnName, nextContractRootId, nextEnclosingFn);
      return;
    } else if (node.kind === SyntaxKind.ReturnStatement) {
      const ret = node as ts.ReturnStatement;
      if (!nextInType && ret.expression && nextEnclosingFn) {
        varianceReturnChecks.push({
          expr: ret.expression,
          fn: nextEnclosingFn,
          isAsync: isAsyncFn(nextEnclosingFn),
        });
      }
    } else if (node.kind === SyntaxKind.YieldExpression) {
      const ye = node as ts.YieldExpression;
      if (!nextInType && ye.expression && nextEnclosingFn) {
        varianceYieldChecks.push({
          expr: ye.expression,
          isStar: ye.asteriskToken !== undefined,
          isAsync: isAsyncFn(nextEnclosingFn),
          fn: nextEnclosingFn,
        });
      }
    } else if (node.kind === SyntaxKind.NonNullExpression) {
      emitNode("E1006", node, "Non-null assertion '!' is forbidden; check explicitly");
    } else if (node.kind === SyntaxKind.ThrowStatement || node.kind === SyntaxKind.TryStatement) {
      emitNode("E1007", node, "'throw'/'try'/'catch' is forbidden; return Result<T, E> instead");
    } else if (node.kind === SyntaxKind.ExpressionStatement) {
      const es = node as ts.ExpressionStatement;
      if (es.expression.kind === SyntaxKind.StringLiteral) {
        const dir = directiveKind(es);
        if (dir !== undefined && !acceptedDirectiveStmts.has(es)) {
          emitNode(
            "E1009",
            es,
            `Misplaced or conflicting '${(es.expression as ts.StringLiteral).text}' directive; place once at file top or at the start of a named top-level function`,
          );
        }
      } else if (!nextInType) {
        const target = unwrapTrailingExpr(es.expression);
        if (!isAssignmentExpr(target)) {
          queueType(target);
          promiseChecks.push(target);
        }
      }
    } else if (node.kind === SyntaxKind.BinaryExpression) {
      const bin = node as ts.BinaryExpression;
      const op = bin.operatorToken.kind;
      if (!nextInType && nextContractRootId !== undefined && ALL_ASSIGNMENT_OPS.has(op)) {
        emitNode("E6002", bin, "Contract expression cannot contain assignments", {
          kind: "mutation",
        });
      }
      if (op === SyntaxKind.EqualsEqualsToken || op === SyntaxKind.ExclamationEqualsToken) {
        queueType(bin.left);
        queueType(bin.right);
        eqChecks.push({ bin, op: op === SyntaxKind.EqualsEqualsToken ? "==" : "!=" });
      } else if (
        op === SyntaxKind.AmpersandAmpersandToken ||
        op === SyntaxKind.BarBarToken ||
        op === SyntaxKind.AmpersandAmpersandEqualsToken ||
        op === SyntaxKind.BarBarEqualsToken
      ) {
        queueType(bin.left);
        queueType(bin.right);
        boolChecks.push(bin.left, bin.right);
      } else if (!nextInType && op === SyntaxKind.CommaToken) {
        const discarded = unwrapTrailingExpr(bin.left);
        if (!isAssignmentExpr(discarded)) {
          queueType(discarded);
          promiseChecks.push(discarded);
        }
      } else if (
        !nextInType &&
        op === SyntaxKind.EqualsToken &&
        (bin.left.kind === SyntaxKind.ObjectLiteralExpression ||
          bin.left.kind === SyntaxKind.ArrayLiteralExpression)
      ) {
        const isNestedDefault =
          bin.parent?.kind === SyntaxKind.PropertyAssignment ||
          bin.parent?.kind === SyntaxKind.ArrayLiteralExpression;
        if (!isNestedDefault) {
          queueType(bin.right);
          queueDestructAssignTypes(bin.left);
          const ambientBaseId = ambientMemberIdOf(bin.right);
          destructAssignChecks.push({
            lhs: bin.left,
            rhs: bin.right,
            ...(ambientBaseId ? { ambientBaseId } : {}),
          });
          varianceDestructAssignChecks.push({ lhs: bin.left, rhs: bin.right });
        }
      } else if (
        !nextInType &&
        (op === SyntaxKind.EqualsToken || op === SyntaxKind.QuestionQuestionEqualsToken)
      ) {
        varianceLhsAssignChecks.push({ lhs: bin.left, rhs: bin.right });
      }
    } else if (node.kind === SyntaxKind.PrefixUnaryExpression) {
      const un = node as ts.PrefixUnaryExpression;
      if (un.operator === SyntaxKind.ExclamationToken) {
        queueType(un.operand);
        boolChecks.push(un.operand);
      } else if (
        !nextInType &&
        nextContractRootId !== undefined &&
        (un.operator === SyntaxKind.PlusPlusToken || un.operator === SyntaxKind.MinusMinusToken)
      ) {
        emitNode("E6002", un, "Contract expression cannot mutate variables with '++'/'--'", {
          kind: "mutation",
        });
      }
    } else if (node.kind === SyntaxKind.PostfixUnaryExpression) {
      const un = node as ts.PostfixUnaryExpression;
      if (
        !nextInType &&
        nextContractRootId !== undefined &&
        (un.operator === SyntaxKind.PlusPlusToken || un.operator === SyntaxKind.MinusMinusToken)
      ) {
        emitNode("E6002", un, "Contract expression cannot mutate variables with '++'/'--'", {
          kind: "mutation",
        });
      }
    } else if (!nextInType && nextContractRootId !== undefined && node.kind === SyntaxKind.DeleteExpression) {
      emitNode("E6002", node, "Contract expression cannot use 'delete'", {
        kind: "mutation",
      });
    } else if (
      node.kind === SyntaxKind.IfStatement ||
      node.kind === SyntaxKind.WhileStatement ||
      node.kind === SyntaxKind.DoStatement
    ) {
      const cond = (node as ts.IfStatement | ts.WhileStatement | ts.DoStatement).expression;
      queueType(cond);
      boolChecks.push(cond);
      if (
        !nextInType &&
        nextContractRootId === undefined &&
        (node.kind === SyntaxKind.WhileStatement || node.kind === SyntaxKind.DoStatement)
      ) {
        markLoopPrologueInvariants((node as ts.WhileStatement | ts.DoStatement).statement);
      }
    } else if (node.kind === SyntaxKind.ForStatement) {
      const f = node as ts.ForStatement;
      if (f.condition) {
        queueType(f.condition);
        boolChecks.push(f.condition);
      }
      if (!nextInType) {
        if (nextContractRootId === undefined) markLoopPrologueInvariants(f.statement);
        if (f.initializer && f.initializer.kind !== SyntaxKind.VariableDeclarationList) {
          const target = unwrapTrailingExpr(f.initializer);
          if (!isAssignmentExpr(target)) {
            queueType(target);
            promiseChecks.push(target);
          }
        }
        if (f.incrementor) {
          const target = unwrapTrailingExpr(f.incrementor);
          if (!isAssignmentExpr(target)) {
            queueType(target);
            promiseChecks.push(target);
          }
        }
      }
    } else if (
      !nextInType &&
      (node.kind === SyntaxKind.ForOfStatement || node.kind === SyntaxKind.ForInStatement)
    ) {
      const fi = node as ts.ForOfStatement | ts.ForInStatement;
      if (nextContractRootId === undefined) {
        markLoopPrologueInvariants(fi.statement);
      } else if (fi.initializer.kind !== SyntaxKind.VariableDeclarationList) {
        emitNode("E6002", fi.initializer, "Contract expression cannot assign in loop initializer", {
          kind: "mutation",
        });
      }
      if (
        node.kind === SyntaxKind.ForOfStatement &&
        fi.initializer.kind !== SyntaxKind.VariableDeclarationList
      ) {
        const forOf = fi as ts.ForOfStatement;
        varianceForOfChecks.push({
          lhs: forOf.initializer,
          expr: forOf.expression,
          isAwait: forOf.awaitModifier !== undefined,
        });
      }
    } else if (node.kind === SyntaxKind.ConditionalExpression) {
      const cond = (node as ts.ConditionalExpression).condition;
      queueType(cond);
      boolChecks.push(cond);
    } else if (!nextInType && node.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = node as ts.PropertyAccessExpression;
      if (!handledCoreCallees.has(pa)) {
        const coreKind = resolveCorePrimitiveNode(pa);
        if (coreKind === "requires" || coreKind === "ensures" || coreKind === "invariant") {
          emitNode(
            "E6001",
            pa,
            `'${coreKind}' cannot be used as a first-class value outside a contract call`,
            { contract: coreKind, kind: "value-ref" },
          );
        } else if (coreKind === "test") {
          emitNode(
            "E6003",
            pa,
            "'test' cannot be used as a first-class value outside a top-level test declaration",
            { kind: "value-ref" },
          );
        } else if (coreKind === undefined) {
          deferredCorePropChecks.push(pa);
        }
      }
      if (BANNED_MEMBER_NAMES.has(pa.name.text)) {
        queueType(pa.expression);
        const ambientBaseId = ambientMemberIdOf(pa.expression);
        memberPropChecks.push({
          baseExpr: pa.expression,
          memberName: pa.name.text,
          targetNode: pa,
          ...(ambientBaseId ? { ambientBaseId } : {}),
        });
      }
      queueExternalAny(pa, "prop", pa.expression);
      if (nextLayer === "rt" && nextRtRootId !== undefined && nextRtFnName) {
        queueType(pa);
        rtExprChecks.push({
          node: pa,
          fnName: nextRtFnName,
          rtRootId: nextRtRootId,
          skipIfNamespace: isAccessBase(pa),
        });
      }
      if (nextContractRootId !== undefined) {
        queueType(pa);
        contractCapChecks.push({
          node: pa,
          contractRootId: nextContractRootId,
          skipIfNamespace: isAccessBase(pa),
        });
      }
    } else if (!nextInType && node.kind === SyntaxKind.ElementAccessExpression) {
      const ea = node as ts.ElementAccessExpression;
      if (ea.argumentExpression.kind !== SyntaxKind.NumericLiteral) {
        queueType(ea.expression);
        queueType(ea.argumentExpression);
        coreNamespaceElemChecks.push({
          baseExpr: ea.expression,
          argExpr: ea.argumentExpression,
          targetNode: ea,
        });
        const ambientBaseId = ambientMemberIdOf(ea.expression);
        memberElemChecks.push({
          baseExpr: ea.expression,
          argExpr: ea.argumentExpression,
          targetNode: ea,
          ...(ambientBaseId ? { ambientBaseId } : {}),
        });
      }
      queueExternalAny(ea, "elem", ea.expression);
      if (nextLayer === "rt" && nextRtRootId !== undefined && nextRtFnName) {
        queueType(ea);
        rtExprChecks.push({
          node: ea,
          fnName: nextRtFnName,
          rtRootId: nextRtRootId,
          skipIfNamespace: isAccessBase(ea),
        });
      }
      if (nextContractRootId !== undefined) {
        queueType(ea);
        contractCapChecks.push({
          node: ea,
          contractRootId: nextContractRootId,
          skipIfNamespace: isAccessBase(ea),
        });
      }
    } else if (
      !nextInType &&
      (node.kind === SyntaxKind.CallExpression ||
        node.kind === SyntaxKind.NewExpression ||
        node.kind === SyntaxKind.TaggedTemplateExpression)
    ) {
      const callee =
        node.kind === SyntaxKind.TaggedTemplateExpression
          ? (node as ts.TaggedTemplateExpression).tag
          : (node as ts.CallExpression | ts.NewExpression).expression;
      queueExternalAny(node, "call", callee);
      if (node.kind === SyntaxKind.CallExpression || node.kind === SyntaxKind.NewExpression) {
        const callOrNew = node as ts.CallExpression | ts.NewExpression;
        const innerCallee = unwrapParens(callOrNew.expression);
        const hasMemberReceiver =
          node.kind === SyntaxKind.CallExpression &&
          (innerCallee.kind === SyntaxKind.PropertyAccessExpression ||
            innerCallee.kind === SyntaxKind.ElementAccessExpression);
        if ((callOrNew.arguments && callOrNew.arguments.length > 0) || hasMemberReceiver) {
          varianceCallChecks.push(callOrNew);
        }
      } else if (node.kind === SyntaxKind.TaggedTemplateExpression) {
        const tpl = node as ts.TaggedTemplateExpression;
        if (tpl.template.kind === SyntaxKind.TemplateExpression) {
          varianceTaggedTemplateChecks.push(tpl);
        }
      }
      if (nextLayer === "rt" && nextRtRootId !== undefined && nextRtFnName) {
        queueType(node);
        rtExprChecks.push({ node, fnName: nextRtFnName, rtRootId: nextRtRootId });
      }
      if (node.kind === SyntaxKind.CallExpression) {
        const call = node as ts.CallExpression;
        const coreKind = resolveCoreCallKind(call);
        if (coreKind === "requires" || coreKind === "ensures" || coreKind === "invariant") {
          handledCoreCallees.add(unwrapParens(call.expression));
          if (!allowedContractCalls.has(call) && !reportedCoreCalls.has(call)) {
            emitNode(
              "E6001",
              call,
              `'${coreKind}' is only allowed in a leading ${coreKind === "invariant" ? "loop" : "function"} contract position`,
              { contract: coreKind },
            );
          }
          const innerContractRootId = nextContractRootId ?? ++contractRootCounter;
          visit(
            call.expression,
            nextLayer,
            nextInType,
            nextRtRootId,
            nextRtFnName,
            undefined,
            nextEnclosingFn,
          );
          for (const ta of call.typeArguments ?? []) {
            visit(ta, nextLayer, true, nextRtRootId, nextRtFnName, undefined, nextEnclosingFn);
          }
          for (const arg of call.arguments) {
            visit(
              arg,
              nextLayer,
              nextInType,
              nextRtRootId,
              nextRtFnName,
              innerContractRootId,
              nextEnclosingFn,
            );
          }
          return;
        }
        if (coreKind === "test") {
          handledCoreCallees.add(unwrapParens(call.expression));
          if (!allowedTestCalls.has(call) && !reportedCoreCalls.has(call)) {
            emitNode("E6003", call, "'test(...)' is only allowed as a top-level statement", {
              kind: "misplaced-test",
            });
          }
        }
        if (coreKind === "panic" && nextContractRootId !== undefined) {
          emitNode("E6002", call, "Contract expression cannot call 'panic'", { kind: "panic" });
        }
        if (nextContractRootId !== undefined) {
          const innerCallee = unwrapParens(call.expression);
          if (innerCallee.kind === SyntaxKind.PropertyAccessExpression) {
            const pa = innerCallee as ts.PropertyAccessExpression;
            queueType(pa.expression);
            contractMutChecks.push({
              recvExpr: pa.expression,
              methodName: pa.name.text,
              targetNode: call,
            });
            if (pa.name.text === "call" || pa.name.text === "apply") {
              const fnTarget = unwrapParens(pa.expression);
              if (fnTarget.kind === SyntaxKind.PropertyAccessExpression) {
                const fnPa = fnTarget as ts.PropertyAccessExpression;
                queueType(fnPa.expression);
                contractMutChecks.push({
                  recvExpr: fnPa.expression,
                  methodName: fnPa.name.text,
                  targetNode: call,
                });
              }
            }
          } else if (innerCallee.kind === SyntaxKind.ElementAccessExpression) {
            const ea = innerCallee as ts.ElementAccessExpression;
            queueType(ea.expression);
            queueType(ea.argumentExpression);
            contractElemMutChecks.push({
              recvExpr: ea.expression,
              argExpr: ea.argumentExpression,
              targetNode: call,
            });
          }
        }
      }
      if (nextContractRootId !== undefined) {
        queueType(node);
        contractCapChecks.push({ node, contractRootId: nextContractRootId });
        contractPromiseCallChecks.push(node);
      }
    } else if (!nextInType && node.kind === SyntaxKind.AwaitExpression) {
      const aw = node as ts.AwaitExpression;
      queueExternalAny(aw, "await", aw.expression);
      if (nextContractRootId !== undefined) {
        emitNode("E6002", aw, "Contract expression cannot use 'await'", { kind: "async" });
      }
    } else if (
      !nextInType &&
      (node.kind === SyntaxKind.ThisKeyword ||
        node.kind === SyntaxKind.ObjectLiteralExpression ||
        node.kind === SyntaxKind.ExpressionWithTypeArguments)
    ) {
      if (nextLayer === "rt" && nextRtRootId !== undefined && nextRtFnName) {
        queueType(node);
        rtExprChecks.push({ node, fnName: nextRtFnName, rtRootId: nextRtRootId });
      }
      if (nextContractRootId !== undefined) {
        queueType(node);
        contractCapChecks.push({ node, contractRootId: nextContractRootId });
      }
    } else if (!nextInType && node.kind === SyntaxKind.ShorthandPropertyAssignment) {
      const sp = node as ts.ShorthandPropertyAssignment;
      if (sp.name.kind === SyntaxKind.Identifier) {
        const id = sp.name as ts.Identifier;
        const shSym =
          CORE_PRIMITIVE_NAMES.has(id.text) || importedBindingNames.has(id.text)
            ? host.getTriadCoreSymbolKind(sp)
            : undefined;
        if (shSym === "requires" || shSym === "ensures" || shSym === "invariant") {
          emitNode(
            "E6001",
            sp,
            `'${shSym}' cannot be used as a first-class value outside a contract call`,
            { contract: shSym, kind: "value-ref" },
          );
        } else if (shSym === "test") {
          emitNode(
            "E6003",
            sp,
            "'test' cannot be used as a first-class value outside a top-level test declaration",
            { kind: "value-ref" },
          );
        }
        if (BANNED_AMBIENT_GLOBALS.has(id.text)) {
          globalIdChecks.push({ id, targetNode: sp, shorthandNode: sp });
        }
        queueExternalAny(sp, "shorthand");
        if (nextLayer === "rt" && nextRtRootId !== undefined && nextRtFnName) {
          queueType(sp);
          rtExprChecks.push({
            node: sp,
            fnName: nextRtFnName,
            rtRootId: nextRtRootId,
            isShorthand: true,
          });
        }
        if (nextContractRootId !== undefined) {
          queueType(sp);
          contractCapChecks.push({
            node: sp,
            contractRootId: nextContractRootId,
            isShorthand: true,
          });
        }
      }
    } else if (!nextInType && node.kind === SyntaxKind.Identifier) {
      const id = node as ts.Identifier;
      if (!isDeclarationOrMemberName(id)) {
        if (!handledCoreCallees.has(id)) {
          const coreKind = resolveCorePrimitiveNode(id);
          if (coreKind === "requires" || coreKind === "ensures" || coreKind === "invariant") {
            emitNode(
              "E6001",
              id,
              `'${coreKind}' cannot be used as a first-class value outside a contract call`,
              { contract: coreKind, kind: "value-ref" },
            );
          } else if (coreKind === "test") {
            emitNode(
              "E6003",
              id,
              "'test' cannot be used as a first-class value outside a top-level test declaration",
              { kind: "value-ref" },
            );
          }
        }
        if (BANNED_AMBIENT_GLOBALS.has(id.text)) {
          globalIdChecks.push({ id, targetNode: id });
        }
        queueExternalAny(id, "id");
        if (nextLayer === "rt" && nextRtRootId !== undefined && nextRtFnName) {
          queueType(id);
          rtExprChecks.push({
            node: id,
            fnName: nextRtFnName,
            rtRootId: nextRtRootId,
            skipIfNamespace: isAccessBase(id),
          });
        }
        if (nextContractRootId !== undefined) {
          queueType(id);
          contractCapChecks.push({
            node: id,
            contractRootId: nextContractRootId,
            skipIfNamespace: isAccessBase(id),
          });
        }
      }
    }

    node.forEachChild((child) =>
      visit(
        child,
        nextLayer,
        nextInType,
        nextRtRootId,
        nextRtFnName,
        nextContractRootId,
        nextEnclosingFn,
      ),
    );
  };

  visit(
    sf,
    fileLayer,
    false,
    fileLayer === "rt" ? 0 : undefined,
    fileLayer === "rt" ? "<module>" : undefined,
    undefined,
    undefined,
  );

  // Batch 1: All type queries in one IPC round-trip.
  const { types, elapsedMs: batchTypesMs } = host.batchGetTypes(typeNodes);
  const typeOf = (n: Node): Type | undefined => {
    const idx = typeIndex.get(n);
    return idx === undefined ? undefined : types[idx];
  };

  // E1002: Loose equality with safe-only auto-fix (same non-nullable primitive types only).
  for (const { bin, op } of eqChecks) {
    const replacement = op === "==" ? "===" : "!==";
    const leftType = typeOf(bin.left);
    const rightType = typeOf(bin.right);
    const safeFix =
      leftType !== undefined &&
      rightType !== undefined &&
      host.isSafeStrictEqualityPair(leftType, rightType);
    emitNode(
      "E1002",
      bin.operatorToken,
      "Loose equality '=='/'!=' is forbidden; use '===' or '!=='",
      { op },
      safeFix
        ? [
            {
              title: `Replace with '${replacement}'`,
              edits: [{ range: rangeOfNode(sf, bin.operatorToken), newText: replacement }],
            },
          ]
        : undefined,
    );
  }

  // E2004: Explicit boolean condition (skip Error Type, catch real `any`).
  for (const n of boolChecks) {
    const t = typeOf(n);
    if (t && !host.isErrorType(t) && !host.isBooleanType(t)) {
      const typeStr = host.typeToString(t);
      emitNode(
        "E2004",
        n,
        `Implicit truthiness on '${typeStr}' is forbidden; compare explicitly`,
        { type: typeStr },
      );
    }
  }

  // E2002: Unawaited Promise / PromiseLike / subclass / intersection / comma-discarded statements.
  for (const n of promiseChecks) {
    const t = typeOf(n);
    if (t && host.isPromiseType(t)) {
      emitNode("E2002", n, "Unawaited Promise statement; await it explicitly", {
        kind: "unawaited-promise",
      });
    }
  }

  // E4006: Capability prohibition in "use rt" (functions, overloads, file-top, classes, expressions).
  const reportedSymsByRtRoot = new Map<number, Set<number>>();
  const emittedSpansByRtRoot = new Map<number, { start: number; end: number }[]>();
  const getReportedSyms = (rootId: number): Set<number> => {
    let s = reportedSymsByRtRoot.get(rootId);
    if (!s) {
      s = new Set<number>();
      reportedSymsByRtRoot.set(rootId, s);
    }
    return s;
  };
  const getEmittedSpans = (rootId: number): { start: number; end: number }[] => {
    let arr = emittedSpansByRtRoot.get(rootId);
    if (!arr) {
      arr = [];
      emittedSpansByRtRoot.set(rootId, arr);
    }
    return arr;
  };
  const recordRtSymbol = (rootId: number, node: Node): void => {
    const sym = host.getSymbolAtLocation(node);
    if (sym) getReportedSyms(rootId).add(sym.id);
  };
  const emitRtCap = (rootId: number, node: Node, fnName: string, t: Type): void => {
    const typeStr = host.typeToString(t);
    const start = node.getStart(sf);
    const end = node.getEnd();
    getEmittedSpans(rootId).push({ start, end });
    emit("E4006", start, end, `Capability '${typeStr}' cannot enter 'use rt' function '${fnName}'`, {
      fn: fnName,
      type: typeStr,
    });
  };

  // Step A: Parameters and explicit return/type-predicate signatures.
  for (const item of rtParamChecks) {
    const t = typeOf(item.node);
    if (t && host.hasCapabilityMarker(t)) {
      emitRtCap(item.rtRootId, item.node, item.fnName, t);
      forEachBoundIdentifier(item.node.name, (id) => recordRtSymbol(item.rtRootId, id));
      if (item.ownerFnName) recordRtSymbol(item.rtRootId, item.ownerFnName);
    }
  }
  const deferredSigChecks: typeof rtSigChecks = [];
  for (const item of rtSigChecks) {
    const capType = host.getFunctionSignatureCapabilityType(item.fn);
    if (!capType) continue;
    if (item.ownerFnName) recordRtSymbol(item.rtRootId, item.ownerFnName);
    if (item.explicitReturn) {
      emitRtCap(item.rtRootId, item.reportNode, item.fnName, capType);
    } else {
      deferredSigChecks.push(item);
    }
  }

  // Record variable/property declaration symbols that hold capabilities before expression scan so references don't duplicate.
  const capDeclItems: { item: (typeof rtDeclChecks)[number]; t: Type }[] = [];
  for (const item of rtDeclChecks) {
    const t = typeOf(item.node);
    if (t && host.hasCapabilityMarker(t)) {
      capDeclItems.push({ item, t });
      if (item.node.kind === SyntaxKind.VariableDeclaration) {
        forEachBoundIdentifier(item.node.name, (id) => recordRtSymbol(item.rtRootId, id));
      } else if (item.node.name && item.node.name.kind === SyntaxKind.Identifier) {
        recordRtSymbol(item.rtRootId, item.node.name);
      }
    }
  }

  // Step B: Expressions (smallest span first so inner capability sources suppress enclosing duplicates).
  const sortedRtExprs = [...rtExprChecks].sort(
    (a, b) => a.node.getEnd() - a.node.getStart(sf) - (b.node.getEnd() - b.node.getStart(sf)),
  );
  for (const item of sortedRtExprs) {
    const t = typeOf(item.node);
    if (!t) continue;
    if (item.skipIfNamespace && host.isModuleNamespaceType(t)) continue;
    if (!host.hasCapabilityMarker(t)) continue;
    if (
      item.node.kind === SyntaxKind.Identifier ||
      item.node.kind === SyntaxKind.ShorthandPropertyAssignment
    ) {
      const sym = item.isShorthand
        ? host.getShorthandValueSymbol(item.node)
        : host.getSymbolAtLocation(item.node);
      if (sym && getReportedSyms(item.rtRootId).has(sym.id)) continue;
    } else {
      const start = item.node.getStart(sf);
      const end = item.node.getEnd();
      if (hasContainedSpan(start, end, getEmittedSpans(item.rtRootId))) continue;
    }
    emitRtCap(item.rtRootId, item.node, item.fnName, t);
  }

  // Step C: Declarations and inferred return types not already reported on an inner expression.
  for (const { item, t } of capDeclItems) {
    const start = item.node.getStart(sf);
    const end = item.node.getEnd();
    if (!hasContainedSpan(start, end, getEmittedSpans(item.rtRootId))) {
      emitRtCap(item.rtRootId, item.node, item.fnName, t);
    }
  }
  for (const item of deferredSigChecks) {
    const capType = host.getFunctionSignatureCapabilityType(item.fn);
    if (!capType) continue;
    const start = item.fn.getStart(sf);
    const end = item.fn.getEnd();
    if (!hasContainedSpan(start, end, getEmittedSpans(item.rtRootId))) {
      emitRtCap(item.rtRootId, item.reportNode, item.fnName, capType);
    }
  }

  // E2002: ensures(pred) predicate parameter must accept enclosing function return type (awaited if async).
  for (const item of ensuresTypeChecks) {
    const mismatch = host.checkEnsuresPredicateType(
      item.fn,
      item.predExpr,
      item.isAsync,
      item.explicitTypeArg,
    );
    if (mismatch) {
      emitNode(
        "E2002",
        item.predExpr,
        `'ensures' predicate '${mismatch.actual}' does not accept function return type '${mismatch.expected}'`,
        { kind: "ensures-type-mismatch", expected: mismatch.expected, actual: mismatch.actual },
      );
    }
  }

  const emitCoreMemberValueRef = (
    kind: TriadCorePrimitive,
    targetNode: Node,
    reason: string,
  ): boolean => {
    if (kind === "requires" || kind === "ensures" || kind === "invariant") {
      emitNode("E6001", targetNode, `'${kind}' ${reason}`, {
        contract: kind,
        kind: "value-ref",
      });
      return true;
    }
    if (kind === "test") {
      emitNode("E6003", targetNode, `'test' ${reason}`, { kind: "value-ref" });
      return true;
    }
    return false;
  };

  // E6001 / E6003: Destructuring `@triad/core` or re-export barrel namespaces (including aliased variables).
  for (const item of coreMemberDestructChecks) {
    const containerType = typeOf(item.containerNode);
    if (!containerType || !host.isModuleNamespaceType(containerType)) continue;
    const candidateMembers: readonly string[] = item.staticMember
      ? [item.staticMember]
      : item.computedExpr
        ? (() => {
            const ct = typeOf(item.computedExpr);
            return ct ? host.getStringLiteralValues(ct) : [];
          })()
        : [];
    for (const memberName of candidateMembers) {
      const kind = host.getTriadCoreMemberKind(containerType, memberName);
      if (
        kind &&
        emitCoreMemberValueRef(
          kind,
          item.targetNode,
          "cannot be destructured from '@triad/core' as a first-class value",
        )
      ) {
        break;
      }
    }
  }

  // E6001 / E6003: Computed member access on `@triad/core` or re-export barrel namespaces (`c["requires"]`, `c["test"]`).
  for (const item of coreNamespaceElemChecks) {
    const baseType = typeOf(item.baseExpr);
    if (!baseType || !host.isModuleNamespaceType(baseType)) continue;
    const argType = typeOf(item.argExpr);
    if (!argType) continue;
    for (const memberName of host.getStringLiteralValues(argType)) {
      const kind = host.getTriadCoreMemberKind(baseType, memberName);
      if (
        kind &&
        emitCoreMemberValueRef(
          kind,
          item.targetNode,
          "cannot be accessed dynamically on '@triad/core'",
        )
      ) {
        break;
      }
    }
  }

  // E6001 / E6003: Property access on aliased re-export barrel namespaces (`const b = barrel; b.myReq`).
  for (const pa of deferredCorePropChecks) {
    const baseType = typeOf(pa.expression);
    if (!baseType || !host.isModuleNamespaceType(baseType)) continue;
    const kind = host.getTriadCoreMemberKind(baseType, pa.name.text);
    if (!kind) continue;
    emitCoreMemberValueRef(
      kind,
      pa,
      "cannot be used as a first-class value outside a contract or test call",
    );
  }

  // E6002: Mutating method calls inside contracts (Array/Map/Set/TypedArray/Object/Reflect/Slice/Vec).
  for (const item of contractMutChecks) {
    const recvType = typeOf(item.recvExpr);
    if (recvType && host.isMutatingContractCall(recvType, item.methodName)) {
      emitNode(
        "E6002",
        item.targetNode,
        `Contract expression cannot call mutating method '${item.methodName}'`,
        { kind: "mutating-call", method: item.methodName },
      );
    }
  }
  for (const item of contractElemMutChecks) {
    const recvType = typeOf(item.recvExpr);
    const argType = typeOf(item.argExpr);
    if (!recvType || !argType) continue;
    for (const methodName of host.getStringLiteralValues(argType)) {
      if (host.isMutatingContractCall(recvType, methodName)) {
        emitNode(
          "E6002",
          item.targetNode,
          `Contract expression cannot call mutating method '${methodName}'`,
          { kind: "mutating-call", method: methodName },
        );
        break;
      }
    }
  }

  // E6002: Promise-returning calls inside contracts.
  for (const callNode of contractPromiseCallChecks) {
    const callType = typeOf(callNode);
    if (callType && host.isPromiseType(callType)) {
      emitNode(
        "E6002",
        callNode,
        "Contract expression cannot invoke async or Promise-returning functions",
        { kind: "async" },
      );
    }
  }

  // E6002: Capability references inside contracts (smallest span first to avoid cascading duplicates).
  const emittedContractCapSpans = new Map<number, { start: number; end: number }[]>();
  const getContractCapSpans = (rootId: number): { start: number; end: number }[] => {
    let arr = emittedContractCapSpans.get(rootId);
    if (!arr) {
      arr = [];
      emittedContractCapSpans.set(rootId, arr);
    }
    return arr;
  };
  const sortedContractCaps = [...contractCapChecks].sort(
    (a, b) => a.node.getEnd() - a.node.getStart(sf) - (b.node.getEnd() - b.node.getStart(sf)),
  );
  for (const item of sortedContractCaps) {
    const t = typeOf(item.node);
    if (!t) continue;
    if (item.skipIfNamespace && host.isModuleNamespaceType(t)) continue;
    if (!host.hasCapabilityMarker(t)) continue;
    const start = item.node.getStart(sf);
    const end = item.node.getEnd();
    const spans = getContractCapSpans(item.contractRootId);
    if (hasContainedSpan(start, end, spans)) continue;
    spans.push({ start, end });
    const typeStr = host.typeToString(t);
    emit(
      "E6002",
      start,
      end,
      `Contract expression cannot reference capability '${typeStr}'`,
      { kind: "capability", type: typeStr },
    );
  }

  // Batch 2: Symbol queries for ambient globals and ambient Math/JSON identifiers.
  const symbolNodes: Node[] = [];
  const symbolIndex = new Map<Node, number>();
  const queueSymbol = (n: Node): void => {
    if (!symbolIndex.has(n)) {
      symbolIndex.set(n, symbolNodes.length);
      symbolNodes.push(n);
    }
  };

  for (const g of globalIdChecks) {
    if (!g.shorthandNode) queueSymbol(g.id);
  }
  for (const m of memberPropChecks) {
    if (m.ambientBaseId) queueSymbol(m.ambientBaseId);
  }
  for (const m of memberElemChecks) {
    if (m.ambientBaseId) queueSymbol(m.ambientBaseId);
  }
  for (const m of memberDestructChecks) {
    if (m.ambientBaseId) queueSymbol(m.ambientBaseId);
  }
  for (const d of destructAssignChecks) {
    if (d.ambientBaseId) queueSymbol(d.ambientBaseId);
  }

  const { symbols, elapsedMs: batchSymbolsMs } = host.batchGetSymbols(symbolNodes);
  const symbolOf = (n: Node) => {
    const idx = symbolIndex.get(n);
    return idx === undefined ? undefined : symbols[idx];
  };

  const ambientErrorSpans = new Set<number>();
  const e5001TargetNodes = new Set<Node>();

  const emitAmbient = (targetNode: Node, label: string, idStart?: number): void => {
    if (e5001TargetNodes.has(targetNode)) return;
    e5001TargetNodes.add(targetNode);
    ambientErrorSpans.add(targetNode.getStart(sf));
    if (idStart !== undefined) ambientErrorSpans.add(idStart);
    emitNode(
      "E5001",
      targetNode,
      `Ambient/non-deterministic global '${label}' is forbidden; pass a capability instead`,
      { global: label },
    );
  };

  // E5001: Direct ambient globals (including same-file `declare const console`).
  for (const item of globalIdChecks) {
    const sym = item.shorthandNode
      ? host.getShorthandValueSymbol(item.shorthandNode)
      : symbolOf(item.id);
    if (host.isAmbientGlobalSymbol(sym, sf)) {
      emitAmbient(item.targetNode, item.id.text, item.id.getStart(sf));
    }
  }

  // E5001: Property access (Math.random, (Math).random, alias m.random, JSON.parse, declare const Math).
  for (const item of memberPropChecks) {
    const baseType = typeOf(item.baseExpr);
    let owner = baseType
      ? host.getBannedAmbientMemberTypeOwner(baseType, item.memberName)
      : undefined;
    if (
      !owner &&
      item.ambientBaseId &&
      BANNED_AMBIENT_MEMBERS.get(item.ambientBaseId.text)?.has(item.memberName) &&
      host.isAmbientGlobalSymbol(symbolOf(item.ambientBaseId), sf)
    ) {
      owner = item.ambientBaseId.text as "Math" | "JSON";
    }
    if (owner) {
      emitAmbient(
        item.targetNode,
        `${owner}.${item.memberName}`,
        item.ambientBaseId?.getStart(sf),
      );
    }
  }

  // E5001: Element access (Math["random"], Math[`random`], const k = "random"; m[k]).
  for (const item of memberElemChecks) {
    const argType = typeOf(item.argExpr);
    if (!argType) continue;
    const baseType = typeOf(item.baseExpr);
    for (const memberName of host.getStringLiteralValues(argType)) {
      if (!BANNED_MEMBER_NAMES.has(memberName)) continue;
      let owner = baseType ? host.getBannedAmbientMemberTypeOwner(baseType, memberName) : undefined;
      if (
        !owner &&
        item.ambientBaseId &&
        BANNED_AMBIENT_MEMBERS.get(item.ambientBaseId.text)?.has(memberName) &&
        host.isAmbientGlobalSymbol(symbolOf(item.ambientBaseId), sf)
      ) {
        owner = item.ambientBaseId.text as "Math" | "JSON";
      }
      if (owner) {
        emitAmbient(
          item.targetNode,
          `${owner}.${memberName}`,
          item.ambientBaseId?.getStart(sf),
        );
        break;
      }
    }
  }

  // E5001: Binding-pattern destructuring (const { random } = Math, const { ["random"]: r } = m).
  for (const item of memberDestructChecks) {
    const containerType = typeOf(item.containerNode);
    const candidateMembers: readonly string[] = item.staticMember
      ? [item.staticMember]
      : item.computedExpr
        ? (() => {
            const ct = typeOf(item.computedExpr);
            return ct ? host.getStringLiteralValues(ct) : [];
          })()
        : [];
    for (const memberName of candidateMembers) {
      if (!BANNED_MEMBER_NAMES.has(memberName)) continue;
      let owner = containerType
        ? host.getBannedAmbientMemberTypeOwner(containerType, memberName)
        : undefined;
      if (
        !owner &&
        item.ambientBaseId &&
        BANNED_AMBIENT_MEMBERS.get(item.ambientBaseId.text)?.has(memberName) &&
        host.isAmbientGlobalSymbol(symbolOf(item.ambientBaseId), sf)
      ) {
        owner = item.ambientBaseId.text as "Math" | "JSON";
      }
      if (owner) {
        emitAmbient(
          item.targetNode,
          `${owner}.${memberName}`,
          item.ambientBaseId?.getStart(sf),
        );
        break;
      }
    }
  }

  // E5001: Destructuring assignments at arbitrary nesting depth (({ random } = Math), ({ m: { random: r } } = { m: Math }), ([{ random: r }] = [Math])).
  const getObjectPropMemberNames = (prop: ts.ObjectLiteralElementLike): readonly string[] => {
    if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
      const sp = prop as ts.ShorthandPropertyAssignment;
      return sp.name.kind === SyntaxKind.Identifier ? [(sp.name as ts.Identifier).text] : [];
    }
    if (prop.kind === SyntaxKind.PropertyAssignment) {
      const pa = prop as ts.PropertyAssignment;
      if (
        pa.name.kind === SyntaxKind.Identifier ||
        pa.name.kind === SyntaxKind.StringLiteral ||
        pa.name.kind === SyntaxKind.NoSubstitutionTemplateLiteral
      ) {
        return [
          (pa.name as ts.Identifier | ts.StringLiteral | ts.NoSubstitutionTemplateLiteral).text,
        ];
      }
      if (pa.name.kind === SyntaxKind.ComputedPropertyName) {
        const ct = typeOf((pa.name as ts.ComputedPropertyName).expression);
        return ct ? host.getStringLiteralValues(ct) : [];
      }
    }
    return [];
  };

  const checkDestructAssignAmbient = (
    lhsNode: Node,
    rhsType: Type | undefined,
    ambientBaseId?: ts.Identifier,
  ): void => {
    const inner = unwrapParens(lhsNode);
    if (
      inner.kind === SyntaxKind.BinaryExpression &&
      (inner as ts.BinaryExpression).operatorToken.kind === SyntaxKind.EqualsToken
    ) {
      const b = inner as ts.BinaryExpression;
      checkDestructAssignAmbient(b.left, rhsType, ambientBaseId);
      const defType = typeOf(b.right);
      if (defType) {
        checkDestructAssignAmbient(b.left, defType, ambientMemberIdOf(b.right));
      }
      return;
    }
    if (inner.kind === SyntaxKind.ObjectLiteralExpression) {
      const rhsIsModuleNs = rhsType !== undefined && host.isModuleNamespaceType(rhsType);
      for (const prop of (inner as ts.ObjectLiteralExpression).properties) {
        const names = getObjectPropMemberNames(prop);
        for (const memberName of names) {
          if (rhsIsModuleNs && rhsType) {
            const coreKind = host.getTriadCoreMemberKind(rhsType, memberName);
            if (
              coreKind &&
              emitCoreMemberValueRef(
                coreKind,
                prop,
                "cannot be destructured from '@triad/core' as a first-class value",
              )
            ) {
              break;
            }
          }
          if (BANNED_MEMBER_NAMES.has(memberName)) {
            let owner = rhsType
              ? host.getBannedAmbientMemberTypeOwner(rhsType, memberName)
              : undefined;
            if (
              !owner &&
              ambientBaseId &&
              BANNED_AMBIENT_MEMBERS.get(ambientBaseId.text)?.has(memberName) &&
              host.isAmbientGlobalSymbol(symbolOf(ambientBaseId), sf)
            ) {
              owner = ambientBaseId.text as "Math" | "JSON";
            }
            if (owner) {
              emitAmbient(prop, `${owner}.${memberName}`, ambientBaseId?.getStart(sf));
              break;
            }
          }
          if (prop.kind === SyntaxKind.PropertyAssignment && rhsType) {
            const propSym = host.getPropertyOfType(rhsType, memberName);
            const propType = propSym ? host.getDeclaredSymbolType(propSym) : undefined;
            checkDestructAssignAmbient((prop as ts.PropertyAssignment).initializer, propType);
          }
        }
      }
      return;
    }
    if (inner.kind === SyntaxKind.ArrayLiteralExpression) {
      const els = (inner as ts.ArrayLiteralExpression).elements;
      for (let i = 0; i < els.length; i++) {
        const el = els[i]!;
        if (el.kind === SyntaxKind.OmittedExpression) continue;
        if (el.kind === SyntaxKind.SpreadElement) continue;
        const elemType = rhsType ? host.getArrayElementType(rhsType, i) : undefined;
        checkDestructAssignAmbient(el, elemType);
      }
    }
  };

  for (const item of destructAssignChecks) {
    checkDestructAssignAmbient(item.lhs, typeOf(item.rhs), item.ambientBaseId);
  }

  // Map tsgo semantic diagnostics: suppress ambient-global TS codes covered by E5001 and normalize all TS70xx -> E1004.
  for (const d of semanticDiags) {
    if (SUPPRESSED_AMBIENT_TS_CODES.has(d.code) && ambientErrorSpans.has(d.pos)) continue;
    if (IMPLICIT_ANY_TS_CODES.has(d.code)) {
      const end = Math.max(d.pos, d.end);
      if (!spanOverlapsAny(d.pos, end, e1004Spans)) {
        emit(
          "E1004",
          d.pos,
          end,
          `Implicit 'any' is forbidden: ${d.text}`,
          { kind: "implicit", tsCode: d.code },
        );
      }
      continue;
    }
    emit(`TS${d.code}`, d.pos, Math.max(d.pos, d.end), d.text);
  }

  // E1004 (Option A): Catch external .d.ts / lib `any` inflow while permitting safe evolving let / [].
  const emittedExternalAnyNodes = new Set<Node>();
  const isSymbolLocallyReportedE1004 = (sym: TsSymbol | undefined): boolean => {
    if (!sym || !host.isSymbolDeclaredOnlyInFile(sym, sf)) return false;
    return sym.declarations.some((d) => {
      const resolved = d.resolve();
      return (
        resolved !== undefined &&
        spanOverlapsAny(resolved.getStart(sf), resolved.getEnd(), e1004Spans)
      );
    });
  };
  const isLocalAnyDeclaredExpr = (expr: Node): boolean => {
    const inner = unwrapParens(expr);
    if (inner.kind !== SyntaxKind.Identifier) return false;
    const sym = host.getSymbolAtLocation(inner);
    if (!sym || !host.isSymbolDeclaredOnlyInFile(sym, sf)) return false;
    if (isSymbolLocallyReportedE1004(sym)) return true;
    const declType = host.getDeclaredSymbolType(sym);
    if (!declType || !host.containsAnyValue(declType)) return false;
    return (
      isSymbolLocallyReportedE1004(declType.getAliasSymbol()) ||
      isSymbolLocallyReportedE1004(declType.getSymbol())
    );
  };

  const checkOrder = (kind: (typeof externalAnyChecks)[number]["kind"]): number =>
    kind === "binding" || kind === "for-of" ? 1 : 0;
  const sortedExternalAny = [...externalAnyChecks].sort(
    (a, b) =>
      checkOrder(a.kind) - checkOrder(b.kind) ||
      a.node.getEnd() - b.node.getEnd() ||
      b.node.getStart(sf) - a.node.getStart(sf),
  );
  for (const item of sortedExternalAny) {
    const t = typeOf(item.node);
    if (!t) continue;
    const start = item.node.getStart(sf);
    const end = item.node.getEnd();
    if (spanOverlapsAny(start, end, e1004Spans)) continue;
    if (e5001TargetNodes.has(item.node)) continue;
    if (item.parentExpr && e5001TargetNodes.has(unwrapParens(item.parentExpr))) continue;
    if (item.quarantineTarget) {
      const qt = typeOf(item.quarantineTarget);
      if (qt && host.isUnknownType(qt)) continue;
    }

    const deferMemberCheck =
      item.kind !== "param" &&
      !host.isAnyType(t) &&
      (isAccessBase(item.node) ||
        isCallCallee(item.node) ||
        isObjectDestructSource(item.node));
    if (deferMemberCheck) continue;

    if (item.kind === "param") {
      if (!host.containsAnyValue(t)) continue;
    } else if (item.kind === "id" || item.kind === "shorthand") {
      const sym =
        item.kind === "shorthand"
          ? host.getShorthandValueSymbol(item.node)
          : host.getSymbolAtLocation(item.node);
      if (host.isDeclaredOutsideFile(sym, sf)) {
        if (!host.containsAnyValue(t)) continue;
      } else {
        // Local variable narrowed to `any` / `any[]` by an external predicate (e.g. `Array.isArray(x)`).
        if (!sym || !host.containsDirectAny(t) || host.isEvolvingArrayType(t)) continue;
        const declType = host.getDeclaredSymbolType(sym);
        if (!declType || host.containsAnyValue(declType)) continue;
      }
    } else if (item.kind === "call") {
      if (!host.containsAnyValue(t)) continue;
      if (host.getResolvedCallSourcePath(item.node) === sf.path) continue;
      if (item.parentExpr && isLocalAnyDeclaredExpr(item.parentExpr)) continue;
    } else if (item.kind === "prop") {
      if (!host.containsAnyValue(t)) continue;
      const propSym = host.getSymbolAtLocation(item.node);
      if (host.isSymbolDeclaredOnlyInFile(propSym, sf)) continue;
      if (item.parentExpr && isLocalAnyDeclaredExpr(item.parentExpr)) continue;
    } else if (item.kind === "elem") {
      if (!host.containsAnyValue(t)) continue;
      if (item.parentExpr && isLocalAnyDeclaredExpr(item.parentExpr)) continue;
    } else if (item.kind === "await") {
      if (!host.containsAnyValue(t)) continue;
      if (item.parentExpr && emittedExternalAnyNodes.has(unwrapParens(item.parentExpr))) continue;
      if (item.parentExpr && isLocalAnyDeclaredExpr(item.parentExpr)) continue;
    } else if (item.kind === "binding") {
      if (!host.containsAnyValue(t)) continue;
      const be = item.node as ts.BindingElement;
      const pat = item.parentExpr;
      if (pat?.kind === SyntaxKind.ObjectBindingPattern) {
        const containerType = typeOf(pat);
        const propName =
          !be.propertyName && be.name?.kind === SyntaxKind.Identifier
            ? (be.name as ts.Identifier).text
            : be.propertyName &&
                (be.propertyName.kind === SyntaxKind.Identifier ||
                  be.propertyName.kind === SyntaxKind.StringLiteral ||
                  be.propertyName.kind === SyntaxKind.NoSubstitutionTemplateLiteral)
              ? (
                  be.propertyName as
                    | ts.Identifier
                    | ts.StringLiteral
                    | ts.NoSubstitutionTemplateLiteral
                ).text
              : undefined;
        if (containerType && propName !== undefined) {
          const propSym = host.getPropertyOfType(containerType, propName);
          if (host.isSymbolDeclaredOnlyInFile(propSym, sf)) continue;
        }
      } else if (pat?.kind === SyntaxKind.ArrayBindingPattern) {
        const init =
          pat.parent?.kind === SyntaxKind.VariableDeclaration
            ? (pat.parent as ts.VariableDeclaration).initializer
            : undefined;
        if (init && emittedExternalAnyNodes.has(unwrapParens(init))) continue;
        if (init && isLocalAnyDeclaredExpr(init)) continue;
      }
    } else if (item.kind === "for-of") {
      if (!host.containsAnyValue(t)) continue;
      if (item.parentExpr && emittedExternalAnyNodes.has(unwrapParens(item.parentExpr))) continue;
      if (item.parentExpr && isLocalAnyDeclaredExpr(item.parentExpr)) continue;
    }

    emittedExternalAnyNodes.add(item.node);
    emitNode(
      "E1004",
      item.node,
      "External 'any' inflow is forbidden; narrow via an explicit ': unknown' boundary",
      { kind: "external-any" },
    );
  }

  // E1004: Catch external `any` flowing through destructuring assignments (e.g. `({ a } = extObj)`).
  const getDestructObjectPropTypes = (
    prop: ts.ObjectLiteralElementLike,
    rhsType: Type,
    destructuredKeys: Set<string>,
  ): readonly Type[] => {
    if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
      const sp = prop as ts.ShorthandPropertyAssignment;
      if (sp.name.kind !== SyntaxKind.Identifier) return [];
      const key = (sp.name as ts.Identifier).text;
      destructuredKeys.add(key);
      return host.getExternalPropertyTypes(rhsType, key, sf);
    }
    if (prop.kind === SyntaxKind.PropertyAssignment) {
      const name = (prop as ts.PropertyAssignment).name;
      if (
        name.kind === SyntaxKind.Identifier ||
        name.kind === SyntaxKind.StringLiteral ||
        name.kind === SyntaxKind.NoSubstitutionTemplateLiteral
      ) {
        const key = (name as ts.Identifier | ts.StringLiteral | ts.NoSubstitutionTemplateLiteral).text;
        destructuredKeys.add(key);
        return host.getExternalPropertyTypes(rhsType, key, sf);
      }
      if (name.kind === SyntaxKind.NumericLiteral) {
        const key = String(Number((name as ts.NumericLiteral).text));
        destructuredKeys.add(key);
        return host.getExternalPropertyTypes(rhsType, key, sf);
      }
      if (name.kind === SyntaxKind.ComputedPropertyName) {
        const ct = typeOf((name as ts.ComputedPropertyName).expression);
        if (ct) {
          const staticKey = host.getStaticPropertyKey(ct);
          if (staticKey !== undefined) destructuredKeys.add(staticKey);
          return host.getExternalComputedPropertyTypes(rhsType, ct, sf);
        }
      }
    }
    return [];
  };

  const emitDestructExternalAny = (target: Node): void => {
    if (!spanOverlapsAny(target.getStart(sf), target.getEnd(), e1004Spans)) {
      emitNode(
        "E1004",
        target,
        "External 'any' inflow is forbidden; narrow via an explicit ': unknown' boundary",
        { kind: "external-any" },
      );
    }
  };

  const checkDestructObjectPropTarget = (
    prop: ts.ObjectLiteralElementLike,
    propTypes: readonly Type[],
  ): void => {
    for (const propType of propTypes) {
      if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
        const sym = host.getShorthandValueSymbol(prop);
        const targetType = (sym ? host.getDeclaredSymbolType(sym) : undefined) ?? typeOf(prop);
        if (targetType && host.isUnknownType(targetType)) continue;
        if (host.containsAnyValue(propType)) {
          emitDestructExternalAny(prop);
        }
      } else if (prop.kind === SyntaxKind.PropertyAssignment) {
        checkDestructAssignExternalAny((prop as ts.PropertyAssignment).initializer, propType, prop);
      }
    }
  };

  const checkArraySliceObjectDestruct = (
    objLit: ts.ObjectLiteralExpression,
    rhsType: Type,
    startIndex: number,
  ): void => {
    const destructuredIndices = new Set<number>();
    const spreadProps: ts.SpreadAssignment[] = [];
    for (const prop of objLit.properties) {
      if (prop.kind === SyntaxKind.SpreadAssignment) {
        spreadProps.push(prop as ts.SpreadAssignment);
        continue;
      }
      if (e5001TargetNodes.has(prop)) continue;
      let staticKey: string | undefined;
      if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
        const sp = prop as ts.ShorthandPropertyAssignment;
        if (sp.name.kind === SyntaxKind.Identifier) staticKey = (sp.name as ts.Identifier).text;
      } else if (prop.kind === SyntaxKind.PropertyAssignment) {
        const name = (prop as ts.PropertyAssignment).name;
        if (
          name.kind === SyntaxKind.Identifier ||
          name.kind === SyntaxKind.StringLiteral ||
          name.kind === SyntaxKind.NoSubstitutionTemplateLiteral
        ) {
          staticKey = (name as ts.Identifier | ts.StringLiteral | ts.NoSubstitutionTemplateLiteral)
            .text;
        } else if (name.kind === SyntaxKind.NumericLiteral) {
          staticKey = String(Number((name as ts.NumericLiteral).text));
        } else if (name.kind === SyntaxKind.ComputedPropertyName) {
          const ct = typeOf((name as ts.ComputedPropertyName).expression);
          if (ct) staticKey = host.getStaticPropertyKey(ct);
        }
      }
      if (staticKey === "length") continue;
      if (staticKey !== undefined) {
        const relIdx = Number(staticKey);
        if (Number.isInteger(relIdx) && relIdx >= 0 && String(relIdx) === staticKey) {
          destructuredIndices.add(relIdx);
          checkDestructObjectPropTarget(
            prop,
            host.getIterableElementTypes(rhsType, startIndex + relIdx, false),
          );
          continue;
        }
      }
      checkDestructObjectPropTarget(prop, host.getIterableElementTypes(rhsType, startIndex, true));
    }
    for (const sp of spreadProps) {
      if (e5001TargetNodes.has(sp)) continue;
      const restTarget = unwrapParens(sp.expression);
      const restType = typeOf(restTarget);
      if (restType && host.isUnknownType(restType)) continue;
      if (host.hasIterableAnyOutsideIndices(rhsType, startIndex, destructuredIndices)) {
        emitDestructExternalAny(sp);
      }
    }
  };

  const checkDestructAssignExternalAny = (
    lhsNode: Node,
    rhsType: Type | undefined,
    reportNode?: Node,
    tupleOffset = 0,
  ): void => {
    if (!rhsType) return;
    const inner = unwrapParens(lhsNode);
    if (
      inner.kind === SyntaxKind.BinaryExpression &&
      (inner as ts.BinaryExpression).operatorToken.kind === SyntaxKind.EqualsToken
    ) {
      checkDestructAssignExternalAny(
        (inner as ts.BinaryExpression).left,
        rhsType,
        reportNode,
        tupleOffset,
      );
      return;
    }
    if (inner.kind === SyntaxKind.ObjectLiteralExpression) {
      if (host.isAnyType(rhsType)) {
        emitDestructExternalAny(reportNode ?? inner);
        return;
      }
      const destructuredKeys = new Set<string>();
      const spreadProps: ts.SpreadAssignment[] = [];
      for (const prop of (inner as ts.ObjectLiteralExpression).properties) {
        if (prop.kind === SyntaxKind.SpreadAssignment) {
          spreadProps.push(prop as ts.SpreadAssignment);
          continue;
        }
        if (e5001TargetNodes.has(prop)) continue;
        const propTypes = getDestructObjectPropTypes(prop, rhsType, destructuredKeys);
        checkDestructObjectPropTarget(prop, propTypes);
      }
      for (const sp of spreadProps) {
        if (e5001TargetNodes.has(sp)) continue;
        const restTarget = unwrapParens(sp.expression);
        const restType = typeOf(restTarget);
        if (restType && host.isUnknownType(restType)) continue;
        if (host.hasExternalAnyOutsideKeys(rhsType, destructuredKeys, sf)) {
          emitDestructExternalAny(sp);
        }
      }
      return;
    }
    if (inner.kind === SyntaxKind.ArrayLiteralExpression) {
      if (host.isAnyType(rhsType)) {
        emitDestructExternalAny(reportNode ?? inner);
        return;
      }
      const els = (inner as ts.ArrayLiteralExpression).elements;
      for (let i = 0; i < els.length; i++) {
        const el = els[i]!;
        if (el.kind === SyntaxKind.OmittedExpression) continue;
        if (el.kind === SyntaxKind.SpreadElement) {
          const spreadTarget = unwrapParens((el as ts.SpreadElement).expression);
          if (spreadTarget.kind === SyntaxKind.ArrayLiteralExpression) {
            checkDestructAssignExternalAny(spreadTarget, rhsType, undefined, tupleOffset + i);
          } else if (spreadTarget.kind === SyntaxKind.ObjectLiteralExpression) {
            checkArraySliceObjectDestruct(
              spreadTarget as ts.ObjectLiteralExpression,
              rhsType,
              tupleOffset + i,
            );
          } else {
            for (const restElemType of host.getIterableElementTypes(rhsType, tupleOffset + i, true)) {
              checkDestructAssignExternalAny(spreadTarget, restElemType);
            }
          }
          continue;
        }
        for (const elemType of host.getIterableElementTypes(rhsType, tupleOffset + i, false)) {
          checkDestructAssignExternalAny(el, elemType);
        }
      }
      return;
    }
    // Leaf assignment target (Identifier, PropertyAccessExpression, ElementAccessExpression, etc.)
    const targetType = typeOf(inner);
    if (targetType && host.isUnknownType(targetType)) return;
    if (host.containsAnyValue(rhsType)) {
      emitDestructExternalAny(reportNode ?? inner);
    }
  };

  for (const item of destructAssignChecks) {
    const rhs = unwrapParens(item.rhs);
    if (
      emittedExternalAnyNodes.has(rhs) ||
      (rhs.kind === SyntaxKind.AwaitExpression &&
        emittedExternalAnyNodes.has(unwrapParens((rhs as ts.AwaitExpression).expression))) ||
      isLocalAnyDeclaredExpr(rhs) ||
      spanOverlapsAny(rhs.getStart(sf), rhs.getEnd(), e1004Spans)
    ) {
      continue;
    }
    if (
      item.lhs.kind === SyntaxKind.ArrayLiteralExpression &&
      rhs.kind === SyntaxKind.ArrayLiteralExpression
    ) {
      continue;
    }
    checkDestructAssignExternalAny(item.lhs, typeOf(item.rhs));
  }

  // E2002: Mutable array & mutable tuple covariance checks (exempting fresh array/tuple literals).
  const emittedVarianceSpans = new Set<string>();
  const extraReturnTargets = new Map<Node, Type[]>();
  const addExtraReturnTarget = (fnNode: Node, target: Type): void => {
    let arr = extraReturnTargets.get(fnNode);
    if (!arr) {
      arr = [];
      extraReturnTargets.set(fnNode, arr);
    }
    if (!arr.some((t) => t.id === target.id)) arr.push(target);
  };
  const emitVariance = (node: Node, v: VarianceViolation): void => {
    const start = node.getStart(sf);
    const end = node.getEnd();
    const key = `${start}:${end}`;
    if (emittedVarianceSpans.has(key)) return;
    emittedVarianceSpans.add(key);
    const label = v.kind === "mutable-tuple-covariance" ? "mutable tuple" : "mutable array";
    emit(
      "E2002",
      start,
      end,
      `Unsound covariant assignment of ${label} '${v.source}' to '${v.target}'; use 'readonly' or copy with '[...]'`,
      { kind: v.kind, source: v.source, target: v.target },
    );
  };

  const getStaticObjectLitPropKey = (name: ts.PropertyName): string | undefined => {
    if (
      name.kind === SyntaxKind.Identifier ||
      name.kind === SyntaxKind.StringLiteral ||
      name.kind === SyntaxKind.NoSubstitutionTemplateLiteral
    ) {
      return (name as ts.Identifier | ts.StringLiteral | ts.NoSubstitutionTemplateLiteral).text;
    }
    if (name.kind === SyntaxKind.NumericLiteral) {
      return String(Number((name as ts.NumericLiteral).text));
    }
    if (name.kind === SyntaxKind.ComputedPropertyName) {
      const ct = host.getTypeAtLocation((name as ts.ComputedPropertyName).expression);
      return ct ? host.getStaticPropertyKey(ct) : undefined;
    }
    return undefined;
  };

  const checkSpreadElemVariance = (
    spreadNode: ts.SpreadElement,
    elemTargets: readonly Type[],
    spreadType: Type,
    index: number,
    isRest: boolean,
  ): void => {
    for (const sElem of host.getIterableElementTypes(spreadType, index, isRest)) {
      for (const te of elemTargets) {
        const v = host.findMutableVarianceViolation(sElem, te);
        if (v) {
          emitVariance(spreadNode, v);
          return;
        }
      }
    }
  };

  const flattenFreshArrayElements = (els: readonly Node[], out: Node[] = []): Node[] => {
    for (const el of els) {
      if (el.kind === SyntaxKind.SpreadElement) {
        const innerSpread = unwrapParens((el as ts.SpreadElement).expression);
        if (innerSpread.kind === SyntaxKind.ArrayLiteralExpression) {
          flattenFreshArrayElements((innerSpread as ts.ArrayLiteralExpression).elements, out);
          continue;
        }
      }
      out.push(el);
    }
    return out;
  };

  const getObjPropTargets = (mt: Type, name: ts.PropertyName): readonly Type[] => {
    const staticKey = getStaticObjectLitPropKey(name);
    if (staticKey !== undefined) return host.getTargetPropertyTypes(mt, staticKey);
    if (name.kind === SyntaxKind.ComputedPropertyName) {
      const kt = host.getTypeAtLocation((name as ts.ComputedPropertyName).expression);
      return kt ? host.getTargetComputedPropertyTypes(mt, kt) : [];
    }
    return [];
  };

  const checkObjSpreadExpr = (
    sp: ts.SpreadAssignment,
    expr: Node,
    mt: Type,
    excluded: ReadonlySet<string>,
    stripNullish = false,
  ): void => {
    const inner = unwrapParens(expr);
    if (inner.kind === SyntaxKind.SatisfiesExpression) {
      checkObjSpreadExpr(sp, (inner as ts.SatisfiesExpression).expression, mt, excluded, stripNullish);
      return;
    }
    if (inner.kind === SyntaxKind.ConditionalExpression) {
      const c = inner as ts.ConditionalExpression;
      checkObjSpreadExpr(sp, c.whenTrue, mt, excluded, stripNullish);
      checkObjSpreadExpr(sp, c.whenFalse, mt, excluded, stripNullish);
      return;
    }
    if (inner.kind === SyntaxKind.BinaryExpression) {
      const b = inner as ts.BinaryExpression;
      if (b.operatorToken.kind === SyntaxKind.CommaToken) {
        checkObjSpreadExpr(sp, b.right, mt, excluded, stripNullish);
        return;
      }
      if (b.operatorToken.kind === SyntaxKind.QuestionQuestionToken) {
        checkObjSpreadExpr(sp, b.left, mt, excluded, true);
        checkObjSpreadExpr(sp, b.right, mt, excluded, stripNullish);
        return;
      }
    }
    if (inner.kind === SyntaxKind.ObjectLiteralExpression) {
      checkObjLitProperties((inner as ts.ObjectLiteralExpression).properties, mt, excluded);
      return;
    }
    let spreadType = host.getTypeAtLocation(inner);
    if (!spreadType) return;
    if (stripNullish) spreadType = host.getNonNullableType(spreadType);
    const v = host.findMutableVarianceViolation(spreadType, mt, excluded);
    if (v) emitVariance(sp, v);
  };

  const checkObjLitProperties = (
    props: readonly ts.ObjectLiteralElementLike[],
    mt: Type,
    inheritedExcluded?: ReadonlySet<string>,
  ): void => {
    // Track static property keys overwritten after each index so `{ ...src, xs: fresh }` ignores `src.xs`.
    const overwrittenAfter: Set<string>[] = Array.from({ length: props.length }, () => new Set<string>());
    const trailingKeys = new Set<string>(inheritedExcluded);
    for (let i = props.length - 1; i >= 0; i--) {
      overwrittenAfter[i] = new Set(trailingKeys);
      const p = props[i]!;
      if (p.kind === SyntaxKind.ShorthandPropertyAssignment) {
        const sp = p as ts.ShorthandPropertyAssignment;
        if (sp.name.kind === SyntaxKind.Identifier) trailingKeys.add((sp.name as ts.Identifier).text);
      } else if (p.kind === SyntaxKind.PropertyAssignment) {
        const key = getStaticObjectLitPropKey((p as ts.PropertyAssignment).name);
        if (key !== undefined) trailingKeys.add(key);
      } else if (
        p.kind === SyntaxKind.MethodDeclaration ||
        p.kind === SyntaxKind.GetAccessor ||
        p.kind === SyntaxKind.SetAccessor
      ) {
        const key = getStaticObjectLitPropKey(
          (p as ts.MethodDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration).name,
        );
        if (key !== undefined) trailingKeys.add(key);
      }
    }
    for (let i = 0; i < props.length; i++) {
      const prop = props[i]!;
      const excl = overwrittenAfter[i]!;
      if (prop.kind === SyntaxKind.PropertyAssignment) {
        const pa = prop as ts.PropertyAssignment;
        const staticKey = getStaticObjectLitPropKey(pa.name);
        if (staticKey !== undefined && excl.has(staticKey)) continue;
        for (const pt of getObjPropTargets(mt, pa.name)) {
          checkValueFlow(pa.initializer, pt);
        }
      } else if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
        const sp = prop as ts.ShorthandPropertyAssignment;
        if (sp.name.kind === SyntaxKind.Identifier) {
          const nameText = (sp.name as ts.Identifier).text;
          if (excl.has(nameText)) continue;
          const valType = typeOf(sp) ?? host.getTypeAtLocation(sp);
          if (valType) {
            for (const pt of host.getTargetPropertyTypes(mt, nameText)) {
              const v = host.findMutableVarianceViolation(valType, pt);
              if (v) {
                emitVariance(sp, v);
                break;
              }
            }
          }
        }
      } else if (prop.kind === SyntaxKind.MethodDeclaration) {
        const md = prop as ts.MethodDeclaration;
        const staticKey = getStaticObjectLitPropKey(md.name);
        if (staticKey !== undefined && excl.has(staticKey)) continue;
        const mdType = host.getTypeAtLocation(md);
        for (const pt of getObjPropTargets(mt, md.name)) {
          for (const ctxFn of host.getContextualFunctionTargets(pt, mdType)) {
            for (let k = 0; k < md.parameters.length; k++) {
              const p = md.parameters[k]!;
              if (!p.type) continue;
              const inlineParamType = host.getTypeFromTypeNode(p.type);
              const ctxParamType = k < ctxFn.params.length ? ctxFn.params[k] : ctxFn.restElem;
              if (inlineParamType && ctxParamType) {
                const v = host.findMutableVarianceViolation(ctxParamType, inlineParamType);
                if (v) emitVariance(p, v);
              }
            }
            if (ctxFn.returnType) {
              addExtraReturnTarget(
                md,
                isAsyncFn(md) ? host.unwrapPromiseType(ctxFn.returnType) : ctxFn.returnType,
              );
            }
          }
        }
      } else if (prop.kind === SyntaxKind.GetAccessor) {
        const ga = prop as ts.GetAccessorDeclaration;
        const staticKey = getStaticObjectLitPropKey(ga.name);
        if (staticKey !== undefined && excl.has(staticKey)) continue;
        for (const pt of getObjPropTargets(mt, ga.name)) {
          addExtraReturnTarget(ga, pt);
        }
      } else if (prop.kind === SyntaxKind.SpreadAssignment) {
        const sp = prop as ts.SpreadAssignment;
        checkObjSpreadExpr(sp, sp.expression, mt, excl);
      }
    }
  };

  const checkValueFlow = (
    expr: Node,
    targetType: Type,
    stripSourceNullish = false,
    unwrapSourcePromise = false,
  ): void => {
    if (!host.containsMutableArrayOrTuple(targetType)) return;
    const inner = unwrapParens(expr);

    if (inner.kind === SyntaxKind.SatisfiesExpression) {
      checkValueFlow(
        (inner as ts.SatisfiesExpression).expression,
        targetType,
        stripSourceNullish,
        unwrapSourcePromise,
      );
      return;
    }
    if (inner.kind === SyntaxKind.ConditionalExpression) {
      const c = inner as ts.ConditionalExpression;
      checkValueFlow(c.whenTrue, targetType, stripSourceNullish, unwrapSourcePromise);
      checkValueFlow(c.whenFalse, targetType, stripSourceNullish, unwrapSourcePromise);
      return;
    }
    if (inner.kind === SyntaxKind.BinaryExpression) {
      const b = inner as ts.BinaryExpression;
      if (b.operatorToken.kind === SyntaxKind.CommaToken) {
        checkValueFlow(b.right, targetType, stripSourceNullish, unwrapSourcePromise);
        return;
      }
      if (b.operatorToken.kind === SyntaxKind.QuestionQuestionToken) {
        checkValueFlow(b.left, targetType, true, unwrapSourcePromise);
        checkValueFlow(b.right, targetType, stripSourceNullish, unwrapSourcePromise);
        return;
      }
    }

    if (inner.kind === SyntaxKind.ArrayLiteralExpression) {
      const litType = typeOf(inner) ?? host.getTypeAtLocation(inner);
      const matchedTargets = litType
        ? host.getMatchingUnionTargets(litType, targetType)
        : [targetType];
      const flatEls = flattenFreshArrayElements((inner as ts.ArrayLiteralExpression).elements);
      let lastSpreadIdx = -1;
      for (let i = flatEls.length - 1; i >= 0; i--) {
        if (flatEls[i]!.kind === SyntaxKind.SpreadElement) {
          lastSpreadIdx = i;
          break;
        }
      }
      for (const mt of matchedTargets) {
        if (!host.containsMutableArrayOrTuple(mt)) continue;
        const tupleTrailing = host.getTupleTrailingCount(mt);
        const trailingNonSpread = lastSpreadIdx >= 0 ? flatEls.length - 1 - lastSpreadIdx : 0;
        const matchedTrailing =
          lastSpreadIdx >= 0 ? Math.min(trailingNonSpread, tupleTrailing) : 0;
        const mainEnd = flatEls.length - matchedTrailing;
        let idx = 0;
        let sawSpread = false;
        for (let i = 0; i < mainEnd; i++) {
          const el = flatEls[i]!;
          if (el.kind === SyntaxKind.OmittedExpression) {
            idx++;
            continue;
          }
          if (el.kind === SyntaxKind.SpreadElement) {
            const sp = el as ts.SpreadElement;
            const spreadType = host.getTypeAtLocation(sp.expression);
            if (spreadType) {
              const fixedLen = !sawSpread ? host.getFixedTupleLength(spreadType) : undefined;
              if (fixedLen !== undefined) {
                for (let k = 0; k < fixedLen; k++) {
                  const te = host.getTargetArrayElementTypes(mt, idx + k, false);
                  checkSpreadElemVariance(sp, te, spreadType, k, false);
                }
                idx += fixedLen;
                continue;
              }
              const te = host.getTargetArrayElementTypes(mt, idx, true, matchedTrailing);
              checkSpreadElemVariance(sp, te, spreadType, 0, true);
            }
            sawSpread = true;
            continue;
          }
          for (const te of host.getTargetArrayElementTypes(mt, idx, sawSpread, matchedTrailing)) {
            checkValueFlow(el, te);
          }
          idx++;
        }
        for (let k = 0; k < matchedTrailing; k++) {
          const el = flatEls[flatEls.length - 1 - k]!;
          if (el.kind === SyntaxKind.OmittedExpression) continue;
          for (const te of host.getTargetTrailingElementTypes(mt, k)) {
            checkValueFlow(el, te);
          }
        }
      }
      return;
    }

    if (inner.kind === SyntaxKind.ObjectLiteralExpression) {
      const litType = typeOf(inner) ?? host.getTypeAtLocation(inner);
      const matchedTargets = litType
        ? host.getMatchingUnionTargets(litType, targetType)
        : [targetType];
      const props = (inner as ts.ObjectLiteralExpression).properties;
      for (const mt of matchedTargets) {
        if (!host.containsMutableArrayOrTuple(mt)) continue;
        checkObjLitProperties(props, mt);
      }
      return;
    }

    if (inner.kind === SyntaxKind.ArrowFunction || inner.kind === SyntaxKind.FunctionExpression) {
      const fn = inner as ts.ArrowFunction | ts.FunctionExpression;
      const fnType = typeOf(fn) ?? host.getTypeAtLocation(fn);
      const fnIsAsync = isAsyncFn(fn);
      for (const ctxFn of host.getContextualFunctionTargets(targetType, fnType)) {
        for (let i = 0; i < fn.parameters.length; i++) {
          const p = fn.parameters[i]!;
          if (!p.type) continue;
          const inlineParamType = host.getTypeFromTypeNode(p.type);
          const ctxParamType = i < ctxFn.params.length ? ctxFn.params[i] : ctxFn.restElem;
          if (inlineParamType && ctxParamType) {
            // Contravariant parameter position: caller supplies `ctxParamType` into `inlineParamType`.
            const v = host.findMutableVarianceViolation(ctxParamType, inlineParamType);
            if (v) emitVariance(p, v);
          }
        }
        if (ctxFn.returnType) {
          const effRet = fnIsAsync ? host.unwrapPromiseType(ctxFn.returnType) : ctxFn.returnType;
          if (
            inner.kind === SyntaxKind.ArrowFunction &&
            (fn as ts.ArrowFunction).body.kind !== SyntaxKind.Block
          ) {
            checkValueFlow((fn as ts.ArrowFunction).body, effRet, false, fnIsAsync);
          } else {
            addExtraReturnTarget(fn, effRet);
          }
        }
      }
      return;
    }

    if (inner.kind === SyntaxKind.CallExpression || inner.kind === SyntaxKind.NewExpression) {
      const callOrNew = inner as ts.CallExpression | ts.NewExpression;
      const args = callOrNew.arguments;
      if (args && args.length === 1 && args[0]!.kind !== SyntaxKind.SpreadElement) {
        const freshBuiltin = host.getFreshBuiltinContainerTarget(
          callOrNew,
          targetType,
          unwrapSourcePromise,
        );
        if (freshBuiltin) {
          const arg0 = unwrapParens(args[0]!);
          if (freshBuiltin.kind === "promise") {
            checkValueFlow(arg0, freshBuiltin.target, false, true);
            return;
          }
          if (freshBuiltin.kind === "set" && arg0.kind === SyntaxKind.ArrayLiteralExpression) {
            for (const el of flattenFreshArrayElements(
              (arg0 as ts.ArrayLiteralExpression).elements,
            )) {
              if (el.kind === SyntaxKind.OmittedExpression) continue;
              if (el.kind === SyntaxKind.SpreadElement) {
                const sp = el as ts.SpreadElement;
                const st = host.getTypeAtLocation(sp.expression);
                if (st) checkSpreadElemVariance(sp, [freshBuiltin.elemTarget], st, 0, true);
              } else {
                checkValueFlow(el, freshBuiltin.elemTarget);
              }
            }
            return;
          }
          if (freshBuiltin.kind === "map" && arg0.kind === SyntaxKind.ArrayLiteralExpression) {
            const entries = flattenFreshArrayElements(
              (arg0 as ts.ArrayLiteralExpression).elements,
            );
            let allTupleLiterals = true;
            for (const ent of entries) {
              const innerEnt = unwrapParens(ent);
              if (innerEnt.kind !== SyntaxKind.ArrayLiteralExpression) {
                allTupleLiterals = false;
                break;
              }
              const pair = (innerEnt as ts.ArrayLiteralExpression).elements;
              if (pair.some((p) => p.kind === SyntaxKind.SpreadElement)) {
                allTupleLiterals = false;
                break;
              }
              if (pair[0] && freshBuiltin.keyTarget) checkValueFlow(pair[0], freshBuiltin.keyTarget);
              if (pair[1] && freshBuiltin.valTarget) checkValueFlow(pair[1], freshBuiltin.valTarget);
            }
            if (allTupleLiterals) return;
          }
        }
      }
    }

    let srcType = typeOf(inner) ?? host.getTypeAtLocation(inner);
    if (!srcType) return;
    if (stripSourceNullish) srcType = host.getNonNullableType(srcType);
    const candidates = unwrapSourcePromise ? host.unwrapAwaitedTypes(srcType) : [srcType];
    for (const cand of candidates) {
      const violation = host.findMutableVarianceViolation(cand, targetType);
      if (violation) {
        emitVariance(inner, violation);
        return;
      }
    }
  };

  for (const item of varianceExprTargetChecks) {
    const targetType = host.getTypeFromTypeNode(item.targetTypeNode);
    if (targetType) checkValueFlow(item.expr, targetType);
  }

  for (const item of varianceNodeTargetChecks) {
    const targetType = typeOf(item.targetNode) ?? host.getTypeAtLocation(item.targetNode);
    if (targetType) checkValueFlow(item.expr, targetType);
  }

  for (const item of varianceLhsAssignChecks) {
    const targetType = host.getDeclaredTargetType(item.lhs);
    if (targetType) checkValueFlow(item.rhs, targetType);
  }

  const checkDestructAssignVariance = (
    lhsNode: Node,
    rhsType: Type | undefined,
    rhsExpr?: Node,
  ): void => {
    const inner = unwrapParens(lhsNode);
    if (
      inner.kind === SyntaxKind.BinaryExpression &&
      (inner as ts.BinaryExpression).operatorToken.kind === SyntaxKind.EqualsToken
    ) {
      const b = inner as ts.BinaryExpression;
      checkDestructAssignVariance(b.left, rhsType, rhsExpr);
      const defTarget = host.getDeclaredTargetType(b.left);
      if (defTarget) checkValueFlow(b.right, defTarget);
      return;
    }
    if (inner.kind === SyntaxKind.ObjectLiteralExpression) {
      const objProps = (inner as ts.ObjectLiteralExpression).properties;
      const destructuredKeys = new Set<string>();
      for (const prop of objProps) {
        if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
          const sp = prop as ts.ShorthandPropertyAssignment;
          if (sp.name.kind === SyntaxKind.Identifier) {
            destructuredKeys.add((sp.name as ts.Identifier).text);
          }
        } else if (prop.kind === SyntaxKind.PropertyAssignment) {
          const key = getStaticObjectLitPropKey((prop as ts.PropertyAssignment).name);
          if (key !== undefined) destructuredKeys.add(key);
        }
      }
      for (const prop of objProps) {
        if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
          const sp = prop as ts.ShorthandPropertyAssignment;
          const targetSym = host.getShorthandValueSymbol(sp);
          const targetType = targetSym ? host.getDeclaredSymbolType(targetSym) : undefined;
          if (targetType && sp.objectAssignmentInitializer) {
            checkValueFlow(sp.objectAssignmentInitializer, targetType);
          }
          if (targetType && rhsType && sp.name.kind === SyntaxKind.Identifier) {
            for (const propType of host.getTargetPropertyTypes(
              rhsType,
              (sp.name as ts.Identifier).text,
            )) {
              const v = host.findMutableVarianceViolation(propType, targetType);
              if (v) {
                emitVariance(sp, v);
                break;
              }
            }
          }
        } else if (prop.kind === SyntaxKind.PropertyAssignment) {
          const pa = prop as ts.PropertyAssignment;
          if (!rhsType) {
            checkDestructAssignVariance(pa.initializer, undefined);
            continue;
          }
          const propTypes = getObjPropTargets(rhsType, pa.name);
          if (propTypes.length === 0) {
            checkDestructAssignVariance(pa.initializer, undefined);
          } else {
            for (const pt of propTypes) {
              checkDestructAssignVariance(pa.initializer, pt);
            }
          }
        } else if (prop.kind === SyntaxKind.SpreadAssignment && rhsType) {
          const sp = prop as ts.SpreadAssignment;
          const restExpr = unwrapParens(sp.expression);
          const restTarget = host.getDeclaredTargetType(restExpr);
          if (restTarget && host.containsMutableArrayOrTuple(restTarget)) {
            const v = host.findMutableVarianceViolation(rhsType, restTarget, destructuredKeys);
            if (v) emitVariance(restExpr, v);
          }
        }
      }
      return;
    }
    if (inner.kind === SyntaxKind.ArrayLiteralExpression) {
      const rhsArr =
        rhsExpr && unwrapParens(rhsExpr).kind === SyntaxKind.ArrayLiteralExpression
          ? (unwrapParens(rhsExpr) as ts.ArrayLiteralExpression)
          : undefined;
      const els = (inner as ts.ArrayLiteralExpression).elements;
      for (let i = 0; i < els.length; i++) {
        const el = els[i]!;
        if (el.kind === SyntaxKind.OmittedExpression) continue;
        if (el.kind === SyntaxKind.SpreadElement) {
          if (rhsType) {
            const spExpr = unwrapParens((el as ts.SpreadElement).expression);
            if (spExpr.kind === SyntaxKind.ArrayLiteralExpression) {
              const nestedEls = (spExpr as ts.ArrayLiteralExpression).elements;
              for (let j = 0; j < nestedEls.length; j++) {
                const nel = nestedEls[j]!;
                if (nel.kind === SyntaxKind.OmittedExpression) continue;
                for (const sElem of host.getIterableElementTypes(rhsType, i + j, nel.kind === SyntaxKind.SpreadElement)) {
                  checkDestructAssignVariance(nel, sElem);
                }
              }
              continue;
            }
            if (spExpr.kind === SyntaxKind.ObjectLiteralExpression) {
              for (const nProp of (spExpr as ts.ObjectLiteralExpression).properties) {
                if (nProp.kind === SyntaxKind.PropertyAssignment) {
                  const pa = nProp as ts.PropertyAssignment;
                  const k = getStaticObjectLitPropKey(pa.name);
                  const numK = k !== undefined ? Number(k) : NaN;
                  if (Number.isInteger(numK) && numK >= 0) {
                    for (const sElem of host.getIterableElementTypes(rhsType, i + numK, false)) {
                      checkDestructAssignVariance(pa.initializer, sElem);
                    }
                  }
                }
              }
              continue;
            }
            const restTargetType = host.getDeclaredTargetType(spExpr);
            if (restTargetType && host.containsMutableArrayOrTuple(restTargetType)) {
              const targetElems = host.getTargetArrayElementTypes(restTargetType, 0, true);
              for (const sElem of host.getIterableElementTypes(rhsType, i, true)) {
                for (const te of targetElems) {
                  const v = host.findMutableVarianceViolation(sElem, te);
                  if (v) {
                    emitVariance(spExpr, v);
                    break;
                  }
                }
              }
            }
          }
          continue;
        }
        const matchedRhsEl =
          rhsArr &&
          i < rhsArr.elements.length &&
          !rhsArr.elements.slice(0, i + 1).some((re) => re.kind === SyntaxKind.SpreadElement)
            ? rhsArr.elements[i]
            : undefined;
        if (matchedRhsEl && matchedRhsEl.kind !== SyntaxKind.OmittedExpression) {
          const elInner = unwrapParens(el);
          if (
            elInner.kind !== SyntaxKind.ObjectLiteralExpression &&
            elInner.kind !== SyntaxKind.ArrayLiteralExpression &&
            !(
              elInner.kind === SyntaxKind.BinaryExpression &&
              (elInner as ts.BinaryExpression).operatorToken.kind === SyntaxKind.EqualsToken
            )
          ) {
            const targetType = host.getDeclaredTargetType(elInner);
            if (targetType) checkValueFlow(matchedRhsEl, targetType);
            continue;
          }
          checkDestructAssignVariance(el, host.getTypeAtLocation(matchedRhsEl), matchedRhsEl);
          continue;
        }
        if (rhsType) {
          for (const elemType of host.getIterableElementTypes(rhsType, i, false)) {
            checkDestructAssignVariance(el, elemType);
          }
        }
      }
      return;
    }
    if (!rhsType) return;
    const targetType = host.getDeclaredTargetType(inner);
    if (!targetType) return;
    const v = host.findMutableVarianceViolation(rhsType, targetType);
    if (v) emitVariance(inner, v);
  };

  for (const item of varianceDestructAssignChecks) {
    checkDestructAssignVariance(item.lhs, typeOf(item.rhs) ?? host.getTypeAtLocation(item.rhs), item.rhs);
  }

  for (const item of varianceForOfChecks) {
    const iterType = typeOf(item.expr) ?? host.getTypeAtLocation(item.expr);
    if (!iterType) continue;
    const elems = item.isAwait
      ? host.getAsyncIterableElementTypes(iterType)
      : host.getIterableElementTypes(iterType, 0, true);
    for (const elemType of elems) {
      checkDestructAssignVariance(item.lhs, elemType);
    }
  }

  for (const call of varianceCallChecks) {
    if (call.kind === SyntaxKind.CallExpression) {
      const innerCallee = unwrapParens(call.expression);
      if (
        innerCallee.kind === SyntaxKind.PropertyAccessExpression ||
        innerCallee.kind === SyntaxKind.ElementAccessExpression
      ) {
        const thisTarget = host.getCallThisTarget(call);
        if (thisTarget) {
          checkValueFlow(
            (innerCallee as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression,
            thisTarget,
          );
        }
      }
    }
    const args = call.arguments;
    if (!args || args.length === 0) continue;
    const targets = host.getCallArgumentTargets(call, args);
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      const t = targets[i];
      if (!t) continue;
      if (t.kind === "normal") {
        checkValueFlow(arg, t.target);
      } else if (t.kind === "spread-rest") {
        const sp = arg as ts.SpreadElement;
        const spreadType = host.getTypeAtLocation(sp.expression);
        if (spreadType && host.containsMutableArrayOrTuple(t.elemTarget)) {
          checkSpreadElemVariance(sp, [t.elemTarget], spreadType, 0, true);
        }
      } else if (t.kind === "spread-fixed") {
        const sp = arg as ts.SpreadElement;
        const spreadType = host.getTypeAtLocation(sp.expression);
        if (spreadType) {
          for (let k = 0; k < t.elemTargets.length; k++) {
            const te = t.elemTargets[k];
            if (te && host.containsMutableArrayOrTuple(te)) {
              checkSpreadElemVariance(sp, [te], spreadType, k, false);
            }
          }
        }
      }
    }
    for (const cc of host.getCallConstraintChecks(call, args)) {
      const arg = args[cc.argIndex];
      if (!arg) continue;
      if (cc.kind === "direct") {
        checkValueFlow(arg, cc.target);
      } else if (cc.kind === "prop") {
        const innerArg = unwrapParens(arg);
        if (innerArg.kind === SyntaxKind.ObjectLiteralExpression) {
          let matchedProp = false;
          for (const p of (innerArg as ts.ObjectLiteralExpression).properties) {
            if (p.kind === SyntaxKind.PropertyAssignment) {
              const pa = p as ts.PropertyAssignment;
              if (getStaticObjectLitPropKey(pa.name) === cc.propName) {
                checkValueFlow(pa.initializer, cc.target);
                matchedProp = true;
              }
            } else if (
              p.kind === SyntaxKind.ShorthandPropertyAssignment &&
              (p as ts.ShorthandPropertyAssignment).name.kind === SyntaxKind.Identifier &&
              ((p as ts.ShorthandPropertyAssignment).name as ts.Identifier).text === cc.propName
            ) {
              const vt = typeOf(p) ?? host.getTypeAtLocation(p);
              if (vt) {
                const v = host.findMutableVarianceViolation(vt, cc.target);
                if (v) emitVariance(p, v);
              }
              matchedProp = true;
            }
          }
          if (!matchedProp) {
            const at = host.getTypeAtLocation(innerArg);
            if (at) {
              for (const pt of host.getTargetPropertyTypes(at, cc.propName)) {
                const v = host.findMutableVarianceViolation(pt, cc.target);
                if (v) emitVariance(innerArg, v);
              }
            }
          }
        } else {
          const at = host.getTypeAtLocation(innerArg);
          if (at) {
            for (const pt of host.getTargetPropertyTypes(at, cc.propName)) {
              const v = host.findMutableVarianceViolation(pt, cc.target);
              if (v) emitVariance(innerArg, v);
            }
          }
        }
      } else {
        emitVariance(arg, cc.violation);
      }
    }
  }

  for (const tpl of varianceTaggedTemplateChecks) {
    if (tpl.template.kind !== SyntaxKind.TemplateExpression) continue;
    const spans = (tpl.template as ts.TemplateExpression).templateSpans;
    const fakeArgs: Node[] = [tpl.template, ...spans.map((s) => s.expression)];
    const targets = host.getCallArgumentTargets(tpl, fakeArgs);
    for (let i = 0; i < spans.length; i++) {
      const t = targets[i + 1];
      if (t?.kind === "normal") {
        checkValueFlow(spans[i]!.expression, t.target);
      }
    }
  }

  for (const cls of varianceClassHeritageChecks) {
    const baseTypes = host.getClassBaseTypes(cls).filter((bt) => host.containsMutableArrayOrTuple(bt));
    if (baseTypes.length === 0) continue;
    const checkOverride = (
      reportNode: Node,
      memberName: string,
      derivedType: Type | undefined,
      isSetter = false,
    ): void => {
      if (!derivedType) return;
      for (const bt of baseTypes) {
        const baseProp = host.getPropertyOfType(bt, memberName);
        if (!baseProp) continue;
        const baseType = host.getDeclaredSymbolType(baseProp);
        if (!baseType || !host.containsMutableArrayOrTuple(baseType)) continue;
        const v = isSetter
          ? host.findMutableVarianceViolation(baseType, derivedType)
          : host.findMutableVarianceViolation(derivedType, baseType);
        if (v) {
          emitVariance(reportNode, v);
          return;
        }
      }
    };
    for (const member of cls.members) {
      if (member.kind === SyntaxKind.Constructor) {
        const ctor = member as ts.ConstructorDeclaration;
        for (const p of ctor.parameters) {
          const isParamProp = !!p.modifiers?.some(
            (m) =>
              m.kind === SyntaxKind.PublicKeyword ||
              m.kind === SyntaxKind.ProtectedKeyword ||
              m.kind === SyntaxKind.PrivateKeyword ||
              m.kind === SyntaxKind.ReadonlyKeyword,
          );
          if (!isParamProp || p.name.kind !== SyntaxKind.Identifier) continue;
          checkOverride(p, (p.name as ts.Identifier).text, host.getTypeAtLocation(p));
        }
        continue;
      }
      const isStatic = !!(
        member as { readonly modifiers?: readonly ts.ModifierLike[] }
      ).modifiers?.some((m) => m.kind === SyntaxKind.StaticKeyword);
      if (isStatic) continue;
      if (member.kind === SyntaxKind.PropertyDeclaration) {
        const pd = member as ts.PropertyDeclaration;
        const key = getStaticObjectLitPropKey(pd.name);
        if (key !== undefined) checkOverride(pd, key, host.getTypeAtLocation(pd));
      } else if (member.kind === SyntaxKind.MethodDeclaration) {
        const md = member as ts.MethodDeclaration;
        const key = getStaticObjectLitPropKey(md.name);
        if (key !== undefined) checkOverride(md, key, host.getTypeAtLocation(md));
      } else if (member.kind === SyntaxKind.GetAccessor) {
        const ga = member as ts.GetAccessorDeclaration;
        const key = getStaticObjectLitPropKey(ga.name);
        if (key !== undefined) checkOverride(ga, key, host.getTypeAtLocation(ga));
      } else if (member.kind === SyntaxKind.SetAccessor) {
        const sa = member as ts.SetAccessorDeclaration;
        const key = getStaticObjectLitPropKey(sa.name);
        const param = sa.parameters[0];
        if (key !== undefined && param) {
          checkOverride(sa, key, host.getTypeAtLocation(param), true);
        }
      }
    }
  }

  const returnTargetCache = new Map<ts.FunctionLikeDeclaration, Type | null>();
  for (const item of varianceReturnChecks) {
    let target = returnTargetCache.get(item.fn);
    if (target === undefined) {
      target = host.getFunctionReturnTarget(item.fn, item.isAsync) ?? null;
      returnTargetCache.set(item.fn, target);
    }
    if (target) checkValueFlow(item.expr, target, false, item.isAsync);
    for (const extraTarget of extraReturnTargets.get(item.fn) ?? []) {
      checkValueFlow(item.expr, extraTarget, false, item.isAsync);
    }
  }

  const yieldTargetCache = new Map<ts.FunctionLikeDeclaration, Type | null>();
  for (const item of varianceYieldChecks) {
    let target = yieldTargetCache.get(item.fn);
    if (target === undefined) {
      target = host.getGeneratorYieldTarget(item.fn) ?? null;
      yieldTargetCache.set(item.fn, target);
    }
    if (!target || !host.containsMutableArrayOrTuple(target)) continue;
    if (item.isStar) {
      const srcType = host.getTypeAtLocation(item.expr);
      if (srcType) {
        const elems = item.isAsync
          ? host.getAsyncIterableElementTypes(srcType)
          : host.getIterableElementTypes(srcType, 0, true);
        for (const sElem of elems) {
          const v = host.findMutableVarianceViolation(sElem, target);
          if (v) {
            emitVariance(item.expr, v);
            break;
          }
        }
      }
    } else {
      checkValueFlow(item.expr, target, false, item.isAsync);
    }
  }

  out.sort(
    (a, b) =>
      a.range.start.line - b.range.start.line ||
      a.range.start.col - b.range.start.col ||
      a.code.localeCompare(b.code),
  );

  return {
    diagnostics: out,
    timing: {
      startupMs: host.timings.startupMs,
      snapshotMs: host.timings.snapshotMs,
      semanticMs,
      batchTypesMs,
      batchSymbolsMs,
      typeNodeCount: typeNodes.length,
      symbolNodeCount: symbolNodes.length,
    },
  };
}

export function checkFiles(
  filePaths: readonly string[],
  opts?: CheckOptions,
): { diagnostics: Diagnostic[]; results: OverlayResult[] } {
  const ownSession = opts?.session === undefined;
  const session = opts?.session ?? createTsSession();
  try {
    const absFiles = filePaths.map((f) => resolve(f));
    const opened = session.openForFiles(absFiles, opts?.tsconfigPath);
    const results: OverlayResult[] = [];
    const allDiags: Diagnostic[] = [...opened.configDiagnostics];
    for (const absFile of absFiles) {
      const host = opened.hostsByFile.get(absFile)!;
      const res = checkLoadedSourceFile(host, absFile);
      results.push(res);
      allDiags.push(...res.diagnostics);
    }
    return { diagnostics: allDiags, results };
  } finally {
    if (ownSession) session.close();
  }
}

export function checkFile(filePath: string, opts?: CheckOptions): OverlayResult {
  const { diagnostics, results } = checkFiles([filePath], opts);
  const first = results[0]!;
  return { diagnostics, timing: first.timing };
}

export function checkTriadProject(tsconfigPath: string, filePath: string): OverlayResult {
  return checkFile(filePath, { tsconfigPath });
}
