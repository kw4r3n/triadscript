// Multi-file TriadScript test runner: local TS import graph collection, overlay+strict checking,
// 1-TU IR lowering, C (Node-API) and freestanding Wasm backend compilation, and `--backend=both`
// differential verification.
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deepEq, type Pos, type TestResult } from "@triad/core";
export { createAllocBudgetController, type AllocBudgetController } from "@triad/core/internal";
import {
  TYPE_ONLY_NODE_KINDS,
  getStaticStringLiteral,
  isTriadTsFile,
  rangeOfNode,
  unwrapParens,
} from "./ast-utils.ts";
import { dedupeDiagnostics, type Diagnostic } from "./diagnostics.ts";
import { emitNodeAddonC } from "./emit-c-napi.ts";
import { emitWasmBundle } from "./emit-c-wasm.ts";
import { collectModuleSpecifiers, emitManagedJs } from "./emit-managed.ts";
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
  type BuildNativeOptions,
} from "./native.ts";
import { checkFilesWithStrict } from "./overlay.ts";
import { renderNodeWorkerBootstrapModule } from "./spawn-node.ts";
import {
  canonicalStrictTypeKey,
  hasAnyPtrOrCHandleStrictType,
  type StrictType,
} from "./strict-types.ts";
import type {
  BackendTestRun,
  BackendTestSnapshot,
  SerializedWorkerError,
  TestBackend,
  TestExecWorkerInput,
  TestExecWorkerReply,
} from "./test-exec-worker.ts";
import {
  REL_IMPORT_RE,
  SyntaxKind,
  createTsSession,
  parseBarePackageSpecifier,
  resolveExternalPackageEntry,
  resolvePackageEntryFile,
  safeRealpath,
  tsFileContainsStrictOrRtDirective,
  type Node,
  type SourceFile,
  type TsHostSession,
  type TsProjectHost,
  type ts,
} from "./ts-host.ts";
import { getTypeAnalyzer } from "./type-analysis.ts";
import { WasmBuildError, buildWasmBinary, type BuildWasmOptions } from "./wasm-build.ts";

export {
  bundleTempCoreSibling,
  prepareTempCoreModules,
  resolveCompilerSiblingEntry,
  transpileIfNodeModulesTs,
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

// shortcut: only track direct `t.ffi` / `t["ffi"]` / flat `{ ffi }` binding or assignment on `Test` (no computed keys or nested/array destructuring per non-sandbox boundary)
function findTestFfiCalls(host: TsProjectHost, sf: SourceFile): Node[] {
  const cands: { readonly node: Node; readonly container: Node }[] = [];
  const staticKey = (n: ts.PropertyName): string | undefined =>
    n.kind === SyntaxKind.Identifier
      ? (n as ts.Identifier).text
      : n.kind === SyntaxKind.StringLiteral || n.kind === SyntaxKind.NoSubstitutionTemplateLiteral
        ? (n as ts.StringLiteral).text
        : undefined;
  const callOrSelf = (n: Node): Node =>
    n.parent?.kind === SyntaxKind.CallExpression &&
    (n.parent as ts.CallExpression).expression === n
      ? n.parent
      : n;
  const walk = (n: Node): void => {
    if (TYPE_ONLY_NODE_KINDS.has(n.kind)) return;
    if (n.kind === SyntaxKind.PropertyAccessExpression) {
      const pa = n as ts.PropertyAccessExpression;
      if (pa.name.text === "ffi") cands.push({ node: callOrSelf(pa), container: unwrapParens(pa.expression) });
    } else if (n.kind === SyntaxKind.ElementAccessExpression) {
      const ea = n as ts.ElementAccessExpression;
      if (getStaticStringLiteral(ea.argumentExpression) === "ffi") {
        cands.push({ node: callOrSelf(ea), container: unwrapParens(ea.expression) });
      }
    } else if (n.kind === SyntaxKind.ObjectBindingPattern) {
      const obp = n as ts.ObjectBindingPattern;
      const container =
        obp.parent?.kind === SyntaxKind.VariableDeclaration &&
        (obp.parent as ts.VariableDeclaration).initializer
          ? unwrapParens((obp.parent as ts.VariableDeclaration).initializer!)
          : obp;
      for (const el of obp.elements) {
        const key = el.propertyName
          ? staticKey(el.propertyName)
          : el.name?.kind === SyntaxKind.Identifier
            ? (el.name as ts.Identifier).text
            : undefined;
        if (key === "ffi") cands.push({ node: el, container });
      }
    } else if (n.kind === SyntaxKind.BinaryExpression) {
      const bin = n as ts.BinaryExpression;
      const lhs = bin.operatorToken.kind === SyntaxKind.EqualsToken ? unwrapParens(bin.left) : undefined;
      if (lhs?.kind === SyntaxKind.ObjectLiteralExpression) {
        const rhs = unwrapParens(bin.right);
        for (const prop of (lhs as ts.ObjectLiteralExpression).properties) {
          if (
            (prop.kind === SyntaxKind.ShorthandPropertyAssignment ||
              prop.kind === SyntaxKind.PropertyAssignment) &&
            staticKey((prop as ts.ShorthandPropertyAssignment | ts.PropertyAssignment).name) ===
              "ffi"
          ) {
            cands.push({ node: prop, container: rhs });
          }
        }
      }
    }
    n.forEachChild(walk);
  };
  walk(sf);
  if (cands.length === 0) return [];
  const ta = getTypeAnalyzer(host);
  const { types } = host.batchGetTypes(cands.map((c) => c.container));
  return cands.filter((_, i) => types[i] !== undefined && ta.isTriadTestType(types[i]!)).map((c) => c.node);
}

const MAX_REL_SPEC_CACHE = 4096;
const localRelSpecCache = new Map<
  string,
  { readonly mtimeMs: number; readonly size: number; readonly specs: readonly string[] }
>();

function readCachedLocalRelSpecifiers(absTsPath: string): readonly string[] {
  const real = safeRealpath(absTsPath);
  let st: import("node:fs").Stats;
  try {
    st = statSync(real);
  } catch {
    return [];
  }
  if (!st.isFile()) return [];
  const cached = localRelSpecCache.get(real);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.specs;
  }
  let text: string;
  try {
    text = readFileSync(real, "utf8");
  } catch {
    return [];
  }
  const specs: string[] = [];
  REL_IMPORT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = REL_IMPORT_RE.exec(text)) !== null) {
    const spec = m[1] ?? m[2];
    if (spec) specs.push(spec);
  }
  if (localRelSpecCache.size >= MAX_REL_SPEC_CACHE) {
    const oldest = localRelSpecCache.keys().next().value;
    if (oldest !== undefined) localRelSpecCache.delete(oldest);
  }
  localRelSpecCache.set(real, { mtimeMs: st.mtimeMs, size: st.size, specs });
  return specs;
}

function externalEntryNeedsTuInclusion(resolvedPath: string, session?: TsHostSession): boolean {
  if (!isTriadTsFile(resolvedPath)) return false;
  if (tsFileContainsStrictOrRtDirective(resolvedPath)) return true;
  const realRoot = safeRealpath(resolvedPath);
  const seen = new Set<string>([realRoot]);
  const queue: string[] = [realRoot];
  while (queue.length > 0) {
    const cur = queue.pop()!;
    for (const relSpec of readCachedLocalRelSpecifiers(cur)) {
      const local = resolveLocalSpecifier(relSpec, cur, session);
      if (local?.kind !== "local-ts") continue;
      if (seen.has(local.path)) continue;
      seen.add(local.path);
      if (tsFileContainsStrictOrRtDirective(local.path)) return true;
      queue.push(local.path);
    }
  }
  return false;
}

export function collectLocalTsGraph(
  entryFile: string,
  session: TsHostSession,
  tsconfigPath?: string,
): string[] {
  const absEntry = resolve(entryFile);
  const visitedReal = new Set<string>([safeRealpath(absEntry)]);
  const extNeedsTuCache = new Map<string, boolean>();
  const ordered: string[] = [absEntry];
  let frontier: string[] = [absEntry];

  const addDep = (spec: string, fromFile: string, nextFrontier: string[]): void => {
    const local = resolveLocalSpecifier(spec, fromFile, session);
    if (local) {
      if (local.kind !== "local-ts" || visitedReal.has(local.path)) return;
      visitedReal.add(local.path);
      ordered.push(local.path);
      nextFrontier.push(local.path);
      return;
    }
    if (spec.startsWith("c:") || spec.startsWith("node:")) return;
    const parsedBare = parseBarePackageSpecifier(spec);
    if (!parsedBare || parsedBare.pkgName === "@triad/core") return;
    const extResolved = resolveExternalPackageEntry(spec, dirname(resolve(fromFile)), "runtime");
    if (!extResolved || !isTriadTsFile(extResolved) || visitedReal.has(extResolved)) return;
    let needsTu = extNeedsTuCache.get(extResolved);
    if (needsTu === undefined) {
      needsTu = externalEntryNeedsTuInclusion(extResolved, session);
      extNeedsTuCache.set(extResolved, needsTu);
    }
    if (!needsTu) return;
    visitedReal.add(extResolved);
    ordered.push(extResolved);
    nextFrontier.push(extResolved);
  };

  while (frontier.length > 0) {
    const opened = session.openForFiles(frontier, tsconfigPath);
    const nextFrontier: string[] = [];
    for (const file of frontier) {
      const host = opened.hostsByFile.get(file);
      const sf = host?.getSourceFile(file);
      if (!sf) continue;
      for (const lit of collectModuleSpecifiers(sf)) {
        addDep(lit.text, file, nextFrontier);
      }
      // Also discover static dynamic `import("./local.ts")` or external package calls.
      const scanDyn = (n: Node): void => {
        if (
          n.kind === SyntaxKind.CallExpression &&
          (n as ts.CallExpression).expression.kind === SyntaxKind.ImportKeyword &&
          (n as ts.CallExpression).arguments[0]?.kind === SyntaxKind.StringLiteral
        ) {
          const lit = (n as ts.CallExpression).arguments[0] as ts.StringLiteral;
          addDep(lit.text, file, nextFrontier);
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

export interface TempManagedGraphEmitOptions {
  readonly tmpDir: string;
  readonly graphFiles: readonly string[];
  readonly session: TsHostSession;
  readonly checked: ReturnType<typeof checkFilesWithStrict>;
  readonly ir: ReturnType<typeof lowerCheckedProgramToIr>;
  readonly coreUrl: string;
  readonly coreInternalUrl: string;
  readonly stdUrl?: string;
  readonly stdNodeUrl?: string;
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
    stdUrl,
    stdNodeUrl,
    nativeUrl,
    sourcemap,
    shouldIncludeTests,
    getDisplayFile,
    getExtraEmitOptions,
  } = opts;
  const fallbackBaseDir = graphFiles.length > 0 ? dirname(resolve(graphFiles[0]!)) : tmpDir;
  const tempPkgResolver = createTempTriadModuleResolver({
    tmpDir,
    baseDir: fallbackBaseDir,
    coreUrl,
    coreInternalUrl,
    ...(stdUrl !== undefined ? { stdUrl } : {}),
    ...(stdNodeUrl !== undefined ? { stdNodeUrl } : {}),
  });
  const resolvedStdUrl = tempPkgResolver.stdUrl;
  const resolvedStdNodeUrl = tempPkgResolver.stdNodeUrl;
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
      stdSpecifier: resolvedStdUrl,
      stdNodeSpecifier: resolvedStdNodeUrl,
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
        const extResolved = resolveExternalPackageEntry(spec, dirname(resolve(fromFile)), "runtime");
        if (extResolved) {
          const targetGraphFile = canonicalToGraph.get(extResolved);
          if (targetGraphFile) {
            return outUrlByFile.get(targetGraphFile);
          }
        }
        if (spec === "@triad/std") return resolvedStdUrl;
        if (spec === "@triad/std/node") return resolvedStdNodeUrl;
        if (spec.startsWith("@triad/") && extResolved && isTriadTsFile(extResolved) && existsSync(extResolved)) {
          return tempPkgResolver.resolveEntryUrl(extResolved, spec);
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
        const { coreUrl, coreInternalUrl, stdUrl, stdNodeUrl } = prepareTempCoreModules(
          dirname(absEntry),
          tmpDir,
        );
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
          writeFileSync(
            nativePath,
            renderTempNativeBridgeModule({ kind: "c", coreUrl, coreInternalUrl, addonPath: built.path }),
            "utf8",
          );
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
          nativeUrl = pathToFileURL(nativePath).href;
        } else if (hasIsolates) {
          const nativePath = join(tmpDir, "__triad_native.mjs");
          writeFileSync(nativePath, renderTempNativeBridgeModule({ kind: "js-host" }), "utf8");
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
          stdUrl,
          stdNodeUrl,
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
        const execWorkerUrl = transpileIfNodeModulesTs(
          resolveCompilerSiblingEntry("test-exec-worker"),
          "__triad_test_exec.mjs",
          "node",
          tmpDir,
        );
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
        const ch = openWorkerChannel<TestExecWorkerInput, TestExecWorkerReply>(
          new URL(execWorkerUrl),
          input,
          "test worker",
        );
        try {
          const reply = await ch.recv();
          if (!reply.ok) {
            throw rehydrateWorkerError(reply.err);
          }
          return reply.run;
        } finally {
          await ch.close();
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
