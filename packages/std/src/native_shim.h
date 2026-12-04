#pragma once

#include <stdbool.h>
#include <stdint.h>

#define TS_STD_OK 0
#define TS_STD_ERR_NOT_FOUND 1
#define TS_STD_ERR_PERMISSION 2
#define TS_STD_ERR_ALREADY_EXISTS 3
#define TS_STD_ERR_IS_DIR 4
#define TS_STD_ERR_NOT_DIR 5
#define TS_STD_ERR_INVALID_ARG 6
#define TS_STD_ERR_TOO_LARGE 7
#define TS_STD_ERR_IO 8

typedef struct TS_StdFile TS_StdFile;

typedef struct TS_StdIoRes {
  int32_t code;
  int32_t os_errno;
  int64_t value;
} TS_StdIoRes;

typedef struct TS_StdOpenRes {
  TS_StdFile *file;
  int32_t code;
  int32_t os_errno;
  int64_t size_hint;
} TS_StdOpenRes;

TS_StdOpenRes ts_std_file_open_read(const uint8_t *path, uint32_t path_len);
TS_StdIoRes ts_std_file_read(TS_StdFile *f, uint8_t *dst, uint32_t dst_cap);
void ts_std_file_close(TS_StdFile *f);

TS_StdIoRes ts_std_write_file(
    const uint8_t *path, uint32_t path_len, const uint8_t *data, uint32_t data_len);
TS_StdIoRes ts_std_write_file_atomic(
    const uint8_t *path, uint32_t path_len, const uint8_t *data, uint32_t data_len);
bool ts_std_file_exists(const uint8_t *path, uint32_t path_len);
bool ts_std_is_directory(const uint8_t *path, uint32_t path_len);
TS_StdIoRes ts_std_mkdir_all(const uint8_t *path, uint32_t path_len);
TS_StdIoRes ts_std_remove_file(const uint8_t *path, uint32_t path_len);

TS_StdIoRes ts_std_env_len(const uint8_t *name, uint32_t name_len);
TS_StdIoRes ts_std_env_copy(const uint8_t *name, uint32_t name_len, uint8_t *dst, uint32_t dst_cap);
TS_StdIoRes ts_std_cwd_len(void);
TS_StdIoRes ts_std_cwd_copy(uint8_t *dst, uint32_t dst_cap);

TS_StdIoRes ts_std_write_stdout(const uint8_t *data, uint32_t data_len);
TS_StdIoRes ts_std_write_stderr(const uint8_t *data, uint32_t data_len);
void ts_std_flush_stdout(void);
void ts_std_flush_stderr(void);

int64_t ts_std_monotonic_ns(void);
int64_t ts_std_wall_time_ms(void);
void ts_std_sleep_ms(uint32_t ms);

TS_StdIoRes ts_std_run_command(const uint8_t *argv_nul, uint32_t argv_len);
TS_StdIoRes ts_std_spawn_detached(const uint8_t *argv_nul, uint32_t argv_len);
