import type { Js } from "@kw4r3n/triad-core";
import type { Audio } from "./index.ts";

export interface SdlAudioOptions {
  readonly addonPath?: string;
  readonly cacheDir?: string;
  readonly cc?: string;
  readonly pkgConfig?: string;
  readonly nodeIncludeDir?: string;
}

export declare function createSdlAudio(host: { readonly js: Js }, opts?: SdlAudioOptions): Audio;
