// Thin stdio JSON-RPC 2.0 MCP server (`triad mcp`) with resident `TsHostSession` + isolated worker child process.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isTriadTsFile } from "./ast-utils.ts";
import { buildProject } from "./build.ts";
import {
  validateBuildTargetCombo,
  type BuildBackend,
  type BuildMode,
  type BuildTarget,
} from "./build-common.ts";
import { DIAGNOSTIC_CATALOG, explainCode } from "./explain.ts";
import { mutateFile } from "./mutate.ts";
import { checkFiles } from "./overlay.ts";
import { listBundledTriadPackageDirs } from "./pkg-resolve.ts";
import { collectLocalTsGraphs } from "./project-graph.ts";
import { proveFile } from "./prove.ts";
import { queryFile } from "./query.ts";
import { shutdownSmt } from "./smt.ts";
import { runTestFile, type TestBackend } from "./test-runner.ts";
import {
  REL_IMPORT_RE,
  createTsSession,
  relativeImportCandidates,
  resolveTriadCoreTypesEntry,
  safeRealpath,
  type TsHostSession,
} from "./ts-host.ts";

export interface McpInputStream extends AsyncIterable<Uint8Array | string> {
  pause(): void;
  destroy?(): void;
}

export interface McpOutputStream {
  write(chunk: string): unknown;
}

export interface McpOptions {
  readonly input?: McpInputStream;
  readonly output?: McpOutputStream;
  readonly session?: TsHostSession;
}

const OVERLAYS_SCHEMA = {
  type: "object",
  additionalProperties: { type: "string" },
  propertyNames: { minLength: 1 },
  description: "Optional map of file paths to unsaved buffer contents for multi-file analysis.",
} as const;

const TIMEOUT_SCHEMA = {
  type: "integer",
  minimum: 100,
  maximum: 300_000,
  default: 30_000,
  description: "Optional worker timeout in milliseconds (100..300000, default: 30000).",
} as const;

const PROVE_TIMEOUT_SCHEMA = {
  type: "integer",
  minimum: 1,
  maximum: 60_000,
  default: 2000,
  description: "Per-query SMT solver timeout in milliseconds (1..60000, default: 2000).",
} as const;

export const MCP_RESOURCES = [
  {
    uri: "triad://core-types",
    name: "TriadScript Core Types & Primitives",
    description:
      "Normative @kw4r3n/triad-core TypeScript definitions (layers, numeric types, ownership, containers, contracts, capabilities, test API).",
    mimeType: "text/typescript",
  },
  {
    uri: "triad://diagnostics",
    name: "TriadScript Diagnostic & Trap Catalog",
    description:
      "Complete JSON catalog of TriadScript compiler diagnostics (E1001–E7003) and runtime trap codes (T001–T015).",
    mimeType: "application/json",
  },
] as const;

export const MCP_TOOLS = [
  {
    name: "triad_check",
    description:
      "Typecheck and verify a TriadScript .ts file (P1 syntax, P2 types/layers/capabilities, P3 ownership, P4 C headers) using the resident tsgo session.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", minLength: 1, description: "Path to the entry .ts file." },
        content: {
          type: "string",
          description: "Optional unsaved buffer content to check instead of reading `file` from disk.",
        },
        overlays: OVERLAYS_SCHEMA,
      },
      required: ["file"],
      additionalProperties: false,
    },
  },
  {
    name: "triad_query",
    description:
      "Inspect declared symbols, resolved types, layers, Capabilities, and strict/rt determinism for a TriadScript .ts file.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", minLength: 1, description: "Path to the entry .ts file." },
        content: {
          type: "string",
          description: "Optional unsaved buffer content to query instead of reading `file` from disk.",
        },
        overlays: OVERLAYS_SCHEMA,
      },
      required: ["file"],
      additionalProperties: false,
    },
  },
  {
    name: "triad_explain",
    description:
      "Return documentation and remediation advice for a TriadScript error or trap code (e.g., E1005, E7003, T002).",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", minLength: 1, description: "Diagnostic or trap code." },
      },
      required: ["code"],
      additionalProperties: false,
    },
  },
  {
    name: "triad_test",
    description:
      "Run top-level `test(...)` blocks in a disk .ts file (or locally imported modules with `all`) under c, wasm, or both backends.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", minLength: 1, description: "Path to the .ts test file on disk." },
        all: {
          type: "boolean",
          description: "Include colocated `test(...)` blocks from locally imported modules (default: false).",
        },
        filter: {
          type: "string",
          minLength: 1,
          description: "Only run tests whose names contain this case-insensitive substring.",
        },
        backend: {
          type: "string",
          enum: ["c", "wasm", "both"],
          default: "c",
          description: "Target backend (default: c).",
        },
        timeoutMs: TIMEOUT_SCHEMA,
      },
      required: ["file"],
      additionalProperties: false,
    },
  },
  {
    name: "triad_mutate",
    description:
      "Run single-build C (strict/rt) + JS (managed) mutation testing with witness search over a disk .ts file.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", minLength: 1, description: "Path to the .ts file on disk." },
        noCache: {
          type: "boolean",
          description: "Disable reading/writing .triad-cache/mutate.json (default: false).",
        },
        all: {
          type: "boolean",
          description: "Include locally imported modules in mutation targets (default: false).",
        },
        failOnSurvived: {
          type: "boolean",
          description: "Set ok=false when any mutant survives (default: false).",
        },
        exclude: {
          type: "array",
          items: { type: "string", minLength: 1 },
          description: "Optional file paths to exclude from mutation targets (repeatable like CLI --exclude).",
        },
        timeoutMs: TIMEOUT_SCHEMA,
      },
      required: ["file"],
      additionalProperties: false,
    },
  },
  {
    name: "triad_prove",
    description:
      "Run per-function IR-based static SMT verification using native z3/cvc5 or bundled Z3 Wasm, returning obligation statuses, counterexamples, and remainingRtTrapSites.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", minLength: 1, description: "Path to the entry .ts file." },
        content: {
          type: "string",
          description: "Optional unsaved buffer content (disables disk prove cache for this call).",
        },
        overlays: OVERLAYS_SCHEMA,
        all: { type: "boolean", description: "Also prove locally imported modules (default: false)." },
        noCache: {
          type: "boolean",
          description: "Disable reading/writing .triad-cache/prove.json (default: false).",
        },
        strict: {
          type: "boolean",
          description: "Set ok=false when any obligation is unknown or timed out (default: false).",
        },
        proveTimeoutMs: PROVE_TIMEOUT_SCHEMA,
        timeoutMs: TIMEOUT_SCHEMA,
      },
      required: ["file"],
      additionalProperties: false,
    },
  },
  {
    name: "triad_build",
    description:
      "Compile a disk .ts entry file into a Node/Browser library or app bundle, or a standalone native executable (optionally with release SMT check elimination).",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", minLength: 1, description: "Path to the entry .ts file on disk." },
        outDir: { type: "string", minLength: 1, description: "Output directory path (default: 'dist')." },
        target: {
          type: "string",
          enum: ["node", "browser", "native"],
          default: "node",
          description: "Target runtime ('node', 'browser', or 'native', default: 'node').",
        },
        backend: {
          type: "string",
          enum: ["c", "wasm"],
          description: "Native/Wasm backend ('c' or 'wasm' for node; 'wasm' for browser; 'c' for native).",
        },
        mode: {
          type: "string",
          enum: ["lib", "app"],
          description:
            "Build mode ('lib' or 'app'; defaults to 'app' for target 'native' and 'lib' for 'node'/'browser').",
        },
        release: {
          type: "boolean",
          description:
            "Enable release SMT proof check elimination (and disable alloc tracking for target 'native'; default: false).",
        },
        strict: {
          type: "boolean",
          description: "Fail release build if any prove obligation is unknown or timed out (default: false).",
        },
        noCache: {
          type: "boolean",
          description: "Disable .triad-cache/prove.json during release build (default: false).",
        },
        proveTimeoutMs: PROVE_TIMEOUT_SCHEMA,
        timeoutMs: TIMEOUT_SCHEMA,
      },
      required: ["file"],
      additionalProperties: false,
    },
  },
] as const;

const MCP_TOOL_BY_NAME = new Map<string, (typeof MCP_TOOLS)[number]>(
  MCP_TOOLS.map((t) => [t.name, t]),
);

function okTool(payload: unknown, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  };
}

class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

type WorkerReq =
  | {
      readonly op: "test";
      readonly file: string;
      readonly backend: TestBackend;
      readonly all?: boolean;
      readonly filter?: string;
    }
  | {
      readonly op: "mutate";
      readonly file: string;
      readonly noCache: boolean;
      readonly all?: boolean;
      readonly failOnSurvived?: boolean;
      readonly exclude?: readonly string[];
    }
  | {
      readonly op: "prove";
      readonly file: string;
      readonly noCache: boolean;
      readonly all?: boolean;
      readonly strict?: boolean;
      readonly proveTimeoutMs?: number;
      readonly content?: string;
      readonly overlays?: Record<string, string>;
    }
  | {
      readonly op: "build";
      readonly file: string;
      readonly outDir?: string;
      readonly target: BuildTarget;
      readonly backend?: BuildBackend;
      readonly mode?: BuildMode;
      readonly release?: boolean;
      readonly strict?: boolean;
      readonly noCache?: boolean;
      readonly proveTimeoutMs?: number;
    };

type WorkerMsg = { readonly id: number; readonly req: WorkerReq } | { readonly shutdown: true };
type WorkerReply = { readonly id: number; readonly okToolArgs: [unknown, boolean?] };

const BUNDLED_TRIAD_PKG_DIRS = listBundledTriadPackageDirs();

/** Tracks non-overlaid disk mtimes so resident `tsgo` sessions invalidate edits between sequential MCP calls. */
class DiskCacheTracker {
  private static readonly MAX_TRACKED_FILES = 8192;
  private readonly mtimes = new Map<string, string | null>();
  private readonly trackedDirs = new Set<string>();
  private readonly trackedRoots = new Set<string>();
  private readonly extraFilesByRoot = new Map<string, Set<string>>();
  private readonly parsedImportStamp = new Map<string, string>();
  private readonly missingByImporter = new Map<string, readonly (readonly string[])[]>();

  private static isInsideDir(p: string, dir: string): boolean {
    if (p === dir) return true;
    const prefix = dir.endsWith(sep) ? dir : `${dir}${sep}`;
    return p.startsWith(prefix);
  }

  private static isBundledTriadDir(d: string): boolean {
    return BUNDLED_TRIAD_PKG_DIRS.some((bd) => DiskCacheTracker.isInsideDir(d, bd));
  }

  private static findScopeRoot(
    entryCanon: string,
    getStat: (canonPath: string) => string | null,
  ): string {
    const entryDir = dirname(entryCanon);
    let cur = entryDir;
    while (true) {
      const cfg = safeRealpath(join(cur, "tsconfig.json"));
      if (getStat(cfg) !== null) return dirname(cfg);
      const parent = dirname(cur);
      if (parent === cur) return entryDir;
      cur = parent;
    }
  }

  private static statMtime(canonPath: string): string | null {
    try {
      const st = statSync(canonPath);
      return st.isFile() ? `${st.mtimeMs}:${st.size}` : null;
    } catch {
      return null;
    }
  }

  private static createStatReader(): (canonPath: string) => string | null {
    const seen = new Map<string, string | null>();
    return (canonPath: string): string | null => {
      if (seen.has(canonPath)) return seen.get(canonPath)!;
      const stamp = DiskCacheTracker.statMtime(canonPath);
      seen.set(canonPath, stamp);
      return stamp;
    };
  }

  private static scanDirTrackableFiles(dir: string): string[] {
    const out: string[] = [];
    try {
      for (const ent of readdirSync(dir)) {
        if (isTriadTsFile(ent) || ent.toLowerCase().endsWith(".d.ts")) {
          out.push(safeRealpath(join(dir, ent)));
        }
      }
    } catch {
      // ignore missing or unreadable dirs
    }
    return out;
  }

  private recordMissingImportTargets(
    canonFile: string,
    curStamp: string | null,
    getStat: (canonPath: string) => string | null,
  ): void {
    if (!isTriadTsFile(canonFile)) return;
    if (curStamp === null) {
      this.parsedImportStamp.delete(canonFile);
      this.missingByImporter.delete(canonFile);
      return;
    }
    if (this.parsedImportStamp.get(canonFile) === curStamp) {
      const prevGroups = this.missingByImporter.get(canonFile);
      if (!prevGroups) return;
      const stillMissing = prevGroups.filter((group) => group.every((c) => getStat(c) === null));
      if (stillMissing.length > 0) this.missingByImporter.set(canonFile, stillMissing);
      else this.missingByImporter.delete(canonFile);
      return;
    }
    let src: string;
    try {
      src = readFileSync(canonFile, "utf8");
    } catch {
      this.parsedImportStamp.delete(canonFile);
      this.missingByImporter.delete(canonFile);
      return;
    }
    const curDir = dirname(canonFile);
    const missing: (readonly string[])[] = [];
    REL_IMPORT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = REL_IMPORT_RE.exec(src)) !== null) {
      const spec = m[1] ?? m[2];
      if (!spec) continue;
      const cands = relativeImportCandidates(curDir, spec).map((c) => safeRealpath(c));
      if (cands.every((c) => getStat(c) === null)) {
        missing.push(cands);
      }
    }
    this.parsedImportStamp.set(canonFile, curStamp);
    if (missing.length > 0) this.missingByImporter.set(canonFile, missing);
    else this.missingByImporter.delete(canonFile);
  }

  syncBeforeCall(session: TsHostSession, entryFile: string): void {
    const getStat = DiskCacheTracker.createStatReader();
    const candidates = new Set<string>();
    const entryCanon = safeRealpath(entryFile);
    const entryDir = dirname(entryCanon);
    const activeRoot = DiskCacheTracker.findScopeRoot(entryCanon, getStat);
    const extraFiles = this.extraFilesByRoot.get(activeRoot);
    const fileInScope = (p: string): boolean =>
      DiskCacheTracker.isInsideDir(p, activeRoot) || (extraFiles?.has(p) ?? false);

    candidates.add(entryCanon);

    const ancestorConfigs = new Set<string>();
    if (this.trackedDirs.has(entryDir) || this.trackedRoots.has(activeRoot)) {
      let cur = entryDir;
      while (true) {
        const cfg = safeRealpath(join(cur, "tsconfig.json"));
        if (this.mtimes.has(cfg) || getStat(cfg) !== null) {
          candidates.add(cfg);
          ancestorConfigs.add(cfg);
        }
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }

    for (const tracked of this.mtimes.keys()) {
      if (fileInScope(tracked) || ancestorConfigs.has(tracked)) {
        candidates.add(tracked);
      }
    }

    for (const d of this.trackedDirs) {
      if (!DiskCacheTracker.isInsideDir(d, activeRoot)) continue;
      for (const f of DiskCacheTracker.scanDirTrackableFiles(d)) {
        candidates.add(f);
      }
    }

    const watchedMissing = new Set<string>();
    for (const [importer, groups] of this.missingByImporter.entries()) {
      if (!fileInScope(importer)) continue;
      for (const group of groups) {
        for (const c of group) {
          candidates.add(c);
          watchedMissing.add(c);
        }
      }
    }

    const toInvalidate: string[] = [];
    for (const canon of candidates) {
      if (session.hasOverlay(canon)) continue;
      if (this.mtimes.has(canon) && DiskCacheTracker.isBundledTriadDir(dirname(canon))) continue;
      const curMtime = getStat(canon);
      const prevMtime = this.mtimes.get(canon);
      if (prevMtime === undefined) {
        if (
          curMtime !== null &&
          (this.trackedDirs.has(dirname(canon)) ||
            watchedMissing.has(canon) ||
            ancestorConfigs.has(canon))
        ) {
          toInvalidate.push(canon);
        }
        if (curMtime !== null) this.mtimes.set(canon, curMtime);
      } else if (curMtime !== prevMtime) {
        toInvalidate.push(canon);
        if (curMtime === null) {
          this.mtimes.delete(canon);
          this.parsedImportStamp.delete(canon);
          this.missingByImporter.delete(canon);
        } else {
          this.mtimes.set(canon, curMtime);
        }
      }
    }
    if (toInvalidate.length > 0) {
      session.invalidateFiles(toInvalidate);
    }
  }

  record(session: TsHostSession, files: readonly string[], entryFile?: string): void {
    const getStat = DiskCacheTracker.createStatReader();
    const newlyTrackedDirs = new Set<string>();
    const checkedDirs = new Set<string>();
    const recordedFiles = new Set<string>();
    const scopeTarget = entryFile ?? files[0];
    const activeRoot = scopeTarget
      ? DiskCacheTracker.findScopeRoot(safeRealpath(scopeTarget), getStat)
      : undefined;
    if (activeRoot) this.trackedRoots.add(activeRoot);

    const trackDir = (d: string): void => {
      if (!this.trackedDirs.has(d)) {
        this.trackedDirs.add(d);
        newlyTrackedDirs.add(d);
      }
    };
    const recordExtraFile = (canon: string): void => {
      if (!activeRoot) return;
      let extraFiles = this.extraFilesByRoot.get(activeRoot);
      if (!extraFiles) {
        extraFiles = new Set<string>();
        this.extraFilesByRoot.set(activeRoot, extraFiles);
      }
      extraFiles.add(canon);
    };
    const recordAncestors = (startDir: string): void => {
      let cur = startDir;
      while (!checkedDirs.has(cur)) {
        checkedDirs.add(cur);
        const cfg = safeRealpath(join(cur, "tsconfig.json"));
        if (!session.hasOverlay(cfg)) {
          const cm = getStat(cfg);
          if (cm !== null) this.mtimes.set(cfg, cm);
        }
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    };
    const recordFileAndAncestors = (canon: string, skipStatIfTracked = false): void => {
      if (!recordedFiles.has(canon)) {
        recordedFiles.add(canon);
        if (!session.hasOverlay(canon) && !(skipStatIfTracked && this.mtimes.has(canon))) {
          const m = getStat(canon);
          if (m !== null) this.mtimes.set(canon, m);
        }
      }
      if (!skipStatIfTracked) {
        recordAncestors(dirname(canon));
      }
    };

    for (const f of files) {
      const canon = safeRealpath(f);
      const d = dirname(canon);
      if (activeRoot === undefined || DiskCacheTracker.isInsideDir(d, activeRoot)) {
        trackDir(d);
      } else {
        recordExtraFile(canon);
      }
      recordFileAndAncestors(canon);
      if (!session.hasOverlay(canon)) {
        this.recordMissingImportTargets(canon, getStat(canon), getStat);
      }
    }
    const loadedFor = entryFile ? [entryFile, ...files] : files;
    for (const loaded of session.getLoadedFiles(loadedFor)) {
      const canon = safeRealpath(loaded);
      const d = dirname(canon);
      const inActiveRoot = activeRoot !== undefined && DiskCacheTracker.isInsideDir(d, activeRoot);
      const isBundled = DiskCacheTracker.isBundledTriadDir(d) && !inActiveRoot;
      if (isBundled) {
        recordFileAndAncestors(canon, true);
        continue;
      }
      if (inActiveRoot) {
        trackDir(d);
      } else {
        recordExtraFile(canon);
      }
      recordFileAndAncestors(canon);
      if (!session.hasOverlay(canon)) {
        this.recordMissingImportTargets(canon, getStat(canon), getStat);
      }
    }
    for (const d of newlyTrackedDirs) {
      for (const canon of DiskCacheTracker.scanDirTrackableFiles(d)) {
        if (!session.hasOverlay(canon) && !this.mtimes.has(canon)) {
          const m = getStat(canon);
          if (m !== null) this.mtimes.set(canon, m);
        }
      }
    }
    if (this.mtimes.size > DiskCacheTracker.MAX_TRACKED_FILES) {
      const keepExtra = activeRoot ? this.extraFilesByRoot.get(activeRoot) : undefined;
      for (const k of this.mtimes.keys()) {
        if (this.mtimes.size <= DiskCacheTracker.MAX_TRACKED_FILES) break;
        const inActive =
          (activeRoot !== undefined && DiskCacheTracker.isInsideDir(k, activeRoot)) ||
          (keepExtra?.has(k) ?? false);
        if (inActive || DiskCacheTracker.isBundledTriadDir(dirname(k))) continue;
        this.mtimes.delete(k);
        this.parsedImportStamp.delete(k);
        this.missingByImporter.delete(k);
      }
      for (const k of this.mtimes.keys()) {
        if (this.mtimes.size <= DiskCacheTracker.MAX_TRACKED_FILES) break;
        if (DiskCacheTracker.isBundledTriadDir(dirname(k))) continue;
        this.mtimes.delete(k);
        this.parsedImportStamp.delete(k);
        this.missingByImporter.delete(k);
      }
    }
  }
}

function buildOverlayMap(
  file: string,
  content: string | undefined,
  overlays: Record<string, string> | undefined,
): Map<string, string> {
  const map = new Map<string, string>();
  if (overlays) {
    for (const [p, text] of Object.entries(overlays)) {
      map.set(safeRealpath(p), text);
    }
  }
  if (content !== undefined) {
    map.set(safeRealpath(file), content);
  }
  return map;
}

async function withOverlaysAsync<T>(
  session: TsHostSession,
  file: string,
  content: string | undefined,
  overlays: Record<string, string> | undefined,
  fn: () => Promise<T> | T,
): Promise<T> {
  const map = buildOverlayMap(file, content, overlays);
  if (map.size === 0) return await fn();
  const keys = [...map.keys()];
  session.setOverlays(map);
  try {
    return await fn();
  } finally {
    session.clearOverlays(keys);
  }
}

async function runTrackedTool<T>(
  session: TsHostSession,
  tracker: DiskCacheTracker,
  entryFile: string,
  run: (
    absFile: string,
    ms: () => number,
    setRecordedFiles: (files: readonly string[]) => void,
  ) => Promise<T>,
): Promise<T> {
  const t0 = performance.now();
  const ms = (): number => +(performance.now() - t0).toFixed(2);
  tracker.syncBeforeCall(session, entryFile);
  const absFile = resolve(entryFile);
  let recordedFiles: readonly string[] = [absFile];
  try {
    return await run(absFile, ms, (files) => {
      if (files.length > 0) recordedFiles = files;
    });
  } finally {
    tracker.record(session, recordedFiles, entryFile);
  }
}

async function handleWorker(
  req: WorkerReq,
  session: TsHostSession,
  tracker: DiskCacheTracker,
): Promise<[unknown, boolean?]> {
  return await runTrackedTool(session, tracker, req.file, async (absFile, ms, setRecordedFiles) => {
    if (req.op === "test") {
      const r = await runTestFile(req.file, {
        backend: req.backend,
        session,
        ...(req.all ? { all: true } : {}),
        ...(req.filter !== undefined ? { filter: req.filter } : {}),
      });
      setRecordedFiles(r.files);
      const hasErrors = r.diagnostics.some((d) => d.severity === "error");
      const passed = r.results.filter((t) => t.ok).length;
      const failed = r.results.length - passed;
      const ok = !hasErrors && failed === 0;
      return [
        {
          ok,
          file: absFile,
          backend: req.backend,
          diagnostics: r.diagnostics,
          results: r.results,
          summary: { passed, failed, skipped: r.skipped },
          durationMs: ms(),
        },
      ];
    }

    if (req.op === "mutate") {
      const r = await mutateFile(req.file, {
        cache: !req.noCache,
        session,
        ...(req.all ? { all: true } : {}),
        ...(req.exclude && req.exclude.length > 0
          ? { skipFiles: new Set(req.exclude.map((p) => safeRealpath(resolve(p)))) }
          : {}),
      });
      if (r.files) setRecordedFiles(r.files);
      const hasErrors = r.diagnostics.some((d) => d.severity === "error");
      const ok = !hasErrors && !r.baselineFailure && !(req.failOnSurvived && r.summary.survived > 0);
      return [{ ok, file: absFile, ...r, durationMs: ms() }];
    }

    if (req.op === "prove") {
      const useCache = !req.noCache && req.content === undefined && req.overlays === undefined;
      const r = await withOverlaysAsync(session, req.file, req.content, req.overlays, async () => {
        const proved = await proveFile(req.file, {
          cache: useCache,
          session,
          ...(req.all ? { all: true } : {}),
          ...(req.proveTimeoutMs !== undefined ? { timeoutMs: req.proveTimeoutMs } : {}),
        });
        if (proved.files) {
          setRecordedFiles([...proved.files]);
        }
        return proved;
      });
      const { proved: _proved, ...rest } = r;
      const hasErrors = r.diagnostics.some((d) => d.severity === "error");
      const ok =
        !hasErrors &&
        r.summary.failed === 0 &&
        (!req.strict || (r.summary.unknown === 0 && r.summary.timeout === 0));
      return [{ ok, file: absFile, ...rest, durationMs: ms() }];
    }

    const outDir = resolve(req.outDir ?? "dist");
    const r = await buildProject({
      entryFile: req.file,
      outDir,
      target: req.target,
      ...(req.backend !== undefined ? { backend: req.backend } : {}),
      mode: req.mode ?? (req.target === "native" ? "app" : "lib"),
      ...(req.release ? { release: true } : {}),
      ...(req.strict ? { strict: true } : {}),
      ...(req.noCache ? { proveCache: false } : {}),
      ...(req.proveTimeoutMs !== undefined ? { proveTimeoutMs: req.proveTimeoutMs } : {}),
      session,
    });
    if (r.proveResult?.files) {
      setRecordedFiles([...r.proveResult.files]);
    } else {
      try {
        const { unionFiles } = collectLocalTsGraphs([req.file], session);
        if (unionFiles.length > 0) setRecordedFiles(unionFiles);
      } catch {
        // fallback already tracks absFile
      }
    }
    let proveResult: unknown;
    if (r.proveResult) {
      const { proved: _proved, ...proveRest } = r.proveResult;
      proveResult = proveRest;
    }
    const { proveResult: _pr, ...buildRest } = r;
    const hasErrors = r.diagnostics.some((d) => d.severity === "error");
    return [
      {
        ok: !hasErrors,
        file: absFile,
        ...buildRest,
        ...(proveResult !== undefined ? { proveResult } : {}),
        durationMs: ms(),
      },
    ];
  });
}

const MAX_WORKER_STDERR = 64 * 1024;
const MAX_MCP_LINE_BYTES = 16 * 1024 * 1024;

function killWorker(child: ChildProcess, sig: "SIGTERM" | "SIGKILL"): void {
  if (process.platform !== "win32" && child.pid) {
    try {
      process.kill(-child.pid, sig);
      return;
    } catch {
      // fall through to direct kill
    }
  }
  try {
    child.kill(sig);
  } catch {
    // ignored
  }
}

async function* readMcpLines(
  input: McpInputStream,
  signal: AbortSignal,
): AsyncGenerator<{ ok: true; line: string } | { ok: false }> {
  if (signal.aborted) return;
  let chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of input as AsyncIterable<Buffer | string>) {
      if (signal.aborted) return;
      const piece = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      let start = 0;
      while (start < piece.length) {
        const nl = piece.indexOf(0x0a, start);
        if (nl < 0) {
          const rem = piece.length - start;
          if (total + rem > MAX_MCP_LINE_BYTES) {
            chunks = [];
            total = 0;
            yield { ok: false };
            return;
          }
          chunks.push(start === 0 ? piece : piece.subarray(start));
          total += rem;
          break;
        }
        const segLen = nl - start;
        if (total + segLen > MAX_MCP_LINE_BYTES) {
          chunks = [];
          total = 0;
          yield { ok: false };
          return;
        }
        chunks.push(piece.subarray(start, nl));
        const buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total + segLen);
        chunks = [];
        total = 0;
        const line = buf.toString("utf8").trim();
        if (line) {
          yield { ok: true, line };
          if (signal.aborted) return;
        }
        start = nl + 1;
      }
    }
  } catch (err) {
    if (signal.aborted && (err as { code?: unknown })?.code === "ERR_STREAM_PREMATURE_CLOSE") {
      return;
    }
    throw err;
  }
  if (!signal.aborted && total > 0) {
    const buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    const line = buf.toString("utf8").trim();
    if (line) yield { ok: true, line };
  }
}

class McpWorker {
  private child: ChildProcess | null = null;
  private nextId = 1;
  private closed = false;
  private closePromise: Promise<void> | undefined;
  private forceKill: (() => void) | undefined;
  private pending:
    | {
        id: number;
        file: string;
        resolve: (res: ReturnType<typeof okTool>) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  private stderr = "";
  private chain: Promise<unknown> = Promise.resolve();

  run(req: WorkerReq, timeoutMs = 30_000): Promise<ReturnType<typeof okTool>> {
    const p = this.chain.then(() => this.runOne(req, timeoutMs));
    this.chain = p.catch(() => undefined);
    return p;
  }

  private settlePending(errorMsg: string): void {
    const cur = this.pending;
    if (!cur) return;
    this.pending = undefined;
    clearTimeout(cur.timer);
    cur.resolve(okTool({ ok: false, file: cur.file, error: errorMsg }, true));
  }

  private ensureChild(): ChildProcess {
    if (this.child) return this.child;
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      detached: process.platform !== "win32",
      env: { ...process.env, TRIAD_MCP_WORKER: "1" },
    });
    // Discard child/native stdout so JSON-RPC transport is never corrupted.
    child.stdout?.resume();
    child.stderr?.on("data", (d) => {
      if (this.child !== child || this.stderr.length >= MAX_WORKER_STDERR) return;
      this.stderr += d.toString("utf8").slice(0, MAX_WORKER_STDERR - this.stderr.length);
    });
    child.on("message", (msg: WorkerReply) => {
      if (this.child !== child) return;
      const cur = this.pending;
      if (!cur || msg.id !== cur.id) return;
      this.pending = undefined;
      clearTimeout(cur.timer);
      cur.resolve(okTool(msg.okToolArgs[0], msg.okToolArgs[1]));
    });
    child.on("error", (err) => {
      if (this.child !== child) return;
      this.child = null;
      this.settlePending(err.message);
    });
    child.on("close", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      const cur = this.pending;
      if (!cur) return;
      this.pending = undefined;
      clearTimeout(cur.timer);
      const errText = this.stderr.trim();
      cur.resolve(
        okTool(
          {
            ok: false,
            file: cur.file,
            error: `worker exited (code=${code}, signal=${signal})`,
            ...(errText ? { stderr: errText } : {}),
          },
          true,
        ),
      );
    });
    this.child = child;
    return child;
  }

  private runOne(req: WorkerReq, timeoutMs: number): Promise<ReturnType<typeof okTool>> {
    if (this.closed) {
      return Promise.resolve(okTool({ ok: false, file: req.file, error: "worker closed" }, true));
    }
    return new Promise((resolvePromise) => {
      const child = this.ensureChild();
      const id = this.nextId++;
      this.stderr = "";
      const timer = setTimeout(() => {
        if (this.pending?.id !== id) return;
        this.pending = undefined;
        if (this.child === child) this.child = null;
        killWorker(child, "SIGKILL");
        resolvePromise(
          okTool(
            { ok: false, file: req.file, error: `timed out after ${timeoutMs}ms`, timedOut: true },
            true,
          ),
        );
      }, timeoutMs);
      this.pending = { id, file: req.file, resolve: resolvePromise, timer };
      try {
        child.send({ id, req } satisfies WorkerMsg);
      } catch (err) {
        if (this.pending?.id === id) {
          this.pending = undefined;
          clearTimeout(timer);
          killWorker(child, "SIGKILL");
          if (this.child === child) this.child = null;
          resolvePromise(
            okTool(
              { ok: false, file: req.file, error: err instanceof Error ? err.message : String(err) },
              true,
            ),
          );
        }
      }
    });
  }

  async close(immediate = false): Promise<void> {
    this.closed = true;
    this.settlePending(immediate ? "worker aborted" : "worker closed");
    if (immediate && this.forceKill) {
      this.forceKill();
    }
    if (this.closePromise) {
      return await this.closePromise;
    }
    const child = this.child;
    this.child = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    this.closePromise = new Promise<void>((res) => {
      let settled = false;
      let sigtermTimer: ReturnType<typeof setTimeout> | undefined;
      let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (sigtermTimer) clearTimeout(sigtermTimer);
        if (sigkillTimer) clearTimeout(sigkillTimer);
        this.forceKill = undefined;
        res();
      };
      this.forceKill = () => {
        if (sigtermTimer) clearTimeout(sigtermTimer);
        if (sigkillTimer) clearTimeout(sigkillTimer);
        killWorker(child, "SIGKILL");
        sigkillTimer = setTimeout(finish, 500);
        sigkillTimer.unref();
      };
      child.once("close", finish);
      if (immediate) {
        this.forceKill();
        return;
      }
      sigtermTimer = setTimeout(() => {
        killWorker(child, "SIGTERM");
        sigkillTimer = setTimeout(() => {
          killWorker(child, "SIGKILL");
          finish();
        }, 200);
        sigkillTimer.unref();
      }, 1000);
      sigtermTimer.unref();
      try {
        if (child.connected) child.send({ shutdown: true } satisfies WorkerMsg);
        else killWorker(child, "SIGTERM");
      } catch {
        killWorker(child, "SIGTERM");
      }
    });
    return await this.closePromise;
  }
}

type ToolPropSchema = {
  readonly type: "string" | "boolean" | "integer" | "object" | "array";
  readonly minLength?: number;
  readonly enum?: readonly string[];
  readonly minimum?: number;
  readonly maximum?: number;
  readonly propertyNames?: { readonly minLength?: number };
  readonly items?: { readonly type: "string"; readonly minLength?: number };
};

function validateToolArgs(tool: string, args: Record<string, unknown>): void {
  const spec = MCP_TOOL_BY_NAME.get(tool);
  if (!spec) throw new RpcError(-32602, `unknown tool '${tool}'`);
  const schema = spec.inputSchema as {
    readonly properties: Record<string, ToolPropSchema>;
    readonly required?: readonly string[];
  };
  const props = schema.properties;
  for (const key of Object.keys(args)) {
    if (Object.hasOwn(props, key)) continue;
    if ((key === "content" || key === "overlays") && !Object.hasOwn(props, "content")) {
      throw new RpcError(-32602, `'${tool}' only supports real disk files ('${key}' is not allowed)`);
    }
    throw new RpcError(-32602, `'${tool}' does not accept unknown argument '${key}'`);
  }
  if (schema.required) {
    for (const req of schema.required) {
      if (args[req] === undefined) {
        const p = props[req];
        throw new RpcError(
          -32602,
          p?.type === "string" && p.minLength === 1
            ? `'${tool}' requires non-empty string '${req}'`
            : `'${tool}' requires '${req}'`,
        );
      }
    }
  }
  for (const [key, prop] of Object.entries(props)) {
    const raw = args[key];
    if (raw === undefined) continue;
    if (prop.type === "string") {
      if (typeof raw !== "string") {
        throw new RpcError(-32602, `'${tool}' '${key}' must be a string`);
      }
      if (prop.minLength !== undefined && raw.length < prop.minLength) {
        throw new RpcError(-32602, `'${tool}' '${key}' must be a non-empty string`);
      }
      if (prop.enum && !prop.enum.includes(raw)) {
        throw new RpcError(
          -32602,
          `'${tool}' invalid ${key} '${raw}' (expected ${prop.enum.map((v) => `'${v}'`).join(", ")})`,
        );
      }
    } else if (prop.type === "boolean") {
      if (typeof raw !== "boolean") {
        throw new RpcError(-32602, `'${tool}' '${key}' must be a boolean`);
      }
    } else if (prop.type === "integer") {
      if (
        typeof raw !== "number" ||
        !Number.isInteger(raw) ||
        (prop.minimum !== undefined && raw < prop.minimum) ||
        (prop.maximum !== undefined && raw > prop.maximum)
      ) {
        throw new RpcError(
          -32602,
          `'${tool}' '${key}' must be a finite integer in [${prop.minimum}, ${prop.maximum}]`,
        );
      }
    } else if (prop.type === "object") {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new RpcError(-32602, `'${key}' must be a plain object mapping paths to strings`);
      }
      const minKey = prop.propertyNames?.minLength ?? 0;
      for (const [ek, ev] of Object.entries(raw)) {
        if (ek.length < minKey || typeof ev !== "string") {
          throw new RpcError(-32602, `'${key}' must map non-empty paths to strings`);
        }
      }
    } else if (prop.type === "array") {
      if (!Array.isArray(raw)) {
        throw new RpcError(-32602, `'${tool}' '${key}' must be an array`);
      }
      if (prop.items?.type === "string") {
        const minLen = prop.items.minLength ?? 0;
        for (const el of raw) {
          if (typeof el !== "string" || el.length < minLen) {
            throw new RpcError(
              -32602,
              minLen > 0
                ? `'${tool}' '${key}' entries must be non-empty strings`
                : `'${tool}' '${key}' entries must be strings`,
            );
          }
        }
      }
    }
  }
}

function validateEntryFile(file: string, inOverlays: boolean): string | undefined {
  if (!isTriadTsFile(file)) {
    return `unsupported file '${file}': TriadScript only accepts '.ts' files`;
  }
  if (!inOverlays) {
    try {
      if (!existsSync(file)) return `no such file: ${file}`;
      if (!statSync(file).isFile()) return `not a file: ${file}`;
    } catch {
      return `no such file: ${file}`;
    }
  }
  return undefined;
}

function readResource(uri: unknown) {
  if (typeof uri !== "string" || !uri) {
    throw new RpcError(-32602, "resources/read requires non-empty string 'uri'");
  }
  if (uri === "triad://core-types") {
    const text = readFileSync(resolveTriadCoreTypesEntry(process.cwd()), "utf8");
    return { contents: [{ uri, mimeType: "text/typescript", text }] };
  }
  if (uri === "triad://diagnostics") {
    const text = JSON.stringify(DIAGNOSTIC_CATALOG, null, 2);
    return { contents: [{ uri, mimeType: "application/json", text }] };
  }
  throw new RpcError(-32602, `unknown resource '${uri}'`);
}

/** Runs the newline-delimited JSON-RPC 2.0 MCP server until input EOF or termination signal. */
export async function serveMcp(opts: McpOptions = {}): Promise<number> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const session = opts.session ?? createTsSession();
  const ownSession = !opts.session;
  const tracker = new DiskCacheTracker();
  const worker = new McpWorker();

  const send = (msg: unknown): void => {
    output.write(`${JSON.stringify(msg)}\n`);
  };

  const resolveOverlayTarget = (args: Record<string, unknown>) => {
    const file = args.file as string;
    const content = args.content as string | undefined;
    const overlays = args.overlays as Record<string, string> | undefined;
    const canonFile = safeRealpath(file);
    const inOverlays =
      content !== undefined ||
      (overlays !== undefined && Object.keys(overlays).some((k) => safeRealpath(k) === canonFile));
    return { file, content, overlays, inOverlays };
  };

  const callTool = async (name: string, args: Record<string, unknown>) => {
    validateToolArgs(name, args);

    if (name === "triad_explain") {
      const code = args.code as string;
      const entry = explainCode(code);
      if (!entry) return okTool({ error: `unknown diagnostic or trap code '${code}'` }, true);
      return okTool(entry);
    }

    if (name === "triad_check" || name === "triad_query") {
      const { file, content, overlays, inOverlays } = resolveOverlayTarget(args);
      const fileErr = validateEntryFile(file, inOverlays);
      if (fileErr) return okTool({ ok: false, error: fileErr }, true);

      return await runTrackedTool(session, tracker, file, async (absFile, ms) => {
        if (name === "triad_check") {
          const res = await withOverlaysAsync(session, file, content, overlays, () =>
            checkFiles([file], { session }),
          );
          return okTool({
            ok: res.diagnostics.every((d) => d.severity !== "error"),
            file: absFile,
            diagnostics: res.diagnostics,
            durationMs: ms(),
          });
        }
        const q = await withOverlaysAsync(session, file, content, overlays, () =>
          queryFile(file, { session }),
        );
        return okTool({ ok: q.diagnostics.every((d) => d.severity !== "error"), ...q, durationMs: ms() });
      });
    }

    const timeoutMs = (args.timeoutMs as number | undefined) ?? 30_000;

    if (name === "triad_prove") {
      const { file, content, overlays, inOverlays } = resolveOverlayTarget(args);
      const fileErr = validateEntryFile(file, inOverlays);
      if (fileErr) return okTool({ ok: false, error: fileErr }, true);
      return await worker.run(
        {
          op: "prove",
          file,
          noCache: Boolean(args.noCache),
          ...(args.all ? { all: true } : {}),
          ...(args.strict ? { strict: true } : {}),
          ...(args.proveTimeoutMs !== undefined
            ? { proveTimeoutMs: args.proveTimeoutMs as number }
            : {}),
          ...(content !== undefined ? { content } : {}),
          ...(overlays !== undefined ? { overlays } : {}),
        },
        timeoutMs,
      );
    }

    const file = args.file as string;
    const fileErr = validateEntryFile(file, false);
    if (fileErr) return okTool({ ok: false, error: fileErr }, true);

    if (name === "triad_test") {
      return await worker.run(
        {
          op: "test",
          file,
          backend: (args.backend as TestBackend | undefined) ?? "c",
          ...(args.all ? { all: true } : {}),
          ...(args.filter !== undefined ? { filter: args.filter as string } : {}),
        },
        timeoutMs,
      );
    }

    if (name === "triad_mutate") {
      const exclude = args.exclude as readonly string[] | undefined;
      return await worker.run(
        {
          op: "mutate",
          file,
          noCache: Boolean(args.noCache),
          ...(args.all ? { all: true } : {}),
          ...(args.failOnSurvived ? { failOnSurvived: true } : {}),
          ...(exclude && exclude.length > 0 ? { exclude } : {}),
        },
        timeoutMs,
      );
    }

    const buildTarget = (args.target as BuildTarget | undefined) ?? "node";
    const buildBackend = args.backend as BuildBackend | undefined;
    const buildMode = args.mode as BuildMode | undefined;
    if (!args.release && (args.strict || args.noCache || args.proveTimeoutMs !== undefined)) {
      return okTool(
        { ok: false, error: "triad_build: 'strict', 'noCache', and 'proveTimeoutMs' require 'release: true'" },
        true,
      );
    }
    const comboErr = validateBuildTargetCombo(buildTarget, buildBackend, buildMode, false);
    if (comboErr) {
      return okTool({ ok: false, error: `triad_build: ${comboErr}` }, true);
    }

    return await worker.run(
      {
        op: "build",
        file,
        ...(args.outDir !== undefined ? { outDir: args.outDir as string } : {}),
        target: buildTarget,
        ...(buildBackend !== undefined ? { backend: buildBackend } : {}),
        ...(buildMode !== undefined ? { mode: buildMode } : {}),
        ...(args.release ? { release: true } : {}),
        ...(args.strict ? { strict: true } : {}),
        ...(args.noCache ? { noCache: true } : {}),
        ...(args.proveTimeoutMs !== undefined
          ? { proveTimeoutMs: args.proveTimeoutMs as number }
          : {}),
      },
      timeoutMs,
    );
  };

  const ac = new AbortController();
  const closeInput = (): void => {
    ac.abort();
    input.pause();
    if ("destroy" in input && typeof (input as { destroy?: () => void }).destroy === "function") {
      (input as { destroy: () => void }).destroy();
    }
    void worker.close(true);
  };
  process.on("SIGINT", closeInput);
  process.on("SIGTERM", closeInput);

  try {
    for await (const item of readMcpLines(input, ac.signal)) {
      if (ac.signal.aborted) break;
      if (!item.ok) {
        send({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "Invalid Request: line exceeds size limit" },
        });
        break;
      }
      const line = item.line;
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(line);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
          continue;
        }
        msg = parsed as Record<string, unknown>;
      } catch {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
        continue;
      }

      const hasId = Object.hasOwn(msg, "id") && msg.id !== undefined;
      const validId = typeof msg.id === "string" || typeof msg.id === "number";
      if (hasId && !validId) {
        send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
        continue;
      }
      const id = hasId ? (msg.id as string | number) : null;
      if (msg.jsonrpc !== "2.0") {
        send({ jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } });
        continue;
      }
      const method = msg.method;
      if (typeof method !== "string") {
        send({ jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } });
        continue;
      }
      if (!hasId) continue;

      if (
        Object.hasOwn(msg, "params") &&
        msg.params !== undefined &&
        (!msg.params || typeof msg.params !== "object" || Array.isArray(msg.params))
      ) {
        send({ jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid params: expected object" } });
        continue;
      }

      const params = (msg.params ?? {}) as Record<string, unknown>;
      try {
        let result: unknown;
        if (method === "initialize") {
          result = {
            protocolVersion:
              typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-03-26",
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: "triad", version: "1.0.0" },
          };
        } else if (method === "ping") {
          result = {};
        } else if (method === "tools/list") {
          result = { tools: MCP_TOOLS };
        } else if (method === "resources/list") {
          result = { resources: MCP_RESOURCES };
        } else if (method === "resources/read") {
          result = readResource(params.uri);
        } else if (method === "tools/call") {
          const name = params.name;
          if (typeof name !== "string" || !name) {
            throw new RpcError(-32602, "tools/call requires non-empty string 'name'");
          }
          if (
            Object.hasOwn(params, "arguments") &&
            params.arguments !== undefined &&
            (!params.arguments || typeof params.arguments !== "object" || Array.isArray(params.arguments))
          ) {
            throw new RpcError(-32602, "tools/call 'arguments' must be an object");
          }
          const toolArgs = (params.arguments ?? {}) as Record<string, unknown>;
          result = await callTool(name, toolArgs);
          if (ac.signal.aborted) break;
        } else {
          throw new RpcError(-32601, `Method not found: ${method}`);
        }
        send({ jsonrpc: "2.0", id, result });
      } catch (e) {
        if (ac.signal.aborted) break;
        if (e instanceof RpcError) {
          send({ jsonrpc: "2.0", id, error: { code: e.code, message: e.message } });
        } else {
          send({
            jsonrpc: "2.0",
            id,
            error: { code: -32603, message: e instanceof Error ? e.message : String(e) },
          });
        }
      }
    }
  } finally {
    await worker.close(ac.signal.aborted);
    process.off("SIGINT", closeInput);
    process.off("SIGTERM", closeInput);
    await shutdownSmt();
    if (ownSession) session.close();
  }
  return 0;
}

if (
  process.env.TRIAD_MCP_WORKER === "1" &&
  process.argv[1] &&
  import.meta.url === pathToFileURL(safeRealpath(process.argv[1])).href
) {
  const session = createTsSession();
  const tracker = new DiskCacheTracker();
  const safeSend = (msg: WorkerReply): void => {
    if (!process.connected) return;
    try {
      process.send?.(msg);
    } catch {
      // Ignore broken IPC channel while shutting down.
    }
  };
  let closing = false;
  let queue: Promise<void> = Promise.resolve();
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    queue = queue
      .then(async () => {
        try {
          await shutdownSmt();
          session.close();
        } finally {
          process.exit(0);
        }
      })
      .catch(() => {
        process.exit(0);
      });
  };
  process.on("disconnect", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("message", (msg: WorkerMsg) => {
    if ("shutdown" in msg && msg.shutdown) {
      shutdown();
      return;
    }
    const { id, req } = msg as { id: number; req: WorkerReq };
    queue = queue
      .then(async () => {
        if (closing) return;
        try {
          const okToolArgs = await handleWorker(req, session, tracker);
          safeSend({ id, okToolArgs });
        } catch (e) {
          const errMsg = e instanceof Error ? e.message : String(e);
          safeSend({
            id,
            okToolArgs: [{ ok: false, file: req.file, error: errMsg }, true],
          });
        }
      })
      .catch(() => undefined);
  });
}
