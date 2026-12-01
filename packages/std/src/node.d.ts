import type { Js } from "@kw4r3n/triad-core";
import type { Clock, Fs, HttpClient, Log, Net, Proc, Random } from "./types.ts";

/** `[managed]` Bundle of Node-backed std capabilities returned by `createNodeStd`. */
export interface NodeStdCaps {
  readonly fs: Fs;
  readonly proc: Proc;
  readonly clock: Clock;
  readonly random: Random;
  readonly log: Log;
  readonly http: HttpClient;
  readonly net: Net;
}

/** `[managed]` Node-backed `Fs`; requires the host `Js` capability. */
export declare function createNodeFs(js: Js): Fs;
/** `[managed]` Node-backed `Proc`; requires the host `Js` capability. */
export declare function createNodeProc(js: Js, args?: readonly string[]): Proc;
/** `[managed]` Node-backed `Clock`; requires the host `Js` capability. */
export declare function createNodeClock(js: Js): Clock;
/** `[managed]` Node-backed `Random`; requires the host `Js` capability. */
export declare function createNodeRandom(js: Js): Random;
/** `[managed]` Node-backed `Log`; requires the host `Js` capability. */
export declare function createNodeLog(js: Js): Log;
/** `[managed]` Node-backed `HttpClient`; requires the host `Js` capability. */
export declare function createNodeHttpClient(js: Js): HttpClient;
/** `[managed]` Node-backed `Net` (client + server); requires the host `Js` capability. */
export declare function createNodeNet(js: Js): Net;
/** `[managed]` Creates all Node std capabilities from `HostCaps` (`main(host)`): `createNodeStd(host)`. */
export declare function createNodeStd(host: {
  readonly js: Js;
  readonly args?: readonly string[];
}): NodeStdCaps;
