// Node ESM package.json exports resolution, bundled @triad/* workspace discovery,
// and cached strict/rt directive scanning.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { safeRealpath } from "./build-cache.ts";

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
const MAX_DIRECTIVE_CACHE = 4096;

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

const isNonDtsTsPath = (p: string): boolean => {
  const base = basename(p);
  const lower = base.toLowerCase();
  return base.length > 3 && base.endsWith(".ts") && !lower.endsWith(".d.ts");
};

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
  const putCache = (key: string, val: boolean): void => {
    if (!cache.has(key) && cache.size >= MAX_CORE_PATH_CACHE) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, val);
  };
  if (real !== filePath) {
    const realCached = cache.get(real);
    if (realCached !== undefined) {
      putCache(filePath, realCached);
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
  putCache(real, found);
  if (filePath !== real) putCache(filePath, found);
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
        const legacyTypes =
          typeof pkg.types === "string"
            ? pkg.types
            : typeof pkg.typings === "string"
              ? pkg.typings
              : undefined;
        if (legacyTypes) {
          const absLegacy = resolve(pkgDir, legacyTypes);
          if (isExistingFile(absLegacy) && isTsOrDtsPath(absLegacy)) {
            return safeRealpath(absLegacy);
          }
        }
      }
    }
    return undefined;
  }

  if (subPath === ".") {
    const legacyTypes =
      typeof pkg?.types === "string"
        ? pkg.types
        : typeof pkg?.typings === "string"
          ? pkg.typings
          : undefined;
    if (legacyTypes) {
      const absLegacy = resolve(pkgDir, legacyTypes);
      if (isExistingFile(absLegacy) && isTsOrDtsPath(absLegacy)) {
        return safeRealpath(absLegacy);
      }
    }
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

function hasInstalledPackage(startDir: string, pkgName: string): boolean {
  let cur = resolve(startDir);
  while (true) {
    const pkgDir = join(cur, "node_modules", pkgName);
    if (existsSync(pkgDir)) {
      if (readPackageJson(pkgDir) !== undefined) return true;
      if (
        resolvePackageEntryFile(pkgDir, ".") !== undefined ||
        resolvePackageTypesEntryFile(pkgDir, ".") !== undefined
      ) {
        return true;
      }
    }
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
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

  let cur = resolve(fromDir);
  while (true) {
    const pkgDir = join(cur, "node_modules", pkgName);
    if (existsSync(pkgDir)) {
      const hit =
        kind === "types"
          ? resolvePackageTypesEntryFile(pkgDir, subPath)
          : resolvePackageEntryFile(pkgDir, subPath);
      if (hit) return hit;
      if (existsSync(join(pkgDir, "package.json"))) return undefined;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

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

// ---- Lexical/directive statement scanner for `tsFileContainsStrictOrRtDirective` ----

type ScanTok =
  | { readonly kind: "string"; readonly value: string; readonly hadNewlineBefore: boolean }
  | { readonly kind: "ident"; readonly value: string; readonly hadNewlineBefore: boolean }
  | { readonly kind: "number"; readonly hadNewlineBefore: boolean }
  | { readonly kind: "tpl-head"; readonly hadNewlineBefore: boolean }
  | { readonly kind: "tpl-nosub"; readonly hadNewlineBefore: boolean }
  | { readonly kind: "tpl-tail"; readonly hadNewlineBefore: boolean }
  | { readonly kind: "regex"; readonly hadNewlineBefore: boolean }
  | { readonly kind: "punct"; readonly value: string; readonly hadNewlineBefore: boolean };

const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "delete",
  "void",
  "typeof",
  "in",
  "instanceof",
  "new",
  "of",
  "await",
  "yield",
  "else",
  "do",
  "export",
  "default",
]);

const NON_DIRECTIVE_CONTINUATION_PUNCTS = new Set([
  ":",
  ",",
  ".",
  "?.",
  "?",
  "=",
  "+=",
  "-=",
  "*=",
  "**=",
  "/=",
  "%=",
  "<<=",
  ">>=",
  ">>>=",
  "&=",
  "|=",
  "^=",
  "&&=",
  "||=",
  "??=",
  "+",
  "-",
  "*",
  "**",
  "/",
  "%",
  "==",
  "===",
  "!=",
  "!==",
  "<",
  "<=",
  ">",
  ">=",
  "&&",
  "||",
  "??",
  "&",
  "|",
  "^",
  "<<",
  ">>",
  ">>>",
  "(",
  "[",
  "++",
  "--",
]);

const NON_DIRECTIVE_CONTINUATION_KEYWORDS = new Set(["as", "satisfies", "in", "instanceof"]);
const NON_BLOCK_BRACE_KEYWORDS = new Set(["class", "enum", "interface", "switch", "namespace", "module"]);

function isIdentStartCode(c: number): boolean {
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 ||
    c === 36 ||
    c >= 128
  );
}

function isIdentPartCode(c: number): boolean {
  return isIdentStartCode(c) || (c >= 48 && c <= 57);
}

function isNewlineCode(c: number): boolean {
  return c === 10 || c === 13 || c === 0x2028 || c === 0x2029;
}

function decodeStringLiteral(src: string, quote: number, startIdx: number): { value: string; nextIdx: number } {
  let i = startIdx;
  let out = "";
  let chunkStart = i;
  while (i < src.length) {
    const c = src.charCodeAt(i);
    if (c === quote) {
      out += src.slice(chunkStart, i);
      return { value: out, nextIdx: i + 1 };
    }
    if (c === 92) {
      out += src.slice(chunkStart, i);
      i++;
      if (i >= src.length) break;
      const esc = src.charCodeAt(i++);
      if (esc === 110) out += "\n";
      else if (esc === 114) out += "\r";
      else if (esc === 116) out += "\t";
      else if (esc === 98) out += "\b";
      else if (esc === 102) out += "\f";
      else if (esc === 118) out += "\v";
      else if (esc === 48 && (i >= src.length || src.charCodeAt(i) < 48 || src.charCodeAt(i) > 57)) out += "\0";
      else if (esc === 120 && i + 2 <= src.length) {
        const hex = Number.parseInt(src.slice(i, i + 2), 16);
        if (!Number.isNaN(hex)) {
          out += String.fromCharCode(hex);
          i += 2;
        }
      } else if (esc === 117) {
        if (src.charCodeAt(i) === 123) {
          const endBrace = src.indexOf("}", i + 1);
          if (endBrace > i + 1) {
            const cp = Number.parseInt(src.slice(i + 1, endBrace), 16);
            if (!Number.isNaN(cp) && cp <= 0x10ffff) out += String.fromCodePoint(cp);
            i = endBrace + 1;
          }
        } else if (i + 4 <= src.length) {
          const hex = Number.parseInt(src.slice(i, i + 4), 16);
          if (!Number.isNaN(hex)) {
            out += String.fromCharCode(hex);
            i += 4;
          }
        }
      } else if (esc === 13) {
        if (src.charCodeAt(i) === 10) i++;
      } else if (esc === 10 || esc === 0x2028 || esc === 0x2029) {
        // line continuation
      } else {
        out += String.fromCharCode(esc);
      }
      chunkStart = i;
      continue;
    }
    if (c === 10 || c === 13) break;
    i++;
  }
  out += src.slice(chunkStart, i);
  return { value: out, nextIdx: i };
}

function tokenizeTsDirectives(src: string): ScanTok[] {
  const tokens: ScanTok[] = [];
  const tplBraceStack: number[] = [];
  let braceDepth = 0;
  let canRegex = true;
  let i = 0;

  if (src.startsWith("#!")) {
    const nl = src.indexOf("\n");
    i = nl < 0 ? src.length : nl;
  }

  const scanTemplateChunk = (start: number, hadNewlineBefore: boolean): number => {
    let j = start;
    while (j < src.length) {
      const c = src.charCodeAt(j);
      if (c === 92) {
        j += 2;
        continue;
      }
      if (c === 96) {
        tokens.push({ kind: start > 0 && src.charCodeAt(start - 1) === 125 ? "tpl-tail" : "tpl-nosub", hadNewlineBefore });
        canRegex = false;
        return j + 1;
      }
      if (c === 36 && src.charCodeAt(j + 1) === 123) {
        tokens.push({ kind: "tpl-head", hadNewlineBefore });
        tplBraceStack.push(braceDepth);
        braceDepth++;
        canRegex = true;
        return j + 2;
      }
      j++;
    }
    tokens.push({ kind: "tpl-nosub", hadNewlineBefore });
    canRegex = false;
    return j;
  };

  while (i < src.length) {
    let hadNewlineBefore = false;
    while (i < src.length) {
      const c = src.charCodeAt(i);
      if (isNewlineCode(c)) {
        hadNewlineBefore = true;
        i++;
        continue;
      }
      if (c === 32 || c === 9 || c === 11 || c === 12 || c === 0xfeff || c === 0xa0) {
        i++;
        continue;
      }
      if (c === 47 && src.charCodeAt(i + 1) === 47) {
        i += 2;
        while (i < src.length && !isNewlineCode(src.charCodeAt(i))) i++;
        continue;
      }
      if (c === 47 && src.charCodeAt(i + 1) === 42) {
        i += 2;
        while (i < src.length) {
          const mc = src.charCodeAt(i);
          if (isNewlineCode(mc)) hadNewlineBefore = true;
          if (mc === 42 && src.charCodeAt(i + 1) === 47) {
            i += 2;
            break;
          }
          i++;
        }
        continue;
      }
      break;
    }
    if (i >= src.length) break;

    const c = src.charCodeAt(i);

    if (c === 34 || c === 39) {
      const dec = decodeStringLiteral(src, c, i + 1);
      tokens.push({ kind: "string", value: dec.value, hadNewlineBefore });
      i = dec.nextIdx;
      canRegex = false;
      continue;
    }

    if (c === 96) {
      i = scanTemplateChunk(i + 1, hadNewlineBefore);
      continue;
    }

    if (c === 125 && tplBraceStack.length > 0 && tplBraceStack[tplBraceStack.length - 1] === braceDepth - 1) {
      tplBraceStack.pop();
      braceDepth--;
      i = scanTemplateChunk(i + 1, hadNewlineBefore);
      continue;
    }

    if (c === 47 && canRegex) {
      i++;
      let inClass = false;
      while (i < src.length) {
        const rc = src.charCodeAt(i);
        if (rc === 92) {
          i += 2;
          continue;
        }
        if (rc === 91) inClass = true;
        else if (rc === 93) inClass = false;
        else if (rc === 47 && !inClass) {
          i++;
          break;
        } else if (isNewlineCode(rc)) {
          break;
        }
        i++;
      }
      while (i < src.length && isIdentPartCode(src.charCodeAt(i))) i++;
      tokens.push({ kind: "regex", hadNewlineBefore });
      canRegex = false;
      continue;
    }

    if ((c >= 48 && c <= 57) || (c === 46 && src.charCodeAt(i + 1) >= 48 && src.charCodeAt(i + 1) <= 57)) {
      i++;
      while (i < src.length) {
        const nc = src.charCodeAt(i);
        if (isIdentPartCode(nc) || nc === 46 || ((nc === 43 || nc === 45) && (src.charCodeAt(i - 1) === 101 || src.charCodeAt(i - 1) === 69))) {
          i++;
        } else {
          break;
        }
      }
      tokens.push({ kind: "number", hadNewlineBefore });
      canRegex = false;
      continue;
    }

    if (isIdentStartCode(c)) {
      const start = i++;
      while (i < src.length && isIdentPartCode(src.charCodeAt(i))) i++;
      const value = src.slice(start, i);
      tokens.push({ kind: "ident", value, hadNewlineBefore });
      canRegex = REGEX_PREFIX_KEYWORDS.has(value);
      continue;
    }

    // Multi-char punctuation
    let matched: string | undefined;
    for (const op of [
      ">>>=",
      "===",
      "!==",
      ">>>",
      "<<=",
      ">>=",
      "**=",
      "&&=",
      "||=",
      "??=",
      "...",
      "=>",
      "++",
      "--",
      "?.",
      "??",
      "&&",
      "||",
      "==",
      "!=",
      "<=",
      ">=",
      "<<",
      ">>",
      "**",
      "+=",
      "-=",
      "*=",
      "/=",
      "%=",
      "&=",
      "|=",
      "^=",
    ]) {
      if (src.startsWith(op, i)) {
        matched = op;
        break;
      }
    }
    const punct = matched ?? src[i]!;
    i += punct.length;
    if (punct === "{") braceDepth++;
    else if (punct === "}" && braceDepth > 0) braceDepth--;
    tokens.push({ kind: "punct", value: punct, hadNewlineBefore });
    canRegex = punct !== ")" && punct !== "]" && punct !== "++" && punct !== "--";
  }

  return tokens;
}

function isDirectiveStatementEnd(next: ScanTok | undefined): boolean {
  if (!next) return true;
  if (next.kind === "punct" && (next.value === ";" || next.value === "}")) return true;
  if (!next.hadNewlineBefore) return false;
  if (next.kind === "punct") return !NON_DIRECTIVE_CONTINUATION_PUNCTS.has(next.value);
  if (next.kind === "ident") return !NON_DIRECTIVE_CONTINUATION_KEYWORDS.has(next.value);
  if (next.kind === "tpl-head" || next.kind === "tpl-nosub") return false;
  return true;
}

function hasStrictOrRtDirectiveStatement(text: string): boolean {
  if (!text.includes("use rt") && !text.includes("use owned")) return false;
  const tokens = tokenizeTsDirectives(text);
  let parenDepth = 0;
  let bracketDepth = 0;
  let pendingNonBlockBrace = false;
  const scopes: {
    readonly isDirectiveScope: boolean;
    readonly baseParen: number;
    readonly baseBracket: number;
    prologue: boolean;
  }[] = [{ isDirectiveScope: true, baseParen: 0, baseBracket: 0, prologue: true }];

  for (let idx = 0; idx < tokens.length; idx++) {
    const tok = tokens[idx]!;
    const top = scopes[scopes.length - 1]!;

    if (tok.kind === "punct") {
      if (tok.value === "(") {
        top.prologue = false;
        parenDepth++;
        continue;
      }
      if (tok.value === ")") {
        if (parenDepth > 0) parenDepth--;
        continue;
      }
      if (tok.value === "[") {
        top.prologue = false;
        bracketDepth++;
        continue;
      }
      if (tok.value === "]") {
        if (bracketDepth > 0) bracketDepth--;
        continue;
      }
      if (tok.value === "{") {
        top.prologue = false;
        const isDirectiveScope = !pendingNonBlockBrace;
        pendingNonBlockBrace = false;
        scopes.push({
          isDirectiveScope,
          baseParen: parenDepth,
          baseBracket: bracketDepth,
          prologue: isDirectiveScope,
        });
        continue;
      }
      if (tok.value === "}") {
        if (scopes.length > 1) scopes.pop();
        continue;
      }
      if (tok.value === ";") {
        if (parenDepth === top.baseParen && bracketDepth === top.baseBracket) {
          pendingNonBlockBrace = false;
        }
        continue;
      }
      top.prologue = false;
      continue;
    }

    if (tok.kind === "tpl-head") {
      top.prologue = false;
      scopes.push({
        isDirectiveScope: false,
        baseParen: parenDepth,
        baseBracket: bracketDepth,
        prologue: false,
      });
      continue;
    }

    if (tok.kind === "tpl-tail") {
      if (scopes.length > 1) scopes.pop();
      continue;
    }

    if (
      tok.kind === "string" &&
      top.isDirectiveScope &&
      top.prologue &&
      parenDepth === top.baseParen &&
      bracketDepth === top.baseBracket
    ) {
      const next = tokens[idx + 1];
      if (isDirectiveStatementEnd(next)) {
        if (tok.value === "use rt" || tok.value === "use owned") {
          return true;
        }
        if (next?.kind === "punct" && next.value === ";") {
          idx++;
        }
        continue;
      }
      top.prologue = false;
      continue;
    }

    if (tok.kind === "ident" && NON_BLOCK_BRACE_KEYWORDS.has(tok.value)) {
      pendingNonBlockBrace = true;
    }
    top.prologue = false;
  }

  return false;
}

const directiveCorePathCache = new Map<string, boolean>();
const directiveResultCache = new Map<
  string,
  { readonly mtimeMs: number; readonly size: number; readonly result: boolean }
>();

/**
 * Returns true iff `absPath` is a non-`.d.ts` `.ts` file (excluding `@triad/core*`) containing
 * a top-level or function/method-body `"use rt"` or `"use owned"` directive statement.
 * Cached by `(realpath, mtimeMs, size)`.
 */
export function tsFileContainsStrictOrRtDirective(absPath: string): boolean {
  if (!isNonDtsTsPath(absPath)) return false;
  const real = safeRealpath(absPath);
  if (checkIsTriadCorePath(real, directiveCorePathCache)) return false;
  let st: import("node:fs").Stats;
  try {
    st = statSync(real);
  } catch {
    return false;
  }
  if (!st.isFile()) return false;
  const cached = directiveResultCache.get(real);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.result;
  }
  let text: string;
  try {
    text = readFileSync(real, "utf8");
  } catch {
    return false;
  }
  const result = hasStrictOrRtDirectiveStatement(text);
  if (directiveResultCache.size >= MAX_DIRECTIVE_CACHE) {
    const oldest = directiveResultCache.keys().next().value;
    if (oldest !== undefined) directiveResultCache.delete(oldest);
  }
  directiveResultCache.set(real, { mtimeMs: st.mtimeMs, size: st.size, result });
  return result;
}
