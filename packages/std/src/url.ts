import { Result } from "@kw4r3n/triad-core";
import { setSafeRecordProp } from "./shared.ts";
import type { UrlError, UrlParts } from "./types.ts";
import { decodeUtf8, decodeUtf8Strict, encodeUtf8 } from "./utf8.ts";

const HEX_CHARS = "0123456789ABCDEF";

function isUnreservedByte(b: number): boolean {
  return (
    (b >= 0x41 && b <= 0x5a) || // A-Z
    (b >= 0x61 && b <= 0x7a) || // a-z
    (b >= 0x30 && b <= 0x39) || // 0-9
    b === 0x2d || // -
    b === 0x5f || // _
    b === 0x2e || // .
    b === 0x7e // ~
  );
}

function hexVal(cc: number): number {
  if (cc >= 0x30 && cc <= 0x39) return cc - 0x30;
  if (cc >= 0x41 && cc <= 0x46) return cc - 0x37;
  if (cc >= 0x61 && cc <= 0x66) return cc - 0x57;
  return -1;
}

function percentEncode(text: string): string {
  const bytes = encodeUtf8(text);
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i] ?? 0;
    if (isUnreservedByte(b)) {
      out += String.fromCharCode(b);
    } else {
      out += `%${HEX_CHARS[(b >> 4) & 0xf] ?? "0"}${HEX_CHARS[b & 0xf] ?? "0"}`;
    }
  }
  return out;
}

function percentDecode(raw: string, plusAsSpace: boolean): string {
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? "";
    if (plusAsSpace && ch === "+") {
      bytes.push(0x20);
    } else if (ch === "%" && i + 2 < raw.length) {
      const hi = hexVal(raw.charCodeAt(i + 1));
      const lo = hexVal(raw.charCodeAt(i + 2));
      if (hi >= 0 && lo >= 0) {
        bytes.push((hi << 4) | lo);
        i += 2;
        continue;
      }
      bytes.push(0x25);
    } else {
      const code = raw.charCodeAt(i);
      if (code < 0x80) {
        bytes.push(code);
      } else {
        const sub =
          code >= 0xd800 && code <= 0xdbff && i + 1 < raw.length
            ? raw.slice(i, i + 2)
            : raw.slice(i, i + 1);
        const encoded = encodeUtf8(sub);
        for (let j = 0; j < encoded.length; j += 1) {
          bytes.push(encoded[j] ?? 0);
        }
        if (sub.length === 2) i += 1;
      }
    }
  }
  return decodeUtf8(new Uint8Array(bytes));
}

function urlErr(input: string, message: string): Result<never, UrlError> {
  return Result.err({ message, input });
}

function hasControlOrSpace(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f) return true;
  }
  return false;
}

function parseAuthority(
  authority: string,
  rawInput: string,
): Result<{ readonly host: string; readonly port?: number }, UrlError> {
  if (authority.length === 0) {
    return urlErr(rawInput, "Url.parse: missing host");
  }
  if (authority.includes("@")) {
    return urlErr(rawInput, "Url.parse: userinfo '@' in authority is not supported");
  }

  let host: string;
  let portStr: string | undefined;

  if (authority.startsWith("[")) {
    const closeIdx = authority.indexOf("]");
    if (closeIdx < 0) {
      return urlErr(rawInput, "Url.parse: unclosed IPv6 host bracket '['");
    }
    host = authority.slice(0, closeIdx + 1).toLowerCase();
    if (host.length <= 2) {
      return urlErr(rawInput, "Url.parse: empty IPv6 host");
    }
    const rest = authority.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(":")) {
        return urlErr(rawInput, "Url.parse: unexpected characters after IPv6 host");
      }
      portStr = rest.slice(1);
    }
  } else {
    const colonIdx = authority.indexOf(":");
    if (colonIdx >= 0) {
      if (authority.indexOf(":", colonIdx + 1) >= 0) {
        return urlErr(rawInput, "Url.parse: multiple ':' in non-bracketed host");
      }
      host = authority.slice(0, colonIdx).toLowerCase();
      portStr = authority.slice(colonIdx + 1);
    } else {
      host = authority.toLowerCase();
    }
    if (host.includes("[") || host.includes("]")) {
      return urlErr(rawInput, "Url.parse: unexpected bracket in host");
    }
  }

  if (host.length === 0) {
    return urlErr(rawInput, "Url.parse: empty host");
  }

  if (portStr !== undefined) {
    if (portStr.length === 0 || !/^[0-9]+$/.test(portStr)) {
      return urlErr(rawInput, `Url.parse: invalid port '${portStr}'`);
    }
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      return urlErr(rawInput, `Url.parse: port out of range '${portStr}'`);
    }
    return Result.ok({ host, port });
  }

  return Result.ok({ host });
}

function normalizeDotSegments(rawPath: string): string {
  const leadingSlash = rawPath.startsWith("/");
  const parts = rawPath.split("/");
  const lastSeg = parts[parts.length - 1] ?? "";
  const trailingSlash =
    (rawPath.endsWith("/") && rawPath.length > 1) || lastSeg === "." || lastSeg === "..";
  const stack: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const seg = parts[i] ?? "";
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(seg);
    }
  }
  let out = (leadingSlash ? "/" : "") + stack.join("/");
  if (out.length === 0) return "/";
  if (trailingSlash && !out.endsWith("/")) out += "/";
  return out;
}

function buildUrlParts(
  scheme: string,
  host: string,
  port: number | undefined,
  path: string,
  query: string | undefined,
  fragment: string | undefined,
): UrlParts {
  const out: {
    scheme: string;
    host: string;
    port?: number;
    path: string;
    query?: string;
    fragment?: string;
  } = {
    scheme,
    host,
    path,
  };
  if (port !== undefined) out.port = port;
  if (query !== undefined && query.length > 0) out.query = query;
  if (fragment !== undefined && fragment.length > 0) out.fragment = fragment;
  return out;
}

/** `[managed]` Pure URL helpers (no ambient `URL` global); `parse` returns `Result<UrlParts, UrlError>`. */
export const Url = {
  /** Parses an absolute `scheme://...` URL; rejects whitespace/control characters. */
  parse(raw: string): Result<UrlParts, UrlError> {
    if (raw.length === 0 || hasControlOrSpace(raw)) {
      return urlErr(raw, "Url.parse: URL must be non-empty without whitespace or control characters");
    }

    const schemeSep = raw.indexOf("://");
    if (schemeSep <= 0) {
      return urlErr(raw, "Url.parse: missing 'scheme://' prefix");
    }
    const rawScheme = raw.slice(0, schemeSep);
    if (!/^[A-Za-z][A-Za-z0-9+.-]*$/.test(rawScheme)) {
      return urlErr(raw, `Url.parse: invalid scheme '${rawScheme}'`);
    }
    const scheme = rawScheme.toLowerCase();

    const afterScheme = raw.slice(schemeSep + 3);
    const hashIdx = afterScheme.indexOf("#");
    const fragment = hashIdx >= 0 ? afterScheme.slice(hashIdx + 1) : undefined;
    const beforeHash = hashIdx >= 0 ? afterScheme.slice(0, hashIdx) : afterScheme;

    const qIdx = beforeHash.indexOf("?");
    const query = qIdx >= 0 ? beforeHash.slice(qIdx + 1) : undefined;
    const beforeQuery = qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash;

    const slashIdx = beforeQuery.indexOf("/");
    const authority = slashIdx >= 0 ? beforeQuery.slice(0, slashIdx) : beforeQuery;
    const path = slashIdx >= 0 ? beforeQuery.slice(slashIdx) : "/";

    const authRes = parseAuthority(authority, raw);
    if (authRes.kind === "err") return authRes;

    return Result.ok(
      buildUrlParts(scheme, authRes.value.host, authRes.value.port, path, query, fragment),
    );
  },

  /** Serializes `UrlParts` back to a URL string. */
  format(parts: UrlParts): string {
    const scheme = parts.scheme.toLowerCase();
    const host =
      parts.host.includes(":") && !parts.host.startsWith("[") ? `[${parts.host}]` : parts.host;
    const portPart = parts.port !== undefined ? `:${parts.port}` : "";
    const path =
      parts.path.length === 0
        ? "/"
        : parts.path.startsWith("/")
          ? parts.path
          : `/${parts.path}`;
    const rawQuery =
      parts.query !== undefined && parts.query.startsWith("?")
        ? parts.query.slice(1)
        : parts.query;
    const queryPart = rawQuery !== undefined && rawQuery.length > 0 ? `?${rawQuery}` : "";
    const rawFrag =
      parts.fragment !== undefined && parts.fragment.startsWith("#")
        ? parts.fragment.slice(1)
        : parts.fragment;
    const fragPart = rawFrag !== undefined && rawFrag.length > 0 ? `#${rawFrag}` : "";
    return `${scheme}://${host}${portPart}${path}${queryPart}${fragPart}`;
  },

  /** Parses a query string into a key/value record. */
  parseQuery(query: string): Record<string, string> {
    const out: Record<string, string> = {};
    const trimmed = query.startsWith("?") ? query.slice(1) : query;
    if (trimmed.length === 0) return out;
    const pairs = trimmed.split("&");
    for (let i = 0; i < pairs.length; i += 1) {
      const part = pairs[i] ?? "";
      if (part.length === 0) continue;
      const eqIdx = part.indexOf("=");
      if (eqIdx < 0) {
        setSafeRecordProp(out, percentDecode(part, true), "");
      } else {
        const key = percentDecode(part.slice(0, eqIdx), true);
        const val = percentDecode(part.slice(eqIdx + 1), true);
        setSafeRecordProp(out, key, val);
      }
    }
    return out;
  },

  /** Serializes a key/value record into a query string. */
  formatQuery(params: Readonly<Record<string, string>>): string {
    const entries = Object.entries(params);
    if (entries.length === 0) return "";
    const parts: string[] = [];
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry === undefined) continue;
      parts.push(`${percentEncode(entry[0])}=${percentEncode(entry[1])}`);
    }
    return parts.join("&");
  },

  /** Percent-encodes a URL component per RFC 3986 unreserved characters (`A-Za-z0-9-_.~`). */
  encodeComponent(text: string): string {
    return percentEncode(text);
  },

  /** Decodes a percent-encoded URL component using strict UTF-8; never throws (`+` is preserved). */
  decodeComponent(raw: string): Result<string, UrlError> {
    let out = "";
    let i = 0;
    const len = raw.length;
    while (i < len) {
      const pctIdx = raw.indexOf("%", i);
      if (pctIdx < 0) {
        out += raw.slice(i);
        break;
      }
      if (pctIdx > i) {
        out += raw.slice(i, pctIdx);
      }
      const bytes: number[] = [];
      let j = pctIdx;
      while (j < len && raw.charCodeAt(j) === 0x25) {
        if (j + 2 >= len) {
          return urlErr(raw, "Url.decodeComponent: malformed percent-escape sequence");
        }
        const hi = hexVal(raw.charCodeAt(j + 1));
        const lo = hexVal(raw.charCodeAt(j + 2));
        if (hi < 0 || lo < 0) {
          return urlErr(raw, "Url.decodeComponent: malformed percent-escape sequence");
        }
        bytes.push((hi << 4) | lo);
        j += 3;
      }
      const decoded = decodeUtf8Strict(new Uint8Array(bytes));
      if (decoded === undefined) {
        return urlErr(raw, "Url.decodeComponent: invalid UTF-8 percent-escape sequence");
      }
      out += decoded;
      i = j;
    }
    return Result.ok(out);
  },

  resolve(base: string, relative: string): Result<string, UrlError> {
    if (hasControlOrSpace(relative)) {
      return urlErr(
        relative,
        "Url.resolve: relative URL must not contain whitespace or control characters",
      );
    }
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(relative)) {
      const abs = Url.parse(relative);
      if (abs.kind === "err") return abs;
      return Result.ok(Url.format(abs.value));
    }
    const baseParsed = Url.parse(base);
    if (baseParsed.kind === "err") return baseParsed;
    const bp = baseParsed.value;
    if (relative.length === 0) {
      return Result.ok(
        Url.format(buildUrlParts(bp.scheme, bp.host, bp.port, bp.path, bp.query, undefined)),
      );
    }
    if (relative.startsWith("//")) {
      const combined = Url.parse(`${bp.scheme}:${relative}`);
      if (combined.kind === "err") return combined;
      return Result.ok(Url.format(combined.value));
    }
    if (relative.startsWith("#")) {
      return Result.ok(
        Url.format(buildUrlParts(bp.scheme, bp.host, bp.port, bp.path, bp.query, relative.slice(1))),
      );
    }
    if (relative.startsWith("?")) {
      const hashIdx = relative.indexOf("#");
      const q = hashIdx >= 0 ? relative.slice(1, hashIdx) : relative.slice(1);
      const frag = hashIdx >= 0 ? relative.slice(hashIdx + 1) : undefined;
      return Result.ok(Url.format(buildUrlParts(bp.scheme, bp.host, bp.port, bp.path, q, frag)));
    }

    const hashIdx = relative.indexOf("#");
    const frag = hashIdx >= 0 ? relative.slice(hashIdx + 1) : undefined;
    const beforeHash = hashIdx >= 0 ? relative.slice(0, hashIdx) : relative;
    const qIdx = beforeHash.indexOf("?");
    const query = qIdx >= 0 ? beforeHash.slice(qIdx + 1) : undefined;
    const relPath = qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash;

    let mergedPath: string;
    if (relPath.startsWith("/")) {
      mergedPath = normalizeDotSegments(relPath);
    } else {
      const lastSlash = bp.path.lastIndexOf("/");
      const baseDir = lastSlash >= 0 ? bp.path.slice(0, lastSlash + 1) : "/";
      mergedPath = normalizeDotSegments(`${baseDir}${relPath}`);
    }

    return Result.ok(Url.format(buildUrlParts(bp.scheme, bp.host, bp.port, mergedPath, query, frag)));
  },
};
