import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { checkFile as rawCheckFile, explainCode, runTestFile } from "../src/index.ts";
import { parseNdjson, runCli, useSharedTsSession } from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-5c2-unused-result-");
const checkFile: typeof rawCheckFile = (file, opts) =>
  rawCheckFile(file, { session: getSession(), ...opts });

describe("Stage 5C-2 Slice 5C2-1: E2015 unused Result<T, E> diagnostic", () => {
  test("managed layer catches all discarded Result<T, E> forms with E2015 and no auto-fix", async () => {
    const dir = makeTempDir("managed-e2015-");
    const barrelFile = join(dir, "barrel.ts");
    const file = join(dir, "bad-results.ts");

    writeFileSync(barrelFile, `export { Result } from "@kw4r3n/triad-core";\n`);

    const src = `import { Result, type HostCaps } from "@kw4r3n/triad-core";
import { Result as BarrelResult } from "./barrel.ts";

type MyRes = Result<number, string>;
type GenRes<T> = Result<T, string>;
type TaggedRes = Result<number, string> & { readonly tag: true };

declare function okFn(): Result<number, string>;
declare function asyncResult(): Promise<Result<number, string>>;
declare function maybeResult(): Result<number, string> | undefined;
declare function aliasFn(): MyRes;
declare function genAliasFn(): GenRes<number>;
declare function taggedFn(): TaggedRes;
declare function barrelFn(): BarrelResult<number, string>;

export async function badManaged(
  cond: boolean,
  host: HostCaps,
  narrowed: Result<number, string>,
): Promise<number> {
  okFn();
  Result.ok(1);
  Result.err("x");
  await asyncResult();
  maybeResult();
  cond ? okFn() : 0;
  cond && okFn();
  (okFn(), 1);
  const commaVal = (okFn(), 2);
  okFn(), 3;
  for (okFn(); false; okFn()) {}
  aliasFn();
  genAliasFn();
  taggedFn();
  barrelFn();
  host.js.try(() => 1);
  await host.js.tryAsync(async () => await Promise.resolve(2));
  if (narrowed.kind === "ok") {
    narrowed;
  }
  return commaVal;
}

export function badGeneric<T extends Result<number, string>>(x: T): void {
  x;
}
`;
    writeFileSync(file, src);

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e2015 = res.diagnostics.filter((d) => d.code === "E2015");
    expect(e2015.length).toBe(20);
    for (const d of e2015) {
      expect(d.severity).toBe("error");
      expect(d.data).toEqual({ kind: "unused-result" });
      expect(d.fixes).toBeUndefined();
      expect(d.message).toContain("void expr");
    }

    // check --fix must NOT modify the file or provide auto-fixes for E2015
    const fixRes = await runCli(["check", "--fix", "--json", file]);
    expect(fixRes.code).toBe(1);
    expect(readFileSync(file, "utf8")).toBe(src);
    const items = parseNdjson<{ kind: string; code?: string; fixes?: unknown[] }>(fixRes.stdout);
    expect(items.some((i) => i.kind === "fixed")).toBe(false);
    expect(items.filter((i) => i.code === "E2015").every((i) => i.fixes === undefined)).toBe(true);
  });

  test("strict (use owned) and rt (use rt) catch unused Result<i32, i32> and Result<OwnedStruct<...>, i32> with E2015", () => {
    const dir = makeTempDir("strict-rt-e2015-");
    const file = join(dir, "bad-strict-rt.ts");
    writeFileSync(
      file,
      `import {
  OwnedStruct, Result, Vec, i32,
  type Alloc, type OwnedStruct as OwnedStructT, type Vec as VecT, type i32 as I32,
} from "@kw4r3n/triad-core";

interface Box {
  count: I32;
  items: VecT<I32>;
}

function rtResult(x: I32): Result<I32, I32> {
  "use rt";
  if (x > 0) return Result.ok<I32>(x);
  return Result.err<I32>(-1);
}

function ownedResult(alloc: Alloc, ok: boolean): Result<OwnedStructT<Box>, I32> {
  "use owned";
  if (!ok) return Result.err<I32>(404);
  return Result.ok<OwnedStructT<Box>>(
    OwnedStruct.create<Box>({ count: 1, items: Vec.filled<I32>(alloc, 2, 7) }),
  );
}

export function badRtCaller(x: I32): I32 {
  "use rt";
  rtResult(x);
  Result.ok<I32>(i32(2));
  return x;
}

export function badStrictCaller(alloc: Alloc, x: I32): I32 {
  "use owned";
  ownedResult(alloc, true);
  rtResult(x);
  return x;
}
`,
    );

    const res = checkFile(file);
    expect(res.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    const e2015 = res.diagnostics.filter((d) => d.code === "E2015");
    expect(e2015.length).toBe(4);
    expect(e2015.every((d) => d.fixes === undefined && d.data?.kind === "unused-result")).toBe(true);
  });

  test("negative controls: bound/returned/voided Result, Arena.mark, user tagged union, and unawaited Promise<Result> emit zero E2015", () => {
    const dir = makeTempDir("neg-e2015-");
    const okFile = join(dir, "ok-controls.ts");
    writeFileSync(
      okFile,
      `import { Arena, Result, i32, type Alloc, type i32 as I32 } from "@kw4r3n/triad-core";

type UserTagged =
  | { readonly kind: "ok"; readonly value: number }
  | { readonly kind: "err"; readonly error: string };

declare function okFn(): Result<number, string>;
declare function asyncResult(): Promise<Result<number, string>>;
declare function userTaggedFn(): UserTagged;
declare function wrappedObjFn(): { readonly res: Result<number, string> };
declare function wrappedArrFn(): Result<number, string>[];

export async function allowedManaged(rOptInit: Result<number, string> | undefined): Promise<Result<number, string>> {
  void okFn();
  void (await asyncResult());
  const bound = okFn();
  let assigned: Result<number, string> = Result.ok(1);
  assigned = okFn();
  let rOpt = rOptInit;
  rOpt ??= okFn();
  const commaVoid = (void okFn(), 1);
  for (let loopR = okFn(); false; loopR = okFn()) {
    void loopR;
  }
  const concise = (): Result<number, string> => okFn();
  void concise();
  void bound;
  void assigned;
  void rOpt;
  void commaVoid;

  // User-defined tagged union with identical shape must NOT trigger E2015
  userTaggedFn();
  ({ kind: "ok", value: 1 } as const);

  // Wrapper types and method/function references must NOT trigger E2015
  wrappedObjFn();
  wrappedArrFn();
  okFn;
  Result.ok;

  return okFn();
}

export function allowedStrictArenaMark(alloc: Alloc): I32 {
  "use owned";
  const a = Arena.create(alloc, 64);
  a.mark();
  a.reset();
  return i32(1);
}
`,
    );

    const okRes = checkFile(okFile);
    expect(okRes.diagnostics).toEqual([]);

    // Unawaited Promise<Result<T, E>> and Promise<Result> | Result must emit ONLY E2002 (never E2015),
    // while Result<Promise<number>, string> emits ONLY E2015 (never E2002).
    const promiseFile = join(dir, "promise-result.ts");
    writeFileSync(
      promiseFile,
      `import { Result } from "@kw4r3n/triad-core";

declare function okFn(): Result<number, string>;
declare function asyncResult(): Promise<Result<number, string>>;
declare function resultOfPromise(): Result<Promise<number>, string>;

export function unawaitedPromiseResult(cond: boolean): void {
  asyncResult();
  cond ? asyncResult() : okFn();
  resultOfPromise();
}
`,
    );

    const promiseRes = checkFile(promiseFile);
    expect(promiseRes.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
    expect(promiseRes.diagnostics.map((d) => d.code)).toEqual(["E2002", "E2002", "E2015"]);
  });

  test("void Result in strict (use owned) and rt (use rt) passes checkFile and executes across --backend=both with liveAllocs === 0", async () => {
    const dir = makeTempDir("exec-void-result-");
    const file = join(dir, "exec-void.ts");
    writeFileSync(
      file,
      `import {
  OwnedStruct, Result, Vec, i32, test,
  type Alloc, type OwnedStruct as OwnedStructT, type Test, type Vec as VecT, type i32 as I32,
} from "@kw4r3n/triad-core";

interface Payload {
  count: I32;
  items: VecT<I32>;
}

function rtCompute(x: I32): Result<I32, I32> {
  "use rt";
  if (x >= 0) return Result.ok<I32>(x + 1);
  return Result.err<I32>(-1);
}

function makeOwnedResult(alloc: Alloc, ok: boolean, n: I32): Result<OwnedStructT<Payload>, I32> {
  "use owned";
  if (!ok) return Result.err<I32>(404);
  return Result.ok<OwnedStructT<Payload>>(
    OwnedStruct.create<Payload>({ count: n, items: Vec.filled<I32>(alloc, 3, n) }),
  );
}

function runRtVoid(x: I32): I32 {
  "use rt";
  void rtCompute(x);
  const res = rtCompute(x);
  void res;
  if (res.kind === "ok") return res.value;
  return res.error;
}

function runStrictVoid(alloc: Alloc): I32 {
  "use owned";
  void makeOwnedResult(alloc, true, i32(5));
  void makeOwnedResult(alloc, false, i32(6));
  void rtCompute(i32(9));
  const tempRes = makeOwnedResult(alloc, true, i32(10));
  void tempRes;
  const handled = makeOwnedResult(alloc, true, i32(20));
  if (handled.kind === "ok") {
    return handled.value.count + i32(handled.value.items.length);
  }
  return handled.error;
}

test("void Result in strict/rt executes identically on C and Wasm with zero leaks", (t: Test) => {
  const alloc = t.alloc();
  void rtCompute(i32(4));
  t.eq(runRtVoid(i32(7)), 8);
  t.eq(runRtVoid(i32(-3)), -1);
  t.eq(runStrictVoid(alloc), 23);

  const okRes = makeOwnedResult(alloc, true, i32(12));
  t.eq(okRes.kind, "ok");
  if (okRes.kind === "ok") {
    using owned = okRes.value;
    t.eq(owned.count, 12);
    t.eq(owned.items.length, 3);
  }
  t.eq(t.allocStats().liveAllocs, 0);
});
`,
    );

    expect(checkFile(file).diagnostics).toEqual([]);

    const runRes = await runTestFile(file, {
      backend: "both",
      nativeOptions: { cacheDir: join(dir, "c-cache") },
      wasmOptions: { cacheDir: join(dir, "w-cache") },
    });
    expect(runRes.diagnostics).toEqual([]);
    expect(runRes.skipped).toBe(0);
    expect(runRes.results).toEqual([
      { name: "void Result in strict/rt executes identically on C and Wasm with zero leaks", ok: true },
    ]);
  }, 30_000);

  test("explainCode and triad explain E2015 work", async () => {
    const entry = explainCode("E2015");
    expect(entry).toBeDefined();
    expect(entry?.code).toBe("E2015");
    expect(entry?.phase).toBe("P2");
    expect(entry?.title).toContain("Result");
    expect(entry?.remediation).toContain("void");
    expect(entry?.kinds).toBeUndefined();

    const textRes = await runCli(["explain", "E2015"]);
    expect(textRes.code).toBe(0);
    expect(textRes.stderr).toBe("");
    expect(textRes.stdout).toContain("E2015 [P2]");
    expect(textRes.stdout).toContain("Result");
    expect(textRes.stdout).toContain("void");

    const jsonRes = await runCli(["explain", "--json", "E2015"]);
    expect(jsonRes.code).toBe(0);
    expect(jsonRes.stderr).toBe("");
    const parsed = JSON.parse(jsonRes.stdout.trim()) as {
      kind: string;
      code: string;
      phase: string;
      title: string;
      remediation: string;
    };
    expect(parsed.kind).toBe("explain");
    expect(parsed.code).toBe("E2015");
    expect(parsed.phase).toBe("P2");
    expect(parsed.title).toContain("Result");
    expect(parsed.remediation).toContain("void");
  });
});
