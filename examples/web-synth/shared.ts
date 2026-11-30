import { Result } from "@kw4r3n/triad-core";
import {
  Json,
  Url,
  type Fs,
  type HttpHandler,
  type HttpHeaders,
  type HttpResponseInit,
  type IncomingHttpRequest,
} from "@kw4r3n/triad-std";

export type SynthWaveform = "sine" | "triangle";

export interface SynthPreset {
  readonly waveform: SynthWaveform;
  readonly freqHz: number;
  readonly gain: number;
  readonly sampleRate: number;
}

export const DEFAULT_SYNTH_PRESET: SynthPreset = {
  waveform: "sine",
  freqHz: 440,
  gain: 0.35,
  sampleRate: 48000,
};

export const MIN_FREQ_HZ = 20;
export const MAX_FREQ_HZ = 20000;
export const MIN_GAIN = 0;
export const MAX_GAIN = 4;
export const MIN_SAMPLE_RATE = 8000;
export const MAX_SAMPLE_RATE = 192000;

export function isSynthWaveform(value: unknown): value is SynthWaveform {
  return value === "sine" || value === "triangle";
}

export function validateSynthPreset(raw: unknown): Result<SynthPreset, string> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return Result.err("preset must be a JSON object");
  }
  const waveform = "waveform" in raw ? raw.waveform : undefined;
  if (!isSynthWaveform(waveform)) {
    return Result.err("waveform must be 'sine' or 'triangle'");
  }
  const freqHz = "freqHz" in raw ? raw.freqHz : undefined;
  if (
    typeof freqHz !== "number" ||
    !Number.isFinite(freqHz) ||
    freqHz < MIN_FREQ_HZ ||
    freqHz > MAX_FREQ_HZ
  ) {
    return Result.err(`freqHz must be finite in [${MIN_FREQ_HZ}, ${MAX_FREQ_HZ}]`);
  }
  const gain = "gain" in raw ? raw.gain : undefined;
  if (
    typeof gain !== "number" ||
    !Number.isFinite(gain) ||
    gain < MIN_GAIN ||
    gain > MAX_GAIN
  ) {
    return Result.err(`gain must be finite in [${MIN_GAIN}, ${MAX_GAIN}]`);
  }
  const sampleRate = "sampleRate" in raw ? raw.sampleRate : undefined;
  if (
    typeof sampleRate !== "number" ||
    !Number.isFinite(sampleRate) ||
    sampleRate < MIN_SAMPLE_RATE ||
    sampleRate > MAX_SAMPLE_RATE
  ) {
    return Result.err(`sampleRate must be finite in [${MIN_SAMPLE_RATE}, ${MAX_SAMPLE_RATE}]`);
  }
  return Result.ok({ waveform, freqHz, gain, sampleRate });
}

export function parseSynthPreset(rawJson: string): Result<SynthPreset, string> {
  const parsed = Json.parse(rawJson);
  if (parsed.kind === "err") {
    return Result.err(`invalid JSON: ${parsed.error.message}`);
  }
  return validateSynthPreset(parsed.value);
}

export function formatPresetJson(preset: SynthPreset): Result<string, string> {
  const valid = validateSynthPreset(preset);
  if (valid.kind === "err") {
    return valid;
  }
  const encoded = Json.stringify(valid.value);
  if (encoded.kind === "err") {
    return Result.err(encoded.error.message);
  }
  return Result.ok(encoded.value);
}

export function contentTypeForPath(filePath: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".html")) return "text/html; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript; charset=utf-8";
  if (lower.endsWith(".wasm")) return "application/wasm";
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  return "application/octet-stream";
}

function hasUnsafeEncodedChars(raw: string): boolean {
  const lower = raw.toLowerCase();
  return (
    lower.includes("\\") ||
    lower.includes("\0") ||
    lower.includes("%2e") ||
    lower.includes("%2f") ||
    lower.includes("%5c") ||
    lower.includes("%00")
  );
}

function trimTrailingSlash(dir: string): string {
  if (dir.length <= 1) return dir;
  let end = dir.length;
  while (end > 1 && dir.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return dir.slice(0, end);
}

function resolveSafeStaticPath(staticDir: string, reqPath: string): Result<string, number> {
  if (reqPath.length === 0 || !reqPath.startsWith("/") || hasUnsafeEncodedChars(reqPath)) {
    return Result.err(403);
  }
  const effectivePath = reqPath === "/" ? "/index.html" : reqPath;
  const parts = effectivePath.split("/");
  const cleanSegments: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i] ?? "";
    if (seg === "") {
      if (i === 0) continue;
      return Result.err(403);
    }
    if (seg === "." || seg === ".." || seg.includes("\\") || seg.includes("\0")) {
      return Result.err(403);
    }
    cleanSegments.push(seg);
  }
  if (cleanSegments.length === 0) {
    return Result.err(404);
  }
  const baseDir = trimTrailingSlash(staticDir);
  const sep = baseDir === "/" ? "" : "/";
  return Result.ok(`${baseDir}${sep}${cleanSegments.join("/")}`);
}

function parseRequestPath(req: IncomingHttpRequest): Result<string, number> {
  const rawUrl = req.url.length > 0 ? req.url : "/";
  const candidate = rawUrl.includes("://")
    ? rawUrl
    : `http://synth.local${rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`}`;
  const parsed = Url.parse(candidate);
  if (parsed.kind === "err") {
    return Result.err(400);
  }
  return Result.ok(parsed.value.path);
}

function makeHeaders(extra: Readonly<Record<string, string>>, coiHeaders: boolean): HttpHeaders {
  if (!coiHeaders) {
    return extra;
  }
  return {
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-embedder-policy": "require-corp",
    ...extra,
  };
}

function jsonResponse(
  status: number,
  body: string,
  coiHeaders: boolean,
  extraHeaders?: Readonly<Record<string, string>>,
): HttpResponseInit {
  return {
    status,
    headers: makeHeaders(
      {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        ...(extraHeaders ?? {}),
      },
      coiHeaders,
    ),
    body,
  };
}

export interface SynthAppHandlerOptions {
  readonly fs: Fs;
  readonly staticDir: string;
  readonly initialPreset?: SynthPreset;
  readonly coiHeaders?: boolean;
}

export function createSynthAppHandler(opts: SynthAppHandlerOptions): HttpHandler {
  const coiHeaders = opts.coiHeaders !== false;
  let currentPreset: SynthPreset = DEFAULT_SYNTH_PRESET;
  if (opts.initialPreset !== undefined) {
    const initCheck = validateSynthPreset(opts.initialPreset);
    if (initCheck.kind === "ok") {
      currentPreset = initCheck.value;
    }
  }

  return (req: IncomingHttpRequest): HttpResponseInit => {
    const pathRes = parseRequestPath(req);
    if (pathRes.kind === "err") {
      return {
        status: pathRes.error,
        headers: makeHeaders({ "content-type": "text/plain; charset=utf-8" }, coiHeaders),
        body: "Bad Request",
      };
    }
    const path = pathRes.value;
    const method = req.method.toUpperCase();

    if (path === "/api/preset") {
      if (method === "GET") {
        const formatted = formatPresetJson(currentPreset);
        if (formatted.kind === "err") {
          return jsonResponse(500, '{"error":"failed to format preset"}', coiHeaders);
        }
        return jsonResponse(200, formatted.value, coiHeaders);
      }
      if (method === "POST") {
        const parsed = parseSynthPreset(req.text());
        if (parsed.kind === "err") {
          const errJson = Json.stringify({ error: parsed.error });
          const body = errJson.kind === "ok" ? errJson.value : '{"error":"invalid preset"}';
          return jsonResponse(400, body, coiHeaders);
        }
        currentPreset = parsed.value;
        const formatted = formatPresetJson(currentPreset);
        if (formatted.kind === "err") {
          return jsonResponse(500, '{"error":"failed to format preset"}', coiHeaders);
        }
        return jsonResponse(200, formatted.value, coiHeaders);
      }
      return jsonResponse(405, '{"error":"method not allowed"}', coiHeaders, {
        allow: "GET, POST",
      });
    }

    if (method !== "GET" && method !== "HEAD") {
      return {
        status: 405,
        headers: makeHeaders(
          { "content-type": "text/plain; charset=utf-8", allow: "GET, HEAD" },
          coiHeaders,
        ),
        body: "Method Not Allowed",
      };
    }

    const safePathRes = resolveSafeStaticPath(opts.staticDir, path);
    if (safePathRes.kind === "err") {
      return {
        status: safePathRes.error,
        headers: makeHeaders({ "content-type": "text/plain; charset=utf-8" }, coiHeaders),
        body: safePathRes.error === 403 ? "Forbidden" : "Not Found",
      };
    }
    const targetPath = safePathRes.value;
    const statRes = opts.fs.stat(targetPath);
    if (statRes.kind === "err" || statRes.value.kind !== "file") {
      return {
        status: 404,
        headers: makeHeaders({ "content-type": "text/plain; charset=utf-8" }, coiHeaders),
        body: "Not Found",
      };
    }
    const readRes = opts.fs.readBytes(targetPath);
    if (readRes.kind === "err") {
      return {
        status: 404,
        headers: makeHeaders({ "content-type": "text/plain; charset=utf-8" }, coiHeaders),
        body: "Not Found",
      };
    }
    return {
      status: 200,
      headers: makeHeaders({ "content-type": contentTypeForPath(targetPath) }, coiHeaders),
      body: method === "HEAD" ? new Uint8Array(0) : readRes.value,
    };
  };
}
