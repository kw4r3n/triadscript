// Node ESM package.json exports resolution and @triad/core entrypoint discovery.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { safeRealpath } from "./build-cache.ts";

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

/** Checks whether `filePath` belongs to bundled or installed `@triad/core`, caching normalized paths. */
export function checkIsTriadCorePath(filePath: string, cache: Map<string, boolean>): boolean {
  const real = safeRealpath(filePath);
  const cached = cache.get(real);
  if (cached !== undefined) return cached;
  let found = false;
  if (real === BUNDLED_CORE_ENTRY || real === BUNDLED_CORE_INTERNAL_ENTRY) {
    found = true;
  } else {
    let cur = dirname(real);
    while (true) {
      const pkgPath = join(cur, "package.json");
      if (existsSync(pkgPath)) {
        try {
          const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: unknown };
          found = parsed.name === "@triad/core";
        } catch {
          found = false;
        }
        break;
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  if (cache.size >= MAX_CORE_PATH_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(real, found);
  return found;
}

const ESM_EXPORT_CONDITIONS = new Set(["node", "import", "default"]);

function resolveConditionEntry(entry: unknown): string | null | undefined {
  if (entry === null) return null;
  if (typeof entry === "string") return entry;
  if (Array.isArray(entry)) {
    for (const item of entry) {
      const hit = resolveConditionEntry(item);
      if (typeof hit === "string") return hit;
    }
    return undefined;
  }
  if (entry && typeof entry === "object") {
    const obj = entry as Record<string, unknown>;
    // Follow Node ESM condition priority: first matching condition in package.json declaration order.
    for (const key of Object.keys(obj)) {
      if (!ESM_EXPORT_CONDITIONS.has(key)) continue;
      const hit = resolveConditionEntry(obj[key]);
      if (hit !== undefined) return hit;
    }
  }
  return undefined;
}

/** Resolves a package.json `exports` field for `subPath` (e.g. `"."` or `"./math"`), supporting conditions, arrays, `null`, and `*` wildcards. */
function resolvePackageExportsTarget(exportsField: unknown, subPath: string): string | undefined {
  if (exportsField === null || exportsField === undefined) return undefined;
  if (typeof exportsField === "string") return subPath === "." ? exportsField : undefined;
  if (Array.isArray(exportsField)) {
    if (subPath !== ".") return undefined;
    const hit = resolveConditionEntry(exportsField);
    return typeof hit === "string" ? hit : undefined;
  }
  if (typeof exportsField !== "object") return undefined;

  const obj = exportsField as Record<string, unknown>;
  const keys = Object.keys(obj);
  const isSubpathMap = keys.some((k) => k.startsWith("."));

  if (!isSubpathMap) {
    if (subPath !== ".") return undefined;
    const hit = resolveConditionEntry(obj);
    return typeof hit === "string" ? hit : undefined;
  }

  if (subPath in obj && !subPath.includes("*")) {
    const hit = resolveConditionEntry(obj[subPath]);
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
    const rawTarget = resolveConditionEntry(obj[bestKey]);
    if (typeof rawTarget === "string") {
      return rawTarget.replaceAll("*", bestMatch);
    }
  }
  return undefined;
}

const isExistingFile = (p: string): boolean => existsSync(p) && statSync(p).isFile();

/**
 * Resolves a package entry file inside `pkgDir` for `subPath` (default `"."`).
 * Respects Node ESM `exports` encapsulation: when `pkg.exports` is defined, never falls back to `module`/`main`.
 */
export function resolvePackageEntryFile(
  pkgDir: string,
  subPath = ".",
  fallbacks?: readonly string[],
): string | undefined {
  const pkgJsonPath = join(pkgDir, "package.json");
  let pkg: { exports?: unknown; module?: unknown; main?: unknown } | undefined;
  if (existsSync(pkgJsonPath)) {
    try {
      pkg = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
        exports?: unknown;
        module?: unknown;
        main?: unknown;
      };
    } catch {
      pkg = undefined;
    }
  }
  if (pkg && pkg.exports !== undefined) {
    const target = resolvePackageExportsTarget(pkg.exports, subPath);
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

const CORE_ROOT_FALLBACKS = ["src/index.ts", "dist/index.js", "index.mjs", "index.js", "index.ts"];
const CORE_INTERNAL_FALLBACKS = [
  "src/internal.ts",
  "dist/internal.js",
  "internal.mjs",
  "internal.js",
  "internal.ts",
];
const STD_ROOT_FALLBACKS = ["src/index.ts", "dist/index.js", "index.mjs", "index.js", "index.ts"];
const STD_NODE_FALLBACKS = ["src/node.ts", "dist/node.js", "node.mjs", "node.js", "node.ts"];

function findInstalledTriadSubpathEntry(
  startDir: string,
  pkgSubdir: "core" | "std",
  subpath: string,
  fallbacks: readonly string[],
): string | undefined {
  let cur = resolve(startDir);
  while (true) {
    const pkgDir = join(cur, "node_modules", "@triad", pkgSubdir);
    if (existsSync(pkgDir)) {
      const hit = resolvePackageEntryFile(pkgDir, subpath, fallbacks);
      if (hit) return hit;
    }
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

/** Returns true iff `node_modules/@triad/core` is installed above `startDir`. */
export function hasInstalledTriadCore(startDir: string): boolean {
  return findInstalledTriadSubpathEntry(startDir, "core", ".", CORE_ROOT_FALLBACKS) !== undefined;
}

/** Resolves project-installed `node_modules/@triad/core` first, falling back to compiler-bundled `@triad/core`. */
export function resolveTriadCoreEntry(fromDir: string): string {
  return findInstalledTriadSubpathEntry(fromDir, "core", ".", CORE_ROOT_FALLBACKS) ?? BUNDLED_CORE_ENTRY;
}

/** Resolves project-installed `node_modules/@triad/core/internal` first, falling back to compiler-bundled `@triad/core/internal`. */
export function resolveTriadCoreInternalEntry(fromDir: string): string {
  return (
    findInstalledTriadSubpathEntry(fromDir, "core", "./internal", CORE_INTERNAL_FALLBACKS) ??
    BUNDLED_CORE_INTERNAL_ENTRY
  );
}

/** Returns true iff `node_modules/@triad/std` is installed above `startDir`. */
export function hasInstalledTriadStd(startDir: string): boolean {
  return findInstalledTriadSubpathEntry(startDir, "std", ".", STD_ROOT_FALLBACKS) !== undefined;
}

/** Resolves project-installed `node_modules/@triad/std` first, falling back to compiler-bundled `@triad/std`. */
export function resolveTriadStdEntry(fromDir: string): string {
  return findInstalledTriadSubpathEntry(fromDir, "std", ".", STD_ROOT_FALLBACKS) ?? BUNDLED_STD_ENTRY;
}

/** Resolves project-installed `node_modules/@triad/std/node` first, falling back to compiler-bundled `@triad/std/node`. */
export function resolveTriadStdNodeEntry(fromDir: string): string {
  return (
    findInstalledTriadSubpathEntry(fromDir, "std", "./node", STD_NODE_FALLBACKS) ??
    BUNDLED_STD_NODE_ENTRY
  );
}
