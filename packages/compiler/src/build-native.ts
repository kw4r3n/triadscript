// Standalone native executable builder (`triad build --target=native --mode=app [-o <dir>]`).
// Compiles `strict`/`rt` IR directly via pure C11 (`emit-c-native.ts`) + `buildNativeExecutable` with zero Node.js dependency.
import { resolve } from "node:path";
import {
  buildOkResult,
  installBuildOutputs,
  runWithBuildTempDir,
  type BuildProjectOptions,
  type BuildProjectResult,
} from "./build-common.ts";
import { emitNativeAppC } from "./emit-c-native.ts";
import { buildNativeExecutable, collectIrNativeBuildOptions } from "./native.ts";

/** Builds a standalone native executable for `--target=native --mode=app`. */
export async function buildNativeApp(opts: BuildProjectOptions): Promise<BuildProjectResult> {
  if (opts.backend === "wasm") {
    throw new Error("buildNativeApp: --target=native only supports --backend=c");
  }
  if (opts.mode === "lib") {
    throw new Error("buildNativeApp: --target=native only supports --mode=app");
  }
  return await runWithBuildTempDir(
    { ...opts, mode: "app" },
    "native",
    "c",
    "triad-build-native-",
    async ({ prep, staged }) => {
      const { absEntry, outDir, ir, nativeMainKey } = prep;
      const mainIrName = nativeMainKey ? ir.irNameByKey.get(nativeMainKey) : undefined;
      if (!mainIrName) {
        throw new Error(`buildNativeApp: missing lowered IR export 'main' for '${resolve(absEntry)}'`);
      }

      const cSource = emitNativeAppC(ir, mainIrName, { trackAllocs: !opts.release });
      const built = buildNativeExecutable(
        cSource,
        collectIrNativeBuildOptions(ir, opts.nativeOptions),
      );
      const binName = process.platform === "win32" ? "app.exe" : "app";
      staged.push({ src: built.path, name: binName, mode: 0o755 });
      const outputs = installBuildOutputs(outDir, staged);
      return buildOkResult(prep, "native", "c", outputs, opts);
    },
  );
}
