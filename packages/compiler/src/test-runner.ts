// Multi-file TriadScript test runner: local TS import graph collection, overlay+strict checking,
// 1-TU IR lowering, C (Node-API) and freestanding Wasm backend compilation, and `--backend=both`
// differential verification.
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { build, buildSync } from "esbuild";
import { deepEq, type Pos, type TestResult } from "@triad/core";
export { createAllocBudgetController, type AllocBudgetController } from "@triad/core/internal";
import {
  TYPE_ONLY_NODE_KINDS,
  extractStringLiteralKeys,
  getStaticStringLiteral,
  isTriadTsFile,
  rangeOfNode,
  unwrapParens,
} from "./ast-utils.ts";
import { dedupeDiagnostics, type Diagnostic } from "./diagnostics.ts";
import { emitNodeAddonC } from "./emit-c-napi.ts";
import { emitWasmBundle } from "./emit-c-wasm.ts";
import { collectModuleSpecifiers, emitManagedJs } from "./emit-managed.ts";
import { lowerCheckedProgramToIr } from "./ir-lower.ts";
import type { NativeBuildErrorKind } from "./build-cache.ts";
import {
  NativeBuildError,
  buildNativeAddon,
  type AllocLeakSite,
  type BuildNativeOptions,
} from "./native.ts";
import { checkFilesWithStrict } from "./overlay.ts";
import { renderNodeWorkerBootstrapModule } from "./spawn-node.ts";
import {
  canonicalStrictTypeKey,
  hasAnyPtrOrCHandleStrictType,
  type StrictType,
} from "./strict-types.ts";
import {
  SyntaxKind,
  createTsSession,
  isInsideNodeModules,
  resolvePackageEntryFile,
  resolveTriadCoreEntry,
  resolveTriadCoreInternalEntry,
  safeRealpath,
  type Node,
  type SourceFile,
  type TsHostSession,
  type TsProjectHost,
  type ts,
} from "./ts-host.ts";
import { getTypeAnalyzer } from "./type-analysis.ts";
import { WasmBuildError, buildWasmBinary, type BuildWasmOptions } from "./wasm-build.ts";

export type TestBackend = "c" | "wasm" | "both";

export interface BackendTestSnapshot {
  readonly result: TestResult;
  readonly liveAllocs: number;
  readonly liveManagedHandles: number;
  readonly strictInternalLive: number;
  readonly leakSites?: readonly AllocLeakSite[];
}

export interface BackendTestRun {
  readonly snapshots: readonly BackendTestSnapshot[];
  readonly skipped: number;
}

export interface RunTestFileOptions {
  readonly all?: boolean;
  readonly filter?: string;
  readonly backend?: TestBackend;
  readonly session?: TsHostSession;
  readonly tsconfigPath?: string;
  readonly skipTestFiles?: ReadonlySet<string>;
  readonly nativeOptions?: BuildNativeOptions;
  readonly wasmOptions?: BuildWasmOptions;
  /** Forces Wasm `Ring<T>` to use non-COI credit-based `MessagePort` fallback (for testing non-SAB paths). */
  readonly forceMessagePortRing?: boolean;
}

export interface RunTestFileResult {
  readonly diagnostics: Diagnostic[];
  readonly results: TestResult[];
  readonly skipped: number;
  readonly files: readonly string[];
}

export function resolveLocalSpecifier(
  spec: string,
  fromFile: string,
  session?: TsHostSession,
): { readonly kind: "local-ts" | "local-other"; readonly path: string } | undefined {
  const hasFile = (p: string): boolean => {
    if (session?.hasOverlay(p)) return true;
    try {
      return existsSync(p) && statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const isBareDirRef = spec === "." || spec === "..";
  if (!isBareDirRef && !spec.startsWith("./") && !spec.startsWith("../")) return undefined;
  const base = resolve(dirname(fromFile), spec);
  if (!isBareDirRef && hasFile(base)) {
    const real = safeRealpath(base);
    if (isTriadTsFile(real)) return { kind: "local-ts", path: real };
    if (basename(real).toLowerCase().endsWith(".d.ts")) return undefined;
    return { kind: "local-other", path: real };
  }
  if (spec.endsWith(".js") || spec.endsWith(".mjs")) {
    const tsCand = base.slice(0, -extname(base).length) + ".ts";
    if (hasFile(tsCand)) {
      return { kind: "local-ts", path: safeRealpath(tsCand) };
    }
  }
  const tsCands = isBareDirRef ? [join(base, "index.ts")] : [`${base}.ts`, join(base, "index.ts")];
  for (const cand of tsCands) {
    if (hasFile(cand)) {
      return { kind: "local-ts", path: safeRealpath(cand) };
    }
  }
  const otherCands = isBareDirRef
    ? [join(base, "index.mjs"), join(base, "index.js")]
    : [`${base}.mjs`, `${base}.js`, join(base, "index.mjs"), join(base, "index.js")];
  for (const cand of otherCands) {
    if (hasFile(cand)) {
      return { kind: "local-other", path: safeRealpath(cand) };
    }
  }
  return undefined;
}

export function resolveBareSpecifierFrom(spec: string, fromFile: string): string | undefined {
  if (
    spec === "." ||
    spec === ".." ||
    spec.startsWith("node:") ||
    spec.startsWith("./") ||
    spec.startsWith("../") ||
    spec.startsWith("/")
  ) {
    return undefined;
  }
  // Try walking node_modules for ESM exports/module/main first, then Node's CJS resolver as fallback.
  const parts = spec.startsWith("@") ? spec.split("/").slice(0, 2) : spec.split("/").slice(0, 1);
  const pkgName = parts.join("/");
  const subPath = spec.length > pkgName.length ? `.${spec.slice(pkgName.length)}` : ".";
  let cur = dirname(resolve(fromFile));
  while (true) {
    const pkgDir = join(cur, "node_modules", pkgName);
    if (existsSync(join(pkgDir, "package.json"))) {
      const hit = resolvePackageEntryFile(pkgDir, subPath);
      if (hit) return pathToFileURL(hit).href;
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  try {
    const req = createRequire(resolve(fromFile));
    const resolved = req.resolve(spec);
    if (resolved && existsSync(resolved)) {
      return pathToFileURL(safeRealpath(resolved)).href;
    }
  } catch {
    // leave unresolved specifier as-is
  }
  return undefined;
}

const BRIDGE_EXPORTS_TAIL = [
  'export const checkSliceOverlap = inst[Symbol.for("triad.checkSliceOverlap")];',
  'export const liveAllocs = inst[Symbol.for("triad.liveAllocs")];',
  'export const liveManagedHandles = inst[Symbol.for("triad.liveManagedHandles")];',
  'export const allocStats = inst[Symbol.for("triad.allocStats")];',
  'export const allocLeakSites = inst[Symbol.for("triad.allocLeakSites")];',
  'export const setAllocBudget = inst[Symbol.for("triad.setAllocBudget")];',
  'export const consumeOwnedStruct = inst[Symbol.for("triad.consumeOwnedStruct")];',
  'export const packHandle = inst[Symbol.for("triad.packHandle")];',
  'export const unpackHandle = inst[Symbol.for("triad.unpackHandle")];',
  'export const reclaimRingToken = inst[Symbol.for("triad.reclaimRingToken")];',
  'export const rtKernel = inst[Symbol.for("triad.rtKernel")];',
  'export const materializeNative = inst[Symbol.for("triad.materializeNative")];',
  'export const disposeIfOwned = inst[Symbol.for("triad.disposeIfOwned")];',
  "export const run = (fn, ...args) => fn(...args);",
  "let __hostTrapChecker = null;",
  "export const setHostTrapChecker = (fn) => { __hostTrapChecker = fn; };",
  "",
];

function renderNativeBridgeModule(
  coreUrl: string,
  coreInternalUrl: string,
  addonPath: string,
): string {
  return [
    'import { createRequire } from "node:module";',
    `import { trap } from ${JSON.stringify(coreUrl)};`,
    `import { registerActiveNativeInstance } from ${JSON.stringify(coreInternalUrl)};`,
    'const __wInit = globalThis[Symbol.for("triad.workerInit")];',
    `const __addon = createRequire(import.meta.url)(${JSON.stringify(addonPath)});`,
    "export const inst = __addon.createInstance({ trap, ...(__wInit && __wInit.trapBusPtr ? { trapBusPtr: __wInit.trapBusPtr } : {}), ...(__wInit && __wInit.containerIdBase ? { containerIdBase: __wInit.containerIdBase } : {}) });",
    "registerActiveNativeInstance(inst);",
    ...BRIDGE_EXPORTS_TAIL,
    'const __nativeCheckTrapBus = inst[Symbol.for("triad.checkTrapBus")];',
    "export const checkNativeTrapBus = () => __nativeCheckTrapBus();",
    "export const checkTrapBus = () => { if (__hostTrapChecker) __hostTrapChecker(); else __nativeCheckTrapBus(); };",
    'export const trapBusPtr = inst[Symbol.for("triad.trapBusPtr")];',
    'export const retainTrapBus = inst[Symbol.for("triad.retainTrapBus")];',
    'export const releaseTrapBus = inst[Symbol.for("triad.releaseTrapBus")];',
    "export const afterAwait = (v) => { checkTrapBus(); return v; };",
    "",
  ].join("\n");
}

function renderWasmBridgeModule(
  coreUrl: string,
  coreInternalUrl: string,
  wasmRuntimeUrl: string,
  wasmPath: string,
  schemaPath: string,
  forceMessagePortRing: boolean,
): string {
  return [
    'import { readFileSync } from "node:fs";',
    `import { trap } from ${JSON.stringify(coreUrl)};`,
    `import { registerActiveNativeInstance } from ${JSON.stringify(coreInternalUrl)};`,
    `import { instantiateWasmModule } from ${JSON.stringify(wasmRuntimeUrl)};`,
    'const __wInit = globalThis[Symbol.for("triad.workerInit")];',
    `const __schema = JSON.parse(readFileSync(${JSON.stringify(schemaPath)}, "utf8"));`,
    `const __bytes = readFileSync(${JSON.stringify(wasmPath)});`,
    `const __forceMp = ${forceMessagePortRing ? "true" : "Boolean(__wInit && __wInit.forceMessagePortRing)"};`,
    "export const inst = instantiateWasmModule(__bytes, __schema, { trap, forceMessagePortRing: __forceMp, ...(__wInit && __wInit.containerIdBase ? { containerIdBase: __wInit.containerIdBase } : {}) });",
    "registerActiveNativeInstance(inst);",
    ...BRIDGE_EXPORTS_TAIL,
    "export const checkNativeTrapBus = () => {};",
    "export const checkTrapBus = () => { if (__hostTrapChecker) __hostTrapChecker(); };",
    "export const trapBusPtr = 0n;",
    "export const retainTrapBus = () => 0n;",
    "export const releaseTrapBus = () => {};",
    "export const afterAwait = (v) => { checkTrapBus(); return v; };",
    "",
  ].join("\n");
}

function renderJsHostBridgeModule(): string {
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

function findTestFfiCalls(host: TsProjectHost, sf: SourceFile): Node[] {
  const cands: { readonly node: Node; readonly container: Node }[] = [];
  const deferredElemCands: { readonly node: Node; readonly keyExpr: Node; readonly container: Node }[] = [];
  const deferredDestructCands: { readonly lhs: Node; readonly rhs: Node }[] = [];
  const propNameKeys = (name: ts.PropertyName): readonly string[] | undefined => {
    if (name.kind === SyntaxKind.Identifier) return [(name as ts.Identifier).text];
    if (name.kind === SyntaxKind.StringLiteral || name.kind === SyntaxKind.NoSubstitutionTemplateLiteral) {
      return [(name as ts.StringLiteral).text];
    }
    if (name.kind === SyntaxKind.ComputedPropertyName) {
      return extractStringLiteralKeys(host, (name as ts.ComputedPropertyName).expression);
    }
    return undefined;
  };
  const walk = (n: Node): void => {
    if (TYPE_ONLY_NODE_KINDS.has(n.kind)) return;
    if (n.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = n as ts.PropertyAccessExpression;
      if (pa.name.text === "ffi") {
        const reportNode =
          pa.parent?.kind === SyntaxKind.CallExpression &&
          (pa.parent as ts.CallExpression).expression === pa
            ? pa.parent
            : pa;
        cands.push({ node: reportNode, container: unwrapParens(pa.expression) });
      }
    } else if (n.kind === SyntaxKind.ElementAccessExpression) {
      const ea = n as ts.ElementAccessExpression;
      const reportNode =
        ea.parent?.kind === SyntaxKind.CallExpression &&
        (ea.parent as ts.CallExpression).expression === ea
          ? ea.parent
          : ea;
      const staticKey = getStaticStringLiteral(ea.argumentExpression);
      if (staticKey === "ffi") {
        cands.push({ node: reportNode, container: unwrapParens(ea.expression) });
      } else if (staticKey === undefined) {
        deferredElemCands.push({
          node: reportNode,
          keyExpr: ea.argumentExpression,
          container: unwrapParens(ea.expression),
        });
      }
    } else if (n.kind === SyntaxKind.ObjectBindingPattern) {
      const obp = n as ts.ObjectBindingPattern;
      const container =
        obp.parent?.kind === SyntaxKind.VariableDeclaration &&
        (obp.parent as ts.VariableDeclaration).initializer
          ? unwrapParens((obp.parent as ts.VariableDeclaration).initializer!)
          : obp;
      for (const el of obp.elements) {
        if (el.propertyName) {
          const keys = propNameKeys(el.propertyName);
          if (keys?.includes("ffi")) {
            cands.push({ node: el, container });
          }
        } else if (el.name?.kind === SyntaxKind.Identifier && (el.name as ts.Identifier).text === "ffi") {
          cands.push({ node: el, container });
        }
      }
    } else if (n.kind === SyntaxKind.BinaryExpression) {
      const bin = n as ts.BinaryExpression;
      if (bin.operatorToken.kind === SyntaxKind.EqualsToken) {
        const lhs = unwrapParens(bin.left);
        if (lhs.kind === SyntaxKind.ObjectLiteralExpression || lhs.kind === SyntaxKind.ArrayLiteralExpression) {
          deferredDestructCands.push({ lhs, rhs: unwrapParens(bin.right) });
        }
      }
    }
    n.forEachChild(walk);
  };
  walk(sf);
  for (const item of deferredElemCands) {
    if (extractStringLiteralKeys(host, item.keyExpr)?.includes("ffi")) {
      cands.push({ node: item.node, container: item.container });
    }
  }
  const ta = getTypeAnalyzer(host);
  const out: Node[] = [];
  const walkDestructAssignFfi = (lhs: Node, rhsTy: import("./ts-host.ts").Type | undefined): void => {
    if (!rhsTy) return;
    const inner = unwrapParens(lhs);
    if (
      inner.kind === SyntaxKind.BinaryExpression &&
      (inner as ts.BinaryExpression).operatorToken.kind === SyntaxKind.EqualsToken
    ) {
      walkDestructAssignFfi((inner as ts.BinaryExpression).left, rhsTy);
      return;
    }
    if (inner.kind === SyntaxKind.ObjectLiteralExpression) {
      const isTest = ta.isTriadTestType(rhsTy);
      for (const prop of (inner as ts.ObjectLiteralExpression).properties) {
        if (prop.kind === SyntaxKind.ShorthandPropertyAssignment) {
          const sp = prop as ts.ShorthandPropertyAssignment;
          if (isTest && sp.name.kind === SyntaxKind.Identifier && (sp.name as ts.Identifier).text === "ffi") {
            out.push(sp);
          }
        } else if (prop.kind === SyntaxKind.PropertyAssignment) {
          const pa = prop as ts.PropertyAssignment;
          const keys = propNameKeys(pa.name);
          if (!keys) continue;
          if (isTest && keys.includes("ffi")) {
            out.push(pa);
          } else {
            for (const k of keys) {
              const sym = host.getPropertyOfType(rhsTy, k);
              const propTy = sym ? host.getDeclaredSymbolType(sym) : undefined;
              if (propTy) walkDestructAssignFfi(pa.initializer, propTy);
            }
          }
        }
      }
    } else if (inner.kind === SyntaxKind.ArrayLiteralExpression) {
      const elems = ta.getIterableElementTypes(rhsTy, 0, true);
      for (let i = 0; i < (inner as ts.ArrayLiteralExpression).elements.length; i++) {
        const el = (inner as ts.ArrayLiteralExpression).elements[i]!;
        if (el.kind === SyntaxKind.OmittedExpression) continue;
        const elemTy = elems[i] ?? elems[0];
        walkDestructAssignFfi(el.kind === SyntaxKind.SpreadElement ? (el as ts.SpreadElement).expression : el, elemTy);
      }
    }
  };
  for (const item of deferredDestructCands) {
    walkDestructAssignFfi(item.lhs, host.getTypeAtLocation(item.rhs));
  }
  if (cands.length > 0) {
    const { types } = host.batchGetTypes(cands.map((c) => c.container));
    for (let i = 0; i < cands.length; i++) {
      const t = types[i];
      if (t && ta.isTriadTestType(t)) out.push(cands[i]!.node);
    }
  }
  return out;
}

export function transpileIfNodeModulesTs(
  entryPath: string,
  outFileName: string,
  platform: "node" | "neutral",
  tmpDir: string,
): string {
  if (!isTriadTsFile(entryPath) || !isInsideNodeModules(entryPath)) {
    return pathToFileURL(entryPath).href;
  }
  const built = buildSync({
    entryPoints: [entryPath],
    bundle: true,
    format: "esm",
    target: "es2024",
    platform,
    write: false,
    logLevel: "silent",
  });
  const outPath = join(tmpDir, outFileName);
  writeFileSync(outPath, built.outputFiles[0]!.text, "utf8");
  return pathToFileURL(outPath).href;
}

export function resolveCompilerSiblingEntry(baseName: string): string {
  const selfExt = extname(fileURLToPath(import.meta.url));
  const cands =
    selfExt === ".ts"
      ? [`./${baseName}.ts`, `./${baseName}.js`, `./${baseName}.mjs`]
      : [`./${baseName}${selfExt}`, `./${baseName}.js`, `./${baseName}.mjs`, `./${baseName}.ts`];
  return (
    cands.map((rel) => fileURLToPath(new URL(rel, import.meta.url))).find((p) => existsSync(p)) ??
    fileURLToPath(new URL(`./${baseName}.ts`, import.meta.url))
  );
}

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

export function resolveWasmRuntimeEntry(): string {
  return resolveCompilerSiblingEntry("wasm-runtime");
}

type SerializedWorkerError =
  | { readonly errorKind: "native-build" | "wasm-build"; readonly kind: NativeBuildErrorKind; readonly message: string }
  | { readonly errorKind: "error"; readonly name: string; readonly message: string; readonly stack?: string }
  | { readonly errorKind: "raw"; readonly value: unknown };

interface TestExecWorkerInput {
  readonly mode: "js" | "c" | "wasm";
  readonly backend: TestBackend;
  readonly all: boolean;
  readonly entryFile: string;
  readonly absEntry: string;
  readonly graphFiles: readonly string[];
  readonly outUrlByFileEntries: readonly (readonly [string, string])[];
  readonly coreUrl: string;
  readonly coreInternalUrl: string;
  readonly workerUrl: string;
  readonly spawnHostUrl?: string;
  readonly nativeUrl?: string;
  readonly hasNativeRuntime: boolean;
  readonly forceMessagePortRing: boolean;
  readonly filter?: string;
}

type TestExecWorkerReply =
  | { readonly ok: true; readonly run: BackendTestRun }
  | { readonly ok: false; readonly err: SerializedWorkerError };

function rehydrateWorkerError(err: SerializedWorkerError): unknown {
  if (err.errorKind === "raw") return err.value;
  if (err.errorKind === "error") {
    const e = new Error(err.message);
    e.name = err.name;
    if (err.stack !== undefined) e.stack = err.stack;
    return e;
  }
  return err.errorKind === "wasm-build"
    ? new WasmBuildError(err.kind, err.message)
    : new NativeBuildError(err.kind, err.message);
}

function renderTestExecWorkerModule(): string {
  return [
    'import { parentPort, workerData } from "node:worker_threads";',
    "",
    "class TaggedWorkerError extends Error {",
    "  constructor(payload) {",
    '    super(payload.errorKind === "raw" ? String(payload.value) : payload.message);',
    "    this.payload = payload;",
    "  }",
    "}",
    "",
    "function serializeWorkerError(err) {",
    "  if (err instanceof TaggedWorkerError) return err.payload;",
    "  if (err instanceof Error) {",
    '    return { errorKind: "error", name: err.name, message: err.message, ...(err.stack !== undefined ? { stack: err.stack } : {}) };',
    "  }",
    '  return { errorKind: "raw", value: err };',
    "}",
    "",
    "async function executeTestWorker(input) {",
    "  const { mode, backend, all, entryFile, absEntry, graphFiles, outUrlByFileEntries, coreUrl, coreInternalUrl, workerUrl, spawnHostUrl, nativeUrl, hasNativeRuntime, forceMessagePortRing, filter } = input;",
    "  const outUrlByFile = new Map(outUrlByFileEntries);",
    "  const coreMod = await import(coreUrl);",
    "  const coreInternalMod = await import(coreInternalUrl);",
    "  let spawnHost;",
    "  let registeredNativeInst;",
    "  let nativeMod;",
    "  try {",
    "    if (nativeUrl) {",
    "      try {",
    "        nativeMod = await import(nativeUrl);",
    "        registeredNativeInst = nativeMod.inst;",
    "      } catch (e) {",
    '        const errName = e && typeof e === "object" ? e.name : undefined;',
    '        const errKind = e && typeof e === "object" && e.kind === "toolchain" ? "toolchain" : "compile";',
    "        const msg = e instanceof Error ? e.message : String(e);",
    '        if (errName === "WasmBuildError") throw new TaggedWorkerError({ errorKind: "wasm-build", kind: errKind, message: msg });',
    '        if (errName === "NativeBuildError") throw new TaggedWorkerError({ errorKind: "native-build", kind: errKind, message: msg });',
    '        if (mode === "wasm") throw new TaggedWorkerError({ errorKind: "wasm-build", kind: "compile", message: `Wasm backend: failed to load or instantiate Wasm module: ${msg}` });',
    '        if (mode === "c") throw new TaggedWorkerError({ errorKind: "native-build", kind: "compile", message: `C backend: failed to load or instantiate Node-API addon: ${msg}` });',
    "        throw e;",
    "      }",
    "    }",
    "",
    "    let makeSpawnHost;",
    "    if (spawnHostUrl) {",
    "      const { createNodeSpawnHost } = await import(spawnHostUrl);",
    "      makeSpawnHost = () => createNodeSpawnHost({",
    "        workerUrl,",
    "        getInst: () => nativeMod?.inst,",
    "        getTrapBusPtr: () => nativeMod?.trapBusPtr ?? 0n,",
    "        retainTrapBus: () => nativeMod?.retainTrapBus() ?? 0n,",
    "        releaseTrapBus: () => nativeMod?.releaseTrapBus(),",
    "        checkNativeTrapBus: () => nativeMod?.checkNativeTrapBus(),",
    "        forceMessagePortRing,",
    "      });",
    "    } else {",
    "      makeSpawnHost = () => {",
    "        let stopped = false;",
    "        const failIso = () => coreMod.trap(",
    '          stopped ? "T008" : "T006",',
    '          stopped ? "cannot spawn isolate on stopped Spawn host" : "Spawn.isolate requires a statically registered top-level managed function",',
    "        );",
    "        return { spawn: { isolate: failIso, isolateWithAlloc: failIso }, checkTrap() { nativeMod?.checkNativeTrapBus?.(); }, async stop() { stopped = true; } };",
    "      };",
    "    }",
    "    spawnHost = makeSpawnHost();",
    "    let needFreshSpawnHost = false;",
    "    const getSpawnHost = () => {",
    "      if (needFreshSpawnHost) {",
    "        needFreshSpawnHost = false;",
    "        spawnHost = makeSpawnHost();",
    "      }",
    "      return spawnHost;",
    "    };",
    "    const stopIsolatesHook = async () => {",
    "      await spawnHost.stop();",
    "      needFreshSpawnHost = true;",
    "    };",
    "    nativeMod?.setHostTrapChecker(() => spawnHost.checkTrap());",
    "",
    "    const normalizeResult = (r) => {",
    "      if (all) return r;",
    "      const { file: _f, ...rest } = r;",
    "      return rest;",
    "    };",
    "    const captureSnap = (r) => {",
    "      const liveAllocs = hasNativeRuntime && nativeMod?.liveAllocs ? nativeMod.liveAllocs() : 0;",
    "      const liveManagedHandles = hasNativeRuntime && nativeMod?.liveManagedHandles ? nativeMod.liveManagedHandles() : 0;",
    "      const strictInternalLive = liveAllocs - liveManagedHandles;",
    "      const leakSites = hasNativeRuntime && nativeMod?.allocLeakSites && (strictInternalLive !== 0 || (liveManagedHandles === 0 && liveAllocs !== 0))",
    "        ? nativeMod.allocLeakSites()",
    "        : undefined;",
    "      return { result: r, liveAllocs, liveManagedHandles, strictInternalLive, ...(leakSites && leakSites.length > 0 ? { leakSites } : {}) };",
    "    };",
    "    const budgetCtrl = hasNativeRuntime && nativeMod",
    "      ? coreInternalMod.createAllocBudgetController(() => nativeMod.allocStats(), (liveLim, totalLim, forbidAny) => nativeMod.setAllocBudget(liveLim, totalLim, forbidAny))",
    "      : undefined;",
    "    const makeFfiCap = () => coreInternalMod.createHostFfi();",
    "    const allocHooks = hasNativeRuntime && nativeMod && budgetCtrl",
    "      ? {",
    "          allocStats: () => nativeMod.allocStats(),",
    "          withAllocBudget: budgetCtrl.withAllocBudget,",
    '          ...(mode === "c" ? { ffi: makeFfiCap } : {}),',
    "          spawn: () => getSpawnHost().spawn,",
    "          stopIsolates: stopIsolatesHook,",
    "          checkTrapBus: () => spawnHost.checkTrap(),",
    "          ...(nativeMod.materializeNative ? { materializeNative: nativeMod.materializeNative } : {}),",
    "          ...(nativeMod.disposeIfOwned ? { disposeIfOwned: nativeMod.disposeIfOwned } : {}),",
    "        }",
    "      : {",
    "          allocStats: () => ({ liveAllocs: 0, liveBytes: 0, peakBytes: 0, totalAllocs: 0, totalAllocBytes: 0, totalReallocs: 0 }),",
    "          withAllocBudget: (_opts, fn) => fn(),",
    '          ...(backend === "c" ? { ffi: makeFfiCap } : {}),',
    "          spawn: () => getSpawnHost().spawn,",
    "          stopIsolates: stopIsolatesHook,",
    "          checkTrapBus: () => spawnHost.checkTrap(),",
    "        };",
    "    const buildModuleTrapSnap = (trapped, suffix = \"\") => {",
    "      const modFailure = {",
    "        ...(all ? { file: trapped.pos?.file ?? entryFile } : {}),",
    '        name: "<module>",',
    "        ok: false,",
    "        failure: `${trapped.message}${suffix}`,",
    "        trap: { code: trapped.code, ...(trapped.pos ? { pos: trapped.pos } : {}) },",
    "        ...(trapped.pos ? { pos: trapped.pos } : {}),",
    "      };",
    "      return { snapshots: [captureSnap(modFailure)], skipped: 0 };",
    "    };",
    "",
    "    coreInternalMod.clearTests();",
    "    try {",
    "      try {",
    "        const rejected = await coreInternalMod.capturing(async () => {",
    "          await import(outUrlByFile.get(absEntry));",
    "          if (all) {",
    "            for (const f of graphFiles) {",
    "              if (f !== absEntry) await import(outUrlByFile.get(f));",
    "            }",
    "          }",
    "        });",
    "        if (rejected.length > 0) {",
    "          const nonTrap = rejected.find((r) => coreMod.asTrap(r) === undefined);",
    "          if (nonTrap !== undefined) throw nonTrap;",
    "          if (rejected.length === 1) throw rejected[0];",
    "          const extra = rejected.length - 1;",
    '          return buildModuleTrapSnap(coreMod.asTrap(rejected[0]), ` (+${extra} more unhandled rejection${extra === 1 ? "" : "s"})`);',
    "        }",
    "      } catch (x) {",
    "        const trapped = coreMod.asTrap(x);",
    "        if (!trapped) throw x;",
    "        return buildModuleTrapSnap(trapped);",
    "      }",
    "      const total = coreInternalMod.registeredTestCount();",
    "      const snapshots = [];",
    "      await coreInternalMod.runTests(filter, (r) => { snapshots.push(captureSnap(normalizeResult(r))); }, allocHooks);",
    "      return { snapshots, skipped: total - snapshots.length };",
    "    } finally {",
    "      coreInternalMod.clearTests();",
    "    }",
    "  } finally {",
    "    try { nativeMod?.setHostTrapChecker?.(null); } catch {}",
    "    if (spawnHost) { try { await spawnHost.stop(); } catch {} }",
    "    if (registeredNativeInst) { try { coreInternalMod.unregisterActiveNativeInstance(registeredNativeInst); } catch {} }",
    "  }",
    "}",
    "",
    "if (parentPort) {",
    "  void (async () => {",
    "    let reply;",
    "    try {",
    "      reply = { ok: true, run: await executeTestWorker(workerData) };",
    "    } catch (e) {",
    "      reply = { ok: false, err: serializeWorkerError(e) };",
    "    }",
    "    try {",
    "      parentPort.postMessage(reply);",
    "    } catch (cloneErr) {",
    "      parentPort.postMessage({",
    "        ok: false,",
    '        err: { errorKind: "error", name: "Error", message: !reply.ok && reply.err.errorKind === "raw" ? String(reply.err.value) : cloneErr instanceof Error ? cloneErr.message : String(cloneErr) },',
    "      });",
    "    }",
    "  })();",
    "}",
    "",
  ].join("\n");
}

export function collectLocalTsGraph(
  entryFile: string,
  session: TsHostSession,
  tsconfigPath?: string,
): string[] {
  const absEntry = resolve(entryFile);
  const visitedReal = new Set<string>([safeRealpath(absEntry)]);
  const ordered: string[] = [absEntry];
  let frontier: string[] = [absEntry];

  const addLocalDep = (spec: string, fromFile: string, nextFrontier: string[]): void => {
    const local = resolveLocalSpecifier(spec, fromFile, session);
    if (local?.kind !== "local-ts") return;
    if (visitedReal.has(local.path)) return;
    visitedReal.add(local.path);
    ordered.push(local.path);
    nextFrontier.push(local.path);
  };

  while (frontier.length > 0) {
    const opened = session.openForFiles(frontier, tsconfigPath);
    const nextFrontier: string[] = [];
    for (const file of frontier) {
      const host = opened.hostsByFile.get(file);
      const sf = host?.getSourceFile(file);
      if (!sf) continue;
      for (const lit of collectModuleSpecifiers(sf)) {
        addLocalDep(lit.text, file, nextFrontier);
      }
      // Also discover static dynamic `import("./local.ts")` calls.
      const scanDyn = (n: Node): void => {
        if (
          n.kind === SyntaxKind.CallExpression &&
          (n as ts.CallExpression).expression.kind === SyntaxKind.ImportKeyword &&
          (n as ts.CallExpression).arguments[0]?.kind === SyntaxKind.StringLiteral
        ) {
          const lit = (n as ts.CallExpression).arguments[0] as ts.StringLiteral;
          addLocalDep(lit.text, file, nextFrontier);
        }
        n.forEachChild(scanDyn);
      };
      scanDyn(sf);
    }
    frontier = nextFrontier;
  }

  return ordered;
}

// Serialize in-process test runs so shared `@triad/core` test registry and unhandledRejection hooks never interleave.
let testRunQueue: Promise<unknown> = Promise.resolve();
export function runExclusive<T>(fn: () => Promise<T>): Promise<T> {
  const next = testRunQueue.then(fn);
  testRunQueue = next.catch(() => undefined);
  return next;
}

/** Checks, compiles (`esbuild.transformSync`), and executes `test(...)` cases for a TriadScript `.ts` entry file. */
export function runTestFile(
  entryFile: string,
  opts?: RunTestFileOptions,
): Promise<RunTestFileResult> {
  return runExclusive(() => runTestFileNow(entryFile, opts));
}

function samePos(a?: Pos, b?: Pos): boolean {
  if (a === undefined && b === undefined) return true;
  if (a === undefined || b === undefined) return false;
  return a.file === b.file && a.line === b.line && a.col === b.col;
}

function summarizeBackendSnap(s: BackendTestSnapshot): Record<string, unknown> {
  return {
    ok: s.result.ok,
    ...(s.result.failure !== undefined ? { failure: s.result.failure } : {}),
    ...(s.result.trap !== undefined ? { trap: s.result.trap } : {}),
    ...(s.result.pos !== undefined ? { pos: s.result.pos } : {}),
    ...(s.result.detail !== undefined ? { detail: s.result.detail } : {}),
    liveAllocs: s.liveAllocs,
    liveManagedHandles: s.liveManagedHandles,
    strictInternalLive: s.strictInternalLive,
    ...(s.leakSites && s.leakSites.length > 0 ? { leakSites: s.leakSites } : {}),
  };
}

/**
 * Compares C vs Wasm backend test runs for `--backend=both` differential verification.
 * Checks `ok`, `trap` (`code` + `pos`), `strict_internal_live` (`live_allocs - live_managed_handles === 0`),
 * and `live_allocs` when all managed handles have been disposed.
 */
export function compareDifferentialBackendRuns(
  cRun: BackendTestRun,
  wRun: BackendTestRun,
): { readonly results: TestResult[]; readonly skipped: number } {
  const results: TestResult[] = [];
  const count = Math.max(cRun.snapshots.length, wRun.snapshots.length);
  for (let i = 0; i < count; i++) {
    const cs = cRun.snapshots[i];
    const ws = wRun.snapshots[i];
    if (!cs || !ws || cs.result.name !== ws.result.name || cs.result.file !== ws.result.file) {
      const file = cs?.result.file ?? ws?.result.file;
      results.push({
        ...(file !== undefined ? { file } : {}),
        name: cs?.result.name ?? ws?.result.name ?? "<backend-mismatch>",
        ok: false,
        failure: "backend mismatch (c vs wasm): test list diverged",
        detail: {
          kind: "backend-mismatch",
          c: cs ? summarizeBackendSnap(cs) : null,
          wasm: ws ? summarizeBackendSnap(ws) : null,
        },
      });
      continue;
    }

    const reasons: string[] = [];
    if (cs.result.ok !== ws.result.ok) {
      reasons.push(`ok differs (c=${cs.result.ok}, wasm=${ws.result.ok})`);
    }
    const cTrap = cs.result.trap;
    const wTrap = ws.result.trap;
    if ((cTrap?.code ?? null) !== (wTrap?.code ?? null)) {
      reasons.push(`trap code differs (c=${cTrap?.code ?? "none"}, wasm=${wTrap?.code ?? "none"})`);
    } else if (cTrap && wTrap && !samePos(cTrap.pos, wTrap.pos)) {
      reasons.push("trap pos differs");
    }
    if (!cs.result.ok && !ws.result.ok && !cTrap && !wTrap) {
      if (
        cs.result.failure !== ws.result.failure ||
        !samePos(cs.result.pos, ws.result.pos) ||
        !deepEq(cs.result.detail, ws.result.detail)
      ) {
        reasons.push("failure differs");
      }
    }
    if (
      cs.liveAllocs < 0 ||
      ws.liveAllocs < 0 ||
      cs.liveManagedHandles < 0 ||
      ws.liveManagedHandles < 0
    ) {
      reasons.push(
        `negative allocation counter (c=${cs.liveAllocs}/${cs.liveManagedHandles}, wasm=${ws.liveAllocs}/${ws.liveManagedHandles})`,
      );
    }
    if (cs.strictInternalLive !== 0 || ws.strictInternalLive !== 0) {
      reasons.push(
        `strict_internal_live non-zero (c=${cs.strictInternalLive}, wasm=${ws.strictInternalLive})`,
      );
    }
    if (cs.liveManagedHandles !== ws.liveManagedHandles) {
      reasons.push(
        `live_managed_handles mismatch (c=${cs.liveManagedHandles}, wasm=${ws.liveManagedHandles})`,
      );
    }
    if (
      cs.liveAllocs !== ws.liveAllocs ||
      (cs.liveManagedHandles === 0 && ws.liveManagedHandles === 0 && cs.liveAllocs !== 0)
    ) {
      reasons.push(
        `live_allocs mismatch (c=${cs.liveAllocs}, wasm=${ws.liveAllocs})`,
      );
    }

    if (reasons.length > 0) {
      results.push({
        ...(cs.result.file !== undefined ? { file: cs.result.file } : {}),
        name: cs.result.name,
        ok: false,
        failure: `backend mismatch (c vs wasm): ${reasons.join("; ")}`,
        detail: {
          kind: "backend-mismatch",
          c: summarizeBackendSnap(cs),
          wasm: summarizeBackendSnap(ws),
        },
      });
    } else {
      results.push(cs.result);
    }
  }
  if (cRun.skipped !== wRun.skipped) {
    results.push({
      name: "<skipped>",
      ok: false,
      failure: `backend mismatch (c vs wasm): skipped count differs (c=${cRun.skipped}, wasm=${wRun.skipped})`,
      detail: {
        kind: "backend-mismatch",
        c: { skipped: cRun.skipped },
        wasm: { skipped: wRun.skipped },
      },
    });
  }
  return { results, skipped: cRun.skipped };
}

export function collectE4009Diagnostics(
  graphFiles: readonly string[],
  hostsByFile: ReadonlyMap<string, TsProjectHost>,
  strictByFile: ReadonlyMap<string, import("./strict-context.ts").StrictCheckResult>,
  reasonLabel: string,
): Diagnostic[] {
  const e4009: Diagnostic[] = [];
  for (const f of graphFiles) {
    const absF = resolve(f);
    const host = hostsByFile.get(absF);
    const sf = host?.getSourceFile(absF);
    const strict = strictByFile.get(absF);
    if (!host || !sf || !strict) continue;
    const file = safeRealpath(sf.fileName);
    for (const stmt of sf.statements) {
      if (stmt.kind === SyntaxKind.ImportDeclaration) {
        const ms = (stmt as ts.ImportDeclaration).moduleSpecifier;
        if (ms.kind === SyntaxKind.StringLiteral && (ms as ts.StringLiteral).text.startsWith("c:")) {
          e4009.push({
            code: "E4009",
            severity: "error",
            message: `C FFI import '${(ms as ts.StringLiteral).text}' requires '--backend=c' (cannot run on '${reasonLabel}')`,
            file,
            range: rangeOfNode(sf, stmt),
            data: { target: reasonLabel, feature: "c-import" },
          });
        }
      }
    }
    for (const op of strict.unsafeOps) {
      e4009.push({
        code: "E4009",
        severity: "error",
        message: `C-only unsafe operation requires '--backend=c' (cannot run on '${reasonLabel}')`,
        file,
        range: rangeOfNode(sf, op.node),
        data: { target: reasonLabel, feature: "unsafe" },
      });
    }
    for (const body of strict.checkedBodies) {
      if (
        body.unsafe ||
        body.params.some((p) => hasAnyPtrOrCHandleStrictType(p.type)) ||
        hasAnyPtrOrCHandleStrictType(body.ret)
      ) {
        e4009.push({
          code: "E4009",
          severity: "error",
          message: `Function '${body.fnName}' uses C-only unsafe/FFI features and requires '--backend=c' (cannot run on '${reasonLabel}')`,
          file,
          range: rangeOfNode(sf, body.fnDecl),
          data: { target: reasonLabel, feature: "unsafe-fn", fn: body.fnName },
        });
      }
    }
    for (const ffiCall of findTestFfiCalls(host, sf)) {
      e4009.push({
        code: "E4009",
        severity: "error",
        message: `'t.ffi()' requires '--backend=c' (cannot run on '${reasonLabel}')`,
        file,
        range: rangeOfNode(sf, ffiCall),
        data: { target: reasonLabel, feature: "t.ffi" },
      });
    }
  }
  return e4009;
}

export function collectIsolateEntryNamesByFile(
  graphFiles: readonly string[],
  strictByFile: ReadonlyMap<string, import("./strict-context.ts").StrictCheckResult>,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const f of graphFiles) {
    const strict = strictByFile.get(resolve(f));
    if (!strict) continue;
    for (const fnDecl of strict.isolateEntries) {
      if (!fnDecl.name) continue;
      const declFile = safeRealpath(fnDecl.getSourceFile().fileName);
      let set = out.get(declFile);
      if (!set) {
        set = new Set<string>();
        out.set(declFile, set);
      }
      set.add(fnDecl.name.text);
    }
  }
  return out;
}

export function prepareTempCoreModules(
  baseDir: string,
  tmpDir: string,
): { readonly coreUrl: string; readonly coreInternalUrl: string } {
  const coreEntry = resolveTriadCoreEntry(baseDir);
  const coreInternalEntry = resolveTriadCoreInternalEntry(baseDir);
  // Node forbids native TS type stripping under node_modules; transpile .ts entries into tmpDir.
  return {
    coreUrl: transpileIfNodeModulesTs(coreEntry, "__triad_core.mjs", "node", tmpDir),
    coreInternalUrl: transpileIfNodeModulesTs(
      coreInternalEntry,
      "__triad_core_internal.mjs",
      "node",
      tmpDir,
    ),
  };
}

export interface TempManagedGraphEmitOptions {
  readonly tmpDir: string;
  readonly graphFiles: readonly string[];
  readonly session: TsHostSession;
  readonly checked: ReturnType<typeof checkFilesWithStrict>;
  readonly ir: ReturnType<typeof lowerCheckedProgramToIr>;
  readonly coreUrl: string;
  readonly coreInternalUrl: string;
  readonly nativeUrl: string | undefined;
  readonly sourcemap: "inline" | false;
  readonly shouldIncludeTests: (absF: string, realF: string) => boolean;
  readonly getDisplayFile: (absF: string, realF: string) => string;
  readonly getExtraEmitOptions?: (
    absF: string,
    realF: string,
    fileIdx: number,
  ) => Partial<Parameters<typeof emitManagedJs>[2]>;
}

export function emitTempManagedGraph(opts: TempManagedGraphEmitOptions): {
  readonly outUrlByFile: Map<string, string>;
  readonly outPathByFile: Map<string, string>;
} {
  const {
    tmpDir,
    graphFiles,
    session,
    checked,
    ir,
    coreUrl,
    coreInternalUrl,
    nativeUrl,
    sourcemap,
    shouldIncludeTests,
    getDisplayFile,
    getExtraEmitOptions,
  } = opts;
  const outUrlByFile = new Map<string, string>();
  const outPathByFile = new Map<string, string>();
  const canonicalToGraph = new Map<string, string>();
  for (let i = 0; i < graphFiles.length; i++) {
    const f = graphFiles[i]!;
    const stem = basename(f, ".ts").replace(/[^a-zA-Z0-9._-]/g, "_");
    const outPath = join(tmpDir, `m${i}_${stem}.mjs`);
    outPathByFile.set(f, outPath);
    outUrlByFile.set(f, pathToFileURL(outPath).href);
    canonicalToGraph.set(safeRealpath(f), f);
  }
  for (let fi = 0; fi < graphFiles.length; fi++) {
    const f = graphFiles[fi]!;
    const absF = resolve(f);
    const host = checked.hostsByFile.get(absF)!;
    const strict = checked.strictByFile.get(absF);
    const realF = safeRealpath(absF);
    const extra = getExtraEmitOptions?.(absF, realF, fi);
    const emitted = emitManagedJs(host, absF, {
      includeTests: shouldIncludeTests(f, realF),
      displayFile: getDisplayFile(f, realF),
      coreSpecifier: coreUrl,
      coreInternalSpecifier: coreInternalUrl,
      sourcemap,
      ...(nativeUrl
        ? {
            native: {
              specifier: nativeUrl,
              ir,
              ...(strict ? { strict } : {}),
              checkTrapBus: true,
            },
          }
        : {}),
      resolveImport(spec, fromFile) {
        if (spec === "@triad/core") return coreUrl;
        if (spec === "@triad/core/internal") return coreInternalUrl;
        const local = resolveLocalSpecifier(spec, fromFile, session);
        if (local) {
          if (local.kind === "local-ts") {
            const targetGraphFile = canonicalToGraph.get(local.path) ?? resolve(local.path);
            return outUrlByFile.get(targetGraphFile);
          }
          return pathToFileURL(local.path).href;
        }
        return resolveBareSpecifierFrom(spec, fromFile);
      },
      ...extra,
    });
    writeFileSync(outPathByFile.get(f)!, emitted.code, "utf8");
  }
  return { outUrlByFile, outPathByFile };
}

async function runTestFileNow(
  entryFile: string,
  opts?: RunTestFileOptions,
): Promise<RunTestFileResult> {
  const absEntry = resolve(entryFile);
  const ownSession = opts?.session === undefined;
  const session = opts?.session ?? createTsSession();
  const all = opts?.all ?? false;
  const backend: TestBackend = opts?.backend ?? "c";

  try {
    const graphFiles = collectLocalTsGraph(absEntry, session, opts?.tsconfigPath);
    const checked = checkFilesWithStrict(graphFiles, {
      session,
      ...(opts?.tsconfigPath ? { tsconfigPath: opts.tsconfigPath } : {}),
    });
    const diagnostics = dedupeDiagnostics(checked.diagnostics);
    if (diagnostics.some((d) => d.severity === "error")) {
      return { diagnostics, results: [], skipped: 0, files: graphFiles };
    }

    if (backend === "wasm" || backend === "both") {
      const e4009 = collectE4009Diagnostics(
        graphFiles,
        checked.hostsByFile,
        checked.strictByFile,
        `--backend=${backend}`,
      );
      if (e4009.length > 0) {
        return {
          diagnostics: dedupeDiagnostics([...diagnostics, ...e4009]),
          results: [],
          skipped: 0,
          files: graphFiles,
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
    const ir = lowerCheckedProgramToIr(irEntries);
    const canonicalSkip = new Set<string>();
    for (const s of opts?.skipTestFiles ?? []) {
      canonicalSkip.add(safeRealpath(s));
    }

    const isolateEntryNamesByFile = collectIsolateEntryNamesByFile(graphFiles, checked.strictByFile);
    const hasIsolates = isolateEntryNamesByFile.size > 0;

    const forAllNativeByKey = new Map<string, StrictType>();
    for (const f of graphFiles) {
      const absF = resolve(f);
      const realF = safeRealpath(absF);
      const includeFileTests = all ? !canonicalSkip.has(realF) : f === absEntry;
      const calls = checked.forAllCallsByFile.get(absF);
      if (!calls) continue;
      for (const info of calls.values()) {
        if (!includeFileTests && info.inTopLevelTest) continue;
        for (const nt of info.nativeTypes) {
          const k = canonicalStrictTypeKey(nt);
          if (!forAllNativeByKey.has(k)) forAllNativeByKey.set(k, nt);
        }
      }
    }
    const forAllNativeTypes = [...forAllNativeByKey.values()];

    const runSingleBackend = async (mode: "js" | "c" | "wasm"): Promise<BackendTestRun> => {
      const tmpDir = mkdtempSync(join(tmpdir(), `triad-test-${mode}-`));
      try {
        const { coreUrl, coreInternalUrl } = prepareTempCoreModules(dirname(absEntry), tmpDir);
        const workerPath = join(tmpDir, "__triad_worker.mjs");
        writeFileSync(workerPath, renderNodeWorkerBootstrapModule(coreUrl, coreInternalUrl), "utf8");
        const workerUrl = pathToFileURL(workerPath).href;

        const hasNativeRuntime = mode === "c" || mode === "wasm";
        let nativeUrl: string | undefined;
        if (mode === "c") {
          const cSource = emitNodeAddonC(
            ir,
            forAllNativeTypes.length > 0 ? { extraNativeTypes: forAllNativeTypes } : undefined,
          );
          const irPkgs = [...new Set((ir.cSpecs ?? []).map((s) => s.pkg))];
          const mergedPkgs = [...new Set([...(opts?.nativeOptions?.cPackages ?? []), ...irPkgs])];
          const built = buildNativeAddon(cSource, {
            ...opts?.nativeOptions,
            ...(mergedPkgs.length > 0 ? { cPackages: mergedPkgs } : {}),
          });
          const nativePath = join(tmpDir, "__triad_native.mjs");
          writeFileSync(nativePath, renderNativeBridgeModule(coreUrl, coreInternalUrl, built.path), "utf8");
          nativeUrl = pathToFileURL(nativePath).href;
        } else if (mode === "wasm") {
          const wasmBundle = emitWasmBundle(
            ir,
            forAllNativeTypes.length > 0 ? { extraNativeTypes: forAllNativeTypes } : undefined,
          );
          const built = buildWasmBinary(wasmBundle.code, opts?.wasmOptions);
          const schemaPath = join(tmpDir, "__triad_wasm_schema.json");
          writeFileSync(schemaPath, JSON.stringify(wasmBundle.schema), "utf8");

          const wasmRtPath = resolveWasmRuntimeEntry();
          const wasmRuntimeUrl = transpileIfNodeModulesTs(
            wasmRtPath,
            "__triad_wasm_rt.mjs",
            "neutral",
            tmpDir,
          );

          const nativePath = join(tmpDir, "__triad_native.mjs");
          writeFileSync(
            nativePath,
            renderWasmBridgeModule(
              coreUrl,
              coreInternalUrl,
              wasmRuntimeUrl,
              built.path,
              schemaPath,
              Boolean(opts?.forceMessagePortRing),
            ),
            "utf8",
          );
          nativeUrl = pathToFileURL(nativePath).href;
        } else if (hasIsolates) {
          const nativePath = join(tmpDir, "__triad_native.mjs");
          writeFileSync(nativePath, renderJsHostBridgeModule(), "utf8");
          nativeUrl = pathToFileURL(nativePath).href;
        }

        const { outUrlByFile } = emitTempManagedGraph({
          tmpDir,
          graphFiles,
          session,
          checked,
          ir,
          coreUrl,
          coreInternalUrl,
          nativeUrl,
          sourcemap: "inline",
          shouldIncludeTests: (f, realF) => (all ? !canonicalSkip.has(realF) : f === absEntry),
          getDisplayFile: (f) => (f === absEntry ? entryFile : f),
          getExtraEmitOptions: (_f, realF, fi) => {
            const fileIsoNames = isolateEntryNamesByFile.get(realF);
            const fileForAllCalls = checked.forAllCallsByFile.get(resolve(graphFiles[fi]!));
            return {
              ...(fileIsoNames && fileIsoNames.size > 0
                ? { isolateEntryNames: fileIsoNames, isolatePrefix: `m${fi}_` }
                : {}),
              ...(fileForAllCalls && fileForAllCalls.size > 0 ? { forAllCalls: fileForAllCalls } : {}),
            };
          },
        });

        const spawnHostUrl = hasIsolates
          ? pathToFileURL(
              await bundleTempCoreSibling(
                "spawn-node",
                "__triad_spawn_host.mjs",
                coreUrl,
                coreInternalUrl,
                tmpDir,
              ),
            ).href
          : undefined;
        const execWorkerPath = join(tmpDir, "__triad_test_exec.mjs");
        writeFileSync(execWorkerPath, renderTestExecWorkerModule(), "utf8");
        const input: TestExecWorkerInput = {
          mode,
          backend,
          all,
          entryFile,
          absEntry,
          graphFiles,
          outUrlByFileEntries: [...outUrlByFile.entries()],
          coreUrl,
          coreInternalUrl,
          workerUrl,
          ...(spawnHostUrl !== undefined ? { spawnHostUrl } : {}),
          ...(nativeUrl !== undefined ? { nativeUrl } : {}),
          hasNativeRuntime,
          forceMessagePortRing: Boolean(opts?.forceMessagePortRing),
          ...(opts?.filter !== undefined ? { filter: opts.filter } : {}),
        };
        const worker = new Worker(execWorkerPath, { workerData: input, execArgv: [] });
        try {
          const reply = await new Promise<TestExecWorkerReply>((resolveRun, rejectRun) => {
            let settled = false;
            const cleanup = (): void => {
              worker.off("message", onMessage);
              worker.off("error", onError);
              worker.off("exit", onExit);
            };
            const onMessage = (msg: TestExecWorkerReply): void => {
              if (settled) return;
              settled = true;
              cleanup();
              resolveRun(msg);
            };
            const onError = (err: Error): void => {
              if (settled) return;
              settled = true;
              cleanup();
              rejectRun(err);
            };
            const onExit = (code: number): void => {
              if (settled) return;
              settled = true;
              cleanup();
              rejectRun(new Error(`test worker exited unexpectedly (code ${code})`));
            };
            worker.on("message", onMessage);
            worker.on("error", onError);
            worker.on("exit", onExit);
          });
          if (!reply.ok) {
            throw rehydrateWorkerError(reply.err);
          }
          return reply.run;
        } finally {
          await worker.terminate();
        }
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    // Pure-managed programs (`ir.fns.length === 0 && forAllNativeTypes.length === 0`) skip native/wasm compilation and run once as JS.
    if (ir.fns.length === 0 && forAllNativeTypes.length === 0) {
      const jsRun = await runSingleBackend("js");
      return {
        diagnostics,
        results: jsRun.snapshots.map((s) => s.result),
        skipped: jsRun.skipped,
        files: graphFiles,
      };
    }

    if (backend === "c" || backend === "wasm") {
      const run = await runSingleBackend(backend);
      return {
        diagnostics,
        results: run.snapshots.map((s) => {
          if (s.strictInternalLive === 0 || !s.result.ok) return s.result;
          return {
            ...(s.result.file !== undefined ? { file: s.result.file } : {}),
            name: s.result.name,
            ok: false,
            failure: `native internal allocation leak (${backend}): strictInternalLive=${s.strictInternalLive}`,
            detail: {
              kind: "alloc-leak",
              backend,
              liveAllocs: s.liveAllocs,
              liveManagedHandles: s.liveManagedHandles,
              strictInternalLive: s.strictInternalLive,
              ...(s.leakSites && s.leakSites.length > 0 ? { leakSites: s.leakSites } : {}),
            },
          };
        }),
        skipped: run.skipped,
        files: graphFiles,
      };
    }

    const cRun = await runSingleBackend("c");
    const wRun = await runSingleBackend("wasm");
    const diff = compareDifferentialBackendRuns(cRun, wRun);
    return { diagnostics, results: diff.results, skipped: diff.skipped, files: graphFiles };
  } finally {
    if (ownSession) session.close();
  }
}
