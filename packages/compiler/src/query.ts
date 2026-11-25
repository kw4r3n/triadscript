import { resolve } from "node:path";
import type { Diagnostic, Range } from "./diagnostics.ts";
import {
  BANNED_AMBIENT_GLOBALS,
  BANNED_MEMBER_NAMES,
  checkLoadedSourceFile,
  scanLeadingLayerDirective,
  type Layer,
} from "./overlay.ts";
import {
  SyntaxKind,
  createTsSession,
  type Node,
  type SourceFile,
  type TsHostSession,
  type TsProjectHost,
  type Type,
  type ts,
} from "./ts-host.ts";

export interface QueryField {
  readonly name: string;
  readonly type: string;
  readonly readonly: boolean;
  readonly private: boolean;
  readonly static: boolean;
}

export interface QueryMethod {
  readonly name: string;
  readonly type: string;
}

export interface QuerySymbol {
  readonly name: string;
  readonly kind: "function" | "const" | "type" | "class" | "method" | "interface" | "enum";
  readonly exported: boolean;
  readonly type: string;
  readonly layer?: Layer;
  readonly deterministic?: boolean;
  readonly capabilities: readonly string[];
  readonly ctor?: string;
  readonly extends?: readonly string[];
  readonly implements?: readonly string[];
  readonly fields?: readonly QueryField[];
  readonly methods?: readonly QueryMethod[];
  readonly range: Range;
}

export interface QueryResult {
  readonly file: string;
  readonly diagnostics: readonly Diagnostic[];
  readonly symbols: readonly QuerySymbol[];
}

export interface QueryOptions {
  readonly session?: TsHostSession;
  readonly tsconfigPath?: string;
}

const TYPE_ONLY_KINDS = new Set<SyntaxKind>([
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

function posOf(sf: SourceFile, offset: number): { line: number; col: number } {
  const lc = sf.getLineAndCharacterOfPosition(offset);
  return { line: lc.line + 1, col: lc.character + 1 };
}

function rangeOfNode(sf: SourceFile, node: Node): Range {
  return { start: posOf(sf, node.getStart(sf)), end: posOf(sf, node.getEnd()) };
}

function hasModifier(node: { readonly modifiers?: readonly ts.ModifierLike[] }, kind: SyntaxKind): boolean {
  return !!node.modifiers?.some((m) => m.kind === kind);
}

function unwrapParens(node: Node): Node {
  let cur = node;
  while (cur.kind === SyntaxKind.ParenthesizedExpression) {
    cur = (cur as ts.ParenthesizedExpression).expression;
  }
  return cur;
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

function propertyNameText(sf: SourceFile, name: ts.PropertyName): string {
  if (
    name.kind === SyntaxKind.Identifier ||
    name.kind === SyntaxKind.PrivateIdentifier ||
    name.kind === SyntaxKind.StringLiteral ||
    name.kind === SyntaxKind.NumericLiteral ||
    name.kind === SyntaxKind.NoSubstitutionTemplateLiteral
  ) {
    return (
      name as
        | ts.Identifier
        | ts.PrivateIdentifier
        | ts.StringLiteral
        | ts.NumericLiteral
        | ts.NoSubstitutionTemplateLiteral
    ).text;
  }
  return sf.text.slice(name.getStart(sf), name.getEnd()).trim();
}

function forEachBoundId(name: ts.BindingName | undefined, cb: (id: ts.Identifier) => void): void {
  if (!name) return;
  if (name.kind === SyntaxKind.Identifier) {
    cb(name as ts.Identifier);
    return;
  }
  if (
    name.kind === SyntaxKind.ObjectBindingPattern ||
    name.kind === SyntaxKind.ArrayBindingPattern
  ) {
    for (const el of (name as ts.ObjectBindingPattern | ts.ArrayBindingPattern).elements) {
      if (el.kind === SyntaxKind.BindingElement) {
        forEachBoundId((el as ts.BindingElement).name, cb);
      }
    }
  }
}

function collectExportedLocalNames(sf: SourceFile): Set<string> {
  const exported = new Set<string>();
  for (const stmt of sf.statements) {
    if (stmt.kind === SyntaxKind.ExportDeclaration) {
      const ed = stmt as ts.ExportDeclaration;
      if (ed.moduleSpecifier !== undefined) continue;
      const clause = ed.exportClause;
      if (clause?.kind === SyntaxKind.NamedExports) {
        for (const spec of (clause as ts.NamedExports).elements) {
          exported.add((spec.propertyName ?? spec.name).text);
        }
      }
    } else if (stmt.kind === SyntaxKind.ExportAssignment) {
      const ea = stmt as ts.ExportAssignment;
      const inner = unwrapParens(ea.expression);
      if (inner.kind === SyntaxKind.Identifier) {
        exported.add((inner as ts.Identifier).text);
      }
    }
  }
  return exported;
}

function collectHeritageNames(
  sf: SourceFile,
  clauses: readonly ts.HeritageClause[] | undefined,
  token: SyntaxKind.ExtendsKeyword | SyntaxKind.ImplementsKeyword,
): string[] {
  const out: string[] = [];
  for (const hc of clauses ?? []) {
    if (hc.token !== token) continue;
    for (const t of hc.types) {
      out.push(sf.text.slice(t.getStart(sf), t.getEnd()).trim());
    }
  }
  return out;
}

function spanContainsPos(sf: SourceFile, node: Node, line: number, col: number): boolean {
  const r = rangeOfNode(sf, node);
  if (line < r.start.line || line > r.end.line) return false;
  if (line === r.start.line && col < r.start.col) return false;
  if (line === r.end.line && col > r.end.col) return false;
  return true;
}

function queryLoadedSourceFile(
  host: TsProjectHost,
  absFile: string,
  configDiagnostics: readonly Diagnostic[],
): QueryResult {
  const sf = host.getSourceFile(absFile);
  if (!sf) {
    throw new Error(`query: source file not found in project: ${absFile}`);
  }
  const checked = checkLoadedSourceFile(host, absFile);
  const diagnostics = [...configDiagnostics, ...checked.diagnostics];

  const fileDir = scanLeadingLayerDirective(sf.statements);
  const fileLayer: Layer = fileDir?.layer ?? "managed";
  const exportedLocals = collectExportedLocalNames(sf);
  const e5001Locs = checked.diagnostics
    .filter((d) => d.code === "E5001")
    .map((d) => d.range.start);

  // Deduplicate top-level overloaded functions (prefer implementation with body).
  interface FnEntry {
    readonly key: string;
    readonly name: string;
    readonly decl: ts.FunctionDeclaration;
    readonly exported: boolean;
    readonly layer: Layer;
  }
  const fnEntriesByName = new Map<string, FnEntry>();
  const anonDefaultFns: FnEntry[] = [];
  const fnKeyByDecl = new Map<Node, string>();

  for (const stmt of sf.statements) {
    if (stmt.kind !== SyntaxKind.FunctionDeclaration) continue;
    const fn = stmt as ts.FunctionDeclaration;
    const isExp =
      hasModifier(fn, SyntaxKind.ExportKeyword) ||
      (fn.name !== undefined && exportedLocals.has(fn.name.text));
    let layer: Layer = fileLayer;
    if (fn.name && fn.body) {
      const bodyDir = scanLeadingLayerDirective(fn.body.statements);
      if (bodyDir && !(fileLayer === "rt" && bodyDir.layer === "strict")) {
        layer = bodyDir.layer;
      }
    }
    if (!fn.name) {
      const key = `fn:default:${anonDefaultFns.length}`;
      const entry: FnEntry = { key, name: "default", decl: fn, exported: isExp, layer };
      anonDefaultFns.push(entry);
      fnKeyByDecl.set(fn, key);
      continue;
    }
    const name = fn.name.text;
    const key = `fn:${name}`;
    fnKeyByDecl.set(fn, key);
    const prev = fnEntriesByName.get(name);
    if (!prev) {
      fnEntriesByName.set(name, { key, name, decl: fn, exported: isExp, layer });
    } else if (fn.body) {
      fnEntriesByName.set(name, {
        key,
        name,
        decl: fn,
        exported: prev.exported || isExp,
        layer,
      });
    } else if (isExp && !prev.exported) {
      fnEntriesByName.set(name, { ...prev, exported: true });
    }
  }

  // Collect class method/accessor entries for body & call-graph analysis.
  interface ClassMethodEntry {
    readonly key: string;
    readonly className: string;
    readonly memberName: string;
    readonly decl: ts.MethodDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration;
    readonly decls: (ts.MethodDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration)[];
    readonly bodies: Node[];
    readonly exported: boolean;
    readonly isStatic: boolean;
    readonly classType: Type | undefined;
    readonly classCaps: readonly string[];
  }
  const classMethodsByClass = new Map<ts.ClassDeclaration, ClassMethodEntry[]>();

  for (const stmt of sf.statements) {
    if (stmt.kind !== SyntaxKind.ClassDeclaration) continue;
    const cls = stmt as ts.ClassDeclaration;
    const clsName = cls.name?.text ?? "default";
    const clsExp =
      hasModifier(cls, SyntaxKind.ExportKeyword) ||
      (cls.name !== undefined && exportedLocals.has(clsName));
    const clsType = cls.name
      ? host.getDeclaredTypeOfNode(cls.name)
      : host.getDeclaredTypeOfNode(cls);
    const clsCaps = clsType ? host.collectInstanceFieldCapabilities(clsType) : [];
    const byKey = new Map<string, ClassMethodEntry>();

    for (const member of cls.members) {
      if (
        member.kind !== SyntaxKind.MethodDeclaration &&
        member.kind !== SyntaxKind.GetAccessor &&
        member.kind !== SyntaxKind.SetAccessor
      ) {
        continue;
      }
      const m = member as
        | ts.MethodDeclaration
        | ts.GetAccessorDeclaration
        | ts.SetAccessorDeclaration;
      const mName = propertyNameText(sf, m.name);
      const isStatic = hasModifier(m, SyntaxKind.StaticKeyword);
      const isPrivate =
        hasModifier(m, SyntaxKind.PrivateKeyword) || m.name.kind === SyntaxKind.PrivateIdentifier;
      const key = `method:${clsName}:${isStatic ? "static:" : ""}${mName}`;
      fnKeyByDecl.set(m, key);
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, {
          key,
          className: clsName,
          memberName: mName,
          decl: m,
          decls: [m],
          bodies: m.body ? [m.body] : [],
          exported: clsExp && !isPrivate,
          isStatic,
          classType: clsType,
          classCaps: clsCaps,
        });
      } else {
        prev.decls.push(m);
        if (m.body) prev.bodies.push(m.body);
        // Prefer implementation with body, and prefer getter over setter for primary type.
        const shouldReplace =
          (m.kind === SyntaxKind.GetAccessor && prev.decl.kind === SyntaxKind.SetAccessor) ||
          (m.kind === SyntaxKind.MethodDeclaration && m.body !== undefined && prev.decl.body === undefined);
        if (shouldReplace) {
          byKey.set(key, { ...prev, decl: m });
        }
      }
    }
    classMethodsByClass.set(cls, [...byKey.values()]);
  }

  // Batch-scan function & method bodies (plus top-level function-valued consts and imported project callees)
  // for captured capabilities, ambient non-determinism, and transitive call/accessor edges.
  interface BodyExprItem {
    readonly ownerKey: string;
    readonly node: Node;
    readonly skipIfNamespace: boolean;
  }
  interface ExtAmbientMemberCheck {
    readonly ownerKey: string;
    readonly baseNode: Node;
    readonly memberName: string;
  }
  interface ScanTask {
    readonly ownerKey: string;
    readonly root: Node;
    readonly spanNode: Node;
    readonly bodySf: SourceFile;
  }
  const bodyExprItems: BodyExprItem[] = [];
  const extAmbientMemberChecks: ExtAmbientMemberCheck[] = [];
  const bodyTypeNodes: Node[] = [];
  const bodyTypeIndex = new Map<Node, number>();
  const queueBodyType = (n: Node): void => {
    if (!bodyTypeIndex.has(n)) {
      bodyTypeIndex.set(n, bodyTypeNodes.length);
      bodyTypeNodes.push(n);
    }
  };
  const callGraph = new Map<string, Set<string>>();
  const addCallEdge = (caller: string, callee: string): void => {
    if (caller === callee) return;
    let edges = callGraph.get(caller);
    if (!edges) {
      edges = new Set<string>();
      callGraph.set(caller, edges);
    }
    edges.add(callee);
  };
  const bodyAmbientNonDet = new Set<string>();
  const scanQueue: ScanTask[] = [];
  const extKeyBySpan = new Map<string, string>();

  const extractCallableBody = (decl: Node): Node | undefined => {
    switch (decl.kind) {
      case SyntaxKind.FunctionDeclaration:
      case SyntaxKind.MethodDeclaration:
      case SyntaxKind.GetAccessor:
      case SyntaxKind.SetAccessor:
      case SyntaxKind.ArrowFunction:
      case SyntaxKind.FunctionExpression:
        return (decl as ts.FunctionLikeDeclaration).body;
      default:
        return undefined;
    }
  };

  const resolveTargetKey = (rawDecl: Node | undefined): string | undefined => {
    if (!rawDecl) return undefined;
    if (rawDecl.kind === SyntaxKind.VariableDeclaration) {
      const vd = rawDecl as ts.VariableDeclaration;
      const constKey = constBodyKeyByDecl.get(vd);
      if (constKey) return constKey;
      if (vd.initializer) {
        const init = unwrapParens(vd.initializer);
        if (
          init.kind === SyntaxKind.ArrowFunction ||
          init.kind === SyntaxKind.FunctionExpression
        ) {
          return resolveTargetKey(init);
        }
      }
      return undefined;
    }
    const direct = fnKeyByDecl.get(rawDecl);
    if (direct) return direct;
    const impl = host.getImplementationDeclaration(rawDecl) ?? rawDecl;
    const implKey = fnKeyByDecl.get(impl);
    if (implKey) {
      fnKeyByDecl.set(rawDecl, implKey);
      return implKey;
    }
    const declSf = host.getSourceFileOfNode(impl);
    if (!declSf || !host.isUserProjectSourceFile(declSf)) return undefined;
    const body = extractCallableBody(impl);
    if (!body) return undefined;
    const spanId = `${declSf.path}:${impl.pos}:${impl.end}`;
    let extKey = extKeyBySpan.get(spanId);
    if (!extKey) {
      extKey = `ext:${spanId}`;
      extKeyBySpan.set(spanId, extKey);
      scanQueue.push({ ownerKey: extKey, root: body, spanNode: body, bodySf: declSf });
    }
    fnKeyByDecl.set(rawDecl, extKey);
    fnKeyByDecl.set(impl, extKey);
    return extKey;
  };

  const scanBody = (ownerKey: string, root: Node, spanNode: Node, bodySf: SourceFile): void => {
    const isEntryFile = bodySf === sf;
    if (isEntryFile && e5001Locs.some((loc) => spanContainsPos(sf, spanNode, loc.line, loc.col))) {
      bodyAmbientNonDet.add(ownerKey);
    }
    const walk = (n: Node, inType: boolean): void => {
      const nextInType = inType || TYPE_ONLY_KINDS.has(n.kind);
      if (nextInType) return;
      if (
        n.kind === SyntaxKind.CallExpression ||
        n.kind === SyntaxKind.NewExpression ||
        n.kind === SyntaxKind.TaggedTemplateExpression
      ) {
        queueBodyType(n);
        bodyExprItems.push({ ownerKey, node: n, skipIfNamespace: false });
        const targetKey = resolveTargetKey(host.getResolvedCallDeclaration(n));
        if (targetKey) addCallEdge(ownerKey, targetKey);
      } else if (n.kind === SyntaxKind.PropertyAccessExpression) {
        const pa = n as ts.PropertyAccessExpression;
        queueBodyType(pa);
        bodyExprItems.push({ ownerKey, node: pa, skipIfNamespace: isAccessBase(pa) });
        for (const propDecl of host.getResolvedPropertyDeclarations(pa)) {
          if (
            propDecl.kind === SyntaxKind.GetAccessor ||
            propDecl.kind === SyntaxKind.SetAccessor
          ) {
            const targetKey = resolveTargetKey(propDecl);
            if (targetKey) addCallEdge(ownerKey, targetKey);
          }
        }
        if (!isEntryFile && BANNED_MEMBER_NAMES.has(pa.name.text)) {
          queueBodyType(pa.expression);
          extAmbientMemberChecks.push({
            ownerKey,
            baseNode: pa.expression,
            memberName: pa.name.text,
          });
        }
      } else if (n.kind === SyntaxKind.ElementAccessExpression) {
        const ea = n as ts.ElementAccessExpression;
        queueBodyType(ea);
        bodyExprItems.push({ ownerKey, node: ea, skipIfNamespace: isAccessBase(ea) });
        if (
          !isEntryFile &&
          ea.argumentExpression.kind === SyntaxKind.StringLiteral &&
          BANNED_MEMBER_NAMES.has((ea.argumentExpression as ts.StringLiteral).text)
        ) {
          queueBodyType(ea.expression);
          extAmbientMemberChecks.push({
            ownerKey,
            baseNode: ea.expression,
            memberName: (ea.argumentExpression as ts.StringLiteral).text,
          });
        }
      } else if (n.kind === SyntaxKind.Identifier) {
        const id = n as ts.Identifier;
        if (!isDeclarationOrMemberName(id)) {
          queueBodyType(id);
          bodyExprItems.push({ ownerKey, node: id, skipIfNamespace: isAccessBase(id) });
          if (
            !isEntryFile &&
            BANNED_AMBIENT_GLOBALS.has(id.text) &&
            host.isAmbientGlobalSymbol(host.getSymbolAtLocation(id), bodySf)
          ) {
            bodyAmbientNonDet.add(ownerKey);
          }
        }
      } else if (n.kind === SyntaxKind.ShorthandPropertyAssignment) {
        queueBodyType(n);
        bodyExprItems.push({ ownerKey, node: n, skipIfNamespace: false });
      }
      n.forEachChild((c) => walk(c, nextInType));
    };
    walk(root, false);
  };

  const constBodyEntries: { key: string; body: Node; decl: ts.VariableDeclaration }[] = [];
  const constBodyKeyByDecl = new Map<ts.VariableDeclaration, string>();
  const constAliasEdges: { key: string; initId: ts.Identifier }[] = [];
  let constBodySeq = 0;
  for (const stmt of sf.statements) {
    if (stmt.kind !== SyntaxKind.VariableStatement) continue;
    for (const vd of (stmt as ts.VariableStatement).declarationList.declarations) {
      if (!vd.initializer) continue;
      const init = unwrapParens(vd.initializer);
      if (init.kind === SyntaxKind.ArrowFunction || init.kind === SyntaxKind.FunctionExpression) {
        const key = `const:${constBodySeq++}`;
        constBodyKeyByDecl.set(vd, key);
        fnKeyByDecl.set(init, key);
        constBodyEntries.push({
          key,
          body: (init as ts.ArrowFunction | ts.FunctionExpression).body,
          decl: vd,
        });
      } else if (init.kind === SyntaxKind.Identifier) {
        const key = `const:${constBodySeq++}`;
        constBodyKeyByDecl.set(vd, key);
        constAliasEdges.push({ key, initId: init as ts.Identifier });
      }
    }
  }

  for (const entry of [...fnEntriesByName.values(), ...anonDefaultFns]) {
    if (entry.decl.body) {
      scanQueue.push({ ownerKey: entry.key, root: entry.decl.body, spanNode: entry.decl, bodySf: sf });
    }
  }
  for (const methods of classMethodsByClass.values()) {
    for (const m of methods) {
      for (const b of m.bodies) {
        scanQueue.push({ ownerKey: m.key, root: b, spanNode: b, bodySf: sf });
      }
    }
  }
  for (const item of constBodyEntries) {
    scanQueue.push({ ownerKey: item.key, root: item.body, spanNode: item.decl, bodySf: sf });
  }
  for (const alias of constAliasEdges) {
    for (const targetDecl of host.getResolvedSymbolDeclarations(alias.initId)) {
      const targetKey = resolveTargetKey(targetDecl);
      if (targetKey) addCallEdge(alias.key, targetKey);
    }
  }

  while (scanQueue.length > 0) {
    const task = scanQueue.shift()!;
    scanBody(task.ownerKey, task.root, task.spanNode, task.bodySf);
  }

  const { types: bodyTypes } = host.batchGetTypes(bodyTypeNodes);
  for (const chk of extAmbientMemberChecks) {
    const idx = bodyTypeIndex.get(chk.baseNode);
    const t = idx === undefined ? undefined : bodyTypes[idx];
    if (t && host.getBannedAmbientMemberTypeOwner(t, chk.memberName) !== undefined) {
      bodyAmbientNonDet.add(chk.ownerKey);
    }
  }
  const directBodyCaps = new Map<string, Set<string>>();
  for (const item of bodyExprItems) {
    const idx = bodyTypeIndex.get(item.node);
    const t = idx === undefined ? undefined : bodyTypes[idx];
    if (!t) continue;
    if (item.skipIfNamespace && host.isModuleNamespaceType(t)) continue;
    if (!host.hasCapabilityMarker(t)) continue;
    let caps = directBodyCaps.get(item.ownerKey);
    if (!caps) {
      caps = new Set<string>();
      directBodyCaps.set(item.ownerKey, caps);
    }
    for (const name of host.collectCapabilityNames(t)) {
      caps.add(name);
    }
  }

  // Fixed-point propagation across same-file call edges for body-captured capabilities and ambient globals.
  const propCaps = new Map<string, Set<string>>();
  for (const [k, s] of directBodyCaps) propCaps.set(k, new Set(s));
  const propAmbient = new Set<string>(bodyAmbientNonDet);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [caller, callees] of callGraph) {
      for (const callee of callees) {
        if (propAmbient.has(callee) && !propAmbient.has(caller)) {
          propAmbient.add(caller);
          changed = true;
        }
        const calleeCaps = propCaps.get(callee);
        if (!calleeCaps || calleeCaps.size === 0) continue;
        let callerCaps = propCaps.get(caller);
        if (!callerCaps) {
          callerCaps = new Set<string>();
          propCaps.set(caller, callerCaps);
        }
        for (const cap of calleeCaps) {
          if (!callerCaps.has(cap)) {
            callerCaps.add(cap);
            changed = true;
          }
        }
      }
    }
  }

  const mergeCaps = (...lists: readonly (readonly string[] | ReadonlySet<string> | undefined)[]): string[] => {
    const set = new Set<string>();
    for (const list of lists) {
      if (!list) continue;
      for (const c of list) set.add(c);
    }
    return [...set].sort();
  };

  const symbols: QuerySymbol[] = [];

  // 1. Top-level functions
  for (const entry of [...fnEntriesByName.values(), ...anonDefaultFns]) {
    const fnType =
      (entry.decl.name ? host.getTypeAtLocation(entry.decl.name) : undefined) ??
      host.getTypeAtLocation(entry.decl);
    const sigCaps = host.collectFunctionCapabilities(entry.decl);
    const bodyCaps = propCaps.get(entry.key);
    const capabilities = mergeCaps(sigCaps, bodyCaps);
    const deterministic =
      host.isDeterministicFunction(entry.decl) &&
      capabilities.length === 0 &&
      !propAmbient.has(entry.key);
    symbols.push({
      name: entry.name,
      kind: "function",
      exported: entry.exported,
      type: fnType ? host.typeToString(fnType, entry.decl) : "unknown",
      layer: entry.layer,
      deterministic,
      capabilities,
      range: rangeOfNode(sf, entry.decl),
    });
  }

  // 2. Top-level variable declarations (const / let / var)
  for (const stmt of sf.statements) {
    if (stmt.kind !== SyntaxKind.VariableStatement) continue;
    const vs = stmt as ts.VariableStatement;
    const stmtExported = hasModifier(vs, SyntaxKind.ExportKeyword);
    for (const vd of vs.declarationList.declarations) {
      const bodyKey = constBodyKeyByDecl.get(vd);
      const bodyCaps = bodyKey ? propCaps.get(bodyKey) : undefined;
      forEachBoundId(vd.name, (id) => {
        const t = host.getTypeAtLocation(id);
        const typeCaps = t ? host.collectCapabilityNames(t) : [];
        symbols.push({
          name: id.text,
          kind: "const",
          exported: stmtExported || exportedLocals.has(id.text),
          type: t ? host.typeToString(t, vd) : "unknown",
          capabilities: mergeCaps(typeCaps, bodyCaps),
          range: rangeOfNode(sf, vd.name.kind === SyntaxKind.Identifier ? vd : id),
        });
      });
    }
  }

  // 3. Top-level type aliases
  for (const stmt of sf.statements) {
    if (stmt.kind !== SyntaxKind.TypeAliasDeclaration) continue;
    const ta = stmt as ts.TypeAliasDeclaration;
    const declType = host.getDeclaredTypeOfNode(ta.name) ?? host.getTypeFromTypeNode(ta.type);
    symbols.push({
      name: ta.name.text,
      kind: "type",
      exported: hasModifier(ta, SyntaxKind.ExportKeyword) || exportedLocals.has(ta.name.text),
      type: host.getTypeAliasString(ta),
      capabilities: declType ? host.collectCapabilityNames(declType) : [],
      range: rangeOfNode(sf, ta),
    });
  }

  // 4. Top-level interfaces (merge same-file declaration merging)
  const seenIfaces = new Map<
    string,
    {
      decl: ts.InterfaceDeclaration;
      exported: boolean;
      extendsList: string[];
      fields: QueryField[];
      methods: QueryMethod[];
    }
  >();
  for (const stmt of sf.statements) {
    if (stmt.kind !== SyntaxKind.InterfaceDeclaration) continue;
    const iface = stmt as ts.InterfaceDeclaration;
    const name = iface.name.text;
    const isExp = hasModifier(iface, SyntaxKind.ExportKeyword) || exportedLocals.has(name);
    let rec = seenIfaces.get(name);
    if (!rec) {
      rec = { decl: iface, exported: isExp, extendsList: [], fields: [], methods: [] };
      seenIfaces.set(name, rec);
    } else if (isExp) {
      rec.exported = true;
    }
    for (const ext of collectHeritageNames(sf, iface.heritageClauses, SyntaxKind.ExtendsKeyword)) {
      if (!rec.extendsList.includes(ext)) rec.extendsList.push(ext);
    }
    const ifaceType = host.getDeclaredTypeOfNode(iface.name);
    for (const m of iface.members) {
      if (m.kind === SyntaxKind.PropertySignature) {
        const ps = m as ts.PropertySignatureDeclaration;
        const mName = propertyNameText(sf, ps.name);
        const propSym = ifaceType ? host.getPropertyOfType(ifaceType, mName) : undefined;
        const propType =
          (propSym ? host.getDeclaredSymbolType(propSym) : undefined) ??
          (ps.type ? host.getTypeFromTypeNode(ps.type) : undefined) ??
          host.getTypeAtLocation(ps);
        rec.fields.push({
          name: mName,
          type: propType ? host.typeToString(propType, iface) : "unknown",
          readonly: hasModifier(ps, SyntaxKind.ReadonlyKeyword),
          private: false,
          static: false,
        });
      } else if (m.kind === SyntaxKind.MethodSignature) {
        const ms = m as ts.MethodSignatureDeclaration;
        const mName = propertyNameText(sf, ms.name);
        const propSym = ifaceType ? host.getPropertyOfType(ifaceType, mName) : undefined;
        const mType =
          (propSym ? host.getDeclaredSymbolType(propSym) : undefined) ?? host.getTypeAtLocation(ms);
        rec.methods.push({
          name: mName,
          type: mType ? host.typeToString(mType, iface) : "unknown",
        });
      }
    }
  }
  for (const [name, rec] of seenIfaces) {
    const ifaceType = host.getDeclaredTypeOfNode(rec.decl.name);
    symbols.push({
      name,
      kind: "interface",
      exported: rec.exported,
      type: ifaceType ? host.typeToString(ifaceType, rec.decl) : name,
      capabilities: ifaceType ? host.collectCapabilityNames(ifaceType) : [],
      ...(rec.extendsList.length > 0 ? { extends: rec.extendsList } : {}),
      ...(rec.fields.length > 0 ? { fields: rec.fields } : {}),
      ...(rec.methods.length > 0 ? { methods: rec.methods } : {}),
      range: rangeOfNode(sf, rec.decl),
    });
  }

  // 5. Top-level classes and their methods
  for (const stmt of sf.statements) {
    if (stmt.kind !== SyntaxKind.ClassDeclaration) continue;
    const cls = stmt as ts.ClassDeclaration;
    const clsName = cls.name?.text ?? "default";
    const clsExp =
      hasModifier(cls, SyntaxKind.ExportKeyword) ||
      (cls.name !== undefined && exportedLocals.has(clsName));
    const clsType = cls.name
      ? host.getDeclaredTypeOfNode(cls.name)
      : host.getDeclaredTypeOfNode(cls);
    const ctorSymType = cls.name ? host.getTypeAtLocation(cls.name) : host.getTypeAtLocation(cls);
    const extendsList = collectHeritageNames(sf, cls.heritageClauses, SyntaxKind.ExtendsKeyword);
    const implementsList = collectHeritageNames(sf, cls.heritageClauses, SyntaxKind.ImplementsKeyword);
    const fields: QueryField[] = [];
    const fieldCaps = new Set<string>();

    for (const member of cls.members) {
      if (member.kind === SyntaxKind.Constructor) {
        const ctor = member as ts.ConstructorDeclaration;
        for (const p of ctor.parameters) {
          const isParamProp =
            hasModifier(p, SyntaxKind.PublicKeyword) ||
            hasModifier(p, SyntaxKind.PrivateKeyword) ||
            hasModifier(p, SyntaxKind.ProtectedKeyword) ||
            hasModifier(p, SyntaxKind.ReadonlyKeyword);
          if (!isParamProp || p.name.kind !== SyntaxKind.Identifier) continue;
          const pt = host.getTypeAtLocation(p);
          if (pt) {
            for (const c of host.collectCapabilityNames(pt)) fieldCaps.add(c);
          }
          fields.push({
            name: (p.name as ts.Identifier).text,
            type: pt ? host.typeToString(pt, cls) : "unknown",
            readonly: hasModifier(p, SyntaxKind.ReadonlyKeyword),
            private: hasModifier(p, SyntaxKind.PrivateKeyword),
            static: false,
          });
        }
      } else if (member.kind === SyntaxKind.PropertyDeclaration) {
        const pd = member as ts.PropertyDeclaration;
        const pt = host.getTypeAtLocation(pd);
        if (pt) {
          for (const c of host.collectCapabilityNames(pt)) fieldCaps.add(c);
        }
        fields.push({
          name: propertyNameText(sf, pd.name),
          type: pt ? host.typeToString(pt, cls) : "unknown",
          readonly: hasModifier(pd, SyntaxKind.ReadonlyKeyword),
          private:
            hasModifier(pd, SyntaxKind.PrivateKeyword) ||
            pd.name.kind === SyntaxKind.PrivateIdentifier,
          static: hasModifier(pd, SyntaxKind.StaticKeyword),
        });
      }
    }

    const ctorSig = host.getConstructorSignatureString(cls);
    const clsCaps = mergeCaps(
      clsType ? host.collectCapabilityNames(clsType) : [],
      ctorSymType ? host.collectCapabilityNames(ctorSymType) : [],
      fieldCaps,
    );

    symbols.push({
      name: clsName,
      kind: "class",
      exported: clsExp,
      type: clsType ? host.typeToString(clsType, cls) : clsName,
      capabilities: clsCaps,
      ...(ctorSig ? { ctor: ctorSig } : {}),
      ...(extendsList.length > 0 ? { extends: extendsList } : {}),
      ...(implementsList.length > 0 ? { implements: implementsList } : {}),
      ...(fields.length > 0 ? { fields } : {}),
      range: rangeOfNode(sf, cls),
    });

    for (const m of classMethodsByClass.get(cls) ?? []) {
      const mType = host.getTypeAtLocation(m.decl);
      const sigCaps = m.decls.flatMap((d) => host.collectFunctionCapabilities(d));
      const bodyCaps = propCaps.get(m.key);
      const capabilities = mergeCaps(sigCaps, m.isStatic ? [] : m.classCaps, bodyCaps);
      const deterministic =
        m.decls.every((d) => host.isDeterministicFunction(d, m.isStatic ? undefined : m.classType)) &&
        capabilities.length === 0 &&
        !propAmbient.has(m.key);
      symbols.push({
        name: `${clsName}.${m.memberName}`,
        kind: "method",
        exported: m.exported,
        type: mType ? host.typeToString(mType, m.decl) : "unknown",
        layer: fileLayer,
        deterministic,
        capabilities,
        range: rangeOfNode(sf, m.decl),
      });
    }
  }

  // 6. Top-level enums
  for (const stmt of sf.statements) {
    if (stmt.kind !== SyntaxKind.EnumDeclaration) continue;
    const en = stmt as ts.EnumDeclaration;
    const enumType = host.getDeclaredTypeOfNode(en.name);
    symbols.push({
      name: en.name.text,
      kind: "enum",
      exported: hasModifier(en, SyntaxKind.ExportKeyword) || exportedLocals.has(en.name.text),
      type: enumType ? host.typeToString(enumType, en) : en.name.text,
      capabilities: [],
      range: rangeOfNode(sf, en),
    });
  }

  symbols.sort(
    (a, b) =>
      a.range.start.line - b.range.start.line ||
      a.range.start.col - b.range.start.col ||
      a.name.localeCompare(b.name),
  );

  return { file: absFile, diagnostics, symbols };
}

/** Extracts top-level symbols, types, layers, recursive Capability usage, and determinism over one or more TriadScript files. */
export function queryFiles(
  filePaths: readonly string[],
  opts?: QueryOptions,
): { readonly results: QueryResult[]; readonly diagnostics: Diagnostic[] } {
  const ownSession = opts?.session === undefined;
  const session = opts?.session ?? createTsSession();
  try {
    const absFiles = filePaths.map((f) => resolve(f));
    const opened = session.openForFiles(absFiles, opts?.tsconfigPath);
    const results: QueryResult[] = [];
    const allDiags: Diagnostic[] = [...opened.configDiagnostics];
    for (const absFile of absFiles) {
      const host = opened.hostsByFile.get(absFile)!;
      const res = queryLoadedSourceFile(host, absFile, opened.configDiagnostics);
      results.push(res);
      allDiags.push(...res.diagnostics.slice(opened.configDiagnostics.length));
    }
    return { results, diagnostics: allDiags };
  } finally {
    if (ownSession) session.close();
  }
}

/** Extracts top-level symbols, types, layers, recursive Capability usage, and determinism for a single TriadScript file. */
export function queryFile(filePath: string, opts?: QueryOptions): QueryResult {
  const { results } = queryFiles([filePath], opts);
  return results[0]!;
}
