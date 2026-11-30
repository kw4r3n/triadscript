import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import * as detmath from "@kw4r3n/triad-std/detmath";
import { resetSdlCacheForTest } from "@kw4r3n/triad-sdl";
import { checkFiles } from "../src/index.ts";
import { REPO_ROOT, parseNdjson, runCli, useSharedTsSession } from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-5b2-synth-pad-");
const TSC_BIN = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
const SYNTH_PAD_DIR = join(REPO_ROOT, "examples", "synth-pad");

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json; charset=utf-8",
};

let cachedHasSdl3: boolean | undefined;
function hasSdl3(): boolean {
  if (cachedHasSdl3 === undefined) {
    cachedHasSdl3 = spawnSync("pkg-config", ["--exists", "sdl3"], { stdio: "ignore" }).status === 0;
  }
  return cachedHasSdl3;
}

function makePrivateCache(parentDir: string, name = "sdl-cache"): string {
  const cacheDir = join(parentDir, name);
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  chmodSync(cacheDir, 0o700);
  return cacheDir;
}

function findPlaywrightAndChromium(): {
  readonly playwrightDir: string;
  readonly executablePath: string;
} {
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
    throw new Error("Playwright not found for Stage 5B2 synth-pad E2E test");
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

const INSPECT_CANVAS_FN = `function inspectTriadCanvas() {
  const canvas = document.getElementById("triad-canvas");
  if (!canvas) {
    return { hasCanvas: false, width: 0, height: 0, nonZeroRgbPixels: 0, uniqueColors: 0, allOpaque: false };
  }
  const ctx = canvas.getContext("2d");
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  let nonZeroRgbPixels = 0;
  let allOpaque = true;
  const colors = new Set();
  for (let i = 0; i < img.length; i += 4) {
    const r = img[i];
    const g = img[i + 1];
    const b = img[i + 2];
    if (r > 0 || g > 0 || b > 0) nonZeroRgbPixels += 1;
    if (img[i + 3] !== 255) allOpaque = false;
    colors.add((r << 16) | (g << 8) | b);
  }
  return {
    hasCanvas: true,
    width: canvas.width,
    height: canvas.height,
    nonZeroRgbPixels,
    uniqueColors: colors.size,
    allOpaque,
  };
}`;

afterEach(() => {
  resetSdlCacheForTest();
});

describe("Stage 5B2-4: examples/synth-pad cross-platform Display+Audio reference app & E2E", () => {
  test("passes tsc (types:[]), triad check, triad test --backend=both, and triad prove --strict", async () => {
    const tscRes = spawnSync(
      process.execPath,
      [TSC_BIN, "-p", join(SYNTH_PAD_DIR, "tsconfig.json"), "--noEmit"],
      { encoding: "utf8" },
    );
    expect(tscRes.status, `${tscRes.stdout}\n${tscRes.stderr}`).toBe(0);

    const dspEntry = join(SYNTH_PAD_DIR, "dsp.ts");
    const coreEntry = join(SYNTH_PAD_DIR, "core.ts");
    const desktopEntry = join(SYNTH_PAD_DIR, "desktop-main.ts");
    const webEntry = join(SYNTH_PAD_DIR, "web-main.ts");
    const testEntry = join(SYNTH_PAD_DIR, "test.ts");

    const checked = checkFiles([dspEntry, coreEntry, desktopEntry, webEntry, testEntry], {
      session: getSession(),
    });
    expect(checked.diagnostics).toEqual([]);

    const checkCli = await runCli([
      "check",
      dspEntry,
      coreEntry,
      desktopEntry,
      webEntry,
      testEntry,
      "--json",
    ]);
    expect(checkCli.code, `${checkCli.stderr}\n${checkCli.stdout}`).toBe(0);
    expect(
      parseNdjson<{ kind: string }>(checkCli.stdout).filter((m) => m.kind === "diagnostic"),
    ).toEqual([]);

    const proveCli = await runCli(["prove", "--strict", "--json", dspEntry]);
    expect(proveCli.code, `${proveCli.stderr}\n${proveCli.stdout}`).toBe(0);
    const proveMsgs = parseNdjson<{
      kind: string;
      proved?: number;
      failed?: number;
      unknown?: number;
      timeout?: number;
    }>(proveCli.stdout);
    const proveSummary = proveMsgs.find((m) => m.kind === "prove-summary");
    expect(proveSummary).toBeDefined();
    expect(proveSummary?.failed).toBe(0);
    expect(proveSummary?.unknown).toBe(0);
    expect(proveSummary?.timeout).toBe(0);
    // Exact in-range integer literal casts (`usize(0)`, `u8(255)`, etc.) fold in IR; ~57 real obligations remain.
    expect((proveSummary?.proved ?? 0) >= 50).toBe(true);

    const testCli = await runCli(["test", "--backend=both", "--json", testEntry]);
    expect(testCli.code, `${testCli.stderr}\n${testCli.stdout}`).toBe(0);
    const testMsgs = parseNdjson<{
      kind: string;
      name?: string;
      ok?: boolean;
      passed?: number;
      failed?: number;
    }>(testCli.stdout);
    const testRows = testMsgs.filter((m) => m.kind === "test");
    expect(testRows.length).toBeGreaterThanOrEqual(3);
    expect(testRows.every((r) => r.ok === true)).toBe(true);
    const testSummary = testMsgs.find((m) => m.kind === "summary");
    expect(testSummary).toEqual({ kind: "summary", passed: testRows.length, failed: 0 });
  }, 90_000);

  test.skipIf(!hasSdl3())(
    "builds desktop-main (--target=node --mode=app --release) and writes real non-zero Float32Array PCM under dummy video + disk audio, plus --backend=wasm ENOTSUP",
    async () => {
      const tmpRoot = makeTempDir("triad-5b2-sp-desk-");
      const outDirC = join(tmpRoot, "dist-c");
      const outDirWasm = join(tmpRoot, "dist-wasm");
      const sdlCache = makePrivateCache(tmpRoot, "sdl-cache");
      const diskOut = join(tmpRoot, "synth-pad-disk.raw");
      const desktopEntry = join(SYNTH_PAD_DIR, "desktop-main.ts");

      const buildCRes = await runCli([
        "build",
        desktopEntry,
        "--target=node",
        "--mode=app",
        "--release",
        "-o",
        outDirC,
        "--json",
      ]);
      expect(buildCRes.code, `${buildCRes.stderr}\n${buildCRes.stdout}`).toBe(0);
      const buildCMeta = JSON.parse(buildCRes.stdout.trim()) as {
        kind: string;
        backend: string;
        release?: boolean;
        provedEliminated?: number;
        outputs: string[];
      };
      expect(buildCMeta.kind).toBe("build");
      expect(buildCMeta.backend).toBe("c");
      expect(buildCMeta.release).toBe(true);
      expect((buildCMeta.provedEliminated ?? 0) > 0).toBe(true);

      const appCPath = join(outDirC, "app.js");
      expect(existsSync(appCPath)).toBe(true);

      const runC = spawnSync(process.execPath, [appCPath, "--frames=12"], {
        encoding: "utf8",
        env: {
          ...process.env,
          SDL_VIDEO_DRIVER: "dummy",
          SDL_VIDEODRIVER: "dummy",
          SDL_AUDIO_DRIVER: "disk",
          SDL_AUDIO_DISK_OUTPUT_FILE: diskOut,
          SDL_AUDIO_DISK_TIMESCALE: "0.05",
          TRIAD_SDL_CACHE_DIR: sdlCache,
        },
        timeout: 30_000,
      });
      expect(runC.status, `stdout=${runC.stdout}\nstderr=${runC.stderr}`).toBe(0);
      expect(runC.stdout).toContain("frames=12");

      expect(existsSync(diskOut)).toBe(true);
      const rawPcm = readFileSync(diskOut);
      expect(rawPcm.byteLength).toBeGreaterThan(1024);
      expect(rawPcm.byteLength % 4).toBe(0);
      const pcm = new Float32Array(
        rawPcm.buffer,
        rawPcm.byteOffset,
        rawPcm.byteLength / 4,
      );
      let nonZero = 0;
      let peak = 0;
      for (let i = 0; i < pcm.length; i += 1) {
        const v = pcm[i] ?? 0;
        expect(Number.isFinite(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(-1.0);
        expect(v).toBeLessThanOrEqual(1.0);
        const a = Math.abs(v);
        if (a > 1e-6) nonZero += 1;
        if (a > peak) peak = a;
      }
      expect(nonZero).toBeGreaterThan(256);
      expect(peak).toBeGreaterThan(0.2);

      // Node --backend=wasm cleanly hits ENOTSUP on @kw4r3n/triad-audio/sdl without crash or hang
      const buildWasmRes = await runCli([
        "build",
        desktopEntry,
        "--target=node",
        "--backend=wasm",
        "--mode=app",
        "-o",
        outDirWasm,
        "--json",
      ]);
      expect(buildWasmRes.code, `${buildWasmRes.stderr}\n${buildWasmRes.stdout}`).toBe(0);
      const appWasmPath = join(outDirWasm, "app.js");
      expect(existsSync(appWasmPath)).toBe(true);

      const runWasm = spawnSync(process.execPath, [appWasmPath, "--frames=12"], {
        encoding: "utf8",
        env: {
          ...process.env,
          SDL_VIDEO_DRIVER: "dummy",
          SDL_VIDEODRIVER: "dummy",
          SDL_AUDIO_DRIVER: "disk",
          SDL_AUDIO_DISK_OUTPUT_FILE: join(tmpRoot, "unused-wasm.raw"),
          TRIAD_SDL_CACHE_DIR: sdlCache,
        },
        timeout: 30_000,
      });
      expect(runWasm.status).toBe(1);
      expect(runWasm.stderr).toContain("ENOTSUP");
    },
    60_000,
  );

  test("builds web-main (--target=browser --mode=app --release) and runs Playwright Chromium E2E (Canvas 2D + Wasm AudioWorklet in COI & non-COI)", async () => {
    const { playwrightDir, executablePath } = findPlaywrightAndChromium();
    const tmpRoot = makeTempDir("triad-5b2-sp-web-");
    const outDir = join(tmpRoot, "dist-web");
    const webEntry = join(SYNTH_PAD_DIR, "web-main.ts");

    const buildRes = await runCli([
      "build",
      webEntry,
      "--target=browser",
      "--mode=app",
      "--release",
      "-o",
      outDir,
      "--json",
    ]);
    expect(buildRes.code, `${buildRes.stderr}\n${buildRes.stdout}`).toBe(0);
    const meta = JSON.parse(buildRes.stdout.trim()) as {
      kind: string;
      target: string;
      backend: string;
      release?: boolean;
      provedEliminated?: number;
      outputs: string[];
    };
    expect(meta.kind).toBe("build");
    expect(meta.target).toBe("browser");
    expect(meta.backend).toBe("wasm");
    expect(meta.release).toBe(true);
    expect((meta.provedEliminated ?? 0) > 0).toBe(true);
    expect(meta.outputs.map((p) => basename(p)).sort()).toEqual([
      "app.js",
      "boot.js",
      "index.html",
      "module.wasm",
      "triad-worker.js",
      "triad-worklet.js",
    ]);

    for (const jsFile of ["app.js", "boot.js", "triad-worker.js", "triad-worklet.js"]) {
      const content = readFileSync(join(outDir, jsFile), "utf8");
      expect(content, jsFile).not.toMatch(/["']node:/);
      expect(content, jsFile).not.toContain("/home/");
    }

    let coiEnabled = true;
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || "/").split("?")[0]!;
      if (coiEnabled) {
        res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
        res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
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
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;

    const req = createRequire(join(playwrightDir, "package.json"));
    const { chromium } = req("playwright") as {
      chromium: {
        launch: (opts: { headless: boolean; executablePath: string; args: string[] }) => Promise<{
          close(): Promise<void>;
          newContext(): Promise<{
            newPage(): Promise<{
              goto: (url: string) => Promise<void>;
              on: (ev: string, fn: (arg: unknown) => void) => void;
              evaluate: <T>(expr: string) => Promise<T>;
            }>;
            close(): Promise<void>;
          }>;
        }>;
      };
    };

    const browser = await chromium.launch({
      headless: true,
      executablePath,
      args: ["--autoplay-policy=no-user-gesture-required"],
    });

    const expectedSample1 = detmath.tanh(detmath.sin((2 * Math.PI * 440) / 48000) * 0.35);

    try {
      for (const coi of [true, false]) {
        coiEnabled = coi;

        // 1. --mode=app index.html boot creates #triad-canvas and renders non-empty visible Canvas 2D pixels
        const bootCtx = await browser.newContext();
        try {
          const page = await bootCtx.newPage();
          const pageErrors: string[] = [];
          const consoleErrors: string[] = [];
          const consoleInfos: string[] = [];
          page.on("pageerror", (e) => pageErrors.push(String(e)));
          page.on("console", (msg) => {
            const m = msg as { type?: () => string; text?: () => string };
            if (m.type?.() === "error") consoleErrors.push(m.text?.() ?? "");
            if (m.type?.() === "info") consoleInfos.push(m.text?.() ?? "");
          });

          await page.goto(`http://127.0.0.1:${port}/index.html`);
          const deadline = Date.now() + 10_000;
          while (Date.now() < deadline) {
            if (consoleInfos.some((line) => line.includes("synth-pad: rendered 4 frames"))) {
              break;
            }
            await new Promise((r) => setTimeout(r, 25));
          }

          const bootState = await page.evaluate<{
            coi: boolean;
            hasCanvas: boolean;
            width: number;
            height: number;
            nonZeroRgbPixels: number;
            uniqueColors: number;
            allOpaque: boolean;
          }>(`(() => {
            ${INSPECT_CANVAS_FN}
            return {
              coi: Boolean(self.crossOriginIsolated),
              ...inspectTriadCanvas(),
            };
          })()`);

          expect(bootState.coi).toBe(coi);
          expect(bootState.hasCanvas).toBe(true);
          expect(bootState.width).toBe(320);
          expect(bootState.height).toBe(240);
          expect(bootState.nonZeroRgbPixels).toBeGreaterThan(5000);
          expect(bootState.uniqueColors).toBeGreaterThan(20);
          expect(bootState.allOpaque).toBe(true);
          expect(consoleInfos.some((line) => line.includes("synth-pad: rendered 4 frames"))).toBe(true);

          await page.evaluate(`(() => {
            window.dispatchEvent(new Event("pagehide"));
            return new Promise((r) => setTimeout(r, 40));
          })()`);
          expect(pageErrors).toEqual([]);
          expect(consoleErrors).toEqual([]);
        } finally {
          await bootCtx.close();
        }

        // 2. startSynthPad(host, { audio: { context: offlineCtx }, pad: { maxFrames: 4 } }) produces BOTH Canvas 2D pixels AND non-zero Wasm AudioWorklet PCM
        const offlineCtx = await browser.newContext();
        try {
          const page = await offlineCtx.newPage();
          const pageErrors: string[] = [];
          const consoleErrors: string[] = [];
          page.on("pageerror", (e) => pageErrors.push(String(e)));
          page.on("console", (msg) => {
            const m = msg as { type?: () => string; text?: () => string };
            if (m.type?.() === "error") consoleErrors.push(m.text?.() ?? "");
          });

          await page.goto(`http://127.0.0.1:${port}/harness.html`);
          const evalRes = await page.evaluate<{
            coi: boolean;
            resKind: string;
            summary: {
              framesRendered: number;
              finalFreqHz: number;
              waveform: string;
              muted: boolean;
              sampleRate: number;
            };
            canvasWidth: number;
            canvasHeight: number;
            nonZeroRgbPixels: number;
            uniqueColors: number;
            pcmLength: number;
            nonZeroPcm: number;
            peakPcm: number;
            allFiniteBounded: boolean;
            sample0: number;
            sample1: number;
          }>(`(async () => {
            const { load } = await import("/app.js");
            const traps = [];
            const app = await load({
              onWorkletTrap: (t) => traps.push(t),
            });
            const offlineCtx = new OfflineAudioContext(1, 2048, 48000);
            const res = await app.exports.startSynthPad(app.createHostCaps(), {
              audio: { context: offlineCtx },
              pad: { maxFrames: 4 },
            });
            if (res.kind !== "ok") {
              throw new Error("startSynthPad failed: " + JSON.stringify(res));
            }
            ${INSPECT_CANVAS_FN}
            const canvasInfo = inspectTriadCanvas();
            if (!canvasInfo.hasCanvas) {
              throw new Error("missing #triad-canvas");
            }

            const rendered = await offlineCtx.startRendering();
            const pcm = rendered.getChannelData(0);
            let nonZeroPcm = 0;
            let peakPcm = 0;
            let allFiniteBounded = true;
            for (let i = 0; i < pcm.length; i += 1) {
              const v = pcm[i];
              if (!Number.isFinite(v) || v < -1.0 || v > 1.0) allFiniteBounded = false;
              const a = Math.abs(v);
              if (a > 1e-6) nonZeroPcm += 1;
              if (a > peakPcm) peakPcm = a;
            }

            await app.stop();
            if (traps.length > 0) {
              throw new Error("worklet traps: " + JSON.stringify(traps));
            }

            return {
              coi: Boolean(self.crossOriginIsolated),
              resKind: res.kind,
              summary: res.value,
              canvasWidth: canvasInfo.width,
              canvasHeight: canvasInfo.height,
              nonZeroRgbPixels: canvasInfo.nonZeroRgbPixels,
              uniqueColors: canvasInfo.uniqueColors,
              pcmLength: pcm.length,
              nonZeroPcm,
              peakPcm,
              allFiniteBounded,
              sample0: pcm[0],
              sample1: pcm[1],
            };
          })()`);

          expect(evalRes.coi).toBe(coi);
          expect(evalRes.resKind).toBe("ok");
          expect(evalRes.summary).toEqual({
            framesRendered: 4,
            finalFreqHz: 440,
            waveform: "sine",
            muted: false,
            sampleRate: 48000,
          });
          expect(evalRes.canvasWidth).toBe(320);
          expect(evalRes.canvasHeight).toBe(240);
          expect(evalRes.nonZeroRgbPixels).toBeGreaterThan(5000);
          expect(evalRes.uniqueColors).toBeGreaterThan(20);
          expect(evalRes.pcmLength).toBe(2048);
          expect(evalRes.allFiniteBounded).toBe(true);
          expect(evalRes.nonZeroPcm).toBeGreaterThan(1500);
          expect(evalRes.peakPcm).toBeGreaterThan(0.3);
          expect(evalRes.peakPcm).toBeLessThan(0.4);
          expect(evalRes.sample0).toBe(0);
          expect(Math.abs(evalRes.sample1 - expectedSample1)).toBeLessThan(1e-5);
          expect(pageErrors).toEqual([]);
          expect(consoleErrors).toEqual([]);
        } finally {
          await offlineCtx.close();
        }
      }
    } finally {
      await browser.close();
      server.close();
    }
  }, 90_000);
});
