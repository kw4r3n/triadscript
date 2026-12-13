// Shared build preparation, IR path relativization, native/Wasm bridge synthesis,
// managed graph emission, and staged output installation for Node & Browser targets.
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { renameFileAtomicWinSafe } from "@kw4r3n/triad-core/internal/native-build";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { rangeOfNode } from "./ast-utils.ts";
import { dedupeDiagnostics, type Diagnostic, type Range } from "./diagnostics.ts";
import { emitWasmBundle } from "./emit-c-wasm.ts";
import { emitManagedJs } from "./emit-managed.ts";
import { resolveCompilerSiblingEntry } from "./exec-bridge.ts";
import type { IrModule } from "./ir.ts";
import { lowerCheckedProgramToIr } from "./ir-lower.ts";
import type { BuildNativeOptions } from "./native.ts";
import { checkFilesWithStrict } from "./overlay.ts";
import {
  collectE4009Diagnostics,
  collectIsolateEntryNamesByFile,
  collectLocalTsGraphs,
  resolveLocalSpecifier,
} from "./project-graph.ts";
import {
  applyProvedChecksToIr,
  collectReleaseProveDiagnostics,
  proveIrModule,
  type ProveResult,
} from "./prove.ts";
import {
  SignatureKind,
  SymbolFlags,
  SyntaxKind,
  TypeFlags,
  createTsSession,
  getOwnerSymbol,
  resolveExternalPackageEntry,
  resolveTriadCoreEntry,
  resolveTriadCoreInternalEntry,
  resolveTriadStdEntry,
  safeRealpath,
  type Node,
  type Signature,
  type TsHostSession,
  type TsProjectHost,
  type TsSymbol,
  type Type,
  type ts,
} from "./ts-host.ts";
import type { StrictCheckResult } from "./strict-context.ts";
import { getTypeAnalyzer, type TypeAnalyzer } from "./type-analysis.ts";
import {
  validateBuildTargetCombo,
  type BuildBackend,
  type BuildMode,
  type BuildTarget,
} from "./specifier-utils.ts";
import { buildWasmBinary, type BuildWasmOptions } from "./wasm-build.ts";

export { validateBuildTargetCombo, type BuildBackend, type BuildMode, type BuildTarget };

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
  readonly files?: readonly string[];
  readonly release?: boolean;
  readonly provedEliminated?: number;
  readonly proveResult?: ProveResult;
}

type PreparedBuildReady = {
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
  readonly stdEntry: string;
  readonly wasmRtEntry: string;
  readonly provedEliminated: number | undefined;
  readonly proveResult: ProveResult | undefined;
  readonly nativeMainKey?: string;
};

type PreparedBuildResult =
  | { readonly kind: "early"; readonly result: BuildProjectResult }
  | PreparedBuildReady;

function toPosixRelPathFromRealRoot(realRoot: string, filePath: string): string {
  const rel = relative(realRoot, safeRealpath(filePath)).split(sep).join("/");
  if (!rel || rel.startsWith("../") || rel.startsWith("/") || isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) {
    return basename(filePath);
  }
  return rel;
}

function toPosixRelPath(rootDir: string, filePath: string): string {
  return toPosixRelPathFromRealRoot(safeRealpath(rootDir), filePath);
}

/** Replaces absolute host paths in `IrModule` (`IrFn.file`, `IrPos.file`, `IrCfnWrapper.file`) with relative POSIX paths. */
function relativizeIrPaths(ir: IrModule, rootDir: string): IrModule {
  const realRoot = safeRealpath(rootDir);
  const pathCache = new Map<string, string>();
  const seen = new WeakMap<object, unknown>();
  const mapPath = (p: string): string => {
    if (!p || (!isAbsolute(p) && !p.startsWith("/") && !p.includes(sep))) return p;
    const hit = pathCache.get(p);
    if (hit !== undefined) return hit;
    const converted = toPosixRelPathFromRealRoot(realRoot, p);
    pathCache.set(p, converted);
    return converted;
  };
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
      out[k] = k === "file" && typeof v === "string" ? mapPath(v) : clone(v);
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
    "let __totalLoads = 0;",
    "let __singleCtx = null;",
    ...(useAls
      ? [
          'import { AsyncLocalStorage } from "node:async_hooks";',
          "const __als = new AsyncLocalStorage();",
          "function __curCtx() {",
          "  if (__singleCtx !== null) return __singleCtx;",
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
          "  if (__singleCtx !== null) return __singleCtx;",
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
          "export function resumeCtx(ctx) { if (ctx && __activeCtxs.includes(ctx)) __resumedCtx = ctx; }",
        ]),
    'const __RT_KERNEL_ID_SYM = Symbol.for("triad.rtKernelId");',
    "",
    "const __proxyInst = new Proxy({}, {",
    "  get(_t, prop) { return __getTriadInstance()[prop]; },",
    "});",
    "export let inst = __proxyInst;",
    "",
    "export function __createTriadLoadCtx(realInst) {",
    '  const checkNative = realInst && typeof realInst[Symbol.for("triad.checkTrapBus")] === "function"',
    '    ? realInst[Symbol.for("triad.checkTrapBus")]',
    "    : () => {};",
    "  const ctx = { inst: realInst, checkNative, checkHost: null };",
    "  __totalLoads++;",
    "  __activeCtxs.push(ctx);",
    "  if (__totalLoads === 1 && __activeCtxs.length === 1 && realInst) {",
    "    __singleCtx = ctx;",
    "    inst = realInst;",
    "  } else {",
    "    __singleCtx = null;",
    "    inst = __proxyInst;",
    "  }",
    ...(useAls ? [] : ["  __resumedCtx = ctx;"]),
    "  return ctx;",
    "}",
    "export function __clearTriadLoadCtx(ctx) {",
    "  if (!ctx) return;",
    "  const idx = __activeCtxs.lastIndexOf(ctx);",
    "  if (idx >= 0) __activeCtxs.splice(idx, 1);",
    "  if (__singleCtx === ctx || __activeCtxs.length !== 1) {",
    "    __singleCtx = null;",
    "    inst = __proxyInst;",
    "  }",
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
    "  };",
    "}",
    "",
  ].join("\n");
}

/**
 * Emits `__triad_native.mjs` and all managed `.mjs` modules in `graphFiles` into `tmpDir`,
 * returning the relative ESM specifier for `absEntry` and tmp-path -> source-path map (shared by Node and Browser builds).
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
  readonly checkTrapBus?: boolean;
  readonly hasSpawn?: boolean;
}): { readonly entryRel: string; readonly graphByTmpName: ReadonlyMap<string, string> } {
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
    checkTrapBus = true,
    hasSpawn = isolateEntryNamesByFile.size > 0,
  } = params;
  const nativeBridgePath = join(tmpDir, "__triad_native.mjs");
  writeFileSync(nativeBridgePath, renderBuildNativeBridge({ useAsyncLocalStorage }), "utf8");

  const outPathByFile = new Map<string, string>();
  const relSpecByFile = new Map<string, string>();
  const graphByTmpName = new Map<string, string>();
  const canonicalToGraph = new Map<string, string>();
  for (let i = 0; i < graphFiles.length; i++) {
    const f = graphFiles[i]!;
    const stem = basename(f, ".ts").replace(/[^a-zA-Z0-9._-]/g, "_");
    const name = `m${i}_${stem}.mjs`;
    const outPath = join(tmpDir, name);
    outPathByFile.set(f, outPath);
    relSpecByFile.set(f, `./${name}`);
    graphByTmpName.set(outPath, resolve(f));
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
      coreSpecifier: "@kw4r3n/triad-core",
      coreInternalSpecifier: "@kw4r3n/triad-core/internal",
      sourcemap: false,
      ...(fileIsoNames && fileIsoNames.size > 0
        ? { isolateEntryNames: fileIsoNames, isolatePrefix: `m${fi}_` }
        : {}),
      native: {
        specifier: "./__triad_native.mjs",
        ir,
        ...(strict ? { strict } : {}),
        checkTrapBus,
        preserveAsyncCtx,
        hasSpawn,
      },
      resolveImport(spec, fromFile) {
        if (spec === "@kw4r3n/triad-core") return "@kw4r3n/triad-core";
        if (spec === "@kw4r3n/triad-core/internal") return "@kw4r3n/triad-core/internal";
        const local = resolveLocalSpecifier(spec, fromFile);
        if (local) {
          if (local.kind === "local-ts") {
            const targetGraphFile = canonicalToGraph.get(local.path) ?? resolve(local.path);
            return relSpecByFile.get(targetGraphFile);
          }
          return local.path;
        }
        const extResolved = resolveExternalPackageEntry(spec, dirname(resolve(fromFile)), "runtime");
        if (extResolved) {
          const targetGraphFile = canonicalToGraph.get(extResolved);
          if (targetGraphFile) {
            return relSpecByFile.get(targetGraphFile);
          }
        }
        return spec;
      },
    });
    writeFileSync(outPathByFile.get(f)!, emitted.code, "utf8");
  }

  return { entryRel: relSpecByFile.get(absEntry)!, graphByTmpName };
}

/** Shared check, E4009, `--mode=app` main validation, IR lowering, optional release SMT prove, and path canonicalization for Node & Browser builds. */
async function prepareBuildContext(
  opts: BuildProjectOptions,
  session: TsHostSession,
  target: BuildTarget,
  backend: BuildBackend,
): Promise<PreparedBuildResult> {
  const absEntry = resolve(opts.entryFile);
  const outDir = resolve(opts.outDir);
  const graphFiles = collectLocalTsGraphs([absEntry], session, opts.tsconfigPath).unionFiles;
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

  let nativeMainKey: string | undefined;
  if (opts.mode === "app") {
    const entryHost = checked.hostsByFile.get(absEntry);
    if (target === "native") {
      const nativeMain = entryHost
        ? validateNativeAppMain(absEntry, entryHost, checked.strictByFile)
        : { diagnostics: [] };
      if (nativeMain.diagnostics.length > 0) {
        return {
          kind: "early",
          result: {
            diagnostics: dedupeDiagnostics([...diagnostics, ...nativeMain.diagnostics]),
            outDir,
            target,
            backend,
            outputs: [],
          },
        };
      }
      nativeMainKey = nativeMain.mainKey;
    } else {
      const mainDiags = entryHost ? validateAppMain(absEntry, entryHost, target) : [];
      if (mainDiags.length > 0) {
        return {
          kind: "early",
          result: {
            diagnostics: dedupeDiagnostics([...diagnostics, ...mainDiags]),
            outDir,
            target,
            backend,
            outputs: [],
          },
        };
      }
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
  const isNativeTarget = target === "native";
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
    coreEntry: isNativeTarget ? "" : resolveTriadCoreEntry(rootDir),
    coreInternalEntry: isNativeTarget ? "" : resolveTriadCoreInternalEntry(rootDir),
    stdEntry: isNativeTarget ? "" : resolveTriadStdEntry(rootDir),
    wasmRtEntry: isNativeTarget ? "" : resolveCompilerSiblingEntry("wasm-runtime"),
    provedEliminated,
    proveResult,
    ...(nativeMainKey !== undefined ? { nativeMainKey } : {}),
  };
}

/**
 * Resolves a `@kw4r3n/triad-*` package during esbuild bundling, preferring the importer's
 * `resolveDir` (for pnpm-isolated transitive dependencies) when outside `tmpDir` and falling back to `rootDir`.
 */
export function resolveBuiltTriadPackageEntry(
  spec: string,
  resolveDir: string,
  tmpDir: string,
  rootDir: string,
): string | undefined {
  const absTmp = resolve(tmpDir);
  const absResolve = resolveDir ? resolve(resolveDir) : "";
  const isInTmp =
    absResolve === absTmp || absResolve.startsWith(`${absTmp}${sep}`);
  if (!absResolve || isInTmp) {
    return resolveExternalPackageEntry(spec, rootDir, "runtime");
  }
  return resolveExternalPackageEntry(spec, absResolve, "runtime", rootDir);
}

/** Copies staged build outputs into `outDir` atomically via temp files; cleans up temp leftovers on failure. */
export function installBuildOutputs(
  outDir: string,
  staged: readonly { readonly src: string; readonly name: string; readonly mode?: number }[],
): string[] {
  mkdirSync(outDir, { recursive: true });
  const outputs: string[] = [];
  const tmpFiles: string[] = [];
  const tag = `${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    for (let i = 0; i < staged.length; i++) {
      const item = staged[i]!;
      const dest = join(outDir, item.name);
      const tmpDest = join(outDir, `.tmp-${tag}-${i}-${basename(item.name)}`);
      tmpFiles.push(tmpDest);
      copyFileSync(item.src, tmpDest);
      if (item.mode !== undefined) {
        chmodSync(tmpDest, item.mode);
      }
      const ren = renameFileAtomicWinSafe(tmpDest, dest, { skipIfDestNonEmpty: false });
      if (!ren.ok) {
        throw new Error(`failed to install '${dest}': ${ren.message}`);
      }
      outputs.push(dest);
    }
    return outputs;
  } finally {
    for (const tmp of tmpFiles) {
      rmSync(tmp, { force: true });
    }
  }
}

export function stageWasmArtifact(
  ir: IrModule,
  opts: BuildProjectOptions,
  staged: { readonly src: string; readonly name: string }[],
): string {
  const wasmBundle = emitWasmBundle(ir, {
    trackAllocs: !opts.release,
    onlyExternallyCallable: true,
  });
  const built = buildWasmBinary(wasmBundle.code, {
    ...opts.wasmOptions,
    optimize: opts.wasmOptions?.optimize ?? (opts.release ? "O3" : "O2"),
  });
  staged.push({ src: built.path, name: "module.wasm" });
  return JSON.stringify(wasmBundle.schema);
}

export function renderWorkerRuntimeExportLines(): string[] {
  return [
    "export const __triadWorkerRuntime = {",
    "  getActiveNativeInstance,",
    "  getIsolateEntryById,",
    "  runWorkerIsolate,",
    "};",
  ];
}

export function renderBuiltWorkerBootstrap(target: BuildTarget): string {
  if (target === "node") {
    return [
      'import { threadId, workerData, parentPort } from "node:worker_threads";',
      'import { load, __triadWorkerRuntime } from "./app.js";',
      "",
      "const { getIsolateEntryById, runWorkerIsolate } = __triadWorkerRuntime;",
      "const __containerIdBase = (((((threadId > 0 ? threadId : 1) - 1) % 4095) + 1) << 20) >>> 0;",
      "",
      "void runWorkerIsolate({",
      "  childPort: workerData.childPort,",
      "  args: workerData.args,",
      "  withAlloc: workerData.withAlloc,",
      "  entryId: workerData.entryId,",
      "  enableCheckTrapBus: true,",
      "  isNonCBorrowReclaim: true,",
      "  loadRuntime: () => load({",
      "    trapBusPtr: workerData.trapBusPtr ?? 0n,",
      "    forceMessagePortRing: Boolean(workerData.forceMessagePortRing),",
      "    containerIdBase: __containerIdBase,",
      "  }),",
      "  loadEntry: () => getIsolateEntryById(workerData.entryId),",
      "  postControlMsg: (msg) => parentPort?.postMessage(msg),",
      "});",
      "",
    ].join("\n");
  }
  return [
    'import { load, __triadWorkerRuntime } from "./app.js";',
    "",
    "const { getIsolateEntryById, runWorkerIsolate } = __triadWorkerRuntime;",
    "",
    'self.addEventListener("message", (ev) => {',
    "  const data = ev.data;",
    '  if (!data || typeof data !== "object" || !data.__triadInit) return;',
    "  void runWorkerIsolate({",
    "    childPort: data.childPort,",
    "    args: data.args,",
    "    withAlloc: data.withAlloc,",
    "    entryId: data.entryId,",
    "    enableCheckTrapBus: false,",
    "    isNonCBorrowReclaim: false,",
    "    loadRuntime: () => load({",
    "      wasmBytes: data.wasmBytes,",
    "      forceMessagePortRing: Boolean(data.forceMessagePortRing),",
    "      ...(data.containerIdBase ? { containerIdBase: data.containerIdBase } : {}),",
    "    }),",
    "    loadEntry: () => getIsolateEntryById(data.entryId),",
    "    postControlMsg: (msg) => self.postMessage(msg),",
    "  });",
    "});",
    "",
  ].join("\n");
}

/** Shared session + temp staging directory lifecycle for `buildNodeLibrary`, `buildBrowserLibrary`, and `buildNativeApp`. */
export async function runWithBuildTempDir(
  opts: BuildProjectOptions,
  target: BuildTarget,
  backend: BuildBackend,
  prefix: string | undefined,
  run: (ctx: {
    readonly prep: PreparedBuildReady;
    readonly tmpDir: string;
    readonly stageDir: string;
    readonly staged: { readonly src: string; readonly name: string; readonly mode?: number }[];
  }) => Promise<BuildProjectResult>,
): Promise<BuildProjectResult> {
  const ownSession = opts.session === undefined;
  const session = opts.session ?? createTsSession();
  try {
    const prep = await prepareBuildContext(opts, session, target, backend);
    if (prep.kind === "early") return prep.result;
    if (prefix === undefined) {
      return await run({ prep, tmpDir: "", stageDir: "", staged: [] });
    }
    const tmpDir = mkdtempSync(join(tmpdir(), prefix));
    try {
      const stageDir = join(tmpDir, "stage");
      mkdirSync(stageDir, { recursive: true });
      return await run({ prep, tmpDir, stageDir, staged: [] });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    if (ownSession) session.close();
  }
}

function isCompatibleWithHostCapsFallback(host: TsProjectHost, paramTy: Type): boolean {
  const checker = host.checker;
  if (host.isErrorType(paramTy) || host.isAnyType(paramTy)) return false;
  if ((paramTy.flags & (TypeFlags.Unknown | TypeFlags.NonPrimitive)) !== 0) return true;
  if (paramTy.isUnionType()) {
    return host.getTypesOf(paramTy).some((m) => isCompatibleWithHostCapsFallback(host, m));
  }
  if (paramTy.isIntersectionType()) {
    const members = host.getTypesOf(paramTy);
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
    if (t.isUnionType()) return host.getTypesOf(t).some(acceptsUnknownObject);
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
    if (t.isUnionType()) return host.getTypesOf(t).some(acceptsReadonlyStringArray);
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
    } else if (prop.name === "ffi" || prop.name === "audioWorklet") {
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
      const members = host.getTypesOf(t);
      return members.length > 0 && members.every(checkSyncReturn);
    }
    return host.isAssignableTo(t, voidTy) || host.isAssignableTo(t, numTy);
  };
  const checkReturn = (t: Type): boolean => {
    if (host.isErrorType(t) || host.isAnyType(t)) return false;
    if (t.isUnionType()) {
      const members = host.getTypesOf(t);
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

function resolveEntryMainExport(
  absEntry: string,
  host: TsProjectHost,
  target: BuildTarget,
  missingMsg: string,
):
  | {
      readonly ok: true;
      readonly sf: ts.SourceFile;
      readonly mainExport: TsSymbol;
      readonly resolvedMain: TsSymbol;
      readonly anchorRange: Range;
      readonly makeDiag: (message: string, range?: Range) => Diagnostic;
    }
  | { readonly ok: false; readonly diagnostics: Diagnostic[] } {
  const sf = host.getSourceFile(absEntry);
  const canonEntry = safeRealpath(absEntry);
  const defaultRange: Range = { start: { line: 1, col: 1 }, end: { line: 1, col: 1 } };
  if (!sf) return { ok: false, diagnostics: [] };

  const makeDiag = (message: string, range: Range = defaultRange): Diagnostic => ({
    code: "E2014",
    severity: "error",
    message,
    file: canonEntry,
    range,
    data: { target, mode: "app" },
  });

  const modSym = host.getSymbolAtLocation(sf);
  const mainExport = modSym ? host.checker.getMemberInModuleExports(modSym, "main") : undefined;
  if (!mainExport) {
    return { ok: false, diagnostics: [makeDiag(missingMsg)] };
  }

  let anchorRange = defaultRange;
  const anchorNode = mainExport.valueDeclaration?.resolve() ?? mainExport.declarations[0]?.resolve();
  if (anchorNode && anchorNode.getSourceFile() === sf) {
    anchorRange = rangeOfNode(sf, anchorNode);
  }

  const resolvedMain = host.resolveAliased(mainExport);
  if ((resolvedMain.flags & SymbolFlags.Value) === 0) {
    return {
      ok: false,
      diagnostics: [
        makeDiag(
          `'main' exported by '${basename(absEntry)}' must be a callable function (found type-only export)`,
          anchorRange,
        ),
      ],
    };
  }

  return { ok: true, sf, mainExport, resolvedMain, anchorRange, makeDiag };
}

/** Validates that a `--mode=app` entry exports a `main` function compatible with `HostCaps` (`E2014`). */
function validateAppMain(
  absEntry: string,
  host: TsProjectHost,
  target: BuildTarget = "node",
): Diagnostic[] {
  const found = resolveEntryMainExport(
    absEntry,
    host,
    target,
    `'--mode=app' requires entry file '${basename(absEntry)}' to export a 'main' function`,
  );
  if (!found.ok) return found.diagnostics;
  const { mainExport, anchorRange, makeDiag } = found;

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

function sameDeclNode(a: Node, b: Node): boolean {
  if (a === b) return true;
  const sfA = a.getSourceFile();
  const sfB = b.getSourceFile();
  return (
    safeRealpath(sfA.fileName) === safeRealpath(sfB.fileName) &&
    a.getStart(sfA) === b.getStart(sfB) &&
    a.getEnd() === b.getEnd()
  );
}

/** Validates that a `--target=native --mode=app` entry exports a concrete `strict`/`rt` `main` entrypoint (`E2014`). */
function validateNativeAppMain(
  absEntry: string,
  host: TsProjectHost,
  strictByFile: ReadonlyMap<string, StrictCheckResult>,
): { readonly diagnostics: Diagnostic[]; readonly mainKey?: string } {
  const found = resolveEntryMainExport(
    absEntry,
    host,
    "native",
    `'--target=native --mode=app' requires entry file '${basename(absEntry)}' to export a 'main' function`,
  );
  if (!found.ok) return { diagnostics: found.diagnostics };
  const { resolvedMain, anchorRange, makeDiag } = found;

  let decl: ts.FunctionDeclaration | undefined;
  const valDecl = resolvedMain.valueDeclaration?.resolve();
  if (valDecl && valDecl.kind === SyntaxKind.FunctionDeclaration) {
    decl = valDecl as ts.FunctionDeclaration;
  } else {
    for (const d of resolvedMain.declarations) {
      const r = d.resolve();
      if (r && r.kind === SyntaxKind.FunctionDeclaration) {
        decl = r as ts.FunctionDeclaration;
        break;
      }
    }
  }
  if (!decl) {
    return {
      diagnostics: [
        makeDiag(`'--target=native' 'main' must be a named top-level 'strict' ("use owned") or 'rt' ("use rt") function declaration`, anchorRange),
      ],
    };
  }

  let body: StrictCheckResult["checkedBodies"][number] | undefined;
  let isGeneric = false;
  for (const sr of strictByFile.values()) {
    for (const b of sr.checkedBodies) {
      if (!b.isTemplate && b.typeArgs.length === 0 && sameDeclNode(b.fnDecl, decl)) {
        body = b;
        break;
      }
    }
    if (body) break;
    for (const tb of sr.templateBodies) {
      if (sameDeclNode(tb.fnDecl, decl)) {
        isGeneric = true;
        break;
      }
    }
  }

  if (!body) {
    return {
      diagnostics: [
        makeDiag(
          isGeneric
            ? `'--target=native' 'main' cannot have generic type parameters`
            : `'--target=native' 'main' must be a concrete top-level 'strict' ("use owned") or 'rt' ("use rt") function`,
          anchorRange,
        ),
      ],
    };
  }

  let seenAlloc = false;
  let seenFfi = false;
  let seenArgs = false;
  for (const p of body.params) {
    const t = p.type;
    if (t.k === "alloc") {
      if (seenAlloc) {
        return { diagnostics: [makeDiag(`'--target=native' 'main' cannot declare duplicate 'Alloc' parameter '${p.name}'`, anchorRange)] };
      }
      seenAlloc = true;
    } else if (t.k === "ffi") {
      if (seenFfi) {
        return { diagnostics: [makeDiag(`'--target=native' 'main' cannot declare duplicate 'Ffi' parameter '${p.name}'`, anchorRange)] };
      }
      seenFfi = true;
    } else if (
      t.k === "ref" &&
      t.inner.k === "slice" &&
      t.inner.elem.k === "num" &&
      t.inner.elem.name === "u8"
    ) {
      if (seenArgs) {
        return { diagnostics: [makeDiag(`'--target=native' 'main' cannot declare duplicate 'Ref<Slice<u8>>' parameter '${p.name}'`, anchorRange)] };
      }
      seenArgs = true;
    } else {
      return {
        diagnostics: [
          makeDiag(
            `'--target=native' 'main' parameter '${p.name}' must be 'Alloc', 'Ffi', or 'Ref<Slice<u8>>'`,
            anchorRange,
          ),
        ],
      };
    }
  }

  const validRet =
    (body.ret.k === "num" && body.ret.name === "i32") ||
    body.ret.k === "void" ||
    body.ret.k === "never";
  if (!validRet) {
    return {
      diagnostics: [
        makeDiag(`'--target=native' 'main' must return 'i32', 'void', or 'never'`, anchorRange),
      ],
    };
  }

  return { diagnostics: [], mainKey: body.key };
}

export function buildOkResult(
  prep: PreparedBuildReady,
  target: BuildTarget,
  backend: BuildBackend,
  outputs: readonly string[],
  opts: BuildProjectOptions,
): BuildProjectResult {
  return {
    diagnostics: prep.diagnostics,
    outDir: prep.outDir,
    target,
    backend,
    outputs,
    ...(prep.graphFiles.length > 0 ? { files: prep.graphFiles } : {}),
    ...(opts.release
      ? {
          release: true,
          provedEliminated: prep.provedEliminated ?? 0,
          ...(prep.proveResult ? { proveResult: prep.proveResult } : {}),
        }
      : {}),
  };
}
