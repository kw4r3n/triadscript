// Typed-IR expression coercion (Option, Result, Record, TaggedUnion, StrLitUnion, CStruct).
import type { IrExpr, IrStmt } from "./ir.ts";
import {
  BOOL_T,
  isOwnedStrictType,
  isResultBranchRecord,
  sameStrictType,
  strLitT,
  strLitUnionT,
  type StrictField,
  type StrictType,
} from "./strict-types.ts";
import { isCheapPureExpr, mayTrapOrMutate, type FnLowererHost } from "./ir-lower-types.ts";

/** Coerces `recordLit` fields against narrower `targetFields`, dropping excess fields while preserving side effects. */
export function coerceRecordLitFields(
  h: FnLowererHost,
  fields: readonly { readonly name: string; readonly value: IrExpr }[],
  targetFields: readonly StrictField[],
  out: IrStmt[],
): { readonly name: string; readonly value: IrExpr }[] {
  const kept: { name: string; value: IrExpr }[] = [];
  const snapshotEarlier = (): void => {
    for (let i = 0; i < kept.length; i++) {
      const kv = kept[i]!.value;
      if (!isOwnedStrictType(kv.ty)) {
        kept[i] = { name: kept[i]!.name, value: h.snapshotCopy(kv, out, "__fld") };
      }
    }
  };
  for (const ef of fields) {
    const tf = targetFields.find((f) => f.name === ef.name);
    if (tf) {
      const fOut: IrStmt[] = [];
      const coerced = h.coerceExpr(ef.value, tf.type, fOut);
      if (fOut.length > 0) {
        snapshotEarlier();
        out.push(...fOut);
      }
      kept.push({ name: ef.name, value: coerced });
    } else if (!isCheapPureExpr(ef.value)) {
      if (mayTrapOrMutate(ef.value)) snapshotEarlier();
      out.push({ k: "expr", expr: ef.value });
    }
  }
  return kept;
}

export function coerceIrExpr(
  h: FnLowererHost,
  expr: IrExpr,
  targetTy: StrictType | undefined,
  out: IrStmt[],
): IrExpr {
  if (!targetTy || targetTy.k === "error" || expr.ty.k === "error" || expr.ty.k === "never") return expr;
  if (sameStrictType(expr.ty, targetTy)) return expr;

  if (targetTy.k === "option") {
    if (expr.ty.k === "undefined") {
      return { k: "optionNone", ty: targetTy };
    }
    if (expr.ty.k === "option") {
      const srcOwned = isOwnedStrictType(expr.ty);
      const srcSlot = h.allocSlot("__opt_c", expr.ty, false, false);
      out.push({ k: "let", slot: srcSlot.id, ty: expr.ty, init: expr });
      const dstSlot = h.allocSlot("__opt_r", targetTy, false, false);
      out.push({ k: "let", slot: dstSlot.id, ty: targetTy });
      const srcRef: IrExpr = srcOwned
        ? { k: "move", ty: expr.ty, slot: srcSlot.id }
        : { k: "var", ty: expr.ty, slot: srcSlot.id };
      const thenStmts: IrStmt[] = [];
      const coercedInner = h.coerceExpr(
        { k: "optionUnwrap", ty: expr.ty.inner, target: srcRef },
        targetTy.inner,
        thenStmts,
      );
      thenStmts.push({
        k: "assign",
        slot: dstSlot.id,
        ty: targetTy,
        value: { k: "optionSome", ty: targetTy, value: coercedInner },
      });
      out.push({
        k: "if",
        cond: { k: "optionIsSome", ty: BOOL_T, target: { k: "var", ty: expr.ty, slot: srcSlot.id } },
        then: thenStmts,
        else: [{ k: "assign", slot: dstSlot.id, ty: targetTy, value: { k: "optionNone", ty: targetTy } }],
      });
      if (srcOwned) h.liveOwned.delete(srcSlot.id);
      if (isOwnedStrictType(targetTy)) {
        h.liveOwned.delete(dstSlot.id);
        return { k: "move", ty: targetTy, slot: dstSlot.id };
      }
      return { k: "var", ty: targetTy, slot: dstSlot.id };
    }
    const inner = h.coerceExpr(expr, targetTy.inner, out);
    return { k: "optionSome", ty: targetTy, value: inner };
  }

  if (targetTy.k === "result") {
    if (expr.k === "resultOk") {
      return { k: "resultOk", ty: targetTy, value: h.coerceExpr(expr.value, targetTy.ok, out) };
    }
    if (expr.k === "resultErr") {
      return { k: "resultErr", ty: targetTy, error: h.coerceExpr(expr.error, targetTy.err, out) };
    }
    if (expr.ty.k === "result") {
      if (expr.ty.err.k === "never") {
        return {
          k: "resultOk",
          ty: targetTy,
          value: h.coerceExpr({ k: "resultUnwrapOk", ty: expr.ty.ok, target: expr }, targetTy.ok, out),
        };
      }
      if (expr.ty.ok.k === "never") {
        return {
          k: "resultErr",
          ty: targetTy,
          error: h.coerceExpr({ k: "resultUnwrapErr", ty: expr.ty.err, target: expr }, targetTy.err, out),
        };
      }
      const srcOwned = isOwnedStrictType(expr.ty);
      const srcSlot = h.allocSlot("__res_c", expr.ty, false, false);
      out.push({ k: "let", slot: srcSlot.id, ty: expr.ty, init: expr });
      const dstSlot = h.allocSlot("__res_r", targetTy, false, false);
      out.push({ k: "let", slot: dstSlot.id, ty: targetTy });
      const srcRef: IrExpr = srcOwned
        ? { k: "move", ty: expr.ty, slot: srcSlot.id }
        : { k: "var", ty: expr.ty, slot: srcSlot.id };
      const okStmts: IrStmt[] = [];
      const okVal = h.coerceExpr({ k: "resultUnwrapOk", ty: expr.ty.ok, target: srcRef }, targetTy.ok, okStmts);
      okStmts.push({ k: "assign", slot: dstSlot.id, ty: targetTy, value: { k: "resultOk", ty: targetTy, value: okVal } });
      const errStmts: IrStmt[] = [];
      const errVal = h.coerceExpr({ k: "resultUnwrapErr", ty: expr.ty.err, target: srcRef }, targetTy.err, errStmts);
      errStmts.push({ k: "assign", slot: dstSlot.id, ty: targetTy, value: { k: "resultErr", ty: targetTy, error: errVal } });
      out.push({
        k: "if",
        cond: { k: "resultIsOk", ty: BOOL_T, target: { k: "var", ty: expr.ty, slot: srcSlot.id } },
        then: okStmts,
        else: errStmts,
      });
      if (srcOwned) h.liveOwned.delete(srcSlot.id);
      if (isOwnedStrictType(targetTy)) {
        h.liveOwned.delete(dstSlot.id);
        return { k: "move", ty: targetTy, slot: dstSlot.id };
      }
      return { k: "var", ty: targetTy, slot: dstSlot.id };
    }
    const br = isResultBranchRecord(expr.ty);
    if (br === "ok" && expr.ty.k === "record") {
      const vf = expr.ty.fields.find((f) => f.name === "value");
      if (vf) {
        const rawVal =
          expr.k === "recordLit"
            ? expr.fields.find((f) => f.name === "value")!.value
            : ({ k: "fieldGet", ty: vf.type, target: expr, field: "value" } as const);
        return { k: "resultOk", ty: targetTy, value: h.coerceExpr(rawVal, targetTy.ok, out) };
      }
    } else if (br === "err" && expr.ty.k === "record") {
      const ef = expr.ty.fields.find((f) => f.name === "error");
      if (ef) {
        const rawErr =
          expr.k === "recordLit"
            ? expr.fields.find((f) => f.name === "error")!.value
            : ({ k: "fieldGet", ty: ef.type, target: expr, field: "error" } as const);
        return { k: "resultErr", ty: targetTy, error: h.coerceExpr(rawErr, targetTy.err, out) };
      }
    }
  }

  if (targetTy.k === "record" && !targetTy.ownedStruct) {
    if (expr.ty.k === "result") {
      const br = isResultBranchRecord(targetTy);
      if (br === "ok") {
        const vf = targetTy.fields.find((f) => f.name === "value");
        if (vf) {
          return {
            k: "recordLit",
            ty: targetTy,
            fields: [
              { name: "kind", value: { k: "lit", ty: strLitT("ok"), value: "ok" } },
              {
                name: "value",
                value: h.coerceExpr({ k: "resultUnwrapOk", ty: expr.ty.ok, target: expr }, vf.type, out),
              },
            ],
          };
        }
      } else if (br === "err") {
        const ef = targetTy.fields.find((f) => f.name === "error");
        if (ef) {
          return {
            k: "recordLit",
            ty: targetTy,
            fields: [
              {
                name: "error",
                value: h.coerceExpr({ k: "resultUnwrapErr", ty: expr.ty.err, target: expr }, ef.type, out),
              },
              { name: "kind", value: { k: "lit", ty: strLitT("err"), value: "err" } },
            ],
          };
        }
      }
    }
    if (expr.ty.k === "taggedUnion") {
      const disc = expr.ty.discriminant;
      const kf = targetTy.fields.find((f) => f.name === disc);
      if (kf?.type.k === "strLit") {
        const tag = kf.type.value;
        const variant = expr.ty.variants.find((v) => v.tag === tag);
        if (variant) {
          const base = h.materializeCopy(expr, out, "__tu");
          return {
            k: "recordLit",
            ty: targetTy,
            fields: targetTy.fields.map((f) => {
              if (f.name === disc) return { name: disc, value: { k: "lit", ty: f.type, value: tag } };
              const vf = variant.fields.find((x) => x.name === f.name);
              return {
                name: f.name,
                value: h.coerceExpr(
                  { k: "taggedFieldGet", ty: vf?.type ?? f.type, target: base, tag, field: f.name },
                  f.type,
                  out,
                ),
              };
            }),
          };
        }
      }
    }
    if (expr.ty.k === "record" && !expr.ty.ownedStruct) {
      if (expr.k === "recordLit") {
        return {
          k: "recordLit",
          ty: targetTy,
          fields: coerceRecordLitFields(h, expr.fields, targetTy.fields, out),
        };
      }
      const base = h.materializeCopy(expr, out, "__rec");
      return {
        k: "recordLit",
        ty: targetTy,
        fields: targetTy.fields.map((tf) => {
          const sf = expr.ty.k === "record" ? expr.ty.fields.find((f) => f.name === tf.name) : undefined;
          return {
            name: tf.name,
            value: h.coerceExpr(
              { k: "fieldGet", ty: sf?.type ?? tf.type, target: base, field: tf.name },
              tf.type,
              out,
            ),
          };
        }),
      };
    }
  }

  if (targetTy.k === "taggedUnion") {
    const disc = targetTy.discriminant;
    if (expr.k === "recordLit") {
      const kindEntry = expr.fields.find((f) => f.name === disc);
      const tag =
        kindEntry?.value.k === "lit" && typeof kindEntry.value.value === "string"
          ? kindEntry.value.value
          : kindEntry?.value.ty.k === "strLit"
            ? kindEntry.value.ty.value
            : undefined;
      const variant = tag !== undefined ? targetTy.variants.find((v) => v.tag === tag) : undefined;
      if (!variant) return { ...expr, ty: targetTy };
      return {
        k: "recordLit",
        ty: targetTy,
        fields: coerceRecordLitFields(h, expr.fields, variant.fields, out),
      };
    }
    const buildVariant = (
      tv: (typeof targetTy.variants)[number],
      srcFields: readonly StrictField[],
      readField: (name: string, fTy: StrictType) => IrExpr,
      branchOut: IrStmt[],
    ): IrExpr => ({
      k: "recordLit",
      ty: targetTy,
      fields: tv.fields.map((vf) =>
        vf.name === disc
          ? { name: disc, value: { k: "lit", ty: vf.type, value: tv.tag } }
          : {
              name: vf.name,
              value: h.coerceExpr(
                readField(vf.name, srcFields.find((sf) => sf.name === vf.name)?.type ?? vf.type),
                vf.type,
                branchOut,
              ),
            },
      ),
    });
    if (expr.ty.k === "record" && !expr.ty.ownedStruct) {
      const kf = expr.ty.fields.find((f) => f.name === disc);
      const tag = kf?.type.k === "strLit" ? kf.type.value : undefined;
      const variant = tag !== undefined ? targetTy.variants.find((v) => v.tag === tag) : undefined;
      if (variant) {
        const base = h.materializeCopy(expr, out, "__tu");
        return buildVariant(
          variant,
          expr.ty.fields,
          (name, fTy) => ({ k: "fieldGet", ty: fTy, target: base, field: name }),
          out,
        );
      }
    }
    if (expr.ty.k === "taggedUnion") {
      const shared = expr.ty.variants.filter((sv) => targetTy.variants.some((tv) => tv.tag === sv.tag));
      if (shared.length > 0) {
        const base = h.materializeCopy(expr, out, "__tu");
        const mkVariant = (sv: (typeof shared)[number], branchOut: IrStmt[]): IrExpr =>
          buildVariant(
            targetTy.variants.find((v) => v.tag === sv.tag)!,
            sv.fields,
            (name, fTy) => ({ k: "taggedFieldGet", ty: fTy, target: base, tag: sv.tag, field: name }),
            branchOut,
          );
        if (shared.length === 1) return mkVariant(shared[0]!, out);
        const dstSlot = h.allocSlot("__tu_r", targetTy, false, false);
        out.push({ k: "let", slot: dstSlot.id, ty: targetTy });
        const kindTy = strLitUnionT(expr.ty.variants.map((v) => v.tag));
        let branch: IrStmt[] = [];
        for (let idx = shared.length - 1; idx >= 0; idx--) {
          const sv = shared[idx]!;
          const stmts: IrStmt[] = [];
          stmts.push({ k: "assign", slot: dstSlot.id, ty: targetTy, value: mkVariant(sv, stmts) });
          branch =
            idx === shared.length - 1
              ? stmts
              : [
                  {
                    k: "if",
                    cond: {
                      k: "bin",
                      ty: BOOL_T,
                      op: "===",
                      left: { k: "taggedKind", ty: kindTy, target: base },
                      right: { k: "lit", ty: kindTy, value: sv.tag },
                      checked: false,
                      pos: { line: 0, col: 0 },
                    },
                    then: stmts,
                    else: branch,
                  },
                ];
        }
        out.push(...branch);
        return { k: "var", ty: targetTy, slot: dstSlot.id };
      }
    }
  }

  if (targetTy.k === "strLitUnion") {
    if (expr.k === "lit" && typeof expr.value === "string") {
      return { ...expr, ty: targetTy };
    }
    if (expr.ty.k === "strLit") {
      if (!isCheapPureExpr(expr)) out.push({ k: "expr", expr });
      return { k: "lit", ty: targetTy, value: expr.ty.value };
    }
    if (expr.ty.k === "strLitUnion") {
      const shared = expr.ty.values.filter((v) => targetTy.values.includes(v));
      if (shared.length === 1) {
        if (!isCheapPureExpr(expr)) out.push({ k: "expr", expr });
        return { k: "lit", ty: targetTy, value: shared[0]! };
      }
      if (shared.length > 1) {
        const base = h.materializeCopy(expr, out, "__str");
        let acc: IrExpr = { k: "lit", ty: targetTy, value: shared[shared.length - 1]! };
        for (let i = shared.length - 2; i >= 0; i--) {
          const v = shared[i]!;
          acc = {
            k: "cond",
            ty: targetTy,
            cond: {
              k: "bin",
              ty: BOOL_T,
              op: "===",
              left: base,
              right: { k: "lit", ty: expr.ty, value: v },
              checked: false,
              pos: { line: 0, col: 0 },
            },
            then: { k: "lit", ty: targetTy, value: v },
            else: acc,
          };
        }
        return acc;
      }
    }
  }

  if (targetTy.k === "cstruct" && expr.ty.k === "record" && !expr.ty.ownedStruct) {
    if (expr.k === "recordLit") {
      return {
        k: "cStructLit",
        ty: targetTy,
        fields: targetTy.fields.map((tf) => {
          const ef = expr.fields.find((f) => f.name === tf.name);
          const val = ef ? h.coerceExpr(ef.value, tf.type, out) : ({ k: "lit", ty: tf.type, value: 0 } as const);
          return { name: tf.name, fieldTy: tf.type, value: val };
        }),
      };
    }
    const base = h.materializeCopy(expr, out, "__cs");
    return {
      k: "cStructLit",
      ty: targetTy,
      fields: targetTy.fields.map((tf) => {
        const sf = expr.ty.k === "record" ? expr.ty.fields.find((f) => f.name === tf.name) : undefined;
        return {
          name: tf.name,
          fieldTy: tf.type,
          value: h.coerceExpr(
            { k: "fieldGet", ty: sf?.type ?? tf.type, target: base, field: tf.name },
            tf.type,
            out,
          ),
        };
      }),
    };
  }

  if (targetTy.k === "strLit" && expr.ty.k === "strLitUnion") {
    if (!isCheapPureExpr(expr)) out.push({ k: "expr", expr });
    return { k: "lit", ty: targetTy, value: targetTy.value };
  }

  return expr;
}
