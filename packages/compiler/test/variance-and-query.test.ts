import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  checkFile as rawCheckFile,
  explainCode,
  queryFile as rawQueryFile,
  queryFiles as rawQueryFiles,
} from "../src/index.ts";
import { useSharedTsSession } from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-1c-");
const checkFile: typeof rawCheckFile = (file, opts) =>
  rawCheckFile(file, { session: getSession(), ...opts });
const queryFile: typeof rawQueryFile = (file, opts) =>
  rawQueryFile(file, { session: getSession(), ...opts });
const queryFiles: typeof rawQueryFiles = (files, opts) =>
  rawQueryFiles(files, { session: getSession(), ...opts });

describe("Stage 1C: mutable array & mutable tuple covariance checks", () => {
  test("rejects covariant assignment of mutable arrays across all value-flow sites (E2005) with context-specific messages", () => {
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
  let d1b: Base[] = [];
  ([d1b] = subTuple1);
  let d2: Base[] = [];
  ({ xs: d2 } = objWithSubs);
  void [target, opt, d1b, d2];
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
}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const varDiags = res.diagnostics.filter(
      (d) => d.code === "E2005" && d.data?.kind === "mutable-array-covariance",
    );
    const tupDiags = res.diagnostics.filter(
      (d) => d.code === "E2005" && d.data?.kind === "mutable-tuple-covariance",
    );
    expect(varDiags.length).toBe(37);
    expect(tupDiags.length).toBe(1);
    expect(res.diagnostics.length).toBe(38);
    for (const d of varDiags) {
      expect(typeof d.data?.source).toBe("string");
      expect(typeof d.data?.target).toBe("string");
    }

    // Verify context-specific remediation messages across direct, nested, and contravariant-param sites
    const byLine = new Map(varDiags.map((d) => [d.range.start.line, d]));
    // v1: Base[] = subs (direct)
    expect(byLine.get(20)?.data?.context).toBe("direct");
    expect(byLine.get(20)?.message).toContain("use 'readonly' on the target or copy with '[...]'");
    // v7..v10: Promise<Base[]>, readonly (Base[])[], ReadonlyMap, { readonly xs: Base[] } (nested)
    for (const line of [26, 27, 28, 29]) {
      expect(byLine.get(line)?.data?.context).toBe("nested");
      expect(byLine.get(line)?.message).toContain("make the nested array/tuple 'readonly'");
    }
    // fnContraParam & fnContraVar (contravariant-param)
    for (const line of [75, 76]) {
      expect(byLine.get(line)?.data?.context).toBe("contravariant-param");
      expect(byLine.get(line)?.message).toContain("widen the parameter to 'readonly' or match the element type");
      expect(byLine.get(line)?.message).not.toContain("copy with '[...]'");
    }
  });

  test("rejects covariant assignment of mutable tuples and mutable tuple-to-array aliasing (E2005)", () => {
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
    const e2005 = res.diagnostics.filter((d) => d.code === "E2005");
    expect(e2005.length).toBe(11);
    const tupleKinds = e2005.filter((d) => d.data?.kind === "mutable-tuple-covariance");
    const arrKinds = e2005.filter((d) => d.data?.kind === "mutable-array-covariance");
    // t1..t9 + callTuple are mutable-tuple-covariance; t10's inner Sub[]->Base[] is mutable-array-covariance (nested).
    expect(tupleKinds.length).toBe(10);
    expect(arrKinds.length).toBe(1);
    expect(arrKinds[0]?.data?.context).toBe("nested");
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
  void s;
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
    const e2005 = res.diagnostics.filter((d) => d.code === "E2005");
    expect(e2005.length).toBe(17);
    expect(e2005.every((d) => d.data?.kind === "mutable-array-covariance")).toBe(true);
  });

  test("allows readonly arrays/tuples, fresh literals, copies, invariant matches, generic constraints, and out-of-scope non-array covariance", () => {
    const dir = makeTempDir("triad-var-ok-");
    const file = join(dir, "ok-variance.ts");
    writeFileSync(
      file,
      `
import { panic } from "@kw4r3n/triad-core";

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
export const f7c = new Map<string, Base[]>([["a", [new Sub()]]]);
export function f7d(): Base[] {
  let restOk: Base[] = [];
  ([, ...restOk] = subs);
  return restOk;
}
export const f8: { xs: Base[] } = { xs: [new Sub()] };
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

// 3. Invariant / exact matches, safe unions, and generic constraints (out of Stage 1 variance scope)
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
function acceptUnknownArr<T extends unknown[]>(xs: T): number { return xs.length; }
function acceptObjectArr<T extends object[]>(xs: T): number { return xs.length; }
export const e17 = acceptUnknownArr(subs) + acceptObjectArr(subs);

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

  test("explainCode documents split codes E2002 (unawaited-promise), E2005 (variance), and E2006 (ensures)", () => {
    const e2002 = explainCode("E2002");
    expect(e2002?.title).toContain("Promise");
    expect(e2002?.kinds).toBeUndefined();

    const e2005 = explainCode("E2005");
    expect(e2005?.kinds?.["mutable-array-covariance"]).toContain("readonly");
    expect(e2005?.kinds?.["mutable-tuple-covariance"]).toContain("readonly");

    const e2006 = explainCode("E2006");
    expect(e2006?.title).toContain("ensures");
    expect(e2006?.kinds).toBeUndefined();
  });
});

describe("Stage 1C: queryFile / queryFiles symbol, layer, Capability, and strict/rt determinism extraction", () => {
  test("extracts functions, layers, overloads, consts, types, interfaces, classes, methods, enums, Capability inheritance chains, and prevents Calc method pollution", () => {
    const dir = makeTempDir("triad-query-");
    const file = join(dir, "sample.ts");
    writeFileSync(
      file,
      `
import * as core from "@kw4r3n/triad-core";
import { type Alloc, type Capability, type Ref, type Slice, type f32 } from "@kw4r3n/triad-core";

export interface AppLog extends Capability {
  info(msg: string): void;
}
export interface Fs extends Capability {
  read(path: string): string;
}
export interface FakeFs extends Fs {
  reset(): void;
}
export interface DeepFakeFs extends FakeFs {
  readonly tag: string;
}
export class ImplFs implements Fs {
  readonly __triadCapability = true as const;
  read(path: string): string { return path; }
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

export function useCalc(c: Calc): number {
  return c.add(1, 2);
}

export function useService(s: Service): number {
  return s.pureLooking(1);
}

export function useFakeFs(fs: FakeFs): string {
  return fs.read("a");
}

export function useDeepFakeFs(fs: DeepFakeFs): string {
  return fs.read("a");
}

export function useImplFs(fs: ImplFs): string {
  return fs.read("a");
}

export function useRawCap(c: Capability): void {
  void c;
}

export function pureAdd(a: number, b: number): number {
  return a + b;
}

export function pureGeneric<T>(x: T): T {
  return x;
}

export function pureNsCall(x: number): f32 {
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

export function strictPure(x: number): number {
  "use owned";
  return x + 1;
}

export function strictWithCallback(cb: (n: number) => number): number {
  "use owned";
  return cb(1);
}

export function strictWithUnknown(u: unknown): boolean {
  "use owned";
  return typeof u === "number";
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

function exportedAtBottom(x: number): number {
  return x + 1;
}
export { exportedAtBottom as bottomAlias };
`,
    );

    const res = queryFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // Stage 2A: strictWithCallback (E4003), strictWithUnknown (E4002), and overloadedRt (E4002) now emit strict/rt diagnostics.
    expect(res.diagnostics.some((d) => d.code === "E4003")).toBe(true);
    expect(res.diagnostics.some((d) => d.code === "E4002")).toBe(true);
    const byName = new Map(res.symbols.map((s) => [s.name, s]));

    // Interfaces (including merged Pt and Capability inheritance chain excluding root `Capability`)
    expect(byName.get("AppLog")).toMatchObject({
      kind: "interface",
      exported: true,
      capabilities: ["AppLog"],
      extends: ["Capability"],
      methods: [{ name: "info", type: "(msg: string) => void" }],
    });
    expect(byName.get("Fs")).toMatchObject({ kind: "interface", capabilities: ["Fs"] });
    expect(byName.get("FakeFs")).toMatchObject({ kind: "interface", capabilities: ["FakeFs", "Fs"] });
    expect(byName.get("DeepFakeFs")).toMatchObject({
      kind: "interface",
      capabilities: ["DeepFakeFs", "FakeFs", "Fs"],
    });
    expect(byName.get("ImplFs")).toMatchObject({ kind: "class", capabilities: ["Fs", "ImplFs"] });
    expect(byName.get("useFakeFs")?.capabilities).toEqual(["FakeFs", "Fs"]);
    expect(byName.get("useDeepFakeFs")?.capabilities).toEqual(["DeepFakeFs", "FakeFs", "Fs"]);
    expect(byName.get("useImplFs")?.capabilities).toEqual(["Fs", "ImplFs"]);
    expect(byName.get("useRawCap")?.capabilities).toEqual(["Capability"]);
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

    // Classes & methods: Calc has NO cap fields (logSum param must NOT pollute Calc or useCalc); Service HAS AppLog field (sink setter must NOT pollute Service).
    expect(byName.get("Calc")).toMatchObject({
      kind: "class",
      capabilities: [],
      ctor: "(factor: number, offset: number) => Calc",
      fields: [
        { name: "factor", type: "number", readonly: true, private: false, static: false },
        { name: "offset", type: "number", readonly: false, private: true, static: false },
        { name: "#hidden", type: "number", readonly: false, private: true, static: false },
      ],
    });
    expect(byName.get("Calc")?.deterministic).toBeUndefined();
    expect(byName.get("useCalc")?.capabilities).toEqual([]);
    expect(byName.get("useService")?.capabilities).toEqual(["AppLog"]);
    expect(byName.get("Service")?.capabilities).toEqual(["AppLog"]);

    expect(byName.get("Calc.total")).toMatchObject({
      kind: "method",
      exported: true,
      layer: "managed",
      capabilities: [],
    });
    expect(byName.get("Calc.total")?.deterministic).toBeUndefined();
    expect(byName.get("Calc.add")).toMatchObject({
      kind: "method",
      layer: "managed",
      capabilities: [],
    });
    expect(byName.get("Calc.add")?.deterministic).toBeUndefined();
    expect(byName.get("Calc.logSum")).toMatchObject({
      kind: "method",
      layer: "managed",
      capabilities: ["AppLog"],
    });
    expect(byName.get("Calc.logSum")?.deterministic).toBeUndefined();
    expect(byName.get("Service.pureLooking")).toMatchObject({
      kind: "method",
      layer: "managed",
      capabilities: ["AppLog"],
    });
    expect(byName.get("Service.pureStatic")).toMatchObject({
      kind: "method",
      layer: "managed",
      capabilities: [],
    });
    expect(byName.get("Service.sink")).toMatchObject({
      kind: "method",
      layer: "managed",
      capabilities: ["AnonCap", "AppLog"],
    });

    // Managed functions have `deterministic: undefined`; strict/rt functions have `deterministic: boolean`
    for (const managedName of ["pureAdd", "pureGeneric", "withCtx", "withCycle", "exportedAtBottom"]) {
      expect(byName.get(managedName)?.layer).toBe("managed");
      expect(byName.get(managedName)?.deterministic).toBeUndefined();
    }
    expect(byName.get("withCtx")?.capabilities).toEqual(["Alloc", "AppLog"]);
    expect(byName.get("withCycle")?.capabilities).toEqual(["AppLog"]);
    expect(byName.get("exportedAtBottom")?.exported).toBe(true);

    expect(byName.get("pureNsCall")).toMatchObject({ layer: "rt", deterministic: true, capabilities: [] });
    expect(byName.get("rtSlice")).toMatchObject({ layer: "rt", deterministic: true, capabilities: [] });
    expect(byName.get("strictAlloc")).toMatchObject({ layer: "strict", deterministic: false, capabilities: ["Alloc"] });
    expect(byName.get("strictPure")).toMatchObject({ layer: "strict", deterministic: true, capabilities: [] });
    expect(byName.get("strictWithCallback")).toMatchObject({ layer: "strict", deterministic: false, capabilities: [] });
    expect(byName.get("strictWithUnknown")).toMatchObject({ layer: "strict", deterministic: false, capabilities: [] });
    // Overloaded function appears ONCE with layer "rt"; Stage 2A rejects strict/rt overloads + string (deterministic: false)
    expect(res.symbols.filter((s) => s.name === "overloadedRt")).toHaveLength(1);
    expect(byName.get("overloadedRt")).toMatchObject({ layer: "rt", deterministic: false, capabilities: [] });
  });

  test("handles file-top layer directives, class methods staying managed in rt/strict files, strict/rt E5001 determinism, and multi-file recovery", () => {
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
export function rtWithRand(x: number): number {
  return x + Math.random();
}
export class RtFileBox {
  methodInRtFile(x: number): number { return x + 1; }
}
`,
    );
    const strictFile = join(dir, "strict-file.ts");
    writeFileSync(
      strictFile,
      `
"use owned";
export function okStrict(x: number): number { return x + 1; }
export function strictBadRand(x: number = Math.random()): number { return x; }
export class StrictFileBox {
  methodInStrictFile(x: number): number { return x + 1; }
}
export default function (x: number): number { return x + 1; }
`,
    );

    const { results } = queryFiles([rtFile, strictFile]);
    expect(results).toHaveLength(2);

    const [rtRes, strictRes] = results;
    expect(rtRes!.diagnostics.some((d) => d.code === "E1009")).toBe(true);
    expect(rtRes!.diagnostics.some((d) => d.code === "E5001")).toBe(true);
    expect(rtRes!.symbols.find((s) => s.name === "okRt")).toMatchObject({ layer: "rt", deterministic: true });
    expect(rtRes!.symbols.find((s) => s.name === "badDowngrade")).toMatchObject({ layer: "rt", deterministic: true });
    expect(rtRes!.symbols.find((s) => s.name === "rtWithRand")).toMatchObject({ layer: "rt", deterministic: false });
    // Class methods inside "use rt" / "use owned" files must stay layer: "managed" with no deterministic field.
    const rtMethod = rtRes!.symbols.find((s) => s.name === "RtFileBox.methodInRtFile");
    expect(rtMethod).toMatchObject({ kind: "method", layer: "managed" });
    expect(rtMethod?.deterministic).toBeUndefined();

    expect(strictRes!.diagnostics.some((d) => d.code === "E5001")).toBe(true);
    expect(strictRes!.symbols.find((s) => s.name === "okStrict")).toMatchObject({ layer: "strict", deterministic: true });
    expect(strictRes!.symbols.find((s) => s.name === "strictBadRand")).toMatchObject({ layer: "strict", deterministic: false });
    const strictMethod = strictRes!.symbols.find((s) => s.name === "StrictFileBox.methodInStrictFile");
    expect(strictMethod).toMatchObject({ kind: "method", layer: "managed" });
    expect(strictMethod?.deterministic).toBeUndefined();
    expect(strictRes!.symbols.find((s) => s.name === "default")).toMatchObject({
      kind: "function",
      exported: true,
      layer: "strict",
      deterministic: true,
    });
  });

  test("catches advanced variance bypasses (for-of, async/AsyncGenerator, lib containers, union arrows, call/bind/this, destructuring, class overrides)", () => {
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
declare const subMap: Map<string, Sub[]>;
declare const subSet: Set<Sub[]>;
declare const singleToOv: (x: number | string) => Sub[];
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

// 2. Async returns of Promise<Sub[]> & AsyncGenerator yield (3 sites; yield* omitted per Tier 2 shortcut)
export async function asyncRetPromise(): Promise<Base[]> { return subPromise; }
export const asyncArrowRetPromise: () => Promise<Base[]> = async () => subPromise;
export async function* asyncGenYieldPromise(): AsyncGenerator<Base[]> { yield subPromise; }

// 3. Default-lib containers (3 sites)
export const libMap: Map<string, Base[]> = subMap;
export const libSet: Set<Base[]> = subSet;
export const libArrLike: ArrayLike<Base[]> = subMatrix;

// 4. Overloaded target & union contextual function literals (3 sites)
export const fOv2: { (x: number): Base[]; (x: string): Base[] } = singleToOv;
export const fUnion1: (() => Base[]) | string = () => subs;
export const fUnion2: ((xs: Sub[]) => void) | string = (_xs: Base[]): void => {};

// 5. Destructuring computed key and object rest (2 sites)
export function destructCases(): void {
  let d2: Base[] | undefined = undefined;
  ({ [k]: d2 } = dict);
  let keep = 0;
  let restObj: { xs: Base[] } = { xs: [] };
  ({ keep, ...restObj } = objWithKeep);
  void [d2, keep, restObj];
}

// 6. Computed object literal method & getter, conditional object spread (3 sites)
export const compMethod: Record<string, () => Base[]> = { [k]() { return subs; } };
export const compGetter: Record<string, Base[]> = { get [k]() { return subs; } };
export const condSpread: { xs: Base[] } = { ...(flag ? { xs: [new Sub()] } : { xs: subs }) };

// 7. Class extends / implements member overrides (5 sites)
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

// 8. .call / .bind / explicit this (4 sites)
function takeBase(xs: Base[]): void { void xs; }
function poisonThis(this: { xs: Base[] }): void { this.xs.push(new Other()); }
export function callAndThisCases(): void {
  takeBase.call(undefined, subs);
  mat.push.call(mat, subs);
  const bound = takeBase.bind(undefined, subs);
  const holder = { xs: subs, poisonThis };
  holder.poisonThis();
  void bound;
}

// 9. Branded/sub-interface covariant widening still caught (4 sites)
export const br1: Base[] = taggedArr;
export const br2: Base[] = namedSubArr;
export const br3: [Base, number] = taggedTup;
export const br4: number[] = taggedNumTup;
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e2005 = res.diagnostics.filter((d) => d.code === "E2005");
    expect(e2005.length).toBe(31);
    expect(res.diagnostics.length).toBe(31);

    // Class overrides & implements must emit the override-specific remediation message (never "copy with '[...]'")
    const overrideDiags = e2005.filter((d) => d.data?.context === "override");
    expect(overrideDiags.length).toBe(5);
    for (const d of overrideDiags) {
      expect(d.message).toContain("match the base/interface type or declare it 'readonly'");
      expect(d.message).not.toContain("copy with '[...]'");
    }
  });

  test("avoids variance false positives on branded/sub-interface arrays, nested fresh spreads, trailing tuple slots, explicitly typed fresh builtin containers, and generic constraints", () => {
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
export const okCondObjSpread: { xs: Base[] } = { ...(flag ? { xs: [new Sub()] } : { xs: [] }) };
export const okTrailTuple1: [number, ...Base[][], Sub[]] = [1, ...baseMatrix, subs];
export const okTrailTuple2: [number, ...Sub[][], Base[]] = [1, ...subMatrix, bases];

export const okMapFresh: Map<string, Base[]> = new Map<string, Base[]>([["a", [new Sub()]]]);
export const okSetFresh: Set<Base[]> = new Set<Base[]>([[new Sub()]]);
export const okAsyncFresh: () => Promise<Base[]> = async () => [new Sub()];
export const okAsyncResolveFresh: () => Promise<Base[]> = async () => Promise.resolve<Base[]>([new Sub()]);

function takeElem<T extends Base>(xs: T[]): T[] { return xs; }
function withUnknownArr<T extends unknown[]>(xs: T): T { return xs; }
function withObjectArr<T extends object[]>(xs: T): T { return xs; }
function withBaseArr<T extends Base[]>(xs: T): T { return xs; }
export function okGenerics(): Sub[] {
  void [withUnknownArr(subs), withObjectArr(subs), withBaseArr(subs)];
  return takeElem(subs);
}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics).toEqual([]);
  });

  test("query does NOT crawl cross-file implementation bodies (Stage 5 @kw4r3n/triad-std Json.parse isolation), preserves anonymous default class ctor, and checks strict/rt non-deterministic object/{}", () => {
    const dir = makeTempDir("triad-query-nocrawl-");
    const stdLib = join(dir, "std-json.ts");
    const app = join(dir, "app.ts");
    writeFileSync(
      stdLib,
      `
// Simulates a @kw4r3n/triad-std wrapper whose internal implementation uses JSON.parse or ambient APIs.
export function safeParse(raw: string): unknown {
  return JSON.parse(raw);
}
export function helperRand(): number {
  return Math.random();
}
`,
    );
    writeFileSync(
      app,
      `
import { safeParse, helperRand } from "./std-json.ts";

export function useStdJson(s: string): unknown {
  return safeParse(s);
}
export function callHelper(): number {
  return helperRand();
}
export function strictCallsHelper(): number {
  "use owned";
  return helperRand();
}
export function strictTakesObject(o: object): void {
  "use owned";
  void o;
}
export function strictTakesEmptyObj(o: {}): void {
  "use owned";
  void o;
}
export default class {
  x = 1;
  inc(n: number): number { return this.x + n; }
}
`,
    );

    const res = queryFile(app);
    // Stage 2A: strictCallsHelper -> E4001 (strict calling managed), strictTakesObject & strictTakesEmptyObj -> E4002.
    expect(res.diagnostics.map((d) => d.code)).toEqual(["E4001", "E4002", "E4002"]);
    const byName = new Map(res.symbols.map((s) => [s.name, s]));

    // Managed functions do not emit `deterministic` and do not crawl into `std-json.ts`.
    expect(byName.get("useStdJson")?.deterministic).toBeUndefined();
    expect(byName.get("useStdJson")?.capabilities).toEqual([]);
    expect(byName.get("callHelper")?.deterministic).toBeUndefined();
    // Stage 2A rejects strict -> managed call (E4001), marking strictCallsHelper non-deterministic without crawling helperRand's body.
    expect(byName.get("strictCallsHelper")).toMatchObject({
      layer: "strict",
      deterministic: false,
      capabilities: [],
    });
    expect(byName.get("strictTakesObject")).toMatchObject({ layer: "strict", deterministic: false });
    expect(byName.get("strictTakesEmptyObj")).toMatchObject({ layer: "strict", deterministic: false });
    expect(byName.get("default")).toMatchObject({ kind: "class", exported: true, ctor: "() => default" });
    expect(byName.get("default.inc")).toMatchObject({ kind: "method", layer: "managed", capabilities: [] });
    expect(byName.get("default.inc")?.deterministic).toBeUndefined();
  });

  test("hardening: utility mapped Capabilities, order-independent cache, class arrow/ctor/private fields, strict/rt determinism, and asymmetric setter overrides", () => {
    const dir = makeTempDir("triad-a2a5-hardening-");
    const qFile = join(dir, "query-hardening.ts");
    writeFileSync(
      qFile,
      `
import type { Alloc, Capability, Result, Slice, Vec, Ref, Mut, OwnedStruct, f32, i32, usize, Test } from "@kw4r3n/triad-core";

export interface AppLog extends Capability { info(msg: string): void; }
export interface Fs extends Capability { read(path: string): string; }
export interface FakeFs extends Fs { reset(): void; }

// Type alias declared before class tests order-independence of capabilityNamesCache for inCapBase.
export type CapInter = Capability & { ping(): void };
export class ImplCapInter implements CapInter {
  readonly __triadCapability = true as const;
  ping(): void {}
}

export function useRoFs(fs: Readonly<Fs>): void { void fs; }
export function usePartialFakeFs(fs: Partial<FakeFs>): void { void fs; }
export function usePickFs(fs: Pick<Fs, "read" | "__triadCapability">): void { void fs; }
export function useOmitFakeFs(fs: Omit<FakeFs, "reset">): void { void fs; }
export function usePickPure(x: Pick<{ a: number; log: AppLog }, "a">): number { return x.a; }
export function useOmitPure(x: Omit<{ a: number; log: AppLog }, "log">): number { return x.a; }

export class CalcArrows {
  constructor(readonly factor: number) {}
  static logIt(log: AppLog): void { log.info("x"); }
  static logArrow = (log: AppLog): void => { log.info("x"); };
  instArrow = (log: AppLog): void => { log.info("x"); };
  add(a: number): number { return a + this.factor; }
}
export function useCalcArrows(c: CalcArrows): number { return c.add(1); }

export class CtorOnlyCap {
  readonly n: number;
  constructor(log: AppLog) { log.info("init"); this.n = 1; }
  getN(): number { return this.n; }
}
export function useCtorOnly(c: CtorOnlyCap): number { return c.getN(); }

export class PrivCap {
  #alloc: Alloc;
  constructor(a: Alloc) { this.#alloc = a; }
  work(): number { void this.#alloc; return 1; }
}
export function usePrivCap(p: PrivCap): number { return p.work(); }

// strict/rt determinism accuracy on Result<T, E>, plain readonly records vs utility types, and default-lib non-deterministic types
export function sResultOk(r: Result<i32, i32>): boolean { "use owned"; return r.kind === "ok"; }
export function sResultStr(r: Result<i32, string>): boolean { "use owned"; return r.kind === "ok"; }
export function sResultFn(r: Result<i32, () => void>): boolean { "use owned"; return r.kind === "ok"; }
export function sResultUnk(r: Result<i32, unknown>): boolean { "use owned"; return r.kind === "ok"; }
export function sRoPure(x: { readonly a: number }): number { "use rt"; return x.a; }
export function sRoUtil(x: Readonly<{ a: number }>): number { "use rt"; return x.a; }
export function sRoEmpty(x: Readonly<{}>): void { "use owned"; void x; }
export function sPartialEmpty(x: Partial<{}>): void { "use owned"; void x; }
export function sOmitEmpty(x: Omit<{ a: number }, "a">): void { "use owned"; void x; }
export function sRoRecNum<K extends string>(m: Readonly<Record<K, number>>): void { "use owned"; void m; }
export function sRoRecFn<K extends string>(m: Readonly<Record<K, () => number>>): void { "use owned"; void m; }
export function sObject(x: Object): void { "use owned"; void x; }
export function sMath(_x: Math): void { "use owned"; }
export function sDate(x: Date): void { "use owned"; void x; }
export function sPromise(x: Promise<number>): void { "use owned"; void x; }
export function sTest(t: Test): void { "use owned"; void t; }
export function sVec(v: Vec<f32>): usize { "use owned"; return v.length; }
export function sSliceUnk(s: Slice<unknown>): usize { "use owned"; return s.length; }
export function sRefMut(a: Ref<OwnedStruct<{ readonly x: f32 }>>, b: Mut<Slice<f32>>): void { "use rt"; void a; void b; }
`,
    );
    const qRes = queryFile(qFile);
    expect(qRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(qRes.diagnostics.some((d) => d.code === "E4002")).toBe(true);
    expect(qRes.diagnostics.some((d) => d.code === "E4003")).toBe(true);
    const byName = new Map(qRes.symbols.map((s) => [s.name, s]));

    expect(byName.get("CapInter")?.capabilities).toEqual(["Capability"]);
    expect(byName.get("ImplCapInter")?.capabilities).toEqual(["ImplCapInter"]);
    expect(byName.get("ImplCapInter.ping")?.capabilities).toEqual(["ImplCapInter"]);
    expect(byName.get("useRoFs")?.capabilities).toEqual(["Fs"]);
    expect(byName.get("usePartialFakeFs")?.capabilities).toEqual(["FakeFs", "Fs"]);
    expect(byName.get("usePickFs")?.capabilities).toEqual(["Fs"]);
    expect(byName.get("useOmitFakeFs")?.capabilities).toEqual(["FakeFs", "Fs"]);
    expect(byName.get("usePickPure")?.capabilities).toEqual([]);
    expect(byName.get("useOmitPure")?.capabilities).toEqual([]);

    expect(byName.get("CalcArrows")?.capabilities).toEqual([]);
    expect(byName.get("CalcArrows.add")?.capabilities).toEqual([]);
    expect(byName.get("CalcArrows.logIt")?.capabilities).toEqual(["AppLog"]);
    expect(byName.get("useCalcArrows")?.capabilities).toEqual([]);

    expect(byName.get("CtorOnlyCap")?.capabilities).toEqual(["AppLog"]);
    expect(byName.get("CtorOnlyCap.getN")?.capabilities).toEqual([]);
    expect(byName.get("useCtorOnly")?.capabilities).toEqual([]);

    expect(byName.get("PrivCap")?.capabilities).toEqual(["Alloc"]);
    expect(byName.get("PrivCap.work")?.capabilities).toEqual(["Alloc"]);
    expect(byName.get("usePrivCap")?.capabilities).toEqual(["Alloc"]);

    expect(byName.get("sResultOk")?.deterministic).toBe(true);
    expect(byName.get("sResultStr")?.deterministic).toBe(false);
    expect(byName.get("sResultFn")?.deterministic).toBe(false);
    expect(byName.get("sResultUnk")?.deterministic).toBe(false);
    expect(byName.get("sRoPure")?.deterministic).toBe(true);
    expect(byName.get("sRoUtil")?.deterministic).toBe(false);
    expect(byName.get("sRoEmpty")?.deterministic).toBe(false);
    expect(byName.get("sPartialEmpty")?.deterministic).toBe(false);
    expect(byName.get("sOmitEmpty")?.deterministic).toBe(false);
    expect(byName.get("sRoRecNum")?.deterministic).toBe(false);
    expect(byName.get("sRoRecFn")?.deterministic).toBe(false);
    expect(byName.get("sObject")?.deterministic).toBe(false);
    expect(byName.get("sMath")?.deterministic).toBe(false);
    expect(byName.get("sDate")?.deterministic).toBe(false);
    expect(byName.get("sPromise")?.deterministic).toBe(false);
    expect(byName.get("sTest")?.deterministic).toBe(false);
    expect(byName.get("sVec")?.deterministic).toBe(true);
    expect(byName.get("sSliceUnk")?.deterministic).toBe(false);
    expect(byName.get("sRefMut")?.deterministic).toBe(true);

    // Nested/contravariant override message clarity (asymmetric setter override omitted per Tier 2 shortcut)
    const vFile = join(dir, "var-hardening.ts");
    writeFileSync(
      vFile,
      `
class Base { readonly b = 1; }
class Sub extends Base { readonly s = 2; }
interface IBox { take(xs: Sub[]): void; }
export class ImplBox implements IBox { take(_xs: Base[]): void {} }
declare const subPromise: Promise<Sub[]>;
export const nestedP: Promise<Base[]> = subPromise;
`,
    );
    const vRes = checkFile(vFile);
    expect(vRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e2005 = vRes.diagnostics.filter((d) => d.code === "E2005");
    expect(e2005.length).toBe(2);
    expect(e2005[0]?.data?.context).toBe("override");
    expect(e2005[0]?.message).toContain("contravariant parameter override/implementation");
    expect(e2005[1]?.data?.context).toBe("nested");
    expect(e2005[1]?.message).toContain("nested covariant use of mutable array 'Sub[]' as 'Base[]'");
  });

  test("managed OwnedStruct readonly stripping rejected with E2005 while mutable->readonly widening passes", () => {
    const dir = makeTempDir("triad-var-ownedstruct-ro-");
    const file = join(dir, "ownedstruct-ro.ts");
    writeFileSync(
      file,
      `
import type { Mut, OwnedStruct, Ref, i32 } from "@kw4r3n/triad-core";

function readRo(b: Ref<OwnedStruct<{ readonly x: i32 }>>): i32 {
  return b.x;
}
function mutBox(b: Mut<OwnedStruct<{ x: i32 }>>): void {
  b.x = 5 as i32;
}
function mutNested(b: Mut<OwnedStruct<{ inner: OwnedStruct<{ x: i32 }> }>>): void {
  b.inner.x = 5 as i32;
}

export function okManagedWiden(
  m: Mut<OwnedStruct<{ x: i32 }>>,
  ownedM: OwnedStruct<{ x: i32 }>,
): i32 {
  const ro: OwnedStruct<{ readonly x: i32 }> = ownedM;
  return readRo(m) + ro.x;
}

export function badManagedStrip(
  ro: Mut<OwnedStruct<{ readonly x: i32 }>>,
  ownedRo: OwnedStruct<{ readonly x: i32 }>,
  roUtil: Mut<OwnedStruct<Readonly<{ x: i32 }>>>,
  nestedRo: Mut<OwnedStruct<{ inner: OwnedStruct<{ readonly x: i32 }> }>>,
): void {
  mutBox(ro);
  mutBox(roUtil);
  const stripped: OwnedStruct<{ x: i32 }> = ownedRo;
  mutNested(nestedRo);
  void stripped;
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e2005 = res.diagnostics.filter((d) => d.code === "E2005");
    expect(e2005.length).toBe(4);
    for (const d of e2005) {
      expect(d.data?.kind).toBe("owned-struct-readonly");
    }

    // Nested OwnedStruct Mut invariance (managed->strict, managed->managed, 3-level nested) + mapped/utility types
    const nestedFile = join(dir, "ownedstruct-mut-nested.ts");
    writeFileSync(
      nestedFile,
      `
import type { Mut, OwnedStruct, Ref, i32 } from "@kw4r3n/triad-core";

type RoBox = { readonly x: i32; readonly y: i32 };
type Mutable<T> = { -readonly [K in keyof T]: T[K] };

function strictMutNested(b: Mut<OwnedStruct<{ inner: OwnedStruct<{ readonly x: i32 }> }>>): i32 {
  "use rt";
  return b.inner.x;
}
function managedMutNested(b: Mut<OwnedStruct<{ inner: OwnedStruct<{ readonly x: i32 }> }>>): i32 {
  return b.inner.x;
}
function managedRefNested(b: Ref<OwnedStruct<{ inner: OwnedStruct<{ readonly x: i32 }> }>>): i32 {
  return b.inner.x;
}
function managedMutRoOuter(b: Mut<OwnedStruct<{ readonly inner: OwnedStruct<{ readonly x: i32 }> }>>): i32 {
  return b.inner.x;
}
function managedMutDeep(
  b: Mut<OwnedStruct<{ readonly mid: OwnedStruct<{ inner: OwnedStruct<{ readonly x: i32 }> }> }>>,
): i32 {
  return b.mid.inner.x;
}

export function okNestedWiden(
  s: OwnedStruct<{ inner: OwnedStruct<{ x: i32 }> }>,
): i32 {
  return managedRefNested(s) + managedMutRoOuter(s);
}

export function badNestedAndUtility(
  s: OwnedStruct<{ inner: OwnedStruct<{ x: i32 }> }>,
  deep: OwnedStruct<{ readonly mid: OwnedStruct<{ inner: OwnedStruct<{ x: i32 }> }> }>,
  roPick: OwnedStruct<Pick<RoBox, "x">>,
  roOmit: OwnedStruct<Omit<RoBox, "y">>,
  roBase: OwnedStruct<RoBox>,
): void {
  void strictMutNested(s);
  void managedMutNested(s);
  void managedMutDeep(deep);
  const a: OwnedStruct<{ x: i32 }> = roPick;
  const b: OwnedStruct<{ x: i32 }> = roOmit;
  const c: OwnedStruct<Mutable<RoBox>> = roBase;
  void a; void b; void c;
}
`,
    );
    const nRes = checkFile(nestedFile);
    expect(nRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const nE2005 = nRes.diagnostics.filter((d) => d.code === "E2005");
    expect(nE2005.length).toBe(6);
    for (const d of nE2005) {
      expect(d.data?.kind).toBe("owned-struct-readonly");
    }
  });

  test("regression (#5): fixed-tuple spread advances paramPos and checks each slot for E2005 without false positives", () => {
    const dir = makeTempDir("triad-var-fixed-spread-");
    const file = join(dir, "fixed-spread.ts");
    writeFileSync(
      file,
      `
class Base { readonly b = 1; }
class Sub extends Base { readonly s = 2; }

function take3(_a: number, _b: string, _xs: Base[]): void {}
function take2(_a: number, _xs: Base[]): void {}
function take1(_xs: Base[]): void {}
function takeOk(_a: Sub[], _b: Base[]): void {}

declare const pair: [number, string];
declare const roPair: readonly [number, string];
declare const emptyTuple: readonly [];
declare const subs: Sub[];
declare const bases: Base[];
declare const badSlotPair: [number, Sub[]];
declare const okPair: [Sub[], Base[]];

export function badCalls(): void {
  take3(...pair, subs);
  take3(...roPair, subs);
  take1(...emptyTuple, subs);
  take2(...badSlotPair);
}

export function okCalls(): void {
  take3(...pair, bases);
  takeOk(...okPair);
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e2005 = res.diagnostics.filter((d) => d.code === "E2005");
    expect(e2005.length).toBe(4);
  });
});
