import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import * as triadCore from "@kw4r3n/triad-core";
import { shrinkRaw } from "@kw4r3n/triad-core/internal";
import {
  DISPOSE_IF_OWNED_SYMBOL,
  LIVE_ALLOCS_SYMBOL,
  LIVE_MANAGED_HANDLES_SYMBOL,
  MATERIALIZE_NATIVE_SYMBOL,
  SET_ALLOC_BUDGET_SYMBOL,
  SyntaxKind,
  buildAndLoadNativeAddon,
  buildWasmBinary,
  checkFile,
  createTsSession,
  emitNodeAddonC,
  emitWasmBundle,
  explainCode,
  loadWasmModule,
  lowerFileToIr,
  resolveGenDescFromTypeNode,
  runTestFile,
  type IrModule,
  type ts,
} from "../src/index.ts";
import { numT, recordT, vecT } from "../src/strict-types.ts";

const ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeTsConfig(dir: string, files: readonly string[]): string {
  const cfgPath = join(dir, "tsconfig.json");
  writeFileSync(
    cfgPath,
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
        paths: {
          "@kw4r3n/triad-core": [join(ROOT, "packages/core/src/index.ts")],
        },
      },
      include: files.map((f) => `./${f}`),
    }),
    "utf8",
  );
  return cfgPath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch (e) {
      // Loaded .node DLLs remain locked in-process on Windows until exit.
      if (process.platform !== "win32") throw e;
    }
  }
});

describe("Stage 4 Slice 4A: t.forAll, gendesc.ts, and C/Wasm native materializer", () => {
  test("1. unmodified tsc --noEmit zero errors, no free forAll/fuzzContracts, and explainCode('E6004')", () => {
    // Public API guard: D1 forbids free functions `forAll` and `fuzzContracts` on `@kw4r3n/triad-core`.
    expect("forAll" in triadCore).toBe(false);
    expect("fuzzContracts" in triadCore).toBe(false);

    const exp = explainCode("E6004");
    expect(exp).toBeDefined();
    expect(exp!.code).toBe("E6004");
    expect(exp!.kinds?.["not-generatable"]).toBeDefined();
    expect(exp!.kinds?.["async"]).toBeDefined();
    expect(exp!.kinds?.["unannotated-param"]).toBeDefined();

    const dir = makeTempDir("triad-4a-tsc-");
    const okFile = join(dir, "ok.ts");
    writeFileSync(
      okFile,
      `import {
  requires,
  test,
  type ForAllOptions,
  type Mut,
  type OwnedStruct,
  type Ref,
  type Result,
  type Slice,
  type Test,
  type Vec,
  type f32,
  type f64,
  type i8,
  type i16,
  type i32,
  type i64,
  type u8,
  type u16,
  type u32,
  type u64,
  type usize,
} from "@kw4r3n/triad-core";

type OptRec = { readonly a: i32; readonly b?: string; readonly c?: i32 | undefined };
type Tag = { readonly kind: "a"; readonly x: i32 } | { readonly kind: "b"; readonly y: string };
type Box = OwnedStruct<{ readonly id: u16; count: i32; buf: Vec<i32> }>;

test("tsc clean forAll surface", (t: Test) => {
  const opts: ForAllOptions = { runs: 10, seed: 42, maxRejections: 50 };
  t.forAll((x: i32) => x === x);
  t.forAll((x: i32) => {
    requires(x >= 0);
    t.ok(x >= 0);
  }, opts);
  t.forAll(
    (
      a: i8,
      b: i16,
      c: u8,
      d: u16,
      e: u32,
      f: usize,
      g: i64,
      h: u64,
      j: f32,
      k: f64,
    ) => {
      t.ok(typeof a === "number" && typeof b === "number" && typeof c === "number");
      t.ok(typeof d === "number" && typeof e === "number" && typeof f === "number");
      t.ok(typeof g === "bigint" && typeof h === "bigint");
      t.ok(typeof j === "number" && typeof k === "number");
    },
  );
  t.forAll(
    (
      r: OptRec,
      tag: Tag,
      res: Result<i32, string>,
      tup: readonly [i32, boolean],
      arr: ReadonlyArray<string>,
      s: Set<i32>,
      m: Map<string, i32>,
      u: i32 | undefined,
      n: i32 | null,
      lit: "x" | "y",
    ) => {
      t.ok(r.a === r.a && (tag.kind === "a" || tag.kind === "b"));
      t.ok(res.kind === "ok" || res.kind === "err");
      t.ok(tup.length === 2 && arr.length >= 0 && s.size >= 0 && m.size >= 0);
      t.ok(u === undefined || typeof u === "number");
      t.ok(n === null || typeof n === "number");
      t.ok(lit === "x" || lit === "y");
    },
  );
  t.forAll((v: Vec<i32>, sl: Ref<Slice<i32>>, msl: Mut<Slice<i32>>, box: Mut<Box>) => {
    t.ok(v.length >= 0 && sl.length >= 0 && msl.length >= 0 && box.id >= 0);
  });
});
`,
      "utf8",
    );
    const cfgOk = writeTsConfig(dir, ["ok.ts"]);
    expect(() =>
      execFileSync(
        process.execPath,
        [join(ROOT, "node_modules/typescript/bin/tsc"), "-p", cfgOk, "--noEmit"],
        {
          stdio: "pipe",
        },
      ),
    ).not.toThrow();

    const chk = checkFile(okFile, { tsconfigPath: cfgOk });
    expect(chk.diagnostics).toEqual([]);

    // Outside test(...), `t.forAll` fails standard tsc because there is no ambient `t: Test` or free `forAll`.
    const badOutside = join(dir, "outside.ts");
    writeFileSync(
      badOutside,
      `import { type i32 } from "@kw4r3n/triad-core";
t.forAll((x: i32) => x === x);
`,
      "utf8",
    );
    const cfgBad = writeTsConfig(dir, ["outside.ts"]);
    expect(() =>
      execFileSync(
        process.execPath,
        [join(ROOT, "node_modules/typescript/bin/tsc"), "-p", cfgBad, "--noEmit"],
        {
          stdio: "pipe",
        },
      ),
    ).toThrow();
  });

  test("2. E6004 diagnostics for invalid t.forAll calls and zero false positives on custom .forAll", () => {
    const dir = makeTempDir("triad-4a-e6004-");
    const diagFile = join(dir, "diags.ts");
    writeFileSync(
      diagFile,
      `import {
  requires,
  test,
  type Alloc,
  type Arena,
  type Pool,
  type Slice,
  type Test,
  type i32,
} from "@kw4r3n/triad-core";

type Tree = { readonly val: i32; readonly next?: Tree };
type Wrap<T> = { readonly v: T };
type Cycle = Wrap<Cycle>;
class Foo {
  readonly x: i32 = 1;
}
function namedPred(x: i32): boolean {
  return x === x;
}
function helperWithContract(t: Test): void {
  requires(Boolean(t.forAll((x: i32) => x === x)));
}

test("all E6004 violation kinds", (t: Test) => {
  // Non-inline fn
  t.forAll(namedPred);
  // Async predicate
  t.forAll(async (x: i32) => {
    t.ok(x === x);
  });
  // Generator predicate
  t.forAll(function* (x: i32) {
    yield x;
  });
  // Generic predicate
  t.forAll(<T>(x: T) => x === x);
  // Zero params
  t.forAll(() => true);
  // Unannotated param
  t.forAll((x) => x === x);
  // Rest / default params
  t.forAll((...xs: i32[]) => xs.length >= 0);
  t.forAll((x: i32 = 1) => x === x);
  // Invalid arity
  t.forAll();
  const extraOpts = [{ runs: 5 }] as const;
  t.forAll((x: i32) => x === x, ...extraOpts);
  // Non-generatable types
  t.forAll((b: Uint8Array) => b.length >= 0);
  t.forAll((p: Pool<i32>) => p.length >= 0);
  t.forAll((a: Arena) => a.capacity >= 0);
  t.forAll((al: Alloc) => al.__triadAlloc);
  t.forAll((bi: bigint) => bi === bi);
  t.forAll((s: Slice<i32>) => s.length >= 0);
  t.forAll((tr: Tree) => tr.val === tr.val);
  t.forAll((cy: Cycle) => cy.v === cy.v);
  t.forAll((f: (x: i32) => i32) => f(0) === f(0));
  t.forAll((c: Foo) => c.x === 1);
  // First-class value ref / bracket access / destructuring
  const refForAll = t.forAll;
  t.ok(typeof refForAll === "function");
  const { forAll: destructForAll } = t;
  t.ok(typeof destructForAll === "function");
  t["forAll"]((x: i32) => x === x);
  // Custom object with .forAll must NOT trigger E6004
  const custom = {
    forAll(fn: () => void): void {
      fn();
    },
  };
  custom.forAll(() => {
    t.ok(true);
  });
});

export { helperWithContract };
`,
      "utf8",
    );
    const cfg = writeTsConfig(dir, ["diags.ts"]);
    const chk = checkFile(diagFile, { tsconfigPath: cfg });
    const e6004 = chk.diagnostics.filter((d) => d.code === "E6004");
    const kinds = e6004.map((d) => d.data?.kind);
    expect(kinds).toContain("not-inline-fn");
    expect(kinds).toContain("async");
    expect(kinds).toContain("generator");
    expect(kinds).toContain("generic");
    expect(kinds).toContain("no-params");
    expect(kinds).toContain("unannotated-param");
    expect(kinds).toContain("unsupported-param");
    expect(kinds).toContain("arity");
    expect(kinds.filter((k) => k === "not-generatable").length).toBeGreaterThanOrEqual(10);
    expect(kinds.filter((k) => k === "not-inline-fn").length).toBeGreaterThanOrEqual(4);
    // Contract call produces E6002.
    expect(chk.diagnostics.some((d) => d.code === "E6002" && d.data?.kind === "forAll-in-contract")).toBe(
      true,
    );
    // Custom .forAll must produce zero diagnostics on its line.
    const customLine = chk.diagnostics.filter((d) => d.message.includes("custom"));
    expect(customLine).toEqual([]);
  });

  test("3. options (runs/seed/maxRejections), leading requires rejection/exhaustion/shrinking, and callee T004", async () => {
    const dir = makeTempDir("triad-4a-opts-");
    const entry = join(dir, "opts.ts");
    writeFileSync(
      entry,
      `import { requires, test, type Test, type i32 } from "@kw4r3n/triad-core";

function calleePositive(x: i32): i32 {
  "use owned";
  requires(x > 0);
  return x;
}

test("runs count and seed determinism", (t: Test) => {
  let count: i32 = 0;
  t.forAll(
    (x: i32) => {
      count += 1;
      t.ok(x === x);
    },
    { runs: 17, seed: 12345 },
  );
  t.eq(count, 17);

  let zeroCount: i32 = 0;
  t.forAll(
    (_x: i32) => {
      zeroCount += 1;
    },
    { runs: 0 },
  );
  t.eq(zeroCount, 0);

  const seqA: i32[] = [];
  const seqB: i32[] = [];
  const seqC: i32[] = [];
  t.forAll(
    (x: i32) => {
      seqA.push(x);
    },
    { runs: 25, seed: 777 },
  );
  t.forAll(
    (x: i32) => {
      seqB.push(x);
    },
    { runs: 25, seed: 777 },
  );
  t.forAll(
    (x: i32) => {
      seqC.push(x);
    },
    { runs: 25, seed: 888 },
  );
  t.eq(seqA, seqB);
  t.ok(JSON.stringify(seqA) !== JSON.stringify(seqC));
});

test("invalid options trap T003", (t: Test) => {
  t.traps("T003", () => {
    t.forAll((x: i32) => x === x, { runs: -1 });
  });
  t.traps("T003", () => {
    t.forAll((x: i32) => x === x, { maxRejections: 1.5 });
  });
  t.traps("T003", () => {
    t.forAll((x: i32) => x === x, { seed: Number.NaN });
  });
});

test("size advances across requires rejections so min length succeeds", (t: Test) => {
  t.forAll((xs: Array<i32>) => {
    requires(xs.length >= 3);
    t.ok(xs.length >= 3);
  });
});

test("shrinking respects leading requires for arrow and function expressions", (t: Test) => {
  t.forAll((x: i32): boolean => {
    requires(x > 0);
    return x < 10;
  });
});

test("fn-expr with requires shrinks to 10", (t: Test) => {
  t.forAll(function (x: i32): void {
    requires(x >= 5);
    t.ok(x < 10);
  });
});

test("custom maxRejections exhaustion", (t: Test) => {
  t.forAll(
    (x: i32) => {
      requires(x !== x);
      t.ok(true);
    },
    { maxRejections: 25 },
  );
});

test("default maxRejections exhaustion at 1000", (t: Test) => {
  t.forAll((x: i32) => {
    requires(x !== x);
    t.ok(true);
  });
});

test("callee T004 inside requires fails as counterexample (not skipped)", (t: Test) => {
  t.forAll((x: i32) => {
    requires(calleePositive(x) > 0);
    t.ok(x > 0);
  });
});
`,
      "utf8",
    );
    const cfg = writeTsConfig(dir, ["opts.ts"]);
    const res = await runTestFile(entry, { backend: "both", tsconfigPath: cfg });
    expect(res.diagnostics).toEqual([]);
    expect(res.results.map((r) => [r.name, r.ok])).toEqual([
      ["runs count and seed determinism", true],
      ["invalid options trap T003", true],
      ["size advances across requires rejections so min length succeeds", true],
      ["shrinking respects leading requires for arrow and function expressions", false],
      ["fn-expr with requires shrinks to 10", false],
      ["custom maxRejections exhaustion", false],
      ["default maxRejections exhaustion at 1000", false],
      ["callee T004 inside requires fails as counterexample (not skipped)", false],
    ]);
    expect(res.results[3]!.failure).toContain("[10]");
    expect(res.results[4]!.failure).toContain("[10]");
    expect(res.results[5]!.failure).toContain("25 precondition rejections");
    expect(res.results[6]!.failure).toContain("1000 precondition rejections");
    expect(res.results[7]!.failure).toContain("T004");
    expect(res.results[7]!.failure).toContain("[0]");
  }, 60_000);

  test("4. shrinking across primitives, i64/u64, -0, null/undefined, optional ? properties, Result, tagged unions, tuples, Array/Set/Map", async () => {
    const dir = makeTempDir("triad-4a-managed-types-");
    const entry = join(dir, "managed_types.ts");
    writeFileSync(
      entry,
      `import {
  test,
  type Result,
  type Test,
  type f32,
  type f64,
  type i8,
  type i16,
  type i32,
  type i64,
  type u8,
  type u16,
  type u32,
  type u64,
  type usize,
} from "@kw4r3n/triad-core";

type OptRec = { readonly a: i32; readonly b?: string };
type OptUndefRec = { readonly a: i32; readonly b?: i32 | undefined };
type Shape =
  | { readonly kind: "dot"; readonly x: i32 }
  | { readonly kind: "label"; readonly text: string };

test("strict numeric width & exactOptionalPropertyTypes invariants hold", (t: Test) => {
  t.forAll(
    (a: i8, b: i16, c: u8, d: u16, e: u32, f: usize, g: i64, h: u64, fl: f32) => {
      t.ok(Number.isInteger(a) && a >= -128 && a <= 127);
      t.ok(Number.isInteger(b) && b >= -32768 && b <= 32767);
      t.ok(Number.isInteger(c) && c >= 0 && c <= 255);
      t.ok(Number.isInteger(d) && d >= 0 && d <= 65535);
      t.ok(Number.isInteger(e) && e >= 0 && e <= 4294967295);
      t.ok(Number.isInteger(f) && f >= 0 && f <= 4294967295);
      t.ok(g >= -(1n << 63n) && g <= (1n << 63n) - 1n);
      t.ok(h >= 0n && h <= (1n << 64n) - 1n);
      t.ok(Object.is(Math.fround(fl), fl));
    },
    { runs: 120 },
  );

  let sawOmitted = false;
  let sawPresent = false;
  t.forAll(
    (r: OptRec) => {
      if (Object.hasOwn(r, "b")) {
        sawPresent = true;
        // Under exactOptionalPropertyTypes, 'b?: string' must NEVER be present with undefined.
        t.ok(typeof r.b === "string");
      } else {
        sawOmitted = true;
      }
    },
    { runs: 100 },
  );
  t.ok(sawOmitted && sawPresent);

  let sawU_Omitted = false;
  let sawU_Undef = false;
  let sawU_Num = false;
  t.forAll(
    (r: OptUndefRec) => {
      if (!Object.hasOwn(r, "b")) sawU_Omitted = true;
      else if (r.b === undefined) sawU_Undef = true;
      else sawU_Num = true;
    },
    { runs: 150 },
  );
  t.ok(sawU_Omitted && sawU_Undef && sawU_Num);
});

test("shrink i32 to 0", (t: Test) => {
  t.forAll((x: i32): boolean => x < 0 || x > 100);
});

test("shrink i64 to 5", (t: Test) => {
  t.forAll((x: i64): boolean => x < 5n);
});

test("shrink u64 to 3", (t: Test) => {
  t.forAll((x: u64): boolean => x < 3n);
});

test("shrink -0 formats distinctively", (t: Test) => {
  t.forAll((x: f64): boolean => {
    if (x === 0) return 1 / x > 0;
    return true;
  });
});

test("shrink T | undefined to undefined", (t: Test) => {
  t.forAll((x: i32 | undefined): boolean => x !== undefined);
});

test("shrink T | null to null", (t: Test) => {
  t.forAll((x: i32 | null): boolean => x !== null);
});

test("shrink optional ? record omits unused optional field", (t: Test) => {
  t.forAll((r: OptRec): boolean => r.a < 5);
});

test("shrink optional ? record preserves needed optional field", (t: Test) => {
  t.forAll((r: OptRec): boolean => {
    if (r.b !== undefined && Array.from(r.b).length >= 2) return false;
    return true;
  });
});

test("shrink Result err branch", (t: Test) => {
  t.forAll((r: Result<i32, string>): boolean => {
    if (r.kind === "err" && Array.from(r.error).length >= 2) return false;
    return true;
  });
});

test("shrink tagged union", (t: Test) => {
  t.forAll((s: Shape): boolean => {
    if (s.kind === "label" && Array.from(s.text).length >= 2) return false;
    return true;
  });
});

test("shrink string literal union", (t: Test) => {
  t.forAll((c: "red" | "green" | "blue"): boolean => c === "blue");
});

test("shrink Array / Set / Map / Tuple", (t: Test) => {
  t.forAll((xs: ReadonlyArray<i32>): boolean => xs.length < 3);
});

test("shrink Set size", (t: Test) => {
  t.forAll((s: Set<i32>): boolean => s.size < 2);
});

test("shrink Map size", (t: Test) => {
  t.forAll((m: Map<string, i32>): boolean => m.size < 2);
});

test("shrink Tuple", (t: Test) => {
  t.forAll((tup: readonly [i32, string]): boolean => tup[0] < 4 || Array.from(tup[1]).length < 2);
});
`,
      "utf8",
    );
    const cfg = writeTsConfig(dir, ["managed_types.ts"]);
    const res = await runTestFile(entry, { tsconfigPath: cfg });
    expect(res.diagnostics).toEqual([]);
    const byName = new Map(res.results.map((r) => [r.name, r]));

    expect(byName.get("strict numeric width & exactOptionalPropertyTypes invariants hold")!.ok).toBe(
      true,
    );
    expect(byName.get("shrink i32 to 0")!.failure).toContain("[0]");
    expect(byName.get("shrink i64 to 5")!.failure).toContain('["5"]');
    expect(byName.get("shrink u64 to 3")!.failure).toContain('["3"]');
    expect(byName.get("shrink -0 formats distinctively")!.failure).toContain('["-0"]');
    expect(byName.get("shrink T | undefined to undefined")!.failure).toContain('["undefined"]');
    expect(byName.get("shrink T | null to null")!.failure).toContain("[null]");
    expect(byName.get("shrink optional ? record omits unused optional field")!.failure).toContain(
      '[{"a":5}]',
    );
    expect(byName.get("shrink optional ? record preserves needed optional field")!.failure).toContain(
      '[{"a":0,"b":"aa"}]',
    );
    expect(byName.get("shrink Result err branch")!.failure).toContain(
      '[{"kind":"err","error":"aa"}]',
    );
    expect(byName.get("shrink tagged union")!.failure).toContain(
      '[{"kind":"label","text":"aa"}]',
    );
    expect(byName.get("shrink string literal union")!.failure).toContain('["red"]');
    expect(byName.get("shrink Array / Set / Map / Tuple")!.failure).toContain("[[0,0,0]]");
    expect(byName.get("shrink Set size")!.ok).toBe(false);
    expect((byName.get("shrink Set size")!.detail?.counterexample as unknown[][])[0]!.length).toBe(2);
    expect(byName.get("shrink Map size")!.ok).toBe(false);
    expect((byName.get("shrink Map size")!.detail?.counterexample as unknown[][])[0]!.length).toBe(2);
    expect(byName.get("shrink Tuple")!.failure).toContain('[[4,"aa"]]');
  });

  test("5. native Vec/Ref<Slice>/Mut<Slice>/OwnedStruct (including Slice-only module, nested OwnedStruct, outer handle capture, move consumption, shrinking) under --backend=both with zero leaks", async () => {
    const dir = makeTempDir("triad-4a-native-");
    const entry = join(dir, "native_props.ts");
    writeFileSync(
      entry,
      `import {
  Vec,
  requires,
  test,
  wrapAdd,
  type Alloc,
  type Mut,
  type OwnedStruct,
  type Ref,
  type Result,
  type Slice,
  type Test,
  type Vec as VecT,
  type f32,
  type i32,
  type u16,
  type usize,
} from "@kw4r3n/triad-core";

type Pair = { readonly a: i32; readonly b: boolean };
type Inner = OwnedStruct<{ v: f32 }>;
type Box = OwnedStruct<{ readonly id: u16; count: i32; buf: VecT<i32>; inner: Inner }>;

// Notice: this function ONLY references Ref<Slice<Pair>> (no Vec<Pair> anywhere in strict IR!).
function sumPairs(s: Ref<Slice<Pair>>): i32 {
  "use rt";
  let total: i32 = 0;
  for (let i: usize = 0; i < s.length; i += 1) {
    const p = s.get(i);
    if (p.b) total = wrapAdd(total, p.a);
  }
  return total;
}

function mutateAll(v: Mut<VecT<i32>>, s: Mut<Slice<i32>>, b: Mut<Box>): void {
  "use owned";
  v.push(42);
  if (s.length > 0) s.set(0, 99);
  b.count = 777;
  b.buf.push(888);
  b.inner.v = 1.5;
}

function consumeVec(v: VecT<i32>): usize {
  "use owned";
  return v.length;
}

function makeFixtureVec(alloc: Alloc): VecT<i32> {
  "use owned";
  const v = Vec.create<i32>(alloc, 4);
  v.push(10);
  v.push(20);
  return v;
}

function sumI32(s: Ref<Slice<i32>>): i32 {
  "use rt";
  let acc: i32 = 0;
  for (let i: usize = 0; i < s.length; i += 1) {
    acc = wrapAdd(acc, s.get(i));
  }
  return acc;
}

test("Ref<Slice<Pair>> with pre-registered backing Vec<Pair> and zero leaks", (t: Test) => {
  t.forAll((s: Ref<Slice<Pair>>, resVec: VecT<Result<i32, "e1" | "e2">>) => {
    const total = sumPairs(s);
    t.eq(total, sumPairs(s));
    t.ok(resVec.length >= 0);
  }, { runs: 60 });
  t.eq(t.allocStats().liveAllocs, 0);
});

test("fresh non-aliasing Mut<Vec>/Mut<Slice>/Mut<Box> per trial and zero leaks", (t: Test) => {
  t.forAll(
    (v: Mut<VecT<i32>>, s: Mut<Slice<i32>>, b: Mut<Box>) => {
      const vLen = v.length;
      const sLen = s.length;
      const bLen = b.buf.length;
      // Parent-bound view .dispose() must still trap T008 (verify view identity) while t.forAll cleanup never traps.
      t.traps("T008", () => {
        b.buf.dispose();
      });
      mutateAll(v, s, b);
      t.eq(v.length, vLen + 1);
      t.eq(s.length, sLen);
      if (sLen > 0) t.eq(s.get(0), 99);
      t.eq(b.count, 777);
      t.eq(b.buf.length, bLen + 1);
      t.eq(b.inner.v, 1.5);
    },
    { runs: 50 },
  );
  t.eq(t.allocStats().liveAllocs, 0);
});

test("consuming owned Vec parameter in callback leaves zero leaks and no double-free", (t: Test) => {
  t.forAll(
    (v: VecT<i32>) => {
      const expected = v.length;
      const got = consumeVec(v);
      t.eq(got, expected);
    },
    { runs: 40 },
  );
  t.eq(t.allocStats().liveAllocs, 0);
});

test("sync exempt callback can borrow outer using handle", (t: Test) => {
  using fixture = makeFixtureVec(t.alloc());
  t.forAll(
    (x: i32) => {
      requires(x >= 0);
      t.eq(sumI32(fixture), 30);
    },
    { runs: 20 },
  );
});

test("shrink Vec<i32> counterexample with zero leaks", (t: Test) => {
  t.forAll((v: VecT<i32>): boolean => v.length < 3);
});

test("shrink OwnedStruct counterexample with zero leaks", (t: Test) => {
  t.forAll((b: Box): boolean => b.buf.length < 1 || b.count < 2);
});
`,
      "utf8",
    );
    const cfg = writeTsConfig(dir, ["native_props.ts"]);
    const res = await runTestFile(entry, { backend: "both", tsconfigPath: cfg });
    expect(res.diagnostics).toEqual([]);
    expect(res.results.map((r) => [r.name, r.ok])).toEqual([
      ["Ref<Slice<Pair>> with pre-registered backing Vec<Pair> and zero leaks", true],
      ["fresh non-aliasing Mut<Vec>/Mut<Slice>/Mut<Box> per trial and zero leaks", true],
      ["consuming owned Vec parameter in callback leaves zero leaks and no double-free", true],
      ["sync exempt callback can borrow outer using handle", true],
      ["shrink Vec<i32> counterexample with zero leaks", false],
      ["shrink OwnedStruct counterexample with zero leaks", false],
    ]);
    expect(res.results[4]!.failure).toContain("[[0,0,0]]");
    expect(res.results[5]!.failure).toContain('"buf":[0]');
    expect(res.results[5]!.failure).toContain('"count":2');
    expect(res.results[5]!.failure).toContain('"id":0');
  }, 60_000);

  test("6. pure managed file (ir.fns.length === 0) with native types in t.forAll runs on both C and Wasm with zero leaks", async () => {
    const dir = makeTempDir("triad-4a-pure-managed-");
    const entry = join(dir, "pure_managed_native.ts");
    writeFileSync(
      entry,
      `import {
  requires,
  test,
  type Mut,
  type OwnedStruct,
  type Ref,
  type Slice,
  type Test,
  type Vec,
  type i32,
} from "@kw4r3n/triad-core";

type Bag = OwnedStruct<{ tag: i32; items: Vec<i32> }>;

test("pure managed Vec/Slice/OwnedStruct property passes and leaks zero", (t: Test) => {
  t.forAll(
    (v: Vec<i32>, rs: Ref<Slice<i32>>, ms: Mut<Slice<i32>>, bag: Bag) => {
      requires(ms.length >= 1);
      const before = v.length;
      v.push(7);
      t.eq(v.length, before + 1);
      t.eq(v.get(before), 7);
      t.ok(rs.length >= 0);
      ms.set(0, 123);
      t.eq(ms.get(0), 123);
      t.eq(bag.items.borrowSlice(0, bag.items.length).length, bag.items.length);
      t.eqSlice(bag.items.borrowSlice(0, bag.items.length), bag.items);
    },
    { runs: 40 },
  );
  t.eq(t.allocStats().liveAllocs, 0);
});

test("pure managed Ref<Slice<i32>> counterexample shrinks identically on C and Wasm", (t: Test) => {
  t.forAll((s: Ref<Slice<i32>>): boolean => s.length < 2);
});
`,
      "utf8",
    );
    const cfg = writeTsConfig(dir, ["pure_managed_native.ts"]);
    // Also verify unmodified tsc --noEmit on pure managed native t.forAll file!
    expect(() =>
      execFileSync(
        process.execPath,
        [join(ROOT, "node_modules/typescript/bin/tsc"), "-p", cfg, "--noEmit"],
        {
          stdio: "pipe",
        },
      ),
    ).not.toThrow();

    const res = await runTestFile(entry, { backend: "both", tsconfigPath: cfg });
    expect(res.diagnostics).toEqual([]);
    expect(res.results.map((r) => [r.name, r.ok])).toEqual([
      ["pure managed Vec/Slice/OwnedStruct property passes and leaks zero", true],
      ["pure managed Ref<Slice<i32>> counterexample shrinks identically on C and Wasm", false],
    ]);
    expect(res.results[1]!.failure).toContain("[[0,0]]");
  }, 60_000);

  test("7. direct C Node-API & Wasm materializeNative + disposeIfOwned: parent-bound view non-T008 and zero live_allocs/live_managed_handles", () => {
    const dir = makeTempDir("triad-4a-lowlevel-");
    const emptyIr: IrModule = {
      fns: [],
      fileExports: new Map(),
      irNameByKey: new Map(),
    };
    const vecI32 = vecT(numT("i32"));
    const boxTy = recordT(
      [
        { name: "x", type: numT("i32"), readonly: false },
        { name: "buf", type: vecI32, readonly: false },
      ],
      true,
    );
    const extraNativeTypes = [vecI32, boxTy];

    const cSrc = emitNodeAddonC(emptyIr, { extraNativeTypes });
    const cInst = buildAndLoadNativeAddon(cSrc, { cacheDir: join(dir, "c-cache") }).addon.createInstance({
      trap: triadCore.trap,
    });

    const wasmBundle = emitWasmBundle(emptyIr, { extraNativeTypes });
    const wBuilt = buildWasmBinary(wasmBundle.code, { cacheDir: join(dir, "w-cache") });
    const wInst = loadWasmModule(wBuilt.path, wasmBundle.schema).createInstance({
      trap: triadCore.trap,
    });

    for (const [label, inst] of [
      ["c", cInst],
      ["wasm", wInst],
    ] as const) {
      const mat = inst[MATERIALIZE_NATIVE_SYMBOL]!;
      const disposeIfOwned = inst[DISPOSE_IF_OWNED_SYMBOL]!;
      expect(typeof mat, label).toBe("function");
      expect(typeof disposeIfOwned, label).toBe("function");

      const innerVec = mat("Vec<i32>", [10, 20, 30]) as {
        readonly length: number;
        get(i: number): number;
        borrowSlice(a: number, b: number): { readonly length: number; get(i: number): number };
        dispose(): void;
      };
      expect(inst[LIVE_ALLOCS_SYMBOL](), label).toBe(1);
      expect(inst[LIVE_MANAGED_HANDLES_SYMBOL](), label).toBe(1);

      const box = mat("OwnedStruct<{buf:Vec<i32>,x:i32}>", {
        x: 42,
        buf: innerVec,
      }) as {
        readonly x: number;
        readonly buf: {
          readonly length: number;
          get(i: number): number;
          borrowSlice(a: number, b: number): { readonly length: number; get(i: number): number };
          dispose(): void;
        };
      };
      // innerVec was moved into box, so total live allocs & managed handles remain 1.
      expect(inst[LIVE_ALLOCS_SYMBOL](), label).toBe(1);
      expect(inst[LIVE_MANAGED_HANDLES_SYMBOL](), label).toBe(1);
      expect(box.x, label).toBe(42);
      expect(box.buf.length, label).toBe(3);
      expect(box.buf.get(2), label).toBe(30);

      // Parent-bound view `.dispose()` MUST trap T008.
      const bufView = box.buf;
      const sliceView = bufView.borrowSlice(1, 3);
      expect(() => bufView.dispose()).toThrow(/T008/);

      // `disposeIfOwned` on parent-bound views & non-handles MUST NOT trap T008 and must leave parent alive!
      expect(() => disposeIfOwned(bufView)).not.toThrow();
      expect(() => disposeIfOwned(sliceView)).not.toThrow();
      expect(() => disposeIfOwned(null)).not.toThrow();
      expect(() => disposeIfOwned({ plain: 1 })).not.toThrow();
      expect(box.buf.get(1), label).toBe(20);
      expect(sliceView.get(0), label).toBe(20);
      expect(inst[LIVE_ALLOCS_SYMBOL](), label).toBe(1);
      expect(inst[LIVE_MANAGED_HANDLES_SYMBOL](), label).toBe(1);

      // `disposeIfOwned` on already-moved innerVec is a safe no-op.
      expect(() => disposeIfOwned(innerVec)).not.toThrow();
      expect(inst[LIVE_ALLOCS_SYMBOL](), label).toBe(1);

      // `disposeIfOwned` on root owned box drops cleanly and is idempotent.
      disposeIfOwned(box);
      disposeIfOwned(box);
      expect(inst[LIVE_ALLOCS_SYMBOL](), label).toBe(0);
      expect(inst[LIVE_MANAGED_HANDLES_SYMBOL](), label).toBe(0);
    }
  }, 60_000);

  test("8. cross-file helper t.forAll, generic type aliases, interface inheritance, destructured requires, Result<void/never>, 3-way null|undefined, and __proto__ key", async () => {
    const dir = makeTempDir("triad-4a-edge-");
    const helperFile = join(dir, "helper.ts");
    const mainFile = join(dir, "main.ts");
    writeFileSync(
      helperFile,
      `import { test, type Test, type Vec, type i32 } from "@kw4r3n/triad-core";

export function verifyVecHelper(t: Test): void {
  t.forAll(
    (v: Vec<i32>) => {
      t.ok(v.length >= 0);
    },
    { runs: 25 },
  );
  t.eq(t.allocStats().liveAllocs, 0);
}

test("helper own test should be skipped when --all is false", (t: Test) => {
  t.ok(false);
});
`,
      "utf8",
    );
    writeFileSync(
      mainFile,
      `import {
  requires,
  test,
  type OwnedStruct,
  type Ref,
  type Result,
  type Slice,
  type Test,
  type Vec,
  type f32,
  type i16,
  type i32,
  type i64,
  type u8,
  type u32,
  type u64,
} from "@kw4r3n/triad-core";
import { verifyVecHelper } from "./helper.ts";

type Wrapped<T> = { readonly tag: "w"; readonly inner: T };
type NestedWrapped = Wrapped<Wrapped<i16>>;
type SliceAlias<T> = Slice<T>;
interface BaseIface {
  readonly a: i32;
}
interface DerivedIface extends BaseIface {
  readonly b?: string;
}
type GenericBox<T> = OwnedStruct<{ val: T; items: Vec<i32> }>;
type NativeTag =
  | { readonly kind: "empty" }
  | { readonly kind: "num"; readonly n: i32 };
type ProtoRec = { readonly __proto__: i32; readonly x: i32 };

function addChecked(a: i32, b: i32): i32 {
  "use rt";
  return a + b;
}

test("cross-file helper native t.forAll works without --all", (t: Test) => {
  verifyVecHelper(t);
});

test("generic aliases, interface extends, native Vec<taggedUnion/option/i64/u64/f32>, Result<void/never>, 3-way null|undefined, __proto__, destructured requires", (t: Test) => {
  t.forAll(
    (
      w: Wrapped<i16>,
      nw: NestedWrapped,
      s: Ref<SliceAlias<u8>>,
      d: DerivedIface,
      b: GenericBox<u32>,
      vTag: Vec<NativeTag>,
      vOpt: Vec<i32 | undefined>,
      vI64: Vec<i64>,
      vU64: Vec<u64>,
      vF32: Vec<f32>,
    ) => {
      t.eq(w.tag, "w");
      t.ok(w.inner >= -32768 && w.inner <= 32767);
      t.eq(nw.tag, "w");
      t.eq(nw.inner.tag, "w");
      t.ok(nw.inner.inner >= -32768 && nw.inner.inner <= 32767);
      t.ok(s.length >= 0);
      t.ok(d.a === d.a);
      t.ok(b.val >= 0 && b.items.length >= 0);
      for (let i = 0; i < vTag.length; i += 1) {
        const el = vTag.get(i);
        t.ok(el.kind === "empty" || el.kind === "num");
      }
      t.ok(vOpt.length >= 0 && vI64.length >= 0 && vU64.length >= 0 && vF32.length >= 0);
    },
    { runs: 30 },
  );
  t.eq(t.allocStats().liveAllocs, 0);

  let sawVoidOk = false;
  t.forAll(
    (rVoid: Result<void, string>, rNever: Result<i32, never>, tri: i32 | null | undefined, pr: ProtoRec) => {
      if (rVoid.kind === "ok") {
        sawVoidOk = true;
        t.eq(rVoid.value, undefined);
      }
      t.eq(rNever.kind, "ok");
      t.ok(tri === undefined || tri === null || typeof tri === "number");
      t.ok(Object.hasOwn(pr, "__proto__") && typeof pr.x === "number");
    },
    { runs: 40 },
  );
  t.ok(sawVoidOk);

  t.forAll(
    ({
      a,
      b,
    }: {
      readonly a: i32;
      readonly b: i32;
    }) => {
      requires(
        a > 0 &&
          b > 0, // multiline requires comment
      );
      t.ok(a >= 1 && b >= 1);
    },
    { runs: 30 },
  );
});

test("strict T001 overflow trap shrinks deterministically under --backend=both", (t: Test) => {
  t.forAll((x: i32) => {
    addChecked(x, 1);
  });
});

test("withAllocBudget(0) inside t.forAll succeeds for rt fn, while outer budget(0) propagates T006 with zero leaks", (t: Test) => {
  t.forAll(
    (s: Ref<Slice<i32>>) => {
      t.withAllocBudget(0, () => {
        t.ok(s.length >= 0);
      });
    },
    { runs: 20 },
  );
  t.eq(t.allocStats().liveAllocs, 0);

  t.traps("T006", () => {
    t.withAllocBudget(0, () => {
      t.forAll((v: Vec<i32>) => {
        t.ok(v.length >= 0);
      });
    });
  });
  t.eq(t.allocStats().liveAllocs, 0);
});
`,
      "utf8",
    );
    const cfg = writeTsConfig(dir, ["helper.ts", "main.ts"]);
    expect(() =>
      execFileSync(
        process.execPath,
        [join(ROOT, "node_modules/typescript/bin/tsc"), "-p", cfg, "--noEmit"],
        {
          stdio: "pipe",
        },
      ),
    ).not.toThrow();

    const res = await runTestFile(mainFile, { backend: "both", tsconfigPath: cfg });
    expect(res.diagnostics).toEqual([]);
    expect(res.results.map((r) => [r.name, r.ok])).toEqual([
      ["cross-file helper native t.forAll works without --all", true],
      [
        "generic aliases, interface extends, native Vec<taggedUnion/option/i64/u64/f32>, Result<void/never>, 3-way null|undefined, __proto__, destructured requires",
        true,
      ],
      ["strict T001 overflow trap shrinks deterministically under --backend=both", false],
      [
        "withAllocBudget(0) inside t.forAll succeeds for rt fn, while outer budget(0) propagates T006 with zero leaks",
        true,
      ],
    ]);
    expect(res.results[2]!.failure).toContain("[2147483647]");
    expect(res.results[2]!.failure).toContain("T001");
    expect((res.results[2]!.detail?.trap as { code?: string } | undefined)?.code).toBe("T001");
  }, 60_000);

  test("9. adversarial C/Wasm materializeNative parity: NUL/prototype keys, bad Vec elem under forbidAny, Pool OwnedStruct, duplicate handles, getter reentrancy, foreign handles, and partial-OOM rollback", async () => {
    const dir = makeTempDir("triad-4a-adv-mat-");

    // 9a. Direct C & Wasm low-level adversarial materializeNative / disposeIfOwned tests
    const poolFile = join(dir, "pool_os.ts");
    writeFileSync(
      poolFile,
      `import { Pool, type Alloc, type OwnedStruct, type Pool as PoolT, type Vec, type i32, type usize } from "@kw4r3n/triad-core";
type PoolBox = OwnedStruct<{ p: PoolT<i32> }>;
type TwoVec = OwnedStruct<{ a: Vec<i32>; b: Vec<i32> }>;
export function mkPool(alloc: Alloc): PoolT<i32> {
  "use owned";
  return Pool.create<i32>(alloc, 4);
}
export function takePoolBox(b: PoolBox): usize {
  "use owned";
  return b.p.length;
}
export function takeTwoVec(x: TwoVec): usize {
  "use owned";
  return x.a.length + x.b.length;
}
`,
      "utf8",
    );
    const poolCfg = writeTsConfig(dir, ["pool_os.ts"]);
    const lowered = lowerFileToIr(poolFile, { tsconfigPath: poolCfg });
    expect(lowered.diagnostics).toEqual([]);
    const irMod = lowered.ir!;

    const cAddon = buildAndLoadNativeAddon(emitNodeAddonC(irMod), {
      cacheDir: join(dir, "c-cache"),
    }).addon;
    const cInst = cAddon.createInstance({ trap: triadCore.trap });
    const cForeign = cAddon.createInstance({ trap: triadCore.trap });

    const wBun = emitWasmBundle(irMod);
    const wBuilt = buildWasmBinary(wBun.code, { cacheDir: join(dir, "w-cache") });
    const wMod = loadWasmModule(wBuilt.path, wBun.schema);
    const wInst = wMod.createInstance({ trap: triadCore.trap });
    const wForeign = wMod.createInstance({ trap: triadCore.trap });

    for (const [label, inst, foreign] of [
      ["c", cInst, cForeign],
      ["wasm", wInst, wForeign],
    ] as const) {
      const mat = inst[MATERIALIZE_NATIVE_SYMBOL]!;
      const disp = inst[DISPOSE_IF_OWNED_SYMBOL]!;
      const fMat = foreign[MATERIALIZE_NATIVE_SYMBOL]!;
      const fDisp = foreign[DISPOSE_IF_OWNED_SYMBOL]!;
      const liveA = inst[LIVE_ALLOCS_SYMBOL];
      const liveH = inst[LIVE_MANAGED_HANDLES_SYMBOL];
      const setBudget = inst[SET_ALLOC_BUDGET_SYMBOL];

      // Embedded NUL byte key spoofing & Object.prototype keys must both trap T003 on C and Wasm.
      expect(() => mat("Vec<i32>\0junk", [1, 2]), label).toThrow(/T003/);
      expect(() => mat("toString", []), label).toThrow(/T003/);
      expect(() => mat("__proto__", []), label).toThrow(/T003/);

      // Invalid Vec element under zero-alloc budget must validate BEFORE allocating -> T003 (not T006).
      const prev = setBudget(-1, -1, true);
      try {
        expect(() => mat("Vec<i32>", ["bad"]), label).toThrow(/T003/);
      } finally {
        setBudget(prev.prevLiveLimit, prev.prevTotalLimit, prev.prevForbidAny);
      }
      expect(liveA(), label).toBe(0);
      expect(liveH(), label).toBe(0);

      // Non-materializable OwnedStruct containing Pool<i32> must trap T003 on BOTH C and Wasm.
      const mkPool = inst.mkPool as (a: unknown) => unknown;
      const realPool = mkPool(undefined);
      try {
        expect(() => mat("OwnedStruct<{p:Pool<i32>}>", { p: realPool }), label).toThrow(/T003/);
      } finally {
        disp(realPool);
      }
      expect(liveA(), label).toBe(0);
      expect(liveH(), label).toBe(0);

      // Duplicate owned handle passed in two fields of an OwnedStruct traps T008 with zero leaks.
      const vDup = mat("Vec<i32>", [1, 2]);
      expect(() => mat("OwnedStruct<{a:Vec<i32>,b:Vec<i32>}>", { a: vDup, b: vDup }), label).toThrow(
        /T008/,
      );
      disp(vDup);
      expect(liveA(), label).toBe(0);
      expect(liveH(), label).toBe(0);

      // JS getter reentrancy: field 2 disposes field 1 handle mid-materialization -> T008, no UAF/leak.
      const v1 = mat("Vec<i32>", [1]) as { dispose(): void };
      const v2 = mat("Vec<i32>", [2]);
      expect(
        () =>
          mat("OwnedStruct<{a:Vec<i32>,b:Vec<i32>}>", {
            get a() {
              return v1;
            },
            get b() {
              v1.dispose();
              return v2;
            },
          }),
        label,
      ).toThrow(/T008/);
      disp(v1);
      disp(v2);
      expect(liveA(), label).toBe(0);
      expect(liveH(), label).toBe(0);

      // JS getter reentrancy: field 2 reallocs/mutates field 1 -> succeeds with mutated data & zero leaks.
      const m1 = mat("Vec<i32>", [1]) as { push(x: number): void };
      const m2 = mat("Vec<i32>", [2]);
      const osMut = mat("OwnedStruct<{a:Vec<i32>,b:Vec<i32>}>", {
        get a() {
          return m1;
        },
        get b() {
          for (let i = 0; i < 20; i++) m1.push(i);
          return m2;
        },
      }) as { readonly a: { readonly length: number; get(i: number): number } };
      expect(osMut.a.length, label).toBe(21);
      expect(osMut.a.get(20), label).toBe(19);
      disp(osMut);
      expect(liveA(), label).toBe(0);
      expect(liveH(), label).toBe(0);

      // JS getter reentrancy: field 2 throws raw JS Error -> propagates cleanly, field 1 still alive & disposable.
      const t1 = mat("Vec<i32>", [1]);
      expect(
        () =>
          mat("OwnedStruct<{a:Vec<i32>,b:Vec<i32>}>", {
            get a() {
              return t1;
            },
            get b() {
              throw new Error("getter-boom");
            },
          }),
        label,
      ).toThrow("getter-boom");
      disp(t1);
      expect(liveA(), label).toBe(0);
      expect(liveH(), label).toBe(0);

      // Foreign-instance handle: materializeNative traps T008; cross-instance disposeIfOwned is a no-op.
      const fh = fMat("Vec<i32>", [7, 8]) as { get(i: number): number };
      const lh = mat("Vec<i32>", [9]);
      expect(() => mat("OwnedStruct<{a:Vec<i32>,b:Vec<i32>}>", { a: fh, b: lh }), label).toThrow(
        /T008/,
      );
      disp(fh);
      expect(fh.get(0), label).toBe(7);
      expect(foreign[LIVE_ALLOCS_SYMBOL](), label).toBe(1);
      disp(lh);
      fDisp(fh);
      expect(liveA(), label).toBe(0);
      expect(liveH(), label).toBe(0);
      expect(foreign[LIVE_ALLOCS_SYMBOL](), label).toBe(0);
      expect(foreign[LIVE_MANAGED_HANDLES_SYMBOL](), label).toBe(0);
    }

    // 9b. Partial-OOM rollback during multi-Vec OwnedStruct materialization under tight withAllocBudget
    const oomFile = join(dir, "partial_oom.ts");
    writeFileSync(
      oomFile,
      `import { test, type OwnedStruct, type Test, type Vec, type i32 } from "@kw4r3n/triad-core";
type TwoVec = OwnedStruct<{ a: Vec<i32>; b: Vec<i32> }>;
test("partial OOM rollback inside multi-Vec OwnedStruct leaves zero leaks", (t: Test) => {
  // First Vec<i32> allocates 16 bytes (init_cap=4 * 4B); second Vec<i32> exceeds 24-byte budget -> T006!
  t.traps("T006", () => {
    t.withAllocBudget({ maxLiveDelta: 24, maxTotalBytes: 24 }, () => {
      t.forAll((x: TwoVec) => {
        t.ok(x.a.length >= 0 && x.b.length >= 0);
      }, { runs: 5 });
    });
  });
  t.eq(t.allocStats().liveAllocs, 0);
});
`,
      "utf8",
    );
    const oomRes = await runTestFile(oomFile, {
      backend: "both",
      tsconfigPath: writeTsConfig(dir, ["partial_oom.ts"]),
    });
    expect(oomRes.diagnostics).toEqual([]);
    expect(oomRes.results).toEqual([
      { name: "partial OOM rollback inside multi-Vec OwnedStruct leaves zero leaks", ok: true },
    ]);
  }, 60_000);

  test("10. regression coverage: default generic params, interface extends OwnedStruct E6004, t?.forAll outer using capture, destructuring assign E6004, __proto__ detail, multiline pos/comments, barrel/merged/namespace types, Ref<Slice<Tag/Option/Result>>, and CLI subprocess", async () => {
    const dir = makeTempDir("triad-4a-regressions-");

    // 10a. Reject `interface extends OwnedStruct<...>` and flat destructuring assignment `({ forAll } = t)` with E6004.
    const badFile = join(dir, "bad_reg.ts");
    writeFileSync(
      badFile,
      `import { test, type OwnedStruct, type Test, type i32 } from "@kw4r3n/triad-core";
type Box = OwnedStruct<{ a: i32 }>;
interface SubBox extends Box {
  b: i32;
}
type SelfDef<T = SelfDef> = { readonly v: T };
test("regression diagnostics", (t: Test) => {
  t.forAll((sb: SubBox) => sb.a === sb.a);
  t.forAll((sd: SelfDef) => sd.v === sd.v);
  let fn: typeof t.forAll;
  ({ forAll: fn } = t);
  t.ok(typeof fn === "function");
});
`,
      "utf8",
    );
    const badChk = checkFile(badFile, { tsconfigPath: writeTsConfig(dir, ["bad_reg.ts"]) });
    const badE6004 = badChk.diagnostics.filter((d) => d.code === "E6004");
    expect(badE6004.some((d) => d.data?.kind === "not-generatable" && d.message.includes("SubBox"))).toBe(
      true,
    );
    expect(badE6004.some((d) => d.data?.kind === "not-generatable" && d.message.includes("SelfDef"))).toBe(
      true,
    );
    expect(badE6004.some((d) => d.data?.kind === "not-inline-fn")).toBe(true);

    // 10b. End-to-end runtime regressions on --backend=both
    const typesFile = join(dir, "types_reg.ts");
    const barrelFile = join(dir, "barrel_reg.ts");
    const mainFile = join(dir, "main_reg.ts");
    writeFileSync(
      typesFile,
      `import type { i16, i32 } from "@kw4r3n/triad-core";
export type Small = i16;
export type Pair<A, B = A> = { readonly first: A; readonly second: B };
export interface Merged {
  readonly a: Small;
}
export interface Merged {
  readonly b: i32;
}
`,
      "utf8",
    );
    writeFileSync(
      barrelFile,
      `export type { Merged, Pair, Small } from "./types_reg.ts";\n`,
      "utf8",
    );
    writeFileSync(
      mainFile,
      `import * as core from "@kw4r3n/triad-core";
import type { Merged, Pair } from "./barrel_reg.ts";

type MyTest = core.Test;
type NativeTag =
  | { readonly kind: "a"; readonly x: core.i32 }
  | { readonly kind: "b" };
type ProtoRec = { readonly __proto__: core.i32; readonly x: core.i32 };
type RoBox = core.OwnedStruct<{ readonly id: core.i32; readonly buf: core.Vec<core.i32> }>;

function mkVec(alloc: core.Alloc): core.Vec<core.i32> {
  "use owned";
  const v = core.Vec.create<core.i32>(alloc, 4);
  v.push(7);
  return v;
}

function idGen<T>(x: T): T {
  "use rt";
  return x;
}

function helperOptionalTest(t: MyTest | undefined, alloc: core.Alloc): void {
  using outer = mkVec(alloc);
  t?.forAll(
    (p: Pair<core.i16>, m: Merged, box: Readonly<RoBox>) => {
      t.ok(p.first >= -32768 && p.first <= 32767);
      t.ok(p.second >= -32768 && p.second <= 32767);
      t.ok(m.a >= -32768 && m.a <= 32767 && typeof m.b === "number");
      t.ok(box.buf.length >= 0 && outer.length === 1);
    },
    { runs: 20 },
  );
}

core.test("default generic params, barrel/merged/namespace types, Readonly<OwnedStruct>, and t?.forAll outer using capture", (t: MyTest) => {
  helperOptionalTest(t, t.alloc());
  t.eq(t.allocStats().liveAllocs, 0);
});

core.test("Ref<Slice<Tag/Option/Result>> shrinking parity with zero leaks", (t: MyTest) => {
  t.forAll((sTag: core.Ref<core.Slice<NativeTag>>, sOpt: core.Ref<core.Slice<core.i32 | undefined>>, sRes: core.Ref<core.Slice<core.Result<core.i32, "e">>>) => {
    t.ok(sTag.length >= 0 && sOpt.length >= 0 && sRes.length >= 0);
  }, { runs: 25 });
  t.eq(t.allocStats().liveAllocs, 0);
  t.forAll((sRes: core.Ref<core.Slice<core.Result<core.i32, "e">>>): boolean => sRes.length < 2);
});

core.test("multiline t.forAll + multiline requires with inline comments preserves exact downstream line number", (t: MyTest) => {
  t.forAll(
    ({
      a, // comment inside destructured param
      b,
    }: { readonly a: core.i32; readonly b: core.i32 }) => {
      core.requires(
        idGen<core.i32>(a) > 0 && // comment inside requires
        b > 0,
      );
      t.ok(a > 0 && b > 0);
    },
    { runs: 15 },
  );
  t.ok(false); // exact line 63
});

core.test("maxRejections 0 fails on first rejection", (t: MyTest) => {
  t.forAll((x: core.i32) => {
    core.requires(x !== x);
    t.ok(true);
  }, { maxRejections: 0 });
});

core.test("__proto__ counterexample preserved in detail.counterexample", (t: MyTest) => {
  t.forAll((r: ProtoRec): boolean => r.x < -999999 && r.x > 999999);
});
`,
      "utf8",
    );
    const mainCfg = writeTsConfig(dir, ["types_reg.ts", "barrel_reg.ts", "main_reg.ts"]);
    expect(() =>
      execFileSync(
        process.execPath,
        [join(ROOT, "node_modules/typescript/bin/tsc"), "-p", mainCfg, "--noEmit"],
        {
          stdio: "pipe",
        },
      ),
    ).not.toThrow();

    const mainRes = await runTestFile(mainFile, { backend: "both", tsconfigPath: mainCfg });
    expect(mainRes.diagnostics).toEqual([]);
    expect(mainRes.results.map((r) => [r.name, r.ok])).toEqual([
      [
        "default generic params, barrel/merged/namespace types, Readonly<OwnedStruct>, and t?.forAll outer using capture",
        true,
      ],
      ["Ref<Slice<Tag/Option/Result>> shrinking parity with zero leaks", false],
      [
        "multiline t.forAll + multiline requires with inline comments preserves exact downstream line number",
        false,
      ],
      ["maxRejections 0 fails on first rejection", false],
      ["__proto__ counterexample preserved in detail.counterexample", false],
    ]);
    // Exact downstream failure line check (verify exact line of `t.ok(false); // exact line 63`).
    const mainLines = mainFile ? readFileSync(mainFile, "utf8").split("\n") : [];
    const expectedLine = mainLines.findIndex((l) => l.includes("t.ok(false);")) + 1;
    expect(mainRes.results[2]!.pos?.line).toBe(expectedLine);
    expect(mainRes.results[3]!.failure).toContain("1 precondition rejections");
    const protoCe0 = (mainRes.results[4]!.detail?.counterexample as Record<string, unknown>[])[0]!;
    expect(Object.hasOwn(protoCe0, "__proto__")).toBe(true);
    expect(protoCe0["__proto__"]).toBe(0);
    expect(protoCe0.x).toBe(0);

    // 10c. `triad test --backend=both --json` CLI subprocess end-to-end execution
    const cliFile = join(dir, "cli_forall.ts");
    writeFileSync(
      cliFile,
      `import { test, type Ref, type Slice, type Test, type i32 } from "@kw4r3n/triad-core";
test("cli forAll native parity", (t: Test) => {
  t.forAll((s: Ref<Slice<i32>>) => s.length >= 0, { runs: 15 });
  t.eq(t.allocStats().liveAllocs, 0);
});
`,
      "utf8",
    );
    writeTsConfig(dir, ["cli_forall.ts"]);
    const cliOut = execFileSync(
      process.execPath,
      [join(ROOT, "packages/compiler/src/cli.ts"), "test", "--backend=both", "--json", cliFile],
      { encoding: "utf8", cwd: dir },
    );
    const records = cliOut
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { kind: string; ok?: boolean; passed?: number; failed?: number });
    expect(records[0]?.kind).toBe("test");
    expect(records[0]?.ok).toBe(true);
    expect(records.at(-1)).toEqual({ kind: "summary", passed: 1, failed: 0 });
  }, 60_000);

  test("11. Tier 1 regressions: shrinkStr emoji non-expansion and test-runner non-cloneable TestFailure detail preservation", async () => {
    // 1. shrinkStr on astral emoji `"😀"` must not expand to UTF-16 length `"aa"`
    const seen: string[] = [];
    const shrunk = shrinkRaw(
      [{ k: "str" }],
      ["😀"],
      (cand) => {
        const s = cand[0] as string;
        seen.push(s);
        return s === "😀";
      },
      20,
    );
    expect(shrunk[0]).toBe("😀");
    expect(seen).not.toContain("aa");

    // 2. Non-cloneable properties in TestFailure.detail must not overwrite `{ ok: true, run }` with worker clone failure
    const dir = makeTempDir("triad-4a-tier1-clone-");
    const file = join(dir, "nonclone.ts");
    writeFileSync(
      file,
      `import { TestFailure, test, type Test } from "@kw4r3n/triad-core";

test("passes cleanly", (t: Test) => {
  t.eq(1 + 1, 2);
});

test("fails with non-cloneable detail", () => {
  void Promise.reject(
    new TestFailure("bad detail", { file: "nonclone.ts", line: 8, col: 3 }, {
      fn: () => 42,
      sym: Symbol("tag"),
    }),
  );
});
`,
      "utf8",
    );
    const cfg = writeTsConfig(dir, ["nonclone.ts"]);
    const res = await runTestFile(file, { backend: "c", tsconfigPath: cfg });
    expect(res.diagnostics).toEqual([]);
    expect(res.results).toHaveLength(2);
    expect(res.results[0]).toMatchObject({ name: "passes cleanly", ok: true });
    expect(res.results[1]).toMatchObject({
      name: "fails with non-cloneable detail",
      ok: false,
      failure: "bad detail",
    });
  });

  test("12. resolveGenDescFromTypeNode reports borrowMode & topReadonly accurately across aliases, Readonly wrappers, and interfaces", () => {
    const dir = makeTempDir("triad-4a-gendesc-meta-");
    const file = join(dir, "meta.ts");
    writeFileSync(
      file,
      `import type { Mut, Ref, Slice, Vec, i32 } from "@kw4r3n/triad-core";

type AliasMut<T> = Mut<T>;
type AliasRef = Ref<Slice<i32>>;
type AliasRo<T> = Readonly<T>;
type AliasRoArr = readonly i32[];
interface SubOfRo extends Readonly<{ a: i32 }> {
  b: i32;
}

export function sig(
  p0: AliasMut<Vec<i32>>,
  p1: AliasRef,
  p2: AliasRo<{ a: i32 }>,
  p3: AliasRoArr,
  p4: ReadonlyMap<string, i32>,
  p5: SubOfRo,
  p6: Readonly<{ a: i32 }> | undefined,
  p7: Vec<i32>,
): void {
  void p0; void p1; void p2; void p3; void p4; void p5; void p6; void p7;
}
`,
      "utf8",
    );
    const cfg = writeTsConfig(dir, ["meta.ts"]);
    const session = createTsSession();
    try {
      const opened = session.openForFiles([file], cfg);
      const host = opened.hostsByFile.get(file)!;
      const sf = host.getSourceFile(file)!;
      const fn = sf.statements.find(
        (s) => s.kind === SyntaxKind.FunctionDeclaration,
      ) as ts.FunctionDeclaration;
      const metas = fn.parameters.map((p) => {
        const r = resolveGenDescFromTypeNode(host, p.type!, { allowBorrow: true });
        expect(r.ok).toBe(true);
        return r.ok ? { borrowMode: r.borrowMode, topReadonly: r.topReadonly } : undefined;
      });
      expect(metas).toEqual([
        { borrowMode: "mut", topReadonly: undefined },
        { borrowMode: "ref", topReadonly: undefined },
        { borrowMode: undefined, topReadonly: true },
        { borrowMode: undefined, topReadonly: true },
        { borrowMode: undefined, topReadonly: true },
        { borrowMode: undefined, topReadonly: undefined },
        { borrowMode: undefined, topReadonly: undefined },
        { borrowMode: undefined, topReadonly: undefined },
      ]);
    } finally {
      session.close();
    }
  });
});
