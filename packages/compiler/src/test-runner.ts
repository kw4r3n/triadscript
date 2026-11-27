// Multi-file TriadScript test runner: local TS import graph collection, overlay+strict checking,
// 1-TU IR lowering, C (Node-API) and freestanding Wasm backend compilation, and `--backend=both`
// differential verification.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildSync } from "esbuild";
import { deepEq, type Pos, type TestResult } from "@triad/core";
import { isTriadTsFile } from "./ast-utils.ts";
import { dedupeDiagnostics, type Diagnostic } from "./diagnostics.ts";
import { emitNodeAddonC } from "./emit-c-napi.ts";
import { emitWasmBundle } from "./emit-c-wasm.ts";
import { collectModuleSpecifiers, emitManagedJs } from "./emit-managed.ts";
import { lowerCheckedProgramToIr } from "./ir-lower.ts";
import { NativeBuildError, buildNativeAddon, type BuildNativeOptions } from "./native.ts";
import { checkFilesWithStrict } from "./overlay.ts";
import {
  SyntaxKind,
  createTsSession,
  isInsideNodeModules,
  resolvePackageExportsTarget,
  resolveTriadCoreEntry,
  safeRealpath,
  type Node,
  type TsHostSession,
  type ts,
} from "./ts-host.ts";
import { WasmBuildError, buildWasmBinary, type BuildWasmOptions } from "./wasm-build.ts";

export type TestBackend = "c" | "wasm" | "both";

export interface BackendTestSnapshot {
  readonly result: TestResult;
  readonly liveAllocs: number;
  readonly liveManagedHandles: number;
  readonly strictInternalLive: number;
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
}

export interface RunTestFileResult {
  readonly diagnostics: Diagnostic[];
  readonly results: TestResult[];
  readonly skipped: number;
  readonly files: readonly string[];
}

function resolveLocalSpecifier(
  spec: string,
  fromFile: string,
): { readonly kind: "local-ts" | "local-other"; readonly path: string } | undefined {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return undefined;
  const base = resolve(dirname(fromFile), spec);
  if (existsSync(base) && statSync(base).isFile()) {
    const real = safeRealpath(base);
    if (isTriadTsFile(real)) return { kind: "local-ts", path: real };
    if (basename(real).toLowerCase().endsWith(".d.ts")) return undefined;
    return { kind: "local-other", path: real };
  }
  if (spec.endsWith(".js") || spec.endsWith(".mjs")) {
    const tsCand = base.slice(0, -extname(base).length) + ".ts";
    if (existsSync(tsCand) && statSync(tsCand).isFile()) {
      return { kind: "local-ts", path: safeRealpath(tsCand) };
    }
  }
  for (const cand of [`${base}.ts`, join(base, "index.ts")]) {
    if (existsSync(cand) && statSync(cand).isFile()) {
      return { kind: "local-ts", path: safeRealpath(cand) };
    }
  }
  for (const cand of [`${base}.mjs`, `${base}.js`, join(base, "index.mjs"), join(base, "index.js")]) {
    if (existsSync(cand) && statSync(cand).isFile()) {
      return { kind: "local-other", path: safeRealpath(cand) };
    }
  }
  return undefined;
}

function resolveBareSpecifierFrom(spec: string, fromFile: string): string | undefined {
  if (spec.startsWith("node:") || spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/")) {
    return undefined;
  }
  // Try walking node_modules for ESM exports/module/main first, then Node's CJS resolver as fallback.
  const parts = spec.startsWith("@") ? spec.split("/").slice(0, 2) : spec.split("/").slice(0, 1);
  const pkgName = parts.join("/");
  const subPath = spec.length > pkgName.length ? `.${spec.slice(pkgName.length)}` : ".";
  let cur = dirname(resolve(fromFile));
  while (true) {
    const pkgDir = join(cur, "node_modules", pkgName);
    const pkgJsonPath = join(pkgDir, "package.json");
    if (existsSync(pkgJsonPath)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
          exports?: unknown;
          module?: unknown;
          main?: unknown;
        };
        const target = resolvePackageExportsTarget(pkg.exports, subPath);
        if (target) {
          const abs = resolve(pkgDir, target);
          if (existsSync(abs) && statSync(abs).isFile()) {
            return pathToFileURL(safeRealpath(abs)).href;
          }
        }
        if (pkg.exports === undefined) {
          if (subPath === ".") {
            for (const rel of [pkg.module, pkg.main, "index.mjs", "index.js"]) {
              if (typeof rel !== "string") continue;
              const abs = resolve(pkgDir, rel);
              if (existsSync(abs) && statSync(abs).isFile()) {
                return pathToFileURL(safeRealpath(abs)).href;
              }
            }
          } else {
            const relBase = resolve(pkgDir, subPath);
            for (const cand of [
              relBase,
              `${relBase}.mjs`,
              `${relBase}.js`,
              join(relBase, "index.mjs"),
              join(relBase, "index.js"),
            ]) {
              if (existsSync(cand) && statSync(cand).isFile()) {
                return pathToFileURL(safeRealpath(cand)).href;
              }
            }
          }
        }
      } catch {
        // fall through to createRequire
      }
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

function renderNativeBridgeModule(coreUrl: string, addonPath: string): string {
  return [
    'import { createRequire } from "node:module";',
    `import { trap } from ${JSON.stringify(coreUrl)};`,
    `const __addon = createRequire(import.meta.url)(${JSON.stringify(addonPath)});`,
    "export const inst = __addon.createInstance({ trap });",
    'export const checkSliceOverlap = inst[Symbol.for("triad.checkSliceOverlap")];',
    'export const liveAllocs = inst[Symbol.for("triad.liveAllocs")];',
    'export const liveManagedHandles = inst[Symbol.for("triad.liveManagedHandles")];',
    "export const run = (fn, ...args) => fn(...args);",
    "",
  ].join("\n");
}

function renderWasmBridgeModule(
  coreUrl: string,
  wasmRuntimeUrl: string,
  wasmPath: string,
  schemaPath: string,
): string {
  return [
    'import { readFileSync } from "node:fs";',
    `import { trap } from ${JSON.stringify(coreUrl)};`,
    `import { instantiateWasmModule } from ${JSON.stringify(wasmRuntimeUrl)};`,
    `const __schema = JSON.parse(readFileSync(${JSON.stringify(schemaPath)}, "utf8"));`,
    `const __bytes = readFileSync(${JSON.stringify(wasmPath)});`,
    "export const inst = instantiateWasmModule(__bytes, __schema, { trap });",
    'export const checkSliceOverlap = inst[Symbol.for("triad.checkSliceOverlap")];',
    'export const liveAllocs = inst[Symbol.for("triad.liveAllocs")];',
    'export const liveManagedHandles = inst[Symbol.for("triad.liveManagedHandles")];',
    "export const run = (fn, ...args) => fn(...args);",
    "",
  ].join("\n");
}

function resolveWasmRuntimeEntry(): string {
  const selfExt = extname(fileURLToPath(import.meta.url));
  const cands =
    selfExt === ".ts"
      ? ["./wasm-runtime.ts", "./wasm-runtime.js", "./wasm-runtime.mjs"]
      : [`./wasm-runtime${selfExt}`, "./wasm-runtime.js", "./wasm-runtime.mjs", "./wasm-runtime.ts"];
  return (
    cands.map((rel) => fileURLToPath(new URL(rel, import.meta.url))).find((p) => existsSync(p)) ??
    fileURLToPath(new URL("./wasm-runtime.ts", import.meta.url))
  );
}

function collectLocalTsGraph(
  entryFile: string,
  session: TsHostSession,
  tsconfigPath?: string,
): string[] {
  const absEntry = resolve(entryFile);
  const visitedReal = new Set<string>([safeRealpath(absEntry)]);
  const ordered: string[] = [absEntry];
  let frontier: string[] = [absEntry];

  const addLocalDep = (spec: string, fromFile: string, nextFrontier: string[]): void => {
    const local = resolveLocalSpecifier(spec, fromFile);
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
function runExclusive<T>(fn: () => Promise<T>): Promise<T> {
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
    if (cs.liveManagedHandles === 0 && ws.liveManagedHandles === 0) {
      if (cs.liveAllocs !== ws.liveAllocs || cs.liveAllocs !== 0) {
        reasons.push(
          `live_allocs mismatch after full dispose (c=${cs.liveAllocs}, wasm=${ws.liveAllocs})`,
        );
      }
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

    const irEntries = graphFiles.map((f) => {
      const absF = resolve(f);
      return {
        host: checked.hostsByFile.get(absF)!,
        strict: checked.strictByFile.get(absF)!,
      };
    });
    const ir = lowerCheckedProgramToIr(irEntries);
    const coreEntry = resolveTriadCoreEntry(dirname(absEntry));
    const canonicalSkip = new Set<string>();
    for (const s of opts?.skipTestFiles ?? []) {
      canonicalSkip.add(safeRealpath(s));
    }

    const runSingleBackend = async (mode: "js" | "c" | "wasm"): Promise<BackendTestRun> => {
      const tmpDir = mkdtempSync(join(tmpdir(), `triad-test-${mode}-`));
      try {
        let coreUrl = pathToFileURL(coreEntry).href;
        // Node forbids native TS type stripping under node_modules; transpile .ts core entries into tmpDir.
        if (isTriadTsFile(coreEntry) && isInsideNodeModules(coreEntry)) {
          const builtCore = buildSync({
            entryPoints: [coreEntry],
            bundle: true,
            format: "esm",
            target: "es2024",
            platform: "node",
            write: false,
          });
          const outCorePath = join(tmpDir, "__triad_core.mjs");
          writeFileSync(outCorePath, builtCore.outputFiles[0]!.text, "utf8");
          coreUrl = pathToFileURL(outCorePath).href;
        }

        let nativeUrl: string | undefined;
        if (mode === "c") {
          const cSource = emitNodeAddonC(ir);
          const built = buildNativeAddon(cSource, opts?.nativeOptions);
          const nativePath = join(tmpDir, "__triad_native.mjs");
          writeFileSync(nativePath, renderNativeBridgeModule(coreUrl, built.path), "utf8");
          nativeUrl = pathToFileURL(nativePath).href;
        } else if (mode === "wasm") {
          const wasmBundle = emitWasmBundle(ir);
          const built = buildWasmBinary(wasmBundle.code, opts?.wasmOptions);
          const schemaPath = join(tmpDir, "__triad_wasm_schema.json");
          writeFileSync(schemaPath, JSON.stringify(wasmBundle.schema), "utf8");

          const wasmRtPath = resolveWasmRuntimeEntry();
          let wasmRuntimeUrl = pathToFileURL(wasmRtPath).href;
          if (isTriadTsFile(wasmRtPath) && isInsideNodeModules(wasmRtPath)) {
            const builtWasmRt = buildSync({
              entryPoints: [wasmRtPath],
              bundle: true,
              format: "esm",
              target: "es2024",
              platform: "neutral",
              write: false,
            });
            const outWasmRtPath = join(tmpDir, "__triad_wasm_rt.mjs");
            writeFileSync(outWasmRtPath, builtWasmRt.outputFiles[0]!.text, "utf8");
            wasmRuntimeUrl = pathToFileURL(outWasmRtPath).href;
          }

          const nativePath = join(tmpDir, "__triad_native.mjs");
          writeFileSync(
            nativePath,
            renderWasmBridgeModule(coreUrl, wasmRuntimeUrl, built.path, schemaPath),
            "utf8",
          );
          nativeUrl = pathToFileURL(nativePath).href;
        }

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

        for (const f of graphFiles) {
          const absF = resolve(f);
          const host = checked.hostsByFile.get(absF)!;
          const strict = checked.strictByFile.get(absF);
          const realF = safeRealpath(absF);
          const includeFileTests = all ? !canonicalSkip.has(realF) : f === absEntry;
          const displayFile = f === absEntry ? entryFile : f;

          const emitted = emitManagedJs(host, absF, {
            includeTests: includeFileTests,
            displayFile,
            coreSpecifier: coreUrl,
            sourcemap: "inline",
            ...(nativeUrl
              ? { native: { specifier: nativeUrl, ir, ...(strict ? { strict } : {}) } }
              : {}),
            resolveImport(spec, fromFile) {
              if (spec === "@triad/core") return coreUrl;
              const local = resolveLocalSpecifier(spec, fromFile);
              if (local) {
                if (local.kind === "local-ts") {
                  const targetGraphFile = canonicalToGraph.get(local.path) ?? resolve(local.path);
                  return outUrlByFile.get(targetGraphFile);
                }
                return pathToFileURL(local.path).href;
              }
              return resolveBareSpecifierFrom(spec, fromFile);
            },
          });
          writeFileSync(outPathByFile.get(f)!, emitted.code, "utf8");
        }

        const coreMod = (await import(coreUrl)) as typeof import("@triad/core");
        let nativeMod:
          | {
              readonly liveAllocs: () => number;
              readonly liveManagedHandles: () => number;
            }
          | undefined;
        if (nativeUrl) {
          try {
            nativeMod = (await import(nativeUrl)) as {
              readonly liveAllocs: () => number;
              readonly liveManagedHandles: () => number;
            };
          } catch (e) {
            if (e instanceof NativeBuildError) throw e;
            if (mode === "wasm") {
              throw new WasmBuildError(
                "compile",
                `Wasm backend: failed to load or instantiate Wasm module: ${(e as Error).message}`,
              );
            }
            if (mode === "c") {
              throw new NativeBuildError(
                "compile",
                `C backend: failed to load or instantiate Node-API addon: ${(e as Error).message}`,
              );
            }
            throw e;
          }
        }

        const normalizeResult = (r: TestResult): TestResult => {
          if (all) return r;
          const { file: _f, ...rest } = r;
          return rest;
        };

        const captureSnap = (r: TestResult): BackendTestSnapshot => {
          const liveAllocs = nativeMod ? nativeMod.liveAllocs() : 0;
          const liveManagedHandles = nativeMod ? nativeMod.liveManagedHandles() : 0;
          return {
            result: r,
            liveAllocs,
            liveManagedHandles,
            strictInternalLive: liveAllocs - liveManagedHandles,
          };
        };

        coreMod.clearTests();
        try {
          try {
            const rejected = await coreMod.capturing(async () => {
              await import(outUrlByFile.get(absEntry)!);
              if (all) {
                for (const f of graphFiles) {
                  if (f !== absEntry) {
                    await import(outUrlByFile.get(f)!);
                  }
                }
              }
            });
            if (rejected.length > 0) {
              const nonTrap = rejected.find((r) => coreMod.asTrap(r) === undefined);
              if (nonTrap !== undefined) throw nonTrap;
              if (rejected.length === 1) throw rejected[0];
              const firstTrap = coreMod.asTrap(rejected[0])!;
              const extra = rejected.length - 1;
              const suffix = ` (+${extra} more unhandled rejection${extra === 1 ? "" : "s"})`;
              const modFailure: TestResult = {
                ...(all ? { file: firstTrap.pos?.file ?? entryFile } : {}),
                name: "<module>",
                ok: false,
                failure: `${firstTrap.message}${suffix}`,
                trap: { code: firstTrap.code, ...(firstTrap.pos ? { pos: firstTrap.pos } : {}) },
                ...(firstTrap.pos ? { pos: firstTrap.pos } : {}),
              };
              return { snapshots: [captureSnap(modFailure)], skipped: 0 };
            }
          } catch (x) {
            const trapped = coreMod.asTrap(x);
            if (!trapped) throw x;
            const modFailure: TestResult = {
              ...(all ? { file: trapped.pos?.file ?? entryFile } : {}),
              name: "<module>",
              ok: false,
              failure: trapped.message,
              trap: { code: trapped.code, ...(trapped.pos ? { pos: trapped.pos } : {}) },
              ...(trapped.pos ? { pos: trapped.pos } : {}),
            };
            return { snapshots: [captureSnap(modFailure)], skipped: 0 };
          }

          const total = coreMod.registeredTestCount();
          const snapshots: BackendTestSnapshot[] = [];
          const rawResults = await coreMod.runTests(opts?.filter, (r) => {
            snapshots.push(captureSnap(normalizeResult(r)));
          });
          const results = rawResults.map(normalizeResult);
          const finalSnaps =
            snapshots.length === results.length ? snapshots : results.map(captureSnap);
          const skipped = total - results.length;
          return { snapshots: finalSnaps, skipped };
        } finally {
          coreMod.clearTests();
        }
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    };

    // Pure-managed programs (`ir.fns.length === 0`) skip native/wasm compilation and run once as JS.
    if (ir.fns.length === 0) {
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
        results: run.snapshots.map((s) => s.result),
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
