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
  CONSUME_OWNED_STRUCT_SYMBOL,
  PACK_HANDLE_SYMBOL,
  RECLAIM_RING_TOKEN_SYMBOL,
  RT_KERNEL_SYMBOL,
  UNPACK_HANDLE_SYMBOL,
  createWasmAddon,
  createWasmAddonAsync,
  instantiateWasmModule,
  instantiateWasmModuleAsync,
  type AsyncNativeAddon,
  type CreateWasmAddonOptions,
  type InstantiateWasmOptions,
  type WasmModuleSource,
} from "./wasm-runtime.ts";
