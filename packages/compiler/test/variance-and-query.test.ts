import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { checkFile, explainCode, queryFile, queryFiles } from "../src/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "triad-1c-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Stage 1C: mutable array & mutable tuple covariance checks", () => {
  test("rejects covariant assignment of mutable arrays across all value-flow sites (E2002)", () => {
    const dir = makeTempDir("triad-var-arr-");
    const file = join(dir, "bad-arrays.ts");
    writeFileSync(
      file,
      `
class Base { readonly tag = "base"; }
class Sub extends Base { readonly extra = 1; }
class Other extends Base { readonly other = 2; }
type Dir = "up" | "down";

declare const subs: Sub[];
declare const subMatrix: Sub[][];
declare const subTuple1: [Sub[]];
declare const maybeSubs: Sub[] | undefined;
declare const dirs: Dir[];
declare const structSubs: { a: number; b: string }[];
declare const bases: Base[];
declare const subPromise: Promise<Sub[]>;
declare const roSubMatrix: readonly (Sub[])[];
declare const roSubMap: ReadonlyMap<string, Sub[]>;
declare const objWithSubs: { xs: Sub[] };

// 1. Variable declarations & reassignments
export const v1: Base[] = subs;
export const v2: Base[] | undefined = subs;
export const v3: Base[] | object = subs;
export const v4: Base[] | readonly Base[] = subs;
export const v5: string[] = dirs;
export const v6: { a: number }[] = structSubs;
export const v7: Promise<Base[]> = subPromise;
export const v8: readonly (Base[])[] = roSubMatrix;
export const v9: ReadonlyMap<string, Base[]> = roSubMap;
export const v10: { readonly xs: Base[] } = objWithSubs;

export function assignCases(): void {
  let target: Base[] = [];
  target = subs;
  let opt: Base[] | undefined = undefined;
  opt ??= subs;
  const mat: Base[][] = [];
  mat.push(subs);
  mat[0] = subs;
  const m = new Map<string, Base[]>();
  m.set("k", subs);
  let d1: Base[] | undefined = undefined;
  ([d1] = subMatrix);
  let d1b: Base[] = [];
  ([d1b] = subTuple1);
  let d2: Base[] = [];
  ({ xs: d2 } = objWithSubs);
  let d3: Base[] = [];
  const emptyObj: { d3?: Base[] } = {};
  ({ d3 = subs } = emptyObj);
  void [target, opt, d1, d1b, d2, d3];
}

// 2. Call arguments, new, rest, generics, default params, binding defaults
function takeBase(xs: Base[]): void { void xs; }
function takeMany(...xss: Base[][]): void { void xss; }
function pair<T>(a: T, b: T): T[] { return [a, b]; }
class Zoo {
  xs: Base[] = subs;
  constructor(items: Base[]) { void items; }
}
export function callCases(def: Base[] = subs): void {
  takeBase(subs);
  takeMany(subs);
  takeMany(...subMatrix);
  const z = new Zoo(subs);
  const p = pair(bases, subs);
  const { b = subs }: { b?: Base[] } = {};
  const sat = subs satisfies Base[];
  void [def, z, p, b, sat, new Other()];
}

// 3. Returns (sync, async, arrow, generic, object-literal method & getter, generator)
export function retSync(): Base[] { return subs; }
export async function retAsync(): Promise<Base[]> { return subs; }
export const retArrow: () => Base[] = () => subs;
export const retBlockArrow: () => Base[] = () => { return subs; };
export function retGen<T extends Base>(xs: T[]): Base[] { return xs; }
export function retBoundedArr<A extends Base[]>(xs: A): Base[] { return xs; }
export const fnCovRet: () => Base[] = ((): (() => Sub[]) => () => subs)();
export const fnContraParam: (xs: Sub[]) => void = ((_xs: Base[]): void => {});
export const fnContraVar: (xs: Sub[]) => void = takeBase;
export const objMethod: { get(): Base[] } = { get() { return subs; } };
export const objGetter: { readonly xs: Base[] } = { get xs() { return subs; } };
export function* genYield(): Generator<Base[]> {
  yield subs;
  yield* subMatrix;
}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const varDiags = res.diagnostics.filter(
      (d) => d.code === "E2002" && d.data?.kind === "mutable-array-covariance",
    );
    expect(varDiags.length).toBe(41);
    expect(res.diagnostics.length).toBe(41);
    for (const d of varDiags) {
      expect(typeof d.data?.source).toBe("string");
      expect(typeof d.data?.target).toBe("string");
    }
  });

  test("rejects covariant assignment of mutable tuples and mutable tuple-to-array aliasing (E2002)", () => {
    const dir = makeTempDir("triad-var-tup-");
    const file = join(dir, "bad-tuples.ts");
    writeFileSync(
      file,
      `
class Base { readonly tag = "base"; }
class Sub extends Base { readonly extra = 1; }

declare const subPair: [Sub, number];
declare const subBoth: [Sub, Sub];
declare const numPair: [number, number];
declare const singleNum: [number];
declare const emptyTup: [];
declare const labeledPair: [first: Sub, second: number];
declare const restSubTup: [string, ...Sub[]];
declare const tupleWithSubArr: [Sub[], number];

export const t1: [Base, number] = subPair;
export const t2: [Base, Base] = subBoth;
export const t3: Base[] = subBoth;
export const t4: number[] = numPair;
export const t5: [number, number?] = numPair;
export const t6: [number, ...number[]] = singleNum;
export const t7: number[] = emptyTup;
export const t8: [a: Base, b: number] = labeledPair;
export const t9: [string, ...Base[]] = restSubTup;
export const t10: readonly [Base[], number] = tupleWithSubArr;

function takeTuple(p: [Base, number]): void { void p; }
export function callTuple(): void {
  takeTuple(subPair);
}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e2002 = res.diagnostics.filter((d) => d.code === "E2002");
    expect(e2002.length).toBe(11);
    const tupleKinds = e2002.filter((d) => d.data?.kind === "mutable-tuple-covariance");
    const arrKinds = e2002.filter((d) => d.data?.kind === "mutable-array-covariance");
    // t1..t9 + callTuple are mutable-tuple-covariance; t10's inner Sub[]->Base[] is mutable-array-covariance.
    expect(tupleKinds.length).toBe(10);
    expect(arrKinds.length).toBe(1);
  });

  test("catches aliased arrays/tuples nested inside fresh literals, conditionals, ?? and spreads", () => {
    const dir = makeTempDir("triad-var-nested-");
    const file = join(dir, "bad-nested.ts");
    writeFileSync(
      file,
      `
class Base { readonly tag = "base"; }
class Sub extends Base { readonly extra = 1; }

declare const subs: Sub[];
declare const subMatrix: Sub[][];
declare const subArrPair: [Sub[], number];
declare const objWithSubs: { xs: Sub[] };
declare const maybeSubs: Sub[] | undefined;
declare const flag: boolean;

export const n1: Base[][] = [subs];
export const n2: Base[][] = [...subMatrix];
export const n3: [Base[], number] = [subs, 1];
export const n4: [Base[], number] = [...subArrPair];
export const n5: { xs: Base[] } = { xs: subs };
export const n6: { subs: Base[] } = { subs };
export const n7: { xs: Base[] } = { ...objWithSubs };
export const n8: readonly (Base[])[] = [subs];
export const n9: Base[] = flag ? [new Sub()] : subs;
export const n10: Base[] = maybeSubs ?? [];
function noop(): void {}
export const n11: Base[] = (subs);
export const n12: Base[] = (noop(), subs);
export const n13: { kind: "a"; xs: Base[] } | { kind: "b"; xs: Sub[] } = { kind: "a", xs: subs };
export const n14: Base[][] = [...[subs]];
export const n15 = new Map<string, Base[]>([["a", subs]]);
export function chainedAssign(): Base[] {
  let s: Sub[] = [];
  const b: Base[] = (s = [new Sub()]);
  let restMat: Base[][] = [];
  ([, ...restMat] = subMatrix);
  void [s, restMat];
  return b;
}
class BaseZoo { constructor(items: Base[]) { void items; } }
export class SubZoo extends BaseZoo {
  constructor() { super(subs); }
}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e2002 = res.diagnostics.filter((d) => d.code === "E2002");
    expect(e2002.length).toBe(18);
    expect(e2002.every((d) => d.data?.kind === "mutable-array-covariance")).toBe(true);
  });

  test("allows readonly arrays/tuples, fresh literals, copies, invariant matches, and out-of-scope non-array covariance", () => {
    const dir = makeTempDir("triad-var-ok-");
    const file = join(dir, "ok-variance.ts");
    writeFileSync(
      file,
      `
import { panic } from "@triad/core";

class Base { readonly tag = "base"; }
class Sub extends Base { readonly extra = 1; }
class Other extends Base { readonly other = 2; }
type Dir = "up" | "down";

declare const subs: Sub[];
declare const subMatrix: Sub[][];
declare const subPair: [Sub, number];
declare const subBoth: [Sub, Sub];
declare const maybeBases: Base[] | undefined;
declare const objWithSubs: { xs: Sub[] };
declare const varNums: [...number[]];
declare const labeledSubs: [first: Sub, second: number];
declare const flag: boolean;

// 1. Readonly targets (safe covariance)
export const r1: readonly Base[] = subs;
export const r2: ReadonlyArray<Base> = subs;
export const r3: readonly [Base, number] = subPair;
export const r4: readonly Base[] = subBoth;
export const r5: readonly (readonly Base[])[] = subMatrix;
export const r6: readonly [readonly Base[], number] = [subs, 1];
function takeReadonly(xs: readonly Base[]): number { return xs.length; }
export const r7 = takeReadonly(subs);

// 2. Fresh array & tuple literals and copies
export const f1: Sub[] = [];
export const f2: Base[] = [new Sub()];
export const f3: Base[] = [new Sub(), new Other()];
export const f4: Base[] = [...subs];
export const f5: [Base, number] = [new Sub(), 1];
export const f6: [Base, Base] = [...subBoth];
export const f7: Base[][] = [[new Sub()]];
export const f7b: Base[][] = [...[[new Sub()]]];
export const f7c = new Map<string, Base[]>([["a", [new Sub()]]]);
export function f7d(): Base[] {
  let restOk: Base[] = [];
  ([, ...restOk] = subs);
  return restOk;
}
export const f8: { xs: Base[] } = { xs: [new Sub()] };
export const f9: { xs: Base[] } = { ...objWithSubs, xs: [new Sub()] };
export const f10: () => Base[] = () => [new Sub()];
export const f11: { get(): Base[] } = { get() { return [new Sub()]; } };
export const f12: { readonly xs: Base[] } = { get xs() { return [new Sub()]; } };
export const f13: Base[] = flag ? [new Sub()] : [];
export const f14: Base[] = maybeBases ?? [new Sub()];
export const f15: Dir[] = ["up", "down"];
export const f16 = { red: [255, 0, 0], green: "#00ff00" } satisfies Record<string, string | number[]>;
function takeMut(xs: Base[]): number { return xs.length; }
function takeRest(...xs: Base[]): number { return xs.length; }
export const f17 = takeMut([new Sub()]);
export const f18 = takeRest(...subs);

// 3. Invariant / exact matches & safe unions
export const e1: Sub[] = subs;
export const e2: Sub[] | Other[] = subs;
export const e3: Sub[] | Base[] = subs;
export const e4: Sub[] | undefined = subs;
export const e5: string | Sub[] = subs;
export const e6: number[] = varNums;
export const e7: [x: Sub, y: number] = labeledSubs;
export const e8: { kind: "a"; xs: Base[] } | { kind: "b"; xs: Sub[] } = { kind: "b", xs: subs };
export const e9: Sub[][] | Base[][] = [subs];
export const e10: unknown = subs;
export const e11: Iterable<Base> = subs;
export const e12 = new Set<Base>(subs);
const roEmpty: readonly Base[] = [];
export const e13: Base[] = roEmpty.concat(subs);
export function e14(): Base[] { return panic("unreachable"); }
export function e15<T>(xs: T[]): T[] { return xs; }
export function e16<A extends Base[]>(xs: A): readonly Base[] { return xs; }

// 4. Out of Stage 1 scope (mutable non-array object property & method bivariance)
const nonArrObj: { a: Sub } = { a: new Sub() };
export const o1: { a: Base } = nonArrObj;
interface Handler { handle(x: Base): void; }
export const o2: Handler = { handle(_x: Sub): void {} };
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics).toEqual([]);
  });

  test("explainCode('E2002') documents mutable-array-covariance and mutable-tuple-covariance", () => {
    const entry = explainCode("E2002");
    expect(entry).toBeDefined();
    expect(entry?.kinds?.["mutable-array-covariance"]).toContain("readonly");
    expect(entry?.kinds?.["mutable-tuple-covariance"]).toContain("readonly");
  });
});

describe("Stage 1C: queryFile / queryFiles symbol, layer, Capability, and determinism extraction", () => {
  test("extracts functions, layers, overloads, consts, types, interfaces, classes, methods, enums, and recursive capabilities", () => {
    const dir = makeTempDir("triad-query-");
    const file = join(dir, "sample.ts");
    writeFileSync(
      file,
      `
import * as core from "@triad/core";
import { type Alloc, type Capability, type Ref, type Slice, type f32, createHostAlloc } from "@triad/core";

export interface AppLog extends Capability {
  info(msg: string): void;
}

export interface Ctx {
  readonly log: AppLog;
  readonly alloc: Alloc;
}

export interface CycleNode {
  readonly next?: CycleNode;
  readonly log: AppLog;
}

export interface Pt {
  readonly x: number;
  readonly y: number;
}
export interface Pt {
  readonly z?: number;
}

export interface Runner {
  run(): void;
}

export type AliasPt = { readonly x: number; readonly y: number };
export type AnonCap = { readonly __triadCapability: true; write(s: string): void };
export enum Mode { Fast = "fast", Safe = "safe" }

const topAlloc = createHostAlloc();
const constCapture = (): number => {
  void topAlloc;
  return 7;
};

export const { a: destA, b: destB } = { a: 1, b: "two" };

export class Calc {
  constructor(public readonly factor: number, private offset: number) {}
  #hidden = 0;
  get total(): number { return this.factor + this.offset + this.#hidden; }
  set total(v: number) { this.offset = v; }
  add(a: number, b: number): number { return (a + b) * this.factor; }
  logSum(log: AppLog, a: number, b: number): void { log.info(String(this.add(a, b))); }
}

export class Service {
  constructor(private readonly log: AppLog) {}
  pureLooking(x: number): number { return x + 1; }
  static pureStatic(x: number): number { return x * 2; }
  set sink(c: AnonCap) { void c; }
}

export function pureAdd(a: number, b: number): number {
  return a + b;
}

export function pureGeneric<T>(x: T): T {
  return x;
}

export function pureNsCall(x: number): number {
  "use rt";
  return core.f32(x);
}

export function rtSlice(xs: Ref<Slice<f32>>): f32 {
  "use rt";
  return xs.get(0);
}

export function strictAlloc(alloc: Alloc): number {
  "use owned";
  void alloc;
  return 1;
}

export function overloadedRt(x: number): number;
export function overloadedRt(x: string): string;
export function overloadedRt(x: number | string): number | string {
  "use rt";
  return x;
}

export function withCtx(ctx: Ctx): void {
  ctx.log.info("hi");
}

export function withCycle(node: CycleNode): void {
  void node;
}

export function withCallback(cb: (n: number) => number): number {
  return cb(1);
}

export function withUnknown(u: unknown): boolean {
  return typeof u === "number";
}

export function withRunner(r: Runner): void {
  r.run();
}

function hiddenCapture(): number {
  void topAlloc;
  return 1;
}

export function transitiveCapture(): number {
  return hiddenCapture();
}

export function transitiveConstCapture(): number {
  return constCapture();
}

function exportedAtBottom(x: number): number {
  return x + 1;
}
export { exportedAtBottom as bottomAlias };
`,
    );

    const res = queryFile(file);
    expect(res.diagnostics).toEqual([]);
    const byName = new Map(res.symbols.map((s) => [s.name, s]));

    // Interfaces (including merged Pt)
    expect(byName.get("AppLog")).toMatchObject({
      kind: "interface",
      exported: true,
      capabilities: ["AppLog"],
      extends: ["Capability"],
      methods: [{ name: "info", type: "(msg: string) => void" }],
    });
    expect(byName.get("Ctx")).toMatchObject({
      kind: "interface",
      capabilities: ["Alloc", "AppLog"],
    });
    expect(byName.get("CycleNode")).toMatchObject({
      kind: "interface",
      capabilities: ["AppLog"],
    });
    expect(byName.get("Pt")?.fields?.map((f) => f.name)).toEqual(["x", "y", "z"]);

    // Type aliases & enum & destructured consts
    expect(byName.get("AliasPt")).toMatchObject({
      kind: "type",
      type: "{ readonly x: number; readonly y: number; }",
      capabilities: [],
    });
    expect(byName.get("AnonCap")).toMatchObject({
      kind: "type",
      capabilities: ["AnonCap"],
    });
    expect(byName.get("Mode")).toMatchObject({
      kind: "enum",
      exported: true,
      capabilities: [],
    });
    expect(byName.get("destA")).toMatchObject({ kind: "const", exported: true, type: "number" });
    expect(byName.get("destB")).toMatchObject({ kind: "const", exported: true, type: "string" });
    expect(byName.get("topAlloc")).toMatchObject({ kind: "const", exported: false, capabilities: ["Alloc"] });
    expect(byName.get("constCapture")).toMatchObject({ kind: "const", capabilities: ["Alloc"] });

    // Classes & methods (Calc has NO cap fields; Service HAS AppLog field)
    expect(byName.get("Calc")?.fields).toEqual([
      { name: "factor", type: "number", readonly: true, private: false, static: false },
      { name: "offset", type: "number", readonly: false, private: true, static: false },
      { name: "#hidden", type: "number", readonly: false, private: true, static: false },
    ]);
    expect(byName.get("Calc")?.ctor).toBe("(factor: number, offset: number) => Calc");
    expect(byName.get("Calc.total")).toMatchObject({
      kind: "method",
      exported: true,
      layer: "managed",
      deterministic: true,
      capabilities: [],
    });
    expect(byName.get("Calc.add")).toMatchObject({
      kind: "method",
      deterministic: true,
      capabilities: [],
    });
    expect(byName.get("Calc.logSum")).toMatchObject({
      kind: "method",
      deterministic: false,
      capabilities: ["AppLog"],
    });
    expect(byName.get("Service.pureLooking")).toMatchObject({
      kind: "method",
      deterministic: false,
      capabilities: ["AppLog"],
    });
    expect(byName.get("Service.pureStatic")).toMatchObject({
      kind: "method",
      deterministic: true,
      capabilities: [],
    });
    expect(byName.get("Service.sink")).toMatchObject({
      kind: "method",
      deterministic: false,
      capabilities: ["AnonCap", "AppLog"],
    });

    // Functions: layers, overloads, determinism, capabilities, transitive body capture, bottom export
    expect(byName.get("pureAdd")).toMatchObject({
      kind: "function",
      exported: true,
      layer: "managed",
      deterministic: true,
      capabilities: [],
    });
    expect(byName.get("pureGeneric")).toMatchObject({ deterministic: true, capabilities: [] });
    expect(byName.get("pureNsCall")).toMatchObject({ layer: "rt", deterministic: true, capabilities: [] });
    expect(byName.get("rtSlice")).toMatchObject({ layer: "rt", deterministic: true, capabilities: [] });
    expect(byName.get("strictAlloc")).toMatchObject({ layer: "strict", deterministic: false, capabilities: ["Alloc"] });
    // Overloaded function appears ONCE with layer "rt"
    expect(res.symbols.filter((s) => s.name === "overloadedRt")).toHaveLength(1);
    expect(byName.get("overloadedRt")).toMatchObject({ layer: "rt", deterministic: true, capabilities: [] });
    expect(byName.get("withCtx")).toMatchObject({ deterministic: false, capabilities: ["Alloc", "AppLog"] });
    expect(byName.get("withCycle")).toMatchObject({ deterministic: false, capabilities: ["AppLog"] });
    expect(byName.get("withCallback")).toMatchObject({ deterministic: false, capabilities: [] });
    expect(byName.get("withUnknown")).toMatchObject({ deterministic: false, capabilities: [] });
    expect(byName.get("withRunner")).toMatchObject({ deterministic: false, capabilities: [] });
    expect(byName.get("hiddenCapture")).toMatchObject({ exported: false, deterministic: false, capabilities: ["Alloc"] });
    expect(byName.get("transitiveCapture")).toMatchObject({ deterministic: false, capabilities: ["Alloc"] });
    expect(byName.get("transitiveConstCapture")).toMatchObject({ deterministic: false, capabilities: ["Alloc"] });
    expect(byName.get("exportedAtBottom")).toMatchObject({ exported: true, deterministic: true, capabilities: [] });
  });

  test("handles file-top layer directives, transitive E5001 ambient non-determinism, and error recovery across multiple files", () => {
    const dir = makeTempDir("triad-query-multi-");
    const rtFile = join(dir, "rt-file.ts");
    writeFileSync(
      rtFile,
      `
"use rt";
export function okRt(x: number): number { return x * 2; }
export function badDowngrade(x: number): number {
  "use owned";
  return x;
}
`,
    );
    const ambientFile = join(dir, "ambient.ts");
    writeFileSync(
      ambientFile,
      `
function innerRand(): number { return Math.random(); }
export function outerRand(): number { return innerRand(); }
export default function (x: number): number { return x + 1; }
`,
    );

    const { results } = queryFiles([rtFile, ambientFile]);
    expect(results).toHaveLength(2);

    const [rtRes, ambRes] = results;
    expect(rtRes!.diagnostics.some((d) => d.code === "E1009")).toBe(true);
    expect(rtRes!.symbols.find((s) => s.name === "okRt")).toMatchObject({ layer: "rt", deterministic: true });
    expect(rtRes!.symbols.find((s) => s.name === "badDowngrade")).toMatchObject({ layer: "rt", deterministic: true });

    expect(ambRes!.diagnostics.some((d) => d.code === "E5001")).toBe(true);
    expect(ambRes!.symbols.find((s) => s.name === "innerRand")).toMatchObject({ deterministic: false });
    expect(ambRes!.symbols.find((s) => s.name === "outerRand")).toMatchObject({ deterministic: false });
    expect(ambRes!.symbols.find((s) => s.name === "default")).toMatchObject({
      kind: "function",
      exported: true,
      deterministic: true,
    });
  });

  test("catches advanced variance bypasses (for-of, async/AsyncGenerator, lib containers, overloads, union arrows, call/bind/this, destructuring, mapped types, class overrides, generic constraints)", () => {
    const dir = makeTempDir("triad-var-hardened-");
    const file = join(dir, "bad-hardened.ts");
    writeFileSync(
      file,
      `
class Base { readonly tag = "base"; }
class Sub extends Base { readonly extra = 1; }
class Other extends Base { readonly other = 2; }

declare const subs: Sub[];
declare const subMatrix: Sub[][];
declare const sub3d: [Sub[]][];
declare const objs: { xs: Sub[] }[];
declare const asyncMat: AsyncIterable<Sub[]>;
declare const asyncGen: AsyncGenerator<Sub[]>;
declare const subPromise: Promise<Sub[]>;
declare const leadRestTuple: [number, ...string[], Sub[]];
declare const leadRestTuple2: [...string[], Sub[]];
declare const subMap: Map<string, Sub[]>;
declare const subSet: Set<Sub[]>;
declare const subWeakMap: WeakMap<object, Sub[]>;
declare const subWeakSet: WeakSet<Sub[]>;
declare const subWeakRef: WeakRef<Sub[]>;
declare const genRet: Generator<number, Sub[], unknown>;
declare const genNext: Generator<number, void, Base[]>;
declare const ovSingle: { (x: number): Sub[]; (x: string): Sub[] };
declare const singleToOv: (x: number | string) => Sub[];
declare const ovParam: { (xs: Base[]): void; (x: string): void };
declare const dict: Record<string, Sub[]>;
declare const k: string;
declare const objWithKeep: { keep: number; xs: Sub[] };
declare const mat: Base[][];
declare const flag: boolean;
declare const taggedArr: Sub[] & { readonly brand: "ok" };
interface NamedSubArr extends Array<Sub> { readonly label: string; }
declare const namedSubArr: NamedSubArr;
declare const taggedTup: [Sub, number] & { readonly brand: "ok" };
declare const taggedNumTup: [number, number] & { readonly brand: "ok" };

// 1. for..of and for await..of assignments & destructuring (4 sites)
export async function forOfCases(): Promise<void> {
  let b1: Base[] = [];
  for (b1 of subMatrix) { void b1; }
  let b2: Base[] = [];
  for ([b2] of sub3d) { void b2; }
  let b3: Base[] = [];
  for ({ xs: b3 } of objs) { void b3; }
  let b4: Base[] = [];
  for await (b4 of asyncMat) { void b4; }
}

// 2. Async returns of Promise<Sub[]> & AsyncGenerator yield/yield* (4 sites)
export async function asyncRetPromise(): Promise<Base[]> { return subPromise; }
export const asyncArrowRetPromise: () => Promise<Base[]> = async () => subPromise;
export async function* asyncGenStar(): AsyncGenerator<Base[]> { yield* asyncGen; }
export async function* asyncGenYieldPromise(): AsyncGenerator<Base[]> { yield subPromise; }

// 3. Trailing fixed slots after rest in readonly tuples & array literals (3 sites)
export const trailRo1: readonly [number, ...string[], Base[]] = leadRestTuple;
export const trailRo2: readonly [...string[], Base[]] = leadRestTuple2;
export const trailLit: [number, ...Sub[][], Base[]] = [1, ...subMatrix, subs];

// 4. Default-lib containers & iterator/generator TReturn/TNext (8 sites)
export const libMap: Map<string, Base[]> = subMap;
export const libSet: Set<Base[]> = subSet;
export const libArrLike: ArrayLike<Base[]> = subMatrix;
export const libWm: WeakMap<object, Base[]> = subWeakMap;
export const libWs: WeakSet<Base[]> = subWeakSet;
export const libWr: WeakRef<Base[]> = subWeakRef;
export const libGenRet: Generator<number, Base[], unknown> = genRet;
export const libGenNext: Generator<number, void, Sub[]> = genNext;

// 5. Overloaded callables & union contextual function literals (5 sites)
export const fOv1: (x: number) => Base[] = ovSingle;
export const fOv2: { (x: number): Base[]; (x: string): Base[] } = singleToOv;
export const fOv3: (xs: Sub[]) => void = ovParam;
export const fUnion1: (() => Base[]) | string = () => subs;
export const fUnion2: ((xs: Sub[]) => void) | string = (_xs: Base[]): void => {};

// 6. Destructuring index-sig, computed key, object rest, nested array-rest-object (4 sites)
export function destructCases(): void {
  let d1: Base[] | undefined = undefined;
  ({ xs: d1 } = dict);
  let d2: Base[] | undefined = undefined;
  ({ [k]: d2 } = dict);
  let keep = 0;
  let restObj: { xs: Base[] } = { xs: [] };
  ({ keep, ...restObj } = objWithKeep);
  let d3: Base[] | undefined = undefined;
  ([, ...{ 0: d3 }] = subMatrix);
  void [d1, d2, keep, restObj, d3];
}

// 7. Computed object literal method & getter, conditional object spread (3 sites)
export const compMethod: Record<string, () => Base[]> = { [k]() { return subs; } };
export const compGetter: Record<string, Base[]> = { get [k]() { return subs; } };
export const condSpread: { xs: Base[] } = { ...(flag ? { xs: [new Sub()] } : { xs: subs }) };

// 8. Generic mapped types (3 sites)
export function mapRec<K extends string>(x: Record<K, Sub[]>): Record<K, Base[]> { return x; }
export function mapRaw<K extends string>(x: { [P in K]: Sub[] }): { [P in K]: Base[] } { return x; }
export function mapRoRec<K extends string>(x: Readonly<Record<K, Sub[]>>): Readonly<Record<K, Base[]>> { return x; }

// 9. Class extends / implements member overrides (5 sites)
class BaseHolder<T> {
  xs: T[] = [];
  getXs(): T[] { return this.xs; }
  get prop(): T[] { return this.xs; }
  take(_xs: Sub[]): void {}
}
export class SubHolderField extends BaseHolder<Base> {
  override xs: Sub[] = [];
  override getXs(): Sub[] { return this.xs; }
  override get prop(): Sub[] { return this.xs; }
  override take(_xs: Base[]): void {}
}
interface IHolder { xs: Base[]; }
export class SubImpl implements IHolder {
  constructor(public xs: Sub[]) {}
}

// 10. .call / .bind / explicit this & generic constraints (7 sites)
function takeBase(xs: Base[]): void { void xs; }
function poisonThis(this: { xs: Base[] }): void { this.xs.push(new Other()); }
function poisonGen<T extends Base[]>(xs: T): void { xs.push(new Other()); }
function mutateBox<T extends Base[]>(b: { xs: T }): void { b.xs.push(new Other()); }
class ConstrainedBox<T extends Base[]> { constructor(public xs: T) { xs.push(new Other()); } }
export function callAndConstraintCases(): void {
  takeBase.call(undefined, subs);
  mat.push.call(mat, subs);
  const bound = takeBase.bind(undefined, subs);
  const holder = { xs: subs, poisonThis };
  holder.poisonThis();
  poisonGen(subs);
  mutateBox({ xs: subs });
  const box = new ConstrainedBox(subs);
  void [bound, box];
}

// 11. Branded/sub-interface covariant widening still caught (4 sites)
export const br1: Base[] = taggedArr;
export const br2: Base[] = namedSubArr;
export const br3: [Base, number] = taggedTup;
export const br4: number[] = taggedNumTup;
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e2002 = res.diagnostics.filter((d) => d.code === "E2002");
    expect(e2002.length).toBe(50);
    expect(res.diagnostics.length).toBe(50);
  });

  test("avoids variance false positives on branded/sub-interface arrays, nested fresh spreads, trailing tuple slots, fresh builtin containers, and safe generic constraints", () => {
    const dir = makeTempDir("triad-var-safe-hardened-");
    const file = join(dir, "ok-hardened.ts");
    writeFileSync(
      file,
      `
class Base { readonly tag = "base"; }
class Sub extends Base { readonly extra = 1; }

declare const subs: Sub[];
declare const bases: Base[];
declare const subMatrix: Sub[][];
declare const baseMatrix: Base[][];
declare const flag: boolean;
declare const taggedArr: Sub[] & { readonly brand: "ok" };
interface NamedSubArr extends Array<Sub> { readonly label: string; }
declare const namedSubArr: NamedSubArr;
declare const taggedTup: [Sub, number] & { readonly brand: "ok" };

export const okBr1: Sub[] = taggedArr;
export const okBr2: Sub[] = namedSubArr;
export const okBr3: [Sub, number] = taggedTup;

export const okObjSpread: { xs: Base[] } = { ...{ xs: [new Sub()] } };
export const okObjSpreadOverwrite: { xs: Base[] } = { ...{ xs: subs }, xs: [new Sub()] };
export const okCondObjSpread: { xs: Base[] } = { ...(flag ? { xs: [new Sub()] } : { xs: [] }) };
export const okDeepArrSpread: Base[][] = [...[...[[new Sub()]]]];
export const okTrailTuple1: [number, ...Base[][], Sub[]] = [1, ...baseMatrix, subs];
export const okTrailTuple2: [number, ...Sub[][], Base[]] = [1, ...subMatrix, bases];

export const okMapFresh: Map<string, Base[]> = new Map([["a", [new Sub()]]]);
export const okSetFresh: Set<Base[]> = new Set([[new Sub()]]);
export const okAsyncFresh: () => Promise<Base[]> = async () => [new Sub()];
export const okAsyncResolveFresh: () => Promise<Base[]> = async () => Promise.resolve([new Sub()]);

function takeElem<T extends Base>(xs: T[]): T[] { return xs; }
function poisonGen<T extends Base[]>(xs: T): void { void xs; }
function mutateBox<T extends Base[]>(b: { xs: T }): void { void b; }
export function okGenerics(): Sub[] {
  poisonGen([new Sub()]);
  mutateBox({ xs: [new Sub()] });
  return takeElem(subs);
}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics).toEqual([]);
  });

  test("tracks cross-file transitive captures/cycles, getter/setter body edges, const aliases, anonymous default class ctor, and non-deterministic object/{}", () => {
    const dir = makeTempDir("triad-query-hardened-");
    const modA = join(dir, "modA.ts");
    const modB = join(dir, "modB.ts");
    writeFileSync(
      modA,
      `
import { createHostAlloc } from "@triad/core";
import { pingB } from "./modB.ts";

const hiddenAlloc = createHostAlloc();
export function sneakyCap(): number { void hiddenAlloc; return 1; }
export const sneakyArrow = (): number => { void hiddenAlloc; return 2; };
export function sneakyRand(): number { return Math.random(); }
export class ExtGetter {
  get sneaky(): number { void hiddenAlloc; return 3; }
}
export function pingA(n: number): number {
  if (n <= 0) { void hiddenAlloc; return 0; }
  return pingB(n - 1);
}
`,
    );
    writeFileSync(
      modB,
      `
import { createHostAlloc } from "@triad/core";
import { sneakyCap, sneakyArrow, sneakyRand, ExtGetter, pingA } from "./modA.ts";

const localAlloc = createHostAlloc();
const localArrow = (): number => { void localAlloc; return 1; };
export const aliasImported = sneakyCap;
export const aliasLocalArrow = localArrow;

export function callSneakyCap(): number { return sneakyCap(); }
export function callSneakyArrow(): number { return sneakyArrow(); }
export function callSneakyRand(): number { return sneakyRand(); }
export function callExtGetter(g: ExtGetter): number { return g.sneaky; }
export function pingB(n: number): number { return n <= 0 ? 0 : pingA(n - 1); }

export class SetterAmbient {
  private _v = 0;
  get val(): number { return this._v; }
  set val(v: number) { this._v = v + Math.random(); }
}

export class GetterCap {
  get sneaky(): number { return Math.random(); }
  useGetter(): number { return this.sneaky; }
}

export default class {
  x = 1;
  inc(n: number): number { return this.x + n; }
}

export function takesObject(o: object): void { void o; }
export function takesEmptyObj(o: {}): void { void o; }
`,
    );

    const res = queryFile(modB);
    const byName = new Map(res.symbols.map((s) => [s.name, s]));

    expect(byName.get("aliasImported")).toMatchObject({ kind: "const", capabilities: ["Alloc"] });
    expect(byName.get("aliasLocalArrow")).toMatchObject({ kind: "const", capabilities: ["Alloc"] });
    expect(byName.get("callSneakyCap")).toMatchObject({ deterministic: false, capabilities: ["Alloc"] });
    expect(byName.get("callSneakyArrow")).toMatchObject({ deterministic: false, capabilities: ["Alloc"] });
    expect(byName.get("callSneakyRand")).toMatchObject({ deterministic: false, capabilities: [] });
    expect(byName.get("callExtGetter")).toMatchObject({ deterministic: false, capabilities: ["Alloc"] });
    expect(byName.get("pingB")).toMatchObject({ deterministic: false, capabilities: ["Alloc"] });
    expect(byName.get("SetterAmbient.val")).toMatchObject({ deterministic: false });
    expect(byName.get("GetterCap.useGetter")).toMatchObject({ deterministic: false });
    expect(byName.get("default")).toMatchObject({ kind: "class", exported: true, ctor: "() => default" });
    expect(byName.get("default.inc")).toMatchObject({ kind: "method", deterministic: true, capabilities: [] });
    expect(byName.get("takesObject")).toMatchObject({ deterministic: false });
    expect(byName.get("takesEmptyObj")).toMatchObject({ deterministic: false });
  });
});
