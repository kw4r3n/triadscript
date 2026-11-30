import { createWebAudio, type WebAudioOptions } from "@kw4r3n/triad-audio/web";
import type { HostCaps, Result } from "@kw4r3n/triad-core";
import { createWebDisplay, type WebDisplayOptions } from "@kw4r3n/triad-display/web";
import type { IoError } from "@kw4r3n/triad-std";
import { createBrowserStd } from "@kw4r3n/triad-std/browser";
import { runSynthPad, type SynthPadOptions, type SynthPadSummary } from "./core.ts";

export interface StartSynthPadOptions {
  readonly display?: WebDisplayOptions;
  readonly audio?: WebAudioOptions;
  readonly pad?: SynthPadOptions;
}

export async function startSynthPad(
  host: HostCaps,
  opts?: StartSynthPadOptions,
): Promise<Result<SynthPadSummary, IoError>> {
  const std = createBrowserStd(host);
  const display = createWebDisplay(host, opts?.display);
  const audio = createWebAudio(host, opts?.audio);
  const pad = opts?.pad;
  const padOpts: SynthPadOptions = {
    ...(pad ?? {}),
    keepOpen: pad?.keepOpen ?? true,
  };
  return await runSynthPad(
    {
      display,
      audio,
      alloc: host.alloc,
      log: std.log,
    },
    padOpts,
  );
}

export async function main(host: HostCaps): Promise<void> {
  const std = createBrowserStd(host);
  const res = await startSynthPad(host, { pad: { maxFrames: 4 } });
  if (res.kind === "err") {
    std.log.warn(`synth-pad: unavailable [${res.error.code}]: ${res.error.message}`);
    return;
  }
  std.log.info(
    `synth-pad: rendered ${res.value.framesRendered} frames (${res.value.waveform} ${Math.round(res.value.finalFreqHz)}Hz @ ${res.value.sampleRate}Hz)`,
  );
}
