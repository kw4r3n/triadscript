// Shared AST classification, span/position, directive, and destructuring helpers for overlay and query.
import { basename } from "node:path";
import type { Fix, Range } from "./diagnostics.ts";
import {
  NodeFlags,
  SyntaxKind,
  type Node,
  type SourceFile,
  type TsProjectHost,
  type TsSymbol,
  type ts,
} from "./ts-host.ts";

export function isTriadTsFile(filePath: string): boolean {
  const base = basename(filePath);
  const lower = base.toLowerCase();
  return base.length > 3 && base.endsWith(".ts") && !lower.endsWith(".d.ts");
}

export function isCDeclFile(filePath: string): boolean {
  const lower = basename(filePath).toLowerCase();
  return lower.length > 7 && lower.endsWith(".c.d.ts");
}

export type EmitFn = (
  code: string,
  start: number,
  end: number,
  message: string,
  data?: Record<string, unknown>,
  fixes?: Fix[],
) => void;

export type EmitNodeFn = (
  code: string,
  node: Node,
  message: string,
  data?: Record<string, unknown>,
  fixes?: Fix[],
) => void;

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

export const BANNED_AMBIENT_MEMBERS = new Map<string, Set<string>>([
  ["Math", new Set(["random"])],
  ["JSON", new Set(["parse"])],
]);

export const BANNED_MEMBER_NAMES = new Set(["random", "parse"]);

export const CORE_PRIMITIVE_NAMES = new Set(["requires", "ensures", "invariant", "test", "panic"]);

export const HOST_CAPABILITY_MARKERS = new Set([
  "__triadAlloc",
  "__triadFfi",
  "__triadJs",
  "__triadSpawn",
]);

export const CORE_INTERNAL_MARKERS = new Set([
  ...HOST_CAPABILITY_MARKERS,
  "__triadOwnedStruct",
  "__triadHandle",
  "__triadArenaBuf",
  "__triadArenaMark",
  "__triadCType",
  "__triadCStruct",
  "__triadConstPtr",
  "__triadPtr",
  "__triadCHandle",
  "__triadResource",
  "__triadRingTx",
  "__triadRingRx",
  "__triadPort",
  "__triadRtAudioBox",
  "__triadRtAudioKernel",
  "__triadPackedHandle",
  "__triadPackedPort",
]);

export const CAP_MINTER_NAMES = new Set(["createHostAlloc", "createHostFfi", "createHostJs", "createFakeSpawn"]);

export const ALL_ASSIGNMENT_OPS = new Set<SyntaxKind>([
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

export const SUPPRESSED_AMBIENT_TS_CODES = new Set([2304, 2552, 2580, 2583, 2584, 2591]);

export const IMPLICIT_ANY_TS_CODES = new Set([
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

export const TYPE_ONLY_NODE_KINDS = new Set<SyntaxKind>([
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

export function posOf(sf: SourceFile, offset: number): { line: number; col: number } {
  const lc = sf.getLineAndCharacterOfPosition(offset);
  return { line: lc.line + 1, col: lc.character + 1 };
}

export function rangeOfOffsets(sf: SourceFile, start: number, end: number): Range {
  return { start: posOf(sf, start), end: posOf(sf, end) };
}

export function rangeOfNode(sf: SourceFile, node: Node): Range {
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

export function isUnsafeDirective(stmt: ts.Statement): boolean {
  if (stmt.kind !== SyntaxKind.ExpressionStatement) return false;
  const expr = (stmt as ts.ExpressionStatement).expression;
  return expr.kind === SyntaxKind.StringLiteral && (expr as ts.StringLiteral).text === "use unsafe";
}

export interface LeadingDirectives {
  readonly layer?: Layer;
  readonly layerStmt?: ts.Statement;
  readonly unsafeStmt?: ts.Statement;
  readonly duplicateLayerStmts: readonly ts.Statement[];
  readonly duplicateUnsafeStmts: readonly ts.Statement[];
}

export function scanLeadingDirectives(statements: readonly ts.Statement[]): LeadingDirectives {
  let layer: Layer | undefined;
  let layerStmt: ts.Statement | undefined;
  let unsafeStmt: ts.Statement | undefined;
  const duplicateLayerStmts: ts.Statement[] = [];
  const duplicateUnsafeStmts: ts.Statement[] = [];
  for (const stmt of statements) {
    if (
      stmt.kind !== SyntaxKind.ExpressionStatement ||
      (stmt as ts.ExpressionStatement).expression.kind !== SyntaxKind.StringLiteral
    ) {
      break;
    }
    const dir = directiveKind(stmt);
    if (dir !== undefined) {
      if (layer === undefined) {
        layer = dir;
        layerStmt = stmt;
      } else {
        duplicateLayerStmts.push(stmt);
      }
      continue;
    }
    if (isUnsafeDirective(stmt)) {
      if (unsafeStmt === undefined) {
        unsafeStmt = stmt;
      } else {
        duplicateUnsafeStmts.push(stmt);
      }
    }
  }
  return {
    ...(layer !== undefined ? { layer } : {}),
    ...(layerStmt !== undefined ? { layerStmt } : {}),
    ...(unsafeStmt !== undefined ? { unsafeStmt } : {}),
    duplicateLayerStmts,
    duplicateUnsafeStmts,
  };
}

export function scanLeadingLayerDirective(
  statements: readonly ts.Statement[],
): { readonly layer: Layer; readonly stmt: ts.Statement } | undefined {
  const d = scanLeadingDirectives(statements);
  return d.layer !== undefined && d.layerStmt !== undefined
    ? { layer: d.layer, stmt: d.layerStmt }
    : undefined;
}

export function isAsConst(node: ts.AsExpression): boolean {
  const ty = node.type;
  if (ty.kind === SyntaxKind.TypeReference) {
    const tr = ty as ts.TypeReferenceNode;
    return tr.typeName.kind === SyntaxKind.Identifier && (tr.typeName as ts.Identifier).text === "const";
  }
  return false;
}

export function unwrapParens(node: Node): Node {
  let cur = node;
  while (cur.kind === SyntaxKind.ParenthesizedExpression) {
    cur = (cur as ts.ParenthesizedExpression).expression;
  }
  return cur;
}

export function unwrapParentParens(node: Node): Node {
  let cur = node;
  while (cur.parent?.kind === SyntaxKind.ParenthesizedExpression) {
    cur = cur.parent;
  }
  return cur;
}

export function unwrapConstExpr(node: Node): Node {
  let cur = unwrapParens(node);
  while (cur.kind === SyntaxKind.AsExpression && isAsConst(cur as ts.AsExpression)) {
    cur = unwrapParens((cur as ts.AsExpression).expression);
  }
  return cur;
}

/** Unwraps expression wrappers that preserve runtime value identity (`(...)`, `satisfies`, `as`, `<T>`, `!`). */
export function unwrapTransparentExpr(node: Node): Node {
  let cur = node;
  while (true) {
    if (cur.kind === SyntaxKind.ParenthesizedExpression) {
      cur = (cur as ts.ParenthesizedExpression).expression;
    } else if (cur.kind === SyntaxKind.SatisfiesExpression) {
      cur = (cur as ts.SatisfiesExpression).expression;
    } else if (cur.kind === SyntaxKind.AsExpression) {
      cur = (cur as ts.AsExpression).expression;
    } else if (cur.kind === SyntaxKind.TypeAssertionExpression) {
      cur = (cur as ts.TypeAssertion).expression;
    } else if (cur.kind === SyntaxKind.NonNullExpression) {
      cur = (cur as ts.NonNullExpression).expression;
    } else {
      return cur;
    }
  }
}

/** Returns a single static string key or resolved string-literal type key from `expr`, or `undefined`. */
export function getSingleStringLiteralKey(host: TsProjectHost, expr: Node): string | undefined {
  const lit = getStaticStringLiteral(expr);
  if (lit !== undefined) return lit;
  const ty = host.getTypeAtLocation(unwrapParens(expr));
  return ty?.isStringLiteralType() ? ty.value : undefined;
}

/** Returns the property key of `propName` from syntax or a computed expression's resolved string-literal type. */
export function getResolvedPropertyNameKey(
  host: TsProjectHost,
  propName: ts.PropertyName,
): string | undefined {
  const k = getStaticObjectLitPropKey(propName);
  if (k !== undefined) return k;
  if (propName.kind === SyntaxKind.ComputedPropertyName) {
    return getSingleStringLiteralKey(host, (propName as ts.ComputedPropertyName).expression);
  }
  return undefined;
}

/** Extracts static/literal member keys (`a.b`, `a["b"]`, `a[k]`) on an expression after unwrapping transparent assertions. */
export function extractMemberKeys(
  host: TsProjectHost,
  node: Node,
  allowOptional = false,
): { readonly base: Node; readonly keys: readonly string[]; readonly keyNode: Node } | undefined {
  const inner = unwrapTransparentExpr(node);
  if (inner.kind === SyntaxKind.PropertyAccessExpression) {
    const pa = inner as ts.PropertyAccessExpression;
    if (!allowOptional && pa.questionDotToken) return undefined;
    return { base: pa.expression, keys: [pa.name.text], keyNode: pa.name };
  }
  if (inner.kind === SyntaxKind.ElementAccessExpression) {
    const ea = inner as ts.ElementAccessExpression;
    if (!allowOptional && ea.questionDotToken) return undefined;
    const keys = extractStringLiteralKeys(host, ea.argumentExpression);
    if (!keys) return undefined;
    return { base: ea.expression, keys, keyNode: ea.argumentExpression };
  }
  return undefined;
}

/** Extracts a single unambiguous static/literal member key (`a.b` or `a["b"]`), returning `undefined` on unions. */
export function extractSingleMemberKey(
  host: TsProjectHost,
  node: Node,
  allowOptional = false,
): { readonly base: Node; readonly key: string; readonly keyNode: Node } | undefined {
  const mem = extractMemberKeys(host, node, allowOptional);
  if (!mem || mem.keys.length !== 1) return undefined;
  return { base: mem.base, key: mem.keys[0]!, keyNode: mem.keyNode };
}

export function extractStringLiteralKeys(
  host: TsProjectHost,
  expr: Node,
): readonly string[] | undefined {
  const lit = getStaticStringLiteral(expr);
  if (lit !== undefined) return [lit];
  const ty = host.getTypeAtLocation(unwrapParens(expr));
  if (!ty) return undefined;
  if (ty.isStringLiteralType()) return [ty.value];
  if (ty.isUnionType()) {
    const members = ty.getTypes() ?? [];
    if (members.length > 0 && members.every((m) => m.isStringLiteralType())) {
      return members.map((m) => m.value);
    }
  }
  return undefined;
}

export function isTopLevelCoreExport(host: TsProjectHost, sym: TsSymbol): boolean {
  return sym.declarations.some((d) => {
    if (!host.isTriadCorePath(d.path)) return false;
    const node = d.resolve();
    if (!node) return false;
    if (node.parent?.kind === SyntaxKind.SourceFile) return true;
    if (
      node.kind === SyntaxKind.VariableDeclaration &&
      node.parent?.kind === SyntaxKind.VariableDeclarationList &&
      node.parent.parent?.kind === SyntaxKind.VariableStatement &&
      node.parent.parent.parent?.kind === SyntaxKind.SourceFile
    ) {
      return true;
    }
    return false;
  });
}

export function getCoreTypeAliasName(
  host: TsProjectHost,
  tn: ts.TypeNode | undefined,
  seen = new Set<number>(),
): string | undefined {
  if (!tn) return undefined;
  let cur: ts.TypeNode = tn;
  while (cur.kind === SyntaxKind.ParenthesizedType) {
    cur = (cur as ts.ParenthesizedTypeNode).type;
  }
  if (cur.kind !== SyntaxKind.TypeReference) return undefined;
  const tr = cur as ts.TypeReferenceNode;
  const loc =
    tr.typeName.kind === SyntaxKind.QualifiedName
      ? (tr.typeName as ts.QualifiedName).right
      : tr.typeName;
  const rawSym = host.getSymbolAtLocation(loc);
  const sym = rawSym ? host.resolveAliased(rawSym) : undefined;
  if (!sym) return undefined;
  if (isTopLevelCoreExport(host, sym)) return sym.name;
  if (seen.has(sym.id)) return undefined;
  seen.add(sym.id);
  for (const dh of sym.declarations) {
    const d = dh.resolve();
    if (d?.kind === SyntaxKind.TypeAliasDeclaration) {
      const hit = getCoreTypeAliasName(host, (d as ts.TypeAliasDeclaration).type, seen);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

export function borrowModeFromTypeNode(
  host: TsProjectHost,
  tn: ts.TypeNode | undefined,
): "ref" | "mut" | undefined {
  const name = getCoreTypeAliasName(host, tn);
  if (name === "Ref") return "ref";
  if (name === "Mut") return "mut";
  return undefined;
}

export function unwrapTrailingExpr(expr: Node): Node {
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

export function isAssignmentExpr(node: Node): boolean {
  if (node.kind !== SyntaxKind.BinaryExpression) return false;
  const op = (node as ts.BinaryExpression).operatorToken.kind;
  return (
    op === SyntaxKind.EqualsToken ||
    op === SyntaxKind.QuestionQuestionEqualsToken ||
    op === SyntaxKind.BarBarEqualsToken ||
    op === SyntaxKind.AmpersandAmpersandEqualsToken
  );
}

export function isAccessBase(node: Node): boolean {
  const cur = unwrapParentParens(node);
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

export function isCallCallee(node: Node): boolean {
  const cur = unwrapParentParens(node);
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

export function isPropertyAccessBase(node: Node): boolean {
  const cur = unwrapParentParens(node);
  const p = cur.parent;
  return p?.kind === SyntaxKind.PropertyAccessExpression && (p as ts.PropertyAccessExpression).expression === cur;
}

export function getStaticStringLiteral(node: Node): string | undefined {
  const inner = unwrapParens(node);
  if (
    inner.kind === SyntaxKind.StringLiteral ||
    inner.kind === SyntaxKind.NoSubstitutionTemplateLiteral
  ) {
    return (inner as ts.StringLiteral | ts.NoSubstitutionTemplateLiteral).text;
  }
  return undefined;
}

export function isPlainObjectBindingSource(node: Node): boolean {
  const cur = unwrapParentParens(node);
  const p = cur.parent;
  if (
    p?.kind !== SyntaxKind.VariableDeclaration ||
    (p as ts.VariableDeclaration).initializer !== cur ||
    (p as ts.VariableDeclaration).name.kind !== SyntaxKind.ObjectBindingPattern
  ) {
    return false;
  }
  return !(p as ts.VariableDeclaration & { readonly name: ts.ObjectBindingPattern }).name.elements.some(
    (el) =>
      el.dotDotDotToken !== undefined ||
      (el.propertyName !== undefined && getStaticObjectLitPropKey(el.propertyName) === undefined),
  );
}

function isStandaloneExprStmt(node: Node): boolean {
  return unwrapParentParens(node).parent?.kind === SyntaxKind.ExpressionStatement;
}

export function isObjectDestructSource(node: Node): boolean {
  const cur = unwrapParentParens(node);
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
    (isStandaloneExprStmt(p) || isDestructuringTargetNode(p))
  ) {
    return true;
  }
  return false;
}

export function isDestructForOfSource(node: Node): boolean {
  const cur = unwrapParentParens(node);
  const p = cur.parent;
  if (!p || p.kind !== SyntaxKind.ForOfStatement) return false;
  const fo = p as ts.ForOfStatement;
  if (fo.expression !== cur || fo.initializer.kind === SyntaxKind.VariableDeclarationList) {
    return false;
  }
  const initInner = unwrapParens(fo.initializer);
  return (
    initInner.kind === SyntaxKind.ObjectLiteralExpression ||
    initInner.kind === SyntaxKind.ArrayLiteralExpression
  );
}

/** Returns true iff `node` sits inside the LHS destructuring target of an enclosing `=` or `for-of`/`for-in`. */
export function isDestructuringTargetNode(node: Node): boolean {
  let cur: Node = node;
  while (cur.parent) {
    const p = cur.parent;
    if (p.kind === SyntaxKind.PropertyAssignment) {
      if ((p as ts.PropertyAssignment).initializer !== cur) return false;
      cur = p;
      continue;
    }
    if (p.kind === SyntaxKind.SpreadAssignment) {
      if ((p as ts.SpreadAssignment).expression !== cur) return false;
      cur = p;
      continue;
    }
    if (p.kind === SyntaxKind.SpreadElement) {
      if ((p as ts.SpreadElement).expression !== cur) return false;
      cur = p;
      continue;
    }
    if (
      p.kind === SyntaxKind.ObjectLiteralExpression ||
      p.kind === SyntaxKind.ArrayLiteralExpression
    ) {
      cur = p;
      continue;
    }
    if (
      p.kind === SyntaxKind.BinaryExpression &&
      (p as ts.BinaryExpression).operatorToken.kind === SyntaxKind.EqualsToken &&
      (p as ts.BinaryExpression).left === cur
    ) {
      return true;
    }
    if (
      (p.kind === SyntaxKind.ForOfStatement || p.kind === SyntaxKind.ForInStatement) &&
      (p as ts.ForOfStatement | ts.ForInStatement).initializer === cur
    ) {
      return true;
    }
    return false;
  }
  return false;
}

export const FUNCTION_LIKE_SCOPE_KINDS = new Set<SyntaxKind>([
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.FunctionExpression,
  SyntaxKind.ArrowFunction,
  SyntaxKind.MethodDeclaration,
  SyntaxKind.Constructor,
  SyntaxKind.GetAccessor,
  SyntaxKind.SetAccessor,
  SyntaxKind.ClassStaticBlockDeclaration,
]);

// shortcut: E1001 --fix only auto-fixes simple initialized `var x = expr;` at the top of a function-like block (outside loops, no destructuring/redeclaration/TDZ).
export function isSafeVarToLetFix(vdl: ts.VariableDeclarationList, sf: SourceFile): boolean {
  if ((vdl.flags & NodeFlags.Ambient) !== 0 || vdl.declarations.length !== 1) return false;
  const parent = vdl.parent;
  if (!parent || parent.kind !== SyntaxKind.VariableStatement) return false;
  const vs = parent as ts.VariableStatement;
  if (
    vs.modifiers?.some(
      (m) => m.kind === SyntaxKind.DeclareKeyword || m.kind === SyntaxKind.ExportKeyword,
    )
  ) {
    return false;
  }
  const block = vs.parent;
  const enclosingFn = block?.parent;
  if (
    !block ||
    block.kind !== SyntaxKind.Block ||
    !enclosingFn ||
    !FUNCTION_LIKE_SCOPE_KINDS.has(enclosingFn.kind)
  ) {
    return false;
  }
  const decl = vdl.declarations[0]!;
  if (decl.name.kind !== SyntaxKind.Identifier || !decl.initializer) return false;
  const targetId = decl.name as ts.Identifier;
  const name = targetId.text;

  if ("parameters" in enclosingFn && Array.isArray((enclosingFn as ts.FunctionLikeDeclaration).parameters)) {
    let collidesParam = false;
    for (const p of (enclosingFn as ts.FunctionLikeDeclaration).parameters) {
      forEachBoundIdentifier(p.name, (id) => {
        if (id.text === name) collidesParam = true;
      });
    }
    if (collidesParam) return false;
  }

  const declEnd = vdl.getEnd();
  let unsafe = false;
  const walk = (n: Node, inNestedFn: boolean, inHoistedFn: boolean): void => {
    if (unsafe || TYPE_ONLY_NODE_KINDS.has(n.kind)) return;
    const isNestedFn = n !== enclosingFn && FUNCTION_LIKE_SCOPE_KINDS.has(n.kind);
    const nextNested = inNestedFn || isNestedFn;
    const nextHoisted = inHoistedFn || (isNestedFn && n.kind === SyntaxKind.FunctionDeclaration);
    if (!inNestedFn) {
      if (n.kind === SyntaxKind.VariableDeclaration && n.parent !== vdl) {
        forEachBoundIdentifier((n as ts.VariableDeclaration).name, (id) => {
          if (id.text === name) unsafe = true;
        });
      } else if (
        n !== enclosingFn &&
        (n.kind === SyntaxKind.FunctionDeclaration ||
          n.kind === SyntaxKind.ClassDeclaration ||
          n.kind === SyntaxKind.EnumDeclaration) &&
        (n as { readonly name?: ts.Identifier }).name?.text === name
      ) {
        unsafe = true;
      }
    }
    if (n.kind === SyntaxKind.Identifier && n !== targetId && (n as ts.Identifier).text === name) {
      const id = n as ts.Identifier;
      if (!isDeclarationOrMemberName(id, false) && (nextHoisted || id.getStart(sf) < declEnd)) {
        unsafe = true;
        return;
      }
    }
    n.forEachChild((c) => walk(c, nextNested, nextHoisted));
  };
  walk(block, false, false);
  return !unsafe;
}

export function forEachBoundIdentifier(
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

export function getQuarantineTargetNode(node: Node): Node | undefined {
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

export function isDeclarationOrMemberName(id: ts.Identifier, includeShorthand = true): boolean {
  const p = id.parent;
  if (!p) return false;
  switch (p.kind) {
    case SyntaxKind.PropertyAccessExpression:
      return (p as ts.PropertyAccessExpression).name === id;
    case SyntaxKind.PropertyAssignment:
      return (p as ts.PropertyAssignment).name === id;
    case SyntaxKind.ShorthandPropertyAssignment:
      return includeShorthand && (p as ts.ShorthandPropertyAssignment).name === id;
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

export function spanOverlapsAny(
  start: number,
  end: number,
  spans: readonly { start: number; end: number }[],
): boolean {
  return spans.some((s) => start === s.start || (start >= s.start && start < s.end) || (s.start >= start && s.start < end));
}

export function hasContainedSpan(
  start: number,
  end: number,
  spans: readonly { start: number; end: number }[],
): boolean {
  return spans.some((s) => s.start >= start && s.end <= end);
}

export function isAsyncFn(fn: ts.FunctionLikeDeclaration): boolean {
  return !!fn.modifiers?.some((m) => m.kind === SyntaxKind.AsyncKeyword);
}

export function getStaticObjectLitPropKey(name: ts.PropertyName): string | undefined {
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
    const expr = unwrapParens((name as ts.ComputedPropertyName).expression);
    const str = getStaticStringLiteral(expr);
    if (str !== undefined) return str;
    if (expr.kind === SyntaxKind.NumericLiteral) {
      return String(Number((expr as ts.NumericLiteral).text));
    }
  }
  return undefined;
}

export function isPrimitiveLiteralExpr(node: Node): boolean {
  switch (node.kind) {
    case SyntaxKind.NumericLiteral:
    case SyntaxKind.BigIntLiteral:
    case SyntaxKind.StringLiteral:
    case SyntaxKind.NoSubstitutionTemplateLiteral:
    case SyntaxKind.TemplateExpression:
    case SyntaxKind.TrueKeyword:
    case SyntaxKind.FalseKeyword:
    case SyntaxKind.NullKeyword:
      return true;
    default:
      return false;
  }
}

export function flattenFreshArrayElements(els: readonly Node[], out: Node[] = []): Node[] {
  for (const el of els) {
    if (el.kind === SyntaxKind.SpreadElement) {
      const inner = unwrapParens((el as ts.SpreadElement).expression);
      if (inner.kind === SyntaxKind.ArrayLiteralExpression) {
        flattenFreshArrayElements((inner as ts.ArrayLiteralExpression).elements, out);
        continue;
      }
    }
    out.push(el);
  }
  return out;
}

export function nonThisParams(
  params: readonly ts.ParameterDeclaration[],
): readonly ts.ParameterDeclaration[] {
  return params[0]?.name.kind === SyntaxKind.Identifier &&
    (params[0].name as ts.Identifier).text === "this"
    ? params.slice(1)
    : params;
}

export function isParameterProperty(p: ts.ParameterDeclaration): boolean {
  return !!p.modifiers?.some(
    (m) =>
      m.kind === SyntaxKind.PublicKeyword ||
      m.kind === SyntaxKind.PrivateKeyword ||
      m.kind === SyntaxKind.ProtectedKeyword ||
      m.kind === SyntaxKind.ReadonlyKeyword,
  );
}

export function collectValueImports(sf: SourceFile): {
  readonly bindingNames: Set<string>;
  readonly namespaceNames: Set<string>;
} {
  const bindingNames = new Set<string>();
  const namespaceNames = new Set<string>();
  for (const stmt of sf.statements) {
    if (stmt.kind !== SyntaxKind.ImportDeclaration) continue;
    const ic = (stmt as ts.ImportDeclaration).importClause;
    if (!ic || ic.phaseModifier === SyntaxKind.TypeKeyword) continue;
    if (ic.name) bindingNames.add(ic.name.text);
    const nb = ic.namedBindings;
    if (nb?.kind === SyntaxKind.NamespaceImport) {
      namespaceNames.add((nb as ts.NamespaceImport).name.text);
    } else if (nb?.kind === SyntaxKind.NamedImports) {
      for (const el of (nb as ts.NamedImports).elements) {
        if (!el.isTypeOnly) bindingNames.add(el.name.text);
      }
    }
  }
  return { bindingNames, namespaceNames };
}
