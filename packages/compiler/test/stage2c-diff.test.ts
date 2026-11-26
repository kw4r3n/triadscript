import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { transformSync } from "esbuild";
import { describe, expect, test } from "vitest";
import {
  compareDifferentialBackendRuns,
  runTestFile,
  type BackendTestRun,
} from "../src/index.ts";
import { main } from "../src/cli.ts";
import { safeRealpath } from "../src/ts-host.ts";
import { createTempDirFactory, REPO_ROOT as ROOT } from "./helpers.ts";

const CLI_PATH = join(ROOT, "packages/compiler/src/cli.ts");
const SAMPLE_DIR = join(ROOT, "packages/compiler/test/fixtures/sample");
const makeTempDir = createTempDirFactory("triad-2c2-diff-");

async function runCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await main(
    argv,
    (s) => {
      stdout += s;
    },
    (s) => {
      stderr += s;
    },
  );
  return { code, stdout, stderr };
}

describe("Stage 2C-2: C vs Wasm differential verification (--backend=wasm|both) and spike/ retirement", () => {
  test("comprehensive C vs Wasm differential suite: arithmetic, i64/u64, fmod, Math, contracts, containers, OwnedStruct, generics, traps, and zero leaks", async () => {
    const dir = makeTempDir("triad-diff-suite-");
    const cCache = join(dir, "c-cache");
    const wCache = join(dir, "w-cache");
    const mathMod = join(dir, "math_rt.ts");
    const mainFile = join(dir, "diff_main.ts");

    writeFileSync(
      mathMod,
      `
import {
  Arena, OwnedStruct, Pool, Result, Vec, divTrunc, ensures, f32, f64, i32, i64, invariant, panic, rem, requires, u64, wrapAdd, wrapMul,
  type Alloc, type Arena as ArenaT, type Mut, type Ref, type Slice, type f32 as F32, type f64 as F64, type i32 as I32, type i64 as I64, type u64 as U64, type usize,
} from "@triad/core";

export function idGen<T>(x: T): T {
  "use rt";
  return x;
}

export function arithSuite(a: I32, b: I32): I32 {
  "use rt";
  requires(b !== 0);
  ensures((r: I32) => r === divTrunc(a, b) + rem(a, b));
  return divTrunc(a, b) + rem(a, b);
}

export function remIntMin(): I32 {
  "use rt";
  const m: I32 = -2147483648;
  return rem(m, -1);
}

export function divIntMin(): I32 {
  "use rt";
  const m: I32 = -2147483648;
  return divTrunc(m, -1);
}

export function bigOps(a: I64, b: I64): I64 {
  "use rt";
  return a * b;
}

export function ubigOps(a: U64, b: U64): U64 {
  "use rt";
  return wrapAdd(a, wrapMul(b, 2n));
}

export function floatOps(a: F64, b: F64, c: F32): F64 {
  "use rt";
  const m = a % b;
  const mf = c % f32(2.0);
  return Math.round(m) + Math.floor(f64(mf)) + Math.sqrt(Math.abs(-9.0)) + Math.min(-0.0, 0.0);
}

export function loopContract(n: I32): I32 {
  "use rt";
  let s: I32 = 0;
  let i: I32 = 0;
  while (i < n) {
    invariant(i >= 0 && i <= n && s >= 0);
    s = s + i;
    i = i + 1;
  }
  return s;
}

export function panicHere(): never {
  "use rt";
  panic("boom-diff");
}

export function shiftLeft(a: I32, b: I32): I32 {
  "use rt";
  return a << b;
}

export function makeGraph(alloc: Alloc, n: usize): OwnedStruct<{ tag: I32; nums: Vec<I32>; pool: Pool<I32>; arena: ArenaT }> {
  "use owned";
  const nums = Vec.create<I32>(alloc, n);
  for (let i: usize = 0; i < n; i += 1) {
    nums.push(i32(i + 1) * 10);
  }
  const pool = Pool.create<I32>(alloc, 4);
  const arena = Arena.create(alloc, 128);
  return OwnedStruct.create({ tag: 7, nums, pool, arena });
}

export function sumSlice(xs: Ref<Slice<I32>>): I32 {
  "use rt";
  requires(xs.length > 0);
  let acc: I32 = 0;
  for (let i: usize = 0; i < xs.length; i += 1) acc = acc + xs.get(i);
  return acc;
}

export function addSlices(dst: Mut<Slice<I32>>, src: Ref<Slice<I32>>): void {
  "use rt";
  requires(dst.length === src.length);
  for (let i: usize = 0; i < dst.length; i += 1) dst.set(i, dst.get(i) + src.get(i));
}

export function tryLookup(alloc: Alloc, ok: boolean): Result<Vec<I32>, "empty"> {
  "use owned";
  if (!ok) return Result.err<"empty">("empty");
  return Result.ok<Vec<I32>>(Vec.filled<I32>(alloc, 3, 5));
}

export function arenaRoundTrip(alloc: Alloc, n: usize): I32 {
  "use owned";
  const a = Arena.create(alloc, 64);
  const buf = a.alloc<I32>(n, 42);
  if (buf === undefined) return -1;
  return a.view(buf).get(0) + i32(buf.length);
}
`,
    );

    writeFileSync(
      mainFile,
      `
import { createHostAlloc, f32, i32, i64, test, u64, type Test, type i32 as I32 } from "@triad/core";
import {
  addSlices, arenaRoundTrip, arithSuite, bigOps, divIntMin, floatOps, idGen, loopContract,
  makeGraph, panicHere, remIntMin, shiftLeft, sumSlice, tryLookup, ubigOps,
} from "./math_rt.ts";

test("arithmetic, i64/u64, fmod, Math, contracts, and traps match identically", (t: Test) => {
  t.eq(idGen<I32>(i32(99)), 99);
  t.eq(arithSuite(i32(17), i32(5)), 5);
  t.eq(remIntMin(), 0);
  t.traps("T001", () => { divIntMin(); });
  t.traps("T004", () => { arithSuite(i32(10), i32(0)); });
  t.eq(bigOps(i64(-2147483648n), i64(4294967296n)), -9223372036854775808n);
  t.traps("T001", () => { bigOps(i64(-9223372036854775808n), i64(-1n)); });
  t.eq(ubigOps(u64(10n), u64(20n)), 50n);
  t.eq(floatOps(-7.5, 2.0, f32(5.5)), -1 + 1 + 3 + 0);
  t.eq(loopContract(i32(5)), 10);
  t.traps("T010", () => { loopContract(i32(-1)); });
  t.traps("T006", () => { panicHere(); });
  t.eq(shiftLeft(i32(1), i32(31)), -2147483648);
  t.traps("T009", () => { shiftLeft(i32(1), i32(32)); });
});

test("containers, OwnedStruct, views, using, T008, T011, T013, and Arena match identically", (t: Test) => {
  const alloc = createHostAlloc();
  using g = makeGraph(alloc, 4);
  t.eq(g.tag, 7);
  t.eq(sumSlice(g.nums), 100);
  addSlices(g.nums.borrowSlice(0, 2), g.nums.borrowSlice(2, 4));
  t.eq(g.nums.get(0), 40);
  t.eq(g.nums.get(1), 60);
  t.traps("T013", () => { addSlices(g.nums.borrowSlice(0, 3), g.nums.borrowSlice(1, 4)); });
  const h = g.pool.insert(i32(123));
  t.ok(h !== undefined);
  if (h !== undefined) {
    t.eq(g.pool.get(h), 123);
    t.eq(g.pool.remove(h), 123);
    t.traps("T011", () => { g.pool.get(h); });
  }
  t.eq(g.arena.remaining, 128);
  t.eq(arenaRoundTrip(alloc, 4), 46);
  t.eq(arenaRoundTrip(alloc, 100), -1);

  const okRes = tryLookup(alloc, true);
  t.eq(okRes.kind, "ok");
  if (okRes.kind === "ok") {
    using v = okRes.value;
    t.eq(v.length, 3);
    t.eq(v.get(0), 5);
  }
  t.eq(tryLookup(alloc, false), { kind: "err", error: "empty" });
});

test("intentionally undisposed handle preserves strict_internal_live === 0 without GC flake", (t: Test) => {
  const alloc = createHostAlloc();
  const res = tryLookup(alloc, true);
  t.eq(res.kind, "ok");
  if (res.kind === "ok") {
    t.eq(res.value.length, 3);
    // Deliberately not disposed: live_allocs - live_managed_handles === 0 on both C and Wasm!
  }
});
`,
    );

    const diffRes = await runTestFile(mainFile, {
      backend: "both",
      nativeOptions: { cacheDir: cCache },
      wasmOptions: { cacheDir: wCache },
    });
    expect(diffRes.diagnostics).toEqual([]);
    expect(diffRes.skipped).toBe(0);
    expect(diffRes.results).toEqual([
      { name: "arithmetic, i64/u64, fmod, Math, contracts, and traps match identically", ok: true },
      { name: "containers, OwnedStruct, views, using, T008, T011, T013, and Arena match identically", ok: true },
      { name: "intentionally undisposed handle preserves strict_internal_live === 0 without GC flake", ok: true },
    ]);

    // Also verify matching failure/trap (same code + pos on C and Wasm) does NOT falsely report backend-mismatch
    const trapFile = join(dir, "matching_trap.ts");
    writeFileSync(
      trapFile,
      `
import { i32, requires, test, type Test, type i32 as I32 } from "@triad/core";
function mustPos(x: I32): I32 {
  "use rt";
  requires(x > 0);
  return x;
}
test("matching uncaught trap", (t: Test) => {
  t.eq(mustPos(i32(-3)), 1);
});
`,
    );
    const trapRes = await runTestFile(trapFile, {
      backend: "both",
      nativeOptions: { cacheDir: cCache },
      wasmOptions: { cacheDir: wCache },
    });
    expect(trapRes.results).toHaveLength(1);
    expect(trapRes.results[0]).toMatchObject({
      name: "matching uncaught trap",
      ok: false,
      trap: { code: "T004", pos: { file: safeRealpath(trapFile), line: 5, col: 3 } },
    });
    expect(trapRes.results[0]!.detail).toBeUndefined();

    // Verify top-level (<module>) trap parity on --backend=both
    const topTrapFile = join(dir, "top_trap.ts");
    writeFileSync(
      topTrapFile,
      `import { i32, requires, test, type Test, type i32 as I32 } from "@triad/core";
function mustPos(x: I32): I32 {
  "use rt";
  requires(x > 0);
  return x;
}
const boom = mustPos(i32(-2));
test("unreachable", (t: Test) => { t.eq(boom, 1); });
`,
    );
    const topTrapRes = await runTestFile(topTrapFile, {
      backend: "both",
      nativeOptions: { cacheDir: cCache },
      wasmOptions: { cacheDir: wCache },
    });
    expect(topTrapRes.results).toHaveLength(1);
    expect(topTrapRes.results[0]).toMatchObject({
      name: "<module>",
      ok: false,
      trap: { code: "T004", pos: { file: safeRealpath(topTrapFile), line: 4, col: 3 } },
    });
    expect(topTrapRes.results[0]!.detail).toBeUndefined();

    // Verify --filter and --all with --backend=both
    const filteredDiff = await runTestFile(mainFile, {
      backend: "both",
      filter: "arithmetic",
      nativeOptions: { cacheDir: cCache },
      wasmOptions: { cacheDir: wCache },
    });
    expect(filteredDiff.results).toEqual([
      { name: "arithmetic, i64/u64, fmod, Math, contracts, and traps match identically", ok: true },
    ]);
    expect(filteredDiff.skipped).toBe(2);
  });

  test("pure-managed fast path skips both C and Wasm builds (even with broken CC/clang/wasm-ld) and runs once on --backend=both", async () => {
    const dir = makeTempDir("triad-diff-managed-");
    const counterPath = join(dir, "runs.txt");
    const helperPath = join(dir, "bump.mjs");
    const managedFile = join(dir, "pure.ts");

    writeFileSync(
      helperPath,
      `import { appendFileSync } from "node:fs";
export function recordRun() { appendFileSync(${JSON.stringify(counterPath)}, "1\\n"); }
`,
    );
    writeFileSync(join(dir, "bump.d.mts"), "export declare function recordRun(): void;\n");
    writeFileSync(
      managedFile,
      `import { test, type Test } from "@triad/core";
import { recordRun } from "./bump.mjs";
test("pure managed once", (t: Test) => {
  recordRun();
  t.eq(2 + 2, 4);
});
`,
    );

    for (const backend of ["wasm", "both"] as const) {
      writeFileSync(counterPath, "");
      const res = await runTestFile(managedFile, {
        backend,
        nativeOptions: {
          cc: join(dir, "missing-cc"),
          nodeIncludeDir: join(dir, "missing-inc"),
          cacheDir: join(dir, "c-cache"),
        },
        wasmOptions: {
          clang: join(dir, "missing-clang"),
          wasmLd: join(dir, "missing-ld"),
          cacheDir: join(dir, "w-cache"),
        },
      });
      expect(res.diagnostics).toEqual([]);
      expect(res.results).toEqual([{ name: "pure managed once", ok: true }]);
      expect(readFileSync(counterPath, "utf8").trim().split("\n")).toEqual(["1"]);
    }
  });

  test("compareDifferentialBackendRuns unit coverage AND real E2E CLI --backend=both backend-mismatch reporting", async () => {
    const mkRun = (snaps: BackendTestRun["snapshots"]): BackendTestRun => ({
      snapshots: snaps,
      skipped: 0,
    });

    // 1. ok mismatch
    const okDiff = compareDifferentialBackendRuns(
      mkRun([{ result: { name: "t", ok: true }, liveAllocs: 0, liveManagedHandles: 0, strictInternalLive: 0 }]),
      mkRun([{ result: { name: "t", ok: false, failure: "t.eq: 1 !== 2" }, liveAllocs: 0, liveManagedHandles: 0, strictInternalLive: 0 }]),
    );
    expect(okDiff.results[0]).toMatchObject({
      name: "t",
      ok: false,
      detail: { kind: "backend-mismatch", c: { ok: true }, wasm: { ok: false } },
    });

    // 2. trap code mismatch
    const trapCodeDiff = compareDifferentialBackendRuns(
      mkRun([{ result: { name: "t", ok: false, failure: "T001", trap: { code: "T001", pos: { file: "a.ts", line: 3, col: 1 } } }, liveAllocs: 0, liveManagedHandles: 0, strictInternalLive: 0 }]),
      mkRun([{ result: { name: "t", ok: false, failure: "T004", trap: { code: "T004", pos: { file: "a.ts", line: 3, col: 1 } } }, liveAllocs: 0, liveManagedHandles: 0, strictInternalLive: 0 }]),
    );
    expect(trapCodeDiff.results[0]).toMatchObject({
      ok: false,
      detail: {
        kind: "backend-mismatch",
        c: { trap: { code: "T001" } },
        wasm: { trap: { code: "T004" } },
      },
    });

    // 3. trap pos mismatch (same code, different line)
    const trapPosDiff = compareDifferentialBackendRuns(
      mkRun([{ result: { name: "t", ok: false, failure: "T004", trap: { code: "T004", pos: { file: "a.ts", line: 3, col: 1 } } }, liveAllocs: 0, liveManagedHandles: 0, strictInternalLive: 0 }]),
      mkRun([{ result: { name: "t", ok: false, failure: "T004", trap: { code: "T004", pos: { file: "a.ts", line: 9, col: 1 } } }, liveAllocs: 0, liveManagedHandles: 0, strictInternalLive: 0 }]),
    );
    expect(trapPosDiff.results[0]).toMatchObject({
      ok: false,
      detail: { kind: "backend-mismatch" },
    });

    // 4. strict_internal_live non-zero (leak on Wasm)
    const leakDiff = compareDifferentialBackendRuns(
      mkRun([{ result: { name: "t", ok: true }, liveAllocs: 0, liveManagedHandles: 0, strictInternalLive: 0 }]),
      mkRun([{ result: { name: "t", ok: true }, liveAllocs: 1, liveManagedHandles: 0, strictInternalLive: 1 }]),
    );
    expect(leakDiff.results[0]).toMatchObject({
      ok: false,
      detail: {
        kind: "backend-mismatch",
        c: { strictInternalLive: 0, liveAllocs: 0 },
        wasm: { strictInternalLive: 1, liveAllocs: 1 },
      },
    });

    // 5. Diverged test list
    const listDiff = compareDifferentialBackendRuns(
      mkRun([{ result: { name: "a", ok: true }, liveAllocs: 0, liveManagedHandles: 0, strictInternalLive: 0 }]),
      mkRun([{ result: { name: "<module>", ok: false, failure: "T004", trap: { code: "T004" } }, liveAllocs: 0, liveManagedHandles: 0, strictInternalLive: 0 }]),
    );
    expect(listDiff.results[0]).toMatchObject({
      ok: false,
      detail: { kind: "backend-mismatch" },
    });

    // 5b. Non-trap failure detail mismatch (e.g. NaN vs null both format as "t.eq: null !== 1")
    const detailDiff = compareDifferentialBackendRuns(
      mkRun([{ result: { name: "eq", ok: false, failure: "t.eq: null !== 1", detail: { kind: "eq", actual: "NaN", expected: 1 } }, liveAllocs: 0, liveManagedHandles: 0, strictInternalLive: 0 }]),
      mkRun([{ result: { name: "eq", ok: false, failure: "t.eq: null !== 1", detail: { kind: "eq", actual: null, expected: 1 } }, liveAllocs: 0, liveManagedHandles: 0, strictInternalLive: 0 }]),
    );
    expect(detailDiff.results[0]).toMatchObject({
      ok: false,
      detail: {
        kind: "backend-mismatch",
        c: { detail: { actual: "NaN" } },
        wasm: { detail: { actual: null } },
      },
    });

    // 5c. Negative allocation/handle counter underflow
    const negDiff = compareDifferentialBackendRuns(
      mkRun([{ result: { name: "neg", ok: true }, liveAllocs: -1, liveManagedHandles: -1, strictInternalLive: 0 }]),
      mkRun([{ result: { name: "neg", ok: true }, liveAllocs: -1, liveManagedHandles: -1, strictInternalLive: 0 }]),
    );
    expect(negDiff.results[0]).toMatchObject({
      ok: false,
      detail: { kind: "backend-mismatch" },
    });

    // 6. Real E2E CLI `--backend=both --json` detecting a backend divergence via a stateful local helper
    const dir = makeTempDir("triad-diff-e2e-mismatch-");
    const stateFile = join(dir, "run_idx.txt");
    const flipMjs = join(dir, "flip.mjs");
    const flipDts = join(dir, "flip.d.mts");
    const mismatchTs = join(dir, "mismatch.ts");

    writeFileSync(stateFile, "0");
    writeFileSync(
      flipMjs,
      `import { readFileSync, writeFileSync } from "node:fs";
export function nextRun() {
  const n = Number(readFileSync(${JSON.stringify(stateFile)}, "utf8")) + 1;
  writeFileSync(${JSON.stringify(stateFile)}, String(n));
  return n;
}
`,
    );
    writeFileSync(flipDts, "export declare function nextRun(): number;\n");
    writeFileSync(
      mismatchTs,
      `import { i32, test, type Test, type i32 as I32 } from "@triad/core";
import { nextRun } from "./flip.mjs";

export function addOne(x: I32): I32 {
  "use rt";
  return x + 1;
}

test("simulated divergence", (t: Test) => {
  const run = nextRun();
  t.eq(addOne(i32(1)), run === 1 ? 2 : 999);
});
`,
    );

    const cliRes = await runCli(["test", "--backend=both", "--json", mismatchTs]);
    expect(cliRes.code).toBe(1);
    expect(cliRes.stderr).toBe("");
    const lines = cliRes.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines[0]).toMatchObject({
      kind: "test",
      file: mismatchTs,
      name: "simulated divergence",
      ok: false,
      detail: {
        kind: "backend-mismatch",
        c: { ok: true, liveAllocs: 0, liveManagedHandles: 0, strictInternalLive: 0 },
        wasm: { ok: false, liveAllocs: 0, liveManagedHandles: 0, strictInternalLive: 0 },
      },
    });
    expect(lines[1]).toEqual({ kind: "summary", passed: 0, failed: 1 });
  });

  test("CLI subprocess: --backend=wasm & --backend=both caching (XDG_CACHE_HOME), NDJSON parity, exit 2 (missing clang/wasm-ld), exit 70 (compile/link fail)", () => {
    const dir = makeTempDir("triad-cli-wasm-");
    const xdg = join(dir, "xdg");
    const tsFile = join(dir, "app.ts");
    writeFileSync(
      tsFile,
      `import { Vec, createHostAlloc, i32, test, type Alloc, type Test, type Vec as V, type i32 as I32 } from "@triad/core";
export function make(alloc: Alloc): V<I32> {
  "use owned";
  return Vec.filled<I32>(alloc, 3, 14);
}
test("wasm cli ok", (t: Test) => {
  const alloc = createHostAlloc();
  using v = make(alloc);
  t.eq(v.length, 3);
  t.eq(v.get(0), 14);
});
`,
    );

    // 1. --backend=wasm --json preserves exact NDJSON schema, populates 0o700 triad-wasm cache, and does NOT need CC
    const r1 = spawnSync(process.execPath, [CLI_PATH, "test", "--backend=wasm", "--json", tsFile], {
      env: { ...process.env, XDG_CACHE_HOME: xdg, CC: join(dir, "missing-cc") },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(r1.status).toBe(0);
    expect(r1.stderr).toBe("");
    expect(
      r1.stdout
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    ).toEqual([
      { kind: "test", file: tsFile, name: "wasm cli ok", ok: true },
      { kind: "summary", passed: 1, failed: 0 },
    ]);
    const wasmCache = join(xdg, "triad-wasm");
    expect(existsSync(wasmCache)).toBe(true);
    expect(statSync(wasmCache).mode & 0o777).toBe(0o700);
    const cachedWasms = readdirSync(wasmCache).filter((n) => n.endsWith(".wasm"));
    expect(cachedWasms.length).toBe(1);

    // 2. --backend=both reuses cached .wasm and builds .node in triad-native
    const r2 = spawnSync(process.execPath, [CLI_PATH, "test", "--backend=both", "--json", tsFile], {
      env: { ...process.env, XDG_CACHE_HOME: xdg },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(r2.status).toBe(0);
    expect(r2.stderr).toBe("");
    expect(
      r2.stdout
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>),
    ).toEqual([
      { kind: "test", file: tsFile, name: "wasm cli ok", ok: true },
      { kind: "summary", passed: 1, failed: 0 },
    ]);
    expect(readdirSync(wasmCache).filter((n) => n.endsWith(".wasm"))).toEqual(cachedWasms);
    expect(readdirSync(join(xdg, "triad-native")).filter((n) => n.endsWith(".node")).length).toBe(1);

    // 3. Missing clang / wasm-ld -> exit 2 + TOOLCHAIN_ERROR
    for (const [envKey, val] of [
      ["TRIAD_WASM_CC", join(dir, "missing-clang")],
      ["TRIAD_WASM_LD", join(dir, "missing-wasm-ld")],
    ] as const) {
      const miss = spawnSync(process.execPath, [CLI_PATH, "test", "--backend=wasm", "--json", tsFile], {
        env: { ...process.env, [envKey]: val, XDG_CACHE_HOME: join(dir, `xdg-${envKey}`) },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(miss.status).toBe(2);
      expect(miss.stdout).toBe("");
      expect(JSON.parse(miss.stderr.trim())).toMatchObject({
        kind: "error",
        code: "TOOLCHAIN_ERROR",
      });
    }

    // 4. Failing clang / wasm-ld -> exit 70 + WASM_COMPILE_ERROR
    const fakeFail = join(dir, "fail-wasm.sh");
    writeFileSync(fakeFail, "#!/bin/sh\necho 'synthetic wasm failure' >&2\nexit 1\n", { mode: 0o700 });
    for (const envKey of ["TRIAD_WASM_CC", "TRIAD_WASM_LD"] as const) {
      const fail = spawnSync(process.execPath, [CLI_PATH, "test", "--backend=wasm", "--json", tsFile], {
        env: { ...process.env, [envKey]: fakeFail, XDG_CACHE_HOME: join(dir, `xdg-fail-${envKey}`) },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      expect(fail.status).toBe(70);
      expect(fail.stdout).toBe("");
      const obj = JSON.parse(fail.stderr.trim()) as { kind: string; code: string; message: string };
      expect(obj.kind).toBe("error");
      expect(obj.code).toBe("WASM_COMPILE_ERROR");
      expect(obj.message).toContain("synthetic wasm failure");
    }
  });

  test("relocated sample/good.ts passes unmodified stock tsc and C vs Wasm differential execution (spike/ retired)", async () => {
    expect(existsSync(join(ROOT, "spike"))).toBe(false);

    // Unmodified stock tsc --noEmit on relocated sample/tsconfig.json -> 0 errors
    expect(() =>
      execFileSync(
        join(ROOT, "node_modules/.bin/tsc"),
        ["-p", join(SAMPLE_DIR, "tsconfig.json"), "--noEmit"],
        { cwd: ROOT, stdio: "pipe" },
      ),
    ).not.toThrow();

    // Run relocated good.ts through full managed <-> strict/rt differential test on C and Wasm
    const dir = makeTempDir("triad-good-diff-");
    const driver = join(dir, "good_driver.ts");
    const relRaw = relative(dir, join(SAMPLE_DIR, "good.ts"));
    const relGood = relRaw.startsWith(".") ? relRaw : `./${relRaw}`;
    writeFileSync(
      driver,
      `import { createHostAlloc, test, type Test } from "@triad/core";
import { dotWithScratch, formatTag, runWorkflow, type AppLog } from ${JSON.stringify(relGood)};

test("relocated sample/good.ts passes C vs Wasm differential parity", (t: Test) => {
  t.eq(formatTag({}, [], "{}"), { kind: "err", error: "empty" });
  t.eq(formatTag({ prefix: "xy" }, [42], "{\\"ok\\":true}"), { kind: "ok", value: "xy:42:hit:1" });

  const alloc = createHostAlloc();
  t.eq(dotWithScratch(alloc, 10, false), 55);
  t.eq(dotWithScratch(alloc, 5000, false), 12502500);
  t.eq(dotWithScratch(alloc, 10, true), 1);
  t.traps("T004", () => { dotWithScratch(alloc, 0, false); });
  t.traps("T002", () => { dotWithScratch(alloc, 0, true); });

  const logs: string[] = [];
  const log: AppLog = { __triadCapability: true, info(m: string): void { logs.push(m); } };
  t.eq(runWorkflow(log, alloc, 10, false), 55);
  t.eq(logs, ["sum=55"]);
});
`,
    );

    const res = await runTestFile(driver, {
      backend: "both",
      nativeOptions: { cacheDir: join(dir, "c-cache") },
      wasmOptions: { cacheDir: join(dir, "w-cache") },
    });
    expect(res.diagnostics).toEqual([]);
    expect(res.results).toEqual([
      { name: "relocated sample/good.ts passes C vs Wasm differential parity", ok: true },
    ]);
  });

  test("differential edge cases: weird struct alignment, full Math/shift/i64-sub/cast matrix, Mut<OwnedStruct> OOM, --backend=both --all multi-entry, and legacy compiled @triad/core without onAfterTest", async () => {
    const dir = makeTempDir("triad-diff-edge-");
    const cCache = join(dir, "c-cache");
    const wCache = join(dir, "w-cache");

    // 1. Weird alignment + full Math/Number + i64/u64 sub/div/rem/shifts/casts + Mut<OwnedStruct> OOM
    const edgeFile = join(dir, "edge_diff.ts");
    writeFileSync(
      edgeFile,
      `
import {
  OwnedStruct, Pool, Result, Vec, createHostAlloc, divTrunc, f32, f64, i8, i16, i32, i64, rem, test, u8, u16, u64,
  type Alloc, type Mut, type Pool as PoolT, type Test,
  type f32 as F32, type f64 as F64, type i8 as I8, type i16 as I16, type i32 as I32, type i64 as I64,
  type u8 as U8, type u16 as U16, type u64 as U64,
} from "@triad/core";

type WeirdRec = {
  readonly a: I8;
  readonly b: I64;
  readonly c: U8;
  readonly d: F64;
  readonly e: boolean;
  readonly f: F32;
  readonly g: U16;
  readonly h: U64;
};

export function echoWeird(r: WeirdRec): WeirdRec {
  "use rt";
  return {
    a: r.a + i8(1), b: r.b - i64(2n), c: r.c + u8(3), d: r.d + 0.5,
    e: !r.e, f: r.f + f32(0.25), g: r.g + u16(4), h: r.h - u64(5n),
  };
}
export function makeWeirdVec(alloc: Alloc, r: WeirdRec): Vec<WeirdRec> {
  "use owned";
  const v = Vec.create<WeirdRec>(alloc, 0);
  v.push(r);
  v.push(echoWeird(r));
  return v;
}
export function makeWeirdPool(alloc: Alloc, r: WeirdRec): PoolT<WeirdRec> {
  "use owned";
  const p = Pool.create<WeirdRec>(alloc, 2);
  p.insert(r);
  return p;
}
export function makeZeroPool(alloc: Alloc): PoolT<I32> { "use owned"; return Pool.create<I32>(alloc, 0); }
export function makeWeirdOwned(alloc: Alloc): OwnedStruct<{ a: I8; b: I64; c: U8; items: Vec<I64>; d: F32; e: U64 }> {
  "use owned";
  return OwnedStruct.create({
    a: i8(-5), b: i64(1234567890123n), c: u8(200),
    items: Vec.filled<I64>(alloc, 3, i64(-99n)), d: f32(3.5), e: u64(18446744073709551610n),
  });
}
export function makeResOwned(alloc: Alloc, ok: boolean): Result<Vec<I32>, OwnedStruct<{ x: I32; v: Vec<I32> }>> {
  "use owned";
  if (ok) return Result.ok<Vec<I32>>(Vec.filled<I32>(alloc, 2, 5));
  return Result.err<OwnedStruct<{ x: I32; v: Vec<I32> }>>(OwnedStruct.create({ x: 9, v: Vec.filled<I32>(alloc, 3, 6) }));
}
export function makeTwoVecBox(alloc: Alloc): OwnedStruct<{ a: Vec<I32>; b: Vec<I32> }> {
  "use owned";
  return OwnedStruct.create({ a: Vec.filled<I32>(alloc, 2, 1), b: Vec.filled<I32>(alloc, 2, 2) });
}
export function mutateFieldThenOom(alloc: Alloc, st: Mut<OwnedStruct<{ a: Vec<I32>; b: Vec<I32> }>>): void {
  "use owned";
  st.a = Vec.create<I32>(alloc, 1073741824);
}
export function allMath(x: F64, y: F64): F64 {
  "use rt";
  const a = Math.abs(x) + Math.sqrt(Math.abs(y)) + Math.floor(x) + Math.ceil(x) + Math.trunc(x) + Math.round(x) + Math.sign(x);
  const b = f64(Math.fround(x)) + Math.min(x, y, 0.0) + Math.max(x, y, -0.0);
  const c = (Number.isFinite(x) ? 1.0 : 0.0) + (Number.isNaN(y) ? 2.0 : 0.0) + (Number.isInteger(x) ? 4.0 : 0.0);
  return a + b + c;
}
export function castI64(d: F64): I64 { "use rt"; return i64(d); }
export function castU64(d: F64): U64 { "use rt"; return u64(d); }
export function subI64(a: I64, b: I64): I64 { "use rt"; return a - b; }
export function subU64(a: U64, b: U64): U64 { "use rt"; return a - b; }
export function shiftI8(a: I8, b: I8): I8 { "use rt"; return (a << b) ^ (a >> b) ^ (a >>> b); }
export function shiftI16(a: I16, b: I16): I16 { "use rt"; return (a << b) ^ (a >> b) ^ (a >>> b); }
export function divRemI64(a: I64, b: I64): I64 { "use rt"; return divTrunc(a, b) + rem(a, b); }

test("weirdly aligned structs, containers, and Result<Owned, Owned> match C vs Wasm", (t: Test) => {
  const alloc = createHostAlloc();
  const wr: WeirdRec = {
    a: i8(-10), b: i64(-5000000000n), c: u8(200), d: 1.25,
    e: true, f: f32(2.5), g: u16(60000), h: u64(18446744073709551600n),
  };
  const exp = {
    a: -9, b: -5000000002n, c: 203, d: 1.75,
    e: false, f: 2.75, g: 60004, h: 18446744073709551595n,
  };
  t.eq(echoWeird(wr), exp);
  using wv = makeWeirdVec(alloc, wr);
  t.eq(wv.get(1), exp);
  using wp = makeWeirdPool(alloc, wr);
  const ph = wp.insert(exp);
  t.ok(ph !== undefined);
  if (ph !== undefined) t.eq(wp.get(ph), exp);
  using zp = makeZeroPool(alloc);
  t.eq(zp.capacity, 0);
  t.eq(zp.insert(i32(1)), undefined);
  using wo = makeWeirdOwned(alloc);
  t.eq(wo.a, -5);
  t.eq(wo.b, 1234567890123n);
  t.eq(wo.c, 200);
  t.eq(wo.items.get(0), -99n);
  t.eq(wo.d, 3.5);
  t.eq(wo.e, 18446744073709551610n);
  const ro = makeResOwned(alloc, false);
  t.eq(ro.kind, "err");
  if (ro.kind === "err") {
    using errBox = ro.error;
    t.eq(errBox.x, 9);
    t.eq(errBox.v.length, 3);
  }
  using two = makeTwoVecBox(alloc);
  t.traps("T006", () => { mutateFieldThenOom(alloc, two); });
  t.eq(two.a.length, 2);
});

test("Math/Number, i64/u64 sub/div/rem/casts, and i8/i16 shifts match C vs Wasm", (t: Test) => {
  t.eq(allMath(-0.5, 4.0), allMath(-0.5, 4.0));
  t.eq(allMath(0.49999999999999994, 0.0), 0.49999999999999994 + 0 + 0 + 1 + 0 + 0 + 1 + 0.5 + 0 + 0.49999999999999994 + 1);
  t.eq(castI64(-9223372036854775808.0), -9223372036854775808n);
  t.traps("T003", () => { castI64(9223372036854775808.0); });
  t.eq(castU64(-0.0), 0n);
  t.traps("T003", () => { castU64(-1.0); });
  t.traps("T001", () => { subI64(i64(-9223372036854775808n), i64(1n)); });
  t.traps("T001", () => { subU64(u64(0n), u64(1n)); });
  t.eq(shiftI8(i8(-1), i8(1)), -2 ^ -1 ^ 127);
  t.eq(shiftI16(i16(-1), i16(1)), -2 ^ -1 ^ 32767);
  t.eq(divRemI64(i64(17n), i64(-5n)), -1n);
  t.traps("T001", () => { divRemI64(i64(-9223372036854775808n), i64(-1n)); });
});
`,
    );
    const edgeRes = await runTestFile(edgeFile, {
      backend: "both",
      nativeOptions: { cacheDir: cCache },
      wasmOptions: { cacheDir: wCache },
    });
    expect(edgeRes.diagnostics).toEqual([]);
    expect(edgeRes.results).toEqual([
      { name: "weirdly aligned structs, containers, and Result<Owned, Owned> match C vs Wasm", ok: true },
      { name: "Math/Number, i64/u64 sub/div/rem/casts, and i8/i16 shifts match C vs Wasm", ok: true },
    ]);

    // 2. --backend=both --all across multiple entry files sharing a strict module
    const multiDir = join(dir, "multi");
    mkdirSync(multiDir);
    const shared = join(multiDir, "shared.ts");
    const entry1 = join(multiDir, "entry1.ts");
    const entry2 = join(multiDir, "entry2.ts");
    writeFileSync(
      shared,
      `import { i32, test, type Test, type i32 as I32 } from "@triad/core";
export function dbl(x: I32): I32 { "use rt"; return x * 2; }
test("shared strict test", (t: Test) => { t.eq(dbl(i32(5)), 10); });
`,
    );
    writeFileSync(
      entry1,
      `import { i32, test, type Test } from "@triad/core";
import { dbl } from "./shared.ts";
test("entry1 test", (t: Test) => { t.eq(dbl(i32(3)), 6); });
`,
    );
    writeFileSync(
      entry2,
      `import { i32, test, type Test } from "@triad/core";
import { dbl } from "./shared.ts";
test("entry2 test", (t: Test) => { t.eq(dbl(i32(4)), 8); });
`,
    );
    const multiCli = await runCli(["test", "--backend=both", "--all", "--json", entry1, entry2]);
    expect(multiCli.code).toBe(0);
    expect(multiCli.stderr).toBe("");
    const multiJson = multiCli.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(multiJson).toEqual([
      { kind: "test", file: shared, name: "shared strict test", ok: true },
      { kind: "test", file: entry1, name: "entry1 test", ok: true },
      { kind: "test", file: entry2, name: "entry2 test", ok: true },
      { kind: "summary", passed: 3, failed: 0 },
    ]);

    // 3. Project-local compiled .js node_modules/@triad/core without 2nd onAfterTest parameter on runTests
    const legacyDir = join(dir, "legacy-core");
    mkdirSync(join(legacyDir, "node_modules/@triad/core"), { recursive: true });
    const rawCoreTs = readFileSync(join(ROOT, "packages/core/src/index.ts"), "utf8");
    const strippedCoreTs = rawCoreTs
      .replace("onAfterTest?: (result: TestResult) => void,", "")
      .replaceAll("onAfterTest?.(res);", "");
    const compiledCoreJs = transformSync(strippedCoreTs, {
      loader: "ts",
      format: "esm",
      target: "es2024",
    }).code;
    writeFileSync(join(legacyDir, "node_modules/@triad/core/index.mjs"), compiledCoreJs);
    writeFileSync(join(legacyDir, "node_modules/@triad/core/index.d.ts"), rawCoreTs);
    writeFileSync(
      join(legacyDir, "node_modules/@triad/core/package.json"),
      JSON.stringify({
        name: "@triad/core",
        type: "module",
        exports: { ".": { types: "./index.d.ts", import: "./index.mjs", default: "./index.mjs" } },
      }),
    );
    const legacyApp = join(legacyDir, "app.ts");
    writeFileSync(
      legacyApp,
      `import { Vec, createHostAlloc, i32, test, type Alloc, type Test, type Vec as V, type i32 as I32 } from "@triad/core";
export function make(alloc: Alloc): V<I32> { "use owned"; return Vec.filled<I32>(alloc, 3, 77); }
test("legacy core test 1", (t: Test) => { const a = createHostAlloc(); using v = make(a); t.eq(v.length, 3); });
test("legacy core test 2", (t: Test) => { const a = createHostAlloc(); const v = make(a); t.eq(v.get(0), 77); });
`,
    );
    const legacyRes = await runTestFile(legacyApp, {
      backend: "both",
      nativeOptions: { cacheDir: cCache },
      wasmOptions: { cacheDir: wCache },
    });
    expect(legacyRes.diagnostics).toEqual([]);
    expect(legacyRes.results).toEqual([
      { name: "legacy core test 1", ok: true },
      { name: "legacy core test 2", ok: true },
    ]);
  });
});
