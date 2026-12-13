// TriadScript CLI `run` cache keying, validation, and subprocess execution helpers.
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
  writeFileSync,
} from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import {
  fingerprintCFfiSpecs,
  pruneCacheDir,
  safeRealpath,
  touchCacheEntry,
  type CFfiSpecFingerprintInput,
} from "./build-cache.ts";
import type { BuildBackend } from "./specifier-utils.ts";
import { readCompilerVersion } from "./cli-init-preview.ts";
import type { Diagnostic } from "./diagnostics.ts";
import type { TsHostSession } from "./ts-host.ts";
import {
  findNearestTsconfigPath,
  isExistingRegularFile,
  isTriadTsFile,
  parseCSpec,
  resolveLocalSpecifierWith,
} from "./specifier-utils.ts";

const RUN_CACHE_VERSION = "triad-run-v4";
const RUN_CACHE_MAX_ENTRIES = 64;
let runTmpSeq = 0;
const RUN_CACHE_MANIFEST = ".triad-run-cache.json";
const NATIVE_APP_BIN_NAME = process.platform === "win32" ? "app.exe" : "app";

const JS_TS_SCAN_EXTS = new Set([".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"]);

const MODULE_SPEC_RE =
  /(?:^|[^\w$])(?:(?:import|export)\b[^"'`;=]*?\bfrom\s*|import\s+)["']([^"'`]+)["']|\bimport\s*\(\s*["']([^"'`]+)["']\s*\)/g;
const REF_PATH_RE = /\/\/\/\s*<reference\s+path=["']([^"']+)["']\s*\/>/g;
const C_DECL_MOD_RE = /\bdeclare\s+module\s+["'](c:[^"'\s]+)["']/g;

export async function computeRunCacheKey(params: {
  readonly absEntry: string;
  readonly target: "node" | "native";
  readonly backend: BuildBackend;
  readonly release: boolean;
  readonly strict: boolean;
  readonly timeoutMs?: number;
  readonly compilerVersion?: string;
}): Promise<string> {
  const {
    absEntry,
    target,
    backend,
    release,
    strict,
    timeoutMs,
    compilerVersion = readCompilerVersion(),
  } = params;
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
    const parsed = parseCSpec(spec, localDir);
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
        if (isExistingRegularFile(full)) addFile(full, false, false);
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
    if (isExistingRegularFile(dtsCand)) addFile(dtsCand, true, false);
  };

  const entryReal = rp(absEntry);
  const rootDir = dirname(entryReal);
  addFile(entryReal, true, true);

  const nearestTsconfig = findNearestTsconfigPath(rootDir, isExistingRegularFile, rp);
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
            if (isExistingRegularFile(p)) {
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
        const local = resolveLocalSpecifierWith(spec, item.realPath, {
          realpath: rp,
          allowDtsAsOther: true,
          includeCjs: true,
        });
        if (!local) continue;
        const isLocalTs = local.kind === "local-ts";
        addFile(local.path, true, item.scanCDecls && isLocalTs);
        if (!isLocalTs) addSiblingDecl(local.path);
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
      if (isExistingRegularFile(resolvedRef)) {
        addFile(resolvedRef, false, false);
      }
    }
  }

  const hash = createHash("sha256");
  hash.update(
    `${RUN_CACHE_VERSION}\0${compilerVersion}\0${process.platform}\0${process.arch}\0${process.version}\0`,
  );
  hash.update(
    `${target}\0${backend}\0${release ? "1" : "0"}\0${strict ? "1" : "0"}\0${release ? String(timeoutMs ?? "") : ""}\0${entryReal}\0`,
  );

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
  if (release) {
    hash.update(`E:TRIAD_SMT=${process.env.TRIAD_SMT ?? ""}\0`);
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
      return isExistingRegularFile(p);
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
    const detached = captureOutput && process.platform !== "win32";
    const child = spawn(command, args, {
      stdio: captureOutput ? ["ignore", "pipe", "pipe"] : "inherit",
      ...(detached ? { detached: true } : {}),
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
        if (detached && child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore if child already exited
            }
          }
        } else {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore if child already exited
          }
        }
        if (captureOutput) {
          child.stdout?.destroy();
          child.stderr?.destroy();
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

    child.on("close", (code, signal) => {
      clearTimer();
      const stdout = captureOutput ? Buffer.concat(outChunks).toString("utf8") : "";
      let stderr = captureOutput ? Buffer.concat(errChunks).toString("utf8") : "";
      if (timedOut && captureOutput && stderr.length === 0) {
        stderr = `run timed out after ${timeoutMs}ms\n`;
      } else if (!timedOut && signal && captureOutput && stderr.length === 0) {
        stderr = `process terminated by signal ${signal}\n`;
      }
      const sigNum = signal
        ? (osConstants.signals as Record<string, number | undefined>)[signal]
        : undefined;
      const exitCode = timedOut
        ? 1
        : code !== null
          ? code
          : sigNum !== undefined
            ? 128 + sigNum
            : 1;
      resolveRun({
        exitCode,
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}

interface RunAppCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly diagFailed?: boolean;
}

/** Builds (with `.triad-cache/run` reuse) and executes a TriadScript CLI entry for `triad run`. */
export async function runAppCommand(params: {
  readonly entry: string;
  readonly target: "node" | "native";
  readonly backend: BuildBackend;
  readonly release: boolean;
  readonly strict: boolean;
  readonly noCache: boolean;
  readonly timeoutMs?: number;
  readonly captureOutput: boolean;
  readonly appArgs: readonly string[];
  readonly getSession: () => Promise<TsHostSession>;
  readonly onUseSmt: () => void;
  readonly emitNovelDiags: (ds: readonly Diagnostic[]) => Promise<void>;
}): Promise<RunAppCommandResult> {
  const {
    entry,
    target,
    backend,
    release,
    strict,
    noCache,
    timeoutMs,
    captureOutput,
    appArgs,
    getSession,
    onUseSmt,
    emitNovelDiags,
  } = params;
  const cacheKey = await computeRunCacheKey({
    absEntry: resolve(entry),
    target,
    backend,
    release,
    strict,
    ...(timeoutMs !== undefined && release ? { timeoutMs } : {}),
  });
  let runCacheRoot = resolve(".triad-cache", "run");
  let ephemeralRoot: string | undefined;
  try {
    mkdirSync(runCacheRoot, { recursive: true });
  } catch {
    ephemeralRoot = mkdtempSync(join(tmpdir(), "triad-run-cache-"));
    runCacheRoot = ephemeralRoot;
  }
  const cacheDir = join(runCacheRoot, cacheKey);
  let runDir = cacheDir;
  let stageOutDir: string | undefined;
  try {
    const cacheHit = !noCache && !ephemeralRoot && isValidRunCacheDir(cacheDir, target, backend);
    if (cacheHit) {
      touchCacheEntry(cacheDir);
    } else {
      const builtStageDir = join(runCacheRoot, `.tmp-${cacheKey}-${process.pid}-${++runTmpSeq}`);
      stageOutDir = builtStageDir;
      if (release) onUseSmt();
      const [{ buildProject }, tsSession] = await Promise.all([
        import("./build.ts"),
        getSession(),
      ]);
      const built = await buildProject({
        entryFile: entry,
        outDir: builtStageDir,
        target,
        backend,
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
          return { exitCode: 1, stdout: "", stderr: "", timedOut: false, diagFailed: true };
        }
      }
      writeFileSync(
        join(builtStageDir, RUN_CACHE_MANIFEST),
        JSON.stringify({
          version: 1,
          target,
          backend,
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
        if (noCache) {
          runDir = builtStageDir;
        } else if (!isValidRunCacheDir(cacheDir, target, backend)) {
          rmSync(cacheDir, { recursive: true, force: true });
          renameSync(builtStageDir, cacheDir);
          stageOutDir = undefined;
        }
      } finally {
        if (staleDir) {
          rmSync(staleDir, { recursive: true, force: true });
        }
      }
      if (!ephemeralRoot && runDir === cacheDir) {
        pruneCacheDir(runCacheRoot, cacheKey, {
          maxEntries: RUN_CACHE_MAX_ENTRIES,
          includeDirs: true,
        });
      }
    }

    return await execProcessApp({
      command: target === "native" ? join(runDir, NATIVE_APP_BIN_NAME) : process.execPath,
      args: target === "native" ? appArgs : [join(runDir, "app.js"), ...appArgs],
      captureOutput,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  } finally {
    if (stageOutDir) {
      rmSync(stageOutDir, { recursive: true, force: true });
    }
    if (ephemeralRoot) {
      rmSync(ephemeralRoot, { recursive: true, force: true });
    }
  }
}
