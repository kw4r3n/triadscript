// Managed-layer binding/destructuring, write-target, and borrow-escape checks for managed-ownership.ts.
import {
  extractSingleMemberKey,
  getResolvedPropertyNameKey,
  getSingleStringLiteralKey,
  unwrapParens,
  unwrapTransparentExpr,
} from "./ast-utils.ts";
import {
  forEachValueBranch,
  isPrimitiveValueExpr,
  type ManagedOwnershipHost,
} from "./managed-ownership-types.ts";
import { SyntaxKind, type Node, type Type, type ts } from "./ts-host.ts";

function emitOwnedFieldExtractError(
  h: ManagedOwnershipHost,
  node: Node,
  fieldName: string | undefined,
  borrowMode: "ref" | "mut" | undefined,
  borrowVarName: string | undefined,
): void {
  if (borrowMode !== undefined) {
    const bLabel = borrowMode === "ref" ? "Ref" : "Mut";
    h.emit(
      "E3004",
      node,
      fieldName !== undefined
        ? `Cannot extract owned field '${fieldName}' out of a '${bLabel}' borrow`
        : `Cannot extract owned field out of a '${bLabel}' borrow`,
      {
        ...(borrowVarName !== undefined ? { variable: borrowVarName } : {}),
        ...(fieldName !== undefined ? { field: fieldName } : {}),
        kind: "move-out-of-borrow",
      },
    );
  } else {
    h.emit(
      "E3003",
      node,
      fieldName !== undefined
        ? `Cannot partially move owned field '${fieldName}' out of OwnedStruct; borrow with 'Ref<T>'/'Mut<T>' or move the whole struct`
        : "Cannot partially move owned field out of OwnedStruct; borrow with 'Ref<T>'/'Mut<T>' or move the whole struct",
      fieldName !== undefined ? { field: fieldName } : undefined,
    );
  }
}

// shortcut: only 1-level flat consuming OwnedStruct destructuring is modeled; nested or array
// destructuring patterns containing owned values/OwnedStruct/Resource are rejected directly (E3003/E3004).
export function checkObjectBindingPattern(
  h: ManagedOwnershipHost,
  obp: ts.ObjectBindingPattern,
  containerTy: Type | undefined,
  borrowMode: "ref" | "mut" | undefined,
  borrowVarName: string | undefined,
  varDecl?: ts.VariableDeclaration,
): void {
  const isOwnedStruct = containerTy !== undefined && h.ctx.ta.isOwnedStructOrUnionType(containerTy);
  const ownedFields = new Set<string>();
  const allFields: string[] = [];
  if (isOwnedStruct && containerTy) {
    for (const prop of h.ctx.host.checker.getPropertiesOfType(containerTy)) {
      if (h.ctx.ta.isOwnedStructMetaProp(prop)) continue;
      allFields.push(prop.name);
      const pt = h.ctx.host.getDeclaredSymbolType(prop);
      if (pt && h.isOwnedType(pt)) ownedFields.add(prop.name);
    }
  }

  if (ownedFields.size > 0) {
    const extractedOwned = new Set<string>();
    const boundFields = new Set<string>();
    let hasRest = false;
    let hasOwnedNestedOrDefaultOrDup = false;
    let hasNonStatic = false;
    let hasComputedProp = false;
    let extractsAnyOwned = false;

    for (const el of obp.elements) {
      if ((el as Node).kind !== SyntaxKind.BindingElement) continue;
      const be = el as ts.BindingElement;
      if (be.dotDotDotToken) {
        hasRest = true;
        continue;
      }
      if (be.propertyName?.kind === SyntaxKind.ComputedPropertyName) {
        hasComputedProp = true;
      }
      const fieldName = be.propertyName
        ? getResolvedPropertyNameKey(h.ctx.host, be.propertyName)
        : be.name?.kind === SyntaxKind.Identifier
          ? (be.name as ts.Identifier).text
          : undefined;
      if (fieldName === undefined) {
        hasNonStatic = true;
        if (borrowMode !== undefined || varDecl === undefined) {
          emitOwnedFieldExtractError(h, be, undefined, borrowMode, borrowVarName);
        } else {
          h.emit(
            "E3003",
            be,
            "Computed property names cannot be used when destructuring an OwnedStruct with owned fields",
          );
        }
        continue;
      }
      boundFields.add(fieldName);
      if (ownedFields.has(fieldName)) {
        extractsAnyOwned = true;
        if (borrowMode !== undefined || varDecl === undefined) {
          emitOwnedFieldExtractError(h, be, fieldName, borrowMode, borrowVarName);
          continue;
        }
        if (be.name?.kind !== SyntaxKind.Identifier || be.initializer !== undefined) {
          h.emit(
            "E3003",
            be,
            `OwnedStruct destructuring of owned field '${fieldName}' must be a flat identifier binding without defaults`,
            { field: fieldName },
          );
          hasOwnedNestedOrDefaultOrDup = true;
          continue;
        }
        if (extractedOwned.has(fieldName)) {
          h.emit(
            "E3003",
            be,
            `Duplicate extraction of owned field '${fieldName}' in OwnedStruct destructuring`,
            { field: fieldName },
          );
          hasOwnedNestedOrDefaultOrDup = true;
          continue;
        }
        extractedOwned.add(fieldName);
      } else if (
        be.name?.kind === SyntaxKind.ObjectBindingPattern ||
        be.name?.kind === SyntaxKind.ArrayBindingPattern
      ) {
        checkNestedBindingPatterns(h, be.name, borrowMode, borrowVarName);
      }
    }

    if (borrowMode === undefined && varDecl !== undefined) {
      if (hasRest) {
        h.emit(
          "E3003",
          obp,
          "Rest pattern ('...') cannot be used when destructuring an OwnedStruct with owned fields",
        );
        return;
      }
      if (extractsAnyOwned) {
        if (hasNonStatic) return;
        if (hasComputedProp) {
          h.emit(
            "E3003",
            obp,
            "Computed property names cannot be used in consuming OwnedStruct destructuring",
          );
          return;
        }
        if (!hasOwnedNestedOrDefaultOrDup) {
          const missing = allFields.filter((f) => !boundFields.has(f));
          if (missing.length > 0) {
            h.emit(
              "E3003",
              obp,
              `Destructuring OwnedStruct must consume all fields together (missing: ${missing.map((m) => `'${m}'`).join(", ")})`,
              { missing },
            );
          } else {
            h.ctx.consumingDestructs.add(varDecl);
          }
        }
      }
    } else if (hasRest) {
      emitOwnedFieldExtractError(h, obp, undefined, borrowMode, borrowVarName);
    }
    return;
  }

  for (const el of obp.elements) {
    if ((el as Node).kind !== SyntaxKind.BindingElement) continue;
    const be = el as ts.BindingElement;
    if (
      be.name?.kind === SyntaxKind.ObjectBindingPattern ||
      be.name?.kind === SyntaxKind.ArrayBindingPattern
    ) {
      checkNestedBindingPatterns(h, be.name, borrowMode, borrowVarName);
    }
  }
}

export function checkNestedBindingPatterns(
  h: ManagedOwnershipHost,
  pat: ts.ObjectBindingPattern | ts.ArrayBindingPattern,
  borrowMode?: "ref" | "mut",
  borrowVarName?: string,
): boolean {
  const checkType = (ty: Type | undefined, reportNode: Node): boolean => {
    if (!ty) return false;
    if (borrowMode !== undefined && (h.ctx.ta.isOwnedStructOrUnionType(ty) || h.isOwnedType(ty))) {
      emitOwnedFieldExtractError(h, reportNode, undefined, borrowMode, borrowVarName);
      return true;
    }
    if (h.ctx.ta.isResourceType(ty)) {
      h.emit(
        "E3004",
        reportNode,
        "'Resource<T>' cannot escape its 'using' binding; call '.borrow()', '.get()', or '.take()'",
        { kind: "resource-escape" },
      );
      return true;
    }
    if (h.ctx.ta.isOwnedStructOrUnionType(ty) || h.isOwnedType(ty)) {
      h.emit(
        "E3003",
        reportNode,
        "Nested or array destructuring of owned values or OwnedStruct is not supported; destructure one level at a time",
      );
      return true;
    }
    return false;
  };

  if (checkType(h.ctx.host.getTypeAtLocation(pat), pat)) return true;
  for (const el of pat.elements) {
    if ((el as Node).kind !== SyntaxKind.BindingElement) continue;
    const be = el as ts.BindingElement;
    if (!be.name) continue;
    if (
      be.name.kind === SyntaxKind.ObjectBindingPattern ||
      be.name.kind === SyntaxKind.ArrayBindingPattern
    ) {
      if (checkNestedBindingPatterns(h, be.name, borrowMode, borrowVarName)) return true;
    } else if (checkType(h.ctx.host.getTypeAtLocation(be.name), be)) {
      return true;
    }
  }
  return false;
}

function isAllOwnedStructWriteTarget(h: ManagedOwnershipHost, ty: Type): boolean {
  if (ty.isUnionType()) {
    const members = h.ctx.host.getTypesOf(ty);
    return members.length > 0 && members.every((m) => isAllOwnedStructWriteTarget(h, m));
  }
  return h.ctx.ta.isOwnedStructType(ty);
}

export function checkWriteTarget(h: ManagedOwnershipHost, target: Node, rhs?: Node): void {
  if (target.kind === SyntaxKind.Identifier) {
    const place = h.placeOf(target);
    if (place?.borrow !== undefined) {
      h.emit("E3004", target, `Borrow parameter '${place.name}' cannot be reassigned`, {
        variable: place.name,
        kind: "reassign-borrow",
      });
    }
  } else if (
    target.kind === SyntaxKind.PropertyAccessExpression ||
    target.kind === SyntaxKind.ElementAccessExpression
  ) {
    const isProp = target.kind === SyntaxKind.PropertyAccessExpression;
    const baseExpr = isProp
      ? (target as ts.PropertyAccessExpression).expression
      : (target as ts.ElementAccessExpression).expression;
    const staticKey = isProp
      ? (target as ts.PropertyAccessExpression).name.text
      : getSingleStringLiteralKey(
          h.ctx.host,
          (target as ts.ElementAccessExpression).argumentExpression,
        );
    const basePlace = h.placeOf(baseExpr) ?? h.borrowRootOf(baseExpr);
    if (basePlace?.borrow === "ref") {
      h.emit(
        "E3006",
        target,
        staticKey !== undefined
          ? `Cannot mutate field '${staticKey}' through 'Ref' borrow '${basePlace.name}'`
          : `Cannot mutate through 'Ref' borrow '${basePlace.name}'`,
        { variable: basePlace.name, kind: "readonly-ref" },
      );
    } else if (rhs !== undefined) {
      const baseTy = h.ctx.host.getTypeAtLocation(unwrapParens(baseExpr));
      const baseIsOwnedStruct =
        staticKey !== undefined &&
        baseTy !== undefined &&
        (baseTy.isUnionType()
          ? isAllOwnedStructWriteTarget(h, baseTy)
          : h.ctx.ta.isDirectOwnedType(baseTy));
      if (!baseIsOwnedStruct && h.exprIsOwned(rhs)) {
        h.emit(
          "E3007",
          rhs,
          isProp
            ? "Owned native value cannot be stored in a managed object property"
            : "Owned native value cannot be stored in a managed container",
          { kind: "managed-container" },
        );
      }
    }
  }
}

// Walks non-declaring destructuring assignment targets for borrow reassignment, Ref mutation, and default-value escapes/owned stores.
export function walkDestructAssignTargets(
  h: ManagedOwnershipHost,
  lhs: Node,
  fnDepth: number,
  minCaptureDepth: number,
): void {
  const inner = unwrapParens(lhs);
  if (
    inner.kind === SyntaxKind.BinaryExpression &&
    (inner as ts.BinaryExpression).operatorToken.kind === SyntaxKind.EqualsToken
  ) {
    const b = inner as ts.BinaryExpression;
    const targetInner = unwrapParens(b.left);
    if (
      targetInner.kind === SyntaxKind.Identifier ||
      targetInner.kind === SyntaxKind.PropertyAccessExpression ||
      targetInner.kind === SyntaxKind.ElementAccessExpression
    ) {
      h.checkWriteTarget(targetInner, b.right);
      h.walkNode(targetInner, fnDepth, minCaptureDepth);
    } else {
      walkDestructAssignTargets(h, b.left, fnDepth, minCaptureDepth);
    }
    h.checkNoBorrowEscapeValue(b.right);
    h.walkNode(b.right, fnDepth, minCaptureDepth);
    return;
  }
  if (inner.kind === SyntaxKind.ObjectLiteralExpression) {
    for (const prop of (inner as ts.ObjectLiteralExpression).properties) {
      if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
        const sp = prop as ts.ShorthandPropertyAssignment;
        walkDestructAssignTargets(h, sp.name, fnDepth, minCaptureDepth);
        if (sp.objectAssignmentInitializer) {
          h.checkNoBorrowEscapeValue(sp.objectAssignmentInitializer);
          h.walkNode(sp.objectAssignmentInitializer, fnDepth, minCaptureDepth);
        }
      } else if (prop.kind === SyntaxKind.PropertyAssignment) {
        const pa = prop as ts.PropertyAssignment;
        if (pa.name.kind === SyntaxKind.ComputedPropertyName) {
          h.walkNode((pa.name as ts.ComputedPropertyName).expression, fnDepth, minCaptureDepth);
        }
        walkDestructAssignTargets(h, pa.initializer, fnDepth, minCaptureDepth);
      } else if (prop.kind === SyntaxKind.SpreadAssignment) {
        walkDestructAssignTargets(h, (prop as ts.SpreadAssignment).expression, fnDepth, minCaptureDepth);
      }
    }
    return;
  }
  if (inner.kind === SyntaxKind.ArrayLiteralExpression) {
    for (const el of (inner as ts.ArrayLiteralExpression).elements) {
      if (el.kind === SyntaxKind.OmittedExpression) continue;
      const target = el.kind === SyntaxKind.SpreadElement ? (el as ts.SpreadElement).expression : el;
      walkDestructAssignTargets(h, target, fnDepth, minCaptureDepth);
    }
    return;
  }
  h.checkWriteTarget(inner);
  h.walkNode(inner, fnDepth, minCaptureDepth);
}

export function checkNoBorrowEscapeValue(
  h: ManagedOwnershipHost,
  expr: Node,
  allowUsingResource = false,
): void {
  forEachValueBranch(expr, (inner) => {
    if (isPrimitiveValueExpr(inner)) return;
    const sc = h.sliceCallInfo(inner);
    if (sc) {
      h.emit(
        "E3004",
        sc.nameNode,
        sc.isSlice
          ? `'${sc.method}' produces a borrowed 'Slice' and can only be used as a borrowed argument or method receiver`
          : `'Resource.${sc.method}' produces a temporary borrow and can only be used as a borrowed argument or method receiver`,
        { kind: "borrow-temp-position" },
      );
      return;
    }
    if (!allowUsingResource) {
      const exprTy = h.ctx.host.getTypeAtLocation(inner);
      if (exprTy && h.ctx.ta.isResourceType(exprTy)) {
        h.emit(
          "E3004",
          inner,
          "'Resource<T>' cannot escape its 'using' binding; call '.borrow()', '.get()', or '.take()'",
          { kind: "resource-escape" },
        );
        return;
      }
    }
    if (inner.kind === SyntaxKind.Identifier) {
      const symId = h.symIdOf(inner);
      const loc = symId !== undefined ? h.locals.get(symId) : undefined;
      if (loc && (loc.borrow !== undefined || loc.slice)) {
        h.emit(
          "E3004",
          inner,
          `Borrow '${loc.name}' cannot be stored, returned, or passed by value`,
          { variable: loc.name, kind: "borrow-escape" },
        );
      }
      return;
    }
    if (
      inner.kind === SyntaxKind.PropertyAccessExpression ||
      inner.kind === SyntaxKind.ElementAccessExpression
    ) {
      const mem = extractSingleMemberKey(h.ctx.host, inner, true);
      const baseExpr = mem
        ? mem.base
        : inner.kind === SyntaxKind.PropertyAccessExpression
          ? (inner as ts.PropertyAccessExpression).expression
          : (inner as ts.ElementAccessExpression).expression;
      const fieldName = mem?.key;
      const basePlace = h.placeOf(baseExpr) ?? h.borrowRootOf(baseExpr);
      if (basePlace?.borrow !== undefined && h.exprIsOwned(inner)) {
        emitOwnedFieldExtractError(h, inner, fieldName, basePlace.borrow, basePlace.name);
      } else if (h.exprIsOwned(inner)) {
        const baseTy = h.ctx.host.getTypeAtLocation(unwrapTransparentExpr(baseExpr));
        if (baseTy && h.ctx.ta.isOwnedStructOrUnionType(baseTy)) {
          emitOwnedFieldExtractError(h, inner, fieldName, undefined, undefined);
        }
      }
    }
  });
}
