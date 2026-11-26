export {
  dedupeDiagnostics,
  type Diagnostic,
  type Edit,
  type Fix,
  type Position,
  type Range,
} from "./diagnostics.ts";
export {
  emitManagedJs,
  runTestFile,
  type EmitManagedOptions,
  type EmitManagedResult,
  type RunTestFileOptions,
  type RunTestFileResult,
} from "./emit-managed.ts";
export { explainCode, type ExplainEntry } from "./explain.ts";
export {
  formatIrExpr,
  formatIrFn,
  formatIrModule,
  type IrBinOp,
  type IrCallArg,
  type IrDropStmt,
  type IrEnsures,
  type IrExpr,
  type IrFn,
  type IrLayer,
  type IrMathOp,
  type IrModule,
  type IrPos,
  type IrSliceOverlapArg,
  type IrSliceOverlapGroup,
  type IrSlot,
  type IrSlotId,
  type IrStmt,
  type IrSwitchCase,
  type IrUnOp,
} from "./ir.ts";
export {
  lowerCheckedToIr,
  lowerFileToIr,
  lowerLoadedSourceFileToIr,
} from "./ir-lower.ts";
export {
  checkFile,
  checkFiles,
  checkLoadedSourceFile,
  checkLoadedSourceFileWithStrict,
  checkTriadProject,
  type CheckOptions,
  type Layer,
  type OverlayResult,
  type OverlayTiming,
} from "./overlay.ts";
export {
  type CheckedFnBody,
  type MonoInstantiation,
  type SliceOverlapArg,
  type SliceOverlapGroup,
  type StrictCheckResult,
} from "./strict-check.ts";
export {
  formatStrictType,
  isBorrowStrictType,
  isCopyStrictType,
  isOwnedStrictType,
  type NumType,
  type StrictField,
  type StrictType,
  type TaggedVariant,
} from "./strict-types.ts";
export {
  queryFile,
  queryFiles,
  type QueryField,
  type QueryMethod,
  type QueryOptions,
  type QueryResult,
  type QuerySymbol,
} from "./query.ts";
export {
  BUNDLED_CORE_ENTRY,
  SyntaxKind,
  createTsSession,
  openTsProject,
  resolveTriadCoreEntry,
  type HostTimings,
  type Node,
  type OpenedProjectFiles,
  type SourceFile,
  type TsDiag,
  type TsHostSession,
  type TsProjectHost,
  type TsSymbol,
  type Type,
  type ts,
} from "./ts-host.ts";
