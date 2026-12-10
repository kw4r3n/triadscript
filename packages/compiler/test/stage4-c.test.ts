import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { readCompilerVersion } from "../src/build-cache.ts";
import { readCompilerVersion as readCliCompilerVersion } from "../src/cli-init-preview.ts";
import {
  cFnName,
  emitCCore,
  lowerFileToIr,
  mutateFile,
  type IrMutantSpec,
} from "../src/index.ts";
import {
  ASAN_CFLAGS,
  CLI_PATH,
  HAS_ASAN,
  TEST_ASAN_OPTIONS,
  parseNdjson,
  runCli,
  useSharedTsSession,
} from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-stage4c-");

function runSubprocessCli(
  argv: string[],
  cwd?: string,
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const res = spawnSync(process.execPath, [CLI_PATH, ...argv], {
    encoding: "utf8",
    cwd,
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

describe("Stage 4 Slice 4C: Single C build + managed JS 1-build mutate + both-layer witness", () => {
  test("4C-1: strict/rt single C -O1 build executes all 6 operators, static skips, deadCode, and skips unsafe/uninstantiated generics", async () => {
    const dir = makeTempDir("triad-4c-strict-");
    const file = join(dir, "math.ts");
    writeFileSync(
      file,
      `
import {
  test, i32, u32, usize, Vec, wrapAdd, wrapMul,
  type Alloc, type i32 as I32, type u32 as U32, type usize as Usize, type Mut,
} from "@kw4r3n/triad-core";

export function calc(a: I32, b: I32, flag: boolean): I32 {
  "use rt";
  const acc: I32 = a + b;
  const prod: I32 = a * b;
  if (flag && a > 0) {
    return acc + prod;
  }
  return acc - 1;
}

export function wrapOps(a: U32, b: U32): U32 {
  "use rt";
  return wrapAdd(a, wrapMul(b, u32(2)));
}

export function makeVec(alloc: Alloc, cap: Usize): Vec<I32> {
  "use owned";
  return Vec.create<I32>(alloc, cap);
}

export function withDeadSideEffect(alloc: Alloc, v: Mut<Vec<I32>>, x: I32): I32 {
  "use owned";
  let tmp: I32 = 0;
  tmp = x + 1;
  v.push(x);
  let unused: I32 = 10;
  unused = 20;
  return tmp;
}

export function staticSkips(alloc: Alloc, n: I32): I32 {
  "use owned";
  const v = Vec.create<I32>(alloc, usize(16));
  let out: I32 = 0; // triad-equivalent[0 -> 1]: overwritten in both branches
  if (n > 0) {
    out = 1;
  } else {
    out = 2;
  }
  let s: I32 = 0;
  for (let i: I32 = 0; i < n; i += 1) {
    s = s + 1;
  }
  let k: I32 = 0;
  while (true) {
    if (k >= 1) break;
    k = k + 1;
  }
  const base: I32 = out + s + k + i32(v.length);
  switch (n) {
    case 0:
      return base;
    case 1:
      return base + 1;
    default:
      return base + 2;
  }
}

export function unsafeFn(x: I32): I32 {
  "use owned";
  "use unsafe";
  return x + 1;
}

export function unusedGeneric<T>(x: T): T {
  "use rt";
  return x;
}

test("calc", (t) => {
  t.eq(calc(i32(3), i32(4), true), i32(19));
  t.eq(calc(i32(1), i32(4), true), i32(9));
  t.eq(calc(i32(3), i32(4), false), i32(6));
  t.eq(calc(i32(0), i32(4), true), i32(3));
  t.eq(calc(i32(-1), i32(4), true), i32(2));
});

test("wrapOps", (t) => {
  t.eq(wrapOps(u32(10), u32(5)), u32(20));
});

test("withDeadSideEffect", (t) => {
  using v = makeVec(t.alloc(), usize(4));
  t.eq(withDeadSideEffect(t.alloc(), v, i32(5)), i32(6));
  t.eq(v.length, usize(1));
  t.eq(v.get(usize(0)), i32(5));
});

test("staticSkips", (t) => {
  t.eq(staticSkips(t.alloc(), i32(0)), i32(3));
  t.eq(staticSkips(t.alloc(), i32(1)), i32(4));
});
`,
      "utf8",
    );

    const res = await mutateFile(file, { session: getSession(), cache: false });
    expect(res.diagnostics).toEqual([]);
    expect(res.baselineFailure).toBeUndefined();

    // Skipped targets: unsafe + uninstantiated generic
    expect(res.summary.skipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fn: "unsafeFn", reason: "unsafe" }),
        expect.objectContaining({ fn: "unusedGeneric", reason: "uninstantiated-generic" }),
      ]),
    );

    // Verify all 6 operator families were generated across strict/rt targets
    const ops = new Set(res.mutants.map((m) => m.op));
    expect(ops.has("+ -> -")).toBe(true);
    expect(ops.has("* -> +")).toBe(true);
    expect(ops.has("wrapAdd -> wrapSub")).toBe(true);
    expect(ops.has("wrapMul -> wrapAdd")).toBe(true);
    expect(ops.has("> -> >=")).toBe(true);
    expect(ops.has("&& -> ||")).toBe(true);
    expect(ops.has("cond -> !cond")).toBe(true);
    expect(ops.has("0 -> 1") || ops.has("num -> 0")).toBe(true);
    expect(ops.has("delete-stmt")).toBe(true);

    // All mutants of `calc` should be killed by test "calc"
    const calcMutants = res.mutants.filter((m) => m.fn === "calc");
    expect(calcMutants.length).toBeGreaterThanOrEqual(6);
    expect(calcMutants.every((m) => m.status === "killed" && m.killedBy === "calc")).toBe(true);

    // `unused = 20;` deletion survives and is flagged deadCode: true
    const deadMut = res.mutants.find(
      (m) => m.fn === "withDeadSideEffect" && m.op === "delete-stmt" && m.status === "survived",
    );
    expect(deadMut).toBeDefined();
    expect(deadMut!.deadCode).toBe(true);

    // Static equivalent skips in `staticSkips`:
    // - `Vec.create(16)` capacity hint should NOT produce a `num -> 0` on that line
    // - `let out = 0` overwritten in both branches is suppressed via `// triad-equivalent[0 -> 1]` (post-Tier 1 policy)
    // - `while (true)` should NOT produce `true -> false`
    // - `switch` case `0`/`1` should NOT produce literal mutants
    const skipMutants = res.mutants.filter((m) => m.fn === "staticSkips");
    const lines = readFileSync(file, "utf8").split("\n");
    const lineOf = (needle: string): number => lines.findIndex((l) => l.includes(needle)) + 1;
    expect(skipMutants.some((m) => m.range.start.line === lineOf("Vec.create<I32>(alloc, usize(16))"))).toBe(false);
    expect(skipMutants.some((m) => m.range.start.line === lineOf("let out: I32 = 0;"))).toBe(false);
    expect(skipMutants.some((m) => m.range.start.line === lineOf("while (true)"))).toBe(false);
    expect(skipMutants.some((m) => m.range.start.line === lineOf("case 0:"))).toBe(false);
    expect(skipMutants.some((m) => m.range.start.line === lineOf("case 1:"))).toBe(false);
    // `for (let i = 0; i < n; i += 1)`: step constant `1 -> 0` is skipped
    expect(
      skipMutants.some((m) => m.range.start.line === lineOf("i += 1") && m.op === "num -> 0"),
    ).toBe(false);
  }, 30_000);

  test("4C-2: managed thin JS 1-build switch covers sync/async functions & class methods, skips string + and test helpers", async () => {
    const dir = makeTempDir("triad-4c-managed-");
    const file = join(dir, "managed.ts");
    writeFileSync(
      file,
      `
import { test, panic, type Test } from "@kw4r3n/triad-core";

function assertClose(t: Test, a: number, b: number): void {
  t.eq(a, b);
}

export function labelScore(name: string, n: number, bonus: boolean): string {
  const __mv = n;
  let total = n * 2;
  if (bonus && __mv > 0) {
    total = total + 5;
  }
  return name + ":" + String(total);
}

export async function asyncSum(xs: readonly number[], enabled: boolean): Promise<number> {
  let sum = await Promise.resolve(0);
  if (enabled && (await Promise.resolve(true))) {
    for (let i = 0; i < xs.length; i += 1) {
      const v = xs[i];
      if (v === undefined) panic("oob");
      sum += v;
    }
  }
  return sum;
}

export class Counter {
  value: number;
  constructor(init: number) {
    this.value = init;
  }
  bump(delta: number): number {
    if (delta > 1) {
      this.value = this.value + delta;
    }
    return this.value;
  }
  async bumpAsync(delta: number): Promise<number> {
    await Promise.resolve();
    return this.bump(delta);
  }
}

test("labelScore", (t) => {
  t.eq(labelScore("a", 3, true), "a:11");
  t.eq(labelScore("d", 1, true), "d:7");
  t.eq(labelScore("b", 3, false), "b:6");
  t.eq(labelScore("c", 0, true), "c:0");
});

test("asyncSum", async (t) => {
  assertClose(t, await asyncSum([1, 2, 3], true), 6);
  assertClose(t, await asyncSum([1, 2], false), 0);
  assertClose(t, await asyncSum([], true), 0);
});

test("Counter methods", async (t) => {
  const c = new Counter(10);
  t.eq(c.bump(5), 15);
  t.eq(c.bump(1), 15);
  t.eq(c.bump(2), 17);
  t.eq(c.bump(0), 17);
  t.eq(await c.bumpAsync(2), 19);
});
`,
      "utf8",
    );

    const res = await mutateFile(file, { session: getSession(), cache: false });
    expect(res.diagnostics).toEqual([]);
    expect(res.baselineFailure).toBeUndefined();

    // Test helper skipped cleanly
    expect(res.summary.skipped).toEqual(
      expect.arrayContaining([expect.objectContaining({ fn: "assertClose", reason: "test-helper" })]),
    );

    // All 4 managed targets (sync fn, async fn, sync method, async method) instrumented & killed
    const fns = new Set(res.mutants.map((m) => m.fn));
    expect(fns.has("labelScore")).toBe(true);
    expect(fns.has("asyncSum")).toBe(true);
    expect(fns.has("Counter.bump")).toBe(true);
    expect(fns.has("Counter.bumpAsync")).toBe(true);
    expect(res.mutants.every((m) => m.layer === "managed")).toBe(true);

    // String concatenation `name + ":" + String(total)` must NOT have `+ -> -` mutants!
    const lines = readFileSync(file, "utf8").split("\n");
    const concatLine = lines.findIndex((l) => l.includes('return name + ":"')) + 1;
    expect(
      res.mutants.some((m) => m.range.start.line === concatLine && m.op === "+ -> -"),
    ).toBe(false);

    // All mutants in well-tested functions should be killed
    const scoreMutants = res.mutants.filter((m) => m.fn === "labelScore");
    expect(scoreMutants.length).toBeGreaterThanOrEqual(5);
    expect(scoreMutants.every((m) => m.status === "killed")).toBe(true);

    const asyncMutants = res.mutants.filter((m) => m.fn === "asyncSum");
    expect(asyncMutants.length).toBeGreaterThanOrEqual(3);
    expect(asyncMutants.every((m) => m.status === "killed")).toBe(true);

    const methodMutants = res.mutants.filter((m) => m.fn === "Counter.bump");
    expect(methodMutants.length).toBeGreaterThanOrEqual(3);
    expect(methodMutants.every((m) => m.status === "killed")).toBe(true);
  });

  test("t.ffi() and real t.spawn() tests are skipped into skippedTests while FakeSpawn tests run and kill mutants", async () => {
    const dir = makeTempDir("triad-4c-skip-tests-");
    const file = join(dir, "caps.ts");
    writeFileSync(
      file,
      `
import { test, createFakeSpawn, i32, type i32 as I32, type Port } from "@kw4r3n/triad-core";

export function doubleIt(x: I32): I32 {
  "use rt";
  return x * i32(2);
}

async function doubleWorker(p: Port<number, number>): Promise<void> {
  const req = await p.recv();
  if (req !== undefined) {
    p.send(doubleIt(i32(req)));
  }
}

test("uses ffi", (t) => {
  const _ffi = t.ffi();
  t.ok(Boolean(_ffi));
});

test("uses real spawn", (t) => {
  const _sp = t.spawn();
  t.ok(Boolean(_sp));
});

test("uses FakeSpawn", async (t) => {
  const fake = createFakeSpawn();
  using port = fake.isolate(doubleWorker);
  port.send(21);
  const reply = await port.recv();
  await fake.stop();
  t.eq(reply, i32(42));
});
`,
      "utf8",
    );

    const res = await mutateFile(file, { session: getSession(), cache: false });
    expect(res.diagnostics).toEqual([]);
    expect(res.baselineFailure).toBeUndefined();
    expect(res.summary.skippedTests).toEqual(["uses ffi", "uses real spawn"]);
    expect(res.mutants.length).toBeGreaterThanOrEqual(2);
    expect(res.mutants.every((m) => m.status === "killed" && m.killedBy === "uses FakeSpawn")).toBe(true);
  });

  test("reached filter excludes unreached functions, and infinite-loop mutant inside t.traps/t.trapsAsync reports timeout (NOT killed)", async () => {
    const dir = makeTempDir("triad-4c-timeout-");
    const file = join(dir, "loops.ts");
    writeFileSync(
      file,
      `
import { test, i32, panic, type i32 as I32 } from "@kw4r3n/triad-core";

export function countAndTrap(n: I32): I32 {
  "use rt";
  let i: I32 = 0;
  while (i < n) {
    i = i + 1;
  }
  panic("boom");
}

export async function asyncLoopAndTrap(n: number): Promise<number> {
  await Promise.resolve();
  let i = 0;
  while (i < n) {
    i = i + 1;
  }
  panic("boom");
}

export function unreachedFn(x: I32): I32 {
  "use rt";
  return x + i32(1);
}

test("traps sync loop", (t) => {
  t.traps("T006", () => {
    countAndTrap(i32(5));
  });
});

test("traps async loop", async (t) => {
  await t.trapsAsync("T006", async () => {
    await asyncLoopAndTrap(5);
  });
});
`,
      "utf8",
    );

    const res = await mutateFile(file, { session: getSession(), cache: false });
    expect(res.diagnostics).toEqual([]);
    expect(res.baselineFailure).toBeUndefined();

    // Unreached function mutants are marked survived & counted in unreached
    const unreachedMutants = res.mutants.filter((m) => m.fn === "unreachedFn");
    expect(unreachedMutants.length).toBeGreaterThanOrEqual(2);
    expect(unreachedMutants.every((m) => m.status === "survived")).toBe(true);
    expect(res.summary.unreached).toBeGreaterThanOrEqual(unreachedMutants.length);

    // Sync strict/rt: `i = i + 1` mutated (`delete-stmt` or `1 -> 0` or `+ -> -`) inside `t.traps` MUST report `"timeout"`, NEVER `"killed"`!
    const syncTimeouts = res.mutants.filter(
      (m) => m.fn === "countAndTrap" && m.status === "timeout",
    );
    expect(syncTimeouts.length).toBeGreaterThanOrEqual(2);
    // Specifically check `delete-stmt` on `i = i + 1;` timed out (not killed by T100!)
    const syncDel = res.mutants.find(
      (m) => m.fn === "countAndTrap" && m.op === "delete-stmt",
    );
    expect(syncDel).toBeDefined();
    expect(syncDel!.status).toBe("timeout");

    // Async managed: `i = i + 1` mutated (`delete-stmt`) inside `t.trapsAsync` MUST report `"timeout"`, NEVER `"killed"`!
    const loopLines = readFileSync(file, "utf8").split("\n");
    const asyncIncLine = loopLines.findLastIndex((l) => l.includes("i = i + 1;")) + 1;
    const asyncDel = res.mutants.find(
      (m) =>
        m.fn === "asyncLoopAndTrap" &&
        m.op === "delete-stmt" &&
        m.range.start.line === asyncIncLine,
    );
    expect(asyncDel).toBeDefined();
    expect(asyncDel!.status).toBe("timeout");
  });

  test("mandatory C11 safety exclusions & standalone ASan/UBSan/LSan zero-leak verification (incl. Resource unwind on timeout & -DTRIAD_MUTATE=0)", () => {
    const dir = makeTempDir("triad-4c-asan-");
    const file = join(dir, "safety.ts");
    writeFileSync(
      file,
      `
import {
  i32, usize, Vec, OwnedStruct, Resource, Result, requires, ensures,
  type Alloc, type i32 as I32,
} from "@kw4r3n/triad-core";

type Shape = { readonly kind: "dot"; readonly v: I32 } | { readonly kind: "box"; readonly w: I32; readonly h: I32 };
type BoxedVec = OwnedStruct<{ readonly tag: I32; readonly data: Vec<I32> }>;

export function unwrapOption(x: I32 | undefined): I32 {
  "use rt";
  if (x !== undefined) {
    return x + i32(1);
  }
  return i32(0);
}

function makeVecRes(alloc: Alloc, okFlag: boolean): Result<Vec<I32>, I32> {
  "use owned";
  if (okFlag) return Result.ok(Vec.filled<I32>(alloc, usize(3), i32(7)));
  return Result.err(i32(-1));
}

export function earlyReturnResult(alloc: Alloc, okFlag: boolean): I32 {
  "use owned";
  const r: Result<Vec<I32>, I32> = makeVecRes(alloc, okFlag);
  if (r.kind === "err") {
    return r.error;
  }
  return r.value.get(usize(0)) + i32(r.value.length);
}

export function matchShape(s: Shape): I32 {
  "use rt";
  if (s.kind === "dot") {
    return s.v;
  }
  return s.w * s.h;
}

export function matchShapeTernary(s: Shape): I32 {
  "use rt";
  return s.kind === "dot" ? s.v : s.w * s.h;
}

export function checkedSub(a: I32, b: I32): I32 {
  "use rt";
  return a - b;
}

function consumeVec(v: Vec<I32>): I32 {
  "use owned";
  return i32(v.length);
}

export function moveStatement(alloc: Alloc): I32 {
  "use owned";
  const v = Vec.filled<I32>(alloc, usize(4), i32(9));
  const b: BoxedVec = OwnedStruct.create({ tag: i32(1), data: Vec.filled<I32>(alloc, usize(2), i32(3)) });
  consumeVec(v);
  return b.tag + i32(b.data.length);
}

function cleanupRes(v: Vec<I32>): void {
  "use owned";
  // Loop inside cleanup verifies bounded cleanup headroom runs even after timeout unwind
  let k: I32 = 0;
  while (k < 5) {
    k = k + 1;
  }
  consumeVec(v);
}

export function resourceWithLoop(alloc: Alloc, n: I32): I32 {
  "use owned";
  using _r = Resource.own(Vec.filled<I32>(alloc, usize(4), i32(1)), cleanupRes);
  let i: I32 = 0;
  let s: I32 = 0;
  while (i < n) {
    s = s + 1;
    i = i + 1;
  }
  return s;
}

export function recursiveReq(n: I32): I32 {
  "use owned";
  requires(n >= i32(0));
  ensures((r: I32) => r >= i32(0));
  if (n === i32(0)) return i32(0);
  return recursiveReq(n - i32(1));
}
`,
      "utf8",
    );

    const lowered = lowerFileToIr(file, { session: getSession() });
    expect(lowered.diagnostics).toEqual([]);
    const ir = lowered.ir!;

    const targetFnIds = new Map<string, number>();
    let nextId = 0;
    for (const fn of ir.fns) targetFnIds.set(fn.name, nextId++);
    const mutants: IrMutantSpec[] = [];
    const coreC = emitCCore(ir, {
      mutate: { targetFnIds, mutants },
    });

    // Verify safety exclusions statically on emitted mutant list:
    // 1. ZERO mutants on `requires` / `ensures` lines
    const srcLines = readFileSync(file, "utf8").split("\n");
    const lineOf = (needle: string): number => srcLines.findIndex((l) => l.includes(needle)) + 1;
    expect(mutants.some((m) => m.range.start.line === lineOf("requires(n >= i32(0))"))).toBe(false);
    expect(mutants.some((m) => m.range.start.line === lineOf("ensures((r: I32) => r >= i32(0))"))).toBe(false);
    // 2. ZERO `cond -> !cond` or `=== -> !==` mutants on Option/Result/taggedUnion narrowing guards (if & ternary)
    expect(mutants.some((m) => m.range.start.line === lineOf("if (x !== undefined)"))).toBe(false);
    expect(mutants.some((m) => m.range.start.line === lineOf('if (r.kind === "err")'))).toBe(false);
    expect(mutants.some((m) => m.range.start.line === lineOf('if (s.kind === "dot")'))).toBe(false);
    expect(
      mutants.some(
        (m) =>
          m.range.start.line === lineOf('return s.kind === "dot" ? s.v : s.w * s.h;') &&
          (m.op === "cond -> !cond" || m.op === "=== -> !=="),
      ),
    ).toBe(false);
    const subMut = mutants.find((m) => m.fn === "checkedSub" && m.op === "- -> +");
    expect(subMut).toBeDefined();
    // 3. ZERO `delete-stmt` on `consumeVec(v);`
    expect(
      mutants.some((m) => m.range.start.line === lineOf("consumeVec(v);") && m.op === "delete-stmt"),
    ).toBe(false);

    const recId = targetFnIds.get("recursiveReq")!;
    const harnessMutate1 = `
int main(void) {
  TriadCtx ctx;
  triad_ctx_init(&ctx);
  triad_ctx_init_stack_limit(&ctx);

  // 1. Run EVERY emitted mutant m = 0..M under ASan/UBSan/LSan with bounded step limit
  for (int32_t m = 0; m <= ${mutants.length}; m++) {
    ctx.mut_active_id = m;
    ctx.mut_steps = 0ULL;
    ctx.mut_step_limit = 500ULL;
    ctx.mut_recording = (m == 0);
    ctx.mut_watch_fn = -1;
    ctx.mut_watch_depth = 0u;

    // Option, Result<Vec<i32>, i32> early return, taggedUnion, move, Resource normal & timeout unwind
    ${cFnName("unwrapOption")}(&ctx, (${ir.fns.find((f) => f.sourceName === "unwrapOption") ? "triad_t_0" : "int"}){ .some = false, .val = 0 });
    triad_clear_trap(&ctx);
    ${cFnName("earlyReturnResult")}(&ctx, 0u, true);
    triad_clear_trap(&ctx);
    ${cFnName("earlyReturnResult")}(&ctx, 0u, false);
    triad_clear_trap(&ctx);
    ${cFnName("moveStatement")}(&ctx, 0u);
    triad_clear_trap(&ctx);
    ctx.mut_steps = 0ULL;
    ${cFnName("resourceWithLoop")}(&ctx, 0u, 3);
    triad_clear_trap(&ctx);
    assert(ctx.live_allocs == 0);
  }

  // 2. Explicit timeout unwind with active Resource: step limit 3 triggers TRIAD_TRAP_MUT_TIMEOUT (100),
  //    cleanupRes still runs to completion via headroom, and live_allocs returns to 0!
  ctx.mut_active_id = 0;
  ctx.mut_steps = 0ULL;
  ctx.mut_step_limit = 3ULL;
  ctx.mut_recording = false;
  ${cFnName("resourceWithLoop")}(&ctx, 0u, 100);
  assert(ctx.trap_code == TRIAD_TRAP_MUT_TIMEOUT);
  assert(ctx.live_allocs == 0);
  triad_clear_trap(&ctx);

  // 3. Depth-1 watch requires -> TRIAD_TRAP_OWN_REQ (101), depth-2 recursion -> regular T004 (4)
  ctx.mut_active_id = 0;
  ctx.mut_steps = 0ULL;
  ctx.mut_step_limit = 500ULL;
  ctx.mut_watch_fn = ${recId};
  ctx.mut_watch_depth = 0u;
  ${cFnName("recursiveReq")}(&ctx, -1);
  assert(ctx.trap_code == TRIAD_TRAP_OWN_REQ);
  assert(ctx.mut_watch_depth == 0u);
  triad_clear_trap(&ctx);

  // Valid call leaves watch depth 0
  ctx.mut_steps = 0ULL;
  assert(${cFnName("recursiveReq")}(&ctx, 3) == 0);
  assert(ctx.trap_code == 0);
  assert(ctx.mut_watch_depth == 0u);

  // Checked overflow preserved on mutated arithmetic (- -> + on INT32_MAX, 1 traps T001!)
  ctx.mut_watch_fn = -1;
  ctx.mut_active_id = ${subMut!.id};
  ctx.mut_steps = 0ULL;
  ctx.mut_step_limit = 500ULL;
  ${cFnName("checkedSub")}(&ctx, INT32_MAX, 1);
  assert(ctx.trap_code == 1);
  triad_clear_trap(&ctx);

  // 4. Stack-local TriadCtx with mut_step_limit == 0 never false-timeouts!
  TriadCtx local_ctx;
  triad_ctx_init(&local_ctx);
  triad_ctx_init_stack_limit(&local_ctx);
  assert(local_ctx.mut_step_limit == 0ULL);
  assert(${cFnName("resourceWithLoop")}(&local_ctx, 0u, 100) == 100);
  assert(local_ctx.trap_code == 0);
  assert(local_ctx.live_allocs == 0);

  triad_ctx_destroy(&ctx);
  triad_ctx_destroy(&local_ctx);
  printf("ASAN_MUT1_OK\\n");
  return 0;
}
`;
    // Replace generic option type placeholder with exact C param type from forward decl
    const unwrapDeclMatch = coreC.match(
      new RegExp(`${cFnName("unwrapOption")}\\(TriadCtx \\*ctx,\\s*([A-Za-z0-9_]+)`),
    );
    expect(unwrapDeclMatch).not.toBeNull();
    const optCType = unwrapDeclMatch![1]!;
    const fixedHarness1 = harnessMutate1.replace("triad_t_0", optCType);

    if (HAS_ASAN) {
      const compiler = process.env.CC || "cc";
      const runWithFlag = (name: string, defFlag: string, harness: string): string => {
        const fullC = `${coreC}\n\n#include <stdio.h>\n#include <assert.h>\n\n${harness}\n`;
        const srcPath = join(dir, `${name}.c`);
        const binPath = join(dir, `${name}.bin`);
        writeFileSync(srcPath, fullC, "utf8");
        execFileSync(compiler, [...ASAN_CFLAGS, defFlag, srcPath, "-o", binPath, "-lm"], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        return execFileSync(binPath, [], {
          encoding: "utf8",
          env: {
            ...process.env,
            ASAN_OPTIONS: TEST_ASAN_OPTIONS,
            UBSAN_OPTIONS: "print_stacktrace=1:halt_on_error=1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        }).trim();
      };

      expect(runWithFlag("mut1", "-DTRIAD_MUTATE=1", fixedHarness1)).toBe("ASAN_MUT1_OK");

      // Verify zero-overhead compilation with -DTRIAD_MUTATE=0 (and -Wall -Wextra -Werror!)
      const harnessMutate0 = `
int main(void) {
  TriadCtx ctx;
  triad_ctx_init(&ctx);
  triad_ctx_init_stack_limit(&ctx);
  assert(${cFnName("resourceWithLoop")}(&ctx, 0u, 5) == 5);
  assert(ctx.trap_code == 0);
  assert(ctx.live_allocs == 0);
  triad_ctx_destroy(&ctx);
  printf("ASAN_MUT0_OK\\n");
  return 0;
}
`;
      expect(runWithFlag("mut0", "-DTRIAD_MUTATE=0", harnessMutate0)).toBe("ASAN_MUT0_OK");
    }
  }, 30_000);

  test("diff cache (.triad-cache/mutate.json): cache hit, unrelated-fn edit keeps cache, test edit invalidates, read-only fallback", async () => {
    const dir = makeTempDir("triad-4c-cache-");
    const file = join(dir, "cached.ts");
    const cacheFile = join(dir, ".triad-cache", "mutate.json");

    const renderSrc = (bConst: number, extraTestA = false): string => `
import { test, i32, type i32 as I32 } from "@kw4r3n/triad-core";

export function fnA(x: I32): I32 {
  "use rt";
  return x + i32(1);
}

export function fnB(x: I32): I32 {
  "use rt";
  return x + i32(${bConst});
}

test("test A", (t) => {
  t.eq(fnA(i32(4)), i32(5));${extraTestA ? "\n  t.eq(fnA(i32(0)), i32(1));" : ""}
});

test("test B", (t) => {
  t.eq(fnB(i32(4)), i32(${4 + bConst}));
});
`;
    writeFileSync(file, renderSrc(2), "utf8");

    // 1st run: cold cache
    const r1 = await mutateFile(file, { session: getSession(), cacheFile });
    expect(r1.diagnostics).toEqual([]);
    expect(r1.summary.cached).toBe(0);
    expect(r1.mutants.length).toBeGreaterThanOrEqual(4);
    expect(existsSync(cacheFile)).toBe(true);

    // 2nd run: full cache hit
    const r2 = await mutateFile(file, { session: getSession(), cacheFile });
    expect(r2.summary.cached).toBe(r2.mutants.length);
    expect(r2.mutants.every((m) => m.cached === true)).toBe(true);

    // 3rd run: edit ONLY fnB & test B -> fnA stays cached, fnB invalidated!
    writeFileSync(file, renderSrc(3), "utf8");
    getSession().invalidateFiles([file]);
    const r3 = await mutateFile(file, { session: getSession(), cacheFile });
    const aMuts = r3.mutants.filter((m) => m.fn === "fnA");
    const bMuts = r3.mutants.filter((m) => m.fn === "fnB");
    expect(aMuts.length).toBeGreaterThan(0);
    expect(bMuts.length).toBeGreaterThan(0);
    expect(aMuts.every((m) => m.cached === true)).toBe(true);
    expect(bMuts.every((m) => m.cached !== true)).toBe(true);

    // 3b: edit ONLY `test("test A")` -> fnA invalidated, fnB stays cached!
    writeFileSync(file, renderSrc(3, true), "utf8");
    getSession().invalidateFiles([file]);
    const r3b = await mutateFile(file, { session: getSession(), cacheFile });
    expect(r3b.mutants.filter((m) => m.fn === "fnA").every((m) => m.cached !== true)).toBe(true);
    expect(r3b.mutants.filter((m) => m.fn === "fnB").every((m) => m.cached === true)).toBe(true);

    // 4th run: cache: false bypasses cache
    const r4 = await mutateFile(file, { session: getSession(), cacheFile, cache: false });
    expect(r4.summary.cached).toBe(0);

    // 5th run: read-only cache directory gracefully skips write without error
    if (process.platform !== "win32") {
      const roDir = join(dir, "ro-cache");
      mkdirSync(roDir, { recursive: true });
      chmodSync(roDir, 0o500);
      try {
        const r5 = await mutateFile(file, {
          session: getSession(),
          cacheFile: join(roDir, "sub", "mutate.json"),
        });
        expect(r5.diagnostics).toEqual([]);
        expect(r5.baselineFailure).toBeUndefined();
        expect(r5.mutants.length).toBeGreaterThan(0);
      } finally {
        chmodSync(roDir, 0o700);
      }
    }
  }, 30_000);

  test("// triad-equivalent suppression (end-of-line & preceding line, op-filtered & wildcard) in both strict/rt and managed", async () => {
    const dir = makeTempDir("triad-4c-equiv-");
    const file = join(dir, "equiv.ts");
    writeFileSync(
      file,
      `
import { test, i32, type i32 as I32 } from "@kw4r3n/triad-core";

export function strictEquiv(x: I32): I32 {
  "use rt";
  // triad-equivalent[+ -> -]: adding zero is a no-op
  const a: I32 = x + i32(0);
  const b: I32 = a + i32(1); // triad-equivalent: suppress whole line
  return b;
}

export function managedEquiv(x: number): number {
  // triad-equivalent[0 -> 1]: intentional zero
  const a = x + 0;
  const b = a * 2; // triad-equivalent[* -> +, num -> 0]: both suppressed
  return b;
}

test("equiv", (t) => {
  t.eq(strictEquiv(i32(5)), i32(6));
  t.eq(managedEquiv(5), 10);
});
`,
      "utf8",
    );

    const res = await mutateFile(file, { session: getSession(), cache: false });
    expect(res.diagnostics).toEqual([]);
    expect(res.baselineFailure).toBeUndefined();

    const strictM = res.mutants.filter((m) => m.fn === "strictEquiv");
    // `+ -> -` on `const a = x + 0` is suppressed, while `0 -> 1` is NOT suppressed; whole line `const b` is suppressed!
    expect(strictM.some((m) => m.op === "+ -> -")).toBe(false);
    expect(strictM.some((m) => m.op === "0 -> 1")).toBe(true);
    expect(strictM.length).toBe(1);

    const managedM = res.mutants.filter((m) => m.fn === "managedEquiv");
    // `0 -> 1` on `const a = x + 0` is suppressed, while `+ -> -` is NOT suppressed; both ops on `const b` suppressed!
    expect(managedM.some((m) => m.op === "0 -> 1")).toBe(false);
    expect(managedM.some((m) => m.op === "* -> +")).toBe(false);
    expect(managedM.some((m) => m.op === "num -> 0")).toBe(false);
    expect(managedM.some((m) => m.op === "+ -> -")).toBe(true);
    expect(managedM.length).toBe(1);
  });

  test("both-layer witness search (D6): strict Mut<Slice>/OwnedStruct/moved-Vec/requires-depth + managed non-exported/Array/Map/Set/double-run determinism guard", async () => {
    const dir = makeTempDir("triad-4c-witness-");
    const file = join(dir, "witness.ts");
    writeFileSync(
      file,
      `
import {
  test, i32, usize, Vec, OwnedStruct, requires,
  type Alloc, type i32 as I32, type usize as Usize, type Mut, type Slice,
} from "@kw4r3n/triad-core";

type Pair = OwnedStruct<{ readonly sum: I32; readonly count: I32 }>;
type TaggedVec = OwnedStruct<{ readonly tag: I32; readonly data: Vec<I32> }>;

function makeEmptyVec(alloc: Alloc): Vec<I32> {
  "use owned";
  return Vec.create<I32>(alloc, usize(0));
}

// 1. Strict Mut<Slice<i32>> writeback witness (void return, only arg0 changes!)
export function bumpFirst(s: Mut<Slice<I32>>): void {
  "use rt";
  if (s.length > usize(0)) {
    const cur: I32 = s.get(usize(0));
    s.set(usize(0), cur + i32(1));
  }
}

// 1b. Strict Mut<Vec<i32>> deterministic writeback witness (in-place set)
export function incVecFirst(v: Mut<Vec<I32>>): void {
  "use rt";
  if (v.length > usize(0)) {
    const cur: I32 = v.get(usize(0));
    v.set(usize(0), cur + i32(1));
  }
}

// 2. Strict moved-by-value Vec<i32> param + OwnedStruct return (must NOT snapshot moved param / T008, must snapshot OwnedStruct!)
export function summarizeVec(v: Vec<I32>): Pair {
  "use owned";
  let sum: I32 = 0;
  for (let i: Usize = usize(0); i < v.length; i += usize(1)) {
    sum = sum + v.get(i);
  }
  const count: I32 = i32(v.length);
  return OwnedStruct.create({ sum, count });
}

// 2b. OwnedStruct with nested owned Vec<i32> field (view handle during snapshot -> must NOT trigger T008 on dispose!)
export function wrapTaggedVec(v: Vec<I32>, tag: I32): TaggedVec {
  "use owned";
  const t: I32 = tag + i32(1);
  return OwnedStruct.create({ tag: t, data: v });
}

// 3. Strict depth-1 requires rejection vs depth-2 recursion T004
export function positiveStep(n: I32): I32 {
  "use owned";
  requires(n >= i32(0));
  if (n === i32(0)) return i32(0);
  if (n === i32(1)) return positiveStep(n - i32(1)) + i32(1);
  return positiveStep(n - i32(2)) + i32(2);
}

// 4. Non-exported sync managed function (invoked via internal __triad_mut_fn_N alias)
function hiddenManaged(x: number): number {
  requires(x >= 0);
  if (x > 10) {
    return x + 1;
  }
  return x;
}

// 5. Managed mutable Array / Map / Set writeback witness
export function mutateCollections(arr: number[], m: Map<string, number>, s: Set<number>): void {
  const first = arr[0];
  if (first !== undefined) {
    arr[0] = first + 1;
  }
  m.set("k", 1);
  s.add(42);
}

// 6. Stateful managed function with top-level mutable const container -> double-run determinism guard MUST reject false witness!
const counterLog: number[] = [];
export function statefulManaged(x: number): number {
  counterLog.push(x);
  if (x > 100) {
    return counterLog.length + x;
  }
  return counterLog.length;
}

// Deliberately weak tests so survived mutants trigger witness search!
test("weak tests", (t) => {
  // bumpFirst & incVecFirst only tested on empty vec so body survives
  using empty = makeEmptyVec(t.alloc());
  bumpFirst(empty);
  incVecFirst(empty);
  t.eq(empty.length, usize(0));

  // summarizeVec only tested on empty vec
  using v0 = makeEmptyVec(t.alloc());
  using p = summarizeVec(v0);
  t.eq(p.sum, i32(0));
  t.eq(p.count, i32(0));

  // wrapTaggedVec only tested on empty vec without checking tag
  using v1 = makeEmptyVec(t.alloc());
  using tv = wrapTaggedVec(v1, i32(0));
  t.eq(tv.data.length, usize(0));

  // positiveStep only tested at n = 0
  t.eq(positiveStep(i32(0)), i32(0));

  // hiddenManaged only tested at x = 0 (x > 10 branch survives)
  t.eq(hiddenManaged(0), 0);

  // mutateCollections only tested minimally
  const a: number[] = [];
  const mp = new Map<string, number>();
  const st = new Set<number>();
  mutateCollections(a, mp, st);
  t.eq(a.length, 0);

  // statefulManaged called once
  t.ok(statefulManaged(1) >= 1);
});
`,
      "utf8",
    );

    const res = await mutateFile(file, { session: getSession(), cache: false });
    expect(res.diagnostics).toEqual([]);
    expect(res.baselineFailure).toBeUndefined();

    // 1. Strict Mut<Slice<i32>> and Mut<Vec<i32>> writeback witnesses found!
    const bumpWitness = res.mutants.find(
      (m) => m.fn === "bumpFirst" && m.op === "+ -> -" && m.status === "survived" && m.witness !== undefined,
    );
    expect(bumpWitness).toBeDefined();
    expect(bumpWitness!.witness!.base).toContain("arg0=");
    expect(bumpWitness!.witness!.mutant).toContain("arg0=");
    expect(bumpWitness!.witness!.base).not.toBe(bumpWitness!.witness!.mutant);

    const vecWbWitness = res.mutants.find(
      (m) => m.fn === "incVecFirst" && m.op === "+ -> -" && m.status === "survived" && m.witness !== undefined,
    );
    expect(vecWbWitness).toBeDefined();
    expect(vecWbWitness!.witness!.base).toContain("arg0=");
    expect(vecWbWitness!.witness!.mutant).toContain("arg0=");
    expect(vecWbWitness!.witness!.base).not.toBe(vecWbWitness!.witness!.mutant);

    // 2. Strict moved Vec<i32> + OwnedStruct return structural snapshot witness (no T008!)
    const witnessLines = readFileSync(file, "utf8").split("\n");
    const sumLine = witnessLines.findIndex((l) => l.includes("sum = sum + v.get(i);")) + 1;
    const sumWitness = res.mutants.find(
      (m) =>
        m.fn === "summarizeVec" &&
        m.op === "+ -> -" &&
        m.range.start.line === sumLine &&
        m.status === "survived" &&
        m.witness !== undefined,
    );
    expect(sumWitness).toBeDefined();
    expect(sumWitness!.witness!.base).toContain('"sum":');
    expect(sumWitness!.witness!.mutant).toContain('"sum":');
    expect(sumWitness!.witness!.base).not.toBe(sumWitness!.witness!.mutant);
    expect(sumWitness!.witness!.base).not.toContain("T008");
    expect(sumWitness!.witness!.mutant).not.toContain("T008");

    // 2b. OwnedStruct with nested owned Vec<i32> view field snapshots cleanly without T008
    const taggedWitness = res.mutants.find(
      (m) => m.fn === "wrapTaggedVec" && m.op === "+ -> -" && m.status === "survived" && m.witness !== undefined,
    );
    expect(taggedWitness).toBeDefined();
    expect(taggedWitness!.witness!.base).toContain('"tag":');
    expect(taggedWitness!.witness!.base).toContain('"data":[');
    expect(taggedWitness!.witness!.base).not.toContain("T008");
    expect(taggedWitness!.witness!.mutant).not.toContain("T008");

    // 3. Strict depth-1 requires rejected (all witness args have n >= 0!), and depth-2 recursion T004 is witnessed!
    const posWitnesses = res.mutants.filter(
      (m) => m.fn === "positiveStep" && m.status === "survived" && m.witness !== undefined,
    );
    expect(posWitnesses.length).toBeGreaterThan(0);
    for (const pm of posWitnesses) {
      expect(typeof pm.witness!.args[0]).toBe("number");
      expect(pm.witness!.args[0] as number).toBeGreaterThanOrEqual(0);
    }
    expect(posWitnesses.some((pm) => pm.witness!.mutant === "trap:T004")).toBe(true);

    // 4. Non-exported sync managed function witness found AND respects depth-1 requires (x >= 0)!
    const hiddenWitness = res.mutants.find(
      (m) => m.fn === "hiddenManaged" && m.op === "+ -> -" && m.status === "survived" && m.witness !== undefined,
    );
    expect(hiddenWitness).toBeDefined();
    expect(hiddenWitness!.witness!.args[0] as number).toBeGreaterThan(10);

    // 5. Managed Array / Map / Set writeback witnesses found!
    const colWitnesses = res.mutants.filter(
      (m) => m.fn === "mutateCollections" && m.status === "survived" && m.witness !== undefined,
    );
    expect(colWitnesses.length).toBeGreaterThanOrEqual(2);
    expect(colWitnesses.some((m) => m.witness!.base.includes("arg0="))).toBe(true);
    expect(colWitnesses.some((m) => m.witness!.base.includes("arg1=Map("))).toBe(true);
    expect(colWitnesses.some((m) => m.witness!.base.includes("arg2=Set("))).toBe(true);

    // 6. Stateful managed function MUST NOT produce any false witness (double-run determinism guard)!
    const statefulMutants = res.mutants.filter((m) => m.fn === "statefulManaged" && m.status === "survived");
    expect(statefulMutants.length).toBeGreaterThan(0);
    expect(statefulMutants.every((m) => m.witness === undefined)).toBe(true);
  }, 30_000);

  test("CLI subprocess: triad mutate --json, --fail-on-survived, --all, --no-cache, baselineFailure (exit 1), and usage errors (exit 2)", async () => {
    const dir = makeTempDir("triad-4c-cli-");

    const helperFile = join(dir, "helper.ts");
    writeFileSync(
      helperFile,
      `
import { i32, type i32 as I32 } from "@kw4r3n/triad-core";
export function inc(x: I32): I32 {
  "use rt";
  return x + i32(1);
}
`,
      "utf8",
    );

    const survivorFile = join(dir, "entry.ts");
    writeFileSync(
      survivorFile,
      `
import { test, i32, type i32 as I32 } from "@kw4r3n/triad-core";
import { inc } from "./helper.ts";

export function halfTested(x: I32): I32 {
  "use rt";
  if (x > i32(10)) {
    return inc(x);
  }
  return x;
}

test("only small x", (t) => {
  t.eq(halfTested(i32(1)), i32(1));
});
`,
      "utf8",
    );

    // 1. Default exit 0 even with survived mutants; --json produces pure NDJSON
    const rJson = runSubprocessCli(["mutate", "--json", "--no-cache", survivorFile], dir);
    expect(rJson.status).toBe(0);
    expect(rJson.stderr).toBe("");
    const objs = parseNdjson<{ kind: string; [k: string]: unknown }>(rJson.stdout);
    const summary = objs.find((o) => o.kind === "mutate-summary");
    expect(summary).toBeDefined();
    expect((summary!.survived as number) > 0).toBe(true);
    expect(objs.some((o) => o.kind === "mutant")).toBe(true);

    // 2. --fail-on-survived exits 1 when survivors exist
    const rFail = runSubprocessCli(["mutate", "--fail-on-survived", "--no-cache", survivorFile], dir);
    expect(rFail.status).toBe(1);
    expect(rFail.stdout).toContain("SURVIVED");

    // 3. --all includes helper.ts mutants too
    const rAll = runSubprocessCli(["mutate", "--all", "--json", "--no-cache", survivorFile], dir);
    expect(rAll.status).toBe(0);
    const allObjs = parseNdjson<{ kind: string; fn?: string }>(rAll.stdout);
    expect(allObjs.some((o) => o.kind === "mutant" && o.fn === "inc")).toBe(true);

    // 4. Baseline failure -> exit 1 + baseline-failure NDJSON record
    const badBase = join(dir, "bad-base.ts");
    writeFileSync(
      badBase,
      `
import { test } from "@kw4r3n/triad-core";
export function f(x: number): number { return x + 1; }
test("broken", (t) => { t.eq(f(1), 999); });
`,
      "utf8",
    );
    const rBase = runSubprocessCli(["mutate", "--json", "--no-cache", badBase], dir);
    expect(rBase.status).toBe(1);
    const baseObjs = parseNdjson<{ kind: string; test?: string }>(rBase.stdout);
    expect(baseObjs.some((o) => o.kind === "baseline-failure" && o.test === "broken")).toBe(true);

    // 5. Usage errors -> exit 2
    const rBadFlag = await runCli(["check", "--fail-on-survived", survivorFile]);
    expect(rBadFlag.code).toBe(2);
    const rMissing = await runCli(["mutate"]);
    expect(rMissing.code).toBe(2);
  }, 20_000);

  test("regressions: managed owned-move/close non-deletion, hanging async wall-timeout listener cleanup, and t.forAll timeout", async () => {
    const dir = makeTempDir("triad-4c-reg1-");

    // 1. Managed owned-handle consumption (`consumeV(v)`, `consumeOwnedStruct(box)`) & `Port.close()` must NOT get `delete-stmt`,
    //    while borrowing (`bump0(v)`, `bumpBox(box)`) still gets `delete-stmt`.
    const ownFile = join(dir, "own-managed.ts");
    writeFileSync(
      ownFile,
      `
import { test, i32, usize, Vec, OwnedStruct, createFakeSpawn, type Alloc, type Spawn, type i32 as I32, type Mut, type Slice, type Port } from "@kw4r3n/triad-core";

type BoxRec = OwnedStruct<{ a: I32; b: I32 }>;

function makeV(alloc: Alloc): Vec<I32> {
  "use owned";
  return Vec.filled<I32>(alloc, usize(3), i32(7));
}

function consumeV(v: Vec<I32>): void {
  "use owned";
  const _n: usize = v.length;
}

function bump0(s: Mut<Slice<I32>>): void {
  "use rt";
  if (s.length > usize(0)) {
    s.set(usize(0), s.get(usize(0)) + i32(1));
  }
}

function makeBox(a: I32, b: I32): BoxRec {
  "use owned";
  return OwnedStruct.create({ a, b });
}

function bumpBox(b: Mut<BoxRec>): void {
  "use rt";
  b.a = b.a + i32(1);
}

function consumeOwnedStruct(b: BoxRec): void {
  "use owned";
  const _s: I32 = b.a + b.b;
}

async function echoWorker(p: Port<number, number>): Promise<void> {
  const x = await p.recv();
  if (x !== undefined) p.send(x);
}

export function dropViaCall(alloc: Alloc, x: number): number {
  const v = makeV(alloc);
  bump0(v);
  consumeV(v);
  return x + 1;
}

export function dropBoxViaCall(x: number): number {
  const box = makeBox(i32(1), i32(2));
  bumpBox(box);
  consumeOwnedStruct(box);
  return x + 1;
}

export function closePortFn(sp: Spawn): number {
  const p = sp.isolate(echoWorker);
  p.close();
  return 1;
}

test("owned managed", async (t) => {
  t.eq(dropViaCall(t.alloc(), 5), 6);
  t.eq(dropBoxViaCall(5), 6);
  const fake = createFakeSpawn();
  t.eq(closePortFn(fake), 1);
  await fake.stop();
  t.eq(t.allocStats().liveAllocs, 0);
});
`,
      "utf8",
    );
    const ownRes = await mutateFile(ownFile, { session: getSession(), cache: false });
    expect(ownRes.diagnostics).toEqual([]);
    expect(ownRes.baselineFailure).toBeUndefined();
    const ownLines = readFileSync(ownFile, "utf8").split("\n");
    const ownLineOf = (needle: string): number => ownLines.findIndex((l) => l.includes(needle)) + 1;
    expect(
      ownRes.mutants.some(
        (m) => m.fn === "dropViaCall" && m.op === "delete-stmt" && m.range.start.line === ownLineOf("consumeV(v);"),
      ),
    ).toBe(false);
    expect(
      ownRes.mutants.some(
        (m) => m.fn === "dropBoxViaCall" && m.op === "delete-stmt" && m.range.start.line === ownLineOf("consumeOwnedStruct(box);"),
      ),
    ).toBe(false);
    expect(
      ownRes.mutants.some(
        (m) => m.fn === "dropBoxViaCall" && m.op === "delete-stmt" && m.range.start.line === ownLineOf("bumpBox(box);"),
      ),
    ).toBe(true);
    expect(
      ownRes.mutants.some(
        (m) => m.fn === "closePortFn" && m.op === "delete-stmt" && m.range.start.line === ownLineOf("p.close();"),
      ),
    ).toBe(false);
    expect(
      ownRes.mutants.some(
        (m) => m.fn === "dropViaCall" && m.op === "delete-stmt" && m.range.start.line === ownLineOf("bump0(v);"),
      ),
    ).toBe(true);

    // 2. Hanging async mutant hits wall-clock timeout cleanly with ZERO `unhandledRejection` listener leaks
    const hangFile = join(dir, "hang.ts");
    writeFileSync(
      hangFile,
      `
import { test } from "@kw4r3n/triad-core";

export async function mayHang(fast: boolean): Promise<number> {
  if (fast) {
    return 1;
  }
  await new Promise<void>(() => {});
  return 2;
}

export function afterHang(x: number): number {
  return x + 1;
}

test("async hang", async (t) => {
  t.eq(await mayHang(true), 1);
});

test("after hang", (t) => {
  t.eq(afterHang(2), 3);
});
`,
      "utf8",
    );
    const beforeListeners = process.listenerCount("unhandledRejection");
    const hangRes = await mutateFile(hangFile, { session: getSession(), cache: false, timeoutMs: 120 });
    expect(process.listenerCount("unhandledRejection")).toBe(beforeListeners);
    expect(hangRes.diagnostics).toEqual([]);
    expect(hangRes.baselineFailure).toBeUndefined();
    const hangMut = hangRes.mutants.find((m) => m.fn === "mayHang" && m.op === "cond -> !cond");
    expect(hangMut).toBeDefined();
    expect(hangMut!.status).toBe("timeout");
    expect(hangRes.mutants.filter((m) => m.fn === "afterHang").every((m) => m.status === "killed")).toBe(true);

    // 3. `t.forAll` inside `mutate` with `Vec<i32>` inputs reports `"timeout"` (not `"killed"`) on infinite loop
    const forAllFile = join(dir, "forall-mut.ts");
    writeFileSync(
      forAllFile,
      `
import { test, i32, usize, wrapAdd, Vec, type i32 as I32, type usize as Usize, type Ref, type Slice } from "@kw4r3n/triad-core";

export function sumSliceWrap(s: Ref<Slice<I32>>): I32 {
  "use rt";
  let acc: I32 = i32(0);
  let i: Usize = usize(0);
  while (i < s.length) {
    acc = wrapAdd(acc, s.get(i));
    i = i + usize(1);
  }
  return acc;
}

test("forAll sumSliceWrap", (t) => {
  t.forAll((v: Vec<I32>) => {
    const r = sumSliceWrap(v);
    t.ok(typeof r === "number");
  }, { runs: 10 });
});
`,
      "utf8",
    );
    const forAllRes = await mutateFile(forAllFile, { session: getSession(), cache: false });
    expect(forAllRes.diagnostics).toEqual([]);
    expect(forAllRes.baselineFailure).toBeUndefined();
    const faLines = readFileSync(forAllFile, "utf8").split("\n");
    const incLine = faLines.findIndex((l) => l.includes("i = i + usize(1);")) + 1;
    const delMut = forAllRes.mutants.find(
      (m) => m.fn === "sumSliceWrap" && m.op === "delete-stmt" && m.range.start.line === incLine,
    );
    expect(delMut).toBeDefined();
    expect(delMut!.status).toBe("timeout");
  }, 30_000);

  test("regressions: cache invalidation (class fields via top-level const, aliased & namespace imports, cross-file strict callees) & multi-file CLI --all dedup", async () => {
    const dir = makeTempDir("triad-4c-reg2-");
    const cacheFile = join(dir, ".triad-cache", "mutate.json");

    // 1. Class field change invalidates method cache even when test reaches class through top-level `const`
    const clsFile = join(dir, "cls-cache.ts");
    const mkCls = (step: number): string => `
import { test } from "@kw4r3n/triad-core";

class Adder {
  step: number = ${step};
  add(x: number): number {
    return x + this.step;
  }
}

const shared = new Adder();

test("add", (t) => {
  t.ok(shared.add(2) >= 2);
});
`;
    writeFileSync(clsFile, mkCls(1), "utf8");
    const c1 = await mutateFile(clsFile, { session: getSession(), cacheFile });
    expect(c1.diagnostics).toEqual([]);
    expect(c1.summary.cached).toBe(0);
    writeFileSync(clsFile, mkCls(10), "utf8");
    getSession().invalidateFiles([clsFile]);
    const c2 = await mutateFile(clsFile, { session: getSession(), cacheFile });
    expect(c2.mutants.filter((m) => m.fn === "Adder.add").every((m) => m.cached !== true)).toBe(true);

    // 2. Aliased (`import { fn as alias }`) & namespace (`import * as ns`) imports invalidate cache when helper edits
    const libFile = join(dir, "lib.ts");
    const appFile = join(dir, "app.ts");
    const mkLib = (delta: number): string => `
export function realFn(x: number): number {
  return x + ${delta};
}
export function nsFn(x: number): number {
  return x * ${delta};
}
`;
    writeFileSync(libFile, mkLib(2), "utf8");
    writeFileSync(
      appFile,
      `
import { test } from "@kw4r3n/triad-core";
import { realFn as aliasedFn } from "./lib.ts";
import * as Lib from "./lib.ts";

export function useAlias(x: number): number {
  return aliasedFn(x) + 1;
}

export function useNs(x: number): number {
  return Lib.nsFn(x) + 1;
}

test("alias and ns", (t) => {
  t.ok(useAlias(3) > 0);
  t.ok(useNs(3) > 0);
});
`,
      "utf8",
    );
    const a1 = await mutateFile(appFile, { session: getSession(), cacheFile });
    expect(a1.diagnostics).toEqual([]);
    const a2 = await mutateFile(appFile, { session: getSession(), cacheFile });
    expect(a2.summary.cached).toBe(a2.mutants.length);
    writeFileSync(libFile, mkLib(5), "utf8");
    getSession().invalidateFiles([libFile]);
    const a3 = await mutateFile(appFile, { session: getSession(), cacheFile });
    expect(a3.mutants.filter((m) => m.fn === "useAlias").every((m) => m.cached !== true)).toBe(true);
    expect(a3.mutants.filter((m) => m.fn === "useNs").every((m) => m.cached !== true)).toBe(true);

    // 3. Multi-file CLI `triad mutate --all a.ts b.ts` deduplicates shared helper & witnesses imported non-exported managed fn
    const helper = join(dir, "shared-helper.ts");
    const fileA = join(dir, "a.ts");
    const fileB = join(dir, "b.ts");
    writeFileSync(
      helper,
      `
import { i32, type i32 as I32 } from "@kw4r3n/triad-core";

export function strictAdd(x: I32): I32 {
  "use rt";
  return x + i32(1);
}

function hiddenHelperManaged(x: number): number {
  if (x > 10) {
    return x + 1;
  }
  return x;
}

export function callHidden(x: number): number {
  return hiddenHelperManaged(x);
}
`,
      "utf8",
    );
    writeFileSync(
      fileA,
      `
import { test, i32, type i32 as I32 } from "@kw4r3n/triad-core";
import { strictAdd, callHidden } from "./shared-helper.ts";

export function useA(x: I32): I32 {
  "use rt";
  return strictAdd(x) + i32(2);
}

test("a", (t) => {
  t.eq(useA(i32(3)), i32(6));
  t.eq(callHidden(0), 0);
});
`,
      "utf8",
    );
    writeFileSync(
      fileB,
      `
import { test, i32, type i32 as I32 } from "@kw4r3n/triad-core";
import { strictAdd } from "./shared-helper.ts";

export function useB(x: I32): I32 {
  "use rt";
  return strictAdd(x) + i32(5);
}

test("b", (t) => {
  t.eq(useB(i32(3)), i32(9));
});
`,
      "utf8",
    );
    const cliRes = runSubprocessCli(["mutate", "--all", "--json", "--no-cache", fileA, fileB], dir);
    expect(cliRes.status).toBe(0);
    const objs = parseNdjson<{ kind: string; fn?: string; status?: string; witness?: unknown }>(cliRes.stdout);
    const muts = objs.filter((o) => o.kind === "mutant");
    expect(muts.filter((m) => m.fn === "strictAdd").length).toBe(2);
    expect(muts.some((m) => m.fn === "hiddenHelperManaged" && m.status === "survived" && m.witness)).toBe(true);
  }, 30_000);

  test("regressions: adversarial JS syntax (BigInt, private #methods/#fields, super, single-stmt loops, using) & adversarial C11 (Pool/Arena/Ring, i64/u64/i8/u8, requires ternary, normal-exit Resource headroom, cfn)", async () => {
    const dir = makeTempDir("triad-4c-reg3-");

    // 1. Adversarial JS syntax in managed layer
    const jsFile = join(dir, "adv-js.ts");
    writeFileSync(
      jsFile,
      `
import { test, invariant, requires, i32, usize, Vec, Result, type Alloc, type i32 as I32 } from "@kw4r3n/triad-core";

type RoNums = ReadonlyArray<number>;

export function bigCalc(a: bigint, b: bigint): bigint {
  requires(a >= 0n);
  let z = 0n;
  if (a > 0n) z = a + b;
  else z = -1n;
  return z;
}

export function singleStmtLoops(n: number): number {
  let i = 0;
  let sum = 0;
  while (i < n) i += 1;
  do sum += 1; while (sum < i);
  for (;;) {
    invariant(sum >= 0);
    if (sum >= n) break;
    sum += 1;
  }
  return sum;
}

class Base {
  baseVal(): number {
    return 10;
  }
}

export class Sub extends Base {
  #secret: number = 1;
  #bump(x: number): number {
    return x + this.#secret;
  }
  run(x: number, flag: boolean): number {
    if (flag && super.baseVal() > 0) {
      return this.#bump(x) + super.baseVal();
    }
    return this.#bump(x);
  }
}

export function withUsing(x: number): number {
  requires(x >= 0);
  let closed = 0;
  {
    using _d = { [Symbol.dispose]() { closed += 1; } };
    if (x > 1) return x + 1;
  }
  return x + closed;
}

function makeStrictVec(alloc: Alloc, n: I32): Vec<I32> {
  "use owned";
  return Vec.filled<I32>(alloc, usize(2), n);
}

function setFirstStrict(v: Vec<I32>, val: I32): Vec<I32> {
  "use owned";
  if (v.length > usize(0)) v.set(usize(0), val);
  return v;
}

export function managedRetVec(v: Vec<I32>, flag: boolean): Vec<I32> {
  if (flag) return setFirstStrict(v, i32(99));
  return v;
}

export function roAliasFn(xs: RoNums): number {
  if (xs.length > 2) return xs.length + 1;
  return xs.length;
}

test("adv js", (t) => {
  t.eq(bigCalc(2n, 3n), 5n);
  t.eq(bigCalc(0n, 3n), -1n);
  t.eq(singleStmtLoops(3), 3);
  const s = new Sub();
  t.eq(s.run(2, true), 13);
  t.eq(s.run(2, false), 3);
  t.eq(withUsing(0), 1);
  t.eq(withUsing(5), 6);
  using v = makeStrictVec(t.alloc(), i32(1));
  using r = managedRetVec(v, false);
  t.eq(r.length, usize(2));
  t.eq(roAliasFn([1]), 1);
});
`,
      "utf8",
    );
    const jsRes = await mutateFile(jsFile, { session: getSession(), cache: false });
    expect(jsRes.diagnostics).toEqual([]);
    expect(jsRes.baselineFailure).toBeUndefined();
    const jsFns = new Set(jsRes.mutants.map((m) => m.fn));
    expect(jsFns.has("bigCalc")).toBe(true);
    expect(jsFns.has("singleStmtLoops")).toBe(true);
    expect(jsFns.has("Sub.#bump")).toBe(true);
    expect(jsFns.has("Sub.run")).toBe(true);
    expect(jsFns.has("withUsing")).toBe(true);
    expect(
      jsRes.mutants.some((m) => m.fn === "managedRetVec" && m.status === "survived" && m.witness !== undefined),
    ).toBe(true);
    expect(
      jsRes.mutants.some((m) => m.fn === "roAliasFn" && m.status === "survived" && m.witness !== undefined),
    ).toBe(true);

    // 2. Strict Pool/Arena/Ring + i64/u64/i8/u8 + Mut<OwnedStruct>/Option<OwnedStruct>/Result<Vec> witnesses
    const strictAdvFile = join(dir, "adv-strict.ts");
    writeFileSync(
      strictAdvFile,
      `
import {
  test, i8, u8, i32, i64, u64, usize, Vec, Pool, Arena, Ring, OwnedStruct, Result,
  type Alloc, type i8 as I8, type u8 as U8, type i32 as I32, type i64 as I64, type u64 as U64,
  type Mut,
} from "@kw4r3n/triad-core";

type BoxRec = OwnedStruct<{ a: I32; b: I32 }>;

export function bigIntStrict(x: I64, y: U64): I64 {
  "use rt";
  const z: I64 = x + i64(0n);
  if (y > u64(0n)) return z + i64(1n);
  return z;
}

export function smallIntStrict(x: I8, y: U8): I32 {
  "use rt";
  return i32(x + i8(1)) + i32(y + u8(1));
}

export function poolArenaRing(alloc: Alloc, x: I32): I32 {
  "use owned";
  const p = Pool.create<I32>(alloc, usize(4));
  const h = p.insert(x);
  let out: I32 = i32(0);
  if (h !== undefined) {
    p.set(h, x + i32(1));
    out = p.get(h);
  }
  p.clear();

  const a = Arena.create(alloc, usize(64));
  const mark = a.mark();
  const buf = a.alloc<I32>(usize(2), i32(0));
  let v0: I32 = i32(0);
  if (buf !== undefined) {
    a.view(buf).set(usize(0), out);
    v0 = a.view(buf).get(usize(0));
  }
  if (mark !== undefined) a.rewind(mark);
  a.reset();

  const pair = Ring.create<I32>(alloc, usize(4));
  pair.tx.push(v0);
  const popped = pair.rx.pop();
  return popped !== undefined ? popped : i32(0);
}

export function mutOwnedStruct(b: Mut<BoxRec>, delta: I32): void {
  "use rt";
  if (delta > i32(0)) b.a = b.a + delta;
}

export function optOwnedStruct(b: BoxRec | undefined): I32 {
  "use owned";
  if (b !== undefined) return b.a + b.b;
  return i32(0);
}

export function resVec(r: Result<Vec<I32>, I32>): Result<Vec<I32>, I32> {
  "use owned";
  if (r.kind === "ok") {
    if (r.value.length > usize(0)) {
      r.value.set(usize(0), r.value.get(usize(0)) + i32(1));
    }
    return Result.ok(r.value);
  }
  return Result.err(r.error + i32(1));
}

function makeBox(a: I32, b: I32): BoxRec {
  "use owned";
  return OwnedStruct.create({ a, b });
}

test("adv strict", (t) => {
  t.eq(bigIntStrict(i64(5n), u64(1n)), i64(6n));
  t.eq(smallIntStrict(i8(2), u8(3)), i32(7));
  t.eq(poolArenaRing(t.alloc(), i32(10)), i32(11));
  using bx = makeBox(i32(1), i32(2));
  mutOwnedStruct(bx, i32(0));
  t.eq(bx.a, i32(1));
  t.eq(optOwnedStruct(undefined), i32(0));
  const errRes = resVec(Result.err(i32(0)));
  t.eq(errRes.kind, "err");
});
`,
      "utf8",
    );
    const saRes = await mutateFile(strictAdvFile, { session: getSession(), cache: false });
    expect(saRes.diagnostics).toEqual([]);
    expect(saRes.baselineFailure).toBeUndefined();
    expect(
      saRes.mutants.some(
        (m) => m.fn === "mutOwnedStruct" && m.op === "+ -> -" && m.witness?.base.includes("arg0="),
      ),
    ).toBe(true);
    expect(
      saRes.mutants.some((m) => m.fn === "optOwnedStruct" && m.op === "+ -> -" && m.witness !== undefined),
    ).toBe(true);
    expect(
      saRes.mutants.some((m) => m.fn === "resVec" && m.status === "survived" && m.witness !== undefined),
    ).toBe(true);

    // 3. C11: leading `requires` with ternary pre-stmts (ZERO contract mutants + TRIAD_TRAP_OWN_REQ),
    //    normal-exit `resourceDrop` headroom under tight fuel, and `cfn` trampoline under -DTRIAD_MUTATE=1 ASan/UBSan
    const cAdvFile = join(dir, "adv-c.ts");
    writeFileSync(
      cAdvFile,
      `
import { cfn, i32, usize, Vec, Resource, requires, type Alloc, type Ptr, type i32 as I32 } from "@kw4r3n/triad-core";

function makeOpt(v: I32): I32 | undefined {
  "use rt";
  return v > i32(0) ? v : undefined;
}

export function reqTernary(flag: boolean, b: I32 | undefined, x: I32): I32 {
  "use rt";
  requires(flag ? makeOpt(x) === b : x > i32(0));
  return x + i32(1);
}

function cleanupLoop(v: Vec<I32>): void {
  "use owned";
  let k: I32 = i32(0);
  while (k < i32(20)) {
    k = k + i32(1);
  }
  const _n: usize = v.length;
}

export function normalExitRes(alloc: Alloc): I32 {
  "use owned";
  using _r = Resource.own(Vec.filled<I32>(alloc, usize(4), i32(1)), cleanupLoop);
  let i: I32 = i32(0);
  while (i < i32(3)) {
    i = i + i32(1);
  }
  return i;
}

export function cbTarget(x: I32): I32 {
  "use rt";
  let s: I32 = i32(0);
  for (let i: I32 = i32(0); i < x; i = i + i32(1)) {
    s = s + i32(1);
  }
  return s;
}

export function exposeCb(): Ptr<(x: I32) => I32> {
  "use rt";
  "use unsafe";
  return cfn(cbTarget);
}
`,
      "utf8",
    );
    const lowered = lowerFileToIr(cAdvFile, { session: getSession() });
    expect(lowered.diagnostics).toEqual([]);
    const ir = lowered.ir!;
    const targetFnIds = new Map<string, number>();
    let idx = 0;
    for (const fn of ir.fns) {
      if (!fn.unsafe) targetFnIds.set(fn.name, idx++);
    }
    const mutants: IrMutantSpec[] = [];
    const coreC = emitCCore(ir, { mutate: { targetFnIds, mutants } });
    const reqLine = readFileSync(cAdvFile, "utf8").split("\n").findIndex((l) => l.includes("requires(flag ?")) + 1;
    expect(mutants.filter((m) => m.range.start.line === reqLine)).toEqual([]);
    expect(coreC).toContain("TRIAD_TRAP_OWN_REQ");

    const reqId = targetFnIds.get(ir.fns.find((f) => f.sourceName === "reqTernary")!.name)!;
    const optTypeMatch = coreC.match(
      new RegExp(`${cFnName("reqTernary")}\\(TriadCtx \\*ctx,\\s*bool [^,]+,\\s*([A-Za-z0-9_]+)`),
    );
    expect(optTypeMatch).not.toBeNull();
    const optTy = optTypeMatch![1]!;
    const harness = `
#include <stdio.h>
#include <assert.h>
int main(void) {
  TriadCtx ctx;
  triad_ctx_init(&ctx);
  triad_ctx_init_stack_limit(&ctx);

  // Leading requires with ternary pre-stmts raises TRIAD_TRAP_OWN_REQ at depth 1
  ctx.mut_active_id = 0;
  ctx.mut_steps = 0ULL;
  ctx.mut_step_limit = 500ULL;
  ctx.mut_watch_fn = ${reqId};
  ctx.mut_watch_depth = 0u;
  ${cFnName("reqTernary")}(&ctx, false, (${optTy}){ .some = false, .val = 0 }, -5);
  assert(ctx.trap_code == TRIAD_TRAP_OWN_REQ);
  assert(ctx.mut_watch_depth == 0u);
  triad_clear_trap(&ctx);

  // Normal-exit resourceDrop succeeds via bounded headroom even with 0 steps to spare
  ctx.mut_watch_fn = -1;
  ctx.mut_steps = 0ULL;
  ctx.mut_step_limit = 5ULL;
  assert(${cFnName("normalExitRes")}(&ctx, 0u) == 3);
  assert(ctx.trap_code == 0);
  assert(ctx.live_allocs == 0);
  assert(ctx.mut_step_limit == 5ULL);

  // cfn trampoline uses stack-local TriadCtx (mut_step_limit == 0) -> never false-timeouts!
  ctx.mut_steps = 0ULL;
  ctx.mut_step_limit = 5ULL;
  int32_t (*cb)(int32_t) = ${cFnName("exposeCb")}(&ctx);
  assert(ctx.trap_code == 0);
  assert(cb(50) == 50);

  triad_ctx_destroy(&ctx);
  printf("ADV_C_OK\\n");
  return 0;
}
`;
    if (HAS_ASAN) {
      const cPath = join(dir, "adv-c.c");
      const binPath = join(dir, "adv-c.bin");
      writeFileSync(cPath, `${coreC}\n${harness}`, "utf8");
      execFileSync(process.env.CC || "cc", [...ASAN_CFLAGS, "-DTRIAD_MUTATE=1", cPath, "-o", binPath, "-lm"]);
      expect(
        execFileSync(binPath, [], {
          encoding: "utf8",
          env: {
            ...process.env,
            ASAN_OPTIONS: TEST_ASAN_OPTIONS,
            UBSAN_OPTIONS: "print_stacktrace=1:halt_on_error=1",
          },
        }).trim(),
      ).toBe("ADV_C_OK");
    }
  }, 30_000);

  test("Item 15 regression: strictTypeToGenDesc generates witnesses for Result<void, E> and Result<T, never>", async () => {
    const dir = makeTempDir("triad-4c-res-");
    const file = join(dir, "res_witness_4c.ts");
    writeFileSync(
      file,
      `import { Result, i32, test, type Result as ResT, type Test, type i32 as I32 } from "@kw4r3n/triad-core";

export function consumeVoidRes(r: ResT<void, I32>): I32 {
  "use owned";
  if (r.kind === "err") {
    return r.error + i32(1);
  }
  return i32(0);
}

export function returnNeverErr(x: I32): ResT<I32, never> {
  "use owned";
  return Result.ok(x + i32(1));
}

export function consumeNeverErr(r: ResT<I32, never>): I32 {
  "use owned";
  if (r.kind === "ok" && r.value > i32(5)) {
    return r.value;
  }
  return i32(0);
}

export function consumeNeverOk(r: ResT<never, I32>): I32 {
  "use owned";
  if (r.kind === "err" && r.error > i32(5)) {
    return r.error;
  }
  return i32(0);
}

test("weak Result coverage", (t: Test) => {
  t.eq(consumeVoidRes(Result.ok(undefined)), i32(0));
  t.eq(returnNeverErr(i32(0)).kind, "ok");
  t.eq(consumeNeverErr(Result.ok(i32(10))), i32(10));
  t.eq(consumeNeverOk(Result.err(i32(10))), i32(10));
});
`,
      "utf8",
    );

    const mRes = await mutateFile(file, {
      session: getSession(),
      cache: false,
    });
    expect(mRes.diagnostics).toEqual([]);
    expect(mRes.baselineFailure).toBeUndefined();
    expect(mRes.mutants.some((m) => m.fn === "consumeVoidRes" && m.status === "survived" && m.witness !== undefined)).toBe(true);
    expect(mRes.mutants.some((m) => m.fn === "returnNeverErr" && m.status === "survived" && m.witness !== undefined)).toBe(true);
    expect(
      mRes.mutants.some(
        (m) => m.fn === "consumeNeverErr" && m.op === "num -> 0" && m.status === "survived" && m.witness !== undefined,
      ),
    ).toBe(true);
    expect(
      mRes.mutants
        .filter((m) => m.fn === "consumeNeverErr" && m.witness !== undefined)
        .every((m) => {
          const arg0 = m.witness?.args[0] as { readonly kind?: unknown; readonly value?: unknown } | undefined;
          return arg0?.kind === "ok" && typeof arg0.value === "number";
        }),
    ).toBe(true);
    expect(
      mRes.mutants.some(
        (m) => m.fn === "consumeNeverOk" && m.op === "num -> 0" && m.status === "survived" && m.witness !== undefined,
      ),
    ).toBe(true);
    expect(
      mRes.mutants
        .filter((m) => m.fn === "consumeNeverOk" && m.witness !== undefined)
        .every((m) => {
          const arg0 = m.witness?.args[0] as { readonly kind?: unknown; readonly error?: unknown } | undefined;
          return arg0?.kind === "err" && typeof arg0.error === "number";
        }),
    ).toBe(true);
  }, 45_000);

  test("Tier 1 regressions: per-file topDeclByKey cache isolation, pure-strict extraCflags key, worker top-level rejection capture, and StepLimitReached fallback kill", async () => {
    const dir = makeTempDir("triad-4c-tier1-");

    // 1. Per-file topDeclByKey avoids bare-name cache invalidation across unrelated files
    const helperA = join(dir, "helper-a.ts");
    const helperB = join(dir, "helper-b.ts");
    const appIso = join(dir, "app-iso.ts");
    const isoCache = join(dir, ".triad-cache", "iso-mutate.json");
    writeFileSync(helperA, `export function dup(x: number): number { return x + 1; }\n`, "utf8");
    const mkHelperB = (c: number): string => `export function dup(x: number): number { return x + ${c}; }\n`;
    writeFileSync(helperB, mkHelperB(10), "utf8");
    writeFileSync(
      appIso,
      `import { test } from "@kw4r3n/triad-core";
import { dup as dupA } from "./helper-a.ts";
import { dup as dupB } from "./helper-b.ts";

export function useIsoA(x: number): number {
  return dupA(x) + 1;
}

export function useIsoB(x: number): number {
  return dupB(x) + 1;
}

test("iso", (t) => {
  t.eq(useIsoA(2), 4);
  t.eq(useIsoB(2), 13);
});
`,
      "utf8",
    );
    const iso1 = await mutateFile(appIso, { session: getSession(), cacheFile: isoCache });
    expect(iso1.diagnostics).toEqual([]);
    expect(iso1.summary.cached).toBe(0);
    writeFileSync(helperB, mkHelperB(20), "utf8");
    getSession().invalidateFiles([helperB]);
    const iso2 = await mutateFile(appIso, { session: getSession(), cacheFile: isoCache });
    expect(iso2.mutants.filter((m) => m.fn === "useIsoA").every((m) => m.cached === true)).toBe(true);
    expect(iso2.mutants.filter((m) => m.fn === "useIsoB").every((m) => m.cached !== true)).toBe(true);

    // 2. Pure strict/rt file with empty cSpecs still hashes `nativeOptions.extraCflags`
    const pureStrict = join(dir, "pure-cflags.ts");
    const cflagsCache = join(dir, ".triad-cache", "cflags-mutate.json");
    writeFileSync(
      pureStrict,
      `import { test, i32, type i32 as I32 } from "@kw4r3n/triad-core";
export function incRt(x: I32): I32 {
  "use rt";
  return x + i32(1);
}
test("incRt", (t) => {
  t.eq(incRt(i32(4)), i32(5));
});
`,
      "utf8",
    );
    const cf1 = await mutateFile(pureStrict, {
      session: getSession(),
      cacheFile: cflagsCache,
      nativeOptions: { extraCflags: ["-DTRIAD_TIER1_FLAG=1"] },
    });
    expect(cf1.summary.cached).toBe(0);
    const cf2 = await mutateFile(pureStrict, {
      session: getSession(),
      cacheFile: cflagsCache,
      nativeOptions: { extraCflags: ["-DTRIAD_TIER1_FLAG=2"] },
    });
    expect(cf2.summary.cached).toBe(0);

    // 3. Unhandled top-level module rejection in mutate worker returns baselineFailure instead of worker crash
    const rejMod = join(dir, "top-rej.ts");
    writeFileSync(
      rejMod,
      `import { test } from "@kw4r3n/triad-core";
void Promise.reject(new Error("top-level-unhandled"));
export function f(x: number): number { return x + 1; }
test("ok", (t) => { t.eq(f(1), 2); });
`,
      "utf8",
    );
    const rejRes = await mutateFile(rejMod, { session: getSession(), cache: false });
    expect(rejRes.diagnostics).toEqual([]);
    expect(rejRes.baselineFailure).toBeDefined();
    expect(rejRes.baselineFailure!.test).toBe("<module>");
    expect(rejRes.baselineFailure!.message).toContain("top-level-unhandled");

    // 4. StepLimitReached on faster reaching test still runs later reaching test and marks killed
    const stepFile = join(dir, "step-continue.ts");
    writeFileSync(
      stepFile,
      `import { test } from "@kw4r3n/triad-core";
export function stepKillTest(x: number): number {
  let i = x;
  while (i !== 0) {
    if (i > 10) break;
    i = i + 1;
  }
  return i;
}

test("fast-timeout", (t) => {
  t.eq(stepKillTest(-1), 0);
});

test("slow-killer", (t) => {
  let acc = 0;
  for (let k = 0; k < 1_000_000; k++) {
    acc = (acc + k) | 0;
  }
  t.ok(acc === acc);
  t.eq(stepKillTest(1), 11);
});
`,
      "utf8",
    );
    const stepRes = await mutateFile(stepFile, { session: getSession(), cache: false });
    expect(stepRes.diagnostics).toEqual([]);
    expect(stepRes.baselineFailure).toBeUndefined();
    const plusMut = stepRes.mutants.find((m) => m.fn === "stepKillTest" && m.op === "+ -> -");
    expect(plusMut).toBeDefined();
    expect(plusMut!.status).toBe("killed");
    expect(plusMut!.killedBy).toBe("slow-killer");
  }, 120_000);

  test("regression #7: cross-file same-name strict borrow vs managed consume, user-defined Pool non-suppression, and static/instance method cache separation", async () => {
    const dir = makeTempDir("triad-4c-reg7-");

    // 1. Same-name cross-file/cross-layer functions (`strict` borrow vs `managed` consume)
    //    plus user-defined `class Pool` (must NOT be misclassified as `@kw4r3n/triad-core` `Pool`).
    const strictLib = join(dir, "strict-borrow.ts");
    const appFile = join(dir, "cross-layer-same-name.ts");
    writeFileSync(
      strictLib,
      `import { i32, usize, type i32 as I32, type Mut, type Slice } from "@kw4r3n/triad-core";

export function touch(s: Mut<Slice<I32>>): void {
  "use rt";
  if (s.length > usize(0)) {
    s.set(usize(0), s.get(usize(0)) + i32(1));
  }
}
`,
      "utf8",
    );
    writeFileSync(
      appFile,
      `import { test, i32, usize, Vec, type Alloc, type i32 as I32 } from "@kw4r3n/triad-core";
import { touch as strictTouch } from "./strict-borrow.ts";

function makeV(alloc: Alloc): Vec<I32> {
  "use owned";
  return Vec.filled<I32>(alloc, usize(2), i32(5));
}

// Same bare name \`touch\` as strict-borrow.ts, but managed & consumes \`v\`.
function touch(v: Vec<I32>): void {
  v.dispose();
}

export function useBoth(alloc: Alloc, x: number): number {
  const v = makeV(alloc);
  strictTouch(v);
  touch(v);
  return x + 1;
}

class Pool {
  n = 0;
}

function bumpUserPool(p: Pool): void {
  p.n += 1;
}

export function useUserPool(): number {
  const p = new Pool();
  bumpUserPool(p);
  return p.n;
}

test("cross-layer same-name and user Pool", (t) => {
  t.eq(useBoth(t.alloc(), 3), 4);
  t.eq(useUserPool(), 1);
  t.eq(t.allocStats().liveAllocs, 0);
});
`,
      "utf8",
    );
    const crossRes = await mutateFile(appFile, { session: getSession(), cache: false });
    expect(crossRes.diagnostics).toEqual([]);
    expect(crossRes.baselineFailure).toBeUndefined();
    const appLines = readFileSync(appFile, "utf8").split("\n");
    const appLineOf = (needle: string): number => appLines.findIndex((l) => l.includes(needle)) + 1;
    // Local managed consuming `touch(v);` must NOT get `delete-stmt` (would leak native Vec).
    expect(
      crossRes.mutants.some(
        (m) => m.fn === "useBoth" && m.op === "delete-stmt" && m.range.start.line === appLineOf("touch(v);"),
      ),
    ).toBe(false);
    // Aliased strict borrowing `strictTouch(v);` STILL gets `delete-stmt`.
    expect(
      crossRes.mutants.some(
        (m) => m.fn === "useBoth" && m.op === "delete-stmt" && m.range.start.line === appLineOf("strictTouch(v);"),
      ),
    ).toBe(true);
    // User-defined `class Pool` is NOT a `@kw4r3n/triad-core` owned handle, so `bumpUserPool(p);` gets `delete-stmt` and is killed.
    const userPoolDel = crossRes.mutants.find(
      (m) => m.fn === "useUserPool" && m.op === "delete-stmt" && m.range.start.line === appLineOf("bumpUserPool(p);"),
    );
    expect(userPoolDel).toBeDefined();
    expect(userPoolDel!.status).toBe("killed");

    // 2. Static vs instance methods with the same name use distinct labels & cache keys.
    const dualFile = join(dir, "static-vs-instance.ts");
    const dualCache = join(dir, ".triad-cache", "dual-mutate.json");
    writeFileSync(
      dualFile,
      `import { test } from "@kw4r3n/triad-core";

export class Dual {
  base = 10;
  static calc(x: number): number {
    return x + 1;
  }
  calc(x: number): number {
    return x + this.base;
  }
}

test("dual static and instance", (t) => {
  t.eq(Dual.calc(4), 5);
  t.eq(new Dual().calc(4), 14);
});
`,
      "utf8",
    );
    const d1 = await mutateFile(dualFile, { session: getSession(), cacheFile: dualCache });
    expect(d1.diagnostics).toEqual([]);
    expect(d1.baselineFailure).toBeUndefined();
    expect(d1.summary.cached).toBe(0);
    expect(d1.mutants.some((m) => m.fn === "Dual.static.calc")).toBe(true);
    expect(d1.mutants.some((m) => m.fn === "Dual.calc")).toBe(true);
    const cacheKeys = Object.keys(JSON.parse(readFileSync(dualCache, "utf8")) as Record<string, unknown>);
    expect(cacheKeys.some((k) => k.endsWith("::Dual.static.calc"))).toBe(true);
    expect(cacheKeys.some((k) => k.endsWith("::Dual.calc"))).toBe(true);

    const d2 = await mutateFile(dualFile, { session: getSession(), cacheFile: dualCache });
    expect(d2.diagnostics).toEqual([]);
    expect(d2.summary.cached).toBe(d2.mutants.length);
  }, 45_000);

  test("3.4 & 3.2: mutate cache misses when entry key differs (compiler version) and CLI --exclude skips files", async () => {
    const v1 = readCompilerVersion();
    const v2 = readCliCompilerVersion();
    expect(v1.length).toBeGreaterThan(0);
    expect(v2).toBe(v1);

    const dir = makeTempDir("triad-4c-ver-excl-");
    const modA = join(dir, "mod_a.ts");
    const modB = join(dir, "mod_b.ts");
    const testEntry = join(dir, "suite.test.ts");
    const cacheFile = join(dir, ".triad-cache", "mutate.json");

    writeFileSync(
      modA,
      `export function incA(x: number): number {
  return x + 1;
}
`,
      "utf8",
    );
    writeFileSync(
      modB,
      `export function incB(x: number): number {
  return x + 2;
}
`,
      "utf8",
    );
    writeFileSync(
      testEntry,
      `import { test, type Test } from "@kw4r3n/triad-core";
import { incA } from "./mod_a.ts";
import { incB } from "./mod_b.ts";

test("incA and incB", (t: Test) => {
  t.eq(incA(1), 2);
  t.eq(incB(1), 3);
});
`,
      "utf8",
    );

    const m1 = await mutateFile(testEntry, { session: getSession(), all: true, cacheFile });
    expect(m1.diagnostics).toEqual([]);
    expect(m1.summary.cached).toBe(0);
    expect(m1.mutants.some((m) => m.fn === "incA")).toBe(true);
    expect(m1.mutants.some((m) => m.fn === "incB")).toBe(true);

    const m2 = await mutateFile(testEntry, { session: getSession(), all: true, cacheFile });
    expect(m2.summary.cached).toBe(m2.mutants.length);

    // Simulate a cached entry written by a different compiler version -> must miss and re-run incA only.
    const cacheObj = JSON.parse(readFileSync(cacheFile, "utf8")) as Record<string, { key: string }>;
    const incAId = Object.keys(cacheObj).find((k) => k.endsWith("::incA"));
    expect(incAId).toBeDefined();
    const currentKey = cacheObj[incAId!]!.key;
    cacheObj[incAId!]!.key = `${currentKey}-stale-version`;
    writeFileSync(cacheFile, JSON.stringify(cacheObj), "utf8");

    const m3 = await mutateFile(testEntry, { session: getSession(), all: true, cacheFile });
    const aMuts = m3.mutants.filter((m) => m.fn === "incA");
    const bMuts = m3.mutants.filter((m) => m.fn === "incB");
    expect(aMuts.length).toBeGreaterThan(0);
    expect(bMuts.length).toBeGreaterThan(0);
    expect(aMuts.every((m) => m.cached !== true)).toBe(true);
    expect(bMuts.every((m) => m.cached === true)).toBe(true);

    const refreshed = JSON.parse(readFileSync(cacheFile, "utf8")) as Record<string, { key: string }>;
    expect(refreshed[incAId!]!.key).toBe(currentKey);

    // CLI `--exclude` skips mod_a.ts while mutating mod_b.ts
    const cliExcl = runSubprocessCli(
      ["mutate", "--all", "--no-cache", "--json", `--exclude=${modA}`, testEntry],
      dir,
    );
    expect(cliExcl.status).toBe(0);
    const exclMutants = parseNdjson<{ kind: string; fn?: string }>(cliExcl.stdout).filter(
      (i) => i.kind === "mutant",
    );
    expect(exclMutants.some((m) => m.fn === "incA")).toBe(false);
    expect(exclMutants.some((m) => m.fn === "incB")).toBe(true);
  }, 45_000);
});
