// Shared AST classification, span/position, directive, and destructuring helpers for overlay and query.
import type { Fix, Range } from "./diagnostics.ts";
import { NodeFlags, SyntaxKind, type Node, type SourceFile, type ts } from "./ts-host.ts";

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

export function isCallCallee(node: Node): boolean {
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

export function isStandaloneExprStmt(node: Node): boolean {
  let cur = node;
  while (cur.parent?.kind === SyntaxKind.ParenthesizedExpression) {
    cur = cur.parent;
  }
  return cur.parent?.kind === SyntaxKind.ExpressionStatement;
}

export function isObjectDestructSource(node: Node): boolean {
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
    (isStandaloneExprStmt(p) || isDestructuringTargetNode(p))
  ) {
    return true;
  }
  return false;
}

export function isDestructForOfSource(node: Node): boolean {
  let cur = node;
  while (cur.parent?.kind === SyntaxKind.ParenthesizedExpression) {
    cur = cur.parent;
  }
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

const FUNCTION_LIKE_SCOPE_KINDS = new Set<SyntaxKind>([
  SyntaxKind.FunctionDeclaration,
  SyntaxKind.FunctionExpression,
  SyntaxKind.ArrowFunction,
  SyntaxKind.MethodDeclaration,
  SyntaxKind.Constructor,
  SyntaxKind.GetAccessor,
  SyntaxKind.SetAccessor,
  SyntaxKind.ClassStaticBlockDeclaration,
]);

const LOOP_STMT_KINDS = new Set<SyntaxKind>([
  SyntaxKind.WhileStatement,
  SyntaxKind.DoStatement,
  SyntaxKind.ForStatement,
  SyntaxKind.ForOfStatement,
  SyntaxKind.ForInStatement,
]);

/**
 * Returns true iff replacing `var` with `let` on `vdl` is provably syntactically valid and
 * semantics-preserving (no single-statement body TS1156, no block escape, no TDZ hoisting,
 * no redeclaration, no hoisted-function reference, no loop closure capture or uninitialized loop re-entry).
 */
export function isSafeVarToLetFix(vdl: ts.VariableDeclarationList, sf: SourceFile): boolean {
  if ((vdl.flags & NodeFlags.Ambient) !== 0) return false;
  const parent = vdl.parent;
  if (!parent) return false;

  let scopeContainer: Node;
  let isForHeader = false;
  if (parent.kind === SyntaxKind.VariableStatement) {
    const vs = parent as ts.VariableStatement;
    if (
      vs.modifiers?.some(
        (m) => m.kind === SyntaxKind.DeclareKeyword || m.kind === SyntaxKind.ExportKeyword,
      )
    ) {
      return false;
    }
    // Reject top-level (`sf`), single-statement bodies (`if (c) var x = 1`), labels, switch clauses, namespaces.
    if (vs.parent?.kind !== SyntaxKind.Block) return false;
    scopeContainer = vs.parent;
  } else if (
    (parent.kind === SyntaxKind.ForStatement ||
      parent.kind === SyntaxKind.ForOfStatement ||
      parent.kind === SyntaxKind.ForInStatement) &&
    (parent as ts.ForStatement | ts.ForOfStatement | ts.ForInStatement).initializer === vdl
  ) {
    scopeContainer = parent;
    isForHeader = true;
  } else {
    return false;
  }

  // Locate enclosing function-like scope; refuse module/namespace-level `var`.
  let enclosingFn: Node | undefined;
  let insideLoop = isForHeader;
  let insideLoopBody = false;
  let cur: Node | undefined = parent.parent;
  while (cur) {
    if (LOOP_STMT_KINDS.has(cur.kind)) {
      insideLoop = true;
      insideLoopBody = true;
    }
    if (FUNCTION_LIKE_SCOPE_KINDS.has(cur.kind)) {
      enclosingFn = cur;
      break;
    }
    if (cur.kind === SyntaxKind.SourceFile || cur.kind === SyntaxKind.ModuleDeclaration) {
      return false;
    }
    cur = cur.parent;
  }
  if (!enclosingFn) return false;

  // Inside a loop body, `var x;` without an initializer preserves its value across iterations whereas `let x;` resets it.
  if (insideLoopBody) {
    for (const d of vdl.declarations) {
      if (!d.initializer) return false;
    }
  }

  // Collect bound identifiers and reject duplicate names within `vdl`.
  const boundIds = new Set<ts.Identifier>();
  const boundNames = new Set<string>();
  let dupInSelf = false;
  for (const d of vdl.declarations) {
    forEachBoundIdentifier(d.name, (id) => {
      if (boundNames.has(id.text)) dupInSelf = true;
      boundNames.add(id.text);
      boundIds.add(id);
    });
  }
  if (dupInSelf || boundNames.size === 0) return false;

  // Check enclosing function parameters for name collisions.
  if ("parameters" in enclosingFn && Array.isArray((enclosingFn as ts.FunctionLikeDeclaration).parameters)) {
    let paramCollision = false;
    for (const p of (enclosingFn as ts.FunctionLikeDeclaration).parameters) {
      forEachBoundIdentifier(p.name, (id) => {
        if (boundNames.has(id.text)) paramCollision = true;
      });
    }
    if (paramCollision) return false;
  }

  const fnBody =
    enclosingFn.kind === SyntaxKind.ClassStaticBlockDeclaration
      ? (enclosingFn as ts.ClassStaticBlockDeclaration).body
      : (enclosingFn as ts.FunctionLikeDeclaration).body;
  if (!fnBody) return false;

  const scopeStart = scopeContainer.getStart(sf);
  const scopeEnd = scopeContainer.getEnd();
  // In `for (let x of expr)` / `for (let x in expr)`, `x` is in TDZ throughout `expr`.
  const declEnd =
    parent.kind === SyntaxKind.ForOfStatement || parent.kind === SyntaxKind.ForInStatement
      ? (parent as ts.ForOfStatement | ts.ForInStatement).expression.getEnd()
      : vdl.getEnd();
  let unsafe = false;

  const walkScope = (n: Node, inClosure: boolean, inHoistedFn: boolean, inType: boolean): void => {
    if (unsafe) return;
    const nextInType = inType || TYPE_ONLY_NODE_KINDS.has(n.kind);
    if (nextInType) return;

    const isNestedFn = n !== enclosingFn && FUNCTION_LIKE_SCOPE_KINDS.has(n.kind);
    // Instance class field initializers execute lazily on `new C()`, capturing loop bindings like closures.
    const isDeferredClassField =
      n.kind === SyntaxKind.PropertyDeclaration &&
      !(n as ts.PropertyDeclaration).modifiers?.some((m) => m.kind === SyntaxKind.StaticKeyword);
    const nextInClosure = inClosure || isNestedFn || isDeferredClassField;
    const nextInHoistedFn =
      inHoistedFn || (isNestedFn && n.kind === SyntaxKind.FunctionDeclaration);

    // Check for redeclarations / shadowing collisions within the same function scope (not inside nested functions).
    if (!inClosure) {
      if (n.kind === SyntaxKind.VariableDeclaration && n.parent !== vdl) {
        const vd = n as ts.VariableDeclaration;
        forEachBoundIdentifier(vd.name, (id) => {
          if (boundNames.has(id.text)) unsafe = true;
        });
      } else if (
        n !== enclosingFn &&
        (n.kind === SyntaxKind.FunctionDeclaration ||
          n.kind === SyntaxKind.ClassDeclaration ||
          n.kind === SyntaxKind.EnumDeclaration)
      ) {
        const nm = (n as { readonly name?: ts.Identifier }).name;
        if (nm && boundNames.has(nm.text)) unsafe = true;
      }
    }

    if (n.kind === SyntaxKind.Identifier) {
      const id = n as ts.Identifier;
      if (boundNames.has(id.text) && !boundIds.has(id)) {
        const p = id.parent;
        const isShorthandRef =
          p?.kind === SyntaxKind.ShorthandPropertyAssignment &&
          (p as ts.ShorthandPropertyAssignment).name === id;
        if (isShorthandRef || !isDeclarationOrMemberName(id)) {
          const pos = id.getStart(sf);
          // Escapes the `let` block / `for` header.
          if (pos < scopeStart || id.getEnd() > scopeEnd) {
            unsafe = true;
            return;
          }
          // Used before `var` finishes (TDZ / hoisting / self-reference).
          if (pos < declEnd) {
            unsafe = true;
            return;
          }
          // Referenced in a hoisted `function` declaration (could be called before `var` executes).
          if (nextInHoistedFn) {
            unsafe = true;
            return;
          }
          // Captured inside a closure in a loop (`var` shares one binding across iterations; `let` binds per iteration).
          if (insideLoop && nextInClosure) {
            unsafe = true;
            return;
          }
        }
      }
    }

    n.forEachChild((c) => walkScope(c, nextInClosure, nextInHoistedFn, nextInType));
  };

  walkScope(fnBody, false, false, false);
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

export function isDeclarationOrMemberName(id: ts.Identifier): boolean {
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
  return undefined;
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
