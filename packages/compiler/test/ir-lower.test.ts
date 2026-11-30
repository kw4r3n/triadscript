import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  formatIrFn,
  formatIrModule,
  lowerFileToIr as rawLowerFileToIr,
  type IrStmt,
} from "../src/index.ts";
import { REPO_ROOT, useSharedTsSession } from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-2a3-ir-");
const lowerFileToIr: typeof rawLowerFileToIr = (file, opts) =>
  rawLowerFileToIr(file, { session: getSession(), ...opts });

describe("Stage 2A-3: Production Typed IR & all-path flat drop lowering", () => {
  test("IR snapshot: sample/good.ts lowers cleanly with unique slots, checked ops, contracts, and all-path flat drops", () => {
    const sampleCfg = join(REPO_ROOT, "packages/compiler/test/fixtures/sample/tsconfig.json");
    const sampleFile = join(REPO_ROOT, "packages/compiler/test/fixtures/sample/good.ts");
    const { diagnostics, ir } = lowerFileToIr(sampleFile, { tsconfigPath: sampleCfg });
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();

    expect(formatIrModule(ir!)).toBe(
      [
        `fn [rt] sumSlice(%0:xs: Ref<Slice<f32>>) -> f32 {`,
        `  requires((%0:xs.length > 0:usize))`,
        `  let %1:acc : f32 = 0:f32`,
        `  for {`,
        `    init:`,
        `      let %2:i : usize = 0:usize`,
        `    cond: (%2:i < %0:xs.length)`,
        `    step:`,
        `      %2:i = (%2:i +! 1:usize)`,
        `    body:`,
        `      %1:acc = (%1:acc + %0:xs.get!(%2:i))`,
        `  }`,
        `  return %1:acc`,
        `}`,
        ``,
        `fn [strict] dotWithScratch(%0:alloc: Alloc, %1:n: usize, %2:early: boolean) -> f32 {`,
        `  // unwind-drop: %3:buf:Vec<f32>`,
        `  let %3:buf : Vec<f32> = Vec.create<Vec<f32>>(%1:n)`,
        `  for {`,
        `    init:`,
        `      let %4:i : usize = 0:usize`,
        `    cond: (%4:i < %1:n)`,
        `    step:`,
        `      %4:i = (%4:i +! 1:usize)`,
        `    body:`,
        `      %3:buf.push(f32!((%4:i +! 1:usize)))`,
        `  }`,
        `  if (%2:early) {`,
        `    return %3:buf.get!(0:usize) [drop %3:buf : Vec<f32>]`,
        `  }`,
        `  return call sumSlice(ref:%3:buf[slice]) [drop %3:buf : Vec<f32>]`,
        `}`,
      ].join("\n"),
    );
  });

  test("IR snapshot: unique local slots under shadowing, LIFO scope-exit drops, trap-safe overwrite drops (local + field), early return moves, break/continue scoped drops, conditional move, and discarded temporaries", () => {
    const dir = makeTempDir("triad-ir-drops-");
    const file = join(dir, "drops.ts");
    writeFileSync(
      file,
      `
import { OwnedStruct, Vec, type Alloc, type f32, type i32, type usize } from "@kw4r3n/triad-core";

function consume(v: Vec<f32>): usize {
  "use owned";
  return v.length;
}

export function allDropPaths(alloc: Alloc, flag: boolean): Vec<f32> {
  "use owned";
  // 1. Live overwrite drops old slot via temp; post-move assign skips redundant drop
  let a = Vec.create<f32>(alloc, 2);
  a = Vec.create<f32>(alloc, 4);
  void consume(a);
  a = Vec.create<f32>(alloc, 6);

  // 2. Shadowed owned variable gets distinct unique slot ID and LIFO drop
  {
    const a = Vec.create<f32>(alloc, 1);
    void a.length;
  }

  // 3. Loop break & continue drop ONLY loop-inner owned slots
  for (let i: i32 = 0; i < 3; i += 1) {
    const iterBuf = Vec.create<f32>(alloc, 2);
    if (i === 1) continue;
    if (i === 2) break;
    void iterBuf.length;
  }

  // 4. Conditional move -> move() zeroes slot, scope exit still drops idempotently
  const maybeMoved = Vec.create<f32>(alloc, 2);
  if (flag) {
    void consume(maybeMoved);
  }

  // 5. OwnedStruct field overwrite emits dropField + fieldAssign
  const st = OwnedStruct.create({ count: 1, items: Vec.create<f32>(alloc, 2) });
  st.items = Vec.create<f32>(alloc, 3);

  // 6. Discarded owned temporary is bound & immediately dropped AFTER .length is read
  const tempLen = Vec.filled<f32>(alloc, 2, 1).length;
  if (tempLen === 0) {
    return Vec.create<f32>(alloc, 1);
  }

  // 7. Returning moved 'a' excludes 'a' from return drops while dropping 'st' and 'maybeMoved' in LIFO order
  return a;
}
`,
    );

    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();

    const consumeFn = ir!.fns.find((f) => f.name === "consume")!;
    expect(formatIrFn(consumeFn)).toBe(
      [
        `fn [strict] consume(%0:v: Vec<f32>) -> usize {`,
        `  // unwind-drop: %0:v:Vec<f32>`,
        `  return %0:v.length [drop %0:v : Vec<f32>]`,
        `}`,
      ].join("\n"),
    );

    const fn = ir!.fns.find((f) => f.name === "allDropPaths")!;
    const printed = formatIrFn(fn);
    // Verify unique slots for shadowed 'a' (%2 and %4) and all owned slots registered for trap unwind!
    expect(fn.ownedSlots.map((s) => `${s.id}:${s.name}`)).toEqual([
      "2:a",
      "3:__ow",
      "4:a",
      "6:iterBuf",
      "7:maybeMoved",
      "8:st",
      "9:__owf",
      "10:__recv",
    ]);

    expect(printed).toBe(
      [
        `fn [strict] allDropPaths(%0:alloc: Alloc, %1:flag: boolean) -> Vec<f32> {`,
        `  // unwind-drop: %2:a:Vec<f32>, %3:__ow:Vec<f32>, %4:a:Vec<f32>, %6:iterBuf:Vec<f32>, %7:maybeMoved:Vec<f32>, %8:st:OwnedStruct<{ count: f64; items: Vec<f32> }>, %9:__owf:Vec<f32>, %10:__recv:Vec<f32>`,
        `  let %2:a : Vec<f32> = Vec.create<Vec<f32>>(2:usize)`,
        `  let %3:__ow : Vec<f32> = Vec.create<Vec<f32>>(4:usize)`,
        `  drop %2:a : Vec<f32>`,
        `  %2:a = move(%3:__ow)`,
        `  call consume(move:move(%2:a))`,
        `  %2:a = Vec.create<Vec<f32>>(6:usize)`,
        `  let %4:a : Vec<f32> = Vec.create<Vec<f32>>(1:usize)`,
        `  %4:a.length`,
        `  drop %4:a : Vec<f32>`,
        `  for {`,
        `    init:`,
        `      let %5:i : i32 = 0:i32`,
        `    cond: (%5:i < 3:i32)`,
        `    step:`,
        `      %5:i = (%5:i +! 1:i32)`,
        `    body:`,
        `      let %6:iterBuf : Vec<f32> = Vec.create<Vec<f32>>(2:usize)`,
        `      if ((%5:i === 1:i32)) {`,
        `        continue [drop %6:iterBuf : Vec<f32>]`,
        `      }`,
        `      if ((%5:i === 2:i32)) {`,
        `        break [drop %6:iterBuf : Vec<f32>]`,
        `      }`,
        `      %6:iterBuf.length`,
        `      drop %6:iterBuf : Vec<f32>`,
        `  }`,
        `  let %7:maybeMoved : Vec<f32> = Vec.create<Vec<f32>>(2:usize)`,
        `  if (%1:flag) {`,
        `    call consume(move:move(%7:maybeMoved))`,
        `  }`,
        `  let %8:st : OwnedStruct<{ count: f64; items: Vec<f32> }> = OwnedStruct.create({ count: 1:f64, items: Vec.create<Vec<f32>>(2:usize) })`,
        `  let %9:__owf : Vec<f32> = Vec.create<Vec<f32>>(3:usize)`,
        `  dropField %8:st.items : Vec<f32>`,
        `  %8:st.items = move(%9:__owf)`,
        `  let %10:__recv : Vec<f32> = Vec.filled<Vec<f32>>(2:usize, 1:f32)`,
        `  let %11:tempLen : usize = %10:__recv.length`,
        `  drop %10:__recv : Vec<f32>`,
        `  if ((%11:tempLen === 0:usize)) {`,
        `    return Vec.create<Vec<f32>>(1:usize) [drop %8:st : OwnedStruct<{ count: f64; items: Vec<f32> }>; drop %7:maybeMoved : Vec<f32>; drop %2:a : Vec<f32>]`,
        `  }`,
        `  return move(%2:a) [drop %8:st : OwnedStruct<{ count: f64; items: Vec<f32> }>; drop %7:maybeMoved : Vec<f32>]`,
        `}`,
      ].join("\n"),
    );
  });

  test("IR lowering: all numeric ops, i64/u64 INT_MIN, Math/Number, Pool/Arena, Result<Owned>, option/??/??=, tagged union switch, ensures, panic, generics, cross-file callees, and T013 call metadata", () => {
    const dir = makeTempDir("triad-ir-full-");
    const helper = join(dir, "helper.ts");
    writeFileSync(
      helper,
      `
import type { i32 } from "@kw4r3n/triad-core";

export function extInc(x: i32): i32 {
  "use rt";
  return x + 1;
}
`,
    );
    const main = join(dir, "main.ts");
    writeFileSync(
      main,
      `
import {
  Arena,
  Pool,
  Result,
  Vec,
  divTrunc,
  ensures,
  f32,
  f64,
  i32,
  i64,
  invariant,
  panic,
  rem,
  requires,
  u64,
  wrapAdd,
  wrapMul,
  wrapSub,
  type Alloc,
  type Mut,
  type Ref,
  type Slice,
  type f32 as F32,
  type i32 as I32,
} from "@kw4r3n/triad-core";
import { extInc } from "./helper.ts";

const K_BIAS: I32 = 7;

type Ev =
  | { readonly kind: "a"; readonly x: I32 }
  | { readonly kind: "b"; readonly y: F32 };

function firstOr<T>(xs: Ref<Slice<T>>, fallback: T): T {
  "use rt";
  if (xs.length === 0) return fallback;
  return xs.get(0);
}

function swapSlices(dst: Mut<Slice<F32>>, src: Ref<Slice<F32>>): void {
  "use rt";
  if (dst.length > 0 && src.length > 0) dst.set(0, src.get(0));
}

export function fullFeatures(
  alloc: Alloc,
  opt: I32 | undefined,
  ev: Ev,
  flag: boolean,
): Result<Vec<F32>, I32> {
  "use owned";
  requires(K_BIAS > 0);
  ensures((r: Result<Vec<F32>, I32>) => r.kind === "ok" || r.kind === "err");

  // 64-bit signed/unsigned extremes + divTrunc/rem/wrap* + Math/Number
  const min64: i64 = -9223372036854775808n;
  const maxU64: u64 = 18446744073709551615n;
  const q64: i64 = divTrunc(min64, 2n);
  const r64: u64 = rem(maxU64, 3n);
  const w: I32 = wrapAdd(wrapSub(wrapMul(K_BIAS, 2), 1), extInc(i32(q64) + i32(r64)));
  const okFin: boolean = Number.isFinite(Math.sqrt(f64(w)));

  // Option ?? and ??=
  let cur: I32 | undefined = opt;
  cur ??= w;
  const unwrapped: I32 = cur ?? 0;

  // Pool + Arena + T013 borrowSlice call + generic monomorphization
  const pool = Pool.create<I32>(alloc, 4);
  const h = pool.insert(unwrapped);
  let poolVal: I32 = 0;
  if (h !== undefined && pool.has(h)) {
    pool.set(h, pool.get(h) + 1);
    poolVal = pool.remove(h);
  }

  const arena = Arena.create(alloc, 128);
  const abuf = arena.alloc<F32>(4, 0);
  if (abuf !== undefined) {
    arena.view(abuf).fill(f32(poolVal));
  }
  arena.reset();

  const v = Vec.filled<F32>(alloc, 8, 1);
  const iv = Vec.filled<I32>(alloc, 2, unwrapped);
  const fFirst: F32 = firstOr<F32>(v, 0);
  const iFirst: I32 = firstOr<I32>(iv, 0);
  swapSlices(v.borrowSlice(0, 4), v.borrowSlice(4, 8));

  // while + invariant + switch with break (post-switch stays reachable!)
  let k: I32 = 0;
  while (k < 2) {
    invariant(k >= 0);
    k += 1;
  }

  let bonus: I32 = iFirst;
  switch (ev.kind) {
    case "a": {
      const localV = Vec.create<F32>(alloc, 1);
      bonus += ev.x + i32(localV.length);
      break;
    }
    case "b":
      bonus += i32(ev.y);
      break;
  }

  if (!okFin && flag) {
    panic("non-finite");
  }
  if (fFirst < 0) {
    return Result.err(bonus);
  }
  return Result.ok(v);
}
`,
    );

    const { diagnostics, ir } = lowerFileToIr(main);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();

    const names = ir!.fns.map((f) => f.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "swapSlices",
        "fullFeatures",
        "firstOr$f32",
        "firstOr$i32",
        "extInc",
      ]),
    );

    const full = ir!.fns.find((f) => f.name === "fullFeatures")!;
    expect(full.ensures.length).toBe(1);
    const fullText = formatIrFn(full);
    expect(fullText).toContain("-9223372036854775808n:i64");
    expect(fullText).toContain("18446744073709551615n:u64");
    expect(fullText).toContain("divTrunc!");
    expect(fullText).toContain("rem!");
    expect(fullText).toContain("wrapAdd");
    expect(fullText).toContain("call firstOr$f32(");
    expect(fullText).toContain("call firstOr$i32(");
    expect(fullText).toContain("call extInc(");
    expect(fullText).toContain("call swapSlices(");
    expect(fullText).toContain("[T013:(mut#0,ref#1)]");
    expect(fullText).toContain("break [drop");
    expect(fullText).toContain("panic(\"non-finite\")");
    expect(fullText).toContain("return ok<Result<Vec<f32>, i32>>(move(");
    const retStmts = full.body.filter((s): s is Extract<IrStmt, { k: "return" }> => s.k === "return");
    expect(retStmts.length).toBe(1);
    const okDrops = retStmts[0]!.drops.map((d) => (d.k === "drop" ? full.slots[d.slot]!.name : ""));
    expect(okDrops).toEqual(["iv", "arena", "pool"]);
  });

  test("IR lowering: returns undefined IR when strict/rt file has ownership or type errors", () => {
    const dir = makeTempDir("triad-ir-err-");
    const file = join(dir, "bad.ts");
    writeFileSync(
      file,
      `
import { Vec, type Alloc, type f32, type usize } from "@kw4r3n/triad-core";

export function badMove(alloc: Alloc): usize {
  "use owned";
  const v = Vec.create<f32>(alloc, 4);
  const w = v;
  return v.length + w.length;
}
`,
    );
    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics.map((d) => d.code)).toEqual(["E3001"]);
    expect(ir).toBeUndefined();
  });

  test("IR lowering: owned ??, owned ?:, return temporary, and if-condition temporary never drop before use", () => {
    const dir = makeTempDir("triad-ir-temp-order-");
    const file = join(dir, "temp-order.ts");
    writeFileSync(
      file,
      `
import { Vec, type Alloc, type f32, type usize } from "@kw4r3n/triad-core";

export function tempOrderCheck(
  alloc: Alloc,
  opt: Vec<f32> | undefined,
  flag: boolean,
): usize {
  "use owned";
  if (Vec.filled<f32>(alloc, 2, 1).length === 0) {
    return Vec.filled<f32>(alloc, 3, 2).length;
  }
  const n1 = (opt ?? Vec.create<f32>(alloc, 4)).length;
  const v1 = Vec.create<f32>(alloc, 1);
  const v2 = Vec.create<f32>(alloc, 2);
  const n2 = (flag ? v1 : v2).length;
  return n1 + n2;
}
`,
    );
    const { diagnostics, ir } = lowerFileToIr(file);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();
    const fn = ir!.fns[0]!;
    const text = formatIrFn(fn);

    // 1. Condition temporary: __tmp materializes `.length === 0` BEFORE dropping __recv!
    const tmpIdx = text.indexOf("let %4:__tmp : boolean = (%3:__recv.length === 0:usize)");
    const dropRecvIdx = text.indexOf("drop %3:__recv : Vec<f32>");
    expect(tmpIdx).toBeGreaterThan(0);
    expect(dropRecvIdx).toBeGreaterThan(tmpIdx);

    // 2. Return temporary: drops __recv INSIDE return.drops (not before return!)
    expect(text).toContain("return %5:__recv.length [drop %5:__recv : Vec<f32>; drop %1:opt : Vec<f32> | undefined]");

    // 3. Owned `??` moves opt and drops __coal AFTER reading `.length`
    const n1Idx = text.indexOf("let %8:n1 : usize = %7:__coal.length");
    const dropCoalIdx = text.indexOf("drop %7:__coal : Vec<f32>");
    expect(n1Idx).toBeGreaterThan(0);
    expect(dropCoalIdx).toBeGreaterThan(n1Idx);

    // 4. Owned `?:` moves v1/v2 into __cond and drops __cond AFTER reading `.length`
    const n2Idx = text.indexOf("let %12:n2 : usize = %11:__cond.length");
    const dropCondIdx = text.indexOf("drop %11:__cond : Vec<f32>");
    expect(n2Idx).toBeGreaterThan(0);
    expect(dropCondIdx).toBeGreaterThan(n2Idx);
  });

  test("regression: in-place option/Result unwrap (no double-free), conditional ??=/&&= drop preservation, loop back-edge overwrite drop, do-while continue+condPre, switch non-trailing default, u64 cast literal, and 2-hop cross-file disambiguation + transitive generics", () => {
    const dir = makeTempDir("triad-ir-review-reg-");
    const coreFile = join(dir, "drops-edge.ts");
    writeFileSync(
      coreFile,
      `
import { OwnedStruct, Result, Vec, i32, u64, type Alloc, type Ref, type Slice, type f32, type i32 as I32, type usize } from "@kw4r3n/triad-core";

function readS(s: Ref<Slice<f32>>): usize {
  "use rt";
  return s.length;
}

function consume(v: Vec<f32>): usize {
  "use owned";
  return v.length;
}

export function inPlaceUnwrapAndVoidField(
  alloc: Alloc,
  opt: Vec<f32> | undefined,
): usize {
  "use owned";
  let acc: usize = 0;
  if (opt !== undefined) {
    opt.push(1);
    acc += opt.length + readS(opt.borrowSlice(0, 1));
  }
  const r: Result<Vec<f32>, I32> = Result.ok(Vec.filled<f32>(alloc, 4, 1));
  if (r.kind === "ok") {
    r.value.push(2);
    acc += r.value.length + readS(r.value.borrowSlice(0, 2));
  }
  const st = OwnedStruct.create({ items: Vec.create<f32>(alloc, 2) });
  void st.items;
  return acc;
}

export function conditionalAssignDrops(
  alloc: Alloc,
  opt: Vec<f32> | undefined,
  flag: boolean,
): boolean {
  "use owned";
  let x = opt;
  const y = Vec.create<f32>(alloc, 2);
  x ??= y;
  const st = OwnedStruct.create({ ok: flag, items: Vec.create<f32>(alloc, 1) });
  const v = Vec.create<f32>(alloc, 2);
  st.ok &&= consume(v) > 0;
  return st.ok && x !== undefined;
}

export function loopOverwriteAndControlFlow(alloc: Alloc, x: I32): u64 {
  "use owned";
  let v = Vec.create<f32>(alloc, 2);
  void consume(v);
  for (let i: I32 = 0; i < 3; i += 1) {
    v = Vec.create<f32>(alloc, 4);
  }

  let k: I32 = 0;
  do {
    k += 1;
    if (k < 2) continue;
  } while (Vec.filled<f32>(alloc, 1, 1).length > 0 && k < 3);

  let swAcc: I32 = 0;
  switch (x) {
    default:
      swAcc += 1;
      break;
    case 1:
    case 2:
      swAcc += 10;
      break;
  }
  const hi: u64 = u64(18446744073709551615n);
  const trunc: I32 = i32(18446744073709551615n);
  void swAcc;
  void trunc;
  return hi;
}
`,
    );

    const { diagnostics, ir } = lowerFileToIr(coreFile);
    expect(diagnostics).toEqual([]);
    expect(ir).toBeDefined();

    // 1. No __recv / __discard double-free on narrowed Option, Result payload, or `void st.items`
    const unwrapFn = ir!.fns.find((f) => f.name === "inPlaceUnwrapAndVoidField")!;
    const unwrapText = formatIrFn(unwrapFn);
    expect(unwrapText).not.toContain("__recv");
    expect(unwrapText).not.toContain("__discard");
    expect(unwrapText).toContain("unwrap(%1:opt).push(1:f32)");
    expect(unwrapText).toContain("unwrapOk(%3:r).push(2:f32)");

    // 2. Both `y` (from `x ??= y`) and `v` (from `st.ok &&= consume(v) > 0`) stay in return drops
    const condFn = ir!.fns.find((f) => f.name === "conditionalAssignDrops")!;
    const condText = formatIrFn(condFn);
    expect(condText).toContain("drop %6:v : Vec<f32>");
    expect(condText).toContain("drop %4:y : Vec<f32>");
    expect(condText).toContain("if (%5:st.ok)");

    // 3. Loop overwrite drops pre-moved outer `v` on iter 2+, do-while lowers condPre natively,
    //    non-trailing `default:` keeps order, grouped empty labels combine cleanly, and `u64(u64_max)` uses `:u64` literal
    const ctrlFn = ir!.fns.find((f) => f.name === "loopOverwriteAndControlFlow")!;
    const ctrlText = formatIrFn(ctrlFn);
    expect(ctrlText).toContain("drop %2:v : Vec<f32>");
    expect(ctrlText).toContain("} condPre {\n    let %6:__recv : Vec<f32>");
    expect(ctrlText).toContain("} while (%7:__tmp)");
    expect(ctrlText).toContain("default:\n      %8:swAcc = (%8:swAcc +! 1:i32)\n      break\n    case 1:i32, 2:i32:");
    expect(ctrlText).toContain("u64(18446744073709551615n:u64)");
    expect(ctrlText).toContain("i32!(18446744073709551615n:u64)");

    // 4. Cross-file 2-hop name collision + transitive generic monomorphization in a 3rd file
    const cFile = join(dir, "c.ts");
    const aFile = join(dir, "a.ts");
    const bFile = join(dir, "b.ts");
    const mainFile = join(dir, "main-xfile.ts");
    writeFileSync(cFile, `export function idGen<T>(x: T): T { "use rt"; return x; }\n`);
    writeFileSync(
      aFile,
      `import type { i32 } from "@kw4r3n/triad-core";\nimport { idGen } from "./c.ts";\nfunction sub(): i32 { "use rt"; return idGen<i32>(1); }\nexport function helper(): i32 { "use rt"; return sub(); }\n`,
    );
    writeFileSync(
      bFile,
      `import type { i32 } from "@kw4r3n/triad-core";\nfunction sub(): i32 { "use rt"; return 2; }\nexport function helper(): i32 { "use rt"; return sub(); }\n`,
    );
    writeFileSync(
      mainFile,
      `import type { i32 } from "@kw4r3n/triad-core";\nimport { helper as hA } from "./a.ts";\nimport { helper as hB } from "./b.ts";\nexport function run(): i32 { "use rt"; return hA() + hB(); }\n`,
    );
    const xRes = lowerFileToIr(mainFile);
    expect(xRes.diagnostics).toEqual([]);
    expect(xRes.ir).toBeDefined();
    const xNames = xRes.ir!.fns.map((f) => f.name);
    // All IR function names must be globally unique and include transitive generic idGen$i32
    expect(new Set(xNames).size).toBe(xNames.length);
    expect(xNames).toEqual(expect.arrayContaining(["run", "helper", "helper_2", "sub", "sub_2", "idGen$i32"]));
    const xText = formatIrModule(xRes.ir!);
    expect(xText).toContain("fn [rt] helper() -> i32 {\n  return call sub()\n}");
    expect(xText).toContain("fn [rt] helper_2() -> i32 {\n  return call sub_2()\n}");
    expect(xText).toContain("fn [rt] sub() -> i32 {\n  return call idGen$i32(1:i32)\n}");
  });
});
