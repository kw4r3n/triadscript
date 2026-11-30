import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, test } from "vitest";
import * as detmath from "@kw4r3n/triad-std/detmath";
import { checkFiles } from "../src/index.ts";
import { REPO_ROOT, parseNdjson, runCli, useSharedTsSession } from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-5b-websynth-");
const TSC_BIN = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
const WEB_SYNTH_DIR = join(REPO_ROOT, "examples", "web-synth");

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
    throw new Error("Playwright not found for Stage 5B web-synth E2E test");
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

async function startBuiltServer(
  serverAppPath: string,
  staticDir: string,
  extraArgs: readonly string[] = [],
): Promise<{
  readonly child: ChildProcess;
  readonly url: string;
  readonly stderrText: () => string;
}> {
  const child = spawn(
    process.execPath,
    [serverAppPath, "--dir", staticDir, "--port", "0", ...extraArgs],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stdout = "";
  let stderr = "";
  const url = await new Promise<string>((resolveUrl, rejectUrl) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectUrl(
        new Error(
          `Timed out waiting for web-synth server READY line.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ),
      );
    }, 15_000);

    const finishErr = (msg: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectUrl(new Error(msg));
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      const m = /^READY (http:\/\/[^\s\r\n]+)/m.exec(stdout);
      if (m?.[1] && !settled) {
        settled = true;
        clearTimeout(timer);
        resolveUrl(m[1]);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (err) => {
      finishErr(`web-synth server spawn failed: ${err.message}`);
    });
    child.once("exit", (code, sig) => {
      finishErr(
        `web-synth server exited early (code=${String(code)}, signal=${String(sig)})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
      );
    });
  });

  return {
    child,
    url,
    stderrText: () => stderr,
  };
}

async function stopServerProcess(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolveExit) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(killTimer);
      resolveExit();
    };
    child.once("exit", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
      return;
    }
    const killTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore if already exited
      }
      finish();
    }, 3_000);
  });
}

describe("Stage 5B-1d: examples/web-synth reference app & Playwright Chromium E2E", () => {
  test("examples/web-synth passes tsc (types:[]), triad check, and triad test --backend=both", async () => {
    const tscRes = spawnSync(
      process.execPath,
      [TSC_BIN, "-p", join(WEB_SYNTH_DIR, "tsconfig.json"), "--noEmit"],
      { encoding: "utf8" },
    );
    expect(tscRes.status, `${tscRes.stdout}\n${tscRes.stderr}`).toBe(0);

    const serverEntry = join(WEB_SYNTH_DIR, "server.ts");
    const webEntry = join(WEB_SYNTH_DIR, "web-main.ts");
    const testEntry = join(WEB_SYNTH_DIR, "test.ts");

    const checked = checkFiles([serverEntry, webEntry, testEntry], { session: getSession() });
    expect(checked.diagnostics).toEqual([]);

    const checkCli = await runCli(["check", serverEntry, webEntry, testEntry, "--json"]);
    expect(checkCli.code, `${checkCli.stderr}\n${checkCli.stdout}`).toBe(0);
    expect(parseNdjson<{ kind: string }>(checkCli.stdout).filter((m) => m.kind === "diagnostic")).toEqual([]);

    const testCli = await runCli(["test", "--backend=both", "--json", testEntry]);
    expect(testCli.code, `${testCli.stderr}\n${testCli.stdout}`).toBe(0);
    const msgs = parseNdjson<{ kind: string; name?: string; ok?: boolean; passed?: number; failed?: number }>(
      testCli.stdout,
    );
    const testRows = msgs.filter((m) => m.kind === "test");
    expect(testRows.length).toBeGreaterThanOrEqual(3);
    expect(testRows.every((r) => r.ok === true)).toBe(true);
    const summary = msgs.find((m) => m.kind === "summary");
    expect(summary).toEqual({ kind: "summary", passed: testRows.length, failed: 0 });
  }, 60_000);

  test("builds browser & node apps (--release), serves via Node server, and runs Playwright Chromium E2E (COI & non-COI)", async () => {
    const { playwrightDir, executablePath } = findPlaywrightAndChromium();
    const tmpRoot = makeTempDir("triad-5b-ws-e2e-");
    const tmpBrowserDir = join(tmpRoot, "browser-dist");
    const tmpServerDir = join(tmpRoot, "server-dist");

    const buildBrowserRes = await runCli([
      "build",
      join(WEB_SYNTH_DIR, "web-main.ts"),
      "--target=browser",
      "--mode=app",
      "--release",
      "-o",
      tmpBrowserDir,
      "--json",
    ]);
    expect(buildBrowserRes.code, `${buildBrowserRes.stderr}\n${buildBrowserRes.stdout}`).toBe(0);
    const browserMeta = JSON.parse(buildBrowserRes.stdout.trim()) as {
      kind: string;
      outputs: string[];
      release?: boolean;
      provedEliminated?: number;
    };
    expect(browserMeta.kind).toBe("build");
    expect(browserMeta.release).toBe(true);
    expect((browserMeta.provedEliminated ?? 0) > 0).toBe(true);
    expect(browserMeta.outputs.map((p) => basename(p)).sort()).toEqual([
      "app.js",
      "boot.js",
      "index.html",
      "module.wasm",
      "triad-worker.js",
      "triad-worklet.js",
    ]);

    for (const jsFile of ["app.js", "boot.js", "triad-worker.js", "triad-worklet.js"]) {
      const content = readFileSync(join(tmpBrowserDir, jsFile), "utf8");
      expect(content, jsFile).not.toMatch(/["']node:/);
      expect(content, jsFile).not.toContain("/home/");
    }

    const buildServerRes = await runCli([
      "build",
      join(WEB_SYNTH_DIR, "server.ts"),
      "--target=node",
      "--mode=app",
      "--release",
      "-o",
      tmpServerDir,
      "--json",
    ]);
    expect(buildServerRes.code, `${buildServerRes.stderr}\n${buildServerRes.stdout}`).toBe(0);
    const serverMeta = JSON.parse(buildServerRes.stdout.trim()) as {
      kind: string;
      outputs: string[];
      release?: boolean;
    };
    expect(serverMeta.kind).toBe("build");
    expect(serverMeta.release).toBe(true);
    expect(serverMeta.outputs.map((p) => basename(p)).sort()).toEqual(["app.js", "triad-worker.js"]);

    const serverAppPath = join(tmpServerDir, "app.js");
    const req = createRequire(join(playwrightDir, "package.json"));
    const { chromium } = req("playwright") as {
      chromium: {
        launch: (opts: { headless: boolean; executablePath: string; args: string[] }) => Promise<{
          close(): Promise<void>;
          newContext(): Promise<{
            newPage(): Promise<{
              addInitScript: (script: string) => Promise<void>;
              goto: (url: string) => Promise<void>;
              on: (ev: string, fn: (arg: unknown) => void) => void;
              waitForFunction: (fn: () => boolean, arg?: unknown, opts?: { timeout?: number }) => Promise<void>;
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

    try {
      for (const serverFlags of [[], ["--no-coi"]] as const) {
        const expectCoi = serverFlags.length === 0;
        let serverProc: ChildProcess | undefined;
        try {
          const started = await startBuiltServer(serverAppPath, tmpBrowserDir, serverFlags);
          serverProc = started.child;
          const baseUrl = started.url;

          // Verify traversal rejection on live Node HTTP server
          const travResp = await fetch(`${baseUrl}/../package.json`);
          expect([403, 404]).toContain(travResp.status);

          // 1. Load <url>/index.html: verify static HTTP delivery, /api/preset fetch, boot.js + app.js execution, zero errors/Traps
          const bootCtx = await browser.newContext();
          try {
            const page = await bootCtx.newPage();
            const pageErrors: string[] = [];
            const consoleErrors: string[] = [];
            const consoleInfos: string[] = [];
            const responses = new Map<string, number>();

            page.on("pageerror", (e) => pageErrors.push(String(e)));
            page.on("console", (msg) => {
              const m = msg as { type?: () => string; text?: () => string };
              if (m.type?.() === "error") consoleErrors.push(m.text?.() ?? "");
              if (m.type?.() === "info") consoleInfos.push(m.text?.() ?? "");
            });
            page.on("response", (resp) => {
              const r = resp as { url?: () => string; status?: () => number };
              const u = r.url?.();
              const st = r.status?.();
              if (u && typeof st === "number") {
                const pathOnly = new URL(u).pathname;
                responses.set(pathOnly, st);
              }
            });

            await page.goto(`${baseUrl}/index.html`);
            // Wait until boot.js -> main(host) finishes fetching /api/preset and starting AudioWorklet + Worker
            const deadline = Date.now() + 10_000;
            while (Date.now() < deadline) {
              if (
                responses.has("/api/preset") &&
                responses.has("/triad-worker.js") &&
                consoleInfos.some((m) => m.includes("web-synth: started"))
              ) {
                break;
              }
              await new Promise((r) => setTimeout(r, 25));
            }
            await page.evaluate(`new Promise((r) => setTimeout(r, 50))`);

            const bootState = await page.evaluate<{
              coi: boolean;
              appText: string;
            }>(`(() => ({
              coi: Boolean(self.crossOriginIsolated),
              appText: document.getElementById("app")?.textContent ?? "",
            }))()`);

            expect(bootState.coi).toBe(expectCoi);
            expect(bootState.appText).toBe("");
            expect(responses.get("/index.html")).toBe(200);
            expect(responses.get("/boot.js")).toBe(200);
            expect(responses.get("/app.js")).toBe(200);
            expect(responses.get("/module.wasm")).toBe(200);
            expect(responses.get("/triad-worker.js")).toBe(200);
            expect(responses.get("/api/preset")).toBe(200);
            expect(consoleInfos.some((m) => m.includes("web-synth: started sine 440Hz @ 48000Hz"))).toBe(true);

            // Trigger pagehide so boot.js invokes app.stop() cleanly
            await page.evaluate(`(() => {
              window.dispatchEvent(new Event("pagehide"));
              return new Promise((r) => setTimeout(r, 50));
            })()`);
            expect(pageErrors).toEqual([]);
            expect(consoleErrors).toEqual([]);
          } finally {
            await bootCtx.close();
          }

          // 1b. Blocked AudioContext in headless mode handles IoError gracefully (preset fetch succeeds, zero Traps/errors)
          const blockedCtx = await browser.newContext();
          try {
            const page = await blockedCtx.newPage();
            const pageErrors: string[] = [];
            const consoleErrors: string[] = [];
            const consoleWarnings: string[] = [];
            const responses = new Map<string, number>();

            page.on("pageerror", (e) => pageErrors.push(String(e)));
            page.on("console", (msg) => {
              const m = msg as { type?: () => string; text?: () => string };
              if (m.type?.() === "error") consoleErrors.push(m.text?.() ?? "");
              if (m.type?.() === "warning") consoleWarnings.push(m.text?.() ?? "");
            });
            page.on("response", (resp) => {
              const r = resp as { url?: () => string; status?: () => number };
              const u = r.url?.();
              const st = r.status?.();
              if (u && typeof st === "number") {
                responses.set(new URL(u).pathname, st);
              }
            });

            await page.addInitScript(`(() => {
              window.AudioContext = function BlockedAudioContext() {
                const err = new Error("AudioContext blocked without user gesture");
                err.name = "NotAllowedError";
                throw err;
              };
            })();`);
            await page.goto(`${baseUrl}/index.html`);
            const deadline = Date.now() + 10_000;
            while (Date.now() < deadline) {
              if (responses.has("/api/preset") && consoleWarnings.some((w) => w.includes("audio output unavailable"))) {
                break;
              }
              await new Promise((r) => setTimeout(r, 25));
            }

            const blockedAppText = await page.evaluate<string>(
              `document.getElementById("app")?.textContent ?? ""`,
            );
            expect(responses.get("/api/preset")).toBe(200);
            expect(consoleWarnings.some((w) => w.includes("NotAllowedError"))).toBe(true);
            expect(blockedAppText).toBe("");
            expect(pageErrors).toEqual([]);
            expect(consoleErrors).toEqual([]);
          } finally {
            await blockedCtx.close();
          }

          // 2. Import <url>/app.js load() with OfflineAudioContext via exports.startSynth(...) + RingTx update via POST /api/preset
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

            await page.goto(`${baseUrl}/index.html`);
            await page.evaluate(`(() => {
              window.dispatchEvent(new Event("pagehide"));
              return new Promise((r) => setTimeout(r, 50));
            })()`);

            const expectedSine1 = detmath.tanh(detmath.sin((2 * Math.PI * 440) / 48000) * 0.35);
            const expectedSine10 = detmath.tanh(detmath.sin((2 * Math.PI * 440 * 10) / 48000) * 0.35);
            const expectedPostSine1 = detmath.tanh(detmath.sin((2 * Math.PI * 660) / 48000) * 0.6);

            const evalRes = await page.evaluate<{
              coi: boolean;
              initialPreset: { waveform: string; freqHz: number; gain: number; sampleRate: number };
              updateOk: boolean;
              totalSamples: number;
              firstHalfNonZero: number;
              secondHalfNonZero: number;
              firstHalfPeak: number;
              secondHalfPeak: number;
              allFiniteBounded: boolean;
              sample0: number;
              sample1: number;
              sample10: number;
              persistedPreset: { waveform: string; freqHz: number; gain: number; sampleRate: number };
              secondSessionPreset: { waveform: string; freqHz: number; gain: number; sampleRate: number };
              secondSamplesLen: number;
              secondSample0: number;
              secondSample1: number;
              secondPeak: number;
            }>(`(async () => {
              const { load } = await import("/app.js?e2e=offline");
              const traps = [];
              const app = await load({
                onWorkletTrap: (t) => traps.push(t),
              });
              const ctx1 = new OfflineAudioContext(1, 2048, 48000);
              const synth = await app.exports.startSynth(app.createHostCaps(), {
                webAudio: { context: ctx1 },
              });

              let updateOk = false;
              ctx1.suspend(1024 / 48000).then(async () => {
                const upd = await synth.updatePreset({
                  waveform: "triangle",
                  freqHz: 880,
                  gain: 0.9,
                  sampleRate: 48000,
                });
                updateOk = upd.kind === "ok";
                await new Promise((r) => setTimeout(r, 30));
                await ctx1.resume();
              });

              const rendered = await ctx1.startRendering();
              const pcm = rendered.getChannelData(0);

              let firstHalfNonZero = 0;
              let secondHalfNonZero = 0;
              let firstHalfPeak = 0;
              let secondHalfPeak = 0;
              let allFiniteBounded = true;
              for (let i = 0; i < pcm.length; i += 1) {
                const v = pcm[i];
                if (!Number.isFinite(v) || v < -1.0 || v > 1.0) {
                  allFiniteBounded = false;
                }
                const a = Math.abs(v);
                if (i < 1024) {
                  if (a > 1e-6) firstHalfNonZero += 1;
                  if (a > firstHalfPeak) firstHalfPeak = a;
                } else {
                  if (a > 1e-6) secondHalfNonZero += 1;
                  if (a > secondHalfPeak) secondHalfPeak = a;
                }
              }

              await synth.stream.close();
              await synth.stop();
              await app.stop();
              if (traps.length > 0) {
                throw new Error("worklet traps: " + JSON.stringify(traps));
              }

              const persistedResp = await fetch("/api/preset");
              const persistedPreset = await persistedResp.json();

              // Direct POST /api/preset followed by a fresh load() + startSynth()
              const postResp = await fetch("/api/preset", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  waveform: "sine",
                  freqHz: 660,
                  gain: 0.6,
                  sampleRate: 48000,
                }),
              });
              if (!postResp.ok) {
                throw new Error("POST /api/preset failed: " + postResp.status);
              }

              const traps2 = [];
              const app2 = await load({
                onWorkletTrap: (t) => traps2.push(t),
              });
              const ctx2 = new OfflineAudioContext(1, 256, 48000);
              const synth2 = await app2.exports.startSynth(app2.createHostCaps(), {
                webAudio: { context: ctx2 },
              });
              const rendered2 = await ctx2.startRendering();
              const pcm2 = rendered2.getChannelData(0);
              let secondPeak = 0;
              for (let i = 0; i < pcm2.length; i += 1) {
                const a = Math.abs(pcm2[i]);
                if (a > secondPeak) secondPeak = a;
              }
              await synth2.stream.close();
              await synth2.stop();
              await app2.stop();
              if (traps2.length > 0) {
                throw new Error("worklet2 traps: " + JSON.stringify(traps2));
              }

              return {
                coi: Boolean(self.crossOriginIsolated),
                initialPreset: synth.preset,
                updateOk,
                totalSamples: pcm.length,
                firstHalfNonZero,
                secondHalfNonZero,
                firstHalfPeak,
                secondHalfPeak,
                allFiniteBounded,
                sample0: pcm[0],
                sample1: pcm[1],
                sample10: pcm[10],
                persistedPreset,
                secondSessionPreset: synth2.preset,
                secondSamplesLen: pcm2.length,
                secondSample0: pcm2[0],
                secondSample1: pcm2[1],
                secondPeak,
              };
            })()`);

            expect(evalRes.coi).toBe(expectCoi);
            expect(evalRes.initialPreset).toEqual({
              waveform: "sine",
              freqHz: 440,
              gain: 0.35,
              sampleRate: 48000,
            });
            expect(evalRes.updateOk).toBe(true);
            expect(evalRes.totalSamples).toBe(2048);
            expect(evalRes.allFiniteBounded).toBe(true);
            expect(evalRes.firstHalfNonZero).toBeGreaterThan(900);
            expect(evalRes.secondHalfNonZero).toBeGreaterThan(900);
            expect(evalRes.firstHalfPeak).toBeGreaterThan(0.3);
            expect(evalRes.firstHalfPeak).toBeLessThan(0.4);
            // Updated preset gain=0.9 produces tanh(0.9) ~ 0.716 peak via RingTx!
            expect(evalRes.secondHalfPeak).toBeGreaterThan(0.65);
            expect(evalRes.secondHalfPeak).toBeLessThanOrEqual(1.0);
            expect(evalRes.sample0).toBe(0);
            expect(Math.abs(evalRes.sample1 - expectedSine1)).toBeLessThan(1e-5);
            expect(Math.abs(evalRes.sample10 - expectedSine10)).toBeLessThan(1e-5);
            expect(evalRes.persistedPreset).toEqual({
              waveform: "triangle",
              freqHz: 880,
              gain: 0.9,
              sampleRate: 48000,
            });
            expect(evalRes.secondSessionPreset).toEqual({
              waveform: "sine",
              freqHz: 660,
              gain: 0.6,
              sampleRate: 48000,
            });
            expect(evalRes.secondSamplesLen).toBe(256);
            expect(evalRes.secondSample0).toBe(0);
            expect(Math.abs(evalRes.secondSample1 - expectedPostSine1)).toBeLessThan(1e-5);
            expect(evalRes.secondPeak).toBeGreaterThan(0.5);
            expect(pageErrors).toEqual([]);
            expect(consoleErrors).toEqual([]);
            expect(started.stderrText()).toBe("");
          } finally {
            await offlineCtx.close();
          }
        } finally {
          await stopServerProcess(serverProc);
        }
      }
    } finally {
      await browser.close();
    }
  }, 90_000);
});
