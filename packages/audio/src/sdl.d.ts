import type { Js } from "@kw4r3n/triad-core";
import type { SdlLoadOptions } from "@kw4r3n/triad-sdl";
import type { Audio } from "./index.ts";

export type SdlAudioOptions = SdlLoadOptions;

export declare function createSdlAudio(host: { readonly js: Js }, opts?: SdlAudioOptions): Audio;
