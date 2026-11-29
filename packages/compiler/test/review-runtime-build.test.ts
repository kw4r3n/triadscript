import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { createFakeSpawn } from "@triad/core";
import { capturing, formatArgs, shrinkRaw } from "@triad/core/internal";
import { fingerprintCIncludes, pruneCacheDir } from "../src/build-cache.ts";
import { buildProject } from "../src/build-browser.ts";
import { main as cliMain } from "../src/cli.ts";
import { emitManagedJs } from "../src/emit-managed.ts";
import { resolveGenDescFromTypeNode } from "../src/gendesc.ts";
import { BUNDLED_CORE_ENTRY, clearHeaderCheckCache } from "../src/index.ts";
import { serveMcp } from "../src/mcp.ts";
import { mutateFile } from "../src/mutate.ts";
import { checkFilesWithStrict } from "../src/overlay.ts";
import { resolveLocalSpecifier, runTestFile } from "../src/test-runner.ts";
import { SyntaxKind, type ts } from "../src/ts-host.ts";
import { parseNdjson, useSharedTsSession } from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-rev-rb-");

describe("Review Regressions: Core Runtime, GenDesc, Mutate, MCP, Emit, Builds, Spawn & Cache", () => {
  test("5.1, 5.9, 5.13: float shrink avoids (0,1) 2-cycle, shrinkStr avoids lone surrogates, formatArgs deduplicates Set/Map by SameValueZero", () => {
    // 5.1: 0.5 must NOT oscillate with 1 in f64 or f32
    let f64Steps = 0;
    const f64Best = shrinkRaw(
      [{ k: "num", t: "f64" }],
      [2],
      (cand) => {
        f64Steps++;
        const x = cand[0] as number;
        return x >= 0.5;
      },
      40,
    );
    expect(f64Best[0]).toBe(0.5);
    expect(f64Steps).toBeLessThan(20);

    let f64CycleSteps = 0;
    const f64AtHalf = shrinkRaw(
      [{ k: "num", t: "f64" }],
      [0.5],
      (cand) => {
        f64CycleSteps++;
        return (cand[0] as number) >= 0.5;
      },
      40,
    );
    expect(f64AtHalf[0]).toBe(0.5);
    expect(f64CycleSteps).toBeLessThan(10);

    let f32Steps = 0;
    const f32Best = shrinkRaw(
      [{ k: "num", t: "f32" }],
      [-2],
      (cand) => {
        f32Steps++;
        const x = cand[0] as number;
        return x <= -0.5;
      },
      40,
    );
    expect(f32Best[0]).toBe(-0.5);
    expect(f32Steps).toBeLessThan(20);

    // 5.9: shrinkStr must never produce lone surrogates on astral Unicode
    const seenStrs: string[] = [];
    const shrunkStr = shrinkRaw(
      [{ k: "str" }],
      ["a😀b"],
      (cand) => {
        const s = cand[0] as string;
        seenStrs.push(s);
        return s.includes("😀");
      },
      50,
    );
    expect(shrunkStr[0]).toBe("😀");
    for (const s of seenStrs) {
      expect(s).toBe(s.toWellFormed());
    }

    // 5.13: formatArgs deduplicates Set/Map matching SameValueZero (-0 == +0, NaN == NaN)
    const [fmtSet, fmtMap] = formatArgs(
      [
        { k: "set", of: { k: "num", t: "f64" } },
        { k: "map", key: { k: "num", t: "f64" }, val: { k: "str" } },
      ],
      [
        [-0, 0, NaN, NaN, 1],
        [
          [-0, "first"],
          [0, "second"],
          [NaN, "nan1"],
          [NaN, "nan2"],
        ],
      ],
    );
    expect(fmtSet).toEqual([0, "NaN", 1]);
    expect(fmtMap).toEqual([
      [0, "second"],
      ["NaN", "nan2"],
    ]);
  });

  test("5.6: FakeSpawn keeps SharedArrayBuffer backing shared for TypedArray and DataView slices", async () => {
    const fake = createFakeSpawn();
    const sab = new SharedArrayBuffer(32);
    const full = new Int32Array(sab);
    const sliceView = new Int32Array(sab, 8, 2);
    const dv = new DataView(sab, 16, 8);

    const p = fake.isolate(async (port, arr: Int32Array, view: DataView) => {
      Atomics.store(arr, 1, 777);
      view.setInt32(4, 999, true);
      port.send("done");
    }, sliceView, dv);

    expect(await p.recv()).toBe("done");
    await fake.stop();
    expect(full[3]).toBe(777);
    expect(new DataView(sab, 16, 8).getInt32(4, true)).toBe(999);
  });

  test("5.7: gendesc handles Readonly<Base>, empty base alias heritage in OwnedStruct, and readonly (T[]) / readonly ([A, B])", () => {
    const dir = makeTempDir();
    const file = join(dir, "types.ts");
    writeFileSync(
      file,
      `import type { OwnedStruct, i32 } from "@triad/core";

interface Base {
  a: number;
  b?: string;
}
export interface DerivedRO extends Readonly<Base> {
  c: boolean;
}

type Empty = {};
interface NativeRec extends Empty {
  readonly x: i32;
}
export type WrappedOS = OwnedStruct<NativeRec>;

export function checkTypes(
  _d: DerivedRO,
  _os: WrappedOS,
  _arr: readonly (i32[]),
  _tup: readonly ([i32, boolean]),
): void {}
`,
      "utf8",
    );

    const opened = getSession().openForFiles([file]);
    const host = opened.hostsByFile.get(file)!;
    const sf = host.getSourceFile(file)!;
    const fn = sf.statements.find((s) => s.kind === SyntaxKind.FunctionDeclaration) as ts.FunctionDeclaration;

    const r0 = resolveGenDescFromTypeNode(host, fn.parameters[0]!.type!);
    expect(r0.ok).toBe(true);
    if (r0.ok) {
      expect(r0.desc).toEqual({
        k: "rec",
        f: [
          { n: "a", d: { k: "num", t: "f64" } },
          { n: "b", d: { k: "str" }, opt: true },
          { n: "c", d: { k: "bool" } },
        ],
      });
    }

    const r1 = resolveGenDescFromTypeNode(host, fn.parameters[1]!.type!);
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.desc.k).toBe("ownedStruct");
    }

    const r2 = resolveGenDescFromTypeNode(host, fn.parameters[2]!.type!);
    expect(r2).toMatchObject({ ok: true, desc: { k: "arr", of: { k: "num", t: "i32" } } });

    const r3 = resolveGenDescFromTypeNode(host, fn.parameters[3]!.type!);
    expect(r3).toMatchObject({
      ok: true,
      desc: { k: "tup", e: [{ k: "num", t: "i32" }, { k: "bool" }] },
    });
  });

  test("5.2, 5.3, 5.10, 5.12, 5.16: mutate handles disposed/aliased/optional writebacks, default/re-export/timeoutMs cache keys, comment scan, and RtAudioBox.free", async () => {
    const dir = makeTempDir();
    const depFile = join(dir, "dep.ts");
    const barrelFile = join(dir, "barrel.ts");
    const mainFile = join(dir, "main.ts");
    const cacheFile = join(dir, "mutate.json");

    writeFileSync(
      depFile,
      `export default function defMul(x: number): number {
  return x * 2;
}
export function helperAdd(x: number): number {
  return x + 10;
}
`,
      "utf8",
    );
    writeFileSync(
      barrelFile,
      `export * from "./dep.ts";
export { default } from "./dep.ts";
export { helperAdd as aliasedAdd } from "./dep.ts";
`,
      "utf8",
    );
    writeFileSync(
      mainFile,
      `import {
  i32,
  rtAudioKernel,
  test,
  usize,
  Vec,
  type Alloc,
  type f32,
  type Slice,
  type Test,
} from "@triad/core";
import * as core from "@triad/core";
import defMul, { aliasedAdd, helperAdd } from "./barrel.ts";

type VecAlias = Vec<i32>;
type OptArr<T> = T[] | undefined;

export function bumpAliased(v: core.Mut<VecAlias>): void {
  if (v.length > usize(0)) {
    v.set(usize(0), i32(v.get(usize(0)) + 1));
  }
}

export function disposeReturned(alloc: Alloc, n: number): number {
  const v = makeStrictVec(alloc);
  v.dispose();
  return n + 1;
}

export function disposeMovedVec(v: Vec<i32>): number {
  const len = v.length;
  v.dispose();
  return len + 1;
}

function makeStrictVec(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, usize(2), i32(3));
}

export function optArrMut(xs: OptArr<number>): number {
  if (xs !== undefined && xs.length > 0) {
    const first = xs[0];
    if (first !== undefined) {
      xs[0] = first + 1;
      return xs[0] ?? 0;
    }
  }
  return 0;
}

export function truncWitnessRet(n: number): number[] {
  const fillVal = n > 0 ? 1 : 2;
  return new Array<number>(1100).fill(fillVal);
}

export function stringAndEmptySuppress(x: number): string {
  const msg = "// triad-equivalent: inside string";
  // triad-equivalent[]: empty brackets must not suppress
  const y = x + 1;
  return msg + String(y);
}

function renderAudio(_s: i32, out: core.Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  for (let i: usize = 0; i < frames; i += 1) {
    out.set(i, 0);
  }
}
export const k = rtAudioKernel(renderAudio);

export function freeBox(): number {
  const box = k.init(i32(1));
  box.free();
  return 42;
}

export function useImports(x: number): number {
  return defMul(x) + aliasedAdd(x) + helperAdd(x);
}

test("mutate suite", (t: Test) => {
  t.eq(useImports(2), 28);
  t.eq(freeBox(), 42);
  t.eq(stringAndEmptySuppress(1), "// triad-equivalent: inside string2");
  t.eq(optArrMut([10]), 11);
  const v = makeStrictVec(t.alloc());
  bumpAliased(v);
  t.eq(v.get(usize(0)), 4);
  v.dispose();
  t.eq(disposeReturned(t.alloc(), 5), 6);
  t.eq(disposeMovedVec(makeStrictVec(t.alloc())), 3);
  t.eq(truncWitnessRet(1)[0], 1);
});
`,
      "utf8",
    );

    const res1 = await mutateFile(mainFile, { session: getSession(), cache: true, cacheFile, timeoutMs: 2000 });
    expect(res1.diagnostics).toEqual([]);
    expect(res1.baselineFailure).toBeUndefined();
    // 5.12: oversized snapshots (>1024) emit "...(N)" safely
    const truncSurvived = res1.mutants.find(
      (m) => m.fn === "truncWitnessRet" && m.status === "survived" && m.witness !== undefined,
    );
    expect(truncSurvived?.witness?.base).toContain("...(1100)");
    expect(res1.baselineFailure).toBeUndefined();
    // Empty [] and string literal did NOT suppress + -> - in stringAndEmptySuppress
    expect(res1.mutants.some((m) => m.fn === "stringAndEmptySuppress" && m.op === "+ -> -")).toBe(true);
    // box.free() must NOT get delete-stmt
    expect(res1.mutants.some((m) => m.fn === "freeBox" && m.op === "delete-stmt")).toBe(false);

    // Second run with same timeoutMs hits cache
    const res2 = await mutateFile(mainFile, { session: getSession(), cache: true, cacheFile, timeoutMs: 2000 });
    expect(res2.summary.cached).toBe(res2.summary.total);

    // Changing timeoutMs invalidates cache
    const resDiffTimeout = await mutateFile(mainFile, {
      session: getSession(),
      cache: true,
      cacheFile,
      timeoutMs: 2500,
    });
    expect(resDiffTimeout.summary.cached).toBe(0);

    // Populate cache at 2500ms, then edit default export / named export in dep.ts -> must invalidate useImports
    writeFileSync(
      depFile,
      `export default function defMul(x: number): number {
  return x * 3;
}
export function helperAdd(x: number): number {
  return x + 10;
}
`,
      "utf8",
    );
    getSession().invalidateFiles([depFile]);
    const resAfterDepEdit = await mutateFile(mainFile, {
      session: getSession(),
      cache: true,
      cacheFile,
      timeoutMs: 2500,
    });
    expect(resAfterDepEdit.baselineFailure?.test).toBe("mutate suite");

    // Restore dep.ts & test cache hit -> invalidation on wildcard/named re-export change without baseline break
    writeFileSync(
      depFile,
      `export default function defMul(x: number): number {
  return x * 2;
}
export function helperAdd(x: number): number {
  return x + 10;
}
`,
      "utf8",
    );
    getSession().invalidateFiles([depFile]);
    await mutateFile(mainFile, { session: getSession(), cache: true, cacheFile, timeoutMs: 2500 });
    writeFileSync(
      depFile,
      `export default function defMul(x: number): number {
  return x + x;
}
export function helperAdd(x: number): number {
  return x + 5 + 5;
}
`,
      "utf8",
    );
    getSession().invalidateFiles([depFile]);
    const resReexportInvalidated = await mutateFile(mainFile, {
      session: getSession(),
      cache: true,
      cacheFile,
      timeoutMs: 2500,
    });
    const useImportsMutants = resReexportInvalidated.mutants.filter((m) => m.fn === "useImports");
    expect(useImportsMutants.length).toBeGreaterThan(0);
    expect(useImportsMutants.every((m) => !m.cached)).toBe(true);
  }, 30_000);

  test("5.8: MCP enforces jsonrpc 2.0, id type, empty request {} -> -32600, notifications with id -> -32601, non-empty overlay keys, and keeps -32602 for unknown resource URI", async () => {
    const inStream = new PassThrough();
    const outStream = new PassThrough();
    const responses: Record<string, unknown>[] = [];
    const waiters: ((r: Record<string, unknown>) => void)[] = [];
    const rl = createInterface({ input: outStream, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const obj = JSON.parse(line) as Record<string, unknown>;
      const w = waiters.shift();
      if (w) w(obj);
      else responses.push(obj);
    });
    const rpc = async (msg: unknown) => {
      inStream.write(`${JSON.stringify(msg)}\n`);
      if (responses.length > 0) return responses.shift()!;
      return await new Promise<Record<string, unknown>>((r) => waiters.push(r));
    };

    const done = serveMcp({ input: inStream, output: outStream, session: getSession() });

    expect(await rpc({})).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    });
    expect(await rpc({ jsonrpc: "1.0", id: 1, method: "ping" })).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32600, message: "Invalid Request" },
    });
    expect(await rpc({ jsonrpc: "2.0", id: null, method: "ping" })).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    });
    expect(await rpc({ jsonrpc: "2.0", id: { bad: 1 }, method: "ping" })).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    });
    expect(await rpc({ jsonrpc: "2.0", id: 9, method: "notifications/initialized" })).toMatchObject({
      jsonrpc: "2.0",
      id: 9,
      error: { code: -32601 },
    });
    expect(
      await rpc({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "triad_check", arguments: { file: "a.ts", overlays: { "": "export const x = 1;" } } },
      }),
    ).toMatchObject({
      jsonrpc: "2.0",
      id: 10,
      error: { code: -32602 },
    });
    expect(
      await rpc({
        jsonrpc: "2.0",
        id: 11,
        method: "resources/read",
        params: { uri: "triad://unknown" },
      }),
    ).toMatchObject({
      jsonrpc: "2.0",
      id: 11,
      error: { code: -32602 },
    });

    inStream.end();
    rl.close();
    expect(await done).toBe(0);
  });

  test("6.1, 6.7, 6.8, 6.13: ASI-safe await/mutation emit, numeric class field mutation, optional chaining slice checks, and labelled continue invariant", async () => {
    const dir = makeTempDir();
    // 6.1, 6.7, 6.13: emitManagedJs without ASI corruption, numeric class field mutation, labelled continue invariant
    const emitFile = join(dir, "emit_cases.ts");
    writeFileSync(
      emitFile,
      `import { invariant, test, type Test } from "@triad/core";

export async function semicolonFreeAsi(cb: () => boolean, p: Promise<number>): Promise<number> {
  cb()
  await p
  return 7
}

export function labelledContinueInv(xs: readonly number[]): number {
  let sum = 0;
  outer: for (const x of xs) {
    invariant(sum >= 0);
    for (let j = 0; j < 2; j++) {
      if (x < 0) {
        sum = -1;
        continue outer;
      }
    }
    sum += x;
  }
  return sum;
}

export class NumFieldHolder {
  1 = 10;
}

export function usesNumericField(x: number): number {
  class LocalNum {
    1 = 10;
  }
  return new LocalNum()[1] + x;
}

export function asiMutTargets(cb: () => boolean, cond: boolean): number {
  let x = 1
  cb()
  1
  cb()
  x += 2
  cb()
  cond && cb()
  return x
}

test("cases", async (t: Test) => {
  let calls = 0;
  const cb = (): boolean => {
    calls++;
    return true;
  };
  t.eq(await semicolonFreeAsi(cb, Promise.resolve(1)), 7);
  t.eq(calls, 1);
  t.eq(asiMutTargets(cb, false), 3);
  t.eq(usesNumericField(5), 15);
  t.traps("T010", () => { labelledContinueInv([-1]); });
});
`,
      "utf8",
    );

    const runRes = await runTestFile(emitFile, { session: getSession() });
    expect(runRes.diagnostics).toEqual([]);
    expect(runRes.results.every((r) => r.ok)).toBe(true);

    // 6.1 & 6.7 under mutation build
    const mutRes = await mutateFile(emitFile, { session: getSession(), cache: false });
    expect(mutRes.diagnostics).toEqual([]);
    expect(mutRes.baselineFailure).toBeUndefined();

    // 6.1: verify emitManagedJs with checkTrapBus does NOT add leading `(` on AwaitExpression
    const opened = getSession().openForFiles([emitFile]);
    const host = opened.hostsByFile.get(emitFile)!;
    const emittedWithTrapBus = emitManagedJs(host, emitFile, {
      native: {
        specifier: "./__fake_nat.mjs",
        ir: {
          fns: [],
          cSpecs: [],
          rtAudioKernels: [],
          irNameByKey: new Map(),
          fileExports: new Map(),
        },
        checkTrapBus: true,
      },
    });
    expect(emittedWithTrapBus.code).not.toMatch(/cb\(\)\s*\(/);

    // 6.8: renderSliceCheckedCall preserves ?. optional chaining
    const sliceOptFile = join(dir, "slice_opt.ts");
    writeFileSync(
      sliceOptFile,
      `import { i32, test, usize, Vec, type Alloc, type Mut, type Slice, type Test } from "@triad/core";

function bumpTwo(a: Mut<Slice<i32>>, b: Mut<Slice<i32>>): void {
  "use rt";
  if (a.length > usize(0) && b.length > usize(0)) {
    a.set(usize(0), i32(a.get(usize(0)) + b.get(usize(0))));
  }
}

export function callOpt(
  holder: { readonly fn?: typeof bumpTwo } | undefined,
  v1: Vec<i32>,
  v2: Vec<i32>,
): void {
  holder?.fn?.(v1, v2);
}

function mk(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, usize(1), i32(5));
}

test("optional chain slice", (t: Test) => {
  const v1 = mk(t.alloc());
  const v2 = mk(t.alloc());
  callOpt(undefined, v1, v2);
  callOpt({ fn: bumpTwo }, v1, v2);
  t.eq(v1.get(usize(0)), 10);
  v1.dispose();
  v2.dispose();
});
`,
      "utf8",
    );
    const sliceOptRes = await runTestFile(sliceOptFile, { session: getSession() });
    expect(sliceOptRes.diagnostics).toEqual([]);
    expect(sliceOptRes.results.every((r) => r.ok)).toBe(true);
  }, 30_000);

  test("6.2: isolate clean-exit preserves queued Port messages and forwarded Ports even if recv runs after worker exits", async () => {
    const dir = makeTempDir();
    writeFileSync(join(dir, "delay.mjs"), "export function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }\n", "utf8");
    writeFileSync(join(dir, "delay.d.mts"), "export function delay(ms: number): Promise<void>;\n", "utf8");
    const entry = join(dir, "iso_eof.ts");
    writeFileSync(
      entry,
      `import { i32, test, type Alloc, type Port, type Test } from "@triad/core";
import { delay } from "./delay.mjs";

function pingStrict(n: i32): i32 {
  "use owned";
  return i32(n + 1);
}

async function childWorker(port: Port<string, string>, alloc: Alloc): Promise<void> {
  const _ = pingStrict(i32(1));
  void alloc;
  port.send("msg1");
  port.send("msg2");
}

async function forwarderWorker(port: Port<Port<string, string>, never>, spPort: Port<string, string>): Promise<void> {
  port.send(spPort);
}

async function relayChild(port: Port<string, string>): Promise<void> {
  port.send("from-forwarded");
}

test("clean exit delivers queued messages and forwarded port", async (t: Test) => {
  const sp = t.spawn();
  const p = sp.isolateWithAlloc(t.alloc(), childWorker);
  // Give the worker plenty of time to post __triadPortClose + __triadDone and exit before calling recv().
  await delay(150);
  t.eq(await p.recv(), "msg1");
  t.eq(await p.recv(), "msg2");
  t.eq(await p.recv(), undefined);
  p.close();

  const inner = sp.isolate(relayChild);
  const fwd = sp.isolate(forwarderWorker, inner);
  await delay(150);
  const receivedPort = await fwd.recv();
  t.ok(receivedPort !== undefined);
  if (receivedPort !== undefined) {
    t.eq(await receivedPort.recv(), "from-forwarded");
    t.eq(await receivedPort.recv(), undefined);
    receivedPort.close();
  }
  t.eq(await fwd.recv(), undefined);
  fwd.close();
});
`,
      "utf8",
    );

    const res = await runTestFile(entry, { session: getSession(), backend: "wasm" });
    expect(res.diagnostics).toEqual([]);
    expect(res.results.every((r) => r.ok)).toBe(true);
  }, 30_000);

  test("6.3, 6.4, 6.5: --json browser node:* emits E4009 cleanly with zero stderr & empty outDir; symlinked workspace preserves relative paths", async () => {
    const dir = makeTempDir();
    const pkgDir = join(dir, "node_modules", "bad-node-pkg");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "bad-node-pkg", version: "1.0.0", type: "module", main: "index.mjs", types: "index.d.ts" }),
      "utf8",
    );
    writeFileSync(join(pkgDir, "index.d.ts"), "export function readTxt(p: string): string;\n", "utf8");
    writeFileSync(
      join(pkgDir, "index.mjs"),
      'import { readFileSync } from "node:fs"; export function readTxt(p) { return readFileSync(p, "utf8"); }\n',
      "utf8",
    );
    const badEntry = join(dir, "bad_node.ts");
    const badOut = join(dir, "bad-dist");
    writeFileSync(
      badEntry,
      `import { i32 } from "@triad/core";
import { readTxt } from "bad-node-pkg";

export function addStrict(a: i32): i32 {
  "use owned";
  return i32(a + 1);
}
export function readCfg(p: string): string {
  return readTxt(p);
}
`,
      "utf8",
    );

    let stdout = "";
    let stderr = "";
    const code = await cliMain(
      ["build", badEntry, "--target=browser", "-o", badOut, "--json"],
      (s) => {
        stdout += s;
      },
      (s) => {
        stderr += s;
      },
    );
    expect(code).toBe(1);
    expect(stderr).toBe("");
    const items = parseNdjson<{ kind: string; code?: string }>(stdout);
    expect(items.some((d) => d.kind === "diagnostic" && d.code === "E4009")).toBe(true);
    // 6.4: failed build leaves no partial module.wasm or bundle artifacts in outDir
    expect(existsSync(badOut) ? readdirSync(badOut) : []).toEqual([]);

    // 6.5: symlinked workspace preserves subdirectory paths in relativized IR / displayFile
    const realWs = join(dir, "real-ws");
    const linkWs = join(dir, "link-ws");
    mkdirSync(join(realWs, "sub"), { recursive: true });
    writeFileSync(
      join(realWs, "sub", "helper.ts"),
      `import { i32, requires } from "@triad/core";
export function inc(x: i32): i32 {
  "use owned";
  requires(x >= 0);
  return i32(x + 1);
}
export function checkVal(x: number): number {
  requires(x > 0);
  return x;
}
`,
      "utf8",
    );
    writeFileSync(
      join(realWs, "main.ts"),
      `import { i32 } from "@triad/core";
import { checkVal, inc } from "./sub/helper.ts";
export function run(x: i32): i32 {
  return inc(i32(checkVal(x)));
}
`,
      "utf8",
    );
    symlinkSync(realWs, linkWs);
    const linkOut = join(dir, "sym-dist");
    const symRes = await buildProject({
      entryFile: join(linkWs, "main.ts"),
      outDir: linkOut,
      target: "node",
      backend: "wasm",
      session: getSession(),
    });
    expect(symRes.diagnostics).toEqual([]);
    const appCode = readFileSync(join(linkOut, "app.js"), "utf8");
    expect(appCode).toContain("sub/helper.ts");
    expect(appCode).not.toContain("real-ws");
    expect(appCode).not.toContain("link-ws");
    const mod = (await import(pathToFileURL(join(linkOut, "app.js")).href)) as {
      load: () => Promise<{ exports: { run: (n: number) => number }; stop: () => Promise<void> }>;
    };
    const loaded = await mod.load();
    try {
      expect(loaded.exports.run(41)).toBe(42);
    } finally {
      await loaded.stop();
    }
  }, 30_000);

  test("6.9 & 6.11: build-cache protects fresh .tmp.* files and supports -idirafter; resolveLocalSpecifier handles '.' and '..'", () => {
    const dir = makeTempDir();
    // 6.9a: pruneCacheDir protects .tmp.* newer than 60s
    const cacheDir = join(dir, "cache");
    mkdirSync(cacheDir, { recursive: true });
    const oldEntry = join(cacheDir, "old.node");
    const keepEntry = join(cacheDir, "keep.node");
    const freshTmp = join(cacheDir, "new.123.0.1.tmp.c");
    writeFileSync(oldEntry, "old");
    writeFileSync(keepEntry, "keep");
    writeFileSync(freshTmp, "tmp");
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(oldEntry, oldTime, oldTime);

    pruneCacheDir(cacheDir, "keep.node", { maxEntries: 2, maxAgeMs: 60_000 });
    expect(existsSync(freshTmp)).toBe(true);
    expect(existsSync(keepEntry)).toBe(true);
    expect(existsSync(oldEntry)).toBe(false);

    // 6.9b: fingerprintCIncludes resolves headers via -idirafter
    const incDir = join(dir, "after_inc");
    mkdirSync(incDir, { recursive: true });
    const hdr = join(incDir, "custom_after.h");
    writeFileSync(hdr, "#define FOO 1\n");
    const fp1 = fingerprintCIncludes('#include "custom_after.h"\n', ["-idirafter", incDir]);
    writeFileSync(hdr, "#define FOO 2\n");
    const fp2 = fingerprintCIncludes('#include "custom_after.h"\n', [`-idirafter${incDir}`]);
    expect(fp1).not.toBe("");
    expect(fp2).not.toBe("");
    expect(fp1).not.toBe(fp2);

    // 6.11: bare "." and ".." local specifiers
    const sub = join(dir, "pkg", "sub");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(dir, "pkg", "index.ts"), "export const top = 1;\n");
    writeFileSync(join(sub, "index.ts"), "export const subIdx = 2;\n");
    const fromSub = join(sub, "caller.ts");
    writeFileSync(fromSub, "export const c = 3;\n");
    expect(resolveLocalSpecifier(".", fromSub)?.path).toContain(join("pkg", "sub", "index.ts"));
    expect(resolveLocalSpecifier("..", fromSub)?.path).toContain(join("pkg", "index.ts"));
  });

  test("5.5: captureRun truncates stale rejectionSinks on timeout and mutate isolates timed-out async coroutines", async () => {
    const dir = makeTempDir();
    const abortLogPath = join(dir, "stale-abort.log");
    writeFileSync(
      join(dir, "async_helpers.mjs"),
      [
        'import { appendFileSync } from "node:fs";',
        `const LOG_PATH = ${JSON.stringify(abortLogPath)};`,
        "export function delay(ms) { return new Promise((r) => setTimeout(r, ms)); }",
        "export function spawnBackground(fn, ms) {",
        "  void delay(ms).then(() => fn()).catch((err) => {",
        '    if (err instanceof Error && err.name === "StepLimitReached") appendFileSync(LOG_PATH, "x");',
        "  });",
        "}",
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(dir, "async_helpers.d.mts"),
      [
        "export function delay(ms: number): Promise<void>;",
        "export function spawnBackground(fn: () => void, ms: number): void;",
      ].join("\n") + "\n",
      "utf8",
    );

    // 5.5a: After a timeout inside capturing(), rejectionSinks is truncated so outer capturing() still receives subsequent unhandled rejections.
    const outerRejected = await capturing(async () => {
      await expect(
        capturing(
          async () => {
            await new Promise((r) => setTimeout(r, 80));
          },
          { ms: 15, createError: () => new Error("inner-capture-timeout") },
        ),
      ).rejects.toThrow(/inner-capture-timeout/);
      void Promise.reject(new Error("outer-caught-after-timeout"));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(
      outerRejected.some((e) => e instanceof Error && e.message === "outer-caught-after-timeout"),
    ).toBe(true);

    // 5.5b: Monotonic run token in mutate aborts stale background coroutine AND timed-out async loop mutants cleanly.
    const mutAsyncEntry = join(dir, "mut_async.ts");
    writeFileSync(
      mutAsyncEntry,
      `import { test, type Test } from "@triad/core";
import { delay, spawnBackground } from "./async_helpers.mjs";

export function addOne(x: number): number {
  return x + 1;
}

export async function asyncLoop(n: number): Promise<number> {
  let i = 0;
  let acc = 0;
  while (i < n) {
    // triad-equivalent[delete-stmt]: timing delay does not alter return count
    await delay(10);
    acc += 1;
    i += 1;
  }
  return acc;
}

test("first slow spawn", async (t: Test) => {
  spawnBackground(() => { void addOne(99); }, 25);
  t.eq(await asyncLoop(2), 2);
});

test("second test stays clean", async (t: Test) => {
  await delay(40);
  t.eq(addOne(10), 11);
});
`,
      "utf8",
    );
    const mutAsyncRes = await mutateFile(mutAsyncEntry, {
      session: getSession(),
      cache: false,
      timeoutMs: 120,
    });
    expect(mutAsyncRes.diagnostics).toEqual([]);
    expect(mutAsyncRes.baselineFailure).toBeUndefined();
    expect(mutAsyncRes.mutants.some((m) => m.fn === "asyncLoop" && m.status === "timeout")).toBe(true);
    expect(mutAsyncRes.mutants.some((m) => m.fn === "addOne" && m.status === "killed")).toBe(true);
    const staleAbortCount = readFileSync(abortLogPath, "utf8").length;
    expect(staleAbortCount).toBeGreaterThan(0);
  }, 30_000);

  test("Round 1 (6.1 & 9): ASI guards wrapped ExpressionStatements and AST suppression scan ignores regex/strings while allowing interpolation comments", async () => {
    const dir = makeTempDir();
    const asiEntry = join(dir, "asi_wrap.ts");
    writeFileSync(
      asiEntry,
      `import { test, type Test } from "@triad/core";

export function asiWrapped(cb: () => boolean, b: boolean, x: number | null): number {
  let n = 1
  cb()
  b && cb() satisfies boolean
  cb()
  n += 2, cb()
  cb()
  b && x !== null ? cb() : cb()
  return n
}

export function suppressEdges(a: number, b: number): number {
  const re = /\\/\\/ triad-equivalent/;
  const tpl = \`head // triad-equivalent
\${
  // triad-equivalent[+ -> -]
  a + 1
} tail\`;
  void re;
  void tpl;
  return b + 10;
}

test("asi & suppression", (t: Test) => {
  let hits = 0;
  const cb = (): boolean => {
    hits++;
    return true;
  };
  t.eq(asiWrapped(cb, true, 1), 3);
  t.eq(hits, 6);
  t.eq(suppressEdges(2, 3), 13);
});
`,
      "utf8",
    );

    const mutRes = await mutateFile(asiEntry, { session: getSession(), cache: false });
    expect(mutRes.diagnostics).toEqual([]);
    expect(mutRes.baselineFailure).toBeUndefined();
    expect(
      mutRes.mutants.some((m) => m.fn === "suppressEdges" && m.op === "+ -> -" && m.range.start.line === 19),
    ).toBe(false);
    expect(
      mutRes.mutants.some((m) => m.fn === "suppressEdges" && m.op === "+ -> -" && m.range.start.line === 23),
    ).toBe(true);
  }, 30_000);

  test("Round 2 (3 & 4): mutate cache handles anonymous default strict fn and invalidates on *.c.d.ts / C header edits", async () => {
    const dir = makeTempDir();
    const cacheFile = join(dir, ".triad-cache", "mutate.json");

    // 3: anonymous export default function in "use rt"
    const defFile = join(dir, "anon_default.ts");
    const mkDef = (c: number): string => `"use rt";
import { i32, type i32 as I32 } from "@triad/core";

export default function (x: I32): I32 {
  return x + i32(${c});
}
`;
    const defTestFile = join(dir, "anon_default_test.ts");
    writeFileSync(
      defTestFile,
      `import { i32, test, type Test } from "@triad/core";
import defFn from "./anon_default.ts";

test("default", (t: Test) => {
  t.ok(defFn(i32(4)) > i32(0));
});
`,
      "utf8",
    );
    writeFileSync(defFile, mkDef(1), "utf8");
    const d1 = await mutateFile(defTestFile, { session: getSession(), cacheFile, all: true });
    expect(d1.diagnostics).toEqual([]);
    expect(d1.summary.cached).toBe(0);
    expect(d1.mutants.some((m) => m.fn === "default" && m.witness !== undefined)).toBe(true);

    const d2 = await mutateFile(defTestFile, { session: getSession(), cacheFile, all: true });
    expect(d2.summary.cached).toBe(d2.mutants.length);

    // Edit constant inside anonymous default body without changing line/col/op/reachedCount
    writeFileSync(defFile, mkDef(2), "utf8");
    getSession().invalidateFiles([defFile]);
    const d3 = await mutateFile(defTestFile, { session: getSession(), cacheFile, all: true });
    expect(d3.summary.cached).toBe(0);

    // Generic anonymous default in strict/rt reports uninstantiated-generic
    const genDefFile = join(dir, "anon_gen_default.ts");
    writeFileSync(
      genDefFile,
      `"use rt";
export default function <T>(x: T): T {
  return x;
}
`,
      "utf8",
    );
    const gRes = await mutateFile(genDefFile, { session: getSession(), cache: false });
    expect(gRes.summary.skipped.some((s) => s.fn === "default" && s.reason === "uninstantiated-generic")).toBe(true);

    // 4: C header / *.c.d.ts edit invalidates mutate cache
    const cDir = join(dir, "c_cache");
    const incDir = join(cDir, "inc");
    const pcDir = join(cDir, "pkgconfig");
    mkdirSync(incDir, { recursive: true });
    mkdirSync(pcDir, { recursive: true });
    const hdrFile = join(incDir, "r2_c.h");
    writeFileSync(hdrFile, "#pragma once\n#define R2_VAL 10\nstatic inline int r2_add(int x) { return x + R2_VAL; }\n", "utf8");
    writeFileSync(
      join(pcDir, "r2pkg.pc"),
      `Name: r2pkg\nDescription: r2 test pkg\nVersion: 1.0.0\nCflags: -I${incDir}\nLibs:\n`,
      "utf8",
    );
    writeFileSync(
      join(cDir, "tsconfig.json"),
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
            paths: { "@triad/core": [BUNDLED_CORE_ENTRY] },
          },
          include: ["*.ts", "*.c.d.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );

    const cDeclFile = join(cDir, "r2_c.c.d.ts");
    writeFileSync(
      cDeclFile,
      `declare module "c:r2pkg:r2_c.h" {
  import type { Ffi, i32 } from "@triad/core";
  export function r2_add(ffi: Ffi, x: i32): i32;
}
`,
      "utf8",
    );

    const cAppFile = join(cDir, "c_app.ts");
    writeFileSync(
      cAppFile,
      `import { cCallRt, i32, test, type i32 as I32, type Test } from "@triad/core";
import { r2_add } from "c:r2pkg:r2_c.h";

export function addViaC(x: I32): I32 {
  "use rt";
  "use unsafe";
  return cCallRt(r2_add, x) + i32(1);
}

export function pureCalc(x: I32): I32 {
  "use rt";
  return x + i32(1);
}

test("c app", (t: Test) => {
  t.eq(pureCalc(i32(2)), i32(3));
});
`,
      "utf8",
    );
    const prevPkgConfig = process.env.PKG_CONFIG_PATH;
    process.env.PKG_CONFIG_PATH = pcDir;
    clearHeaderCheckCache();
    try {
      const c1 = await mutateFile(cAppFile, {
        session: getSession(),
        cacheFile,
      });
      expect(c1.diagnostics).toEqual([]);
      expect(c1.summary.cached).toBe(0);

      const c2 = await mutateFile(cAppFile, {
        session: getSession(),
        cacheFile,
      });
      expect(c2.summary.cached).toBe(c2.mutants.length);

      // Edit C header only
      writeFileSync(hdrFile, "#pragma once\n#define R2_VAL 20\nstatic inline int r2_add(int x) { return x + R2_VAL; }\n", "utf8");
      const c3 = await mutateFile(cAppFile, {
        session: getSession(),
        cacheFile,
      });
      expect(c3.summary.cached).toBe(0);

      // Re-populate cache, then edit *.c.d.ts only
      const c4 = await mutateFile(cAppFile, {
        session: getSession(),
        cacheFile,
      });
      expect(c4.summary.cached).toBe(c4.mutants.length);

      writeFileSync(
        cDeclFile,
        `declare module "c:r2pkg:r2_c.h" {
  import type { Ffi, i32 } from "@triad/core";
  export function r2_add(ffi: Ffi, x: i32): i32;
  export const R2_VAL: i32;
}
`,
        "utf8",
      );
      getSession().invalidateFiles([cDeclFile]);
      const c5 = await mutateFile(cAppFile, {
        session: getSession(),
        cacheFile,
      });
      expect(c5.diagnostics).toEqual([]);
      expect(c5.summary.cached).toBe(0);
    } finally {
      if (prevPkgConfig === undefined) delete process.env.PKG_CONFIG_PATH;
      else process.env.PKG_CONFIG_PATH = prevPkgConfig;
      clearHeaderCheckCache();
    }
  }, 30_000);
});
