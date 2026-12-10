#if defined(__linux__) && !defined(_GNU_SOURCE)
#define _GNU_SOURCE
#endif
#include <stdatomic.h>
#include <stdio.h>
#include <string.h>

struct TriadCtx;
#if defined(__GNUC__) || defined(__clang__)
__attribute__((unused))
#endif
static void triad_publish_external_trap_ctx(const struct TriadCtx *ctx);
#if defined(__GNUC__) || defined(__clang__)
__attribute__((unused))
#endif
static void triad_poll_external_trap_ctx(struct TriadCtx *ctx);
#if defined(__GNUC__) || defined(__clang__)
__attribute__((unused))
#endif
static void triad_sync_ext_trap_seq_ctx(struct TriadCtx *ctx);
#define TRIAD_PUBLISH_EXTERNAL_TRAP(ctx_ptr) triad_publish_external_trap_ctx((ctx_ptr))
#define TRIAD_POLL_EXTERNAL_TRAP(ctx_ptr) triad_poll_external_trap_ctx((ctx_ptr))
#define TRIAD_SYNC_EXT_TRAP_SEQ(ctx_ptr) triad_sync_ext_trap_seq_ctx((ctx_ptr))
/* @TRIAD_NATIVE_BODY@ */
#if defined(TRIAD_NATIVE_HAS_ARGS) && TRIAD_NATIVE_HAS_ARGS
#ifdef _WIN32
#include <shellapi.h>
#endif
#endif

/* ---- Standalone External Trap Latch (first-trap-wins) ---- */
static _Atomic uint32_t triad_ext_trap_state = 0u;
static _Atomic uint64_t triad_ext_trap_seq = 0ULL;
static int32_t triad_ext_trap_code = 0;
static int32_t triad_ext_trap_line = 0;
static int32_t triad_ext_trap_col = 0;
static char triad_ext_trap_file[512];
static char triad_ext_trap_msg[256];

static void triad_copy_str_bounded(char *dst, size_t cap, const char *src) {
  if (cap == 0u) return;
  if (!src) { dst[0] = '\0'; return; }
  size_t n = strlen(src);
  if (n >= cap) n = cap - 1u;
  if (n > 0u) memcpy(dst, src, n);
  dst[n] = '\0';
}

static void triad_publish_external_trap_ctx(const struct TriadCtx *ctx) {
  if (!ctx || ctx->trap_code == 0) return;
  uint32_t expected = 0u;
  if (atomic_compare_exchange_strong_explicit(&triad_ext_trap_state, &expected, 1u, memory_order_acq_rel, memory_order_acquire)) {
    triad_ext_trap_code = ctx->trap_code;
    triad_ext_trap_line = ctx->trap_line;
    triad_ext_trap_col = ctx->trap_col;
    triad_copy_str_bounded(triad_ext_trap_file, sizeof(triad_ext_trap_file), ctx->trap_file);
    triad_copy_str_bounded(triad_ext_trap_msg, sizeof(triad_ext_trap_msg), ctx->trap_msg);
    atomic_fetch_add_explicit(&triad_ext_trap_seq, 1ULL, memory_order_release);
    atomic_store_explicit(&triad_ext_trap_state, 2u, memory_order_release);
  }
}

static void triad_sync_ext_trap_seq_ctx(struct TriadCtx *ctx) {
  if (!ctx) return;
  ctx->ext_trap_seq = atomic_load_explicit(&triad_ext_trap_seq, memory_order_acquire);
}

static void triad_poll_external_trap_ctx(struct TriadCtx *ctx) {
  if (!ctx || ctx->trap_code != 0) return;
  if (atomic_load_explicit(&triad_ext_trap_state, memory_order_acquire) == 2u) {
    triad_set_trap(
      ctx,
      triad_ext_trap_code,
      triad_ext_trap_line,
      triad_ext_trap_col,
      triad_ext_trap_msg[0] ? triad_ext_trap_msg : "trap",
      triad_ext_trap_file[0] ? triad_ext_trap_file : NULL
    );
  }
}

#if defined(TRIAD_NATIVE_HAS_ARGS) && TRIAD_NATIVE_HAS_ARGS
static bool triad_native_pack_argv(int argc, char **argv, uint8_t **out_buf, uint32_t *out_len) {
  *out_buf = NULL;
  *out_len = 0u;
#ifdef _WIN32
  (void)argc;
  (void)argv;
  int triad_wargc = 0;
  LPWSTR *triad_wargv = CommandLineToArgvW(GetCommandLineW(), &triad_wargc);
  if (!triad_wargv) return true;
  if (triad_wargc > 1) {
    size_t triad_total_len = 0u;
    for (int triad_i = 1; triad_i < triad_wargc; triad_i++) {
      int triad_bytes = WideCharToMultiByte(CP_UTF8, 0, triad_wargv[triad_i], -1, NULL, 0, NULL, NULL);
      if (triad_bytes <= 0) {
        fprintf(stderr, "T006: invalid UTF-16 CLI argument\n");
        LocalFree(triad_wargv);
        return false;
      }
      size_t triad_slen = (size_t)triad_bytes;
      if (triad_slen > (size_t)UINT32_MAX - triad_total_len) {
        fprintf(stderr, "T006: CLI arguments exceed 4 GiB limit\n");
        LocalFree(triad_wargv);
        return false;
      }
      triad_total_len += triad_slen;
    }
    if (triad_total_len > 0u) {
      uint8_t *buf = (uint8_t *)malloc(triad_total_len);
      if (!buf) {
        fprintf(stderr, "T006: out of memory packing CLI arguments\n");
        LocalFree(triad_wargv);
        return false;
      }
      size_t triad_off = 0u;
      for (int triad_i = 1; triad_i < triad_wargc; triad_i++) {
        int triad_written = WideCharToMultiByte(CP_UTF8, 0, triad_wargv[triad_i], -1, (char *)(buf + triad_off), (int)(triad_total_len - triad_off), NULL, NULL);
        if (triad_written <= 0) {
          fprintf(stderr, "T006: failed to encode CLI argument\n");
          free(buf);
          LocalFree(triad_wargv);
          return false;
        }
        triad_off += (size_t)triad_written;
      }
      *out_buf = buf;
      *out_len = (uint32_t)triad_total_len;
    }
  }
  LocalFree(triad_wargv);
  return true;
#else
  if (argc > 1) {
    size_t triad_total_len = 0u;
    for (int triad_i = 1; triad_i < argc; triad_i++) {
      size_t triad_slen = strlen(argv[triad_i]) + 1u;
      if (triad_slen > (size_t)UINT32_MAX - triad_total_len) {
        fprintf(stderr, "T006: CLI arguments exceed 4 GiB limit\n");
        return false;
      }
      triad_total_len += triad_slen;
    }
    if (triad_total_len > 0u) {
      uint8_t *buf = (uint8_t *)malloc(triad_total_len);
      if (!buf) {
        fprintf(stderr, "T006: out of memory packing CLI arguments\n");
        return false;
      }
      size_t triad_off = 0u;
      for (int triad_i = 1; triad_i < argc; triad_i++) {
        size_t triad_slen = strlen(argv[triad_i]) + 1u;
        memcpy(buf + triad_off, argv[triad_i], triad_slen);
        triad_off += triad_slen;
      }
      *out_buf = buf;
      *out_len = (uint32_t)triad_total_len;
    }
  }
  return true;
#endif
}
#endif
