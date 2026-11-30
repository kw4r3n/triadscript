import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { Result, Test, TestFailure, deepEq } from "@kw4r3n/triad-core";
import { NATIVE_HANDLE_SYMBOL } from "@kw4r3n/triad-core/internal";
import {
  checkFile,
  checkFilesWithStrict,
  createTsSession,
  formatIrFn,
  lowerFileToIr,
  lowerProgramToIr,
  type IrStmt,
} from "../src/index.ts";
import { safeRealpath } from "../src/ts-host.ts";
import { createTempDirFactory } from "./helpers.ts";

const makeTempDir = createTempDirFactory("triad-2b0-");

describe("Stage 2B-0: Multi-file 1-TU foundation (IrFn.file, fileExports, checkFilesWithStrict, lowerProgramToIr, managedCallTargets, E4002/E4003)", () => {
  test("lowerProgramToIr builds a single 1-TU IrModule with IrFn.file, fileExports, irNameByKey, and managedCallTargets across colliding files and cross-file generics", () => {
    const dir = makeTempDir("triad-1tu-");
    const genFile = join(dir, "gen.ts");
    const modA = join(dir, "a.ts");
    const modB = join(dir, "b.ts");
    const mainFile = join(dir, "main.ts");

    writeFileSync(
      genFile,
      `
import type { Ref, Slice } from "@kw4r3n/triad-core";

export function idGen<T>(x: T): T {
  "use rt";
  return x;
}

export function firstOr<T>(xs: Ref<Slice<T>>, fallback: T): T {
  "use rt";
  if (xs.length === 0) return fallback;
  return xs.get(0);
}
`,
    );

    writeFileSync(
      modA,
      `
import type { i32 } from "@kw4r3n/triad-core";
export function helper(x: i32): i32 {
  "use rt";
  return x + 1;
}
`,
    );

    writeFileSync(
      modB,
      `
import { Vec, type Alloc, type f32, type i32 } from "@kw4r3n/triad-core";
export function helper(x: i32): i32 {
  "use rt";
  return x + 100;
}
export function makeBuf(alloc: Alloc): Vec<f32> {
  "use owned";
  return Vec.filled<f32>(alloc, 4, 2);
}
`,
    );

    writeFileSync(
      mainFile,
      `
import { f32, i32, type Alloc } from "@kw4r3n/triad-core";
import { helper as hA } from "./a.ts";
import * as b from "./b.ts";
import { firstOr, idGen } from "./gen.ts";

export function runManaged(alloc: Alloc): number {
  const x = hA(i32(1));
  const y = b.helper(x);
  const z = idGen<i32>(y);
  const z2 = idGen(idGen(i32(3)));
  using buf = b.makeBuf(alloc);
  const head = firstOr(buf.borrowSlice(0, 2), f32(0));
  return z + z2 + head;
}
`,
    );

    const session = createTsSession();
    try {
      const graph = [mainFile, modA, modB, genFile];
      const { diagnostics, ir, strictByFile } = lowerProgramToIr(graph, { session });
      expect(diagnostics).toEqual([]);
      expect(ir).toBeDefined();

      const realA = safeRealpath(modA);
      const realB = safeRealpath(modB);
      const realGen = safeRealpath(genFile);

      // Every IrFn carries its canonical declaration file path.
      const byName = new Map(ir!.fns.map((f) => [f.name, f]));
      expect(byName.get("helper")?.file).toBe(realA);
      expect(byName.get("helper_2")?.file).toBe(realB);
      expect(byName.get("makeBuf")?.file).toBe(realB);
      expect(byName.get("idGen$i32")?.file).toBe(realGen);
      expect(byName.get("firstOr$f32")?.file).toBe(realGen);

      // fileExports maps canonical file -> (monomorphic sourceName -> unique IR name) and excludes generic instantiations.
      expect(ir!.fileExports.get(realA)?.get("helper")).toBe("helper");
      expect(ir!.fileExports.get(realB)?.get("helper")).toBe("helper_2");
      expect(ir!.fileExports.get(realB)?.get("makeBuf")).toBe("makeBuf");
      expect(ir!.fileExports.get(realGen)).toBeUndefined();

      // managedCallTargets in main.ts covers direct, namespace, explicit generic, and inferred generic calls.
      const mainStrict = strictByFile.get(mainFile)!;
      expect(mainStrict.managedCallTargets.size).toBe(7);
      const resolvedIrNames = [...mainStrict.managedCallTargets.values()].map((t) =>
        ir!.irNameByKey.get(t.monoKey),
      );
      expect(resolvedIrNames).toEqual(
        expect.arrayContaining(["helper", "helper_2", "idGen$i32", "makeBuf", "firstOr$f32"]),
      );

      // checkFilesWithStrict exposes strictByFile and hostsByFile cleanly.
      const checked = checkFilesWithStrict([modA, modB], { session });
      expect(checked.diagnostics).toEqual([]);
      expect(checked.strictByFile.get(modA)?.file).toBe(realA);
      expect(checked.strictByFile.get(modB)?.file).toBe(realB);
      expect(checked.hostsByFile.get(modA)).toBeDefined();
    } finally {
      session.close();
    }

    // Pure-managed graph lowers cleanly with zero IR functions.
    const pureManaged = join(dir, "pure.ts");
    writeFileSync(pureManaged, `export function add(a: number, b: number): number { return a + b; }\n`);
    const pureRes = lowerProgramToIr([pureManaged]);
    expect(pureRes.diagnostics).toEqual([]);
    expect(pureRes.ir?.fns).toEqual([]);

    // Empty graph returns empty IrModule without error.
    const emptyRes = lowerProgramToIr([]);
    expect(emptyRes.diagnostics).toEqual([]);
    expect(emptyRes.ir?.fns).toEqual([]);

    // Error graph returns ir: undefined and reports diagnostics.
    const errFile = join(dir, "err.ts");
    writeFileSync(
      errFile,
      `
import type { i32, f32 } from "@kw4r3n/triad-core";
export function badAdd(a: i32, b: f32): i32 {
  "use rt";
  return a + b;
}
`,
    );
    const errRes = lowerProgramToIr([pureManaged, errFile]);
    expect(errRes.diagnostics.some((d) => d.code === "E2003")).toBe(true);
    expect(errRes.ir).toBeUndefined();
  });

  test("managed calls to generic strict/rt emit E4002 when type args are uninferrable, and generic strict/rt value refs emit E4003 (monomorphic & managed generics still allowed)", () => {
    const dir = makeTempDir("triad-managed-gen-err-");
    const lib = join(dir, "lib.ts");
    const okFile = join(dir, "ok.ts");
    const badFile = join(dir, "bad.ts");

    writeFileSync(
      lib,
      `
import { Vec, type Alloc, type i32 } from "@kw4r3n/triad-core";

export function idStrict<T>(x: T): T {
  "use rt";
  return x;
}

export function makeEmpty<T>(alloc: Alloc): Vec<T> {
  "use owned";
  return Vec.create<T>(alloc, 0);
}

export function monoStrict(x: i32): i32 {
  "use rt";
  return x + 1;
}

export function managedGeneric<T>(x: T): T {
  return x;
}
`,
    );

    writeFileSync(
      okFile,
      `
import { i32, type Alloc } from "@kw4r3n/triad-core";
import * as lib from "./lib.ts";
export { idStrict } from "./lib.ts";

export function okUses(alloc: Alloc): number {
  const fnRef = lib.monoStrict;
  const mgRef = lib.managedGeneric;
  using v = lib.makeEmpty<i32>(alloc);
  return fnRef(lib.idStrict<i32>(i32(1))) + mgRef(2) + v.length;
}
`,
    );
    expect(checkFile(okFile).diagnostics).toEqual([]);

    writeFileSync(
      badFile,
      `
import { type Alloc, type i32 } from "@kw4r3n/triad-core";
import * as lib from "./lib.ts";
import { idStrict, makeEmpty } from "./lib.ts";

function takeCb(f: (x: i32) => i32): i32 {
  return f(1);
}

export function badCallsAndRefs(alloc: Alloc): void {
  // E4002: uninferrable generic type arguments from managed code
  using v = makeEmpty(alloc);
  const a = idStrict(1n);
  const b = idStrict({ p: 1 });
  void v; void a; void b;

  // E4003: generic strict/rt functions used as first-class values in managed code
  const f1 = idStrict;
  const f2 = lib.idStrict;
  const { idStrict: f3 } = lib;
  const o = { idStrict };
  const c = takeCb(idStrict);
  void f1; void f2; void f3; void o; void c;
}

export default idStrict;
`,
    );
    const res = checkFile(badFile);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(res.diagnostics.filter((d) => d.code === "E4002").length).toBe(3);
    expect(res.diagnostics.filter((d) => d.code === "E4003").length).toBe(6);
  });
});

describe("Stage 2B-0: All 6 Task 2A-3 IR lowering bug fixes", () => {
  test("Bug 1: block-body ensures coerces return to boolean with no bogus outer drops, and implicit void fallthrough emits return+drops so ensures runs before Drop", () => {
    const dir = makeTempDir("triad-bug1-ensures-");
    const file = join(dir, "ensures.ts");
    writeFileSync(
      file,
      `
import { Vec, ensures, i32, type Alloc, type Mut, type f32, type i32 as I32 } from "@kw4r3n/triad-core";

export function optRetBlockEnsures(v: Vec<f32>): I32 | undefined {
  "use owned";
  ensures((r: I32 | undefined) => {
    if (r === undefined) {
      return v.length === 0;
    }
    return r >= 0;
  });
  if (v.length === 0) return undefined;
  return i32(v.length);
}

export function voidFallthroughEnsures(alloc: Alloc, out: Mut<Vec<f32>>): void {
  "use owned";
  ensures(() => out.length > 0);
  const scratch = Vec.filled<f32>(alloc, 2, 1);
  out.push(scratch.get(0));
}
`,
    );

    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();

    const optFn = ir!.fns.find((f) => f.name === "optRetBlockEnsures")!;
    expect(optFn.ensures.length).toBe(1);
    const optText = formatIrFn(optFn);
    // Inside ensures: returns boolean directly (NO optionSome wrapping!) and NO `[drop %0:v]`!
    const ensStart = optText.indexOf("ensures (");
    const ensEnd = optText.indexOf("\n  }\n", ensStart);
    expect(ensStart).toBeGreaterThan(0);
    expect(ensEnd).toBeGreaterThan(ensStart);
    const ensBlock = optText.slice(ensStart, ensEnd + 5);
    expect(ensBlock).not.toContain("optionSome");
    expect(ensBlock).not.toContain("some<");
    expect(ensBlock).not.toContain("drop %0:v");
    expect(ensBlock).toContain("return (%0:v.length === 0:usize)");
    expect(ensBlock).toContain("return (unwrap(%1:r) >= 0:i32)");
    // Outer returns still drop `%0:v`.
    expect(optText).toContain("return none<i32 | undefined> [drop %0:v : Vec<f32>]");
    expect(optText).toContain("return some<i32 | undefined>(i32!(%0:v.length)) [drop %0:v : Vec<f32>]");

    // Void fallthrough with ensures emits explicit `return [drop %2:scratch]` instead of pre-return drop.
    const voidFn = ir!.fns.find((f) => f.name === "voidFallthroughEnsures")!;
    const lastStmt = voidFn.body[voidFn.body.length - 1]!;
    expect(lastStmt.k).toBe("return");
    if (lastStmt.k === "return") {
      expect(lastStmt.value).toBeUndefined();
      expect(lastStmt.drops.length).toBe(1);
    }
  });

  test("Bug 2: narrowed taggedUnion/Result coercion, shared-field taggedUnion dispatch (no tag===''), and Result<T, never> coercion", () => {
    const dir = makeTempDir("triad-bug2-coercion-");
    const file = join(dir, "coercion.ts");
    writeFileSync(
      file,
      `
import { Result, Vec, type Alloc, type f32, type i32 } from "@kw4r3n/triad-core";

type EvA = { readonly kind: "a"; readonly id: i32; readonly x: i32 };
type EvB = { readonly kind: "b"; readonly id: i32; readonly x: i32 };
type EvC = { readonly kind: "c"; readonly id: i32; readonly y: f32 };
type EvAB = EvA | EvB;
type Ev = EvA | EvB | EvC;

export function sharedFieldsAndCoercions(ev: Ev, a: EvA, sub: EvAB): i32 {
  "use rt";
  const topId: i32 = ev.id;
  let extra: i32 = 0;
  switch (ev.kind) {
    case "a":
    case "b":
      extra = ev.x;
      break;
    case "c":
      extra = ev.id;
      break;
  }
  const widenedFromRec: Ev = a;
  const widenedFromSub: Ev = sub;
  let narrowedRecVal: i32 = 0;
  if (ev.kind === "a") {
    const onlyA = ev;
    narrowedRecVal = onlyA.x;
  } else {
    const bc = ev;
    narrowedRecVal = bc.id;
  }
  return topId + extra + widenedFromRec.id + widenedFromSub.id + narrowedRecVal;
}

export function resultNeverAndNarrowed(alloc: Alloc, r: Result<i32, i32>): Result<Vec<f32>, i32> {
  "use owned";
  const okOnly = Result.ok<Vec<f32>>(Vec.filled<f32>(alloc, 2, 1));
  if (r.kind === "ok") {
    const okRec = r;
    const roundTrip: Result<i32, i32> = okRec;
    if (roundTrip.kind === "ok") {
      return okOnly;
    }
  }
  const errOnly = Result.err<i32>(9);
  return errOnly;
}
`,
    );

    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();

    const sharedFn = ir!.fns.find((f) => f.name === "sharedFieldsAndCoercions")!;
    const sharedText = formatIrFn(sharedFn);
    // NEVER emits empty tag `@.`!
    expect(sharedText).not.toContain("@.");
    expect(sharedText).toContain("@a.id");
    expect(sharedText).toContain("@b.id");
    expect(sharedText).toContain("@c.id");
    expect(sharedText).toContain("@a.x");
    expect(sharedText).toContain("@b.x");

    const resFn = ir!.fns.find((f) => f.name === "resultNeverAndNarrowed")!;
    const resText = formatIrFn(resFn);
    // Result<Vec<f32>, never> coerced to Result<Vec<f32>, i32> via resultOk(resultUnwrapOk(move(okOnly)))!
    expect(resText).toContain("return ok<Result<Vec<f32>, i32>>(unwrapOk(move(");
    // Result<never, i32> coerced to Result<Vec<f32>, i32> via resultErr(resultUnwrapErr(errOnly))!
    expect(resText).toContain("return err<Result<Vec<f32>, i32>>(unwrapErr(");
    // Narrowed Result -> okRec record -> Result round-trip properly coerced!
    expect(resText).toContain("ok<Result<i32, i32>>(");
  });

  test("Bug 3: module constants validate compile-time constant initializers (E4002 on runtime exprs, E2003 on width mismatch, no silent 0 fallback) and accurately lower casts/records/chains/options", () => {
    const dir = makeTempDir("triad-bug3-const-");
    const okFile = join(dir, "const-ok.ts");
    writeFileSync(
      okFile,
      `
import { f32, i8, i32, type f32 as F32, type i8 as I8, type i32 as I32, type f64 } from "@kw4r3n/triad-core";

const A: I32 = 10;
const B: I32 = A;
const C = i32(7);
const D: F32 = f32(A);
const OVER: I8 = i8(200);
const OPT_NONE: I32 | undefined = undefined;
const OPT_SOME: I32 | undefined = 5;
const PI_C: f64 = Math.PI;
const PT: { readonly x: I32; readonly y: I32 } = { x: A, y: 20 } as const;

export function useConsts(): I32 {
  "use rt";
  const o: I8 = OVER;
  const p: f64 = PI_C;
  const d: F32 = D;
  void o; void p; void d;
  return B + C + (OPT_NONE ?? 1) + (OPT_SOME ?? 0) + PT.x + PT.y;
}
`,
    );
    const okRes = lowerFileToIr(okFile);
    expect(okRes.diagnostics).toEqual([]);
    const fnText = formatIrFn(okRes.ir!.fns[0]!);
    expect(fnText).toContain("10:i32");
    expect(fnText).toContain("7:i32");
    expect(fnText).toContain("f32!(10:i32)"); // chained const cast preserves source type i32!
    expect(fnText).toContain("i8!(200:f64)"); // out-of-range cast preserved as T003-checked cast!
    expect(fnText).toContain(String(Math.PI));
    expect(fnText).toContain("none<i32 | undefined>");
    expect(fnText).toContain("some<i32 | undefined>(5:i32)");
    expect(fnText).toContain("{ x: 10:i32, y: 20:i32 }");

    const badFile = join(dir, "const-bad.ts");
    writeFileSync(
      badFile,
      `
import { f32, type i32 } from "@kw4r3n/triad-core";

function compute(n: number): i32 {
  return n;
}
declare const EXT: i32;
const CALL_C: i32 = compute(5);
const BIN_C: i32 = 1 + 2;
const BAD_W: i32 = f32(1);
const BAD_PT: { readonly x: i32 } = { x: f32(1) };

export function badConsts(): i32 {
  "use rt";
  return EXT + CALL_C + BIN_C + BAD_W + BAD_PT.x;
}
`,
    );
    const badRes = lowerFileToIr(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(badRes.diagnostics.filter((d) => d.code === "E4002").length).toBe(3);
    expect(badRes.diagnostics.filter((d) => d.code === "E2003").length).toBe(2);
    expect(badRes.ir).toBeUndefined();
  });

  test("Bug 4: option === literal and switch(option) type literals to option's numeric width (not f64), catch E2003/E2008, and lower option comparisons cleanly", () => {
    const dir = makeTempDir("triad-bug4-opteq-");
    const okFile = join(dir, "opteq-ok.ts");
    writeFileSync(
      okFile,
      `
import type { i32, i64 } from "@kw4r3n/triad-core";

export function optCmp(
  a: i32 | undefined,
  b: i32 | undefined,
  c: i32 | undefined,
  big: i64 | undefined,
): boolean {
  "use rt";
  const r1 = a === 0;
  const r2 = 42 !== a;
  const r3 = a === b;
  const r4 = a === c;
  const r5 = big === 0n;
  return r1 || r2 || r3 || r4 || r5;
}
`,
    );
    const okRes = lowerFileToIr(okFile);
    expect(okRes.diagnostics).toEqual([]);
    const text = formatIrFn(okRes.ir!.fns[0]!);
    expect(text).toContain("(isSome(%0:a) && (unwrap(%0:a) === 0:i32))");
    expect(text).toContain("((!isSome(%0:a)) || (unwrap(%0:a) !== 42:i32))");
    expect(text).toContain("(isSome(%3:big) && (unwrap(%3:big) === 0n:i64))");
    expect(text).not.toContain(":f64");

    const badFile = join(dir, "opteq-bad.ts");
    writeFileSync(
      badFile,
      `
import type { f32, i8, i32 } from "@kw4r3n/triad-core";

export function badOptCmp(a: i32 | undefined, b: f32, small: i8 | undefined): boolean {
  "use rt";
  const m1 = a === b;
  const m2 = small === 200;
  switch (a) {
    case 0:
      return m1;
    default:
      return m2;
  }
}
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(badRes.diagnostics.map((d) => d.code)).toEqual(expect.arrayContaining(["E2003", "E2008", "E4002"]));
  });

  test("Bug 5: switch rejects non-const cases, float/option discriminants, and non-terminating fallthrough (E4002) while lowering grouped empty constant cases directly without __sw_idx", () => {
    const dir = makeTempDir("triad-bug5-switch-");
    const badFile = join(dir, "switch-bad.ts");
    writeFileSync(
      badFile,
      `
import { Vec, type Alloc, type f32, type f64, type i32 } from "@kw4r3n/triad-core";

function calc(n: i32): i32 {
  "use rt";
  return n + 1;
}

export function badSwitch(alloc: Alloc, x: i32, y: i32, f: f64): i32 {
  "use owned";
  let acc: i32 = 0;
  switch (x) {
    default:
      acc += 1;
    case 0:
      acc += 10;
      break;
    case calc(y):
      acc += 100;
      break;
    case Vec.filled<f32>(alloc, 1, 1).length === 1 ? y : 0:
      acc += 1000;
      break;
  }
  switch (f) {
    case 1.5:
      acc += 2;
      break;
    default:
      break;
  }
  return acc;
}
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // default fallthrough + calc(y) + Vec.filled(...) + float discriminant f = 4 E4002
    expect(badRes.diagnostics.filter((d) => d.code === "E4002").length).toBe(4);

    const okFile = join(dir, "switch-ok.ts");
    writeFileSync(
      okFile,
      `
import type { i32 } from "@kw4r3n/triad-core";

export function constSwitch(x: i32): i32 {
  "use rt";
  let acc: i32 = 0;
  switch (x) {
    default:
      acc += 1;
      break;
    case 0:
    case 1:
      acc += 10;
      break;
  }
  return acc;
}
`,
    );
    const { diagnostics, ir } = lowerFileToIr(okFile);
    expect(diagnostics).toEqual([]);
    const text = formatIrFn(ir!.fns.find((f) => f.name === "constSwitch")!);
    expect(text).not.toContain("__sw_idx");
    expect(text).toContain("switch (%0:x)");
    expect(text).toContain("case 0:i32, 1:i32:");
  });

  test("Bug 6: OwnedStruct.create(copyVar) and OwnedStruct.create(expr) expand real fields without __copy sentinel", () => {
    const dir = makeTempDir("triad-bug6-ownedstruct-");
    const file = join(dir, "owned-create.ts");
    writeFileSync(
      file,
      `
import { OwnedStruct, type Alloc, type i32, type f32 } from "@kw4r3n/triad-core";

interface Pt {
  readonly x: i32;
  readonly y: f32;
}

function makePt(n: i32): Pt {
  "use rt";
  return { x: n, y: 1.5 };
}

export function createFromCopy(alloc: Alloc, p: Pt): OwnedStruct<Pt> {
  "use owned";
  void alloc;
  const s1 = OwnedStruct.create(p);
  const s2 = OwnedStruct.create<Pt>(makePt(p.x));
  void s1.x;
  return s2;
}
`,
    );

    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    const fn = ir!.fns.find((f) => f.name === "createFromCopy")!;
    const text = formatIrFn(fn);
    expect(text).not.toContain("__copy");
    expect(text).toContain("OwnedStruct.create({ x: %1:p.x, y: %1:p.y })");
    expect(text).toContain("let %3:__os : { readonly x: i32; readonly y: f32 } = call makePt(%1:p.x)");
    expect(text).toContain("OwnedStruct.create({ x: %3:__os.x, y: %3:__os.y })");
  });
});

describe("Stage 2B-0: Confirmed 2B/2C rules (Ref/Mut 5-type, ===/!==, Vec<Option>.pop, Arena managed, managed E3003 & T013, Test.eqSlice & deepEq, IR loop invariants)", () => {
  test("Decision 3: Ref/Mut restricted strictly to Slice, Vec, Pool, Arena, and OwnedStruct in strict/rt (incl. generics) and managed", () => {
    const dir = makeTempDir("triad-dec3-refmut-");
    const okFile = join(dir, "ok.ts");
    writeFileSync(
      okFile,
      `
import type { Arena, Mut, OwnedStruct, Pool, Ref, Slice, Vec, f32, i32 } from "@kw4r3n/triad-core";

type MyBuf = Vec<f32>;
type MyState = OwnedStruct<{ count: i32 }>;

export function okStrict(
  a: Ref<Slice<f32>>,
  b: Mut<Vec<f32>>,
  c: Ref<Pool<i32>>,
  d: Mut<Arena>,
  e: Ref<MyState>,
): void {
  "use rt";
  void a; void b; void c; void d; void e;
}

export function okManaged(
  a: Ref<Slice<f32>>,
  b: Mut<MyBuf>,
  c: Ref<Pool<i32>>,
  d: Ref<Arena>,
  e: Mut<MyState>,
): void {
  void a; void b; void c; void d; void e;
}
`,
    );
    expect(checkFile(okFile).diagnostics).toEqual([]);

    const badFile = join(dir, "bad.ts");
    writeFileSync(
      badFile,
      `
import type { ArenaBuf, Handle, Mut, Ref, Result, Vec, f32, i32 } from "@kw4r3n/triad-core";

function genRef<T>(x: Ref<T>): void {
  "use rt";
  void x;
}

export function badStrict(
  a: Ref<i32>,
  b: Mut<{ readonly x: i32 }>,
  c: Ref<Vec<f32> | undefined>,
  d: Ref<Result<Vec<f32>, i32>>,
  e: Ref<Handle<i32>>,
  f: Ref<ArenaBuf<f32>>,
): void {
  "use rt";
  void a; void b; void c; void d; void e; void f;
  genRef<i32>(1);
}

export function badManaged(
  a: Ref<number>,
  b: Mut<Vec<f32> | undefined>,
  c: Ref<Result<Vec<f32>, i32>>,
  d: Ref<Ref<Vec<f32>>>,
): void {
  void a; void b; void c; void d;
}
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // 6 strict params + 1 genRef<i32> instantiation + 4 managed params = 11 E4002
    expect(badRes.diagnostics.filter((d) => d.code === "E4002").length).toBe(11);
  });

  test("Decision 4: Test.eqSlice accepts Ref<Slice<T>> (allowing borrowSlice), and deepEq compares NATIVE_HANDLE_SYMBOL by identity while Handle/ArenaBuf compare by value", () => {
    // 1. deepEq identity vs structural comparison
    const mkHandle = () => ({ [NATIVE_HANDLE_SYMBOL]: true });
    const h1 = mkHandle();
    const h2 = mkHandle();
    expect(deepEq(h1, h1)).toBe(true);
    expect(deepEq(h1, h2)).toBe(false);
    expect(deepEq(Result.ok(h1), Result.ok(h1))).toBe(true);
    expect(deepEq(Result.ok(h1), Result.ok(h2))).toBe(false);
    expect(deepEq(h1, {})).toBe(false);

    // Handle<T> / ArenaBuf<T> plain value objects compare structurally.
    expect(deepEq({ index: 1, gen: 2 }, { index: 1, gen: 2 })).toBe(true);
    expect(deepEq({ index: 1, gen: 2 }, { index: 1, gen: 3 })).toBe(false);

    // t.eq failure on distinct opaque handles produces TestFailure cleanly without throwing getter errors.
    const t = new Test();
    const guarded = Object.defineProperty({ [NATIVE_HANDLE_SYMBOL]: true }, "length", {
      enumerable: true,
      get() {
        throw new Error("should not invoke getter on opaque handle");
      },
    });
    expect(() => t.eq(h1, guarded)).toThrow(TestFailure);

    // 2. t.eqSlice accepts v.borrowSlice(...) with zero E3004/E3008 diagnostics!
    const dir = makeTempDir("triad-dec4-eqslice-");
    const file = join(dir, "eqslice-ok.ts");
    writeFileSync(
      file,
      `
import { Vec, test, type Alloc, type f32 } from "@kw4r3n/triad-core";

function makeVec(alloc: Alloc): Vec<f32> {
  "use owned";
  return Vec.filled<f32>(alloc, 6, 1);
}

test("eqSlice borrowSlice ok", (t) => {
  using v = makeVec(t.alloc());
  t.eqSlice(v.borrowSlice(0, 3), v.borrowSlice(3, 6));
  t.eqSlice(v, v);
});
`,
    );
    expect(checkFile(file).diagnostics).toEqual([]);
  });

  test("Decision 1, 2, 5, 9 (managed): Arena.alloc/view E4001, Vec<Option>.pop E4002, OwnedStruct partial move E3003 vs overwrite ok, and managed->managed managedSliceGroups", () => {
    const dir = makeTempDir("triad-dec-managed-");
    const okFile = join(dir, "ok.ts");
    writeFileSync(
      okFile,
      `
import { Arena, OwnedStruct, Result, Vec, type Alloc, type Arena as ArenaT, type Mut, type Ref, type Slice, type f32, type i32 } from "@kw4r3n/triad-core";

interface Box {
  count: i32;
  items: Vec<f32>;
  other: Vec<f32>;
}

function makeArena(alloc: Alloc): ArenaT {
  "use owned";
  return Arena.create(alloc, 128);
}

function makeBox(alloc: Alloc): OwnedStruct<Box> {
  "use owned";
  return OwnedStruct.create<Box>({
    count: 1,
    items: Vec.filled<f32>(alloc, 4, 1),
    other: Vec.filled<f32>(alloc, 4, 2),
  });
}

function makeVec(alloc: Alloc): Vec<f32> {
  "use owned";
  return Vec.filled<f32>(alloc, 6, 1);
}

function makeOptResult(alloc: Alloc): Result<OwnedStruct<Box>, i32> {
  "use owned";
  return Result.ok(
    OwnedStruct.create<Box>({
      count: 2,
      items: Vec.filled<f32>(alloc, 2, 0),
      other: Vec.filled<f32>(alloc, 2, 0),
    }),
  );
}

function managedCopy(dst: Mut<Slice<f32>>, src: Ref<Slice<f32>>): void {
  if (dst.length > 0 && src.length > 0) dst.set(0, src.get(0));
}

const managedArrowCopy = (dst: Mut<Slice<f32>>, src: Ref<Slice<f32>>): void => {
  if (dst.length > 0 && src.length > 0) dst.set(0, src.get(0));
};

export function okManagedOps(alloc: Alloc): number {
  using a = makeArena(alloc);
  const rem = a.remaining;
  a.reset();

  using st = makeBox(alloc);
  const c = st.count;
  st.count = 2;
  st.items.push(3);
  st.items = makeVec(alloc);
  st.items.dispose();
  // Disjoint OwnedStruct fields -> NOT same root -> NO managedSliceGroup recorded!
  managedCopy(st.items.borrowSlice(0, 2), st.other.borrowSlice(0, 2));

  const res = makeOptResult(alloc);
  if (res.kind === "ok") {
    using inner = res.value;
    void inner.count;
  }

  using v = makeVec(alloc);
  // managed -> managed same-root borrowSlice -> recorded in managedSliceGroups (NOT E3005!)
  managedCopy(v.borrowSlice(0, 3), v.borrowSlice(2, 5));
  managedArrowCopy(v.borrowSlice(0, 3), v.borrowSlice(2, 5));
  return rem + c;
}
`,
    );

    const session = createTsSession();
    try {
      const checked = checkFilesWithStrict([okFile], { session });
      expect(checked.diagnostics).toEqual([]);
      const strict = checked.strictByFile.get(okFile)!;
      expect(strict.managedSliceGroups.size).toBe(2);
      for (const groups of strict.managedSliceGroups.values()) {
        expect(groups.length).toBe(1);
        expect(groups[0]!.map((x) => [x.argIndex, x.mut])).toEqual([
          [0, true],
          [1, false],
        ]);
      }
    } finally {
      session.close();
    }

    const badFile = join(dir, "bad.ts");
    writeFileSync(
      badFile,
      `
import { Arena, OwnedStruct, Vec, type Alloc, type Arena as ArenaT, type ArenaBuf, type f32, type i32 } from "@kw4r3n/triad-core";

function makeArena(alloc: Alloc): ArenaT {
  "use owned";
  return Arena.create(alloc, 128);
}

function makeBox(alloc: Alloc): OwnedStruct<{ count: i32; items: Vec<f32> }> {
  "use owned";
  return OwnedStruct.create({ count: 1, items: Vec.filled<f32>(alloc, 2, 0) });
}

function makeOptVec(alloc: Alloc): Vec<i32 | undefined> {
  "use owned";
  return Vec.create<i32 | undefined>(alloc, 4);
}

function makeF32OptVec(alloc: Alloc): Vec<f32 | undefined> {
  "use owned";
  return Vec.create<f32 | undefined>(alloc, 4);
}

function makeVec(alloc: Alloc): Vec<f32> {
  "use owned";
  return Vec.filled<f32>(alloc, 1, 0);
}

function consumeVec(v: Vec<f32>): void {
  "use owned";
  void v.length;
}

export function badManagedRules(alloc: Alloc, buf: ArenaBuf<f32>): Vec<f32> {
  using a = makeArena(alloc);
  // E4001: Arena.alloc / Arena.view in managed
  const b1 = a.alloc<f32>(4, 0);
  const s1 = a.view(buf);
  const fAlloc = a.alloc;
  const { view } = a;
  void b1; void s1; void fAlloc; void view;

  // E4002: Vec<Option>.pop() in managed
  using ov = makeOptVec(alloc);
  using fv = makeF32OptVec(alloc);
  const p1 = ov.pop();
  const p2 = fv.pop();
  const { pop } = ov;
  void p1; void p2; void pop;

  // E3003: OwnedStruct partial move in managed
  using st = makeBox(alloc);
  const extracted = st.items;
  const { items } = st;
  const assignVal = (st.items = makeVec(alloc));
  const arrowLeak = () => st.items;
  consumeVec(st.items);
  void extracted; void items; void assignVal; void arrowLeak;
  return st.items;
}
`,
    );

    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(badRes.diagnostics.filter((d) => d.code === "E4001").length).toBe(4);
    expect(badRes.diagnostics.filter((d) => d.code === "E4002").length).toBe(3);
    expect(badRes.diagnostics.filter((d) => d.code === "E3003").length).toBe(6);
  });

  test("Decision 8 & 9 (strict/rt): ===/!== restriction (E4002), Vec<Option>.pop() (E4002), and elevated IR loop invariants", () => {
    const dir = makeTempDir("triad-dec89-strict-");
    const okFile = join(dir, "ok.ts");
    writeFileSync(
      okFile,
      `
import { Vec, invariant, type Alloc, type ArenaBuf, type Handle, type Result, type f32, type i32, type usize } from "@kw4r3n/triad-core";

type Pt = { readonly x: i32; readonly y: i32 };
type Ev = { readonly kind: "a"; readonly x: i32 } | { readonly kind: "b"; readonly y: f32 };

export function okEqAndLoops(
  alloc: Alloc,
  h1: Handle<i32>,
  h2: Handle<i32>,
  b1: ArenaBuf<f32>,
  b2: ArenaBuf<f32>,
  optVec: Vec<f32> | undefined,
  optPt: Pt | undefined,
  optRes: Result<i32, i32> | undefined,
  optEv: Ev | undefined,
): boolean {
  "use owned";
  // Allowed: Vec<i32 | undefined> without .pop()
  const ov = Vec.create<i32 | undefined>(alloc, 4);
  ov.push(1);
  ov.push(undefined);
  const v0 = ov.get(0);

  // Allowed: Handle/ArenaBuf equality + undefined checks on ANY Option
  const ok1 = h1 === h2 || b1 !== b2 || v0 === 1;
  const ok2 = optVec !== undefined && optPt === undefined && optRes === undefined && optEv !== undefined;

  // Elevated IR loop invariants on while, for, and do-while (including condPre)
  let i: usize = 0;
  while (i < 3) {
    invariant(i <= 3);
    i += 1;
  }
  for (let j: usize = 0; j < 2; j += 1) {
    invariant(j <= 2);
    i += j;
  }
  let k: i32 = 0;
  do {
    invariant(k >= 0);
    k += 1;
  } while (k < 2);

  let m: i32 = 0;
  do {
    invariant(m >= 0);
    m += 1;
  } while (Vec.filled<f32>(alloc, 1, 1).length > 0 && m < 2);

  return ok1 || ok2;
}
`,
    );
    const okRes = lowerFileToIr(okFile);
    expect(okRes.diagnostics).toEqual([]);
    const fn = okRes.ir!.fns[0]!;
    // Verify all 4 loops carry elevated `invariants` and NONE remain inside loop bodies!
    const loops = fn.body.filter(
      (s): s is Extract<IrStmt, { k: "while" | "doWhile" | "for" }> =>
        s.k === "while" || s.k === "doWhile" || s.k === "for",
    );
    expect(loops.length).toBe(4);
    for (const lp of loops) {
      expect(lp.invariants?.length).toBe(1);
    }
    const text = formatIrFn(fn);
    expect(text).toContain("invariant:\n      invariant((%13:i <= 3:usize))");
    expect(text).toContain("invariant:\n      invariant((%14:j <= 2:usize))");
    expect(text).toContain("invariant:\n      invariant((%15:k >= 0:i32))");
    expect(text).toContain("invariant:\n      invariant((%16:m >= 0:i32))");

    const badFile = join(dir, "bad.ts");
    writeFileSync(
      badFile,
      `
import { Vec, type Alloc, type Mut, type Ref, type Result, type f32, type i32 } from "@kw4r3n/triad-core";

type Pt = { readonly x: i32 };
type Ev = { readonly kind: "a"; readonly x: i32 } | { readonly kind: "b"; readonly y: f32 };

function genEq<T>(a: T, b: T): boolean {
  "use rt";
  return a === b;
}

function genPop<T>(v: Mut<Vec<T>>): T | undefined {
  "use owned";
  return v.pop();
}

export function badEqAndPop(
  alloc: Alloc,
  p1: Pt,
  p2: Pt,
  r1: Result<i32, i32>,
  r2: Result<i32, i32>,
  e1: Ev,
  e2: Ev,
  v1: Ref<Vec<f32>>,
  v2: Ref<Vec<f32>>,
  op1: Pt | undefined,
  op2: Pt | undefined,
): boolean {
  "use owned";
  const c1 = p1 === p2;
  const c2 = r1 !== r2;
  const c3 = e1 === e2;
  const c4 = v1 === v2;
  const c5 = op1 === op2;
  const c6 = genEq<Pt>(p1, p2);

  const ov = Vec.create<i32 | undefined>(alloc, 2);
  const fv = Vec.create<f32 | undefined>(alloc, 2);
  const x = ov.pop();
  const y = fv.pop();
  const z = genPop<i32 | undefined>(ov);
  void x; void y; void z;
  return c1 || c2 || c3 || c4 || c5 || c6;
}
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // 6 bad ===/!== (p1===p2, r1!==r2, e1===e2, v1===v2, op1===op2, genEq<Pt>)
    // + 3 bad Vec<Option>.pop (ov.pop, nv.pop, genPop<i32|undefined>)
    expect(badRes.diagnostics.filter((d) => d.code === "E4002").length).toBeGreaterThanOrEqual(9);
  });

  test("hardening: narrowed option/Result/taggedUnion IR lowering (no double-free or fieldGet), checked u64(-1n)/i64(U64_MAX), ternary/inferred Result join, strLit equality, switch Handle/opt-const, void OVER, option(taggedUnion), and OwnedStruct readonly pass-through", () => {
    const dir = makeTempDir("triad-2b0-harden-ir-");
    const okFile = join(dir, "harden-ok.ts");
    writeFileSync(
      okFile,
      `
import { OwnedStruct, Result, Vec, i8, i64, panic, u64, type Alloc, type f32, type i8 as I8, type i32, type usize } from "@kw4r3n/triad-core";

type Ev = { readonly kind: "a"; readonly x: i32 } | { readonly kind: "b"; readonly y: f32 };
const OPT_ONE: i32 | undefined = 1;
const OVER: I8 = i8(200);
const OPT_EV: Ev | undefined = { kind: "a", x: 5 };

export function okRecExtract(r: Result<Vec<f32>, i32>): Vec<f32> {
  "use owned";
  if (r.kind === "ok") {
    const okRec = r;
    return okRec.value;
  }
  panic("err");
}

export function optVecLen(opt: Vec<f32> | undefined): usize {
  "use owned";
  if (opt !== undefined) return opt.length;
  return 0;
}

export function optResExtract(r: Result<Vec<f32>, i32> | undefined): Vec<f32> | undefined {
  "use owned";
  if (r !== undefined && r.kind === "ok") {
    return r.value;
  }
  return undefined;
}

export function optTaggedAccess(ev: Ev | undefined): i32 {
  "use rt";
  const localOpt: Ev | undefined = { kind: "a", x: 1 };
  void localOpt;
  void OPT_EV;
  if (ev !== undefined && ev.kind === "a") {
    return ev.x;
  }
  return 0;
}

export function checkedBigIntCastsAndVoidConst(): i64 {
  "use rt";
  void OVER;
  const a = u64(-1n);
  const b = i64(18446744073709551615n);
  return b + i64(a);
}

export function ternaryAndInferredRes(flag: boolean): Result<i32, i32> {
  "use rt";
  const x = flag ? Result.ok<i32>(1) : Result.err<i32>(2);
  return x;
}

export function inferredResHelper(flag: boolean) {
  "use rt";
  if (flag) return Result.ok<i32>(1);
  return Result.err<i32>(2);
}

export function strLitEq(u: "a" | "b", optA: "a" | undefined, optB: "b" | undefined): boolean {
  "use rt";
  const s: "b" = "b";
  return (u === s) || (optA === optB);
}

const CONST_ONE: i32 = 1;

export function switchConstScalar(x: i32): i32 {
  "use rt";
  switch (x) {
    case CONST_ONE:
      return 1;
    default:
      return 0;
  }
}

export function ownedStructReadonlyPassThrough(alloc: Alloc): OwnedStruct<{ readonly x: i32; items: Vec<f32> }> {
  "use owned";
  const s: OwnedStruct<{ x: i32; items: Vec<f32> }> = OwnedStruct.create({
    x: 1,
    items: Vec.create<f32>(alloc, 2),
  });
  return OwnedStruct.create<{ readonly x: i32; items: Vec<f32> }>(s);
}
`,
    );

    const res = lowerFileToIr(okFile);
    expect(res.diagnostics).toEqual([]);
    expect(res.ir).toBeDefined();
    const byName = new Map(res.ir!.fns.map((f) => [f.name, f]));

    // 1. Narrowed okRec.value moves okRec without dropping it (no double-free).
    const okRecText = formatIrFn(byName.get("okRecExtract")!);
    expect(okRecText).toContain("return move(%1:okRec).value");
    expect(okRecText).not.toContain("[drop %1:okRec");

    // 2. Narrowed optVec.length lowers to containerProp (not fieldGet).
    const optVecFn = byName.get("optVecLen")!;
    const ifStmt = optVecFn.body[0]!;
    expect(ifStmt.k).toBe("if");
    if (ifStmt.k === "if" && ifStmt.then[0]?.k === "return") {
      expect(ifStmt.then[0].value?.k).toBe("containerProp");
    }

    // 3. Narrowed optRes uses isOk(unwrap(%0:r)) and unwrapOk(unwrap(move(%0:r))) without double-free.
    const optResText = formatIrFn(byName.get("optResExtract")!);
    expect(optResText).toContain("isOk(unwrap(%0:r))");
    expect(optResText).toContain("return some<Vec<f32> | undefined>(unwrapOk(unwrap(move(%0:r))))");
    expect(optResText).not.toContain("unwrapOk(unwrap(move(%0:r)))) [drop %0:r");

    // 4. Narrowed optTagged uses taggedKind and taggedFieldGet.
    const optTaggedText = formatIrFn(byName.get("optTaggedAccess")!);
    expect(optTaggedText).toContain("kind(unwrap(%0:ev))");
    expect(optTaggedText).toContain("unwrap(%0:ev)@a.x");

    // 5. u64(-1n), i64(U64_MAX), and `void OVER;` emit checked casts (T003).
    const bigText = formatIrFn(byName.get("checkedBigIntCastsAndVoidConst")!);
    expect(bigText).toContain("i8!(200:f64)");
    expect(bigText).toContain("u64!(-1n:i64)");
    expect(bigText).toContain("i64!(18446744073709551615n:u64)");

    // 6. Ternary and inferred return join Result<i32, never> + Result<never, i32> -> Result<i32, i32>.
    expect(formatIrFn(byName.get("ternaryAndInferredRes")!)).toContain("let %1:x : Result<i32, i32>");
    expect(formatIrFn(byName.get("inferredResHelper")!)).toContain("-> Result<i32, i32>");

    // 7. strLit var vs strLitUnion coerces to union, and strLit("a") === strLit("b") folds to false.
    const strText = formatIrFn(byName.get("strLitEq")!);
    expect(strText).toContain('(%0:u === "b")');
    expect(strText).toContain("((!isSome(%1:optA)) || false)");

    // 8. switch with discrete module const lowers directly without __sw_idx!
    const swText = formatIrFn(byName.get("switchConstScalar")!);
    expect(swText).not.toContain("__sw_idx");
    expect(swText).toContain("case 1:i32:");

    // 9. OwnedStruct.create pass-through with different readonly flags moves directly (no leaked __os slot).
    const osText = formatIrFn(byName.get("ownedStructReadonlyPassThrough")!);
    expect(osText).not.toContain("__os");
    expect(osText).toContain("return move(%1:s)");

    // 10. Handle<i32> === Handle<f32> emits E2003; option-const case & switch(Handle) emit E4002.
    const badSw = join(dir, "bad-sw.ts");
    writeFileSync(
      badSw,
      `
import type { Handle, f32, i32 } from "@kw4r3n/triad-core";
const OPT_ONE: i32 | undefined = 1;
export function badSwitch(h1: Handle<i32>, h2: Handle<f32>, x: i32): i32 {
  "use rt";
  if (h1 === h2) return 2;
  switch (x) {
    case OPT_ONE: return 1;
    default: break;
  }
  switch (h1) {
    case h2: return 1;
    default: return 0;
  }
}
`,
    );
    const badSwCodes = checkFile(badSw).diagnostics.map((d) => d.code);
    expect(badSwCodes).toEqual(expect.arrayContaining(["E2003", "E4002"]));
    expect(badSwCodes.filter((c) => c === "E4002").length).toBe(2);
  });

  test("hardening: managed bracket/param/nested/destruct-assign bypasses (E3003/E4001/E4002), Ref<MyRef> alias (E4002), type-alias CopyFn T013, literal-deferred managed generic inference, showVal getter safety, barrel re-exports, colliding generics, and symlinked paths", () => {
    // 1. showVal on opaque handles does not invoke enumerable getters and does not format as `{}`!
    let getterInvoked = false;
    const h1 = { [NATIVE_HANDLE_SYMBOL]: true, toString: () => "[Vec#1]" };
    const h2 = Object.defineProperty(
      { [NATIVE_HANDLE_SYMBOL]: true, toString: () => "[Vec#2]" },
      "boom",
      {
        enumerable: true,
        get() {
          getterInvoked = true;
          throw new Error("must not invoke");
        },
      },
    );
    const t = new Test();
    try {
      t.eq(h1, h2);
      expect.unreachable("expected TestFailure");
    } catch (e) {
      expect(e).toBeInstanceOf(TestFailure);
      expect(getterInvoked).toBe(false);
      expect((e as TestFailure).message).toContain("[Vec#1]");
      expect((e as TestFailure).message).toContain("[Vec#2]");
    }

    // 2. Managed bypasses + CopyFn type alias + firstOrRev(0, v) + Ref<MyRef>
    const dir = makeTempDir("triad-2b0-harden-mg-");
    const mgFile = join(dir, "managed.ts");
    writeFileSync(
      mgFile,
      `
import { Arena, OwnedStruct, Result, Vec, type Alloc, type Arena as ArenaT, type ArenaBuf, type Mut, type Ref, type Slice, type f32, type i32 } from "@kw4r3n/triad-core";

interface Box { count: i32; items: Vec<f32>; }
function makeBox(alloc: Alloc): OwnedStruct<Box> { "use owned"; return OwnedStruct.create<Box>({ count: 1, items: Vec.filled<f32>(alloc, 4, 1) }); }
function makeResBox(alloc: Alloc): Result<OwnedStruct<Box>, i32> { "use owned"; return Result.ok(makeBox(alloc)); }
function makeArena(alloc: Alloc): ArenaT { "use owned"; return Arena.create(alloc, 64); }
function makeOptVec(alloc: Alloc): Vec<i32 | undefined> { "use owned"; return Vec.create<i32 | undefined>(alloc, 4); }
function makeVec(alloc: Alloc): Vec<f32> { "use owned"; return Vec.filled<f32>(alloc, 6, 1); }
function firstOrRev<T>(fallback: T, xs: Ref<Slice<T>>): T { "use rt"; return xs.length === 0 ? fallback : xs.get(0); }

type CopyFn = (dst: Mut<Slice<f32>>, src: Ref<Slice<f32>>) => void;
type MyRef = Ref<Vec<f32>>;

export function badNestedRef(x: Ref<MyRef>): void { void x; }
export function badParamDestruct({ items }: OwnedStruct<Box>): Vec<f32> { return items; }
export function badArenaParam({ alloc }: ArenaT): unknown { return alloc; }
export function badOptVecParam({ pop }: Vec<i32 | undefined>): unknown { return pop; }

export function okOps(alloc: Alloc, copyFn: CopyFn): number {
  using v = makeVec(alloc);
  const head = firstOrRev(0, v);
  copyFn(v.borrowSlice(0, 3), v.borrowSlice(2, 5));
  const ops = {
    copy: (dst: Mut<Slice<f32>>, src: Ref<Slice<f32>>): void => {
      if (dst.length > 0 && src.length > 0) dst.set(0, src.get(0));
    },
  };
  ops.copy(v.borrowSlice(0, 3), v.borrowSlice(2, 5));
  const fnAlias = copyFn;
  fnAlias(v.borrowSlice(0, 3), v.borrowSlice(2, 5));
  using st = makeBox(alloc);
  st["items"] = makeVec(alloc);
  return head;
}

export function badOps(alloc: Alloc, buf: ArenaBuf<f32>): void {
  using st = makeBox(alloc);
  const a1 = st["items"];
  let a2 = makeVec(alloc);
  ({ items: a2 } = st);
  const r = makeResBox(alloc);
  if (r.kind === "ok") {
    const { value: { items: a3 } } = r;
    void a3;
  }
  using a = makeArena(alloc);
  const b1 = a["alloc"](4, 0);
  const s1 = a["view"](buf);
  using ov = makeOptVec(alloc);
  const p1 = ov["pop"]();
  void a1; void a2; void b1; void s1; void p1;
}
`,
    );

    const session = createTsSession();
    try {
      const checked = checkFilesWithStrict([mgFile], { session });
      const codes = checked.diagnostics.map((d) => d.code);
      expect(checked.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
      // Zero bogus E3004 on copyFn/ops.copy/fnAlias, zero bogus E3007 on `({ items: a2 } = st)`!
      expect(codes.filter((c) => c === "E3007")).toEqual([]);
      // Only 1 E3004 (on `type MyRef = Ref<Vec<f32>>` alias definition)!
      expect(codes.filter((c) => c === "E3004").length).toBe(1);
      // 4 E3003: badParamDestruct, st["items"], ({ items: a2 } = st), const { value: { items: a3 } } = r
      expect(codes.filter((c) => c === "E3003").length).toBe(4);
      // 3 E4001: badArenaParam, a["alloc"], a["view"]
      expect(codes.filter((c) => c === "E4001").length).toBe(3);
      // 3 E4002: Ref<MyRef>, badOptVecParam, ov["pop"]
      expect(codes.filter((c) => c === "E4002").length).toBe(3);

      const strict = checked.strictByFile.get(mgFile)!;
      // firstOrRev(0, v) must infer f32 (not f64!)
      expect([...strict.managedCallTargets.values()].map((c) => c.irName)).toContain("firstOrRev$f32");
      expect([...strict.managedCallTargets.values()].map((c) => c.irName)).not.toContain("firstOrRev$f64");
      // All 3 managed->managed T013 calls recorded (copyFn, ops.copy, fnAlias)!
      expect(strict.managedSliceGroups.size).toBe(3);

      // 3. Multi-file barrel re-exports, colliding generic names across files, and symlinked paths!
      const realDir = makeTempDir("triad-2b0-symlink-real-");
      const linkParent = makeTempDir("triad-2b0-symlink-link-");
      const linkDir = join(linkParent, "linked");
      symlinkSync(realDir, linkDir);

      const gA = join(realDir, "ga.ts");
      const gB = join(realDir, "gb.ts");
      const barrel = join(realDir, "barrel.ts");
      const main = join(realDir, "main.ts");
      writeFileSync(gA, `export function id<T>(x: T): T { "use rt"; return x; }\n`);
      writeFileSync(gB, `export function id<T>(x: T): T { "use rt"; return x; }\n`);
      writeFileSync(barrel, `export { id as idFromA } from "./ga.ts";\nexport { id as idFromB } from "./gb.ts";\n`);
      writeFileSync(
        main,
        `
import { i32 } from "@kw4r3n/triad-core";
import { idFromA, idFromB } from "./barrel.ts";
export function run(): number {
  return idFromA<i32>(i32(1)) + idFromB<i32>(i32(2));
}
`,
      );
      // Pass BOTH symlinked main and realpath files to verify canonical dedup & unique colliding generic names!
      const symRes = lowerProgramToIr([join(linkDir, "main.ts"), main, barrel, gA, gB], { session });
      expect(symRes.diagnostics).toEqual([]);
      expect(symRes.ir).toBeDefined();
      const fnNames = symRes.ir!.fns.map((f) => f.name);
      expect(fnNames.length).toBe(2);
      expect(new Set(fnNames).size).toBe(2);
      expect(symRes.ir!.fns.map((f) => f.file).sort()).toEqual([safeRealpath(gA), safeRealpath(gB)].sort());
    } finally {
      session.close();
    }
  });
});
