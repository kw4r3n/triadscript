// P4 C header verification (`headercheck`): probes every referenced `declare module "c:<pkg>:<header>"`
// (functions, constants, CStructs — merged across `*.c.d.ts` files) and every `Ptr.sizeOf<CType<"...">>()`
// against the real C header via `pkg-config` + `cc -std=gnu11 -fsyntax-only` `_Static_assert`s.
// Diagnostics (`E2009`) are anchored precisely to each offending `*.c.d.ts` declaration or call site.
import { execFileSync } from "node:child_process";
import { rangeOfNode } from "./ast-utils.ts";
import {
  NativeBuildError,
  TOOLCHAIN_SPAWN_ERRNOS,
  cacheSet,
  clearToolVersionCache,
  fingerprintCIncludes,
  getToolVersionFingerprint,
  splitShellFlags,
} from "./build-cache.ts";
import {
  C_IDENT,
  TWO_TOKEN_CFLAGS,
  ccCommand,
  cDecl,
  cTypeOf,
  isCAbiParamType,
  isCAbiReturnType,
  isCStructFieldType,
  isValidCHeader,
  isValidPkgName,
  pkgConfigEnvKey,
  sanitizeCflags,
  type CDeclRegistry,
  type MergedCSpec,
} from "./cdecl.ts";
import type { Diagnostic } from "./diagnostics.ts";
import { INT_RANGES } from "./strict-types.ts";
import type { Node, SourceFile } from "./ts-host.ts";

interface ProbeRes {
  readonly ok: boolean;
  readonly stderr: string;
}

const I64_MIN = -9223372036854775808n;
const MAX_PKG_CACHE = 256;
const MAX_PROBE_CACHE = 512;
const pkgKnown = new Map<string, boolean>();
const pkgFlags = new Map<string, readonly string[]>();
const probeCache = new Map<string, ProbeRes>();

function cacheTouch<V>(cache: Map<string, V>, key: string): V | undefined {
  const val = cache.get(key);
  if (val !== undefined) {
    cache.delete(key);
    cache.set(key, val);
  }
  return val;
}

/** Bounded-LRU cached `pkg-config` runner keyed by `PKG_CONFIG_*` env vars + package name. */
export function cachedPkgConfigQuery<T>(
  cache: Map<string, T>,
  pkg: string,
  fallback: T,
  args: readonly string[],
  parse: (stdout: string) => T,
): T {
  if (!isValidPkgName(pkg)) return fallback;
  const k = pkgConfigEnvKey(pkg);
  const hit = cacheTouch(cache, k);
  if (hit !== undefined) return hit;
  let val: T;
  try {
    const out = execFileSync("pkg-config", [...args, "--", pkg], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    val = parse(out);
  } catch {
    val = fallback;
  }
  cacheSet(cache, MAX_PKG_CACHE, k, val);
  return val;
}

/** Checks if `pkg-config` knows package `pkg` (cached with `PKG_CONFIG_*` env vars in the key). */
export function pkgConfigExists(pkg: string): boolean {
  return cachedPkgConfigQuery(pkgKnown, pkg, false, ["--exists"], () => true);
}

/** Fetches sanitized `--cflags` for `pkg-config` package `pkg` (cached with `PKG_CONFIG_*` env vars). */
export function pkgConfigCflags(pkg: string): readonly string[] {
  return cachedPkgConfigQuery(pkgFlags, pkg, [], ["--cflags"], (out) =>
    sanitizeCflags(splitShellFlags(out)),
  );
}

const cacheClearers: (() => void)[] = [];

/** Registers a module-local cache clearer to be invoked by `clearHeaderCheckCache()`. */
export function registerHeaderCheckCacheClearer(fn: () => void): void {
  cacheClearers.push(fn);
}

/** Clears process-local pkg-config and cc probe caches (primarily for deterministic tests). */
export function clearHeaderCheckCache(): void {
  pkgKnown.clear();
  pkgFlags.clear();
  probeCache.clear();
  clearToolVersionCache();
  for (const fn of cacheClearers) fn();
}

function probeC(source: string, cflags: readonly string[]): ProbeRes {
  const [cc, ccArgs] = ccCommand();
  const toolVer = getToolVersionFingerprint(cc, ccArgs);
  const hdrFp = fingerprintCIncludes(source, cflags);
  const key = `${cc}\0${ccArgs.join("\0")}\0${toolVer}\0${cflags.join("\0")}\0${hdrFp}\0${source}`;
  let res = cacheTouch(probeCache, key);
  if (res === undefined) {
    try {
      execFileSync(cc, [...ccArgs, "-std=gnu11", ...cflags, "-fsyntax-only", "-x", "c", "-"], {
        input: source,
        stdio: ["pipe", "ignore", "pipe"],
        encoding: "utf8",
        timeout: 60_000,
      });
      res = { ok: true, stderr: "" };
    } catch (e) {
      const err = e as { code?: string; stderr?: string };
      if (err.code && TOOLCHAIN_SPAWN_ERRNOS.has(err.code)) {
        throw new NativeBuildError(
          "toolchain",
          `headercheck: C compiler '${cc}' is unavailable (${err.code})`,
        );
      }
      const raw = String(err.stderr ?? "").trim();
      res = { ok: false, stderr: raw.length > 1500 ? raw.slice(0, 1500) : raw };
    }
    cacheSet(probeCache, MAX_PROBE_CACHE, key, res);
  }
  return res;
}

function firstErrLine(stderr: string): string {
  const lines = stderr
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return lines.find((l) => /\berror:/i.test(l)) ?? lines[0] ?? "";
}

const TRIAD_TYPE_MACROS =
  `#define TRIAD_IS_INT(x) _Generic((x), _Bool: 1, char: 1, signed char: 1, unsigned char: 1, short: 1, unsigned short: 1, int: 1, unsigned int: 1, long: 1, unsigned long: 1, long long: 1, unsigned long long: 1, default: 0)\n` +
  `#define TRIAD_IS_FLT(x) _Generic((x), float: 1, double: 1, long double: 1, default: 0)\n`;

export interface PtrSizeOfSite {
  readonly sf: SourceFile;
  readonly file: string;
  readonly node: Node;
  readonly cname: string;
  /** `"c:..."` module specifiers imported by the caller's `.ts` file. */
  readonly importedCSpecs: readonly string[];
}

function e2009(
  sf: SourceFile,
  file: string,
  node: Node,
  message: string,
  data: Record<string, unknown>,
): Diagnostic {
  return {
    code: "E2009",
    severity: "error",
    message,
    file,
    range: rangeOfNode(sf, node),
    data,
  };
}

interface ProbeItem {
  readonly code: string;
  readonly onFail: (res: ProbeRes) => void;
}

function bisectProbes(
  prelude: string,
  cflags: readonly string[],
  items: readonly ProbeItem[],
  lo: number,
  hi: number,
  knownRes?: ProbeRes,
): void {
  if (lo >= hi) return;
  let res = knownRes;
  if (!res) {
    let body = "";
    for (let i = lo; i < hi; i++) body += items[i]!.code;
    res = probeC(prelude + body, cflags);
  }
  if (res.ok) return;
  if (hi - lo === 1) {
    items[lo]!.onFail(res);
    return;
  }
  const mid = (lo + hi) >> 1;
  bisectProbes(prelude, cflags, items, lo, mid);
  bisectProbes(prelude, cflags, items, mid, hi);
}

function emitHeaderIncludeError(
  anchor0: MergedCSpec["anchors"][number] | undefined,
  merged: MergedCSpec,
  inc: ProbeRes,
  out: Diagnostic[],
): void {
  if (!anchor0) return;
  const hint = firstErrLine(inc.stderr);
  out.push(
    e2009(
      anchor0.sf,
      anchor0.file,
      anchor0.node,
      `The header '${merged.header}' of package '${merged.pkg}' cannot be included${hint ? ` (${hint})` : ""}`,
      { pkg: merged.pkg, header: merged.header, ...(inc.stderr ? { ccStderr: inc.stderr } : {}) },
    ),
  );
}

function buildSpecProbes(merged: MergedCSpec, out: Diagnostic[]): ProbeItem[] {
  const probes: ProbeItem[] = [];
  const pushMismatch = (
    sf: SourceFile,
    file: string,
    node: Node,
    subject: string,
    extra: Record<string, unknown>,
    res: ProbeRes,
  ): void => {
    const hint = firstErrLine(res.stderr);
    out.push(
      e2009(sf, file, node, `${subject} in '${merged.header}'${hint ? ` (${hint})` : ""}`, {
        pkg: merged.pkg,
        header: merged.header,
        ...extra,
        ...(res.stderr ? { ccStderr: res.stderr } : {}),
      }),
    );
  };

  // 1. Declared C functions
  for (const cf of merged.fns.values()) {
    if (!cf.validSignature || cf.params.length === 0 || cf.params[0]?.k !== "ffi") continue;
    const cParams = cf.params.slice(1);
    if (!isCAbiReturnType(cf.ret) || !cParams.every(isCAbiParamType)) continue;
    const ps = cParams.map(cTypeOf);
    const want = cDecl(cf.ret, `(*)(${ps.join(", ") || "void"})`);
    const more = cDecl(cf.ret, `(*)(${[...ps, "struct triad_probe"].join(", ")})`);
    const code =
      `_Static_assert(__builtin_types_compatible_p(__typeof__(&${cf.name}), ${want}), "${cf.name}");\n` +
      `_Static_assert(!__builtin_types_compatible_p(__typeof__(&${cf.name}), ${more}), "${cf.name}");\n`;
    probes.push({
      code,
      onFail: (res) =>
        pushMismatch(
          cf.sf,
          cf.file,
          cf.nameNode,
          `C function '${cf.name}' does not match the declaration`,
          { fn: cf.name, expectedC: want },
          res,
        ),
    });
  }

  // 2. Declared C constants
  for (const cc of merged.consts.values()) {
    if (!cc.validType || (cc.type.k !== "num" && cc.type.k !== "bool")) continue;
    const n = cc.name;
    let code = "";
    if (cc.type.k === "bool") {
      code =
        `_Static_assert(TRIAD_IS_INT(+(${n})), "${n}");\n` +
        `_Static_assert(!__builtin_constant_p(${n}) || ((${n}) == 0 || (${n}) == 1), "${n}");\n`;
    } else if (cc.type.name === "f32" || cc.type.name === "f64") {
      const ct = cc.type.name === "f32" ? "float" : "double";
      const maxExpr = cc.type.name === "f32" ? "FLT_MAX" : "DBL_MAX";
      const notLongDbl = `!__builtin_types_compatible_p(__typeof__(+(${n})), long double)`;
      code =
        `_Static_assert(TRIAD_IS_INT(+(${n})) || TRIAD_IS_FLT(+(${n})), "${n}");\n` +
        `_Static_assert(__builtin_constant_p(${n}) ? (${notLongDbl} && (long double)(${n}) >= -(long double)${maxExpr} && (long double)(${n}) <= (long double)${maxExpr}) : (TRIAD_IS_FLT(+(${n})) && ${notLongDbl} && sizeof(${n}) <= sizeof(${ct})), "${n}");\n`;
    } else {
      const range = INT_RANGES[cc.type.name];
      if (!range) continue;
      const [lo, hi] = range;
      const ct = cTypeOf(cc.type);
      const loC = lo === I64_MIN ? "(-9223372036854775807LL - 1LL)" : `${lo}LL`;
      const hiU = `${hi}ULL`;
      const rangeExpr =
        lo < 0n
          ? `(((__typeof__(+(${n})))-1 < 0) ? ((long long)(${n}) >= ${loC} && (long long)(${n}) <= ${hi}LL) : ((unsigned long long)(${n}) <= ${hiU}))`
          : `(((__typeof__(+(${n})))-1 < 0) ? ((long long)(${n}) >= 0 && (unsigned long long)(${n}) <= ${hiU}) : ((unsigned long long)(${n}) <= ${hiU}))`;
      const extExpr = `(sizeof(${n}) <= sizeof(${ct}) && (((__typeof__(${n}))-1 < 0) == ((${ct})-1 < 0) || (sizeof(${n}) < sizeof(${ct}) && ((${ct})-1 < 0))))`;
      code =
        `_Static_assert(TRIAD_IS_INT(+(${n})), "${n}");\n` +
        `_Static_assert(__builtin_constant_p(${n}) ? (${rangeExpr}) : (${extExpr}), "${n}");\n`;
    }
    probes.push({
      code,
      onFail: (res) =>
        pushMismatch(
          cc.sf,
          cc.file,
          cc.nameNode,
          `C constant '${cc.name}' does not match the declaration`,
          { const: cc.name },
          res,
        ),
    });
  }

  // 3. Declared CStructs
  for (const cs of merged.structs.values()) {
    if (!cs.validLayout || cs.type.k !== "cstruct" || cs.type.fields.length === 0) continue;
    const S = cs.name;
    const lines = [`_Static_assert(sizeof(${S}) > 0 && sizeof(${S}) <= 4294967295ULL, "${S}");`];
    for (const f of cs.type.fields) {
      if (f.type.k === "error" || !isCStructFieldType(f.type)) continue;
      lines.push(`_Static_assert(offsetof(${S}, ${f.name}) < sizeof(${S}), "${S}.${f.name}");`);
      if (f.type.k === "num" && f.type.name !== "f32" && f.type.name !== "f64") {
        const ct = cTypeOf(f.type);
        lines.push(
          `_Static_assert(sizeof(((${S} *)0)->${f.name}) == sizeof(${ct}), "${S}.${f.name}");`,
          `_Static_assert(TRIAD_IS_INT(+(((${S} *)0)->${f.name})), "${S}.${f.name}");`,
          `_Static_assert(((__typeof__(((${S} *)0)->${f.name}))-1 < 0) == ((${ct})-1 < 0), "${S}.${f.name}");`,
        );
      } else {
        lines.push(
          `_Static_assert(__builtin_types_compatible_p(__typeof__(((${S} *)0)->${f.name}), ${cTypeOf(f.type)}), "${S}.${f.name}");`,
        );
      }
    }
    probes.push({
      code: `${lines.join("\n")}\n`,
      onFail: (res) =>
        pushMismatch(
          cs.sf,
          cs.file,
          cs.nameNode,
          `CStruct '${S}' does not match the struct layout`,
          { struct: S },
          res,
        ),
    });
  }

  return probes;
}

function checkMergedSpec(
  merged: MergedCSpec,
  out: Diagnostic[],
): { readonly ok: boolean; readonly header: string; readonly cflags: readonly string[] } {
  if (!merged.validSpec || !isValidCHeader(merged.header)) {
    return { ok: false, header: merged.header, cflags: [] };
  }
  const anchor0 = merged.anchors[0];
  if (!pkgConfigExists(merged.pkg)) {
    if (anchor0) {
      out.push(
        e2009(
          anchor0.sf,
          anchor0.file,
          anchor0.node,
          `pkg-config does not know the package '${merged.pkg}'`,
          { pkg: merged.pkg, header: merged.header },
        ),
      );
    }
    return { ok: false, header: merged.header, cflags: [] };
  }

  const cflags = pkgConfigCflags(merged.pkg);
  const prelude = `#include <stdint.h>\n#include <stdbool.h>\n#include <stddef.h>\n#include <float.h>\n#include <${merged.header}>\n${TRIAD_TYPE_MACROS}struct triad_probe { int x; };\n`;
  const probes = buildSpecProbes(merged, out);

  if (probes.length === 0) {
    const inc = probeC(prelude, cflags);
    if (!inc.ok) {
      emitHeaderIncludeError(anchor0, merged, inc, out);
      return { ok: false, header: merged.header, cflags };
    }
    return { ok: true, header: merged.header, cflags };
  }

  // Batch all static probes into 1 compilation; only isolate via header-check + binary search on failure.
  const batchRes = probeC(prelude + probes.map((p) => p.code).join(""), cflags);
  if (!batchRes.ok) {
    const inc = probeC(prelude, cflags);
    if (!inc.ok) {
      emitHeaderIncludeError(anchor0, merged, inc, out);
      return { ok: false, header: merged.header, cflags };
    }
    bisectProbes(prelude, cflags, probes, 0, probes.length, batchRes);
  }

  return { ok: true, header: merged.header, cflags };
}

/**
 * Verifies all referenced `"c:<pkg>:<header>"` specs (merged across `*.c.d.ts` files) and all
 * `Ptr.sizeOf<CType<"...">>()` call sites (against each caller file's imported `"c:..."` headers).
 */
export function runHeaderCheck(
  registry: CDeclRegistry,
  referencedSpecs: ReadonlySet<string>,
  sizeOfSites: readonly PtrSizeOfSite[],
): Diagnostic[] {
  const out: Diagnostic[] = [];
  const headerInfoBySpec = new Map<
    string,
    { readonly ok: boolean; readonly header: string; readonly cflags: readonly string[] }
  >();

  // Run spec-level merged verification once per referenced spec.
  for (const spec of referencedSpecs) {
    const merged = registry.specs.get(spec);
    if (!merged) continue;
    headerInfoBySpec.set(spec, checkMergedSpec(merged, out));
  }

  // Probe each `Ptr.sizeOf<CType<"...">>()` using ONLY the caller file's imported `"c:..."` headers,
  // batching distinct type probes that share the same header prelude and cflags.
  type PendingSizeOf =
    | { readonly k: "diag"; readonly diag: Diagnostic }
    | { readonly k: "probe"; readonly site: PtrSizeOfSite; readonly failKey: string };
  const pendingSizeOfs: PendingSizeOf[] = [];
  const sizeOfGroups = new Map<
    string,
    {
      readonly prelude: string;
      readonly cflags: readonly string[];
      readonly cnames: string[];
      readonly seen: Set<string>;
      readonly solo: boolean;
    }
  >();

  for (const site of sizeOfSites) {
    if (!C_IDENT.test(site.cname)) continue;
    if (site.importedCSpecs.length === 0) {
      pendingSizeOfs.push({
        k: "diag",
        diag: e2009(
          site.sf,
          site.file,
          site.node,
          `'Ptr.sizeOf<CType<"${site.cname}">>()' requires importing a 'c:<pkg>:<header>' module declaring its C header`,
          { ctype: site.cname },
        ),
      });
      continue;
    }
    let anyFailed = false;
    const headers: string[] = [];
    const seenFlags = new Set<string>();
    const combinedFlags: string[] = [];
    for (const spec of site.importedCSpecs) {
      let info = headerInfoBySpec.get(spec);
      if (!info) {
        const merged = registry.specs.get(spec);
        if (!merged) {
          anyFailed = true;
          continue;
        }
        info = checkMergedSpec(merged, out);
        headerInfoBySpec.set(spec, info);
      }
      if (!info.ok) {
        anyFailed = true;
      } else {
        headers.push(info.header);
        for (let i = 0; i < info.cflags.length; i++) {
          const f = info.cflags[i]!;
          if (TWO_TOKEN_CFLAGS.has(f) && i + 1 < info.cflags.length) {
            const next = info.cflags[++i]!;
            const key = `${f}\0${next}`;
            if (!seenFlags.has(key)) {
              seenFlags.add(key);
              combinedFlags.push(f, next);
            }
          } else if (!seenFlags.has(f)) {
            seenFlags.add(f);
            combinedFlags.push(f);
          }
        }
      }
    }
    if (anyFailed || headers.length === 0) continue;
    const hdrLines = [...new Set(headers)].map((h) => `#include <${h}>`).join("\n");
    const combPrelude = `#include <stdint.h>\n#include <stdbool.h>\n#include <stddef.h>\n${hdrLines}\n`;
    const solo = site.cname.startsWith("__triad_hc_");
    const baseKey = `${combPrelude}\0${combinedFlags.join("\0")}`;
    const groupKey = solo ? `solo\0${baseKey}\0${site.cname}` : baseKey;
    let grp = sizeOfGroups.get(groupKey);
    if (!grp) {
      grp = { prelude: combPrelude, cflags: combinedFlags, cnames: [], seen: new Set(), solo };
      sizeOfGroups.set(groupKey, grp);
    }
    if (!grp.seen.has(site.cname)) {
      grp.seen.add(site.cname);
      grp.cnames.push(site.cname);
    }
    pendingSizeOfs.push({ k: "probe", site, failKey: `${groupKey}\0${site.cname}` });
  }

  const failedSizeOfs = new Map<string, ProbeRes>();
  for (const [groupKey, grp] of sizeOfGroups) {
    const items: ProbeItem[] = grp.cnames.map((cname) => {
      const sfx = grp.solo ? "" : `_${cname}`;
      return {
        code:
          `typedef ${cname} __triad_hc_t${sfx};\n` +
          `struct __triad_hc_chk${sfx} { __triad_hc_t${sfx} _f; };\n` +
          `_Static_assert(sizeof(__triad_hc_t${sfx}) > 0 && sizeof(__triad_hc_t${sfx}) <= 4294967295ULL, "${cname}");\n`,
        onFail: (res) => {
          failedSizeOfs.set(`${groupKey}\0${cname}`, res);
        },
      };
    });
    bisectProbes(grp.prelude, grp.cflags, items, 0, items.length);
  }

  for (const entry of pendingSizeOfs) {
    if (entry.k === "diag") {
      out.push(entry.diag);
      continue;
    }
    const res = failedSizeOfs.get(entry.failKey);
    if (!res) continue;
    const hint = firstErrLine(res.stderr);
    out.push(
      e2009(
        entry.site.sf,
        entry.site.file,
        entry.site.node,
        `'${entry.site.cname}' has no known size${hint ? ` (${hint})` : ""}`,
        { ctype: entry.site.cname, ...(res.stderr ? { ccStderr: res.stderr } : {}) },
      ),
    );
  }

  return out;
}
