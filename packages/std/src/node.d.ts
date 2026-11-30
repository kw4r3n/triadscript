import type { Js } from "@kw4r3n/triad-core";
import type { Clock, Fs, HttpClient, Log, Net, Proc, Random } from "./types.ts";

export interface NodeStdCaps {
  readonly fs: Fs;
  readonly proc: Proc;
  readonly clock: Clock;
  readonly random: Random;
  readonly log: Log;
  readonly http: HttpClient;
  readonly net: Net;
}

export declare function createNodeFs(js: Js): Fs;
export declare function createNodeProc(js: Js, args?: readonly string[]): Proc;
export declare function createNodeClock(js: Js): Clock;
export declare function createNodeRandom(js: Js): Random;
export declare function createNodeLog(js: Js): Log;
export declare function createNodeHttpClient(js: Js): HttpClient;
export declare function createNodeNet(js: Js): Net;
export declare function createNodeStd(host: {
  readonly js: Js;
  readonly args?: readonly string[];
}): NodeStdCaps;
