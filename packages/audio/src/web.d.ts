import type { Js, RtAudioWorkletHost } from "@kw4r3n/triad-core";
import type { Audio } from "./index.ts";

export interface WebAudioOptions {
  readonly context?: unknown;
  readonly connectDestination?: boolean;
}

export declare function createWebAudio(
  host: {
    readonly js: Js;
    readonly audioWorklet?: RtAudioWorkletHost;
  },
  opts?: WebAudioOptions,
): Audio;
