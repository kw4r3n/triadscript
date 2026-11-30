import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import {
  checkFile as rawCheckFile,
  checkFilesWithStrict as rawCheckFilesWithStrict,
  createTsSession,
  explainCode,
} from "../src/index.ts";
import { resolvePackageEntryFile, safeRealpath } from "../src/ts-host.ts";
import { REPO_ROOT, useSharedTsSession, writeStrictConfig } from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-review-fe-");
const checkFile: typeof rawCheckFile = (file, opts) =>
  rawCheckFile(file, { session: getSession(), ...opts });
const checkFilesWithStrict: typeof rawCheckFilesWithStrict = (files, opts) =>
  rawCheckFilesWithStrict(files, { session: getSession(), ...opts });

function tsDiags(diags: readonly { code: string }[]) {
  return diags.filter((d) => d.code.startsWith("TS"));
}

function byCode<T extends { code: string }>(diags: readonly T[], code: string): T[] {
  return diags.filter((d) => d.code === code);
}

describe("Frontend review regressions (H1-H7, M1-M5)", () => {
  test("H1: detects E1004 on non-keyword any type annotations and local .d.ts/alias calls", () => {
    const dir = makeTempDir("triad-h1-");
    writeStrictConfig(dir);
    writeFileSync(
      join(dir, "ext.d.ts"),
      `export type AnyVal = any;\nexport declare const pd: PropertyDescriptor;\n`,
    );
    const file = join(dir, "h1.ts");
    writeFileSync(
      file,
      `
import { type AnyVal } from "./ext.js";

export function paramIndexedAny(p: PropertyDescriptor["value"]): unknown {
  return p;
}

export const varAliasAny: AnyVal = 1;

export function returnAliasAny(): AnyVal {
  return 1;
}

export class PropAliasAny {
  readonly prop: AnyVal = 1;
}

declare function localAny(): AnyVal;
export const callResult: unknown = localAny();
`,
    );

    const res = checkFile(file);
    expect(tsDiags(res.diagnostics)).toEqual([]);
    const e1004 = byCode(res.diagnostics, "E1004");
    expect(e1004.length).toBeGreaterThanOrEqual(5);
    expect(e1004.every((d) => d.data?.kind === "external-any")).toBe(true);
    // Ensure declaration return annotation line, param line, var line, prop line all report E1004
    const lines = e1004.map((d) => d.range.start.line);
    expect(lines).toContain(4);
    expect(lines).toContain(8);
    expect(lines).toContain(10);
    expect(lines).toContain(15);
    expect(lines).toContain(18);
  });

  test("H2: checks BindingElement/param defaults, ComputedPropertyName expressions, and non-declaring for..of/for..in targets", () => {
    const dir = makeTempDir("triad-h2-");
    const file = join(dir, "h2.ts");
    writeFileSync(
      file,
      `
import { OwnedStruct, Vec, type Alloc, type Ref, type Slice, type i32 } from "@kw4r3n/triad-core";

declare function makeTopVec(): Vec<i32>;

function makeVec(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, 2, 1);
}

// Top-level destructuring owned default -> E3007
const emptyObj: { v?: Vec<i32> } = {};
export const { v: topV = makeTopVec() } = emptyObj;
void topV;

export function badDefaults(
  alloc: Alloc,
  rVec: Ref<Vec<i32>>,
  // Parameter default borrow escape -> E3004
  _pDefault: Slice<i32> = rVec.borrowSlice(0, 1),
  // Destructured parameter default borrow escape -> E3004
  [_bDefault = rVec.borrowSlice(0, 1)]: [Slice<i32>?] = [],
): void {
  // Local destructuring default borrow escape -> E3004
  const [dDefault = rVec.borrowSlice(0, 1)]: [Slice<i32>?] = [];
  // Local destructuring computed key borrow escape -> E3004
  let leaked: Slice<i32> | undefined;
  const { [(leaked = rVec.borrowSlice(0, 1), "x")]: picked } = { x: 1 };
  void _pDefault;
  void _bDefault;
  void dDefault;
  void picked;
  void leaked;
  void alloc;
}

export function badComputedKeys(
  alloc: Alloc,
  rVec: Ref<Vec<i32>>,
): void {
  let escapeSlice: Slice<i32> | undefined;
  // ObjectLiteral computed key -> E3004
  const obj = { [(escapeSlice = rVec.borrowSlice(0, 1), "k")]: 1 };

  // Method & getter computed keys in enclosing scope -> E3004
  class Box1 {
    [(escapeSlice = rVec.borrowSlice(0, 1), "m")](): number {
      return 1;
    }
    get [(escapeSlice = rVec.borrowSlice(0, 1), "g")](): number {
      return 2;
    }
  }

  // Class field computed key capturing owned struct in closure -> E3007
  const makeTagged = (a: Alloc): OwnedStruct<{ readonly tag: "f"; v: Vec<i32> }> =>
    OwnedStruct.create({ tag: "f", v: makeVec(a) });
  using st = makeTagged(alloc);
  const mkBox2 = () => {
    class Box2 {
      readonly [st.tag] = 1;
    }
    return Box2;
  };
  void obj;
  void Box1;
  void mkBox2;
  void escapeSlice;
}

export function badForTargets(
  rSt: Ref<OwnedStruct<{ count: i32; label: string }>>,
): void {
  // Non-declaring for..of identifier write target on Ref field -> E3006
  for (rSt.count of [1 as i32]) {
  }
  // Non-declaring for..of destructuring target on Ref field -> E3006
  for ({ count: rSt.count } of [{ count: 2 as i32 }]) {
  }
  // Non-declaring for..in write target on Ref field -> E3006
  for (rSt.label in { a: 1 }) {
  }
}
`,
    );

    const res = checkFile(file);
    expect(tsDiags(res.diagnostics)).toEqual([]);
    expect(byCode(res.diagnostics, "E3007").length).toBeGreaterThanOrEqual(2);
    expect(byCode(res.diagnostics, "E3004").length).toBeGreaterThanOrEqual(7);
    expect(byCode(res.diagnostics, "E3006").length).toBe(3);
  });

  test("H3: handles explicit this parameters cleanly (no false E3004) and resolves overloads/contracts", () => {
    const dir = makeTempDir("triad-h3-");
    const okFile = join(dir, "ok.ts");
    writeFileSync(
      okFile,
      `
import { requires, Vec, type Alloc, type Ref, type usize, type i32 } from "@kw4r3n/triad-core";

class Helper {
  readLen(this: Helper, r: Ref<Vec<i32>>): usize {
    return r.length;
  }
}

function readTop(this: void, r: Ref<Vec<i32>>): usize {
  return r.length;
}

function pureWithThis(this: void, x: Ref<Vec<i32>>): boolean {
  return x.length > 0;
}

export function validCalls(alloc: Alloc, r: Ref<Vec<i32>>): usize {
  requires(pureWithThis(r));
  using v = Vec.filled<i32>(alloc, 2, 1);
  const h = new Helper();
  return ((h.readLen(r) as number) + (readTop(v) as number)) as usize;
}
`,
    );

    const okRes = checkFile(okFile);
    expect(tsDiags(okRes.diagnostics)).toEqual([]);
    expect(byCode(okRes.diagnostics, "E3004")).toEqual([]);
    expect(byCode(okRes.diagnostics, "E6002")).toEqual([]);

    const badFile = join(dir, "bad.ts");
    writeFileSync(
      badFile,
      `
import { requires, Vec, type Alloc, type Mut, type Ref, type i32 } from "@kw4r3n/triad-core";

class Helper {
  alias(this: Helper, a: Mut<Vec<i32>>, b: Ref<Vec<i32>>): void {
    void a;
    void b;
  }
}

function mutWithThis(this: void, a: Mut<Vec<i32>>, b: Ref<Vec<i32>>): boolean {
  void a;
  void b;
  return true;
}

function overloaded(a: i32): i32;
function overloaded(a: Mut<Vec<i32>>, b: Ref<Vec<i32>>): i32;
function overloaded(_a: i32 | Mut<Vec<i32>>, _b?: Ref<Vec<i32>>): i32 {
  return 0 as i32;
}

export function badCalls(alloc: Alloc, r: Ref<Vec<i32>>): i32 {
  requires(mutWithThis(r as unknown as Mut<Vec<i32>>, r));
  using v = Vec.filled<i32>(alloc, 2, 1);
  const h = new Helper();
  h.alias(v, v);
  return overloaded(v, v);
}
`,
    );

    const badRes = checkFile(badFile);
    expect(tsDiags(badRes.diagnostics)).toEqual([]);
    // requires(mutWithThis(...)) -> E6002 (explicit this skipped in declHasMutParam)
    expect(byCode(badRes.diagnostics, "E6002").length).toBeGreaterThanOrEqual(1);
    // h.alias(v, v) + overloaded(v, v) + requires arg aliasing -> E3005
    expect(byCode(badRes.diagnostics, "E3005").length).toBeGreaterThanOrEqual(2);
  });

  test("H4: invalidating a base tsconfig reloads updated extends options", () => {
    const dir = makeTempDir("triad-h4-");
    const baseCfg = join(dir, "tsconfig.base.json");
    const cfg = join(dir, "tsconfig.json");
    const file = join(dir, "app.ts");

    const baseOpts = {
      target: "ES2024",
      lib: ["ES2024", "ESNext.Disposable"],
      strict: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      types: [],
    };
    writeFileSync(
      baseCfg,
      JSON.stringify({ compilerOptions: { ...baseOpts, strictNullChecks: false } }),
    );
    writeFileSync(
      cfg,
      JSON.stringify({ extends: "./tsconfig.base.json", include: ["./**/*.ts"] }),
    );
    writeFileSync(file, `export const s: string = null;\n`);

    const session = createTsSession();
    try {
      const first = rawCheckFile(file, { session });
      expect(byCode(first.diagnostics, "E7003").length).toBeGreaterThanOrEqual(1);
      expect(tsDiags(first.diagnostics)).toEqual([]);

      writeFileSync(
        baseCfg,
        JSON.stringify({ compilerOptions: { ...baseOpts, strictNullChecks: true } }),
      );
      session.invalidateFiles([baseCfg]);

      const second = rawCheckFile(file, { session });
      expect(byCode(second.diagnostics, "E7003")).toEqual([]);
      expect(tsDiags(second.diagnostics).length).toBeGreaterThanOrEqual(1);
    } finally {
      session.close();
    }
  });

  test("H5: blocks relative extensionless/.js @kw4r3n/triad-core/internal imports and scopes fallback probing", () => {
    const dir = makeTempDir("triad-h5-");
    const file = join(dir, "bypass.ts");
    const relNoExt = relative(dir, join(REPO_ROOT, "packages/core/src/internal")).replace(/\\/g, "/");
    const relJs = `${relNoExt}.js`;
    writeFileSync(
      file,
      `
import * as i1 from "${relNoExt}";
import * as i2 from "${relJs}";
void i1;
void i2;
`,
    );

    const res = checkFile(file);
    expect(byCode(res.diagnostics, "E5003").length).toBe(2);

    // resolvePackageEntryFile fallback scoping on subPath !== "." without exports
    const pkgDir = join(dir, "fake-pkg");
    mkdirSync(join(pkgDir, "dist"), { recursive: true });
    writeFileSync(join(pkgDir, "index.js"), "export const root = 1;\n");
    writeFileSync(join(pkgDir, "dist", "internal.js"), "export const internal = 1;\n");

    expect(resolvePackageEntryFile(pkgDir, "./internal")).toBeUndefined();
    expect(
      resolvePackageEntryFile(pkgDir, "./internal", ["dist/internal.js", "src/internal.ts"]),
    ).toBe(join(pkgDir, "dist", "internal.js"));
  });

  test("H6: rejects Reflect.apply and .bind()() mutation calls inside contracts (E6002)", () => {
    const dir = makeTempDir("triad-h6-");
    const file = join(dir, "h6.ts");
    writeFileSync(
      file,
      `
import { requires, Vec, type Alloc, type Mut, type i32 } from "@kw4r3n/triad-core";

function bump(v: Mut<Vec<i32>>): boolean {
  v.push(1 as i32);
  return true;
}

export function badReflectAndBind(alloc: Alloc, xs: number[]): boolean {
  using v = Vec.filled<i32>(alloc, 1, 0);
  requires(Reflect.apply(xs.push, xs, [1]) > 0);
  requires(Reflect.apply(bump, undefined, [v]));
  requires(xs.push.bind(xs)(1) > 0);
  requires(bump.bind(null)(v));
  return true;
}
`,
    );

    const res = checkFile(file);
    expect(tsDiags(res.diagnostics)).toEqual([]);
    expect(byCode(res.diagnostics, "E6002").length).toBe(4);
  });

  test("H7 & M4: flags module-level state inside non-ambient namespaces (E5002) and sets resource/var & explain kinds", () => {
    const dir = makeTempDir("triad-h7-m4-");
    const file = join(dir, "h7.ts");
    writeFileSync(
      file,
      `
import { OwnedStruct, Vec, type Alloc, type i32 } from "@kw4r3n/triad-core";

declare function mkRes(): OwnedStruct<{ x: i32 }> & Disposable;
declare const _unusedAlloc: Alloc;

export let topLet = 1;
using topRes = mkRes();
void topRes;
void _unusedAlloc;

namespace Outer {
  export let nsLet = 2;
  export var nsVar = 3;
  namespace Inner {
    export let nestedLet = 4;
  }
  void Inner;
}

declare namespace AmbientOk {
  let okInAmbient: number;
}
void Outer;
void Vec;
`,
    );

    const res = checkFile(file);
    expect(tsDiags(res.diagnostics)).toEqual([]);
    const e5002 = byCode(res.diagnostics, "E5002");
    expect(e5002.length).toBe(5);
    expect(e5002.some((d) => d.data?.kind === "var")).toBe(true);
    expect(e5002.some((d) => d.data?.kind === "resource")).toBe(true);

    const e6002Info = explainCode("E6002");
    expect(e6002Info?.kinds?.["forAll-in-contract"]).toBeTruthy();
    expect(e6002Info?.kinds?.["nondet-call"]).toBeTruthy();
  });

  test("M1: catches static/literal forAll access/destructuring for E6004 (computed-key aliasing left to runtime T006)", () => {
    const dir = makeTempDir("triad-m1-m5-");
    const file = join(dir, "m1-m5.ts");
    writeFileSync(
      file,
      `
import { test as triadTest, type Test } from "@kw4r3n/triad-core";

triadTest("static forAll value refs", (t: Test) => {
  const { forAll: fa } = t;
  const fa2 = t["forAll"];
  void fa;
  void fa2;
});
`,
    );

    const res = checkFile(file);
    expect(tsDiags(res.diagnostics)).toEqual([]);
    expect(byCode(res.diagnostics, "E6004").length).toBe(2);
  });

  test("M2: catches mutable tuple OwnedStruct readonly stripping and direct Map/Promise type args (E2005)", () => {
    const dir = makeTempDir("triad-m2-");
    const file = join(dir, "m2.ts");
    writeFileSync(
      file,
      `
import { OwnedStruct, type i32 } from "@kw4r3n/triad-core";

class Base { readonly tag = 0; }
class Sub extends Base { readonly extra = 1; }

type RO = OwnedStruct<{ readonly x: i32 }>;
type RW = OwnedStruct<{ x: i32 }>;

declare const roTuple: [RO];
declare const subMap: Map<string, Sub[]>;
declare const subPromise: Promise<Sub[]>;

export const rwTuple: [RW] = roTuple;
export const baseMap: Map<string, Base[]> = subMap;
export const basePromise: Promise<Base[]> = subPromise;
`,
    );

    const res = checkFile(file);
    expect(tsDiags(res.diagnostics)).toEqual([]);
    expect(byCode(res.diagnostics, "E2005").length).toBe(3);
  });

  test("M3: catches WeakMap/WeakSet and concat/with/toSpliced/Array.of owned escapes (E3007)", () => {
    const dir = makeTempDir("triad-m3-");
    const file = join(dir, "m3.ts");
    writeFileSync(
      file,
      `
import { Vec, type Alloc, type i32 } from "@kw4r3n/triad-core";

function makeVec(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, 1, 0);
}

export function badContainers(alloc: Alloc): void {
  const wm = new WeakMap<Vec<i32>, number>();
  const ws = new WeakSet<Vec<i32>>();
  const arr: Vec<i32>[] = [];

  using v1 = makeVec(alloc);
  using v2 = makeVec(alloc);
  using v3 = makeVec(alloc);
  using v4 = makeVec(alloc);
  using v5 = makeVec(alloc);

  const a1 = arr.concat(v1);
  const a2 = arr.with(0, v2);
  const a3 = arr.toSpliced(0, 0, v3);
  const a4 = Array.of(v4);
  wm.set(v5, 1);

  void wm;
  void ws;
  void a1;
  void a2;
  void a3;
  void a4;
}
`,
    );

    const res = checkFile(file);
    expect(tsDiags(res.diagnostics)).toEqual([]);
    // WeakMap + WeakSet type positions (2) + concat + with + toSpliced + Array.of + wm.set (>= 6)
    expect(byCode(res.diagnostics, "E3007").length).toBeGreaterThanOrEqual(6);
  });

  test("Round 1: E1004 catches mapped/user/function external-any wrappers in callbacks & interfaces and mixed compounds without duplicates", () => {
    const dir = makeTempDir("triad-r1-e1004-");
    writeStrictConfig(dir);
    writeFileSync(join(dir, "ext.d.ts"), `export type ExtAny = any;\n`);

    const badFile = join(dir, "bad.ts");
    writeFileSync(
      badFile,
      `
import { type ExtAny } from "./ext.js";

type Box<T> = { readonly v: T };
type Box2<A, B> = { readonly a: A; readonly b: B };

export function cbRecord(cb: (x: Record<string, ExtAny>) => void): void {
  void cb;
}

export function cbBox(cb: (x: Box<ExtAny>) => void): void {
  void cb;
}

export function cbFn(cb: (x: () => ExtAny) => void): void {
  void cb;
}

export interface IfaceExt {
  m(x: Box<ExtAny>): Box<ExtAny>;
  readonly p: Box<ExtAny>;
  readonly f: () => ExtAny;
}

export const mixedTup: [any, ExtAny] = [1, 2];
export const mixedBox: Box2<any, ExtAny> = { a: 1, b: 2 };
export const mixedUnion: any | ExtAny = 1;
declare function mixedFn(x: any): [any, ExtAny];
export const calledMixed: unknown = mixedFn(1);
`,
    );
    const badRes = checkFile(badFile);
    expect(tsDiags(badRes.diagnostics)).toEqual([]);
    const badExt = byCode(badRes.diagnostics, "E1004").filter(
      (d) => d.data?.kind === "external-any",
    );
    const badLines = badExt.map((d) => d.range.start.line);
    expect(badLines).toContain(7); // cbRecord param x
    expect(badLines).toContain(11); // cbBox param x
    expect(badLines).toContain(15); // cbFn param x
    expect(badLines).toContain(20); // IfaceExt.m param/ret
    expect(badLines).toContain(21); // IfaceExt.p
    expect(badLines).toContain(22); // IfaceExt.f
    expect(badLines).toContain(25); // mixedTup
    expect(badLines).toContain(26); // mixedBox
    expect(badLines).toContain(27); // mixedUnion
    expect(badLines).toContain(28); // mixedFn return

    const noDupFile = join(dir, "no-dup.ts");
    writeFileSync(
      noDupFile,
      `
export const arrAny: Array<any> = [];
export const recAny: Record<string, any> = {};
export const fnAny: () => any = () => 1;
export const objAny: { readonly a: any } = { a: 1 };
`,
    );
    const noDupRes = checkFile(noDupFile);
    expect(tsDiags(noDupRes.diagnostics)).toEqual([]);
    expect(noDupRes.diagnostics.map((d) => [d.code, d.data?.kind])).toEqual([
      ["E1004", "explicit"],
      ["E1004", "explicit"],
      ["E1004", "explicit"],
      ["E1004", "explicit"],
    ]);
  });

  test("Round 1: E2005 catches direct ReadonlyMap/Map/Promise variance without false positives (subclass reverse inference omitted per Tier 2 shortcut)", () => {
    const dir = makeTempDir("triad-r1-e2005-");
    const file = join(dir, "subclasses.ts");
    writeFileSync(
      file,
      `
interface Animal { readonly name: string }
interface Dog extends Animal { bark(): void }

declare const mDog: ReadonlyMap<string, Dog[]>;
declare const tDog: Map<string, [Dog]>;
declare const pDog: Promise<Dog[]>;
declare const mNum: ReadonlyMap<string, number[]>;
declare const pNum: Promise<number[]>;

export const badMap: ReadonlyMap<string, Animal[]> = mDog;
export const badTupleMap: ReadonlyMap<string, [Animal]> = tDog;
export const badPromise: Promise<Animal[]> = pDog;

export const okMap: ReadonlyMap<string, number[]> = mNum;
export const okPromise: Promise<number[]> = pNum;
`,
    );
    const res = checkFile(file);
    expect(tsDiags(res.diagnostics)).toEqual([]);
    const e2005 = byCode(res.diagnostics, "E2005");
    expect(e2005.map((d) => d.range.start.line)).toEqual([11, 12, 13]);
  });

  test("Round 2: E1004 closes generic call typeArgs / defaults / inferred callback leaks and deduplicates nested & local composite TypeNodes", () => {
    const dir = makeTempDir("triad-r2-e1004-");
    writeStrictConfig(dir);
    writeFileSync(
      join(dir, "ext.d.ts"),
      `export type ExtAny = any;\nexport declare function extTakeAny(x: any): void;\n`,
    );

    const badFile = join(dir, "bad.ts");
    writeFileSync(
      badFile,
      `
import { extTakeAny, type ExtAny } from "./ext.js";

function id<T>(x: T): T { return x; }
class Box<T> { constructor(readonly v: T) {} }
function tag<T>(_s: TemplateStringsArray): T { return undefined as unknown as T; }
function inferFromCb<T>(cb: (x: T) => void): T { void cb; return undefined as unknown as T; }
function inferBounded<T extends unknown>(cb: (x: T) => void): T { void cb; return undefined as unknown as T; }

export const c1 = id<PropertyDescriptor["value"]>(1);
export const c2 = id<ExtAny>(1);
export const c3 = new Box<ExtAny>(1);
export const c4 = tag<ExtAny>\`hi\`;
export const c5 = id<ExtAny>;
export function withDefault<T = ExtAny>(x?: T): T | undefined { return x; }
export function withPropDefault<T = PropertyDescriptor["value"]>(x?: T): T | undefined { return x; }
export const c7 = inferFromCb(extTakeAny);
export const c8 = inferBounded(extTakeAny);
export function predExt(x: unknown): x is ExtAny { void x; return true; }
export const noOuterDupFn: () => ExtAny = () => 1;
export const noOuterDupObj: { readonly a: ExtAny } = { a: 1 };
export const mixedTuple: [any, ExtAny] = [1, 2];
`,
    );

    const badRes = checkFile(badFile);
    expect(tsDiags(badRes.diagnostics).filter((d) => d.code !== "TS1005")).toEqual([]);
    const badE1004 = byCode(badRes.diagnostics, "E1004");
    const badLines = badE1004.map((d) => d.range.start.line);
    expect(badLines).toContain(10); // c1 id<PropertyDescriptor["value"]>
    expect(badLines).toContain(11); // c2 id<ExtAny>
    expect(badLines).toContain(12); // c3 new Box<ExtAny>
    expect(badLines).toContain(13); // c4 tag<ExtAny>
    expect(badLines).toContain(14); // c5 id<ExtAny> instantiation
    expect(badLines).toContain(15); // withDefault<T = ExtAny>
    expect(badLines).toContain(16); // withPropDefault<T = PropertyDescriptor["value"]>
    expect(badLines).toContain(17); // inferFromCb(extTakeAny)
    expect(badLines).toContain(18); // inferBounded(extTakeAny)
    expect(badLines).toContain(19); // predExt: x is ExtAny
    expect(badLines.filter((l) => l === 20)).toEqual([20]); // no duplicate on () => ExtAny
    expect(badLines.filter((l) => l === 21)).toEqual([21]); // no duplicate on { readonly a: ExtAny }
    expect(badE1004.filter((d) => d.range.start.line === 22).map((d) => d.data?.kind)).toEqual([
      "external-any",
      "explicit",
    ]);

    const localNoDupFile = join(dir, "local-nodup.ts");
    writeFileSync(
      localNoDupFile,
      `
type LocalAny = any;
function id<T>(x: T): T { return x; }
export const gLocal: unknown = id<any>(1);
export const gAlias: unknown = id<LocalAny>(1);
const arr: LocalAny[] = [];
export const elem0: unknown = arr[0];
export const mappedLocal: { readonly [K in "a"]: any } = { a: 1 };
export const condLocal: number extends string ? any : number = 1;
export const idxLocal: ({ readonly a: any })["a"] = 1;
export function predLocal(x: unknown): x is any { void x; return true; }
`,
    );
    const localRes = checkFile(localNoDupFile);
    expect(tsDiags(localRes.diagnostics)).toEqual([]);
    expect(localRes.diagnostics.every((d) => d.code === "E1004")).toBe(true);
    expect(localRes.diagnostics.filter((d) => d.data?.kind === "explicit").length).toBe(6);
  });

  test("Tier 1: E1004 checks TypeParameter constraints (<T extends ExtAny>) even when unexposed without duplicate diagnostics", () => {
    const dir = makeTempDir("triad-t1-tp-constraint-");
    writeStrictConfig(dir);
    writeFileSync(
      join(dir, "ext.d.ts"),
      `
export type ExtAny = any;
export interface ExtObj { readonly ok: number; readonly a: any; }
export type ExtAnyObjArr = [{ readonly ok: number; readonly bad: any }];
export declare function extVarObj<T extends ExtAnyObjArr>(): { readonly t: [number, ...T] };
`,
    );

    const badFile = join(dir, "bad.ts");
    writeFileSync(
      badFile,
      `
import { type ExtAny, type ExtAnyObjArr, type ExtObj, extVarObj } from "./ext.js";
type Box<T> = { readonly v: T };

export function fnConstraintOnly<T extends ExtAny>(): number { return 1; }
export function fnConstraintUsed<T extends ExtAny>(x: T): T { return x; }
export type AliasConstraintOnly<T extends ExtAny> = number;
export interface IfaceConstraintOnly<T extends ExtAny> { readonly a: number; }
export class ClassConstraintOnly<T extends ExtAny> { readonly a = 1; }
export const arrowConstraintOnly = <T extends ExtAny>(): number => 1;
export function fnPropConstraint<T extends PropertyDescriptor["value"]>(): number { return 1; }
export function fnBoxConstraint<T extends Box<ExtAny>>(): number { return 1; }
export function fnMixedConstraint<T extends [any, ExtAny]>(): number { return 1; }
export function fnExtObjConstraint<T extends ExtObj>(x: T): unknown { let ok = 0; let rest: { readonly a: number } = { a: 0 }; ({ ok, ...rest } = x); return [ok, rest]; }
export function fnExtVarConstraint<T extends ExtAnyObjArr>(): number { let bad = 0; ({ t: [, { bad }] } = extVarObj<T>()); return bad; }
`,
    );

    const badRes = checkFile(badFile);
    expect(tsDiags(badRes.diagnostics)).toEqual([]);
    const badE1004 = byCode(badRes.diagnostics, "E1004");
    expect(badE1004.map((d) => [d.range.start.line, d.data?.kind])).toEqual([
      [5, "external-any"],
      [6, "external-any"],
      [7, "external-any"],
      [8, "external-any"],
      [9, "external-any"],
      [10, "external-any"],
      [11, "external-any"],
      [12, "external-any"],
      [13, "external-any"],
      [13, "explicit"],
      [14, "external-any"],
      [15, "external-any"],
    ]);

    const localFile = join(dir, "local.ts");
    writeFileSync(
      localFile,
      `
type LocalAny = any;
export function localConstraint<T extends LocalAny>(x: T): T { return x; }
export function explicitConstraint<T extends any>(x: T): T { return x; }
`,
    );
    const localRes = checkFile(localFile);
    expect(tsDiags(localRes.diagnostics)).toEqual([]);
    expect(localRes.diagnostics.every((d) => d.code === "E1004")).toBe(true);
    expect(localRes.diagnostics.filter((d) => d.data?.kind === "explicit").length).toBe(2);
    // explicit `<T extends any>` still suppresses secondary errors on its parameter/return `T`
    expect(localRes.diagnostics.filter((d) => d.range.start.line === 4).map((d) => d.data?.kind)).toEqual([
      "explicit",
    ]);
  });

  test("Tier 1: normalizes diagnostic file paths to canonical realpath across overlay, headercheck, and symlinked inputs", () => {
    const dir = makeTempDir("triad-t1-symlink-file-");
    const realDir = join(dir, "real");
    const linkDir = join(dir, "link");
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, linkDir);

    const realCdecl = join(realDir, "bad.c.d.ts");
    writeFileSync(realCdecl, `export const invalidTopLevel = 1;\n`);

    const realApp = join(realDir, "app.ts");
    const relInternal = relative(realDir, join(REPO_ROOT, "packages/core/src/internal")).replace(/\\/g, "/");
    writeFileSync(
      realApp,
      `
import { Ptr, type CType, type usize } from "@kw4r3n/triad-core";
import { NATIVE_HANDLE_SYMBOL } from "${relInternal}";
void NATIVE_HANDLE_SYMBOL;

export function badPtrSize(n: number): usize {
  "use owned";
  "use unsafe";
  var local = n;
  void local;
  return Ptr.sizeOf<CType<"NoSuchStruct">>();
}
`,
    );

    const linkSubApp = join(linkDir, "app.ts");
    const linkFileApp = join(dir, "app-link.ts");
    symlinkSync(realApp, linkFileApp);

    const singleRes = checkFile(linkSubApp);
    expect(tsDiags(singleRes.diagnostics)).toEqual([]);
    const expectedRealApp = safeRealpath(realApp);
    const expectedRealCdecl = safeRealpath(realCdecl);

    const e1001 = byCode(singleRes.diagnostics, "E1001");
    const e2009 = byCode(singleRes.diagnostics, "E2009");
    const e5003 = byCode(singleRes.diagnostics, "E5003");
    const e7002 = byCode(singleRes.diagnostics, "E7002");
    expect(e1001.length).toBe(1);
    expect(e2009.length).toBe(1);
    expect(e5003.length).toBe(1);
    expect(e7002.length).toBe(1);
    expect(singleRes.diagnostics.length).toBe(4);

    expect(e1001[0]!.file).toBe(expectedRealApp);
    expect(e2009[0]!.file).toBe(expectedRealApp);
    expect(e5003[0]!.file).toBe(expectedRealApp);
    expect(e7002[0]!.file).toBe(expectedRealCdecl);
    expect(singleRes.diagnostics.some((d) => d.file.includes(linkDir))).toBe(false);

    const multiRes = checkFilesWithStrict([linkSubApp, linkFileApp, realApp]);
    expect(multiRes.diagnostics.length).toBe(singleRes.diagnostics.length);
    expect(multiRes.diagnostics.every((d) => !d.file.includes(linkDir) && d.file !== linkFileApp)).toBe(
      true,
    );
    expect(multiRes.results.length).toBe(3);
    expect(multiRes.strictByFile.get(resolve(linkSubApp))?.file).toBe(expectedRealApp);
    expect(multiRes.strictByFile.get(resolve(linkFileApp))?.file).toBe(expectedRealApp);
    expect(multiRes.strictByFile.get(resolve(realApp))?.file).toBe(expectedRealApp);
    expect(multiRes.hostsByFile.get(resolve(linkSubApp))).toBeDefined();
    expect(multiRes.hostsByFile.get(resolve(linkFileApp))).toBeDefined();
    expect(multiRes.hostsByFile.get(resolve(realApp))).toBeDefined();
  });
});
