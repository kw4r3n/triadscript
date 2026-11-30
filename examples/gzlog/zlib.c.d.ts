declare module "c:zlib:stdlib.h" {
  import type { Ffi, Ptr, usize } from "@kw4r3n/triad-core";

  export function malloc(ffi: Ffi, size: usize): Ptr<void>;
  export function free(ffi: Ffi, ptr: Ptr<void>): void;
}

declare module "c:zlib:zlib.h" {
  import type { CStruct, CType, ConstPtr, Ffi, Ptr, i32, u32, u64, u8 } from "@kw4r3n/triad-core";

  export type z_stream = CStruct<{
    next_in: Ptr<u8>;
    avail_in: u32;
    total_in: u64;
    next_out: Ptr<u8>;
    avail_out: u32;
    total_out: u64;
    adler: u64;
  }>;

  export const Z_OK: i32;
  export const Z_STREAM_END: i32;
  export const Z_NEED_DICT: i32;
  export const Z_STREAM_ERROR: i32;
  export const Z_DATA_ERROR: i32;
  export const Z_MEM_ERROR: i32;
  export const Z_BUF_ERROR: i32;
  export const Z_VERSION_ERROR: i32;

  export const Z_NO_FLUSH: i32;
  export const Z_FINISH: i32;
  export const Z_DEFAULT_COMPRESSION: i32;
  export const Z_DEFLATED: i32;
  export const Z_DEFAULT_STRATEGY: i32;

  export function zlibVersion(ffi: Ffi): ConstPtr<CType<"char">>;
  export function crc32(ffi: Ffi, crc: u64, buf: ConstPtr<u8>, len: u32): u64;
  export function compressBound(ffi: Ffi, sourceLen: u64): u64;

  export function deflateInit2_(
    ffi: Ffi,
    strm: Ptr<z_stream>,
    level: i32,
    method: i32,
    windowBits: i32,
    memLevel: i32,
    strategy: i32,
    version: ConstPtr<CType<"char">>,
    stream_size: i32,
  ): i32;
  export function deflateBound(ffi: Ffi, strm: Ptr<z_stream>, sourceLen: u64): u64;
  export function deflate(ffi: Ffi, strm: Ptr<z_stream>, flush: i32): i32;
  export function deflateEnd(ffi: Ffi, strm: Ptr<z_stream>): i32;

  export function inflateInit2_(
    ffi: Ffi,
    strm: Ptr<z_stream>,
    windowBits: i32,
    version: ConstPtr<CType<"char">>,
    stream_size: i32,
  ): i32;
  export function inflate(ffi: Ffi, strm: Ptr<z_stream>, flush: i32): i32;
  export function inflateEnd(ffi: Ffi, strm: Ptr<z_stream>): i32;
}
