// Stage 3E + 5A: `triad build --target=node [--backend=c|wasm] [--mode=lib|app] [-o <dir>]`
// Emits pure ESM `app.js` (`await load(opts?) -> { exports, createHostCaps, stop }`), static ESM `triad-worker.js`,
// and `native.node` (C backend) or `module.wasm` (Wasm backend).
// Bundles `@triad/core`, `@triad/std`, `@triad/std/node`, and local `.ts` files; leaves external `npm` packages as ESM external imports.
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";
import { rangeOfNode } from "./ast-utils.ts";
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
import { dedupeDiagnostics, type Diagnostic, type Range } from "./diagnostics.ts";
import { emitNodeAddonC } from "./emit-c-napi.ts";
import { buildNativeAddon } from "./native.ts";
import {
  SignatureKind,
  SymbolFlags,
  TypeFlags,
  getOwnerSymbol,
  safeRealpath,
  type Signature,
  type TsProjectHost,
  type Type,
} from "./ts-host.ts";
import { getTypeAnalyzer, type TypeAnalyzer } from "./type-analysis.ts";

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

function isCompatibleWithHostCapsFallback(host: TsProjectHost, paramTy: Type): boolean {
  const checker = host.checker;
  if (host.isErrorType(paramTy) || host.isAnyType(paramTy)) return false;
  if ((paramTy.flags & (TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0) return true;
  if (paramTy.isUnionType()) {
    return (paramTy.getTypes() ?? []).some((m) => isCompatibleWithHostCapsFallback(host, m));
  }
  if (paramTy.isIntersectionType()) {
    const members = paramTy.getTypes() ?? [];
    return members.length > 0 && members.every((m) => isCompatibleWithHostCapsFallback(host, m));
  }
  if (!paramTy.isObjectType()) return false;
  if (checker.isArrayType(paramTy) || checker.isTupleType(paramTy)) return false;
  if (
    checker.getSignaturesOfType(paramTy, SignatureKind.Call).length > 0 ||
    checker.getSignaturesOfType(paramTy, SignatureKind.Construct).length > 0 ||
    checker.getIndexInfosOfType(paramTy).length > 0
  ) {
    return false;
  }
  const acceptsUnknownObject = (t: Type): boolean => {
    if ((t.flags & (TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0) return true;
    if (t.isUnionType()) return (t.getTypes() ?? []).some(acceptsUnknownObject);
    if (t.isObjectType() && !checker.isArrayType(t) && !checker.isTupleType(t)) {
      return (
        checker.getPropertiesOfType(t).length === 0 &&
        checker.getIndexInfosOfType(t).length === 0 &&
        checker.getSignaturesOfType(t, SignatureKind.Call).length === 0 &&
        checker.getSignaturesOfType(t, SignatureKind.Construct).length === 0
      );
    }
    return false;
  };
  const acceptsReadonlyStringArray = (t: Type): boolean => {
    if (acceptsUnknownObject(t)) return true;
    if (t.isUnionType()) return (t.getTypes() ?? []).some(acceptsReadonlyStringArray);
    if (t.isTypeReference()) {
      const ownerSym = getOwnerSymbol(t);
      if (ownerSym?.name === "ReadonlyArray" && host.isPureDefaultLibrarySymbol(ownerSym)) {
        const elem = host.getTypeArguments(t)[0];
        return elem !== undefined && host.isAssignableTo(checker.getStringType(), elem);
      }
    }
    return false;
  };
  for (const prop of checker.getPropertiesOfType(paramTy)) {
    const pt = host.getDeclaredSymbolType(prop);
    if (!pt) return false;
    if (prop.name === "alloc" || prop.name === "spawn" || prop.name === "js") {
      if (!acceptsUnknownObject(pt)) return false;
    } else if (prop.name === "ffi") {
      const isOpt =
        (prop.flags & SymbolFlags.Optional) !== 0 ||
        host.isAssignableTo(checker.getUndefinedType(), pt);
      if (!isOpt || !acceptsUnknownObject(pt)) return false;
    } else if (prop.name === "args") {
      if (!acceptsReadonlyStringArray(pt)) return false;
    } else {
      return false;
    }
  }
  return true;
}

function isValidAppMainReturnType(host: TsProjectHost, ta: TypeAnalyzer, retTy: Type): boolean {
  const voidTy = host.checker.getVoidType();
  const numTy = host.checker.getNumberType();
  const checkSyncReturn = (t: Type): boolean => {
    if (host.isErrorType(t) || host.isAnyType(t)) return false;
    if (t.isUnionType()) {
      const members = t.getTypes() ?? [];
      return members.length > 0 && members.every(checkSyncReturn);
    }
    return host.isAssignableTo(t, voidTy) || host.isAssignableTo(t, numTy);
  };
  const checkReturn = (t: Type): boolean => {
    if (host.isErrorType(t) || host.isAnyType(t)) return false;
    if (t.isUnionType()) {
      const members = t.getTypes() ?? [];
      return members.length > 0 && members.every(checkReturn);
    }
    if (t.isTypeReference()) {
      const ownerSym = getOwnerSymbol(t);
      if (ownerSym && ta.isBuiltinPromiseSymbol(ownerSym)) {
        const inner = host.getTypeArguments(t)[0];
        return inner !== undefined && checkSyncReturn(inner);
      }
    }
    return checkSyncReturn(t);
  };
  return checkReturn(retTy);
}

function isValidAppMainSignature(
  host: TsProjectHost,
  ta: TypeAnalyzer,
  sig: Signature,
  hostCapsType: Type | undefined,
): boolean {
  if ((sig.typeParameters?.length ?? 0) > 0) return false;
  const thisParam = sig.getThisParameter();
  if (thisParam) {
    const thisTy = host.getDeclaredSymbolType(thisParam);
    if (
      !thisTy ||
      (!host.isAssignableTo(host.checker.getVoidType(), thisTy) &&
        (thisTy.flags & TypeFlags.Unknown) === 0)
    ) {
      return false;
    }
  }
  const params = sig.getParameters();
  if (params.length > 1) return false;
  if (params.length === 1) {
    if (sig.hasRestParameter) {
      const restDeclTy = host.getDeclaredSymbolType(params[0]!);
      if (restDeclTy && host.checker.isTupleType(restDeclTy)) {
        const tuple = host.getTupleTarget(restDeclTy);
        if (tuple && tuple.fixedLength > 1) return false;
      }
    }
    const param0Ty = host.checker.getParameterType(sig, 0);
    if (!param0Ty || host.isErrorType(param0Ty) || host.isAnyType(param0Ty)) return false;
    if (hostCapsType !== undefined) {
      if (!host.isAssignableTo(hostCapsType, param0Ty)) return false;
    } else if (!isCompatibleWithHostCapsFallback(host, param0Ty)) {
      return false;
    }
  }
  const retTy = host.checker.getReturnTypeOfSignature(sig);
  return retTy !== undefined && isValidAppMainReturnType(host, ta, retTy);
}

function validateNodeAppMain(absEntry: string, host: TsProjectHost): Diagnostic[] {
  const sf = host.getSourceFile(absEntry);
  const canonEntry = safeRealpath(absEntry);
  const defaultRange: Range = { start: { line: 1, col: 1 }, end: { line: 1, col: 1 } };
  if (!sf) return [];

  const modSym = host.getSymbolAtLocation(sf);
  const mainExport = modSym ? host.checker.getMemberInModuleExports(modSym, "main") : undefined;
  const makeDiag = (message: string, range: Range = defaultRange): Diagnostic => ({
    code: "E2014",
    severity: "error",
    message,
    file: canonEntry,
    range,
    data: { target: "node", mode: "app" },
  });

  if (!mainExport) {
    return [makeDiag(`'--mode=app' requires entry file '${basename(absEntry)}' to export a 'main' function`)];
  }

  let anchorRange = defaultRange;
  const anchorNode = mainExport.valueDeclaration?.resolve() ?? mainExport.declarations[0]?.resolve();
  if (anchorNode && anchorNode.getSourceFile() === sf) {
    anchorRange = rangeOfNode(sf, anchorNode);
  }

  const resolvedMain = host.resolveAliased(mainExport);
  if ((resolvedMain.flags & SymbolFlags.Value) === 0) {
    return [
      makeDiag(
        `'main' exported by '${basename(absEntry)}' must be a callable function (found type-only export)`,
        anchorRange,
      ),
    ];
  }

  const mainType = host.getDeclaredSymbolType(mainExport);
  const callSigs = mainType ? host.checker.getSignaturesOfType(mainType, SignatureKind.Call) : [];
  if (callSigs.length === 0) {
    return [
      makeDiag(
        `'main' exported by '${basename(absEntry)}' must be a callable function (found '${mainType ? host.typeToString(mainType) : "unknown"}')`,
        anchorRange,
      ),
    ];
  }

  const ta = getTypeAnalyzer(host);
  const hostCapsType = host.getHostCapsType();
  if (callSigs.some((sig) => isValidAppMainSignature(host, ta, sig, hostCapsType))) {
    return [];
  }

  const actualSigStr = mainType ? host.typeToString(mainType) : "unknown";
  return [
    makeDiag(
      `Exported 'main' in '${basename(absEntry)}' has incompatible signature '${actualSigStr}'; expected 0..1 parameters compatible with HostCaps and return type 'void | number | Promise<void | number>'`,
      anchorRange,
    ),
  ];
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
        stdEntry,
        stdNodeEntry,
        wasmRtEntry,
      } = prep;

      if (isAppMode) {
        const entryHost = checked.hostsByFile.get(absEntry);
        const mainDiags = entryHost ? validateNodeAppMain(absEntry, entryHost) : [];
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
            if (args.path === "@triad/std") return { path: stdEntry };
            if (args.path === "@triad/std/node") return { path: stdNodeEntry };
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
