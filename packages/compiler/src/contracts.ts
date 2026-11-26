// Stage 1B contract (requires/ensures/invariant) & test(...) prologue resolution and checks (E6001/E6002/E6003/E2006).
import {
  CORE_PRIMITIVE_NAMES,
  hasContainedSpan,
  unwrapParens,
  type EmitFn,
  type EmitNodeFn,
} from "./ast-utils.ts";
import {
  SyntaxKind,
  type Node,
  type SourceFile,
  type TsProjectHost,
  type Type,
  type ts,
} from "./ts-host.ts";
import { getTypeAnalyzer, type TriadCorePrimitive } from "./type-analysis.ts";

export interface EnsuresTypeCheck {
  readonly fn: ts.FunctionLikeDeclaration;
  readonly predExpr: Node;
  readonly isAsync: boolean;
  readonly explicitTypeArg?: ts.TypeNode;
}

export interface ContractCapCheck {
  readonly node: Node;
  readonly contractRootId: number;
  readonly isShorthand?: boolean;
  readonly skipIfNamespace?: boolean;
}

export interface ContractMutCheck {
  readonly recvExpr: Node;
  readonly methodName: string;
  readonly targetNode: Node;
}

export interface ContractElemMutCheck {
  readonly recvExpr: Node;
  readonly argExpr: Node;
  readonly targetNode: Node;
}

export interface CoreMemberDestructCheck {
  readonly containerNode: Node;
  readonly staticMember?: string;
  readonly computedExpr?: Node;
  readonly targetNode: Node;
}

export interface CoreNamespaceElemCheck {
  readonly baseExpr: Node;
  readonly argExpr: Node;
  readonly targetNode: Node;
}

export function createContractContext(
  host: TsProjectHost,
  sf: SourceFile,
  emitNode: EmitNodeFn,
) {
  const ta = getTypeAnalyzer(host);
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
    } else if (node.kind === SyntaxKind.ShorthandPropertyAssignment) {
      const sp = node as ts.ShorthandPropertyAssignment;
      if (sp.name.kind === SyntaxKind.Identifier) {
        const name = (sp.name as ts.Identifier).text;
        mayMatch = CORE_PRIMITIVE_NAMES.has(name) || importedBindingNames.has(name);
      }
    } else if (node.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = node as ts.PropertyAccessExpression;
      const base = unwrapParens(pa.expression);
      mayMatch =
        CORE_PRIMITIVE_NAMES.has(pa.name.text) ||
        (base.kind === SyntaxKind.Identifier &&
          (importedNamespaceNames.has((base as ts.Identifier).text) ||
            importedBindingNames.has((base as ts.Identifier).text)));
    }
    const kind = mayMatch ? ta.getTriadCoreSymbolKind(node) : undefined;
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

  return {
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
  };
}

export interface RunContractChecksParams {
  readonly host: TsProjectHost;
  readonly sf: SourceFile;
  readonly emit: EmitFn;
  readonly emitNode: EmitNodeFn;
  readonly typeOf: (n: Node) => Type | undefined;
  readonly emitCoreMemberValueRef: (
    kind: TriadCorePrimitive,
    targetNode: Node,
    reason: string,
  ) => boolean;
  readonly ensuresTypeChecks: readonly EnsuresTypeCheck[];
  readonly coreMemberDestructChecks: readonly CoreMemberDestructCheck[];
  readonly coreNamespaceElemChecks: readonly CoreNamespaceElemCheck[];
  readonly deferredCorePropChecks: readonly ts.PropertyAccessExpression[];
  readonly contractMutChecks: readonly ContractMutCheck[];
  readonly contractElemMutChecks: readonly ContractElemMutCheck[];
  readonly contractPromiseCallChecks: readonly Node[];
  readonly contractCapChecks: readonly ContractCapCheck[];
}

export function runContractChecks(params: RunContractChecksParams): void {
  const {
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
  } = params;

  const ta = getTypeAnalyzer(host);

  // E2006: ensures(pred) predicate parameter must accept enclosing function return type (awaited if async).
  for (const item of ensuresTypeChecks) {
    const mismatch = ta.checkEnsuresPredicateType(
      item.fn,
      item.predExpr,
      item.isAsync,
      item.explicitTypeArg,
    );
    if (mismatch) {
      emitNode(
        "E2006",
        item.predExpr,
        `'ensures' predicate '${mismatch.actual}' does not accept function return type '${mismatch.expected}'`,
        { kind: "ensures-type-mismatch", expected: mismatch.expected, actual: mismatch.actual },
      );
    }
  }

  // E6001 / E6003: Destructuring `@triad/core` or re-export barrel namespaces (including aliased variables & spreads).
  for (const item of coreMemberDestructChecks) {
    const containerType = typeOf(item.containerNode);
    if (!containerType) continue;
    const candidateMembers: readonly string[] = item.staticMember
      ? [item.staticMember]
      : item.computedExpr
        ? (() => {
            const ct = typeOf(item.computedExpr);
            return ct ? ta.getStringLiteralValues(ct) : [];
          })()
        : [];
    for (const memberName of candidateMembers) {
      const kind = ta.getTriadCoreMemberKind(containerType, memberName);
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
    if (!baseType) continue;
    const argType = typeOf(item.argExpr);
    if (!argType) continue;
    for (const memberName of ta.getStringLiteralValues(argType)) {
      const kind = ta.getTriadCoreMemberKind(baseType, memberName);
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
    if (!baseType) continue;
    const kind = ta.getTriadCoreMemberKind(baseType, pa.name.text);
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
    if (recvType && ta.isMutatingContractCall(recvType, item.methodName)) {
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
    for (const methodName of ta.getStringLiteralValues(argType)) {
      if (ta.isMutatingContractCall(recvType, methodName)) {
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
    if (callType && ta.isPromiseType(callType)) {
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
    if (item.skipIfNamespace && ta.isModuleNamespaceType(t)) continue;
    if (!ta.hasCapabilityMarker(t)) continue;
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
}
