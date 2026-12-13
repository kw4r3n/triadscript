import { trap, type Js } from "@kw4r3n/triad-core";
import type {
  Clock,
  HttpClient,
  Log,
  Random,
} from "./types.ts";
import {
  assertValidJsHost,
  clampSleepMs,
  createFetchHttpClient,
  createRandomFromFill,
  extractJs,
  type JsInput,
} from "./shared.ts";

export interface BrowserStdCaps {
  readonly clock: Clock;
  readonly random: Random;
  readonly log: Log;
  readonly http: HttpClient;
}

interface BrowserPerformance {
  now(): number;
}

interface BrowserCrypto {
  getRandomValues(array: Uint8Array): Uint8Array;
}

interface BrowserConsole {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

interface BrowserGlobalLike {
  readonly performance?: BrowserPerformance;
  readonly crypto?: BrowserCrypto;
  readonly console?: BrowserConsole;
  readonly setTimeout?: (cb: () => void, ms: number) => unknown;
}

const CRYPTO_CHUNK_BYTES = 65_536;

function getBrowserGlobal(): BrowserGlobalLike {
  return globalThis as unknown as BrowserGlobalLike;
}

export function createBrowserClock(jsOrHost: JsInput): Clock {
  extractJs(jsOrHost, "createBrowserClock");
  return {
    __triadCapability: true,
    nowMs(): number {
      return Date.now();
    },
    monotonicMs(): number {
      const perf = getBrowserGlobal().performance;
      if (perf && typeof perf.now === "function") {
        return perf.now();
      }
      return Date.now();
    },
    sleep(ms: number): Promise<void> {
      const delay = clampSleepMs(ms);
      return new Promise((resolve) => {
        const st = getBrowserGlobal().setTimeout;
        if (typeof st === "function") {
          st(resolve, delay);
        } else {
          resolve();
        }
      });
    },
  };
}

export function createBrowserRandom(jsOrHost: JsInput): Random {
  extractJs(jsOrHost, "createBrowserRandom");
  return createRandomFromFill((dst) => {
    const cr = getBrowserGlobal().crypto;
    if (!cr || typeof cr.getRandomValues !== "function") {
      trap("T006", "createBrowserRandom: global crypto.getRandomValues is unavailable");
    }
    for (let offset = 0; offset < dst.byteLength; offset += CRYPTO_CHUNK_BYTES) {
      const end = Math.min(offset + CRYPTO_CHUNK_BYTES, dst.byteLength);
      cr.getRandomValues(dst.subarray(offset, end));
    }
  });
}

export function createBrowserLog(jsOrHost: JsInput): Log {
  extractJs(jsOrHost, "createBrowserLog");
  return {
    __triadCapability: true,
    info(msg: string): void {
      getBrowserGlobal().console?.info(msg);
    },
    warn(msg: string): void {
      getBrowserGlobal().console?.warn(msg);
    },
    error(msg: string): void {
      getBrowserGlobal().console?.error(msg);
    },
  };
}

export function createBrowserHttpClient(jsOrHost: JsInput): HttpClient {
  return createFetchHttpClient(jsOrHost, "createBrowserHttpClient");
}

export function createBrowserStd(host: { readonly js: Js }): BrowserStdCaps {
  const js = assertValidJsHost(host, "createBrowserStd");
  return {
    clock: createBrowserClock(js),
    random: createBrowserRandom(js),
    log: createBrowserLog(js),
    http: createBrowserHttpClient(js),
  };
}
