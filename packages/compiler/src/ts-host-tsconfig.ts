// Pure tsconfig discovery/validation, path helpers, and virtual `.c.d.ts` graph discovery (`typescript/unstable/*`-free).
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { safeRealpath } from "./build-cache.ts";
import type { Diagnostic, Range } from "./diagnostics.ts";
import { listBundledTriadTypePaths } from "./pkg-resolve.ts";

export interface TsConfigOptionsLike {
  readonly strict?: boolean;
  readonly noImplicitAny?: boolean;
  readonly strictNullChecks?: boolean;
  readonly strictFunctionTypes?: boolean;
  readonly strictBindCallApply?: boolean;
  readonly strictPropertyInitialization?: boolean;
  readonly noImplicitThis?: boolean;
  readonly useUnknownInCatchVariables?: boolean;
  readonly strictBuiltinIteratorReturn?: boolean;
  readonly noLib?: boolean;
  readonly lib?: readonly string[];
  readonly target?: number;
  readonly noUncheckedIndexedAccess?: boolean;
  readonly exactOptionalPropertyTypes?: boolean;
  readonly types?: readonly string[];
}

const STRICT_SUB_FLAGS = [
  "noImplicitAny",
  "strictNullChecks",
  "strictFunctionTypes",
  "strictBindCallApply",
  "strictPropertyInitialization",
  "noImplicitThis",
  "useUnknownInCatchVariables",
  "strictBuiltinIteratorReturn",
] as const;

export function isInsideNodeModules(p: string): boolean {
  return /(?:^|[\\/])node_modules(?:[\\/]|$)/.test(p);
}

export function isPathInsideDir(filePath: string, dirPath: string): boolean {
  const rel = relative(dirPath, filePath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function findCloserTsconfigUnder(
  startDir: string,
  stopAncestorDir: string,
  fileExistsFn: (p: string) => boolean,
): string | undefined {
  let cur = safeRealpath(startDir);
  const stop = safeRealpath(stopAncestorDir);
  if (!isPathInsideDir(cur, stop) && cur !== stop) return undefined;
  while (cur !== stop) {
    if (isInsideNodeModules(cur)) return undefined;
    const candidate = join(cur, "tsconfig.json");
    if (fileExistsFn(candidate)) return safeRealpath(candidate);
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
  return undefined;
}

export function findNearestTsconfig(
  startDir: string,
  fileExistsFn: (p: string) => boolean,
): string | undefined {
  let cur = safeRealpath(startDir);
  while (true) {
    if (isInsideNodeModules(cur)) return undefined;
    const candidate = join(cur, "tsconfig.json");
    if (fileExistsFn(candidate)) return safeRealpath(candidate);
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

function findOptionRange(configText: string | undefined, optionKey: string): Range {
  if (!configText) return { start: { line: 1, col: 1 }, end: { line: 1, col: 1 } };
  const needle = `"${optionKey}"`;
  const idx = configText.indexOf(needle);
  const targetOffset = idx >= 0 ? idx : Math.max(0, configText.indexOf('"compilerOptions"'));
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < targetOffset; i++) {
    if (configText.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  const col = targetOffset - lineStart + 1;
  const endCol = idx >= 0 ? col + needle.length : col;
  return { start: { line, col }, end: { line, col: endCol } };
}

const DISPOSABLE_LIBS = new Set([
  "lib.esnext.disposable.d.ts",
  "lib.esnext.d.ts",
  "lib.esnext.full.d.ts",
  "esnext.disposable",
  "esnext",
  "esnext.full",
]);

function hasDisposableLib(opts: TsConfigOptionsLike): boolean {
  if (opts.noLib === true) return false;
  if (Array.isArray(opts.lib)) {
    return opts.lib.some((entry) => DISPOSABLE_LIBS.has(entry.toLowerCase()));
  }
  return opts.target === 99; // ScriptTarget.ESNext / Latest
}

export function validateTsConfig(
  tsconfigPath: string,
  opts: TsConfigOptionsLike,
  configText?: string,
): Diagnostic[] {
  const diags: Diagnostic[] = [];
  let text = configText;
  if (text === undefined) {
    try {
      text = readFileSync(tsconfigPath, "utf8");
    } catch {
      text = undefined;
    }
  }
  const pushOpt = (option: string, message: string): void => {
    diags.push({
      code: "E7003",
      severity: "error",
      message,
      file: tsconfigPath,
      range: findOptionRange(text, option),
      data: { option },
    });
  };
  if (opts.strict !== true) {
    pushOpt("strict", 'tsconfig.json must set "strict": true for TriadScript soundness');
  }
  for (const flag of STRICT_SUB_FLAGS) {
    if (opts[flag] === false) {
      pushOpt(
        flag,
        `tsconfig.json must not set "${flag}": false; all "strict" checks are required for TriadScript soundness`,
      );
    }
  }
  if (opts.noUncheckedIndexedAccess !== true) {
    pushOpt(
      "noUncheckedIndexedAccess",
      'tsconfig.json must set "noUncheckedIndexedAccess": true for TriadScript soundness',
    );
  }
  if (opts.exactOptionalPropertyTypes !== true) {
    pushOpt(
      "exactOptionalPropertyTypes",
      'tsconfig.json must set "exactOptionalPropertyTypes": true for TriadScript soundness',
    );
  }
  if (!Array.isArray(opts.types) || opts.types.length !== 0) {
    pushOpt(
      "types",
      'tsconfig.json must explicitly set "types": [] to prevent silent ambient globals',
    );
  }
  if (!hasDisposableLib(opts)) {
    pushOpt(
      "lib",
      'tsconfig.json must include "ESNext.Disposable" in "lib" (or set "target": "ESNext" without overriding "lib") for Disposable / Symbol.dispose compatibility',
    );
  }
  return diags;
}

export function makeVirtualConfigJson(dir: string, files: ReadonlySet<string>): string {
  const fallbackPaths = listBundledTriadTypePaths(dir);
  const compilerOptions: Record<string, unknown> = {
    target: "ES2024",
    lib: ["ES2024", "ESNext.Disposable"],
    module: "ESNext",
    moduleResolution: "Bundler",
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    allowImportingTsExtensions: true,
    noEmit: true,
    types: [],
    ...(Object.keys(fallbackPaths).length > 0 ? { paths: fallbackPaths } : {}),
  };
  return JSON.stringify(
    {
      compilerOptions,
      files: [...files].sort(),
    },
    null,
    2,
  );
}

export const REL_IMPORT_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[^"'`]*?\s+from\s+)?["'](\.\.?\/[^"'`]+)["']|\bimport\s*\(\s*["'](\.\.?\/[^"'`]+)["']\s*\)/g;

export function relativeImportCandidates(fromDir: string, spec: string): string[] {
  const base = resolve(fromDir, spec);
  return [
    base,
    ...(spec.endsWith(".js") || spec.endsWith(".mjs") ? [base.replace(/\.(?:m?js)$/, ".ts")] : []),
    `${base}.ts`,
    join(base, "index.ts"),
    `${base}.d.ts`,
  ];
}

export function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

export interface VirtualDiscoveryFs {
  readonly readText: (p: string) => string | undefined;
  readonly fileExists: (p: string) => boolean;
  readonly listDirFiles: (dir: string) => readonly string[];
}

/** Discovers all `*.c.d.ts` ambient C declaration files across `rootFiles`' local relative-import graph directories. */
export function discoverVirtualCDeclFiles(
  rootFiles: Iterable<string>,
  fsOps: VirtualDiscoveryFs,
  outDirs?: Set<string>,
): Set<string> {
  const dirs = new Set<string>();
  const visitedTs = new Set<string>();
  const queue: string[] = [];
  for (const f of rootFiles) {
    const canon = safeRealpath(f);
    dirs.add(dirname(canon));
    if (!visitedTs.has(canon) && !canon.toLowerCase().endsWith(".d.ts")) {
      visitedTs.add(canon);
      queue.push(canon);
    }
  }
  while (queue.length > 0) {
    const cur = queue.pop()!;
    const src = fsOps.readText(cur);
    if (src === undefined) continue;
    const curDir = dirname(cur);
    REL_IMPORT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = REL_IMPORT_RE.exec(src)) !== null) {
      const spec = m[1] ?? m[2];
      if (!spec) continue;
      for (const c of relativeImportCandidates(curDir, spec)) {
        if (!fsOps.fileExists(c)) continue;
        const real = safeRealpath(c);
        dirs.add(dirname(real));
        if (!visitedTs.has(real) && !real.toLowerCase().endsWith(".d.ts")) {
          visitedTs.add(real);
          queue.push(real);
        }
        break;
      }
    }
  }
  const cdecls = new Set<string>();
  for (const d of dirs) {
    outDirs?.add(d);
    for (const full of fsOps.listDirFiles(d)) {
      if (full.toLowerCase().endsWith(".c.d.ts")) {
        cdecls.add(safeRealpath(full));
      }
    }
  }
  return cdecls;
}
