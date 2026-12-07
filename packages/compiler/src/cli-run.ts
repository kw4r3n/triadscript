// TriadScript CLI `run` cache keying, validation, and subprocess execution helpers.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fingerprintCFfiSpecs, safeRealpath, type CFfiSpecFingerprintInput } from "./build-cache.ts";
import type { BuildBackend } from "./build-node.ts";
import { readCompilerVersion } from "./cli-init-preview.ts";

const RUN_CACHE_VERSION = "triad-run-v4";
export const RUN_CACHE_MANIFEST = ".triad-run-cache.json";
export const NATIVE_APP_BIN_NAME = process.platform === "win32" ? "app.exe" : "app";

export function isTriadTsFile(filePath: string): boolean {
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

export function isValidRunCacheDir(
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

export async function execProcessApp(params: {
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
