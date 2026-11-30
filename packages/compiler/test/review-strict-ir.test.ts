import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  cFnName,
  checkFile as rawCheckFile,
  checkFilesWithStrict,
  emitCCore,
  emitManagedJs,
  lowerFileToIr as rawLowerFileToIr,
  lowerProgramToIr,
  type IrModule,
} from "../src/index.ts";
import { mapIrExpr, mapIrStmts } from "../src/ir-walk.ts";
import { compileAndRunAsanC, useSharedTsSession } from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-review-strict-ir-");
const checkFile: typeof rawCheckFile = (file, opts) =>
  rawCheckFile(file, { session: getSession(), ...opts });
const lowerFileToIr: typeof rawLowerFileToIr = (file, opts) =>
  rawLowerFileToIr(file, { session: getSession(), ...opts });

function runAsanHarness(dir: string, name: string, ir: IrModule, mainBodyC: string): string {
  const harness = `
int main(void) {
  TriadCtx ctx;
  triad_ctx_init(&ctx);
${mainBodyC}
  printf("OK\\n");
  return 0;
}
`;
  return compileAndRunAsanC(dir, name, emitCCore(ir), harness).trim();
}

describe("Review regressions: strict-ir (H1-H5, M1-M7, L1-L4)", () => {
  test("H1: switch case expressions track moves in strict-ownership while rejecting non-const/fallthrough switch (E4002) and lowering constant i32()/grouped switch cleanly", () => {
    const dir = makeTempDir("triad-rev-h1-");
    const badFile = join(dir, "h1_bad.ts");
    writeFileSync(
      badFile,
      `
import { Vec, type Alloc, type i32 } from "@kw4r3n/triad-core";

function take(v: Vec<i32>): i32 {
  "use owned";
  return i32(v.length);
}

export function moveInCaseExpr(alloc: Alloc, x: i32): i32 {
  "use owned";
  const v = Vec.filled<i32>(alloc, 2, 1);
  switch (x) {
    case take(v):
      return i32(v.length); // E3001 + E4002
    case 99:
      return 0;
    default:
      return 1;
  }
}

export function moveInEarlierCaseExprUsedLater(alloc: Alloc, x: i32): i32 {
  "use owned";
  const v = Vec.filled<i32>(alloc, 2, 1);
  switch (x) {
    case take(v):
      return 1;
    case 5:
      return i32(v.length); // E3001
    default:
      return i32(v.length); // E3001
  }
}
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code === "E3001").length).toBe(3);
    expect(badRes.diagnostics.filter((d) => d.code === "E4002").length).toBe(2);

    // End-to-end ASan/LSan verification: valid constant switch with i32()/grouped empty case/terminating non-trailing default.
    const goodFile = join(dir, "h1_good.ts");
    writeFileSync(
      goodFile,
      `
import { Vec, i32, type Alloc, type i32 as I32 } from "@kw4r3n/triad-core";

function consume(v: Vec<I32>): I32 {
  "use owned";
  return i32(v.length);
}

const CASE_TEN: I32 = 10;

export function constSwitchOwned(alloc: Alloc, x: I32): I32 {
  "use owned";
  let v = Vec.create<I32>(alloc, 1);
  consume(v);
  switch (x) {
    case i32(1):
      v = Vec.filled<I32>(alloc, 3, 1);
      return i32(v.length);
    case 2:
    case CASE_TEN:
      v = Vec.filled<I32>(alloc, 5, 1);
      break;
    default:
      v = Vec.filled<I32>(alloc, 7, 2);
      return i32(v.length);
  }
  return i32(v.length);
}
`,
    );
    const { diagnostics, ir } = lowerFileToIr(goodFile);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();
    const fnName = cFnName(ir!.fns.find((f) => f.sourceName === "constSwitchOwned")!.name);
    const out = runAsanHarness(
      dir,
      "h1_asan",
      ir!,
      `
  assert(${fnName}(&ctx, 0u, 1) == 3 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${fnName}(&ctx, 0u, 2) == 5 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${fnName}(&ctx, 0u, 10) == 5 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${fnName}(&ctx, 0u, 99) == 7 && ctx.trap_code == 0 && ctx.live_allocs == 0);
`,
    );
    expect(out).toBe("OK");
  }, 30_000);

  test("H2 & H3: continue paths, loop conditions, and for-incrementors emit required drops and overwrite-drops under ASan/LSan", () => {
    const dir = makeTempDir("triad-rev-h2h3-");
    const file = join(dir, "loops.ts");
    writeFileSync(
      file,
      `
import { Vec, i32, type Alloc, type i32 as I32 } from "@kw4r3n/triad-core";

function consume(v: Vec<I32>): I32 {
  "use owned";
  return i32(v.length);
}

// H2: Owned var assigned only on a \`continue\` path (other branch returns/terminates).
export function continueWhile(alloc: Alloc, maxIters: I32): I32 {
  "use owned";
  let v = Vec.create<I32>(alloc, 1);
  consume(v);
  let i: I32 = 0;
  while (i < maxIters) {
    i += 1;
    if (i === 1) {
      v = Vec.filled<I32>(alloc, 3, 7);
      continue;
    }
    return i;
  }
  return i;
}

export function continueDoWhile(alloc: Alloc): I32 {
  "use owned";
  let v = Vec.create<I32>(alloc, 1);
  consume(v);
  let step: I32 = 0;
  do {
    if (step === 0) {
      step = 1;
      v = Vec.filled<I32>(alloc, 4, 2);
      continue;
    }
    return 99;
  } while (step < 1);
  return i32(v.length);
}

export function continueFor(alloc: Alloc): I32 {
  "use owned";
  let v = Vec.create<I32>(alloc, 1);
  consume(v);
  let res: I32 = 0;
  for (let i: I32 = 0; i < 2; i += 1) {
    if (i === 0) {
      v = Vec.filled<I32>(alloc, 5, 3);
      res = i32(v.length);
      continue;
    }
    if (i === 1) break;
    return 0;
  }
  return res;
}

// H3: Dead outer owned var assigned in loop condition or for-incrementor must overwrite-drop on iter 2+.
export function condWhileOverwrite(alloc: Alloc, n: I32): I32 {
  "use owned";
  let v = Vec.create<I32>(alloc, 1);
  consume(v);
  let i: I32 = 0;
  while ((v = Vec.filled<I32>(alloc, 4, 1)).length > 0 && i < n) {
    i += 1;
  }
  return i + i32(v.length);
}

export function condDoWhileOverwrite(alloc: Alloc, n: I32): I32 {
  "use owned";
  let v = Vec.create<I32>(alloc, 1);
  consume(v);
  let i: I32 = 0;
  do {
    i += 1;
  } while ((v = Vec.filled<I32>(alloc, 4, 1)).length > 0 && i < n);
  return i + i32(v.length);
}

export function forCondAndStepOverwrite(alloc: Alloc, n: I32): I32 {
  "use owned";
  let v1 = Vec.create<I32>(alloc, 1);
  let v2 = Vec.create<I32>(alloc, 1);
  consume(v1);
  consume(v2);
  let sum: I32 = 0;
  for (
    let i: I32 = 0;
    (v1 = Vec.filled<I32>(alloc, 2, 1)).length > 0 && i < n;
    i += i32((v2 = Vec.filled<I32>(alloc, 3, 1)).length) - 2
  ) {
    sum += i;
  }
  return sum + i32(v1.length);
}
`,
    );
    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();
    const fn = (name: string) => cFnName(ir!.fns.find((f) => f.sourceName === name)!.name);
    const out = runAsanHarness(
      dir,
      "h2h3_asan",
      ir!,
      `
  assert(${fn("continueWhile")}(&ctx, 0u, 1) == 1 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${fn("continueWhile")}(&ctx, 0u, 2) == 2 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${fn("continueDoWhile")}(&ctx, 0u) == 4 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${fn("continueFor")}(&ctx, 0u) == 5 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${fn("condWhileOverwrite")}(&ctx, 0u, 0) == 4 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${fn("condWhileOverwrite")}(&ctx, 0u, 3) == 7 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${fn("condDoWhileOverwrite")}(&ctx, 0u, 3) == 7 && ctx.trap_code == 0 && ctx.live_allocs == 0);
  assert(${fn("forCondAndStepOverwrite")}(&ctx, 0u, 3) == 5 && ctx.trap_code == 0 && ctx.live_allocs == 0);
`,
    );
    expect(out).toBe("OK");
  }, 30_000);

  test("H4: validateInstantiatedType rejects non-Copy fields in instantiated generic taggedUnion", () => {
    const dir = makeTempDir("triad-rev-h4-");
    const file = join(dir, "h4.ts");
    writeFileSync(
      file,
      `
import { Vec, i32, type Alloc, type i32 as I32 } from "@kw4r3n/triad-core";

type Boxed<T> = { readonly kind: "some"; readonly val: T } | { readonly kind: "none" };

function wrapNone<T>(_x: T): Boxed<T> {
  "use owned";
  return { kind: "none" };
}

export function badVecInUnion(alloc: Alloc): I32 {
  "use owned";
  const v = Vec.filled<I32>(alloc, 2, 5);
  const b = wrapNone(v);
  return b.kind === "none" ? 0 : 1;
}

export function okCopyInUnion(): I32 {
  "use owned";
  const b = wrapNone(i32(42));
  return b.kind === "none" ? 0 : 1;
}
`,
    );
    const res = checkFile(file);
    const e4002 = res.diagnostics.filter((d) => d.code === "E4002");
    expect(e4002.length).toBeGreaterThanOrEqual(1);
    expect(e4002.some((d) => d.message.includes("tagged union"))).toBe(true);
    // okCopyInUnion must not fail:
    const okFile = join(dir, "h4_ok.ts");
    writeFileSync(
      okFile,
      `
import { i32, type i32 as I32 } from "@kw4r3n/triad-core";
type Boxed<T> = { readonly kind: "some"; readonly val: T } | { readonly kind: "none" };
function wrapNone<T>(_x: T): Boxed<T> { "use owned"; return { kind: "none" }; }
export function okCopy(): I32 { "use owned"; const b = wrapNone(i32(42)); return b.kind === "none" ? 0 : 1; }
`,
    );
    expect(checkFile(okFile).diagnostics).toEqual([]);
  });

  test("H5: side-effecting ptrBorrow receiver evaluates once across assignment overwrite, compound assign, inc/dec, and multi-binding destructuring", () => {
    const dir = makeTempDir("triad-rev-h5-");
    const file = join(dir, "h5.ts");
    writeFileSync(
      file,
      `
import { OwnedStruct, Ptr, Vec, i32, type Alloc, type Mut, type i32 as I32 } from "@kw4r3n/triad-core";

interface Pair {
  x: I32;
  y: I32;
}

interface Boxed {
  count: I32;
  opt: I32 | undefined;
  items: Vec<I32>;
  sub: OwnedStruct<Pair>;
}

function nextPtr(log: Mut<Vec<I32>>, p: Ptr<OwnedStruct<Boxed>>): Ptr<OwnedStruct<Boxed>> {
  "use owned";
  "use unsafe";
  log.push(1);
  return p;
}

export function testPtrBorrowSingleEval(alloc: Alloc): I32 {
  "use owned";
  "use unsafe";
  const log = Vec.create<I32>(alloc, 8);
  const p = Ptr.box<OwnedStruct<Boxed>>(alloc, OwnedStruct.create<Boxed>({
    count: 10,
    opt: undefined,
    items: Vec.filled<I32>(alloc, 2, 1),
    sub: OwnedStruct.create<Pair>({ x: 3, y: 4 }),
  }));
  nextPtr(log, p).borrow().count += 5;
  nextPtr(log, p).borrow().count++;
  nextPtr(log, p).borrow().opt ??= 20;
  nextPtr(log, p).borrow().items = Vec.filled<I32>(alloc, 3, 2);
  const { x, y } = nextPtr(log, p).borrow().sub;
  const boxed = p.unbox();
  const res = boxed.count + (boxed.opt ?? 0) + x + y + i32(boxed.items.length) + i32(log.length) * 100;
  return res;
}
`,
    );
    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();
    const fnName = cFnName(ir!.fns.find((f) => f.sourceName === "testPtrBorrowSingleEval")!.name);
    // 5 statements -> log.length == 5 (NOT 10!), count = 16, opt = 20, x = 3, y = 4, items.length = 3 -> 546
    const out = runAsanHarness(
      dir,
      "h5_asan",
      ir!,
      `  assert(${fnName}(&ctx, 0u) == 546 && ctx.trap_code == 0 && ctx.live_allocs == 0);`,
    );
    expect(out).toBe("OK");
  }, 30_000);

  test("M1, M2, M7: Conditional/?? want guard, for-incrementor narrowing, and trailing empty case fallLive merge", () => {
    const dir = makeTempDir("triad-rev-m1m2m7-");
    const file = join(dir, "m1_m2_m7.ts");
    writeFileSync(
      file,
      `
import { Pool, Vec, i32, type Alloc, type Handle, type i32 as I32 } from "@kw4r3n/triad-core";

function takeVec(v: Vec<I32>): I32 {
  "use owned";
  return i32(v.length);
}

export function m1CoalesceAndCond(alloc: Alloc, flag: boolean, opt: I32 | undefined): I32 {
  "use owned";
  let a: I32 | undefined = opt;
  a ??= (flag ? i32(4) : undefined);
  const eq = opt === (flag ? i32(4) : undefined);
  const opt2: I32 | undefined = flag ? i32(7) : undefined;
  const eq2 = opt === (opt2 ?? undefined);
  const optVec: Vec<I32> | undefined = flag ? Vec.filled<I32>(alloc, 2, 1) : undefined;
  const n = takeVec(optVec ?? Vec.filled<I32>(alloc, 5, 2));
  return n + (a ?? 0) + (eq ? 10 : 0) + (eq2 ? 100 : 0);
}

export function callM1(alloc: Alloc, flag: boolean, hasOpt: boolean, optVal: I32): I32 {
  "use owned";
  const opt: I32 | undefined = hasOpt ? optVal : undefined;
  return m1CoalesceAndCond(alloc, flag, opt);
}

export function m2ForIncNarrow(alloc: Alloc): I32 {
  "use owned";
  const p = Pool.create<I32>(alloc, 4);
  void p.insert(10);
  void p.insert(20);
  let sum: I32 = 0;
  for (let cur: Handle<I32> | undefined = p.firstHandle(); cur !== undefined; cur = p.nextHandle(cur)) {
    sum += p.get(cur);
  }
  let opt: I32 | undefined = 3;
  for (; opt !== undefined; opt = opt > 1 ? opt - 1 : undefined) {
    sum += opt;
  }
  return sum;
}

export function m7SwitchTrailingEmpty(alloc: Alloc, x: I32): I32 {
  "use owned";
  let v = Vec.create<I32>(alloc, 1);
  takeVec(v);
  switch (x) {
    default:
      v = Vec.filled<I32>(alloc, 6, 3);
      break;
    case 1:
  }
  return 1;
}
`,
    );
    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();
    const fn = (name: string) => cFnName(ir!.fns.find((f) => f.sourceName === name)!.name);
    const out = runAsanHarness(
      dir,
      "m1m2m7_asan",
      ir!,
      `
  assert(${fn("callM1")}(&ctx, 0u, true, false, 0) == 2 + 4 + 0 + 0 && ctx.live_allocs == 0);
  assert(${fn("callM1")}(&ctx, 0u, false, true, 9) == 5 + 9 + 0 + 0 && ctx.live_allocs == 0);
  assert(${fn("m2ForIncNarrow")}(&ctx, 0u) == 36 && ctx.live_allocs == 0);
  assert(${fn("m7SwitchTrailingEmpty")}(&ctx, 0u, 0) == 1 && ctx.live_allocs == 0);
  assert(${fn("m7SwitchTrailingEmpty")}(&ctx, 0u, 1) == 1 && ctx.live_allocs == 0);
`,
    );
    expect(out).toBe("OK");

    // M2 negative: mutating `opt` in loop body clears narrowing for incrementor
    const m2Bad = join(dir, "m2_bad.ts");
    writeFileSync(
      m2Bad,
      `
import type { i32 } from "@kw4r3n/triad-core";
export function badInc(): void {
  "use rt";
  let opt: i32 | undefined = 3;
  for (; opt !== undefined; opt = opt > 1 ? opt - 1 : undefined) {
    opt = undefined;
  }
}
`,
    );
    expect(checkFile(m2Bad).diagnostics.some((d) => d.code === "E2003")).toBe(true);
  }, 30_000);

  test("M3, M4, M5: unannotated Vec/Pool/Ring/Ptr.null, inferred/mono Alloc/Ffi returns, and interface extending OwnedStruct alias", () => {
    const dir = makeTempDir("triad-rev-m3m4m5-");
    const m3File = join(dir, "m3.ts");
    writeFileSync(
      m3File,
      `
import { Pool, Ptr, Ring, Vec, type Alloc } from "@kw4r3n/triad-core";
export function badUnannotated(alloc: Alloc): void {
  "use owned";
  "use unsafe";
  const v = Vec.create(alloc, 4);
  const p = Pool.create(alloc, 4);
  const r = Ring.create(alloc, 4);
  const np = Ptr.null();
  void v;
  void p;
  void r;
  void np;
}
`,
    );
    const m3Diags = checkFile(m3File).diagnostics;
    expect(m3Diags.filter((d) => d.code === "E4002").length).toBe(3);
    expect(m3Diags.filter((d) => d.code === "E4007").length).toBe(1);

    const m4File = join(dir, "m4.ts");
    writeFileSync(
      m4File,
      `
import type { Alloc, Ffi } from "@kw4r3n/triad-core";
function inferAlloc(a: Alloc) {
  "use owned";
  return a;
}
function inferFfi(f: Ffi) {
  "use owned";
  return f;
}
function id<T>(x: T): T {
  "use owned";
  return x;
}
export function caller(a: Alloc, f: Ffi): void {
  "use owned";
  void inferAlloc(a);
  void inferFfi(f);
  void id(a);
  void id(f);
}
`,
    );
    const m4Diags = checkFile(m4File).diagnostics.filter((d) => d.code === "E4002");
    expect(m4Diags.length).toBeGreaterThanOrEqual(4);

    const m5File = join(dir, "m5.ts");
    writeFileSync(
      m5File,
      `
import type { OwnedStruct, Vec, i32 } from "@kw4r3n/triad-core";
type Box = OwnedStruct<{ items: Vec<i32> }>;
interface Bad extends Box {
  readonly tag: i32;
}
export function useBad(x: Bad): i32 {
  "use owned";
  return x.tag;
}
`,
    );
    const m5Diags = checkFile(m5File).diagnostics;
    expect(m5Diags.some((d) => d.code === "E4002" && d.message.includes("OwnedStruct"))).toBe(true);
  });

  test("M6: namespace-imported strict functions named get/pop/alloc/view/mark/rewind do not trigger false E4003 when called", () => {
    const dir = makeTempDir("triad-rev-m6-");
    const libFile = join(dir, "lib.ts");
    writeFileSync(
      libFile,
      `
import { i32, type i32 as I32 } from "@kw4r3n/triad-core";
export function get<T>(x: T): T { "use rt"; return x; }
export function pop(): I32 { "use rt"; return i32(1); }
export function alloc(): I32 { "use rt"; return i32(2); }
export function view(): I32 { "use rt"; return i32(3); }
export function mark(): I32 { "use rt"; return i32(4); }
export function rewind(): I32 { "use rt"; return i32(5); }
`,
    );
    const goodMain = join(dir, "main_ok.ts");
    writeFileSync(
      goodMain,
      `
import { i32 } from "@kw4r3n/triad-core";
import * as lib from "./lib.ts";
export function run(): number {
  return lib.get(i32(10)) + lib.pop() + lib.alloc() + lib.view() + lib.mark() + lib.rewind();
}
`,
    );
    expect(checkFile(goodMain).diagnostics).toEqual([]);

    const badMain = join(dir, "main_bad.ts");
    writeFileSync(
      badMain,
      `
import * as lib from "./lib.ts";
export function badRef(): unknown {
  return lib.get;
}
`,
    );
    expect(checkFile(badMain).diagnostics.some((d) => d.code === "E4003")).toBe(true);
  });

  test("L1-L4: ptrSlice arg snapshotting, cross-file module const usePos, Pass 1 contextual generic inference, and managedStrictFnRefs discovery", () => {
    const dir = makeTempDir("triad-rev-l1l4-");
    const constMod = join(dir, "consts.ts");
    writeFileSync(
      constMod,
      `
import { i32, u64, type i32 as I32, type u64 as U64 } from "@kw4r3n/triad-core";
export const BIG_U64: U64 = u64(1000n);
export const BASE_I32: I32 = i32(7);
export function strictRefTarget(x: I32): I32 {
  "use rt";
  return x + 1;
}
`,
    );
    const mainFile = join(dir, "main.ts");
    writeFileSync(
      mainFile,
      `
import { OwnedStruct, Ptr, i32, u64, type Alloc, type Mut, type Ref, type Slice, type i32 as I32, type u64 as U64 } from "@kw4r3n/triad-core";
import { BASE_I32, BIG_U64, strictRefTarget } from "./consts.ts";

interface PtrBox {
  p: Ptr<I32>;
}

function resetP(box: Mut<OwnedStruct<PtrBox>>, next: Ptr<I32>): I32 {
  "use owned";
  "use unsafe";
  box.p = next;
  return 1;
}

function takeSliceAndFlag(s: Ref<Slice<I32>>, flag: I32): I32 {
  "use owned";
  return s.get(0) + flag;
}

function pairOpt<T>(_a: T, b: T | undefined): I32 {
  "use owned";
  return b === undefined ? 0 : 1;
}

export function testL1L2L3(alloc: Alloc, flag: boolean): U64 {
  "use owned";
  "use unsafe";
  const p1 = Ptr.box<I32>(alloc, i32(41));
  const p2 = Ptr.box<I32>(alloc, i32(99));
  const box = OwnedStruct.create<PtrBox>({ p: p1 });
  // L1: p1.slice(1) must snapshot before resetP(box, p2) overwrites box.p!
  const v = takeSliceAndFlag(box.p.slice(1), resetP(box, p2));
  void p1.unbox();
  void p2.unbox();
  // L3: Pass 1 contextual check for literal \`2\` against \`i32 | undefined\` once T=i32 is bound from arg 0
  const o = pairOpt(i32(1), flag ? 2 : undefined);
  // L2: cross-file module consts
  return BIG_U64 + u64(BASE_I32 + v + o);
}

export function passFnRef(): unknown {
  return strictRefTarget;
}
`,
    );
    const { diagnostics, ir } = lowerProgramToIr([mainFile]);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();
    // L4: strictRefTarget was only referenced by value in managed code, not called directly, yet must be discovered & lowered.
    const refTargetIr = ir!.fns.find((f) => f.sourceName === "strictRefTarget");
    expect(refTargetIr).toBeDefined();
    expect(refTargetIr!.externallyCallable).toBe(true);

    const testFn = cFnName(ir!.fns.find((f) => f.sourceName === "testL1L2L3")!.name);
    const out = runAsanHarness(
      dir,
      "l1l3_asan",
      ir!,
      `  assert(${testFn}(&ctx, 0u, true) == (uint64_t)(1000 + 7 + 42 + 1) && ctx.trap_code == 0 && ctx.live_allocs == 0);`,
    );
    expect(out).toBe("OK");
  }, 30_000);

  test("Round 2: break/continue branches clear outer narrowing at switch exit and for incrementor without losing intra-block narrowing", () => {
    const dir = makeTempDir("triad-r2-narrow-");
    const file = join(dir, "narrow_jump.ts");
    writeFileSync(
      file,
      `
import { i32, type i32 as I32 } from "@kw4r3n/triad-core";

function useI32(v: I32): I32 {
  "use rt";
  return v;
}

export function forContinueMut(flag: boolean): I32 {
  "use rt";
  let x: I32 | undefined = i32(5);
  let bodyVal: I32 = i32(0);
  let incVal: I32 = i32(0);
  for (; x !== undefined; x = (incVal = x ?? i32(99)) >= i32(-1) ? undefined : undefined) {
    if (flag) {
      x = undefined;
      continue;
    }
    bodyVal = useI32(x); // intra-body still narrowed to i32
  }
  return bodyVal + incVal;
}

export function switchBreakMut(k: I32, flag: boolean): I32 {
  "use rt";
  let x: I32 | undefined = i32(10);
  if (x === undefined) return i32(-1);
  let bodySum: I32 = i32(0);
  switch (k) {
    case i32(1):
      if (flag) {
        x = undefined;
        break;
      }
      bodySum = useI32(x); // intra-case still narrowed to i32
      break;
    default:
      break;
  }
  return (x ?? i32(77)) + bodySum;
}

export function returnBranchKeepsIncNarrow(flag: boolean): I32 {
  "use rt";
  let x: I32 | undefined = i32(3);
  let out: I32 = i32(0);
  for (; x !== undefined; x = (out = x + i32(1)) >= i32(0) ? undefined : undefined) {
    if (flag) {
      x = undefined;
      return i32(42);
    }
  }
  return out;
}
`,
    );

    const { diagnostics, ir } = lowerProgramToIr([file]);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();

    const fCont = cFnName(ir!.fns.find((f) => f.sourceName === "forContinueMut")!.name);
    const fSw = cFnName(ir!.fns.find((f) => f.sourceName === "switchBreakMut")!.name);
    const fRet = cFnName(ir!.fns.find((f) => f.sourceName === "returnBranchKeepsIncNarrow")!.name);
    const out = runAsanHarness(
      dir,
      "r2_narrow_asan",
      ir!,
      `  assert(${fCont}(&ctx, true) == 99 && ctx.trap_code == 0);
  assert(${fCont}(&ctx, false) == 10 && ctx.trap_code == 0);
  assert(${fSw}(&ctx, 1, true) == 77 && ctx.trap_code == 0);
  assert(${fSw}(&ctx, 1, false) == 10 + 10 && ctx.trap_code == 0);
  assert(${fRet}(&ctx, true) == 42 && ctx.trap_code == 0);
  assert(${fRet}(&ctx, false) == 4 && ctx.trap_code == 0);`,
    );
    expect(out).toBe("OK");
  }, 30_000);

  test("Tier 1 #1: OwnedStruct structural width subtyping emits E4002 (incl. Ref/Mut/Result/Option/nested Mut) without breaking single-variant taggedUnion promotion", () => {
    const dir = makeTempDir("triad-t1-os-width-");
    const badFile = join(dir, "owned_width_bad.ts");
    writeFileSync(
      badFile,
      `
import { OwnedStruct, Result, Vec, i32, type Alloc, type Mut, type OwnedStruct as OS, type Ref, type i32 as I32 } from "@kw4r3n/triad-core";

type Wide = OS<{ x: I32; v: Vec<I32> }>;
type Narrow = OS<{ x: I32 }>;
type NestedWide = OS<{ inner: Wide }>;
type NestedNarrow = OS<{ inner: Narrow }>;

function takeVal(s: Narrow): I32 { "use owned"; return s.x; }
function takeRef(s: Ref<Narrow>): I32 { "use owned"; return s.x; }
function takeMut(s: Mut<Narrow>): I32 { "use owned"; return s.x; }
function takeOpt(s: Narrow | undefined): I32 { "use owned"; return s !== undefined ? s.x : 0; }
function takeMutNested(s: Mut<NestedNarrow>): I32 { "use owned"; return s.inner.x; }

export function badDirectAssign(alloc: Alloc): I32 {
  "use owned";
  const w: Wide = OwnedStruct.create({ x: 1, v: Vec.create<I32>(alloc, 1) });
  const n: Narrow = w;
  return n.x;
}

export function badDirectCall(alloc: Alloc): I32 {
  "use owned";
  const w: Wide = OwnedStruct.create({ x: 2, v: Vec.create<I32>(alloc, 1) });
  return takeVal(w);
}

export function badRefCall(alloc: Alloc): I32 {
  "use owned";
  const w: Wide = OwnedStruct.create({ x: 3, v: Vec.create<I32>(alloc, 1) });
  return takeRef(w);
}

export function badMutCall(alloc: Alloc): I32 {
  "use owned";
  const w: Wide = OwnedStruct.create({ x: 4, v: Vec.create<I32>(alloc, 1) });
  return takeMut(w);
}

export function badOptDirect(alloc: Alloc): I32 {
  "use owned";
  const w: Wide = OwnedStruct.create({ x: 5, v: Vec.create<I32>(alloc, 1) });
  return takeOpt(w);
}

export function badOptWrap(opt: Wide | undefined): I32 {
  "use owned";
  const n: Narrow | undefined = opt;
  return n !== undefined ? n.x : 0;
}

export function badResultOk(alloc: Alloc): Result<Narrow, I32> {
  "use owned";
  const w: Wide = OwnedStruct.create({ x: 6, v: Vec.create<I32>(alloc, 1) });
  const r = Result.ok<Wide>(w);
  return r;
}

export function badResultBranch(r: Result<Wide, I32>): Result<Narrow, I32> {
  "use owned";
  if (r.kind === "ok") return r;
  return Result.err(i32(1));
}

export function badMutNested(alloc: Alloc): I32 {
  "use owned";
  const nw: NestedWide = OwnedStruct.create({ inner: OwnedStruct.create({ x: 7, v: Vec.create<I32>(alloc, 1) }) });
  return takeMutNested(nw);
}
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(badRes.diagnostics.filter((d) => d.code === "E2005")).toEqual([]);
    expect(badRes.diagnostics.filter((d) => d.code === "E4002")).toHaveLength(9);

    const okFile = join(dir, "plain_promote_ok.ts");
    writeFileSync(
      okFile,
      `
import { type i32 as I32 } from "@kw4r3n/triad-core";

type Ev =
  | { readonly kind: "a"; readonly x: I32 }
  | { readonly kind: "b"; readonly y: I32 };

function takeEv(ev: Ev): I32 {
  "use rt";
  return ev.kind === "a" ? ev.x : ev.y;
}

export function okPromote(): I32 {
  "use rt";
  const single: { readonly kind: "a"; readonly x: I32 } = { kind: "a", x: 10 };
  return takeEv(single);
}
`,
    );
    expect(checkFile(okFile).diagnostics).toEqual([]);
  });

  test("Tier 1 #2: coerceExpr strips excess fields when narrowing record or taggedUnion while preserving side effects under ASan", () => {
    const dir = makeTempDir("triad-t1-coerce-rec-");
    const file = join(dir, "coerce_rec.ts");
    writeFileSync(
      file,
      `
import { i32, type i32 as I32 } from "@kw4r3n/triad-core";

type SmallRec = { readonly a: I32 };
type WideRec = { readonly a: I32; readonly extra: I32 };
type Ev =
  | { readonly kind: "a"; readonly x: I32 }
  | { readonly kind: "b"; readonly y: I32 };
type WideEvA = { readonly kind: "a"; readonly x: I32; readonly extra: I32 };
type WideEvB = { readonly kind: "b"; readonly y: I32; readonly extra: I32 };

function takeSmall(r: SmallRec): I32 {
  "use rt";
  return r.a;
}

function takeEv(ev: Ev): I32 {
  "use rt";
  switch (ev.kind) {
    case "a":
      return ev.x;
    case "b":
      return ev.y;
  }
}

function bump(v: I32): I32 {
  "use rt";
  return v + i32(1);
}

export function testCoerceWideRecord(): I32 {
  "use rt";
  const rWide: WideRec = { a: 20, extra: 99 };
  const r: SmallRec = rWide;
  const evWide: WideEvA = { kind: "a", x: 30, extra: bump(4) };
  const ev: Ev = evWide;
  let side: I32 = 1;
  const ordWide: WideRec = { a: side, extra: (side = 50) };
  const ord: SmallRec = ordWide;
  const k: "a" = "a";
  const evVarKindWide: WideEvA = { kind: k, x: 40, extra: 7 };
  const evVarKind: Ev = evVarKindWide;
  const wideVar: WideEvB = { kind: "b", y: i32(5), extra: i32(9) };
  const directLit: Ev = { kind: k, x: i32(10) };
  return takeSmall(r) + takeEv(ev) + ord.a + side + takeEv(evVarKind) + takeEv(wideVar) + takeEv(directLit);
}
`,
    );
    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();
    const fnName = cFnName(ir!.fns.find((f) => f.sourceName === "testCoerceWideRecord")!.name);
    // 20 + 30 + 1 + 50 + 40 + 5 + 10 = 156
    const out = runAsanHarness(dir, "t1_coerce_asan", ir!, `  assert(${fnName}(&ctx) == 156 && ctx.trap_code == 0);`);
    expect(out).toBe("OK");
  }, 30_000);

  test("Tier 1 #3: unannotated strict/rt functions record VOID_T on empty 'return;' and reject inconsistent value returns with E4002", () => {
    const dir = makeTempDir("triad-t1-empty-ret-");
    const badFile = join(dir, "empty_ret_bad.ts");
    writeFileSync(
      badFile,
      `
import { i32 } from "@kw4r3n/triad-core";

export function emptyThenVal(flag: boolean) {
  "use rt";
  if (flag) return;
  return i32(1);
}

export function valThenEmpty(flag: boolean) {
  "use rt";
  if (flag) return i32(2);
  return;
}

export function emptyThenUndefined(flag: boolean) {
  "use rt";
  if (flag) return;
  return undefined;
}
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(badRes.diagnostics.filter((d) => d.code === "E4002")).toHaveLength(3);

    const okFile = join(dir, "empty_ret_ok.ts");
    writeFileSync(
      okFile,
      `
import { Vec, i32, type Alloc, type i32 as I32 } from "@kw4r3n/triad-core";

export function onlyEmpty(flag: boolean) {
  "use rt";
  if (flag) return;
  return;
}

export function voidExprAndEmpty(alloc: Alloc, flag: boolean) {
  "use owned";
  const v = Vec.create<I32>(alloc, 2);
  if (flag) return v.push(i32(7));
  return;
}
`,
    );
    const { diagnostics, ir } = lowerFileToIr(okFile);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();
    const f1 = cFnName(ir!.fns.find((f) => f.sourceName === "onlyEmpty")!.name);
    const f2 = cFnName(ir!.fns.find((f) => f.sourceName === "voidExprAndEmpty")!.name);
    const out = runAsanHarness(
      dir,
      "t1_empty_ret_asan",
      ir!,
      `  ${f1}(&ctx, true); ${f1}(&ctx, false);
  ${f2}(&ctx, 0u, true); ${f2}(&ctx, 0u, false);
  assert(ctx.trap_code == 0 && ctx.live_allocs == 0);`,
    );
    expect(out).toBe("OK");
  }, 30_000);

  test("unannotated strict/rt functions with implicit fallthrough emit E4002, while exhaustive switch/if-else pass", () => {
    const dir = makeTempDir("triad-fallthrough-ret-");
    const badFile = join(dir, "fallthrough_bad.ts");
    writeFileSync(
      badFile,
      `
import { Vec, i32, type Alloc, type i32 as I32 } from "@kw4r3n/triad-core";

export function fallthroughScalar(c: boolean) {
  "use rt";
  if (c) return i32(42);
}

export function fallthroughVec(alloc: Alloc, c: boolean) {
  "use owned";
  if (c) return Vec.create<I32>(alloc, 4);
}

export function fallthroughSwitchNoDefault(x: I32) {
  "use rt";
  switch (x) {
    case i32(0):
      return i32(1);
  }
}

export function fallthroughSwitchDefaultBreak(x: I32) {
  "use rt";
  switch (x) {
    case i32(0):
      return i32(1);
    default:
      break;
  }
}

export function fallthroughSwitchCondBreak(x: I32, c: boolean) {
  "use rt";
  switch (x) {
    case i32(0):
      if (c) break;
      return i32(1);
    default:
      return i32(2);
  }
}
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(badRes.diagnostics.filter((d) => d.code === "E4002")).toHaveLength(5);

    const okFile = join(dir, "fallthrough_ok.ts");
    writeFileSync(
      okFile,
      `
import { i32, panic, type i32 as I32 } from "@kw4r3n/triad-core";

export function exhaustiveSwitch(x: I32) {
  "use rt";
  switch (x) {
    case i32(0):
    case i32(1):
      return i32(10);
    default:
      return i32(20);
  }
}

export function exhaustiveIfElse(c: boolean) {
  "use rt";
  if (c) return i32(1);
  else return i32(2);
}

export function ifReturnElsePanic(c: boolean) {
  "use rt";
  if (c) return i32(1);
  else panic("unreachable");
}

export function voidImplicitFallthrough(c: boolean) {
  "use rt";
  if (c) return;
}
`,
    );
    const okRes = checkFile(okFile);
    expect(okRes.diagnostics).toEqual([]);
  });

  test("Tier 1 #4: managed namespace bracket calls ns['strictFn'](...) register managedCallTargets (mono & generic) without false E4003", () => {
    const dir = makeTempDir("triad-t1-ns-bracket-");
    const libFile = join(dir, "lib.ts");
    writeFileSync(
      libFile,
      `
import { type i32 } from "@kw4r3n/triad-core";

export function addOne(x: i32): i32 {
  "use rt";
  return x + 1;
}

export function idStrict<T>(x: T): T {
  "use rt";
  return x;
}

export function unsafeRt(): void {
  "use rt";
  "use unsafe";
}
`,
    );
    const mainOk = join(dir, "main_ok.ts");
    writeFileSync(
      mainOk,
      `
import { i32 } from "@kw4r3n/triad-core";
import * as lib from "./lib.ts";

export function run(): number {
  return lib["addOne"](i32(4)) + lib["idStrict"](i32(10)) + lib["idStrict"]<i32>(i32(20));
}
`,
    );
    const session = getSession();
    const checked = checkFilesWithStrict([mainOk], { session });
    expect(checked.diagnostics).toEqual([]);
    const strict = checked.strictByFile.get(mainOk)!;
    expect(strict.managedCallTargets.size).toBe(3);
    expect([...strict.managedCallTargets.values()].map((t) => t.irName)).toEqual([
      "addOne",
      "idStrict$i32",
      "idStrict$i32",
    ]);
    expect(strict.managedStrictFnRefs.size).toBe(0);

    const lowered = lowerProgramToIr([mainOk], { session });
    expect(lowered.diagnostics).toEqual([]);
    expect(lowered.ir).toBeDefined();
    const emitted = emitManagedJs(checked.hostsByFile.get(mainOk)!, mainOk, {
      native: {
        specifier: "./__triad_native.mjs",
        ir: lowered.ir!,
        strict,
      },
    });
    expect(emitted.code).toContain("idStrict$i32");

    const mainBad = join(dir, "main_bad.ts");
    writeFileSync(
      mainBad,
      `
import * as lib from "./lib.ts";

export function badBracketRef(): unknown {
  lib["unsafeRt"]();
  return lib["idStrict"];
}
`,
    );
    const badRes = checkFile(mainBad);
    expect(badRes.diagnostics.some((d) => d.code === "E4001")).toBe(true);
    expect(badRes.diagnostics.some((d) => d.code === "E4003")).toBe(true);
  });

  test("Tier 2: collectBranchPlaces removal, blanket core/container bracket & destructuring rejection, RingPair/OwnedStruct preservation, unified module consts, and switch subset rules", () => {
    const dir = makeTempDir("triad-tier2-");
    const libFile = join(dir, "lib.ts");
    writeFileSync(
      libFile,
      `
import { i32, type Alloc } from "@kw4r3n/triad-core";
export const CROSS_CAST: i32 = i32(7);
export function addOne(x: i32): i32 {
  "use rt";
  return x + 1;
}
`,
    );
    const badFile = join(dir, "tier2_bad.ts");
    writeFileSync(
      badFile,
      `
import * as core from "@kw4r3n/triad-core";
import { OwnedStruct, Ring, Vec, i32, type Alloc, type Capability, type Mut, type Ref, type RingPair, type Slice, type i32 as I32 } from "@kw4r3n/triad-core";
import * as lib from "./lib.ts";

interface CustomCap extends Capability { ping(): void; }
declare function getCap(): CustomCap;
function makeRing(alloc: Alloc): RingPair<I32> {
  "use owned";
  return Ring.create<I32>(alloc, 4);
}

export function badManagedBracketAndDestruct(alloc: Alloc, v: Ref<Vec<I32>>, s: Ref<Slice<I32>>, k: "f32" | "i32", kv: "push" | "pop"): unknown {
  const c1 = core["f32"];
  const c2 = core[k];
  const { f32: fAlias } = core;
  const { [k]: cDyn } = core;
  const v1 = v["push"];
  const v2 = v[kv];
  const s1 = s["length"];
  const { push } = v;
  let len = 0;
  ({ length: len } = s);
  const okCoreCall = core["f32"](1);
  const okNsCall = lib["addOne"](i32(2));
  void alloc;
  return [c1, c2, fAlias, cDyn, v1, v2, s1, push, len, okCoreCall, okNsCall];
}

export function okRingAndOwnedStructDestruct(alloc: Alloc, st: Ref<OwnedStruct<{ readonly x: I32; readonly y: I32 }>>): I32 {
  using pair = makeRing(alloc);
  const { tx, rx } = pair;
  tx.dispose();
  rx.dispose();
  const { x, y } = st;
  return i32(x + y);
}

export function badRtCapNoDoubleDiag(c: CustomCap, xs: readonly CustomCap[], fn: () => CustomCap): void {
  "use rt";
  void getCap();
  void c;
  void xs;
  void fn;
}

export function badCollectBranchPlacesNoSecondary(flag: boolean, m1: Mut<Vec<I32>>, m2: Mut<Vec<I32>>): void {
  "use owned";
  (flag ? m1 : m2).copyFrom(m1);
}
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // 9 blanket E4001s (c1, c2, fAlias, cDyn, v1, v2, s1, { push }, { length: len }); okCoreCall + okNsCall + RingPair/OwnedStruct destructuring cleanly pass!
    expect(badRes.diagnostics.filter((d) => d.code === "E4001").length).toBe(9);
    // badRtCapNoDoubleDiag gets E4006 without spurious E4001/E4002/E4003 from strict checker.
    expect(badRes.diagnostics.filter((d) => d.code === "E4006").length).toBeGreaterThanOrEqual(2);
    expect(badRes.diagnostics.filter((d) => d.code === "E4002" || d.code === "E4003")).toEqual([]);
    expect(badRes.diagnostics.filter((d) => d.code === "E3002" || d.code === "E3003")).toEqual([]);
    // collectBranchPlaces removal: only E3008 emitted, zero secondary E3005/E3006.
    expect(badRes.diagnostics.filter((d) => d.code === "E3008").length).toBe(1);
    expect(badRes.diagnostics.filter((d) => d.code === "E3005" || d.code === "E3006")).toEqual([]);

    const goodFile = join(dir, "tier2_good.ts");
    writeFileSync(
      goodFile,
      `
import { i32, type i32 as I32 } from "@kw4r3n/triad-core";
import { CROSS_CAST } from "./lib.ts";

type EvA = { readonly kind: "a"; readonly v: I32 };
type EvB = { readonly kind: "b"; readonly v: I32 };
type EvC = { readonly kind: "c"; readonly w: I32 };
type EvAB = EvA | EvB;
type Ev = EvAB | EvC;

const OPT_REC: { readonly opt: I32 | undefined } = { opt: 9 };

export function tier2LowerOk(x: I32, a: I32 | undefined, c: I32 | undefined, sub: EvAB): I32 {
  "use rt";
  const widened: Ev = sub;
  const optMatch: I32 = a === c ? 1 : 0;
  let sw: I32 = 0;
  switch (x) {
    case i32(-1):
    case CROSS_CAST:
      sw = 10;
      break;
    default:
      sw = 20;
      break;
  }
  return widened.kind === "a" ? sw + optMatch + (OPT_REC.opt ?? 0) : sw + optMatch;
}
`,
    );
    const { diagnostics, ir } = lowerProgramToIr([goodFile]);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();
  });

  test("Tier 3a: IrFn.leadingContractEnd metadata and mapIrExpr/mapIrStmts path traversal & reference identity", () => {
    const dir = makeTempDir("triad-tier3a-");
    const file = join(dir, "contract_walk.ts");
    writeFileSync(
      file,
      `
import { divTrunc, ensures, invariant, requires, type i32 } from "@kw4r3n/triad-core";

function guardPositive(x: i32): boolean {
  "use rt";
  return x > 0;
}

export function withLeading(x: i32, y: i32): i32 {
  "use rt";
  requires(x > 0 && guardPositive(x));
  requires(y !== 0);
  ensures((r: i32) => r >= 0);
  let acc: i32 = divTrunc(x, y);
  while (acc > 0) {
    invariant(acc >= 0);
    acc -= 1;
  }
  return acc;
}

export function withoutLeading(x: i32, y: i32): i32 {
  "use rt";
  const z: i32 = x + 1;
  return divTrunc(z, y);
}
`,
    );
    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    const fWith = ir!.fns.find((f) => f.sourceName === "withLeading")!;
    const fWithout = ir!.fns.find((f) => f.sourceName === "withoutLeading")!;

    expect(fWithout.leadingContractEnd).toBe(0);
    expect(fWith.leadingContractEnd).toBeGreaterThanOrEqual(2);
    const slice = fWith.body.slice(0, fWith.leadingContractEnd!);
    expect(slice.some((s) => s.k === "requires")).toBe(true);
    expect(slice.every((s) => s.k === "requires" || ("fromContract" in s && s.fromContract === true))).toBe(true);
    expect(fWith.body[fWith.leadingContractEnd!]?.k).not.toBe("requires");

    const seenPaths: string[] = [];
    const sameBody = mapIrStmts(fWith.body, "s", {
      onExpr: (e, path) => {
        seenPaths.push(path);
        return e;
      },
      onStmt: (s) => s,
    });
    expect(sameBody).toBe(fWith.body);
    expect(seenPaths.some((p) => p.includes(".inv.0.c"))).toBe(true);

    const rewritten = mapIrStmts(fWithout.body, "s", {
      onExpr: (e, path) => (e.k === "bin" && path === "s.1.v" ? { ...e, checked: false } : e),
    });
    expect(rewritten).not.toBe(fWithout.body);
    expect(rewritten[0]).toBe(fWithout.body[0]);
    expect(rewritten[1]?.k === "return" && rewritten[1].value?.k === "bin" && rewritten[1].value.checked).toBe(false);
    const exprOnly = mapIrExpr(
      (fWithout.body[1] as { readonly k: "return"; readonly value: Parameters<typeof mapIrExpr>[0] }).value,
      "s.1.v",
      (e, path) => (e.k === "bin" && path === "s.1.v" ? { ...e, checked: false } : e),
    );
    expect(exprOnly.k === "bin" && exprOnly.checked).toBe(false);
  });
});
