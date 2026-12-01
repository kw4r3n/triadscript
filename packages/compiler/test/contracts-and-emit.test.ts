import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { deepEq, Test, TestFailure } from "@kw4r3n/triad-core";
import {
  BUNDLED_CORE_ENTRY,
  checkFile as rawCheckFile,
  createTsSession,
  emitManagedJs,
  resolveTriadCoreEntry,
  runTestFile,
} from "../src/index.ts";
import { REPO_ROOT as ROOT, useSharedTsSession } from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-1b-");
const checkFile: typeof rawCheckFile = (file, opts) =>
  rawCheckFile(file, { session: getSession(), ...opts });

describe("Stage 1B overlay: contracts (E6001/E6002) and tests (E6003)", () => {
  test("E6001 allows valid leading contracts (incl. aliases/namespaces/shadowed locals) and rejects misplaced/arity/value-ref uses", () => {
    const dir = makeTempDir();

    const validFile = join(dir, "valid-contracts.ts");
    writeFileSync(
      validFile,
      `
import { requires, ensures, invariant, requires as req } from "@kw4r3n/triad-core";
import * as core from "@kw4r3n/triad-core";

export function clamp(x: number, lo: number, hi: number): number {
  requires(lo <= hi);
  req(Number.isFinite(x));
  ensures((r: number) => r >= lo && r <= hi);
  core.ensures((r: number) => Number.isFinite(r));
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

export async function asyncPos(n: number): Promise<number> {
  core.requires(n >= 0);
  ensures((r: number) => r >= 0);
  return await Promise.resolve(n);
}

export class Counter {
  private count: number;
  constructor(init: number) {
    requires(init >= 0);
    this.count = init;
  }
  get value(): number {
    ensures((r: number) => r >= 0);
    return this.count;
  }
  set value(v: number) {
    requires(v >= 0);
    this.count = v;
  }
  sumTo(n: number): number {
    requires(n >= 0);
    ensures((r: number) => r >= 0);
    let i = 0;
    let s = 0;
    while (i < n) {
      invariant(i >= 0 && i <= n);
      invariant(s >= 0);
      s += i;
      i += 1;
    }
    for (let j = 0; j < n; j += 1) {
      core.invariant(j >= 0 && j <= n);
      s += j;
    }
    let k = 0;
    do {
      invariant(k >= 0);
      k += 1;
    } while (k < 1);
    for (const x of [1, 2, 3]) {
      invariant(x > 0);
      s += x;
    }
    const obj: Record<string, number> = { a: 1 };
    for (const key in obj) {
      invariant(key.length > 0);
    }
    return s;
  }
}

export const arrowWithContracts = (x: number): number => {
  requires(x >= 0);
  ensures((r: number) => r >= 0);
  return x;
};

export function* genWithReq(n: number): Generator<number> {
  requires(n >= 0);
  yield n;
}

// Local shadowed functions named requires/ensures/invariant/test must NOT trigger E6001/E6003.
export function shadowed(): number {
  const requires = (v: number): number => v + 1;
  const ensures = (v: number): number => v + 2;
  const invariant = (v: number): number => v + 3;
  const test = (v: number): number => v + 4;
  return requires(1) + ensures(2) + invariant(3) + test(4);
}
`,
    );
    expect(checkFile(validFile).diagnostics).toEqual([]);

    const badFile = join(dir, "bad-contracts.ts");
    writeFileSync(
      badFile,
      `
import { requires, ensures, invariant } from "@kw4r3n/triad-core";
import * as core from "@kw4r3n/triad-core";

requires(true);

export function reqAfterEns(x: number): number {
  ensures((r: number) => r >= 0);
  requires(x >= 0);
  return x;
}

export function midBody(x: number): number {
  const y = x + 1;
  requires(y > 0);
  ensures((r: number) => r > 0);
  return y;
}

export function invOutsideLoop(x: number): number {
  invariant(x >= 0);
  let i = 0;
  while (i < x) {
    i += 1;
    invariant(i >= 0);
  }
  while (i < x) invariant(i >= 0);
  return i;
}

export class BadClass {
  constructor() {
    ensures((_r: unknown) => true);
  }
  set x(_v: number) {
    ensures((_r: unknown) => true);
  }
}

export function* badGen(): Generator<number> {
  ensures((_r: unknown) => true);
  yield 1;
}

export const conciseArrow = (x: number): void => requires(x > 0);

export function badArityAndValueRefs(x: number): unknown {
  requires(x > 0, { file: "x", line: 1, col: 1 });
  ensures((r: unknown) => r !== null, 1);
  const f1 = requires;
  const f2 = core.ensures;
  const o = { invariant };
  const f3 = core["requires"];
  const { ensures: eAlias } = core;
  return { f1, f2, o, f3, eAlias };
}

export function nestedInContract(x: number): number {
  requires((() => {
    requires(x > 0);
    return x > 0;
  })());
  return x;
}
`,
    );
    const badRes = checkFile(badFile);
    const e6001 = badRes.diagnostics.filter((d) => d.code === "E6001");
    expect(e6001.length).toBeGreaterThanOrEqual(16);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
  });

  test("ensures return-type mismatch emits E2006 for sync and async functions", () => {
    const dir = makeTempDir();
    const file = join(dir, "ensures-type.ts");
    writeFileSync(
      file,
      `
import { ensures } from "@kw4r3n/triad-core";

export function badSync(x: number): number {
  ensures((r: string) => r.length > 0);
  return x;
}

export async function badAsync(x: number): Promise<number> {
  ensures((r: string) => r.length > 0);
  return await Promise.resolve(x);
}

export function okUnknown(x: number): number {
  ensures((r: unknown) => r !== null);
  return x;
}
`,
    );
    const res = checkFile(file);
    const mismatches = res.diagnostics.filter(
      (d) => d.code === "E2006" && d.data?.kind === "ensures-type-mismatch",
    );
    expect(mismatches.length).toBe(2);
    expect(res.diagnostics.length).toBe(2);
  });

  test("E6002 rejects capabilities, assignments, mutating calls, await/async, using, panic, and Promise calls in contracts while allowing pure expressions", () => {
    const dir = makeTempDir();
    const file = join(dir, "impure-contracts.ts");
    writeFileSync(
      file,
      `
import { type Capability, createFakeSpawn, ensures, invariant, panic, requires } from "@kw4r3n/triad-core";
import * as core from "@kw4r3n/triad-core";

interface AppLog extends Capability {
  info(msg: string): void;
  ready(): boolean;
}
interface Ctx {
  readonly log: AppLog;
}

async function asyncPred(n: number): Promise<boolean> {
  return await Promise.resolve(n > 0);
}

export function pureOk(
  xs: readonly number[],
  m: ReadonlyMap<string, number>,
  k: string,
): number {
  requires(xs.every((v) => v >= 0) && m.has(k) && core.f32(1.5) > 0);
  ensures((r: number) => r >= 0 && xs.toSorted((a, b) => a - b).length === xs.length);
  let i = 0;
  while (i < xs.length) {
    invariant(i >= 0 && i <= xs.length);
    i += 1;
  }
  return i;
}

export function capDirect(log: AppLog, ctx: Ctx): void {
  requires(log.ready());
  requires(ctx.log.ready());
  requires(createFakeSpawn() !== undefined);
  requires(core.createFakeSpawn() !== undefined);
  void log;
  void ctx;
}

export function mutations(arr: number[], m: Map<string, number>, s: Set<number>, obj: { a?: number }): number {
  let local = 0;
  requires((local = 1) === 1);
  requires((local += 1) > 0);
  requires(++local > 0);
  requires(local++ > 0);
  requires(delete obj.a);
  requires(arr.push(1) > 0);
  requires(arr["sort"]().length >= 0);
  requires(m.set("k", 1).size > 0);
  requires(s.add(1).size > 0);
  requires(Object.assign(obj, { a: 2 }).a === 2);
  requires(Reflect.set(obj, "a", 3));
  return local;
}

export async function asyncAndPanic(n: number): Promise<number> {
  requires(await asyncPred(n));
  requires(asyncPred(n) !== undefined);
  requires((() => {
    using r = { [Symbol.dispose](): void {} };
    return r !== undefined;
  })());
  requires(panic("boom"));
  ensures((r: number) => {
    const f = async (): Promise<boolean> => r > 0;
    void f;
    return r >= 0;
  });
  return n;
}
`,
    );
    const res = checkFile(file);
    const e6002 = res.diagnostics.filter((d) => d.code === "E6002");
    expect(e6002.length).toBeGreaterThanOrEqual(19);
    // pureOk (lines 18-30) must have zero diagnostics.
    expect(res.diagnostics.filter((d) => d.range.start.line <= 31)).toEqual([]);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
  });

  test("E6003 allows top-level test(...) and rejects nested/arity/value-ref uses", () => {
    const dir = makeTempDir();
    const file = join(dir, "test-placement.ts");
    writeFileSync(
      file,
      `
import { test, type Test, test as defineTest } from "@kw4r3n/triad-core";
import * as core from "@kw4r3n/triad-core";

test("top level ok", (t: Test) => {
  t.ok(true);
});

defineTest("aliased ok", (t: Test) => {
  t.eq(1 + 1, 2);
});

core.test("ns ok", (t: Test) => {
  t.ok(true);
});

export function nested(): unknown {
  test("nested bad", (t: Test) => {
    t.ok(true);
  });
  if (true) {
    core.test("in if bad", (t: Test) => {
      t.ok(true);
    });
  }
  const f1 = test;
  const f2 = core.test;
  const f3 = core["test"];
  const o = { test };
  const { test: tAlias } = core;
  return { f1, f2, f3, o, tAlias };
}

test("bad arity", (t: Test) => { t.ok(true); }, "spoof.ts");
`,
    );
    const res = checkFile(file);
    const e6003 = res.diagnostics.filter((d) => d.code === "E6003");
    expect(e6003.length).toBe(8);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
  });
});

describe("Stage 1B: esbuild managed JS emission, contracts runtime, and Test class", () => {
  test("emitManagedJs transforms enum, param properties, using, strips test() in normal mode, and produces valid sourcemap", async () => {
    const dir = makeTempDir();
    const file = join(dir, "features.ts");
    writeFileSync(
      file,
      `
import { test, type Test, requires, ensures } from "@kw4r3n/triad-core";

export enum Color {
  Red = "red",
  Blue = "blue",
}

export class Box {
  constructor(
    public readonly color: Color,
    private readonly weight: number,
  ) {
    requires(weight > 0);
  }
  describe(): string {
    ensures((r: string) => r.length > 0);
    return \`\${this.color}:\${this.weight}\`;
  }
}

export function withUsing(): string {
  const events: string[] = [];
  {
    using _res = {
      [Symbol.dispose](): void {
        events.push("disposed");
      },
    };
    events.push("body");
  }
  return events.join(",");
}

test("stripped in normal mode", (t: Test) => {
  t.eq(new Box(Color.Red, 5).describe(), "red:5");
});
`,
    );

    // Stock tsc --noEmit must accept this file with 0 red squiggles!
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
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
          paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] },
        },
        include: ["./features.ts"],
      }),
    );
    expect(() =>
      execFileSync(
        process.execPath,
        [join(ROOT, "node_modules/typescript/bin/tsc"), "-p", join(dir, "tsconfig.json"), "--noEmit"],
        {
          stdio: "pipe",
        },
      ),
    ).not.toThrow();

    const session = createTsSession(dir);
    try {
      const opened = session.openForFiles([file]);
      const host = opened.hostsByFile.get(file)!;

      const normal = emitManagedJs(host, file, { includeTests: false, sourcemap: true });
      expect(normal.code).not.toContain("stripped in normal mode");
      expect(normal.code).toContain(".requires(");
      expect(normal.code).toContain(".ensures(");
      expect(normal.map).toBeDefined();
      const parsedMap = JSON.parse(normal.map!) as { version: number; sources: string[]; mappings: string };
      expect(parsedMap.version).toBe(3);
      expect(parsedMap.mappings.length).toBeGreaterThan(0);

      // Execute normal emitted JS directly in Node: must run enum, param props, using, and contracts!
      const outPath = join(dir, "features.mjs");
      writeFileSync(outPath, normal.code, "utf8");
      const mod = (await import(pathToFileURL(outPath).href)) as {
        Color: { Red: string; Blue: string };
        Box: new (c: string, w: number) => { color: string; describe(): string };
        withUsing: () => string;
      };
      expect(new mod.Box(mod.Color.Red, 5).describe()).toBe("red:5");
      expect(() => new mod.Box(mod.Color.Blue, 0)).toThrow(/T004/);
      expect(mod.withUsing()).toBe("body,disposed");

      const withTests = emitManagedJs(host, file, { includeTests: true });
      expect(withTests.code).toContain(".test(");
      expect(withTests.code).toContain("stripped in normal mode");
    } finally {
      session.close();
    }
  });

  test("contracts runtime: requires (T004), ensures (T005) on all return paths/async/fallthrough/using/nested, invariant (T010) on all loop kinds, panic (T006)", async () => {
    const dir = makeTempDir();
    const file = join(dir, "contracts-runtime.ts");
    writeFileSync(
      file,
      `
import { ensures, invariant, panic, requires, test, type Test } from "@kw4r3n/triad-core";

function earlyAndFallthrough(mode: number): number | undefined {
  requires(mode >= 0);
  ensures((r: number | undefined) => r === undefined || r >= 10);
  if (mode === 1) return 5; // traps T005
  if (mode === 2) return; // ok (undefined)
  if (mode === 3) return 20; // ok
  // mode === 0 falls through (undefined -> ok)
}

function badFallthrough(ok: boolean): number | undefined {
  ensures((r: number | undefined) => r !== undefined);
  if (ok) return 1;
}

async function asyncEnsures(x: number): Promise<number> {
  requires(x >= -10);
  ensures((r: number) => r > 0);
  if (x === 0) return -1;
  return await Promise.resolve(x);
}

function withHoistedHelper(x: number): number {
  ensures((r: number) => isEven(r));
  function isEven(n: number): boolean {
    return n % 2 === 0;
  }
  return x;
}

function nestedEnsures(x: number): number {
  ensures((r: number) => r >= 0);
  const inner = (y: number): number => {
    ensures((r: number) => r > 0);
    return y;
  };
  return inner(x);
}

function ensuresWithUsing(fail: boolean, log: string[]): number {
  ensures((r: number) => r > 0);
  using _r = {
    [Symbol.dispose](): void {
      log.push("disposed");
    },
  };
  return fail ? -1 : 1;
}

function reqBeforeEns(x: number): number {
  requires(x > 0);
  ensures((r: number) => r < 0);
  return x;
}

function whileInv(n: number, breakStep: boolean, contBad: boolean): number {
  let i = 0;
  let s = 0;
  while (i < n) {
    invariant(i >= 0 && i <= n);
    if (contBad && i === 1) {
      i = n + 5;
      continue;
    }
    s += i;
    i += breakStep ? 2 : 1;
  }
  return s;
}

function forInv(n: number, badStep: boolean): number {
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    invariant(i >= 0 && i <= n);
    invariant(sum === (i * (i - 1)) / 2);
    sum += badStep ? i + 1 : i;
  }
  return sum;
}

function forNoCondInv(limit: number): number {
  let s = 0;
  for (let i = 0; ; i += 1) {
    invariant(i <= limit);
    if (i === limit) break;
    s += i;
  }
  return s;
}

function doWhileInv(start: number, delta: number, cont: boolean): number {
  let x = start;
  do {
    invariant(x >= 0);
    x += delta;
    if (cont) continue;
  } while (x > 0 && x < 2);
  return x;
}

function forOfInv(xs: readonly number[], initSum: number, useCont: boolean): number {
  let sum = initSum;
  for (const x of xs) {
    invariant(sum >= 0);
    if (useCont && x < 0) {
      sum += x;
      continue;
    }
    sum += x;
  }
  return sum;
}

function forOfElemInv(xs: readonly number[]): number {
  let total = 0;
  for (const x of xs) {
    invariant(x > 0);
    total += x;
  }
  return total;
}

function labelledForOfCont(rows: readonly (readonly number[])[]): number {
  let acc = 0;
  outer: for (const row of rows) {
    invariant(acc >= 0);
    for (const v of row) {
      if (v < 0) {
        acc = -1;
        continue outer;
      }
      acc += v;
    }
  }
  return acc;
}

function doPanic(): never {
  return panic("fatal bug");
}

test("requires T004", (t: Test) => {
  t.eq(earlyAndFallthrough(3), 20);
  t.eq(earlyAndFallthrough(2), undefined);
  t.eq(earlyAndFallthrough(0), undefined);
  t.traps("T004", () => { earlyAndFallthrough(-1); });
  t.traps("T004", () => { reqBeforeEns(0); });
});

test("ensures T005 across sync, early, fallthrough, async, hoisted, nested, using", async (t: Test) => {
  t.traps("T005", () => { earlyAndFallthrough(1); });
  t.eq(badFallthrough(true), 1);
  t.traps("T005", () => { badFallthrough(false); });
  t.eq(await asyncEnsures(5), 5);
  await t.trapsAsync("T005", async () => { await asyncEnsures(0); });
  await t.trapsAsync("T005", async () => { await asyncEnsures(-2); });
  t.eq(withHoistedHelper(4), 4);
  t.traps("T005", () => { withHoistedHelper(3); });
  t.eq(nestedEnsures(2), 2);
  t.traps("T005", () => { nestedEnsures(0); });
  const log: string[] = [];
  t.eq(ensuresWithUsing(false, log), 1);
  t.eq(log, ["disposed"]);
  log.length = 0;
  t.traps("T005", () => { ensuresWithUsing(true, log); });
  t.eq(log, ["disposed"]);
});

test("invariant T010 across while, for, for(;;), do-while, for-of, labelled continue", (t: Test) => {
  // while: ok, 0-iter entry fail, final-iter overshoot fail, continue fail
  t.eq(whileInv(4, false, false), 6);
  t.traps("T010", () => { whileInv(-1, false, false); });
  t.traps("T010", () => { whileInv(3, true, false); });
  t.traps("T010", () => { whileInv(3, false, true); });

  // for: ok (sum === i*(i-1)/2 checked after incrementor!), 0-iter entry fail, step fail
  t.eq(forInv(5, false), 10);
  t.eq(forInv(0, false), 0);
  t.traps("T010", () => { forInv(-1, false); });
  t.traps("T010", () => { forInv(3, true); });

  // for without condition
  t.eq(forNoCondInv(4), 6);
  t.traps("T010", () => { forNoCondInv(-1); });

  // do-while: entry fail, end fail when while(false), continue fail
  t.eq(doWhileInv(0, 1, false), 2);
  t.traps("T010", () => { doWhileInv(-1, 1, false); });
  t.traps("T010", () => { doWhileInv(0, -1, false); });
  t.traps("T010", () => { doWhileInv(0, -1, true); });

  // for-of: ok, 0-iter pre-check fail, end fail, continue fail, loop-var invariant, labelled continue
  t.eq(forOfInv([1, 2, 3], 0, false), 6);
  t.traps("T010", () => { forOfInv([], -1, false); });
  t.traps("T010", () => { forOfInv([1, -5], 0, false); });
  t.traps("T010", () => { forOfInv([1, -5], 0, true); });
  t.eq(forOfElemInv([1, 2]), 3);
  t.eq(forOfElemInv([]), 0);
  t.traps("T010", () => { forOfElemInv([1, 0]); });
  t.eq(labelledForOfCont([[1, 2], [3]]), 6);
  t.traps("T010", () => { labelledForOfCont([[1, -1], [2]]); });
});

test("panic T006", (t: Test) => {
  t.traps("T006", () => { doPanic(); });
});
`,
    );

    const res = await runTestFile(file);
    expect(res.diagnostics).toEqual([]);
    expect(res.results.length).toBe(4);
    expect(res.results.every((r) => r.ok)).toBe(true);
  });

  test("trap and assertion failure positions report exact original .ts lines and structured detail", async () => {
    const dir = makeTempDir();
    const file = join(dir, "positions.ts");
    writeFileSync(
      file,
      [
        `import { requires, ensures, invariant, panic, test, type Test, type Ref, type Slice } from "@kw4r3n/triad-core";`,
        `function needPos(x: number): number {`,
        `  requires(x > 0);`, // line 3
        `  return x;`,
        `}`,
        `function badEns(x: number): number {`,
        `  ensures((r: number) => r > 10);`, // line 7
        `  return x;`,
        `}`,
        `function badInv(): void {`,
        `  let i = -1;`,
        `  while (i > 0) {`,
        `    invariant(i >= 0);`, // line 13
        `    i -= 1;`,
        `  }`,
        `}`,
        `function helperAssert(t: Test, a: number, b: number): void {`,
        `  t.eq(a, b);`, // line 18
        `}`,
        `function makeSlice(xs: readonly number[]): Slice<number> {`,
        `  return { length: xs.length, get(i: number): number { return xs[i] ?? 0; }, set(_i: number, _v: number): void {}, fill(_v: number): void {}, copyFrom(_src: Ref<Slice<number>>): void {}, borrowSlice(s: number, e: number): Slice<number> { return makeSlice(xs.slice(s, e)); }, toBytes(): Uint8Array<ArrayBuffer> { return new Uint8Array(xs); }, copyFromBytes(_src: Uint8Array): void {} };`,
        `}`,
        `test("t004 pos", () => { needPos(0); });`,
        `test("t005 pos", () => { badEns(5); });`,
        `test("t010 pos", () => { badInv(); });`,
        `test("t006 pos", () => { panic("boom"); });`, // line 26
        `test("helper eq pos", (t: Test) => { helperAssert(t, 1, 2); });`,
        `test("eqSlice detail", (t: Test) => { const a = makeSlice([1, 2]); const b = makeSlice([1, 9]); t.eqSlice(a, b); });`, // line 28
        `test("traps wrong code", (t: Test) => { t.traps("T005", () => { needPos(0); }); });`, // line 29
        `test("trapsAsync no trap", async (t: Test) => { await t.trapsAsync("T004", async () => { await Promise.resolve(); }); });`, // line 30
        ``,
      ].join("\n"),
    );

    const res = await runTestFile(file);
    expect(res.diagnostics).toEqual([]);
    const byName = new Map(res.results.map((r) => [r.name, r]));

    expect(byName.get("t004 pos")?.trap?.code).toBe("T004");
    expect(byName.get("t004 pos")?.pos?.line).toBe(3);

    expect(byName.get("t005 pos")?.trap?.code).toBe("T005");
    expect(byName.get("t005 pos")?.pos?.line).toBe(7);

    expect(byName.get("t010 pos")?.trap?.code).toBe("T010");
    expect(byName.get("t010 pos")?.pos?.line).toBe(13);

    expect(byName.get("t006 pos")?.trap?.code).toBe("T006");
    expect(byName.get("t006 pos")?.pos?.line).toBe(26);

    expect(byName.get("helper eq pos")?.pos?.line).toBe(18);
    expect(byName.get("helper eq pos")?.detail).toEqual({ kind: "eq", actual: 1, expected: 2 });

    expect(byName.get("eqSlice detail")?.pos?.line).toBe(28);
    expect(byName.get("eqSlice detail")?.detail).toEqual({
      kind: "eqSlice",
      index: 1,
      actualLength: 2,
      expectedLength: 2,
      actual: 2,
      expected: 9,
    });

    expect(byName.get("traps wrong code")?.pos?.line).toBe(29);
    expect(byName.get("traps wrong code")?.detail).toEqual({
      kind: "traps",
      expectedCode: "T005",
      actualCode: "T004",
    });

    expect(byName.get("trapsAsync no trap")?.pos?.line).toBe(30);
    expect(byName.get("trapsAsync no trap")?.detail).toEqual({
      kind: "trapsAsync",
      expectedCode: "T004",
    });
  });

  test("project node_modules/@kw4r3n/triad-core takes priority over bundled @kw4r3n/triad-core at runtime while standalone falls back to bundled", async () => {
    // 1. Standalone outside workspace -> bundled @kw4r3n/triad-core
    const standaloneDir = makeTempDir("triad-standalone-rt-");
    expect(resolveTriadCoreEntry(standaloneDir)).toBe(BUNDLED_CORE_ENTRY);
    const standaloneFile = join(standaloneDir, "solo.ts");
    writeFileSync(
      standaloneFile,
      `
import { Result, requires, test, type Test } from "@kw4r3n/triad-core";

export function double(n: number): Result<number, string> {
  requires(n >= 0);
  return Result.ok(n * 2);
}

test("standalone works", (t: Test) => {
  t.eq(double(21), Result.ok(42));
});
`,
    );
    const soloRes = await runTestFile(standaloneFile);
    expect(soloRes.diagnostics).toEqual([]);
    expect(soloRes.results).toEqual([{ name: "standalone works", ok: true }]);

    // 2. Project with its own node_modules/@kw4r3n/triad-core -> project copy wins!
    const projDir = makeTempDir("triad-proj-core-");
    const installedCoreDir = join(projDir, "node_modules", "@kw4r3n", "triad-core");
    const coreSrcDir = join(BUNDLED_CORE_ENTRY, "..");
    mkdirSync(join(installedCoreDir, "src"), { recursive: true });
    writeFileSync(
      join(installedCoreDir, "package.json"),
      JSON.stringify({
        name: "@kw4r3n/triad-core",
        version: "0.0.1-local",
        type: "module",
        exports: { ".": "./src/index.ts", "./internal": "./src/internal.ts" },
      }),
    );
    writeFileSync(
      join(installedCoreDir, "src", "trap.ts"),
      readFileSync(join(coreSrcDir, "trap.ts"), "utf8"),
    );
    writeFileSync(
      join(installedCoreDir, "src", "arbitrary.ts"),
      readFileSync(join(coreSrcDir, "arbitrary.ts"), "utf8"),
    );
    writeFileSync(
      join(installedCoreDir, "src", "internal.ts"),
      readFileSync(join(coreSrcDir, "internal.ts"), "utf8"),
    );
    const coreSrc = readFileSync(BUNDLED_CORE_ENTRY, "utf8");
    const customCorePath = join(installedCoreDir, "src", "index.ts");
    writeFileSync(customCorePath, `${coreSrc}\nexport const CORE_ORIGIN = "project-local";\n`);

    expect(resolveTriadCoreEntry(projDir)).toBe(customCorePath);

    writeFileSync(
      join(projDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2024",
          lib: ["ES2024", "ESNext.Disposable"],
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          allowImportingTsExtensions: true,
          noEmit: true,
          types: [],
        },
        include: ["./*.ts"],
      }),
    );

    const projTest = join(projDir, "app.ts");
    writeFileSync(
      projTest,
      `
import { CORE_ORIGIN, requires, test, type Test } from "@kw4r3n/triad-core";

function checkPos(x: number): number {
  requires(x > 0);
  return x;
}

test("uses project core", (t: Test) => {
  t.eq(CORE_ORIGIN, "project-local");
  t.traps("T004", () => { checkPos(0); });
});
`,
    );
    const projRes = await runTestFile(projTest);
    expect(projRes.diagnostics).toEqual([]);
    expect(projRes.results).toEqual([{ name: "uses project core", ok: true }]);
  });

  test("deepEq and Test handle NaN, -0, bigint, Map, Set, Date, RegExp, TypedArray, and cyclic graphs", () => {
    expect(deepEq(NaN, NaN)).toBe(true);
    expect(deepEq(-0, +0)).toBe(true);
    expect(deepEq(1n, 1n)).toBe(true);
    expect(deepEq(1n, 1)).toBe(false);
    expect(deepEq(new Date(100), new Date(100))).toBe(true);
    expect(deepEq(new Date(100), new Date(200))).toBe(false);
    expect(deepEq(/ab/gi, /ab/gi)).toBe(true);
    expect(deepEq(/ab/g, /ab/i)).toBe(false);
    expect(deepEq(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
    expect(deepEq(new Uint8Array([1, 2]), new Uint8Array([1, 3]))).toBe(false);
    expect(deepEq(new Map([["a", [1, 2]]]), new Map([["a", [1, 2]]]))).toBe(true);
    expect(deepEq(new Set([1, 2]), new Set([2, 1]))).toBe(true);
    expect(deepEq({ a: undefined }, {})).toBe(false);

    const c1: Record<string, unknown> = { x: 1 };
    c1.self = c1;
    const c2: Record<string, unknown> = { x: 1 };
    c2.self = c2;
    expect(deepEq(c1, c2)).toBe(true);

    const t = new Test();
    expect(() => t.eq(c1, { x: 2 })).toThrow(TestFailure);
  });

  test("local relative .ts imports (including circular imports) and imported overlay error checking", async () => {
    const dir = makeTempDir();
    const depA = join(dir, "a.ts");
    const depB = join(dir, "b.ts");
    writeFileSync(
      depA,
      `
import { isOdd } from "./b.ts";
import { requires, test, type Test } from "@kw4r3n/triad-core";

export function isEven(n: number): boolean {
  requires(n >= 0);
  return n === 0 ? true : isOdd(n - 1);
}

test("mutual recursion via circular .ts import", (t: Test) => {
  t.ok(isEven(4));
  t.ok(!isEven(3));
});
`,
    );
    writeFileSync(
      depB,
      `
import { isEven } from "./a.ts";
import { requires, test, type Test } from "@kw4r3n/triad-core";

export function isOdd(n: number): boolean {
  requires(n >= 0);
  return n === 0 ? false : isEven(n - 1);
}

test("depB own test", (t: Test) => {
  t.ok(isOdd(5));
});
`,
    );

    const defaultRes = await runTestFile(depA);
    expect(defaultRes.diagnostics).toEqual([]);
    expect(defaultRes.results.map((r) => r.name)).toEqual(["mutual recursion via circular .ts import"]);

    const allRes = await runTestFile(depA, { all: true });
    expect(allRes.diagnostics).toEqual([]);
    expect(allRes.results.map((r) => r.name).sort()).toEqual([
      "depB own test",
      "mutual recursion via circular .ts import",
    ]);

    // If an imported dependency has an overlay error (E1001), runTestFile must fail compilation and NOT execute.
    const badDep = join(dir, "bad-dep.ts");
    const caller = join(dir, "caller.ts");
    writeFileSync(badDep, `export function f(): number { var x = 1; return x; }\n`);
    writeFileSync(
      caller,
      `
import { f } from "./bad-dep.ts";
import { test, type Test } from "@kw4r3n/triad-core";
test("should not run", (t: Test) => { t.eq(f(), 1); });
`,
    );
    const badRes = await runTestFile(caller);
    expect(badRes.diagnostics.some((d) => d.code === "E1001")).toBe(true);
    expect(badRes.results).toEqual([]);
  });

  test("re-export barrels, runtime prefix collision, duplicate test names, unhandled rejection in trapsAsync, and top-level trap handling", async () => {
    const dir = makeTempDir("triad-edge-1b-");
    const barrel = join(dir, "barrel.ts");
    const helper = join(dir, "helper.ts");
    const mainFile = join(dir, "main.ts");

    writeFileSync(
      barrel,
      `export { requires, ensures, invariant, panic, test, type Test } from "@kw4r3n/triad-core";\n`,
    );
    writeFileSync(helper, `export function inc(n: number): number { return n + 1; }\n`);
    writeFileSync(
      mainFile,
      `
import { requires, ensures, panic, test, type Test } from "./barrel.ts";
import { inc } from "./helper";

// Intentional identifier collision with default runtime prefix.
const __triad_rt = 100;

function compute(n: number): number {
  requires(n >= 0);
  ensures((r: number) => r >= __triad_rt);
  return inc(n) + __triad_rt - 1;
}

test("dup name", (t: Test) => {
  t.eq(compute(5), 105);
  t.traps("T004", () => { compute(-1); });
});

test("dup name", async (t: Test) => {
  await t.trapsAsync("T006", async () => {
    const p = Promise.resolve().then(() => panic("unhandled bg trap"));
    void p;
    await Promise.resolve();
  });
});
`,
    );

    const res = await runTestFile(mainFile);
    expect(res.diagnostics).toEqual([]);
    expect(res.results).toEqual([
      { name: "dup name", ok: true },
      { name: "dup name", ok: true },
    ]);

    // Top-level Trap during module evaluation surfaces cleanly as a failed <module> test result (not unhandled crash).
    const topTrap = join(dir, "top-trap.ts");
    writeFileSync(
      topTrap,
      `
import { panic, test, type Test } from "@kw4r3n/triad-core";
const _boom: never = panic("top-level fail");
test("unreachable", (t: Test) => { t.ok(_boom === _boom); });
`,
    );
    const trapRes = await runTestFile(topTrap);
    expect(trapRes.diagnostics).toEqual([]);
    expect(trapRes.results.length).toBe(1);
    expect(trapRes.results[0]).toMatchObject({
      name: "<module>",
      ok: false,
      trap: { code: "T006" },
    });
    expect(trapRes.results[0]?.pos?.line).toBe(3);

    // Optional chaining at top of function -> E6001; optional-chained mutator & loop-initializer assignment in contracts -> E6002
    const edgeBad = join(dir, "edge-bad.ts");
    writeFileSync(
      edgeBad,
      `
import { requires } from "@kw4r3n/triad-core";
export function f(xs: number[] | undefined): number {
  requires?.(true);
  return xs?.length ?? 0;
}
export function g(xs: number[] | undefined, k: number): number {
  requires((xs?.push(1) ?? 0) >= 0);
  requires((() => { for (k of [1]) {} return k === 1; })());
  return k;
}
`,
    );
    const edgeRes = checkFile(edgeBad);
    expect(edgeRes.diagnostics.filter((d) => d.code === "E6001").length).toBe(1);
    expect(edgeRes.diagnostics.filter((d) => d.code === "E6002").length).toBe(2);
  });

  test("regression: generic ensures predicates, namespace/barrel/destructuring bypasses, mutator .call/.apply, ASI-safe test stripping, exact sourcemap lines, for-in/for-await/super ensures, --all import type/export *, and deepEq sparse/Float64Array", async () => {
    const dir = makeTempDir("triad-reg-1b-");

    // 1. Generic ensures predicates + explicit wrong type argument
    const genEns = join(dir, "gen-ens.ts");
    writeFileSync(
      genEns,
      `
import { ensures } from "@kw4r3n/triad-core";
function isDefined<T>(x: T): boolean { return x !== undefined; }
function isPosNum<T extends number>(x: T): boolean { return x > 0; }
function nonEmpty<T>(xs: readonly T[]): boolean { return xs.length > 0; }

export function ok1(x: number): number { ensures(isDefined); return x; }
export function ok2(x: number): number { ensures<number>(isPosNum); return x; }
export function ok3(xs: number[]): number[] { ensures<number[]>(nonEmpty); return xs; }
export function ok0(x: number): number { ensures(() => x >= 0); return x; }
export function bad1(x: number): number { ensures<string>(isDefined); return x; }
export function bad2(x: number): number { ensures((...args: string[]) => args.length > 0); return x; }
`,
    );
    const genRes = checkFile(genEns);
    expect(genRes.diagnostics.map((d) => `${d.range.start.line}:${d.code}`)).toEqual([
      "11:E2006",
      "12:E2006",
    ]);

    // 2. Namespace alias, re-export barrel, destructuring assignment E6001/E6003 & mutator .call/.apply E6002
    const barrel = join(dir, "b-ns.ts");
    writeFileSync(
      barrel,
      `export * as coreNs from "@kw4r3n/triad-core";\nexport { requires as myReq } from "@kw4r3n/triad-core";\n`,
    );
    const bypass = join(dir, "bypass.ts");
    writeFileSync(
      bypass,
      `
import * as core from "@kw4r3n/triad-core";
import * as bMod from "./b-ns.ts";
import { coreNs } from "./b-ns.ts";

export function bypasses(): unknown {
  const c = core;
  const { requires: r1, test: t1 } = c;
  const r2 = c["requires"];
  const t2 = c["test"];
  const { requires: r4 } = coreNs;
  const b = bMod;
  const r5 = b.myReq;
  let r3: unknown = undefined;
  ({ requires: r3 } = core);
  return { r1, t1, r2, t2, r3, r4, r5 };
}

export function mutCall(arr: number[]): number {
  core.requires(Array.prototype.push.call(arr, 1) > 0);
  core.requires(arr.push.apply(arr, [2]) > 0);
  return arr.length;
}
`,
    );
    const bypassRes = checkFile(bypass);
    // 7 E6001 on distinct lines: const c = core (7), { requires: r1 } = c (8), c["requires"] (9), { requires: r4 } = coreNs (11), const b = bMod (12), b.myReq (13), ({ requires: r3 } = core) (15)
    expect(bypassRes.diagnostics.filter((d) => d.code === "E6001").map((d) => d.range.start.line)).toEqual([
      7, 8, 9, 11, 12, 13, 15,
    ]);
    expect(bypassRes.diagnostics.filter((d) => d.code === "E6003").length).toBe(2);
    expect(bypassRes.diagnostics.filter((d) => d.code === "E6002").length).toBe(2);

    // 3. ASI preservation when stripping test(...) + no unused __triad_rt import + exact sourcemap stack line
    const asiFile = join(dir, "asi-sm.ts");
    writeFileSync(
      asiFile,
      [
        `import { requires, ensures, panic, test, type Test } from "@kw4r3n/triad-core";`, // 1
        `export const a = 1`, // 2
        `test("stripped", (t: Test) => {`, // 3
        `  t.traps("T006", () => { panic("only-in-test"); });`, // 4
        `});`, // 5
        `export const arr = [1, 2, 3].map((x) => x + 1);`, // 6
        `export function boom(x: number): number {`, // 7
        `  requires(x > 0);`, // 8
        `  ensures((r: number) => r > 0);`, // 9
        `  const s = decodeURIComponent("%");`, // 10
        `  return s.length + x;`, // 11
        `}`, // 12
      ].join("\n") + "\n",
    );
    const noRtFile = join(dir, "no-rt.ts");
    writeFileSync(
      noRtFile,
      `import { panic, test, type Test } from "@kw4r3n/triad-core";\nexport const v = 42;\ntest("only", (t: Test) => { t.traps("T006", () => { panic("x"); }); });\n`,
    );
    const session = createTsSession(dir);
    try {
      const opened = session.openForFiles([asiFile, noRtFile]);
      const emAsi = emitManagedJs(opened.hostsByFile.get(asiFile)!, asiFile, {
        includeTests: false,
        sourcemap: "inline",
      });
      const asiMjs = join(dir, "asi-sm.mjs");
      writeFileSync(asiMjs, emAsi.code, "utf8");
      const mod = (await import(pathToFileURL(asiMjs).href)) as { a: number; arr: number[] };
      expect(mod.a).toBe(1);
      expect(mod.arr).toEqual([2, 3, 4]);

      // Verify --enable-source-maps points to exact original line 10 after stripping test() and injecting contracts.
      const smRun = spawnSync(
        process.execPath,
        ["--enable-source-maps", "-e", `import(${JSON.stringify(pathToFileURL(asiMjs).href)}).then((m) => m.boom(1))`],
        { encoding: "utf8" },
      );
      expect(smRun.stderr).toContain(`${asiFile}:10:`);

      // Stripped test containing panic must not pull in __triad_rt in normal output.
      const emNoRt = emitManagedJs(opened.hostsByFile.get(noRtFile)!, noRtFile, {
        includeTests: false,
      });
      expect(emNoRt.code).not.toContain("__triad_rt");
    } finally {
      session.close();
    }

    // 4. for-in, for-await, super.method() in ensures, get accessor ensures
    const rtExtra = join(dir, "rt-extra.ts");
    writeFileSync(
      rtExtra,
      `
import { ensures, invariant, test, type Test } from "@kw4r3n/triad-core";

function forInInv(obj: Record<string, number>): number {
  let acc = 0;
  for (const k in obj) {
    invariant(acc >= 0);
    acc += obj[k] ?? 0;
  }
  return acc;
}

async function* gen(xs: readonly number[]): AsyncGenerator<number> {
  for (const x of xs) yield await Promise.resolve(x);
}

async function forAwaitInv(xs: readonly number[]): Promise<number> {
  let acc = 0;
  for await (const x of gen(xs)) {
    invariant(acc >= 0);
    acc += x;
  }
  return acc;
}

class Base {
  baseVal(): number { return 10; }
}
class Derived extends Base {
  constructor(private readonly n: number) { super(); }
  get val(): number {
    ensures((r: number) => r > 0);
    return this.n;
  }
  override baseVal(): number {
    ensures((r: number) => r >= super.baseVal());
    return super.baseVal() + this.n;
  }
}

test("for-in, for-await, super ensures, getter ensures", async (t: Test) => {
  t.eq(forInInv({ a: 1, b: 2 }), 3);
  t.traps("T010", () => { forInInv({ a: -1 }); });
  t.eq(await forAwaitInv([1, 2]), 3);
  await t.trapsAsync("T010", async () => { await forAwaitInv([1, -5]); });
  t.eq(new Derived(5).val, 5);
  t.traps("T005", () => { void new Derived(-1).val; });
  t.eq(new Derived(5).baseVal(), 15);
  t.traps("T005", () => { new Derived(-1).baseVal(); });
});
`,
    );
    const rtExtraRes = await runTestFile(rtExtra);
    expect(rtExtraRes.diagnostics).toEqual([]);
    expect(rtExtraRes.results).toEqual([
      { name: "for-in, for-await, super ensures, getter ensures", ok: true },
    ]);

    // 5. --all with `import type` and `export * from`
    const typesDep = join(dir, "types-dep.ts");
    const reexpDep = join(dir, "reexp-dep.ts");
    const midDep = join(dir, "mid-dep.ts");
    const allEntry = join(dir, "all-entry.ts");
    writeFileSync(
      typesDep,
      `import { test, type Test } from "@kw4r3n/triad-core";\nexport interface Foo { readonly x: number; }\ntest("from types-dep", (t: Test) => { t.ok(true); });\n`,
    );
    writeFileSync(
      reexpDep,
      `import { test, type Test } from "@kw4r3n/triad-core";\nexport const K = 7;\ntest("from reexp-dep", (t: Test) => { t.eq(K, 7); });\n`,
    );
    writeFileSync(midDep, `export * from "./reexp-dep.ts";\n`);
    writeFileSync(
      allEntry,
      `import type { Foo } from "./types-dep.ts";\nimport { K } from "./mid-dep.ts";\nimport { test, type Test } from "@kw4r3n/triad-core";\nexport function useFoo(f: Foo): number { return f.x + K; }\ntest("from entry", (t: Test) => { t.eq(useFoo({ x: 3 }), 10); });\n`,
    );
    const allRes = await runTestFile(allEntry, { all: true });
    expect(allRes.diagnostics).toEqual([]);
    expect(allRes.results.map((r) => r.name).sort()).toEqual([
      "from entry",
      "from reexp-dep",
      "from types-dep",
    ]);

    // 6. deepEq sparse arrays + Float64Array SameValueZero (-0/+0 and distinct NaN bit patterns)
    expect(deepEq(new Array(3), [1, 2, 3])).toBe(false);
    const sparseA: unknown[] = [];
    sparseA.length = 3;
    sparseA[0] = 1;
    sparseA[2] = 3;
    expect(deepEq(sparseA, [1, undefined, 3])).toBe(false);
    const sparseB: unknown[] = [];
    sparseB.length = 3;
    sparseB[0] = 1;
    sparseB[2] = 3;
    expect(deepEq(sparseA, sparseB)).toBe(true);
    expect(deepEq(new Float64Array([-0]), new Float64Array([+0]))).toBe(true);
    const nanBuf1 = new ArrayBuffer(8);
    const nanBuf2 = new ArrayBuffer(8);
    new DataView(nanBuf1).setFloat64(0, NaN, true);
    new DataView(nanBuf2).setFloat64(0, NaN, true);
    new DataView(nanBuf1).setUint8(0, 1);
    new DataView(nanBuf2).setUint8(0, 2);
    expect(Number.isNaN(new Float64Array(nanBuf1)[0])).toBe(true);
    expect(Number.isNaN(new Float64Array(nanBuf2)[0])).toBe(true);
    expect(deepEq(new Float64Array(nanBuf1), new Float64Array(nanBuf2))).toBe(true);
    expect(deepEq(nanBuf1, nanBuf2)).toBe(false);
  });

  test("regression #6: emitManagedJs renders deeply nested ExpressionStatement callbacks in linear time while preserving ASI guard", async () => {
    const dir = makeTempDir("triad-reg-6-");

    // 1. Deeply nested ExpressionStatement callbacks with a dirty inner node must render in O(d), not O(2^d).
    const depth = 26;
    const deepFile = join(dir, "deep-nested.ts");
    const open = Array.from({ length: depth }, () => "wrap(() => {").join("\n");
    const close = Array.from({ length: depth }, () => "});").join("\n");
    writeFileSync(
      deepFile,
      `import { panic } from "@kw4r3n/triad-core";
function wrap(fn: () => void): void { fn(); }
export function deepNested(trigger: boolean): number {
${open}
if (trigger) panic("deep-boom");
${close}
return 42;
}
`,
    );

    // 2. ASI guard still inserts leading `;` when a rewritten ExpressionStatement begins with `(`.
    //    Without `;`, `let out = a\n(out = ...)` would parse as `a(out = ...)` and throw TypeError.
    const asiFile = join(dir, "asi-guard.ts");
    writeFileSync(
      asiFile,
      `export function asiGuard(a: number): number {
  let out = a
  out += 2, out = out + 1
  return out
}
`,
    );
    const mutStubPath = join(dir, "mut-stub.mjs");
    writeFileSync(
      mutStubPath,
      `export const fn = () => {};
export const step = () => {};
export const hit = () => false;
export const add = (_id, a, b) => a + b;
export const lit = (_id, v) => v;
`,
    );

    const session = createTsSession(dir);
    try {
      const opened = session.openForFiles([deepFile, asiFile]);

      const t0 = performance.now();
      const emDeep = emitManagedJs(opened.hostsByFile.get(deepFile)!, deepFile, {
        includeTests: false,
        sourcemap: false,
      });
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs).toBeLessThan(5_000);

      const deepMjs = join(dir, "deep-nested.mjs");
      writeFileSync(deepMjs, emDeep.code, "utf8");
      const deepMod = (await import(pathToFileURL(deepMjs).href)) as {
        deepNested: (trigger: boolean) => number;
      };
      expect(deepMod.deepNested(false)).toBe(42);
      expect(() => deepMod.deepNested(true)).toThrow(/T006/);

      const asiHost = opened.hostsByFile.get(asiFile)!;
      const asiSf = asiHost.getSourceFile(asiFile)!;
      const asiFn = asiSf.statements[0]!;
      const emAsi = emitManagedJs(asiHost, asiFile, {
        includeTests: false,
        sourcemap: false,
        mutate: {
          runtimeSpecifier: pathToFileURL(mutStubPath).href,
          targets: new Map([[asiFn, { id: 1, name: "asiGuard", sourceName: "asiGuard" }]]),
          isSuppressed: (_f, _l, op) => op === "delete-stmt",
          mutants: [],
        },
      });
      expect(emAsi.code).not.toContain("a(out");

      const asiMjs = join(dir, "asi-guard.mjs");
      writeFileSync(asiMjs, emAsi.code, "utf8");
      const asiMod = (await import(pathToFileURL(asiMjs).href)) as {
        asiGuard: (a: number) => number;
      };
      expect(asiMod.asiGuard(3)).toBe(6);
    } finally {
      session.close();
    }
  });
});
