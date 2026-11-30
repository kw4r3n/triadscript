import type { Js } from "@kw4r3n/triad-core";
import type { Display } from "./index.ts";

export interface SdlDisplayOptions {
  readonly addonPath?: string;
  readonly cacheDir?: string;
  readonly cc?: string;
  readonly pkgConfig?: string;
  readonly nodeIncludeDir?: string;
}

export declare function createSdlDisplay(
  host: { readonly js: Js },
  opts?: SdlDisplayOptions,
): Display;
