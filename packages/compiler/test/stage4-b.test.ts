import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import {
  applyProvedChecksToIr,
  buildProject,
  cFnName,
  collectReleaseProveDiagnostics,
  detectSolver,
  emitCCore,
  emitCCoreBundle,
  emitNodeAddonC,
  emitWasmBundle,
  lowerFileToIr,
  parseBatchStatuses,
  parseGetValue,
  proveFile,
  proveIrModule,
  runSmtBatch,
  shutdownSmt,
} from "../src/index.ts";
import { numT, sliceT } from "../src/strict-types.ts";
import { proveFiles } from "../src/prove.ts";
import { readCompilerVersion, safeRealpath } from "../src/build-cache.ts";
import { readCompilerVersion as readCliCompilerVersion } from "../src/cli-init-preview.ts";
import {
  CLI_PATH,
  HAS_ASAN,
  compileAndRunAsanC,
  createTempDirFactory,
  hasClang,
  parseNdjson,
  runCli,
  writeNodeShim,
} from "./helpers.ts";

const makeTempDir = createTempDirFactory("triad-4b-");
const INITIAL_TRIAD_SMT = process.env.TRIAD_SMT;

afterEach(() => {
  if (INITIAL_TRIAD_SMT === undefined) delete process.env.TRIAD_SMT;
  else process.env.TRIAD_SMT = INITIAL_TRIAD_SMT;
  delete process.env.FAKE_Z3_MODE;
  delete process.env.FAKE_EDGE_MODE;
  delete process.env.SPY_MODE;
});

function extractCFnBody(cCode: string, irFnName: string): string {
  const sig = `${cFnName(irFnName)}(`;
  let idx = cCode.indexOf(sig);
  while (idx >= 0) {
    const lineEnd = cCode.indexOf("\n", idx);
    const header = cCode.slice(idx, lineEnd >= 0 ? lineEnd : cCode.length);
    if (header.includes("{")) {
      const open = cCode.indexOf("{", idx);
      let depth = 0;
      for (let i = open; i < cCode.length; i++) {
        if (cCode[i] === "{") depth++;
        else if (cCode[i] === "}" && --depth === 0) {
          return cCode.slice(open, i + 1);
        }
      }
      break;
    }
    idx = cCode.indexOf(sig, idx + 1);
  }
  throw new Error(`Could not find C definition for '${irFnName}' (${sig})`);
}

afterAll(async () => {
  await shutdownSmt();
});

describe("Stage 4 Slice 4B: smt.ts + IR-based SMT prove + build --release", () => {
  test("smt.ts detects solver, parses get-value / sentinel batches, and solves unsat/sat via z3-solver Wasm", async () => {
    const info = detectSolver();
    expect(["z3", "cvc5", "z3-wasm", "custom"]).toContain(info.kind);
    expect(info.id.length).toBeGreaterThan(0);

    const parsed = parseGetValue(
      '((x_1 42) (y_2 (- 2147483648)) (big_3 9007199254740993) (flag_4 true) (|sym_5| false))',
      new Map([
        ["x_1", "x"],
        ["y_2", "y"],
        ["big_3", "big"],
        ["flag_4", "flag"],
        ["sym_5", "negFlag"],
      ]),
    );
    expect(parsed).toEqual({
      x: 42,
      y: -2147483648,
      big: "9007199254740993",
      flag: true,
      negFlag: false,
    });

    const batch = parseBatchStatuses(
      [
        '"__TRIAD_Q_0__"',
        "unsat",
        '"__TRIAD_Q_1__"',
        "sat",
        '"__TRIAD_Q_2__"',
        "unknown",
        '(:reason-unknown "timeout")',
        '"__TRIAD_Q_3__"',
        '(error "syntax error")',
        '"__TRIAD_Q_4__"',
        "unsat",
      ].join("\n"),
      5,
    );
    expect(batch.statuses).toEqual(["unsat", "sat", "timeout", "error", "unsat"]);
    expect(batch.errors[3]).toContain("syntax error");

    const preamble = [
      "(declare-const n Int)",
      "(declare-const i Int)",
      "(assert (>= n 1))",
    ].join("\n");
    const mv = new Map([
      ["n", "n"],
      ["i", "i"],
    ]);
    const res = await runSmtBatch(
      preamble,
      [
        { assertion: "(and (>= i 0) (< i n) (not (and (>= i 0) (< i n))))", modelVars: mv },
        { assertion: "(and (>= i 0) (<= i n) (not (< i n)))", modelVars: mv },
      ],
      { logic: "QF_LIA", timeoutMs: 2000 },
    );
    expect(res[0]!.status).toBe("unsat");
    expect(res[1]!.status).toBe("sat");
    expect(res[1]!.model).toBeDefined();
    expect(res[1]!.model!.i).toBe(res[1]!.model!.n);
  });

  test("proves RT numeric kernels (dot, saxpy, prefix, stencil, particles, countdown) with auto-invariants and eliminates C checks", async () => {
    const dir = makeTempDir("kernels-");
    const file = join(dir, "kernels.ts");
    const cacheFile = join(dir, ".triad-cache", "prove.json");
    writeFileSync(
      file,
      `
import {
  divTrunc, f32, f64, i32, requires, usize,
  type Mut, type Ref, type Slice, type Vec,
  type f32 as F32, type f64 as F64, type i32 as I32, type usize as Usize,
} from "@kw4r3n/triad-core";

type Particle = { readonly x: F32; readonly y: F32; readonly vx: F32; readonly vy: F32 };

function dotInner(a: Ref<Slice<F32>>, b: Ref<Slice<F32>>): F32 {
  "use rt";
  requires(a.length <= b.length);
  let acc: F32 = f32(0);
  for (let i: Usize = 0; i < a.length; i++) {
    acc = acc + a.get(i) * b.get(i);
  }
  return acc;
}

export function dot(a: Ref<Slice<F32>>, b: Ref<Slice<F32>>): F32 {
  "use rt";
  requires(a.length <= b.length);
  return dotInner(a, b);
}

export function saxpy(k: F32, x: Ref<Slice<F32>>, y: Mut<Slice<F32>>): void {
  "use rt";
  requires(y.length <= x.length);
  for (let i: Usize = 0; i < y.length; i++) {
    y.set(i, k * x.get(i) + y.get(i));
  }
}

export function prefix(s: Mut<Slice<I32>>): I32 {
  "use rt";
  requires(s.length >= 1);
  for (let i: Usize = 1; i < s.length; i++) {
    s.set(i, s.get(i) + s.get(i - 1));
  }
  return s.get(s.length - 1);
}

export function stencil(a: Ref<Slice<F64>>, out: Mut<Slice<F64>>): F64 {
  "use rt";
  requires(a.length >= 2 && a.length <= out.length);
  for (let i: Usize = 1; i + 1 < a.length; i++) {
    out.set(i, (a.get(i - 1) + a.get(i) + a.get(i + 1)) / f64(3));
  }
  return out.get(divTrunc(a.length, usize(2)));
}

export function particles(ps: Mut<Vec<Particle>>, dt: F32): F32 {
  "use rt";
  let e: F32 = f32(0);
  for (let i: Usize = 0; i < ps.length; i++) {
    const p = ps.get(i);
    const vy: F32 = p.vy - f32(9.75) * dt;
    ps.set(i, { x: p.x + p.vx * dt, y: p.y + vy * dt, vx: p.vx, vy });
    e = e + vy * vy;
  }
  return e;
}

export function reverseSum(s: Ref<Slice<F32>>): F32 {
  "use rt";
  let acc: F32 = f32(0);
  for (let i: Usize = s.length; i > 0; i--) {
    acc = acc + s.get(i - 1);
  }
  return acc;
}
`,
    );

    const res = await proveFile(file, { cacheFile });
    expect(res.diagnostics).toEqual([]);
    const byFn = new Map(res.functions.map((f) => [f.fn, f]));

    expect(byFn.get("dotInner")!.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    expect(byFn.get("dotInner")!.remainingRtTrapSites).toEqual([]);
    expect(byFn.get("dot")!.remainingRtTrapSites?.map((s) => s.code)).toEqual(["T004"]);
    expect(byFn.get("saxpy")!.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    expect(byFn.get("saxpy")!.remainingRtTrapSites?.map((s) => s.code)).toEqual(["T004"]);
    expect(byFn.get("stencil")!.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    expect(byFn.get("stencil")!.remainingRtTrapSites?.map((s) => s.code)).toEqual(["T004"]);
    expect(byFn.get("particles")!.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    expect(byFn.get("particles")!.remainingRtTrapSites).toEqual([]);
    expect(byFn.get("reverseSum")!.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    expect(byFn.get("reverseSum")!.remainingRtTrapSites).toEqual([]);

    // `prefix`: all T002 bounds checks proved; `s.get(i) + s.get(i - 1)` is `unknown` (inexact element values)
    const prefixRes = byFn.get("prefix")!;
    expect(prefixRes.summary.failed).toBe(0);
    expect(prefixRes.obligations.filter((o) => o.kind === "T002").every((o) => o.status === "proved")).toBe(true);
    expect(prefixRes.obligations.filter((o) => o.kind === "T001").some((o) => o.status === "unknown")).toBe(true);
    expect(prefixRes.remainingRtTrapSites?.map((s) => s.code).sort()).toEqual(["T001", "T004"]);

    // Verify IR -> C elimination removes checks on proved nodes while keeping unproved ones
    const lowered = lowerFileToIr(file);
    expect(lowered.diagnostics).toEqual([]);
    const applied = applyProvedChecksToIr(lowered.ir!, res.proved);
    expect(applied.eliminated).toBeGreaterThanOrEqual(15);

    const relC = emitCCore(applied.ir);
    const dotInnerBody = extractCFnBody(relC, "dotInner");
    expect(dotInnerBody).not.toContain("triad_set_trap(ctx, 4");
    expect(dotInnerBody).not.toContain(", true,");
    expect(dotInnerBody).not.toContain("triad_add_u32");

    const dotBody = extractCFnBody(relC, "dot");
    expect(dotBody).toContain("triad_set_trap(ctx, 4");

    const prefixBody = extractCFnBody(relC, "prefix");
    expect(prefixBody).toContain("triad_add_i32");
    expect(prefixBody).not.toContain(", true,");

    const stencilBody = extractCFnBody(relC, "stencil");
    expect(stencilBody).not.toContain("triad_div_u32");
    expect(stencilBody).toContain("triad_div_unchecked_u32");
  });

  test("proves and eliminates T001, T002 (borrowSlice/swapRemove/copyFrom), T003, T004, T005 (expr & block), T007, T009, T010", async () => {
    const dir = makeTempDir("all-kinds-");
    const file = join(dir, "all-kinds.ts");
    const cacheFile = join(dir, ".triad-cache", "prove.json");
    writeFileSync(
      file,
      `
import {
  Vec, divTrunc, ensures, i8, i32, invariant, rem, requires, u8, u32, usize,
  type Alloc, type Mut, type Ref, type Slice,
  type f64 as F64, type i8 as I8, type i32 as I32, type u8 as U8, type u32 as U32, type usize as Usize,
} from "@kw4r3n/triad-core";

function privHelper(x: I32): I32 {
  "use rt";
  requires(x >= 0 && x <= 100);
  ensures((r: I32) => r >= 1 && r <= 101);
  return x + 1;
}

export function callPriv(n: I32): I32 {
  "use rt";
  requires(n >= 0 && n <= 100);
  ensures((r: I32) => {
    if (n === 0) return r === 2;
    return r >= 2 && r <= 102;
  });
  return privHelper(n) + 1;
}

function firstByte(sub: Ref<Slice<U8>>): U8 {
  "use rt";
  requires(sub.length >= 1);
  return sub.get(0);
}

export function sliceCastShiftDivRem(
  s: Ref<Slice<U8>>,
  a: Usize,
  b: Usize,
  k: I32,
  sh: U32,
  sh8: I8,
  d: I32,
  f: F64,
): U32 {
  "use rt";
  requires(a <= b && b <= s.length);
  requires(b - a >= 1);
  requires(k >= 0 && k <= 255);
  requires(sh < 32);
  requires(sh8 >= 0 && sh8 < 8);
  requires(d !== 0);
  const first = u8(k);
  const sft = u32(firstByte(s.borrowSlice(a, b))) << sh;
  const sft8: I8 = i8(1) << sh8;
  const q = rem(d, i32(-1));
  const fq = divTrunc(u32(k) + u32(10), u32(1) + sh);
  const cvtFloat = i32(f);
  if (cvtFloat > 100000 && sft8 > 0) return u32(first) + sft + fq + (q > 0 ? u32(1) : u32(0));
  return u32(first) + sft + fq;
}

export function negSafe(x: I32): I32 {
  "use rt";
  requires(x > -2147483648);
  return -x;
}

export function divSafe(a: I32, b: I32): I32 {
  "use rt";
  requires(b !== 0 && !(a === -2147483648 && b === -1));
  return divTrunc(a, b);
}

export function copyEqualSlices(dst: Mut<Slice<I32>>, src: Ref<Slice<I32>>): void {
  "use rt";
  requires(dst.length === src.length);
  dst.copyFrom(src);
}

export function whileWithInv(s: Ref<Slice<I32>>): I32 {
  "use rt";
  let i: Usize = 0;
  let sum: I32 = 0;
  while (i < s.length) {
    invariant(i <= s.length);
    const v = s.get(i);
    if (v > 0 && sum < 1000000 && v < 1000) sum = sum + v;
    i = i + 1;
  }
  return sum;
}

export function vecSwapRemoveSafe(alloc: Alloc): I32 {
  "use owned";
  const v = Vec.filled<I32>(alloc, usize(4), i32(7));
  return v.swapRemove(usize(2));
}
`,
    );

    const res = await proveFile(file, { cacheFile });
    expect(res.diagnostics).toEqual([]);
    const byFn = new Map(res.functions.map((f) => [f.fn, f]));

    expect(byFn.get("privHelper")!.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    expect(byFn.get("privHelper")!.remainingRtTrapSites).toEqual([]);
    expect(byFn.get("firstByte")!.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    expect(byFn.get("firstByte")!.remainingRtTrapSites).toEqual([]);
    expect(byFn.get("negSafe")!.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    expect(byFn.get("divSafe")!.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    expect(byFn.get("whileWithInv")!.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    expect(byFn.get("vecSwapRemoveSafe")!.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });

    // `copyEqualSlices`: T002 copyFrom length check proved, T013 overlap check MUST remain!
    const copyRes = byFn.get("copyEqualSlices")!;
    expect(copyRes.summary).toMatchObject({ proved: 1, failed: 0, unknown: 0, timeout: 0 });
    expect(copyRes.remainingRtTrapSites?.map((s) => s.code).sort()).toEqual(["T004", "T013"]);

    // `sliceCastShiftDivRem`: float cast stays unknown, never failed; T002/T007/T009 all proved
    const sc = byFn.get("sliceCastShiftDivRem")!;
    expect(sc.summary.failed).toBe(0);
    expect(sc.obligations.find((o) => o.kind === "T003" && o.label.includes("float"))?.status).toBe("unknown");
    expect(sc.obligations.filter((o) => o.kind === "T002").every((o) => o.status === "proved")).toBe(true);
    expect(sc.obligations.filter((o) => o.kind === "T007").every((o) => o.status === "proved")).toBe(true);
    expect(sc.obligations.filter((o) => o.kind === "T009").every((o) => o.status === "proved")).toBe(true);

    // Check emitted release C
    const lowered = lowerFileToIr(file);
    const applied = applyProvedChecksToIr(lowered.ir!, res.proved);
    const relC = emitCCore(applied.ir);

    expect(extractCFnBody(relC, "privHelper")).not.toContain("triad_set_trap(ctx, 4");
    expect(extractCFnBody(relC, "privHelper")).not.toContain("triad_set_trap(ctx, 5");
    expect(extractCFnBody(relC, "firstByte")).not.toContain("triad_set_trap(ctx, 4");
    expect(extractCFnBody(relC, "negSafe")).toContain("triad_neg_unchecked_i32");
    expect(extractCFnBody(relC, "divSafe")).toContain("triad_div_unchecked_i32");
    expect(extractCFnBody(relC, "whileWithInv")).not.toContain("triad_set_trap(ctx, 10");
    expect(extractCFnBody(relC, "copyEqualSlices")).toContain("_copy_from(ctx,");
    expect(extractCFnBody(relC, "copyEqualSlices")).toContain(", false,");
    expect(extractCFnBody(relC, "sliceCastShiftDivRem")).toContain("triad_cast_f64_to_i32");
    expect(extractCFnBody(relC, "sliceCastShiftDivRem")).not.toContain("triad_cast_si64_to_u8");
    expect(extractCFnBody(relC, "sliceCastShiftDivRem")).toContain("triad_shl_unchecked_u32");
    expect(extractCFnBody(relC, "sliceCastShiftDivRem")).toContain("triad_shl_unchecked_i8");
    expect(extractCFnBody(relC, "sliceCastShiftDivRem")).toContain("triad_rem_safe_unchecked_i32");
  });

  test("models Option, Result, taggedUnion, Record, OwnedStruct, Arena.alloc+view, Vec ops, and bitwise '&' bounds", async () => {
    const dir = makeTempDir("models-");
    const file = join(dir, "models.ts");
    const cacheFile = join(dir, ".triad-cache", "prove.json");
    writeFileSync(
      file,
      `
import {
  Arena, OwnedStruct, Result, Vec, ensures, i32, requires, usize,
  type Alloc, type Ref, type Slice,
  type i32 as I32, type usize as Usize,
} from "@kw4r3n/triad-core";

type Shape =
  | { readonly kind: "dot"; readonly v: I32 }
  | { readonly kind: "span"; readonly lo: I32; readonly hi: I32 };

export function optionNarrow(x: I32 | undefined): I32 {
  "use rt";
  if (x === undefined) return 0;
  if (x > -2147483648) return -x;
  return 0;
}

export function resultFlow(x: I32): I32 {
  "use rt";
  requires(x >= 0 && x <= 100);
  ensures((res: I32) => res >= 1 && res <= 101);
  const r: Result<I32, I32> = x > 0 ? Result.ok(x) : Result.err(i32(-1));
  if (r.kind === "ok") {
    return r.value + 1;
  }
  return 1;
}

export function taggedSwitch(s: Shape): I32 {
  "use rt";
  switch (s.kind) {
    case "dot":
      if (s.v >= 0 && s.v <= 10) return s.v + 1;
      return 0;
    case "span":
      if (s.lo >= 0 && s.hi >= s.lo && s.hi <= 100) return s.hi - s.lo;
      return 0;
  }
}

export function ownedStructBounds(n: I32): I32 {
  "use owned";
  requires(n >= 0 && n <= 1000);
  const box = OwnedStruct.create({ a: n, b: i32(5) });
  return box.a + box.b;
}

export function arenaViewBounds(alloc: Alloc, n: Usize): I32 {
  "use owned";
  requires(n >= 1 && n <= 64);
  const arena = Arena.create(alloc, usize(4096));
  const buf = arena.alloc<I32>(n, i32(0));
  if (buf === undefined) return 0;
  return arena.view(buf).get(usize(0));
}

export function vecPushPopLen(alloc: Alloc): I32 {
  "use owned";
  const v = Vec.create<I32>(alloc, usize(4));
  v.push(i32(10));
  v.push(i32(20));
  return v.get(usize(1));
}

export function bitMaskIndex(s: Ref<Slice<I32>>, idx: Usize): I32 {
  "use rt";
  requires(s.length >= 8);
  return s.get(idx & usize(7));
}
`,
    );

    const res = await proveFile(file, { cacheFile });
    expect(res.diagnostics).toEqual([]);
    for (const fn of res.functions) {
      expect(fn.summary, `fn ${fn.fn} had non-proved obligations: ${JSON.stringify(fn.obligations)}`).toMatchObject({
        failed: 0,
        unknown: 0,
        timeout: 0,
      });
    }
  });

  test("reports counterexamples on real bugs, demotes inexact/havoced sat to unknown, skips managed/uninstantiated-generic/unsafe, and guards private requires & contract sub-obligations", async () => {
    const dir = makeTempDir("neg-");
    const file = join(dir, "neg.ts");
    const cacheFile = join(dir, ".triad-cache", "prove.json");
    writeFileSync(
      file,
      `
import {
  divTrunc, ensures, i8, i32, invariant, requires, u8, usize,
  type Ref, type Slice,
  type i8 as I8, type i32 as I32, type u8 as U8, type usize as Usize,
} from "@kw4r3n/triad-core";

export function divMinBad(a: I32): I32 {
  "use rt";
  return divTrunc(a, i32(-1));
}

export function badShiftI8(x: I8, sh: I8): I8 {
  "use rt";
  requires(sh >= 0 && sh <= 8);
  return x << sh;
}

export function badCastU8(x: I32): U8 {
  "use rt";
  return u8(x);
}

export function badEnsures(x: I32): I32 {
  "use rt";
  ensures((r: I32) => r > x);
  if (x < 2147483647) return x + 1;
  return x;
}

export function badInv(): I32 {
  "use rt";
  let i: I32 = 0;
  while (i < 5) {
    invariant(i < 5);
    i = i + 1;
  }
  return i;
}

export function buggyEnsuresSubObl(x: I32): I32 {
  "use rt";
  requires(x >= 0);
  ensures((r: I32) => r + 1 > 0);
  return x;
}

export function unmodeledBitwise(x: I32, mask: I32): I32 {
  "use rt";
  const y = x & mask;
  return y + 1;
}

export function loopWithoutInv(s: Ref<Slice<I32>>): I32 {
  "use rt";
  requires(s.length <= 10);
  let count: I32 = 0;
  for (let i: Usize = 0; i < s.length; i++) {
    if (s.get(i) > 0) count = count + 1;
  }
  return count;
}

function getPositive(): I32 {
  "use rt";
  ensures((r: I32) => r > 0);
  return 10;
}

export function useSummary(): I32 {
  "use rt";
  const p = getPositive();
  const q = divTrunc(i32(100), p);
  return q + p + 1;
}

function privCalledFromManaged(x: I32): I32 {
  "use rt";
  requires(x >= 0);
  return x;
}

function privRefFromManaged(x: I32): I32 {
  "use rt";
  requires(x >= 0);
  return x;
}

function privCalledFromUnsafe(x: I32): I32 {
  "use rt";
  requires(x >= 0);
  return x;
}

export function unsafeCaller(x: I32): I32 {
  "use rt";
  "use unsafe";
  return privCalledFromUnsafe(x);
}

export function managedContracted(x: number): number {
  requires(x >= 0);
  const f = privRefFromManaged;
  void f;
  return privCalledFromManaged(i32(0)) + x;
}

function uninstantiatedGeneric<T>(x: T): T {
  "use rt";
  return x;
}
`,
    );

    const res = await proveFile(file, { cacheFile });
    expect(res.diagnostics).toEqual([]);
    const byFn = new Map(res.functions.map((f) => [f.fn, f]));

    // divTrunc(a, -1): T007 proved, T001 failed with a = -2147483648
    const divObs = byFn.get("divMinBad")!.obligations;
    expect(divObs.find((o) => o.kind === "T007")?.status).toBe("proved");
    const divMin = divObs.find((o) => o.kind === "T001");
    expect(divMin?.status).toBe("failed");
    expect(divMin?.counterexample?.a).toBe(-2147483648);

    // badShiftI8: i8 shift width is 8 (not 32!), so sh = 8 fails T009!
    const shFail = byFn.get("badShiftI8")!.obligations.find((o) => o.kind === "T009");
    expect(shFail?.status).toBe("failed");
    expect(shFail?.counterexample?.sh).toBe(8);

    // badCastU8: fails T003 with model
    const castFail = byFn.get("badCastU8")!.obligations.find((o) => o.kind === "T003");
    expect(castFail?.status).toBe("failed");
    expect(castFail?.counterexample).toBeDefined();

    // badEnsures: fails T005 at x = 2147483647
    const ensFail = byFn.get("badEnsures")!.obligations.find((o) => o.kind === "T005");
    expect(ensFail?.status).toBe("failed");
    expect(ensFail?.counterexample?.x).toBe(2147483647);

    // badInv: fails T010 on step
    expect(byFn.get("badInv")!.obligations.some((o) => o.kind === "T010" && o.status === "failed")).toBe(true);

    // buggyEnsuresSubObl: r + 1 fails T001 inside ensures -> ensures itself MUST NOT be in provedPaths!
    const buggyEns = byFn.get("buggyEnsuresSubObl")!;
    expect(buggyEns.obligations.some((o) => o.kind === "T001" && o.status === "failed")).toBe(true);
    expect(res.proved.provedPathsByFn.get("buggyEnsuresSubObl")?.has("ens.0")).not.toBe(true);

    // unmodeledBitwise: `unknown` (NOT `failed`)
    expect(byFn.get("unmodeledBitwise")!.obligations.find((o) => o.kind === "T001")?.status).toBe("unknown");

    // loopWithoutInv: `count + 1` is `unknown` (loop-havoced without invariant, NOT falsely `failed`)
    const loopRes = byFn.get("loopWithoutInv")!;
    expect(loopRes.summary.failed).toBe(0);
    expect(loopRes.obligations.filter((o) => o.kind === "T002").every((o) => o.status === "proved")).toBe(true);
    expect(loopRes.obligations.some((o) => o.kind === "T001" && o.status === "unknown")).toBe(true);

    // useSummary: `divTrunc(100, p)` T007 & T001 proved via `ensures(r > 0)`, while `q + p` is `unknown` (NOT falsely `failed`)
    const sumRes = byFn.get("useSummary")!;
    expect(sumRes.summary.failed).toBe(0);
    expect(sumRes.obligations.find((o) => o.kind === "T007")?.status).toBe("proved");
    expect(sumRes.obligations.some((o) => o.kind === "T001" && o.status === "unknown")).toBe(true);

    // Private requires soundness: none of the externally exposed/unsafe-called private helpers may be stripped!
    expect(res.proved.provedPrivateRequires.has("privCalledFromManaged")).toBe(false);
    expect(res.proved.provedPrivateRequires.has("privRefFromManaged")).toBe(false);
    expect(res.proved.provedPrivateRequires.has("privCalledFromUnsafe")).toBe(false);

    // Skipped reporting (D3): managed, uninstantiated-generic, unsafe
    expect(res.summary.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fn: "managedContracted", reason: "managed" }),
        expect.objectContaining({ fn: "uninstantiatedGeneric", reason: "uninstantiated-generic" }),
        expect.objectContaining({ fn: "unsafeCaller", reason: "unsafe" }),
      ]),
    );
  });

  test("ASan/UBSan verification of release-eliminated C core: rem(MIN, -1) === 0, negative shifts, unary neg, and sliceCopyFrom T013", async () => {
    const dir = makeTempDir("asan-rel-");
    const file = join(dir, "ubcheck.ts");
    const cacheFile = join(dir, ".triad-cache", "prove.json");
    writeFileSync(
      file,
      `
import {
  divTrunc, i32, rem, requires, usize,
  type Mut, type Ref, type Slice,
  type i32 as I32, type usize as Usize,
} from "@kw4r3n/triad-core";

export function remSafeMin(a: I32, b: I32): I32 {
  "use rt";
  requires(b !== 0);
  return rem(a, b);
}

export function remRawPos(a: I32, b: I32): I32 {
  "use rt";
  requires(b > 0);
  return rem(a, b);
}

export function divSafeI32(a: I32, b: I32): I32 {
  "use rt";
  requires(b !== 0 && !(a === -2147483648 && b === -1));
  return divTrunc(a, b);
}

export function negSafeI32(a: I32): I32 {
  "use rt";
  requires(a > -2147483648);
  return -a;
}

export function shiftsSigned(a: I32, sh: I32): I32 {
  "use rt";
  requires(sh >= 0 && sh < 32);
  const x = a << sh;
  const y = a >> sh;
  const z = a >>> sh;
  return x ^ y ^ z;
}

export function copyEq(dst: Mut<Slice<I32>>, src: Ref<Slice<I32>>): void {
  "use rt";
  requires(dst.length === src.length);
  dst.copyFrom(src);
}
`,
    );

    const pr = await proveFile(file, { cacheFile });
    expect(pr.diagnostics).toEqual([]);
    expect(pr.summary.failed).toBe(0);
    expect(pr.summary.unknown).toBe(0);

    const lowered = lowerFileToIr(file);
    const applied = applyProvedChecksToIr(lowered.ir!, pr.proved);
    const bundle = emitCCoreBundle(applied.ir);
    const relC = bundle.code;
    const sliceType = bundle.registry.cValType(sliceT(numT("i32")));

    // Verify exact unchecked helper selection:
    // remSafeMin keeps MIN % -1 guard (noMinDivOverflow = false); remRawPos drops it (noMinDivOverflow = true)
    expect(extractCFnBody(relC, "remSafeMin")).toContain("triad_rem_safe_unchecked_i32");
    expect(extractCFnBody(relC, "remRawPos")).toContain("triad_rem_raw_unchecked_i32");
    expect(extractCFnBody(relC, "divSafeI32")).toContain("triad_div_unchecked_i32");
    expect(extractCFnBody(relC, "negSafeI32")).toContain("triad_neg_unchecked_i32");
    expect(extractCFnBody(relC, "shiftsSigned")).toContain("triad_shl_unchecked_i32");
    expect(extractCFnBody(relC, "shiftsSigned")).toContain("triad_shr_unchecked_i32");
    expect(extractCFnBody(relC, "shiftsSigned")).toContain("triad_ushr_unchecked_i32");

    const harness = `
#include <stdio.h>
int main(void) {
  TriadCtx ctx;
  triad_ctx_init(&ctx);
  int32_t r1 = ${cFnName("remSafeMin")}(&ctx, INT32_MIN, -1);
  int32_t r2 = ${cFnName("remRawPos")}(&ctx, -17, 5);
  int32_t r3 = ${cFnName("divSafeI32")}(&ctx, -17, 5);
  int32_t r4 = ${cFnName("negSafeI32")}(&ctx, -42);
  int32_t r5 = ${cFnName("shiftsSigned")}(&ctx, -16, 2);
  int32_t ok_code = ctx.trap_code;

  int32_t buf[4] = {1, 2, 3, 4};
  int32_t out[2] = {0, 0};
  ${sliceType} s_src = { buf, 2u };
  ${sliceType} s_dst = { out, 2u };
  ${cFnName("copyEq")}(&ctx, s_dst, s_src);
  int32_t copy_ok = ctx.trap_code;

  // Overlapping slices of equal length MUST still trap T013 even with T002 eliminated!
  ${sliceType} s_ov1 = { buf, 3u };
  ${sliceType} s_ov2 = { buf + 1, 3u };
  ${cFnName("copyEq")}(&ctx, s_ov1, s_ov2);
  int32_t ov_code = ctx.trap_code;

  printf("%d %d %d %d %d %d %d %d %d %d\\n", r1, r2, r3, r4, r5, ok_code, copy_ok, out[0], out[1], ov_code);
  return 0;
}
`;
    const expected = "0 -2 -3 42 1073741760 0 0 1 2 13";
    if (HAS_ASAN) {
      expect(compileAndRunAsanC(dir, "rel_cc", relC, harness).trim()).toBe(expected);
      if (hasClang()) {
        expect(compileAndRunAsanC(dir, "rel_clang", relC, harness, "clang").trim()).toBe(expected);
      }
    }
  }, 30_000);

  test("build --release (Node C, Node Wasm, Browser Wasm): TRIAD_TRACK_ALLOCS=0, check elimination, unknown allowed vs --strict, failed rejected, and runtime parity", async () => {
    const dir = makeTempDir("build-rel-");
    const okFile = join(dir, "ok-lib.ts");
    const cacheFile = join(dir, ".triad-cache", "prove.json");
    writeFileSync(
      okFile,
      `
import {
  i32, rem, requires, usize,
  type Ref, type Slice,
  type f64 as F64, type i32 as I32, type usize as Usize,
} from "@kw4r3n/triad-core";

function addBounded(x: I32, y: I32): I32 {
  "use rt";
  requires(x >= 0 && y >= 0 && x <= 1000 && y <= 1000);
  return x + y;
}

export function sumSafe(a: I32, b: I32): I32 {
  "use rt";
  requires(a >= 0 && b >= 0 && a <= 1000 && b <= 1000);
  return addBounded(a, b);
}

export function minRem(a: I32, b: I32): I32 {
  "use rt";
  requires(b !== 0);
  return rem(a, b);
}

export function withUnknownFloat(f: F64): I32 {
  "use rt";
  return i32(f);
}

export function sumSlice(s: Ref<Slice<I32>>): I32 {
  "use rt";
  let acc: I32 = 0;
  for (let i: Usize = 0; i < s.length; i++) {
    acc = acc + s.get(i);
  }
  return acc;
}
`,
    );

    // Check TRIAD_TRACK_ALLOCS=0 in both Node-API C and Wasm emitters
    const lowered = lowerFileToIr(okFile);
    expect(emitNodeAddonC(lowered.ir!, { trackAllocs: false })).toContain("#define TRIAD_TRACK_ALLOCS 0");
    expect(emitWasmBundle(lowered.ir!, { trackAllocs: false }).code).toContain("#define TRIAD_TRACK_ALLOCS 0");

    // Non-strict --release succeeds even with `unknown` obligations (keeps checks for unknown!)
    const nodeC = await buildProject({
      entryFile: okFile,
      outDir: join(dir, "dist-node-c"),
      target: "node",
      backend: "c",
      release: true,
      proveCacheFile: cacheFile,
    });
    expect(nodeC.diagnostics).toEqual([]);
    expect(nodeC.release).toBe(true);
    expect(nodeC.provedEliminated).toBeGreaterThan(0);

    const nodeWasm = await buildProject({
      entryFile: okFile,
      outDir: join(dir, "dist-node-wasm"),
      target: "node",
      backend: "wasm",
      release: true,
      proveCacheFile: cacheFile,
    });
    expect(nodeWasm.diagnostics).toEqual([]);
    expect(nodeWasm.provedEliminated).toBeGreaterThan(0);

    const browserWasm = await buildProject({
      entryFile: okFile,
      outDir: join(dir, "dist-browser"),
      target: "browser",
      backend: "wasm",
      release: true,
      proveCacheFile: cacheFile,
    });
    expect(browserWasm.diagnostics).toEqual([]);
    expect(browserWasm.provedEliminated).toBeGreaterThan(0);

    // Verify runtime behavior on both Node C and Node Wasm release bundles
    for (const outDir of ["dist-node-c", "dist-node-wasm"]) {
      const mod = (await import(pathToFileURL(join(dir, outDir, "app.js")).href)) as {
        load: () => Promise<{
          exports: Record<string, (...a: unknown[]) => unknown>;
          stop: () => Promise<void>;
        }>;
      };
      const loaded = await mod.load();
      try {
        expect(loaded.exports.sumSafe!(12, 30)).toBe(42);
        expect(loaded.exports.minRem!(-2147483648, -1)).toBe(0);
        expect(loaded.exports.withUnknownFloat!(7)).toBe(7);
        // Remaining unproved float cast MUST still trap T003!
        expect(() => loaded.exports.withUnknownFloat!(1.5)).toThrow(/T003/);
        // Exported requires MUST still trap T004!
        expect(() => loaded.exports.sumSafe!(-1, 5)).toThrow(/T004/);
      } finally {
        await loaded.stop();
      }
    }

    // --release --strict rejects `unknown` obligations
    const strictFail = await buildProject({
      entryFile: okFile,
      outDir: join(dir, "dist-strict"),
      target: "node",
      backend: "c",
      release: true,
      strict: true,
      proveCacheFile: cacheFile,
    });
    expect(strictFail.diagnostics.some((d) => d.severity === "error" && d.code === "T003")).toBe(true);
    expect(strictFail.outputs).toEqual([]);

    // --release (non-strict) rejects `failed` (`exact: true`) obligations
    const badFile = join(dir, "bad-lib.ts");
    writeFileSync(
      badFile,
      `
import { divTrunc, i32, type i32 as I32 } from "@kw4r3n/triad-core";
export function badDiv(a: I32, b: I32): I32 {
  "use rt";
  return divTrunc(a, b);
}
`,
    );
    const failedRel = await buildProject({
      entryFile: badFile,
      outDir: join(dir, "dist-bad"),
      target: "node",
      backend: "c",
      release: true,
      proveCacheFile: cacheFile,
    });
    expect(failedRel.diagnostics.some((d) => d.severity === "error" && d.code === "T007")).toBe(true);
    expect(failedRel.outputs).toEqual([]);
  }, 30_000);

  test("caches proofs in .triad-cache/prove.json, skips read-only cache dirs harmlessly, and CLI prove / build --release exit cleanly", async () => {
    const dir = makeTempDir("cache-cli-");
    const helperFile = join(dir, "helper.ts");
    const entryFile = join(dir, "entry.ts");
    const cacheFile = join(dir, ".triad-cache", "prove.json");

    writeFileSync(
      helperFile,
      `
import { ensures, i32, requires, type i32 as I32 } from "@kw4r3n/triad-core";
export function incPos(x: I32): I32 {
  "use rt";
  requires(x >= 0 && x <= 100);
  ensures((r: I32) => r >= 1 && r <= 101);
  return x + 1;
}
`,
    );
    writeFileSync(
      entryFile,
      `
import { i32, requires, type i32 as I32 } from "@kw4r3n/triad-core";
import { incPos } from "./helper.ts";
export function useHelper(n: I32): I32 {
  "use rt";
  requires(n >= 0 && n <= 100);
  return incPos(n) + 1;
}
`,
    );

    const r1 = await proveFile(entryFile, { all: true, cacheFile });
    expect(r1.diagnostics).toEqual([]);
    expect(r1.summary.functions).toBe(2);
    expect(r1.summary.cached).toBe(0);
    expect(r1.summary.failed).toBe(0);
    expect(existsSync(cacheFile)).toBe(true);

    const r2 = await proveFile(entryFile, { all: true, cacheFile });
    expect(r2.summary.cached).toBe(2);
    expect(r2.functions.map((f) => ({ fn: f.fn, obligations: f.obligations, rt: f.remainingRtTrapSites }))).toEqual(
      r1.functions.map((f) => ({ fn: f.fn, obligations: f.obligations, rt: f.remainingRtTrapSites })),
    );

    // Read-only cache directory must not throw (D7)
    if (process.platform !== "win32") {
      const roDir = join(dir, "ro-cache");
      mkdirSync(roDir, { recursive: true });
      const prevMode = statSync(roDir).mode;
      chmodSync(roDir, 0o555);
      try {
        const rRo = await proveFile(entryFile, { cacheFile: join(roDir, "prove.json") });
        expect(rRo.diagnostics).toEqual([]);
        expect(rRo.summary.failed).toBe(0);
      } finally {
        chmodSync(roDir, prevMode);
      }
    }

    // In-process CLI `prove --json --all --no-cache`
    const cliJson = await runCli(["prove", "--all", "--no-cache", "--json", entryFile]);
    expect(cliJson.code).toBe(0);
    expect(cliJson.stderr).toBe("");
    const items = parseNdjson<{ kind: string; functions?: number; failed?: number }>(cliJson.stdout);
    expect(items.filter((i) => i.kind === "prove-fn").length).toBe(2);
    expect(items.find((i) => i.kind === "prove-summary")).toMatchObject({ functions: 2, failed: 0 });

    // CLI flag validation errors return exit code 2
    expect((await runCli(["prove", "--release", entryFile])).code).toBe(2);
    expect((await runCli(["build", "--target=node", "--strict", entryFile])).code).toBe(2);
    expect((await runCli(["prove", "--timeout=0", entryFile])).code).toBe(2);

    // Real subprocess CLI invocation must terminate cleanly (verifies shutdownSmt() avoids pthread hang!)
    const subOut = execFileSync(process.execPath, [CLI_PATH, "prove", "--no-cache", "--json", entryFile], {
      encoding: "utf8",
      timeout: 30_000,
    });
    const subItems = parseNdjson<{ kind: string; failed?: number }>(subOut);
    expect(subItems.find((i) => i.kind === "prove-summary")?.failed).toBe(0);
  });

  test("edge cases: float literal casts, monomorphized generics, doWhile invariant, private requires sub-obligation & cfn guard, cache invalidation, and timeout diagnostics", async () => {
    const dir = makeTempDir("edge-");
    const file = join(dir, "edge.ts");
    const cacheFile = join(dir, ".triad-cache", "prove.json");
    writeFileSync(
      file,
      `
import {
  cfn, i32, invariant, requires, u8, usize,
  type Ptr, type Ref, type Slice,
  type f64 as F64, type i32 as I32, type u8 as U8, type usize as Usize,
} from "@kw4r3n/triad-core";

export function castExactLit(): Usize {
  "use rt";
  return usize(42);
}

export function castOutOfRangeLit(): U8 {
  "use rt";
  return u8(300);
}

export function castFractionalLit(): I32 {
  "use rt";
  return i32(1.5);
}

export function castFloatVar(f: F64): I32 {
  "use rt";
  return i32(f);
}

function firstElem<T>(s: Ref<Slice<T>>): T {
  "use rt";
  requires(s.length >= 1);
  return s.get(usize(0));
}

export function useGeneric(s: Ref<Slice<I32>>): I32 {
  "use rt";
  requires(s.length >= 1);
  return firstElem<I32>(s);
}

export function doWhileCount(s: Ref<Slice<I32>>): I32 {
  "use rt";
  requires(s.length >= 1);
  let i: Usize = 0;
  let last: I32 = 0;
  do {
    invariant(i <= s.length);
    if (i < s.length) {
      last = s.get(i);
      i = i + 1;
    }
  } while (i < s.length);
  return last;
}

export function badDoWhileInv(s: Ref<Slice<I32>>): I32 {
  "use rt";
  requires(s.length >= 1);
  let i: Usize = 0;
  let last: I32 = 0;
  do {
    invariant(i < s.length);
    last = s.get(i);
    i = i + 1;
  } while (i < s.length);
  return last;
}

function privReqHasUnprovedSub(x: I32): I32 {
  "use rt";
  requires(x + 1 > 0);
  return x;
}

export function callPrivReqSub(n: I32): I32 {
  "use rt";
  requires(n >= 0 && n <= 10);
  return privReqHasUnprovedSub(n);
}

function privCfnTarget(x: I32): I32 {
  "use rt";
  requires(x >= 0);
  return x;
}

export function callPrivCfnSafely(): I32 {
  "use rt";
  return privCfnTarget(i32(5));
}

export function exposeCfn(): Ptr<(x: I32) => I32> {
  "use rt";
  "use unsafe";
  return cfn(privCfnTarget);
}
`,
    );

    const res = await proveFile(file, { cacheFile });
    expect(res.diagnostics).toEqual([]);
    const byFn = new Map(res.functions.map((f) => [f.fn, f]));

    // 1. Exact integer literal constructor folds in IR (0 T003 obligations) while invalid/var casts keep checked T003
    expect(byFn.get("castExactLit")!.summary).toMatchObject({ proved: 0, failed: 0, unknown: 0 });
    expect(byFn.get("castOutOfRangeLit")!.obligations[0]).toMatchObject({ kind: "T003", status: "failed" });
    expect(byFn.get("castFractionalLit")!.obligations[0]).toMatchObject({ kind: "T003", status: "failed" });
    expect(byFn.get("castFloatVar")!.obligations[0]).toMatchObject({ kind: "T003", status: "unknown" });

    // Check emitted C for folded literal constructor vs variable/fractional float cast
    const lowered = lowerFileToIr(file);
    const devC = emitCCore(lowered.ir!);
    expect(extractCFnBody(devC, "castExactLit")).not.toContain("triad_cast_f64_to_u32");
    const applied = applyProvedChecksToIr(lowered.ir!, res.proved);
    const relC = emitCCore(applied.ir);
    expect(extractCFnBody(relC, "castExactLit")).not.toContain("triad_cast_f64_to_u32");
    expect(extractCFnBody(relC, "castFloatVar")).toContain("triad_cast_f64_to_i32");
    expect(extractCFnBody(relC, "castFractionalLit")).toContain("triad_cast_f64_to_i32");

    // 2. Monomorphized generic IS proved (and its private requires is stripped since only `useGeneric` calls it)
    const monoFn = res.functions.find((f) => f.fn.startsWith("firstElem"));
    expect(monoFn).toBeDefined();
    expect(monoFn!.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    expect(byFn.get("useGeneric")!.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    expect(res.summary.skipped.some((s) => s.fn === "firstElem")).toBe(false);

    // 3. doWhile + invariant (valid invariant proved & stripped; off-by-one invariant fails T010 matching emit-c-core)
    expect(byFn.get("doWhileCount")!.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    expect(extractCFnBody(relC, "doWhileCount")).not.toContain("triad_set_trap(ctx, 10");
    expect(byFn.get("badDoWhileInv")!.obligations.some((o) => o.kind === "T010" && o.status === "failed")).toBe(true);
    expect(extractCFnBody(relC, "badDoWhileInv")).toContain("triad_set_trap(ctx, 10");

    // 4. Private `requires` with unproved sub-obligation (`x + 1` can overflow when proving fn standalone) MUST NOT be stripped!
    expect(res.proved.provedPrivateRequires.has("privReqHasUnprovedSub")).toBe(false);
    expect(extractCFnBody(relC, "privReqHasUnprovedSub")).toContain("triad_set_trap(ctx, 4");

    // 5. Private function wrapped via `cfn(...)` is externally callable -> requires MUST NOT be stripped!
    expect(res.proved.provedPrivateRequires.has("privCfnTarget")).toBe(false);
    expect(extractCFnBody(relC, "privCfnTarget")).toContain("triad_set_trap(ctx, 4");

    // 6. Cache invalidation when callee contract changes
    const invDir = makeTempDir("cache-inv-");
    const cCallee = join(invDir, "callee.ts");
    const cCaller = join(invDir, "caller.ts");
    const invCache = join(invDir, ".triad-cache", "prove.json");
    writeFileSync(
      cCallee,
      `
import { ensures, type i32 as I32 } from "@kw4r3n/triad-core";
export function getVal(): I32 {
  "use rt";
  ensures((r: I32) => r > 0);
  return 5;
}
`,
    );
    writeFileSync(
      cCaller,
      `
import { divTrunc, i32, type i32 as I32 } from "@kw4r3n/triad-core";
import { getVal } from "./callee.ts";
export function divByVal(): I32 {
  "use rt";
  return divTrunc(i32(10), getVal());
}
`,
    );
    const inv1 = await proveFile(cCaller, { cacheFile: invCache });
    expect(inv1.summary).toMatchObject({ failed: 0, unknown: 0, cached: 0 });
    const inv2 = await proveFile(cCaller, { cacheFile: invCache });
    expect(inv2.summary.cached).toBe(1);
    // Weaken callee `ensures` so `getVal()` may now return 0 -> caller cache MUST invalidate!
    writeFileSync(
      cCallee,
      `
import { ensures, type i32 as I32 } from "@kw4r3n/triad-core";
export function getVal(): I32 {
  "use rt";
  ensures((r: I32) => r >= 0);
  return 5;
}
`,
    );
    const inv3 = await proveFile(cCaller, { cacheFile: invCache });
    expect(inv3.summary.cached).toBe(0);
    expect(inv3.functions[0]!.obligations.find((o) => o.kind === "T007")?.status).toBe("unknown");

    // 7. `collectReleaseProveDiagnostics` timeout behavior under strict vs non-strict
    const synthTimeoutRes = {
      ...inv3,
      functions: [
        {
          ...inv3.functions[0]!,
          obligations: [
            {
              kind: "T001" as const,
              label: "timeout test",
              range: { start: { line: 1, col: 1 }, end: { line: 1, col: 2 } },
              status: "timeout" as const,
            },
          ],
          summary: { proved: 0, failed: 0, unknown: 0, timeout: 1 },
        },
      ],
    };
    expect(collectReleaseProveDiagnostics(synthTimeoutRes, false)).toEqual([]);
    const strictTimeoutDiags = collectReleaseProveDiagnostics(synthTimeoutRes, true);
    expect(strictTimeoutDiags).toHaveLength(1);
    expect(strictTimeoutDiags[0]).toMatchObject({ severity: "error", code: "T001" });
    expect(strictTimeoutDiags[0]!.message).toContain("(hint:");

    const synthUnknownRes = {
      ...inv3,
      functions: [
        {
          ...inv3.functions[0]!,
          obligations: (["T001", "T002", "T003", "T007"] as const).map((kind, i) => ({
            kind,
            label: `unknown ${kind}`,
            range: { start: { line: i + 1, col: 1 }, end: { line: i + 1, col: 2 } },
            status: "unknown" as const,
          })),
          summary: { proved: 0, failed: 0, unknown: 4, timeout: 0 },
        },
      ],
    };
    const strictUnknownDiags = collectReleaseProveDiagnostics(synthUnknownRes, true);
    expect(strictUnknownDiags).toHaveLength(4);
    for (const d of strictUnknownDiags) {
      expect(d.message).toContain("(hint:");
    }
    expect(strictUnknownDiags.find((d) => d.code === "T001")!.message).toContain("wrapAdd");
    expect(strictUnknownDiags.find((d) => d.code === "T002")!.message).toContain("length guard");
    expect(strictUnknownDiags.find((d) => d.code === "T003")!.message).toContain("strict/rt");
    expect(strictUnknownDiags.find((d) => d.code === "T007")!.message).toContain("divisor");
  });

  test("CLI `build --release` / `build --release --strict` and `prove` human failure output return proper exit codes", async () => {
    const dir = makeTempDir("cli-rel-");
    const okFile = join(dir, "ok.ts");
    const unkFile = join(dir, "unk.ts");
    const badFile = join(dir, "bad.ts");

    writeFileSync(
      okFile,
      `
import { requires, type i32 as I32 } from "@kw4r3n/triad-core";
export function safeInc(x: I32): I32 {
  "use rt";
  requires(x >= 0 && x < 100);
  return x + 1;
}
`,
    );
    writeFileSync(
      unkFile,
      `
import { i32, type f64 as F64, type i32 as I32 } from "@kw4r3n/triad-core";
export function castF(f: F64): I32 {
  "use rt";
  return i32(f);
}
`,
    );
    writeFileSync(
      badFile,
      `
import { divTrunc, type i32 as I32 } from "@kw4r3n/triad-core";
export function badDiv(a: I32, b: I32): I32 {
  "use rt";
  return divTrunc(a, b);
}
`,
    );

    const relOk = await runCli([
      "build",
      "--target=node",
      "--backend=c",
      "--release",
      "--no-cache",
      "--json",
      `--out=${join(dir, "dist-ok")}`,
      okFile,
    ]);
    expect(relOk.code).toBe(0);
    const okJson = JSON.parse(relOk.stdout.trim()) as { release?: boolean; provedEliminated?: number };
    expect(okJson.release).toBe(true);
    expect(okJson.provedEliminated).toBeGreaterThan(0);

    const relUnk = await runCli([
      "build",
      "--target=node",
      "--backend=c",
      "--release",
      "--no-cache",
      "--json",
      `--out=${join(dir, "dist-unk")}`,
      unkFile,
    ]);
    expect(relUnk.code).toBe(0);

    const relStrictUnk = await runCli([
      "build",
      "--target=node",
      "--backend=c",
      "--release",
      "--strict",
      "--no-cache",
      "--json",
      `--out=${join(dir, "dist-strict")}`,
      unkFile,
    ]);
    expect(relStrictUnk.code).toBe(1);

    const relBad = await runCli([
      "build",
      "--target=node",
      "--backend=c",
      "--release",
      "--no-cache",
      "--json",
      `--out=${join(dir, "dist-bad")}`,
      badFile,
    ]);
    expect(relBad.code).toBe(1);

    const proveUnk = await runCli(["prove", "--no-cache", unkFile]);
    expect(proveUnk.code).toBe(0);

    const proveStrictUnk = await runCli(["prove", "--strict", "--no-cache", unkFile]);
    expect(proveStrictUnk.code).toBe(1);

    const proveBad = await runCli(["prove", "--no-cache", badFile]);
    expect(proveBad.code).toBe(1);
    expect(proveBad.stdout).toContain("FAILED");
    expect(proveBad.stdout).toContain("model=");
  }, 20_000);

  test("soundness hardening: mutating loop conditions (while/doWhile), pathExact/pathHavoced demotion, inv.pre, Option<boolean> cond, switch default/fallthrough/tagged, and ASan release check preservation", async () => {
    const dir = makeTempDir("soundness-");
    const file = join(dir, "soundness.ts");
    const cacheFile = join(dir, ".triad-cache", "prove.json");
    writeFileSync(
      file,
      `
import {
  OwnedStruct, Vec, divTrunc, ensures, f64, i32, invariant, requires, usize,
  type Alloc, type Mut, type Ref, type Slice,
  type f64 as F64, type i32 as I32, type usize as Usize,
} from "@kw4r3n/triad-core";

export function whilePopNoFalseProve(alloc: Alloc): I32 {
  "use owned";
  const v = Vec.create<I32>(alloc, usize(4));
  v.push(i32(10));
  while (v.pop() !== undefined) {}
  return v.get(usize(0));
}

export function doWhilePopBreaksInv(alloc: Alloc): I32 {
  "use owned";
  const v = Vec.create<I32>(alloc, usize(4));
  v.push(i32(10));
  do {
    invariant(v.length >= 1);
  } while (v.pop() !== undefined);
  return v.get(usize(0));
}

export function doWhileCondPreDivZero(): I32 {
  "use rt";
  let i: I32 = 1;
  do {
    invariant(i > 0);
  } while (i-- > 1);
  return divTrunc(i32(10), i);
}

function isPos(x: I32): boolean {
  "use rt";
  return x > 0;
}

export function safeUnmodeledIf(x: I32): I32 {
  "use rt";
  if (isPos(x)) return divTrunc(i32(10), x);
  return 0;
}

export function safeUnmodeledEarlyRet(x: I32): I32 {
  "use rt";
  if (!isPos(x)) return 0;
  return divTrunc(i32(10), x);
}

export function safeFloatJoin(): I32 {
  "use rt";
  const f: F64 = f64(0);
  let y: I32 = 1;
  if (f > f64(0)) {
    y = 0;
  }
  return divTrunc(i32(10), y);
}

export function safeHavocGuard(s: Ref<Slice<I32>>, x: I32): I32 {
  "use rt";
  let found: I32 = 0;
  for (let i: Usize = 0; i < s.length; i++) {
    if (s.get(i) === 1 && x > 0) found = 1;
  }
  if (found === 1) return divTrunc(i32(10), x);
  return 0;
}

export function safeForBreakUnreachable(): I32 {
  "use rt";
  for (let i: I32 = 0; i < 10; i++) {
    if (i === 5) break;
    if (i === 7) return divTrunc(i32(10), i - 7);
  }
  return 0;
}

function optBoolCallee(c: boolean): boolean | undefined {
  "use rt";
  requires((c ? true : undefined) !== undefined || !c);
  ensures((r: boolean | undefined) => (c ? r === true : r === undefined));
  return c ? true : undefined;
}

export function optBoolCaller(c: boolean): boolean {
  "use rt";
  const r = optBoolCallee(c);
  return r === undefined ? false : r;
}

function makeBox(x: Usize): OwnedStruct<{ v: Usize }> {
  "use owned";
  ensures((r: OwnedStruct<{ v: Usize }>) => r.v === x);
  return OwnedStruct.create({ v: x });
}

export function invWithPre(s: Ref<Slice<I32>>): I32 {
  "use owned";
  let i: Usize = 0;
  while (i < s.length) {
    invariant(makeBox(i).v <= s.length);
    i = i + 1;
  }
  return 0;
}

export function divNegConst(a: I32): I32 {
  "use rt";
  requires(a >= 0 && a <= 100);
  ensures((r: I32) => r <= 0 && r >= -50);
  return divTrunc(a, i32(-2));
}

function mutOptBox(b: Mut<OwnedStruct<{ opt: I32 | undefined }>>): void {
  "use owned";
  b.opt = i32(5);
}

export function safeMutOwnedStructOpt(): I32 {
  "use owned";
  const b = OwnedStruct.create<{ opt: I32 | undefined }>({ opt: i32(1) });
  mutOptBox(b);
  const v = b.opt;
  if (v !== undefined) return divTrunc(i32(10), v);
  return 0;
}

export function switchDefaultBeforeCase(x: I32): I32 {
  "use rt";
  requires(x > -2147483647);
  switch (x) {
    case 1:
      return 10;
    default:
      return divTrunc(i32(10), x - 2);
    case 2:
      return 20;
  }
}

export function switchFallthroughBad(x: I32): I32 {
  "use rt";
  let y: I32 = 0;
  switch (x) {
    case 0:
      y = 1;
      break;
    case 1:
      return divTrunc(i32(10), y);
    default:
      return 0;
  }
  return y;
}

type Msg = { readonly kind: "a"; readonly v: I32 } | { readonly kind: "b"; readonly w: I32 };
export function switchSliceTagged(s: Ref<Slice<Msg>>): I32 {
  "use rt";
  requires(s.length >= 1);
  ensures((r: I32) => r === 1 || r === 2);
  const m = s.get(usize(0));
  switch (m.kind) {
    case "a":
      return 1;
    case "b":
      return 2;
  }
}

export const arrowManagedContract = (x: number): number => {
  requires(x >= 0);
  return x;
};
`,
    );

    const res = await proveFile(file, { cacheFile });
    expect(res.diagnostics).toEqual([]);
    const byFn = new Map(res.functions.map((f) => [f.fn, f]));

    // Mutating loop conditions MUST NOT false-prove post-loop traps!
    expect(byFn.get("whilePopNoFalseProve")!.obligations.find((o) => o.kind === "T002")?.status).toBe("unknown");
    expect(byFn.get("doWhilePopBreaksInv")!.obligations.find((o) => o.kind === "T010")?.status).toBe("failed");
    expect(byFn.get("doWhilePopBreaksInv")!.obligations.find((o) => o.kind === "T002")?.status).toBe("unknown");
    expect(byFn.get("doWhileCondPreDivZero")!.obligations.find((o) => o.kind === "T007")?.status).toBe("unknown");

    // Safe functions under inexact / havoced guards MUST demote to `unknown`, NEVER false `failed`!
    for (const fnName of [
      "safeUnmodeledIf",
      "safeUnmodeledEarlyRet",
      "safeFloatJoin",
      "safeHavocGuard",
      "safeForBreakUnreachable",
      "safeMutOwnedStructOpt",
    ]) {
      expect(byFn.get(fnName)!.summary.failed, `${fnName} falsely failed`).toBe(0);
      expect(byFn.get(fnName)!.obligations.find((o) => o.kind === "T007")?.status).toBe("unknown");
    }

    // Option<boolean> cond, inv.pre, negative const divTrunc, switch default-before-case & tagged slice exhaustiveness ALL prove!
    for (const fnName of ["optBoolCaller", "invWithPre", "divNegConst", "switchDefaultBeforeCase", "switchSliceTagged"]) {
      expect(byFn.get(fnName)!.summary, `${fnName}: ${JSON.stringify(byFn.get(fnName)!.obligations)}`).toMatchObject({
        failed: 0,
        unknown: 0,
        timeout: 0,
      });
    }

    // Terminating switch with bug on direct case 1 entry STILL reports failed with x=1
    const ft = byFn.get("switchFallthroughBad")!.obligations.find((o) => o.kind === "T007");
    expect(ft?.status).toBe("failed");
    expect(ft?.counterexample?.x).toBe(1);

    // Top-level arrow managed function with contract reported in skipped
    expect(res.summary.skipped).toEqual(
      expect.arrayContaining([expect.objectContaining({ fn: "arrowManagedContract", reason: "managed" })]),
    );

    // ASan/UBSan runtime check on release-eliminated C: whilePopNoFalseProve MUST still trap T002 and doWhileCondPreDivZero MUST still trap T007 (zero OOB / zero SIGFPE)!
    const lowered = lowerFileToIr(file);
    const applied = applyProvedChecksToIr(lowered.ir!, res.proved);
    const relC = emitCCore(applied.ir);
    const harness = `
#include <stdio.h>
int main(void) {
  TriadCtx ctx1;
  triad_ctx_init(&ctx1);
  (void)${cFnName("whilePopNoFalseProve")}(&ctx1, 0u);
  int32_t c1 = ctx1.trap_code;

  TriadCtx ctx2;
  triad_ctx_init(&ctx2);
  (void)${cFnName("doWhileCondPreDivZero")}(&ctx2);
  int32_t c2 = ctx2.trap_code;

  TriadCtx ctx3;
  triad_ctx_init(&ctx3);
  int32_t r3 = ${cFnName("switchDefaultBeforeCase")}(&ctx3, 5);
  int32_t c3 = ctx3.trap_code;

  printf("%d %d %d %d\\n", c1, c2, r3, c3);
  return 0;
}
`;
    if (HAS_ASAN) {
      expect(compileAndRunAsanC(dir, "soundness_cc", relC, harness).trim()).toBe("2 7 3 0");
    }
  });

  test("externallyCallable preserves private requires for rtAudioKernel, Resource.own cleanup, export alias, and out-of-target callers", async () => {
    const dir = makeTempDir("ext-call-");
    const file = join(dir, "ext.ts");
    const cacheFile = join(dir, ".triad-cache", "prove.json");
    writeFileSync(
      file,
      `
import {
  OwnedStruct, Resource, Vec, divTrunc, f32, i32, requires, rtAudioKernel, usize,
  type Alloc, type Mut, type Slice,
  type f32 as F32, type i32 as I32, type usize as Usize,
} from "@kw4r3n/triad-core";

type KState = { gain: F32 };

function privAudio(st: Mut<OwnedStruct<KState>>, out: Mut<Slice<F32>>, frames: Usize): void {
  "use rt";
  requires(frames <= out.length);
  for (let i: Usize = 0; i < frames; i++) {
    out.set(i, st.gain);
  }
}

export const audioKernel = rtAudioKernel(privAudio);

export function callPrivAudioSafely(st: Mut<OwnedStruct<KState>>, out: Mut<Slice<F32>>): void {
  "use rt";
  privAudio(st, out, out.length);
}

function privResCleanup(v: Vec<I32>): void {
  "use owned";
  requires(v.length >= 1);
  v.set(usize(0), i32(0));
}

export function usePrivCleanup(alloc: Alloc): void {
  "use owned";
  const v = Vec.filled<I32>(alloc, usize(2), i32(1));
  privResCleanup(v);
  using _r = Resource.own(Vec.filled<I32>(alloc, usize(1), i32(1)), privResCleanup);
  void _r;
}

function privReexported(x: I32): I32 {
  "use rt";
  requires(x > 0);
  return divTrunc(i32(10), x);
}

export function callPrivReexported(): I32 {
  "use rt";
  return privReexported(i32(2));
}

export { privReexported as pubReexported };

function trulyPrivate(x: I32): I32 {
  "use rt";
  requires(x > 0);
  return divTrunc(i32(10), x);
}

export function callTrulyPrivate(): I32 {
  "use rt";
  return trulyPrivate(i32(2));
}
`,
    );

    const res = await proveFile(file, { cacheFile });
    expect(res.diagnostics).toEqual([]);
    expect(res.summary.failed).toBe(0);
    expect(res.summary.unknown).toBe(0);

    // Externally callable private functions MUST keep their `requires`!
    expect(res.proved.provedPrivateRequires.has("privAudio")).toBe(false);
    expect(res.proved.provedPrivateRequires.has("privResCleanup")).toBe(false);
    expect(res.proved.provedPrivateRequires.has("privReexported")).toBe(false);
    // Truly private helper called only with proved T004 IS stripped!
    expect(res.proved.provedPrivateRequires.has("trulyPrivate")).toBe(true);

    const lowered = lowerFileToIr(file);
    const applied = applyProvedChecksToIr(lowered.ir!, res.proved);
    const relC = emitCCore(applied.ir);
    expect(extractCFnBody(relC, "privAudio")).toContain("triad_set_trap(ctx, 4");
    expect(extractCFnBody(relC, "privResCleanup")).toContain("triad_set_trap(ctx, 4");
    expect(extractCFnBody(relC, "privReexported")).toContain("triad_set_trap(ctx, 4");
    expect(extractCFnBody(relC, "trulyPrivate")).not.toContain("triad_set_trap(ctx, 4");
  });

  test("external TRIAD_SMT shims exercise runExternal, concurrency=4, cvc5 flags, real timeout, solver-error non-caching, and TRIAD_SMT=wasm", async () => {
    const dir = makeTempDir("smt-shim-");
    const origEnv = process.env.TRIAD_SMT;
    const argsLog = join(dir, "args.log");

    // 1. Fake `z3` executable shim supporting --version, unsat, sat + get-value model, and timeout
    const z3Shim = writeNodeShim(
      dir,
      "fake-z3",
      `import { readFileSync } from "node:fs";
if (process.argv.includes("--version")) {
  console.log("FakeZ3 1.0");
  process.exit(0);
}
const input = readFileSync(0, "utf8");
const mode = process.env.FAKE_Z3_MODE || "unsat";
const qMatches = [...input.matchAll(/\\(echo "(__TRIAD_[QM]_\\d+__)"\\)/g)];
for (const m of qMatches) {
  const tag = m[1];
  console.log('"' + tag + '"');
  if (tag.startsWith("__TRIAD_M_")) {
    console.log("sat");
    const gv = /\\(get-value \\(([^)]+)\\)\\)/.exec(input.slice(m.index));
    const syms = gv ? gv[1].trim().split(/\\s+/) : [];
    console.log("(" + syms.map((s) => "(" + s + " 0)").join(" ") + ")");
  } else if (mode === "timeout") {
    console.log("unknown");
    console.log('(:reason-unknown "timeout")');
  } else if (mode === "error") {
    console.log('(error "simulated solver error")');
  } else if (mode === "sat") {
    console.log("sat");
    console.log('(:reason-unknown "")');
  } else {
    console.log("unsat");
    console.log('(:reason-unknown "")');
  }
}
`,
    );

    // 2. Fake `cvc5` executable shim verifying cvc5 CLI flags
    const cvc5Shim = writeNodeShim(
      dir,
      "fake-cvc5",
      `import { appendFileSync, readFileSync } from "node:fs";
if (process.argv.includes("--version")) {
  console.log("FakeCvc5 1.0");
  process.exit(0);
}
appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
const input = readFileSync(0, "utf8");
for (const m of input.matchAll(/\\(echo "(__TRIAD_Q_\\d+__)"\\)/g)) {
  console.log('"' + m[1] + '"');
  console.log("unsat");
}
`,
    );

    const srcFile = join(dir, "multi.ts");
    writeFileSync(
      srcFile,
      `
import { divTrunc, i32, requires, type i32 as I32 } from "@kw4r3n/triad-core";
export function f1(a: I32): I32 { "use rt"; requires(a >= 0 && a < 10); return a + 1; }
export function f2(a: I32): I32 { "use rt"; requires(a >= 0 && a < 10); return a + 2; }
export function f3(a: I32): I32 { "use rt"; requires(a >= 0 && a < 10); return a + 3; }
export function f4(a: I32): I32 { "use rt"; requires(a >= 0 && a < 10); return a + 4; }
export function f5(a: I32, b: I32): I32 { "use rt"; return divTrunc(a, b); }
`,
    );

    try {
      // Test fake z3 shim (concurrency = 4 over 5 functions)
      process.env.TRIAD_SMT = z3Shim;
      process.env.FAKE_Z3_MODE = "unsat";
      expect(detectSolver()).toMatchObject({ kind: "z3", id: "FakeZ3 1.0" });
      const rUnsat = await proveFile(srcFile, { cache: false });
      expect(rUnsat.solver).toBe("FakeZ3 1.0");
      expect(rUnsat.summary).toMatchObject({ functions: 5, failed: 0, unknown: 0, timeout: 0 });

      // Test sat + model extraction via external solver
      process.env.FAKE_Z3_MODE = "sat";
      const rSat = await proveFile(srcFile, { cache: false });
      expect(rSat.summary.failed).toBeGreaterThan(0);
      expect(rSat.functions.find((f) => f.fn === "f5")!.obligations[0]!.counterexample).toBeDefined();

      // Test real timeout via external solver + release strict rejection
      process.env.FAKE_Z3_MODE = "timeout";
      const rTimeout = await proveFile(srcFile, { cache: false, timeoutMs: 50 });
      expect(rTimeout.summary.timeout).toBeGreaterThan(0);
      expect(collectReleaseProveDiagnostics(rTimeout, false)).toEqual([]);
      expect(collectReleaseProveDiagnostics(rTimeout, true).length).toBeGreaterThan(0);

      // Test solver error is mapped to `unknown` and NOT persisted in `.triad-cache/prove.json`!
      const errCache = join(dir, ".triad-cache", "err-prove.json");
      process.env.FAKE_Z3_MODE = "error";
      const rErr = await proveFile(srcFile, { cacheFile: errCache });
      expect(rErr.summary.unknown).toBeGreaterThan(0);
      expect(existsSync(errCache)).toBe(false);

      // Test fake cvc5 shim receives cvc5-specific flags
      process.env.TRIAD_SMT = cvc5Shim;
      expect(detectSolver()).toMatchObject({ kind: "cvc5", id: "FakeCvc5 1.0" });
      const rCvc5 = await proveFile(srcFile, { cache: false, timeoutMs: 321 });
      expect(rCvc5.summary).toMatchObject({ functions: 5, failed: 0, unknown: 0, timeout: 0 });
      const loggedArgs = readFileSync(argsLog, "utf8");
      expect(loggedArgs).toContain('"--lang=smt2"');
      expect(loggedArgs).toContain('"--tlimit-per=321"');
      expect(loggedArgs).toContain('"--produce-models"');

      // Test explicit TRIAD_SMT=wasm fallback
      process.env.TRIAD_SMT = "wasm";
      expect(detectSolver()).toMatchObject({ kind: "z3-wasm", id: "z3-wasm@5.4.1" });
    } finally {
      delete process.env.FAKE_Z3_MODE;
      if (origEnv === undefined) delete process.env.TRIAD_SMT;
      else process.env.TRIAD_SMT = origEnv;
    }
  }, 30_000);

  test("Tier 1 regressions: checkLoop float break demotion, auto-inv timeoutMs propagation, callee line-shift cache stability, and smt.ts error/Phase2/probe fixes", async () => {
    const dir = makeTempDir("tier1-4b-");
    const origEnv = process.env.TRIAD_SMT;

    // 1. checkLoop: float-condition `break` and float loop conditions demote post-loop obligations to `unknown` (never false `failed`)
    const loopFile = join(dir, "loop-break.ts");
    writeFileSync(
      loopFile,
      `
import { divTrunc, f64, i32, requires, type f64 as F64, type i32 as I32 } from "@kw4r3n/triad-core";

export function floatBreakAfterLoop(y: I32, flt: F64): I32 {
  "use rt";
  requires(y > 0);
  while (y > 0) {
    if (flt > f64(1.0) && flt < f64(0.0)) break;
  }
  return divTrunc(i32(10), i32(0));
}

export function floatWhileCondBreak(b: boolean, flt: F64): I32 {
  "use rt";
  while (flt > f64(0.0)) {
    if (b) break;
  }
  return divTrunc(i32(10), i32(0));
}

export function floatDoWhileCondBreak(b: boolean, flt: F64): I32 {
  "use rt";
  do {
    if (b) break;
  } while (flt > f64(0.0));
  return divTrunc(i32(10), i32(0));
}
`,
    );
    const loopRes = await proveFile(loopFile, { cache: false });
    expect(loopRes.diagnostics).toEqual([]);
    for (const fnName of ["floatBreakAfterLoop", "floatWhileCondBreak", "floatDoWhileCondBreak"]) {
      const fnR = loopRes.functions.find((f) => f.fn === fnName)!;
      expect(fnR.summary.failed).toBe(0);
      expect(fnR.obligations.find((o) => o.kind === "T007")?.status).toBe("unknown");
    }

    // 2. computeIrFnCacheKey: shifting line numbers in callee's contract does not invalidate caller's cache
    const cCallee = join(dir, "callee.ts");
    const cCaller = join(dir, "caller.ts");
    const cCache = join(dir, ".triad-cache", "line-shift.json");
    const calleeBody = `import { ensures, type i32 as I32 } from "@kw4r3n/triad-core";
export function getPos(): I32 {
  "use rt";
  ensures((r: I32) => r > 0);
  return 7;
}
`;
    writeFileSync(cCallee, calleeBody);
    writeFileSync(
      cCaller,
      `import { divTrunc, i32, type i32 as I32 } from "@kw4r3n/triad-core";
import { getPos } from "./callee.ts";
export function divByPos(): I32 {
  "use rt";
  return divTrunc(i32(14), getPos());
}
`,
    );
    const c1 = await proveFile(cCaller, { cacheFile: cCache });
    expect(c1.functions[0]!.cached).toBe(false);
    writeFileSync(cCallee, `\n\n\n\n${calleeBody}`);
    const c2 = await proveFile(cCaller, { cacheFile: cCache });
    expect(c2.functions[0]!.cached).toBe(true);

    // 3. synthesizeCountingAutoInvariants timeout propagation + smt.ts error isolation / Phase 2 / binProbeCache
    const timeoutLog = join(dir, "timeouts.log");
    const z3TimeoutShim = writeNodeShim(
      dir,
      "z3-timeout-shim",
      `import { appendFileSync, readFileSync } from "node:fs";
if (process.argv.includes("--version")) {
  console.log("TimeoutShimZ3 1.0");
  process.exit(0);
}
const input = readFileSync(0, "utf8");
for (const m of input.matchAll(/\\(set-option :timeout (\\d+)\\)/g)) {
  appendFileSync(${JSON.stringify(timeoutLog)}, m[1] + "\\n");
}
for (const m of input.matchAll(/\\(echo "(__TRIAD_[QM]_\\d+__)"\\)/g)) {
  console.log('"' + m[1] + '"');
  console.log("unsat");
}
`,
    );

    const z3EdgeShim = writeNodeShim(
      dir,
      "z3-edge-shim",
      `import { readFileSync } from "node:fs";
if (process.argv.includes("--version")) {
  console.log("EdgeShimZ3 1.0");
  process.exit(0);
}
const input = readFileSync(0, "utf8");
const mode = process.env.FAKE_EDGE_MODE || "err-isolation";
if (mode === "err-isolation") {
  console.log('"__TRIAD_Q_0__"');
  console.log('(error "q0 bad query")');
  console.log('"__TRIAD_Q_1__"');
} else if (mode === "phase2-truncated") {
  for (const m of input.matchAll(/\\(echo "(__TRIAD_[QM]_\\d+__)"\\)/g)) {
    console.log('"' + m[1] + '"');
    if (m[1].startsWith("__TRIAD_M_")) {
      console.log("sat");
      console.log("((x ");
    } else {
      console.log("sat");
    }
  }
} else if (mode === "phase2-timeout") {
  for (const m of input.matchAll(/\\(echo "(__TRIAD_[QM]_\\d+__)"\\)/g)) {
    if (m[1].startsWith("__TRIAD_M_")) {
      setTimeout(() => {}, 10_000);
    } else {
      console.log('"' + m[1] + '"');
      console.log("sat");
    }
  }
} else if (mode === "dup-model-vars") {
  for (const m of input.matchAll(/\\(echo "(__TRIAD_[QM]_\\d+__)"\\)/g)) {
    console.log('"' + m[1] + '"');
    if (m[1].startsWith("__TRIAD_M_")) {
      console.log("sat");
      console.log("((0 0) ((+ x 1) 6))");
    } else {
      console.log("sat");
    }
  }
}
`,
    );

    const forLoopFile = join(dir, "auto-inv-timeout.ts");
    writeFileSync(
      forLoopFile,
      `import { type Ref, type Slice, type i32 as I32, type usize as Usize } from "@kw4r3n/triad-core";
export function sumLoop(s: Ref<Slice<I32>>): I32 {
  "use rt";
  let acc: I32 = 0;
  for (let i: Usize = 0; i < s.length; i++) {
    acc = acc + s.get(i);
  }
  return acc;
}
`,
    );

    try {
      // 3a. sync algebraic counting auto-invariants run in 1 SMT batch and pass caller `timeoutMs`
      process.env.TRIAD_SMT = z3TimeoutShim;
      await proveFile(forLoopFile, { cache: false, timeoutMs: 321 });
      const loggedTimeouts = readFileSync(timeoutLog, "utf8").trim().split("\n");
      expect(loggedTimeouts).toEqual(["321"]);

      // 3b. smt.ts batch error isolation & Phase 2 incomplete/timeout detection
      process.env.TRIAD_SMT = z3EdgeShim;
      process.env.FAKE_EDGE_MODE = "err-isolation";
      const errIso = await runSmtBatch("", [{ assertion: "true" }, { assertion: "true" }]);
      expect(errIso[0]).toMatchObject({ status: "error", error: '(error "q0 bad query")' });
      expect(errIso[1]!.status).toBe("error");
      expect(errIso[1]!.error).toBeUndefined();

      const mv = new Map([["x", "x"]]);
      process.env.FAKE_EDGE_MODE = "phase2-truncated";
      const p2Trunc = await runSmtBatch("(declare-const x Int)", [{ assertion: "(> x 0)", modelVars: mv }]);
      expect(p2Trunc[0]!.status).not.toBe("sat");

      process.env.FAKE_EDGE_MODE = "phase2-timeout";
      const p2Tout = await runSmtBatch(
        "(declare-const x Int)",
        [{ assertion: "(> x 0)", modelVars: mv }],
        { timeoutMs: 50 },
      );
      expect(p2Tout[0]!.status).toBe("timeout");

      process.env.FAKE_EDGE_MODE = "dup-model-vars";
      const dupRes = await runSmtBatch("(declare-const x Int)", [
        {
          assertion: "(> x 0)",
          modelVars: new Map([
            ["i", "0"],
            ["last", "0"],
            ["next", "(+ x 1)"],
          ]),
        },
      ]);
      expect(dupRes[0]).toEqual({ status: "sat", model: { i: 0, last: 0, next: 6 } });

      // 3c. binProbeCache does NOT cache missing `{ ok: false }` permanently
      const lateName = process.platform === "win32" ? "late-z3.cmd" : "late-z3";
      const lateZ3 = join(dir, lateName);
      process.env.TRIAD_SMT = lateZ3;
      expect(detectSolver()).toMatchObject({ kind: "z3", cmd: lateZ3, id: lateName });
      writeNodeShim(dir, "late-z3", 'console.log("LateZ3 1.0");\n');
      expect(detectSolver()).toMatchObject({ kind: "z3", cmd: lateZ3, id: "LateZ3 1.0" });
    } finally {
      delete process.env.FAKE_EDGE_MODE;
      if (origEnv === undefined) delete process.env.TRIAD_SMT;
      else process.env.TRIAD_SMT = origEnv;
    }

    // 4. Sync algebraic auto-invariants via proveIrModule + applyProvedChecksToIr preserves unproved fn identity
    const syncAutoFile = join(dir, "sync-auto-inv.ts");
    writeFileSync(
      syncAutoFile,
      `import { i32, type Ref, type Slice, type i32 as I32, type usize as Usize } from "@kw4r3n/triad-core";
export function sumMaskLoop(s: Ref<Slice<I32>>): I32 {
  "use rt";
  let last: I32 = i32(0);
  for (let i: Usize = 0; i < s.length; i++) {
    last = s.get(i);
  }
  return last;
}
export function unprovedId(x: I32): I32 {
  "use rt";
  return i32(x + 1);
}
`,
    );
    const lowered = lowerFileToIr(syncAutoFile);
    expect(lowered.diagnostics).toEqual([]);
    const irProve = await proveIrModule(lowered.ir!, { cache: false });
    const sumFnRes = irProve.functions.find((f) => f.fn === "sumMaskLoop")!;
    expect(sumFnRes.summary.failed).toBe(0);
    expect(sumFnRes.summary.proved).toBeGreaterThanOrEqual(2);
    const { ir: appliedIr, eliminated } = applyProvedChecksToIr(lowered.ir!, irProve.proved);
    expect(eliminated).toBeGreaterThanOrEqual(2);
    expect(appliedIr.fns.find((f) => f.name === "unprovedId")).toBe(
      lowered.ir!.fns.find((f) => f.name === "unprovedId"),
    );
  }, 30_000);

  test("Phase 1 #1: Option/Result-wrapped mutated callee params must not falsely prove T007 div-by-zero", async () => {
    const dir = makeTempDir("opt-res-mut-");
    const file = join(dir, "opt-res-mut.ts");
    writeFileSync(
      file,
      `
import {
  OwnedStruct, Result, Vec, divTrunc, ensures, i32, usize,
  type Alloc, type i32 as I32, type usize as Usize,
} from "@kw4r3n/triad-core";

function mutateOptStruct(x: OwnedStruct<{ a: I32 }> | undefined): I32 {
  "use owned";
  ensures((r: I32) => (x !== undefined ? r === x.a : r === 0));
  if (x !== undefined) {
    x.a = 99;
    return x.a;
  }
  return 0;
}

export function callOptStruct(): I32 {
  "use owned";
  const s = OwnedStruct.create({ a: i32(0) });
  const r = mutateOptStruct(s);
  return divTrunc(i32(10), r - 99);
}

function mutateOptVec(v: Vec<I32> | undefined): Usize {
  "use owned";
  ensures((r: Usize) => (v !== undefined ? r === v.length : r === 0));
  if (v !== undefined) {
    v.clear();
    return v.length;
  }
  return 0;
}

export function callOptVec(alloc: Alloc): Usize {
  "use owned";
  const v = Vec.filled(alloc, usize(1), i32(0));
  const r = mutateOptVec(v);
  return divTrunc(usize(10), r);
}

function mutateResVec(res: Result<Vec<I32>, I32>): Usize {
  "use owned";
  ensures((r: Usize) => (res.kind === "ok" ? r === res.value.length : r === 1));
  if (res.kind === "ok") {
    res.value.clear();
    return res.value.length;
  }
  return 1;
}

export function callResVec(alloc: Alloc): Usize {
  "use owned";
  const res: Result<Vec<I32>, I32> = Result.ok(Vec.filled(alloc, usize(1), i32(0)));
  const r = mutateResVec(res);
  return divTrunc(usize(10), r);
}

function mutateResErrVec(res: Result<I32, Vec<I32>>): Usize {
  "use owned";
  ensures((r: Usize) => (res.kind === "err" ? r === res.error.length : r === 1));
  if (res.kind === "err") {
    res.error.clear();
    return res.error.length;
  }
  return 1;
}

export function callResErrVec(alloc: Alloc): Usize {
  "use owned";
  const res: Result<I32, Vec<I32>> = Result.err(Vec.filled(alloc, usize(1), i32(0)));
  const r = mutateResErrVec(res);
  return divTrunc(usize(10), r);
}
`,
    );

    const res = await proveFile(file, { cache: false });
    expect(res.diagnostics).toEqual([]);
    const byFn = new Map(res.functions.map((f) => [f.fn, f]));

    for (const fnName of ["callOptStruct", "callOptVec", "callResVec", "callResErrVec"]) {
      const fnRes = byFn.get(fnName)!;
      const t007 = fnRes.obligations.find((o) => o.kind === "T007");
      expect(t007, `${fnName} must have a T007 obligation`).toBeDefined();
      expect(t007!.status, `${fnName} T007 must NOT be falsely proved`).not.toBe("proved");
      expect(t007!.status).toBe("unknown");
    }

    // `--release --strict` must reject all callers with T007 errors.
    const strictDiags = collectReleaseProveDiagnostics(res, true);
    for (const fnName of ["callOptStruct", "callOptVec", "callResVec", "callResErrVec"]) {
      expect(
        strictDiags.some((d) => d.code === "T007" && d.message.includes(`'${fnName}'`)),
        `${fnName} must be rejected under --release --strict`,
      ).toBe(true);
    }

    // Cache invalidation: mutating an Option<OwnedStruct> param must invalidate caller's prove cache.
    const invDir = makeTempDir("opt-mut-cache-");
    const cCallee = join(invDir, "callee.ts");
    const cCaller = join(invDir, "caller.ts");
    const cCache = join(invDir, ".triad-cache", "prove.json");
    writeFileSync(
      cCallee,
      `
import { OwnedStruct, ensures, type i32 as I32 } from "@kw4r3n/triad-core";
export function readOptStruct(x: OwnedStruct<{ a: I32 }> | undefined): I32 {
  "use owned";
  ensures((r: I32) => (x !== undefined ? r === x.a : r === 0));
  if (x !== undefined) return x.a;
  return 0;
}
`,
    );
    writeFileSync(
      cCaller,
      `
import { OwnedStruct, divTrunc, i32, type i32 as I32 } from "@kw4r3n/triad-core";
import { readOptStruct } from "./callee.ts";
export function divAfterOpt(): I32 {
  "use owned";
  const s = OwnedStruct.create({ a: i32(5) });
  const r = readOptStruct(s);
  return divTrunc(i32(10), r);
}
`,
    );
    const inv1 = await proveFile(cCaller, { cacheFile: cCache });
    expect(inv1.diagnostics).toEqual([]);
    expect(inv1.functions[0]!.obligations.find((o) => o.kind === "T007")?.status).toBe("proved");
    // Now edit callee to mutate `x.a = 0` inside `Option<OwnedStruct>` -> cache must invalidate & T007 becomes unknown!
    writeFileSync(
      cCallee,
      `
import { OwnedStruct, ensures, type i32 as I32 } from "@kw4r3n/triad-core";
export function readOptStruct(x: OwnedStruct<{ a: I32 }> | undefined): I32 {
  "use owned";
  ensures((r: I32) => (x !== undefined ? r === x.a : r === 0));
  if (x !== undefined) {
    x.a = 0;
    return x.a;
  }
  return 0;
}
`,
    );
    const inv2 = await proveFile(cCaller, { cacheFile: cCache });
    expect(inv2.diagnostics).toEqual([]);
    expect(inv2.functions[0]!.cached).toBe(false);
    expect(inv2.functions[0]!.obligations.find((o) => o.kind === "T007")?.status).toBe("unknown");
  });

  test("Phase 1 #8: short-circuit `a && panic(...)` and `a || panic(...)` do not cause SMT sort mismatch", async () => {
    const dir = makeTempDir("panic-logic-");
    const file = join(dir, "panic-logic.ts");
    writeFileSync(
      file,
      `
import { divTrunc, i32, panic, type i32 as I32 } from "@kw4r3n/triad-core";

export function guardAndPanicVal(x: I32): I32 {
  "use rt";
  const tripped: boolean = x === 0 && panic("zero");
  return tripped ? 0 : divTrunc(i32(10), x);
}

export function guardOrPanicVal(x: I32): I32 {
  "use rt";
  const ok: boolean = x !== 0 || panic("zero");
  return ok ? divTrunc(i32(10), x) : 0;
}

export function guardAndPanicIf(x: I32): I32 {
  "use rt";
  if (x === 0 && panic("zero")) return 0;
  return divTrunc(i32(10), x);
}

export function guardOrPanicIf(x: I32): I32 {
  "use rt";
  if (!(x !== 0 || panic("zero"))) return 0;
  return divTrunc(i32(10), x);
}
`,
    );

    const res = await proveFile(file, { cache: false });
    expect(res.diagnostics).toEqual([]);
    for (const fnName of ["guardAndPanicVal", "guardOrPanicVal", "guardAndPanicIf", "guardOrPanicIf"]) {
      const fnRes = res.functions.find((f) => f.fn === fnName)!;
      expect(fnRes.summary, `${fnName} should prove cleanly without sort mismatch`).toMatchObject({
        failed: 0,
        unknown: 0,
        timeout: 0,
      });
      expect(fnRes.obligations.find((o) => o.kind === "T007")?.status).toBe("proved");
    }
  });

  test("Phase 1 #12: literal-cast folding in loops, Phase 1 omits reason-unknown, Phase 2 skips inexact sat, and z3-wasm reset reuse", async () => {
    const dir = makeTempDir("perf-12-");
    const origEnv = process.env.TRIAD_SMT;

    // 1. Counting loop using integer literal constructors (`usize(0)`, `usize(1)`) folds to literals and proves cleanly
    const loopFile = join(dir, "ctor-loop.ts");
    writeFileSync(
      loopFile,
      `
import { i32, i64, u32, usize, type Ref, type Slice, type i32 as I32, type i64 as I64, type u32 as U32, type usize as Usize } from "@kw4r3n/triad-core";

export function sumWithCtors(s: Ref<Slice<I32>>): I32 {
  "use rt";
  let last: I32 = i32(0);
  for (let i: Usize = usize(0); i < s.length; i = i + usize(1)) {
    last = s.get(i);
  }
  return last;
}

export function bigIntCtors(): I64 {
  "use rt";
  const a: I64 = i64(42);
  const b: I32 = i32(7n);
  const c: U32 = u32(0);
  return a + i64(b) + i64(c);
}
`,
    );
    const lowered = lowerFileToIr(loopFile);
    expect(lowered.diagnostics).toEqual([]);
    const sumIr = lowered.ir!.fns.find((f) => f.name === "sumWithCtors")!;
    // All `i32(0)`, `usize(0)`, `usize(1)` folded directly to `lit` (zero `cast` nodes in IR)
    expect(JSON.stringify(sumIr.body)).not.toContain('"k":"cast"');

    const loopRes = await proveIrModule(lowered.ir!, { cache: false });
    const sumFnRes = loopRes.functions.find((f) => f.fn === "sumWithCtors")!;
    expect(sumFnRes.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    expect(sumFnRes.summary.proved).toBeGreaterThanOrEqual(2);

    // 2. Fake Z3 shim verifying:
    //    (a) Phase 1 omits `(get-info :reason-unknown)`
    //    (b) Follow-up `(get-info :reason-unknown)` only runs on bare `unknown` and resolves `timeout` vs `unknown`
    //    (c) Phase 2 (`__TRIAD_M_`) is skipped when obligations are `exact === false`
    const logFile = join(dir, "shim.log");
    const spyShim = writeNodeShim(
      dir,
      "z3-spy-shim",
      `import { appendFileSync, readFileSync } from "node:fs";
if (process.argv.includes("--version")) {
  console.log("SpyZ3 1.0");
  process.exit(0);
}
const input = readFileSync(0, "utf8");
const hasReason = input.includes("(get-info :reason-unknown)");
const hasModel = input.includes("__TRIAD_M_");
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ hasReason, hasModel }) + "\\n");
const mode = process.env.SPY_MODE || "unsat";
for (const m of input.matchAll(/\\(echo "(__TRIAD_[QM]_\\d+__)"\\)/g)) {
  const tag = m[1];
  console.log('"' + tag + '"');
  if (mode === "unknown-timeout") {
    console.log("unknown");
    if (hasReason) console.log('(:reason-unknown "timeout")');
  } else if (mode === "unknown-incomplete") {
    console.log("unknown");
    if (hasReason) console.log('(:reason-unknown "(incomplete (theory arithmetic))")');
  } else if (mode === "sat") {
    console.log("sat");
  } else {
    console.log("unsat");
  }
}
`,
    );

    const floatVarFile = join(dir, "inexact-sat.ts");
    writeFileSync(
      floatVarFile,
      `
import { i32, type f64 as F64, type i32 as I32 } from "@kw4r3n/triad-core";
export function castVar(f: F64): I32 {
  "use rt";
  return i32(f);
}
`,
    );

    try {
      process.env.TRIAD_SMT = spyShim;

      // (a) `unsat` batch sends NO `(get-info :reason-unknown)` and runs 1 call
      process.env.SPY_MODE = "unsat";
      const rUnsat = await runSmtBatch("(declare-const x Int)", [{ assertion: "false" }]);
      expect(rUnsat[0]!.status).toBe("unsat");

      // (b) bare `unknown` triggers targeted follow-up with `(get-info :reason-unknown)` -> `timeout`
      process.env.SPY_MODE = "unknown-timeout";
      const rTout = await runSmtBatch("(declare-const x Int)", [{ assertion: "(> x 0)" }]);
      expect(rTout[0]!.status).toBe("timeout");

      // (b2) genuine incomplete `unknown` stays `unknown`
      process.env.SPY_MODE = "unknown-incomplete";
      const rInc = await runSmtBatch("(declare-const x Int)", [{ assertion: "(> x 0)" }]);
      expect(rInc[0]!.status).toBe("unknown");

      // (c) Inexact `sat` obligation (`i32(f)`) skips Phase 2 model extraction completely!
      process.env.SPY_MODE = "sat";
      const inexactProve = await proveFile(floatVarFile, { cache: false });
      expect(inexactProve.functions[0]!.obligations[0]).toMatchObject({ kind: "T003", status: "unknown" });

      const calls = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { hasReason: boolean; hasModel: boolean });
      // Call 0: rUnsat Phase 1 -> no reason-unknown, no model
      expect(calls[0]).toEqual({ hasReason: false, hasModel: false });
      // Call 1+2: rTout Phase 1 (no reason) + follow-up (hasReason: true)
      expect(calls[1]).toEqual({ hasReason: false, hasModel: false });
      expect(calls[2]).toEqual({ hasReason: true, hasModel: false });
      // Call 3+4: rInc Phase 1 (no reason) + follow-up (hasReason: true)
      expect(calls[3]).toEqual({ hasReason: false, hasModel: false });
      expect(calls[4]).toEqual({ hasReason: true, hasModel: false });
      // Call 5: inexactProve Phase 1 ONLY (no Phase 2 model call!)
      expect(calls).toHaveLength(6);
      expect(calls[5]).toEqual({ hasReason: false, hasModel: false });

      // 3. Explicit `z3-wasm` context reuse via `(reset)` across QF_LIA -> QF_NIA -> models -> SMT error -> QF_LIA
      process.env.TRIAD_SMT = "wasm";
      const w1 = await runSmtBatch("(declare-const x Int)", [{ assertion: "(and (> x 0) (< x 0))" }], {
        logic: "QF_LIA",
      });
      expect(w1[0]!.status).toBe("unsat");
      const w2 = await runSmtBatch(
        "(declare-const a Int)\n(declare-const b Int)",
        [{ assertion: "(= (* a b) 6)", modelVars: new Map([["a", "a"], ["b", "b"]]) }],
        { logic: "QF_NIA" },
      );
      expect(w2[0]!.status).toBe("sat");
      expect(Number(w2[0]!.model!.a) * Number(w2[0]!.model!.b)).toBe(6);
      const wErr = await runSmtBatch("(declare-const bad Int)", [{ assertion: "(and bad true)" }], {
        logic: "QF_LIA",
      });
      expect(wErr[0]!.status).toBe("error");
      const w3 = await runSmtBatch("(declare-const x Int)", [{ assertion: "(and (>= x 5) (< x 5))" }], {
        logic: "QF_LIA",
      });
      expect(w3[0]!.status).toBe("unsat");
    } finally {
      delete process.env.SPY_MODE;
      if (origEnv === undefined) delete process.env.TRIAD_SMT;
      else process.env.TRIAD_SMT = origEnv;
    }
  }, 30_000);

  test("Phase 2 cleanup: vecReserve in loop preserves v.length and switch empty case before default lowers cleanly", async () => {
    const dir = makeTempDir("p2-clean-");
    const file = join(dir, "clean.ts");
    writeFileSync(
      file,
      `
import { Vec, divTrunc, i32, usize, type Alloc, type i32 as I32, type usize as Usize } from "@kw4r3n/triad-core";

export function reserveInLoopPreservesLen(alloc: Alloc, n: Usize): I32 {
  "use owned";
  const v = Vec.create<I32>(alloc, usize(4));
  v.push(i32(42));
  for (let i: Usize = 0; i < n; i++) {
    v.reserve(usize(16));
  }
  return v.get(usize(0));
}

export function switchEmptyCaseBeforeDefault(x: I32): I32 {
  "use rt";
  switch (x) {
    case 0:
      return i32(1);
    case 1:
    default:
      return divTrunc(i32(10), x);
  }
}

export function switchEmptyCaseBeforeDefaultBug(x: I32): I32 {
  "use rt";
  switch (x) {
    case 0:
      return i32(1);
    case 1:
    default:
      return divTrunc(i32(10), x - 1);
  }
}
`,
    );
    const lowered = lowerFileToIr(file);
    expect(lowered.diagnostics).toEqual([]);
    const swFn = lowered.ir!.fns.find((f) => f.name === "switchEmptyCaseBeforeDefault")!;
    const swStmt = swFn.body.find((s) => s.k === "switch")!;
    expect(swStmt.k === "switch" && swStmt.cases.length).toBe(2);

    const res = await proveFile(file, { cache: false });
    expect(res.diagnostics).toEqual([]);
    const byFn = new Map(res.functions.map((f) => [f.fn, f]));
    expect(byFn.get("reserveInLoopPreservesLen")!.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    expect(byFn.get("reserveInLoopPreservesLen")!.obligations.some((o) => o.kind === "T002" && o.status === "proved")).toBe(true);
    // In `case 1: default:`, `x === 0` is excluded by `case 0`, while `x === 1` enters `default`.
    expect(byFn.get("switchEmptyCaseBeforeDefault")!.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    const bugObl = byFn.get("switchEmptyCaseBeforeDefaultBug")!.obligations.find((o) => o.kind === "T007");
    expect(bugObl?.status).toBe("failed");
    expect(bugObl?.counterexample?.x).toBe(1);
  });

  test("Phase 3 #12: constant right-shift SMT encoding (u32 >>> const, i32 >> const) and signed >>> soundness", async () => {
    const dir = makeTempDir("p3-rshift-");
    const file = join(dir, "rshift.ts");
    writeFileSync(
      file,
      `
import { ensures, i32, requires, u32, type i32 as I32, type u32 as U32 } from "@kw4r3n/triad-core";

export function u32UshrAddSafe(s: U32): U32 {
  "use rt";
  return u32(1) + (s >>> u32(29));
}

export function u32UshrToI32Safe(x: U32): I32 {
  "use rt";
  return i32(x >>> u32(1));
}

export function u32UshrAddOverflowBug(s: U32): U32 {
  "use rt";
  return u32(4294967290) + (s >>> u32(29));
}

export function i32ShrDoubleSafe(x: I32): I32 {
  "use rt";
  ensures((r: I32) => (x === -3 ? r === -4 : x === -1 ? r === -2 : true));
  const h: I32 = x >> i32(1);
  return h + h;
}

export function signedUshrStaysUnmodeled(x: I32): I32 {
  "use rt";
  requires(x < i32(0));
  ensures((r: I32) => r < i32(0));
  return x >>> i32(1);
}
`,
    );

    const res = await proveFile(file, { cache: false });
    expect(res.diagnostics).toEqual([]);
    const byFn = new Map(res.functions.map((f) => [f.fn, f]));

    // u32(1) + (s >>> u32(29)): T009 + T001 both proved, zero RT traps remaining
    const uAdd = byFn.get("u32UshrAddSafe")!;
    expect(uAdd.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    expect(uAdd.summary.proved).toBeGreaterThanOrEqual(2);
    expect(uAdd.remainingRtTrapSites).toEqual([]);

    // i32(x >>> u32(1)): T009 + T003 both proved, zero RT traps remaining
    const uCast = byFn.get("u32UshrToI32Safe")!;
    expect(uCast.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    expect(uCast.summary.proved).toBeGreaterThanOrEqual(2);
    expect(uCast.remainingRtTrapSites).toEqual([]);

    // u32(4294967290) + (s >>> u32(29)): T001 overflow detected with counterexample
    const uBug = byFn.get("u32UshrAddOverflowBug")!;
    const bugT001 = uBug.obligations.find((o) => o.kind === "T001");
    expect(bugT001?.status).toBe("failed");
    expect(Number(bugT001?.counterexample?.s)).toBeGreaterThanOrEqual(6 * 2 ** 29);

    // i32 >> const: arithmetic shift equals Euclidean floor div (even on -1, -3) and h + h never overflows
    const iShr = byFn.get("i32ShrDoubleSafe")!;
    expect(iShr.summary).toMatchObject({ failed: 0, unknown: 0, timeout: 0 });
    expect(iShr.summary.proved).toBeGreaterThanOrEqual(3);
    expect(iShr.remainingRtTrapSites).toEqual([]);

    // Signed `>>>` is NOT floor div: `ensures(r < 0)` when `x < 0` is false for (-1) >>> 1 and must NOT be proved
    const sUshr = byFn.get("signedUshrStaysUnmodeled")!;
    const sEns = sUshr.obligations.find((o) => o.kind === "T005");
    expect(sEns?.status).toBe("unknown");
  });

  test("Phase 3 B10: proveFiles verifies union graph once, deduplicates shared deps, respects all/skipFiles/cache", async () => {
    const dir = makeTempDir("p3-prove-files-");
    const shared = join(dir, "shared.ts");
    const entryA = join(dir, "entryA.ts");
    const entryB = join(dir, "entryB.ts");
    const cacheFile = join(dir, ".triad-cache", "prove.json");

    writeFileSync(
      shared,
      `
import { ensures, i32, requires, type i32 as I32 } from "@kw4r3n/triad-core";

export function incBounded(x: I32): I32 {
  "use rt";
  requires(x >= i32(0) && x < i32(100));
  ensures((r: I32) => r === x + i32(1));
  return x + i32(1);
}
`,
    );
    writeFileSync(
      entryA,
      `
import { i32, type i32 as I32 } from "@kw4r3n/triad-core";
import { incBounded } from "./shared.ts";

export function callFromA(): I32 {
  "use rt";
  return incBounded(i32(10));
}
`,
    );
    writeFileSync(
      entryB,
      `
import { i32, requires, type i32 as I32 } from "@kw4r3n/triad-core";
import { incBounded } from "./shared.ts";

export function callFromB(): I32 {
  "use rt";
  return incBounded(i32(20));
}

export function managedWithContract(x: number): number {
  requires(x > 0);
  return x;
}
`,
    );

    const solver = detectSolver();

    // 1. Empty entry list returns clean empty result
    const empty = await proveFiles([], { cache: false, solver });
    expect(empty.diagnostics).toEqual([]);
    expect(empty.functions).toEqual([]);
    expect(empty.files).toEqual([]);

    // 2. Multi-target `all: true` proves each unique file & function once (even with duplicate entry)
    const rAll1 = await proveFiles([entryA, entryB, entryA], { all: true, cacheFile, solver });
    expect(rAll1.diagnostics).toEqual([]);
    expect(rAll1.files).toEqual([safeRealpath(entryA), safeRealpath(shared), safeRealpath(entryB)]);
    expect(rAll1.functions.map((f) => f.fn).sort()).toEqual(["callFromA", "callFromB", "incBounded"]);
    expect(rAll1.summary.failed).toBe(0);
    expect(rAll1.summary.unknown).toBe(0);
    expect(rAll1.summary.cached).toBe(0);
    expect(rAll1.summary.skipped).toEqual([
      { file: safeRealpath(entryB), fn: "managedWithContract", reason: "managed" },
    ]);

    // 3. Second call hits prove cache for all 3 functions
    const rAll2 = await proveFiles([entryA, entryB], { all: true, cacheFile, solver });
    expect(rAll2.diagnostics).toEqual([]);
    expect(rAll2.summary.functions).toBe(3);
    expect(rAll2.summary.cached).toBe(3);

    // 4. `all: false` proves only the specified entry files (excludes shared.ts from report)
    const rEntriesOnly = await proveFiles([entryA, entryB], { all: false, cache: false, solver });
    expect(rEntriesOnly.diagnostics).toEqual([]);
    expect(rEntriesOnly.files).toEqual([safeRealpath(entryA), safeRealpath(entryB)]);
    expect(rEntriesOnly.functions.map((f) => f.fn).sort()).toEqual(["callFromA", "callFromB"]);
    expect(rEntriesOnly.summary.failed).toBe(0);

    // 5. `skipFiles` filters already-proved files cleanly
    const rSkipped = await proveFiles([entryA, entryB], {
      all: true,
      skipFiles: new Set([safeRealpath(shared)]),
      cache: false,
      solver,
    });
    expect(rSkipped.diagnostics).toEqual([]);
    expect(rSkipped.functions.map((f) => f.fn).sort()).toEqual(["callFromA", "callFromB"]);
  });

  test("SMT prover synthesizes counting auto-invariants for canonical while loops (step 1, step 2, downward) without false proofs", async () => {
    const dir = makeTempDir("p3-while-synth-");
    const file = join(dir, "while_loops.ts");
    writeFileSync(
      file,
      `
import { f32, requires, usize, type Ref, type Slice, type usize as Usize } from "@kw4r3n/triad-core";

export function sumWhileUnit(xs: Ref<Slice<f32>>): f32 {
  "use rt";
  let acc: f32 = 0;
  let i: Usize = 0;
  while (i < xs.length) {
    acc = acc + xs.get(i);
    i += usize(1);
  }
  return acc;
}

export function sumWhilePairs(xs: Ref<Slice<f32>>): f32 {
  "use rt";
  requires(xs.length < usize(4294967295));
  let acc: f32 = 0;
  let idx: Usize = 0;
  while (idx + usize(1) < xs.length) {
    acc = acc + xs.get(idx) + xs.get(idx + usize(1));
    idx += usize(2);
  }
  return acc;
}

export function sumWhileDown(xs: Ref<Slice<f32>>): f32 {
  "use rt";
  let acc: f32 = 0;
  let i: Usize = xs.length;
  while (i > usize(0)) {
    i -= usize(1);
    acc = acc + xs.get(i);
  }
  return acc;
}

export function sumWhileDownCanonical(xs: Ref<Slice<f32>>): f32 {
  "use rt";
  requires(xs.length > usize(0));
  let acc: f32 = 0;
  let i: Usize = xs.length - usize(1);
  while (i > usize(0)) {
    acc = acc + xs.get(i);
    i -= usize(1);
  }
  return acc;
}

export function badWhileInnerAssign(xs: Ref<Slice<f32>>): f32 {
  "use rt";
  let i: Usize = 0;
  while (i < xs.length) {
    i = xs.length;
    const v = xs.get(i);
    i += usize(1);
    return v;
  }
  return f32(0);
}
`,
      "utf8",
    );

    const res = await proveFile(file, { cache: false, solver: detectSolver() });
    expect(res.diagnostics).toEqual([]);
    const byFn = new Map(res.functions.map((f) => [f.fn, f]));
    for (const fnName of ["sumWhileUnit", "sumWhilePairs", "sumWhileDownCanonical"]) {
      const fn = byFn.get(fnName);
      expect(fn, `${fnName} missing`).toBeDefined();
      expect(fn!.summary.failed, `${fnName} failed`).toBe(0);
      expect(fn!.summary.unknown, `${fnName} unknown`).toBe(0);
      expect(fn!.summary.timeout, `${fnName} timeout`).toBe(0);
    }
    // Descending `i -= 1; xs.get(i);` does not match trailing-step form and must not false-prove anything unsafe;
    // `badWhileInnerAssign` mutates `i` before `xs.get(i)` and MUST fail `T002` / `T001`.
    const bad = byFn.get("badWhileInnerAssign");
    expect(bad).toBeDefined();
    expect(bad!.summary.failed + bad!.summary.unknown).toBeGreaterThan(0);
    expect(byFn.get("sumWhileDown")).toBeDefined();
  });
});

describe("Step 1: Prover frame conditions (partial havoc) & loop break invariant preservation", () => {
  test("1-A: partial havoc preserves unmodified OwnedStruct fields across direct, loop, and transitive calls", async () => {
    const dir = makeTempDir("partial-havoc-pos-");
    const file = join(dir, "partial_havoc_pos.ts");
    writeFileSync(
      file,
      `
import {
  OwnedStruct, Vec, divTrunc, f32, invariant, requires, usize,
  type Mut,
  type f32 as F32, type usize as Usize,
} from "@kw4r3n/triad-core";

type Sub = { count: Usize; tag: Usize };
type EngineState = {
  voices: Vec<F32>;
  limR: Vec<F32>;
  voiceCount: Usize;
  cursor: Usize;
  sub: OwnedStruct<Sub>;
};

function updateVoiceCount(state: Mut<OwnedStruct<EngineState>>, idx: Usize): void {
  "use rt";
  requires(idx < state.voices.length);
  state.voices.set(idx, f32(0.5));
  state.voiceCount = idx + usize(1);
}

function bumpSubCount(sub: Mut<OwnedStruct<Sub>>): void {
  "use rt";
  sub.count = usize(7);
}

function midUpdate(state: Mut<OwnedStruct<EngineState>>, idx: Usize): void {
  "use rt";
  requires(idx < state.voices.length);
  updateVoiceCount(state, idx);
  bumpSubCount(state.sub);
}

export function directAndLoopPartialHavoc(state: Mut<OwnedStruct<EngineState>>): F32 {
  "use rt";
  requires(state.voices.length > usize(0));
  requires(state.limR.length === usize(4));
  requires(state.cursor === usize(2));
  requires(state.sub.tag === usize(3));

  updateVoiceCount(state, usize(0));
  let acc: F32 = state.limR.get(state.cursor);

  for (let i: Usize = 0; i < state.limR.length; i += usize(1)) {
    invariant(i <= state.limR.length);
    invariant(state.limR.length === usize(4));
    invariant(state.voices.length > usize(0));
    updateVoiceCount(state, usize(0));
    acc = acc + state.limR.get(i);
  }
  const d = divTrunc(usize(12), state.cursor + state.sub.tag);
  return acc + f32(d);
}

export function transitivePartialHavoc(state: Mut<OwnedStruct<EngineState>>): F32 {
  "use rt";
  requires(state.voices.length > usize(0));
  requires(state.limR.length === usize(4));
  requires(state.cursor === usize(2));
  requires(state.sub.tag === usize(3));

  midUpdate(state, usize(0));
  const d = divTrunc(usize(12), state.cursor + state.sub.tag);
  return state.limR.get(state.cursor) + f32(d);
}
`,
      "utf8",
    );

    const res = await proveFile(file, { cache: false, solver: detectSolver() });
    expect(res.diagnostics).toEqual([]);
    const byFn = new Map(res.functions.map((f) => [f.fn, f]));
    for (const fnName of ["directAndLoopPartialHavoc", "transitivePartialHavoc"]) {
      const fn = byFn.get(fnName);
      expect(fn, `${fnName} missing`).toBeDefined();
      expect(fn!.summary.failed, `${fnName} failed`).toBe(0);
      expect(fn!.summary.unknown, `${fnName} unknown`).toBe(0);
      expect(fn!.summary.timeout, `${fnName} timeout`).toBe(0);
    }
  });

  test("1-A: soundness — mutated subpaths, recursive calls, and cache invalidation never false-prove", async () => {
    const dir = makeTempDir("partial-havoc-neg-");
    const file = join(dir, "partial_havoc_neg.ts");
    const cacheFile = join(dir, ".triad-cache", "prove.json");
    writeFileSync(
      file,
      `
import {
  OwnedStruct, Vec, divTrunc, f32, i32, requires, usize,
  type Alloc, type Mut,
  type f32 as F32, type i32 as I32, type usize as Usize,
} from "@kw4r3n/triad-core";

type BoxState = {
  voices: Vec<F32>;
  voiceCount: Usize;
  cursor: Usize;
};

type OptBox = { a: I32; b: I32 };
type OptWrap = { sub: OwnedStruct<OptBox>; opt: I32 | undefined; keep: I32 };

function mutateCountAndClear(state: Mut<OwnedStruct<BoxState>>): void {
  "use owned";
  state.voiceCount = usize(999);
  state.voices.clear();
}

function mutateOptPayload(s: Mut<OwnedStruct<OptWrap>>): void {
  "use rt";
  s.sub.a = i32(99);
  s.opt = i32(99);
}

function recMutate(state: Mut<OwnedStruct<BoxState>>, depth: Usize): void {
  "use owned";
  if (depth === usize(0)) {
    state.cursor = usize(0);
    return;
  }
  recMutate(state, depth - usize(1));
}

export function badUseMutatedCountAndVec(alloc: Alloc): F32 {
  "use owned";
  const v = Vec.create<F32>(alloc, usize(4));
  v.push(f32(1));
  const state = OwnedStruct.create({ voices: v, voiceCount: usize(1), cursor: usize(2) });
  mutateCountAndClear(state);
  const d = divTrunc(usize(10), state.voiceCount - usize(999));
  return state.voices.get(usize(0)) + f32(d);
}

export function badUseMutatedOptField(): I32 {
  "use owned";
  const w = OwnedStruct.create<OptWrap>({
    sub: OwnedStruct.create({ a: i32(5), b: i32(7) }),
    opt: i32(5),
    keep: i32(1),
  });
  mutateOptPayload(w);
  const d1 = divTrunc(i32(10), w.sub.a - i32(99));
  const ov = w.opt;
  let d2: I32 = i32(0);
  if (ov !== undefined) {
    d2 = divTrunc(i32(10), ov - i32(99));
  }
  return d1 + d2;
}

export function badUseRecursiveMut(alloc: Alloc): Usize {
  "use owned";
  const v = Vec.create<F32>(alloc, usize(2));
  const state = OwnedStruct.create({ voices: v, voiceCount: usize(1), cursor: usize(2) });
  recMutate(state, usize(1));
  return divTrunc(usize(10), state.cursor);
}
`,
      "utf8",
    );

    const res = await proveFile(file, { cache: false, solver: detectSolver() });
    expect(res.diagnostics).toEqual([]);
    const byFn = new Map(res.functions.map((f) => [f.fn, f]));
    for (const fnName of ["badUseMutatedCountAndVec", "badUseMutatedOptField", "badUseRecursiveMut"]) {
      const fn = byFn.get(fnName);
      expect(fn, `${fnName} missing`).toBeDefined();
      expect(fn!.summary.failed + fn!.summary.unknown, `${fnName} must not prove`).toBeGreaterThan(0);
    }

    // Cache invalidation: callee starts leaving `cursor` untouched, then mutates `cursor` on edit.
    const cacheTestFile = join(dir, "cache_inval.ts");
    const renderCacheTest = (mutateCursor: boolean): string => `
import {
  OwnedStruct, divTrunc, requires, usize,
  type Mut,
  type usize as Usize,
} from "@kw4r3n/triad-core";

type Pair = { cursor: Usize; other: Usize };

function helper(p: Mut<OwnedStruct<Pair>>): void {
  "use rt";
  p.other = usize(42);${mutateCursor ? "\n  p.cursor = usize(0);" : ""}
}

export function caller(p: Mut<OwnedStruct<Pair>>): Usize {
  "use rt";
  requires(p.cursor === usize(2));
  helper(p);
  return divTrunc(usize(10), p.cursor);
}
`;
    writeFileSync(cacheTestFile, renderCacheTest(false), "utf8");
    const first = await proveFile(cacheTestFile, { cache: true, cacheFile, solver: detectSolver() });
    expect(first.diagnostics).toEqual([]);
    const firstCaller = first.functions.find((f) => f.fn === "caller");
    expect(firstCaller).toBeDefined();
    expect(firstCaller!.summary.failed + firstCaller!.summary.unknown).toBe(0);

    writeFileSync(cacheTestFile, renderCacheTest(true), "utf8");
    const second = await proveFile(cacheTestFile, { cache: true, cacheFile, solver: detectSolver() });
    expect(second.diagnostics).toEqual([]);
    const secondCaller = second.functions.find((f) => f.fn === "caller");
    expect(secondCaller).toBeDefined();
    expect(secondCaller!.cached).toBe(false);
    expect(secondCaller!.summary.failed + secondCaller!.summary.unknown).toBeGreaterThan(0);
  });

  test("1-B: loop break preserves invariants and exit conditions across single, multi-break, and sequential loops", async () => {
    const dir = makeTempDir("break-inv-pos-");
    const file = join(dir, "break_inv_pos.ts");
    writeFileSync(
      file,
      `
import {
  OwnedStruct, Vec, divTrunc, f32, invariant, requires, usize,
  type Mut, type Ref, type Slice,
  type f32 as F32, type usize as Usize,
} from "@kw4r3n/triad-core";

type StreamState = { events: Vec<F32>; cursor: Usize };

export function microdawBreakThenSecondLoop(
  state: Mut<OwnedStruct<StreamState>>,
  targetFrame: Usize,
): F32 {
  "use rt";
  requires(state.cursor <= state.events.length);
  let acc: F32 = f32(0);

  while (state.cursor < state.events.length) {
    invariant(state.cursor <= state.events.length);
    const ev = state.events.get(state.cursor);
    if (state.cursor >= targetFrame) {
      break;
    }
    acc = acc + ev;
    state.cursor += usize(1);
  }

  while (state.cursor < state.events.length) {
    invariant(state.cursor <= state.events.length);
    acc = acc + state.events.get(state.cursor);
    state.cursor += usize(1);
  }
  return acc;
}

export function infiniteLoopSingleBreak(n: Usize): Usize {
  "use rt";
  requires(n > usize(0));
  let i: Usize = usize(0);
  while (true) {
    invariant(i < n);
    i += usize(1);
    if (i === n) {
      break;
    }
  }
  return divTrunc(usize(10), i);
}

export function multiBreakPreservesBounds(xs: Ref<Slice<F32>>, a: Usize, b: Usize): F32 {
  "use rt";
  requires(xs.length > usize(0));
  let i: Usize = usize(0);
  while (i + usize(1) < xs.length) {
    invariant(i < xs.length);
    if (i === a) {
      break;
    }
    if (i === b) {
      break;
    }
    i += usize(1);
  }
  return xs.get(i);
}
`,
      "utf8",
    );

    const res = await proveFile(file, { cache: false, solver: detectSolver() });
    expect(res.diagnostics).toEqual([]);
    const byFn = new Map(res.functions.map((f) => [f.fn, f]));
    for (const fnName of [
      "microdawBreakThenSecondLoop",
      "infiniteLoopSingleBreak",
      "multiBreakPreservesBounds",
    ]) {
      const fn = byFn.get(fnName);
      expect(fn, `${fnName} missing`).toBeDefined();
      expect(fn!.summary.failed, `${fnName} failed`).toBe(0);
      expect(fn!.summary.unknown, `${fnName} unknown`).toBe(0);
      expect(fn!.summary.timeout, `${fnName} timeout`).toBe(0);
    }
  });

  test("1-B: soundness — loop break that invalidates invariant before exiting never false-proves", async () => {
    const dir = makeTempDir("break-inv-neg-");
    const file = join(dir, "break_inv_neg.ts");
    writeFileSync(
      file,
      `
import {
  divTrunc, f32, invariant, requires, usize,
  type Ref, type Slice,
  type f32 as F32, type usize as Usize,
} from "@kw4r3n/triad-core";

export function badBreakExceedsBound(n: Usize): Usize {
  "use rt";
  requires(n < usize(1000));
  let i: Usize = usize(0);
  while (i < n) {
    invariant(i <= n);
    i = n + usize(1);
    break;
  }
  return divTrunc(usize(10), n - i + usize(1));
}

export function badBreakAtLength(xs: Ref<Slice<F32>>, flag: boolean): F32 {
  "use rt";
  requires(xs.length > usize(0));
  let i: Usize = usize(0);
  while (i < xs.length) {
    invariant(i < xs.length);
    if (flag) {
      i = xs.length;
      break;
    }
    i += usize(1);
  }
  return xs.get(i);
}

export function badDoWhileBreakAtLength(xs: Ref<Slice<F32>>, flag: boolean): F32 {
  "use rt";
  requires(xs.length > usize(0));
  let i: Usize = usize(0);
  do {
    invariant(i < xs.length);
    i = xs.length;
    if (flag) {
      break;
    }
  } while (i < xs.length);
  return xs.get(i);
}
`,
      "utf8",
    );

    const res = await proveFile(file, { cache: false, solver: detectSolver() });
    expect(res.diagnostics).toEqual([]);
    const byFn = new Map(res.functions.map((f) => [f.fn, f]));
    for (const fnName of ["badBreakExceedsBound", "badBreakAtLength", "badDoWhileBreakAtLength"]) {
      const fn = byFn.get(fnName);
      expect(fn, `${fnName} missing`).toBeDefined();
      expect(fn!.summary.failed + fn!.summary.unknown, `${fnName} must not prove`).toBeGreaterThan(0);
    }
  });

  test("3.4: readCompilerVersion is cached/re-exported and prove cache misses when entry key differs (e.g. compiler version change)", async () => {
    const v1 = readCompilerVersion();
    const v2 = readCliCompilerVersion();
    expect(v1.length).toBeGreaterThan(0);
    expect(v2).toBe(v1);

    const dir = makeTempDir("prove-ver-cache-");
    const file = join(dir, "ver_prove.ts");
    const cacheFile = join(dir, ".triad-cache", "prove.json");
    writeFileSync(
      file,
      `
import { i32, requires, ensures, type i32 as I32 } from "@kw4r3n/triad-core";

export function addOne(x: I32): I32 {
  "use rt";
  requires(x >= 0 && x <= 100);
  ensures((r: I32) => r === x + 1);
  return x + 1;
}

export function addTwo(x: I32): I32 {
  "use rt";
  requires(x >= 0 && x <= 100);
  ensures((r: I32) => r === x + 2);
  return x + 2;
}
`,
      "utf8",
    );

    const r1 = await proveFile(file, { cacheFile });
    expect(r1.diagnostics).toEqual([]);
    expect(r1.summary.functions).toBe(2);
    expect(r1.summary.cached).toBe(0);
    expect(r1.summary.failed).toBe(0);

    const r2 = await proveFile(file, { cacheFile });
    expect(r2.summary.cached).toBe(2);

    // Simulate a cached entry computed under a different compiler version key -> must miss and re-prove.
    const cacheObj = JSON.parse(readFileSync(cacheFile, "utf8")) as Record<string, { key: string }>;
    const addOneId = Object.keys(cacheObj).find((k) => k.endsWith("::addOne"));
    expect(addOneId).toBeDefined();
    const currentKey = cacheObj[addOneId!]!.key;
    cacheObj[addOneId!]!.key = `${currentKey}-stale-version`;
    writeFileSync(cacheFile, JSON.stringify(cacheObj), "utf8");

    const r3 = await proveFile(file, { cacheFile });
    expect(r3.summary.cached).toBe(1);
    const byFn = new Map(r3.functions.map((f) => [f.fn, f]));
    expect(byFn.get("addOne")!.cached).toBe(false);
    expect(byFn.get("addTwo")!.cached).toBe(true);

    const refreshed = JSON.parse(readFileSync(cacheFile, "utf8")) as Record<string, { key: string }>;
    expect(refreshed[addOneId!]!.key).toBe(currentKey);
  });
});
