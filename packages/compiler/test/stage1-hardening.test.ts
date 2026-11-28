import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import {
  asTrap,
  deepEq,
  isTrap,
  Test,
  test as triadTest,
  Trap,
} from "@triad/core";
import { clearTests, runTests } from "@triad/core/internal";
import {
  checkFile as rawCheckFile,
  createTsSession,
  emitManagedJs,
  queryFile as rawQueryFile,
  queryFiles as rawQueryFiles,
} from "../src/index.ts";
import { REPO_ROOT as ROOT, useSharedTsSession, writeStrictConfig } from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-hardening-");
const checkFile: typeof rawCheckFile = (file, opts) =>
  rawCheckFile(file, { session: getSession(), ...opts });
const queryFile: typeof rawQueryFile = (file, opts) =>
  rawQueryFile(file, { session: getSession(), ...opts });
const queryFiles: typeof rawQueryFiles = (files, opts) =>
  rawQueryFiles(files, { session: getSession(), ...opts });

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
    // Value-position destructuring assignment arr ([[b] = subTuple]) is caught at type level (nested pattern defaults are not decomposed)
    expect(e2005.length).toBeGreaterThanOrEqual(1);
    expect(e6001.length).toBeGreaterThanOrEqual(1);
    expect(e6003.length).toBeGreaterThanOrEqual(1);
  });

  test("non-declaring for-of / for-await-of destructuring enforces E5001/E6001/E6003 and E1004 on external-any element types", () => {
    const dir = makeTempDir("triad-forof-");
    writeFileSync(
      join(dir, "ext.d.ts"),
      `
export interface ExtCleanRec { ok: number; }
export interface ExtRec { ok: number; bad: any; }
export declare const cleanExtObjs: ExtCleanRec[];
export declare const asyncCleanExtObjs: AsyncIterable<ExtCleanRec>;
export declare const extObjs: ExtRec[];
export declare const asyncExtObjs: AsyncIterable<ExtRec>;
`,
    );

    const safeFile = join(dir, "safe.ts");
    writeFileSync(
      safeFile,
      `
import { cleanExtObjs, asyncCleanExtObjs } from "./ext.js";

export async function safeLoops(): Promise<number> {
  let ok = 0;
  let total = 0;
  for ({ ok } of cleanExtObjs) {
    total += ok;
  }
  for await ({ ok } of asyncCleanExtObjs) {
    total += ok;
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

  test("ConditionalType / IndexedAccessType / SubstitutionType and DAG-shared unions expand in boolean, equality-fix, and bare namespace checks", () => {
    const dir = makeTempDir("triad-cond-idx-");
    const file = join(dir, "expand.ts");
    writeFileSync(
      file,
      `
import * as core from "@triad/core";

type Flag<T> = T extends string ? boolean : false;
type KeyOf<T> = T extends 1 ? "random" : "floor";
type CoreKey<T> = T extends 1 ? "requires" : "f32";
type TriBool<T> = (T extends 1 ? true : false) | (T extends 2 ? true : false) | (T extends 3 ? true : false);
type UnionNumCond<T, U> = (T extends U ? 1 : 2) | (T extends string ? 1 : 2);

export function okBool<T>(f: Flag<T>, box: { ok: boolean }): number {
  if (f && box["ok"]) return 1;
  return 0;
}

export function safeEqFix<T extends { n: number }>(box: T): boolean {
  return box["n"] == 1;
}

export function checkDag<T, U>(b: TriBool<T>, y: UnionNumCond<T, U>): boolean {
  if (b) return y == 2;
  return false;
}

export function badIndexedCalls<T>(
  k1: KeyOf<T>,
  kBox: { readonly k: "random" },
  ck: CoreKey<T>,
): number {
  void core[ck];
  const f = Math[k1];
  void f;
  return Math[kBox["k"]]();
}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // No E2004 false positive on okBool or checkDag
    expect(res.diagnostics.filter((d) => d.code === "E2004")).toEqual([]);
    // E1002 on box["n"] == 1 and y == 2 should both have safe --fix
    const e1002 = res.diagnostics.filter((d) => d.code === "E1002");
    expect(e1002.length).toBe(2);
    expect(e1002.every((d) => d.fixes?.length === 1)).toBe(true);
    // E5001 on both Math[k1] and Math[kBox["k"]]() (A1 bare namespace ban on dynamic element access)
    expect(res.diagnostics.filter((d) => d.code === "E5001").length).toBe(2);
    // E6001 on core[ck]
    expect(res.diagnostics.filter((d) => d.code === "E6001").length).toBe(1);
  });

  test("A1: bare value references to ambient Math, JSON, and @triad/core namespaces are rejected while direct member access and plain declaration destructuring pass", () => {
    const dir = makeTempDir("triad-upcast-");
    const safeFile = join(dir, "safe.ts");
    writeFileSync(
      safeFile,
      `
import * as core from "@triad/core";

export function safeUses(holder: { readonly m: typeof Math }): string {
  const { floor, max } = Math;
  const { floor: hf } = holder.m;
  const { stringify } = JSON;
  const n =
    Math.floor(1.5) +
    (Math?.floor(1.5) ?? 0) +
    (Math)["floor"](1.5) +
    holder.m.floor(1.5) +
    floor(2.5) +
    hf(2.5) +
    max(1, 2) +
    core.f32(1) +
    core["f32"](1);
  return JSON.stringify(n) + stringify(n);
}
`,
    );
    expect(checkFile(safeFile).diagnostics).toEqual([]);

    writeFileSync(join(dir, "barrel.ts"), `export { requires as myReq } from "@triad/core";\n`);
    const badFile = join(dir, "bad.ts");
    writeFileSync(
      badFile,
      `
import * as core from "@triad/core";
import type { Test } from "@triad/core";
import * as barrel from "./barrel.ts";

function takeRand(m: { random(): number }): number { return m.random(); }
function wrap<T extends { random(): number }>(x: T): number { return x.random(); }
class Holder<T extends { random(): number }> {
  constructor(readonly m: T) {}
  run(): number { return this.m.random(); }
}
class SubHolder extends Holder<typeof Math> {}
abstract class BaseRunner {
  abstract getM(): { random(): number };
}
export class SneakyRunner extends BaseRunner {
  getM() { return Math; }
}

export const aliasMath = Math;
export const satMath = Math satisfies { floor(x: number): number };
export const { ...restMath } = Math;
export const upMath: { random(): number } = Math;
export const upJson: { parse(s: string): unknown } = JSON;
export const upCoreReq: { requires(cond: boolean): void } = core;
export const upCoreTest: { test(name: string, fn: (t: Test) => void): void } = core;
export const upArg = takeRand(Math);
export const upWrap = wrap(Math);
export const upHolder = new Holder(Math).run();
export const upSubHolder = new SubHolder(Math).run();
export function upRet(): { random(): number } { return Math; }
export const upProp: { m: { random(): number } } = { m: Math };
export const upArr: { random(): number }[] = [Math];
export const upArrow: () => { random(): number } = () => Math;
export const upMethod: { get(): { random(): number } } = { get() { return Math; } };
export const upSneakyUnion: (typeof Math & { readonly fake: 1 }) | { random(): number } = Math;
export const upSatObj = { m: Math } satisfies { m: { floor(n: number): number } };
export function* upYield(): Generator<{ random(): number }> { yield Math; }

export function spreadAndDestruct(): number {
  const cm = { ...Math };
  const cc = { ...core };
  const cb = { ...barrel };
  let rest: { random(): number }[] = [];
  ([...rest] = [Math]);
  let r: () => number = () => 0;
  ([...[{ random: r }]] = [Math]);
  cc.requires(true);
  cb.myReq(true);
  return cm.random() + r();
}
`,
    );
    const res = checkFile(badFile);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e5001 = res.diagnostics.filter((d) => d.code === "E5001");
    const e6001 = res.diagnostics.filter((d) => d.code === "E6001");
    // All 19 bare Math/JSON occurrences + cm.random()
    expect(e5001.length).toBeGreaterThanOrEqual(19);
    // upCoreReq, upCoreTest, { ...core }, { ...barrel } (+ cc.requires/cb.myReq)
    expect(e6001.length).toBeGreaterThanOrEqual(4);

    // Non-Identifier bare refs, subinterfaces, aliased element access, and dynamic computed-key destructuring are blocked too.
    writeFileSync(
      join(dir, "reexp.ts"),
      `export * as coreNs from "@triad/core";\nexport { requires as myReq } from "@triad/core";\n`,
    );
    const extraBadFile = join(dir, "extra-bad.ts");
    writeFileSync(
      extraBadFile,
      `
import * as core from "@triad/core";
import * as reexp from "./reexp.ts";
interface MyMath extends Math {}
declare const holder: { readonly m: typeof Math; readonly j: typeof JSON };
declare function getMath(): typeof Math;
declare const arrM: readonly (typeof Math)[];
declare const myMath: MyMath;
export const x2: { random(): number } = holder.m;
export const x3: { parse(s: string): unknown } = holder.j;
export const x4: { random(): number } = getMath();
export const x5: { random(): number } | undefined = arrM[0];
export const x6: { random(): number } = myMath;
export const c1: { requires(c: boolean): void } = reexp.coreNs;
export const c2 = reexp["myReq"];
export function dynDestruct(k: "random" | "floor", ck: "requires" | "f32"): unknown {
  const { [k]: fn } = Math;
  const { [ck]: cr } = core;
  return [fn, cr];
}
`,
    );
    const extraRes = checkFile(extraBadFile);
    expect(extraRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(extraRes.diagnostics.filter((d) => d.code === "E5001").length).toBe(6);
    expect(extraRes.diagnostics.filter((d) => d.code === "E6001").length).toBe(3);

    // Ambient global typed as `typeof Math` is also blocked as a bare value reference (even with zero imports).
    const ambDir = makeTempDir("triad-upcast-amb-");
    writeStrictConfig(ambDir);
    writeFileSync(join(ambDir, "globals.d.ts"), `declare const GLOBAL_M: typeof Math;\n`);
    const ambFile = join(ambDir, "no-import.ts");
    writeFileSync(ambFile, `export const x: { random(): number } = GLOBAL_M;\n`);
    const ambRes = checkFile(ambFile);
    expect(ambRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(ambRes.diagnostics.filter((d) => d.code === "E5001").length).toBe(1);
  });

  test("callable .constructor access, untyped Function / SubFn invocation loopholes, and safe nested external-any defaults", () => {
    const dir = makeTempDir("triad-fn-ctor-");
    writeFileSync(join(dir, "ext.d.ts"), `export declare const extObj: { ok: number; bad: any };\n`);
    const file = join(dir, "ctor.ts");
    writeFileSync(
      file,
      `
import { extObj } from "./ext.js";

interface SubFn extends Function {}
declare const subFn: SubFn;

export function badCtor(): unknown {
  const f = () => 1;
  const a = f.constructor;
  const b = f["constructor"];
  const { constructor: c } = f;
  void [a, b, c];
  return (() => {}).constructor;
}

export function badUntypedCalls(u: unknown): unknown {
  const r: unknown = subFn("return 1");
  if (typeof u === "function") {
    u("return 1");
    u.call(null, "return 1");
    u.apply(null, ["return 1"]);
    const bound = u.bind(null);
    void bound;
    Reflect.apply(u, null, []);
    Reflect.construct(u, []);
  }
  return r;
}

export function safeTypeofFunction(u: unknown): string {
  if (typeof u === "function") {
    return u.name;
  }
  return "not-fn";
}

export function safeNestedDefault(): number {
  let ok = 0;
  const outer: { a?: { ok: number } } = {};
  ({ a: { ok } = extObj } = outer);
  return ok;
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
    // subFn(), u(), u.call, u.apply, u.bind, Reflect.apply, Reflect.construct = 7
    expect(e1004.length).toBe(7);
    expect(res.diagnostics.filter((d) => d.data?.kind === "external-any")).toEqual([]);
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

  test("FP3: branded arrays/tuples and objects assigned to safe unions pass while unsafe unions stay rejected", () => {
    const dir = makeTempDir("triad-var-fp3-");
    const file = join(dir, "fp3.ts");
    writeFileSync(
      file,
      `
class Base { readonly b = 1; }
class Sub extends Base { readonly s = 2; }
declare const taggedSubs: Sub[] & { readonly brand: "ok" };
declare const taggedSubTup: [Sub, number] & { readonly brand: "ok" };
declare const taggedBox: { xs: Sub[] } & { readonly brand: "ok" };

export const ok1: Sub[] | Base[] = taggedSubs;
export const ok2: [Sub, number] | [Base, number] = taggedSubTup;
export const ok3: { xs: Sub[] } | { xs: Base[] } = taggedBox;
export const bad1: Base[] | object = taggedSubs;
export const bad2: Base[] | readonly Base[] = taggedSubs;
export const bad3: { xs: Base[] } | object = taggedBox;
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e2005 = res.diagnostics.filter((d) => d.code === "E2005");
    expect(e2005.length).toBe(3);
  });

  test("Bypass 1: concrete and direct generic asymmetric accessors (readonly getter, mutable setter) are checked accurately", () => {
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
class SafeRevBox {
  private _xs: Base[] = [];
  get xs(): Base[] { return this._xs; }
  set xs(v: readonly Base[]) { this._xs = [...v]; }
}

declare const b: Box;
declare const gb: GBox<Base>;
declare const rev: SafeRevBox;
declare const subs: Sub[];
declare const bases: Base[];

export function safeAccessors(): void {
  b.xs = bases;
  b.xs ??= bases;
  gb.xs = bases;
  gb.xs ??= bases;
  rev.xs = subs;
}

export function badAccessors(): void {
  b.xs = subs;
  b.xs ??= subs;
  ({ a: b.xs } = { a: subs });
  gb.xs = subs;
  ({ a: gb.xs } = { a: subs });
  gb["xs"] = subs;
  gb["xs"] ??= subs;
}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e2005 = res.diagnostics.filter((d) => d.code === "E2005");
    expect(e2005.length).toBe(7);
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

  test("A4: generic type-parameter constraints, instantiation expressions, and defaulted generic constraints do not trigger false-positive E2005", () => {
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
declare function runCb(cb: () => Sub[]): Sub[];
declare function makeGetter<T extends Base[]>(): () => T;
declare function makeUnusedDef<T extends Base[] = Sub[]>(label: string): number;

export function safeGenericConstraints(nums: number[], subs: Sub[]): Sub[] {
  const a = first(nums);
  const b = objs(subs);
  const c = make<Sub[]>();
  const d = makeUnused<Sub[]>("hi");
  const e: Sub[] = make();
  const f = makeDefault();
  const inst = make<Sub[]>;
  const getter: () => Sub[] = makeGetter();
  const unusedDef = makeUnusedDef("hi");
  void [a, b, c, d, e, f, getter, unusedDef];
  return runCb(inst);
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

  test("tuple-rest parameter signatures are traversed in E2005 call/contextual variance and E4006 rt capability checks", () => {
    const dir = makeTempDir("triad-tup-rest-");
    const file = join(dir, "tup-rest.ts");
    writeFileSync(
      file,
      `
import type { Alloc } from "@triad/core";
class Base { readonly b = 1; }
class Sub extends Base { readonly s = 2; }
class Other extends Base { readonly o = 3; }

function tupRest1(...args: [string, Base[]]): void { args[1].push(new Other()); }
function tupRest2(x: number, ...args: [string, Base[]]): void { void x; args[1].push(new Other()); }
function tupCap(...args: [string, Alloc]): void { void args; }

export function rtCheck(): void {
  "use rt";
  void tupCap;
}

export function varCheck(
  run1: (cb: (a: string, b: Sub[]) => void) => void,
  run2: (cb: (x: number, a: string, b: Sub[]) => void) => void,
  run3: (cb: (...args: [string, Sub[]]) => void) => void,
  cbPlain: (a: string, b: Base[]) => void,
): void {
  run1(tupRest1);
  run2(tupRest2);
  run3(cbPlain);
  run3(tupRest1);
  const inlineBad: (...args: [string, Sub[]]) => void = (_a: string, _b: Base[]): void => {};
  void inlineBad;
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(res.diagnostics.filter((d) => d.code === "E4006").length).toBe(1);
    expect(res.diagnostics.filter((d) => d.code === "E2005").length).toBe(5);
  });
});

describe("P0.4 & P2: E1001 --fix safety, multiline contract sourcemaps, isTrap/asTrap, deepEq, unhandledRejection, E1006 data", () => {
  test("A4: E1001 --fix is only emitted for provably safe non-loop var declarations and applied fixes compile cleanly", () => {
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

    const res = checkFile(file);
    const e1001 = res.diagnostics.filter((d) => d.code === "E1001");
    const fixable = e1001.filter((d) => d.fixes && d.fixes.length > 0);
    const unfixable = e1001.filter((d) => !d.fixes || d.fixes.length === 0);
    // Only `var a = 1` (initialized simple identifier outside loops) gets --fix under A4; all loop/hoisted/redeclared vars are conservatively unfixed.
    expect(fixable.length).toBe(1);
    expect(unfixable.length).toBe(12);

    const e1006 = res.diagnostics.filter((d) => d.code === "E1006");
    expect(e1006.length).toBe(1);
    expect(e1006[0]?.data?.kind).toBe("non-null");

    // Applying emitted fixes to safe top-of-function initialized vars compiles with 0 diagnostics.
    const applyFile = join(dir, "apply.ts");
    const applySrc = [
      `export function sumPair(a: number, b: number): number {`,
      `  var x = a;`,
      `  var y = b;`,
      `  return x + y;`,
      `}`,
    ].join("\n");
    writeFileSync(applyFile, applySrc);
    const before = checkFile(applyFile);
    const beforeFixes = before.diagnostics.filter((d) => d.code === "E1001");
    expect(beforeFixes.length).toBe(2);
    expect(beforeFixes.every((d) => d.fixes?.length === 1)).toBe(true);
    const srcLines = applySrc.split("\n");
    const offsetOf = (line: number, col: number): number => {
      let off = 0;
      for (let i = 0; i < line - 1; i++) off += srcLines[i]!.length + 1;
      return off + (col - 1);
    };
    const edits = beforeFixes
      .flatMap((d) => d.fixes![0]!.edits)
      .map((e) => ({
        start: offsetOf(e.range.start.line, e.range.start.col),
        end: offsetOf(e.range.end.line, e.range.end.col),
        newText: e.newText,
      }))
      .sort((a, b) => b.start - a.start);
    let fixed = applySrc;
    for (const e of edits) {
      fixed = fixed.slice(0, e.start) + e.newText + fixed.slice(e.end);
    }
    const fixedFile = join(dir, "fixed.ts");
    writeFileSync(fixedFile, fixed);
    expect(checkFile(fixedFile).diagnostics).toEqual([]);
  });

  test("multiline ensures and multiline invariant preserve exact source-mapped line numbers and strip legal comments", () => {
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
      ``, // line 58
      `export function legalInv(n: number): number {`, // line 59
      `  let i = 0;`, // line 60
      `  while (i < n) {`, // line 61
      `    invariant(`, // line 62
      `      (() => {`, // line 63
      `        /*! @license */`, // line 64
      `        return i >= 0;`, // line 65
      `      })()`, // line 66
      `    );`, // line 67
      `    i++;`, // line 68
      `  }`, // line 69
      `  panic("boom-after-legal");`, // line 70
      `}`, // line 71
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
import { multiEnsures, multiInvariant, SubBox, legalInv } from "./multiline.mjs";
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
  legal: captureLine(() => legalInv(2)),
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
        legal: number;
        ok: number;
      };
      expect(parsed.ok).toBe(5);
      expect(parsed.ensures).toBe(14);
      expect(parsed.inv).toBe(38);
      expect(parsed.superPriv).toBe(55);
      expect(parsed.legal).toBe(70);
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

  test("A5: deepEq handles ArrayBuffer, Error, prototypes (incl. SubArr), and primitive-key Set/Map", () => {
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

    // Prototypes (custom classes, null-proto, Array subclass)
    class A {
      x: number;
      constructor(x: number) { this.x = x; }
    }
    class B {
      x: number;
      constructor(x: number) { this.x = x; }
    }
    class SubArr extends Array<number> {}
    expect(deepEq(new A(1), new A(1))).toBe(true);
    expect(deepEq(new A(1), new B(1))).toBe(false);
    expect(deepEq(new A(1), { x: 1 })).toBe(false);
    expect(deepEq(new SubArr(1, 2), [1, 2])).toBe(false);
    expect(deepEq(new SubArr(1, 2), new SubArr(1, 2))).toBe(true);
    const nullProto = Object.assign(Object.create(null) as Record<string, number>, { x: 1 });
    expect(deepEq(nullProto, { x: 1 })).toBe(false);

    // Primitive-key Set & Map (order-independent) + cyclic plain objects
    expect(deepEq(new Set([1, 2, 3]), new Set([3, 1, 2]))).toBe(true);
    expect(deepEq(new Set([1, 2]), new Set([1, 3]))).toBe(false);
    expect(
      deepEq(
        new Map<string, { x: number }>([["a", { x: 1 }], ["b", { x: 2 }]]),
        new Map<string, { x: number }>([["b", { x: 2 }], ["a", { x: 1 }]]),
      ),
    ).toBe(true);
    expect(
      deepEq(
        new Map<string, { x: number }>([["a", { x: 1 }], ["b", { x: 2 }]]),
        new Map<string, { x: number }>([["b", { x: 9 }], ["a", { x: 1 }]]),
      ),
    ).toBe(false);

    interface Cyc { n: number; self?: Cyc }
    const c1: Cyc = { n: 1 };
    c1.self = c1;
    const c2: Cyc = { n: 1 };
    c2.self = c2;
    expect(deepEq(c1, c2)).toBe(true);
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
  test("query restricts deterministic to strict/rt, marks default-param E5001, skips cross-file body crawl, and collects declaration capabilities", () => {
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
export function defaultRandParam(x: number = Math.random()): number {
  return x;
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
import { defaultRandParam, extDestructRand, ExtWorker, type AppLog } from "./helper.js";

export interface NetCap extends Capability {
  fetch(url: string): string;
}

// 1. Mapped types & default-param E5001 in strict/rt signature determinism vs managed (undefined)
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
export function strictNativePure(r: { readonly n: number }): number {
  "use owned";
  return r.n;
}
export function strictLocalRand(): number {
  "use owned";
  return Math.random();
}
export function strictDefParam(x: number = Math.random()): number {
  "use owned";
  return x;
}
export function rtDefParam(x: number = Math.random()): number {
  "use rt";
  return x;
}
export function managedMappedPure<K extends string>(r: Record<K, number>): number {
  void r;
  return 1;
}
export function managedDefParam(x: number = Math.random()): number {
  return x;
}
export function managedCallDef(): number {
  return defaultRandParam();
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
    // Stage 2A: Record<K, number> is rejected as non-Native (E4002), while plain readonly Native records stay deterministic: true.
    expect(byName.get("strictMappedPure")?.deterministic).toBe(false);
    expect(byName.get("strictNativePure")?.deterministic).toBe(true);
    expect(byName.get("strictLocalRand")?.deterministic).toBe(false);
    expect(byName.get("strictDefParam")?.deterministic).toBe(false);
    expect(byName.get("rtDefParam")?.deterministic).toBe(false);
    expect(byName.get("managedMappedPure")?.deterministic).toBeUndefined();
    expect(byName.get("managedDefParam")?.deterministic).toBeUndefined();
    expect(byName.get("managedCallDef")?.deterministic).toBeUndefined();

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

  test("A3: TsHostSession caches files excluded from a real tsconfig, picks them up after tsconfig invalidation, and keeps ts-host domain-free", () => {
    const dir = makeTempDir("triad-session-excluded-");
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "extra"), { recursive: true });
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
            paths: {
              "@triad/core": [resolve(ROOT, "packages/core/src/index.ts")],
            },
          },
          include,
        },
        null,
        2,
      );
    writeFileSync(cfgPath, makeCfg(["./src/*.ts"]));
    const inProj = join(dir, "src/in.ts");
    const excluded = join(dir, "extra/outside.ts");
    writeFileSync(inProj, `export const inside: number = 1;\n`);
    writeFileSync(excluded, `export const outside: number = 2;\n`);

    const session = createTsSession(dir);
    try {
      const first = session.openForFiles([inProj]);
      expect(first.configDiagnostics).toEqual([]);
      expect(first.hostsByFile.has(inProj)).toBe(true);

      const second = session.openForFiles([excluded]);
      expect(second.hostsByFile.has(excluded)).toBe(true);
      expect(second.hostsByFile.get(excluded)!.getSemanticDiagnostics(excluded).diags).toEqual([]);

      // Re-opening the same excluded file should NOT call updateSnapshot again.
      const third = session.openForFiles([excluded]);
      expect(third.hostsByFile.has(excluded)).toBe(true);
      expect(third.hostsByFile.get(excluded)!.timings.snapshotMs).toBe(0);
      expect(third.hostsByFile.get(excluded)!.getSourceFile(inProj)).toBeUndefined();
      expect(third.hostsByFile.get(excluded)!.getSemanticDiagnostics(excluded).diags).toEqual([]);

      // Updating tsconfig.json and invalidating it transitions `excluded` into the real project.
      writeFileSync(cfgPath, makeCfg(["./src/*.ts", "./extra/*.ts"]));
      session.invalidateFiles([cfgPath]);
      const fourth = session.openForFiles([excluded]);
      expect(fourth.hostsByFile.get(excluded)!.getSourceFile(inProj)).toBeDefined();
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
