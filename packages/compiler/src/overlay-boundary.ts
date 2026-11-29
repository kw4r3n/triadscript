// Layer/module boundary, C FFI import/re-export, ambient global, and capability-forge overlay checks (E5001-E5003, E7002).
import { dirname, resolve } from "node:path";
import {
  ALL_ASSIGNMENT_OPS,
  BANNED_AMBIENT_GLOBALS,
  BANNED_AMBIENT_MEMBERS,
  BANNED_MEMBER_NAMES,
  CAP_MINTER_NAMES,
  CORE_INTERNAL_MARKERS,
  HOST_CAPABILITY_MARKERS,
  extractStringLiteralKeys,
  getStaticObjectLitPropKey,
  getStaticStringLiteral,
  isParameterProperty,
  isPlainObjectBindingSource,
  isPropertyAccessBase,
  scanLeadingDirectives,
  scanLeadingLayerDirective,
  unwrapParentParens,
  unwrapParens,
  type EmitNodeFn,
  type Layer,
} from "./ast-utils.ts";
import type { DestructAssignCheck, ForOfDestructCheck } from "./overlay-any.ts";
import {
  BUNDLED_CORE_INTERNAL_ENTRY,
  resolveTriadCoreInternalEntry,
} from "./pkg-resolve.ts";
import {
  NodeFlags,
  SyntaxKind,
  relativeImportCandidates,
  safeRealpath,
  type Node,
  type SourceFile,
  type TsProjectHost,
  type Type,
  type ts,
} from "./ts-host.ts";
import type { TriadCorePrimitive, TypeAnalyzer } from "./type-analysis.ts";

export type EmitCoreMemberValueRefFn = (
  kind: TriadCorePrimitive,
  targetNode: Node,
  reason?: string,
  subject?: string,
) => boolean;

export interface FileBoundaryPrologue {
  readonly fileLayer: Layer;
  readonly acceptedDirectiveStmts: Set<Node>;
  readonly rtOverloadFnNames: ReadonlySet<string>;
  readonly isCoreInternalSpec: (spec: string) => boolean;
}

/**
 * Validates file-top directives, C FFI module declarations/imports/re-exports (E7002),
 * and `@triad/core/internal` import/re-export prohibitions (E5003).
 */
export function validateFileBoundaryDeclsAndImports(params: {
  readonly sf: SourceFile;
  readonly canonFile: string;
  readonly emitNode: EmitNodeFn;
}): FileBoundaryPrologue {
  const { sf, canonFile, emitNode } = params;

  // Scan leading file-level directive ("use owned" / "use rt"; "use unsafe" is forbidden at file top).
  const acceptedDirectiveStmts = new Set<Node>();
  const fileDirs = scanLeadingDirectives(sf.statements);
  const fileLayer: Layer = fileDirs.layer ?? "managed";
  if (fileDirs.layerStmt) acceptedDirectiveStmts.add(fileDirs.layerStmt);

  // Pre-scan top-level named FunctionDeclarations so overload declarations inherit "use rt".
  const rtOverloadFnNames = new Set<string>();
  for (const stmt of sf.statements) {
    if (stmt.kind !== SyntaxKind.FunctionDeclaration) continue;
    const fn = stmt as ts.FunctionDeclaration;
    if (!fn.name || !fn.body) continue;
    if (scanLeadingLayerDirective(fn.body.statements)?.layer === "rt") {
      rtOverloadFnNames.add(fn.name.text);
    }
  }

  const sfDir = dirname(canonFile);
  const installedCoreInternal = safeRealpath(resolveTriadCoreInternalEntry(sfDir));
  const isCoreInternalSpec = (spec: string): boolean => {
    if (spec === "@triad/core/internal" || spec.startsWith("@triad/core/internal/")) return true;
    if (spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/")) {
      const base = resolve(sfDir, spec);
      for (const cand of [...relativeImportCandidates(sfDir, spec), `${base}.js`, `${base}.mjs`]) {
        const target = safeRealpath(cand);
        if (target === BUNDLED_CORE_INTERNAL_ENTRY || target === installedCoreInternal) return true;
      }
    }
    return false;
  };

  const cImportedLocals = new Set<string>();
  for (const stmt of sf.statements) {
    if (stmt.kind === SyntaxKind.ModuleDeclaration) {
      const md = stmt as ts.ModuleDeclaration;
      if (md.name.kind === SyntaxKind.StringLiteral && (md.name as ts.StringLiteral).text.startsWith("c:")) {
        emitNode(
          "E7002",
          md,
          `'declare module "${(md.name as ts.StringLiteral).text}"' is only allowed in ambient '*.c.d.ts' files`,
          { kind: "cdecl-in-ts", spec: (md.name as ts.StringLiteral).text },
        );
      }
    } else if (stmt.kind === SyntaxKind.ImportDeclaration) {
      const imp = stmt as ts.ImportDeclaration;
      if (imp.moduleSpecifier.kind === SyntaxKind.StringLiteral) {
        const spec = (imp.moduleSpecifier as ts.StringLiteral).text;
        if (isCoreInternalSpec(spec)) {
          emitNode(
            "E5003",
            imp,
            `Importing internal runtime module '${spec}' is forbidden in user code`,
            { kind: "internal-import", spec },
          );
        }
        if (spec.startsWith("c:")) {
          const ic = imp.importClause;
          if (!ic) {
            emitNode("E7002", imp, `Side-effect import from '${spec}' is forbidden; use named imports`, {
              kind: "c-import-side-effect",
              spec,
            });
          } else {
            if (ic.name) {
              emitNode("E7002", ic.name, `Default import from '${spec}' is forbidden; use named imports`, {
                kind: "c-import-default",
                spec,
              });
            }
            if (ic.namedBindings?.kind === SyntaxKind.NamespaceImport) {
              emitNode(
                "E7002",
                ic.namedBindings,
                `Namespace import from '${spec}' is forbidden; use named imports`,
                { kind: "c-import-namespace", spec },
              );
            } else if (ic.namedBindings?.kind === SyntaxKind.NamedImports) {
              for (const el of (ic.namedBindings as ts.NamedImports).elements) {
                cImportedLocals.add(el.name.text);
              }
            }
          }
        }
      }
    } else if (stmt.kind === SyntaxKind.ExportDeclaration) {
      const ed = stmt as ts.ExportDeclaration;
      if (ed.moduleSpecifier?.kind === SyntaxKind.StringLiteral) {
        const spec = (ed.moduleSpecifier as ts.StringLiteral).text;
        if (isCoreInternalSpec(spec)) {
          emitNode(
            "E5003",
            ed,
            `Re-exporting internal runtime module '${spec}' is forbidden in user code`,
            { kind: "internal-import", spec },
          );
        }
        if (spec.startsWith("c:")) {
          emitNode(
            "E7002",
            ed,
            `Re-exporting from C module '${spec}' is forbidden; wrap C symbols in TriadScript functions`,
            { kind: "c-reexport", spec },
          );
        }
      } else if (!ed.moduleSpecifier && ed.exportClause?.kind === SyntaxKind.NamedExports) {
        for (const el of (ed.exportClause as ts.NamedExports).elements) {
          const localName = (el.propertyName ?? el.name).text;
          if (cImportedLocals.has(localName)) {
            emitNode(
              "E7002",
              el,
              `Re-exporting imported C symbol '${localName}' is forbidden; wrap it in a TriadScript function`,
              { kind: "c-reexport", name: localName },
            );
          }
        }
      }
    } else if (stmt.kind === SyntaxKind.ExportAssignment) {
      const ea = stmt as ts.ExportAssignment;
      const inner = unwrapParens(ea.expression);
      if (inner.kind === SyntaxKind.Identifier && cImportedLocals.has((inner as ts.Identifier).text)) {
        emitNode(
          "E7002",
          ea,
          `Re-exporting imported C symbol '${(inner as ts.Identifier).text}' is forbidden; wrap it in a TriadScript function`,
          { kind: "c-reexport", name: (inner as ts.Identifier).text },
        );
      }
    }
  }

  return { fileLayer, acceptedDirectiveStmts, rtOverloadFnNames, isCoreInternalSpec };
}

interface GlobalIdCheck {
  readonly id: ts.Identifier;
  readonly targetNode: Node;
  readonly shorthandNode?: Node;
}

interface BareNamespaceCheck {
  readonly node: Node;
  readonly shorthandNode?: Node;
  readonly ambientId?: ts.Identifier;
  readonly staticElemParent?: { readonly ea: ts.ElementAccessExpression; readonly key: string };
}

interface BannedMemberCheck {
  readonly typeNode: Node;
  readonly skipNode?: Node;
  readonly memberName?: string;
  readonly keyExpr?: Node;
  readonly targetNode: Node;
  readonly ambientBaseId?: ts.Identifier;
}

interface CapMintSymbolCheck {
  readonly node: Node;
  readonly shorthandNode?: Node;
  readonly inTestBlock: boolean;
}

export interface BoundaryVerificationResult {
  readonly batchSymbolsMs: number;
  readonly symbolNodeCount: number;
  readonly ambientErrorSpans: ReadonlySet<number>;
  readonly e5001TargetNodes: ReadonlySet<Node>;
}

/** Queues and verifies E5001 (ambient globals/members), E5002 (top-level state/capabilities), and E5003 (forging/minting) checks. */
export function createBoundaryChecker(params: {
  readonly host: TsProjectHost;
  readonly sf: SourceFile;
  readonly ta: TypeAnalyzer;
  readonly emitNode: EmitNodeFn;
  readonly queueType: (n: Node) => void;
}) {
  const { host, sf, ta, emitNode, queueType } = params;

  const topLevelConstCapChecks: ts.VariableDeclaration[] = [];
  const topLevelExportDefaultCapChecks: ts.ExportAssignment[] = [];
  const topLevelStaticFieldCapChecks: ts.PropertyDeclaration[] = [];

  const globalIdChecks: GlobalIdCheck[] = [];
  const bareNamespaceChecks: BareNamespaceCheck[] = [];
  const bannedMemberChecks: BannedMemberCheck[] = [];
  const corePropValueChecks: ts.PropertyAccessExpression[] = [];
  const inTestCapObjChecks: Node[] = [];
  const capMintSymbolChecks: CapMintSymbolCheck[] = [];

  const queueTopCapBindingNodes = (name: ts.BindingName | undefined): void => {
    if (!name) return;
    if (name.kind === SyntaxKind.Identifier) {
      queueType(name);
      return;
    }
    if (
      name.kind === SyntaxKind.ObjectBindingPattern ||
      name.kind === SyntaxKind.ArrayBindingPattern
    ) {
      for (const el of (name as ts.ObjectBindingPattern | ts.ArrayBindingPattern).elements) {
        if ((el as Node).kind !== SyntaxKind.BindingElement) continue;
        const be = el as ts.BindingElement;
        if (be.initializer) queueType(be.initializer);
        queueTopCapBindingNodes(be.name);
      }
    }
  };

  /** Scans top-level statements (and non-ambient namespaces) for mutable/resource bindings (E5002) and queues capability checks. */
  const scanTopLevelStatements = (stmts: readonly ts.Statement[]): void => {
    for (const stmt of stmts) {
      if (stmt.kind === SyntaxKind.VariableStatement) {
        const vs = stmt as ts.VariableStatement;
        const isAmbient =
          (vs.flags & NodeFlags.Ambient) !== 0 ||
          !!vs.modifiers?.some((m) => m.kind === SyntaxKind.DeclareKeyword);
        const declList = vs.declarationList;
        const flags = declList.flags;
        const isConstOnly = (flags & NodeFlags.Const) !== 0 && (flags & NodeFlags.Using) === 0;
        if (!isConstOnly) {
          emitNode(
            "E5002",
            declList,
            "Mutable or resource top-level binding is forbidden; use const or pass state explicitly",
            { kind: (flags & NodeFlags.Using) !== 0 ? "resource" : "var" },
          );
        } else if (!isAmbient) {
          for (const vd of declList.declarations) {
            if (!vd.initializer) continue;
            queueTopCapBindingNodes(vd.name);
            queueType(vd.initializer);
            topLevelConstCapChecks.push(vd);
          }
        }
      } else if (stmt.kind === SyntaxKind.ExportAssignment) {
        const ea = stmt as ts.ExportAssignment;
        if ((ea.flags & NodeFlags.Ambient) === 0 && !ea.isExportEquals) {
          queueType(ea.expression);
          topLevelExportDefaultCapChecks.push(ea);
        }
      } else if (stmt.kind === SyntaxKind.ClassDeclaration) {
        const cls = stmt as ts.ClassDeclaration;
        const isAmbient =
          (cls.flags & NodeFlags.Ambient) !== 0 ||
          !!cls.modifiers?.some((m) => m.kind === SyntaxKind.DeclareKeyword);
        if (!isAmbient) {
          for (const member of cls.members) {
            if (member.kind !== SyntaxKind.PropertyDeclaration) continue;
            const pd = member as ts.PropertyDeclaration;
            const isStatic = !!pd.modifiers?.some((m) => m.kind === SyntaxKind.StaticKeyword);
            const isDecl = !!pd.modifiers?.some((m) => m.kind === SyntaxKind.DeclareKeyword);
            if (!isStatic || isDecl) continue;
            queueType(pd);
            if (pd.initializer) queueType(pd.initializer);
            topLevelStaticFieldCapChecks.push(pd);
          }
        }
      } else if (stmt.kind === SyntaxKind.ModuleDeclaration) {
        const md = stmt as ts.ModuleDeclaration;
        const isAmbient =
          (md.flags & NodeFlags.Ambient) !== 0 ||
          !!md.modifiers?.some((m) => m.kind === SyntaxKind.DeclareKeyword);
        if (!isAmbient) {
          let body: ts.ModuleBody | undefined = md.body;
          while (body?.kind === SyntaxKind.ModuleDeclaration) {
            const innerMd = body as ts.ModuleDeclaration;
            if (
              (innerMd.flags & NodeFlags.Ambient) !== 0 ||
              innerMd.modifiers?.some((m) => m.kind === SyntaxKind.DeclareKeyword)
            ) {
              body = undefined;
              break;
            }
            body = innerMd.body;
          }
          if (body?.kind === SyntaxKind.ModuleBlock) {
            scanTopLevelStatements((body as ts.ModuleBlock).statements);
          }
        }
      }
    }
  };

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

  const ambientMemberIdOf = (expr: Node): ts.Identifier | undefined => {
    const inner = unwrapParens(expr);
    if (inner.kind === SyntaxKind.Identifier && BANNED_AMBIENT_MEMBERS.has((inner as ts.Identifier).text)) {
      return inner as ts.Identifier;
    }
    return undefined;
  };

  const getStaticElemAccessParent = (
    node: Node,
  ): { readonly ea: ts.ElementAccessExpression; readonly key: string } | undefined => {
    const cur = unwrapParentParens(node);
    const p = cur.parent;
    if (p?.kind !== SyntaxKind.ElementAccessExpression) return undefined;
    const ea = p as ts.ElementAccessExpression;
    if (ea.expression !== cur) return undefined;
    const key = getStaticStringLiteral(ea.argumentExpression);
    return key !== undefined ? { ea, key } : undefined;
  };

  const queueBareNamespaceCheck = (node: Node, ambientId?: ts.Identifier): void => {
    if (isPropertyAccessBase(node) || isPlainObjectBindingSource(node)) return;
    const staticElemParent = getStaticElemAccessParent(node);
    bareNamespaceChecks.push({
      node,
      ...(ambientId ? { ambientId } : {}),
      ...(staticElemParent ? { staticElemParent } : {}),
    });
  };

  const emitForgedMarker = (key: string, reportNode: Node, inTestBlock: boolean): boolean => {
    if (CORE_INTERNAL_MARKERS.has(key)) {
      emitNode(
        "E5003",
        reportNode,
        `Forging internal TriadScript capability/handle marker '${key}' is forbidden in user code`,
        { kind: "capability-forge", marker: key },
      );
      return true;
    }
    if (key === "__triadCapability" && !inTestBlock) {
      emitNode(
        "E5003",
        reportNode,
        "Forging Capability marker '__triadCapability' is forbidden outside top-level 'test(...)'; pass capabilities as parameters",
        { kind: "capability-forge", marker: key },
      );
      return true;
    }
    return false;
  };

  const checkPropNameForForge = (
    propName: ts.PropertyName,
    reportNode: Node,
    inTestBlock: boolean,
  ): string | undefined => {
    const staticKey = getStaticObjectLitPropKey(propName);
    if (staticKey !== undefined) {
      emitForgedMarker(staticKey, reportNode, inTestBlock);
      return staticKey;
    }
    return undefined;
  };

  const checkClassForge = (
    cls: ts.ClassDeclaration | ts.ClassExpression,
    inTestBlock: boolean,
  ): void => {
    for (const member of cls.members) {
      if (
        member.kind === SyntaxKind.PropertyDeclaration ||
        member.kind === SyntaxKind.MethodDeclaration ||
        member.kind === SyntaxKind.GetAccessor ||
        member.kind === SyntaxKind.SetAccessor
      ) {
        const m = member as
          | ts.PropertyDeclaration
          | ts.MethodDeclaration
          | ts.GetAccessorDeclaration
          | ts.SetAccessorDeclaration;
        const isDecl = !!m.modifiers?.some((mod) => mod.kind === SyntaxKind.DeclareKeyword);
        if (!isDecl && m.name) checkPropNameForForge(m.name, m, inTestBlock);
      } else if (member.kind === SyntaxKind.Constructor) {
        const ctor = member as ts.ConstructorDeclaration;
        for (const p of ctor.parameters) {
          if (isParameterProperty(p) && p.name.kind === SyntaxKind.Identifier) {
            emitForgedMarker((p.name as ts.Identifier).text, p, inTestBlock);
          }
        }
      }
    }
  };

  const checkObjectLiteralForge = (
    objLit: ts.ObjectLiteralExpression,
    inTestBlock: boolean,
  ): void => {
    let hasGenericCapProp = false;
    for (const prop of objLit.properties) {
      if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
        const spNameNode = (prop as ts.ShorthandPropertyAssignment).name;
        if (spNameNode.kind === SyntaxKind.Identifier) {
          const spName = (spNameNode as ts.Identifier).text;
          emitForgedMarker(spName, prop, inTestBlock);
          if (spName === "__triadCapability") hasGenericCapProp = true;
        }
      } else if (
        prop.kind === SyntaxKind.PropertyAssignment ||
        prop.kind === SyntaxKind.MethodDeclaration ||
        prop.kind === SyntaxKind.GetAccessor ||
        prop.kind === SyntaxKind.SetAccessor
      ) {
        const p = prop as
          | ts.PropertyAssignment
          | ts.MethodDeclaration
          | ts.GetAccessorDeclaration
          | ts.SetAccessorDeclaration;
        if (p.name) {
          const key = checkPropNameForForge(p.name, p, inTestBlock);
          if (key === "__triadCapability") hasGenericCapProp = true;
        }
      }
    }
    if (inTestBlock && hasGenericCapProp) {
      queueType(objLit);
      inTestCapObjChecks.push(objLit);
    }
  };

  const checkAssignmentForge = (bin: ts.BinaryExpression, inTestBlock: boolean): void => {
    if (!ALL_ASSIGNMENT_OPS.has(bin.operatorToken.kind)) return;
    const lhsInner = unwrapParens(bin.left);
    if (lhsInner.kind === SyntaxKind.PropertyAccessExpression) {
      emitForgedMarker((lhsInner as ts.PropertyAccessExpression).name.text, bin, inTestBlock);
    } else if (lhsInner.kind === SyntaxKind.ElementAccessExpression) {
      const ea = lhsInner as ts.ElementAccessExpression;
      const staticKey = getStaticStringLiteral(ea.argumentExpression);
      if (staticKey !== undefined) {
        emitForgedMarker(staticKey, bin, inTestBlock);
      }
    }
  };

  const recordBindingElement = (
    be: ts.BindingElement,
    pat: Node,
    initExpr: Node | undefined,
    staticKey: string | undefined,
  ): void => {
    const ambientBaseId = initExpr ? ambientMemberIdOf(initExpr) : undefined;
    if (staticKey !== undefined) {
      if (BANNED_MEMBER_NAMES.has(staticKey)) {
        bannedMemberChecks.push({
          typeNode: pat,
          ...(initExpr ? { skipNode: initExpr } : {}),
          memberName: staticKey,
          targetNode: be,
          ...(ambientBaseId ? { ambientBaseId } : {}),
        });
      }
    } else if (be.propertyName?.kind === SyntaxKind.ComputedPropertyName) {
      const keyExpr = (be.propertyName as ts.ComputedPropertyName).expression;
      bannedMemberChecks.push({
        typeNode: pat,
        ...(initExpr ? { skipNode: initExpr } : {}),
        keyExpr,
        targetNode: be,
        ...(ambientBaseId ? { ambientBaseId } : {}),
      });
    }
  };

  const recordPropertyAccess = (pa: ts.PropertyAccessExpression, inTestBlock: boolean): void => {
    if (CAP_MINTER_NAMES.has(pa.name.text)) {
      capMintSymbolChecks.push({ node: pa, inTestBlock });
    }
    if (BANNED_MEMBER_NAMES.has(pa.name.text)) {
      queueType(pa.expression);
      const ambientBaseId = ambientMemberIdOf(pa.expression);
      bannedMemberChecks.push({
        typeNode: pa.expression,
        skipNode: pa.expression,
        memberName: pa.name.text,
        targetNode: pa,
        ...(ambientBaseId ? { ambientBaseId } : {}),
      });
    }
    queueBareNamespaceCheck(pa);
  };

  const recordElementAccess = (
    ea: ts.ElementAccessExpression,
    staticKey: string | undefined,
  ): void => {
    if (staticKey !== undefined && BANNED_MEMBER_NAMES.has(staticKey)) {
      queueType(ea.expression);
      const ambientBaseId = ambientMemberIdOf(ea.expression);
      bannedMemberChecks.push({
        typeNode: ea.expression,
        skipNode: ea.expression,
        memberName: staticKey,
        targetNode: ea,
        ...(ambientBaseId ? { ambientBaseId } : {}),
      });
    } else if (staticKey === undefined) {
      const keyExpr = ea.argumentExpression;
      queueType(ea.expression);
      const ambientBaseId = ambientMemberIdOf(ea.expression);
      bannedMemberChecks.push({
        typeNode: ea.expression,
        skipNode: ea.expression,
        keyExpr,
        targetNode: ea,
        ...(ambientBaseId ? { ambientBaseId } : {}),
      });
    }
    queueBareNamespaceCheck(ea);
  };

  const recordCorePropValue = (pa: ts.PropertyAccessExpression): void => {
    corePropValueChecks.push(pa);
  };

  const recordShorthand = (
    sp: ts.ShorthandPropertyAssignment,
    id: ts.Identifier,
    inTestBlock: boolean,
  ): void => {
    if (CAP_MINTER_NAMES.has(id.text)) {
      capMintSymbolChecks.push({ node: sp, shorthandNode: sp, inTestBlock });
    }
    if (BANNED_AMBIENT_GLOBALS.has(id.text)) {
      globalIdChecks.push({ id, targetNode: sp, shorthandNode: sp });
    }
    bareNamespaceChecks.push({
      node: sp,
      shorthandNode: sp,
      ...(BANNED_AMBIENT_MEMBERS.has(id.text) ? { ambientId: id } : {}),
    });
  };

  const recordIdentifier = (id: ts.Identifier, inTestBlock: boolean): void => {
    if (CAP_MINTER_NAMES.has(id.text)) {
      capMintSymbolChecks.push({ node: id, inTestBlock });
    }
    if (BANNED_AMBIENT_GLOBALS.has(id.text)) {
      globalIdChecks.push({ id, targetNode: id });
    }
    queueBareNamespaceCheck(id, BANNED_AMBIENT_MEMBERS.has(id.text) ? id : undefined);
  };

  /** Checks E5002 top-level `const`, `export default`, and static class fields holding Capabilities. */
  const checkTopLevelCapabilities = (typeOf: (n: Node) => Type | undefined): void => {
    const reportedTopCapNodes = new Set<Node>();
    const emitTopLevelCap = (reportNode: Node, hitType: Type): void => {
      if (reportedTopCapNodes.has(reportNode)) return;
      reportedTopCapNodes.add(reportNode);
      const typeStr = host.typeToString(hitType);
      emitNode(
        "E5002",
        reportNode,
        `Top-level capability binding '${typeStr}' is forbidden; pass capabilities explicitly as parameters`,
        { kind: "top-level-capability", type: typeStr },
      );
    };

    // shortcut: top-level Capability check inspects bound identifier types, direct initializers, and binding defaults (not `: unknown`-masked nested destructuring).
    const checkTopLevelBindingCap = (
      name: ts.BindingName,
      initExpr: Node | undefined,
      reportNode: Node,
    ): void => {
      if (name.kind === SyntaxKind.Identifier) {
        const idType = typeOf(name);
        if (idType && ta.hasHeldCapability(idType)) {
          emitTopLevelCap(reportNode, idType);
          return;
        }
        const initType = initExpr ? typeOf(initExpr) : undefined;
        if (initType && ta.hasHeldCapability(initType)) {
          emitTopLevelCap(reportNode, initType);
        }
        return;
      }
      if (
        name.kind === SyntaxKind.ObjectBindingPattern ||
        name.kind === SyntaxKind.ArrayBindingPattern
      ) {
        for (const el of (name as ts.ObjectBindingPattern | ts.ArrayBindingPattern).elements) {
          if ((el as Node).kind !== SyntaxKind.BindingElement) continue;
          const be = el as ts.BindingElement;
          const beName = be.name;
          if (!beName) continue;
          const beReport: Node = beName.kind === SyntaxKind.Identifier ? beName : be;
          if (be.initializer) {
            const defType = typeOf(be.initializer);
            if (defType && ta.hasHeldCapability(defType)) {
              emitTopLevelCap(beReport, defType);
              continue;
            }
          }
          checkTopLevelBindingCap(beName, undefined, beReport);
        }
      }
    };

    for (const vd of topLevelConstCapChecks) {
      checkTopLevelBindingCap(vd.name, vd.initializer, vd);
    }
    for (const ea of topLevelExportDefaultCapChecks) {
      const t = typeOf(ea.expression);
      if (t && ta.hasHeldCapability(t)) emitTopLevelCap(ea, t);
    }
    for (const pd of topLevelStaticFieldCapChecks) {
      const propType = typeOf(pd);
      const initType = pd.initializer ? typeOf(pd.initializer) : undefined;
      const hitType =
        propType && ta.hasHeldCapability(propType)
          ? propType
          : initType && ta.hasHeldCapability(initType)
            ? initType
            : undefined;
      if (hitType) emitTopLevelCap(pd, hitType);
    }
  };

  /** Runs Batch 2 symbol resolution and checks E5003 capability minters/forging and E5001/E6001/E6003 ambient/core boundaries. */
  const verifySymbolAndMemberBoundaries = (args: {
    readonly typeOf: (n: Node) => Type | undefined;
    readonly emitCoreMemberValueRef: EmitCoreMemberValueRefFn;
    readonly destructAssignChecks: readonly DestructAssignCheck[];
    readonly forOfDestructChecks: readonly ForOfDestructCheck[];
  }): BoundaryVerificationResult => {
    const { typeOf, emitCoreMemberValueRef, destructAssignChecks, forOfDestructChecks } = args;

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
    for (const b of bareNamespaceChecks) {
      if (b.ambientId && !b.shorthandNode) queueSymbol(b.ambientId);
    }
    for (const m of bannedMemberChecks) {
      if (m.ambientBaseId) queueSymbol(m.ambientBaseId);
    }
    for (const c of capMintSymbolChecks) {
      if (!c.shorthandNode) queueSymbol(c.node);
    }

    const { symbols, elapsedMs: batchSymbolsMs } = host.batchGetSymbols(symbolNodes);
    const symbolOf = (n: Node) => {
      const idx = symbolIndex.get(n);
      return idx === undefined ? undefined : symbols[idx];
    };

    // E5003: In-test host capability marker mixing and direct capability minters.
    // shortcut: dynamic import(), computed __triad* marker keys, Object.defineProperty/Reflect.set, and
    // re-export/destructuring alias propagation of capability minters are not chased statically.
    for (const objLit of inTestCapObjChecks) {
      const objTy = typeOf(objLit);
      if (!objTy) continue;
      for (const hostMarker of HOST_CAPABILITY_MARKERS) {
        if (host.getPropertyOfType(objTy, hostMarker) !== undefined) {
          emitNode(
            "E5003",
            objLit,
            `Forging built-in host capability marker '${hostMarker}' is forbidden in user code`,
            { kind: "capability-forge", marker: hostMarker },
          );
          break;
        }
      }
    }
    const emitCapMintIfCore = (
      sym: ReturnType<typeof symbolOf>,
      reportNode: Node,
      inTestBlock: boolean,
    ): void => {
      const resolved = sym ? host.resolveAliased(sym) : undefined;
      if (
        !resolved ||
        !CAP_MINTER_NAMES.has(resolved.name) ||
        !resolved.declarations.some((d) => host.isTriadCorePath(d.path))
      ) {
        return;
      }
      if (resolved.name === "createFakeSpawn" && inTestBlock) return;
      emitNode(
        "E5003",
        reportNode,
        resolved.name === "createFakeSpawn"
          ? "'createFakeSpawn()' is only allowed inside top-level 'test(...)' blocks; accept 'Spawn' as a parameter"
          : `'${resolved.name}()' is a host-only capability minter and cannot be used in user code`,
        { kind: "capability-mint", name: resolved.name },
      );
    };
    for (const item of capMintSymbolChecks) {
      const sym = item.shorthandNode
        ? host.getShorthandValueSymbol(item.shorthandNode)
        : symbolOf(item.node);
      emitCapMintIfCore(sym, item.node, item.inTestBlock);
    }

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

    const resolveBannedAmbientOwner = (
      baseType: Type | undefined,
      memberName: string,
      ambientBaseId?: ts.Identifier,
    ): "Math" | "JSON" | undefined => {
      const owner = baseType ? ta.getBannedAmbientMemberTypeOwner(baseType, memberName) : undefined;
      if (owner) return owner;
      if (
        ambientBaseId &&
        BANNED_AMBIENT_MEMBERS.get(ambientBaseId.text)?.has(memberName) &&
        ta.isAmbientGlobalSymbol(symbolOf(ambientBaseId), sf)
      ) {
        return ambientBaseId.text as "Math" | "JSON";
      }
      return undefined;
    };

    // E5001: Direct ambient globals (including same-file `declare const console`).
    for (const item of globalIdChecks) {
      const sym = item.shorthandNode
        ? host.getShorthandValueSymbol(item.shorthandNode)
        : symbolOf(item.id);
      if (ta.isAmbientGlobalSymbol(sym, sf)) {
        emitAmbient(item.targetNode, item.id.text, item.id.getStart(sf));
      }
    }

    // E5001 / E6001 / E6003 (A1): Forbid bare value references to ambient Math/JSON and @triad/core namespaces
    // outside direct member access (`Math.floor`, `JSON.stringify`, `core.requires(...)`) or plain `const { ... } = ns`.
    const bareCoreErrorNodes = new Set<Node>();
    for (const item of bareNamespaceChecks) {
      const t = typeOf(item.node);
      if (!item.staticElemParent) {
        let owner = t ? ta.getAmbientMathOrJsonOwner(t) : undefined;
        if (!owner && item.ambientId) {
          const sym = item.shorthandNode
            ? host.getShorthandValueSymbol(item.shorthandNode)
            : symbolOf(item.ambientId);
          if (ta.isAmbientGlobalSymbol(sym, sf)) {
            owner = item.ambientId.text as "Math" | "JSON";
          }
        }
        if (owner) {
          emitAmbient(item.node, owner, item.ambientId?.getStart(sf));
          continue;
        }
      }
      const corePrim = t ? ta.getCoreNamespacePrimitive(t) : undefined;
      if (corePrim && t) {
        if (item.staticElemParent) {
          const memberKind = ta.getTriadCoreMemberKind(t, item.staticElemParent.key);
          if (memberKind) {
            emitCoreMemberValueRef(
              memberKind,
              item.staticElemParent.ea,
              "cannot be accessed dynamically on '@triad/core'",
            );
          }
        } else {
          bareCoreErrorNodes.add(item.node);
          emitCoreMemberValueRef(
            corePrim,
            item.node,
            "cannot be used as a first-class value; access members directly",
            "'@triad/core' namespace",
          );
        }
      }
    }

    for (const pa of corePropValueChecks) {
      const baseType = typeOf(pa.expression);
      if (!baseType || !ta.getCoreNamespacePrimitive(baseType)) continue;
      const kind = ta.getTriadCoreMemberKind(baseType, pa.name.text);
      if (kind) emitCoreMemberValueRef(kind, pa);
    }

    // E5001: Direct member access and binding-pattern destructuring (`Math.random`, `Math["random"]`, `const { random } = Math`).
    for (const item of bannedMemberChecks) {
      if (item.skipNode && e5001TargetNodes.has(unwrapParens(item.skipNode))) continue;
      const keys =
        item.memberName !== undefined
          ? [item.memberName]
          : item.keyExpr
            ? extractStringLiteralKeys(host, item.keyExpr)
            : undefined;
      if (!keys) continue;
      const baseTy = typeOf(item.typeNode);
      for (const k of keys) {
        if (!BANNED_MEMBER_NAMES.has(k)) continue;
        const owner = resolveBannedAmbientOwner(baseTy, k, item.ambientBaseId);
        if (owner) {
          emitAmbient(item.targetNode, `${owner}.${k}`, item.ambientBaseId?.getStart(sf));
          break;
        }
      }
    }

    // E5001 / E6001 / E6003: Flat destructuring assignments (`({ parse } = obj)`, `for await ({ parse } of asyncJson)`).
    // shortcut: fn.constructor (Function via prototype property) is not tracked; bare `Math`/`JSON`/`@triad/core` inside nested destructuring is caught by A1.
    const checkDestructAssignAmbient = (lhsNode: Node, rhsType: Type | undefined): void => {
      if (!rhsType) return;
      const inner = unwrapParens(lhsNode);
      if (inner.kind !== SyntaxKind.ObjectLiteralExpression) return;
      for (const prop of (inner as ts.ObjectLiteralExpression).properties) {
        const memberName =
          prop.kind === SyntaxKind.ShorthandPropertyAssignment &&
          (prop as ts.ShorthandPropertyAssignment).name.kind === SyntaxKind.Identifier
            ? ((prop as ts.ShorthandPropertyAssignment).name as ts.Identifier).text
            : prop.kind === SyntaxKind.PropertyAssignment
              ? getStaticObjectLitPropKey((prop as ts.PropertyAssignment).name)
              : undefined;
        if (memberName === undefined) continue;
        const coreKind = ta.getTriadCoreMemberKind(rhsType, memberName);
        if (
          coreKind &&
          emitCoreMemberValueRef(
            coreKind,
            prop,
            "cannot be destructured from '@triad/core' as a first-class value",
          )
        ) {
          continue;
        }
        if (memberName === "forAll" && ta.isTriadTestType(rhsType)) {
          emitNode(
            "E6004",
            prop,
            "'t.forAll' must be invoked directly as 't.forAll(fn, opts?)'",
            { kind: "not-inline-fn" },
          );
          continue;
        }
        if (BANNED_MEMBER_NAMES.has(memberName)) {
          const owner = ta.getBannedAmbientMemberTypeOwner(rhsType, memberName);
          if (owner) emitAmbient(prop, `${owner}.${memberName}`);
        }
      }
    };

    for (const item of destructAssignChecks) {
      const rhsInner = unwrapParens(item.rhs);
      if (e5001TargetNodes.has(rhsInner) || bareCoreErrorNodes.has(rhsInner)) continue;
      checkDestructAssignAmbient(item.lhs, typeOf(item.rhs));
    }
    for (const item of forOfDestructChecks) {
      const iterType = typeOf(item.expr);
      if (!iterType) continue;
      const elems = item.isAwait
        ? ta.getAsyncIterableElementTypes(iterType)
        : ta.getIterableElementTypes(iterType, 0, true);
      for (const elemType of elems) {
        checkDestructAssignAmbient(item.lhs, elemType);
      }
    }

    return {
      batchSymbolsMs,
      symbolNodeCount: symbolNodes.length,
      ambientErrorSpans,
      e5001TargetNodes,
    };
  };

  return {
    scanTopLevelStatements,
    queueDestructAssignTypes,
    queueBareNamespaceCheck,
    checkClassForge,
    checkObjectLiteralForge,
    checkAssignmentForge,
    recordBindingElement,
    recordPropertyAccess,
    recordElementAccess,
    recordCorePropValue,
    recordShorthand,
    recordIdentifier,
    checkTopLevelCapabilities,
    verifySymbolAndMemberBoundaries,
  };
}
