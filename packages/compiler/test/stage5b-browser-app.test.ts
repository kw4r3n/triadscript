import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import { describe, expect, test } from "vitest";
import * as detmath from "@kw4r3n/triad-std/detmath";
import { buildBrowserLibrary, buildProject, explainCode } from "../src/index.ts";
import { REPO_ROOT, parseNdjson, runCli, useSharedTsSession, writeStrictConfig } from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-5b-browser-app-");
const TSC_BIN = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json; charset=utf-8",
};

function findPlaywrightAndChromium(): { readonly playwrightDir: string; readonly executablePath: string } {
  const home = homedir();
  const pwCandidates: string[] = [];
  if (process.env.PLAYWRIGHT_NODE_MODULES) pwCandidates.push(process.env.PLAYWRIGHT_NODE_MODULES);
  const misePwBase = join(home, ".local/share/mise/installs/npm-playwright");
  if (existsSync(misePwBase)) {
    for (const ver of readdirSync(misePwBase).sort().reverse()) {
      const nm = join(misePwBase, ver, "node_modules");
      if (existsSync(join(nm, "playwright"))) pwCandidates.push(nm);
    }
  }
  const playwrightDir = pwCandidates.find((d) => existsSync(join(d, "playwright")));
  if (!playwrightDir) {
    throw new Error("Playwright not found for Stage 5B Browser App E2E test");
  }

  const cacheDir = join(home, ".cache/ms-playwright");
  let executablePath: string | undefined;
  if (existsSync(cacheDir)) {
    const dirs = readdirSync(cacheDir).sort().reverse();
    for (const d of dirs) {
      if (d.startsWith("chromium_headless_shell-")) {
        const cand = join(cacheDir, d, "chrome-headless-shell-linux64/chrome-headless-shell");
        if (existsSync(cand)) {
          executablePath = cand;
          break;
        }
      }
    }
    if (!executablePath) {
      for (const d of dirs) {
        if (d.startsWith("chromium-")) {
          const cand = join(cacheDir, d, "chrome-linux64/chrome");
          if (existsSync(cand)) {
            executablePath = cand;
            break;
          }
        }
      }
    }
  }
  if (!executablePath) {
    throw new Error("Chromium headless shell binary not found under ~/.cache/ms-playwright");
  }
  return { playwrightDir, executablePath };
}

function linkWorkspaceTriadPackages(projDir: string): void {
  const triadScope = join(projDir, "node_modules", "@kw4r3n");
  mkdirSync(triadScope, { recursive: true });
  for (const pkg of ["core", "std", "audio"] as const) {
    symlinkSync(join(REPO_ROOT, "packages", pkg), join(triadScope, `triad-${pkg}`), "dir");
  }
}

describe("Stage 5B-1c: Browser --mode=app build, E2014/E4009 validation, cleanliness, and --release --strict", () => {
  test("validates main (E2014), rejects @kw4r3n/triad-std/node & node:* & --backend=c (E4009), and omits HostCaps.audioWorklet when !hasNative", async () => {
    const dir = makeTempDir("triad-5b-br-validate-");

    // 1. Missing main -> E2014 (buildProject + CLI exit 1)
    const noMain = join(dir, "no_main.ts");
    writeFileSync(noMain, `export function helper(): number { return 1; }\n`, "utf8");
    const noMainRes = await buildProject({
      entryFile: noMain,
      outDir: join(dir, "out-no-main"),
      target: "browser",
      mode: "app",
      session: getSession(),
    });
    expect(noMainRes.outputs).toEqual([]);
    expect(noMainRes.diagnostics.some((d) => d.code === "E2014")).toBe(true);

    const cliNoMain = await runCli([
      "build",
      noMain,
      "--target=browser",
      "--mode=app",
      "-o",
      join(dir, "out-no-main-cli"),
      "--json",
    ]);
    expect(cliNoMain.code).toBe(1);
    const noMainMsgs = parseNdjson<{ kind: string; code?: string }>(cliNoMain.stdout);
    expect(noMainMsgs.some((m) => m.kind === "diagnostic" && m.code === "E2014")).toBe(true);

    // 2. Bad main signatures -> E2014
    const badMainCases: readonly [string, string][] = [
      ["type_only", `export type main = () => void;\n`],
      ["non_callable", `export const main = 42;\n`],
      ["two_params", `export function main(_a: number, _b: number): void {}\n`],
      ["bad_param", `export function main(_h: { readonly extra: boolean }): void {}\n`],
      ["bad_return", `export function main(): string { return "nope"; }\n`],
    ];
    for (const [name, src] of badMainCases) {
      const f = join(dir, `bad_${name}.ts`);
      writeFileSync(f, src, "utf8");
      const res = await buildBrowserLibrary({
        entryFile: f,
        outDir: join(dir, `out-${name}`),
        target: "browser",
        mode: "app",
        session: getSession(),
      });
      expect(res.outputs, name).toEqual([]);
      expect(res.diagnostics.some((d) => d.code === "E2014"), name).toBe(true);
    }

    // 3. E4009 on @kw4r3n/triad-std/node, node:fs, and --backend=c in browser app
    const nodeStdApp = join(dir, "node_std_app.ts");
    writeFileSync(
      nodeStdApp,
      `import type { HostCaps } from "@kw4r3n/triad-core";
import { createNodeStd } from "@kw4r3n/triad-std/node";
export function main(host: HostCaps): void {
  const std = createNodeStd(host);
  std.log.info("hi");
}
`,
      "utf8",
    );
    const nodeStdRes = await buildProject({
      entryFile: nodeStdApp,
      outDir: join(dir, "out-node-std"),
      target: "browser",
      mode: "app",
      session: getSession(),
    });
    expect(nodeStdRes.outputs).toEqual([]);
    expect(nodeStdRes.diagnostics.some((d) => d.code === "E4009")).toBe(true);

    const nodeBuiltinHelper = join(dir, "node_helper.mjs");
    writeFileSync(nodeBuiltinHelper, `import { readFileSync } from "node:fs";\nexport const read = readFileSync;\n`, "utf8");
    writeFileSync(join(dir, "node_helper.d.mts"), `export function read(p: string): unknown;\n`, "utf8");
    const nodeBuiltinApp = join(dir, "node_builtin_app.ts");
    writeFileSync(
      nodeBuiltinApp,
      `import { read } from "./node_helper.mjs";
export function main(): void {
  void read;
}
`,
      "utf8",
    );
    const nodeBuiltinRes = await buildProject({
      entryFile: nodeBuiltinApp,
      outDir: join(dir, "out-node-builtin"),
      target: "browser",
      mode: "app",
      session: getSession(),
    });
    expect(nodeBuiltinRes.outputs).toEqual([]);
    expect(nodeBuiltinRes.diagnostics.some((d) => d.code === "E4009")).toBe(true);

    const pureManagedApp = join(dir, "pure_managed.ts");
    writeFileSync(
      pureManagedApp,
      `import { panic, type HostCaps, type RtAudioKernel } from "@kw4r3n/triad-core";
import { createWebAudio } from "@kw4r3n/triad-audio/web";
import { createBrowserStd } from "@kw4r3n/triad-std/browser";

export async function checkAudio(host: HostCaps): Promise<string> {
  const std = createBrowserStd(host);
  const audio = createWebAudio(host);
  const dummyKernel: RtAudioKernel<number> = {
    id: "none",
    renderCAddr: 0n,
    init: () => panic("unused"),
  };
  const res = await audio.openOutput({}, dummyKernel, 0);
  void std.clock.nowMs();
  return res.kind === "err" ? res.error.code : "ok";
}
export async function main(host: HostCaps): Promise<number> {
  const code = await checkAudio(host);
  return code === "ENOTSUP" ? 0 : 1;
}
`,
      "utf8",
    );

    const cBackendRes = await buildProject({
      entryFile: pureManagedApp,
      outDir: join(dir, "out-c-backend"),
      target: "browser",
      backend: "c",
      mode: "app",
      session: getSession(),
    });
    expect(cBackendRes.outputs).toEqual([]);
    expect(cBackendRes.diagnostics.some((d) => d.code === "E4009")).toBe(true);

    // 4. Pure-managed browser app (!hasNative): no module.wasm / triad-worklet.js, audioWorklet omitted -> ENOTSUP
    const pureOut = join(dir, "out-pure-managed");
    const pureBuilt = await buildProject({
      entryFile: pureManagedApp,
      outDir: pureOut,
      target: "browser",
      mode: "app",
      session: getSession(),
    });
    expect(pureBuilt.diagnostics).toEqual([]);
    expect(pureBuilt.outputs.map((p) => basename(p)).sort()).toEqual([
      "app.js",
      "boot.js",
      "index.html",
      "triad-worker.js",
    ]);

    const pureMod = (await import(pathToFileURL(join(pureOut, "app.js")).href)) as {
      load: () => Promise<{
        createHostCaps: () => { audioWorklet?: unknown; args: readonly string[] };
        stop: () => Promise<void>;
      }>;
      start: () => Promise<{ app: { stop: () => Promise<void> }; host: { audioWorklet?: unknown }; result: number }>;
    };
    const pureLoaded = await pureMod.load();
    try {
      const caps = pureLoaded.createHostCaps();
      expect("audioWorklet" in caps).toBe(false);
      expect(caps.audioWorklet).toBeUndefined();
      expect(Object.isFrozen(caps.args)).toBe(true);
    } finally {
      await pureLoaded.stop();
    }
    const pureStarted = await pureMod.start();
    try {
      expect(pureStarted.host.audioWorklet).toBeUndefined();
      expect(pureStarted.result).toBe(0);
    } finally {
      await pureStarted.app.stop();
    }

    // 4b. Pure-math native browser app (hasNative && !hasRtAudio): emits module.wasm, omits triad-worklet.js & worklet helpers
    const pureMathApp = join(dir, "pure_math.ts");
    writeFileSync(
      pureMathApp,
      `import { i32, type HostCaps } from "@kw4r3n/triad-core";
export function addPair(a: i32, b: i32): i32 {
  "use rt";
  return i32(a + b);
}
export function main(_host: HostCaps): number {
  return addPair(i32(19), i32(23));
}
`,
      "utf8",
    );
    const pureMathOut = join(dir, "out-pure-math");
    const pureMathBuilt = await buildProject({
      entryFile: pureMathApp,
      outDir: pureMathOut,
      target: "browser",
      mode: "app",
      session: getSession(),
    });
    expect(pureMathBuilt.diagnostics).toEqual([]);
    expect(pureMathBuilt.outputs.map((p) => basename(p)).sort()).toEqual([
      "app.js",
      "boot.js",
      "index.html",
      "module.wasm",
      "triad-worker.js",
    ]);
    expect(existsSync(join(pureMathOut, "triad-worklet.js"))).toBe(false);
    const pureMathAppJs = readFileSync(join(pureMathOut, "app.js"), "utf8");
    expect(pureMathAppJs).not.toContain("triad-worklet.js");
    expect(pureMathAppJs).not.toContain("createWorkletNode");
    const pureMathMod = (await import(pathToFileURL(join(pureMathOut, "app.js")).href)) as {
      start: (opts: { wasmBytes: Uint8Array }) => Promise<{
        app: { stop: () => Promise<void>; createWorkletNode?: unknown };
        host: { audioWorklet?: unknown };
        result: number;
      }>;
    };
    const pureMathStarted = await pureMathMod.start({
      wasmBytes: readFileSync(join(pureMathOut, "module.wasm")),
    });
    try {
      expect(pureMathStarted.result).toBe(42);
      expect(pureMathStarted.host.audioWorklet).toBeUndefined();
      expect(pureMathStarted.app.createWorkletNode).toBeUndefined();
    } finally {
      await pureMathStarted.app.stop();
    }

    // 5. Rest-tuple and default-initialized `main` (JS `main.length === 0`) still receive `HostCaps` in Browser `start()`
    const e2014 = explainCode("E2014");
    expect(e2014?.description).toContain("--target=node");
    expect(e2014?.description).toContain("--target=browser");

    const restMainApp = join(dir, "rest_main.ts");
    writeFileSync(
      restMainApp,
      `import type { HostCaps } from "@kw4r3n/triad-core";
export function main(...args: [HostCaps]): number {
  const host = args[0];
  return host.js.try(() => 42).kind === "ok" && Array.isArray(host.args) ? 42 : 99;
}
`,
      "utf8",
    );
    const restOut = join(dir, "out-rest-main");
    const restBuilt = await buildProject({
      entryFile: restMainApp,
      outDir: restOut,
      target: "browser",
      mode: "app",
      session: getSession(),
    });
    expect(restBuilt.diagnostics).toEqual([]);
    const restMod = (await import(pathToFileURL(join(restOut, "app.js")).href)) as {
      start: () => Promise<{ app: { stop: () => Promise<void> }; result: number }>;
    };
    const restStarted = await restMod.start();
    try {
      expect(restStarted.result).toBe(42);
    } finally {
      await restStarted.app.stop();
    }

    const defaultMainApp = join(dir, "default_main.ts");
    writeFileSync(
      defaultMainApp,
      `import type { HostCaps } from "@kw4r3n/triad-core";
export function main(host: HostCaps | undefined = undefined): number {
  if (host === undefined) return 99;
  return host.js.try(() => 7).kind === "ok" ? 7 : 98;
}
`,
      "utf8",
    );
    const defaultOut = join(dir, "out-default-main");
    const defaultBuilt = await buildProject({
      entryFile: defaultMainApp,
      outDir: defaultOut,
      target: "browser",
      mode: "app",
      session: getSession(),
    });
    expect(defaultBuilt.diagnostics).toEqual([]);
    const defaultMod = (await import(pathToFileURL(join(defaultOut, "app.js")).href)) as {
      start: () => Promise<{ app: { stop: () => Promise<void> }; result: number }>;
    };
    const defaultStarted = await defaultMod.start();
    try {
      expect(defaultStarted.result).toBe(7);
    } finally {
      await defaultStarted.app.stop();
    }
  }, 45_000);

  test("CLI --target=browser --mode=app --release --strict emits clean side-effect-free bundle & passes tsc (types:[])", async () => {
    const dir = makeTempDir("triad-5b-br-release-");
    linkWorkspaceTriadPackages(dir);
    writeStrictConfig(dir);

    const entry = join(dir, "synth_release.ts");
    const expectedOsc0 = detmath.tanh(detmath.sin(0.0) * 1.5);
    writeFileSync(
      entry,
      `import {
  OwnedStruct,
  Ring,
  f32,
  f64,
  i32,
  requires,
  rtAudioKernel,
  usize,
  type Alloc,
  type HostCaps,
  type Mut,
  type Port,
  type RingRx,
  type Slice,
  type usize as Usize,
} from "@kw4r3n/triad-core";
import { createWebAudio } from "@kw4r3n/triad-audio/web";
import { createBrowserStd } from "@kw4r3n/triad-std/browser";
import { sin, tanh } from "@kw4r3n/triad-std/detmath";

type OscState = {
  phase: f64;
  readonly gain: f64;
  readonly rx: RingRx<f32>;
};

export function makeOscState(alloc: Alloc, gain: f64): OwnedStruct<OscState> {
  "use owned";
  const { tx, rx } = Ring.create<f32>(alloc, 4);
  void tx;
  return OwnedStruct.create<OscState>({ phase: 0.0, gain, rx });
}

export function renderOsc(state: Mut<OwnedStruct<OscState>>, out: Mut<Slice<f32>>, frames: Usize): void {
  "use rt";
  while (true) {
    const v = state.rx.pop();
    if (v === undefined) break;
    state.phase = f64(v);
  }
  for (let i: Usize = usize(0); i < out.length; i += usize(1)) {
    out.set(i, f32(tanh(sin(state.phase) * state.gain)));
    state.phase += 0.25;
  }
  void frames;
}

export function provedAdd(a: i32, b: i32): i32 {
  "use owned";
  requires(a >= 0 && a <= 100 && b >= 0 && b <= 100);
  return i32(a + b);
}

export const oscKernel = rtAudioKernel(renderOsc);

async function workerEcho(port: Port<i32, i32>, delta: i32): Promise<void> {
  const v = (await port.recv()) ?? i32(0);
  port.send(i32(v + delta));
}

export async function main(host: HostCaps): Promise<void> {
  const std = createBrowserStd(host);
  const audio = createWebAudio(host);
  void std;
  void audio;
  void workerEcho;
  const _sum = provedAdd(i32(20), i32(22));
  void _sum;
}
`,
      "utf8",
    );

    const tscRes = spawnSync(
      process.execPath,
      [TSC_BIN, "-p", join(dir, "tsconfig.json"), "--noEmit"],
      { encoding: "utf8" },
    );
    expect(tscRes.status, `${tscRes.stdout}\n${tscRes.stderr}`).toBe(0);

    const outDir = join(dir, "dist-release");
    const cliRes = await runCli([
      "build",
      entry,
      "--target=browser",
      "--mode=app",
      "--release",
      "--strict",
      "-o",
      outDir,
      "--json",
    ]);
    expect(cliRes.code, `${cliRes.stderr}\n${cliRes.stdout}`).toBe(0);
    const parsed = JSON.parse(cliRes.stdout.trim()) as {
      kind: string;
      target: string;
      backend: string;
      release?: boolean;
      provedEliminated?: number;
      outputs: string[];
    };
    expect(parsed.kind).toBe("build");
    expect(parsed.target).toBe("browser");
    expect(parsed.backend).toBe("wasm");
    expect(parsed.release).toBe(true);
    expect((parsed.provedEliminated ?? 0) > 0).toBe(true);
    expect(parsed.outputs.map((p) => basename(p)).sort()).toEqual([
      "app.js",
      "boot.js",
      "index.html",
      "module.wasm",
      "triad-worker.js",
      "triad-worklet.js",
    ]);

    for (const fname of ["app.js", "boot.js", "triad-worker.js", "triad-worklet.js"]) {
      const text = readFileSync(join(outDir, fname), "utf8");
      expect(text, fname).not.toMatch(/["']node:/);
      expect(text, fname).not.toContain(dir);
      expect(text, fname).not.toContain(outDir);
      expect(text, fname).not.toContain("/home/");
    }
    const wasmBytes = readFileSync(join(outDir, "module.wasm"));
    expect(wasmBytes.includes(Buffer.from(dir))).toBe(false);
    expect(wasmBytes.includes(Buffer.from("/home/"))).toBe(false);

    const html = readFileSync(join(outDir, "index.html"), "utf8");
    expect(html.toLowerCase()).toContain("<!doctype html>");
    expect(html).toContain('<main id="app"></main>');
    expect(html).toContain('<script type="module" src="./boot.js"></script>');

    const boot = readFileSync(join(outDir, "boot.js"), "utf8");
    expect(boot).toContain('from "./app.js"');
    expect(boot).toContain("pagehide");

    // Importing app.js directly must be side-effect-free (no auto-start) and provide HostCaps.audioWorklet + start()
    const mod = (await import(pathToFileURL(join(outDir, "app.js")).href)) as {
      load: (opts?: { wasmBytes?: Uint8Array }) => Promise<{
        exports: {
          makeOscState: (alloc: unknown, gain: number) => { dispose: () => void };
          oscKernel: { init: (s: unknown) => { render: (buf: Float32Array, frames: number) => void; dispose: () => void; [Symbol.dispose]: () => void } };
          provedAdd: (a: number, b: number) => number;
        };
        createHostCaps: () => {
          audioWorklet?: { workletUrl: string; createWorkletNode: unknown; closeWorkletNode?: unknown };
        };
        stop: () => Promise<void>;
      }>;
      start: (opts?: { wasmBytes?: Uint8Array }) => Promise<{
        app: { stop: () => Promise<void> };
        host: { audioWorklet?: { workletUrl: string } };
        result: unknown;
      }>;
      __triadWorkerRuntime: unknown;
    };
    expect(mod.__triadWorkerRuntime).toBeDefined();
    expect(typeof mod.load).toBe("function");
    expect(typeof mod.start).toBe("function");

    const loaded = await mod.load({ wasmBytes });
    try {
      const caps = loaded.createHostCaps();
      expect(caps.audioWorklet).toBeDefined();
      expect(caps.audioWorklet!.workletUrl).toContain("triad-worklet.js");
      expect(typeof caps.audioWorklet!.createWorkletNode).toBe("function");
      expect(typeof caps.audioWorklet!.closeWorkletNode).toBe("function");
      expect(loaded.exports.provedAdd(20, 22)).toBe(42);
      const st = loaded.exports.makeOscState((loaded.createHostCaps() as { alloc: unknown }).alloc, 1.5);
      using box = loaded.exports.oscKernel.init(st);
      const out = new Float32Array(2);
      box.render(out, 2);
      expect(Math.abs((out[0] ?? 0) - expectedOsc0)).toBeLessThan(1e-6);
    } finally {
      await loaded.stop();
    }

    // Verify triad-worklet.js guards concurrent __triadWorkletInit messages with _initializing so only 1 Wasm instance initializes
    const workletPath = join(outDir, "triad-worklet.js");
    const workletSrc = readFileSync(workletPath, "utf8");
    expect(workletSrc).toContain("_initializing");
    const workletProbe = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import { readFileSync } from "node:fs";
        const origInstantiate = WebAssembly.instantiate.bind(WebAssembly);
        let instantiateCalls = 0;
        let releaseFirst;
        const gate = new Promise((r) => { releaseFirst = r; });
        WebAssembly.instantiate = async (...args) => {
          instantiateCalls += 1;
          await gate;
          return await origInstantiate(...args);
        };
        let ProcessorCtor = null;
        globalThis.AudioWorkletProcessor = class {
          constructor() {
            this.posted = [];
            this.port = {
              onmessage: null,
              postMessage: (m) => { this.posted.push(m); },
            };
          }
        };
        globalThis.registerProcessor = (_name, ctor) => { ProcessorCtor = ctor; };
        await import(${JSON.stringify(pathToFileURL(workletPath).href)});
        const proc = new ProcessorCtor();
        const wasmBytes = new Uint8Array(readFileSync(${JSON.stringify(join(outDir, "module.wasm"))}));
        let closedSecond = 0;
        const secondState = {
          __triadPackedHandle: true,
          kind: "ringRx",
          mode: "port",
          port: { close: () => { closedSecond += 1; } },
        };
        const p1 = proc._onMessage({ __triadWorkletInit: true, wasmBytes, kernelId: "renderOsc", state: null });
        const p2 = proc._onMessage({ __triadWorkletInit: true, wasmBytes, kernelId: "renderOsc", state: secondState });
        await p2;
        releaseFirst();
        await p1;
        await proc._onMessage({ __triadWorkletClose: true });
        console.log(JSON.stringify({ instantiateCalls, closedSecond, posted: proc.posted.length }));
        `,
      ],
      { encoding: "utf8" },
    );
    expect(workletProbe.status, `${workletProbe.stdout}\n${workletProbe.stderr}`).toBe(0);
    const probeJson = JSON.parse(workletProbe.stdout.trim()) as {
      instantiateCalls: number;
      closedSecond: number;
      posted: number;
    };
    expect(probeJson.instantiateCalls).toBe(1);
    expect(probeJson.closedSecond).toBe(1);
    expect(probeJson.posted).toBe(1);
  }, 60_000);
});

describe("Stage 5B-1c: Playwright Chromium Browser --mode=app E2E (COI & non-COI)", () => {
  test("boot.js + index.html Spawn worker runs main() ONCE (no worker double-execution), handles pagehide, and reports boot Traps safely", async () => {
    const { playwrightDir, executablePath } = findPlaywrightAndChromium();
    const dir = makeTempDir("triad-5b-pw-spawn-");
    let server: http.Server | undefined;
    let browser: {
      close(): Promise<void>;
      newContext(): Promise<{ newPage(): Promise<unknown>; close(): Promise<void> }>;
    } | undefined;

    try {
      writeFileSync(
        join(dir, "probe.mjs"),
        `const bc = typeof BroadcastChannel === "function" ? new BroadcastChannel("triad-5b-app-probe") : null;
export function recordMainEntry(tag) {
  const realm = typeof document === "undefined" ? "worker" : "window";
  if (bc) bc.postMessage({ kind: "main-entered", realm, tag });
  if (typeof globalThis !== "undefined") {
    globalThis.__triadMainCount = (globalThis.__triadMainCount || 0) + 1;
  }
  return (typeof globalThis !== "undefined" && globalThis.__triadMainCount) || 1;
}
export function setAppStatus(text) {
  if (typeof document !== "undefined") {
    const el = document.getElementById("app");
    if (el) el.textContent = text;
  }
}
export function yieldTurn() {
  return new Promise((r) => setTimeout(r, 0));
}
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "probe.d.mts"),
        `export function recordMainEntry(tag: string): number;
export function setAppStatus(text: string): void;
export function yieldTurn(): Promise<void>;
`,
        "utf8",
      );

      const appTs = join(dir, "spawn_app.ts");
      writeFileSync(
        appTs,
        `import {
  Ring,
  i32,
  usize,
  type Alloc,
  type HostCaps,
  type Port,
  type RingRx,
  type RingTx,
} from "@kw4r3n/triad-core";
import { createBrowserStd } from "@kw4r3n/triad-std/browser";
import { recordMainEntry, setAppStatus, yieldTurn } from "./probe.mjs";

export function makeRing(alloc: Alloc, cap: usize) {
  "use owned";
  return Ring.create<i32>(alloc, cap);
}

async function doubleRingWorker(
  port: Port<i32, i32>,
  rx: RingRx<i32>,
  tx: RingTx<i32>,
  count: i32,
): Promise<void> {
  using r = rx;
  using w = tx;
  let seen: i32 = 0;
  while (seen < count) {
    const v = r.pop();
    if (v === undefined) {
      await yieldTurn();
      continue;
    }
    while (!w.push(i32(v * 3))) {
      await yieldTurn();
    }
    seen = i32(seen + 1);
  }
  const ack = (await port.recv()) ?? i32(0);
  port.send(i32(ack + seen));
}

export async function main(host: HostCaps): Promise<void> {
  const mainCount = recordMainEntry("spawn-app");
  const std = createBrowserStd(host);
  const { tx: inTx, rx: inRx } = makeRing(host.alloc, usize(8));
  const { tx: outTx, rx: outRx } = makeRing(host.alloc, usize(8));
  using _inTx = inTx;
  using _outRx = outRx;
  using p = host.spawn.isolate(doubleRingWorker, inRx, outTx, i32(4));

  for (let k = 1; k <= 4; k += 1) {
    _inTx.push(i32(k));
  }
  let ringSum = 0;
  let got = 0;
  while (got < 4) {
    const v = _outRx.pop();
    if (v === undefined) {
      await std.clock.sleep(2);
      continue;
    }
    ringSum += v;
    got += 1;
  }
  p.send(i32(100));
  const portReply = (await p.recv()) ?? -1;
  setAppStatus("ok:" + String(mainCount) + ":" + String(ringSum) + ":" + String(portReply));
}
`,
        "utf8",
      );

      const trapTs = join(dir, "trap_app.ts");
      writeFileSync(
        trapTs,
        `import { trap, type HostCaps } from "@kw4r3n/triad-core";
export async function main(_host: HostCaps): Promise<void> {
  trap("T006", "boot trap failed");
}
`,
        "utf8",
      );

      const spawnOut = join(dir, "dist-spawn");
      const trapOut = join(dir, "dist-trap");
      const builtSpawn = await buildProject({
        entryFile: appTs,
        outDir: spawnOut,
        target: "browser",
        mode: "app",
        session: getSession(),
      });
      expect(builtSpawn.diagnostics).toEqual([]);

      const builtTrap = await buildProject({
        entryFile: trapTs,
        outDir: trapOut,
        target: "browser",
        mode: "app",
        session: getSession(),
      });
      expect(builtTrap.diagnostics).toEqual([]);

      let coiEnabled = true;
      let activeRoot = spawnOut;
      server = http.createServer((req, res) => {
        const reqPath = (req.url || "/").split("?")[0]!;
        if (coiEnabled) {
          res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
          res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
        }
        const safeName = reqPath === "/" ? "index.html" : basename(reqPath);
        const full = join(activeRoot, safeName);
        if (!existsSync(full)) {
          res.statusCode = 404;
          res.end("not found");
          return;
        }
        res.setHeader("Content-Type", MIME_BY_EXT[extname(full)] ?? "application/octet-stream");
        res.end(readFileSync(full));
      });
      await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
      const port = (server.address() as { port: number }).port;

      const req = createRequire(join(playwrightDir, "package.json"));
      const { chromium } = req("playwright") as {
        chromium: {
          launch: (opts: { headless: boolean; executablePath: string; args: string[] }) => Promise<typeof browser>;
        };
      };
      browser = await chromium.launch({
        headless: true,
        executablePath,
        args: ["--autoplay-policy=no-user-gesture-required"],
      });

      for (const coi of [true, false]) {
        coiEnabled = coi;
        activeRoot = spawnOut;
        const context = await browser!.newContext();
        try {
          const page = (await context.newPage()) as {
            addInitScript: (script: string) => Promise<void>;
            goto: (url: string) => Promise<void>;
            on: (ev: string, fn: (arg: unknown) => void) => void;
            waitForFunction: (fn: () => boolean, arg?: unknown, opts?: { timeout?: number }) => Promise<void>;
            evaluate: <T>(expr: string) => Promise<T>;
          };
          const pageErrors: string[] = [];
          const consoleErrors: string[] = [];
          page.on("pageerror", (e) => pageErrors.push(String(e)));
          page.on("console", (msg: unknown) => {
            const m = msg as { type?: () => string; text?: () => string };
            if (m.type?.() === "error") consoleErrors.push(m.text?.() ?? "");
          });

          await page.addInitScript(`(() => {
            window.__probeEvents = [];
            const bc = new BroadcastChannel("triad-5b-app-probe");
            bc.onmessage = (ev) => window.__probeEvents.push(ev.data);
          })();`);
          await page.goto(`http://127.0.0.1:${port}/index.html`);
          await page.waitForFunction(
            () => {
              const el = (globalThis as { document?: { getElementById(id: string): { textContent?: string } | null } })
                .document?.getElementById("app");
              return Boolean(el && typeof el.textContent === "string" && el.textContent.startsWith("ok:"));
            },
            undefined,
            { timeout: 15_000 },
          );
          await page.evaluate(`new Promise((r) => setTimeout(r, 40))`);

          const state = await page.evaluate<{
            coi: boolean;
            appText: string | null;
            mainCount: number;
            probeEvents: { kind: string; realm: string; tag: string }[];
          }>(`(() => {
            const el = document.getElementById("app");
            return {
              coi: Boolean(self.crossOriginIsolated),
              appText: el ? el.textContent : null,
              mainCount: globalThis.__triadMainCount || 0,
              probeEvents: window.__probeEvents || [],
            };
          })()`);

          expect(state.coi).toBe(coi);
          // sum_{k=1..4}(3*k) = 30; port ack 100 + 4 = 104
          expect(state.appText).toBe("ok:1:30:104");
          expect(state.mainCount).toBe(1);
          expect(state.probeEvents).toEqual([{ kind: "main-entered", realm: "window", tag: "spawn-app" }]);

          // Trigger pagehide to exercise boot.js best-effort app.stop()
          await page.evaluate(`(() => {
            window.dispatchEvent(new Event("pagehide"));
            return new Promise((r) => setTimeout(r, 30));
          })()`);
          expect(pageErrors).toEqual([]);
          expect(consoleErrors).toEqual([]);
        } finally {
          await context.close();
        }
      }

      // Verify boot.js error reporting on uncaught Trap in main()
      coiEnabled = false;
      activeRoot = trapOut;
      const errCtx = await browser!.newContext();
      try {
        const page = (await errCtx.newPage()) as {
          goto: (url: string) => Promise<void>;
          on: (ev: string, fn: (arg: unknown) => void) => void;
          waitForFunction: (fn: () => boolean, arg?: unknown, opts?: { timeout?: number }) => Promise<void>;
          evaluate: <T>(expr: string) => Promise<T>;
        };
        const pageErrors: string[] = [];
        const consoleErrors: string[] = [];
        page.on("pageerror", (e) => pageErrors.push(String(e)));
        page.on("console", (msg: unknown) => {
          const m = msg as { type?: () => string; text?: () => string };
          if (m.type?.() === "error") consoleErrors.push(m.text?.() ?? "");
        });
        await page.goto(`http://127.0.0.1:${port}/index.html`);
        await page.waitForFunction(
          () => {
            const el = (globalThis as { document?: { getElementById(id: string): { textContent?: string } | null } })
              .document?.getElementById("app");
            return Boolean(el && typeof el.textContent === "string" && el.textContent.includes("T006"));
          },
          undefined,
          { timeout: 10_000 },
        );
        const appText = await page.evaluate<string | null>(`document.getElementById("app")?.textContent ?? null`);
        expect(appText).toContain("T006: boot trap failed");
        expect(consoleErrors.some((t) => t.includes("T006: boot trap failed"))).toBe(true);
        expect(pageErrors).toEqual([]);
      } finally {
        await errCtx.close();
      }
    } finally {
      if (browser) await browser.close();
      if (server) server.close();
    }
  }, 60_000);

  test("Web AudioWorklet + detmath + Ring + @kw4r3n/triad-std/browser + @kw4r3n/triad-audio/web + OfflineAudioContext in BOTH COI and non-COI", async () => {
    const { playwrightDir, executablePath } = findPlaywrightAndChromium();
    const dir = makeTempDir("triad-5b-pw-audio-");
    let server: http.Server | undefined;
    let browser: {
      close(): Promise<void>;
      newContext(): Promise<{ newPage(): Promise<unknown>; close(): Promise<void> }>;
    } | undefined;

    try {
      // Minimal DOM-free bridge helper for OfflineAudioContext inside TriadScript under "types": []
      writeFileSync(
        join(dir, "offline_bridge.mjs"),
        `export function createOfflineAudioCtx(channels, frames, sampleRate) {
  return new OfflineAudioContext(channels, frames, sampleRate);
}
export async function renderOfflineAudioCtx(ctx) {
  const buf = await ctx.startRendering();
  return buf.getChannelData(0);
}
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "offline_bridge.d.mts"),
        `export function createOfflineAudioCtx(channels: number, frames: number, sampleRate: number): unknown;
export function renderOfflineAudioCtx(ctx: unknown): Promise<Float32Array>;
`,
        "utf8",
      );

      const appFile = join(dir, "audio_app.ts");
      writeFileSync(
        appFile,
        `import {
  OwnedStruct,
  Ring,
  f32,
  f64,
  panic,
  rtAudioKernel,
  usize,
  type Alloc,
  type HostCaps,
  type Mut,
  type RingRx,
  type RingTx,
  type Slice,
  type usize as Usize,
} from "@kw4r3n/triad-core";
import { createWebAudio } from "@kw4r3n/triad-audio/web";
import { createBrowserStd } from "@kw4r3n/triad-std/browser";
import { sin, tanh } from "@kw4r3n/triad-std/detmath";
import { createOfflineAudioCtx, renderOfflineAudioCtx } from "./offline_bridge.mjs";

type OscState = {
  phase: f64;
  phaseInc: f64;
  drive: f64;
  readonly cmdRx: RingRx<f32>;
};

type OscBundle = {
  readonly tx: RingTx<f32>;
  readonly state: OwnedStruct<OscState>;
};

export function makeOscBundle(alloc: Alloc, phaseInc: f64, drive: f64): OwnedStruct<OscBundle> {
  "use owned";
  const { tx, rx } = Ring.create<f32>(alloc, 8);
  const state = OwnedStruct.create<OscState>({
    phase: 0.0,
    phaseInc,
    drive,
    cmdRx: rx,
  });
  return OwnedStruct.create<OscBundle>({ tx, state });
}

function renderSynth(st: Mut<OwnedStruct<OscState>>, out: Mut<Slice<f32>>, frames: Usize): void {
  "use rt";
  while (true) {
    const nextDrive = st.cmdRx.pop();
    if (nextDrive === undefined) break;
    st.drive = f64(nextDrive);
  }
  for (let i: Usize = usize(0); i < out.length; i += usize(1)) {
    const s = tanh(sin(st.phase) * st.drive);
    out.set(i, f32(s));
    st.phase += st.phaseInc;
  }
  void frames;
}

export const synthKernel = rtAudioKernel(renderSynth);

export interface AppEvalResult {
  readonly hasAudioWorklet: boolean;
  readonly workletUrl: string;
  readonly httpStatus: number;
  readonly httpOk: boolean;
  readonly stdRandom: number;
  readonly sampleRate: number;
  readonly channels: number;
  readonly sampleCount: number;
  readonly nonZeroCount: number;
  readonly minSample: number;
  readonly maxSample: number;
  readonly sample0: number;
  readonly sample1: number;
  readonly sample64: number;
  readonly streamCloseIdempotentOk: boolean;
}

export async function main(host: HostCaps): Promise<number> {
  // Default boot.js entry remains valid & side-effect-safe when loaded directly
  const std = createBrowserStd(host);
  std.log.info("web-audio-app ready");
  return host.audioWorklet !== undefined ? 0 : 1;
}

export async function runAudioSession(host: HostCaps): Promise<AppEvalResult> {
  const std = createBrowserStd(host);
  const t0 = std.clock.nowMs();
  const rVal = std.random.nextF64();

  const httpRes = await std.http.fetch("/api/config");
  const httpStatus = httpRes.kind === "ok" ? httpRes.value.status : -1;
  const httpOk = httpRes.kind === "ok" && httpRes.value.text().includes("detmath");

  const offlineCtx = createOfflineAudioCtx(1, 256, 48000);
  const audio = createWebAudio(host, { context: offlineCtx });

  const { tx, state } = makeOscBundle(host.alloc, 0.15, 0.25);
  using _tx = tx;
  const openRes = await audio.openOutput({ sampleRate: 48000, channels: 1 }, synthKernel, state);
  if (openRes.kind !== "ok") {
    return panic("openOutput failed: " + openRes.error.code + " " + openRes.error.message);
  }
  const stream = openRes.value;
  const startRes = await stream.start();
  if (startRes.kind !== "ok") {
    return panic("start failed: " + startRes.error.message);
  }

  const pushed = _tx.push(f32(1.75));
  if (!pushed) {
    return panic("Ring push failed");
  }
  await std.clock.sleep(30);

  const samples = await renderOfflineAudioCtx(offlineCtx);
  await stream.close();
  // Calling close() again tests idempotency of closeWorkletNode / AudioStream.close()
  await stream.close();

  // Also open a second stream that remains open for app.stop() to clean up via closeWorkletEntry
  const offlineCtx2 = createOfflineAudioCtx(1, 128, 48000);
  const audio2 = createWebAudio(host, { context: offlineCtx2 });
  const { tx: tx2, state: state2 } = makeOscBundle(host.alloc, 0.1, 1.0);
  using _tx2 = tx2;
  const openRes2 = await audio2.openOutput({ sampleRate: 48000, channels: 1 }, synthKernel, state2);
  if (openRes2.kind !== "ok") {
    return panic("second openOutput failed: " + openRes2.error.message);
  }

  let minSample = 1e9;
  let maxSample = -1e9;
  let nonZeroCount = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i] ?? 0;
    if (v < minSample) minSample = v;
    if (v > maxSample) maxSample = v;
    if (Math.abs(v) > 1e-6) nonZeroCount += 1;
  }
  void t0;

  return {
    hasAudioWorklet: host.audioWorklet !== undefined,
    workletUrl: host.audioWorklet?.workletUrl ?? "",
    httpStatus,
    httpOk,
    stdRandom: rVal,
    sampleRate: stream.sampleRate,
    channels: stream.channels,
    sampleCount: samples.length,
    nonZeroCount,
    minSample,
    maxSample,
    sample0: samples[0] ?? 0,
    sample1: samples[1] ?? 0,
    sample64: samples[64] ?? 0,
    streamCloseIdempotentOk: true,
  };
}
`,
        "utf8",
      );

      const outDir = join(dir, "dist-audio");
      const built = await buildProject({
        entryFile: appFile,
        outDir,
        target: "browser",
        mode: "app",
        release: true,
        strict: true,
        session: getSession(),
      });
      expect(built.diagnostics).toEqual([]);
      expect(built.outputs.map((p) => basename(p)).sort()).toEqual([
        "app.js",
        "boot.js",
        "index.html",
        "module.wasm",
        "triad-worker.js",
        "triad-worklet.js",
      ]);

      let coiEnabled = true;
      server = http.createServer((req, res) => {
        const reqPath = (req.url || "/").split("?")[0]!;
        if (coiEnabled) {
          res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
          res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
        }
        if (reqPath === "/api/config") {
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(JSON.stringify({ engine: "detmath", gain: 1.75 }));
          return;
        }
        if (reqPath === "/harness.html") {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end('<!doctype html><html><body><main id="app"></main></body></html>');
          return;
        }
        const safeName = reqPath === "/" ? "index.html" : basename(reqPath);
        const full = join(outDir, safeName);
        if (!existsSync(full)) {
          res.statusCode = 404;
          res.end("not found");
          return;
        }
        res.setHeader("Content-Type", MIME_BY_EXT[extname(full)] ?? "application/octet-stream");
        res.end(readFileSync(full));
      });
      await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
      const port = (server.address() as { port: number }).port;

      const req = createRequire(join(playwrightDir, "package.json"));
      const { chromium } = req("playwright") as {
        chromium: {
          launch: (opts: { headless: boolean; executablePath: string; args: string[] }) => Promise<typeof browser>;
        };
      };
      browser = await chromium.launch({
        headless: true,
        executablePath,
        args: ["--autoplay-policy=no-user-gesture-required"],
      });

      const expectedSample1 = detmath.tanh(detmath.sin(0.15) * 1.75);
      const expectedSample64 = detmath.tanh(detmath.sin(0.15 * 64) * 1.75);

      for (const coi of [true, false]) {
        coiEnabled = coi;
        const context = await browser!.newContext();
        try {
          const page = (await context.newPage()) as {
            goto: (url: string) => Promise<void>;
            on: (ev: string, fn: (arg: unknown) => void) => void;
            evaluate: <T>(expr: string) => Promise<T>;
          };
          const pageErrors: string[] = [];
          const consoleErrors: string[] = [];
          page.on("pageerror", (e) => pageErrors.push(String(e)));
          page.on("console", (msg: unknown) => {
            const m = msg as { type?: () => string; text?: () => string };
            if (m.type?.() === "error") consoleErrors.push(m.text?.() ?? "");
          });

          await page.goto(`http://127.0.0.1:${port}/harness.html`);
          const res = await page.evaluate<{
            coi: boolean;
            sab: boolean;
            startResult: number;
            session: {
              hasAudioWorklet: boolean;
              workletUrl: string;
              httpStatus: number;
              httpOk: boolean;
              stdRandom: number;
              sampleRate: number;
              channels: number;
              sampleCount: number;
              nonZeroCount: number;
              minSample: number;
              maxSample: number;
              sample0: number;
              sample1: number;
              sample64: number;
              streamCloseIdempotentOk: boolean;
            };
            closePostsAfterClose: number;
            closePostsAfterStop: number;
            stopOk: boolean;
          }>(`(async () => {
            let closePosts = 0;
            const OrigAWN = window.AudioWorkletNode;
            window.AudioWorkletNode = class TrackedAWN extends OrigAWN {
              constructor(ctx, name, opts) {
                super(ctx, name, opts);
                const origPost = this.port.postMessage.bind(this.port);
                this.port.postMessage = (msg, transfer) => {
                  if (msg && typeof msg === "object" && msg.__triadWorkletClose) {
                    closePosts += 1;
                  }
                  return origPost(msg, transfer);
                };
              }
            };

            const { start } = await import("/app.js");
            const workletTraps = [];
            const { app, host, result } = await start({
              onWorkletTrap: (t) => { workletTraps.push(t.code); },
            });
            const session = await app.exports.runAudioSession(host);
            const closePostsAfterClose = closePosts;
            // Verify host.audioWorklet.closeWorkletNode(null) is safe & no-ops cleanly
            host.audioWorklet.closeWorkletNode(null);
            await app.stop();
            const closePostsAfterStop = closePosts;
            if (workletTraps.length > 0) {
              throw new Error("unexpected worklet traps: " + workletTraps.join(","));
            }
            return {
              coi: Boolean(self.crossOriginIsolated),
              sab: typeof SharedArrayBuffer !== "undefined",
              startResult: result,
              session,
              closePostsAfterClose,
              closePostsAfterStop,
              stopOk: true,
            };
          })()`);

          expect(res.coi).toBe(coi);
          if (coi) expect(res.sab).toBe(true);
          expect(res.startResult).toBe(0);
          expect(res.session.hasAudioWorklet).toBe(true);
          expect(res.session.workletUrl).toContain("triad-worklet.js");
          expect(res.session.httpStatus).toBe(200);
          expect(res.session.httpOk).toBe(true);
          expect(res.session.stdRandom).toBeGreaterThanOrEqual(0);
          expect(res.session.stdRandom).toBeLessThan(1);
          expect(res.session.sampleRate).toBe(48000);
          expect(res.session.channels).toBe(1);
          expect(res.session.sampleCount).toBe(256);
          expect(res.session.nonZeroCount).toBeGreaterThan(200);
          expect(res.session.minSample).toBeGreaterThanOrEqual(-1.0);
          expect(res.session.maxSample).toBeLessThanOrEqual(1.0);
          expect(res.session.maxSample - res.session.minSample).toBeGreaterThan(0.5);
          expect(res.session.sample0).toBe(0);
          expect(Math.abs(res.session.sample1 - expectedSample1)).toBeLessThan(1e-5);
          expect(Math.abs(res.session.sample64 - expectedSample64)).toBeLessThan(1e-5);
          expect(res.session.streamCloseIdempotentOk).toBe(true);
          // 1st stream closed twice via stream.close() -> 1 __triadWorkletClose; 2nd stream closed via app.stop() -> 2 total
          expect(res.closePostsAfterClose).toBe(1);
          expect(res.closePostsAfterStop).toBe(2);
          expect(res.stopOk).toBe(true);
          expect(pageErrors).toEqual([]);
          expect(consoleErrors).toEqual([]);
        } finally {
          await context.close();
        }
      }
    } finally {
      if (browser) await browser.close();
      if (server) server.close();
    }
  }, 60_000);

  test("polyfills Symbol.dispose and Symbol.asyncDispose in browser app and worklet bundles (WebKit/Safari compat)", async () => {
    const dir = makeTempDir("triad-5b-br-dispose-");
    linkWorkspaceTriadPackages(dir);
    writeStrictConfig(dir);

    const entry = join(dir, "dispose_app.ts");
    writeFileSync(
      entry,
      [
        `import { OwnedStruct, f32, rtAudioKernel, type HostCaps, type Mut, type Slice, type usize as Usize } from "@kw4r3n/triad-core";`,
        `type S = { v: f32 };`,
        `function render(st: Mut<OwnedStruct<S>>, out: Mut<Slice<f32>>, frames: Usize): void {`,
        `  "use rt";`,
        `  void st;`,
        `  void out;`,
        `  void frames;`,
        `}`,
        `export const k = rtAudioKernel(render);`,
        `export async function main(_host: HostCaps): Promise<number> {`,
        `  await using _guard = { [Symbol.asyncDispose]: async (): Promise<void> => {} };`,
        `  return 0;`,
        `}`,
        "",
      ].join("\n"),
      "utf8",
    );

    const outDir = join(dir, "out");
    const res = await buildBrowserLibrary({
      entryFile: entry,
      outDir,
      target: "browser",
      mode: "app",
      release: true,
      session: getSession(),
    });
    expect(res.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const appJs = readFileSync(join(outDir, "app.js"), "utf8");
    expect(appJs.startsWith('if(typeof Symbol.dispose!=="symbol")')).toBe(true);
    const workletJs = readFileSync(join(outDir, "triad-worklet.js"), "utf8");
    expect(workletJs.startsWith('if(typeof Symbol.dispose!=="symbol")')).toBe(true);

    // Verify the banner defines Symbol.dispose / Symbol.asyncDispose in a WebKit/Safari-like Symbol without them.
    const bannerOnly = appJs.split("\n", 1)[0]!;
    const FakeSymbol = Object.assign(
      (desc?: string) => Symbol(desc),
      { for: (k: string) => Symbol.for(k) },
    );
    const ctx = vm.createContext({ Symbol: FakeSymbol });
    vm.runInContext(bannerOnly, ctx);
    const shim = FakeSymbol as unknown as { dispose?: symbol; asyncDispose?: symbol };
    expect(shim.dispose).toBe(Symbol.for("Symbol.dispose"));
    expect(shim.asyncDispose).toBe(Symbol.for("Symbol.asyncDispose"));
  }, 30_000);
});
