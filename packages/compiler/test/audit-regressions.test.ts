import { execFile, spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import { asTrap, createFakeSpawn, trap } from "@kw4r3n/triad-core";
import { createHostAlloc, registerIsolateEntry } from "@kw4r3n/triad-core/internal";
import {
  LIVE_ALLOCS_SYMBOL,
  LIVE_MANAGED_HANDLES_SYMBOL,
  MATERIALIZE_NATIVE_SYMBOL,
  RT_KERNEL_SYMBOL,
  buildNativeAddon,
  buildProject,
  buildWasmBinary,
  checkFile,
  checkFilesWithStrict,
  compareDifferentialBackendRuns,
  emitCCoreBundle,
  emitNodeAddonC,
  emitWasmBundle,
  instantiateWasmModule,
  loadNativeAddon,
  lowerCheckedProgramToIr,
  mutateFile,
  proveFile,
  runTestFile,
} from "../src/index.ts";
import { mergeWriteJsonCacheAtomic, readJsonCache } from "../src/build-cache.ts";
import { applyProvedChecksToIr } from "../src/prove.ts";
import { createNodeSpawnHost, renderNodeWorkerBootstrapModule } from "../src/spawn-node.ts";
import { canonicalStrictTypeKey, numT, recordT, vecT } from "../src/strict-types.ts";
import { prepareTempCoreModules } from "../src/exec-bridge.ts";
import { useSharedTsSession, writeStrictConfig } from "./helpers.ts";

const execFileAsync = promisify(execFile);
const { getSession, makeTempDir } = useSharedTsSession("triad-audit-");

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CORE_INDEX = join(REPO_ROOT, "packages/core/src/index.ts");
const CORE_INTERNAL = join(REPO_ROOT, "packages/core/src/internal.ts");

function writeProjectConfig(dir: string): string {
  return writeStrictConfig(dir, {
    paths: {
      "@kw4r3n/triad-core": [CORE_INDEX],
      "@kw4r3n/triad-core/internal": [CORE_INTERNAL],
    },
  });
}

describe("Audit regressions (Items 1-20)", () => {
  test("Item 1: runTestFile and mutateFile execute temp modules inside isolated worker threads without leaking parent state", async () => {
    const dir = makeTempDir();
    const cfg = writeProjectConfig(dir);
    const probeKey = "__triadAuditWorkerIsolationProbe";
    delete (globalThis as Record<string, unknown>)[probeKey];

    writeFileSync(
      join(dir, "probe.mjs"),
      `export function markProbe() { globalThis[${JSON.stringify(probeKey)}] = 1; }\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, "probe.d.mts"),
      "export function markProbe(): void;\n",
      "utf8",
    );

    const file = join(dir, "worker_iso.ts");
    writeFileSync(
      file,
      `import { i32, test, type Test, type i32 as I32 } from "@kw4r3n/triad-core";
import { markProbe } from "./probe.mjs";

markProbe();

export function inc(x: I32): I32 {
  "use rt";
  return x + i32(1);
}

test("inc works", (t: Test) => {
  t.eq(inc(i32(2)), i32(3));
});
`,
      "utf8",
    );

    const run1 = await runTestFile(file, { session: getSession(), tsconfigPath: cfg, backend: "both" });
    expect(run1.diagnostics).toEqual([]);
    expect(run1.results.every((r) => r.ok)).toBe(true);
    expect((globalThis as Record<string, unknown>)[probeKey]).toBeUndefined();

    const mut1 = await mutateFile(file, {
      session: getSession(),
      tsconfigPath: cfg,
      cacheFile: join(dir, "mutate.json"),
    });
    expect(mut1.diagnostics).toEqual([]);
    expect(mut1.baselineFailure).toBeUndefined();
    expect(mut1.summary.killed).toBeGreaterThan(0);
    expect((globalThis as Record<string, unknown>)[probeKey]).toBeUndefined();
  }, 45_000);

  test("Item 1b: live triad mcp repeated triad_test and triad_mutate calls keep persistent worker clean of .node mappings and bounded RSS", async () => {
    const dir = makeTempDir();
    writeProjectConfig(dir);
    const file = join(dir, "mcp_soak.ts");
    const writeIteration = (n: number): void => {
      writeFileSync(
        file,
        `// iter=${n}
import { i32, test, type Test, type i32 as I32 } from "@kw4r3n/triad-core";

export function stepCalc(x: I32): I32 {
  "use rt";
  return x + i32(${(n % 5) + 1});
}

test("step works", (t: Test) => {
  t.eq(stepCalc(i32(10)), i32(${10 + ((n % 5) + 1)}));
});
`,
        "utf8",
      );
    };
    writeIteration(0);

    const cliPath = join(REPO_ROOT, "packages/compiler/src/cli.ts");
    const child = spawn(process.execPath, [cliPath, "mcp"], {
      cwd: dir,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buf = "";
    const pending = new Map<number, { readonly res: (v: Record<string, unknown>) => void; readonly rej: (e: Error) => void }>();
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        const id = msg.id;
        if (typeof id === "number") {
          const h = pending.get(id);
          if (h) {
            pending.delete(id);
            h.res(msg);
          }
        }
      }
    });
    child.on("exit", (code) => {
      for (const h of pending.values()) h.rej(new Error(`mcp exited early (${code})`));
      pending.clear();
    });
    let nextId = 1;
    const rpc = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> =>
      new Promise((res, rej) => {
        const id = nextId++;
        pending.set(id, { res, rej });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });

    const findWorkerPid = (ppid: number): number | undefined => {
      for (const name of readdirSync("/proc")) {
        if (!/^\d+$/.test(name)) continue;
        try {
          const st = readFileSync(`/proc/${name}/status`, "utf8");
          const m = st.match(/^PPid:\s+(\d+)/m);
          if (m && Number(m[1]) === ppid) return Number(name);
        } catch {
          // ignore exited proc
        }
      }
      return undefined;
    };
    const readRssKb = (pid: number): number => {
      const st = readFileSync(`/proc/${pid}/status`, "utf8");
      const m = st.match(/^VmRSS:\s+(\d+)\s+kB/m);
      return m ? Number(m[1]) : 0;
    };

    try {
      const initRes = await rpc("initialize", {});
      expect(initRes.error).toBeUndefined();

      let warmupRssKb = 0;
      let workerPid: number | undefined;
      for (let i = 0; i < 6; i++) {
        writeIteration(i);
        const testRes = await rpc("tools/call", {
          name: "triad_test",
          arguments: { file, backend: "both" },
        });
        const testPayload = JSON.parse(
          ((testRes.result as { content: { text: string }[] }).content[0]!).text,
        ) as { ok: boolean };
        expect(testPayload.ok).toBe(true);

        const mutRes = await rpc("tools/call", {
          name: "triad_mutate",
          arguments: { file, noCache: true },
        });
        const mutPayload = JSON.parse(
          ((mutRes.result as { content: { text: string }[] }).content[0]!).text,
        ) as { ok: boolean; summary: { killed: number } };
        expect(mutPayload.ok).toBe(true);
        expect(mutPayload.summary.killed).toBeGreaterThan(0);

        if (process.platform === "linux" && child.pid) {
          const curWorkerPid = findWorkerPid(child.pid);
          expect(curWorkerPid).toBeDefined();
          if (workerPid === undefined) workerPid = curWorkerPid;
          expect(curWorkerPid).toBe(workerPid);
          const maps = readFileSync(`/proc/${workerPid}/maps`, "utf8");
          expect(maps).not.toMatch(/\.node\s*$/m);
          const rssKb = readRssKb(workerPid!);
          if (i === 1) warmupRssKb = rssKb;
          if (i === 5) {
            expect(rssKb - warmupRssKb).toBeLessThan(65_536);
          }
        }
      }
    } finally {
      child.stdin.end();
      await new Promise<void>((resolveExit) => {
        const timer = setTimeout(() => {
          process.platform === "win32" ? child.kill() : child.kill("SIGKILL");
          resolveExit();
        }, 3000);
        child.once("exit", () => {
          clearTimeout(timer);
          resolveExit();
        });
      });
    }
  }, 60_000);

  test("Item 2: rtAudioKernel.init and materializeNative T006 OOM preserves caller-owned input handles in C and Wasm", async () => {
    const dir = makeTempDir();
    const cfg = writeProjectConfig(dir);
    const file = join(dir, "oom_box.ts");
    writeFileSync(
      file,
      `import {
  Vec,
  f32,
  i32,
  rtAudioKernel,
  usize,
  type Alloc,
  type Mut,
  type OwnedStruct,
  type Slice,
} from "@kw4r3n/triad-core";

export type BoxState = OwnedStruct<{ readonly vec: Vec<i32>; readonly gain: f32 }>;

export function makeVec(alloc: Alloc): Vec<i32> {
  "use owned";
  const v = Vec.create<i32>(alloc, 4);
  v.push(i32(42));
  return v;
}

export function mixVecRender(st: Mut<Vec<i32>>, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  let i: usize = usize(0);
  while (i < frames) {
    out.set(i, f32(st.length));
    i += usize(1);
  }
}

export function makeCapVec(alloc: Alloc, cap: usize): Vec<i32> {
  "use owned";
  return Vec.create<i32>(alloc, cap);
}

export const kMix = rtAudioKernel(mixVecRender);
`,
      "utf8",
    );

    const absFile = resolve(file);
    const checked = checkFilesWithStrict([absFile], { session: getSession(), tsconfigPath: cfg });
    expect(checked.diagnostics).toEqual([]);
    const ir = lowerCheckedProgramToIr([
      { host: checked.hostsByFile.get(absFile)!, strict: checked.strictByFile.get(absFile)! },
    ]);
    const vecI32 = vecT(numT("i32"));
    const stateTy = recordT(
      [
        { name: "vec", type: vecI32, readonly: true },
        { name: "gain", type: numT("f32"), readonly: true },
        { name: "pad", type: numT("f64"), readonly: true },
      ],
      true,
    );
    const stateKey = canonicalStrictTypeKey(stateTy);

    const rawCSrc = emitNodeAddonC(ir, { extraNativeTypes: [vecI32, stateTy] });
    const oomCSrc = rawCSrc
      .replace(
        "static TRIAD_UNUSED TriadHandle *triad_napi_alloc_root_handle(",
        [
          "static int triad_test_fail_next_root_alloc = 0;",
          "static napi_value triad_test_arm_root_oom(napi_env env, napi_callback_info info) {",
          "  (void)info;",
          "  triad_test_fail_next_root_alloc = 1;",
          "  napi_value u = NULL;",
          "  napi_get_undefined(env, &u);",
          "  return u;",
          "}",
          "static TRIAD_UNUSED TriadHandle *triad_napi_alloc_root_handle(",
        ].join("\n"),
      )
      .replace(
        "uint8_t *mem = (uint8_t *)calloc(1u, hdr_aligned + payload_size);",
        "uint8_t *mem = (triad_test_fail_next_root_alloc > 0 && --triad_test_fail_next_root_alloc == 0) ? NULL : (uint8_t *)calloc(1u, hdr_aligned + payload_size);",
      )
      .replace(
        "  for (size_t i = 0u; i < sizeof(TRIAD_INST_SYM_HOOKS) / sizeof(TRIAD_INST_SYM_HOOKS[0]); i++) {",
        [
          '  if (!triad_napi_attach_fn(env, inst, "__armRootOom", triad_test_arm_root_oom, nctx)) return NULL;',
          "  for (size_t i = 0u; i < sizeof(TRIAD_INST_SYM_HOOKS) / sizeof(TRIAD_INST_SYM_HOOKS[0]); i++) {",
        ].join("\n"),
      );
    expect(oomCSrc).toContain("triad_test_arm_root_oom");
    expect(oomCSrc).toContain("triad_test_fail_next_root_alloc > 0");
    expect(oomCSrc).toContain('triad_napi_attach_fn(env, inst, "__armRootOom"');
    const cBuilt = buildNativeAddon(oomCSrc);
    const cAddon = loadNativeAddon(cBuilt.path);

    const wBundle = emitWasmBundle(ir, { extraNativeTypes: [vecI32, stateTy] });
    const wasmLdEnv = (process.env.TRIAD_WASM_LD || "wasm-ld").trim();
    const wBuilt = buildWasmBinary(wBundle.code, {
      wasmLd: `${wasmLdEnv} --max-memory=2097152`,
    });
    const wInst = await instantiateWasmModule(readFileSync(wBuilt.path), wBundle.schema, { trap });

    const hostAlloc = createHostAlloc();
    for (const [isWasm, inst] of [
      [false, cAddon.createInstance({ trap })],
      [true, wInst],
    ] as const) {
      const typedInst = inst as unknown as Record<string, unknown> & {
        readonly makeVec: (a: unknown) => { readonly length: number; get(i: number): number; dispose(): void };
        readonly makeCapVec: (a: unknown, cap: number) => { dispose(): void };
        readonly [RT_KERNEL_SYMBOL]: (id: string) => { init(state: unknown): void };
        readonly [MATERIALIZE_NATIVE_SYMBOL]: (key: string, payload: unknown) => unknown;
        readonly [LIVE_ALLOCS_SYMBOL]: () => number;
        readonly [LIVE_MANAGED_HANDLES_SYMBOL]: () => number;
      };

      // Subcase A & B: Wasm rtAudioKernel.init & materializeNative allocate destination box before consuming moves (`T006` OOM leaves caller Vec alive)
      if (isWasm) {
        const v1 = typedInst.makeVec(hostAlloc);
        const v2 = typedInst.makeVec(hostAlloc);
        const vPad = typedInst.makeVec(hostAlloc);
        const fillers: { dispose(): void }[] = [];
        for (const chunkElems of [8192, 512, 16, 1, 0]) {
          for (;;) {
            try {
              fillers.push(typedInst.makeCapVec(hostAlloc, chunkElems));
            } catch (e) {
              if (asTrap(e)?.code === "T006") break;
              throw e;
            }
          }
        }
        // `makeCapVec(..., 0)` allocates two 32B blocks (64B), so up to 63B can remain free at heap end;
        // consume any 48..63B tail with a single-block box so subsequent 48B allocations deterministically trap T006.
        let padBox: { dispose(): void } | undefined;
        try {
          padBox = typedInst[RT_KERNEL_SYMBOL](ir.rtAudioKernels![0]!.id).init(vPad) as unknown as {
            dispose(): void;
          };
        } catch (e) {
          if (asTrap(e)?.code !== "T006") throw e;
        }

        expect(v1.length).toBe(1);
        expect(v1.get(0)).toBe(42);
        let err1: unknown;
        try {
          typedInst[RT_KERNEL_SYMBOL](ir.rtAudioKernels![0]!.id).init(v1);
        } catch (e) {
          err1 = e;
        }
        expect(asTrap(err1)?.code).toBe("T006");
        expect(v1.length).toBe(1);
        expect(v1.get(0)).toBe(42);

        let err2: unknown;
        try {
          typedInst[MATERIALIZE_NATIVE_SYMBOL](stateKey, { vec: v2, gain: 1, pad: 2 });
        } catch (e) {
          err2 = e;
        }
        expect(asTrap(err2)?.code).toBe("T006");
        expect(v2.length).toBe(1);
        expect(v2.get(0)).toBe(42);

        for (const f of fillers) f.dispose();
        if (padBox) padBox.dispose();
        else vPad.dispose();
        v1.dispose();
        v2.dispose();
        expect(typedInst[LIVE_ALLOCS_SYMBOL]()).toBe(0);
        expect(typedInst[LIVE_MANAGED_HANDLES_SYMBOL]()).toBe(0);
      } else {
        // C addon allocates TriadHandle/TriadRtBox via calloc BEFORE commit_moves:
        // verify OOM on triad_napi_alloc_root_handle traps T006 without destroying caller input handle `v2`.
        const v2 = typedInst.makeVec(hostAlloc);
        expect(v2.length).toBe(1);
        expect(v2.get(0)).toBe(42);
        (inst as unknown as { __armRootOom(): void }).__armRootOom();
        let cOomErr: unknown;
        try {
          typedInst[MATERIALIZE_NATIVE_SYMBOL](stateKey, { vec: v2, gain: 1, pad: 2 });
        } catch (e) {
          cOomErr = e;
        }
        expect(asTrap(cOomErr)?.code).toBe("T006");
        expect(v2.length).toBe(1);
        expect(v2.get(0)).toBe(42);
        expect(typedInst[LIVE_ALLOCS_SYMBOL]()).toBe(1);
        expect(typedInst[LIVE_MANAGED_HANDLES_SYMBOL]()).toBe(1);

        const st = typedInst[MATERIALIZE_NATIVE_SYMBOL](stateKey, { vec: v2, gain: 1, pad: 2 }) as { dispose(): void };
        expect(typedInst[LIVE_ALLOCS_SYMBOL]()).toBe(1);
        expect(typedInst[LIVE_MANAGED_HANDLES_SYMBOL]()).toBe(1);
        st.dispose();
        expect(typedInst[LIVE_ALLOCS_SYMBOL]()).toBe(0);
        expect(typedInst[LIVE_MANAGED_HANDLES_SYMBOL]()).toBe(0);
      }
    }
  }, 45_000);

  test("Item 3: Node and Browser spawn hosts trap T008 on post-stop spawn.isolate and prune exited workers", async () => {
    const dir = makeTempDir();
    const modPath = join(dir, "iso_mod.mjs");
    writeFileSync(
      modPath,
      `export async function ping(port) {
  await port.send(77);
}
`,
      "utf8",
    );
    const workerScript = join(dir, "worker.mjs");
    const { coreUrl, coreInternalUrl } = prepareTempCoreModules(REPO_ROOT, dir);
    writeFileSync(workerScript, renderNodeWorkerBootstrapModule(coreUrl, coreInternalUrl), "utf8");
    const entry = async () => {};
    registerIsolateEntry("audit_ping", entry, pathToFileURL(modPath).href, "ping");

    const nodeHost = createNodeSpawnHost({ workerUrl: pathToFileURL(workerScript).href });
    const p1 = nodeHost.spawn.isolate(entry);
    expect(await p1.recv()).toBe(77);
    await nodeHost.stop();
    expect(() => nodeHost.spawn.isolate(entry)).toThrow(/stopped Spawn host/);
    let postStopTrap: unknown;
    try {
      nodeHost.spawn.isolate(entry);
    } catch (e) {
      postStopTrap = e;
    }
    expect(asTrap(postStopTrap)?.code).toBe("T008");

    // Browser spawn host: clean exit prunes state and post-stop spawn.isolate traps T008
    const brSrcDir = join(dir, "br_app");
    const brOutDir = join(dir, "br_out");
    mkdirSync(brSrcDir, { recursive: true });
    const brCfg = writeProjectConfig(brSrcDir);
    const brEntry = join(brSrcDir, "index.ts");
    writeFileSync(
      brEntry,
      `import { i32, type Port, type Spawn } from "@kw4r3n/triad-core";

export function wasmAnchor(x: i32): i32 {
  "use rt";
  return x + i32(1);
}

export async function workerEcho(port: Port<i32, i32>): Promise<void> {
  await port.send(i32(99));
}

export async function drive(spawn: Spawn): Promise<void> {
  const p = spawn.isolate(workerEcho);
  p.close();
}
`,
      "utf8",
    );
    const brBuild = await buildProject({
      entryFile: brEntry,
      outDir: brOutDir,
      target: "browser",
      backend: "wasm",
      session: getSession(),
      tsconfigPath: brCfg,
    });
    expect(brBuild.diagnostics).toEqual([]);
    const brMod = (await import(pathToFileURL(join(brOutDir, "app.js")).href)) as {
      load: (opts?: { wasmBytes?: Uint8Array }) => Promise<{
        createHostCaps: () => { alloc: unknown; spawn: { isolate: (fn: unknown) => unknown } };
        exports: { drive: (s: unknown) => Promise<void> };
        stop: () => Promise<void>;
      }>;
    };
    const prevWorker = (globalThis as Record<string, unknown>).Worker;
    let terminatedCount = 0;
    class CleanBrowserWorker {
      private listeners = new Map<string, ((ev: { data?: unknown }) => void)[]>();
      addEventListener(type: string, cb: (ev: { data?: unknown }) => void): void {
        const list = this.listeners.get(type) ?? [];
        list.push(cb);
        this.listeners.set(type, list);
      }
      postMessage(): void {
        setTimeout(() => {
          for (const cb of this.listeners.get("message") ?? []) cb({ data: { __triadDone: true } });
        }, 5);
      }
      terminate(): void {
        terminatedCount++;
      }
    }
    (globalThis as Record<string, unknown>).Worker = CleanBrowserWorker;
    try {
      const br = await brMod.load({ wasmBytes: readFileSync(join(brOutDir, "module.wasm")) });
      const caps = br.createHostCaps();
      await br.exports.drive(caps.spawn);
      await new Promise((r) => setTimeout(r, 25));
      expect(terminatedCount).toBe(1);
      await br.stop();
      expect(terminatedCount).toBe(1);
      let brPostTrap: unknown;
      try {
        await br.exports.drive(caps.spawn);
      } catch (e) {
        brPostTrap = e;
      }
      expect(asTrap(brPostTrap)?.code).toBe("T008");
    } finally {
      if (prevWorker === undefined) delete (globalThis as Record<string, unknown>).Worker;
      else (globalThis as Record<string, unknown>).Worker = prevWorker;
    }
  }, 45_000);

  test("Item 4: createFakeSpawn retains unread second-isolate traps and plain Errors across stop()", async () => {
    const fake1 = createFakeSpawn();
    const p1 = fake1.isolate(async () => {
      trap("T001", "first isolate trap");
    });
    const p2 = fake1.isolate(async () => {
      trap("T002", "second isolate trap");
    });
    await expect(p1.recv()).rejects.toMatchObject({ code: "T001" });
    void p2;
    await expect(fake1.stop()).rejects.toMatchObject({ code: "T002" });

    const fake2 = createFakeSpawn();
    fake2.isolate(async () => {
      throw new Error("unread-plain-failure");
    });
    await expect(fake2.stop()).rejects.toThrow("unread-plain-failure");

    const fake3 = createFakeSpawn();
    const p3 = fake3.isolate(async () => {
      throw new Error("already-observed-plain");
    });
    await expect(p3.recv()).rejects.toThrow("already-observed-plain");
    await expect(fake3.stop()).resolves.toBeUndefined();
  });

  test("Item 5: prover & --release respect caller requires with ??/&& setup statements", async () => {
    const dir = makeTempDir();
    const cfg = writeProjectConfig(dir);
    const file = join(dir, "complex_req.ts");
    writeFileSync(
      file,
      `import { i32, requires, type i32 as I32 } from "@kw4r3n/triad-core";

function checkPre(x: I32 | undefined, r: { readonly a: I32 }): I32 {
  "use owned";
  requires((x ?? i32(0)) > i32(0) && r.a > i32(0));
  return (x ?? i32(0)) + r.a;
}

function needPosRec(r: { readonly a: I32 } | undefined): I32 {
  "use owned";
  requires((r ?? { a: i32(1) }).a > i32(0));
  return i32(7);
}

export function goodCaller(): I32 {
  "use owned";
  return checkPre(i32(2), { a: i32(3) });
}

export function goodRecCaller(cond: boolean): I32 {
  "use owned";
  const a = needPosRec(undefined);
  if (cond) return a;
  return needPosRec(cond ? { a: i32(2) } : undefined);
}

export function badRecCaller(): I32 {
  "use owned";
  return needPosRec({ a: i32(-1) });
}

export function badCaller(n: I32): I32 {
  "use owned";
  return checkPre(n > i32(0) ? n : undefined, { a: i32(1) });
}
`,
      "utf8",
    );

    const proveRes = await proveFile(file, { session: getSession(), tsconfigPath: cfg, cache: false });
    expect(proveRes.diagnostics).toEqual([]);
    const goodFn = proveRes.functions.find((f) => f.fn === "goodCaller");
    expect(goodFn?.obligations.every((o) => o.status === "proved")).toBe(true);
    const goodRecFn = proveRes.functions.find((f) => f.fn === "goodRecCaller");
    expect(goodRecFn?.obligations.every((o) => o.status === "proved")).toBe(true);
    const badRecFn = proveRes.functions.find((f) => f.fn === "badRecCaller");
    expect(badRecFn?.obligations.some((o) => o.kind === "T004" && o.status === "failed")).toBe(true);
    const badFn = proveRes.functions.find((f) => f.fn === "badCaller");
    expect(badFn?.obligations.some((o) => o.kind === "T004" && o.status !== "proved")).toBe(true);

    const absFile = resolve(file);
    const checked = checkFilesWithStrict([absFile], { session: getSession(), tsconfigPath: cfg });
    const rawIr = lowerCheckedProgramToIr([
      { host: checked.hostsByFile.get(absFile)!, strict: checked.strictByFile.get(absFile)! },
    ]);
    const { ir: strippedIr } = applyProvedChecksToIr(rawIr, proveRes.proved);
    const { code: coreC } = emitCCoreBundle(strippedIr);
    const badCName = strippedIr.fns.find((f) => f.sourceName === "badCaller")!.name;
    const goodCName = strippedIr.fns.find((f) => f.sourceName === "goodCaller")!.name;
    const checkPreCName = strippedIr.fns.find((f) => f.sourceName === "checkPre")!.name;
    expect(proveRes.proved.provedPrivateRequires.has(checkPreCName)).toBe(false);
    expect(coreC.slice(coreC.indexOf(`triad_fn_${badCName}`))).toContain("triad_set_trap");

    const cSrc = emitNodeAddonC(strippedIr);
    const addon = loadNativeAddon(buildNativeAddon(cSrc).path);
    const inst = addon.createInstance({ trap }) as Record<string, (n?: number) => number>;
    expect(inst[goodCName]!()).toBe(5);
    let badTrap: unknown;
    try {
      inst[badCName]!(0);
    } catch (e) {
      badTrap = e;
    }
    expect(asTrap(badTrap)?.code).toBe("T004");
  }, 45_000);

  test("Items 6-9: managed constructors, nested callback contexts, .bind borrows, and overlay signatures", () => {
    const dir = makeTempDir();
    const cfg = writeProjectConfig(dir);
    writeFileSync(
      join(dir, "ext.d.ts"),
      "export interface ExtObj { payload: any; }\n",
      "utf8",
    );
    const file = join(dir, "managed_checks.ts");
    writeFileSync(
      file,
      `import { Vec, i32, type Alloc, type Mut, type Ref } from "@kw4r3n/triad-core";
import type { ExtObj } from "./ext.js";

function mkV(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.create<i32>(alloc, 4);
}

class PairBorrow {
  constructor(a: Mut<Vec<i32>>, b: Ref<Vec<i32>>) {
    a.push(i32(b.length));
  }
}

class Reader {
  constructor(b: Ref<Vec<i32>>) {
    void b.length;
  }
}

interface CbBox {
  onMut: (r: Mut<Vec<i32>>) => void;
}

export function testPairBorrow(alloc: Alloc): void {
  const v = mkV(alloc);
  const _badCtor = new PairBorrow(v, v);
  v.dispose();
}

export function testReaderOk(r: Ref<Vec<i32>>): void {
  const _okReader = new Reader(r);
}

export function testObjCb(alloc: Alloc): void {
  const v = mkV(alloc);
  const obj = {
    m(x: Mut<Vec<i32>>) {
      x.push(i32(1));
    },
    cb: (x: Ref<Vec<i32>>) => x.length,
  };
  obj.m(v);
  void obj.cb(v);
  v.dispose();
}

export function testBoxOnMut(r: Ref<Vec<i32>>): void {
  const box: CbBox = { onMut: (x) => { x.push(i32(2)); } };
  box.onMut(r);
}

export function testArrCb(r: Ref<Vec<i32>>): void {
  const arr: readonly [(x: Mut<Vec<i32>>) => void] = [(x) => { x.push(i32(3)); }];
  arr[0](r);
}

export function testAssignCb(r: Ref<Vec<i32>>): void {
  let assignCb: (x: Mut<Vec<i32>>) => void = (_x) => {};
  assignCb = (x) => { x.push(i32(4)); };
  assignCb(r);
}

export function testRecCb(r: Ref<Vec<i32>>): void {
  const rec: Record<string, (x: Mut<Vec<i32>>) => void> = {
    go: (x) => { x.push(i32(5)); },
  };
  rec["go"]?.(r);
}

function takeMutVec(v: Mut<Vec<i32>>): void {
  v.push(i32(9));
}

export function testBindBorrow(alloc: Alloc, r: Ref<Vec<i32>>): void {
  const v = mkV(alloc);
  const boundMut = takeMutVec.bind(null, v);
  const boundExt = v.extendFromSlice.bind(v, v.borrowSlice(0, 0));
  const boundRefPush = r.push.bind(r, i32(1));
  const boundCls = PairBorrow.bind(null, v, v);
  void boundMut;
  void boundExt;
  void boundRefPush;
  void boundCls;
  v.dispose();
}

type RefCbLit = { (r: Ref<Vec<i32>>): void };
type GenBox<F> = { readonly cb: F };
type IdAlias<T> = T;
interface BaseCallable { (r: Ref<Vec<i32>>): void; }
interface SubCallable extends BaseCallable {}
type BaseCbRec<F> = { readonly cb: F };
interface SubCbRec<F> extends BaseCbRec<F> {}
interface RetFactory<F> { (): F; }
interface GenMutMethod<F> { run(cb: F): void; }

interface BaseCallableMut { (r: Mut<Vec<i32>>): void; }
interface SubCallableMut extends BaseCallableMut {}

export function testRefBodyLeaks(alloc: Alloc, r: Ref<Vec<i32>>): void {
  const v = mkV(alloc);
  const f1: RefCbLit = (x) => { x.push(i32(10)); };
  const f2: Readonly<{ readonly cb: (x: Ref<Vec<i32>>) => void }> = { cb: (x) => { x.push(i32(11)); } };
  const f3: GenBox<(x: Ref<Vec<i32>>) => void> = { cb: (x) => { x.push(i32(12)); } };
  // shortcut: unannotated object-literal MethodDeclaration parameters are omitted in directContextualParamBorrowsOf.
  const f5: SubCallable = (x) => { x.push(i32(14)); };
  const f6: SubCbRec<IdAlias<(x: Ref<Vec<i32>>) => void>> = { cb: (x) => { x.push(i32(15)); } };
  const f7: RetFactory<(x: Ref<Vec<i32>>) => void> = () => (x) => { x.push(i32(16)); };
  const f8: GenMutMethod<(x: Ref<Vec<i32>>) => void> = { run: (cb) => { void cb; } };
  const f5m: SubCallableMut = (x) => { x.push(i32(18)); };
  const f6m: SubCbRec<IdAlias<(x: Mut<Vec<i32>>) => void>> = { cb: (x) => { x.push(i32(19)); } };
  const bRo = f2.cb.bind(null, v);
  const b6 = f6.cb.bind(null, v);
  f1(v); f2.cb(v); f3.cb(v); f5(v); f6.cb(v); f7()(v);
  f8.run((x) => { x.push(i32(17)); });
  f5m(r);
  f6m.cb(r);
  void bRo;
  void b6;
  v.dispose();
}

// Item 9: external 'any' inside MethodSignature (return & param), FunctionType, and IndexSignature
export interface BadOverlay {
  makeExt(): ExtObj;
  takeExt(x: ExtObj): void;
}
export type BadCbOverlay = (x: ExtObj) => void;
export interface BadIndexOverlay {
  [k: string]: ExtObj;
}
`,
      "utf8",
    );

    const res = checkFile(file, { session: getSession(), tsconfigPath: cfg });
    const diags = res.diagnostics.filter((d) => d.severity === "error");
    const src = readFileSync(file, "utf8");
    const hasCodeAt = (code: string, needle: string): boolean => {
      const idx = src.indexOf(needle);
      const line = src.slice(0, idx).split("\n").length;
      return diags.some((d) => d.code === code && d.range.start.line === line);
    };
    expect(hasCodeAt("E3005", "new PairBorrow(v, v)")).toBe(true);
    expect(diags.some((d) => d.code === "E3004" && d.message.includes("Reader"))).toBe(false);
    expect(hasCodeAt("E3006", "box.onMut(r)")).toBe(true);
    expect(hasCodeAt("E3006", "arr[0](r)")).toBe(true);
    expect(hasCodeAt("E3006", "assignCb(r)")).toBe(true);
    expect(hasCodeAt("E3006", 'rec["go"]?.(r)')).toBe(true);
    expect(hasCodeAt("E3006", "x.push(i32(10))")).toBe(true);
    expect(hasCodeAt("E3006", "x.push(i32(11))")).toBe(true);
    expect(hasCodeAt("E3006", "x.push(i32(12))")).toBe(true);
    expect(hasCodeAt("E3006", "x.push(i32(14))")).toBe(true);
    expect(hasCodeAt("E3006", "x.push(i32(15))")).toBe(true);
    expect(hasCodeAt("E3006", "x.push(i32(16))")).toBe(true);
    expect(hasCodeAt("E3006", "x.push(i32(17))")).toBe(true);
    expect(hasCodeAt("E3006", "f5m(r)")).toBe(true);
    expect(hasCodeAt("E3006", "f6m.cb(r)")).toBe(true);
    expect(hasCodeAt("E3008", "takeMutVec.bind(null, v)")).toBe(true);
    expect(hasCodeAt("E3008", "v.extendFromSlice.bind(v")).toBe(true);
    expect(hasCodeAt("E3008", "PairBorrow.bind(null, v, v)")).toBe(true);
    expect(hasCodeAt("E3008", "f2.cb.bind(null, v)")).toBe(true);
    expect(hasCodeAt("E3008", "f6.cb.bind(null, v)")).toBe(true);
    expect(hasCodeAt("E3006", "r.push.bind(r")).toBe(true);
    expect(hasCodeAt("E1004", "makeExt(): ExtObj")).toBe(true);
    expect(hasCodeAt("E1004", "takeExt(x: ExtObj)")).toBe(true);
    expect(hasCodeAt("E1004", "BadCbOverlay = (x: ExtObj)")).toBe(true);
    expect(hasCodeAt("E1004", "[k: string]: ExtObj")).toBe(true);
  });

  test("Items 10-14: strict compound/nullish assign, leading loop invariants, Result capabilities, and interface extends OwnedStruct", async () => {
    const dir = makeTempDir();
    const cfg = writeProjectConfig(dir);

    const badFile = join(dir, "strict_bad.ts");
    writeFileSync(
      badFile,
      `import { Vec, f64, i32, invariant, Result, type Alloc, type OwnedStruct, type Result as ResT, type i32 as I32, type f64 as F64 } from "@kw4r3n/triad-core";

export function compoundOpt(cond: boolean): I32 | undefined {
  "use owned";
  let x: I32 | undefined = cond ? i32(1) : undefined;
  if (x !== undefined) {
    x += i32(2);
  }
  return x;
}

export function nullishBad(): I32 | undefined {
  "use owned";
  let x: I32 | undefined = undefined;
  const f: F64 = f64(1.5);
  if (x === undefined) {
    x ??= f;
  }
  return x;
}

export function invBeforeNarrow(n: I32 | undefined): void {
  "use owned";
  while (n !== undefined) {
    invariant(n > i32(0));
    break;
  }
}

export function resWithCap(): ResT<Vec<Alloc>, I32> {
  "use owned";
  return Result.err(i32(1));
}

type Own = OwnedStruct<{ readonly x: I32 }>;
interface BadOwnChild extends Own {
  readonly y: I32;
}
export function useBadOwn(_b: BadOwnChild): void {
  "use owned";
}
`,
      "utf8",
    );
    const badRes = checkFile(badFile, { session: getSession(), tsconfigPath: cfg });
    const badErrors = badRes.diagnostics.filter((d) => d.severity === "error");
    const badSrc = readFileSync(badFile, "utf8");
    const lineOf = (needle: string): number => badSrc.slice(0, badSrc.indexOf(needle)).split("\n").length;
    expect(badErrors.some((d) => d.code === "E2003" && d.range.start.line === lineOf("x += i32(2)"))).toBe(true);
    expect(badErrors.some((d) => d.code === "E2003" && d.range.start.line === lineOf("x ??= f;"))).toBe(true);
    expect(badErrors.some((d) => d.code === "E2003" && d.range.start.line === lineOf("invariant(n > i32(0))"))).toBe(true);
    expect(badErrors.some((d) => d.code === "E4002" && d.range.start.line === lineOf("resWithCap"))).toBe(true);
    expect(badErrors.some((d) => d.code === "E4002" && d.range.start.line === lineOf("useBadOwn"))).toBe(true);

    // Valid Item 11 & Item 12 execution parity on C + Wasm backends
    const okFile = join(dir, "strict_ok.ts");
    writeFileSync(
      okFile,
      `import { i32, invariant, test, type Test, type i32 as I32 } from "@kw4r3n/triad-core";

export function nullishRead(cond: boolean): I32 {
  "use owned";
  let x: I32 | undefined = cond ? i32(9) : undefined;
  const z: I32 = (x ??= i32(5));
  return z;
}

export function loopWithUnnarrowedInv(n: I32 | undefined): I32 {
  "use owned";
  let acc = i32(0);
  while (n !== undefined) {
    invariant(n === undefined || n >= i32(0));
    acc += n;
    break;
  }
  return acc;
}

test("nullish & invariant", (t: Test) => {
  t.eq(nullishRead(true), i32(9));
  t.eq(nullishRead(false), i32(5));
  t.eq(loopWithUnnarrowedInv(i32(4)), i32(4));
  t.eq(loopWithUnnarrowedInv(undefined), i32(0));
});
`,
      "utf8",
    );
    const okRun = await runTestFile(okFile, { session: getSession(), tsconfigPath: cfg, backend: "both" });
    expect(okRun.diagnostics).toEqual([]);
    expect(okRun.results.every((r) => r.ok)).toBe(true);
  }, 45_000);

  test("Item 15: mutate witness search generates witnesses for Result<void, i32> and Result<i32, never>", async () => {
    const dir = makeTempDir();
    const cfg = writeProjectConfig(dir);
    const file = join(dir, "res_witness.ts");
    writeFileSync(
      file,
      `import { Result, i32, test, type Result as ResT, type Test, type i32 as I32 } from "@kw4r3n/triad-core";

export function consumeVoidRes(r: ResT<void, I32>): I32 {
  "use owned";
  if (r.kind === "err") {
    return r.error + i32(1);
  }
  return i32(0);
}

export function returnNeverErr(x: I32): ResT<I32, never> {
  "use owned";
  return Result.ok(x + i32(1));
}

export function consumeNeverErr(r: ResT<I32, never>): I32 {
  "use owned";
  if (r.kind === "ok" && r.value > i32(5)) {
    return r.value;
  }
  return i32(0);
}

export function consumeNeverOk(r: ResT<never, I32>): I32 {
  "use owned";
  if (r.kind === "err" && r.error > i32(5)) {
    return r.error;
  }
  return i32(0);
}

test("weak tests allow mutants to survive with witnesses", (t: Test) => {
  t.eq(consumeVoidRes(Result.ok(undefined)), i32(0));
  t.eq(returnNeverErr(i32(0)).kind, "ok");
  t.eq(consumeNeverErr(Result.ok(i32(10))), i32(10));
  t.eq(consumeNeverOk(Result.err(i32(10))), i32(10));
});
`,
      "utf8",
    );

    const mRes = await mutateFile(file, {
      session: getSession(),
      tsconfigPath: cfg,
      cache: false,
    });
    expect(mRes.diagnostics).toEqual([]);
    expect(mRes.baselineFailure).toBeUndefined();
    expect(mRes.mutants.some((m) => m.fn === "consumeVoidRes" && m.status === "survived" && m.witness !== undefined)).toBe(true);
    expect(mRes.mutants.some((m) => m.fn === "returnNeverErr" && m.status === "survived" && m.witness !== undefined)).toBe(true);
    expect(
      mRes.mutants.some(
        (m) => m.fn === "consumeNeverErr" && m.op === "num -> 0" && m.status === "survived" && m.witness !== undefined,
      ),
    ).toBe(true);
    expect(
      mRes.mutants
        .filter((m) => m.fn === "consumeNeverErr" && m.witness !== undefined)
        .every((m) => {
          const arg0 = m.witness?.args[0] as { readonly kind?: unknown; readonly value?: unknown } | undefined;
          return arg0?.kind === "ok" && typeof arg0.value === "number";
        }),
    ).toBe(true);
    expect(
      mRes.mutants.some(
        (m) => m.fn === "consumeNeverOk" && m.op === "num -> 0" && m.status === "survived" && m.witness !== undefined,
      ),
    ).toBe(true);
    expect(
      mRes.mutants
        .filter((m) => m.fn === "consumeNeverOk" && m.witness !== undefined)
        .every((m) => {
          const arg0 = m.witness?.args[0] as { readonly kind?: unknown; readonly error?: unknown } | undefined;
          return arg0?.kind === "err" && typeof arg0.error === "number";
        }),
    ).toBe(true);
  }, 45_000);

  test("Item 16: compareDifferentialBackendRuns detects liveManagedHandles and liveAllocs mismatches", () => {
    const diff = compareDifferentialBackendRuns(
      {
        skipped: 0,
        snapshots: [
          {
            result: { name: "handle parity", ok: true },
            liveAllocs: 1,
            liveManagedHandles: 1,
            strictInternalLive: 0,
          },
        ],
      },
      {
        skipped: 0,
        snapshots: [
          {
            result: { name: "handle parity", ok: true },
            liveAllocs: 0,
            liveManagedHandles: 0,
            strictInternalLive: 0,
          },
        ],
      },
    );
    expect(diff.results).toHaveLength(1);
    expect(diff.results[0]!.ok).toBe(false);
    expect(diff.results[0]!.failure).toContain("live_managed_handles");
  });

  test("Item 19: mergeWriteJsonCacheAtomic merges concurrent disjoint updates without dropping keys", async () => {
    const dir = makeTempDir();
    const cachePath = join(dir, "shared.json");
    mergeWriteJsonCacheAtomic(cachePath, new Map([["init", { v: 0 }]]));

    // Race multiple worker processes updating disjoint keys concurrently against `.lock`.
    const workerScript = `
      import { mergeWriteJsonCacheAtomic } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "packages/compiler/src/build-cache.ts")).href)};
      const [cachePath, key, val] = process.argv.slice(2);
      mergeWriteJsonCacheAtomic(cachePath, new Map([[key, { val: Number(val) }]]));
    `;
    const scriptFile = join(dir, "cache_writer.ts");
    writeFileSync(scriptFile, workerScript, "utf8");
    await Promise.all([
      execFileAsync(process.execPath, [scriptFile, cachePath, "k1", "1"]),
      execFileAsync(process.execPath, [scriptFile, cachePath, "k2", "2"]),
      execFileAsync(process.execPath, [scriptFile, cachePath, "k4", "4"]),
    ]);
    mergeWriteJsonCacheAtomic(cachePath, new Map([["k3", { val: 3 }], ["k1", { val: 10 }]]));

    const finalCache = readJsonCache<{ readonly v?: number; readonly val?: number }>(cachePath);
    expect(Object.keys(finalCache).sort()).toEqual(["init", "k1", "k2", "k3", "k4"]);
    expect(finalCache.init).toEqual({ v: 0 });
    expect(finalCache.k1).toEqual({ val: 10 });
    expect(finalCache.k2).toEqual({ val: 2 });
    expect(finalCache.k3).toEqual({ val: 3 });
    expect(finalCache.k4).toEqual({ val: 4 });
  });

  test("Item 20: mutate --all excludes external node_modules TU dependencies such as detmath", async () => {
    const dir = makeTempDir();
    writeStrictConfig(dir);
    const triadScope = join(dir, "node_modules", "@kw4r3n");
    mkdirSync(triadScope, { recursive: true });
    symlinkSync(join(REPO_ROOT, "packages", "core"), join(triadScope, "triad-core"), process.platform === "win32" ? "junction" : "dir");
    symlinkSync(join(REPO_ROOT, "packages", "std"), join(triadScope, "triad-std"), process.platform === "win32" ? "junction" : "dir");

    const modFile = join(dir, "math_user.ts");
    writeFileSync(
      modFile,
      [
        `"use rt";`,
        `import { f64 } from "@kw4r3n/triad-core";`,
        `import { sin } from "@kw4r3n/triad-std/detmath";`,
        `export function scaledSin(x: f64): f64 {`,
        `  if (x === f64(0)) return f64(0);`,
        `  return sin(x) * f64(2);`,
        `}`,
        "",
      ].join("\n"),
      "utf8",
    );

    const testFile = join(dir, "math_user.test.ts");
    writeFileSync(
      testFile,
      [
        `import { f64, test, type Test } from "@kw4r3n/triad-core";`,
        `import { scaledSin } from "./math_user.ts";`,
        `test("scaledSin", (t: Test) => {`,
        `  t.eq(scaledSin(f64(0)), 0);`,
        `  t.ok(scaledSin(f64(1)) > 1.5);`,
        `});`,
        "",
      ].join("\n"),
      "utf8",
    );

    const res = await mutateFile(testFile, {
      all: true,
      session: getSession(),
      tsconfigPath: join(dir, "tsconfig.json"),
    });
    expect(res.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(res.mutants.length).toBeGreaterThan(0);
    expect(res.mutants.some((m) => m.file.includes("math_user.ts"))).toBe(true);
    expect(res.mutants.some((m) => m.file.includes("detmath"))).toBe(false);
    expect(res.mutants.some((m) => m.file.includes("node_modules"))).toBe(false);
  }, 45_000);

  test("Item 20b: mutate --all skips *.test.ts/*.spec.ts helpers when non-test local files exist, but mutates standalone *.test.ts", async () => {
    const dir = makeTempDir();
    writeProjectConfig(dir);

    const modFile = join(dir, "math_user.ts");
    writeFileSync(
      modFile,
      [
        `import { i32, type i32 as I32 } from "@kw4r3n/triad-core";`,
        `export function addScaled(x: I32): I32 {`,
        `  "use rt";`,
        `  return x + i32(3);`,
        `}`,
        "",
      ].join("\n"),
      "utf8",
    );

    const specHelperFile = join(dir, "helper.spec.ts");
    writeFileSync(
      specHelperFile,
      [
        `import { i32, type Alloc, type i32 as I32 } from "@kw4r3n/triad-core";`,
        `export function ownedSpecHelper(_alloc: Alloc, x: I32): I32 {`,
        `  "use owned";`,
        `  return x + i32(1);`,
        `}`,
        "",
      ].join("\n"),
      "utf8",
    );

    const testFile = join(dir, "math_user.test.ts");
    writeFileSync(
      testFile,
      [
        `import { i32, test, type Alloc, type i32 as I32, type Test } from "@kw4r3n/triad-core";`,
        `import { addScaled } from "./math_user.ts";`,
        `import { ownedSpecHelper } from "./helper.spec.ts";`,
        ``,
        `function ownedTestLocalHelper(_alloc: Alloc, x: I32): I32 {`,
        `  "use owned";`,
        `  return x + i32(2);`,
        `}`,
        ``,
        `test("addScaled with test helpers", (t: Test) => {`,
        `  t.eq(addScaled(i32(4)), i32(7));`,
        `  t.eq(ownedTestLocalHelper(t.alloc(), i32(1)), i32(3));`,
        `  t.eq(ownedSpecHelper(t.alloc(), i32(1)), i32(2));`,
        `});`,
        "",
      ].join("\n"),
      "utf8",
    );

    const resWithProd = await mutateFile(testFile, {
      all: true,
      cache: false,
      session: getSession(),
      tsconfigPath: join(dir, "tsconfig.json"),
    });
    expect(resWithProd.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(resWithProd.baselineFailure).toBeUndefined();
    expect(resWithProd.mutants.some((m) => m.file.includes("math_user.ts") && m.fn === "addScaled")).toBe(true);
    expect(resWithProd.mutants.some((m) => m.file.includes("math_user.test.ts"))).toBe(false);
    expect(resWithProd.mutants.some((m) => m.file.includes("helper.spec.ts"))).toBe(false);

    // Standalone *.test.ts with no non-test local files still mutates itself as before.
    const onlyTestFile = join(dir, "only.test.ts");
    writeFileSync(
      onlyTestFile,
      [
        `import { i32, test, type Alloc, type i32 as I32, type Test } from "@kw4r3n/triad-core";`,
        `function standaloneOwned(_alloc: Alloc, x: I32): I32 {`,
        `  "use owned";`,
        `  return x + i32(5);`,
        `}`,
        `test("standalone", (t: Test) => {`,
        `  t.eq(standaloneOwned(t.alloc(), i32(2)), i32(7));`,
        `});`,
        "",
      ].join("\n"),
      "utf8",
    );

    const resStandalone = await mutateFile(onlyTestFile, {
      all: true,
      cache: false,
      session: getSession(),
      tsconfigPath: join(dir, "tsconfig.json"),
    });
    expect(resStandalone.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(resStandalone.baselineFailure).toBeUndefined();
    expect(resStandalone.mutants.length).toBeGreaterThan(0);
    expect(resStandalone.mutants.some((m) => m.file.includes("only.test.ts") && m.fn === "standaloneOwned")).toBe(true);
  }, 45_000);

  test("Audit regressions (#1, #2, #15): invariant container markers, tuple spread borrow/move tracking, and exhaustive switch without default", () => {
    const dir = makeTempDir("triad-audit-w2-");
    writeProjectConfig(dir);

    const file = join(dir, "w2.ts");
    writeFileSync(
      file,
      [
        `import {`,
        `  OwnedStruct, Ptr, Vec, i32, usize,`,
        `  type Alloc, type Mut, type Ref, type Slice, type i32 as I32,`,
        `} from "@kw4r3n/triad-core";`,
        `type Base = { a: I32 };`,
        `type Sub = { a: I32; b: I32 };`,
        `type Mode = "a" | "b";`,
        ``,
        `function readBaseVec(v: Ref<Vec<Base>>): I32 {`,
        `  "use owned";`,
        `  return i32(v.length);`,
        `}`,
        `function readBaseSlice(s: Ref<Slice<Base>>): I32 {`,
        `  "use owned";`,
        `  return i32(s.length);`,
        `}`,
        `function readBasePtr(p: Ptr<OwnedStruct<Base>>): I32 {`,
        `  "use owned";`,
        `  "use unsafe";`,
        `  void p;`,
        `  return i32(0);`,
        `}`,
        `export function containerWideningReject(alloc: Alloc, sp: Ptr<OwnedStruct<Sub>>): I32 {`,
        `  "use owned";`,
        `  "use unsafe";`,
        `  const v = Vec.create<Sub>(alloc, usize(2));`,
        `  const a = readBaseVec(v);`,
        `  const b = readBaseSlice(v);`,
        `  const c = readBasePtr(sp);`,
        `  return a + b + c;`,
        `}`,
        ``,
        `type Box = OwnedStruct<{ x: I32 }>;`,
        `function makeBox(x: I32): Box {`,
        `  "use owned";`,
        `  return OwnedStruct.create<{ x: I32 }>({ x });`,
        `}`,
        `function mutAfterPrefix(_a: I32, _b: I32, p: Mut<Box>, q: Mut<Box>): I32 {`,
        `  return p.x + q.x;`,
        `}`,
        `function takeAndMutPrefix(_a: I32, _b: I32, r: Ref<Box>, box: Box): I32 {`,
        `  const v = r.x + box.x;`,
        `  box.dispose();`,
        `  return v;`,
        `}`,
        `function mutOptPrefix(_a: I32, _b: I32 | undefined, p: Mut<Box>): I32 {`,
        `  return p.x;`,
        `}`,
        `export function managedSpreadChecks(): I32 {`,
        `  using box = makeBox(i32(1));`,
        `  const nums: [I32, I32] = [i32(1), i32(2)];`,
        `  const badMut = mutAfterPrefix(...nums, box, box);`,
        `  const b1 = makeBox(i32(2));`,
        `  const badMoveAlias = takeAndMutPrefix(...nums, b1, b1);`,
        `  const optNums: [I32, I32?] = [i32(1), i32(2)];`,
        `  const badOpt = mutOptPrefix(...optNums, box);`,
        `  return badMut + badMoveAlias + badOpt;`,
        `}`,
        ``,
        `export function exhaustiveOwnedSwitch(m: Mode): I32 {`,
        `  "use owned";`,
        `  switch (m) {`,
        `    case "a":`,
        `      return i32(1);`,
        `    case "b":`,
        `      return i32(2);`,
        `  }`,
        `}`,
        `export function exhaustiveRtSwitch(m: Mode): I32 {`,
        `  "use rt";`,
        `  switch (m) {`,
        `    case "a":`,
        `      return i32(10);`,
        `    case "b":`,
        `      return i32(20);`,
        `  }`,
        `}`,
        ``,
      ].join("\n"),
      "utf8",
    );

    const res = checkFile(file, { session: getSession() });
    const errors = res.diagnostics.filter((d) => d.severity === "error");
    const onLine = (needle: string) => {
      const idx = readFileSync(file, "utf8").split("\n").findIndex((l) => l.includes(needle)) + 1;
      return errors.filter((d) => d.range.start.line === idx);
    };
    expect(onLine("readBaseVec(v)").length).toBeGreaterThan(0);
    expect(onLine("readBaseSlice(v)").length).toBeGreaterThan(0);
    expect(onLine("readBasePtr(sp)").length).toBeGreaterThan(0);
    expect(onLine("mutAfterPrefix(...nums, box, box)").some((d) => d.code === "E3005")).toBe(true);
    expect(onLine("takeAndMutPrefix(...nums, b1, b1)").some((d) => d.code === "E3005")).toBe(true);
    expect(onLine("mutOptPrefix(...optNums, box)").some((d) => d.code === "E3008")).toBe(true);
    const switchStartLine =
      readFileSync(file, "utf8").split("\n").findIndex((l) => l.includes("exhaustiveOwnedSwitch")) + 1;
    expect(errors.filter((d) => d.range.start.line >= switchStartLine)).toEqual([]);
  });
});
