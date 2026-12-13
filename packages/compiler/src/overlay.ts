import { resolve } from "node:path";
import {
  ALL_ASSIGNMENT_OPS,
  IMPLICIT_ANY_TS_CODES,
  SUPPRESSED_AMBIENT_TS_CODES,
  TYPE_ONLY_NODE_KINDS,
  directiveKind,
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
  isSafeVarToLetFix,
  isUnsafeDirective,
  rangeOfNode,
  rangeOfOffsets,
  scanLeadingDirectives,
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
} from "./overlay-any.ts";
import {
  createBoundaryChecker,
  validateFileBoundaryDeclsAndImports,
} from "./overlay-boundary.ts";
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
  NodeFlags,
  SyntaxKind,
  createTsSession,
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

function sortDiagnostics(diags: Diagnostic[]): void {
  diags.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.range.start.line - b.range.start.line ||
      a.range.start.col - b.range.start.col ||
      a.code.localeCompare(b.code),
  );
}

export function checkLoadedSourceFileWithStrict(
  host: TsProjectHost,
  absFile: string,
  opts?: { readonly skipHeaderCheck?: boolean },
): {
  readonly result: OverlayResult;
  readonly strict: StrictCheckResult;
  readonly forAllCalls: ReadonlyMap<ts.CallExpression, ForAllCallInfo>;
} {
  const sf = host.getSourceFile(absFile);
  if (!sf) {
    throw new Error(`overlay: source file not found in project: ${absFile}`);
  }
  const canonFile = safeRealpath(sf.fileName);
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
      file: canonFile,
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

  // Phase 1: Validate file-level directives, C FFI imports/re-exports (E7002), and internal imports (E5003).
  const {
    fileLayer,
    acceptedDirectiveStmts,
    rtOverloadFnNames,
    isCoreInternalSpec,
  } = validateFileBoundaryDeclsAndImports({ sf, canonFile, emitNode });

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

  const boundary = createBoundaryChecker({ host, sf, ta, emitNode, queueType });
  boundary.scanTopLevelStatements(sf.statements);

  const boolChecks: Node[] = [];
  const discardedExprChecks: Node[] = [];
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

  const destructAssignChecks: DestructAssignCheck[] = [];
  const forOfDestructChecks: ForOfDestructCheck[] = [];

  const typeAnnotationChecks: ts.TypeNode[] = [];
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
        typeAnnotationChecks.push(fn.type);
      }
      if (!nextInType) {
        if (nextContractRootId === undefined) markFunctionPrologueContracts(fn);
        if (nextContractRootId !== undefined && isAsyncFn(fn)) {
          emitNode("E6002", fn, "Contract expression cannot contain async functions", {
            kind: "async",
          });
        }
        if (
          nextLayer === "managed" &&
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
          if (nextLayer === "managed" && p.initializer) {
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
        boundary.checkClassForge(cls, inTestBlock);
      }
      if (!nextInType && nextLayer === "managed" && cls.heritageClauses && cls.heritageClauses.length > 0) {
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
        typeAnnotationChecks.push(pd.type);
      }
      if (pd.postfixToken?.kind === SyntaxKind.ExclamationToken) {
        emitNode(
          "E1006",
          pd.postfixToken,
          "Definite assignment assertion '!' is forbidden; initialize explicitly",
          { kind: "definite-assignment" },
        );
      }
      if (!nextInType && nextLayer === "managed" && pd.type && pd.initializer) {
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
      if (tp.constraint && tp.constraint.kind !== SyntaxKind.AnyKeyword) {
        typeAnnotationChecks.push(tp.constraint);
      }
      if (tp.defaultType && tp.defaultType.kind !== SyntaxKind.AnyKeyword) {
        typeAnnotationChecks.push(tp.defaultType);
      }
    } else if (node.kind === SyntaxKind.Parameter) {
      const p = node as ts.ParameterDeclaration;
      if (p.type && p.type.kind !== SyntaxKind.AnyKeyword) {
        typeAnnotationChecks.push(p.type);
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
        typeAnnotationChecks.push(tn);
      }
    } else if (node.kind === SyntaxKind.ExpressionWithTypeArguments) {
      for (const typeArg of (node as ts.ExpressionWithTypeArguments).typeArguments ?? []) {
        if (typeArg.kind !== SyntaxKind.AnyKeyword) {
          typeAnnotationChecks.push(typeArg);
        }
      }
      if (!nextInType) {
        queueScopedExprChecks(node);
      }
    } else if (node.kind === SyntaxKind.VariableDeclaration) {
      const vd = node as ts.VariableDeclaration;
      if (vd.type && vd.type.kind !== SyntaxKind.AnyKeyword) {
        typeAnnotationChecks.push(vd.type);
      }
      if (vd.exclamationToken) {
        emitNode(
          "E1006",
          vd.exclamationToken,
          "Definite assignment assertion '!' is forbidden; initialize explicitly",
          { kind: "definite-assignment" },
        );
      }
      if (!nextInType && nextLayer === "managed" && vd.type && vd.initializer) {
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
      if (nextLayer === "managed" && be.initializer) {
        queueType(be);
        varianceNodeTargetChecks.push({ expr: be.initializer, targetNode: be });
      }
      const pat = be.parent;
      if (pat?.kind === SyntaxKind.ObjectBindingPattern) {
        const initExpr =
          pat.parent?.kind === SyntaxKind.VariableDeclaration
            ? (pat.parent as ts.VariableDeclaration).initializer
            : undefined;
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
          if (staticKey === "forAll") {
            forAllValueRefChecks.push({ node: be, recvExpr: pat });
          }
          boundary.recordBindingElement(be, pat, initExpr, staticKey);
        } else if (be.propertyName?.kind === SyntaxKind.ComputedPropertyName) {
          queueType(pat);
          boundary.recordBindingElement(be, pat, initExpr, undefined);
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
      if (!nextInType && nextLayer === "managed") {
        varianceExprTargetChecks.push({ expr: sat.expression, targetTypeNode: sat.type });
      }
      visitChild(sat.expression);
      visitChild(sat.type, true);
      return;
    } else if (node.kind === SyntaxKind.ReturnStatement) {
      const ret = node as ts.ReturnStatement;
      if (!nextInType && nextLayer === "managed" && ret.expression && nextEnclosingFn) {
        varianceReturnChecks.push({
          expr: ret.expression,
          fn: nextEnclosingFn,
          isAsync: isAsyncFn(nextEnclosingFn),
        });
      }
    } else if (node.kind === SyntaxKind.YieldExpression) {
      const ye = node as ts.YieldExpression;
      // shortcut: yield* delegation covariance is omitted; only direct yield expressions are checked.
      if (!nextInType && nextLayer === "managed" && !ye.asteriskToken && ye.expression && nextEnclosingFn) {
        varianceYieldChecks.push({
          expr: ye.expression,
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
          discardedExprChecks.push(target);
        }
      }
    } else if (node.kind === SyntaxKind.BinaryExpression) {
      const bin = node as ts.BinaryExpression;
      const op = bin.operatorToken.kind;
      if (!nextInType) {
        boundary.checkAssignmentForge(bin, inTestBlock);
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
          discardedExprChecks.push(discarded);
        }
      } else if (
        !nextInType &&
        op === SyntaxKind.EqualsToken &&
        (bin.left.kind === SyntaxKind.ObjectLiteralExpression ||
          bin.left.kind === SyntaxKind.ArrayLiteralExpression)
      ) {
        if (!isDestructuringTargetNode(bin)) {
          queueType(bin.right);
          destructAssignChecks.push({ lhs: bin.left, rhs: bin.right });
          if (nextLayer === "managed") {
            varianceDestructAssignChecks.push({ lhs: bin.left, rhs: bin.right });
          }
        }
      } else if (
        !nextInType &&
        nextLayer === "managed" &&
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
            discardedExprChecks.push(target);
          }
        }
        if (f.incrementor) {
          const target = unwrapTrailingExpr(f.incrementor);
          if (!isAssignmentExpr(target)) {
            queueType(target);
            discardedExprChecks.push(target);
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
        if (nextLayer === "managed") {
          varianceForOfChecks.push({
            lhs: forOf.initializer,
            expr: forOf.expression,
            isAwait,
          });
        }
        const initInner = unwrapParens(forOf.initializer);
        if (
          initInner.kind === SyntaxKind.ObjectLiteralExpression ||
          initInner.kind === SyntaxKind.ArrayLiteralExpression
        ) {
          queueType(forOf.expression);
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
      boundary.recordPropertyAccess(pa, inTestBlock);
      if (!handledCoreCallees.has(pa)) {
        const coreKind = resolveCorePrimitiveNode(pa);
        if (coreKind) emitCoreMemberValueRef(coreKind, pa);
        else boundary.recordCorePropValue(pa);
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
      queueExternalAny(pa, "prop", pa.expression);
      queueScopedExprChecks(pa, { skipIfNamespace: isAccessBase(pa) });
    } else if (!nextInType && node.kind === SyntaxKind.ElementAccessExpression) {
      const ea = node as ts.ElementAccessExpression;
      const staticKey = getStaticStringLiteral(ea.argumentExpression);
      if (staticKey === "forAll") {
        queueType(ea.expression);
        forAllValueRefChecks.push({ node: ea, recvExpr: ea.expression });
      }
      boundary.recordElementAccess(ea, staticKey);
      queueExternalAny(ea, "elem", ea.expression);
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
      boundary.queueBareNamespaceCheck(node);
      if (
        nextLayer === "managed" &&
        (node.kind === SyntaxKind.CallExpression || node.kind === SyntaxKind.NewExpression)
      ) {
        varianceCallChecks.push(node as ts.CallExpression | ts.NewExpression);
      }
      for (const typeArg of (
        node as ts.CallExpression | ts.NewExpression | ts.TaggedTemplateExpression
      ).typeArguments ?? []) {
        if (typeArg.kind !== SyntaxKind.AnyKeyword) {
          typeAnnotationChecks.push(typeArg);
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
        // Forbid literal dynamic `import("@kw4r3n/triad-core/internal")` (E5003).
        if (call.expression.kind === SyntaxKind.ImportKeyword && call.arguments[0]) {
          const dynSpec = getStaticStringLiteral(call.arguments[0]);
          if (dynSpec !== undefined && isCoreInternalSpec(dynSpec)) {
            emitNode(
              "E5003",
              call,
              `Importing internal runtime module '${dynSpec}' is forbidden in user code`,
              { kind: "internal-import", spec: dynSpec },
            );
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
      boundary.queueBareNamespaceCheck(aw);
      if (nextContractRootId !== undefined) {
        emitNode("E6002", aw, "Contract expression cannot use 'await'", { kind: "async" });
      }
    } else if (
      !nextInType &&
      (node.kind === SyntaxKind.ThisKeyword || node.kind === SyntaxKind.ObjectLiteralExpression)
    ) {
      if (node.kind === SyntaxKind.ObjectLiteralExpression && !isDestructuringTargetNode(node)) {
        boundary.checkObjectLiteralForge(node as ts.ObjectLiteralExpression, inTestBlock);
      }
      queueScopedExprChecks(node);
    } else if (!nextInType && node.kind === SyntaxKind.ShorthandPropertyAssignment) {
      const sp = node as ts.ShorthandPropertyAssignment;
      if (sp.name.kind === SyntaxKind.Identifier) {
        const id = sp.name as ts.Identifier;
        boundary.recordShorthand(sp, id, inTestBlock);
        const shSym = resolveCorePrimitiveNode(sp);
        if (shSym) emitCoreMemberValueRef(shSym, sp);
        queueExternalAny(sp, "shorthand");
        queueScopedExprChecks(sp, { isShorthand: true });
      }
    } else if (!nextInType && node.kind === SyntaxKind.Identifier) {
      const id = node as ts.Identifier;
      if (!isDeclarationOrMemberName(id)) {
        boundary.recordIdentifier(id, inTestBlock);
        if (!handledCoreCallees.has(id)) {
          const coreKind = resolveCorePrimitiveNode(id);
          if (coreKind) emitCoreMemberValueRef(coreKind, id);
        }
        queueExternalAny(id, "id");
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
  boundary.checkTopLevelCapabilities(typeOf);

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
  // E2015: Unused Result<T, E> value in expression statements, comma LHS, or for init/incrementor.
  for (const n of discardedExprChecks) {
    const t = typeOf(n);
    if (!t) continue;
    if (ta.isPromiseType(t)) {
      emitNode("E2002", n, "Unawaited Promise statement; await it explicitly", {
        kind: "unawaited-promise",
      });
    } else if (ta.isResultType(t)) {
      emitNode(
        "E2015",
        n,
        "Unused Result<T, E> value; handle it, return it, or discard explicitly with 'void expr'",
        { kind: "unused-result" },
      );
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

  const {
    batchSymbolsMs,
    symbolNodeCount,
    ambientErrorSpans,
    e5001TargetNodes,
  } = boundary.verifySymbolAndMemberBoundaries({
    typeOf,
    emitCoreMemberValueRef,
    destructAssignChecks,
    forOfDestructChecks,
  });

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
  if (!opts?.skipHeaderCheck && (referencedSpecs.size > 0 || strict.ptrSizeOfs.length > 0)) {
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
  sortDiagnostics(finalOut);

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
        symbolNodeCount,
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
    const checkedByCanon = new Map<string, ReturnType<typeof checkLoadedSourceFileWithStrict>>();
    const batchHeaderCheck = absFiles.length > 1;
    const hostSpecs = new Map<
      TsProjectHost,
      {
        readonly specs: Set<string>;
        readonly ptrSizeOfs: StrictCheckResult["ptrSizeOfs"][number][];
        readonly entries: {
          readonly result: OverlayResult;
          readonly strict: StrictCheckResult;
        }[];
      }
    >();
    for (const absFile of absFiles) {
      const host = opened.hostsByFile.get(absFile)!;
      const sf = host.getSourceFile(absFile);
      const canonKey = sf ? safeRealpath(sf.fileName) : safeRealpath(absFile);
      let checked = checkedByCanon.get(canonKey);
      if (!checked) {
        checked = checkLoadedSourceFileWithStrict(host, absFile, batchHeaderCheck ? { skipHeaderCheck: true } : undefined);
        checkedByCanon.set(canonKey, checked);
        allDiags.push(...checked.result.diagnostics);
        if (batchHeaderCheck && (checked.strict.importedCSpecs.length > 0 || checked.strict.ptrSizeOfs.length > 0)) {
          let grp = hostSpecs.get(host);
          if (!grp) {
            grp = { specs: new Set(), ptrSizeOfs: [], entries: [] };
            hostSpecs.set(host, grp);
          }
          for (const s of checked.strict.importedCSpecs) grp.specs.add(s);
          grp.ptrSizeOfs.push(...checked.strict.ptrSizeOfs);
          grp.entries.push({ result: checked.result, strict: checked.strict });
        }
      }
      results.push(checked.result);
      strictByFile.set(absFile, checked.strict);
      hostsByFile.set(absFile, host);
      forAllCallsByFile.set(absFile, checked.forAllCalls);
    }
    for (const [host, grp] of hostSpecs) {
      const cDecls = collectCDecls(host);
      const batchDiags: Diagnostic[] = [...cDecls.fileDiagnostics];
      for (const spec of grp.specs) {
        const merged = cDecls.specs.get(spec);
        if (merged && merged.diagnostics.length > 0) batchDiags.push(...merged.diagnostics);
      }
      batchDiags.push(...runHeaderCheck(cDecls, grp.specs, grp.ptrSizeOfs));
      if (batchDiags.length > 0) {
        allDiags.push(...batchDiags);
        for (const ent of grp.entries) {
          const entSpecs = new Set(ent.strict.importedCSpecs);
          const entDiags: Diagnostic[] = [...cDecls.fileDiagnostics];
          for (const spec of entSpecs) {
            const merged = cDecls.specs.get(spec);
            if (merged && merged.diagnostics.length > 0) entDiags.push(...merged.diagnostics);
          }
          entDiags.push(...runHeaderCheck(cDecls, entSpecs, ent.strict.ptrSizeOfs));
          if (entDiags.length > 0) {
            const merged = dedupeDiagnostics([...ent.result.diagnostics, ...entDiags]);
            sortDiagnostics(merged);
            ent.result.diagnostics.splice(0, ent.result.diagnostics.length, ...merged);
          }
        }
      }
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
