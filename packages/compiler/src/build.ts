// Unified dispatcher for `triad build --target=node|browser|native`.
import { buildBrowserLibrary } from "./build-browser.ts";
import type { BuildProjectOptions, BuildProjectResult } from "./build-common.ts";
import { buildNativeApp } from "./build-native.ts";
import { buildNodeLibrary } from "./build-node.ts";

/** Unified entry point for `triad build --target=node|browser|native [--backend=c|wasm] [--mode=lib|app] [-o <dir>]`. */
export async function buildProject(opts: BuildProjectOptions): Promise<BuildProjectResult> {
  if (opts.target === "native") {
    return await buildNativeApp(opts);
  }
  if (opts.target === "browser") {
    return await buildBrowserLibrary(opts);
  }
  return await buildNodeLibrary(opts);
}
