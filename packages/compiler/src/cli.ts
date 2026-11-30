#!/usr/bin/env node
// TriadScript CLI (check, test, build, run, prove, mutate, query, explain, mcp). Exit codes: 0 ok, 1 compile/test/prove/mutate errors, 2 usage / CLI error, 70 internal error.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isTriadTsFile } from "./ast-utils.ts";
import { buildProject } from "./build-browser.ts";
import type { BuildBackend, BuildMode, BuildTarget } from "./build-node.ts";
import { dedupeDiagnostics, diagnosticKey, type Diagnostic } from "./diagnostics.ts";
import { explainCode } from "./explain.ts";
import { serveMcp } from "./mcp.ts";
import { mutateFile, type MutateSkippedTarget } from "./mutate.ts";
import { NativeBuildError } from "./native.ts";
import { checkFiles } from "./overlay.ts";
import { proveFile, type ProveSkippedFn } from "./prove.ts";
import { queryFiles } from "./query.ts";
import { shutdownSmt } from "./smt.ts";
import {
  collectLocalTsGraph,
  resolveLocalSpecifier,
  runTestFile,
  type TestBackend,
} from "./test-runner.ts";
import {
  SyntaxKind,
  createTsSession,
  isInsideNodeModules,
  resolveExternalPackageEntry,
  resolveTriadCoreEntry,
  resolveTriadCoreInternalEntry,
  resolveTriadStdEntry,
  resolveTriadStdNodeEntry,
  safeRealpath,
  type Node,
  type TsHostSession,
  type ts,
} from "./ts-host.ts";
import { WasmBuildError } from "./wasm-build.ts";

const CLI_NAME = "triad";
const USAGE = `usage: ${CLI_NAME} <check|test|build|run|prove|mutate|query|explain|mcp> [--json] [--fix] [--all] [--filter=<pat>] [--backend=c|wasm|both] [--target=node|browser] [--mode=lib|app] [--release] [--strict] [--no-cache] [--fail-on-survived] [--timeout=<ms>] [-o <dir>] <file...|code...> [-- app-args...]`;
const RUN_CACHE_VERSION = "triad-run-v1";
let runTmpSeq = 0;

const CLI_PARSE_OPTIONS = {
  help: { type: "boolean", short: "h" },
  json: { type: "boolean" },
  fix: { type: "boolean" },
  all: { type: "boolean" },
  filter: { type: "string" },
  backend: { type: "string" },
  target: { type: "string" },
  mode: { type: "string" },
  out: { type: "string", short: "o" },
  release: { type: "boolean" },
  strict: { type: "boolean" },
  "no-cache": { type: "boolean" },
  "fail-on-survived": { type: "boolean" },
  timeout: { type: "string" },
} as const;

class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliError";
  }
}

function lineStartsOf(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 13) {
      if (text.charCodeAt(i + 1) === 10) i++;
      starts.push(i + 1);
    } else if (ch === 10 || ch === 0x2028 || ch === 0x2029) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function toOffset(
  starts: readonly number[],
  textLen: number,
  line: number,
  col: number,
): number | undefined {
  if (line < 1 || line > starts.length || col < 1) return undefined;
  const off = starts[line - 1]! + col - 1;
  return off >= 0 && off <= textLen ? off : undefined;
}

function applyDiagnosticFixes(
  diagnostics: readonly Diagnostic[],
): { file: string; applied: number }[] {
  const byFile = new Map<
    string,
    { display: string; fixes: NonNullable<Diagnostic["fixes"]>[number][] }
  >();
  for (const d of diagnostics) {
    const fix = d.fixes?.[0];
    if (!fix?.edits.length) continue;
    const absPath = resolve(d.file);
    let entry = byFile.get(absPath);
    if (!entry) {
      entry = { display: d.file, fixes: [] };
      byFile.set(absPath, entry);
    }
    entry.fixes.push(fix);
  }
  const editsOverlap = (
    a: { startOff: number; endOff: number },
    b: { startOff: number; endOff: number },
  ): boolean =>
    a.startOff === b.startOff && a.endOff === b.endOff
      ? true
      : a.startOff < b.endOff && b.startOff < a.endOff;

  const results: { file: string; applied: number }[] = [];
  for (const [absPath, { display, fixes }] of byFile) {
    const text = readFileSync(absPath, "utf8");
    const starts = lineStartsOf(text);
    const acceptedKeys = new Set<string>();
    const accepted: { startOff: number; endOff: number; newText: string }[] = [];
    for (const fix of fixes) {
      const unique: { startOff: number; endOff: number; newText: string; key: string }[] = [];
      const seenInFix = new Set<string>();
      let ok = true;
      for (const e of fix.edits) {
        const startOff = toOffset(starts, text.length, e.range.start.line, e.range.start.col);
        const endOff = toOffset(starts, text.length, e.range.end.line, e.range.end.col);
        if (startOff === undefined || endOff === undefined || endOff < startOff) {
          ok = false;
          break;
        }
        const key = `${startOff}:${endOff}:${e.newText}`;
        if (seenInFix.has(key)) continue;
        seenInFix.add(key);
        unique.push({ startOff, endOff, newText: e.newText, key });
      }
      if (!ok) continue;
      const novel = unique.filter((r) => !acceptedKeys.has(r.key));
      if (!novel.length) continue;
      const selfClash = unique.some((a, i) => unique.some((b, j) => i < j && editsOverlap(a, b)));
      const accClash = !selfClash && novel.some((a) => accepted.some((b) => editsOverlap(a, b)));
      if (selfClash || accClash) continue;
      for (const r of novel) {
        acceptedKeys.add(r.key);
        accepted.push({ startOff: r.startOff, endOff: r.endOff, newText: r.newText });
      }
    }
    if (!accepted.length) continue;
    accepted.sort((a, b) => a.startOff - b.startOff || a.endOff - b.endOff);
    let updated = text;
    for (let i = accepted.length - 1; i >= 0; i--) {
      const e = accepted[i]!;
      updated = updated.slice(0, e.startOff) + e.newText + updated.slice(e.endOff);
    }
    writeFileSync(absPath, updated, "utf8");
    results.push({ file: display, applied: accepted.length });
  }
  return results;
}

function findNearestTsconfigPath(startDir: string): string | undefined {
  let cur = safeRealpath(startDir);
  while (true) {
    if (isInsideNodeModules(cur)) return undefined;
    const cand = join(cur, "tsconfig.json");
    if (existsSync(cand)) {
      try {
        if (statSync(cand).isFile()) return safeRealpath(cand);
      } catch {
        // ignore transient fs errors
      }
    }
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

function collectRunInputFiles(
  absEntry: string,
  session: TsHostSession,
): {
  readonly graphFiles: readonly string[];
  readonly extraInputFiles: readonly string[];
} {
  const graphFiles = collectLocalTsGraph(absEntry, session);
  const extraSet = new Set<string>();
  const scannedDirs = new Set<string>();

  const nearestTsconfig = findNearestTsconfigPath(dirname(safeRealpath(absEntry)));
  if (nearestTsconfig) {
    extraSet.add(nearestTsconfig);
    try {
      const parsed = JSON.parse(readFileSync(nearestTsconfig, "utf8")) as { extends?: unknown };
      if (typeof parsed.extends === "string" && parsed.extends.startsWith(".")) {
        const extCand = resolve(dirname(nearestTsconfig), parsed.extends);
        for (const p of [extCand, `${extCand}.json`]) {
          if (existsSync(p) && statSync(p).isFile()) {
            extraSet.add(safeRealpath(p));
            break;
          }
        }
      }
    } catch {
      // ignore invalid JSON here; ts-host will surface diagnostics during build
    }
  }

  const opened = session.openForFiles(graphFiles);
  for (const f of graphFiles) {
    const absF = resolve(f);
    const host = opened.hostsByFile.get(absF);
    const sf = host?.getSourceFile(absF);
    if (host) {
      for (const cSf of host.getAmbientCDeclFiles()) {
        extraSet.add(safeRealpath(cSf.fileName));
      }
    }
    const dir = dirname(safeRealpath(absF));
    if (!scannedDirs.has(dir)) {
      scannedDirs.add(dir);
      try {
        for (const ent of readdirSync(dir)) {
          if (!ent.toLowerCase().endsWith(".c.d.ts")) continue;
          const full = join(dir, ent);
          if (existsSync(full) && statSync(full).isFile()) {
            extraSet.add(safeRealpath(full));
          }
        }
      } catch {
        // ignore dir scan errors
      }
    }
    if (sf) {
      for (const stmt of sf.statements) {
        const specNode =
          "moduleSpecifier" in stmt
            ? (stmt as { readonly moduleSpecifier?: { readonly text?: unknown } }).moduleSpecifier
            : undefined;
        if (specNode && typeof specNode.text === "string") {
          const local = resolveLocalSpecifier(specNode.text, absF, session);
          if (local?.kind === "local-other") extraSet.add(local.path);
        }
      }
    }
  }

  const rootDir = dirname(safeRealpath(absEntry));
  for (const pkgPath of [
    resolveTriadCoreEntry(rootDir),
    resolveTriadCoreInternalEntry(rootDir),
    resolveTriadStdEntry(rootDir),
    resolveTriadStdNodeEntry(rootDir),
  ]) {
    extraSet.add(safeRealpath(pkgPath));
  }
  for (const f of graphFiles) {
    const absF = resolve(f);
    const sf = opened.hostsByFile.get(absF)?.getSourceFile(absF);
    if (!sf) continue;
    const fDir = dirname(absF);
    const addTriadSpec = (spec: string): void => {
      if (!spec.startsWith("@triad/")) return;
      const resolved = resolveExternalPackageEntry(spec, fDir, "runtime");
      if (resolved) extraSet.add(safeRealpath(resolved));
    };
    for (const stmt of sf.statements) {
      const specNode =
        "moduleSpecifier" in stmt
          ? (stmt as { readonly moduleSpecifier?: { readonly text?: unknown } }).moduleSpecifier
          : undefined;
      if (specNode && typeof specNode.text === "string") {
        addTriadSpec(specNode.text);
      }
    }
    const scanDyn = (n: Node): void => {
      if (
        n.kind === SyntaxKind.CallExpression &&
        (n as ts.CallExpression).expression.kind === SyntaxKind.ImportKeyword &&
        (n as ts.CallExpression).arguments[0]?.kind === SyntaxKind.StringLiteral
      ) {
        addTriadSpec(((n as ts.CallExpression).arguments[0] as ts.StringLiteral).text);
      }
      n.forEachChild(scanDyn);
    };
    scanDyn(sf);
  }

  return { graphFiles, extraInputFiles: [...extraSet].sort() };
}

function computeRunCacheKey(params: {
  readonly absEntry: string;
  readonly backend: BuildBackend;
  readonly release: boolean;
  readonly strict: boolean;
  readonly session: TsHostSession;
}): string {
  const { absEntry, backend, release, strict, session } = params;
  const { graphFiles, extraInputFiles } = collectRunInputFiles(absEntry, session);
  const hash = createHash("sha256");
  hash.update(`${RUN_CACHE_VERSION}\0${process.platform}\0${process.arch}\0${process.version}\0`);
  hash.update(`${backend}\0${release ? "1" : "0"}\0${strict ? "1" : "0"}\0${safeRealpath(absEntry)}\0`);

  const allFiles = [...new Set([...graphFiles.map((f) => safeRealpath(f)), ...extraInputFiles])].sort();
  for (const f of allFiles) {
    hash.update(`F:${f}\0`);
    try {
      const content = readFileSync(f);
      hash.update(`${content.byteLength}\0`);
      hash.update(content);
      hash.update("\0");
    } catch {
      hash.update("MISSING\0");
    }
  }
  return hash.digest("hex").slice(0, 32);
}

const RUN_CACHE_MANIFEST = ".triad-run-cache.json";

function isValidRunCacheDir(cacheDir: string, backend: BuildBackend): boolean {
  const manifestPath = join(cacheDir, RUN_CACHE_MANIFEST);
  if (!existsSync(manifestPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      version?: unknown;
      backend?: unknown;
      outputs?: unknown;
    };
    if (parsed.version !== 1 || parsed.backend !== backend || !Array.isArray(parsed.outputs)) {
      return false;
    }
    const outputs = parsed.outputs.filter((x): x is string => typeof x === "string");
    if (!outputs.includes("app.js")) return false;
    return outputs.every((name) => {
      const p = join(cacheDir, name);
      return existsSync(p) && statSync(p).isFile();
    });
  } catch {
    return false;
  }
}

async function execNodeApp(params: {
  readonly appJsPath: string;
  readonly appArgs: readonly string[];
  readonly captureOutput: boolean;
  readonly timeoutMs?: number;
}): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}> {
  const { appJsPath, appArgs, captureOutput, timeoutMs } = params;
  return await new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [appJsPath, ...appArgs], {
      stdio: captureOutput ? ["ignore", "pipe", "pipe"] : "inherit",
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    if (captureOutput) {
      child.stdout?.on("data", (chunk: Buffer) => outChunks.push(chunk));
      child.stderr?.on("data", (chunk: Buffer) => errChunks.push(chunk));
    }

    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timer = undefined;
        timedOut = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore if child already exited
        }
      }, timeoutMs);
    }

    const clearTimer = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    child.on("error", (e) => {
      clearTimer();
      rejectRun(e);
    });

    child.on("close", (code) => {
      clearTimer();
      const stdout = captureOutput ? Buffer.concat(outChunks).toString("utf8") : "";
      let stderr = captureOutput ? Buffer.concat(errChunks).toString("utf8") : "";
      if (timedOut && captureOutput && stderr.length === 0) {
        stderr = `run timed out after ${timeoutMs}ms\n`;
      }
      resolveRun({
        exitCode: timedOut ? 1 : (code ?? 1),
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}

export async function main(
  argv: string[],
  out: (s: string) => void,
  err: (s: string) => void,
): Promise<number> {
  const ddIdx = argv.indexOf("--");
  const preDashArgs = ddIdx >= 0 ? argv.slice(0, ddIdx) : argv;
  let jsonMode = preDashArgs.includes("--json");
  let appArgs: string[] = [];
  let parseTarget = argv;
  if (ddIdx >= 0) {
    try {
      const preParsed = parseArgs({
        args: preDashArgs,
        allowPositionals: true,
        options: CLI_PARSE_OPTIONS,
      });
      if (preParsed.positionals[0] === "run") {
        parseTarget = preDashArgs;
        appArgs = argv.slice(ddIdx + 1);
      }
    } catch {
      parseTarget = preDashArgs;
    }
  }
  let args;
  try {
    args = parseArgs({
      args: parseTarget,
      allowPositionals: true,
      options: CLI_PARSE_OPTIONS,
    });
  } catch (e) {
    err(
      jsonMode
        ? `${JSON.stringify({ kind: "error", code: "CLI_USAGE", message: (e as Error).message, usage: USAGE })}\n`
        : `${(e as Error).message}\n${USAGE}\n`,
    );
    return 2;
  }

  if (args.values.help) {
    out(`${USAGE}\n`);
    return 0;
  }

  const [cmd, ...targets] = args.positionals;
  const json = !!args.values.json;
  jsonMode = json;
  const fix = !!args.values.fix;
  const all = !!args.values.all;
  const filter = args.values.filter as string | undefined;
  const rawBackend = args.values.backend as string | undefined;
  const rawTarget = args.values.target as string | undefined;
  const rawMode = args.values.mode as string | undefined;
  const rawOut = args.values.out as string | undefined;
  const release = !!args.values.release;
  const strict = !!args.values.strict;
  const noCache = !!args.values["no-cache"];
  const failOnSurvived = !!args.values["fail-on-survived"];
  const rawTimeout = args.values.timeout as string | undefined;
  const line = (o: unknown): string => `${JSON.stringify(o)}\n`;
  const formatDiags = (ds: readonly Diagnostic[]): string =>
    ds
      .map((d) =>
        json
          ? line({ kind: "diagnostic", ...d })
          : `${d.file}:${d.range.start.line}:${d.range.start.col}: ${d.severity} ${d.code}: ${d.message}\n`,
      )
      .join("");

  const session = createTsSession();
  try {
    if (
      cmd !== "check" &&
      cmd !== "test" &&
      cmd !== "build" &&
      cmd !== "run" &&
      cmd !== "prove" &&
      cmd !== "mutate" &&
      cmd !== "query" &&
      cmd !== "explain" &&
      cmd !== "mcp"
    ) {
      throw new CliError(cmd ? `unknown command '${cmd}'\n${USAGE}` : USAGE);
    }
    if (cmd === "mcp") {
      if (targets.length > 0) {
        throw new CliError(`mcp: unexpected positional arguments (${targets.join(" ")})\n${USAGE}`);
      }
      for (const [k, v] of Object.entries(args.values)) {
        if (k !== "help" && v !== undefined && v !== false) {
          throw new CliError(`mcp: unexpected flag '--${k}'\n${USAGE}`);
        }
      }
      return await serveMcp({ session });
    }
    let timeoutMs: number | undefined;
    if (rawTimeout !== undefined) {
      if (!/^\d+$/.test(rawTimeout) || Number(rawTimeout) <= 0 || Number(rawTimeout) > 2_147_483_647) {
        throw new CliError(
          `--timeout must be a positive integer (ms, <= 2147483647), got '${rawTimeout}'\n${USAGE}`,
        );
      }
      timeoutMs = Number(rawTimeout);
    }
    if (fix && cmd !== "check") {
      throw new CliError(`${cmd}: --fix is only supported for check\n${USAGE}`);
    }
    if (all && cmd !== "test" && cmd !== "prove" && cmd !== "mutate") {
      throw new CliError(`${cmd}: --all is only supported for test, prove, and mutate\n${USAGE}`);
    }
    if (filter !== undefined && cmd !== "test") {
      throw new CliError(`${cmd}: --filter is only supported for test\n${USAGE}`);
    }
    if (filter === "") {
      throw new CliError(`test: --filter requires a non-empty pattern\n${USAGE}`);
    }
    if (rawTarget !== undefined && cmd !== "build") {
      throw new CliError(`${cmd}: --target is only supported for build\n${USAGE}`);
    }
    if (rawMode !== undefined && cmd !== "build") {
      throw new CliError(`${cmd}: --mode is only supported for build\n${USAGE}`);
    }
    if (rawOut !== undefined && cmd !== "build") {
      throw new CliError(`${cmd}: -o/--out is only supported for build\n${USAGE}`);
    }
    if (rawBackend !== undefined && cmd !== "test" && cmd !== "build" && cmd !== "run") {
      throw new CliError(`${cmd}: --backend is only supported for test, build, and run\n${USAGE}`);
    }
    if (release && cmd !== "build" && cmd !== "run") {
      throw new CliError(`${cmd}: --release is only supported for build and run\n${USAGE}`);
    }
    if (strict && cmd !== "prove" && !((cmd === "build" || cmd === "run") && release)) {
      throw new CliError(`${cmd}: --strict is only supported for prove, build --release, and run --release\n${USAGE}`);
    }
    if (noCache && cmd !== "prove" && cmd !== "mutate" && cmd !== "run" && !(cmd === "build" && release)) {
      throw new CliError(`${cmd}: --no-cache is only supported for prove, mutate, run, and build --release\n${USAGE}`);
    }
    if (failOnSurvived && cmd !== "mutate") {
      throw new CliError(`${cmd}: --fail-on-survived is only supported for mutate\n${USAGE}`);
    }
    if (rawTimeout !== undefined && cmd !== "prove" && cmd !== "mutate" && cmd !== "run" && !(cmd === "build" && release)) {
      throw new CliError(`${cmd}: --timeout is only supported for prove, mutate, run, and build --release\n${USAGE}`);
    }
    let backend: TestBackend = "c";
    if (cmd === "test" && rawBackend !== undefined) {
      if (rawBackend === "c" || rawBackend === "wasm" || rawBackend === "both") {
        backend = rawBackend;
      } else {
        throw new CliError(
          `test: invalid --backend '${rawBackend}' (expected 'c', 'wasm', or 'both')\n${USAGE}`,
        );
      }
    }
    let buildTarget: BuildTarget = "node";
    let buildBackend: BuildBackend | undefined;
    let buildMode: BuildMode = "lib";
    if (cmd === "build") {
      if (rawTarget === undefined) {
        throw new CliError(`build: --target=node|browser is required\n${USAGE}`);
      }
      if (rawTarget === "node" || rawTarget === "browser") {
        buildTarget = rawTarget;
      } else {
        throw new CliError(`build: invalid --target '${rawTarget}' (expected 'node' or 'browser')\n${USAGE}`);
      }
      if (rawBackend !== undefined) {
        if (rawBackend === "c" || rawBackend === "wasm") {
          buildBackend = rawBackend;
        } else {
          throw new CliError(`build: invalid --backend '${rawBackend}' (expected 'c' or 'wasm')\n${USAGE}`);
        }
      }
      if (rawMode !== undefined) {
        if (rawMode === "lib" || rawMode === "app") {
          buildMode = rawMode;
        } else {
          throw new CliError(`build: unsupported --mode '${rawMode}' (expected 'lib' or 'app')\n${USAGE}`);
        }
      }
      if (buildTarget === "browser" && buildMode === "app") {
        throw new CliError(`build: Browser '--mode=app' is planned for Stage 5B\n${USAGE}`);
      }
      if (targets.length !== 1) {
        throw new CliError(`build: expected exactly 1 entry '.ts' file\n${USAGE}`);
      }
    }
    let runBackend: BuildBackend = "c";
    if (cmd === "run") {
      if (rawBackend !== undefined) {
        if (rawBackend === "c" || rawBackend === "wasm") {
          runBackend = rawBackend;
        } else {
          throw new CliError(`run: invalid --backend '${rawBackend}' (expected 'c' or 'wasm')\n${USAGE}`);
        }
      }
      if (targets.length !== 1) {
        throw new CliError(`run: expected exactly 1 entry '.ts' file\n${USAGE}`);
      }
    }
    if (cmd === "explain") {
      if (!targets.length) throw new CliError(`explain: at least one code required\n${USAGE}`);
      const entries = targets.map((code) => {
        const entry = explainCode(code);
        if (!entry) throw new CliError(`unknown diagnostic or trap code '${code}'`);
        return entry;
      });
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        const kindsText = entry.kinds
          ? `kinds:\n${Object.entries(entry.kinds)
              .map(([k, v]) => `  ${k}: ${v}\n`)
              .join("")}`
          : "";
        out(
          json
            ? line({ kind: "explain", ...entry })
            : `${i > 0 ? "\n" : ""}${entry.code} [${entry.phase}]: ${entry.title}\n${entry.description}\nfix: ${entry.remediation}\n${kindsText}`,
        );
      }
      return 0;
    }

    if (!targets.length) throw new CliError(`${cmd}: at least one file required\n${USAGE}`);
    for (const f of targets) {
      if (!existsSync(f)) throw new CliError(`no such file: ${f}`);
      if (!statSync(f).isFile()) throw new CliError(`not a file: ${f}`);
      if (!isTriadTsFile(f)) {
        throw new CliError(`unsupported file '${f}': TriadScript only accepts '.ts' files`);
      }
    }

    const seenDiagKeys = new Set<string>();
    const emitNovelDiags = (ds: readonly Diagnostic[]): void => {
      if (ds.length === 0) return;
      const novel: Diagnostic[] = [];
      for (const d of ds) {
        const k = diagnosticKey(d);
        if (seenDiagKeys.has(k)) continue;
        seenDiagKeys.add(k);
        novel.push(d);
      }
      if (novel.length > 0) out(formatDiags(novel));
    };

    if (cmd === "build") {
      const entry = targets[0]!;
      const outDir = resolve(rawOut ?? "dist");
      const res = await buildProject({
        entryFile: entry,
        outDir,
        target: buildTarget,
        ...(buildBackend !== undefined ? { backend: buildBackend } : {}),
        mode: buildMode,
        ...(release ? { release: true } : {}),
        ...(strict ? { strict: true } : {}),
        ...(noCache ? { proveCache: false } : {}),
        ...(timeoutMs !== undefined ? { proveTimeoutMs: timeoutMs } : {}),
        session,
      });
      if (res.diagnostics.length > 0) {
        emitNovelDiags(res.diagnostics);
        if (res.diagnostics.some((d) => d.severity === "error")) {
          return 1;
        }
      }
      out(
        json
          ? line({
              kind: "build",
              target: res.target,
              backend: res.backend,
              ...(res.release ? { release: true, provedEliminated: res.provedEliminated ?? 0 } : {}),
              outDir: res.outDir,
              outputs: res.outputs,
            })
          : `built (${res.target}/${res.backend}${res.release ? `, release: ${res.provedEliminated ?? 0} checks eliminated` : ""}) -> ${res.outDir}\n${res.outputs.map((p) => `  ${p}\n`).join("")}`,
      );
      return 0;
    }

    if (cmd === "run") {
      const entry = targets[0]!;
      const absEntry = resolve(entry);
      const cacheKey = computeRunCacheKey({
        absEntry,
        backend: runBackend,
        release,
        strict,
        session,
      });
      const preferredCacheRoot = resolve(".triad-cache", "run");
      let runCacheRoot = preferredCacheRoot;
      let ephemeralRoot: string | undefined;
      try {
        mkdirSync(runCacheRoot, { recursive: true });
      } catch {
        ephemeralRoot = mkdtempSync(join(tmpdir(), "triad-run-cache-"));
        runCacheRoot = ephemeralRoot;
      }
      const cacheDir = join(runCacheRoot, cacheKey);
      let stageOutDir: string | undefined;
      try {
        const cacheHit = !noCache && !ephemeralRoot && isValidRunCacheDir(cacheDir, runBackend);
        if (!cacheHit) {
          const builtStageDir = join(runCacheRoot, `.tmp-${cacheKey}-${process.pid}-${++runTmpSeq}`);
          stageOutDir = builtStageDir;
          const built = await buildProject({
            entryFile: entry,
            outDir: builtStageDir,
            target: "node",
            backend: runBackend,
            mode: "app",
            ...(release ? { release: true } : {}),
            ...(strict ? { strict: true } : {}),
            ...(noCache ? { proveCache: false } : {}),
            ...(timeoutMs !== undefined && release ? { proveTimeoutMs: timeoutMs } : {}),
            session,
          });
          if (built.diagnostics.length > 0) {
            emitNovelDiags(built.diagnostics);
            if (built.diagnostics.some((d) => d.severity === "error")) {
              return 1;
            }
          }
          writeFileSync(
            join(builtStageDir, RUN_CACHE_MANIFEST),
            JSON.stringify({
              version: 1,
              backend: runBackend,
              outputs: built.outputs.map((p) => basename(p)),
            }),
            "utf8",
          );
          const staleDir =
            noCache && existsSync(cacheDir)
              ? join(runCacheRoot, `.stale-${cacheKey}-${process.pid}-${++runTmpSeq}`)
              : undefined;
          if (staleDir) {
            try {
              renameSync(cacheDir, staleDir);
            } catch {
              // ignore if concurrently moved/removed
            }
          }
          try {
            renameSync(builtStageDir, cacheDir);
            stageOutDir = undefined;
          } catch {
            if (!isValidRunCacheDir(cacheDir, runBackend)) {
              rmSync(cacheDir, { recursive: true, force: true });
              renameSync(builtStageDir, cacheDir);
              stageOutDir = undefined;
            }
          } finally {
            if (staleDir) {
              rmSync(staleDir, { recursive: true, force: true });
            }
          }
        }

        const runRes = await execNodeApp({
          appJsPath: join(cacheDir, "app.js"),
          appArgs,
          captureOutput: json,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        });
        if (json) {
          const trapCode =
            runRes.exitCode !== 0
              ? /(?:^|\n)(T0(?:0[1-9]|1[0-5])):\s/.exec(runRes.stderr)?.[1]
              : undefined;
          out(
            line({
              kind: "run",
              exitCode: runRes.exitCode,
              stdout: runRes.stdout,
              stderr: runRes.stderr,
              ...(trapCode ? { trap: trapCode } : {}),
            }),
          );
        } else if (runRes.timedOut) {
          err(`${CLI_NAME}: run timed out after ${timeoutMs}ms\n`);
        }
        return runRes.exitCode;
      } finally {
        if (stageOutDir) {
          rmSync(stageOutDir, { recursive: true, force: true });
        }
        if (ephemeralRoot) {
          rmSync(ephemeralRoot, { recursive: true, force: true });
        }
      }
    }

    if (cmd === "prove") {
      let solver = "";
      let fnCount = 0;
      let proved = 0;
      let failed = 0;
      let unknown = 0;
      let timeout = 0;
      let cached = 0;
      let bad = false;
      const skipped: ProveSkippedFn[] = [];
      const seenFiles = new Set<string>();

      for (const f of targets) {
        const res = await proveFile(f, {
          session,
          all,
          cache: !noCache,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(all ? { skipFiles: seenFiles } : {}),
        });
        if (res.diagnostics.length > 0) {
          emitNovelDiags(res.diagnostics);
          if (res.diagnostics.some((d) => d.severity === "error")) {
            bad = true;
            continue;
          }
        }
        if (all && res.files) {
          for (const pf of res.files) seenFiles.add(pf);
        }
        if (res.solver) solver = res.solver;
        fnCount += res.summary.functions;
        proved += res.summary.proved;
        failed += res.summary.failed;
        unknown += res.summary.unknown;
        timeout += res.summary.timeout;
        cached += res.summary.cached;
        skipped.push(...res.summary.skipped);

        for (const fn of res.functions) {
          if (json) {
            out(line({ kind: "prove-fn", ...fn }));
          } else {
            const s = fn.summary;
            out(
              `FN ${fn.file} ${fn.fn} [${fn.layer}] proved=${s.proved} failed=${s.failed} unknown=${s.unknown} timeout=${s.timeout}${fn.cached ? " cached" : ""}\n`,
            );
            for (const o of fn.obligations) {
              if (o.status !== "proved") {
                const cx = o.counterexample ? ` model=${JSON.stringify(o.counterexample)}` : "";
                out(
                  `  ${o.status.toUpperCase()} ${fn.file}:${o.range.start.line}:${o.range.start.col} ${o.kind} (${o.label})${cx}\n`,
                );
              }
            }
          }
        }
      }

      if (bad) return 1;
      out(
        json
          ? line({
              kind: "prove-summary",
              solver,
              functions: fnCount,
              proved,
              failed,
              unknown,
              timeout,
              cached,
              ...(skipped.length > 0 ? { skipped } : {}),
            })
          : `proved=${proved} failed=${failed} unknown=${unknown} timeout=${timeout} (${cached} cached; ${fnCount} functions${skipped.length > 0 ? `, ${skipped.length} skipped` : ""}, solver=${solver})\n`,
      );
      return failed > 0 || (strict && (unknown > 0 || timeout > 0)) ? 1 : 0;
    }

    if (cmd === "mutate") {
      let total = 0;
      let killed = 0;
      let survived = 0;
      let timeout = 0;
      let unreached = 0;
      let cached = 0;
      let bad = false;
      let baselineFailed = false;
      const skipped: MutateSkippedTarget[] = [];
      const skippedTests: string[] = [];
      const seenFiles = new Set<string>();

      for (const f of targets) {
        const res = await mutateFile(f, {
          session,
          all,
          cache: !noCache,
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(all ? { skipFiles: seenFiles } : {}),
        });
        if (res.diagnostics.length > 0) {
          emitNovelDiags(res.diagnostics);
          if (res.diagnostics.some((d) => d.severity === "error")) {
            bad = true;
            continue;
          }
        }
        if (all && res.files) {
          for (const pf of res.files) seenFiles.add(pf);
        }
        skipped.push(...res.summary.skipped);
        skippedTests.push(...res.summary.skippedTests);

        if (res.baselineFailure) {
          baselineFailed = true;
          const bf = res.baselineFailure;
          out(
            json
              ? line({ kind: "baseline-failure", ...bf })
              : `BASELINE FAIL ${bf.test}${bf.file ? ` (${bf.file})` : ""}: ${bf.message}${bf.trap ? ` [${bf.trap}]` : ""}\n`,
          );
          continue;
        }

        total += res.summary.total;
        killed += res.summary.killed;
        survived += res.summary.survived;
        timeout += res.summary.timeout;
        unreached += res.summary.unreached;
        cached += res.summary.cached;

        for (const m of res.mutants) {
          if (json) {
            out(line({ kind: "mutant", ...m }));
          } else if (m.status !== "killed") {
            const tags = [
              m.deadCode ? "dead-code" : "",
              m.cached ? "cached" : "",
              m.witness
                ? `witness=${JSON.stringify(m.witness.args)} base=${m.witness.base} mut=${m.witness.mutant}`
                : "",
            ]
              .filter(Boolean)
              .join(" ");
            out(
              `${m.status.toUpperCase()} ${m.file}:${m.range.start.line}:${m.range.start.col} ${m.fn} [${m.layer}] (${m.op})${tags ? ` ${tags}` : ""}\n`,
            );
          }
        }
      }

      if (bad || baselineFailed) return 1;
      const score = total === 0 ? 1 : (killed + timeout) / total;
      out(
        json
          ? line({
              kind: "mutate-summary",
              total,
              killed,
              survived,
              timeout,
              unreached,
              score,
              cached,
              ...(skipped.length > 0 ? { skipped } : {}),
              ...(skippedTests.length > 0 ? { skippedTests } : {}),
            })
          : `killed=${killed} survived=${survived} timeout=${timeout} total=${total} score=${Math.round(score * 100)}% (${cached} cached${unreached > 0 ? `, ${unreached} unreached` : ""}${skipped.length > 0 ? `, ${skipped.length} skipped` : ""}${skippedTests.length > 0 ? `, ${skippedTests.length} skipped tests` : ""})\n`,
      );
      return failOnSurvived && survived > 0 ? 1 : 0;
    }

    if (cmd === "query") {
      const { results } = queryFiles(targets, { session });
      let bad = false;
      for (let idx = 0; idx < results.length; idx++) {
        const r = results[idx]!;
        if (!json && results.length > 1) {
          out(`${idx > 0 ? "\n" : ""}== ${targets[idx]!} ==\n`);
        }
        if (r.diagnostics.length > 0) {
          emitNovelDiags(r.diagnostics);
          if (r.diagnostics.some((d) => d.severity === "error")) bad = true;
        }
        for (const sym of r.symbols) {
          if (json) {
            const { kind: symbolKind, ...rest } = sym;
            out(line({ kind: "symbol", file: r.file, symbolKind, ...rest }));
          } else {
            const tags = [
              sym.layer ?? "",
              sym.unsafe ? "unsafe" : "",
              sym.static ? "static" : "",
              sym.deterministic !== undefined ? `deterministic=${sym.deterministic}` : "",
              sym.capabilities.length > 0 ? `capabilities=${sym.capabilities.join(",")}` : "",
              sym.extends?.length ? `extends=${sym.extends.join(",")}` : "",
              sym.implements?.length ? `implements=${sym.implements.join(",")}` : "",
              sym.fields?.length ? `fields=${sym.fields.length}` : "",
              sym.methods?.length ? `methods=${sym.methods.length}` : "",
              sym.ctor ? `ctor=${sym.ctor}` : "",
            ]
              .filter(Boolean)
              .join(" ");
            out(
              `${sym.exported ? "export " : ""}${sym.kind} ${sym.name}: ${sym.type}${tags ? ` [${tags}]` : ""}\n`,
            );
          }
        }
      }
      return bad ? 1 : 0;
    }

    if (cmd === "test") {
      let passed = 0;
      let failed = 0;
      let skipped = 0;
      let bad = false;
      const seenTestFiles = new Set<string>();

      for (const f of targets) {
        const res = await runTestFile(f, {
          session,
          backend,
          ...(all ? { all: true, skipTestFiles: seenTestFiles } : {}),
          ...(filter !== undefined ? { filter } : {}),
        });
        if (res.diagnostics.length > 0) {
          emitNovelDiags(res.diagnostics);
          if (res.diagnostics.some((d) => d.severity === "error")) {
            bad = true;
            continue;
          }
        }
        if (all) {
          for (const pf of res.files) seenTestFiles.add(pf);
        }
        skipped += res.skipped;
        const entryReal = safeRealpath(f);
        const absF = resolve(f);
        for (const t of res.results) {
          const outFile = all ? (t.file !== undefined ? resolve(t.file) : absF) : f;
          if (t.ok) passed++;
          else failed++;
          const pos = t.pos ? { file: t.pos.file, line: t.pos.line, col: t.pos.col } : undefined;
          if (json) {
            out(
              line({
                kind: "test",
                file: outFile,
                name: t.name,
                ok: t.ok,
                ...(t.failure !== undefined ? { failure: t.failure } : {}),
                ...(t.trap !== undefined ? { trap: t.trap.code } : {}),
                ...(pos !== undefined ? { pos } : {}),
                ...(t.detail !== undefined ? { detail: t.detail } : {}),
              }),
            );
          } else {
            const prefix = all && safeRealpath(outFile) !== entryReal ? `${outFile} > ` : "";
            const detailSuffix = t.ok
              ? ""
              : `: ${t.failure ?? ""}${pos ? ` (${pos.file}:${pos.line}:${pos.col})` : ""}`;
            out(`${t.ok ? "ok" : "FAIL"} ${prefix}${t.name}${detailSuffix}\n`);
          }
        }
      }
      out(
        json
          ? line({ kind: "summary", passed, failed, ...(skipped > 0 ? { skipped } : {}) })
          : `${passed} passed, ${failed} failed${skipped > 0 ? `, ${skipped} skipped` : ""}\n`,
      );
      return bad || failed > 0 ? 1 : 0;
    }

    let ds = dedupeDiagnostics(checkFiles(targets, { session }).diagnostics);
    if (fix) {
      const applied = applyDiagnosticFixes(ds);
      if (applied.length) {
        session.invalidateFiles(applied.map((item) => resolve(item.file)));
        ds = dedupeDiagnostics(checkFiles(targets, { session }).diagnostics);
        for (const item of applied) {
          out(
            json
              ? line({ kind: "fixed", file: item.file, applied: item.applied })
              : `fixed ${item.file} (${item.applied} edit(s))\n`,
          );
        }
      }
    }
    out(formatDiags(ds));
    return ds.some((d) => d.severity === "error") ? 1 : 0;
  } catch (e) {
    if (e instanceof CliError) {
      err(
        jsonMode
          ? line({ kind: "error", code: "CLI_ERROR", message: e.message })
          : `${CLI_NAME}: ${e.message}\n`,
      );
      return 2;
    }
    if (e instanceof NativeBuildError) {
      const code =
        e.kind === "toolchain"
          ? "TOOLCHAIN_ERROR"
          : e instanceof WasmBuildError
            ? "WASM_COMPILE_ERROR"
            : "NATIVE_COMPILE_ERROR";
      err(
        jsonMode
          ? line({ kind: "error", code, message: e.message })
          : `${CLI_NAME}: ${e.message}\n`,
      );
      return e.exitCode;
    }
    const errObj = e as Error;
    err(
      jsonMode
        ? line({
            kind: "error",
            code: "INTERNAL",
            message: errObj.message ?? String(e),
            ...(errObj.stack ? { stack: errObj.stack } : {}),
          })
        : `${errObj.stack ?? e}\n`,
    );
    return 70;
  } finally {
    await shutdownSmt();
    session.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(safeRealpath(process.argv[1])).href) {
  process.exitCode = await main(
    process.argv.slice(2),
    (s) => process.stdout.write(s),
    (s) => process.stderr.write(s),
  );
}
