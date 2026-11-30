// Stage 3E + 5A: `triad build --target=node [--backend=c|wasm] [--mode=lib|app] [-o <dir>]`
// Emits pure ESM `app.js` (`await load(opts?) -> { exports, createHostCaps, stop }`), static ESM `triad-worker.js`,
// and `native.node` (C backend) or `module.wasm` (Wasm backend).
// Bundles `@triad/core`, `@triad/std`, `@triad/std/node`, and local `.ts` files; leaves external `npm` packages as ESM external imports.
import { existsSync, writeFileSync } from "node:fs";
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
  validateAppMain,
  type BuildBackend,
  type BuildMode,
  type BuildProjectOptions,
  type BuildProjectResult,
  type BuildTarget,
  type PreparedBuildResult,
} from "./build-common.ts";
import { dedupeDiagnostics, type Diagnostic } from "./diagnostics.ts";
import { emitNodeAddonC } from "./emit-c-napi.ts";
import { buildNativeAddon } from "./native.ts";
import { resolveExternalPackageEntry } from "./ts-host.ts";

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

/** Builds a TriadScript project for Node.js (`--mode=lib|app`, `--backend=c|wasm`). */
export async function buildNodeLibrary(opts: BuildProjectOptions): Promise<BuildProjectResult> {
  const backend: BuildBackend = opts.backend ?? "c";
  const mode: BuildMode = opts.mode ?? "lib";
  const isAppMode = mode === "app";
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

      if (isAppMode) {
        const entryHost = checked.hostsByFile.get(absEntry);
        const mainDiags = entryHost ? validateAppMain(absEntry, entryHost, "node") : [];
        if (mainDiags.length > 0) {
          return {
            diagnostics: dedupeDiagnostics([...prep.diagnostics, ...mainDiags]),
            outDir,
            target: "node",
            backend,
            outputs: [],
          };
        }
      }

      const spawnNodeEntry = resolveSpawnNodeEntry();

      let wasmSchemaJson = "null";
      if (hasNative && backend === "c") {
        const cSource = emitNodeAddonC(ir, { trackAllocs: !opts.release });
        const irPkgs = [...new Set((ir.cSpecs ?? []).map((s) => s.pkg))];
        const mergedPkgs = [...new Set([...(opts.nativeOptions?.cPackages ?? []), ...irPkgs])];
        // Keep C --release at -O2: GCC -O3 regresses t4 grouping (~51ms vs ~40ms) while inline helpers + leaf inlining already deliver the hot-loop gains.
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

      const nodeFsImports: string[] = [];
      if (hasNative && backend === "wasm") nodeFsImports.push("readFileSync");
      if (isAppMode) nodeFsImports.push("realpathSync");

      const nodeUrlImports: string[] = [];
      if ((hasNative && backend === "c") || isAppMode) nodeUrlImports.push("fileURLToPath");

      const appEntrySrc = [
        ...(hasNative && backend === "c" ? ['import { createRequire } from "node:module";'] : []),
        ...(nodeFsImports.length > 0 ? [`import { ${nodeFsImports.join(", ")} } from "node:fs";`] : []),
        ...(nodeUrlImports.length > 0 ? [`import { ${nodeUrlImports.join(", ")} } from "node:url";`] : []),
        ...(isAppMode ? ['import { isMainThread } from "node:worker_threads";'] : []),
        ...(hasNative && backend === "wasm"
          ? [`import { instantiateWasmModuleAsync } from ${JSON.stringify(wasmRtEntry)};`]
          : []),
        `import { ${isAppMode ? "asTrap, " : ""}trap } from "@triad/core";`,
        'import { createHostAlloc, createHostFfi, createHostJs, getActiveNativeInstance, getIsolateEntryById, registerActiveNativeInstance, runWorkerIsolate, unregisterActiveNativeInstance } from "@triad/core/internal";',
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
        "    createHostCaps(args) {",
        "      return {",
        "        alloc: createHostAlloc(),",
        "        spawn: spawnHost.spawn,",
        "        js: createHostJs(),",
        ...(backend === "c" ? ["        ffi: createHostFfi(),"] : []),
        "        args: Object.freeze([...(args ?? [])]),",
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
        ...(isAppMode
          ? [
              "",
              "function __formatAppErr(err) {",
              "  const t = asTrap(err);",
              "  if (t) {",
              '    const posSuffix = t.pos ? ` (${t.pos.file}:${t.pos.line}:${t.pos.col})` : "";',
              "    return `${t.message}${posSuffix}\\n`;",
              "  }",
              "  if (err instanceof Error) return `${err.stack ?? err.message}\\n`;",
              "  return `${String(err)}\\n`;",
              "}",
              "",
              "function __isDirectAppEntry() {",
              "  if (!isMainThread || !process.argv[1]) return false;",
              "  try {",
              "    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));",
              "  } catch {",
              "    return false;",
              "  }",
              "}",
              "",
              "if (__isDirectAppEntry()) {",
              "  const __app = await load();",
              "  try {",
              "    const __rc = await __app.exports.main(__app.createHostCaps(process.argv.slice(2)));",
              '    if (typeof __rc === "number") {',
              "      process.exitCode = Number.isFinite(__rc) ? Math.trunc(__rc) : 1;",
              "    }",
              "  } catch (__err) {",
              "    process.stderr.write(__formatAppErr(__err));",
              "    process.exitCode = 1;",
              "  } finally {",
              "    try {",
              "      await __app.stop();",
              "    } catch (__stopErr) {",
              "      process.stderr.write(__formatAppErr(__stopErr));",
              "      if (process.exitCode === undefined || process.exitCode === 0) {",
              "        process.exitCode = 1;",
              "      }",
              "    }",
              "  }",
              "}",
            ]
          : []),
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
            if (args.path.startsWith("@triad/")) {
              const resolved = resolveExternalPackageEntry(args.path, rootDir, "runtime");
              if (resolved && existsSync(resolved)) return { path: resolved };
            }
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
        ...(isAppMode ? { banner: { js: "#!/usr/bin/env node" } } : {}),
        outfile: appStagePath,
        plugins: [nodeExternalPlugin],
      });
      staged.push({ src: appStagePath, name: "app.js", ...(isAppMode ? { mode: 0o755 } : {}) });

      const workerStagePath = join(stageDir, "triad-worker.js");
      writeFileSync(workerStagePath, renderBuiltWorkerBootstrap("node"), "utf8");
      staged.push({ src: workerStagePath, name: "triad-worker.js" });

      const outputs = installBuildOutputs(outDir, staged);
      return buildOkResult(prep, "node", backend, outputs, opts);
    },
  );
}
