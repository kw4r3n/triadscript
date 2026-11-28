// P4 C header verification (`headercheck`): probes every referenced `declare module "c:<pkg>:<header>"`
// (functions, constants, CStructs — merged across `*.c.d.ts` files) and every `Ptr.sizeOf<CType<"...">>()`
// against the real C header via `pkg-config` + `cc -std=gnu11 -fsyntax-only` `_Static_assert`s.
// Diagnostics (`E2009`) are anchored precisely to each offending `*.c.d.ts` declaration or call site.
import { execFileSync } from "node:child_process";
import { rangeOfNode } from "./ast-utils.ts";
import {
  clearToolVersionCache,
  fingerprintCIncludes,
  getToolVersionFingerprint,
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
  splitFlags,
  type CDeclRegistry,
  type MergedCSpec,
} from "./cdecl.ts";
import type { Diagnostic } from "./diagnostics.ts";
import { INT_RANGES, type StrictType } from "./strict-types.ts";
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

function cacheSet<V>(cache: Map<string, V>, max: number, key: string, val: V): void {
  if (!cache.has(key) && cache.size >= max) {
    const first = cache.keys().next().value;
    if (first !== undefined) cache.delete(first);
  }
  cache.set(key, val);
}

/** Checks if `pkg-config` knows package `pkg` (cached with `PKG_CONFIG_*` env vars in the key). */
export function pkgConfigExists(pkg: string): boolean {
  if (!isValidPkgName(pkg)) return false;
  const k = pkgConfigEnvKey(pkg);
  let ok = pkgKnown.get(k);
  if (ok === undefined) {
    try {
      execFileSync("pkg-config", ["--exists", "--", pkg], { stdio: "ignore" });
      ok = true;
    } catch {
      ok = false;
    }
    cacheSet(pkgKnown, MAX_PKG_CACHE, k, ok);
  }
  return ok;
}

/** Fetches sanitized `--cflags` for `pkg-config` package `pkg` (cached with `PKG_CONFIG_*` env vars). */
export function pkgConfigCflags(pkg: string): readonly string[] {
  if (!isValidPkgName(pkg)) return [];
  const k = pkgConfigEnvKey(pkg);
  let flags = pkgFlags.get(k);
  if (flags === undefined) {
    try {
      flags = sanitizeCflags(
        splitFlags(execFileSync("pkg-config", ["--cflags", "--", pkg], { encoding: "utf8" })),
      );
    } catch {
      flags = [];
    }
    cacheSet(pkgFlags, MAX_PKG_CACHE, k, flags);
  }
  return flags;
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
  let res = probeCache.get(key);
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
      const raw = String((e as { stderr?: string }).stderr ?? "").trim();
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
  const prelude = `#include <stdint.h>\n#include <stdbool.h>\n#include <stddef.h>\n#include <${merged.header}>\n${TRIAD_TYPE_MACROS}struct triad_probe { int x; };\n`;
  const inc = probeC(prelude, cflags);
  if (!inc.ok) {
    const hint = firstErrLine(inc.stderr);
    if (anchor0) {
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
    return { ok: false, header: merged.header, cflags };
  }

  // 1. Probe declared C functions
  for (const cf of merged.fns.values()) {
    if (!cf.validSignature || cf.params.length === 0 || cf.params[0]?.k !== "ffi") continue;
    const cParams = cf.params.slice(1);
    if (!isCAbiReturnType(cf.ret) || !cParams.every(isCAbiParamType)) continue;
    const ps = cParams.map(cTypeOf);
    const want = cDecl(cf.ret, `(*)(${ps.join(", ") || "void"})`);
    const more = cDecl(cf.ret, `(*)(${[...ps, "struct triad_probe"].join(", ")})`);
    const source =
      `${prelude}` +
      `_Static_assert(__builtin_types_compatible_p(__typeof__(&${cf.name}), ${want}), "${cf.name}");\n` +
      `_Static_assert(!__builtin_types_compatible_p(__typeof__(&${cf.name}), ${more}), "${cf.name}");\n`;
    const res = probeC(source, cflags);
    if (!res.ok) {
      const hint = firstErrLine(res.stderr);
      out.push(
        e2009(
          cf.sf,
          cf.file,
          cf.nameNode,
          `C function '${cf.name}' does not match the declaration in '${merged.header}'${hint ? ` (${hint})` : ""}`,
          {
            pkg: merged.pkg,
            header: merged.header,
            fn: cf.name,
            expectedC: want,
            ...(res.stderr ? { ccStderr: res.stderr } : {}),
          },
        ),
      );
    }
  }

  // 2. Probe declared C constants
  for (const cc of merged.consts.values()) {
    if (!cc.validType || (cc.type.k !== "num" && cc.type.k !== "bool")) continue;
    const n = cc.name;
    let check = "";
    if (cc.type.k === "bool") {
      check =
        `_Static_assert(TRIAD_IS_INT(+(${n})), "${n}");\n` +
        `_Static_assert(!__builtin_constant_p(${n}) || ((${n}) == 0 || (${n}) == 1), "${n}");\n`;
    } else if (cc.type.name === "f32" || cc.type.name === "f64") {
      check = `_Static_assert(TRIAD_IS_INT(+(${n})) || TRIAD_IS_FLT(+(${n})), "${n}");\n`;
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
      const extExpr = `(sizeof(${n}) <= sizeof(${ct}) && (((__typeof__(+(${n})))-1 < 0) == ((${ct})-1 < 0) || (sizeof(${n}) < sizeof(${ct}) && ((${ct})-1 < 0))))`;
      check =
        `_Static_assert(TRIAD_IS_INT(+(${n})), "${n}");\n` +
        `_Static_assert(__builtin_constant_p(${n}) ? (${rangeExpr}) : (${extExpr}), "${n}");\n`;
    }
    const res = probeC(prelude + check, cflags);
    if (!res.ok) {
      const hint = firstErrLine(res.stderr);
      out.push(
        e2009(
          cc.sf,
          cc.file,
          cc.nameNode,
          `C constant '${cc.name}' does not match the declaration in '${merged.header}'${hint ? ` (${hint})` : ""}`,
          {
            pkg: merged.pkg,
            header: merged.header,
            const: cc.name,
            ...(res.stderr ? { ccStderr: res.stderr } : {}),
          },
        ),
      );
    }
  }

  // 3. Probe declared CStructs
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
    const res = probeC(`${prelude}${lines.join("\n")}\n`, cflags);
    if (!res.ok) {
      const hint = firstErrLine(res.stderr);
      out.push(
        e2009(
          cs.sf,
          cs.file,
          cs.nameNode,
          `CStruct '${S}' does not match the struct layout in '${merged.header}'${hint ? ` (${hint})` : ""}`,
          {
            pkg: merged.pkg,
            header: merged.header,
            struct: S,
            ...(res.stderr ? { ccStderr: res.stderr } : {}),
          },
        ),
      );
    }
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

  // Probe each `Ptr.sizeOf<CType<"...">>()` using ONLY the caller file's imported `"c:..."` headers.
  for (const site of sizeOfSites) {
    if (!C_IDENT.test(site.cname)) continue;
    if (site.importedCSpecs.length === 0) {
      out.push(
        e2009(
          site.sf,
          site.file,
          site.node,
          `'Ptr.sizeOf<CType<"${site.cname}">>()' requires importing a 'c:<pkg>:<header>' module declaring its C header`,
          { ctype: site.cname },
        ),
      );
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
    const res = probeC(
      `${combPrelude}_Static_assert(sizeof(${site.cname}) > 0 && sizeof(${site.cname}) <= 4294967295ULL, "${site.cname}");\n`,
      combinedFlags,
    );
    if (!res.ok) {
      const hint = firstErrLine(res.stderr);
      out.push(
        e2009(
          site.sf,
          site.file,
          site.node,
          `'${site.cname}' has no known size${hint ? ` (${hint})` : ""}`,
          { ctype: site.cname, ...(res.stderr ? { ccStderr: res.stderr } : {}) },
        ),
      );
    }
  }

  return out;
}

/** Convenience: collects `StrictType`s from a spec's declarations for downstream consumers. */
export function isProbeableCType(t: StrictType): boolean {
  return isCAbiParamType(t);
}
