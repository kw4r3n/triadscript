import type { Js } from "@kw4r3n/triad-core";
import type { SdlLoadOptions } from "@kw4r3n/triad-sdl";
import type { Display } from "./index.ts";

export type SdlDisplayOptions = SdlLoadOptions;

export declare function createSdlDisplay(
  host: { readonly js: Js },
  opts?: SdlDisplayOptions,
): Display;
