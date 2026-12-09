import { existsSync, mkdirSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import {
  Test,
  TestFailure,
  Trap,
  deepEq,
  test as triadTest,
  type Slice,
} from "@kw4r3n/triad-core";
import { capturing, clearTests, runTests } from "@kw4r3n/triad-core/internal";
import {
  checkFile,
  checkFilesWithStrict,
  createTsSession,
  ensurePrivateCacheDir,
  explainCode,
  lowerFileToIr,
  pruneCacheDir,
  queryFile,
  queryFiles,
  runTestFile,
} from "../src/index.ts";
import { REPO_ROOT, createTempDirFactory, runCli, safeRmSync, writeStrictConfig } from "./helpers.ts";

const CORE_ENTRY = resolve(REPO_ROOT, "packages/core/src/index.ts");
const makeTempDir = createTempDirFactory("triad-boost-reg-");

function writeStrictProject(dir: string): string {
  return writeStrictConfig(dir, {
    module: "ESNext",
    moduleResolution: "Bundler",
    paths: { "@kw4r3n/triad-core": [CORE_ENTRY] },
  });
}

describe("Phase 1 boost regressions", () => {
  test("optionT guards reject wrapOpt<null>, ternary/inferred-return invalid options, Result<Alloc>, and checkAssignCompat emits E4002", () => {
    const dir = makeTempDir();
    writeStrictProject(dir);
    const file = join(dir, "opt-guards.ts");
    writeFileSync(
      file,
      `
import {
  OwnedStruct,
  type Alloc,
  type OwnedStruct as OS,
  type Ref,
  type Result,
  type Vec,
  type i32,
  i32 as toI32,
} from "@kw4r3n/triad-core";

function wrapOpt<T>(x: T): T | undefined {
  "use rt";
  return x;
}

export function callWrapNull(): void {
  "use rt";
  const a = wrapOpt<null>(null);
  const b = wrapOpt<undefined>(undefined);
  void a;
  void b;
}

export function badTernaryRef(v: Ref<Vec<i32>>, flag: boolean): void {
  "use rt";
  const x = flag ? v : undefined;
  void x;
}

export function badInferredReturnRef(v: Ref<Vec<i32>>, flag: boolean) {
  "use rt";
  if (flag) return undefined;
  return v;
}

function makeRes<T>(x: T): Result<T, i32> {
  "use owned";
  return { kind: "ok", value: x };
}

export function callResAlloc(alloc: Alloc): void {
  "use owned";
  const r = makeRes(alloc);
  const w = wrapOpt(alloc);
  void r;
  void w;
}

export function optionNullRejected(a: i32 | null): boolean {
  "use rt";
  return a === null;
}

export function plainVsOwned(s: { readonly x: i32 }): OS<{ readonly x: i32 }> {
  "use owned";
  const o = OwnedStruct.create<{ readonly x: i32 }>({ x: toI32(1) });
  let dst: OS<{ readonly x: i32 }> = o;
  dst = s;
  return dst;
}
`,
    );
    const res = checkFile(file);
    const e4002s = res.diagnostics.filter((d) => d.code === "E4002");
    const e2003s = res.diagnostics.filter((d) => d.code === "E2003");
    // wrapOpt<null>, wrapOpt<undefined>, badTernaryRef, badInferredReturnRef, makeRes<Alloc>, dst = src (u32|undefined -> i32|undefined)
    expect(e4002s.length).toBeGreaterThanOrEqual(5);
    expect(e4002s.some((d) => d.message.includes("'null' is not allowed in strict/rt; use 'undefined'"))).toBe(true);
    expect(e4002s.some((d) => d.message.includes("Invalid option type"))).toBe(true);
    expect(e4002s.some((d) => d.message.includes("Cannot form option type"))).toBe(true);
    expect(e4002s.some((d) => d.message.includes("Cannot form option return type"))).toBe(true);
    expect(e4002s.some((d) => d.message.includes("Invalid Result type"))).toBe(true);
    expect(e4002s.some((d) => d.message.includes("Type mismatch in assignment"))).toBe(true);
    expect(e2003s).toEqual([]);
  });

  test("strict/rt generic default type args (pair<i32>) work in C+Wasm and unbound noop() emits E4002 without crashing", async () => {
    const dir = makeTempDir();
    writeStrictProject(dir);

    // 1. Unbound type parameter emits E4002 (never crashes with exit 70)
    const badFile = join(dir, "unbound-generic.ts");
    writeFileSync(
      badFile,
      `
import { type i32, i32 as toI32 } from "@kw4r3n/triad-core";

function noop<T>(): i32 {
  "use rt";
  return toI32(1);
}

export function caller(): i32 {
  "use rt";
  return noop();
}
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.some((d) => d.code === "E4002" && d.message.includes("Cannot infer"))).toBe(true);

    // 2. Default type parameters (including U = T and U = f32) compile and run identically on C and Wasm
    const okFile = join(dir, "default-generic.ts");
    writeFileSync(
      okFile,
      `
import {
  i32,
  f32,
  test,
  type Test,
  type f32 as F32,
  type i32 as I32,
} from "@kw4r3n/triad-core";

function pair<T, U = T>(a: T, b: U): { readonly first: T; readonly second: U } {
  "use rt";
  return { first: a, second: b };
}

function withFloatDefault<T, U = F32>(a: T, b: U): { readonly a: T; readonly b: U } {
  "use rt";
  return { a, b };
}

export function runDefaultStrict(): I32 {
  "use rt";
  const p = pair<I32>(10, 20);
  const q = withFloatDefault<I32>(5, 2.5);
  return i32(p.first + p.second + q.a + i32(q.b * 2));
}

test("generic defaults in strict and managed", (t: Test) => {
  t.eq(runDefaultStrict(), 40);
  const m = pair<I32>(i32(3), i32(4));
  t.eq(m.first + m.second, 7);
});
`,
    );
    const run = await runTestFile(okFile, { backend: "both" });
    expect(run.diagnostics).toEqual([]);
    expect(run.results.length).toBe(1);
    expect(run.results.every((r) => r.ok)).toBe(true);
  }, 30_000);

  test("do-while invariant catches T010 on entry, body-end, continue, and side-effectful cond/condPre in both C and Wasm", async () => {
    const dir = makeTempDir();
    writeStrictProject(dir);
    const file = join(dir, "do-while-inv.ts");
    writeFileSync(
      file,
      `
import {
  Vec,
  i32,
  invariant,
  test,
  type Alloc,
  type Test,
  type f32,
  type i32 as I32,
} from "@kw4r3n/triad-core";

// Side-effectful condition mutates x so invariant fails after cond before second body iteration.
export function condMutatesBeforeLoopBack(limit: I32): I32 {
  "use rt";
  let x: I32 = 0;
  do {
    invariant(x >= 0);
    x += 1;
  } while ((x -= 5) < limit);
  return x;
}

// condPre (temporary Vec.filled dropped in condition) + invariant check on entry / body-end / continue / cond mutation.
export function condPreInvariant(alloc: Alloc, mode: I32): I32 {
  "use owned";
  let x: I32 = mode === 0 ? -1 : 0;
  do {
    invariant(x >= 0);
    if (mode === 1) {
      x = -2;
      continue;
    }
    if (mode === 2) {
      x = -3;
    } else {
      x += 1;
    }
  } while (
    Vec.filled<f32>(alloc, 1, 1).length > 0 &&
    (mode === 3 ? (x -= 10) < 0 : x < 2)
  );
  return x;
}

test("do-while invariant C+Wasm parity", (t: Test) => {
  const alloc = t.alloc();
  // Normal completion with condPre
  t.eq(condPreInvariant(alloc, i32(4)), 2);
  // Entry violation with condPre
  t.traps("T010", () => {
    condPreInvariant(alloc, i32(0));
  });
  // Continue violation with condPre
  t.traps("T010", () => {
    condPreInvariant(alloc, i32(1));
  });
  // Body-end violation with condPre
  t.traps("T010", () => {
    condPreInvariant(alloc, i32(2));
  });
  // Condition mutates state violating invariant before looping back (condPre & plain)
  t.traps("T010", () => {
    condPreInvariant(alloc, i32(3));
  });
  t.traps("T010", () => {
    condMutatesBeforeLoopBack(i32(10));
  });
});
`,
    );
    const run = await runTestFile(file, { backend: "both" });
    expect(run.diagnostics).toEqual([]);
    expect(run.results.length).toBe(1);
    expect(run.results.every((r) => r.ok)).toBe(true);
  }, 30_000);

  test("@kw4r3n/triad-core: capturing/trapsAsync drain on throw, showVal/safeDetailVal null-proto & rich types, deepEq additions, runTests onAfterTest, eqSlice length cache", async () => {
    // 1. capturing() & trapsAsync() drain unhandled rejection even when f() throws, prioritizing non-Trap errors
    const bgErr = new Error("bg-non-trap");
    await expect(
      capturing(async () => {
        void Promise.reject(bgErr);
        throw new Trap("T004", "expected trap");
      }),
    ).rejects.toBe(bgErr);

    const t = new Test();
    await expect(
      t.trapsAsync("T004", async () => {
        void Promise.reject(bgErr);
        throw new Trap("T004", "expected trap");
      }),
    ).rejects.toBe(bgErr);

    // 2. showVal / safeDetailVal on Object.create(null) (including circular) and rich JS types
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { a: 1 });
    nullProto.self = nullProto;
    expect(() => t.eq(nullProto, Object.create(null))).toThrow(TestFailure);

    const samples: [unknown, unknown, string][] = [
      [new Map([["k", 1]]), new Map([["k", 2]]), "Map(1)"],
      [new Set([1]), new Set([2]), "Set(1)"],
      [new Error("e1"), new Error("e2"), 'Error("e1")'],
      [/abc/g, /abc/i, "/abc/g"],
      [new Uint8Array([1, 2]).buffer, new Uint8Array([1, 3]).buffer, "ArrayBuffer(2)"],
      [new DataView(new Uint8Array([1, 2]).buffer), new DataView(new Uint8Array([1, 3]).buffer), "DataView(2)"],
      [new Uint8Array([1, 2]), new Uint8Array([1, 3]), "Uint8Array(2)"],
      [Number.NaN, null, "NaN"],
      [Number.POSITIVE_INFINITY, 0, "Infinity"],
      [new Date(Number.NaN), new Date(0), "Invalid Date"],
    ];
    for (const [a, b, snippet] of samples) {
      let caught: unknown;
      try {
        t.eq(a, b);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(TestFailure);
      expect((caught as TestFailure).message).toContain(snippet);
      expect(() => JSON.stringify((caught as TestFailure).detail)).not.toThrow();
    }

    // 3. deepEq additions: DataView, SharedArrayBuffer, AggregateError, boxed primitives, WeakMap/WeakSet
    const dv1 = new DataView(new Uint8Array([9, 1, 2, 9]).buffer, 1, 2);
    const dv2 = new DataView(new Uint8Array([1, 2]).buffer);
    const dv3 = new DataView(new Uint8Array([1, 3]).buffer);
    expect(deepEq(dv1, dv2)).toBe(true);
    expect(deepEq(dv1, dv3)).toBe(false);

    const sab1 = new SharedArrayBuffer(2);
    const sab2 = new SharedArrayBuffer(2);
    new Uint8Array(sab1).set([4, 5]);
    new Uint8Array(sab2).set([4, 5]);
    expect(deepEq(sab1, sab2)).toBe(true);
    new Uint8Array(sab2)[1] = 6;
    expect(deepEq(sab1, sab2)).toBe(false);

    expect(deepEq(new AggregateError([new Error("a")], "m"), new AggregateError([new Error("a")], "m"))).toBe(true);
    expect(deepEq(new AggregateError([new Error("a")], "m"), new AggregateError([new Error("b")], "m"))).toBe(false);

    expect(deepEq(new Number(1), new Number(1))).toBe(true);
    expect(deepEq(new Number(1), new Number(2))).toBe(false);
    expect(deepEq(new Number(Number.NaN), new Number(Number.NaN))).toBe(true);
    expect(deepEq(new Boolean(true), new Boolean(false))).toBe(false);
    expect(deepEq(new String("a"), new String("b"))).toBe(false);

    const wm = new WeakMap();
    expect(deepEq(wm, wm)).toBe(true);
    expect(deepEq(wm, new WeakMap())).toBe(false);
    const ws = new WeakSet();
    expect(deepEq(ws, ws)).toBe(true);
    expect(deepEq(ws, new WeakSet())).toBe(false);

    // 4. eqSlice caches .length (only reads getter once per slice)
    let aLenReads = 0;
    let bLenReads = 0;
    const mkSlice = (vals: number[], bump: () => void): Slice<number> => ({
      get length() {
        bump();
        return vals.length;
      },
      get: (i) => vals[i]!,
      set: () => {},
      fill: () => {},
      copyFrom: () => {},
      borrowSlice: () => mkSlice([], () => {}),
      toBytes: () => Uint8Array.from(vals),
      copyFromBytes: () => {},
    });
    t.eqSlice(
      mkSlice([1, 2, 3], () => {
        aLenReads++;
      }),
      mkSlice([1, 2, 3], () => {
        bLenReads++;
      }),
    );
    expect(aLenReads).toBe(1);
    expect(bLenReads).toBe(1);

    // 5. runTests calls onAfterTest outside try/catch so throwing TestFailure/Trap in hook doesn't double-record
    clearTests();
    triadTest("hook-throw-test", (tt) => {
      tt.ok(true);
    });
    let calls = 0;
    await expect(
      runTests(undefined, () => {
        calls++;
        throw new Trap("T006", "hook trap");
      }),
    ).rejects.toBeInstanceOf(Trap);
    expect(calls).toBe(1);
    clearTests();
  });

  test("ts-host lifecycle: host caching, startupMs once, invalidated host throws, deleted tsconfig non-poisoning, symlinks, and checkFilesWithStrict hides closed hosts", () => {
    const dir = makeTempDir();
    const realDir = join(dir, "real");
    mkdirSync(realDir);
    const cfg = writeStrictProject(realDir);
    const fileA = join(realDir, "a.ts");
    writeFileSync(fileA, "export const x: number = 1;\n");

    // 1. checkFilesWithStrict without external session returns empty hostsByFile
    const own = checkFilesWithStrict([fileA]);
    expect(own.diagnostics).toEqual([]);
    expect(own.hostsByFile.size).toBe(0);

    // 2. Symlink to realDir does not open duplicate project; same snapshot reuses TsProjectHost instance & startupMs=0 on follow-up
    const symDir = join(dir, "sym");
    symlinkSync(realDir, symDir, process.platform === "win32" ? "junction" : undefined);
    const symFileA = join(symDir, "a.ts");

    const session = createTsSession(realDir);
    try {
      const o1 = session.openForFiles([fileA]);
      const h1 = o1.hostsByFile.get(fileA)!;
      expect(h1).toBeDefined();

      const o2 = session.openForFiles([symFileA]);
      const h2 = o2.hostsByFile.get(symFileA)!;
      expect(h2).toBe(h1);
      expect(h2.timings.startupMs).toBe(0);
      expect(h2.timings.snapshotMs).toBe(0);

      // 3. Invalidating a deleted tsconfig closes the project without poisoning session & invalidates old host
      unlinkSync(cfg);
      session.invalidateFiles([cfg]);
      expect(() => h1.getSourceFile(fileA)).toThrow(/invalidated/i);

      // Subsequent openForFiles falls back cleanly to a virtual project
      const o3 = session.openForFiles([fileA]);
      const h3 = o3.hostsByFile.get(fileA)!;
      expect(h3.getSemanticDiagnostics(fileA).diags).toEqual([]);

      // Deleting the virtual file and invalidating cleans it out of virtual project cleanly
      unlinkSync(fileA);
      session.invalidateFiles([fileA]);
      expect(() => h3.getSourceFile(fileA)).toThrow(/invalidated/i);

      const fileB = join(realDir, "b.ts");
      writeFileSync(fileB, "export const y: number = 2;\n");
      const o4 = session.openForFiles([fileB]);
      const h4 = o4.hostsByFile.get(fileB)!;
      expect(h4.getSemanticDiagnostics(fileB).diags).toEqual([]);

      session.close();
      expect(() => h4.getSourceFile(fileB)).toThrow(/invalidated/i);
    } finally {
      session.close();
    }
  });
});

describe("Phase 2 boost regressions", () => {
  test("pruneCacheDir enforces maxEntries cap by oldest mtimeMs while preserving keepName", () => {
    const dir = makeTempDir();
    const cacheDir = ensurePrivateCacheDir(join(dir, "cap-cache"));
    const keep = join(cacheDir, "keep.node");
    const f1 = join(cacheDir, "a-oldest.node");
    const f2 = join(cacheDir, "b-mid.node");
    const f3 = join(cacheDir, "c-newest.node");
    for (const p of [keep, f1, f2, f3]) writeFileSync(p, "x");
    const now = Date.now();
    // All entries are fresh (< maxAgeMs), with distinct mtimes; keep is oldest but must survive.
    utimesSync(keep, new Date(now - 60_000), new Date(now - 60_000));
    utimesSync(f1, new Date(now - 30_000), new Date(now - 30_000));
    utimesSync(f2, new Date(now - 20_000), new Date(now - 20_000));
    utimesSync(f3, new Date(now - 10_000), new Date(now - 10_000));

    pruneCacheDir(cacheDir, "keep.node", { maxEntries: 2, maxAgeMs: 7 * 864e5 });
    expect(existsSync(keep)).toBe(true);
    expect(existsSync(f3)).toBe(true);
    expect(existsSync(f1)).toBe(false);
    expect(existsSync(f2)).toBe(false);
  });

  test("lowerFileToIr propagates on-demand external file diagnostics, query deduplicates merged interfaces/enums & exposes method.static, and CLI ignores --json after --", async () => {
    const dir = makeTempDir();
    writeStrictProject(dir);

    // 1. lowerFileToIr propagates diagnostics from imported broken strict dependency
    const badDep = join(dir, "bad-dep.ts");
    const mainFile = join(dir, "main.ts");
    writeFileSync(
      badDep,
      `import { type i32 } from "@kw4r3n/triad-core";
export function broken(x: i32): i32 {
  "use rt";
  var y: i32 = x;
  return y;
}
`,
    );
    writeFileSync(
      mainFile,
      `import { type i32 } from "@kw4r3n/triad-core";
import { broken } from "./bad-dep.ts";
export function callBroken(x: i32): i32 {
  "use rt";
  return broken(x);
}
`,
    );
    const irRes = lowerFileToIr(mainFile);
    expect(irRes.ir).toBeUndefined();
    expect(irRes.diagnostics.some((d) => d.code === "E1001" && d.file === badDep)).toBe(true);

    // 2. queryFiles([]) fast-paths cleanly; merged interface members & merged enums deduplicate; static method tagged
    expect(queryFiles([])).toEqual({ results: [], diagnostics: [] });
    const qFile = join(dir, "merged.ts");
    writeFileSync(
      qFile,
      `export interface Merged { a: number; m(): void; }
export interface Merged { a: number; b: string; m(): void; }
export enum Color { Red = 1 }
export enum Color { Blue = 2 }
export class Widget {
  static create(): number { return 1; }
  run(): number { return 2; }
}
`,
    );
    const qRes = queryFile(qFile);
    expect(qRes.diagnostics).toEqual([]);
    const iface = qRes.symbols.find((s) => s.kind === "interface" && s.name === "Merged");
    expect(iface?.fields?.map((f) => f.name)).toEqual(["a", "b"]);
    expect(iface?.methods?.map((m) => m.name)).toEqual(["m"]);
    expect(qRes.symbols.filter((s) => s.kind === "enum" && s.name === "Color")).toHaveLength(1);
    const staticM = qRes.symbols.find((s) => s.kind === "method" && s.name === "Widget.create");
    const instM = qRes.symbols.find((s) => s.kind === "method" && s.name === "Widget.run");
    expect(staticM?.static).toBe(true);
    expect(instM?.static).toBe(false);

    // 3. CLI does not turn on JSON error mode when --json appears after --
    const cliRes = await runCli(["check", "--", "--json"]);
    expect(cliRes.code).toBe(2);
    expect(cliRes.stderr).toContain("no such file");
    expect(() => JSON.parse(cliRes.stderr.trim())).toThrow();
  });
});

describe("Phase 3 boost regressions", () => {
  test("non-declaring destructuring on OwnedStruct/borrows emits E3003/E3004 while const destructuring of non-owned fields remains allowed", () => {
    const dir = makeTempDir();
    writeStrictProject(dir);
    const file = join(dir, "destruct-own.ts");
    writeFileSync(
      file,
      `import { OwnedStruct, Vec, type Alloc, type Mut, type Ref, type i32 } from "@kw4r3n/triad-core";

function makeSt(alloc: Alloc): OwnedStruct<{ count: i32; items: Vec<i32> }> {
  "use owned";
  return OwnedStruct.create({ count: 1, items: Vec.filled<i32>(alloc, 2, 0) });
}

export function checkDestructRules(
  alloc: Alloc,
  rSt: Ref<OwnedStruct<{ count: i32; items: Vec<i32> }>>,
  mSt: Mut<OwnedStruct<{ count: i32; items: Vec<i32> }>>,
): number {
  using st = makeSt(alloc);
  // Declaration destructuring of Copy field stays allowed:
  const { count } = st;
  // Non-declaring destructuring assignment on OwnedStruct / Ref / Mut is disallowed uniformly:
  let c1: i32 = 0 as i32;
  ({ count: c1 } = st);
  let c2: i32 = 0 as i32;
  ({ count: c2 } = rSt);
  let c3: i32 = 0 as i32;
  ({ count: c3 } = mSt);
  return count + c1 + c2 + c3;
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(res.diagnostics.filter((d) => d.code === "E3003")).toHaveLength(1);
    expect(res.diagnostics.filter((d) => d.code === "E3004")).toHaveLength(2);
  });

  test("review regressions: capturing fatal priority, Ref/E3007 destructuring targets, nested managed generic defaults, unbound param masking, ts-host deep symlink/re-promote/predicate invalidation, and E6002 resource kind", async () => {
    // 1. @kw4r3n/triad-core: runTests must not swallow fatal TypeError when a background TestFailure rejects,
    //    and capturing() prioritizes direct non-Trap throws over subsequent background rejections.
    clearTests();
    const realCrash = new TypeError("fatal-test-crash");
    triadTest("fatal-vs-bg-failure", async () => {
      void Promise.reject(new TestFailure("bg-assertion"));
      throw realCrash;
    });
    await expect(runTests()).rejects.toBe(realCrash);
    clearTests();

    const directErr = new TypeError("direct-non-trap");
    const bgErr = new RangeError("bg-non-trap");
    await expect(
      capturing(async () => {
        void Promise.reject(bgErr);
        throw directErr;
      }),
    ).rejects.toBe(directErr);

    // 2. managed-ownership: non-declaring destructuring targets check E3006 on Ref borrows and E3007 on owned defaults.
    const dir = makeTempDir();
    writeStrictProject(dir);
    const destructFile = join(dir, "destruct-targets.ts");
    writeFileSync(
      destructFile,
      `import { OwnedStruct, Vec, i32, type Alloc, type Ref, type i32 as I32 } from "@kw4r3n/triad-core";
function makeVec(alloc: Alloc): Vec<I32> { "use owned"; return Vec.filled<I32>(alloc, 2, 0); }
export function mutateRefViaDestruct(s: Ref<OwnedStruct<{ count: I32 }>>): void {
  const src = { count: i32(42) };
  ({ count: s.count } = src);
  [s.count] = [i32(99)];
}
export function storeOwnedViaDestructDefault(alloc: Alloc): void {
  const box: { v: unknown } = { v: 0 };
  ({ a: box.v = makeVec(alloc) } = { a: undefined });
  void box;
}
`,
    );
    const destructRes = checkFile(destructFile);
    expect(destructRes.diagnostics.filter((d) => d.code === "E3006")).toHaveLength(2);
    expect(destructRes.diagnostics.filter((d) => d.code === "E3007")).toHaveLength(1);

    // 3. strict-calls: unbound generic param masked from outer type alias (no spurious secondary E4002).
    const maskFile = join(dir, "unbound-mask.ts");
    writeFileSync(
      maskFile,
      `import { type Vec, type i32, i32 as toI32 } from "@kw4r3n/triad-core";
type A = i32;
function bad<A, B = Vec<A>>(): i32 { "use rt"; return toI32(1); }
export function callBad(): i32 { "use rt"; return bad(); }
export const keepA: A = toI32(0);
`,
    );
    const maskRes = checkFile(maskFile);
    const maskE4002 = maskRes.diagnostics.filter((d) => d.code === "E4002");
    expect(maskE4002).toHaveLength(1);
    expect(maskE4002[0]!.message).toContain("Cannot infer");

    // 4. strict-check: nested managed generic calls with omitted default type params run cleanly on C + Wasm.
    const nestedFile = join(dir, "nested-managed-defaults.ts");
    writeFileSync(
      nestedFile,
      `import { f32, i32, test, type Test, type f32 as F32, type i32 as I32 } from "@kw4r3n/triad-core";
function id<T>(x: T): T { "use rt"; return x; }
function withFloatDefault<T, U = F32>(a: T, b: U): { readonly a: T; readonly b: U } {
  "use rt";
  return { a, b };
}
function makeOpt<T, U = T>(): { readonly a: T | undefined; readonly b: U | undefined } {
  "use rt";
  return { a: undefined, b: undefined };
}
test("nested managed calls with default type args", (t: Test) => {
  t.eq(id(withFloatDefault<I32>(i32(5), f32(2.5))), { a: 5, b: 2.5 });
  t.eq(id(makeOpt<I32>()), { a: undefined, b: undefined });
  const m = makeOpt<I32>();
  t.eq(id(m), { a: undefined, b: undefined });
});
`,
    );
    const nestedRun = await runTestFile(nestedFile, { backend: "both" });
    expect(nestedRun.diagnostics).toEqual([]);
    expect(nestedRun.results).toEqual([{ name: "nested managed calls with default type args", ok: true }]);

    // 5. ts-host: virtual -> real -> delete -> virtual -> re-promote cycle, deep deleted symlink canonicalization,
    //    and makeCachedTypePredicate invalidation guard.
    const lifeDir = join(dir, "ts-life");
    mkdirSync(lifeDir);
    const realSub = join(lifeDir, "real-sub");
    mkdirSync(realSub);
    const symSub = join(lifeDir, "sym-sub");
    symlinkSync(realSub, symSub, process.platform === "win32" ? "junction" : undefined);
    const deepDir = join(realSub, "deep");
    mkdirSync(deepDir);
    const deepFile = join(deepDir, "x.ts");
    const symDeepFile = join(symSub, "deep", "x.ts");
    writeFileSync(deepFile, "export const v: number = 1;\n");
    const sess = createTsSession(lifeDir);
    try {
      const o1 = sess.openForFiles([symDeepFile]);
      const h1 = o1.hostsByFile.get(symDeepFile)!;
      const pred = h1.makeCachedTypePredicate(() => true);
      const sf1 = h1.getSourceFile(symDeepFile)!;
      const firstStmtType = h1.getTypeAtLocation(sf1.statements[0]!)!;
      expect(pred(firstStmtType)).toBe(true);

      // Promote to real tsconfig, then delete, fall back to virtual, re-create, re-promote:
      const cfg = writeStrictProject(deepDir);
      const o2 = sess.openForFiles([deepFile]);
      expect(o2.hostsByFile.get(deepFile)!.getSemanticDiagnostics(deepFile).diags).toEqual([]);
      expect(() => h1.makeCachedTypePredicate(() => true)).toThrow(/invalidated/i);
      expect(() => pred(firstStmtType)).toThrow(/invalidated/i);

      unlinkSync(cfg);
      sess.invalidateFiles([cfg]);
      const o3 = sess.openForFiles([deepFile]);
      expect(o3.hostsByFile.get(deepFile)!.getSemanticDiagnostics(deepFile).diags).toEqual([]);

      writeStrictProject(deepDir);
      sess.invalidateFiles([cfg]);
      const o4 = sess.openForFiles([deepFile]);
      expect(o4.hostsByFile.get(deepFile)!.getSemanticDiagnostics(deepFile).diags).toEqual([]);

      // Delete entire nested dir under symlink & invalidate via symlink path:
      safeRmSync(deepDir);
      sess.invalidateFiles([cfg, symDeepFile]);
      const sibling = join(realSub, "sibling.ts");
      writeFileSync(sibling, "export const z: number = 3;\n");
      const o5 = sess.openForFiles([sibling]);
      expect(o5.hostsByFile.get(sibling)!.getSemanticDiagnostics(sibling).diags).toEqual([]);
    } finally {
      sess.close();
    }

    // 6. explain.ts documents E6002 kind: "resource"
    expect(explainCode("E6002")?.kinds?.resource).toContain("using");
  }, 30_000);
});
