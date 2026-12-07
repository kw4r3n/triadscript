import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import {
  buildProject,
  checkFile,
  clearHeaderCheckCache,
  proveFile,
  runTestFile,
  serveMcp,
  shutdownSmt,
} from "../src/index.ts";
import {
  CLI_PATH,
  REPO_ROOT,
  TSC_BIN,
  parseNdjson,
  runCli,
  useSharedTsSession,
  writeStrictConfig,
} from "./helpers.ts";

const CORE_ENTRY = resolve(REPO_ROOT, "packages/core/src/index.ts");
const { getSession, makeTempDir } = useSharedTsSession("triad-5c-native-");

function writeNativeProjectConfig(dir: string, extraInclude: readonly string[] = []): string {
  const cfgPath = writeStrictConfig(dir, {
    module: "ESNext",
    moduleResolution: "Bundler",
    paths: { "@kw4r3n/triad-core": [CORE_ENTRY] },
  });
  if (extraInclude.length > 0) {
    writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2024",
            lib: ["ES2024", "ESNext.Disposable"],
            module: "ESNext",
            moduleResolution: "Bundler",
            strict: true,
            noUncheckedIndexedAccess: true,
            exactOptionalPropertyTypes: true,
            allowImportingTsExtensions: true,
            noEmit: true,
            types: [],
            paths: { "@kw4r3n/triad-core": [CORE_ENTRY] },
          },
          include: ["./**/*.ts", ...extraInclude],
        },
        null,
        2,
      ),
      "utf8",
    );
  }
  return cfgPath;
}

function runSubprocessCli(
  argv: readonly string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const res = spawnSync(process.execPath, [CLI_PATH, ...argv], {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

const normOut = (s: unknown): string => String(s ?? "").replace(/\r\n/g, "\n");

function hasPkgConfig(): boolean {
  return spawnSync("pkg-config", ["--version"], { stdio: "ignore" }).status === 0;
}

afterAll(async () => {
  await shutdownSmt();
});

describe("Stage 5C-1: static bytes(\"...\") Slice<u8> literal", () => {
  test("C + Wasm differential parity and SMT prove for bytes(...) literals", async () => {
    const dir = makeTempDir("triad-5c-bytes-ok-");
    writeNativeProjectConfig(dir);
    const file = join(dir, "bytes_ok.ts");
    writeFileSync(
      file,
      `
import {
  Slice, Vec, i32, invariant, test, u8, usize, wrapAdd,
  bytes,
  type Alloc, type Ref, type i32 as I32, type u8 as U8, type usize as USize,
} from "@kw4r3n/triad-core";

function sumBytes(s: Ref<Slice<U8>>): I32 {
  "use rt";
  let acc: I32 = i32(0);
  const n: USize = s.length;
  for (let i: USize = usize(0); i < n; i += usize(1)) {
    invariant(usize(0) <= i && i <= n);
    acc = wrapAdd(acc, i32(s.get(i)));
  }
  return acc;
}

function firstByte(): U8 {
  "use rt";
  return bytes("hello").get(usize(0));
}

function secondByteOfEmbeddedNul(): U8 {
  "use rt";
  return bytes("a\\0b").get(usize(1));
}

function thirdByteOfEmbeddedNul(): U8 {
  "use rt";
  return bytes("a\\0b").get(usize(2));
}

function utf8Len(): USize {
  "use rt";
  return bytes("あいう").length;
}

function emptyLen(): USize {
  "use rt";
  return bytes("").length;
}

function buildGreeting(alloc: Alloc): I32 {
  "use owned";
  const v = Vec.create<U8>(alloc, usize(16));
  v.extendFromSlice(bytes("Hi "));
  v.extendFromSlice(bytes("Triad!"));
  const copy = Vec.filled<U8>(alloc, usize(5), u8(0));
  copy.borrowSlice(usize(0), copy.length).copyFrom(bytes("Hello"));
  const total: I32 = wrapAdd(sumBytes(v.borrowSlice(usize(0), v.length)), sumBytes(copy));
  return total;
}

function checkSumBytes(): I32 {
  "use rt";
  return wrapAdd(wrapAdd(sumBytes(bytes("ABC")), sumBytes(bytes(""))), sumBytes(bytes("あ")));
}

test("bytes literal C + Wasm parity", (t) => {
  t.eq(firstByte(), u8(104));
  t.eq(secondByteOfEmbeddedNul(), u8(0));
  t.eq(thirdByteOfEmbeddedNul(), u8(98));
  t.eq(utf8Len(), usize(9));
  t.eq(emptyLen(), usize(0));
  t.eq(checkSumBytes(), i32(198 + 0 + 227 + 129 + 130));
  t.eq(buildGreeting(t.alloc()), i32(72 + 105 + 32 + 84 + 114 + 105 + 97 + 100 + 33 + 72 + 101 + 108 + 108 + 111));
});
`,
      "utf8",
    );

    const chk = checkFile(file, { session: getSession() });
    expect(chk.diagnostics).toEqual([]);

    const res = await runTestFile(file, { backend: "both", session: getSession() });
    expect(res.diagnostics).toEqual([]);
    expect(res.results).toHaveLength(1);
    expect(res.results[0]?.ok, res.results[0]?.failure).toBe(true);

    const proved = await proveFile(file, { session: getSession(), cache: false });
    expect(proved.diagnostics).toEqual([]);
    expect(proved.summary.failed).toBe(0);
    expect(proved.summary.unknown).toBe(0);
    expect(proved.summary.timeout).toBe(0);
    expect(proved.summary.proved).toBeGreaterThan(0);
  });

  test("bytes(...) diagnostics: E4001 (managed), E4007 (non-literal), E3004 (binding/return), E3006 (Mut/.set)", () => {
    const dir = makeTempDir("triad-5c-bytes-err-");
    writeNativeProjectConfig(dir);

    const managedFile = join(dir, "bad_managed.ts");
    writeFileSync(
      managedFile,
      `
import { bytes } from "@kw4r3n/triad-core";
export function f(): void {
  void bytes("abc");
}
`,
      "utf8",
    );
    expect(checkFile(managedFile, { session: getSession() }).diagnostics.some((d) => d.code === "E4001")).toBe(true);

    const nonLitFile = join(dir, "bad_nonlit.ts");
    writeFileSync(
      nonLitFile,
      `
import { bytes, type Ref, type Slice, type u8 as U8, type usize as USize } from "@kw4r3n/triad-core";
function take(s: Ref<Slice<U8>>): USize { "use rt"; return s.length; }
export function f(s: string): USize {
  "use rt";
  return take(bytes(s));
}
`,
      "utf8",
    );
    expect(checkFile(nonLitFile, { session: getSession() }).diagnostics.some((d) => d.code === "E4007")).toBe(true);

    const bindFile = join(dir, "bad_bind.ts");
    writeFileSync(
      bindFile,
      `
import { bytes, type Ref, type Slice, type u8 as U8 } from "@kw4r3n/triad-core";
export function f(): void {
  "use rt";
  const s = bytes("abc");
  void s;
}
export function retSlice(): Ref<Slice<U8>> {
  "use rt";
  return bytes("abc");
}
`,
      "utf8",
    );
    const bindCodes = checkFile(bindFile, { session: getSession() }).diagnostics.map((d) => d.code);
    expect(bindCodes).toContain("E3004");

    const mutFile = join(dir, "bad_mut.ts");
    writeFileSync(
      mutFile,
      `
import { bytes, u8, usize, type Mut, type Slice, type u8 as U8 } from "@kw4r3n/triad-core";
function writeBuf(s: Mut<Slice<U8>>): void {
  "use rt";
  s.set(usize(0), u8(1));
}
export function f(): void {
  "use rt";
  writeBuf(bytes("abc"));
}
export function g(): void {
  "use rt";
  bytes("abc").set(usize(0), u8(1));
}
`,
      "utf8",
    );
    const mutCodes = checkFile(mutFile, { session: getSession() }).diagnostics.map((d) => d.code);
    expect(mutCodes.filter((c) => c === "E3006").length).toBeGreaterThanOrEqual(2);
  });
});

describe("Stage 5C-2: Ptr.cstr, Ptr.ofSlice, Ptr.ofConstSlice, and c:local: C shims", () => {
  test("c:local: header-only, header+source, cross-dir /// <reference path>, Ptr.cstr/ofSlice/ofConstSlice, and cache invalidation", async () => {
    const dir = makeTempDir("triad-5c-clocal-");
    writeNativeProjectConfig(dir, ["./**/*.c.d.ts"]);
    const shimDir = join(dir, "cshim");
    mkdirSync(shimDir, { recursive: true });

    writeFileSync(
      join(shimDir, "hdr_only.h"),
      `#pragma once
#include <stdint.h>
static inline int32_t ts_inline_mul(int32_t a, int32_t b) { return a * b; }
`,
      "utf8",
    );
    writeFileSync(
      join(shimDir, "hdr_only.c.d.ts"),
      `declare module "c:local:hdr_only.h" {
  import type { Ffi, i32 } from "@kw4r3n/triad-core";
  export function ts_inline_mul(_ffi: Ffi, a: i32, b: i32): i32;
}
`,
      "utf8",
    );

    const writeHelperFiles = (bias: number, versionTag: string): void => {
      writeFileSync(
        join(shimDir, "buf_ops.h"),
        `#pragma once
#include <stdint.h>
#define TS_SHIM_BIAS ${bias}
int32_t ts_sum_cstr(const uint8_t *s);
void ts_xor_slice(uint8_t *buf, int32_t len, uint8_t mask);
int32_t ts_read_const(const uint8_t *buf, int32_t len);
int32_t ts_version_val(void);
void ts_print_tag(const uint8_t *tag);
`,
        "utf8",
      );
      writeFileSync(
        join(shimDir, "buf_ops.c"),
        `#include "buf_ops.h"
#include <stdio.h>

int32_t ts_sum_cstr(const uint8_t *s) {
  int32_t sum = 0;
  while (*s != 0) {
    sum += (int32_t)(*s);
    s++;
  }
  return sum;
}

void ts_xor_slice(uint8_t *buf, int32_t len, uint8_t mask) {
  for (int32_t i = 0; i < len; i++) {
    buf[i] = (uint8_t)(buf[i] ^ mask);
  }
}

int32_t ts_read_const(const uint8_t *buf, int32_t len) {
  int32_t acc = 0;
  for (int32_t i = 0; i < len; i++) acc += (int32_t)buf[i];
  return acc;
}

int32_t ts_version_val(void) {
  return TS_SHIM_BIAS;
}

void ts_print_tag(const uint8_t *tag) {
  printf("${versionTag}:%s\\n", (const char *)tag);
}
`,
        "utf8",
      );
    };

    writeHelperFiles(10, "v1");
    writeFileSync(
      join(shimDir, "buf_ops.c.d.ts"),
      `declare module "c:local:buf_ops.h:buf_ops.c" {
  import type { ConstPtr, Ffi, Ptr, i32, u8 } from "@kw4r3n/triad-core";
  export function ts_sum_cstr(_ffi: Ffi, s: ConstPtr<u8>): i32;
  export function ts_xor_slice(_ffi: Ffi, buf: Ptr<u8>, len: i32, mask: u8): void;
  export function ts_read_const(_ffi: Ffi, buf: ConstPtr<u8>, len: i32): i32;
  export function ts_version_val(_ffi: Ffi): i32;
  export function ts_print_tag(_ffi: Ffi, tag: ConstPtr<u8>): void;
}
`,
      "utf8",
    );

    const subDir = join(dir, "app");
    mkdirSync(subDir, { recursive: true });
    // Entry uses /// <reference path="..." /> to pull .c.d.ts across directories.
    const entryFile = join(subDir, "main.ts");
    writeFileSync(
      entryFile,
      `/// <reference path="../cshim/hdr_only.c.d.ts" />
/// <reference path="../cshim/buf_ops.c.d.ts" />
import {
  Ptr, Vec, bytes, i32, test, u8, usize,
  type Alloc, type Ffi, type Ref, type Slice, type i32 as I32, type u8 as U8,
} from "@kw4r3n/triad-core";
import { ts_inline_mul } from "c:local:hdr_only.h";
import { ts_print_tag, ts_read_const, ts_sum_cstr, ts_version_val, ts_xor_slice } from "c:local:buf_ops.h:buf_ops.c";

function readSliceConst(ffi: Ffi, s: Ref<Slice<U8>>): I32 {
  "use owned";
  "use unsafe";
  return ts_read_const(ffi, Ptr.ofConstSlice(s), i32(s.length));
}

function runAllChecks(alloc: Alloc, ffi: Ffi): I32 {
  "use owned";
  "use unsafe";
  const cstrSum = ts_sum_cstr(ffi, Ptr.cstr("AB")); // 65 + 66 = 131
  const constLitSum = ts_read_const(ffi, Ptr.ofConstSlice(bytes("XYZ")), i32(3)); // 88+89+90 = 267
  const v = Vec.create<U8>(alloc, usize(4));
  v.push(u8(1));
  v.push(u8(2));
  v.push(u8(3));
  ts_xor_slice(ffi, Ptr.ofSlice(v), i32(v.length), u8(0xff));
  const afterXor = readSliceConst(ffi, v.borrowSlice(usize(0), v.length)); // 254 + 253 + 252 = 759
  const mulVal = ts_inline_mul(ffi, i32(3), i32(7)); // 21
  const verVal = ts_version_val(ffi); // 10 initially
  return cstrSum + constLitSum + afterXor + mulVal + verVal;
}

export function main(alloc: Alloc, ffi: Ffi): I32 {
  "use owned";
  "use unsafe";
  ts_print_tag(ffi, Ptr.cstr("ok"));
  return ts_version_val(ffi) + (runAllChecks(alloc, ffi) > i32(0) ? i32(0) : i32(1));
}

test("c:local shim + Ptr helpers", (t) => {
  t.eq(runAllChecks(t.alloc(), t.ffi()), i32(131 + 267 + 759 + 21 + 10));
});
`,
      "utf8",
    );

    expect(checkFile(entryFile, { session: getSession() }).diagnostics).toEqual([]);

    const testRes = await runTestFile(entryFile, { backend: "c", session: getSession() });
    expect(testRes.diagnostics).toEqual([]);
    expect(testRes.results[0]?.ok).toBe(true);

    // Subprocess CLI run --target=native --json: verify initial output + cache invalidation when .h and .c change
    const run1 = runSubprocessCli(["run", "--target=native", "--json", entryFile], dir);
    expect(run1.status).toBe(10);
    const out1 = parseNdjson(run1.stdout).find((o) => o.kind === "run");
    expect(out1).toMatchObject({ kind: "run", exitCode: 10 });
    expect(normOut(out1?.stdout)).toBe("v1:ok\n");

    // Edit .h only -> cache must invalidate
    writeHelperFiles(25, "v1");
    const run2 = runSubprocessCli(["run", "--target=native", "--json", entryFile], dir);
    expect(run2.status).toBe(25);
    const out2 = parseNdjson(run2.stdout).find((o) => o.kind === "run");
    expect(out2).toMatchObject({ kind: "run", exitCode: 25 });
    expect(normOut(out2?.stdout)).toBe("v1:ok\n");

    // Edit .c only -> cache must invalidate
    writeHelperFiles(25, "v2");
    const run3 = runSubprocessCli(["run", "--target=native", "--json", entryFile], dir);
    expect(run3.status).toBe(25);
    const out3 = parseNdjson(run3.stdout).find((o) => o.kind === "run");
    expect(out3).toMatchObject({ kind: "run", exitCode: 25 });
    expect(normOut(out3?.stdout)).toBe("v2:ok\n");
  }, 30_000);

  test("c:local with synthetic pkg-config dependency (PKG_CONFIG_PATH)", async () => {
    if (!hasPkgConfig()) return;
    const dir = makeTempDir("triad-5c-clocal-pc-");
    writeNativeProjectConfig(dir, ["./**/*.c.d.ts"]);
    const pcDir = join(dir, "pc");
    const extIncDir = join(dir, "extinc");
    mkdirSync(pcDir, { recursive: true });
    mkdirSync(extIncDir, { recursive: true });

    writeFileSync(join(extIncDir, "synth_ext.h"), "#define SYNTH_PKG_FACTOR 6\n", "utf8");
    writeFileSync(
      join(pcDir, "triad-synth-pkg.pc"),
      `Name: triad-synth-pkg
Description: Synthetic hermetic pkg-config test package
Version: 1.0.0
Cflags: -I${extIncDir.replace(/\\/g, "/")}
Libs:
`,
      "utf8",
    );
    writeFileSync(
      join(dir, "shim.h"),
      `#pragma once
#include <stdint.h>
int32_t ts_synth_calc(int32_t x);
`,
      "utf8",
    );
    writeFileSync(
      join(dir, "shim.c"),
      `#include "shim.h"
#include "synth_ext.h"
int32_t ts_synth_calc(int32_t x) { return x * SYNTH_PKG_FACTOR; }
`,
      "utf8",
    );
    writeFileSync(
      join(dir, "shim.c.d.ts"),
      `declare module "c:local:shim.h:shim.c:triad-synth-pkg" {
  import type { Ffi, i32 } from "@kw4r3n/triad-core";
  export function ts_synth_calc(_ffi: Ffi, x: i32): i32;
}
`,
      "utf8",
    );
    const mainFile = join(dir, "app.ts");
    writeFileSync(
      mainFile,
      `import { i32, type Ffi, type i32 as I32 } from "@kw4r3n/triad-core";
import { ts_synth_calc } from "c:local:shim.h:shim.c:triad-synth-pkg";

export function main(_ffi: Ffi): I32 {
  "use owned";
  "use unsafe";
  return ts_synth_calc(_ffi, i32(7));
}
`,
      "utf8",
    );

    const prevPcPath = process.env.PKG_CONFIG_PATH;
    process.env.PKG_CONFIG_PATH = pcDir;
    clearHeaderCheckCache();
    try {
      const outDir = join(dir, "dist");
      const built = await buildProject({
        entryFile: mainFile,
        outDir,
        target: "native",
        mode: "app",
        session: getSession(),
      });
      expect(built.diagnostics).toEqual([]);
      expect(built.outputs.length).toBe(1);
      const runRes = spawnSync(built.outputs[0]!, [], { stdio: ["ignore", "pipe", "pipe"] });
      expect(runRes.status).toBe(42);
    } finally {
      if (prevPcPath === undefined) delete process.env.PKG_CONFIG_PATH;
      else process.env.PKG_CONFIG_PATH = prevPcPath;
      clearHeaderCheckCache();
    }
  });

  test("Ptr.cstr/ofSlice/ofConstSlice and c:local error diagnostics (E4008, E4009, E4007, E3006, E7002, E2009)", async () => {
    const dir = makeTempDir("triad-5c-ptr-err-");
    writeNativeProjectConfig(dir, ["./**/*.c.d.ts"]);

    // Safe strict calling Ptr.cstr -> E4008
    const safeErr = join(dir, "err_safe.ts");
    writeFileSync(
      safeErr,
      `import { Ptr, type ConstPtr, type u8 } from "@kw4r3n/triad-core";
export function f(): ConstPtr<u8> { "use rt"; return Ptr.cstr("hi"); }
`,
      "utf8",
    );
    expect(checkFile(safeErr, { session: getSession() }).diagnostics.some((d) => d.code === "E4008")).toBe(true);

    // Embedded NUL in Ptr.cstr and Ptr.ofSlice on usize -> E4007
    // Ptr.ofSlice on bytes("x") and Ref<Slice<u8>> -> E3006
    const argErr = join(dir, "err_args.ts");
    writeFileSync(
      argErr,
      `import { Ptr, bytes, type Ref, type Slice, type u8, type usize } from "@kw4r3n/triad-core";
export function badCstr(): void {
  "use owned";
  "use unsafe";
  void Ptr.cstr("a\\0b");
}
export function badUsize(s: Ref<Slice<usize>>): void {
  "use owned";
  "use unsafe";
  void Ptr.ofConstSlice(s);
}
export function badMutBytes(): void {
  "use owned";
  "use unsafe";
  void Ptr.ofSlice(bytes("abc"));
}
export function badMutRef(s: Ref<Slice<u8>>): void {
  "use owned";
  "use unsafe";
  void Ptr.ofSlice(s);
}
`,
      "utf8",
    );
    const argCodes = checkFile(argErr, { session: getSession() }).diagnostics.map((d) => d.code);
    expect(argCodes.filter((c) => c === "E4007").length).toBeGreaterThanOrEqual(2);
    expect(argCodes.filter((c) => c === "E3006").length).toBeGreaterThanOrEqual(2);

    // Wasm test rejects "use unsafe" / Ptr.cstr -> E4009
    const wasmErr = join(dir, "err_wasm.ts");
    writeFileSync(
      wasmErr,
      `import { Ptr, bytes, i32, test, u8 } from "@kw4r3n/triad-core";
function f(): u8 {
  "use owned";
  "use unsafe";
  void Ptr.ofConstSlice(bytes("ok"));
  return u8(1);
}
test("w", (t) => { t.eq(f(), u8(1)); void i32(0); });
`,
      "utf8",
    );
    const wasmRes = await runTestFile(wasmErr, { backend: "wasm", session: getSession() });
    expect(wasmRes.diagnostics.some((d) => d.code === "E4009")).toBe(true);

    // E7002: path traversal in c:local
    const travDir = makeTempDir("triad-5c-trav-");
    writeNativeProjectConfig(travDir, ["./**/*.c.d.ts"]);
    writeFileSync(
      join(travDir, "bad.c.d.ts"),
      `declare module "c:local:../evil.h" {
  import type { Ffi, i32 } from "@kw4r3n/triad-core";
  export function evil(_ffi: Ffi): i32;
}
`,
      "utf8",
    );
    const travEntry = join(travDir, "entry.ts");
    writeFileSync(
      travEntry,
      `import { type Ffi, type i32 } from "@kw4r3n/triad-core";
import { evil } from "c:local:../evil.h";
export function f(ffi: Ffi): i32 { "use owned"; "use unsafe"; return evil(ffi); }
`,
      "utf8",
    );
    expect(checkFile(travEntry, { session: getSession() }).diagnostics.some((d) => d.code === "E7002")).toBe(true);

    // E7002: duplicate local spec declared in two directories
    const dupDir = makeTempDir("triad-5c-dup-");
    writeNativeProjectConfig(dupDir, ["./**/*.c.d.ts"]);
    mkdirSync(join(dupDir, "a"), { recursive: true });
    mkdirSync(join(dupDir, "b"), { recursive: true });
    writeFileSync(join(dupDir, "a", "dup.h"), "#pragma once\nint x_fn(void);\n", "utf8");
    writeFileSync(join(dupDir, "b", "dup.h"), "#pragma once\nint x_fn(void);\n", "utf8");
    writeFileSync(
      join(dupDir, "a", "dup.c.d.ts"),
      `declare module "c:local:dup.h" {
  import type { Ffi, i32 } from "@kw4r3n/triad-core";
  export function x_fn(_ffi: Ffi): i32;
}
`,
      "utf8",
    );
    writeFileSync(
      join(dupDir, "b", "dup.c.d.ts"),
      `declare module "c:local:dup.h" {
  import type { Ffi, i32 } from "@kw4r3n/triad-core";
  export function x_fn(_ffi: Ffi): i32;
}
`,
      "utf8",
    );
    const dupEntry = join(dupDir, "entry.ts");
    writeFileSync(
      dupEntry,
      `import { type Ffi, type i32 } from "@kw4r3n/triad-core";
import { x_fn } from "c:local:dup.h";
export function f(ffi: Ffi): i32 { "use owned"; "use unsafe"; return x_fn(ffi); }
`,
      "utf8",
    );
    expect(checkFile(dupEntry, { session: getSession() }).diagnostics.some((d) => d.code === "E7002")).toBe(true);

    // E2009: missing .c file & signature mismatch
    const missDir = makeTempDir("triad-5c-miss-");
    writeNativeProjectConfig(missDir, ["./**/*.c.d.ts"]);
    writeFileSync(
      join(missDir, "m.h"),
      `#pragma once
#include <stdint.h>
void wrong_sig(int32_t x);
`,
      "utf8",
    );
    writeFileSync(
      join(missDir, "m.c.d.ts"),
      `declare module "c:local:m.h:missing_file.c" {
  import type { Ffi, i32 } from "@kw4r3n/triad-core";
  export function wrong_sig(_ffi: Ffi, x: i32): i32;
}
`,
      "utf8",
    );
    const missEntry = join(missDir, "entry.ts");
    writeFileSync(
      missEntry,
      `import { i32, type Ffi, type i32 as I32 } from "@kw4r3n/triad-core";
import { wrong_sig } from "c:local:m.h:missing_file.c";
export function f(ffi: Ffi): I32 { "use owned"; "use unsafe"; return wrong_sig(ffi, i32(1)); }
`,
      "utf8",
    );
    expect(checkFile(missEntry, { session: getSession() }).diagnostics.some((d) => d.code === "E2009")).toBe(true);
  });
});

describe("Stage 5C-3: Standalone native executables (--target=native --mode=app & triad run --target=native)", () => {
  test("direct binary execution, NUL-delimited UTF-8 CLI args, rt void main, re-exported main, traps, --release --strict, test coexistence, and MCP triad_build", async () => {
    const dir = makeTempDir("triad-5c-native-bin-");
    writeNativeProjectConfig(dir, ["./**/*.c.d.ts"]);

    writeFileSync(
      join(dir, "io.h"),
      `#pragma once
#include <stdint.h>
void write_bytes(const uint8_t *p, int32_t len);
`,
      "utf8",
    );
    writeFileSync(
      join(dir, "io.c"),
      `#include "io.h"
#include <stdio.h>
void write_bytes(const uint8_t *p, int32_t len) {
  if (p && len > 0) fwrite(p, 1, (size_t)len, stdout);
  putchar('\\n');
}
`,
      "utf8",
    );
    writeFileSync(
      join(dir, "io.c.d.ts"),
      `declare module "c:local:io.h:io.c" {
  import type { ConstPtr, Ffi, i32, u8 } from "@kw4r3n/triad-core";
  export function write_bytes(_ffi: Ffi, p: ConstPtr<u8>, len: i32): void;
}
`,
      "utf8",
    );

    // 1. main(alloc, ffi, args) with spaces & Japanese UTF-8 CLI arguments + test() coexistence + --release --strict
    const argsApp = join(dir, "args_app.ts");
    writeFileSync(
      argsApp,
      `import {
  Ptr, Vec, i32, invariant, test, u8, usize,
  type Alloc, type Ffi, type Ref, type Slice, type i32 as I32, type u8 as U8, type usize as USize,
} from "@kw4r3n/triad-core";
import { write_bytes } from "c:local:io.h:io.c";

function replaceNulsSafe(alloc: Alloc, args: Ref<Slice<U8>>): Vec<U8> {
  "use owned";
  // Safe inner helper so --release --strict eliminates bounds/overflow checks in the loop
  const out = Vec.create<U8>(alloc, args.length);
  const n: USize = args.length;
  for (let i: USize = usize(0); i < n; i += usize(1)) {
    invariant(usize(0) <= i && i <= n);
    const b: U8 = args.get(i);
    out.push(b === u8(0) ? u8(124) : b);
  }
  return out;
}

function emitArgv(alloc: Alloc, ffi: Ffi, args: Ref<Slice<U8>>): I32 {
  "use owned";
  "use unsafe";
  const out = replaceNulsSafe(alloc, args);
  write_bytes(ffi, Ptr.ofConstSlice(out), i32(out.length));
  const count = out.length;
  return count > usize(0) ? i32(7) : i32(3);
}

export { emitArgv as main };

test("main and test coexist", (t) => {
  t.ok(true);
  void t.alloc();
});
`,
      "utf8",
    );

    const testRes = await runTestFile(argsApp, { backend: "c", session: getSession() });
    expect(testRes.diagnostics).toEqual([]);
    expect(testRes.results[0]?.ok).toBe(true);

    const distArgs = join(dir, "dist-args");
    const builtArgs = await buildProject({
      entryFile: argsApp,
      outDir: distArgs,
      target: "native",
      mode: "app",
      release: true,
      strict: true,
      proveCache: false,
      session: getSession(),
    });
    expect(builtArgs.diagnostics).toEqual([]);
    expect(builtArgs.release).toBe(true);
    expect(builtArgs.provedEliminated).toBeGreaterThan(0);

    const binPath = builtArgs.outputs[0]!;
    const runEmpty = spawnSync(binPath, [], { encoding: "utf8" });
    expect(runEmpty.status).toBe(3);
    expect(normOut(runEmpty.stdout)).toBe("\n");

    const runArgs = spawnSync(binPath, ["hello world", "日本語"], { encoding: "utf8" });
    expect(runArgs.status).toBe(7);
    expect(normOut(runArgs.stdout)).toBe("hello world|日本語|\n");

    // Verify CLI run --target=native forwards `--` app args
    const cliRun = runSubprocessCli(
      ["run", "--target=native", "--json", argsApp, "--", "alpha beta", "テスト"],
      dir,
    );
    expect(cliRun.status).toBe(7);
    const cliRunObj = parseNdjson(cliRun.stdout).find((o) => o.kind === "run");
    expect(cliRunObj).toMatchObject({ kind: "run", exitCode: 7 });
    expect(normOut(cliRunObj?.stdout)).toBe("alpha beta|テスト|\n");

    // 2. "use rt" void main() with no args -> exits 0
    const rtVoidFile = join(dir, "rt_void.ts");
    writeFileSync(
      rtVoidFile,
      `export function main(): void {
  "use rt";
  return;
}
`,
      "utf8",
    );
    const rtOut = join(dir, "dist-rt-void");
    const rtBuilt = await buildProject({
      entryFile: rtVoidFile,
      outDir: rtOut,
      target: "native",
      mode: "app",
      session: getSession(),
    });
    expect(rtBuilt.diagnostics).toEqual([]);
    const rtExec = spawnSync(rtBuilt.outputs[0]!, [], { encoding: "utf8" });
    expect(rtExec.status).toBe(0);

    // 3. Runtime traps T001, T002, T006 -> exit code 1 + T00x: on stderr + JSON `trap`
    const trapSpecs: readonly [string, string, string][] = [
      [
        "T001",
        `import { i32, type i32 as I32 } from "@kw4r3n/triad-core";
export function main(): I32 { "use rt"; const x = i32(2147483647); return x + i32(1); }`,
        "T001",
      ],
      [
        "T002",
        `import { bytes, u8, usize, type i32 as I32 } from "@kw4r3n/triad-core";
export function main(): I32 { "use rt"; return bytes("a").get(usize(5)) === u8(0) ? (0 as unknown as I32) : (1 as unknown as I32); }`,
        "T002",
      ],
      [
        "T006",
        `import { panic } from "@kw4r3n/triad-core";
export function main(): never { "use rt"; panic("boom-native"); }`,
        "T006",
      ],
    ];
    for (const [label, codeText, expectedTrap] of trapSpecs) {
      // Write clean non-asserting T002 code without forbidden `as`
      const cleanCode =
        label === "T002"
          ? `import { bytes, i32, usize, type i32 as I32 } from "@kw4r3n/triad-core";
export function main(): I32 { "use rt"; return i32(bytes("a").get(usize(5))); }`
          : codeText;
      const trapFile = join(dir, `trap_${label}.ts`);
      writeFileSync(trapFile, cleanCode, "utf8");
      const trapRun = runSubprocessCli(["run", "--target=native", "--json", trapFile], dir);
      expect(trapRun.status).toBe(1);
      const runObj = parseNdjson(trapRun.stdout).find((o) => o.kind === "run");
      expect(runObj).toMatchObject({ kind: "run", exitCode: 1, trap: expectedTrap });
      expect(String(runObj?.stderr ?? "")).toContain(`${expectedTrap}:`);
    }

    // 4. MCP triad_build with target: "native"
    const inStream = new PassThrough();
    const outStream = new PassThrough();
    const pendingLines: string[] = [];
    let buf = "";
    const waiters: ((line: string) => void)[] = [];
    outStream.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const w = waiters.shift();
        if (w) w(line);
        else pendingLines.push(line);
      }
    });
    const nextLine = (): Promise<string> =>
      pendingLines.length > 0
        ? Promise.resolve(pendingLines.shift()!)
        : new Promise((r) => waiters.push(r));
    const rpc = async (req: unknown) => {
      inStream.write(`${JSON.stringify(req)}\n`);
      return JSON.parse(await nextLine()) as {
        result: { isError?: boolean; structuredContent: Record<string, unknown> };
      };
    };

    const mcpDone = serveMcp({ input: inStream, output: outStream, session: getSession() });
    try {
      const mcpOutDir = join(dir, "dist-mcp");
      const mcpOk = await rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "triad_build",
          arguments: { file: rtVoidFile, outDir: mcpOutDir, target: "native", backend: "c" },
        },
      });
      expect(mcpOk.result.structuredContent).toMatchObject({
        ok: true,
        target: "native",
        backend: "c",
      });

      const mcpBadWasm = await rpc({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "triad_build",
          arguments: { file: rtVoidFile, outDir: mcpOutDir, target: "native", backend: "wasm" },
        },
      });
      expect(mcpBadWasm.result.isError).toBe(true);
      expect(mcpBadWasm.result.structuredContent).toMatchObject({ ok: false });

      const mcpBadLib = await rpc({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "triad_build",
          arguments: { file: rtVoidFile, outDir: mcpOutDir, target: "native", mode: "lib" },
        },
      });
      expect(mcpBadLib.result.isError).toBe(true);
      expect(mcpBadLib.result.structuredContent).toMatchObject({
        ok: false,
        error: "triad_build: target 'native' only supports mode 'app'",
      });
    } finally {
      inStream.end();
      await mcpDone;
    }
  }, 30_000);

  test("E2014 invalid native main signatures and CLI usage errors", async () => {
    const dir = makeTempDir("triad-5c-native-err-");
    writeNativeProjectConfig(dir);

    const cases: readonly [string, string][] = [
      ["missing.ts", `export function helper(): void { "use rt"; }\n`],
      ["managed.ts", `export function main(): void {}\n`],
      [
        "generic.ts",
        `import { i32, type i32 as I32 } from "@kw4r3n/triad-core";
export function main<T>(_x: T): I32 { "use rt"; return i32(0); }`,
      ],
      [
        "dup_alloc.ts",
        `import { i32, type Alloc, type i32 as I32 } from "@kw4r3n/triad-core";
export function main(_a: Alloc, _b: Alloc): I32 { "use owned"; return i32(0); }`,
      ],
      [
        "bad_param.ts",
        `import { i32, type i32 as I32 } from "@kw4r3n/triad-core";
export function main(x: I32): I32 { "use rt"; return x; }`,
      ],
      [
        "bad_ret.ts",
        `import { f64, type f64 as F64 } from "@kw4r3n/triad-core";
export function main(): F64 { "use rt"; return f64(1.0); }`,
      ],
    ];

    for (const [name, src] of cases) {
      const f = join(dir, name);
      writeFileSync(f, src, "utf8");
      const res = await buildProject({
        entryFile: f,
        outDir: join(dir, `out-${name}`),
        target: "native",
        mode: "app",
        session: getSession(),
      });
      expect(res.diagnostics.some((d) => d.code === "E2014")).toBe(true);
    }

    const dummyOk = join(dir, "ok.ts");
    writeFileSync(dummyOk, `export function main(): void { "use rt"; }\n`, "utf8");
    expect((await runCli(["build", "--target=native", "--backend=wasm", dummyOk])).code).toBe(2);
    expect((await runCli(["build", "--target=native", "--mode=lib", dummyOk])).code).toBe(2);
    expect((await runCli(["run", "--target=native", "--backend=wasm", dummyOk])).code).toBe(2);
  });

  test("unmodified stock tsc --noEmit accepts bytes, Ptr.cstr/ofSlice/ofConstSlice, and c:local:", () => {
    const dir = makeTempDir("triad-5c-stock-tsc-");
    const cfgPath = writeNativeProjectConfig(dir, ["./**/*.c.d.ts"]);
    writeFileSync(
      join(dir, "shim.h"),
      `#pragma once
#include <stdint.h>
int32_t c_fn(const uint8_t *p, int32_t len);
void c_mut(uint8_t *p, int32_t len);
`,
      "utf8",
    );
    writeFileSync(
      join(dir, "shim.c.d.ts"),
      `declare module "c:local:shim.h" {
  import type { ConstPtr, Ffi, Ptr, i32, u8 } from "@kw4r3n/triad-core";
  export function c_fn(_ffi: Ffi, p: ConstPtr<u8>, len: i32): i32;
  export function c_mut(_ffi: Ffi, p: Ptr<u8>, len: i32): void;
}
`,
      "utf8",
    );
    writeFileSync(
      join(dir, "app.ts"),
      `import {
  Ptr, Vec, bytes, i32, u8, usize,
  type Alloc, type Ffi, type i32 as I32, type u8 as U8,
} from "@kw4r3n/triad-core";
import { c_fn, c_mut } from "c:local:shim.h";

export function main(alloc: Alloc, ffi: Ffi): I32 {
  "use owned";
  "use unsafe";
  const a = c_fn(ffi, Ptr.cstr("hi"), i32(2));
  const b = c_fn(ffi, Ptr.ofConstSlice(bytes("ok")), i32(2));
  const v = Vec.create<U8>(alloc, usize(4));
  v.push(u8(1));
  c_mut(ffi, Ptr.ofSlice(v), i32(v.length));
  return a + b;
}
`,
      "utf8",
    );
    const out = execFileSync(process.execPath, [TSC_BIN, "-p", cfgPath], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    expect(out).toBe("");
  });
});
