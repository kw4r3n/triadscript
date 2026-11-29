// Stage 3E: `triad build --target=node [--backend=c|wasm] [--mode=lib] [-o <dir>]`
// Emits pure ESM `app.js` (`await load(opts?) -> { exports, createHostCaps, stop }`), static ESM `triad-worker.js`,
// and `native.node` (C backend) or `module.wasm` (Wasm backend).
// Bundles `@triad/core` + local `.ts` files only; leaves external `npm` packages as ESM external imports (Decision 12).
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";
import { dedupeDiagnostics, type Diagnostic } from "./diagnostics.ts";
import { emitNodeAddonC } from "./emit-c-napi.ts";
import { emitWasmBundle } from "./emit-c-wasm.ts";
import { emitManagedJs } from "./emit-managed.ts";
import type { IrModule } from "./ir.ts";
import { lowerCheckedProgramToIr } from "./ir-lower.ts";
import { buildNativeAddon, type BuildNativeOptions } from "./native.ts";
import { checkFilesWithStrict } from "./overlay.ts";
import {
  applyProvedChecksToIr,
  collectReleaseProveDiagnostics,
  proveIrModule,
  type ProveResult,
} from "./prove.ts";
import {
  collectE4009Diagnostics,
  collectIsolateEntryNamesByFile,
  collectLocalTsGraph,
  resolveLocalSpecifier,
  resolveWasmRuntimeEntry,
} from "./test-runner.ts";
import {
  createTsSession,
  resolveTriadCoreEntry,
  resolveTriadCoreInternalEntry,
  safeRealpath,
  type TsHostSession,
} from "./ts-host.ts";
import { buildWasmBinary, type BuildWasmOptions } from "./wasm-build.ts";

export type BuildTarget = "node" | "browser";
export type BuildBackend = "c" | "wasm";
export type BuildMode = "lib";

export interface BuildProjectOptions {
  readonly entryFile: string;
  readonly outDir: string;
  readonly target: BuildTarget;
  readonly backend?: BuildBackend;
  readonly mode?: BuildMode;
  readonly release?: boolean;
  readonly strict?: boolean;
  readonly proveCache?: boolean;
  readonly proveCacheFile?: string;
  readonly proveTimeoutMs?: number;
  readonly session?: TsHostSession;
  readonly tsconfigPath?: string;
  readonly nativeOptions?: BuildNativeOptions;
  readonly wasmOptions?: BuildWasmOptions;
}

export interface BuildProjectResult {
  readonly diagnostics: Diagnostic[];
  readonly outDir: string;
  readonly target: BuildTarget;
  readonly backend: BuildBackend;
  readonly outputs: readonly string[];
  readonly release?: boolean;
  readonly provedEliminated?: number;
  readonly proveResult?: ProveResult;
}

function toPosixRelPath(rootDir: string, filePath: string): string {
  const rel = relative(safeRealpath(rootDir), safeRealpath(filePath)).split(sep).join("/");
  if (!rel || rel.startsWith("../") || rel.startsWith("/")) {
    return basename(filePath);
  }
  return rel;
}

/** Replaces absolute host paths in `IrModule` (`IrFn.file`, `IrPos.file`, `IrCfnWrapper.file`) with relative POSIX paths. */
export function relativizeIrPaths(ir: IrModule, rootDir: string): IrModule {
  const seen = new WeakMap<object, unknown>();
  const mapPath = (p: string): string => (p && (p.startsWith("/") || p.includes(sep)) ? toPosixRelPath(rootDir, p) : p);
  const clone = (val: unknown): unknown => {
    if (val === null || val === undefined || typeof val !== "object") return val;
    if (val instanceof Map || val instanceof Set) return val;
    const hit = seen.get(val);
    if (hit !== undefined) return hit;
    if (Array.isArray(val)) {
      const arr: unknown[] = [];
      seen.set(val, arr);
      for (const el of val) arr.push(clone(el));
      return arr;
    }
    const out: Record<string, unknown> = {};
    seen.set(val, out);
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (k === "file" && typeof v === "string") {
        out[k] = mapPath(v);
      } else {
        out[k] = clone(v);
      }
    }
    return out;
  };
  return {
    ...ir,
    fns: clone(ir.fns) as IrModule["fns"],
    ...(ir.cfnWrappers ? { cfnWrappers: clone(ir.cfnWrappers) as NonNullable<IrModule["cfnWrappers"]> } : {}),
  };
}

/** Renders the lazy native/Wasm bridge module bundled into `app.js` (shared by Node and Browser builds). */
function renderBuildNativeBridge(opts?: { readonly useAsyncLocalStorage?: boolean }): string {
  const useAls = Boolean(opts?.useAsyncLocalStorage);
  return [
    "const __activeCtxs = [];",
    ...(useAls
      ? [
          'import { AsyncLocalStorage } from "node:async_hooks";',
          "const __als = new AsyncLocalStorage();",
          "function __curCtx() {",
          "  const s = __als.getStore();",
          "  if (s) return s;",
          "  return __activeCtxs.length > 0 ? __activeCtxs[__activeCtxs.length - 1] : null;",
          "}",
          "export function __runWithTriadCtx(ctx, fn) { return __als.run(ctx, fn); }",
          "export function captureCtx() { return __curCtx(); }",
          "export function resumeCtx(_ctx) {}",
        ]
      : [
          "const __ctxStack = [];",
          "let __resumedCtx = null;",
          "function __curCtx() {",
          "  if (__ctxStack.length > 0) return __ctxStack[__ctxStack.length - 1];",
          "  if (__resumedCtx) return __resumedCtx;",
          "  return __activeCtxs.length > 0 ? __activeCtxs[__activeCtxs.length - 1] : null;",
          "}",
          "export function __runWithTriadCtx(ctx, fn) {",
          "  const prev = __resumedCtx;",
          "  __ctxStack.push(ctx);",
          "  __resumedCtx = ctx;",
          "  try { return fn(); } finally {",
          "    __ctxStack.pop();",
          "    if (prev && __activeCtxs.includes(prev)) __resumedCtx = prev;",
          "  }",
          "}",
          "export function captureCtx() { return __curCtx(); }",
          "export function resumeCtx(ctx) { if (ctx) __resumedCtx = ctx; }",
        ]),
    'const __RT_KERNEL_ID_SYM = Symbol.for("triad.rtKernelId");',
    "",
    "export function __createTriadLoadCtx(realInst) {",
    '  const checkNative = realInst && typeof realInst[Symbol.for("triad.checkTrapBus")] === "function"',
    '    ? realInst[Symbol.for("triad.checkTrapBus")]',
    "    : () => {};",
    "  const ctx = { inst: realInst, checkNative, checkHost: null };",
    "  __activeCtxs.push(ctx);",
    ...(useAls ? [] : ["  __resumedCtx = ctx;"]),
    "  return ctx;",
    "}",
    "export function __clearTriadLoadCtx(ctx) {",
    "  if (!ctx) return;",
    "  const idx = __activeCtxs.lastIndexOf(ctx);",
    "  if (idx >= 0) __activeCtxs.splice(idx, 1);",
    ...(useAls ? [] : ["  if (__resumedCtx === ctx) __resumedCtx = null;"]),
    "}",
    "export function __bindUserExports(mod, ctx) {",
    "  const out = {};",
    "  for (const k of Object.keys(mod)) {",
    '    if (k.startsWith("__triad_iso_")) continue;',
    "    const v = mod[k];",
    '    if (typeof v === "function") {',
    "      out[k] = new Proxy(v, {",
    "        apply(target, thisArg, argArray) {",
    "          return __runWithTriadCtx(ctx, () => Reflect.apply(target, thisArg, argArray));",
    "        },",
    "        construct(target, argArray, newTarget) {",
    "          return __runWithTriadCtx(ctx, () => Reflect.construct(target, argArray, newTarget));",
    "        },",
    "      });",
    '    } else if (v && typeof v === "object" && typeof v[__RT_KERNEL_ID_SYM] === "string") {',
    "      const kid = v[__RT_KERNEL_ID_SYM];",
    "      out[k] = {",
    "        id: kid,",
    "        [__RT_KERNEL_ID_SYM]: kid,",
    '        get renderCAddr() { return ctx.inst[Symbol.for("triad.rtKernel")](kid).renderCAddr; },',
    '        init(state) { return ctx.inst[Symbol.for("triad.rtKernel")](kid).init(state); },',
    '        render(box, outBuf, frames) { return ctx.inst[Symbol.for("triad.rtKernel")](kid).render(box, outBuf, frames); },',
    '        free(box) { return ctx.inst[Symbol.for("triad.rtKernel")](kid).free(box); },',
    "      };",
    "    } else {",
    "      out[k] = v;",
    "    }",
    "  }",
    "  return out;",
    "}",
    "export function __getTriadInstance() {",
    "  const c = __curCtx();",
    '  if (!c || !c.inst) throw new Error("TriadScript library not initialized: call await load() first");',
    "  return c.inst;",
    "}",
    "export function __getTriadInstanceOrNull() { const c = __curCtx(); return c ? c.inst : null; }",
    "export function checkNativeTrapBus() { const c = __curCtx(); if (c) c.checkNative(); }",
    "export function checkTrapBus() { const c = __curCtx(); if (c) { if (c.checkHost) c.checkHost(); else c.checkNative(); } }",
    "export function afterAwait(v, ctx) { if (ctx) resumeCtx(ctx); checkTrapBus(); return v; }",
    "export function run(fn, ...args) { return fn(...args); }",
    "export const inst = new Proxy({}, {",
    "  get(_t, prop) { return __getTriadInstance()[prop]; },",
    "});",
    "export function checkSliceOverlap(a, b, f, l, c) {",
    '  return __getTriadInstance()[Symbol.for("triad.checkSliceOverlap")](a, b, f, l, c);',
    "}",
    "export function consumeOwnedStruct(h) {",
    '  return __getTriadInstance()[Symbol.for("triad.consumeOwnedStruct")](h);',
    "}",
    "export function rtKernel(id) {",
    "  return {",
    "    id,",
    "    [__RT_KERNEL_ID_SYM]: id,",
    '    get renderCAddr() { return __getTriadInstance()[Symbol.for("triad.rtKernel")](id).renderCAddr; },',
    '    init(state) { return __getTriadInstance()[Symbol.for("triad.rtKernel")](id).init(state); },',
    '    render(box, out, frames) { return __getTriadInstance()[Symbol.for("triad.rtKernel")](id).render(box, out, frames); },',
    '    free(box) { return __getTriadInstance()[Symbol.for("triad.rtKernel")](id).free(box); },',
    "  };",
    "}",
    "",
  ].join("\n");
}

/**
 * Emits `__triad_native.mjs` and all managed `.mjs` modules in `graphFiles` into `tmpDir`,
 * returning the relative ESM specifier for `absEntry` (shared by Node and Browser builds).
 */
export function emitBuildManagedGraph(params: {
  readonly tmpDir: string;
  readonly rootDir: string;
  readonly absEntry: string;
  readonly graphFiles: readonly string[];
  readonly hostsByFile: ReadonlyMap<string, import("./ts-host.ts").TsProjectHost>;
  readonly strictByFile: ReadonlyMap<string, import("./strict-context.ts").StrictCheckResult>;
  readonly ir: IrModule;
  readonly isolateEntryNamesByFile: ReadonlyMap<string, ReadonlySet<string>>;
  readonly useAsyncLocalStorage: boolean;
  readonly preserveAsyncCtx: boolean;
}): string {
  const {
    tmpDir,
    rootDir,
    absEntry,
    graphFiles,
    hostsByFile,
    strictByFile,
    ir,
    isolateEntryNamesByFile,
    useAsyncLocalStorage,
    preserveAsyncCtx,
  } = params;
  const nativeBridgePath = join(tmpDir, "__triad_native.mjs");
  writeFileSync(nativeBridgePath, renderBuildNativeBridge({ useAsyncLocalStorage }), "utf8");

  const outPathByFile = new Map<string, string>();
  const relSpecByFile = new Map<string, string>();
  const canonicalToGraph = new Map<string, string>();
  for (let i = 0; i < graphFiles.length; i++) {
    const f = graphFiles[i]!;
    const stem = basename(f, ".ts").replace(/[^a-zA-Z0-9._-]/g, "_");
    const name = `m${i}_${stem}.mjs`;
    outPathByFile.set(f, join(tmpDir, name));
    relSpecByFile.set(f, `./${name}`);
    canonicalToGraph.set(safeRealpath(f), f);
  }

  for (let fi = 0; fi < graphFiles.length; fi++) {
    const f = graphFiles[fi]!;
    const absF = resolve(f);
    const host = hostsByFile.get(absF)!;
    const strict = strictByFile.get(absF);
    const realF = safeRealpath(absF);
    const fileIsoNames = isolateEntryNamesByFile.get(realF);
    const emitted = emitManagedJs(host, absF, {
      includeTests: false,
      displayFile: toPosixRelPath(rootDir, absF),
      coreSpecifier: "@triad/core",
      coreInternalSpecifier: "@triad/core/internal",
      sourcemap: false,
      ...(fileIsoNames && fileIsoNames.size > 0
        ? { isolateEntryNames: fileIsoNames, isolatePrefix: `m${fi}_` }
        : {}),
      native: {
        specifier: "./__triad_native.mjs",
        ir,
        ...(strict ? { strict } : {}),
        checkTrapBus: true,
        preserveAsyncCtx,
      },
      resolveImport(spec, fromFile) {
        if (spec === "@triad/core") return "@triad/core";
        if (spec === "@triad/core/internal") return "@triad/core/internal";
        const local = resolveLocalSpecifier(spec, fromFile);
        if (local) {
          if (local.kind === "local-ts") {
            const targetGraphFile = canonicalToGraph.get(local.path) ?? resolve(local.path);
            return relSpecByFile.get(targetGraphFile);
          }
          return local.path;
        }
        return spec;
      },
    });
    writeFileSync(outPathByFile.get(f)!, emitted.code, "utf8");
  }

  return relSpecByFile.get(absEntry)!;
}

function resolveSpawnNodeEntry(): string {
  const selfExt = basename(fileURLToPath(import.meta.url)).endsWith(".ts") ? ".ts" : ".js";
  return fileURLToPath(new URL(`./spawn-node${selfExt}`, import.meta.url));
}

export type PreparedBuildResult =
  | { readonly kind: "early"; readonly result: BuildProjectResult }
  | {
      readonly kind: "ready";
      readonly absEntry: string;
      readonly outDir: string;
      readonly rootDir: string;
      readonly graphFiles: readonly string[];
      readonly checked: ReturnType<typeof checkFilesWithStrict>;
      readonly diagnostics: Diagnostic[];
      readonly ir: IrModule;
      readonly hasNative: boolean;
      readonly isolateEntryNamesByFile: ReadonlyMap<string, ReadonlySet<string>>;
      readonly coreEntry: string;
      readonly coreInternalEntry: string;
      readonly wasmRtEntry: string;
      readonly provedEliminated: number | undefined;
      readonly proveResult: ProveResult | undefined;
    };

/** Shared check, E4009, IR lowering, optional release SMT prove, and path canonicalization for Node & Browser builds. */
export async function prepareBuildContext(
  opts: BuildProjectOptions,
  session: TsHostSession,
  target: BuildTarget,
  backend: BuildBackend,
): Promise<PreparedBuildResult> {
  const absEntry = resolve(opts.entryFile);
  const outDir = resolve(opts.outDir);
  const graphFiles = collectLocalTsGraph(absEntry, session, opts.tsconfigPath);
  const checked = checkFilesWithStrict(graphFiles, {
    session,
    ...(opts.tsconfigPath ? { tsconfigPath: opts.tsconfigPath } : {}),
  });
  const diagnostics = dedupeDiagnostics(checked.diagnostics);
  if (diagnostics.some((d) => d.severity === "error")) {
    return { kind: "early", result: { diagnostics, outDir, target, backend, outputs: [] } };
  }

  if (backend === "wasm") {
    const e4009 = collectE4009Diagnostics(
      graphFiles,
      checked.hostsByFile,
      checked.strictByFile,
      target === "browser" ? "--target=browser" : "--backend=wasm",
    );
    if (e4009.length > 0) {
      return {
        kind: "early",
        result: {
          diagnostics: dedupeDiagnostics([...diagnostics, ...e4009]),
          outDir,
          target,
          backend,
          outputs: [],
        },
      };
    }
  }

  const irEntries = graphFiles.map((f) => {
    const absF = resolve(f);
    return {
      host: checked.hostsByFile.get(absF)!,
      strict: checked.strictByFile.get(absF)!,
    };
  });
  const rawIr = lowerCheckedProgramToIr(irEntries);
  const rootDir = dirname(safeRealpath(absEntry));
  let activeIr = rawIr;
  let provedEliminated: number | undefined;
  let proveResult: ProveResult | undefined;
  if (opts.release) {
    proveResult = await proveIrModule(rawIr, {
      cache: opts.proveCache !== false,
      ...(opts.proveCacheFile !== undefined ? { cacheFile: opts.proveCacheFile } : {}),
      ...(opts.proveTimeoutMs !== undefined ? { timeoutMs: opts.proveTimeoutMs } : {}),
    });
    const releaseDiags = collectReleaseProveDiagnostics(proveResult, Boolean(opts.strict));
    if (releaseDiags.length > 0) {
      return {
        kind: "early",
        result: {
          diagnostics: dedupeDiagnostics([...diagnostics, ...releaseDiags]),
          outDir,
          target,
          backend,
          outputs: [],
          release: true,
          provedEliminated: 0,
          proveResult,
        },
      };
    }
    const applied = applyProvedChecksToIr(rawIr, proveResult.proved);
    activeIr = applied.ir;
    provedEliminated = applied.eliminated;
  }

  const ir = relativizeIrPaths(activeIr, rootDir);
  return {
    kind: "ready",
    absEntry,
    outDir,
    rootDir,
    graphFiles,
    checked,
    diagnostics,
    ir,
    hasNative: ir.fns.length > 0,
    isolateEntryNamesByFile: collectIsolateEntryNamesByFile(graphFiles, checked.strictByFile),
    coreEntry: resolveTriadCoreEntry(rootDir),
    coreInternalEntry: resolveTriadCoreInternalEntry(rootDir),
    wasmRtEntry: resolveWasmRuntimeEntry(),
    provedEliminated,
    proveResult,
  };
}

/** Copies staged build outputs into `outDir` only after all build & cleanliness checks pass; cleans up partial writes on copy failure. */
export function installBuildOutputs(
  outDir: string,
  staged: readonly { readonly src: string; readonly name: string }[],
): string[] {
  mkdirSync(outDir, { recursive: true });
  const outputs: string[] = [];
  try {
    for (const item of staged) {
      const dest = join(outDir, item.name);
      copyFileSync(item.src, dest);
      outputs.push(dest);
    }
    return outputs;
  } catch (err) {
    for (const p of outputs) {
      rmSync(p, { force: true });
    }
    throw err;
  }
}

/** Builds a TriadScript project for Node.js (`--mode=lib`, `--backend=c|wasm`). */
export async function buildNodeLibrary(opts: BuildProjectOptions): Promise<BuildProjectResult> {
  const backend: BuildBackend = opts.backend ?? "c";
  const ownSession = opts.session === undefined;
  const session = opts.session ?? createTsSession();

  try {
    const prep = await prepareBuildContext(opts, session, "node", backend);
    if (prep.kind === "early") return prep.result;
    const {
      absEntry,
      outDir,
      rootDir,
      graphFiles,
      checked,
      diagnostics,
      ir,
      hasNative,
      isolateEntryNamesByFile,
      coreEntry,
      coreInternalEntry,
      wasmRtEntry,
      provedEliminated,
      proveResult,
    } = prep;
    const spawnNodeEntry = resolveSpawnNodeEntry();

    const tmpDir = mkdtempSync(join(tmpdir(), "triad-build-node-"));
    try {
      const stageDir = join(tmpDir, "stage");
      mkdirSync(stageDir, { recursive: true });
      const staged: { readonly src: string; readonly name: string }[] = [];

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
        const wasmBundle = emitWasmBundle(ir, { trackAllocs: !opts.release });
        const built = buildWasmBinary(wasmBundle.code, opts.wasmOptions);
        staged.push({ src: built.path, name: "module.wasm" });
        wasmSchemaJson = JSON.stringify(wasmBundle.schema);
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
        'import { asTrap, trap } from "@triad/core";',
        'import { createHostAlloc, createMessagePortTriadPort, getActiveNativeInstance, getIsolateEntryById, reclaimTransferTokens, registerActiveNativeInstance, unregisterActiveNativeInstance, unpackTransferMessage } from "@triad/core/internal";',
        `import { createNodeSpawnHost } from ${JSON.stringify(spawnNodeEntry)};`,
        'import { __bindUserExports, __clearTriadLoadCtx, __createTriadLoadCtx } from "./__triad_native.mjs";',
        `import * as __userMod from ${JSON.stringify(entryRel)};`,
        "",
        ...(hasNative && backend === "wasm" ? [`const __TRIAD_WASM_SCHEMA = ${wasmSchemaJson};`, ""] : []),
        "export const __triadWorkerRuntime = {",
        "  asTrap,",
        "  createHostAlloc,",
        "  createMessagePortTriadPort,",
        "  getActiveNativeInstance,",
        "  getIsolateEntryById,",
        "  reclaimTransferTokens,",
        "  unregisterActiveNativeInstance,",
        "  unpackTransferMessage,",
        "};",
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
      const workerSrc = [
        'import { threadId, workerData, parentPort } from "node:worker_threads";',
        'import { load, __triadWorkerRuntime } from "./app.js";',
        "",
        "const { asTrap, createHostAlloc, createMessagePortTriadPort, getActiveNativeInstance, getIsolateEntryById, reclaimTransferTokens, unpackTransferMessage } = __triadWorkerRuntime;",
        "const __containerIdBase = (((((threadId > 0 ? threadId : 1) - 1) % 4095) + 1) << 20) >>> 0;",
        "",
        "async function runIsolate() {",
        "  let loaded = null;",
        "  let port = null;",
        "  let argsUnpacked = false;",
        "  let checkTrapBus = () => {};",
        "  try {",
        "    loaded = await load({",
        "      trapBusPtr: workerData.trapBusPtr ?? 0n,",
        "      forceMessagePortRing: Boolean(workerData.forceMessagePortRing),",
        "      containerIdBase: __containerIdBase,",
        "    });",
        "    const fn = getIsolateEntryById(workerData.entryId);",
        '    if (typeof fn !== "function") {',
        '      throw new Error(`Triad isolate entry not found: ${workerData.entryId}`);',
        "    }",
        "    const getInst = () => getActiveNativeInstance();",
        "    const inst = getInst();",
        '    const rawCheck = inst && typeof inst[Symbol.for("triad.checkTrapBus")] === "function" ? inst[Symbol.for("triad.checkTrapBus")] : null;',
        "    if (rawCheck) checkTrapBus = () => rawCheck();",
        "    port = createMessagePortTriadPort(workerData.childPort, { getInst, checkTrapBus });",
        "    parentPort?.postMessage({ __triadArgsClaimed: true });",
        "    const unpackedArgs = unpackTransferMessage(workerData.args, getInst(), (tok) =>",
        "      createMessagePortTriadPort(tok.port, { getInst, checkTrapBus, ...(tok.trapId !== undefined ? { trapId: tok.trapId } : {}) }),",
        "    );",
        "    argsUnpacked = true;",
        "    if (workerData.withAlloc) {",
        "      await fn(port, createHostAlloc(), ...unpackedArgs);",
        "    } else {",
        "      await fn(port, ...unpackedArgs);",
        "    }",
        "    checkTrapBus();",
        "    port.close();",
        "    if (loaded) { const l = loaded; loaded = null; await l.stop(); }",
        "    parentPort?.postMessage({ __triadDone: true });",
        "  } catch (err) {",
        "    let reclaimMeta = {};",
        "    if (!argsUnpacked) {",
        "      const reclaimInst = getActiveNativeInstance();",
        "      try { reclaimTransferTokens(workerData.args, reclaimInst); } catch {}",
        "      reclaimMeta = reclaimInst ? { __triadArgsClaimed: true } : { __triadChildReclaimedNonC: true };",
        "    }",
        "    if (loaded) { const l = loaded; loaded = null; try { await l.stop(); } catch {} }",
        "    if (!port && workerData.childPort) {",
        "      port = createMessagePortTriadPort(workerData.childPort);",
        "    }",
        "    const t = asTrap(err);",
        "    if (t) {",
        "      port?.closeWithTrap(t);",
        "      parentPort?.postMessage({",
        "        ...reclaimMeta,",
        "        __triadTrap: { code: t.code, message: t.message, ...(t.pos ? { pos: t.pos } : {}) },",
        "      });",
        "    } else {",
        "      const e = err instanceof Error ? err : new Error(String(err));",
        "      port?.closeWithError(e);",
        "      parentPort?.postMessage({ ...reclaimMeta, __triadError: { name: e.name, message: e.message } });",
        "    }",
        "  }",
        "}",
        "",
        "void runIsolate();",
        "",
      ].join("\n");
      writeFileSync(workerStagePath, workerSrc, "utf8");
      staged.push({ src: workerStagePath, name: "triad-worker.js" });

      const outputs = installBuildOutputs(outDir, staged);
      return {
        diagnostics,
        outDir,
        target: "node",
        backend,
        outputs,
        ...(opts.release ? { release: true, provedEliminated: provedEliminated ?? 0, ...(proveResult ? { proveResult } : {}) } : {}),
      };
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    if (ownSession) session.close();
  }
}
