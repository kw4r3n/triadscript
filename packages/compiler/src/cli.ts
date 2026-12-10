#!/usr/bin/env node
// TriadScript CLI (check, test, build, run, prove, mutate, query, explain, mcp). Exit codes: 0 ok, 1 compile/test/prove/mutate errors, 2 usage / CLI error, 70 internal error.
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
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  NativeBuildError,
  pruneCacheDir,
  safeRealpath,
  touchCacheEntry,
} from "./build-cache.ts";
import type { BuildBackend, BuildMode, BuildTarget } from "./build-node.ts";
import {
  CLI_NAME,
  CliError,
  USAGE,
  detectPackageManager,
  readCompilerVersion,
  runInitCommand,
  startPreviewServer,
} from "./cli-init-preview.ts";
import {
  NATIVE_APP_BIN_NAME,
  RUN_CACHE_MANIFEST,
  computeRunCacheKey,
  execProcessApp,
  isTriadTsFile,
  isValidRunCacheDir,
} from "./cli-run.ts";
import { dedupeDiagnostics, diagnosticKey, type Diagnostic } from "./diagnostics.ts";
import type { MutateSkippedTarget } from "./mutate.ts";
import type { TestBackend } from "./test-runner.ts";
import type { TsHostSession } from "./ts-host.ts";

export { computeRunCacheKey, detectPackageManager, startPreviewServer };
export type { PackageManager, PreviewServerHandle } from "./cli-init-preview.ts";

const RUN_CACHE_MAX_ENTRIES = 64;
let runTmpSeq = 0;

const CLI_PARSE_OPTIONS = {
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "V" },
  json: { type: "boolean" },
  fix: { type: "boolean" },
  all: { type: "boolean" },
  filter: { type: "string" },
  exclude: { type: "string", multiple: true },
  backend: { type: "string" },
  target: { type: "string" },
  mode: { type: "string" },
  out: { type: "string", short: "o" },
  release: { type: "boolean" },
  strict: { type: "boolean" },
  "no-cache": { type: "boolean" },
  "fail-on-survived": { type: "boolean" },
  timeout: { type: "string" },
  mcp: { type: "boolean" },
  force: { type: "boolean" },
  port: { type: "string", short: "p" },
  host: { type: "string" },
} as const;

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

const IGNORED_DIR_NAMES = new Set(["node_modules", ".git", ".triad-cache", "dist"]);

function collectDirTsFiles(dirPath: string, out: string[]): void {
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const ent of entries) {
    const full = join(dirPath, ent.name);
    if (ent.isDirectory()) {
      if (!IGNORED_DIR_NAMES.has(ent.name)) {
        collectDirTsFiles(full, out);
      }
      continue;
    }
    if (ent.isFile() && isTriadTsFile(full)) {
      out.push(full);
    }
  }
}

export function expandTargetFiles(rawTargets: readonly string[], allowDirs: boolean): string[] {
  const expanded: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (filePath: string): void => {
    const key = safeRealpath(filePath);
    if (seen.has(key)) return;
    seen.add(key);
    expanded.push(filePath);
  };

  for (const f of rawTargets) {
    if (!existsSync(f)) throw new CliError(`no such file: ${f}`);
    const st = statSync(f);
    if (st.isDirectory()) {
      if (!allowDirs) throw new CliError(`not a file: ${f}`);
      const dirFiles: string[] = [];
      collectDirTsFiles(f, dirFiles);
      if (dirFiles.length === 0) {
        throw new CliError(`no '.ts' files found in directory: ${f}`);
      }
      for (const df of dirFiles) pushUnique(df);
      continue;
    }
    if (!st.isFile()) throw new CliError(`not a file: ${f}`);
    if (!isTriadTsFile(f)) {
      throw new CliError(`unsupported file '${f}': TriadScript only accepts '.ts' files`);
    }
    pushUnique(f);
  }
  return expanded;
}

export function formatHumanDiagnostics(
  ds: readonly Diagnostic[],
  cwd: string = process.cwd(),
  hasExplain?: (code: string) => boolean,
  seenHintCodes?: Set<string>,
): string {
  if (ds.length === 0) return "";
  const fileLines = new Map<string, readonly string[] | null>();
  const getLines = (file: string): readonly string[] | null => {
    if (fileLines.has(file)) return fileLines.get(file)!;
    let lines: readonly string[] | null = null;
    try {
      if (existsSync(file) && statSync(file).isFile()) {
        lines = readFileSync(file, "utf8").split(/\r?\n/);
      }
    } catch {
      lines = null;
    }
    fileLines.set(file, lines);
    return lines;
  };

  const parts: string[] = [];
  const hintCodes: string[] = [];
  const batchSeenHints = new Set<string>();
  for (const d of ds) {
    const rel = relative(cwd, d.file);
    const displayPath =
      rel && rel !== "." && !rel.startsWith("..") && !isAbsolute(rel) ? rel : d.file;
    const lineNum = d.range.start.line;
    const colNum = d.range.start.col;
    parts.push(`${displayPath}:${lineNum}:${colNum}: ${d.severity} ${d.code}: ${d.message}\n`);

    const lines = lineNum >= 1 ? getLines(d.file) : null;
    const srcLine = lines && lineNum <= lines.length ? lines[lineNum - 1] : undefined;
    if (srcLine !== undefined) {
      const lineStr = String(lineNum);
      const colIdx = Math.max(0, Math.min(colNum - 1, srcLine.length));
      const sameLineEnd =
        d.range.end.line === lineNum && d.range.end.col > colNum ? d.range.end.col - colNum : 1;
      const maxSpan = Math.max(1, srcLine.length - colIdx);
      const caretLen = Math.max(1, Math.min(sameLineEnd, maxSpan));
      const indentPrefix = srcLine.slice(0, colIdx).replace(/[^\t]/g, " ");
      parts.push(`  ${lineStr} | ${srcLine}\n`);
      parts.push(`  ${" ".repeat(lineStr.length)} | ${indentPrefix}${"^".repeat(caretLen)}\n`);
    }

    if (
      hasExplain &&
      hintCodes.length < 3 &&
      !batchSeenHints.has(d.code) &&
      !seenHintCodes?.has(d.code) &&
      hasExplain(d.code)
    ) {
      batchSeenHints.add(d.code);
      seenHintCodes?.add(d.code);
      hintCodes.push(d.code);
    }
  }
  for (const code of hintCodes) {
    parts.push(`hint: run 'triad explain ${code}' for details\n`);
  }
  return parts.join("");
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

  if (args.values.version) {
    const version = readCompilerVersion();
    out(args.values.json ? `${JSON.stringify({ kind: "version", version })}\n` : `${version}\n`);
    return 0;
  }

  const cmd = args.positionals[0];
  let targets = args.positionals.slice(1);
  const json = !!args.values.json;
  jsonMode = json;
  const fix = !!args.values.fix;
  const all = !!args.values.all;
  const filter = args.values.filter as string | undefined;
  const rawExclude = args.values.exclude as readonly string[] | undefined;
  const rawBackend = args.values.backend as string | undefined;
  const rawTarget = args.values.target as string | undefined;
  const rawMode = args.values.mode as string | undefined;
  const rawOut = args.values.out as string | undefined;
  const release = !!args.values.release;
  const strict = !!args.values.strict;
  const noCache = !!args.values["no-cache"];
  const failOnSurvived = !!args.values["fail-on-survived"];
  const rawTimeout = args.values.timeout as string | undefined;
  const initMcp = !!args.values.mcp;
  const initForce = !!args.values.force;
  const rawPort = args.values.port as string | undefined;
  const rawHost = args.values.host as string | undefined;
  const line = (o: unknown): string => `${JSON.stringify(o)}\n`;
  const seenHintCodes = new Set<string>();
  const formatDiags = async (ds: readonly Diagnostic[]): Promise<string> => {
    if (ds.length === 0) return "";
    if (json) return ds.map((d) => line({ kind: "diagnostic", ...d })).join("");
    const { explainCode } = await import("./explain.ts");
    return formatHumanDiagnostics(ds, process.cwd(), (code) => explainCode(code) !== undefined, seenHintCodes);
  };

  let session: TsHostSession | undefined;
  let mayUseSmt = false;
  const getSession = async (): Promise<TsHostSession> => {
    if (!session) {
      const { createTsSession } = await import("./ts-host.ts");
      session = createTsSession();
    }
    return session;
  };
  try {
    if (
      cmd !== "init" &&
      cmd !== "check" &&
      cmd !== "test" &&
      cmd !== "build" &&
      cmd !== "run" &&
      cmd !== "preview" &&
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
      mayUseSmt = true;
      const [{ serveMcp }, tsSession] = await Promise.all([import("./mcp.ts"), getSession()]);
      return await serveMcp({ session: tsSession });
    }
    if (cmd === "preview") {
      if (targets.length > 1) {
        throw new CliError(`preview: expected at most 1 directory argument\n${USAGE}`);
      }
      for (const [k, v] of Object.entries(args.values)) {
        if (
          k !== "help" &&
          k !== "json" &&
          k !== "port" &&
          k !== "host" &&
          v !== undefined &&
          v !== false
        ) {
          throw new CliError(`preview: unexpected flag '--${k}'\n${USAGE}`);
        }
      }
      let previewPort: number | undefined;
      if (rawPort !== undefined) {
        if (!/^\d+$/.test(rawPort) || Number(rawPort) > 65535) {
          throw new CliError(
            `preview: --port must be an integer in 0..65535, got '${rawPort}'\n${USAGE}`,
          );
        }
        previewPort = Number(rawPort);
      }
      let previewHost: string | undefined;
      if (rawHost !== undefined) {
        previewHost = rawHost.trim();
        if (!previewHost) {
          throw new CliError(`preview: --host requires a non-empty address\n${USAGE}`);
        }
      }
      const srv = await startPreviewServer({
        dir: resolve(targets[0] ?? "."),
        ...(previewHost !== undefined ? { host: previewHost } : {}),
        ...(previewPort !== undefined ? { port: previewPort } : {}),
      });
      if (json) {
        out(line({ kind: "preview", url: srv.url, host: srv.host, port: srv.port, dir: srv.dir }));
      } else {
        out(`previewing ${srv.dir} at ${srv.url} (COOP/COEP enabled; Ctrl+C to stop)\n`);
      }
      await new Promise<void>((resolveWait) => {
        const onSignal = (): void => {
          process.off("SIGINT", onSignal);
          process.off("SIGTERM", onSignal);
          resolveWait();
        };
        process.on("SIGINT", onSignal);
        process.on("SIGTERM", onSignal);
      });
      await srv.close();
      return 0;
    }
    if (cmd === "init") {
      if (targets.length > 1) {
        throw new CliError(`init: expected at most 1 directory argument\n${USAGE}`);
      }
      for (const [k, v] of Object.entries(args.values)) {
        if (k !== "help" && k !== "json" && k !== "mcp" && k !== "force" && v !== undefined && v !== false) {
          throw new CliError(`init: unexpected flag '--${k}'\n${USAGE}`);
        }
      }
      const targetDir = resolve(targets[0] ?? ".");
      const res = runInitCommand({ targetDir, mcp: initMcp, force: initForce });
      if (json) {
        out(line({ kind: "init", dir: targetDir, created: res.created, skipped: res.skipped }));
      } else {
        out(`initialized TriadScript project in ${targetDir}\n`);
        for (const f of res.created) out(`  create ${f}\n`);
        for (const f of res.skipped) out(`  skip   ${f} (exists)\n`);
        if (res.skipped.includes("package.json")) {
          out(
            'note: existing package.json preserved; add scripts ("check", "test", "run", "build", "typecheck") or re-run with --force to scaffold them\n',
          );
        }
        out(`next: ${res.pm} install && ${res.pm} run check && ${res.pm} run test\n`);
      }
      return 0;
    }
    if (initMcp) {
      throw new CliError(`${cmd}: --mcp is only supported for init\n${USAGE}`);
    }
    if (initForce) {
      throw new CliError(`${cmd}: --force is only supported for init\n${USAGE}`);
    }
    if (rawPort !== undefined) {
      throw new CliError(`${cmd}: --port is only supported for preview\n${USAGE}`);
    }
    if (rawHost !== undefined) {
      throw new CliError(`${cmd}: --host is only supported for preview\n${USAGE}`);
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
    if (rawExclude !== undefined && cmd !== "mutate") {
      throw new CliError(`${cmd}: --exclude is only supported for mutate\n${USAGE}`);
    }
    const excludes = rawExclude ?? [];
    if (excludes.some((p) => p.trim() === "")) {
      throw new CliError(`mutate: --exclude requires a non-empty path\n${USAGE}`);
    }
    if (rawTarget !== undefined && cmd !== "build" && cmd !== "run") {
      throw new CliError(`${cmd}: --target is only supported for build and run\n${USAGE}`);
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
        throw new CliError(`build: --target=node|browser|native is required\n${USAGE}`);
      }
      if (rawTarget === "node" || rawTarget === "browser" || rawTarget === "native") {
        buildTarget = rawTarget;
      } else {
        throw new CliError(
          `build: invalid --target '${rawTarget}' (expected 'node', 'browser', or 'native')\n${USAGE}`,
        );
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
      } else if (buildTarget === "native") {
        buildMode = "app";
      }
      if (buildTarget === "native" && buildBackend === "wasm") {
        throw new CliError(`build: --target=native only supports --backend=c\n${USAGE}`);
      }
      if (buildTarget === "native" && buildMode !== "app") {
        throw new CliError(`build: --target=native only supports --mode=app\n${USAGE}`);
      }
      if (targets.length !== 1) {
        throw new CliError(`build: expected exactly 1 entry '.ts' file\n${USAGE}`);
      }
    }
    let runTarget: "node" | "native" = "node";
    let runBackend: BuildBackend = "c";
    if (cmd === "run") {
      if (rawTarget !== undefined) {
        if (rawTarget === "node" || rawTarget === "native") {
          runTarget = rawTarget;
        } else {
          throw new CliError(`run: invalid --target '${rawTarget}' (expected 'node' or 'native')\n${USAGE}`);
        }
      }
      if (rawBackend !== undefined) {
        if (rawBackend === "c" || rawBackend === "wasm") {
          runBackend = rawBackend;
        } else {
          throw new CliError(`run: invalid --backend '${rawBackend}' (expected 'c' or 'wasm')\n${USAGE}`);
        }
      }
      if (runTarget === "native" && runBackend === "wasm") {
        throw new CliError(`run: --target=native only supports --backend=c\n${USAGE}`);
      }
      if (targets.length !== 1) {
        throw new CliError(`run: expected exactly 1 entry '.ts' file\n${USAGE}`);
      }
    }
    if (cmd === "explain") {
      if (!targets.length) throw new CliError(`explain: at least one code required\n${USAGE}`);
      const { explainCode } = await import("./explain.ts");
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
        const indent = (t: string): string => t.split("\n").join("\n      ");
        const examplesText = entry.examples?.length
          ? `examples:\n${entry.examples
              .map((ex) => `  bad:  ${indent(ex.bad)}\n  good: ${indent(ex.good)}\n`)
              .join("")}`
          : "";
        out(
          json
            ? line({ kind: "explain", ...entry })
            : `${i > 0 ? "\n" : ""}${entry.code} [${entry.phase}]: ${entry.title}\n${entry.description}\nfix: ${entry.remediation}\n${kindsText}${examplesText}`,
        );
      }
      return 0;
    }

    if (!targets.length) throw new CliError(`${cmd}: at least one file required\n${USAGE}`);
    const allowDirs = cmd !== "build" && cmd !== "run";
    targets = expandTargetFiles(targets, allowDirs);

    const seenDiagKeys = new Set<string>();
    const emitNovelDiags = async (ds: readonly Diagnostic[]): Promise<void> => {
      if (ds.length === 0) return;
      const novel: Diagnostic[] = [];
      for (const d of ds) {
        const k = diagnosticKey(d);
        if (seenDiagKeys.has(k)) continue;
        seenDiagKeys.add(k);
        novel.push(d);
      }
      if (novel.length > 0) out(await formatDiags(novel));
    };

    if (cmd === "build") {
      const entry = targets[0]!;
      const outDir = resolve(rawOut ?? "dist");
      if (release) mayUseSmt = true;
      const [{ buildProject }, tsSession] = await Promise.all([
        import("./build-browser.ts"),
        getSession(),
      ]);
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
        session: tsSession,
      });
      if (res.diagnostics.length > 0) {
        await emitNovelDiags(res.diagnostics);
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
      const cacheKey = await computeRunCacheKey({
        absEntry,
        target: runTarget,
        backend: runBackend,
        release,
        strict,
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
        const cacheHit = !noCache && !ephemeralRoot && isValidRunCacheDir(cacheDir, runTarget, runBackend);
        if (cacheHit) {
          touchCacheEntry(cacheDir);
        } else {
          const builtStageDir = join(runCacheRoot, `.tmp-${cacheKey}-${process.pid}-${++runTmpSeq}`);
          stageOutDir = builtStageDir;
          if (release) mayUseSmt = true;
          const [{ buildProject }, tsSession] = await Promise.all([
            import("./build-browser.ts"),
            getSession(),
          ]);
          const built = await buildProject({
            entryFile: entry,
            outDir: builtStageDir,
            target: runTarget,
            backend: runBackend,
            mode: "app",
            ...(release ? { release: true } : {}),
            ...(strict ? { strict: true } : {}),
            ...(noCache ? { proveCache: false } : {}),
            ...(timeoutMs !== undefined && release ? { proveTimeoutMs: timeoutMs } : {}),
            session: tsSession,
          });
          if (built.diagnostics.length > 0) {
            await emitNovelDiags(built.diagnostics);
            if (built.diagnostics.some((d) => d.severity === "error")) {
              return 1;
            }
          }
          writeFileSync(
            join(builtStageDir, RUN_CACHE_MANIFEST),
            JSON.stringify({
              version: 1,
              target: runTarget,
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
            if (!isValidRunCacheDir(cacheDir, runTarget, runBackend)) {
              rmSync(cacheDir, { recursive: true, force: true });
              renameSync(builtStageDir, cacheDir);
              stageOutDir = undefined;
            }
          } finally {
            if (staleDir) {
              rmSync(staleDir, { recursive: true, force: true });
            }
          }
          if (!ephemeralRoot) {
            pruneCacheDir(runCacheRoot, cacheKey, {
              maxEntries: RUN_CACHE_MAX_ENTRIES,
              includeDirs: true,
            });
          }
        }

        const runRes = await execProcessApp({
          command: runTarget === "native" ? join(cacheDir, NATIVE_APP_BIN_NAME) : process.execPath,
          args: runTarget === "native" ? appArgs : [join(cacheDir, "app.js"), ...appArgs],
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
      mayUseSmt = true;
      const [{ proveFile, proveFiles }, tsSession] = await Promise.all([
        import("./prove.ts"),
        getSession(),
      ]);
      const proveOpts = {
        session: tsSession,
        all,
        cache: !noCache,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      };
      const res =
        targets.length > 1
          ? await proveFiles(targets, proveOpts)
          : await proveFile(targets[0]!, proveOpts);

      if (res.diagnostics.length > 0) {
        await emitNovelDiags(res.diagnostics);
        if (res.diagnostics.some((d) => d.severity === "error")) {
          return 1;
        }
      }

      const solver = res.solver;
      const { functions: fnCount, proved, failed, unknown, timeout, cached, skipped } = res.summary;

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
      const [{ mutateFile, mutateFiles }, tsSession] = await Promise.all([
        import("./mutate.ts"),
        getSession(),
      ]);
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

      const mutateOpts = {
        session: tsSession,
        all,
        cache: !noCache,
        ...(excludes.length > 0 ? { skipFiles: new Set(excludes.map((p) => resolve(p))) } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      };
      const mutateResults =
        targets.length > 1
          ? await mutateFiles(targets, mutateOpts)
          : [await mutateFile(targets[0]!, mutateOpts)];

      for (const res of mutateResults) {
        if (res.diagnostics.length > 0) {
          await emitNovelDiags(res.diagnostics);
          if (res.diagnostics.some((d) => d.severity === "error")) {
            bad = true;
            continue;
          }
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
      const [{ queryFiles }, tsSession] = await Promise.all([import("./query.ts"), getSession()]);
      const { results } = queryFiles(targets, { session: tsSession });
      let bad = false;
      for (let idx = 0; idx < results.length; idx++) {
        const r = results[idx]!;
        if (!json && results.length > 1) {
          out(`${idx > 0 ? "\n" : ""}== ${targets[idx]!} ==\n`);
        }
        if (r.diagnostics.length > 0) {
          await emitNovelDiags(r.diagnostics);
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
      const [{ runTestFile, runTestFiles }, tsSession] = await Promise.all([
        import("./test-runner.ts"),
        getSession(),
      ]);
      let passed = 0;
      let failed = 0;
      let skipped = 0;
      let bad = false;

      const testOpts = {
        session: tsSession,
        backend,
        ...(all ? { all: true } : {}),
        ...(filter !== undefined ? { filter } : {}),
      };
      const testResults =
        targets.length > 1
          ? await runTestFiles(targets, testOpts)
          : [await runTestFile(targets[0]!, testOpts)];

      for (let idx = 0; idx < targets.length; idx++) {
        const f = targets[idx]!;
        const res = testResults[idx]!;
        if (res.diagnostics.length > 0) {
          await emitNovelDiags(res.diagnostics);
          if (res.diagnostics.some((d) => d.severity === "error")) {
            bad = true;
            continue;
          }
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

    const [{ checkFiles }, tsSession] = await Promise.all([import("./overlay.ts"), getSession()]);
    let ds = dedupeDiagnostics(checkFiles(targets, { session: tsSession }).diagnostics);
    if (fix) {
      const applied = applyDiagnosticFixes(ds);
      if (applied.length) {
        tsSession.invalidateFiles(applied.map((item) => resolve(item.file)));
        ds = dedupeDiagnostics(checkFiles(targets, { session: tsSession }).diagnostics);
        for (const item of applied) {
          out(
            json
              ? line({ kind: "fixed", file: item.file, applied: item.applied })
              : `fixed ${item.file} (${item.applied} edit(s))\n`,
          );
        }
      }
    }
    out(await formatDiags(ds));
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
          : e.name === "WasmBuildError"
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
    if (mayUseSmt) {
      const { shutdownSmt } = await import("./smt.ts");
      await shutdownSmt();
    }
    session?.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(safeRealpath(process.argv[1])).href) {
  process.exitCode = await main(
    process.argv.slice(2),
    (s) => process.stdout.write(s),
    (s) => process.stderr.write(s),
  );
}
