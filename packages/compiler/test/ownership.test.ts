import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  checkFile as rawCheckFile,
  checkLoadedSourceFileWithStrict,
  createTsSession,
} from "../src/index.ts";
import { REPO_ROOT, useSharedTsSession, writeStrictConfig } from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-2a2-own-");
const checkFile: typeof rawCheckFile = (file, opts) =>
  rawCheckFile(file, { session: getSession(), ...opts });

describe("Stage 2A-2: strict/rt ownership & linear move checks (E3001, E3002, E3003)", () => {
  test("E3001: detects use after move across init, assign, call, OwnedStruct, Result, and conditional branch joins; allows reassignment, early-return branches, Copy, and shadowing", () => {
    const dir = makeTempDir("triad-e3001-");
    const okFile = join(dir, "ok.ts");
    writeFileSync(
      okFile,
      `
import { OwnedStruct, Result, Vec, usize, type Alloc, type Ref, type Slice, type f32, type i32 } from "@kw4r3n/triad-core";

function consume(v: Vec<f32>): usize {
  "use owned";
  return v.length;
}

function readSlice(s: Ref<Slice<f32>>): usize {
  "use rt";
  return s.length;
}

export function okMoves(alloc: Alloc, flag: boolean, n: i32): usize {
  "use owned";
  // Copy values can be used freely
  const c1: i32 = n + n;
  const c2: i32 = c1 + n;
  void c2;

  // Reassigning a moved let restores usability
  let v = Vec.create<f32>(alloc, 4);
  const len1 = consume(v);
  v = Vec.create<f32>(alloc, 8);
  const len2 = v.length;

  // Early-return branch moves v without affecting fallthrough
  if (flag) {
    return consume(v) + len1;
  }
  const len3 = readSlice(v);

  // Shadowing an outer owned variable with a fresh inner owned variable
  {
    const v = Vec.create<f32>(alloc, 2);
    void consume(v);
  }
  // Outer v is still live!
  const len4 = v.length;

  // Result<Owned, i32> payload extraction moves the whole Result cleanly
  const r: Result<Vec<f32>, i32> = Result.ok(v);
  if (r.kind === "ok") {
    const extracted = r.value;
    return len2 + len3 + len4 + extracted.length;
  }
  const os = OwnedStruct.create({ count: 1, items: Vec.create<f32>(alloc, 1) });
  return len2 + usize(os.count);
}
`,
    );
    expect(checkFile(okFile).diagnostics).toEqual([]);

    const badFile = join(dir, "bad.ts");
    writeFileSync(
      badFile,
      `
import { OwnedStruct, Result, Vec, type Alloc, type f32, type i32, type usize } from "@kw4r3n/triad-core";

function consume(v: Vec<f32>): usize {
  "use owned";
  return v.length;
}

export function badAfterInit(alloc: Alloc): usize {
  "use owned";
  const a = Vec.create<f32>(alloc, 4);
  const b = a;
  return a.length + b.length;
}

export function badAfterCall(alloc: Alloc): usize {
  "use owned";
  const a = Vec.create<f32>(alloc, 4);
  const n = consume(a);
  return n + a.length;
}

export function badAfterBranch(alloc: Alloc, flag: boolean): usize {
  "use owned";
  const a = Vec.create<f32>(alloc, 4);
  if (flag) {
    void consume(a);
  }
  return a.length;
}

export function badAfterOwnedStructAndResult(alloc: Alloc): usize {
  "use owned";
  const a = Vec.create<f32>(alloc, 2);
  const os = OwnedStruct.create({ a });
  const n1 = a.length;
  const r: Result<Vec<f32>, i32> = Result.ok(Vec.create<f32>(alloc, 2));
  if (r.kind === "ok") {
    const x = r.value;
    const y = r.value;
    return n1 + os.a.length + x.length + y.length;
  }
  return n1;
}
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // badAfterInit (a.length), badAfterCall (a.length), badAfterBranch (a.length),
    // badAfterOwnedStructAndResult (a.length + r.value) = 5 E3001
    expect(badRes.diagnostics.filter((d) => d.code === "E3001").length).toBe(5);
  });

  test("E3002: detects moves of outer owned vars inside loops; allows break-after-move, reassign-before-backedge, loop-locals, and do..while(false)", () => {
    const dir = makeTempDir("triad-e3002-");
    const okFile = join(dir, "ok.ts");
    writeFileSync(
      okFile,
      `
import { Vec, type Alloc, type f32, type i32, type usize } from "@kw4r3n/triad-core";

function consume(v: Vec<f32>): usize {
  "use owned";
  return v.length;
}

export function okLoopPatterns(alloc: Alloc, n: i32): usize {
  "use owned";
  let acc: usize = 0;

  // 1. Loop-local owned var moved each iteration
  for (let i: i32 = 0; i < n; i += 1) {
    const local = Vec.create<f32>(alloc, 2);
    acc += consume(local);
  }

  // 2. Outer owned var moved and immediately reassigned before back edge
  let v = Vec.create<f32>(alloc, 2);
  for (let i: i32 = 0; i < n; i += 1) {
    acc += consume(v);
    v = Vec.create<f32>(alloc, 2);
  }

  // 3. Outer owned var moved right before break (never reaches back edge)
  const w = Vec.create<f32>(alloc, 2);
  for (let i: i32 = 0; i < n; i += 1) {
    if (i === 1) {
      acc += consume(w);
      break;
    }
  }

  // 4. do { ... } while (false) has no back edge
  const once = Vec.create<f32>(alloc, 2);
  do {
    acc += consume(once);
  } while (false);

  return acc + v.length;
}
`,
    );
    expect(checkFile(okFile).diagnostics).toEqual([]);

    const badFile = join(dir, "bad.ts");
    writeFileSync(
      badFile,
      `
import { Vec, type Alloc, type f32, type i32, type usize } from "@kw4r3n/triad-core";

function consume(v: Vec<f32>): usize {
  "use owned";
  return v.length;
}

export function badForMove(alloc: Alloc, n: i32): usize {
  "use owned";
  const v = Vec.create<f32>(alloc, 4);
  let acc: usize = 0;
  for (let i: i32 = 0; i < n; i += 1) {
    acc += consume(v);
  }
  return acc;
}

export function badWhileContinueMove(alloc: Alloc, flag: boolean): usize {
  "use owned";
  const v = Vec.create<f32>(alloc, 4);
  let i: i32 = 0;
  let acc: usize = 0;
  while (i < 3) {
    i += 1;
    if (flag) {
      acc += consume(v);
      continue;
    }
  }
  return acc;
}

export function badDoWhileMove(alloc: Alloc): usize {
  "use owned";
  const v = Vec.create<f32>(alloc, 4);
  let i: i32 = 0;
  let acc: usize = 0;
  do {
    acc += consume(v);
    i += 1;
  } while (i < 2);
  return acc;
}

export function badUseAfterBreakMove(alloc: Alloc, n: i32): usize {
  "use owned";
  const v = Vec.create<f32>(alloc, 4);
  for (let i: i32 = 0; i < n; i += 1) {
    if (i === 0) {
      void consume(v);
      break;
    }
  }
  return v.length;
}
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(badRes.diagnostics.filter((d) => d.code === "E3002").length).toBe(3);
    expect(badRes.diagnostics.filter((d) => d.code === "E3001").length).toBe(1);
  });

  test("E3003: detects partial move of owned fields from OwnedStruct; allows reading Copy fields, borrowing owned fields, and overwriting owned fields", () => {
    const dir = makeTempDir("triad-e3003-");
    const file = join(dir, "partial.ts");
    writeFileSync(
      file,
      `
import { OwnedStruct, Vec, usize, type Alloc, type Mut, type Ref, type Slice, type f32, type i32 } from "@kw4r3n/triad-core";

interface Pair {
  count: i32;
  a: Vec<f32>;
  b: Vec<f32>;
}

function consume(v: Vec<f32>): usize {
  "use owned";
  return v.length;
}

function readS(s: Ref<Slice<f32>>): usize {
  "use rt";
  return s.length;
}

function writeBoth(a: Mut<Slice<f32>>, b: Mut<Slice<f32>>): void {
  "use rt";
  a.fill(1);
  b.fill(2);
}

export function okStructOps(alloc: Alloc): usize {
  "use owned";
  const st = OwnedStruct.create<Pair>({
    count: 5,
    a: Vec.create<f32>(alloc, 2),
    b: Vec.create<f32>(alloc, 2),
  });
  const c: i32 = st.count;
  const n = readS(st.a);
  writeBoth(st.a, st.b);
  st.a = Vec.create<f32>(alloc, 4);
  return n + usize(c) + st.a.length;
}

export function badPartialMoves(alloc: Alloc): Vec<f32> {
  "use owned";
  const st = OwnedStruct.create<Pair>({
    count: 1,
    a: Vec.create<f32>(alloc, 2),
    b: Vec.create<f32>(alloc, 2),
  });
  const x = st.a;
  void consume(st.b);
  void x;
  return st.a;
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // x = st.a, consume(st.b), return st.a -> 3 E3003
    expect(res.diagnostics.filter((d) => d.code === "E3003").length).toBe(3);
  });
});

describe("Stage 2A-2: second-class borrows, aliasing, Ref->Mut, invalid places, and T013 slice overlap (E3004, E3005, E3006, E3008)", () => {
  test("E3004: rejects borrow return, bare Slice param, local borrow binding, borrowSlice/view escape, borrow reassignment, and moving out of borrowed struct/Result", () => {
    const dir = makeTempDir("triad-e3004-");
    const file = join(dir, "borrow-escape.ts");
    writeFileSync(
      file,
      `
import { Result, Vec, type Alloc, type Arena, type ArenaBuf, type Mut, type OwnedStruct, type Ref, type Slice, type f32, type i32 } from "@kw4r3n/triad-core";

function takeOwned(v: Vec<f32>): void {
  "use owned";
  void v.length;
}

export function badReturnBorrow(s: Ref<Slice<f32>>): Ref<Slice<f32>> {
  "use rt";
  return s;
}

export function badBareSliceParam(s: Slice<f32>): void {
  "use rt";
  void s.length;
}

export function badLocalSliceAndView(v: Ref<Vec<f32>>, a: Mut<Arena>, buf: ArenaBuf<f32>): void {
  "use rt";
  const sub = v.borrowSlice(0, 2);
  const view: Slice<f32> = a.view(buf);
  const copyRef = v;
  void sub; void view; void copyRef;
}

export function badReassignAndPassByVal(alloc: Alloc, v: Mut<Vec<f32>>): void {
  "use owned";
  v = Vec.create<f32>(alloc, 2);
  takeOwned(v);
}

export function badMoveOutOfBorrow(
  st: Ref<OwnedStruct<{ items: Vec<f32> }>>,
  mutSt: Mut<OwnedStruct<{ items: Vec<f32> }>>,
): void {
  "use owned";
  const a = st.items;
  void a;
  const b = mutSt.items;
  void b;
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e3004 = res.diagnostics.filter((d) => d.code === "E3004");
    expect(e3004.length).toBeGreaterThanOrEqual(9);
  });

  test("E3005, E3006, E3008: detects aliasing conflicts, Ref->Mut escalation, and invalid borrow places; permits disjoint fields and inner reads", () => {
    const dir = makeTempDir("triad-e3005-6-8-");
    const file = join(dir, "aliasing.ts");
    writeFileSync(
      file,
      `
import { OwnedStruct, Vec, type Alloc, type Arena, type ArenaBuf, type Mut, type Ref, type Slice, type f32, type i32 } from "@kw4r3n/triad-core";

interface Box2 {
  count: i32;
  a: Vec<f32>;
  b: Vec<f32>;
}

function twoMut(x: Mut<Slice<f32>>, y: Mut<Slice<f32>>): void {
  "use rt";
  x.fill(0);
  y.fill(1);
}

function refAndMut(x: Ref<Slice<f32>>, y: Mut<Slice<f32>>): void {
  "use rt";
  if (x.length > 0 && y.length > 0) y.set(0, x.get(0));
}

function twoRef(x: Ref<Slice<f32>>, y: Ref<Slice<f32>>): f32 {
  "use rt";
  return x.get(0) + y.get(0);
}

function mutStructAndVec(s: Mut<OwnedStruct<Box2>>, v: Mut<Vec<f32>>): void {
  "use owned";
  s.count += 1;
  v.push(1);
}

function readAndConsume(r: Ref<Vec<f32>>, v: Vec<f32>): f32 {
  "use owned";
  return r.get(0) + v.get(0);
}

function mutRetF32(v: Mut<Vec<f32>>): f32 {
  "use rt";
  v.set(0, 1);
  return v.get(0);
}

export function okAliasing(alloc: Alloc): f32 {
  "use owned";
  const v = Vec.filled<f32>(alloc, 4, 1);
  const s = twoRef(v, v);
  v.set(0, v.get(1));
  const st = OwnedStruct.create<Box2>({
    count: 0,
    a: Vec.filled<f32>(alloc, 2, 1),
    b: Vec.filled<f32>(alloc, 2, 2),
  });
  twoMut(st.a, st.b);
  return s + st.a.get(0);
}

export function badE3005(alloc: Alloc): void {
  "use owned";
  const v = Vec.filled<f32>(alloc, 4, 1);
  twoMut(v, v);
  refAndMut(v, v);
  twoMut(v, v.borrowSlice(0, 2));
  v.set(0, mutRetF32(v));
  const st = OwnedStruct.create<Box2>({
    count: 0,
    a: Vec.filled<f32>(alloc, 2, 1),
    b: Vec.filled<f32>(alloc, 2, 2),
  });
  twoMut(st.a, st.a);
  mutStructAndVec(st, st.a);
  void readAndConsume(v, v);
}

export function badE3006(
  rSlice: Ref<Slice<f32>>,
  rSlice2: Ref<Slice<f32>>,
  rVec: Ref<Vec<f32>>,
  rStruct: Ref<OwnedStruct<Box2>>,
  rArena: Ref<Arena>,
  buf: ArenaBuf<f32>,
): void {
  "use owned";
  refAndMut(rSlice, rSlice2);
  rVec.push(1);
  rVec.borrowSlice(0, 2).set(0, 1);
  rStruct.count = 2;
  rStruct.count += 1;
  rArena.view(buf).fill(0);
}

export function badE3008(alloc: Alloc, flag: boolean): void {
  "use owned";
  const a = Vec.filled<f32>(alloc, 2, 1);
  const b = Vec.filled<f32>(alloc, 2, 2);
  twoRef(Vec.filled<f32>(alloc, 2, 0), a);
  twoRef(flag ? a : b, a);
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(res.diagnostics.filter((d) => d.code === "E3005").length).toBe(7);
    expect(res.diagnostics.filter((d) => d.code === "E3006").length).toBe(6);
    expect(res.diagnostics.filter((d) => d.code === "E3008").length).toBe(2);
  });

  test("T013: records same-root borrowSlice and arena.view overlap groups when >= 1 arg is Mut; skips Ref/Ref and disjoint fields", () => {
    const dir = makeTempDir("triad-t013-");
    const cfg = writeStrictConfig(dir, {
      paths: { "@kw4r3n/triad-core": [join(REPO_ROOT, "packages/core/src/index.ts")] },
    });
    const file = join(dir, "t013.ts");
    writeFileSync(
      file,
      `
import { OwnedStruct, Vec, type Alloc, type Arena, type ArenaBuf, type Mut, type Ref, type Slice, type f32 } from "@kw4r3n/triad-core";

interface Pair {
  a: Vec<f32>;
  b: Vec<f32>;
}

function copyMut(dst: Mut<Slice<f32>>, src: Ref<Slice<f32>>): void {
  "use rt";
  if (dst.length > 0 && src.length > 0) dst.set(0, src.get(0));
}

function swapMut(x: Mut<Slice<f32>>, y: Mut<Slice<f32>>): void {
  "use rt";
  x.fill(1);
  y.fill(2);
}

function readTwo(x: Ref<Slice<f32>>, y: Ref<Slice<f32>>): f32 {
  "use rt";
  return x.get(0) + y.get(0);
}

export function testSliceGroups(alloc: Alloc, arena: Mut<Arena>, b1: ArenaBuf<f32>, b2: ArenaBuf<f32>): f32 {
  "use owned";
  const v = Vec.filled<f32>(alloc, 8, 1);
  // T013 group #1: (Mut, Ref) on same root v
  copyMut(v.borrowSlice(0, 4), v.borrowSlice(4, 8));
  // T013 group #2: (Mut, Mut) on same root v
  swapMut(v.borrowSlice(0, 4), v.borrowSlice(4, 8));
  // NO T013 group: (Ref, Ref) never conflicts
  const s = readTwo(v.borrowSlice(0, 4), v.borrowSlice(2, 6));
  // T013 group #3: (Mut, Mut) on same arena via view()
  swapMut(arena.view(b1), arena.view(b2));
  // NO T013 group: disjoint fields st.a vs st.b
  const st = OwnedStruct.create<Pair>({
    a: Vec.filled<f32>(alloc, 4, 1),
    b: Vec.filled<f32>(alloc, 4, 2),
  });
  swapMut(st.a.borrowSlice(0, 2), st.b.borrowSlice(0, 2));
  return s;
}

export function makeVec(alloc: Alloc): Vec<f32> {
  "use owned";
  return Vec.filled<f32>(alloc, 8, 1);
}

export function managedT013(alloc: Alloc): void {
  using v = makeVec(alloc);
  swapMut(v.borrowSlice(0, 4), v.borrowSlice(4, 8));
}
`,
    );

    const session = createTsSession();
    try {
      const opened = session.openForFiles([file], cfg);
      const host = opened.hostsByFile.get(file)!;
      const { result, strict } = checkLoadedSourceFileWithStrict(host, file);
      expect(result.diagnostics).toEqual([]);

      const fnBody = strict.checkedBodies.find((b) => b.fnName === "testSliceGroups");
      expect(fnBody).toBeDefined();
      expect(fnBody!.sliceGroups.size).toBe(3);

      const groupShapes = [...fnBody!.sliceGroups.values()].map((gs) =>
        gs.map((g) => g.map((e) => ({ arg: e.argIndex, mut: e.mut }))),
      );
      expect(groupShapes).toEqual([
        [[{ arg: 0, mut: true }, { arg: 1, mut: false }]],
        [[{ arg: 0, mut: true }, { arg: 1, mut: true }]],
        [[{ arg: 0, mut: true }, { arg: 1, mut: true }]],
      ]);

      // Managed -> strict boundary T013 group
      expect(strict.managedSliceGroups.size).toBe(1);
      const managedShape = [...strict.managedSliceGroups.values()][0]!.map((g) =>
        g.map((e) => ({ arg: e.argIndex, mut: e.mut })),
      );
      expect(managedShape).toEqual([[{ arg: 0, mut: true }, { arg: 1, mut: true }]]);
    } finally {
      session.close();
    }
  });

  test("generic monomorphization checks concrete ownership (Copy succeeds, Owned emits E3001)", () => {
    const dir = makeTempDir("triad-mono-own-");
    const file = join(dir, "mono-own.ts");
    writeFileSync(
      file,
      `
import { Vec, type Alloc, type f32, type i32 } from "@kw4r3n/triad-core";

function useTwice<T>(x: T): T {
  "use owned";
  const a = x;
  const b = x;
  void a;
  return b;
}

export function okCopy(): i32 {
  "use owned";
  return useTwice<i32>(42);
}

export function badOwned(alloc: Alloc): Vec<f32> {
  "use owned";
  const v = Vec.create<f32>(alloc, 4);
  return useTwice<Vec<f32>>(v);
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(res.diagnostics.filter((d) => d.code === "E3001").length).toBe(1);
  });
});

describe("Stage 2A-2: managed local boundary checks (E3007 + strict/rt call sites E3004/E3005/E3006/E3008)", () => {
  test("E3007: forbids storing owned values (Vec/OwnedStruct) in managed containers/objects/classes or capturing in closures; allows using, dispose, Result.ok, t.traps, and ensures", () => {
    const dir = makeTempDir("triad-managed-e3007-");
    const okFile = join(dir, "ok-managed.ts");
    writeFileSync(
      okFile,
      `
import { OwnedStruct, Result, Vec, ensures, test, type Alloc, type OwnedStruct as OS, type f32, type i32 } from "@kw4r3n/triad-core";

export function makeVec(alloc: Alloc): Vec<f32> {
  "use owned";
  return Vec.filled<f32>(alloc, 4, 1);
}

export function makeStruct(alloc: Alloc): OS<{ count: i32; items: Vec<f32> }> {
  "use owned";
  return OwnedStruct.create({ count: 1, items: Vec.filled<f32>(alloc, 2, 0) });
}

export function consumeVec(v: Vec<f32>): void {
  "use owned";
  void v.length;
}

export function okManaged(alloc: Alloc): Result<Vec<f32>, i32> {
  ensures((r: Result<Vec<f32>, i32>) => r.kind === "ok");
  using st = makeStruct(alloc);
  void st.count;
  const v = makeVec(alloc);
  // Managed use-after-move / use-after-dispose is deferred to runtime T008 (not E3001!)
  consumeVec(v);
  void v.length;
  const v2 = makeVec(alloc);
  v2.dispose();
  return Result.ok(makeVec(alloc));
}

test("t.traps synchronous closure may reference owned handle for T008 testing", (t) => {
  void t;
  const fn = (alloc: Alloc): void => {
    const v = makeVec(alloc);
    v.dispose();
    t.traps("T008", () => {
      void v.get(0);
    });
  };
  void fn;
});
`,
    );
    expect(checkFile(okFile).diagnostics).toEqual([]);

    const badFile = join(dir, "bad-managed.ts");
    writeFileSync(
      badFile,
      `
import { OwnedStruct, Vec, type Alloc, type OwnedStruct as OS, type f32, type i32 } from "@kw4r3n/triad-core";

function makeVec(alloc: Alloc): Vec<f32> {
  "use owned";
  return Vec.filled<f32>(alloc, 4, 1);
}

function makeStruct(alloc: Alloc): OS<{ count: i32; items: Vec<f32> }> {
  "use owned";
  return OwnedStruct.create({ count: 1, items: Vec.filled<f32>(alloc, 2, 0) });
}

export class BadHolder {
  v: Vec<f32>;
  constructor(v: Vec<f32>, public s: OS<{ count: i32; items: Vec<f32> }>) {
    this.v = v;
  }
}

export function badContainersAndClosures(alloc: Alloc): void {
  const v = makeVec(alloc);
  const st = makeStruct(alloc);
  const arr = [v];
  const obj = { st };
  const bag: Vec<f32>[] = [];
  bag.push(v);
  const m = new Map<string, Vec<f32>>();
  m.set("k", v);
  const s = new Set<Vec<f32>>();
  s.add(v);
  const capVec = (): number => v.length;
  const capStruct = (): number => st.count;
  void arr; void obj; void bag; void m; void s; void capVec; void capStruct;
}
`,
    );
    const badRes = checkFile(badFile);
    expect(badRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(badRes.diagnostics.filter((d) => d.code === "E3007").length).toBeGreaterThanOrEqual(11);
  });

  test("managed local boundary catches E3004, E3005, E3006, and E3008 at strict/rt call sites and Ref/Mut uses", () => {
    const dir = makeTempDir("triad-managed-boundary-");
    const file = join(dir, "managed-boundary.ts");
    writeFileSync(
      file,
      `
import { Vec, type Alloc, type Mut, type Ref, type Slice, type f32 } from "@kw4r3n/triad-core";

function makeVec(alloc: Alloc): Vec<f32> {
  "use owned";
  return Vec.filled<f32>(alloc, 4, 1);
}

function swapMut(a: Mut<Slice<f32>>, b: Mut<Slice<f32>>): void {
  "use rt";
  a.fill(1);
  b.fill(2);
}

function readSlice(a: Ref<Slice<f32>>): f32 {
  "use rt";
  return a.get(0);
}

export async function badAsyncBorrow(v: Ref<Vec<f32>>): Promise<void> {
  void v.length;
}

export function badReturnBorrowManaged(v: Ref<Vec<f32>>): Ref<Vec<f32>> {
  return v;
}

export function badManagedBoundary(alloc: Alloc, r: Ref<Vec<f32>>): void {
  using v = makeVec(alloc);
  // E3005: aliasing same v as (Mut, Mut)
  swapMut(v, v);
  // E3006: passing Ref to strict Mut, and mutating Ref directly
  swapMut(r, v);
  r.dispose();
  // E3008: passing temporary call result to strict Ref
  void readSlice(makeVec(alloc));
  // E3004: storing borrowSlice in local
  const escaped = v.borrowSlice(0, 2);
  void escaped;
}
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(res.diagnostics.filter((d) => d.code === "E3004").length).toBeGreaterThanOrEqual(4);
    expect(res.diagnostics.filter((d) => d.code === "E3005").length).toBe(1);
    expect(res.diagnostics.filter((d) => d.code === "E3006").length).toBe(2);
    expect(res.diagnostics.filter((d) => d.code === "E3008").length).toBe(1);
  });

  test("regression: owned ?? / ?: expressions move operands even in read position, borrowSlice bounds cannot move root, nested closure inside t.traps and top-level owned const emit E3007", () => {
    const dir = makeTempDir("triad-2a2-edge-");
    const file = join(dir, "edges.ts");
    writeFileSync(
      file,
      `
import { Vec, test, type Alloc, type Mut, type Slice, type f32, type usize } from "@kw4r3n/triad-core";
declare function hostAlloc(): Alloc;

function makeVec(alloc: Alloc): Vec<f32> {
  "use owned";
  return Vec.filled<f32>(alloc, 4, 1);
}

function consume(v: Vec<f32>): usize {
  "use owned";
  return v.length;
}

function takeMutSlice(s: Mut<Slice<f32>>): void {
  "use rt";
  s.fill(0);
}

export function badCoalesceAndTernaryRead(
  alloc: Alloc,
  opt: Vec<f32> | undefined,
  flag: boolean,
): usize {
  "use owned";
  const n1 = (opt ?? Vec.create<f32>(alloc, 2)).length;
  // opt was moved by owned '??' -> E3001!
  const n2 = opt !== undefined ? opt.length : 0;
  const v1 = Vec.create<f32>(alloc, 2);
  const v2 = Vec.create<f32>(alloc, 2);
  const n3 = (flag ? v1 : v2).length;
  // v1 was moved by owned '?:' -> E3001!
  return n1 + n2 + n3 + v1.length;
}

export function badMoveInBorrowSliceBound(alloc: Alloc): void {
  "use owned";
  const v = Vec.filled<f32>(alloc, 4, 1);
  takeMutSlice(v.borrowSlice(0, consume(v)));
}

const leakedGlobal = makeVec(hostAlloc());
export function useLeakedGlobal(): number {
  return leakedGlobal.length;
}

test("nested closure inside t.traps still rejects E3007", (t) => {
  const fn = (alloc: Alloc): void => {
    const v = makeVec(alloc);
    t.traps("T008", () => {
      const esc = (): number => v.length;
      void esc;
    });
  };
  void fn;
});
`,
    );
    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // badCoalesceAndTernaryRead: opt (x2 in ternary) + v1 -> >= 2 E3001
    expect(res.diagnostics.filter((d) => d.code === "E3001").length).toBeGreaterThanOrEqual(2);
    // badMoveInBorrowSliceBound: consume(v) while v is active -> 1 E3005
    expect(res.diagnostics.filter((d) => d.code === "E3005").length).toBe(1);
    // leakedGlobal top-level + capture in useLeakedGlobal + esc inside t.traps -> >= 3 E3007
    expect(res.diagnostics.filter((d) => d.code === "E3007").length).toBeGreaterThanOrEqual(3);
  });

  test("regression: switch case expr state, ??=/field-= move contexts, borrowSlice property-access move, and managed spread/hoisted-closure/ternary-borrow/Ref-field/managed-borrow-calls", () => {
    const dir = makeTempDir("triad-2a2-review-reg-");
    const strictFile = join(dir, "strict-reg.ts");
    writeFileSync(
      strictFile,
      `
import { OwnedStruct, Vec, type Alloc, type f32, type usize } from "@kw4r3n/triad-core";

function consume(v: Vec<f32>): usize {
  "use owned";
  return v.length;
}

export function badSwitchCaseAfterBreak(alloc: Alloc, x: usize): usize {
  "use owned";
  const v = Vec.create<f32>(alloc, 2);
  void consume(v);
  switch (x) {
    case 0:
      break;
    case v.length:
      return 1;
  }
  return 0;
}

export function badCoalesceAssignMove(alloc: Alloc, opt: Vec<f32> | undefined): usize {
  "use owned";
  let x = opt;
  const y = (x ??= Vec.create<f32>(alloc, 2));
  return (x !== undefined ? x.length : 0) + (y !== undefined ? y.length : 0);
}

export function badFieldAssignMove(alloc: Alloc): usize {
  "use owned";
  const st = OwnedStruct.create({ items: Vec.create<f32>(alloc, 2) });
  const y = (st.items = Vec.create<f32>(alloc, 3));
  return st.items.length + y.length;
}

export function badBorrowSlicePropMove(alloc: Alloc): usize {
  "use owned";
  const v = Vec.create<f32>(alloc, 4);
  return v.borrowSlice(0, consume(v)).length;
}
`,
    );
    const strictRes = checkFile(strictFile);
    expect(strictRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // badSwitchCaseAfterBreak (1 E3001) + badCoalesceAssignMove (2 E3001 on x)
    expect(strictRes.diagnostics.filter((d) => d.code === "E3001").length).toBe(3);
    // badFieldAssignMove (1 E3003)
    expect(strictRes.diagnostics.filter((d) => d.code === "E3003").length).toBe(1);
    // badBorrowSlicePropMove (1 E3005)
    expect(strictRes.diagnostics.filter((d) => d.code === "E3005").length).toBe(1);

    const managedFile = join(dir, "managed-reg.ts");
    writeFileSync(
      managedFile,
      `
import { OwnedStruct, Vec, type Alloc, type Mut, type Ref, type Slice, type f32 } from "@kw4r3n/triad-core";

function makeVec(alloc: Alloc): Vec<f32> {
  "use owned";
  return Vec.filled<f32>(alloc, 4, 1);
}

function makeStruct(alloc: Alloc): OwnedStruct<{ items: Vec<f32>; count: number }> {
  "use owned";
  return OwnedStruct.create({ items: Vec.filled<f32>(alloc, 2, 0), count: 1 });
}

export function managedReadSlice(s: Ref<Slice<f32>>): number {
  return s.length;
}

export function managedSwap(a: Mut<Vec<f32>>, b: Mut<Vec<f32>>): void {
  a.fill(1);
  b.fill(2);
}

export function okManagedBorrowOps(
  alloc: Alloc,
  st: Ref<OwnedStruct<{ items: Vec<f32>; count: number }>>,
): number {
  using v = makeVec(alloc);
  return st.count + managedReadSlice(v.borrowSlice(0, 2));
}

export function badExtractRefField(
  st: Ref<OwnedStruct<{ items: Vec<f32>; count: number }>>,
): Vec<f32> {
  return st.items;
}

export function badManagedPatterns(
  alloc: Alloc,
  flag: boolean,
  a: Ref<Vec<f32>>,
  b: Ref<Vec<f32>>,
): void {
  const st = makeStruct(alloc);
  const spreadCopy = { ...st };
  void spreadCopy;

  function hoisted(): number {
    return hv.length;
  }
  const hv = makeVec(alloc);
  void hoisted();

  const escapedTernary = flag ? a : b;
  void escapedTernary;

  managedSwap(hv, hv);
  managedSwap(makeVec(alloc), hv);
}
`,
    );
    const managedRes = checkFile(managedFile);
    expect(managedRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // badExtractRefField (st.items) + escapedTernary (a, b) -> 3 E3004 (and okManagedBorrowOps has 0!)
    expect(managedRes.diagnostics.filter((d) => d.code === "E3004").length).toBe(3);
    // managedSwap(hv, hv) -> 1 E3005
    expect(managedRes.diagnostics.filter((d) => d.code === "E3005").length).toBe(1);
    // spreadCopy ({ ...st }) + hoisted closure (hv) -> 2 E3007
    expect(managedRes.diagnostics.filter((d) => d.code === "E3007").length).toBe(2);
    // managedSwap(makeVec(alloc), hv) -> 1 E3008
    expect(managedRes.diagnostics.filter((d) => d.code === "E3008").length).toBe(1);
  });

  test("regressions: ensures/requires ownership & Mut purity (E3001/E3004/E3006/E6002) and managed bracket/const-key bypasses (E3003/E3004/E3006/E3007)", () => {
    const dir = makeTempDir("triad-boost-own-");

    // 1. Critical-3: ensures & requires ownership/purity checks
    const cFile = join(dir, "contracts-own.ts");
    writeFileSync(
      cFile,
      `
import { Vec, ensures, requires, type Alloc, type Mut, type Ref, type i32, type usize } from "@kw4r3n/triad-core";

function consumeVec(v: Vec<i32>): usize {
  "use owned";
  return v.length;
}

function mutateVec(v: Mut<Vec<i32>>): boolean {
  "use owned";
  v.push(1);
  return v.length > 0;
}

function sumVec(v: Ref<Vec<i32>>): i32 {
  "use rt";
  return v.length > 0 ? v.get(0) : 0;
}

function managedMut(v: Mut<Vec<i32>>): boolean {
  v.push(1);
  return v.length > 0;
}

// Valid: ensures reads r via Ref<T>, and valid outer non-moved var read
export function okEnsuresRef(alloc: Alloc): Vec<i32> {
  "use owned";
  ensures((r: Vec<i32>) => sumVec(r) > 0);
  return Vec.filled<i32>(alloc, 2, 3);
}

export function okEnsuresOuterLive(v: Vec<i32>): usize {
  "use owned";
  ensures((r: usize) => r === v.length);
  return v.length;
}

// Bad 1: moving r inside ensures -> E3004
export function badEnsuresMoveR(alloc: Alloc): Vec<i32> {
  "use owned";
  ensures((r: Vec<i32>) => consumeVec(r) > 0);
  return Vec.filled<i32>(alloc, 2, 1);
}

// Bad 2: passing r to Mut<T> inside ensures -> E3006 + E6002
export function badEnsuresMutR(alloc: Alloc): Vec<i32> {
  "use owned";
  ensures((r: Vec<i32>) => mutateVec(r));
  return Vec.filled<i32>(alloc, 2, 1);
}

// Bad 3: referencing outer owned param moved on return path -> E3001
export function badEnsuresMovedParam(v: Vec<i32>): Vec<i32> {
  "use owned";
  ensures((r: Vec<i32>) => r.length === v.length);
  return v;
}

// Bad 4: referencing outer owned param moved on conditional branch -> E3001
export function badEnsuresCondMoved(v: Vec<i32>, flag: boolean): i32 {
  "use owned";
  ensures((r: i32) => r >= 0 && v.length >= 0);
  if (flag) {
    void consumeVec(v);
  }
  return 1;
}

// Bad 5: requires mutating or moving owned arg -> E3006 + E6002, E3004
export function badRequires(v: Vec<i32>): usize {
  "use owned";
  requires(mutateVec(v));
  requires(consumeVec(v) > 0);
  return v.length;
}

// Bad 6: managed requires passing Mut<T> -> E6002
export function badManagedRequiresMut(v: Mut<Vec<i32>>): number {
  requires(managedMut(v));
  return v.length;
}
`,
    );
    const cRes = checkFile(cFile);
    expect(cRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // okEnsuresRef & okEnsuresOuterLive produce 0 diagnostics
    const e3001 = cRes.diagnostics.filter((d) => d.code === "E3001");
    const e3004 = cRes.diagnostics.filter((d) => d.code === "E3004");
    const e3006 = cRes.diagnostics.filter((d) => d.code === "E3006");
    const e6002 = cRes.diagnostics.filter((d) => d.code === "E6002");
    expect(e3001.length).toBe(2);
    expect(e3004.length).toBe(2);
    expect(e3006.length).toBe(2);
    expect(e6002.length).toBe(3);

    // 2. Medium-9: managed bracket & const-key bypasses for E3003/E3004/E3006/E3007
    const bFile = join(dir, "managed-brackets.ts");
    writeFileSync(
      bFile,
      `
import { OwnedStruct, Vec, type Alloc, type Ref, type i32 } from "@kw4r3n/triad-core";

function makeVec(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, 4, 1);
}

function makeSt(alloc: Alloc): OwnedStruct<{ count: i32; items: Vec<i32> }> {
  "use owned";
  return OwnedStruct.create({ count: 1, items: Vec.filled<i32>(alloc, 4, 1) });
}

export function badBrackets(
  alloc: Alloc,
  rVec: Ref<Vec<i32>>,
  rSt: Ref<OwnedStruct<{ count: i32; items: Vec<i32> }>>,
): void {
  const kBorrow = "borrowSlice" as const;
  const kPush = "push" as const;
  const kItems = "items" as const;
  const kCount = "count" as const;
  const kSet = "set" as const;

  // E3004: bracket & const-key borrowSlice escape + Ref owned field extraction
  using v = makeVec(alloc);
  const s1 = v["borrowSlice"](0, 2);
  const s2 = v[kBorrow](0, 2);
  const rItem = rSt[kItems];
  void s1; void s2; void rItem;

  // E3006: bracket & const-key mutation through Ref
  rVec["push"](1 as i32);
  rVec[kPush](1 as i32);
  rSt["items"].push(1 as i32);
  rSt[kItems].push(1 as i32);
  rSt["items"]["push"](1 as i32);
  rSt[kCount] = 2 as i32;
  rSt["count"]++;

  // E3003: const-key partial move from OwnedStruct (bracket + computed destructuring)
  using st = makeSt(alloc);
  const leaked1 = st[kItems];
  const { [kItems]: leaked2 } = st;
  void leaked1; void leaked2;

  // E3007: bracket & const-key managed container push/set
  const arr: unknown[] = [];
  arr["push"](v);
  arr[kPush](v);
  const mp = new Map<string, unknown>();
  mp[kSet]("a", v);
}
`,
    );
    const bRes = checkFile(bFile);
    expect(bRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(bRes.diagnostics.filter((d) => d.code === "E3003").length).toBe(2);
    expect(bRes.diagnostics.filter((d) => d.code === "E3004").length).toBeGreaterThanOrEqual(3);
    expect(bRes.diagnostics.filter((d) => d.code === "E3006").length).toBe(7);
    expect(bRes.diagnostics.filter((d) => d.code === "E3007").length).toBe(3);
  });

  test("regressions: contract E6002 bracket/const/union/spread bypasses and managed union-key / optional-chain ownership bypasses", () => {
    const dir = makeTempDir("triad-review-bypass-reg-");
    const cFile = join(dir, "contract-bypasses.ts");
    writeFileSync(
      cFile,
      `
import { Vec, ensures, requires, type Mut, type i32 } from "@kw4r3n/triad-core";

function mutNormal(a: i32, v: Mut<Vec<i32>>): boolean {
  v.push(a);
  return true;
}

const M_PUSH = "push" as const;

export function badContractBypasses(v: Mut<Vec<i32>>, arr: number[], cond: boolean, args: [i32, Mut<Vec<i32>>]): number {
  requires(mutNormal["call"](null, 1 as i32, v));
  requires(mutNormal["apply"](null, [1 as i32, v]));
  requires(mutNormal(...args));
  ensures(() => {
    v[M_PUSH](1 as i32);
    return true;
  });
  ensures(() => {
    v["push"].call(v, 1 as i32);
    return true;
  });
  ensures(() => {
    v.push["call"](v, 1 as i32);
    return true;
  });
  ensures(() => {
    arr[M_PUSH](1);
    return true;
  });
  ensures(() => {
    const m = cond ? "push" : "clear";
    v[m](1 as i32);
    return true;
  });
  return v.length;
}
`,
    );
    const cRes = checkFile(cFile);
    expect(cRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // 8 contract purity bypasses -> 8 E6002
    expect(cRes.diagnostics.filter((d) => d.code === "E6002").length).toBe(8);

    const mFile = join(dir, "managed-union-opt-bypasses.ts");
    writeFileSync(
      mFile,
      `
import { OwnedStruct, Vec, type Alloc, type Ref, type i32 } from "@kw4r3n/triad-core";

function makeVec(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, 4, 1);
}

export function badManagedUnionAndOptionalBypasses(
  alloc: Alloc,
  cond: boolean,
  rVec: Ref<Vec<i32>>,
  rSt: Ref<OwnedStruct<{ a: Vec<i32>; b: Vec<i32> }>>,
  rOptSt: Ref<OwnedStruct<{ items: Vec<i32> }>>,
  rPairBox: Ref<OwnedStruct<{ a: OwnedStruct<{ x: i32 }>; b: OwnedStruct<{ x: i32 }> }>>,
  maybeArr: unknown[] | undefined,
): void {
  const mVec = cond ? "push" : "clear";
  rVec[mVec](1 as i32);

  const kPair = cond ? "a" : "b";
  rSt[kPair].push(1 as i32);
  rOptSt?.items.push(1 as i32);
  rPairBox[kPair].x = 2 as i32;
  rPairBox[kPair].x++;

  const leaked = rSt[kPair];
  void leaked;

  using v = makeVec(alloc);
  const arr: unknown[] = [];
  const mArr = cond ? "push" : "unshift";
  arr[mArr](v);
  maybeArr?.push(v);
}
`,
    );
    const mRes = checkFile(mFile);
    expect(mRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    // 5 Ref mutation bypasses -> 5 E3006
    expect(mRes.diagnostics.filter((d) => d.code === "E3006").length).toBe(5);
    // 1 union-key owned field extraction from Ref -> 1 E3004
    expect(mRes.diagnostics.filter((d) => d.code === "E3004").length).toBe(1);
    // 2 managed container mutator bypasses (union key + optional chain) -> 2 E3007
    expect(mRes.diagnostics.filter((d) => d.code === "E3007").length).toBe(2);
  });

  test("regression: export default <owned> emits top-level E3007 and export default <borrow> emits E3004", () => {
    const dir = makeTempDir("triad-export-default-own-");

    const badOwnedFile = join(dir, "export-default-owned.ts");
    writeFileSync(
      badOwnedFile,
      `
import { Vec, type Alloc, type i32 } from "@kw4r3n/triad-core";
declare function hostAlloc(): Alloc;

function makeVec(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, 4, 1);
}

export default makeVec(hostAlloc());
`,
    );
    const badOwnedRes = checkFile(badOwnedFile);
    expect(badOwnedRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(badOwnedRes.diagnostics.filter((d) => d.code === "E3007").length).toBe(1);

    const badBorrowFile = join(dir, "export-default-borrow.ts");
    writeFileSync(
      badBorrowFile,
      `
import { Vec, type Alloc, type i32 } from "@kw4r3n/triad-core";
declare function hostAlloc(): Alloc;

function makeVec(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, 4, 1);
}

export default makeVec(hostAlloc()).borrowSlice(0, 2);
`,
    );
    const badBorrowRes = checkFile(badBorrowFile);
    expect(badBorrowRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(badBorrowRes.diagnostics.filter((d) => d.code === "E3004").length).toBe(1);

    const okFile = join(dir, "export-default-ok.ts");
    writeFileSync(
      okFile,
      `
export default 42;
`,
    );
    expect(checkFile(okFile).diagnostics).toEqual([]);
  });

  test("regression (#5): computed-key OwnedStruct destructuring rejected; unique symbol calls and OwnedStruct union writes allowed", () => {
    const dir = makeTempDir("triad-p1-s3-own-");

    // 1. Computed-key destructuring of OwnedStruct with owned fields (owned -> E3003, Ref/Mut -> E3004, param -> E3003)
    const compFile = join(dir, "computed-destruct.ts");
    writeFileSync(
      compFile,
      `
import { OwnedStruct, Vec, type Alloc, type Mut, type Ref, type i32 } from "@kw4r3n/triad-core";

function makeVec(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, 4, 1);
}

type Box = OwnedStruct<{ v: Vec<i32>; n: i32 }>;

export function badComputedOwned(alloc: Alloc, k: "v" | "n"): void {
  const s: Box = OwnedStruct.create({ v: makeVec(alloc), n: 1 as i32 });
  const { [k]: x } = s;
  void x;
}

export function badComputedRef(r: Ref<Box>, k: "v" | "n"): void {
  const { [k]: x } = r;
  void x;
}

export function badComputedMut(m: Mut<Box>, k: "v" | "n"): void {
  const { [k]: x } = m;
  void x;
}

export function badComputedParam(k: "v" | "n", { [k]: x }: Box): void {
  void x;
}

export function badComputedWithOwned(alloc: Alloc, k: "v" | "n"): void {
  const s: Box = OwnedStruct.create({ v: makeVec(alloc), n: 1 as i32 });
  const { [k]: x, v } = s;
  void x;
  void v;
}
`,
    );
    const compRes = checkFile(compFile);
    expect(compRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(compRes.diagnostics.filter((d) => d.code === "E3003").length).toBe(3);
    expect(compRes.diagnostics.filter((d) => d.code === "E3004").length).toBe(2);

    // 2. Non-dispose unique symbol calls through Ref must NOT trigger E3006; Symbol.dispose still does
    const symFile = join(dir, "unique-symbol-ref.ts");
    writeFileSync(
      symFile,
      `
import type { OwnedStruct, Ref, Vec, i32 } from "@kw4r3n/triad-core";

const MY_TAG = Symbol("myTag");
type Tagged = OwnedStruct<{ x: i32 }> & { readonly [MY_TAG]: () => number };

export function okUniqueSymbolCall(r: Ref<Tagged>): number {
  return r[MY_TAG]();
}

export function badDisposeSymbolCall(r: Ref<Vec<i32>>): void {
  r[Symbol.dispose]();
  r[Symbol["dispose"]]();
}
`,
    );
    const symRes = checkFile(symFile);
    expect(symRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(symRes.diagnostics.map((d) => d.code)).toEqual(["E3006", "E3006"]);

    // 3. Writing an owned field to a union of OwnedStructs must NOT trigger E3007; mixed managed union still does
    const unionWriteFile = join(dir, "union-owned-write.ts");
    writeFileSync(
      unionWriteFile,
      `
import { OwnedStruct, Vec, type Alloc, type i32 } from "@kw4r3n/triad-core";

function makeVec(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, 2, 1);
}

type A = OwnedStruct<{ tag: 1; v: Vec<i32> }>;
type B = OwnedStruct<{ tag: 2; v: Vec<i32> }>;

export function okUnionOwnedStructWrite(alloc: Alloc, s: A | B): void {
  s.v = makeVec(alloc);
  s["v"] = makeVec(alloc);
}

export function badMixedUnionWrite(alloc: Alloc, m: A | { v: Vec<i32> }): void {
  m.v = makeVec(alloc);
  m["v"] = makeVec(alloc);
}
`,
    );
    const unionWriteRes = checkFile(unionWriteFile);
    expect(unionWriteRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(unionWriteRes.diagnostics.map((d) => d.code)).toEqual(["E3007", "E3007"]);
  });
});
