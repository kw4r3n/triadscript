// Stage 4 Slice 4C: Single-build C (`strict`/`rt`, -DTRIAD_MUTATE=1 -O1) + thin JS 1-build switch (`managed`)
// mutation testing orchestrator with reached filtering, `.triad-cache/mutate.json` diff caching,
// `// triad-equivalent[op,...]: reason` suppression, and both-layer witness search (D5-D7).
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { GenDesc } from "@kw4r3n/triad-core/internal";
import { unwrapParens, isAsyncFn } from "./ast-utils.ts";
import {
  fingerprintCIncludes,
  fingerprintCLibs,
  fingerprintCSources,
  mergeWriteJsonCacheAtomic,
  readCompilerVersion,
  readJsonCache,
} from "./build-cache.ts";
import { sanitizeCflags } from "./cdecl.ts";
import { dedupeDiagnostics, type Diagnostic, type Range } from "./diagnostics.ts";
import type { IrMutantSpec } from "./emit-c-core.ts";
import { isManagedCallableFn } from "./emit-c-handles.ts";
import { emitNodeAddonC } from "./emit-c-napi.ts";
import { collectModuleSpecifiers, type EmitManagedMutateTarget } from "./emit-managed.ts";
import {
  openWorkerChannel,
  prepareTempCoreModules,
  renderMutControllerModule,
  renderTempNativeBridgeModule,
  resolveCompilerSiblingEntry,
  transpileIfNodeModulesTs,
} from "./exec-bridge.ts";
import { resolveGenDescFromTypeNode, strictTypeToGenDesc } from "./gendesc.ts";
import { pkgConfigCflags } from "./headercheck.ts";
import type { IrFn, IrRange } from "./ir.ts";
import { collectDirectCalledFnNames } from "./ir-walk.ts";
import { lowerCheckedProgramToIr } from "./ir-lower.ts";
import { buildNativeAddon, collectIrNativeBuildOptions, pkgConfigLibs, sanitizeLdflags, type BuildNativeOptions } from "./native.ts";
import type {
  MutateWorkerCommand,
  MutateWorkerInit,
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
  isOwnedStrictType,
  type StrictType,
} from "./strict-types.ts";
import {
  collectLocalTsGraphs,
  computeAllowedTestFiles,
  partitionDiagnosticsByEntry,
  resolveLocalSpecifier,
} from "./project-graph.ts";
import {
  collectForAllNativeTypes,
  emitTempManagedGraph,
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

interface StrictDeclEntry {
  readonly decl: ts.FunctionDeclaration;
  readonly host: TsProjectHost;
  readonly deterministic: boolean;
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

function throwWorkerReplyErr(r: Extract<MutateWorkerReply, { readonly kind: "error" }>): never {
  const e = new Error(r.message);
  e.name = r.name;
  if (r.stack !== undefined) e.stack = r.stack;
  throw e;
}

function discoverMutateTargets(params: {
  readonly graphFiles: readonly string[];
  readonly checked: ReturnType<typeof checkFilesWithStrict>;
  readonly ir: ReturnType<typeof lowerCheckedProgramToIr>;
  readonly targetFiles: ReadonlySet<string>;
  readonly canonicalSkip: ReadonlySet<string>;
  readonly all: boolean;
  readonly absEntry: string | ReadonlySet<string>;
  readonly dispFile: (canonPath: string) => string;
}) {
  const { graphFiles, checked, ir, targetFiles, canonicalSkip, all, absEntry, dispFile } = params;
  const skippedEntries: { readonly canon: string; readonly item: MutateSkippedTarget }[] = [];
  const seenSkipped = new Set<string>();
  const addSkipped = (
    canon: string,
    file: string,
    fn: string,
    reason: MutateSkippedTarget["reason"],
  ): void => {
    const k = `${file}::${fn}::${reason}`;
    if (seenSkipped.has(k)) return;
    seenSkipped.add(k);
    skippedEntries.push({ canon, item: { file, fn, reason } });
  };

  let nextFnId = 0;
  const targetsById = new Map<number, TargetInfo>();
  const targetIrFnIds = new Map<string, number>();
  const managedTargetsByFile = new Map<string, Map<Node, EmitManagedMutateTarget>>();
  const witnessExportsByFile = new Map<string, Map<string, string>>();
  const extraNativeByKey = collectForAllNativeTypes(
    graphFiles,
    checked.forAllCallsByFile,
    all,
    absEntry,
    canonicalSkip,
  );

  const strictDeclByKey = new Map<string, StrictDeclEntry>();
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
              addSkipped(canon, dispFile(canon), strictName, "uninstantiated-generic");
            }
          }
        } else if (isTargetFile && !fn.asteriskToken) {
          const label = fnName ?? "default";
          const isTestHelper = fn.parameters.some((p) => {
            const pt = host.getTypeAtLocation(p);
            return pt !== undefined && ta.isTriadTestType(pt);
          });
          if (isTestHelper) {
            addSkipped(canon, dispFile(canon), label, "test-helper");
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
              const hasNative = descContainsNativeHandle(res.desc);
              isMutWb.push(
                res.borrowMode === "mut"
                  ? true
                  : res.borrowMode === "ref" || res.topReadonly || hasNative
                    ? false
                    : descHasMutableContainer(res.desc),
              );
              isMoved.push(res.borrowMode === undefined && hasNative);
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
          const isStatic = !!md.modifiers?.some((m) => m.kind === SyntaxKind.StaticKeyword);
          const label = isStatic ? `${clsName}.static.${mName}` : `${clsName}.${mName}`;
          const isTestHelper = md.parameters.some((p) => {
            const pt = host.getTypeAtLocation(p);
            return pt !== undefined && ta.isTriadTestType(pt);
          });
          if (isTestHelper) {
            addSkipped(canon, dispFile(canon), label, "test-helper");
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

  for (const irFn of ir.fns) {
    if (!targetFiles.has(irFn.file)) continue;
    if (irFn.unsafe) {
      addSkipped(irFn.file, dispFile(irFn.file), irFn.sourceName, "unsafe");
      continue;
    }
    const id = nextFnId++;
    targetIrFnIds.set(irFn.name, id);
    const declEntry = strictDeclByKey.get(`${irFn.file}::${irFn.sourceName}`);
    let witness: WitnessPlan | undefined;
    if (declEntry?.deterministic && isManagedCallableFn(irFn)) {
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

  return {
    skippedEntries,
    targetsById,
    targetIrFnIds,
    managedTargetsByFile,
    witnessExportsByFile,
    extraNativeByKey,
    strictDeclByKey,
  };
}

function stageMutateBuild(params: {
  readonly tmpDir: string;
  readonly baseDir: string;
  readonly all: boolean;
  readonly graphFiles: readonly string[];
  readonly activeEntryReals: ReadonlySet<string>;
  readonly session: TsHostSession;
  readonly checked: ReturnType<typeof checkFilesWithStrict>;
  readonly ir: ReturnType<typeof lowerCheckedProgramToIr>;
  readonly canonicalSkip: ReadonlySet<string>;
  readonly targetIrFnIds: ReadonlyMap<string, number>;
  readonly isSuppressed: (canonFile: string, line: number, op: string) => boolean;
  readonly extraNativeByKey: ReadonlyMap<string, StrictType>;
  readonly managedTargetsByFile: ReadonlyMap<string, Map<Node, EmitManagedMutateTarget>>;
  readonly witnessExportsByFile: ReadonlyMap<string, Map<string, string>>;
  readonly opts?: MutateOptions;
  readonly dispFile: (canonPath: string) => string;
}) {
  const {
    tmpDir,
    baseDir,
    all,
    graphFiles,
    activeEntryReals,
    session,
    checked,
    ir,
    canonicalSkip,
    targetIrFnIds,
    isSuppressed,
    extraNativeByKey,
    managedTargetsByFile,
    witnessExportsByFile,
    opts,
    dispFile,
  } = params;
  const coreMods = prepareTempCoreModules(baseDir, tmpDir);
  const { coreUrl, coreInternalUrl } = coreMods;
  const mutPath = join(tmpDir, "__triad_mut.mjs");
  writeFileSync(mutPath, renderMutControllerModule(coreUrl), "utf8");
  const mutUrl = pathToFileURL(mutPath).href;

  const allMutants: IrMutantSpec[] = [];
  const extraNativeTypes = [...extraNativeByKey.values()];
  const needsNative = ir.fns.length > 0 || extraNativeTypes.length > 0;
  let nativeUrl: string | undefined;
  let cHeaderFingerprint = "";
  let mergedPkgs: string[] = [];
  let mergedIncDirs: string[] = [];
  let mergedCSources: string[] = [];

  if (needsNative) {
    const cSource = emitNodeAddonC(ir, {
      ...(extraNativeTypes.length > 0 ? { extraNativeTypes } : {}),
      mutate: { targetFnIds: targetIrFnIds, isSuppressed, mutants: allMutants },
    });
    const nativeOpts = collectIrNativeBuildOptions(ir, opts?.nativeOptions);
    mergedPkgs = [...(nativeOpts.cPackages ?? [])];
    mergedIncDirs = [...(nativeOpts.cIncludeDirs ?? [])];
    mergedCSources = [...(nativeOpts.cSources ?? [])];
    const cflags: string[] = [];
    for (const dir of mergedIncDirs) {
      if (dir.length > 0 && !dir.startsWith("@")) cflags.push("-I", dir);
    }
    for (const pkg of mergedPkgs) cflags.push(...pkgConfigCflags(pkg));
    if (opts?.nativeOptions?.extraCflags) cflags.push(...sanitizeCflags(opts.nativeOptions.extraCflags));
    const ldflags: string[] = [];
    for (const pkg of mergedPkgs) ldflags.push(...pkgConfigLibs(pkg));
    if (opts?.nativeOptions?.extraLdflags) ldflags.push(...sanitizeLdflags(opts.nativeOptions.extraLdflags));
    const pkgEnv = ["PKG_CONFIG_PATH", "PKG_CONFIG_LIBDIR", "PKG_CONFIG_SYSROOT_DIR"]
      .map((k) => `${k}=${process.env[k] ?? ""}`)
      .join("\0");
    cHeaderFingerprint = `${pkgEnv}\0${fingerprintCIncludes(cSource, cflags)}\0${fingerprintCLibs(ldflags)}\0${fingerprintCSources(mergedCSources, cflags)}`;
    const built = buildNativeAddon(cSource, {
      ...nativeOpts,
      optimize: "O1",
      extraCflags: [...(nativeOpts.extraCflags ?? []), "-DTRIAD_MUTATE=1"],
    });
    const nativePath = join(tmpDir, "__triad_native.mjs");
    writeFileSync(
      nativePath,
      renderTempNativeBridgeModule({ kind: "mutate-c", coreUrl, coreInternalUrl, mutUrl, addonPath: built.path }),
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
    stdUrl: () => coreMods.stdUrl,
    stdNodeUrl: () => coreMods.stdNodeUrl,
    nativeUrl: nativeUrl !== undefined ? "./__triad_native.mjs" : undefined,
    sourcemap: false,
    shouldIncludeTests: (_f, realF) =>
      all ? !canonicalSkip.has(realF) : activeEntryReals.has(realF),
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

  return {
    coreUrl,
    coreInternalUrl,
    mutUrl,
    nativeUrl,
    outUrlByFile,
    execWorkerUrl,
    baselineTimeoutMs,
    allMutants,
    cHeaderFingerprint,
    mergedPkgs,
    mergedIncDirs,
    mergedCSources,
  };
}

function createTargetCacheHasher(params: {
  readonly opts?: MutateOptions;
  readonly graphFiles: readonly string[];
  readonly checked: ReturnType<typeof checkFilesWithStrict>;
  readonly ir: ReturnType<typeof lowerCheckedProgramToIr>;
  readonly sfByCanon: ReadonlyMap<string, { readonly host: TsProjectHost; readonly sf: SourceFile }>;
  readonly cHeaderFingerprint: string;
  readonly mergedPkgs: readonly string[];
  readonly mergedIncDirs: readonly string[];
  readonly mergedCSources: readonly string[];
  readonly session: TsHostSession;
  readonly dispFile: (canonPath: string) => string;
  readonly strictDeclByKey: ReadonlyMap<string, StrictDeclEntry>;
}) {
  const {
    opts,
    graphFiles,
    checked,
    ir,
    sfByCanon,
    cHeaderFingerprint,
    mergedPkgs,
    mergedIncDirs,
    mergedCSources,
    session,
    dispFile,
    strictDeclByKey,
  } = params;
  const irFnByName = new Map<string, IrFn>(ir.fns.map((f) => [f.name, f]));
  const irCallsByName = new Map<string, Set<string>>();
  for (const f of ir.fns) irCallsByName.set(f.name, collectDirectCalledFnNames(f));

  const nonFnContextHash = (() => {
    const h = createHash("sha256")
      .update(MUTATE_CACHE_VERSION)
      .update("\0")
      .update(readCompilerVersion())
      .update("\0TIMEOUT\0")
      .update(String(opts?.timeoutMs ?? ""));
    const localOtherPaths = new Set<string>();
    const scanDynamicLocalOther = (n: Node, fromFile: string): void => {
      if (
        n.kind === SyntaxKind.CallExpression &&
        (n as ts.CallExpression).expression.kind === SyntaxKind.ImportKeyword &&
        (n as ts.CallExpression).arguments[0]?.kind === SyntaxKind.StringLiteral
      ) {
        const spec = ((n as ts.CallExpression).arguments[0] as ts.StringLiteral).text;
        const local = resolveLocalSpecifier(spec, resolve(fromFile), session);
        if (local?.kind === "local-other") localOtherPaths.add(safeRealpath(local.path));
      }
      n.forEachChild((c) => scanDynamicLocalOther(c, fromFile));
    };
    for (const f of [...graphFiles].sort()) {
      const canon = safeRealpath(f);
      const pair = sfByCanon.get(canon);
      if (!pair) continue;
      const { sf } = pair;
      for (const lit of collectModuleSpecifiers(sf)) {
        const local = resolveLocalSpecifier(lit.text, resolve(f), session);
        if (local?.kind === "local-other") localOtherPaths.add(safeRealpath(local.path));
      }
      scanDynamicLocalOther(sf, f);
      h.update("\0FILE\0").update(canon);
      for (const st of sf.statements) {
        if (st.kind === SyntaxKind.FunctionDeclaration || st.kind === SyntaxKind.ClassDeclaration) continue;
        if (
          st.kind === SyntaxKind.ExpressionStatement &&
          (st as ts.ExpressionStatement).expression.kind === SyntaxKind.CallExpression
        ) {
          const ce = unwrapParens(((st as ts.ExpressionStatement).expression as ts.CallExpression).expression);
          if (ce.kind === SyntaxKind.Identifier && (ce as ts.Identifier).text === "test") continue;
        }
        h.update("\0").update(sf.text.slice(st.getStart(sf), st.getEnd()));
      }
    }
    for (const p of [...localOtherPaths].sort()) {
      h.update("\0LOCALOTHER\0").update(p).update("\0");
      try {
        const bytes = readFileSync(p);
        h.update(String(bytes.byteLength)).update("\0").update(bytes);
      } catch {
        h.update("MISSING");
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
    if (
      (ir.cSpecs?.length ?? 0) > 0 ||
      cHeaderFingerprint.length > 0 ||
      mergedPkgs.length > 0 ||
      mergedIncDirs.length > 0 ||
      mergedCSources.length > 0 ||
      (opts?.nativeOptions?.extraCflags?.length ?? 0) > 0 ||
      (opts?.nativeOptions?.extraLdflags?.length ?? 0) > 0
    ) {
      h.update("\0CSPECS\0")
        .update(JSON.stringify(ir.cSpecs ?? []))
        .update("\0CPKGS\0")
        .update(mergedPkgs.join("\0"))
        .update("\0CHDR\0")
        .update(cHeaderFingerprint)
        .update("\0CINCDIRS\0")
        .update(mergedIncDirs.join("\0"))
        .update("\0CSRCPATHS\0")
        .update(mergedCSources.join("\0"))
        .update("\0CFLAGS\0")
        .update((opts?.nativeOptions?.extraCflags ?? []).join("\0"))
        .update("\0LDFLAGS\0")
        .update((opts?.nativeOptions?.extraLdflags ?? []).join("\0"));
    }
    return h.digest("hex");
  })();

  const defaultKey = (canon: string): string => `\0default@${canon}`;
  const declKey = (canon: string, name: string): string => `${canon}\0${name}`;
  const scopeRefs = (canon: string, refs: Iterable<string>): Set<string> => {
    const out = new Set<string>();
    for (const r of refs) out.add(declKey(canon, r));
    return out;
  };
  const topDeclByKey = new Map<string, { readonly text: string; readonly refs: Set<string> }[]>();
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
  const addTopDecl = (
    key: string,
    text: string,
    refs: Set<string>,
    canonFile?: string,
    declName?: string,
  ): void => {
    const list = topDeclByKey.get(key) ?? [];
    list.push({ text, refs });
    topDeclByKey.set(key, list);
    if (canonFile && declName) addFileDeclName(canonFile, declName);
  };
  const pendingNsImports: {
    readonly local: string;
    readonly targetCanon: string;
    readonly text: string;
    readonly canonFile: string;
    readonly reexport: boolean;
  }[] = [];
  const starReexports: { readonly fromCanon: string; readonly targetCanon: string; readonly text: string }[] = [];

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
        const refs = scopeRefs(canon, collectReferencedIdents(st));
        const name = decl.name?.text;
        if (name) addTopDecl(declKey(canon, name), text, refs, canon, name);
        if (decl.modifiers?.some((m) => m.kind === SyntaxKind.DefaultKeyword)) {
          addTopDecl(defaultKey(canon), text, refs);
        }
      } else if (st.kind === SyntaxKind.ExportAssignment) {
        addTopDecl(
          defaultKey(canon),
          sf.text.slice(st.getStart(sf), st.getEnd()),
          scopeRefs(canon, collectReferencedIdents(st)),
        );
      } else if (st.kind === SyntaxKind.VariableStatement) {
        const vs = st as ts.VariableStatement;
        const text = sf.text.slice(st.getStart(sf), st.getEnd());
        const refs = scopeRefs(canon, collectReferencedIdents(st));
        for (const vd of vs.declarationList.declarations) {
          if (vd.name.kind === SyntaxKind.Identifier) {
            const name = (vd.name as ts.Identifier).text;
            addTopDecl(declKey(canon, name), text, refs, canon, name);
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
            addTopDecl(
              declKey(canon, clause.name.text),
              text,
              new Set(targetCanon ? [defaultKey(targetCanon)] : []),
            );
          }
          const nb = clause.namedBindings;
          if (nb?.kind === SyntaxKind.NamedImports) {
            for (const el of (nb as ts.NamedImports).elements) {
              const importedName = (el.propertyName ?? el.name).text;
              const refKey =
                targetCanon === undefined
                  ? undefined
                  : importedName === "default"
                    ? defaultKey(targetCanon)
                    : declKey(targetCanon, importedName);
              addTopDecl(declKey(canon, el.name.text), text, new Set(refKey ? [refKey] : []));
            }
          } else if (nb?.kind === SyntaxKind.NamespaceImport && targetCanon) {
            pendingNsImports.push({
              local: (nb as ts.NamespaceImport).name.text,
              targetCanon,
              text,
              canonFile: canon,
              reexport: false,
            });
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
            const refKey =
              orig === "default" && targetCanon
                ? defaultKey(targetCanon)
                : targetCanon
                  ? declKey(targetCanon, orig)
                  : declKey(canon, orig);
            if (exported === "default") {
              addTopDecl(defaultKey(canon), text, new Set([refKey]));
            } else if (targetCanon || el.propertyName) {
              addTopDecl(declKey(canon, exported), text, new Set([refKey]), canon, exported);
            } else {
              addFileDeclName(canon, exported);
            }
          }
        } else if (ed.exportClause?.kind === SyntaxKind.NamespaceExport && targetCanon) {
          const nsName = (ed.exportClause as ts.NamespaceExport).name.text;
          addFileDeclName(canon, nsName);
          pendingNsImports.push({
            local: nsName,
            targetCanon,
            text,
            canonFile: canon,
            reexport: true,
          });
        } else if (!ed.exportClause && targetCanon) {
          starReexports.push({ fromCanon: canon, targetCanon, text });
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
            refs: scopeRefs(canon, collectReferencedIdents(st)),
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
          const fKey = declKey(edge.fromCanon, n);
          if (!topDeclByKey.has(fKey)) {
            addTopDecl(fKey, edge.text, new Set([declKey(edge.targetCanon, n)]));
          }
          reexportChanged = true;
        }
      }
    }
  }
  for (const ns of pendingNsImports) {
    const names = declNamesByFile.get(ns.targetCanon);
    const refs = new Set<string>();
    if (names) {
      for (const n of names) refs.add(declKey(ns.targetCanon, n));
    }
    const defKey = defaultKey(ns.targetCanon);
    if (topDeclByKey.has(defKey)) refs.add(defKey);
    if (refs.size > 0) {
      addTopDecl(
        declKey(ns.canonFile, ns.local),
        ns.text,
        refs,
        ns.reexport ? ns.canonFile : undefined,
        ns.local,
      );
    }
  }

  const hashTransitiveNames = (roots: Iterable<string>, hash: ReturnType<typeof createHash>): void => {
    const visited = new Set<string>();
    const queue = [...roots];
    while (queue.length > 0) {
      const key = queue.shift()!;
      if (visited.has(key)) continue;
      visited.add(key);
      const decls = topDeclByKey.get(key);
      if (!decls) continue;
      for (const d of decls) {
        hash.update("\0DECL\0").update(key).update("\0").update(d.text);
        for (const r of d.refs) {
          if (!visited.has(r) && topDeclByKey.has(r)) queue.push(r);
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
  const irFnJsonCache = new Map<string, string>();
  const serializeIrFn = (nm: string, f: IrFn): string => {
    let cached = irFnJsonCache.get(nm);
    if (cached === undefined) {
      cached = JSON.stringify(
        { params: f.params, ret: f.ret, ensures: f.ensures, body: f.body },
        irJsonReplacer,
      );
      irFnJsonCache.set(nm, cached);
    }
    return cached;
  };

  return (
    target: TargetInfo,
    fnMutants: readonly IrMutantSpec[],
    reachingTestsForFn: readonly BaselineTest[],
    testsByMutantId: ReadonlyMap<number, readonly BaselineTest[]>,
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
      hashTransitiveNames(scopeRefs(target.file, collectReferencedIdents(target.astNode)), h);
    }
    if (target.classNode && pair) {
      h.update("\0CLS\0").update(pair.sf.text.slice(target.classNode.getStart(pair.sf), target.classNode.getEnd()));
      hashTransitiveNames(scopeRefs(target.file, collectReferencedIdents(target.classNode)), h);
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
          .update(serializeIrFn(nm, f));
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
    for (const m of fnMutants) {
      const reachedCount = testsByMutantId.get(m.id)?.length ?? 0;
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
}

function collectMutateReports(params: {
  readonly diagnostics: readonly Diagnostic[];
  readonly graphFiles: readonly string[];
  readonly skipped: readonly MutateSkippedTarget[];
  readonly skippedTests: readonly string[];
  readonly mutantsByFnId: ReadonlyMap<number, IrMutantSpec[]>;
  readonly targetsById: ReadonlyMap<number, TargetInfo>;
  readonly testsByMutantId: ReadonlyMap<number, readonly BaselineTest[]>;
  readonly cachedByFnId: ReadonlyMap<number, readonly CachedMutantEntry[]>;
  readonly cacheKeyByFnId: ReadonlyMap<number, string>;
  readonly resultsByFnId: ReadonlyMap<number, MutateWorkerTargetResult>;
  readonly useCache: boolean;
  readonly cacheFile: string;
  readonly cacheStore: MutateCacheStore;
}): MutateResult {
  const {
    diagnostics,
    graphFiles,
    skipped,
    skippedTests,
    mutantsByFnId,
    targetsById,
    testsByMutantId,
    cachedByFnId,
    cacheKeyByFnId,
    resultsByFnId,
    useCache,
    cacheFile,
    cacheStore,
  } = params;
  const dirtyCacheEntries = new Map<string, MutateCacheEntry>();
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
        const isUnreached = (testsByMutantId.get(m.id)?.length ?? 0) === 0;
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
    mergeWriteJsonCacheAtomic(cacheFile, dirtyCacheEntries, 2000);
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
}

function isTestFilePath(filePath: string): boolean {
  const base = basename(filePath).toLowerCase();
  return base.endsWith(".test.ts") || base.endsWith(".spec.ts");
}

/**
 * Runs single-build C (`strict`/`rt`) + JS (`managed`) mutation testing with witness search
 * across one or more TriadScript `.ts` entry files, sharing the union local TS graph,
 * `checkFilesWithStrict`, IR lowering, and staged native/JS artifacts.
 */
export async function mutateFiles(
  entryFiles: readonly string[],
  opts?: MutateOptions,
): Promise<MutateResult[]> {
  if (entryFiles.length === 0) return [];
  const absEntries = entryFiles.map((f) => resolve(f));
  const realEntries = absEntries.map((f) => safeRealpath(f));
  const ownSession = opts?.session === undefined;
  const session = opts?.session ?? createTsSession();
  const all = opts?.all ?? false;

  let tmpDir: string | undefined;

  try {
    // Keep all synchronous `session` access before the first `await`.
    const { unionFiles, entryGraphs, externalFiles } = collectLocalTsGraphs(
      entryFiles,
      session,
      opts?.tsconfigPath,
    );
    const checked = checkFilesWithStrict(unionFiles, {
      session,
      ...(opts?.tsconfigPath ? { tsconfigPath: opts.tsconfigPath } : {}),
    });
    const allDiagnostics = dedupeDiagnostics(checked.diagnostics);
    const entryDiags = partitionDiagnosticsByEntry(allDiagnostics, unionFiles, entryGraphs);

    const resultsByIndex: (MutateResult | undefined)[] = entryFiles.map((_, idx) => {
      const diags = entryDiags[idx]!;
      if (diags.some((d) => d.severity === "error")) {
        return { diagnostics: diags, mutants: [], summary: emptySummary(), files: entryGraphs[idx]! };
      }
      return undefined;
    });

    const canonicalSkip = new Set<string>();
    for (const s of opts?.skipFiles ?? []) canonicalSkip.add(safeRealpath(s));
    const seenReal = new Set<string>(canonicalSkip);
    const realEntrySet = new Set<string>(realEntries);

    const entryTargetFiles = new Map<number, Set<string>>();
    const activeIndices: number[] = [];

    for (let idx = 0; idx < entryFiles.length; idx++) {
      if (resultsByIndex[idx] !== undefined) continue;
      const eGraph = entryGraphs[idx]!;
      const tFiles = new Set<string>();
      if (all) {
        const candidates: string[] = [];
        for (const f of eGraph) {
          const real = safeRealpath(f);
          if (externalFiles.has(real) && !realEntrySet.has(real)) continue;
          candidates.push(real);
        }
        const hasNonTestLocal = candidates.some((r) => !isTestFilePath(r));
        for (const real of candidates) {
          if (hasNonTestLocal && isTestFilePath(real)) continue;
          if (!seenReal.has(real)) {
            tFiles.add(real);
            seenReal.add(real);
          }
        }
      } else if (!canonicalSkip.has(realEntries[idx]!)) {
        tFiles.add(realEntries[idx]!);
      }
      if (tFiles.size === 0) {
        resultsByIndex[idx] = {
          diagnostics: entryDiags[idx]!,
          mutants: [],
          summary: emptySummary(),
          files: eGraph,
        };
        continue;
      }
      entryTargetFiles.set(idx, tFiles);
      activeIndices.push(idx);
    }

    if (activeIndices.length === 0) {
      return resultsByIndex as MutateResult[];
    }

    const cleanUnionSeen = new Set<string>();
    const cleanUnionFiles: string[] = [];
    const unionTargetFiles = new Set<string>();
    const activeEntryReals = new Set<string>();
    const entryFileByReal = new Map<string, string>();
    for (const idx of activeIndices) {
      const er = realEntries[idx]!;
      activeEntryReals.add(er);
      if (!entryFileByReal.has(er)) entryFileByReal.set(er, entryFiles[idx]!);
      for (const t of entryTargetFiles.get(idx)!) unionTargetFiles.add(t);
      for (const f of entryGraphs[idx]!) {
        const rf = safeRealpath(f);
        if (cleanUnionSeen.has(rf)) continue;
        cleanUnionSeen.add(rf);
        cleanUnionFiles.push(f);
      }
    }

    const dispFile = (canonPath: string): string =>
      !all ? (entryFileByReal.get(canonPath) ?? canonPath) : canonPath;

    const irEntries = cleanUnionFiles.map((f) => {
      const absF = resolve(f);
      return { host: checked.hostsByFile.get(absF)!, strict: checked.strictByFile.get(absF)! };
    });
    const ir = lowerCheckedProgramToIr(irEntries);

    const suppressionsByFile = new Map<string, Map<number, Set<string> | "*">>();
    const sfByCanon = new Map<string, { readonly host: TsProjectHost; readonly sf: SourceFile }>();
    for (const f of cleanUnionFiles) {
      const absF = resolve(f);
      const host = checked.hostsByFile.get(absF)!;
      const sf = host.getSourceFile(absF)!;
      const canon = safeRealpath(sf.fileName);
      sfByCanon.set(canon, { host, sf });
      if (unionTargetFiles.has(canon) && sf.text.includes("triad-equivalent")) {
        suppressionsByFile.set(canon, parseSuppressions(sf));
      }
    }
    const isSuppressed = (canonFile: string, line: number, op: string): boolean => {
      const entry = suppressionsByFile.get(canonFile)?.get(line);
      return entry !== undefined && (entry === "*" || entry.has(op));
    };

    const {
      skippedEntries,
      targetsById,
      targetIrFnIds,
      managedTargetsByFile,
      witnessExportsByFile,
      extraNativeByKey,
      strictDeclByKey,
    } = discoverMutateTargets({
      graphFiles: cleanUnionFiles,
      checked,
      ir,
      targetFiles: unionTargetFiles,
      canonicalSkip,
      all,
      absEntry: activeIndices.length === 1 ? absEntries[activeIndices[0]!]! : activeEntryReals,
      dispFile,
    });

    tmpDir = mkdtempSync(join(tmpdir(), "triad-mutate-"));
    const firstAbsEntry = absEntries[activeIndices[0]!]!;
    const {
      coreUrl,
      coreInternalUrl,
      mutUrl,
      nativeUrl,
      outUrlByFile,
      execWorkerUrl,
      baselineTimeoutMs,
      allMutants,
      cHeaderFingerprint,
      mergedPkgs,
      mergedIncDirs,
      mergedCSources,
    } = stageMutateBuild({
      tmpDir,
      baseDir: dirname(firstAbsEntry),
      all,
      graphFiles: cleanUnionFiles,
      activeEntryReals,
      session,
      checked,
      ir,
      canonicalSkip,
      targetIrFnIds,
      isSuppressed,
      extraNativeByKey,
      managedTargetsByFile,
      witnessExportsByFile,
      opts,
      dispFile,
    });

    const useCache = opts?.cache !== false;
    const cacheFile = opts?.cacheFile ?? resolve(DEFAULT_CACHE_DIR, "mutate.json");
    const cacheStore: MutateCacheStore = useCache ? readJsonCache<MutateCacheEntry>(cacheFile) : {};

    // Build per-entry cache hashers synchronously before the first `await` so `session` is never touched across awaits.
    const cacheHasherByIdx = new Map<
      number,
      ReturnType<typeof createTargetCacheHasher>
    >();
    if (useCache) {
      for (const idx of activeIndices) {
        cacheHasherByIdx.set(
          idx,
          createTargetCacheHasher({
            opts,
            graphFiles: entryGraphs[idx]!,
            checked,
            ir,
            sfByCanon,
            cHeaderFingerprint,
            mergedPkgs,
            mergedIncDirs,
            mergedCSources,
            session,
            dispFile,
            strictDeclByKey,
          }),
        );
      }
    }

    const urlByCanon = new Map<string, string>();
    for (const [f, url] of outUrlByFile) {
      urlByCanon.set(safeRealpath(f), url);
    }
    const pushList = <K, V>(map: Map<K, V[]>, key: K, val: V): void => {
      let list = map.get(key);
      if (!list) {
        list = [];
        map.set(key, list);
      }
      list.push(val);
    };
    const allMutantsByFnId = new Map<number, IrMutantSpec[]>();
    const fnIdByMutantId = new Map<number, number>();
    for (const m of allMutants) {
      fnIdByMutantId.set(m.id, m.fnId);
      pushList(allMutantsByFnId, m.fnId, m);
    }

    const multiActive = activeIndices.length > 1;
    const seenTestReals = new Set<string>(canonicalSkip);

    for (const idx of activeIndices) {
      const eGraph = entryGraphs[idx]!;
      const tFiles = entryTargetFiles.get(idx)!;
      const entrySkipped = skippedEntries
        .filter((s) => tFiles.has(s.canon))
        .map((s) => s.item);

      const allowedTestFiles = computeAllowedTestFiles({
        multiEntry: multiActive,
        all,
        entryGraph: eGraph,
        absEntry: realEntries[idx]!,
        realEntry: realEntries[idx]!,
        seenRealFiles: seenTestReals,
        formatFile: (_abs, real) => dispFile(real),
      });

      const entryWitnessFiles = [...witnessExportsByFile.keys()].filter((k) => tFiles.has(k));
      const workerInit: MutateWorkerInit = {
        coreUrl,
        coreInternalUrl,
        mutUrl,
        ...(nativeUrl !== undefined ? { nativeUrl } : {}),
        entryUrl: urlByCanon.get(realEntries[idx]!)!,
        entryFile: entryFiles[idx]!,
        entryReal: realEntries[idx]!,
        all,
        graphModules: eGraph.map((f) => {
          const canon = safeRealpath(f);
          return { canon, url: urlByCanon.get(canon)! };
        }),
        witnessExportFiles: entryWitnessFiles,
        ...(allowedTestFiles !== undefined ? { allowedTestFiles } : {}),
        baselineTimeoutMs,
        ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      };

      const ch = openWorkerChannel<MutateWorkerInit, MutateWorkerReply, MutateWorkerCommand>(
        new URL(execWorkerUrl),
        workerInit,
        "mutate worker",
      );
      try {
        const firstReply = await ch.recv();
        if (firstReply.kind === "error") throwWorkerReplyErr(firstReply);
        if (firstReply.kind === "baseline-failure") {
          resultsByIndex[idx] = {
            diagnostics: entryDiags[idx]!,
            baselineFailure: firstReply.baselineFailure,
            mutants: [],
            summary: emptySummary(entrySkipped, firstReply.skippedTests),
            files: eGraph,
          };
          continue;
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

        const mutantsByFnId = new Map<number, IrMutantSpec[]>();
        for (const [fnId, fnMutants] of allMutantsByFnId) {
          const target = targetsById.get(fnId);
          if (target && tFiles.has(target.file)) {
            mutantsByFnId.set(fnId, fnMutants);
          }
        }

        const testsByFnId = new Map<number, BaselineTest[]>();
        const testsByMutantId = new Map<number, BaselineTest[]>();
        const sortedBaselineTests = [...baselineTests].sort((a, b) => a.durationMs - b.durationMs);
        for (const bt of sortedBaselineTests) {
          for (const fnId of bt.reachedFns) pushList(testsByFnId, fnId, bt);
          let extraFnIds: Set<number> | undefined;
          for (const mid of bt.reachedMutants) {
            pushList(testsByMutantId, mid, bt);
            const mFnId = fnIdByMutantId.get(mid);
            if (mFnId !== undefined && !bt.reachedFns.has(mFnId)) {
              if (!extraFnIds) extraFnIds = new Set<number>();
              if (!extraFnIds.has(mFnId)) {
                extraFnIds.add(mFnId);
                pushList(testsByFnId, mFnId, bt);
              }
            }
          }
        }

        const computeTargetCacheKey = cacheHasherByIdx.get(idx);
        const cachedByFnId = new Map<number, readonly CachedMutantEntry[]>();
        const cacheKeyByFnId = new Map<number, string>();
        const uncachedTasks: MutateWorkerTargetTask[] = [];
        for (const [fnId, fnMutants] of mutantsByFnId) {
          const target = targetsById.get(fnId);
          if (!target) continue;
          const reachingFnTests = testsByFnId.get(fnId) ?? [];
          const cacheId = `${target.file}::${target.name}`;
          const cacheKey =
            useCache && computeTargetCacheKey
              ? computeTargetCacheKey(target, fnMutants, reachingFnTests, testsByMutantId)
              : "";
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
          uncachedTasks.push({
            fnId,
            targetName: target.name,
            ...(target.witness ? { witness: target.witness } : {}),
            mutants: fnMutants.map((m) => ({
              id: m.id,
              isDeleteStmt: m.isDeleteStmt,
              reaching: (testsByMutantId.get(m.id) ?? []).map((bt) => ({
                index: bt.index,
                durationMs: bt.durationMs,
                steps: bt.steps,
              })),
            })),
          });
        }

        const resultsByFnId = new Map<number, MutateWorkerTargetResult>();
        if (uncachedTasks.length > 0) {
          ch.post({ kind: "run-targets", tasks: uncachedTasks });
          const targetsReply = await ch.recv();
          if (targetsReply.kind === "error") throwWorkerReplyErr(targetsReply);
          if (targetsReply.kind !== "targets") {
            throw new Error(`unexpected mutate worker targets reply: ${targetsReply.kind}`);
          }
          for (const r of targetsReply.results) resultsByFnId.set(r.fnId, r);
        } else {
          ch.post({ kind: "done" });
          const doneReply = await ch.recv();
          if (doneReply.kind === "error") throwWorkerReplyErr(doneReply);
        }

        resultsByIndex[idx] = collectMutateReports({
          diagnostics: entryDiags[idx]!,
          graphFiles: eGraph,
          skipped: entrySkipped,
          skippedTests,
          mutantsByFnId,
          targetsById,
          testsByMutantId,
          cachedByFnId,
          cacheKeyByFnId,
          resultsByFnId,
          useCache,
          cacheFile,
          cacheStore,
        });
      } finally {
        await ch.close();
      }
    }

    return resultsByIndex as MutateResult[];
  } finally {
    if (tmpDir !== undefined) {
      rmSync(tmpDir, { recursive: true, force: true });
    }
    if (ownSession) session.close();
  }
}

/** Runs single-build C (`strict`/`rt`) + JS (`managed`) mutation testing with witness search on `entryFile`. */
export async function mutateFile(entryFile: string, opts?: MutateOptions): Promise<MutateResult> {
  const results = await mutateFiles([entryFile], opts);
  return results[0]!;
}
