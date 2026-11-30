// Shared temporary runtime staging, native/Wasm/mutate bridge module generation,
// and worker-thread channel management used by `test-runner.ts` and `mutate.ts`.
import { existsSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { build, buildSync } from "esbuild";
import { isTriadTsFile } from "./ast-utils.ts";
import {
  isInsideNodeModules,
  resolveExternalPackageEntry,
  resolveTriadCoreEntry,
  resolveTriadCoreInternalEntry,
  resolveTriadStdEntry,
  resolveTriadStdNodeEntry,
  safeRealpath,
} from "./ts-host.ts";

const TEST_BRIDGE_EXPORTS: readonly [string, string][] = [
  ["checkSliceOverlap", "triad.checkSliceOverlap"],
  ["liveAllocs", "triad.liveAllocs"],
  ["liveManagedHandles", "triad.liveManagedHandles"],
  ["allocStats", "triad.allocStats"],
  ["allocLeakSites", "triad.allocLeakSites"],
  ["setAllocBudget", "triad.setAllocBudget"],
  ["consumeOwnedStruct", "triad.consumeOwnedStruct"],
  ["packHandle", "triad.packHandle"],
  ["unpackHandle", "triad.unpackHandle"],
  ["reclaimRingToken", "triad.reclaimRingToken"],
  ["rtKernel", "triad.rtKernel"],
  ["materializeNative", "triad.materializeNative"],
  ["disposeIfOwned", "triad.disposeIfOwned"],
];

const MUTATE_BRIDGE_EXPORTS: readonly [string, string][] = [
  ["checkSliceOverlap", "triad.checkSliceOverlap"],
  ["liveAllocs", "triad.liveAllocs"],
  ["liveManagedHandles", "triad.liveManagedHandles"],
  ["allocStats", "triad.allocStats"],
  ["setAllocBudget", "triad.setAllocBudget"],
  ["consumeOwnedStruct", "triad.consumeOwnedStruct"],
  ["rtKernel", "triad.rtKernel"],
  ["materializeNative", "triad.materializeNative"],
  ["disposeIfOwned", "triad.disposeIfOwned"],
];

export type TempNativeBridgeOptions =
  | {
      readonly kind: "c";
      readonly coreUrl: string;
      readonly coreInternalUrl: string;
      readonly addonPath: string;
    }
  | {
      readonly kind: "wasm";
      readonly coreUrl: string;
      readonly coreInternalUrl: string;
      readonly wasmRuntimeUrl: string;
      readonly wasmPath: string;
      readonly schemaPath: string;
      readonly forceMessagePortRing: boolean;
    }
  | { readonly kind: "js-host" }
  | {
      readonly kind: "mutate-c";
      readonly coreUrl: string;
      readonly coreInternalUrl: string;
      readonly mutUrl: string;
      readonly addonPath: string;
    };

/** Renders the per-temp-run `__triad_native.mjs` bridge for `test-runner` (C/Wasm/JS-host) or `mutate` (C). */
export function renderTempNativeBridgeModule(opts: TempNativeBridgeOptions): string {
  if (opts.kind === "js-host") {
    return [
      "export const inst = undefined;",
      "let __hostTrapChecker = null;",
      "export const setHostTrapChecker = (fn) => { __hostTrapChecker = fn; };",
      "export const checkNativeTrapBus = () => {};",
      "export const checkTrapBus = () => { if (__hostTrapChecker) __hostTrapChecker(); };",
      "export const trapBusPtr = 0n;",
      "export const retainTrapBus = () => 0n;",
      "export const releaseTrapBus = () => {};",
      "export const afterAwait = (v) => { checkTrapBus(); return v; };",
      "",
    ].join("\n");
  }

  if (opts.kind === "mutate-c") {
    return [
      'import { createRequire } from "node:module";',
      `import { trap } from ${JSON.stringify(opts.coreUrl)};`,
      `import { registerActiveNativeInstance, unregisterActiveNativeInstance } from ${JSON.stringify(opts.coreInternalUrl)};`,
      `import { throwMutTimeout, throwOwnRequires } from ${JSON.stringify(opts.mutUrl)};`,
      `const __addon = createRequire(import.meta.url)(${JSON.stringify(opts.addonPath)});`,
      "let __cur = null;",
      "export function resetInstance() {",
      "  if (__cur) unregisterActiveNativeInstance(__cur);",
      "  __cur = __addon.createInstance({",
      "    trap,",
      "    onMutTimeout: throwMutTimeout,",
      "    onOwnRequires: throwOwnRequires,",
      "  });",
      "  registerActiveNativeInstance(__cur);",
      "  return __cur;",
      "}",
      "export function disposeInstance() {",
      "  if (__cur) {",
      "    unregisterActiveNativeInstance(__cur);",
      "    __cur = null;",
      "  }",
      "}",
      "resetInstance();",
      "export const inst = new Proxy({}, {",
      "  get(_t, prop) { return __cur[prop]; },",
      "});",
      ...MUTATE_BRIDGE_EXPORTS.map(
        ([name, sym]) => `export const ${name} = (...a) => __cur[Symbol.for(${JSON.stringify(sym)})](...a);`,
      ),
      "export const run = (fn, ...args) => fn(...args);",
      'const checkNativeTrapBus = () => __cur[Symbol.for("triad.checkTrapBus")]?.();',
      "export const checkTrapBus = () => { checkNativeTrapBus(); };",
      "export const afterAwait = (v) => { checkTrapBus(); return v; };",
      'export const mutArm = (...a) => __cur[Symbol.for("triad.mutControl")].arm(...a);',
      'export const mutReadReached = () => __cur[Symbol.for("triad.mutControl")].readReached();',
      "",
    ].join("\n");
  }

  const headLines =
    opts.kind === "c"
      ? [
          'import { createRequire } from "node:module";',
          `import { trap } from ${JSON.stringify(opts.coreUrl)};`,
          `import { registerActiveNativeInstance } from ${JSON.stringify(opts.coreInternalUrl)};`,
          'const __wInit = globalThis[Symbol.for("triad.workerInit")];',
          `const __addon = createRequire(import.meta.url)(${JSON.stringify(opts.addonPath)});`,
          "export const inst = __addon.createInstance({ trap, ...(__wInit && __wInit.trapBusPtr ? { trapBusPtr: __wInit.trapBusPtr } : {}), ...(__wInit && __wInit.containerIdBase ? { containerIdBase: __wInit.containerIdBase } : {}) });",
        ]
      : [
          'import { readFileSync } from "node:fs";',
          `import { trap } from ${JSON.stringify(opts.coreUrl)};`,
          `import { registerActiveNativeInstance } from ${JSON.stringify(opts.coreInternalUrl)};`,
          `import { instantiateWasmModule } from ${JSON.stringify(opts.wasmRuntimeUrl)};`,
          'const __wInit = globalThis[Symbol.for("triad.workerInit")];',
          `const __schema = JSON.parse(readFileSync(${JSON.stringify(opts.schemaPath)}, "utf8"));`,
          `const __bytes = readFileSync(${JSON.stringify(opts.wasmPath)});`,
          `const __forceMp = ${opts.forceMessagePortRing ? "true" : "Boolean(__wInit && __wInit.forceMessagePortRing)"};`,
          "export const inst = instantiateWasmModule(__bytes, __schema, { trap, forceMessagePortRing: __forceMp, ...(__wInit && __wInit.containerIdBase ? { containerIdBase: __wInit.containerIdBase } : {}) });",
        ];

  const trapBusLines =
    opts.kind === "c"
      ? [
          'const __nativeCheckTrapBus = inst[Symbol.for("triad.checkTrapBus")];',
          "export const checkNativeTrapBus = () => __nativeCheckTrapBus();",
          "export const checkTrapBus = () => { if (__hostTrapChecker) __hostTrapChecker(); else __nativeCheckTrapBus(); };",
          'export const trapBusPtr = inst[Symbol.for("triad.trapBusPtr")];',
          'export const retainTrapBus = inst[Symbol.for("triad.retainTrapBus")];',
          'export const releaseTrapBus = inst[Symbol.for("triad.releaseTrapBus")];',
        ]
      : [
          "export const checkNativeTrapBus = () => {};",
          "export const checkTrapBus = () => { if (__hostTrapChecker) __hostTrapChecker(); };",
          "export const trapBusPtr = 0n;",
          "export const retainTrapBus = () => 0n;",
          "export const releaseTrapBus = () => {};",
        ];

  return [
    ...headLines,
    "registerActiveNativeInstance(inst);",
    ...TEST_BRIDGE_EXPORTS.map(
      ([name, sym]) => `export const ${name} = inst[Symbol.for(${JSON.stringify(sym)})];`,
    ),
    "export const run = (fn, ...args) => fn(...args);",
    "let __hostTrapChecker = null;",
    "export const setHostTrapChecker = (fn) => { __hostTrapChecker = fn; };",
    "",
    ...trapBusLines,
    "export const afterAwait = (v) => { checkTrapBus(); return v; };",
    "",
  ].join("\n");
}

/** Renders the `__triad_mut.mjs` JS mutation-control runtime used inside mutation workers. */
export function renderMutControllerModule(coreUrl: string): string {
  return [
    'import { AsyncLocalStorage } from "node:async_hooks";',
    `import { requires as __coreRequires } from ${JSON.stringify(coreUrl)};`,
    "",
    "export class StepLimitReached extends Error {",
    '  constructor(msg = "mutation step limit exceeded") {',
    "    super(msg);",
    '    this.name = "StepLimitReached";',
    "  }",
    "}",
    "export class OwnRequiresError extends Error {",
    '  constructor(msg = "own requires violated") {',
    "    super(msg);",
    '    this.name = "OwnRequiresError";',
    "  }",
    "}",
    "",
    "const runAls = new AsyncLocalStorage();",
    "let runSeq = 0;",
    "let activeRunToken = 0;",
    "let activeId = 0;",
    "let steps = 0;",
    "let stepLimit = 0;",
    "let aborted = false;",
    "let recording = false;",
    "let watchFn = -1;",
    "let watchDepth = 0;",
    "const reachedFns = new Set();",
    "const reachedMutants = new Set();",
    "",
    "export function arm(mId, limit, rec, watch = -1) {",
    "  activeId = mId;",
    "  steps = 0;",
    "  stepLimit = limit > 0 ? limit : 0;",
    "  aborted = false;",
    "  recording = Boolean(rec);",
    "  watchFn = watch;",
    "  watchDepth = 0;",
    "  reachedFns.clear();",
    "  reachedMutants.clear();",
    "  activeRunToken = ++runSeq;",
    "  return activeRunToken;",
    "}",
    "export function runWith(token, f) {",
    "  return runAls.run(token, f);",
    "}",
    "export function abort(token) {",
    "  if (token === undefined || token === activeRunToken) {",
    "    aborted = true;",
    "    activeRunToken = ++runSeq;",
    "  }",
    "}",
    "export function readReached() {",
    "  return { steps, fns: [...reachedFns], mutants: [...reachedMutants] };",
    "}",
    "export function throwMutTimeout(msg) { throw new StepLimitReached(msg); }",
    "export function throwOwnRequires(msg) { throw new OwnRequiresError(msg); }",
    "",
    "function checkRunning() {",
    "  const tok = runAls.getStore();",
    "  if (aborted || (tok !== undefined && tok !== activeRunToken)) throw new StepLimitReached();",
    "}",
    "export function step() {",
    "  checkRunning();",
    "  steps++;",
    "  if (stepLimit > 0 && steps > stepLimit) throw new StepLimitReached();",
    "}",
    "export function fn(fnId) {",
    "  checkRunning();",
    "  if (recording) reachedFns.add(fnId);",
    "  step();",
    "}",
    "export function hit(mId) {",
    "  checkRunning();",
    "  if (recording) reachedMutants.add(mId);",
    "  return activeId === mId;",
    "}",
    "export function enter(fnId) {",
    "  if (watchFn === fnId) watchDepth++;",
    "}",
    "export function leave(fnId) {",
    "  if (watchFn === fnId && watchDepth > 0) watchDepth--;",
    "}",
    "export function ownReq(fnId, cond, pos) {",
    "  if (!cond) {",
    "    if (watchFn === fnId && watchDepth === 1) throw new OwnRequiresError();",
    "    __coreRequires(false, pos);",
    "  }",
    "}",
    "export const add = (id, l, r) => (hit(id) ? l - r : l + r);",
    "export const sub = (id, l, r) => (hit(id) ? l + r : l - r);",
    "export const mul = (id, l, r) => (hit(id) ? l + r : l * r);",
    "export const lt  = (id, l, r) => (hit(id) ? l <= r : l < r);",
    "export const le  = (id, l, r) => (hit(id) ? l < r : l <= r);",
    "export const gt  = (id, l, r) => (hit(id) ? l >= r : l > r);",
    "export const ge  = (id, l, r) => (hit(id) ? l > r : l >= r);",
    "export const eq  = (id, l, r) => (hit(id) ? l !== r : l === r);",
    "export const ne  = (id, l, r) => (hit(id) ? l === r : l !== r);",
    "export const cond = (id, v) => (hit(id) ? !v : Boolean(v));",
    "export const lit = (id, orig, alt) => (hit(id) ? alt : orig);",
    "",
  ].join("\n");
}

/** Transpiles a compiler/runtime `.ts` entry inside `node_modules` into `tmpDir`, or returns its direct `file://` URL. */
export function transpileIfNodeModulesTs(
  entryPath: string,
  outFileName: string,
  platform: "node" | "neutral",
  tmpDir: string,
  externalPaths?: Readonly<Record<string, string>>,
): string {
  if (!isTriadTsFile(entryPath) || !isInsideNodeModules(entryPath)) {
    return pathToFileURL(entryPath).href;
  }
  const extKeys = externalPaths ? Object.keys(externalPaths) : [];
  const built = buildSync({
    entryPoints: [entryPath],
    bundle: true,
    format: "esm",
    target: "es2024",
    platform,
    ...(extKeys.length > 0 ? { external: ["node:*", ...extKeys] } : {}),
    write: false,
    logLevel: "silent",
  });
  let code = built.outputFiles[0]!.text;
  if (externalPaths && extKeys.length > 0) {
    code = code.replace(
      /^((?:import|export)\b[^;"']*?\bfrom\s*|import\s*)(["'])([^"']+)\2/gm,
      (full, prefix: string, quote: string, spec: string) => {
        const mapped = externalPaths[spec];
        return mapped !== undefined ? `${prefix}${quote}${mapped}${quote}` : full;
      },
    );
  }
  const outPath = join(tmpDir, outFileName);
  writeFileSync(outPath, code, "utf8");
  return pathToFileURL(outPath).href;
}

/** Resolves a sibling compiler source/build entry file (`.ts`, `.js`, `.mjs`) relative to this module (falling back to `../src/` for partial `dist/` builds). */
export function resolveCompilerSiblingEntry(baseName: string): string {
  const selfExt = extname(fileURLToPath(import.meta.url));
  const cands =
    selfExt === ".ts"
      ? [`./${baseName}.ts`, `./${baseName}.js`, `./${baseName}.mjs`]
      : [
          `./${baseName}${selfExt}`,
          `./${baseName}.js`,
          `./${baseName}.mjs`,
          `./${baseName}.ts`,
          `../src/${baseName}.ts`,
          `../src/${baseName}.js`,
          `../src/${baseName}.mjs`,
        ];
  return (
    cands.map((rel) => fileURLToPath(new URL(rel, import.meta.url))).find((p) => existsSync(p)) ??
    fileURLToPath(new URL(`./${baseName}.ts`, import.meta.url))
  );
}

/** Bundles a compiler sibling module (e.g. `spawn-node`) into `tmpDir` with `@triad/core` mapped externally. */
export async function bundleTempCoreSibling(
  siblingBaseName: string,
  outFileName: string,
  coreUrl: string,
  coreInternalUrl: string,
  tmpDir: string,
): Promise<string> {
  const entryPath = resolveCompilerSiblingEntry(siblingBaseName);
  const built = await build({
    entryPoints: [entryPath],
    bundle: true,
    format: "esm",
    target: "es2024",
    platform: "node",
    write: false,
    logLevel: "silent",
    plugins: [
      {
        name: "triad-temp-core-external",
        setup(pluginBuild) {
          pluginBuild.onResolve({ filter: /^@triad\/core$/ }, () => ({ path: coreUrl, external: true }));
          pluginBuild.onResolve({ filter: /^@triad\/core\/internal$/ }, () => ({
            path: coreInternalUrl,
            external: true,
          }));
        },
      },
    ],
  });
  const outPath = join(tmpDir, outFileName);
  writeFileSync(outPath, built.outputFiles[0]!.text, "utf8");
  return outPath;
}

export interface TempTriadModuleResolver {
  readonly coreUrl: string;
  readonly coreInternalUrl: string;
  readonly stdUrl: string;
  readonly stdNodeUrl: string;
  readonly resolveEntryUrl: (entryPath: string, hintName?: string, explicitOutName?: string) => string;
  readonly resolveSpecifierUrl: (spec: string, fromDir: string) => string | undefined;
}

/**
 * Creates a per-`tmpDir` cached transpiler/resolver for managed `@triad/*` `.ts` entries.
 * Rewrites internal `@triad/*` imports via an esbuild plugin using `resolveExternalPackageEntry`.
 */
export function createTempTriadModuleResolver(params: {
  readonly tmpDir: string;
  readonly baseDir: string;
  readonly coreUrl?: string;
  readonly coreInternalUrl?: string;
  readonly stdUrl?: string;
  readonly stdNodeUrl?: string;
}): TempTriadModuleResolver {
  const { tmpDir, baseDir } = params;
  const coreEntry = safeRealpath(resolveTriadCoreEntry(baseDir));
  const coreInternalEntry = safeRealpath(resolveTriadCoreInternalEntry(baseDir));
  const stdEntry = safeRealpath(resolveTriadStdEntry(baseDir));
  const stdNodeEntry = safeRealpath(resolveTriadStdNodeEntry(baseDir));

  // Node forbids native TS type stripping under node_modules; transpile .ts entries into tmpDir.
  const coreUrl =
    params.coreUrl ?? transpileIfNodeModulesTs(coreEntry, "__triad_core.mjs", "node", tmpDir);
  const coreInternalUrl =
    params.coreInternalUrl ??
    transpileIfNodeModulesTs(coreInternalEntry, "__triad_core_internal.mjs", "node", tmpDir);

  const tmpDirUrl = pathToFileURL(safeRealpath(tmpDir)).href;
  const forceTranspileExternalTriad =
    coreUrl.startsWith(tmpDirUrl) || coreInternalUrl.startsWith(tmpDirUrl);

  const cache = new Map<string, string>();
  cache.set(coreEntry, coreUrl);
  cache.set(coreInternalEntry, coreInternalUrl);

  let pkgSeq = 0;

  const resolveEntryUrl = (
    entryPath: string,
    hintName?: string,
    explicitOutName?: string,
  ): string => {
    const canon = safeRealpath(entryPath);
    const hit = cache.get(canon);
    if (hit !== undefined) return hit;

    if (!existsSync(canon) || !isTriadTsFile(canon)) {
      const directUrl = pathToFileURL(canon).href;
      cache.set(canon, directUrl);
      return directUrl;
    }

    if (!isInsideNodeModules(canon) && !forceTranspileExternalTriad) {
      const directUrl = pathToFileURL(canon).href;
      cache.set(canon, directUrl);
      return directUrl;
    }

    const stem = (hintName ?? basename(canon, ".ts")).replace(/[^a-zA-Z0-9._-]/g, "_");
    const outFileName = explicitOutName ?? `__triad_pkg_${pkgSeq++}_${stem}.mjs`;
    const outPath = join(tmpDir, outFileName);
    const outUrl = pathToFileURL(outPath).href;
    cache.set(canon, outUrl);

    const built = buildSync({
      entryPoints: [canon],
      bundle: true,
      format: "esm",
      target: "es2024",
      platform: "node",
      packages: "external",
      metafile: true,
      write: false,
      logLevel: "silent",
    });
    const canonDir = dirname(canon);
    const mappedTriadSpecs = new Map<string, string>();
    for (const outMeta of Object.values(built.metafile.outputs)) {
      for (const imp of outMeta.imports) {
        if (!imp.external || !imp.path.startsWith("@triad/") || mappedTriadSpecs.has(imp.path)) {
          continue;
        }
        if (imp.path === "@triad/core") {
          mappedTriadSpecs.set(imp.path, coreUrl);
        } else if (imp.path === "@triad/core/internal") {
          mappedTriadSpecs.set(imp.path, coreInternalUrl);
        } else {
          const depEntry = resolveExternalPackageEntry(imp.path, canonDir, "runtime");
          if (depEntry && existsSync(depEntry)) {
            mappedTriadSpecs.set(imp.path, resolveEntryUrl(depEntry, imp.path));
          }
        }
      }
    }
    let code = built.outputFiles[0]!.text;
    if (mappedTriadSpecs.size > 0) {
      code = code.replace(
        /^((?:import|export)\b[^;"']*?\bfrom\s*|import\s*)(["'])([^"']+)\2|(\bimport\s*\(\s*)(["'])([^"']+)\5/gm,
        (
          full,
          sPrefix: string | undefined,
          sQuote: string | undefined,
          sSpec: string | undefined,
          dPrefix: string | undefined,
          dQuote: string | undefined,
          dSpec: string | undefined,
        ) => {
          const spec = sSpec ?? dSpec;
          if (spec === undefined) return full;
          const mapped = mappedTriadSpecs.get(spec);
          if (mapped === undefined) return full;
          return sPrefix !== undefined
            ? `${sPrefix}${sQuote}${mapped}${sQuote}`
            : `${dPrefix}${dQuote}${mapped}${dQuote}`;
        },
      );
    }
    writeFileSync(outPath, code, "utf8");
    return outUrl;
  };

  const stdUrl =
    params.stdUrl ??
    (existsSync(stdEntry)
      ? resolveEntryUrl(stdEntry, "@triad/std", "__triad_std.mjs")
      : pathToFileURL(stdEntry).href);
  cache.set(stdEntry, stdUrl);

  const stdNodeUrl =
    params.stdNodeUrl ??
    (existsSync(stdNodeEntry)
      ? resolveEntryUrl(stdNodeEntry, "@triad/std/node", "__triad_std_node.mjs")
      : pathToFileURL(stdNodeEntry).href);
  cache.set(stdNodeEntry, stdNodeUrl);

  const resolveSpecifierUrl = (spec: string, fromDir: string): string | undefined => {
    if (spec === "@triad/core") return coreUrl;
    if (spec === "@triad/core/internal") return coreInternalUrl;
    if (spec === "@triad/std") return stdUrl;
    if (spec === "@triad/std/node") return stdNodeUrl;
    if (!spec.startsWith("@triad/")) return undefined;
    const entryPath = resolveExternalPackageEntry(spec, fromDir, "runtime");
    if (!entryPath || !existsSync(entryPath)) return undefined;
    return resolveEntryUrl(entryPath, spec);
  };

  return {
    coreUrl,
    coreInternalUrl,
    stdUrl,
    stdNodeUrl,
    resolveEntryUrl,
    resolveSpecifierUrl,
  };
}

/** Stages `@triad/core`, `@triad/core/internal`, `@triad/std`, and `@triad/std/node` entry URLs for temporary worker execution. */
export function prepareTempCoreModules(
  baseDir: string,
  tmpDir: string,
): {
  readonly coreUrl: string;
  readonly coreInternalUrl: string;
  readonly stdUrl: string;
  readonly stdNodeUrl: string;
} {
  const resolver = createTempTriadModuleResolver({ tmpDir, baseDir });
  return {
    coreUrl: resolver.coreUrl,
    coreInternalUrl: resolver.coreInternalUrl,
    stdUrl: resolver.stdUrl,
    stdNodeUrl: resolver.stdNodeUrl,
  };
}

export interface WorkerChannel<TReply, TCmd = never> {
  readonly post: (cmd: TCmd) => void;
  readonly recv: () => Promise<TReply>;
  readonly close: () => Promise<void>;
}

/** Spawns an ephemeral `node:worker_threads` Worker with buffered reply ordering and clean teardown. */
export function openWorkerChannel<TInit, TReply, TCmd = never>(
  workerPathOrUrl: string | URL,
  workerData: TInit,
  unexpectedExitLabel = "worker",
): WorkerChannel<TReply, TCmd> {
  const worker = new Worker(workerPathOrUrl, { workerData, execArgv: [] });
  const queue: TReply[] = [];
  const waiters: { readonly res: (r: TReply) => void; readonly rej: (e: Error) => void }[] = [];
  let terminalErr: Error | undefined;
  let exited = false;

  const failPending = (err: Error): void => {
    terminalErr = err;
    while (waiters.length > 0) waiters.shift()!.rej(err);
  };
  worker.on("message", (msg: TReply) => {
    const w = waiters.shift();
    if (w) w.res(msg);
    else queue.push(msg);
  });
  worker.on("error", (err: Error) => failPending(err));
  worker.on("exit", (code: number) => {
    exited = true;
    if (queue.length === 0) {
      failPending(new Error(`${unexpectedExitLabel} exited unexpectedly (code ${code})`));
    }
  });

  return {
    post(cmd: TCmd) {
      worker.postMessage(cmd);
    },
    recv() {
      const q = queue.shift();
      if (q !== undefined) return Promise.resolve(q);
      if (terminalErr) return Promise.reject(terminalErr);
      if (exited) return Promise.reject(new Error(`${unexpectedExitLabel} already exited`));
      return new Promise<TReply>((res, rej) => waiters.push({ res, rej }));
    },
    async close() {
      await worker.terminate();
    },
  };
}
