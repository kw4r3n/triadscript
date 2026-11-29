// Stage 1B contract (requires/ensures/invariant), test(...), and Stage 4A t.forAll(...) checks (E6001-E6004/E2006).
import type { GenDesc } from "@triad/core/internal";
import {
  CORE_PRIMITIVE_NAMES,
  borrowModeFromTypeNode,
  collectValueImports,
  extractStringLiteralKeys,
  hasContainedSpan,
  isAsyncFn,
  nonThisParams,
  unwrapParens,
  type EmitFn,
  type EmitNodeFn,
} from "./ast-utils.ts";
import { resolveGenDescFromTypeNode } from "./gendesc.ts";
import { canonicalStrictTypeKey, type StrictType } from "./strict-types.ts";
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
  readonly staticMember?: string;
  readonly keyExpr?: Node;
  readonly targetNode: Node;
}

export interface ForAllCallCandidate {
  readonly call: ts.CallExpression;
  readonly recvExpr: Node;
  readonly inContract: boolean;
  readonly inTopLevelTest: boolean;
}

export interface ForAllValueRefCandidate {
  readonly node: Node;
  readonly recvExpr: Node;
  readonly keyExpr?: Node;
}

export interface ForAllCallInfo {
  readonly call: ts.CallExpression;
  readonly fnExpr: ts.ArrowFunction | ts.FunctionExpression;
  readonly descs: readonly GenDesc[];
  readonly nativeTypes: readonly StrictType[];
  readonly leadingRequires: readonly ts.CallExpression[];
  readonly inTopLevelTest: boolean;
}

function extractDirectCoreStmtCall(
  stmt: ts.Statement,
  resolveCorePrimitiveNode: (node: Node) => TriadCorePrimitive | undefined,
): { call: ts.CallExpression; kind: TriadCorePrimitive } | undefined {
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
}

/** Extracts consecutive leading `requires(cond)` calls from an inline `t.forAll` predicate block. */
export function extractLeadingRequiresCalls(
  fnExpr: ts.ArrowFunction | ts.FunctionExpression,
  resolveCorePrimitiveNode: (node: Node) => TriadCorePrimitive | undefined,
): ts.CallExpression[] {
  if (fnExpr.body.kind !== SyntaxKind.Block) return [];
  const stmts = (fnExpr.body as ts.Block).statements;
  let i = 0;
  while (
    i < stmts.length &&
    stmts[i]!.kind === SyntaxKind.ExpressionStatement &&
    (stmts[i] as ts.ExpressionStatement).expression.kind === SyntaxKind.StringLiteral
  ) {
    i++;
  }
  const out: ts.CallExpression[] = [];
  for (; i < stmts.length; i++) {
    const hit = extractDirectCoreStmtCall(stmts[i]!, resolveCorePrimitiveNode);
    if (hit?.kind !== "requires") break;
    if (
      hit.call.arguments.length === 1 &&
      !hit.call.arguments.some((a) => a.kind === SyntaxKind.SpreadElement)
    ) {
      out.push(hit.call);
    }
  }
  return out;
}

/** Pre-scans value imports in `sf` and returns a cached resolver for `@triad/core` primitive nodes. */
export function createCorePrimitiveResolver(
  sf: SourceFile,
  ta: TypeAnalyzer,
): (node: Node) => TriadCorePrimitive | undefined {
  const { bindingNames: importedBindingNames, namespaceNames: importedNamespaceNames } =
    collectValueImports(sf);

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

  const checkFixedArity = (
    call: ts.CallExpression,
    expectedArity: number,
    code: "E6001" | "E6003",
    message: string,
    data: Record<string, unknown>,
  ): boolean => {
    handledCoreCallees.add(call.expression);
    const hasSpread = call.arguments.some((a) => a.kind === SyntaxKind.SpreadElement);
    if (call.arguments.length === expectedArity && !hasSpread) return true;
    reportedCoreCalls.add(call);
    emitNode(code, call, message, data);
    return false;
  };

  // Top-level test(...) declarations (E6003).
  for (const stmt of sf.statements) {
    const hit = extractDirectCoreStmtCall(stmt, resolveCorePrimitiveNode);
    if (hit?.kind !== "test") continue;
    if (
      checkFixedArity(hit.call, 2, "E6003", "'test(...)' requires exactly 2 arguments (name, fn)", {
        kind: "arity",
      })
    ) {
      allowedTestCalls.add(hit.call);
    }
  }

  const markFunctionPrologueContracts = (fn: ts.FunctionLikeDeclaration): void => {
    if (!fn.body || fn.body.kind !== SyntaxKind.Block) return;
    const isGenerator = "asteriskToken" in fn && fn.asteriskToken !== undefined;
    const allowsEnsures =
      !isGenerator && fn.kind !== SyntaxKind.Constructor && fn.kind !== SyntaxKind.SetAccessor;
    const fnIsAsync = isAsyncFn(fn);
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
      const hit = extractDirectCoreStmtCall(stmts[i]!, resolveCorePrimitiveNode);
      if (!hit) break;
      if (hit.kind === "requires" && !seenEnsures) {
        if (
          checkFixedArity(
            hit.call,
            1,
            "E6001",
            "'requires' takes exactly 1 boolean condition argument",
            { contract: "requires", kind: "arity" },
          )
        ) {
          allowedContractCalls.add(hit.call);
        }
      } else if (hit.kind === "ensures" && allowsEnsures) {
        seenEnsures = true;
        if (
          checkFixedArity(hit.call, 1, "E6001", "'ensures' takes exactly 1 predicate argument", {
            contract: "ensures",
            kind: "arity",
          })
        ) {
          allowedContractCalls.add(hit.call);
          const explicitTypeArg = hit.call.typeArguments?.[0];
          ensuresTypeChecks.push({
            fn,
            predExpr: hit.call.arguments[0]!,
            isAsync: fnIsAsync,
            ...(explicitTypeArg ? { explicitTypeArg } : {}),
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
      const hit = extractDirectCoreStmtCall(stmt, resolveCorePrimitiveNode);
      if (hit?.kind !== "invariant") break;
      if (
        checkFixedArity(
          hit.call,
          1,
          "E6001",
          "'invariant' takes exactly 1 boolean condition argument",
          { contract: "invariant", kind: "arity" },
        )
      ) {
        allowedContractCalls.add(hit.call);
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
  readonly resolveCorePrimitiveNode: (node: Node) => TriadCorePrimitive | undefined;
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
  readonly forAllCallChecks: readonly ForAllCallCandidate[];
  readonly forAllValueRefChecks: readonly ForAllValueRefCandidate[];
}

function declHasMutParam(
  host: TsProjectHost,
  decl: Node | undefined,
  argCount: number,
  hasSpread = false,
): boolean {
  if (!decl || !("parameters" in decl)) return false;
  const params = nonThisParams((decl as ts.SignatureDeclaration).parameters);
  if (params.length === 0) return false;
  const limit = hasSpread ? params.length : Math.min(argCount, params.length);
  for (let i = 0; i < limit; i++) {
    if (borrowModeFromTypeNode(host, params[i]?.type) === "mut") return true;
  }
  return false;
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

export function runContractChecks(
  params: RunContractChecksParams,
): Map<ts.CallExpression, ForAllCallInfo> {
  const {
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
    if (item.keyExpr && ta.getCoreNamespacePrimitive(containerType)) continue;
    const keys =
      item.staticMember !== undefined
        ? [item.staticMember]
        : item.keyExpr
          ? extractStringLiteralKeys(host, item.keyExpr)
          : undefined;
    if (!keys) continue;
    for (const k of keys) {
      const kind = ta.getTriadCoreMemberKind(containerType, k);
      if (kind) {
        emitCoreMemberValueRef(
          kind,
          item.targetNode,
          "cannot be destructured from '@triad/core' as a first-class value",
        );
        break;
      }
    }
  }

  // E6002: Mutating method calls inside contracts (Array/Map/Set/TypedArray/Object/Reflect/Slice/Vec).
  const emittedMutCalls = new Set<Node>();
  const tryEmitMutatingCall = (targetNode: Node, recvExpr: Node, keys: readonly string[]): void => {
    if (emittedMutCalls.has(targetNode)) return;
    const recvTy = typeOf(recvExpr) ?? host.getTypeAtLocation(unwrapParens(recvExpr));
    const mutMethod = recvTy ? keys.find((k) => ta.isMutatingContractCall(recvTy, k)) : undefined;
    if (mutMethod !== undefined) {
      emittedMutCalls.add(targetNode);
      emitNode(
        "E6002",
        targetNode,
        `Contract expression cannot call mutating method '${mutMethod}'`,
        { kind: "mutating-call", method: mutMethod },
      );
    }
  };

  for (const item of contractMutChecks) {
    tryEmitMutatingCall(item.targetNode, item.recvExpr, [item.methodName]);
  }

  const unwrapBindTarget = (
    expr: Node,
  ): { readonly target: Node; readonly boundArgCount: number; readonly hasBoundSpread: boolean } => {
    let target = unwrapParens(expr);
    let boundArgCount = 0;
    let hasBoundSpread = false;
    while (target.kind === SyntaxKind.CallExpression) {
      const innerCall = target as ts.CallExpression;
      const bindMem = extractMemberKeys(host, innerCall.expression);
      if (!bindMem || !bindMem.keys.includes("bind")) break;
      boundArgCount += Math.max(0, innerCall.arguments.length - 1);
      if (innerCall.arguments.some((a) => a.kind === SyntaxKind.SpreadElement)) {
        hasBoundSpread = true;
      }
      target = unwrapParens(bindMem.base);
    }
    return { target, boundArgCount, hasBoundSpread };
  };

  const checkFnTypeMut = (
    fnExpr: Node,
    effArgs: number,
    spread: boolean,
    sigKind: SignatureKind = SignatureKind.Call,
  ): boolean => {
    const fnTy = host.getTypeAtLocation(unwrapParens(fnExpr));
    if (!fnTy) return false;
    for (const fs of host.checker.getSignaturesOfType(fnTy, sigKind)) {
      if (declHasMutParam(host, fs.declaration?.resolve(), effArgs, spread)) {
        return true;
      }
    }
    return false;
  };

  // E6002: Const/union bracket mutating method calls, bracketed `.call`/`.apply`, `.bind()()`, `Reflect.apply`, and functions taking `Mut<T>`.
  for (const call of contractCallChecks) {
    const { target: boundTarget, boundArgCount, hasBoundSpread } = unwrapBindTarget(call.expression);
    const isBoundCall = boundTarget !== unwrapParens(call.expression);
    const calleeMem = extractMemberKeys(host, boundTarget);
    const usesCallOrApply = calleeMem?.keys.some((k) => k === "call" || k === "apply") ?? false;
    const isReflectApply = ta.isReflectApplyOrConstruct(call);
    const reflectTarget =
      isReflectApply && call.arguments[0]
        ? unwrapBindTarget(call.arguments[0]).target
        : undefined;

    if (!emittedMutCalls.has(call)) {
      if (calleeMem && (calleeMem.isElement || isBoundCall)) {
        tryEmitMutatingCall(call, calleeMem.base, calleeMem.keys);
      }
      if (!emittedMutCalls.has(call) && calleeMem && usesCallOrApply) {
        const fnMem = extractMemberKeys(host, unwrapBindTarget(calleeMem.base).target);
        if (fnMem) tryEmitMutatingCall(call, fnMem.base, fnMem.keys);
      }
      if (!emittedMutCalls.has(call) && reflectTarget) {
        const fnMem = extractMemberKeys(host, reflectTarget);
        if (fnMem) tryEmitMutatingCall(call, fnMem.base, fnMem.keys);
      }
    }

    const hasSpread = hasBoundSpread || call.arguments.some((a) => a.kind === SyntaxKind.SpreadElement);
    const sig = !isBoundCall ? host.checker.getResolvedSignature(call) : undefined;
    let takesMut = declHasMutParam(
      host,
      sig?.declaration?.resolve(),
      call.arguments.length + boundArgCount,
      hasSpread,
    );
    if (!takesMut && isBoundCall) {
      takesMut = checkFnTypeMut(boundTarget, call.arguments.length + boundArgCount, hasSpread);
    }
    if (!takesMut && calleeMem && usesCallOrApply) {
      const usesApply = calleeMem.keys.includes("apply");
      const effArgs = usesApply ? 0 : Math.max(0, call.arguments.length + boundArgCount - 1);
      takesMut = checkFnTypeMut(unwrapBindTarget(calleeMem.base).target, effArgs, usesApply || hasSpread);
    }
    if (!takesMut && reflectTarget) {
      takesMut =
        checkFnTypeMut(reflectTarget, 0, true, SignatureKind.Call) ||
        checkFnTypeMut(reflectTarget, 0, true, SignatureKind.Construct);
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

  // E6004: t.forAll(...) value references outside direct `t.forAll(fn, opts?)` call position.
  for (const ref of forAllValueRefChecks) {
    if (ref.keyExpr && !extractStringLiteralKeys(host, ref.keyExpr)?.includes("forAll")) continue;
    const recvTy = typeOf(ref.recvExpr) ?? host.getTypeAtLocation(unwrapParens(ref.recvExpr));
    if (!recvTy || !ta.isTriadTestType(recvTy)) continue;
    emitNode(
      "E6004",
      ref.node,
      "'t.forAll' must be invoked directly as 't.forAll(fn, opts?)'",
      { kind: "not-inline-fn" },
    );
  }

  // E6004: Validate `t.forAll(fn, opts?)` calls and collect GenDesc + required native handle types.
  const forAllCalls = new Map<ts.CallExpression, ForAllCallInfo>();
  for (const cand of forAllCallChecks) {
    const recvTy = typeOf(cand.recvExpr) ?? host.getTypeAtLocation(unwrapParens(cand.recvExpr));
    if (!recvTy || !ta.isTriadTestType(recvTy)) continue;
    const { call } = cand;
    if (cand.inContract) {
      emitNode("E6002", call, "Contract expression cannot call 't.forAll'", { kind: "forAll-in-contract" });
      continue;
    }
    const hasSpread = call.arguments.some((a) => a.kind === SyntaxKind.SpreadElement);
    if (hasSpread || call.arguments.length < 1 || call.arguments.length > 2) {
      emitNode(
        "E6004",
        call,
        "'t.forAll' requires 1 or 2 non-spread arguments (fn, opts?)",
        { kind: "arity" },
      );
      continue;
    }
    const arg0 = call.arguments[0]!;
    const fnInner = unwrapParens(arg0);
    if (
      fnInner.kind !== SyntaxKind.ArrowFunction &&
      fnInner.kind !== SyntaxKind.FunctionExpression
    ) {
      emitNode(
        "E6004",
        arg0,
        "'t.forAll' requires a direct inline function literal '(x: T, ...) => ...'",
        { kind: "not-inline-fn" },
      );
      continue;
    }
    const fnExpr = fnInner as ts.ArrowFunction | ts.FunctionExpression;
    if (isAsyncFn(fnExpr)) {
      emitNode("E6004", fnExpr, "'t.forAll' callback cannot be 'async'", { kind: "async" });
      continue;
    }
    if (fnExpr.kind === SyntaxKind.FunctionExpression && fnExpr.asteriskToken !== undefined) {
      emitNode("E6004", fnExpr, "'t.forAll' callback cannot be a generator function", {
        kind: "generator",
      });
      continue;
    }
    if (fnExpr.typeParameters && fnExpr.typeParameters.length > 0) {
      emitNode("E6004", fnExpr, "'t.forAll' callback cannot be generic", { kind: "generic" });
      continue;
    }
    if (fnExpr.parameters.length === 0) {
      emitNode("E6004", fnExpr, "'t.forAll' callback must declare at least one parameter", {
        kind: "no-params",
      });
      continue;
    }

    const descs: GenDesc[] = [];
    const nativeTypesByKey = new Map<string, StrictType>();
    let ok = true;
    for (const p of fnExpr.parameters) {
      if (p.name.kind === SyntaxKind.Identifier && (p.name as ts.Identifier).text === "this") {
        emitNode("E6004", p, "'t.forAll' callback cannot declare a 'this' parameter", {
          kind: "unsupported-param",
        });
        ok = false;
        continue;
      }
      if (p.dotDotDotToken) {
        emitNode("E6004", p, "'t.forAll' callback does not support rest ('...') parameters", {
          kind: "unsupported-param",
        });
        ok = false;
        continue;
      }
      if (p.questionToken || p.initializer) {
        emitNode(
          "E6004",
          p,
          "'t.forAll' callback does not support optional ('?') or default-value parameters",
          { kind: "unsupported-param" },
        );
        ok = false;
        continue;
      }
      if (!p.type) {
        emitNode("E6004", p, "'t.forAll' parameter requires an explicit type annotation", {
          kind: "unannotated-param",
        });
        ok = false;
        continue;
      }
      const res = resolveGenDescFromTypeNode(host, p.type, { allowBorrow: true });
      if (!res.ok) {
        const typeText = sf.text.slice(p.type.getStart(sf), p.type.getEnd());
        emitNode(
          "E6004",
          p.type,
          `Parameter type '${typeText}' cannot be generated by 't.forAll': ${res.reason}`,
          { kind: "not-generatable", type: typeText, reason: res.reason },
        );
        ok = false;
        continue;
      }
      descs.push(res.desc);
      for (const nt of res.nativeTypes) {
        const k = canonicalStrictTypeKey(nt);
        if (!nativeTypesByKey.has(k)) nativeTypesByKey.set(k, nt);
      }
    }
    if (!ok) continue;

    const leadingRequires = extractLeadingRequiresCalls(fnExpr, resolveCorePrimitiveNode);
    forAllCalls.set(call, {
      call,
      fnExpr,
      descs,
      nativeTypes: [...nativeTypesByKey.values()],
      leadingRequires,
      inTopLevelTest: cand.inTopLevelTest,
    });
  }

  return forAllCalls;
}
