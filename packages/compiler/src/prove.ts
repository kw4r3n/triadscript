// Stage 4B: Typed-IR SMT verification orchestrator, `.triad-cache/prove.json` function-level
// caching, trap-free callee fixed point, and release prove diagnostics (`prove.ts`).
// Splits pure trap scanning/rewriting, counting-loop analysis, and symbolic execution into
// `ir-rt-traps.ts` <- `prove-loop.ts` <- `prove-smt.ts` <- `prove.ts`.
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { unwrapParens } from "./ast-utils.ts";
import { mergeWriteJsonCacheAtomic, readCompilerVersion, readJsonCache } from "./build-cache.ts";
import { createCorePrimitiveResolver } from "./contracts.ts";
import { dedupeDiagnostics, type Diagnostic, type Range } from "./diagnostics.ts";
import type { IrFn, IrLayer, IrModule } from "./ir.ts";
import { lowerCheckedProgramToIr } from "./ir-lower.ts";
import {
  applyProvedChecksToIr,
  extractRtTrapSites,
  filterContractProvedPaths,
  leadingContractHasTrap,
  type ProvedIrChecks,
  type TrapSite,
} from "./ir-rt-traps.ts";
import { collectDirectCalledFnNames, someIrExprInStmts } from "./ir-walk.ts";
import { checkFilesWithStrict } from "./overlay.ts";
import { getCalleeMutatedParamSubpaths } from "./prove-loop.ts";
import {
  IrFnProver,
  type ObligationKind,
  type ObligationStatus,
  type PendingObligation,
} from "./prove-smt.ts";
import { detectSolver, runSmtBatch, type SmtQuery, type SmtSolverInfo, type SmtValue } from "./smt.ts";
import { getFunctionDeclLayer, type StrictCheckResult } from "./strict-context.ts";
import { collectLocalTsGraphs } from "./project-graph.ts";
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

export {
  applyProvedChecksToIr,
  extractRtTrapSites,
  type ObligationKind,
  type ObligationStatus,
  type ProvedIrChecks,
  type TrapSite,
};

const PROVE_VERSION = "triad-ir-v6";
const DEFAULT_CACHE_DIR = ".triad-cache";
const MAX_PROVE_CACHE_ENTRIES = 2000;

export interface ProveSkippedFn {
  readonly file: string;
  readonly fn: string;
  readonly reason: "unsafe" | "fn-param" | "managed" | "uninstantiated-generic";
}

export interface ProveObligation {
  readonly kind: ObligationKind;
  readonly label: string;
  readonly range: Range;
  readonly status: ObligationStatus;
  readonly counterexample?: Record<string, SmtValue>;
}

export interface ProveFnResult {
  readonly file: string;
  readonly fn: string;
  readonly layer: IrLayer;
  readonly solver: string;
  readonly cached: boolean;
  readonly obligations: readonly ProveObligation[];
  readonly summary: {
    readonly proved: number;
    readonly failed: number;
    readonly unknown: number;
    readonly timeout: number;
  };
  readonly remainingRtTrapSites?: readonly TrapSite[];
}

export interface ProveIrOptions {
  /** Canonical file paths to report/verify (undefined = all files in `ir`). */
  readonly targetFiles?: ReadonlySet<string>;
  /** Canonical file paths already proved in an earlier entry file under `--all`. */
  readonly skipFiles?: ReadonlySet<string>;
  /** Extra skipped entries collected at AST/module level (`managed`, `uninstantiated-generic`). */
  readonly extraSkipped?: readonly ProveSkippedFn[];
  readonly cache?: boolean;
  readonly cacheFile?: string;
  readonly timeoutMs?: number;
  /** Optional display formatter for file paths. */
  readonly displayPath?: (canonicalPath: string) => string;
  /** Optional pre-resolved SMT solver to avoid re-probing `detectSolver()` per call. */
  readonly solver?: SmtSolverInfo;
}

export interface ProveOptions {
  readonly all?: boolean;
  readonly cache?: boolean;
  readonly cacheFile?: string;
  readonly timeoutMs?: number;
  readonly session?: TsHostSession;
  readonly tsconfigPath?: string;
  /** Canonical paths already proved in an earlier CLI entry file under `--all`. */
  readonly skipFiles?: ReadonlySet<string>;
  /** Optional pre-resolved SMT solver to avoid re-probing `detectSolver()` per call. */
  readonly solver?: SmtSolverInfo;
}

export interface ProveResult {
  readonly diagnostics: readonly Diagnostic[];
  readonly solver: string;
  readonly functions: readonly ProveFnResult[];
  readonly summary: {
    readonly functions: number;
    readonly proved: number;
    readonly failed: number;
    readonly unknown: number;
    readonly timeout: number;
    readonly cached: number;
    readonly skipped: readonly ProveSkippedFn[];
  };
  readonly proved: ProvedIrChecks;
  /** Canonical file paths processed in this invocation (used by CLI `--all` deduplication). */
  readonly files?: readonly string[];
}

interface CachedObligation {
  readonly kind: ObligationKind;
  readonly label: string;
  readonly pathKey: string;
  readonly range: Range;
  readonly status: ObligationStatus;
  readonly counterexample?: Record<string, SmtValue>;
  readonly calleeName?: string;
}

interface CachedFnEntry {
  readonly key: string;
  readonly obligations: readonly CachedObligation[];
  readonly noMinDivRemPaths?: readonly string[];
}

type ProveCacheStore = Record<string, CachedFnEntry>;

function jsonWithBigInt(v: unknown, stripPos = false): string {
  return JSON.stringify(v, (key, val) => {
    if (stripPos && (key === "pos" || key === "range")) return undefined;
    if (typeof val === "bigint") return `${val}n`;
    if (typeof val === "number") {
      if (Number.isNaN(val)) return "__num:NaN__";
      if (val === Infinity) return "__num:Inf__";
      if (val === -Infinity) return "__num:-Inf__";
      if (Object.is(val, -0)) return "__num:-0__";
    }
    return val;
  });
}

const ownIrHashCache = new WeakMap<IrFn, string>();
const calleeContractHashByGraphCache = new WeakMap<
  ReadonlyMap<string, IrFn>,
  WeakMap<IrFn, string>
>();

function getOwnIrHash(fn: IrFn): string {
  const cached = ownIrHashCache.get(fn);
  if (cached !== undefined) return cached;
  const h = createHash("sha256")
    .update(
      jsonWithBigInt({
        name: fn.name,
        sourceName: fn.sourceName,
        layer: fn.layer,
        params: fn.params,
        ret: fn.ret,
        slots: fn.slots,
        ensures: fn.ensures,
        body: fn.body,
      }),
    )
    .digest("hex");
  ownIrHashCache.set(fn, h);
  return h;
}

function getCalleeContractHash(target: IrFn, fnByName: ReadonlyMap<string, IrFn>): string {
  let graphMap = calleeContractHashByGraphCache.get(fnByName);
  if (!graphMap) {
    graphMap = new WeakMap();
    calleeContractHashByGraphCache.set(fnByName, graphMap);
  }
  const cached = graphMap.get(target);
  if (cached !== undefined) return cached;
  const mutatedParamPaths = getCalleeMutatedParamSubpaths(target, fnByName);
  const targetEnd = target.leadingContractEnd ?? 0;
  const h = createHash("sha256")
    .update(
      jsonWithBigInt(
        {
          params: target.params,
          ret: target.ret,
          requires: targetEnd > 0 ? target.body.slice(0, targetEnd) : [],
          ensures: target.ensures,
          mutatedParamPaths,
        },
        true,
      ),
    )
    .digest("hex");
  graphMap.set(target, h);
  return h;
}

function computeIrFnCacheKey(
  fn: IrFn,
  fnByName: ReadonlyMap<string, IrFn>,
  solverId: string,
  timeoutMs: number,
): string {
  const seen = new Set<string>();
  const calleeHashes: [string, string][] = [];
  const queue: IrFn[] = [fn];
  seen.add(fn.name);
  for (let qi = 0; qi < queue.length; qi++) {
    const cur = queue[qi]!;
    for (const calledName of collectDirectCalledFnNames(cur)) {
      if (seen.has(calledName)) continue;
      seen.add(calledName);
      const target = fnByName.get(calledName);
      if (!target) continue;
      calleeHashes.push([target.name, getCalleeContractHash(target, fnByName)]);
      queue.push(target);
    }
  }
  calleeHashes.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const h = createHash("sha256");
  h.update(PROVE_VERSION)
    .update("\0")
    .update(readCompilerVersion())
    .update("\0")
    .update(solverId)
    .update("\0")
    .update(String(timeoutMs))
    .update("\0")
    .update(getOwnIrHash(fn));
  for (const [name, contractHash] of calleeHashes) {
    h.update("\0").update(name).update("\0").update(contractHash);
  }
  return h.digest("hex");
}

function summarizeObligations(obs: readonly ProveObligation[]): ProveFnResult["summary"] {
  let proved = 0;
  let failed = 0;
  let unknown = 0;
  let timeout = 0;
  for (const o of obs) {
    if (o.status === "proved") proved++;
    else if (o.status === "failed") failed++;
    else if (o.status === "timeout") timeout++;
    else unknown++;
  }
  return { proved, failed, unknown, timeout };
}

interface PathStats {
  readonly obligations: ProveObligation[];
  readonly provedPaths: Set<string>;
  readonly unprovedPaths: Set<string>;
  readonly clearedTrapKeys: Set<string>;
  readonly callReqStats: Map<string, { allProved: boolean }>;
}

function collectPathStats(obs: readonly CachedObligation[]): PathStats {
  const obligations: ProveObligation[] = [];
  const pathOk = new Map<string, boolean>();
  const unprovedPaths = new Set<string>();
  const clearedTrapKeys = new Set<string>();
  const callReqStats = new Map<string, { allProved: boolean }>();
  for (const o of obs) {
    const ok = o.status === "proved";
    if (ok) clearedTrapKeys.add(`${o.kind}@${o.pathKey}`);
    else unprovedPaths.add(o.pathKey);
    pathOk.set(o.pathKey, (pathOk.get(o.pathKey) ?? true) && ok);
    if (o.kind === "T004" && o.calleeName) {
      const cur = callReqStats.get(o.calleeName) ?? { allProved: true };
      cur.allProved &&= ok;
      callReqStats.set(o.calleeName, cur);
    }
    obligations.push({
      kind: o.kind,
      label: o.label,
      range: o.range,
      status: o.status,
      ...(o.counterexample ? { counterexample: o.counterexample } : {}),
    });
  }
  const provedPaths = new Set<string>();
  for (const [pk, ok] of pathOk) {
    if (ok) provedPaths.add(pk);
  }
  return { obligations, provedPaths, unprovedPaths, clearedTrapKeys, callReqStats };
}

function summarizeFnObligations(
  fn: IrFn,
  fileDisp: string,
  solverId: string,
  cached: boolean,
  stats: PathStats,
  noMinSet: ReadonlySet<string> | undefined,
  provedPathsByFn: Map<string, Set<string>>,
  unprovedPathsByFn: Map<string, Set<string>>,
  noMinDivRemPathsByFn: Map<string, Set<string>>,
  clearedTrapKeysByFn: Map<string, Set<string>>,
  calleeCalls: Map<string, { called: number; allProved: boolean }>,
): ProveFnResult {
  const { obligations, provedPaths, unprovedPaths, clearedTrapKeys, callReqStats } = stats;
  filterContractProvedPaths(provedPaths, clearedTrapKeys, unprovedPaths, fn);
  if (provedPaths.size > 0) provedPathsByFn.set(fn.name, provedPaths);
  if (unprovedPaths.size > 0) unprovedPathsByFn.set(fn.name, unprovedPaths);
  if (noMinSet && noMinSet.size > 0) noMinDivRemPathsByFn.set(fn.name, new Set(noMinSet));
  clearedTrapKeysByFn.set(fn.name, clearedTrapKeys);
  for (const [calleeName, stat] of callReqStats) {
    const cur = calleeCalls.get(calleeName) ?? { called: 0, allProved: true };
    cur.called++;
    cur.allProved = cur.allProved && stat.allProved;
    calleeCalls.set(calleeName, cur);
  }
  const remaining = fn.layer === "rt" ? extractRtTrapSites(fn, clearedTrapKeys, false) : undefined;
  return {
    file: fileDisp,
    fn: fn.name,
    layer: fn.layer,
    solver: solverId,
    cached,
    obligations,
    summary: summarizeObligations(obligations),
    ...(remaining !== undefined ? { remainingRtTrapSites: remaining } : {}),
  };
}

function mergeObligations(
  raw: readonly {
    readonly obl: PendingObligation;
    readonly status: ObligationStatus;
    readonly counterexample?: Record<string, SmtValue>;
  }[],
): { readonly cachedObs: CachedObligation[]; readonly stats: PathStats } {
  const rank = (s: ObligationStatus): number =>
    s === "failed" ? 3 : s === "timeout" ? 2 : s === "unknown" ? 1 : 0;

  const byKindPath = new Map<
    string,
    {
      readonly kind: ObligationKind;
      label: string;
      readonly pathKey: string;
      readonly range: Range;
      readonly statuses: ObligationStatus[];
      bestRank: number;
      model?: Record<string, SmtValue>;
      readonly calleeName?: string;
    }
  >();

  for (const item of raw) {
    const o = item.obl;
    const key = `${o.kind}@${o.pathKey}`;
    const r = rank(item.status);
    let grp = byKindPath.get(key);
    if (!grp) {
      grp = {
        kind: o.kind,
        label: o.label,
        pathKey: o.pathKey,
        range: o.range,
        statuses: [],
        bestRank: r,
        ...(o.calleeName !== undefined ? { calleeName: o.calleeName } : {}),
      };
      byKindPath.set(key, grp);
    } else if (r > grp.bestRank) {
      grp.bestRank = r;
      grp.label = o.label;
    }
    grp.statuses.push(item.status);
    if (item.status === "failed" && !grp.model && item.counterexample) {
      grp.model = item.counterexample;
    }
  }

  const cachedObs: CachedObligation[] = [];
  for (const grp of byKindPath.values()) {
    const status: ObligationStatus = grp.statuses.includes("failed")
      ? "failed"
      : grp.statuses.includes("timeout")
        ? "timeout"
        : grp.statuses.includes("unknown")
          ? "unknown"
          : "proved";
    cachedObs.push({
      kind: grp.kind,
      label: grp.label,
      pathKey: grp.pathKey,
      range: grp.range,
      status,
      ...(status === "failed" && grp.model ? { counterexample: grp.model } : {}),
      ...(grp.calleeName !== undefined ? { calleeName: grp.calleeName } : {}),
    });
  }
  return { cachedObs, stats: collectPathStats(cachedObs) };
}

/** Runs SMT verification over every eligible monomorphized `strict`/`rt` `IrFn` in `ir`. */
export async function proveIrModule(
  ir: IrModule,
  opts: ProveIrOptions = {},
): Promise<ProveResult> {
  const solver = opts.solver ?? detectSolver();
  const disp = opts.displayPath ?? ((p: string) => p);
  const fnByName = new Map<string, IrFn>(ir.fns.map((f) => [f.name, f]));

  const skipped: ProveSkippedFn[] = [...(opts.extraSkipped ?? [])];
  const targets: IrFn[] = [];
  const targetNameSet = new Set<string>();

  const canonCache = new Map<string, string>();
  const canonOf = (p: string): string => {
    let c = canonCache.get(p);
    if (c === undefined) {
      c = safeRealpath(p);
      canonCache.set(p, c);
    }
    return c;
  };

  for (const fn of ir.fns) {
    const canon = canonOf(fn.file);
    if (opts.targetFiles && !opts.targetFiles.has(canon)) continue;
    if (opts.skipFiles?.has(canon)) continue;
    if (fn.unsafe) {
      skipped.push({ file: disp(canon), fn: fn.name, reason: "unsafe" });
      continue;
    }
    if (fn.params.some((p) => p.ty.k === "fn")) {
      skipped.push({ file: disp(canon), fn: fn.name, reason: "fn-param" });
      continue;
    }
    targets.push(fn);
    targetNameSet.add(fn.name);
  }

  // Any callee invoked from an unproved IrFn (e.g. `unsafe`, fn-param, or outside target scope) cannot have its private `requires` stripped.
  const calledByUnprovedIrFn = new Set<string>();
  for (const fn of ir.fns) {
    if (targetNameSet.has(fn.name)) continue;
    for (const calleeName of collectDirectCalledFnNames(fn)) {
      calledByUnprovedIrFn.add(calleeName);
    }
  }

  const useCache = opts.cache !== false;
  const cacheFile = opts.cacheFile ?? resolve(DEFAULT_CACHE_DIR, "prove.json");
  const cacheStore: ProveCacheStore = useCache ? readJsonCache<CachedFnEntry>(cacheFile) : {};
  const dirtyCacheEntries = new Map<string, CachedFnEntry>();
  const timeoutMs = opts.timeoutMs ?? 2000;

  const provedPathsByFn = new Map<string, Set<string>>();
  const unprovedPathsByFn = new Map<string, Set<string>>();
  const noMinDivRemPathsByFn = new Map<string, Set<string>>();
  const clearedTrapKeysByFn = new Map<string, Set<string>>();
  const calleeCalls = new Map<string, { called: number; allProved: boolean }>();
  const fnResults: ProveFnResult[] = new Array(targets.length);

  const concurrency = solver.kind === "z3-wasm" ? 1 : 4;
  let nextIdx = 0;

  const processOne = async (idx: number): Promise<void> => {
    const fn = targets[idx]!;
    const canon = canonOf(fn.file);
    const fileDisp = disp(canon);
    const cacheId = `${canon}::${fn.name}`;
    const key = computeIrFnCacheKey(fn, fnByName, solver.id, timeoutMs);
    const hit = useCache ? cacheStore[cacheId] : undefined;

    if (hit && hit.key === key) {
      fnResults[idx] = summarizeFnObligations(
        fn,
        fileDisp,
        solver.id,
        true,
        collectPathStats(hit.obligations),
        hit.noMinDivRemPaths ? new Set(hit.noMinDivRemPaths) : undefined,
        provedPathsByFn,
        unprovedPathsByFn,
        noMinDivRemPathsByFn,
        clearedTrapKeysByFn,
        calleeCalls,
      );
      return;
    }

    const prover = new IrFnProver(fn, fnByName);
    prover.run();

    const userQueries: SmtQuery[] = prover.obligations.map((o) => {
      const ctx = o.assumptions.length ? `(and ${o.assumptions.join(" ")})` : "true";
      return {
        assertion: `(and ${ctx} (not ${o.goal}))`,
        ...(o.exact ? { modelVars: o.modelVars } : {}),
      };
    });
    const internalQueries: SmtQuery[] = prover.internalNoMinDivQueries.map((iq) => {
      const ctx = iq.assumptions.length ? `(and ${iq.assumptions.join(" ")})` : "true";
      return { assertion: `(and ${ctx} (not ${iq.goal}))` };
    });

    const allRes = await runSmtBatch(prover.preamble.join("\n"), [...userQueries, ...internalQueries], {
      timeoutMs,
      logic: prover.nonLinear ? "QF_NIA" : "QF_LIA",
      solver,
    });

    const raw = prover.obligations.map((obl, i) => {
      const r = allRes[i]!;
      let status: ObligationStatus;
      if (r.status === "unsat") status = "proved";
      else if (r.status === "timeout") status = "timeout";
      else if (r.status === "sat") status = obl.exact ? "failed" : "unknown";
      else status = "unknown";
      return {
        obl,
        status,
        ...(status === "failed" && r.model ? { counterexample: r.model } : {}),
      };
    });

    // Aggregate internal-only `!(a == MIN && b == -1)` results per signed `rem`/`%` pathKey (all paths must be unsat).
    const noMinOkByPath = new Map<string, boolean>();
    const offset = userQueries.length;
    for (let j = 0; j < prover.internalNoMinDivQueries.length; j++) {
      const iq = prover.internalNoMinDivQueries[j]!;
      const r = allRes[offset + j]!;
      const prev = noMinOkByPath.get(iq.pathKey) ?? true;
      noMinOkByPath.set(iq.pathKey, prev && r.status === "unsat");
    }
    const noMinSet = new Set<string>();
    for (const [pk, ok] of noMinOkByPath) {
      if (ok) noMinSet.add(pk);
    }

    const { cachedObs, stats } = mergeObligations(raw);
    fnResults[idx] = summarizeFnObligations(
      fn,
      fileDisp,
      solver.id,
      false,
      stats,
      noMinSet,
      provedPathsByFn,
      unprovedPathsByFn,
      noMinDivRemPathsByFn,
      clearedTrapKeysByFn,
      calleeCalls,
    );

    const hadSolverError = allRes.some((r) => r.status === "error");
    if (useCache && !hadSolverError) {
      const entry: CachedFnEntry = {
        key,
        obligations: cachedObs,
        ...(noMinSet.size > 0 ? { noMinDivRemPaths: [...noMinSet].sort() } : {}),
      };
      cacheStore[cacheId] = entry;
      dirtyCacheEntries.set(cacheId, entry);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, Math.max(1, targets.length)) }, async () => {
      while (nextIdx < targets.length) {
        const myIdx = nextIdx++;
        await processOne(myIdx);
      }
    }),
  );

  if (useCache && dirtyCacheEntries.size > 0) {
    mergeWriteJsonCacheAtomic(cacheFile, dirtyCacheEntries, MAX_PROVE_CACHE_ENTRIES);
  }

  const emptySet: ReadonlySet<string> = new Set();
  // Determine completely private callees whose leading `requires` were proved at EVERY caller,
  // have no unproved internal sub-obligations, and contain no non-eliminated local traps.
  const provedPrivateRequires = new Set<string>();
  for (const fn of targets) {
    if (fn.externallyCallable) continue;
    if (calledByUnprovedIrFn.has(fn.name)) continue;
    const leadingEnd = fn.leadingContractEnd ?? 0;
    if (leadingEnd <= 0) continue;
    const fnUnproved = unprovedPathsByFn.get(fn.name);
    const fnCleared = clearedTrapKeysByFn.get(fn.name) ?? emptySet;
    let blocked = false;
    for (let k = 0; k < leadingEnd; k++) {
      const prefix = `s.${k}.`;
      if (fnUnproved && fnUnproved.size > 0) {
        for (const up of fnUnproved) {
          if (up.startsWith(prefix)) {
            blocked = true;
            break;
          }
        }
        if (blocked) break;
      }
    }
    if (blocked || leadingContractHasTrap(fn, fnCleared)) continue;
    const stat = calleeCalls.get(fn.name);
    if (stat && stat.called > 0 && stat.allProved) {
      provedPrivateRequires.add(fn.name);
    }
  }

  const dirtyRtIndices = new Set<number>();
  for (let i = 0; i < targets.length; i++) {
    if (targets[i]!.layer === "rt" && provedPrivateRequires.has(targets[i]!.name)) {
      dirtyRtIndices.add(i);
    }
  }

  // Fixed point over trap-free callees and contract stripping (`ens.*`, `*.inv.*`, private `requires`):
  // contracts referencing unproved/trapping callees (directly or transitively) must not be stripped.
  const fnHasCCall = new Array<boolean>(targets.length);
  const locallyTrapFree = new Array<boolean>(targets.length);
  const dirtyLocalTrapCheck = new Array<boolean>(targets.length);
  for (let i = 0; i < targets.length; i++) {
    const fn = targets[i]!;
    const hasC =
      someIrExprInStmts(fn.body, (e) => e.k === "cCall") ||
      fn.ensures.some((ens) => someIrExprInStmts(ens.body, (e) => e.k === "cCall"));
    fnHasCCall[i] = hasC;
    locallyTrapFree[i] = false;
    dirtyLocalTrapCheck[i] = !hasC;
  }

  for (;;) {
    for (let i = 0; i < targets.length; i++) {
      if (!dirtyLocalTrapCheck[i]) continue;
      dirtyLocalTrapCheck[i] = false;
      const fn = targets[i]!;
      const cleared = clearedTrapKeysByFn.get(fn.name) ?? emptySet;
      locallyTrapFree[i] =
        !fnHasCCall[i] &&
        extractRtTrapSites(fn, cleared, provedPrivateRequires.has(fn.name)).length === 0;
    }

    const trapFreeFns = new Set<string>();
    for (;;) {
      let added = false;
      for (let i = 0; i < targets.length; i++) {
        if (!locallyTrapFree[i]) continue;
        const fn = targets[i]!;
        if (trapFreeFns.has(fn.name)) continue;
        let allCalleesSafe = true;
        for (const cName of collectDirectCalledFnNames(fn)) {
          if (!trapFreeFns.has(cName)) {
            allCalleesSafe = false;
            break;
          }
        }
        if (allCalleesSafe) {
          trapFreeFns.add(fn.name);
          added = true;
        }
      }
      if (!added) break;
    }

    let strippedChanged = false;
    for (let i = 0; i < targets.length; i++) {
      const fn = targets[i]!;
      const provedPaths = provedPathsByFn.get(fn.name);
      const cleared = clearedTrapKeysByFn.get(fn.name);
      let fnChanged = false;
      if (provedPaths && cleared) {
        const unproved = unprovedPathsByFn.get(fn.name) ?? emptySet;
        if (filterContractProvedPaths(provedPaths, cleared, unproved, fn, trapFreeFns)) {
          fnChanged = true;
        }
        if (provedPaths.size === 0) provedPathsByFn.delete(fn.name);
      }
      if (provedPrivateRequires.has(fn.name)) {
        const fnCleared = cleared ?? emptySet;
        if (leadingContractHasTrap(fn, fnCleared, trapFreeFns)) {
          provedPrivateRequires.delete(fn.name);
          fnChanged = true;
        }
      }
      if (fnChanged) {
        strippedChanged = true;
        if (!fnHasCCall[i]) dirtyLocalTrapCheck[i] = true;
        if (fn.layer === "rt") dirtyRtIndices.add(i);
      }
    }
    if (!strippedChanged) break;
  }

  for (const i of dirtyRtIndices) {
    const fn = targets[i]!;
    const cleared = clearedTrapKeysByFn.get(fn.name) ?? emptySet;
    fnResults[i] = {
      ...fnResults[i]!,
      remainingRtTrapSites: extractRtTrapSites(fn, cleared, provedPrivateRequires.has(fn.name)),
    };
  }

  let proved = 0;
  let failed = 0;
  let unknown = 0;
  let timeout = 0;
  let cached = 0;
  for (const fr of fnResults) {
    proved += fr.summary.proved;
    failed += fr.summary.failed;
    unknown += fr.summary.unknown;
    timeout += fr.summary.timeout;
    if (fr.cached) cached++;
  }

  return {
    diagnostics: [],
    solver: solver.id,
    functions: fnResults,
    summary: {
      functions: fnResults.length,
      proved,
      failed,
      unknown,
      timeout,
      cached,
      skipped,
    },
    proved: {
      provedPathsByFn,
      noMinDivRemPathsByFn,
      provedPrivateRequires,
    },
  };
}

function hasContractCallInNode(
  root: Node,
  resolveCore: (n: Node) => string | undefined,
): boolean {
  let found = false;
  const walk = (n: Node): void => {
    if (found) return;
    if (n.kind === SyntaxKind.CallExpression) {
      const ce = n as ts.CallExpression;
      const callee = unwrapParens(ce.expression);
      if (
        callee.kind === SyntaxKind.Identifier ||
        callee.kind === SyntaxKind.PropertyAccessExpression
      ) {
        const k = resolveCore(callee);
        if (k === "requires" || k === "ensures" || k === "invariant") {
          found = true;
          return;
        }
      }
    }
    n.forEachChild(walk);
  };
  walk(root);
  return found;
}

function collectSkippedModuleFns(
  files: readonly string[],
  hostsByFile: ReadonlyMap<string, TsProjectHost>,
  strictByFile: ReadonlyMap<string, StrictCheckResult>,
  ir: IrModule,
  skipFiles?: ReadonlySet<string>,
): ProveSkippedFn[] {
  const skipped: ProveSkippedFn[] = [];
  const instantiatedByFileAndName = new Set<string>();
  for (const fn of ir.fns) {
    instantiatedByFileAndName.add(`${safeRealpath(fn.file)}\0${fn.sourceName}`);
  }

  for (const f of files) {
    const absF = resolve(f);
    const canon = safeRealpath(absF);
    if (skipFiles?.has(canon)) continue;
    const host = hostsByFile.get(absF);
    const strict = strictByFile.get(absF);
    if (!host || !strict) continue;
    const sf: SourceFile | undefined = host.getSourceFile(absF);
    if (!sf) continue;
    const ta = getTypeAnalyzer(host);
    const resolveCore = createCorePrimitiveResolver(sf, ta);

    for (const stmt of sf.statements) {
      if (stmt.kind === SyntaxKind.FunctionDeclaration) {
        const fn = stmt as ts.FunctionDeclaration;
        if (!fn.body) continue;
        const layer = getFunctionDeclLayer(fn);
        if (layer !== "managed") continue;
        if (hasContractCallInNode(fn.body, resolveCore)) {
          skipped.push({ file: canon, fn: fn.name?.text ?? "default", reason: "managed" });
        }
      } else if (stmt.kind === SyntaxKind.VariableStatement) {
        const vs = stmt as ts.VariableStatement;
        for (const decl of vs.declarationList.declarations) {
          if (decl.name.kind !== SyntaxKind.Identifier || !decl.initializer) continue;
          const init = unwrapParens(decl.initializer);
          if (init.kind !== SyntaxKind.ArrowFunction && init.kind !== SyntaxKind.FunctionExpression) {
            continue;
          }
          const fnBody = (init as ts.ArrowFunction | ts.FunctionExpression).body;
          if (hasContractCallInNode(fnBody, resolveCore)) {
            skipped.push({ file: canon, fn: (decl.name as ts.Identifier).text, reason: "managed" });
          }
        }
      }
    }

    const seenTemplates = new Set<string>();
    for (const tb of strict.templateBodies) {
      if (seenTemplates.has(tb.fnName)) continue;
      seenTemplates.add(tb.fnName);
      if (!instantiatedByFileAndName.has(`${canon}\0${tb.fnName}`)) {
        skipped.push({ file: canon, fn: tb.fnName, reason: "uninstantiated-generic" });
      }
    }
  }
  return skipped;
}

/**
 * Checks, lowers, and runs SMT verification once across the union of `entryFiles`
 * (`all: true` includes locally imported modules), proving each unique file/function once.
 */
export async function proveFiles(
  entryFiles: readonly string[],
  opts: ProveOptions = {},
): Promise<ProveResult> {
  const solver = opts.solver ?? detectSolver();
  const seenEntryReal = new Set<string>();
  const uniqueEntries: { readonly abs: string; readonly real: string }[] = [];
  for (const entryFile of entryFiles) {
    const abs = resolve(entryFile);
    const real = safeRealpath(abs);
    if (seenEntryReal.has(real)) continue;
    seenEntryReal.add(real);
    uniqueEntries.push({ abs, real });
  }
  if (uniqueEntries.length === 0) {
    return {
      diagnostics: [],
      solver: solver.id,
      functions: [],
      summary: { functions: 0, proved: 0, failed: 0, unknown: 0, timeout: 0, cached: 0, skipped: [] },
      proved: {
        provedPathsByFn: new Map(),
        noMinDivRemPathsByFn: new Map(),
        provedPrivateRequires: new Set(),
      },
      files: [],
    };
  }

  const ownSession = opts.session === undefined;
  const session = opts.session ?? createTsSession();

  try {
    const graphFiles: string[] = [];
    const graphRealFiles: string[] = [];
    const graphRealSet = new Set<string>();
    if (opts.all) {
      const { entryGraphs } = collectLocalTsGraphs(
        uniqueEntries.map((e) => e.abs),
        session,
        opts.tsconfigPath,
      );
      for (const eg of entryGraphs) {
        for (const gf of eg) {
          const absGf = resolve(gf);
          const realGf = safeRealpath(absGf);
          if (graphRealSet.has(realGf)) continue;
          graphRealSet.add(realGf);
          graphFiles.push(absGf);
          graphRealFiles.push(realGf);
        }
      }
    } else {
      for (const e of uniqueEntries) {
        graphRealSet.add(e.real);
        graphFiles.push(e.abs);
        graphRealFiles.push(e.real);
      }
    }

    const checked = checkFilesWithStrict(graphFiles, {
      session,
      ...(opts.tsconfigPath ? { tsconfigPath: opts.tsconfigPath } : {}),
    });
    const diagnostics = dedupeDiagnostics(checked.diagnostics);
    if (diagnostics.some((d) => d.severity === "error")) {
      return {
        diagnostics,
        solver: solver.id,
        functions: [],
        summary: { functions: 0, proved: 0, failed: 0, unknown: 0, timeout: 0, cached: 0, skipped: [] },
        proved: {
          provedPathsByFn: new Map(),
          noMinDivRemPathsByFn: new Map(),
          provedPrivateRequires: new Set(),
        },
        files: graphRealFiles,
      };
    }

    const irEntries = graphFiles.map((f) => {
      const absF = resolve(f);
      return {
        host: checked.hostsByFile.get(absF)!,
        strict: checked.strictByFile.get(absF)!,
      };
    });
    const ir = lowerCheckedProgramToIr(irEntries);
    const extraSkipped = collectSkippedModuleFns(
      graphFiles,
      checked.hostsByFile,
      checked.strictByFile,
      ir,
      opts.skipFiles,
    );

    const res = await proveIrModule(ir, {
      targetFiles: graphRealSet,
      ...(opts.skipFiles ? { skipFiles: opts.skipFiles } : {}),
      extraSkipped,
      ...(opts.cache !== undefined ? { cache: opts.cache } : {}),
      ...(opts.cacheFile !== undefined ? { cacheFile: opts.cacheFile } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      solver,
    });
    return {
      ...res,
      diagnostics,
      files: graphRealFiles,
    };
  } finally {
    if (ownSession) session.close();
  }
}

/** Checks, lowers, and runs SMT verification over `entryFile` (`all: true` includes locally imported modules). */
export async function proveFile(entryFile: string, opts: ProveOptions = {}): Promise<ProveResult> {
  return proveFiles([entryFile], opts);
}

function releaseProveHint(obl: ProveObligation): string {
  if (obl.status === "timeout") {
    return " (hint: simplify loop/branch arithmetic or increase --timeout)";
  }
  if (obl.status !== "unknown") return "";
  switch (obl.kind) {
    case "T001":
      return " (hint: add requires(...)/invariant(...) bounding operands, or use wrapAdd/wrapSub/wrapMul)";
    case "T002":
      return " (hint: add requires(...)/invariant(...) or an explicit length guard before indexing)";
    case "T003":
      return " (hint: add requires(...)/invariant(...) bounding the cast input, use satI32/satU8/... for saturating casts, or convert before entering strict/rt)";
    case "T007":
      return " (hint: add requires(...)/invariant(...) proving the divisor is non-zero)";
    default:
      return " (hint: add requires(...)/invariant(...) or an explicit guard)";
  }
}

/** Converts failed (and under `--strict`, unknown/timeout) prove obligations into release build error diagnostics. */
export function collectReleaseProveDiagnostics(
  proveResult: ProveResult,
  strict: boolean,
): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const fn of proveResult.functions) {
    for (const obl of fn.obligations) {
      const fail =
        obl.status === "failed" ||
        (strict && (obl.status === "unknown" || obl.status === "timeout"));
      if (!fail) continue;
      const cx =
        obl.status === "failed" && obl.counterexample
          ? ` (counterexample: ${JSON.stringify(obl.counterexample)})`
          : "";
      out.push({
        code: obl.kind,
        severity: "error",
        message: `release prove ${obl.status} in '${fn.fn}': ${obl.label}${cx}${releaseProveHint(obl)}`,
        file: fn.file,
        range: obl.range,
        data: {
          fn: fn.fn,
          status: obl.status,
          label: obl.label,
          ...(obl.counterexample ? { counterexample: obl.counterexample } : {}),
        },
      });
    }
  }
  return out;
}
