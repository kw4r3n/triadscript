#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif

#include "native_shim.h"

#include <errno.h>
#include <limits.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <direct.h>
#include <fcntl.h>
#include <io.h>
#include <process.h>
#include <sys/stat.h>
#include <wchar.h>
#include <windows.h>
#else
#include <fcntl.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#endif

struct TS_StdFile {
  FILE *fp;
};

static _Atomic uint64_t triad_tmp_seq = 0u;

static int32_t ts_map_errno(int err) {
  switch (err) {
    case 0:
      return TS_STD_OK;
    case ENOENT:
      return TS_STD_ERR_NOT_FOUND;
    case EACCES:
    case EPERM:
      return TS_STD_ERR_PERMISSION;
    case EEXIST:
      return TS_STD_ERR_ALREADY_EXISTS;
    case EISDIR:
      return TS_STD_ERR_IS_DIR;
    case ENOTDIR:
      return TS_STD_ERR_NOT_DIR;
    case EINVAL:
    case ENAMETOOLONG:
      return TS_STD_ERR_INVALID_ARG;
    default:
      return TS_STD_ERR_IO;
  }
}

static TS_StdIoRes ts_io_ok(int64_t value) {
  TS_StdIoRes r;
  r.code = TS_STD_OK;
  r.os_errno = 0;
  r.value = value;
  return r;
}

static TS_StdIoRes ts_io_err(int32_t code, int32_t os_errno) {
  TS_StdIoRes r;
  r.code = code;
  r.os_errno = os_errno;
  r.value = 0;
  return r;
}

static TS_StdIoRes ts_io_errno(int err) {
  return ts_io_err(ts_map_errno(err), (int32_t)err);
}

static bool ts_has_nul(const uint8_t *ptr, uint32_t len) {
  if (len == 0u) return false;
  if (!ptr) return true;
  return memchr(ptr, 0, (size_t)len) != NULL;
}

static char *ts_dup_cstr_nonempty(const uint8_t *ptr, uint32_t len, int32_t *out_code) {
  if (len == 0u || !ptr || ts_has_nul(ptr, len)) {
    if (out_code) *out_code = TS_STD_ERR_INVALID_ARG;
    return NULL;
  }
  char *buf = (char *)malloc((size_t)len + 1u);
  if (!buf) {
    if (out_code) *out_code = TS_STD_ERR_IO;
    return NULL;
  }
  memcpy(buf, ptr, (size_t)len);
  buf[len] = '\0';
  return buf;
}

static int ts_current_pid(void) {
#ifdef _WIN32
  return _getpid();
#else
  return (int)getpid();
#endif
}

#ifdef _WIN32

static int32_t ts_map_win_err(DWORD err) {
  switch (err) {
    case ERROR_SUCCESS:
      return TS_STD_OK;
    case ERROR_FILE_NOT_FOUND:
    case ERROR_PATH_NOT_FOUND:
      return TS_STD_ERR_NOT_FOUND;
    case ERROR_ACCESS_DENIED:
    case ERROR_SHARING_VIOLATION:
      return TS_STD_ERR_PERMISSION;
    case ERROR_FILE_EXISTS:
    case ERROR_ALREADY_EXISTS:
      return TS_STD_ERR_ALREADY_EXISTS;
    case ERROR_DIRECTORY:
      return TS_STD_ERR_NOT_DIR;
    case ERROR_INVALID_PARAMETER:
    case ERROR_BAD_PATHNAME:
    case ERROR_INVALID_NAME:
      return TS_STD_ERR_INVALID_ARG;
    default:
      return TS_STD_ERR_IO;
  }
}

static wchar_t *ts_utf8_to_wide_len(const char *utf8, size_t len, int32_t *out_code) {
  if (len == 0u) {
    wchar_t *empty = (wchar_t *)malloc(sizeof(wchar_t));
    if (!empty) {
      if (out_code) *out_code = TS_STD_ERR_IO;
      return NULL;
    }
    empty[0] = L'\0';
    return empty;
  }
  if (len > (size_t)INT_MAX) {
    if (out_code) *out_code = TS_STD_ERR_TOO_LARGE;
    return NULL;
  }
  int wlen = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, (int)len, NULL, 0);
  if (wlen <= 0) {
    if (out_code) *out_code = TS_STD_ERR_INVALID_ARG;
    return NULL;
  }
  wchar_t *wbuf = (wchar_t *)malloc(((size_t)wlen + 1u) * sizeof(wchar_t));
  if (!wbuf) {
    if (out_code) *out_code = TS_STD_ERR_IO;
    return NULL;
  }
  int written = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8, (int)len, wbuf, wlen);
  if (written <= 0) {
    free(wbuf);
    if (out_code) *out_code = TS_STD_ERR_INVALID_ARG;
    return NULL;
  }
  wbuf[written] = L'\0';
  return wbuf;
}

static wchar_t *ts_path_to_wide(const uint8_t *ptr, uint32_t len, int32_t *out_code) {
  if (len == 0u || !ptr || ts_has_nul(ptr, len)) {
    if (out_code) *out_code = TS_STD_ERR_INVALID_ARG;
    return NULL;
  }
  return ts_utf8_to_wide_len((const char *)ptr, (size_t)len, out_code);
}

static char *ts_wide_to_utf8(const wchar_t *wstr, size_t *out_len, int32_t *out_code) {
  if (!wstr) {
    if (out_code) *out_code = TS_STD_ERR_INVALID_ARG;
    return NULL;
  }
  if (wstr[0] == L'\0') {
    char *buf = (char *)malloc(1u);
    if (!buf) {
      if (out_code) *out_code = TS_STD_ERR_IO;
      return NULL;
    }
    buf[0] = '\0';
    if (out_len) *out_len = 0u;
    return buf;
  }
  int bytes = WideCharToMultiByte(CP_UTF8, 0, wstr, -1, NULL, 0, NULL, NULL);
  if (bytes <= 1) {
    if (out_code) *out_code = TS_STD_ERR_IO;
    return NULL;
  }
  char *buf = (char *)malloc((size_t)bytes);
  if (!buf) {
    if (out_code) *out_code = TS_STD_ERR_IO;
    return NULL;
  }
  int written = WideCharToMultiByte(CP_UTF8, 0, wstr, -1, buf, bytes, NULL, NULL);
  if (written <= 0) {
    free(buf);
    if (out_code) *out_code = TS_STD_ERR_IO;
    return NULL;
  }
  if (out_len) *out_len = (size_t)(written - 1);
  return buf;
}

#endif

static TS_StdIoRes ts_write_stream(FILE *fp, const uint8_t *data, uint32_t data_len) {
  if (data_len == 0u) return ts_io_ok(0);
  if (!data) return ts_io_err(TS_STD_ERR_INVALID_ARG, EINVAL);
  size_t total = (size_t)data_len;
  errno = 0;
  size_t written = fwrite(data, 1u, total, fp);
  if (written < total || ferror(fp)) {
    int err = errno != 0 ? errno : EIO;
    clearerr(fp);
    return ts_io_errno(err);
  }
  return ts_io_ok((int64_t)written);
}

static bool ts_write_all_fp(FILE *fp, const uint8_t *data, uint32_t data_len) {
  size_t total = (size_t)data_len;
  size_t off = 0u;
  while (off < total) {
    size_t n = fwrite(data + off, 1u, total - off, fp);
    if (n == 0u) return false;
    off += n;
  }
  return true;
}

TS_StdOpenRes ts_std_file_open_read(const uint8_t *path, uint32_t path_len) {
  TS_StdOpenRes res;
  res.file = NULL;
  res.code = TS_STD_OK;
  res.os_errno = 0;
  res.size_hint = 0;

  int32_t arg_code = TS_STD_OK;
#ifdef _WIN32
  wchar_t *wpath = ts_path_to_wide(path, path_len, &arg_code);
  if (!wpath) {
    res.code = arg_code;
    res.os_errno = EINVAL;
    return res;
  }
  struct _stat64 st;
  if (_wstat64(wpath, &st) == 0 && (st.st_mode & _S_IFDIR) != 0) {
    free(wpath);
    res.code = TS_STD_ERR_IS_DIR;
    res.os_errno = EISDIR;
    return res;
  }
  FILE *fp = _wfopen(wpath, L"rb");
  int open_err = fp ? 0 : errno;
  free(wpath);
  if (!fp) {
    res.code = ts_map_errno(open_err);
    res.os_errno = (int32_t)open_err;
    return res;
  }
  struct _stat64 fst;
  if (_fstat64(_fileno(fp), &fst) == 0 && fst.st_size >= 0) {
    res.size_hint = (int64_t)fst.st_size;
  }
#else
  char *cpath = ts_dup_cstr_nonempty(path, path_len, &arg_code);
  if (!cpath) {
    res.code = arg_code;
    res.os_errno = EINVAL;
    return res;
  }
  int fd = open(cpath, O_RDONLY | O_CLOEXEC);
  int open_err = fd >= 0 ? 0 : errno;
  free(cpath);
  if (fd < 0) {
    res.code = ts_map_errno(open_err);
    res.os_errno = (int32_t)open_err;
    return res;
  }
  FILE *fp = fdopen(fd, "rb");
  if (!fp) {
    open_err = errno;
    close(fd);
    res.code = ts_map_errno(open_err);
    res.os_errno = (int32_t)open_err;
    return res;
  }
  struct stat fst;
  if (fstat(fileno(fp), &fst) == 0) {
    if (S_ISDIR(fst.st_mode)) {
      fclose(fp);
      res.code = TS_STD_ERR_IS_DIR;
      res.os_errno = EISDIR;
      return res;
    }
    if (fst.st_size >= 0) {
      res.size_hint = (int64_t)fst.st_size;
    }
  }
#endif
  TS_StdFile *handle = (TS_StdFile *)malloc(sizeof(TS_StdFile));
  if (!handle) {
    fclose(fp);
    res.code = TS_STD_ERR_IO;
    res.os_errno = ENOMEM;
    return res;
  }
  handle->fp = fp;
  res.file = handle;
  return res;
}

TS_StdIoRes ts_std_file_read(TS_StdFile *f, uint8_t *dst, uint32_t dst_cap) {
  if (!f || !f->fp) return ts_io_err(TS_STD_ERR_INVALID_ARG, EINVAL);
  if (dst_cap == 0u) return ts_io_ok(0);
  if (!dst) return ts_io_err(TS_STD_ERR_INVALID_ARG, EINVAL);
  errno = 0;
  size_t n = fread(dst, 1u, (size_t)dst_cap, f->fp);
  if (ferror(f->fp)) {
    return ts_io_errno(errno != 0 ? errno : EIO);
  }
  return ts_io_ok((int64_t)n);
}

void ts_std_file_close(TS_StdFile *f) {
  if (!f) return;
  if (f->fp) {
    fclose(f->fp);
    f->fp = NULL;
  }
  free(f);
}

TS_StdIoRes ts_std_write_file(
    const uint8_t *path, uint32_t path_len, const uint8_t *data, uint32_t data_len) {
  if (data_len > 0u && !data) return ts_io_err(TS_STD_ERR_INVALID_ARG, EINVAL);
  int32_t arg_code = TS_STD_OK;
#ifdef _WIN32
  wchar_t *wpath = ts_path_to_wide(path, path_len, &arg_code);
  if (!wpath) return ts_io_err(arg_code, EINVAL);
  FILE *fp = _wfopen(wpath, L"wb");
  int open_err = fp ? 0 : errno;
  free(wpath);
#else
  char *cpath = ts_dup_cstr_nonempty(path, path_len, &arg_code);
  if (!cpath) return ts_io_err(arg_code, EINVAL);
  int fd = open(cpath, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0666);
  int open_err = fd >= 0 ? 0 : errno;
  free(cpath);
  if (fd < 0) return ts_io_errno(open_err);
  FILE *fp = fdopen(fd, "wb");
  if (!fp) {
    open_err = errno;
    close(fd);
    return ts_io_errno(open_err);
  }
#endif
  if (!fp) return ts_io_errno(open_err);
  errno = 0;
  bool ok = data_len == 0u || ts_write_all_fp(fp, data, data_len);
  int write_err = ok ? 0 : (errno != 0 ? errno : EIO);
  if (ok) {
    errno = 0;
    if (fflush(fp) != 0) {
      ok = false;
      write_err = errno != 0 ? errno : EIO;
    }
  }
  errno = 0;
  if (fclose(fp) != 0 && ok) {
    ok = false;
    write_err = errno != 0 ? errno : EIO;
  }
  return ok ? ts_io_ok((int64_t)data_len) : ts_io_errno(write_err);
}

TS_StdIoRes ts_std_write_file_atomic(
    const uint8_t *path, uint32_t path_len, const uint8_t *data, uint32_t data_len) {
  if (data_len > 0u && !data) return ts_io_err(TS_STD_ERR_INVALID_ARG, EINVAL);
  int32_t arg_code = TS_STD_OK;
  char *cpath = ts_dup_cstr_nonempty(path, path_len, &arg_code);
  if (!cpath) return ts_io_err(arg_code, EINVAL);

  int pid = ts_current_pid();
  size_t tmp_cap = (size_t)path_len + 64u;
  char *tmp_path = (char *)malloc(tmp_cap);
  if (!tmp_path) {
    free(cpath);
    return ts_io_err(TS_STD_ERR_IO, ENOMEM);
  }

#ifdef _WIN32
  wchar_t *wpath = ts_utf8_to_wide_len(cpath, strlen(cpath), &arg_code);
  if (!wpath) {
    free(cpath);
    free(tmp_path);
    return ts_io_err(arg_code, EINVAL);
  }
  int fd = -1;
  wchar_t *wtmp = NULL;
  for (int attempt = 0; attempt < 8; attempt++) {
    uint64_t seq = atomic_fetch_add_explicit(&triad_tmp_seq, 1u, memory_order_relaxed) + 1u;
    snprintf(tmp_path, tmp_cap, "%s.triad.tmp.%d.%llu", cpath, pid, (unsigned long long)seq);
    wtmp = ts_utf8_to_wide_len(tmp_path, strlen(tmp_path), &arg_code);
    if (!wtmp) {
      free(cpath);
      free(tmp_path);
      free(wpath);
      return ts_io_err(arg_code, EINVAL);
    }
    fd = _wopen(wtmp, _O_WRONLY | _O_CREAT | _O_EXCL | _O_BINARY | _O_NOINHERIT, _S_IREAD | _S_IWRITE);
    if (fd >= 0 || errno != EEXIST) break;
    free(wtmp);
    wtmp = NULL;
  }
  free(cpath);
  free(tmp_path);
  if (fd < 0) {
    int open_err = errno;
    free(wpath);
    free(wtmp);
    return ts_io_errno(open_err);
  }
  FILE *fp = _fdopen(fd, "wb");
  if (!fp) {
    int open_err = errno;
    _close(fd);
    _wunlink(wtmp);
    free(wpath);
    free(wtmp);
    return ts_io_errno(open_err);
  }
  errno = 0;
  bool ok = data_len == 0u || ts_write_all_fp(fp, data, data_len);
  int write_err = ok ? 0 : (errno != 0 ? errno : EIO);
  if (ok) {
    errno = 0;
    if (fflush(fp) != 0) {
      ok = false;
      write_err = errno != 0 ? errno : EIO;
    }
  }
  if (ok) {
    errno = 0;
    if (_commit(_fileno(fp)) != 0) {
      ok = false;
      write_err = errno != 0 ? errno : EIO;
    }
  }
  errno = 0;
  if (fclose(fp) != 0 && ok) {
    ok = false;
    write_err = errno != 0 ? errno : EIO;
  }
  if (!ok) {
    _wunlink(wtmp);
    free(wpath);
    free(wtmp);
    return ts_io_errno(write_err);
  }
  if (!MoveFileExW(wtmp, wpath, MOVEFILE_REPLACE_EXISTING)) {
    DWORD werr = GetLastError();
    _wunlink(wtmp);
    free(wpath);
    free(wtmp);
    return ts_io_err(ts_map_win_err(werr), (int32_t)werr);
  }
  free(wpath);
  free(wtmp);
  return ts_io_ok((int64_t)data_len);
#else
  int fd = -1;
  for (int attempt = 0; attempt < 8; attempt++) {
    uint64_t seq = atomic_fetch_add_explicit(&triad_tmp_seq, 1u, memory_order_relaxed) + 1u;
    snprintf(tmp_path, tmp_cap, "%s.triad.tmp.%d.%llu", cpath, pid, (unsigned long long)seq);
    fd = open(tmp_path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0666);
    if (fd >= 0 || errno != EEXIST) break;
  }
  if (fd < 0) {
    int open_err = errno;
    free(cpath);
    free(tmp_path);
    return ts_io_errno(open_err);
  }
  FILE *fp = fdopen(fd, "wb");
  if (!fp) {
    int open_err = errno;
    close(fd);
    unlink(tmp_path);
    free(cpath);
    free(tmp_path);
    return ts_io_errno(open_err);
  }
  errno = 0;
  bool ok = data_len == 0u || ts_write_all_fp(fp, data, data_len);
  int write_err = ok ? 0 : (errno != 0 ? errno : EIO);
  if (ok) {
    errno = 0;
    if (fflush(fp) != 0) {
      ok = false;
      write_err = errno != 0 ? errno : EIO;
    }
  }
  if (ok) {
    errno = 0;
    if (fsync(fileno(fp)) != 0) {
      ok = false;
      write_err = errno != 0 ? errno : EIO;
    }
  }
  errno = 0;
  if (fclose(fp) != 0 && ok) {
    ok = false;
    write_err = errno != 0 ? errno : EIO;
  }
  if (!ok) {
    unlink(tmp_path);
    free(cpath);
    free(tmp_path);
    return ts_io_errno(write_err);
  }
  if (rename(tmp_path, cpath) != 0) {
    int ren_err = errno;
    unlink(tmp_path);
    free(cpath);
    free(tmp_path);
    return ts_io_errno(ren_err);
  }
  free(cpath);
  free(tmp_path);
  return ts_io_ok((int64_t)data_len);
#endif
}

bool ts_std_file_exists(const uint8_t *path, uint32_t path_len) {
#ifdef _WIN32
  int32_t code = TS_STD_OK;
  wchar_t *wpath = ts_path_to_wide(path, path_len, &code);
  if (!wpath) return false;
  struct _stat64 st;
  bool exists = _wstat64(wpath, &st) == 0;
  free(wpath);
  return exists;
#else
  int32_t code = TS_STD_OK;
  char *cpath = ts_dup_cstr_nonempty(path, path_len, &code);
  if (!cpath) return false;
  struct stat st;
  bool exists = stat(cpath, &st) == 0;
  free(cpath);
  return exists;
#endif
}

bool ts_std_is_directory(const uint8_t *path, uint32_t path_len) {
#ifdef _WIN32
  int32_t code = TS_STD_OK;
  wchar_t *wpath = ts_path_to_wide(path, path_len, &code);
  if (!wpath) return false;
  struct _stat64 st;
  bool is_dir = _wstat64(wpath, &st) == 0 && (st.st_mode & _S_IFDIR) != 0;
  free(wpath);
  return is_dir;
#else
  int32_t code = TS_STD_OK;
  char *cpath = ts_dup_cstr_nonempty(path, path_len, &code);
  if (!cpath) return false;
  struct stat st;
  bool is_dir = stat(cpath, &st) == 0 && S_ISDIR(st.st_mode);
  free(cpath);
  return is_dir;
#endif
}

static bool ts_is_sep(char ch) {
#ifdef _WIN32
  return ch == '/' || ch == '\\';
#else
  return ch == '/';
#endif
}

static TS_StdIoRes ts_mkdir_single(const char *sub) {
#ifdef _WIN32
  int32_t code = TS_STD_OK;
  wchar_t *wsub = ts_utf8_to_wide_len(sub, strlen(sub), &code);
  if (!wsub) return ts_io_err(code, EINVAL);
  int rc = _wmkdir(wsub);
  int err = rc == 0 ? 0 : errno;
  if (rc == 0) {
    free(wsub);
    return ts_io_ok(0);
  }
  if (err == EEXIST) {
    struct _stat64 st;
    if (_wstat64(wsub, &st) == 0 && (st.st_mode & _S_IFDIR) != 0) {
      free(wsub);
      return ts_io_ok(0);
    }
    free(wsub);
    return ts_io_err(TS_STD_ERR_NOT_DIR, ENOTDIR);
  }
  free(wsub);
  return ts_io_errno(err);
#else
  if (mkdir(sub, 0777) == 0) {
    return ts_io_ok(0);
  }
  int err = errno;
  if (err == EEXIST) {
    struct stat st;
    if (stat(sub, &st) == 0 && S_ISDIR(st.st_mode)) {
      return ts_io_ok(0);
    }
    return ts_io_err(TS_STD_ERR_NOT_DIR, ENOTDIR);
  }
  return ts_io_errno(err);
#endif
}

TS_StdIoRes ts_std_mkdir_all(const uint8_t *path, uint32_t path_len) {
  int32_t arg_code = TS_STD_OK;
  char *cpath = ts_dup_cstr_nonempty(path, path_len, &arg_code);
  if (!cpath) return ts_io_err(arg_code, EINVAL);

  size_t len = strlen(cpath);
  while (len > 1u && ts_is_sep(cpath[len - 1u])) {
#ifdef _WIN32
    if (len == 3u && cpath[1] == ':') break;
#endif
    cpath[--len] = '\0';
  }

  size_t start = 0u;
#ifdef _WIN32
  if (len >= 2u && cpath[1] == ':') {
    start = 2u;
    if (len >= 3u && ts_is_sep(cpath[2])) start = 3u;
  } else if (len >= 2u && ts_is_sep(cpath[0]) && ts_is_sep(cpath[1])) {
    start = 2u;
  } else if (ts_is_sep(cpath[0])) {
    start = 1u;
  }
#else
  if (cpath[0] == '/') start = 1u;
#endif

  if (start == len) {
    free(cpath);
    return ts_io_ok(0);
  }

  for (size_t i = start; i <= len; i++) {
    if (i == len || ts_is_sep(cpath[i])) {
      char saved = cpath[i];
      if (i > start) {
        cpath[i] = '\0';
        TS_StdIoRes step = ts_mkdir_single(cpath);
        cpath[i] = saved;
        if (step.code != TS_STD_OK) {
          free(cpath);
          return step;
        }
      }
      while (i + 1u < len && ts_is_sep(cpath[i + 1u])) i++;
    }
  }
  free(cpath);
  return ts_io_ok(0);
}

TS_StdIoRes ts_std_remove_file(const uint8_t *path, uint32_t path_len) {
  int32_t arg_code = TS_STD_OK;
#ifdef _WIN32
  wchar_t *wpath = ts_path_to_wide(path, path_len, &arg_code);
  if (!wpath) return ts_io_err(arg_code, EINVAL);
  int rc = _wunlink(wpath);
  int err = rc == 0 ? 0 : errno;
  free(wpath);
  return rc == 0 ? ts_io_ok(0) : ts_io_errno(err);
#else
  char *cpath = ts_dup_cstr_nonempty(path, path_len, &arg_code);
  if (!cpath) return ts_io_err(arg_code, EINVAL);
  int rc = unlink(cpath);
  int err = rc == 0 ? 0 : errno;
  free(cpath);
  return rc == 0 ? ts_io_ok(0) : ts_io_errno(err);
#endif
}

TS_StdIoRes ts_std_env_len(const uint8_t *name, uint32_t name_len) {
  int32_t arg_code = TS_STD_OK;
#ifdef _WIN32
  wchar_t *wname = ts_path_to_wide(name, name_len, &arg_code);
  if (!wname) return ts_io_err(arg_code, EINVAL);
  const wchar_t *wval = _wgetenv(wname);
  free(wname);
  if (!wval) return ts_io_err(TS_STD_ERR_NOT_FOUND, ENOENT);
  size_t utf8_len = 0u;
  char *u = ts_wide_to_utf8(wval, &utf8_len, &arg_code);
  if (!u) return ts_io_err(arg_code, EIO);
  free(u);
  return ts_io_ok((int64_t)utf8_len);
#else
  char *cname = ts_dup_cstr_nonempty(name, name_len, &arg_code);
  if (!cname) return ts_io_err(arg_code, EINVAL);
  const char *val = getenv(cname);
  free(cname);
  if (!val) return ts_io_err(TS_STD_ERR_NOT_FOUND, ENOENT);
  return ts_io_ok((int64_t)strlen(val));
#endif
}

TS_StdIoRes ts_std_env_copy(const uint8_t *name, uint32_t name_len, uint8_t *dst, uint32_t dst_cap) {
  int32_t arg_code = TS_STD_OK;
#ifdef _WIN32
  wchar_t *wname = ts_path_to_wide(name, name_len, &arg_code);
  if (!wname) return ts_io_err(arg_code, EINVAL);
  const wchar_t *wval = _wgetenv(wname);
  free(wname);
  if (!wval) return ts_io_err(TS_STD_ERR_NOT_FOUND, ENOENT);
  size_t utf8_len = 0u;
  char *u = ts_wide_to_utf8(wval, &utf8_len, &arg_code);
  if (!u) return ts_io_err(arg_code, EIO);
  if (utf8_len > (size_t)dst_cap) {
    free(u);
    return ts_io_err(TS_STD_ERR_TOO_LARGE, ERANGE);
  }
  if (utf8_len > 0u) {
    if (!dst) {
      free(u);
      return ts_io_err(TS_STD_ERR_INVALID_ARG, EINVAL);
    }
    memcpy(dst, u, utf8_len);
  }
  free(u);
  return ts_io_ok((int64_t)utf8_len);
#else
  char *cname = ts_dup_cstr_nonempty(name, name_len, &arg_code);
  if (!cname) return ts_io_err(arg_code, EINVAL);
  const char *val = getenv(cname);
  free(cname);
  if (!val) return ts_io_err(TS_STD_ERR_NOT_FOUND, ENOENT);
  size_t vlen = strlen(val);
  if (vlen > (size_t)dst_cap) {
    return ts_io_err(TS_STD_ERR_TOO_LARGE, ERANGE);
  }
  if (vlen > 0u) {
    if (!dst) return ts_io_err(TS_STD_ERR_INVALID_ARG, EINVAL);
    memcpy(dst, val, vlen);
  }
  return ts_io_ok((int64_t)vlen);
#endif
}

static char *ts_alloc_cwd_utf8(size_t *out_len, TS_StdIoRes *out_err) {
#ifdef _WIN32
  wchar_t *wcwd = _wgetcwd(NULL, 0);
  if (!wcwd) {
    *out_err = ts_io_errno(errno != 0 ? errno : EIO);
    return NULL;
  }
  int32_t code = TS_STD_OK;
  char *u = ts_wide_to_utf8(wcwd, out_len, &code);
  free(wcwd);
  if (!u) {
    *out_err = ts_io_err(code, EIO);
    return NULL;
  }
  return u;
#else
  size_t cap = 256u;
  for (;;) {
    char *buf = (char *)malloc(cap);
    if (!buf) {
      *out_err = ts_io_err(TS_STD_ERR_IO, ENOMEM);
      return NULL;
    }
    if (getcwd(buf, cap) != NULL) {
      *out_len = strlen(buf);
      return buf;
    }
    int err = errno;
    free(buf);
    if (err == ERANGE && cap < (size_t)(1u << 20)) {
      cap *= 2u;
      continue;
    }
    *out_err = ts_io_errno(err);
    return NULL;
  }
#endif
}

TS_StdIoRes ts_std_cwd_len(void) {
  size_t len = 0u;
  TS_StdIoRes err = ts_io_ok(0);
  char *cwd = ts_alloc_cwd_utf8(&len, &err);
  if (!cwd) return err;
  free(cwd);
  return ts_io_ok((int64_t)len);
}

TS_StdIoRes ts_std_cwd_copy(uint8_t *dst, uint32_t dst_cap) {
  size_t len = 0u;
  TS_StdIoRes err = ts_io_ok(0);
  char *cwd = ts_alloc_cwd_utf8(&len, &err);
  if (!cwd) return err;
  if (len > (size_t)dst_cap) {
    free(cwd);
    return ts_io_err(TS_STD_ERR_TOO_LARGE, ERANGE);
  }
  if (len > 0u) {
    if (!dst) {
      free(cwd);
      return ts_io_err(TS_STD_ERR_INVALID_ARG, EINVAL);
    }
    memcpy(dst, cwd, len);
  }
  free(cwd);
  return ts_io_ok((int64_t)len);
}

TS_StdIoRes ts_std_write_stdout(const uint8_t *data, uint32_t data_len) {
  return ts_write_stream(stdout, data, data_len);
}

TS_StdIoRes ts_std_write_stderr(const uint8_t *data, uint32_t data_len) {
  return ts_write_stream(stderr, data, data_len);
}

void ts_std_flush_stdout(void) {
  fflush(stdout);
}

void ts_std_flush_stderr(void) {
  fflush(stderr);
}

int64_t ts_std_monotonic_ns(void) {
#ifdef _WIN32
  LARGE_INTEGER freq;
  LARGE_INTEGER cnt;
  if (!QueryPerformanceFrequency(&freq) || freq.QuadPart <= 0) return 0;
  if (!QueryPerformanceCounter(&cnt)) return 0;
  int64_t sec = cnt.QuadPart / freq.QuadPart;
  int64_t rem = cnt.QuadPart % freq.QuadPart;
  return sec * 1000000000LL + (rem * 1000000000LL) / freq.QuadPart;
#else
  struct timespec ts;
  if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
  return (int64_t)ts.tv_sec * 1000000000LL + (int64_t)ts.tv_nsec;
#endif
}

int64_t ts_std_wall_time_ms(void) {
#ifdef _WIN32
  FILETIME ft;
  GetSystemTimeAsFileTime(&ft);
  ULARGE_INTEGER ui;
  ui.LowPart = ft.dwLowDateTime;
  ui.HighPart = ft.dwHighDateTime;
  uint64_t ticks = ui.QuadPart;
  const uint64_t unix_epoch_ticks = 116444736000000000ULL;
  if (ticks <= unix_epoch_ticks) return 0;
  return (int64_t)((ticks - unix_epoch_ticks) / 10000ULL);
#else
  struct timespec ts;
  if (clock_gettime(CLOCK_REALTIME, &ts) != 0) return 0;
  return (int64_t)ts.tv_sec * 1000LL + (int64_t)(ts.tv_nsec / 1000000L);
#endif
}

void ts_std_sleep_ms(uint32_t ms) {
  if (ms == 0u) return;
#ifdef _WIN32
  Sleep((DWORD)ms);
#else
  struct timespec req;
  struct timespec rem;
  req.tv_sec = (time_t)(ms / 1000u);
  req.tv_nsec = (long)((ms % 1000u) * 1000000u);
  while (nanosleep(&req, &rem) == -1 && errno == EINTR) {
    req = rem;
  }
#endif
}

static size_t ts_count_argv_nul(const uint8_t *argv_nul, uint32_t argv_len) {
  if (!argv_nul || argv_len == 0u) return 0u;
  size_t count = 0u;
  uint32_t start = 0u;
  for (uint32_t i = 0u; i < argv_len; i++) {
    if (argv_nul[i] == 0u) {
      if (i >= start) count++;
      start = i + 1u;
    }
  }
  if (start < argv_len) count++;
  return count;
}

static bool ts_extract_argv_nul(
    const uint8_t *argv_nul, uint32_t argv_len, char **out_argv, size_t max_argc) {
  size_t idx = 0u;
  uint32_t start = 0u;
  for (uint32_t i = 0u; i <= argv_len && idx < max_argc; i++) {
    if (i == argv_len || argv_nul[i] == 0u) {
      if (i == argv_len && start >= argv_len) break;
      uint32_t slen = i - start;
      char *s = (char *)malloc((size_t)slen + 1u);
      if (!s) {
        for (size_t j = 0u; j < idx; j++) free(out_argv[j]);
        return false;
      }
      if (slen > 0u) memcpy(s, argv_nul + start, (size_t)slen);
      s[slen] = '\0';
      out_argv[idx++] = s;
      start = i + 1u;
    }
  }
  out_argv[idx] = NULL;
  return true;
}

#ifdef _WIN32

static void ts_win_append_quoted(
    wchar_t *dst, size_t *pos, size_t cap, const wchar_t *arg, bool write) {
  size_t len = wcslen(arg);
  bool need_quotes = len == 0u;
  for (size_t i = 0u; i < len; i++) {
    if (arg[i] == L' ' || arg[i] == L'\t' || arg[i] == L'"') {
      need_quotes = true;
      break;
    }
  }
#define EMIT_CH(ch)                   \
  do {                                \
    if (write && *pos < cap) dst[*pos] = (ch); \
    (*pos)++;                         \
  } while (0)

  if (!need_quotes) {
    for (size_t i = 0u; i < len; i++) EMIT_CH(arg[i]);
    return;
  }
  EMIT_CH(L'"');
  for (size_t i = 0u; i < len;) {
    size_t backslashes = 0u;
    while (i < len && arg[i] == L'\\') {
      backslashes++;
      i++;
    }
    if (i == len) {
      for (size_t b = 0u; b < backslashes * 2u; b++) EMIT_CH(L'\\');
      break;
    }
    if (arg[i] == L'"') {
      for (size_t b = 0u; b < backslashes * 2u + 1u; b++) EMIT_CH(L'\\');
      EMIT_CH(L'"');
      i++;
    } else {
      for (size_t b = 0u; b < backslashes; b++) EMIT_CH(L'\\');
      EMIT_CH(arg[i]);
      i++;
    }
  }
  EMIT_CH(L'"');
#undef EMIT_CH
}

static wchar_t *ts_build_win_cmdline(char *const *argv, size_t argc, int32_t *out_code) {
  wchar_t **wargs = (wchar_t **)calloc(argc, sizeof(wchar_t *));
  if (!wargs) {
    *out_code = TS_STD_ERR_IO;
    return NULL;
  }
  for (size_t i = 0u; i < argc; i++) {
    wargs[i] = ts_utf8_to_wide_len(argv[i], strlen(argv[i]), out_code);
    if (!wargs[i]) {
      for (size_t j = 0u; j < i; j++) free(wargs[j]);
      free(wargs);
      return NULL;
    }
  }
  size_t needed = 0u;
  for (size_t i = 0u; i < argc; i++) {
    if (i > 0u) needed++;
    ts_win_append_quoted(NULL, &needed, 0u, wargs[i], false);
  }
  wchar_t *cmdline = (wchar_t *)malloc((needed + 1u) * sizeof(wchar_t));
  if (!cmdline) {
    for (size_t i = 0u; i < argc; i++) free(wargs[i]);
    free(wargs);
    *out_code = TS_STD_ERR_IO;
    return NULL;
  }
  size_t pos = 0u;
  for (size_t i = 0u; i < argc; i++) {
    if (i > 0u) cmdline[pos++] = L' ';
    ts_win_append_quoted(cmdline, &pos, needed, wargs[i], true);
  }
  cmdline[pos] = L'\0';
  for (size_t i = 0u; i < argc; i++) free(wargs[i]);
  free(wargs);
  return cmdline;
}

static TS_StdIoRes ts_win_spawn(
    const uint8_t *argv_nul, uint32_t argv_len, bool wait_child) {
  size_t argc = ts_count_argv_nul(argv_nul, argv_len);
  if (argc == 0u) return ts_io_err(TS_STD_ERR_INVALID_ARG, EINVAL);
  char **argv = (char **)calloc(argc + 1u, sizeof(char *));
  if (!argv) return ts_io_err(TS_STD_ERR_IO, ENOMEM);
  if (!ts_extract_argv_nul(argv_nul, argv_len, argv, argc)) {
    free(argv);
    return ts_io_err(TS_STD_ERR_IO, ENOMEM);
  }
  if (argv[0] == NULL || argv[0][0] == '\0') {
    for (size_t i = 0u; i < argc; i++) free(argv[i]);
    free(argv);
    return ts_io_err(TS_STD_ERR_INVALID_ARG, EINVAL);
  }

  int32_t build_code = TS_STD_OK;
  wchar_t *cmdline = ts_build_win_cmdline(argv, argc, &build_code);
  for (size_t i = 0u; i < argc; i++) free(argv[i]);
  free(argv);
  if (!cmdline) return ts_io_err(build_code, EINVAL);

  STARTUPINFOW si;
  PROCESS_INFORMATION pi;
  memset(&si, 0, sizeof(si));
  si.cb = sizeof(si);
  memset(&pi, 0, sizeof(pi));

  DWORD flags = wait_child ? 0u : (DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
  BOOL ok = CreateProcessW(NULL, cmdline, NULL, NULL, !wait_child ? FALSE : TRUE, flags, NULL, NULL, &si, &pi);
  DWORD werr = ok ? 0u : GetLastError();
  free(cmdline);
  if (!ok) {
    return ts_io_err(ts_map_win_err(werr), (int32_t)werr);
  }

  if (!wait_child) {
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return ts_io_ok(0);
  }

  WaitForSingleObject(pi.hProcess, INFINITE);
  DWORD exit_code = 1u;
  if (!GetExitCodeProcess(pi.hProcess, &exit_code)) {
    DWORD gerr = GetLastError();
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return ts_io_err(ts_map_win_err(gerr), (int32_t)gerr);
  }
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  return ts_io_ok((int64_t)(int32_t)exit_code);
}

#else

static void ts_free_argv(char **argv) {
  if (!argv) return;
  for (size_t i = 0u; argv[i] != NULL; i++) free(argv[i]);
  free(argv);
}

static bool ts_make_cloexec_pipe(int fds[2]) {
  if (pipe(fds) != 0) return false;
  if (fcntl(fds[0], F_SETFD, FD_CLOEXEC) != 0 || fcntl(fds[1], F_SETFD, FD_CLOEXEC) != 0) {
    int ferr = errno;
    close(fds[0]);
    close(fds[1]);
    errno = ferr;
    return false;
  }
  return true;
}

static int32_t ts_read_exec_errno(int read_fd, int *out_err) {
  int err_val = 0;
  ssize_t n;
  do {
    n = read(read_fd, &err_val, sizeof(err_val));
  } while (n < 0 && errno == EINTR);
  if (n == (ssize_t)sizeof(err_val)) {
    *out_err = err_val;
    return ts_map_errno(err_val);
  }
  return TS_STD_OK;
}

#endif

TS_StdIoRes ts_std_run_command(const uint8_t *argv_nul, uint32_t argv_len) {
#ifdef _WIN32
  return ts_win_spawn(argv_nul, argv_len, true);
#else
  size_t argc = ts_count_argv_nul(argv_nul, argv_len);
  if (argc == 0u) return ts_io_err(TS_STD_ERR_INVALID_ARG, EINVAL);
  char **argv = (char **)calloc(argc + 1u, sizeof(char *));
  if (!argv) return ts_io_err(TS_STD_ERR_IO, ENOMEM);
  if (!ts_extract_argv_nul(argv_nul, argv_len, argv, argc)) {
    free(argv);
    return ts_io_err(TS_STD_ERR_IO, ENOMEM);
  }
  if (argv[0] == NULL || argv[0][0] == '\0') {
    ts_free_argv(argv);
    return ts_io_err(TS_STD_ERR_INVALID_ARG, EINVAL);
  }

  int err_pipe[2];
  if (!ts_make_cloexec_pipe(err_pipe)) {
    int perr = errno;
    ts_free_argv(argv);
    return ts_io_errno(perr);
  }

  fflush(NULL);
  pid_t pid = fork();
  if (pid < 0) {
    int ferr = errno;
    close(err_pipe[0]);
    close(err_pipe[1]);
    ts_free_argv(argv);
    return ts_io_errno(ferr);
  }
  if (pid == 0) {
    close(err_pipe[0]);
    execvp(argv[0], argv);
    int ex_err = errno;
    ssize_t ignored = write(err_pipe[1], &ex_err, sizeof(ex_err));
    (void)ignored;
    _exit(127);
  }

  close(err_pipe[1]);
  ts_free_argv(argv);

  int child_err = 0;
  int32_t exec_fail_code = ts_read_exec_errno(err_pipe[0], &child_err);
  close(err_pipe[0]);

  int status = 0;
  pid_t w;
  do {
    w = waitpid(pid, &status, 0);
  } while (w < 0 && errno == EINTR);
  int wait_err = w < 0 ? errno : 0;
  if (exec_fail_code != TS_STD_OK) {
    return ts_io_err(exec_fail_code, (int32_t)child_err);
  }
  if (w < 0) {
    return ts_io_errno(wait_err);
  }
  if (WIFEXITED(status)) {
    return ts_io_ok((int64_t)WEXITSTATUS(status));
  }
  if (WIFSIGNALED(status)) {
    return ts_io_ok((int64_t)(128 + WTERMSIG(status)));
  }
  return ts_io_ok(1);
#endif
}

TS_StdIoRes ts_std_spawn_detached(const uint8_t *argv_nul, uint32_t argv_len) {
#ifdef _WIN32
  return ts_win_spawn(argv_nul, argv_len, false);
#else
  size_t argc = ts_count_argv_nul(argv_nul, argv_len);
  if (argc == 0u) return ts_io_err(TS_STD_ERR_INVALID_ARG, EINVAL);
  char **argv = (char **)calloc(argc + 1u, sizeof(char *));
  if (!argv) return ts_io_err(TS_STD_ERR_IO, ENOMEM);
  if (!ts_extract_argv_nul(argv_nul, argv_len, argv, argc)) {
    free(argv);
    return ts_io_err(TS_STD_ERR_IO, ENOMEM);
  }
  if (argv[0] == NULL || argv[0][0] == '\0') {
    ts_free_argv(argv);
    return ts_io_err(TS_STD_ERR_INVALID_ARG, EINVAL);
  }

  int err_pipe[2];
  if (!ts_make_cloexec_pipe(err_pipe)) {
    int perr = errno;
    ts_free_argv(argv);
    return ts_io_errno(perr);
  }

  fflush(NULL);
  pid_t mid = fork();
  if (mid < 0) {
    int ferr = errno;
    close(err_pipe[0]);
    close(err_pipe[1]);
    ts_free_argv(argv);
    return ts_io_errno(ferr);
  }
  if (mid == 0) {
    close(err_pipe[0]);
    setsid();
    pid_t grand = fork();
    if (grand < 0) {
      int gerr = errno;
      ssize_t ignored = write(err_pipe[1], &gerr, sizeof(gerr));
      (void)ignored;
      _exit(127);
    }
    if (grand > 0) {
      _exit(0);
    }
    if (err_pipe[1] <= STDERR_FILENO) {
      int moved = fcntl(err_pipe[1], F_DUPFD_CLOEXEC, STDERR_FILENO + 1);
      if (moved >= 0) {
        close(err_pipe[1]);
        err_pipe[1] = moved;
      }
    }
    int devnull = open("/dev/null", O_RDWR);
    if (devnull >= 0) {
      dup2(devnull, STDIN_FILENO);
      dup2(devnull, STDOUT_FILENO);
      dup2(devnull, STDERR_FILENO);
      if (devnull > STDERR_FILENO) close(devnull);
    }
    execvp(argv[0], argv);
    int ex_err = errno;
    ssize_t ignored = write(err_pipe[1], &ex_err, sizeof(ex_err));
    (void)ignored;
    _exit(127);
  }

  close(err_pipe[1]);
  ts_free_argv(argv);

  int child_err = 0;
  int32_t exec_fail_code = ts_read_exec_errno(err_pipe[0], &child_err);
  close(err_pipe[0]);

  int mid_status = 0;
  while (waitpid(mid, &mid_status, 0) < 0 && errno == EINTR) {
  }
  if (exec_fail_code != TS_STD_OK) {
    return ts_io_err(exec_fail_code, (int32_t)child_err);
  }
  return ts_io_ok(0);
#endif
}
