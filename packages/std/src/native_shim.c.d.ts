declare module "c:local:native_shim.h:native_shim.c" {
  import type { CStruct, CType, ConstPtr, Ffi, Ptr, i32, i64, u32, u8 } from "@kw4r3n/triad-core";

  export const TS_STD_OK: i32;
  export const TS_STD_ERR_NOT_FOUND: i32;
  export const TS_STD_ERR_PERMISSION: i32;
  export const TS_STD_ERR_ALREADY_EXISTS: i32;
  export const TS_STD_ERR_IS_DIR: i32;
  export const TS_STD_ERR_NOT_DIR: i32;
  export const TS_STD_ERR_INVALID_ARG: i32;
  export const TS_STD_ERR_TOO_LARGE: i32;
  export const TS_STD_ERR_IO: i32;

  export type TS_StdIoRes = CStruct<{
    code: i32;
    os_errno: i32;
    value: i64;
  }>;

  export type TS_StdOpenRes = CStruct<{
    file: Ptr<CType<"TS_StdFile">>;
    code: i32;
    os_errno: i32;
    size_hint: i64;
  }>;

  export function ts_std_file_open_read(_ffi: Ffi, path: ConstPtr<u8>, path_len: u32): TS_StdOpenRes;
  export function ts_std_file_read(
    _ffi: Ffi,
    f: Ptr<CType<"TS_StdFile">>,
    dst: Ptr<u8>,
    dst_cap: u32,
  ): TS_StdIoRes;
  export function ts_std_file_close(_ffi: Ffi, f: Ptr<CType<"TS_StdFile">>): void;

  export function ts_std_write_file(
    _ffi: Ffi,
    path: ConstPtr<u8>,
    path_len: u32,
    data: ConstPtr<u8>,
    data_len: u32,
  ): TS_StdIoRes;
  export function ts_std_write_file_atomic(
    _ffi: Ffi,
    path: ConstPtr<u8>,
    path_len: u32,
    data: ConstPtr<u8>,
    data_len: u32,
  ): TS_StdIoRes;
  export function ts_std_file_exists(_ffi: Ffi, path: ConstPtr<u8>, path_len: u32): boolean;
  export function ts_std_is_directory(_ffi: Ffi, path: ConstPtr<u8>, path_len: u32): boolean;
  export function ts_std_mkdir_all(_ffi: Ffi, path: ConstPtr<u8>, path_len: u32): TS_StdIoRes;
  export function ts_std_remove_file(_ffi: Ffi, path: ConstPtr<u8>, path_len: u32): TS_StdIoRes;

  export function ts_std_env_len(_ffi: Ffi, name: ConstPtr<u8>, name_len: u32): TS_StdIoRes;
  export function ts_std_env_copy(
    _ffi: Ffi,
    name: ConstPtr<u8>,
    name_len: u32,
    dst: Ptr<u8>,
    dst_cap: u32,
  ): TS_StdIoRes;
  export function ts_std_cwd_len(_ffi: Ffi): TS_StdIoRes;
  export function ts_std_cwd_copy(_ffi: Ffi, dst: Ptr<u8>, dst_cap: u32): TS_StdIoRes;

  export function ts_std_write_stdout(_ffi: Ffi, data: ConstPtr<u8>, data_len: u32): TS_StdIoRes;
  export function ts_std_write_stderr(_ffi: Ffi, data: ConstPtr<u8>, data_len: u32): TS_StdIoRes;
  export function ts_std_flush_stdout(_ffi: Ffi): void;
  export function ts_std_flush_stderr(_ffi: Ffi): void;

  export function ts_std_monotonic_ns(_ffi: Ffi): i64;
  export function ts_std_wall_time_ms(_ffi: Ffi): i64;
  export function ts_std_sleep_ms(_ffi: Ffi, ms: u32): void;

  export function ts_std_run_command(_ffi: Ffi, argv_nul: ConstPtr<u8>, argv_len: u32): TS_StdIoRes;
  export function ts_std_spawn_detached(_ffi: Ffi, argv_nul: ConstPtr<u8>, argv_len: u32): TS_StdIoRes;
}
