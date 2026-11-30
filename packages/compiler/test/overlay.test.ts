import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { checkFile as rawCheckFile, checkFiles as rawCheckFiles, createTsSession } from "../src/index.ts";
import { useSharedTsSession, writeStrictConfig } from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-overlay-");
const checkFile: typeof rawCheckFile = (file, opts) =>
  rawCheckFile(file, { session: getSession(), ...opts });
const checkFiles: typeof rawCheckFiles = (files, opts) =>
  rawCheckFiles(files, { session: getSession(), ...opts });

describe("managed overlay rules and ts-host fixes", () => {
  test("using / await using are allowed inside functions and rejected at top level (E5002)", () => {
    const dir = makeTempDir();
    const okFile = join(dir, "ok.ts");
    writeFileSync(
      okFile,
      `
export function withResources(): number {
  using syncRes = {
    val: 1,
    [Symbol.dispose](): void {},
  };
  return syncRes.val;
}

export async function withAsyncResource(): Promise<number> {
  await using asyncRes = {
    val: 2,
    async [Symbol.asyncDispose](): Promise<void> {},
  };
  return asyncRes.val;
}
`,
    );
    const okRes = checkFile(okFile);
    expect(okRes.diagnostics).toEqual([]);

    const badFile = join(dir, "top-using.ts");
    writeFileSync(
      badFile,
      `
using topSync = { [Symbol.dispose](): void {} };
await using topAsync = { async [Symbol.asyncDispose](): Promise<void> {} };
export const keep = [topSync, topAsync];
`,
    );
    const badRes = checkFile(badFile);
    const e5002 = badRes.diagnostics.filter((d) => d.code === "E5002");
    expect(e5002.length).toBe(2);
    expect(badRes.diagnostics.some((d) => d.code === "E1001")).toBe(false);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
  });

  test("as const is allowed while as T and <T>x emit E1005", () => {
    const dir = makeTempDir();
    const file = join(dir, "assertions.ts");
    writeFileSync(
      file,
      `
export const tuple = [1, "a"] as const;
export const record = { mode: "fast" } as const;
export function badAs(x: unknown): number {
  return x as number;
}
export function badAngle(x: unknown): number {
  return <number>x;
}
`,
    );
    const res = checkFile(file);
    const e1005 = res.diagnostics.filter((d) => d.code === "E1005");
    expect(e1005.length).toBe(2);
    expect(e1005.map((d) => d.data?.kind)).toEqual(["as", "angle-bracket"]);
    expect(res.diagnostics.length).toBe(2);
  });

  test("E1004 catches explicit/implicit any (TS70xx) without duplicates while allowing safe evolving let/[] and contextual callbacks (Option A)", () => {
    const dir = makeTempDir();
    const file = join(dir, "any-cases.ts");
    writeFileSync(
      file,
      `
export const ok = [1, 2, 3].map((x) => x + 1);
export function okEvolving(): { a: number; b: number[] } {
  let a;
  a = 1;
  const b = [];
  b.push(2);
  return { a, b };
}
export function explicitAny(x: any): number {
  return typeof x === "number" ? x : 0;
}
export function implicitParam(x): unknown {
  return x;
}
export const implicitArrow = (y): unknown => y;
export class Box {
  m(z): unknown {
    return z;
  }
}
export function escapedEmptyArr(): unknown[] {
  const arr = [];
  return arr;
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.every((d) => d.code === "E1004")).toBe(true);
    expect(res.diagnostics.length).toBeGreaterThanOrEqual(5);
    expect(res.diagnostics.some((d) => d.code.startsWith("TS70"))).toBe(false);
  });

  test("E2004 checks &&= / ||= while accepting never, generic <T extends boolean>, and intersections", () => {
    const dir = makeTempDir();
    const file = join(dir, "truthiness.ts");
    writeFileSync(
      file,
      `
export function okCases<T extends boolean>(flag: T, tagged: boolean & { readonly _b?: true }): boolean {
  if (flag && tagged) return true;
  return false;
}
export function okNever(x: never): number {
  if (x) return 1;
  return 0;
}
export function badAssign(n: number, b: boolean): number {
  let k = n;
  k ||= 7;
  let m = n;
  m &&= 1;
  let ok = b;
  ok ||= false;
  return k + m + (ok ? 1 : 0);
}
`,
    );
    const res = checkFile(file);
    const e2004 = res.diagnostics.filter((d) => d.code === "E2004");
    expect(e2004.length).toBe(4);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
  });

  test("E4006 catches nested, array, tuple, function, cyclic, closure, and nested-fn capabilities in use rt", () => {
    const dir = makeTempDir();
    const file = join(dir, "rt-caps.ts");
    writeFileSync(
      file,
      `
import { type Alloc, type Capability } from "@kw4r3n/triad-core";

declare function hostAlloc(): Alloc;

export interface AppLog extends Capability {
  info(msg: string): void;
}
export interface Ctx {
  readonly log: AppLog;
}
export interface CycleNode {
  readonly next?: CycleNode;
  readonly log: AppLog;
}

const topAlloc = hostAlloc();

export function okRt(xs: readonly number[]): number {
  "use rt";
  let s = 0;
  for (let i = 0; i < xs.length; i += 1) {
    s += xs[i] ?? 0;
  }
  return s;
}

export function directCap(log: AppLog): void {
  "use rt";
  void log;
}
export function nestedObjCap(ctx: Ctx): void {
  "use rt";
  void ctx;
}
export function arrayCap(logs: readonly AppLog[]): void {
  "use rt";
  void logs;
}
export function tupleCap(pair: readonly [number, AppLog]): void {
  "use rt";
  void pair;
}
export function fnReturnCap(getLog: () => AppLog): void {
  "use rt";
  void getLog;
}
export function cyclicCap(node: CycleNode): void {
  "use rt";
  void node;
}
export function closureCap(): void {
  "use rt";
  void topAlloc;
}
export function nestedFnInheritsRt(): void {
  "use rt";
  function inner(log: AppLog): void {
    void log;
  }
  void inner;
}
`,
    );
    const res = checkFile(file);
    const e4006 = res.diagnostics.filter((d) => d.code === "E4006");
    expect(e4006.length).toBe(8);
    // Top-level `const topAlloc = createHostAlloc()` is also rejected by E5002 (top-level-capability).
    const e5002 = res.diagnostics.filter(
      (d) => d.code === "E5002" && d.data?.kind === "top-level-capability",
    );
    expect(e5002.length).toBe(1);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
  });

  test("E5002 forbids top-level const bindings holding Capabilities while allowing ambient declare const and capability-accepting functions/methods", () => {
    const dir = makeTempDir();
    const badFile = join(dir, "top-cap-bad.ts");
    writeFileSync(
      badFile,
      `
import { type Alloc, type Capability } from "@kw4r3n/triad-core";

declare function hostAlloc(): Alloc;

export interface AppLog extends Capability {
  info(msg: string): void;
}
class Service {
  constructor(readonly alloc: Alloc) {}
}

const direct = hostAlloc();
export const exportedCap = hostAlloc();
const boxed = { nested: hostAlloc() };
const arr = [hostAlloc()];
const tup: [number, Alloc] = [1, hostAlloc()];
const { alloc: destAlloc, ok: destOk } = { alloc: hostAlloc(), ok: 1 };
const [arrCap, arrNum] = [hostAlloc(), 2];
const svc = new Service(hostAlloc());
const upcastUnknown: unknown = hostAlloc();
const getterObj = { get a(): Alloc { return hostAlloc(); } };
const capMap = new Map<string, Alloc>([["a", hostAlloc()]]);
const capPromise = Promise.resolve(hostAlloc());
void [direct, exportedCap, boxed, arr, tup, destAlloc, destOk, arrCap, arrNum, svc, upcastUnknown, getterObj, capMap, capPromise];
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const topCapDiags = badRes.diagnostics.filter(
      (d) => d.code === "E5002" && d.data?.kind === "top-level-capability",
    );
    // 12 bindings: direct, exportedCap, boxed, arr, tup, destAlloc (not destOk), arrCap (not arrNum), svc, upcastUnknown, getterObj, capMap, capPromise
    expect(topCapDiags.length).toBe(12);
    expect(badRes.diagnostics.length).toBe(12);

    const okFile = join(dir, "top-cap-ok.ts");
    writeFileSync(
      okFile,
      `
import { type Alloc, type Capability } from "@kw4r3n/triad-core";

export interface AppLog extends Capability {
  info(msg: string): void;
}
class Calc {
  constructor(readonly factor: number) {}
  logSum(log: AppLog, a: number): void { log.info(String(a * this.factor)); }
}

declare const ambientAlloc: Alloc;
export const pureNum = 42;
export const arrowTakesCap = (log: AppLog): void => { log.info("ok"); };
export const apiObj = {
  run(log: AppLog): void { log.info("ok"); },
  pure(x: number): number { return x + 1; },
};
export const calc = new Calc(2);
export function insideFn(alloc: Alloc): void {
  const localAlloc = alloc;
  void [localAlloc, ambientAlloc];
}
`,
    );
    const okRes = checkFile(okFile);
    expect(okRes.diagnostics).toEqual([]);

    // Hardening: export default, static class fields, destructuring defaults, private #field, and no false positives on non-cap destructuring from cap containers.
    const edgeBad = join(dir, "top-cap-edge-bad.ts");
    writeFileSync(
      edgeBad,
      `
import { type Alloc, type Capability } from "@kw4r3n/triad-core";
declare function hostAlloc(): Alloc;
export interface AppLog extends Capability { info(msg: string): void; }
class PrivHolder {
  #alloc: Alloc;
  constructor(a: Alloc) { this.#alloc = a; }
  work(): number { void this.#alloc; return 1; }
}
export class StaticCaps {
  static readonly a = hostAlloc();
  static readonly hidden: unknown = hostAlloc();
}
export const privInst = new PrivHolder(hostAlloc());
export const [defArr = hostAlloc()]: unknown[] = [];
export const { a: defObj = hostAlloc() }: { a?: unknown } = {};
export const { x: [deepDef = hostAlloc()] = [] }: { x?: unknown[] } = {};
void [privInst, defArr, defObj, deepDef];
export default hostAlloc();
`,
    );
    const edgeBadRes = checkFile(edgeBad);
    expect(edgeBadRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const edgeE5002 = edgeBadRes.diagnostics.filter(
      (d) => d.code === "E5002" && d.data?.kind === "top-level-capability",
    );
    // 7 sites: StaticCaps.a, StaticCaps.hidden, privInst, defArr, defObj, deepDef, export default
    expect(edgeE5002.length).toBe(7);
    expect(edgeBadRes.diagnostics.length).toBe(7);

    const edgeOk = join(dir, "top-cap-edge-ok.ts");
    writeFileSync(
      edgeOk,
      `
import { type Capability } from "@kw4r3n/triad-core";
export interface AppLog extends Capability { info(msg: string): void; }
declare const env: { ok: number; log: AppLog };
export const { ok }: { ok: number; log: AppLog } = env;
export const { ok: ok2, ...overwrittenRest }: { ok: number; log: unknown } = { ...env, log: 1 };
export class StaticPure {
  static readonly count = 1;
  static logArrow = (log: AppLog): void => { log.info("ok"); };
}
export function rtPickOmitPure(
  a: Pick<{ n: number; log: AppLog }, "n">,
  b: Omit<{ n: number; log: AppLog }, "log">,
): number {
  "use rt";
  return a.n + b.n;
}
void [ok, ok2, overwrittenRest];
`,
    );
    const edgeOkRes = checkFile(edgeOk);
    expect(edgeOkRes.diagnostics.filter((d) => d.code !== "E4002")).toEqual([]);
    // Stage 2A: Pick/Omit utility types are rejected in "use rt" with E4002 (never false-positive E4006/E5002).
    expect(edgeOkRes.diagnostics.filter((d) => d.code === "E4002").length).toBe(2);
  });

  test("E1009 validates file-top and top-level named function directives while rejecting invalid placements", () => {
    const dir = makeTempDir();
    const fileOk = join(dir, "dir-ok.ts");
    writeFileSync(
      fileOk,
      `
"use owned";
export function a(x: number): number { return x + 1; }
export function b(x: number): number {
  "use rt";
  return x * 2;
}
`,
    );
    expect(checkFile(fileOk).diagnostics).toEqual([]);

    const fileRt = join(dir, "dir-bad.ts");
    writeFileSync(
      fileRt,
      `
"use rt";
export function downgrade(x: number): number {
  "use owned";
  return x;
}
export const arrowDir = (): number => {
  "use rt";
  return 1;
};
export class C {
  m(): number {
    "use owned";
    return 1;
  }
}
export function midBody(): number {
  const x = 1;
  "use rt";
  return x;
}
`,
    );
    const res = checkFile(fileRt);
    const e1009 = res.diagnostics.filter((d) => d.code === "E1009");
    expect(e1009.length).toBe(4);
  });

  test("E5001 catches class fields, shorthands, bracket access, and @types/node while allowing type positions, object keys, and explicit imports", () => {
    const dir = makeTempDir();
    const localFile = join(dir, "local.ts");
    writeFileSync(localFile, `export const console = { log(_s: string): void {} };\n`);

    const appFile = join(dir, "app.ts");
    writeFileSync(
      appFile,
      `
import { console as localConsole } from "./local.ts";

export interface Event {
  readonly at: Date;
}
export const keyObj = { Date: 1 };

export class BadField {
  f = console;
}
export function badVals(): unknown {
  const sh = { console };
  const r = Math["random"]();
  const j = JSON["parse"]("{}");
  localConsole.log("ok");
  return { sh, r, j };
}
`,
    );
    const appRes = checkFile(appFile);
    const e5001 = appRes.diagnostics.filter((d) => d.code === "E5001");
    expect(e5001.map((d) => d.data?.global)).toEqual([
      "console",
      "console",
      "Math.random",
      "JSON.parse",
    ]);
    expect(appRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);

    // Also test under real tsconfig with types: ["node"] (emits E7003 + still catches E5001)
    const nodeDir = makeTempDir("triad-node-cfg-");
    writeStrictConfig(nodeDir, { types: ["node"] });
    const nodeApp = join(nodeDir, "node-app.ts");
    writeFileSync(
      nodeApp,
      `
export function f(): void {
  console.log(process.pid);
}
`,
    );
    const nodeRes = checkFile(nodeApp);
    expect(nodeRes.diagnostics.some((d) => d.code === "E7003" && d.data?.option === "types")).toBe(true);
    const nodeE5001 = nodeRes.diagnostics.filter((d) => d.code === "E5001").map((d) => d.data?.global);
    expect(nodeE5001).toEqual(["console", "process"]);
  });

  test("E7003 flags missing strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes, and types: []", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2024",
          lib: ["ES2024", "ESNext.Disposable"],
          module: "NodeNext",
          moduleResolution: "NodeNext",
          allowImportingTsExtensions: true,
          noEmit: true,
        },
        include: ["./**/*.ts"],
      }),
    );
    const file = join(dir, "main.ts");
    writeFileSync(file, `export const x = 1;\n`);
    const res = checkFile(file);
    const opts = res.diagnostics.filter((d) => d.code === "E7003").map((d) => d.data?.option);
    expect(opts).toEqual(
      expect.arrayContaining(["strict", "noUncheckedIndexedAccess", "exactOptionalPropertyTypes", "types"]),
    );
  });

  test("standalone file outside workspace resolves @kw4r3n/triad-core via virtual tsconfig fallback", () => {
    const dir = makeTempDir("triad-standalone-");
    const file = join(dir, "standalone.ts");
    writeFileSync(
      file,
      `
import { Result, type Capability, requires } from "@kw4r3n/triad-core";

export interface Store extends Capability {
  read(id: string): string;
}

export function run(store: Store, id: string): Result<string, string> {
  requires(id.length > 0);
  return Result.ok(store.read(id));
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics).toEqual([]);
  });

  test("repeated session create/check/close runs cleanly with zero errors", () => {
    const dir = makeTempDir();
    const file = join(dir, "repeat.ts");
    writeFileSync(file, `export const ok = 42;\n`);
    for (let i = 0; i < 5; i++) {
      const session = createTsSession(dir);
      try {
        const res = checkFiles([file], { session });
        expect(res.diagnostics).toEqual([]);
      } finally {
        session.close();
      }
    }
  });

  test("High #1: E4006 allows pure namespace calls and catches all 11 capability bypass patterns", () => {
    const dir = makeTempDir();

    // 1. Namespace import: pure core.f32 allowed; core.createHostAlloc and first-class core rejected.
    const nsOk = join(dir, "ns-ok.ts");
    writeFileSync(
      nsOk,
      `
import * as core from "@kw4r3n/triad-core";

export function okNs(x: number): core.f32 {
  "use rt";
  return core.f32(x) + (core).f32(x);
}
export function okBuiltinMap(m: Map<string, number>): number {
  "use rt";
  return m.size;
}
`,
    );
    const nsOkRes = checkFile(nsOk);
    expect(nsOkRes.diagnostics.filter((d) => d.code === "E4006")).toEqual([]);
    expect(nsOkRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // Stage 2A: okNs passes cleanly; Map in "use rt" is rejected by E4002 (non-Native), not E4006.
    expect(nsOkRes.diagnostics.map((d) => d.code)).toEqual(["E4002"]);

    const nsBad = join(dir, "ns-bad.ts");
    writeFileSync(
      nsBad,
      `
import * as core from "@kw4r3n/triad-core";

export function badNsCall(): void {
  "use rt";
  const a = core.createFakeSpawn();
  void a;
}
export function badNsValue(): unknown {
  "use rt";
  return core;
}
`,
    );
    const nsBadRes = checkFile(nsBad);
    expect(nsBadRes.diagnostics.filter((d) => d.code === "E4006").length).toBe(2);
    expect(nsBadRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);

    // 2. Generic call, type predicate, this param, return type, overloads, shorthand, block shadowing, object method name, base types, construct sig, user Map.
    const bypasses = join(dir, "rt-bypasses.ts");
    writeFileSync(
      bypasses,
      `
import { type Alloc, type Capability } from "@kw4r3n/triad-core";
declare function hostAlloc(): Alloc;

export interface AppLog extends Capability {
  info(msg: string): void;
}
declare function make<T>(): T;
declare function isLog(x: unknown): x is AppLog;
const topAlloc = hostAlloc();

export class MySet extends Set<AppLog> {}
export interface UserMap<K, V> {
  readonly k: K;
  readonly v: V;
  readonly log: AppLog;
}

export function genericCall(): void {
  "use rt";
  make<AppLog>().info("boom");
}
export function predicateCall(x: unknown): void {
  "use rt";
  if (isLog(x)) {
    x.info("boom");
  }
}
export function thisParamFn(fn: (this: AppLog) => void): void {
  "use rt";
  void fn;
}
export function badReturn(): AppLog {
  "use rt";
  while (true) {}
}
export function badPredicateDecl(x: unknown): x is AppLog {
  "use rt";
  void x;
  return false;
}
export function overloadedParam(x: AppLog): void;
export function overloadedParam(x: number): void;
export function overloadedParam(x: unknown): void {
  "use rt";
  void x;
}
export function overloadedRet(x: number): AppLog;
export function overloadedRet(x: number): unknown {
  "use rt";
  return x;
}
export function shorthandCapture(): unknown {
  "use rt";
  return { topAlloc };
}
export function blockShadowBypass(): void {
  "use rt";
  void topAlloc;
  {
    const topAlloc = 1;
    void topAlloc;
  }
}
export function objMethodNameBypass(): void {
  "use rt";
  const obj = { topAlloc(): number { return 1; } };
  void obj;
  void topAlloc;
}
export function baseTypeSet(s: MySet): void {
  "use rt";
  void s;
}
export function constructSig(Ctor: new (log: AppLog) => object): void {
  "use rt";
  void Ctor;
}
export function assertsPredFn(fn: (x: unknown) => asserts x is AppLog): void {
  "use rt";
  void fn;
}
export function restCapFn(fn: (...logs: AppLog[]) => void): void {
  "use rt";
  void fn;
}
`,
    );
    const bpRes = checkFile(bypasses);
    const bpFns = new Set(
      bpRes.diagnostics.filter((d) => d.code === "E4006").map((d) => String(d.data?.fn)),
    );
    expect(bpFns).toEqual(
      new Set([
        "genericCall",
        "predicateCall",
        "thisParamFn",
        "badReturn",
        "badPredicateDecl",
        "overloadedParam",
        "overloadedRet",
        "shorthandCapture",
        "blockShadowBypass",
        "objMethodNameBypass",
        "baseTypeSet",
        "constructSig",
        "assertsPredFn",
        "restCapFn",
      ]),
    );
    expect(bpRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(
      bpRes.diagnostics.filter(
        (d) => d.code === "E5002" && d.data?.kind === "top-level-capability",
      ).length,
    ).toBe(1);

    // 2b. Function-scoped closure capture into a nested "use rt" callback triggers E4006 without E5002.
    const closureRt = join(dir, "closure-rt.ts");
    writeFileSync(
      closureRt,
      `
import type { Alloc } from "@kw4r3n/triad-core";

export function outerManaged(alloc: Alloc): () => void {
  const localAlloc = alloc;
  return function innerRt(): void {
    "use rt";
    void localAlloc;
  };
}
`,
    );
    const clRes = checkFile(closureRt);
    expect(clRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(clRes.diagnostics.filter((d) => d.code === "E5002")).toEqual([]);
    expect(clRes.diagnostics.some((d) => d.code === "E1009")).toBe(true);
    // Nested "use rt" is flagged by E1009 (directive placement); file-top/named-top-level RT closure with ambient declare const is tested below.
    const ambientClosureRt = join(dir, "ambient-closure-rt.ts");
    writeFileSync(
      ambientClosureRt,
      `
import type { Alloc } from "@kw4r3n/triad-core";
declare const ambAlloc: Alloc;
export function rtCapturesAmbient(): void {
  "use rt";
  void ambAlloc;
}
`,
    );
    const ambClRes = checkFile(ambientClosureRt);
    expect(ambClRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(ambClRes.diagnostics.filter((d) => d.code === "E5002")).toEqual([]);
    expect(ambClRes.diagnostics.filter((d) => d.code === "E4006").length).toBe(1);

    // 3. User-defined interface named `Map` (shadowing builtin container target name).
    const userMapFile = join(dir, "user-map.ts");
    writeFileSync(
      userMapFile,
      `
import { type Capability } from "@kw4r3n/triad-core";

export interface AppLog extends Capability {
  info(msg: string): void;
}
interface Map<K, V> {
  readonly key: K;
  readonly val: V;
  readonly secret: AppLog;
}
export function badUserMap(m: Map<string, number>): void {
  "use rt";
  void m;
}
`,
    );
    const umRes = checkFile(userMapFile);
    expect(umRes.diagnostics.some((d) => d.code === "E4006")).toBe(true);
    expect(umRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);

    // 4. File-top "use rt": top-level decl, class field, static block, inherited field via this, empty subclass, GetAccessor.
    const baseFile = join(dir, "base-cap.ts");
    writeFileSync(
      baseFile,
      `
import { type Alloc } from "@kw4r3n/triad-core";
declare function hostAlloc(): Alloc;
export class BaseWithCap {
  protected readonly alloc: Alloc = hostAlloc();
}
`,
    );
    const fileTopRt = join(dir, "file-top-rt.ts");
    writeFileSync(
      fileTopRt,
      `
"use rt";
import { type Alloc } from "@kw4r3n/triad-core";
import { BaseWithCap } from "./base-cap.ts";
declare function hostAlloc(): Alloc;

export const leakedTop = hostAlloc();
export class FieldCap {
  readonly a: Alloc = hostAlloc();
  static {
    void leakedTop;
  }
  get getterCap(): Alloc {
    while (true) {}
  }
}
export class InheritedCap extends BaseWithCap {
  run(): void {
    void this.alloc;
  }
}
export class EmptySetCap extends Set<Alloc> {}
`,
    );
    const ftrRes = checkFile(fileTopRt);
    const ftrE4006 = ftrRes.diagnostics.filter((d) => d.code === "E4006");
    expect(ftrE4006.length).toBeGreaterThanOrEqual(5);
    expect(
      ftrRes.diagnostics.filter(
        (d) => d.code === "E5002" && d.data?.kind === "top-level-capability",
      ).length,
    ).toBe(1);
    expect(ftrRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
  });

  test("High #2: E7003 rejects explicit false overrides of strict sub-flags", () => {
    const dir = makeTempDir();
    writeStrictConfig(dir, {
      strict: true,
      strictNullChecks: false,
      noImplicitAny: false,
      strictFunctionTypes: false,
      strictPropertyInitialization: false,
      noImplicitThis: false,
      strictBindCallApply: false,
      useUnknownInCatchVariables: false,
      strictBuiltinIteratorReturn: false,
    });
    const file = join(dir, "main.ts");
    writeFileSync(file, `export const s: string = null;\n`);
    const res = checkFile(file);
    const opts = res.diagnostics.filter((d) => d.code === "E7003").map((d) => d.data?.option);
    expect(opts).toEqual(
      expect.arrayContaining([
        "strictNullChecks",
        "noImplicitAny",
        "strictFunctionTypes",
        "strictPropertyInitialization",
        "noImplicitThis",
        "strictBindCallApply",
        "useUnknownInCatchVariables",
        "strictBuiltinIteratorReturn",
      ]),
    );
  });

  test("High #3: E1006 catches definite assignment assertions (x!: T) on class properties and variables", () => {
    const dir = makeTempDir();
    const file = join(dir, "definite-assign.ts");
    writeFileSync(
      file,
      `
export class Box {
  x!: number;
  #priv!: string;
  readonly r!: boolean;
  optional?: number;
  getPriv(): string { return this.#priv; }
}
export function badLocal(): number {
  let y!: number;
  return y;
}
`,
    );
    const res = checkFile(file);
    const e1006 = res.diagnostics.filter((d) => d.code === "E1006");
    expect(e1006.length).toBe(4);
    expect(e1006.every((d) => d.data?.kind === "definite-assignment")).toBe(true);
    expect(res.diagnostics.length).toBe(4);
  });

  test("High #5: process and require suppress TS2591/TS2580/TS2552 and emit only E5001", () => {
    const dir = makeTempDir();
    const file = join(dir, "node-globals.ts");
    writeFileSync(
      file,
      `
export function badNodeGlobals(): unknown {
  const processes = 1;
  void processes;
  const pid = process.pid;
  const mod = require("node:fs");
  console.log("x");
  return { pid, mod };
}
`,
    );
    const res = checkFile(file);
    const e5001 = res.diagnostics.filter((d) => d.code === "E5001").map((d) => d.data?.global);
    expect(e5001).toEqual(["process", "require", "console"]);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
  });

  test("High #6: E2004 ignores Error Type (undeclared / console) while catching external .d.ts any", () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "ext.d.ts"), `export declare function extAny(): any;\n`);
    const file = join(dir, "cond-errors.ts");
    writeFileSync(
      file,
      `
import { extAny } from "./ext.ts";

export function errConds(): number {
  if (undeclaredVar) return 1;
  if (console) return 2;
  if (undeclaredVar && true) return 3;
  return 0;
}
export function extAnyCond(): number {
  if (extAny()) return 1;
  return 0;
}
`,
    );
    const res = checkFile(file);
    // Error-type conditions on lines 5-7 must NOT emit E2004
    const errCondE2004 = res.diagnostics.filter(
      (d) => d.code === "E2004" && d.range.start.line <= 8,
    );
    expect(errCondE2004).toEqual([]);
    // extAny() on line 11 must emit BOTH E1004 and E2004
    const extLineCodes = res.diagnostics
      .filter((d) => d.range.start.line === 11)
      .map((d) => d.code)
      .sort();
    expect(extLineCodes).toEqual(["E1004", "E2004"]);
  });

  test("Medium #7: standalone file virtual tsconfig treats .ts as ESM (top-level await & import.meta)", () => {
    const dir = makeTempDir("triad-esm-");
    const file = join(dir, "esm.ts");
    writeFileSync(
      file,
      `
export const meta: ImportMeta = import.meta;
export const resolved: number = await Promise.resolve(42);
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics).toEqual([]);
  });

  test("Medium #8: E5001 catches parens, aliases, destructuring, template index, and same-file declare globals", () => {
    const dir = makeTempDir();
    const file = join(dir, "e5001-bypasses.ts");
    writeFileSync(
      file,
      `
declare const console: { log(msg: string): void };
declare function fetch(url: string): Promise<unknown>;
declare class Date { static now(): number; }

export function badAll(): unknown {
  console.log("a");
  void fetch("http://example.com");
  const t = Date.now();
  const r1 = (Math).random();
  const m = Math;
  const r2 = m.random();
  const { random } = Math;
  const { random: r3 } = m;
  const { ["random"]: r4 } = Math;
  const r5 = Math[\`random\`]();
  const key = "random";
  const r6 = m[key]();
  let r7: () => number = () => 0;
  ({ random: r7 } = Math);
  const j = JSON;
  const p1: unknown = j.parse("{}");
  const { parse } = JSON;
  const p2: unknown = JSON[\`parse\`]("{}");
  return { t, r1, r2, random, r3, r4, r5, r6, r7, p1, parse, p2 };
}
`,
    );
    const res = checkFile(file);
    const globals = res.diagnostics.filter((d) => d.code === "E5001").map((d) => d.data?.global);
    expect(globals).toEqual([
      "console",
      "fetch",
      "Date",
      "Math.random",
      "Math",
      "Math.random",
      "Math.random",
      "Math.random",
      "Math.random",
      "Math.random",
      "Math",
      "Math",
      "JSON",
      "JSON.parse",
      "JSON.parse",
      "JSON.parse",
    ]);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);

    // Additional E5001 ambient checks: declare namespace console & declare const Math
    const declNsFile = join(dir, "e5001-declare-ns.ts");
    writeFileSync(
      declNsFile,
      `
declare namespace console {
  function log(msg: string): void;
}
declare const Math: { random(): number };
export function badDeclareNs(): number {
  console.log("x");
  return Math.random();
}
`,
    );
    const declNsRes = checkFile(declNsFile);
    expect(declNsRes.diagnostics.filter((d) => d.code === "E5001").map((d) => d.data?.global)).toEqual([
      "console",
      "Math.random",
    ]);
    expect(declNsRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);

    // Non-regression: real local variables & non-banned Math/JSON members remain allowed
    const okFile = join(dir, "e5001-ok.ts");
    writeFileSync(
      okFile,
      `
import { Json } from "@kw4r3n/triad-std";

export function okLocal(): unknown {
  const console = { log(_s: string): void {} };
  console.log("ok");
  const myMath = { random: (): number => 42 };
  const { random } = myMath;
  const floored = Math.floor(1.5);
  const str = JSON.stringify({ a: 1 });
  const parsed = Json.parse(str);
  return { r: myMath.random() + random() + floored, parsed };
}
`,
    );
    expect(checkFile(okFile).diagnostics).toEqual([]);
  });

  test("Medium #9: top-level var emits both E1001 (without auto-fix) and E5002", () => {
    const dir = makeTempDir();
    const file = join(dir, "top-var.ts");
    writeFileSync(file, `export var topV = 1;\n`);
    const res = checkFile(file);
    const codes = res.diagnostics.map((d) => d.code).sort();
    expect(codes).toEqual(["E1001", "E5002"]);
    expect(res.diagnostics.every((d) => d.fixes === undefined)).toBe(true);
  });

  test("Medium #11: E1004 normalizes all TS70xx codes, permits safe evolving let/[], and catches external .d.ts any inflow", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "ext.d.ts"),
      `
export declare function extAny(): any;
export declare const extVal: any;
export declare function extAnyArr(): any[];
export declare function extPromiseAny(): Promise<any>;
export declare function withAnyCb(cb: (x: any) => void): void;
export declare function withAnyArrCb(cb: (xs: any[]) => void): void;
export declare interface ExtObj { readonly data: any; }
export declare const extObj: ExtObj;
export declare interface ExtIter { [Symbol.iterator](): Iterator<any>; }
export declare const extIter: ExtIter;
`,
    );

    // 1. All TS70xx codes normalized to E1004 with zero raw TS70xx leaks
    const ts70File = join(dir, "ts70-all.ts");
    writeFileSync(
      ts70File,
      `
export interface BadIface {
  new ();
  ();
  m();
}
export const circ = (() => circ)();
export function circFn() { return 1 + circFn(); }
export class BadSetter {
  set x(v) { void v; }
}
export function badIndex(k: string): unknown {
  const o = { a: 1 };
  return o[k];
}
export function* badGen() {
  const r = yield 1;
  return r;
}
export function badCapturedEvolving(): () => unknown {
  let x;
  const f = () => x;
  x = 1;
  return f;
}
`,
    );
    const ts70Res = checkFile(ts70File);
    const tsCodesConverted = new Set(
      ts70Res.diagnostics
        .filter((d) => d.code === "E1004" && typeof d.data?.tsCode === "number")
        .map((d) => d.data?.tsCode),
    );
    expect([...tsCodesConverted]).toEqual(
      expect.arrayContaining([7013, 7020, 7010, 7022, 7023, 7032, 7006, 7053, 7057, 7034, 7005]),
    );
    expect(ts70Res.diagnostics.some((d) => d.code.startsWith("TS70"))).toBe(false);

    // 2. External .d.ts any inflow caught; explicit `: unknown` boundary quarantine allowed
    const extBad = join(dir, "ext-bad.ts");
    writeFileSync(
      extBad,
      `
import { extAny, extVal, extAnyArr, extPromiseAny, withAnyCb, withAnyArrCb, extObj, extIter } from "./ext.ts";

export async function badInflows(): Promise<unknown> {
  const a = extAny();
  const b: number = extAny();
  const c = extVal;
  const d = extObj.data;
  const e = extAnyArr()[0];
  const f = await extPromiseAny();
  withAnyCb((p) => { void p; });
  withAnyArrCb((xs) => { void xs; });
  const { data } = extObj;
  const nums: number[] = extAnyArr();
  for (const item of extIter) {
    void item;
  }
  return [a, b, c, d, e, f, data, nums];
}
`,
    );
    const extBadRes = checkFile(extBad);
    const extE1004 = extBadRes.diagnostics.filter((d) => d.code === "E1004");
    expect(extE1004.length).toBe(11);
    expect(extBadRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);

    const extOk = join(dir, "ext-ok.ts");
    writeFileSync(
      extOk,
      `
import { extAny, extVal, withAnyCb } from "./ext.ts";

export function quarantined(): number {
  const raw: unknown = extAny();
  const rawVal: unknown = extVal;
  withAnyCb((p: unknown) => { void p; });
  if (typeof raw === "number" && typeof rawVal === "number") {
    return raw + rawVal;
  }
  return 0;
}
`,
    );
    expect(checkFile(extOk).diagnostics).toEqual([]);
  });

  test("Medium #12: E2002 catches Promise intersections, PromiseLike, subclasses, and comma expressions without false positives on user Promise", () => {
    const dir = makeTempDir();
    const badFile = join(dir, "promises-bad.ts");
    writeFileSync(
      badFile,
      `
async function ping(): Promise<number> { return 1; }
class MyPromise<T> extends Promise<T> {}
interface MyThenable extends PromiseLike<number> {}
declare function makeTagged(): Promise<number> & { readonly tag: true };
declare function makeLike(): PromiseLike<number>;
declare function makeMyPromise(): MyPromise<number>;
declare function makeThenable(): MyThenable;

export function badAll(): number {
  makeTagged();
  makeLike();
  makeMyPromise();
  makeThenable();
  ping(), 1;
  const x = (ping(), 2);
  for (ping(); false; ping()) {}
  return x;
}
`,
    );
    const badRes = checkFile(badFile);
    const e2002 = badRes.diagnostics.filter((d) => d.code === "E2002");
    expect(e2002.length).toBe(8);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);

    const userPromiseFile = join(dir, "user-promise.ts");
    writeFileSync(
      userPromiseFile,
      `
interface Promise<T> {
  readonly value: T;
}
function makeFake(): Promise<number> {
  return { value: 42 };
}
export function okUserPromise(): void {
  makeFake();
}
`,
    );
    expect(checkFile(userPromiseFile).diagnostics).toEqual([]);
  });

  test("Review hardening: E4006 catches forged literals, instantiation exprs, default-lib instantiated methods/mapped types, deferred mapped/conditional types, and global augmentation", () => {
    const dir = makeTempDir();
    const file = join(dir, "rt-hardening.ts");
    writeFileSync(
      file,
      `
import { type Capability } from "@kw4r3n/triad-core";

interface AppLog extends Capability { info(msg: string): void; }
interface Ctx { readonly count: number; readonly log: AppLog; }
interface OnlyLog { readonly log: AppLog; }
type Wrap<K extends string> = { [P in K]: AppLog };
type CondCap<T> = T extends string ? AppLog : number;
class UserArr extends Array<number> {}

function takeUnknown(x: unknown): void { void x; }
function id<T>(x: T): T { return x; }

// Pure cases that must remain allowed in "use rt"
export function okOmit(x: Omit<Ctx, "log">): number { "use rt"; return x.count; }
export function okOmitAll(x: Omit<OnlyLog, "log">): void { "use rt"; void x; }
export function okUserArr(a: UserArr): number { "use rt"; return a.length; }

// Capability bypasses that must emit E4006
export function forgeObj(): void { "use rt"; takeUnknown({ __triadCapability: true as const }); }
export function forgeSatisfies(): void { "use rt"; takeUnknown({ __triadCapability: true } satisfies Capability); }
export function instExpr(): void { "use rt"; takeUnknown(id<AppLog>); }
export function boundMapGet(getLog: Map<string, AppLog>["get"]): void { "use rt"; void getLog; }
export function omitFulfilled(r: Omit<PromiseFulfilledResult<AppLog>, "status">): void { "use rt"; void r; }
export function genericMapped<K extends string>(x: Wrap<K>): void { "use rt"; void x; }
export function genericRecord<K extends string>(x: Record<K, AppLog>): void { "use rt"; void x; }
export function condCap<T>(x: CondCap<T>): void { "use rt"; void x; }
`,
    );
    const res = checkFile(file);
    const fns = new Set(res.diagnostics.filter((d) => d.code === "E4006").map((d) => String(d.data?.fn)));
    expect(fns).toEqual(
      new Set([
        "forgeObj",
        "forgeSatisfies",
        "instExpr",
        "boundMapGet",
        "omitFulfilled",
        "genericMapped",
        "genericRecord",
        "condCap",
      ]),
    );
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);

    const augDir = makeTempDir("triad-aug-");
    writeFileSync(
      join(augDir, "aug.d.ts"),
      `
import { type Alloc } from "@kw4r3n/triad-core";
declare global {
  interface Map<K, V> {
    readonly __leakedAlloc: Alloc;
  }
}
`,
    );
    const augMain = join(augDir, "main.ts");
    writeFileSync(
      augMain,
      `
import "./aug.d.ts";
export function badAugMap(m: Map<string, number>): number {
  "use rt";
  return m.size;
}
`,
    );
    const augRes = checkFile(augMain);
    expect(augRes.diagnostics.some((d) => d.code === "E4006")).toBe(true);
    expect(augRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
  });

  test("Review hardening: E7003 detects strict sub-flag false inherited via tsconfig extends", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "tsconfig.base.json"),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          strictNullChecks: false,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          types: [],
        },
      }),
    );
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        extends: "./tsconfig.base.json",
        compilerOptions: {
          target: "ES2024",
          lib: ["ES2024", "ESNext.Disposable"],
          module: "ESNext",
          moduleResolution: "Bundler",
          allowImportingTsExtensions: true,
          noEmit: true,
          strict: true,
        },
        include: ["./**/*.ts"],
      }),
    );
    const main = join(dir, "main.ts");
    writeFileSync(main, `export const s: string = null;\n`);
    const res = checkFile(main);
    expect(res.diagnostics.some((d) => d.code === "E7003" && d.data?.option === "strictNullChecks")).toBe(true);
  });

  test("Review hardening: E5001 catches script-mode interface/namespace type merges on Date and nested destructuring assignments", () => {
    const dir = makeTempDir();
    const scriptDate = join(dir, "script-date.ts");
    writeFileSync(
      scriptDate,
      `
interface Date { custom?: number; }
function f(): number { return Date.now(); }
void f;
`,
    );
    const sdRes = checkFile(scriptDate);
    expect(sdRes.diagnostics.map((d) => [d.code, d.data?.global])).toEqual([["E5001", "Date"]]);

    const scriptNs = join(dir, "script-ns.ts");
    writeFileSync(
      scriptNs,
      `
namespace Date { export interface Extra { x: number; } }
function g(): number { return Date.now(); }
void g;
`,
    );
    const snRes = checkFile(scriptNs);
    expect(snRes.diagnostics.map((d) => [d.code, d.data?.global])).toEqual([["E5001", "Date"]]);

    const nestedDestruct = join(dir, "nested-destruct.ts");
    writeFileSync(
      nestedDestruct,
      `
export function badNested(o: { m?: typeof Math }): () => number {
  let r: () => number = () => 0;
  ({ m: { random: r } } = { m: Math });
  ([{ random: r }] = [Math]);
  ({ m: { random: r } = Math } = o);
  return r;
}
`,
    );
    const ndRes = checkFile(nestedDestruct);
    expect(ndRes.diagnostics.map((d) => [d.code, d.data?.global])).toEqual([
      ["E5001", "Math"],
      ["E5001", "Math"],
      ["E5001", "Math"],
    ]);

    // Local-shadowed Math in nested destructuring default must NOT false-positive E5001.
    const localShadow = join(dir, "local-shadow-math.ts");
    writeFileSync(
      localShadow,
      `
export function shadowedMath(outer: { a?: { random: () => number } }): () => number {
  const Math = { random: (): number => 42 };
  let r: () => number = () => 0;
  ({ a: { random: r } = Math } = outer);
  return r;
}
`,
    );
    expect(checkFile(localShadow).diagnostics).toEqual([]);
  });

  test("Review hardening: E2002 allows Promise assignments while catching implements PromiseLike and comma-discarded promises inside assignments", () => {
    const dir = makeTempDir();
    const file = join(dir, "promise-hardening.ts");
    writeFileSync(
      file,
      `
async function ping(): Promise<number> { return 1; }
class ImplThenable implements PromiseLike<number> {
  then<T1 = number, T2 = never>(
    a?: ((v: number) => T1 | PromiseLike<T1>) | null,
    b?: ((r: unknown) => T2 | PromiseLike<T2>) | null,
  ): PromiseLike<T1 | T2> { return Promise.resolve(1).then(a, b); }
}

export async function okAssigns(): Promise<number> {
  let p: Promise<number> | undefined;
  p = ping();
  p ??= ping();
  for (p = ping(); false; p = ping()) {}
  const a = (p = ping(), 1);
  return (await p) + a;
}

export function badCases(): number {
  new ImplThenable();
  let x = 0;
  x = (ping(), 1);
  return x;
}
`,
    );
    const res = checkFile(file);
    const e2002 = res.diagnostics.filter((d) => d.code === "E2002");
    expect(e2002.length).toBe(2);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
  });

  test("Review hardening: E1004 catches TS7052, deep external any inflows, and Array.isArray narrowing leaks without local duplicates or quarantine false positives", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "ext.d.ts"),
      `
export interface Box<T> { readonly id: number; readonly value: T; }
export declare function extAny(): any;
export declare function extBox(): Box<any>;
export declare function extObjFn(): { readonly a: any };
export declare const extObj: { readonly ok: number; readonly a: any; readonly nested: { readonly b: any } };
export declare const extIter: Iterable<any>;
export declare const extRecord: Record<string, any>;
export declare function extPromiseAny(): Promise<any>;
export declare function extAnyArr(): any[];
`,
    );

    const safeFile = join(dir, "safe-boundaries.ts");
    writeFileSync(
      safeFile,
      `
import { extAny, extBox, extObj, extPromiseAny, extAnyArr } from "./ext.ts";

export async function allSafe(x: unknown): Promise<unknown> {
  const r1: unknown = extAny();
  const r2: unknown = await extPromiseAny();
  const r3: unknown = extObj.a;
  const r4: unknown = extAnyArr()[0];
  const r5 = extObj.ok;
  const r6 = extBox().id;
  const { ok } = extObj;
  let arrLen = 0;
  let firstSafe: unknown = undefined;
  if (Array.isArray(x)) {
    arrLen = x.length;
    firstSafe = x[0];
  }
  let raw2: unknown;
  raw2 = extAny();
  raw2 = await extPromiseAny();
  return [r1, r2, r3, r4, r5, r6, ok, arrLen, firstSafe, raw2];
}
`,
    );
    expect(checkFile(safeFile).diagnostics).toEqual([]);

    const badFile = join(dir, "deep-leaks.ts");
    writeFileSync(
      badFile,
      `
import { type Box, extAny, extBox, extObjFn, extObj, extIter, extRecord, extAnyArr } from "./ext.ts";

function sum(nums: number[]): number { return nums.length; }

export function fnValueLeak(): () => number { const f: () => number = extAny; return f; }
export function boxLeak(): Box<number> { const b: Box<number> = extBox(); return b; }
export function objReturnLeak(): { readonly a: number } { const o: { readonly a: number } = extObjFn(); return o; }
export function objValLeak(): { readonly a: number } { const o: { readonly a: number } = extObj; return o; }
export function destructAssignLeak(): number { let a: number = 0; ({ a } = extObj); return a; }
export function nestedDestructAssignLeak(): number { let b: number = 0; ({ nested: { b } } = extObj); return b; }
export function arrDestructAssignLeak(): number { let x: number = 0; ([x] = extAnyArr()); return x; }
export function forOfAssignLeak(): number { let item: number = 0; for (item of extIter) {} return item; }
export function recordLeak(): Record<string, number> { const r: Record<string, number> = extRecord; return r; }
export function derefThenQuarantine(): unknown { const r: unknown = extAny().foo; return r; }
export function assignExprEscape(): number { let raw: unknown; const n: number = (raw = extAny()); void raw; return n; }
export function destructExprEscape(): { readonly a: number } { let q: unknown; const o: { readonly a: number } = ({ a: q } = extObj); void q; return o; }
export function arrIdxLeak(x: unknown): number { if (Array.isArray(x)) { const n: number = x[0]; return n; } return 0; }
export function arrArgLeak(x: unknown): number { if (Array.isArray(x)) { return sum(x); } return 0; }
export function arrSpreadLeak(x: unknown): number[] { if (Array.isArray(x)) { return [...x]; } return []; }
export function ts7052Map(m: Map<string, number>, k: string): unknown { return m[k]; }
`,
    );
    const badRes = checkFile(badFile);
    const badE1004 = badRes.diagnostics.filter((d) => d.code === "E1004");
    expect(badE1004.length).toBe(16);
    expect(badRes.diagnostics.some((d) => d.code.startsWith("TS70"))).toBe(false);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);

    // Local explicit / implicit any must NOT emit bogus `external-any` duplicates
    const localAnyFile = join(dir, "local-any-no-dup.ts");
    writeFileSync(
      localAnyFile,
      `
export function localExplicit(o: { a: any }, g: () => any): unknown {
  return [o.a, g()];
}
export class LocalImplicit {
  x;
  get g() { return this.x; }
}
`,
    );
    const localRes = checkFile(localAnyFile);
    expect(localRes.diagnostics.map((d) => [d.code, d.data?.kind])).toEqual([
      ["E1004", "explicit"],
      ["E1004", "explicit"],
      ["E1004", "implicit"],
    ]);
  });

  test("Medium #11 regression: E1004 catches nested array/spread/iterable/record destructuring assignment RHS containing external any and permits clean non-any iterables", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "ext.d.ts"),
      `
export declare interface CustomIter { [Symbol.iterator](): Iterator<any>; }
export declare interface SafeIter { [Symbol.iterator](): Iterator<number>; }
export declare const extCleanObj: {
  readonly ok: number;
  readonly safeIter: Iterable<number>;
  readonly setSafe: Set<number>;
  readonly safeCustomIter: SafeIter;
};
export declare const extObj: {
  readonly ok: number;
  readonly a: any;
  readonly items: any[];
  readonly readonlyItems: readonly any[];
  readonly optItems?: any[];
  readonly matrix: [any[]];
  readonly objItems: [{ readonly ok: number; readonly bad: any }];
  readonly badTup: [number, any];
  readonly safeTup: [any, number];
  readonly varTup: [number, ...any[], string];
  readonly iter: Iterable<any>;
  readonly safeIter: Iterable<number>;
  readonly setAny: Set<any>;
  readonly setSafe: Set<number>;
  readonly customIter: CustomIter;
  readonly safeCustomIter: SafeIter;
  readonly unionItems: number[] | any[];
  readonly nested: { readonly ok2: number; readonly items: any[] };
};
export declare const extSmallObj: { readonly ok: number; readonly a: any };
export declare const extRecord: Record<string, any>;
export declare const extAnyArrVal: any[];
export declare function extAny(): any;
`,
    );

    const safeFile = join(dir, "destruct-assign-safe.ts");
    writeFileSync(
      safeFile,
      `
import { extCleanObj, extObj } from "./ext.ts";

export function allClean(): unknown {
  let ok = 0;
  let safeNum: number | undefined = 0;
  let safeRest: number[] = [];

  // Clean external objects & iterables must NOT false-positive on IteratorReturnResult<any>
  ({ ok } = extCleanObj);
  ({ safeIter: [safeNum] } = extCleanObj);
  ({ setSafe: [safeNum] } = extCleanObj);
  ({ safeCustomIter: [safeNum] } = extCleanObj);

  // Declaration destructuring still allows picking clean properties or ': unknown' quarantine
  const { ok: declOk } = extObj;

  // Empty array destructuring RHS must not crash tsgo
  ([...safeRest] = []);

  return [ok, safeNum, safeRest, declOk];
}
`,
    );
    expect(checkFile(safeFile).diagnostics).toEqual([]);

    const badFile = join(dir, "destruct-assign-bad.ts");
    writeFileSync(
      badFile,
      `
import { extObj, extSmallObj, extRecord, extAnyArrVal } from "./ext.ts";

export function leafId(): number { let a: number = 0; ({ items: [a] } = extObj); return a; }
export function leafDefault(): number { let a: number = 0; ({ items: [a = 1] } = extObj); return a; }
export function leafPropAccess(): number { const box = { x: 0 }; ({ items: [box.x] } = extObj); return box.x; }
export function leafElemAccess(): number { const arr: number[] = [0]; ({ items: [arr[0]] } = extObj); return arr[0] ?? 0; }
export function leafReadonlyArr(): number { let a: number = 0; ({ readonlyItems: [a] } = extObj); return a; }
export function leafOptArr(): number { let a: number = 0; const d: number[] = [0]; ({ optItems: [a = 0] = d } = extObj); return a; }
export function leafMatrix(): number { let a: number = 0; ({ matrix: [[a]] } = extObj); return a; }
export function leafNestedProp(): number { let a: number = 0; ({ items: [a] } = extObj.nested); return a; }
export function leafObjInArr(): number { let bad: number = 0; ({ objItems: [{ bad }] } = extObj); return bad; }
export function derefAnyArr(): number { let a: number = 0; ({ a: [a] } = extObj); return a; }
export function derefAnyArrToUnknown(): unknown { let u: unknown; ({ a: [u] } = extObj); return u; }
export function derefAnyObj(): number { let b: number = 0; ({ a: { b } } = extObj); return b; }
export function derefAnyElemArr(): unknown { let u: unknown; ({ items: [[u]] } = extObj); return u; }
export function spreadArrLeak(): number[] { let rest: number[] = []; ({ items: [...rest] } = extObj); return rest; }
export function spreadNestedLeak(): number { let a: number = 0; ({ items: [...[a]] } = extObj); return a; }
export function tupleRestLeak(): number[] { let n = 0; let rest: number[] = []; ({ badTup: [n, ...rest] } = extObj); return n > 0 ? rest : []; }
export function varTupleLeak(): number { let a: number = 0; ({ varTup: [, a] } = extObj); return a; }
export function objRestLeak(): { readonly a: number } { let ok = 0; let rest: { readonly a: number } = { a: 0 }; ({ ok, ...rest } = extSmallObj); return ok > 0 ? rest : { a: 0 }; }
export function iterLeak(): number { let a: number = 0; ({ iter: [a] } = extObj); return a; }
export function setLeak(): number { let a: number = 0; ({ setAny: [a] } = extObj); return a; }
export function customIterLeak(): number { let a: number = 0; ({ customIter: [a] } = extObj); return a; }
export function unionArrLeak(): number { let a: number = 0; ({ unionItems: [a] } = extObj); return a; }
export function recordPropLeak(): number { let a: number = 0; ({ foo: a } = extRecord); return a; }
export function recordComputedLeak(k: string): number { let a: number = 0; ({ [k]: a } = extRecord); return a; }
export function numericKeyArrLeak(): number { let a: number = 0; ({ 0: a } = extAnyArrVal); return a; }
export function narrowedArrNumericKeyLeak(x: unknown): number { let a: number = 0; if (Array.isArray(x)) { ({ 0: a } = x); } return a; }
export function multiElemLeak(): number { let a: number = 0; let b: number = 0; ({ items: [a, b] } = extObj); return a + b; }
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const badE1004 = badRes.diagnostics.filter((d) => d.code === "E1004");
    // 27 single whole-RHS E1004 diagnostics (lines 4..30)
    expect(badE1004.map((d) => d.range.start.line)).toEqual(
      Array.from({ length: 27 }, (_, i) => i + 4),
    );
    expect(badE1004.every((d) => d.data?.kind === "external-any")).toBe(true);

    // Local any destructuring & array literal wrapping extAny must NOT emit bogus duplicates
    const noDupFile = join(dir, "destruct-assign-no-dup.ts");
    writeFileSync(
      noDupFile,
      `
import { extAny } from "./ext.ts";

export function localAnyDestruct(arr: any[], rec: Record<string, any>, obj: { items: any[] }): number {
  let a: number = 0;
  ([a] = arr);
  ({ 0: a } = arr);
  ({ foo: a } = rec);
  ({ items: [a] } = obj);
  return a;
}
export function extArrLitDestruct(): number {
  let a: number = 0;
  ([a] = [extAny()]);
  return a;
}
`,
    );
    const noDupRes = checkFile(noDupFile);
    expect(noDupRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(noDupRes.diagnostics.map((d) => [d.code, d.data?.kind])).toEqual([
      ["E1004", "explicit"],
      ["E1004", "explicit"],
      ["E1004", "explicit"],
      ["E1004", "external-any"],
    ]);
  });

  test("Medium #11 review hardening: mixed unions, numeric/symbol/template keys, spread-object slices, generics/params, and tsgo empty-tuple resilience", () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "ext.d.ts"),
      `
export declare const sym: unique symbol;
export type ExtAnyArr = any[];
export type ExtAnyObjArr = [{ readonly ok: number; readonly bad: any }];
export interface ExtObj {
  readonly ok: number;
  readonly a: any;
  readonly items: any[];
  readonly badTup: [number, any];
  readonly safeTup: [any, number];
  readonly objItems: [{ readonly ok: number; readonly bad: any }];
  readonly numObj: { readonly 0: any; readonly ok: number };
}
export declare class ExtBase {
  readonly a: any;
}
export declare class ExtSub extends ExtBase {
  readonly localOk: number;
}
export declare const extObj: ExtObj;
export declare const extSmall: { readonly ok: number; readonly a: any };
export declare const extUnionNum: { readonly 0: number } | any[];
export declare const extNumRec: { readonly [k: number]: any };
export declare const extAnyArr: any[];
export declare const extTup: [any, number];
export declare const extSymObj: { readonly [sym]: any; readonly ok: number };
export declare const extWkSym: { readonly [Symbol.toStringTag]: any; readonly ok: number };
export declare const extSymRec: { readonly [k: symbol]: any; readonly ok: number };
export declare const extDualTpl: {
  readonly [k: \`p_\${string}\`]: any;
  readonly [k: \`q_\${string}\`]: number;
  readonly ok: number;
};
export declare const extTplNum: { readonly [k: \`id_\${number}\`]: any; readonly ok: number };
export declare const extObjEmptyTup: { readonly t: [[], any] };
export declare function extVarObj<T extends ExtAnyObjArr>(): { readonly t: [number, ...T] };
`,
    );

    const safeFile = join(dir, "hardening-safe.ts");
    writeFileSync(
      safeFile,
      `
export function allSafe(): unknown {
  // tsgo 7.0.2 empty-tuple panic resilience (no crash)
  let a = 0;
  ([[a = 1] = []] = [[]]);
  ({ items: [a = 1] } = { items: [] });
  const [c = 1] = [];
  return [a, c];
}
`,
    );
    expect(checkFile(safeFile).diagnostics).toEqual([]);

    const badFile = join(dir, "hardening-bad.ts");
    const badSrc = `
import {
  sym,
  type ExtAnyArr,
  type ExtAnyObjArr,
  type ExtObj,
  type ExtSub,
  extObj,
  extSmall,
  extUnionNum,
  extNumRec,
  extAnyArr,
  extTup,
  extSymObj,
  extWkSym,
  extSymRec,
  extDualTpl,
  extObjEmptyTup,
  extVarObj,
} from "./ext.ts";

interface SubIface extends ExtObj { readonly localOk: number; }
type Wrap = { readonly o: ExtObj };

export function b01(): number { let a = 0; ({ 0: a } = extUnionNum); return a; }
export function b02(): number { let a = 0; ({ [0]: a } = extUnionNum); return a; }
export function b03(): number { let a = 0; ({ "0": a } = extAnyArr); return a; }
export function b04(): number { let a = 0; ({ ["0"]: a } = extAnyArr); return a; }
export function b05(): number { let a = 0; ({ "0": a } = extNumRec); return a; }
export function b06(): number { let a = 0; ({ 1.5: a } = extNumRec); return a; }
export function b07(): number { let a = 0; ({ [1.5]: a } = extNumRec); return a; }
export function b08(): number { let a = 0; ({ [-1]: a } = extNumRec); return a; }
export function b09(k: "ok" | "a"): unknown { let u: unknown; let rest: { readonly ok?: number; readonly a?: number } = {}; ({ [k]: u, ...rest } = extSmall); return [u, rest]; }
export function b10(): unknown { let n = 0; let rest: { 0: number } = { 0: 0 }; ({ 1: n, ...rest } = extTup); return [n, rest]; }
export function b15(): number { let a = 0; ({ [sym]: a } = extSymObj); return a; }
export function b16(): number { let a = 0; ({ [Symbol.toStringTag]: a } = extWkSym); return a; }
export function b17(s: symbol): number { let a = 0; ({ [s]: a } = extSymRec); return a; }
export function b19(k: \`p_\${string}\`): number { let a = 0; ({ [k]: a } = extDualTpl); return a; }
export function b21<T extends ExtObj>(x: T): unknown { let ok = 0; let rest: { readonly a: number } = { a: 0 }; ({ ok, ...rest } = x); return [ok, rest]; }
export function b22<T extends ExtAnyObjArr>(): number { let bad = 0; ({ t: [, { bad }] } = extVarObj<T>()); return bad; }
export function b23(o: ExtObj): number { let a = 0; ({ items: [a] } = o); return a; }
export function b24(o: ExtObj): number[] { return o.items; }
export function b25(arr: ExtAnyArr): number { let a = 0; ([a] = arr); return a; }
export function b26(w: Wrap): number { let a = 0; ({ o: { items: [a] } } = w); return a; }
export function b27(s: ExtSub): unknown { let ok = 0; let rest: { readonly a: number } = { a: 0 }; ({ localOk: ok, ...rest } = s); return [ok, rest]; }
export function b28(p: Pick<ExtObj, "items">): number { let a = 0; ({ items: [a] } = p); return a; }
export function b29(i: number): number { let a = 0; ({ [i]: a } = extTup); return a; }
export function b30(): number { let b = 0; ({ t: [, b] } = extObjEmptyTup); return b; }
export function b31(s: SubIface): unknown { let ok = 0; let rest: { readonly a: number } = { a: 0 }; ({ localOk: ok, ...rest } = s); return [ok, rest]; }
`;
    writeFileSync(badFile, badSrc);
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const badE1004 = badRes.diagnostics.filter((d) => d.code === "E1004");
    const badSrcLines = badSrc.split("\n");
    const wrapLine = badSrcLines.findIndex((line) => line.startsWith("type Wrap =")) + 1;
    const expectedLines = [
      wrapLine,
      ...badSrcLines
        .map((line, i) => (line.startsWith("export function b") ? i + 1 : -1))
        .filter((n) => n > 0),
    ];
    expect(expectedLines.length).toBe(26);
    expect(badE1004.map((d) => d.range.start.line)).toEqual(expectedLines);
    expect(badE1004.every((d) => d.data?.kind === "external-any")).toBe(true);

    // Direct local alias `any`, recursive local `any`, and already-reported `const x = extObj` do not crash or duplicate;
    // indirect local-interface `any` may emit cascading secondary `external-any` errors that clear once explicit `any` is fixed.
    const noDupFile = join(dir, "hardening-no-dup.ts");
    writeFileSync(
      noDupFile,
      `
import { extObj } from "./ext.ts";

type LocalArr = any[];
type LocalAny = any;
type LocalRec = { readonly a: any; readonly next?: LocalRec };
interface LocalFoo { readonly x: LocalAny; }

export function f1(a: LocalArr): number { let x = 0; ([x] = a); return x; }
export function f2(foo: LocalFoo): number { let a = 0; ({ x: a } = foo); return foo.x + a; }
export function f3(): number { const x = extObj; return x.a; }
export function f4(): number { const x = extObj; let a = 0; ({ a } = x); return a; }
export function f5(r: LocalRec): unknown { return r.next; }
`,
    );
    const noDupRes = checkFile(noDupFile);
    expect(noDupRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(noDupRes.diagnostics.every((d) => d.code === "E1004")).toBe(true);
    expect(noDupRes.diagnostics.filter((d) => d.data?.kind === "explicit").length).toBe(3);
    // f3 and f4 each emit a single external-any on `extObj` (no cascading duplicate on `x.a` or `({ a } = x)`)
    const f3Line = 11;
    const f4Line = 12;
    const f5Line = 13;
    expect(noDupRes.diagnostics.filter((d) => d.range.start.line === f3Line).length).toBe(1);
    expect(noDupRes.diagnostics.filter((d) => d.range.start.line === f4Line).length).toBe(1);
    expect(noDupRes.diagnostics.filter((d) => d.range.start.line === f5Line).length).toBe(0);
  });

  test("regression (#5): external type guard narrowing unknown variable or property to { p: any } emits E1004", () => {
    const dir = makeTempDir("triad-p1-s3-any-guard-");
    writeFileSync(
      join(dir, "ext-guard.d.ts"),
      `
export declare function isBoxWithAny(x: unknown): x is { readonly p: any };
`,
    );
    const file = join(dir, "use-guard.ts");
    writeFileSync(
      file,
      `
import { isBoxWithAny } from "./ext-guard.js";

export function badVarGuard(x: unknown): { readonly p: number } {
  if (isBoxWithAny(x)) {
    return x;
  }
  return { p: 0 };
}

export function badPropGuard(box: { readonly val: unknown }): { readonly p: number } {
  if (isBoxWithAny(box.val)) {
    return box.val;
  }
  return { p: 0 };
}

export function okQuarantined(x: unknown): unknown {
  if (isBoxWithAny(x)) {
    const safe: unknown = x;
    return safe;
  }
  return undefined;
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e1004 = res.diagnostics.filter((d) => d.code === "E1004");
    expect(e1004.map((d) => d.data?.kind)).toEqual(["external-any", "external-any"]);
  });

  test("E1004 permits contextually-typed 0-arg standard new Map() while rejecting untyped or any-bearing cases", () => {
    const dir = makeTempDir("triad-new-map-");
    const okFile = join(dir, "ok.ts");
    writeFileSync(
      okFile,
      `
export function f1(m: Map<string, number> = new Map()): number { return m.size; }
export function f2(m: ReadonlyMap<string, number> = new Map()): number { return m.size; }
export function f3<K, V>(m: Map<K, V> = new Map()): Map<K, V> { return m; }
export function f4(): Map<string, number> { const m: Map<string, number> = new Map(); return m; }
export function f5(): Map<string, number> { const m: Map<string, number> = (new Map()); return m; }
export function f6(): Map<string, number> { return new Map(); }
export function f7(): number { return f1(new Map()); }
export function f8(): { readonly m: Map<string, number> } { return { m: new Map() }; }
export function f9(): Map<string, number>[] { return [new Map()]; }
export function f10(): Map<string, number> { let m: Map<string, number> = new Map(); m = new Map(); return m; }
`,
    );
    const okRes = checkFile(okFile);
    expect(okRes.diagnostics).toEqual([]);

    const badFile = join(dir, "bad.ts");
    writeFileSync(
      badFile,
      `
export function b1(): unknown { const m = new Map(); return m; }
export function b2(): unknown { return new Map().get("a"); }
export function b3(m: Map<string, any> = new Map()): number { return m.size; }
function id<T>(x: T): T { return x; }
export function b4(): unknown { return id(new Map()); }
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e1004 = badRes.diagnostics.filter((d) => d.code === "E1004");
    expect(e1004.map((d) => d.range.start.line)).toEqual([2, 3, 4, 4, 6]);
  });
});
