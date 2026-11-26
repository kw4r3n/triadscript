import { resolve } from "node:path";
import {
  ALL_ASSIGNMENT_OPS,
  BANNED_AMBIENT_GLOBALS,
  BANNED_AMBIENT_MEMBERS,
  BANNED_MEMBER_NAMES,
  IMPLICIT_ANY_TS_CODES,
  SUPPRESSED_AMBIENT_TS_CODES,
  TYPE_ONLY_NODE_KINDS,
  directiveKind,
  flattenFreshArrayElements,
  forEachBoundIdentifier,
  getQuarantineTargetNode,
  getStaticObjectLitPropKey,
  hasContainedSpan,
  isAccessBase,
  isAsConst,
  isAssignmentExpr,
  isAsyncFn,
  isDeclarationOrMemberName,
  isDestructuringTargetNode,
  isSafeVarToLetFix,
  rangeOfNode,
  rangeOfOffsets,
  scanLeadingLayerDirective,
  spanOverlapsAny,
  unwrapParens,
  unwrapTrailingExpr,
  type Layer,
} from "./ast-utils.ts";
import { createContractContext, runContractChecks } from "./contracts.ts";
import type { Diagnostic, Fix } from "./diagnostics.ts";
import { runExternalAnyChecks } from "./overlay-any.ts";
import { runVarianceAndUpcastChecks } from "./overlay-variance.ts";
import {
  NodeFlags,
  SyntaxKind,
  createTsSession,
  type Node,
  type TsHostSession,
  type TsProjectHost,
  type Type,
  type ts,
} from "./ts-host.ts";
import { getTypeAnalyzer } from "./type-analysis.ts";
import { getVarianceAnalyzer } from "./variance.ts";

export {
  BANNED_AMBIENT_GLOBALS,
  BANNED_MEMBER_NAMES,
  directiveKind,
  scanLeadingLayerDirective,
  type Layer,
};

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

export function checkLoadedSourceFile(host: TsProjectHost, absFile: string): OverlayResult {
  const sf = host.getSourceFile(absFile);
  if (!sf) {
    throw new Error(`overlay: source file not found in project: ${absFile}`);
  }
  const ta = getTypeAnalyzer(host);
  const va = getVarianceAnalyzer(host);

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
  const queueBindingCapNodes = (name: ts.BindingName | undefined): void => {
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
        if (be.propertyName?.kind === SyntaxKind.ComputedPropertyName) {
          queueType((be.propertyName as ts.ComputedPropertyName).expression);
        }
        if (be.initializer) queueType(be.initializer);
        queueBindingCapNodes(be.name);
      }
    }
  };

  const topLevelConstCapChecks: ts.VariableDeclaration[] = [];
  const topLevelExportDefaultCapChecks: ts.ExportAssignment[] = [];
  const topLevelStaticFieldCapChecks: ts.PropertyDeclaration[] = [];

  for (const stmt of sf.statements) {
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
        );
      } else if (!isAmbient) {
        for (const vd of declList.declarations) {
          if (!vd.initializer) continue;
          queueBindingCapNodes(vd.name);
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
    }
  }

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

  const forOfDestructChecks: {
    lhs: Node;
    expr: Node;
    isAwait: boolean;
  }[] = [];

  const fnConstructorPropChecks: {
    baseExpr: Node;
    targetNode: Node;
  }[] = [];

  const fnConstructorElemChecks: {
    baseExpr: Node;
    argExpr: Node;
    targetNode: Node;
  }[] = [];

  const fnConstructorDestructChecks: {
    containerNode: Node;
    staticConstructor?: boolean;
    computedExpr?: Node;
    targetNode: Node;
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
  const varianceExprTargetChecks: {
    expr: Node;
    targetTypeNode: ts.TypeNode;
    isSatisfies?: boolean;
  }[] = [];
  const varianceNodeTargetChecks: { expr: Node; targetNode: Node }[] = [];
  const varianceLhsAssignChecks: { lhs: Node; rhs: Node }[] = [];
  const varianceDestructAssignChecks: { lhs: Node; rhs: Node }[] = [];
  const varianceForOfChecks: { lhs: Node; expr: Node; isAwait: boolean }[] = [];
  const varianceClassHeritageChecks: (ts.ClassDeclaration | ts.ClassExpression)[] = [];
  const varianceInterfaceHeritageChecks: ts.InterfaceDeclaration[] = [];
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

    if (node.kind === SyntaxKind.InterfaceDeclaration) {
      const iface = node as ts.InterfaceDeclaration;
      if (iface.heritageClauses && iface.heritageClauses.length > 0) {
        varianceInterfaceHeritageChecks.push(iface);
      }
    }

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
            if (be.name.text === "constructor") {
              fnConstructorDestructChecks.push({
                containerNode: pat,
                staticConstructor: true,
                targetNode: be,
              });
            }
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
          if (nameText === "constructor") {
            fnConstructorDestructChecks.push({
              containerNode: pat,
              staticConstructor: true,
              targetNode: be,
            });
          }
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
          fnConstructorDestructChecks.push({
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
        varianceExprTargetChecks.push({
          expr: sat.expression,
          targetTypeNode: sat.type,
          isSatisfies: true,
        });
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
      emitNode("E1006", node, "Non-null assertion '!' is forbidden; check explicitly", {
        kind: "non-null",
      });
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
        const isNestedDefault = isDestructuringTargetNode(bin);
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
      if (pa.name.text === "constructor") {
        queueType(pa.expression);
        fnConstructorPropChecks.push({
          baseExpr: pa.expression,
          targetNode: pa,
        });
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
        fnConstructorElemChecks.push({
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
        varianceCallChecks.push(callOrNew);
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
        const shSym = resolveCorePrimitiveNode(sp);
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

  const unwrapTopLevelInit = (node: Node): Node => {
    let cur = unwrapParens(node);
    while (cur.kind === SyntaxKind.SatisfiesExpression) {
      cur = unwrapParens((cur as ts.SatisfiesExpression).expression);
    }
    return cur;
  };

  const resolveType = (node: Node): Type | undefined =>
    typeOf(node) ?? host.getTypeAtLocation(node);

  const findHeldCapOutsideKeys = (type: Type, excludedKeys: ReadonlySet<string>): Type | undefined => {
    const nn = host.getNonNullableType(type);
    for (const prop of host.checker.getPropertiesOfType(nn)) {
      if (excludedKeys.has(prop.name)) continue;
      const pt = host.getDeclaredSymbolType(prop);
      if (pt && ta.hasHeldCapability(pt)) return pt;
    }
    for (const idx of host.checker.getIndexInfosOfType(nn)) {
      if (ta.hasHeldCapability(idx.valueType)) return idx.valueType;
    }
    return undefined;
  };

  const checkTopLevelBindingCap = (
    name: ts.BindingName | undefined,
    initExpr: Node | undefined,
    initTypes: readonly Type[],
    reportNode: Node,
  ): void => {
    if (!name) return;
    if (name.kind === SyntaxKind.Identifier) {
      const idType = resolveType(name);
      if (idType && ta.hasHeldCapability(idType)) {
        emitTopLevelCap(reportNode, idType);
        return;
      }
      if (initExpr) {
        const exprType = resolveType(initExpr);
        if (exprType && ta.hasHeldCapability(exprType)) {
          emitTopLevelCap(reportNode, exprType);
          return;
        }
      }
      for (const it of initTypes) {
        if (ta.hasHeldCapability(it)) {
          emitTopLevelCap(reportNode, it);
          return;
        }
      }
      return;
    }

    const effInitTypes: readonly Type[] =
      initTypes.length > 0
        ? initTypes
        : initExpr
          ? (() => {
              const t = resolveType(initExpr);
              return t ? [t] : [];
            })()
          : [];
    const unwrappedInit = initExpr ? unwrapTopLevelInit(initExpr) : undefined;

    if (name.kind === SyntaxKind.ObjectBindingPattern) {
      const pat = name as ts.ObjectBindingPattern;
      const objLit =
        unwrappedInit?.kind === SyntaxKind.ObjectLiteralExpression
          ? (unwrappedInit as ts.ObjectLiteralExpression)
          : undefined;
      const destructuredKeys = new Set<string>();
      for (const el of pat.elements) {
        if (el.dotDotDotToken) continue;
        const key = el.propertyName
          ? getStaticObjectLitPropKey(el.propertyName)
          : el.name?.kind === SyntaxKind.Identifier
            ? (el.name as ts.Identifier).text
            : undefined;
        if (key !== undefined) destructuredKeys.add(key);
      }

      const litPropExpr = new Map<string, Node | null>();
      const overwrittenAfter: Set<string>[] = [];
      if (objLit) {
        const trailing = new Set<string>(destructuredKeys);
        overwrittenAfter.length = objLit.properties.length;
        for (let i = objLit.properties.length - 1; i >= 0; i--) {
          overwrittenAfter[i] = new Set(trailing);
          const p = objLit.properties[i]!;
          if (p.kind === SyntaxKind.PropertyAssignment) {
            const k = getStaticObjectLitPropKey((p as ts.PropertyAssignment).name);
            if (k !== undefined) trailing.add(k);
          } else if (p.kind === SyntaxKind.ShorthandPropertyAssignment) {
            const sp = p as ts.ShorthandPropertyAssignment;
            if (sp.name.kind === SyntaxKind.Identifier) trailing.add((sp.name as ts.Identifier).text);
          } else if (p.kind === SyntaxKind.GetAccessor) {
            const k = getStaticObjectLitPropKey((p as ts.GetAccessorDeclaration).name);
            if (k !== undefined) trailing.add(k);
          }
        }
        for (const prop of objLit.properties) {
          if (prop.kind === SyntaxKind.SpreadAssignment) {
            litPropExpr.clear();
          } else if (prop.kind === SyntaxKind.PropertyAssignment) {
            const key = getStaticObjectLitPropKey((prop as ts.PropertyAssignment).name);
            if (key !== undefined) litPropExpr.set(key, (prop as ts.PropertyAssignment).initializer);
          } else if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
            const sp = prop as ts.ShorthandPropertyAssignment;
            if (sp.name.kind === SyntaxKind.Identifier) {
              litPropExpr.set((sp.name as ts.Identifier).text, sp);
            }
          } else if (prop.kind === SyntaxKind.GetAccessor) {
            const key = getStaticObjectLitPropKey((prop as ts.GetAccessorDeclaration).name);
            if (key !== undefined) litPropExpr.set(key, null);
          }
        }
      }

      for (const be of pat.elements) {
        const beName = be.name;
        if (!beName) continue;
        const beReport: Node = beName.kind === SyntaxKind.Identifier ? beName : be;
        if (be.initializer) {
          checkTopLevelBindingCap(beName, be.initializer, [], beReport);
        }
        if (be.dotDotDotToken) {
          const restType = resolveType(beName);
          if (restType && ta.hasHeldCapability(restType)) {
            emitTopLevelCap(beReport, restType);
            continue;
          }
          let restHit: Type | undefined;
          if (objLit) {
            for (let pi = 0; pi < objLit.properties.length; pi++) {
              const prop = objLit.properties[pi]!;
              const excl = overwrittenAfter[pi]!;
              if (prop.kind === SyntaxKind.SpreadAssignment) {
                const st = resolveType((prop as ts.SpreadAssignment).expression);
                if (st) {
                  restHit = findHeldCapOutsideKeys(st, excl);
                  if (restHit) break;
                }
              } else if (prop.kind === SyntaxKind.PropertyAssignment) {
                const pa = prop as ts.PropertyAssignment;
                const key = getStaticObjectLitPropKey(pa.name);
                if (key !== undefined && excl.has(key)) continue;
                const pt = resolveType(pa.initializer);
                if (pt && ta.hasHeldCapability(pt)) {
                  restHit = pt;
                  break;
                }
              } else if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
                const sp = prop as ts.ShorthandPropertyAssignment;
                if (sp.name.kind === SyntaxKind.Identifier && excl.has((sp.name as ts.Identifier).text)) {
                  continue;
                }
                const pt = resolveType(sp);
                if (pt && ta.hasHeldCapability(pt)) {
                  restHit = pt;
                  break;
                }
              } else if (prop.kind === SyntaxKind.GetAccessor) {
                const ga = prop as ts.GetAccessorDeclaration;
                const key = getStaticObjectLitPropKey(ga.name);
                if (key !== undefined && excl.has(key)) continue;
                const pt = resolveType(ga);
                if (pt && ta.hasHeldCapability(pt)) {
                  restHit = pt;
                  break;
                }
              }
            }
          } else {
            for (const it of effInitTypes) {
              restHit = findHeldCapOutsideKeys(it, destructuredKeys);
              if (restHit) break;
            }
          }
          if (restHit) emitTopLevelCap(beReport, restHit);
          continue;
        }

        const staticKey = be.propertyName
          ? getStaticObjectLitPropKey(be.propertyName)
          : beName.kind === SyntaxKind.Identifier
            ? (beName as ts.Identifier).text
            : undefined;
        let subExpr: Node | undefined;
        let subTypes: readonly Type[] = [];
        if (staticKey !== undefined) {
          const litMatch = litPropExpr.get(staticKey);
          if (litMatch) {
            subExpr = litMatch;
          } else {
            subTypes = effInitTypes.flatMap((it) => va.getTargetPropertyTypes(it, staticKey));
          }
        } else if (be.propertyName?.kind === SyntaxKind.ComputedPropertyName) {
          const kt = resolveType((be.propertyName as ts.ComputedPropertyName).expression);
          if (kt) {
            subTypes = effInitTypes.flatMap((it) => va.getTargetComputedPropertyTypes(it, kt));
          }
        }
        checkTopLevelBindingCap(beName, subExpr, subTypes, beReport);
      }
      return;
    }

    if (name.kind === SyntaxKind.ArrayBindingPattern) {
      const pat = name as ts.ArrayBindingPattern;
      const flatEls =
        unwrappedInit?.kind === SyntaxKind.ArrayLiteralExpression
          ? flattenFreshArrayElements((unwrappedInit as ts.ArrayLiteralExpression).elements)
          : undefined;
      let sawSpreadInInit = false;
      for (let i = 0; i < pat.elements.length; i++) {
        const el = pat.elements[i]! as Node;
        if (el.kind !== SyntaxKind.BindingElement) {
          if (flatEls && i < flatEls.length && flatEls[i]!.kind === SyntaxKind.SpreadElement) {
            sawSpreadInInit = true;
          }
          continue;
        }
        const be = el as ts.BindingElement;
        const beName = be.name;
        if (!beName) continue;
        const beReport: Node = beName.kind === SyntaxKind.Identifier ? beName : be;
        if (be.initializer) {
          checkTopLevelBindingCap(beName, be.initializer, [], beReport);
        }
        if (be.dotDotDotToken) {
          const restType = resolveType(beName);
          if (restType && ta.hasHeldCapability(restType)) {
            emitTopLevelCap(beReport, restType);
            continue;
          }
          let restHit: Type | undefined;
          if (flatEls && !sawSpreadInInit) {
            for (let j = i; j < flatEls.length; j++) {
              const fe = flatEls[j]!;
              if (fe.kind === SyntaxKind.OmittedExpression) continue;
              if (fe.kind === SyntaxKind.SpreadElement) {
                const st = resolveType((fe as ts.SpreadElement).expression);
                if (st) {
                  for (const elemT of ta.getIterableElementTypes(st, 0, true)) {
                    if (ta.hasHeldCapability(elemT)) {
                      restHit = elemT;
                      break;
                    }
                  }
                }
              } else {
                const et = resolveType(fe);
                if (et && ta.hasHeldCapability(et)) restHit = et;
              }
              if (restHit) break;
            }
          } else {
            for (const it of effInitTypes) {
              for (const elemT of ta.getIterableElementTypes(it, i, true)) {
                if (ta.hasHeldCapability(elemT)) {
                  restHit = elemT;
                  break;
                }
              }
              if (restHit) break;
            }
          }
          if (restHit) emitTopLevelCap(beReport, restHit);
          continue;
        }

        let subExpr: Node | undefined;
        let subTypes: readonly Type[] = [];
        if (flatEls && !sawSpreadInInit && i < flatEls.length) {
          const fe = flatEls[i]!;
          if (fe.kind === SyntaxKind.SpreadElement) {
            sawSpreadInInit = true;
            subTypes = effInitTypes.flatMap((it) => ta.getIterableElementTypes(it, i, false));
          } else if (fe.kind !== SyntaxKind.OmittedExpression) {
            subExpr = fe;
          }
        } else {
          subTypes = effInitTypes.flatMap((it) => ta.getIterableElementTypes(it, i, false));
        }
        checkTopLevelBindingCap(beName, subExpr, subTypes, beReport);
      }
    }
  };

  for (const vd of topLevelConstCapChecks) {
    checkTopLevelBindingCap(vd.name, vd.initializer, [], vd);
  }
  for (const ea of topLevelExportDefaultCapChecks) {
    const t = resolveType(ea.expression);
    if (t && ta.hasHeldCapability(t)) {
      emitTopLevelCap(ea, t);
    }
  }
  for (const pd of topLevelStaticFieldCapChecks) {
    const propType = resolveType(pd);
    const initType = pd.initializer ? resolveType(pd.initializer) : undefined;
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
  const deferredSigChecks: typeof rtSigChecks = [];
  for (const item of rtSigChecks) {
    const capType = ta.getFunctionSignatureCapabilityType(item.fn);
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
  for (const item of deferredSigChecks) {
    const capType = ta.getFunctionSignatureCapabilityType(item.fn);
    if (!capType) continue;
    const start = item.fn.getStart(sf);
    const end = item.fn.getEnd();
    if (!hasContainedSpan(start, end, getEmittedSpans(item.rtRootId))) {
      emitRtCap(item.rtRootId, item.reportNode, item.fnName, capType);
    }
  }


  runContractChecks({
    host,
    sf,
    emit,
    emitNode,
    typeOf,
    emitCoreMemberValueRef,
    ensuresTypeChecks,
    coreMemberDestructChecks,
    coreNamespaceElemChecks,
    deferredCorePropChecks,
    contractMutChecks,
    contractElemMutChecks,
    contractPromiseCallChecks,
    contractCapChecks,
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
    if (ta.isAmbientGlobalSymbol(sym, sf)) {
      emitAmbient(item.targetNode, item.id.text, item.id.getStart(sf));
    }
  }

  // E5001: Property access (Math.random, (Math).random, alias m.random, JSON.parse, declare const Math).
  for (const item of memberPropChecks) {
    const baseType = typeOf(item.baseExpr);
    let owner = baseType
      ? ta.getBannedAmbientMemberTypeOwner(baseType, item.memberName)
      : undefined;
    if (
      !owner &&
      item.ambientBaseId &&
      BANNED_AMBIENT_MEMBERS.get(item.ambientBaseId.text)?.has(item.memberName) &&
      ta.isAmbientGlobalSymbol(symbolOf(item.ambientBaseId), sf)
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
    for (const memberName of ta.getStringLiteralValues(argType)) {
      if (!BANNED_MEMBER_NAMES.has(memberName)) continue;
      let owner = baseType ? ta.getBannedAmbientMemberTypeOwner(baseType, memberName) : undefined;
      if (
        !owner &&
        item.ambientBaseId &&
        BANNED_AMBIENT_MEMBERS.get(item.ambientBaseId.text)?.has(memberName) &&
        ta.isAmbientGlobalSymbol(symbolOf(item.ambientBaseId), sf)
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
            return ct ? ta.getStringLiteralValues(ct) : [];
          })()
        : [];
    for (const memberName of candidateMembers) {
      if (!BANNED_MEMBER_NAMES.has(memberName)) continue;
      let owner = containerType
        ? ta.getBannedAmbientMemberTypeOwner(containerType, memberName)
        : undefined;
      if (
        !owner &&
        item.ambientBaseId &&
        BANNED_AMBIENT_MEMBERS.get(item.ambientBaseId.text)?.has(memberName) &&
        ta.isAmbientGlobalSymbol(symbolOf(item.ambientBaseId), sf)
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
      if (pa.name.kind === SyntaxKind.NumericLiteral) {
        return [String(Number((pa.name as ts.NumericLiteral).text))];
      }
      if (pa.name.kind === SyntaxKind.ComputedPropertyName) {
        const ct = typeOf((pa.name as ts.ComputedPropertyName).expression);
        return ct ? ta.getStringLiteralValues(ct) : [];
      }
    }
    return [];
  };

  // E5001: Accessing `.constructor` on a callable/constructor value exposes ambient `Function` (`(() => {}).constructor`).
  for (const item of fnConstructorPropChecks) {
    const baseType = typeOf(item.baseExpr);
    if (baseType && ta.hasCallableOrConstructSignature(baseType)) {
      emitAmbient(item.targetNode, "Function");
    }
  }
  for (const item of fnConstructorElemChecks) {
    const baseType = typeOf(item.baseExpr);
    if (!baseType || !ta.hasCallableOrConstructSignature(baseType)) continue;
    const argType = typeOf(item.argExpr);
    if (argType && ta.getStringLiteralValues(argType).includes("constructor")) {
      emitAmbient(item.targetNode, "Function");
    }
  }
  for (const item of fnConstructorDestructChecks) {
    const containerType = typeOf(item.containerNode);
    if (!containerType || !ta.hasCallableOrConstructSignature(containerType)) continue;
    if (item.staticConstructor) {
      emitAmbient(item.targetNode, "Function");
    } else if (item.computedExpr) {
      const ct = typeOf(item.computedExpr);
      if (ct && ta.getStringLiteralValues(ct).includes("constructor")) {
        emitAmbient(item.targetNode, "Function");
      }
    }
  }

  const checkDestructAssignAmbient = (
    lhsNode: Node,
    rhsType: Type | undefined,
    ambientBaseId?: ts.Identifier,
    tupleOffset = 0,
  ): void => {
    const inner = unwrapParens(lhsNode);
    if (
      inner.kind === SyntaxKind.BinaryExpression &&
      (inner as ts.BinaryExpression).operatorToken.kind === SyntaxKind.EqualsToken
    ) {
      const b = inner as ts.BinaryExpression;
      checkDestructAssignAmbient(b.left, rhsType, ambientBaseId, tupleOffset);
      const defType = typeOf(b.right);
      if (defType) {
        checkDestructAssignAmbient(b.left, defType, ambientMemberIdOf(b.right), tupleOffset);
      }
      return;
    }
    if (inner.kind === SyntaxKind.ObjectLiteralExpression) {
      const rhsIsCallable = rhsType !== undefined && ta.hasCallableOrConstructSignature(rhsType);
      for (const prop of (inner as ts.ObjectLiteralExpression).properties) {
        const names = getObjectPropMemberNames(prop);
        let recursedProp = false;
        for (const memberName of names) {
          if (rhsType) {
            const coreKind = ta.getTriadCoreMemberKind(rhsType, memberName);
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
          if (memberName === "constructor" && rhsIsCallable) {
            emitAmbient(prop, "Function");
            break;
          }
          if (BANNED_MEMBER_NAMES.has(memberName)) {
            let owner = rhsType
              ? ta.getBannedAmbientMemberTypeOwner(rhsType, memberName)
              : undefined;
            if (
              !owner &&
              ambientBaseId &&
              BANNED_AMBIENT_MEMBERS.get(ambientBaseId.text)?.has(memberName) &&
              ta.isAmbientGlobalSymbol(symbolOf(ambientBaseId), sf)
            ) {
              owner = ambientBaseId.text as "Math" | "JSON";
            }
            if (owner) {
              emitAmbient(prop, `${owner}.${memberName}`, ambientBaseId?.getStart(sf));
              break;
            }
          }
          if (prop.kind === SyntaxKind.PropertyAssignment) {
            const init = (prop as ts.PropertyAssignment).initializer;
            const propTypes = rhsType ? va.getTargetPropertyTypes(rhsType, memberName) : [];
            if (propTypes.length > 0) {
              recursedProp = true;
              for (const pt of propTypes) {
                checkDestructAssignAmbient(init, pt);
              }
            }
          }
        }
        if (prop.kind === SyntaxKind.PropertyAssignment && !recursedProp) {
          checkDestructAssignAmbient((prop as ts.PropertyAssignment).initializer, undefined);
        }
      }
      return;
    }
    if (inner.kind === SyntaxKind.ArrayLiteralExpression) {
      const els = (inner as ts.ArrayLiteralExpression).elements;
      for (let i = 0; i < els.length; i++) {
        const el = els[i]!;
        if (el.kind === SyntaxKind.OmittedExpression) continue;
        if (el.kind === SyntaxKind.SpreadElement) {
          const spTarget = unwrapParens((el as ts.SpreadElement).expression);
          if (spTarget.kind === SyntaxKind.ArrayLiteralExpression) {
            checkDestructAssignAmbient(spTarget, rhsType, undefined, tupleOffset + i);
          } else if (spTarget.kind === SyntaxKind.ObjectLiteralExpression) {
            for (const nProp of (spTarget as ts.ObjectLiteralExpression).properties) {
              if (nProp.kind !== SyntaxKind.PropertyAssignment) continue;
              const pa = nProp as ts.PropertyAssignment;
              const kNames = getObjectPropMemberNames(pa);
              let recursed = false;
              for (const kn of kNames) {
                const numK = Number(kn);
                if (Number.isInteger(numK) && numK >= 0 && String(numK) === kn && rhsType) {
                  for (const elemType of ta.getIterableElementTypes(
                    rhsType,
                    tupleOffset + i + numK,
                    false,
                  )) {
                    recursed = true;
                    checkDestructAssignAmbient(pa.initializer, elemType);
                  }
                }
              }
              if (!recursed) checkDestructAssignAmbient(pa.initializer, undefined);
            }
          }
          continue;
        }
        const elemTypes = rhsType ? ta.getIterableElementTypes(rhsType, tupleOffset + i, false) : [];
        if (elemTypes.length > 0) {
          for (const elemType of elemTypes) {
            checkDestructAssignAmbient(el, elemType);
          }
        } else {
          checkDestructAssignAmbient(el, undefined);
        }
      }
    }
  };

  for (const item of destructAssignChecks) {
    checkDestructAssignAmbient(item.lhs, typeOf(item.rhs), item.ambientBaseId);
  }
  for (const item of forOfDestructChecks) {
    const iterType = typeOf(item.expr);
    const elems = iterType
      ? item.isAwait
        ? ta.getAsyncIterableElementTypes(iterType)
        : ta.getIterableElementTypes(iterType, 0, true)
      : [];
    if (elems.length > 0) {
      for (const elemType of elems) {
        checkDestructAssignAmbient(item.lhs, elemType);
      }
    } else {
      checkDestructAssignAmbient(item.lhs, undefined);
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
    externalAnyChecks,
    destructAssignChecks,
    forOfDestructChecks,
  });

  runVarianceAndUpcastChecks({
    host,
    sf,
    emit,
    emitAmbient,
    emitCoreMemberValueRef,
    typeOf,
    varianceExprTargetChecks,
    varianceNodeTargetChecks,
    varianceLhsAssignChecks,
    varianceDestructAssignChecks,
    varianceForOfChecks,
    varianceClassHeritageChecks,
    varianceInterfaceHeritageChecks,
    varianceCallChecks,
    varianceTaggedTemplateChecks,
    varianceReturnChecks,
    varianceYieldChecks,
  });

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

