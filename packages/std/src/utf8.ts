// Pure ES2024 UTF-8 codec so @kw4r3n/triad-std stays free of DOM (`TextEncoder`) and Node (`Buffer`) globals.
export function encodeUtf8(text: string): Uint8Array<ArrayBuffer> {
  const len = text.length;
  if (len === 0) return new Uint8Array(0);
  if (len >= 256) {
    const enc = getTextEncoder();
    if (enc !== undefined) {
      return enc.encode(text) as Uint8Array<ArrayBuffer>;
    }
  }
  const ascii = new Uint8Array(len);
  let i = 0;
  for (; i < len; i += 1) {
    const c = text.charCodeAt(i);
    if (c >= 0x80) break;
    ascii[i] = c;
  }
  if (i === len) return ascii;

  const out = new Uint8Array(i + (len - i) * 3);
  out.set(ascii.subarray(0, i), 0);
  let pos = i;
  for (; i < len; i += 1) {
    const c1 = text.charCodeAt(i);
    if (c1 < 0x80) {
      out[pos++] = c1;
    } else if (c1 < 0x800) {
      out[pos++] = 0xc0 | (c1 >> 6);
      out[pos++] = 0x80 | (c1 & 0x3f);
    } else if (c1 >= 0xd800 && c1 <= 0xdbff) {
      const c2 = i + 1 < len ? text.charCodeAt(i + 1) : 0;
      if (c2 >= 0xdc00 && c2 <= 0xdfff) {
        const cp = 0x10000 + ((c1 - 0xd800) << 10) + (c2 - 0xdc00);
        out[pos++] = 0xf0 | (cp >> 18);
        out[pos++] = 0x80 | ((cp >> 12) & 0x3f);
        out[pos++] = 0x80 | ((cp >> 6) & 0x3f);
        out[pos++] = 0x80 | (cp & 0x3f);
        i += 1;
      } else {
        out[pos++] = 0xef;
        out[pos++] = 0xbf;
        out[pos++] = 0xbd;
      }
    } else if (c1 >= 0xdc00 && c1 <= 0xdfff) {
      out[pos++] = 0xef;
      out[pos++] = 0xbf;
      out[pos++] = 0xbd;
    } else {
      out[pos++] = 0xe0 | (c1 >> 12);
      out[pos++] = 0x80 | ((c1 >> 6) & 0x3f);
      out[pos++] = 0x80 | (c1 & 0x3f);
    }
  }
  return pos === out.length ? out : out.slice(0, pos);
}

function decodeUtf8Core(bytes: Uint8Array, strict: boolean): string | undefined {
  const chunks: string[] = [];
  let units: number[] = [];
  const flushUnits = (): void => {
    if (units.length > 0) {
      chunks.push(String.fromCharCode(...units));
      units = [];
    }
  };
  const pushCodePoint = (cp: number): void => {
    if (cp <= 0xffff) {
      units.push(cp);
    } else {
      const adj = cp - 0x10000;
      units.push(0xd800 + (adj >> 10), 0xdc00 + (adj & 0x3ff));
    }
    if (units.length >= 4096) flushUnits();
  };

  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i] ?? 0;
    if (b0 < 0x80) {
      pushCodePoint(b0);
      i += 1;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      const b1 = bytes[i + 1] ?? -1;
      if (b1 >= 0x80 && b1 <= 0xbf) {
        pushCodePoint(((b0 & 0x1f) << 6) | (b1 & 0x3f));
        i += 2;
      } else {
        if (strict) return undefined;
        pushCodePoint(0xfffd);
        i += 1;
      }
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      const b1 = bytes[i + 1] ?? -1;
      const b1Min = b0 === 0xe0 ? 0xa0 : 0x80;
      const b1Max = b0 === 0xed ? 0x9f : 0xbf;
      if (b1 < b1Min || b1 > b1Max) {
        if (strict) return undefined;
        pushCodePoint(0xfffd);
        i += 1;
        continue;
      }
      const b2 = bytes[i + 2] ?? -1;
      if (b2 < 0x80 || b2 > 0xbf) {
        if (strict) return undefined;
        pushCodePoint(0xfffd);
        i += 2;
        continue;
      }
      pushCodePoint(((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f));
      i += 3;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      const b1 = bytes[i + 1] ?? -1;
      const b1Min = b0 === 0xf0 ? 0x90 : 0x80;
      const b1Max = b0 === 0xf4 ? 0x8f : 0xbf;
      if (b1 < b1Min || b1 > b1Max) {
        if (strict) return undefined;
        pushCodePoint(0xfffd);
        i += 1;
        continue;
      }
      const b2 = bytes[i + 2] ?? -1;
      if (b2 < 0x80 || b2 > 0xbf) {
        if (strict) return undefined;
        pushCodePoint(0xfffd);
        i += 2;
        continue;
      }
      const b3 = bytes[i + 3] ?? -1;
      if (b3 < 0x80 || b3 > 0xbf) {
        if (strict) return undefined;
        pushCodePoint(0xfffd);
        i += 3;
        continue;
      }
      pushCodePoint(((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f));
      i += 4;
    } else {
      if (strict) return undefined;
      pushCodePoint(0xfffd);
      i += 1;
    }
  }
  flushUnits();
  return chunks.join("");
}

interface TextDecoderLike {
  decode(input?: Uint8Array): string;
}

interface TextEncoderLike {
  encode(input?: string): Uint8Array;
}

type TextDecoderCtor = new (
  label?: string,
  options?: { readonly fatal?: boolean; readonly ignoreBOM?: boolean },
) => TextDecoderLike;

type TextEncoderCtor = new () => TextEncoderLike;

interface TextCodecGlobalLike {
  readonly TextDecoder?: TextDecoderCtor;
  readonly TextEncoder?: TextEncoderCtor;
}

let cachedDecoderCtor: TextDecoderCtor | undefined;
let cachedDecoderPermissive: TextDecoderLike | undefined;
let cachedDecoderStrict: TextDecoderLike | undefined;
let cachedEncoderCtor: TextEncoderCtor | undefined;
let cachedEncoder: TextEncoderLike | undefined;

function getTextEncoder(): TextEncoderLike | undefined {
  const ctor = (globalThis as unknown as TextCodecGlobalLike).TextEncoder;
  if (typeof ctor !== "function") return undefined;
  if (cachedEncoderCtor !== ctor) {
    cachedEncoderCtor = ctor;
    cachedEncoder = new ctor();
  }
  return cachedEncoder;
}

function getTextDecoder(strict: boolean): TextDecoderLike | undefined {
  const ctor = (globalThis as unknown as TextCodecGlobalLike).TextDecoder;
  if (typeof ctor !== "function") return undefined;
  if (cachedDecoderCtor !== ctor) {
    cachedDecoderCtor = ctor;
    cachedDecoderPermissive = new ctor("utf-8", { ignoreBOM: true, fatal: false });
    cachedDecoderStrict = new ctor("utf-8", { ignoreBOM: true, fatal: true });
  }
  return strict ? cachedDecoderStrict : cachedDecoderPermissive;
}

function canUseTextDecoder(bytes: Uint8Array): boolean {
  return typeof ArrayBuffer === "function" && bytes.buffer instanceof ArrayBuffer;
}

export function decodeUtf8(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  if (canUseTextDecoder(bytes)) {
    const dec = getTextDecoder(false);
    if (dec !== undefined) {
      return dec.decode(bytes);
    }
  }
  return decodeUtf8Core(bytes, false) ?? "";
}

export function decodeUtf8Strict(bytes: Uint8Array): string | undefined {
  if (bytes.length === 0) return "";
  if (canUseTextDecoder(bytes)) {
    const dec = getTextDecoder(true);
    if (dec !== undefined) {
      try {
        return dec.decode(bytes);
      } catch {
        return undefined;
      }
    }
  }
  return decodeUtf8Core(bytes, true);
}

/** `[managed]` Pure UTF-8 encoder/decoder safe without ambient `TextEncoder` or `Buffer`. */
export const Utf8 = {
  encode: encodeUtf8,
  decode: decodeUtf8,
  decodeStrict: decodeUtf8Strict,
} as const;
