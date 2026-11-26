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
  checkFile,
  checkFiles,
  checkTriadProject,
  type CheckOptions,
  type Layer,
  type OverlayResult,
  type OverlayTiming,
} from "./overlay.ts";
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
  NodeFlags,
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
export { type TriadCorePrimitive } from "./type-analysis.ts";
export { type VariancePosition, type VarianceViolation } from "./variance.ts";
