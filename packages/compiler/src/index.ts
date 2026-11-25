export {
  dedupeDiagnostics,
  type Diagnostic,
  type Edit,
  type Fix,
  type Position,
  type Range,
} from "./diagnostics.ts";
export { explainCode, type ExplainEntry } from "./explain.ts";
export {
  checkFile,
  checkFiles,
  checkTriadProject,
  type CheckOptions,
  type OverlayResult,
  type OverlayTiming,
} from "./overlay.ts";
export {
  NodeFlags,
  SyntaxKind,
  createTsSession,
  openTsProject,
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
