import type { Js } from "@kw4r3n/triad-core";
import type { Clock, HttpClient, Log, Random } from "./types.ts";

export type BrowserJsInput = Js | { readonly js: Js };

/** `[managed]` Bundle of browser-backed std capabilities returned by `createBrowserStd`. */
export interface BrowserStdCaps {
  readonly clock: Clock;
  readonly random: Random;
  readonly log: Log;
  readonly http: HttpClient;
}

/** `[managed]` Browser-backed `Clock`; requires the host `Js` capability (or `HostCaps`). */
export declare function createBrowserClock(jsOrHost: BrowserJsInput): Clock;
/** `[managed]` Browser-backed `Random`; requires the host `Js` capability (or `HostCaps`). */
export declare function createBrowserRandom(jsOrHost: BrowserJsInput): Random;
/** `[managed]` Browser-backed `Log`; requires the host `Js` capability (or `HostCaps`). */
export declare function createBrowserLog(jsOrHost: BrowserJsInput): Log;
/** `[managed]` Browser-backed `HttpClient` (`fetch`); requires the host `Js` capability (or `HostCaps`). */
export declare function createBrowserHttpClient(jsOrHost: BrowserJsInput): HttpClient;
/** `[managed]` Creates all browser std capabilities from `HostCaps`: `createBrowserStd(host)`. */
export declare function createBrowserStd(host: {
  readonly js: Js;
}): BrowserStdCaps;
