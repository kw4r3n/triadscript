// Stage 2A-2: Managed-layer Spawn.isolate / Port / Ring Send checking (E2010, E2011) and rtAudioKernel validation (E2013).
// One-directional dependency from managed-ownership.ts (zero circular dependencies).
import {
  borrowModeFromTypeNode,
  getSourceFileOf,
  unwrapParens,
  unwrapTransparentExpr,
} from "./ast-utils.ts";
import { getFunctionDeclLayer, type StrictCheckContext } from "./strict-context.ts";
import { parseFnSig } from "./strict-resolve.ts";
import {
  formatStrictType,
  isBorrowableStrictType,
  isCopyStrictType,
  isValidRtAudioStateStrictType,
} from "./strict-types.ts";
import {
  SyntaxKind,
  getOwnerSymbol,
  safeRealpath,
  type Node,
  type TsSymbol,
  type Type,
  type ts,
} from "./ts-host.ts";

export function checkPortChannelType(
  ctx: StrictCheckContext,
  ty: Type | undefined,
  reportNode: Node,
  label: string,
): void {
  if (!ty) return;
  if (ctx.ta.typeIncludesUndefined(ty)) {
    ctx.emitStrict(
      "E2010",
      reportNode,
      `${label} '${ctx.host.typeToString(ty)}' cannot include 'undefined'`,
      { kind: "port-undefined" },
    );
  } else if (!ctx.ta.isSendType(ty)) {
    ctx.emitStrict(
      "E2010",
      reportNode,
      `${label} '${ctx.host.typeToString(ty)}' is not Send`,
      { kind: "non-send" },
    );
  }
}

/** Validates `@kw4r3n/triad-core` `Port<S, R>` and `RingTx`/`RingRx`/`RingPair<T>` type references in managed code. Returns true if handled. */
export function checkManagedSendTypeRef(
  ctx: StrictCheckContext,
  tr: ts.TypeReferenceNode,
  sym: TsSymbol,
): boolean {
  if (sym.name === "Port") {
    const sNode = tr.typeArguments?.[0];
    const rNode = tr.typeArguments?.[1];
    if (sNode) {
      checkPortChannelType(
        ctx,
        ctx.host.getTypeFromTypeNode(sNode),
        sNode,
        "'Port<S, R>' send type",
      );
    }
    if (rNode) {
      checkPortChannelType(
        ctx,
        ctx.host.getTypeFromTypeNode(rNode),
        rNode,
        "'Port<S, R>' receive type",
      );
    }
    return true;
  }
  if (sym.name === "RingTx" || sym.name === "RingRx" || sym.name === "RingPair") {
    const elemNode = tr.typeArguments?.[0];
    if (elemNode) {
      const elemTy = ctx.host.getTypeFromTypeNode(elemNode);
      if (elemTy && !ctx.ta.isSendType(elemTy)) {
        ctx.emitStrict(
          "E2010",
          elemNode,
          `'${sym.name}<${ctx.host.typeToString(elemTy)}>' element type is not Send`,
          { kind: "non-send" },
        );
      }
    }
    return true;
  }
  return false;
}

export function resolveSpawnIsolateKind(
  ctx: StrictCheckContext,
  calleeMem: { readonly base: Node; readonly keys: readonly string[] } | undefined,
  resolvedCallDecl: Node | undefined,
): "isolate" | "isolateWithAlloc" | undefined {
  if (resolvedCallDecl?.kind === SyntaxKind.MethodSignature) {
    const ms = resolvedCallDecl as ts.MethodSignatureDeclaration;
    const mName =
      ms.name.kind === SyntaxKind.Identifier ? (ms.name as ts.Identifier).text : undefined;
    if (mName === "isolate" || mName === "isolateWithAlloc") {
      const parent = ms.parent;
      if (
        parent?.kind === SyntaxKind.InterfaceDeclaration &&
        (parent as ts.InterfaceDeclaration).name.text === "Spawn"
      ) {
        const declSf = getSourceFileOf(parent);
        if (declSf && ctx.host.isTriadCorePath(declSf.fileName)) {
          return mName;
        }
      }
    }
  }
  if (
    calleeMem &&
    (calleeMem.keys.includes("isolate") || calleeMem.keys.includes("isolateWithAlloc"))
  ) {
    const recv = unwrapTransparentExpr(calleeMem.base);
    const recvTy = ctx.host.getTypeAtLocation(recv);
    const spawnMarker = recvTy ? ctx.host.getPropertyOfType(recvTy, "__triadSpawn") : undefined;
    if (spawnMarker && spawnMarker.declarations.some((d) => ctx.host.isTriadCorePath(d.path))) {
      return calleeMem.keys.includes("isolateWithAlloc") ? "isolateWithAlloc" : "isolate";
    }
  }
  return undefined;
}

function resolveTopLevelFnDecl(
  ctx: StrictCheckContext,
  expr: Node,
): ts.FunctionDeclaration | undefined {
  const inner = unwrapParens(expr);
  let sym: TsSymbol | undefined;
  if (inner.kind === SyntaxKind.Identifier) {
    sym = ctx.resolveSymbol(inner);
  } else if (inner.kind === SyntaxKind.PropertyAccessExpression) {
    const pa = inner as ts.PropertyAccessExpression;
    const baseTy = ctx.host.getTypeAtLocation(unwrapParens(pa.expression));
    if (baseTy && ctx.ta.isModuleNamespaceType(baseTy)) {
      sym = ctx.resolveSymbol(pa);
    }
  }
  return sym?.declarations
    .map((d) => d.resolve())
    .find(
      (d): d is ts.FunctionDeclaration =>
        d?.kind === SyntaxKind.FunctionDeclaration &&
        (d as ts.FunctionDeclaration).body !== undefined &&
        d.parent?.kind === SyntaxKind.SourceFile,
    );
}

export function checkSpawnIsolateCall(
  ctx: StrictCheckContext,
  call: ts.CallExpression,
  args: readonly Node[],
  withAlloc = false,
): void {
  const label = withAlloc ? "Spawn.isolateWithAlloc" : "Spawn.isolate";
  const entryArgIdx = withAlloc ? 1 : 0;
  const extraArgStart = withAlloc ? 2 : 1;
  const extraParamStart = withAlloc ? 2 : 1;
  if (withAlloc && args[0]?.kind === SyntaxKind.SpreadElement) {
    ctx.emitStrict(
      "E2011",
      args[0],
      `'${label}' cannot spread arguments before the entry function`,
      { kind: "non-static-entry" },
    );
    return;
  }
  const entryArg = args[entryArgIdx];
  if (!entryArg) return;
  if (entryArg.kind === SyntaxKind.SpreadElement) {
    ctx.emitStrict(
      "E2011",
      entryArg,
      `'${label}' entry must be a direct reference to a named top-level managed function declaration`,
      { kind: "non-static-entry" },
    );
    return;
  }
  const fnDecl = resolveTopLevelFnDecl(ctx, entryArg);
  if (!fnDecl) {
    ctx.emitStrict(
      "E2011",
      entryArg,
      `'${label}' entry must be a direct reference to a top-level managed function declaration`,
      { kind: "non-static-entry" },
    );
  } else if (!fnDecl.name) {
    ctx.emitStrict(
      "E2011",
      entryArg,
      `'${label}' entry must be a named top-level managed function declaration (anonymous 'export default function' is not supported)`,
      { kind: "anonymous-entry" },
    );
  } else {
    const layer = getFunctionDeclLayer(fnDecl);
    if (layer !== "managed") {
      ctx.emitStrict(
        "E2011",
        entryArg,
        `'${label}' entry '${fnDecl.name.text}' must be a managed function (got '${layer}')`,
        { kind: "non-managed-entry", layer },
      );
    } else if ((fnDecl.typeParameters?.length ?? 0) > 0) {
      ctx.emitStrict(
        "E2011",
        entryArg,
        `'${label}' entry '${fnDecl.name.text}' cannot be generic`,
        { kind: "generic-entry" },
      );
    } else {
      ctx.isolateEntries.add(fnDecl);
    }

    // Check entry function's extra parameters for Ref/Mut borrows or non-Send types.
    for (let i = extraParamStart; i < fnDecl.parameters.length; i++) {
      const param = fnDecl.parameters[i]!;
      const bMode = borrowModeFromTypeNode(ctx.host, param.type);
      if (bMode !== undefined) {
        ctx.emitStrict(
          "E2010",
          args[i] ?? entryArg,
          `'${label}' entry parameter cannot be a '${bMode === "ref" ? "Ref" : "Mut"}' borrow (not Send)`,
          { kind: "non-send-borrow" },
        );
      }
    }
  }

  // Check Port<S, R> return type (covers both S and R inferred from entry).
  const retTy = ctx.host.getTypeAtLocation(call);
  if (retTy && retTy.isTypeReference()) {
    const owner = getOwnerSymbol(retTy);
    if (owner?.name === "Port" && ctx.isTopLevelCoreExport(owner)) {
      const targs = ctx.host.getTypeArguments(retTy);
      checkPortChannelType(ctx, targs[0], entryArg, `'${label}' Port send type`);
      checkPortChannelType(ctx, targs[1], entryArg, `'${label}' Port receive type`);
    }
  }

  // Check every extra argument (including spread arguments) passed to Spawn.isolate(entry, ...args) is Send.
  for (let i = extraArgStart; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.kind === SyntaxKind.SpreadElement) {
      const spExpr = unwrapParens((arg as ts.SpreadElement).expression);
      const spTy = ctx.host.getTypeAtLocation(spExpr);
      if (!spTy) continue;
      const elems = ctx.ta.getIterableElementTypes(spTy, 0, true);
      const badElem =
        elems.length > 0
          ? elems.find((el) => !ctx.ta.isSendType(el))
          : !ctx.ta.isSendType(spTy)
            ? spTy
            : undefined;
      if (badElem) {
        ctx.emitStrict(
          "E2010",
          arg,
          `'${label}' spread argument element of type '${ctx.host.typeToString(badElem)}' is not Send`,
          { kind: "non-send" },
        );
      }
      continue;
    }
    const argTy = ctx.host.getTypeAtLocation(unwrapParens(arg));
    if (argTy && !ctx.ta.isSendType(argTy)) {
      ctx.emitStrict(
        "E2010",
        arg,
        `'${label}' argument of type '${ctx.host.typeToString(argTy)}' is not Send`,
        { kind: "non-send" },
      );
    }
  }
}

export function checkRtAudioKernelCall(
  ctx: StrictCheckContext,
  call: ts.CallExpression,
  args: readonly Node[],
): void {
  const renderArg = args[0];
  if (!renderArg || args.length !== 1 || renderArg.kind === SyntaxKind.SpreadElement) {
    ctx.emitStrict(
      "E2013",
      call,
      "'rtAudioKernel' expects exactly 1 argument: a top-level safe 'use rt' render function",
      { kind: "invalid-arity" },
    );
    return;
  }
  const fnDecl = resolveTopLevelFnDecl(ctx, renderArg);
  if (!fnDecl) {
    ctx.emitStrict(
      "E2013",
      renderArg,
      "'rtAudioKernel' argument must be a direct reference to a top-level 'use rt' function declaration",
      { kind: "non-static-render" },
    );
    return;
  }
  const layer = getFunctionDeclLayer(fnDecl);
  if (layer !== "rt") {
    ctx.emitStrict(
      "E2013",
      renderArg,
      `'rtAudioKernel' render function '${fnDecl.name?.text ?? "<fn>"}' must be a 'use rt' function (got '${layer}')`,
      { kind: "non-rt", layer },
    );
    return;
  }
  if ((fnDecl.typeParameters?.length ?? 0) > 0) {
    ctx.emitStrict(
      "E2013",
      renderArg,
      `'rtAudioKernel' render function '${fnDecl.name?.text ?? "<fn>"}' cannot be generic`,
      { kind: "generic-render" },
    );
    return;
  }
  const sig = parseFnSig(ctx, fnDecl, call);
  if (sig.unsafe) {
    ctx.emitStrict(
      "E2013",
      renderArg,
      `'rtAudioKernel' render function '${sig.name}' cannot be '"use unsafe"'`,
      { kind: "unsafe-render" },
    );
    return;
  }
  if (sig.params.length !== 3) {
    ctx.emitStrict(
      "E2013",
      renderArg,
      `'rtAudioKernel' render function '${sig.name}' must have signature '(state: Mut<S> | S, out: Mut<Slice<f32>>, frames: usize) => void' (got ${sig.params.length} parameters)`,
      { kind: "bad-signature" },
    );
    return;
  }
  const p0 = sig.params[0]!.type;
  const p1 = sig.params[1]!.type;
  const p2 = sig.params[2]!.type;
  const stateByMut = p0.k === "mut";
  const stateTy = stateByMut ? p0.inner : p0;
  let valid = true;
  if (p0.k === "ref") {
    ctx.emitStrict(
      "E2013",
      renderArg,
      `'rtAudioKernel' state parameter cannot be 'Ref<S>'; use 'Mut<S>' or Copy value 'S'`,
      { kind: "bad-state-param" },
    );
    valid = false;
  } else if (stateByMut && !isBorrowableStrictType(stateTy)) {
    ctx.emitStrict(
      "E2013",
      renderArg,
      `'rtAudioKernel' state type '${formatStrictType(stateTy)}' cannot be passed as 'Mut<S>'`,
      { kind: "bad-state-type" },
    );
    valid = false;
  } else if (!stateByMut && !isCopyStrictType(stateTy)) {
    ctx.emitStrict(
      "E2013",
      renderArg,
      `'rtAudioKernel' by-value state type '${formatStrictType(stateTy)}' must be Copy (use 'Mut<S>' for owned state)`,
      { kind: "bad-state-type" },
    );
    valid = false;
  } else if (!isValidRtAudioStateStrictType(stateTy)) {
    ctx.emitStrict(
      "E2013",
      renderArg,
      `'rtAudioKernel' state type '${formatStrictType(stateTy)}' must be Native & Send (excluding Ptr, CType, CStruct, CHandle, ArenaBuf, Result<Owned, E>)`,
      { kind: "non-send-state" },
    );
    valid = false;
  }
  if (
    p1.k !== "mut" ||
    p1.inner.k !== "slice" ||
    p1.inner.elem.k !== "num" ||
    p1.inner.elem.name !== "f32"
  ) {
    ctx.emitStrict(
      "E2013",
      renderArg,
      `'rtAudioKernel' second parameter must be 'Mut<Slice<f32>>' (got '${formatStrictType(p1)}')`,
      { kind: "bad-out-param" },
    );
    valid = false;
  }
  if (p2.k !== "num" || p2.name !== "usize") {
    ctx.emitStrict(
      "E2013",
      renderArg,
      `'rtAudioKernel' third parameter must be 'usize' (got '${formatStrictType(p2)}')`,
      { kind: "bad-frames-param" },
    );
    valid = false;
  }
  if (sig.ret.k !== "void") {
    ctx.emitStrict(
      "E2013",
      renderArg,
      `'rtAudioKernel' render function must return 'void' (got '${formatStrictType(sig.ret)}')`,
      { kind: "bad-return" },
    );
    valid = false;
  }
  if (!valid) return;

  const declSf = getSourceFileOf(fnDecl);
  const declFile = declSf ? safeRealpath(declSf.fileName) : safeRealpath(ctx.sf.fileName);
  const monoKey = `${fnDecl.name?.text ?? "anon"}@${declFile}:${fnDecl.pos}`;
  ctx.rtAudioKernels.set(call, {
    call,
    fnDecl,
    fnName: sig.name,
    monoKey,
    stateTy,
    stateByMut,
  });
}
