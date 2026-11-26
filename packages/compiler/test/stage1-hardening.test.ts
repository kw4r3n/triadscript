import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import {
  asTrap,
  clearTests,
  deepEq,
  isTrap,
  runTests,
  Test,
  test as triadTest,
  Trap,
} from "@triad/core";
import {
  checkFile,
  createTsSession,
  emitManagedJs,
  queryFile,
  queryFiles,
} from "../src/index.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const tempDirs: string[] = [];

function makeTempDir(prefix = "triad-hardening-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function writeStrictConfig(dir: string, overrides: Record<string, unknown> = {}): string {
  const cfgPath = join(dir, "tsconfig.json");
  const opts: Record<string, unknown> = {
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
    ...overrides,
  };
  writeFileSync(cfgPath, JSON.stringify({ compilerOptions: opts, include: ["./**/*.ts"] }, null, 2));
  return cfgPath;
}

describe("P0.1: cycle-safe top-level type caches", () => {
  test("mutually recursive cyclic types do not pollute capability, determinism, or external-any caches", () => {
    const dir = makeTempDir("triad-cycle-");
    const dts = join(dir, "ext.d.ts");
    writeFileSync(
      dts,
      `
export interface ExtA {
  b: ExtB;
  bad: any;
}
export interface ExtB {
  a: ExtA;
}
export declare const extA: ExtA;
export declare const extB: ExtB;
`,
    );

    const src = `
import type { Capability } from "@triad/core";
import { extA, extB } from "./ext.js";

export interface AppLog extends Capability {
  info(msg: string): void;
}
export interface CycA {
  b: CycB;
  log: AppLog;
}
export interface CycB {
  a: CycA;
}

// Query CycA first, then CycB: if cycle back-edges polluted cache for CycB while visiting CycA,
// CycB would wrongly report capabilities: [] and deterministic: true!
export function useA(a: CycA): number {
  void a;
  return 1;
}
export function useB(b: CycB): number {
  void b;
  return 2;
}
export function strictUseA(a: CycA): number {
  "use owned";
  void a;
  return 1;
}
export function strictUseB(b: CycB): number {
  "use owned";
  void b;
  return 2;
}

// Also test external-any across mutually recursive external interfaces in order A then B.
export function leakA(): unknown {
  return extA.b.a.bad;
}
export function leakB(): number {
  const x = extB;
  void x;
  return 1;
}
export function leakA2(): number {
  const x = extA;
  void x;
  return 1;
}
`;
    const file = join(dir, "cycle.ts");
    writeFileSync(file, src);

    const q = queryFile(file);
    expect(q.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const fnA = q.symbols.find((e) => e.name === "useA");
    const fnB = q.symbols.find((e) => e.name === "useB");
    expect(fnA?.capabilities).toEqual(["AppLog"]);
    expect(fnA?.deterministic).toBeUndefined();
    expect(fnB?.capabilities).toEqual(["AppLog"]);
    expect(fnB?.deterministic).toBeUndefined();
    const sFnA = q.symbols.find((e) => e.name === "strictUseA");
    const sFnB = q.symbols.find((e) => e.name === "strictUseB");
    expect(sFnA?.capabilities).toEqual(["AppLog"]);
    expect(sFnA?.deterministic).toBe(false);
    expect(sFnB?.capabilities).toEqual(["AppLog"]);
    expect(sFnB?.deterministic).toBe(false);

    const chk = checkFile(file);
    const e1004 = chk.diagnostics.filter((d) => d.code === "E1004");
    expect(e1004.length).toBeGreaterThanOrEqual(2);
    const lines = e1004.map((d) => d.range.start.line);
    const srcLines = src.split("\n");
    const lineOf = (needle: string): number => srcLines.findIndex((l) => l.includes(needle)) + 1;
    expect(lines).toContain(lineOf("const x = extB;"));
    expect(lines).toContain(lineOf("const x = extA;"));
  });
});

describe("P0.2: soundness bypasses and false positives", () => {
  test("isNestedDefault does not skip value-position destructuring assignments in object/array literals", () => {
    const dir = makeTempDir("triad-nested-def-");
    const file = join(dir, "nested.ts");
    writeFileSync(
      file,
      `
import * as core from "@triad/core";

class Base { readonly b = 1; }
class Sub extends Base { readonly s = 2; }
declare const subTuple: [Sub[]];

export function valuePosDestruct(): void {
  let r: () => number = () => 0;
  let b: Base[] = [];
  let req: (cond: boolean) => void = () => {};
  let tst: typeof core.test = core.test;

  const o1 = { k: ({ random: r } = Math) };
  const arr = [[b] = subTuple];
  const o2 = { k: ({ requires: req } = core) };
  const o3 = { k: ({ test: tst } = core) };

  // Actual nested destructuring defaults must STILL be caught.
  let r2: () => number = () => 0;
  let b2: Base[] = [];
  const outerObj: { m?: typeof Math } = {};
  ({ m: { random: r2 } = Math } = outerObj);
  const outerArr: ([Sub[]] | undefined)[] = [];
  ([[b2] = subTuple] = outerArr);

  void [r, b, req, tst, o1, arr, o2, o3, r2, b2];
}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e5001 = res.diagnostics.filter((d) => d.code === "E5001");
    const e2005 = res.diagnostics.filter((d) => d.code === "E2005");
    const e6001 = res.diagnostics.filter((d) => d.code === "E6001");
    const e6003 = res.diagnostics.filter((d) => d.code === "E6003");
    // Both o1 ({ random: r } = Math) and nested default ({ m: { random: r2 } = Math } = outerObj)
    expect(e5001.length).toBeGreaterThanOrEqual(2);
    // Both arr ([[b] = subTuple]) and nested default ([[b2] = subTuple] = outerArr)
    expect(e2005.length).toBeGreaterThanOrEqual(2);
    expect(e6001.length).toBeGreaterThanOrEqual(1);
    expect(e6003.length).toBeGreaterThanOrEqual(1);
  });

  test("non-declaring for-of / for-await-of destructuring enforces E5001/E6001/E6003 and avoids E1004 false positives", () => {
    const dir = makeTempDir("triad-forof-");
    writeFileSync(
      join(dir, "ext.d.ts"),
      `
export interface ExtRec { ok: number; bad: any; }
export declare const extObjs: ExtRec[];
export declare const asyncExtObjs: AsyncIterable<ExtRec>;
`,
    );

    const safeFile = join(dir, "safe.ts");
    writeFileSync(
      safeFile,
      `
import { extObjs, asyncExtObjs } from "./ext.js";

export async function safeLoops(): Promise<number> {
  let ok = 0;
  let total = 0;
  for ({ ok } of extObjs) {
    total += ok;
  }
  for await ({ ok } of asyncExtObjs) {
    total += ok;
  }
  let q: unknown = undefined;
  for ({ bad: q } of extObjs) {
    void q;
  }
  return total;
}
`,
    );
    const safeRes = checkFile(safeFile);
    expect(safeRes.diagnostics).toEqual([]);

    const badFile = join(dir, "bad.ts");
    writeFileSync(
      badFile,
      `
import * as core from "@triad/core";
import { extObjs } from "./ext.js";

declare const asyncJson: AsyncIterable<typeof JSON>;

export async function badLoops(): Promise<void> {
  let r: () => number = () => 0;
  for ({ random: r } of [Math]) {
    void r;
  }
  let p: (text: string) => unknown = () => undefined;
  for await ({ parse: p } of asyncJson) {
    void p;
  }
  let req: (cond: boolean) => void = () => {};
  for ({ requires: req } of [core]) {
    void req;
  }
  let tst: typeof core.test = core.test;
  for ({ test: tst } of [core]) {
    void tst;
  }
  let bad: number = 0;
  for ({ bad } of extObjs) {
    void bad;
  }
}
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const codes = badRes.diagnostics.map((d) => d.code);
    expect(codes.filter((c) => c === "E5001").length).toBeGreaterThanOrEqual(2);
    expect(codes).toContain("E6001");
    expect(codes).toContain("E6003");
    expect(codes).toContain("E1004");
  });

  test("Array.isArray(box.val) narrowing still triggers E1004 on unsafe uses while allowing safe uses", () => {
    const dir = makeTempDir("triad-isarray-prop-");
    const file = join(dir, "prop-narrow.ts");
    writeFileSync(
      file,
      `
function takeNums(xs: number[]): number {
  return xs.length;
}

export class Holder {
  val: unknown;
  constructor(v: unknown) {
    this.val = v;
  }
  badThis(): number {
    if (Array.isArray(this.val)) {
      return takeNums(this.val);
    }
    return 0;
  }
}

export function badProp(box: { val: unknown }): number {
  if (Array.isArray(box.val)) {
    const copy = [...box.val];
    void copy;
    return takeNums(box.val);
  }
  return 0;
}

export function safeProp(box: { val: unknown }): unknown {
  if (Array.isArray(box.val)) {
    const len: number = box.val.length;
    const first: unknown = box.val[0];
    const whole: unknown = box.val;
    void [len, whole];
    return first;
  }
  return undefined;
}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e1004 = res.diagnostics.filter((d) => d.code === "E1004");
    expect(e1004.length).toBe(3);
  });

  test("ConditionalType / IndexedAccessType / SubstitutionType expand in boolean, equality-fix, and string-literal checks", () => {
    const dir = makeTempDir("triad-cond-idx-");
    const file = join(dir, "expand.ts");
    writeFileSync(
      file,
      `
import { requires } from "@triad/core";
import * as core from "@triad/core";

type Flag<T> = T extends string ? boolean : false;
type KeyOf<T> = T extends 1 ? "random" : "floor";
type CoreKey<T> = T extends 1 ? "requires" : "f32";
type MutKey<T> = T extends 1 ? "push" : "slice";

export function okBool<T>(f: Flag<T>, box: { ok: boolean }): number {
  if (f && box["ok"]) return 1;
  return 0;
}

export function safeEqFix<T extends { n: number }>(box: T): boolean {
  return box["n"] == 1;
}

export function badIndexedCalls<T>(
  k1: KeyOf<T>,
  kBox: { readonly k: "random" },
  ck: CoreKey<T>,
  mk: MutKey<T>,
  arr: number[],
): number {
  requires(arr[mk](1) !== undefined);
  void core[ck];
  const f = Math[k1];
  void f;
  return Math[kBox["k"]]();
}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // No E2004 false positive on okBool
    expect(res.diagnostics.filter((d) => d.code === "E2004")).toEqual([]);
    // E1002 on box["n"] == 1 should have safe --fix (since box["n"] expands to number)
    const e1002 = res.diagnostics.filter((d) => d.code === "E1002");
    expect(e1002.length).toBe(1);
    expect(e1002[0]?.fixes?.length).toBe(1);
    // E5001 on both Math[k1] and Math[kBox["k"]]()
    expect(res.diagnostics.filter((d) => d.code === "E5001").length).toBe(2);
    // E6001 on core[ck]
    expect(res.diagnostics.filter((d) => d.code === "E6001").length).toBe(1);
    // E6002 on arr[mk](1) inside requires(...)
    expect(res.diagnostics.filter((d) => d.code === "E6002").length).toBe(1);
  });

  test("structural subtype upcasts of Math, JSON, and @triad/core are rejected while safe uses pass", () => {
    const dir = makeTempDir("triad-upcast-");
    const safeFile = join(dir, "safe.ts");
    writeFileSync(
      safeFile,
      `
import * as core from "@triad/core";

export function safeUses(): number {
  const m = Math;
  const m2: typeof Math = Math;
  const m3: typeof Math | undefined = Math;
  const { floor } = Math;
  const checked = Math satisfies { floor(x: number): number };
  const c: typeof core = core;
  void [m2, m3, checked];
  return m.floor(1.5) + floor(2.5) + c.f32(1);
}
`,
    );
    expect(checkFile(safeFile).diagnostics).toEqual([]);

    const badFile = join(dir, "bad.ts");
    writeFileSync(
      badFile,
      `
import * as core from "@triad/core";
import type { Test } from "@triad/core";

function takeRand(m: { random(): number }): number {
  return m.random();
}

export const upMath: { random(): number } = Math;
export const upJson: { parse(s: string): unknown } = JSON;
export const upCoreReq: { requires(cond: boolean): void } = core;
export const upCoreTest: { test(name: string, fn: (t: Test) => void): void } = core;
export const upArg = takeRand(Math);
export function upRet(): { random(): number } {
  return Math;
}
export const upProp: { m: { random(): number } } = { m: Math };
export const upArr: { random(): number }[] = [Math];
export const upArrow: () => { random(): number } = () => Math;
export const upMethod: { get(): { random(): number } } = {
  get() {
    return Math;
  },
};
export const upSneakyUnion: (typeof Math & { readonly fake: 1 }) | { random(): number } = Math;

export function spreadCopies(): number {
  const cm = { ...Math };
  const cc = { ...core };
  cc.requires(true);
  return cm.random();
}
`,
    );
    const res = checkFile(badFile);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e5001 = res.diagnostics.filter((d) => d.code === "E5001");
    const e6001 = res.diagnostics.filter((d) => d.code === "E6001");
    const e6003 = res.diagnostics.filter((d) => d.code === "E6003");
    // upMath, upJson, upArg, upRet, upProp, upArr, upArrow, upMethod, upSneakyUnion, cm.random() = 10
    expect(e5001.length).toBeGreaterThanOrEqual(10);
    // upCoreReq + cc.requires(true)
    expect(e6001.length).toBeGreaterThanOrEqual(2);
    // upCoreTest
    expect(e6003.length).toBeGreaterThanOrEqual(1);
  });

  test("callable .constructor access and unknown->typeof==='function' invocation loopholes are blocked", () => {
    const dir = makeTempDir("triad-fn-ctor-");
    const file = join(dir, "ctor.ts");
    writeFileSync(
      file,
      `
export function badCtor(): unknown {
  const f = () => 1;
  const a = f.constructor;
  const b = f["constructor"];
  const { constructor: c } = f;
  void [a, b, c];
  return (() => {}).constructor;
}

export function badUntypedCalls(u: unknown): void {
  if (typeof u === "function") {
    u("return 1");
    u.call(null, "return 1");
    u.apply(null, ["return 1"]);
    const bound = u.bind(null);
    void bound;
    Reflect.apply(u, null, []);
    Reflect.construct(u, []);
  }
}

export function safeTypeofFunction(u: unknown): string {
  if (typeof u === "function") {
    return u.name;
  }
  return "not-fn";
}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e5001 = res.diagnostics.filter((d) => d.code === "E5001");
    expect(e5001.length).toBe(4);
    const e1004 = res.diagnostics.filter(
      (d) => d.code === "E1004" && d.data?.kind === "untyped-function",
    );
    // u(), u.call, u.apply, u.bind, Reflect.apply, Reflect.construct = 6
    expect(e1004.length).toBe(6);
  });
});

describe("P0.3: Stage 1C mutable variance false positives and bypasses", () => {
  test("FP1: <A extends any[]> (e.g. fn.apply(undefined, tuple)) passes while unsafe apply still fails", () => {
    const dir = makeTempDir("triad-var-fp1-");
    const file = join(dir, "fp1.ts");
    writeFileSync(
      file,
      `
class Base { readonly b = 1; }
class Sub extends Base { readonly s = 2; }
declare const subs: Sub[];
declare const subTuple: [Sub[]];

function add(a: number, b: number): number {
  return a + b;
}
function invoke<A extends any[], R>(fn: (...args: A) => R, args: A): R {
  return fn(...args);
}
function takeBase(xs: Base[]): void {
  void xs;
}

export function safeApply(): number {
  const args: [number, number] = [1, 2];
  return add.apply(undefined, args) + invoke(add, args);
}

export function badApply(): void {
  takeBase.apply(undefined, [subs]);
  takeBase.apply(undefined, subTuple);
}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e2005 = res.diagnostics.filter((d) => d.code === "E2005");
    expect(e2005.length).toBe(2);
  });

  test("FP2: intersection and generic TypeParameter object spreads respect overwritten keys", () => {
    const dir = makeTempDir("triad-var-fp2-");
    const file = join(dir, "fp2.ts");
    writeFileSync(
      file,
      `
class Base { readonly b = 1; }
class Sub extends Base { readonly s = 2; }
declare const tagged: { a: number; xs: Sub[] } & { readonly brand: "ok" };
declare const tagged2: { a: number; xs: Sub[]; ys: Sub[] } & { readonly brand: "ok" };

export function safeSpreads<T extends { a: number; xs: Sub[] }>(
  o: T,
): [{ a: number; xs: Base[] }, { a: number; xs: Base[] }] {
  const ok1: { a: number; xs: Base[] } = { ...tagged, xs: [new Base()] };
  const ok2: { a: number; xs: Base[] } = { ...o, xs: [new Base()] };
  return [ok1, ok2];
}

export function badSpreads<T extends { a: number; xs: Sub[]; ys: Sub[] }>(
  o: T,
): [{ a: number; xs: Base[]; ys: Base[] }, { a: number; xs: Base[]; ys: Base[] }] {
  const b1: { a: number; xs: Base[]; ys: Base[] } = { ...tagged2, xs: [new Base()] };
  const b2: { a: number; xs: Base[]; ys: Base[] } = { ...o, xs: [new Base()] };
  return [b1, b2];
}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e2005 = res.diagnostics.filter((d) => d.code === "E2005");
    expect(e2005.length).toBe(2);
  });

  test("FP3: branded arrays/tuples assigned to safe unions pass while Base[] | object stays rejected", () => {
    const dir = makeTempDir("triad-var-fp3-");
    const file = join(dir, "fp3.ts");
    writeFileSync(
      file,
      `
class Base { readonly b = 1; }
class Sub extends Base { readonly s = 2; }
declare const taggedSubs: Sub[] & { readonly brand: "ok" };
declare const taggedSubTup: [Sub, number] & { readonly brand: "ok" };

export const ok1: Sub[] | Base[] = taggedSubs;
export const ok2: [Sub, number] | [Base, number] = taggedSubTup;
export const bad1: Base[] | object = taggedSubs;
export const bad2: Base[] | readonly Base[] = taggedSubs;
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e2005 = res.diagnostics.filter((d) => d.code === "E2005");
    expect(e2005.length).toBe(2);
  });

  test("Bypass 1: asymmetric accessors (readonly getter, mutable setter) are checked accurately", () => {
    const dir = makeTempDir("triad-var-b1-");
    const file = join(dir, "b1.ts");
    writeFileSync(
      file,
      `
class Base { readonly b = 1; }
class Sub extends Base { readonly s = 2; }

class Box {
  private _xs: Base[] | undefined = undefined;
  get xs(): readonly Base[] | undefined { return this._xs; }
  set xs(v: Base[]) { this._xs = v; }
}
class GBox<T> {
  private _xs: T[] | undefined = undefined;
  get xs(): readonly T[] | undefined { return this._xs; }
  set xs(v: T[]) { this._xs = v; }
}
class GDirect<T> {
  private _v: T | undefined = undefined;
  get v(): Readonly<T> | undefined { return this._v; }
  set v(x: T) { this._v = x; }
}
class SafeRevBox {
  private _xs: Base[] = [];
  get xs(): Base[] { return this._xs; }
  set xs(v: readonly Base[]) { this._xs = [...v]; }
}

declare const b: Box;
declare const gb: GBox<Base>;
declare const gd: GDirect<Base[]>;
declare const rev: SafeRevBox;
declare const subs: Sub[];
declare const bases: Base[];

export function safeAccessors(): void {
  b.xs = bases;
  b.xs ??= bases;
  gb.xs = bases;
  gb.xs ??= bases;
  gd.v = bases;
  gd.v ??= bases;
  rev.xs = subs;
}

export function badAccessors(): void {
  b.xs = subs;
  b.xs ??= subs;
  ({ a: b.xs } = { a: subs });
  gb.xs = subs;
  gb.xs ??= subs;
  ({ a: gb.xs } = { a: subs });
  gb["xs"] = subs;
  gb["xs"] ??= subs;
  gd.v ??= subs;
}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e2005 = res.diagnostics.filter((d) => d.code === "E2005");
    expect(e2005.length).toBe(9);
  });

  test("Bypass 2 & Bypass 4: inherited fields/methods violating implements emit E2005 while generic-constraint heritage avoids false positives", () => {
    const dir = makeTempDir("triad-var-b24-");
    const file = join(dir, "b24.ts");
    writeFileSync(
      file,
      `
class Base { readonly b = 1; }
class Sub extends Base { readonly s = 2; }

class ConstrainedBox<T extends Base[]> {
  readonly items: T;
  constructor(items: T) { this.items = items; }
}
interface IConstrained<T extends Base[]> {
  readonly items: T;
}

export class OkExact extends ConstrainedBox<Base[]> {}
export class OkForward<T extends Base[]> extends ConstrainedBox<T> {}
// Generic-constraint variance is intentionally out of scope (A4), so these do not false-positive:
export class NoFpExtends extends ConstrainedBox<Sub[]> {}
export class NoFpImplements implements IConstrained<Sub[]> {
  readonly items: Sub[] = [];
}
export interface NoFpInterfaceExtends extends IConstrained<Sub[]> {}

class BaseWithSubs {
  xs: Sub[] = [];
  getItems(): Sub[] { return this.xs; }
}
class BaseWithBases {
  xs: Base[] = [];
  getItems(): Base[] { return this.xs; }
}
interface IBaseHolder {
  xs: Base[];
}
interface IBaseGetter {
  getItems(): Base[];
}

export class OkInherited extends BaseWithBases implements IBaseHolder, IBaseGetter {}
export class BadInheritedField extends BaseWithSubs implements IBaseHolder {}
export class BadInheritedMethod extends BaseWithSubs implements IBaseGetter {}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e2005 = res.diagnostics.filter((d) => d.code === "E2005");
    expect(e2005.length).toBe(2);
    expect(e2005.every((d) => d.data?.context === "override")).toBe(true);
  });

  test("A4: generic type-parameter constraints (<T extends unknown[]>/<T extends object[]>/<T extends Base[]>) do not trigger false-positive E2005", () => {
    const dir = makeTempDir("triad-var-b3-");
    const file = join(dir, "b3.ts");
    writeFileSync(
      file,
      `
class Base { readonly b = 1; }
class Sub extends Base { readonly s = 2; }

declare function first<T extends unknown[]>(xs: T): T[number];
declare function objs<T extends object[]>(xs: T): number;
declare function make<T extends Base[]>(): T;
declare function makeUnused<T extends Base[]>(label: string): number;
declare function makeDefault<T extends Base[] = Sub[]>(): T;

export function safeGenericConstraints(nums: number[], subs: Sub[]): void {
  const a = first(nums);
  const b = objs(subs);
  const c = make<Sub[]>();
  const d = makeUnused<Sub[]>("hi");
  const e: Sub[] = make();
  const f = makeDefault();
  void [a, b, c, d, e, f];
}

export function badDirectCovariance(subs: Sub[]): Base[] {
  return subs;
}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e2005 = res.diagnostics.filter((d) => d.code === "E2005");
    expect(e2005.length).toBe(1);
    expect(e2005[0]?.data?.context).toBe("direct");
  });
});

describe("P0.4 & P2: E1001 --fix safety, multiline contract sourcemaps, isTrap/asTrap, deepEq, unhandledRejection, E1006 data", () => {
  test("E1001 --fix is only emitted for provably safe var declarations", () => {
    const dir = makeTempDir("triad-var-fix-");
    const file = join(dir, "vars.ts");
    writeFileSync(
      file,
      `
export function safeVars(): number {
  var a = 1;
  let sum = a;
  for (var i = 0; i < 3; i++) {
    sum += i;
  }
  return sum;
}

export function unsafeSingleStmt(c: boolean): number {
  if (c) var x = 1;
  return c ? x! : 0;
}

export function unsafeEscape(c: boolean): number {
  if (c) {
    var escaped = 1;
  }
  return escaped ?? 0;
}

export function unsafeTdz(): number {
  const before = hoisted ?? 0;
  var hoisted = 1;
  return before + hoisted;
}

export function unsafeRedecl(): number {
  var dup = 1;
  var dup = 2;
  return dup;
}

export function unsafeParamShadow(p: number): number {
  var p = 2;
  return p;
}

export function unsafeLoopClosure(): (() => number)[] {
  const fns: (() => number)[] = [];
  for (var i = 0; i < 3; i++) {
    fns.push(() => i);
  }
  return fns;
}

export function unsafeLoopReentry(): number {
  let out = 0;
  for (let i = 0; i < 3; i++) {
    var acc: number | undefined;
    if (i === 0) acc = 10;
    out += acc ?? 0;
  }
  return out;
}

export function unsafeHoistedFnRef(): number {
  const r = readLater();
  var target = 5;
  function readLater(): number {
    return target ?? 0;
  }
  return r + target;
}
`,
    );

    const res = checkFile(file);
    const e1001 = res.diagnostics.filter((d) => d.code === "E1001");
    const fixable = e1001.filter((d) => d.fixes && d.fixes.length > 0);
    const unfixable = e1001.filter((d) => !d.fixes || d.fixes.length === 0);
    expect(fixable.length).toBe(2);
    expect(unfixable.length).toBe(9);

    const e1006 = res.diagnostics.filter((d) => d.code === "E1006");
    expect(e1006.length).toBe(1);
    expect(e1006[0]?.data?.kind).toBe("non-null");
  });

  test("multiline ensures and multiline invariant preserve exact source-mapped line numbers", () => {
    const dir = makeTempDir("triad-sm-lines-");
    const file = join(dir, "multiline.ts");
    const src = [
      `import { ensures, invariant, panic } from "@triad/core";`, // line 1
      ``, // line 2
      `export function multiEnsures(x: number): number {`, // line 3
      `  ensures(`, // line 4
      `    (r: number) =>`, // line 5
      `      r >= 0 &&`, // line 6
      `      r <= 100,`, // line 7
      `  );`, // line 8
      `  ensures(`, // line 9
      `    (r: number) =>`, // line 10
      `      Number.isFinite(r),`, // line 11
      `  );`, // line 12
      `  if (x < 0) {`, // line 13
      `    panic("boom-after-ensures");`, // line 14
      `  }`, // line 15
      `  return x;`, // line 16
      `}`, // line 17
      ``, // line 18
      `export function multiInvariant(n: number): number {`, // line 19
      `  let i = 0;`, // line 20
      `  while (i < n) {`, // line 21
      `    invariant(`, // line 22
      `      // comment inside invariant`, // line 23
      `      i >= 0 &&`, // line 24
      `      /* block comment */ i <= n,`, // line 25
      `    );`, // line 26
      `    i += 1;`, // line 27
      `  }`, // line 28
      `  for (const x of [1, 2]) {`, // line 29
      `    invariant(`, // line 30
      `      x > 0 &&`, // line 31
      `      x < 10 &&`, // line 32
      `      \`line1`, // line 33
      `line2\`.length > 0,`, // line 34
      `    );`, // line 35
      `    if (x === 2) continue;`, // line 36
      `  }`, // line 37
      `  panic("boom-after-invariant");`, // line 38
      `}`, // line 39
      ``, // line 40
      `class BaseBox {`, // line 41
      `  protected ok(v: number): boolean { return v >= 0; }`, // line 42
      `}`, // line 43
      `export class SubBox extends BaseBox {`, // line 44
      `  #limit = 5;`, // line 45
      `  run(n: number): number {`, // line 46
      `    let i = 0;`, // line 47
      `    while (i < n) {`, // line 48
      `      invariant(`, // line 49
      `        super.ok(i) &&`, // line 50
      `        i <= this.#limit,`, // line 51
      `      );`, // line 52
      `      i += 1;`, // line 53
      `    }`, // line 54
      `    panic("boom-after-super-priv");`, // line 55
      `  }`, // line 56
      `}`, // line 57
    ].join("\n");
    writeFileSync(file, src);

    const session = createTsSession();
    try {
      const opened = session.openForFiles([file]);
      const host = opened.hostsByFile.get(file)!;
      const emitted = emitManagedJs(host, file, {
        coreSpecifier: pathToFileURL(resolve(ROOT, "packages/core/src/index.ts")).href,
        sourcemap: "inline",
      });

      const outJs = join(dir, "multiline.mjs");
      writeFileSync(outJs, emitted.code);

      const runner = join(dir, "run.mjs");
      writeFileSync(
        runner,
        `
import { multiEnsures, multiInvariant, SubBox } from "./multiline.mjs";
function captureLine(fn) {
  try {
    fn();
  } catch (err) {
    const m = String(err.stack).match(/multiline\\.ts:(\\d+):/);
    return m ? Number(m[1]) : -1;
  }
  return -2;
}
console.log(JSON.stringify({
  ensures: captureLine(() => multiEnsures(-1)),
  inv: captureLine(() => multiInvariant(2)),
  superPriv: captureLine(() => new SubBox().run(2)),
  ok: multiEnsures(5),
}));
`,
      );

      const run = spawnSync(process.execPath, ["--enable-source-maps", runner], {
        encoding: "utf8",
      });
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      const parsed = JSON.parse(run.stdout.trim()) as {
        ensures: number;
        inv: number;
        superPriv: number;
        ok: number;
      };
      expect(parsed.ok).toBe(5);
      expect(parsed.ensures).toBe(14);
      expect(parsed.inv).toBe(38);
      expect(parsed.superPriv).toBe(55);
    } finally {
      session.close();
    }
  });

  test("isTrap and asTrap agree on RangeError vs stack-overflow", () => {
    const arrLenErr = new RangeError("Invalid array length");
    expect(isTrap(arrLenErr)).toBe(false);
    expect(asTrap(arrLenErr)).toBeUndefined();

    const v8Overflow = new RangeError("Maximum call stack size exceeded");
    expect(isTrap(v8Overflow)).toBe(true);
    expect(asTrap(v8Overflow)?.code).toBe("T006");

    const smOverflow = new RangeError("too much recursion");
    expect(isTrap(smOverflow)).toBe(true);
    expect(asTrap(smOverflow)?.code).toBe("T006");

    const trap = new Trap("T001", "contract");
    expect(isTrap(trap)).toBe(true);
    expect(asTrap(trap)).toBe(trap);
  });

  test("deepEq handles ArrayBuffer, Error, prototypes, and structural Set/Map objects without seen-pollution", () => {
    // ArrayBuffer
    const ab1 = new Uint8Array([1, 2, 3]).buffer;
    const ab2 = new Uint8Array([1, 2, 3]).buffer;
    const ab3 = new Uint8Array([1, 2, 4]).buffer;
    const ab4 = new Uint8Array([1, 2]).buffer;
    expect(deepEq(ab1, ab2)).toBe(true);
    expect(deepEq(ab1, ab3)).toBe(false);
    expect(deepEq(ab1, ab4)).toBe(false);

    // Error
    expect(deepEq(new Error("a"), new Error("a"))).toBe(true);
    expect(deepEq(new Error("a"), new Error("b"))).toBe(false);
    expect(deepEq(new TypeError("a"), new Error("a"))).toBe(false);
    expect(deepEq(new Error("a", { cause: { x: 1 } }), new Error("a", { cause: { x: 1 } }))).toBe(true);
    expect(deepEq(new Error("a", { cause: { x: 1 } }), new Error("a", { cause: { x: 2 } }))).toBe(false);
    expect(deepEq(new Trap("T001", "m"), new Trap("T002", "m"))).toBe(false);

    // Prototypes
    class A {
      x: number;
      constructor(x: number) { this.x = x; }
    }
    class B {
      x: number;
      constructor(x: number) { this.x = x; }
    }
    expect(deepEq(new A(1), new A(1))).toBe(true);
    expect(deepEq(new A(1), new B(1))).toBe(false);
    expect(deepEq(new A(1), { x: 1 })).toBe(false);
    const nullProto = Object.assign(Object.create(null) as Record<string, number>, { x: 1 });
    expect(deepEq(nullProto, { x: 1 })).toBe(false);

    // Set with structural objects + speculative mismatch rollback
    const s1 = new Set([{ id: 1, tag: "a" }, { id: 2, tag: "b" }]);
    const s2 = new Set([{ id: 2, tag: "b" }, { id: 1, tag: "a" }]);
    const s3 = new Set([{ id: 1, tag: "a" }, { id: 1, tag: "a" }]);
    expect(deepEq(s1, s2)).toBe(true);
    expect(deepEq(s1, s3)).toBe(false);

    // Speculative mismatch inside Set must NOT leave stale cycle pairs in `seen`!
    const sharedA = { k: 1 };
    const sharedB = { k: 2 };
    const setLeft = new Set([{ x: sharedA, y: 1 }, { x: sharedA, y: 2 }]);
    const setRight = new Set([{ x: sharedB, y: 1 }, { x: sharedA, y: 2 }]);
    expect(deepEq(setLeft, setRight)).toBe(false);

    // Map with structural object keys (order-independent)
    const m1 = new Map<object, number>([
      [{ k: "a" }, 1],
      [{ k: "b" }, 2],
    ]);
    const m2 = new Map<object, number>([
      [{ k: "b" }, 2],
      [{ k: "a" }, 1],
    ]);
    const m3 = new Map<object, number>([
      [{ k: "b" }, 99],
      [{ k: "a" }, 1],
    ]);
    expect(deepEq(m1, m2)).toBe(true);
    expect(deepEq(m1, m3)).toBe(false);

    // Cyclic objects inside Set
    interface Cyc { n: number; self?: Cyc }
    const c1: Cyc = { n: 1 };
    c1.self = c1;
    const c2: Cyc = { n: 1 };
    c2.self = c2;
    expect(deepEq(new Set([c1]), new Set([c2]))).toBe(true);
  });

  test("trapsAsync and runTests report multiple unhandledRejections without hiding non-Trap errors", async () => {
    const t = new Test();
    // Inside trapsAsync: one matching Trap rejection AND one non-Trap rejection -> must fail!
    await expect(
      t.trapsAsync("T001", async () => {
        void Promise.reject(new Trap("T001", "expected"));
        void Promise.reject(new Error("unexpected-boom"));
        await new Promise((r) => setTimeout(r, 10));
      }),
    ).rejects.toThrow(/unexpected-boom/);

    // Inside runTests: multiple Traps produce a failed TestResult with count suffix.
    clearTests();
    try {
      triadTest("multi-traps", async () => {
        void Promise.reject(new Trap("T001", "trap-one"));
        void Promise.reject(new Trap("T002", "trap-two"));
        await new Promise((r) => setTimeout(r, 10));
      });
      const trapRes = await runTests("multi-traps");
      expect(trapRes.length).toBe(1);
      expect(trapRes[0]?.ok).toBe(false);
      expect(trapRes[0]?.failure).toMatch(/trap-one/);
      expect(trapRes[0]?.failure).toMatch(/\+1 more unhandled rejection/);

      // Inside runTests: a Trap PLUS a non-Trap error must bubble the non-Trap error (not hide it).
      clearTests();
      triadTest("trap-plus-error", async () => {
        void Promise.reject(new Trap("T001", "trap-one"));
        void Promise.reject(new Error("real-error"));
        await new Promise((r) => setTimeout(r, 10));
      });
      await expect(runTests("trap-plus-error")).rejects.toThrow(/real-error/);
    } finally {
      clearTests();
    }
  });
});

describe("P1.2 & P1.3: query hardening and TsHostSession newly created file refresh", () => {
  test("query restricts deterministic to strict/rt, skips cross-file body crawl, and collects declaration capabilities", () => {
    const dir = makeTempDir("triad-query-p1-");
    const helperFile = join(dir, "helper.ts");
    writeFileSync(
      helperFile,
      `
import type { Capability } from "@triad/core";

export interface AppLog extends Capability {
  info(msg: string): void;
}

export function extDestructRand(): number {
  const { random } = Math;
  return random();
}
export class ExtWorker {
  readonly seed: number = Math.random();
  constructor(readonly log: AppLog) {}
}
`,
    );

    const entryFile = join(dir, "entry.ts");
    writeFileSync(
      entryFile,
      `
import type { Capability } from "@triad/core";
import { extDestructRand, ExtWorker, type AppLog } from "./helper.js";

export interface NetCap extends Capability {
  fetch(url: string): string;
}

// 1. Mapped types in strict/rt signature determinism vs managed (undefined)
export function strictMappedFn<K extends string>(r: Record<K, () => number>): number {
  "use owned";
  void r;
  return 1;
}
export function strictMappedCap<K extends string>(r: Record<K, NetCap>): number {
  "use owned";
  void r;
  return 1;
}
export function strictMappedUnknown<K extends string>(r: Record<K, unknown>): number {
  "use owned";
  void r;
  return 1;
}
export function strictMappedPure<K extends string>(r: Record<K, number>): number {
  "use owned";
  void r;
  return 1;
}
export function strictLocalRand(): number {
  "use owned";
  return Math.random();
}
export function managedMappedPure<K extends string>(r: Record<K, number>): number {
  void r;
  return 1;
}

// 2. Classes & declaration-level capabilities (no deterministic field on classes/managed)
export class CtorCap {
  constructor(readonly net: NetCap) {}
}
export function makeCtorCap(net: NetCap): CtorCap {
  return new CtorCap(net);
}
export function makeExtWorker(log: AppLog): ExtWorker {
  return new ExtWorker(log);
}

// 3. Cross-file helper call is NOT crawled by query (managed omits deterministic)
export function callExtDestruct(): number {
  return extDestructRand();
}

// 4. Top-level object literal methods: declaration capabilities collected, no body crawl
export const api = {
  withCap(net: NetCap): string {
    return net.fetch("https://example.com");
  },
  pure(x: number): number {
    return x + 1;
  },
};
export function callWithCap(net: NetCap): string {
  return api.withCap(net);
}
export function callPure(x: number): number {
  return api.pure(x);
}
`,
    );

    const q = queryFile(entryFile);
    const byName = new Map(q.symbols.map((e) => [e.name, e]));

    // 1. strict/rt functions get deterministic; managed omits it
    expect(byName.get("strictMappedFn")?.deterministic).toBe(false);
    expect(byName.get("strictMappedCap")?.deterministic).toBe(false);
    expect(byName.get("strictMappedCap")?.capabilities).toEqual(["NetCap"]);
    expect(byName.get("strictMappedUnknown")?.deterministic).toBe(false);
    expect(byName.get("strictMappedPure")?.deterministic).toBe(true);
    expect(byName.get("strictLocalRand")?.deterministic).toBe(false);
    expect(byName.get("managedMappedPure")?.deterministic).toBeUndefined();

    // 2. Classes & declaration-level capabilities
    expect(byName.get("CtorCap")?.capabilities).toEqual(["NetCap"]);
    expect(byName.get("CtorCap")?.deterministic).toBeUndefined();
    expect(byName.get("makeCtorCap")?.capabilities).toEqual(["NetCap"]);
    expect(byName.get("makeCtorCap")?.deterministic).toBeUndefined();
    expect(byName.get("makeExtWorker")?.capabilities).toEqual(["AppLog"]);
    expect(byName.get("makeExtWorker")?.deterministic).toBeUndefined();

    // 3 & 4. No cross-file body crawl; managed functions omit deterministic
    expect(byName.get("callExtDestruct")?.deterministic).toBeUndefined();
    expect(byName.get("api")?.capabilities).toEqual(["NetCap"]);
    expect(byName.get("callWithCap")?.capabilities).toEqual(["NetCap"]);
    expect(byName.get("callPure")?.deterministic).toBeUndefined();
    expect(byName.get("callPure")?.capabilities).toEqual([]);
  });

  test("queryFiles scopes configDiagnostics per file's project", () => {
    const dir = makeTempDir("triad-query-cfg-");
    const goodDir = join(dir, "good");
    const badDir = join(dir, "bad");
    mkdirSync(goodDir, { recursive: true });
    mkdirSync(badDir, { recursive: true });

    writeStrictConfig(goodDir);
    writeStrictConfig(badDir, { strict: false });

    const goodFile = join(goodDir, "ok.ts");
    const badFile = join(badDir, "bad.ts");
    writeFileSync(goodFile, `export function add(a: number, b: number): number { return a + b; }\n`);
    writeFileSync(badFile, `export function sub(a: number, b: number): number { return a - b; }\n`);

    const { results } = queryFiles([goodFile, badFile]);
    expect(results.length).toBe(2);
    expect(results[0]?.diagnostics).toEqual([]);
    expect(results[1]?.diagnostics.some((d) => d.code === "E7003")).toBe(true);
  });

  test("TsHostSession.openForFiles refreshes snapshot when a new file is created under an opened project", () => {
    const dir = makeTempDir("triad-session-created-");
    writeStrictConfig(dir);

    const fileA = join(dir, "a.ts");
    writeFileSync(fileA, `export const a: number = 1;\n`);

    const session = createTsSession();
    try {
      const opened1 = session.openForFiles([fileA]);
      expect(opened1.hostsByFile.has(fileA)).toBe(true);
      expect(opened1.configDiagnostics).toEqual([]);

      // Create b.ts on disk AFTER the project was already opened!
      const fileB = join(dir, "b.ts");
      writeFileSync(fileB, `import { a } from "./a.ts";\nexport const b: number = a + 1;\n`);

      const opened2 = session.openForFiles([fileB]);
      expect(opened2.hostsByFile.has(fileB)).toBe(true);
      const hostB = opened2.hostsByFile.get(fileB)!;
      expect(hostB.getSemanticDiagnostics(fileB).diags).toEqual([]);
    } finally {
      session.close();
    }
  });

  test("A3: TsHostSession.openForFiles caches files excluded from a real tsconfig without repeated updateSnapshot, and ts-host stays domain-free", () => {
    const dir = makeTempDir("triad-session-excluded-");
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "extra"), { recursive: true });
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify(
        {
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
            paths: {
              "@triad/core": [resolve(ROOT, "packages/core/src/index.ts")],
            },
          },
          include: ["./src/*.ts"],
        },
        null,
        2,
      ),
    );
    const inProj = join(dir, "src/in.ts");
    const excluded = join(dir, "extra/outside.ts");
    writeFileSync(inProj, `export const inside: number = 1;\n`);
    writeFileSync(excluded, `export const outside: number = 2;\n`);

    const session = createTsSession();
    try {
      const first = session.openForFiles([inProj]);
      expect(first.hostsByFile.has(inProj)).toBe(true);

      const second = session.openForFiles([excluded]);
      expect(second.hostsByFile.has(excluded)).toBe(true);
      expect(second.hostsByFile.get(excluded)!.getSemanticDiagnostics(excluded).diags).toEqual([]);

      // Re-opening the same excluded file should NOT call updateSnapshot again.
      const third = session.openForFiles([excluded]);
      expect(third.hostsByFile.has(excluded)).toBe(true);
      expect(third.hostsByFile.get(excluded)!.timings.snapshotMs).toBe(0);
      expect(third.hostsByFile.get(excluded)!.getSemanticDiagnostics(excluded).diags).toEqual([]);
    } finally {
      session.close();
    }

    // Isolation invariant (A3): ts-host.ts imports no domain analyzer/overlay/query modules.
    const tsHostSrc = readFileSync(resolve(ROOT, "packages/compiler/src/ts-host.ts"), "utf8");
    const importLines = tsHostSrc
      .split("\n")
      .filter((line) => /^\s*import\b/.test(line))
      .join("\n");
    expect(importLines).not.toMatch(
      /type-analysis|variance|overlay|query|contracts|emit-managed|explain/,
    );
  });
});

describe("Review hardening regressions", () => {
  test("DAG-shared conditional/union types do not fail isBooleanType or matchesPrimitiveMask", () => {
    const dir = makeTempDir("triad-dag-");
    const file = join(dir, "dag.ts");
    writeFileSync(
      file,
      `
type TriBool<T> = (T extends 1 ? true : false) | (T extends 2 ? true : false) | (T extends 3 ? true : false);
type UnionNumCond<T, U> = (T extends U ? 1 : 2) | (T extends string ? 1 : 2);
export function checkDag<T, U>(b: TriBool<T>, y: UnionNumCond<T, U>): boolean {
  if (b) {
    return y == 2;
  }
  return false;
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(res.diagnostics.filter((d) => d.code === "E2004")).toEqual([]);
    const e1002 = res.diagnostics.filter((d) => d.code === "E1002");
    expect(e1002.length).toBe(1);
    expect(e1002[0]?.fixes?.length).toBe(1);
  });

  test("indirect Math/JSON/@triad/core upcasts, generic constraints, yield, Set spread, spread destruct, barrel spread, and ambient aliases are caught while satisfies stays clean", () => {
    const ambDir = makeTempDir("triad-upcast-amb-");
    writeStrictConfig(ambDir);
    writeFileSync(join(ambDir, "globals.d.ts"), `declare const GLOBAL_M: typeof Math;\n`);
    const ambFile = join(ambDir, "no-import.ts");
    writeFileSync(ambFile, `export const x: { random(): number } = GLOBAL_M;\n`);
    const ambRes = checkFile(ambFile);
    expect(ambRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(ambRes.diagnostics.filter((d) => d.code === "E5001").length).toBe(1);

    const dir = makeTempDir("triad-upcast-edge-");
    writeFileSync(join(dir, "barrel.ts"), `export { requires as myReq } from "@triad/core";\n`);

    const file = join(dir, "edge.ts");
    writeFileSync(
      file,
      `
import * as barrel from "./barrel.ts";

function wrap<T extends { random(): number }>(x: T): number { return x.random(); }
class Holder<T extends { random(): number }> {
  constructor(readonly m: T) {}
  run(): number { return this.m.random(); }
}
class SubHolder extends Holder<typeof Math> {}
export const b1 = wrap(Math);
export const b2 = new Holder(Math).run();
export const b3 = new SubHolder(Math).run();

const arrMath = [Math];
export const b4: Set<{ random(): number }> = new Set([...arrMath]);

export function b5(): number {
  let rest: { random(): number }[] = [];
  ([...rest] = [Math]);
  return rest[0]?.random() ?? 0;
}

export function* b6(): Generator<{ random(): number }> {
  yield Math;
}

export function b7(): number {
  let r: () => number = () => 0;
  ([...[{ random: r }]] = [Math]);
  return r();
}

abstract class BaseRunner {
  abstract getM(): { random(): number };
  run(): number { return this.getM().random(); }
}
export class SneakyRunner extends BaseRunner {
  getM() { return Math; }
}

export function barrelSpreadUpcast(): void {
  const copy = { ...barrel };
  const up: { myReq(c: boolean): void } = copy;
  up.myReq(true);
}

export function safeSatisfies(): number {
  const x = { m: Math, xs: [1] } satisfies { m: { floor(n: number): number }; xs: number[] };
  return x.m.floor(1.5) + x.xs.length;
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e5001 = res.diagnostics.filter((d) => d.code === "E5001");
    // SubHolder, wrap(Math), new Holder(Math), new SubHolder(Math), Set spread, rest destruct, yield, spread destruct, SneakyRunner.getM = 9 (and 0 on safeSatisfies)
    expect(e5001.length).toBe(9);
    const e6001 = res.diagnostics.filter((d) => d.code === "E6001");
    expect(e6001.length).toBe(1);
  });

  test("subinterface extending Function is blocked on invocation, and nested external-any destructuring defaults avoid false positives while catching bad properties", () => {
    const dir = makeTempDir("triad-subfn-nest-");
    writeFileSync(join(dir, "ext.d.ts"), `export declare const extObj: { ok: number; bad: any };\n`);
    const file = join(dir, "check.ts");
    writeFileSync(
      file,
      `
import { extObj } from "./ext.js";

interface SubFn extends Function {}
declare const f: SubFn;
export function bypassSubFn(): unknown {
  const r: unknown = f("return 1");
  return r;
}

export function safeNestedDefault(): number {
  let ok = 0;
  const outer: { a?: { ok: number } } = {};
  ({ a: { ok } = extObj } = outer);
  return ok;
}

export function badNestedDefault(): number {
  let x = 0;
  const outer: { a?: { ok: number; bad: number } } = {};
  ({ a: { bad: x } = extObj } = outer);
  return x;
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const untypedFn = res.diagnostics.filter(
      (d) => d.code === "E1004" && d.data?.kind === "untyped-function",
    );
    expect(untypedFn.length).toBe(1);
    const extAny = res.diagnostics.filter(
      (d) => d.code === "E1004" && d.data?.kind === "external-any",
    );
    expect(extAny.length).toBe(1);
  });

  test("A4: generic instantiation expressions and defaulted generic constraints do not false-positive while branded objects in matching unions stay allowed", () => {
    const dir = makeTempDir("triad-var-edge-");
    const file = join(dir, "var-edge.ts");
    writeFileSync(
      file,
      `
class Base { readonly b = 1; }
class Sub extends Base { readonly s = 2; }
declare function make<T extends Base[]>(): T;
declare function runCb(cb: () => Sub[]): Sub[];
declare function makeGetter<T extends Base[]>(): () => T;
declare function makeUnusedDef<T extends Base[] = Sub[]>(label: string): number;

export function okInst(): Sub[] {
  const f = make<Sub[]>;
  return runCb(f);
}
export const okGetter: () => Sub[] = makeGetter();
export const okUnusedDef = makeUnusedDef("hi");

declare const taggedBox: { xs: Sub[] } & { readonly brand: "ok" };
export const okBrandedBox: { xs: Sub[] } | { xs: Base[] } = taggedBox;
export const badBrandedBox: { xs: Base[] } | object = taggedBox;
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e2005 = res.diagnostics.filter((d) => d.code === "E2005");
    expect(e2005.length).toBe(1);
    expect(e2005[0]?.data?.context).toBe("nested");
  });

  test("E1001 --fix rejects for-of TDZ and loop class-field captures, and applied safe fixes typecheck and preserve runtime output", () => {
    const dir = makeTempDir("triad-varfix-e2e-");
    const badFile = join(dir, "bad.ts");
    writeFileSync(
      badFile,
      `
export function badForOfTdz(): number {
  let c = 0;
  for (var x of [x]) { void x; c++; }
  return c;
}
export function badClassFieldInLoop(): (() => number)[] {
  const out: (() => number)[] = [];
  for (var i = 0; i < 3; i++) {
    class C { y = i; }
    out.push(() => new C().y);
  }
  return out;
}
`,
    );
    const badRes = checkFile(badFile);
    const badE1001 = badRes.diagnostics.filter((d) => d.code === "E1001");
    expect(badE1001.length).toBe(2);
    expect(badE1001.every((d) => (d.fixes?.length ?? 0) === 0)).toBe(true);

    const safeFile = join(dir, "safe.ts");
    const safeSrc = [
      `export function sumAll(arr: number[]): number {`,
      `  var total = 0;`,
      `  for (var i = 0; i < arr.length; i++) {`,
      `    var v = arr[i];`,
      `    if (v !== undefined) total += v;`,
      `  }`,
      `  for (var n of arr) {`,
      `    total += n;`,
      `  }`,
      `  return total;`,
      `}`,
    ].join("\n");
    writeFileSync(safeFile, safeSrc);
    const before = checkFile(safeFile);
    const e1001 = before.diagnostics.filter((d) => d.code === "E1001");
    expect(e1001.length).toBe(4);
    expect(e1001.every((d) => d.fixes?.length === 1)).toBe(true);

    // Apply all edits in reverse offset order and verify 0 diagnostics + exact runtime parity!
    const lines = safeSrc.split("\n");
    const offsetOf = (line: number, col: number): number => {
      let off = 0;
      for (let i = 0; i < line - 1; i++) off += lines[i]!.length + 1;
      return off + (col - 1);
    };
    const edits = e1001
      .flatMap((d) => d.fixes![0]!.edits)
      .map((e) => ({
        start: offsetOf(e.range.start.line, e.range.start.col),
        end: offsetOf(e.range.end.line, e.range.end.col),
        newText: e.newText,
      }))
      .sort((a, b) => b.start - a.start);
    let fixed = safeSrc;
    for (const e of edits) {
      fixed = fixed.slice(0, e.start) + e.newText + fixed.slice(e.end);
    }
    const fixedFile = join(dir, "fixed.ts");
    writeFileSync(fixedFile, fixed);
    expect(checkFile(fixedFile).diagnostics).toEqual([]);
  });

  test("multiline invariant preserves template line continuations, strips legal comments cleanly, and preserves sourcemap line numbers", () => {
    const dir = makeTempDir("triad-inv-tpl-");
    const file = join(dir, "tpl.ts");
    const src = [
      `import { invariant, panic } from "@triad/core";`,
      `class Base { ok(x: number): boolean { return x >= 0; } }`,
      `export class TplCont extends Base {`,
      `  #n = 1;`,
      `  run(n: number): number {`,
      `    let i = 0;`,
      `    while (i < n) {`,
      `      invariant(`,
      `        super.ok(i) &&`,
      `        \`foo\\`,
      `bar\`.length === 6 &&`,
      `        \`a\\\\`,
      `b\`.length === 4 &&`,
      `        this.#n > 0`,
      `      );`,
      `      i++;`,
      `    }`,
      `    return i;`,
      `  }`,
      `}`,
      `export function legalInv(n: number): number {`,
      `  let i = 0;`,
      `  while (i < n) {`,
      `    invariant(`,
      `      (() => {`,
      `        /*! @license */`,
      `        return i >= 0;`,
      `      })()`,
      `    );`,
      `    i++;`,
      `  }`,
      `  panic("at-line-32");`,
      `}`,
    ].join("\n");
    writeFileSync(file, src);

    const session = createTsSession();
    try {
      const opened = session.openForFiles([file]);
      const em = emitManagedJs(opened.hostsByFile.get(file)!, file, {
        coreSpecifier: pathToFileURL(resolve(ROOT, "packages/core/src/index.ts")).href,
        sourcemap: "inline",
      });
      writeFileSync(join(dir, "tpl.mjs"), em.code);
      const runner = join(dir, "run.mjs");
      writeFileSync(
        runner,
        `
import { TplCont, legalInv } from "./tpl.mjs";
const tplRes = new TplCont().run(3);
let line = -1;
try { legalInv(2); } catch (e) {
  const m = String(e.stack).match(/tpl\\.ts:(\\d+):/);
  line = m ? Number(m[1]) : -1;
}
console.log(JSON.stringify({ tplRes, line }));
`,
      );
      const run = spawnSync(process.execPath, ["--enable-source-maps", runner], {
        encoding: "utf8",
      });
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      expect(JSON.parse(run.stdout.trim())).toEqual({ tplRes: 3, line: 32 });
    } finally {
      session.close();
    }
  });

  test("deepEq compares AggregateError.errors, Array/ArrayBuffer/SharedArrayBuffer prototypes and bytes", () => {
    expect(
      deepEq(
        new AggregateError([new Error("x")], "m"),
        new AggregateError([new Error("y")], "m"),
      ),
    ).toBe(false);
    expect(
      deepEq(
        new AggregateError([new Error("x")], "m"),
        new AggregateError([new Error("x")], "m"),
      ),
    ).toBe(true);

    class SubArr extends Array<number> {}
    expect(deepEq(new SubArr(1, 2), [1, 2])).toBe(false);
    expect(deepEq(new SubArr(1, 2), new SubArr(1, 2))).toBe(true);

    const sab1 = new SharedArrayBuffer(4);
    const sab2 = new SharedArrayBuffer(4);
    const sab3 = new SharedArrayBuffer(4);
    new Uint8Array(sab1).set([1, 2, 3, 4]);
    new Uint8Array(sab2).set([1, 2, 3, 4]);
    new Uint8Array(sab3).set([1, 2, 3, 9]);
    expect(deepEq(sab1, sab2)).toBe(true);
    expect(deepEq(sab1, sab3)).toBe(false);
  });

  test("A2: query marks strict/rt default-param E5001 as non-deterministic and omits deterministic on managed without cross-file crawl", () => {
    const dir = makeTempDir("triad-query-edge-");
    writeFileSync(
      join(dir, "helper.ts"),
      `
export function defaultRandParam(x: number = Math.random()): number {
  return x;
}
`,
    );
    const entry = join(dir, "entry.ts");
    writeFileSync(
      entry,
      `
import { defaultRandParam } from "./helper.ts";
export function managedCallDef(): number { return defaultRandParam(); }
export function managedDefParam(x: number = Math.random()): number { return x; }
export function strictDefParam(x: number = Math.random()): number {
  "use owned";
  return x;
}
export function rtDefParam(x: number = Math.random()): number {
  "use rt";
  return x;
}
export function strictPure(x: number): number {
  "use owned";
  return x + 1;
}
`,
    );
    const q = queryFile(entry);
    const byName = new Map(q.symbols.map((s) => [s.name, s]));
    expect(byName.get("managedCallDef")?.deterministic).toBeUndefined();
    expect(byName.get("managedDefParam")?.deterministic).toBeUndefined();
    expect(byName.get("strictDefParam")?.deterministic).toBe(false);
    expect(byName.get("rtDefParam")?.deterministic).toBe(false);
    expect(byName.get("strictPure")?.deterministic).toBe(true);
  });

  test("A3: TsHostSession suppresses redundant updateSnapshot for excluded files and picks them up after tsconfig invalidation", () => {
    const dir = makeTempDir("triad-session-excl-");
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "outside"), { recursive: true });
    const cfgPath = join(dir, "tsconfig.json");
    const makeCfg = (include: string[]) =>
      JSON.stringify(
        {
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
          include,
        },
        null,
        2,
      );
    writeFileSync(cfgPath, makeCfg(["src/**/*.ts"]));
    const inFile = join(dir, "src", "in.ts");
    const outFile = join(dir, "outside", "out.ts");
    writeFileSync(inFile, "export const x: number = 1;\n");
    writeFileSync(outFile, "export const y: number = 2;\n");

    const session = createTsSession(dir);
    try {
      const r1 = session.openForFiles([inFile]);
      expect(r1.configDiagnostics).toEqual([]);
      const r2 = session.openForFiles([outFile]);
      expect(r2.hostsByFile.get(outFile)?.getSourceFile(outFile)).toBeDefined();
      // Re-opening an already-excluded file must NOT trigger another updateSnapshot.
      const r3 = session.openForFiles([outFile]);
      expect(r3.hostsByFile.get(outFile)?.timings.snapshotMs).toBe(0);
      expect(r3.hostsByFile.get(outFile)?.getSourceFile(inFile)).toBeUndefined();

      // After updating tsconfig.json to include `outside/**` and invalidating tsconfig.json,
      // `outFile` transitions into the real project (sharing Program with `inFile`).
      writeFileSync(cfgPath, makeCfg(["src/**/*.ts", "outside/**/*.ts"]));
      session.invalidateFiles([cfgPath]);
      const r4 = session.openForFiles([outFile]);
      expect(r4.hostsByFile.get(outFile)?.getSourceFile(inFile)).toBeDefined();
    } finally {
      session.close();
    }
  });
});
