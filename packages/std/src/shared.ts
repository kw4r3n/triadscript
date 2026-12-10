import { Result, trap, type Js } from "@kw4r3n/triad-core";
import type { HttpHeaders, HttpMethod, HttpRequest, IoError } from "./types.ts";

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
