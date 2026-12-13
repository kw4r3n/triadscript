// Pure path, C FFI specifier, tsconfig discovery, and local module specifier helpers (`ts-host`-free).
import { existsSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

export function isTriadTsFile(filePath: string): boolean {
  const base = basename(filePath);
  const lower = base.toLowerCase();
  return base.length > 3 && base.endsWith(".ts") && !lower.endsWith(".d.ts");
}

export function isInsideNodeModules(p: string): boolean {
  return /(?:^|[\\/])node_modules(?:[\\/]|$)/.test(p);
}

/** Safe `pkg-config` package identifier (no options, paths, traversal, or `.pc` file paths). */
export function isValidPkgName(pkg: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._+-]*$/.test(pkg) && !pkg.endsWith(".pc") && !pkg.includes("..");
}

/** Safe angle-bracket `#include <...>` path without whitespace, quotes, leading `/`, or `.` / `..` segments. */
export function isValidCHeader(header: string): boolean {
  return (
    header.length > 0 &&
    !/[\s\x00-\x1f\x7f:<>"\\]/.test(header) &&
    !header.startsWith("/") &&
    !header.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
  );
}

export interface ParsedCSpec {
  readonly kind: "pkg" | "local";
  readonly pkg: string;
  readonly header: string;
  readonly source?: string;
  readonly pkgs: readonly string[];
  readonly localDir?: string;
}

/** Parses `c:<pkg>:<header>` or `c:local:<header>[:<source>[:<pkg1,pkg2>]]`. */
export function parseCSpec(spec: string, localDir?: string): ParsedCSpec | undefined {
  if (!spec.startsWith("c:")) return undefined;
  const rest = spec.slice(2);
  const firstColon = rest.indexOf(":");
  if (firstColon < 0) return undefined;
  const pkg = rest.slice(0, firstColon);
  const afterPkg = rest.slice(firstColon + 1);
  if (!pkg || !afterPkg) return undefined;
  if (pkg !== "local") {
    return { kind: "pkg", pkg, header: afterPkg, pkgs: [pkg] };
  }
  const parts = afterPkg.split(":");
  if (parts.length < 1 || parts.length > 3) return undefined;
  const header = parts[0]!;
  if (!header) return undefined;
  const rawSource = parts[1];
  const source = rawSource !== undefined && rawSource.length > 0 ? rawSource : undefined;
  const rawPkgs = parts[2];
  if (parts.length === 3 && (!rawPkgs || rawPkgs.length === 0)) return undefined;
  const pkgs = rawPkgs !== undefined ? rawPkgs.split(",") : [];
  return {
    kind: "local",
    pkg: "local",
    header,
    ...(source !== undefined ? { source } : {}),
    pkgs,
    ...(localDir !== undefined ? { localDir } : {}),
  };
}

/** Walks up from `startDir` to find the nearest `tsconfig.json`, stopping at `stopAncestorDir`, `node_modules`, or root. */
export function findNearestTsconfigPath(
  startDir: string,
  fileExistsFn: (p: string) => boolean,
  realpathFn: (p: string) => string,
  stopAncestorDir?: string,
): string | undefined {
  let cur = realpathFn(startDir);
  const stop = stopAncestorDir !== undefined ? realpathFn(stopAncestorDir) : undefined;
  if (stop !== undefined && cur !== stop) {
    const rel = relative(stop, cur);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  }
  while (cur !== stop) {
    if (isInsideNodeModules(cur)) return undefined;
    const candidate = join(cur, "tsconfig.json");
    if (fileExistsFn(candidate)) return realpathFn(candidate);
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
  return undefined;
}

export function isExistingRegularFile(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
}

export interface LocalSpecifierMatch {
  readonly kind: "local-ts" | "local-other";
  readonly path: string;
}

/** Shared relative-specifier resolver for compiler graph walking and `triad run` cache keying. */
export function resolveLocalSpecifierWith(
  spec: string,
  fromFile: string,
  opts: {
    readonly hasFile?: (p: string) => boolean;
    readonly realpath: (p: string) => string;
    readonly allowDtsAsOther?: boolean;
    readonly includeCjs?: boolean;
  },
): LocalSpecifierMatch | undefined {
  const hasFile = opts.hasFile ?? isExistingRegularFile;
  const isBareDirRef = spec === "." || spec === "..";
  if (!isBareDirRef && !spec.startsWith("./") && !spec.startsWith("../")) return undefined;
  const base = resolve(dirname(fromFile), spec);
  if (!isBareDirRef && hasFile(base)) {
    const real = opts.realpath(base);
    if (isTriadTsFile(real)) return { kind: "local-ts", path: real };
    if (!opts.allowDtsAsOther && basename(real).toLowerCase().endsWith(".d.ts")) return undefined;
    return { kind: "local-other", path: real };
  }
  if (spec.endsWith(".js") || spec.endsWith(".mjs")) {
    const tsCand = base.slice(0, -extname(base).length) + ".ts";
    if (hasFile(tsCand)) {
      return { kind: "local-ts", path: opts.realpath(tsCand) };
    }
  }
  const tsCands = isBareDirRef ? [join(base, "index.ts")] : [`${base}.ts`, join(base, "index.ts")];
  for (const cand of tsCands) {
    if (hasFile(cand)) {
      return { kind: "local-ts", path: opts.realpath(cand) };
    }
  }
  const exts = opts.includeCjs ? [".mjs", ".js", ".cjs"] : [".mjs", ".js"];
  const otherCands = isBareDirRef
    ? exts.map((ext) => join(base, `index${ext}`))
    : [...exts.map((ext) => `${base}${ext}`), ...exts.map((ext) => join(base, `index${ext}`))];
  for (const cand of otherCands) {
    if (hasFile(cand)) {
      return { kind: "local-other", path: opts.realpath(cand) };
    }
  }
  return undefined;
}

export type BuildTarget = "node" | "browser" | "native";
export type BuildBackend = "c" | "wasm";
export type BuildMode = "lib" | "app";

export function validateBuildTargetCombo(
  target: BuildTarget,
  backend: BuildBackend | undefined,
  mode: BuildMode | undefined,
  cliFlags = true,
): string | undefined {
  if (target === "native" && backend === "wasm") {
    return cliFlags
      ? "--target=native only supports --backend=c"
      : "target 'native' only supports backend 'c'";
  }
  if (target === "native" && mode === "lib") {
    return cliFlags
      ? "--target=native only supports --mode=app"
      : "target 'native' only supports mode 'app'";
  }
  return undefined;
}
