import { dirname, resolve } from "node:path";
import {
  ALL_ASSIGNMENT_OPS,
  BANNED_AMBIENT_GLOBALS,
  BANNED_AMBIENT_MEMBERS,
  BANNED_MEMBER_NAMES,
  IMPLICIT_ANY_TS_CODES,
  SUPPRESSED_AMBIENT_TS_CODES,
  TYPE_ONLY_NODE_KINDS,
  collectValueImports,
  directiveKind,
  extractStringLiteralKeys,
  forEachBoundIdentifier,
  getQuarantineTargetNode,
  getStaticObjectLitPropKey,
  getStaticStringLiteral,
  hasContainedSpan,
  isAccessBase,
  isAsConst,
  isAssignmentExpr,
  isAsyncFn,
  isCDeclFile,
  isDeclarationOrMemberName,
  isDestructuringTargetNode,
  isParameterProperty,
  isPlainObjectBindingSource,
  isPropertyAccessBase,
  isSafeVarToLetFix,
  isUnsafeDirective,
  rangeOfNode,
  rangeOfOffsets,
  scanLeadingDirectives,
  scanLeadingLayerDirective,
  spanOverlapsAny,
  unwrapParentParens,
  unwrapParens,
  unwrapTrailingExpr,
  type Layer,
} from "./ast-utils.ts";
import { collectCDecls } from "./cdecl.ts";
import {
  createContractContext,
  runContractChecks,
  type ContractCapCheck,
  type ContractMutCheck,
  type CoreMemberDestructCheck,
  type ForAllCallCandidate,
  type ForAllCallInfo,
  type ForAllValueRefCandidate,
} from "./contracts.ts";
import { dedupeDiagnostics, type Diagnostic, type Fix } from "./diagnostics.ts";
import { runHeaderCheck } from "./headercheck.ts";
import {
  runExternalAnyChecks,
  type DestructAssignCheck,
  type ExternalAnyCheck,
  type ForOfDestructCheck,
  type TypeAnnotationAnyCheck,
} from "./overlay-any.ts";
import {
  runVarianceChecks,
  type VarianceDestructAssignCheck,
  type VarianceExprTargetCheck,
  type VarianceForOfCheck,
  type VarianceLhsAssignCheck,
  type VarianceNodeTargetCheck,
  type VarianceReturnCheck,
  type VarianceYieldCheck,
} from "./overlay-variance.ts";
import { runStrictChecks, type StrictCheckResult } from "./strict-check.ts";
import { getSourceFileOf, resolveCoreNameInHost } from "./strict-context.ts";
import {
  BUNDLED_CORE_INTERNAL_ENTRY,
  NodeFlags,
  SignatureKind,
  SyntaxKind,
  createTsSession,
  relativeImportCandidates,
  resolveTriadCoreInternalEntry,
  safeRealpath,
  type Node,
  type TsHostSession,
  type TsProjectHost,
  type Type,
  type ts,
} from "./ts-host.ts";
import { getTypeAnalyzer } from "./type-analysis.ts";

export type { Layer };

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

export function checkLoadedSourceFileWithStrict(
  host: TsProjectHost,
  absFile: string,
): {
  readonly result: OverlayResult;
  readonly strict: StrictCheckResult;
  readonly forAllCalls: ReadonlyMap<ts.CallExpression, ForAllCallInfo>;
} {
  const sf = host.getSourceFile(absFile);
  if (!sf) {
    throw new Error(`overlay: source file not found in project: ${absFile}`);
  }
  const ta = getTypeAnalyzer(host);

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

  // Validate C FFI module declarations / imports / re-exports (E7002) and forbid `@triad/core/internal` imports (E5003).
  const sfDir = dirname(sf.fileName);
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

  const cCallRtExemptNodes = new Set<Node>();
  const isCModuleFnNode = (node: Node): boolean => {
    if (node.kind !== SyntaxKind.Identifier) return false;
    const rawSym = host.getSymbolAtLocation(node);
    const sym = rawSym ? host.resolveAliased(rawSym) : undefined;
    if (!sym) return false;
    for (const d of sym.declarations) {
      const resolved = d.resolve();
      if (!resolved) continue;
      if (resolved.kind === SyntaxKind.FunctionDeclaration) {
        const declSf = getSourceFileOf(resolved);
        if (declSf && isCDeclFile(declSf.fileName)) {
          let cur: Node | undefined = resolved.parent;
          while (cur) {
            if (cur.kind === SyntaxKind.ModuleDeclaration) {
              const md = cur as ts.ModuleDeclaration;
              return md.name.kind === SyntaxKind.StringLiteral && (md.name as ts.StringLiteral).text.startsWith("c:");
            }
            cur = cur.parent;
          }
        }
      }
    }
    return false;
  };

  const {
    resolveCorePrimitiveNode,
    resolveCoreCallKind,
    allowedContractCalls,
    allowedTestCalls,
    handledCoreCallees,
    reportedCoreCalls,
    ensuresTypeChecks,
    markFunctionPrologueContracts,
    markLoopPrologueInvariants,
    emitCoreMemberValueRef,
  } = createContractContext(host, sf, emitNode);

  const typeNodes: Node[] = [];
  const typeIndex = new Map<Node, number>();
  const queueType = (n: Node): void => {
    if (!typeIndex.has(n)) {
      typeIndex.set(n, typeNodes.length);
      typeNodes.push(n);
    }
  };

  // Top-level mutable / resource / Capability bindings (E5002).
  // Ambient `declare` declarations without runtime values are excluded.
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

  const topLevelConstCapChecks: ts.VariableDeclaration[] = [];
  const topLevelExportDefaultCapChecks: ts.ExportAssignment[] = [];
  const topLevelStaticFieldCapChecks: ts.PropertyDeclaration[] = [];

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
  scanTopLevelStatements(sf.statements);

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

  const bareNamespaceChecks: {
    node: Node;
    shorthandNode?: Node;
    ambientId?: ts.Identifier;
    staticElemParent?: { readonly ea: ts.ElementAccessExpression; readonly key: string };
  }[] = [];
  const corePropValueChecks: ts.PropertyAccessExpression[] = [];

  const memberPropChecks: {
    baseExpr: Node;
    memberName?: string;
    keyExpr?: Node;
    targetNode: Node;
    ambientBaseId?: ts.Identifier;
  }[] = [];

  const memberDestructChecks: {
    containerNode: Node;
    staticMember?: string;
    keyExpr?: Node;
    targetNode: Node;
    ambientBaseId?: ts.Identifier;
  }[] = [];

  const destructAssignChecks: DestructAssignCheck[] = [];
  const forOfDestructChecks: ForOfDestructCheck[] = [];

  const fnConstructorPropChecks: {
    baseExpr: Node;
    keyExpr?: Node;
    targetNode: Node;
  }[] = [];

  const fnConstructorDestructChecks: {
    containerNode: Node;
    keyExpr?: Node;
    targetNode: Node;
  }[] = [];

  const typeAnnotationChecks: TypeAnnotationAnyCheck[] = [];
  const externalAnyChecks: ExternalAnyCheck[] = [];
  const contractCapChecks: ContractCapCheck[] = [];
  const contractMutChecks: ContractMutCheck[] = [];
  const contractCallChecks: ts.CallExpression[] = [];
  const contractPromiseCallChecks: Node[] = [];
  const coreMemberDestructChecks: CoreMemberDestructCheck[] = [];
  const forAllCallChecks: ForAllCallCandidate[] = [];
  const forAllValueRefChecks: ForAllValueRefCandidate[] = [];

  const varianceExprTargetChecks: VarianceExprTargetCheck[] = [];
  const varianceNodeTargetChecks: VarianceNodeTargetCheck[] = [];
  const varianceLhsAssignChecks: VarianceLhsAssignCheck[] = [];
  const varianceDestructAssignChecks: VarianceDestructAssignCheck[] = [];
  const varianceForOfChecks: VarianceForOfCheck[] = [];
  const varianceClassHeritageChecks: (ts.ClassDeclaration | ts.ClassExpression)[] = [];
  const varianceCallChecks: (ts.CallExpression | ts.NewExpression)[] = [];
  const varianceReturnChecks: VarianceReturnCheck[] = [];
  const varianceYieldChecks: VarianceYieldCheck[] = [];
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
    kind: ExternalAnyCheck["kind"],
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

  const HOST_CAPABILITY_MARKERS = new Set([
    "__triadAlloc",
    "__triadFfi",
    "__triadJs",
    "__triadSpawn",
  ]);
  const CORE_INTERNAL_MARKERS = new Set([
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
  const CAP_MINTER_NAMES = new Set(["createHostAlloc", "createHostFfi", "createFakeSpawn"]);

  // Pre-scan imported value bindings so renamed/aliased capability minters (e.g. `import { createFakeSpawn as cfs }`) are checked in Batch 2.
  const { bindingNames: importedValueIds, namespaceNames: importedNsIds } = collectValueImports(sf);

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

  const forgedComputedKeyChecks: {
    readonly expr: Node;
    readonly reportNode: Node;
    readonly inTestBlock: boolean;
  }[] = [];
  const dynamicInternalImportChecks: { readonly call: ts.CallExpression; readonly arg: Node }[] = [];
  const definePropCallChecks: {
    readonly call: ts.CallExpression;
    readonly keyExpr: Node;
    readonly inTestBlock: boolean;
    readonly targetExpr?: Node;
  }[] = [];
  const inTestCapObjChecks: Node[] = [];
  const capMintSymbolChecks: {
    readonly node: Node;
    readonly shorthandNode?: Node;
    readonly inTestBlock: boolean;
  }[] = [];
  const capMintMemberChecks: {
    readonly baseExpr: Node;
    readonly staticKey?: string;
    readonly keyExpr?: Node;
    readonly reportNode: Node;
    readonly inTestBlock: boolean;
  }[] = [];
  const capMintDestructChecks: {
    readonly containerNode: Node;
    readonly staticMember?: string;
    readonly keyExpr?: Node;
    readonly targetNode: Node;
    readonly inTestBlock: boolean;
  }[] = [];
  const capMintDestructAssignChecks: {
    readonly lhs: Node;
    readonly rhs: Node;
    readonly inTestBlock: boolean;
  }[] = [];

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
    if (propName.kind === SyntaxKind.ComputedPropertyName) {
      forgedComputedKeyChecks.push({
        expr: (propName as ts.ComputedPropertyName).expression,
        reportNode,
        inTestBlock,
      });
    }
    return undefined;
  };

  const visit = (
    node: Node,
    currentLayer: Layer,
    currentFnUnsafe: boolean,
    inType: boolean,
    rtRootId: number | undefined,
    rtFnName: string | undefined,
    contractRootId: number | undefined,
    enclosingFn: ts.FunctionLikeDeclaration | undefined,
    inTestBlock: boolean,
  ): void => {
    let nextLayer = currentLayer;
    let nextFnUnsafe = currentFnUnsafe;
    let nextInType = inType || TYPE_ONLY_NODE_KINDS.has(node.kind);
    let nextRtRootId = rtRootId;
    let nextRtFnName = rtFnName;
    const nextContractRootId = contractRootId;
    let nextEnclosingFn = enclosingFn;

    const visitChild = (
      child: Node,
      inTypeOverride = nextInType,
      contractOverride = nextContractRootId,
      testBlockOverride = inTestBlock,
    ): void =>
      visit(
        child,
        nextLayer,
        nextFnUnsafe,
        inTypeOverride,
        nextRtRootId,
        nextRtFnName,
        contractOverride,
        nextEnclosingFn,
        testBlockOverride,
      );

    const queueScopedExprChecks = (
      target: Node,
      opts?: { readonly skipIfNamespace?: boolean; readonly isShorthand?: boolean },
    ): void => {
      if (
        nextLayer === "rt" &&
        nextRtRootId !== undefined &&
        nextRtFnName &&
        !cCallRtExemptNodes.has(target)
      ) {
        queueType(target);
        rtExprChecks.push({
          node: target,
          fnName: nextRtFnName,
          rtRootId: nextRtRootId,
          ...(opts?.skipIfNamespace ? { skipIfNamespace: true } : {}),
          ...(opts?.isShorthand ? { isShorthand: true } : {}),
        });
      }
      if (nextContractRootId !== undefined) {
        queueType(target);
        contractCapChecks.push({
          node: target,
          contractRootId: nextContractRootId,
          ...(opts?.skipIfNamespace ? { skipIfNamespace: true } : {}),
        });
      }
    };

    if (node.kind === SyntaxKind.HeritageClause) {
      const hc = node as ts.HeritageClause;
      if (hc.token === SyntaxKind.ImplementsKeyword) {
        nextInType = true;
      }
    }

    if (
      node.kind === SyntaxKind.FunctionDeclaration ||
      node.kind === SyntaxKind.FunctionExpression ||
      node.kind === SyntaxKind.ArrowFunction ||
      node.kind === SyntaxKind.MethodDeclaration ||
      node.kind === SyntaxKind.Constructor ||
      node.kind === SyntaxKind.GetAccessor ||
      node.kind === SyntaxKind.SetAccessor
    ) {
      const fn = node as ts.FunctionLikeDeclaration;
      nextEnclosingFn = fn;
      nextFnUnsafe = false;
      let nestedOwner: ts.Identifier | undefined;
      if (node.kind === SyntaxKind.FunctionDeclaration) {
        const fd = fn as ts.FunctionDeclaration;
        const isTopLevelNamed = node.parent === sf && fd.name !== undefined;
        let fnDirective: Layer | undefined;
        let bodyUnsafeStmt: ts.Statement | undefined;
        if (isTopLevelNamed && fd.body) {
          const bodyDirs = scanLeadingDirectives(fd.body.statements);
          if (bodyDirs.layer !== undefined && bodyDirs.layerStmt && !(currentLayer === "rt" && bodyDirs.layer === "strict")) {
            fnDirective = bodyDirs.layer;
            acceptedDirectiveStmts.add(bodyDirs.layerStmt);
          }
          bodyUnsafeStmt = bodyDirs.unsafeStmt;
        } else if (isTopLevelNamed && !fd.body && fd.name && rtOverloadFnNames.has(fd.name.text)) {
          fnDirective = "rt";
        }
        nextLayer = fnDirective ?? currentLayer;
        if (bodyUnsafeStmt && (nextLayer === "strict" || nextLayer === "rt")) {
          acceptedDirectiveStmts.add(bodyUnsafeStmt);
          nextFnUnsafe = true;
        }
        if (currentLayer === "rt" && fd.name) nestedOwner = fd.name;
      }
      if (fn.type && fn.type.kind !== SyntaxKind.AnyKeyword) {
        typeAnnotationChecks.push({ node: fn.type, directOnly: nextInType });
      }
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
        if (nextRtRootId === undefined) nextRtRootId = ++rtRootCounter;
        queueRtFunctionChecks(fn, nextRtFnName, nextRtRootId, nestedOwner);
      }
    } else if (
      node.kind === SyntaxKind.ClassDeclaration ||
      node.kind === SyntaxKind.ClassExpression
    ) {
      const cls = node as ts.ClassDeclaration | ts.ClassExpression;
      const isAmbientClass =
        (cls.flags & NodeFlags.Ambient) !== 0 ||
        !!cls.modifiers?.some((m) => m.kind === SyntaxKind.DeclareKeyword);
      if (!nextInType && !isAmbientClass) {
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
      }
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
      if (pd.type && pd.type.kind !== SyntaxKind.AnyKeyword) {
        typeAnnotationChecks.push({ node: pd.type, directOnly: nextInType });
      }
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
        const safeVarFix = isSafeVarToLetFix(vdl, sf);
        emitNode(
          "E1001",
          vdl,
          "'var' is forbidden; use 'const' or 'let'",
          { kind: "var" },
          safeVarFix
            ? [
                {
                  title: "Replace 'var' with 'let'",
                  edits: [{ range: rangeOfOffsets(sf, kwStart, kwStart + 3), newText: "let" }],
                },
              ]
            : undefined,
        );
      }
    } else if (node.kind === SyntaxKind.TypeParameter) {
      const tp = node as ts.TypeParameterDeclaration;
      if (tp.defaultType && tp.defaultType.kind !== SyntaxKind.AnyKeyword) {
        typeAnnotationChecks.push({ node: tp.defaultType, directOnly: false });
      }
    } else if (node.kind === SyntaxKind.Parameter) {
      const p = node as ts.ParameterDeclaration;
      if (p.type && p.type.kind !== SyntaxKind.AnyKeyword) {
        typeAnnotationChecks.push({ node: p.type, directOnly: nextInType });
      }
    } else if (
      node.kind === SyntaxKind.PropertySignature ||
      node.kind === SyntaxKind.MethodSignature ||
      node.kind === SyntaxKind.CallSignature ||
      node.kind === SyntaxKind.ConstructSignature ||
      node.kind === SyntaxKind.FunctionType ||
      node.kind === SyntaxKind.ConstructorType ||
      node.kind === SyntaxKind.IndexSignature ||
      node.kind === SyntaxKind.TypePredicate
    ) {
      const tn = (node as { readonly type?: ts.TypeNode }).type;
      if (tn && tn.kind !== SyntaxKind.AnyKeyword) {
        typeAnnotationChecks.push({ node: tn, directOnly: true });
      }
    } else if (node.kind === SyntaxKind.ExpressionWithTypeArguments) {
      for (const typeArg of (node as ts.ExpressionWithTypeArguments).typeArguments ?? []) {
        if (typeArg.kind !== SyntaxKind.AnyKeyword) {
          typeAnnotationChecks.push({ node: typeArg, directOnly: false });
        }
      }
      if (!nextInType) {
        queueScopedExprChecks(node);
      }
    } else if (node.kind === SyntaxKind.VariableDeclaration) {
      const vd = node as ts.VariableDeclaration;
      if (vd.type && vd.type.kind !== SyntaxKind.AnyKeyword) {
        typeAnnotationChecks.push({ node: vd.type, directOnly: nextInType });
      }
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
        const staticKey = be.propertyName
          ? getStaticObjectLitPropKey(be.propertyName)
          : be.name?.kind === SyntaxKind.Identifier
            ? be.name.text
            : undefined;
        if (staticKey !== undefined) {
          queueType(pat);
          coreMemberDestructChecks.push({
            containerNode: pat,
            staticMember: staticKey,
            targetNode: be,
          });
          capMintDestructChecks.push({
            containerNode: pat,
            staticMember: staticKey,
            targetNode: be,
            inTestBlock,
          });
          if (staticKey === "constructor") {
            fnConstructorDestructChecks.push({
              containerNode: pat,
              targetNode: be,
            });
          }
          if (staticKey === "forAll") {
            forAllValueRefChecks.push({ node: be, recvExpr: pat });
          }
          if (BANNED_MEMBER_NAMES.has(staticKey)) {
            memberDestructChecks.push({
              containerNode: pat,
              staticMember: staticKey,
              targetNode: be,
              ...(ambientBaseId ? { ambientBaseId } : {}),
            });
          }
        } else if (be.propertyName?.kind === SyntaxKind.ComputedPropertyName) {
          const keyExpr = (be.propertyName as ts.ComputedPropertyName).expression;
          queueType(pat);
          coreMemberDestructChecks.push({ containerNode: pat, keyExpr, targetNode: be });
          capMintDestructChecks.push({
            containerNode: pat,
            keyExpr,
            targetNode: be,
            inTestBlock,
          });
          fnConstructorDestructChecks.push({ containerNode: pat, keyExpr, targetNode: be });
          forAllValueRefChecks.push({ node: be, recvExpr: pat, keyExpr });
          memberDestructChecks.push({
            containerNode: pat,
            keyExpr,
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
      visitChild(asExpr.expression);
      visitChild(asExpr.type, true);
      return;
    } else if (node.kind === SyntaxKind.TypeAssertionExpression) {
      const taNode = node as ts.TypeAssertion;
      emitNode(
        "E1005",
        node,
        "Angle-bracket '<T>' type assertions are forbidden; use type narrowing or validated casts",
        { kind: "angle-bracket" },
      );
      visitChild(taNode.type, true);
      visitChild(taNode.expression);
      return;
    } else if (node.kind === SyntaxKind.SatisfiesExpression) {
      const sat = node as ts.SatisfiesExpression;
      if (!nextInType) {
        varianceExprTargetChecks.push({ expr: sat.expression, targetTypeNode: sat.type });
      }
      visitChild(sat.expression);
      visitChild(sat.type, true);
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
      emitNode("E1006", node, "Non-null assertion '!' is forbidden; check explicitly", {
        kind: "non-null",
      });
    } else if (node.kind === SyntaxKind.ThrowStatement || node.kind === SyntaxKind.TryStatement) {
      emitNode("E1007", node, "'throw'/'try'/'catch' is forbidden; return Result<T, E> instead");
    } else if (node.kind === SyntaxKind.ExpressionStatement) {
      const es = node as ts.ExpressionStatement;
      if (es.expression.kind === SyntaxKind.StringLiteral) {
        const dir = directiveKind(es);
        const isUnsafe = isUnsafeDirective(es);
        if ((dir !== undefined || isUnsafe) && !acceptedDirectiveStmts.has(es)) {
          emitNode(
            "E1009",
            es,
            isUnsafe
              ? `Misplaced or duplicate '"use unsafe"' directive; place once at the start of a named top-level '"use owned"' or '"use rt"' function`
              : `Misplaced or conflicting '${(es.expression as ts.StringLiteral).text}' directive; place once at file top or at the start of a named top-level function`,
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
      if (!nextInType && ALL_ASSIGNMENT_OPS.has(op)) {
        const lhsInner = unwrapParens(bin.left);
        if (lhsInner.kind === SyntaxKind.PropertyAccessExpression) {
          emitForgedMarker((lhsInner as ts.PropertyAccessExpression).name.text, bin, inTestBlock);
        } else if (lhsInner.kind === SyntaxKind.ElementAccessExpression) {
          const ea = lhsInner as ts.ElementAccessExpression;
          const staticKey = getStaticStringLiteral(ea.argumentExpression);
          if (staticKey !== undefined) {
            emitForgedMarker(staticKey, bin, inTestBlock);
          } else {
            forgedComputedKeyChecks.push({
              expr: ea.argumentExpression,
              reportNode: bin,
              inTestBlock,
            });
          }
        }
      }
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
        if (!isDestructuringTargetNode(bin)) {
          queueType(bin.right);
          queueDestructAssignTypes(bin.left);
          destructAssignChecks.push({ lhs: bin.left, rhs: bin.right });
          capMintDestructAssignChecks.push({ lhs: bin.left, rhs: bin.right, inTestBlock });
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
        const isAwait = forOf.awaitModifier !== undefined;
        varianceForOfChecks.push({
          lhs: forOf.initializer,
          expr: forOf.expression,
          isAwait,
        });
        const initInner = unwrapParens(forOf.initializer);
        if (
          initInner.kind === SyntaxKind.ObjectLiteralExpression ||
          initInner.kind === SyntaxKind.ArrayLiteralExpression
        ) {
          queueType(forOf.expression);
          queueDestructAssignTypes(forOf.initializer);
          forOfDestructChecks.push({
            lhs: forOf.initializer,
            expr: forOf.expression,
            isAwait,
          });
        }
      }
    } else if (node.kind === SyntaxKind.ConditionalExpression) {
      const cond = (node as ts.ConditionalExpression).condition;
      queueType(cond);
      boolChecks.push(cond);
    } else if (!nextInType && node.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = node as ts.PropertyAccessExpression;
      const paBaseInner = unwrapParens(pa.expression);
      if (
        CAP_MINTER_NAMES.has(pa.name.text) ||
        (paBaseInner.kind === SyntaxKind.Identifier &&
          importedNsIds.has((paBaseInner as ts.Identifier).text))
      ) {
        capMintSymbolChecks.push({ node: pa, inTestBlock });
      } else {
        queueType(pa.expression);
        capMintMemberChecks.push({
          baseExpr: pa.expression,
          staticKey: pa.name.text,
          reportNode: pa,
          inTestBlock,
        });
      }
      if (!handledCoreCallees.has(pa)) {
        const coreKind = resolveCorePrimitiveNode(pa);
        if (coreKind) emitCoreMemberValueRef(coreKind, pa);
        else corePropValueChecks.push(pa);
      }
      if (pa.name.text === "constructor") {
        queueType(pa.expression);
        fnConstructorPropChecks.push({ baseExpr: pa.expression, targetNode: pa });
      }
      if (pa.name.text === "forAll") {
        const paOuter = unwrapParentParens(pa);
        const isDirectCallCallee =
          paOuter.parent?.kind === SyntaxKind.CallExpression &&
          (paOuter.parent as ts.CallExpression).expression === paOuter;
        if (!isDirectCallCallee) {
          queueType(pa.expression);
          forAllValueRefChecks.push({ node: pa, recvExpr: pa.expression });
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
      queueBareNamespaceCheck(pa);
      queueScopedExprChecks(pa, { skipIfNamespace: isAccessBase(pa) });
    } else if (!nextInType && node.kind === SyntaxKind.ElementAccessExpression) {
      const ea = node as ts.ElementAccessExpression;
      const staticKey = getStaticStringLiteral(ea.argumentExpression);
      queueType(ea.expression);
      capMintMemberChecks.push({
        baseExpr: ea.expression,
        ...(staticKey !== undefined ? { staticKey } : { keyExpr: ea.argumentExpression }),
        reportNode: ea,
        inTestBlock,
      });
      if (staticKey === "constructor") {
        fnConstructorPropChecks.push({ baseExpr: ea.expression, targetNode: ea });
      } else if (staticKey === "forAll") {
        forAllValueRefChecks.push({ node: ea, recvExpr: ea.expression });
      } else if (staticKey !== undefined && BANNED_MEMBER_NAMES.has(staticKey)) {
        const ambientBaseId = ambientMemberIdOf(ea.expression);
        memberPropChecks.push({
          baseExpr: ea.expression,
          memberName: staticKey,
          targetNode: ea,
          ...(ambientBaseId ? { ambientBaseId } : {}),
        });
      } else if (staticKey === undefined) {
        const keyExpr = ea.argumentExpression;
        fnConstructorPropChecks.push({ baseExpr: ea.expression, keyExpr, targetNode: ea });
        forAllValueRefChecks.push({ node: ea, recvExpr: ea.expression, keyExpr });
        const ambientBaseId = ambientMemberIdOf(ea.expression);
        memberPropChecks.push({
          baseExpr: ea.expression,
          keyExpr,
          targetNode: ea,
          ...(ambientBaseId ? { ambientBaseId } : {}),
        });
      }
      queueExternalAny(ea, "elem", ea.expression);
      queueBareNamespaceCheck(ea);
      queueScopedExprChecks(ea, { skipIfNamespace: isAccessBase(ea) });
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
      queueBareNamespaceCheck(node);
      if (node.kind === SyntaxKind.CallExpression || node.kind === SyntaxKind.NewExpression) {
        varianceCallChecks.push(node as ts.CallExpression | ts.NewExpression);
      }
      for (const typeArg of (
        node as ts.CallExpression | ts.NewExpression | ts.TaggedTemplateExpression
      ).typeArguments ?? []) {
        if (typeArg.kind !== SyntaxKind.AnyKeyword) {
          typeAnnotationChecks.push({ node: typeArg, directOnly: false });
        }
      }
      if (nextLayer === "rt" && nextRtRootId !== undefined && nextRtFnName) {
        queueType(node);
        rtExprChecks.push({ node, fnName: nextRtFnName, rtRootId: nextRtRootId });
      }
      if (node.kind === SyntaxKind.CallExpression) {
        const call = node as ts.CallExpression;
        const innerForAllCallee = unwrapParens(call.expression);
        if (
          innerForAllCallee.kind === SyntaxKind.PropertyAccessExpression &&
          (innerForAllCallee as ts.PropertyAccessExpression).name.text === "forAll"
        ) {
          const recvExpr = (innerForAllCallee as ts.PropertyAccessExpression).expression;
          queueType(recvExpr);
          forAllCallChecks.push({
            call,
            recvExpr,
            inContract: nextContractRootId !== undefined,
            inTopLevelTest: inTestBlock,
          });
        }
        // Forbid dynamic `import("@triad/core/internal")` (literal or const string variable) (E5003).
        if (call.expression.kind === SyntaxKind.ImportKeyword && call.arguments[0]) {
          const dynSpec = getStaticStringLiteral(call.arguments[0]);
          if (dynSpec !== undefined) {
            if (isCoreInternalSpec(dynSpec)) {
              emitNode(
                "E5003",
                call,
                `Importing internal runtime module '${dynSpec}' is forbidden in user code`,
                { kind: "internal-import", spec: dynSpec },
              );
            }
          } else {
            dynamicInternalImportChecks.push({ call, arg: call.arguments[0] });
          }
        }
        // Forbid `Object.defineProperty(x, "__triad...", ...)` / `Reflect.defineProperty` / `Reflect.set` (including bracket access, `.call`, & aliases).
        {
          const innerCallee = unwrapParens(call.expression);
          let isDotCall = false;
          let targetCallee: Node = innerCallee;
          if (
            (innerCallee.kind === SyntaxKind.PropertyAccessExpression &&
              (innerCallee as ts.PropertyAccessExpression).name.text === "call") ||
            (innerCallee.kind === SyntaxKind.ElementAccessExpression &&
              getStaticStringLiteral((innerCallee as ts.ElementAccessExpression).argumentExpression) ===
                "call")
          ) {
            isDotCall = true;
            targetCallee = unwrapParens(
              (innerCallee as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression,
            );
          }
          const keyArg = isDotCall ? call.arguments[2] : call.arguments[1];
          const minArgs = isDotCall ? 3 : 2;
          const maxArgs = isDotCall ? 5 : 4;
          if (call.arguments.length >= minArgs && call.arguments.length <= maxArgs && keyArg) {
            let directObjOrReflect = false;
            if (
              targetCallee.kind === SyntaxKind.PropertyAccessExpression ||
              targetCallee.kind === SyntaxKind.ElementAccessExpression
            ) {
              const baseInner = unwrapParens(
                targetCallee.kind === SyntaxKind.PropertyAccessExpression
                  ? (targetCallee as ts.PropertyAccessExpression).expression
                  : (targetCallee as ts.ElementAccessExpression).expression,
              );
              const mName =
                targetCallee.kind === SyntaxKind.PropertyAccessExpression
                  ? (targetCallee as ts.PropertyAccessExpression).name.text
                  : getStaticStringLiteral((targetCallee as ts.ElementAccessExpression).argumentExpression);
              const baseName =
                baseInner.kind === SyntaxKind.Identifier ? (baseInner as ts.Identifier).text : undefined;
              if (
                (baseName === "Object" && mName === "defineProperty") ||
                (baseName === "Reflect" && (mName === "defineProperty" || mName === "set"))
              ) {
                directObjOrReflect = true;
              }
            }
            const staticKey = getStaticStringLiteral(keyArg);
            if (directObjOrReflect) {
              if (staticKey !== undefined) {
                emitForgedMarker(staticKey, call, inTestBlock);
              } else {
                forgedComputedKeyChecks.push({ expr: keyArg, reportNode: call, inTestBlock });
              }
            } else {
              const keyInner = unwrapParens(keyArg);
              if (
                (staticKey !== undefined &&
                  (CORE_INTERNAL_MARKERS.has(staticKey) ||
                    (staticKey === "__triadCapability" && !inTestBlock))) ||
                keyInner.kind === SyntaxKind.Identifier ||
                keyInner.kind === SyntaxKind.PropertyAccessExpression ||
                keyInner.kind === SyntaxKind.ElementAccessExpression ||
                keyInner.kind === SyntaxKind.ConditionalExpression
              ) {
                definePropCallChecks.push({
                  call,
                  keyExpr: keyArg,
                  inTestBlock,
                  ...(isDotCall ? { targetExpr: targetCallee } : {}),
                });
              }
            }
          }
        }
        // Decision 3: inside `"use rt"` + `"use unsafe"`, exempt `cCallRt(c_fn, ...)` callee and arg 0
        // (when arg 0 is an imported C function) from the `Ffi` Capability E4006 scan.
        if (nextLayer === "rt" && nextFnUnsafe) {
          const innerCallee = unwrapParens(call.expression);
          if (
            (innerCallee.kind === SyntaxKind.Identifier ||
              innerCallee.kind === SyntaxKind.PropertyAccessExpression) &&
            resolveCoreNameInHost(host, ta, innerCallee) === "cCallRt"
          ) {
            cCallRtExemptNodes.add(call.expression);
            cCallRtExemptNodes.add(innerCallee);
            if (call.arguments[0]) {
              const arg0 = unwrapParens(call.arguments[0]);
              if (isCModuleFnNode(arg0)) {
                cCallRtExemptNodes.add(call.arguments[0]);
                cCallRtExemptNodes.add(arg0);
              }
            }
          }
        }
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
          visitChild(call.expression, nextInType, undefined);
          for (const typeArg of call.typeArguments ?? []) {
            visitChild(typeArg, true, undefined);
          }
          for (const arg of call.arguments) {
            visitChild(arg, nextInType, innerContractRootId);
          }
          return;
        }
        if (coreKind === "test") {
          handledCoreCallees.add(unwrapParens(call.expression));
          if (!allowedTestCalls.has(call) && !reportedCoreCalls.has(call)) {
            emitNode("E6003", call, "'test(...)' is only allowed as a top-level statement", {
              kind: "misplaced-test",
            });
          } else if (allowedTestCalls.has(call)) {
            visitChild(call.expression);
            for (const typeArg of call.typeArguments ?? []) {
              visitChild(typeArg, true);
            }
            if (call.arguments[0]) visitChild(call.arguments[0]);
            if (call.arguments[1]) visitChild(call.arguments[1], nextInType, nextContractRootId, true);
            for (let ai = 2; ai < call.arguments.length; ai++) {
              visitChild(call.arguments[ai]!);
            }
            return;
          }
        }
        if (coreKind === "panic" && nextContractRootId !== undefined) {
          emitNode("E6002", call, "Contract expression cannot call 'panic'", { kind: "panic" });
        }
        if (nextContractRootId !== undefined) {
          if (coreKind !== "panic") contractCallChecks.push(call);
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
            // shortcut: non-literal dynamic string keys inside contracts (`arr[dynStr](1)`) are not checked; static/const/union string-literal keys are checked in contracts.ts.
            const ea = innerCallee as ts.ElementAccessExpression;
            const staticMethod = getStaticStringLiteral(ea.argumentExpression);
            if (staticMethod !== undefined) {
              queueType(ea.expression);
              contractMutChecks.push({
                recvExpr: ea.expression,
                methodName: staticMethod,
                targetNode: call,
              });
            }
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
      queueBareNamespaceCheck(aw);
      if (nextContractRootId !== undefined) {
        emitNode("E6002", aw, "Contract expression cannot use 'await'", { kind: "async" });
      }
    } else if (
      !nextInType &&
      (node.kind === SyntaxKind.ThisKeyword || node.kind === SyntaxKind.ObjectLiteralExpression)
    ) {
      if (node.kind === SyntaxKind.ObjectLiteralExpression && !isDestructuringTargetNode(node)) {
        const objLit = node as ts.ObjectLiteralExpression;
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
      }
      queueScopedExprChecks(node);
    } else if (!nextInType && node.kind === SyntaxKind.ShorthandPropertyAssignment) {
      const sp = node as ts.ShorthandPropertyAssignment;
      if (sp.name.kind === SyntaxKind.Identifier) {
        const id = sp.name as ts.Identifier;
        if (CAP_MINTER_NAMES.has(id.text) || importedValueIds.has(id.text)) {
          capMintSymbolChecks.push({ node: sp, shorthandNode: sp, inTestBlock });
        }
        const shSym = resolveCorePrimitiveNode(sp);
        if (shSym) emitCoreMemberValueRef(shSym, sp);
        if (BANNED_AMBIENT_GLOBALS.has(id.text)) {
          globalIdChecks.push({ id, targetNode: sp, shorthandNode: sp });
        }
        queueExternalAny(sp, "shorthand");
        bareNamespaceChecks.push({
          node: sp,
          shorthandNode: sp,
          ...(BANNED_AMBIENT_MEMBERS.has(id.text) ? { ambientId: id } : {}),
        });
        queueScopedExprChecks(sp, { isShorthand: true });
      }
    } else if (!nextInType && node.kind === SyntaxKind.Identifier) {
      const id = node as ts.Identifier;
      if (!isDeclarationOrMemberName(id)) {
        if (CAP_MINTER_NAMES.has(id.text) || importedValueIds.has(id.text)) {
          capMintSymbolChecks.push({ node: id, inTestBlock });
        }
        if (!handledCoreCallees.has(id)) {
          const coreKind = resolveCorePrimitiveNode(id);
          if (coreKind) emitCoreMemberValueRef(coreKind, id);
        }
        if (BANNED_AMBIENT_GLOBALS.has(id.text)) {
          globalIdChecks.push({ id, targetNode: id });
        }
        queueExternalAny(id, "id");
        queueBareNamespaceCheck(id, BANNED_AMBIENT_MEMBERS.has(id.text) ? id : undefined);
        queueScopedExprChecks(id, { skipIfNamespace: isAccessBase(id) });
      }
    }

    node.forEachChild((child) => visitChild(child));
  };

  visit(
    sf,
    fileLayer,
    false,
    false,
    fileLayer === "rt" ? 0 : undefined,
    fileLayer === "rt" ? "<module>" : undefined,
    undefined,
    undefined,
    false,
  );

  // Batch 1: All type queries in one IPC round-trip.
  const { types, elapsedMs: batchTypesMs } = host.batchGetTypes(typeNodes);
  const typeOf = (n: Node): Type | undefined => {
    const idx = typeIndex.get(n);
    return idx === undefined ? undefined : types[idx];
  };

  // E5002: Top-level `const` bindings, `export default` expressions, and static class fields holding Capabilities.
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

  // E1002: Loose equality with safe-only auto-fix (same non-nullable primitive types only).
  for (const { bin, op } of eqChecks) {
    const replacement = op === "==" ? "===" : "!==";
    const leftType = typeOf(bin.left);
    const rightType = typeOf(bin.right);
    const safeFix =
      leftType !== undefined &&
      rightType !== undefined &&
      ta.isSafeStrictEqualityPair(leftType, rightType);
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
    if (t && !host.isErrorType(t) && !ta.isBooleanType(t)) {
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
    if (t && ta.isPromiseType(t)) {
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
    if (t && ta.hasCapabilityMarker(t)) {
      emitRtCap(item.rtRootId, item.node, item.fnName, t);
      forEachBoundIdentifier(item.node.name, (id) => recordRtSymbol(item.rtRootId, id));
      if (item.ownerFnName) recordRtSymbol(item.rtRootId, item.ownerFnName);
    }
  }
  const deferredSigChecks: { readonly item: (typeof rtSigChecks)[number]; readonly capType: Type }[] =
    [];
  for (const item of rtSigChecks) {
    const capType = ta.getFunctionSignatureCapabilityType(item.fn);
    if (!capType) continue;
    if (item.ownerFnName) recordRtSymbol(item.rtRootId, item.ownerFnName);
    if (item.explicitReturn) {
      emitRtCap(item.rtRootId, item.reportNode, item.fnName, capType);
    } else {
      deferredSigChecks.push({ item, capType });
    }
  }

  // Record variable/property declaration symbols that hold capabilities before expression scan so references don't duplicate.
  const capDeclItems: { item: (typeof rtDeclChecks)[number]; t: Type }[] = [];
  for (const item of rtDeclChecks) {
    const t = typeOf(item.node);
    if (t && ta.hasCapabilityMarker(t)) {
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
    if (item.skipIfNamespace && ta.isModuleNamespaceType(t)) continue;
    if (!ta.hasCapabilityMarker(t)) continue;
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
  for (const { item, capType } of deferredSigChecks) {
    const start = item.fn.getStart(sf);
    const end = item.fn.getEnd();
    if (!hasContainedSpan(start, end, getEmittedSpans(item.rtRootId))) {
      emitRtCap(item.rtRootId, item.reportNode, item.fnName, capType);
    }
  }

  const forAllCalls = runContractChecks({
    host,
    sf,
    emit,
    emitNode,
    typeOf,
    resolveCorePrimitiveNode,
    emitCoreMemberValueRef,
    ensuresTypeChecks,
    coreMemberDestructChecks,
    contractMutChecks,
    contractCallChecks,
    contractPromiseCallChecks,
    contractCapChecks,
    forAllCallChecks,
    forAllValueRefChecks,
  });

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
  for (const m of memberPropChecks) {
    if (m.ambientBaseId) queueSymbol(m.ambientBaseId);
  }
  for (const m of memberDestructChecks) {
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

  // E5003: Computed property key capability/handle marker forgery, dynamic internal imports, aliased defineProperty/Reflect.set, in-test host capability forgery, and capability minters.
  for (const item of dynamicInternalImportChecks) {
    const keys = extractStringLiteralKeys(host, item.arg);
    if (!keys) continue;
    for (const k of keys) {
      if (isCoreInternalSpec(k)) {
        emitNode(
          "E5003",
          item.call,
          `Importing internal runtime module '${k}' is forbidden in user code`,
          { kind: "internal-import", spec: k },
        );
        break;
      }
    }
  }
  const isDeclDefinePropOrReflectSet = (decl: Node | undefined): boolean => {
    if (!decl) return false;
    const declSf = getSourceFileOf(decl);
    if (!declSf || !declSf.fileName.endsWith(".d.ts")) return false;
    if (decl.kind === SyntaxKind.MethodSignature) {
      const ms = decl as ts.MethodSignatureDeclaration;
      const mName = ms.name.kind === SyntaxKind.Identifier ? (ms.name as ts.Identifier).text : undefined;
      if (
        mName === "defineProperty" &&
        ms.parent?.kind === SyntaxKind.InterfaceDeclaration &&
        (ms.parent as ts.InterfaceDeclaration).name.text === "ObjectConstructor"
      ) {
        return true;
      }
    } else if (decl.kind === SyntaxKind.FunctionDeclaration) {
      const fd = decl as ts.FunctionDeclaration;
      const fName = fd.name?.text;
      if (fName === "defineProperty" || fName === "set") {
        let cur: Node | undefined = fd.parent;
        while (cur) {
          if (cur.kind === SyntaxKind.ModuleDeclaration) {
            const md = cur as ts.ModuleDeclaration;
            if (md.name.kind === SyntaxKind.Identifier && (md.name as ts.Identifier).text === "Reflect") {
              return true;
            }
          }
          cur = cur.parent;
        }
      }
    }
    return false;
  };
  const isBuiltinDefinePropOrReflectSet = (item: (typeof definePropCallChecks)[number]): boolean => {
    if (item.targetExpr) {
      const fnTy = host.getTypeAtLocation(item.targetExpr);
      return (
        fnTy !== undefined &&
        host.checker
          .getSignaturesOfType(fnTy, SignatureKind.Call)
          .some((s) => isDeclDefinePropOrReflectSet(s.declaration?.resolve()))
      );
    }
    const sig = host.checker.getResolvedSignature(item.call);
    return isDeclDefinePropOrReflectSet(sig?.declaration?.resolve());
  };
  for (const item of definePropCallChecks) {
    const keys = extractStringLiteralKeys(host, item.keyExpr);
    if (!keys) continue;
    const forgedKey = keys.find(
      (k) => CORE_INTERNAL_MARKERS.has(k) || (k === "__triadCapability" && !item.inTestBlock),
    );
    if (!forgedKey) continue;
    if (isBuiltinDefinePropOrReflectSet(item)) {
      emitForgedMarker(forgedKey, item.call, item.inTestBlock);
    }
  }
  for (const item of forgedComputedKeyChecks) {
    const keys = extractStringLiteralKeys(host, item.expr);
    if (!keys) continue;
    for (const k of keys) {
      if (emitForgedMarker(k, item.reportNode, item.inTestBlock)) break;
    }
  }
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
  for (const item of capMintMemberChecks) {
    const baseTy = typeOf(item.baseExpr);
    if (!baseTy) continue;
    const isNs = ta.isModuleNamespaceType(baseTy);
    const keys =
      item.staticKey !== undefined
        ? [item.staticKey]
        : item.keyExpr
          ? extractStringLiteralKeys(host, item.keyExpr)
          : undefined;
    if (!keys) continue;
    for (const k of keys) {
      if (!isNs && !CAP_MINTER_NAMES.has(k)) continue;
      const prop = host.getPropertyOfType(baseTy, k);
      emitCapMintIfCore(prop, item.reportNode, item.inTestBlock);
    }
  }
  for (const item of capMintDestructChecks) {
    const containerTy = typeOf(item.containerNode);
    if (!containerTy) continue;
    const isNs = ta.isModuleNamespaceType(containerTy);
    const keys =
      item.staticMember !== undefined
        ? [item.staticMember]
        : item.keyExpr
          ? extractStringLiteralKeys(host, item.keyExpr)
          : undefined;
    if (!keys) continue;
    for (const k of keys) {
      if (!isNs && !CAP_MINTER_NAMES.has(k)) continue;
      const prop = host.getPropertyOfType(containerTy, k);
      emitCapMintIfCore(prop, item.targetNode, item.inTestBlock);
    }
  }
  for (const item of capMintDestructAssignChecks) {
    const rhsTy = typeOf(item.rhs);
    if (!rhsTy) continue;
    const inner = unwrapParens(item.lhs);
    if (inner.kind !== SyntaxKind.ObjectLiteralExpression) continue;
    const isNs = ta.isModuleNamespaceType(rhsTy);
    for (const prop of (inner as ts.ObjectLiteralExpression).properties) {
      let keys: readonly string[] | undefined;
      if (
        prop.kind === SyntaxKind.ShorthandPropertyAssignment &&
        (prop as ts.ShorthandPropertyAssignment).name.kind === SyntaxKind.Identifier
      ) {
        keys = [((prop as ts.ShorthandPropertyAssignment).name as ts.Identifier).text];
      } else if (prop.kind === SyntaxKind.PropertyAssignment) {
        const pn = (prop as ts.PropertyAssignment).name;
        const sk = getStaticObjectLitPropKey(pn);
        keys =
          sk !== undefined
            ? [sk]
            : pn.kind === SyntaxKind.ComputedPropertyName
              ? extractStringLiteralKeys(host, (pn as ts.ComputedPropertyName).expression)
              : undefined;
      }
      if (!keys) continue;
      for (const k of keys) {
        if (!isNs && !CAP_MINTER_NAMES.has(k)) continue;
        emitCapMintIfCore(host.getPropertyOfType(rhsTy, k), prop, item.inTestBlock);
      }
    }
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

  // E5001: Direct member access (Math.random, (Math).random, Math["random"], JSON.parse, JSON["parse"], or const-keyed bracket access).
  for (const item of memberPropChecks) {
    if (e5001TargetNodes.has(unwrapParens(item.baseExpr))) continue;
    const keys =
      item.memberName !== undefined
        ? [item.memberName]
        : item.keyExpr
          ? extractStringLiteralKeys(host, item.keyExpr)
          : undefined;
    if (!keys) continue;
    const baseTy = typeOf(item.baseExpr);
    for (const k of keys) {
      if (!BANNED_MEMBER_NAMES.has(k)) continue;
      const owner = resolveBannedAmbientOwner(baseTy, k, item.ambientBaseId);
      if (owner) {
        emitAmbient(item.targetNode, `${owner}.${k}`, item.ambientBaseId?.getStart(sf));
        break;
      }
    }
  }

  // E5001: Binding-pattern destructuring (const { random } = Math, const { ["random"]: r } = Math, const { [k]: r } = ...).
  for (const item of memberDestructChecks) {
    const vdInit =
      item.containerNode.parent?.kind === SyntaxKind.VariableDeclaration
        ? (item.containerNode.parent as ts.VariableDeclaration).initializer
        : undefined;
    if (vdInit && e5001TargetNodes.has(unwrapParens(vdInit))) continue;
    const keys =
      item.staticMember !== undefined
        ? [item.staticMember]
        : item.keyExpr
          ? extractStringLiteralKeys(host, item.keyExpr)
          : undefined;
    if (!keys) continue;
    const containerTy = typeOf(item.containerNode);
    for (const k of keys) {
      if (!BANNED_MEMBER_NAMES.has(k)) continue;
      const owner = resolveBannedAmbientOwner(containerTy, k, item.ambientBaseId);
      if (owner) {
        emitAmbient(item.targetNode, `${owner}.${k}`, item.ambientBaseId?.getStart(sf));
        break;
      }
    }
  }

  // E5001: Accessing `.constructor` on a callable/constructor value exposes ambient `Function` (`(() => {}).constructor`).
  for (const item of fnConstructorPropChecks) {
    if (item.keyExpr && !extractStringLiteralKeys(host, item.keyExpr)?.includes("constructor")) {
      continue;
    }
    const baseType = typeOf(item.baseExpr);
    if (baseType && ta.hasCallableOrConstructSignature(baseType)) {
      emitAmbient(item.targetNode, "Function");
    }
  }
  for (const item of fnConstructorDestructChecks) {
    if (item.keyExpr && !extractStringLiteralKeys(host, item.keyExpr)?.includes("constructor")) {
      continue;
    }
    const containerType = typeOf(item.containerNode);
    if (containerType && ta.hasCallableOrConstructSignature(containerType)) {
      emitAmbient(item.targetNode, "Function");
    }
  }

  // E5001 / E6001 / E6003: Flat destructuring assignments (`({ parse } = obj)`, `({ constructor: C } = fn)`, `for await ({ parse } of asyncJson)`).
  // shortcut: bare `Math`/`JSON`/`@triad/core` inside nested destructuring is caught by A1 bare-namespace checks; non-bare nested defaults/slices are not recursively traversed here.
  const checkDestructAssignAmbient = (lhsNode: Node, rhsType: Type | undefined): void => {
    if (!rhsType) return;
    const inner = unwrapParens(lhsNode);
    if (inner.kind !== SyntaxKind.ObjectLiteralExpression) return;
    const rhsIsCallable = ta.hasCallableOrConstructSignature(rhsType);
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
      if (memberName === "constructor" && rhsIsCallable) {
        emitAmbient(prop, "Function");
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

  runExternalAnyChecks({
    host,
    sf,
    emitNode,
    typeOf,
    e1004Spans,
    e5001TargetNodes,
    typeAnnotationChecks,
    externalAnyChecks,
    destructAssignChecks,
    forOfDestructChecks,
  });

  runVarianceChecks({
    host,
    sf,
    fileLayer,
    emit,
    typeOf,
    varianceExprTargetChecks,
    varianceNodeTargetChecks,
    varianceLhsAssignChecks,
    varianceDestructAssignChecks,
    varianceForOfChecks,
    varianceClassHeritageChecks,
    varianceCallChecks,
    varianceReturnChecks,
    varianceYieldChecks,
  });

  const strict = runStrictChecks({
    host,
    sf,
    fileLayer,
    emitNode,
  });

  // C FFI ambient `*.c.d.ts` diagnostics (E7002/E4007) and real C header verification (E2009),
  // anchored directly to each offending `*.c.d.ts` declaration or `Ptr.sizeOf` call site.
  const referencedSpecs = new Set<string>(strict.importedCSpecs);
  if (referencedSpecs.size > 0 || strict.ptrSizeOfs.length > 0) {
    const cDecls = collectCDecls(host);
    if (cDecls.fileDiagnostics.length > 0) {
      out.push(...cDecls.fileDiagnostics);
    }
    for (const spec of referencedSpecs) {
      const merged = cDecls.specs.get(spec);
      if (merged && merged.diagnostics.length > 0) {
        out.push(...merged.diagnostics);
      }
    }
    out.push(...runHeaderCheck(cDecls, referencedSpecs, strict.ptrSizeOfs));
  }

  const finalOut = dedupeDiagnostics(out);
  finalOut.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.range.start.line - b.range.start.line ||
      a.range.start.col - b.range.start.col ||
      a.code.localeCompare(b.code),
  );

  return {
    result: {
      diagnostics: finalOut,
      timing: {
        startupMs: host.timings.startupMs,
        snapshotMs: host.timings.snapshotMs,
        semanticMs,
        batchTypesMs,
        batchSymbolsMs,
        typeNodeCount: typeNodes.length,
        symbolNodeCount: symbolNodes.length,
      },
    },
    strict,
    forAllCalls,
  };
}

export function checkFilesWithStrict(
  filePaths: readonly string[],
  opts?: CheckOptions,
): {
  readonly diagnostics: Diagnostic[];
  readonly results: OverlayResult[];
  readonly strictByFile: ReadonlyMap<string, StrictCheckResult>;
  readonly hostsByFile: ReadonlyMap<string, TsProjectHost>;
  readonly forAllCallsByFile: ReadonlyMap<string, ReadonlyMap<ts.CallExpression, ForAllCallInfo>>;
} {
  if (filePaths.length === 0) {
    return {
      diagnostics: [],
      results: [],
      strictByFile: new Map(),
      hostsByFile: new Map(),
      forAllCallsByFile: new Map(),
    };
  }
  const ownSession = opts?.session === undefined;
  const session = opts?.session ?? createTsSession();
  try {
    const absFiles = filePaths.map((f) => resolve(f));
    const opened = session.openForFiles(absFiles, opts?.tsconfigPath);
    const results: OverlayResult[] = [];
    const strictByFile = new Map<string, StrictCheckResult>();
    const hostsByFile = new Map<string, TsProjectHost>();
    const forAllCallsByFile = new Map<string, ReadonlyMap<ts.CallExpression, ForAllCallInfo>>();
    const allDiags: Diagnostic[] = [...opened.configDiagnostics];
    for (const absFile of absFiles) {
      const host = opened.hostsByFile.get(absFile)!;
      const { result, strict, forAllCalls } = checkLoadedSourceFileWithStrict(host, absFile);
      results.push(result);
      strictByFile.set(absFile, strict);
      hostsByFile.set(absFile, host);
      forAllCallsByFile.set(absFile, forAllCalls);
      allDiags.push(...result.diagnostics);
    }
    return {
      diagnostics: dedupeDiagnostics(allDiags),
      results,
      strictByFile,
      hostsByFile: ownSession ? new Map() : hostsByFile,
      forAllCallsByFile,
    };
  } finally {
    if (ownSession) session.close();
  }
}

export function checkFiles(
  filePaths: readonly string[],
  opts?: CheckOptions,
): { diagnostics: Diagnostic[]; results: OverlayResult[] } {
  const { diagnostics, results } = checkFilesWithStrict(filePaths, opts);
  return { diagnostics, results };
}

export function checkFile(filePath: string, opts?: CheckOptions): OverlayResult {
  const { diagnostics, results } = checkFiles([filePath], opts);
  const first = results[0]!;
  return { diagnostics, timing: first.timing };
}
