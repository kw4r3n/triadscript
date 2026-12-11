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

/** Compiles `WalkOptions.ignore` exact paths + globs into a fast pruning predicate, or `undefined` when empty. */
export function compileIgnoreMatcher(
  patterns: readonly string[] | undefined,
): ((path: string) => boolean) | undefined {
  if (!patterns || patterns.length === 0) return undefined;
  const exact = new Set<string>();
  const globRes: string[] = [];
  for (let i = 0; i < patterns.length; i += 1) {
    const p = normalizeIgnorePath(patterns[i]!);
    if (p.length === 0) continue;
    if (p.includes("*") || p.includes("?")) {
      globRes.push(globPatternToRegex(p));
    } else {
      exact.add(p);
    }
  }
  const re = globRes.length > 0 ? new RegExp(`^(?:${globRes.join("|")})$`) : undefined;
  if (exact.size === 0 && !re) return undefined;
  return (path: string): boolean => {
    const norm = path.includes("\\") ? path.replaceAll("\\", "/") : path;
    return exact.has(norm) || (re !== undefined && re.test(norm));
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
