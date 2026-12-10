import { Result, isTrap, trap, type Js } from "@kw4r3n/triad-core";
import type {
  Clock,
  HttpClient,
  HttpRequest,
  HttpResponse,
  IoError,
  Log,
  Random,
} from "./types.ts";
import {
  assertValidJsHost,
  errorToIoError,
  extractJs,
  normalizeHttpRequest,
  setSafeRecordProp,
  type JsInput,
} from "./shared.ts";
import { decodeUtf8 } from "./utf8.ts";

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

interface BrowserHeadersLike {
  forEach?(cb: (value: string, key: string) => void): void;
  entries?(): Iterable<[string, string]>;
}

interface BrowserFetchResponseLike {
  readonly status: number;
  readonly headers: BrowserHeadersLike;
  arrayBuffer(): Promise<ArrayBuffer>;
}

interface BrowserAbortControllerLike {
  readonly signal: unknown;
  abort(): void;
}

interface BrowserFetchInitLike {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array<ArrayBuffer>;
  signal?: unknown;
}

type BrowserFetchFn = (
  input: string,
  init?: BrowserFetchInitLike,
) => Promise<BrowserFetchResponseLike>;

interface BrowserTextDecoderLike {
  decode(input?: Uint8Array): string;
}

interface BrowserGlobalLike {
  readonly performance?: BrowserPerformance;
  readonly crypto?: BrowserCrypto;
  readonly console?: BrowserConsole;
  readonly fetch?: BrowserFetchFn;
  readonly AbortController?: new () => BrowserAbortControllerLike;
  readonly TextDecoder?: new (
    label?: string,
    options?: { readonly ignoreBOM?: boolean },
  ) => BrowserTextDecoderLike;
  readonly setTimeout?: (cb: () => void, ms: number) => unknown;
  readonly clearTimeout?: (id: unknown) => void;
}

const MAX_TIMEOUT_MS = 2_147_483_647;
const CRYPTO_CHUNK_BYTES = 65_536;

let cachedTextDecoderCtor: BrowserGlobalLike["TextDecoder"];
let cachedTextDecoder: BrowserTextDecoderLike | undefined;

function getBrowserGlobal(): BrowserGlobalLike {
  return globalThis as unknown as BrowserGlobalLike;
}

function decodeResponseUtf8(bytes: Uint8Array): string {
  const ctor = getBrowserGlobal().TextDecoder;
  if (typeof ctor === "function") {
    if (cachedTextDecoderCtor !== ctor) {
      cachedTextDecoderCtor = ctor;
      cachedTextDecoder = new ctor("utf-8", { ignoreBOM: true });
    }
    return cachedTextDecoder!.decode(bytes);
  }
  return decodeUtf8(bytes);
}

function readU32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset]! |
      (buf[offset + 1]! << 8) |
      (buf[offset + 2]! << 16) |
      (buf[offset + 3]! << 24)) >>>
    0
  );
}

function extractHeaders(raw: BrowserHeadersLike | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  if (typeof raw.forEach === "function") {
    raw.forEach((value, key) => {
      setSafeRecordProp(out, key.toLowerCase(), value);
    });
    return out;
  }
  if (typeof raw.entries === "function") {
    for (const [key, value] of raw.entries()) {
      setSafeRecordProp(out, key.toLowerCase(), value);
    }
    return out;
  }
  for (const [key, value] of Object.entries(raw as unknown as Record<string, unknown>)) {
    if (typeof value === "string") {
      setSafeRecordProp(out, key.toLowerCase(), value);
    }
  }
  return out;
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
      const delay = Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_TIMEOUT_MS) : 0;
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
  const getRandomBytes = (dst: Uint8Array): void => {
    const cr = getBrowserGlobal().crypto;
    if (!cr || typeof cr.getRandomValues !== "function") {
      trap("T006", "createBrowserRandom: global crypto.getRandomValues is unavailable");
    }
    for (let offset = 0; offset < dst.byteLength; offset += CRYPTO_CHUNK_BYTES) {
      const end = Math.min(offset + CRYPTO_CHUNK_BYTES, dst.byteLength);
      cr.getRandomValues(dst.subarray(offset, end));
    }
  };
  return {
    __triadCapability: true,
    nextF64(): number {
      const buf = new Uint8Array(8);
      getRandomBytes(buf);
      const hi = readU32LE(buf, 0) >>> 5;
      const lo = readU32LE(buf, 4) >>> 6;
      return (hi * 67_108_864 + lo) / 9_007_199_254_740_992;
    },
    nextU32(): number {
      const buf = new Uint8Array(4);
      getRandomBytes(buf);
      return readU32LE(buf, 0);
    },
    fillBytes(dst: Uint8Array): void {
      if (dst.byteLength > 0) {
        getRandomBytes(dst);
      }
    },
  };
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

export function createFetchHttpClient(jsOrHost: JsInput, caller: string): HttpClient {
  extractJs(jsOrHost, caller);
  return {
    __triadCapability: true,
    __triadHttpClient: true,
    async fetch(req: string | HttpRequest): Promise<Result<HttpResponse, IoError>> {
      const norm = normalizeHttpRequest(req);
      if (norm.kind === "err") return norm;
      const { req: r, method } = norm.value;

      const g = getBrowserGlobal();
      if (typeof g.fetch !== "function") {
        return Result.err({
          code: "ENOTSUP",
          message: "HttpClient.fetch: global fetch is unavailable",
        });
      }

      let timedOut = false;
      let timer: unknown;
      const controller =
        typeof g.AbortController === "function" ? new g.AbortController() : undefined;
      if (r.timeoutMs !== undefined && controller !== undefined && typeof g.setTimeout === "function") {
        const delay = Math.min(MAX_TIMEOUT_MS, Math.trunc(r.timeoutMs));
        timer = g.setTimeout(() => {
          timer = undefined;
          timedOut = true;
          controller.abort();
        }, delay);
      }

      const init: BrowserFetchInitLike = {
        method,
      };
      if (r.headers !== undefined) {
        init.headers = { ...r.headers };
      }
      if (r.body !== undefined) {
        init.body = typeof r.body === "string" ? r.body : new Uint8Array(r.body);
      }
      if (controller !== undefined) {
        init.signal = controller.signal;
      }

      try {
        const resp = await g.fetch(r.url, init);
        const bytes = new Uint8Array(await resp.arrayBuffer());
        const headers = extractHeaders(resp.headers);
        return Result.ok({
          status: resp.status,
          headers,
          body: bytes,
          text(): string {
            return decodeResponseUtf8(bytes);
          },
        });
      } catch (e) {
        if (isTrap(e)) throw e;
        if (timedOut) {
          return Result.err({
            code: "ETIMEDOUT",
            message: `HttpClient.fetch: timed out after ${r.timeoutMs}ms`,
          });
        }
        return Result.err(errorToIoError(e));
      } finally {
        if (timer !== undefined && typeof g.clearTimeout === "function") {
          g.clearTimeout(timer);
        }
      }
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
