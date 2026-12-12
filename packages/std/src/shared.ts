import { Result, isTrap, trap, type Js } from "@kw4r3n/triad-core";
import type {
  HttpClient,
  HttpHeaders,
  HttpMethod,
  HttpRequest,
  HttpResponse,
  IoError,
} from "./types.ts";
import { decodeUtf8 } from "./utf8.ts";

export const MAX_TIMEOUT_MS = 2_147_483_647;

export type JsInput = Js | { readonly js: Js };

export function setSafeRecordProp(obj: Record<string, string>, key: string, value: string): void {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

export function normalizeHttpHeaders(headers: HttpHeaders | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (headers === undefined) return out;
  for (const [k, v] of Object.entries(headers)) {
    setSafeRecordProp(out, k.toLowerCase(), v);
  }
  return out;
}

export interface NormalizedHttpRequest {
  readonly req: HttpRequest;
  readonly method: HttpMethod;
}

export function normalizeHttpRequest(
  input: string | HttpRequest,
): Result<NormalizedHttpRequest, IoError> {
  const req: HttpRequest = typeof input === "string" ? { url: input } : input;
  if (req.url.length === 0) {
    return Result.err({ code: "EINVAL", message: "HttpClient.fetch: empty url" });
  }
  if (req.timeoutMs !== undefined && (!Number.isFinite(req.timeoutMs) || req.timeoutMs < 0)) {
    return Result.err({
      code: "EINVAL",
      message: `HttpClient.fetch: invalid timeoutMs ${req.timeoutMs}`,
    });
  }
  const method: HttpMethod = req.method ?? "GET";
  if (req.body !== undefined && (method === "GET" || method === "HEAD")) {
    return Result.err({
      code: "EINVAL",
      message: `HttpClient.fetch: ${method} request cannot have a body`,
    });
  }
  return Result.ok({ req, method });
}

export function assertValidJs(js: Js, caller: string): void {
  const raw: unknown = js;
  if (
    typeof raw !== "object" ||
    raw === null ||
    !("__triadJs" in raw) ||
    raw.__triadJs !== true ||
    !("try" in raw) ||
    typeof raw.try !== "function" ||
    !("tryAsync" in raw) ||
    typeof raw.tryAsync !== "function"
  ) {
    trap("T003", `${caller}: expected valid Js capability`);
  }
}

export function assertValidJsHost(host: { readonly js: Js }, caller: string): Js {
  const raw: unknown = host;
  if (typeof raw !== "object" || raw === null) {
    trap("T003", `${caller}: expected host object with valid Js capability`);
  }
  assertValidJs(host.js, caller);
  return host.js;
}

export function extractJs(jsOrHost: JsInput, caller: string): Js {
  const raw: unknown = jsOrHost;
  if (typeof raw === "object" && raw !== null && "js" in raw && !("__triadJs" in raw)) {
    return assertValidJsHost(raw as { readonly js: Js }, caller);
  }
  assertValidJs(jsOrHost as Js, caller);
  return jsOrHost as Js;
}

export function errorToIoError(e: unknown): IoError {
  if (typeof e === "object" && e !== null) {
    let code =
      "code" in e && typeof e.code === "string" && e.code.length > 0 ? e.code : undefined;
    if (code === undefined && "cause" in e && typeof e.cause === "object" && e.cause !== null) {
      const cause = e.cause;
      if ("code" in cause && typeof cause.code === "string" && cause.code.length > 0) {
        code = cause.code;
      } else if ("errors" in cause && Array.isArray(cause.errors) && cause.errors.length > 0) {
        const first: unknown = cause.errors[0];
        if (
          typeof first === "object" &&
          first !== null &&
          "code" in first &&
          typeof first.code === "string" &&
          first.code.length > 0
        ) {
          code = first.code;
        }
      }
    }
    if (
      code === undefined &&
      "name" in e &&
      typeof e.name === "string" &&
      e.name.length > 0 &&
      e.name !== "Error"
    ) {
      code = e.name;
    }
    const message = "message" in e && typeof e.message === "string" ? e.message : String(e);
    return { code: code ?? "EIO", message };
  }
  return { code: "EIO", message: String(e) };
}

interface FetchHeadersLike {
  forEach?(cb: (value: string, key: string) => void): void;
  entries?(): Iterable<[string, string]>;
}

interface FetchResponseLike {
  readonly status: number;
  readonly headers: FetchHeadersLike;
  arrayBuffer(): Promise<ArrayBuffer>;
}

interface FetchAbortControllerLike {
  readonly signal: unknown;
  abort(): void;
}

interface FetchInitLike {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array<ArrayBuffer>;
  signal?: unknown;
}

interface FetchGlobalLike {
  readonly fetch?: (input: string, init?: FetchInitLike) => Promise<FetchResponseLike>;
  readonly AbortController?: new () => FetchAbortControllerLike;
  readonly setTimeout?: (cb: () => void, ms: number) => unknown;
  readonly clearTimeout?: (id: unknown) => void;
}

function extractFetchHeaders(raw: FetchHeadersLike | undefined): Record<string, string> {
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

export function createFetchHttpClient(jsOrHost: JsInput, caller: string): HttpClient {
  extractJs(jsOrHost, caller);
  return {
    __triadCapability: true,
    __triadHttpClient: true,
    async fetch(req: string | HttpRequest): Promise<Result<HttpResponse, IoError>> {
      const norm = normalizeHttpRequest(req);
      if (norm.kind === "err") return norm;
      const { req: r, method } = norm.value;

      const g = globalThis as unknown as FetchGlobalLike;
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

      const init: FetchInitLike = {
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
        const headers = extractFetchHeaders(resp.headers);
        return Result.ok({
          status: resp.status,
          headers,
          body: bytes,
          text(): string {
            return decodeUtf8(bytes);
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
