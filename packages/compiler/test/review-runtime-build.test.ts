import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { describe, expect, test } from "vitest";
import { Resource, Trap, createFakeSpawn, f32, i64, i8, u32, u8 } from "@kw4r3n/triad-core";
import {
  NATIVE_HANDLE_SYMBOL,
  OWNS_HANDLE_SYMBOL,
  PACK_HANDLE_SYMBOL,
  RECLAIM_RING_TOKEN_SYMBOL,
  Test,
  TestFailure,
  capturing,
  createMessagePortTriadPort,
  formatArgs,
  packTransferMessage,
  reclaimTransferTokens,
  registerActiveNativeInstance,
  shrinkRaw,
  unregisterActiveNativeInstance,
  type MessagePortLike,
} from "@kw4r3n/triad-core/internal";
import {
  fingerprintCIncludes,
  fingerprintCLibs,
  mergeWriteJsonCacheAtomic,
  pruneCacheDir,
  readJsonCache,
} from "../src/build-cache.ts";
import { buildProject } from "../src/build.ts";
import { emitBuildManagedGraph } from "../src/build-common.ts";
import { buildNodeLibrary } from "../src/build-node.ts";
import { main as cliMain } from "../src/cli.ts";
import { emitManagedJs } from "../src/emit-managed.ts";
import { resolveGenDescFromTypeNode } from "../src/gendesc.ts";
import { BUNDLED_CORE_ENTRY, clearHeaderCheckCache, explainCode } from "../src/index.ts";
import { serveMcp } from "../src/mcp.ts";
import { mutateFile } from "../src/mutate.ts";
import { checkFilesWithStrict } from "../src/overlay.ts";
import { createNodeSpawnHost, renderNodeWorkerBootstrapModule } from "../src/spawn-node.ts";
import { resolveLocalSpecifier } from "../src/project-graph.ts";
import { runTestFile } from "../src/test-runner.ts";
import { BUNDLED_CORE_INTERNAL_ENTRY, SyntaxKind, type ts } from "../src/ts-host.ts";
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
      `import type { OwnedStruct, i32 } from "@kw4r3n/triad-core";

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

  test("5.2, 5.3, 5.10, 5.12, 5.16: mutate handles disposed/aliased/optional writebacks, default/re-export/timeoutMs cache keys, comment scan, and RtAudioBox.dispose", async () => {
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
} from "@kw4r3n/triad-core";
import * as core from "@kw4r3n/triad-core";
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
  box.dispose();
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
    // box.dispose() must NOT get delete-stmt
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
      `import { invariant, test, type Test } from "@kw4r3n/triad-core";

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

    // 6.8: same-root borrowed slices reject ?. with E3005 (optional-chain-slice-overlap),
    //      and narrowed optional calls run renderSliceCheckedCall + T013 overlap checks.
    const sliceOptBadFile = join(dir, "slice_opt_bad.ts");
    writeFileSync(
      sliceOptBadFile,
      `import { i32, usize, Vec, type Mut, type Ref, type Slice } from "@kw4r3n/triad-core";

function bumpTwo(a: Mut<Slice<i32>>, b: Ref<Slice<i32>>): void {
  "use rt";
  if (a.length > usize(0) && b.length > usize(0)) {
    a.set(usize(0), i32(a.get(usize(0)) + b.get(usize(0))));
  }
}

export function callOptBad(
  holder: { readonly fn?: typeof bumpTwo } | undefined,
  v: Mut<Vec<i32>>,
): void {
  holder?.fn?.(v.borrowSlice(usize(0), usize(1)), v.borrowSlice(usize(1), usize(2)));
}
`,
      "utf8",
    );
    const badOptChk = checkFilesWithStrict([sliceOptBadFile], { session: getSession() });
    expect(
      badOptChk.diagnostics.some(
        (d) =>
          d.code === "E3005" &&
          (d.data as { readonly kind?: string } | undefined)?.kind === "optional-chain-slice-overlap",
      ),
    ).toBe(true);

    const sliceOptFile = join(dir, "slice_opt.ts");
    writeFileSync(
      sliceOptFile,
      `import { i32, test, usize, Vec, type Alloc, type Mut, type Ref, type Slice, type Test } from "@kw4r3n/triad-core";

function bumpTwo(a: Mut<Slice<i32>>, b: Ref<Slice<i32>>): void {
  "use rt";
  if (a.length > usize(0) && b.length > usize(0)) {
    a.set(usize(0), i32(a.get(usize(0)) + b.get(usize(0))));
  }
}

export function callOpt(
  holder: { readonly fn?: typeof bumpTwo } | undefined,
  v: Mut<Vec<i32>>,
): void {
  if (holder?.fn !== undefined) {
    holder.fn(v.borrowSlice(usize(0), usize(1)), v.borrowSlice(usize(1), usize(2)));
  }
}

export function callOptOverlap(
  holder: { readonly fn?: typeof bumpTwo } | undefined,
  v: Mut<Vec<i32>>,
): void {
  if (holder?.fn !== undefined) {
    holder.fn(v.borrowSlice(usize(0), usize(2)), v.borrowSlice(usize(1), usize(2)));
  }
}

function mk(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.filled<i32>(alloc, usize(2), i32(5));
}

test("optional chain slice", (t: Test) => {
  const v = mk(t.alloc());
  callOpt(undefined, v);
  callOpt({ fn: bumpTwo }, v);
  t.eq(v.get(usize(0)), 10);
  t.traps("T013", () => {
    callOptOverlap({ fn: bumpTwo }, v);
  });
  v.dispose();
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
      `import { i32, test, type Alloc, type Port, type Test } from "@kw4r3n/triad-core";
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
      `import { i32 } from "@kw4r3n/triad-core";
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
      `import { i32, requires } from "@kw4r3n/triad-core";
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
      `import { i32 } from "@kw4r3n/triad-core";
import { checkVal, inc } from "./sub/helper.ts";
export function run(x: i32): i32 {
  return inc(i32(checkVal(x)));
}
`,
      "utf8",
    );
    symlinkSync(realWs, linkWs, process.platform === "win32" ? "junction" : undefined);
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
      `import { test, type Test } from "@kw4r3n/triad-core";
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
      `import { test, type Test } from "@kw4r3n/triad-core";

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
import { i32, type i32 as I32 } from "@kw4r3n/triad-core";

export default function (x: I32): I32 {
  return x + i32(${c});
}
`;
    const defTestFile = join(dir, "anon_default_test.ts");
    writeFileSync(
      defTestFile,
      `import { i32, test, type Test } from "@kw4r3n/triad-core";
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
      `Name: r2pkg\nDescription: r2 test pkg\nVersion: 1.0.0\nCflags: -I${incDir.replace(/\\/g, "/")}\nLibs:\n`,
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
            paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] },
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
  import type { Ffi, i32 } from "@kw4r3n/triad-core";
  export function r2_add(ffi: Ffi, x: i32): i32;
}
`,
      "utf8",
    );

    const cAppFile = join(cDir, "c_app.ts");
    writeFileSync(
      cAppFile,
      `import { cCallRt, i32, test, type i32 as I32, type Test } from "@kw4r3n/triad-core";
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
  import type { Ffi, i32 } from "@kw4r3n/triad-core";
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

  test("Tier 1 (1, 2): reclaimTransferTokens prefers packedTokenOrigin & shields C rings from Wasm; failWaiters does not re-arm hasPendingError", async () => {
    const trapBusSym = Symbol.for("triad.trapBusPtr");
    const cReclaimed: unknown[] = [];
    const wasmReclaimed: unknown[] = [];
    const fakeCHandle = { [NATIVE_HANDLE_SYMBOL]: true, dispose() {} };
    const cInst = {
      [trapBusSym]: 0x1234n,
      [OWNS_HANDLE_SYMBOL]: (h: unknown) => h === fakeCHandle,
      [PACK_HANDLE_SYMBOL]: () => ({
        __triadPackedHandle: true,
        kind: "ringTx",
        backend: "c",
        ptr: 0x5678n,
      }),
      [RECLAIM_RING_TOKEN_SYMBOL]: (tok: unknown) => {
        cReclaimed.push(tok);
      },
    };
    const wasmInst = {
      [trapBusSym]: 0n,
      [OWNS_HANDLE_SYMBOL]: () => false,
      [PACK_HANDLE_SYMBOL]: () => {
        throw new Error("unexpected pack");
      },
      [RECLAIM_RING_TOKEN_SYMBOL]: (tok: unknown) => {
        wasmReclaimed.push(tok);
      },
    };

    registerActiveNativeInstance(cInst as never);
    registerActiveNativeInstance(wasmInst as never);
    try {
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      // Even when packTransferMessage receives `wasmInst` as preferred inst, rollback MUST reclaim C token on `cInst` (origin).
      expect(() => packTransferMessage([fakeCHandle, cyclic], [], wasmInst as never)).toThrow(/cyclic/);
      expect(cReclaimed).toHaveLength(1);
      expect(wasmReclaimed).toHaveLength(0);

      // Deserialized C token (no packedTokenOrigin entry) routed with `wasmInst` still finds `cInst` and never hits Wasm.
      const wireCTok = { __triadPackedHandle: true, kind: "ringRx", backend: "c", ptr: 0x9999n };
      reclaimTransferTokens(wireCTok, wasmInst as never);
      expect(cReclaimed).toHaveLength(2);
      expect(wasmReclaimed).toHaveLength(0);
    } finally {
      unregisterActiveNativeInstance(wasmInst as never);
      unregisterActiveNativeInstance(cInst as never);
    }

    // With NO C instance registered, a C token MUST never be passed to Wasm's RECLAIM_RING_TOKEN_SYMBOL.
    registerActiveNativeInstance(wasmInst as never);
    try {
      const isolatedCTok = { __triadPackedHandle: true, kind: "ringTx", backend: "c", ptr: 0xdeadn };
      reclaimTransferTokens(isolatedCTok, wasmInst as never);
      expect(wasmReclaimed).toHaveLength(0);
    } finally {
      unregisterActiveNativeInstance(wasmInst as never);
    }

    // 2a: Duplicate failWaiters (waiter present on 1st delivery) must NOT re-arm hasPendingError.
    const mcA = new MessageChannel();
    let deliveredA = 0;
    const mpA = createMessagePortTriadPort<unknown, unknown>(mcA.port1 as unknown as MessagePortLike, {
      onErrorDelivered() {
        deliveredA++;
      },
    });
    const peerA = createMessagePortTriadPort<unknown, unknown>(mcA.port2 as unknown as MessagePortLike);
    const recvA = mpA.recv();
    peerA.closeWithTrap(new Trap("T006", "trap-once-waiter"));
    mpA.notifyPeerTrap(new Trap("T006", "trap-once-waiter"));
    await expect(recvA).rejects.toThrow(/trap-once-waiter/);
    await new Promise((r) => setTimeout(r, 20));
    mpA.notifyPeerTrap(new Trap("T006", "trap-once-waiter"));
    expect(await mpA.recv()).toBeUndefined();
    expect(deliveredA).toBe(1);
    mpA.close();
    peerA.close();

    // 2b: Duplicate failWaiters after recv() already consumed pendingError must NOT re-arm hasPendingError.
    const mcB = new MessageChannel();
    let deliveredB = 0;
    const mpB = createMessagePortTriadPort<unknown, unknown>(mcB.port1 as unknown as MessagePortLike, {
      onErrorDelivered() {
        deliveredB++;
      },
    });
    const peerB = createMessagePortTriadPort<unknown, unknown>(mcB.port2 as unknown as MessagePortLike);
    peerB.closeWithTrap(new Trap("T006", "trap-once-queued"));
    await new Promise((r) => setTimeout(r, 20));
    await expect(mpB.recv()).rejects.toThrow(/trap-once-queued/);
    mpB.notifyPeerTrap(new Trap("T006", "trap-once-queued"));
    expect(await mpB.recv()).toBeUndefined();
    expect(deliveredB).toBe(1);
    mpB.close();
    peerB.close();
  });

  test("Tier 1 (3, 4, 5, 6): worker await l.stop() order, resumeCtx active check, workletUrl cache key, isolatePrefix export *, and switch await using", async () => {
    const dir = makeTempDir();

    // 3 & 5: Node & Browser builds place `await l.stop()` before `port.close()`, and browser worklet cache keys by `(audioCtx, workletUrl)`.
    const appDir = join(dir, "proj");
    mkdirSync(appDir, { recursive: true });
    writeFileSync(
      join(appDir, "a.ts"),
      `import { type Port } from "@kw4r3n/triad-core";
export async function workerA(port: Port<string, string>): Promise<void> {
  port.send("fromA");
}
`,
      "utf8",
    );
    writeFileSync(
      join(appDir, "b.ts"),
      `import { type Port } from "@kw4r3n/triad-core";
export async function workerB(port: Port<string, string>): Promise<void> {
  port.send("fromB");
}
`,
      "utf8",
    );
    const entry = join(appDir, "entry.ts");
    writeFileSync(
      entry,
      `import { f32, rtAudioKernel, type Mut, type Slice, type Spawn, type usize } from "@kw4r3n/triad-core";
import { workerA } from "./a.ts";
import { workerB } from "./b.ts";
export * from "./a.ts";
export * from "./b.ts";

function renderSilence(_g: f32, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  for (let i: usize = 0; i < frames; i += 1) {
    out.set(i, f32(0));
  }
}

export const silenceKernel = rtAudioKernel(renderSilence);

export async function runWorkers(spawn: Spawn): Promise<string> {
  using pa = spawn.isolate(workerA);
  using pb = spawn.isolate(workerB);
  const a = (await pa.recv()) ?? "";
  const b = (await pb.recv()) ?? "";
  return \`\${a}+\${b}\`;
}
`,
      "utf8",
    );

    const nodeOut = join(dir, "dist-node");
    const nodeBuilt = await buildNodeLibrary({
      entryFile: entry,
      outDir: nodeOut,
      target: "node",
      backend: "wasm",
      session: getSession(),
    });
    expect(nodeBuilt.diagnostics).toEqual([]);
    const nodeWorkerSrc = readFileSync(join(nodeOut, "triad-worker.js"), "utf8");
    const nodeAppSrc = readFileSync(join(nodeOut, "app.js"), "utf8");
    expect(nodeWorkerSrc).toContain("runWorkerIsolate");
    const nodeStopIdx = nodeAppSrc.indexOf("await l.stop()");
    expect(nodeStopIdx).toBeGreaterThan(-1);
    expect(nodeAppSrc.slice(nodeStopIdx, nodeStopIdx + 40)).toContain("port.close()");

    // 6a: Barrel `export * from "./a.ts"; export * from "./b.ts";` with isolates across files runs without ESM export collision.
    const nodeMod = (await import(pathToFileURL(join(nodeOut, "app.js")).href)) as {
      load: () => Promise<{
        exports: { runWorkers: (spawn: unknown) => Promise<string> };
        createHostCaps: () => { spawn: unknown };
        stop: () => Promise<void>;
      }>;
    };
    const nodeLoaded = await nodeMod.load();
    try {
      const caps = nodeLoaded.createHostCaps();
      expect(await nodeLoaded.exports.runWorkers(caps.spawn)).toBe("fromA+fromB");
    } finally {
      await nodeLoaded.stop();
    }

    const browserOut = join(dir, "dist-browser");
    const browserBuilt = await buildProject({
      entryFile: entry,
      outDir: browserOut,
      target: "browser",
      backend: "wasm",
      session: getSession(),
    });
    expect(browserBuilt.diagnostics).toEqual([]);
    const browserWorkerSrc = readFileSync(join(browserOut, "triad-worker.js"), "utf8");
    const browserAppSrc = readFileSync(join(browserOut, "app.js"), "utf8");
    expect(browserWorkerSrc).toContain("runWorkerIsolate");
    const browserStopIdx = browserAppSrc.indexOf("await l.stop()");
    expect(browserStopIdx).toBeGreaterThan(-1);
    expect(browserAppSrc.slice(browserStopIdx, browserStopIdx + 40)).toContain("port.close()");

    // 5: __loadedWorkletContexts caches by (audioCtx, workletUrl) pair
    const wasmBytes = readFileSync(join(browserOut, "module.wasm"));
    const browserMod = (await import(pathToFileURL(join(browserOut, "app.js")).href)) as {
      load: (opts: { readonly wasmBytes: Uint8Array; readonly workletUrl: string }) => Promise<{
        exports: { silenceKernel: unknown };
        createWorkletNode: (audioCtx: unknown, kernel: unknown, state: unknown) => Promise<unknown>;
        stop: () => Promise<void>;
      }>;
    };
    const prevAwn = (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode;
    const addedUrls: string[] = [];
    const mockAudioCtx = {
      audioWorklet: {
        async addModule(url: unknown): Promise<void> {
          const s = String(url);
          addedUrls.push(s);
          if (s.includes("fail")) throw new Error("worklet-load-fail");
        },
      },
    };
    (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = class MockAudioWorkletNode {
      private onMsg: ((ev: { readonly data: unknown }) => void) | undefined;
      readonly port = {
        addEventListener: (type: string, fn: (ev: { readonly data: unknown }) => void) => {
          if (type === "message") this.onMsg = fn;
        },
        removeEventListener: () => {},
        start: () => {},
        postMessage: () => {
          queueMicrotask(() => this.onMsg?.({ data: { __triadWorkletReady: true } }));
        },
        close: () => {},
      };
      addEventListener() {}
      removeEventListener() {}
    };
    const b1 = await browserMod.load({ wasmBytes, workletUrl: "https://example.test/w1.js" });
    const b2 = await browserMod.load({ wasmBytes, workletUrl: "https://example.test/w2.js" });
    const bFail = await browserMod.load({ wasmBytes, workletUrl: "https://example.test/fail.js" });
    try {
      await b1.createWorkletNode(mockAudioCtx, b1.exports.silenceKernel, 0);
      await b1.createWorkletNode(mockAudioCtx, b1.exports.silenceKernel, 0);
      await b2.createWorkletNode(mockAudioCtx, b2.exports.silenceKernel, 0);
      await expect(bFail.createWorkletNode(mockAudioCtx, bFail.exports.silenceKernel, 0)).rejects.toThrow(
        /worklet-load-fail/,
      );
      await expect(bFail.createWorkletNode(mockAudioCtx, bFail.exports.silenceKernel, 0)).rejects.toThrow(
        /worklet-load-fail/,
      );
      // w1 cached on 2nd call, w2 loaded separately on SAME audioCtx, fail retried after rejection
      expect(addedUrls).toEqual([
        "https://example.test/w1.js",
        "https://example.test/w2.js",
        "https://example.test/fail.js",
        "https://example.test/fail.js",
      ]);
    } finally {
      await bFail.stop();
      await b2.stop();
      await b1.stop();
      if (prevAwn === undefined) delete (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode;
      else (globalThis as { AudioWorkletNode?: unknown }).AudioWorkletNode = prevAwn;
    }

    // 4: resumeCtx ignores stopped/cleared context
    const ctxTmp = join(dir, "ctx_probe");
    mkdirSync(ctxTmp, { recursive: true });
    const ctxTs = join(ctxTmp, "m.ts");
    writeFileSync(ctxTs, "export function ping(): number { return 1; }\n", "utf8");
    const ctxChk = checkFilesWithStrict([ctxTs], { session: getSession() });
    emitBuildManagedGraph({
      tmpDir: ctxTmp,
      rootDir: ctxTmp,
      absEntry: ctxTs,
      graphFiles: [ctxTs],
      hostsByFile: ctxChk.hostsByFile,
      strictByFile: ctxChk.strictByFile,
      ir: { fns: [], cSpecs: [], rtAudioKernels: [], irNameByKey: new Map(), fileExports: new Map() },
      isolateEntryNamesByFile: new Map(),
      useAsyncLocalStorage: false,
      preserveAsyncCtx: true,
    });
    const natBridge = (await import(pathToFileURL(join(ctxTmp, "__triad_native.mjs")).href)) as {
      __createTriadLoadCtx: (inst: unknown) => unknown;
      __clearTriadLoadCtx: (ctx: unknown) => void;
      __getTriadInstanceOrNull: () => unknown;
      captureCtx: () => unknown;
      resumeCtx: (ctx: unknown) => void;
    };
    const fakeInst = { tag: "stopped-inst" };
    const loadCtx = natBridge.__createTriadLoadCtx(fakeInst);
    const captured = natBridge.captureCtx();
    expect(natBridge.__getTriadInstanceOrNull()).toBe(fakeInst);
    natBridge.__clearTriadLoadCtx(loadCtx);
    expect(natBridge.__getTriadInstanceOrNull()).toBeNull();
    natBridge.resumeCtx(captured);
    expect(natBridge.__getTriadInstanceOrNull()).toBeNull();

    // 6b: blockless switch case `await using` wraps each clause safely with no scope collision or wrong disposal order
    const swFile = join(dir, "sw_await_using.ts");
    writeFileSync(
      swFile,
      `export async function runSwitch(k: number, log: string[]): Promise<void> {
  switch (k) {
    case 1:
      await using _a = {
        async [Symbol.asyncDispose](): Promise<void> {
          log.push("dispose:a");
        },
      };
    case 2:
      await using _b = {
        async [Symbol.asyncDispose](): Promise<void> {
          log.push("dispose:b");
        },
      };
      break;
    default:
      await using _c = {
        async [Symbol.asyncDispose](): Promise<void> {
          log.push("dispose:c");
        },
      };
      break;
  }
}
`,
      "utf8",
    );
    const swOpened = getSession().openForFiles([swFile]);
    const swEmitted = emitManagedJs(swOpened.hostsByFile.get(swFile)!, swFile, {
      native: {
        specifier: "./sw_nat.mjs",
        ir: { fns: [], cSpecs: [], rtAudioKernels: [], irNameByKey: new Map(), fileExports: new Map() },
        checkTrapBus: true,
      },
    });
    const swDir = join(dir, "sw_run");
    mkdirSync(swDir, { recursive: true });
    writeFileSync(
      join(swDir, "sw_nat.mjs"),
      `export const trapChecks = [];
export function afterAwait(v) { return v; }
export function checkTrapBus() { trapChecks.push("checkTrapBus"); }
`,
      "utf8",
    );
    writeFileSync(join(swDir, "sw.mjs"), swEmitted.code, "utf8");
    const swMod = (await import(pathToFileURL(join(swDir, "sw.mjs")).href)) as {
      runSwitch: (k: number, log: string[]) => Promise<void>;
    };
    const swNat = (await import(pathToFileURL(join(swDir, "sw_nat.mjs")).href)) as {
      trapChecks: string[];
    };
    const log1: string[] = [];
    await swMod.runSwitch(1, log1);
    expect(log1).toEqual(["dispose:a", "dispose:b"]);
    expect(swNat.trapChecks).toEqual(["checkTrapBus", "checkTrapBus"]);
    const log3: string[] = [];
    await swMod.runSwitch(3, log3);
    expect(log3).toEqual(["dispose:c"]);
  }, 45_000);

  test("Tier 1 (7): mergeWriteJsonCacheAtomic stale-lock safety & non-drop; fingerprintCIncludes invalidates on exceeded limits", () => {
    const dir = makeTempDir();

    // 7a: Dead PID stale lock is reclaimed safely without dropping entries
    const cacheDead = join(dir, "dead.json");
    let deadPid = 99_999_999;
    for (;;) {
      try {
        process.kill(deadPid, 0);
        deadPid++;
      } catch {
        break;
      }
    }
    writeFileSync(`${cacheDead}.lock`, `${deadPid}:0:${Date.now()}:deadbeef`, "utf8");
    mergeWriteJsonCacheAtomic(cacheDead, new Map([["a", { v: 1 }]]));
    expect(readJsonCache<{ v: number }>(cacheDead)).toEqual({ a: { v: 1 } });
    expect(existsSync(`${cacheDead}.lock`)).toBe(false);

    // 7b: Old-mtime lock (>10s) even with live PID is reclaimed cleanly
    const cacheOld = join(dir, "old.json");
    const oldLock = `${cacheOld}.lock`;
    writeFileSync(oldLock, `${process.pid}:0:1000:stale000`, "utf8");
    const past = new Date(Date.now() - 20_000);
    utimesSync(oldLock, past, past);
    mergeWriteJsonCacheAtomic(cacheOld, new Map([["b", { v: 2 }]]));
    expect(readJsonCache<{ v: number }>(cacheOld)).toEqual({ b: { v: 2 } });
    expect(existsSync(oldLock)).toBe(false);

    // 7c: Active lock exceeding 2s timeout must NOT unlink live holder's lock AND must NOT silently discard dirtyEntries
    const cacheBusy = join(dir, "busy.json");
    const busyLock = `${cacheBusy}.lock`;
    const liveLockContent = `${process.pid}:0:${Date.now()}:livelock`;
    writeFileSync(busyLock, liveLockContent, "utf8");
    try {
      mergeWriteJsonCacheAtomic(cacheBusy, new Map([["c", { v: 3 }]]));
      expect(existsSync(busyLock)).toBe(true);
      expect(readFileSync(busyLock, "utf8")).toBe(liveLockContent);
      expect(readJsonCache<{ v: number }>(cacheBusy)).toEqual({ c: { v: 3 } });
    } finally {
      rmSync(busyLock, { force: true });
    }

    // 7d: fingerprintCIncludes >128 headers hashes overflow headers by (real, size, mtimeMs) deterministically
    const manyIncDir = join(dir, "many_inc");
    mkdirSync(manyIncDir, { recursive: true });
    const manySrcLines: string[] = [];
    for (let i = 0; i < 130; i++) {
      writeFileSync(join(manyIncDir, `h${i}.h`), `#define H_${i} ${i}\n`, "utf8");
      manySrcLines.push(`#include "h${i}.h"`);
    }
    const manySrc = `${manySrcLines.join("\n")}\n`;
    const manyFp1 = fingerprintCIncludes(manySrc, [`-I${manyIncDir}`]);
    const manyFp2 = fingerprintCIncludes(manySrc, [`-I${manyIncDir}`]);
    expect(manyFp1).toMatch(/^[0-9a-f]{64}$/);
    expect(manyFp1).toBe(manyFp2);
    // Editing a header past the 128-file cap still invalidates the deterministic fingerprint.
    const lastHdr = join(manyIncDir, "h129.h");
    writeFileSync(lastHdr, "#define H_129 99999\n", "utf8");
    const manyFp3 = fingerprintCIncludes(manySrc, [`-I${manyIncDir}`]);
    expect(manyFp3).toMatch(/^[0-9a-f]{64}$/);
    expect(manyFp3).not.toBe(manyFp1);

    // 7e: fingerprintCIncludes >256 KiB header hashes by (real, size, mtimeMs) deterministically without reading it
    const bigIncDir = join(dir, "big_inc");
    mkdirSync(bigIncDir, { recursive: true });
    const bigHdr = join(bigIncDir, "big.h");
    writeFileSync(bigHdr, `/* ${"x".repeat(260 * 1024)} */\n#include "sub.h"\n`, "utf8");
    writeFileSync(join(bigIncDir, "sub.h"), "#define SUB 1\n", "utf8");
    const bigFp1 = fingerprintCIncludes('#include "big.h"\n', [`-I${bigIncDir}`]);
    const bigFp2 = fingerprintCIncludes('#include "big.h"\n', [`-I${bigIncDir}`]);
    expect(bigFp1).toMatch(/^[0-9a-f]{64}$/);
    expect(bigFp1).toBe(bigFp2);
    // Editing the oversized header invalidates the deterministic fingerprint.
    writeFileSync(bigHdr, `/* ${"x".repeat(260 * 1024 + 1)} */\n#include "sub.h"\n`, "utf8");
    const bigFp3 = fingerprintCIncludes('#include "big.h"\n', [`-I${bigIncDir}`]);
    expect(bigFp3).toMatch(/^[0-9a-f]{64}$/);
    expect(bigFp3).not.toBe(bigFp1);

    // 7f: mergeWriteJsonCacheAtomic enforces maxEntries by evicting oldest entries while keeping dirtyEntries
    const cachePrune = join(dir, "prune.json");
    mergeWriteJsonCacheAtomic(
      cachePrune,
      new Map([
        ["k1", { v: 1 }],
        ["k2", { v: 2 }],
        ["k3", { v: 3 }],
      ]),
      3,
    );
    mergeWriteJsonCacheAtomic(
      cachePrune,
      new Map([
        ["k4", { v: 4 }],
        ["k2", { v: 20 }],
      ]),
      3,
    );
    expect(readJsonCache<{ v: number }>(cachePrune)).toEqual({
      k3: { v: 3 },
      k4: { v: 4 },
      k2: { v: 20 },
    });
  }, 15_000);

  test("Tier 2 (1): lexical flattener, comment-safe for(;;) invariant, preserveAsyncCtx pruning, and pushDirectDiscObjs mutation skips", async () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2024",
          lib: ["ES2024", "ESNext.Disposable"],
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          allowImportingTsExtensions: true,
          noEmit: true,
          types: [],
          paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] },
        },
        include: ["./**/*.ts"],
      }),
    );

    // 1a. Lexical flattener: URL strings, regex with slashes, multiline templates, /*! @license */, ASI arrow blocks, and for(/*;*/;;)
    const flatFile = join(dir, "flat_cases.ts");
    writeFileSync(
      flatFile,
      `import { invariant } from "@kw4r3n/triad-core";

class BaseChecker {
  protected ok(v: number): boolean { return v >= 0; }
}

export class DerivedChecker extends BaseChecker {
  #limit = 10;
  run(x: number): number {
    let step = 0;
    while (step < 1) {
      invariant(
        // http://comment-not-code
        /*! @license */
        "http://example.com//keep".length > 0 &&
        /\\/\\/a[\\/]b/i.test("//a/b") &&
        super.ok(x) &&
        x <= this.#limit &&
        \`line1\r
line2 \${x + /* inner */ { a: 1 }.a}
line3 \\\`end\\\`
\\\n\` .length > 0 &&
        (() => {
          const a = 1
          const b = 2
          if (a > 0) {
            return a + b
          } else {
            return 0
          }
        })() === 3
      );
      step++;
    }
    let k = 0;
    for (/* init; */ ; /* cond; */ ; /* step; */ ) {
      invariant(k >= 0);
      k++;
      if (k >= 2) break;
    }
    return k;
  }
}
`,
      "utf8",
    );
    const flatOpened = getSession().openForFiles([flatFile]);
    const flatEmitted = emitManagedJs(flatOpened.hostsByFile.get(flatFile)!, flatFile, {
      coreSpecifier: pathToFileURL(BUNDLED_CORE_ENTRY).href,
    });
    expect(flatEmitted.code).not.toContain("@license");
    expect(flatEmitted.code).toContain("http://example.com//keep");
    const flatMjs = join(dir, "flat_cases.mjs");
    writeFileSync(flatMjs, flatEmitted.code, "utf8");
    const flatMod = (await import(pathToFileURL(flatMjs).href)) as {
      DerivedChecker: new () => { run: (x: number) => number };
    };
    expect(new flatMod.DerivedChecker().run(5)).toBe(2);

    // 1b. preserveAsyncCtx skips pure async functions and skips modules without native/spawn
    const asyncFile = join(dir, "async_prune.ts");
    writeFileSync(
      asyncFile,
      `export async function pureFast(x: number): Promise<number> {
  const inner = async () => { await Promise.resolve(); return 1; };
  void inner;
  return x + 1;
}
export async function suspends(x: number): Promise<number> {
  const v = await Promise.resolve(x);
  return v + 1;
}
export const arrowPure = async (x: number): Promise<number> => x * 2;
export const arrowAwait = async (x: number): Promise<number> => await Promise.resolve(x * 2);
`,
      "utf8",
    );
    const asyncOpened = getSession().openForFiles([asyncFile]);
    const asyncHost = asyncOpened.hostsByFile.get(asyncFile)!;
    const baseBridge = {
      specifier: "./__nat.mjs",
      checkTrapBus: true,
      preserveAsyncCtx: true,
      ir: {
        fns: [{ name: "n" } as never],
        cSpecs: [],
        rtAudioKernels: [],
        irNameByKey: new Map(),
        fileExports: new Map(),
      },
    };
    const withNat = emitManagedJs(asyncHost, asyncFile, { native: baseBridge });
    const withoutNat = emitManagedJs(asyncHost, asyncFile, {
      native: {
        ...baseBridge,
        ir: {
          fns: [],
          cSpecs: [],
          rtAudioKernels: [],
          irNameByKey: new Map(),
          fileExports: new Map(),
        },
      },
    });
    expect(withoutNat.code).not.toContain("captureCtx(");
    expect(withNat.code.match(/captureCtx\(/g)?.length ?? 0).toBe(3);

    // Browser pure JS build without strict/rt/spawn omits async context hooks
    const pureJs = join(dir, "pure_browser.ts");
    writeFileSync(
      pureJs,
      `export async function run(x: number): Promise<number> {\n  await Promise.resolve();\n  return x + 1;\n}\n`,
      "utf8",
    );
    const distBrowser = join(dir, "dist-browser");
    const browserRes = await buildProject({
      entryFile: pureJs,
      target: "browser",
      backend: "wasm",
      outDir: distBrowser,
      session: getSession(),
    });
    expect(browserRes.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(readFileSync(join(distBrowser, "app.js"), "utf8")).not.toContain("captureCtx(");

    // 1c. pushDirectDiscObjs + direct typeof/nullish guard skips
    const mutFile = join(dir, "disc_mut.ts");
    writeFileSync(
      mutFile,
      `type Shape = { kind: "dot"; v: number } | { kind: "rect"; w: number; h: number };
export function area1(s: Shape, n: number | undefined): number {
  if (n === undefined) return 0;
  if (typeof n !== "number") return 0;
  if (s.kind === "dot") return s.v + n;
  return s.w * s.h + n;
}
export function area2(s: Shape): number {
  if (!(s.kind === "dot")) return s.w * s.h;
  return s.v;
}
export function area3(s: Shape): number {
  return s.kind === "dot" ? s.v : s.w * s.h;
}
`,
      "utf8",
    );
    const mutOpened = getSession().openForFiles([mutFile]);
    const mutHost = mutOpened.hostsByFile.get(mutFile)!;
    const mutSf = mutHost.getSourceFile(mutFile)!;
    const mutFns = mutSf.statements.filter((st) => st.kind === SyntaxKind.FunctionDeclaration);
    const targets = new Map(mutFns.map((fn, i) => [fn, { id: i, name: `fn${i}`, sourceName: `fn${i}` }]));
    const mutants: { range: { start: { line: number } }; op: string }[] = [];
    emitManagedJs(mutHost, mutFile, {
      mutate: { runtimeSpecifier: "./__mut.mjs", targets, mutants: mutants as never },
    });
    const guardLines = new Set([3, 4, 5, 9, 13]);
    for (const m of mutants) {
      if (guardLines.has(m.range.start.line)) {
        expect(m.op).not.toBe("cond -> !cond");
        expect(m.op).not.toBe("=== -> !==");
        expect(m.op).not.toBe("!== -> ===");
      }
    }
  }, 30_000);

  test("Tier 2 (2): unified formatValue & deepEq preserve DataView, SharedArrayBuffer, Float64Array SameValueZero, sparse arrays, null-proto cycles, and NATIVE_HANDLE_SYMBOL", () => {
    const t = new Test();
    t.eq(
      new DataView(new Uint8Array([9, 2, 3]).buffer, 1, 2),
      new DataView(new Uint8Array([1, 2, 3]).buffer, 1, 2),
    );
    if (typeof SharedArrayBuffer !== "undefined") {
      const s1 = new SharedArrayBuffer(2);
      const s2 = new SharedArrayBuffer(2);
      new Uint8Array(s1).set([4, 5]);
      new Uint8Array(s2).set([4, 5]);
      t.eq(s1, s2);
    }
    t.eq(new Float64Array([-0, Number.NaN]), new Float64Array([0, Number.NaN]));
    expect(() => t.eq([1, undefined, 3].map((v, i) => (i === 1 ? undefined : v)), [1, undefined, 3])).not.toThrow();
    const sparse = [1, , 3];
    expect(() => t.eq(sparse, [1, undefined, 3])).toThrow(TestFailure);

    const np = Object.assign(Object.create(null) as Record<string, unknown>, {
      s: new Set([1, 2]),
      m: new Map([["a", new Uint8Array([7])]]),
    });
    np.self = np;
    let errDetail: unknown;
    try {
      t.eq(np, Object.create(null));
    } catch (e) {
      expect(e).toBeInstanceOf(TestFailure);
      errDetail = (e as TestFailure).detail;
    }
    expect(errDetail).toBeDefined();
    expect(() =>
      t.eq({ [NATIVE_HANDLE_SYMBOL]: 1 }, { [NATIVE_HANDLE_SYMBOL]: 1 }),
    ).toThrow(TestFailure);
  });

  test("Tier 2 (3): MCP schema-driven validation & DiskCacheTracker repeat/invalidation", async () => {
    const dir = makeTempDir();
    const diskFile = join(dir, "sample.ts");
    writeFileSync(
      diskFile,
      `import type { i32 } from "@kw4r3n/triad-core";\nexport function id(x: i32): i32 { return x; }\n`,
      "utf8",
    );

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

    const badCases: [string, Record<string, unknown>][] = [
      ["triad_check", { file: "" }],
      ["triad_explain", { code: "" }],
      ["triad_test", { file: diskFile, filter: "" }],
      ["triad_build", { file: diskFile, outDir: "" }],
      ["triad_build", { file: diskFile, target: 123 }],
      ["triad_test", { file: diskFile, timeoutMs: 99 }],
      ["triad_prove", { file: diskFile, proveTimeoutMs: 0 }],
      ["triad_test", { file: diskFile, content: "" }],
      ["triad_mutate", { file: diskFile, overlays: {} }],
      ["triad_check", { file: diskFile, extra: true }],
    ];
    for (let idx = 0; idx < badCases.length; idx++) {
      const [name, args] = badCases[idx]!;
      expect(
        await rpc({
          jsonrpc: "2.0",
          id: 100 + idx,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      ).toMatchObject({ jsonrpc: "2.0", id: 100 + idx, error: { code: -32602 } });
    }

    // Empty unsaved buffer `content: ""` remains valid on overlay tools
    const emptyContentRes = await rpc({
      jsonrpc: "2.0",
      id: 200,
      method: "tools/call",
      params: { name: "triad_check", arguments: { file: diskFile, content: "" } },
    });
    expect((emptyContentRes as { result: { structuredContent: { ok: boolean } } }).result.structuredContent.ok).toBe(true);

    // DiskCacheTracker unchanged repeat + subsequent edit invalidation
    const chk1 = await rpc({
      jsonrpc: "2.0",
      id: 201,
      method: "tools/call",
      params: { name: "triad_check", arguments: { file: diskFile } },
    });
    const chk2 = await rpc({
      jsonrpc: "2.0",
      id: 202,
      method: "tools/call",
      params: { name: "triad_check", arguments: { file: diskFile } },
    });
    expect((chk1 as { result: { structuredContent: { ok: boolean } } }).result.structuredContent.ok).toBe(true);
    expect((chk2 as { result: { structuredContent: { ok: boolean } } }).result.structuredContent.ok).toBe(true);

    writeFileSync(diskFile, `export function bad(): number { var x = 1; return x; }\n`, "utf8");
    const chk3 = await rpc({
      jsonrpc: "2.0",
      id: 203,
      method: "tools/call",
      params: { name: "triad_check", arguments: { file: diskFile } },
    });
    expect((chk3 as { result: { structuredContent: { ok: boolean } } }).result.structuredContent.ok).toBe(false);

    inStream.end();
    rl.close();
    expect(await done).toBe(0);
  });

  test("Tier 3a (1): thinned core index wrappers, emit-managed-mutate/build-common one-way boundaries, and mutate split", async () => {
    // Core numeric wrappers, Resource, and FakeSpawn delegated to internal.ts
    expect(i8(-128)).toBe(-128);
    expect(u32(4294967295)).toBe(4294967295);
    expect(i64(42)).toBe(42n);
    expect(f32((1n << 100n) + 1n)).toBeGreaterThan(0);
    expect(() => u8(256)).toThrow(Trap);

    let cleaned = 0;
    {
      using r = Resource.own({ x: 3 }, (v) => {
        cleaned += v.x;
      });
      expect(r.borrow().x).toBe(3);
    }
    expect(cleaned).toBe(3);
    {
      using owned = Resource.own({ [NATIVE_HANDLE_SYMBOL]: true }, () => {});
      expect(() => owned.get()).toThrow(Trap);
    }

    const fakeSpawn = createFakeSpawn();
    const fp = fakeSpawn.isolate(async (p: { recv: () => Promise<number | undefined>; send: (v: number) => void }, n: number) => {
      const m = await p.recv();
      p.send((m ?? 0) + n);
    }, 10);
    fp.send(32);
    expect(await fp.recv()).toBe(42);
    fp.close();
    await fakeSpawn.stop();

    // Module isolation & one-way dependencies for new Tier 3a splits
    const compilerSrcDir = join(dirname(BUNDLED_CORE_ENTRY), "../../compiler/src");
    const importsOf = (fileName: string): string[] => {
      const src = readFileSync(join(compilerSrcDir, fileName), "utf8");
      return [...src.matchAll(/^\s*(?:import|export)\b[^"']*?\bfrom\s+["']([^"']+)["']/gm)].map((m) => m[1]!);
    };
    const mutateImports = importsOf("emit-managed-mutate.ts").join("\n");
    expect(mutateImports).not.toMatch(
      /test-runner|emit-c-|native|wasm|overlay|ir-lower|node:fs|node:module|node:os|emit-managed\.ts/,
    );
    expect(importsOf("build-common.ts").join("\n")).not.toMatch(/build-node|build-browser/);

    // emitManagedJs delegates mutation planning cleanly to emit-managed-mutate.ts
    const dir = makeTempDir();
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2024",
          lib: ["ES2024", "ESNext.Disposable"],
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          allowImportingTsExtensions: true,
          noEmit: true,
          types: [],
          paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] },
        },
        include: ["./**/*.ts"],
      }),
    );
    const mutTs = join(dir, "mut_split.ts");
    writeFileSync(mutTs, `export function add(a: number, b: number): number { return a + b; }\n`, "utf8");
    const host = getSession().openForFiles([mutTs]).hostsByFile.get(mutTs)!;
    const fnNode = host.getSourceFile(mutTs)!.statements.find((s) => s.kind === SyntaxKind.FunctionDeclaration)!;
    const mutants: { op: string }[] = [];
    const emitted = emitManagedJs(host, mutTs, {
      mutate: {
        runtimeSpecifier: "./__mut.mjs",
        targets: new Map([[fnNode, { id: 0, name: "add", sourceName: "add" }]]),
        mutants: mutants as never,
      },
    });
    expect(mutants.some((m) => m.op === "+ -> -")).toBe(true);
    expect(emitted.code).toContain("__triad_mut.fn(0)");
  });

  test("Tier 3a (2): spawn-node & build-common shared Spawn/Worker runtime across Node & Browser builds", async () => {
    const dir = makeTempDir();
    const workerPath = join(dir, "w.mjs");
    const modPath = join(dir, "iso_mod.mjs");
    writeFileSync(
      workerPath,
      renderNodeWorkerBootstrapModule(
        pathToFileURL(BUNDLED_CORE_ENTRY).href,
        pathToFileURL(BUNDLED_CORE_INTERNAL_ENTRY).href,
      ),
      "utf8",
    );
    writeFileSync(
      modPath,
      `
import { trap } from ${JSON.stringify(pathToFileURL(BUNDLED_CORE_ENTRY).href)};
import { registerIsolateEntry } from ${JSON.stringify(pathToFileURL(BUNDLED_CORE_INTERNAL_ENTRY).href)};
export async function echoWorker(p, delta) {
  const v = await p.recv();
  p.send(v + delta);
}
export async function trapWorker(_p) {
  trap("T006", "boom-from-worker");
}
registerIsolateEntry("echo1", echoWorker, import.meta.url, "echoWorker");
registerIsolateEntry("trap1", trapWorker, import.meta.url, "trapWorker");
`,
      "utf8",
    );
    const isoMod = (await import(pathToFileURL(modPath).href)) as {
      echoWorker: (p: unknown, delta: number) => Promise<void>;
      trapWorker: (p: unknown) => Promise<void>;
    };
    const host = createNodeSpawnHost({ workerUrl: pathToFileURL(workerPath).href });
    const p1 = host.spawn.isolate(isoMod.echoWorker as never, 7);
    p1.send(35);
    expect(await p1.recv()).toBe(42);
    p1.close();
    const p2 = host.spawn.isolate(isoMod.trapWorker as never);
    await expect(p2.recv()).rejects.toThrow("boom-from-worker");
    await host.stop();
    host.checkTrap();

    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2024",
          lib: ["ES2024", "ESNext.Disposable"],
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          allowImportingTsExtensions: true,
          noEmit: true,
          types: [],
          paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] },
        },
        include: ["./**/*.ts"],
      }),
    );
    const appTs = join(dir, "spawn_app.ts");
    writeFileSync(
      appTs,
      `import type { Port, Spawn } from "@kw4r3n/triad-core";
export function workerMain(port: Port<number, number>, mult: number): void {
  port.send(mult * 3);
}
export async function runHost(spawn: Spawn): Promise<number> {
  const p = spawn.isolate(workerMain, 14);
  const v = await p.recv();
  p.close();
  return v ?? -1;
}
`,
      "utf8",
    );
    const outNode = join(dir, "dist-node");
    const nr = await buildNodeLibrary({
      entryFile: appTs,
      outDir: outNode,
      target: "node",
      backend: "wasm",
      session: getSession(),
    });
    expect(nr.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const nodeApp = (await import(pathToFileURL(join(outNode, "app.js")).href)) as {
      load: () => Promise<{
        exports: { runHost: (s: unknown) => Promise<number> };
        createHostCaps: () => { spawn: unknown };
        stop: () => Promise<void>;
      }>;
    };
    const loaded = await nodeApp.load();
    try {
      expect(await loaded.exports.runHost(loaded.createHostCaps().spawn)).toBe(42);
    } finally {
      await loaded.stop();
    }

    const outBrowser = join(dir, "dist-browser");
    const br = await buildProject({
      entryFile: appTs,
      outDir: outBrowser,
      target: "browser",
      backend: "wasm",
      session: getSession(),
    });
    expect(br.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(readFileSync(join(outBrowser, "triad-worker.js"), "utf8")).toContain("runWorkerIsolate");
  }, 30_000);

  test("transitive @kw4r3n/triad-* package resolution works under pnpm-isolated layout for Node & Browser builds", async () => {
    const dir = makeTempDir();
    const storeInner = join(dir, ".pnpm-store", "outer", "node_modules", "@kw4r3n", "triad-inner-test");
    const storeOuter = join(dir, ".pnpm-store", "outer", "node_modules", "@kw4r3n", "triad-outer-test");
    const rootScope = join(dir, "node_modules", "@kw4r3n");
    mkdirSync(storeInner, { recursive: true });
    mkdirSync(storeOuter, { recursive: true });
    mkdirSync(rootScope, { recursive: true });

    writeFileSync(
      join(storeInner, "package.json"),
      JSON.stringify({
        name: "@kw4r3n/triad-inner-test",
        type: "module",
        exports: { ".": "./index.js" },
      }),
      "utf8",
    );
    writeFileSync(join(storeInner, "index.js"), "export const val = 42;\n", "utf8");

    writeFileSync(
      join(storeOuter, "package.json"),
      JSON.stringify({
        name: "@kw4r3n/triad-outer-test",
        type: "module",
        exports: { ".": { types: "./index.d.ts", import: "./index.js" } },
      }),
      "utf8",
    );
    writeFileSync(join(storeOuter, "index.d.ts"), "export declare const answer: number;\n", "utf8");
    writeFileSync(
      join(storeOuter, "index.js"),
      'import { val } from "@kw4r3n/triad-inner-test";\nexport const answer = val;\n',
      "utf8",
    );

    symlinkSync(storeOuter, join(rootScope, "triad-outer-test"), process.platform === "win32" ? "junction" : undefined);

    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2024",
          lib: ["ES2024", "ESNext.Disposable"],
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          allowImportingTsExtensions: true,
          noEmit: true,
          types: [],
          paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] },
        },
        include: ["./**/*.ts"],
      }),
      "utf8",
    );
    const entryFile = join(dir, "main.ts");
    writeFileSync(
      entryFile,
      'import { answer } from "@kw4r3n/triad-outer-test";\nexport function getAnswer(): number {\n  return answer;\n}\n',
      "utf8",
    );

    const outNode = join(dir, "dist-node");
    const nr = await buildNodeLibrary({
      entryFile,
      outDir: outNode,
      target: "node",
      backend: "wasm",
      session: getSession(),
    });
    expect(nr.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const nodeJs = readFileSync(join(outNode, "app.js"), "utf8");
    expect(nodeJs).not.toContain("@kw4r3n/triad-inner-test");
    const nodeApp = (await import(pathToFileURL(join(outNode, "app.js")).href)) as {
      load: () => Promise<{
        exports: { getAnswer: () => number };
        stop: () => Promise<void>;
      }>;
    };
    const loaded = await nodeApp.load();
    try {
      expect(loaded.exports.getAnswer()).toBe(42);
    } finally {
      await loaded.stop();
    }

    const outBrowser = join(dir, "dist-browser");
    const br = await buildProject({
      entryFile,
      outDir: outBrowser,
      target: "browser",
      backend: "wasm",
      session: getSession(),
    });
    expect(br.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(readFileSync(join(outBrowser, "app.js"), "utf8")).not.toContain("@kw4r3n/triad-inner-test");
  }, 30_000);

  test("Step 2: pruneCacheDir({ includeDirs: true }) prunes stale/excess dirs while protecting keepName, recent tmp/stale dirs, and symlinks; fingerprintCLibs tracks library changes", () => {
    const dir = makeTempDir();

    // 1. Default pruneCacheDir preserves directories
    const defaultDir = join(dir, "default-prune");
    mkdirSync(join(defaultDir, "dir-old"), { recursive: true });
    mkdirSync(join(defaultDir, "dir-keep"), { recursive: true });
    const oldDate = new Date(Date.now() - 20_000);
    utimesSync(join(defaultDir, "dir-old"), oldDate, oldDate);
    pruneCacheDir(defaultDir, "dir-keep", { maxEntries: 1, maxAgeMs: 5_000 });
    expect(existsSync(join(defaultDir, "dir-old"))).toBe(true);

    // 2. includeDirs: true prunes stale + excess dirs, protects keepName, recent .tmp-/.stale-, and symlinks
    const runDir = join(dir, "run-prune");
    const keepDir = join(runDir, "keep_hash");
    const staleDir = join(runDir, "stale_hash");
    const oldSurv1 = join(runDir, "old_surv_1");
    const oldSurv2 = join(runDir, "old_surv_2");
    const recentTmp = join(runDir, ".tmp-inflight");
    const recentStale = join(runDir, ".stale-inflight");
    const symTarget = join(dir, "external-target");
    const symLink = join(runDir, "link_entry");
    for (const d of [keepDir, staleDir, oldSurv1, oldSurv2, recentTmp, recentStale, symTarget]) {
      mkdirSync(d, { recursive: true });
    }
    writeFileSync(join(staleDir, "app.js"), "stale\n");
    symlinkSync(symTarget, symLink, process.platform === "win32" ? "junction" : undefined);
    const now = Date.now();
    utimesSync(keepDir, new Date(now - 50_000), new Date(now - 50_000));
    utimesSync(staleDir, new Date(now - 20_000), new Date(now - 20_000));
    utimesSync(oldSurv1, new Date(now - 3_000), new Date(now - 3_000));
    utimesSync(oldSurv2, new Date(now - 1_000), new Date(now - 1_000));

    pruneCacheDir(runDir, "keep_hash", {
      maxEntries: 5,
      maxAgeMs: 10_000,
      includeDirs: true,
    });
    expect(existsSync(keepDir)).toBe(true);
    expect(existsSync(staleDir)).toBe(false);
    expect(existsSync(recentTmp)).toBe(true);
    expect(existsSync(recentStale)).toBe(true);
    expect(existsSync(oldSurv1)).toBe(false);
    expect(existsSync(oldSurv2)).toBe(true);
    expect(existsSync(symTarget)).toBe(true);

    // 3. fingerprintCLibs detects -L/-l and direct .a library edits
    const libDir = join(dir, "libs");
    mkdirSync(libDir, { recursive: true });
    const libA = join(libDir, "libdemo.a");
    const directA = join(libDir, "direct.a");
    writeFileSync(libA, "archive-v1");
    writeFileSync(directA, "direct-v1");
    const fp1 = fingerprintCLibs(["-L", libDir, "-ldemo", directA]);
    expect(fp1).not.toBe("");

    writeFileSync(libA, "archive-v2-longer");
    const fp2 = fingerprintCLibs([`-L${libDir}`, "-ldemo", directA]);
    expect(fp2).not.toBe("");
    expect(fp2).not.toBe(fp1);

    writeFileSync(directA, "direct-v2-longer");
    const fp3 = fingerprintCLibs([`-L${libDir}`, "-ldemo", directA]);
    expect(fp3).not.toBe(fp2);
  });

  test("Audit regressions (#5, #11): reclaimTransferTokens closes Port to unblock peer recv(), explainCode E2014 includes use owned, MCP rejects strict build without release", async () => {
    const mc = new MessageChannel();
    const portA = createMessagePortTriadPort(mc.port1 as unknown as MessagePortLike);
    const portB = createMessagePortTriadPort(mc.port2 as unknown as MessagePortLike);
    const recvPromise = portB.recv();
    const packed = packTransferMessage(portA, []);
    reclaimTransferTokens(packed);
    expect(await recvPromise).toBeUndefined();
    portB.close();

    const exp = explainCode("E2014");
    expect(exp).toBeDefined();
    expect(exp!.remediation).toContain('"use owned"');

    const dir = makeTempDir("triad-mcp-strict-rel-");
    const file = join(dir, "app.ts");
    writeFileSync(file, 'export function main(): number { "use owned"; return 0; }\n', "utf8");
    const inStream = new PassThrough();
    const outStream = new PassThrough();
    let outBuf = "";
    outStream.setEncoding("utf8");
    outStream.on("data", (chunk: string) => {
      outBuf += chunk;
    });
    const done = serveMcp({ input: inStream, output: outStream, session: getSession() });
    inStream.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    inStream.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "triad_build", arguments: { file, strict: true } },
      }) + "\n",
    );
    inStream.end();
    expect(await done).toBe(0);
    const outChunks = outBuf.trim().split("\n").filter(Boolean);
    const resp = JSON.parse(outChunks.find((l) => JSON.parse(l).id === 2)!) as {
      result?: { isError?: boolean; structuredContent?: { ok: boolean; error?: string } };
    };
    expect(resp.result?.isError).toBe(true);
    expect(resp.result?.structuredContent?.error).toContain("release: true");
  }, 30_000);
});
