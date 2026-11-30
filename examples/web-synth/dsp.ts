import {
  OwnedStruct,
  Ring,
  divTrunc,
  f32,
  f64,
  i32,
  invariant,
  rtAudioKernel,
  usize,
  type Alloc,
  type Mut,
  type RingRx,
  type RingTx,
  type Slice,
  type usize as Usize,
} from "@kw4r3n/triad-core";
import { sin, tanh } from "@kw4r3n/triad-std/detmath";
import type { SynthPreset, SynthWaveform } from "./shared.ts";

export const WAVE_SINE: i32 = i32(0);
export const WAVE_TRIANGLE: i32 = i32(1);

const TWO_PI: f64 = 6.283185307179586;

export type SynthCmd = {
  readonly waveform: i32;
  readonly freqHz: f64;
  readonly gain: f64;
  readonly sampleRate: f64;
};

export type SynthState = {
  phase: f64;
  phaseInc: f64;
  waveform: i32;
  gain: f64;
  sampleRate: f64;
  readonly cmdRx: RingRx<SynthCmd>;
};

export type SynthBundle = {
  readonly tx: RingTx<SynthCmd>;
  readonly state: OwnedStruct<SynthState>;
};

export function waveformToCode(waveform: SynthWaveform): i32 {
  return waveform === "triangle" ? WAVE_TRIANGLE : WAVE_SINE;
}

export function presetToSynthCmd(preset: SynthPreset): SynthCmd {
  return {
    waveform: waveformToCode(preset.waveform),
    freqHz: f64(preset.freqHz),
    gain: f64(preset.gain),
    sampleRate: f64(preset.sampleRate),
  };
}

function clampGain(gain: f64): f64 {
  "use rt";
  if (gain !== gain || gain < 0.0) {
    return 0.0;
  }
  if (gain > 4.0) {
    return 4.0;
  }
  return gain;
}

function computePhaseInc(freqHz: f64, sampleRate: f64): f64 {
  "use rt";
  if (freqHz !== freqHz || sampleRate !== sampleRate || sampleRate <= 0.0 || freqHz <= 0.0) {
    return 0.0;
  }
  const inc = freqHz / sampleRate;
  if (inc >= 0.5) {
    return 0.4999;
  }
  return inc;
}

function evalTriangle(phase: f64): f64 {
  "use rt";
  if (phase < 0.25) {
    return 4.0 * phase;
  }
  if (phase < 0.75) {
    return 2.0 - 4.0 * phase;
  }
  return 4.0 * phase - 4.0;
}

function renderNextSample(state: Mut<OwnedStruct<SynthState>>): f32 {
  "use rt";
  let p = state.phase;
  if (p !== p || p < 0.0 || p >= 1.0) {
    p = 0.0;
  }
  const raw = state.waveform === WAVE_TRIANGLE ? evalTriangle(p) : sin(TWO_PI * p);
  const clipped = tanh(raw * state.gain);
  let nextP = p + state.phaseInc;
  if (nextP >= 1.0) {
    nextP -= Math.floor(nextP);
  }
  state.phase = nextP;
  return f32(clipped);
}

export function createSynthBundle(
  alloc: Alloc,
  waveform: i32,
  freqHz: f64,
  gain: f64,
  sampleRate: f64,
): OwnedStruct<SynthBundle> {
  "use owned";
  const { tx, rx } = Ring.create<SynthCmd>(alloc, usize(16));
  const safeRate = sampleRate > 0.0 ? sampleRate : 48000.0;
  const state = OwnedStruct.create<SynthState>({
    phase: 0.0,
    phaseInc: computePhaseInc(freqHz, safeRate),
    waveform,
    gain: clampGain(gain),
    sampleRate: safeRate,
    cmdRx: rx,
  });
  return OwnedStruct.create<SynthBundle>({ tx, state });
}

export function synthRender(
  state: Mut<OwnedStruct<SynthState>>,
  out: Mut<Slice<f32>>,
  frames: Usize,
): void {
  "use rt";
  while (true) {
    const cmd = state.cmdRx.pop();
    if (cmd === undefined) {
      break;
    }
    const nextRate = cmd.sampleRate > 0.0 ? cmd.sampleRate : state.sampleRate;
    state.waveform = cmd.waveform;
    state.sampleRate = nextRate;
    state.gain = clampGain(cmd.gain);
    state.phaseInc = computePhaseInc(cmd.freqHz, nextRate);
  }

  const totalSamples: Usize = out.length;
  if (frames === usize(0) || totalSamples === usize(0)) {
    return;
  }

  if (totalSamples === frames) {
    let i: Usize = usize(0);
    while (i < frames) {
      invariant(i <= frames && frames === out.length);
      out.set(i, renderNextSample(state));
      i = usize(i + usize(1));
    }
    return;
  }

  if (totalSamples < frames) {
    let i: Usize = usize(0);
    while (i < totalSamples) {
      invariant(i <= totalSamples && totalSamples === out.length);
      out.set(i, renderNextSample(state));
      i = usize(i + usize(1));
    }
    return;
  }

  const channels: Usize = divTrunc(totalSamples, frames);
  if (channels === usize(0)) {
    return;
  }
  let ch: Usize = usize(0);
  let cur: f32 = f32(0.0);
  let idx: Usize = usize(0);
  while (idx < totalSamples) {
    invariant(
      idx <= totalSamples &&
        totalSamples === out.length &&
        channels >= usize(1) &&
        ch < channels,
    );
    if (ch === usize(0)) {
      cur = renderNextSample(state);
    }
    out.set(idx, cur);
    const nextCh: Usize = usize(ch + usize(1));
    ch = nextCh >= channels ? usize(0) : nextCh;
    idx = usize(idx + usize(1));
  }
}

export const synthKernel = rtAudioKernel(synthRender);
