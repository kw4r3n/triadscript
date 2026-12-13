import {
  WalkKind,
  type FsEntryKind,
  type IoError,
  type WalkColumns,
  type WalkEntry,
  type WalkOptions,
} from "./types.ts";
import { encodeUtf8 } from "./utf8.ts";

const IS_WIN32 =
  (globalThis as { readonly process?: { readonly platform?: string } }).process?.platform === "win32";

function normalizeIgnorePath(raw: string): string {
  const s = IS_WIN32 ? raw.replaceAll("\\", "/") : raw;
  let end = s.length;
  while (end > 1 && s.charCodeAt(end - 1) === 47) end -= 1;
  return end === s.length ? s : s.slice(0, end);
}

function globPatternToRegex(pat: string): string {
  let re = "";
  for (let i = 0; i < pat.length; i += 1) {
    const ch = pat[i]!;
    if (ch === "*") {
      if (pat[i + 1] === "*") {
        while (i + 1 < pat.length && pat[i + 1] === "*") i += 1;
        re += ".*";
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

  const re = globRes.length > 0 ? new RegExp(`^(?:${globRes.join("|")})$`, "us") : undefined;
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
    const norm = IS_WIN32 && path.includes("\\") ? path.replaceAll("\\", "/") : path;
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
  if (opts?.ignore !== undefined) {
    for (let i = 0; i < opts.ignore.length; i += 1) {
      const pat = opts.ignore[i];
      if (typeof pat !== "string" || pat.includes("\0")) {
        return {
          code: "EINVAL",
          message: "Fs.walk: ignore patterns must be strings without NUL bytes",
        };
      }
    }
  }
  return undefined;
}

const KIND_CODE_MAP: Readonly<Record<FsEntryKind, number>> = {
  file: WalkKind.File,
  dir: WalkKind.Dir,
  symlink: WalkKind.Symlink,
  other: WalkKind.Other,
};

/** Packs materialized `WalkEntry[]` into columnar `WalkColumns` typed arrays. */
export function packWalkEntriesToColumns(
  entries: readonly WalkEntry[],
  opts: WalkOptions | undefined,
): WalkColumns {
  const count = entries.length;
  const includeStat = opts?.includeStat === true;
  const readLinks = opts?.readLinks === true;

  const encodedPaths = new Array<Uint8Array<ArrayBuffer>>(count);
  let pathsBytes = 0;
  let linkCount = 0;
  let linksBytes = 0;
  const encodedLinks = readLinks ? new Array<Uint8Array<ArrayBuffer> | undefined>(count) : undefined;

  for (let i = 0; i < count; i += 1) {
    const e = entries[i]!;
    const pEnc = encodeUtf8(e.path);
    encodedPaths[i] = pEnc;
    pathsBytes += pEnc.length + 1;
    if (encodedLinks !== undefined && e.linkTarget !== undefined) {
      const lEnc = encodeUtf8(e.linkTarget);
      encodedLinks[i] = lEnc;
      linksBytes += lEnc.length + 1;
      linkCount += 1;
    }
  }

  const pathsBuf = new Uint8Array(pathsBytes);
  const kinds = new Uint8Array(count);
  const sizes = includeStat ? new BigInt64Array(count) : undefined;
  const mtimesMs = includeStat ? new Float64Array(count) : undefined;
  const metas = includeStat ? new Uint32Array(count * 3) : undefined;
  const linkFlags = readLinks ? new Uint8Array(count) : undefined;
  const linksBuf = readLinks ? new Uint8Array(linksBytes) : undefined;

  let pathOff = 0;
  let linkOff = 0;
  for (let i = 0; i < count; i += 1) {
    const e = entries[i]!;
    const pEnc = encodedPaths[i]!;
    pathsBuf.set(pEnc, pathOff);
    pathOff += pEnc.length;
    pathsBuf[pathOff] = 0;
    pathOff += 1;

    kinds[i] = KIND_CODE_MAP[e.kind];

    if (sizes !== undefined && mtimesMs !== undefined && metas !== undefined) {
      const st = e.stat;
      sizes[i] = st?.size ?? 0n;
      mtimesMs[i] = st?.mtimeMs ?? 0;
      const mOff = i * 3;
      metas[mOff] = st?.mode ?? 0;
      metas[mOff + 1] = st?.uid ?? 0;
      metas[mOff + 2] = st?.gid ?? 0;
    }

    if (linkFlags !== undefined && linksBuf !== undefined && encodedLinks !== undefined) {
      const lEnc = encodedLinks[i];
      if (lEnc !== undefined) {
        linkFlags[i] = 1;
        linksBuf.set(lEnc, linkOff);
        linkOff += lEnc.length;
        linksBuf[linkOff] = 0;
        linkOff += 1;
      }
    }
  }

  return {
    count,
    linkCount,
    pathsBuf,
    kinds,
    ...(sizes !== undefined && mtimesMs !== undefined && metas !== undefined
      ? { sizes, mtimesMs, metas }
      : {}),
    ...(linkFlags !== undefined && linksBuf !== undefined ? { linkFlags, linksBuf } : {}),
  };
}
