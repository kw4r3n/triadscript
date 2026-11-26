// Stage 2A-3: Production Typed IR for strict ("use owned") and rt ("use rt") layers.
// Pure, AST/tsgo-independent representation consumed by C/Node-API (2B), Wasm (2C), and SMT prove / C mutate (Stage 4).
import { formatStrictType, type NumType, type StrictType } from "./strict-types.ts";

export type IrLayer = "strict" | "rt";
export type IrSlotId = number;

export interface IrPos {
  readonly line: number;
  readonly col: number;
}

export interface IrSlot {
  readonly id: IrSlotId;
  readonly name: string;
  readonly ty: StrictType;
  readonly isParam: boolean;
}

export interface IrSliceOverlapArg {
  readonly argIndex: number;
  readonly mut: boolean;
  readonly pos: IrPos;
}

export type IrSliceOverlapGroup = readonly IrSliceOverlapArg[];

export type IrUnOp = "-" | "+" | "!" | "~";

export type IrBinOp =
  | "+"
  | "-"
  | "*"
  | "/"
  | "%"
  | "divTrunc"
  | "rem"
  | "wrapAdd"
  | "wrapSub"
  | "wrapMul"
  | "&"
  | "|"
  | "^"
  | "<<"
  | ">>"
  | ">>>"
  | "<"
  | "<="
  | ">"
  | ">="
  | "==="
  | "!=="
  | "&&"
  | "||";

export type IrMathOp =
  | "abs"
  | "sqrt"
  | "floor"
  | "ceil"
  | "trunc"
  | "round"
  | "sign"
  | "fround"
  | "min"
  | "max"
  | "isFinite"
  | "isNaN"
  | "isInteger";

export interface IrCallArg {
  readonly expr: IrExpr;
  readonly mode: "copy" | "move" | "ref" | "mut";
  readonly asSlice: boolean;
}

export type IrExpr =
  | {
      readonly k: "lit";
      readonly ty: StrictType;
      readonly value: number | bigint | boolean | string | null | undefined;
    }
  | { readonly k: "var"; readonly ty: StrictType; readonly slot: IrSlotId }
  | { readonly k: "move"; readonly ty: StrictType; readonly slot: IrSlotId }
  | {
      readonly k: "un";
      readonly ty: StrictType;
      readonly op: IrUnOp;
      readonly expr: IrExpr;
      readonly checked: boolean;
      readonly pos: IrPos;
    }
  | {
      readonly k: "bin";
      readonly ty: StrictType;
      readonly op: IrBinOp;
      readonly left: IrExpr;
      readonly right: IrExpr;
      readonly checked: boolean;
      readonly pos: IrPos;
    }
  | {
      readonly k: "cast";
      readonly ty: StrictType;
      readonly from: StrictType;
      readonly to: NumType;
      readonly expr: IrExpr;
      readonly checked: boolean;
      readonly pos: IrPos;
    }
  | {
      readonly k: "math";
      readonly ty: StrictType;
      readonly op: IrMathOp;
      readonly args: readonly IrExpr[];
    }
  | {
      readonly k: "cond";
      readonly ty: StrictType;
      readonly cond: IrExpr;
      readonly then: IrExpr;
      readonly else: IrExpr;
    }
  | {
      readonly k: "recordLit";
      readonly ty: StrictType;
      readonly fields: readonly { readonly name: string; readonly value: IrExpr }[];
    }
  | {
      readonly k: "ownedStructCreate";
      readonly ty: StrictType;
      readonly fields: readonly { readonly name: string; readonly value: IrExpr }[];
      readonly pos: IrPos;
    }
  | { readonly k: "fieldGet"; readonly ty: StrictType; readonly target: IrExpr; readonly field: string }
  | { readonly k: "optionSome"; readonly ty: StrictType; readonly value: IrExpr }
  | { readonly k: "optionNone"; readonly ty: StrictType }
  | { readonly k: "optionIsSome"; readonly ty: StrictType; readonly target: IrExpr }
  | { readonly k: "optionUnwrap"; readonly ty: StrictType; readonly target: IrExpr }
  | { readonly k: "resultOk"; readonly ty: StrictType; readonly value: IrExpr }
  | { readonly k: "resultErr"; readonly ty: StrictType; readonly error: IrExpr }
  | { readonly k: "resultIsOk"; readonly ty: StrictType; readonly target: IrExpr }
  | { readonly k: "resultUnwrapOk"; readonly ty: StrictType; readonly target: IrExpr }
  | { readonly k: "resultUnwrapErr"; readonly ty: StrictType; readonly target: IrExpr }
  | { readonly k: "taggedKind"; readonly ty: StrictType; readonly target: IrExpr }
  | {
      readonly k: "taggedFieldGet";
      readonly ty: StrictType;
      readonly target: IrExpr;
      readonly tag: string;
      readonly field: string;
    }
  | { readonly k: "vecCreate"; readonly ty: StrictType; readonly cap: IrExpr; readonly pos: IrPos }
  | {
      readonly k: "vecFilled";
      readonly ty: StrictType;
      readonly len: IrExpr;
      readonly value: IrExpr;
      readonly pos: IrPos;
    }
  | { readonly k: "vecPop"; readonly ty: StrictType; readonly target: IrExpr; readonly pos: IrPos }
  | {
      readonly k: "sliceGet";
      readonly ty: StrictType;
      readonly target: IrExpr;
      readonly index: IrExpr;
      readonly isVec: boolean;
      readonly checked: boolean;
      readonly pos: IrPos;
    }
  | {
      readonly k: "borrowSlice";
      readonly ty: StrictType;
      readonly target: IrExpr;
      readonly start: IrExpr;
      readonly end: IrExpr;
      readonly isVec: boolean;
      readonly checked: boolean;
      readonly pos: IrPos;
    }
  | { readonly k: "poolCreate"; readonly ty: StrictType; readonly cap: IrExpr; readonly pos: IrPos }
  | {
      readonly k: "poolInsert";
      readonly ty: StrictType;
      readonly target: IrExpr;
      readonly value: IrExpr;
      readonly pos: IrPos;
    }
  | {
      readonly k: "poolGet";
      readonly ty: StrictType;
      readonly target: IrExpr;
      readonly handle: IrExpr;
      readonly pos: IrPos;
    }
  | {
      readonly k: "poolRemove";
      readonly ty: StrictType;
      readonly target: IrExpr;
      readonly handle: IrExpr;
      readonly pos: IrPos;
    }
  | { readonly k: "poolHas"; readonly ty: StrictType; readonly target: IrExpr; readonly handle: IrExpr }
  | { readonly k: "arenaCreate"; readonly ty: StrictType; readonly bytes: IrExpr; readonly pos: IrPos }
  | {
      readonly k: "arenaAlloc";
      readonly ty: StrictType;
      readonly target: IrExpr;
      readonly len: IrExpr;
      readonly init: IrExpr;
      readonly pos: IrPos;
    }
  | {
      readonly k: "arenaView";
      readonly ty: StrictType;
      readonly target: IrExpr;
      readonly buf: IrExpr;
      readonly pos: IrPos;
    }
  | {
      readonly k: "containerProp";
      readonly ty: StrictType;
      readonly target: IrExpr;
      readonly prop: "length" | "capacity" | "remaining";
    }
  | {
      readonly k: "call";
      readonly ty: StrictType;
      readonly fn: string;
      readonly args: readonly IrCallArg[];
      readonly sliceOverlapGroups?: readonly IrSliceOverlapGroup[];
      readonly pos: IrPos;
    }
  | { readonly k: "panic"; readonly ty: StrictType; readonly message: string; readonly pos: IrPos };

export type IrDropStmt =
  | { readonly k: "drop"; readonly slot: IrSlotId; readonly ty: StrictType }
  | {
      readonly k: "dropField";
      readonly target: IrExpr;
      readonly field: string;
      readonly ty: StrictType;
    };

export interface IrSwitchCase {
  readonly values: readonly IrExpr[];
  readonly body: readonly IrStmt[];
  readonly fallthrough: boolean;
  readonly isDefault?: boolean;
}

export interface IrLoopInvariant {
  readonly pre?: readonly IrStmt[];
  readonly cond: IrExpr;
  readonly pos: IrPos;
}

export type IrStmt =
  | IrDropStmt
  | { readonly k: "let"; readonly slot: IrSlotId; readonly ty: StrictType; readonly init?: IrExpr }
  | { readonly k: "assign"; readonly slot: IrSlotId; readonly ty: StrictType; readonly value: IrExpr }
  | {
      readonly k: "fieldAssign";
      readonly target: IrExpr;
      readonly field: string;
      readonly ty: StrictType;
      readonly value: IrExpr;
    }
  | { readonly k: "expr"; readonly expr: IrExpr }
  | { readonly k: "vecPush"; readonly target: IrExpr; readonly value: IrExpr; readonly pos: IrPos }
  | { readonly k: "vecClear"; readonly target: IrExpr }
  | {
      readonly k: "sliceSet";
      readonly target: IrExpr;
      readonly index: IrExpr;
      readonly value: IrExpr;
      readonly isVec: boolean;
      readonly checked: boolean;
      readonly pos: IrPos;
    }
  | {
      readonly k: "sliceFill";
      readonly target: IrExpr;
      readonly value: IrExpr;
      readonly isVec: boolean;
    }
  | {
      readonly k: "poolSet";
      readonly target: IrExpr;
      readonly handle: IrExpr;
      readonly value: IrExpr;
      readonly pos: IrPos;
    }
  | { readonly k: "arenaReset"; readonly target: IrExpr }
  | { readonly k: "requires"; readonly cond: IrExpr; readonly pos: IrPos }
  | { readonly k: "panic"; readonly message: string; readonly pos: IrPos }
  | {
      readonly k: "if";
      readonly cond: IrExpr;
      readonly then: readonly IrStmt[];
      readonly else?: readonly IrStmt[];
    }
  | {
      readonly k: "while";
      readonly cond: IrExpr;
      readonly invariants?: readonly IrLoopInvariant[];
      readonly body: readonly IrStmt[];
    }
  | {
      readonly k: "doWhile";
      readonly body: readonly IrStmt[];
      readonly cond: IrExpr;
      readonly invariants?: readonly IrLoopInvariant[];
    }
  | {
      readonly k: "for";
      readonly init?: readonly IrStmt[];
      readonly cond?: IrExpr;
      readonly step?: readonly IrStmt[];
      readonly invariants?: readonly IrLoopInvariant[];
      readonly body: readonly IrStmt[];
    }
  | {
      readonly k: "switch";
      readonly disc: IrExpr;
      readonly cases: readonly IrSwitchCase[];
      readonly default?: readonly IrStmt[];
    }
  | { readonly k: "break"; readonly drops: readonly IrDropStmt[] }
  | { readonly k: "continue"; readonly drops: readonly IrDropStmt[] }
  | { readonly k: "return"; readonly value?: IrExpr; readonly drops: readonly IrDropStmt[] };

export interface IrEnsures {
  readonly resultSlot: IrSlotId;
  readonly body: readonly IrStmt[];
  readonly pos: IrPos;
}

export interface IrFn {
  readonly name: string;
  readonly sourceName: string;
  readonly file: string;
  readonly layer: IrLayer;
  readonly params: readonly IrSlot[];
  readonly ret: StrictType;
  readonly slots: readonly IrSlot[];
  /** Every owned slot in this function; backends zero-init on entry and idempotently drop in reverse order on trap unwind. */
  readonly ownedSlots: readonly IrSlot[];
  readonly ensures: readonly IrEnsures[];
  readonly body: readonly IrStmt[];
}

export interface IrModule {
  readonly fns: readonly IrFn[];
  /** Canonical realpath -> (top-level monomorphic strict/rt sourceName -> unique IR name). */
  readonly fileExports: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** Globally unique monoKey -> unique IR name (covers both monomorphic functions and generic instantiations). */
  readonly irNameByKey: ReadonlyMap<string, string>;
}

// ---- Deterministic human-readable IR formatter (for snapshots and debugging)

function fmtSlot(slots: ReadonlyMap<IrSlotId, IrSlot>, id: IrSlotId): string {
  const s = slots.get(id);
  return s ? `%${id}:${s.name}` : `%${id}`;
}

function fmtLit(v: number | bigint | boolean | string | null | undefined, ty: StrictType): string {
  if (typeof v === "bigint") return `${v}n:${formatStrictType(ty)}`;
  if (typeof v === "string") return JSON.stringify(v);
  if (v === null) return "null";
  if (v === undefined) return "undefined";
  if (typeof v === "boolean") return String(v);
  return `${v}:${formatStrictType(ty)}`;
}

export function formatIrExpr(e: IrExpr, slots: ReadonlyMap<IrSlotId, IrSlot>): string {
  const f = (x: IrExpr) => formatIrExpr(x, slots);
  switch (e.k) {
    case "lit":
      return fmtLit(e.value, e.ty);
    case "var":
      return fmtSlot(slots, e.slot);
    case "move":
      return `move(${fmtSlot(slots, e.slot)})`;
    case "un":
      return `(${e.op}${e.checked ? "!" : ""}${f(e.expr)})`;
    case "bin":
      return `(${f(e.left)} ${e.op}${e.checked ? "!" : ""} ${f(e.right)})`;
    case "cast":
      return `${e.to}${e.checked ? "!" : ""}(${f(e.expr)})`;
    case "math":
      return `math.${e.op}(${e.args.map(f).join(", ")})`;
    case "cond":
      return `(${f(e.cond)} ? ${f(e.then)} : ${f(e.else)})`;
    case "recordLit":
      return `{ ${e.fields.map((fl) => `${fl.name}: ${f(fl.value)}`).join(", ")} }`;
    case "ownedStructCreate":
      return `OwnedStruct.create({ ${e.fields.map((fl) => `${fl.name}: ${f(fl.value)}`).join(", ")} })`;
    case "fieldGet":
      return `${f(e.target)}.${e.field}`;
    case "optionSome":
      return `some<${formatStrictType(e.ty)}>(${f(e.value)})`;
    case "optionNone":
      return `none<${formatStrictType(e.ty)}>`;
    case "optionIsSome":
      return `isSome(${f(e.target)})`;
    case "optionUnwrap":
      return `unwrap(${f(e.target)})`;
    case "resultOk":
      return `ok<${formatStrictType(e.ty)}>(${f(e.value)})`;
    case "resultErr":
      return `err<${formatStrictType(e.ty)}>(${f(e.error)})`;
    case "resultIsOk":
      return `isOk(${f(e.target)})`;
    case "resultUnwrapOk":
      return `unwrapOk(${f(e.target)})`;
    case "resultUnwrapErr":
      return `unwrapErr(${f(e.target)})`;
    case "taggedKind":
      return `kind(${f(e.target)})`;
    case "taggedFieldGet":
      return `${f(e.target)}@${e.tag}.${e.field}`;
    case "vecCreate":
      return `Vec.create<${formatStrictType(e.ty)}>(${f(e.cap)})`;
    case "vecFilled":
      return `Vec.filled<${formatStrictType(e.ty)}>(${f(e.len)}, ${f(e.value)})`;
    case "vecPop":
      return `${f(e.target)}.pop()`;
    case "sliceGet":
      return `${f(e.target)}.get${e.checked ? "!" : ""}(${f(e.index)})`;
    case "borrowSlice":
      return `${f(e.target)}.borrowSlice${e.checked ? "!" : ""}(${f(e.start)}, ${f(e.end)})`;
    case "poolCreate":
      return `Pool.create<${formatStrictType(e.ty)}>(${f(e.cap)})`;
    case "poolInsert":
      return `${f(e.target)}.insert(${f(e.value)})`;
    case "poolGet":
      return `${f(e.target)}.get(${f(e.handle)})`;
    case "poolRemove":
      return `${f(e.target)}.remove(${f(e.handle)})`;
    case "poolHas":
      return `${f(e.target)}.has(${f(e.handle)})`;
    case "arenaCreate":
      return `Arena.create(${f(e.bytes)})`;
    case "arenaAlloc":
      return `${f(e.target)}.alloc(${f(e.len)}, ${f(e.init)})`;
    case "arenaView":
      return `${f(e.target)}.view(${f(e.buf)})`;
    case "containerProp":
      return `${f(e.target)}.${e.prop}`;
    case "call": {
      const args = e.args.map((a) => {
        const prefix = a.mode === "copy" ? "" : `${a.mode}:`;
        const sliceTag = a.asSlice ? "[slice]" : "";
        return `${prefix}${f(a.expr)}${sliceTag}`;
      });
      const t013 =
        e.sliceOverlapGroups && e.sliceOverlapGroups.length > 0
          ? ` [T013:${e.sliceOverlapGroups
              .map((g) => `(${g.map((x) => `${x.mut ? "mut" : "ref"}#${x.argIndex}`).join(",")})`)
              .join(";")}]`
          : "";
      return `call ${e.fn}(${args.join(", ")})${t013}`;
    }
    case "panic":
      return `panic(${JSON.stringify(e.message)})`;
  }
}

function formatIrStmts(
  stmts: readonly IrStmt[],
  slots: ReadonlyMap<IrSlotId, IrSlot>,
  indent: string,
  out: string[],
): void {
  const fe = (e: IrExpr) => formatIrExpr(e, slots);
  const fd = (d: IrDropStmt) =>
    d.k === "drop"
      ? `drop ${fmtSlot(slots, d.slot)} : ${formatStrictType(d.ty)}`
      : `dropField ${fe(d.target)}.${d.field} : ${formatStrictType(d.ty)}`;

  const formatInvariants = (
    invs: readonly IrLoopInvariant[] | undefined,
    invIndent: string,
  ): void => {
    if (!invs || invs.length === 0) return;
    out.push(`${invIndent}invariant:`);
    for (const inv of invs) {
      if (inv.pre && inv.pre.length > 0) {
        formatIrStmts(inv.pre, slots, invIndent + "  ", out);
      }
      out.push(`${invIndent}  invariant(${fe(inv.cond)})`);
    }
  };

  for (const s of stmts) {
    switch (s.k) {
      case "let":
        out.push(
          `${indent}let ${fmtSlot(slots, s.slot)} : ${formatStrictType(s.ty)}${s.init ? ` = ${fe(s.init)}` : ""}`,
        );
        break;
      case "assign":
        out.push(`${indent}${fmtSlot(slots, s.slot)} = ${fe(s.value)}`);
        break;
      case "fieldAssign":
        out.push(`${indent}${fe(s.target)}.${s.field} = ${fe(s.value)}`);
        break;
      case "expr":
        out.push(`${indent}${fe(s.expr)}`);
        break;
      case "vecPush":
        out.push(`${indent}${fe(s.target)}.push(${fe(s.value)})`);
        break;
      case "vecClear":
        out.push(`${indent}${fe(s.target)}.clear()`);
        break;
      case "sliceSet":
        out.push(`${indent}${fe(s.target)}.set${s.checked ? "!" : ""}(${fe(s.index)}, ${fe(s.value)})`);
        break;
      case "sliceFill":
        out.push(`${indent}${fe(s.target)}.fill(${fe(s.value)})`);
        break;
      case "poolSet":
        out.push(`${indent}${fe(s.target)}.set(${fe(s.handle)}, ${fe(s.value)})`);
        break;
      case "arenaReset":
        out.push(`${indent}${fe(s.target)}.reset()`);
        break;
      case "requires":
        out.push(`${indent}requires(${fe(s.cond)})`);
        break;
      case "panic":
        out.push(`${indent}panic(${JSON.stringify(s.message)})`);
        break;
      case "drop":
      case "dropField":
        out.push(`${indent}${fd(s)}`);
        break;
      case "if":
        out.push(`${indent}if (${fe(s.cond)}) {`);
        formatIrStmts(s.then, slots, indent + "  ", out);
        if (s.else) {
          out.push(`${indent}} else {`);
          formatIrStmts(s.else, slots, indent + "  ", out);
        }
        out.push(`${indent}}`);
        break;
      case "while":
        out.push(`${indent}while (${fe(s.cond)}) {`);
        formatInvariants(s.invariants, indent + "  ");
        formatIrStmts(s.body, slots, indent + "  ", out);
        out.push(`${indent}}`);
        break;
      case "doWhile":
        out.push(`${indent}do {`);
        formatInvariants(s.invariants, indent + "  ");
        formatIrStmts(s.body, slots, indent + "  ", out);
        out.push(`${indent}} while (${fe(s.cond)})`);
        break;
      case "for": {
        out.push(`${indent}for {`);
        if (s.init && s.init.length > 0) {
          out.push(`${indent}  init:`);
          formatIrStmts(s.init, slots, indent + "    ", out);
        }
        if (s.cond) out.push(`${indent}  cond: ${fe(s.cond)}`);
        if (s.step && s.step.length > 0) {
          out.push(`${indent}  step:`);
          formatIrStmts(s.step, slots, indent + "    ", out);
        }
        formatInvariants(s.invariants, indent + "  ");
        out.push(`${indent}  body:`);
        formatIrStmts(s.body, slots, indent + "    ", out);
        out.push(`${indent}}`);
        break;
      }
      case "switch":
        out.push(`${indent}switch (${fe(s.disc)}) {`);
        for (const c of s.cases) {
          out.push(c.isDefault ? `${indent}  default:` : `${indent}  case ${c.values.map(fe).join(", ")}:`);
          formatIrStmts(c.body, slots, indent + "    ", out);
          if (c.fallthrough) out.push(`${indent}    [fallthrough]`);
        }
        if (s.default) {
          out.push(`${indent}  default:`);
          formatIrStmts(s.default, slots, indent + "    ", out);
        }
        out.push(`${indent}}`);
        break;
      case "break":
        out.push(
          `${indent}break${s.drops.length > 0 ? ` [${s.drops.map(fd).join("; ")}]` : ""}`,
        );
        break;
      case "continue":
        out.push(
          `${indent}continue${s.drops.length > 0 ? ` [${s.drops.map(fd).join("; ")}]` : ""}`,
        );
        break;
      case "return":
        out.push(
          `${indent}return${s.value ? ` ${fe(s.value)}` : ""}${
            s.drops.length > 0 ? ` [${s.drops.map(fd).join("; ")}]` : ""
          }`,
        );
        break;
    }
  }
}

export function formatIrFn(fn: IrFn): string {
  const slotMap = new Map<IrSlotId, IrSlot>(fn.slots.map((s) => [s.id, s]));
  const params = fn.params
    .map((p) => `%${p.id}:${p.name}: ${formatStrictType(p.ty)}`)
    .join(", ");
  const out: string[] = [];
  out.push(`fn [${fn.layer}] ${fn.name}(${params}) -> ${formatStrictType(fn.ret)} {`);
  if (fn.ownedSlots.length > 0) {
    out.push(
      `  // unwind-drop: ${fn.ownedSlots
        .map((s) => `%${s.id}:${s.name}:${formatStrictType(s.ty)}`)
        .join(", ")}`,
    );
  }
  for (const ens of fn.ensures) {
    out.push(`  ensures (%${ens.resultSlot}) {`);
    formatIrStmts(ens.body, slotMap, "    ", out);
    out.push(`  }`);
  }
  formatIrStmts(fn.body, slotMap, "  ", out);
  out.push("}");
  return out.join("\n");
}

export function formatIrModule(mod: IrModule): string {
  return mod.fns.map(formatIrFn).join("\n\n");
}
