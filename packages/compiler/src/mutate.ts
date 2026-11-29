// Stage 4 Slice 4C: Single-build C (`strict`/`rt`, -DTRIAD_MUTATE=1 -O1) + thin JS 1-build switch (`managed`)
// mutation testing orchestrator with reached filtering, `.triad-cache/mutate.json` diff caching,
// `// triad-equivalent[op,...]: reason` suppression, and both-layer witness search (D5-D7).
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { asTrap, type Ffi, type Spawn } from "@triad/core";
import {
  DEFAULT_FORALL_SEED,
  NATIVE_HANDLE_SYMBOL,
  createRng,
  deepEq,
  formatArgs,
  generateRaw,
  materializeArgs,
  shrinkRaw,
  type AllocStats,
  type GenDesc,
  type GenNumType,
  type GenRecField,
  type NativeMaterializeHooks,
  type RegisteredTest,
  type TestAllocHooks,
} from "@triad/core/internal";
import { isAsyncFn, unwrapParens } from "./ast-utils.ts";
import { writeJsonCacheAtomic } from "./build-cache.ts";
import { dedupeDiagnostics, type Diagnostic, type Range } from "./diagnostics.ts";
import type { IrMutantSpec } from "./emit-c-core.ts";
import { isMaterializableHandleType } from "./emit-c-handles.ts";
import { emitNodeAddonC } from "./emit-c-napi.ts";
import {
  emitManagedJs,
  type EmitManagedMutateTarget,
} from "./emit-managed.ts";
import { resolveGenDescFromTypeNode } from "./gendesc.ts";
import type { IrExpr, IrFn, IrModule, IrRange, IrStmt } from "./ir.ts";
import { lowerCheckedProgramToIr } from "./ir-lower.ts";
import {
  buildNativeAddon,
  type AllocBudgetPrev,
  type BuildNativeOptions,
  type MutReachedSnapshot,
} from "./native.ts";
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
  createAllocBudgetController,
  resolveBareSpecifierFrom,
  resolveLocalSpecifier,
  runExclusive,
  transpileIfNodeModulesTs,
} from "./test-runner.ts";
import {
  SyntaxKind,
  createTsSession,
  resolveTriadCoreEntry,
  resolveTriadCoreInternalEntry,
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
const WITNESS_TRIALS = 80;
const WITNESS_MAX_REJECTS = 400;
const WITNESS_STEP_LIMIT = 50_000;
const MAX_SNAPSHOT_ELEMS = 1024;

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

function parseSuppressions(text: string): Map<number, Set<string> | "*"> {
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
  const REGEX_PRE_WORDS = new Set([
    "return",
    "throw",
    "case",
    "delete",
    "void",
    "typeof",
    "await",
    "yield",
    "in",
    "instanceof",
    "of",
    "new",
    "do",
    "else",
  ]);
  const isNewlineAt = (idx: number): number => {
    const ch = text.charCodeAt(idx);
    if (ch === 13) return text.charCodeAt(idx + 1) === 10 ? 2 : 1;
    if (ch === 10 || ch === 0x2028 || ch === 0x2029) return 1;
    return 0;
  };
  let lineNum = 1;
  let lineStart = 0;
  let canStartRegex = true;
  const tplBraceStack: number[] = [];
  let inTemplateText = false;
  let i = 0;
  while (i < text.length) {
    const nlLen = isNewlineAt(i);
    if (nlLen > 0) {
      i += nlLen;
      lineNum++;
      lineStart = i;
      continue;
    }
    const ch = text[i]!;
    if (inTemplateText) {
      if (ch === "\\") {
        const escNl = isNewlineAt(i + 1);
        if (escNl > 0) {
          i += 1 + escNl;
          lineNum++;
          lineStart = i;
        } else {
          i += 2;
        }
        continue;
      }
      if (ch === "`") {
        inTemplateText = false;
        canStartRegex = false;
        i++;
        continue;
      }
      if (ch === "$" && text[i + 1] === "{") {
        inTemplateText = false;
        tplBraceStack.push(0);
        canStartRegex = true;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\v" || ch === "\f") {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      i++;
      while (i < text.length) {
        const sc = text[i]!;
        if (sc === "\\") {
          const escNl = isNewlineAt(i + 1);
          if (escNl > 0) {
            i += 1 + escNl;
            lineNum++;
            lineStart = i;
          } else {
            i += 2;
          }
          continue;
        }
        if (isNewlineAt(i) > 0) break;
        i++;
        if (sc === q) break;
      }
      canStartRegex = false;
      continue;
    }
    if (ch === "`") {
      inTemplateText = true;
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      const commentStart = i;
      i += 2;
      while (i < text.length && isNewlineAt(i) === 0) i++;
      const commentText = text.slice(commentStart, i);
      const m = EQUIV_COMMENT_RE.exec(commentText);
      if (m) {
        const rawList = m[1];
        const ops: readonly string[] | "*" =
          rawList !== undefined
            ? rawList
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : "*";
        add(lineNum, ops);
        if (text.slice(lineStart, commentStart).trim() === "") {
          add(lineNum + 1, ops);
        }
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length) {
        if (text[i] === "*" && text[i + 1] === "/") {
          i += 2;
          break;
        }
        const bNl = isNewlineAt(i);
        if (bNl > 0) {
          i += bNl;
          lineNum++;
          lineStart = i;
        } else {
          i++;
        }
      }
      continue;
    }
    if (ch === "/" && canStartRegex) {
      i++;
      let inClass = false;
      while (i < text.length) {
        const rc = text[i]!;
        if (rc === "\\") {
          if (isNewlineAt(i + 1) > 0) break;
          i += 2;
          continue;
        }
        if (isNewlineAt(i) > 0) break;
        if (rc === "[") inClass = true;
        else if (rc === "]") inClass = false;
        else if (rc === "/" && !inClass) {
          i++;
          while (i < text.length && /[a-zA-Z]/.test(text[i]!)) i++;
          break;
        }
        i++;
      }
      canStartRegex = false;
      continue;
    }
    if (ch === "{") {
      if (tplBraceStack.length > 0) tplBraceStack[tplBraceStack.length - 1]!++;
      canStartRegex = true;
      i++;
      continue;
    }
    if (ch === "}") {
      if (tplBraceStack.length > 0) {
        if (tplBraceStack[tplBraceStack.length - 1] === 0) {
          tplBraceStack.pop();
          inTemplateText = true;
          i++;
          continue;
        }
        tplBraceStack[tplBraceStack.length - 1]!--;
      }
      canStartRegex = true;
      i++;
      continue;
    }
    if (/[a-zA-Z_$]/.test(ch)) {
      const start = i;
      i++;
      while (i < text.length && /[a-zA-Z0-9_$]/.test(text[i]!)) i++;
      const word = text.slice(start, i);
      canStartRegex = REGEX_PRE_WORDS.has(word);
      continue;
    }
    if (/[0-9]/.test(ch)) {
      while (i < text.length && /[0-9a-zA-Z_.]/.test(text[i]!)) i++;
      canStartRegex = false;
      continue;
    }
    if (ch === ")" || ch === "]") {
      canStartRegex = false;
      i++;
      continue;
    }
    if ((ch === "+" && text[i + 1] === "+") || (ch === "-" && text[i + 1] === "-")) {
      canStartRegex = false;
      i += 2;
      continue;
    }
    canStartRegex = true;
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

function readMutateCache(cacheFile: string): MutateCacheStore {
  try {
    if (!existsSync(cacheFile)) return {};
    const parsed = JSON.parse(readFileSync(cacheFile, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return parsed as MutateCacheStore;
  } catch {
    return {};
  }
}

function writeMutateCache(cacheFile: string, store: MutateCacheStore): void {
  try {
    writeJsonCacheAtomic(cacheFile, store);
  } catch {
    // Gracefully skip cache writes on read-only directories (D7).
  }
}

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
      const ok = strictTypeToGenDesc(ty.ok, nativeTypes, false);
      const err = strictTypeToGenDesc(ty.err, nativeTypes, false);
      if (!ok || !err) return undefined;
      return {
        k: "union",
        m: [
          { k: "rec", f: [{ n: "kind", d: { k: "lit", v: ["ok"] } }, { n: "value", d: ok }] },
          { k: "rec", f: [{ n: "kind", d: { k: "lit", v: ["err"] } }, { n: "error", d: err }] },
        ],
      };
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

// ---- Structural Snapshot & Witness Formatting (handles Vec/Slice/OwnedStruct without T008) ----

function isNativeHandleObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && NATIVE_HANDLE_SYMBOL in v;
}

function setOwnProp(obj: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function isDisposedHandleError(err: unknown): boolean {
  return asTrap(err)?.code === "T008";
}

function snapshotByGenDesc(val: unknown, desc: GenDesc, seen = new Set<unknown>()): unknown {
  if (val === null || val === undefined || typeof val !== "object") return val;
  if (seen.has(val)) return "[Circular]";
  seen.add(val);
  try {
    switch (desc.k) {
      case "vec": {
        const h = val as { readonly length: number; get(i: number): unknown };
        const origLen = h.length;
        const len = Math.min(origLen, MAX_SNAPSHOT_ELEMS);
        const arr: unknown[] = [];
        for (let i = 0; i < len; i++) arr.push(snapshotByGenDesc(h.get(i), desc.of, seen));
        if (origLen > MAX_SNAPSHOT_ELEMS) arr.push({ __triadTruncatedLen: origLen });
        return arr;
      }
      case "ownedStruct": {
        const h = val as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const f of desc.f) {
          setOwnProp(out, f.n, snapshotByGenDesc(h[f.n], f.d, seen));
        }
        return out;
      }
      case "rec": {
        const o = val as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const f of desc.f) {
          if (f.opt && !Object.hasOwn(o, f.n)) continue;
          setOwnProp(out, f.n, snapshotByGenDesc(o[f.n], f.d, seen));
        }
        return out;
      }
      case "opt":
        return snapshotByGenDesc(val, desc.of, seen);
      case "union": {
        const o = val as Record<string, unknown>;
        if (typeof o.kind === "string") {
          const match = desc.m.find(
            (m) =>
              m.k === "rec" &&
              m.f.some((f) => f.n === "kind" && f.d.k === "lit" && f.d.v.includes(o.kind as string)),
          );
          if (match) return snapshotByGenDesc(val, match, seen);
        }
        return snapshotDynamic(val, seen);
      }
      case "arr": {
        const a = val as unknown[];
        const origLen = a.length;
        const len = Math.min(origLen, MAX_SNAPSHOT_ELEMS);
        const out: unknown[] = [];
        for (let i = 0; i < len; i++) out.push(snapshotByGenDesc(a[i], desc.of, seen));
        if (origLen > MAX_SNAPSHOT_ELEMS) out.push({ __triadTruncatedLen: origLen });
        return out;
      }
      case "tup": {
        const a = val as unknown[];
        return desc.e.map((d, i) => snapshotByGenDesc(a[i], d, seen));
      }
      case "set": {
        const s = val as Set<unknown>;
        const items: unknown[] = [];
        for (const item of s) {
          if (items.length >= MAX_SNAPSHOT_ELEMS) break;
          items.push(snapshotByGenDesc(item, desc.of, seen));
        }
        return {
          __triadSet: items,
          ...(s.size > MAX_SNAPSHOT_ELEMS ? { __triadTruncatedLen: s.size } : {}),
        };
      }
      case "map": {
        const m = val as Map<unknown, unknown>;
        const entries: [unknown, unknown][] = [];
        for (const [k, v] of m) {
          if (entries.length >= MAX_SNAPSHOT_ELEMS) break;
          entries.push([snapshotByGenDesc(k, desc.key, seen), snapshotByGenDesc(v, desc.val, seen)]);
        }
        return {
          __triadMap: entries,
          ...(m.size > MAX_SNAPSHOT_ELEMS ? { __triadTruncatedLen: m.size } : {}),
        };
      }
      default:
        return snapshotDynamic(val, seen);
    }
  } catch (err) {
    if (isDisposedHandleError(err)) return "[DisposedHandle]";
    throw err;
  } finally {
    seen.delete(val);
  }
}

function snapshotByStrictType(val: unknown, ty: StrictType, seen = new Set<unknown>()): unknown {
  if (val === null || val === undefined || typeof val !== "object") return val;
  if (seen.has(val)) return "[Circular]";
  seen.add(val);
  try {
    switch (ty.k) {
      case "vec":
      case "slice": {
        const h = val as { readonly length: number; get(i: number): unknown };
        const origLen = h.length;
        const len = Math.min(origLen, MAX_SNAPSHOT_ELEMS);
        const arr: unknown[] = [];
        for (let i = 0; i < len; i++) arr.push(snapshotByStrictType(h.get(i), ty.elem, seen));
        if (origLen > MAX_SNAPSHOT_ELEMS) arr.push({ __triadTruncatedLen: origLen });
        return arr;
      }
      case "record": {
        const o = val as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const f of ty.fields) {
          setOwnProp(out, f.name, snapshotByStrictType(o[f.name], f.type, seen));
        }
        return out;
      }
      case "option":
        return snapshotByStrictType(val, ty.inner, seen);
      case "result": {
        const o = val as Record<string, unknown>;
        if (o.kind === "ok") return { kind: "ok", value: snapshotByStrictType(o.value, ty.ok, seen) };
        if (o.kind === "err") return { kind: "err", error: snapshotByStrictType(o.error, ty.err, seen) };
        return snapshotDynamic(val, seen);
      }
      case "taggedUnion": {
        const o = val as Record<string, unknown>;
        const v = ty.variants.find((vr) => vr.tag === o.kind);
        if (v) {
          const out: Record<string, unknown> = {};
          for (const f of v.fields) {
            setOwnProp(out, f.name, f.name === "kind" ? v.tag : snapshotByStrictType(o[f.name], f.type, seen));
          }
          return out;
        }
        return snapshotDynamic(val, seen);
      }
      case "ref":
      case "mut":
        return snapshotByStrictType(val, ty.inner, seen);
      default:
        return snapshotDynamic(val, seen);
    }
  } catch (err) {
    if (isDisposedHandleError(err)) return "[DisposedHandle]";
    throw err;
  } finally {
    seen.delete(val);
  }
}

function snapshotDynamic(val: unknown, seen = new Set<unknown>()): unknown {
  if (val === null || val === undefined || typeof val !== "object") return val;
  if (seen.has(val)) return "[Circular]";
  seen.add(val);
  try {
    if (isNativeHandleObj(val)) {
      const h = val as { readonly length?: unknown; get?: unknown; insert?: unknown };
      if (typeof h.length === "number" && typeof h.get === "function" && typeof h.insert !== "function") {
        const origLen = h.length;
        const len = Math.min(origLen, MAX_SNAPSHOT_ELEMS);
        const arr: unknown[] = [];
        const getFn = h.get as (this: unknown, idx: number) => unknown;
        for (let i = 0; i < len; i++) arr.push(snapshotDynamic(getFn.call(val, i), seen));
        if (origLen > MAX_SNAPSHOT_ELEMS) arr.push({ __triadTruncatedLen: origLen });
        return arr;
      }
      // OwnedStruct fallback: read non-enumerable prototype getters defined directly on handle's prototype.
      const proto = Object.getPrototypeOf(val) as Record<string, unknown> | null;
      if (proto && proto !== Object.prototype) {
        const out: Record<string, unknown> = {};
        for (const name of Object.getOwnPropertyNames(proto)) {
          if (name === "constructor" || name === "dispose") continue;
          const desc = Object.getOwnPropertyDescriptor(proto, name);
          if (desc?.get) {
            setOwnProp(out, name, snapshotDynamic((val as Record<string, unknown>)[name], seen));
          }
        }
        return out;
      }
      return "[NativeHandle]";
    }
    if (Array.isArray(val)) {
      const origLen = val.length;
      const len = Math.min(origLen, MAX_SNAPSHOT_ELEMS);
      const out: unknown[] = [];
      for (let i = 0; i < len; i++) out.push(snapshotDynamic(val[i], seen));
      if (origLen > MAX_SNAPSHOT_ELEMS) out.push({ __triadTruncatedLen: origLen });
      return out;
    }
    if (val instanceof Map) {
      const entries: [unknown, unknown][] = [];
      for (const [k, v] of val) {
        if (entries.length >= MAX_SNAPSHOT_ELEMS) break;
        entries.push([snapshotDynamic(k, seen), snapshotDynamic(v, seen)]);
      }
      return {
        __triadMap: entries,
        ...(val.size > MAX_SNAPSHOT_ELEMS ? { __triadTruncatedLen: val.size } : {}),
      };
    }
    if (val instanceof Set) {
      const items: unknown[] = [];
      for (const v of val) {
        if (items.length >= MAX_SNAPSHOT_ELEMS) break;
        items.push(snapshotDynamic(v, seen));
      }
      return {
        __triadSet: items,
        ...(val.size > MAX_SNAPSHOT_ELEMS ? { __triadTruncatedLen: val.size } : {}),
      };
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      setOwnProp(out, k, snapshotDynamic(v, seen));
    }
    return out;
  } catch (err) {
    if (isDisposedHandleError(err)) return "[DisposedHandle]";
    throw err;
  } finally {
    seen.delete(val);
  }
}

function disposeHandlesInValue(
  val: unknown,
  disposeIfOwned: (h: unknown) => void,
  seen = new Set<unknown>(),
): void {
  if (val === null || val === undefined || typeof val !== "object") return;
  if (seen.has(val)) return;
  seen.add(val);
  if (isNativeHandleObj(val)) {
    disposeIfOwned(val);
    return;
  }
  if (Array.isArray(val)) {
    for (const el of val) disposeHandlesInValue(el, disposeIfOwned, seen);
    return;
  }
  if (val instanceof Map) {
    for (const [k, v] of val) {
      disposeHandlesInValue(k, disposeIfOwned, seen);
      disposeHandlesInValue(v, disposeIfOwned, seen);
    }
    return;
  }
  if (val instanceof Set) {
    for (const v of val) disposeHandlesInValue(v, disposeIfOwned, seen);
    return;
  }
  for (const v of Object.values(val)) {
    disposeHandlesInValue(v, disposeIfOwned, seen);
  }
}

function formatSnapVal(v: unknown): string {
  if (v === undefined) return "undefined";
  if (v === null) return "null";
  if (typeof v === "bigint") return `${v}n`;
  if (typeof v === "number") {
    if (Object.is(v, -0)) return "-0";
    return String(v);
  }
  if (typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(formatSnapVal).join(",")}]`;
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o.__triadTruncatedLen === "number" && Object.keys(o).length === 1) {
      return `...(${o.__triadTruncatedLen})`;
    }
    if (Array.isArray(o.__triadSet)) {
      const items = (o.__triadSet as unknown[]).map(formatSnapVal);
      if (typeof o.__triadTruncatedLen === "number") items.push(`...(${o.__triadTruncatedLen})`);
      return `Set(${items.join(",")})`;
    }
    if (Array.isArray(o.__triadMap)) {
      const pairs = (o.__triadMap as [unknown, unknown][]).map(
        ([k, val]) => `${formatSnapVal(k)}=>${formatSnapVal(val)}`,
      );
      if (typeof o.__triadTruncatedLen === "number") pairs.push(`...(${o.__triadTruncatedLen})`);
      return `Map(${pairs.join(",")})`;
    }
    const keys = Object.keys(o);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${formatSnapVal(o[k])}`).join(",")}}`;
  }
  return String(v);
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

function collectIrFnCalls(fn: IrFn): Set<string> {
  const calls = new Set<string>();
  const walkExpr = (e: IrExpr): void => {
    switch (e.k) {
      case "call":
        calls.add(e.fn);
        for (const a of e.args) walkExpr(a.expr);
        return;
      case "un":
      case "cast":
        walkExpr(e.expr);
        return;
      case "bin":
        walkExpr(e.left);
        walkExpr(e.right);
        return;
      case "cond":
        walkExpr(e.cond);
        walkExpr(e.then);
        walkExpr(e.else);
        return;
      case "math":
      case "cCall":
        for (const a of e.args) walkExpr(a);
        return;
      case "recordLit":
      case "ownedStructCreate":
      case "cStructLit":
        for (const f of e.fields) walkExpr(f.value);
        return;
      case "fieldGet":
      case "optionIsSome":
      case "optionUnwrap":
      case "resultIsOk":
      case "resultUnwrapOk":
      case "resultUnwrapErr":
      case "taggedKind":
      case "taggedFieldGet":
      case "vecPop":
      case "poolFirstHandle":
      case "arenaMark":
      case "ringPop":
      case "containerProp":
      case "ptrIsNull":
      case "ptrCast":
      case "ptrRead":
      case "ptrBorrow":
      case "ptrUnbox":
      case "cHandleGet":
        walkExpr(e.target);
        return;
      case "optionSome":
      case "resultOk":
      case "ptrBox":
        walkExpr(e.value);
        return;
      case "resultErr":
        walkExpr(e.error);
        return;
      case "cHandleCreate":
        walkExpr(e.ptr);
        return;
      case "vecCreate":
      case "poolCreate":
      case "ringCreate":
        walkExpr(e.cap);
        return;
      case "vecFilled":
        walkExpr(e.len);
        walkExpr(e.value);
        return;
      case "vecTryPush":
      case "poolInsert":
      case "ringPush":
        walkExpr(e.target);
        walkExpr(e.value);
        return;
      case "vecSwapRemove":
      case "sliceGet":
        walkExpr(e.target);
        walkExpr(e.index);
        return;
      case "borrowSlice":
        walkExpr(e.target);
        walkExpr(e.start);
        walkExpr(e.end);
        return;
      case "poolGet":
      case "poolRemove":
      case "poolHas":
      case "poolNextHandle":
        walkExpr(e.target);
        walkExpr(e.handle);
        return;
      case "arenaCreate":
        walkExpr(e.bytes);
        return;
      case "arenaAlloc":
        walkExpr(e.target);
        walkExpr(e.len);
        walkExpr(e.init);
        return;
      case "arenaView":
        walkExpr(e.target);
        walkExpr(e.buf);
        return;
      case "ptrOffset":
        walkExpr(e.target);
        walkExpr(e.count);
        return;
      case "ptrSlice":
        walkExpr(e.target);
        walkExpr(e.len);
        return;
      default:
        return;
    }
  };
  const walkStmt = (s: IrStmt): void => {
    switch (s.k) {
      case "let":
        if (s.init) walkExpr(s.init);
        return;
      case "assign":
        walkExpr(s.value);
        return;
      case "fieldAssign":
      case "vecPush":
      case "sliceFill":
      case "ptrWrite":
        walkExpr(s.target);
        walkExpr(s.value);
        return;
      case "expr":
        walkExpr(s.expr);
        return;
      case "vecReserve":
        walkExpr(s.target);
        walkExpr(s.minCap);
        return;
      case "vecExtendFromSlice":
      case "sliceCopyFrom":
        walkExpr(s.target);
        walkExpr(s.src);
        return;
      case "vecClear":
      case "poolClear":
      case "arenaReset":
        walkExpr(s.target);
        return;
      case "sliceSet":
        walkExpr(s.target);
        walkExpr(s.index);
        walkExpr(s.value);
        return;
      case "poolSet":
        walkExpr(s.target);
        walkExpr(s.handle);
        walkExpr(s.value);
        return;
      case "arenaRewind":
        walkExpr(s.target);
        walkExpr(s.mark);
        return;
      case "resourceInit":
        walkExpr(s.value);
        if (s.ctx) walkExpr(s.ctx);
        return;
      case "resourceDrop":
        calls.add(s.cleanupFn);
        return;
      case "requires":
        walkExpr(s.cond);
        return;
      case "if":
        walkExpr(s.cond);
        for (const st of s.then) walkStmt(st);
        if (s.else) for (const st of s.else) walkStmt(st);
        return;
      case "while":
        if (s.invariants) {
          for (const inv of s.invariants) {
            if (inv.pre) for (const st of inv.pre) walkStmt(st);
            walkExpr(inv.cond);
          }
        }
        walkExpr(s.cond);
        for (const st of s.body) walkStmt(st);
        return;
      case "doWhile":
        if (s.invariants) {
          for (const inv of s.invariants) {
            if (inv.pre) for (const st of inv.pre) walkStmt(st);
            walkExpr(inv.cond);
          }
        }
        if (s.condPre) for (const st of s.condPre) walkStmt(st);
        walkExpr(s.cond);
        for (const st of s.body) walkStmt(st);
        return;
      case "for":
        if (s.init) for (const st of s.init) walkStmt(st);
        if (s.invariants) {
          for (const inv of s.invariants) {
            if (inv.pre) for (const st of inv.pre) walkStmt(st);
            walkExpr(inv.cond);
          }
        }
        if (s.cond) walkExpr(s.cond);
        if (s.step) for (const st of s.step) walkStmt(st);
        for (const st of s.body) walkStmt(st);
        return;
      case "switch":
        walkExpr(s.disc);
        for (const c of s.cases) {
          for (const v of c.values) walkExpr(v);
          for (const st of c.body) walkStmt(st);
        }
        return;
      case "return":
        if (s.value) walkExpr(s.value);
        return;
      default:
        return;
    }
  };
  for (const s of fn.body) walkStmt(s);
  for (const ens of fn.ensures) {
    for (const s of ens.body) walkStmt(s);
  }
  for (const rs of fn.resourceSlots ?? []) {
    calls.add(rs.cleanupFn);
  }
  return calls;
}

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

class MutateSkippedTest extends Error {
  constructor(reason: string) {
    super(`skipped test (${reason})`);
    this.name = "MutateSkippedTest";
  }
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

interface WitnessPlan {
  readonly descs: readonly GenDesc[];
  readonly isMutWriteback: readonly boolean[];
  readonly isMovedByValue: readonly boolean[];
  readonly retStrictTy?: StrictType;
  readonly isManaged: boolean;
  readonly exportAlias?: string;
  readonly exportFile?: string;
}

interface MutControllerMod {
  readonly StepLimitReached: new (msg?: string) => Error;
  readonly OwnRequiresError: new (msg?: string) => Error;
  readonly arm: (mId: number, limit: number, rec: boolean, watch?: number) => number;
  readonly runWith: <T>(token: number, f: () => T) => T;
  readonly abort: (token?: number) => void;
  readonly readReached: () => MutReachedSnapshot;
}

interface MutNativeBridgeMod {
  readonly resetInstance: () => unknown;
  readonly disposeInstance: () => void;
  readonly inst: Record<string, (...args: unknown[]) => unknown>;
  readonly liveAllocs: () => number;
  readonly liveManagedHandles: () => number;
  readonly allocStats: () => AllocStats;
  readonly setAllocBudget: (live: number, total: number, forbid: boolean) => AllocBudgetPrev;
  readonly checkTrapBus: () => void;
  readonly materializeNative: (nativeKey: string, payload: unknown) => unknown;
  readonly disposeIfOwned: (handle: unknown) => void;
  readonly mutArm: (mId: number, limit: number, rec: boolean, watch?: number) => void;
  readonly mutReadReached: () => MutReachedSnapshot;
}

type WitnessOutcome =
  | { readonly kind: "own-req" }
  | { readonly kind: "timeout" }
  | { readonly kind: "trap"; readonly code: string }
  | { readonly kind: "throw"; readonly message: string }
  | { readonly kind: "ok"; readonly ret: unknown; readonly writebacks: readonly (readonly [number, unknown])[] };

function outcomesEqual(a: WitnessOutcome, b: WitnessOutcome): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "trap" && b.kind === "trap") return a.code === b.code;
  if (a.kind === "throw" && b.kind === "throw") return a.message === b.message;
  if (a.kind === "ok" && b.kind === "ok") {
    if (!deepEq(a.ret, b.ret)) return false;
    if (a.writebacks.length !== b.writebacks.length) return false;
    for (let i = 0; i < a.writebacks.length; i++) {
      if (a.writebacks[i]![0] !== b.writebacks[i]![0]) return false;
      if (!deepEq(a.writebacks[i]![1], b.writebacks[i]![1])) return false;
    }
    return true;
  }
  return true;
}

function formatWitnessOutcome(o: WitnessOutcome, other?: WitnessOutcome): string {
  if (o.kind === "trap") return `trap:${o.code}`;
  if (o.kind === "timeout") return "timeout";
  if (o.kind === "throw") return `throw:${o.message}`;
  if (o.kind === "own-req") return "own-req";
  const parts: string[] = [];
  const retMatchesOther = other?.kind === "ok" && deepEq(o.ret, other.ret);
  if (!retMatchesOther || o.writebacks.length === 0) {
    if (!(o.ret === undefined && o.writebacks.length > 0)) {
      parts.push(o.writebacks.length > 0 ? `ret=${formatSnapVal(o.ret)}` : formatSnapVal(o.ret));
    }
  }
  for (let i = 0; i < o.writebacks.length; i++) {
    const [idx, val] = o.writebacks[i]!;
    if (other?.kind === "ok" && other.writebacks[i] && deepEq(val, other.writebacks[i]![1])) {
      continue;
    }
    parts.push(`arg${idx}=${formatSnapVal(val)}`);
  }
  return parts.length > 0 ? parts.join("; ") : formatSnapVal(o.ret);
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
      suppressionsByFile.set(canon, parseSuppressions(sf.text));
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
            if (fnName) {
              const det =
                strict.validStrictFns.has(fn) &&
                ta.collectFunctionCapabilities(fn).length === 0 &&
                !ta.hasNonDeterministicSignature(fn);
              strictDeclByKey.set(`${canon}::${fnName}`, { decl: fn, host, deterministic: det });
              if (
                isTargetFile &&
                (fn.typeParameters?.length ?? 0) > 0 &&
                !instantiatedIrNames.has(`${canon}::${fnName}`)
              ) {
                addSkipped(dispFile(canon), fnName, "uninstantiated-generic");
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
    let coreInternalModRef: typeof import("@triad/core/internal") | undefined;
    let nativeModRef: MutNativeBridgeMod | undefined;

    try {
      const coreEntry = resolveTriadCoreEntry(dirname(absEntry));
      const coreInternalEntry = resolveTriadCoreInternalEntry(dirname(absEntry));
      const coreUrl = transpileIfNodeModulesTs(coreEntry, "__triad_core.mjs", "node", tmpDir);
      const coreInternalUrl = transpileIfNodeModulesTs(
        coreInternalEntry,
        "__triad_core_internal.mjs",
        "node",
        tmpDir,
      );

      const mutPath = join(tmpDir, "__triad_mut.mjs");
      writeFileSync(mutPath, renderMutControllerModule(coreUrl), "utf8");
      const mutUrl = pathToFileURL(mutPath).href;

      const allMutants: IrMutantSpec[] = [];
      const extraNativeTypes = [...extraNativeByKey.values()];
      const needsNative = ir.fns.length > 0 || extraNativeTypes.length > 0;
      let nativeUrl: string | undefined;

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
        const mergedPkgs = [...new Set([...(opts?.nativeOptions?.cPackages ?? []), ...irPkgs])];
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

      const outUrlByFile = new Map<string, string>();
      const outPathByFile = new Map<string, string>();
      const canonicalToGraph = new Map<string, string>();
      for (let i = 0; i < graphFiles.length; i++) {
        const f = graphFiles[i]!;
        const stem = basename(f, ".ts").replace(/[^a-zA-Z0-9._-]/g, "_");
        const outPath = join(tmpDir, `m${i}_${stem}.mjs`);
        outPathByFile.set(f, outPath);
        outUrlByFile.set(f, pathToFileURL(outPath).href);
        canonicalToGraph.set(safeRealpath(f), f);
      }

      for (const f of graphFiles) {
        const absF = resolve(f);
        const host = checked.hostsByFile.get(absF)!;
        const strict = checked.strictByFile.get(absF);
        const realF = safeRealpath(absF);
        const includeFileTests = all ? !canonicalSkip.has(realF) : f === absEntry;
        const fileForAllCalls = checked.forAllCallsByFile.get(absF);
        const fileTargets = managedTargetsByFile.get(realF) ?? new Map<Node, EmitManagedMutateTarget>();
        const fileWitnessExports = witnessExportsByFile.get(realF);

        const emitted = emitManagedJs(host, absF, {
          includeTests: includeFileTests,
          displayFile: dispFile(realF),
          coreSpecifier: coreUrl,
          coreInternalSpecifier: coreInternalUrl,
          sourcemap: false,
          ...(fileForAllCalls && fileForAllCalls.size > 0 ? { forAllCalls: fileForAllCalls } : {}),
          ...(nativeUrl
            ? {
                native: {
                  specifier: nativeUrl,
                  ir,
                  ...(strict ? { strict } : {}),
                  checkTrapBus: true,
                },
              }
            : {}),
          mutate: {
            runtimeSpecifier: mutUrl,
            targets: fileTargets,
            isSuppressed,
            mutants: allMutants,
            ...(fileWitnessExports && fileWitnessExports.size > 0
              ? { witnessExports: fileWitnessExports }
              : {}),
          },
          resolveImport(spec, fromFile) {
            if (spec === "@triad/core") return coreUrl;
            if (spec === "@triad/core/internal") return coreInternalUrl;
            const local = resolveLocalSpecifier(spec, fromFile, session);
            if (local) {
              if (local.kind === "local-ts") {
                const targetGraphFile = canonicalToGraph.get(local.path) ?? resolve(local.path);
                return outUrlByFile.get(targetGraphFile);
              }
              return pathToFileURL(local.path).href;
            }
            return resolveBareSpecifierFrom(spec, fromFile);
          },
        });
        writeFileSync(outPathByFile.get(f)!, emitted.code, "utf8");
      }

      // Import runtime modules and user test modules once.
      const coreMod = (await import(coreUrl)) as typeof import("@triad/core");
      const coreInternalMod = (await import(coreInternalUrl)) as typeof import("@triad/core/internal");
      coreInternalModRef = coreInternalMod;
      const mutMod = (await import(mutUrl)) as MutControllerMod;
      const nativeMod = nativeUrl ? ((await import(nativeUrl)) as MutNativeBridgeMod) : undefined;
      nativeModRef = nativeMod;

      const importedModByCanon = new Map<string, Record<string, unknown>>();
      coreInternalMod.clearTests();
      try {
        mutMod.arm(0, 0, false, -1);
        nativeMod?.mutArm(0, 0, false, -1);
        try {
          const entryMod = (await import(outUrlByFile.get(absEntry)!)) as Record<string, unknown>;
          importedModByCanon.set(entryReal, entryMod);
          for (const f of graphFiles) {
            const real = safeRealpath(f);
            if (importedModByCanon.has(real)) continue;
            if (all || witnessExportsByFile.has(real)) {
              importedModByCanon.set(real, (await import(outUrlByFile.get(f)!)) as Record<string, unknown>);
            }
          }
        } catch (x) {
          const tr = coreMod.asTrap(x);
          const msg = tr ? tr.message : x instanceof Error ? x.message : String(x);
          return {
            diagnostics,
            baselineFailure: {
              test: "<module>",
              file: entryFile,
              message: msg,
              ...(tr ? { trap: tr.code } : {}),
            },
            mutants: [],
            summary: emptySummary(skipped, []),
            files: graphFiles,
          };
        }

        const registeredTests = coreInternalMod.getRegisteredTests();

        const makeTestAllocHooks = (): TestAllocHooks => {
          const budgetCtrl = nativeMod
            ? createAllocBudgetController(
                () => nativeMod.allocStats(),
                (live, total, forbid) => nativeMod.setAllocBudget(live, total, forbid),
              )
            : undefined;
          return {
            allocStats: nativeMod
              ? () => nativeMod.allocStats()
              : () => ({
                  liveAllocs: 0,
                  liveBytes: 0,
                  peakBytes: 0,
                  totalAllocs: 0,
                  totalAllocBytes: 0,
                  totalReallocs: 0,
                }),
            withAllocBudget: budgetCtrl ? budgetCtrl.withAllocBudget : (_o, fn) => fn(),
            ffi: (): Ffi => {
              throw new MutateSkippedTest("ffi");
            },
            spawn: (): Spawn => {
              throw new MutateSkippedTest("spawn");
            },
            checkTrapBus: () => nativeMod?.checkTrapBus(),
            ...(nativeMod ? { materializeNative: nativeMod.materializeNative } : {}),
            ...(nativeMod ? { disposeIfOwned: nativeMod.disposeIfOwned } : {}),
          };
        };

        // ---- Step 1: Baseline run (m = 0, recording reached fns & mutants, steps S, duration T) ----
        interface BaselineTest {
          readonly index: number;
          readonly entry: RegisteredTest;
          readonly durationMs: number;
          readonly steps: number;
          readonly reachedFns: ReadonlySet<number>;
          readonly reachedMutants: ReadonlySet<number>;
        }
        const baselineTests: BaselineTest[] = [];
        const skippedTests: string[] = [];
        const baselineTimeoutMs = opts?.timeoutMs !== undefined ? Math.max(opts.timeoutMs, 1000) : 10_000;

        for (let ti = 0; ti < registeredTests.length; ti++) {
          const entry = registeredTests[ti]!;
          nativeMod?.resetInstance();
          const runTok = mutMod.arm(0, 0, true, -1);
          nativeMod?.mutArm(0, 0, true, -1);
          const t0 = performance.now();
          let res: Awaited<ReturnType<typeof coreInternalMod.runSingleTest>>;
          try {
            res = await mutMod.runWith(runTok, () =>
              coreInternalMod.runSingleTest(entry, makeTestAllocHooks(), {
                ms: baselineTimeoutMs,
                onTimeout: () => mutMod.abort(runTok),
                createError: () => new mutMod.StepLimitReached("baseline test timed out"),
              }),
            );
          } catch (x) {
            if (x instanceof MutateSkippedTest) {
              skippedTests.push(entry.name);
              continue;
            }
            const tr = coreMod.asTrap(x);
            return {
              diagnostics,
              baselineFailure: {
                test: entry.name,
                ...(entry.file !== undefined ? { file: entry.file } : {}),
                message: tr ? tr.message : x instanceof Error ? x.message : String(x),
                ...(tr ? { trap: tr.code } : {}),
              },
              mutants: [],
              summary: emptySummary(skipped, skippedTests),
              files: graphFiles,
            };
          }
          const durationMs = performance.now() - t0;
          if (!res.ok) {
            return {
              diagnostics,
              baselineFailure: {
                test: entry.name,
                ...(entry.file !== undefined ? { file: entry.file } : {}),
                message: res.failure ?? "test failed",
                ...(res.trap ? { trap: res.trap.code } : {}),
              },
              mutants: [],
              summary: emptySummary(skipped, skippedTests),
              files: graphFiles,
            };
          }
          const strictInternalLive = nativeMod ? nativeMod.liveAllocs() - nativeMod.liveManagedHandles() : 0;
          if (strictInternalLive !== 0) {
            return {
              diagnostics,
              baselineFailure: {
                test: entry.name,
                ...(entry.file !== undefined ? { file: entry.file } : {}),
                message: `native internal allocation leak: strictInternalLive=${strictInternalLive}`,
              },
              mutants: [],
              summary: emptySummary(skipped, skippedTests),
              files: graphFiles,
            };
          }
          const jsR = mutMod.readReached();
          const cR = nativeMod?.mutReadReached();
          const reachedFns = new Set<number>(jsR.fns);
          const reachedMutants = new Set<number>(jsR.mutants);
          if (cR) {
            for (const f of cR.fns) reachedFns.add(f);
            for (const m of cR.mutants) reachedMutants.add(m);
          }
          baselineTests.push({
            index: ti,
            entry,
            durationMs,
            steps: jsR.steps + (cR?.steps ?? 0),
            reachedFns,
            reachedMutants,
          });
        }

        // ---- Step 2: Prepare cache hashing metadata ----
        const useCache = opts?.cache !== false;
        const cacheFile = opts?.cacheFile ?? resolve(DEFAULT_CACHE_DIR, "mutate.json");
        const cacheStore: MutateCacheStore = useCache ? readMutateCache(cacheFile) : {};
        let cacheDirty = false;

        // Precompute non-function/non-test top-level context + named declarations per file for accurate diff cache keys.
        const irFnByName = new Map<string, IrFn>(ir.fns.map((f) => [f.name, f]));
        const irCallsByName = new Map<string, Set<string>>();
        for (const f of ir.fns) irCallsByName.set(f.name, collectIrFnCalls(f));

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
              h.update("\0IR\0").update(nm);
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
            h.update("\0T\0").update(bt.entry.name).update("\0").update(bt.entry.file ?? "");
            const tInfo =
              testAstByKey.get(`${bt.entry.file ?? ""}::${bt.entry.name}`) ??
              testAstByKey.get(`::${bt.entry.name}`);
            if (tInfo) {
              h.update("\0").update(tInfo.text);
              hashTransitiveNames(tInfo.refs, h);
            } else {
              h.update("\0").update(String(bt.entry.fn));
            }
          }
          return h.digest("hex").slice(0, 32);
        };

        // ---- Step 3: Both-layer Witness Search (D6) ----
        const findWitness = (target: TargetInfo, mutId: number): MutateWitness | undefined => {
          const plan = target.witness;
          if (!plan) return undefined;

          const callTarget = (args: unknown[]): unknown => {
            if (plan.isManaged) {
              const mod = importedModByCanon.get(plan.exportFile!);
              const fn = mod?.[plan.exportAlias!] as ((...a: unknown[]) => unknown) | undefined;
              if (typeof fn !== "function") {
                throw new Error(`missing managed witness alias '${plan.exportAlias}'`);
              }
              return fn(...args);
            }
            const fn = nativeMod?.inst[target.name];
            if (typeof fn !== "function") {
              throw new Error(`missing native witness fn '${target.name}'`);
            }
            return fn(...args);
          };

          const evalOnce = (mId: number, raw: readonly unknown[]): WitnessOutcome => {
            nativeMod?.resetInstance();
            mutMod.arm(mId, WITNESS_STEP_LIMIT, false, plan.isManaged ? target.id : -1);
            nativeMod?.mutArm(mId, WITNESS_STEP_LIMIT, false, plan.isManaged ? -1 : target.id);
            const hooks: NativeMaterializeHooks | undefined = nativeMod
              ? {
                  materializeNative: nativeMod.materializeNative,
                  disposeIfOwned: nativeMod.disposeIfOwned,
                }
              : undefined;
            const ownedHandles: unknown[] = [];
            let retVal: unknown;
            let hasRet = false;
            try {
              const args = materializeArgs(plan.descs, raw, hooks, ownedHandles);
              try {
                retVal = callTarget(args);
                hasRet = true;
                nativeMod?.checkTrapBus();
                const retSnap = plan.retStrictTy
                  ? plan.retStrictTy.k === "void" || plan.retStrictTy.k === "never"
                    ? undefined
                    : snapshotByStrictType(retVal, plan.retStrictTy)
                  : snapshotDynamic(retVal);
                const writebacks: [number, unknown][] = [];
                for (let i = 0; i < args.length; i++) {
                  if (plan.isMovedByValue[i] || !plan.isMutWriteback[i]) continue;
                  writebacks.push([i, snapshotByGenDesc(args[i], plan.descs[i]!)]);
                }
                return { kind: "ok", ret: retSnap, writebacks };
              } catch (x) {
                if (x instanceof mutMod.OwnRequiresError) return { kind: "own-req" };
                if (x instanceof mutMod.StepLimitReached) return { kind: "timeout" };
                const tr = coreMod.asTrap(x);
                if (tr) return { kind: "trap", code: tr.code };
                return { kind: "throw", message: x instanceof Error ? `${x.name}: ${x.message}` : String(x) };
              }
            } finally {
              if (hooks) {
                if (hasRet) disposeHandlesInValue(retVal, hooks.disposeIfOwned);
                for (let i = ownedHandles.length - 1; i >= 0; i--) {
                  hooks.disposeIfOwned(ownedHandles[i]);
                }
              }
            }
          };

          let nonDeterministicDetected = false;
          const testCandidate = (
            raw: readonly unknown[],
          ): { readonly diff: true; readonly base: WitnessOutcome; readonly mut: WitnessOutcome } | { readonly diff: false; readonly rejected: boolean } => {
            const base1 = evalOnce(0, raw);
            if (base1.kind === "own-req") return { diff: false, rejected: true };
            if (plan.isManaged) {
              // Double-run determinism guard (D6) prevents false witnesses from mutable top-level `const` containers.
              const base2 = evalOnce(0, raw);
              if (base2.kind === "own-req") return { diff: false, rejected: true };
              if (!outcomesEqual(base1, base2)) {
                nonDeterministicDetected = true;
                return { diff: false, rejected: false };
              }
            }
            const rawMut = evalOnce(mutId, raw);
            const mut: WitnessOutcome = rawMut.kind === "own-req" ? { kind: "trap", code: "T004" } : rawMut;
            if (!outcomesEqual(base1, mut)) {
              return { diff: true, base: base1, mut };
            }
            return { diff: false, rejected: false };
          };

          if (plan.descs.length === 0) {
            const hit = testCandidate([]);
            if (!hit.diff) return undefined;
            return {
              args: [],
              base: formatWitnessOutcome(hit.base, hit.mut),
              mutant: formatWitnessOutcome(hit.mut, hit.base),
            };
          }

          const rng = createRng((DEFAULT_FORALL_SEED ^ Math.imul(mutId, 0x9e3779b1)) >>> 0);
          let trials = 0;
          let rejects = 0;
          while (trials < WITNESS_TRIALS && rejects < WITNESS_MAX_REJECTS) {
            const raw = generateRaw(plan.descs, rng, Math.min(20, 1 + Math.floor((trials + rejects) / 4)));
            const hit = testCandidate(raw);
            if (nonDeterministicDetected) return undefined;
            if (hit.diff) {
              let bestBase = hit.base;
              let bestMut = hit.mut;
              const shrunk = shrinkRaw(plan.descs, raw, (cand) => {
                const r = testCandidate(cand);
                if (nonDeterministicDetected || !r.diff) return false;
                bestBase = r.base;
                bestMut = r.mut;
                return true;
              });
              if (nonDeterministicDetected) return undefined;
              return {
                args: formatArgs(plan.descs, shrunk),
                base: formatWitnessOutcome(bestBase, bestMut),
                mutant: formatWitnessOutcome(bestMut, bestBase),
              };
            }
            if (hit.rejected) rejects++;
            else trials++;
          }
          return undefined;
        };

        // ---- Step 4: Execute uncached mutants fastest-first per target ----
        const mutantsByFnId = new Map<number, IrMutantSpec[]>();
        for (const m of allMutants) {
          let list = mutantsByFnId.get(m.fnId);
          if (!list) {
            list = [];
            mutantsByFnId.set(m.fnId, list);
          }
          list.push(m);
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
          const reachingFnTests = baselineTests.filter(
            (bt) => bt.reachedFns.has(fnId) || fnMutants.some((m) => bt.reachedMutants.has(m.id)),
          );
          const cacheId = `${target.file}::${target.name}`;
          const cacheKey = useCache ? computeTargetCacheKey(target, fnMutants, reachingFnTests) : "";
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
            for (let i = 0; i < fnMutants.length; i++) {
              const m = fnMutants[i]!;
              const c = cachedEntry.mutants[i]!;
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

          const newCachedMutants: CachedMutantEntry[] = [];
          for (const m of fnMutants) {
            const reaching = baselineTests
              .filter((bt) => bt.reachedMutants.has(m.id))
              .sort((a, b) => a.durationMs - b.durationMs);

            let status: MutantStatus = "survived";
            let killedBy: string | undefined;

            if (reaching.length === 0) {
              unreached++;
            } else {
              for (const bt of reaching) {
                const stepLimit = Math.max(bt.steps * 8 + 1000, 2000);
                const wallTimeoutMs =
                  opts?.timeoutMs !== undefined
                    ? opts.timeoutMs
                    : Math.max(2000, Math.ceil(bt.durationMs * 10 + 500));
                nativeMod?.resetInstance();
                const runTok = mutMod.arm(m.id, stepLimit, false, -1);
                nativeMod?.mutArm(m.id, stepLimit, false, -1);
                try {
                  const res = await mutMod.runWith(runTok, () =>
                    coreInternalMod.runSingleTest(bt.entry, makeTestAllocHooks(), {
                      ms: wallTimeoutMs,
                      onTimeout: () => mutMod.abort(runTok),
                      createError: () => new mutMod.StepLimitReached("mutation wall-clock timeout"),
                    }),
                  );
                  if (!res.ok) {
                    status = "killed";
                    killedBy = bt.entry.name;
                    break;
                  }
                  const strictInternalLive = nativeMod
                    ? nativeMod.liveAllocs() - nativeMod.liveManagedHandles()
                    : 0;
                  if (strictInternalLive !== 0) {
                    status = "killed";
                    killedBy = bt.entry.name;
                    break;
                  }
                } catch (x) {
                  if (x instanceof MutateSkippedTest) {
                    continue;
                  }
                  if (x instanceof mutMod.StepLimitReached) {
                    status = "timeout";
                    killedBy = undefined;
                    break;
                  }
                  // Unexpected runtime error (e.g. TypeError/RangeError from mutated JS) kills the mutant.
                  status = "killed";
                  killedBy = bt.entry.name;
                  break;
                }
              }
            }

            let witness: MutateWitness | undefined;
            const deadCode = status === "survived" && m.isDeleteStmt ? (true as const) : undefined;
            if (status === "survived") {
              survived++;
              witness = findWitness(target, m.id);
            } else if (status === "killed") {
              killed++;
            } else {
              timeout++;
            }

            newCachedMutants.push({
              status,
              ...(killedBy !== undefined ? { killedBy } : {}),
              ...(deadCode ? { deadCode: true } : {}),
              ...(witness ? { witness } : {}),
            });
            reports.push({
              id: m.id,
              file: target.displayFile,
              fn: target.sourceName,
              layer: target.layer,
              op: m.op,
              range: irRangeToRange(m.range),
              status,
              ...(killedBy !== undefined ? { killedBy } : {}),
              ...(deadCode ? { deadCode: true } : {}),
              ...(witness ? { witness } : {}),
            });
          }

          if (useCache) {
            cacheStore[cacheId] = { key: cacheKey, mutants: newCachedMutants };
            cacheDirty = true;
          }
        }

        if (useCache && cacheDirty) {
          writeMutateCache(cacheFile, cacheStore);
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
        mutMod.abort();
        coreInternalMod.clearTests();
      }
    } finally {
      nativeModRef?.disposeInstance();
      coreInternalModRef?.clearTests();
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
