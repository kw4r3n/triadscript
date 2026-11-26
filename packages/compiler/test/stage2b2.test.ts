import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { describe, expect, test } from "vitest";
import { trap } from "@triad/core";
import {
  BUNDLED_CORE_ENTRY,
  NativeBuildError,
  buildAndLoadNativeAddon,
  buildNativeAddon,
  checkFilesWithStrict,
  createTsSession,
  emitManagedJs,
  emitNodeAddonC,
  ensurePrivateCacheDir,
  loadNativeAddon,
  lowerCheckedProgramToIr,
  lowerFileToIr,
  pruneCacheDir,
  runTestFile,
} from "../src/index.ts";
import { main } from "../src/cli.ts";
import { safeRealpath } from "../src/ts-host.ts";
import { createTempDirFactory, REPO_ROOT as ROOT } from "./helpers.ts";

const CLI_PATH = join(ROOT, "packages/compiler/src/cli.ts");
const makeTempDir = createTempDirFactory("triad-2b2-");

async function runCli(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await main(
    argv,
    (s) => {
      stdout += s;
    },
    (s) => {
      stderr += s;
    },
  );
  return { code, stdout, stderr };
}

function expectNativeError(fn: () => unknown, kind: "toolchain" | "compile"): NativeBuildError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(NativeBuildError);
    const err = e as NativeBuildError;
    expect(err.kind).toBe(kind);
    expect(err.exitCode).toBe(kind === "toolchain" ? 2 : 70);
    return err;
  }
  expect.unreachable(`expected NativeBuildError(${kind}) to be thrown`);
}

describe("Stage 2B-2: native.ts cached Linux Node-API builder", () => {
  test("creates 0o700 private cache dir, caches builds atomically with zero temp leftovers, touches on hit, and prunes stale entries", () => {
    const dir = makeTempDir("triad-native-cache-");
    const tsFile = join(dir, "add.ts");
    writeFileSync(
      tsFile,
      `import type { i32 } from "@triad/core";
export function add(a: i32, b: i32): i32 {
  "use rt";
  return a + b;
}
`,
    );
    const { diagnostics, ir } = lowerFileToIr(tsFile);
    expect(diagnostics).toEqual([]);
    const cSrc = emitNodeAddonC(ir!);

    const cacheDir = join(dir, "cache", "triad-native");
    const first = buildNativeAddon(cSrc, { cacheDir });
    expect(first.cached).toBe(false);
    expect(existsSync(first.path)).toBe(true);
    expect(statSync(cacheDir).mode & 0o777).toBe(0o700);
    // Atomic temp+rename must leave no `.tmp*` files behind.
    expect(readdirSync(cacheDir).filter((n) => n.includes(".tmp"))).toEqual([]);

    // Set an old mtime on the cached artifact, then verify cache hit refreshes mtime.
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(first.path, oldTime, oldTime);
    const mtimeBefore = statSync(first.path).mtimeMs;

    const second = buildAndLoadNativeAddon(cSrc, { cacheDir });
    expect(second.cached).toBe(true);
    expect(second.path).toBe(first.path);
    expect(second.hash).toBe(first.hash);
    expect(statSync(first.path).mtimeMs).toBeGreaterThan(mtimeBefore);

    const inst = second.addon.createInstance({ trap });
    expect(inst.add!(19, 23)).toBe(42);

    // Multi-token CC string (e.g. `cc -O1`) splits cleanly and uses a distinct cache key.
    const altCc = buildNativeAddon(cSrc, { cacheDir, cc: "cc -O1" });
    expect(altCc.cached).toBe(false);
    expect(altCc.hash).not.toBe(first.hash);

    // Cache pruning: old entries beyond threshold are deleted while `keepName` and fresh entries survive.
    const pruneDir = ensurePrivateCacheDir(join(dir, "prune-cache"));
    const staleA = join(pruneDir, "stale-a.node");
    const staleTmp = join(pruneDir, "orphan.123.tmp.c");
    const keepOld = join(pruneDir, "keep-old.node");
    const fresh = join(pruneDir, "fresh.node");
    for (const p of [staleA, staleTmp, keepOld, fresh]) writeFileSync(p, "x");
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(staleA, tenDaysAgo, tenDaysAgo);
    utimesSync(staleTmp, tenDaysAgo, tenDaysAgo);
    utimesSync(keepOld, tenDaysAgo, tenDaysAgo);

    // Below threshold -> nothing pruned
    pruneCacheDir(pruneDir, "keep-old.node", { maxEntries: 10, maxAgeMs: 7 * 864e5 });
    expect(existsSync(staleA)).toBe(true);

    // Above threshold -> stale entries deleted; keepOld and fresh survive
    pruneCacheDir(pruneDir, "keep-old.node", { maxEntries: 2, maxAgeMs: 7 * 864e5 });
    expect(existsSync(staleA)).toBe(false);
    expect(existsSync(staleTmp)).toBe(false);
    expect(existsSync(keepOld)).toBe(true);
    expect(existsSync(fresh)).toBe(true);
  });

  test("distinguishes toolchain/environment errors (exit 2) from generated C compile/load failures (exit 70)", () => {
    const dir = makeTempDir("triad-native-err-");
    const cacheDir = join(dir, "cache");

    // 1. Non-Linux platform -> toolchain (exit 2)
    expectNativeError(
      () => buildNativeAddon("int x;", { platform: "darwin", cacheDir }),
      "toolchain",
    );
    expectNativeError(
      () => buildNativeAddon("int x;", { platform: "win32", cacheDir }),
      "toolchain",
    );

    // 2. Missing Node-API headers -> toolchain (exit 2)
    expectNativeError(
      () => buildNativeAddon("int x;", { nodeIncludeDir: join(dir, "no-headers"), cacheDir }),
      "toolchain",
    );

    // 3. Missing C compiler (ENOENT) & non-executable file (EACCES) & empty CC -> toolchain (exit 2)
    expectNativeError(
      () => buildNativeAddon("int x;", { cc: join(dir, "missing-cc"), cacheDir }),
      "toolchain",
    );
    const nonExec = join(dir, "not-exec-cc");
    writeFileSync(nonExec, "#!/bin/sh\nexit 0\n", { mode: 0o600 });
    expectNativeError(() => buildNativeAddon("int x;", { cc: nonExec, cacheDir }), "toolchain");
    expectNativeError(() => buildNativeAddon("int x;", { cc: "   ", cacheDir }), "toolchain");

    // 4. Insecure cache directory permissions (0o755), regular file, and symlink -> toolchain (exit 2)
    const worldReadable = join(dir, "bad-perm-cache");
    mkdirSync(worldReadable, { mode: 0o755 });
    chmodSync(worldReadable, 0o755);
    expectNativeError(() => ensurePrivateCacheDir(worldReadable), "toolchain");

    const fileCache = join(dir, "file-as-cache");
    writeFileSync(fileCache, "not a dir");
    expectNativeError(() => ensurePrivateCacheDir(fileCache), "toolchain");

    const realTarget = join(dir, "real-private");
    mkdirSync(realTarget, { mode: 0o700 });
    const symlinkCache = join(dir, "symlink-cache");
    symlinkSync(realTarget, symlinkCache);
    expectNativeError(() => ensurePrivateCacheDir(symlinkCache), "toolchain");

    // 5. Real compiler failing on broken generated C -> compile (exit 70), leaving no `.tmp*` files
    const errCompile = expectNativeError(
      () => buildNativeAddon("int broken( { return ;", { cacheDir }),
      "compile",
    );
    expect(errCompile.message).toContain("failed to compile");
    expect(readdirSync(cacheDir).filter((n) => n.includes(".tmp"))).toEqual([]);

    // 6. Invalid `.node` file in loadNativeAddon -> compile (exit 70)
    const bogusNode = join(dir, "corrupt.node");
    writeFileSync(bogusNode, "not an elf shared object");
    expectNativeError(() => loadNativeAddon(bogusNode), "compile");
  });
});

describe("Stage 2B-2: emitManagedJs bridge, sourcemap preservation, scanNode skip, and T013 single-eval", () => {
  test("bridges via __triad_native.mjs (no globalThis), skips strict/rt contract rewriting, and preserves exact line numbers & sourcemaps", () => {
    const dir = makeTempDir("triad-emit-bridge-");
    const file = join(dir, "bridge.ts");
    writeFileSync(
      file,
      [
        `import { requires, ensures, invariant, panic, i32, type i32 as I32 } from "@triad/core";`,
        ``,
        `export function strictOnlyContracts(x: I32): I32 {`,
        `  "use rt";`,
        `  requires(x >= 0);`,
        `  ensures((r: I32) => r >= x);`,
        `  let acc: I32 = 0;`,
        `  let i: I32 = 0;`,
        `  while (i < x) {`,
        `    invariant(i >= 0 && i <= x);`,
        `    acc = acc + i;`,
        `    i = i + 1;`,
        `  }`,
        `  return acc + x;`,
        `}`,
        ``,
        `export function genId<T>(x: T): T {`,
        `  "use rt";`,
        `  return x;`,
        `}`,
        ``,
        `export function managedCaller(x: I32): I32 {`,
        `  const a = strictOnlyContracts(x);`,
        `  const b = genId<I32>(a);`,
        `  if (b < 0) panic("never");`, // line 25
        `  return b;`,
        `}`,
        ``,
        `export function triggerLineCheck(): never {`,
        `  panic("line-30-panic");`, // line 30
        `}`,
        ``,
      ].join("\n"),
    );

    const strictOnlyFile = join(dir, "strict-only-no-managed-contracts.ts");
    writeFileSync(
      strictOnlyFile,
      [
        `import { requires, type i32 } from "@triad/core";`,
        `export function onlyStrict(x: i32): i32 {`,
        `  "use rt";`,
        `  requires(x > 0);`,
        `  return x + 1;`,
        `}`,
        `export function plainManaged(n: number): number {`,
        `  return n + 1;`,
        `}`,
        ``,
      ].join("\n"),
    );

    const session = createTsSession();
    try {
      // 1. File whose ONLY contracts live inside strict/rt must NOT inject `__triad_rt` import!
      const chk1 = checkFilesWithStrict([strictOnlyFile], { session });
      expect(chk1.diagnostics).toEqual([]);
      const ir1 = lowerCheckedProgramToIr([
        { host: chk1.hostsByFile.get(strictOnlyFile)!, strict: chk1.strictByFile.get(strictOnlyFile)! },
      ]);
      const em1 = emitManagedJs(chk1.hostsByFile.get(strictOnlyFile)!, strictOnlyFile, {
        native: {
          specifier: "./__triad_native.mjs",
          ir: ir1,
          strict: chk1.strictByFile.get(strictOnlyFile)!,
        },
      });
      expect(em1.code).toContain('import * as __triad_nat from "./__triad_native.mjs"');
      expect(em1.code).not.toContain("__triad_rt");
      expect(em1.code).not.toContain("globalThis.__triad_native");
      expect(em1.code).toContain('__triad_nat.inst["onlyStrict"]');

      // 2. Mixed file: verify no globalThis, generic rewrite, stub for generic decl, and exact line numbers via --enable-source-maps!
      const chk2 = checkFilesWithStrict([file], { session });
      expect(chk2.diagnostics).toEqual([]);
      const ir2 = lowerCheckedProgramToIr([
        { host: chk2.hostsByFile.get(file)!, strict: chk2.strictByFile.get(file)! },
      ]);
      const em2 = emitManagedJs(chk2.hostsByFile.get(file)!, file, {
        displayFile: file,
        sourcemap: "inline",
        native: {
          specifier: "./__triad_native.mjs",
          ir: ir2,
          strict: chk2.strictByFile.get(file)!,
        },
      });
      expect(em2.code).not.toContain("globalThis.__triad_native");
      expect(em2.code).toContain('__triad_nat.inst["strictOnlyContracts"]');
      expect(em2.code).toContain('__triad_nat.inst["genId$i32"]');
      expect(em2.code).toContain("function genId()");
      expect(em2.code).toContain("line: 30");

      // Run with Node `--enable-source-maps` to verify actual V8 sourcemap line mapping after multiline bridged strict/rt decls!
      const cSrc = emitNodeAddonC(ir2);
      const built = buildNativeAddon(cSrc, { cacheDir: join(dir, "cache") });
      writeFileSync(
        join(dir, "__triad_native.mjs"),
        [
          'import { createRequire } from "node:module";',
          `import { trap } from ${JSON.stringify(join(ROOT, "packages/core/src/index.ts"))};`,
          `const __addon = createRequire(import.meta.url)(${JSON.stringify(built.path)});`,
          "export const inst = __addon.createInstance({ trap });",
          "export const checkSliceOverlap = inst.triad_check_slice_overlap;",
          "export const run = (fn, ...args) => fn(...args);",
        ].join("\n"),
      );
      writeFileSync(join(dir, "bridge.mjs"), em2.code);
      const probe = join(dir, "probe.mjs");
      writeFileSync(
        probe,
        `import { managedCaller, triggerLineCheck } from "./bridge.mjs";
const val = managedCaller(4);
let stackLine = -1;
let posLine = -1;
try {
  triggerLineCheck();
} catch (e) {
  posLine = e.pos?.line ?? -1;
  const m = String(e.stack).match(/bridge\\.ts:(\\d+):/);
  stackLine = m ? Number(m[1]) : -1;
}
console.log(JSON.stringify({ val, posLine, stackLine }));
`,
      );
      const out = execFileSync(process.execPath, ["--enable-source-maps", probe], {
        cwd: dir,
        encoding: "utf8",
      });
      expect(JSON.parse(out.trim())).toEqual({ val: 10, posLine: 30, stackLine: 30 });
    } finally {
      session.close();
    }
  });
});

describe("Stage 2B-2: End-to-end multi-file managed <-> strict/rt execution via runTestFile and triad test CLI", () => {
  test("multi-file 1-TU (colliding names, cross-file generics, re-exports, handles, using, T008, T013 on both strict/rt and managed, single-eval, await, ASI, exact Pos)", async () => {
    const dir = makeTempDir("triad-e2e-multi-");
    const cacheDir = join(dir, "cache");
    const genFile = join(dir, "gen.ts");
    const reexportFile = join(dir, "reexport.ts");
    const modA = join(dir, "modA.ts");
    const modB = join(dir, "modB.ts");
    const managedHelper = join(dir, "managed-helper.ts");
    const ownedFile = join(dir, "use-owned-mod.ts");
    const mainFile = join(dir, "main.ts");

    writeFileSync(
      genFile,
      [
        `import { requires, type Mut, type Ref, type Slice, type usize } from "@triad/core";`,
        ``,
        `export function idGen<T>(x: T): T {`,
        `  "use rt";`,
        `  return x;`,
        `}`,
        ``,
        `export function copySliceGen<T>(dst: Mut<Slice<T>>, src: Ref<Slice<T>>): usize {`,
        `  "use rt";`,
        `  requires(dst.length === src.length);`, // line 10
        `  for (let i: usize = 0; i < dst.length; i += 1) {`,
        `    dst.set(i, src.get(i));`,
        `  }`,
        `  return dst.length;`,
        `}`,
        ``,
      ].join("\n"),
    );

    // Re-exporting a generic strict/rt function must link cleanly in ESM.
    writeFileSync(reexportFile, `export { idGen } from "./gen.ts";\n`);

    writeFileSync(
      modA,
      [
        `import { divTrunc, requires, type i32 } from "@triad/core";`,
        ``,
        `export function bump(x: i32): i32 {`,
        `  "use rt";`,
        `  requires(x >= 0);`, // line 5
        `  return x + 1;`,
        `}`,
        ``,
        `export function safeDiv(a: i32, b: i32): i32 {`,
        `  "use rt";`,
        `  return divTrunc(a, b);`, // line 11
        `}`,
        ``,
      ].join("\n"),
    );

    writeFileSync(
      modB,
      [
        `import { Arena, OwnedStruct, Pool, Vec, type Alloc, type Mut, type OwnedStruct as OS, type Pool as P, type Ref, type Slice, type Vec as V, type i32, type usize } from "@triad/core";`,
        ``,
        `export type Bag = OS<{ count: i32; items: V<i32> }>;`,
        ``,
        `// Colliding function name with modA.ts!`,
        `export function bump(x: i32): i32 {`,
        `  "use rt";`,
        `  return x + 100;`,
        `}`,
        ``,
        `export function makeVec(alloc: Alloc, n: usize, init: i32): V<i32> {`,
        `  "use owned";`,
        `  return Vec.filled<i32>(alloc, n, init);`,
        `}`,
        ``,
        `export function consumeVec(v: V<i32>): i32 {`,
        `  "use owned";`,
        `  return v.length > 0 ? v.get(0) : 0;`,
        `}`,
        ``,
        `export function makeBag(alloc: Alloc, init: i32): Bag {`,
        `  "use owned";`,
        `  const items = Vec.filled<i32>(alloc, 6, init);`,
        `  return OwnedStruct.create({ count: init, items });`,
        `}`,
        ``,
        `export function makePool(alloc: Alloc): P<i32> {`,
        `  "use owned";`,
        `  return Pool.create<i32>(alloc, 4);`,
        `}`,
        ``,
        `export function makeArena(alloc: Alloc): Arena {`,
        `  "use owned";`,
        `  return Arena.create(alloc, 256);`,
        `}`,
        ``,
        `export function addSlicesRt(dst: Mut<Slice<i32>>, src: Ref<Slice<i32>>): void {`,
        `  "use rt";`,
        `  for (let i: usize = 0; i < dst.length; i += 1) {`,
        `    dst.set(i, dst.get(i) + src.get(i));`,
        `  }`,
        `}`,
        ``,
      ].join("\n"),
    );

    // Pure-managed helper module that performs managed -> managed T013 checks on native handles passed from main.ts!
    writeFileSync(
      managedHelper,
      [
        `import { i32, type Mut, type Ref, type Slice, type Vec, type i32 as I32, type usize } from "@triad/core";`,
        ``,
        `export function managedAccum(dst: Mut<Slice<I32>>, src: Ref<Slice<I32>>): I32 {`,
        `  let sum = 0;`,
        `  for (let i: usize = 0; i < dst.length; i += 1) {`,
        `    const next = i32(dst.get(i) + src.get(i));`,
        `    dst.set(i, next);`,
        `    sum += next;`,
        `  }`,
        `  return i32(sum);`,
        `}`,
        ``,
        `export function crossFileManagedOverlap(v: Mut<Vec<I32>>, s1: usize, e1: usize, s2: usize, e2: usize): I32 {`,
        `  return managedAccum(v.borrowSlice(s1, e1), v.borrowSlice(s2, e2));`, // line 14
        `}`,
        ``,
      ].join("\n"),
    );

    // File-level "use owned" module with a default-exported strict function and its own top-level test!
    writeFileSync(
      ownedFile,
      [
        `"use owned";`,
        `import { Vec, createHostAlloc, test, type Alloc, type Test, type i32, type usize } from "@triad/core";`,
        ``,
        `export default function sumRange(alloc: Alloc, n: i32): i32 {`,
        `  const v = Vec.create<i32>(alloc, 8);`,
        `  let i: i32 = 0;`,
        `  while (i < n) {`,
        `    v.push(i + 1);`,
        `    i = i + 1;`,
        `  }`,
        `  let total: i32 = 0;`,
        `  for (let k: usize = 0; k < v.length; k += 1) {`,
        `    total = total + v.get(k);`,
        `  }`,
        `  return total;`,
        `}`,
        ``,
        `test("use-owned module test", (t: Test) => {`,
        `  const alloc = createHostAlloc();`,
        `  t.eq(sumRange(alloc, 5), 15);`,
        `});`,
        ``,
      ].join("\n"),
    );

    writeFileSync(
      mainFile,
      [
        `import { createHostAlloc, i32, test, usize, type Mut, type Ref, type Slice, type Test, type i32 as I32, type usize as Usize } from "@triad/core";`,
        `import { bump as bumpA, safeDiv } from "./modA.ts";`,
        `import * as b from "./modB.ts";`,
        `import { copySliceGen } from "./gen.ts";`,
        `import { idGen } from "./reexport.ts";`,
        `import { crossFileManagedOverlap, managedAccum } from "./managed-helper.ts";`,
        `import sumRange from "./use-owned-mod.ts";`,
        ``,
        `// Hoisted call to a local monomorphic strict/rt function declared below!`,
        `function callHoisted(x: I32): I32 {`,
        `  return localRt(x);`,
        `}`,
        ``,
        `function localRt(x: I32): I32 {`,
        `  "use rt";`,
        `  return x * 2;`,
        `}`,
        ``,
        `class SliceScaler {`,
        `  constructor(private readonly factor: number) {}`,
        `  scaleInto(dst: Mut<Slice<I32>>, src: Ref<Slice<I32>>): number {`,
        `    let sum = 0;`,
        `    for (let i: Usize = 0; i < dst.length; i += 1) {`,
        `      const v = i32(src.get(i) * this.factor);`,
        `      dst.set(i, v);`,
        `      sum += v;`,
        `    }`,
        `    return sum;`,
        `  }`,
        `}`,
        ``,
        `function takeThree(a: Ref<Slice<I32>>, b: Ref<Slice<I32>>, c: Mut<Slice<I32>>): I32 {`,
        `  c.set(0, i32(a.get(0) + b.get(0)));`,
        `  return c.get(0);`,
        `}`,
        ``,
        `test("1-TU colliding names, hoisting, first-class mono ref, generics, re-exports, and file-level use owned", (t: Test) => {`,
        `  const alloc = createHostAlloc();`,
        `  const fnRef = b.bump;`,
        `  t.eq(bumpA(i32(5)), 6);`,
        `  t.eq(b.bump(i32(5)), 105);`,
        `  t.eq(fnRef(i32(7)), 107);`,
        `  t.eq(callHoisted(i32(11)), 22);`,
        `  t.eq(idGen<I32>(i32(99)), 99);`,
        `  t.eq(idGen(idGen(i32(12))), 12);`,
        `  t.eq(sumRange(alloc, i32(4)), 10);`,
        `});`,
        ``,
        `test("handles (Vec/Pool/Arena/OwnedStruct), using disposal, t.eqSlice, and T008", (t: Test) => {`,
        `  const alloc = createHostAlloc();`,
        `  {`,
        `    using v1 = b.makeVec(alloc, 4, i32(1));`,
        `    using v2 = b.makeVec(alloc, 4, i32(1));`,
        `    v1.set(2, i32(9));`,
        `    v2.set(2, i32(9));`,
        `    t.eqSlice(v1.borrowSlice(0, 4), v2.borrowSlice(0, 4));`,
        `    t.eq(v1 === v2, false);`,
        `    // Pool + stale Handle T011`,
        `    using pool = b.makePool(alloc);`,
        `    const h = pool.insert(i32(77));`,
        `    t.ok(h !== undefined);`,
        `    if (h !== undefined) {`,
        `      t.eq(pool.get(h), 77);`,
        `      t.eq(pool.remove(h), 77);`,
        `      t.traps("T011", () => { pool.get(h); });`,
        `    }`,
        `    // Arena remaining & reset`,
        `    using arena = b.makeArena(alloc);`,
        `    t.eq(arena.remaining, 256);`,
        `    arena.reset();`,
        `    // OwnedStruct copy + owned field view + overwrite`,
        `    using bag = b.makeBag(alloc, i32(3));`,
        `    t.eq(bag.count, 3);`,
        `    bag.count = i32(8);`,
        `    t.eq(bag.count, 8);`,
        `    t.eq(bag.items.get(0), 3);`,
        `    t.traps("T008", () => { bag.items.dispose(); });`,
        `    const fresh = b.makeVec(alloc, 2, i32(55));`,
        `    bag.items = fresh;`,
        `    t.eq(bag.items.length, 2);`,
        `    t.eq(bag.items.get(0), 55);`,
        `    t.traps("T008", () => { fresh.get(0); });`,
        `  }`,
        `  // Use after move -> T008 (and using disposal after move is idempotent!)`,
        `  {`,
        `    using moved = b.makeVec(alloc, 3, i32(42));`,
        `    t.eq(b.consumeVec(moved), 42);`,
        `    t.traps("T008", () => { moved.get(0); });`,
        `  }`,
        `  // Use after explicit dispose -> T008`,
        `  {`,
        `    const d = b.makeVec(alloc, 2, i32(5));`,
        `    d.dispose();`,
        `    d.dispose();`,
        `    t.traps("T008", () => { d.get(0); });`,
        `  }`,
        `});`,
        ``,
        `test("T013 unified checks on managed->strict/rt (mono & generic) and managed->managed (direct, method+this, cross-file, OwnedStruct, 3-arg, empty, single-eval, await, ASI)", async (t: Test) => {`,
        `  const alloc = createHostAlloc();`,
        `  using v = b.makeVec(alloc, 6, i32(0));`,
        `  for (let i: Usize = 0; i < 6; i += 1) v.set(i, i32(i + 1));`,
        ``,
        `  // 1. Disjoint managed -> strict/rt (monomorphic & generic) succeed`,
        `  b.addSlicesRt(v.borrowSlice(0, 3), v.borrowSlice(3, 6));`,
        `  t.eq(v.get(0), 5);`,
        `  t.eq(v.get(2), 9);`,
        `  t.eq(copySliceGen<I32>(v.borrowSlice(0, 3), v.borrowSlice(3, 6)), 3);`,
        `  t.eq(v.get(0), 4);`,
        ``,
        `  // 2. Overlapping managed -> strict/rt (monomorphic & generic) trap T013`,
        `  t.traps("T013", () => { b.addSlicesRt(v.borrowSlice(0, 4), v.borrowSlice(2, 6)); });`,
        `  t.traps("T013", () => { copySliceGen<I32>(v.borrowSlice(1, 4), v.borrowSlice(0, 3)); });`,
        ``,
        `  // 3. Managed -> managed direct, OwnedStruct field, 3-arg ref+ref+mut, empty slice, and cross-file helper`,
        `  t.eq(managedAccum(v.borrowSlice(0, 3), v.borrowSlice(3, 6)), 30);`,
        `  t.traps("T013", () => { managedAccum(v.borrowSlice(0, 4), v.borrowSlice(3, 6)); });`,
        `  t.traps("T013", () => { crossFileManagedOverlap(v, 0, 4, 2, 6); });`,
        ``,
        `  using bag = b.makeBag(alloc, i32(2));`,
        `  t.traps("T013", () => { managedAccum(bag.items.borrowSlice(0, 4), bag.items.borrowSlice(2, 6)); });`,
        ``,
        `  // Two Ref slices may overlap each other, as long as Mut slice is disjoint; overlapping Mut traps T013`,
        `  t.eq(takeThree(v.borrowSlice(0, 3), v.borrowSlice(1, 4), v.borrowSlice(4, 6)), v.get(0) + v.get(1));`,
        `  t.traps("T013", () => { takeThree(v.borrowSlice(0, 3), v.borrowSlice(0, 2), v.borrowSlice(2, 5)); });`,
        ``,
        `  // Empty slice [2,2) does NOT overlap [0,4)`,
        `  t.eq(managedAccum(v.borrowSlice(2, 2), v.borrowSlice(0, 4)), 0);`,
        ``,
        `  // 4. Single-evaluation guarantee + method this-binding + receiver evaluated once + await in args + ASI without semicolons`,
        `  let argEvals = 0;`,
        `  let recvEvals = 0;`,
        `  const idx = (n: number): Usize => { argEvals += 1; return usize(n); };`,
        `  const scaler = new SliceScaler(3);`,
        `  const getScaler = (): SliceScaler => { recvEvals += 1; return scaler; };`,
        `  const asyncEnd = await Promise.resolve(3);`,
        `  const scaled = getScaler().scaleInto(v.borrowSlice(idx(0), idx(asyncEnd)), v.borrowSlice(idx(await Promise.resolve(3)), idx(6)));`,
        `  t.eq(argEvals, 4);`,
        `  t.eq(recvEvals, 1);`,
        `  t.eq(scaled, (v.get(3) + v.get(4) + v.get(5)) * 3);`,
        `  // ASI safety: statement without trailing semicolon immediately before T013-checked call`,
        `  const beforeAsi = 1`,
        `  managedAccum(v.borrowSlice(0, 2), v.borrowSlice(2, 4))`,
        `  t.eq(beforeAsi, 1);`,
        `});`,
        ``,
        `// Failing tests specifically to verify exact Pos propagation for C traps AND managed T013 traps!`,
        `test("exact pos: strict T004 requires", () => { bumpA(i32(-1)); });`,
        `test("exact pos: strict T007 div by zero", () => { safeDiv(i32(10), i32(0)); });`,
        `test("exact pos: generic strict T004 requires", () => {`,
        `  const alloc = createHostAlloc();`,
        `  using v = b.makeVec(alloc, 4, i32(1));`,
        `  copySliceGen<I32>(v.borrowSlice(0, 1), v.borrowSlice(1, 3));`,
        `});`,
        `test("exact pos: managed->strict T013", () => {`,
        `  const alloc = createHostAlloc();`,
        `  using v = b.makeVec(alloc, 6, i32(1));`,
        `  b.addSlicesRt(v.borrowSlice(0, 4), v.borrowSlice(2, 6));`, // line 158
        `});`,
        `test("exact pos: cross-file managed->managed T013", () => {`,
        `  const alloc = createHostAlloc();`,
        `  using v = b.makeVec(alloc, 6, i32(1));`,
        `  crossFileManagedOverlap(v, 0, 4, 2, 6);`,
        `});`,
        ``,
      ].join("\n"),
    );

    // 1. Run via runTestFile (default Entry-only tests)
    const res = await runTestFile(mainFile, { nativeOptions: { cacheDir } });
    expect(res.diagnostics).toEqual([]);
    const byName = new Map(res.results.map((r) => [r.name, r]));

    expect(
      byName.get(
        "1-TU colliding names, hoisting, first-class mono ref, generics, re-exports, and file-level use owned",
      ),
    ).toEqual({
      name: "1-TU colliding names, hoisting, first-class mono ref, generics, re-exports, and file-level use owned",
      ok: true,
    });
    expect(byName.get("handles (Vec/Pool/Arena/OwnedStruct), using disposal, t.eqSlice, and T008")?.ok).toBe(
      true,
    );
    expect(
      byName.get(
        "T013 unified checks on managed->strict/rt (mono & generic) and managed->managed (direct, method+this, cross-file, OwnedStruct, 3-arg, empty, single-eval, await, ASI)",
      )?.ok,
    ).toBe(true);

    // Exact Pos checks for C traps and managed T013 traps!
    const t004 = byName.get("exact pos: strict T004 requires")!;
    expect(t004.ok).toBe(false);
    expect(t004.trap?.code).toBe("T004");
    expect(t004.pos).toMatchObject({ file: safeRealpath(modA), line: 5 });

    const t007 = byName.get("exact pos: strict T007 div by zero")!;
    expect(t007.ok).toBe(false);
    expect(t007.trap?.code).toBe("T007");
    expect(t007.pos).toMatchObject({ file: safeRealpath(modA), line: 11 });

    const genT004 = byName.get("exact pos: generic strict T004 requires")!;
    expect(genT004.ok).toBe(false);
    expect(genT004.trap?.code).toBe("T004");
    expect(genT004.pos).toMatchObject({ file: safeRealpath(genFile), line: 10 });

    const t013Strict = byName.get("exact pos: managed->strict T013")!;
    expect(t013Strict.ok).toBe(false);
    expect(t013Strict.trap?.code).toBe("T013");
    expect(t013Strict.pos).toMatchObject({ file: mainFile, line: 158 });

    const t013Managed = byName.get("exact pos: cross-file managed->managed T013")!;
    expect(t013Managed.ok).toBe(false);
    expect(t013Managed.trap?.code).toBe("T013");
    expect(t013Managed.pos).toMatchObject({ file: safeRealpath(managedHelper), line: 14 });

    // 2. Run with `all: true` -> also runs `use-owned-mod.ts` top-level test!
    const allRes = await runTestFile(mainFile, {
      all: true,
      filter: "use-owned",
      nativeOptions: { cacheDir },
    });
    expect(allRes.diagnostics).toEqual([]);
    expect(allRes.results).toEqual([
      { file: safeRealpath(ownedFile), name: "use-owned module test", ok: true },
    ]);
  });

  test("pure-managed fast path skips native build completely even with broken CC and missing headers", async () => {
    const dir = makeTempDir("triad-pure-managed-");
    const pureFile = join(dir, "pure.ts");
    writeFileSync(
      pureFile,
      `import { requires, test, type Test } from "@triad/core";
export function add(a: number, b: number): number {
  requires(a >= 0);
  return a + b;
}
test("pure managed works without cc", (t: Test) => {
  t.eq(add(2, 3), 5);
  t.traps("T004", () => { add(-1, 2); });
});
`,
    );

    // 1. Direct runTestFile with invalid CC, non-Linux platform, and missing headers -> succeeds!
    const res = await runTestFile(pureFile, {
      backend: "c",
      nativeOptions: {
        cc: join(dir, "no-such-compiler"),
        nodeIncludeDir: join(dir, "no-such-headers"),
        platform: "win32",
        cacheDir: join(dir, "never-created-cache"),
      },
    });
    expect(res.diagnostics).toEqual([]);
    expect(res.results).toEqual([{ name: "pure managed works without cc", ok: true }]);
    expect(existsSync(join(dir, "never-created-cache"))).toBe(false);

    // 2. Real CLI subprocess with broken CC -> exit 0, zero stderr!
    const sub = spawnSync(process.execPath, [CLI_PATH, "test", "--backend=c", "--json", pureFile], {
      env: {
        ...process.env,
        CC: join(dir, "no-such-compiler"),
        XDG_CACHE_HOME: join(dir, "never-used-xdg"),
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(sub.status).toBe(0);
    expect(sub.stderr).toBe("");
    const lines = sub.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toEqual([
      { kind: "test", file: pureFile, name: "pure managed works without cc", ok: true },
      { kind: "summary", passed: 1, failed: 0 },
    ]);
    expect(existsSync(join(dir, "never-used-xdg"))).toBe(false);
  });

  test("triad test CLI subprocess: --backend=c (default & explicit), NDJSON schema, flag errors (2), missing toolchain (2), compile failure (70), and XDG_CACHE_HOME caching", async () => {
    const dir = makeTempDir("triad-cli-2b2-");
    const xdgCache = join(dir, "xdg");
    const strictTestFile = join(dir, "strict-cli.ts");
    writeFileSync(
      strictTestFile,
      [
        `import { Vec, createHostAlloc, i32, test, type Alloc, type Mut, type Ref, type Slice, type Test, type Vec as V, type i32 as I32, type usize } from "@triad/core";`,
        ``,
        `export function make(alloc: Alloc): V<I32> {`,
        `  "use owned";`,
        `  const v = Vec.create<I32>(alloc, 4);`,
        `  v.push(i32(10));`,
        `  v.push(i32(20));`,
        `  v.push(i32(30));`,
        `  v.push(i32(40));`,
        `  return v;`,
        `}`,
        ``,
        `export function sumPair<T>(xs: Ref<Slice<T>>): usize {`,
        `  "use rt";`,
        `  return xs.length;`,
        `}`,
        ``,
        `function touchBoth(a: Mut<Slice<I32>>, b: Ref<Slice<I32>>): I32 {`,
        `  a.set(0, i32(a.get(0) + b.get(0)));`,
        `  return a.get(0);`,
        `}`,
        ``,
        `test("strict cli pass", (t: Test) => {`,
        `  const alloc = createHostAlloc();`,
        `  using v = make(alloc);`,
        `  t.eq(sumPair<I32>(v.borrowSlice(0, 3)), 3);`,
        `  t.eq(touchBoth(v.borrowSlice(0, 2), v.borrowSlice(2, 4)), 40);`,
        `  t.traps("T013", () => { touchBoth(v.borrowSlice(0, 3), v.borrowSlice(1, 4)); });`,
        `});`,
        ``,
      ].join("\n"),
    );

    // 1. Default backend (c) via real subprocess -> exit 0, zero stderr, preserves exact NDJSON schema
    const run1 = spawnSync(process.execPath, [CLI_PATH, "test", "--json", strictTestFile], {
      env: { ...process.env, XDG_CACHE_HOME: xdgCache },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(run1.status).toBe(0);
    expect(run1.stderr).toBe("");
    const run1Lines = run1.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(run1Lines).toEqual([
      { kind: "test", file: strictTestFile, name: "strict cli pass", ok: true },
      { kind: "summary", passed: 1, failed: 0 },
    ]);
    const nativeCacheDir = join(xdgCache, "triad-native");
    expect(existsSync(nativeCacheDir)).toBe(true);
    expect(statSync(nativeCacheDir).mode & 0o777).toBe(0o700);
    const cachedNodes = readdirSync(nativeCacheDir).filter((n) => n.endsWith(".node"));
    expect(cachedNodes.length).toBe(1);

    // 2. Explicit --backend=c reuses the exact same cached `.node` artifact
    const run2 = spawnSync(process.execPath, [CLI_PATH, "test", "--backend=c", strictTestFile], {
      env: { ...process.env, XDG_CACHE_HOME: xdgCache },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(run2.status).toBe(0);
    expect(run2.stderr).toBe("");
    expect(run2.stdout).toContain("ok strict cli pass");
    expect(readdirSync(nativeCacheDir).filter((n) => n.endsWith(".node"))).toEqual(cachedNodes);

    // 3. Valid --backend=wasm / --backend=both succeed, and invalid --backend flags -> exit 2
    expect((await runCli(["test", "--backend=wasm", strictTestFile])).code).toBe(0);
    expect((await runCli(["test", "--backend=both", strictTestFile])).code).toBe(0);
    expect((await runCli(["test", "--backend=bogus", strictTestFile])).code).toBe(2);
    expect((await runCli(["test", "--backend=", strictTestFile])).code).toBe(2);
    expect((await runCli(["check", "--backend=c", strictTestFile])).code).toBe(2);

    // 4. Missing C toolchain (`CC=/nonexistent`) on strict/rt file -> exit 2 + TOOLCHAIN_ERROR in --json
    const missingCc = spawnSync(process.execPath, [CLI_PATH, "test", "--json", strictTestFile], {
      env: {
        ...process.env,
        CC: join(dir, "does-not-exist-cc"),
        XDG_CACHE_HOME: join(dir, "xdg-missing"),
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(missingCc.status).toBe(2);
    expect(missingCc.stdout).toBe("");
    expect(JSON.parse(missingCc.stderr.trim())).toMatchObject({
      kind: "error",
      code: "TOOLCHAIN_ERROR",
    });

    // 5. Insecure cache dir permissions -> exit 2 + TOOLCHAIN_ERROR
    const badXdg = join(dir, "bad-xdg");
    const badNativeDir = join(badXdg, "triad-native");
    mkdirSync(badNativeDir, { recursive: true, mode: 0o755 });
    chmodSync(badNativeDir, 0o755);
    const badCacheRun = spawnSync(process.execPath, [CLI_PATH, "test", "--json", strictTestFile], {
      env: { ...process.env, XDG_CACHE_HOME: badXdg },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(badCacheRun.status).toBe(2);
    expect(JSON.parse(badCacheRun.stderr.trim())).toMatchObject({
      kind: "error",
      code: "TOOLCHAIN_ERROR",
    });

    // 6. Generated C compilation failure (compiler exits non-zero) -> exit 70 + NATIVE_COMPILE_ERROR
    const fakeFailCc = join(dir, "fail-cc.sh");
    writeFileSync(fakeFailCc, "#!/bin/sh\necho 'synthetic C compile error' >&2\nexit 1\n", {
      mode: 0o700,
    });
    const compileFail = spawnSync(process.execPath, [CLI_PATH, "test", "--json", strictTestFile], {
      env: {
        ...process.env,
        CC: fakeFailCc,
        XDG_CACHE_HOME: join(dir, "xdg-fail"),
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(compileFail.status).toBe(70);
    expect(compileFail.stdout).toBe("");
    const failObj = JSON.parse(compileFail.stderr.trim()) as {
      kind: string;
      code: string;
      message: string;
    };
    expect(failObj.kind).toBe("error");
    expect(failObj.code).toBe("NATIVE_COMPILE_ERROR");
    expect(failObj.message).toContain("synthetic C compile error");
  });

  test("edge cases: project-local node_modules/@triad/core Trap realm parity, colliding anonymous default strict/rt fns, super/computed T013, generic calls inside contracts, and compile errors short-circuit native build", async () => {
    const dir = makeTempDir("triad-2b2-edges-");
    const cacheDir = join(dir, "cache");

    // 1. Project-local node_modules/@triad/core (.ts) must share Trap identity with __triad_native.mjs!
    const projDir = join(dir, "proj");
    const nmCore = join(projDir, "node_modules", "@triad", "core");
    mkdirSync(join(nmCore, "src"), { recursive: true });
    writeFileSync(
      join(nmCore, "package.json"),
      JSON.stringify({ name: "@triad/core", type: "module", exports: { ".": "./src/index.ts" } }),
    );
    writeFileSync(join(nmCore, "src", "index.ts"), readFileSync(BUNDLED_CORE_ENTRY, "utf8"));

    const anon1 = join(projDir, "anon1.ts");
    const anon2 = join(projDir, "anon2.ts");
    const app = join(projDir, "app.ts");

    writeFileSync(
      anon1,
      `"use rt";
import { requires, type i32 } from "@triad/core";
export default function (x: i32): i32 {
  requires(x > 0);
  return x + 10;
}
`,
    );
    writeFileSync(
      anon2,
      `"use rt";
import type { i32 } from "@triad/core";
export default function (x: i32): i32 {
  return x + 20;
}
`,
    );
    writeFileSync(
      app,
      `import { Vec, createHostAlloc, ensures, i32, invariant, requires, test, type Alloc, type Mut, type Ref, type Slice, type Test, type Vec as V, type i32 as I32, type usize } from "@triad/core";
import f1 from "./anon1.ts";
import f2 from "./anon2.ts";

function make(alloc: Alloc): V<I32> {
  "use owned";
  return Vec.filled<I32>(alloc, 6, i32(1));
}

function idGen<T>(x: T): T {
  "use rt";
  return x;
}

function checkedWithGenericContracts(x: I32): I32 {
  requires(idGen<I32>(x) >= 0);
  ensures((r: I32) => idGen<I32>(r) >= x);
  let i = 0;
  while (i < 2) {
    invariant(idGen<I32>(i32(i)) >= 0);
    i += 1;
  }
  return x;
}

class BaseOps {
  merge(dst: Mut<Slice<I32>>, src: Ref<Slice<I32>>): I32 {
    dst.set(0, i32(dst.get(0) + src.get(0)));
    return dst.get(0);
  }
}

class ChildOps extends BaseOps {
  runSuper(v: Mut<V<I32>>, s1: usize, e1: usize, s2: usize, e2: usize): I32 {
    return super.merge(v.borrowSlice(s1, e1), v.borrowSlice(s2, e2));
  }
}

test("local core Trap realm + colliding anonymous defaults + super/computed T013 + generic in contracts", (t: Test) => {
  t.eq(f1(i32(5)), 15);
  t.eq(f2(i32(5)), 25);
  t.traps("T004", () => { f1(i32(0)); });
  t.eq(checkedWithGenericContracts(i32(7)), 7);
  t.traps("T004", () => { checkedWithGenericContracts(i32(-1)); });

  const alloc = createHostAlloc();
  using v = make(alloc);
  const child = new ChildOps();
  t.eq(child.runSuper(v, 0, 3, 3, 6), 2);
  t.traps("T013", () => { child.runSuper(v, 0, 4, 2, 6); });
});
`,
    );

    const sub = spawnSync(process.execPath, [CLI_PATH, "test", "--json", app], {
      env: { ...process.env, XDG_CACHE_HOME: join(dir, "xdg-proj") },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(sub.status).toBe(0);
    expect(sub.stderr).toBe("");
    const parsed = sub.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsed).toEqual([
      {
        kind: "test",
        file: app,
        name: "local core Trap realm + colliding anonymous defaults + super/computed T013 + generic in contracts",
        ok: true,
      },
      { kind: "summary", passed: 1, failed: 0 },
    ]);

    // 2. Compile error in a file with strict/rt must exit 1 (diagnostics) BEFORE attempting native build (even if CC is missing).
    const badStrict = join(dir, "bad-strict.ts");
    writeFileSync(
      badStrict,
      `import type { i32 } from "@triad/core";
export function okRt(x: i32): i32 { "use rt"; return x + 1; }
export function badManaged(): number { var x = 1; return x; }
`,
    );
    const badRes = await runTestFile(badStrict, {
      nativeOptions: { cc: join(dir, "missing-cc"), cacheDir },
    });
    expect(badRes.diagnostics.some((d) => d.code === "E1001")).toBe(true);
    expect(badRes.results).toEqual([]);
  });

  test("hardening: read-only 0o500 cache dir (exit 2), CC path with spaces, Clang build, concurrent Workers, symlinked node, and emitManagedJs guards", async () => {
    const dir = makeTempDir("triad-2b2-hardening-");
    const monoTs = join(dir, "mono.ts");
    writeFileSync(
      monoTs,
      `import { divTrunc, f32, i32, rem, type f32 as F32, type i32 as I32 } from "@triad/core";
export function calc(a: I32, b: I32, c: F32): I32 {
  "use rt";
  const q = divTrunc(a, b);
  const r = rem(a, b);
  const y = f32(c + f32(0.5));
  return q + r + i32(y === f32(2.0) ? 1 : 0);
}
`,
    );
    const { diagnostics, ir } = lowerFileToIr(monoTs);
    expect(diagnostics).toEqual([]);
    const cSrc = emitNodeAddonC(ir!);

    // 1. Read-only 0o500 cache dir -> NativeBuildError("toolchain") (exit 2), NOT raw EACCES / exit 70
    const roCache = join(dir, "ro-cache");
    mkdirSync(roCache, { mode: 0o700 });
    chmodSync(roCache, 0o500);
    try {
      expectNativeError(() => buildNativeAddon(cSrc, { cacheDir: roCache }), "toolchain");
    } finally {
      chmodSync(roCache, 0o700);
    }

    // 2. Unquoted and quoted CC paths containing spaces both build cleanly
    const spDir = join(dir, "cc with spaces");
    mkdirSync(spDir);
    const spCc = join(spDir, "wrap cc.sh");
    writeFileSync(spCc, '#!/bin/sh\nexec cc "$@"\n', { mode: 0o700 });
    const unquoted = buildAndLoadNativeAddon(cSrc, { cc: spCc, cacheDir: join(dir, "cache-sp1") });
    expect(unquoted.addon.createInstance({ trap }).calc!(10, 3, 1.5)).toBe(5);
    const quoted = buildAndLoadNativeAddon(cSrc, {
      cc: `${JSON.stringify(spCc)} -O1`,
      cacheDir: join(dir, "cache-sp2"),
    });
    expect(quoted.addon.createInstance({ trap }).calc!(10, 3, 1.5)).toBe(5);

    // 3. CC=clang compatibility with NATIVE_CFLAGS (including -fexcess-precision=standard)
    const hasClang = spawnSync("clang", ["--version"], { stdio: "ignore" }).status === 0;
    if (hasClang) {
      const clangBuilt = buildAndLoadNativeAddon(cSrc, {
        cc: "clang",
        cacheDir: join(dir, "cache-clang"),
      });
      expect(clangBuilt.addon.createInstance({ trap }).calc!(10, 3, 1.5)).toBe(5);
    }

    // 4. Concurrent multi-Worker cold-cache builds of the same C source succeed atomically with zero `.tmp*` leftovers
    const coldCache = join(dir, "cold-concurrent-cache");
    const nativeModPath = join(ROOT, "packages/compiler/src/native.ts");
    const workerCode = `
      import { parentPort, workerData } from "node:worker_threads";
      import { buildAndLoadNativeAddon } from ${JSON.stringify(nativeModPath)};
      const res = buildAndLoadNativeAddon(workerData.cSrc, { cacheDir: workerData.cacheDir });
      const inst = res.addon.createInstance();
      parentPort.postMessage({ val: inst.calc(10, 3, 1.5), hash: res.hash });
    `;
    const workerResults = await Promise.all(
      Array.from({ length: 6 }, () =>
        new Promise<{ val: number; hash: string }>((resP, rejP) => {
          const w = new Worker(workerCode, {
            eval: true,
            workerData: { cSrc, cacheDir: coldCache },
          });
          w.once("message", resP);
          w.once("error", rejP);
        }),
      ),
    );
    const hashes = new Set(workerResults.map((r) => r.hash));
    expect(hashes.size).toBe(1);
    expect(workerResults.every((r) => r.val === 5)).toBe(true);
    expect(readdirSync(coldCache).filter((n) => n.includes(".tmp"))).toEqual([]);

    // 5. Symlinked node binary resolves Node-API headers via safeRealpath(process.execPath)
    const symBinDir = join(dir, "sym-bin");
    mkdirSync(symBinDir);
    const symNode = join(symBinDir, "node");
    symlinkSync(process.execPath, symNode);
    const symOut = execFileSync(
      symNode,
      [
        "-e",
        `import { buildAndLoadNativeAddon } from ${JSON.stringify(nativeModPath)};
         const built = buildAndLoadNativeAddon(${JSON.stringify(cSrc)}, { cacheDir: ${JSON.stringify(join(dir, "cache-sym"))} });
         console.log(built.addon.createInstance().calc(10, 3, 1.5));`,
      ],
      { encoding: "utf8" },
    );
    expect(symOut.trim()).toBe("5");

    // 6. Direct emitManagedJs without opts.native refuses silent JS emulation of monomorphic strict/rt fns,
    //    and includeTests: false stripping the only generic strict/rt caller does not inject __triad_nat.
    const onlyTestGen = join(dir, "only-test-gen.ts");
    writeFileSync(
      onlyTestGen,
      `import { i32, test, type Test, type i32 as I32 } from "@triad/core";
export function genOnly<T>(x: T): T { "use rt"; return x; }
export function plain(n: number): number { return n + 1; }
test("only generic caller", (t: Test) => { t.eq(genOnly<I32>(i32(1)), 1); });
`,
    );
    const session = createTsSession();
    try {
      const chkMono = checkFilesWithStrict([monoTs], { session });
      expect(() => emitManagedJs(chkMono.hostsByFile.get(monoTs)!, monoTs)).toThrow(
        /requires options\.native bridge/,
      );

      const chkGen = checkFilesWithStrict([onlyTestGen], { session });
      expect(chkGen.diagnostics).toEqual([]);
      const irGen = lowerCheckedProgramToIr([
        {
          host: chkGen.hostsByFile.get(onlyTestGen)!,
          strict: chkGen.strictByFile.get(onlyTestGen)!,
        },
      ]);
      const emStripped = emitManagedJs(chkGen.hostsByFile.get(onlyTestGen)!, onlyTestGen, {
        includeTests: false,
        native: {
          specifier: "./__triad_native.mjs",
          ir: irGen,
          strict: chkGen.strictByFile.get(onlyTestGen)!,
        },
      });
      expect(emStripped.code).not.toContain("__triad_nat");
    } finally {
      session.close();
    }
  });

  test("optional-chain short-circuiting, computed element/super/namespace T013, spread/nested/T002 args, multi-entry --all shared strict, and top-level native trap", async () => {
    const dir = makeTempDir("triad-2b2-opt-computed-");
    const cacheDir = join(dir, "cache");

    // 1. Optional-chain short-circuiting + computed element access + spread/nested/T002 + namespace bracket strict call + default generic export
    const strictMod = join(dir, "strict-mod.ts");
    writeFileSync(
      strictMod,
      `import { Vec, type Alloc, type Mut, type Ref, type Slice, type Vec as V, type i32, type usize } from "@triad/core";
export function make(alloc: Alloc): V<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, 6, 1);
}
export function addSlices(dst: Mut<Slice<i32>>, src: Ref<Slice<i32>>): void {
  "use rt";
  for (let i: usize = 0; i < dst.length; i += 1) {
    dst.set(i, dst.get(i) + src.get(i));
  }
}
`,
    );
    const anonGen = join(dir, "anon-gen.ts");
    writeFileSync(
      anonGen,
      `"use rt";
export default function <T>(x: T): T {
  return x;
}
`,
    );

    const optFile = join(dir, "opt-computed.ts");
    writeFileSync(
      optFile,
      `import { createHostAlloc, i32, test, usize, type Mut, type Ref, type Slice, type Test, type Vec as V, type i32 as I32, type usize as Usize } from "@triad/core";
import * as sm from "./strict-mod.ts";
import anonId from "./anon-gen.ts";

function accum(dst: Mut<Slice<I32>>, src: Ref<Slice<I32>>, extra = 0): I32 {
  return i32(dst.get(0) + src.get(0) + extra);
}

class Base {
  merge(dst: Mut<Slice<I32>>, src: Ref<Slice<I32>>, ...rest: number[]): I32 {
    return i32(dst.get(0) + src.get(0) + rest.length);
  }
  maybe?: (dst: Mut<Slice<I32>>, src: Ref<Slice<I32>>) => I32;
}

class Child extends Base {
  runSuperBracket(v: Mut<V<I32>>, s1: Usize, e1: Usize, s2: Usize, e2: Usize): I32 {
    return super["merge"](v.borrowSlice(s1, e1), v.borrowSlice(s2, e2));
  }
  runSuperVar(v: Mut<V<I32>>, s1: Usize, e1: Usize, s2: Usize, e2: Usize): I32 {
    const k = "merge";
    return super[k](v.borrowSlice(s1, e1), v.borrowSlice(s2, e2));
  }
}

class Wrapper {
  constructor(readonly box: Base) {}
  getBox(): Base { return this.box; }
}

function maybeBox(flag: boolean): Base | undefined { return flag ? new Base() : undefined; }
function maybeWrap(flag: boolean): Wrapper | undefined { return flag ? new Wrapper(new Base()) : undefined; }
function maybeFn(flag: boolean): ((dst: Mut<Slice<I32>>, src: Ref<Slice<I32>>) => I32) | undefined {
  return flag ? (a, b) => i32(a.get(0) + b.get(0)) : undefined;
}

test("optional-chain T013 short-circuiting & await", async (t: Test) => {
  const alloc = createHostAlloc();
  using v = sm.make(alloc);
  t.eq(anonId<I32>(i32(42)), 42);

  let evals = 0;
  const idx = (n: number): Usize => { evals += 1; return usize(n); };

  // Nullish receivers/callees MUST short-circuit without evaluating args or trapping T002/T013
  t.eq(maybeBox(false)?.merge(v.borrowSlice(idx(0), idx(99)), v.borrowSlice(idx(2), idx(6))), undefined);
  t.eq(maybeWrap(false)?.box.merge(v.borrowSlice(idx(0), idx(99)), v.borrowSlice(idx(2), idx(6))), undefined);
  t.eq(maybeWrap(false)?.getBox().merge(v.borrowSlice(idx(0), idx(99)), v.borrowSlice(idx(2), idx(6))), undefined);
  t.eq((await Promise.resolve(maybeBox(false)))?.merge(v.borrowSlice(idx(0), idx(99)), v.borrowSlice(idx(2), idx(6))), undefined);
  const b = new Base();
  t.eq(b.maybe?.(v.borrowSlice(idx(0), idx(99)), v.borrowSlice(idx(2), idx(6))), undefined);
  t.eq(maybeFn(false)?.(v.borrowSlice(idx(0), idx(99)), v.borrowSlice(idx(2), idx(6))), undefined);
  const fNull: ((a: Mut<Slice<I32>>, b: Ref<Slice<I32>>) => I32) | undefined = maybeFn(false);
  t.eq(fNull?.(v.borrowSlice(idx(0), idx(99)), v.borrowSlice(idx(2), idx(6))), undefined);
  t.eq(maybeBox(false)?.["merge"](v.borrowSlice(idx(0), idx(99)), v.borrowSlice(idx(2), idx(6))), undefined);
  t.eq(evals, 0);

  // Non-nullish optional-chain calls run T013 and preserve receiver binding
  t.eq(maybeWrap(true)?.getBox().merge(v.borrowSlice(0, 2), v.borrowSlice(2, 4)), 2);
  t.traps("T013", () => { maybeWrap(true)?.getBox().merge(v.borrowSlice(0, 4), v.borrowSlice(2, 6)); });
  t.eq(maybeFn(true)?.(v.borrowSlice(0, 2), v.borrowSlice(2, 4)), 2);
  t.traps("T013", () => { maybeFn(true)?.(v.borrowSlice(0, 4), v.borrowSlice(2, 6)); });
  t.eq(maybeBox(true)?.["merge"](v.borrowSlice(0, 2), v.borrowSlice(2, 4)), 2);
  t.traps("T013", () => { maybeBox(true)?.["merge"](v.borrowSlice(0, 4), v.borrowSlice(2, 6)); });
  // Direct await inside optional-chain argument
  t.eq(maybeBox(true)?.merge(v.borrowSlice(0, await Promise.resolve(2)), v.borrowSlice(2, 4)), 2);
});

test("computed element access, super[k], namespace bracket strict, spread args, nested T013, and T002 arg", (t: Test) => {
  const alloc = createHostAlloc();
  using v = sm.make(alloc);

  const ops = {
    factor: 10,
    merge(dst: Mut<Slice<I32>>, src: Ref<Slice<I32>>): I32 {
      return i32(dst.get(0) + src.get(0) + this.factor);
    },
  };
  let keyEvals = 0;
  const k = "merge";
  const getKey = (): "merge" => { keyEvals += 1; return "merge"; };
  t.eq(ops["merge"](v.borrowSlice(0, 2), v.borrowSlice(2, 4)), 12);
  t.eq(ops[k](v.borrowSlice(0, 2), v.borrowSlice(2, 4)), 12);
  t.eq(ops[getKey()](v.borrowSlice(0, 2), v.borrowSlice(2, 4)), 12);
  t.eq(keyEvals, 1);
  t.traps("T013", () => { ops["merge"](v.borrowSlice(0, 4), v.borrowSlice(2, 6)); });
  t.traps("T013", () => { ops[k](v.borrowSlice(0, 4), v.borrowSlice(2, 6)); });

  const ch = new Child();
  t.eq(ch.runSuperBracket(v, 0, 2, 2, 4), 2);
  t.traps("T013", () => { ch.runSuperBracket(v, 0, 4, 2, 6); });
  t.eq(ch.runSuperVar(v, 0, 2, 2, 4), 2);
  t.traps("T013", () => { ch.runSuperVar(v, 0, 4, 2, 6); });

  // Namespace bracket call to strict/rt function
  sm["addSlices"](v.borrowSlice(0, 3), v.borrowSlice(3, 6));
  t.eq(v.get(0), 2);
  t.traps("T013", () => { sm["addSlices"](v.borrowSlice(0, 4), v.borrowSlice(2, 6)); });

  // Spread args + nested T013 + T002 before T013 (v is now [2, 2, 2, 1, 1, 1])
  const rest = [10, 20, 30];
  t.eq(ch.merge(v.borrowSlice(0, 2), v.borrowSlice(2, 4), ...rest), 7);
  t.traps("T013", () => { ch.merge(v.borrowSlice(0, 4), v.borrowSlice(2, 6), ...rest); });
  t.traps("T002", () => { accum(v.borrowSlice(0, 4), v.borrowSlice(2, 99)); });
  t.eq(accum(v.borrowSlice(0, 2), v.borrowSlice(2, 4), accum(v.borrowSlice(1, 3), v.borrowSlice(3, 5))), 7);
  t.traps("T013", () => { accum(v.borrowSlice(0, 2), v.borrowSlice(2, 4), accum(v.borrowSlice(1, 4), v.borrowSlice(2, 5))); });
});
`,
    );
    const optRes = await runTestFile(optFile, { nativeOptions: { cacheDir } });
    expect(optRes.diagnostics).toEqual([]);
    expect(optRes.results).toEqual([
      { name: "optional-chain T013 short-circuiting & await", ok: true },
      {
        name: "computed element access, super[k], namespace bracket strict, spread args, nested T013, and T002 arg",
        ok: true,
      },
    ]);

    // 2. Multi-entry `triad test --all e1.ts e2.ts` sharing a strict/rt module deduplicates shared tests cleanly
    const shared = join(dir, "shared-strict.ts");
    const e1 = join(dir, "e1.ts");
    const e2 = join(dir, "e2.ts");
    writeFileSync(
      shared,
      `import { i32, test, type Test, type i32 as I32 } from "@triad/core";
export function dbl(x: I32): I32 { "use rt"; return x * 2; }
export function echo<T>(x: T): T { "use rt"; return x; }
test("shared strict test", (t: Test) => { t.eq(dbl(i32(3)), 6); t.eq(echo<I32>(i32(9)), 9); });
`,
    );
    writeFileSync(
      e1,
      `import { i32, test, type Test, type i32 as I32 } from "@triad/core";
import { dbl, echo } from "./shared-strict.ts";
test("e1 test", (t: Test) => { t.eq(dbl(i32(4)), 8); t.eq(echo<I32>(i32(10)), 10); });
`,
    );
    writeFileSync(
      e2,
      `import { i32, test, type Test, type i32 as I32 } from "@triad/core";
import { dbl } from "./shared-strict.ts";
test("e2 test", (t: Test) => { t.eq(dbl(i32(5)), 10); });
`,
    );
    const allCli = await runCli(["test", "--all", "--json", e1, e2]);
    expect(allCli.code).toBe(0);
    expect(allCli.stderr).toBe("");
    const allItems = allCli.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(allItems.filter((x) => x.kind === "test").map((x) => x.name)).toEqual([
      "shared strict test",
      "e1 test",
      "e2 test",
    ]);
    expect(allItems.at(-1)).toEqual({ kind: "summary", passed: 3, failed: 0 });

    // 3. Top-level (module-load) native trap reports <module> failure with exact Pos and exit 1
    const topTrap = join(dir, "top-trap.ts");
    writeFileSync(
      topTrap,
      `import { i32, requires, test, type Test, type i32 as I32 } from "@triad/core";
function mustPos(x: I32): I32 {
  "use rt";
  requires(x > 0);
  return x;
}
const boom = mustPos(i32(-5));
test("unreachable", (t: Test) => { t.eq(boom, 1); });
`,
    );
    const trapCli = await runCli(["test", "--json", topTrap]);
    expect(trapCli.code).toBe(1);
    expect(trapCli.stderr).toBe("");
    const trapItems = trapCli.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(trapItems[0]).toMatchObject({
      kind: "test",
      file: topTrap,
      name: "<module>",
      ok: false,
      trap: "T004",
      pos: { file: safeRealpath(topTrap), line: 4, col: 3 },
    });
    expect(trapItems[1]).toEqual({ kind: "summary", passed: 0, failed: 1 });
  });
});
