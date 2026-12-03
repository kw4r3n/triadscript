import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import {
  BUNDLED_CORE_ENTRY,
  checkFile,
  checkFiles,
  clearHeaderCheckCache,
  createTsSession,
  explainCode,
  queryFile,
} from "../src/index.ts";
import { safeRmSync } from "./helpers.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "../../..");
const TSC_BIN = join(ROOT, "node_modules/typescript/bin/tsc");

const tempDirs: string[] = [];
const origPkgConfigPath = process.env.PKG_CONFIG_PATH;

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

/** Creates a temp pkg-config `.pc` + real C header directory for deterministic headercheck tests. */
function makeFakeCPkg(
  dir: string,
  pkgName = "triad_fake_3a",
  headerName = "fake3a.h",
  headerBody?: string,
): { readonly pcDir: string; readonly incDir: string; readonly headerPath: string } {
  const incDir = join(dir, "include");
  const pcDir = join(dir, "pkgconfig");
  mkdirSync(incDir, { recursive: true });
  mkdirSync(pcDir, { recursive: true });
  const headerPath = join(incDir, headerName);
  writeFileSync(
    headerPath,
    headerBody ??
      `#ifndef FAKE3A_H
#define FAKE3A_H
#include <stdint.h>
#include <stdbool.h>
#include <stddef.h>

typedef struct FakeOpaque FakeOpaque;
typedef struct FakePoint {
  int32_t x;
  int32_t y;
  double weight;
} FakePoint;

typedef struct FakeIncomplete FakeIncomplete;

#define FAKE_MAX 100
#define FAKE_BIG 300
#define FAKE_FLAG 1
#define FAKE_PI 3.14159

int32_t fake_add(int32_t a, int32_t b);
size_t fake_len(const int32_t *ptr, size_t n);
FakeOpaque *fake_open(int32_t mode);
void fake_close(FakeOpaque *h);
int32_t fake_apply(int32_t (*cb)(int32_t, int32_t), int32_t a, int32_t b);
FakePoint fake_make_point(int32_t x, int32_t y, double weight);
void fake_touch_point(FakePoint *p);
#endif
`,
  );
  writeFileSync(
    join(pcDir, `${pkgName}.pc`),
    `Name: ${pkgName}
Description: Fake C test package for TriadScript Slice 3A
Version: 1.0.0
Cflags: -I${incDir.replaceAll("\\", "/")}
Libs:
`,
  );
  return { pcDir, incDir, headerPath };
}

afterEach(() => {
  if (origPkgConfigPath === undefined) delete process.env.PKG_CONFIG_PATH;
  else process.env.PKG_CONFIG_PATH = origPkgConfigPath;
  clearHeaderCheckCache();
  while (tempDirs.length > 0) {
    safeRmSync(tempDirs.pop()!);
  }
});

describe("Stage 3A: C FFI frontend, *.c.d.ts, headercheck, unsafe, cCallRt, Resource, Ptr.box, query", () => {
  test("stock unmodified tsc --noEmit passes with zero squiggles on full Slice 3A surface (and rejects ConstPtr -> Ptr)", () => {
    const dir = makeTempDir("triad-3a-tsc-");
    const pkg = makeFakeCPkg(dir);
    process.env.PKG_CONFIG_PATH = pkg.pcDir;

    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2024",
            lib: ["ES2024", "ESNext.Disposable"],
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noEmit: true,
            noUncheckedIndexedAccess: true,
            exactOptionalPropertyTypes: true,
            allowImportingTsExtensions: true,
            types: [],
            paths: {
              "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY],
            },
          },
          include: ["*.ts", "*.c.d.ts"],
        },
        null,
        2,
      ),
    );

    writeFileSync(
      join(dir, "fake3a.c.d.ts"),
      `declare module "c:triad_fake_3a:fake3a.h" {
  import type { CStruct, CType, ConstPtr, Ffi, Ptr, f64, i32, usize } from "@kw4r3n/triad-core";

  export type FakePoint = CStruct<{
    x: i32;
    y: i32;
    weight: f64;
  }>;

  export const FAKE_MAX: i32;
  export const FAKE_FLAG: boolean;
  export const FAKE_PI: f64;

  export function fake_add(ffi: Ffi, a: i32, b: i32): i32;
  export function fake_len(ffi: Ffi, ptr: ConstPtr<i32>, n: usize): usize;
  export function fake_open(ffi: Ffi, mode: i32): Ptr<CType<"FakeOpaque">>;
  export function fake_close(ffi: Ffi, h: Ptr<CType<"FakeOpaque">>): void;
  export function fake_apply(ffi: Ffi, cb: Ptr<(a: i32, b: i32) => i32>, a: i32, b: i32): i32;
  export function fake_make_point(ffi: Ffi, x: i32, y: i32, weight: f64): FakePoint;
  export function fake_touch_point(ffi: Ffi, p: Ptr<FakePoint>): void;
}
`,
    );

    const appPath = join(dir, "app.ts");
    writeFileSync(
      appPath,
      `import {
  CHandle,
  OwnedStruct,
  Ptr,
  Resource,
  Vec,
  cCallRt,
  cfn,
  i32,
  test,
  usize,
  type Alloc,
  type CType,
  type ConstPtr,
  type Ffi,
  type Ref,
  type Test,
} from "@kw4r3n/triad-core";
import {
  FAKE_FLAG,
  FAKE_MAX,
  FAKE_PI,
  fake_add,
  fake_apply,
  fake_close,
  fake_len,
  fake_make_point,
  fake_open,
  fake_touch_point,
  type FakePoint,
} from "c:triad_fake_3a:fake3a.h";

function rtAdd(a: i32, b: i32): i32 {
  "use rt";
  return a + b;
}

function rtCallC(a: i32, b: i32): i32 {
  "use rt";
  "use unsafe";
  return cCallRt(fake_add, a, b);
}

function dropOpaque(ffi: Ffi, p: Ptr<CType<"FakeOpaque">>): void {
  "use owned";
  "use unsafe";
  if (!p.isNull()) {
    fake_close(ffi, p);
  }
}

function dropVec(v: Vec<i32>): void {
  "use owned";
  const _n: usize = v.length;
  void _n;
}

export function openSafe(ffi: Ffi): CHandle<CType<"FakeOpaque">> {
  "use owned";
  "use unsafe";
  using raw = Resource.ownWith(fake_open(ffi, i32(1)), ffi, dropOpaque);
  const p = raw.take();
  return CHandle.create(p);
}

export function closeSafe(ffi: Ffi, h: CHandle<CType<"FakeOpaque">>): void {
  "use owned";
  "use unsafe";
  const p = h.get();
  if (!p.isNull()) {
    fake_close(ffi, p);
  }
}

export function readConstPtr(p: ConstPtr<i32>): i32 {
  "use owned";
  "use unsafe";
  return p.read();
}

export function exerciseAll(alloc: Alloc, ffi: Ffi): i32 {
  "use unsafe";
  "use owned";
  const sz: usize = Ptr.sizeOf<CType<"FakePoint">>();
  const pNull: Ptr<void> = Ptr.null<void>();
  const boxedNum: Ptr<i32> = Ptr.box(alloc, i32(42));
  // Ptr<i32> coerces to ConstPtr<i32>
  const len: usize = fake_len(ffi, boxedNum, usize(1));
  const readBack: i32 = readConstPtr(boxedNum);
  const unboxedNum: i32 = boxedNum.unbox();

  // Decision 5: Ptr.box supports all Native value types (Vec, OwnedStruct, CHandle)
  const v: Vec<i32> = Vec.create<i32>(alloc, usize(4));
  const boxedVec: Ptr<Vec<i32>> = Ptr.box(alloc, v);
  const unboxedVec: Vec<i32> = boxedVec.unbox();
  using rVec = Resource.own(unboxedVec, dropVec);
  const _vLen: usize = rVec.borrow().length;

  const pt: FakePoint = fake_make_point(ffi, i32(1), i32(2), FAKE_PI);
  const pt2: FakePoint = { x: pt.x + FAKE_MAX, y: pt.y, weight: pt.weight };
  const boxedPt: Ptr<FakePoint> = Ptr.box(alloc, pt2);
  fake_touch_point(ffi, boxedPt);
  const outPt: FakePoint = boxedPt.unbox();

  const cb = cfn(rtAdd);
  const cbUnsafe = cfn(rtCallC);
  const applied = fake_apply(ffi, cb, i32(3), i32(4)) + fake_apply(ffi, cbUnsafe, i32(1), i32(2));
  const direct = fake_add(ffi, readBack, unboxedNum);
  const rtOk = FAKE_FLAG && !pNull.isNull() ? i32(0) : i32(1);
  void sz;
  void len;
  void _vLen;
  return direct + applied + outPt.x + rtOk;
}

type BoxedOwned = OwnedStruct<{ readonly v: Vec<i32>; readonly h: CHandle<CType<"FakeOpaque">> }>;

export function boxOwnedStruct(alloc: Alloc, ffi: Ffi): usize {
  "use owned";
  "use unsafe";
  const s: BoxedOwned = OwnedStruct.create({ v: Vec.create<i32>(alloc, usize(2)), h: openSafe(ffi) });
  const p: Ptr<BoxedOwned> = Ptr.box(alloc, s);
  const out: BoxedOwned = p.unbox();
  const n: usize = out.v.length;
  if (!out.h.get().isNull()) {
    fake_close(ffi, out.h.get());
  }
  return n;
}

export function borrowCHandle(h: Ref<CHandle<CType<"FakeOpaque">>>): boolean {
  "use owned";
  "use unsafe";
  return h.get().isNull();
}

test("ffi capability available in Test", (t: Test) => {
  const ffi: Ffi = t.ffi();
  const h = openSafe(ffi);
  closeSafe(ffi, h);
  t.ok(true);
});
`,
    );

    // 1. Unmodified stock tsc --noEmit: 0 red squiggles!
    const tscRes = spawnSync(process.execPath, [TSC_BIN, "-p", join(dir, "tsconfig.json"), "--noEmit"], {
      cwd: dir,
      encoding: "utf8",
    });
    expect(tscRes.stderr).toBe("");
    expect(tscRes.stdout).toBe("");
    expect(tscRes.status).toBe(0);

    // 2. TriadScript overlay + strict + headercheck: 0 diagnostics!
    const checked = checkFile(appPath, { tsconfigPath: join(dir, "tsconfig.json") });
    expect(checked.diagnostics).toEqual([]);

    // 3. Negative stock tsc check: ConstPtr<i32> MUST NOT be assignable to Ptr<i32>
    const badConstPtr = join(dir, "bad-constptr.ts");
    writeFileSync(
      badConstPtr,
      `import type { ConstPtr, Ptr, i32 } from "@kw4r3n/triad-core";
export function bad(cp: ConstPtr<i32>): Ptr<i32> {
  return cp;
}
`,
    );
    const badTsc = spawnSync(process.execPath, [TSC_BIN, "-p", join(dir, "tsconfig.json"), "--noEmit"], {
      cwd: dir,
      encoding: "utf8",
    });
    expect(badTsc.status).not.toBe(0);
    expect(badTsc.stdout).toMatch(/TS2322|TS2739/);
  });

  test("headercheck anchors E2009 to exact *.c.d.ts declarations and Ptr.sizeOf call sites, includes ccStderr, and tracks PKG_CONFIG_PATH changes", () => {
    const dir = makeTempDir("triad-3a-hc-");
    const pkg = makeFakeCPkg(dir);
    process.env.PKG_CONFIG_PATH = pkg.pcDir;

    const cdeclPath = join(dir, "bad.c.d.ts");
    writeFileSync(
      cdeclPath,
      `declare module "c:triad_fake_3a:fake3a.h" {
  import type { CStruct, Ffi, f32, i32, u8 } from "@kw4r3n/triad-core";

  export type FakePoint = CStruct<{
    x: i32;
    y: i32;
    weight: f32;
  }>;

  export const FAKE_BIG: u8;
  export function fake_add(ffi: Ffi, a: f32, b: f32): f32;
}
`,
    );

    const appPath = join(dir, "app.ts");
    writeFileSync(
      appPath,
      `import { Ptr, f32, type CType, type Ffi, type usize } from "@kw4r3n/triad-core";
import { FAKE_BIG, fake_add, type FakePoint } from "c:triad_fake_3a:fake3a.h";

export function run(ffi: Ffi, p: FakePoint): usize {
  "use owned";
  "use unsafe";
  void fake_add(ffi, f32(1), f32(2));
  void FAKE_BIG;
  void p;
  return Ptr.sizeOf<CType<"FakeIncomplete">>();
}
`,
    );

    const res = checkFile(appPath);
    const e2009s = res.diagnostics.filter((d) => d.code === "E2009");
    expect(e2009s.length).toBeGreaterThanOrEqual(4);

    const fnDiag = e2009s.find((d) => d.message.includes("fake_add"));
    expect(fnDiag?.file).toBe(cdeclPath);
    expect(fnDiag?.range.start.line).toBe(11);
    expect(typeof fnDiag?.data?.ccStderr).toBe("string");

    const constDiag = e2009s.find((d) => d.message.includes("FAKE_BIG"));
    expect(constDiag?.file).toBe(cdeclPath);
    expect(constDiag?.range.start.line).toBe(10);

    const structDiag = e2009s.find((d) => d.message.includes("FakePoint"));
    expect(structDiag?.file).toBe(cdeclPath);

    const sizeOfDiag = e2009s.find((d) => d.message.includes("FakeIncomplete"));
    expect(sizeOfDiag?.file).toBe(appPath);
    expect(sizeOfDiag?.range.start.line).toBe(10);

    // PKG_CONFIG_PATH cache invalidation without calling clearHeaderCheckCache():
    const dir2 = makeTempDir("triad-3a-pkg-env-");
    const pkg2 = makeFakeCPkg(dir2, "triad_env_pkg", "envhdr.h", `int32_t env_ok(int32_t x);\n#include <stdint.h>\n`);
    writeFileSync(
      join(dir2, "env.c.d.ts"),
      `declare module "c:triad_env_pkg:envhdr.h" {
  import type { Ffi, i32 } from "@kw4r3n/triad-core";
  export function env_ok(ffi: Ffi, x: i32): i32;
}
`,
    );
    const envApp = join(dir2, "main.ts");
    writeFileSync(
      envApp,
      `import { i32, type Ffi } from "@kw4r3n/triad-core";
import { env_ok } from "c:triad_env_pkg:envhdr.h";
export function f(ffi: Ffi): i32 {
  "use owned";
  "use unsafe";
  return env_ok(ffi, i32(1));
}
`,
    );

    // First check with wrong PKG_CONFIG_PATH -> E2009 ("pkg-config does not know")
    process.env.PKG_CONFIG_PATH = join(dir2, "empty-pc");
    const missRes = checkFile(envApp);
    expect(missRes.diagnostics.some((d) => d.code === "E2009" && d.file.endsWith("env.c.d.ts"))).toBe(true);

    // Update PKG_CONFIG_PATH WITHOUT clearHeaderCheckCache() -> immediately succeeds!
    process.env.PKG_CONFIG_PATH = pkg2.pcDir;
    const hitRes = checkFile(envApp);
    expect(hitRes.diagnostics).toEqual([]);
  });

  test("multi-*.c.d.ts merging for same spec succeeds when disjoint and anchors E7002 on duplicate symbol", () => {
    const dir = makeTempDir("triad-3a-merge-");
    const pkg = makeFakeCPkg(dir);
    process.env.PKG_CONFIG_PATH = pkg.pcDir;

    const part1 = join(dir, "part1.c.d.ts");
    const part2 = join(dir, "part2.c.d.ts");
    writeFileSync(
      part1,
      `declare module "c:triad_fake_3a:fake3a.h" {
  import type { CStruct, Ffi, f64, i32 } from "@kw4r3n/triad-core";
  export type FakePoint = CStruct<{ x: i32; y: i32; weight: f64 }>;
  export function fake_add(ffi: Ffi, a: i32, b: i32): i32;
}
`,
    );
    writeFileSync(
      part2,
      `declare module "c:triad_fake_3a:fake3a.h" {
  import type { Ffi, f64, i32 } from "@kw4r3n/triad-core";
  export const FAKE_MAX: i32;
  export function fake_make_point(ffi: Ffi, x: i32, y: i32, weight: f64): FakePoint;
}
`,
    );
    const appPath = join(dir, "main.ts");
    writeFileSync(
      appPath,
      `import { i32, type Ffi } from "@kw4r3n/triad-core";
import { FAKE_MAX, fake_add, fake_make_point } from "c:triad_fake_3a:fake3a.h";
export function run(ffi: Ffi): i32 {
  "use owned";
  "use unsafe";
  const p = fake_make_point(ffi, i32(1), i32(2), 3.0);
  return fake_add(ffi, p.x, FAKE_MAX);
}
`,
    );

    const ok = checkFile(appPath);
    expect(ok.diagnostics).toEqual([]);

    // Now duplicate `fake_add` in part2.c.d.ts -> E7002 anchored to part2.c.d.ts!
    writeFileSync(
      part2,
      `declare module "c:triad_fake_3a:fake3a.h" {
  import type { Ffi, i32 } from "@kw4r3n/triad-core";
  export const FAKE_MAX: i32;
  export function fake_add(ffi: Ffi, a: i32, b: i32): i32;
}
`,
    );
    const dupApp = join(dir, "dup.ts");
    writeFileSync(
      dupApp,
      `import { i32, type Ffi } from "@kw4r3n/triad-core";
import { FAKE_MAX, fake_add } from "c:triad_fake_3a:fake3a.h";
export function run(ffi: Ffi): i32 {
  "use owned";
  "use unsafe";
  return fake_add(ffi, i32(1), FAKE_MAX);
}
`,
    );
    const dup = checkFile(dupApp);
    const e7002 = dup.diagnostics.find((d) => d.code === "E7002");
    expect(e7002).toBeDefined();
    expect(e7002?.file).toBe(part2);
    expect(e7002?.range.start.line).toBe(4);
  });

  test("multi-directory virtual project auto-discovers *.c.d.ts across local import graph and tracks invalidateFiles", () => {
    const dir = makeTempDir("triad-3a-vproj-");
    const subDir = join(dir, "ffi");
    mkdirSync(subDir, { recursive: true });
    const pkg = makeFakeCPkg(dir);
    process.env.PKG_CONFIG_PATH = pkg.pcDir;

    const cdeclPath = join(subDir, "fake.c.d.ts");
    writeFileSync(
      cdeclPath,
      `declare module "c:triad_fake_3a:fake3a.h" {
  import type { Ffi, i32 } from "@kw4r3n/triad-core";
  export function fake_add(ffi: Ffi, a: i32, b: i32): i32;
}
`,
    );
    const wrapPath = join(subDir, "wrap.ts");
    writeFileSync(
      wrapPath,
      `import type { Ffi, i32 } from "@kw4r3n/triad-core";
import { fake_add } from "c:triad_fake_3a:fake3a.h";
export function safeAdd(ffi: Ffi, a: i32, b: i32): i32 {
  "use owned";
  "use unsafe";
  return fake_add(ffi, a, b);
}
`,
    );
    const entryPath = join(dir, "entry.ts");
    writeFileSync(
      entryPath,
      `import { i32, type Ffi } from "@kw4r3n/triad-core";
import { safeAdd } from "./ffi/wrap.ts";
export function main(ffi: Ffi): i32 {
  "use owned";
  return safeAdd(ffi, i32(10), i32(20));
}
`,
    );

    const session = createTsSession();
    try {
      // 1. Entry in root dir discovers `ffi/fake.c.d.ts` via `./ffi/wrap.ts` import graph!
      const res1 = checkFiles([entryPath, wrapPath], { session });
      expect(res1.diagnostics).toEqual([]);

      // 2. Edit `ffi/fake.c.d.ts` to have wrong signature -> invalidateFiles -> E2009!
      writeFileSync(
        cdeclPath,
        `declare module "c:triad_fake_3a:fake3a.h" {
  import type { Ffi, f64, i32 } from "@kw4r3n/triad-core";
  export function fake_add(ffi: Ffi, a: f64, b: i32): i32;
}
`,
      );
      session.invalidateFiles([cdeclPath]);
      const res2 = checkFiles([entryPath, wrapPath], { session });
      expect(res2.diagnostics.some((d) => d.code === "E2009" && d.file === cdeclPath)).toBe(true);

      // 3. Delete `ffi/fake.c.d.ts` -> invalidateFiles -> TS2307 module not found!
      unlinkSync(cdeclPath);
      session.invalidateFiles([cdeclPath]);
      const res3 = checkFiles([entryPath, wrapPath], { session });
      expect(res3.diagnostics.some((d) => d.code === "TS2307")).toBe(true);
    } finally {
      session.close();
    }
  });

  test("enforces E1009, E7002, E4007, E4008, E4001, E3001, E3002, E3004, E4005, and E6002 across FFI, Ptr.box, and Resource", () => {
    const dir = makeTempDir("triad-3a-diags-");
    const pkg = makeFakeCPkg(dir);
    process.env.PKG_CONFIG_PATH = pkg.pcDir;

    writeFileSync(
      join(dir, "fake.c.d.ts"),
      `declare module "c:triad_fake_3a:fake3a.h" {
  import type { CStruct, CType, ConstPtr, Ffi, Ptr, i32, f64 } from "@kw4r3n/triad-core";
  export type FakePoint = CStruct<{ x: i32; y: i32; weight: f64 }>;
  export const FAKE_MAX: i32;
  export function fake_add(ffi: Ffi, a: i32, b: i32): i32;
  export function fake_open(ffi: Ffi, mode: i32): Ptr<CType<"FakeOpaque">>;
  export function fake_close(ffi: Ffi, h: Ptr<CType<"FakeOpaque">>): void;
}
`,
    );

    // 1. E1009: misplaced "use unsafe" (file top, managed fn, duplicate)
    const e1009File = join(dir, "e1009.ts");
    writeFileSync(
      e1009File,
      `"use unsafe";
export function managedUnsafe(): number {
  "use unsafe";
  return 1;
}
export function dupUnsafe(): number {
  "use owned";
  "use unsafe";
  "use unsafe";
  return 1;
}
`,
    );
    const r1009 = checkFile(e1009File);
    expect(r1009.diagnostics.filter((d) => d.code === "E1009").length).toBe(3);

    // 2. E7002: declare module "c:..." in .ts, re-exporting c: module, top-level import in *.c.d.ts
    const e7002File = join(dir, "e7002.ts");
    writeFileSync(
      e7002File,
      `declare module "c:triad_fake_3a:fake3a.h" {
  export const X: number;
}
import { fake_add } from "c:triad_fake_3a:fake3a.h";
export { fake_add };
export { FAKE_MAX } from "c:triad_fake_3a:fake3a.h";
`,
    );
    const r7002 = checkFile(e7002File);
    expect(r7002.diagnostics.filter((d) => d.code === "E7002").length).toBeGreaterThanOrEqual(3);

    const dirBadCdecl = makeTempDir("triad-3a-bad-cdecl-");
    const badCdecl = join(dirBadCdecl, "bad.c.d.ts");
    writeFileSync(
      badCdecl,
      `import type { i32, Ffi, Ptr, usize } from "@kw4r3n/triad-core";
declare module "c:triad_fake_3a:fake3a.h" {
  export function bad_no_ffi(a: i32): i32;
  export function bad_ptr_usize(ffi: Ffi, p: Ptr<usize>): void;
}
`,
    );
    const badCdeclUser = join(dirBadCdecl, "user.ts");
    writeFileSync(
      badCdeclUser,
      `import { i32 } from "@kw4r3n/triad-core";
import { bad_no_ffi } from "c:triad_fake_3a:fake3a.h";
export function f(): i32 {
  "use owned";
  "use unsafe";
  return bad_no_ffi(i32(1));
}
`,
    );
    const rBadCdecl = checkFile(badCdeclUser);
    expect(rBadCdecl.diagnostics.some((d) => d.code === "E7002" && d.file === badCdecl)).toBe(true);
    expect(rBadCdecl.diagnostics.filter((d) => d.code === "E4007" && d.file === badCdecl).length).toBeGreaterThanOrEqual(2);

    // 3. E4008: missing "use unsafe" on C call, cCallRt, C const, Ptr.null, CHandle.create, CHandle.get, raw Ptr param
    const e4008File = join(dir, "e4008.ts");
    writeFileSync(
      e4008File,
      `import { CHandle, Ptr, cCallRt, i32, type CType, type Ffi, type Ref } from "@kw4r3n/triad-core";
import { FAKE_MAX, fake_add } from "c:triad_fake_3a:fake3a.h";

export function noUnsafeCall(ffi: Ffi): i32 {
  "use owned";
  return fake_add(ffi, i32(1), FAKE_MAX);
}

export function noUnsafeRt(a: i32): i32 {
  "use rt";
  return cCallRt(fake_add, a, i32(1));
}

export function noUnsafePtrParam(p: Ptr<i32>): i32 {
  "use owned";
  return p.read();
}

export function noUnsafeHandle(h: Ref<CHandle<CType<"FakeOpaque">>>): boolean {
  "use owned";
  return h.get().isNull();
}
`,
    );
    const r4008 = checkFile(e4008File);
    expect(r4008.diagnostics.filter((d) => d.code === "E4008").length).toBeGreaterThanOrEqual(6);

    // 4. E4001: calling rt+unsafe from strict or managed; calling cCallRt from strict
    const e4001File = join(dir, "e4001.ts");
    writeFileSync(
      e4001File,
      `import { cCallRt, i32 } from "@kw4r3n/triad-core";
import { fake_add } from "c:triad_fake_3a:fake3a.h";

function rtUnsafe(a: i32): i32 {
  "use rt";
  "use unsafe";
  return cCallRt(fake_add, a, i32(1));
}

export function strictCallsRtUnsafe(a: i32): i32 {
  "use owned";
  "use unsafe";
  return rtUnsafe(a) + cCallRt(fake_add, a, i32(2));
}

export function managedCallsRtUnsafe(): i32 {
  return rtUnsafe(i32(1));
}
`,
    );
    const r4001 = checkFile(e4001File);
    expect(r4001.diagnostics.filter((d) => d.code === "E4001").length).toBeGreaterThanOrEqual(3);

    // 5. Decision 5 negative + move tracking: Ptr.box moves owned Vec (E3001 on reuse) and rejects Ref/Slice/Resource (E3004)
    const boxFile = join(dir, "box-neg.ts");
    writeFileSync(
      boxFile,
      `import { Ptr, Resource, Vec, i32, usize, type Alloc, type Ref, type Slice } from "@kw4r3n/triad-core";
function dropV(v: Vec<i32>): void { "use owned"; void v.length; }
export function badBox(alloc: Alloc, r: Ref<Vec<i32>>, s: Ref<Slice<i32>>): usize {
  "use owned";
  "use unsafe";
  const v = Vec.create<i32>(alloc, usize(2));
  const p = Ptr.box(alloc, v);
  const movedUse = v.length; // E3001!
  const p2 = Ptr.box(alloc, r); // E3004!
  const p3 = Ptr.box(alloc, s); // E3004!
  using res = Resource.own(p.unbox(), dropV);
  const p4 = Ptr.box(alloc, res); // E3004!
  void p2;
  void p3;
  void p4;
  return movedUse;
}
`,
    );
    const rBox = checkFile(boxFile);
    expect(rBox.diagnostics.some((d) => d.code === "E3001")).toBe(true);
    expect(rBox.diagnostics.filter((d) => d.code === "E3004").length).toBeGreaterThanOrEqual(3);

    // 6. Resource ownership: E3001 after take(), E3002 take in loop, E3004 non-using / escape, E4005 RT recursion via cleanup, E6002 in contract
    const resFile = join(dir, "resource-neg.ts");
    writeFileSync(
      resFile,
      `import { Ptr, Resource, Vec, i32, requires, usize, type Alloc, type CType } from "@kw4r3n/triad-core";

function dropVec(v: Vec<i32>): void { "use owned"; void v.length; }

export function resourceErrors(alloc: Alloc): usize {
  "use owned";
  const v1 = Vec.create<i32>(alloc, usize(2));
  const badPos = Resource.own(v1, dropVec); // E3004 outside using
  void badPos;

  const v2 = Vec.create<i32>(alloc, usize(2));
  using r = Resource.own(v2, dropVec);
  const taken = r.take();
  const afterTake = r.borrow().length; // E3001!

  const v3 = Vec.create<i32>(alloc, usize(2));
  using rLoop = Resource.own(v3, dropVec);
  let acc: usize = usize(0);
  for (let i: i32 = i32(0); i < i32(2); i = i + i32(1)) {
    const out = rLoop.take(); // E3002!
    acc = acc + out.length;
  }
  return taken.length + afterTake + acc;
}

function rtRecCleanup(p: Ptr<CType<"FakeOpaque">>): void {
  "use rt";
  "use unsafe";
  rtRecCaller(p);
}

export function rtRecCaller(p: Ptr<CType<"FakeOpaque">>): void {
  "use rt";
  "use unsafe";
  using r = Resource.own(p, rtRecCleanup);
  void r.get();
}

export function badContract(x: i32): i32 {
  "use owned";
  "use unsafe";
  requires(Ptr.sizeOf<i32>() > usize(0));
  return x;
}
`,
    );
    const rRes = checkFile(resFile);
    expect(rRes.diagnostics.some((d) => d.code === "E3004")).toBe(true);
    expect(rRes.diagnostics.some((d) => d.code === "E3001")).toBe(true);
    expect(rRes.diagnostics.some((d) => d.code === "E3002")).toBe(true);
    expect(rRes.diagnostics.some((d) => d.code === "E4005")).toBe(true);
    expect(rRes.diagnostics.some((d) => d.code === "E6002")).toBe(true);

    // 7. explain codes for all new Slice 3A codes
    for (const code of ["E1009", "E2009", "E4007", "E4008", "E4009", "E7002", "T014", "T015"]) {
      const entry = explainCode(code);
      expect(entry, `explainCode(${code})`).toBeDefined();
    }
  });

  test("Decision 3: queryFile marks unsafe functions (unsafe: true, deterministic: false) and CHandle/Ffi signatures (deterministic: false)", () => {
    const dir = makeTempDir("triad-3a-query-");
    const pkg = makeFakeCPkg(dir);
    process.env.PKG_CONFIG_PATH = pkg.pcDir;

    writeFileSync(
      join(dir, "fake.c.d.ts"),
      `declare module "c:triad_fake_3a:fake3a.h" {
  import type { CType, Ffi, Ptr, i32 } from "@kw4r3n/triad-core";
  export function fake_add(ffi: Ffi, a: i32, b: i32): i32;
  export function fake_open(ffi: Ffi, mode: i32): Ptr<CType<"FakeOpaque">>;
}
`,
    );

    const file = join(dir, "q.ts");
    writeFileSync(
      file,
      `import { CHandle, cCallRt, i32, type CType, type Ffi, type Ref } from "@kw4r3n/triad-core";
import { fake_add, fake_open } from "c:triad_fake_3a:fake3a.h";

export function pureStrict(a: i32, b: i32): i32 {
  "use owned";
  return a + b;
}

export function unsafeStrict(a: i32): i32 {
  "use owned";
  "use unsafe";
  return a + i32(1);
}

export function unsafeRt(a: i32, b: i32): i32 {
  "use rt";
  "use unsafe";
  return cCallRt(fake_add, a, b);
}

export function openHandle(ffi: Ffi): CHandle<CType<"FakeOpaque">> {
  "use owned";
  "use unsafe";
  return CHandle.create(fake_open(ffi, i32(0)));
}

export function safeWithCHandle(h: Ref<CHandle<CType<"FakeOpaque">>>): i32 {
  "use owned";
  void h;
  return i32(7);
}
`,
    );

    const q = queryFile(file);
    expect(q.diagnostics).toEqual([]);

    const byName = new Map(q.symbols.map((s) => [s.name, s]));
    expect(byName.get("pureStrict")?.unsafe).toBeUndefined();
    expect(byName.get("pureStrict")?.deterministic).toBe(true);

    expect(byName.get("unsafeStrict")?.unsafe).toBe(true);
    expect(byName.get("unsafeStrict")?.deterministic).toBe(false);

    expect(byName.get("unsafeRt")?.layer).toBe("rt");
    expect(byName.get("unsafeRt")?.unsafe).toBe(true);
    expect(byName.get("unsafeRt")?.deterministic).toBe(false);

    expect(byName.get("openHandle")?.unsafe).toBe(true);
    expect(byName.get("openHandle")?.deterministic).toBe(false);
    expect(byName.get("openHandle")?.capabilities).toContain("Ffi");

    // Safe strict function with CHandle in its signature MUST be deterministic: false!
    expect(byName.get("safeWithCHandle")?.unsafe).toBeUndefined();
    expect(byName.get("safeWithCHandle")?.deterministic).toBe(false);
  });
});
