// Stage 4B: Typed-IR SMT-LIB2 verification condition generator, loop auto-invariant synthesizer,
// function-level cache (`.triad-cache/prove.json`), RT trap-site extraction, and `--release` check eliminator.
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { unwrapParens } from "./ast-utils.ts";
import { mergeWriteJsonCacheAtomic, readJsonCache } from "./build-cache.ts";
import { createCorePrimitiveResolver } from "./contracts.ts";
import { dedupeDiagnostics, type Diagnostic, type Range } from "./diagnostics.ts";
import { emitCheckedCastCall } from "./emit-c-types.ts";
import {
  extractExactFloatLit,
  type IrEnsures,
  type IrExpr,
  type IrFn,
  type IrLayer,
  type IrLoopInvariant,
  type IrModule,
  type IrPos,
  type IrRange,
  type IrSliceOverlapGroup,
  type IrSlot,
  type IrSlotId,
  type IrStmt,
  type IrSwitchCase,
} from "./ir.ts";
import {
  collectDirectCalledFnNames,
  forEachIrStmtChild,
  someIrExpr,
  someIrExprInStmts,
  walkIrExpr,
  walkIrStmts,
} from "./ir-walk.ts";
import { lowerCheckedProgramToIr } from "./ir-lower.ts";
import { checkFilesWithStrict } from "./overlay.ts";
import { detectSolver, runSmtBatch, type SmtQuery, type SmtValue } from "./smt.ts";
import { getFunctionDeclLayer, type StrictCheckResult } from "./strict-context.ts";
import { BOOL_T, isFloatNum, unwrapBorrow, type NumType, type StrictType } from "./strict-types.ts";
import { collectLocalTsGraph } from "./test-runner.ts";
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

const PROVE_VERSION = "triad-ir-v3";
const DEFAULT_CACHE_DIR = ".triad-cache";
const MAX_U32 = 4294967295n;

export type ObligationKind = "T001" | "T002" | "T003" | "T004" | "T005" | "T007" | "T009" | "T010";
export type ObligationStatus = "proved" | "failed" | "unknown" | "timeout";

export interface TrapSite {
  readonly code: string;
  readonly line: number;
  readonly col: number;
}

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

export interface ProvedIrChecks {
  /** Per-IrFn (`fn.name`) set of IR node path keys whose obligations were all proved. */
  readonly provedPathsByFn: ReadonlyMap<string, ReadonlySet<string>>;
  /** Per-IrFn (`fn.name`) set of signed `rem`/`%` node path keys proved safe against `(MIN, -1)`. */
  readonly noMinDivRemPathsByFn: ReadonlyMap<string, ReadonlySet<string>>;
  /** IrFn names (`fn.name`) of completely private (`!externallyCallable`) callees whose `requires` were proved at all callers. */
  readonly provedPrivateRequires: ReadonlySet<string>;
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

interface IntBound {
  readonly lo: bigint;
  readonly hi: bigint;
  readonly signed: boolean;
  readonly bits: number;
}

const INT_BOUNDS: Readonly<Partial<Record<NumType, IntBound>>> = {
  i8: { lo: -128n, hi: 127n, signed: true, bits: 8 },
  i16: { lo: -32768n, hi: 32767n, signed: true, bits: 16 },
  i32: { lo: -2147483648n, hi: 2147483647n, signed: true, bits: 32 },
  i64: { lo: -9223372036854775808n, hi: 9223372036854775807n, signed: true, bits: 64 },
  u8: { lo: 0n, hi: 255n, signed: false, bits: 8 },
  u16: { lo: 0n, hi: 65535n, signed: false, bits: 16 },
  u32: { lo: 0n, hi: 4294967295n, signed: false, bits: 32 },
  u64: { lo: 0n, hi: 18446744073709551615n, signed: false, bits: 64 },
  usize: { lo: 0n, hi: 4294967295n, signed: false, bits: 32 },
};

function intBoundOf(ty: StrictType): IntBound | undefined {
  const u = unwrapBorrow(ty);
  return u.k === "num" ? INT_BOUNDS[u.name] : undefined;
}

function isIntType(ty: StrictType): boolean {
  return intBoundOf(ty) !== undefined;
}

function isContainerType(ty: StrictType): boolean {
  const u = unwrapBorrow(ty);
  return u.k === "slice" || u.k === "vec" || u.k === "arenaBuf" || u.k === "pool";
}

function isStrTagType(ty: StrictType): boolean {
  const u = unwrapBorrow(ty);
  return u.k === "strLit" || u.k === "strLitUnion";
}

function smtInt(v: bigint): string {
  return v < 0n ? `(- ${-v})` : `${v}`;
}

function inBounds(term: string, lo: bigint, hi: bigint): string {
  return `(and (>= ${term} ${smtInt(lo)}) (<= ${term} ${smtInt(hi)}))`;
}

function truncDivSmt(l: string, r: string, signed: boolean, rConst?: bigint): string {
  if (!signed) {
    const rTerm = rConst !== undefined && rConst > 0n ? smtInt(rConst) : r;
    return `(div ${l} ${rTerm})`;
  }
  if (rConst !== undefined && rConst !== 0n) {
    if (rConst > 0n) {
      return `(ite (>= ${l} 0) (div ${l} ${rConst}) (- (div (- ${l}) ${rConst})))`;
    }
    const pos = -rConst;
    return `(ite (>= ${l} 0) (- (div ${l} ${pos})) (div (- ${l}) ${pos}))`;
  }
  return `(ite (>= ${l} 0) (ite (> ${r} 0) (div ${l} ${r}) (- (div ${l} (- ${r})))) (ite (> ${r} 0) (- (div (- ${l}) ${r})) (div (- ${l}) (- ${r}))))`;
}

function truncRemSmt(l: string, r: string, signed: boolean, rConst?: bigint): string {
  const rTerm = rConst !== undefined && rConst !== 0n && (signed || rConst > 0n) ? smtInt(rConst) : r;
  return `(- ${l} (* ${rTerm} ${truncDivSmt(l, r, signed, rConst)}))`;
}

function rangeFromPos(pos: IrPos, range?: IrRange): Range {
  return range
    ? { start: { line: range.start.line, col: range.start.col }, end: { line: range.end.line, col: range.end.col } }
    : { start: { line: pos.line, col: pos.col }, end: { line: pos.line, col: pos.col } };
}

function isCastFallible(fromTy: StrictType, to: NumType): boolean {
  const fromNum: NumType = fromTy.k === "num" ? fromTy.name : to;
  return emitCheckedCastCall(fromNum, to, "0", 0, 0).fallible;
}

function wrapBigIntToBound(v: bigint, b: IntBound): bigint {
  const mod = 1n << BigInt(b.bits);
  const u = ((v % mod) + mod) % mod;
  if (!b.signed) return u;
  const half = 1n << BigInt(b.bits - 1);
  return u >= half ? u - mod : u;
}

interface LeadingRequiresInfo {
  readonly reqs: readonly { readonly stmt: Extract<IrStmt, { readonly k: "requires" }>; readonly index: number }[];
  readonly reqIndices: ReadonlySet<number>;
  readonly lastReq: number;
}

function collectLeadingRequires(fn: IrFn): LeadingRequiresInfo {
  const reqs: { readonly stmt: Extract<IrStmt, { readonly k: "requires" }>; readonly index: number }[] = [];
  const reqIndices = new Set<number>();
  let lastReq = -1;
  for (let k = 0; k < fn.body.length; k++) {
    const s = fn.body[k]!;
    if (s.k === "requires") {
      lastReq = k;
      reqs.push({ stmt: s, index: k });
      reqIndices.add(k);
    } else if ("fromContract" in s && s.fromContract === true) {
      continue;
    } else if (
      ("range" in s && s.range !== undefined) ||
      s.k === "return" ||
      s.k === "break" ||
      s.k === "continue" ||
      s.k === "while" ||
      s.k === "doWhile" ||
      s.k === "for" ||
      s.k === "switch"
    ) {
      break;
    }
  }
  return { reqs, reqIndices, lastReq };
}

// ---- RT trap-site extraction & contract trap scanning directly from IR (D9: owned by `prove.ts`)

function createRtTrapWalker(
  provedKeys: ReadonlySet<string>,
  onSite: (site: TrapSite) => void,
  opts?: {
    readonly onOpaqueInContract?: () => void;
    readonly trapFreeFns?: ReadonlySet<string>;
    readonly alwaysWalkClearedContracts?: boolean;
    readonly leadingReq?: { readonly indices: ReadonlySet<number>; readonly cleared: boolean };
  },
) {
  const add = (code: string, pos: IrPos, pathKey: string): void => {
    if (provedKeys.has(`${code}@${pathKey}`)) return;
    onSite({ code, line: pos.line, col: pos.col });
  };

  const walkExpr = (e: IrExpr, p: string): void => {
    switch (e.k) {
      case "un":
        walkExpr(e.expr, `${p}.e`);
        if (e.op === "-" && e.checked && intBoundOf(e.ty)?.signed) add("T001", e.pos, p);
        return;
      case "bin":
        walkExpr(e.left, `${p}.l`);
        walkExpr(e.right, `${p}.r`);
        if (e.checked) {
          const b = intBoundOf(e.left.ty);
          if (b) {
            if (e.op === "+" || e.op === "-" || e.op === "*") add("T001", e.pos, p);
            else if (e.op === "divTrunc" || e.op === "/") {
              add("T007", e.pos, p);
              if (b.signed) add("T001", e.pos, p);
            } else if (e.op === "rem" || e.op === "%") add("T007", e.pos, p);
            else if (e.op === "<<" || e.op === ">>" || e.op === ">>>") add("T009", e.pos, p);
          }
        }
        return;
      case "cast":
        walkExpr(e.expr, `${p}.e`);
        if (e.checked && isCastFallible(e.from, e.to)) add("T003", e.pos, p);
        return;
      case "math":
        e.args.forEach((a, i) => walkExpr(a, `${p}.a.${i}`));
        return;
      case "cond":
        walkExpr(e.cond, `${p}.c`);
        walkExpr(e.then, `${p}.t`);
        walkExpr(e.else, `${p}.f`);
        return;
      case "recordLit":
      case "ownedStructCreate":
      case "cStructLit":
        e.fields.forEach((f, i) => walkExpr(f.value, `${p}.f.${i}`));
        if (e.k === "ownedStructCreate") add("T006", e.pos, p);
        return;
      case "fieldGet":
        walkExpr(e.target, `${p}.t`);
        if (unwrapBorrow(e.target.ty).k === "cstruct" && e.ty.k === "num" && e.ty.name === "usize" && e.pos) {
          add("T003", e.pos, p);
        }
        return;
      case "optionSome":
      case "resultOk":
        walkExpr(e.value, `${p}.v`);
        return;
      case "resultErr":
        walkExpr(e.error, `${p}.e`);
        return;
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
      case "cHandleGet":
        walkExpr(e.target, `${p}.t`);
        return;
      case "vecCreate":
      case "poolCreate":
      case "ringCreate":
        walkExpr(e.cap, `${p}.cap`);
        add(e.k === "ringCreate" ? "T014" : "T006", e.pos, p);
        return;
      case "vecFilled":
        walkExpr(e.len, `${p}.len`);
        walkExpr(e.value, `${p}.v`);
        add("T006", e.pos, p);
        return;
      case "vecTryPush":
      case "ringPush":
        walkExpr(e.target, `${p}.t`);
        walkExpr(e.value, `${p}.v`);
        return;
      case "vecSwapRemove":
      case "sliceGet":
        walkExpr(e.target, `${p}.t`);
        walkExpr(e.index, `${p}.i`);
        if (e.checked) add("T002", e.pos, p);
        return;
      case "borrowSlice":
        walkExpr(e.target, `${p}.t`);
        walkExpr(e.start, `${p}.s`);
        walkExpr(e.end, `${p}.e`);
        if (e.checked) add("T002", e.pos, p);
        return;
      case "poolInsert":
        walkExpr(e.target, `${p}.t`);
        walkExpr(e.value, `${p}.v`);
        add("T006", e.pos, p);
        return;
      case "poolGet":
      case "poolRemove":
      case "poolNextHandle":
        walkExpr(e.target, `${p}.t`);
        walkExpr(e.handle, `${p}.h`);
        add("T011", e.pos, p);
        return;
      case "poolHas":
        walkExpr(e.target, `${p}.t`);
        walkExpr(e.handle, `${p}.h`);
        return;
      case "arenaCreate":
        walkExpr(e.bytes, `${p}.b`);
        add("T006", e.pos, p);
        return;
      case "arenaAlloc":
        walkExpr(e.target, `${p}.t`);
        walkExpr(e.len, `${p}.len`);
        walkExpr(e.init, `${p}.init`);
        return;
      case "arenaView":
        walkExpr(e.target, `${p}.t`);
        walkExpr(e.buf, `${p}.buf`);
        add("T012", e.pos, p);
        return;
      case "call":
        e.args.forEach((a, i) => walkExpr(a.expr, `${p}.a.${i}`));
        if (e.sliceOverlapGroups) {
          for (const g of e.sliceOverlapGroups) {
            for (let j = 1; j < g.length; j++) {
              if (g.slice(0, j).some((w) => w.mut || g[j]!.mut)) {
                onSite({ code: "T013", line: g[j]!.pos.line, col: g[j]!.pos.col });
              }
            }
          }
        }
        if (opts?.trapFreeFns && !opts.trapFreeFns.has(e.fn)) {
          opts.onOpaqueInContract?.();
        }
        return;
      case "cConst":
        if (e.ty.k === "num" && e.ty.name === "usize") add("T003", e.pos, p);
        return;
      case "cCall":
        e.args.forEach((a, i) => walkExpr(a, `${p}.a.${i}`));
        if (e.ty.k === "num" && e.ty.name === "usize") add("T003", e.pos, p);
        opts?.onOpaqueInContract?.();
        return;
      case "ptrBox":
        walkExpr(e.value, `${p}.v`);
        add("T006", e.pos, p);
        return;
      case "ptrRead":
      case "ptrBorrow":
      case "ptrUnbox":
        walkExpr(e.target, `${p}.t`);
        add("T015", e.pos, p);
        return;
      case "ptrOffset":
        walkExpr(e.target, `${p}.t`);
        walkExpr(e.count, `${p}.c`);
        add("T015", e.pos, p);
        return;
      case "ptrSlice":
        walkExpr(e.target, `${p}.t`);
        walkExpr(e.len, `${p}.len`);
        add("T015", e.pos, p);
        return;
      case "cHandleCreate":
        walkExpr(e.ptr, `${p}.p`);
        return;
      case "panic":
        add("T006", e.pos, p);
        return;
      default:
        return;
    }
  };

  const walkInvs = (invs: readonly IrLoopInvariant[] | undefined, loopPath: string): void => {
    if (!invs) return;
    invs.forEach((inv, ii) => {
      const ip = `${loopPath}.inv.${ii}`;
      if (inv.checked === false) return;
      const cleared = provedKeys.has(`T010@${ip}`);
      if (!cleared || opts?.alwaysWalkClearedContracts) {
        if (inv.pre) walkStmts(inv.pre, `${ip}.pre`);
        walkExpr(inv.cond, `${ip}.c`);
      }
      if (!cleared) add("T010", inv.pos, ip);
    });
  };

  const walkStmts = (stmts: readonly IrStmt[], prefix: string): void => {
    stmts.forEach((s, i) => {
      const p = `${prefix}.${i}`;
      switch (s.k) {
        case "let":
          if (s.init) walkExpr(s.init, `${p}.init`);
          break;
        case "assign":
          walkExpr(s.value, `${p}.v`);
          break;
        case "fieldAssign":
        case "vecPush":
        case "sliceFill":
        case "ptrWrite":
          walkExpr(s.target, `${p}.t`);
          walkExpr(s.value, `${p}.v`);
          if (s.k === "vecPush") add("T006", s.pos, p);
          else if (s.k === "ptrWrite") add("T015", s.pos, p);
          break;
        case "expr":
          walkExpr(s.expr, `${p}.x`);
          break;
        case "vecReserve":
          walkExpr(s.target, `${p}.t`);
          walkExpr(s.minCap, `${p}.m`);
          add("T006", s.pos, p);
          break;
        case "vecExtendFromSlice":
          walkExpr(s.target, `${p}.t`);
          walkExpr(s.src, `${p}.s`);
          add("T006", s.pos, p);
          break;
        case "sliceCopyFrom":
          walkExpr(s.target, `${p}.t`);
          walkExpr(s.src, `${p}.s`);
          if (s.checked !== false) add("T002", s.pos, p);
          // T013 overlap check always stays in sliceCopyFrom even when T002 length match is proved.
          onSite({ code: "T013", line: s.pos.line, col: s.pos.col });
          break;
        case "vecClear":
        case "poolClear":
        case "arenaReset":
        case "dropField":
          walkExpr(s.target, `${p}.t`);
          break;
        case "sliceSet":
          walkExpr(s.target, `${p}.t`);
          walkExpr(s.index, `${p}.i`);
          walkExpr(s.value, `${p}.v`);
          if (s.checked) add("T002", s.pos, p);
          break;
        case "poolSet":
          walkExpr(s.target, `${p}.t`);
          walkExpr(s.handle, `${p}.h`);
          walkExpr(s.value, `${p}.v`);
          add("T011", s.pos, p);
          break;
        case "arenaRewind":
          walkExpr(s.target, `${p}.t`);
          walkExpr(s.mark, `${p}.m`);
          add("T012", s.pos, p);
          break;
        case "resourceInit":
          walkExpr(s.value, `${p}.v`);
          if (s.ctx) walkExpr(s.ctx, `${p}.c`);
          break;
        case "resourceDrop":
          if (opts?.trapFreeFns && !opts.trapFreeFns.has(s.cleanupFn)) {
            opts.onOpaqueInContract?.();
          }
          break;
        case "requires": {
          const isLeadingReq =
            opts?.leadingReq !== undefined && prefix === "s" && opts.leadingReq.indices.has(i);
          const cleared = opts?.leadingReq?.cleared === true && isLeadingReq;
          if (s.checked !== false) {
            if (!cleared || opts?.alwaysWalkClearedContracts) {
              walkExpr(s.cond, `${p}.c`);
            }
            if (!cleared) onSite({ code: "T004", line: s.pos.line, col: s.pos.col });
          }
          break;
        }
        case "if":
          walkExpr(s.cond, `${p}.c`);
          walkStmts(s.then, `${p}.t`);
          if (s.else) walkStmts(s.else, `${p}.e`);
          break;
        case "while":
          walkInvs(s.invariants, p);
          walkExpr(s.cond, `${p}.c`);
          walkStmts(s.body, `${p}.b`);
          break;
        case "doWhile":
          walkInvs(s.invariants, p);
          walkStmts(s.body, `${p}.b`);
          if (s.condPre) walkStmts(s.condPre, `${p}.cp`);
          walkExpr(s.cond, `${p}.c`);
          break;
        case "for":
          if (s.init) walkStmts(s.init, `${p}.i`);
          walkInvs(s.invariants, p);
          if (s.cond) walkExpr(s.cond, `${p}.c`);
          if (s.step) walkStmts(s.step, `${p}.u`);
          walkStmts(s.body, `${p}.b`);
          break;
        case "switch":
          walkExpr(s.disc, `${p}.d`);
          s.cases.forEach((c, ci) => {
            c.values.forEach((v, vi) => walkExpr(v, `${p}.cv.${ci}.${vi}`));
            walkStmts(c.body, `${p}.c.${ci}`);
          });
          break;
        case "return":
          if (s.value) walkExpr(s.value, `${p}.v`);
          break;
        default:
          break;
      }
    });
  };

  return { walkExpr, walkStmts, walkInvs };
}

function subtreeHasNonEliminatedTrap(
  kind: "expr" | "stmts" | "inv",
  node: IrExpr | readonly IrStmt[] | IrLoopInvariant,
  path: string,
  provedKeys: ReadonlySet<string>,
  trapFreeFns?: ReadonlySet<string>,
): boolean {
  let hasTrap = false;
  const walker = createRtTrapWalker(
    provedKeys,
    () => {
      hasTrap = true;
    },
    {
      onOpaqueInContract: () => {
        hasTrap = true;
      },
      ...(trapFreeFns ? { trapFreeFns } : {}),
    },
  );
  if (kind === "expr") {
    walker.walkExpr(node as IrExpr, path);
  } else if (kind === "stmts") {
    walker.walkStmts(node as readonly IrStmt[], path);
  } else {
    const inv = node as IrLoopInvariant;
    if (inv.pre) walker.walkStmts(inv.pre, `${path}.pre`);
    walker.walkExpr(inv.cond, `${path}.c`);
  }
  return hasTrap;
}

/** Extracts all remaining runtime trap sites of an `IrFn` after filtering out proved path keys. */
export function extractRtTrapSites(
  fn: IrFn,
  provedKeys: ReadonlySet<string>,
  privateRequiresProved = false,
): TrapSite[] {
  const sites: TrapSite[] = [];
  const leadingReqIndices = collectLeadingRequires(fn).reqIndices;
  const walker = createRtTrapWalker(provedKeys, (site) => sites.push(site), {
    alwaysWalkClearedContracts: true,
    leadingReq: { indices: leadingReqIndices, cleared: privateRequiresProved },
  });

  fn.ensures.forEach((ens, ei) => {
    const ep = `ens.${ei}`;
    if (ens.checked === false) return;
    walker.walkStmts(ens.body, `${ep}.b`);
    if (!provedKeys.has(`T005@${ep}`)) {
      sites.push({ code: "T005", line: ens.pos.line, col: ens.pos.col });
    }
  });
  walker.walkStmts(fn.body, "s");
  return sites;
}

// ---- `--release` IR check elimination pass

/** Applies proved SMT check results onto a cloned `IrModule`, flipping proved nodes to `checked: false`. */
export function applyProvedChecksToIr(
  ir: IrModule,
  proved: ProvedIrChecks,
): { readonly ir: IrModule; readonly eliminated: number } {
  let eliminated = 0;

  const rewriteFn = (fn: IrFn): IrFn => {
    const provedPaths = proved.provedPathsByFn.get(fn.name);
    const noMinDivRemPaths = proved.noMinDivRemPathsByFn.get(fn.name);
    const stripPrivateRequires =
      !fn.externallyCallable && proved.provedPrivateRequires.has(fn.name);
    if (
      (!provedPaths || provedPaths.size === 0) &&
      (!noMinDivRemPaths || noMinDivRemPaths.size === 0) &&
      !stripPrivateRequires
    ) {
      return fn;
    }

    const isProved = (p: string): boolean => provedPaths?.has(p) === true;
    const leadingReqIndices = collectLeadingRequires(fn).reqIndices;

    const rwExpr = (e: IrExpr, p: string): IrExpr => {
      switch (e.k) {
        case "un": {
          const expr = rwExpr(e.expr, `${p}.e`);
          const canDrop = e.checked && e.op === "-" && isProved(p);
          if (canDrop) eliminated++;
          return expr === e.expr && !canDrop ? e : { ...e, expr, checked: canDrop ? false : e.checked };
        }
        case "bin": {
          const left = rwExpr(e.left, `${p}.l`);
          const right = rwExpr(e.right, `${p}.r`);
          const canDrop = e.checked && isProved(p);
          if (canDrop) eliminated++;
          const noMin =
            (e.op === "rem" || e.op === "%") &&
            intBoundOf(e.left.ty)?.signed === true &&
            noMinDivRemPaths?.has(p) === true;
          if (left === e.left && right === e.right && !canDrop && !noMin) return e;
          return {
            ...e,
            left,
            right,
            checked: canDrop ? false : e.checked,
            ...(noMin ? { noMinDivOverflow: true } : {}),
          };
        }
        case "cast": {
          const expr = rwExpr(e.expr, `${p}.e`);
          const fromIsFloat = e.from.k === "num" && isFloatNum(e.from.name);
          const exactIntFloatLit = fromIsFloat && extractExactFloatLit(e.expr, e.from)?.kind === "int";
          const canDrop =
            e.checked && (!fromIsFloat || exactIntFloatLit) && isCastFallible(e.from, e.to) && isProved(p);
          if (canDrop) eliminated++;
          return expr === e.expr && !canDrop ? e : { ...e, expr, checked: canDrop ? false : e.checked };
        }
        case "math": {
          const args = e.args.map((a, i) => rwExpr(a, `${p}.a.${i}`));
          return { ...e, args };
        }
        case "cond":
          return {
            ...e,
            cond: rwExpr(e.cond, `${p}.c`),
            then: rwExpr(e.then, `${p}.t`),
            else: rwExpr(e.else, `${p}.f`),
          };
        case "recordLit":
        case "ownedStructCreate":
          return { ...e, fields: e.fields.map((f, i) => ({ ...f, value: rwExpr(f.value, `${p}.f.${i}`) })) };
        case "cStructLit":
          return { ...e, fields: e.fields.map((f, i) => ({ ...f, value: rwExpr(f.value, `${p}.f.${i}`) })) };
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
          return { ...e, target: rwExpr(e.target, `${p}.t`) };
        case "optionSome":
        case "resultOk":
        case "ptrBox":
          return { ...e, value: rwExpr(e.value, `${p}.v`) };
        case "resultErr":
          return { ...e, error: rwExpr(e.error, `${p}.e`) };
        case "vecCreate":
        case "poolCreate":
        case "ringCreate":
          return { ...e, cap: rwExpr(e.cap, `${p}.cap`) };
        case "vecFilled":
          return { ...e, len: rwExpr(e.len, `${p}.len`), value: rwExpr(e.value, `${p}.v`) };
        case "vecTryPush":
        case "ringPush":
        case "poolInsert":
          return { ...e, target: rwExpr(e.target, `${p}.t`), value: rwExpr(e.value, `${p}.v`) };
        case "vecSwapRemove": {
          const target = rwExpr(e.target, `${p}.t`);
          const index = rwExpr(e.index, `${p}.i`);
          const canDrop = e.checked && isProved(p);
          if (canDrop) eliminated++;
          return { ...e, target, index, checked: canDrop ? false : e.checked };
        }
        case "sliceGet": {
          const target = rwExpr(e.target, `${p}.t`);
          const index = rwExpr(e.index, `${p}.i`);
          const canDrop = e.checked && isProved(p);
          if (canDrop) eliminated++;
          return { ...e, target, index, checked: canDrop ? false : e.checked };
        }
        case "borrowSlice": {
          const target = rwExpr(e.target, `${p}.t`);
          const start = rwExpr(e.start, `${p}.s`);
          const end = rwExpr(e.end, `${p}.e`);
          const canDrop = e.checked && isProved(p);
          if (canDrop) eliminated++;
          return { ...e, target, start, end, checked: canDrop ? false : e.checked };
        }
        case "poolGet":
        case "poolRemove":
        case "poolHas":
        case "poolNextHandle":
          return { ...e, target: rwExpr(e.target, `${p}.t`), handle: rwExpr(e.handle, `${p}.h`) };
        case "arenaCreate":
          return { ...e, bytes: rwExpr(e.bytes, `${p}.b`) };
        case "arenaAlloc":
          return {
            ...e,
            target: rwExpr(e.target, `${p}.t`),
            len: rwExpr(e.len, `${p}.len`),
            init: rwExpr(e.init, `${p}.init`),
          };
        case "arenaView":
          return { ...e, target: rwExpr(e.target, `${p}.t`), buf: rwExpr(e.buf, `${p}.buf`) };
        case "call":
          return { ...e, args: e.args.map((a, i) => ({ ...a, expr: rwExpr(a.expr, `${p}.a.${i}`) })) };
        case "cCall":
          return { ...e, args: e.args.map((a, i) => rwExpr(a, `${p}.a.${i}`)) };
        case "ptrOffset":
          return { ...e, target: rwExpr(e.target, `${p}.t`), count: rwExpr(e.count, `${p}.c`) };
        case "ptrSlice":
          return { ...e, target: rwExpr(e.target, `${p}.t`), len: rwExpr(e.len, `${p}.len`) };
        case "cHandleCreate":
          return { ...e, ptr: rwExpr(e.ptr, `${p}.p`) };
        default:
          return e;
      }
    };

    const rwInvs = (
      invs: readonly IrLoopInvariant[] | undefined,
      loopPath: string,
    ): readonly IrLoopInvariant[] | undefined => {
      if (!invs) return undefined;
      return invs.map((inv, ii) => {
        const ip = `${loopPath}.inv.${ii}`;
        const canDrop = inv.checked !== false && isProved(ip);
        if (canDrop) {
          eliminated++;
          return { ...inv, checked: false };
        }
        return {
          ...inv,
          ...(inv.pre ? { pre: rwStmts(inv.pre, `${ip}.pre`) } : {}),
          cond: rwExpr(inv.cond, `${ip}.c`),
          checked: inv.checked ?? true,
        };
      });
    };

    const rwStmts = (stmts: readonly IrStmt[], prefix: string): readonly IrStmt[] =>
      stmts.map((s, i) => {
        const p = `${prefix}.${i}`;
        switch (s.k) {
          case "let":
            return s.init ? { ...s, init: rwExpr(s.init, `${p}.init`) } : s;
          case "assign":
            return { ...s, value: rwExpr(s.value, `${p}.v`) };
          case "fieldAssign":
          case "vecPush":
          case "sliceFill":
          case "ptrWrite":
            return { ...s, target: rwExpr(s.target, `${p}.t`), value: rwExpr(s.value, `${p}.v`) };
          case "expr":
            return { ...s, expr: rwExpr(s.expr, `${p}.x`) };
          case "vecReserve":
            return { ...s, target: rwExpr(s.target, `${p}.t`), minCap: rwExpr(s.minCap, `${p}.m`) };
          case "vecExtendFromSlice":
            return { ...s, target: rwExpr(s.target, `${p}.t`), src: rwExpr(s.src, `${p}.s`) };
          case "vecClear":
          case "poolClear":
          case "arenaReset":
          case "dropField":
            return { ...s, target: rwExpr(s.target, `${p}.t`) };
          case "sliceSet": {
            const target = rwExpr(s.target, `${p}.t`);
            const index = rwExpr(s.index, `${p}.i`);
            const value = rwExpr(s.value, `${p}.v`);
            const canDrop = s.checked && isProved(p);
            if (canDrop) eliminated++;
            return { ...s, target, index, value, checked: canDrop ? false : s.checked };
          }
          case "sliceCopyFrom": {
            const target = rwExpr(s.target, `${p}.t`);
            const src = rwExpr(s.src, `${p}.s`);
            const canDrop = s.checked !== false && isProved(p);
            if (canDrop) eliminated++;
            return { ...s, target, src, checked: canDrop ? false : s.checked ?? true };
          }
          case "poolSet":
            return {
              ...s,
              target: rwExpr(s.target, `${p}.t`),
              handle: rwExpr(s.handle, `${p}.h`),
              value: rwExpr(s.value, `${p}.v`),
            };
          case "arenaRewind":
            return { ...s, target: rwExpr(s.target, `${p}.t`), mark: rwExpr(s.mark, `${p}.m`) };
          case "resourceInit":
            return {
              ...s,
              value: rwExpr(s.value, `${p}.v`),
              ...(s.ctx ? { ctx: rwExpr(s.ctx, `${p}.c`) } : {}),
            };
          case "requires": {
            const isLeadingReq = prefix === "s" && leadingReqIndices.has(i);
            const canDrop = stripPrivateRequires && isLeadingReq && s.checked !== false;
            if (canDrop) {
              eliminated++;
              return { ...s, checked: false };
            }
            return {
              ...s,
              cond: rwExpr(s.cond, `${p}.c`),
              checked: s.checked ?? true,
            };
          }
          case "if":
            return {
              ...s,
              cond: rwExpr(s.cond, `${p}.c`),
              then: rwStmts(s.then, `${p}.t`),
              ...(s.else ? { else: rwStmts(s.else, `${p}.e`) } : {}),
            };
          case "while": {
            const invariants = rwInvs(s.invariants, p);
            return {
              ...s,
              cond: rwExpr(s.cond, `${p}.c`),
              ...(invariants ? { invariants } : {}),
              body: rwStmts(s.body, `${p}.b`),
            };
          }
          case "doWhile": {
            const invariants = rwInvs(s.invariants, p);
            return {
              ...s,
              body: rwStmts(s.body, `${p}.b`),
              ...(s.condPre ? { condPre: rwStmts(s.condPre, `${p}.cp`) } : {}),
              cond: rwExpr(s.cond, `${p}.c`),
              ...(invariants ? { invariants } : {}),
            };
          }
          case "for": {
            const invariants = rwInvs(s.invariants, p);
            return {
              ...s,
              ...(s.init ? { init: rwStmts(s.init, `${p}.i`) } : {}),
              ...(s.cond ? { cond: rwExpr(s.cond, `${p}.c`) } : {}),
              ...(s.step ? { step: rwStmts(s.step, `${p}.u`) } : {}),
              ...(invariants ? { invariants } : {}),
              body: rwStmts(s.body, `${p}.b`),
            };
          }
          case "switch":
            return {
              ...s,
              disc: rwExpr(s.disc, `${p}.d`),
              cases: s.cases.map(
                (c, ci): IrSwitchCase => ({
                  ...c,
                  values: c.values.map((v, vi) => rwExpr(v, `${p}.cv.${ci}.${vi}`)),
                  body: rwStmts(c.body, `${p}.c.${ci}`),
                }),
              ),
            };
          case "return":
            return s.value ? { ...s, value: rwExpr(s.value, `${p}.v`) } : s;
          default:
            return s;
        }
      });

    const ensures: IrEnsures[] = fn.ensures.map((ens, ei) => {
      const ep = `ens.${ei}`;
      const canDrop = ens.checked !== false && isProved(ep);
      if (canDrop) {
        eliminated++;
        return { ...ens, checked: false };
      }
      return {
        ...ens,
        body: rwStmts(ens.body, `${ep}.b`),
        checked: ens.checked ?? true,
      };
    });

    const body = rwStmts(fn.body, "s");
    return { ...fn, ensures, body };
  };

  return {
    ir: { ...ir, fns: ir.fns.map(rewriteFn) },
    eliminated,
  };
}

// ---- Symbolic execution engine on Typed IR

interface SymState {
  terminated: boolean;
  env: Map<string, string>;
  /** Keys whose binding is over-approximated due to unmodeled ops (floats, sliceGet values, bitwise, call returns, etc.). */
  inexact: Set<string>;
  /** Keys whose binding is over-approximated solely due to loop havoc (demotes non-T010 `sat` -> `unknown`, keeps T010 inductive checks `failed`). */
  havoced: Set<string>;
  assumptions: string[];
  modelVars: Map<string, string>;
  /** False once control flow / `requires` on this path depends on an over-approximated (inexact) condition. */
  pathExact: boolean;
  /** True once control flow / `requires` on this path depends on a loop-havoced value. */
  pathHavoced: boolean;
}

function cloneState(s: SymState): SymState {
  return {
    terminated: s.terminated,
    env: new Map(s.env),
    inexact: new Set(s.inexact),
    havoced: new Set(s.havoced),
    assumptions: [...s.assumptions],
    modelVars: new Map(s.modelVars),
    pathExact: s.pathExact,
    pathHavoced: s.pathHavoced,
  };
}

interface TermVal {
  readonly smt: string;
  readonly exact: boolean;
  readonly havoced?: boolean;
  readonly constVal?: bigint;
  readonly containerLen?: string;
  readonly containerLenExact?: boolean;
  readonly containerLenHavoced?: boolean;
  readonly optSome?: string;
  readonly optSomeExact?: boolean;
  readonly optSomeHavoced?: boolean;
  readonly optVal?: TermVal;
  readonly resOk?: string;
  readonly resOkExact?: boolean;
  readonly resOkHavoced?: boolean;
  readonly resOkVal?: TermVal;
  readonly resErrVal?: TermVal;
  readonly tag?: string;
  readonly tagExact?: boolean;
  readonly tagHavoced?: boolean;
  readonly fields?: ReadonlyMap<string, TermVal>;
}

interface PendingObligation {
  readonly kind: ObligationKind;
  readonly label: string;
  readonly pathKey: string;
  readonly range: Range;
  readonly goal: string;
  readonly assumptions: readonly string[];
  readonly modelVars: ReadonlyMap<string, string>;
  readonly exact: boolean;
  readonly calleeName?: string;
}

interface InternalNoMinDivQuery {
  readonly pathKey: string;
  readonly goal: string;
  readonly assumptions: readonly string[];
}

function placePathOf(e: IrExpr): string | undefined {
  switch (e.k) {
    case "var":
    case "move":
      return `s${e.slot}`;
    case "fieldGet": {
      const base = placePathOf(e.target);
      return base ? `${base}.${e.field}` : undefined;
    }
    case "optionUnwrap": {
      const base = placePathOf(e.target);
      return base ? `optv(${base})` : undefined;
    }
    case "resultUnwrapOk": {
      const base = placePathOf(e.target);
      return base ? `ok(${base})` : undefined;
    }
    case "resultUnwrapErr": {
      const base = placePathOf(e.target);
      return base ? `err(${base})` : undefined;
    }
    case "taggedFieldGet": {
      const base = placePathOf(e.target);
      return base ? `${base}@${e.tag}.${e.field}` : undefined;
    }
    default:
      return undefined;
  }
}

function isMutatingSliceArg(arg: { readonly mode: string; readonly asSlice: boolean; readonly expr: IrExpr }): boolean {
  if (arg.mode !== "mut") return false;
  if (arg.asSlice) return false;
  return unwrapBorrow(arg.expr.ty).k !== "slice";
}

function pathIsInside(p: string, m: string): boolean {
  return p === m || p.startsWith(`${m}.`) || p.startsWith(`${m}@`);
}

function envKeyMatchesPath(k: string, path: string): boolean {
  return (
    k === `val:${path}` ||
    k === `len:${path}` ||
    k === `opt:${path}` ||
    k === `res:${path}` ||
    k === `tag:${path}` ||
    k.includes(`:${path}.`) ||
    k.includes(`:${path}@`) ||
    k.includes(`(${path})`) ||
    k.includes(`(${path}.`) ||
    k.includes(`(${path}@`)
  );
}

const fnModPathsCache = new WeakMap<IrFn, ReadonlySet<string>>();

function collectModPathsFrom(stmts: readonly IrStmt[], extraExprs?: readonly IrExpr[]): Set<string> {
  const out = new Set<string>();
  const onExpr = (e: IrExpr): void => {
    switch (e.k) {
      case "vecPop":
      case "vecTryPush":
      case "vecSwapRemove":
      case "poolInsert":
      case "poolRemove": {
        const pp = placePathOf(e.target);
        if (pp) out.add(pp);
        return;
      }
      case "call":
        for (const a of e.args) {
          if (isMutatingSliceArg(a)) {
            const pp = placePathOf(a.expr);
            if (pp) out.add(pp);
          }
        }
        return;
    }
  };
  const onStmt = (s: IrStmt): void => {
    switch (s.k) {
      case "let":
      case "assign":
      case "resourceInit":
        out.add(`s${s.slot}`);
        return;
      case "fieldAssign": {
        const base = placePathOf(s.target);
        if (base) out.add(`${base}.${s.field}`);
        return;
      }
      case "vecPush":
      case "vecReserve":
      case "vecExtendFromSlice":
      case "vecClear":
      case "poolClear": {
        const pp = placePathOf(s.target);
        if (pp) out.add(pp);
        return;
      }
    }
  };
  walkIrStmts(stmts, onExpr, onStmt);
  if (extraExprs) {
    for (const ex of extraExprs) walkIrExpr(ex, onExpr);
  }
  return out;
}

function getFnModPaths(fn: IrFn): ReadonlySet<string> {
  let cached = fnModPathsCache.get(fn);
  if (!cached) {
    cached = collectModPathsFrom(fn.body);
    fnModPathsCache.set(fn, cached);
  }
  return cached;
}

function stmtsContainEarlyExit(stmts: readonly IrStmt[], inNestedBreakTarget = false): boolean {
  const isPanic = (e: IrExpr): boolean => e.k === "panic";
  for (const s of stmts) {
    if (s.k === "return") return true;
    if (s.k === "break") {
      if (!inNestedBreakTarget) return true;
      continue;
    }
    const childInNested =
      inNestedBreakTarget ||
      s.k === "switch" ||
      s.k === "while" ||
      s.k === "doWhile" ||
      s.k === "for";
    let found = false;
    forEachIrStmtChild(
      s,
      (e) => {
        if (!found && someIrExpr(e, isPanic)) found = true;
      },
      (sub) => {
        if (!found && stmtsContainEarlyExit(sub, childInNested)) found = true;
      },
      false,
    );
    if (found) return true;
  }
  return false;
}

function exprMentionsAnyModPath(e: IrExpr, modPaths: ReadonlySet<string>): boolean {
  const isPathMod = (p: string): boolean => {
    if (modPaths.has(p)) return true;
    for (const m of modPaths) {
      if (pathIsInside(p, m) || pathIsInside(m, p)) return true;
    }
    return false;
  };
  return someIrExpr(e, (x) => {
    const pp = placePathOf(x);
    if (pp && isPathMod(pp)) return true;
    return (x.k === "var" || x.k === "move") && isPathMod(`s${x.slot}`);
  });
}

class IrFnProver {
  readonly fn: IrFn;
  readonly fnByName: ReadonlyMap<string, IrFn>;
  readonly preamble: string[] = [];
  readonly obligations: PendingObligation[] = [];
  readonly internalNoMinDivQueries: InternalNoMinDivQuery[] = [];
  nonLinear = false;

  private vid = 0;
  private readonly slotById = new Map<IrSlotId, IrSlot>();
  private readonly tagIds = new Map<string, bigint>();
  private readonly keySort = new Map<string, "Int" | "Bool">();
  private readonly pathTypes = new Map<string, StrictType>();
  private readonly pathDisplay = new Map<string, string>();
  private loopDepth = 0;
  private jumpFrames: { breaks: SymState[]; continues?: SymState[] }[] = [];
  private ensuresReturns: { readonly st: SymState; readonly val: TermVal }[] | undefined;
  private contractContext: { readonly kind: "T004" | "T005" | "T010"; readonly label: string } | undefined;

  private async withContractContext<T>(
    ctx: { readonly kind: "T004" | "T005" | "T010"; readonly label: string } | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    const prev = this.contractContext;
    this.contractContext = ctx;
    try {
      return await run();
    } finally {
      this.contractContext = prev;
    }
  }

  constructor(fn: IrFn, fnByName: ReadonlyMap<string, IrFn>) {
    this.fn = fn;
    this.fnByName = fnByName;
    for (const s of fn.slots) this.slotById.set(s.id, s);
  }

  private tagId(s: string): bigint {
    let id = this.tagIds.get(s);
    if (id === undefined) {
      id = BigInt(this.tagIds.size + 1);
      this.tagIds.set(s, id);
    }
    return id;
  }

  private fresh(sort: "Int" | "Bool", hint: string, bounds?: readonly [bigint, bigint]): string {
    const clean = hint.replace(/[^a-zA-Z0-9_]/g, "_") || "v";
    const name = `${clean}_${++this.vid}`;
    this.preamble.push(`(declare-const ${name} ${sort})`);
    if (bounds && sort === "Int") {
      this.preamble.push(`(assert ${inBounds(name, bounds[0], bounds[1])})`);
    }
    return name;
  }

  private freshScalar(ty: StrictType, hint: string): string {
    const u = unwrapBorrow(ty);
    const b = intBoundOf(u);
    if (b) return this.fresh("Int", hint, [b.lo, b.hi]);
    if (u.k === "bool") return this.fresh("Bool", hint);
    if (u.k === "strLit") return smtInt(this.tagId(u.value));
    if (u.k === "strLitUnion") {
      const sym = this.fresh("Int", hint);
      const eqs = u.values.map((v) => `(= ${sym} ${smtInt(this.tagId(v))})`);
      if (eqs.length > 0) {
        this.preamble.push(`(assert ${eqs.length === 1 ? eqs[0]! : `(or ${eqs.join(" ")})`})`);
      }
      return sym;
    }
    return this.fresh("Int", hint);
  }

  private setEnv(
    st: SymState,
    key: string,
    sort: "Int" | "Bool",
    val: string,
    exact: boolean,
    havoced = false,
  ): void {
    this.keySort.set(key, sort);
    st.env.set(key, val);
    if (exact) st.inexact.delete(key);
    else st.inexact.add(key);
    if (havoced) st.havoced.add(key);
    else st.havoced.delete(key);
  }

  private clearPathKeys(st: SymState, path: string): void {
    for (const k of [...st.env.keys()]) {
      if (envKeyMatchesPath(k, path)) {
        st.env.delete(k);
        st.inexact.delete(k);
        st.havoced.delete(k);
      }
    }
  }

  private initPath(
    st: SymState,
    path: string,
    ty: StrictType,
    display: string,
    recordInModel: boolean,
    markHavoced = false,
  ): void {
    const u = unwrapBorrow(ty);
    this.pathTypes.set(path, u);
    this.pathDisplay.set(path, display);

    const b = intBoundOf(u);
    if (b) {
      const sym = this.fresh("Int", display, [b.lo, b.hi]);
      this.setEnv(st, `val:${path}`, "Int", sym, true, markHavoced);
      if (recordInModel && !st.modelVars.has(display)) st.modelVars.set(display, sym);
      return;
    }
    if (u.k === "bool") {
      const sym = this.fresh("Bool", display);
      this.setEnv(st, `val:${path}`, "Bool", sym, true, markHavoced);
      if (recordInModel && !st.modelVars.has(display)) st.modelVars.set(display, sym);
      return;
    }
    if (u.k === "strLit") {
      this.setEnv(st, `val:${path}`, "Int", smtInt(this.tagId(u.value)), true, false);
      return;
    }
    if (u.k === "strLitUnion") {
      const sym = this.freshScalar(u, display);
      this.setEnv(st, `val:${path}`, "Int", sym, true, markHavoced);
      return;
    }
    if (isContainerType(u)) {
      const sym = this.fresh("Int", `${display}_len`, [0n, MAX_U32]);
      this.setEnv(st, `len:${path}`, "Int", sym, true, markHavoced);
      if (recordInModel && !st.modelVars.has(`${display}.length`)) {
        st.modelVars.set(`${display}.length`, sym);
      }
      return;
    }
    if (u.k === "option") {
      const optSym = this.fresh("Bool", `${display}_isSome`);
      this.setEnv(st, `opt:${path}`, "Bool", optSym, true, markHavoced);
      if (recordInModel && !st.modelVars.has(`${display}.isSome`)) {
        st.modelVars.set(`${display}.isSome`, optSym);
      }
      this.initPath(st, `optv(${path})`, u.inner, display, recordInModel, markHavoced);
      return;
    }
    if (u.k === "result") {
      const okSym = this.fresh("Bool", `${display}_isOk`);
      this.setEnv(st, `res:${path}`, "Bool", okSym, true, markHavoced);
      if (recordInModel && !st.modelVars.has(`${display}.isOk`)) {
        st.modelVars.set(`${display}.isOk`, okSym);
      }
      this.initPath(st, `ok(${path})`, u.ok, `${display}_ok`, false, markHavoced);
      this.initPath(st, `err(${path})`, u.err, `${display}_err`, false, markHavoced);
      return;
    }
    if (u.k === "record") {
      for (const f of u.fields) {
        this.initPath(st, `${path}.${f.name}`, f.type, `${display}.${f.name}`, recordInModel, markHavoced);
      }
      return;
    }
    if (u.k === "taggedUnion") {
      const tagSym = this.fresh("Int", `${display}_kind`);
      const eqs = u.variants.map((v) => `(= ${tagSym} ${smtInt(this.tagId(v.tag))})`);
      if (eqs.length > 0) {
        this.preamble.push(`(assert ${eqs.length === 1 ? eqs[0]! : `(or ${eqs.join(" ")})`})`);
      }
      this.setEnv(st, `tag:${path}`, "Int", tagSym, true, markHavoced);
      for (const v of u.variants) {
        for (const f of v.fields) {
          if (f.name === "kind") continue;
          this.initPath(
            st,
            `${path}@${v.tag}.${f.name}`,
            f.type,
            `${display}.${f.name}`,
            false,
            markHavoced,
          );
        }
      }
      return;
    }
  }

  private bindPathFromVal(
    st: SymState,
    path: string,
    ty: StrictType,
    val: TermVal,
    display: string,
    recordInModel = false,
  ): void {
    const u = unwrapBorrow(ty);
    this.pathTypes.set(path, u);
    this.pathDisplay.set(path, display);

    if (intBoundOf(u) || isStrTagType(u)) {
      this.setEnv(st, `val:${path}`, "Int", val.smt, val.exact, Boolean(val.havoced));
      if (recordInModel && !st.modelVars.has(display) && val.exact && !val.havoced) {
        st.modelVars.set(display, val.smt);
      }
      return;
    }
    if (u.k === "bool") {
      this.setEnv(st, `val:${path}`, "Bool", val.smt, val.exact, Boolean(val.havoced));
      if (recordInModel && !st.modelVars.has(display) && val.exact && !val.havoced) {
        st.modelVars.set(display, val.smt);
      }
      return;
    }
    if (isContainerType(u)) {
      const len = val.containerLen ?? this.fresh("Int", `${display}_len`, [0n, MAX_U32]);
      const exact = val.containerLen !== undefined ? (val.containerLenExact ?? val.exact) : false;
      const hav = val.containerLen !== undefined ? Boolean(val.containerLenHavoced ?? val.havoced) : false;
      this.setEnv(st, `len:${path}`, "Int", len, exact, hav);
      return;
    }
    if (u.k === "option") {
      const optS = val.optSome ?? this.fresh("Bool", `${display}_isSome`);
      const optExact = val.optSome !== undefined ? (val.optSomeExact ?? val.exact) : false;
      const optHav = val.optSome !== undefined ? Boolean(val.optSomeHavoced ?? val.havoced) : false;
      this.setEnv(st, `opt:${path}`, "Bool", optS, optExact, optHav);
      if (val.optVal) {
        this.bindPathFromVal(st, `optv(${path})`, u.inner, val.optVal, display, false);
      } else {
        this.initPath(st, `optv(${path})`, u.inner, display, false, false);
        // When statically `none` (`optSome === "false"`), payload is unreachable so keep exact for clean branch joins.
        if (val.optSome !== "false") this.markPathInexact(st, `optv(${path})`);
      }
      return;
    }
    if (u.k === "result") {
      const resS = val.resOk ?? this.fresh("Bool", `${display}_isOk`);
      const resExact = val.resOk !== undefined ? (val.resOkExact ?? val.exact) : false;
      const resHav = val.resOk !== undefined ? Boolean(val.resOkHavoced ?? val.havoced) : false;
      this.setEnv(st, `res:${path}`, "Bool", resS, resExact, resHav);
      if (val.resOkVal) {
        this.bindPathFromVal(st, `ok(${path})`, u.ok, val.resOkVal, `${display}_ok`, false);
      } else {
        this.initPath(st, `ok(${path})`, u.ok, `${display}_ok`, false, false);
        if (val.resOk !== "false") this.markPathInexact(st, `ok(${path})`);
      }
      if (val.resErrVal) {
        this.bindPathFromVal(st, `err(${path})`, u.err, val.resErrVal, `${display}_err`, false);
      } else {
        this.initPath(st, `err(${path})`, u.err, `${display}_err`, false, false);
        if (val.resOk !== "true") this.markPathInexact(st, `err(${path})`);
      }
      return;
    }
    if (u.k === "record") {
      for (const f of u.fields) {
        const fv = val.fields?.get(f.name);
        if (fv) {
          this.bindPathFromVal(st, `${path}.${f.name}`, f.type, fv, `${display}.${f.name}`, false);
        } else {
          this.initPath(st, `${path}.${f.name}`, f.type, `${display}.${f.name}`, false, false);
          this.markPathInexact(st, `${path}.${f.name}`);
        }
      }
      return;
    }
    if (u.k === "taggedUnion") {
      const tagS = val.tag ?? this.freshScalar(u, `${display}_kind`);
      const tagExact = val.tag !== undefined ? (val.tagExact ?? val.exact) : false;
      const tagHav = val.tag !== undefined ? Boolean(val.tagHavoced ?? val.havoced) : false;
      this.setEnv(st, `tag:${path}`, "Int", tagS, tagExact, tagHav);
      const knownLiteralTag = val.tag !== undefined && /^\d+$/.test(val.tag) ? val.tag : undefined;
      for (const v of u.variants) {
        const unreachableVariant =
          knownLiteralTag !== undefined && knownLiteralTag !== smtInt(this.tagId(v.tag));
        for (const f of v.fields) {
          if (f.name === "kind") continue;
          const fv = val.fields?.get(`${v.tag}.${f.name}`) ?? val.fields?.get(f.name);
          if (fv) {
            this.bindPathFromVal(st, `${path}@${v.tag}.${f.name}`, f.type, fv, `${display}.${f.name}`, false);
          } else {
            this.initPath(st, `${path}@${v.tag}.${f.name}`, f.type, `${display}.${f.name}`, false, false);
            if (!unreachableVariant) this.markPathInexact(st, `${path}@${v.tag}.${f.name}`);
          }
        }
      }
      return;
    }
  }

  private markPathInexact(st: SymState, path: string): void {
    for (const k of st.env.keys()) {
      if (envKeyMatchesPath(k, path)) {
        st.inexact.add(k);
      }
    }
  }

  private readPathVal(st: Readonly<SymState>, path: string, ty: StrictType): TermVal {
    const u = unwrapBorrow(ty);
    if (intBoundOf(u) || isStrTagType(u) || u.k === "bool") {
      const key = `val:${path}`;
      const sym = st.env.get(key);
      if (sym !== undefined) {
        return { smt: sym, exact: !st.inexact.has(key), havoced: st.havoced.has(key) };
      }
      if (u.k === "strLit") return { smt: smtInt(this.tagId(u.value)), exact: true };
      return { smt: this.freshScalar(u, path), exact: false };
    }
    if (isContainerType(u)) {
      const key = `len:${path}`;
      const sym = st.env.get(key);
      if (sym !== undefined) {
        const exact = !st.inexact.has(key);
        const havoced = st.havoced.has(key);
        return {
          smt: sym,
          exact,
          havoced,
          containerLen: sym,
          containerLenExact: exact,
          containerLenHavoced: havoced,
        };
      }
      const freshLen = this.fresh("Int", `${path}_len`, [0n, MAX_U32]);
      return {
        smt: freshLen,
        exact: false,
        containerLen: freshLen,
        containerLenExact: false,
      };
    }
    if (u.k === "option") {
      const key = `opt:${path}`;
      const optSome = st.env.get(key);
      const optSomeExact = optSome !== undefined && !st.inexact.has(key);
      const optSomeHavoced = st.havoced.has(key);
      const optVal = this.readPathVal(st, `optv(${path})`, u.inner);
      return {
        smt: optVal.smt,
        exact: optSomeExact && optVal.exact,
        havoced: optSomeHavoced || Boolean(optVal.havoced),
        ...(optSome !== undefined ? { optSome, optSomeExact, optSomeHavoced } : {}),
        optVal,
      };
    }
    if (u.k === "result") {
      const key = `res:${path}`;
      const resOk = st.env.get(key);
      const resOkExact = resOk !== undefined && !st.inexact.has(key);
      const resOkHavoced = st.havoced.has(key);
      const resOkVal = this.readPathVal(st, `ok(${path})`, u.ok);
      const resErrVal = this.readPathVal(st, `err(${path})`, u.err);
      return {
        smt: resOkVal.smt,
        exact: resOkExact,
        havoced: resOkHavoced,
        ...(resOk !== undefined ? { resOk, resOkExact, resOkHavoced } : {}),
        resOkVal,
        resErrVal,
      };
    }
    if (u.k === "record") {
      const fields = new Map<string, TermVal>();
      let allExact = true;
      let anyHavoced = false;
      for (const f of u.fields) {
        const fv = this.readPathVal(st, `${path}.${f.name}`, f.type);
        fields.set(f.name, fv);
        if (!fv.exact) allExact = false;
        if (fv.havoced) anyHavoced = true;
      }
      return { smt: this.fresh("Int", "rec"), exact: allExact, havoced: anyHavoced, fields };
    }
    if (u.k === "taggedUnion") {
      const key = `tag:${path}`;
      const tag = st.env.get(key);
      const tagExact = tag !== undefined && !st.inexact.has(key);
      const tagHavoced = st.havoced.has(key);
      const fields = new Map<string, TermVal>();
      for (const v of u.variants) {
        for (const f of v.fields) {
          if (f.name === "kind") continue;
          fields.set(`${v.tag}.${f.name}`, this.readPathVal(st, `${path}@${v.tag}.${f.name}`, f.type));
        }
      }
      return {
        smt: tag ?? this.fresh("Int", "tag"),
        exact: tagExact,
        havoced: tagHavoced,
        ...(tag !== undefined ? { tag, tagExact, tagHavoced } : {}),
        fields,
      };
    }
    return { smt: this.freshScalar(u, path), exact: false };
  }

  private addObligation(
    kind: ObligationKind,
    label: string,
    pathKey: string,
    pos: IrPos,
    range: IrRange | undefined,
    st: SymState,
    goal: string,
    exact: boolean,
    havoced = false,
    calleeName?: string,
  ): void {
    // Only T010 (explicit loop invariant inductiveness) treats loop-havoced vars/paths as exact;
    // all other obligations demote inexact/loop-havoced `sat` to `unknown` to prevent false counterexamples.
    const effectiveExact = exact && st.pathExact && (kind === "T010" || (!havoced && !st.pathHavoced));
    this.obligations.push({
      kind,
      label,
      pathKey,
      range: rangeFromPos(pos, range),
      goal,
      assumptions: [...st.assumptions],
      modelVars: new Map(st.modelVars),
      exact: effectiveExact,
      ...(calleeName !== undefined ? { calleeName } : {}),
    });
  }

  private joinInto(
    target: SymState,
    thenSt: SymState,
    elseSt: SymState,
    condSmt: string,
    baseAssumpLen: number,
    condExact = true,
    condHavoced = false,
  ): void {
    const basePathExact = target.pathExact;
    const basePathHavoced = target.pathHavoced;
    if (thenSt.terminated && elseSt.terminated) {
      target.terminated = true;
      return;
    }
    if (thenSt.terminated) {
      target.env = elseSt.env;
      target.inexact = elseSt.inexact;
      target.havoced = elseSt.havoced;
      target.assumptions = elseSt.assumptions;
      target.pathExact = elseSt.pathExact;
      target.pathHavoced = elseSt.pathHavoced;
      return;
    }
    if (elseSt.terminated) {
      target.env = thenSt.env;
      target.inexact = thenSt.inexact;
      target.havoced = thenSt.havoced;
      target.assumptions = thenSt.assumptions;
      target.pathExact = thenSt.pathExact;
      target.pathHavoced = thenSt.pathHavoced;
      return;
    }
    const base = target.assumptions.slice(0, baseAssumpLen);
    const exT = thenSt.assumptions.slice(baseAssumpLen);
    const exF = elseSt.assumptions.slice(baseAssumpLen);
    const thenBranch = exT.length ? `(and ${condSmt} ${exT.join(" ")})` : condSmt;
    const elseBranch = exF.length ? `(and (not ${condSmt}) ${exF.join(" ")})` : `(not ${condSmt})`;
    const eqsT: string[] = [];
    const eqsF: string[] = [];
    const nextEnv = new Map<string, string>();
    const nextInexact = new Set<string>();
    const nextHavoced = new Set<string>();
    for (const [k, tv] of thenSt.env) {
      const ev = elseSt.env.get(k);
      if (ev === undefined) continue;
      if (thenSt.inexact.has(k) || elseSt.inexact.has(k)) nextInexact.add(k);
      if (thenSt.havoced.has(k) || elseSt.havoced.has(k)) nextHavoced.add(k);
      if (tv === ev) {
        nextEnv.set(k, tv);
        continue;
      }
      if (!condExact) nextInexact.add(k);
      if (condHavoced) nextHavoced.add(k);
      const sort = this.keySort.get(k);
      if (!sort) continue;
      const jv = this.fresh(sort, k.startsWith("len:") ? "jlen" : "j");
      nextEnv.set(k, jv);
      eqsT.push(`(= ${jv} ${tv})`);
      eqsF.push(`(= ${jv} ${ev})`);
    }
    target.env = nextEnv;
    target.inexact = nextInexact;
    target.havoced = nextHavoced;
    target.assumptions = [...base];
    target.pathExact = condExact
      ? thenSt.pathExact && elseSt.pathExact
      : basePathExact && exT.length <= 1 && exF.length <= 1;
    target.pathHavoced = !condHavoced
      ? thenSt.pathHavoced || elseSt.pathHavoced
      : basePathHavoced || exT.length > 1 || exF.length > 1;
    if (eqsT.length || exT.length || exF.length) {
      const lhs = eqsT.length ? `(and ${thenBranch} ${eqsT.join(" ")})` : thenBranch;
      const rhs = eqsF.length ? `(and ${elseBranch} ${eqsF.join(" ")})` : elseBranch;
      target.assumptions.push(`(or ${lhs} ${rhs})`);
    }
  }

  private mergeCondVals(c: TermVal, tv: TermVal, fv: TermVal, ty: StrictType): TermVal {
    if (c.exact && c.smt === "true") {
      return c.havoced && !tv.havoced ? { ...tv, havoced: true } : tv;
    }
    if (c.exact && c.smt === "false") {
      return c.havoced && !fv.havoced ? { ...fv, havoced: true } : fv;
    }
    const u = unwrapBorrow(ty);
    const exact = c.exact && tv.exact && fv.exact;
    const havoced = Boolean(c.havoced || tv.havoced || fv.havoced);
    const containerLen =
      tv.containerLen !== undefined && fv.containerLen !== undefined
        ? `(ite ${c.smt} ${tv.containerLen} ${fv.containerLen})`
        : undefined;
    const optSome =
      tv.optSome !== undefined && fv.optSome !== undefined
        ? `(ite ${c.smt} ${tv.optSome} ${fv.optSome})`
        : undefined;
    const optVal: TermVal | undefined =
      u.k === "option" && tv.optVal && fv.optVal
        ? this.mergeCondVals(c, tv.optVal, fv.optVal, u.inner)
        : tv.optVal && fv.optSome === "false"
          ? tv.optVal
          : fv.optVal && tv.optSome === "false"
            ? fv.optVal
            : undefined;
    const resOk =
      tv.resOk !== undefined && fv.resOk !== undefined
        ? `(ite ${c.smt} ${tv.resOk} ${fv.resOk})`
        : undefined;
    const resOkVal: TermVal | undefined =
      u.k === "result" && tv.resOkVal && fv.resOkVal
        ? this.mergeCondVals(c, tv.resOkVal, fv.resOkVal, u.ok)
        : tv.resOkVal && fv.resOk === "false"
          ? tv.resOkVal
          : fv.resOkVal && tv.resOk === "false"
            ? fv.resOkVal
            : undefined;
    const resErrVal: TermVal | undefined =
      u.k === "result" && tv.resErrVal && fv.resErrVal
        ? this.mergeCondVals(c, tv.resErrVal, fv.resErrVal, u.err)
        : tv.resErrVal && fv.resOk === "true"
          ? tv.resErrVal
          : fv.resErrVal && tv.resOk === "true"
            ? fv.resErrVal
            : undefined;
    const tag =
      tv.tag !== undefined && fv.tag !== undefined
        ? `(ite ${c.smt} ${tv.tag} ${fv.tag})`
        : undefined;
    let fields: Map<string, TermVal> | undefined;
    if (tv.fields || fv.fields) {
      if (u.k === "record") {
        fields = new Map<string, TermVal>();
        for (const f of u.fields) {
          const tf = tv.fields?.get(f.name) ?? { smt: this.freshScalar(f.type, f.name), exact: false };
          const ff = fv.fields?.get(f.name) ?? { smt: this.freshScalar(f.type, f.name), exact: false };
          fields.set(f.name, this.mergeCondVals(c, tf, ff, f.type));
        }
      } else if (u.k === "taggedUnion") {
        fields = new Map<string, TermVal>();
        for (const v of u.variants) {
          const vTag = smtInt(this.tagId(v.tag));
          const fvImpossible = fv.tag !== undefined && /^\d+$/.test(fv.tag) && fv.tag !== vTag;
          const tvImpossible = tv.tag !== undefined && /^\d+$/.test(tv.tag) && tv.tag !== vTag;
          for (const f of v.fields) {
            if (f.name === "kind") continue;
            const k = `${v.tag}.${f.name}`;
            const tf = tv.fields?.get(k) ?? tv.fields?.get(f.name);
            const ff = fv.fields?.get(k) ?? fv.fields?.get(f.name);
            if (tf && ff) {
              fields.set(k, this.mergeCondVals(c, tf, ff, f.type));
            } else if (tf && fvImpossible) {
              fields.set(k, tf);
            } else if (ff && tvImpossible) {
              fields.set(k, ff);
            } else if (tf || ff) {
              fields.set(
                k,
                this.mergeCondVals(
                  c,
                  tf ?? { smt: this.freshScalar(f.type, f.name), exact: false },
                  ff ?? { smt: this.freshScalar(f.type, f.name), exact: false },
                  f.type,
                ),
              );
            }
          }
        }
      }
    }
    const smt =
      isIntType(u) || u.k === "bool" || isStrTagType(u)
        ? `(ite ${c.smt} ${tv.smt} ${fv.smt})`
        : this.freshScalar(u, "cond");
    return {
      smt,
      exact,
      havoced,
      ...(containerLen !== undefined
        ? {
            containerLen,
            containerLenExact: c.exact && (tv.containerLenExact ?? tv.exact) && (fv.containerLenExact ?? fv.exact),
            containerLenHavoced: Boolean(c.havoced || tv.containerLenHavoced || tv.havoced || fv.containerLenHavoced || fv.havoced),
          }
        : {}),
      ...(optSome !== undefined
        ? {
            optSome,
            optSomeExact: c.exact && (tv.optSomeExact ?? tv.exact) && (fv.optSomeExact ?? fv.exact),
            optSomeHavoced: Boolean(c.havoced || tv.optSomeHavoced || tv.havoced || fv.optSomeHavoced || fv.havoced),
          }
        : {}),
      ...(optVal ? { optVal } : {}),
      ...(resOk !== undefined
        ? {
            resOk,
            resOkExact: c.exact && (tv.resOkExact ?? tv.exact) && (fv.resOkExact ?? fv.exact),
            resOkHavoced: Boolean(c.havoced || tv.resOkHavoced || tv.havoced || fv.resOkHavoced || fv.havoced),
          }
        : {}),
      ...(resOkVal ? { resOkVal } : {}),
      ...(resErrVal ? { resErrVal } : {}),
      ...(tag !== undefined
        ? {
            tag,
            tagExact: c.exact && (tv.tagExact ?? tv.exact) && (fv.tagExact ?? fv.exact),
            tagHavoced: Boolean(c.havoced || tv.tagHavoced || tv.havoced || fv.tagHavoced || fv.havoced),
          }
        : {}),
      ...(fields ? { fields } : {}),
    };
  }

  private bitwiseTerm(
    ty: StrictType,
    op: "&" | "|" | "^",
    l: TermVal,
    r: TermVal,
  ): TermVal {
    const b = intBoundOf(ty)!;
    if (l.constVal !== undefined && r.constVal !== undefined) {
      const cv =
        op === "&"
          ? l.constVal & r.constVal
          : op === "|"
            ? l.constVal | r.constVal
            : l.constVal ^ r.constVal;
      const wrapped = wrapBigIntToBound(cv, b);
      return {
        smt: smtInt(wrapped),
        exact: l.exact && r.exact,
        havoced: Boolean(l.havoced || r.havoced),
        constVal: wrapped,
      };
    }
    const v = this.fresh("Int", "bit", [b.lo, b.hi]);
    const inB = `(and ${inBounds(l.smt, b.lo, b.hi)} ${inBounds(r.smt, b.lo, b.hi)})`;
    if (b.signed) {
      if (op === "&") {
        this.preamble.push(
          `(assert (=> ${inB} (and (=> (>= ${l.smt} 0) (and (>= ${v} 0) (<= ${v} ${l.smt}))) (=> (>= ${r.smt} 0) (and (>= ${v} 0) (<= ${v} ${r.smt}))))))`,
        );
      }
      return { smt: v, exact: false };
    }
    const props: string[] = [];
    if (op === "&") {
      props.push(`(<= ${v} ${l.smt})`, `(<= ${v} ${r.smt})`);
    } else {
      props.push(`(<= ${v} (+ ${l.smt} ${r.smt}))`);
      if (op === "|") props.push(`(>= ${v} ${l.smt})`, `(>= ${v} ${r.smt})`);
      props.push(
        `(=> (and (<= ${l.smt} 255) (<= ${r.smt} 255)) (<= ${v} 255))`,
        `(=> (and (<= ${l.smt} 65535) (<= ${r.smt} 65535)) (<= ${v} 65535))`,
        `(=> (and (<= ${l.smt} 4294967295) (<= ${r.smt} 4294967295)) (<= ${v} 4294967295))`,
      );
    }
    this.preamble.push(`(assert (=> ${inB} (and ${props.join(" ")})))`);
    return { smt: v, exact: false };
  }

  private taggedKindFromVal(tv: TermVal): TermVal {
    if (tv.tag !== undefined) {
      return {
        smt: tv.tag,
        exact: tv.tagExact ?? tv.exact,
        havoced: tv.tagHavoced ?? tv.havoced,
      };
    }
    if (tv.resOk !== undefined) {
      return {
        smt: `(ite ${tv.resOk} ${smtInt(this.tagId("ok"))} ${smtInt(this.tagId("err"))})`,
        exact: tv.resOkExact ?? tv.exact,
        havoced: tv.resOkHavoced ?? tv.havoced,
      };
    }
    return { smt: this.fresh("Int", "kind"), exact: false };
  }

  private evalContractStmts(
    stmts: readonly IrStmt[],
    st: Readonly<SymState>,
    bindings: Map<IrSlotId, TermVal>,
    slotTypes: ReadonlyMap<IrSlotId, StrictType>,
  ): void {
    for (const s of stmts) {
      switch (s.k) {
        case "let":
          if (s.init) bindings.set(s.slot, this.evalPureExpr(s.init, st, bindings, true));
          break;
        case "assign":
          bindings.set(s.slot, this.evalPureExpr(s.value, st, bindings, true));
          break;
        case "expr":
          this.evalPureExpr(s.expr, st, bindings, true);
          break;
        case "if": {
          const cond = this.evalPureExpr(s.cond, st, bindings, true);
          const thenB = new Map(bindings);
          this.evalContractStmts(s.then, st, thenB, slotTypes);
          const elseB = new Map(bindings);
          if (s.else) this.evalContractStmts(s.else, st, elseB, slotTypes);
          const keys = new Set<IrSlotId>([...thenB.keys(), ...elseB.keys()]);
          for (const k of keys) {
            const tv = thenB.get(k);
            const ev = elseB.get(k);
            const prev = bindings.get(k);
            if (tv === prev && ev === prev) continue;
            const ty = slotTypes.get(k) ?? BOOL_T;
            const tVal = tv ?? { smt: this.freshScalar(ty, "uninit"), exact: false };
            const eVal = ev ?? { smt: this.freshScalar(ty, "uninit"), exact: false };
            bindings.set(k, this.mergeCondVals(cond, tVal, eVal, ty));
          }
          break;
        }
        default:
          break;
      }
    }
  }

  private evalPureExpr(
    e: IrExpr,
    st: Readonly<SymState>,
    bindings: ReadonlyMap<IrSlotId, TermVal> | undefined,
    trackNonLinear = true,
  ): TermVal {
    switch (e.k) {
      case "lit": {
        if (typeof e.value === "number" && Number.isInteger(e.value) && isIntType(e.ty)) {
          const bi = BigInt(e.value);
          return { smt: smtInt(bi), exact: true, constVal: bi };
        }
        if (typeof e.value === "bigint" && isIntType(e.ty)) {
          return { smt: smtInt(e.value), exact: true, constVal: e.value };
        }
        if (typeof e.value === "boolean") {
          return { smt: e.value ? "true" : "false", exact: true };
        }
        if (typeof e.value === "string") {
          return { smt: smtInt(this.tagId(e.value)), exact: true };
        }
        return { smt: this.freshScalar(e.ty, "lit"), exact: false };
      }
      case "var":
      case "move": {
        if (bindings) {
          const b = bindings.get(e.slot);
          if (b) return b;
          return { smt: this.freshScalar(e.ty, `u_s${e.slot}`), exact: false };
        }
        return this.readPathVal(st, `s${e.slot}`, e.ty);
      }
      case "un": {
        const v = this.evalPureExpr(e.expr, st, bindings, trackNonLinear);
        if (e.op === "+") return v;
        if (e.op === "!") return { smt: `(not ${v.smt})`, exact: v.exact, havoced: v.havoced };
        if (e.op === "-" && isIntType(e.ty)) {
          return {
            smt: `(- ${v.smt})`,
            exact: v.exact,
            havoced: v.havoced,
            ...(v.constVal !== undefined ? { constVal: -v.constVal } : {}),
          };
        }
        if (e.op === "~" && isIntType(e.ty) && v.constVal !== undefined) {
          const b = intBoundOf(e.ty)!;
          const cv = wrapBigIntToBound(~v.constVal, b);
          return { smt: smtInt(cv), exact: v.exact, havoced: v.havoced, constVal: cv };
        }
        return { smt: this.freshScalar(e.ty, "un"), exact: false };
      }
      case "bin": {
        if (e.op === "&&" || e.op === "||") {
          const l = this.evalPureExpr(e.left, st, bindings, trackNonLinear);
          const r = this.evalPureExpr(e.right, st, bindings, trackNonLinear);
          return {
            smt: `(${e.op === "&&" ? "and" : "or"} ${l.smt} ${r.smt})`,
            exact: l.exact && r.exact,
            havoced: Boolean(l.havoced || r.havoced),
          };
        }
        const l = this.evalPureExpr(e.left, st, bindings, trackNonLinear);
        const r = this.evalPureExpr(e.right, st, bindings, trackNonLinear);
        const exact = l.exact && r.exact;
        const havoced = Boolean(l.havoced || r.havoced);
        if (e.op === "===" || e.op === "!==") {
          const lt = unwrapBorrow(e.left.ty);
          const rt = unwrapBorrow(e.right.ty);
          if (
            (isIntType(lt) && isIntType(rt)) ||
            (lt.k === "bool" && rt.k === "bool") ||
            isStrTagType(lt) ||
            isStrTagType(rt)
          ) {
            const eq = `(= ${l.smt} ${r.smt})`;
            return { smt: e.op === "===" ? eq : `(not ${eq})`, exact, havoced };
          }
          return { smt: this.fresh("Bool", "eq"), exact: false };
        }
        if (e.op === "<" || e.op === "<=" || e.op === ">" || e.op === ">=") {
          if (isIntType(e.left.ty) && isIntType(e.right.ty)) {
            return { smt: `(${e.op} ${l.smt} ${r.smt})`, exact, havoced };
          }
          return { smt: this.fresh("Bool", "cmp"), exact: false };
        }
        const b = intBoundOf(e.left.ty);
        if (b) {
          if (e.op === "+" || e.op === "-") {
            const constVal =
              l.constVal !== undefined && r.constVal !== undefined
                ? e.op === "+"
                  ? l.constVal + r.constVal
                  : l.constVal - r.constVal
                : undefined;
            return {
              smt: `(${e.op} ${l.smt} ${r.smt})`,
              exact,
              havoced,
              ...(constVal !== undefined ? { constVal } : {}),
            };
          }
          if (e.op === "*") {
            if (trackNonLinear && l.constVal === undefined && r.constVal === undefined) {
              this.nonLinear = true;
            }
            const constVal =
              l.constVal !== undefined && r.constVal !== undefined ? l.constVal * r.constVal : undefined;
            return {
              smt: `(* ${l.smt} ${r.smt})`,
              exact,
              havoced,
              ...(constVal !== undefined ? { constVal } : {}),
            };
          }
          if (e.op === "divTrunc" || e.op === "/" || e.op === "rem" || e.op === "%") {
            if (trackNonLinear && r.constVal === undefined) this.nonLinear = true;
            if (r.constVal !== 0n) {
              const isDiv = e.op === "divTrunc" || e.op === "/";
              const smt = isDiv
                ? truncDivSmt(l.smt, r.smt, b.signed, r.constVal)
                : truncRemSmt(l.smt, r.smt, b.signed, r.constVal);
              const constVal =
                l.constVal !== undefined &&
                r.constVal !== undefined &&
                r.constVal !== 0n &&
                !(isDiv && b.signed && l.constVal === b.lo && r.constVal === -1n)
                  ? isDiv
                    ? l.constVal / r.constVal
                    : l.constVal % r.constVal
                  : undefined;
              return { smt, exact, havoced, ...(constVal !== undefined ? { constVal } : {}) };
            }
          }
          if (e.op === "&" || e.op === "|" || e.op === "^") {
            return this.bitwiseTerm(e.left.ty, e.op, l, r);
          }
        }
        return { smt: this.freshScalar(e.ty, "bin"), exact: false };
      }
      case "cast": {
        const floatLit = extractExactFloatLit(e.expr, e.from);
        if (floatLit?.kind === "int" && isIntType(e.ty)) {
          const toB = INT_BOUNDS[e.to];
          if (toB && floatLit.value >= toB.lo && floatLit.value <= toB.hi) {
            return { smt: smtInt(floatLit.value), exact: true, constVal: floatLit.value };
          }
          return { smt: this.freshScalar(e.ty, "cast"), exact: false };
        }
        const v = this.evalPureExpr(e.expr, st, bindings, trackNonLinear);
        if (isIntType(e.from) && isIntType(e.ty)) return v;
        return { smt: this.freshScalar(e.ty, "cast"), exact: false };
      }
      case "cond": {
        const c = this.evalPureExpr(e.cond, st, bindings, trackNonLinear);
        const t = this.evalPureExpr(e.then, st, bindings, trackNonLinear);
        const f = this.evalPureExpr(e.else, st, bindings, trackNonLinear);
        return this.mergeCondVals(c, t, f, e.ty);
      }
      case "fieldGet": {
        if (!bindings) {
          const pp = placePathOf(e);
          if (pp) return this.readPathVal(st, pp, e.ty);
        }
        const tv = this.evalPureExpr(e.target, st, bindings, trackNonLinear);
        const fv = tv.fields?.get(e.field);
        if (fv) return fv;
        return { smt: this.freshScalar(e.ty, e.field), exact: false };
      }
      case "optionSome": {
        const v = this.evalPureExpr(e.value, st, bindings, trackNonLinear);
        return {
          smt: v.smt,
          exact: v.exact,
          havoced: v.havoced,
          optSome: "true",
          optSomeExact: true,
          optSomeHavoced: false,
          optVal: v,
        };
      }
      case "optionNone":
        return {
          smt: this.freshScalar(e.ty, "none"),
          exact: true,
          optSome: "false",
          optSomeExact: true,
          optSomeHavoced: false,
        };
      case "optionIsSome": {
        const tv = this.evalPureExpr(e.target, st, bindings, trackNonLinear);
        if (tv.optSome !== undefined) {
          return {
            smt: tv.optSome,
            exact: tv.optSomeExact ?? tv.exact,
            havoced: tv.optSomeHavoced ?? tv.havoced,
          };
        }
        return { smt: this.fresh("Bool", "isSome"), exact: false };
      }
      case "optionUnwrap": {
        const tv = this.evalPureExpr(e.target, st, bindings, trackNonLinear);
        if (tv.optVal) return tv.optVal;
        return { smt: this.freshScalar(e.ty, "unwrap"), exact: false };
      }
      case "resultOk": {
        const v = this.evalPureExpr(e.value, st, bindings, trackNonLinear);
        return {
          smt: v.smt,
          exact: v.exact,
          havoced: v.havoced,
          resOk: "true",
          resOkExact: true,
          resOkHavoced: false,
          resOkVal: v,
        };
      }
      case "resultErr": {
        const err = this.evalPureExpr(e.error, st, bindings, trackNonLinear);
        return {
          smt: err.smt,
          exact: err.exact,
          havoced: err.havoced,
          resOk: "false",
          resOkExact: true,
          resOkHavoced: false,
          resErrVal: err,
        };
      }
      case "resultIsOk": {
        const tv = this.evalPureExpr(e.target, st, bindings, trackNonLinear);
        if (tv.resOk !== undefined) {
          return {
            smt: tv.resOk,
            exact: tv.resOkExact ?? tv.exact,
            havoced: tv.resOkHavoced ?? tv.havoced,
          };
        }
        return { smt: this.fresh("Bool", "isOk"), exact: false };
      }
      case "resultUnwrapOk": {
        const tv = this.evalPureExpr(e.target, st, bindings, trackNonLinear);
        if (tv.resOkVal) return tv.resOkVal;
        return { smt: this.freshScalar(e.ty, "unwrapOk"), exact: false };
      }
      case "resultUnwrapErr": {
        const tv = this.evalPureExpr(e.target, st, bindings, trackNonLinear);
        if (tv.resErrVal) return tv.resErrVal;
        return { smt: this.freshScalar(e.ty, "unwrapErr"), exact: false };
      }
      case "taggedKind": {
        const tv = this.evalPureExpr(e.target, st, bindings, trackNonLinear);
        return this.taggedKindFromVal(tv);
      }
      case "taggedFieldGet": {
        if (!bindings) {
          const pp = placePathOf(e);
          if (pp) return this.readPathVal(st, pp, e.ty);
        }
        const tv = this.evalPureExpr(e.target, st, bindings, trackNonLinear);
        const fv = tv.fields?.get(`${e.tag}.${e.field}`) ?? tv.fields?.get(e.field);
        if (fv) return fv;
        return { smt: this.freshScalar(e.ty, e.field), exact: false };
      }
      case "containerProp": {
        if (e.prop === "length") {
          const tv = this.evalPureExpr(e.target, st, bindings, trackNonLinear);
          if (tv.containerLen !== undefined) {
            return {
              smt: tv.containerLen,
              exact: tv.containerLenExact ?? tv.exact,
              havoced: tv.containerLenHavoced ?? tv.havoced,
            };
          }
          return { smt: this.fresh("Int", "len", [0n, MAX_U32]), exact: false };
        }
        return { smt: this.fresh("Int", e.prop, [0n, MAX_U32]), exact: false };
      }
      case "vecCreate":
        return { smt: "0", exact: true, constVal: 0n, containerLen: "0", containerLenExact: true };
      case "vecFilled": {
        const len = this.evalPureExpr(e.len, st, bindings, trackNonLinear);
        return {
          smt: len.smt,
          exact: len.exact,
          havoced: len.havoced,
          containerLen: len.smt,
          containerLenExact: len.exact,
          containerLenHavoced: len.havoced,
        };
      }
      case "borrowSlice": {
        const s = this.evalPureExpr(e.start, st, bindings, trackNonLinear);
        const en = this.evalPureExpr(e.end, st, bindings, trackNonLinear);
        const len = `(- ${en.smt} ${s.smt})`;
        return {
          smt: len,
          exact: s.exact && en.exact,
          havoced: Boolean(s.havoced || en.havoced),
          containerLen: len,
          containerLenExact: s.exact && en.exact,
          containerLenHavoced: Boolean(s.havoced || en.havoced),
        };
      }
      case "arenaView": {
        const buf = this.evalPureExpr(e.buf, st, bindings, trackNonLinear);
        if (buf.containerLen !== undefined) {
          return {
            smt: buf.containerLen,
            exact: buf.containerLenExact ?? buf.exact,
            havoced: buf.containerLenHavoced ?? buf.havoced,
            containerLen: buf.containerLen,
            containerLenExact: buf.containerLenExact ?? buf.exact,
            containerLenHavoced: buf.containerLenHavoced ?? buf.havoced,
          };
        }
        return { smt: this.fresh("Int", "view_len", [0n, MAX_U32]), exact: false };
      }
      case "recordLit": {
        const fields = new Map<string, TermVal>();
        let allExact = true;
        let anyHavoced = false;
        let tag: string | undefined;
        let tagName: string | undefined;
        for (const fl of e.fields) {
          const fv = this.evalPureExpr(fl.value, st, bindings, trackNonLinear);
          fields.set(fl.name, fv);
          if (fl.name === "kind" && fl.value.k === "lit" && typeof fl.value.value === "string") {
            tagName = fl.value.value;
            tag = smtInt(this.tagId(tagName));
          }
          if (!fv.exact) allExact = false;
          if (fv.havoced) anyHavoced = true;
        }
        if (e.ty.k === "taggedUnion" && tagName) {
          const taggedFields = new Map<string, TermVal>();
          for (const [fnm, fv] of fields) {
            if (fnm !== "kind") taggedFields.set(`${tagName}.${fnm}`, fv);
          }
          return {
            smt: tag!,
            exact: allExact,
            havoced: anyHavoced,
            tag: tag!,
            tagExact: true,
            fields: taggedFields,
          };
        }
        return { smt: this.fresh("Int", "rec"), exact: allExact, havoced: anyHavoced, fields };
      }
      default:
        return { smt: this.freshScalar(e.ty, e.k), exact: false };
    }
  }

  private evalPureEnsuresBody(
    body: readonly IrStmt[],
    st: Readonly<SymState>,
    bindings: Map<IrSlotId, TermVal>,
  ): TermVal | undefined {
    // Handle single-return and simple straight-line `let` + `if` + `return` ensures predicates.
    const localBindings = new Map(bindings);
    const run = (stmts: readonly IrStmt[], cur: Map<IrSlotId, TermVal>): TermVal | undefined => {
      for (const s of stmts) {
        if (s.k === "let") {
          const v = s.init
            ? this.evalPureExpr(s.init, st, cur, true)
            : { smt: this.freshScalar(s.ty, "let"), exact: false };
          cur.set(s.slot, v);
        } else if (s.k === "assign") {
          cur.set(s.slot, this.evalPureExpr(s.value, st, cur, true));
        } else if (s.k === "return") {
          return s.value ? this.evalPureExpr(s.value, st, cur, true) : { smt: "true", exact: true };
        } else if (s.k === "if") {
          const c = this.evalPureExpr(s.cond, st, cur, true);
          const tRes = run(s.then, new Map(cur));
          const fRes = s.else ? run(s.else, new Map(cur)) : undefined;
          if (tRes && fRes) {
            return {
              smt: `(ite ${c.smt} ${tRes.smt} ${fRes.smt})`,
              exact: c.exact && tRes.exact && fRes.exact,
              havoced: Boolean(c.havoced || tRes.havoced || fRes.havoced),
            };
          }
          return undefined;
        } else if (s.k === "drop" || s.k === "dropField" || s.k === "resourceDrop") {
          continue;
        } else {
          return undefined;
        }
      }
      return undefined;
    };
    return run(body, localBindings);
  }

  private containerLenOf(target: IrExpr, targetVal: TermVal, st: SymState): {
    readonly smt: string;
    readonly exact: boolean;
    readonly havoced: boolean;
  } {
    if (targetVal.containerLen !== undefined) {
      return {
        smt: targetVal.containerLen,
        exact: targetVal.containerLenExact ?? targetVal.exact,
        havoced: Boolean(targetVal.containerLenHavoced ?? targetVal.havoced),
      };
    }
    const pp = placePathOf(target);
    if (pp && st.env.has(`len:${pp}`)) {
      return {
        smt: st.env.get(`len:${pp}`)!,
        exact: !st.inexact.has(`len:${pp}`),
        havoced: st.havoced.has(`len:${pp}`),
      };
    }
    return { smt: this.fresh("Int", "len", [0n, MAX_U32]), exact: false, havoced: false };
  }

  private updateContainerLen(
    target: IrExpr,
    st: SymState,
    newLen: string,
    exact: boolean,
    havoced: boolean,
  ): void {
    const pp = placePathOf(target);
    if (pp) this.setEnv(st, `len:${pp}`, "Int", newLen, exact, havoced);
  }

  private allocFreshCalleeRet(ty: StrictType, hint: string): TermVal {
    const u = unwrapBorrow(ty);
    if (intBoundOf(u) || u.k === "bool" || isStrTagType(u)) {
      return { smt: this.freshScalar(u, hint), exact: false };
    }
    if (isContainerType(u)) {
      const len = this.fresh("Int", `${hint}_len`, [0n, MAX_U32]);
      return { smt: len, exact: false, containerLen: len, containerLenExact: false };
    }
    if (u.k === "option") {
      const optSome = this.fresh("Bool", `${hint}_isSome`);
      const optVal = this.allocFreshCalleeRet(u.inner, `${hint}_val`);
      return { smt: optVal.smt, exact: false, optSome, optSomeExact: false, optVal };
    }
    if (u.k === "result") {
      const resOk = this.fresh("Bool", `${hint}_isOk`);
      const resOkVal = this.allocFreshCalleeRet(u.ok, `${hint}_ok`);
      const resErrVal = this.allocFreshCalleeRet(u.err, `${hint}_err`);
      return { smt: resOkVal.smt, exact: false, resOk, resOkExact: false, resOkVal, resErrVal };
    }
    if (u.k === "record") {
      const fields = new Map<string, TermVal>();
      for (const f of u.fields) {
        fields.set(f.name, this.allocFreshCalleeRet(f.type, `${hint}_${f.name}`));
      }
      return { smt: this.fresh("Int", hint), exact: false, fields };
    }
    if (u.k === "taggedUnion") {
      const tag = this.fresh("Int", `${hint}_kind`);
      const eqs = u.variants.map((v) => `(= ${tag} ${smtInt(this.tagId(v.tag))})`);
      if (eqs.length > 0) {
        this.preamble.push(`(assert ${eqs.length === 1 ? eqs[0]! : `(or ${eqs.join(" ")})`})`);
      }
      const fields = new Map<string, TermVal>();
      for (const v of u.variants) {
        for (const f of v.fields) {
          if (f.name === "kind") continue;
          fields.set(`${v.tag}.${f.name}`, this.allocFreshCalleeRet(f.type, `${hint}_${f.name}`));
        }
      }
      return { smt: tag, exact: false, tag, tagExact: false, fields };
    }
    return { smt: this.fresh("Int", hint), exact: false };
  }

  private async checkExpr(e: IrExpr, p: string, st: SymState): Promise<TermVal> {
    if (st.terminated) return { smt: "0", exact: false };
    switch (e.k) {
      case "lit": {
        if (typeof e.value === "number" && Number.isInteger(e.value) && isIntType(e.ty)) {
          const bi = BigInt(e.value);
          return { smt: smtInt(bi), exact: true, constVal: bi };
        }
        if (typeof e.value === "bigint" && isIntType(e.ty)) {
          return { smt: smtInt(e.value), exact: true, constVal: e.value };
        }
        if (typeof e.value === "boolean") return { smt: e.value ? "true" : "false", exact: true };
        if (typeof e.value === "string") return { smt: smtInt(this.tagId(e.value)), exact: true };
        return { smt: this.freshScalar(e.ty, "lit"), exact: false };
      }
      case "var":
      case "move":
        return this.readPathVal(st, `s${e.slot}`, e.ty);

      case "un": {
        const v = await this.checkExpr(e.expr, `${p}.e`, st);
        if (st.terminated) return { smt: "0", exact: false };
        if (e.op === "+") return v;
        if (e.op === "!") return { smt: `(not ${v.smt})`, exact: v.exact, havoced: v.havoced };
        if (e.op === "~") {
          const b = intBoundOf(e.ty);
          if (b && v.constVal !== undefined) {
            const cv = wrapBigIntToBound(~v.constVal, b);
            return { smt: smtInt(cv), exact: v.exact, havoced: v.havoced, constVal: cv };
          }
          return { smt: this.freshScalar(e.ty, "bnot"), exact: false };
        }
        // Unary `-`
        const b = intBoundOf(e.ty);
        if (b && b.signed) {
          const neg = `(- ${v.smt})`;
          if (e.checked) {
            const ok = inBounds(neg, b.lo, b.hi);
            this.addObligation("T001", "unary '-' overflow check", p, e.pos, e.range, st, ok, v.exact, v.havoced);
            st.assumptions.push(ok);
          }
          return {
            smt: neg,
            exact: v.exact,
            havoced: v.havoced,
            ...(v.constVal !== undefined ? { constVal: -v.constVal } : {}),
          };
        }
        return { smt: this.freshScalar(e.ty, "neg"), exact: false };
      }

      case "bin": {
        if (e.op === "&&") {
          const l = await this.checkExpr(e.left, `${p}.l`, st);
          if (st.terminated) return { smt: "false", exact: false };
          const baseLen = st.assumptions.length;
          const rSt = cloneState(st);
          rSt.assumptions.push(l.smt);
          rSt.pathExact &&= l.exact;
          rSt.pathHavoced ||= Boolean(l.havoced);
          const r = await this.checkExpr(e.right, `${p}.r`, rSt);
          const fSt = cloneState(st);
          fSt.assumptions.push(`(not ${l.smt})`);
          fSt.pathExact &&= l.exact;
          fSt.pathHavoced ||= Boolean(l.havoced);
          this.joinInto(st, rSt, fSt, l.smt, baseLen, l.exact, Boolean(l.havoced));
          return {
            smt: `(and ${l.smt} ${r.smt})`,
            exact: l.exact && r.exact,
            havoced: Boolean(l.havoced || r.havoced),
          };
        }
        if (e.op === "||") {
          const l = await this.checkExpr(e.left, `${p}.l`, st);
          if (st.terminated) return { smt: "false", exact: false };
          const baseLen = st.assumptions.length;
          const tSt = cloneState(st);
          tSt.assumptions.push(l.smt);
          tSt.pathExact &&= l.exact;
          tSt.pathHavoced ||= Boolean(l.havoced);
          const rSt = cloneState(st);
          rSt.assumptions.push(`(not ${l.smt})`);
          rSt.pathExact &&= l.exact;
          rSt.pathHavoced ||= Boolean(l.havoced);
          const r = await this.checkExpr(e.right, `${p}.r`, rSt);
          this.joinInto(st, tSt, rSt, l.smt, baseLen, l.exact, Boolean(l.havoced));
          return {
            smt: `(or ${l.smt} ${r.smt})`,
            exact: l.exact && r.exact,
            havoced: Boolean(l.havoced || r.havoced),
          };
        }

        const l = await this.checkExpr(e.left, `${p}.l`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const r = await this.checkExpr(e.right, `${p}.r`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const exact = l.exact && r.exact;
        const havoced = Boolean(l.havoced || r.havoced);

        if (e.op === "===" || e.op === "!==") {
          const lt = unwrapBorrow(e.left.ty);
          const rt = unwrapBorrow(e.right.ty);
          if (
            (isIntType(lt) && isIntType(rt)) ||
            (lt.k === "bool" && rt.k === "bool") ||
            isStrTagType(lt) ||
            isStrTagType(rt)
          ) {
            const eq = `(= ${l.smt} ${r.smt})`;
            return { smt: e.op === "===" ? eq : `(not ${eq})`, exact, havoced };
          }
          return { smt: this.fresh("Bool", "eq"), exact: false };
        }
        if (e.op === "<" || e.op === "<=" || e.op === ">" || e.op === ">=") {
          if (isIntType(e.left.ty) && isIntType(e.right.ty)) {
            return { smt: `(${e.op} ${l.smt} ${r.smt})`, exact, havoced };
          }
          return { smt: this.fresh("Bool", "cmp"), exact: false };
        }

        const b = intBoundOf(e.left.ty);
        if (!b) {
          return { smt: this.freshScalar(e.ty, "fbin"), exact: false };
        }
        const typeName = e.left.ty.k === "num" ? e.left.ty.name : "i32";

        if (e.op === "+" || e.op === "-" || e.op === "*") {
          if (e.op === "*" && l.constVal === undefined && r.constVal === undefined) {
            this.nonLinear = true;
          }
          const resSmt = `(${e.op} ${l.smt} ${r.smt})`;
          if (e.checked) {
            const ok = inBounds(resSmt, b.lo, b.hi);
            this.addObligation("T001", `${typeName} '${e.op}' overflow check`, p, e.pos, e.range, st, ok, exact, havoced);
            st.assumptions.push(ok);
          }
          const constVal =
            l.constVal !== undefined && r.constVal !== undefined
              ? e.op === "+"
                ? l.constVal + r.constVal
                : e.op === "-"
                  ? l.constVal - r.constVal
                  : l.constVal * r.constVal
              : undefined;
          return { smt: resSmt, exact, havoced, ...(constVal !== undefined ? { constVal } : {}) };
        }

        if (e.op === "wrapAdd" || e.op === "wrapSub" || e.op === "wrapMul") {
          if (l.constVal !== undefined && r.constVal !== undefined) {
            const raw =
              e.op === "wrapAdd"
                ? l.constVal + r.constVal
                : e.op === "wrapSub"
                  ? l.constVal - r.constVal
                  : l.constVal * r.constVal;
            const wrapped = wrapBigIntToBound(raw, b);
            return { smt: smtInt(wrapped), exact, havoced, constVal: wrapped };
          }
          return { smt: this.fresh("Int", "wrap", [b.lo, b.hi]), exact: false };
        }

        if (e.op === "divTrunc" || e.op === "/") {
          if (r.constVal === undefined) this.nonLinear = true;
          const nonZero = `(not (= ${r.smt} 0))`;
          if (e.checked) {
            this.addObligation("T007", "divTrunc divisor != 0", p, e.pos, e.range, st, nonZero, r.exact, r.havoced);
            if (b.signed) {
              const noMin = `(not (and (= ${l.smt} ${smtInt(b.lo)}) (= ${r.smt} (- 1))))`;
              this.addObligation("T001", "divTrunc signed MIN / -1 check", p, e.pos, e.range, st, noMin, exact, havoced);
              st.assumptions.push(nonZero, noMin);
            } else {
              st.assumptions.push(nonZero);
            }
          }
          if (r.constVal === 0n) {
            return { smt: this.fresh("Int", "div0", [b.lo, b.hi]), exact: false };
          }
          const smt = truncDivSmt(l.smt, r.smt, b.signed, r.constVal);
          let constVal: bigint | undefined;
          if (
            l.constVal !== undefined &&
            r.constVal !== undefined &&
            r.constVal !== 0n &&
            !(b.signed && l.constVal === b.lo && r.constVal === -1n)
          ) {
            constVal = l.constVal / r.constVal;
          }
          return { smt, exact, havoced, ...(constVal !== undefined ? { constVal } : {}) };
        }

        if (e.op === "rem" || e.op === "%") {
          if (r.constVal === undefined) this.nonLinear = true;
          const nonZero = `(not (= ${r.smt} 0))`;
          if (e.checked) {
            this.addObligation(
              "T007",
              `${e.op} divisor != 0`,
              p,
              e.pos,
              e.range,
              st,
              nonZero,
              r.exact,
              r.havoced,
            );
            if (b.signed) {
              // Internal-only query for C11 UB elimination (`MIN % -1`); never emitted as a T001 user obligation!
              const noMin = `(not (and (= ${l.smt} ${smtInt(b.lo)}) (= ${r.smt} (- 1))))`;
              this.internalNoMinDivQueries.push({
                pathKey: p,
                goal: noMin,
                assumptions: [...st.assumptions, nonZero],
              });
            }
            st.assumptions.push(nonZero);
          }
          if (r.constVal === 0n) {
            return { smt: this.fresh("Int", "rem0", [b.lo, b.hi]), exact: false };
          }
          const smt = truncRemSmt(l.smt, r.smt, b.signed, r.constVal);
          const constVal =
            l.constVal !== undefined && r.constVal !== undefined && r.constVal !== 0n
              ? l.constVal % r.constVal
              : undefined;
          return { smt, exact, havoced, ...(constVal !== undefined ? { constVal } : {}) };
        }

        if (e.op === "<<" || e.op === ">>" || e.op === ">>>") {
          const bits = BigInt(b.bits);
          if (e.checked) {
            const ok = `(and (>= ${r.smt} 0) (< ${r.smt} ${smtInt(bits)}))`;
            this.addObligation(
              "T009",
              `shift count in [0, ${bits - 1n}]`,
              p,
              e.pos,
              e.range,
              st,
              ok,
              r.exact,
              r.havoced,
            );
            st.assumptions.push(ok);
          }
          if (
            l.constVal !== undefined &&
            r.constVal !== undefined &&
            r.constVal >= 0n &&
            r.constVal < bits
          ) {
            const mod = 1n << bits;
            const ul = ((l.constVal % mod) + mod) % mod;
            let cv: bigint;
            if (e.op === "<<") cv = wrapBigIntToBound(ul << r.constVal, b);
            else if (e.op === ">>>") cv = wrapBigIntToBound(ul >> r.constVal, b);
            else cv = b.signed ? l.constVal >> r.constVal : ul >> r.constVal;
            return { smt: smtInt(cv), exact, havoced, constVal: cv };
          }
          return { smt: this.fresh("Int", "sh", [b.lo, b.hi]), exact: false };
        }

        if (e.op === "&" || e.op === "|" || e.op === "^") {
          return this.bitwiseTerm(e.left.ty, e.op, l, r);
        }

        return { smt: this.freshScalar(e.ty, "bin"), exact: false };
      }

      case "cast": {
        const v = await this.checkExpr(e.expr, `${p}.e`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const floatLit = extractExactFloatLit(e.expr, e.from);
        if (!e.checked || !isCastFallible(e.from, e.to)) {
          if (isIntType(e.from) && isIntType(e.ty)) return v;
          if (floatLit?.kind === "int" && isIntType(e.ty)) {
            return { smt: smtInt(floatLit.value), exact: true, constVal: floatLit.value };
          }
          return { smt: this.freshScalar(e.ty, "cast"), exact: false };
        }
        const toB = INT_BOUNDS[e.to];
        if (toB && isIntType(e.from)) {
          const ok = inBounds(v.smt, toB.lo, toB.hi);
          this.addObligation("T003", `${e.to}(...) range check`, p, e.pos, e.range, st, ok, v.exact, v.havoced);
          st.assumptions.push(ok);
          return {
            smt: v.smt,
            exact: v.exact,
            havoced: v.havoced,
            ...(v.constVal !== undefined ? { constVal: v.constVal } : {}),
          };
        }
        if (toB && floatLit) {
          if (floatLit.kind === "invalid") {
            this.addObligation("T003", `${e.to}(float) range/integrality check`, p, e.pos, e.range, st, "false", true, false);
            return { smt: this.freshScalar(e.ty, e.to), exact: false };
          }
          const smt = smtInt(floatLit.value);
          const ok = inBounds(smt, toB.lo, toB.hi);
          this.addObligation("T003", `${e.to}(...) range check`, p, e.pos, e.range, st, ok, true, false);
          st.assumptions.push(ok);
          return { smt, exact: true, constVal: floatLit.value };
        }
        // Non-literal or large float -> integer cast: unmodeled (always stays `unknown`, never falsely proved or failed).
        this.addObligation("T003", `${e.to}(float) range/integrality check`, p, e.pos, e.range, st, "false", false, false);
        return { smt: this.freshScalar(e.ty, e.to), exact: false };
      }

      case "math": {
        for (let i = 0; i < e.args.length; i++) {
          await this.checkExpr(e.args[i]!, `${p}.a.${i}`, st);
          if (st.terminated) break;
        }
        return { smt: this.freshScalar(e.ty, `math_${e.op}`), exact: false };
      }

      case "cond": {
        const c = await this.checkExpr(e.cond, `${p}.c`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const baseLen = st.assumptions.length;
        const thenSt = cloneState(st);
        thenSt.assumptions.push(c.smt);
        thenSt.pathExact &&= c.exact;
        thenSt.pathHavoced ||= Boolean(c.havoced);
        const tv = await this.checkExpr(e.then, `${p}.t`, thenSt);
        const elseSt = cloneState(st);
        elseSt.assumptions.push(`(not ${c.smt})`);
        elseSt.pathExact &&= c.exact;
        elseSt.pathHavoced ||= Boolean(c.havoced);
        const fv = await this.checkExpr(e.else, `${p}.f`, elseSt);
        this.joinInto(st, thenSt, elseSt, c.smt, baseLen, c.exact, Boolean(c.havoced));
        if (thenSt.terminated && elseSt.terminated) return { smt: "0", exact: false };
        if (thenSt.terminated && !elseSt.terminated) return fv;
        if (elseSt.terminated && !thenSt.terminated) return tv;
        return this.mergeCondVals(c, tv, fv, e.ty);
      }

      case "recordLit":
      case "ownedStructCreate": {
        const fields = new Map<string, TermVal>();
        let allExact = true;
        let anyHavoced = false;
        let tag: string | undefined;
        let tagExact = true;
        let tagName: string | undefined;
        for (let i = 0; i < e.fields.length; i++) {
          const fl = e.fields[i]!;
          const fv = await this.checkExpr(fl.value, `${p}.f.${i}`, st);
          if (st.terminated) return { smt: "0", exact: false };
          fields.set(fl.name, fv);
          if (fl.name === "kind" && fl.value.k === "lit" && typeof fl.value.value === "string") {
            tagName = fl.value.value;
            tag = smtInt(this.tagId(tagName));
            tagExact = true;
          }
          if (!fv.exact) allExact = false;
          if (fv.havoced) anyHavoced = true;
        }
        if (e.ty.k === "taggedUnion" && tagName) {
          const taggedFields = new Map<string, TermVal>();
          for (const [fnm, fv] of fields) {
            if (fnm !== "kind") taggedFields.set(`${tagName}.${fnm}`, fv);
          }
          return {
            smt: tag!,
            exact: allExact,
            havoced: anyHavoced,
            tag: tag!,
            tagExact,
            fields: taggedFields,
          };
        }
        return { smt: this.fresh("Int", "rec"), exact: allExact, havoced: anyHavoced, fields };
      }

      case "cStructLit": {
        for (let i = 0; i < e.fields.length; i++) {
          await this.checkExpr(e.fields[i]!.value, `${p}.f.${i}`, st);
          if (st.terminated) break;
        }
        return { smt: this.fresh("Int", "cstruct"), exact: false };
      }

      case "fieldGet": {
        const tv = await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const pp = placePathOf(e);
        if (pp && this.pathTypes.has(pp)) {
          return this.readPathVal(st, pp, e.ty);
        }
        const fv = tv.fields?.get(e.field);
        if (fv) return fv;
        return { smt: this.freshScalar(e.ty, e.field), exact: false };
      }

      case "optionSome": {
        const v = await this.checkExpr(e.value, `${p}.v`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return {
          smt: v.smt,
          exact: v.exact,
          havoced: v.havoced,
          optSome: "true",
          optSomeExact: true,
          optSomeHavoced: false,
          optVal: v,
        };
      }
      case "optionNone":
        return {
          smt: this.freshScalar(e.ty, "none"),
          exact: true,
          optSome: "false",
          optSomeExact: true,
          optSomeHavoced: false,
        };
      case "optionIsSome": {
        const tv = await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "false", exact: false };
        if (tv.optSome !== undefined) {
          return {
            smt: tv.optSome,
            exact: tv.optSomeExact ?? tv.exact,
            havoced: tv.optSomeHavoced ?? tv.havoced,
          };
        }
        return { smt: this.fresh("Bool", "isSome"), exact: false };
      }
      case "optionUnwrap": {
        const tv = await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        if (tv.optVal) return tv.optVal;
        const pp = placePathOf(e);
        if (pp) return this.readPathVal(st, pp, e.ty);
        return { smt: this.freshScalar(e.ty, "unwrap"), exact: false };
      }

      case "resultOk": {
        const v = await this.checkExpr(e.value, `${p}.v`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return {
          smt: v.smt,
          exact: v.exact,
          havoced: v.havoced,
          resOk: "true",
          resOkExact: true,
          resOkHavoced: false,
          resOkVal: v,
        };
      }
      case "resultErr": {
        const err = await this.checkExpr(e.error, `${p}.e`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return {
          smt: err.smt,
          exact: err.exact,
          havoced: err.havoced,
          resOk: "false",
          resOkExact: true,
          resOkHavoced: false,
          resErrVal: err,
        };
      }
      case "resultIsOk": {
        const tv = await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "false", exact: false };
        if (tv.resOk !== undefined) {
          return {
            smt: tv.resOk,
            exact: tv.resOkExact ?? tv.exact,
            havoced: tv.resOkHavoced ?? tv.havoced,
          };
        }
        return { smt: this.fresh("Bool", "isOk"), exact: false };
      }
      case "resultUnwrapOk": {
        const tv = await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        if (tv.resOkVal) return tv.resOkVal;
        const pp = placePathOf(e);
        if (pp) return this.readPathVal(st, pp, e.ty);
        return { smt: this.freshScalar(e.ty, "unwrapOk"), exact: false };
      }
      case "resultUnwrapErr": {
        const tv = await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        if (tv.resErrVal) return tv.resErrVal;
        const pp = placePathOf(e);
        if (pp) return this.readPathVal(st, pp, e.ty);
        return { smt: this.freshScalar(e.ty, "unwrapErr"), exact: false };
      }

      case "taggedKind": {
        const tv = await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return this.taggedKindFromVal(tv);
      }
      case "taggedFieldGet": {
        const tv = await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const pp = placePathOf(e);
        if (pp && this.pathTypes.has(pp)) return this.readPathVal(st, pp, e.ty);
        const fv = tv.fields?.get(`${e.tag}.${e.field}`) ?? tv.fields?.get(e.field);
        if (fv) return fv;
        return { smt: this.freshScalar(e.ty, e.field), exact: false };
      }

      case "vecCreate": {
        await this.checkExpr(e.cap, `${p}.cap`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return { smt: "0", exact: true, constVal: 0n, containerLen: "0", containerLenExact: true };
      }
      case "vecFilled": {
        const len = await this.checkExpr(e.len, `${p}.len`, st);
        if (st.terminated) return { smt: "0", exact: false };
        await this.checkExpr(e.value, `${p}.v`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return {
          smt: len.smt,
          exact: len.exact,
          havoced: len.havoced,
          containerLen: len.smt,
          containerLenExact: len.exact,
          containerLenHavoced: len.havoced,
        };
      }
      case "vecPop": {
        const tv = await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const cur = this.containerLenOf(e.target, tv, st);
        const nv = this.fresh("Int", "vpop", [0n, MAX_U32]);
        st.assumptions.push(`(= ${nv} (ite (> ${cur.smt} 0) (- ${cur.smt} 1) 0))`);
        this.updateContainerLen(e.target, st, nv, cur.exact, cur.havoced);
        const elemTy = e.ty.k === "option" ? e.ty.inner : e.ty;
        const optVal = this.allocFreshCalleeRet(elemTy, "pop");
        return {
          smt: optVal.smt,
          exact: false,
          optSome: `(> ${cur.smt} 0)`,
          optSomeExact: cur.exact,
          optSomeHavoced: cur.havoced,
          optVal,
        };
      }
      case "vecTryPush": {
        const tv = await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "false", exact: false };
        await this.checkExpr(e.value, `${p}.v`, st);
        if (st.terminated) return { smt: "false", exact: false };
        const cur = this.containerLenOf(e.target, tv, st);
        const ok = this.fresh("Bool", "trypush");
        const nv = this.fresh("Int", "vtrypush", [0n, MAX_U32]);
        st.assumptions.push(`(= ${nv} (ite ${ok} (+ ${cur.smt} 1) ${cur.smt}))`);
        this.updateContainerLen(e.target, st, nv, false, cur.havoced);
        return { smt: ok, exact: false };
      }
      case "vecSwapRemove": {
        const tv = await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const idx = await this.checkExpr(e.index, `${p}.i`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const cur = this.containerLenOf(e.target, tv, st);
        if (e.checked) {
          const ok = `(and (>= ${idx.smt} 0) (< ${idx.smt} ${cur.smt}))`;
          this.addObligation(
            "T002",
            "swapRemove index in bounds [0, length)",
            p,
            e.pos,
            e.range,
            st,
            ok,
            idx.exact && cur.exact,
            Boolean(idx.havoced || cur.havoced),
          );
          st.assumptions.push(ok);
        }
        const nv = this.fresh("Int", "vsrm", [0n, MAX_U32]);
        st.assumptions.push(`(= ${nv} (- ${cur.smt} 1))`);
        this.updateContainerLen(e.target, st, nv, cur.exact, cur.havoced);
        return { smt: this.freshScalar(e.ty, "srm"), exact: false };
      }
      case "sliceGet": {
        const tv = await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const idx = await this.checkExpr(e.index, `${p}.i`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const cur = this.containerLenOf(e.target, tv, st);
        if (e.checked) {
          const ok = `(and (>= ${idx.smt} 0) (< ${idx.smt} ${cur.smt}))`;
          this.addObligation(
            "T002",
            "index in bounds [0, length)",
            p,
            e.pos,
            e.range,
            st,
            ok,
            idx.exact && cur.exact,
            Boolean(idx.havoced || cur.havoced),
          );
          st.assumptions.push(ok);
        }
        // Container element values are not modeled -> always inexact.
        return this.allocFreshCalleeRet(e.ty, "elem");
      }
      case "borrowSlice": {
        const tv = await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const start = await this.checkExpr(e.start, `${p}.s`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const end = await this.checkExpr(e.end, `${p}.e`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const cur = this.containerLenOf(e.target, tv, st);
        if (e.checked) {
          const ok = `(and (>= ${start.smt} 0) (<= ${start.smt} ${end.smt}) (<= ${end.smt} ${cur.smt}))`;
          this.addObligation(
            "T002",
            "slice bounds 0 <= start <= end <= length",
            p,
            e.pos,
            e.range,
            st,
            ok,
            start.exact && end.exact && cur.exact,
            Boolean(start.havoced || end.havoced || cur.havoced),
          );
          st.assumptions.push(ok);
        }
        const lenSmt = `(- ${end.smt} ${start.smt})`;
        const exact = start.exact && end.exact;
        const havoced = Boolean(start.havoced || end.havoced);
        return {
          smt: lenSmt,
          exact,
          havoced,
          containerLen: lenSmt,
          containerLenExact: exact,
          containerLenHavoced: havoced,
        };
      }

      case "poolCreate": {
        await this.checkExpr(e.cap, `${p}.cap`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return { smt: "0", exact: true, containerLen: "0", containerLenExact: true };
      }
      case "poolInsert": {
        const tv = await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        await this.checkExpr(e.value, `${p}.v`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const cur = this.containerLenOf(e.target, tv, st);
        const nv = this.fresh("Int", "pinsert", [0n, MAX_U32]);
        st.assumptions.push(`(or (= ${nv} ${cur.smt}) (= ${nv} (+ ${cur.smt} 1)))`);
        this.updateContainerLen(e.target, st, nv, false, cur.havoced);
        return { smt: this.fresh("Int", "handle"), exact: false };
      }
      case "poolGet":
      case "poolHas":
      case "poolNextHandle": {
        await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        await this.checkExpr(e.handle, `${p}.h`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return this.allocFreshCalleeRet(e.ty, e.k);
      }
      case "poolRemove": {
        const tv = await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        await this.checkExpr(e.handle, `${p}.h`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const cur = this.containerLenOf(e.target, tv, st);
        const nv = this.fresh("Int", "premove", [0n, MAX_U32]);
        st.assumptions.push(`(= ${nv} (ite (> ${cur.smt} 0) (- ${cur.smt} 1) 0))`);
        this.updateContainerLen(e.target, st, nv, false, cur.havoced);
        return this.allocFreshCalleeRet(e.ty, "premove");
      }
      case "poolFirstHandle": {
        await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return this.allocFreshCalleeRet(e.ty, "pfirst");
      }

      case "arenaCreate": {
        await this.checkExpr(e.bytes, `${p}.b`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return { smt: this.fresh("Int", "arena"), exact: false };
      }
      case "arenaAlloc": {
        await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const len = await this.checkExpr(e.len, `${p}.len`, st);
        if (st.terminated) return { smt: "0", exact: false };
        await this.checkExpr(e.init, `${p}.init`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const bufVal: TermVal = {
          smt: len.smt,
          exact: len.exact,
          havoced: len.havoced,
          containerLen: len.smt,
          containerLenExact: len.exact,
          containerLenHavoced: len.havoced,
        };
        if (e.ty.k === "option") {
          return {
            smt: len.smt,
            exact: false,
            optSome: this.fresh("Bool", "arena_alloc_ok"),
            optSomeExact: false,
            optVal: bufVal,
          };
        }
        return bufVal;
      }
      case "arenaView": {
        await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const buf = await this.checkExpr(e.buf, `${p}.buf`, st);
        if (st.terminated) return { smt: "0", exact: false };
        const len = this.containerLenOf(e.buf, buf, st);
        return {
          smt: len.smt,
          exact: len.exact,
          havoced: len.havoced,
          containerLen: len.smt,
          containerLenExact: len.exact,
          containerLenHavoced: len.havoced,
        };
      }
      case "arenaMark": {
        await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return { smt: this.fresh("Int", "mark"), exact: false };
      }

      case "ringCreate": {
        await this.checkExpr(e.cap, `${p}.cap`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return { smt: this.fresh("Int", "ring"), exact: false };
      }
      case "ringPush": {
        await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "false", exact: false };
        await this.checkExpr(e.value, `${p}.v`, st);
        if (st.terminated) return { smt: "false", exact: false };
        return { smt: this.fresh("Bool", "rpush"), exact: false };
      }
      case "ringPop": {
        await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return this.allocFreshCalleeRet(e.ty, "rpop");
      }

      case "containerProp": {
        const tv = await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        if (e.prop === "length") {
          const len = this.containerLenOf(e.target, tv, st);
          return { smt: len.smt, exact: len.exact, havoced: len.havoced };
        }
        const v = this.fresh("Int", e.prop, [0n, MAX_U32]);
        if (e.prop === "capacity") {
          const len = this.containerLenOf(e.target, tv, st);
          st.assumptions.push(`(>= ${v} ${len.smt})`);
        }
        return { smt: v, exact: false };
      }

      case "call": {
        const argVals: TermVal[] = [];
        for (let i = 0; i < e.args.length; i++) {
          argVals.push(await this.checkExpr(e.args[i]!.expr, `${p}.a.${i}`, st));
          if (st.terminated) return { smt: "0", exact: false };
        }
        const callee = this.fnByName.get(e.fn);
        if (callee) {
          const leading = collectLeadingRequires(callee);
          if (leading.reqs.length > 0) {
            const preBindings = new Map<IrSlotId, TermVal>();
            callee.params.forEach((param, idx) => {
              const av = argVals[idx];
              if (av) preBindings.set(param.id, av);
            });
            const slotTypes = new Map<IrSlotId, StrictType>();
            for (const sl of callee.slots) slotTypes.set(sl.id, sl.ty);
            for (let k = 0; k <= leading.lastReq; k++) {
              const cs = callee.body[k]!;
              if (cs.k === "requires") {
                const cond = this.evalPureExpr(cs.cond, st, preBindings, true);
                this.addObligation(
                  "T004",
                  `requires for ${callee.sourceName}`,
                  p,
                  e.pos,
                  e.range,
                  st,
                  cond.smt,
                  cond.exact,
                  cond.havoced,
                  callee.name,
                );
                st.assumptions.push(cond.smt);
                st.pathExact &&= cond.exact;
                st.pathHavoced ||= Boolean(cond.havoced);
              } else {
                this.evalContractStmts([cs], st, preBindings, slotTypes);
              }
            }
          }
          // Havoc non-slice mutable arguments BEFORE evaluating callee `ensures` postconditions.
          for (const a of e.args) {
            if (isMutatingSliceArg(a)) {
              const pp = placePathOf(a.expr);
              if (pp) {
                const ty = this.pathTypes.get(pp) ?? unwrapBorrow(a.expr.ty);
                const disp = this.pathDisplay.get(pp) ?? pp;
                this.clearPathKeys(st, pp);
                this.initPath(st, pp, ty, disp, false, false);
                this.markPathInexact(st, pp);
              }
            }
          }
          const retTerm = this.allocFreshCalleeRet(e.ty, `${callee.sourceName}_ret`);
          if (callee.ensures.length > 0) {
            const calleeModPaths = getFnModPaths(callee);
            const postBindings = new Map<IrSlotId, TermVal>();
            callee.params.forEach((param, idx) => {
              const arg = e.args[idx];
              if (arg && isMutatingSliceArg(arg)) {
                const pp = placePathOf(arg.expr);
                if (pp) {
                  postBindings.set(param.id, this.readPathVal(st, pp, param.ty));
                  return;
                }
                postBindings.set(param.id, this.allocFreshCalleeRet(param.ty, `post_${param.name}`));
                return;
              }
              const paramPath = `s${param.id}`;
              let mutatedInCallee = false;
              for (const m of calleeModPaths) {
                if (pathIsInside(m, paramPath)) {
                  mutatedInCallee = true;
                  break;
                }
              }
              if (mutatedInCallee) {
                postBindings.set(param.id, this.allocFreshCalleeRet(param.ty, `post_${param.name}`));
                return;
              }
              const av = argVals[idx];
              if (av) postBindings.set(param.id, av);
            });
            for (const ens of callee.ensures) {
              const eBindings = new Map(postBindings);
              eBindings.set(ens.resultSlot, retTerm);
              const post = this.evalPureEnsuresBody(ens.body, st, eBindings);
              if (post) {
                st.assumptions.push(post.smt);
                st.pathExact &&= post.exact;
                st.pathHavoced ||= Boolean(post.havoced);
              }
            }
          }
          return retTerm;
        }
        return this.allocFreshCalleeRet(e.ty, "call");
      }

      case "cCall": {
        for (let i = 0; i < e.args.length; i++) {
          await this.checkExpr(e.args[i]!, `${p}.a.${i}`, st);
          if (st.terminated) return { smt: "0", exact: false };
        }
        return this.allocFreshCalleeRet(e.ty, "ccall");
      }
      case "ptrBox":
        await this.checkExpr(e.value, `${p}.v`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return { smt: this.fresh("Int", "ptr"), exact: false };
      case "ptrOffset":
        await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        await this.checkExpr(e.count, `${p}.c`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return { smt: this.fresh("Int", "ptr"), exact: false };
      case "ptrSlice":
        await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        await this.checkExpr(e.len, `${p}.len`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return this.allocFreshCalleeRet(e.ty, "pslice");
      case "ptrIsNull":
      case "ptrCast":
      case "ptrRead":
      case "ptrBorrow":
      case "ptrUnbox":
      case "cHandleGet":
        await this.checkExpr(e.target, `${p}.t`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return this.allocFreshCalleeRet(e.ty, e.k);
      case "cHandleCreate":
        await this.checkExpr(e.ptr, `${p}.p`, st);
        if (st.terminated) return { smt: "0", exact: false };
        return { smt: this.fresh("Int", "chandle"), exact: false };
      case "panic":
        if (this.contractContext) {
          this.addObligation(
            this.contractContext.kind,
            `${this.contractContext.label}: panic`,
            p,
            e.pos,
            undefined,
            st,
            "false",
            true,
          );
        }
        st.terminated = true;
        return { smt: this.freshScalar(e.ty, "panic"), exact: false };
      default:
        return { smt: this.freshScalar(e.ty, e.k), exact: false };
    }
  }

  private havocModPaths(
    modPaths: ReadonlySet<string>,
    st: SymState,
    exactKeepPath?: string,
  ): void {
    const pathsToHavoc = new Set<string>();
    for (const p of this.pathTypes.keys()) {
      for (const m of modPaths) {
        if (pathIsInside(p, m)) {
          pathsToHavoc.add(p);
          break;
        }
      }
    }
    // Havoc top-most affected paths first so subpaths get reinitialized cleanly.
    const sorted = [...pathsToHavoc].sort((a, b) => a.length - b.length);
    const done = new Set<string>();
    for (const p of sorted) {
      let covered = false;
      for (const d of done) {
        if (p.startsWith(`${d}.`) || p.startsWith(`${d}@`) || p.includes(`(${d})`)) {
          covered = true;
          break;
        }
      }
      if (covered) continue;
      done.add(p);
      const ty = this.pathTypes.get(p);
      if (!ty) continue;
      const disp = this.pathDisplay.get(p) ?? p;
      this.clearPathKeys(st, p);
      const markHavoced = p !== exactKeepPath;
      this.initPath(st, p, ty, `h_${disp}`, false, markHavoced);
    }
  }

  /** Synthesizes and SMT-verifies safe range auto-invariants for canonical counting `for` loops. */
  private async synthesizeCountingAutoInvariants(
    s: Extract<IrStmt, { readonly k: "for" }>,
    initSlot: IrSlotId,
    initBound: IntBound,
    initTerm: string,
    modPaths: ReadonlySet<string>,
    entrySt: SymState,
  ): Promise<{ readonly templates: string[]; readonly unitStep: boolean }> {
    if (!s.cond || !s.step || s.step.length !== 1) return { templates: [], unitStep: false };

    // Loop index must not be modified inside loop body.
    const bodyMods = collectModPathsFrom(s.body);
    if (bodyMods.has(`s${initSlot}`)) return { templates: [], unitStep: false };

    // Match canonical step: `i = i + k` or `i = i - k` with integer literal k > 0.
    const st0 = s.step[0]!;
    if (st0.k !== "assign" || st0.slot !== initSlot || st0.value.k !== "bin") {
      return { templates: [], unitStep: false };
    }
    const sb = st0.value;
    if (sb.op !== "+" && sb.op !== "-") return { templates: [], unitStep: false };
    if (sb.left.k !== "var" || sb.left.slot !== initSlot || sb.right.k !== "lit") {
      return { templates: [], unitStep: false };
    }
    const rawStep =
      typeof sb.right.value === "bigint"
        ? sb.right.value
        : typeof sb.right.value === "number" && Number.isInteger(sb.right.value)
          ? BigInt(sb.right.value)
          : undefined;
    if (rawStep === undefined || rawStep <= 0n) return { templates: [], unitStep: false };
    const step = sb.op === "+" ? rawStep : -rawStep;

    // Match condition: `(i [+|- c]) (<|<=|>|>=) bound` where bound mentions no loop-modified path.
    if (s.cond.k !== "bin") return { templates: [], unitStep: false };
    const cmp = s.cond.op;
    if (cmp !== "<" && cmp !== "<=" && cmp !== ">" && cmp !== ">=") {
      return { templates: [], unitStep: false };
    }

    let offset = 0n;
    const lhs = s.cond.left;
    if (lhs.k === "var" && lhs.slot === initSlot) {
      offset = 0n;
    } else if (
      lhs.k === "bin" &&
      (lhs.op === "+" || lhs.op === "-") &&
      lhs.left.k === "var" &&
      lhs.left.slot === initSlot &&
      lhs.right.k === "lit"
    ) {
      const cVal =
        typeof lhs.right.value === "bigint"
          ? lhs.right.value
          : typeof lhs.right.value === "number" && Number.isInteger(lhs.right.value)
            ? BigInt(lhs.right.value)
            : undefined;
      if (cVal === undefined) return { templates: [], unitStep: false };
      offset = lhs.op === "+" ? cVal : -cVal;
    } else {
      return { templates: [], unitStep: false };
    }

    if (exprMentionsAnyModPath(s.cond.right, modPaths)) return { templates: [], unitStep: false };

    const bound = this.evalPureExpr(s.cond.right, entrySt, undefined, true);
    if (!bound.exact) return { templates: [], unitStep: false };

    const iTest = this.fresh("Int", "auto_i", [initBound.lo, initBound.hi]);
    const mkCond = (iv: string): string =>
      `(${cmp} ${offset === 0n ? iv : offset > 0n ? `(+ ${iv} ${smtInt(offset)})` : `(- ${iv} ${smtInt(-offset)})`} ${bound.smt})`;
    const nextI = step > 0n ? `(+ ${iTest} ${smtInt(step)})` : `(- ${iTest} ${smtInt(-step)})`;

    const candidates: ((iv: string) => string)[] = [];
    if (step > 0n && (cmp === "<" || cmp === "<=")) {
      candidates.push((iv) => `(>= ${iv} ${initTerm})`);
      const shift = offset - step;
      const shifted = (iv: string) =>
        shift === 0n ? iv : shift > 0n ? `(+ ${iv} ${smtInt(shift)})` : `(- ${iv} ${smtInt(-shift)})`;
      candidates.push((iv) => `(or (= ${iv} ${initTerm}) (${cmp} ${shifted(iv)} ${bound.smt}))`);
    } else if (step < 0n && (cmp === ">" || cmp === ">=")) {
      const kAbs = -step;
      candidates.push((iv) => `(<= ${iv} ${initTerm})`);
      const shift = offset + kAbs;
      const shifted = (iv: string) =>
        shift === 0n ? iv : shift > 0n ? `(+ ${iv} ${smtInt(shift)})` : `(- ${iv} ${smtInt(-shift)})`;
      candidates.push((iv) => `(or (= ${iv} ${initTerm}) (${cmp} ${shifted(iv)} ${bound.smt}))`);
    }
    if (candidates.length === 0) return { templates: [], unitStep: false };

    const baseCtx = entrySt.assumptions.length ? `(and ${entrySt.assumptions.join(" ")})` : "true";
    const queries: SmtQuery[] = [];
    for (const cFn of candidates) {
      queries.push({ assertion: `(and ${baseCtx} (not ${cFn(initTerm)}))` });
      queries.push({
        assertion: `(and ${baseCtx} ${cFn(iTest)} ${mkCond(iTest)} ${inBounds(nextI, initBound.lo, initBound.hi)} (not ${cFn(nextI)}))`,
      });
    }
    const res = await runSmtBatch(this.preamble.join("\n"), queries, {
      timeoutMs: 1000,
      logic: this.nonLinear ? "QF_NIA" : "QF_LIA",
    });
    const accepted: string[] = [];
    const ph = `__I_s${initSlot}__`;
    for (let k = 0; k < candidates.length; k++) {
      if (res[k * 2]?.status === "unsat" && res[k * 2 + 1]?.status === "unsat") {
        accepted.push(candidates[k]!(ph));
      }
    }
    return { templates: accepted, unitStep: step === 1n || step === -1n };
  }

  private async evalInvariantCond(
    inv: IrLoopInvariant,
    invPath: string,
    st: SymState,
    emitSubObligations: boolean,
  ): Promise<{ readonly val: TermVal; readonly st: SymState }> {
    if (!emitSubObligations && (!inv.pre || inv.pre.length === 0)) {
      return { val: this.evalPureExpr(inv.cond, st, undefined, true), st };
    }
    const subSt = cloneState(st);
    if (emitSubObligations) {
      return this.withContractContext({ kind: "T010", label: "invariant" }, async () => {
        if (inv.pre && inv.pre.length > 0) {
          await this.checkStmts(inv.pre, `${invPath}.pre`, subSt);
        }
        const val = await this.checkExpr(inv.cond, `${invPath}.c`, subSt);
        return { val, st: subSt };
      });
    }
    const baseLen = st.assumptions.length;
    const savedOblLen = this.obligations.length;
    const savedIntLen = this.internalNoMinDivQueries.length;
    try {
      if (inv.pre && inv.pre.length > 0) {
        await this.checkStmts(inv.pre, `${invPath}.pre`, subSt);
      }
    } finally {
      this.obligations.length = savedOblLen;
      this.internalNoMinDivQueries.length = savedIntLen;
    }
    const val = this.evalPureExpr(inv.cond, subSt, undefined, true);
    for (let i = baseLen; i < subSt.assumptions.length; i++) {
      st.assumptions.push(subSt.assumptions[i]!);
    }
    return { val, st };
  }

  private async checkLoop(
    s: Extract<IrStmt, { readonly k: "while" | "doWhile" | "for" }>,
    p: string,
    st: SymState,
  ): Promise<void> {
    const isFor = s.k === "for";
    const isDo = s.k === "doWhile";
    const invs = s.invariants ?? [];

    // 1. Run `for` initializer and capture canonical counting slot if present.
    let initSlot: IrSlotId | undefined;
    let initBound: IntBound | undefined;
    let initTerm: string | undefined;
    if (isFor && s.init && s.init.length > 0) {
      await this.checkStmts(s.init, `${p}.i`, st);
      if (st.terminated) return;
      if (s.init.length === 1) {
        const i0 = s.init[0]!;
        if (i0.k === "let" && i0.init) {
          const b = intBoundOf(i0.ty);
          const v = st.env.get(`val:s${i0.slot}`);
          if (b && v !== undefined && !st.inexact.has(`val:s${i0.slot}`) && !st.havoced.has(`val:s${i0.slot}`)) {
            initSlot = i0.slot;
            initBound = b;
            initTerm = v;
          }
        } else if (i0.k === "assign") {
          const b = intBoundOf(i0.ty);
          const v = st.env.get(`val:s${i0.slot}`);
          if (b && v !== undefined && !st.inexact.has(`val:s${i0.slot}`) && !st.havoced.has(`val:s${i0.slot}`)) {
            initSlot = i0.slot;
            initBound = b;
            initTerm = v;
          }
        }
      }
    }

    // 2. Check explicit invariant base cases on loop entry.
    for (let ii = 0; ii < invs.length; ii++) {
      const inv = invs[ii]!;
      const ip = `${p}.inv.${ii}`;
      const res = await this.evalInvariantCond(inv, ip, st, true);
      if (!res.st.terminated) {
        this.addObligation("T010", "invariant (entry)", ip, inv.pos, inv.range, res.st, res.val.smt, res.val.exact, res.val.havoced);
      }
    }

    // 3. Collect all paths modified inside loop body/step/cond/condPre.
    const loopStmts: IrStmt[] = [...s.body];
    if (isFor && s.step) loopStmts.push(...s.step);
    if (isDo && s.condPre) loopStmts.push(...s.condPre);
    const condExprAll = isFor ? s.cond : s.cond;
    const modPaths = collectModPathsFrom(loopStmts, condExprAll ? [condExprAll] : undefined);
    const condModPaths = collectModPathsFrom(
      isDo && s.condPre ? s.condPre : [],
      condExprAll ? [condExprAll] : undefined,
    );

    // 4. Synthesize + SMT-verify auto-invariants for canonical counting `for` loops.
    let autoTemplates: string[] = [];
    let keepCounterExact = false;
    if (isFor && initSlot !== undefined && initBound && initTerm) {
      const synth = await this.synthesizeCountingAutoInvariants(
        s,
        initSlot,
        initBound,
        initTerm,
        modPaths,
        st,
      );
      autoTemplates = synth.templates;
      keepCounterExact = synth.unitStep && autoTemplates.length > 0 && !stmtsContainEarlyExit(s.body);
    }

    // 5. Havoc modified paths for an arbitrary iteration.
    const loopSt = cloneState(st);
    this.havocModPaths(modPaths, loopSt, keepCounterExact ? `s${initSlot}` : undefined);
    if (initSlot !== undefined && autoTemplates.length > 0) {
      const hv = loopSt.env.get(`val:s${initSlot}`);
      if (hv) {
        const ph = `__I_s${initSlot}__`;
        for (const tmpl of autoTemplates) loopSt.assumptions.push(tmpl.replaceAll(ph, hv));
      }
    }

    // Assume explicit invariants at loop header for `while` / `for` (and before body on `doWhile`).
    for (let ii = 0; ii < invs.length; ii++) {
      const inv = invs[ii]!;
      const ip = `${p}.inv.${ii}`;
      const res = await this.evalInvariantCond(inv, ip, loopSt, false);
      loopSt.assumptions.push(res.val.smt);
      if (!res.val.exact) loopSt.pathExact = false;
      if (res.val.havoced) loopSt.pathHavoced = true;
    }

    // 6. Check loop condition at header (`while` / `for`) BEFORE cloning exit/body states so condition side effects propagate.
    const condExpr = isFor ? s.cond : isDo ? undefined : s.cond;
    let condVal: TermVal = { smt: "true", exact: true };
    let exitFalseSt: SymState;
    let bodySt: SymState;
    if (!isDo && condExpr) {
      condVal = await this.checkExpr(condExpr, `${p}.c`, loopSt);
      exitFalseSt = cloneState(loopSt);
      bodySt = cloneState(loopSt);
      if (!loopSt.terminated) {
        exitFalseSt.assumptions.push(`(not ${condVal.smt})`);
        exitFalseSt.pathExact &&= condVal.exact;
        exitFalseSt.pathHavoced ||= Boolean(condVal.havoced);
        bodySt.assumptions.push(condVal.smt);
        bodySt.pathExact &&= condVal.exact;
        bodySt.pathHavoced ||= Boolean(condVal.havoced);
      }
    } else if (!isDo && !condExpr) {
      exitFalseSt = cloneState(loopSt);
      exitFalseSt.terminated = true;
      bodySt = cloneState(loopSt);
    } else {
      exitFalseSt = cloneState(loopSt);
      bodySt = cloneState(loopSt);
    }

    // 7. Symbolically execute loop body.
    const breaks: SymState[] = [];
    const continues: SymState[] = [];
    this.jumpFrames.push({ breaks, continues });
    this.loopDepth++;
    try {
      await this.checkStmts(s.body, `${p}.b`, bodySt);
    } finally {
      this.loopDepth--;
      this.jumpFrames.pop();
    }

    // 8. Check back-edges (continues + body fallthrough): step + invariant (step).
    const backEdges: SymState[] = [...continues];
    if (!bodySt.terminated) backEdges.push(bodySt);
    const doCondMutates = isDo && ((s.condPre && s.condPre.length > 0) || condModPaths.size > 0);
    for (const be of backEdges) {
      if (isFor && s.step && s.step.length > 0) {
        await this.checkStmts(s.step, `${p}.u`, be);
        if (be.terminated) continue;
      }
      if (isDo) {
        // In emit-c-core.ts doWhile checks invariants right before condPre/cond on back-edge.
        for (let ii = 0; ii < invs.length; ii++) {
          const inv = invs[ii]!;
          const ip = `${p}.inv.${ii}`;
          const res = await this.evalInvariantCond(inv, ip, be, true);
          if (!res.st.terminated) {
            this.addObligation("T010", "invariant (step)", ip, inv.pos, inv.range, res.st, res.val.smt, res.val.exact, res.val.havoced);
          }
        }
        if (s.condPre && s.condPre.length > 0) {
          await this.checkStmts(s.condPre, `${p}.cp`, be);
          if (be.terminated) continue;
        }
        const dc = await this.checkExpr(s.cond, `${p}.c`, be);
        if (be.terminated) continue;
        be.assumptions.push(dc.smt);
        be.pathExact &&= dc.exact;
        be.pathHavoced ||= Boolean(dc.havoced);
        if (doCondMutates) {
          // `emit-c-core.ts` re-checks invariants on the next iteration header after `condPre`/`cond` mutates state.
          for (let ii = 0; ii < invs.length; ii++) {
            const inv = invs[ii]!;
            const ip = `${p}.inv.${ii}`;
            const res = await this.evalInvariantCond(inv, ip, be, true);
            if (!res.st.terminated) {
              this.addObligation("T010", "invariant (post-cond)", ip, inv.pos, inv.range, res.st, res.val.smt, res.val.exact, res.val.havoced);
            }
          }
        }
      } else {
        for (let ii = 0; ii < invs.length; ii++) {
          const inv = invs[ii]!;
          const ip = `${p}.inv.${ii}`;
          const res = await this.evalInvariantCond(inv, ip, be, true);
          if (!res.st.terminated) {
            this.addObligation("T010", "invariant (step)", ip, inv.pos, inv.range, res.st, res.val.smt, res.val.exact, res.val.havoced);
          }
        }
      }
    }

    // 9. Post-loop exit state.
    if (isDo && breaks.length === 0 && backEdges.length === 0) {
      st.terminated = true;
    } else if (breaks.length > 0 || isDo) {
      this.havocModPaths(modPaths, st);
      if (
        breaks.length > 0 &&
        (exitFalseSt.terminated ||
          (!isDo && condVal.smt === "true") ||
          (isDo && this.evalPureExpr(s.cond, st, undefined, false).smt === "true"))
      ) {
        if (breaks.some((b) => !b.pathExact)) st.pathExact = false;
        if (breaks.some((b) => b.pathHavoced)) st.pathHavoced = true;
      }
      if (isDo && breaks.length === 0 && !doCondMutates) {
        for (let ii = 0; ii < invs.length; ii++) {
          const inv = invs[ii]!;
          const res = await this.evalInvariantCond(inv, `${p}.inv.${ii}`, st, false);
          st.assumptions.push(res.val.smt);
          if (!res.val.exact) st.pathExact = false;
          if (res.val.havoced) st.pathHavoced = true;
        }
        const dc = this.evalPureExpr(s.cond, st, undefined, true);
        st.assumptions.push(`(not ${dc.smt})`);
        if (!dc.exact) st.pathExact = false;
        if (dc.havoced) st.pathHavoced = true;
      }
    } else if (exitFalseSt.terminated) {
      st.terminated = true;
    } else {
      st.env = exitFalseSt.env;
      st.inexact = exitFalseSt.inexact;
      st.havoced = exitFalseSt.havoced;
      st.assumptions = exitFalseSt.assumptions;
      st.pathExact = exitFalseSt.pathExact;
      st.pathHavoced = exitFalseSt.pathHavoced;
    }
  }

  private async checkEnsuresAtReturn(retVal: TermVal | undefined, st: SymState): Promise<void> {
    if (this.fn.ensures.length === 0) return;
    const savedReturns = this.ensuresReturns;
    for (let ei = 0; ei < this.fn.ensures.length; ei++) {
      const ens = this.fn.ensures[ei]!;
      const ep = `ens.${ei}`;
      const ensSt = cloneState(st);
      if (retVal && this.fn.ret.k !== "void" && this.fn.ret.k !== "never") {
        const slot = this.slotById.get(ens.resultSlot);
        this.bindPathFromVal(
          ensSt,
          `s${ens.resultSlot}`,
          slot?.ty ?? this.fn.ret,
          retVal,
          slot?.name ?? "__ret",
          false,
        );
      }
      const collected: { readonly st: SymState; readonly val: TermVal }[] = [];
      const savedOblLen = this.obligations.length;
      this.ensuresReturns = collected;
      try {
        await this.withContractContext({ kind: "T005", label: "ensures" }, () =>
          this.checkStmts(ens.body, `${ep}.b`, ensSt),
        );
      } finally {
        this.ensuresReturns = savedReturns;
      }
      const emittedPanicT005 = this.obligations.slice(savedOblLen).some((o) => o.kind === "T005");
      if (collected.length === 0) {
        if (!emittedPanicT005) {
          this.addObligation("T005", "ensures postcondition", ep, ens.pos, ens.range, ensSt, "false", false, false);
        }
      } else {
        for (const item of collected) {
          this.addObligation(
            "T005",
            "ensures postcondition",
            ep,
            ens.pos,
            ens.range,
            item.st,
            item.val.smt,
            item.val.exact,
            item.val.havoced,
          );
        }
      }
    }
  }

  private async checkStmts(stmts: readonly IrStmt[], prefix: string, st: SymState): Promise<void> {
    for (let i = 0; i < stmts.length; i++) {
      if (st.terminated) break;
      await this.checkStmt(stmts[i]!, `${prefix}.${i}`, st);
    }
  }

  private async checkStmt(s: IrStmt, p: string, st: SymState): Promise<void> {
    if (st.terminated) return;
    switch (s.k) {
      case "drop":
      case "dropField":
      case "resourceDrop":
        return;

      case "let": {
        const slot = this.slotById.get(s.slot);
        const name = slot?.name ?? `s${s.slot}`;
        if (s.init) {
          const v = await this.checkExpr(s.init, `${p}.init`, st);
          if (st.terminated) return;
          this.bindPathFromVal(st, `s${s.slot}`, s.ty, v, name, this.loopDepth === 0);
        } else {
          this.initPath(st, `s${s.slot}`, s.ty, name, false, false);
        }
        return;
      }

      case "assign": {
        const v = await this.checkExpr(s.value, `${p}.v`, st);
        if (st.terminated) return;
        const slot = this.slotById.get(s.slot);
        this.bindPathFromVal(st, `s${s.slot}`, s.ty, v, slot?.name ?? `s${s.slot}`, false);
        return;
      }

      case "fieldAssign": {
        await this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        const v = await this.checkExpr(s.value, `${p}.v`, st);
        if (st.terminated) return;
        const base = placePathOf(s.target);
        if (base) {
          const fp = `${base}.${s.field}`;
          const disp = this.pathDisplay.get(fp) ?? `${base}.${s.field}`;
          this.bindPathFromVal(st, fp, s.ty, v, disp, false);
        }
        return;
      }

      case "expr": {
        await this.checkExpr(s.expr, `${p}.x`, st);
        return;
      }

      case "vecPush": {
        const tv = await this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        await this.checkExpr(s.value, `${p}.v`, st);
        if (st.terminated) return;
        const cur = this.containerLenOf(s.target, tv, st);
        const nv = this.fresh("Int", "vpush", [0n, MAX_U32]);
        st.assumptions.push(`(= ${nv} (+ ${cur.smt} 1))`);
        this.updateContainerLen(s.target, st, nv, cur.exact, cur.havoced);
        return;
      }

      case "vecReserve": {
        await this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        await this.checkExpr(s.minCap, `${p}.m`, st);
        return;
      }

      case "vecExtendFromSlice": {
        const tv = await this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        const sv = await this.checkExpr(s.src, `${p}.s`, st);
        if (st.terminated) return;
        const cur = this.containerLenOf(s.target, tv, st);
        const sl = this.containerLenOf(s.src, sv, st);
        const nv = this.fresh("Int", "vext", [0n, MAX_U32]);
        st.assumptions.push(`(= ${nv} (+ ${cur.smt} ${sl.smt}))`);
        this.updateContainerLen(
          s.target,
          st,
          nv,
          cur.exact && sl.exact,
          cur.havoced || sl.havoced,
        );
        return;
      }

      case "vecClear":
      case "poolClear": {
        await this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        this.updateContainerLen(s.target, st, "0", true, false);
        return;
      }

      case "sliceSet": {
        const tv = await this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        const idx = await this.checkExpr(s.index, `${p}.i`, st);
        if (st.terminated) return;
        await this.checkExpr(s.value, `${p}.v`, st);
        if (st.terminated) return;
        const cur = this.containerLenOf(s.target, tv, st);
        if (s.checked) {
          const ok = `(and (>= ${idx.smt} 0) (< ${idx.smt} ${cur.smt}))`;
          this.addObligation(
            "T002",
            "index in bounds [0, length)",
            p,
            s.pos,
            s.range,
            st,
            ok,
            idx.exact && cur.exact,
            Boolean(idx.havoced || cur.havoced),
          );
          st.assumptions.push(ok);
        }
        return;
      }

      case "sliceFill": {
        await this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        await this.checkExpr(s.value, `${p}.v`, st);
        return;
      }

      case "sliceCopyFrom": {
        const tv = await this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        const sv = await this.checkExpr(s.src, `${p}.s`, st);
        if (st.terminated) return;
        const dstLen = this.containerLenOf(s.target, tv, st);
        const srcLen = this.containerLenOf(s.src, sv, st);
        if (s.checked !== false) {
          const ok = `(= ${dstLen.smt} ${srcLen.smt})`;
          this.addObligation(
            "T002",
            "copyFrom length match (dst.length === src.length)",
            p,
            s.pos,
            s.range,
            st,
            ok,
            dstLen.exact && srcLen.exact,
            dstLen.havoced || srcLen.havoced,
          );
          st.assumptions.push(ok);
        }
        return;
      }

      case "poolSet": {
        await this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        await this.checkExpr(s.handle, `${p}.h`, st);
        if (st.terminated) return;
        await this.checkExpr(s.value, `${p}.v`, st);
        return;
      }

      case "arenaReset":
        await this.checkExpr(s.target, `${p}.t`, st);
        return;

      case "arenaRewind":
        await this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        await this.checkExpr(s.mark, `${p}.m`, st);
        return;

      case "resourceInit":
        await this.checkExpr(s.value, `${p}.v`, st);
        if (st.terminated) return;
        if (s.ctx) await this.checkExpr(s.ctx, `${p}.c`, st);
        return;

      case "ptrWrite":
        await this.checkExpr(s.target, `${p}.t`, st);
        if (st.terminated) return;
        await this.checkExpr(s.value, `${p}.v`, st);
        return;

      case "requires": {
        const cond = await this.withContractContext({ kind: "T004", label: "requires" }, () =>
          this.checkExpr(s.cond, `${p}.c`, st),
        );
        if (st.terminated) return;
        st.assumptions.push(cond.smt);
        st.pathExact &&= cond.exact;
        st.pathHavoced ||= Boolean(cond.havoced);
        return;
      }

      case "if": {
        const cond = await this.checkExpr(s.cond, `${p}.c`, st);
        if (st.terminated) return;
        const baseLen = st.assumptions.length;
        const thenSt = cloneState(st);
        thenSt.assumptions.push(cond.smt);
        thenSt.pathExact &&= cond.exact;
        thenSt.pathHavoced ||= Boolean(cond.havoced);
        await this.checkStmts(s.then, `${p}.t`, thenSt);
        const elseSt = cloneState(st);
        elseSt.assumptions.push(`(not ${cond.smt})`);
        elseSt.pathExact &&= cond.exact;
        elseSt.pathHavoced ||= Boolean(cond.havoced);
        if (s.else) await this.checkStmts(s.else, `${p}.e`, elseSt);
        this.joinInto(st, thenSt, elseSt, cond.smt, baseLen, cond.exact, Boolean(cond.havoced));
        return;
      }

      case "while":
      case "doWhile":
      case "for":
        await this.checkLoop(s, p, st);
        return;

      case "switch": {
        const disc = await this.checkExpr(s.disc, `${p}.d`, st);
        if (st.terminated) return;
        const discTy = unwrapBorrow(s.disc.ty);
        const branchStates: SymState[] = [];
        let seenDefault = false;
        let prevFall: SymState | undefined;
        const joinPair = (a: SymState, b: SymState): SymState => {
          const merged = cloneState(st);
          const dummy = this.fresh("Bool", "sw_br");
          this.joinInto(merged, a, b, dummy, st.assumptions.length, disc.exact, Boolean(disc.havoced));
          return merged;
        };

        // Pre-compute every non-default case predicate so `default:` (even when placed before later `case` clauses)
        // accurately assumes the negation of ALL non-default cases.
        const caseInfo: ({ readonly disj: string; readonly exact: boolean; readonly havoced: boolean } | undefined)[] =
          new Array(s.cases.length);
        const allNonDefaultNegs: string[] = [];
        let allNonDefaultExact = true;
        let allNonDefaultHavoced = false;
        const valEvalSt = cloneState(st);
        for (let ci = 0; ci < s.cases.length; ci++) {
          const c = s.cases[ci]!;
          if (c.isDefault) continue;
          const caseConds: string[] = [];
          let cExact = disc.exact;
          let cHavoced = Boolean(disc.havoced);
          for (let vi = 0; vi < c.values.length; vi++) {
            const cv = await this.checkExpr(c.values[vi]!, `${p}.cv.${ci}.${vi}`, valEvalSt);
            const canEq = isIntType(discTy) || discTy.k === "bool" || isStrTagType(discTy);
            const eq = canEq ? `(= ${disc.smt} ${cv.smt})` : this.fresh("Bool", "case_eq");
            caseConds.push(eq);
            if (!canEq || !cv.exact) cExact = false;
            if (cv.havoced) cHavoced = true;
          }
          if (caseConds.length > 0) {
            const disj = caseConds.length === 1 ? caseConds[0]! : `(or ${caseConds.join(" ")})`;
            caseInfo[ci] = { disj, exact: cExact, havoced: cHavoced };
            allNonDefaultNegs.push(`(not ${disj})`);
            if (!cExact) allNonDefaultExact = false;
            if (cHavoced) allNonDefaultHavoced = true;
          }
        }

        const priorNegs: string[] = [];
        let priorExact = true;
        let priorHavoced = false;
        for (let ci = 0; ci < s.cases.length; ci++) {
          const c = s.cases[ci]!;
          const directSt = cloneState(st);
          if (c.isDefault) {
            seenDefault = true;
            for (const neg of allNonDefaultNegs) directSt.assumptions.push(neg);
            directSt.pathExact &&= allNonDefaultExact;
            directSt.pathHavoced ||= allNonDefaultHavoced;
          } else {
            for (const neg of priorNegs) directSt.assumptions.push(neg);
            directSt.pathExact &&= priorExact;
            directSt.pathHavoced ||= priorHavoced;
            const info = caseInfo[ci];
            if (info) {
              directSt.assumptions.push(info.disj);
              directSt.pathExact &&= info.exact;
              directSt.pathHavoced ||= info.havoced;
              priorNegs.push(`(not ${info.disj})`);
              if (!info.exact) priorExact = false;
              if (info.havoced) priorHavoced = true;
            }
          }
          const clSt = prevFall ? joinPair(prevFall, directSt) : directSt;
          prevFall = undefined;
          const swBreaks: SymState[] = [];
          this.jumpFrames.push({ breaks: swBreaks });
          try {
            await this.checkStmts(c.body, `${p}.c.${ci}`, clSt);
          } finally {
            this.jumpFrames.pop();
          }
          for (const br of swBreaks) {
            br.terminated = false;
            branchStates.push(br);
          }
          if (!clSt.terminated) {
            if (c.fallthrough) prevFall = clSt;
            else branchStates.push(clSt);
          }
        }
        if (prevFall) branchStates.push(prevFall);
        if (!seenDefault) {
          const noMatchSt = cloneState(st);
          for (const neg of allNonDefaultNegs) noMatchSt.assumptions.push(neg);
          noMatchSt.pathExact &&= allNonDefaultExact;
          noMatchSt.pathHavoced ||= allNonDefaultHavoced;
          branchStates.push(noMatchSt);
        }
        if (branchStates.length === 0) {
          st.terminated = true;
          return;
        }
        let acc = branchStates[0]!;
        for (let i = 1; i < branchStates.length; i++) acc = joinPair(acc, branchStates[i]!);
        st.env = acc.env;
        st.inexact = acc.inexact;
        st.havoced = acc.havoced;
        st.assumptions = acc.assumptions;
        st.pathExact = acc.pathExact;
        st.pathHavoced = acc.pathHavoced;
        st.terminated = false;
        return;
      }

      case "break": {
        const frame = this.jumpFrames.at(-1);
        frame?.breaks.push(cloneState(st));
        st.terminated = true;
        return;
      }

      case "continue": {
        for (let i = this.jumpFrames.length - 1; i >= 0; i--) {
          if (this.jumpFrames[i]!.continues) {
            this.jumpFrames[i]!.continues!.push(cloneState(st));
            break;
          }
        }
        st.terminated = true;
        return;
      }

      case "return": {
        if (this.ensuresReturns) {
          const val = s.value
            ? await this.checkExpr(s.value, `${p}.v`, st)
            : ({ smt: "false", exact: true } as const);
          if (!st.terminated) {
            this.ensuresReturns.push({ st: cloneState(st), val });
          }
          st.terminated = true;
          return;
        }
        const retVal = s.value ? await this.checkExpr(s.value, `${p}.v`, st) : undefined;
        if (!st.terminated) {
          await this.checkEnsuresAtReturn(retVal, st);
        }
        st.terminated = true;
        return;
      }
    }
  }

  async run(): Promise<void> {
    const st: SymState = {
      terminated: false,
      env: new Map(),
      inexact: new Set(),
      havoced: new Set(),
      assumptions: [],
      modelVars: new Map(),
      pathExact: true,
      pathHavoced: false,
    };
    for (const p of this.fn.params) {
      this.initPath(st, `s${p.id}`, p.ty, p.name, true, false);
    }
    await this.checkStmts(this.fn.body, "s", st);
    if (!st.terminated) {
      await this.checkEnsuresAtReturn(undefined, st);
    }
  }
}

// ---- Cache (`.triad-cache/prove.json`, D7)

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

function leadingContractHasTrap(
  fn: IrFn,
  leading: LeadingRequiresInfo,
  cleared: ReadonlySet<string>,
  trapFreeFns?: ReadonlySet<string>,
): boolean {
  let hasTrap = false;
  const walker = createRtTrapWalker(
    cleared,
    () => {
      hasTrap = true;
    },
    {
      onOpaqueInContract: () => {
        hasTrap = true;
      },
      alwaysWalkClearedContracts: true,
      leadingReq: { indices: leading.reqIndices, cleared: true },
      ...(trapFreeFns ? { trapFreeFns } : {}),
    },
  );
  walker.walkStmts(fn.body.slice(0, leading.lastReq + 1), "s");
  return hasTrap;
}

function jsonWithBigInt(v: unknown): string {
  return JSON.stringify(v, (_k, val) => {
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

function computeIrFnCacheKey(
  fn: IrFn,
  fnByName: ReadonlyMap<string, IrFn>,
  solverId: string,
  timeoutMs: number,
): string {
  const seen = new Set<string>();
  const calleeContracts: [string, unknown][] = [];
  const queue: IrFn[] = [fn];
  seen.add(fn.name);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const calledName of collectDirectCalledFnNames(cur)) {
      if (seen.has(calledName)) continue;
      seen.add(calledName);
      const target = fnByName.get(calledName);
      if (!target) continue;
      const modPaths = getFnModPaths(target);
      const mutatedParamPaths = target.params
        .map((p) => `s${p.id}`)
        .filter((pp) => {
          for (const m of modPaths) {
            if (pathIsInside(m, pp)) return true;
          }
          return false;
        })
        .sort();
      const targetLeading = collectLeadingRequires(target);
      calleeContracts.push([
        target.name,
        {
          params: target.params,
          ret: target.ret,
          requires: targetLeading.lastReq >= 0 ? target.body.slice(0, targetLeading.lastReq + 1) : [],
          ensures: target.ensures,
          mutatedParamPaths,
        },
      ]);
      queue.push(target);
    }
  }
  calleeContracts.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return createHash("sha256")
    .update(
      jsonWithBigInt({
        v: PROVE_VERSION,
        solverId,
        timeoutMs,
        fn: {
          name: fn.name,
          sourceName: fn.sourceName,
          layer: fn.layer,
          params: fn.params,
          ret: fn.ret,
          slots: fn.slots,
          ensures: fn.ensures,
          body: fn.body,
        },
        calleeContracts,
      }),
    )
    .digest("hex");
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

function forEachLoopInvariant(
  stmts: readonly IrStmt[],
  prefix: string,
  visit: (ip: string, inv: IrLoopInvariant) => void,
): void {
  for (let i = 0; i < stmts.length; i++) {
    const s = stmts[i]!;
    const p = `${prefix}.${i}`;
    switch (s.k) {
      case "if":
        forEachLoopInvariant(s.then, `${p}.t`, visit);
        if (s.else) forEachLoopInvariant(s.else, `${p}.e`, visit);
        break;
      case "while":
        s.invariants?.forEach((inv, ii) => visit(`${p}.inv.${ii}`, inv));
        forEachLoopInvariant(s.body, `${p}.b`, visit);
        break;
      case "doWhile":
        s.invariants?.forEach((inv, ii) => visit(`${p}.inv.${ii}`, inv));
        forEachLoopInvariant(s.body, `${p}.b`, visit);
        if (s.condPre) forEachLoopInvariant(s.condPre, `${p}.cp`, visit);
        break;
      case "for":
        if (s.init) forEachLoopInvariant(s.init, `${p}.i`, visit);
        s.invariants?.forEach((inv, ii) => visit(`${p}.inv.${ii}`, inv));
        if (s.step) forEachLoopInvariant(s.step, `${p}.u`, visit);
        forEachLoopInvariant(s.body, `${p}.b`, visit);
        break;
      case "switch":
        s.cases.forEach((c, ci) => forEachLoopInvariant(c.body, `${p}.c.${ci}`, visit));
        break;
    }
  }
}

function filterContractProvedPaths(
  provedPaths: Set<string>,
  clearedTrapKeys: Set<string>,
  unprovedPaths: ReadonlySet<string>,
  fn?: IrFn,
  trapFreeFns?: ReadonlySet<string>,
): boolean {
  let changed = false;
  const blockPath = (pk: string): void => {
    if (provedPaths.delete(pk)) changed = true;
    if (clearedTrapKeys.delete(`T005@${pk}`)) changed = true;
    if (clearedTrapKeys.delete(`T010@${pk}`)) changed = true;
  };
  if (unprovedPaths.size > 0) {
    const hasUnprovedSub = (prefix: string): boolean => {
      const dot = `${prefix}.`;
      for (const up of unprovedPaths) {
        if (up.startsWith(dot)) return true;
      }
      return false;
    };
    for (const pk of [...provedPaths]) {
      if ((/^ens\.\d+$/.test(pk) || /\.inv\.\d+$/.test(pk)) && hasUnprovedSub(pk)) {
        blockPath(pk);
      }
    }
  }
  if (fn) {
    for (let ei = 0; ei < fn.ensures.length; ei++) {
      const pk = `ens.${ei}`;
      if (!provedPaths.has(pk) && !clearedTrapKeys.has(`T005@${pk}`)) continue;
      const ens = fn.ensures[ei]!;
      if (subtreeHasNonEliminatedTrap("stmts", ens.body, `${pk}.b`, clearedTrapKeys, trapFreeFns)) {
        blockPath(pk);
      }
    }
    let hasInv = false;
    for (const pk of provedPaths) {
      if (/\.inv\.\d+$/.test(pk)) {
        hasInv = true;
        break;
      }
    }
    if (!hasInv) {
      for (const ck of clearedTrapKeys) {
        if (ck.startsWith("T010@")) {
          hasInv = true;
          break;
        }
      }
    }
    if (hasInv) {
      forEachLoopInvariant(fn.body, "s", (ip, inv) => {
        if (!provedPaths.has(ip) && !clearedTrapKeys.has(`T010@${ip}`)) return;
        if (subtreeHasNonEliminatedTrap("inv", inv, ip, clearedTrapKeys, trapFreeFns)) {
          blockPath(ip);
        }
      });
    }
  }
  return changed;
}

function summarizeFnObligations(
  fn: IrFn,
  fileDisp: string,
  solverId: string,
  cached: boolean,
  obligations: ProveObligation[],
  provedPaths: Set<string>,
  unprovedPaths: Set<string>,
  clearedTrapKeys: Set<string>,
  callReqStats: ReadonlyMap<string, { allProved: boolean }>,
  noMinSet: ReadonlySet<string> | undefined,
  provedPathsByFn: Map<string, Set<string>>,
  unprovedPathsByFn: Map<string, Set<string>>,
  noMinDivRemPathsByFn: Map<string, Set<string>>,
  clearedTrapKeysByFn: Map<string, Set<string>>,
  calleeCalls: Map<string, { called: number; allProved: boolean }>,
): ProveFnResult {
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
): {
  readonly merged: ProveObligation[];
  readonly cachedObs: CachedObligation[];
  readonly provedPaths: Set<string>;
  readonly unprovedPaths: Set<string>;
  readonly clearedTrapKeys: Set<string>;
  readonly callReqStats: Map<string, { allProved: boolean }>;
} {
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

  const merged: ProveObligation[] = [];
  const cachedObs: CachedObligation[] = [];
  const pathOk = new Map<string, boolean>();
  const unprovedPaths = new Set<string>();
  const clearedTrapKeys = new Set<string>();
  const callReqStats = new Map<string, { allProved: boolean }>();

  for (const grp of byKindPath.values()) {
    const status: ObligationStatus = grp.statuses.includes("failed")
      ? "failed"
      : grp.statuses.includes("timeout")
        ? "timeout"
        : grp.statuses.includes("unknown")
          ? "unknown"
          : "proved";
    const pub: ProveObligation = {
      kind: grp.kind,
      label: grp.label,
      range: grp.range,
      status,
      ...(status === "failed" && grp.model ? { counterexample: grp.model } : {}),
    };
    merged.push(pub);
    cachedObs.push({
      ...pub,
      pathKey: grp.pathKey,
      ...(grp.calleeName !== undefined ? { calleeName: grp.calleeName } : {}),
    });
    const prev = pathOk.get(grp.pathKey) ?? true;
    pathOk.set(grp.pathKey, prev && status === "proved");
    if (status === "proved") clearedTrapKeys.add(`${grp.kind}@${grp.pathKey}`);
    else unprovedPaths.add(grp.pathKey);
    if (grp.kind === "T004" && grp.calleeName) {
      const cur = callReqStats.get(grp.calleeName) ?? { allProved: true };
      cur.allProved = cur.allProved && status === "proved";
      callReqStats.set(grp.calleeName, cur);
    }
  }

  const provedPaths = new Set<string>();
  for (const [pk, ok] of pathOk) {
    if (ok) provedPaths.add(pk);
  }
  filterContractProvedPaths(provedPaths, clearedTrapKeys, unprovedPaths);
  return { merged, cachedObs, provedPaths, unprovedPaths, clearedTrapKeys, callReqStats };
}

// ---- Main IR-level entry point

/** Runs SMT verification over every eligible monomorphized `strict`/`rt` `IrFn` in `ir`. */
export async function proveIrModule(
  ir: IrModule,
  opts: ProveIrOptions = {},
): Promise<ProveResult> {
  const solver = detectSolver();
  const disp = opts.displayPath ?? ((p: string) => p);
  const fnByName = new Map<string, IrFn>(ir.fns.map((f) => [f.name, f]));

  const skipped: ProveSkippedFn[] = [...(opts.extraSkipped ?? [])];
  const targets: IrFn[] = [];
  const targetNameSet = new Set<string>();

  for (const fn of ir.fns) {
    const canon = safeRealpath(fn.file);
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
    const canon = safeRealpath(fn.file);
    const fileDisp = disp(canon);
    const cacheId = `${canon}::${fn.name}`;
    const key = computeIrFnCacheKey(fn, fnByName, solver.id, timeoutMs);
    const hit = useCache ? cacheStore[cacheId] : undefined;

    if (hit && hit.key === key) {
      const pathOk = new Map<string, boolean>();
      const unprovedPaths = new Set<string>();
      const clearedTrapKeys = new Set<string>();
      const callReqStats = new Map<string, { allProved: boolean }>();
      const obligations: ProveObligation[] = [];
      for (const o of hit.obligations) {
        if (o.status === "proved") clearedTrapKeys.add(`${o.kind}@${o.pathKey}`);
        else unprovedPaths.add(o.pathKey);
        pathOk.set(o.pathKey, (pathOk.get(o.pathKey) ?? true) && o.status === "proved");
        if (o.kind === "T004" && o.calleeName) {
          const cur = callReqStats.get(o.calleeName) ?? { allProved: true };
          cur.allProved = cur.allProved && o.status === "proved";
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
      const pSet = new Set<string>();
      for (const [pk, ok] of pathOk) {
        if (ok) pSet.add(pk);
      }
      fnResults[idx] = summarizeFnObligations(
        fn,
        fileDisp,
        solver.id,
        true,
        obligations,
        pSet,
        unprovedPaths,
        clearedTrapKeys,
        callReqStats,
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
    await prover.run();

    const userQueries: SmtQuery[] = prover.obligations.map((o) => {
      const ctx = o.assumptions.length ? `(and ${o.assumptions.join(" ")})` : "true";
      return { assertion: `(and ${ctx} (not ${o.goal}))`, modelVars: o.modelVars };
    });
    const internalQueries: SmtQuery[] = prover.internalNoMinDivQueries.map((iq) => {
      const ctx = iq.assumptions.length ? `(and ${iq.assumptions.join(" ")})` : "true";
      return { assertion: `(and ${ctx} (not ${iq.goal}))` };
    });

    const allRes = await runSmtBatch(prover.preamble.join("\n"), [...userQueries, ...internalQueries], {
      timeoutMs,
      logic: prover.nonLinear ? "QF_NIA" : "QF_LIA",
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

    const { merged, cachedObs, provedPaths, unprovedPaths, clearedTrapKeys, callReqStats } =
      mergeObligations(raw);
    fnResults[idx] = summarizeFnObligations(
      fn,
      fileDisp,
      solver.id,
      false,
      merged,
      provedPaths,
      unprovedPaths,
      clearedTrapKeys,
      callReqStats,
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
    mergeWriteJsonCacheAtomic(cacheFile, dirtyCacheEntries);
  }

  const emptySet: ReadonlySet<string> = new Set();
  // Determine completely private callees whose leading `requires` were proved at EVERY caller,
  // have no unproved internal sub-obligations, and contain no non-eliminated local traps.
  const provedPrivateRequires = new Set<string>();
  const leadingByFnName = new Map<string, LeadingRequiresInfo>();
  for (const fn of targets) {
    if (fn.externallyCallable) continue;
    if (calledByUnprovedIrFn.has(fn.name)) continue;
    const leading = collectLeadingRequires(fn);
    if (leading.reqs.length === 0) continue;
    const fnUnproved = unprovedPathsByFn.get(fn.name);
    const fnCleared = clearedTrapKeysByFn.get(fn.name) ?? emptySet;
    let blocked = false;
    for (let k = 0; k <= leading.lastReq; k++) {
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
    if (blocked || leadingContractHasTrap(fn, leading, fnCleared)) continue;
    const stat = calleeCalls.get(fn.name);
    if (stat && stat.called > 0 && stat.allProved) {
      provedPrivateRequires.add(fn.name);
      leadingByFnName.set(fn.name, leading);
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
  for (;;) {
    const trapFreeFns = new Set<string>();
    for (;;) {
      let added = false;
      for (const fn of targets) {
        if (trapFreeFns.has(fn.name)) continue;
        const cleared = clearedTrapKeysByFn.get(fn.name) ?? emptySet;
        if (
          extractRtTrapSites(fn, cleared, provedPrivateRequires.has(fn.name)).length > 0 ||
          someIrExprInStmts(fn.body, (e) => e.k === "cCall") ||
          fn.ensures.some((ens) => someIrExprInStmts(ens.body, (e) => e.k === "cCall"))
        ) {
          continue;
        }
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
        const leading = leadingByFnName.get(fn.name)!;
        const fnCleared = cleared ?? emptySet;
        if (leadingContractHasTrap(fn, leading, fnCleared, trapFreeFns)) {
          provedPrivateRequires.delete(fn.name);
          fnChanged = true;
        }
      }
      if (fnChanged) {
        strippedChanged = true;
        if (fn.layer === "rt") dirtyRtIndices.add(i);
      }
    }
    if (!strippedChanged) break;
  }

  // Recompute `remainingRtTrapSites` for RT functions whose stripped contracts or private `requires` changed.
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

// ---- AST skipped-function discovery (D3: managed contracts + uninstantiated generics)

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

    // 1. Contracted top-level managed functions (declarations and arrow/function-expression bindings) -> `skipped: "managed"`
    for (const stmt of sf.statements) {
      if (stmt.kind === SyntaxKind.FunctionDeclaration) {
        const fn = stmt as ts.FunctionDeclaration;
        if (!fn.body) continue;
        const layer = getFunctionDeclLayer(fn);
        if (layer !== "managed") continue;
        if (hasContractCallInNode(fn.body, resolveCore)) {
          skipped.push({
            file: canon,
            fn: fn.name?.text ?? "default",
            reason: "managed",
          });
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
            skipped.push({
              file: canon,
              fn: (decl.name as ts.Identifier).text,
              reason: "managed",
            });
          }
        }
      }
    }

    // 2. Uninstantiated generic strict/rt functions -> `skipped: "uninstantiated-generic"`
    const seenTemplates = new Set<string>();
    for (const tb of strict.templateBodies) {
      if (seenTemplates.has(tb.fnName)) continue;
      seenTemplates.add(tb.fnName);
      if (!instantiatedByFileAndName.has(`${canon}\0${tb.fnName}`)) {
        skipped.push({
          file: canon,
          fn: tb.fnName,
          reason: "uninstantiated-generic",
        });
      }
    }
  }
  return skipped;
}

// ---- File-level entry point

/** Checks, lowers, and runs SMT verification over `entryFile` (`all: true` includes locally imported modules). */
export async function proveFile(entryFile: string, opts: ProveOptions = {}): Promise<ProveResult> {
  const absEntry = resolve(entryFile);
  const entryReal = safeRealpath(absEntry);
  const ownSession = opts.session === undefined;
  const session = opts.session ?? createTsSession();
  const solver = detectSolver();

  try {
    const graphFiles = opts.all
      ? collectLocalTsGraph(absEntry, session, opts.tsconfigPath)
      : [absEntry];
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
        files: graphFiles.map((f) => safeRealpath(f)),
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
    const targetFiles = new Set<string>(
      opts.all ? graphFiles.map((f) => safeRealpath(f)) : [entryReal],
    );
    const extraSkipped = collectSkippedModuleFns(
      graphFiles,
      checked.hostsByFile,
      checked.strictByFile,
      ir,
      opts.skipFiles,
    );

    const res = await proveIrModule(ir, {
      targetFiles,
      ...(opts.skipFiles ? { skipFiles: opts.skipFiles } : {}),
      extraSkipped,
      ...(opts.cache !== undefined ? { cache: opts.cache } : {}),
      ...(opts.cacheFile !== undefined ? { cacheFile: opts.cacheFile } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    });
    return {
      ...res,
      diagnostics,
      files: graphFiles.map((f) => safeRealpath(f)),
    };
  } finally {
    if (ownSession) session.close();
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
        message: `release prove ${obl.status} in '${fn.fn}': ${obl.label}${cx}`,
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
