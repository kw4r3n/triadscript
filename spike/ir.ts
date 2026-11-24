export type IrLayer = "strict" | "rt";

export type IrNumType = "f32" | "f64" | "i32" | "u32" | "usize";

export type IrType =
  | IrNumType
  | "bool"
  | "void"
  | { readonly k: "vec"; readonly elem: "f32" }
  | { readonly k: "slice"; readonly elem: "f32"; readonly mut: boolean }
  | { readonly k: "alloc" };

export type IrBinOp = "+" | "-" | "*" | "<" | "<=" | ">" | ">=" | "===" | "!==";

export type IrExpr =
  | { readonly k: "lit"; readonly ty: IrNumType | "bool"; readonly value: number | boolean }
  | { readonly k: "var"; readonly ty: IrType; readonly name: string }
  | { readonly k: "bin"; readonly ty: IrType; readonly op: IrBinOp; readonly left: IrExpr; readonly right: IrExpr }
  | { readonly k: "cast"; readonly ty: IrNumType; readonly expr: IrExpr }
  | { readonly k: "vecCreate"; readonly ty: { readonly k: "vec"; readonly elem: "f32" }; readonly cap: IrExpr; readonly line: number; readonly col: number }
  | { readonly k: "sliceGet"; readonly ty: "f32"; readonly target: IrExpr; readonly index: IrExpr; readonly isVec: boolean; readonly line: number; readonly col: number }
  | { readonly k: "len"; readonly ty: "usize"; readonly target: IrExpr; readonly isVec: boolean }
  | { readonly k: "call"; readonly ty: IrType; readonly fn: string; readonly args: readonly IrCallArg[]; readonly line: number; readonly col: number };

export interface IrCallArg {
  readonly expr: IrExpr;
  readonly asSlice: boolean;
}

export type IrStmt =
  | { readonly k: "let"; readonly name: string; readonly ty: IrType; readonly init: IrExpr }
  | { readonly k: "assign"; readonly name: string; readonly ty: IrType; readonly value: IrExpr }
  | { readonly k: "vecPush"; readonly target: string; readonly value: IrExpr; readonly line: number; readonly col: number }
  | { readonly k: "requires"; readonly cond: IrExpr; readonly line: number; readonly col: number }
  | { readonly k: "if"; readonly cond: IrExpr; readonly then: readonly IrStmt[]; readonly else?: readonly IrStmt[] }
  | {
      readonly k: "for";
      readonly varName: string;
      readonly varTy: IrType;
      readonly init: IrExpr;
      readonly cond: IrExpr;
      readonly stepName: string;
      readonly stepOp: "+=" | "-=";
      readonly stepVal: IrExpr;
      readonly body: readonly IrStmt[];
    }
  | { readonly k: "drop"; readonly name: string; readonly ty: IrType }
  | { readonly k: "return"; readonly value?: IrExpr; readonly drops: readonly IrStmt[] };

export interface IrParam {
  readonly name: string;
  readonly ty: IrType;
}

export interface IrFn {
  readonly name: string;
  readonly layer: IrLayer;
  readonly params: readonly IrParam[];
  readonly ret: IrType;
  readonly body: readonly IrStmt[];
  /** All owned locals in this function that must be idempotently dropped on trap unwind. */
  readonly ownedLocals: readonly { readonly name: string; readonly ty: IrType }[];
}

export interface IrModule {
  readonly fns: readonly IrFn[];
}

export function isOwnedIrType(ty: IrType): boolean {
  return typeof ty === "object" && ty.k === "vec";
}

export function isNumIrType(ty: IrType): ty is IrNumType {
  return ty === "f32" || ty === "f64" || ty === "i32" || ty === "u32" || ty === "usize";
}
