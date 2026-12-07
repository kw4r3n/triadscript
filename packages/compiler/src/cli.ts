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
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  NativeBuildError,
  fingerprintCFfiSpecs,
  pruneCacheDir,
  safeRealpath,
  touchCacheEntry,
  type CFfiSpecFingerprintInput,
} from "./build-cache.ts";
import type { BuildBackend, BuildMode, BuildTarget } from "./build-node.ts";
import { dedupeDiagnostics, diagnosticKey, type Diagnostic } from "./diagnostics.ts";
import type { MutateSkippedTarget } from "./mutate.ts";
import type { TestBackend } from "./test-runner.ts";
import type { TsHostSession } from "./ts-host.ts";

const CLI_NAME = "triad";
const USAGE = `usage: ${CLI_NAME} <init|check|test|build|run|preview|prove|mutate|query|explain|mcp> [--version|-V] [--json] [--fix] [--all] [--filter=<pat>] [--backend=c|wasm|both] [--target=node|browser|native] [--mode=lib|app] [--release] [--strict] [--no-cache] [--fail-on-survived] [--timeout=<ms>] [--mcp] [--force] [--port=<n>] [--host=<addr>] [-o <dir>] <file...|code...|dir> [-- app-args...]`;
const RUN_CACHE_VERSION = "triad-run-v4";
const RUN_CACHE_MAX_ENTRIES = 64;
let runTmpSeq = 0;

const CLI_PARSE_OPTIONS = {
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "V" },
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
  mcp: { type: "boolean" },
  force: { type: "boolean" },
  port: { type: "string", short: "p" },
  host: { type: "string" },
} as const;

function readCompilerVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: unknown;
    };
    if (typeof pkg.version === "string" && pkg.version.length > 0) return pkg.version;
  } catch {
    // ignore missing package.json
  }
  return "0.20261204.1";
}

function sanitizePackageName(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[._-]+|-+$/g, "");
  return cleaned || "triad-app";
}

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

const SUPPORTED_PACKAGE_MANAGERS = new Set<string>(["npm", "pnpm", "yarn", "bun"]);

/** Detects the project's package manager from `packageManager`, local lockfiles, or `npm_config_user_agent`. */
export function detectPackageManager(
  targetDir: string,
  env: NodeJS.ProcessEnv = process.env,
): PackageManager {
  const pkgJsonPath = join(targetDir, "package.json");
  if (existsSync(pkgJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as { packageManager?: unknown };
      if (typeof parsed.packageManager === "string") {
        const name = parsed.packageManager.trim().split("@")[0]?.toLowerCase() ?? "";
        if (SUPPORTED_PACKAGE_MANAGERS.has(name)) {
          return name as PackageManager;
        }
      }
    } catch {
      // ignore malformed package.json
    }
  }

  if (existsSync(join(targetDir, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(targetDir, "yarn.lock"))) return "yarn";
  if (existsSync(join(targetDir, "bun.lock")) || existsSync(join(targetDir, "bun.lockb"))) return "bun";
  if (existsSync(join(targetDir, "package-lock.json")) || existsSync(join(targetDir, "npm-shrinkwrap.json"))) {
    return "npm";
  }

  const ua = env.npm_config_user_agent?.trim().toLowerCase() ?? "";
  if (ua.startsWith("pnpm/")) return "pnpm";
  if (ua.startsWith("yarn/")) return "yarn";
  if (ua.startsWith("bun/")) return "bun";
  if (ua.startsWith("npm/")) return "npm";

  return "npm";
}

function getMcpServerCommand(pm: PackageManager): { readonly command: string; readonly args: readonly string[] } {
  if (pm === "pnpm") return { command: "pnpm", args: ["exec", "triad", "mcp"] };
  if (pm === "bun") return { command: "bun", args: ["x", "triad", "mcp"] };
  // `npx --no --` avoids Yarn v1's stdout banner (which corrupts stdio JSON-RPC) and works on npm & Yarn node-modules.
  return { command: "npx", args: ["--no", "--", "triad", "mcp"] };
}

function runInitCommand(opts: {
  readonly targetDir: string;
  readonly mcp: boolean;
  readonly force: boolean;
}): { readonly created: readonly string[]; readonly skipped: readonly string[]; readonly pm: PackageManager } {
  const { targetDir, mcp, force } = opts;
  const pm = detectPackageManager(targetDir);
  mkdirSync(targetDir, { recursive: true });
  const version = readCompilerVersion();
  const pkgName = sanitizePackageName(basename(targetDir));
  const files: ReadonlyArray<readonly [string, string]> = [
    [
      "tsconfig.json",
      `${JSON.stringify(
        {
          extends: "@kw4r3n/triad-core/tsconfig.json",
          include: ["./**/*.ts", "./**/*.c.d.ts"],
          exclude: ["node_modules", "dist", "dist-*", ".triad-cache"],
        },
        null,
        2,
      )}\n`,
    ],
    [
      "main.ts",
      `import {
  f32,
  invariant,
  requires,
  test,
  usize,
  Vec,
  type Alloc,
  type HostCaps,
  type Ref,
  type Slice,
  type Test,
} from "@kw4r3n/triad-core";
import { createNodeStd } from "@kw4r3n/triad-std/node";

function sumSlice(xs: Ref<Slice<f32>>): f32 {
  "use rt";
  let acc: f32 = 0;
  for (let i: usize = 0; i < xs.length; i += 1) {
    invariant(i <= xs.length);
    acc = acc + xs.get(i);
  }
  return acc;
}

function computeTotal(alloc: Alloc, n: usize): f32 {
  "use owned";
  requires(n <= usize(10000));
  const buf = Vec.create<f32>(alloc, n);
  for (let i: usize = 0; i < n; i += 1) {
    invariant(i <= n);
    buf.push(f32(i + 1));
  }
  return sumSlice(buf);
}

export function main(host: HostCaps): number {
  const std = createNodeStd(host);
  const total = computeTotal(host.alloc, usize(10));
  std.log.info(\`total=\${total}\`);
  return 0;
}

test("computeTotal sums 1..10", (t: Test) => {
  t.eq(computeTotal(t.alloc(), usize(10)), 55);
});
`,
    ],
    [
      "package.json",
      `${JSON.stringify(
        {
          name: pkgName,
          private: true,
          type: "module",
          scripts: {
            check: "triad check main.ts",
            test: "triad test --backend=both main.ts",
            run: "triad run main.ts",
            build: "triad build --target=node --mode=app --release --strict -o dist main.ts",
            typecheck: "tsc --noEmit",
          },
          dependencies: {
            "@kw4r3n/triad-core": `^${version}`,
            "@kw4r3n/triad-std": `^${version}`,
          },
          devDependencies: {
            "@kw4r3n/triad-compiler": `^${version}`,
            typescript: "7.0.2",
          },
        },
        null,
        2,
      )}\n`,
    ],
    [".npmrc", "@kw4r3n:registry=https://npm.pkg.github.com\n"],
    ...(mcp
      ? [
          [
            ".mcp.json",
            `${JSON.stringify(
              {
                mcpServers: {
                  triad: getMcpServerCommand(pm),
                },
              },
              null,
              2,
            )}\n`,
          ] as const,
        ]
      : []),
  ];

  const created: string[] = [];
  const skipped: string[] = [];
  for (const [name, content] of files) {
    const dest = join(targetDir, name);
    if (!force && existsSync(dest)) {
      skipped.push(name);
      continue;
    }
    writeFileSync(dest, content, "utf8");
    created.push(name);
  }
  return { created, skipped, pm };
}

class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliError";
  }
}

const PREVIEW_MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

export interface PreviewServerHandle {
  readonly url: string;
  readonly host: string;
  readonly port: number;
  readonly dir: string;
  readonly close: () => Promise<void>;
}

/**
 * Starts a local HTTP static file server with COOP/COEP headers (`Cross-Origin-Opener-Policy: same-origin`
 * and `Cross-Origin-Embedder-Policy: require-corp`) required by `SharedArrayBuffer` / `AudioWorklet` browser builds.
 */
export async function startPreviewServer(opts: {
  readonly dir: string;
  readonly host?: string;
  readonly port?: number;
}): Promise<PreviewServerHandle> {
  const host = (opts.host ?? "127.0.0.1").trim();
  if (!host) {
    throw new CliError(`preview: --host requires a non-empty address\n${USAGE}`);
  }
  const port = opts.port ?? 4173;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new CliError(`preview: --port must be an integer in 0..65535, got '${opts.port}'\n${USAGE}`);
  }
  let dirSt;
  try {
    dirSt = statSync(opts.dir);
  } catch {
    throw new CliError(`preview: directory not found '${opts.dir}'\n${USAGE}`);
  }
  if (!dirSt.isDirectory()) {
    throw new CliError(`preview: path is not a directory '${opts.dir}'\n${USAGE}`);
  }
  const rootReal = safeRealpath(opts.dir);
  const rootPrefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep;
  const isInsideRoot = (p: string): boolean => p === rootReal || p.startsWith(rootPrefix);

  const http = await import("node:http");
  const server = http.createServer((req, res) => {
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Cache-Control", "no-cache");

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Method Not Allowed");
      return;
    }

    const rawUrl = req.url || "/";
    const qIdx = rawUrl.indexOf("?");
    const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }
    if (decoded.includes("\0")) {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }
    const normalized = decoded.replace(/\\/g, "/");
    let rel = normalized.replace(/^\/+/, "");
    if (rel === "" || rel.endsWith("/")) rel += "index.html";

    let candidate = resolve(rootReal, rel);
    if (!isInsideRoot(candidate)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }
    try {
      if (statSync(candidate).isDirectory()) {
        candidate = join(candidate, "index.html");
      }
    } catch {
      // Missing path handled below.
    }
    if (!isInsideRoot(candidate)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    let fileSt;
    try {
      fileSt = statSync(candidate);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    if (!fileSt.isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    const realTarget = safeRealpath(candidate);
    if (!isInsideRoot(realTarget)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    let body: Buffer;
    try {
      body = readFileSync(realTarget);
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }
    const mime = PREVIEW_MIME[extname(realTarget).toLowerCase()] ?? "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": String(body.byteLength),
    });
    if (req.method === "HEAD") res.end();
    else res.end(body);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (e: Error): void => {
      server.off("listening", onListening);
      rejectListen(new CliError(`preview: failed to listen on ${host}:${port}: ${e.message}`));
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolveListen();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return {
    url: `http://${urlHost}:${actualPort}/`,
    host,
    port: actualPort,
    dir: rootReal,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
        server.closeAllConnections?.();
      }),
  };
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

function isTriadTsFile(filePath: string): boolean {
  const base = basename(filePath);
  const lower = base.toLowerCase();
  return base.length > 3 && base.endsWith(".ts") && !lower.endsWith(".d.ts");
}

function isInsideNodeModules(p: string): boolean {
  return /(?:^|[\\/])node_modules(?:[\\/]|$)/.test(p);
}

function isExistingFile(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
}

const JS_TS_SCAN_EXTS = new Set([".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"]);

const MODULE_SPEC_RE =
  /(?:^|[^\w$])(?:(?:import|export)\b[^"'`;=]*?\bfrom\s*|import\s+)["']([^"'`]+)["']|\bimport\s*\(\s*["']([^"'`]+)["']\s*\)/g;
const REF_PATH_RE = /\/\/\/\s*<reference\s+path=["']([^"']+)["']\s*\/>/g;
const C_DECL_MOD_RE = /\bdeclare\s+module\s+["'](c:[^"'\s]+)["']/g;
const C_SPEC_RE = /^c:([^:]+):(.+)$/;

function parseRunCSpec(spec: string, localDir?: string): CFfiSpecFingerprintInput | undefined {
  const m = C_SPEC_RE.exec(spec);
  if (!m) return undefined;
  const pkg = m[1]!;
  const afterPkg = m[2]!;
  if (pkg !== "local") {
    return { kind: "pkg", pkg, header: afterPkg };
  }
  const parts = afterPkg.split(":");
  if (parts.length < 1 || parts.length > 3 || !parts[0]) return undefined;
  const header = parts[0];
  const source = parts[1] !== undefined && parts[1].length > 0 ? parts[1] : undefined;
  const rawPkgs = parts[2];
  if (parts.length === 3 && (!rawPkgs || rawPkgs.length === 0)) return undefined;
  const pkgs = rawPkgs !== undefined ? rawPkgs.split(",") : [];
  return {
    kind: "local",
    pkg: "local",
    header,
    ...(source !== undefined ? { source } : {}),
    ...(pkgs.length > 0 ? { pkgs } : {}),
    ...(localDir !== undefined ? { localDir } : {}),
  };
}

function findNearestTsconfigPath(startDir: string, rp: (p: string) => string): string | undefined {
  let cur = rp(startDir);
  while (true) {
    if (isInsideNodeModules(cur)) return undefined;
    const cand = join(cur, "tsconfig.json");
    if (isExistingFile(cand)) return rp(cand);
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

function resolveLocalRunSpecifier(
  spec: string,
  fromFile: string,
  rp: (p: string) => string,
): { readonly path: string; readonly isLocalTs: boolean } | undefined {
  const isBareDirRef = spec === "." || spec === "..";
  if (!isBareDirRef && !spec.startsWith("./") && !spec.startsWith("../")) return undefined;
  const base = resolve(dirname(fromFile), spec);
  if (!isBareDirRef && isExistingFile(base)) {
    const real = rp(base);
    return { path: real, isLocalTs: isTriadTsFile(real) };
  }
  if (spec.endsWith(".js") || spec.endsWith(".mjs")) {
    const tsCand = base.slice(0, -extname(base).length) + ".ts";
    if (isExistingFile(tsCand)) {
      return { path: rp(tsCand), isLocalTs: true };
    }
  }
  const tsCands = isBareDirRef ? [join(base, "index.ts")] : [`${base}.ts`, join(base, "index.ts")];
  for (const cand of tsCands) {
    if (isExistingFile(cand)) return { path: rp(cand), isLocalTs: true };
  }
  const otherCands = isBareDirRef
    ? [join(base, "index.mjs"), join(base, "index.js"), join(base, "index.cjs")]
    : [
        `${base}.mjs`,
        `${base}.js`,
        `${base}.cjs`,
        join(base, "index.mjs"),
        join(base, "index.js"),
        join(base, "index.cjs"),
      ];
  for (const cand of otherCands) {
    if (isExistingFile(cand)) return { path: rp(cand), isLocalTs: false };
  }
  return undefined;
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

export async function computeRunCacheKey(params: {
  readonly absEntry: string;
  readonly target: "node" | "native";
  readonly backend: BuildBackend;
  readonly release: boolean;
  readonly strict: boolean;
  readonly compilerVersion?: string;
}): Promise<string> {
  const { absEntry, target, backend, release, strict, compilerVersion = readCompilerVersion() } = params;
  const {
    resolveExternalPackageEntry,
    resolveTriadCoreEntry,
    resolveTriadCoreInternalEntry,
    resolveTriadStdEntry,
    resolveTriadStdNodeEntry,
  } = await import("./pkg-resolve.ts");

  const rpCache = new Map<string, string>();
  const rp = (p: string): string => {
    const hit = rpCache.get(p);
    if (hit !== undefined) return hit;
    const real = safeRealpath(p);
    rpCache.set(p, real);
    return real;
  };

  const fileContents = new Map<string, Buffer | null>();
  const scannedCDeclDirs = new Set<string>();
  const cSpecMap = new Map<string, CFfiSpecFingerprintInput>();
  const queue: { readonly realPath: string; readonly scanCDecls: boolean }[] = [];

  const addCSpec = (spec: string, localDir?: string): void => {
    const parsed = parseRunCSpec(spec, localDir);
    if (!parsed) return;
    const prev = cSpecMap.get(spec);
    if (!prev || (localDir !== undefined && prev.localDir === undefined)) {
      cSpecMap.set(spec, parsed);
    }
  };

  const scanDirCDecls = (dir: string): void => {
    if (scannedCDeclDirs.has(dir)) return;
    scannedCDeclDirs.add(dir);
    try {
      for (const ent of readdirSync(dir)) {
        if (!ent.toLowerCase().endsWith(".c.d.ts")) continue;
        const full = join(dir, ent);
        if (isExistingFile(full)) addFile(full, false, false);
      }
    } catch {
      // ignore dir scan errors
    }
  };

  const addFile = (p: string, scanImports: boolean, scanCDecls: boolean): void => {
    const real = rp(p);
    if (scanCDecls) scanDirCDecls(dirname(real));
    if (fileContents.has(real)) return;
    let buf: Buffer | null;
    try {
      buf = readFileSync(real);
    } catch {
      buf = null;
    }
    fileContents.set(real, buf);
    if (buf !== null && real.toLowerCase().endsWith(".c.d.ts")) {
      const declText = buf.toString("utf8");
      const declDir = dirname(real);
      C_DECL_MOD_RE.lastIndex = 0;
      let dm: RegExpExecArray | null;
      while ((dm = C_DECL_MOD_RE.exec(declText)) !== null) {
        if (dm[1]) addCSpec(dm[1], declDir);
      }
    }
    if (buf !== null && scanImports && JS_TS_SCAN_EXTS.has(extname(real).toLowerCase())) {
      queue.push({ realPath: real, scanCDecls });
    }
  };

  const addSiblingDecl = (jsRealPath: string): void => {
    const ext = extname(jsRealPath).toLowerCase();
    const dtsExt =
      ext === ".mjs" ? ".d.mts" : ext === ".cjs" ? ".d.cts" : ext === ".js" ? ".d.ts" : undefined;
    if (!dtsExt) return;
    const dtsCand = jsRealPath.slice(0, -ext.length) + dtsExt;
    if (isExistingFile(dtsCand)) addFile(dtsCand, true, false);
  };

  const entryReal = rp(absEntry);
  const rootDir = dirname(entryReal);
  addFile(entryReal, true, true);

  const nearestTsconfig = findNearestTsconfigPath(rootDir, rp);
  if (nearestTsconfig) {
    scanDirCDecls(dirname(nearestTsconfig));
    let cfgPath: string | undefined = nearestTsconfig;
    const seenCfg = new Set<string>();
    while (cfgPath && !seenCfg.has(cfgPath) && seenCfg.size < 16) {
      seenCfg.add(cfgPath);
      addFile(cfgPath, false, false);
      const buf = fileContents.get(cfgPath);
      if (!buf) break;
      let nextCfg: string | undefined;
      try {
        const parsed = JSON.parse(buf.toString("utf8")) as { extends?: unknown };
        if (typeof parsed.extends === "string" && parsed.extends.startsWith(".")) {
          const extCand = resolve(dirname(cfgPath), parsed.extends);
          for (const p of [extCand, `${extCand}.json`]) {
            if (isExistingFile(p)) {
              nextCfg = rp(p);
              break;
            }
          }
        }
      } catch {
        // ignore invalid JSON here; ts-host will surface diagnostics during build
      }
      cfgPath = nextCfg;
    }
  }

  for (const pkgPath of [
    resolveTriadCoreEntry(rootDir),
    resolveTriadCoreInternalEntry(rootDir),
    resolveTriadStdEntry(rootDir),
    resolveTriadStdNodeEntry(rootDir),
  ]) {
    addFile(pkgPath, true, false);
  }
  const stdNodeTypes = resolveExternalPackageEntry("@kw4r3n/triad-std/node", rootDir, "types");
  if (stdNodeTypes) addFile(stdNodeTypes, true, false);

  const resolvedTriadSpecs = new Set<string>();
  let qIdx = 0;
  while (qIdx < queue.length) {
    const item = queue[qIdx++]!;
    const buf = fileContents.get(item.realPath);
    if (!buf) continue;
    const text = buf.toString("utf8");
    const curDir = dirname(item.realPath);
    MODULE_SPEC_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = MODULE_SPEC_RE.exec(text)) !== null) {
      const spec = m[1] ?? m[2];
      if (!spec) continue;
      if (spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../")) {
        const local = resolveLocalRunSpecifier(spec, item.realPath, rp);
        if (!local) continue;
        addFile(local.path, true, item.scanCDecls && local.isLocalTs);
        if (!local.isLocalTs) addSiblingDecl(local.path);
      } else if (spec.startsWith("@kw4r3n/triad-")) {
        const cacheSpecKey = `${curDir}\0${spec}`;
        if (resolvedTriadSpecs.has(cacheSpecKey)) continue;
        resolvedTriadSpecs.add(cacheSpecKey);
        const runtimePath = resolveExternalPackageEntry(spec, curDir, "runtime");
        if (runtimePath) addFile(runtimePath, true, false);
        const typesPath = resolveExternalPackageEntry(spec, curDir, "types");
        if (typesPath) addFile(typesPath, true, false);
      } else if (spec.startsWith("c:")) {
        addCSpec(spec);
      }
    }
    REF_PATH_RE.lastIndex = 0;
    let rm: RegExpExecArray | null;
    while ((rm = REF_PATH_RE.exec(text)) !== null) {
      const refPath = rm[1];
      if (!refPath) continue;
      const resolvedRef = resolve(curDir, refPath);
      if (isExistingFile(resolvedRef)) {
        addFile(resolvedRef, false, false);
      }
    }
  }

  const hash = createHash("sha256");
  hash.update(
    `${RUN_CACHE_VERSION}\0${compilerVersion}\0${process.platform}\0${process.arch}\0${process.version}\0`,
  );
  hash.update(`${target}\0${backend}\0${release ? "1" : "0"}\0${strict ? "1" : "0"}\0${entryReal}\0`);

  const envVars =
    target === "native"
      ? ["CC", "PKG_CONFIG_PATH", "PKG_CONFIG_LIBDIR", "PKG_CONFIG_SYSROOT_DIR"]
      : backend === "c"
        ? [
            "CC",
            "TRIAD_NODE_INCLUDE_DIR",
            "TRIAD_DLLTOOL",
            "PKG_CONFIG_PATH",
            "PKG_CONFIG_LIBDIR",
            "PKG_CONFIG_SYSROOT_DIR",
          ]
        : ["TRIAD_WASM_CC", "TRIAD_WASM_LD"];
  for (const name of envVars) {
    hash.update(`E:${name}=${process.env[name] ?? ""}\0`);
  }
  if (backend === "c" && cSpecMap.size > 0) {
    hash.update(`CFFI:${fingerprintCFfiSpecs([...cSpecMap.values()])}\0`);
  }

  const allFiles = [...fileContents.keys()].sort();
  for (const f of allFiles) {
    hash.update(`F:${f}\0`);
    const content = fileContents.get(f);
    if (content) {
      hash.update(`${content.byteLength}\0`);
      hash.update(content);
      hash.update("\0");
    } else {
      hash.update("MISSING\0");
    }
  }
  return hash.digest("hex").slice(0, 32);
}

const RUN_CACHE_MANIFEST = ".triad-run-cache.json";
const NATIVE_APP_BIN_NAME = process.platform === "win32" ? "app.exe" : "app";

function isValidRunCacheDir(
  cacheDir: string,
  target: "node" | "native",
  backend: BuildBackend,
): boolean {
  const manifestPath = join(cacheDir, RUN_CACHE_MANIFEST);
  if (!existsSync(manifestPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      version?: unknown;
      target?: unknown;
      backend?: unknown;
      outputs?: unknown;
    };
    if (
      parsed.version !== 1 ||
      parsed.target !== target ||
      parsed.backend !== backend ||
      !Array.isArray(parsed.outputs)
    ) {
      return false;
    }
    const outputs = parsed.outputs.filter((x): x is string => typeof x === "string");
    const expectedEntry = target === "native" ? NATIVE_APP_BIN_NAME : "app.js";
    if (!outputs.includes(expectedEntry)) return false;
    return outputs.every((name) => {
      const p = join(cacheDir, name);
      return existsSync(p) && statSync(p).isFile();
    });
  } catch {
    return false;
  }
}

async function execProcessApp(params: {
  readonly command: string;
  readonly args: readonly string[];
  readonly captureOutput: boolean;
  readonly timeoutMs?: number;
}): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}> {
  const { command, args, captureOutput, timeoutMs } = params;
  return await new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, args, {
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
