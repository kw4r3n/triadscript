/// <reference path="./native_shim.c.d.ts" />
// @kw4r3n/triad-std/native: minimal cross-platform OS utilities for standalone native TriadScript apps (`--target=native`).
// Exposes safe-signature `strict` ("use owned") Capability wrappers over the bundled `c:local:` C11 shim
// plus pure `"use rt"` CLI argv/byte-slice helpers.

import {
  Ptr,
  Resource,
  Result,
  Vec,
  divTrunc,
  i32,
  i64 as toI64,
  invariant,
  u32,
  u8,
  usize,
  type Alloc,
  type CType,
  type Ffi,
  type Mut,
  type Ptr as PtrType,
  type Ref,
  type Slice,
  type i32 as I32,
  type i64,
  type u32 as U32,
  type u8 as U8,
  type usize as USize,
} from "@kw4r3n/triad-core";
import {
  TS_STD_ERR_ALREADY_EXISTS,
  TS_STD_ERR_INVALID_ARG,
  TS_STD_ERR_IS_DIR,
  TS_STD_ERR_NOT_DIR,
  TS_STD_ERR_NOT_FOUND,
  TS_STD_ERR_PERMISSION,
  TS_STD_ERR_TOO_LARGE,
  TS_STD_OK,
  ts_std_cwd_copy,
  ts_std_cwd_len,
  ts_std_env_copy,
  ts_std_env_len,
  ts_std_file_close,
  ts_std_file_exists,
  ts_std_file_open_read,
  ts_std_file_read,
  ts_std_flush_stderr,
  ts_std_flush_stdout,
  ts_std_is_directory,
  ts_std_mkdir_all,
  ts_std_monotonic_ns,
  ts_std_remove_file,
  ts_std_run_command,
  ts_std_sleep_ms,
  ts_std_spawn_detached,
  ts_std_wall_time_ms,
  ts_std_write_file,
  ts_std_write_file_atomic,
  ts_std_write_stderr,
  ts_std_write_stdout,
  type TS_StdIoRes,
} from "c:local:native_shim.h:native_shim.c";

export type NativeIoErrorCode =
  | "not_found"
  | "permission"
  | "already_exists"
  | "is_dir"
  | "not_dir"
  | "invalid_arg"
  | "too_large"
  | "io";

export interface NativeIoError {
  readonly code: NativeIoErrorCode;
  readonly osErrno: I32;
}

export interface ByteRange {
  readonly start: USize;
  readonly end: USize;
}

/** Counts arguments in a NUL-delimited `args: Ref<Slice<u8>>` buffer passed to native `main`. */
export function argsCount(args: Ref<Slice<U8>>): USize {
  "use rt";
  const n: USize = args.length;
  let count: USize = usize(0);
  let start: USize = usize(0);
  for (let i: USize = usize(0); i < n; i += usize(1)) {
    invariant(usize(0) <= i && i <= n && start <= i && count <= start);
    if (args.get(i) === u8(0)) {
      count += usize(1);
      start = i + usize(1);
    }
  }
  if (start < n) {
    count += usize(1);
  }
  return count;
}

/** Returns the `[start, end)` byte range of argument `index` in a NUL-delimited `args` buffer, or `undefined`. */
export function argRange(args: Ref<Slice<U8>>, index: USize): ByteRange | undefined {
  "use rt";
  const n: USize = args.length;
  let cur: USize = usize(0);
  let start: USize = usize(0);
  for (let i: USize = usize(0); i < n; i += usize(1)) {
    invariant(usize(0) <= i && i <= n && start <= i && cur <= i);
    if (args.get(i) === u8(0)) {
      if (cur === index) {
        return { start, end: i };
      }
      cur += usize(1);
      start = i + usize(1);
    }
  }
  if (start < n && cur === index) {
    return { start, end: n };
  }
  return undefined;
}

/** Returns `true` iff two byte slices have identical length and contents. */
export function bytesEqual(a: Ref<Slice<U8>>, b: Ref<Slice<U8>>): boolean {
  "use rt";
  const n: USize = a.length;
  if (n !== b.length) return false;
  for (let i: USize = usize(0); i < n; i += usize(1)) {
    invariant(usize(0) <= i && i <= n);
    if (a.get(i) !== b.get(i)) return false;
  }
  return true;
}

/** Returns `true` iff byte slice `s` begins with `prefix`. */
export function bytesStartsWith(s: Ref<Slice<U8>>, prefix: Ref<Slice<U8>>): boolean {
  "use rt";
  const plen: USize = prefix.length;
  if (s.length < plen) return false;
  for (let i: USize = usize(0); i < plen; i += usize(1)) {
    invariant(usize(0) <= i && i <= plen);
    if (s.get(i) !== prefix.get(i)) return false;
  }
  return true;
}

/** Joins `base` and `child` byte path slices with a single `/` separator. */
export function joinPath(alloc: Alloc, base: Ref<Slice<U8>>, child: Ref<Slice<U8>>): Vec<U8> {
  "use owned";
  let baseEnd: USize = base.length;
  while (baseEnd > usize(1)) {
    invariant(baseEnd <= base.length);
    const prev: USize = baseEnd - usize(1);
    const ch: U8 = base.get(prev);
    if (ch !== u8(47) && ch !== u8(92)) break;
    baseEnd = prev;
  }
  let childStart: USize = usize(0);
  const childLen: USize = child.length;
  while (childStart < childLen) {
    invariant(usize(0) <= childStart && childStart <= childLen);
    const ch: U8 = child.get(childStart);
    if (ch !== u8(47) && ch !== u8(92)) break;
    childStart += usize(1);
  }

  if (baseEnd === usize(0)) {
    const out = Vec.create<U8>(alloc, childLen);
    out.extendFromSlice(child);
    return out;
  }
  const childRem: USize = childLen - childStart;
  if (childRem === usize(0)) {
    const out = Vec.create<U8>(alloc, base.length);
    out.extendFromSlice(base);
    return out;
  }

  const lastBase: U8 = base.get(baseEnd - usize(1));
  const needSep: boolean = lastBase !== u8(47) && lastBase !== u8(92);
  const sepLen: USize = needSep ? usize(1) : usize(0);
  const capHint: USize =
    baseEnd <= usize(2147483646) && childRem <= usize(2147483646)
      ? baseEnd + sepLen + childRem
      : baseEnd;
  const out = Vec.create<U8>(alloc, capHint);
  out.extendFromSlice(base.borrowSlice(usize(0), baseEnd));
  if (needSep) {
    out.push(u8(47));
  }
  out.extendFromSlice(child.borrowSlice(childStart, childLen));
  return out;
}

/** Appends a command argument followed by a NUL terminator into `dst` (for `runCommand` / `spawnDetached`). */
export function pushNulArg(dst: Mut<Vec<U8>>, arg: Ref<Slice<U8>>): void {
  "use owned";
  dst.extendFromSlice(arg);
  dst.push(u8(0));
}

function mapIoError(code: I32, osErrno: I32): NativeIoError {
  "use owned";
  "use unsafe";
  if (code === TS_STD_ERR_NOT_FOUND) return { code: "not_found", osErrno };
  if (code === TS_STD_ERR_PERMISSION) return { code: "permission", osErrno };
  if (code === TS_STD_ERR_ALREADY_EXISTS) return { code: "already_exists", osErrno };
  if (code === TS_STD_ERR_IS_DIR) return { code: "is_dir", osErrno };
  if (code === TS_STD_ERR_NOT_DIR) return { code: "not_dir", osErrno };
  if (code === TS_STD_ERR_INVALID_ARG) return { code: "invalid_arg", osErrno };
  if (code === TS_STD_ERR_TOO_LARGE) return { code: "too_large", osErrno };
  return { code: "io", osErrno };
}

function ioResToVoid(res: TS_StdIoRes): Result<void, NativeIoError> {
  "use owned";
  "use unsafe";
  if (res.code === TS_STD_OK) {
    return Result.ok<void>(undefined);
  }
  return Result.err<NativeIoError>(mapIoError(res.code, res.os_errno));
}

function closeStdFile(ffi: Ffi, file: PtrType<CType<"TS_StdFile">>): void {
  "use owned";
  "use unsafe";
  ts_std_file_close(ffi, file);
}

/** Reads an entire file (up to 256 MiB) into an owned `Vec<u8>`. */
export function readFile(alloc: Alloc, ffi: Ffi, path: Ref<Slice<U8>>): Result<Vec<U8>, NativeIoError> {
  "use owned";
  "use unsafe";
  if (path.length === usize(0)) {
    return Result.err<NativeIoError>({ code: "invalid_arg", osErrno: i32(0) });
  }
  const openRes = ts_std_file_open_read(ffi, Ptr.ofConstSlice(path), u32(path.length));
  if (openRes.code !== TS_STD_OK) {
    return Result.err<NativeIoError>(mapIoError(openRes.code, openRes.os_errno));
  }
  using fRes = Resource.ownWith(openRes.file, ffi, closeStdFile);
  const maxBytes: USize = usize(268435456);
  const zero64: i64 = toI64(0n);
  const max64: i64 = toI64(268435456n);
  const chunkMax64: i64 = toI64(16384n);
  const capHint: USize =
    openRes.size_hint > zero64
      ? openRes.size_hint > max64
        ? maxBytes
        : usize(openRes.size_hint)
      : usize(0);
  const out = Vec.create<U8>(alloc, capHint);
  const chunk = Vec.filled<U8>(alloc, usize(16384), u8(0));
  while (true) {
    const rd = ts_std_file_read(ffi, fRes.get(), Ptr.ofSlice(chunk), u32(16384));
    if (rd.code !== TS_STD_OK) {
      return Result.err<NativeIoError>(mapIoError(rd.code, rd.os_errno));
    }
    if (rd.value <= zero64) {
      break;
    }
    if (rd.value > chunkMax64) {
      return Result.err<NativeIoError>({ code: "io", osErrno: i32(0) });
    }
    const got: USize = usize(rd.value);
    if (out.length > maxBytes - got) {
      return Result.err<NativeIoError>({ code: "too_large", osErrno: i32(0) });
    }
    out.extendFromSlice(chunk.borrowSlice(usize(0), got));
  }
  return Result.ok<Vec<U8>>(out);
}

function writeFileImpl(
  ffi: Ffi,
  path: Ref<Slice<U8>>,
  data: Ref<Slice<U8>>,
  atomic: boolean,
): Result<void, NativeIoError> {
  "use owned";
  "use unsafe";
  if (path.length === usize(0)) {
    return Result.err<NativeIoError>({ code: "invalid_arg", osErrno: i32(0) });
  }
  if (data.length === usize(0)) {
    const res = atomic
      ? ts_std_write_file_atomic(ffi, Ptr.ofConstSlice(path), u32(path.length), Ptr.null<U8>(), u32(0))
      : ts_std_write_file(ffi, Ptr.ofConstSlice(path), u32(path.length), Ptr.null<U8>(), u32(0));
    return ioResToVoid(res);
  }
  const res = atomic
    ? ts_std_write_file_atomic(
        ffi,
        Ptr.ofConstSlice(path),
        u32(path.length),
        Ptr.ofConstSlice(data),
        u32(data.length),
      )
    : ts_std_write_file(
        ffi,
        Ptr.ofConstSlice(path),
        u32(path.length),
        Ptr.ofConstSlice(data),
        u32(data.length),
      );
  return ioResToVoid(res);
}

/** Writes `data` to `path` (creating or truncating). */
export function writeFile(ffi: Ffi, path: Ref<Slice<U8>>, data: Ref<Slice<U8>>): Result<void, NativeIoError> {
  "use owned";
  return writeFileImpl(ffi, path, data, false);
}

/** Atomically writes `data` via a sibling temp file and rename/replace. */
export function writeFileAtomic(
  ffi: Ffi,
  path: Ref<Slice<U8>>,
  data: Ref<Slice<U8>>,
): Result<void, NativeIoError> {
  "use owned";
  return writeFileImpl(ffi, path, data, true);
}

/** Returns `true` if `path` exists (no interior NUL bytes). */
export function fileExists(ffi: Ffi, path: Ref<Slice<U8>>): boolean {
  "use owned";
  "use unsafe";
  if (path.length === usize(0)) return false;
  return ts_std_file_exists(ffi, Ptr.ofConstSlice(path), u32(path.length));
}

/** Returns `true` if `path` exists and is a directory. */
export function isDirectory(ffi: Ffi, path: Ref<Slice<U8>>): boolean {
  "use owned";
  "use unsafe";
  if (path.length === usize(0)) return false;
  return ts_std_is_directory(ffi, Ptr.ofConstSlice(path), u32(path.length));
}

/** Recursively creates directories along `path`. */
export function mkdirAll(ffi: Ffi, path: Ref<Slice<U8>>): Result<void, NativeIoError> {
  "use owned";
  "use unsafe";
  if (path.length === usize(0)) {
    return Result.err<NativeIoError>({ code: "invalid_arg", osErrno: i32(0) });
  }
  return ioResToVoid(ts_std_mkdir_all(ffi, Ptr.ofConstSlice(path), u32(path.length)));
}

/** Removes a file at `path`. */
export function removeFile(ffi: Ffi, path: Ref<Slice<U8>>): Result<void, NativeIoError> {
  "use owned";
  "use unsafe";
  if (path.length === usize(0)) {
    return Result.err<NativeIoError>({ code: "invalid_arg", osErrno: i32(0) });
  }
  return ioResToVoid(ts_std_remove_file(ffi, Ptr.ofConstSlice(path), u32(path.length)));
}

/** Looks up environment variable `name` (UTF-8 byte slice without NUL), returning `undefined` when unset or invalid. */
export function getEnv(alloc: Alloc, ffi: Ffi, name: Ref<Slice<U8>>): Vec<U8> | undefined {
  "use owned";
  "use unsafe";
  if (name.length === usize(0)) return undefined;
  const zero64: i64 = toI64(0n);
  const limit64: i64 = toI64(16777216n);
  const probe = ts_std_env_len(ffi, Ptr.ofConstSlice(name), u32(name.length));
  if (probe.code !== TS_STD_OK || probe.value < zero64) {
    return undefined;
  }
  if (probe.value > limit64) {
    return undefined;
  }
  const len: USize = usize(probe.value);
  if (len === usize(0)) {
    return Vec.create<U8>(alloc, usize(0));
  }
  const buf = Vec.filled<U8>(alloc, len, u8(0));
  const copied = ts_std_env_copy(ffi, Ptr.ofConstSlice(name), u32(name.length), Ptr.ofSlice(buf), u32(len));
  if (copied.code !== TS_STD_OK || copied.value < zero64) {
    return undefined;
  }
  const actualLen: USize = usize(copied.value);
  while (buf.length > actualLen) {
    buf.pop();
  }
  return buf;
}

/** Returns the current working directory as a UTF-8 `Vec<u8>`. */
export function getCwd(alloc: Alloc, ffi: Ffi): Result<Vec<U8>, NativeIoError> {
  "use owned";
  "use unsafe";
  const zero64: i64 = toI64(0n);
  const limit64: i64 = toI64(16777216n);
  const probe = ts_std_cwd_len(ffi);
  if (probe.code !== TS_STD_OK) {
    return Result.err<NativeIoError>(mapIoError(probe.code, probe.os_errno));
  }
  if (probe.value < zero64 || probe.value > limit64) {
    return Result.err<NativeIoError>({ code: "too_large", osErrno: i32(0) });
  }
  const len: USize = usize(probe.value);
  const buf = Vec.filled<U8>(alloc, len, u8(0));
  if (len === usize(0)) {
    return Result.ok<Vec<U8>>(buf);
  }
  const copied = ts_std_cwd_copy(ffi, Ptr.ofSlice(buf), u32(len));
  if (copied.code !== TS_STD_OK) {
    return Result.err<NativeIoError>(mapIoError(copied.code, copied.os_errno));
  }
  if (copied.value >= zero64) {
    const actualLen: USize = usize(copied.value);
    while (buf.length > actualLen) {
      buf.pop();
    }
  }
  return Result.ok<Vec<U8>>(buf);
}

function writeStreamImpl(ffi: Ffi, data: Ref<Slice<U8>>, toStderr: boolean): Result<void, NativeIoError> {
  "use owned";
  "use unsafe";
  if (data.length === usize(0)) {
    return Result.ok<void>(undefined);
  }
  const res = toStderr
    ? ts_std_write_stderr(ffi, Ptr.ofConstSlice(data), u32(data.length))
    : ts_std_write_stdout(ffi, Ptr.ofConstSlice(data), u32(data.length));
  return ioResToVoid(res);
}

/** Writes raw bytes to `stdout`. */
export function writeStdout(ffi: Ffi, data: Ref<Slice<U8>>): Result<void, NativeIoError> {
  "use owned";
  return writeStreamImpl(ffi, data, false);
}

/** Writes raw bytes to `stderr`. */
export function writeStderr(ffi: Ffi, data: Ref<Slice<U8>>): Result<void, NativeIoError> {
  "use owned";
  return writeStreamImpl(ffi, data, true);
}

/** Flushes `stdout`. */
export function flushStdout(ffi: Ffi): void {
  "use owned";
  "use unsafe";
  ts_std_flush_stdout(ffi);
}

/** Flushes `stderr`. */
export function flushStderr(ffi: Ffi): void {
  "use owned";
  "use unsafe";
  ts_std_flush_stderr(ffi);
}

/** Monotonic clock timestamp in nanoseconds. */
export function monotonicNowNs(ffi: Ffi): i64 {
  "use owned";
  "use unsafe";
  return ts_std_monotonic_ns(ffi);
}

/** Monotonic clock timestamp in milliseconds. */
export function monotonicNowMs(ffi: Ffi): i64 {
  "use owned";
  return divTrunc(monotonicNowNs(ffi), toI64(1_000_000n));
}

/** Unix wall-clock timestamp in milliseconds since 1970-01-01T00:00:00Z. */
export function wallTimeMs(ffi: Ffi): i64 {
  "use owned";
  "use unsafe";
  return ts_std_wall_time_ms(ffi);
}

/** Sleeps for `ms` milliseconds. */
export function sleepMs(ffi: Ffi, ms: U32): void {
  "use owned";
  "use unsafe";
  ts_std_sleep_ms(ffi, ms);
}

/** Spawns a NUL-delimited `argv` command, waits for exit, and returns its exit code. */
export function runCommand(ffi: Ffi, argvNul: Ref<Slice<U8>>): Result<I32, NativeIoError> {
  "use owned";
  "use unsafe";
  if (argvNul.length === usize(0)) {
    return Result.err<NativeIoError>({ code: "invalid_arg", osErrno: i32(0) });
  }
  const res = ts_std_run_command(ffi, Ptr.ofConstSlice(argvNul), u32(argvNul.length));
  if (res.code !== TS_STD_OK) {
    return Result.err<NativeIoError>(mapIoError(res.code, res.os_errno));
  }
  return Result.ok<I32>(i32(res.value));
}

/** Spawns a detached NUL-delimited `argv` process without waiting for exit. */
export function spawnDetached(ffi: Ffi, argvNul: Ref<Slice<U8>>): Result<void, NativeIoError> {
  "use owned";
  "use unsafe";
  if (argvNul.length === usize(0)) {
    return Result.err<NativeIoError>({ code: "invalid_arg", osErrno: i32(0) });
  }
  return ioResToVoid(ts_std_spawn_detached(ffi, Ptr.ofConstSlice(argvNul), u32(argvNul.length)));
}
