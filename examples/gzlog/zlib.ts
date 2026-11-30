import {
  CHandle,
  Ptr,
  Resource,
  Result,
  Vec,
  i32,
  u32,
  u64,
  u8,
  usize,
  type Alloc,
  type CType,
  type Ffi,
  type Ref,
  type Slice,
} from "@kw4r3n/triad-core";
import { free, malloc } from "c:zlib:stdlib.h";
import {
  Z_BUF_ERROR,
  Z_DATA_ERROR,
  Z_DEFAULT_COMPRESSION,
  Z_DEFAULT_STRATEGY,
  Z_DEFLATED,
  Z_FINISH,
  Z_MEM_ERROR,
  Z_NEED_DICT,
  Z_NO_FLUSH,
  Z_OK,
  Z_STREAM_END,
  Z_STREAM_ERROR,
  Z_VERSION_ERROR,
  compressBound,
  crc32,
  deflate,
  deflateBound,
  deflateEnd,
  deflateInit2_,
  inflate,
  inflateEnd,
  inflateInit2_,
  zlibVersion,
  type z_stream,
} from "c:zlib:zlib.h";

export type CodecErrorCode =
  | "MEM_ERROR"
  | "DATA_ERROR"
  | "BUF_ERROR"
  | "STREAM_ERROR"
  | "VERSION_ERROR"
  | "SIZE_OVERFLOW"
  | "ZLIB_ERROR";

export type CodecError = {
  readonly code: CodecErrorCode;
  readonly zCode: i32;
};

export interface GzipCodec {
  compress(alloc: Alloc, input: Ref<Slice<u8>>): Result<Vec<u8>, CodecError>;
  decompress(alloc: Alloc, input: Ref<Slice<u8>>): Result<Vec<u8>, CodecError>;
  crc32(alloc: Alloc, input: Ref<Slice<u8>>): u32;
}

type Buf64 = {
  readonly w0: u64;
  readonly w1: u64;
  readonly w2: u64;
  readonly w3: u64;
  readonly w4: u64;
  readonly w5: u64;
  readonly w6: u64;
  readonly w7: u64;
};

const GZIP_DEFLATE_WINDOW_BITS: i32 = 31; // 15 + 16: gzip wrapper (RFC 1952)
const GZIP_INFLATE_WINDOW_BITS: i32 = 47; // 15 + 32: auto-detect gzip or zlib wrapper
const DEFLATE_MEM_LEVEL: i32 = 8;
const STREAM_CHUNK_BYTES: usize = 16384;
const CRC_CHUNK_BYTES: usize = 64;
const MAX_U32_U64: u64 = 4294967295n;

function zeroBuf64(): Buf64 {
  "use owned";
  return {
    w0: u64(0n),
    w1: u64(0n),
    w2: u64(0n),
    w3: u64(0n),
    w4: u64(0n),
    w5: u64(0n),
    w6: u64(0n),
    w7: u64(0n),
  };
}

function emptyZStream(): z_stream {
  "use owned";
  "use unsafe";
  return {
    next_in: Ptr.null<u8>(),
    avail_in: u32(0),
    total_in: u64(0n),
    next_out: Ptr.null<u8>(),
    avail_out: u32(0),
    total_out: u64(0n),
    adler: u64(0n),
  };
}

function dropZStreamBox(p: Ptr<z_stream>): void {
  "use owned";
  "use unsafe";
  if (!p.isNull()) {
    void p.unbox();
  }
}

function dropBuf64Box(p: Ptr<Buf64>): void {
  "use owned";
  "use unsafe";
  if (!p.isNull()) {
    void p.unbox();
  }
}

function allocCBytes(ffi: Ffi, len: usize): CHandle<u8> {
  "use owned";
  "use unsafe";
  const raw = malloc(ffi, len);
  return CHandle.create(raw.cast<u8>());
}

function freeCByteHandle(ffi: Ffi, h: CHandle<u8>): void {
  "use owned";
  "use unsafe";
  const p = h.get();
  if (!p.isNull()) {
    free(ffi, p.cast<void>());
  }
}

function endDeflateStream(ffi: Ffi, p: Ptr<z_stream>): void {
  "use owned";
  "use unsafe";
  if (!p.isNull()) {
    void deflateEnd(ffi, p);
  }
}

function endInflateStream(ffi: Ffi, p: Ptr<z_stream>): void {
  "use owned";
  "use unsafe";
  if (!p.isNull()) {
    void inflateEnd(ffi, p);
  }
}

function mapZlibError(rc: i32): CodecError {
  "use owned";
  "use unsafe";
  if (rc === Z_MEM_ERROR) return { code: "MEM_ERROR", zCode: rc };
  if (rc === Z_DATA_ERROR || rc === Z_NEED_DICT) return { code: "DATA_ERROR", zCode: rc };
  if (rc === Z_BUF_ERROR) return { code: "BUF_ERROR", zCode: rc };
  if (rc === Z_STREAM_ERROR) return { code: "STREAM_ERROR", zCode: rc };
  if (rc === Z_VERSION_ERROR) return { code: "VERSION_ERROR", zCode: rc };
  return { code: "ZLIB_ERROR", zCode: rc };
}

/** Allocates a zero-filled `Vec<u8>` of exact length `len` for managed <-> strict byte transfers. */
export function allocByteVec(alloc: Alloc, len: usize): Vec<u8> {
  "use owned";
  return Vec.filled<u8>(alloc, len, u8(0));
}

/** Computes IEEE 802.3 CRC-32 of `input` using system zlib in bounded 64-byte tracked chunks. */
export function crc32Bytes(alloc: Alloc, ffi: Ffi, input: Ref<Slice<u8>>): u32 {
  "use owned";
  "use unsafe";
  let crc = crc32(ffi, u64(0n), Ptr.null<u8>(), u32(0));
  if (input.length === usize(0)) {
    return u32(crc);
  }
  using chunkBox = Resource.own(Ptr.box<Buf64>(alloc, zeroBuf64()), dropBuf64Box);
  const chunkPtr = chunkBox.get().cast<u8>();
  let offset: usize = usize(0);
  while (offset < input.length) {
    const rem: usize = input.length - offset;
    const take: usize = rem < usize(CRC_CHUNK_BYTES) ? rem : usize(CRC_CHUNK_BYTES);
    chunkPtr.slice(take).copyFrom(input.borrowSlice(offset, offset + take));
    crc = crc32(ffi, crc, chunkPtr, u32(take));
    offset = offset + take;
  }
  return u32(crc);
}

/** Compresses `input` into a gzip (RFC 1952) byte vector via zlib `deflateInit2_` (windowBits=31). */
export function gzipCompress(alloc: Alloc, ffi: Ffi, input: Ref<Slice<u8>>): Result<Vec<u8>, CodecError> {
  "use owned";
  "use unsafe";
  const zlibBound = compressBound(ffi, u64(input.length));
  if (zlibBound > u64(MAX_U32_U64)) {
    return Result.err({ code: "SIZE_OVERFLOW", zCode: Z_BUF_ERROR });
  }

  using strmBox = Resource.own(Ptr.box<z_stream>(alloc, emptyZStream()), dropZStreamBox);
  const strmPtr = strmBox.get();

  const inAllocLen: usize = input.length > usize(0) ? input.length : usize(1);
  using inRes = Resource.ownWith(allocCBytes(ffi, inAllocLen), ffi, freeCByteHandle);
  const inPtr = inRes.borrow().get();
  if (inPtr.isNull()) {
    return Result.err({ code: "MEM_ERROR", zCode: Z_MEM_ERROR });
  }
  if (input.length > usize(0)) {
    inPtr.slice(input.length).copyFrom(input);
  }

  const initRc = deflateInit2_(
    ffi,
    strmPtr,
    Z_DEFAULT_COMPRESSION,
    Z_DEFLATED,
    i32(GZIP_DEFLATE_WINDOW_BITS),
    i32(DEFLATE_MEM_LEVEL),
    Z_DEFAULT_STRATEGY,
    zlibVersion(ffi),
    i32(Ptr.sizeOf<CType<"z_stream">>()),
  );
  if (initRc !== Z_OK) {
    return Result.err(mapZlibError(initRc));
  }
  using deflStream = Resource.ownWith(strmPtr, ffi, endDeflateStream);

  const bound64 = deflateBound(ffi, strmPtr, u64(input.length));
  if (bound64 > u64(MAX_U32_U64)) {
    return Result.err({ code: "SIZE_OVERFLOW", zCode: Z_BUF_ERROR });
  }
  const outCap: usize = bound64 < u64(64n) ? usize(64) : usize(bound64);
  using outRes = Resource.ownWith(allocCBytes(ffi, outCap), ffi, freeCByteHandle);
  const outPtr = outRes.borrow().get();
  if (outPtr.isNull()) {
    return Result.err({ code: "MEM_ERROR", zCode: Z_MEM_ERROR });
  }

  let st = strmPtr.read();
  st.next_in = inPtr;
  st.avail_in = u32(input.length);
  st.next_out = outPtr;
  st.avail_out = u32(outCap);
  strmPtr.write(st);

  const outVec = Vec.create<u8>(alloc, outCap);
  while (true) {
    const rc = deflate(ffi, strmPtr, Z_FINISH);
    const cur = strmPtr.read();
    const availOut: usize = usize(cur.avail_out);
    if (availOut > outCap) {
      return Result.err({ code: "STREAM_ERROR", zCode: Z_STREAM_ERROR });
    }
    const produced: usize = outCap - availOut;
    if (produced > usize(0)) {
      outVec.extendFromSlice(outPtr.slice(produced));
    }
    if (rc === Z_STREAM_END) {
      return Result.ok(outVec);
    }
    if (rc !== Z_OK && !(rc === Z_BUF_ERROR && availOut === usize(0))) {
      return Result.err(mapZlibError(rc));
    }
    if (availOut > usize(0)) {
      return Result.err({ code: "STREAM_ERROR", zCode: Z_STREAM_ERROR });
    }
    let nextSt = strmPtr.read();
    nextSt.next_out = outPtr;
    nextSt.avail_out = u32(outCap);
    strmPtr.write(nextSt);
  }
}

/** Decompresses a gzip (RFC 1952) or zlib byte slice via `inflateInit2_` (windowBits=47). */
export function gzipDecompress(alloc: Alloc, ffi: Ffi, input: Ref<Slice<u8>>): Result<Vec<u8>, CodecError> {
  "use owned";
  "use unsafe";
  if (input.length === usize(0)) {
    return Result.err({ code: "DATA_ERROR", zCode: Z_DATA_ERROR });
  }

  using strmBox = Resource.own(Ptr.box<z_stream>(alloc, emptyZStream()), dropZStreamBox);
  const strmPtr = strmBox.get();

  using inRes = Resource.ownWith(allocCBytes(ffi, input.length), ffi, freeCByteHandle);
  const inPtr = inRes.borrow().get();
  if (inPtr.isNull()) {
    return Result.err({ code: "MEM_ERROR", zCode: Z_MEM_ERROR });
  }
  inPtr.slice(input.length).copyFrom(input);

  const initRc = inflateInit2_(
    ffi,
    strmPtr,
    i32(GZIP_INFLATE_WINDOW_BITS),
    zlibVersion(ffi),
    i32(Ptr.sizeOf<CType<"z_stream">>()),
  );
  if (initRc !== Z_OK) {
    return Result.err(mapZlibError(initRc));
  }
  using inflStream = Resource.ownWith(strmPtr, ffi, endInflateStream);

  const outCap: usize = usize(STREAM_CHUNK_BYTES);
  using outRes = Resource.ownWith(allocCBytes(ffi, outCap), ffi, freeCByteHandle);
  const outPtr = outRes.borrow().get();
  if (outPtr.isNull()) {
    return Result.err({ code: "MEM_ERROR", zCode: Z_MEM_ERROR });
  }

  let st = strmPtr.read();
  st.next_in = inPtr;
  st.avail_in = u32(input.length);
  st.next_out = outPtr;
  st.avail_out = u32(outCap);
  strmPtr.write(st);

  const initVecCap: usize = input.length < usize(4096) ? usize(256) : usize(4096);
  const outVec = Vec.create<u8>(alloc, initVecCap);

  while (true) {
    const rc = inflate(ffi, strmPtr, Z_NO_FLUSH);
    const cur = strmPtr.read();
    const availOut: usize = usize(cur.avail_out);
    if (availOut > outCap) {
      return Result.err({ code: "STREAM_ERROR", zCode: Z_STREAM_ERROR });
    }
    const produced: usize = outCap - availOut;
    if (produced > usize(0)) {
      outVec.extendFromSlice(outPtr.slice(produced));
    }
    if (rc === Z_STREAM_END) {
      return Result.ok(outVec);
    }
    if (rc === Z_NEED_DICT) {
      return Result.err({ code: "DATA_ERROR", zCode: Z_NEED_DICT });
    }
    if (rc === Z_BUF_ERROR && availOut === usize(0)) {
      let nextSt = strmPtr.read();
      nextSt.next_out = outPtr;
      nextSt.avail_out = u32(outCap);
      strmPtr.write(nextSt);
      continue;
    }
    if (rc !== Z_OK) {
      return Result.err(mapZlibError(rc));
    }
    if (availOut > usize(0) && cur.avail_in === u32(0)) {
      return Result.err({ code: "DATA_ERROR", zCode: Z_BUF_ERROR });
    }
    let nextSt = strmPtr.read();
    nextSt.next_out = outPtr;
    nextSt.avail_out = u32(outCap);
    strmPtr.write(nextSt);
  }
}

export class ZlibCodec implements GzipCodec {
  readonly #ffi: Ffi;

  constructor(ffi: Ffi) {
    this.#ffi = ffi;
  }

  compress(alloc: Alloc, input: Ref<Slice<u8>>): Result<Vec<u8>, CodecError> {
    return gzipCompress(alloc, this.#ffi, input);
  }

  decompress(alloc: Alloc, input: Ref<Slice<u8>>): Result<Vec<u8>, CodecError> {
    return gzipDecompress(alloc, this.#ffi, input);
  }

  crc32(alloc: Alloc, input: Ref<Slice<u8>>): u32 {
    return crc32Bytes(alloc, this.#ffi, input);
  }
}

export function formatCodecError(err: CodecError): string {
  return `${err.code} (zlib=${err.zCode})`;
}
