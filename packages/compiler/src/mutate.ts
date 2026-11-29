// Stage 4 Slice 4C: Single-build C (`strict`/`rt`, -DTRIAD_MUTATE=1 -O1) + thin JS 1-build switch (`managed`)
// mutation testing orchestrator with reached filtering, `.triad-cache/mutate.json` diff caching,
// `// triad-equivalent[op,...]: reason` suppression, and both-layer witness search (D5-D7).
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { GenDesc, GenNumType, GenRecField } from "@triad/core/internal";
import { isAsyncFn, unwrapParens } from "./ast-utils.ts";
import { fingerprintCIncludes, mergeWriteJsonCacheAtomic, readJsonCache } from "./build-cache.ts";
import { sanitizeCflags } from "./cdecl.ts";
import { dedupeDiagnostics, type Diagnostic, type Range } from "./diagnostics.ts";
import type { IrMutantSpec } from "./emit-c-core.ts";
import { isMaterializableHandleType } from "./emit-c-handles.ts";
import { emitNodeAddonC } from "./emit-c-napi.ts";
import { type EmitManagedMutateTarget } from "./emit-managed.ts";
import { resolveGenDescFromTypeNode } from "./gendesc.ts";
import { pkgConfigCflags } from "./headercheck.ts";
import type { IrFn, IrRange } from "./ir.ts";
import { collectDirectCalledFnNames } from "./ir-walk.ts";
import { lowerCheckedProgramToIr } from "./ir-lower.ts";
import { buildNativeAddon, type BuildNativeOptions } from "./native.ts";
import type {
  MutateWorkerCommand,
  MutateWorkerInit,
  MutateWorkerMutantTask,
  MutateWorkerReply,
  MutateWorkerTargetResult,
  MutateWorkerTargetTask,
  WitnessPlan,
} from "./mutate-exec-worker.ts";
import { checkFilesWithStrict, type Layer } from "./overlay.ts";
import {
  getFunctionDeclLayer,
  getStaticPropName,
} from "./strict-context.ts";
import {
  canonicalStrictTypeKey,
  hasRawPtrStrictType,
  isCopyStrictType,
  isOwnedStrictType,
  vecT,
  type StrictType,
} from "./strict-types.ts";
import {
  collectLocalTsGraph,
  emitTempManagedGraph,
  prepareTempCoreModules,
  resolveCompilerSiblingEntry,
  resolveLocalSpecifier,
  runExclusive,
  transpileIfNodeModulesTs,
} from "./test-runner.ts";
import {
  SyntaxKind,
  createTsSession,
  safeRealpath,
  type Node,
  type SourceFile,
  type TsHostSession,
  type TsProjectHost,
  type ts,
} from "./ts-host.ts";
import { getTypeAnalyzer } from "./type-analysis.ts";

const MUTATE_CACHE_VERSION = "triad-mutate-v1";
const DEFAULT_CACHE_DIR = ".triad-cache";

export type MutantStatus = "killed" | "survived" | "timeout";

export interface MutateWitness {
  readonly args: unknown[];
  readonly base: string;
  readonly mutant: string;
}

export interface MutantReport {
  readonly id: number;
  readonly file: string;
  readonly fn: string;
  readonly layer: Layer;
  readonly op: string;
  readonly range: Range;
  readonly status: MutantStatus;
  readonly killedBy?: string;
  readonly deadCode?: true;
  readonly witness?: MutateWitness;
  readonly cached?: true;
}

export interface MutateSkippedTarget {
  readonly file: string;
  readonly fn: string;
  readonly reason: "unsafe" | "test-helper" | "uninstantiated-generic";
}

export interface MutateBaselineFailure {
  readonly test: string;
  readonly file?: string;
  readonly message: string;
  readonly trap?: string;
}

export interface MutateSummary {
  readonly total: number;
  readonly killed: number;
  readonly survived: number;
  readonly timeout: number;
  readonly unreached: number;
  readonly score: number;
  readonly cached: number;
  readonly skipped: readonly MutateSkippedTarget[];
  readonly skippedTests: readonly string[];
}

export interface MutateOptions {
  readonly all?: boolean;
  readonly cache?: boolean;
  readonly cacheFile?: string;
  readonly timeoutMs?: number;
  readonly session?: TsHostSession;
  readonly tsconfigPath?: string;
  readonly nativeOptions?: BuildNativeOptions;
  /** Canonical file paths already mutated in an earlier CLI entry file under `--all`. */
  readonly skipFiles?: ReadonlySet<string>;
}

export interface MutateResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly baselineFailure?: MutateBaselineFailure;
  readonly mutants: readonly MutantReport[];
  readonly summary: MutateSummary;
  readonly files?: readonly string[];
}

// ---- Comment Suppression (`// triad-equivalent[op,...]: reason`) ----

const EQUIV_COMMENT_RE = /\/\/\s*triad-equivalent(?:\s*\[([^\]]*)\])?(?:\s*:.*)?$/;

const SUPPRESSION_LITERAL_KINDS = new Set<SyntaxKind>([
  SyntaxKind.StringLiteral,
  SyntaxKind.NoSubstitutionTemplateLiteral,
  SyntaxKind.TemplateHead,
  SyntaxKind.TemplateMiddle,
  SyntaxKind.TemplateTail,
  SyntaxKind.RegularExpressionLiteral,
]);

function parseSuppressions(sf: SourceFile): Map<number, Set<string> | "*"> {
  const text = sf.text;
  const map = new Map<number, Set<string> | "*">();
  const add = (line: number, ops: readonly string[] | "*"): void => {
    const prev = map.get(line);
    if (prev === "*" || ops === "*") {
      map.set(line, "*");
      return;
    }
    const set = prev ?? new Set<string>();
    for (const op of ops) set.add(op);
    map.set(line, set);
  };
  const litSpans: { readonly s: number; readonly e: number }[] = [];
  const collectLiterals = (n: Node): void => {
    if (SUPPRESSION_LITERAL_KINDS.has(n.kind)) {
      litSpans.push({ s: n.getStart(sf), e: n.getEnd() });
      return;
    }
    n.forEachChild(collectLiterals);
  };
  collectLiterals(sf);
  litSpans.sort((a, b) => a.s - b.s);

  let spanIdx = 0;
  let i = 0;
  while (i < text.length) {
    while (spanIdx < litSpans.length && litSpans[spanIdx]!.e <= i) spanIdx++;
    if (spanIdx < litSpans.length && i >= litSpans[spanIdx]!.s) {
      i = litSpans[spanIdx]!.e;
      continue;
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close >= 0 ? close + 2 : text.length;
      continue;
    }
    if (text[i] === "/" && text[i + 1] === "/") {
      const commentStart = i;
      i += 2;
      while (
        i < text.length &&
        text[i] !== "\n" &&
        text[i] !== "\r" &&
        text[i] !== "\u2028" &&
        text[i] !== "\u2029"
      ) {
        i++;
      }
      const m = EQUIV_COMMENT_RE.exec(text.slice(commentStart, i));
      if (m) {
        const ops: readonly string[] | "*" =
          m[1] !== undefined
            ? m[1]
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : "*";
        const lc = sf.getLineAndCharacterOfPosition(commentStart);
        const lineNum = lc.line + 1;
        add(lineNum, ops);
        const lineStart = commentStart - lc.character;
        if (text.slice(lineStart, commentStart).trim() === "") {
          add(lineNum + 1, ops);
        }
      }
      continue;
    }
    i++;
  }
  return map;
}

// ---- Cache Storage (`.triad-cache/mutate.json`) ----

interface CachedMutantEntry {
  readonly status: MutantStatus;
  readonly killedBy?: string;
  readonly deadCode?: true;
  readonly witness?: MutateWitness;
}

interface MutateCacheEntry {
  readonly key: string;
  readonly mutants: readonly CachedMutantEntry[];
}

type MutateCacheStore = Record<string, MutateCacheEntry>;

// ---- Runtime Helper Module Renderers ----

function renderMutControllerModule(coreUrl: string): string {
  return [
    'import { AsyncLocalStorage } from "node:async_hooks";',
    `import { requires as __coreRequires } from ${JSON.stringify(coreUrl)};`,
    "",
    "export class StepLimitReached extends Error {",
    '  constructor(msg = "mutation step limit exceeded") {',
    "    super(msg);",
    '    this.name = "StepLimitReached";',
    "  }",
    "}",
    "export class OwnRequiresError extends Error {",
    '  constructor(msg = "own requires violated") {',
    "    super(msg);",
    '    this.name = "OwnRequiresError";',
    "  }",
    "}",
    "",
    "const runAls = new AsyncLocalStorage();",
    "let runSeq = 0;",
    "let activeRunToken = 0;",
    "let activeId = 0;",
    "let steps = 0;",
    "let stepLimit = 0;",
    "let aborted = false;",
    "let recording = false;",
    "let watchFn = -1;",
    "let watchDepth = 0;",
    "const reachedFns = new Set();",
    "const reachedMutants = new Set();",
    "",
    "export function arm(mId, limit, rec, watch = -1) {",
    "  activeId = mId;",
    "  steps = 0;",
    "  stepLimit = limit > 0 ? limit : 0;",
    "  aborted = false;",
    "  recording = Boolean(rec);",
    "  watchFn = watch;",
    "  watchDepth = 0;",
    "  reachedFns.clear();",
    "  reachedMutants.clear();",
    "  activeRunToken = ++runSeq;",
    "  return activeRunToken;",
    "}",
    "export function runWith(token, f) {",
    "  return runAls.run(token, f);",
    "}",
    "export function abort(token) {",
    "  if (token === undefined || token === activeRunToken) {",
    "    aborted = true;",
    "    activeRunToken = ++runSeq;",
    "  }",
    "}",
    "export function readReached() {",
    "  return { steps, fns: [...reachedFns], mutants: [...reachedMutants] };",
    "}",
    "export function throwMutTimeout(msg) { throw new StepLimitReached(msg); }",
    "export function throwOwnRequires(msg) { throw new OwnRequiresError(msg); }",
    "",
    "function checkRunning() {",
    "  const tok = runAls.getStore();",
    "  if (aborted || (tok !== undefined && tok !== activeRunToken)) throw new StepLimitReached();",
    "}",
    "export function step() {",
    "  checkRunning();",
    "  steps++;",
    "  if (stepLimit > 0 && steps > stepLimit) throw new StepLimitReached();",
    "}",
    "export function fn(fnId) {",
    "  checkRunning();",
    "  if (recording) reachedFns.add(fnId);",
    "  step();",
    "}",
    "export function hit(mId) {",
    "  checkRunning();",
    "  if (recording) reachedMutants.add(mId);",
    "  return activeId === mId;",
    "}",
    "export function enter(fnId) {",
    "  if (watchFn === fnId) watchDepth++;",
    "}",
    "export function leave(fnId) {",
    "  if (watchFn === fnId && watchDepth > 0) watchDepth--;",
    "}",
    "export function ownReq(fnId, cond, pos) {",
    "  if (!cond) {",
    "    if (watchFn === fnId && watchDepth === 1) throw new OwnRequiresError();",
    "    __coreRequires(false, pos);",
    "  }",
    "}",
    "export const add = (id, l, r) => (hit(id) ? l - r : l + r);",
    "export const sub = (id, l, r) => (hit(id) ? l + r : l - r);",
    "export const mul = (id, l, r) => (hit(id) ? l + r : l * r);",
    "export const lt  = (id, l, r) => (hit(id) ? l <= r : l < r);",
    "export const le  = (id, l, r) => (hit(id) ? l < r : l <= r);",
    "export const gt  = (id, l, r) => (hit(id) ? l >= r : l > r);",
    "export const ge  = (id, l, r) => (hit(id) ? l > r : l >= r);",
    "export const eq  = (id, l, r) => (hit(id) ? l !== r : l === r);",
    "export const ne  = (id, l, r) => (hit(id) ? l === r : l !== r);",
    "export const cond = (id, v) => (hit(id) ? !v : Boolean(v));",
    "export const lit = (id, orig, alt) => (hit(id) ? alt : orig);",
    "",
  ].join("\n");
}

function renderMutateNativeBridgeModule(
  coreUrl: string,
  coreInternalUrl: string,
  mutUrl: string,
  addonPath: string,
): string {
  return [
    'import { createRequire } from "node:module";',
    `import { trap } from ${JSON.stringify(coreUrl)};`,
    `import { registerActiveNativeInstance, unregisterActiveNativeInstance } from ${JSON.stringify(coreInternalUrl)};`,
    `import { throwMutTimeout, throwOwnRequires } from ${JSON.stringify(mutUrl)};`,
    `const __addon = createRequire(import.meta.url)(${JSON.stringify(addonPath)});`,
    "let __cur = null;",
    "export function resetInstance() {",
    "  if (__cur) unregisterActiveNativeInstance(__cur);",
    "  __cur = __addon.createInstance({",
    "    trap,",
    "    onMutTimeout: throwMutTimeout,",
    "    onOwnRequires: throwOwnRequires,",
    "  });",
    "  registerActiveNativeInstance(__cur);",
    "  return __cur;",
    "}",
    "export function disposeInstance() {",
    "  if (__cur) {",
    "    unregisterActiveNativeInstance(__cur);",
    "    __cur = null;",
    "  }",
    "}",
    "resetInstance();",
    "export const inst = new Proxy({}, {",
    "  get(_t, prop) { return __cur[prop]; },",
    "});",
    'export const checkSliceOverlap = (...a) => __cur[Symbol.for("triad.checkSliceOverlap")](...a);',
    'export const liveAllocs = () => __cur[Symbol.for("triad.liveAllocs")]();',
    'export const liveManagedHandles = () => __cur[Symbol.for("triad.liveManagedHandles")]();',
    'export const allocStats = () => __cur[Symbol.for("triad.allocStats")]();',
    'export const setAllocBudget = (...a) => __cur[Symbol.for("triad.setAllocBudget")](...a);',
    'export const consumeOwnedStruct = (...a) => __cur[Symbol.for("triad.consumeOwnedStruct")](...a);',
    'export const rtKernel = (...a) => __cur[Symbol.for("triad.rtKernel")](...a);',
    'export const materializeNative = (...a) => __cur[Symbol.for("triad.materializeNative")](...a);',
    'export const disposeIfOwned = (...a) => __cur[Symbol.for("triad.disposeIfOwned")](...a);',
    "export const run = (fn, ...args) => fn(...args);",
    'const checkNativeTrapBus = () => __cur[Symbol.for("triad.checkTrapBus")]?.();',
    "export const checkTrapBus = () => { checkNativeTrapBus(); };",
    "export const afterAwait = (v) => { checkTrapBus(); return v; };",
    'export const mutArm = (...a) => __cur[Symbol.for("triad.mutControl")].arm(...a);',
    'export const mutReadReached = () => __cur[Symbol.for("triad.mutControl")].readReached();',
    "",
  ].join("\n");
}

// ---- StrictType -> GenDesc conversion for `strict`/`rt` witness search ----

function strictTypeToGenDesc(
  ty: StrictType,
  nativeTypes: Map<string, StrictType>,
  allowBorrow = true,
): GenDesc | undefined {
  switch (ty.k) {
    case "num":
      return { k: "num", t: ty.name as GenNumType };
    case "bool":
      return { k: "bool" };
    case "null":
      return { k: "null" };
    case "undefined":
    case "void":
      return { k: "undef" };
    case "strLit":
      return { k: "lit", v: [ty.value] };
    case "strLitUnion":
      return { k: "lit", v: [...ty.values] };
    case "option": {
      const inner = strictTypeToGenDesc(ty.inner, nativeTypes, false);
      if (!inner) return undefined;
      return { k: "opt", nullish: ty.nullish, of: inner };
    }
    case "result": {
      const branches: GenDesc[] = [];
      if (ty.ok.k !== "never") {
        const ok = strictTypeToGenDesc(ty.ok, nativeTypes, false);
        if (!ok) return undefined;
        branches.push({ k: "rec", f: [{ n: "kind", d: { k: "lit", v: ["ok"] } }, { n: "value", d: ok }] });
      }
      if (ty.err.k !== "never") {
        const err = strictTypeToGenDesc(ty.err, nativeTypes, false);
        if (!err) return undefined;
        branches.push({ k: "rec", f: [{ n: "kind", d: { k: "lit", v: ["err"] } }, { n: "error", d: err }] });
      }
      if (branches.length === 0) return undefined;
      return branches.length === 1 ? branches[0]! : { k: "union", m: branches };
    }
    case "taggedUnion": {
      const variants: GenDesc[] = [];
      for (const v of ty.variants) {
        const fields: GenRecField[] = [];
        for (const f of v.fields) {
          const fd =
            f.name === "kind"
              ? ({ k: "lit", v: [v.tag] } as const)
              : strictTypeToGenDesc(f.type, nativeTypes, false);
          if (!fd) return undefined;
          fields.push({ n: f.name, d: fd });
        }
        variants.push({ k: "rec", f: fields });
      }
      return variants.length > 0 ? { k: "union", m: variants } : undefined;
    }
    case "record": {
      if (ty.ownedStruct) {
        if (!isMaterializableHandleType(ty)) return undefined;
        const fields: GenRecField[] = [];
        for (const f of ty.fields) {
          const fd = strictTypeToGenDesc(f.type, nativeTypes, false);
          if (!fd) return undefined;
          fields.push({ n: f.name, d: fd });
        }
        const key = canonicalStrictTypeKey(ty);
        if (!nativeTypes.has(key)) nativeTypes.set(key, ty);
        return { k: "ownedStruct", f: fields, nativeKey: key };
      }
      const fields: GenRecField[] = [];
      for (const f of ty.fields) {
        const fd = strictTypeToGenDesc(f.type, nativeTypes, false);
        if (!fd) return undefined;
        fields.push({ n: f.name, d: fd });
      }
      return { k: "rec", f: fields };
    }
    case "vec": {
      if (!isCopyStrictType(ty.elem)) return undefined;
      const elem = strictTypeToGenDesc(ty.elem, nativeTypes, false);
      if (!elem) return undefined;
      const key = canonicalStrictTypeKey(ty);
      if (!nativeTypes.has(key)) nativeTypes.set(key, ty);
      return { k: "vec", of: elem, nativeKey: key };
    }
    case "ref":
    case "mut": {
      if (!allowBorrow) return undefined;
      if (ty.inner.k === "slice") {
        const vt = vecT(ty.inner.elem);
        const sKey = canonicalStrictTypeKey(ty.inner);
        if (!nativeTypes.has(sKey)) nativeTypes.set(sKey, ty.inner);
        return strictTypeToGenDesc(vt, nativeTypes, false);
      }
      return strictTypeToGenDesc(ty.inner, nativeTypes, false);
    }
    default:
      return undefined;
  }
}

function isManagedCallableIrFn(fn: IrFn): boolean {
  return (
    !(fn.layer === "rt" && fn.unsafe) &&
    !hasRawPtrStrictType(fn.ret) &&
    fn.params.every((p) => !hasRawPtrStrictType(p.ty))
  );
}

// ---- Managed Parameter Mutability / Ownership Inspection ----

function descContainsNativeHandle(d: GenDesc): boolean {
  switch (d.k) {
    case "vec":
    case "ownedStruct":
      return true;
    case "opt":
    case "arr":
    case "set":
      return descContainsNativeHandle(d.of);
    case "tup":
      return d.e.some(descContainsNativeHandle);
    case "rec":
      return d.f.some((f) => descContainsNativeHandle(f.d));
    case "map":
      return descContainsNativeHandle(d.key) || descContainsNativeHandle(d.val);
    case "union":
      return d.m.some(descContainsNativeHandle);
    default:
      return false;
  }
}

function descHasMutableContainer(d: GenDesc): boolean {
  switch (d.k) {
    case "arr":
    case "map":
    case "set":
    case "tup":
    case "rec":
      return true;
    case "opt":
      return descHasMutableContainer(d.of);
    case "union":
      return d.m.some(descHasMutableContainer);
    default:
      return false;
  }
}

interface WritebackBoundTypeArg {
  readonly node: ts.TypeNode;
  readonly tparams: ReadonlyMap<string, WritebackBoundTypeArg>;
}

function inspectManagedParamWriteback(
  host: TsProjectHost,
  typeNode: ts.TypeNode,
  desc: GenDesc,
  seen = new Set<ts.TypeNode>(),
  tparams: ReadonlyMap<string, WritebackBoundTypeArg> = new Map(),
): {
  readonly isMutWriteback: boolean;
  readonly isMovedByValue: boolean;
} {
  let cur: ts.TypeNode = typeNode;
  while (cur.kind === SyntaxKind.ParenthesizedType) {
    cur = (cur as ts.ParenthesizedTypeNode).type;
  }
  if (seen.has(cur)) {
    return { isMutWriteback: false, isMovedByValue: false };
  }
  seen.add(cur);
  const hasNative = descContainsNativeHandle(desc);
  if (cur.kind === SyntaxKind.TypeOperator) {
    const to = cur as ts.TypeOperatorNode;
    if (to.operator === SyntaxKind.ReadonlyKeyword) {
      return { isMutWriteback: false, isMovedByValue: hasNative };
    }
  }
  if (cur.kind === SyntaxKind.TypeReference) {
    const tr = cur as ts.TypeReferenceNode;
    if (tr.typeName.kind === SyntaxKind.Identifier) {
      const bound = tparams.get((tr.typeName as ts.Identifier).text);
      if (bound) {
        return inspectManagedParamWriteback(host, bound.node, desc, seen, bound.tparams);
      }
    }
    const loc =
      tr.typeName.kind === SyntaxKind.QualifiedName
        ? (tr.typeName as ts.QualifiedName).right
        : tr.typeName;
    const rawSym = host.getSymbolAtLocation(loc);
    const sym = rawSym ? host.resolveAliased(rawSym) : undefined;
    const name =
      sym?.name ??
      (tr.typeName.kind === SyntaxKind.Identifier
        ? (tr.typeName as ts.Identifier).text
        : tr.typeName.kind === SyntaxKind.QualifiedName
          ? (tr.typeName as ts.QualifiedName).right.text
          : "");
    const isCoreSym = sym?.declarations.some((d) => host.isTriadCorePath(d.path)) ?? false;
    const isStdSym = sym ? host.isPureDefaultLibrarySymbol(sym) : false;
    if (name === "Mut" && (isCoreSym || !sym)) return { isMutWriteback: true, isMovedByValue: false };
    if (name === "Ref" && (isCoreSym || !sym)) return { isMutWriteback: false, isMovedByValue: false };
    if (
      (name === "ReadonlyArray" || name === "ReadonlyMap" || name === "ReadonlySet" || name === "Readonly") &&
      (isStdSym || !sym)
    ) {
      return { isMutWriteback: false, isMovedByValue: hasNative };
    }
    const aliasDecl = sym?.declarations
      .map((d) => d.resolve())
      .find((d): d is ts.TypeAliasDeclaration => d?.kind === SyntaxKind.TypeAliasDeclaration);
    if (aliasDecl?.type) {
      const nextTParams = new Map<string, WritebackBoundTypeArg>();
      const declParams = aliasDecl.typeParameters ?? [];
      let allBound = true;
      for (let i = 0; i < declParams.length; i++) {
        const tp = declParams[i]!;
        const argNode = tr.typeArguments?.[i] ?? tp.defaultType;
        if (!argNode) {
          allBound = false;
          break;
        }
        nextTParams.set(tp.name.text, {
          node: argNode,
          tparams: tr.typeArguments?.[i] ? tparams : new Map(nextTParams),
        });
      }
      if (allBound) {
        return inspectManagedParamWriteback(host, aliasDecl.type, desc, seen, nextTParams);
      }
    }
  }
  if (hasNative) {
    return { isMutWriteback: false, isMovedByValue: true };
  }
  if (descHasMutableContainer(desc)) {
    return { isMutWriteback: true, isMovedByValue: false };
  }
  return { isMutWriteback: false, isMovedByValue: false };
}

// ---- Transitive Call Graph & Cache Key Helpers ----

function collectReferencedIdents(node: Node): Set<string> {
  const names = new Set<string>();
  const walk = (n: Node): void => {
    if (n.kind === SyntaxKind.Identifier) {
      const id = n as ts.Identifier;
      const p = id.parent;
      const isMemberName =
        (p?.kind === SyntaxKind.PropertyAccessExpression &&
          (p as ts.PropertyAccessExpression).name === id) ||
        (p?.kind === SyntaxKind.PropertyAssignment && (p as ts.PropertyAssignment).name === id);
      if (!isMemberName) names.add(id.text);
    }
    n.forEachChild(walk);
  };
  walk(node);
  return names;
}

interface TargetInfo {
  readonly id: number;
  readonly kind: "ir" | "managed";
  readonly file: string;
  readonly displayFile: string;
  readonly name: string;
  readonly sourceName: string;
  readonly layer: Layer;
  readonly astNode?: Node;
  readonly classNode?: ts.ClassDeclaration;
  readonly irFn?: IrFn;
  readonly witness?: WitnessPlan;
}

function irRangeToRange(r: IrRange): Range {
  return {
    start: { line: r.start.line, col: r.start.col },
    end: { line: r.end.line, col: r.end.col },
  };
}

function emptySummary(
  skipped: readonly MutateSkippedTarget[] = [],
  skippedTests: readonly string[] = [],
): MutateSummary {
  return {
    total: 0,
    killed: 0,
    survived: 0,
    timeout: 0,
    unreached: 0,
    score: 1,
    cached: 0,
    skipped,
    skippedTests,
  };
}

async function mutateFileNow(entryFile: string, opts?: MutateOptions): Promise<MutateResult> {
  const absEntry = resolve(entryFile);
  const entryReal = safeRealpath(absEntry);
  const ownSession = opts?.session === undefined;
  const session = opts?.session ?? createTsSession();
  const all = opts?.all ?? false;

  try {
    const graphFiles = collectLocalTsGraph(absEntry, session, opts?.tsconfigPath);
    const checked = checkFilesWithStrict(graphFiles, {
      session,
      ...(opts?.tsconfigPath ? { tsconfigPath: opts.tsconfigPath } : {}),
    });
    const diagnostics = dedupeDiagnostics(checked.diagnostics);
    if (diagnostics.some((d) => d.severity === "error")) {
      return { diagnostics, mutants: [], summary: emptySummary(), files: graphFiles };
    }

    const canonicalSkip = new Set<string>();
    for (const s of opts?.skipFiles ?? []) canonicalSkip.add(safeRealpath(s));
    const targetFiles = new Set<string>();
    if (all) {
      for (const f of graphFiles) {
        const real = safeRealpath(f);
        if (!canonicalSkip.has(real)) targetFiles.add(real);
      }
    } else if (!canonicalSkip.has(entryReal)) {
      targetFiles.add(entryReal);
    }
    if (targetFiles.size === 0) {
      return { diagnostics, mutants: [], summary: emptySummary(), files: graphFiles };
    }

    const dispFile = (canonPath: string): string => (!all && canonPath === entryReal ? entryFile : canonPath);

    // Lower 1-TU IR across all graph files.
    const irEntries = graphFiles.map((f) => {
      const absF = resolve(f);
      return {
        host: checked.hostsByFile.get(absF)!,
        strict: checked.strictByFile.get(absF)!,
      };
    });
    const ir = lowerCheckedProgramToIr(irEntries);

    // Parse `// triad-equivalent[op,...]: reason` suppressions for every graph file.
    const suppressionsByFile = new Map<string, Map<number, Set<string> | "*">>();
    const sfByCanon = new Map<string, { readonly host: TsProjectHost; readonly sf: SourceFile }>();
    for (const f of graphFiles) {
      const absF = resolve(f);
      const host = checked.hostsByFile.get(absF)!;
      const sf = host.getSourceFile(absF)!;
      const canon = safeRealpath(sf.fileName);
      sfByCanon.set(canon, { host, sf });
      suppressionsByFile.set(canon, parseSuppressions(sf));
    }

    const isSuppressed = (canonFile: string, line: number, op: string): boolean => {
      const fMap = suppressionsByFile.get(canonFile);
      if (!fMap) return false;
      const entry = fMap.get(line);
      if (entry === undefined) return false;
      return entry === "*" || entry.has(op);
    };

    // Discover targets (`strict`/`rt` IrFns + `managed` top-level functions & class methods) and skipped items.
    const skipped: MutateSkippedTarget[] = [];
    const seenSkipped = new Set<string>();
    const addSkipped = (file: string, fn: string, reason: MutateSkippedTarget["reason"]): void => {
      const k = `${file}::${fn}::${reason}`;
      if (seenSkipped.has(k)) return;
      seenSkipped.add(k);
      skipped.push({ file, fn, reason });
    };

    let nextFnId = 0;
    const targetsById = new Map<number, TargetInfo>();
    const targetIrFnIds = new Map<string, number>();
    const managedTargetsByFile = new Map<string, Map<Node, EmitManagedMutateTarget>>();
    const witnessExportsByFile = new Map<string, Map<string, string>>();
    const extraNativeByKey = new Map<string, StrictType>();

    // Collect `t.forAll` native types (so `t.forAll` inside tests continues working in mutation builds!).
    for (const f of graphFiles) {
      const absF = resolve(f);
      const realF = safeRealpath(absF);
      const includeFileTests = all ? !canonicalSkip.has(realF) : f === absEntry;
      const calls = checked.forAllCallsByFile.get(absF);
      if (!calls) continue;
      for (const info of calls.values()) {
        if (!includeFileTests && info.inTopLevelTest) continue;
        for (const nt of info.nativeTypes) {
          const k = canonicalStrictTypeKey(nt);
          if (!extraNativeByKey.has(k)) extraNativeByKey.set(k, nt);
        }
      }
    }

    // Map strict/rt AST declarations by (canonFile, name) for determinism check & uninstantiated-generic detection.
    const strictDeclByKey = new Map<
      string,
      { readonly decl: ts.FunctionDeclaration; readonly host: TsProjectHost; readonly deterministic: boolean }
    >();
    const instantiatedIrNames = new Set<string>(ir.fns.map((fn) => `${fn.file}::${fn.sourceName}`));

    for (const f of graphFiles) {
      const absF = resolve(f);
      const host = checked.hostsByFile.get(absF)!;
      const sf = host.getSourceFile(absF)!;
      const strict = checked.strictByFile.get(absF)!;
      const ta = getTypeAnalyzer(host);
      const canon = safeRealpath(sf.fileName);
      const isTargetFile = targetFiles.has(canon);

      for (const stmt of sf.statements) {
        if (stmt.kind === SyntaxKind.FunctionDeclaration) {
          const fn = stmt as ts.FunctionDeclaration;
          if (!fn.body) continue;
          const layer = getFunctionDeclLayer(fn);
          const fnName = fn.name?.text;
          if (layer === "strict" || layer === "rt") {
            const strictName =
              fnName ??
              (fn.modifiers?.some((m) => m.kind === SyntaxKind.DefaultKeyword)
                ? "default"
                : undefined);
            if (strictName) {
              const det =
                strict.validStrictFns.has(fn) &&
                ta.collectFunctionCapabilities(fn).length === 0 &&
                !ta.hasNonDeterministicSignature(fn);
              strictDeclByKey.set(`${canon}::${strictName}`, { decl: fn, host, deterministic: det });
              if (
                isTargetFile &&
                (fn.typeParameters?.length ?? 0) > 0 &&
                !instantiatedIrNames.has(`${canon}::${strictName}`)
              ) {
                addSkipped(dispFile(canon), strictName, "uninstantiated-generic");
              }
            }
          } else if (isTargetFile && !fn.asteriskToken) {
            // Top-level managed function
            const label = fnName ?? "default";
            const isTestHelper = fn.parameters.some((p) => {
              const pt = host.getTypeAtLocation(p);
              return pt !== undefined && ta.isTriadTestType(pt);
            });
            if (isTestHelper) {
              addSkipped(dispFile(canon), label, "test-helper");
              continue;
            }
            const id = nextFnId++;
            let witness: WitnessPlan | undefined;
            if (
              fnName &&
              !isAsyncFn(fn) &&
              !(fn.typeParameters?.length) &&
              ta.collectFunctionCapabilities(fn).length === 0 &&
              !ta.hasNonDeterministicSignature(fn)
            ) {
              const descs: GenDesc[] = [];
              const isMutWb: boolean[] = [];
              const isMoved: boolean[] = [];
              const localNatives: StrictType[] = [];
              let allOk = true;
              for (const p of fn.parameters) {
                if (
                  (p.name.kind === SyntaxKind.Identifier && (p.name as ts.Identifier).text === "this") ||
                  p.dotDotDotToken !== undefined ||
                  p.questionToken !== undefined ||
                  p.initializer !== undefined ||
                  !p.type
                ) {
                  allOk = false;
                  break;
                }
                const res = resolveGenDescFromTypeNode(host, p.type, { allowBorrow: true });
                if (!res.ok) {
                  allOk = false;
                  break;
                }
                descs.push(res.desc);
                localNatives.push(...res.nativeTypes);
                const info = inspectManagedParamWriteback(host, p.type, res.desc);
                isMutWb.push(info.isMutWriteback);
                isMoved.push(info.isMovedByValue);
              }
              if (allOk) {
                for (const nt of localNatives) {
                  const k = canonicalStrictTypeKey(nt);
                  if (!extraNativeByKey.has(k)) extraNativeByKey.set(k, nt);
                }
                const alias = `__triad_mut_fn_${id}`;
                let wMap = witnessExportsByFile.get(canon);
                if (!wMap) {
                  wMap = new Map();
                  witnessExportsByFile.set(canon, wMap);
                }
                wMap.set(fnName, alias);
                witness = {
                  descs,
                  isMutWriteback: isMutWb,
                  isMovedByValue: isMoved,
                  isManaged: true,
                  exportAlias: alias,
                  exportFile: canon,
                };
              }
            }
            let mMap = managedTargetsByFile.get(canon);
            if (!mMap) {
              mMap = new Map();
              managedTargetsByFile.set(canon, mMap);
            }
            mMap.set(fn, {
              id,
              name: label,
              sourceName: label,
              watchRequires: witness !== undefined,
            });
            targetsById.set(id, {
              id,
              kind: "managed",
              file: canon,
              displayFile: dispFile(canon),
              name: label,
              sourceName: label,
              layer: "managed",
              astNode: fn,
              ...(witness ? { witness } : {}),
            });
          }
        } else if (isTargetFile && stmt.kind === SyntaxKind.ClassDeclaration) {
          const cls = stmt as ts.ClassDeclaration;
          const clsName = cls.name?.text ?? "<anonymous>";
          for (const member of cls.members) {
            if (member.kind !== SyntaxKind.MethodDeclaration) continue;
            const md = member as ts.MethodDeclaration;
            if (!md.body || md.asteriskToken) continue;
            const mName =
              md.name.kind === SyntaxKind.PrivateIdentifier
                ? (md.name as ts.PrivateIdentifier).text
                : getStaticPropName(md.name);
            if (!mName) continue;
            const label = `${clsName}.${mName}`;
            const isTestHelper = md.parameters.some((p) => {
              const pt = host.getTypeAtLocation(p);
              return pt !== undefined && ta.isTriadTestType(pt);
            });
            if (isTestHelper) {
              addSkipped(dispFile(canon), label, "test-helper");
              continue;
            }
            const id = nextFnId++;
            let mMap = managedTargetsByFile.get(canon);
            if (!mMap) {
              mMap = new Map();
              managedTargetsByFile.set(canon, mMap);
            }
            mMap.set(md, { id, name: label, sourceName: label, watchRequires: false });
            targetsById.set(id, {
              id,
              kind: "managed",
              file: canon,
              displayFile: dispFile(canon),
              name: label,
              sourceName: label,
              layer: "managed",
              astNode: md,
              classNode: cls,
            });
          }
        }
      }
    }

    // Register `strict`/`rt` IrFn targets in `targetFiles` (using sequential IDs starting at 0? Wait:
    // keep C IDs dense 0..N_c-1 OR re-index; here `targetIrFnIds` can use `id` directly because
    // `emitCCoreBundle` sizes `TRIAD_MUT_FN_COUNT` from `max(targetFnIds.values()) + 1`!).
    for (const irFn of ir.fns) {
      if (!targetFiles.has(irFn.file)) continue;
      if (irFn.unsafe) {
        addSkipped(dispFile(irFn.file), irFn.sourceName, "unsafe");
        continue;
      }
      const id = nextFnId++;
      targetIrFnIds.set(irFn.name, id);
      const declEntry = strictDeclByKey.get(`${irFn.file}::${irFn.sourceName}`);
      let witness: WitnessPlan | undefined;
      if (declEntry?.deterministic && isManagedCallableIrFn(irFn)) {
        const descs: GenDesc[] = [];
        const isMutWb: boolean[] = [];
        const isMoved: boolean[] = [];
        const localNatives = new Map<string, StrictType>();
        let allOk = true;
        for (const p of irFn.params) {
          const gd = strictTypeToGenDesc(p.ty, localNatives, true);
          if (!gd) {
            allOk = false;
            break;
          }
          descs.push(gd);
          isMutWb.push(p.ty.k === "mut");
          isMoved.push(p.ty.k !== "ref" && p.ty.k !== "mut" && isOwnedStrictType(p.ty));
        }
        if (allOk) {
          for (const [k, t] of localNatives) {
            if (!extraNativeByKey.has(k)) extraNativeByKey.set(k, t);
          }
          witness = {
            descs,
            isMutWriteback: isMutWb,
            isMovedByValue: isMoved,
            retStrictTy: irFn.ret,
            isManaged: false,
          };
        }
      }
      targetsById.set(id, {
        id,
        kind: "ir",
        file: irFn.file,
        displayFile: dispFile(irFn.file),
        name: irFn.name,
        sourceName: irFn.sourceName,
        layer: irFn.layer,
        irFn,
        ...(declEntry ? { astNode: declEntry.decl } : {}),
        ...(witness ? { witness } : {}),
      });
    }

    // Emit single C build (`-DTRIAD_MUTATE=1 -O1`) + single JS 1-build switch into a temp directory.
    const tmpDir = mkdtempSync(join(tmpdir(), "triad-mutate-"));

    try {
      const { coreUrl, coreInternalUrl } = prepareTempCoreModules(dirname(absEntry), tmpDir);

      const mutPath = join(tmpDir, "__triad_mut.mjs");
      writeFileSync(mutPath, renderMutControllerModule(coreUrl), "utf8");
      const mutUrl = pathToFileURL(mutPath).href;

      const allMutants: IrMutantSpec[] = [];
      const extraNativeTypes = [...extraNativeByKey.values()];
      const needsNative = ir.fns.length > 0 || extraNativeTypes.length > 0;
      let nativeUrl: string | undefined;
      let cHeaderFingerprint = "";
      let mergedPkgs: string[] = [];

      if (needsNative) {
        const cSource = emitNodeAddonC(ir, {
          ...(extraNativeTypes.length > 0 ? { extraNativeTypes } : {}),
          mutate: {
            targetFnIds: targetIrFnIds,
            isSuppressed,
            mutants: allMutants,
          },
        });
        const irPkgs = [...new Set((ir.cSpecs ?? []).map((s) => s.pkg))];
        mergedPkgs = [...new Set([...(opts?.nativeOptions?.cPackages ?? []), ...irPkgs])].sort();
        const cflags: string[] = [];
        for (const pkg of mergedPkgs) cflags.push(...pkgConfigCflags(pkg));
        if (opts?.nativeOptions?.extraCflags) cflags.push(...sanitizeCflags(opts.nativeOptions.extraCflags));
        cHeaderFingerprint = fingerprintCIncludes(cSource, cflags);
        const mergedExtraCflags = [
          ...(opts?.nativeOptions?.extraCflags ?? []),
          "-DTRIAD_MUTATE=1",
        ];
        const built = buildNativeAddon(cSource, {
          ...opts?.nativeOptions,
          optimize: "O1",
          extraCflags: mergedExtraCflags,
          ...(mergedPkgs.length > 0 ? { cPackages: mergedPkgs } : {}),
        });
        const nativePath = join(tmpDir, "__triad_native.mjs");
        writeFileSync(
          nativePath,
          renderMutateNativeBridgeModule(coreUrl, coreInternalUrl, mutUrl, built.path),
          "utf8",
        );
        nativeUrl = pathToFileURL(nativePath).href;
      }

      const { outUrlByFile } = emitTempManagedGraph({
        tmpDir,
        graphFiles,
        session,
        checked,
        ir,
        coreUrl,
        coreInternalUrl,
        nativeUrl,
        sourcemap: false,
        shouldIncludeTests: (f, realF) => (all ? !canonicalSkip.has(realF) : f === absEntry),
        getDisplayFile: (_f, realF) => dispFile(realF),
        getExtraEmitOptions: (absF, realF) => {
          const fileForAllCalls = checked.forAllCallsByFile.get(absF);
          const fileTargets = managedTargetsByFile.get(realF) ?? new Map<Node, EmitManagedMutateTarget>();
          const fileWitnessExports = witnessExportsByFile.get(realF);
          return {
            ...(fileForAllCalls && fileForAllCalls.size > 0 ? { forAllCalls: fileForAllCalls } : {}),
            mutate: {
              runtimeSpecifier: mutUrl,
              targets: fileTargets,
              isSuppressed,
              mutants: allMutants,
              ...(fileWitnessExports && fileWitnessExports.size > 0
                ? { witnessExports: fileWitnessExports }
                : {}),
            },
          };
        },
      });

      const execWorkerUrl = transpileIfNodeModulesTs(
        resolveCompilerSiblingEntry("mutate-exec-worker"),
        "__triad_mutate_exec.mjs",
        "node",
        tmpDir,
      );
      const baselineTimeoutMs = opts?.timeoutMs !== undefined ? Math.max(opts.timeoutMs, 1000) : 10_000;
      const workerInit: MutateWorkerInit = {
        coreUrl,
        coreInternalUrl,
        mutUrl,
        ...(nativeUrl !== undefined ? { nativeUrl } : {}),
        entryUrl: outUrlByFile.get(absEntry)!,
        entryFile,
        entryReal,
        all,
        graphModules: graphFiles.map((f) => ({ canon: safeRealpath(f), url: outUrlByFile.get(f)! })),
        witnessExportFiles: [...witnessExportsByFile.keys()],
        baselineTimeoutMs,
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      };
      const worker = new Worker(new URL(execWorkerUrl), { workerData: workerInit, execArgv: [] });
      const replyQueue: MutateWorkerReply[] = [];
      const replyWaiters: { readonly res: (r: MutateWorkerReply) => void; readonly rej: (e: Error) => void }[] = [];
      let terminalErr: Error | undefined;
      let workerExited = false;
      const failPending = (err: Error): void => {
        terminalErr = err;
        while (replyWaiters.length > 0) replyWaiters.shift()!.rej(err);
      };
      worker.on("message", (msg: MutateWorkerReply) => {
        const w = replyWaiters.shift();
        if (w) w.res(msg);
        else replyQueue.push(msg);
      });
      worker.on("error", (err: Error) => failPending(err));
      worker.on("exit", (code: number) => {
        workerExited = true;
        if (replyQueue.length === 0) {
          failPending(new Error(`mutate worker exited unexpectedly (code ${code})`));
        }
      });
      const recvReply = (): Promise<MutateWorkerReply> => {
        const q = replyQueue.shift();
        if (q) return Promise.resolve(q);
        if (terminalErr) return Promise.reject(terminalErr);
        if (workerExited) return Promise.reject(new Error("mutate worker already exited"));
        return new Promise<MutateWorkerReply>((res, rej) => replyWaiters.push({ res, rej }));
      };
      const throwWorkerReplyErr = (r: Extract<MutateWorkerReply, { readonly kind: "error" }>): never => {
        const e = new Error(r.message);
        e.name = r.name;
        if (r.stack !== undefined) e.stack = r.stack;
        throw e;
      };

      try {
        // ---- Step 1: Baseline run inside ephemeral worker ----
        interface BaselineTest {
          readonly index: number;
          readonly name: string;
          readonly file?: string;
          readonly fnSource: string;
          readonly durationMs: number;
          readonly steps: number;
          readonly reachedFns: ReadonlySet<number>;
          readonly reachedMutants: ReadonlySet<number>;
        }
        const firstReply = await recvReply();
        if (firstReply.kind === "error") throwWorkerReplyErr(firstReply);
        if (firstReply.kind === "baseline-failure") {
          return {
            diagnostics,
            baselineFailure: firstReply.baselineFailure,
            mutants: [],
            summary: emptySummary(skipped, firstReply.skippedTests),
            files: graphFiles,
          };
        }
        if (firstReply.kind !== "baseline") {
          throw new Error(`unexpected mutate worker baseline reply: ${firstReply.kind}`);
        }
        const skippedTests = [...firstReply.skippedTests];
        const baselineTests: BaselineTest[] = firstReply.tests.map((t) => ({
          index: t.index,
          name: t.name,
          ...(t.file !== undefined ? { file: t.file } : {}),
          fnSource: t.fnSource,
          durationMs: t.durationMs,
          steps: t.steps,
          reachedFns: new Set<number>(t.reachedFns),
          reachedMutants: new Set<number>(t.reachedMutants),
        }));

        // ---- Step 2: Prepare cache hashing metadata ----
        const useCache = opts?.cache !== false;
        const cacheFile = opts?.cacheFile ?? resolve(DEFAULT_CACHE_DIR, "mutate.json");
        const cacheStore: MutateCacheStore = useCache ? readJsonCache<MutateCacheEntry>(cacheFile) : {};
        const dirtyCacheEntries = new Map<string, MutateCacheEntry>();

        // Precompute non-function/non-test top-level context + named declarations per file for accurate diff cache keys.
        const irFnByName = new Map<string, IrFn>(ir.fns.map((f) => [f.name, f]));
        const irCallsByName = new Map<string, Set<string>>();
        for (const f of ir.fns) irCallsByName.set(f.name, collectDirectCalledFnNames(f));

        const nonFnContextHash = (() => {
          const h = createHash("sha256")
            .update(MUTATE_CACHE_VERSION)
            .update("\0TIMEOUT\0")
            .update(String(opts?.timeoutMs ?? ""));
          for (const f of [...graphFiles].sort()) {
            const canon = safeRealpath(f);
            const pair = sfByCanon.get(canon);
            if (!pair) continue;
            const { sf } = pair;
            h.update("\0FILE\0").update(canon);
            for (const st of sf.statements) {
              if (st.kind === SyntaxKind.FunctionDeclaration || st.kind === SyntaxKind.ClassDeclaration) {
                continue;
              }
              if (
                st.kind === SyntaxKind.ExpressionStatement &&
                (st as ts.ExpressionStatement).expression.kind === SyntaxKind.CallExpression
              ) {
                const ce = unwrapParens(((st as ts.ExpressionStatement).expression as ts.CallExpression).expression);
                if (ce.kind === SyntaxKind.Identifier && (ce as ts.Identifier).text === "test") {
                  continue;
                }
              }
              h.update("\0").update(sf.text.slice(st.getStart(sf), st.getEnd()));
            }
          }
          const seenCDecls = new Map<string, string>();
          for (const host of checked.hostsByFile.values()) {
            for (const csf of host.getAmbientCDeclFiles()) {
              const cCanon = safeRealpath(csf.fileName);
              if (!seenCDecls.has(cCanon)) seenCDecls.set(cCanon, csf.text);
            }
          }
          for (const cCanon of [...seenCDecls.keys()].sort()) {
            h.update("\0CDECL\0").update(cCanon).update("\0").update(seenCDecls.get(cCanon)!);
          }
          if ((ir.cSpecs?.length ?? 0) > 0 || cHeaderFingerprint.length > 0 || mergedPkgs.length > 0) {
            h.update("\0CSPECS\0")
              .update(JSON.stringify(ir.cSpecs ?? []))
              .update("\0CPKGS\0")
              .update(mergedPkgs.join("\0"))
              .update("\0CHDR\0")
              .update(cHeaderFingerprint)
              .update("\0CFLAGS\0")
              .update((opts?.nativeOptions?.extraCflags ?? []).join("\0"))
              .update("\0LDFLAGS\0")
              .update((opts?.nativeOptions?.extraLdflags ?? []).join("\0"));
          }
          return h.digest("hex");
        })();

        // Index top-level named/default declarations (functions, classes, const bindings, import/re-export aliases/namespaces)
        // and `test(...)` statements for accurate transitive test/callee cache hashing.
        const defaultKey = (canon: string): string => `\0default@${canon}`;
        const topDeclByName = new Map<string, { readonly text: string; readonly refs: Set<string> }[]>();
        const declNamesByFile = new Map<string, Set<string>>();
        const testAstByKey = new Map<string, { readonly text: string; readonly refs: Set<string> }>();
        const addFileDeclName = (canonFile: string, name: string): void => {
          let fset = declNamesByFile.get(canonFile);
          if (!fset) {
            fset = new Set();
            declNamesByFile.set(canonFile, fset);
          }
          fset.add(name);
        };
        const addTopDecl = (name: string, text: string, refs: Set<string>, canonFile?: string): void => {
          const list = topDeclByName.get(name) ?? [];
          list.push({ text, refs });
          topDeclByName.set(name, list);
          if (canonFile) addFileDeclName(canonFile, name);
        };
        const pendingDefaultImports: {
          readonly local: string;
          readonly targetCanon: string;
          readonly text: string;
          readonly canonFile: string;
        }[] = [];
        const pendingNsImports: {
          readonly local: string;
          readonly targetCanon: string;
          readonly text: string;
          readonly canonFile: string;
        }[] = [];
        const starReexports: { readonly fromCanon: string; readonly targetCanon: string }[] = [];
        for (const f of graphFiles) {
          const canon = safeRealpath(f);
          const pair = sfByCanon.get(canon);
          if (!pair) continue;
          const { sf } = pair;
          const df = dispFile(canon);
          for (const st of sf.statements) {
            if (st.kind === SyntaxKind.FunctionDeclaration || st.kind === SyntaxKind.ClassDeclaration) {
              const decl = st as ts.FunctionDeclaration | ts.ClassDeclaration;
              const text = sf.text.slice(st.getStart(sf), st.getEnd());
              const refs = collectReferencedIdents(st);
              const name = decl.name?.text;
              if (name) {
                addTopDecl(name, text, refs, canon);
              }
              if (decl.modifiers?.some((m) => m.kind === SyntaxKind.DefaultKeyword)) {
                addTopDecl(defaultKey(canon), text, refs);
              }
            } else if (st.kind === SyntaxKind.ExportAssignment) {
              addTopDecl(defaultKey(canon), sf.text.slice(st.getStart(sf), st.getEnd()), collectReferencedIdents(st));
            } else if (st.kind === SyntaxKind.VariableStatement) {
              const vs = st as ts.VariableStatement;
              const text = sf.text.slice(st.getStart(sf), st.getEnd());
              const refs = collectReferencedIdents(st);
              for (const vd of vs.declarationList.declarations) {
                if (vd.name.kind === SyntaxKind.Identifier) {
                  addTopDecl((vd.name as ts.Identifier).text, text, refs, canon);
                }
              }
            } else if (st.kind === SyntaxKind.ImportDeclaration) {
              const imp = st as ts.ImportDeclaration;
              const clause = imp.importClause;
              if (clause && imp.moduleSpecifier.kind === SyntaxKind.StringLiteral) {
                const text = sf.text.slice(st.getStart(sf), st.getEnd());
                const spec = (imp.moduleSpecifier as ts.StringLiteral).text;
                const local = resolveLocalSpecifier(spec, resolve(f), session);
                const targetCanon = local?.kind === "local-ts" ? safeRealpath(local.path) : undefined;
                if (clause.name) {
                  if (targetCanon) {
                    pendingDefaultImports.push({ local: clause.name.text, targetCanon, text, canonFile: canon });
                  } else {
                    addTopDecl(clause.name.text, text, new Set(), canon);
                  }
                }
                const nb = clause.namedBindings;
                if (nb) {
                  if (nb.kind === SyntaxKind.NamedImports) {
                    for (const el of (nb as ts.NamedImports).elements) {
                      const importedName = (el.propertyName ?? el.name).text;
                      if (importedName === "default" && targetCanon) {
                        pendingDefaultImports.push({ local: el.name.text, targetCanon, text, canonFile: canon });
                      } else if (el.propertyName) {
                        addTopDecl(el.name.text, text, new Set([el.propertyName.text]), canon);
                      } else {
                        addFileDeclName(canon, el.name.text);
                      }
                    }
                  } else if (nb.kind === SyntaxKind.NamespaceImport && targetCanon) {
                    pendingNsImports.push({
                      local: (nb as ts.NamespaceImport).name.text,
                      targetCanon,
                      text,
                      canonFile: canon,
                    });
                  }
                }
              }
            } else if (st.kind === SyntaxKind.ExportDeclaration) {
              const ed = st as ts.ExportDeclaration;
              const text = sf.text.slice(st.getStart(sf), st.getEnd());
              const spec =
                ed.moduleSpecifier?.kind === SyntaxKind.StringLiteral
                  ? (ed.moduleSpecifier as ts.StringLiteral).text
                  : undefined;
              const local = spec ? resolveLocalSpecifier(spec, resolve(f), session) : undefined;
              const targetCanon = local?.kind === "local-ts" ? safeRealpath(local.path) : undefined;
              if (ed.exportClause?.kind === SyntaxKind.NamedExports) {
                for (const el of (ed.exportClause as ts.NamedExports).elements) {
                  const exported = el.name.text;
                  const orig = (el.propertyName ?? el.name).text;
                  const refName = orig === "default" && targetCanon ? defaultKey(targetCanon) : orig;
                  if (exported === "default") {
                    addTopDecl(defaultKey(canon), text, new Set([refName]));
                  } else if (el.propertyName || (targetCanon && orig === "default")) {
                    addTopDecl(exported, text, new Set([refName]), canon);
                  } else {
                    addFileDeclName(canon, exported);
                  }
                }
              } else if (ed.exportClause?.kind === SyntaxKind.NamespaceExport && targetCanon) {
                pendingNsImports.push({
                  local: (ed.exportClause as ts.NamespaceExport).name.text,
                  targetCanon,
                  text,
                  canonFile: canon,
                });
              } else if (!ed.exportClause && targetCanon) {
                starReexports.push({ fromCanon: canon, targetCanon });
              }
            } else if (
              st.kind === SyntaxKind.ExpressionStatement &&
              (st as ts.ExpressionStatement).expression.kind === SyntaxKind.CallExpression
            ) {
              const call = (st as ts.ExpressionStatement).expression as ts.CallExpression;
              const callee = unwrapParens(call.expression);
              const arg0 = call.arguments[0];
              if (
                callee.kind === SyntaxKind.Identifier &&
                (callee as ts.Identifier).text === "test" &&
                arg0 &&
                (arg0.kind === SyntaxKind.StringLiteral ||
                  arg0.kind === SyntaxKind.NoSubstitutionTemplateLiteral)
              ) {
                const tName = (arg0 as ts.StringLiteral).text;
                const info = {
                  text: sf.text.slice(st.getStart(sf), st.getEnd()),
                  refs: collectReferencedIdents(st),
                };
                const mergeTestAst = (k: string): void => {
                  const prev = testAstByKey.get(k);
                  if (!prev) {
                    testAstByKey.set(k, info);
                    return;
                  }
                  const mergedRefs = new Set<string>(prev.refs);
                  for (const r of info.refs) mergedRefs.add(r);
                  testAstByKey.set(k, { text: `${prev.text}\0${info.text}`, refs: mergedRefs });
                };
                mergeTestAst(`${df}::${tName}`);
                mergeTestAst(`${canon}::${tName}`);
                mergeTestAst(`::${tName}`);
              }
            }
          }
        }
        let reexportChanged = true;
        while (reexportChanged) {
          reexportChanged = false;
          for (const edge of starReexports) {
            const srcNames = declNamesByFile.get(edge.targetCanon);
            if (!srcNames) continue;
            for (const n of srcNames) {
              const prev = declNamesByFile.get(edge.fromCanon);
              if (!prev?.has(n)) {
                addFileDeclName(edge.fromCanon, n);
                reexportChanged = true;
              }
            }
          }
        }
        for (const di of pendingDefaultImports) {
          addTopDecl(di.local, di.text, new Set([defaultKey(di.targetCanon)]), di.canonFile);
        }
        for (const ns of pendingNsImports) {
          const names = declNamesByFile.get(ns.targetCanon);
          const refs = new Set<string>(names ?? []);
          const defKey = defaultKey(ns.targetCanon);
          if (topDeclByName.has(defKey)) refs.add(defKey);
          if (refs.size > 0) {
            addTopDecl(ns.local, ns.text, refs, ns.canonFile);
          }
        }

        const hashTransitiveNames = (roots: Iterable<string>, hash: ReturnType<typeof createHash>): void => {
          const visited = new Set<string>();
          const queue = [...roots];
          while (queue.length > 0) {
            const name = queue.shift()!;
            if (visited.has(name)) continue;
            visited.add(name);
            const decls = topDeclByName.get(name);
            if (!decls) continue;
            for (const d of decls) {
              hash.update("\0DECL\0").update(name).update("\0").update(d.text);
              for (const r of d.refs) {
                if (!visited.has(r) && topDeclByName.has(r)) queue.push(r);
              }
            }
          }
        };

        const irJsonReplacer = (key: string, v: unknown): unknown => {
          if (key === "pos" || key === "range") return undefined;
          if (typeof v === "bigint") return `${v}n`;
          if (typeof v === "number") {
            if (Object.is(v, -0)) return "-0";
            if (Number.isNaN(v)) return "NaN";
            if (!Number.isFinite(v)) return v > 0 ? "Infinity" : "-Infinity";
          }
          return v;
        };

        const computeTargetCacheKey = (
          target: TargetInfo,
          fnMutants: readonly IrMutantSpec[],
          reachingTestsForFn: readonly BaselineTest[],
        ): string => {
          const h = createHash("sha256");
          h.update(nonFnContextHash).update("\0TARGET\0").update(target.file).update("\0").update(target.name);
          const pair = sfByCanon.get(target.file);
          const baseLine =
            target.astNode && pair
              ? pair.sf.getLineAndCharacterOfPosition(target.astNode.getStart(pair.sf)).line + 1
              : target.irFn?.range?.start.line ?? 1;
          if (target.astNode && pair) {
            h.update("\0AST\0").update(pair.sf.text.slice(target.astNode.getStart(pair.sf), target.astNode.getEnd()));
            hashTransitiveNames(collectReferencedIdents(target.astNode), h);
          }
          if (target.classNode && pair) {
            h.update("\0CLS\0").update(pair.sf.text.slice(target.classNode.getStart(pair.sf), target.classNode.getEnd()));
            hashTransitiveNames(collectReferencedIdents(target.classNode), h);
          }
          if (target.irFn) {
            const visitedIr = new Set<string>();
            const q = [target.irFn.name];
            while (q.length > 0) {
              const nm = q.shift()!;
              if (visitedIr.has(nm)) continue;
              visitedIr.add(nm);
              const f = irFnByName.get(nm);
              if (!f) continue;
              h.update("\0IR\0")
                .update(nm)
                .update("\0")
                .update(
                  JSON.stringify(
                    { params: f.params, ret: f.ret, ensures: f.ensures, body: f.body },
                    irJsonReplacer,
                  ),
                );
              const fp = sfByCanon.get(f.file);
              const decl = strictDeclByKey.get(`${f.file}::${f.sourceName}`)?.decl;
              if (fp && decl) {
                h.update("\0").update(fp.sf.text.slice(decl.getStart(fp.sf), decl.getEnd()));
              }
              for (const c of irCallsByName.get(nm) ?? []) {
                if (!visitedIr.has(c)) q.push(c);
              }
            }
          }
          // Relative mutant signatures + which mutants were reached in baseline
          for (const m of fnMutants) {
            const reachedCount = baselineTests.filter((bt) => bt.reachedMutants.has(m.id)).length;
            h.update("\0M\0")
              .update(m.op)
              .update(":")
              .update(String(m.range.start.line - baseLine))
              .update(":")
              .update(String(m.range.start.col))
              .update(":")
              .update(m.isDeleteStmt ? "1" : "0")
              .update(":")
              .update(String(reachedCount));
          }
          // Reaching tests + their transitive helper dependencies
          const sortedTests = [...reachingTestsForFn].sort((a, b) => a.index - b.index);
          for (const bt of sortedTests) {
            h.update("\0T\0").update(bt.name).update("\0").update(bt.file ?? "");
            const tInfo =
              testAstByKey.get(`${bt.file ?? ""}::${bt.name}`) ??
              testAstByKey.get(`::${bt.name}`);
            if (tInfo) {
              h.update("\0").update(tInfo.text);
              hashTransitiveNames(tInfo.refs, h);
            } else {
              h.update("\0").update(bt.fnSource);
            }
          }
          return h.digest("hex").slice(0, 32);
        };




        // ---- Step 3 & 4: Resolve cache hits and execute uncached mutants + witnesses inside worker ----
        const mutantsByFnId = new Map<number, IrMutantSpec[]>();
        for (const m of allMutants) {
          let list = mutantsByFnId.get(m.fnId);
          if (!list) {
            list = [];
            mutantsByFnId.set(m.fnId, list);
          }
          list.push(m);
        }

        const cachedByFnId = new Map<number, readonly CachedMutantEntry[]>();
        const cacheKeyByFnId = new Map<number, string>();
        const uncachedTasks: MutateWorkerTargetTask[] = [];

        for (const [fnId, fnMutants] of mutantsByFnId) {
          const target = targetsById.get(fnId);
          if (!target) continue;
          const reachingFnTests = baselineTests.filter(
            (bt) => bt.reachedFns.has(fnId) || fnMutants.some((m) => bt.reachedMutants.has(m.id)),
          );
          const cacheId = `${target.file}::${target.name}`;
          const cacheKey = useCache ? computeTargetCacheKey(target, fnMutants, reachingFnTests) : "";
          cacheKeyByFnId.set(fnId, cacheKey);
          const cachedEntry =
            useCache && Object.hasOwn(cacheStore, cacheId) ? cacheStore[cacheId] : undefined;

          if (
            useCache &&
            cachedEntry &&
            typeof cachedEntry === "object" &&
            cachedEntry.key === cacheKey &&
            Array.isArray(cachedEntry.mutants) &&
            cachedEntry.mutants.length === fnMutants.length &&
            cachedEntry.mutants.every(
              (c) =>
                c &&
                typeof c === "object" &&
                (c.status === "killed" || c.status === "survived" || c.status === "timeout"),
            )
          ) {
            cachedByFnId.set(fnId, cachedEntry.mutants);
            continue;
          }

          const mutantTasks: MutateWorkerMutantTask[] = fnMutants.map((m) => ({
            id: m.id,
            isDeleteStmt: m.isDeleteStmt,
            reaching: baselineTests
              .filter((bt) => bt.reachedMutants.has(m.id))
              .sort((a, b) => a.durationMs - b.durationMs)
              .map((bt) => ({ index: bt.index, durationMs: bt.durationMs, steps: bt.steps })),
          }));
          uncachedTasks.push({
            fnId,
            targetName: target.name,
            ...(target.witness ? { witness: target.witness } : {}),
            mutants: mutantTasks,
          });
        }

        const resultsByFnId = new Map<number, MutateWorkerTargetResult>();
        if (uncachedTasks.length > 0) {
          worker.postMessage({ kind: "run-targets", tasks: uncachedTasks } satisfies MutateWorkerCommand);
          const targetsReply = await recvReply();
          if (targetsReply.kind === "error") throwWorkerReplyErr(targetsReply);
          if (targetsReply.kind !== "targets") {
            throw new Error(`unexpected mutate worker targets reply: ${targetsReply.kind}`);
          }
          for (const r of targetsReply.results) {
            resultsByFnId.set(r.fnId, r);
          }
        } else {
          worker.postMessage({ kind: "done" } satisfies MutateWorkerCommand);
          const doneReply = await recvReply();
          if (doneReply.kind === "error") throwWorkerReplyErr(doneReply);
        }

        const reports: MutantReport[] = [];
        let killed = 0;
        let survived = 0;
        let timeout = 0;
        let unreached = 0;
        let cachedCount = 0;

        for (const [fnId, fnMutants] of mutantsByFnId) {
          const target = targetsById.get(fnId);
          if (!target) continue;
          const cacheId = `${target.file}::${target.name}`;
          const cacheKey = cacheKeyByFnId.get(fnId) ?? "";
          const cachedMutants = cachedByFnId.get(fnId);

          if (cachedMutants) {
            for (let i = 0; i < fnMutants.length; i++) {
              const m = fnMutants[i]!;
              const c = cachedMutants[i]!;
              const isUnreached = !baselineTests.some((bt) => bt.reachedMutants.has(m.id));
              if (c.status === "killed") killed++;
              else if (c.status === "timeout") timeout++;
              else {
                survived++;
                if (isUnreached) unreached++;
              }
              cachedCount++;
              reports.push({
                id: m.id,
                file: target.displayFile,
                fn: target.sourceName,
                layer: target.layer,
                op: m.op,
                range: irRangeToRange(m.range),
                status: c.status,
                ...(c.killedBy !== undefined ? { killedBy: c.killedBy } : {}),
                ...(c.deadCode ? { deadCode: true } : {}),
                ...(c.witness ? { witness: c.witness } : {}),
                cached: true,
              });
            }
            continue;
          }

          const targetRes = resultsByFnId.get(fnId)!;
          unreached += targetRes.unreachedCount;
          const newCachedMutants: CachedMutantEntry[] = [];
          for (let i = 0; i < fnMutants.length; i++) {
            const m = fnMutants[i]!;
            const res = targetRes.mutants[i]!;
            if (res.status === "killed") killed++;
            else if (res.status === "timeout") timeout++;
            else survived++;
            const entry: CachedMutantEntry = {
              status: res.status,
              ...(res.killedBy !== undefined ? { killedBy: res.killedBy } : {}),
              ...(res.deadCode ? { deadCode: true } : {}),
              ...(res.witness ? { witness: res.witness } : {}),
            };
            newCachedMutants.push(entry);
            reports.push({
              id: m.id,
              file: target.displayFile,
              fn: target.sourceName,
              layer: target.layer,
              op: m.op,
              range: irRangeToRange(m.range),
              ...entry,
            });
          }

          if (useCache) {
            const entry: MutateCacheEntry = { key: cacheKey, mutants: newCachedMutants };
            cacheStore[cacheId] = entry;
            dirtyCacheEntries.set(cacheId, entry);
          }
        }

        if (useCache && dirtyCacheEntries.size > 0) {
          mergeWriteJsonCacheAtomic(cacheFile, dirtyCacheEntries);
        }

        const total = reports.length;
        const score = total === 0 ? 1 : (killed + timeout) / total;
        return {
          diagnostics,
          mutants: reports,
          summary: {
            total,
            killed,
            survived,
            timeout,
            unreached,
            score,
            cached: cachedCount,
            skipped,
            skippedTests,
          },
          files: graphFiles,
        };
      } finally {
        await worker.terminate();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    if (ownSession) session.close();
  }
}

/** Runs single-build C (`strict`/`rt`) + JS (`managed`) mutation testing with witness search on `entryFile`. */
export function mutateFile(entryFile: string, opts?: MutateOptions): Promise<MutateResult> {
  return runExclusive(() => mutateFileNow(entryFile, opts));
}
