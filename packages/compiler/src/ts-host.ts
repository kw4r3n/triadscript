// The ONLY module importing typescript/unstable/*. Thin, cached tsgo adapter with zero domain dependencies.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { cacheSet, safeRealpath } from "./build-cache.ts";
import {
  BUNDLED_CORE_ENTRY,
  BUNDLED_CORE_INTERNAL_ENTRY,
  BUNDLED_STD_ENTRY,
  checkIsTriadCorePath,
  listBundledTriadTypePaths,
  parseBarePackageSpecifier,
  resolveExternalPackageEntry,
  resolvePackageEntryFile,
  resolveTriadCoreEntry,
  resolveTriadCoreInternalEntry,
  resolveTriadCoreTypesEntry,
  resolveTriadStdEntry,
  resolveTriadStdNodeEntry,
} from "./pkg-resolve.ts";
import {
  API,
  ElementFlags,
  NodeBuilderFlags,
  ObjectFlags,
  SignatureKind,
  SymbolFlags,
  TypeFlags,
  isErrorType,
  type Checker,
  type CompilerOptions,
  type Program,
  type Project,
  type Signature,
  type Snapshot,
  type Symbol as TsSymbol,
  type TupleType,
  type Type,
  type TypeReference,
} from "typescript/unstable/sync";
import { NodeFlags, SyntaxKind, isTypeNode, type Node, type SourceFile } from "typescript/unstable/ast";
import { createScanner } from "typescript/unstable/ast/scanner";
import type * as ast from "typescript/unstable/ast";
import type { FileSystem } from "typescript/unstable/fs";
import type { Diagnostic, Range } from "./diagnostics.ts";

export {
  ElementFlags,
  NodeBuilderFlags,
  NodeFlags,
  ObjectFlags,
  SignatureKind,
  SymbolFlags,
  SyntaxKind,
  TypeFlags,
  isErrorType,
  isTypeNode,
};
export type * as ts from "typescript/unstable/ast";
export type {
  Node,
  Signature,
  SourceFile,
  TsSymbol,
  TupleType,
  Type,
  TypeReference,
};

const STRICT_SUB_FLAGS = [
  "noImplicitAny",
  "strictNullChecks",
  "strictFunctionTypes",
  "strictBindCallApply",
  "strictPropertyInitialization",
  "noImplicitThis",
  "useUnknownInCatchVariables",
  "strictBuiltinIteratorReturn",
] as const;

export { safeRealpath };

/** Returns the target symbol of a TypeReference (falling back to the type's own symbol). */
export function getOwnerSymbol(type: Type): TsSymbol | undefined {
  return type.isTypeReference()
    ? (type.getTarget().getSymbol() ?? type.getSymbol())
    : type.getSymbol();
}

// tsgo internal CheckFlags bitmasks (isolated in ts-host.ts).
const CHECK_FLAGS_READONLY = 1 << 3;
const CHECK_FLAGS_SYNTHETIC = (1 << 1) | (1 << 2);
const CHECK_FLAGS_MAPPED = 1 << 18;

/** Inspects tsgo internal CheckFlags for readonly status on mapped/synthetic property symbols. */
export function getPropertyReadonlyFlag(prop: TsSymbol): boolean | undefined {
  if ((prop.checkFlags & CHECK_FLAGS_READONLY) !== 0) return true;
  if ((prop.checkFlags & (CHECK_FLAGS_MAPPED | CHECK_FLAGS_SYNTHETIC)) !== 0) return false;
  return undefined;
}

export function isInsideNodeModules(p: string): boolean {
  return /(?:^|[\\/])node_modules(?:[\\/]|$)/.test(p);
}

export {
  BUNDLED_CORE_ENTRY,
  BUNDLED_CORE_INTERNAL_ENTRY,
  BUNDLED_STD_ENTRY,
  parseBarePackageSpecifier,
  resolveExternalPackageEntry,
  resolvePackageEntryFile,
  resolveTriadCoreEntry,
  resolveTriadCoreInternalEntry,
  resolveTriadCoreTypesEntry,
  resolveTriadStdEntry,
  resolveTriadStdNodeEntry,
};

const MAX_DIRECTIVE_CACHE = 4096;

const NON_BLOCK_BRACE_KINDS = new Set<SyntaxKind>([
  SyntaxKind.ClassKeyword,
  SyntaxKind.EnumKeyword,
  SyntaxKind.InterfaceKeyword,
  SyntaxKind.SwitchKeyword,
  SyntaxKind.NamespaceKeyword,
  SyntaxKind.ModuleKeyword,
]);

const NO_REGEX_AFTER_KINDS = new Set<SyntaxKind>([
  SyntaxKind.Identifier,
  SyntaxKind.PrivateIdentifier,
  SyntaxKind.StringLiteral,
  SyntaxKind.NumericLiteral,
  SyntaxKind.BigIntLiteral,
  SyntaxKind.RegularExpressionLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateTail,
  SyntaxKind.ThisKeyword,
  SyntaxKind.SuperKeyword,
  SyntaxKind.TrueKeyword,
  SyntaxKind.FalseKeyword,
  SyntaxKind.NullKeyword,
  SyntaxKind.CloseParenToken,
  SyntaxKind.CloseBracketToken,
  SyntaxKind.PlusPlusToken,
  SyntaxKind.MinusMinusToken,
]);

const NON_DIRECTIVE_CONTINUATION_EXTRA = new Set<SyntaxKind>([
  SyntaxKind.ColonToken,
  SyntaxKind.CommaToken,
  SyntaxKind.DotToken,
  SyntaxKind.QuestionDotToken,
  SyntaxKind.QuestionToken,
  SyntaxKind.OpenParenToken,
  SyntaxKind.OpenBracketToken,
  SyntaxKind.TemplateHead,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.AsKeyword,
  SyntaxKind.SatisfiesKeyword,
  SyntaxKind.InKeyword,
  SyntaxKind.InstanceOfKeyword,
]);

function isDirectiveContinuationKind(k: SyntaxKind): boolean {
  if (NON_DIRECTIVE_CONTINUATION_EXTRA.has(k)) return true;
  if (k >= SyntaxKind.FirstBinaryOperator && k <= SyntaxKind.LastBinaryOperator) {
    return (
      k !== SyntaxKind.ExclamationToken &&
      k !== SyntaxKind.TildeToken &&
      k !== SyntaxKind.AtToken &&
      k !== SyntaxKind.HashToken &&
      k !== SyntaxKind.EqualsGreaterThanToken
    );
  }
  return false;
}

function hasStrictOrRtDirectiveStatement(text: string): boolean {
  if (!text.includes("use rt") && !text.includes("use owned")) return false;
  const scanner = createScanner(true, 0, text);
  const tplBraceStack: number[] = [];
  const scopes: {
    readonly isDirectiveScope: boolean;
    readonly baseParen: number;
    readonly baseBracket: number;
    prologue: boolean;
  }[] = [{ isDirectiveScope: true, baseParen: 0, baseBracket: 0, prologue: true }];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let pendingNonBlockBrace = false;
  let canRegex = true;

  while (true) {
    let kind = scanner.scan();
    if (kind === SyntaxKind.EndOfFile) break;
    if ((kind === SyntaxKind.SlashToken || kind === SyntaxKind.SlashEqualsToken) && canRegex) {
      kind = scanner.reScanSlashToken();
    } else if (
      kind === SyntaxKind.CloseBraceToken &&
      tplBraceStack.length > 0 &&
      tplBraceStack[tplBraceStack.length - 1] === braceDepth - 1
    ) {
      tplBraceStack.pop();
      braceDepth--;
      kind = scanner.reScanTemplateToken(false);
      if (kind === SyntaxKind.TemplateMiddle) {
        tplBraceStack.push(braceDepth);
        braceDepth++;
        canRegex = true;
      } else {
        if (scopes.length > 1) scopes.pop();
        canRegex = false;
      }
      continue;
    }

    const top = scopes[scopes.length - 1]!;
    if (kind === SyntaxKind.OpenParenToken) {
      top.prologue = false;
      parenDepth++;
      canRegex = true;
    } else if (kind === SyntaxKind.CloseParenToken) {
      if (parenDepth > 0) parenDepth--;
      canRegex = false;
    } else if (kind === SyntaxKind.OpenBracketToken) {
      top.prologue = false;
      bracketDepth++;
      canRegex = true;
    } else if (kind === SyntaxKind.CloseBracketToken) {
      if (bracketDepth > 0) bracketDepth--;
      canRegex = false;
    } else if (kind === SyntaxKind.OpenBraceToken) {
      top.prologue = false;
      const isDirectiveScope = !pendingNonBlockBrace;
      pendingNonBlockBrace = false;
      braceDepth++;
      scopes.push({
        isDirectiveScope,
        baseParen: parenDepth,
        baseBracket: bracketDepth,
        prologue: isDirectiveScope,
      });
      canRegex = true;
    } else if (kind === SyntaxKind.CloseBraceToken) {
      if (braceDepth > 0) braceDepth--;
      if (scopes.length > 1) scopes.pop();
      canRegex = true;
    } else if (kind === SyntaxKind.SemicolonToken) {
      if (parenDepth === top.baseParen && bracketDepth === top.baseBracket) {
        pendingNonBlockBrace = false;
      }
      canRegex = true;
    } else if (kind === SyntaxKind.TemplateHead) {
      top.prologue = false;
      tplBraceStack.push(braceDepth);
      braceDepth++;
      scopes.push({ isDirectiveScope: false, baseParen: parenDepth, baseBracket: bracketDepth, prologue: false });
      canRegex = true;
    } else if (
      kind === SyntaxKind.StringLiteral &&
      top.isDirectiveScope &&
      top.prologue &&
      parenDepth === top.baseParen &&
      bracketDepth === top.baseBracket
    ) {
      const value = scanner.getTokenValue();
      const next = scanner.lookAhead(() => {
        const nk = scanner.scan();
        return { kind: nk, hadNewline: scanner.hasPrecedingLineBreak() };
      });
      const isEnd =
        next.kind === SyntaxKind.EndOfFile ||
        next.kind === SyntaxKind.SemicolonToken ||
        next.kind === SyntaxKind.CloseBraceToken ||
        (next.hadNewline && !isDirectiveContinuationKind(next.kind));
      if (isEnd) {
        if (value === "use rt" || value === "use owned") return true;
        if (next.kind === SyntaxKind.SemicolonToken) {
          scanner.scan();
          canRegex = true;
        } else {
          canRegex = false;
        }
      } else {
        top.prologue = false;
        canRegex = false;
      }
    } else {
      if (NON_BLOCK_BRACE_KINDS.has(kind)) pendingNonBlockBrace = true;
      top.prologue = false;
      canRegex = !NO_REGEX_AFTER_KINDS.has(kind);
    }
  }
  return false;
}

const isNonDtsTsPath = (p: string): boolean => {
  const base = basename(p);
  return base.length > 3 && base.endsWith(".ts") && !base.toLowerCase().endsWith(".d.ts");
};

const directiveCorePathCache = new Map<string, boolean>();
const directiveResultCache = new Map<
  string,
  { readonly mtimeMs: number; readonly size: number; readonly result: boolean }
>();

/**
 * Returns true iff `absPath` is a non-`.d.ts` `.ts` file (excluding `@kw4r3n/triad-core*`) containing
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
  cacheSet(directiveResultCache, MAX_DIRECTIVE_CACHE, real, {
    mtimeMs: st.mtimeMs,
    size: st.size,
    result,
  });
  return result;
}

export interface TsDiag {
  readonly pos: number;
  readonly end: number;
  readonly code: number;
  readonly text: string;
}

export interface HostTimings {
  readonly startupMs: number;
  readonly snapshotMs: number;
}

/** Thin tsgo project adapter shared across managed overlay, query, emit, and strict/rt frontends. */
export interface TsProjectHost {
  readonly timings: HostTimings;
  readonly checker: Checker;
  readonly emitter: Project["emitter"];
  getSourceFile(filePath: string): SourceFile | undefined;
  getAmbientCDeclFiles(): readonly SourceFile[];
  getSyntacticDiagnostics(filePath: string): readonly TsDiag[];
  getSemanticDiagnostics(filePath: string): {
    readonly diags: readonly TsDiag[];
    readonly elapsedMs: number;
  };
  batchGetTypes(nodes: readonly Node[]): {
    readonly types: readonly (Type | undefined)[];
    readonly elapsedMs: number;
  };
  batchGetSymbols(nodes: readonly Node[]): {
    readonly symbols: readonly (TsSymbol | undefined)[];
    readonly elapsedMs: number;
  };
  isFromDefaultLibrary(
    nodeHandle: { path: TsSymbol["declarations"][number]["path"] } | undefined,
  ): boolean;
  isPureDefaultLibrarySymbol(sym: TsSymbol | undefined): boolean;
  hasDefaultLibraryDeclaration(sym: TsSymbol | undefined): boolean;
  isTriadCorePath(filePath: string): boolean;
  getHostCapsType(): Type | undefined;
  isErrorType(t: Type): boolean;
  isAnyType(t: Type): boolean;
  isUnknownType(t: Type): boolean;
  isEvolvingArrayType(t: Type): boolean;
  getTupleTarget(type: Type): TupleType | undefined;
  getSymbolAtLocation(node: Node): TsSymbol | undefined;
  getShorthandValueSymbol(node: Node): TsSymbol | undefined;
  getDeclaredSymbolType(sym: TsSymbol): Type | undefined;
  getDeclaredTypeOfNode(node: Node): Type | undefined;
  getTypeAtLocation(node: Node): Type | undefined;
  getTypeFromTypeNode(node: ast.TypeNode): Type | undefined;
  getNonNullableType(type: Type): Type;
  getTypeArguments(type: TypeReference): readonly (Type | undefined)[];
  isAssignableTo(source: Type, target: Type): boolean;
  resolveAliased(sym: TsSymbol): TsSymbol;
  getPropertyOfType(type: Type, name: string): TsSymbol | undefined;
  typeToString(type: Type, enclosingDecl?: Node): string;
  makeCachedTypePredicate(
    evalRoot: (root: Type, seen: Set<number>, cache: Map<number, boolean>) => boolean,
  ): (type: Type) => boolean;
  close(): void;
}

export interface OpenedProjectFiles {
  readonly hostsByFile: ReadonlyMap<string, TsProjectHost>;
  readonly configDiagnostics: readonly Diagnostic[];
  readonly configDiagnosticsByFile: ReadonlyMap<string, readonly Diagnostic[]>;
}

export interface TsHostSession {
  openForFiles(filePaths: readonly string[], explicitTsconfig?: string): OpenedProjectFiles;
  invalidateFiles(filePaths: readonly string[]): void;
  setOverlays(overlays: ReadonlyMap<string, string>): void;
  clearOverlays(paths?: Iterable<string>): void;
  hasOverlay(filePath: string): boolean;
  readOverlay(filePath: string): string | undefined;
  getLoadedFiles(forFiles?: readonly string[]): readonly string[];
  close(): void;
}

function isPathInsideDir(filePath: string, dirPath: string): boolean {
  const rel = relative(dirPath, filePath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function findCloserTsconfigUnder(
  startDir: string,
  stopAncestorDir: string,
  fileExistsFn: (p: string) => boolean,
): string | undefined {
  let cur = safeRealpath(startDir);
  const stop = safeRealpath(stopAncestorDir);
  if (!isPathInsideDir(cur, stop) && cur !== stop) return undefined;
  while (cur !== stop) {
    if (isInsideNodeModules(cur)) return undefined;
    const candidate = join(cur, "tsconfig.json");
    if (fileExistsFn(candidate)) return safeRealpath(candidate);
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
  return undefined;
}

function findNearestTsconfig(
  startDir: string,
  fileExistsFn: (p: string) => boolean,
): string | undefined {
  let cur = safeRealpath(startDir);
  while (true) {
    if (isInsideNodeModules(cur)) return undefined;
    const candidate = join(cur, "tsconfig.json");
    if (fileExistsFn(candidate)) return safeRealpath(candidate);
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

function findOptionRange(configText: string | undefined, optionKey: string): Range {
  if (!configText) return { start: { line: 1, col: 1 }, end: { line: 1, col: 1 } };
  const needle = `"${optionKey}"`;
  const idx = configText.indexOf(needle);
  const targetOffset = idx >= 0 ? idx : Math.max(0, configText.indexOf('"compilerOptions"'));
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < targetOffset; i++) {
    if (configText.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  const col = targetOffset - lineStart + 1;
  const endCol = idx >= 0 ? col + needle.length : col;
  return { start: { line, col }, end: { line, col: endCol } };
}

const DISPOSABLE_LIBS = new Set([
  "lib.esnext.disposable.d.ts",
  "lib.esnext.d.ts",
  "lib.esnext.full.d.ts",
  "esnext.disposable",
  "esnext",
  "esnext.full",
]);

function hasDisposableLib(opts: CompilerOptions): boolean {
  if (opts.noLib === true) return false;
  if (Array.isArray(opts.lib)) {
    return opts.lib.some((entry) => DISPOSABLE_LIBS.has(entry.toLowerCase()));
  }
  return opts.target === 99; // ScriptTarget.ESNext / Latest
}

function validateTsConfig(
  tsconfigPath: string,
  opts: CompilerOptions,
  configText?: string,
): Diagnostic[] {
  const diags: Diagnostic[] = [];
  let text = configText;
  if (text === undefined) {
    try {
      text = readFileSync(tsconfigPath, "utf8");
    } catch {
      text = undefined;
    }
  }
  const pushOpt = (option: string, message: string): void => {
    diags.push({
      code: "E7003",
      severity: "error",
      message,
      file: tsconfigPath,
      range: findOptionRange(text, option),
      data: { option },
    });
  };
  if (opts.strict !== true) {
    pushOpt("strict", 'tsconfig.json must set "strict": true for TriadScript soundness');
  }
  for (const flag of STRICT_SUB_FLAGS) {
    if (opts[flag] === false) {
      pushOpt(
        flag,
        `tsconfig.json must not set "${flag}": false; all "strict" checks are required for TriadScript soundness`,
      );
    }
  }
  if (opts.noUncheckedIndexedAccess !== true) {
    pushOpt(
      "noUncheckedIndexedAccess",
      'tsconfig.json must set "noUncheckedIndexedAccess": true for TriadScript soundness',
    );
  }
  if (opts.exactOptionalPropertyTypes !== true) {
    pushOpt(
      "exactOptionalPropertyTypes",
      'tsconfig.json must set "exactOptionalPropertyTypes": true for TriadScript soundness',
    );
  }
  if (!Array.isArray(opts.types) || opts.types.length !== 0) {
    pushOpt(
      "types",
      'tsconfig.json must explicitly set "types": [] to prevent silent ambient globals',
    );
  }
  if (!hasDisposableLib(opts)) {
    pushOpt(
      "lib",
      'tsconfig.json must include "ESNext.Disposable" in "lib" (or set "target": "ESNext" without overriding "lib") for Disposable / Symbol.dispose compatibility',
    );
  }
  return diags;
}

const MAYBE_NULLABLE_MASK =
  TypeFlags.Nullable |
  TypeFlags.UnionOrIntersection |
  TypeFlags.Instantiable |
  TypeFlags.Unknown |
  TypeFlags.Void;

function buildProjectHost(
  project: Project,
  timingsRef: { current: HostTimings },
  onClose: () => void,
  isActive: () => boolean = () => true,
  corePathCache = new Map<string, boolean>(),
  resolveRealpath: (p: string) => string = safeRealpath,
): TsProjectHost {
  const program: Program = project.program;
  const rawChecker: Checker = project.checker;
  const emitter = project.emitter;

  const assertActive = (): void => {
    if (!isActive()) {
      throw new Error("ts-host: TsProjectHost has been invalidated by a snapshot update or session close");
    }
  };

  const typeAtLocCache = new Map<Node, Type | undefined>();
  const symAtLocCache = new Map<Node, TsSymbol | undefined>();
  const typeFromNodeCache = new Map<ast.TypeNode, Type | undefined>();
  const nonNullableCache = new Map<number, Type>();
  const propOfTypeCache = new Map<number, Map<string, TsSymbol | undefined>>();
  const aliasedSymCache = new Map<number, TsSymbol>();
  const symTypeCache = new Map<number, Type | undefined>();
  const typeArgsCache = new Map<number, readonly (Type | undefined)[]>();
  const callSigsCache = new Map<number, readonly Signature[]>();
  const constructSigsCache = new Map<number, readonly Signature[]>();
  const isTupleTypeCache = new Map<number, boolean>();
  const isArrayTypeCache = new Map<number, boolean>();
  const propsOfTypeCache = new Map<number, readonly TsSymbol[]>();
  const indexInfosCache = new Map<number, ReturnType<Checker["getIndexInfosOfType"]>>();
  const resolvedSigCache = new Map<Node, Signature | undefined>();
  let ambientCDeclFilesCache: readonly SourceFile[] | undefined;
  let hostCapsTypeCached = false;
  let hostCapsTypeValue: Type | undefined;

  const checker: Checker = Object.assign(Object.create(rawChecker) as Checker, {
    getSignaturesOfType(type: Type, kind: SignatureKind): readonly Signature[] {
      const map =
        kind === SignatureKind.Call
          ? callSigsCache
          : kind === SignatureKind.Construct
            ? constructSigsCache
            : undefined;
      if (!map) return rawChecker.getSignaturesOfType(type, kind);
      let res = map.get(type.id);
      if (res === undefined) {
        res = rawChecker.getSignaturesOfType(type, kind);
        map.set(type.id, res);
      }
      return res;
    },
    isTupleType(type: Type): boolean {
      let res = isTupleTypeCache.get(type.id);
      if (res === undefined) {
        res = rawChecker.isTupleType(type);
        isTupleTypeCache.set(type.id, res);
      }
      return res;
    },
    isArrayType(type: Type): boolean {
      let res = isArrayTypeCache.get(type.id);
      if (res === undefined) {
        res = rawChecker.isArrayType(type);
        isArrayTypeCache.set(type.id, res);
      }
      return res;
    },
    getPropertiesOfType(type: Type): readonly TsSymbol[] {
      let res = propsOfTypeCache.get(type.id);
      if (res === undefined) {
        res = rawChecker.getPropertiesOfType(type);
        propsOfTypeCache.set(type.id, res);
      }
      return res;
    },
    getIndexInfosOfType(type: Type): ReturnType<Checker["getIndexInfosOfType"]> {
      let res = indexInfosCache.get(type.id);
      if (res === undefined) {
        res = rawChecker.getIndexInfosOfType(type);
        indexInfosCache.set(type.id, res);
      }
      return res;
    },
    getResolvedSignature(node: Node): Signature | undefined {
      if (resolvedSigCache.has(node)) return resolvedSigCache.get(node);
      const res = rawChecker.getResolvedSignature(node);
      resolvedSigCache.set(node, res);
      return res;
    },
    getPropertyOfType(type: Type, name: string): TsSymbol | undefined {
      let byName = propOfTypeCache.get(type.id);
      if (byName && byName.has(name)) return byName.get(name);
      const sym = rawChecker.getPropertyOfType(type, name);
      if (!byName) {
        byName = new Map<string, TsSymbol | undefined>();
        propOfTypeCache.set(type.id, byName);
      }
      byName.set(name, sym);
      return sym;
    },
  });

  const resolveProgramFile = (filePath: string): string => {
    const real = resolveRealpath(filePath);
    if (program.getSourceFile(real)) return real;
    return resolve(filePath);
  };

  const isFromDefaultLibrary = (
    nodeHandle: { path: TsSymbol["declarations"][number]["path"] } | undefined,
  ): boolean => {
    assertActive();
    if (!nodeHandle) return false;
    return program.getSourceFileMetadataByPath(nodeHandle.path)?.isDefaultLibrary === true;
  };

  const isPureDefaultLibrarySymbol = (sym: TsSymbol | undefined): boolean => {
    assertActive();
    if (!sym || sym.declarations.length === 0) return false;
    return sym.declarations.every((d) => isFromDefaultLibrary(d));
  };

  const hasDefaultLibraryDeclaration = (sym: TsSymbol | undefined): boolean => {
    assertActive();
    if (!sym) return false;
    return sym.declarations.some((d) => isFromDefaultLibrary(d));
  };

  const isAnyType = (t: Type): boolean => (t.flags & TypeFlags.Any) !== 0 && !isErrorType(t);

  const isEvolvingArrayType = (t: Type): boolean =>
    t.isObjectType() && (t.objectFlags & ObjectFlags.EvolvingArray) !== 0;

  // shortcut: catch tsgo 7.0.2 empty-tuple TypeReference panic at IPC boundary; remove once upstream tsgo fixes newTypeResponse
  const isTsgoEmptyTuplePanic = (err: unknown): boolean =>
    err instanceof Error && err.message.includes("not *checker.TupleType");

  const getTupleTarget = (type: Type): TupleType | undefined => {
    if (type.isTupleType()) return type;
    if (type.isTypeReference()) {
      const target = type.getTarget();
      if (target.isTupleType()) return target;
    }
    return undefined;
  };

  const getDeclaredSymbolType = (sym: TsSymbol): Type | undefined => {
    assertActive();
    if (symTypeCache.has(sym.id)) return symTypeCache.get(sym.id);
    let res: Type | undefined;
    try {
      res = checker.getTypeOfSymbol(sym);
    } catch (err) {
      if (isTsgoEmptyTuplePanic(err)) res = undefined;
      else throw err;
    }
    symTypeCache.set(sym.id, res);
    return res;
  };

  const getNonNullableType = (t: Type): Type => {
    assertActive();
    if ((t.flags & MAYBE_NULLABLE_MASK) === 0) return t;
    const hit = nonNullableCache.get(t.id);
    if (hit !== undefined) return hit;
    const nn = checker.getNonNullableType(t) ?? t;
    nonNullableCache.set(t.id, nn);
    return nn;
  };

  const getPropertyOfType = (type: Type, name: string): TsSymbol | undefined => {
    assertActive();
    return checker.getPropertyOfType(getNonNullableType(type), name);
  };

  const getTypeArguments = (type: TypeReference): readonly (Type | undefined)[] => {
    assertActive();
    const hit = typeArgsCache.get(type.id);
    if (hit !== undefined) return hit;
    let res: readonly (Type | undefined)[];
    try {
      res = checker.getTypeArguments(type);
    } catch (err) {
      if (!isTsgoEmptyTuplePanic(err)) throw err;
      const tupleTarget = getTupleTarget(type);
      const flags = tupleTarget?.elementFlags;
      if (!flags) {
        res = [];
      } else {
        res = flags.map((_, i) => {
          const sym = getPropertyOfType(type, String(i));
          return sym ? getDeclaredSymbolType(sym) : undefined;
        });
      }
    }
    typeArgsCache.set(type.id, res);
    return res;
  };

  const fetchTypesResilient = (batch: readonly Node[]): (Type | undefined)[] => {
    if (batch.length === 0) return [];
    try {
      return [...checker.getTypeAtLocation(batch)];
    } catch (err) {
      if (!isTsgoEmptyTuplePanic(err)) throw err;
      if (batch.length === 1) return [undefined];
      const mid = batch.length >> 1;
      return [
        ...fetchTypesResilient(batch.slice(0, mid)),
        ...fetchTypesResilient(batch.slice(mid)),
      ];
    }
  };

  const getTypeAtLocation = (node: Node): Type | undefined => {
    assertActive();
    if (typeAtLocCache.has(node)) return typeAtLocCache.get(node);
    let res: Type | undefined;
    try {
      res = checker.getTypeAtLocation(node);
    } catch (err) {
      if (isTsgoEmptyTuplePanic(err)) res = undefined;
      else throw err;
    }
    typeAtLocCache.set(node, res);
    return res;
  };

  const getSymbolAtLocation = (node: Node): TsSymbol | undefined => {
    assertActive();
    if (symAtLocCache.has(node)) return symAtLocCache.get(node);
    const res = checker.getSymbolAtLocation(node);
    symAtLocCache.set(node, res);
    return res;
  };

  const getTypeFromTypeNode = (node: ast.TypeNode): Type | undefined => {
    assertActive();
    if (typeFromNodeCache.has(node)) return typeFromNodeCache.get(node);
    let res: Type | undefined;
    try {
      res = checker.getTypeFromTypeNode(node);
    } catch (err) {
      if (isTsgoEmptyTuplePanic(err)) res = undefined;
      else throw err;
    }
    typeFromNodeCache.set(node, res);
    return res;
  };

  const isAssignableTo = (source: Type, target: Type): boolean => {
    assertActive();
    try {
      return checker.isTypeAssignableTo(source, target);
    } catch (err) {
      if (isTsgoEmptyTuplePanic(err)) return false;
      throw err;
    }
  };

  // Cycle-safe top-level type.id cache: recursive calls may read completed root entries,
  // but only the outermost root call writes to the cache so cycle back-edges never pollute it.
  const makeCachedTypePredicate = (
    evalRoot: (
      root: Type,
      seen: Set<number>,
      cache: Map<number, boolean>,
    ) => boolean,
  ): ((type: Type) => boolean) => {
    assertActive();
    const cache = new Map<number, boolean>();
    return (root: Type): boolean => {
      assertActive();
      const hit = cache.get(root.id);
      if (hit !== undefined) return hit;
      const res = evalRoot(root, new Set<number>(), cache);
      cache.set(root.id, res);
      return res;
    };
  };

  const resolveAliased = (sym: TsSymbol): TsSymbol => {
    assertActive();
    if ((sym.flags & SymbolFlags.Alias) === 0) return sym;
    const hit = aliasedSymCache.get(sym.id);
    if (hit !== undefined) return hit;
    const aliased = checker.getAliasedSymbol(sym);
    const resolved = checker.isUnknownSymbol(aliased) ? sym : aliased;
    aliasedSymCache.set(sym.id, resolved);
    return resolved;
  };

  return {
    get timings() {
      return timingsRef.current;
    },
    get checker() {
      assertActive();
      return checker;
    },
    get emitter() {
      assertActive();
      return emitter;
    },
    getSourceFile(filePath) {
      assertActive();
      return program.getSourceFile(resolveRealpath(filePath)) ?? program.getSourceFile(resolve(filePath));
    },
    getAmbientCDeclFiles() {
      assertActive();
      if (ambientCDeclFilesCache !== undefined) return ambientCDeclFilesCache;
      const out: SourceFile[] = [];
      for (const name of program.getSourceFileNames()) {
        if (!name.toLowerCase().endsWith(".c.d.ts")) continue;
        const sf = program.getSourceFile(name);
        if (sf) out.push(sf);
      }
      ambientCDeclFilesCache = out;
      return out;
    },
    getSyntacticDiagnostics(filePath) {
      assertActive();
      return program.getSyntacticDiagnostics(resolveProgramFile(filePath)).map((d) => ({
        pos: d.pos,
        end: d.end,
        code: d.code,
        text: d.text,
      }));
    },
    getSemanticDiagnostics(filePath) {
      assertActive();
      const s0 = performance.now();
      const raw = program.getSemanticDiagnostics(resolveProgramFile(filePath));
      const s1 = performance.now();
      return {
        diags: raw.map((d) => ({ pos: d.pos, end: d.end, code: d.code, text: d.text })),
        elapsedMs: s1 - s0,
      };
    },
    batchGetTypes(nodes) {
      assertActive();
      if (nodes.length === 0) return { types: [], elapsedMs: 0 };
      const missing: Node[] = [];
      const seenMissing = new Set<Node>();
      for (const n of nodes) {
        if (!typeAtLocCache.has(n) && !seenMissing.has(n)) {
          seenMissing.add(n);
          missing.push(n);
        }
      }
      let elapsedMs = 0;
      if (missing.length > 0) {
        const b0 = performance.now();
        const fetched = fetchTypesResilient(missing);
        elapsedMs = performance.now() - b0;
        for (let i = 0; i < missing.length; i++) {
          typeAtLocCache.set(missing[i]!, fetched[i]);
        }
      }
      return { types: nodes.map((n) => typeAtLocCache.get(n)), elapsedMs };
    },
    batchGetSymbols(nodes) {
      assertActive();
      if (nodes.length === 0) return { symbols: [], elapsedMs: 0 };
      const missing: Node[] = [];
      const seenMissing = new Set<Node>();
      for (const n of nodes) {
        if (!symAtLocCache.has(n) && !seenMissing.has(n)) {
          seenMissing.add(n);
          missing.push(n);
        }
      }
      let elapsedMs = 0;
      if (missing.length > 0) {
        const b0 = performance.now();
        const fetched = checker.getSymbolAtLocation(missing);
        elapsedMs = performance.now() - b0;
        for (let i = 0; i < missing.length; i++) {
          symAtLocCache.set(missing[i]!, fetched[i]);
        }
      }
      return { symbols: nodes.map((n) => symAtLocCache.get(n)), elapsedMs };
    },
    isFromDefaultLibrary,
    isPureDefaultLibrarySymbol,
    hasDefaultLibraryDeclaration,
    isTriadCorePath: (p) => checkIsTriadCorePath(p, corePathCache),
    getHostCapsType() {
      assertActive();
      if (hostCapsTypeCached) return hostCapsTypeValue;
      let found: Type | undefined;
      for (const name of program.getSourceFileNames()) {
        if (!checkIsTriadCorePath(name, corePathCache)) continue;
        const real = resolveRealpath(name);
        if (/[/\\]internal(?:-[a-z0-9-]+)?\.(?:ts|js|d\.ts)$/.test(real)) {
          continue;
        }
        const coreSf = program.getSourceFile(name);
        const modSym = coreSf ? getSymbolAtLocation(coreSf) : undefined;
        const hcSym = modSym ? checker.getMemberInModuleExports(modSym, "HostCaps") : undefined;
        if (hcSym) {
          const t = checker.getDeclaredTypeOfSymbol(hcSym);
          if (t && !isErrorType(t)) {
            found = t;
            break;
          }
        }
      }
      hostCapsTypeCached = true;
      hostCapsTypeValue = found;
      return found;
    },
    isErrorType: (t) => isErrorType(t),
    isAnyType,
    isUnknownType: (t) => (t.flags & TypeFlags.Unknown) !== 0,
    isEvolvingArrayType,
    getTupleTarget,
    getSymbolAtLocation,
    getShorthandValueSymbol: (node) => {
      assertActive();
      return checker.getShorthandAssignmentValueSymbol(node);
    },
    getDeclaredSymbolType,
    getDeclaredTypeOfNode(node) {
      assertActive();
      const sym = getSymbolAtLocation(node);
      if (!sym) return undefined;
      const t = checker.getDeclaredTypeOfSymbol(sym);
      return isErrorType(t) ? undefined : t;
    },
    getTypeAtLocation,
    getTypeFromTypeNode,
    getNonNullableType,
    getTypeArguments,
    isAssignableTo,
    resolveAliased,
    getPropertyOfType,
    typeToString: (t, enclosingDecl) => {
      assertActive();
      return checker.typeToString(t, enclosingDecl, NodeBuilderFlags.NoTruncation);
    },
    makeCachedTypePredicate,
    close: onClose,
  };
}

function makeVirtualConfigJson(dir: string, files: ReadonlySet<string>): string {
  const fallbackPaths = listBundledTriadTypePaths(dir);
  const compilerOptions: Record<string, unknown> = {
    target: "ES2024",
    lib: ["ES2024", "ESNext.Disposable"],
    module: "ESNext",
    moduleResolution: "Bundler",
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    allowImportingTsExtensions: true,
    noEmit: true,
    types: [],
    ...(Object.keys(fallbackPaths).length > 0 ? { paths: fallbackPaths } : {}),
  };
  return JSON.stringify(
    {
      compilerOptions,
      files: [...files].sort(),
    },
    null,
    2,
  );
}

export const REL_IMPORT_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[^"'`]*?\s+from\s+)?["'](\.\.?\/[^"'`]+)["']|\bimport\s*\(\s*["'](\.\.?\/[^"'`]+)["']\s*\)/g;

export function relativeImportCandidates(fromDir: string, spec: string): string[] {
  const base = resolve(fromDir, spec);
  return [
    base,
    ...(spec.endsWith(".js") || spec.endsWith(".mjs") ? [base.replace(/\.(?:m?js)$/, ".ts")] : []),
    `${base}.ts`,
    join(base, "index.ts"),
    `${base}.d.ts`,
  ];
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

interface VirtualDiscoveryFs {
  readonly readText: (p: string) => string | undefined;
  readonly fileExists: (p: string) => boolean;
  readonly listDirFiles: (dir: string) => readonly string[];
}

/** Discovers all `*.c.d.ts` ambient C declaration files across `rootFiles`' local relative-import graph directories. */
function discoverVirtualCDeclFiles(
  rootFiles: Iterable<string>,
  fsOps: VirtualDiscoveryFs,
): Set<string> {
  const dirs = new Set<string>();
  const visitedTs = new Set<string>();
  const queue: string[] = [];
  for (const f of rootFiles) {
    const canon = safeRealpath(f);
    dirs.add(dirname(canon));
    if (!visitedTs.has(canon) && !canon.toLowerCase().endsWith(".d.ts")) {
      visitedTs.add(canon);
      queue.push(canon);
    }
  }
  while (queue.length > 0) {
    const cur = queue.pop()!;
    const src = fsOps.readText(cur);
    if (src === undefined) continue;
    const curDir = dirname(cur);
    REL_IMPORT_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = REL_IMPORT_RE.exec(src)) !== null) {
      const spec = m[1] ?? m[2];
      if (!spec) continue;
      for (const c of relativeImportCandidates(curDir, spec)) {
        if (!fsOps.fileExists(c)) continue;
        const real = safeRealpath(c);
        dirs.add(dirname(real));
        if (!visitedTs.has(real) && !real.toLowerCase().endsWith(".d.ts")) {
          visitedTs.add(real);
          queue.push(real);
        }
        break;
      }
    }
  }
  const cdecls = new Set<string>();
  for (const d of dirs) {
    for (const full of fsOps.listDirFiles(d)) {
      if (full.toLowerCase().endsWith(".c.d.ts")) {
        cdecls.add(safeRealpath(full));
      }
    }
  }
  return cdecls;
}

export function createTsSession(cwd?: string): TsHostSession {
  // Keep user overlays strictly separate from `virtualFiles` (`.triad.virtual.tsconfig.json`)
  // so overlaid `tsconfig.json` files still undergo `validateTsConfig` (`E7003`).
  const VIRTUAL_TSCONFIG_SUFFIX = ".triad.virtual.tsconfig.json";
  const isWin = process.platform === "win32";
  const toTsgoPath = (p: string): string => (isWin ? p.replaceAll("\\", "/") : p);
  const nativeKey = (nativeCanon: string): string => (isWin ? nativeCanon.toLowerCase() : nativeCanon);
  const computeNativeRealpath = (p: string): string => {
    if (!isWin) return safeRealpath(p);
    const abs = resolve(p);
    try {
      return realpathSync.native(abs);
    } catch {
      const tail: string[] = [];
      let cur = abs;
      while (true) {
        const parent = dirname(cur);
        if (parent === cur) return abs;
        tail.push(basename(cur));
        cur = parent;
        try {
          return join(realpathSync.native(cur), ...tail.reverse());
        } catch {
          // continue walking up until an existing ancestor is found
        }
      }
    }
  };
  const virtualFiles = new Map<string, string>();
  const corePathCache = new Map<string, boolean>();
  const realpathCache = new Map<string, string>();
  const nativeRealpathCache = new Map<string, string>();

  const sessionRealpath = (p: string): string => {
    const hit = realpathCache.get(p);
    if (hit !== undefined) return hit;
    const real = safeRealpath(p);
    if (realpathCache.size < 8192) realpathCache.set(p, real);
    return real;
  };

  const sessionNativeRealpath = (p: string): string => {
    if (!isWin) return sessionRealpath(p);
    const hit = nativeRealpathCache.get(p);
    if (hit !== undefined) return hit;
    const real = computeNativeRealpath(p);
    if (nativeRealpathCache.size < 8192) nativeRealpathCache.set(p, real);
    return real;
  };

  const lookupKey = (p: string): string => nativeKey(sessionNativeRealpath(p));
  const getVirtualFile = (p: string): string | undefined => virtualFiles.get(lookupKey(p));
  const hasVirtualFile = (p: string): boolean => virtualFiles.has(lookupKey(p));
  const setVirtualFile = (p: string, json: string): void => {
    virtualFiles.set(lookupKey(p), json);
  };
  const deleteVirtualFile = (p: string): boolean => virtualFiles.delete(lookupKey(p));
  const userOverlays = new Map<
    string,
    { readonly canon: string; readonly nativeCanon: string; readonly text: string }
  >();

  const prefixOfDir = (canonDir: string): string =>
    canonDir.endsWith(sep) ? canonDir : `${canonDir}${sep}`;

  const readOverlayFile = (p: string): string | undefined => {
    const canon = sessionRealpath(p);
    const overlaid = userOverlays.get(lookupKey(canon))?.text;
    if (overlaid !== undefined) return overlaid;
    try {
      return readFileSync(canon, "utf8");
    } catch {
      return undefined;
    }
  };

  const overlayFileExists = (p: string): boolean => {
    const canon = sessionRealpath(p);
    if (userOverlays.has(lookupKey(canon))) return true;
    try {
      return existsSync(canon) && statSync(canon).isFile();
    } catch {
      return false;
    }
  };

  const listOverlayDirFiles = (dir: string): string[] => {
    const canonDir = sessionRealpath(dir);
    const out = new Set<string>();
    try {
      for (const ent of readdirSync(canonDir)) {
        const full = join(canonDir, ent);
        try {
          if (statSync(full).isFile()) out.add(sessionRealpath(full));
        } catch {
          // ignore transient fs errors
        }
      }
    } catch {
      // ignore non-existent dir on disk (may have overlay-only files)
    }
    if (userOverlays.size > 0) {
      const normPrefix = nativeKey(prefixOfDir(sessionNativeRealpath(canonDir)));
      for (const [normKey, entry] of userOverlays) {
        if (normKey.startsWith(normPrefix) && normKey.indexOf(sep, normPrefix.length) < 0) {
          out.add(entry.canon);
        }
      }
    }
    return [...out];
  };

  const virtualFsOps: VirtualDiscoveryFs = {
    readText: readOverlayFile,
    fileExists: overlayFileExists,
    listDirFiles: listOverlayDirFiles,
  };

  const fs: FileSystem = {
    readFile(fileName) {
      if (userOverlays.size > 0) {
        const hit = userOverlays.get(lookupKey(fileName))?.text;
        if (hit !== undefined) return hit;
      }
      if (virtualFiles.size > 0 && fileName.toLowerCase().endsWith(VIRTUAL_TSCONFIG_SUFFIX)) {
        return getVirtualFile(fileName);
      }
      return undefined;
    },
    fileExists(fileName) {
      if (userOverlays.size > 0 && userOverlays.has(lookupKey(fileName))) {
        return true;
      }
      if (virtualFiles.size > 0 && fileName.toLowerCase().endsWith(VIRTUAL_TSCONFIG_SUFFIX)) {
        if (hasVirtualFile(fileName)) return true;
      }
      return undefined;
    },
    directoryExists(directoryName) {
      if (userOverlays.size === 0) return undefined;
      const normPrefix = nativeKey(prefixOfDir(sessionNativeRealpath(directoryName)));
      for (const normKey of userOverlays.keys()) {
        if (normKey.startsWith(normPrefix)) return true;
      }
      return undefined;
    },
    realpath(p) {
      if (userOverlays.size === 0) return undefined;
      const nativeCanon = sessionNativeRealpath(p);
      const norm = nativeKey(nativeCanon);
      if (userOverlays.has(norm)) return toTsgoPath(sessionRealpath(p));
      const normPrefix = nativeKey(prefixOfDir(nativeCanon));
      for (const key of userOverlays.keys()) {
        if (key.startsWith(normPrefix)) return toTsgoPath(sessionRealpath(p));
      }
      return undefined;
    },
    getAccessibleEntries(directoryName) {
      if (userOverlays.size === 0) return undefined;
      const canonDir = sessionRealpath(directoryName);
      const nativeDir = sessionNativeRealpath(directoryName);
      const rawNativePrefix = prefixOfDir(nativeDir);
      const normPrefix = nativeKey(rawNativePrefix);
      const overlayFiles = new Set<string>();
      const overlayDirs = new Set<string>();
      for (const [normKey, entry] of userOverlays) {
        if (!normKey.startsWith(normPrefix)) continue;
        const relSource =
          entry.nativeCanon.length === normKey.length && rawNativePrefix.length === normPrefix.length
            ? entry.nativeCanon
            : normKey;
        const rel = relSource.slice(normPrefix.length);
        const slash = rel.indexOf(sep);
        if (slash < 0) {
          if (rel.length > 0) overlayFiles.add(rel);
        } else if (slash > 0) {
          overlayDirs.add(rel.slice(0, slash));
        }
      }
      if (overlayFiles.size === 0 && overlayDirs.size === 0) return undefined;
      try {
        for (const ent of readdirSync(canonDir, { withFileTypes: true })) {
          if (ent.isFile()) {
            overlayFiles.add(ent.name);
          } else if (ent.isDirectory()) {
            overlayDirs.add(ent.name);
          } else if (ent.isSymbolicLink()) {
            try {
              const st = statSync(join(canonDir, ent.name));
              if (st.isFile()) overlayFiles.add(ent.name);
              else if (st.isDirectory()) overlayDirs.add(ent.name);
            } catch {
              // ignore broken symlinks
            }
          }
        }
      } catch {
        // ignore ENOENT / ENOTDIR for virtual-only directories
      }
      return { files: [...overlayFiles], directories: [...overlayDirs] };
    },
  };

  let api: API | undefined;
  let apiHasFs = false;
  let snap: Snapshot | undefined;
  let pendingStartupMs = 0;
  let snapshotState = { active: true };
  const cachedHostsByCfg = new Map<
    string,
    { readonly host: TsProjectHost; readonly timingsRef: { current: HostTimings } }
  >();
  const openedRealProjects = new Set<string>();
  const excludedFromRealProject = new Map<string, Set<string>>();
  const virtualByDir = new Map<
    string,
    { configPath: string; files: Set<string>; cdecls: Set<string> }
  >();
  const recentConfigs: string[] = [];

  const touchRecentConfig = (cfgPath: string): void => {
    const idx = recentConfigs.indexOf(cfgPath);
    if (idx >= 0) recentConfigs.splice(idx, 1);
    recentConfigs.push(cfgPath);
  };

  const removeRecentConfig = (cfgPath: string): void => {
    const idx = recentConfigs.indexOf(cfgPath);
    if (idx >= 0) recentConfigs.splice(idx, 1);
  };

  const findReusableProjectConfig = (
    realFile: string,
    preferredConfigs: Iterable<string>,
  ): string | undefined => {
    if (!snap) return undefined;
    const seen = new Set<string>();
    const checkCandidate = (cfg: string): string | undefined => {
      if (seen.has(cfg)) return undefined;
      seen.add(cfg);
      const project = snap?.getProject(cfg);
      if (!project?.program.getSourceFile(realFile)) return undefined;
      if (hasVirtualFile(cfg)) {
        const realDir = dirname(realFile);
        const vEntry = virtualByDir.get(realDir);
        if (vEntry && vEntry.configPath === cfg && vEntry.files.has(realFile)) {
          if (findNearestTsconfig(realDir, overlayFileExists) !== undefined) {
            return undefined;
          }
        }
      } else {
        const cfgDir = dirname(cfg);
        if (
          isPathInsideDir(realFile, cfgDir) &&
          findCloserTsconfigUnder(dirname(realFile), cfgDir, overlayFileExists) !== undefined
        ) {
          return undefined;
        }
      }
      return cfg;
    };
    for (const cfg of preferredConfigs) {
      const hit = checkCandidate(cfg);
      if (hit) return hit;
    }
    for (let i = recentConfigs.length - 1; i >= 0; i--) {
      const hit = checkCandidate(recentConfigs[i]!);
      if (hit) return hit;
    }
    return undefined;
  };

  const invalidateCurrentSnapshotHosts = (): void => {
    snapshotState.active = false;
    snapshotState = { active: true };
    cachedHostsByCfg.clear();
  };

  const markExcluded = (cfg: string, realFile: string): void => {
    let set = excludedFromRealProject.get(cfg);
    if (!set) {
      set = new Set<string>();
      excludedFromRealProject.set(cfg, set);
    }
    set.add(realFile);
  };

  const ensureApi = (needFs = false): API => {
    if (!api) {
      const useFs = needFs || userOverlays.size > 0 || virtualFiles.size > 0;
      const t0 = performance.now();
      const apiCwd = toTsgoPath(cwd ? sessionRealpath(cwd) : process.cwd());
      api = new API(useFs ? { cwd: apiCwd, fs } : { cwd: apiCwd });
      apiHasFs = useFs;
      pendingStartupMs = performance.now() - t0;
    }
    return api;
  };

  type SnapshotParams = NonNullable<Parameters<API["updateSnapshot"]>[0]>;
  const normalizeWireDocs = (
    docs: SnapshotParams["openProjects"],
  ): SnapshotParams["openProjects"] =>
    docs?.map((d) => (typeof d === "string" ? toTsgoPath(d) : d));
  const normalizeWireParams = (params: Parameters<API["updateSnapshot"]>[0]): Parameters<API["updateSnapshot"]>[0] => {
    if (!isWin || !params) return params;
    const fc = params.fileChanges;
    const wireFc =
      fc && ("created" in fc || "changed" in fc || "deleted" in fc)
        ? {
            ...(fc.created !== undefined ? { created: normalizeWireDocs(fc.created) } : {}),
            ...(fc.changed !== undefined ? { changed: normalizeWireDocs(fc.changed) } : {}),
            ...(fc.deleted !== undefined ? { deleted: normalizeWireDocs(fc.deleted) } : {}),
          }
        : fc;
    return {
      ...params,
      ...(params.openProject !== undefined ? { openProject: toTsgoPath(params.openProject) } : {}),
      ...(params.openProjects !== undefined ? { openProjects: normalizeWireDocs(params.openProjects) } : {}),
      ...(params.closeProjects !== undefined ? { closeProjects: normalizeWireDocs(params.closeProjects) } : {}),
      ...(wireFc !== undefined ? { fileChanges: wireFc } : {}),
    };
  };

  const applySnapshotUpdate = (
    params: Parameters<API["updateSnapshot"]>[0],
    needFs = false,
  ): { readonly snap: Snapshot; readonly elapsedMs: number } => {
    const wantsFs = needFs || userOverlays.size > 0 || virtualFiles.size > 0;
    let effectiveParams = params;
    let upgradedFromNoFs = false;
    if (api && !apiHasFs && wantsFs) {
      upgradedFromNoFs = true;
      const closedSet = new Set(params?.closeProjects ?? []);
      const reopenProjects = [...openedRealProjects].filter((p) => !closedSet.has(p));
      invalidateCurrentSnapshotHosts();
      snap?.dispose();
      snap = undefined;
      api.close();
      api = undefined;
      apiHasFs = false;
      const mergedOpen = [...new Set([...reopenProjects, ...(params?.openProjects ?? [])])];
      effectiveParams = mergedOpen.length > 0 ? { openProjects: mergedOpen } : {};
    }
    const client = ensureApi(wantsFs);
    const prev = snap;
    const t0 = performance.now();
    let next: Snapshot;
    try {
      next = client.updateSnapshot(normalizeWireParams(effectiveParams));
    } catch (err) {
      if (upgradedFromNoFs) {
        openedRealProjects.clear();
        excludedFromRealProject.clear();
        recentConfigs.length = 0;
      }
      throw err;
    }
    const elapsedMs = performance.now() - t0;
    invalidateCurrentSnapshotHosts();
    snap = next;
    prev?.dispose();
    return { snap: next, elapsedMs };
  };

  const applyVirtualFsUpdate = (
    updates: ReadonlyMap<string, string | undefined>,
    params: Parameters<API["updateSnapshot"]>[0],
  ): number => {
    const prevSnapshots: [string, string | undefined][] = [];
    for (const [cfgPath, nextJson] of updates) {
      prevSnapshots.push([cfgPath, getVirtualFile(cfgPath)]);
      if (nextJson === undefined) deleteVirtualFile(cfgPath);
      else setVirtualFile(cfgPath, nextJson);
    }
    try {
      return applySnapshotUpdate(params).elapsedMs;
    } catch (err) {
      for (const [cfgPath, prevJson] of prevSnapshots) {
        if (prevJson === undefined) deleteVirtualFile(cfgPath);
        else setVirtualFile(cfgPath, prevJson);
      }
      throw err;
    }
  };

  const invalidateFilesImpl = (filePaths: readonly string[]): void => {
    realpathCache.clear();
    nativeRealpathCache.clear();
    if (!api || filePaths.length === 0) return;
    const realPaths = [...new Set(filePaths.map((p) => sessionRealpath(p)))];
    const closeProjects: string[] = [];
    const closedRealConfigs: string[] = [];
    const createdFiles: string[] = [];
    const deletedFiles: string[] = [];
    const changedFiles: string[] = [];
    const virtualRemovalsByDir = new Map<string, Set<string>>();

    for (const realPath of realPaths) {
      if (!overlayFileExists(realPath)) {
        deletedFiles.push(realPath);
        if (openedRealProjects.has(realPath)) {
          closeProjects.push(realPath);
          closedRealConfigs.push(realPath);
        } else {
          const vDir = dirname(realPath);
          if (virtualByDir.get(vDir)?.files.has(realPath)) {
            let set = virtualRemovalsByDir.get(vDir);
            if (!set) {
              set = new Set<string>();
              virtualRemovalsByDir.set(vDir, set);
            }
            set.add(realPath);
          }
        }
      } else {
        const isLoaded = [...(snap?.getProjects() ?? [])].some(
          (p) => p.program.getSourceFile(realPath) !== undefined,
        );
        const isJsonInRealProject =
          openedRealProjects.size > 0 && realPath.toLowerCase().endsWith(".json");
        if (
          !openedRealProjects.has(realPath) &&
          !hasVirtualFile(realPath) &&
          !isLoaded &&
          !isJsonInRealProject
        ) {
          createdFiles.push(realPath);
        } else {
          changedFiles.push(realPath);
        }
      }
    }

    if (isWin && openedRealProjects.size > 0 && (createdFiles.length > 0 || deletedFiles.length > 0)) {
      invalidateCurrentSnapshotHosts();
      snap?.dispose();
      snap = undefined;
      api.close();
      api = undefined;
      apiHasFs = false;
      openedRealProjects.clear();
      excludedFromRealProject.clear();
      virtualByDir.clear();
      virtualFiles.clear();
      recentConfigs.length = 0;
      corePathCache.clear();
      return;
    }

    const virtualFsUpdates = new Map<string, string | undefined>();
    const nextVirtualEntries = new Map<
      string,
      { configPath: string; files: Set<string>; cdecls: Set<string> } | undefined
    >();
    // Re-scan virtual projects whose root files changed/removed or whose directory tree may have added/removed *.c.d.ts.
    for (const [dir, existing] of virtualByDir) {
      const removed = virtualRemovalsByDir.get(dir);
      const nextFiles = new Set<string>(existing.files);
      let modified = false;
      if (removed) {
        for (const f of removed) {
          if (nextFiles.delete(f)) modified = true;
        }
      }
      const nextCDecls =
        nextFiles.size > 0 ? discoverVirtualCDeclFiles(nextFiles, virtualFsOps) : new Set<string>();
      if (!sameStringSet(existing.cdecls, nextCDecls)) {
        modified = true;
        for (const c of nextCDecls) {
          if (!existing.cdecls.has(c) && !createdFiles.includes(c)) {
            const isLoaded = [...(snap?.getProjects() ?? [])].some(
              (p) => p.program.getSourceFile(c) !== undefined,
            );
            if (!isLoaded) createdFiles.push(c);
          }
        }
      }
      if (!modified) continue;
      if (nextFiles.size === 0) {
        closeProjects.push(existing.configPath);
        deletedFiles.push(existing.configPath);
        virtualFsUpdates.set(existing.configPath, undefined);
        nextVirtualEntries.set(dir, undefined);
      } else {
        changedFiles.push(existing.configPath);
        const allFiles = new Set<string>([...nextFiles, ...nextCDecls]);
        virtualFsUpdates.set(existing.configPath, makeVirtualConfigJson(dir, allFiles));
        nextVirtualEntries.set(dir, { configPath: existing.configPath, files: nextFiles, cdecls: nextCDecls });
      }
    }

    if (
      deletedFiles.length > 0 ||
      createdFiles.length > 0 ||
      realPaths.some((p) => p.endsWith("package.json"))
    ) {
      corePathCache.clear();
    }

    api.clearSourceFileCache();
    const fileChanges: { created?: string[]; changed?: string[]; deleted?: string[] } = {};
    if (createdFiles.length > 0) fileChanges.created = createdFiles;
    if (changedFiles.length > 0) fileChanges.changed = changedFiles;
    if (deletedFiles.length > 0) fileChanges.deleted = deletedFiles;
    applyVirtualFsUpdate(virtualFsUpdates, {
      ...(closeProjects.length > 0 ? { closeProjects } : {}),
      ...(createdFiles.length > 0 || changedFiles.length > 0 || deletedFiles.length > 0
        ? { fileChanges }
        : {}),
    });

    for (const cfg of closeProjects) {
      removeRecentConfig(cfg);
    }
    for (const cfg of closedRealConfigs) {
      openedRealProjects.delete(cfg);
      excludedFromRealProject.delete(cfg);
    }
    for (const realPath of realPaths) {
      if (excludedFromRealProject.has(realPath)) {
        excludedFromRealProject.delete(realPath);
      } else {
        for (const set of excludedFromRealProject.values()) {
          set.delete(realPath);
        }
      }
    }
    for (const [dir, nextEntry] of nextVirtualEntries) {
      if (nextEntry === undefined) virtualByDir.delete(dir);
      else virtualByDir.set(dir, nextEntry);
    }
  };

  return {
    openForFiles(filePaths, explicitTsconfig) {
      realpathCache.clear();
      nativeRealpathCache.clear();
      const normalized = filePaths.map((f) => ({ absFile: resolve(f), realFile: sessionRealpath(f) }));
      const absExplicit = explicitTsconfig ? sessionRealpath(explicitTsconfig) : undefined;
      let snapshotMs = 0;

      const assignedConfigByReal = new Map<string, string>();
      const matchedConfigs: string[] = [];

      const openBatch = (
        batch: readonly { readonly absFile: string; readonly realFile: string }[],
      ): void => {
        const candidateConfigByReal = new Map<string, string | undefined>();
        const neededRealConfigs = new Set<string>();
        for (const { realFile } of batch) {
          if (assignedConfigByReal.has(realFile)) continue;
          if (!absExplicit) {
            const reused = findReusableProjectConfig(realFile, matchedConfigs);
            if (reused) {
              assignedConfigByReal.set(realFile, reused);
              matchedConfigs.push(reused);
              continue;
            }
          }
          const cfg = absExplicit ?? findNearestTsconfig(dirname(realFile), overlayFileExists);
          candidateConfigByReal.set(realFile, cfg);
          if (cfg && !openedRealProjects.has(cfg)) {
            neededRealConfigs.add(cfg);
          }
        }

        const needsVirtualNow = [...candidateConfigByReal.values()].some((c) => c === undefined);
        if (
          (neededRealConfigs.size > 0 || (!snap && !needsVirtualNow)) &&
          (candidateConfigByReal.size > 0 || !snap)
        ) {
          snapshotMs += applySnapshotUpdate(
            neededRealConfigs.size > 0 ? { openProjects: [...neededRealConfigs] } : {},
            needsVirtualNow,
          ).elapsedMs;
          for (const cfg of neededRealConfigs) {
            openedRealProjects.add(cfg);
          }
        }

        // If an already-opened real project does not yet contain a newly created file on disk or in overlays,
        // refresh once with `fileChanges.created` unless this file was already recorded as excluded.
        const newlyCreatedForRealProjects = new Set<string>();
        for (const { realFile } of batch) {
          const realCfg = candidateConfigByReal.get(realFile);
          if (!realCfg || neededRealConfigs.has(realCfg)) continue;
          if (excludedFromRealProject.get(realCfg)?.has(realFile)) continue;
          const project = snap?.getProject(realCfg);
          if (!project?.program.getSourceFile(realFile) && overlayFileExists(realFile)) {
            newlyCreatedForRealProjects.add(realFile);
          }
        }
        if (newlyCreatedForRealProjects.size > 0) {
          api?.clearSourceFileCache();
          snapshotMs += applySnapshotUpdate({
            fileChanges: { created: [...newlyCreatedForRealProjects] },
          }).elapsedMs;
        }

        const neededVirtualByDir = new Map<string, Set<string>>();
        const promotedFromVirtualByDir = new Map<string, Set<string>>();

        for (const { realFile } of batch) {
          if (assignedConfigByReal.has(realFile)) continue;
          const realCfg = candidateConfigByReal.get(realFile);
          if (realCfg) {
            const project = snap?.getProject(realCfg);
            if (project?.program.getSourceFile(realFile)) {
              excludedFromRealProject.get(realCfg)?.delete(realFile);
              assignedConfigByReal.set(realFile, realCfg);
              matchedConfigs.push(realCfg);
              const vDir = dirname(realFile);
              if (virtualByDir.get(vDir)?.files.has(realFile)) {
                let set = promotedFromVirtualByDir.get(vDir);
                if (!set) {
                  set = new Set<string>();
                  promotedFromVirtualByDir.set(vDir, set);
                }
                set.add(realFile);
              }
              continue;
            }
            if (absExplicit) {
              throw new Error(`ts-host: source file not found in project: ${realFile}`);
            }
            markExcluded(realCfg, realFile);
          }
          const dir = dirname(realFile);
          let dirSet = neededVirtualByDir.get(dir);
          if (!dirSet) {
            dirSet = new Set<string>();
            neededVirtualByDir.set(dir, dirSet);
          }
          dirSet.add(realFile);
        }

        // Compute pending virtual project updates without mutating `virtualByDir` until snapshot succeeds.
        const openVirtual: string[] = [];
        const changedVirtual: string[] = [];
        const closeVirtual: string[] = [];
        const createdCDecls: string[] = [];
        const virtualFsUpdates = new Map<string, string | undefined>();
        const nextVirtualEntries = new Map<
          string,
          { configPath: string; files: Set<string>; cdecls: Set<string> } | undefined
        >();

        const affectedDirs = new Set<string>([
          ...neededVirtualByDir.keys(),
          ...promotedFromVirtualByDir.keys(),
        ]);

        for (const dir of affectedDirs) {
          const existing = virtualByDir.get(dir);
          const added = neededVirtualByDir.get(dir);
          const removed = promotedFromVirtualByDir.get(dir);
          const nextFiles = new Set<string>(existing?.files ?? []);
          let modified = !existing && (added?.size ?? 0) > 0;
          if (removed) {
            for (const f of removed) {
              if (nextFiles.delete(f)) modified = true;
            }
          }
          if (added) {
            for (const f of added) {
              if (!nextFiles.has(f)) {
                nextFiles.add(f);
                modified = true;
              }
            }
          }
          const configPath = existing?.configPath ?? join(dir, ".triad.virtual.tsconfig.json");
          if (added) {
            for (const f of added) {
              assignedConfigByReal.set(f, configPath);
              matchedConfigs.push(configPath);
            }
          }
          const nextCDecls =
            nextFiles.size > 0 ? discoverVirtualCDeclFiles(nextFiles, virtualFsOps) : new Set<string>();
          if (!sameStringSet(existing?.cdecls ?? new Set(), nextCDecls)) {
            modified = true;
            for (const c of nextCDecls) {
              if (!existing?.cdecls.has(c)) createdCDecls.push(c);
            }
          }
          if (!modified) continue;
          if (nextFiles.size === 0) {
            if (existing) {
              closeVirtual.push(configPath);
              virtualFsUpdates.set(configPath, undefined);
              nextVirtualEntries.set(dir, undefined);
            }
          } else {
            const allFiles = new Set<string>([...nextFiles, ...nextCDecls]);
            virtualFsUpdates.set(configPath, makeVirtualConfigJson(dir, allFiles));
            nextVirtualEntries.set(dir, { configPath, files: nextFiles, cdecls: nextCDecls });
            if (!existing) openVirtual.push(configPath);
            else changedVirtual.push(configPath);
          }
        }

        if (openVirtual.length > 0 || changedVirtual.length > 0 || closeVirtual.length > 0) {
          api?.clearSourceFileCache();
          const fileChanges: { created?: string[]; changed?: string[]; deleted?: string[] } = {};
          const created = [...openVirtual, ...createdCDecls];
          if (created.length > 0) fileChanges.created = created;
          if (changedVirtual.length > 0) fileChanges.changed = changedVirtual;
          if (closeVirtual.length > 0) fileChanges.deleted = closeVirtual;
          snapshotMs += applyVirtualFsUpdate(virtualFsUpdates, {
            ...(openVirtual.length > 0 ? { openProjects: openVirtual } : {}),
            ...(closeVirtual.length > 0 ? { closeProjects: closeVirtual } : {}),
            fileChanges,
          });
          for (const cfg of closeVirtual) {
            removeRecentConfig(cfg);
          }
          for (const [dir, nextEntry] of nextVirtualEntries) {
            if (nextEntry === undefined) virtualByDir.delete(dir);
            else virtualByDir.set(dir, nextEntry);
          }
        }
      };

      if (!absExplicit && normalized.length > 1) {
        const unmatched: { readonly absFile: string; readonly realFile: string }[] = [];
        for (const item of normalized) {
          const reused = findReusableProjectConfig(item.realFile, matchedConfigs);
          if (reused) {
            assignedConfigByReal.set(item.realFile, reused);
            matchedConfigs.push(reused);
          } else {
            unmatched.push(item);
          }
        }
        if (unmatched.length > 1) {
          const primaryDir = dirname(unmatched[0]!.realFile);
          const primaryGroup = unmatched.filter((u) => dirname(u.realFile) === primaryDir);
          const secondaryGroup = unmatched.filter((u) => dirname(u.realFile) !== primaryDir);
          if (secondaryGroup.length > 0) {
            openBatch(primaryGroup);
            openBatch(secondaryGroup);
          } else {
            openBatch(unmatched);
          }
        } else if (unmatched.length === 1 || !snap) {
          openBatch(unmatched);
        }
      } else {
        openBatch(normalized);
      }

      for (const cfgPath of matchedConfigs) {
        touchRecentConfig(cfgPath);
      }

      const currentSnap = snap!;
      const reportStartupMs = pendingStartupMs;
      pendingStartupMs = 0;
      const currentState = snapshotState;
      const hostsByFile = new Map<string, TsProjectHost>();
      const configDiagnostics: Diagnostic[] = [];
      const configDiagsByCfg = new Map<string, readonly Diagnostic[]>();
      const configDiagnosticsByFile = new Map<string, readonly Diagnostic[]>();

      for (const { absFile, realFile } of normalized) {
        const cfgPath = assignedConfigByReal.get(realFile)!;
        const project = currentSnap.getProject(cfgPath);
        if (!project) {
          throw new Error(`ts-host: failed to load project for ${cfgPath}`);
        }
        let cfgDiags = configDiagsByCfg.get(cfgPath);
        if (cfgDiags === undefined) {
          cfgDiags = hasVirtualFile(cfgPath)
            ? []
            : validateTsConfig(cfgPath, project.compilerOptions, readOverlayFile(cfgPath));
          configDiagsByCfg.set(cfgPath, cfgDiags);
          configDiagnostics.push(...cfgDiags);
        }
        configDiagnosticsByFile.set(absFile, cfgDiags);
        let cached = cachedHostsByCfg.get(cfgPath);
        if (!cached) {
          const timingsRef = { current: { startupMs: reportStartupMs, snapshotMs } };
          const host = buildProjectHost(
            project,
            timingsRef,
            () => {},
            () => currentState.active,
            corePathCache,
            sessionRealpath,
          );
          cached = { host, timingsRef };
          cachedHostsByCfg.set(cfgPath, cached);
        } else {
          cached.timingsRef.current = { startupMs: reportStartupMs, snapshotMs };
        }
        hostsByFile.set(absFile, cached.host);
      }

      return { hostsByFile, configDiagnostics, configDiagnosticsByFile };
    },

    invalidateFiles: invalidateFilesImpl,

    setOverlays(overlays) {
      realpathCache.clear();
      nativeRealpathCache.clear();
      const prevByKey = new Map<
        string,
        {
          readonly canon: string;
          readonly prev: { readonly canon: string; readonly nativeCanon: string; readonly text: string } | undefined;
        }
      >();
      for (const [rawPath, text] of overlays) {
        const canon = sessionRealpath(rawPath);
        const nativeCanon = sessionNativeRealpath(rawPath);
        const norm = nativeKey(nativeCanon);
        if (!prevByKey.has(norm)) prevByKey.set(norm, { canon, prev: userOverlays.get(norm) });
        userOverlays.set(norm, { canon, nativeCanon, text });
      }
      const changedPaths: string[] = [];
      for (const [norm, { canon, prev }] of prevByKey) {
        if (userOverlays.get(norm)?.text !== prev?.text) changedPaths.push(canon);
      }
      if (changedPaths.length === 0 || !api) return;
      if (!apiHasFs) {
        invalidateCurrentSnapshotHosts();
        snap?.dispose();
        snap = undefined;
        api.close();
        api = undefined;
        apiHasFs = false;
        openedRealProjects.clear();
        excludedFromRealProject.clear();
        virtualByDir.clear();
        recentConfigs.length = 0;
        return;
      }
      try {
        invalidateFilesImpl(changedPaths);
      } catch (err) {
        for (const [norm, { prev }] of prevByKey) {
          if (prev === undefined) userOverlays.delete(norm);
          else userOverlays.set(norm, prev);
        }
        throw err;
      }
    },

    clearOverlays(paths) {
      realpathCache.clear();
      nativeRealpathCache.clear();
      if (userOverlays.size === 0) return;
      const removed: [string, { readonly canon: string; readonly nativeCanon: string; readonly text: string }][] =
        [];
      if (paths === undefined) {
        for (const entry of userOverlays.entries()) removed.push(entry);
        userOverlays.clear();
      } else {
        for (const rawPath of paths) {
          const norm = lookupKey(rawPath);
          const prev = userOverlays.get(norm);
          if (prev !== undefined) {
            removed.push([norm, prev]);
            userOverlays.delete(norm);
          }
        }
      }
      if (removed.length === 0 || !api) return;
      try {
        invalidateFilesImpl(removed.map(([, entry]) => entry.canon));
      } catch (err) {
        for (const [norm, prev] of removed) {
          userOverlays.set(norm, prev);
        }
        throw err;
      }
    },

    hasOverlay(filePath) {
      return userOverlays.has(nativeKey(computeNativeRealpath(filePath)));
    },

    readOverlay(filePath) {
      return userOverlays.get(nativeKey(computeNativeRealpath(filePath)))?.text;
    },

    getLoadedFiles(forFiles) {
      if (!snap) return [];
      const targetReals =
        forFiles !== undefined ? [...new Set(forFiles.map((f) => sessionRealpath(f)))] : undefined;
      const out = new Set<string>();
      for (const project of snap.getProjects()) {
        if (
          targetReals !== undefined &&
          !targetReals.some((rf) => project.program.getSourceFile(rf) !== undefined)
        ) {
          continue;
        }
        if (!hasVirtualFile(project.configFileName)) {
          out.add(sessionRealpath(project.configFileName));
        }
        for (const name of project.program.getSourceFileNames()) {
          if (!isAbsolute(name) || isInsideNodeModules(name) || hasVirtualFile(name)) continue;
          const real = sessionRealpath(name);
          if (!isInsideNodeModules(real) && !hasVirtualFile(real)) {
            out.add(real);
          }
        }
      }
      return [...out];
    },

    close() {
      invalidateCurrentSnapshotHosts();
      snap?.dispose();
      snap = undefined;
      api?.close();
      api = undefined;
      apiHasFs = false;
      pendingStartupMs = 0;
      openedRealProjects.clear();
      excludedFromRealProject.clear();
      virtualByDir.clear();
      recentConfigs.length = 0;
      virtualFiles.clear();
      userOverlays.clear();
      corePathCache.clear();
      realpathCache.clear();
      nativeRealpathCache.clear();
    },
  };
}
