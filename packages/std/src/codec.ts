import { Result } from "@kw4r3n/triad-core";
import type { CompressOptions, DecompressOptions, HashAlgorithm, IoError } from "./types.ts";
import { encodeUtf8 } from "./utf8.ts";

export function toBytesInput(data: Uint8Array | string): Uint8Array {
  return typeof data === "string" ? encodeUtf8(data) : data;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr32 = (x: number, n: number): number => (x >>> n) | (x << (32 - n));
const rotl32 = (x: number, n: number): number => (x << n) | (x >>> (32 - n));

/** Pure-TS FIPS 180-4 SHA-256 digest (used by `FakeHash`). */
export function sha256Bytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
  const len = input.byteLength;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(input);
  buf[len] = 0x80;
  const bitLen = BigInt(len) * 8n;
  const dv = new DataView(buf.buffer);
  dv.setUint32(paddedLen - 8, Number((bitLen >> 32n) & 0xffffffffn), false);
  dv.setUint32(paddedLen - 4, Number(bitLen & 0xffffffffn), false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr32(w[i - 15]!, 7) ^ rotr32(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr32(w[i - 2]!, 17) ^ rotr32(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const odv = new DataView(out.buffer);
  const hs = [h0, h1, h2, h3, h4, h5, h6, h7];
  for (let i = 0; i < 8; i += 1) odv.setUint32(i * 4, hs[i]!, false);
  return out;
}

const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const MD5_K = Uint32Array.from({ length: 64 }, (_, i) =>
  Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0,
);

/** Pure-TS RFC 1321 MD5 digest (used by `FakeHash`). */
export function md5Bytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
  const len = input.byteLength;
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(input);
  buf[len] = 0x80;
  const bitLen = BigInt(len) * 8n;
  const dv = new DataView(buf.buffer);
  dv.setUint32(paddedLen - 8, Number(bitLen & 0xffffffffn), true);
  dv.setUint32(paddedLen - 4, Number((bitLen >> 32n) & 0xffffffffn), true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const m = new Uint32Array(16);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i += 1) m[i] = dv.getUint32(off + i * 4, true);
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i += 1) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const sum = (a + f + MD5_K[i]! + m[g]!) >>> 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotl32(sum, MD5_S[i]!)) >>> 0;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  const out = new Uint8Array(16);
  const odv = new DataView(out.buffer);
  odv.setUint32(0, a0, true);
  odv.setUint32(4, b0, true);
  odv.setUint32(8, c0, true);
  odv.setUint32(12, d0, true);
  return out;
}

export function digestPureBytes(algo: HashAlgorithm, data: Uint8Array | string): Uint8Array<ArrayBuffer> {
  const bytes = toBytesInput(data);
  if (algo === "sha256") return sha256Bytes(bytes);
  if (algo === "md5") return md5Bytes(bytes);
  throw new Error(`Hash: unsupported algorithm '${String(algo)}'`);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    a = (a + bytes[i]!) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

export function validateCompressOptions(opts: CompressOptions | undefined): IoError | undefined {
  if (opts?.level !== undefined) {
    if (!Number.isInteger(opts.level) || opts.level < 0 || opts.level > 9) {
      return { code: "EINVAL", message: `Compress: level must be an integer 0..9, got ${opts.level}` };
    }
  }
  return undefined;
}

export function validateDecompressOptions(opts: DecompressOptions | undefined): IoError | undefined {
  if (opts?.maxOutputBytes !== undefined) {
    if (!Number.isSafeInteger(opts.maxOutputBytes) || opts.maxOutputBytes < 0) {
      return {
        code: "EINVAL",
        message: `Compress: maxOutputBytes must be a non-negative integer, got ${opts.maxOutputBytes}`,
      };
    }
  }
  return undefined;
}

function writeRawDeflateStored(input: Uint8Array): Uint8Array<ArrayBuffer> {
  const blockCount = Math.max(1, Math.ceil(input.length / 65535));
  const out = new Uint8Array(input.length + blockCount * 5);
  let inPos = 0;
  let outPos = 0;
  for (let b = 0; b < blockCount; b += 1) {
    const remaining = input.length - inPos;
    const chunkLen = Math.min(remaining, 65535);
    const isFinal = b === blockCount - 1 ? 1 : 0;
    out[outPos++] = isFinal;
    out[outPos++] = chunkLen & 0xff;
    out[outPos++] = (chunkLen >>> 8) & 0xff;
    const nlen = chunkLen ^ 0xffff;
    out[outPos++] = nlen & 0xff;
    out[outPos++] = (nlen >>> 8) & 0xff;
    if (chunkLen > 0) {
      out.set(input.subarray(inPos, inPos + chunkLen), outPos);
      inPos += chunkLen;
      outPos += chunkLen;
    }
  }
  return out;
}

function readRawDeflateStored(
  src: Uint8Array,
  startOff: number,
  endOff: number,
  maxOutputBytes?: number,
): Result<{ readonly data: Uint8Array<ArrayBuffer>; readonly nextOff: number }, IoError> {
  let pos = startOff;
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    if (pos + 5 > endOff) {
      return Result.err({ code: "Z_DATA_ERROR", message: "Compress: truncated deflate block header" });
    }
    const hdr = src[pos++]!;
    const bfinal = hdr & 1;
    const btype = (hdr >>> 1) & 3;
    if (btype !== 0) {
      return Result.err({
        code: "Z_DATA_ERROR",
        message: "FakeCompress only supports stored DEFLATE blocks (BTYPE=0)",
      });
    }
    const len = src[pos]! | (src[pos + 1]! << 8);
    const nlen = src[pos + 2]! | (src[pos + 3]! << 8);
    pos += 4;
    if ((len ^ 0xffff) !== nlen) {
      return Result.err({ code: "Z_DATA_ERROR", message: "Compress: invalid stored block length" });
    }
    if (pos + len > endOff) {
      return Result.err({ code: "Z_DATA_ERROR", message: "Compress: truncated deflate block body" });
    }
    total += len;
    if (maxOutputBytes !== undefined && total > maxOutputBytes) {
      return Result.err({
        code: "EFBIG",
        message: `Compress: decompressed output exceeded maxOutputBytes (${maxOutputBytes})`,
      });
    }
    chunks.push(src.subarray(pos, pos + len));
    pos += len;
    if (bfinal === 1) break;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    out.set(chunks[i]!, off);
    off += chunks[i]!.length;
  }
  return Result.ok({ data: out, nextOff: pos });
}

export function deflateStored(
  data: Uint8Array | string,
  opts?: CompressOptions,
): Result<Uint8Array<ArrayBuffer>, IoError> {
  const err = validateCompressOptions(opts);
  if (err) return Result.err(err);
  const input = toBytesInput(data);
  const body = writeRawDeflateStored(input);
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  out.set(body, 2);
  const chk = adler32(input);
  const dv = new DataView(out.buffer);
  dv.setUint32(out.length - 4, chk, false);
  return Result.ok(out);
}

export function inflateStored(
  data: Uint8Array,
  opts?: DecompressOptions,
): Result<Uint8Array<ArrayBuffer>, IoError> {
  const err = validateDecompressOptions(opts);
  if (err) return Result.err(err);
  if (data.length < 6) {
    return Result.err({ code: "Z_DATA_ERROR", message: "Compress: invalid zlib header" });
  }
  const cmf = data[0]!;
  const flg = data[1]!;
  if ((cmf & 0x0f) !== 8 || ((cmf << 8) | flg) % 31 !== 0 || (flg & 0x20) !== 0) {
    return Result.err({ code: "Z_DATA_ERROR", message: "Compress: invalid zlib stream" });
  }
  const res = readRawDeflateStored(data, 2, data.length - 4, opts?.maxOutputBytes);
  if (res.kind === "err") return res;
  if (res.value.nextOff + 4 !== data.length) {
    return Result.err({ code: "Z_DATA_ERROR", message: "Compress: trailing bytes in zlib stream" });
  }
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const expected = dv.getUint32(data.length - 4, false);
  if (adler32(res.value.data) !== expected) {
    return Result.err({ code: "Z_DATA_ERROR", message: "Compress: zlib checksum mismatch" });
  }
  return Result.ok(res.value.data);
}

export function gzipStored(
  data: Uint8Array | string,
  opts?: CompressOptions,
): Result<Uint8Array<ArrayBuffer>, IoError> {
  const err = validateCompressOptions(opts);
  if (err) return Result.err(err);
  const input = toBytesInput(data);
  const body = writeRawDeflateStored(input);
  const out = new Uint8Array(10 + body.length + 8);
  out[0] = 0x1f;
  out[1] = 0x8b;
  out[2] = 0x08;
  out[9] = 0xff;
  out.set(body, 10);
  const dv = new DataView(out.buffer);
  dv.setUint32(out.length - 8, crc32(input), true);
  dv.setUint32(out.length - 4, input.length >>> 0, true);
  return Result.ok(out);
}

export function gunzipStored(
  data: Uint8Array,
  opts?: DecompressOptions,
): Result<Uint8Array<ArrayBuffer>, IoError> {
  const err = validateDecompressOptions(opts);
  if (err) return Result.err(err);
  if (data.length < 18 || data[0] !== 0x1f || data[1] !== 0x8b || data[2] !== 0x08) {
    return Result.err({ code: "Z_DATA_ERROR", message: "Compress: invalid gzip header" });
  }
  const flg = data[3]!;
  if ((flg & 0xe0) !== 0) {
    return Result.err({ code: "Z_DATA_ERROR", message: "Compress: unknown gzip header flags" });
  }
  let pos = 10;
  if ((flg & 0x04) !== 0) {
    if (pos + 2 > data.length) return Result.err({ code: "Z_DATA_ERROR", message: "Compress: truncated gzip FEXTRA" });
    pos += 2 + (data[pos]! | (data[pos + 1]! << 8));
  }
  for (const bit of [0x08, 0x10]) {
    if ((flg & bit) !== 0) {
      while (pos < data.length && data[pos] !== 0) pos += 1;
      pos += 1;
    }
  }
  if ((flg & 0x02) !== 0) pos += 2;
  if (pos + 8 > data.length) {
    return Result.err({ code: "Z_DATA_ERROR", message: "Compress: truncated gzip header" });
  }
  const res = readRawDeflateStored(data, pos, data.length - 8, opts?.maxOutputBytes);
  if (res.kind === "err") return res;
  if (res.value.nextOff + 8 !== data.length) {
    return Result.err({ code: "Z_DATA_ERROR", message: "Compress: trailing bytes in gzip stream" });
  }
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const expectedCrc = dv.getUint32(data.length - 8, true);
  const expectedSize = dv.getUint32(data.length - 4, true);
  if (crc32(res.value.data) !== expectedCrc || (res.value.data.length >>> 0) !== expectedSize) {
    return Result.err({ code: "Z_DATA_ERROR", message: "Compress: gzip trailer mismatch" });
  }
  return Result.ok(res.value.data);
}
