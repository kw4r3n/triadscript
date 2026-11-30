import type { Js } from "@kw4r3n/triad-core";
import type { Display } from "./index.ts";

export interface WebDisplayOptions {
  readonly canvas?: unknown;
  readonly container?: unknown;
}

export declare function createWebDisplay(
  host: { readonly js: Js },
  opts?: WebDisplayOptions,
): Display;
