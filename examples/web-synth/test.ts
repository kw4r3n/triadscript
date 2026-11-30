import { FakeAudio } from "@kw4r3n/triad-audio";
import { f32, f64, i32, test, usize, type Test } from "@kw4r3n/triad-core";
import { FakeFs, FakeNet, Json, Url } from "@kw4r3n/triad-std";
import { sin, tanh } from "@kw4r3n/triad-std/detmath";
import {
  DEFAULT_SYNTH_PRESET,
  contentTypeForPath,
  createSynthAppHandler,
  formatPresetJson,
  parseSynthPreset,
  type SynthPreset,
} from "./shared.ts";
import {
  WAVE_SINE,
  WAVE_TRIANGLE,
  createSynthBundle,
  presetToSynthCmd,
  synthKernel,
} from "./dsp.ts";

const TWO_PI = 6.283185307179586;

function peakAbs(samples: Float32Array): number {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = Math.abs(samples[i] ?? 0);
    if (v > peak) peak = v;
  }
  return peak;
}

function countZeroCrossings(samples: Float32Array): number {
  let crossings = 0;
  let prev = samples[0] ?? 0;
  for (let i = 1; i < samples.length; i += 1) {
    const cur = samples[i] ?? 0;
    if ((prev <= 0 && cur > 0) || (prev >= 0 && cur < 0)) {
      crossings += 1;
    }
    prev = cur;
  }
  return crossings;
}

test("web-synth DSP renders finite bounded sine & triangle waves matching detmath with zero RT allocs", async (t: Test) => {
  const beforeAllocs = t.allocStats().liveAllocs;
  const audio = new FakeAudio();
  const alloc = t.alloc();

  // 1. Sine wave (440 Hz @ 48000 Hz, gain 0.5)
  {
    const { tx, state } = createSynthBundle(alloc, WAVE_SINE, f64(440.0), f64(0.5), f64(48000.0));
    using _tx = tx;
    const openRes = await audio.openOutput({ sampleRate: 48000, channels: 1 }, synthKernel, state);
    t.eq(openRes.kind, "ok");
    if (openRes.kind !== "ok") return;
    await using stream = openRes.value;

    const startRes = await stream.start();
    t.eq(startRes.kind, "ok");
    t.ok(t.allocStats().liveAllocs > beforeAllocs);

    let samples: Float32Array = new Float32Array(0);
    t.withAllocBudget(0, () => {
      samples = stream.renderFrames(64);
    });
    t.eq(samples.length, 64);
    t.eq(samples[0], 0);

    let nonZero = 0;
    for (let i = 0; i < samples.length; i += 1) {
      const v = samples[i] ?? 0;
      t.ok(Number.isFinite(v));
      t.ok(v >= -1.0 && v <= 1.0);
      if (Math.abs(v) > 1e-6) nonZero += 1;
    }
    t.ok(nonZero > 50);

    const expected1 = f32(tanh(sin(TWO_PI * (440.0 / 48000.0)) * 0.5));
    const expected10 = f32(tanh(sin(TWO_PI * ((440.0 * 10.0) / 48000.0)) * 0.5));
    t.ok(Math.abs((samples[1] ?? 0) - expected1) < 1e-6);
    t.ok(Math.abs((samples[10] ?? 0) - expected10) < 1e-6);

    const stopRes = await stream.stop();
    t.eq(stopRes.kind, "ok");
  }
  t.eq(t.allocStats().liveAllocs, beforeAllocs);

  // 2. Triangle wave with soft clipping (1000 Hz @ 48000 Hz, gain 1.5)
  {
    const { tx, state } = createSynthBundle(
      alloc,
      WAVE_TRIANGLE,
      f64(1000.0),
      f64(1.5),
      f64(48000.0),
    );
    using _tx = tx;
    const openRes = await audio.openOutput({ sampleRate: 48000, channels: 1 }, synthKernel, state);
    t.eq(openRes.kind, "ok");
    if (openRes.kind !== "ok") return;
    await using stream = openRes.value;
    t.eq((await stream.start()).kind, "ok");

    let tri: Float32Array = new Float32Array(0);
    t.withAllocBudget(0, () => {
      tri = stream.renderFrames(48);
    });
    t.eq(tri.length, 48);
    t.eq(tri[0], 0);
    // At frame 12 of 48 (quarter period), triangle raw == 1.0 -> tanh(1.5)
    t.ok(Math.abs((tri[12] ?? 0) - f32(tanh(1.5))) < 1e-5);
    // At frame 36 of 48 (three-quarter period), triangle raw == -1.0 -> tanh(-1.5)
    t.ok(Math.abs((tri[36] ?? 0) - f32(tanh(-1.5))) < 1e-5);
    for (let i = 0; i < tri.length; i += 1) {
      const v = tri[i] ?? 0;
      t.ok(Number.isFinite(v) && v >= -1.0 && v <= 1.0);
    }
  }
  t.eq(t.allocStats().liveAllocs, beforeAllocs);
});

test("web-synth RingTx preset updates alter frequency/gain/waveform smoothly and dispose cleanly", async (t: Test) => {
  const beforeAllocs = t.allocStats().liveAllocs;
  const audio = new FakeAudio();
  const alloc = t.alloc();

  // Direct RtAudioKernel box API check (WAVE 1: box.render + box.dispose / using)
  {
    const { tx, state } = createSynthBundle(alloc, WAVE_SINE, f64(220.0), f64(0.2), f64(48000.0));
    using _tx = tx;
    using box = synthKernel.init(state);
    const buf = new Float32Array(8);
    t.withAllocBudget(0, () => {
      box.render(buf, usize(8));
    });
    t.ok(peakAbs(buf) > 0 && peakAbs(buf) < 0.25);
    box.dispose();
    box.dispose();
  }
  t.eq(t.allocStats().liveAllocs, beforeAllocs);

  // RingTx update through FakeAudio
  {
    const { tx, state } = createSynthBundle(alloc, WAVE_SINE, f64(220.0), f64(0.2), f64(48000.0));
    using _tx = tx;
    const openRes = await audio.openOutput({ sampleRate: 48000, channels: 1 }, synthKernel, state);
    t.eq(openRes.kind, "ok");
    if (openRes.kind !== "ok") return;
    await using stream = openRes.value;
    t.eq((await stream.start()).kind, "ok");

    const block1 = stream.renderFrames(256);
    const peak1 = peakAbs(block1);
    const zc1 = countZeroCrossings(block1);
    t.ok(peak1 > 0.1 && peak1 <= 0.21);

    const updated: SynthPreset = {
      waveform: "triangle",
      freqHz: 1100,
      gain: 1.2,
      sampleRate: 48000,
    };
    t.eq(_tx.push(presetToSynthCmd(updated)), true);

    let block2: Float32Array = new Float32Array(0);
    t.withAllocBudget(0, () => {
      block2 = audio.renderLatest(256);
    });
    const peak2 = peakAbs(block2);
    const zc2 = countZeroCrossings(block2);
    t.ok(peak2 > 0.7 && peak2 <= 1.0);
    t.ok(peak2 > peak1 * 2.5);
    t.ok(zc2 > zc1 * 3);

    // Stereo channel duplication + zero-frame edge case
    const { tx: tx2, state: st2 } = createSynthBundle(
      alloc,
      WAVE_SINE,
      f64(440.0),
      f64(0.5),
      f64(48000.0),
    );
    using _tx2 = tx2;
    const stereoRes = await audio.openOutput({ sampleRate: 48000, channels: 2 }, synthKernel, st2);
    t.eq(stereoRes.kind, "ok");
    if (stereoRes.kind === "ok") {
      await using stereo = stereoRes.value;
      t.eq(stereo.renderFrames(0).length, 0);
      const stBuf = stereo.renderFrames(16);
      t.eq(stBuf.length, 32);
      for (let f = 0; f < 16; f += 1) {
        t.eq(stBuf[f * 2], stBuf[f * 2 + 1]);
      }
      t.ok(peakAbs(stBuf) > 0.1);
    }
  }
  t.eq(t.allocStats().liveAllocs, beforeAllocs);
  t.eq(i32(beforeAllocs), i32(0));
});

test("web-synth shared preset validation, Url, FakeFs, and HTTP GET/POST/static delivery via FakeNet", async (t: Test) => {
  const fs = new FakeFs({
    files: {
      "/dist/index.html": "<!doctype html><html><body><main id=\"app\"></main></body></html>",
      "/dist/boot.js": "import './app.js';",
      "/dist/app.js": "export const ok = true;",
      "/dist/module.wasm": new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
      "/secret.txt": "TOP_SECRET_DO_NOT_LEAK",
    },
  });
  const net = new FakeNet();
  const handler = createSynthAppHandler({ fs, staticDir: "/dist" });

  const serveRes = await net.serve({ port: 0 }, handler);
  t.eq(serveRes.kind, "ok");
  if (serveRes.kind !== "ok") return;
  await using server = serveRes.value;

  const baseUrlRes = Url.parse(server.url);
  t.eq(baseUrlRes.kind, "ok");

  // Static files + MIME types
  const rootUrl = Url.resolve(server.url, "/");
  t.eq(rootUrl.kind, "ok");
  if (rootUrl.kind === "ok") {
    const idxRes = await net.fetch(rootUrl.value);
    t.eq(idxRes.kind, "ok");
    if (idxRes.kind === "ok") {
      t.eq(idxRes.value.status, 200);
      t.eq(idxRes.value.headers["content-type"], "text/html; charset=utf-8");
      t.ok(idxRes.value.text().includes("<main id=\"app\">"));
    }
  }

  const jsRes = await net.fetch(`${server.url}/boot.js`);
  t.eq(jsRes.kind, "ok");
  if (jsRes.kind === "ok") {
    t.eq(jsRes.value.status, 200);
    t.eq(jsRes.value.headers["content-type"], contentTypeForPath("boot.js"));
  }

  const wasmRes = await net.fetch(`${server.url}/module.wasm`);
  t.eq(wasmRes.kind, "ok");
  if (wasmRes.kind === "ok") {
    t.eq(wasmRes.value.status, 200);
    t.eq(wasmRes.value.headers["content-type"], "application/wasm");
    t.eq(Array.from(wasmRes.value.body.slice(0, 4)), [0x00, 0x61, 0x73, 0x6d]);
  }

  const missRes = await net.fetch(`${server.url}/missing.js`);
  t.eq(missRes.kind, "ok");
  if (missRes.kind === "ok") {
    t.eq(missRes.value.status, 404);
  }

  // Path traversal blocking
  for (const badPath of ["/../secret.txt", "/%2e%2e/secret.txt", "/..%5csecret.txt"]) {
    const travRes = await net.fetch(`${server.url}${badPath}`);
    t.eq(travRes.kind, "ok");
    if (travRes.kind === "ok") {
      t.ok(travRes.value.status === 403 || travRes.value.status === 404);
      t.ok(!travRes.value.text().includes("TOP_SECRET"));
    }
  }

  // GET /api/preset returns defaults
  const getInitial = await net.fetch(`${server.url}/api/preset`);
  t.eq(getInitial.kind, "ok");
  if (getInitial.kind === "ok") {
    t.eq(getInitial.value.status, 200);
    t.eq(getInitial.value.headers["content-type"], "application/json; charset=utf-8");
    const parsed = parseSynthPreset(getInitial.value.text());
    t.eq(parsed, { kind: "ok", value: DEFAULT_SYNTH_PRESET });
  }

  // Invalid POST /api/preset rejected with 400
  const badBodies = [
    "{not json",
    Json.stringify({ waveform: "square", freqHz: 440, gain: 0.5, sampleRate: 48000 }),
    Json.stringify({ waveform: "sine", freqHz: -10, gain: 0.5, sampleRate: 48000 }),
  ];
  for (const b of badBodies) {
    const bodyText = typeof b === "string" ? b : b.kind === "ok" ? b.value : "{}";
    const badPost = await net.fetch({
      url: `${server.url}/api/preset`,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: bodyText,
    });
    t.eq(badPost.kind, "ok");
    if (badPost.kind === "ok") {
      t.eq(badPost.value.status, 400);
    }
  }

  // Valid POST /api/preset updates persisted preset
  const nextPreset: SynthPreset = {
    waveform: "triangle",
    freqHz: 660,
    gain: 0.85,
    sampleRate: 44100,
  };
  const nextJson = formatPresetJson(nextPreset);
  t.eq(nextJson.kind, "ok");
  if (nextJson.kind !== "ok") return;

  const postRes = await net.fetch({
    url: `${server.url}/api/preset`,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: nextJson.value,
  });
  t.eq(postRes.kind, "ok");
  if (postRes.kind === "ok") {
    t.eq(postRes.value.status, 200);
    t.eq(parseSynthPreset(postRes.value.text()), { kind: "ok", value: nextPreset });
  }

  const getUpdated = await net.fetch(`${server.url}/api/preset`);
  t.eq(getUpdated.kind, "ok");
  if (getUpdated.kind === "ok") {
    t.eq(getUpdated.value.status, 200);
    t.eq(parseSynthPreset(getUpdated.value.text()), { kind: "ok", value: nextPreset });
  }
});
