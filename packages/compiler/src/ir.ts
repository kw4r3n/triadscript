// Stage 2A-3: Production Typed IR for strict ("use owned") and rt ("use rt") layers.
// Pure, AST/tsgo-independent representation consumed by C/Node-API (2B), Wasm (2C), and SMT prove / C mutate (Stage 4).
import { formatStrictType, hasRawPtrStrictType, isFloatNum, type NumType, type StrictType } from "./strict-types.ts";

export type IrLayer = "strict" | "rt";
export type IrSlotId = number;

export interface IrPos {
  readonly line: number;
  readonly col: number;
}

export interface IrRange {
  readonly start: IrPos;
  readonly end: IrPos;
}

/** Shared descriptor for an emitted single-build mutation switch (both C IR and `managed` JS). */
export interface IrMutantSpec {
  readonly id: number;
  readonly fnId: number;
  readonly fn: string;
  readonly sourceName: string;
  readonly file: string;
  readonly op: string;
  readonly range: IrRange;
  readonly isDeleteStmt: boolean;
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
      readonly range?: IrRange;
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
      readonly range?: IrRange;
    }
  | {
      readonly k: "bin";
      readonly ty: StrictType;
      readonly op: IrBinOp;
      readonly left: IrExpr;
      readonly right: IrExpr;
      readonly checked: boolean;
      /** Signed `rem`/`%` only: true when `!(left == MIN && right == -1)` is proved in addition to `right != 0`. */
      readonly noMinDivOverflow?: boolean;
      readonly pos: IrPos;
      readonly range?: IrRange;
    }
  | {
      readonly k: "cast";
      readonly ty: StrictType;
      readonly from: StrictType;
      readonly to: NumType;
      readonly expr: IrExpr;
      readonly checked: boolean;
      readonly saturating?: boolean;
      readonly pos: IrPos;
      readonly range?: IrRange;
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
      readonly range?: IrRange;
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
  | {
      readonly k: "fieldGet";
      readonly ty: StrictType;
      readonly target: IrExpr;
      readonly field: string;
      readonly pos?: IrPos;
    }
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
  | { readonly k: "vecTryPush"; readonly ty: StrictType; readonly target: IrExpr; readonly value: IrExpr }
  | {
      readonly k: "vecSwapRemove";
      readonly ty: StrictType;
      readonly target: IrExpr;
      readonly index: IrExpr;
      readonly checked: boolean;
      readonly pos: IrPos;
      readonly range?: IrRange;
    }
  | {
      readonly k: "sliceGet";
      readonly ty: StrictType;
      readonly target: IrExpr;
      readonly index: IrExpr;
      readonly isVec: boolean;
      readonly checked: boolean;
      readonly pos: IrPos;
      readonly range?: IrRange;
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
      readonly range?: IrRange;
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
  | { readonly k: "poolFirstHandle"; readonly ty: StrictType; readonly target: IrExpr }
  | {
      readonly k: "poolNextHandle";
      readonly ty: StrictType;
      readonly target: IrExpr;
      readonly handle: IrExpr;
      readonly pos: IrPos;
    }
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
  | { readonly k: "arenaMark"; readonly ty: StrictType; readonly target: IrExpr }
  | { readonly k: "ringCreate"; readonly ty: StrictType; readonly cap: IrExpr; readonly pos: IrPos }
  | { readonly k: "ringPush"; readonly ty: StrictType; readonly target: IrExpr; readonly value: IrExpr }
  | { readonly k: "ringPop"; readonly ty: StrictType; readonly target: IrExpr }
  | {
      readonly k: "containerProp";
      readonly ty: StrictType;
      readonly target: IrExpr;
      readonly prop: "length" | "capacity" | "used" | "remaining";
    }
  | {
      readonly k: "call";
      readonly ty: StrictType;
      readonly fn: string;
      readonly args: readonly IrCallArg[];
      readonly sliceOverlapGroups?: readonly IrSliceOverlapGroup[];
      readonly pos: IrPos;
      readonly range?: IrRange;
    }
  | { readonly k: "cConst"; readonly ty: StrictType; readonly cName: string; readonly pos: IrPos }
  | {
      readonly k: "cCall";
      readonly ty: StrictType;
      readonly cName: string;
      readonly paramTypes: readonly StrictType[];
      readonly args: readonly IrExpr[];
      readonly pos: IrPos;
    }
  | {
      readonly k: "cStructLit";
      readonly ty: StrictType;
      readonly fields: readonly {
        readonly name: string;
        readonly fieldTy: StrictType;
        readonly value: IrExpr;
      }[];
    }
  | { readonly k: "cfn"; readonly ty: StrictType; readonly wrapperName: string }
  | { readonly k: "ptrBox"; readonly ty: StrictType; readonly value: IrExpr; readonly pos: IrPos }
  | { readonly k: "ptrNull"; readonly ty: StrictType }
  | { readonly k: "ptrSizeOf"; readonly ty: StrictType; readonly targetTy: StrictType; readonly pos: IrPos }
  | { readonly k: "ptrIsNull"; readonly ty: StrictType; readonly target: IrExpr }
  | { readonly k: "ptrCast"; readonly ty: StrictType; readonly target: IrExpr }
  | { readonly k: "ptrRead"; readonly ty: StrictType; readonly target: IrExpr; readonly pos: IrPos }
  | {
      readonly k: "ptrOffset";
      readonly ty: StrictType;
      readonly target: IrExpr;
      readonly count: IrExpr;
      readonly pos: IrPos;
    }
  | {
      readonly k: "ptrSlice";
      readonly ty: StrictType;
      readonly target: IrExpr;
      readonly len: IrExpr;
      readonly pos: IrPos;
    }
  | { readonly k: "ptrBorrow"; readonly ty: StrictType; readonly target: IrExpr; readonly pos: IrPos }
  | { readonly k: "ptrUnbox"; readonly ty: StrictType; readonly target: IrExpr; readonly pos: IrPos }
  | { readonly k: "bytesLit"; readonly ty: StrictType; readonly text: string }
  | { readonly k: "ptrCstr"; readonly ty: StrictType; readonly text: string }
  | { readonly k: "ptrOfSlice"; readonly ty: StrictType; readonly target: IrExpr; readonly isVec: boolean }
  | { readonly k: "cHandleCreate"; readonly ty: StrictType; readonly ptr: IrExpr }
  | { readonly k: "cHandleGet"; readonly ty: StrictType; readonly target: IrExpr }
  | { readonly k: "resourceBorrow"; readonly ty: StrictType; readonly slot: IrSlotId }
  | { readonly k: "resourceGet"; readonly ty: StrictType; readonly slot: IrSlotId }
  | { readonly k: "resourceTake"; readonly ty: StrictType; readonly slot: IrSlotId }
  | { readonly k: "panic"; readonly ty: StrictType; readonly message: string; readonly pos: IrPos };

export interface IrResourceSlot {
  readonly slot: IrSlotId;
  readonly valTy: StrictType;
  readonly ctxTy?: StrictType;
  readonly cleanupFn: string;
  readonly pos: IrPos;
}

export interface IrCSpecRef {
  readonly spec: string;
  readonly pkg: string;
  readonly header: string;
  readonly kind?: "pkg" | "local";
  readonly pkgs?: readonly string[];
  readonly includeDir?: string;
  readonly sourceFile?: string;
}

export interface IrCfnWrapper {
  readonly irName: string;
  readonly wrapperName: string;
  readonly params: readonly StrictType[];
  readonly ret: StrictType;
  readonly file: string;
}

export interface IrRtAudioKernel {
  readonly id: string;
  readonly irName: string;
  readonly stateTy: StrictType;
  readonly stateByMut: boolean;
}

export type IrDropStmt =
  | { readonly k: "drop"; readonly slot: IrSlotId; readonly ty: StrictType }
  | {
      readonly k: "dropField";
      readonly target: IrExpr;
      readonly field: string;
      readonly ty: StrictType;
    }
  | {
      readonly k: "resourceDrop";
      readonly slot: IrSlotId;
      readonly valTy: StrictType;
      readonly ctxTy?: StrictType;
      readonly cleanupFn: string;
      readonly pos: IrPos;
    };

export interface IrSwitchCase {
  readonly values: readonly IrExpr[];
  readonly body: readonly IrStmt[];
  readonly isDefault?: boolean;
}

export interface IrLoopInvariant {
  readonly pre?: readonly IrStmt[];
  readonly cond: IrExpr;
  readonly checked?: boolean;
  readonly pos: IrPos;
  readonly range?: IrRange;
}

export type IrStmt =
  | IrDropStmt
  | { readonly k: "let"; readonly slot: IrSlotId; readonly ty: StrictType; readonly init?: IrExpr; readonly range?: IrRange; readonly fromContract?: true }
  | { readonly k: "assign"; readonly slot: IrSlotId; readonly ty: StrictType; readonly value: IrExpr; readonly range?: IrRange; readonly fromContract?: true }
  | {
      readonly k: "fieldAssign";
      readonly target: IrExpr;
      readonly field: string;
      readonly ty: StrictType;
      readonly value: IrExpr;
      readonly range?: IrRange;
    }
  | { readonly k: "expr"; readonly expr: IrExpr; readonly range?: IrRange; readonly fromContract?: true }
  | { readonly k: "vecPush"; readonly target: IrExpr; readonly value: IrExpr; readonly pos: IrPos; readonly range?: IrRange }
  | { readonly k: "vecReserve"; readonly target: IrExpr; readonly minCap: IrExpr; readonly pos: IrPos; readonly range?: IrRange }
  | {
      readonly k: "vecExtendFromSlice";
      readonly target: IrExpr;
      readonly src: IrExpr;
      readonly srcIsVec: boolean;
      readonly pos: IrPos;
      readonly range?: IrRange;
    }
  | { readonly k: "vecClear"; readonly target: IrExpr; readonly range?: IrRange }
  | {
      readonly k: "sliceSet";
      readonly target: IrExpr;
      readonly index: IrExpr;
      readonly value: IrExpr;
      readonly isVec: boolean;
      readonly checked: boolean;
      readonly pos: IrPos;
      readonly range?: IrRange;
    }
  | {
      readonly k: "sliceFill";
      readonly target: IrExpr;
      readonly value: IrExpr;
      readonly isVec: boolean;
      readonly range?: IrRange;
    }
  | {
      readonly k: "sliceCopyFrom";
      readonly target: IrExpr;
      readonly src: IrExpr;
      readonly targetIsVec: boolean;
      readonly srcIsVec: boolean;
      readonly checked?: boolean;
      readonly pos: IrPos;
      readonly range?: IrRange;
    }
  | {
      readonly k: "poolSet";
      readonly target: IrExpr;
      readonly handle: IrExpr;
      readonly value: IrExpr;
      readonly pos: IrPos;
      readonly range?: IrRange;
    }
  | { readonly k: "poolClear"; readonly target: IrExpr; readonly range?: IrRange }
  | { readonly k: "arenaReset"; readonly target: IrExpr; readonly range?: IrRange }
  | { readonly k: "arenaRewind"; readonly target: IrExpr; readonly mark: IrExpr; readonly pos: IrPos; readonly range?: IrRange }
  | {
      readonly k: "resourceInit";
      readonly slot: IrSlotId;
      readonly valTy: StrictType;
      readonly value: IrExpr;
      readonly ctxTy?: StrictType;
      readonly ctx?: IrExpr;
    }
  | {
      readonly k: "ptrWrite";
      readonly target: IrExpr;
      readonly value: IrExpr;
      readonly pos: IrPos;
      readonly range?: IrRange;
    }
  | { readonly k: "requires"; readonly cond: IrExpr; readonly checked?: boolean; readonly pos: IrPos; readonly range?: IrRange }
  | {
      readonly k: "if";
      readonly cond: IrExpr;
      readonly then: readonly IrStmt[];
      readonly else?: readonly IrStmt[];
      readonly range?: IrRange;
      readonly fromContract?: true;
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
      readonly condPre?: readonly IrStmt[];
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
    }
  | { readonly k: "break"; readonly drops: readonly IrDropStmt[] }
  | { readonly k: "continue"; readonly drops: readonly IrDropStmt[] }
  | { readonly k: "return"; readonly value?: IrExpr; readonly drops: readonly IrDropStmt[] };

export interface IrEnsures {
  readonly resultSlot: IrSlotId;
  readonly body: readonly IrStmt[];
  readonly checked?: boolean;
  readonly pos: IrPos;
  readonly range?: IrRange;
}

export interface IrFn {
  readonly name: string;
  readonly sourceName: string;
  readonly file: string;
  readonly layer: IrLayer;
  readonly unsafe?: boolean;
  /** True when callable outside IR (exported, called/referenced from managed JS, `cfn`, `rtAudioKernel`, or `Resource` cleanup). */
  readonly externallyCallable?: boolean;
  readonly range?: IrRange;
  readonly params: readonly IrSlot[];
  readonly ret: StrictType;
  readonly slots: readonly IrSlot[];
  /** Every owned slot in this function; backends zero-init on entry and idempotently drop in reverse order on trap unwind. */
  readonly ownedSlots: readonly IrSlot[];
  /** Every `using` Resource slot in this function; backends unwind in static LIFO order interleaved with `ownedSlots`. */
  readonly resourceSlots?: readonly IrResourceSlot[];
  readonly ensures: readonly IrEnsures[];
  /** Exclusive end index in `body` of contiguous leading `requires` and their `fromContract` pre-statements. */
  readonly leadingContractEnd?: number;
  readonly body: readonly IrStmt[];
}

export interface IrModule {
  readonly fns: readonly IrFn[];
  /** Canonical realpath -> (top-level monomorphic strict/rt sourceName -> unique IR name). */
  readonly fileExports: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** Globally unique monoKey -> unique IR name (covers both monomorphic functions and generic instantiations). */
  readonly irNameByKey: ReadonlyMap<string, string>;
  /** Deduplicated referenced C header specs (`c:<pkg>:<header>`) needed by the C backend. */
  readonly cSpecs?: readonly IrCSpecRef[];
  /** Zero-alloc C callback trampolines generated for `cfn(rtFn)` uses. */
  readonly cfnWrappers?: readonly IrCfnWrapper[];
  /** Compiled RT audio callback kernels registered via `rtAudioKernel<S>(render)`. */
  readonly rtAudioKernels?: readonly IrRtAudioKernel[];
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

function formatIrExpr(e: IrExpr, slots: ReadonlyMap<IrSlotId, IrSlot>): string {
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
      return `${e.saturating ? `sat:${e.to}` : e.to}${e.checked ? "!" : ""}(${f(e.expr)})`;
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
    case "vecTryPush":
      return `${f(e.target)}.tryPush(${f(e.value)})`;
    case "vecSwapRemove":
      return `${f(e.target)}.swapRemove${e.checked ? "!" : ""}(${f(e.index)})`;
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
    case "poolFirstHandle":
      return `${f(e.target)}.firstHandle()`;
    case "poolNextHandle":
      return `${f(e.target)}.nextHandle(${f(e.handle)})`;
    case "arenaCreate":
      return `Arena.create(${f(e.bytes)})`;
    case "arenaAlloc":
      return `${f(e.target)}.alloc(${f(e.len)}, ${f(e.init)})`;
    case "arenaView":
      return `${f(e.target)}.view(${f(e.buf)})`;
    case "arenaMark":
      return `${f(e.target)}.mark()`;
    case "ringCreate":
      return `Ring.create(${f(e.cap)})`;
    case "ringPush":
      return `${f(e.target)}.push(${f(e.value)})`;
    case "ringPop":
      return `${f(e.target)}.pop()`;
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
    case "cConst":
      return `cConst(${e.cName})`;
    case "cCall":
      return `cCall ${e.cName}(${e.args.map(f).join(", ")})`;
    case "cStructLit":
      return `CStruct<${formatStrictType(e.ty)}>{ ${e.fields.map((fl) => `${fl.name}: ${f(fl.value)}`).join(", ")} }`;
    case "cfn":
      return `cfn(${e.wrapperName})`;
    case "ptrBox":
      return `Ptr.box<${formatStrictType(e.ty)}>(${f(e.value)})`;
    case "ptrNull":
      return `Ptr.null<${formatStrictType(e.ty)}>()`;
    case "ptrSizeOf":
      return `Ptr.sizeOf<${formatStrictType(e.targetTy)}>()`;
    case "ptrIsNull":
      return `${f(e.target)}.isNull()`;
    case "ptrCast":
      return `${f(e.target)}.cast<${formatStrictType(e.ty)}>()`;
    case "ptrRead":
      return `${f(e.target)}.read()`;
    case "ptrOffset":
      return `${f(e.target)}.offset(${f(e.count)})`;
    case "ptrSlice":
      return `${f(e.target)}.slice(${f(e.len)})`;
    case "ptrBorrow":
      return `${f(e.target)}.borrow()`;
    case "ptrUnbox":
      return `${f(e.target)}.unbox()`;
    case "bytesLit":
      return `bytes(${JSON.stringify(e.text)})`;
    case "ptrCstr":
      return `Ptr.cstr(${JSON.stringify(e.text)})`;
    case "ptrOfSlice":
      return `Ptr.${e.ty.k === "ptr" && e.ty.isConst ? "ofConstSlice" : "ofSlice"}(${f(e.target)})`;
    case "cHandleCreate":
      return `CHandle.create(${f(e.ptr)})`;
    case "cHandleGet":
      return `${f(e.target)}.get()`;
    case "resourceBorrow":
      return `${fmtSlot(slots, e.slot)}.borrow()`;
    case "resourceGet":
      return `${fmtSlot(slots, e.slot)}.get()`;
    case "resourceTake":
      return `${fmtSlot(slots, e.slot)}.take()`;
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
      : d.k === "resourceDrop"
        ? `resourceDrop ${fmtSlot(slots, d.slot)} (${d.cleanupFn})`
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
      case "vecReserve":
        out.push(`${indent}${fe(s.target)}.reserve(${fe(s.minCap)})`);
        break;
      case "vecExtendFromSlice":
        out.push(`${indent}${fe(s.target)}.extendFromSlice(${fe(s.src)})`);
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
      case "sliceCopyFrom":
        out.push(`${indent}${fe(s.target)}.copyFrom(${fe(s.src)})`);
        break;
      case "poolSet":
        out.push(`${indent}${fe(s.target)}.set(${fe(s.handle)}, ${fe(s.value)})`);
        break;
      case "poolClear":
        out.push(`${indent}${fe(s.target)}.clear()`);
        break;
      case "arenaReset":
        out.push(`${indent}${fe(s.target)}.reset()`);
        break;
      case "arenaRewind":
        out.push(`${indent}${fe(s.target)}.rewind(${fe(s.mark)})`);
        break;
      case "resourceInit":
        out.push(
          `${indent}resourceInit ${fmtSlot(slots, s.slot)} = ${fe(s.value)}${s.ctx ? `, ctx=${fe(s.ctx)}` : ""}`,
        );
        break;
      case "ptrWrite":
        out.push(`${indent}${fe(s.target)}.write(${fe(s.value)})`);
        break;
      case "requires":
        out.push(`${indent}requires(${fe(s.cond)})`);
        break;
      case "drop":
      case "dropField":
      case "resourceDrop":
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
        if (s.condPre && s.condPre.length > 0) {
          out.push(`${indent}} condPre {`);
          formatIrStmts(s.condPre, slots, indent + "  ", out);
        }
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

/**
 * Classifies a literal float expression inside a `float -> int` cast:
 * - `{ kind: "int", value }` when exact in the source IEEE-754 float width (`f64` safe int or `f32` `|v| <= 2^24`),
 * - `{ kind: "invalid" }` when finite-fractional or non-finite (guaranteed runtime T003),
 * - `undefined` otherwise (non-literal expression or large integer beyond exact float precision).
 */
export function extractExactFloatLit(
  e: IrExpr,
  fromTy: StrictType,
): { readonly kind: "int"; readonly value: bigint } | { readonly kind: "invalid" } | undefined {
  if (fromTy.k !== "num" || !isFloatNum(fromTy.name)) return undefined;
  let cur: IrExpr = e;
  let neg = false;
  while (cur.k === "un" && (cur.op === "+" || cur.op === "-")) {
    if (cur.op === "-") neg = !neg;
    cur = cur.expr;
  }
  if (cur.k !== "lit" || typeof cur.value !== "number") return undefined;
  const v = neg ? -cur.value : cur.value;
  if (!Number.isFinite(v) || !Number.isInteger(v)) return { kind: "invalid" };
  if (fromTy.name === "f32" ? Math.abs(v) <= 16777216 : Number.isSafeInteger(v)) {
    return { kind: "int", value: BigInt(v) };
  }
  return undefined;
}

export function isManagedCallableFn(fn: IrFn): boolean {
  return (
    !(fn.layer === "rt" && fn.unsafe) &&
    !hasRawPtrStrictType(fn.ret) &&
    fn.params.every((p) => !hasRawPtrStrictType(p.ty))
  );
}
