export {
  collectCDecls,
  collectImportedCSpecs,
  parseCSpec,
  sanitizeCflags,
  type CConstDecl,
  type CDeclRegistry,
  type CFnDecl,
  type CStructDecl,
  type MergedCSpec,
} from "./cdecl.ts";
export {
  clearHeaderCheckCache,
  pkgConfigCflags,
  pkgConfigExists,
  runHeaderCheck,
  type PtrSizeOfSite,
} from "./headercheck.ts";
export {
  dedupeDiagnostics,
  type Diagnostic,
  type Edit,
  type Fix,
  type Position,
  type Range,
} from "./diagnostics.ts";
export {
  emitCCore,
  emitCCoreBundle,
  registerModuleTypes,
  type EmitCCoreMutateOptions,
  type EmitCCoreOptions,
  type EmittedCCoreBundle,
  type IrMutantSpec,
} from "./emit-c-core.ts";
export { emitNodeAddonC, type EmitNodeAddonOptions } from "./emit-c-napi.ts";
export { emitNativeAppC, type EmitNativeAppOptions } from "./emit-c-native.ts";
export {
  emitWasmBundle,
  type EmitWasmBundleOptions,
  type EmittedWasmBundle,
  type WasmFnParamSchema,
  type WasmFnSchema,
  type WasmHandleClassSchema,
  type WasmHandleKind,
  type WasmLayoutMetaSpec,
  type WasmModuleSchema,
  type WasmRtAudioKernelSchema,
} from "./emit-c-wasm.ts";
export {
  emitGenDesc,
  resolveGenDescFromTypeNode,
  type GenDescResolveResult,
} from "./gendesc.ts";
export type { ForAllCallInfo } from "./contracts.ts";
export {
  CTypeRegistry,
  cFieldName,
  cFnName,
  cLayoutKey,
  cNumType,
  cStringLiteral,
  escapeCIdent,
  type RegisteredLayout,
} from "./emit-c-types.ts";
export {
  emitManagedJs,
  type EmitManagedMutateOptions,
  type EmitManagedMutateTarget,
  type EmitManagedNativeBridge,
  type EmitManagedOptions,
  type EmitManagedResult,
} from "./emit-managed.ts";
export {
  mutateFile,
  type MutantReport,
  type MutantStatus,
  type MutateBaselineFailure,
  type MutateOptions,
  type MutateResult,
  type MutateSkippedTarget,
  type MutateSummary,
  type MutateWitness,
} from "./mutate.ts";
export {
  compareDifferentialBackendRuns,
  createAllocBudgetController,
  runTestFile,
  type AllocBudgetController,
  type BackendTestRun,
  type BackendTestSnapshot,
  type RunTestFileOptions,
  type RunTestFileResult,
  type TestBackend,
} from "./test-runner.ts";
export { DIAGNOSTIC_CATALOG, explainCode, type ExplainEntry, type ExplainExample } from "./explain.ts";
export { MCP_RESOURCES, MCP_TOOLS, serveMcp, type McpOptions } from "./mcp.ts";
export {
  NativeBuildError,
  pruneCacheDir,
  type NativeBuildErrorKind,
} from "./build-cache.ts";
export {
  buildAndLoadNativeAddon,
  buildNativeAddon,
  buildNativeExecutable,
  collectIrNativeBuildOptions,
  ensurePrivateCacheDir,
  loadNativeAddon,
  pkgConfigLibs,
  sanitizeLdflags,
  type BuildNativeOptions,
  type BuildNativeResult,
} from "./native.ts";
export {
  WASM_CFLAGS,
  WASM_LDFLAGS,
  WasmBuildError,
  buildAndLoadWasmModule,
  buildWasmBinary,
  ensureWasmCacheDir,
  loadWasmModule,
  type BuildWasmOptions,
  type BuildWasmResult,
} from "./wasm-build.ts";
export {
  ALLOC_LEAK_SITES_SYMBOL,
  ALLOC_STATS_SYMBOL,
  CHECK_SLICE_OVERLAP_SYMBOL,
  CHECK_TRAP_BUS_SYMBOL,
  CONSUME_OWNED_STRUCT_SYMBOL,
  DISPOSE_IF_OWNED_SYMBOL,
  LIVE_ALLOCS_SYMBOL,
  LIVE_MANAGED_HANDLES_SYMBOL,
  MATERIALIZE_NATIVE_SYMBOL,
  MUT_CONTROL_SYMBOL,
  OWNS_HANDLE_SYMBOL,
  PACK_HANDLE_SYMBOL,
  RECLAIM_RING_TOKEN_SYMBOL,
  RELEASE_TRAP_BUS_SYMBOL,
  RETAIN_TRAP_BUS_SYMBOL,
  RT_KERNEL_SYMBOL,
  SET_ALLOC_BUDGET_SYMBOL,
  TRAP_BUS_PTR_SYMBOL,
  UNPACK_HANDLE_SYMBOL,
  createWasmAddon,
  createWasmAddonAsync,
  instantiateWasmModule,
  instantiateWasmModuleAsync,
  type AllocBudgetPrev,
  type AllocLeakSite,
  type AsyncNativeAddon,
  type CreateWasmAddonOptions,
  type InstantiateWasmOptions,
  type MutControl,
  type MutReachedSnapshot,
  type NativeAddon,
  type NativeInstance,
  type WasmModuleSource,
} from "./wasm-runtime.ts";
export {
  createNodeSpawnHost,
  renderNodeWorkerBootstrapModule,
  type NodeSpawnHost,
  type NodeSpawnHostOptions,
} from "./spawn-node.ts";
export { buildProject } from "./build.ts";
export {
  type BuildBackend,
  type BuildMode,
  type BuildProjectOptions,
  type BuildProjectResult,
  type BuildTarget,
} from "./build-common.ts";
export { buildNodeLibrary } from "./build-node.ts";
export { buildBrowserLibrary } from "./build-browser.ts";
export { buildNativeApp } from "./build-native.ts";
export {
  formatIrFn,
  formatIrModule,
  type IrBinOp,
  type IrCallArg,
  type IrDropStmt,
  type IrEnsures,
  type IrExpr,
  type IrFn,
  type IrLayer,
  type IrLoopInvariant,
  type IrMathOp,
  type IrModule,
  type IrPos,
  type IrRange,
  type IrRtAudioKernel,
  type IrSliceOverlapArg,
  type IrSliceOverlapGroup,
  type IrSlot,
  type IrSlotId,
  type IrStmt,
  type IrSwitchCase,
  type IrUnOp,
} from "./ir.ts";
export {
  detectSolver,
  parseBatchStatuses,
  parseGetValue,
  runSmtBatch,
  shutdownSmt,
  type SmtBatchOptions,
  type SmtCheckResult,
  type SmtQuery,
  type SmtSolverInfo,
  type SmtStatus,
  type SmtValue,
} from "./smt.ts";
export {
  applyProvedChecksToIr,
  collectReleaseProveDiagnostics,
  extractRtTrapSites,
  proveFile,
  proveIrModule,
  type ObligationKind,
  type ObligationStatus,
  type ProveFnResult,
  type ProveIrOptions,
  type ProveObligation,
  type ProveOptions,
  type ProveResult,
  type ProveSkippedFn,
  type ProvedIrChecks,
  type TrapSite,
} from "./prove.ts";
export {
  lowerCheckedProgramToIr,
  lowerFileToIr,
  lowerProgramToIr,
} from "./ir-lower.ts";
export {
  checkFile,
  checkFiles,
  checkFilesWithStrict,
  checkLoadedSourceFileWithStrict,
  type CheckOptions,
  type Layer,
  type OverlayResult,
  type OverlayTiming,
} from "./overlay.ts";
export {
  type CheckedFnBody,
  type ResolvedUserCallTarget,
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
  BUNDLED_CORE_INTERNAL_ENTRY,
  BUNDLED_STD_ENTRY,
  BUNDLED_STD_NODE_ENTRY,
  BUNDLED_STD_NODE_TYPES,
  hasInstalledTriadStd,
  listBundledTriadTypePaths,
  parseBarePackageSpecifier,
  resolveExternalPackageEntry,
  resolvePackageEntryFile,
  resolvePackageTypesEntryFile,
  resolveTriadCoreEntry,
  resolveTriadCoreInternalEntry,
  resolveTriadStdEntry,
  resolveTriadStdNodeEntry,
} from "./pkg-resolve.ts";
export {
  SyntaxKind,
  createTsSession,
  tsFileContainsStrictOrRtDirective,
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
