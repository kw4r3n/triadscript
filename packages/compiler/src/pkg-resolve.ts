// Node ESM package.json exports resolution and bundled @triad/* workspace discovery.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cacheSet, safeRealpath } from "./build-cache.ts";

const BUNDLED_PACKAGES_DIR = safeRealpath(
  resolve(fileURLToPath(new URL("../../", import.meta.url))),
);
const SELF_PKG_DIR = safeRealpath(
  resolve(fileURLToPath(new URL("../", import.meta.url))),
);

export const BUNDLED_CORE_ENTRY = safeRealpath(
  resolve(fileURLToPath(new URL("../../core/src/index.ts", import.meta.url))),
);

export const BUNDLED_CORE_INTERNAL_ENTRY = safeRealpath(
  resolve(fileURLToPath(new URL("../../core/src/internal.ts", import.meta.url))),
);

export const BUNDLED_STD_ENTRY = safeRealpath(
  resolve(fileURLToPath(new URL("../../std/src/index.ts", import.meta.url))),
);

export const BUNDLED_STD_NODE_ENTRY = safeRealpath(
  resolve(fileURLToPath(new URL("../../std/src/node.ts", import.meta.url))),
);

export const BUNDLED_STD_NODE_TYPES = safeRealpath(
  resolve(fileURLToPath(new URL("../../std/src/node.d.ts", import.meta.url))),
);

const MAX_CORE_PATH_CACHE = 4096;

interface ParsedPackageJson {
  readonly name?: unknown;
  readonly exports?: unknown;
  readonly module?: unknown;
  readonly main?: unknown;
  readonly types?: unknown;
  readonly typings?: unknown;
}

interface BundledPackageInfo {
  readonly pkgName: string;
  readonly pkgDir: string;
  readonly pkg: ParsedPackageJson;
}

const isExistingFile = (p: string): boolean => {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
};

const isTsOrDtsPath = (p: string): boolean => /\.(?:[cm]?ts)$/i.test(p);

function readPackageJson(pkgDir: string): ParsedPackageJson | undefined {
  const pkgJsonPath = join(pkgDir, "package.json");
  if (!isExistingFile(pkgJsonPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as ParsedPackageJson) : undefined;
  } catch {
    return undefined;
  }
}

/** Checks whether `filePath` belongs to bundled or installed `@triad/core`, caching raw and canonical paths. */
export function checkIsTriadCorePath(filePath: string, cache: Map<string, boolean>): boolean {
  const rawCached = cache.get(filePath);
  if (rawCached !== undefined) return rawCached;
  const real = safeRealpath(filePath);
  if (real !== filePath) {
    const realCached = cache.get(real);
    if (realCached !== undefined) {
      cacheSet(cache, MAX_CORE_PATH_CACHE, filePath, realCached);
      return realCached;
    }
  }
  let found = false;
  if (real === BUNDLED_CORE_ENTRY || real === BUNDLED_CORE_INTERNAL_ENTRY) {
    found = true;
  } else {
    let cur = dirname(real);
    while (true) {
      const pkg = readPackageJson(cur);
      if (pkg !== undefined) {
        found = pkg.name === "@triad/core";
        break;
      }
      if (existsSync(join(cur, "package.json"))) {
        found = false;
        break;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  cacheSet(cache, MAX_CORE_PATH_CACHE, real, found);
  if (filePath !== real) cacheSet(cache, MAX_CORE_PATH_CACHE, filePath, found);
  return found;
}

/** Parses a bare package specifier (`pkg`, `pkg/sub`, `@scope/pkg`, `@scope/pkg/sub`) into `{ pkgName, subPath }`. */
export function parseBarePackageSpecifier(
  spec: string,
): { readonly pkgName: string; readonly subPath: string } | undefined {
  if (
    !spec ||
    spec === "." ||
    spec === ".." ||
    spec.startsWith("./") ||
    spec.startsWith("../") ||
    spec.startsWith("/") ||
    spec.startsWith("#") ||
    /[\s\\]/.test(spec)
  ) {
    return undefined;
  }
  const firstSlash = spec.indexOf("/");
  if (firstSlash >= 0 && spec.slice(0, firstSlash).includes(":")) return undefined;
  if (firstSlash < 0 && spec.includes(":")) return undefined;

  if (spec.startsWith("@")) {
    if (firstSlash <= 1) return undefined;
    const secondSlash = spec.indexOf("/", firstSlash + 1);
    if (secondSlash < 0) {
      if (firstSlash + 1 >= spec.length) return undefined;
      return { pkgName: spec, subPath: "." };
    }
    if (secondSlash === firstSlash + 1) return undefined;
    const pkgName = spec.slice(0, secondSlash);
    const rest = spec.slice(secondSlash + 1);
    return { pkgName, subPath: `./${rest}` };
  }

  if (firstSlash < 0) {
    return { pkgName: spec, subPath: "." };
  }
  if (firstSlash === 0) return undefined;
  const pkgName = spec.slice(0, firstSlash);
  const rest = spec.slice(firstSlash + 1);
  return { pkgName, subPath: `./${rest}` };
}

const ESM_EXPORT_CONDITIONS = new Set(["node", "import", "default"]);

function resolveConditionEntry(
  entry: unknown,
  kind: "runtime" | "types" = "runtime",
): string | null | undefined {
  if (entry === null) return null;
  if (typeof entry === "string") return entry;
  if (Array.isArray(entry)) {
    for (const item of entry) {
      const hit = resolveConditionEntry(item, kind);
      if (typeof hit === "string") return hit;
    }
    return undefined;
  }
  if (entry && typeof entry === "object") {
    const obj = entry as Record<string, unknown>;
    if (kind === "types" && Object.prototype.hasOwnProperty.call(obj, "types")) {
      const typesHit = resolveConditionEntry(obj["types"], "types");
      if (typesHit !== undefined) return typesHit;
    }
    // Follow Node ESM condition priority: first matching condition in package.json declaration order.
    for (const key of Object.keys(obj)) {
      if (!ESM_EXPORT_CONDITIONS.has(key)) continue;
      const hit = resolveConditionEntry(obj[key], kind);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

/** Resolves a package.json `exports` field for `subPath` (e.g. `"."` or `"./math"`), supporting conditions, arrays, `null`, and `*` wildcards. */
function resolvePackageExportsTarget(
  exportsField: unknown,
  subPath: string,
  kind: "runtime" | "types" = "runtime",
): string | undefined {
  if (exportsField === null || exportsField === undefined) return undefined;
  if (typeof exportsField === "string") return subPath === "." ? exportsField : undefined;
  if (Array.isArray(exportsField)) {
    if (subPath !== ".") return undefined;
    const hit = resolveConditionEntry(exportsField, kind);
    return typeof hit === "string" ? hit : undefined;
  }
  if (typeof exportsField !== "object") return undefined;

  const obj = exportsField as Record<string, unknown>;
  const keys = Object.keys(obj);
  const isSubpathMap = keys.some((k) => k.startsWith("."));

  if (!isSubpathMap) {
    if (subPath !== ".") return undefined;
    const hit = resolveConditionEntry(obj, kind);
    return typeof hit === "string" ? hit : undefined;
  }

  if (subPath in obj && !subPath.includes("*")) {
    const hit = resolveConditionEntry(obj[subPath], kind);
    return typeof hit === "string" ? hit : undefined;
  }

  // Match `*` wildcard patterns using Node's specificity ordering (longest prefix, then longest key).
  let bestKey: string | undefined;
  let bestPrefixLen = -1;
  let bestMatch: string | undefined;
  for (const key of keys) {
    const starIdx = key.indexOf("*");
    if (starIdx < 0 || key.indexOf("*", starIdx + 1) >= 0) continue;
    const prefix = key.slice(0, starIdx);
    const suffix = key.slice(starIdx + 1);
    if (!subPath.startsWith(prefix) || !subPath.endsWith(suffix)) continue;
    if (subPath.length < prefix.length + suffix.length) continue;
    const matched = subPath.slice(prefix.length, subPath.length - suffix.length);
    if (
      prefix.length > bestPrefixLen ||
      (prefix.length === bestPrefixLen && bestKey !== undefined && key.length > bestKey.length)
    ) {
      bestKey = key;
      bestPrefixLen = prefix.length;
      bestMatch = matched;
    }
  }
  if (bestKey !== undefined && bestMatch !== undefined) {
    const rawTarget = resolveConditionEntry(obj[bestKey], kind);
    if (typeof rawTarget === "string") {
      return rawTarget.replaceAll("*", bestMatch);
    }
  }
  return undefined;
}

/**
 * Resolves a package entry file inside `pkgDir` for `subPath` (default `"."`).
 * Respects Node ESM `exports` encapsulation: when `pkg.exports` is defined, never falls back to `module`/`main`.
 */
export function resolvePackageEntryFile(
  pkgDir: string,
  subPath = ".",
  fallbacks?: readonly string[],
): string | undefined {
  const pkg = readPackageJson(pkgDir);
  if (pkg && pkg.exports !== undefined) {
    const target = resolvePackageExportsTarget(pkg.exports, subPath, "runtime");
    if (target) {
      const abs = resolve(pkgDir, target);
      if (isExistingFile(abs)) return safeRealpath(abs);
    }
    return undefined;
  }
  if (subPath === ".") {
    const cands = [
      ...(typeof pkg?.module === "string" ? [pkg.module] : []),
      ...(typeof pkg?.main === "string" ? [pkg.main] : []),
      ...(fallbacks ?? ["index.mjs", "index.js"]),
    ];
    for (const rel of cands) {
      const abs = resolve(pkgDir, rel);
      if (isExistingFile(abs)) return safeRealpath(abs);
    }
    return undefined;
  }
  const relBase = resolve(pkgDir, subPath);
  for (const cand of [
    relBase,
    `${relBase}.mjs`,
    `${relBase}.js`,
    join(relBase, "index.mjs"),
    join(relBase, "index.js"),
    ...(fallbacks ?? []).map((rel) => resolve(pkgDir, rel)),
  ]) {
    if (isExistingFile(cand)) return safeRealpath(cand);
  }
  return undefined;
}

function resolveLegacyTypes(pkgDir: string, pkg: ParsedPackageJson | undefined): string | undefined {
  const legacyTypes =
    typeof pkg?.types === "string"
      ? pkg.types
      : typeof pkg?.typings === "string"
        ? pkg.typings
        : undefined;
  if (!legacyTypes) return undefined;
  const absLegacy = resolve(pkgDir, legacyTypes);
  return isExistingFile(absLegacy) && isTsOrDtsPath(absLegacy) ? safeRealpath(absLegacy) : undefined;
}

/**
 * Resolves the TypeScript declaration/source entry inside `pkgDir` for `subPath` (default `"."`).
 * Prefers `exports[...].types`, falling back to `.ts` runtime entries when `.ts`.
 */
export function resolvePackageTypesEntryFile(pkgDir: string, subPath = "."): string | undefined {
  const pkg = readPackageJson(pkgDir);
  if (pkg && pkg.exports !== undefined) {
    const typesTarget = resolvePackageExportsTarget(pkg.exports, subPath, "types");
    if (typesTarget) {
      const absTypes = resolve(pkgDir, typesTarget);
      if (isExistingFile(absTypes) && isTsOrDtsPath(absTypes)) {
        return safeRealpath(absTypes);
      }
    }
    const runtimeTarget = resolvePackageExportsTarget(pkg.exports, subPath, "runtime");
    if (runtimeTarget) {
      const absRuntime = resolve(pkgDir, runtimeTarget);
      if (isExistingFile(absRuntime) && isTsOrDtsPath(absRuntime)) {
        return safeRealpath(absRuntime);
      }
      if (subPath === ".") {
        return resolveLegacyTypes(pkgDir, pkg);
      }
    }
    return undefined;
  }

  if (subPath === ".") {
    const legacy = resolveLegacyTypes(pkgDir, pkg);
    if (legacy) return legacy;
    const runtimeHit = resolvePackageEntryFile(pkgDir, ".", [
      "src/index.ts",
      "index.ts",
      "index.d.ts",
    ]);
    return runtimeHit && isTsOrDtsPath(runtimeHit) ? runtimeHit : undefined;
  }

  const relBase = resolve(pkgDir, subPath);
  for (const cand of [
    relBase,
    `${relBase}.d.ts`,
    `${relBase}.d.mts`,
    `${relBase}.d.cts`,
    `${relBase}.ts`,
    join(relBase, "index.d.ts"),
    join(relBase, "index.ts"),
  ]) {
    if (isExistingFile(cand) && isTsOrDtsPath(cand)) {
      return safeRealpath(cand);
    }
  }
  return undefined;
}

let cachedBundledTriadPackages: readonly BundledPackageInfo[] | undefined;

function discoverBundledTriadPackages(): readonly BundledPackageInfo[] {
  if (cachedBundledTriadPackages !== undefined) return cachedBundledTriadPackages;
  const discovered: BundledPackageInfo[] = [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(BUNDLED_PACKAGES_DIR, { withFileTypes: true });
  } catch {
    return discovered;
  }
  for (const ent of entries) {
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    const rawDir = join(BUNDLED_PACKAGES_DIR, ent.name);
    try {
      if (!statSync(rawDir).isDirectory()) continue;
    } catch {
      continue;
    }
    const pkgDir = safeRealpath(rawDir);
    if (pkgDir === SELF_PKG_DIR) continue;
    const pkg = readPackageJson(pkgDir);
    if (!pkg || typeof pkg.name !== "string") continue;
    if (pkg.name === "@triad/compiler" || !pkg.name.startsWith("@triad/")) continue;
    discovered.push({ pkgName: pkg.name, pkgDir, pkg });
  }
  discovered.sort((a, b) => a.pkgName.localeCompare(b.pkgName));
  cachedBundledTriadPackages = discovered;
  return discovered;
}

function listExportsSubpaths(exportsField: unknown): string[] {
  if (exportsField === null || exportsField === undefined) return ["."];
  if (typeof exportsField === "string" || Array.isArray(exportsField)) return ["."];
  if (typeof exportsField !== "object") return [];
  const keys = Object.keys(exportsField as Record<string, unknown>);
  if (!keys.some((k) => k.startsWith("."))) return ["."];
  return keys.filter((k) => k.startsWith(".") && !k.includes("*"));
}

function walkAncestorNodeModules<T>(
  startDir: string,
  pkgName: string,
  visit: (pkgDir: string) => T | undefined,
): T | undefined {
  let cur = resolve(startDir);
  while (true) {
    const pkgDir = join(cur, "node_modules", pkgName);
    if (existsSync(pkgDir)) {
      const hit = visit(pkgDir);
      if (hit !== undefined) return hit;
    }
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

function hasInstalledPackage(startDir: string, pkgName: string): boolean {
  return (
    walkAncestorNodeModules(startDir, pkgName, (pkgDir) =>
      readPackageJson(pkgDir) !== undefined ||
      resolvePackageEntryFile(pkgDir, ".") !== undefined ||
      resolvePackageTypesEntryFile(pkgDir, ".") !== undefined
        ? true
        : undefined,
    ) === true
  );
}

/**
 * Resolves an external bare package specifier (`spec`) from `fromDir`.
 * Walks up `node_modules/<pkgName>` first, then falls back to bundled sibling `@triad/*` packages.
 */
export function resolveExternalPackageEntry(
  spec: string,
  fromDir: string,
  kind: "runtime" | "types" = "runtime",
): string | undefined {
  const parsed = parseBarePackageSpecifier(spec);
  if (!parsed) return undefined;
  const { pkgName, subPath } = parsed;

  const installed = walkAncestorNodeModules<string | null>(fromDir, pkgName, (pkgDir) => {
    const hit =
      kind === "types"
        ? resolvePackageTypesEntryFile(pkgDir, subPath)
        : resolvePackageEntryFile(pkgDir, subPath);
    if (hit) return hit;
    return existsSync(join(pkgDir, "package.json")) ? null : undefined;
  });
  if (installed !== undefined) return installed ?? undefined;

  for (const bundled of discoverBundledTriadPackages()) {
    if (bundled.pkgName !== pkgName) continue;
    return kind === "types"
      ? resolvePackageTypesEntryFile(bundled.pkgDir, subPath)
      : resolvePackageEntryFile(bundled.pkgDir, subPath);
  }
  return undefined;
}

/**
 * Dynamically maps every exported subpath of each bundled `@triad/*` sibling package
 * not installed in `node_modules` above `fromDir` to `[typesEntry]`.
 */
export function listBundledTriadTypePaths(fromDir: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const bundled of discoverBundledTriadPackages()) {
    if (hasInstalledPackage(fromDir, bundled.pkgName)) continue;
    for (const subPath of listExportsSubpaths(bundled.pkg.exports)) {
      const specKey =
        subPath === "."
          ? bundled.pkgName
          : `${bundled.pkgName}${subPath.slice(1)}`;
      const entry = resolvePackageTypesEntryFile(bundled.pkgDir, subPath);
      if (entry) out[specKey] = [entry];
    }
  }
  return out;
}

const makeEntryFallbacks = (name: string): readonly string[] => [
  `src/${name}.ts`,
  `dist/${name}.js`,
  `${name}.mjs`,
  `${name}.js`,
  `${name}.ts`,
];
const ROOT_FALLBACKS = makeEntryFallbacks("index");
const CORE_INTERNAL_FALLBACKS = makeEntryFallbacks("internal");
const STD_NODE_FALLBACKS = makeEntryFallbacks("node");

function findInstalledTriadSubpathEntry(
  startDir: string,
  pkgName: "@triad/core" | "@triad/std",
  subpath: string,
  fallbacks: readonly string[],
): string | undefined {
  return walkAncestorNodeModules(startDir, pkgName, (pkgDir) =>
    resolvePackageEntryFile(pkgDir, subpath, fallbacks),
  );
}

/** Resolves project-installed `node_modules/@triad/core` first, falling back to compiler-bundled `@triad/core`. */
export function resolveTriadCoreEntry(fromDir: string): string {
  return findInstalledTriadSubpathEntry(fromDir, "@triad/core", ".", ROOT_FALLBACKS) ?? BUNDLED_CORE_ENTRY;
}

/** Resolves project-installed `node_modules/@triad/core/internal` first, falling back to compiler-bundled `@triad/core/internal`. */
export function resolveTriadCoreInternalEntry(fromDir: string): string {
  return (
    findInstalledTriadSubpathEntry(fromDir, "@triad/core", "./internal", CORE_INTERNAL_FALLBACKS) ??
    BUNDLED_CORE_INTERNAL_ENTRY
  );
}

/** Returns true iff `node_modules/@triad/std` is installed above `startDir`. */
export function hasInstalledTriadStd(startDir: string): boolean {
  return findInstalledTriadSubpathEntry(startDir, "@triad/std", ".", ROOT_FALLBACKS) !== undefined;
}

/** Resolves project-installed `node_modules/@triad/std` first, falling back to compiler-bundled `@triad/std`. */
export function resolveTriadStdEntry(fromDir: string): string {
  return findInstalledTriadSubpathEntry(fromDir, "@triad/std", ".", ROOT_FALLBACKS) ?? BUNDLED_STD_ENTRY;
}

/** Resolves project-installed `node_modules/@triad/std/node` first, falling back to compiler-bundled `@triad/std/node`. */
export function resolveTriadStdNodeEntry(fromDir: string): string {
  return (
    findInstalledTriadSubpathEntry(fromDir, "@triad/std", "./node", STD_NODE_FALLBACKS) ??
    BUNDLED_STD_NODE_ENTRY
  );
}
