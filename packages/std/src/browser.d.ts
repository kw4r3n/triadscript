import type { Js } from "@kw4r3n/triad-core";
import type { Clock, HttpClient, Log, Random } from "./types.ts";

export interface BrowserStdCaps {
  readonly clock: Clock;
  readonly random: Random;
  readonly log: Log;
  readonly http: HttpClient;
}

export declare function createBrowserClock(js: Js): Clock;
export declare function createBrowserRandom(js: Js): Random;
export declare function createBrowserLog(js: Js): Log;
export declare function createBrowserHttpClient(js: Js): HttpClient;
export declare function createBrowserStd(host: {
  readonly js: Js;
}): BrowserStdCaps;
