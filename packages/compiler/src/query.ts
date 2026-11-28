// TriadScript symbol query: extracts declaration metadata, layers, Capabilities, and strict/rt determinism.
// Does NOT crawl function bodies or cross-file call graphs (enforced structurally by E5002 top-level Capability ban).
import { resolve } from "node:path";
import {
  forEachBoundIdentifier,
  rangeOfNode,
  scanLeadingLayerDirective,
  unwrapParens,
  type Layer,
} from "./ast-utils.ts";
import { dedupeDiagnostics, type Diagnostic, type Range } from "./diagnostics.ts";
import { checkLoadedSourceFileWithStrict } from "./overlay.ts";
import { getFunctionDeclUnsafe } from "./strict-context.ts";
import {
  SyntaxKind,
  createTsSession,
  type Node,
  type SourceFile,
  type TsHostSession,
  type TsProjectHost,
  type ts,
} from "./ts-host.ts";
import { getTypeAnalyzer } from "./type-analysis.ts";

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
  readonly static?: boolean;
  readonly type: string;
  readonly layer?: Layer;
  readonly unsafe?: boolean;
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

function hasModifier(
  node: { readonly modifiers?: readonly ts.ModifierLike[] },
  kind: SyntaxKind,
): boolean {
  return !!node.modifiers?.some((m) => m.kind === kind);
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
      const inner = unwrapParens((stmt as ts.ExportAssignment).expression);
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

function mergeCaps(...lists: readonly (readonly string[] | undefined)[]): string[] {
  const set = new Set<string>();
  for (const list of lists) {
    if (!list) continue;
    for (const c of list) set.add(c);
  }
  return [...set].sort();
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
  const ta = getTypeAnalyzer(host);
  const { result: checked, strict } = checkLoadedSourceFileWithStrict(host, absFile);
  const diagnostics = dedupeDiagnostics([...configDiagnostics, ...checked.diagnostics]);

  const fileDir = scanLeadingLayerDirective(sf.statements);
  const fileLayer: Layer = fileDir?.layer ?? "managed";
  const exportedLocals = collectExportedLocalNames(sf);
  const e5001Locs = checked.diagnostics
    .filter((d) => d.code === "E5001")
    .map((d) => d.range.start);

  const symbols: QuerySymbol[] = [];

  // 1. Top-level functions (deduplicate overloads, preferring implementation with body).
  interface FnEntry {
    readonly name: string;
    readonly decl: ts.FunctionDeclaration;
    readonly exported: boolean;
    readonly layer: Layer;
  }
  const fnEntriesByName = new Map<string, FnEntry>();
  const anonDefaultFns: FnEntry[] = [];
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
      anonDefaultFns.push({ name: "default", decl: fn, exported: isExp, layer });
      continue;
    }
    const name = fn.name.text;
    const prev = fnEntriesByName.get(name);
    if (!prev) {
      fnEntriesByName.set(name, { name, decl: fn, exported: isExp, layer });
    } else if (fn.body) {
      fnEntriesByName.set(name, { name, decl: fn, exported: prev.exported || isExp, layer });
    } else if (isExp && !prev.exported) {
      fnEntriesByName.set(name, { ...prev, exported: true });
    }
  }

  for (const entry of [...fnEntriesByName.values(), ...anonDefaultFns]) {
    const fnType =
      (entry.decl.name ? host.getTypeAtLocation(entry.decl.name) : undefined) ??
      host.getTypeAtLocation(entry.decl);
    const capabilities = ta.collectFunctionCapabilities(entry.decl);
    const isUnsafe =
      (entry.layer === "strict" || entry.layer === "rt") && getFunctionDeclUnsafe(entry.decl);
    // `deterministic` is emitted exclusively for strict/rt functions (undefined for managed).
    const deterministic =
      entry.layer === "strict" || entry.layer === "rt"
        ? !isUnsafe &&
          capabilities.length === 0 &&
          !ta.hasNonDeterministicSignature(entry.decl) &&
          !e5001Locs.some((loc) => spanContainsPos(sf, entry.decl, loc.line, loc.col)) &&
          strict.validStrictFns.has(entry.decl)
        : undefined;
    symbols.push({
      name: entry.name,
      kind: "function",
      exported: entry.exported,
      type: fnType ? host.typeToString(fnType, entry.decl) : "unknown",
      layer: entry.layer,
      ...(isUnsafe ? { unsafe: true } : {}),
      ...(deterministic !== undefined ? { deterministic } : {}),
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
      forEachBoundIdentifier(vd.name, (id) => {
        const t = host.getTypeAtLocation(id);
        symbols.push({
          name: id.text,
          kind: "const",
          exported: stmtExported || exportedLocals.has(id.text),
          type: t ? host.typeToString(t, vd) : "unknown",
          capabilities: t ? ta.collectCapabilityNames(t) : [],
          range: rangeOfNode(sf, vd.name.kind === SyntaxKind.Identifier ? vd : id),
        });
      });
    }
  }

  // 3. Top-level type aliases
  for (const stmt of sf.statements) {
    if (stmt.kind !== SyntaxKind.TypeAliasDeclaration) continue;
    const taDecl = stmt as ts.TypeAliasDeclaration;
    const declType = host.getDeclaredTypeOfNode(taDecl.name) ?? host.getTypeFromTypeNode(taDecl.type);
    symbols.push({
      name: taDecl.name.text,
      kind: "type",
      exported: hasModifier(taDecl, SyntaxKind.ExportKeyword) || exportedLocals.has(taDecl.name.text),
      type: ta.getTypeAliasString(taDecl),
      capabilities: declType ? ta.collectCapabilityNames(declType) : [],
      range: rangeOfNode(sf, taDecl),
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
      fieldNames: Set<string>;
      methods: QueryMethod[];
      methodNames: Set<string>;
    }
  >();
  for (const stmt of sf.statements) {
    if (stmt.kind !== SyntaxKind.InterfaceDeclaration) continue;
    const iface = stmt as ts.InterfaceDeclaration;
    const name = iface.name.text;
    const isExp = hasModifier(iface, SyntaxKind.ExportKeyword) || exportedLocals.has(name);
    let rec = seenIfaces.get(name);
    if (!rec) {
      rec = {
        decl: iface,
        exported: isExp,
        extendsList: [],
        fields: [],
        fieldNames: new Set(),
        methods: [],
        methodNames: new Set(),
      };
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
        if (rec.fieldNames.has(mName)) continue;
        rec.fieldNames.add(mName);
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
        if (rec.methodNames.has(mName)) continue;
        rec.methodNames.add(mName);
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
      capabilities: ifaceType ? ta.collectCapabilityNames(ifaceType) : [],
      ...(rec.extendsList.length > 0 ? { extends: rec.extendsList } : {}),
      ...(rec.fields.length > 0 ? { fields: rec.fields } : {}),
      ...(rec.methods.length > 0 ? { methods: rec.methods } : {}),
      range: rangeOfNode(sf, rec.decl),
    });
  }

  // 5. Top-level classes and their methods (classes/methods are always managed and have no `deterministic` field)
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
    const clsInstanceCaps = clsType ? ta.collectCapabilityNames(clsType) : [];
    const extendsList = collectHeritageNames(sf, cls.heritageClauses, SyntaxKind.ExtendsKeyword);
    const implementsList = collectHeritageNames(sf, cls.heritageClauses, SyntaxKind.ImplementsKeyword);
    const fields: QueryField[] = [];
    const fieldCaps: string[] = [];

    interface MethodRec {
      readonly memberName: string;
      decl: ts.MethodDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration;
      readonly decls: (ts.MethodDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration)[];
      readonly exported: boolean;
      readonly isStatic: boolean;
    }
    const methodsByKey = new Map<string, MethodRec>();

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
          if (pt) fieldCaps.push(...ta.collectHeldCapabilityNames(pt));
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
        if (pt) fieldCaps.push(...ta.collectHeldCapabilityNames(pt));
        fields.push({
          name: propertyNameText(sf, pd.name),
          type: pt ? host.typeToString(pt, cls) : "unknown",
          readonly: hasModifier(pd, SyntaxKind.ReadonlyKeyword),
          private:
            hasModifier(pd, SyntaxKind.PrivateKeyword) ||
            pd.name.kind === SyntaxKind.PrivateIdentifier,
          static: hasModifier(pd, SyntaxKind.StaticKeyword),
        });
      } else if (
        member.kind === SyntaxKind.MethodDeclaration ||
        member.kind === SyntaxKind.GetAccessor ||
        member.kind === SyntaxKind.SetAccessor
      ) {
        const m = member as
          | ts.MethodDeclaration
          | ts.GetAccessorDeclaration
          | ts.SetAccessorDeclaration;
        const mName = propertyNameText(sf, m.name);
        const isStatic = hasModifier(m, SyntaxKind.StaticKeyword);
        const isPrivate =
          hasModifier(m, SyntaxKind.PrivateKeyword) || m.name.kind === SyntaxKind.PrivateIdentifier;
        const key = `${isStatic ? "static:" : ""}${mName}`;
        const prev = methodsByKey.get(key);
        if (!prev) {
          methodsByKey.set(key, {
            memberName: mName,
            decl: m,
            decls: [m],
            exported: clsExp && !isPrivate,
            isStatic,
          });
        } else {
          prev.decls.push(m);
          if (
            (m.kind === SyntaxKind.GetAccessor && prev.decl.kind === SyntaxKind.SetAccessor) ||
            (m.kind === SyntaxKind.MethodDeclaration && m.body !== undefined && prev.decl.body === undefined)
          ) {
            prev.decl = m;
          }
        }
      }
    }

    const ctorSig = ta.getConstructorSignatureString(cls);
    const clsCaps = mergeCaps(
      clsInstanceCaps,
      ta.collectConstructorCapabilities(cls),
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

    for (const m of methodsByKey.values()) {
      const mType = host.getTypeAtLocation(m.decl);
      const sigCaps = m.decls.flatMap((d) => ta.collectFunctionCapabilities(d));
      const capabilities = mergeCaps(sigCaps, m.isStatic ? [] : clsInstanceCaps);
      symbols.push({
        name: `${clsName}.${m.memberName}`,
        kind: "method",
        exported: m.exported,
        static: m.isStatic,
        type: mType ? host.typeToString(mType, m.decl) : "unknown",
        layer: "managed",
        capabilities,
        range: rangeOfNode(sf, m.decl),
      });
    }
  }

  // 6. Top-level enums (deduplicate declaration-merged enums)
  const seenEnums = new Map<string, { decl: ts.EnumDeclaration; exported: boolean }>();
  for (const stmt of sf.statements) {
    if (stmt.kind !== SyntaxKind.EnumDeclaration) continue;
    const en = stmt as ts.EnumDeclaration;
    const name = en.name.text;
    const isExp = hasModifier(en, SyntaxKind.ExportKeyword) || exportedLocals.has(name);
    const prev = seenEnums.get(name);
    if (!prev) seenEnums.set(name, { decl: en, exported: isExp });
    else if (isExp) prev.exported = true;
  }
  for (const [name, rec] of seenEnums) {
    const enumType = host.getDeclaredTypeOfNode(rec.decl.name);
    symbols.push({
      name,
      kind: "enum",
      exported: rec.exported,
      type: enumType ? host.typeToString(enumType, rec.decl) : name,
      capabilities: [],
      range: rangeOfNode(sf, rec.decl),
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

/** Extracts top-level symbols, types, layers, Capabilities, and strict/rt determinism over one or more TriadScript files. */
export function queryFiles(
  filePaths: readonly string[],
  opts?: QueryOptions,
): { readonly results: QueryResult[]; readonly diagnostics: Diagnostic[] } {
  if (filePaths.length === 0) return { results: [], diagnostics: [] };
  const ownSession = opts?.session === undefined;
  const session = opts?.session ?? createTsSession();
  try {
    const absFiles = filePaths.map((f) => resolve(f));
    const opened = session.openForFiles(absFiles, opts?.tsconfigPath);
    const results: QueryResult[] = [];
    const allDiags: Diagnostic[] = [...opened.configDiagnostics];
    for (const absFile of absFiles) {
      const host = opened.hostsByFile.get(absFile)!;
      const fileConfigDiags = opened.configDiagnosticsByFile.get(absFile) ?? [];
      const res = queryLoadedSourceFile(host, absFile, fileConfigDiags);
      results.push(res);
      allDiags.push(...res.diagnostics.slice(fileConfigDiags.length));
    }
    return { results, diagnostics: dedupeDiagnostics(allDiags) };
  } finally {
    if (ownSession) session.close();
  }
}

/** Extracts top-level symbols, types, layers, Capabilities, and strict/rt determinism for a single TriadScript file. */
export function queryFile(filePath: string, opts?: QueryOptions): QueryResult {
  const { results } = queryFiles([filePath], opts);
  return results[0]!;
}
