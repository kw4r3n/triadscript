import type { IoError, WalkOptions } from "./types.ts";

function normalizeIgnorePath(raw: string): string {
  const s = raw.replaceAll("\\", "/");
  return s.length > 1 && s.endsWith("/") ? s.slice(0, -1) : s;
}

function globPatternToRegex(pat: string): string {
  let re = "";
  for (let i = 0; i < pat.length; i += 1) {
    const ch = pat[i]!;
    if (ch === "*") {
      if (pat[i + 1] === "*") {
        re += ".*";
        i += 1;
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  return re;
}

function hasWildcard(s: string): boolean {
  return s.includes("*") || s.includes("?");
}

/** Compiles `WalkOptions.ignore` exact paths + globs into a fast pruning predicate, or `undefined` when empty. */
export function compileIgnoreMatcher(
  patterns: readonly string[] | undefined,
): ((path: string, baseName?: string) => boolean) | undefined {
  if (!patterns || patterns.length === 0) return undefined;
  const exact = new Set<string>();
  const prefixes: string[] = [];
  const leafSegments = new Set<string>();
  const midSegments: string[] = [];
  const globRes: string[] = [];

  for (let i = 0; i < patterns.length; i += 1) {
    const p = normalizeIgnorePath(patterns[i]!);
    if (p.length === 0) continue;
    if (!hasWildcard(p)) {
      exact.add(p);
    } else if (p.length > 3 && p.endsWith("/**") && !hasWildcard(p.slice(0, -3))) {
      prefixes.push(p.slice(0, -3));
    } else if (p.length > 3 && p.startsWith("**/") && !p.slice(3).includes("/") && !hasWildcard(p.slice(3))) {
      leafSegments.add(p.slice(3));
    } else if (
      p.length > 6 &&
      p.startsWith("**/") &&
      p.endsWith("/**") &&
      !p.slice(3, -3).includes("/") &&
      !hasWildcard(p.slice(3, -3))
    ) {
      midSegments.push(`/${p.slice(3, -3)}/`);
    } else {
      globRes.push(globPatternToRegex(p));
    }
  }

  const re = globRes.length > 0 ? new RegExp(`^(?:${globRes.join("|")})$`) : undefined;
  if (
    exact.size === 0 &&
    prefixes.length === 0 &&
    leafSegments.size === 0 &&
    midSegments.length === 0 &&
    !re
  ) {
    return undefined;
  }

  return (path: string, baseName?: string): boolean => {
    const norm = path.includes("\\") ? path.replaceAll("\\", "/") : path;
    if (exact.has(norm)) return true;
    if (leafSegments.size > 0) {
      if (baseName !== undefined) {
        if (norm.includes("/") && leafSegments.has(baseName)) return true;
      } else {
        const lastSlash = norm.lastIndexOf("/");
        if (lastSlash >= 0 && leafSegments.has(norm.slice(lastSlash + 1))) return true;
      }
    }
    for (let i = 0; i < prefixes.length; i += 1) {
      const pr = prefixes[i]!;
      if (norm.length > pr.length && norm.charCodeAt(pr.length) === 47 && norm.startsWith(pr)) {
        return true;
      }
    }
    for (let i = 0; i < midSegments.length; i += 1) {
      if (norm.includes(midSegments[i]!)) return true;
    }
    return re !== undefined && re.test(norm);
  };
}

/** Validates shared `Fs.walk` options at the boundary. */
export function validateWalkOptions(opts: WalkOptions | undefined): IoError | undefined {
  if (opts?.maxDepth !== undefined) {
    if (!Number.isInteger(opts.maxDepth) || opts.maxDepth < 0) {
      return {
        code: "EINVAL",
        message: `Fs.walk: maxDepth must be a non-negative integer, got ${opts.maxDepth}`,
      };
    }
  }
  return undefined;
}
