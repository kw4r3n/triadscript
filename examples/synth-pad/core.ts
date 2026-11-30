import type { Audio } from "@kw4r3n/triad-audio";
import { Result, f64, usize, type Alloc } from "@kw4r3n/triad-core";
import type { Display } from "@kw4r3n/triad-display";
import type { IoError, Log } from "@kw4r3n/triad-std";
import {
  allocRgbaBuffer,
  createSynthPadBundle,
  renderPadRgba,
  synthPadKernel,
  waveformToCode,
  type SynthPadWaveform,
} from "./dsp.ts";

export interface SynthPadCaps {
  readonly display: Display;
  readonly audio: Audio;
  readonly alloc: Alloc;
  readonly log?: Log;
}

export interface SynthPadFrameInfo {
  readonly frame: number;
  readonly freqHz: number;
  readonly gain: number;
  readonly waveform: SynthPadWaveform;
  readonly muted: boolean;
}

export interface SynthPadOptions {
  readonly width?: number;
  readonly height?: number;
  readonly sampleRate?: number;
  readonly maxFrames?: number;
  readonly initialFreqHz?: number;
  readonly initialGain?: number;
  readonly keepOpen?: boolean;
  readonly onFrame?: (info: SynthPadFrameInfo) => void | Promise<void>;
}

export interface SynthPadSummary {
  readonly framesRendered: number;
  readonly finalFreqHz: number;
  readonly waveform: SynthPadWaveform;
  readonly muted: boolean;
  readonly sampleRate: number;
}

const DEFAULT_WIDTH = 320;
const DEFAULT_HEIGHT = 240;
const DEFAULT_SAMPLE_RATE = 48000;
const DEFAULT_FREQ_HZ = 440;
const DEFAULT_GAIN = 0.35;

const MIN_FREQ_HZ = 110;
const MAX_FREQ_HZ = 880;
const MIN_GAIN = 0.05;
const MAX_GAIN = 0.95;
const MAX_PAD_DIM = 4096;
const MAX_BUF_WIDTH = 160;
const MAX_BUF_HEIGHT = 120;

function clamp01(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  if (v >= 1) return 1;
  return v;
}

function clampFreq(hz: number): number {
  if (!Number.isFinite(hz)) return DEFAULT_FREQ_HZ;
  if (hz < MIN_FREQ_HZ) return MIN_FREQ_HZ;
  if (hz > MAX_FREQ_HZ) return MAX_FREQ_HZ;
  return hz;
}

function clampGainHost(g: number): number {
  if (!Number.isFinite(g)) return DEFAULT_GAIN;
  if (g < MIN_GAIN) return MIN_GAIN;
  if (g > MAX_GAIN) return MAX_GAIN;
  return g;
}

/** Runs the cross-platform SynthPad UI + real-time audio loop on injected `Display` & `Audio` capabilities. */
export async function runSynthPad(
  caps: SynthPadCaps,
  opts?: SynthPadOptions,
): Promise<Result<SynthPadSummary, IoError>> {
  const width = opts?.width ?? DEFAULT_WIDTH;
  const height = opts?.height ?? DEFAULT_HEIGHT;
  const requestedRate = opts?.sampleRate ?? DEFAULT_SAMPLE_RATE;
  const maxFrames = opts?.maxFrames;
  const keepOpen = opts?.keepOpen === true;

  if (!Number.isInteger(width) || width < 1 || width > MAX_PAD_DIM) {
    return Result.err({
      code: "EINVAL",
      message: `synth-pad: invalid width ${String(width)} (expected integer 1..${MAX_PAD_DIM})`,
    });
  }
  if (!Number.isInteger(height) || height < 1 || height > MAX_PAD_DIM) {
    return Result.err({
      code: "EINVAL",
      message: `synth-pad: invalid height ${String(height)} (expected integer 1..${MAX_PAD_DIM})`,
    });
  }
  if (!Number.isFinite(requestedRate) || requestedRate <= 0) {
    return Result.err({
      code: "EINVAL",
      message: `synth-pad: invalid sampleRate ${String(requestedRate)}`,
    });
  }
  if (maxFrames !== undefined && (!Number.isInteger(maxFrames) || maxFrames < 0)) {
    return Result.err({
      code: "EINVAL",
      message: `synth-pad: invalid maxFrames ${String(maxFrames)}`,
    });
  }

  const openDisp = await caps.display.open({ title: "TriadSynthPad", width, height });
  if (openDisp.kind === "err") {
    return openDisp;
  }
  const surface = openDisp.value;
  let closeSurfaceOnExit = true;
  await using _surfaceGuard = {
    [Symbol.asyncDispose]: async (): Promise<void> => {
      if (closeSurfaceOnExit) {
        await surface.close();
      }
    },
  };

  const hasHeader = width >= 64 && height >= 80;
  const padX = hasHeader ? 16 : 0;
  const padY = hasHeader ? 48 : 0;
  const padW = hasHeader ? width - 32 : width;
  const padH = hasHeader ? height - 64 : height;
  const bufW = Math.max(1, Math.min(padW, MAX_BUF_WIDTH));
  const bufH = Math.max(1, Math.min(padH, MAX_BUF_HEIGHT));

  let freqHz = clampFreq(opts?.initialFreqHz ?? DEFAULT_FREQ_HZ);
  let gain = clampGainHost(opts?.initialGain ?? DEFAULT_GAIN);
  let waveform: SynthPadWaveform = "sine";
  let muted = false;
  let pointerActive = false;

  using rgba = allocRgbaBuffer(caps.alloc, usize(bufW * bufH * 4));
  const { tx, state } = createSynthPadBundle(
    caps.alloc,
    waveformToCode(waveform),
    f64(freqHz),
    f64(gain),
    f64(requestedRate),
    muted,
  );
  using _tx = tx;

  const openAudio = await caps.audio.openOutput(
    { sampleRate: requestedRate, channels: 1 },
    synthPadKernel,
    state,
  );
  if (openAudio.kind === "err") {
    state.dispose();
    return openAudio;
  }
  const stream = openAudio.value;
  let closeStreamOnExit = true;
  await using _streamGuard = {
    [Symbol.asyncDispose]: async (): Promise<void> => {
      if (closeStreamOnExit) {
        await stream.close();
      }
    },
  };

  const sampleRate = stream.sampleRate;
  if (sampleRate !== requestedRate) {
    _tx.push({
      op: "tone",
      waveform: waveformToCode(waveform),
      freqHz: f64(freqHz),
      gain: f64(gain),
      sampleRate: f64(sampleRate),
    });
  }

  const startRes = await stream.start();
  if (startRes.kind === "err") {
    return startRes;
  }

  caps.log?.info(
    `synth-pad: started ${width}x${height} ${waveform} ${Math.round(freqHz)}Hz @ ${sampleRate}Hz`,
  );

  let framesRendered = 0;
  let closedByUser = false;

  while (surface.isOpen()) {
    if (maxFrames !== undefined && framesRendered >= maxFrames) {
      break;
    }

    let toneChanged = false;
    let muteChanged = false;
    const events = surface.pollEvents();
    for (let i = 0; i < events.length; i += 1) {
      const ev = events[i];
      if (ev === undefined) continue;
      if (ev.kind === "close") {
        closedByUser = true;
        break;
      }
      if (ev.kind === "pointerDown") {
        pointerActive = true;
      }
      if (
        ev.kind === "pointerDown" ||
        (ev.kind === "pointerMove" && (pointerActive || ev.buttons !== 0))
      ) {
        const nx = clamp01((ev.x - padX) / padW);
        const ny = clamp01((ev.y - padY) / padH);
        freqHz = MIN_FREQ_HZ + nx * (MAX_FREQ_HZ - MIN_FREQ_HZ);
        gain = MIN_GAIN + (1 - ny) * (MAX_GAIN - MIN_GAIN);
        toneChanged = true;
      } else if (ev.kind === "pointerUp") {
        pointerActive = false;
      } else if (ev.kind === "keyDown") {
        if (ev.key === "Escape") {
          closedByUser = true;
          break;
        }
        if (ev.key === "Space") {
          muted = !muted;
          muteChanged = true;
        } else if (ev.key === "w" || ev.key === "W") {
          waveform = waveform === "sine" ? "triangle" : "sine";
          toneChanged = true;
        }
      }
    }

    if (closedByUser) {
      break;
    }

    if (toneChanged) {
      _tx.push({
        op: "tone",
        waveform: waveformToCode(waveform),
        freqHz: f64(freqHz),
        gain: f64(gain),
        sampleRate: f64(sampleRate),
      });
    }
    if (muteChanged) {
      _tx.push({ op: "mute", muted });
    }

    const normX = clamp01((freqHz - MIN_FREQ_HZ) / (MAX_FREQ_HZ - MIN_FREQ_HZ));
    const normY = clamp01(1 - (gain - MIN_GAIN) / (MAX_GAIN - MIN_GAIN));

    renderPadRgba(rgba, usize(bufW), usize(bufH), f64(normX), muted);

    surface.clear({ r: 14, g: 18, b: 28, a: 255 });
    surface.blitRgba(rgba.toBytes(), bufW, bufH, padX, padY, padW, padH);
    surface.strokeRect(padX, padY, padW, padH, { r: 110, g: 145, b: 200, a: 255 });

    const cx = padX + Math.round(normX * Math.max(1, padW - 1));
    const cy = padY + Math.round(normY * Math.max(1, padH - 1));
    surface.drawLine(cx, padY, cx, padY + padH - 1, { r: 245, g: 245, b: 255, a: 200 });
    surface.drawLine(padX, cy, padX + padW - 1, cy, { r: 245, g: 245, b: 255, a: 200 });
    const knobSize = Math.min(8, padW, padH);
    const knobX = Math.max(padX, Math.min(padX + padW - knobSize, cx - Math.floor(knobSize / 2)));
    const knobY = Math.max(padY, Math.min(padY + padH - knobSize, cy - Math.floor(knobSize / 2)));
    surface.fillRect(
      knobX,
      knobY,
      knobSize,
      knobSize,
      muted ? { r: 255, g: 130, b: 80, a: 255 } : { r: 80, g: 240, b: 220, a: 255 },
    );

    if (hasHeader) {
      const label = `TriadSynthPad | ${waveform} | ${Math.round(freqHz)}Hz | gain ${gain.toFixed(2)} | ${muted ? "MUTED" : "LIVE"}`;
      surface.drawText(16, 16, label, { r: 235, g: 242, b: 255, a: 255 });
    }

    await surface.present();
    framesRendered += 1;

    if (opts?.onFrame !== undefined) {
      await opts.onFrame({
        frame: framesRendered,
        freqHz,
        gain,
        waveform,
        muted,
      });
    }
  }

  if (keepOpen && !closedByUser) {
    closeStreamOnExit = false;
    closeSurfaceOnExit = false;
  }

  return Result.ok({
    framesRendered,
    finalFreqHz: freqHz,
    waveform,
    muted,
    sampleRate,
  });
}
