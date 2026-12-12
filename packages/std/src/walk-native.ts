import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Result } from "@kw4r3n/triad-core";
import type {
  FileStat,
  FsEntryKind,
  IoError,
  WalkColumns,
  WalkEntry,
  WalkOptions,
} from "./types.ts";
import { packWalkEntriesToColumns, validateWalkOptions } from "./walk.ts";

interface NativeWalkRawResult {
  readonly fatalCode?: string;
  readonly fatalMessage?: string;
  readonly entryCount: number;
  readonly linkCount: number;
  readonly errorCount: number;
  readonly pathsBuf?: ArrayBuffer;
  readonly kindsBuf?: ArrayBuffer;
  readonly sizesBuf?: ArrayBuffer;
  readonly mtimesBuf?: ArrayBuffer;
  readonly metasBuf?: ArrayBuffer;
  readonly linksBuf?: ArrayBuffer;
  readonly linkFlagsBuf?: ArrayBuffer;
  readonly errorCodesBuf?: ArrayBuffer;
  readonly errorMsgsBuf?: ArrayBuffer;
  readonly errorPathsBuf?: ArrayBuffer;
}

interface NativeWalkAddon {
  walkNative(
    root: string,
    ignorePatterns: readonly string[],
    includeStat: boolean,
    readLinks: boolean,
    maxDepth: number,
    skipErrors: boolean,
    collectErrors: boolean,
  ): NativeWalkRawResult;
  walkNativeAsync(
    root: string,
    ignorePatterns: readonly string[],
    includeStat: boolean,
    readLinks: boolean,
    maxDepth: number,
    skipErrors: boolean,
    collectErrors: boolean,
  ): Promise<NativeWalkRawResult>;
}

const WALK_ADDON_C_SOURCE = String.raw`#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <node_api.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

typedef struct {
  uint8_t *data;
  size_t len;
  size_t cap;
  bool oom;
} ByteVec;

static bool bv_reserve(ByteVec *v, size_t add) {
  if (v->oom) return false;
  if (add > SIZE_MAX - v->len) {
    v->oom = true;
    return false;
  }
  size_t need = v->len + add;
  if (need <= v->cap) return true;
  size_t ncap = v->cap == 0 ? 4096u : v->cap;
  while (ncap < need) {
    if (ncap > SIZE_MAX / 2u) {
      ncap = need;
      break;
    }
    ncap *= 2u;
  }
  uint8_t *nd = (uint8_t *)realloc(v->data, ncap);
  if (nd == NULL) {
    v->oom = true;
    return false;
  }
  v->data = nd;
  v->cap = ncap;
  return true;
}

static bool bv_push(ByteVec *v, const void *src, size_t len) {
  if (len == 0) return !v->oom;
  if (!bv_reserve(v, len)) return false;
  memcpy(v->data + v->len, src, len);
  v->len += len;
  return true;
}

static bool bv_push_u8(ByteVec *v, uint8_t b) {
  if (!bv_reserve(v, 1u)) return false;
  v->data[v->len++] = b;
  return true;
}

static void bv_free(ByteVec *v) {
  free(v->data);
  v->data = NULL;
  v->len = 0;
  v->cap = 0;
}

typedef enum {
  TOK_ANY = 0,
  TOK_SEG_STAR = 1,
  TOK_SEG_Q = 2,
  TOK_CHAR = 3,
} GlobTokKind;

typedef struct {
  uint8_t kind;
  uint8_t ch;
} GlobTok;

typedef struct {
  char *prefix;
  size_t prefix_len;
  char *suffix;
  size_t suffix_len;
  GlobTok *toks;
  size_t ntoks;
} CompiledGlob;

typedef struct {
  char *str;
  size_t len;
} StrItem;

typedef struct {
  char **exact;
  size_t exact_count;
  StrItem *prefixes;
  size_t prefix_count;
  char **leaf_segs;
  size_t leaf_count;
  StrItem *mid_segs;
  size_t mid_count;
  CompiledGlob *globs;
  size_t glob_count;
} IgnoreMatcher;

static int cmp_cstr_ptr(const void *a, const void *b) {
  const char *sa = *(const char *const *)a;
  const char *sb = *(const char *const *)b;
  return strcmp(sa, sb);
}

static bool has_wildcard_range(const char *s, size_t len) {
  for (size_t i = 0; i < len; i++) {
    if (s[i] == '*' || s[i] == '?') return true;
  }
  return false;
}

static bool has_slash_range(const char *s, size_t len) {
  for (size_t i = 0; i < len; i++) {
    if (s[i] == '/') return true;
  }
  return false;
}

static void free_ignore_matcher(IgnoreMatcher *m) {
  for (size_t i = 0; i < m->exact_count; i++) free(m->exact[i]);
  free(m->exact);
  for (size_t i = 0; i < m->prefix_count; i++) free(m->prefixes[i].str);
  free(m->prefixes);
  for (size_t i = 0; i < m->leaf_count; i++) free(m->leaf_segs[i]);
  free(m->leaf_segs);
  for (size_t i = 0; i < m->mid_count; i++) free(m->mid_segs[i].str);
  free(m->mid_segs);
  for (size_t i = 0; i < m->glob_count; i++) {
    free(m->globs[i].prefix);
    free(m->globs[i].suffix);
    free(m->globs[i].toks);
  }
  free(m->globs);
  memset(m, 0, sizeof(*m));
}

static bool compile_glob_tokens(const char *pat, size_t len, CompiledGlob *out) {
  memset(out, 0, sizeof(*out));
  size_t first_wc = len;
  size_t last_wc = 0;
  for (size_t i = 0; i < len; i++) {
    if (pat[i] == '*' || pat[i] == '?') {
      if (first_wc == len) first_wc = i;
      last_wc = i;
    }
  }
  if (first_wc == len) return false;

  if (first_wc > 0) {
    out->prefix = (char *)malloc(first_wc);
    if (out->prefix == NULL) return false;
    memcpy(out->prefix, pat, first_wc);
    out->prefix_len = first_wc;
  }
  size_t suf_len = len - 1u - last_wc;
  if (suf_len > 0) {
    out->suffix = (char *)malloc(suf_len);
    if (out->suffix == NULL) {
      free(out->prefix);
      memset(out, 0, sizeof(*out));
      return false;
    }
    memcpy(out->suffix, pat + last_wc + 1u, suf_len);
    out->suffix_len = suf_len;
  }

  const char *mid_pat = pat + first_wc;
  size_t mid_len = last_wc - first_wc + 1u;
  GlobTok *toks = (GlobTok *)malloc(mid_len * sizeof(GlobTok));
  if (toks == NULL) {
    free(out->prefix);
    free(out->suffix);
    memset(out, 0, sizeof(*out));
    return false;
  }
  size_t nt = 0;
  for (size_t i = 0; i < mid_len; i++) {
    char ch = mid_pat[i];
    if (ch == '*') {
      if (i + 1u < mid_len && mid_pat[i + 1u] == '*') {
        toks[nt].kind = TOK_ANY;
        toks[nt].ch = 0;
        nt++;
        i++;
      } else {
        toks[nt].kind = TOK_SEG_STAR;
        toks[nt].ch = 0;
        nt++;
      }
    } else if (ch == '?') {
      toks[nt].kind = TOK_SEG_Q;
      toks[nt].ch = 0;
      nt++;
    } else {
      toks[nt].kind = TOK_CHAR;
      toks[nt].ch = (uint8_t)ch;
      nt++;
    }
  }
  out->toks = toks;
  out->ntoks = nt;
  return true;
}

static bool compile_ignore_matcher(IgnoreMatcher *m, char **raw_pats, size_t raw_count) {
  memset(m, 0, sizeof(*m));
  if (raw_count == 0) return true;

  m->exact = (char **)malloc(raw_count * sizeof(char *));
  m->prefixes = (StrItem *)malloc(raw_count * sizeof(StrItem));
  m->leaf_segs = (char **)malloc(raw_count * sizeof(char *));
  m->mid_segs = (StrItem *)malloc(raw_count * sizeof(StrItem));
  m->globs = (CompiledGlob *)malloc(raw_count * sizeof(CompiledGlob));
  if (!m->exact || !m->prefixes || !m->leaf_segs || !m->mid_segs || !m->globs) {
    free_ignore_matcher(m);
    return false;
  }

  for (size_t i = 0; i < raw_count; i++) {
    char *s = raw_pats[i];
    if (s == NULL) continue;
    for (char *p = s; *p != '\0'; p++) {
      if (*p == '\\') *p = '/';
    }
    size_t len = strlen(s);
    if (len > 1u && s[len - 1u] == '/') s[--len] = '\0';
    if (len == 0) continue;

    if (!has_wildcard_range(s, len)) {
      char *cp = strdup(s);
      if (!cp) { free_ignore_matcher(m); return false; }
      m->exact[m->exact_count++] = cp;
    } else if (len > 3u && memcmp(s + len - 3u, "/**", 3u) == 0 && !has_wildcard_range(s, len - 3u)) {
      size_t plen = len - 3u;
      char *cp = (char *)malloc(plen + 1u);
      if (!cp) { free_ignore_matcher(m); return false; }
      memcpy(cp, s, plen);
      cp[plen] = '\0';
      m->prefixes[m->prefix_count].str = cp;
      m->prefixes[m->prefix_count].len = plen;
      m->prefix_count++;
    } else if (len > 3u && memcmp(s, "**/", 3u) == 0 &&
               !has_slash_range(s + 3u, len - 3u) && !has_wildcard_range(s + 3u, len - 3u)) {
      char *cp = strdup(s + 3u);
      if (!cp) { free_ignore_matcher(m); return false; }
      m->leaf_segs[m->leaf_count++] = cp;
    } else if (len > 6u && memcmp(s, "**/", 3u) == 0 && memcmp(s + len - 3u, "/**", 3u) == 0 &&
               !has_slash_range(s + 3u, len - 6u) && !has_wildcard_range(s + 3u, len - 6u)) {
      size_t slen = len - 6u;
      char *wrapped = (char *)malloc(slen + 3u);
      if (!wrapped) { free_ignore_matcher(m); return false; }
      wrapped[0] = '/';
      memcpy(wrapped + 1u, s + 3u, slen);
      wrapped[1u + slen] = '/';
      wrapped[2u + slen] = '\0';
      m->mid_segs[m->mid_count].str = wrapped;
      m->mid_segs[m->mid_count].len = slen + 2u;
      m->mid_count++;
    } else {
      if (!compile_glob_tokens(s, len, &m->globs[m->glob_count])) {
        free_ignore_matcher(m);
        return false;
      }
      m->glob_count++;
    }
  }

  if (m->exact_count > 1u) {
    qsort(m->exact, m->exact_count, sizeof(char *), cmp_cstr_ptr);
  }
  return true;
}

static bool match_compiled_glob(const CompiledGlob *g, const char *str, size_t slen) {
  if (slen < g->prefix_len + g->suffix_len) return false;
  if (g->prefix_len > 0 && memcmp(str, g->prefix, g->prefix_len) != 0) return false;
  if (g->suffix_len > 0 && memcmp(str + slen - g->suffix_len, g->suffix, g->suffix_len) != 0) return false;

  const char *mid = str + g->prefix_len;
  size_t mid_len = slen - g->prefix_len - g->suffix_len;
  if (g->ntoks == 1u) {
    uint8_t k0 = g->toks[0].kind;
    if (k0 == TOK_ANY) return true;
    if (k0 == TOK_SEG_STAR) return memchr(mid, '/', mid_len) == NULL;
    if (k0 == TOK_SEG_Q) return mid_len == 1u && mid[0] != '/';
  }

  uint8_t stack_rows[8192];
  uint8_t *heap_rows = NULL;
  size_t row_sz = mid_len + 1u;
  uint8_t *prev;
  uint8_t *curr;
  if (row_sz * 2u <= sizeof(stack_rows)) {
    prev = stack_rows;
    curr = stack_rows + row_sz;
  } else {
    heap_rows = (uint8_t *)malloc(row_sz * 2u);
    if (heap_rows == NULL) return false;
    prev = heap_rows;
    curr = heap_rows + row_sz;
  }

  memset(prev, 0, row_sz);
  prev[0] = 1u;

  for (size_t ti = 0; ti < g->ntoks; ti++) {
    uint8_t kind = g->toks[ti].kind;
    if (kind == TOK_ANY) {
      uint8_t seen = 0u;
      for (size_t j = 0; j <= mid_len; j++) {
        if (prev[j]) seen = 1u;
        curr[j] = seen;
      }
    } else if (kind == TOK_SEG_STAR) {
      curr[0] = prev[0];
      for (size_t j = 1u; j <= mid_len; j++) {
        curr[j] = (uint8_t)(prev[j] || (mid[j - 1u] != '/' && curr[j - 1u]));
      }
    } else if (kind == TOK_SEG_Q) {
      curr[0] = 0u;
      for (size_t j = 1u; j <= mid_len; j++) {
        curr[j] = (uint8_t)(mid[j - 1u] != '/' && prev[j - 1u]);
      }
    } else {
      uint8_t target = g->toks[ti].ch;
      curr[0] = 0u;
      for (size_t j = 1u; j <= mid_len; j++) {
        curr[j] = (uint8_t)((uint8_t)mid[j - 1u] == target && prev[j - 1u]);
      }
    }
    uint8_t *tmp = prev;
    prev = curr;
    curr = tmp;
  }

  bool ok = prev[mid_len] != 0u;
  free(heap_rows);
  return ok;
}

static bool is_ignored(const IgnoreMatcher *m, const char *path, size_t plen, const char *name) {
  if (m->exact_count > 0) {
    const char *key = path;
    if (bsearch(&key, m->exact, m->exact_count, sizeof(char *), cmp_cstr_ptr) != NULL) {
      return true;
    }
  }
  if (m->leaf_count > 0) {
    for (size_t i = 0; i < m->leaf_count; i++) {
      if (strcmp(name, m->leaf_segs[i]) == 0) return true;
    }
  }
  for (size_t i = 0; i < m->prefix_count; i++) {
    size_t prlen = m->prefixes[i].len;
    if (plen > prlen && path[prlen] == '/' && memcmp(path, m->prefixes[i].str, prlen) == 0) {
      return true;
    }
  }
  for (size_t i = 0; i < m->mid_count; i++) {
    if (strstr(path, m->mid_segs[i].str) != NULL) return true;
  }
  for (size_t i = 0; i < m->glob_count; i++) {
    if (match_compiled_glob(&m->globs[i], path, plen)) return true;
  }
  return false;
}

static const char *errno_code_str(int err) {
  switch (err) {
    case EACCES: return "EACCES";
    case EPERM: return "EPERM";
    case ENOENT: return "ENOENT";
    case ENOTDIR: return "ENOTDIR";
    case ELOOP: return "ELOOP";
    case ENAMETOOLONG: return "ENAMETOOLONG";
    case EMFILE: return "EMFILE";
    case ENFILE: return "ENFILE";
    case ENOMEM: return "ENOMEM";
    case EISDIR: return "EISDIR";
    case EINVAL: return "EINVAL";
    default: return "EIO";
  }
}

typedef struct {
  char *dir;
  int32_t depth;
} DirTask;

typedef struct {
  DirTask *items;
  size_t head;
  size_t tail;
  size_t cap;
  size_t active;
  pthread_mutex_t mu;
  pthread_cond_t cv;
  _Atomic int abort_flag;
  pthread_mutex_t err_mu;
  bool has_fatal;
  char fatal_code[32];
  char *fatal_msg;
  bool oom;
} DirQueue;

static bool dq_init(DirQueue *q) {
  memset(q, 0, sizeof(*q));
  q->cap = 1024u;
  q->items = (DirTask *)malloc(q->cap * sizeof(DirTask));
  if (q->items == NULL) return false;
  pthread_mutex_init(&q->mu, NULL);
  pthread_cond_init(&q->cv, NULL);
  pthread_mutex_init(&q->err_mu, NULL);
  atomic_init(&q->abort_flag, 0);
  return true;
}

static void dq_free(DirQueue *q) {
  for (size_t i = q->head; i < q->tail; i++) {
    free(q->items[i].dir);
  }
  free(q->items);
  free(q->fatal_msg);
  pthread_mutex_destroy(&q->mu);
  pthread_cond_destroy(&q->cv);
  pthread_mutex_destroy(&q->err_mu);
}

static void dq_abort(DirQueue *q) {
  atomic_store_explicit(&q->abort_flag, 1, memory_order_release);
  pthread_mutex_lock(&q->mu);
  pthread_cond_broadcast(&q->cv);
  pthread_mutex_unlock(&q->mu);
}

static bool dq_push(DirQueue *q, char *dir, int32_t depth, bool use_lock) {
  if (dir == NULL) {
    pthread_mutex_lock(&q->err_mu);
    q->oom = true;
    pthread_mutex_unlock(&q->err_mu);
    dq_abort(q);
    return false;
  }
  if (use_lock) pthread_mutex_lock(&q->mu);
  if (q->tail == q->cap) {
    if (q->head > 0) {
      size_t rem = q->tail - q->head;
      memmove(q->items, q->items + q->head, rem * sizeof(DirTask));
      q->head = 0;
      q->tail = rem;
    } else {
      size_t ncap = q->cap * 2u;
      DirTask *ni = (DirTask *)realloc(q->items, ncap * sizeof(DirTask));
      if (ni == NULL) {
        if (use_lock) pthread_mutex_unlock(&q->mu);
        free(dir);
        pthread_mutex_lock(&q->err_mu);
        q->oom = true;
        pthread_mutex_unlock(&q->err_mu);
        dq_abort(q);
        return false;
      }
      q->items = ni;
      q->cap = ncap;
    }
  }
  q->items[q->tail].dir = dir;
  q->items[q->tail].depth = depth;
  q->tail++;
  if (use_lock) {
    pthread_cond_signal(&q->cv);
    pthread_mutex_unlock(&q->mu);
  }
  return true;
}

static bool dq_pop(DirQueue *q, DirTask *out) {
  pthread_mutex_lock(&q->mu);
  while (q->head == q->tail && q->active > 0 && !atomic_load_explicit(&q->abort_flag, memory_order_acquire)) {
    pthread_cond_wait(&q->cv, &q->mu);
  }
  if (atomic_load_explicit(&q->abort_flag, memory_order_acquire) || (q->head == q->tail && q->active == 0)) {
    pthread_mutex_unlock(&q->mu);
    return false;
  }
  *out = q->items[q->head++];
  q->active++;
  pthread_mutex_unlock(&q->mu);
  return true;
}

static void dq_done(DirQueue *q) {
  pthread_mutex_lock(&q->mu);
  q->active--;
  if (q->head == q->tail && q->active == 0) {
    pthread_cond_broadcast(&q->cv);
  }
  pthread_mutex_unlock(&q->mu);
}

typedef struct {
  const IgnoreMatcher *matcher;
  DirQueue *queue;
  bool include_stat;
  bool read_links;
  int32_t max_depth;
  bool skip_errors;
  bool collect_errors;
  size_t entry_count;
  size_t link_count;
  size_t error_count;
  ByteVec paths;
  ByteVec kinds;
  ByteVec sizes;
  ByteVec mtimes;
  ByteVec metas;
  ByteVec link_flags;
  ByteVec links;
  ByteVec err_codes;
  ByteVec err_msgs;
  ByteVec err_paths;
} WalkWorker;

static void record_io_error(WalkWorker *w, int err, const char *op, const char *path) {
  const char *code = errno_code_str(err);
  pthread_mutex_lock(&w->queue->err_mu);
  const char *sys_msg = strerror(err);
  if (sys_msg == NULL) sys_msg = "I/O error";
  size_t need = strlen(code) + 2u + strlen(sys_msg) + 2u + strlen(op) + 2u + strlen(path) + 2u;
  char stack_msg[1024];
  char *msg = need <= sizeof(stack_msg) ? stack_msg : (char *)malloc(need);
  if (msg != NULL) {
    snprintf(msg, need, "%s: %s, %s '%s'", code, sys_msg, op, path);
  }
  if (!w->skip_errors) {
    if (!w->queue->has_fatal) {
      w->queue->has_fatal = true;
      snprintf(w->queue->fatal_code, sizeof(w->queue->fatal_code), "%s", code);
      w->queue->fatal_msg = msg != stack_msg ? msg : strdup(msg);
    } else if (msg != stack_msg) {
      free(msg);
    }
    pthread_mutex_unlock(&w->queue->err_mu);
    dq_abort(w->queue);
    return;
  }
  pthread_mutex_unlock(&w->queue->err_mu);

  if (w->collect_errors && msg != NULL) {
    if (!bv_push(&w->err_codes, code, strlen(code) + 1u) ||
        !bv_push(&w->err_msgs, msg, strlen(msg) + 1u) ||
        !bv_push(&w->err_paths, path, strlen(path) + 1u)) {
      if (msg != stack_msg) free(msg);
      pthread_mutex_lock(&w->queue->err_mu);
      w->queue->oom = true;
      pthread_mutex_unlock(&w->queue->err_mu);
      dq_abort(w->queue);
      return;
    }
    w->error_count++;
  }
  if (msg != stack_msg) free(msg);
}

static uint8_t kind_from_mode(mode_t m) {
  if (S_ISREG(m)) return 0u;
  if (S_ISDIR(m)) return 1u;
  if (S_ISLNK(m)) return 2u;
  return 3u;
}

static void process_directory(WalkWorker *w, const char *dir, int32_t depth, bool use_lock) {
  if (atomic_load_explicit(&w->queue->abort_flag, memory_order_acquire)) return;

  int dfd = open(dir, O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (dfd < 0) {
    record_io_error(w, errno, "scandir", dir);
    return;
  }
  DIR *dp = fdopendir(dfd);
  if (dp == NULL) {
    int err = errno;
    close(dfd);
    record_io_error(w, err, "scandir", dir);
    return;
  }

  size_t dir_len = strlen(dir);
  bool is_root = (dir_len == 1u && dir[0] == '/');
  bool can_descend = (w->max_depth < 0 || depth < w->max_depth);
  int32_t next_depth = depth + 1;

  char path_stack[4096];
  char link_stack[4096];
  struct dirent *de;
  while ((de = readdir(dp)) != NULL) {
    if (atomic_load_explicit(&w->queue->abort_flag, memory_order_relaxed)) break;

    const char *name = de->d_name;
    if (name[0] == '.' && (name[1] == '\0' || (name[1] == '.' && name[2] == '\0'))) continue;

    size_t nlen = strlen(name);
    size_t full_len = is_root ? (1u + nlen) : (dir_len + 1u + nlen);
    char *heap_path = NULL;
    char *full = path_stack;
    if (full_len + 1u > sizeof(path_stack)) {
      heap_path = (char *)malloc(full_len + 1u);
      if (heap_path == NULL) {
        closedir(dp);
        pthread_mutex_lock(&w->queue->err_mu);
        w->queue->oom = true;
        pthread_mutex_unlock(&w->queue->err_mu);
        dq_abort(w->queue);
        return;
      }
      full = heap_path;
    }
    if (is_root) {
      full[0] = '/';
      memcpy(full + 1u, name, nlen + 1u);
    } else {
      memcpy(full, dir, dir_len);
      full[dir_len] = '/';
      memcpy(full + dir_len + 1u, name, nlen + 1u);
    }

    if (w->matcher != NULL && is_ignored(w->matcher, full, full_len, name)) {
      free(heap_path);
      continue;
    }

    uint8_t kind = 3u;
    int64_t fsize = 0;
    double fmtime = 0.0;
    uint32_t metas[3] = {0u, 0u, 0u};

    if (w->include_stat) {
      struct stat st;
      if (fstatat(dfd, name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
        record_io_error(w, errno, "lstat", full);
        free(heap_path);
        if (!w->skip_errors) break;
        continue;
      }
      kind = kind_from_mode(st.st_mode);
      fsize = (int64_t)st.st_size;
#if defined(__APPLE__)
      fmtime = (double)st.st_mtimespec.tv_sec * 1000.0 + (double)st.st_mtimespec.tv_nsec / 1000000.0;
#else
      fmtime = (double)st.st_mtim.tv_sec * 1000.0 + (double)st.st_mtim.tv_nsec / 1000000.0;
#endif
      metas[0] = (uint32_t)(st.st_mode & 07777u);
      metas[1] = (uint32_t)st.st_uid;
      metas[2] = (uint32_t)st.st_gid;
    } else {
      switch (de->d_type) {
        case DT_REG: kind = 0u; break;
        case DT_DIR: kind = 1u; break;
        case DT_LNK: kind = 2u; break;
        case DT_UNKNOWN: {
          struct stat st;
          if (fstatat(dfd, name, &st, AT_SYMLINK_NOFOLLOW) != 0) {
            record_io_error(w, errno, "lstat", full);
            free(heap_path);
            if (!w->skip_errors) break;
            continue;
          }
          kind = kind_from_mode(st.st_mode);
          break;
        }
        default: kind = 3u; break;
      }
      if (atomic_load_explicit(&w->queue->abort_flag, memory_order_relaxed)) {
        free(heap_path);
        break;
      }
    }

    uint8_t has_link = 0u;
    if (w->read_links && kind == 2u) {
      size_t lcap = sizeof(link_stack);
      char *lbuf = link_stack;
      char *lheap = NULL;
      for (;;) {
        ssize_t rn = readlinkat(dfd, name, lbuf, lcap);
        if (rn < 0) {
          record_io_error(w, errno, "readlink", full);
          break;
        }
        if ((size_t)rn < lcap) {
          lbuf[rn] = '\0';
          if (!bv_push(&w->links, lbuf, (size_t)rn + 1u)) {
            free(lheap);
            free(heap_path);
            closedir(dp);
            pthread_mutex_lock(&w->queue->err_mu);
            w->queue->oom = true;
            pthread_mutex_unlock(&w->queue->err_mu);
            dq_abort(w->queue);
            return;
          }
          has_link = 1u;
          w->link_count++;
          break;
        }
        if (lcap >= (size_t)(16u * 1024u * 1024u)) {
          record_io_error(w, ENAMETOOLONG, "readlink", full);
          break;
        }
        size_t nlcap = lcap * 2u;
        char *nl = (char *)malloc(nlcap);
        if (nl == NULL) {
          free(lheap);
          free(heap_path);
          closedir(dp);
          pthread_mutex_lock(&w->queue->err_mu);
          w->queue->oom = true;
          pthread_mutex_unlock(&w->queue->err_mu);
          dq_abort(w->queue);
          return;
        }
        free(lheap);
        lheap = nl;
        lbuf = nl;
        lcap = nlcap;
      }
      free(lheap);
      if (atomic_load_explicit(&w->queue->abort_flag, memory_order_relaxed)) {
        free(heap_path);
        break;
      }
    }

    bool ok = bv_push(&w->paths, full, full_len + 1u) && bv_push_u8(&w->kinds, kind);
    if (ok && w->include_stat) {
      ok = bv_push(&w->sizes, &fsize, sizeof(fsize)) &&
           bv_push(&w->mtimes, &fmtime, sizeof(fmtime)) &&
           bv_push(&w->metas, metas, sizeof(metas));
    }
    if (ok && w->read_links) {
      ok = bv_push_u8(&w->link_flags, has_link);
    }
    if (!ok) {
      free(heap_path);
      closedir(dp);
      pthread_mutex_lock(&w->queue->err_mu);
      w->queue->oom = true;
      pthread_mutex_unlock(&w->queue->err_mu);
      dq_abort(w->queue);
      return;
    }
    w->entry_count++;

    if (can_descend && kind == 1u) {
      char *copy = heap_path != NULL ? heap_path : (char *)malloc(full_len + 1u);
      if (copy != NULL && heap_path == NULL) memcpy(copy, full, full_len + 1u);
      heap_path = NULL;
      if (!dq_push(w->queue, copy, next_depth, use_lock)) break;
    }
    free(heap_path);
  }

  closedir(dp);
}

static void *walk_worker_main(void *arg) {
  WalkWorker *w = (WalkWorker *)arg;
  DirTask task;
  while (dq_pop(w->queue, &task)) {
    process_directory(w, task.dir, task.depth, true);
    free(task.dir);
    dq_done(w->queue);
  }
  return NULL;
}

static void free_worker(WalkWorker *w) {
  bv_free(&w->paths);
  bv_free(&w->kinds);
  bv_free(&w->sizes);
  bv_free(&w->mtimes);
  bv_free(&w->metas);
  bv_free(&w->link_flags);
  bv_free(&w->links);
  bv_free(&w->err_codes);
  bv_free(&w->err_msgs);
  bv_free(&w->err_paths);
}

static napi_value make_fatal_result(napi_env env, const char *code, const char *msg) {
  napi_value obj, vcode, vmsg;
  napi_create_object(env, &obj);
  napi_create_string_utf8(env, code, NAPI_AUTO_LENGTH, &vcode);
  napi_create_string_utf8(env, msg, NAPI_AUTO_LENGTH, &vmsg);
  napi_set_named_property(env, obj, "fatalCode", vcode);
  napi_set_named_property(env, obj, "fatalMessage", vmsg);
  return obj;
}

static bool concat_vec_to_ab(
    napi_env env,
    napi_value target_obj,
    const char *prop_name,
    WalkWorker *workers,
    size_t nworkers,
    size_t vec_offset,
    size_t total_bytes) {
  if (total_bytes == 0) return true;
  void *dst = NULL;
  napi_value ab = NULL;
  if (napi_create_arraybuffer(env, total_bytes, &dst, &ab) != napi_ok) return false;
  uint8_t *p = (uint8_t *)dst;
  for (size_t i = 0; i < nworkers; i++) {
    const ByteVec *v = (const ByteVec *)((const char *)&workers[i] + vec_offset);
    if (v->len > 0) {
      memcpy(p, v->data, v->len);
      p += v->len;
    }
  }
  return napi_set_named_property(env, target_obj, prop_name, ab) == napi_ok;
}

static char *napi_dup_string_utf8(napi_env env, napi_value val) {
  size_t len = 0;
  if (napi_get_value_string_utf8(env, val, NULL, 0, &len) != napi_ok) return NULL;
  char *buf = (char *)malloc(len + 1u);
  if (buf == NULL) return NULL;
  if (napi_get_value_string_utf8(env, val, buf, len + 1u, &len) != napi_ok) {
    free(buf);
    return NULL;
  }
  return buf;
}

typedef struct {
  char *root;
  IgnoreMatcher matcher;
  bool has_matcher;
  bool include_stat;
  bool read_links;
  int32_t max_depth;
  bool skip_errors;
  bool collect_errors;
  DirQueue queue;
  bool queue_init;
  WalkWorker *workers;
  size_t nworkers;
  char fatal_code[32];
  char *fatal_msg;
  napi_deferred deferred;
  napi_async_work work;
} WalkJob;

static void walk_job_set_fatal(WalkJob *job, const char *code, const char *msg) {
  if (job->fatal_code[0] != '\0') return;
  snprintf(job->fatal_code, sizeof(job->fatal_code), "%s", code);
  if (msg != NULL) job->fatal_msg = strdup(msg);
}

static void walk_job_cleanup(WalkJob *job) {
  if (job->workers != NULL) {
    for (size_t i = 0; i < job->nworkers; i++) free_worker(&job->workers[i]);
    free(job->workers);
    job->workers = NULL;
    job->nworkers = 0;
  }
  if (job->queue_init) {
    dq_free(&job->queue);
    job->queue_init = false;
  }
  if (job->has_matcher) {
    free_ignore_matcher(&job->matcher);
    job->has_matcher = false;
  }
  free(job->root);
  job->root = NULL;
  free(job->fatal_msg);
  job->fatal_msg = NULL;
}

static bool walk_job_parse_args(napi_env env, napi_callback_info info, WalkJob *job) {
  size_t argc = 7;
  napi_value argv[7];
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 7) {
    napi_throw_type_error(env, "EINVAL", "walkNative requires 7 arguments");
    return false;
  }

  job->root = napi_dup_string_utf8(env, argv[0]);
  if (job->root == NULL) {
    walk_job_set_fatal(job, "ENOMEM", "ENOMEM: failed to allocate root path");
    return true;
  }

  uint32_t pat_count = 0;
  napi_get_array_length(env, argv[1], &pat_count);
  char **raw_pats = pat_count > 0 ? (char **)calloc(pat_count, sizeof(char *)) : NULL;
  if (pat_count > 0 && raw_pats == NULL) {
    walk_job_set_fatal(job, "ENOMEM", "ENOMEM: failed to allocate ignore list");
    return true;
  }
  for (uint32_t i = 0; i < pat_count; i++) {
    napi_value el;
    if (napi_get_element(env, argv[1], i, &el) == napi_ok) {
      raw_pats[i] = napi_dup_string_utf8(env, el);
    }
  }

  job->include_stat = false;
  job->read_links = false;
  job->skip_errors = true;
  job->collect_errors = false;
  job->max_depth = -1;
  napi_get_value_bool(env, argv[2], &job->include_stat);
  napi_get_value_bool(env, argv[3], &job->read_links);
  napi_get_value_int32(env, argv[4], &job->max_depth);
  napi_get_value_bool(env, argv[5], &job->skip_errors);
  napi_get_value_bool(env, argv[6], &job->collect_errors);

  bool matcher_ok = compile_ignore_matcher(&job->matcher, raw_pats, pat_count);
  for (uint32_t i = 0; i < pat_count; i++) free(raw_pats[i]);
  free(raw_pats);
  if (!matcher_ok) {
    walk_job_set_fatal(job, "ENOMEM", "ENOMEM: failed to compile ignore patterns");
    return true;
  }
  job->has_matcher = (pat_count > 0);
  return true;
}

static void walk_job_execute(WalkJob *job) {
  if (job->fatal_code[0] != '\0') return;
  if (!dq_init(&job->queue)) {
    walk_job_set_fatal(job, "ENOMEM", "ENOMEM: failed to initialize walk queue");
    return;
  }
  job->queue_init = true;

  long ncpu = sysconf(_SC_NPROCESSORS_ONLN);
  size_t nworkers = ncpu > 1 ? (size_t)(ncpu > 8 ? 8 : ncpu) : 1u;

  WalkWorker *workers = (WalkWorker *)calloc(nworkers, sizeof(WalkWorker));
  if (workers == NULL) {
    walk_job_set_fatal(job, "ENOMEM", "ENOMEM: failed to allocate workers");
    return;
  }
  job->workers = workers;
  job->nworkers = nworkers;
  for (size_t i = 0; i < nworkers; i++) {
    workers[i].matcher = job->has_matcher ? &job->matcher : NULL;
    workers[i].queue = &job->queue;
    workers[i].include_stat = job->include_stat;
    workers[i].read_links = job->read_links;
    workers[i].max_depth = job->max_depth;
    workers[i].skip_errors = job->skip_errors;
    workers[i].collect_errors = job->collect_errors;
  }

  // Process depth 0 on calling thread first; skip thread creation for shallow/tiny walks.
  process_directory(&workers[0], job->root, 0, false);

  if (!atomic_load_explicit(&job->queue.abort_flag, memory_order_acquire) &&
      job->queue.head < job->queue.tail) {
    size_t spawn_count = nworkers - 1u;
    pthread_t tids[7];
    size_t spawned = 0;
    for (size_t i = 0; i < spawn_count; i++) {
      if (pthread_create(&tids[i], NULL, walk_worker_main, &workers[i + 1u]) == 0) {
        spawned++;
      } else {
        break;
      }
    }
    walk_worker_main(&workers[0]);
    for (size_t i = 0; i < spawned; i++) {
      pthread_join(tids[i], NULL);
    }
  }
}

static napi_value walk_job_build_result(napi_env env, WalkJob *job) {
  if (job->fatal_code[0] != '\0') {
    napi_value fatal = make_fatal_result(
        env,
        job->fatal_code,
        job->fatal_msg ? job->fatal_msg : "EIO: Fs.walk failed");
    walk_job_cleanup(job);
    return fatal;
  }

  if (job->queue.oom) {
    walk_job_cleanup(job);
    return make_fatal_result(env, "ENOMEM", "ENOMEM: out of memory during Fs.walk");
  }

  if (job->queue.has_fatal) {
    napi_value fatal = make_fatal_result(
        env,
        job->queue.fatal_code[0] ? job->queue.fatal_code : "EIO",
        job->queue.fatal_msg ? job->queue.fatal_msg : "EIO: Fs.walk failed");
    walk_job_cleanup(job);
    return fatal;
  }

  WalkWorker *workers = job->workers;
  size_t nworkers = job->nworkers;
  size_t entry_count = 0, link_count = 0, error_count = 0;
  size_t paths_bytes = 0, kinds_bytes = 0, sizes_bytes = 0, mtimes_bytes = 0, metas_bytes = 0;
  size_t link_flags_bytes = 0, links_bytes = 0;
  size_t err_codes_bytes = 0, err_msgs_bytes = 0, err_paths_bytes = 0;
  for (size_t i = 0; i < nworkers; i++) {
    entry_count += workers[i].entry_count;
    link_count += workers[i].link_count;
    error_count += workers[i].error_count;
    paths_bytes += workers[i].paths.len;
    kinds_bytes += workers[i].kinds.len;
    sizes_bytes += workers[i].sizes.len;
    mtimes_bytes += workers[i].mtimes.len;
    metas_bytes += workers[i].metas.len;
    link_flags_bytes += workers[i].link_flags.len;
    links_bytes += workers[i].links.len;
    err_codes_bytes += workers[i].err_codes.len;
    err_msgs_bytes += workers[i].err_msgs.len;
    err_paths_bytes += workers[i].err_paths.len;
  }

  napi_value obj, v_n, v_links, v_errs;
  napi_create_object(env, &obj);
  napi_create_double(env, (double)entry_count, &v_n);
  napi_create_double(env, (double)link_count, &v_links);
  napi_create_double(env, (double)error_count, &v_errs);
  napi_set_named_property(env, obj, "entryCount", v_n);
  napi_set_named_property(env, obj, "linkCount", v_links);
  napi_set_named_property(env, obj, "errorCount", v_errs);

  bool ab_ok =
      concat_vec_to_ab(env, obj, "pathsBuf", workers, nworkers, offsetof(WalkWorker, paths), paths_bytes) &&
      concat_vec_to_ab(env, obj, "kindsBuf", workers, nworkers, offsetof(WalkWorker, kinds), kinds_bytes) &&
      (!job->include_stat || (
        concat_vec_to_ab(env, obj, "sizesBuf", workers, nworkers, offsetof(WalkWorker, sizes), sizes_bytes) &&
        concat_vec_to_ab(env, obj, "mtimesBuf", workers, nworkers, offsetof(WalkWorker, mtimes), mtimes_bytes) &&
        concat_vec_to_ab(env, obj, "metasBuf", workers, nworkers, offsetof(WalkWorker, metas), metas_bytes)
      )) &&
      (!job->read_links || (
        concat_vec_to_ab(env, obj, "linkFlagsBuf", workers, nworkers, offsetof(WalkWorker, link_flags), link_flags_bytes) &&
        concat_vec_to_ab(env, obj, "linksBuf", workers, nworkers, offsetof(WalkWorker, links), links_bytes)
      )) &&
      (error_count == 0 || (
        concat_vec_to_ab(env, obj, "errorCodesBuf", workers, nworkers, offsetof(WalkWorker, err_codes), err_codes_bytes) &&
        concat_vec_to_ab(env, obj, "errorMsgsBuf", workers, nworkers, offsetof(WalkWorker, err_msgs), err_msgs_bytes) &&
        concat_vec_to_ab(env, obj, "errorPathsBuf", workers, nworkers, offsetof(WalkWorker, err_paths), err_paths_bytes)
      ));

  walk_job_cleanup(job);

  if (!ab_ok) {
    return make_fatal_result(env, "ENOMEM", "ENOMEM: failed to allocate result buffer");
  }
  return obj;
}

static napi_value walk_native(napi_env env, napi_callback_info info) {
  WalkJob job = {0};
  if (!walk_job_parse_args(env, info, &job)) {
    walk_job_cleanup(&job);
    return NULL;
  }
  walk_job_execute(&job);
  return walk_job_build_result(env, &job);
}

static void walk_async_execute(napi_env env, void *data) {
  (void)env;
  walk_job_execute((WalkJob *)data);
}

static void walk_async_complete(napi_env env, napi_status status, void *data) {
  WalkJob *job = (WalkJob *)data;
  napi_value res;
  if (status != napi_ok) {
    walk_job_cleanup(job);
    res = make_fatal_result(env, "ECANCELED", "ECANCELED: async walk cancelled");
  } else {
    res = walk_job_build_result(env, job);
  }
  napi_resolve_deferred(env, job->deferred, res);
  if (job->work != NULL) {
    napi_delete_async_work(env, job->work);
  }
  free(job);
}

static napi_value walk_native_async(napi_env env, napi_callback_info info) {
  WalkJob *job = (WalkJob *)calloc(1, sizeof(WalkJob));
  if (job == NULL) {
    napi_throw_error(env, "ENOMEM", "ENOMEM: failed to allocate WalkJob");
    return NULL;
  }
  if (!walk_job_parse_args(env, info, job)) {
    walk_job_cleanup(job);
    free(job);
    return NULL;
  }

  napi_value promise;
  if (napi_create_promise(env, &job->deferred, &promise) != napi_ok) {
    walk_job_cleanup(job);
    free(job);
    return NULL;
  }

  if (job->fatal_code[0] != '\0') {
    napi_value res = walk_job_build_result(env, job);
    napi_resolve_deferred(env, job->deferred, res);
    free(job);
    return promise;
  }

  napi_value res_name;
  napi_create_string_utf8(env, "triad_walk_async", NAPI_AUTO_LENGTH, &res_name);
  if (napi_create_async_work(env, NULL, res_name, walk_async_execute, walk_async_complete, job, &job->work) != napi_ok ||
      napi_queue_async_work(env, job->work) != napi_ok) {
    if (job->work != NULL) napi_delete_async_work(env, job->work);
    walk_job_cleanup(job);
    napi_value res = make_fatal_result(env, "EIO", "EIO: failed to schedule async walk");
    napi_resolve_deferred(env, job->deferred, res);
    free(job);
    return promise;
  }
  return promise;
}

NAPI_MODULE_INIT() {
  napi_value fn, fn_async;
  napi_create_function(env, "walkNative", NAPI_AUTO_LENGTH, walk_native, NULL, &fn);
  napi_set_named_property(env, exports, "walkNative", fn);
  napi_create_function(env, "walkNativeAsync", NAPI_AUTO_LENGTH, walk_native_async, NULL, &fn_async);
  napi_set_named_property(env, exports, "walkNativeAsync", fn_async);
  return exports;
}
`;

const KIND_TABLE: readonly FsEntryKind[] = ["file", "dir", "symlink", "other"];
const nodeRequire = createRequire(import.meta.url);

let addonState: "unloaded" | "unavailable" | NativeWalkAddon = "unloaded";

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function findNodeIncludeDir(): string | undefined {
  const envInc = process.env.TRIAD_NODE_INCLUDE_DIR?.trim();
  const cands = [
    ...(envInc ? [resolve(envInc)] : []),
    resolve(process.execPath, "../../include/node"),
    resolve(safeRealpath(process.execPath), "../../include/node"),
    "/usr/include/node",
  ];
  return cands.find((dir) => existsSync(join(dir, "node_api.h")));
}

function resolveCacheDir(): string | undefined {
  const override = process.env.TRIAD_STD_CACHE_DIR?.trim();
  const base =
    override && override.length > 0
      ? resolve(override)
      : process.env.XDG_CACHE_HOME && process.env.XDG_CACHE_HOME.trim().length > 0
        ? join(process.env.XDG_CACHE_HOME, "triadscript", "std")
        : process.platform === "darwin"
          ? join(homedir(), "Library", "Caches", "triadscript", "std")
          : join(homedir(), ".cache", "triadscript", "std");
  try {
    mkdirSync(base, { recursive: true, mode: 0o700 });
    return base;
  } catch {
    return undefined;
  }
}

function splitSimpleCmd(raw: string): { readonly bin: string; readonly args: readonly string[] } | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (existsSync(trimmed)) {
    try {
      if (statSync(trimmed).isFile()) return { bin: trimmed, args: [] };
    } catch {
      // fall through
    }
  }
  const parts = trimmed.split(/\s+/).filter(Boolean);
  return parts.length > 0 ? { bin: parts[0]!, args: parts.slice(1) } : undefined;
}

function loadNativeWalkAddon(): NativeWalkAddon | undefined {
  if (addonState === "unavailable") return undefined;
  if (addonState !== "unloaded") return addonState;

  if (process.platform !== "linux" && process.platform !== "darwin") {
    addonState = "unavailable";
    return undefined;
  }

  const nodeInc = findNodeIncludeDir();
  const cacheDir = resolveCacheDir();
  const ccTool = splitSimpleCmd(process.env.CC || "cc");
  if (!nodeInc || !cacheDir || !ccTool) {
    addonState = "unavailable";
    return undefined;
  }

  const verRes = spawnSync(ccTool.bin, [...ccTool.args, "--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  });
  if (verRes.error) {
    addonState = "unavailable";
    return undefined;
  }
  const ccVersion = `${verRes.stdout ?? ""}\n${verRes.stderr ?? ""}`.split(/\r?\n/)[0]?.trim() ?? "";

  const h = createHash("sha256");
  for (const part of [
    WALK_ADDON_C_SOURCE,
    ccTool.bin,
    ccTool.args.join("\0"),
    ccVersion,
    nodeInc,
    process.platform,
    process.arch,
    process.versions.modules ?? "",
  ]) {
    h.update(part);
    h.update("\0");
  }
  const hash = h.digest("hex").slice(0, 32);
  const outPath = join(cacheDir, `triad-std-walk-${hash}.node`);

  if (!existsSync(outPath)) {
    const suffix = `${process.pid}-${randomBytes(6).toString("hex")}`;
    const tmpC = join(cacheDir, `.tmp-walk-${suffix}.c`);
    const tmpNode = join(cacheDir, `.tmp-walk-${suffix}.node`);
    let renamed = false;
    try {
      writeFileSync(tmpC, WALK_ADDON_C_SOURCE, { encoding: "utf8", mode: 0o600 });
      const platformFlags =
        process.platform === "darwin"
          ? ["-dynamiclib", "-undefined", "dynamic_lookup", "-fPIC"]
          : ["-shared", "-fPIC", "-pthread"];
      const compRes = spawnSync(
        ccTool.bin,
        [...ccTool.args, "-std=gnu11", "-O2", ...platformFlags, `-I${nodeInc}`, tmpC, "-o", tmpNode],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 },
      );
      if (compRes.error || compRes.status !== 0) {
        addonState = "unavailable";
        return undefined;
      }
      renameSync(tmpNode, outPath);
      renamed = true;
    } catch {
      addonState = "unavailable";
      return undefined;
    } finally {
      rmSync(tmpC, { force: true });
      if (!renamed) rmSync(tmpNode, { force: true });
    }
  }

  try {
    const loaded = nodeRequire(outPath) as Partial<NativeWalkAddon> | null;
    if (loaded && typeof loaded.walkNative === "function" && typeof loaded.walkNativeAsync === "function") {
      addonState = loaded as NativeWalkAddon;
      return addonState;
    }
  } catch {
    // fall through
  }
  addonState = "unavailable";
  return undefined;
}

function baseNameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(slash + 1) : path;
}

function emitNativeWalkErrors(
  raw: NativeWalkRawResult,
  onError: WalkOptions["onError"],
): void {
  if (onError !== undefined && raw.errorCount > 0) {
    const errCount = raw.errorCount;
    const codes = Buffer.from(raw.errorCodesBuf!).toString("utf8").split("\0", errCount);
    const msgs = Buffer.from(raw.errorMsgsBuf!).toString("utf8").split("\0", errCount);
    const errPaths = Buffer.from(raw.errorPathsBuf!).toString("utf8").split("\0", errCount);
    for (let i = 0; i < errCount; i += 1) {
      onError({
        path: errPaths[i]!,
        error: { code: codes[i]!, message: msgs[i]! },
      });
    }
  }
}

function decodeNativeWalkResult(
  raw: NativeWalkRawResult,
  opts: WalkOptions | undefined,
): Result<WalkEntry[], IoError> {
  const includeStat = opts?.includeStat === true;
  const readLinks = opts?.readLinks === true;

  if (raw.fatalCode !== undefined) {
    return Result.err({
      code: raw.fatalCode,
      message: raw.fatalMessage ?? `${raw.fatalCode}: Fs.walk failed`,
    });
  }

  emitNativeWalkErrors(raw, opts?.onError);

  const n = raw.entryCount;
  if (n === 0) return Result.ok([]);

  const paths = Buffer.from(raw.pathsBuf!).toString("utf8").split("\0", n);
  const kinds = new Uint8Array(raw.kindsBuf!);
  const out = new Array<WalkEntry>(n);

  if (includeStat) {
    const sizes = new BigInt64Array(raw.sizesBuf!);
    const mtimes = new Float64Array(raw.mtimesBuf!);
    const metas = new Uint32Array(raw.metasBuf!);
    if (readLinks && raw.linkCount > 0) {
      const linkFlags = new Uint8Array(raw.linkFlagsBuf!);
      const links = Buffer.from(raw.linksBuf!).toString("utf8").split("\0", raw.linkCount);
      let linkIdx = 0;
      for (let i = 0; i < n; i += 1) {
        const path = paths[i]!;
        const kind = KIND_TABLE[kinds[i]!]!;
        const mOff = i * 3;
        const stat: FileStat = {
          kind,
          size: sizes[i]!,
          mtimeMs: mtimes[i]!,
          mode: metas[mOff]!,
          uid: metas[mOff + 1]!,
          gid: metas[mOff + 2]!,
        };
        if (linkFlags[i] === 1) {
          out[i] = { path, name: baseNameOf(path), kind, stat, linkTarget: links[linkIdx++]! };
        } else {
          out[i] = { path, name: baseNameOf(path), kind, stat };
        }
      }
    } else {
      for (let i = 0; i < n; i += 1) {
        const path = paths[i]!;
        const kind = KIND_TABLE[kinds[i]!]!;
        const mOff = i * 3;
        out[i] = {
          path,
          name: baseNameOf(path),
          kind,
          stat: {
            kind,
            size: sizes[i]!,
            mtimeMs: mtimes[i]!,
            mode: metas[mOff]!,
            uid: metas[mOff + 1]!,
            gid: metas[mOff + 2]!,
          },
        };
      }
    }
  } else if (readLinks && raw.linkCount > 0) {
    const linkFlags = new Uint8Array(raw.linkFlagsBuf!);
    const links = Buffer.from(raw.linksBuf!).toString("utf8").split("\0", raw.linkCount);
    let linkIdx = 0;
    for (let i = 0; i < n; i += 1) {
      const path = paths[i]!;
      const kind = KIND_TABLE[kinds[i]!]!;
      if (linkFlags[i] === 1) {
        out[i] = { path, name: baseNameOf(path), kind, linkTarget: links[linkIdx++]! };
      } else {
        out[i] = { path, name: baseNameOf(path), kind };
      }
    }
  } else {
    for (let i = 0; i < n; i += 1) {
      const path = paths[i]!;
      out[i] = { path, name: baseNameOf(path), kind: KIND_TABLE[kinds[i]!]! };
    }
  }

  if (opts?.sort === true) {
    out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }
  return Result.ok(out);
}

/**
 * `[managed]` Runs the parallel C11/Node-API walker on Linux/macOS when available.
 * Returns `undefined` when disabled (`TRIAD_STD_NATIVE_WALK=0`) or unavailable so caller falls back to JS.
 */
export function runNativeWalk(
  baseDir: string,
  opts: WalkOptions | undefined,
): Result<WalkEntry[], IoError> | undefined {
  if (process.env.TRIAD_STD_NATIVE_WALK === "0") return undefined;
  const optErr = validateWalkOptions(opts);
  if (optErr) return Result.err(optErr);

  const addon = loadNativeWalkAddon();
  if (!addon) return undefined;

  const raw = addon.walkNative(
    baseDir,
    opts?.ignore ?? [],
    opts?.includeStat === true,
    opts?.readLinks === true,
    opts?.maxDepth ?? -1,
    opts?.skipErrors !== false,
    opts?.onError !== undefined,
  );
  return decodeNativeWalkResult(raw, opts);
}

/**
 * `[managed]` Runs the parallel C11/Node-API walker asynchronously off the JS event loop via `napi_async_work`.
 * Returns `undefined` when disabled (`TRIAD_STD_NATIVE_WALK=0`) or unavailable so caller falls back to JS.
 */
export function runNativeWalkAsync(
  baseDir: string,
  opts: WalkOptions | undefined,
): Promise<Result<WalkEntry[], IoError>> | undefined {
  if (process.env.TRIAD_STD_NATIVE_WALK === "0") return undefined;
  const optErr = validateWalkOptions(opts);
  if (optErr) return Promise.resolve(Result.err(optErr));

  const addon = loadNativeWalkAddon();
  if (!addon) return undefined;

  return addon
    .walkNativeAsync(
      baseDir,
      opts?.ignore ?? [],
      opts?.includeStat === true,
      opts?.readLinks === true,
      opts?.maxDepth ?? -1,
      opts?.skipErrors !== false,
      opts?.onError !== undefined,
    )
    .then((raw) => decodeNativeWalkResult(raw, opts));
}

function decodeNativeWalkColumns(
  raw: NativeWalkRawResult,
  opts: WalkOptions | undefined,
): Result<WalkColumns, IoError> {
  if (opts?.sort === true) {
    const sortedRes = decodeNativeWalkResult(raw, opts);
    if (sortedRes.kind === "err") return sortedRes;
    return Result.ok(packWalkEntriesToColumns(sortedRes.value, opts));
  }

  if (raw.fatalCode !== undefined) {
    return Result.err({
      code: raw.fatalCode,
      message: raw.fatalMessage ?? `${raw.fatalCode}: Fs.walk failed`,
    });
  }

  emitNativeWalkErrors(raw, opts?.onError);

  const count = raw.entryCount;
  const includeStat = opts?.includeStat === true;
  const readLinks = opts?.readLinks === true;

  if (count === 0) {
    return Result.ok({
      count: 0,
      linkCount: 0,
      pathsBuf: new Uint8Array(0),
      kinds: new Uint8Array(0),
      ...(includeStat
        ? {
            sizes: new BigInt64Array(0),
            mtimesMs: new Float64Array(0),
            metas: new Uint32Array(0),
          }
        : {}),
      ...(readLinks
        ? {
            linkFlags: new Uint8Array(0),
            linksBuf: new Uint8Array(0),
          }
        : {}),
    });
  }

  return Result.ok({
    count,
    linkCount: raw.linkCount,
    pathsBuf: new Uint8Array(raw.pathsBuf!),
    kinds: new Uint8Array(raw.kindsBuf!),
    ...(includeStat
      ? {
          sizes: new BigInt64Array(raw.sizesBuf!),
          mtimesMs: new Float64Array(raw.mtimesBuf!),
          metas: new Uint32Array(raw.metasBuf!),
        }
      : {}),
    ...(readLinks
      ? {
          linkFlags: new Uint8Array(raw.linkFlagsBuf!),
          linksBuf: raw.linksBuf ? new Uint8Array(raw.linksBuf) : new Uint8Array(0),
        }
      : {}),
  });
}

/**
 * `[managed]` Runs the parallel C11/Node-API walker returning zero-copy columnar typed arrays.
 * Returns `undefined` when disabled (`TRIAD_STD_NATIVE_WALK=0`) or unavailable so caller falls back to JS.
 */
export function runNativeWalkColumns(
  baseDir: string,
  opts: WalkOptions | undefined,
): Result<WalkColumns, IoError> | undefined {
  if (process.env.TRIAD_STD_NATIVE_WALK === "0") return undefined;
  const optErr = validateWalkOptions(opts);
  if (optErr) return Result.err(optErr);

  const addon = loadNativeWalkAddon();
  if (!addon) return undefined;

  const raw = addon.walkNative(
    baseDir,
    opts?.ignore ?? [],
    opts?.includeStat === true,
    opts?.readLinks === true,
    opts?.maxDepth ?? -1,
    opts?.skipErrors !== false,
    opts?.onError !== undefined,
  );
  return decodeNativeWalkColumns(raw, opts);
}

/**
 * `[managed]` Runs the parallel C11/Node-API walker asynchronously off the JS event loop returning zero-copy columnar typed arrays.
 * Returns `undefined` when disabled (`TRIAD_STD_NATIVE_WALK=0`) or unavailable so caller falls back to JS.
 */
export function runNativeWalkColumnsAsync(
  baseDir: string,
  opts: WalkOptions | undefined,
): Promise<Result<WalkColumns, IoError>> | undefined {
  if (process.env.TRIAD_STD_NATIVE_WALK === "0") return undefined;
  const optErr = validateWalkOptions(opts);
  if (optErr) return Promise.resolve(Result.err(optErr));

  const addon = loadNativeWalkAddon();
  if (!addon) return undefined;

  return addon
    .walkNativeAsync(
      baseDir,
      opts?.ignore ?? [],
      opts?.includeStat === true,
      opts?.readLinks === true,
      opts?.maxDepth ?? -1,
      opts?.skipErrors !== false,
      opts?.onError !== undefined,
    )
    .then((raw) => decodeNativeWalkColumns(raw, opts));
}
