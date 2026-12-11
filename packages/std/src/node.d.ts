import type { Js } from "@kw4r3n/triad-core";
import type { Clock, Compress, Fs, Hash, HttpClient, Log, Net, Proc, Random } from "./types.ts";

export type NodeJsInput = Js | { readonly js: Js };

/** `[managed]` Bundle of Node-backed std capabilities returned by `createNodeStd`. */
export interface NodeStdCaps {
  readonly fs: Fs;
  readonly proc: Proc;
  readonly clock: Clock;
  readonly random: Random;
  readonly log: Log;
  readonly http: HttpClient;
  readonly net: Net;
  readonly hash: Hash;
  readonly compress: Compress;
}

/** `[managed]` Node-backed `Fs`; requires the host `Js` capability (or `HostCaps`). */
export declare function createNodeFs(jsOrHost: NodeJsInput): Fs;
/** `[managed]` Node-backed `Proc`; requires the host `Js` capability (or `HostCaps`). */
export declare function createNodeProc(jsOrHost: NodeJsInput, args?: readonly string[]): Proc;
/** `[managed]` Node-backed `Clock`; requires the host `Js` capability (or `HostCaps`). */
export declare function createNodeClock(jsOrHost: NodeJsInput): Clock;
/** `[managed]` Node-backed `Random`; requires the host `Js` capability (or `HostCaps`). */
export declare function createNodeRandom(jsOrHost: NodeJsInput): Random;
/** `[managed]` Node-backed `Log`; requires the host `Js` capability (or `HostCaps`). */
export declare function createNodeLog(jsOrHost: NodeJsInput): Log;
/** `[managed]` Node-backed `HttpClient`; requires the host `Js` capability (or `HostCaps`). */
export declare function createNodeHttpClient(jsOrHost: NodeJsInput): HttpClient;
/** `[managed]` Node-backed `Net` (client + server); requires the host `Js` capability (or `HostCaps`). */
export declare function createNodeNet(jsOrHost: NodeJsInput): Net;
/** `[managed]` Node-backed `Hash`; requires the host `Js` capability (or `HostCaps`). */
export declare function createNodeHash(jsOrHost: NodeJsInput): Hash;
/** `[managed]` Node-backed `Compress`; requires the host `Js` capability (or `HostCaps`). */
export declare function createNodeCompress(jsOrHost: NodeJsInput): Compress;
/** `[managed]` Creates all Node std capabilities from `HostCaps` (`main(host)`): `createNodeStd(host)`. */
export declare function createNodeStd(host: {
  readonly js: Js;
  readonly args?: readonly string[];
}): NodeStdCaps;
