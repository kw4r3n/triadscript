// Multi-file TriadScript test runner: local TS import graph collection, overlay+strict checking,
// 1-TU IR lowering, C (Node-API) and freestanding Wasm backend compilation, and `--backend=both`
// differential verification.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deepEq, type Pos, type TestResult } from "@kw4r3n/triad-core";
export { createAllocBudgetController, type AllocBudgetController } from "@kw4r3n/triad-core/internal";
import { getStaticStringLiteral } from "./ast-utils.ts";
import { dedupeDiagnostics, type Diagnostic } from "./diagnostics.ts";
import { emitNodeAddonC } from "./emit-c-napi.ts";
import { emitWasmBundle } from "./emit-c-wasm.ts";
import { emitManagedJs } from "./emit-managed.ts";
import {
  bundleTempCoreSibling,
  createTempTriadModuleResolver,
  openWorkerChannel,
  prepareTempCoreModules,
  renderTempNativeBridgeModule,
  resolveCompilerSiblingEntry,
  transpileIfNodeModulesTs,
} from "./exec-bridge.ts";
import { lowerCheckedProgramToIr } from "./ir-lower.ts";
import {
  NativeBuildError,
  buildNativeAddon,
  collectIrNativeBuildOptions,
  type BuildNativeOptions,
} from "./native.ts";
import { checkFilesWithStrict } from "./overlay.ts";
import {
  collectE4009Diagnostics,
  collectIsolateEntryNamesByFile,
  collectLocalTsGraph,
  collectLocalTsGraphs,
  computeAllowedTestFiles,
  partitionDiagnosticsByEntry,
  resolveLocalSpecifier,
} from "./project-graph.ts";
import { renderNodeWorkerBootstrapModule } from "./spawn-node.ts";
import { isTriadTsFile } from "./specifier-utils.ts";
import { canonicalStrictTypeKey, type StrictType } from "./strict-types.ts";
import type {
  BackendTestRun,
  BackendTestSnapshot,
  SerializedWorkerError,
  TestBackend,
  TestExecWorkerInput,
  TestExecWorkerReply,
} from "./test-exec-worker.ts";
import {
  createTsSession,
  parseBarePackageSpecifier,
  resolveExternalPackageEntry,
  resolvePackageEntryFile,
  safeRealpath,
  type TsHostSession,
  type ts,
} from "./ts-host.ts";
import { WasmBuildError, buildWasmBinary, type BuildWasmOptions } from "./wasm-build.ts";

export {
  collectE4009Diagnostics,
  collectIsolateEntryNamesByFile,
  collectLocalTsGraph,
  collectLocalTsGraphs,
  partitionDiagnosticsByEntry,
  prepareTempCoreModules,
  resolveLocalSpecifier,
};
export type { BackendTestRun, BackendTestSnapshot, TestBackend };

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

export type RunTestOptions = RunTestFileOptions;

export interface RunTestFileResult {
  readonly diagnostics: Diagnostic[];
  readonly results: TestResult[];
  readonly skipped: number;
  readonly files: readonly string[];
}

function resolveBareSpecifierFrom(spec: string, fromFile: string): string | undefined {
  const parsed = parseBarePackageSpecifier(spec);
  if (!parsed) return undefined;
  // Try walking node_modules for ESM exports/module/main first, then Node's CJS resolver as fallback.
  let cur = dirname(resolve(fromFile));
  while (true) {
    const pkgDir = join(cur, "node_modules", parsed.pkgName);
    if (existsSync(join(pkgDir, "package.json"))) {
      const hit = resolvePackageEntryFile(pkgDir, parsed.subPath);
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

export function resolveWasmRuntimeEntry(): string {
  return resolveCompilerSiblingEntry("wasm-runtime");
}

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

/** Checks, compiles (`esbuild.transformSync`), and executes `test(...)` cases for a TriadScript `.ts` entry file. */
export async function runTestFile(
  entryFile: string,
  opts?: RunTestFileOptions,
): Promise<RunTestFileResult> {
  const results = await runTestFiles([entryFile], opts);
  return results[0]!;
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

export function collectForAllNativeTypes(
  graphFiles: readonly string[],
  forAllCallsByFile: ReadonlyMap<string, ReadonlyMap<ts.CallExpression, { readonly inTopLevelTest: boolean; readonly nativeTypes: readonly StrictType[] }>>,
  all: boolean,
  absEntry: string | ReadonlySet<string>,
  canonicalSkip: ReadonlySet<string>,
): Map<string, StrictType> {
  const byKey = new Map<string, StrictType>();
  for (const f of graphFiles) {
    const absF = resolve(f);
    const realF = safeRealpath(absF);
    const includeFileTests = all
      ? !canonicalSkip.has(realF)
      : typeof absEntry === "string"
        ? f === absEntry
        : absEntry.has(realF);
    const calls = forAllCallsByFile.get(absF);
    if (!calls) continue;
    for (const info of calls.values()) {
      if (!includeFileTests && info.inTopLevelTest) continue;
      for (const nt of info.nativeTypes) {
        const k = canonicalStrictTypeKey(nt);
        if (!byKey.has(k)) byKey.set(k, nt);
      }
    }
  }
  return byKey;
}

interface TempManagedGraphEmitOptions {
  readonly tmpDir: string;
  readonly outDirs?: readonly string[];
  readonly graphFiles: readonly string[];
  readonly session: TsHostSession;
  readonly checked: ReturnType<typeof checkFilesWithStrict>;
  readonly ir: ReturnType<typeof lowerCheckedProgramToIr>;
  readonly coreUrl: string;
  readonly coreInternalUrl: string;
  readonly stdUrl?: string | (() => string);
  readonly stdNodeUrl?: string | (() => string);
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
  readonly outUrlByDir: Map<string, Map<string, string>>;
} {
  const {
    tmpDir,
    graphFiles,
    session,
    checked,
    ir,
    coreUrl,
    coreInternalUrl,
    stdUrl,
    stdNodeUrl,
    nativeUrl,
    sourcemap,
    shouldIncludeTests,
    getDisplayFile,
    getExtraEmitOptions,
  } = opts;
  const outDirs = opts.outDirs && opts.outDirs.length > 0 ? opts.outDirs : [tmpDir];
  const fallbackBaseDir = graphFiles.length > 0 ? dirname(resolve(graphFiles[0]!)) : tmpDir;
  const tempPkgResolver = createTempTriadModuleResolver({
    tmpDir,
    baseDir: fallbackBaseDir,
    coreUrl,
    coreInternalUrl,
    ...(stdUrl !== undefined ? { stdUrl } : {}),
    ...(stdNodeUrl !== undefined ? { stdNodeUrl } : {}),
  });
  const outUrlByDir = new Map<string, Map<string, string>>();
  for (const dir of outDirs) {
    outUrlByDir.set(dir, new Map<string, string>());
  }
  const primaryDir = outDirs[0]!;
  const outUrlByFile = outUrlByDir.get(primaryDir)!;
  const outPathByFile = new Map<string, string>();
  const outFileNameByFile = new Map<string, string>();
  const canonicalToGraph = new Map<string, string>();
  for (let i = 0; i < graphFiles.length; i++) {
    const f = graphFiles[i]!;
    const stem = basename(f, ".ts").replace(/[^a-zA-Z0-9._-]/g, "_");
    const fileName = `m${i}_${stem}.mjs`;
    outFileNameByFile.set(f, fileName);
    outPathByFile.set(f, join(primaryDir, fileName));
    for (const dir of outDirs) {
      outUrlByDir.get(dir)!.set(f, pathToFileURL(join(dir, fileName)).href);
    }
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
      // `@kw4r3n/triad-std*` imports are intercepted lazily in `resolveImport` below; avoid eager FS resolution in `emitManagedJs`.
      stdSpecifier: "",
      stdNodeSpecifier: "",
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
        if (spec === "@kw4r3n/triad-core") return coreUrl;
        if (spec === "@kw4r3n/triad-core/internal") return coreInternalUrl;
        const local = resolveLocalSpecifier(spec, fromFile, session);
        if (local) {
          if (local.kind === "local-ts") {
            const targetGraphFile = canonicalToGraph.get(local.path) ?? resolve(local.path);
            const relFileName = outFileNameByFile.get(targetGraphFile);
            return relFileName !== undefined ? `./${relFileName}` : undefined;
          }
          return pathToFileURL(local.path).href;
        }
        const extResolved = resolveExternalPackageEntry(spec, dirname(resolve(fromFile)), "runtime");
        if (extResolved) {
          const targetGraphFile = canonicalToGraph.get(extResolved);
          if (targetGraphFile) {
            const relFileName = outFileNameByFile.get(targetGraphFile);
            if (relFileName !== undefined) return `./${relFileName}`;
          }
        }
        if (spec === "@kw4r3n/triad-std") return tempPkgResolver.stdUrl;
        if (spec === "@kw4r3n/triad-std/node") return tempPkgResolver.stdNodeUrl;
        if (spec.startsWith("@kw4r3n/triad-") && extResolved && isTriadTsFile(extResolved) && existsSync(extResolved)) {
          return tempPkgResolver.resolveEntryUrl(extResolved, spec);
        }
        return resolveBareSpecifierFrom(spec, fromFile);
      },
      ...extra,
    });
    const fileName = outFileNameByFile.get(f)!;
    for (const dir of outDirs) {
      writeFileSync(join(dir, fileName), emitted.code, "utf8");
    }
  }
  return { outUrlByFile, outPathByFile, outUrlByDir };
}

function formatSingleBackendResults(
  backend: "c" | "wasm",
  run: BackendTestRun,
): TestResult[] {
  return run.snapshots.map((s) => {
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
  });
}

/**
 * Checks, compiles, and executes `test(...)` cases across one or more TriadScript `.ts` entry files,
 * sharing the union local TS graph, `checkFilesWithStrict`, IR lowering, and staged backend artifacts.
 */
export async function runTestFiles(
  entryFiles: readonly string[],
  opts?: RunTestFileOptions,
): Promise<RunTestFileResult[]> {
  if (entryFiles.length === 0) return [];
  const absEntries = entryFiles.map((f) => resolve(f));
  const realEntries = absEntries.map((f) => safeRealpath(f));
  const ownSession = opts?.session === undefined;
  const session = opts?.session ?? createTsSession();
  const all = opts?.all ?? false;
  const backend: TestBackend = opts?.backend ?? "c";

  let tmpDir: string | undefined;
  const activeChannels: ReturnType<
    typeof openWorkerChannel<TestExecWorkerInput, TestExecWorkerReply>
  >[] = [];

  try {
    // Keep all synchronous `session` access before the first `await`.
    const { unionFiles, entryGraphs } = collectLocalTsGraphs(
      entryFiles,
      session,
      opts?.tsconfigPath,
    );
    const checked = checkFilesWithStrict(unionFiles, {
      session,
      ...(opts?.tsconfigPath ? { tsconfigPath: opts.tsconfigPath } : {}),
    });
    const allDiagnostics = dedupeDiagnostics(checked.diagnostics);
    const entryDiags = partitionDiagnosticsByEntry(allDiagnostics, unionFiles, entryGraphs);

    const resultsByIndex: (RunTestFileResult | undefined)[] = entryFiles.map((_, idx) => {
      const diags = entryDiags[idx]!;
      if (diags.some((d) => d.severity === "error")) {
        return { diagnostics: diags, results: [], skipped: 0, files: entryGraphs[idx]! };
      }
      return undefined;
    });

    let cleanIndices = entryFiles
      .map((_, idx) => idx)
      .filter((idx) => resultsByIndex[idx] === undefined);

    if (cleanIndices.length === 0) {
      return resultsByIndex as RunTestFileResult[];
    }

    const collectCleanUnion = (indices: readonly number[]): string[] => {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const idx of indices) {
        for (const f of entryGraphs[idx]!) {
          const rf = safeRealpath(f);
          if (seen.has(rf)) continue;
          seen.add(rf);
          out.push(f);
        }
      }
      return out;
    };

    let cleanUnionFiles = collectCleanUnion(cleanIndices);

    if (backend === "wasm" || backend === "both") {
      const e4009 = collectE4009Diagnostics(
        cleanUnionFiles,
        checked.hostsByFile,
        checked.strictByFile,
        `--backend=${backend}`,
      );
      if (e4009.length > 0) {
        const e4009ByEntry = partitionDiagnosticsByEntry(
          e4009,
          cleanUnionFiles,
          cleanIndices.map((idx) => entryGraphs[idx]!),
        );
        for (let ci = 0; ci < cleanIndices.length; ci++) {
          const idx = cleanIndices[ci]!;
          const entryE4009 = e4009ByEntry[ci]!;
          if (entryE4009.length > 0) {
            resultsByIndex[idx] = {
              diagnostics: dedupeDiagnostics([...entryDiags[idx]!, ...entryE4009]),
              results: [],
              skipped: 0,
              files: entryGraphs[idx]!,
            };
          }
        }
        cleanIndices = cleanIndices.filter((idx) => resultsByIndex[idx] === undefined);
        if (cleanIndices.length === 0) {
          return resultsByIndex as RunTestFileResult[];
        }
        cleanUnionFiles = collectCleanUnion(cleanIndices);
      }
    }

    const irEntries = cleanUnionFiles.map((f) => {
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

    const cleanEntryRealSet = new Set<string>(cleanIndices.map((idx) => realEntries[idx]!));
    const displayFileByReal = new Map<string, string>();
    for (const idx of cleanIndices) {
      const r = realEntries[idx]!;
      if (!displayFileByReal.has(r)) displayFileByReal.set(r, entryFiles[idx]!);
    }

    const isolateEntryNamesByFile = collectIsolateEntryNamesByFile(
      cleanUnionFiles,
      checked.strictByFile,
    );
    const hasIsolates = isolateEntryNamesByFile.size > 0;

    const forAllNativeTypes = [
      ...collectForAllNativeTypes(
        cleanUnionFiles,
        checked.forAllCallsByFile,
        all,
        cleanIndices.length === 1 ? absEntries[cleanIndices[0]!]! : cleanEntryRealSet,
        canonicalSkip,
      ).values(),
    ];

    // Pure-managed programs (`ir.fns.length === 0 && forAllNativeTypes.length === 0`) skip native/wasm compilation and run once as JS.
    const needsNative = ir.fns.length > 0 || forAllNativeTypes.length > 0;
    const tmpPrefix = !needsNative ? "triad-test-js-" : `triad-test-${backend}-`;
    tmpDir = mkdtempSync(join(tmpdir(), tmpPrefix));

    const firstAbsEntry = absEntries[cleanIndices[0]!]!;
    const coreMods = prepareTempCoreModules(dirname(firstAbsEntry), tmpDir);
    const { coreUrl, coreInternalUrl } = coreMods;

    let workerUrl: string | undefined;
    if (hasIsolates) {
      const workerPath = join(tmpDir, "__triad_worker.mjs");
      writeFileSync(workerPath, renderNodeWorkerBootstrapModule(coreUrl, coreInternalUrl), "utf8");
      workerUrl = pathToFileURL(workerPath).href;
    }

    const isBoth = needsNative && backend === "both";
    const cDir = isBoth ? join(tmpDir, "c") : tmpDir;
    const wasmDir = isBoth ? join(tmpDir, "wasm") : tmpDir;
    if (isBoth) {
      mkdirSync(cDir);
      mkdirSync(wasmDir);
    }
    const outDirs = isBoth ? [cDir, wasmDir] : [tmpDir];
    const nativeSpecifier = needsNative || hasIsolates ? "./__triad_native.mjs" : undefined;

    const getDisplayFile = (f: string, realF: string): string => displayFileByReal.get(realF) ?? f;

    // Emit managed JS once before any `await` so all `session` access stays synchronous.
    const { outUrlByDir } = emitTempManagedGraph({
      tmpDir,
      outDirs,
      graphFiles: cleanUnionFiles,
      session,
      checked,
      ir,
      coreUrl,
      coreInternalUrl,
      stdUrl: () => coreMods.stdUrl,
      stdNodeUrl: () => coreMods.stdNodeUrl,
      nativeUrl: nativeSpecifier,
      sourcemap: "inline",
      shouldIncludeTests: (_f, realF) =>
        all ? !canonicalSkip.has(realF) : cleanEntryRealSet.has(realF),
      getDisplayFile,
      getExtraEmitOptions: (absF, realF, fi) => {
        const fileIsoNames = isolateEntryNamesByFile.get(realF);
        const fileForAllCalls = checked.forAllCallsByFile.get(absF);
        return {
          ...(fileIsoNames && fileIsoNames.size > 0
            ? { isolateEntryNames: fileIsoNames, isolatePrefix: `m${fi}_` }
            : {}),
          ...(fileForAllCalls && fileForAllCalls.size > 0 ? { forAllCalls: fileForAllCalls } : {}),
        };
      },
    });

    let cNativeUrl: string | undefined;
    let wasmNativeUrl: string | undefined;
    let jsNativeUrl: string | undefined;

    if (!needsNative) {
      if (hasIsolates) {
        const nativePath = join(tmpDir, "__triad_native.mjs");
        writeFileSync(nativePath, renderTempNativeBridgeModule({ kind: "js-host" }), "utf8");
        jsNativeUrl = pathToFileURL(nativePath).href;
      }
    } else {
      if (backend === "c" || backend === "both") {
        const cSource = emitNodeAddonC(
          ir,
          forAllNativeTypes.length > 0 ? { extraNativeTypes: forAllNativeTypes } : undefined,
        );
        const nativeOpts = collectIrNativeBuildOptions(ir, opts?.nativeOptions);
        const built = buildNativeAddon(cSource, {
          ...nativeOpts,
          optimize: nativeOpts.optimize ?? "O1",
        });
        const nativePath = join(cDir, "__triad_native.mjs");
        writeFileSync(
          nativePath,
          renderTempNativeBridgeModule({ kind: "c", coreUrl, coreInternalUrl, addonPath: built.path }),
          "utf8",
        );
        cNativeUrl = pathToFileURL(nativePath).href;
      }
      if (backend === "wasm" || backend === "both") {
        const wasmBundle = emitWasmBundle(
          ir,
          forAllNativeTypes.length > 0 ? { extraNativeTypes: forAllNativeTypes } : undefined,
        );
        const built = buildWasmBinary(wasmBundle.code, opts?.wasmOptions);
        const schemaPath = join(wasmDir, "__triad_wasm_schema.json");
        writeFileSync(schemaPath, JSON.stringify(wasmBundle.schema), "utf8");

        const wasmRtPath = resolveWasmRuntimeEntry();
        const wasmRuntimeUrl = transpileIfNodeModulesTs(
          wasmRtPath,
          "__triad_wasm_rt.mjs",
          "neutral",
          wasmDir,
        );

        const nativePath = join(wasmDir, "__triad_native.mjs");
        writeFileSync(
          nativePath,
          renderTempNativeBridgeModule({
            kind: "wasm",
            coreUrl,
            coreInternalUrl,
            wasmRuntimeUrl,
            wasmPath: built.path,
            schemaPath,
            forceMessagePortRing: Boolean(opts?.forceMessagePortRing),
          }),
          "utf8",
        );
        wasmNativeUrl = pathToFileURL(nativePath).href;
      }
    }

    const execWorkerUrl = transpileIfNodeModulesTs(
      resolveCompilerSiblingEntry("test-exec-worker"),
      "__triad_test_exec.mjs",
      "node",
      tmpDir,
    );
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

    const runWorker = async (input: TestExecWorkerInput): Promise<BackendTestRun> => {
      const ch = openWorkerChannel<TestExecWorkerInput, TestExecWorkerReply>(
        new URL(execWorkerUrl),
        input,
        "test worker",
      );
      activeChannels.push(ch);
      try {
        const reply = await ch.recv();
        if (!reply.ok) {
          throw rehydrateWorkerError(reply.err);
        }
        return reply.run;
      } finally {
        await ch.close();
      }
    };

    const cleanGraphByReal = new Map<string, string>(
      cleanUnionFiles.map((f) => [safeRealpath(f), f]),
    );
    const makeWorkerInput = (
      mode: "js" | "c" | "wasm",
      entryIdx: number,
      allowedTestFiles?: readonly string[],
    ): TestExecWorkerInput => {
      const dir = mode === "c" ? cDir : mode === "wasm" ? wasmDir : tmpDir!;
      const outUrls = outUrlByDir.get(dir)!;
      const eGraph = entryGraphs[entryIdx]!;
      const nativeUrl = mode === "c" ? cNativeUrl : mode === "wasm" ? wasmNativeUrl : jsNativeUrl;
      return {
        mode,
        backend,
        all,
        entryFile: entryFiles[entryIdx]!,
        absEntry: absEntries[entryIdx]!,
        graphFiles: eGraph,
        outUrlByFileEntries: eGraph.map(
          (f) => [f, outUrls.get(f) ?? outUrls.get(cleanGraphByReal.get(safeRealpath(f))!)!] as const,
        ),
        coreUrl,
        coreInternalUrl,
        ...(workerUrl !== undefined ? { workerUrl } : {}),
        ...(spawnHostUrl !== undefined ? { spawnHostUrl } : {}),
        ...(nativeUrl !== undefined ? { nativeUrl } : {}),
        hasNativeRuntime: mode === "c" || mode === "wasm",
        forceMessagePortRing: Boolean(opts?.forceMessagePortRing),
        ...(opts?.filter !== undefined ? { filter: opts.filter } : {}),
        ...(allowedTestFiles !== undefined ? { allowedTestFiles } : {}),
      };
    };

    const seenRealFiles = new Set<string>(canonicalSkip);
    const multiClean = cleanIndices.length > 1;

    for (const idx of cleanIndices) {
      const eGraph = entryGraphs[idx]!;
      const allowedTestFiles = computeAllowedTestFiles({
        multiEntry: multiClean,
        all,
        entryGraph: eGraph,
        absEntry: absEntries[idx]!,
        realEntry: realEntries[idx]!,
        seenRealFiles,
        formatFile: getDisplayFile,
      });

      if (!needsNative) {
        const jsRun = await runWorker(makeWorkerInput("js", idx, allowedTestFiles));
        resultsByIndex[idx] = {
          diagnostics: entryDiags[idx]!,
          results: jsRun.snapshots.map((s) => s.result),
          skipped: jsRun.skipped,
          files: eGraph,
        };
      } else if (backend === "c" || backend === "wasm") {
        const run = await runWorker(makeWorkerInput(backend, idx, allowedTestFiles));
        resultsByIndex[idx] = {
          diagnostics: entryDiags[idx]!,
          results: formatSingleBackendResults(backend, run),
          skipped: run.skipped,
          files: eGraph,
        };
      } else {
        const [cRun, wRun] = await Promise.all([
          runWorker(makeWorkerInput("c", idx, allowedTestFiles)),
          runWorker(makeWorkerInput("wasm", idx, allowedTestFiles)),
        ]);
        const diff = compareDifferentialBackendRuns(cRun, wRun);
        resultsByIndex[idx] = {
          diagnostics: entryDiags[idx]!,
          results: diff.results,
          skipped: diff.skipped,
          files: eGraph,
        };
      }
    }

    return resultsByIndex as RunTestFileResult[];
  } finally {
    if (activeChannels.length > 0) {
      await Promise.allSettled(activeChannels.map((c) => c.close()));
    }
    if (tmpDir !== undefined) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
    if (ownSession) session.close();
  }
}
