import { FakeAudio } from "@kw4r3n/triad-audio";
import { f32, f64, i32, test, usize, type Test } from "@kw4r3n/triad-core";
import { FakeDisplay } from "@kw4r3n/triad-display";
import { MemoryLog } from "@kw4r3n/triad-std";
import { sin, tanh } from "@kw4r3n/triad-std/detmath";
import { runSynthPad } from "./core.ts";
import {
  WAVE_SINE,
  WAVE_TRIANGLE,
  allocRgbaBuffer,
  createSynthPadBundle,
  renderPadRgba,
  synthPadKernel,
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

test("synth-pad DSP renders sine/triangle waveforms, honors mute Ring commands, and renders RGBA pad with zero RT allocs", async (t: Test) => {
  const beforeAllocs = t.allocStats().liveAllocs;
  const alloc = t.alloc();
  const audio = new FakeAudio();

  {
    const { tx, state } = createSynthPadBundle(
      alloc,
      WAVE_SINE,
      f64(440.0),
      f64(0.5),
      f64(48000.0),
      false,
    );
    using _tx = tx;
    const openRes = await audio.openOutput({ sampleRate: 48000, channels: 1 }, synthPadKernel, state);
    t.eq(openRes.kind, "ok");
    if (openRes.kind !== "ok") return;
    await using stream = openRes.value;
    t.eq((await stream.start()).kind, "ok");

    let sineBuf: Float32Array = new Float32Array(0);
    t.withAllocBudget(0, () => {
      sineBuf = stream.renderFrames(128);
    });
    t.eq(sineBuf.length, 128);
    t.eq(sineBuf[0], 0);
    t.ok(peakAbs(sineBuf) > 0.4);
    const expected1 = f32(tanh(sin(TWO_PI * (440.0 / 48000.0)) * 0.5));
    t.ok(Math.abs((sineBuf[1] ?? 0) - expected1) < 1e-6);

    // Switch to triangle at 1000 Hz, gain 1.2 via taggedUnion RingTx command
    t.eq(
      _tx.push({
        op: "tone",
        waveform: WAVE_TRIANGLE,
        freqHz: f64(1000.0),
        gain: f64(1.2),
        sampleRate: f64(48000.0),
      }),
      true,
    );
    let triBuf: Float32Array = new Float32Array(0);
    t.withAllocBudget(0, () => {
      triBuf = audio.renderLatest(256);
    });
    t.ok(peakAbs(triBuf) > 0.75);
    t.ok(countZeroCrossings(triBuf) > 6);

    // Mute via taggedUnion mute command -> all zero samples
    t.eq(_tx.push({ op: "mute", muted: true }), true);
    let mutedBuf: Float32Array = new Float32Array(0);
    t.withAllocBudget(0, () => {
      mutedBuf = audio.renderLatest(64);
    });
    t.eq(peakAbs(mutedBuf), 0);

    // Unmute -> audio resumes using preserved gain & freq
    t.eq(_tx.push({ op: "mute", muted: false }), true);
    let resumedBuf: Float32Array = new Float32Array(0);
    t.withAllocBudget(0, () => {
      resumedBuf = audio.renderLatest(64);
    });
    t.ok(peakAbs(resumedBuf) > 0.7);
  }
  t.eq(t.allocStats().liveAllocs, beforeAllocs);

  // Pixel renderer test (live vs muted, alpha = 255, zero RT allocations)
  {
    const width = 64;
    const height = 32;
    using rgba = allocRgbaBuffer(alloc, usize(width * height * 4));
    t.withAllocBudget(0, () => {
      renderPadRgba(rgba, usize(width), usize(height), f64(0.25), false);
    });
    const liveBytes = rgba.toBytes();
    t.eq(liveBytes.byteLength, width * height * 4);
    let allAlphaOpaque = true;
    const uniqueR = new Set<number>();
    for (let p = 0; p < width * height; p += 1) {
      uniqueR.add(liveBytes[p * 4] ?? 0);
      if (liveBytes[p * 4 + 3] !== 255) {
        allAlphaOpaque = false;
      }
    }
    t.ok(allAlphaOpaque);
    t.ok(uniqueR.size > 10);

    t.withAllocBudget(0, () => {
      renderPadRgba(rgba, usize(width), usize(height), f64(0.75), true);
    });
    const mutedBytes = rgba.toBytes();
    t.eq(mutedBytes.byteLength, width * height * 4);
    let diffCount = 0;
    for (let i = 0; i < liveBytes.byteLength; i += 1) {
      if (liveBytes[i] !== mutedBytes[i]) diffCount += 1;
    }
    t.ok(diffCount > 100);
  }
  t.eq(t.allocStats().liveAllocs, beforeAllocs);
  t.eq(i32(beforeAllocs), i32(0));
});

test("synth-pad runSynthPad integrates FakeDisplay, FakeAudio, pointer/key events, and leak-free cleanup", async (t: Test) => {
  const beforeAllocs = t.allocStats().liveAllocs;
  const alloc = t.alloc();
  const display = new FakeDisplay();
  const audio = new FakeAudio();
  const log = new MemoryLog();

  let peakFrame1 = 0;
  let peakFrame2 = 0;
  let peakFrame3 = -1;

  // Frame 1: pointerDown moves cursor & unmutes sine wave
  display.pushEvent({ kind: "pointerDown", x: 160, y: 120, button: 0 });

  const res = await runSynthPad(
    { display, audio, alloc, log },
    {
      width: 320,
      height: 240,
      sampleRate: 48000,
      onFrame(info) {
        if (info.frame === 1) {
          const pcm1 = audio.renderLatest(128);
          peakFrame1 = peakAbs(pcm1);
          display.pushEvent({ kind: "pointerMove", x: 280, y: 72, buttons: 1 });
          display.pushEvent({
            kind: "keyDown",
            key: "w",
            repeat: false,
            shift: false,
            ctrl: false,
            alt: false,
          });
        } else if (info.frame === 2) {
          const pcm2 = audio.renderLatest(128);
          peakFrame2 = peakAbs(pcm2);
          display.pushEvent({
            kind: "keyDown",
            key: "Space",
            repeat: false,
            shift: false,
            ctrl: false,
            alt: false,
          });
        } else if (info.frame === 3) {
          const pcm3 = audio.renderLatest(128);
          peakFrame3 = peakAbs(pcm3);
          display.pushEvent({ kind: "close" });
        }
      },
    },
  );

  t.eq(res.kind, "ok");
  if (res.kind !== "ok") return;

  t.eq(res.value.framesRendered, 3);
  t.eq(res.value.waveform, "triangle");
  t.eq(res.value.muted, true);
  t.eq(res.value.sampleRate, 48000);
  t.ok(res.value.finalFreqHz > 700);

  t.ok(peakFrame1 > 0.2);
  t.ok(peakFrame2 > peakFrame1);
  t.eq(peakFrame3, 0);

  t.eq(display.presentCount, 3);
  t.eq(display.closed, true);
  t.eq(audio.streams.length, 1);
  t.eq(audio.streams[0]?.closed, true);

  const kinds = new Set(display.commands.map((c) => c.kind));
  t.ok(kinds.has("clear"));
  t.ok(kinds.has("blitRgba"));
  t.ok(kinds.has("fillRect"));
  t.ok(kinds.has("strokeRect"));
  t.ok(kinds.has("drawLine"));
  t.ok(kinds.has("drawText"));

  const lastBlit = display.lastBlit;
  t.ok(lastBlit !== undefined);
  if (lastBlit !== undefined) {
    let nonZeroRgb = 0;
    for (let i = 0; i < lastBlit.pixels.byteLength; i += 4) {
      if (
        (lastBlit.pixels[i] ?? 0) > 0 ||
        (lastBlit.pixels[i + 1] ?? 0) > 0 ||
        (lastBlit.pixels[i + 2] ?? 0) > 0
      ) {
        nonZeroRgb += 1;
      }
      t.eq(lastBlit.pixels[i + 3], 255);
    }
    t.ok(nonZeroRgb > 100);
  }

  t.eq(log.entries().filter((e) => e.level === "error").length, 0);
  t.ok(log.entries().some((e) => e.level === "info" && e.message.includes("synth-pad: started")));
  t.eq(t.allocStats().liveAllocs, beforeAllocs);
});

test("synth-pad runSynthPad cleans up cleanly on invalid config", async (t: Test) => {
  const beforeAllocs = t.allocStats().liveAllocs;
  const alloc = t.alloc();
  const display = new FakeDisplay();
  const audio = new FakeAudio();
  const log = new MemoryLog();

  const badWidth = await runSynthPad({ display, audio, alloc, log }, { width: 0, height: 100 });
  t.eq(badWidth.kind, "err");
  if (badWidth.kind === "err") t.eq(badWidth.error.code, "EINVAL");

  const badRate = await runSynthPad({ display, audio, alloc, log }, { width: 100, height: 100, sampleRate: -48000 });
  t.eq(badRate.kind, "err");
  if (badRate.kind === "err") t.eq(badRate.error.code, "EINVAL");

  t.eq(t.allocStats().liveAllocs, beforeAllocs);
});
