import type { Js } from "@kw4r3n/triad-core";
import type { Clock, HttpClient, Log, Random } from "./types.ts";

/** `[managed]` Bundle of browser-backed std capabilities returned by `createBrowserStd`. */
export interface BrowserStdCaps {
  readonly clock: Clock;
  readonly random: Random;
  readonly log: Log;
  readonly http: HttpClient;
}

/** `[managed]` Browser-backed `Clock`; requires the host `Js` capability. */
export declare function createBrowserClock(js: Js): Clock;
/** `[managed]` Browser-backed `Random`; requires the host `Js` capability. */
export declare function createBrowserRandom(js: Js): Random;
/** `[managed]` Browser-backed `Log`; requires the host `Js` capability. */
export declare function createBrowserLog(js: Js): Log;
/** `[managed]` Browser-backed `HttpClient` (`fetch`); requires the host `Js` capability. */
export declare function createBrowserHttpClient(js: Js): HttpClient;
/** `[managed]` Creates all browser std capabilities from `HostCaps`: `createBrowserStd(host)`. */
export declare function createBrowserStd(host: {
  readonly js: Js;
}): BrowserStdCaps;
