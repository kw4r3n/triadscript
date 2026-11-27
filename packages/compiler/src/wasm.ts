// Backwards-compatible barrel re-exporting Wasm build (`wasm-build.ts`) and Browser/AudioWorklet host runtime (`wasm-runtime.ts`).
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
  createWasmAddon,
  instantiateWasmModule,
  type CreateWasmAddonOptions,
  type InstantiateWasmOptions,
  type WasmModuleSource,
} from "./wasm-runtime.ts";
