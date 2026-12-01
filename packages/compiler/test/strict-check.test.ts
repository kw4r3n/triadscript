import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { f32, f64, i8, i16, i32, i64, u8, u16, u32, u64, usize } from "@kw4r3n/triad-core";
import {
  checkFile as rawCheckFile,
  clearHeaderCheckCache,
  explainCode,
  queryFile as rawQueryFile,
} from "../src/index.ts";
import { expectTrapCode, REPO_ROOT, useSharedTsSession, writeStrictConfig } from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-2a1-");
const checkFile: typeof rawCheckFile = (file, opts) =>
  rawCheckFile(file, { session: getSession(), ...opts });
const queryFile: typeof rawQueryFile = (file, opts) =>
  rawQueryFile(file, { session: getSession(), ...opts });
const TSC_BIN = join(REPO_ROOT, "node_modules/typescript/bin/tsc");

describe("Stage 2A-1: @kw4r3n/triad-core surface, E7003 Disposable, explain, and contract mutators", () => {
  test("numeric conversion helpers check range & integrality (T003) for integers and round-to-nearest-even without trapping for floats", () => {
    const expectT003 = (fn: () => unknown): void => {
      expectTrapCode(fn, "T003");
    };

    expect(i8(-128)).toBe(-128);
    expect(i8(127)).toBe(127);
    expect(i8(-128n)).toBe(-128);
    expect(i8(127n)).toBe(127);
    expect(Object.is(i8(-0), 0)).toBe(true);
    expect(i16(-32768)).toBe(-32768);
    expect(i16(32767n)).toBe(32767);
    expect(i32(-2147483648)).toBe(-2147483648);
    expect(i32(42n)).toBe(42);
    expect(u8(0)).toBe(0);
    expect(u8(255)).toBe(255);
    expect(u8(255n)).toBe(255);
    expect(u16(0)).toBe(0);
    expect(u16(65535n)).toBe(65535);
    expect(u32(4294967295)).toBe(4294967295);
    expect(u32(42n)).toBe(42);
    expect(usize(0)).toBe(0);
    expect(usize(4294967295)).toBe(4294967295);
    expect(usize(10n)).toBe(10);
    expect(i64(-1)).toBe(-1n);
    expect(i64(-9223372036854775808n)).toBe(-9223372036854775808n);
    expect(i64(9223372036854775807n)).toBe(9223372036854775807n);
    expect(i64(-(2 ** 63))).toBe(-9223372036854775808n);
    expect(u64(0)).toBe(0n);
    expect(u64(5n)).toBe(5n);
    expect(u64(18446744073709551615n)).toBe(18446744073709551615n);

    // Float casts use IEEE-754 single round-to-nearest-even (no double rounding on 64-bit bigints) and never trap.
    expect(f32(1.5)).toBe(1.5);
    expect(f32(3n)).toBe(3);
    expect(f32((1n << 59n) + (1n << 36n) + (1n << 35n) - 1n)).toBe(Number((1n << 59n) + (1n << 36n)));
    expect(f32((1n << 59n) + (1n << 35n) + 1n)).toBe(Number((1n << 59n) + (1n << 36n)));
    expect(f32(1e300)).toBe(Infinity);
    expect(Number.isNaN(f32(NaN))).toBe(true);
    expect(f64(7n)).toBe(7);
    expect(f64(-Infinity)).toBe(-Infinity);

    // Integer casts trap T003 on out-of-range, fractional, NaN, or ±Infinity inputs.
    expectT003(() => i8(128));
    expectT003(() => i8(-129));
    expectT003(() => i8(255n));
    expectT003(() => i16(32768));
    expectT003(() => i32(0xffffffffn));
    expectT003(() => i32(1.5));
    expectT003(() => i32(NaN));
    expectT003(() => i32(Infinity));
    expectT003(() => i32(-Infinity));
    expectT003(() => u8(-1));
    expectT003(() => u8(256));
    expectT003(() => u8(257n));
    expectT003(() => u16(-1));
    expectT003(() => u16(0x10001n));
    expectT003(() => u32(-1));
    expectT003(() => usize(-1));
    expectT003(() => usize(4294967296));
    expectT003(() => i64(2 ** 63));
    expectT003(() => i64(9223372036854775808n));
    expectT003(() => i64(1.25));
    expectT003(() => i64(NaN));
    expectT003(() => u64(-1));
    expectT003(() => u64(-1n));
    expectT003(() => u64(2 ** 64));
    expectT003(() => u64(18446744073709551616n));
    expectT003(() => u64(Infinity));
  });

  test("E7003 requires ESNext.Disposable (or target: ESNext without overriding lib)", () => {
    const dirNoLib = makeTempDir("triad-e7003-nolib-");
    writeFileSync(
      join(dirNoLib, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2024",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          allowImportingTsExtensions: true,
          noEmit: true,
          types: [],
        },
        include: ["./**/*.ts"],
      }),
    );
    const f1 = join(dirNoLib, "a.ts");
    writeFileSync(f1, "export const x = 1;\n");
    const r1 = checkFile(f1);
    expect(r1.diagnostics.map((d) => [d.code, d.data?.option])).toEqual([["E7003", "lib"]]);

    const dirEs2024Lib = makeTempDir("triad-e7003-es2024-");
    writeStrictConfig(dirEs2024Lib, { lib: ["ES2024"] });
    const f2 = join(dirEs2024Lib, "a.ts");
    writeFileSync(f2, "export const x = 1;\n");
    expect(checkFile(f2).diagnostics.map((d) => [d.code, d.data?.option])).toEqual([["E7003", "lib"]]);

    const dirEsNextTarget = makeTempDir("triad-e7003-esnext-");
    writeFileSync(
      join(dirEsNextTarget, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ESNext",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          allowImportingTsExtensions: true,
          noEmit: true,
          types: [],
        },
        include: ["./**/*.ts"],
      }),
    );
    const f3 = join(dirEsNextTarget, "a.ts");
    writeFileSync(f3, "export const x = 1;\n");
    expect(checkFile(f3).diagnostics).toEqual([]);

    const dirEsNextLib = makeTempDir("triad-e7003-esnext-lib-");
    writeStrictConfig(dirEsNextLib, { lib: ["ESNext"] });
    const f4 = join(dirEsNextLib, "a.ts");
    writeFileSync(f4, "export const x = 1;\n");
    expect(checkFile(f4).diagnostics).toEqual([]);
  });

  test("explainCode includes E4010, updated T008, and E7003 lib kind; E6002 rejects .fill and .dispose in contracts", () => {
    expect(explainCode("E4010")?.title).toContain("Polymorphic recursion");
    expect(explainCode("T008")?.title).toContain("disposed");
    expect(explainCode("E7003")?.kinds?.lib).toContain("ESNext.Disposable");

    const dir = makeTempDir("triad-e6002-fill-");
    const file = join(dir, "mut-contract.ts");
    writeFileSync(
      file,
      `
import { requires, type Mut, type Slice, type Vec, type f32 } from "@kw4r3n/triad-core";

export function badSliceFill(s: Mut<Slice<f32>>): void {
  requires((s.fill(0), true));
}
export function badVecFill(v: Vec<f32>): void {
  requires((v.fill(0), true));
}
export function badVecDispose(v: Vec<f32>): void {
  requires((v.dispose(), true));
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e6002 = res.diagnostics.filter((d) => d.code === "E6002" && d.data?.kind === "mutating-call");
    expect(e6002.map((d) => d.data?.method)).toEqual(["fill", "fill", "dispose"]);
  });

  test("stock tsc --noEmit accepts all Stage 2 @kw4r3n/triad-core containers, OwnedStruct, Disposable/using, and numeric primitives with 0 errors", () => {
    const dir = makeTempDir("triad-tsc-compat-");
    const cfg = writeStrictConfig(dir, {
      paths: { "@kw4r3n/triad-core": [join(REPO_ROOT, "packages/core/src/index.ts")] },
    });
    const file = join(dir, "full-core.ts");
    writeFileSync(
      file,
      `
import {
  Arena,
  OwnedStruct,
  Pool,
  Result,
  Vec,
  divTrunc,
  ensures,
  f32,
  f64,
  i8,
  i16,
  i32,
  i64,
  invariant,
  rem,
  requires,
  u8,
  u16,
  u32,
  u64,
  usize,
  wrapAdd,
  wrapMul,
  wrapSub,
  type Alloc,
  type ArenaBuf,
  type Handle,
  type Mut,
  type Ref,
  type Slice,
} from "@kw4r3n/triad-core";

interface State {
  count: i32;
  items: Vec<f32>;
  pool: Pool<i32>;
  arena: Arena;
}

type Mode = "fast" | "safe";
type Event =
  | { readonly kind: "tick"; readonly dt: f32 }
  | { readonly kind: "stop"; readonly code: u8 };

export function rtKernel(
  xs: Ref<Slice<f32>>,
  out: Mut<Slice<f32>>,
  pool: Mut<Pool<i32>>,
  arena: Mut<Arena>,
  ev: Event,
  mode: Mode,
): f32 {
  "use rt";
  requires(xs.length === out.length);
  ensures((r: f32) => {
    return Number.isFinite(r);
  });

  const a: i8 = -128;
  const b: u8 = 255;
  const c: i16 = -32768;
  const d: u16 = 65535;
  const e: u32 = 4294967295;
  const bigS: i64 = -9223372036854775808n;
  const bigU: u64 = 18446744073709551615n;
  const q64: i64 = divTrunc(bigS, 2n);
  const r64: u64 = rem(bigU, 3n);
  const w32: i32 = wrapAdd(wrapSub(wrapMul(i32(a), i32(b)), i32(c)), i32(d));
  const conv: f64 = f64(e) + f64(q64) + f64(r64) + f64(w32) + Math.sqrt(Math.abs(Math.PI));
  void conv;

  const h: Handle<i32> | undefined = pool.insert(w32);
  if (h !== undefined && pool.has(h)) {
    pool.set(h, pool.get(h) + 1);
    const removed: i32 = pool.remove(h);
    void removed;
  }

  const buf: ArenaBuf<f32> | undefined = arena.alloc<f32>(4, 0);
  if (buf !== undefined) {
    arena.view(buf).fill(1);
    void arena.view(buf).borrowSlice(0, 2).length;
  }
  arena.reset();

  let acc: f32 = 0;
  for (let i: usize = 0; i < xs.length; i += 1) {
    invariant(i <= xs.length);
    const v: f32 = xs.get(i);
    out.set(i, v);
    acc += v;
  }
  switch (ev.kind) {
    case "tick":
      return mode === "fast" ? acc + ev.dt : acc;
    case "stop":
      return acc + f32(ev.code);
  }
}

export function buildState(alloc: Alloc, n: usize): Result<OwnedStruct<State>, u8> {
  "use owned";
  const items = Vec.filled<f32>(alloc, n, 1);
  const popped: f32 | undefined = items.pop();
  const extra: f32 = popped ?? 0;
  items.push(extra);
  const pool = Pool.create<i32>(alloc, 8);
  const arena = Arena.create(alloc, 256);
  const st = OwnedStruct.create<State>({ count: 0, items, pool, arena });
  return Result.ok(st);
}

export function managedDriver(alloc: Alloc): i32 {
  const res = buildState(alloc, 4);
  if (res.kind === "err") return i32(res.error);
  using st = res.value;
  return st.count + i32(u8(i16(u16(u32(usize(i8(1n)))))));
}
`,
    );

    expect(() =>
      execFileSync(process.execPath, [TSC_BIN, "-p", cfg, "--noEmit"], {
        cwd: REPO_ROOT,
        stdio: "pipe",
      }),
    ).not.toThrow();

    const checkRes = checkFile(file, { tsconfigPath: cfg });
    expect(checkRes.diagnostics).toEqual([]);
  });
});

describe("Stage 2A-1: strict/rt numeric width, operators, literals, and Math/Number subset", () => {
  test("rejects mixed widths (E2003), integer '/' (E2007), out-of-range literals (E2008), bare bigint (E4002), and non-deterministic Math/Number (E4001)", () => {
    const dir = makeTempDir("triad-num-bad-");
    const file = join(dir, "num-bad.ts");
    writeFileSync(
      file,
      `
import { divTrunc, wrapAdd, type f32, type f64, type i8, type i32, type i64, type u8, type u32, type u64 } from "@kw4r3n/triad-core";

export function mixedOps(a: i32, b: u32, c: f32, d: f64): f64 {
  "use rt";
  const x1 = a + b;
  const x2 = c + d;
  const cmp1 = a < b;
  const eq1 = a === d;
  const bitF = c | c;
  const negU = -b;
  const divF = divTrunc(c, c);
  const wrapM = wrapAdd(a, b);
  void x1; void x2; void cmp1; void eq1; void bitF; void negU; void divF; void wrapM;
  return c;
}

export function intDiv(a: i32, b: i32, c: i64, d: i64): i32 {
  "use rt";
  let q = a / b;
  q /= 2;
  const q64 = c / d;
  void q64;
  return q;
}

export function badLiterals(): void {
  "use rt";
  const a: i8 = 128;
  const b: i8 = -129;
  const c: u8 = -1;
  const d: u8 = 256;
  const e: i32 = 1.5;
  const f: f32 = 1e40;
  const g: i64 = 9223372036854775808n;
  const h: i64 = -9223372036854775809n;
  const k: u64 = -1n;
  const m: u64 = 18446744073709551616n;
  void a; void b; void c; void d; void e; void f; void g; void h; void k; void m;
}

export function badBigInt(x: bigint): void {
  "use rt";
  const y = 1n;
  void x; void y;
}

export function badMathAndPow(x: f64): f64 {
  "use rt";
  const a = Math.sin(x);
  const b = Math.pow(x, 2);
  const c = x ** 2;
  const d = Number.parseFloat("1");
  return a + b + c + d;
}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const count = (code: string) => res.diagnostics.filter((d) => d.code === code).length;
    // mixedOps: x1, x2, cmp1, eq1, bitF, negU, divF, wrapM, return c = 9 E2003
    expect(count("E2003")).toBe(9);
    // intDiv: a / b, q /= 2, c / d = 3 E2007
    expect(count("E2007")).toBe(3);
    // badLiterals: 10 E2008
    expect(count("E2008")).toBe(10);
    // badBigInt: param bigint + untyped 1n = 2 E4002
    expect(count("E4002")).toBe(2);
    // badMathAndPow: Math.sin, Math.pow, **, Number.parseFloat = 4 E4001
    expect(count("E4001")).toBe(4);
  });

  test("managed calls to strict/rt-only numeric primitives and container constructors emit E4001", () => {
    const dir = makeTempDir("triad-managed-strict-only-");
    const file = join(dir, "bad-managed.ts");
    writeFileSync(
      file,
      `
import { Arena, OwnedStruct, Pool, Vec, divTrunc, rem, wrapAdd, wrapMul, wrapSub, type Alloc, type f32 } from "@kw4r3n/triad-core";

export function badManaged(alloc: Alloc): void {
  void divTrunc(10, 3);
  void rem(10, 3);
  void wrapAdd(1, 2);
  void wrapSub(1, 2);
  void wrapMul(1, 2);
  void Vec.create<f32>(alloc, 4);
  void Vec.filled<f32>(alloc, 4, 0);
  void Pool.create<f32>(alloc, 4);
  void Arena.create(alloc, 64);
  void OwnedStruct.create({ x: 1 });
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(res.diagnostics.filter((d) => d.code === "E4001").length).toBe(10);
  });
});

describe("Stage 2A-1: layer hierarchy, rt allocation/recursion, unions, OwnedStruct nesting, and 2A syntax subset", () => {
  test("enforces cross-file and same-file layer calls (E4001), rt allocations (E4004), and rt direct/mutual recursion (E4005)", () => {
    const dir = makeTempDir("triad-layers-");
    const helper = join(dir, "helper.ts");
    writeFileSync(
      helper,
      `
import type { i32 } from "@kw4r3n/triad-core";

export function managedHelper(x: i32): i32 {
  return x + 1;
}
export function strictHelper(x: i32): i32 {
  "use owned";
  return x + 2;
}
export function rtHelper(x: i32): i32 {
  "use rt";
  return x + 3;
}
`,
    );
    const main = join(dir, "main.ts");
    writeFileSync(
      main,
      `
import { Arena, OwnedStruct, Pool, Vec, type Alloc, type Mut, type f32, type i32 } from "@kw4r3n/triad-core";
import { managedHelper, rtHelper, strictHelper } from "./helper.ts";

export function okStrict(x: i32): i32 {
  "use owned";
  if (x <= 0) return rtHelper(x);
  return okStrict(x - 1);
}

export function badStrictCallsManaged(x: i32): i32 {
  "use owned";
  return managedHelper(x);
}

export function badRtCallsStrict(x: i32): i32 {
  "use rt";
  return strictHelper(x) + managedHelper(x);
}

export function badRtOwnedAndPush(v: Vec<f32>, mv: Mut<Vec<f32>>): Vec<f32> {
  "use rt";
  mv.push(1);
  return v;
}

export function badRtAllocCalls(a: Alloc): void {
  "use rt";
  const v1 = Vec.create<f32>(a, 4);
  const v2 = Vec.filled<f32>(a, 4, 0);
  const p = Pool.create<f32>(a, 4);
  const ar = Arena.create(a, 64);
  const os = OwnedStruct.create({ x: 1 });
  void v1; void v2; void p; void ar; void os;
}

export function rtDirectRec(n: i32): i32 {
  "use rt";
  if (n <= 0) return 0;
  return rtDirectRec(n - 1);
}

export function rtMutA(n: i32): i32 {
  "use rt";
  if (n <= 0) return 0;
  return rtMutB(n - 1);
}

export function rtMutB(n: i32): i32 {
  "use rt";
  if (n <= 0) return 0;
  return rtMutA(n - 1);
}
`,
    );

    const res = checkFile(main);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // E4001: badStrictCallsManaged -> managedHelper, badRtCallsStrict -> strictHelper + managedHelper = 3
    expect(res.diagnostics.filter((d) => d.code === "E4001").length).toBe(3);
    // E4004: badRtOwnedAndPush (param v, return Vec, mv.push) + badRtAllocCalls (5 creates + 5 owned locals) >= 8
    expect(res.diagnostics.filter((d) => d.code === "E4004").length).toBeGreaterThanOrEqual(8);
    // E4005: rtDirectRec, rtMutA -> rtMutB, rtMutB -> rtMutA = 3
    expect(res.diagnostics.filter((d) => d.code === "E4005").length).toBe(3);
    // E4006: Alloc param + Vec.create/filled + Pool.create + Arena.create in badRtAllocCalls = 5
    expect(res.diagnostics.filter((d) => d.code === "E4006").length).toBe(5);
  });

  test("validates OwnedStruct nesting, option null/undefined rules, .dispose ban, and rejected 2A syntax", () => {
    const dir = makeTempDir("triad-nesting-syntax-");
    const file = join(dir, "bad-strict.ts");
    writeFileSync(
      file,
      `
import { OwnedStruct, Vec, type Alloc, type OwnedStruct as OS, type Result, type Slice, type f32, type i32 } from "@kw4r3n/triad-core";

export function badNesting(
  _a: Vec<Vec<f32>>,
  _b: OS<{ s: Slice<f32> }>,
  _c: OS<{ v: Vec<f32> | undefined }>,
  _d: OS<{ r: Result<Vec<f32>, i32> }>,
  _e: { x: i32 },
  _f: { readonly x?: i32 },
  _g: i32 | null | undefined,
  _h: i32 | boolean,
): void {
  "use owned";
}

export function badDisposeAndSyntax(alloc: Alloc, pt: { readonly x: i32; readonly y: i32 }): void {
  "use owned";
  const v = Vec.create<f32>(alloc, 4);
  v.dispose();
  v[Symbol.dispose]();
  const { x } = pt;
  void x;
  using u = Vec.create<f32>(alloc, 2);
  void u;
  outer: for (let i: i32 = 0; i < 3; i += 1) {
    if (i === 1) break outer;
  }
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // badDisposeAndSyntax: v.dispose() and v[Symbol.dispose]() -> 2 E4001
    expect(res.diagnostics.filter((d) => d.code === "E4001").length).toBe(2);
    // badNesting (8 invalid types) + destructuring + using + labeled stmt + labeled break = >= 11 E4002
    expect(res.diagnostics.filter((d) => d.code === "E4002").length).toBeGreaterThanOrEqual(11);
  });

  test("validates option T | undefined, Result<Owned, E>, and switch/if/?? narrowing", () => {
    const dir = makeTempDir("triad-unions-ok-");
    const file = join(dir, "unions-ok.ts");
    writeFileSync(
      file,
      `
import { Result, Vec, type Alloc, type f32, type i32, type usize } from "@kw4r3n/triad-core";

type Shape =
  | { readonly kind: "dot"; readonly v: f32 }
  | { readonly kind: "line"; readonly a: f32; readonly b: f32 }
  | { readonly kind: "none" };

export function measure(s: Shape, optA: f32 | undefined, optUndef: f32 | undefined): f32 {
  "use rt";
  const base: f32 = (optA ?? 0) + (optUndef ?? 0);
  switch (s.kind) {
    case "dot":
      return base + s.v;
    case "line":
      return base + s.a + s.b;
    case "none":
      return base;
  }
}

export function makeMaybeVec(alloc: Alloc, n: usize): Result<Vec<f32>, i32> {
  "use owned";
  if (n === 0) return Result.err(-1);
  const v = Vec.filled<f32>(alloc, n, 2);
  return Result.ok(v);
}

export function optOwned(alloc: Alloc, make: boolean): Vec<f32> | undefined {
  "use owned";
  if (!make) return undefined;
  return Vec.create<f32>(alloc, 4);
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics).toEqual([]);
    const q = queryFile(file);
    expect(q.symbols.find((s) => s.name === "measure")?.deterministic).toBe(true);
    expect(q.symbols.find((s) => s.name === "makeMaybeVec")?.deterministic).toBe(false); // takes Alloc
    expect(q.symbols.find((s) => s.name === "optOwned")?.deterministic).toBe(false); // takes Alloc
  });

  test("rejects null types and literals in strict/rt with E4002 guiding to undefined while keeping managed null and Ptr.null<T>() intact", () => {
    const okDir = makeTempDir("triad-null-managed-ptr-ok-");
    const okFile = join(okDir, "ok.ts");
    writeFileSync(
      okFile,
      `
import { Ptr, type i32 } from "@kw4r3n/triad-core";

export function okManagedNull(raw: string | null): boolean {
  const s: string | null = raw === null ? null : raw;
  const box: { readonly v: string } | null = s === null ? null : { v: s };
  return box === null;
}

export function okPtrNull(): boolean {
  "use owned";
  "use unsafe";
  const np = Ptr.null<i32>();
  return np.isNull();
}
`,
    );
    expect(checkFile(okFile).diagnostics).toEqual([]);

    const badDir = makeTempDir("triad-null-strict-bad-");
    const badFile = join(badDir, "bad.ts");
    writeFileSync(
      badFile,
      `
import type { i32 } from "@kw4r3n/triad-core";

function wrapOpt<T>(x: T): T | undefined {
  "use rt";
  return x;
}

export function badNullParam(_a: i32 | null): boolean {
  "use rt";
  return _a === null;
}

export function badNullLiteralAndReturn(): null {
  "use rt";
  const x = null;
  if (x === null) return null;
  return x;
}

export function badWrapNull(): void {
  "use rt";
  const w = wrapOpt<null>(null);
  void w;
}
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e4002s = badRes.diagnostics.filter((d) => d.code === "E4002");
    expect(e4002s.length).toBeGreaterThanOrEqual(7);
    expect(e4002s.every((d) => d.message.includes("undefined"))).toBe(true);
  });
});

describe("Stage 2A-1: user-defined generics, finite monomorphization, and E4010 polymorphic recursion", () => {
  test("accepts generic type aliases, generic strict/rt functions (explicit & inferred args), monomorphic recursion, and finite swaps", () => {
    const dir = makeTempDir("triad-generics-ok-");
    const file = join(dir, "generics-ok.ts");
    writeFileSync(
      file,
      `
import { Vec, type Alloc, type Ref, type Slice, type f32, type i32, type usize } from "@kw4r3n/triad-core";

type Pair<A, B> = { readonly first: A; readonly second: B };
type Maybe<T> = T | undefined;

function firstOr<T>(xs: Ref<Slice<T>>, fallback: T): T {
  "use rt";
  if (xs.length === 0) return fallback;
  return xs.get(0);
}

function countdown<T>(val: T, n: i32): T {
  "use owned";
  if (n <= 0) return val;
  return countdown<T>(val, n - 1);
}

function swapRec<A, B>(a: A, b: B, n: i32): i32 {
  "use owned";
  if (n <= 0) return 0;
  return swapRec<B, A>(b, a, n - 1);
}

export function runAll(alloc: Alloc): f32 {
  "use owned";
  const v = Vec.filled<f32>(alloc, 3, 2.5);
  const a: f32 = firstOr<f32>(v, 0);
  const b: f32 = firstOr(v, a);
  const p: Pair<f32, i32> = { first: a + b, second: countdown<i32>(7, 2) };
  const m: Maybe<i32> = swapRec<i32, f32>(p.second, p.first, 2);
  void m;
  return p.first;
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics).toEqual([]);
  });

  test("rejects direct/mutual polymorphic recursion (E4010), recursive type aliases (E4002/E4010), and invalid monomorphized instantiations (E4002/E2003/E4004)", () => {
    const dir = makeTempDir("triad-generics-bad-");
    const file = join(dir, "generics-bad.ts");
    writeFileSync(
      file,
      `
import { Vec, type Alloc, type f32, type i32, type usize } from "@kw4r3n/triad-core";

type Pair<A, B> = { readonly a: A; readonly b: B };
type Box<T> = { readonly v: T };
type MonoRec = { readonly next: MonoRec | undefined };
type PolyRec<T> = { readonly v: T; readonly next: PolyRec<Pair<T, T>> | undefined };

export function useMonoRec(x: MonoRec): void {
  "use owned";
  void x;
}

export function usePolyRec(x: PolyRec<i32>): void {
  "use owned";
  void x;
}

// Direct polymorphic recursion (uncalled)
export function polyDirect<T>(x: T, n: i32): i32 {
  "use owned";
  if (n <= 0) return 0;
  return polyDirect<Pair<T, T>>({ a: x, b: x }, n - 1);
}

// Mutual polymorphic recursion (called)
function polyMutA<T>(x: T, n: i32): i32 {
  "use owned";
  if (n <= 0) return 0;
  return polyMutB<Box<T>>({ v: x }, n - 1);
}
function polyMutB<U>(x: U, n: i32): i32 {
  "use owned";
  return polyMutA<U>(x, n);
}

export function callPolyMut(): i32 {
  "use owned";
  return polyMutA<i32>(1, 2);
}

// Generic body that fails only when instantiated with non-Copy Owned type
function makeSingle<T>(alloc: Alloc, n: usize): usize {
  "use owned";
  const v = Vec.create<T>(alloc, n);
  return v.length;
}

// Generic rt function instantiated with Owned type (E4004)
function rtIdentity<T>(x: T): T {
  "use rt";
  return x;
}

// Generic numeric mismatch hidden behind <T extends number> (E2003)
function badNumCast<T extends number>(x: T): f32 {
  "use rt";
  return x;
}

export function triggerBadInstantiations(alloc: Alloc): f32 {
  "use owned";
  const badVec = makeSingle<Vec<f32>>(alloc, 2);
  void badVec;
  const owned = Vec.create<f32>(alloc, 2);
  const moved = rtIdentity<Vec<f32>>(owned);
  void moved;
  return badNumCast<i32>(1);
}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // E4010: PolyRec, polyDirect, polyMutA/B (template + call)
    expect(res.diagnostics.filter((d) => d.code === "E4010").length).toBeGreaterThanOrEqual(3);
    // E4002: MonoRec + makeSingle<Vec<f32>>
    expect(res.diagnostics.filter((d) => d.code === "E4002").length).toBeGreaterThanOrEqual(2);
    // E4004: rtIdentity<Vec<f32>>
    expect(res.diagnostics.filter((d) => d.code === "E4004").length).toBeGreaterThanOrEqual(1);
    // E2003: badNumCast<i32>
    expect(res.diagnostics.filter((d) => d.code === "E2003").length).toBe(1);
  });

  test("hardening: compound numeric mismatches, shorthand OwnedStruct/record bypasses, managed aliasing/destructuring bypasses, and OwnedStruct.dispose E6002", () => {
    const dir = makeTempDir("triad-2a1-hardening-1-");
    const file = join(dir, "hardening-1.ts");
    writeFileSync(
      file,
      `
import * as core from "@kw4r3n/triad-core";
import {
  OwnedStruct,
  Result,
  Vec,
  divTrunc,
  ensures,
  requires,
  type Alloc,
  type Handle,
  type OwnedStruct as OS,
  type Pool,
  type Ref,
  type Slice,
  type f32,
  type f64,
  type i32,
  type u8,
} from "@kw4r3n/triad-core";

function takeF32Slice(s: Ref<Slice<f32>>): void {
  "use rt";
  void s;
}

export function compoundNumericMismatches(
  v: Vec<i32>,
  opt: i32 | undefined,
  r: Result<i32, u8>,
  h: Handle<i32>,
  p: Pool<f32>,
): void {
  "use owned";
  takeF32Slice(v);
  const opt2: f32 | undefined = opt;
  const r2: Result<f32, i32> = r;
  const rec1: { readonly x: i32 } = { x: 1 };
  const rec2: { readonly x: f32 } = rec1;
  const v2 = p.get(h);
  void opt2; void r2; void rec2; void v2;
}

export function shorthandAndCreateBypasses(alloc: Alloc, s: Slice<f32>): void {
  "use owned";
  const v = Vec.create<f32>(alloc, 4);
  const badPlain = { v };
  const opt: Vec<f32> | undefined = Vec.create<f32>(alloc, 2);
  const badOwned = OwnedStruct.create({ opt });
  const badCreate = OwnedStruct.create(s);
  void badPlain; void badOwned; void badCreate;
}

export function ensuresAndUnaryPlus(x: f32, a: i32): f32 {
  "use rt";
  ensures((r: i32) => r >= 0);
  const badStrNum: f64 = +"123";
  const okUnaryLit: boolean = (+1) + a > 0;
  void badStrNum; void okUnaryLit;
  return x;
}

export function managedBypasses(alloc: Alloc): void {
  const f = divTrunc;
  void f(10, 3);
  const { create } = Vec;
  void create<f32>(alloc, 4);
  const { divTrunc: dt } = core;
  void dt(10, 3);
  void divTrunc.call(null, 10n, 3n);
}

export function contractOwnedStructDispose(os: OS<{ x: i32 }>): void {
  requires((os.dispose(), true));
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // compoundNumericMismatches (5) + ensures param mismatch (1) + unary +"123" (1) = 7 E2003
    expect(res.diagnostics.filter((d) => d.code === "E2003").length).toBe(7);
    // shorthandAndCreateBypasses: badPlain, badOwned, badCreate = 3 E4002
    expect(res.diagnostics.filter((d) => d.code === "E4002").length).toBe(3);
    // managedBypasses: f=divTrunc, {create}=Vec, {divTrunc:dt}=core, divTrunc.call = 4 E4001
    expect(res.diagnostics.filter((d) => d.code === "E4001").length).toBe(4);
    // contractOwnedStructDispose: E6002
    expect(res.diagnostics.filter((d) => d.code === "E6002").length).toBe(1);
  });

  test("hardening: generic/transitive interface inheritance, transitive Capability rejection, narrowing soundness, omitted return inference, and finite concrete generic recursion", () => {
    const dir = makeTempDir("triad-2a1-hardening-2-");
    const file = join(dir, "hardening-2.ts");
    writeFileSync(
      file,
      `
import { f32, i32, type Capability, type f64, type i32 as I32 } from "@kw4r3n/triad-core";

type Pair<A, B> = { readonly a: A; readonly b: B };
type Box<T> = { readonly v: T };
interface Base<U> { readonly x: U; }
interface Child<T> extends Base<Pair<T, f32>> { readonly y: T; }
interface GrandBase { readonly a: I32; }
interface Mid extends GrandBase { readonly b: I32; }
interface Leaf extends Mid { readonly c: I32; }
interface MyCap extends Capability { readonly id: I32; }
interface SubCap extends MyCap { readonly extra: I32; }

const K_OK = i32(5);
const K_OOB: I32 = 9999999999999;

export function okInterfacesAndNarrowing(
  c: Child<I32>,
  l: Leaf,
  a: I32 | undefined,
  b: I32 | undefined,
  flag: boolean,
): f32 {
  "use rt";
  const baseSum: I32 = l.a + l.b + l.c + c.y + c.x.a + K_OK;
  if (a !== undefined && b !== undefined) {
    let x: I32 | undefined = a;
    if (x === undefined) return 0;
    if (flag) {
      x = 2;
    } else {
      const keepNarrow: I32 = x + b + baseSum;
      void keepNarrow;
    }
  }
  if (a === undefined || b === undefined) return c.x.b;
  let rem: I32 | undefined = a + b;
  let sum: I32 = 0;
  for (; rem !== undefined; rem = undefined) {
    sum += rem;
  }
  if (a !== undefined) {
    void a;
  } else {
    return 0;
  }
  return c.x.b + f32(sum + a);
}

function inferredHelper(x: I32) {
  "use rt";
  return x + 1;
}

export function okInferredCall(x: I32): I32 {
  "use rt";
  return inferredHelper(x) + 1;
}

export function badInferredCall(x: I32): f64 {
  "use rt";
  void K_OOB;
  return inferredHelper(x);
}

export function badSubCap(s: SubCap): I32 {
  "use owned";
  return s.extra;
}

export function finiteConcreteRec<T>(x: T, n: I32): I32 {
  "use owned";
  void x;
  if (n <= 0) return 0;
  return finiteConcreteRec<Box<I32>>({ v: 1 }, n - 1);
}

export function callFiniteRec(): I32 {
  "use owned";
  return finiteConcreteRec<I32>(1, 2);
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // Zero false-positive E4010 on finiteConcreteRec
    expect(res.diagnostics.filter((d) => d.code === "E4010")).toEqual([]);
    // badInferredCall: i32 -> f64 (1 E2003)
    expect(res.diagnostics.filter((d) => d.code === "E2003").length).toBe(1);
    // K_OOB: 1 E2008
    expect(res.diagnostics.filter((d) => d.code === "E2008").length).toBe(1);
    // badSubCap: SubCap -> MyCap -> Capability (1 E4002)
    expect(res.diagnostics.filter((d) => d.code === "E4002").length).toBe(1);
  });

  test("hardening: cross-file rt mutual recursion (E4005), cross-file namespace & generic strict/rt calls, and managed inferred generic instantiation", () => {
    const dir = makeTempDir("triad-2a1-hardening-3-");
    const modB = join(dir, "b.ts");
    const modA = join(dir, "a.ts");
    writeFileSync(
      modB,
      `
import type { Vec, f32, i32 } from "@kw4r3n/triad-core";
import { rtA } from "./a.ts";

export function rtB(n: i32): i32 {
  "use rt";
  if (n <= 0) return 0;
  return rtA(n - 1);
}

export function rtId<T>(x: T): T {
  "use rt";
  return x;
}

export function badCrossDispose<T>(v: Vec<T>): void {
  "use owned";
  v[Symbol.dispose]();
}

export function badCast<T extends number>(x: T): f32 {
  "use rt";
  return x;
}
`,
    );
    writeFileSync(
      modA,
      `
import * as b from "./b.ts";
import { Vec, type Alloc, type f32, type i32 } from "@kw4r3n/triad-core";

export function rtA(n: i32): i32 {
  "use rt";
  if (n <= 0) return 0;
  return b.rtB(n - 1);
}

export function strictNsOk(alloc: Alloc, x: i32): i32 {
  "use owned";
  const v = Vec.create<f32>(alloc, 2);
  b.badCrossDispose<f32>(v);
  return b.rtId<i32>(x);
}

function makeVec(alloc: Alloc): Vec<f32> {
  "use owned";
  return Vec.create<f32>(alloc, 2);
}

export function managedInferredGeneric(alloc: Alloc, n: i32): f32 {
  using v = makeVec(alloc);
  const v2 = b.rtId(v);
  void v2;
  return b.badCast(n);
}
`,
    );
    const res = checkFile(modA);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // Cross-file rt mutual recursion a.rtA -> b.rtB -> a.rtA
    expect(res.diagnostics.filter((d) => d.code === "E4005").length).toBe(1);
    // Cross-file b.badCrossDispose<f32>(v) emits E4001 (not E4003!) for [Symbol.dispose]()
    expect(res.diagnostics.filter((d) => d.code === "E4001").length).toBe(1);
    expect(res.diagnostics.filter((d) => d.code === "E4003")).toEqual([]);
    // Managed inferred b.rtId(v) emits E4004 (owned Vec<f32> in rt)
    expect(res.diagnostics.filter((d) => d.code === "E4004").length).toBeGreaterThanOrEqual(1);
    // Managed inferred b.badCast(n) emits E2003 (i32 vs f32)
    expect(res.diagnostics.filter((d) => d.code === "E2003").length).toBe(1);
  });

  test("regression: queryFile marks recursive use rt (E4005), rt allocation (E4004), and polymorphic recursive (E4010) functions deterministic: false", () => {
    const dir = makeTempDir("triad-2a1-det-regress-");
    const modB = join(dir, "b.ts");
    const modA = join(dir, "a.ts");
    writeFileSync(
      modB,
      `
import type { i32 } from "@kw4r3n/triad-core";
import { crossA } from "./a.ts";

export function crossB(n: i32): i32 {
  "use rt";
  if (n <= 0) return 0;
  return crossA(n - 1);
}
`,
    );
    writeFileSync(
      modA,
      `
import type { Mut, Vec, f32, i32 } from "@kw4r3n/triad-core";
import { crossB } from "./b.ts";

export function pureRt(x: i32): i32 {
  "use rt";
  return x + 1;
}

export function directRecRt(n: i32): i32 {
  "use rt";
  if (n <= 0) return 0;
  return directRecRt(n - 1);
}

export function mutRecA(n: i32): i32 {
  "use rt";
  if (n <= 0) return 0;
  return mutRecB(n - 1);
}

export function mutRecB(n: i32): i32 {
  "use rt";
  if (n <= 0) return 0;
  return mutRecA(n - 1);
}

export function crossA(n: i32): i32 {
  "use rt";
  if (n <= 0) return 0;
  return crossB(n - 1);
}

export function badRtPush(mv: Mut<Vec<f32>>): void {
  "use rt";
  mv.push(1);
}

type Box<T> = { readonly v: T };
export function polyRecFn<T>(x: T, n: i32): i32 {
  "use owned";
  if (n <= 0) return 0;
  return polyRecFn<Box<T>>({ v: x }, n - 1);
}
`,
    );

    const qa = queryFile(modA);
    expect(qa.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(qa.diagnostics.filter((d) => d.code === "E4005").length).toBe(4);
    const byNameA = new Map(qa.symbols.map((s) => [s.name, s]));
    expect(byNameA.get("pureRt")?.deterministic).toBe(true);
    expect(byNameA.get("directRecRt")?.deterministic).toBe(false);
    expect(byNameA.get("mutRecA")?.deterministic).toBe(false);
    expect(byNameA.get("mutRecB")?.deterministic).toBe(false);
    expect(byNameA.get("crossA")?.deterministic).toBe(false);
    expect(byNameA.get("badRtPush")?.deterministic).toBe(false);
    expect(byNameA.get("polyRecFn")?.deterministic).toBe(false);

    const qb = queryFile(modB);
    expect(qb.diagnostics.filter((d) => d.code === "E4005").length).toBe(1);
    expect(qb.symbols.find((s) => s.name === "crossB")?.deterministic).toBe(false);
  });

  test("regression: Phase 3 polymorphic recursion stateKey does not collide across files with identical declaration offsets", () => {
    const dir = makeTempDir("triad-2a1-phase3-crossfile-");
    const modA = join(dir, "a.ts");
    const modB = join(dir, "b.ts");
    // Identical leading byte lengths ensure `mid1` in b.ts and `mid2` in a.ts share the exact same `.pos`.
    writeFileSync(
      modB,
      [
        `import type { i32 } from "@kw4r3n/triad-core";`,
        `import { mid2 } from "./a.ts";`,
        ``,
        `export function mid1<U>(x: U, n: i32) {`,
        `  "use owned";`,
        `  return mid2<U>(x, n);`,
        `}`,
        ``,
      ].join("\n"),
    );
    writeFileSync(
      modA,
      [
        `import type { i32 } from "@kw4r3n/triad-core";`,
        `import { mid1 } from "./b.ts";`,
        ``,
        `export function mid2<V>(x: V, n: i32): i32 {`,
        `  "use owned";`,
        `  return entry<V>(x, n);`,
        `}`,
        ``,
        `type Box<T> = { readonly v: T };`,
        ``,
        `export function entry<T>(x: T, n: i32): i32 {`,
        `  "use owned";`,
        `  if (n <= 0) return 0;`,
        `  return mid1<Box<T>>({ v: x }, n - 1);`,
        `}`,
        ``,
      ].join("\n"),
    );

    const res = checkFile(modA);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(res.diagnostics.filter((d) => d.code === "E4010").length).toBeGreaterThanOrEqual(1);
    const qa = queryFile(modA);
    expect(qa.symbols.find((s) => s.name === "entry")?.deterministic).toBe(false);
  });

  test("regression: forward-called same-file invalid strict/rt fn attributes invalidation to callee (not caller)", () => {
    const dir = makeTempDir("triad-2a1-fwd-invalid-");
    const file = join(dir, "fwd.ts");
    writeFileSync(
      file,
      `
import type { i32 } from "@kw4r3n/triad-core";

export function validCaller(x: i32): i32 {
  "use rt";
  return invalidCallee(x);
}

export function invalidCallee(x: i32 = 1): i32 {
  "use rt";
  return x;
}
`,
    );

    const q = queryFile(file);
    expect(q.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(q.diagnostics.filter((d) => d.code === "E4002").length).toBe(1);
    const byName = new Map(q.symbols.map((s) => [s.name, s]));
    expect(byName.get("validCaller")?.deterministic).toBe(true);
    expect(byName.get("invalidCallee")?.deterministic).toBe(false);
  });

  test("regression: Phase 3 does not emit bogus file-level E4010 for external-only polymorphic recursion", () => {
    const dir = makeTempDir("triad-2a1-ext-poly-");
    const modB = join(dir, "b.ts");
    const modA = join(dir, "a.ts");
    writeFileSync(
      modB,
      `
import type { i32 } from "@kw4r3n/triad-core";
type Box<T> = { readonly v: T };
export function extPoly<U>(x: U, n: i32) {
  "use owned";
  if (n <= 0) return 0;
  return extPoly<Box<U>>({ v: x }, n - 1);
}
`,
    );
    writeFileSync(
      modA,
      `
import type { i32 } from "@kw4r3n/triad-core";
import { extPoly } from "./b.ts";

export function localWrapper<T>(x: T, n: i32): i32 {
  "use owned";
  return extPoly<T>(x, n);
}
`,
    );

    const resA = checkFile(modA);
    expect(resA.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // localWrapper is not itself in a polymorphic cycle; extPoly's E4010 belongs to b.ts, not line 1 of a.ts.
    expect(resA.diagnostics.filter((d) => d.code === "E4010")).toEqual([]);
    const resB = checkFile(modB);
    expect(resB.diagnostics.filter((d) => d.code === "E4010").length).toBe(1);
  });

  test("regression: ?? / ??= / ?: option types, asymmetric numeric mismatches, generic concrete-param inference, and switch fallthrough to default", () => {
    const dir = makeTempDir("triad-2a1-edge-bugs-");
    const okFile = join(dir, "ok.ts");
    writeFileSync(
      okFile,
      `
import type { f32, i32, i64 } from "@kw4r3n/triad-core";

type Ev =
  | { readonly kind: "a"; readonly x: i32 }
  | { readonly kind: "b"; readonly y: f32 };

function withI64<T>(n: i64, x: T): T {
  "use rt";
  void n;
  return x;
}

export function okEdgeCases(
  flag: boolean,
  a: i32 | undefined,
  b: i32 | undefined,
  n: i32,
  ev: Ev,
): i32 {
  "use rt";
  const c1 = a ?? b;
  const c2 = flag ? a : undefined;
  const c3 = flag ? n : b;
  let c4: i32 | undefined = a;
  c4 ??= b;
  const fromGen: i32 = withI64(1n + 2n, n);
  let sum: i32 = fromGen;
  if (c1 !== undefined) sum += c1;
  if (c2 !== undefined) sum += c2;
  if (c3 !== undefined) sum += c3;
  if (c4 !== undefined) sum += c4;
  switch (ev.kind) {
    case "a":
    default:
      if (ev.kind === "a") return sum + ev.x;
      return sum;
  }
}
`,
    );
    const okRes = checkFile(okFile);
    expect(okRes.diagnostics).toEqual([]);

    const badFile = join(dir, "bad.ts");
    writeFileSync(
      badFile,
      `
import type { f32, i32 } from "@kw4r3n/triad-core";

export function badCoalesceChain(a: i32 | undefined, b: f32 | undefined): i32 | undefined {
  "use rt";
  return a ?? b;
}

export function badCoalesceAssign(a: i32 | undefined, b: f32 | undefined): void {
  "use rt";
  let x: i32 | undefined = a;
  x ??= b;
  void x;
}

export function badOptTernary(flag: boolean, a: f32 | undefined, b: i32): void {
  "use rt";
  const x = flag ? a : b;
  void x;
}

export function badCoalesceReturnLit(opt: i32 | undefined): f32 {
  "use rt";
  return opt ?? 0;
}
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // Exactly 1 E2003 per bad function = 4 E2003 total (no spurious second E2003 on literal 0).
    expect(badRes.diagnostics.filter((d) => d.code === "E2003").length).toBe(4);
  });

  test("regressions: unannotated distinct-record ternary (E4002) and strict/rt OwnedStruct readonly stripping (E2005)", () => {
    const dir = makeTempDir("triad-2a1-boost-reg-");
    const okFile = join(dir, "ok.ts");
    writeFileSync(
      okFile,
      `
import { OwnedStruct, type Mut, type Ref, type i32 } from "@kw4r3n/triad-core";

type Ev = { readonly kind: "a"; readonly v: i32 } | { readonly kind: "b"; readonly w: i32 };

export function okAnnotatedTernary(flag: boolean): Ev {
  "use rt";
  const ev: Ev = flag ? { kind: "a", v: 1 } : { kind: "b", w: 2 };
  return ev;
}

function readRo(b: Ref<OwnedStruct<{ readonly x: i32 }>>): i32 {
  "use rt";
  return b.x;
}

function readNestedRo(b: Ref<OwnedStruct<{ readonly inner: OwnedStruct<{ readonly x: i32 }> }>>): i32 {
  "use rt";
  return b.inner.x;
}

function mutNestedRoOuter(b: Mut<OwnedStruct<{ readonly inner: OwnedStruct<{ readonly x: i32 }> }>>): i32 {
  "use rt";
  return b.inner.x;
}

export function okOwnedStructReadonlyWiden(): i32 {
  "use owned";
  const m = OwnedStruct.create<{ x: i32 }>({ x: 10 });
  const v1: i32 = readRo(m);
  const ro: OwnedStruct<{ readonly x: i32 }> = m;
  const nested = OwnedStruct.create({ inner: OwnedStruct.create<{ x: i32 }>({ x: 20 }) });
  return v1 + ro.x + readNestedRo(nested) + mutNestedRoOuter(nested);
}
`,
    );
    expect(checkFile(okFile).diagnostics).toEqual([]);

    const badFile = join(dir, "bad.ts");
    writeFileSync(
      badFile,
      `
import { OwnedStruct, type Mut, type i32 } from "@kw4r3n/triad-core";

export function badUnannotatedTernary(flag: boolean): void {
  "use rt";
  const x = flag ? { a: 1 as i32 } : { b: 2 as i32 };
  const y = flag ? { kind: "a", v: 1 as i32 } : { kind: "b", w: 2 as i32 };
  void x;
  void y;
}

function mutBox(b: Mut<OwnedStruct<{ x: i32 }>>): void {
  "use rt";
  b.x = 9;
}

function mutNested(b: Mut<OwnedStruct<{ inner: OwnedStruct<{ readonly x: i32 }> }>>): i32 {
  "use rt";
  return b.inner.x;
}

function mutDeepNested(
  b: Mut<OwnedStruct<{ readonly mid: OwnedStruct<{ inner: OwnedStruct<{ readonly x: i32 }> }> }>>,
): i32 {
  "use rt";
  return b.mid.inner.x;
}

export function badReadonlyStrip(): void {
  "use owned";
  const ro = OwnedStruct.create<{ readonly x: i32 }>({ x: 1 });
  mutBox(ro);
  const m: OwnedStruct<{ x: i32 }> = ro;
  void m;
  const nested = OwnedStruct.create({ inner: OwnedStruct.create<{ x: i32 }>({ x: 2 }) });
  void mutNested(nested);
  const deep = OwnedStruct.create<{ readonly mid: OwnedStruct<{ inner: OwnedStruct<{ x: i32 }> }> }>({
    mid: OwnedStruct.create({ inner: OwnedStruct.create<{ x: i32 }>({ x: 3 }) }),
  });
  void mutDeepNested(deep);
}
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // 2 E4002 on the two unannotated distinct-record ternaries
    expect(badRes.diagnostics.filter((d) => d.code === "E4002").length).toBe(2);
    // 4 E2005: mutBox(ro), m = ro, mutNested(nested), mutDeepNested(deep)
    expect(badRes.diagnostics.filter((d) => d.code === "E2005").length).toBe(4);
  });

  test("Phase 1 boost regressions: narrowing invalidation (&&/||, do..while/while/for cond, switch fallthrough/tags/case-expr mutations), Pool/Arena Alloc checks, and OwnedStruct reserved handle names", () => {
    const dir = makeTempDir("triad-boost-p1-strict-");

    // 1. Valid cases that must produce 0 diagnostics
    const okFile = join(dir, "p1_ok.ts");
    writeFileSync(
      okFile,
      `
import { Arena, Pool, Vec, i32, panic, type i32 as I32 } from "@kw4r3n/triad-core";

type U =
  | { readonly kind: "a"; readonly a: I32 }
  | { readonly kind: "b"; readonly b: I32 }
  | { readonly kind: "c"; readonly c: I32 };

const TAG_A = "a" as const;

export function okNarrowAndSwitch(x: I32 | undefined, u: U, flag: boolean): I32 {
  "use rt";
  let acc: I32 = 0;
  if (x !== undefined && flag) {
    acc = acc + x;
  }
  switch (u.kind) {
    case TAG_A:
      return acc + u.a;
    case "b":
      return acc + u.b;
    default:
      return acc + u.c;
  }
}

export function okAllocNever(): I32 {
  "use owned";
  const v1 = Vec.create<I32>(panic("v1"), 4);
  const v2 = Vec.filled<I32>(panic("v2"), 4, 1);
  const p = Pool.create<I32>(panic("p"), 4);
  const a = Arena.create(panic("a"), 64);
  return i32(v1.length) + i32(v2.length) + i32(p.capacity) + i32(a.remaining);
}

export function okPlainRecordReservedNames(
  r: { readonly toString: I32; readonly constructor: I32; readonly "__proto__": I32 },
): { readonly toString: I32; readonly constructor: I32; readonly "__proto__": I32 } {
  "use rt";
  return r;
}
`,
    );
    expect(checkFile(okFile).diagnostics).toEqual([]);

    // 2. Unsound narrowing invalidation bugs (all must be rejected!)
    const badNarrowFile = join(dir, "p1_bad_narrow.ts");
    writeFileSync(
      badNarrowFile,
      `
import { type i32 as I32 } from "@kw4r3n/triad-core";

type U =
  | { readonly kind: "a"; readonly a: I32 }
  | { readonly kind: "b"; readonly b: I32 }
  | { readonly kind: "c"; readonly c: I32 };

const TAG_B = "b" as const;

function makeA(): U { "use rt"; return { kind: "a", a: 1 }; }
function makeB(): U { "use rt"; return { kind: "b", b: 2 }; }
function makeC(): U { "use rt"; return { kind: "c", c: 3 }; }
function useI32(n: I32): boolean { "use rt"; return n > 0; }

export function badAndMutateRight(x: I32 | undefined): I32 {
  "use rt";
  if (x !== undefined && (x = undefined) === undefined) {
    return x + 1;
  }
  return 0;
}

export function badOrMutateRight(x: I32 | undefined): I32 {
  "use rt";
  if (x === undefined || (x = undefined) !== undefined) {
    return 0;
  } else {
    return x + 1;
  }
}

export function badNestedAndLeftMut(u: U): I32 {
  "use rt";
  if (u.kind !== "c" && ((u = makeC()).kind === "a" && u.kind !== "b")) {
    return u.a;
  }
  return 0;
}

export function badDoWhileCondMut(x: I32 | undefined, flag: boolean): I32 {
  "use rt";
  if (x !== undefined) {
    do {
      const y: I32 = x + 1;
      void y;
    } while ((x = undefined) === undefined && flag);
  }
  return 0;
}

export function badWhileCondMut(x: I32 | undefined): I32 {
  "use rt";
  if (x !== undefined) {
    while (useI32(x + 1) && (x = undefined) === undefined) {
      return 1;
    }
  }
  return 0;
}

export function badForCondAndBodyMut(x: I32 | undefined, y: I32 | undefined): I32 {
  "use rt";
  if (x !== undefined) {
    for (let i: I32 = 0; (x = undefined) === undefined && i < 1; i++) {
      const bad1: I32 = x + 1;
      void bad1;
    }
  }
  if (y !== undefined) {
    for (let i: I32 = 0; i < 1; i++) {
      y = undefined;
    }
    return y + 1;
  }
  return 0;
}

export function badSwitchCaseFallthrough(u: U): I32 {
  "use rt";
  let t: I32 = 0;
  switch (u.kind) {
    case "a":
      t = 1;
    case "b":
      return t + u.b;
    default:
      return 0;
  }
}

export function badSwitchDefaultFallthrough(u: U): I32 {
  "use rt";
  let t: I32 = 0;
  switch (u.kind) {
    default:
      t = 1;
    case "a":
      return t + u.a;
  }
}

export function badSwitchEmptyDefaultFallthrough(u: U): I32 {
  "use rt";
  switch (u.kind) {
    default:
    case "a":
      return u.a;
  }
}

export function badSwitchFallthroughIntoDefault(u: U): I32 {
  "use rt";
  switch (u.kind) {
    case "a":
      return 1;
    case "b":
      u = makeA();
    default:
      return u.c;
  }
}

export function badSwitchGroupedConstTag(u: U): I32 {
  "use rt";
  switch (u.kind) {
    case "a":
    case TAG_B:
      return u.a;
    default:
      return 0;
  }
}

export function badSwitchGroupedTemplateTag(u: U): I32 {
  "use rt";
  switch (u.kind) {
    case "a":
    case \`b\`:
      return u.a;
    default:
      return 0;
  }
}

export function badSwitchGroupedDynamicTag(u: U, dyn: "a" | "b"): I32 {
  "use rt";
  switch (u.kind) {
    case "a":
    case dyn:
      return u.a;
    default:
      return 0;
  }
}

export function badSwitchMutatingCaseExpr(u: U): I32 {
  "use rt";
  switch (u.kind) {
    case (u = makeB()).kind:
      return 0;
    case "a":
      return u.a;
    default:
      return 0;
  }
}

export function badSwitchFallthroughMutatesOuterOpt(tag: I32, y: I32 | undefined): I32 {
  "use rt";
  if (y !== undefined) {
    switch (tag) {
      case 1:
        y = undefined;
      case 2:
        return y + 1;
      default:
        return 0;
    }
  }
  return 0;
}

export function badSwitchFallthroughThroughEmptyCase(tag: I32, u: U): I32 {
  "use rt";
  if (u.kind === "a") {
    switch (tag) {
      case 1:
        u = makeB();
      case 2:
      case 3:
        return u.a;
      default:
        return 0;
    }
  }
  return 0;
}

export function badSwitchFallthroughOuterIntoDefault(tag: I32, u: U): I32 {
  "use rt";
  if (u.kind === "a") {
    switch (tag) {
      case 1:
        u = makeB();
      default:
        return u.a;
    }
  }
  return 0;
}

export function badNestedSwitchFallthrough(u: U, v: U): I32 {
  "use rt";
  switch (u.kind) {
    case "a":
      switch (v.kind) {
        case "b":
          u = makeB();
        case "c":
          return u.a;
        default:
          return 0;
      }
    default:
      return 0;
  }
}
`,
    );
    const badNarrowRes = checkFile(badNarrowFile);
    // Every single unsound narrowing function above must produce a strict error (E2003/E4002), not silently pass!
    const badNarrowFns = [
      "badAndMutateRight",
      "badOrMutateRight",
      "badNestedAndLeftMut",
      "badDoWhileCondMut",
      "badWhileCondMut",
      "badForCondAndBodyMut",
      "badSwitchCaseFallthrough",
      "badSwitchDefaultFallthrough",
      "badSwitchEmptyDefaultFallthrough",
      "badSwitchFallthroughIntoDefault",
      "badSwitchGroupedConstTag",
      "badSwitchGroupedTemplateTag",
      "badSwitchGroupedDynamicTag",
      "badSwitchMutatingCaseExpr",
      "badSwitchFallthroughMutatesOuterOpt",
      "badSwitchFallthroughThroughEmptyCase",
      "badSwitchFallthroughOuterIntoDefault",
      "badNestedSwitchFallthrough",
    ];
    const qa = queryFile(badNarrowFile);
    const strictDiags = badNarrowRes.diagnostics.filter((d) => d.code.startsWith("E"));
    for (const fnName of badNarrowFns) {
      const sym = qa.symbols.find((s) => s.name === fnName);
      expect(sym, `symbol ${fnName} should exist`).toBeDefined();
      const hit = strictDiags.some(
        (d) => d.range.start.line >= sym!.range.start.line && d.range.start.line <= sym!.range.end.line,
      );
      expect(hit, `expected strict diagnostic inside ${fnName}`).toBe(true);
    }

    // 3. OwnedStruct reserved handle property names (E4002, including via generic type alias!) + Pool/Arena non-Alloc arg (E4002)
    const reservedFile = join(dir, "p1_reserved.ts");
    writeFileSync(
      reservedFile,
      `
import { Arena, OwnedStruct, Pool, i32, type i32 as I32 } from "@kw4r3n/triad-core";

interface BadIface {
  dispose: I32;
}

interface PlainWithDispose {
  readonly dispose: I32;
}

type IdAlias<T> = T;

export function badTypeAnn(
  a: OwnedStruct<{ dispose: I32 }>,
  b: OwnedStruct<{ toString: I32 }>,
  c: OwnedStruct<{ constructor: I32 }>,
  d: OwnedStruct<{ "__proto__": I32 }>,
  e: OwnedStruct<BadIface>,
  f: OwnedStruct<IdAlias<{ readonly toString: I32 }>>,
): void {
  "use owned";
  void a;
  void b;
  void c;
  void d;
  void e;
  void f;
}

export function badInferredCreate(): void {
  "use owned";
  const a = OwnedStruct.create({ dispose: i32(1) });
  const plain: { readonly toString: I32 } = { toString: 2 };
  const b = OwnedStruct.create(plain);
  const p2: PlainWithDispose = { dispose: 3 };
  const c = OwnedStruct.create<IdAlias<PlainWithDispose>>(p2);
  void a;
  void b;
  void c;
}

export function badNonAllocPoolArena(x: I32): void {
  "use owned";
  // @ts-expect-error testing strict E4002 on non-Alloc arg
  const p = Pool.create<I32>(x, 4);
  // @ts-expect-error testing strict E4002 on non-Alloc arg
  const a = Arena.create(x, 64);
  void p;
  void a;
}
`,
    );
    const reservedRes = checkFile(reservedFile);
    expect(reservedRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e4002s = reservedRes.diagnostics.filter((d) => d.code === "E4002");
    // 6 type annotations + 3 OwnedStruct.create (literal + plain record + generic alias) + 2 non-Alloc Pool/Arena = 11 E4002
    expect(e4002s.length).toBe(11);
  });

  test("shorthand property value resolution in managed boundary & ownership checks (and zero false positives on colliding decl/member names)", () => {
    const dir = makeTempDir("triad-shorthand-");
    const file = join(dir, "shorthand.ts");
    writeFileSync(
      file,
      `
import { divTrunc, Vec, type Alloc, type Ref, type Slice, type i32 } from "@kw4r3n/triad-core";

export function genId<T>(x: T): T { "use rt"; return x; }
export function makeV(alloc: Alloc): Vec<i32> { "use owned"; return Vec.create<i32>(alloc, 4); }

export function badShorthandStrictRefs() {
  const a = { divTrunc };
  const b = { Vec };
  const c = { genId };
  return [a, b, c];
}

export function badShorthandBorrowAndCapture(r: Ref<Slice<i32>>, alloc: Alloc, obj: { r: Slice<i32> }) {
  const v = makeV(alloc);
  const escaped = { r };
  const f1 = () => ({ r });
  const f2 = () => ({ v });
  ({ r } = obj);
  return [escaped, f1, f2];
}

export class CollideNames {
  divTrunc = 1;
  get Vec() { return 2; }
  set Vec(_v: number) {}
}
export enum CollideEnum { divTrunc = 1, Vec = 2 }
export const fnExpr = function divTrunc() { return 1; };
export const clsExpr = class Vec {};
`,
    );
    const res = checkFile(file);
    const codes = res.diagnostics.map((d) => ({ code: d.code, line: d.range.start.line, kind: d.data?.kind }));
    // Lines 8-10: E4001 for { divTrunc } and { Vec }, E4003 for { genId }
    expect(codes.some((d) => d.code === "E4001" && d.line === 8)).toBe(true);
    expect(codes.some((d) => d.code === "E4001" && d.line === 9)).toBe(true);
    expect(codes.some((d) => d.code === "E4003" && d.line === 10)).toBe(true);
    // Lines 16-19: borrow-escape, closure-capture (borrow + owned), and shorthand destructuring reassign-borrow
    expect(codes.some((d) => d.code === "E3004" && d.line === 16 && d.kind === "borrow-escape")).toBe(true);
    expect(codes.some((d) => d.code === "E3004" && d.line === 17 && d.kind === "closure-capture")).toBe(true);
    expect(codes.some((d) => d.code === "E3007" && d.line === 18 && d.kind === "closure-capture")).toBe(true);
    expect(codes.some((d) => d.code === "E3004" && d.line === 19 && d.kind === "reassign-borrow")).toBe(true);
    // Lines 23-30: colliding class/enum/accessor/function-expr/class-expr names must produce zero errors
    expect(codes.filter((d) => d.line >= 23)).toEqual([]);
  });

  test("isNumericMismatch catches Ptr/ConstPtr/fn/CHandle/Resource, width-subtyped record/taggedUnion, record->CStruct, CStruct->CStruct, and module const mismatches (E2003)", () => {
    const dir = makeTempDir("triad-num-mismatch-");
    const incDir = join(dir, "include");
    const pcDir = join(dir, "pkgconfig");
    mkdirSync(incDir, { recursive: true });
    mkdirSync(pcDir, { recursive: true });
    writeFileSync(
      join(incDir, "nm_test.h"),
      `#ifndef NM_TEST_H
#define NM_TEST_H
#include <stdint.h>
typedef struct PtI32 { int32_t x; int32_t y; } PtI32;
typedef struct PtF64 { double x; int32_t y; } PtF64;
typedef struct RecI32 { struct RecI32 *next; int32_t v; } RecI32;
typedef struct RecF64 { struct RecF64 *next; double v; } RecF64;
#endif
`,
    );
    writeFileSync(
      join(pcDir, "triad_nm_test.pc"),
      `Name: triad_nm_test\nDescription: test\nVersion: 1.0.0\nCflags: -I${incDir.replaceAll("\\", "/")}\nLibs:\n`,
    );
    writeFileSync(
      join(dir, "nm.c.d.ts"),
      `declare module "c:triad_nm_test:nm_test.h" {
  import type { CStruct, Ptr, f64, i32 } from "@kw4r3n/triad-core";
  export type PtI32 = CStruct<{ x: i32; y: i32 }>;
  export type PtF64 = CStruct<{ x: f64; y: i32 }>;
  export type RecI32 = CStruct<{ next: Ptr<RecI32>; v: i32 }>;
  export type RecF64 = CStruct<{ next: Ptr<RecF64>; v: f64 }>;
}
`,
    );
    const file = join(dir, "mismatches.ts");
    writeFileSync(
      file,
      `
import {
  Resource,
  f64,
  i32,
  type CHandle,
  type ConstPtr,
  type Ptr,
  type f64 as F64,
  type i32 as I32,
} from "@kw4r3n/triad-core";
import type { PtF64, PtI32, RecF64, RecI32 } from "c:triad_nm_test:nm_test.h";

function freePtr(_p: Ptr<F64>): void {
  "use owned";
  "use unsafe";
}

const WIDE_BAD = { x: f64(1.5), extra: i32(2) };
const NARROW_BAD_CONST: { readonly x: I32 } = WIDE_BAD;
const WIDE_TU_BAD: { readonly kind: "a"; readonly x: F64; readonly extra: I32 } = {
  kind: "a",
  x: f64(2.5),
  extra: i32(3),
};
const TU_BAD_CONST:
  | { readonly kind: "a"; readonly x: I32 }
  | { readonly kind: "b"; readonly y: I32 } = WIDE_TU_BAD;

export function badPtr(p: Ptr<F64>): Ptr<I32> {
  "use owned";
  "use unsafe";
  return p;
}

export function badConstPtr(p: ConstPtr<F64>): ConstPtr<I32> {
  "use owned";
  "use unsafe";
  return p;
}

export function badFnPtr(p: Ptr<(x: F64) => I32>): Ptr<(x: I32) => I32> {
  "use owned";
  "use unsafe";
  return p;
}

export function badCHandle(h: CHandle<PtF64>): CHandle<PtI32> {
  "use owned";
  "use unsafe";
  return h;
}

export function badResource(p: Ptr<F64>): void {
  "use owned";
  "use unsafe";
  using _r: Resource<Ptr<I32>> = Resource.own<Ptr<F64>>(p, freePtr);
  void _r;
}

export function badWideRecord(r: { readonly x: F64; readonly extra: I32 }): { readonly x: I32 } {
  "use rt";
  return r;
}

type SmallU =
  | { readonly kind: "a"; readonly x: I32 }
  | { readonly kind: "b"; readonly y: I32 };
type WideU =
  | { readonly kind: "a"; readonly x: F64; readonly extra: I32 }
  | { readonly kind: "b"; readonly y: I32 };

export function badWideRecToTaggedUnion(r: {
  readonly kind: "a";
  readonly x: F64;
  readonly extra: I32;
}): SmallU {
  "use rt";
  return r;
}

export function badWideTaggedUnion(u: WideU): SmallU {
  "use rt";
  return u;
}

export function badRecordToCStruct(r: { readonly x: F64; readonly y: I32 }): PtI32 {
  "use owned";
  "use unsafe";
  return r;
}

export function badWideRecordToCStruct(r: {
  readonly x: F64;
  readonly y: I32;
  readonly extra: I32;
}): PtI32 {
  "use owned";
  "use unsafe";
  return r;
}

export function badCStructToCStruct(p: PtF64): PtI32 {
  "use owned";
  "use unsafe";
  return p;
}

export function badRecursiveCStruct(p: Ptr<RecF64>): Ptr<RecI32> {
  "use owned";
  "use unsafe";
  return p;
}

export function readBadConsts(): I32 {
  "use rt";
  const a = NARROW_BAD_CONST.x;
  const b = TU_BAD_CONST.kind === "a" ? TU_BAD_CONST.x : TU_BAD_CONST.y;
  return a + b;
}

export function okWideRecord(r: { readonly x: I32; readonly extra: F64 }): { readonly x: I32 } {
  "use rt";
  return r;
}
`,
    );
    const origPkgConfig = process.env.PKG_CONFIG_PATH;
    process.env.PKG_CONFIG_PATH = pcDir;
    clearHeaderCheckCache();
    try {
      const res = checkFile(file);
      expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
      const e2003 = res.diagnostics.filter((d) => d.code === "E2003");
      // 12 function mismatches + 2 module const mismatches = 14 E2003 (and 0 for okWideRecord)
      expect(e2003).toHaveLength(14);
      expect(res.diagnostics.filter((d) => d.code !== "E2003")).toEqual([]);
    } finally {
      if (origPkgConfig === undefined) delete process.env.PKG_CONFIG_PATH;
      else process.env.PKG_CONFIG_PATH = origPkgConfig;
      clearHeaderCheckCache();
    }
  });

  test("regression: barrel-reexported namespace imported via named import still enforces managed strict-call monomorphization and E4001/E4003", () => {
    const dir = makeTempDir("triad-2a1-barrel-ns-");
    const strictMod = join(dir, "strict.ts");
    const barrelMod = join(dir, "barrel.ts");
    const mainMod = join(dir, "main.ts");
    writeFileSync(
      strictMod,
      `
import type { f32, i32 } from "@kw4r3n/triad-core";

export function strictAdd(a: i32, b: i32): i32 {
  "use rt";
  return a + b;
}

export function badCast<T extends number>(x: T): f32 {
  "use rt";
  return x;
}

export function rtUnsafe(x: i32): i32 {
  "use rt";
  "use unsafe";
  return x;
}
`,
    );
    writeFileSync(barrelMod, `export * as math from "./strict.ts";\n`);
    writeFileSync(
      mainMod,
      `
import type { f32, i32 } from "@kw4r3n/triad-core";
import { math } from "./barrel.ts";

export function okCall(a: i32, b: i32): i32 {
  return math.strictAdd(a, b);
}

export function badGeneric(n: i32): f32 {
  return math.badCast(n);
}

export function badUnsafe(n: i32): i32 {
  return math.rtUnsafe(n);
}

export function badGenericVal() {
  return math.badCast;
}
`,
    );

    const res = checkFile(mainMod);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // math.badCast(n) triggers monomorphization and detects E2003 (i32 vs f32).
    expect(res.diagnostics.filter((d) => d.code === "E2003").length).toBe(1);
    // math.rtUnsafe(n) triggers E4001 (managed calling rt+unsafe).
    expect(res.diagnostics.filter((d) => d.code === "E4001").length).toBe(1);
    // math.badCast as first-class value triggers E4003.
    expect(res.diagnostics.filter((d) => d.code === "E4003").length).toBe(1);
  });
});
