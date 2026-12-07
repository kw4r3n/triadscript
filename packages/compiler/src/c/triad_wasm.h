#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <limits.h>

#define TRIAD_IMP(name) __attribute__((import_module("env"), import_name(#name)))
#define TRIAD_EXP(name) __attribute__((export_name(#name)))
#if defined(__clang__)
#define TRIAD_NO_BUILTIN __attribute__((no_builtin("memcpy", "memmove", "memset")))
#else
#define TRIAD_NO_BUILTIN
#endif

#define NAN (__builtin_nanf(""))
#define INFINITY (__builtin_inff())
#define isnan(x) __builtin_isnan(x)
#define isinf(x) __builtin_isinf(x)
#define isfinite(x) __builtin_isfinite(x)
#define signbit(x) __builtin_signbit(x)
#define fabs(x) __builtin_fabs(x)
#define sqrt(x) __builtin_sqrt(x)
#define floor(x) __builtin_floor(x)
#define ceil(x) __builtin_ceil(x)
#define trunc(x) __builtin_trunc(x)

TRIAD_IMP(triad_fmod) double triad_host_fmod(double a, double b);
TRIAD_IMP(triad_ring_create) uint32_t triad_host_ring_create(uint32_t cap, uint32_t elem_size, uint32_t elem_align);
TRIAD_IMP(triad_ring_push) uint32_t triad_host_ring_push(uint32_t ring_id, const void *val_ptr, uint32_t elem_size);
TRIAD_IMP(triad_ring_pop) uint32_t triad_host_ring_pop(uint32_t ring_id, void *out_ptr, uint32_t elem_size);
TRIAD_IMP(triad_ring_drop) void triad_host_ring_drop(uint32_t ring_id, uint32_t is_tx);
static inline __attribute__((unused)) double fmod(double a, double b) { return triad_host_fmod(a, b); }
static inline __attribute__((unused)) float fmodf(float a, float b) { return (float)triad_host_fmod((double)a, (double)b); }

/* Freestanding memory ops in case clang lowers struct copies or zero-init to libc calls. */
#if defined(__GNUC__) || defined(__clang__)
typedef uint64_t __attribute__((may_alias)) triad_u64_a;
#else
typedef uint64_t triad_u64_a;
#endif
TRIAD_NO_BUILTIN void *memcpy(void *dst, const void *src, size_t n) {
  uint8_t *d = (uint8_t *)dst;
  const uint8_t *s = (const uint8_t *)src;
  if (n >= 8u && (((uintptr_t)d ^ (uintptr_t)s) & 7u) == 0u) {
    while (((uintptr_t)d & 7u) != 0u) { *d++ = *s++; n--; }
    triad_u64_a *dw = (triad_u64_a *)(void *)d;
    const triad_u64_a *sw = (const triad_u64_a *)(const void *)s;
    while (n >= 8u) { *dw++ = *sw++; n -= 8u; }
    d = (uint8_t *)dw;
    s = (const uint8_t *)sw;
  }
  while (n--) *d++ = *s++;
  return dst;
}
TRIAD_NO_BUILTIN void *memmove(void *dst, const void *src, size_t n) {
  uint8_t *d = (uint8_t *)dst;
  const uint8_t *s = (const uint8_t *)src;
  if (d < s) {
    if (n >= 8u && (((uintptr_t)d ^ (uintptr_t)s) & 7u) == 0u) {
      while (((uintptr_t)d & 7u) != 0u) { *d++ = *s++; n--; }
      triad_u64_a *dw = (triad_u64_a *)(void *)d;
      const triad_u64_a *sw = (const triad_u64_a *)(const void *)s;
      while (n >= 8u) { *dw++ = *sw++; n -= 8u; }
      d = (uint8_t *)dw;
      s = (const uint8_t *)sw;
    }
    while (n--) *d++ = *s++;
  } else if (d > s) {
    d += n;
    s += n;
    if (n >= 8u && (((uintptr_t)d ^ (uintptr_t)s) & 7u) == 0u) {
      while (((uintptr_t)d & 7u) != 0u) { *--d = *--s; n--; }
      triad_u64_a *dw = (triad_u64_a *)(void *)d;
      const triad_u64_a *sw = (const triad_u64_a *)(const void *)s;
      while (n >= 8u) { *--dw = *--sw; n -= 8u; }
      d = (uint8_t *)dw;
      s = (const uint8_t *)sw;
    }
    while (n--) *--d = *--s;
  }
  return dst;
}
TRIAD_NO_BUILTIN void *memset(void *dst, int c, size_t n) {
  uint8_t *d = (uint8_t *)dst;
  uint8_t v = (uint8_t)c;
  if (n >= 8u) {
    while (((uintptr_t)d & 7u) != 0u) { *d++ = v; n--; }
    uint64_t w = (uint64_t)v * 0x0101010101010101ULL;
    triad_u64_a *dw = (triad_u64_a *)(void *)d;
    while (n >= 8u) { *dw++ = w; n -= 8u; }
    d = (uint8_t *)dw;
  }
  while (n--) *d++ = v;
  return dst;
}

/* ---- 32-bin segregated free-list coalescing allocator (16-byte aligned, uint64_t wraparound-safe) ---- */
extern uint8_t __heap_base;

typedef struct triad_blk {
  uint32_t size;
  uint32_t free;
  struct triad_blk *prev;
  struct triad_blk *next;
} triad_blk;
_Static_assert(sizeof(triad_blk) == 16, "triad_blk must be 16 bytes");

typedef struct {
  triad_blk *fprev;
  triad_blk *fnext;
} triad_fnode;
_Static_assert(sizeof(triad_fnode) <= 16, "triad_fnode must fit in minimum 16-byte payload");
_Static_assert(_Alignof(triad_fnode) <= 16, "triad_fnode alignment must not exceed 16");

static uint8_t *triad_heap_cur = NULL;
static uint8_t *triad_heap_virgin = NULL;
static uint64_t triad_heap_end_bytes = 0ULL;
static triad_blk *triad_heap_tail = NULL;
static triad_blk *triad_free_bins[32];
static uint32_t triad_free_mask = 0u;

static inline bool triad_heap_ensure(uint64_t total) {
  if (total > (uint64_t)UINT32_MAX) return false;
  if (total <= triad_heap_end_bytes) return true;
  uint64_t have = (uint64_t)__builtin_wasm_memory_size(0) * 65536ULL;
  if (total > have) {
    uint64_t need = ((total - have) + 65535ULL) >> 16;
    if (need > (uint64_t)SIZE_MAX || __builtin_wasm_memory_grow(0, (size_t)need) == (size_t)-1) {
      triad_heap_end_bytes = have;
      return false;
    }
    have += need * 65536ULL;
  }
  triad_heap_end_bytes = have;
  return true;
}

static inline triad_fnode *triad_fn(triad_blk *b) { return (triad_fnode *)(void *)(b + 1); }

static inline uint32_t triad_bin(uint32_t s) {
  return s <= 112u ? (s >> 4) - 1u : 31u - (uint32_t)__builtin_clz(s);
}

static void triad_free_add(triad_blk *b) {
  uint32_t k = triad_bin(b->size);
  triad_blk *head = triad_free_bins[k];
  triad_fnode *n = triad_fn(b);
  n->fprev = NULL;
  n->fnext = head;
  if (head) triad_fn(head)->fprev = b;
  triad_free_bins[k] = b;
  triad_free_mask |= 1u << k;
}

static void triad_free_del(triad_blk *b) {
  uint32_t k = triad_bin(b->size);
  triad_fnode *n = triad_fn(b);
  if (n->fprev) triad_fn(n->fprev)->fnext = n->fnext;
  else triad_free_bins[k] = n->fnext;
  if (n->fnext) triad_fn(n->fnext)->fprev = n->fprev;
  if (!triad_free_bins[k]) triad_free_mask &= ~(1u << k);
}

static void triad_heap_init(void) {
  if (triad_heap_cur) return;
  uint64_t b = ((uint64_t)(uintptr_t)&__heap_base + 15ULL) & ~15ULL;
  if (!triad_heap_ensure(b)) return;
  triad_heap_cur = (uint8_t *)(uintptr_t)b;
  triad_heap_virgin = triad_heap_cur;
}

/* virgin_end != NULL records the previous monotonic heap high-water mark when satisfied by bump allocation; NULL means recycled block (must zero full payload). */
static inline void *triad_malloc_impl(size_t n, uint8_t **virgin_end) {
  triad_heap_init();
  if (!triad_heap_cur) return NULL;
  uint64_t req64 = n == 0u ? 16ULL : (((uint64_t)n + 15ULL) & ~15ULL);
  if (req64 > (uint64_t)UINT32_MAX - 16ULL) return NULL;
  uint32_t req = (uint32_t)req64;
  triad_blk *b = NULL;
  if (triad_free_mask != 0u) {
    uint32_t k = triad_bin(req);
    if (triad_free_mask & (1u << k)) {
      if (k < 7u) {
        b = triad_free_bins[k];
      } else {
        /* shortcut: scans at most 16 blocks in the same non-exact size bin before checking a larger bin; upgrade to TLSF sub-bins if fragmentation matters. */
        uint32_t lim = 16u;
        for (triad_blk *c = triad_free_bins[k]; c && lim; c = triad_fn(c)->fnext, lim--) {
          if (c->size >= req) { b = c; break; }
        }
      }
    }
    if (!b && k < 31u) {
      uint32_t hi = triad_free_mask & (~0u << (k + 1u));
      if (hi) b = triad_free_bins[(uint32_t)__builtin_ctz(hi)];
    }
    if (b) {
      triad_free_del(b);
      if (b->size - req >= 32u) {
        triad_blk *rem = (triad_blk *)(void *)((uint8_t *)(b + 1) + req);
        rem->size = b->size - req - 16u;
        rem->free = 1u;
        rem->prev = b;
        rem->next = b->next;
        if (b->next) b->next->prev = rem; else triad_heap_tail = rem;
        b->next = rem;
        b->size = req;
        triad_free_add(rem);
      }
      b->free = 0u;
      if (virgin_end) *virgin_end = NULL;
      return (void *)(b + 1);
    }
  }
  uint64_t total = (uint64_t)(uintptr_t)triad_heap_cur + 16ULL + (uint64_t)req;
  if (!triad_heap_ensure(total)) return NULL;
  b = (triad_blk *)(void *)triad_heap_cur;
  triad_heap_cur = (uint8_t *)(uintptr_t)total;
  if (virgin_end) *virgin_end = triad_heap_virgin;
  if (triad_heap_cur > triad_heap_virgin) triad_heap_virgin = triad_heap_cur;
  b->size = req;
  b->free = 0u;
  b->prev = triad_heap_tail;
  b->next = NULL;
  if (triad_heap_tail) triad_heap_tail->next = b;
  triad_heap_tail = b;
  return (void *)(b + 1);
}

static __attribute__((unused)) void *triad_malloc(size_t n) {
  return triad_malloc_impl(n, NULL);
}

static __attribute__((unused)) void triad_free(void *p) {
  if (!p) return;
  triad_blk *b = ((triad_blk *)p) - 1;
  b->free = 1u;
  while (b->next && b->next->free) {
    triad_blk *nx = b->next;
    triad_free_del(nx);
    b->size += 16u + nx->size;
    b->next = nx->next;
    if (b->next) b->next->prev = b; else triad_heap_tail = b;
  }
  while (b->prev && b->prev->free) {
    triad_blk *pv = b->prev;
    triad_free_del(pv);
    pv->size += 16u + b->size;
    pv->next = b->next;
    if (pv->next) pv->next->prev = pv; else triad_heap_tail = pv;
    b = pv;
  }
  if (b == triad_heap_tail) {
    triad_heap_cur = (uint8_t *)b;
    triad_heap_tail = b->prev;
    if (triad_heap_tail) triad_heap_tail->next = NULL;
  } else {
    triad_free_add(b);
  }
}

static __attribute__((unused)) void *triad_calloc(size_t count, size_t size) {
  uint64_t total = (uint64_t)count * (uint64_t)size;
  if (total > (uint64_t)SIZE_MAX) return NULL;
  uint8_t *prev_virgin = NULL;
  void *p = triad_malloc_impl((size_t)total, &prev_virgin);
  if (p && total > 0ULL) {
    if (!prev_virgin) {
      __builtin_memset(p, 0, (size_t)total);
    } else if (prev_virgin > (uint8_t *)p) {
      size_t dirty = (size_t)(prev_virgin - (uint8_t *)p);
      if (dirty > (size_t)total) dirty = (size_t)total;
      __builtin_memset(p, 0, dirty);
    }
  }
  return p;
}

static __attribute__((unused)) void *triad_realloc(void *p, size_t n) {
  if (!p) return triad_malloc(n);
  triad_blk *b = ((triad_blk *)p) - 1;
  if (b->size >= n) return p;
  uint64_t req64 = ((uint64_t)n + 15ULL) & ~15ULL;
  if (req64 > (uint64_t)UINT32_MAX - 16ULL) return NULL;
  uint32_t req = (uint32_t)req64;
  if (b == triad_heap_tail) {
    uint64_t new_end = (uint64_t)(uintptr_t)(b + 1) + (uint64_t)req;
    if (triad_heap_ensure(new_end)) {
      triad_heap_cur = (uint8_t *)(uintptr_t)new_end;
      if (triad_heap_cur > triad_heap_virgin) triad_heap_virgin = triad_heap_cur;
      b->size = req;
      return p;
    }
  } else if (b->next && b->next->free) {
    uint64_t combined = (uint64_t)b->size + 16ULL + (uint64_t)b->next->size;
    if (combined >= (uint64_t)req) {
      triad_blk *nx = b->next;
      triad_free_del(nx);
      b->next = nx->next;
      if (b->next) b->next->prev = b; else triad_heap_tail = b;
      b->size = (uint32_t)combined;
      if (b->size - req >= 32u) {
        if (b->next) {
          triad_blk *rem = (triad_blk *)(void *)((uint8_t *)(b + 1) + req);
          rem->size = b->size - req - 16u;
          rem->free = 1u;
          rem->prev = b;
          rem->next = b->next;
          b->next->prev = rem;
          b->next = rem;
          b->size = req;
          triad_free_add(rem);
        } else {
          triad_heap_cur = (uint8_t *)(b + 1) + req;
          b->size = req;
        }
      }
      return p;
    }
  }
  void *q = triad_malloc(n);
  if (!q) return NULL;
  __builtin_memcpy(q, p, (size_t)b->size);
  triad_free(p);
  return q;
}

/* @TRIAD_WASM_EXPORTS@ */
/* ---- Wasm Global Context and Host ABI Exports ---- */
static TriadCtx g_ctx;

TRIAD_EXP(triad_wasm_init) void triad_wasm_init(void) {
  triad_ctx_init(&g_ctx);
  triad_ctx_init_stack_limit(&g_ctx);
}

TRIAD_EXP(triad_wasm_set_container_id_base) void triad_wasm_set_container_id_base(uint32_t base) {
  g_ctx.next_container_id = base & 0xFFF00000u;
}

TRIAD_EXP(triad_wasm_alloc) uint32_t triad_wasm_alloc(uint32_t size) {
  return (uint32_t)(uintptr_t)triad_malloc((size_t)size);
}

TRIAD_EXP(triad_wasm_free) void triad_wasm_free(uint32_t ptr) {
  triad_free((void *)(uintptr_t)ptr);
}

TRIAD_EXP(triad_wasm_ctx_ptr) uint32_t triad_wasm_ctx_ptr(void) {
  return (uint32_t)(uintptr_t)&g_ctx;
}

/* Kept for raw Wasm linear-memory observer in test/mbt/wasm-allocator.ts. */
TRIAD_EXP(triad_wasm_live_allocs) int64_t triad_wasm_live_allocs(void) { return g_ctx.live_allocs; }

TRIAD_EXP(triad_wasm_add_managed_handles) void triad_wasm_add_managed_handles(int64_t delta) {
  g_ctx.live_managed_handles += delta;
}

TRIAD_EXP(triad_wasm_set_alloc_budget) void triad_wasm_set_alloc_budget(int64_t live_lim, int64_t total_lim, int32_t forbid_any) {
  g_ctx.budget_live_limit = live_lim;
  g_ctx.budget_total_limit = total_lim;
  g_ctx.budget_forbid_alloc = forbid_any != 0;
}

TRIAD_EXP(triad_wasm_clear_trap) void triad_wasm_clear_trap(void) { triad_clear_trap(&g_ctx); }

#if defined(TRIAD_TRACK_ALLOCS) && TRIAD_TRACK_ALLOCS
#define TRIAD_WASM_ALLOC_SITES_META \
  (uint32_t)offsetof(TriadCtx, alloc_sites), (uint32_t)offsetof(TriadCtx, alloc_sites_len), \
  (uint32_t)sizeof(TriadAllocSite), (uint32_t)offsetof(TriadAllocSite, bytes), \
  (uint32_t)offsetof(TriadAllocSite, file), (uint32_t)offsetof(TriadAllocSite, line), \
  (uint32_t)offsetof(TriadAllocSite, col)
#else
#define TRIAD_WASM_ALLOC_SITES_META 0xFFFFFFFFu, 0xFFFFFFFFu, 0u, 0u, 0u, 0u, 0u
#endif

#define TRIAD_WASM_CTX_META_ENTRIES \
  (uint32_t)offsetof(TriadCtx, trap_code), (uint32_t)offsetof(TriadCtx, trap_line), \
  (uint32_t)offsetof(TriadCtx, trap_col), (uint32_t)offsetof(TriadCtx, trap_msg), \
  (uint32_t)offsetof(TriadCtx, trap_file), (uint32_t)offsetof(TriadCtx, live_allocs), \
  (uint32_t)offsetof(TriadCtx, live_managed_handles), (uint32_t)offsetof(TriadCtx, live_bytes), \
  (uint32_t)offsetof(TriadCtx, peak_bytes), (uint32_t)offsetof(TriadCtx, total_allocs), \
  (uint32_t)offsetof(TriadCtx, total_alloc_bytes), (uint32_t)offsetof(TriadCtx, total_reallocs), \
  (uint32_t)offsetof(TriadCtx, budget_live_limit), (uint32_t)offsetof(TriadCtx, budget_total_limit), \
  (uint32_t)offsetof(TriadCtx, budget_forbid_alloc), TRIAD_WASM_ALLOC_SITES_META

/* @TRIAD_WASM_LAYOUT_SWITCHES@ */
#if defined(TRIAD_HAS_RING) && TRIAD_HAS_RING
#ifndef TRIAD_RING_HDR_BYTES
#define TRIAD_RING_HDR_BYTES 192ULL
#endif
TRIAD_EXP(triad_wasm_ring_untrack) void triad_wasm_ring_untrack(uint32_t ring_id, uint32_t is_tx, uint32_t cap, uint32_t elem_size) {
  if (ring_id == 0u) return;
  uint64_t body = TRIAD_RING_HDR_BYTES + (uint64_t)cap * (uint64_t)elem_size;
  triad_ctx_on_free(&g_ctx, triad_ring_tag_wasm(ring_id, is_tx != 0u), triad_ring_half_bytes_wasm(body, is_tx != 0u));
}
TRIAD_EXP(triad_wasm_ring_track) void triad_wasm_ring_track(uint32_t ring_id, uint32_t is_tx, uint32_t cap, uint32_t elem_size) {
  if (ring_id == 0u) return;
  uint64_t body = TRIAD_RING_HDR_BYTES + (uint64_t)cap * (uint64_t)elem_size;
  triad_ctx_on_alloc(&g_ctx, triad_ring_tag_wasm(ring_id, is_tx != 0u), triad_ring_half_bytes_wasm(body, is_tx != 0u), NULL, 0, 0);
}
#endif
