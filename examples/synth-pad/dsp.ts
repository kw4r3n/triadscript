import {
  OwnedStruct,
  Ring,
  Vec,
  divTrunc,
  ensures,
  f32,
  f64,
  i32,
  invariant,
  requires,
  rtAudioKernel,
  u8,
  usize,
  type Alloc,
  type Mut,
  type RingRx,
  type RingTx,
  type Slice,
  type usize as Usize,
} from "@kw4r3n/triad-core";
import { sin, tanh } from "@kw4r3n/triad-std/detmath";

export const WAVE_SINE: i32 = i32(0);
export const WAVE_TRIANGLE: i32 = i32(1);

const TWO_PI: f64 = 6.283185307179586;

export type SynthPadWaveform = "sine" | "triangle";

export type SynthPadCmd =
  | {
      readonly op: "tone";
      readonly waveform: i32;
      readonly freqHz: f64;
      readonly gain: f64;
      readonly sampleRate: f64;
    }
  | {
      readonly op: "mute";
      readonly muted: boolean;
    };

export type SynthPadState = {
  phase: f64;
  phaseInc: f64;
  waveform: i32;
  gain: f64;
  sampleRate: f64;
  muted: boolean;
  readonly cmdRx: RingRx<SynthPadCmd>;
};

export type SynthPadBundle = {
  readonly tx: RingTx<SynthPadCmd>;
  readonly state: OwnedStruct<SynthPadState>;
};

export function waveformToCode(waveform: SynthPadWaveform): i32 {
  return waveform === "triangle" ? WAVE_TRIANGLE : WAVE_SINE;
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

function renderNextSample(state: Mut<OwnedStruct<SynthPadState>>): f32 {
  "use rt";
  let p = state.phase;
  if (p !== p || p < 0.0 || p >= 1.0) {
    p = 0.0;
  }
  const raw = state.waveform === WAVE_TRIANGLE ? evalTriangle(p) : sin(TWO_PI * p);
  const effGain = state.muted ? 0.0 : state.gain;
  const clipped = tanh(raw * effGain);
  let nextP = p + state.phaseInc;
  if (nextP >= 1.0) {
    nextP -= Math.floor(nextP);
  }
  state.phase = nextP;
  return f32(clipped);
}

/** Allocates a zeroed `Vec<u8>` buffer for RGBA pixels in `strict` memory. */
export function allocRgbaBuffer(alloc: Alloc, byteLen: Usize): Vec<u8> {
  "use owned";
  return Vec.filled<u8>(alloc, byteLen, u8(0));
}

/** Allocates the shared ring command channel and initial RT synth state bundle. */
export function createSynthPadBundle(
  alloc: Alloc,
  waveform: i32,
  freqHz: f64,
  gain: f64,
  sampleRate: f64,
  muted: boolean,
): OwnedStruct<SynthPadBundle> {
  "use owned";
  const { tx, rx } = Ring.create<SynthPadCmd>(alloc, usize(16));
  const safeRate = sampleRate > 0.0 ? sampleRate : 48000.0;
  const state = OwnedStruct.create<SynthPadState>({
    phase: 0.0,
    phaseInc: computePhaseInc(freqHz, safeRate),
    waveform,
    gain: clampGain(gain),
    sampleRate: safeRate,
    muted,
    cmdRx: rx,
  });
  return OwnedStruct.create<SynthPadBundle>({ tx, state });
}

function unitToIndex(norm: f64, limit: Usize): Usize {
  "use rt";
  requires(limit >= usize(1) && limit <= usize(4096));
  ensures((r: Usize) => r < limit);
  if (norm !== norm || norm <= 0.0) {
    return usize(0);
  }
  if (norm >= 1.0) {
    return usize(limit - usize(1));
  }
  let lo: Usize = usize(0);
  let hi: Usize = usize(limit - usize(1));
  let step: Usize = usize(0);
  while (lo < hi && step < usize(16)) {
    invariant(lo <= hi && hi < limit && step <= usize(16));
    const mid: Usize = divTrunc(usize(lo + hi + usize(1)), usize(2));
    if (norm * f64(limit) >= f64(mid)) {
      lo = mid;
    } else {
      hi = usize(mid - usize(1));
    }
    step = usize(step + usize(1));
  }
  return lo;
}

/** Renders a deterministic RGBA gradient and cursor bar into `dst` (`width * height * 4` bytes). */
export function renderPadRgba(
  dst: Mut<Slice<u8>>,
  width: Usize,
  height: Usize,
  normX: f64,
  muted: boolean,
): void {
  "use rt";
  requires(
    width >= usize(1) &&
      width <= usize(4096) &&
      height >= usize(1) &&
      height <= usize(4096),
  );

  const cursorX: Usize = unitToIndex(normX, width);
  const totalBytes: Usize = dst.length;
  let off: Usize = usize(0);
  let x: Usize = usize(0);
  let y: Usize = usize(0);

  while (y < height && usize(totalBytes - off) >= usize(4)) {
    invariant(
      off <= totalBytes &&
        totalBytes === dst.length &&
        x < width &&
        y <= height,
    );

    const gxRaw: Usize = divTrunc(usize(x * usize(255)), width);
    const gyRaw: Usize = divTrunc(usize(y * usize(255)), height);
    const gxU: Usize = gxRaw <= usize(255) ? gxRaw : usize(255);
    const gyU: Usize = gyRaw <= usize(255) ? gyRaw : usize(255);

    const isCursor =
      x === cursorX ||
      (cursorX > usize(0) && x === usize(cursorX - usize(1))) ||
      (usize(cursorX + usize(1)) < width && x === usize(cursorX + usize(1)));

    let r: u8 = u8(0);
    let g: u8 = u8(0);
    let b: u8 = u8(0);
    if (isCursor) {
      if (muted) {
        r = u8(230);
        g = u8(135);
        b = u8(70);
      } else {
        r = u8(245);
        g = u8(250);
        b = u8(255);
      }
    } else if (muted) {
      r = u8(usize(36) + divTrunc(gxU, usize(4)));
      g = u8(usize(38) + divTrunc(gyU, usize(4)));
      b = u8(usize(52) + divTrunc(gxU, usize(4)));
    } else {
      r = u8(usize(20) + divTrunc(usize(gxU * usize(3)), usize(4)));
      g = u8(usize(35) + divTrunc(usize(gyU * usize(2)), usize(3)));
      b = u8(usize(255) - divTrunc(gxU, usize(2)));
    }

    dst.set(off, r);
    dst.set(usize(off + usize(1)), g);
    dst.set(usize(off + usize(2)), b);
    dst.set(usize(off + usize(3)), u8(255));

    const nextX: Usize = usize(x + usize(1));
    if (nextX < width) {
      x = nextX;
    } else {
      x = usize(0);
      y = usize(y + usize(1));
    }
    off = usize(off + usize(4));
  }
}

/** Real-time audio callback consuming `SynthPadCmd` ring messages and rendering interleaved PCM. */
export function renderSynthPad(
  state: Mut<OwnedStruct<SynthPadState>>,
  out: Mut<Slice<f32>>,
  frames: Usize,
): void {
  "use rt";
  while (true) {
    const cmd = state.cmdRx.pop();
    if (cmd === undefined) {
      break;
    }
    if (cmd.op === "mute") {
      state.muted = cmd.muted;
    } else {
      const nextRate = cmd.sampleRate > 0.0 ? cmd.sampleRate : state.sampleRate;
      state.waveform = cmd.waveform;
      state.sampleRate = nextRate;
      state.gain = clampGain(cmd.gain);
      state.phaseInc = computePhaseInc(cmd.freqHz, nextRate);
    }
  }

  const totalSamples: Usize = out.length;
  if (frames === usize(0) || totalSamples === usize(0)) {
    return;
  }

  if (totalSamples <= frames) {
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

export const synthPadKernel = rtAudioKernel(renderSynthPad);
