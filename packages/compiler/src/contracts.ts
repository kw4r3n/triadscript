// Stage 1B contract (requires/ensures/invariant) & test(...) prologue resolution and checks (E6001/E6002/E6003/E2006).
import {
  CORE_PRIMITIVE_NAMES,
  getStaticStringLiteral,
  hasContainedSpan,
  unwrapParens,
  type EmitFn,
  type EmitNodeFn,
} from "./ast-utils.ts";
import {
  SignatureKind,
  SyntaxKind,
  type Node,
  type SourceFile,
  type TsProjectHost,
  type Type,
  type ts,
} from "./ts-host.ts";
import { getTypeAnalyzer, type TriadCorePrimitive, type TypeAnalyzer } from "./type-analysis.ts";

interface EnsuresTypeCheck {
  readonly fn: ts.FunctionLikeDeclaration;
  readonly predExpr: Node;
  readonly isAsync: boolean;
  readonly explicitTypeArg?: ts.TypeNode;
}

export interface ContractCapCheck {
  readonly node: Node;
  readonly contractRootId: number;
  readonly skipIfNamespace?: boolean;
}

export interface ContractMutCheck {
  readonly recvExpr: Node;
  readonly methodName: string;
  readonly targetNode: Node;
}

export interface CoreMemberDestructCheck {
  readonly containerNode: Node;
  readonly staticMember: string;
  readonly targetNode: Node;
}

/** Pre-scans value imports in `sf` and returns a cached resolver for `@triad/core` primitive nodes. */
export function createCorePrimitiveResolver(
  sf: SourceFile,
  ta: TypeAnalyzer,
): (node: Node) => TriadCorePrimitive | undefined {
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
  return (node: Node): TriadCorePrimitive | undefined => {
    const inner = unwrapParens(node);
    const cached = coreKindCache.get(inner);
    if (cached !== undefined) return cached ?? undefined;
    let mayMatch = false;
    if (inner.kind === SyntaxKind.Identifier) {
      const name = (inner as ts.Identifier).text;
      mayMatch = CORE_PRIMITIVE_NAMES.has(name) || importedBindingNames.has(name);
    } else if (inner.kind === SyntaxKind.ShorthandPropertyAssignment) {
      const sp = inner as ts.ShorthandPropertyAssignment;
      if (sp.name.kind === SyntaxKind.Identifier) {
        const name = (sp.name as ts.Identifier).text;
        mayMatch = CORE_PRIMITIVE_NAMES.has(name) || importedBindingNames.has(name);
      }
    } else if (inner.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = inner as ts.PropertyAccessExpression;
      let root = unwrapParens(pa.expression);
      while (root.kind === SyntaxKind.PropertyAccessExpression) {
        root = unwrapParens((root as ts.PropertyAccessExpression).expression);
      }
      mayMatch =
        CORE_PRIMITIVE_NAMES.has(pa.name.text) ||
        (root.kind === SyntaxKind.Identifier &&
          (importedNamespaceNames.has((root as ts.Identifier).text) ||
            importedBindingNames.has((root as ts.Identifier).text)));
    }
    const kind = mayMatch ? ta.getTriadCoreSymbolKind(inner) : undefined;
    coreKindCache.set(inner, kind ?? null);
    return kind;
  };
}

export function createContractContext(
  host: TsProjectHost,
  sf: SourceFile,
  emitNode: EmitNodeFn,
) {
  const ta = getTypeAnalyzer(host);
  const resolveCorePrimitiveNode = createCorePrimitiveResolver(sf, ta);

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
  const ensuresTypeChecks: EnsuresTypeCheck[] = [];

  const extractDirectCoreStmtCall = (
    stmt: ts.Statement,
  ): { call: ts.CallExpression; kind: TriadCorePrimitive } | undefined => {
    if (stmt.kind !== SyntaxKind.ExpressionStatement) return undefined;
    const expr = (stmt as ts.ExpressionStatement).expression;
    if (expr.kind !== SyntaxKind.CallExpression) return undefined;
    const call = expr as ts.CallExpression;
    if (call.questionDotToken) return undefined;
    const callee = call.expression;
    if (
      callee.kind === SyntaxKind.PropertyAccessExpression &&
      (callee as ts.PropertyAccessExpression).questionDotToken
    ) {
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
    reason?: string,
    subject = `'${kind}'`,
  ): boolean => {
    if (kind === "requires" || kind === "ensures" || kind === "invariant") {
      emitNode(
        "E6001",
        targetNode,
        `${subject} ${reason ?? "cannot be used as a first-class value outside a contract call"}`,
        { contract: kind, kind: "value-ref" },
      );
      return true;
    }
    if (kind === "test") {
      emitNode(
        "E6003",
        targetNode,
        `${subject} ${reason ?? "cannot be used as a first-class value outside a top-level test declaration"}`,
        { kind: "value-ref" },
      );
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

interface RunContractChecksParams {
  readonly host: TsProjectHost;
  readonly sf: SourceFile;
  readonly emit: EmitFn;
  readonly emitNode: EmitNodeFn;
  readonly typeOf: (n: Node) => Type | undefined;
  readonly emitCoreMemberValueRef: (
    kind: TriadCorePrimitive,
    targetNode: Node,
    reason?: string,
    subject?: string,
  ) => boolean;
  readonly ensuresTypeChecks: readonly EnsuresTypeCheck[];
  readonly coreMemberDestructChecks: readonly CoreMemberDestructCheck[];
  readonly contractMutChecks: readonly ContractMutCheck[];
  readonly contractCallChecks: readonly ts.CallExpression[];
  readonly contractPromiseCallChecks: readonly Node[];
  readonly contractCapChecks: readonly ContractCapCheck[];
}

function isMutTypeNode(
  host: TsProjectHost,
  tn: ts.TypeNode | undefined,
  seen = new Set<number>(),
): boolean {
  if (!tn) return false;
  let cur: ts.TypeNode = tn;
  while (cur.kind === SyntaxKind.ParenthesizedType) {
    cur = (cur as ts.ParenthesizedTypeNode).type;
  }
  if (cur.kind !== SyntaxKind.TypeReference) return false;
  const tr = cur as ts.TypeReferenceNode;
  const rawSym = host.getSymbolAtLocation(tr.typeName);
  const sym = rawSym ? host.resolveAliased(rawSym) : undefined;
  if (!sym) return false;
  if (sym.name === "Mut" && sym.declarations.some((d) => host.isTriadCorePath(d.path))) {
    return true;
  }
  if (seen.has(sym.id)) return false;
  seen.add(sym.id);
  for (const dh of sym.declarations) {
    const d = dh.resolve();
    if (d?.kind === SyntaxKind.TypeAliasDeclaration) {
      if (isMutTypeNode(host, (d as ts.TypeAliasDeclaration).type, seen)) return true;
    }
  }
  return false;
}

function declHasMutParam(
  host: TsProjectHost,
  decl: Node | undefined,
  argCount: number,
  hasSpread = false,
): boolean {
  if (!decl || !("parameters" in decl)) return false;
  const params = (decl as ts.SignatureDeclaration).parameters;
  if (!params || params.length === 0) return false;
  const limit = hasSpread ? params.length : Math.min(argCount, params.length);
  for (let i = 0; i < limit; i++) {
    if (isMutTypeNode(host, params[i]?.type)) return true;
  }
  const last = params[params.length - 1];
  if ((hasSpread || argCount > params.length) && last?.dotDotDotToken && isMutTypeNode(host, last.type)) {
    return true;
  }
  return false;
}

function extractStringLiteralKeys(host: TsProjectHost, expr: Node): readonly string[] | undefined {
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

function extractMemberKeys(
  host: TsProjectHost,
  node: Node,
): { readonly base: Node; readonly keys: readonly string[]; readonly isElement: boolean } | undefined {
  const inner = unwrapParens(node);
  if (inner.kind === SyntaxKind.PropertyAccessExpression) {
    const pa = inner as ts.PropertyAccessExpression;
    return { base: pa.expression, keys: [pa.name.text], isElement: false };
  }
  if (inner.kind === SyntaxKind.ElementAccessExpression) {
    const ea = inner as ts.ElementAccessExpression;
    const keys = extractStringLiteralKeys(host, ea.argumentExpression);
    if (!keys) return undefined;
    return { base: ea.expression, keys, isElement: true };
  }
  return undefined;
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
    contractMutChecks,
    contractCallChecks,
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

  // E6001 / E6003: Destructuring `@triad/core` or re-export barrel namespaces (`const { requires } = core`).
  for (const item of coreMemberDestructChecks) {
    const containerType = typeOf(item.containerNode);
    if (!containerType) continue;
    const kind = ta.getTriadCoreMemberKind(containerType, item.staticMember);
    if (kind) {
      emitCoreMemberValueRef(
        kind,
        item.targetNode,
        "cannot be destructured from '@triad/core' as a first-class value",
      );
    }
  }

  // E6002: Mutating method calls inside contracts (Array/Map/Set/TypedArray/Object/Reflect/Slice/Vec).
  const emittedMutCalls = new Set<Node>();
  for (const item of contractMutChecks) {
    if (emittedMutCalls.has(item.targetNode)) continue;
    const recvType = typeOf(item.recvExpr);
    if (recvType && ta.isMutatingContractCall(recvType, item.methodName)) {
      emittedMutCalls.add(item.targetNode);
      emitNode(
        "E6002",
        item.targetNode,
        `Contract expression cannot call mutating method '${item.methodName}'`,
        { kind: "mutating-call", method: item.methodName },
      );
    }
  }

  // E6002: Const/union bracket mutating method calls, bracketed `.call`/`.apply`, and functions taking `Mut<T>`.
  for (const call of contractCallChecks) {
    const calleeMem = extractMemberKeys(host, call.expression);
    const usesCallOrApply = calleeMem?.keys.some((k) => k === "call" || k === "apply") ?? false;

    if (!emittedMutCalls.has(call) && calleeMem) {
      if (calleeMem.isElement) {
        const recvTy = typeOf(calleeMem.base) ?? host.getTypeAtLocation(unwrapParens(calleeMem.base));
        const mutMethod = recvTy ? calleeMem.keys.find((k) => ta.isMutatingContractCall(recvTy, k)) : undefined;
        if (mutMethod !== undefined) {
          emittedMutCalls.add(call);
          emitNode(
            "E6002",
            call,
            `Contract expression cannot call mutating method '${mutMethod}'`,
            { kind: "mutating-call", method: mutMethod },
          );
        }
      }
      if (!emittedMutCalls.has(call) && usesCallOrApply) {
        const fnMem = extractMemberKeys(host, calleeMem.base);
        if (fnMem) {
          const recvTy = typeOf(fnMem.base) ?? host.getTypeAtLocation(unwrapParens(fnMem.base));
          const mutMethod = recvTy ? fnMem.keys.find((k) => ta.isMutatingContractCall(recvTy, k)) : undefined;
          if (mutMethod !== undefined) {
            emittedMutCalls.add(call);
            emitNode(
              "E6002",
              call,
              `Contract expression cannot call mutating method '${mutMethod}'`,
              { kind: "mutating-call", method: mutMethod },
            );
          }
        }
      }
    }

    const hasSpread = call.arguments.some((a) => a.kind === SyntaxKind.SpreadElement);
    const sig = host.checker.getResolvedSignature(call);
    let takesMut = declHasMutParam(host, sig?.declaration?.resolve(), call.arguments.length, hasSpread);
    if (!takesMut && calleeMem && usesCallOrApply) {
      const fnTy = host.getTypeAtLocation(unwrapParens(calleeMem.base));
      if (fnTy) {
        const usesApply = calleeMem.keys.includes("apply");
        const effArgs = usesApply ? 1024 : Math.max(0, call.arguments.length - 1);
        for (const fs of host.checker.getSignaturesOfType(fnTy, SignatureKind.Call)) {
          if (declHasMutParam(host, fs.declaration?.resolve(), effArgs, usesApply || hasSpread)) {
            takesMut = true;
            break;
          }
        }
      }
    }
    if (takesMut) {
      emitNode("E6002", call, "Contract expression cannot call function with 'Mut<T>' parameter", {
        kind: "mut-borrow",
      });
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
