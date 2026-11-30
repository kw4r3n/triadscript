import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { main as cliMain } from "../src/cli.ts";
import { buildProject } from "../src/index.ts";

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
    throw new Error("Playwright not found for Stage 3E Browser E2E test");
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

function writeFakeExtPkg(projDir: string): void {
  const pkgDir = join(projDir, "node_modules", "fake-ext-pkg");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name: "fake-ext-pkg", version: "1.0.0", type: "module", main: "./index.mjs", types: "./index.d.ts" }),
    "utf8",
  );
  writeFileSync(
    join(pkgDir, "index.mjs"),
    `export function extTag(n) { return "EXT:" + String(n); }\n`,
    "utf8",
  );
  writeFileSync(
    join(pkgDir, "index.d.ts"),
    `export function extTag(n: number): string;\n`,
    "utf8",
  );
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".wasm": "application/wasm",
};

describe("Stage 3E: triad build --target=node|browser (--mode=lib) + Playwright AudioWorklet E2E", () => {
  test("1. CLI triad build --target=node (--backend=c and --backend=wasm): external npm stays external, @kw4r3n/triad-core bundled, load() + Worker + rtAudioKernel + stop()", async () => {
    const projDir = mkdtempSync(join(tmpdir(), "triad-3e-node-"));
    try {
      writeFakeExtPkg(projDir);
      writeFileSync(
        join(projDir, "dsp.ts"),
        `import {
  OwnedStruct,
  Ring,
  f32,
  i32,
  usize,
  type Alloc,
  type Mut,
  type RingPair,
  type RingRx,
  type RingTx,
  type Slice,
} from "@kw4r3n/triad-core";

export type SynthState = { gain: f32; readonly rx: RingRx<f32> };
export type SynthBundle = { readonly tx: RingTx<f32>; readonly st: OwnedStruct<SynthState> };

export function addStrict(a: i32, b: i32): i32 {
  "use owned";
  return a + b;
}

export function makeI32Ring(alloc: Alloc, cap: usize): RingPair<i32> {
  "use owned";
  return Ring.create<i32>(alloc, cap);
}

export function makeSynthBundle(alloc: Alloc): OwnedStruct<SynthBundle> {
  "use owned";
  const { tx, rx } = Ring.create<f32>(alloc, 8);
  const st = OwnedStruct.create<SynthState>({ gain: f32(0.25), rx });
  return OwnedStruct.create<SynthBundle>({ tx, st });
}

export function renderSynth(st: Mut<OwnedStruct<SynthState>>, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  while (true) {
    const v = st.rx.pop();
    if (v === undefined) break;
    st.gain = v;
  }
  for (let i: usize = 0; i < frames; i += 1) {
    out.set(i, st.gain);
  }
}
`,
        "utf8",
      );

      const entry = join(projDir, "entry.ts");
      writeFileSync(
        entry,
        `import {
  f32,
  i32,
  rtAudioKernel,
  usize,
  type Alloc,
  type Port,
  type RingRx,
  type Spawn,
} from "@kw4r3n/triad-core";
import { extTag } from "fake-ext-pkg";
import { addStrict, makeI32Ring, makeSynthBundle, renderSynth } from "./dsp.ts";

export const synthKernel = rtAudioKernel(renderSynth);

async function sumRingWorker(port: Port<i32, i32>, rx: RingRx<i32>, count: i32): Promise<void> {
  using r = rx;
  let total: i32 = 0;
  let got = 0;
  while (got < count) {
    const v = r.pop();
    if (v === undefined) {
      await Promise.resolve();
      continue;
    }
    total = i32(total + v);
    got++;
  }
  port.send(total);
}

export async function runDemo(alloc: Alloc, spawn: Spawn): Promise<{
  readonly tag: string;
  readonly workerSum: number;
  readonly sample: number;
}> {
  const sum = addStrict(i32(19), i32(23));
  const { tx, rx } = makeI32Ring(alloc, usize(8));
  using _tx = tx;
  using p = spawn.isolate(sumRingWorker, rx, i32(4));
  _tx.push(i32(10));
  _tx.push(i32(20));
  _tx.push(i32(30));
  _tx.push(i32(40));
  const workerSum = (await p.recv()) ?? -1;

  const { tx: aTx, st } = makeSynthBundle(alloc);
  using _aTx = aTx;
  using box = synthKernel.init(st);
  _aTx.push(f32(0.625));
  const buf = new Float32Array(4);
  box.render(buf, usize(4));

  return { tag: extTag(sum), workerSum, sample: buf[0] ?? -1 };
}
`,
        "utf8",
      );

      for (const backend of ["c", "wasm"] as const) {
        const outDir = join(projDir, `dist-node-${backend}`);
        let stdout = "";
        let stderr = "";
        const code = await cliMain(
          ["build", entry, "--target=node", `--backend=${backend}`, "--mode=lib", "-o", outDir, "--json"],
          (s) => { stdout += s; },
          (s) => { stderr += s; },
        );
        expect(code, `stderr=${stderr}\nstdout=${stdout}`).toBe(0);
        const parsed = JSON.parse(stdout.trim()) as { kind: string; target: string; backend: string; outputs: string[] };
        expect(parsed.kind).toBe("build");
        expect(parsed.target).toBe("node");
        expect(parsed.backend).toBe(backend);
        expect(existsSync(join(outDir, "app.js"))).toBe(true);
        expect(existsSync(join(outDir, "triad-worker.js"))).toBe(true);
        expect(existsSync(join(outDir, backend === "c" ? "native.node" : "module.wasm"))).toBe(true);

        // Verify Decision 12: external npm package stays external; @kw4r3n/triad-core is bundled!
        const appJs = readFileSync(join(outDir, "app.js"), "utf8");
        expect(appJs).toContain('"fake-ext-pkg"');
        expect(appJs).not.toContain('"@kw4r3n/triad-core"');

        // Execute built Node ESM library via load() -> exports / createHostCaps / stop!
        const mod = (await import(pathToFileURL(join(outDir, "app.js")).href)) as {
          load: () => Promise<{
            exports: { runDemo: (alloc: unknown, spawn: unknown) => Promise<{ tag: string; workerSum: number; sample: number }> };
            createHostCaps: () => { alloc: unknown; spawn: unknown; ffi?: unknown };
            stop: () => Promise<void>;
          }>;
        };
        const loaded = await mod.load();
        const caps = loaded.createHostCaps();
        if (backend === "c") expect(caps.ffi).toBeDefined();
        else expect(caps.ffi).toBeUndefined();
        const out = await loaded.exports.runDemo(caps.alloc, caps.spawn);
        await loaded.stop();
        expect(out).toEqual({ tag: "EXT:42", workerSum: 100, sample: 0.625 });
      }
    } finally {
      rmSync(projDir, { recursive: true, force: true });
    }
  }, 60_000);

  test("2. Browser build cleanliness (zero node:*, zero host paths, external npm bundled), E4009 on C FFI / --backend=c, and CLI usage checks", async () => {
    const projDir = mkdtempSync(join(tmpdir(), "triad-3e-browser-clean-"));
    try {
      writeFakeExtPkg(projDir);
      const entry = join(projDir, "app.ts");
      writeFileSync(
        entry,
        `import { f32, i32, requires, rtAudioKernel, type Mut, type Slice, type usize } from "@kw4r3n/triad-core";
import { extTag } from "fake-ext-pkg";

export function checkedAdd(a: i32, b: i32): i32 {
  "use owned";
  requires(a >= 0);
  return a + b;
}

function renderSilence(_g: f32, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  for (let i: usize = 0; i < frames; i += 1) {
    out.set(i, f32(0));
  }
}

export const silenceKernel = rtAudioKernel(renderSilence);

export function label(n: i32): string {
  return extTag(checkedAdd(n, i32(1)));
}
`,
        "utf8",
      );

      const outDir = join(projDir, "dist-browser");
      const res = await buildProject({
        entryFile: entry,
        outDir,
        target: "browser",
        backend: "wasm",
        mode: "lib",
      });
      expect(res.diagnostics).toEqual([]);
      expect(res.outputs.map((p) => basename(p)).sort()).toEqual([
        "app.js",
        "module.wasm",
        "triad-worker.js",
        "triad-worklet.js",
      ]);

      // External npm package bundled; ZERO node:* and ZERO host absolute paths in ALL outputs (including module.wasm!)
      for (const fname of ["app.js", "triad-worker.js", "triad-worklet.js"]) {
        const text = readFileSync(join(outDir, fname), "utf8");
        expect(text).not.toMatch(/["']node:/);
        expect(text).not.toContain(projDir);
        expect(text).not.toContain(outDir);
        expect(text).not.toContain("/home/");
      }
      const appText = readFileSync(join(outDir, "app.js"), "utf8");
      expect(appText).toContain("EXT:");
      expect(appText).not.toContain('"fake-ext-pkg"');
      const wasmBytes = readFileSync(join(outDir, "module.wasm"));
      expect(wasmBytes.includes(Buffer.from(projDir))).toBe(false);
      expect(wasmBytes.includes(Buffer.from("/home/"))).toBe(false);

      // E4009: --target=browser --backend=c
      let out1 = "";
      const code1 = await cliMain(
        ["build", entry, "--target=browser", "--backend=c", "-o", join(projDir, "bad1"), "--json"],
        (s) => { out1 += s; },
        () => {},
      );
      expect(code1).toBe(1);
      expect(out1).toContain('"E4009"');

      // E4009: C-only unsafe function in --target=browser
      const unsafeEntry = join(projDir, "unsafe_app.ts");
      writeFileSync(
        unsafeEntry,
        `import { type i32 } from "@kw4r3n/triad-core";
export function badUnsafe(x: i32): i32 {
  "use owned";
  "use unsafe";
  return x;
}
`,
        "utf8",
      );
      let out2 = "";
      const code2 = await cliMain(
        ["build", unsafeEntry, "--target=browser", "-o", join(projDir, "bad2"), "--json"],
        (s) => { out2 += s; },
        () => {},
      );
      expect(code2).toBe(1);
      expect(out2).toContain('"E4009"');

      // Exit 2 on missing --target or unsupported --mode; Browser --mode=app without main returns exit 1 with E2014
      expect(await cliMain(["build", entry], () => {}, () => {})).toBe(2);
      let outMissingMain = "";
      expect(
        await cliMain(
          ["build", entry, "--target=browser", "--mode=app", "-o", join(projDir, "bad-app"), "--json"],
          (s) => { outMissingMain += s; },
          () => {},
        ),
      ).toBe(1);
      expect(outMissingMain).toContain('"E2014"');
      expect(await cliMain(["build", entry, "--target=node", "--mode=invalid"], () => {}, () => {})).toBe(2);
    } finally {
      rmSync(projDir, { recursive: true, force: true });
    }
  }, 30_000);

  test("3. Real Playwright Chromium Browser E2E: COI (SharedArrayBuffer) AND non-COI (credit MessagePort) Web Worker + AudioWorklet + trap silence", async () => {
    const { playwrightDir, executablePath } = findPlaywrightAndChromium();
    const projDir = mkdtempSync(join(tmpdir(), "triad-3e-pw-e2e-"));
    let server: http.Server | undefined;
    let browser: { close(): Promise<void>; newContext(): Promise<{ newPage(): Promise<unknown>; close(): Promise<void> }> } | undefined;
    try {
      writeFileSync(
        join(projDir, "yield.mjs"),
        `export function yieldTurn() { return new Promise((r) => setTimeout(r, 0)); }\n`,
        "utf8",
      );
      writeFileSync(
        join(projDir, "yield.d.mts"),
        `export function yieldTurn(): Promise<void>;\n`,
        "utf8",
      );

      const entry = join(projDir, "browser_audio_app.ts");
      writeFileSync(
        entry,
        `import {
  OwnedStruct,
  Ring,
  f32,
  i32,
  rtAudioKernel,
  usize,
  type Alloc,
  type Mut,
  type Port,
  type RingPair,
  type RingRx,
  type RingTx,
  type Slice,
  type Spawn,
} from "@kw4r3n/triad-core";
import { yieldTurn } from "./yield.mjs";

type SynthState = {
  level: f32;
  readonly cmdRx: RingRx<f32>;
};

type SynthBundle = {
  readonly tx: RingTx<f32>;
  readonly state: OwnedStruct<SynthState>;
};

export function makeF32Ring(alloc: Alloc, cap: usize): RingPair<f32> {
  "use owned";
  return Ring.create<f32>(alloc, cap);
}

export function makeSynthBundle(alloc: Alloc, initLevel: f32): OwnedStruct<SynthBundle> {
  "use owned";
  const { tx, rx } = Ring.create<f32>(alloc, 8);
  const state = OwnedStruct.create<SynthState>({ level: initLevel, cmdRx: rx });
  return OwnedStruct.create<SynthBundle>({ tx, state });
}

function renderSynth(st: Mut<OwnedStruct<SynthState>>, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  while (true) {
    const cmd = st.cmdRx.pop();
    if (cmd === undefined) break;
    st.level = cmd;
  }
  const total = out.length;
  for (let i: usize = 0; i < total; i += 1) {
    out.set(i, st.level);
  }
  void frames;
}

function renderBoom(level: f32, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  if (frames > 0) out.set(0, level);
  out.set(out.length + 4, f32(1.0));
}

export const synthKernel = rtAudioKernel(renderSynth);
export const boomKernel = rtAudioKernel(renderBoom);

async function doubleWorker(
  port: Port<i32, i32>,
  rx: RingRx<f32>,
  tx: RingTx<f32>,
  count: i32,
): Promise<void> {
  using r = rx;
  using w = tx;
  let processed: i32 = 0;
  while (processed < count) {
    const v = r.pop();
    if (v === undefined) {
      await yieldTurn();
      continue;
    }
    while (!w.push(f32(v * 2.0))) {
      await yieldTurn();
    }
    processed = i32(processed + 1);
  }
  port.send(processed);
}

export async function runWorkerRingStress(alloc: Alloc, spawn: Spawn, count: i32): Promise<number> {
  const { tx: inTx, rx: inRx } = makeF32Ring(alloc, usize(8));
  const { tx: outTx, rx: outRx } = makeF32Ring(alloc, usize(8));
  using _inTx = inTx;
  using _outRx = outRx;
  using p = spawn.isolate(doubleWorker, inRx, outTx, count);

  let sent = 0;
  let got = 0;
  let sum = 0;
  while (got < count) {
    while (sent < count && _inTx.push(f32(sent + 1))) {
      sent++;
    }
    let poppedAny = false;
    while (got < count) {
      const v = _outRx.pop();
      if (v === undefined) break;
      sum += v;
      got++;
      poppedAny = true;
    }
    if (!poppedAny && got < count) {
      await yieldTurn();
    }
  }
  const done = await p.recv();
  if (done !== count) return -1;
  return sum;
}

export async function runSynthWithHost(
  alloc: Alloc,
  initLevel: f32,
  attachAndRender: (state: OwnedStruct<SynthState>, tx: Mut<RingTx<f32>>) => Promise<number>,
): Promise<number> {
  const { tx, state } = makeSynthBundle(alloc, initLevel);
  using _tx = tx;
  return await attachAndRender(state, _tx);
}
`,
        "utf8",
      );

      const outDir = join(projDir, "dist-browser");
      const built = await buildProject({
        entryFile: entry,
        outDir,
        target: "browser",
        backend: "wasm",
        mode: "lib",
      });
      expect(built.diagnostics).toEqual([]);

      let coiEnabled = true;
      server = http.createServer((req, res) => {
        const reqPath = (req.url || "/").split("?")[0]!;
        if (coiEnabled) {
          res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
          res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
        }
        if (reqPath === "/") {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end("<!doctype html><html><body>triad-3e-e2e</body></html>");
          return;
        }
        const safeName = basename(reqPath);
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

      const runBrowserPass = async (coi: boolean) => {
        coiEnabled = coi;
        const context = await browser!.newContext();
        try {
          const page = (await context.newPage()) as {
            goto: (url: string) => Promise<void>;
            on: (ev: string, fn: (arg: unknown) => void) => void;
            evaluate: <T>(expr: string) => Promise<T>;
          };
          const errors: string[] = [];
          page.on("pageerror", (e) => errors.push(String(e)));
          await page.goto(`http://127.0.0.1:${port}/`);
          const result = await page.evaluate<{
            coi: boolean;
            sab: boolean;
            workerSum: number;
            synthSample: number;
            boomAllSilent: boolean;
            workletTraps: string[];
            stopTrapCode: string | null;
          }>(`(async () => {
            const { load } = await import("/app.js");
            const workletTraps = [];
            const app = await load({
              onWorkletTrap: (t) => { workletTraps.push(t.code); },
            });
            const caps = app.createHostCaps();

            // 1. Web Worker SPSC Ring<f32> stress (cap=8, count=40 -> 5x wrap + backpressure)
            const workerSum = await app.exports.runWorkerRingStress(caps.alloc, caps.spawn, 40);

            // 2. AudioWorkletProcessor rendering stereo DSP controlled via live Ring<f32>!
            const synthSample = await app.exports.runSynthWithHost(
              caps.alloc,
              0.125,
              async (state, tx) => {
                const ctx = new OfflineAudioContext(2, 256, 48000);
                const node = await app.createWorkletNode(ctx, app.exports.synthKernel, state, {
                  numberOfInputs: 0,
                  numberOfOutputs: 1,
                  outputChannelCount: [2],
                });
                node.connect(ctx.destination);
                const pushed = tx.push(0.5);
                if (!pushed) return -999;
                await new Promise((r) => setTimeout(r, 30));
                const audioBuf = await ctx.startRendering();
                const chL = audioBuf.getChannelData(0);
                const chR = audioBuf.getChannelData(1);
                const allMatch =
                  chL.length === 256 &&
                  chR.length === 256 &&
                  chL[0] === 0.5 &&
                  chL[255] === 0.5 &&
                  chR[0] === 0.5 &&
                  chR[255] === 0.5;
                return allMatch ? 0.5 : (chL[0] ?? -1);
              },
            );

            // 3. AudioWorklet trap -> must silence output buffer AND notify main thread with T002!
            const boomCtx = new OfflineAudioContext(1, 256, 48000);
            const boomNode = await app.createWorkletNode(boomCtx, app.exports.boomKernel, 0.9, {
              numberOfInputs: 0,
              numberOfOutputs: 1,
              outputChannelCount: [1],
            });
            boomNode.connect(boomCtx.destination);
            const boomBuf = await boomCtx.startRendering();
            const boomCh = boomBuf.getChannelData(0);
            const boomAllSilent = Array.from(boomCh).every((v) => v === 0);
            await new Promise((r) => setTimeout(r, 30));

            let stopTrapCode = null;
            try {
              await app.stop();
            } catch (e) {
              stopTrapCode = (e && e.code) ? e.code : String(e);
            }

            return {
              coi: self.crossOriginIsolated,
              sab: typeof SharedArrayBuffer !== "undefined",
              workerSum,
              synthSample,
              boomAllSilent,
              workletTraps,
              stopTrapCode,
            };
          })()`);
          expect(errors).toEqual([]);
          return result;
        } finally {
          await context.close();
        }
      };

      // Pass A: COI mode (SharedArrayBuffer active across Main, Web Worker, and AudioWorklet!)
      const coiRes = await runBrowserPass(true);
      expect(coiRes.coi).toBe(true);
      expect(coiRes.sab).toBe(true);
      // sum_{k=1..40} (2*k) = 2 * 40 * 41 / 2 = 1640
      expect(coiRes.workerSum).toBe(1640);
      expect(coiRes.synthSample).toBe(0.5);
      expect(coiRes.boomAllSilent).toBe(true);
      expect(coiRes.workletTraps).toEqual(["T002"]);
      expect(coiRes.stopTrapCode).toBe("T002");

      // Pass B: Non-COI mode (NO COOP/COEP headers -> credit-based MessagePort fallback across Worker & AudioWorklet!)
      const nonCoiRes = await runBrowserPass(false);
      expect(nonCoiRes.coi).toBe(false);
      expect(nonCoiRes.workerSum).toBe(1640);
      expect(nonCoiRes.synthSample).toBe(0.5);
      expect(nonCoiRes.boomAllSilent).toBe(true);
      expect(nonCoiRes.workletTraps).toEqual(["T002"]);
      expect(nonCoiRes.stopTrapCode).toBe("T002");
    } finally {
      if (browser) await browser.close();
      if (server) server.close();
      rmSync(projDir, { recursive: true, force: true });
    }
  }, 60_000);

  test("4. Real Playwright Chromium fault-injection E2E: __triadWorkletInitError, worklet/worker postMessage failure cleanup & token reclamation, and clean recovery", async () => {
    const { playwrightDir, executablePath } = findPlaywrightAndChromium();
    const projDir = mkdtempSync(join(tmpdir(), "triad-3e-pw-fault-"));
    let server: http.Server | undefined;
    let browser: { close(): Promise<void>; newContext(): Promise<{ newPage(): Promise<unknown>; close(): Promise<void> }> } | undefined;
    try {
      writeFileSync(
        join(projDir, "yield.mjs"),
        `export function yieldTurn() { return new Promise((r) => setTimeout(r, 0)); }\n`,
        "utf8",
      );
      writeFileSync(
        join(projDir, "yield.d.mts"),
        `export function yieldTurn(): Promise<void>;\n`,
        "utf8",
      );

      const entry = join(projDir, "fault_app.ts");
      writeFileSync(
        entry,
        `import {
  OwnedStruct,
  Ring,
  f32,
  i32,
  rtAudioKernel,
  usize,
  type Alloc,
  type Mut,
  type Port,
  type RingPair,
  type RingRx,
  type RingTx,
  type Slice,
  type Spawn,
} from "@kw4r3n/triad-core";
import { yieldTurn } from "./yield.mjs";

type SynthState = {
  level: f32;
  readonly cmdRx: RingRx<f32>;
};

type SynthBundle = {
  readonly tx: RingTx<f32>;
  readonly state: OwnedStruct<SynthState>;
};

export function makeI32Ring(alloc: Alloc, cap: usize): RingPair<i32> {
  "use owned";
  return Ring.create<i32>(alloc, cap);
}

export function makeSynthBundle(alloc: Alloc, initLevel: f32): OwnedStruct<SynthBundle> {
  "use owned";
  const { tx, rx } = Ring.create<f32>(alloc, 8);
  const state = OwnedStruct.create<SynthState>({ level: initLevel, cmdRx: rx });
  return OwnedStruct.create<SynthBundle>({ tx, state });
}

function renderSynth(st: Mut<OwnedStruct<SynthState>>, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  while (true) {
    const cmd = st.cmdRx.pop();
    if (cmd === undefined) break;
    st.level = cmd;
  }
  const total = out.length;
  for (let i: usize = 0; i < total; i += 1) {
    out.set(i, st.level);
  }
  void frames;
}

export const synthKernel = rtAudioKernel(renderSynth);

async function doubleOnceWorker(port: Port<i32, i32>, rx: RingRx<i32>): Promise<void> {
  using r = rx;
  while (true) {
    const v = r.pop();
    if (v !== undefined) {
      port.send(i32(v * 2));
      return;
    }
    await yieldTurn();
  }
}

export async function runRingDouble(alloc: Alloc, spawn: Spawn, val: i32): Promise<number> {
  const { tx, rx } = makeI32Ring(alloc, usize(4));
  using _tx = tx;
  using p = spawn.isolate(doubleOnceWorker, rx);
  _tx.push(val);
  return (await p.recv()) ?? -1;
}

export async function withSynthState(
  alloc: Alloc,
  initLevel: f32,
  fn: (state: OwnedStruct<SynthState>, tx: Mut<RingTx<f32>>) => Promise<number>,
): Promise<number> {
  const { tx, state } = makeSynthBundle(alloc, initLevel);
  using _tx = tx;
  return await fn(state, _tx);
}

export async function withI32Ring(
  alloc: Alloc,
  fn: (rx: RingRx<i32>, tx: Mut<RingTx<i32>>) => Promise<number>,
): Promise<number> {
  const { tx, rx } = makeI32Ring(alloc, usize(4));
  using _tx = tx;
  return await fn(rx, _tx);
}
`,
        "utf8",
      );

      const outDir = join(projDir, "dist-browser");
      const built = await buildProject({
        entryFile: entry,
        outDir,
        target: "browser",
        backend: "wasm",
        mode: "lib",
      });
      expect(built.diagnostics).toEqual([]);

      let coiEnabled = false;
      server = http.createServer((req, res) => {
        const reqPath = (req.url || "/").split("?")[0]!;
        if (coiEnabled) {
          res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
          res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
        }
        if (reqPath === "/") {
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.end("<!doctype html><html><body>triad-3e-fault</body></html>");
          return;
        }
        const safeName = basename(reqPath);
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

      const runFaultPass = async (coi: boolean) => {
        coiEnabled = coi;
        const context = await browser!.newContext();
        try {
          const page = (await context.newPage()) as {
            goto: (url: string) => Promise<void>;
            on: (ev: string, fn: (arg: unknown) => void) => void;
            evaluate: <T>(expr: string) => Promise<T>;
          };
          const errors: string[] = [];
          page.on("pageerror", (e) => errors.push(String(e)));
          await page.goto(`http://127.0.0.1:${port}/`);
          const res = await page.evaluate<{
            coi: boolean;
            unknownKernelCode: string | null;
            unknownKernelListenerCleaned: boolean;
            unknownKernelPortClosed: boolean;
            unknownKernelClosePostsAfterStop: number;
            unknownKernelSabRef: number | null;
            badStateCode: string | null;
            badStateListenerCleaned: boolean;
            badStateClosePostsAfterStop: number;
            badCompositeCode: string | null;
            badCompositeListenerCleaned: boolean;
            badCompositeSabRef: number | null;
            workletCtorFailErr: string | null;
            workletCtorFailSabRef: number | null;
            workletCtorFailPortsClosed: boolean;
            workletPostFailMsg: string | null;
            workletPostFailListenerCleaned: boolean;
            workletPostFailClosePostsBeforeStop: number;
            workletPostFailClosePostsAfterStop: number;
            workletPostFailSabRef: number | null;
            workletPostFailPortsClosed: boolean;
            nullKernelErrName: string | null;
            nullKernelNodesConstructed: number;
            nullKernelStateStillAlive: boolean;
            nullKernelSabRef: number | null;
            workerPostFailMsg: string | null;
            workerTerminatedOnFail: boolean;
            workerPostFailSabRef: number | null;
            workerPostFailPortsClosed: boolean;
            stopDuringInitRejected: boolean;
            stopDuringInitListenerCleaned: boolean;
            stopDuringInitPortClosed: boolean;
            stopDuringInitSabRef: number | null;
            afterStopRejected: boolean;
            afterStopNodesConstructed: number;
            afterStopStateStillAlive: boolean;
            readyNodeListenerDetachedOnStop: boolean;
            recoveredWorkerVal: number;
            recoveredSynthSample: number;
            stop1Ok: boolean;
            reloadedWorkerVal: number;
            stop2Ok: boolean;
          }>(`(async () => {
            const sabRecords = [];
            if (typeof window.SharedArrayBuffer === "function") {
              const OrigSAB = window.SharedArrayBuffer;
              window.SharedArrayBuffer = new Proxy(OrigSAB, {
                construct(target, args, newTarget) {
                  const sab = Reflect.construct(target, args, newTarget);
                  sabRecords.push(sab);
                  return sab;
                },
              });
            }
            const lastSabRef = () => {
              if (!self.crossOriginIsolated || sabRecords.length === 0) return null;
              return Atomics.load(new Int32Array(sabRecords[sabRecords.length - 1], 0, 40), 32);
            };
            const waitSabRefZero = async (sab, timeoutMs = 1500) => {
              if (!self.crossOriginIsolated || !sab) return null;
              const ctrl = new Int32Array(sab, 0, 40);
              const deadline = Date.now() + timeoutMs;
              while (Atomics.load(ctrl, 32) !== 0 && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 15));
              }
              return Atomics.load(ctrl, 32);
            };

            const mcRecords = [];
            const OrigMC = window.MessageChannel;
            window.MessageChannel = new Proxy(OrigMC, {
              construct(target, args, newTarget) {
                const mc = Reflect.construct(target, args, newTarget);
                const rec = { p1Closed: false, p2Closed: false };
                mcRecords.push(rec);
                const origC1 = mc.port1.close.bind(mc.port1);
                const origC2 = mc.port2.close.bind(mc.port2);
                mc.port1.close = () => { rec.p1Closed = true; return origC1(); };
                mc.port2.close = () => { rec.p2Closed = true; return origC2(); };
                return mc;
              },
            });

            const awnRecords = [];
            let throwOnNextWorkletPost = false;
            let onNextWorkletInitPosted = null;
            const OrigAWN = window.AudioWorkletNode;
            window.AudioWorkletNode = class TrackedAWN extends OrigAWN {
              constructor(ctx, name, opts) {
                super(ctx, name, opts);
                const rec = { added: [], removed: [], closePosts: 0, portClosed: false };
                awnRecords.push(rec);
                const origAdd = this.port.addEventListener.bind(this.port);
                const origRem = this.port.removeEventListener.bind(this.port);
                const origPost = this.port.postMessage.bind(this.port);
                const origClose = this.port.close.bind(this.port);
                this.port.addEventListener = (type, fn, ...rest) => {
                  if (type === "message") rec.added.push(fn);
                  return origAdd(type, fn, ...rest);
                };
                this.port.removeEventListener = (type, fn, ...rest) => {
                  if (type === "message") rec.removed.push(fn);
                  return origRem(type, fn, ...rest);
                };
                this.port.postMessage = (msg, transfer) => {
                  if (msg && typeof msg === "object" && msg.__triadWorkletClose) {
                    rec.closePosts++;
                  }
                  if (throwOnNextWorkletPost && msg && typeof msg === "object" && msg.__triadWorkletInit) {
                    throwOnNextWorkletPost = false;
                    throw new Error("injected worklet postMessage failure");
                  }
                  const res = origPost(msg, transfer);
                  if (onNextWorkletInitPosted && msg && typeof msg === "object" && msg.__triadWorkletInit) {
                    const cb = onNextWorkletInitPosted;
                    onNextWorkletInitPosted = null;
                    queueMicrotask(cb);
                  }
                  return res;
                };
                this.port.close = () => {
                  rec.portClosed = true;
                  return origClose();
                };
              }
            };

            const workerRecords = [];
            let throwOnNextWorkerPost = false;
            const OrigWorker = window.Worker;
            window.Worker = class TrackedWorker extends OrigWorker {
              constructor(url, opts) {
                super(url, opts);
                const rec = { terminated: false };
                workerRecords.push(rec);
                const origPost = this.postMessage.bind(this);
                const origTerm = this.terminate.bind(this);
                this.postMessage = (msg, transfer) => {
                  if (throwOnNextWorkerPost && msg && typeof msg === "object" && msg.__triadInit) {
                    throwOnNextWorkerPost = false;
                    throw new Error("injected worker postMessage failure");
                  }
                  return origPost(msg, transfer);
                };
                this.terminate = () => {
                  rec.terminated = true;
                  return origTerm();
                };
              }
            };

            const { load } = await import("/app.js");
            const app = await load();
            const caps = app.createHostCaps();

            // 1. __triadWorkletInitError via unknown kernel ID (with real RingRx inside OwnedStruct!)
            let unknownKernelCode = null;
            await app.exports.withSynthState(caps.alloc, 0.25, async (state) => {
              const ctx = new OfflineAudioContext(1, 128, 48000);
              try {
                await app.createWorkletNode(ctx, { id: "nonexistent_kernel" }, state, {
                  numberOfInputs: 0,
                  numberOfOutputs: 1,
                  outputChannelCount: [1],
                });
              } catch (e) {
                unknownKernelCode = e && e.code ? e.code : String(e);
              }
              return 0;
            });
            const recUnknown = awnRecords[0];
            const unknownKernelSabRef = lastSabRef();

            // 2. __triadWorkletInitError via mismatched primitive state type (number instead of OwnedStruct<SynthState>)
            let badStateCode = null;
            {
              const ctx = new OfflineAudioContext(1, 128, 48000);
              try {
                await app.createWorkletNode(ctx, app.exports.synthKernel, 123, {
                  numberOfInputs: 0,
                  numberOfOutputs: 1,
                  outputChannelCount: [1],
                });
              } catch (e) {
                badStateCode = e && e.code ? e.code : String(e);
              }
            }
            const recBadState = awnRecords[1];

            // 2b. __triadWorkletInitError via mismatched composite object containing a real RingRx (worklet must recursively dispose nested unpacked handle!)
            let badCompositeCode = null;
            await app.exports.withI32Ring(caps.alloc, async (rx) => {
              const ctx = new OfflineAudioContext(1, 128, 48000);
              try {
                await app.createWorkletNode(ctx, app.exports.synthKernel, { nested: rx }, {
                  numberOfInputs: 0,
                  numberOfOutputs: 1,
                  outputChannelCount: [1],
                });
              } catch (e) {
                badCompositeCode = e && e.code ? e.code : String(e);
              }
              return 0;
            });
            const recBadComposite = awnRecords[2];
            const badCompositeSabRef = lastSabRef();

            // 3a. Real AudioWorkletNode constructor throw AFTER packTransferMessage (invalid outputChannelCount: [0]) -> must reclaim packedState tokens!
            let workletCtorFailErr = null;
            const mcBeforeCtor = mcRecords.length;
            await app.exports.withSynthState(caps.alloc, 0.25, async (state) => {
              const ctx = new OfflineAudioContext(1, 128, 48000);
              try {
                await app.createWorkletNode(ctx, app.exports.synthKernel, state, {
                  numberOfInputs: 0,
                  numberOfOutputs: 1,
                  outputChannelCount: [0],
                });
              } catch (e) {
                workletCtorFailErr = e instanceof Error ? e.name : String(e);
              }
              return 0;
            });
            const workletCtorFailSabRef = lastSabRef();
            const workletCtorFailPortsClosed = mcRecords.slice(mcBeforeCtor).every((r) => r.p1Closed && r.p2Closed);

            // 3b. Synchronous postMessage throw inside createWorkletNode (must clean listener, close worklet, reclaim tokens)
            let workletPostFailMsg = null;
            const mcBeforeWorkletPost = mcRecords.length;
            const awnBeforePostFail = awnRecords.length;
            await app.exports.withSynthState(caps.alloc, 0.25, async (state) => {
              const ctx = new OfflineAudioContext(1, 128, 48000);
              throwOnNextWorkletPost = true;
              try {
                await app.createWorkletNode(ctx, app.exports.synthKernel, state, {
                  numberOfInputs: 0,
                  numberOfOutputs: 1,
                  outputChannelCount: [1],
                });
              } catch (e) {
                workletPostFailMsg = e instanceof Error ? e.message : String(e);
              }
              return 0;
            });
            const recPostFail = awnRecords[awnBeforePostFail];
            const workletPostFailClosePostsBeforeStop = recPostFail.closePosts;
            const workletPostFailSabRef = lastSabRef();
            const workletPostFailPortsClosed = mcRecords.slice(mcBeforeWorkletPost).every((r) => r.p1Closed && r.p2Closed);

            // 4. Synchronous kernel === null validation BEFORE packTransferMessage (zero nodes constructed, state remains alive & disposable!)
            let nullKernelErrName = null;
            let nullKernelStateStillAlive = false;
            const beforeNullCount = awnRecords.length;
            await app.exports.withSynthState(caps.alloc, 0.25, async (state) => {
              const ctx = new OfflineAudioContext(1, 128, 48000);
              try {
                await app.createWorkletNode(ctx, null, state, {
                  numberOfInputs: 0,
                  numberOfOutputs: 1,
                  outputChannelCount: [1],
                });
              } catch (e) {
                nullKernelErrName = e instanceof Error ? e.name : String(e);
              }
              nullKernelStateStillAlive = state.level === 0.25;
              state.dispose();
              return 0;
            });
            const nullKernelNodesConstructed = awnRecords.length - beforeNullCount;
            const nullKernelSabRef = lastSabRef();

            // 5. Synchronous worker.postMessage failure inside spawn.isolate (must terminate worker, close mc ports, & reclaim RingRx token)
            let workerPostFailMsg = null;
            const mcBeforeWorkerPost = mcRecords.length;
            throwOnNextWorkerPost = true;
            try {
              await app.exports.runRingDouble(caps.alloc, caps.spawn, 21);
            } catch (e) {
              workerPostFailMsg = e instanceof Error ? e.message : String(e);
            }
            const workerTerminatedOnFail = Boolean(workerRecords[0] && workerRecords[0].terminated);
            const workerPostFailSabRef = lastSabRef();
            const workerPostFailPortsClosed =
              mcRecords.length > mcBeforeWorkerPost &&
              mcRecords.slice(mcBeforeWorkerPost).every((r) => r.p1Closed && r.p2Closed);

            // 6. Concurrent app.stop() WHILE createWorkletNode is mid-handshake (after __triadWorkletInit posted, before __triadWorkletReady) + createWorkletNode AFTER stop()
            const appRace = await load();
            const capsRace = appRace.createHostCaps();
            let stopDuringInitRejected = false;
            let recStopRace = null;
            let raceSab = null;
            await appRace.exports.withSynthState(capsRace.alloc, 0.5, async (state) => {
              if (self.crossOriginIsolated && sabRecords.length > 0) {
                raceSab = sabRecords[sabRecords.length - 1];
              }
              const ctx = new OfflineAudioContext(1, 128, 48000);
              const awnBeforeRace = awnRecords.length;
              let stopP = null;
              onNextWorkletInitPosted = () => {
                stopP = appRace.stop();
              };
              const initP = appRace.createWorkletNode(ctx, appRace.exports.synthKernel, state, {
                numberOfInputs: 0,
                numberOfOutputs: 1,
                outputChannelCount: [1],
              });
              try {
                await initP;
              } catch (e) {
                stopDuringInitRejected = e instanceof Error && /stopped/i.test(e.message);
              }
              if (stopP) await stopP;
              recStopRace = awnRecords[awnBeforeRace] ?? null;
              return 0;
            });
            const stopDuringInitSabRef = await waitSabRefZero(raceSab);

            // Calling createWorkletNode after stop() must reject without constructing a node or consuming state
            let afterStopRejected = false;
            let afterStopStateStillAlive = false;
            const awnBeforeAfterStop = awnRecords.length;
            await appRace.exports.withSynthState(capsRace.alloc, 0.75, async (state) => {
              const ctx = new OfflineAudioContext(1, 128, 48000);
              try {
                await appRace.createWorkletNode(ctx, appRace.exports.synthKernel, state, {
                  numberOfInputs: 0,
                  numberOfOutputs: 1,
                  outputChannelCount: [1],
                });
              } catch (e) {
                afterStopRejected = e instanceof Error && /stopped/i.test(e.message);
              }
              afterStopStateStillAlive = state.level === 0.75;
              state.dispose();
              return 0;
            });
            const afterStopNodesConstructed = awnRecords.length - awnBeforeAfterStop;

            // 7. Subsequent normal Worker + AudioWorklet + stop() (detaches ready node listener!) + fresh load()/stop() must all work cleanly!
            const recoveredWorkerVal = await app.exports.runRingDouble(caps.alloc, caps.spawn, 21);
            const awnBeforeReady = awnRecords.length;
            const recoveredSynthSample = await app.exports.withSynthState(caps.alloc, 0.125, async (state, tx) => {
              const ctx = new OfflineAudioContext(1, 128, 48000);
              const node = await app.createWorkletNode(ctx, app.exports.synthKernel, state, {
                numberOfInputs: 0,
                numberOfOutputs: 1,
                outputChannelCount: [1],
              });
              node.connect(ctx.destination);
              tx.push(0.5);
              await new Promise((r) => setTimeout(r, 30));
              const audioBuf = await ctx.startRendering();
              const ch = audioBuf.getChannelData(0);
              return ch[0] === 0.5 && ch[127] === 0.5 ? 0.5 : (ch[0] ?? -1);
            });
            const recReadyNode = awnRecords[awnBeforeReady];

            let stop1Ok = false;
            await app.stop();
            stop1Ok = true;

            const app2 = await load();
            const caps2 = app2.createHostCaps();
            const reloadedWorkerVal = await app2.exports.runRingDouble(caps2.alloc, caps2.spawn, 30);
            let stop2Ok = false;
            await app2.stop();
            stop2Ok = true;

            return {
              coi: Boolean(self.crossOriginIsolated),
              unknownKernelCode,
              unknownKernelListenerCleaned:
                recUnknown.added.length === 1 &&
                recUnknown.removed.length === 1 &&
                recUnknown.added[0] === recUnknown.removed[0],
              unknownKernelPortClosed: recUnknown.portClosed,
              unknownKernelClosePostsAfterStop: recUnknown.closePosts,
              unknownKernelSabRef,
              badStateCode,
              badStateListenerCleaned:
                recBadState.added.length === 1 &&
                recBadState.removed.length === 1 &&
                recBadState.added[0] === recBadState.removed[0],
              badStateClosePostsAfterStop: recBadState.closePosts,
              badCompositeCode,
              badCompositeListenerCleaned:
                recBadComposite.added.length === 1 &&
                recBadComposite.removed.length === 1 &&
                recBadComposite.added[0] === recBadComposite.removed[0],
              badCompositeSabRef,
              workletCtorFailErr,
              workletCtorFailSabRef,
              workletCtorFailPortsClosed,
              workletPostFailMsg,
              workletPostFailListenerCleaned:
                recPostFail.added.length === 1 &&
                recPostFail.removed.length === 1 &&
                recPostFail.added[0] === recPostFail.removed[0],
              workletPostFailClosePostsBeforeStop,
              workletPostFailClosePostsAfterStop: recPostFail.closePosts,
              workletPostFailSabRef,
              workletPostFailPortsClosed,
              nullKernelErrName,
              nullKernelNodesConstructed,
              nullKernelStateStillAlive,
              nullKernelSabRef,
              workerPostFailMsg,
              workerTerminatedOnFail,
              workerPostFailSabRef,
              workerPostFailPortsClosed,
              stopDuringInitRejected,
              stopDuringInitListenerCleaned: Boolean(
                recStopRace &&
                recStopRace.added.length === 1 &&
                recStopRace.removed.length === 1 &&
                recStopRace.added[0] === recStopRace.removed[0],
              ),
              stopDuringInitPortClosed: Boolean(recStopRace && recStopRace.portClosed),
              stopDuringInitSabRef,
              afterStopRejected,
              afterStopNodesConstructed,
              afterStopStateStillAlive,
              readyNodeListenerDetachedOnStop:
                recReadyNode.added.length === 1 &&
                recReadyNode.removed.length === 1 &&
                recReadyNode.added[0] === recReadyNode.removed[0] &&
                recReadyNode.portClosed,
              recoveredWorkerVal,
              recoveredSynthSample,
              stop1Ok,
              reloadedWorkerVal,
              stop2Ok,
            };
          })()`);
          expect(errors).toEqual([]);
          return res;
        } finally {
          await context.close();
        }
      };

      for (const coi of [false, true]) {
        const res = await runFaultPass(coi);
        expect(res.coi).toBe(coi);

        expect(res.unknownKernelCode).toBe("T006");
        expect(res.unknownKernelListenerCleaned).toBe(true);
        expect(res.unknownKernelPortClosed).toBe(true);
        expect(res.unknownKernelClosePostsAfterStop).toBe(0);
        if (coi) expect(res.unknownKernelSabRef).toBe(0);

        expect(res.badStateCode).toBe("T003");
        expect(res.badStateListenerCleaned).toBe(true);
        expect(res.badStateClosePostsAfterStop).toBe(0);

        expect(res.badCompositeCode).toBe("T003");
        expect(res.badCompositeListenerCleaned).toBe(true);
        if (coi) expect(res.badCompositeSabRef).toBe(0);

        expect(res.workletCtorFailErr).toBeTruthy();
        if (coi) expect(res.workletCtorFailSabRef).toBe(0);
        else expect(res.workletCtorFailPortsClosed).toBe(true);

        expect(res.workletPostFailMsg).toBe("injected worklet postMessage failure");
        expect(res.workletPostFailListenerCleaned).toBe(true);
        expect(res.workletPostFailClosePostsBeforeStop).toBe(1);
        expect(res.workletPostFailClosePostsAfterStop).toBe(1);
        if (coi) expect(res.workletPostFailSabRef).toBe(0);
        else expect(res.workletPostFailPortsClosed).toBe(true);

        expect(res.nullKernelErrName).toBe("TypeError");
        expect(res.nullKernelNodesConstructed).toBe(0);
        expect(res.nullKernelStateStillAlive).toBe(true);
        if (coi) expect(res.nullKernelSabRef).toBe(0);

        expect(res.workerPostFailMsg).toBe("injected worker postMessage failure");
        expect(res.workerTerminatedOnFail).toBe(true);
        if (coi) expect(res.workerPostFailSabRef).toBe(0);
        else expect(res.workerPostFailPortsClosed).toBe(true);

        expect(res.stopDuringInitRejected).toBe(true);
        expect(res.stopDuringInitListenerCleaned).toBe(true);
        expect(res.stopDuringInitPortClosed).toBe(true);
        if (coi) expect(res.stopDuringInitSabRef).toBe(0);

        expect(res.afterStopRejected).toBe(true);
        expect(res.afterStopNodesConstructed).toBe(0);
        expect(res.afterStopStateStillAlive).toBe(true);

        expect(res.readyNodeListenerDetachedOnStop).toBe(true);
        expect(res.recoveredWorkerVal).toBe(42);
        expect(res.recoveredSynthSample).toBe(0.5);
        expect(res.stop1Ok).toBe(true);
        expect(res.reloadedWorkerVal).toBe(60);
        expect(res.stop2Ok).toBe(true);
      }
    } finally {
      if (browser) await browser.close();
      if (server) server.close();
      rmSync(projDir, { recursive: true, force: true });
    }
  }, 60_000);
});
