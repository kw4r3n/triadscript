// Stage 3E: `triad build --target=node [--backend=c|wasm] [--mode=lib] [-o <dir>]`
// Emits pure ESM `app.js` (`await load(opts?) -> { exports, createHostCaps, stop }`), static ESM `triad-worker.js`,
// and `native.node` (C backend) or `module.wasm` (Wasm backend).
// Bundles `@triad/core` + local `.ts` files only; leaves external `npm` packages as ESM external imports (Decision 12).
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";
import {
  buildOkResult,
  emitBuildManagedGraph,
  installBuildOutputs,
  prepareBuildContext,
  relativizeIrPaths,
  renderBuiltWorkerBootstrap,
  renderWorkerRuntimeExportLines,
  runWithBuildTempDir,
  stageWasmArtifact,
  type BuildBackend,
  type BuildMode,
  type BuildProjectOptions,
  type BuildProjectResult,
  type BuildTarget,
  type PreparedBuildResult,
} from "./build-common.ts";
import { emitNodeAddonC } from "./emit-c-napi.ts";
import { buildNativeAddon } from "./native.ts";

export {
  emitBuildManagedGraph,
  installBuildOutputs,
  prepareBuildContext,
  relativizeIrPaths,
  type BuildBackend,
  type BuildMode,
  type BuildProjectOptions,
  type BuildProjectResult,
  type BuildTarget,
  type PreparedBuildResult,
};

function resolveSpawnNodeEntry(): string {
  const selfExt = basename(fileURLToPath(import.meta.url)).endsWith(".ts") ? ".ts" : ".js";
  return fileURLToPath(new URL(`./spawn-node${selfExt}`, import.meta.url));
}

/** Builds a TriadScript project for Node.js (`--mode=lib`, `--backend=c|wasm`). */
export async function buildNodeLibrary(opts: BuildProjectOptions): Promise<BuildProjectResult> {
  const backend: BuildBackend = opts.backend ?? "c";
  return await runWithBuildTempDir(
    opts,
    "node",
    backend,
    "triad-build-node-",
    async ({ prep, tmpDir, stageDir, staged }) => {
      const {
        absEntry,
        outDir,
        rootDir,
        graphFiles,
        checked,
        ir,
        hasNative,
        isolateEntryNamesByFile,
        coreEntry,
        coreInternalEntry,
        wasmRtEntry,
      } = prep;
      const spawnNodeEntry = resolveSpawnNodeEntry();

      let wasmSchemaJson = "null";
      if (hasNative && backend === "c") {
        const cSource = emitNodeAddonC(ir, { trackAllocs: !opts.release });
        const irPkgs = [...new Set((ir.cSpecs ?? []).map((s) => s.pkg))];
        const mergedPkgs = [...new Set([...(opts.nativeOptions?.cPackages ?? []), ...irPkgs])];
        const built = buildNativeAddon(cSource, {
          ...opts.nativeOptions,
          ...(mergedPkgs.length > 0 ? { cPackages: mergedPkgs } : {}),
        });
        staged.push({ src: built.path, name: "native.node" });
      } else if (hasNative && backend === "wasm") {
        wasmSchemaJson = stageWasmArtifact(ir, opts, staged);
      }

      const entryRel = emitBuildManagedGraph({
        tmpDir,
        rootDir,
        absEntry,
        graphFiles,
        hostsByFile: checked.hostsByFile,
        strictByFile: checked.strictByFile,
        ir,
        isolateEntryNamesByFile,
        useAsyncLocalStorage: true,
        preserveAsyncCtx: false,
      });
      const appEntryPath = join(tmpDir, "__triad_app_entry.mjs");
      const loadNativeBlock = !hasNative
        ? "  const inst = undefined;\n  const __loadCtx = __createTriadLoadCtx(undefined);"
        : backend === "c"
          ? [
              '  const __addonPath = fileURLToPath(new URL("./native.node", import.meta.url));',
              "  const __addon = createRequire(import.meta.url)(__addonPath);",
              "  const inst = __addon.createInstance({",
              "    trap,",
              "    ...(opts.trapBusPtr ? { trapBusPtr: opts.trapBusPtr } : {}),",
              "    ...(opts.containerIdBase ? { containerIdBase: opts.containerIdBase } : {}),",
              "  });",
              "  const __loadCtx = __createTriadLoadCtx(inst);",
              "  registerActiveNativeInstance(inst);",
            ].join("\n")
          : [
              '  const __wasmBytes = opts.wasmBytes ?? readFileSync(new URL("./module.wasm", import.meta.url));',
              "  const inst = await instantiateWasmModuleAsync(__wasmBytes, __TRIAD_WASM_SCHEMA, {",
              "    trap,",
              "    forceMessagePortRing: Boolean(opts.forceMessagePortRing),",
              "    ...(opts.containerIdBase ? { containerIdBase: opts.containerIdBase } : {}),",
              "  });",
              "  const __loadCtx = __createTriadLoadCtx(inst);",
              "  registerActiveNativeInstance(inst);",
            ].join("\n");

      const appEntrySrc = [
        ...(hasNative && backend === "c"
          ? ['import { createRequire } from "node:module";', 'import { fileURLToPath } from "node:url";']
          : []),
        ...(hasNative && backend === "wasm"
          ? [
              'import { readFileSync } from "node:fs";',
              `import { instantiateWasmModuleAsync } from ${JSON.stringify(wasmRtEntry)};`,
            ]
          : []),
        'import { trap } from "@triad/core";',
        'import { createHostAlloc, getActiveNativeInstance, getIsolateEntryById, registerActiveNativeInstance, runWorkerIsolate, unregisterActiveNativeInstance } from "@triad/core/internal";',
        `import { createNodeSpawnHost } from ${JSON.stringify(spawnNodeEntry)};`,
        'import { __bindUserExports, __clearTriadLoadCtx, __createTriadLoadCtx } from "./__triad_native.mjs";',
        `import * as __userMod from ${JSON.stringify(entryRel)};`,
        "",
        ...(hasNative && backend === "wasm" ? [`const __TRIAD_WASM_SCHEMA = ${wasmSchemaJson};`, ""] : []),
        ...renderWorkerRuntimeExportLines(),
        "",
        "export async function load(opts = {}) {",
        loadNativeBlock,
        '  const workerUrl = opts.workerUrl ?? new URL("./triad-worker.js", import.meta.url).href;',
        "  const spawnHost = createNodeSpawnHost({",
        "    workerUrl,",
        "    getInst: () => inst,",
        '    getTrapBusPtr: () => (inst && typeof inst[Symbol.for("triad.trapBusPtr")] === "bigint" ? inst[Symbol.for("triad.trapBusPtr")] : 0n),',
        '    retainTrapBus: () => (inst && typeof inst[Symbol.for("triad.retainTrapBus")] === "function" ? inst[Symbol.for("triad.retainTrapBus")]() : 0n),',
        '    releaseTrapBus: () => { if (inst && typeof inst[Symbol.for("triad.releaseTrapBus")] === "function") inst[Symbol.for("triad.releaseTrapBus")](); },',
        "    checkNativeTrapBus: () => __loadCtx.checkNative(),",
        "    forceMessagePortRing: Boolean(opts.forceMessagePortRing),",
        "  });",
        "  __loadCtx.checkHost = () => spawnHost.checkTrap();",
        "  const exportsObj = __bindUserExports(__userMod, __loadCtx);",
        "  return {",
        "    exports: exportsObj,",
        "    createHostCaps() {",
        "      return {",
        "        alloc: createHostAlloc(),",
        "        spawn: spawnHost.spawn,",
        ...(backend === "c" ? ["        ffi: { __triadCapability: true, __triadFfi: true },"] : []),
        "      };",
        "    },",
        "    async stop() {",
        "      try {",
        "        await spawnHost.stop();",
        "        spawnHost.checkTrap();",
        "      } finally {",
        "        if (inst) unregisterActiveNativeInstance(inst);",
        "        __clearTriadLoadCtx(__loadCtx);",
        "      }",
        "    },",
        "  };",
        "}",
        "",
      ].join("\n");
      writeFileSync(appEntryPath, appEntrySrc, "utf8");

      const nodeExternalPlugin: Plugin = {
        name: "triad-node-externals",
        setup(build) {
          build.onResolve({ filter: /^[^./]/ }, (args) => {
            if (args.path === "@triad/core") return { path: coreEntry };
            if (args.path === "@triad/core/internal") return { path: coreInternalEntry };
            if (args.path.startsWith("node:")) return { path: args.path, external: true };
            // External npm packages stay external per Decision 12.
            return { path: args.path, external: true };
          });
        },
      };

      const appStagePath = join(stageDir, "app.js");
      await build({
        entryPoints: [appEntryPath],
        bundle: true,
        format: "esm",
        platform: "node",
        target: "es2024",
        minifyWhitespace: true,
        legalComments: "none",
        logLevel: "silent",
        outfile: appStagePath,
        plugins: [nodeExternalPlugin],
      });
      staged.push({ src: appStagePath, name: "app.js" });

      const workerStagePath = join(stageDir, "triad-worker.js");
      writeFileSync(workerStagePath, renderBuiltWorkerBootstrap("node"), "utf8");
      staged.push({ src: workerStagePath, name: "triad-worker.js" });

      const outputs = installBuildOutputs(outDir, staged);
      return buildOkResult(prep, "node", backend, outputs, opts);
    },
  );
}
