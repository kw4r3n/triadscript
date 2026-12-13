// Managed-layer call-site ownership/borrow checking and Ref/Mut callee signature resolution for managed-ownership.ts.
import {
  borrowModeFromTypeNode,
  extractMemberKeys,
  nonThisParams,
  rangeOfOffsets,
  unwrapParentParens,
  unwrapParens,
  unwrapTransparentExpr,
} from "./ast-utils.ts";
import {
  MANAGED_CONTAINER_MUTATORS,
  SIGNATURE_DECL_KINDS,
  callHasOptionalChain,
  isManagedCollectionTsType,
  mergeParamBorrowLists,
  type ManagedCallUse,
  type ManagedOwnershipHost,
} from "./managed-ownership-types.ts";
import {
  checkRtAudioKernelCall,
  checkSpawnIsolateCall,
  resolveSpawnIsolateKind,
} from "./managed-spawn-rt.ts";
import { collectSliceOverlapGroups, pathsOverlap } from "./strict-ownership.ts";
import { isOwnedStrictType, type StrictType } from "./strict-types.ts";
import {
  ElementFlags,
  SignatureKind,
  SyntaxKind,
  getOwnerSymbol,
  type Node,
  type Signature,
  type Type,
  type ts,
} from "./ts-host.ts";
import { REF_MUTATING_METHODS } from "./type-analysis.ts";

export function walkCallOrNew(
  h: ManagedOwnershipHost,
  node: ts.CallExpression | ts.NewExpression,
  fnDepth: number,
  minCaptureDepth: number,
): void {
  const args = node.arguments ?? [];
  const callee = unwrapTransparentExpr(node.expression);

  // 1. Standalone `v.borrowSlice(...)` or `arena.view(...)` outside borrowed-arg / receiver position -> E3004
  if (node.kind === SyntaxKind.CallExpression) {
    const sc = h.sliceCallInfo(node);
    if (sc) {
      const parent = h.nonParenParent(node);
      const isReceiver =
        (parent?.kind === SyntaxKind.PropertyAccessExpression &&
          unwrapTransparentExpr((parent as ts.PropertyAccessExpression).expression) === node) ||
        (parent?.kind === SyntaxKind.ElementAccessExpression &&
          unwrapTransparentExpr((parent as ts.ElementAccessExpression).expression) === node);
      if (!isReceiver) {
        h.emit(
          "E3004",
          sc.nameNode,
          `'${sc.method}' produces a borrowed 'Slice' and can only be used as a borrowed argument or method receiver`,
          { kind: "borrow-temp-position" },
        );
      }
      h.walkNode(sc.recvExpr, fnDepth, minCaptureDepth);
      if (unwrapParens(sc.call.expression).kind === SyntaxKind.ElementAccessExpression) {
        h.walkNode(sc.nameNode, fnDepth, minCaptureDepth);
      }
      for (const a of args) h.walkNode(a, fnDepth, minCaptureDepth);
      return;
    }
  }

  // 2. Call to a strict/rt function: check E3004 / E3005 / E3006 / E3008 + T013!
  if (node.kind === SyntaxKind.CallExpression) {
    const strictTarget = h.resolveStrictCallee(node);
    if (strictTarget) {
      h.walkNode(callee, fnDepth, minCaptureDepth);
      const resolvedCall = h.ctx.managedCallTargets.get(node);
      const paramList = resolvedCall?.concreteParams ?? strictTarget.sig.params;
      walkCallArgs(h, node, args, fnDepth, minCaptureDepth, {
        getBorrowMode(i) {
          const pTy: StrictType | undefined = paramList[i]?.type;
          return pTy?.k === "ref" ? "ref" : pTy?.k === "mut" ? "mut" : undefined;
        },
        isParamOwned(i) {
          const pTy: StrictType | undefined = paramList[i]?.type;
          return pTy !== undefined && isOwnedStrictType(pTy);
        },
        hasBorrowOrOwnedFrom(startIdx) {
          for (let k = startIdx; k < paramList.length; k++) {
            const pTy = paramList[k]?.type;
            if (pTy && (pTy.k === "ref" || pTy.k === "mut" || isOwnedStrictType(pTy))) return true;
          }
          return false;
        },
        invalidPlaceMsg:
          "A borrowed argument to a strict/rt function must be a variable, field path, or 'v.borrowSlice(start, end)'",
        checkConflicts: true,
      });
      return;
    }
  }

  // 2b. `rtAudioKernel<S>(render)` validation (E2013)
  if (
    node.kind === SyntaxKind.CallExpression &&
    (callee.kind === SyntaxKind.Identifier || callee.kind === SyntaxKind.PropertyAccessExpression) &&
    h.ctx.resolveCoreName(callee) === "rtAudioKernel"
  ) {
    checkRtAudioKernelCall(h.ctx, node, args);
  }

  // 3. Container mutator call on managed Array/Map/Set (`arr.push(v)`, `map.set(k, v)`, `set.add(v)`) -> E3007
  //    AND mutating method (including `[Symbol.dispose]()`) on a `Ref<...>` borrow in managed -> E3006.
  const calleeMem = extractMemberKeys(h.ctx.host, callee, true);
  if (calleeMem) {
    const recv = unwrapTransparentExpr(calleeMem.base);
    const recvPlace = h.placeOf(recv) ?? h.borrowRootOf(recv);
    const mutMethod = calleeMem.keys.find((k) => REF_MUTATING_METHODS.has(k));
    if (recvPlace?.borrow === "ref" && mutMethod !== undefined) {
      h.emit(
        "E3006",
        calleeMem.keyNode,
        `Cannot call mutating method '.${mutMethod}' through 'Ref' borrow '${recvPlace.name}'`,
        { variable: recvPlace.name, kind: "readonly-ref" },
      );
    }
    if (calleeMem.keys.some((k) => MANAGED_CONTAINER_MUTATORS.has(k))) {
      const recvTy = h.ctx.host.getTypeAtLocation(recv);
      if (recvTy !== undefined && isManagedCollectionTsType(h.ctx, recvTy)) {
        for (const a of args) {
          if (h.exprIsOwned(a)) {
            h.emit(
              "E3007",
              a,
              "Owned native value cannot be stored in a managed container",
              { kind: "managed-container" },
            );
          }
        }
      }
    }
  } else if (callee.kind === SyntaxKind.ElementAccessExpression) {
    const ea = callee as ts.ElementAccessExpression;
    if (h.isSymbolDisposeKey(ea.argumentExpression)) {
      const recvPlace = h.placeOf(ea.expression) ?? h.borrowRootOf(ea.expression);
      if (recvPlace?.borrow === "ref") {
        h.emit(
          "E3006",
          ea.argumentExpression,
          `Cannot call mutating method '[Symbol.dispose]' through 'Ref' borrow '${recvPlace.name}'`,
          { variable: recvPlace.name, kind: "readonly-ref" },
        );
      }
    }
  }

  // Fetch resolved signature at most once per call/new expression.
  let resolvedSigFetched = false;
  let resolvedSig: Signature | undefined;
  let resolvedSigDeclHandle: Signature["declaration"];
  let isDefaultLibSig = false;
  let resolvedCallDeclFetched = false;
  let resolvedCallDecl: Node | undefined;
  const ensureResolvedSig = (): void => {
    if (resolvedSigFetched) return;
    resolvedSigFetched = true;
    resolvedSig = h.ctx.host.checker.getResolvedSignature(node);
    resolvedSigDeclHandle = resolvedSig?.declaration;
    isDefaultLibSig =
      resolvedSigDeclHandle !== undefined &&
      h.ctx.host.isFromDefaultLibrary(resolvedSigDeclHandle);
  };
  const getResolvedCallDecl = (): Node | undefined => {
    ensureResolvedSig();
    if (!resolvedCallDeclFetched) {
      resolvedCallDeclFetched = true;
      resolvedCallDecl = resolvedSigDeclHandle?.resolve();
    }
    return resolvedCallDecl;
  };

  // 3b. `Spawn.isolate` / `Spawn.isolateWithAlloc` (gated on member name `"isolate"`/`"isolateWithAlloc"` or non-fn/non-class bare `Identifier`)
  if (node.kind === SyntaxKind.CallExpression) {
    let maybeSpawn =
      calleeMem !== undefined &&
      (calleeMem.keys.includes("isolate") || calleeMem.keys.includes("isolateWithAlloc"));
    if (!maybeSpawn && callee.kind === SyntaxKind.Identifier) {
      const sym = h.ctx.resolveSymbol(callee);
      maybeSpawn =
        sym === undefined ||
        (!h.ctx.host.isPureDefaultLibrarySymbol(sym) &&
          (sym.declarations.length === 0 ||
            !sym.declarations.every(
              (d) =>
                d.kind === SyntaxKind.FunctionDeclaration ||
                d.kind === SyntaxKind.ClassDeclaration,
            )));
    }
    if (maybeSpawn) {
      ensureResolvedSig();
      const spawnKind = resolveSpawnIsolateKind(
        h.ctx,
        calleeMem,
        isDefaultLibSig ? undefined : getResolvedCallDecl(),
      );
      if (spawnKind !== undefined) {
        checkSpawnIsolateCall(h.ctx, node, args, spawnKind === "isolateWithAlloc");
      }
    }
  }

  // 4. `new Map(...)` / `new Set(...)` / `new Array(...)` / `Array.of(...)` with owned values or type args -> E3007
  if (node.kind === SyntaxKind.NewExpression) {
    const resTy = h.ctx.host.getTypeAtLocation(node);
    if (resTy && isManagedCollectionTsType(h.ctx, resTy)) {
      for (const ta of node.typeArguments ?? []) {
        if (h.isOwnedTypeNode(ta)) {
          h.emit(
            "E3007",
            ta,
            "Managed container cannot be instantiated with an owned native type",
            { kind: "managed-container" },
          );
        }
      }
      for (const a of args) {
        if (h.exprIsOwned(a)) {
          h.emit(
            "E3007",
            a,
            "Owned native value cannot be stored in a managed container",
            { kind: "managed-container" },
          );
        }
      }
    }
  } else if (
    node.kind === SyntaxKind.CallExpression &&
    args.length > 0 &&
    (calleeMem?.keys.includes("of") || callee.kind === SyntaxKind.Identifier)
  ) {
    ensureResolvedSig();
    if (isDefaultLibSig) {
      const arrayOfDecl = getResolvedCallDecl();
      const isArrayOfDecl =
        arrayOfDecl?.kind === SyntaxKind.MethodSignature &&
        (arrayOfDecl as ts.MethodSignatureDeclaration).name.kind === SyntaxKind.Identifier &&
        ((arrayOfDecl as ts.MethodSignatureDeclaration).name as ts.Identifier).text === "of" &&
        arrayOfDecl.parent?.kind === SyntaxKind.InterfaceDeclaration &&
        (arrayOfDecl.parent as ts.InterfaceDeclaration).name.text === "ArrayConstructor";
      if (isArrayOfDecl) {
        for (const a of args) {
          if (h.exprIsOwned(a)) {
            h.emit(
              "E3007",
              a,
              "Owned native value cannot be stored in a managed container",
              { kind: "managed-container" },
            );
          }
        }
      }
    }
  }

  // 5. Generic managed call passing Ref/Mut borrow by value (when callee is NOT a strict/rt function):
  //    Enforce E3004 / E3005 / E3006 / E3008 when the managed callee takes Ref/Mut parameters,
  //    plus receiver-vs-arg0 self-aliasing E3005 for `Vec.extendFromSlice` / `Slice.copyFrom` and `.call`/`.apply` forwarding.
  const isCoreVecOrSliceTsType = (t: Type | undefined): boolean => {
    if (!t) return false;
    if (t.isUnionType()) return h.ctx.host.getTypesOf(t).some((m) => isCoreVecOrSliceTsType(m));
    const ownerSym = getOwnerSymbol(t);
    return (
      ownerSym !== undefined &&
      h.ctx.isTopLevelCoreExport(ownerSym) &&
      (ownerSym.name === "Vec" || ownerSym.name === "Slice")
    );
  };
  const pushRecvMutUses = (recvExpr: Node, argIndex: number, target: ManagedCallUse[]): void => {
    const recv = unwrapTransparentExpr(recvExpr);
    const recvPlace = h.placeOf(recv);
    if (recvPlace) {
      target.push({
        symId: recvPlace.symId,
        name: recvPlace.name,
        mode: "mut",
        node: recv,
        path: recvPlace.path,
        slice: recvPlace.slice,
        argIndex,
        ...(recvPlace.sliceAnchor ? { sliceAnchor: recvPlace.sliceAnchor } : {}),
      });
    } else {
      for (const root of h.borrowRootsOf(recv)) {
        target.push({
          symId: root.symId,
          name: root.name,
          mode: "mut",
          node: recv,
          path: [],
          slice: false,
          argIndex,
        });
      }
    }
  };
  const initialUses: ManagedCallUse[] = [];
  if (
    calleeMem &&
    node.kind === SyntaxKind.CallExpression &&
    (calleeMem.keys.includes("extendFromSlice") || calleeMem.keys.includes("copyFrom"))
  ) {
    const recv = unwrapTransparentExpr(calleeMem.base);
    if (isCoreVecOrSliceTsType(h.ctx.host.getTypeAtLocation(recv))) {
      pushRecvMutUses(recv, -1, initialUses);
    }
  }
  let managedCalleeParamBorrows: readonly ("ref" | "mut" | undefined)[] = [];
  if (
    args.length > 0 ||
    (calleeMem !== undefined &&
      (calleeMem.keys.includes("call") || calleeMem.keys.includes("apply") || calleeMem.keys.includes("bind")))
  ) {
    ensureResolvedSig();
    managedCalleeParamBorrows = isDefaultLibSig
      ? []
      : (directSignatureBorrows(h, getResolvedCallDecl()) ??
          getManagedCalleeParamBorrows(h, callee));
  }
  // shortcut: .call()/.apply()/.bind() on functions with Ref/Mut borrow params or Vec/Slice/Ref mutators are directly rejected (E3008/E3006) rather than simulating argument forwarding.
  if (
    calleeMem &&
    node.kind === SyntaxKind.CallExpression &&
    !managedCalleeParamBorrows.some(Boolean) &&
    (calleeMem.keys.includes("call") || calleeMem.keys.includes("apply") || calleeMem.keys.includes("bind"))
  ) {
    const fnTarget = unwrapTransparentExpr(calleeMem.base);
    const targetBorrows = getManagedCalleeParamBorrows(h, fnTarget);
    const targetMem = extractMemberKeys(h.ctx.host, fnTarget, true);
    const targetMutMethod = targetMem?.keys.find((k) => REF_MUTATING_METHODS.has(k));
    const targetBasePlace = targetMem
      ? (h.placeOf(targetMem.base) ?? h.borrowRootOf(targetMem.base))
      : undefined;
    if (targetMutMethod !== undefined && targetBasePlace?.borrow === "ref") {
      h.emit(
        "E3006",
        calleeMem.keyNode,
        `Cannot call mutating method '.${targetMutMethod}' through 'Ref' borrow '${targetBasePlace.name}'`,
        { variable: targetBasePlace.name, kind: "readonly-ref" },
      );
    }
    const isVecSliceSelfMethod =
      targetMem !== undefined &&
      (targetMem.keys.includes("extendFromSlice") || targetMem.keys.includes("copyFrom")) &&
      isCoreVecOrSliceTsType(h.ctx.host.getTypeAtLocation(unwrapTransparentExpr(targetMem.base)));
    if (targetBorrows.some(Boolean) || isVecSliceSelfMethod) {
      const via = calleeMem.keys.includes("bind")
        ? ".bind()"
        : calleeMem.keys.includes("apply")
          ? ".apply()"
          : ".call()";
      h.emit(
        "E3008",
        node,
        `Cannot invoke or bind a function with 'Ref'/'Mut' borrow parameters via '${via}'; call it directly`,
        { kind: "invalid-borrow-place" },
      );
    }
  }
  h.walkNode(callee, fnDepth, minCaptureDepth);
  walkCallArgs(h, node, args, fnDepth, minCaptureDepth, {
    getBorrowMode: (i) => managedCalleeParamBorrows[i],
    hasBorrowOrOwnedFrom: (startIdx) => managedCalleeParamBorrows.slice(startIdx).some(Boolean),
    invalidPlaceMsg:
      "A borrowed argument must be a variable, field path, or 'v.borrowSlice(start, end)'",
    checkConflicts: managedCalleeParamBorrows.some(Boolean) || initialUses.length > 0,
    ...(initialUses.length > 0 ? { initialUses } : {}),
  });
}

function walkCallArgs(
  h: ManagedOwnershipHost,
  node: ts.CallExpression | ts.NewExpression,
  args: readonly Node[],
  fnDepth: number,
  minCaptureDepth: number,
  opts: {
    readonly getBorrowMode: (i: number) => "ref" | "mut" | undefined;
    readonly isParamOwned?: (i: number) => boolean;
    readonly hasBorrowOrOwnedFrom?: (startIdx: number) => boolean;
    readonly invalidPlaceMsg: string;
    readonly checkConflicts: boolean;
    readonly initialUses?: readonly ManagedCallUse[];
  },
): void {
  const uses: ManagedCallUse[] = opts.initialUses ? [...opts.initialUses] : [];
  let paramIdx = 0;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.kind === SyntaxKind.SpreadElement) {
      const spreadExpr = (arg as ts.SpreadElement).expression;
      h.checkNoBorrowEscapeValue(spreadExpr);
      h.walkNode(arg, fnDepth, minCaptureDepth);
      const spreadTy = h.ctx.host.getTypeAtLocation(spreadExpr);
      const nnSpread = spreadTy ? h.ctx.host.getNonNullableType(spreadTy) : undefined;
      const tupleTarget = nnSpread ? h.ctx.host.getTupleTarget(nnSpread) : undefined;
      const flags = tupleTarget?.elementFlags ?? [];
      const isFixedTuple =
        tupleTarget !== undefined &&
        nnSpread !== undefined &&
        nnSpread.isTypeReference() &&
        flags.every((f) => (f & (ElementFlags.Rest | ElementFlags.Variadic | ElementFlags.Optional)) === 0);
      if (isFixedTuple) {
        const arity = flags.length;
        for (let k = 0; k < arity; k++) {
          if (opts.getBorrowMode(paramIdx + k) || opts.isParamOwned?.(paramIdx + k)) {
            h.emit("E3008", arg, opts.invalidPlaceMsg, { kind: "invalid-borrow-place" });
            break;
          }
        }
        paramIdx += arity;
      } else {
        if (opts.hasBorrowOrOwnedFrom?.(paramIdx) || opts.getBorrowMode(paramIdx) || opts.isParamOwned?.(paramIdx)) {
          h.emit("E3008", arg, opts.invalidPlaceMsg, { kind: "invalid-borrow-place" });
        }
        paramIdx += 1;
      }
      continue;
    }

    const curParamIdx = paramIdx;
    paramIdx += 1;
    const bMode = opts.getBorrowMode(curParamIdx);
    if (bMode) {
      const inner = unwrapTransparentExpr(arg);
      const place = h.placeOf(inner);
      if (!place) {
        h.emit("E3008", inner, opts.invalidPlaceMsg, { kind: "invalid-borrow-place" });
        h.walkNode(arg, fnDepth, minCaptureDepth);
      } else {
        if (bMode === "mut" && place.borrow === "ref") {
          h.emit(
            "E3006",
            inner,
            `'${place.name}' is borrowed as 'Ref' and cannot be passed as 'Mut'`,
            { variable: place.name, kind: "readonly-ref" },
          );
        }
        if (bMode === "mut") {
          h.checkMutOwnedStructInvariance(node, curParamIdx, inner);
        }
        uses.push({
          symId: place.symId,
          name: place.name,
          mode: bMode,
          node: inner,
          path: place.path,
          slice: place.slice,
          argIndex: i,
          ...(place.sliceAnchor ? { sliceAnchor: place.sliceAnchor } : {}),
        });
        // Walk inner subexpressions without falsely flagging borrowSlice/view as escaping.
        const sc = h.sliceCallInfo(inner);
        if (sc) {
          h.walkNode(sc.recvExpr, fnDepth, minCaptureDepth);
          if (unwrapParens(sc.call.expression).kind === SyntaxKind.ElementAccessExpression) {
            h.walkNode(sc.nameNode, fnDepth, minCaptureDepth);
          }
          for (const sa of sc.call.arguments) h.walkNode(sa, fnDepth, minCaptureDepth);
        } else {
          h.walkNode(arg, fnDepth, minCaptureDepth);
        }
      }
    } else {
      h.checkNoBorrowEscapeValue(arg);
      if (opts.checkConflicts) {
        const inner = unwrapParens(arg);
        const place = h.placeOf(inner);
        if (
          place &&
          place.path.length === 0 &&
          !place.slice &&
          (h.exprIsOwned(inner) || (opts.isParamOwned?.(curParamIdx) ?? false))
        ) {
          uses.push({
            symId: place.symId,
            name: place.name,
            mode: "move",
            node: inner,
            path: [],
            slice: false,
            argIndex: i,
          });
        }
      }
      h.walkNode(arg, fnDepth, minCaptureDepth);
    }
  }

  if (!opts.checkConflicts) return;

  const reportedE3005 = new Set<Node>();
  for (let j = 0; j < uses.length; j++) {
    const u = uses[j]!;
    const conflict = uses
      .slice(0, j)
      .find(
        (w) =>
          w.symId === u.symId &&
          (w.mode !== "ref" || u.mode !== "ref") &&
          !(w.slice && u.slice) &&
          pathsOverlap(w.path, u.path),
      );
    if (conflict && !reportedE3005.has(u.node)) {
      reportedE3005.add(u.node);
      const conflictPos = rangeOfOffsets(
        h.ctx.sf,
        conflict.node.getStart(h.ctx.sf),
        conflict.node.getEnd(),
      ).start;
      h.emit(
        "E3005",
        u.node,
        `'${u.name}' is borrowed/used mutably in another argument of this call`,
        { variable: u.name, conflictAt: conflictPos },
      );
    }
  }

  if (node.kind === SyntaxKind.CallExpression) {
    const groups = collectSliceOverlapGroups(uses, (u) => u.symId);
    if (groups.length > 0) {
      if (callHasOptionalChain(node)) {
        h.emit(
          "E3005",
          node,
          "Optional chaining ('?.') cannot be combined with potentially overlapping borrowed 'Slice' arguments; narrow with 'if' before calling",
          { kind: "optional-chain-slice-overlap" },
        );
      } else {
        h.ctx.managedSliceGroups.set(node, groups);
      }
    }
  }
}

function extractMemberSigBorrows(
  h: ManagedOwnershipHost,
  members: readonly ts.TypeElement[],
): readonly ("ref" | "mut" | undefined)[] | undefined {
  let merged: readonly ("ref" | "mut" | undefined)[] | undefined;
  for (const m of members) {
    if (m.kind === SyntaxKind.CallSignature || m.kind === SyntaxKind.ConstructSignature) {
      const hit = nonThisParams((m as ts.SignatureDeclaration).parameters).map((p) =>
        borrowModeFromTypeNode(h.ctx.host, p.type),
      );
      merged = merged ? mergeParamBorrowLists(merged, hit) : hit;
    }
  }
  return merged?.some(Boolean) ? merged : undefined;
}

function directSignatureBorrows(
  h: ManagedOwnershipHost,
  decl: Node | undefined,
): readonly ("ref" | "mut" | undefined)[] | undefined {
  if (!decl || !SIGNATURE_DECL_KINDS.has(decl.kind) || decl.kind === SyntaxKind.FunctionType) {
    return undefined;
  }
  const hit = signatureBorrowsWithMethodContext(h, decl);
  if (
    hit &&
    (hit.some(Boolean) ||
      (decl.kind !== SyntaxKind.MethodSignature &&
        decl.kind !== SyntaxKind.CallSignature &&
        decl.kind !== SyntaxKind.ConstructSignature))
  ) {
    return hit;
  }
  return undefined;
}

// shortcut: managed Ref/Mut borrow inference inspects direct function/method/constructor declarations,
// direct non-generic FunctionType/TypeAlias annotations, and direct variable/property initializers;
// generic AST type evaluation (Pick/Omit/Readonly/T), member paths, and multi-hop CtxPathStep back-propagation are omitted.
function extractDirectTypeNodeBorrows(
  h: ManagedOwnershipHost,
  tn: ts.TypeNode | undefined,
  seenSyms = new Set<number>(),
): readonly ("ref" | "mut" | undefined)[] | undefined {
  if (!tn) return undefined;
  let cur: ts.TypeNode = tn;
  while (
    cur.kind === SyntaxKind.ParenthesizedType ||
    (cur.kind === SyntaxKind.TypeOperator &&
      (cur as ts.TypeOperatorNode).operator === SyntaxKind.ReadonlyKeyword)
  ) {
    cur =
      cur.kind === SyntaxKind.ParenthesizedType
        ? (cur as ts.ParenthesizedTypeNode).type
        : (cur as ts.TypeOperatorNode).type;
  }
  if (cur.kind === SyntaxKind.UnionType) {
    const members = (cur as ts.UnionTypeNode).types.filter(
      (m) =>
        m.kind !== SyntaxKind.UndefinedKeyword &&
        m.kind !== SyntaxKind.NullKeyword &&
        !(
          m.kind === SyntaxKind.LiteralType &&
          (m as ts.LiteralTypeNode).literal.kind === SyntaxKind.NullKeyword
        ),
    );
    return members.length === 1 ? extractDirectTypeNodeBorrows(h, members[0], seenSyms) : undefined;
  }
  if (cur.kind === SyntaxKind.FunctionType || cur.kind === SyntaxKind.ConstructorType) {
    return nonThisParams((cur as ts.SignatureDeclaration).parameters).map((p) =>
      borrowModeFromTypeNode(h.ctx.host, p.type),
    );
  }
  if (cur.kind === SyntaxKind.TypeLiteral) {
    return extractMemberSigBorrows(h, (cur as ts.TypeLiteralNode).members);
  }
  if (cur.kind === SyntaxKind.TypeReference) {
    const tr = cur as ts.TypeReferenceNode;
    if (tr.typeArguments && tr.typeArguments.length > 0) return undefined;
    const sym = h.ctx.resolveSymbol(tr.typeName);
    if (!sym || seenSyms.has(sym.id)) return undefined;
    seenSyms.add(sym.id);
    for (const dHandle of sym.declarations) {
      const d = dHandle.resolve();
      if (!d) continue;
      if (d.kind === SyntaxKind.TypeAliasDeclaration) {
        const ta = d as ts.TypeAliasDeclaration;
        if (ta.typeParameters && ta.typeParameters.length > 0) continue;
        const hit = extractDirectTypeNodeBorrows(h, ta.type, seenSyms);
        if (hit) return hit;
      } else if (d.kind === SyntaxKind.InterfaceDeclaration) {
        const iface = d as ts.InterfaceDeclaration;
        if (iface.typeParameters && iface.typeParameters.length > 0) continue;
        const hit = extractMemberSigBorrows(h, iface.members);
        if (hit) return hit;
      }
    }
  }
  return undefined;
}

function extractParamBorrowsFromTsType(
  h: ManagedOwnershipHost,
  t: Type | undefined,
  allowConstruct = false,
): readonly ("ref" | "mut" | undefined)[] | undefined {
  if (!t) return undefined;
  const checker = h.ctx.host.checker;
  const nn = h.ctx.host.getNonNullableType(t);
  if (!nn) return undefined;
  const sigs = checker.getSignaturesOfType(nn, SignatureKind.Call);
  const allSigs =
    allowConstruct && sigs.length === 0
      ? checker.getSignaturesOfType(nn, SignatureKind.Construct)
      : sigs;
  let merged: readonly ("ref" | "mut" | undefined)[] | undefined;
  for (const sig of allSigs) {
    const decl = sig.declaration?.resolve();
    if (!decl || !SIGNATURE_DECL_KINDS.has(decl.kind)) continue;
    const hit = nonThisParams((decl as ts.SignatureDeclaration).parameters).map((p) =>
      borrowModeFromTypeNode(h.ctx.host, p.type),
    );
    if (hit.some(Boolean)) {
      merged = merged ? mergeParamBorrowLists(merged, hit) : hit;
    }
  }
  return merged;
}

export function directContextualParamBorrowsOf(
  h: ManagedOwnershipHost,
  fn: ts.FunctionLikeDeclaration,
): readonly ("ref" | "mut" | undefined)[] | undefined {
  if (fn.kind !== SyntaxKind.ArrowFunction && fn.kind !== SyntaxKind.FunctionExpression) {
    return undefined;
  }
  if (h.contextualBorrowsCache.has(fn)) {
    return h.contextualBorrowsCache.get(fn);
  }
  const cur = unwrapParentParens(fn);
  const p = cur.parent;
  let res: readonly ("ref" | "mut" | undefined)[] | undefined;
  if (
    p &&
    (p.kind === SyntaxKind.SatisfiesExpression ||
      ((p.kind === SyntaxKind.VariableDeclaration ||
        p.kind === SyntaxKind.PropertyDeclaration ||
        p.kind === SyntaxKind.Parameter) &&
        (p as ts.VariableDeclaration).initializer === cur))
  ) {
    res = extractDirectTypeNodeBorrows(h, (p as ts.VariableDeclaration).type);
  }
  if (res === undefined) {
    res = extractParamBorrowsFromTsType(
      h,
      h.ctx.host.checker.getContextualType(fn as ts.Expression),
    );
  }
  h.contextualBorrowsCache.set(fn, res);
  return res;
}

function signatureBorrowsWithMethodContext(
  h: ManagedOwnershipHost,
  decl: Node,
): readonly ("ref" | "mut" | undefined)[] | undefined {
  if (!SIGNATURE_DECL_KINDS.has(decl.kind)) return undefined;
  const ctxBorrows =
    decl.kind === SyntaxKind.ArrowFunction || decl.kind === SyntaxKind.FunctionExpression
      ? directContextualParamBorrowsOf(h, decl as ts.FunctionLikeDeclaration)
      : undefined;
  return nonThisParams((decl as ts.SignatureDeclaration).parameters).map(
    (p, i) => borrowModeFromTypeNode(h.ctx.host, p.type) ?? (!p.type ? ctxBorrows?.[i] : undefined),
  );
}

function getManagedCalleeParamBorrows(
  h: ManagedOwnershipHost,
  callee: Node,
  seenSyms = new Set<number>(),
): readonly ("ref" | "mut" | undefined)[] {
  const inner = unwrapTransparentExpr(callee);
  if (
    inner.kind === SyntaxKind.ArrowFunction ||
    inner.kind === SyntaxKind.FunctionExpression ||
    inner.kind === SyntaxKind.MethodDeclaration
  ) {
    const fn = inner as ts.FunctionLikeDeclaration;
    const ctxBorrows = directContextualParamBorrowsOf(h, fn);
    return nonThisParams(fn.parameters).map(
      (p, i) => borrowModeFromTypeNode(h.ctx.host, p.type) ?? (!p.type ? ctxBorrows?.[i] : undefined),
    );
  }
  if (inner.kind === SyntaxKind.ConditionalExpression) {
    const ce = inner as ts.ConditionalExpression;
    return mergeParamBorrowLists(
      getManagedCalleeParamBorrows(h, ce.whenTrue, new Set(seenSyms)),
      getManagedCalleeParamBorrows(h, ce.whenFalse, new Set(seenSyms)),
    );
  }
  if (inner.kind === SyntaxKind.BinaryExpression) {
    const bin = inner as ts.BinaryExpression;
    const op = bin.operatorToken.kind;
    if (op === SyntaxKind.CommaToken || op === SyntaxKind.EqualsToken) {
      return getManagedCalleeParamBorrows(h, bin.right, seenSyms);
    }
    if (
      op === SyntaxKind.QuestionQuestionToken ||
      op === SyntaxKind.AmpersandAmpersandToken ||
      op === SyntaxKind.BarBarToken
    ) {
      return mergeParamBorrowLists(
        getManagedCalleeParamBorrows(h, bin.left, new Set(seenSyms)),
        getManagedCalleeParamBorrows(h, bin.right, new Set(seenSyms)),
      );
    }
  }
  // shortcut: higher-order call results (`getFn()(x)`) and dynamic bracket keys are not chased for managed `Ref`/`Mut` borrows; bind to a typed variable first.
  const sym =
    inner.kind === SyntaxKind.Identifier || inner.kind === SyntaxKind.PropertyAccessExpression
      ? h.ctx.resolveSymbol(inner)
      : undefined;
  if (sym && !seenSyms.has(sym.id)) {
    seenSyms.add(sym.id);
    for (const dHandle of sym.declarations) {
      const d = dHandle.resolve();
      if (!d) continue;
      if (d.kind === SyntaxKind.ClassDeclaration || d.kind === SyntaxKind.ClassExpression) {
        for (const m of (d as ts.ClassLikeDeclaration).members) {
          if (m.kind === SyntaxKind.Constructor) {
            return nonThisParams((m as ts.ConstructorDeclaration).parameters).map((p) =>
              borrowModeFromTypeNode(h.ctx.host, p.type),
            );
          }
        }
      }
      const directHit = directSignatureBorrows(h, d);
      if (directHit) return directHit;
      if (d.kind === SyntaxKind.VariableDeclaration || d.kind === SyntaxKind.PropertyDeclaration) {
        const decl = d as ts.VariableDeclaration | ts.PropertyDeclaration;
        const fromType = extractDirectTypeNodeBorrows(h, decl.type);
        if (fromType?.some(Boolean)) return fromType;
        if (decl.initializer) {
          const fromInit = getManagedCalleeParamBorrows(h, decl.initializer, seenSyms);
          if (fromInit.some(Boolean)) return fromInit;
        }
      }
      if (d.kind === SyntaxKind.Parameter || d.kind === SyntaxKind.PropertySignature) {
        const fromType = extractDirectTypeNodeBorrows(
          h,
          (d as ts.ParameterDeclaration | ts.PropertySignatureDeclaration).type,
        );
        if (fromType?.some(Boolean)) return fromType;
      }
      if (d.kind === SyntaxKind.PropertyAssignment) {
        const fromInit = getManagedCalleeParamBorrows(
          h,
          (d as ts.PropertyAssignment).initializer,
          seenSyms,
        );
        if (fromInit.some(Boolean)) return fromInit;
      }
    }
  }
  return extractParamBorrowsFromTsType(h, h.ctx.host.getTypeAtLocation(inner), true) ?? [];
}
