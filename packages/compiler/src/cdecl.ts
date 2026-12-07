// C FFI ambient `*.c.d.ts` declaration parser, validator, spec merger, and C ABI type mapper.
// Shared by `headercheck.ts`, `overlay.ts`, `strict-*`, `ir-lower.ts`, `emit-c-*`, `native.ts`, and `wasm-build.ts`.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { rangeOfNode } from "./ast-utils.ts";
import {
  NativeBuildError,
  TOOLCHAIN_SPAWN_ERRNOS,
  ensurePrivateCacheDirWith,
  errorDetail,
  pruneCacheDir,
  resolveToolCommand,
  touchCacheEntry,
  type NativeBuildErrorKind,
} from "./build-cache.ts";
import type { Diagnostic } from "./diagnostics.ts";
import {
  BOOL_T,
  ERR_T,
  FFI_T,
  NUM_TYPE_SET,
  VOID_T,
  constPtrT,
  cstructT,
  ctypeT,
  fnT,
  formatStrictType,
  numT,
  ptrT,
  type NumType,
  type StrictField,
  type StrictType,
} from "./strict-types.ts";
import {
  NodeFlags,
  SyntaxKind,
  safeRealpath,
  type Node,
  type SourceFile,
  type TsProjectHost,
  type ts,
} from "./ts-host.ts";

export const C_IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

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

/** Safe relative local `.c` source path for `c:local:<header>:<source>`. */
export function isValidLocalCSource(source: string): boolean {
  return isValidCHeader(source) && source.toLowerCase().endsWith(".c");
}

export const TWO_TOKEN_CFLAGS: ReadonlySet<string> = new Set([
  "-I",
  "-isystem",
  "-idirafter",
  "-iquote",
  "-D",
  "-U",
]);
const SAFE_CFLAG_PREFIX =
  /^(?:-(?:[IDU]|isystem|idirafter|iquote).+|-std=[A-Za-z0-9+._-]+|-m[A-Za-z0-9._=-]+|-W[A-Za-z0-9_-]+(?:=[A-Za-z0-9_-]+)?|-O(?:[0-3sfgz]|fast)?|-g(?:[0-3]|gdb[0-3]?|dwarf-[2-5])?)$/;
// Minimal allowlist of benign codegen `-f*` flags (blocks plugins, `-fpass-plugin=`, file-writing `-fdump-*`/`-fopt-info*`/`-fsave-optimization-record*`/`-fstack-usage`/`-fcallgraph-info*`/`-fprofile-*`, sanitizers, etc.).
const SAFE_FFLAG =
  /^-f(?:PIC|pic|PIE|pie|(?:no-)?(?:exceptions|rtti|strict-aliasing|omit-frame-pointer|wrapv|common|math-errno|fast-math|short-enums|stack-protector)|stack-protector-(?:strong|all)|function-sections|data-sections|unsigned-char|signed-char|gnu89-inline|visibility=(?:default|hidden|internal|protected)|fp-contract=(?:off|on|fast)|excess-precision=(?:standard|fast))$/;

interface FlagSanitizerSpec {
  readonly twoTokenFlags: ReadonlySet<string>;
  readonly allowTwoTokenArg: (next: string) => boolean;
  readonly allowSingle: (flag: string) => boolean;
  readonly handleSpecial?: (flags: readonly string[], idx: number, out: string[]) => number | undefined;
}

/** Shared token-scanning flag sanitizer for `sanitizeCflags` and `sanitizeLdflags`. */
export function sanitizeFlagTokens(flags: readonly string[], spec: FlagSanitizerSpec): string[] {
  const out: string[] = [];
  for (let i = 0; i < flags.length; i++) {
    const f = flags[i]!;
    if (spec.handleSpecial) {
      const nextIdx = spec.handleSpecial(flags, i, out);
      if (nextIdx !== undefined) {
        i = nextIdx;
        continue;
      }
    }
    if (spec.twoTokenFlags.has(f)) {
      const next = flags[i + 1];
      if (next !== undefined) {
        if (spec.allowTwoTokenArg(next)) out.push(f, next);
        i++;
      }
      continue;
    }
    if (spec.allowSingle(f)) {
      out.push(f);
    }
  }
  return out;
}

/** Keeps only benign preprocessor/compiler flags from `pkg-config --cflags` (blocks plugins, specs, wrappers, response files). */
export function sanitizeCflags(flags: readonly string[]): string[] {
  return sanitizeFlagTokens(flags, {
    twoTokenFlags: TWO_TOKEN_CFLAGS,
    allowTwoTokenArg: (next) => !next.startsWith("@"),
    allowSingle: (f) =>
      f === "-pthread" || f === "-w" || SAFE_CFLAG_PREFIX.test(f) || SAFE_FFLAG.test(f),
  });
}

export interface ParsedCSpec {
  readonly kind: "pkg" | "local";
  readonly pkg: string;
  readonly header: string;
  readonly source?: string;
  readonly pkgs: readonly string[];
}

/** `c:<pkg>:<header>` or `c:local:<header>[:<source>[:<pkg1,pkg2>]]`. */
export function parseCSpec(spec: string): ParsedCSpec | undefined {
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
  };
}

type BuildErrorFactory = (kind: NativeBuildErrorKind, message: string) => NativeBuildError;

/** Computes a truncated 32-hex SHA-256 cache key over null-delimited segments. */
export function hashCacheKey(parts: readonly string[]): string {
  const h = createHash("sha256");
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) h.update("\0");
    h.update(parts[i]!);
  }
  return h.digest("hex").slice(0, 32);
}

/** Executes a compiler/linker step and maps spawn errnos vs compile/link failures into `NativeBuildError`. */
export function execBuildTool(params: {
  readonly bin: string;
  readonly args: readonly string[];
  readonly backendLabel: string;
  readonly toolRole: string;
  readonly failAction: string;
  readonly makeError: BuildErrorFactory;
  readonly classifyCompileError?: (detail: string) => NativeBuildError | undefined;
}): void {
  try {
    execFileSync(params.bin, params.args, { stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    const err = e as { code?: string };
    if (err.code && TOOLCHAIN_SPAWN_ERRNOS.has(err.code)) {
      throw params.makeError(
        "toolchain",
        `${params.backendLabel}: ${params.toolRole} '${params.bin}' is unavailable (${err.code})`,
      );
    }
    const detail = errorDetail(e).trim();
    const custom = params.classifyCompileError?.(detail);
    if (custom) throw custom;
    throw params.makeError(
      "compile",
      `${params.backendLabel}: ${params.failAction} with '${params.bin}':\n${detail}`,
    );
  }
}

/** Checks private cache for `${hash}${ext}`, touching on hit or compiling + pruning on miss. */
export function buildCachedArtifact(params: {
  readonly hash: string;
  readonly ext: string;
  readonly cacheDir?: string;
  readonly defaultSubdir: string;
  readonly backendLabel: string;
  readonly makeError: BuildErrorFactory;
  readonly pruneMaxEntries?: number;
  readonly pruneMaxAgeMs?: number;
  readonly compile: (outPath: string) => void;
}): { readonly path: string; readonly hash: string; readonly cached: boolean } {
  const dir = ensurePrivateCacheDirWith(
    params.cacheDir,
    params.defaultSubdir,
    params.backendLabel,
    params.makeError,
  );
  const outPath = join(dir, `${params.hash}${params.ext}`);
  if (existsSync(outPath)) {
    touchCacheEntry(outPath);
    return { path: outPath, hash: params.hash, cached: true };
  }
  params.compile(outPath);
  pruneCacheDir(dir, basename(outPath), {
    ...(params.pruneMaxEntries !== undefined ? { maxEntries: params.pruneMaxEntries } : {}),
    ...(params.pruneMaxAgeMs !== undefined ? { maxAgeMs: params.pruneMaxAgeMs } : {}),
  });
  return { path: outPath, hash: params.hash, cached: false };
}

/** Resolves canonical path and loads/caches an artifact in `cache`, mapping non-`NativeBuildError` exceptions to `"compile"`. */
export function loadCachedByPath<T>(params: {
  readonly filePath: string;
  readonly cache: Map<string, T>;
  readonly backendLabel: string;
  readonly artifactLabel: string;
  readonly makeError: BuildErrorFactory;
  readonly load: (canon: string, prev: T | undefined) => T;
  readonly maxEntries?: number;
}): T {
  const canon = safeRealpath(resolve(params.filePath));
  const prev = params.cache.get(canon);
  try {
    const next = params.load(canon, prev);
    if (params.maxEntries !== undefined && params.maxEntries > 0) {
      if (prev !== undefined && next === prev) {
        params.cache.delete(canon);
        params.cache.set(canon, next);
      } else if (next !== prev) {
        params.cache.set(canon, next);
      }
      while (params.cache.size > params.maxEntries) {
        const oldestKey = params.cache.keys().next().value;
        if (oldestKey === undefined) break;
        params.cache.delete(oldestKey);
      }
    } else if (next !== prev) {
      params.cache.set(canon, next);
    }
    return next;
  } catch (e) {
    if (e instanceof NativeBuildError) throw e;
    throw params.makeError(
      "compile",
      `${params.backendLabel}: failed to load ${params.artifactLabel} '${canon}': ${(e as Error).message}`,
    );
  }
}

/** `$CC` (default `cc`, or `clang` on Windows) as a command and its leading arguments, so `CC="ccache cc"`, `CC="cc -m64"`, and paths with spaces work. */
export function ccCommand(): readonly [string, readonly string[]] {
  const defaultCc = process.platform === "win32" ? "clang" : "cc";
  const res = resolveToolCommand(
    process.env.CC || defaultCc,
    false,
    defaultCc,
    "",
    (kind, msg) => new NativeBuildError(kind, msg),
  );
  return [res.bin, res.args];
}

/** Env-keyed cache discriminator for `pkg-config` queries (tracks `PKG_CONFIG_PATH`/`LIBDIR`/`SYSROOT_DIR`). */
export function pkgConfigEnvKey(pkg: string): string {
  return (
    ["PKG_CONFIG_PATH", "PKG_CONFIG_LIBDIR", "PKG_CONFIG_SYSROOT_DIR"]
      .map((k) => process.env[k] ?? "")
      .join("\0") + `\0${pkg}`
  );
}

const C_ABI_NUM: Readonly<Record<NumType, string>> = {
  i8: "int8_t",
  i16: "int16_t",
  i32: "int32_t",
  i64: "int64_t",
  u8: "uint8_t",
  u16: "uint16_t",
  u32: "uint32_t",
  u64: "uint64_t",
  usize: "size_t",
  f32: "float",
  f64: "double",
};

/** Maps a C-ABI `StrictType` to its C type string (used by `headercheck.ts` and `emit-c-*`). */
export function cTypeOf(t: StrictType): string {
  return cDecl(t, "");
}

/** Formats a C declarator with `d` inside `t`, handling nested pointers and function pointers returning function pointers. */
export function cDecl(t: StrictType, d: string): string {
  if (t.k === "fn") return cDecl(ptrT(t), d);
  if (t.k === "cstruct") return d ? `${t.name} ${d}` : t.name;
  if (t.k === "ctype") return d ? `${t.name} ${d}` : t.name;
  if (t.k === "ptr") {
    const p = t.inner;
    const c = t.isConst ? "const " : "";
    if (p.k === "fn") {
      return cDecl(p.ret, `(*${d})(${p.params.map((x) => cDecl(x, "")).join(", ") || "void"})`);
    }
    if (p.k === "ptr") return cDecl(p, `${c}*${d}`);
    return `${c}${cPointeeOf(p)} *${d}`;
  }
  const b = t.k === "num" ? C_ABI_NUM[t.name] : t.k === "bool" ? "bool" : "void";
  return d ? `${b} ${d}` : b;
}

/** The C pointee type behind `Ptr<T>` / `ConstPtr<T>`. */
function cPointeeOf(t: StrictType): string {
  switch (t.k) {
    case "num":
      return C_ABI_NUM[t.name];
    case "bool":
      return "bool";
    case "cstruct":
    case "ctype":
      return t.name;
    case "ptr":
    case "fn":
      return cTypeOf(t);
    default:
      return "void";
  }
}

/** True iff `t` is valid as a C ABI function parameter (after `ffi: Ffi`) or `cfn` callback parameter. */
export function isCAbiParamType(t: StrictType): boolean {
  if (t.k === "num" || t.k === "bool" || t.k === "cstruct") return true;
  if (t.k === "ptr") return isCAbiPointeeType(t.inner, !t.isConst);
  return false;
}

/** True iff `t` is valid as a C ABI function return type (or `cfn` callback return type). */
export function isCAbiReturnType(t: StrictType): boolean {
  return t.k === "void" || isCAbiParamType(t);
}

/** True iff `t` is valid behind `Ptr<T>` / `ConstPtr<T>` in a `c:` declaration or `cfn` boundary. */
function isCAbiPointeeType(t: StrictType, allowFn: boolean): boolean {
  if (t.k === "error") return false;
  // `usize` is 32-bit in TriadScript IR vs 64-bit `size_t` in C LP64; forbid `Ptr<usize>` to prevent layout mismatch.
  if (t.k === "num") return t.name !== "usize";
  if (t.k === "bool" || t.k === "void") return true;
  if (t.k === "cstruct") return true;
  if (t.k === "ctype") return C_IDENT.test(t.name);
  if (t.k === "ptr") return isCAbiPointeeType(t.inner, !t.isConst);
  if (t.k === "fn") {
    return allowFn && isCAbiReturnType(t.ret) && t.params.every(isCAbiParamType);
  }
  return false;
}

/** True iff `t` is valid as a `CStruct` field type in `declare module "c:..."`. */
export function isCStructFieldType(t: StrictType): boolean {
  if (isCAbiParamType(t)) return true;
  if (t.k === "ctype") return C_IDENT.test(t.name);
  return false;
}

/** Parses and validates the string-literal argument of `CType<"name">`. */
export function parseCTypeArg(
  tr: ts.TypeReferenceNode,
  onError: (node: Node, msg: string) => void,
  fallbackNode: Node = tr,
): string | undefined {
  const arg0 = tr.typeArguments?.[0];
  if (
    tr.typeArguments?.length !== 1 ||
    !arg0 ||
    arg0.kind !== SyntaxKind.LiteralType ||
    (arg0 as ts.LiteralTypeNode).literal.kind !== SyntaxKind.StringLiteral
  ) {
    onError(fallbackNode, "'CType' requires a single string literal C type name");
    return undefined;
  }
  const cname = ((arg0 as ts.LiteralTypeNode).literal as ts.StringLiteral).text;
  if (!C_IDENT.test(cname)) {
    onError(arg0, `'${cname}' is not a valid C type identifier`);
    return undefined;
  }
  return cname;
}

/** Resolves and validates a C-ABI function pointer `FunctionTypeNode` (`(a: T, ...) => R`). */
export function resolveCAbiFnTypeNode(
  ft: ts.FunctionTypeNode,
  resolveChild: (tn: ts.TypeNode, allowVoid: boolean) => StrictType,
  onError: (node: Node, msg: string) => void,
): StrictType {
  if (ft.typeParameters?.length) {
    onError(ft, "C function pointer type cannot be generic");
    return ERR_T;
  }
  const params: StrictType[] = [];
  let bad = false;
  for (const p of ft.parameters) {
    if (p.dotDotDotToken || p.questionToken || p.initializer || !p.type) {
      onError(p, "C function pointer parameter must be required and explicitly typed");
      bad = true;
      continue;
    }
    const pt = resolveChild(p.type, false);
    if (pt.k === "error") {
      bad = true;
    } else if (!isCAbiParamType(pt)) {
      onError(p.type, `Type '${formatStrictType(pt)}' is not valid in a C function pointer parameter`);
      bad = true;
    }
    params.push(pt);
  }
  if (!ft.type) {
    onError(ft, "C function pointer requires an explicit return type");
    return ERR_T;
  }
  const ret = resolveChild(ft.type, true);
  if (ret.k === "error") {
    bad = true;
  } else if (!isCAbiReturnType(ret)) {
    onError(ft.type, `Type '${formatStrictType(ret)}' is not valid as a C function pointer return type`);
    bad = true;
  }
  return bad ? ERR_T : fnT(params, ret);
}

export interface CFnDecl {
  readonly k: "cfn";
  readonly name: string;
  readonly spec: string;
  readonly pkg: string;
  readonly header: string;
  readonly sf: SourceFile;
  readonly file: string;
  readonly decl: ts.FunctionDeclaration;
  readonly nameNode: ts.Identifier;
  /** Includes leading `Ffi` parameter when valid (`params[0]?.k === "ffi"`). */
  readonly params: readonly StrictType[];
  readonly ret: StrictType;
  readonly validSignature: boolean;
}

export interface CConstDecl {
  readonly k: "cconst";
  readonly name: string;
  readonly spec: string;
  readonly pkg: string;
  readonly header: string;
  readonly sf: SourceFile;
  readonly file: string;
  readonly decl: ts.VariableDeclaration;
  readonly nameNode: ts.Identifier;
  readonly type: StrictType;
  readonly validType: boolean;
}

export interface CStructDecl {
  readonly k: "cstruct";
  readonly name: string;
  readonly spec: string;
  readonly pkg: string;
  readonly header: string;
  readonly sf: SourceFile;
  readonly file: string;
  readonly decl: ts.TypeAliasDeclaration;
  readonly nameNode: ts.Identifier;
  readonly type: StrictType;
  readonly validLayout: boolean;
}

interface CSpecAnchor {
  readonly sf: SourceFile;
  readonly file: string;
  readonly node: ts.StringLiteral;
}

export interface MergedCSpec {
  readonly spec: string;
  readonly kind: "pkg" | "local";
  readonly pkg: string;
  readonly header: string;
  readonly extraPkgs: readonly string[];
  readonly localDir?: string;
  readonly localHeaderPath?: string;
  readonly localSourcePath?: string;
  readonly validSpec: boolean;
  readonly anchors: CSpecAnchor[];
  readonly fns: Map<string, CFnDecl>;
  readonly consts: Map<string, CConstDecl>;
  readonly structs: Map<string, CStructDecl>;
  readonly diagnostics: Diagnostic[];
}

export interface CDeclRegistry {
  readonly specs: ReadonlyMap<string, MergedCSpec>;
  /** Diagnostics from invalid `*.c.d.ts` top-level constructs not belonging to a valid `c:` spec. */
  readonly fileDiagnostics: readonly Diagnostic[];
  readonly cDeclFiles: readonly SourceFile[];
}

const registryCache = new WeakMap<TsProjectHost, CDeclRegistry>();

function diagAt(
  sf: SourceFile,
  file: string,
  code: string,
  node: Node,
  message: string,
  data?: Record<string, unknown>,
): Diagnostic {
  return {
    code,
    severity: "error",
    message,
    file,
    range: rangeOfNode(sf, node),
    ...(data ? { data } : {}),
  };
}

/** Collects all `"c:..."` module specifiers imported by a `.ts` source file. */
export function collectImportedCSpecs(sf: SourceFile): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const stmt of sf.statements) {
    if (stmt.kind !== SyntaxKind.ImportDeclaration) continue;
    const id = stmt as ts.ImportDeclaration;
    if (id.moduleSpecifier.kind !== SyntaxKind.StringLiteral) continue;
    const spec = (id.moduleSpecifier as ts.StringLiteral).text;
    if (!spec.startsWith("c:") || seen.has(spec)) continue;
    seen.add(spec);
    out.push(spec);
  }
  return out;
}

interface RawCStructEntry {
  readonly name: string;
  readonly sf: SourceFile;
  readonly file: string;
  readonly decl: ts.TypeAliasDeclaration;
  readonly nameNode: ts.Identifier;
  readonly coreMap: ReadonlyMap<string, string>;
}

interface RawCConstEntry {
  readonly name: string;
  readonly sf: SourceFile;
  readonly file: string;
  readonly decl: ts.VariableDeclaration;
  readonly nameNode: ts.Identifier;
  readonly coreMap: ReadonlyMap<string, string>;
}

interface RawCFnEntry {
  readonly name: string;
  readonly sf: SourceFile;
  readonly file: string;
  readonly decl: ts.FunctionDeclaration;
  readonly nameNode: ts.Identifier;
  readonly coreMap: ReadonlyMap<string, string>;
}

/**
 * Parses, validates, and merges all `declare module "c:<pkg>:<header>"` declarations across all ambient
 * `*.c.d.ts` files loaded in `host`. Cached per `TsProjectHost` snapshot.
 */
export function collectCDecls(host: TsProjectHost): CDeclRegistry {
  const cached = registryCache.get(host);
  if (cached) return cached;

  const cDeclFiles = host.getAmbientCDeclFiles();
  const specs = new Map<string, MergedCSpec>();
  const fileDiagnostics: Diagnostic[] = [];

  interface PendingSpec {
    readonly merged: MergedCSpec;
    readonly allNames: Map<string, { readonly file: string; readonly line: number }>;
    readonly rawStructs: RawCStructEntry[];
    readonly rawConsts: RawCConstEntry[];
    readonly rawFns: RawCFnEntry[];
  }
  const pendingBySpec = new Map<string, PendingSpec>();

  const isParsedSpecValid = (parsed: ParsedCSpec | undefined): boolean => {
    if (!parsed || !isValidCHeader(parsed.header)) return false;
    if (parsed.kind === "pkg") return isValidPkgName(parsed.pkg);
    if (parsed.source !== undefined && !isValidLocalCSource(parsed.source)) return false;
    return parsed.pkgs.every((dep) => isValidPkgName(dep) && dep !== "local");
  };

  const getOrCreatePending = (spec: string, anchor: CSpecAnchor): PendingSpec => {
    let p = pendingBySpec.get(spec);
    if (!p) {
      const parsed = parseCSpec(spec);
      const validSpec = isParsedSpecValid(parsed);
      const anchorDir = dirname(anchor.file);
      const localFields =
        parsed?.kind === "local"
          ? {
              localDir: anchorDir,
              ...(validSpec
                ? {
                    localHeaderPath: resolve(anchorDir, parsed.header),
                    ...(parsed.source ? { localSourcePath: resolve(anchorDir, parsed.source) } : {}),
                  }
                : {}),
            }
          : {};
      const merged: MergedCSpec = {
        spec,
        kind: parsed?.kind ?? "pkg",
        pkg: parsed?.pkg ?? "",
        header: parsed?.header ?? "",
        extraPkgs: parsed?.kind === "local" ? parsed.pkgs : [],
        ...localFields,
        validSpec,
        anchors: [anchor],
        fns: new Map(),
        consts: new Map(),
        structs: new Map(),
        diagnostics: [],
      };
      p = {
        merged,
        allNames: new Map(),
        rawStructs: [],
        rawConsts: [],
        rawFns: [],
      };
      pendingBySpec.set(spec, p);
      specs.set(spec, merged);
    } else {
      p.merged.anchors.push(anchor);
      if (p.merged.kind === "local" && dirname(anchor.file) !== p.merged.localDir) {
        p.merged.diagnostics.push(
          diagAt(
            anchor.sf,
            anchor.file,
            "E7002",
            anchor.node,
            `Local C shim spec '${spec}' cannot be declared in multiple directories`,
            { kind: "cdecl-duplicate-local-dir", spec },
          ),
        );
      }
    }
    return p;
  };

  // Pass 1: validate `*.c.d.ts` structure and collect merged shells per spec.
  for (const sf of cDeclFiles) {
    const file = safeRealpath(sf.fileName);
    for (const stmt of sf.statements) {
      if (
        stmt.kind === SyntaxKind.ImportDeclaration ||
        stmt.kind === SyntaxKind.ExportDeclaration ||
        stmt.kind === SyntaxKind.ExportAssignment
      ) {
        fileDiagnostics.push(
          diagAt(
            sf,
            file,
            "E7002",
            stmt,
            "Top-level import/export is forbidden in '*.c.d.ts'; put 'import type { ... } from \"@kw4r3n/triad-core\"' inside 'declare module \"c:...\"'",
            { kind: "cdecl-top-level-module-syntax" },
          ),
        );
        continue;
      }
      if (stmt.kind !== SyntaxKind.ModuleDeclaration) {
        fileDiagnostics.push(
          diagAt(
            sf,
            file,
            "E7002",
            stmt,
            "Only 'declare module \"c:<pkg>:<header>\" { ... }' declarations are allowed in '*.c.d.ts'",
            { kind: "cdecl-invalid-top-stmt" },
          ),
        );
        continue;
      }
      const md = stmt as ts.ModuleDeclaration;
      const isAmbient =
        (md.flags & NodeFlags.Ambient) !== 0 ||
        !!md.modifiers?.some((m) => m.kind === SyntaxKind.DeclareKeyword);
      if (!isAmbient || md.name.kind !== SyntaxKind.StringLiteral || md.body?.kind !== SyntaxKind.ModuleBlock) {
        fileDiagnostics.push(
          diagAt(
            sf,
            file,
            "E7002",
            md,
            "Expected ambient 'declare module \"c:<pkg>:<header>\" { ... }' block in '*.c.d.ts'",
            { kind: "cdecl-invalid-module-decl" },
          ),
        );
        continue;
      }
      const specLit = md.name as ts.StringLiteral;
      const spec = specLit.text;
      if (!spec.startsWith("c:")) {
        fileDiagnostics.push(
          diagAt(
            sf,
            file,
            "E7002",
            specLit,
            `Ambient module specifier in '*.c.d.ts' must start with 'c:' (got '${spec}')`,
            { kind: "cdecl-invalid-spec", spec },
          ),
        );
        continue;
      }

      const pending = getOrCreatePending(spec, { sf, file, node: specLit });
      const parsed = parseCSpec(spec);
      if (!parsed) {
        pending.merged.diagnostics.push(
          diagAt(
            sf,
            file,
            "E7002",
            specLit,
            `Invalid C module specifier '${spec}'; expected 'c:<pkg>:<header>' or 'c:local:<header>[:<source>[:<pkg1,pkg2>]]'`,
            { kind: "cdecl-invalid-spec", spec },
          ),
        );
        continue;
      }
      if (parsed.kind === "pkg" && !isValidPkgName(parsed.pkg)) {
        pending.merged.diagnostics.push(
          diagAt(
            sf,
            file,
            "E7002",
            specLit,
            `Invalid pkg-config package name '${parsed.pkg}' in '${spec}'`,
            { kind: "cdecl-invalid-pkg", pkg: parsed.pkg },
          ),
        );
        continue;
      }
      if (!isValidCHeader(parsed.header)) {
        pending.merged.diagnostics.push(
          diagAt(
            sf,
            file,
            "E7002",
            specLit,
            `Invalid C header path '${parsed.header}' in '${spec}'`,
            { kind: "cdecl-invalid-header", header: parsed.header },
          ),
        );
        continue;
      }
      if (parsed.kind === "local") {
        if (parsed.source !== undefined && !isValidLocalCSource(parsed.source)) {
          pending.merged.diagnostics.push(
            diagAt(
              sf,
              file,
              "E7002",
              specLit,
              `Invalid local C source path '${parsed.source}' in '${spec}'; expected a relative '.c' path`,
              { kind: "cdecl-invalid-source", source: parsed.source },
            ),
          );
          continue;
        }
        const badDep = parsed.pkgs.find((dep) => !isValidPkgName(dep) || dep === "local");
        if (badDep !== undefined) {
          pending.merged.diagnostics.push(
            diagAt(
              sf,
              file,
              "E7002",
              specLit,
              `Invalid pkg-config dependency '${badDep}' in '${spec}'`,
              { kind: "cdecl-invalid-pkg", pkg: badDep },
            ),
          );
          continue;
        }
      }

      // Collect `@kw4r3n/triad-core` type imports inside this `declare module "c:..."` block.
      const coreMap = new Map<string, string>();
      const block = md.body as ts.ModuleBlock;
      for (const st of block.statements) {
        if (st.kind !== SyntaxKind.ImportDeclaration) continue;
        const imp = st as ts.ImportDeclaration;
        if (imp.moduleSpecifier.kind !== SyntaxKind.StringLiteral) {
          pending.merged.diagnostics.push(
            diagAt(sf, file, "E7002", imp, "Invalid import inside 'declare module \"c:...\"'"),
          );
          continue;
        }
        const fromSpec = (imp.moduleSpecifier as ts.StringLiteral).text;
        if (fromSpec !== "@kw4r3n/triad-core") {
          pending.merged.diagnostics.push(
            diagAt(
              sf,
              file,
              "E7002",
              imp.moduleSpecifier,
              `Only 'import type { ... } from "@kw4r3n/triad-core"' is allowed inside 'declare module "c:..."' (got '${fromSpec}')`,
              { kind: "cdecl-invalid-import", specifier: fromSpec },
            ),
          );
          continue;
        }
        const nb = imp.importClause?.namedBindings;
        if (imp.importClause?.name || !nb || nb.kind !== SyntaxKind.NamedImports) {
          pending.merged.diagnostics.push(
            diagAt(
              sf,
              file,
              "E7002",
              imp,
              "Use named imports 'import type { ... } from \"@kw4r3n/triad-core\"' inside 'declare module \"c:...\"'",
            ),
          );
          continue;
        }
        for (const el of (nb as ts.NamedImports).elements) {
          const orig = (el.propertyName ?? el.name).text;
          coreMap.set(el.name.text, orig);
        }
      }

      const checkDupAndIdent = (nameNode: ts.Identifier): boolean => {
        const name = nameNode.text;
        if (!C_IDENT.test(name)) {
          pending.merged.diagnostics.push(
            diagAt(sf, file, "E7002", nameNode, `'${name}' is not a valid C identifier`, {
              kind: "cdecl-invalid-ident",
              name,
            }),
          );
          return false;
        }
        const prev = pending.allNames.get(name);
        if (prev) {
          pending.merged.diagnostics.push(
            diagAt(
              sf,
              file,
              "E7002",
              nameNode,
              `Duplicate C symbol '${name}' in '${spec}' (already declared at ${prev.file}:${prev.line})`,
              { kind: "cdecl-duplicate-symbol", spec, name },
            ),
          );
          return false;
        }
        pending.allNames.set(name, { file, line: rangeOfNode(sf, nameNode).start.line });
        return true;
      };

      for (const st of block.statements) {
        if (st.kind === SyntaxKind.ImportDeclaration) continue;
        if (st.kind === SyntaxKind.FunctionDeclaration) {
          const fn = st as ts.FunctionDeclaration;
          if (!fn.name || fn.body || fn.typeParameters?.length) {
            pending.merged.diagnostics.push(
              diagAt(
                sf,
                file,
                "E7002",
                fn,
                "C function declaration in 'declare module \"c:...\"' must be a non-generic named signature without a body",
              ),
            );
            continue;
          }
          if (!checkDupAndIdent(fn.name)) continue;
          pending.rawFns.push({ name: fn.name.text, sf, file, decl: fn, nameNode: fn.name, coreMap });
        } else if (st.kind === SyntaxKind.VariableStatement) {
          const vs = st as ts.VariableStatement;
          const dl = vs.declarationList;
          if ((dl.flags & NodeFlags.Const) === 0 || (dl.flags & NodeFlags.Using) !== 0) {
            pending.merged.diagnostics.push(
              diagAt(
                sf,
                file,
                "E7002",
                dl,
                "Only 'export const NAME: T;' declarations are allowed in 'declare module \"c:...\"'",
              ),
            );
            continue;
          }
          for (const vd of dl.declarations) {
            if (vd.name.kind !== SyntaxKind.Identifier || vd.initializer) {
              pending.merged.diagnostics.push(
                diagAt(
                  sf,
                  file,
                  "E7002",
                  vd,
                  "C constant declaration must be a plain identifier with a type annotation and no initializer",
                ),
              );
              continue;
            }
            const id = vd.name as ts.Identifier;
            if (!checkDupAndIdent(id)) continue;
            pending.rawConsts.push({ name: id.text, sf, file, decl: vd, nameNode: id, coreMap });
          }
        } else if (st.kind === SyntaxKind.TypeAliasDeclaration) {
          const ta = st as ts.TypeAliasDeclaration;
          if (ta.typeParameters?.length) {
            pending.merged.diagnostics.push(
              diagAt(
                sf,
                file,
                "E7002",
                ta,
                "CStruct declaration in 'declare module \"c:...\"' cannot be generic",
              ),
            );
            continue;
          }
          if (!checkDupAndIdent(ta.name)) continue;
          pending.rawStructs.push({ name: ta.name.text, sf, file, decl: ta, nameNode: ta.name, coreMap });
        } else {
          pending.merged.diagnostics.push(
            diagAt(
              sf,
              file,
              "E7002",
              st,
              "Only 'import type ... from \"@kw4r3n/triad-core\"', 'export function', 'export const', and 'export type S = CStruct<{...}>' are allowed in 'declare module \"c:...\"'",
            ),
          );
        }
      }
    }
  }

  // Pass 2 & 3: resolve CStructs, CConsts, and CFns per merged spec.
  for (const pending of pendingBySpec.values()) {
    const { merged } = pending;
    if (!merged.validSpec) continue;

    // Pre-populate CStruct placeholders so mutually/forward-referenced CStructs within the same spec resolve.
    const structPlaceholders = new Map<string, { name: string; spec: string; fields: StrictField[]; valid: boolean }>();
    for (const rs of pending.rawStructs) {
      structPlaceholders.set(rs.name, { name: rs.name, spec: merged.spec, fields: [], valid: true });
    }

    const resolveCTypeNode = (
      tn: ts.TypeNode,
      sf: SourceFile,
      file: string,
      coreMap: ReadonlyMap<string, string>,
      opts: { allowVoid?: boolean; allowFfi?: boolean },
    ): StrictType => {
      switch (tn.kind) {
        case SyntaxKind.ParenthesizedType:
          return resolveCTypeNode((tn as ts.ParenthesizedTypeNode).type, sf, file, coreMap, opts);
        case SyntaxKind.BooleanKeyword:
          return BOOL_T;
        case SyntaxKind.VoidKeyword:
          if (opts.allowVoid) return VOID_T;
          merged.diagnostics.push(
            diagAt(sf, file, "E4007", tn, "'void' is only allowed as a C return type or behind Ptr/ConstPtr"),
          );
          return ERR_T;
        case SyntaxKind.NumberKeyword:
          return numT("f64");
        case SyntaxKind.FunctionType:
          return resolveCAbiFnTypeNode(
            tn as ts.FunctionTypeNode,
            (child, allowVoid) => resolveCTypeNode(child, sf, file, coreMap, { allowVoid }),
            (errNode, msg) => merged.diagnostics.push(diagAt(sf, file, "E4007", errNode, msg)),
          );
        case SyntaxKind.TypeReference: {
          const tr = tn as ts.TypeReferenceNode;
          if (tr.typeName.kind !== SyntaxKind.Identifier) {
            merged.diagnostics.push(
              diagAt(sf, file, "E4007", tr, "Unsupported qualified type in C declaration"),
            );
            return ERR_T;
          }
          const rawName = (tr.typeName as ts.Identifier).text;
          const coreName = coreMap.get(rawName) ?? rawName;
          if (coreName === "Ffi") {
            if (!opts.allowFfi) {
              merged.diagnostics.push(
                diagAt(sf, file, "E4007", tr, "'Ffi' is only allowed as the first parameter of a C function"),
              );
              return ERR_T;
            }
            return FFI_T;
          }
          if (NUM_TYPE_SET.has(coreName)) {
            if (tr.typeArguments?.length) {
              merged.diagnostics.push(
                diagAt(sf, file, "E4007", tr, `'${coreName}' takes no type arguments`),
              );
              return ERR_T;
            }
            return numT(coreName as NumType);
          }
          if (coreName === "CType") {
            const cname = parseCTypeArg(tr, (errNode, msg) =>
              merged.diagnostics.push(diagAt(sf, file, "E4007", errNode, msg)),
            );
            return cname !== undefined ? ctypeT(cname) : ERR_T;
          }
          if (coreName === "Ptr" || coreName === "ConstPtr") {
            const arg0 = tr.typeArguments?.[0];
            if (tr.typeArguments?.length !== 1 || !arg0) {
              merged.diagnostics.push(
                diagAt(sf, file, "E4007", tr, `'${coreName}' requires exactly 1 type argument`),
              );
              return ERR_T;
            }
            const inner = resolveCTypeNode(arg0, sf, file, coreMap, { allowVoid: true });
            if (inner.k === "error") return ERR_T;
            const isConst = coreName === "ConstPtr";
            if (!isCAbiPointeeType(inner, !isConst)) {
              merged.diagnostics.push(
                diagAt(
                  sf,
                  file,
                  "E4007",
                  arg0,
                  `Type '${formatStrictType(inner)}' is not valid behind '${coreName}' in a C declaration`,
                ),
              );
              return ERR_T;
            }
            return isConst ? constPtrT(inner) : ptrT(inner);
          }
          const structShell = structPlaceholders.get(rawName);
          if (structShell) {
            if (tr.typeArguments?.length) {
              merged.diagnostics.push(
                diagAt(sf, file, "E4007", tr, `CStruct '${rawName}' takes no type arguments`),
              );
              return ERR_T;
            }
            if (!structShell.valid) return ERR_T;
            // Return live placeholder view; fields are mutated in place during Pass 2 before sealing.
            return cstructT(structShell.name, structShell.spec, structShell.fields);
          }
          merged.diagnostics.push(
            diagAt(
              sf,
              file,
              "E4007",
              tr,
              `Unsupported type '${rawName}' in C declaration '${merged.spec}'`,
            ),
          );
          return ERR_T;
        }
        default:
          merged.diagnostics.push(
            diagAt(sf, file, "E4007", tn, `Unsupported type syntax in C declaration '${merged.spec}'`),
          );
          return ERR_T;
      }
    };

    // Pass 2: resolve CStruct bodies
    for (const rs of pending.rawStructs) {
      const shell = structPlaceholders.get(rs.name)!;
      const tn = rs.decl.type;
      const tr = tn.kind === SyntaxKind.TypeReference ? (tn as ts.TypeReferenceNode) : undefined;
      const rawRefName = tr?.typeName.kind === SyntaxKind.Identifier ? (tr.typeName as ts.Identifier).text : undefined;
      const coreRefName = rawRefName ? (rs.coreMap.get(rawRefName) ?? rawRefName) : undefined;
      const arg0 = coreRefName === "CStruct" && tr?.typeArguments?.length === 1 ? tr.typeArguments[0] : undefined;
      if (!arg0 || arg0.kind !== SyntaxKind.TypeLiteral) {
        merged.diagnostics.push(
          diagAt(
            rs.sf,
            rs.file,
            "E7002",
            tn,
            `Type alias '${rs.name}' in 'declare module "c:..."' must be 'CStruct<{ ... }>'`,
          ),
        );
        shell.valid = false;
        continue;
      }
      const lit = arg0 as ts.TypeLiteralNode;
      if (lit.members.length === 0) {
        merged.diagnostics.push(
          diagAt(rs.sf, rs.file, "E4007", lit, `CStruct '${rs.name}' must declare at least one field`),
        );
        shell.valid = false;
        continue;
      }
      const seenFields = new Set<string>();
      for (const m of lit.members) {
        if (m.kind !== SyntaxKind.PropertySignature) {
          merged.diagnostics.push(
            diagAt(rs.sf, rs.file, "E4007", m, `CStruct '${rs.name}' may only contain property fields`),
          );
          shell.valid = false;
          continue;
        }
        const ps = m as ts.PropertySignatureDeclaration;
        if (
          ps.name.kind !== SyntaxKind.Identifier ||
          ps.postfixToken?.kind === SyntaxKind.QuestionToken ||
          !ps.type
        ) {
          merged.diagnostics.push(
            diagAt(
              rs.sf,
              rs.file,
              "E4007",
              ps,
              `CStruct '${rs.name}' field must be a required plain C identifier with an explicit type`,
            ),
          );
          shell.valid = false;
          continue;
        }
        const fname = (ps.name as ts.Identifier).text;
        if (!C_IDENT.test(fname)) {
          merged.diagnostics.push(
            diagAt(rs.sf, rs.file, "E4007", ps.name, `'${fname}' is not a valid C field name`),
          );
          shell.valid = false;
          continue;
        }
        if (seenFields.has(fname)) {
          merged.diagnostics.push(
            diagAt(rs.sf, rs.file, "E7002", ps.name, `Duplicate field '${fname}' in CStruct '${rs.name}'`),
          );
          shell.valid = false;
          continue;
        }
        seenFields.add(fname);
        const fty = resolveCTypeNode(ps.type, rs.sf, rs.file, rs.coreMap, {});
        if (fty.k === "error") {
          shell.valid = false;
        } else if (!isCStructFieldType(fty)) {
          merged.diagnostics.push(
            diagAt(
              rs.sf,
              rs.file,
              "E4007",
              ps.type,
              `Field '${fname}' of CStruct '${rs.name}' cannot have type '${formatStrictType(fty)}'`,
            ),
          );
          shell.valid = false;
        }
        const isRo = !!ps.modifiers?.some((mod) => mod.kind === SyntaxKind.ReadonlyKeyword);
        shell.fields.push({ name: fname, type: fty, readonly: isRo });
      }
    }

    // Detect direct or mutual by-value CStruct cycles.
    for (const rs of pending.rawStructs) {
      const shell = structPlaceholders.get(rs.name)!;
      if (!shell.valid) continue;
      const visited = new Set<string>();
      const reachesSelf = (t: StrictType): boolean => {
        if (t.k !== "cstruct") return false;
        if (t.name === rs.name) return true;
        if (visited.has(t.name)) return false;
        visited.add(t.name);
        const other = structPlaceholders.get(t.name);
        return other ? other.fields.some((f) => reachesSelf(f.type)) : false;
      };
      if (shell.fields.some((f) => reachesSelf(f.type))) {
        merged.diagnostics.push(
          diagAt(rs.sf, rs.file, "E4007", rs.nameNode, `CStruct '${rs.name}' contains itself by value`),
        );
        shell.valid = false;
      }
    }

    // Propagate invalidity to any CStruct that references an invalid CStruct (directly or via Ptr/ConstPtr).
    const referencesInvalidStruct = (t: StrictType, seen = new Set<string>()): boolean => {
      if (t.k === "ptr") return referencesInvalidStruct(t.inner, seen);
      if (t.k === "fn") {
        return t.params.some((p) => referencesInvalidStruct(p, seen)) || referencesInvalidStruct(t.ret, seen);
      }
      if (t.k !== "cstruct") return false;
      const other = structPlaceholders.get(t.name);
      if (!other) return false;
      if (!other.valid) return true;
      if (seen.has(t.name)) return false;
      seen.add(t.name);
      return other.fields.some((f) => referencesInvalidStruct(f.type, seen));
    };
    let propagated = true;
    while (propagated) {
      propagated = false;
      for (const rs of pending.rawStructs) {
        const shell = structPlaceholders.get(rs.name)!;
        if (!shell.valid) continue;
        if (shell.fields.some((f) => referencesInvalidStruct(f.type))) {
          shell.valid = false;
          propagated = true;
        }
      }
    }

    for (const rs of pending.rawStructs) {
      const shell = structPlaceholders.get(rs.name)!;
      const finalTy = shell.valid ? cstructT(shell.name, shell.spec, shell.fields) : ERR_T;
      merged.structs.set(rs.name, {
        k: "cstruct",
        name: rs.name,
        spec: merged.spec,
        pkg: merged.pkg,
        header: merged.header,
        sf: rs.sf,
        file: rs.file,
        decl: rs.decl,
        nameNode: rs.nameNode,
        type: finalTy,
        validLayout: shell.valid,
      });
    }

    // Pass 3a: resolve C constants
    for (const rc of pending.rawConsts) {
      let validType = true;
      let ty: StrictType = ERR_T;
      if (!rc.decl.type) {
        merged.diagnostics.push(
          diagAt(rc.sf, rc.file, "E4007", rc.nameNode, `C constant '${rc.name}' requires an explicit type annotation`),
        );
        validType = false;
      } else {
        ty = resolveCTypeNode(rc.decl.type, rc.sf, rc.file, rc.coreMap, {});
        if (ty.k === "error") {
          validType = false;
        } else if (ty.k !== "num" && ty.k !== "bool") {
          merged.diagnostics.push(
            diagAt(
              rc.sf,
              rc.file,
              "E4007",
              rc.decl.type,
              `C constant '${rc.name}' must be a numeric type or 'boolean', got '${formatStrictType(ty)}'`,
            ),
          );
          validType = false;
        }
      }
      merged.consts.set(rc.name, {
        k: "cconst",
        name: rc.name,
        spec: merged.spec,
        pkg: merged.pkg,
        header: merged.header,
        sf: rc.sf,
        file: rc.file,
        decl: rc.decl,
        nameNode: rc.nameNode,
        type: ty,
        validType,
      });
    }

    // Pass 3b: resolve C functions
    for (const rf of pending.rawFns) {
      let validSig = true;
      const params: StrictType[] = [];
      if (rf.decl.parameters.length === 0) {
        merged.diagnostics.push(
          diagAt(
            rf.sf,
            rf.file,
            "E4007",
            rf.nameNode,
            `C function '${rf.name}' must take 'ffi: Ffi' as its first parameter`,
          ),
        );
        validSig = false;
      } else {
        for (let i = 0; i < rf.decl.parameters.length; i++) {
          const p = rf.decl.parameters[i]!;
          if (p.dotDotDotToken || p.questionToken || p.initializer || !p.type) {
            merged.diagnostics.push(
              diagAt(
                rf.sf,
                rf.file,
                "E4007",
                p,
                `Parameter of C function '${rf.name}' must be required, non-rest, and explicitly typed`,
              ),
            );
            validSig = false;
            params.push(ERR_T);
            continue;
          }
          const pt = resolveCTypeNode(p.type, rf.sf, rf.file, rf.coreMap, { allowFfi: i === 0 });
          if (i === 0) {
            if (pt.k !== "ffi") {
              if (pt.k !== "error") {
                merged.diagnostics.push(
                  diagAt(
                    rf.sf,
                    rf.file,
                    "E4007",
                    p.type,
                    `First parameter of C function '${rf.name}' must have type 'Ffi' (got '${formatStrictType(pt)}')`,
                  ),
                );
              }
              validSig = false;
            }
          } else if (pt.k === "error") {
            validSig = false;
          } else if (!isCAbiParamType(pt)) {
            merged.diagnostics.push(
              diagAt(
                rf.sf,
                rf.file,
                "E4007",
                p.type,
                `Parameter type '${formatStrictType(pt)}' of C function '${rf.name}' cannot cross the C ABI boundary`,
              ),
            );
            validSig = false;
          }
          params.push(pt);
        }
      }
      let ret: StrictType = ERR_T;
      if (!rf.decl.type) {
        merged.diagnostics.push(
          diagAt(rf.sf, rf.file, "E4007", rf.nameNode, `C function '${rf.name}' requires an explicit return type`),
        );
        validSig = false;
      } else {
        ret = resolveCTypeNode(rf.decl.type, rf.sf, rf.file, rf.coreMap, { allowVoid: true });
        if (ret.k === "error") {
          validSig = false;
        } else if (!isCAbiReturnType(ret)) {
          merged.diagnostics.push(
            diagAt(
              rf.sf,
              rf.file,
              "E4007",
              rf.decl.type,
              `Return type '${formatStrictType(ret)}' of C function '${rf.name}' cannot cross the C ABI boundary`,
            ),
          );
          validSig = false;
        }
      }
      merged.fns.set(rf.name, {
        k: "cfn",
        name: rf.name,
        spec: merged.spec,
        pkg: merged.pkg,
        header: merged.header,
        sf: rf.sf,
        file: rf.file,
        decl: rf.decl,
        nameNode: rf.nameNode,
        params,
        ret,
        validSignature: validSig,
      });
    }
  }

  const registry: CDeclRegistry = { specs, fileDiagnostics, cDeclFiles };
  registryCache.set(host, registry);
  return registry;
}
