import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import {
  satI8,
  satI16,
  satI32,
  satI64,
  satU8,
  satU16,
  satU32,
  satU64,
  satUsize,
} from "@kw4r3n/triad-core";
import {
  applyProvedChecksToIr,
  checkFile as rawCheckFile,
  formatIrFn,
  lowerFileToIr,
  proveFile,
  proveIrModule,
  runTestFile,
  shutdownSmt,
} from "../src/index.ts";
import { REPO_ROOT, useSharedTsSession, writeStrictConfig } from "./helpers.ts";

const CORE_INDEX = resolve(REPO_ROOT, "packages/core/src/index.ts");
const CORE_INTERNAL = resolve(REPO_ROOT, "packages/core/src/internal.ts");

function writeProjectConfig(dir: string): string {
  return writeStrictConfig(dir, {
    paths: {
      "@kw4r3n/triad-core": [CORE_INDEX],
      "@kw4r3n/triad-core/internal": [CORE_INTERNAL],
    },
  });
}

const { getSession, makeTempDir } = useSharedTsSession("triad-sat-cast-");
const checkFile: typeof rawCheckFile = (file, opts) =>
  rawCheckFile(file, { session: getSession(), ...opts });

afterAll(async () => {
  await shutdownSmt();
});

describe("Saturating numeric casts (satI8..satUsize)", () => {
  test("managed JS runtime semantics across NaN, ±Inf, -0, boundaries, and bigint/integer clamping", () => {
    expect(satI8(NaN)).toBe(0);
    expect(Object.is(satI8(-0.7), 0)).toBe(true);
    expect(satI8(-Infinity)).toBe(-128);
    expect(satI8(Infinity)).toBe(127);
    expect(satI8(-129.9)).toBe(-128);
    expect(satI8(127.9)).toBe(127);
    expect(satI8(-42.9)).toBe(-42);
    expect(satI8(999n)).toBe(127);
    expect(satI8(-999n)).toBe(-128);

    expect(satI16(NaN)).toBe(0);
    expect(satI16(-40000.5)).toBe(-32768);
    expect(satI16(40000.5)).toBe(32767);
    expect(satI16(-123.7)).toBe(-123);

    expect(satI32(NaN)).toBe(0);
    expect(Object.is(satI32(-0.5), 0)).toBe(true);
    expect(satI32(-Infinity)).toBe(-2147483648);
    expect(satI32(Infinity)).toBe(2147483647);
    expect(satI32(-3e9)).toBe(-2147483648);
    expect(satI32(3e9)).toBe(2147483647);
    expect(satI32(123.9)).toBe(123);
    expect(satI32(-123.9)).toBe(-123);

    expect(satU8(NaN)).toBe(0);
    expect(satU8(-0.5)).toBe(0);
    expect(satU8(-Infinity)).toBe(0);
    expect(satU8(Infinity)).toBe(255);
    expect(satU8(255.9)).toBe(255);
    expect(satU8(12.8)).toBe(12);
    expect(satU8(-5n)).toBe(0);
    expect(satU8(300n)).toBe(255);

    expect(satU16(NaN)).toBe(0);
    expect(satU16(-1)).toBe(0);
    expect(satU16(70000)).toBe(65535);

    expect(satU32(NaN)).toBe(0);
    expect(satU32(-10.5)).toBe(0);
    expect(satU32(5e9)).toBe(4294967295);

    expect(satUsize(NaN)).toBe(0);
    expect(satUsize(-10.5)).toBe(0);
    expect(satUsize(5e9)).toBe(4294967295);

    expect(satI64(NaN)).toBe(0n);
    expect(satI64(-0.9)).toBe(0n);
    expect(satI64(-Infinity)).toBe(-9223372036854775808n);
    expect(satI64(Infinity)).toBe(9223372036854775807n);
    expect(satI64(-(2 ** 63))).toBe(-9223372036854775808n);
    expect(satI64(2 ** 63)).toBe(9223372036854775807n);
    expect(satI64(2 ** 63 - 1024)).toBe(9223372036854774784n);
    expect(satI64(18446744073709551615n)).toBe(9223372036854775807n);

    expect(satU64(NaN)).toBe(0n);
    expect(satU64(-0.9)).toBe(0n);
    expect(satU64(-Infinity)).toBe(0n);
    expect(satU64(Infinity)).toBe(18446744073709551615n);
    expect(satU64(2 ** 64)).toBe(18446744073709551615n);
    expect(satU64(-1n)).toBe(0n);
    expect(satU64(18446744073709551615n)).toBe(18446744073709551615n);
  });

  test("C and Wasm differential parity in use rt + SMT proof without T003", async () => {
    const dir = makeTempDir("sat-diff-");
    writeProjectConfig(dir);
    const cCache = join(dir, "c-cache");
    const wCache = join(dir, "w-cache");

    const modFile = join(dir, "sat_mod.ts");
    writeFileSync(
      modFile,
      `import {
  ensures,
  f32,
  f64,
  i8,
  i16,
  i32,
  i64,
  satI8,
  satI16,
  satI32,
  satI64,
  satU8,
  satU16,
  satU32,
  satU64,
  satUsize,
  test,
  u8,
  u16,
  u32,
  u64,
  usize,
  type Test,
  type f32 as F32,
  type f64 as F64,
  type i8 as I8,
  type i16 as I16,
  type i32 as I32,
  type i64 as I64,
  type u8 as U8,
  type u16 as U16,
  type u32 as U32,
  type u64 as U64,
  type usize as Usize,
} from "@kw4r3n/triad-core";

const CONST_SAT_U8: U8 = satU8(300);
const CONST_SAT_I8: I8 = satI8(-500.5);

export function scaleRound(v: F64, s: F32): I32 {
  "use rt";
  return satI32(Math.round(v * f64(s)));
}

export function clampFromI64(x: I64): I32 {
  "use rt";
  ensures((r: I32) => r >= i32(-2147483648) && r <= i32(2147483647));
  return satI32(x);
}

export function clampByteFromI32(x: I32): U8 {
  "use rt";
  ensures((r: U8) => r >= u8(0) && r <= u8(255));
  return satU8(x);
}

export function clampI8FromU16(x: U16): I8 {
  "use rt";
  ensures((r: I8) => r >= i8(0) && r <= i8(127));
  return satI8(x);
}

export function clampUsizeFromF64(x: F64): Usize {
  "use rt";
  return satUsize(x);
}

export function floatToI16(x: F64): I16 {
  "use rt";
  return satI16(x);
}

export function floatToU16(x: F64): U16 {
  "use rt";
  return satU16(x);
}

export function floatToU32(x: F64): U32 {
  "use rt";
  return satU32(x);
}

export function floatToI64(x: F64): I64 {
  "use rt";
  return satI64(x);
}

export function floatToU64(x: F64): U64 {
  "use rt";
  return satU64(x);
}

export function intWideningAndId(a: I16, b: U32, c: U64): U64 {
  "use rt";
  const a32 = satI32(a);
  const bUsz = satUsize(b);
  const u8FromU64 = satU8(c);
  return u64(a32 >= i32(0) ? u8FromU64 : u8(0)) + u64(bUsz);
}

test("sat casts match across C and Wasm", (t: Test) => {
  const zero = 0.0;
  const nanVal = zero / zero;
  const posInf = 1.0 / zero;
  const negInf = -1.0 / zero;

  t.eq(CONST_SAT_U8, u8(255));
  t.eq(CONST_SAT_I8, i8(-128));

  t.eq(scaleRound(1.25, f32(1000.0)), i32(1250));
  t.eq(scaleRound(nanVal, f32(1.0)), i32(0));
  t.eq(scaleRound(posInf, f32(1.0)), i32(2147483647));
  t.eq(scaleRound(negInf, f32(1.0)), i32(-2147483648));
  t.eq(scaleRound(-0.2, f32(1.0)), i32(0));

  t.eq(clampFromI64(9000000000n), i32(2147483647));
  t.eq(clampFromI64(-9000000000n), i32(-2147483648));
  t.eq(clampFromI64(42n), i32(42));
  t.eq(clampByteFromI32(i32(-10)), u8(0));
  t.eq(clampByteFromI32(i32(999)), u8(255));
  t.eq(clampI8FromU16(u16(500)), i8(127));
  t.eq(clampI8FromU16(u16(12)), i8(12));

  t.eq(clampUsizeFromF64(nanVal), usize(0));
  t.eq(clampUsizeFromF64(-0.9), usize(0));
  t.eq(clampUsizeFromF64(1e12), usize(4294967295));

  t.eq(floatToI16(40000.9), i16(32767));
  t.eq(floatToI16(-40000.9), i16(-32768));
  t.eq(floatToU16(-1.5), u16(0));
  t.eq(floatToU16(70000.5), u16(65535));
  t.eq(floatToU32(-1.5), u32(0));
  t.eq(floatToU32(5e9), u32(4294967295));

  t.eq(floatToI64(nanVal), 0n);
  t.eq(floatToI64(-0.5), 0n);
  t.eq(floatToI64(posInf), 9223372036854775807n);
  t.eq(floatToI64(negInf), -9223372036854775808n);
  t.eq(floatToI64(9223372036854774784.0), 9223372036854774784n);

  t.eq(floatToU64(nanVal), 0n);
  t.eq(floatToU64(-0.5), 0n);
  t.eq(floatToU64(posInf), 18446744073709551615n);
  t.eq(floatToU64(18446744073709551616.0), 18446744073709551615n);
  t.eq(satU64(i64(-5)), 0n);

  t.eq(intWideningAndId(i16(5), u32(10), 999n), 265n);
  t.eq(intWideningAndId(i16(-1), u32(10), 999n), 10n);
});
`,
    );

    // 1. Check strict/rt cleanly passes
    const chk = await checkFile(modFile);
    expect(chk.diagnostics).toEqual([]);

    // 2. SMT prove: zero T003 obligations on saturating casts, zero failed/unknown/timeout
    const proveRes = await proveFile(modFile, { session: getSession() });
    for (const fn of proveRes.functions) {
      for (const obl of fn.obligations) {
        expect(obl.kind).not.toBe("T003");
        expect(obl.status).toBe("proved");
      }
    }

    // 3. Apply proved checks and verify saturating casts stay saturating in IR
    const lowered = lowerFileToIr(modFile, { session: getSession() });
    expect(lowered.diagnostics).toEqual([]);
    expect(lowered.ir).toBeDefined();
    const { proved } = await proveIrModule(lowered.ir!);
    const { ir: optIr } = applyProvedChecksToIr(lowered.ir!, proved);
    const scaleFn = optIr.fns.find((f) => f.name.endsWith("scaleRound"));
    expect(scaleFn).toBeDefined();
    expect(formatIrFn(scaleFn!)).toContain("sat:i32(");

    // 4. Run differential C + Wasm execution
    const diffRes = await runTestFile(modFile, {
      backend: "both",
      nativeOptions: { cacheDir: cCache },
      wasmOptions: { cacheDir: wCache },
    });
    expect(diffRes.diagnostics).toEqual([]);
    expect(diffRes.results).toEqual([{ name: "sat casts match across C and Wasm", ok: true }]);
  }, 30_000);

  test("rejects non-numeric argument with E2003", async () => {
    const dir = makeTempDir("sat-bad-");
    writeProjectConfig(dir);
    const badFile = join(dir, "bad.ts");
    writeFileSync(
      badFile,
      `import { satI32, type i32 as I32 } from "@kw4r3n/triad-core";
export function bad(flag: boolean): I32 {
  "use rt";
  // @ts-expect-error testing non-numeric strict diagnostic
  return satI32(flag);
}
`,
    );
    const chk = await checkFile(badFile);
    expect(chk.diagnostics.some((d) => d.code === "E2003")).toBe(true);
  });
});
