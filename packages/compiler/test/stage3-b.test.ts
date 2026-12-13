import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  clearHeaderCheckCache,
  emitCCore,
  lowerFileToIr,
  pkgConfigCflags,
  pkgConfigLibs,
  runTestFile,
} from "../src/index.ts";
import { HAS_ASAN, TEST_ASAN_OPTIONS, TEST_DEFAULT_CC } from "./helpers.ts";

interface BuiltLib {
  readonly dir: string;
  readonly headerPath: string;
  readonly soPath: string;
  readonly pcPath: string;
}

function buildTestCLib(baseDir: string): BuiltLib {
  const headerPath = join(baseDir, "triad3b.h");
  const cPath = join(baseDir, "triad3b.c");
  const soPath = join(baseDir, "libtriad3b.so");
  const pcPath = join(baseDir, "triad3b.pc");

  writeFileSync(
    headerPath,
    `#ifndef TRIAD3B_H
#define TRIAD3B_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define T3B_MAGIC 42
#define T3B_FLAG 1
extern const size_t T3B_OK_SIZE;
extern const size_t T3B_BIG_SIZE;

typedef struct T3bPoint {
  int32_t x;
  size_t len;
  double scale;
} T3bPoint;

typedef struct T3bObj T3bObj;

int32_t t3b_add(int32_t a, int32_t b);
double t3b_scale(double a, double b);
bool t3b_is_pos(int32_t x);
size_t t3b_echo_size(size_t n);
size_t t3b_huge_size(void);

T3bPoint t3b_make_point(int32_t x, size_t len, double scale);
int32_t t3b_sum_point(T3bPoint p);
void t3b_mutate_point(T3bPoint *p, int32_t dx);
T3bPoint t3b_huge_point(void);

T3bObj *t3b_obj_new(int32_t tag);
int32_t t3b_obj_tag(const T3bObj *o);
void t3b_obj_free(T3bObj *o);
int32_t t3b_obj_live_count(void);

void t3b_log_reset(void);
void t3b_log_push(int32_t code);
int32_t t3b_log_len(void);
int32_t t3b_log_at(int32_t i);

int32_t *t3b_buf_new(size_t n);
void t3b_buf_free(int32_t *p);

int32_t t3b_call_cb(int32_t (*cb)(int32_t, size_t), int32_t x, size_t n);
int32_t t3b_call_cb_huge(int32_t (*cb)(int32_t, size_t), int32_t x);
int32_t t3b_call_cb_pthread(int32_t (*cb)(int32_t, size_t), int32_t x, size_t n);
void t3b_call_cb_pthread_delayed(int32_t (*cb)(int32_t, size_t), int32_t x, size_t n, int32_t delay_ms);
void t3b_wait_delayed_done(void);
#endif
`,
    "utf8",
  );

  writeFileSync(
    cPath,
    `#define _GNU_SOURCE
#include "triad3b.h"
#include <pthread.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <time.h>
#ifdef _WIN32
#include <windows.h>
#endif

const size_t T3B_OK_SIZE = 128u;
const size_t T3B_BIG_SIZE = (size_t)UINT32_MAX + 7u;

struct T3bObj {
  int32_t tag;
};

static _Atomic int32_t g_live_objs = 0;
static int32_t g_log[64];
static int32_t g_log_len = 0;

int32_t t3b_add(int32_t a, int32_t b) { return a + b; }
double t3b_scale(double a, double b) { return a * b; }
bool t3b_is_pos(int32_t x) { return x > 0; }
size_t t3b_echo_size(size_t n) { return n; }
size_t t3b_huge_size(void) { return (size_t)UINT32_MAX + 5u; }

T3bPoint t3b_make_point(int32_t x, size_t len, double scale) {
  T3bPoint p = { x, len, scale };
  return p;
}
int32_t t3b_sum_point(T3bPoint p) { return p.x + (int32_t)p.len + (int32_t)p.scale; }
void t3b_mutate_point(T3bPoint *p, int32_t dx) {
  if (p) {
    p->x += dx;
    p->len += 1u;
  }
}
T3bPoint t3b_huge_point(void) {
  T3bPoint p = { 7, (size_t)UINT32_MAX + 1u, 1.0 };
  return p;
}

T3bObj *t3b_obj_new(int32_t tag) {
  T3bObj *o = (T3bObj *)malloc(sizeof(T3bObj));
  if (!o) return NULL;
  o->tag = tag;
  atomic_fetch_add(&g_live_objs, 1);
  return o;
}
int32_t t3b_obj_tag(const T3bObj *o) { return o ? o->tag : -1; }
void t3b_obj_free(T3bObj *o) {
  if (o) {
    atomic_fetch_sub(&g_live_objs, 1);
    free(o);
  }
}
int32_t t3b_obj_live_count(void) { return atomic_load(&g_live_objs); }

void t3b_log_reset(void) { g_log_len = 0; }
void t3b_log_push(int32_t code) {
  if (g_log_len < 64) g_log[g_log_len++] = code;
}
int32_t t3b_log_len(void) { return g_log_len; }
int32_t t3b_log_at(int32_t i) { return (i >= 0 && i < g_log_len) ? g_log[i] : -999; }

int32_t *t3b_buf_new(size_t n) {
  int32_t *p = (int32_t *)calloc(n > 0 ? n : 1u, sizeof(int32_t));
  for (size_t i = 0; i < n; i++) p[i] = (int32_t)(i + 1u) * 10;
  return p;
}
void t3b_buf_free(int32_t *p) { free(p); }

int32_t t3b_call_cb(int32_t (*cb)(int32_t, size_t), int32_t x, size_t n) {
  return cb(x, n);
}
int32_t t3b_call_cb_huge(int32_t (*cb)(int32_t, size_t), int32_t x) {
  return cb(x, (size_t)UINT32_MAX + 9u);
}

typedef struct {
  int32_t (*cb)(int32_t, size_t);
  int32_t x;
  size_t n;
  int32_t delay_ms;
  int32_t res;
} CbArg;

static void *cb_thread_main(void *raw) {
  CbArg *a = (CbArg *)raw;
  a->res = a->cb(a->x, a->n);
  return NULL;
}

int32_t t3b_call_cb_pthread(int32_t (*cb)(int32_t, size_t), int32_t x, size_t n) {
  CbArg arg = { cb, x, n, 0, 0 };
  pthread_t th;
  if (pthread_create(&th, NULL, cb_thread_main, &arg) != 0) return -1;
  pthread_join(th, NULL);
  return arg.res;
}

static _Atomic int g_delayed_running = 0;
static pthread_t g_delayed_th;
static int g_has_delayed = 0;

static void *cb_delayed_main(void *raw) {
  CbArg *a = (CbArg *)raw;
  if (a->delay_ms > 0) {
#ifdef _WIN32
    Sleep((DWORD)a->delay_ms);
#else
    struct timespec ts;
    ts.tv_sec = a->delay_ms / 1000;
    ts.tv_nsec = (long)(a->delay_ms % 1000) * 1000000L;
    nanosleep(&ts, NULL);
#endif
  }
  a->cb(a->x, a->n);
  free(a);
  atomic_store(&g_delayed_running, 0);
  return NULL;
}

void t3b_wait_delayed_done(void) {
  if (g_has_delayed) {
    pthread_join(g_delayed_th, NULL);
    g_has_delayed = 0;
  }
}

void t3b_call_cb_pthread_delayed(int32_t (*cb)(int32_t, size_t), int32_t x, size_t n, int32_t delay_ms) {
  t3b_wait_delayed_done();
  CbArg *arg = (CbArg *)malloc(sizeof(CbArg));
  arg->cb = cb;
  arg->x = x;
  arg->n = n;
  arg->delay_ms = delay_ms;
  arg->res = 0;
  atomic_store(&g_delayed_running, 1);
  if (pthread_create(&g_delayed_th, NULL, cb_delayed_main, arg) == 0) {
    g_has_delayed = 1;
  } else {
    free(arg);
    atomic_store(&g_delayed_running, 0);
  }
}
`,
    "utf8",
  );

  if (process.platform === "win32") {
    const objPath = join(baseDir, "triad3b.o");
    const aPath = join(baseDir, "libtriad3b.a");
    execFileSync(TEST_DEFAULT_CC, ["-std=gnu11", "-O2", "-c", cPath, "-o", objPath], { stdio: "pipe" });
    try {
      execFileSync("llvm-ar", ["rcs", aPath, objPath], { stdio: "pipe" });
    } catch {
      execFileSync("ar", ["rcs", aPath, objPath], { stdio: "pipe" });
    }
    const pcDir = baseDir.replace(/\\/g, "/");
    writeFileSync(
      pcPath,
      `prefix=${pcDir}
Name: triad3b
Description: TriadScript Stage 3B test C library
Version: 1.0.0
Cflags: -I${pcDir}
Libs: -L${pcDir} -ltriad3b -pthread
`,
      "utf8",
    );
    return { dir: baseDir, headerPath, soPath: aPath, pcPath };
  }

  execFileSync(TEST_DEFAULT_CC, ["-std=gnu11", "-O2", "-shared", "-fPIC", "-pthread", cPath, "-o", soPath], {
    stdio: "pipe",
  });

  writeFileSync(
    pcPath,
    `prefix=${baseDir}
Name: triad3b
Description: TriadScript Stage 3B test C library
Version: 1.0.0
Cflags: -I${baseDir}
Libs: -L${baseDir} -ltriad3b -Wl,-rpath,${baseDir} -pthread
`,
    "utf8",
  );

  return { dir: baseDir, headerPath, soPath, pcPath };
}

const C_DECL_DTS = `
declare module "c:triad3b:triad3b.h" {
  import type { CStruct, CType, ConstPtr, Ffi, Ptr, f64, i32, usize } from "@kw4r3n/triad-core";
  export const T3B_MAGIC: i32;
  export const T3B_FLAG: boolean;
  export const T3B_OK_SIZE: usize;
  export const T3B_BIG_SIZE: usize;

  export type T3bPoint = CStruct<{
    x: i32;
    len: usize;
    scale: f64;
  }>;

  export function t3b_add(ffi: Ffi, a: i32, b: i32): i32;
  export function t3b_scale(ffi: Ffi, a: f64, b: f64): f64;
  export function t3b_is_pos(ffi: Ffi, x: i32): boolean;
  export function t3b_echo_size(ffi: Ffi, n: usize): usize;
  export function t3b_huge_size(ffi: Ffi): usize;

  export function t3b_make_point(ffi: Ffi, x: i32, len: usize, scale: f64): T3bPoint;
  export function t3b_sum_point(ffi: Ffi, p: T3bPoint): i32;
  export function t3b_mutate_point(ffi: Ffi, p: Ptr<T3bPoint>, dx: i32): void;
  export function t3b_huge_point(ffi: Ffi): T3bPoint;

  export function t3b_obj_new(ffi: Ffi, tag: i32): Ptr<CType<"T3bObj">>;
  export function t3b_obj_tag(ffi: Ffi, o: ConstPtr<CType<"T3bObj">>): i32;
  export function t3b_obj_free(ffi: Ffi, o: Ptr<CType<"T3bObj">>): void;
  export function t3b_obj_live_count(ffi: Ffi): i32;

  export function t3b_log_reset(ffi: Ffi): void;
  export function t3b_log_push(ffi: Ffi, code: i32): void;
  export function t3b_log_len(ffi: Ffi): i32;
  export function t3b_log_at(ffi: Ffi, i: i32): i32;

  export function t3b_buf_new(ffi: Ffi, n: usize): Ptr<i32>;
  export function t3b_buf_free(ffi: Ffi, p: Ptr<i32>): void;

  export function t3b_call_cb(ffi: Ffi, cb: Ptr<(x: i32, n: usize) => i32>, x: i32, n: usize): i32;
  export function t3b_call_cb_huge(ffi: Ffi, cb: Ptr<(x: i32, n: usize) => i32>, x: i32): i32;
  export function t3b_call_cb_pthread(ffi: Ffi, cb: Ptr<(x: i32, n: usize) => i32>, x: i32, n: usize): i32;
  export function t3b_call_cb_pthread_delayed(
    ffi: Ffi,
    cb: Ptr<(x: i32, n: usize) => i32>,
    x: i32,
    n: usize,
    delayMs: i32,
  ): void;
  export function t3b_wait_delayed_done(ffi: Ffi): void;
}
`;

describe("Stage 3B: C FFI codegen, Resource LIFO cleanup, cfn + TriadTrapBus, usize bounds, call_depth/stack guard, and E4009", () => {
  let libDir = "";
  let prevPkgConfigPath: string | undefined;

  beforeAll(() => {
    libDir = mkdtempSync(join(tmpdir(), "triad-stage3b-lib-"));
    buildTestCLib(libDir);
    prevPkgConfigPath = process.env.PKG_CONFIG_PATH;
    process.env.PKG_CONFIG_PATH = prevPkgConfigPath ? `${libDir}${delimiter}${prevPkgConfigPath}` : libDir;
    clearHeaderCheckCache();
  });

  afterAll(() => {
    if (prevPkgConfigPath === undefined) delete process.env.PKG_CONFIG_PATH;
    else process.env.PKG_CONFIG_PATH = prevPkgConfigPath;
    clearHeaderCheckCache();
    if (libDir) rmSync(libDir, { recursive: true, force: true });
  });

  test("1. real C shared library FFI, cCallRt, CStruct, Ptr.* (incl. boxing Vec/OwnedStruct/CHandle + T015), and CHandle lifecycle with 0 leaks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3b-ffi-"));
    try {
      writeFileSync(join(dir, "triad3b.c.d.ts"), C_DECL_DTS, "utf8");
      writeFileSync(
        join(dir, "helpers.mjs"),
        `export function hasGetProp(x) { return typeof x.get; }
export function callWithForged(fn, ffi) { return fn(ffi, {}); }
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "helpers.d.mts"),
        `import type { Ffi } from "@kw4r3n/triad-core";
export function hasGetProp(x: unknown): string;
export function callWithForged(fn: Function, ffi: Ffi): number;
`,
        "utf8",
      );
      const entry = join(dir, "ffi_full.ts");
      writeFileSync(
        entry,
        `import {
  CHandle,
  OwnedStruct,
  Ptr,
  Vec,
  cCallRt,
  cfn,
  f64,
  i32,
  test,
  usize,
  type Alloc,
  type CType,
  type Ffi,
  type Ref,
  type Slice,
} from "@kw4r3n/triad-core";
import {
  T3B_FLAG,
  T3B_MAGIC,
  T3B_OK_SIZE,
  t3b_add,
  t3b_buf_free,
  t3b_buf_new,
  t3b_call_cb,
  t3b_echo_size,
  t3b_is_pos,
  t3b_make_point,
  t3b_mutate_point,
  t3b_obj_free,
  t3b_obj_live_count,
  t3b_obj_new,
  t3b_obj_tag,
  t3b_scale,
  t3b_sum_point,
  type T3bPoint,
} from "c:triad3b:triad3b.h";
import { callWithForged, hasGetProp } from "./helpers.mjs";

function rtAddViaC(a: i32, b: usize): i32 {
  "use rt";
  "use unsafe";
  return cCallRt(t3b_add, a, i32(b));
}

function callRtWrapper(ffi: Ffi, a: i32, b: usize): i32 {
  "use owned";
  "use unsafe";
  return t3b_call_cb(ffi, cfn(rtAddViaC), a, b);
}

function basicFfi(ffi: Ffi): i32 {
  "use owned";
  "use unsafe";
  const sum = t3b_add(ffi, T3B_MAGIC, 8);
  const sc = t3b_scale(ffi, f64(sum), 0.5);
  const ok = t3b_is_pos(ffi, sum) && T3B_FLAG;
  const sz = t3b_echo_size(ffi, T3B_OK_SIZE);
  return ok ? i32(sc) + i32(sz) : 0;
}

function cstructOps(alloc: Alloc, ffi: Ffi): i32 {
  "use owned";
  "use unsafe";
  const lit: T3bPoint = { x: 10, len: 3, scale: 2.0 };
  const s1 = t3b_sum_point(ffi, lit);
  const p = t3b_make_point(ffi, 20, 4, 5.0);
  const bp = Ptr.box<T3bPoint>(alloc, p);
  t3b_mutate_point(ffi, bp, 7);
  const mutated = bp.read();
  const s2 = mutated.x + i32(mutated.len) + i32(mutated.scale);
  const unboxed = bp.unbox();
  const s3 = unboxed.x;
  const szPoint = Ptr.sizeOf<CType<"T3bPoint">>();
  const szI32 = Ptr.sizeOf<i32>();
  return s1 + s2 + s3 + (szPoint >= 16 && szI32 === 4 ? 1000 : 0);
}

type BoxFields = { readonly id: i32; items: Vec<i32> };
type BoxRec = OwnedStruct<BoxFields>;

function sumI32Slice(sl: Ref<Slice<i32>>): i32 {
  "use owned";
  return sl.get(0) + sl.get(1) + sl.get(2) + sl.get(3);
}

function ptrBoxAllNative(alloc: Alloc, ffi: Ffi): i32 {
  "use owned";
  "use unsafe";
  // 1. Box a Vec<i32> and mutate via .borrow(), then unbox (0 leaks!)
  const v = Vec.create<i32>(alloc, 4);
  v.push(10);
  const pv = Ptr.box<Vec<i32>>(alloc, v);
  pv.borrow().push(25);
  const v2 = pv.unbox();
  const sumV = v2.get(0) + v2.get(1);

  // 2. Box an OwnedStruct containing a Vec, mutate via .borrow(), then unbox
  const ov = Vec.filled<i32>(alloc, 2, 7);
  const os: BoxRec = OwnedStruct.create<BoxFields>({ id: 9, items: ov });
  const pos = Ptr.box<BoxRec>(alloc, os);
  pos.borrow().items.set(1, 13);
  const os2 = pos.unbox();
  const sumOs = os2.id + os2.items.get(0) + os2.items.get(1);

  // 3. Box a CHandle, read via .borrow().get(), unbox and free C object
  const rawObj = t3b_obj_new(ffi, 77);
  const ch = CHandle.create(rawObj);
  const pch = Ptr.box(alloc, ch);
  const tag = t3b_obj_tag(ffi, pch.borrow().get());
  const ch2 = pch.unbox();
  t3b_obj_free(ffi, ch2.get());

  // 4. Raw C buffer offset + slice + cast + null slice(0)
  const buf = t3b_buf_new(ffi, 4);
  const second = buf.offset(1).read();
  buf.offset(2).write(99);
  const slSum = sumI32Slice(buf.slice(4));
  const vp = buf.cast<void>();
  const back = vp.cast<i32>();
  const back0 = back.read();
  t3b_buf_free(ffi, buf);
  const emptyLen = Ptr.null<i32>().slice(0).length;

  return sumV + sumOs + tag + second + slSum + back0 + i32(emptyLen);
}

function ptrNullTrap(which: i32): i32 {
  "use owned";
  "use unsafe";
  const np = Ptr.null<i32>();
  if (!np.isNull()) return -1;
  if (which === 0) return np.read();
  if (which === 1) { np.write(1); return 0; }
  if (which === 2) return np.offset(1).isNull() ? 1 : 0;
  if (which === 3) return i32(np.slice(1).length);
  if (which === 4) return np.unbox();
  const nv = Ptr.null<Vec<i32>>();
  return i32(nv.borrow().length);
}

function makeObjHandle(ffi: Ffi, tag: i32): CHandle<CType<"T3bObj">> {
  "use owned";
  "use unsafe";
  return CHandle.create(t3b_obj_new(ffi, tag));
}

function readObjHandle(ffi: Ffi, h: Ref<CHandle<CType<"T3bObj">>>): i32 {
  "use owned";
  "use unsafe";
  return t3b_obj_tag(ffi, h.get());
}

function freeObjHandle(ffi: Ffi, h: CHandle<CType<"T3bObj">>): void {
  "use owned";
  "use unsafe";
  t3b_obj_free(ffi, h.get());
}

function liveObjCount(ffi: Ffi): i32 {
  "use owned";
  "use unsafe";
  return t3b_obj_live_count(ffi);
}

test("FFI primitives, cCallRt, CStruct, Ptr.*, and CHandle boundary", (t) => {
  const alloc = t.alloc();
  const ffi = t.ffi();

  t.eq(basicFfi(ffi), 25 + 128);
  t.eq(callRtWrapper(ffi, i32(19), usize(23)), 42);
  t.eq(cstructOps(alloc, ffi), 15 + 37 + 27 + 1000);
  // sumV=35, sumOs=9+7+13=29, tag=77, second=20, slSum=10+20+99+40=169, back0=10, emptyLen=0
  t.eq(ptrBoxAllNative(alloc, ffi), 35 + 29 + 77 + 20 + 169 + 10);

  for (let w = 0; w <= 5; w++) {
    t.traps("T015", () => {
      ptrNullTrap(i32(w));
    });
  }

  // CHandle boundary lifecycle: Ref read -> move free -> T008 on reuse, forged object -> T003
  const h = makeObjHandle(ffi, i32(555));
  t.eq(liveObjCount(ffi), 1);
  t.eq(readObjHandle(ffi, h), 555);
  t.eq(hasGetProp(h), "undefined");
  freeObjHandle(ffi, h);
  t.eq(liveObjCount(ffi), 0);
  t.traps("T008", () => {
    readObjHandle(ffi, h);
  });
  t.traps("T008", () => {
    freeObjHandle(ffi, h);
  });

  // Dispose on CHandle is idempotent and does not call C free
  const h2 = makeObjHandle(ffi, i32(999));
  const raw2 = makeObjHandle(ffi, i32(888));
  h2.dispose();
  h2.dispose();
  t.traps("T008", () => {
    readObjHandle(ffi, h2);
  });
  freeObjHandle(ffi, raw2);
  // h2 was disposed without calling t3b_obj_free, proving no auto-free!
  t.eq(liveObjCount(ffi), 1);
  // Forged handle object must trap T003
  t.traps("T003", () => {
    callWithForged(readObjHandle, ffi);
  });
  t.eq(t.allocStats().liveAllocs, 0);
});
`,
        "utf8",
      );

      const res = await runTestFile(entry, { backend: "c" });
      expect(res.diagnostics).toEqual([]);
      expect(res.results).toHaveLength(1);
      expect(res.results[0]!.ok, res.results[0]!.failure).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("2. Resource.own / ownWith static LIFO cleanup across normal exit, break/continue/return, conditional take(), trap unwind, and cleanup-trapping edge cases", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3b-res-"));
    try {
      writeFileSync(join(dir, "triad3b.c.d.ts"), C_DECL_DTS, "utf8");
      const entry = join(dir, "resource_lifo.ts");
      writeFileSync(
        entry,
        `import {
  CHandle,
  Resource,
  Vec,
  i32,
  panic,
  test,
  type Alloc,
  type CType,
  type Ffi,
  type Ptr,
} from "@kw4r3n/triad-core";
import {
  t3b_log_at,
  t3b_log_len,
  t3b_log_push,
  t3b_log_reset,
  t3b_obj_free,
  t3b_obj_new,
  t3b_obj_tag,
} from "c:triad3b:triad3b.h";

function cleanObj(ffi: Ffi, p: Ptr<CType<"T3bObj">>): void {
  "use owned";
  "use unsafe";
  const tag = t3b_obj_tag(ffi, p);
  t3b_log_push(ffi, tag);
  t3b_obj_free(ffi, p);
}

function cleanObjTrap(ffi: Ffi, p: Ptr<CType<"T3bObj">>): void {
  "use owned";
  "use unsafe";
  const tag = t3b_obj_tag(ffi, p);
  t3b_log_push(ffi, tag);
  t3b_obj_free(ffi, p);
  panic("cleanup trap");
}

function cleanHandle(ffi: Ffi, h: CHandle<CType<"T3bObj">>): void {
  "use owned";
  "use unsafe";
  const p = h.get();
  t3b_log_push(ffi, t3b_obj_tag(ffi, p));
  t3b_obj_free(ffi, p);
}

function cleanVec(v: Vec<i32>): void {
  "use owned";
  // Vec drops automatically on exit of cleanVec!
  void v;
}

function normalLifo(alloc: Alloc, ffi: Ffi): i32 {
  "use owned";
  "use unsafe";
  t3b_log_reset(ffi);
  using r1 = Resource.ownWith(t3b_obj_new(ffi, 1), ffi, cleanObj);
  const v = Vec.create<i32>(alloc, 4);
  v.push(t3b_obj_tag(ffi, r1.get()));
  using r2 = Resource.ownWith(CHandle.create(t3b_obj_new(ffi, 2)), ffi, cleanHandle);
  v.push(t3b_obj_tag(ffi, r2.borrow().get()));
  using rv = Resource.own(Vec.filled<i32>(alloc, 2, 5), cleanVec);
  rv.borrow().push(9);
  using r3 = Resource.ownWith(t3b_obj_new(ffi, 3), ffi, cleanObj);
  return v.get(0) + v.get(1) + rv.borrow().get(2) + t3b_obj_tag(ffi, r3.get());
}

function breakContinueReturn(ffi: Ffi, mode: i32): i32 {
  "use owned";
  "use unsafe";
  t3b_log_reset(ffi);
  using outer = Resource.ownWith(t3b_obj_new(ffi, 10), ffi, cleanObj);
  for (let i: i32 = 0; i < 3; i++) {
    using inner = Resource.ownWith(t3b_obj_new(ffi, 100 + i), ffi, cleanObj);
    if (mode === 0 && i === 1) continue;
    if (mode === 1 && i === 1) break;
    if (mode === 2 && i === 1) return t3b_obj_tag(ffi, inner.get()) + t3b_obj_tag(ffi, outer.get());
  }
  return t3b_obj_tag(ffi, outer.get());
}

function conditionalTake(ffi: Ffi, doTake: boolean): CHandle<CType<"T3bObj">> | undefined {
  "use owned";
  "use unsafe";
  t3b_log_reset(ffi);
  using r = Resource.ownWith(CHandle.create(t3b_obj_new(ffi, 77)), ffi, cleanHandle);
  if (doTake) {
    return r.take();
  }
  return undefined;
}

function releaseHandle(ffi: Ffi, h: CHandle<CType<"T3bObj">>): void {
  "use owned";
  "use unsafe";
  t3b_obj_free(ffi, h.get());
}

function bodyTrapUnwind(alloc: Alloc, ffi: Ffi, innerCleanupAlsoTraps: boolean): i32 {
  "use owned";
  "use unsafe";
  t3b_log_reset(ffi);
  using r1 = Resource.ownWith(t3b_obj_new(ffi, 1), ffi, cleanObj);
  const v = Vec.filled<i32>(alloc, 4, 1);
  if (innerCleanupAlsoTraps) {
    using r2 = Resource.ownWith(t3b_obj_new(ffi, 2), ffi, cleanObjTrap);
    const huge: i32 = 2147483647;
    const boom: i32 = huge + t3b_obj_tag(ffi, r2.get()); // T001 overflow!
    return boom + v.get(0) + t3b_obj_tag(ffi, r1.get());
  } else {
    using r2 = Resource.ownWith(t3b_obj_new(ffi, 2), ffi, cleanObj);
    const huge: i32 = 2147483647;
    const boom: i32 = huge + t3b_obj_tag(ffi, r2.get()); // T001 overflow!
    return boom + v.get(0) + t3b_obj_tag(ffi, r1.get());
  }
}

function normalExitCleanupTrap(alloc: Alloc, ffi: Ffi): Vec<i32> {
  "use owned";
  "use unsafe";
  t3b_log_reset(ffi);
  using r1 = Resource.ownWith(t3b_obj_new(ffi, 1), ffi, cleanObj);
  const ret = Vec.filled<i32>(alloc, 3, 42);
  using r2 = Resource.ownWith(t3b_obj_new(ffi, 2), ffi, cleanObjTrap);
  void r1;
  void r2;
  return ret;
}

function readLog(ffi: Ffi, idx: i32): i32 {
  "use owned";
  "use unsafe";
  return t3b_log_at(ffi, idx);
}

function readLogLen(ffi: Ffi): i32 {
  "use owned";
  "use unsafe";
  return t3b_log_len(ffi);
}

test("Resource LIFO cleanup on all paths", (t) => {
  const alloc = t.alloc();
  const ffi = t.ffi();

  const collectLog = (): number[] => {
    const n = readLogLen(ffi);
    const out: number[] = [];
    for (let i = 0; i < n; i++) out.push(readLog(ffi, i));
    return out;
  };

  // Normal LIFO: r3(3), r2(2), r1(1)
  t.eq(normalLifo(alloc, ffi), 1 + 2 + 9 + 3);
  t.eq(collectLog(), [3, 2, 1]);

  // continue: [100, 101, 102, 10]
  t.eq(breakContinueReturn(ffi, 0), 10);
  t.eq(collectLog(), [100, 101, 102, 10]);

  // break: [100, 101, 10]
  t.eq(breakContinueReturn(ffi, 1), 10);
  t.eq(collectLog(), [100, 101, 10]);

  // early return: [100, 101, 10]
  t.eq(breakContinueReturn(ffi, 2), 111);
  t.eq(collectLog(), [100, 101, 10]);

  // conditional take(): taken => cleanup skipped; not taken => cleanup runs
  const taken = conditionalTake(ffi, true);
  t.ok(taken !== undefined);
  t.eq(collectLog(), []);
  if (taken !== undefined) {
    releaseHandle(ffi, taken);
  }

  const notTaken = conditionalTake(ffi, false);
  t.eq(notTaken, undefined);
  t.eq(collectLog(), [77]);

  // Body trap T001 => both r2 and r1 run to completion in LIFO order, T001 propagates, 0 leaks
  t.traps("T001", () => {
    bodyTrapUnwind(alloc, ffi, false);
  });
  t.eq(collectLog(), [2, 1]);

  // Body trap T001 + r2 cleanup traps T006 => r2 runs, T006 discarded, r1 STILL runs, original T001 preserved!
  t.traps("T001", () => {
    bodyTrapUnwind(alloc, ffi, true);
  });
  t.eq(collectLog(), [2, 1]);

  // Normal exit where r2 cleanup traps T006 => ret Vec dropped (0 leaks), outer r1 STILL runs, T006 propagates!
  t.traps("T006", () => {
    const v = normalExitCleanupTrap(alloc, ffi);
    v.dispose();
  });
  t.eq(collectLog(), [2, 1]);
  t.eq(t.allocStats().liveAllocs, 0);
});
`,
        "utf8",
      );

      const res = await runTestFile(entry, { backend: "c" });
      expect(res.diagnostics).toEqual([]);
      expect(res.results).toHaveLength(1);
      expect(res.results[0]!.ok, res.results[0]!.failure).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("3. cfn zero-alloc trampolines, external POSIX pthread + TriadTrapBus, and await / for await / await using hooks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3b-cfn-"));
    try {
      writeFileSync(join(dir, "triad3b.c.d.ts"), C_DECL_DTS, "utf8");
      writeFileSync(
        join(dir, "timer.mjs"),
        `export function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)); }
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "timer.d.mts"),
        `export function sleepMs(ms: number): Promise<void>;
`,
        "utf8",
      );
      const entry = join(dir, "cfn_pthread.ts");
      writeFileSync(
        entry,
        `import { cfn, i32, test, usize, type Ffi } from "@kw4r3n/triad-core";
import {
  t3b_call_cb,
  t3b_call_cb_pthread,
  t3b_call_cb_pthread_delayed,
  t3b_wait_delayed_done,
} from "c:triad3b:triad3b.h";
import { sleepMs } from "./timer.mjs";

function rtAddCb(x: i32, n: usize): i32 {
  "use rt";
  return x + i32(n);
}

function invokeSync(ffi: Ffi, x: i32, n: usize): i32 {
  "use owned";
  "use unsafe";
  return t3b_call_cb(ffi, cfn(rtAddCb), x, n);
}

function invokePthread(ffi: Ffi, x: i32, n: usize): i32 {
  "use owned";
  "use unsafe";
  return t3b_call_cb_pthread(ffi, cfn(rtAddCb), x, n);
}

function startDelayedPthreadTrap(ffi: Ffi, delayMs: i32): void {
  "use owned";
  "use unsafe";
  t3b_call_cb_pthread_delayed(ffi, cfn(rtAddCb), 2147483647, 5, delayMs);
}

function waitDelayed(ffi: Ffi): void {
  "use owned";
  "use unsafe";
  t3b_wait_delayed_done(ffi);
}

async function* genTicks(ms: number): AsyncGenerator<number> {
  await sleepMs(ms);
  yield 1;
  await sleepMs(ms);
  yield 2;
}

test("cfn sync and pthread normal execution + pthread trap via TriadTrapBus", (t) => {
  const ffi = t.ffi();
  t.eq(invokeSync(ffi, i32(10), usize(32)), 42);
  t.eq(invokePthread(ffi, i32(100), usize(23)), 123);

  // Trap inside external pthread surfaces as exact T001 on main thread!
  t.traps("T001", () => {
    invokePthread(ffi, i32(2147483647), usize(1));
  });

  // Subsequent normal call works cleanly (trap bus was drained/reset)
  t.eq(invokePthread(ffi, i32(5), usize(7)), 12);
});

test("async await, for await, and await using surface external pthread traps via TriadTrapBus", async (t) => {
  const ffi = t.ffi();

  // 1. await hook
  await t.trapsAsync("T001", async () => {
    startDelayedPthreadTrap(ffi, i32(15));
    await sleepMs(200);
    // Should trap immediately upon resuming from await (before reaching here)!
    t.ok(false);
  });
  waitDelayed(ffi);

  // 2. for await hook
  await t.trapsAsync("T001", async () => {
    startDelayedPthreadTrap(ffi, i32(15));
    for await (const _x of genTicks(200)) {
      t.ok(false);
    }
  });
  waitDelayed(ffi);

  // 3. await using hook (external thread traps during async dispose!)
  await t.trapsAsync("T001", async () => {
    {
      await using _r = {
        [Symbol.asyncDispose](): Promise<void> {
          startDelayedPthreadTrap(ffi, i32(10));
          return sleepMs(200);
        },
      };
    }
    t.ok(false);
  });
  waitDelayed(ffi);
});
`,
        "utf8",
      );

      const res = await runTestFile(entry, { backend: "c" });
      expect(res.diagnostics).toEqual([]);
      expect(res.results).toHaveLength(2);
      for (const r of res.results) {
        expect(r.ok, `${r.name}: ${r.failure}`).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("4. usize <-> size_t > UINT32_MAX traps T003 across all 4 boundaries, and call_depth/stack guard traps T006 with 0 leaks (C and --backend=both)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3b-bounds-"));
    try {
      writeFileSync(join(dir, "triad3b.c.d.ts"), C_DECL_DTS, "utf8");
      const ffiEntry = join(dir, "bounds_ffi.ts");
      writeFileSync(
        ffiEntry,
        `import { cfn, i32, test, usize, type Ffi } from "@kw4r3n/triad-core";
import {
  T3B_BIG_SIZE,
  t3b_call_cb_huge,
  t3b_huge_point,
  t3b_huge_size,
} from "c:triad3b:triad3b.h";

function rtEcho(x: i32, n: usize): i32 {
  "use rt";
  return x + i32(n);
}

function boundaryCRet(ffi: Ffi): usize {
  "use owned";
  "use unsafe";
  return t3b_huge_size(ffi);
}

function boundaryCfnParam(ffi: Ffi): i32 {
  "use owned";
  "use unsafe";
  return t3b_call_cb_huge(ffi, cfn(rtEcho), 1);
}

function boundaryCStructField(ffi: Ffi): usize {
  "use owned";
  "use unsafe";
  const p = t3b_huge_point(ffi);
  return p.len;
}

function boundaryCConst(): usize {
  "use owned";
  "use unsafe";
  return T3B_BIG_SIZE;
}

test("all 4 usize <-> size_t overflow boundaries trap T003", (t) => {
  const ffi = t.ffi();
  t.traps("T003", () => { boundaryCRet(ffi); });
  t.traps("T003", () => { boundaryCfnParam(ffi); });
  t.traps("T003", () => { boundaryCStructField(ffi); });
  t.traps("T003", () => { boundaryCConst(); });
});
`,
        "utf8",
      );

      const ffiRes = await runTestFile(ffiEntry, { backend: "c" });
      expect(ffiRes.diagnostics).toEqual([]);
      expect(ffiRes.results).toHaveLength(1);
      expect(ffiRes.results[0]!.ok, ffiRes.results[0]!.failure).toBe(true);

      // Pure-strict deep recursion call_depth guard on BOTH C and Wasm (--backend=both) with owned params & locals (0 leaks!)
      const recEntry = join(dir, "recursion_depth.ts");
      writeFileSync(
        recEntry,
        `import { Vec, i32, test, type Alloc } from "@kw4r3n/triad-core";

function deepRec(n: i32): i32 {
  "use owned";
  if (n <= 0) return 0;
  return 1 + deepRec(n - 1);
}

function deepRecOwned(alloc: Alloc, n: i32, v: Vec<i32>): i32 {
  "use owned";
  if (n <= 0) return i32(v.length);
  const next = Vec.create<i32>(alloc, 2);
  next.push(n);
  return deepRecOwned(alloc, n - 1, next);
}

function makeVec1(alloc: Alloc): Vec<i32> {
  "use owned";
  return Vec.create<i32>(alloc, 1);
}

test("deep recursion traps T006 cleanly without SIGSEGV or leaking owned params/locals", (t) => {
  const alloc = t.alloc();
  t.eq(deepRec(i32(50)), 50);
  t.traps("T006", () => {
    deepRec(i32(5000));
  });
  // Verify call_depth was cleanly unwound back to 0 so normal calls succeed afterwards
  t.eq(deepRec(i32(100)), 100);
  t.traps("T006", () => {
    const v = makeVec1(alloc);
    deepRecOwned(alloc, i32(5000), v);
  });
  t.eq(t.allocStats().liveAllocs, 0);
});
`,
        "utf8",
      );

      const recRes = await runTestFile(recEntry, { backend: "both" });
      expect(recRes.diagnostics).toEqual([]);
      expect(recRes.results).toHaveLength(1);
      expect(recRes.results[0]!.ok, recRes.results[0]!.failure).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("5. E4009 rejects C-only features (c: import, 'use unsafe', t.ffi()) on --backend=wasm and --backend=both", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3b-e4009-"));
    try {
      writeFileSync(join(dir, "triad3b.c.d.ts"), C_DECL_DTS, "utf8");

      const cImportFile = join(dir, "uses_c.ts");
      writeFileSync(
        cImportFile,
        `import { i32, test, type Ffi } from "@kw4r3n/triad-core";
import { t3b_add } from "c:triad3b:triad3b.h";

function f(ffi: Ffi): i32 {
  "use owned";
  "use unsafe";
  return t3b_add(ffi, 1, 2);
}

test("c", (t) => {
  t.eq(f(t.ffi()), 3);
});
`,
        "utf8",
      );

      for (const backend of ["wasm", "both"] as const) {
        const res = await runTestFile(cImportFile, { backend });
        expect(res.diagnostics.some((d) => d.code === "E4009")).toBe(true);
      }

      const pureFfiFile = join(dir, "pure_tffi.ts");
      writeFileSync(
        pureFfiFile,
        `import { test } from "@kw4r3n/triad-core";

test("only t.ffi", (t) => {
  const f = t.ffi();
  t.ok(f !== undefined);
});
`,
        "utf8",
      );

      for (const backend of ["wasm", "both"] as const) {
        const res = await runTestFile(pureFfiFile, { backend });
        expect(res.diagnostics.some((d) => d.code === "E4009")).toBe(true);
      }
      // On --backend=c, pure-managed t.ffi() passes cleanly
      const cOk = await runTestFile(pureFfiFile, { backend: "c" });
      expect(cOk.diagnostics).toEqual([]);
      expect(cOk.results[0]!.ok, cOk.results[0]!.failure).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("6. standalone ASan + UBSan + LSan verification of pure C core (Resource trap-unwind, Ptr.box OOM/budget + unbox, CStruct, CHandle, cfn, call_depth)", () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3b-asan-"));
    try {
      writeFileSync(join(dir, "triad3b.c.d.ts"), C_DECL_DTS, "utf8");
      const src = join(dir, "asan_core.ts");
      writeFileSync(
        src,
        `import {
  CHandle,
  Ptr,
  Resource,
  Vec,
  cfn,
  i32,
  panic,
  usize,
  type Alloc,
  type CType,
  type Ffi,
} from "@kw4r3n/triad-core";
import {
  t3b_call_cb,
  t3b_make_point,
  t3b_obj_free,
  t3b_obj_live_count,
  t3b_obj_new,
  t3b_obj_tag,
  t3b_sum_point,
} from "c:triad3b:triad3b.h";

function cleanObj(ffi: Ffi, p: Ptr<CType<"T3bObj">>): void {
  "use owned";
  "use unsafe";
  t3b_obj_free(ffi, p);
}

function cleanObjTrap(ffi: Ffi, p: Ptr<CType<"T3bObj">>): void {
  "use owned";
  "use unsafe";
  t3b_obj_free(ffi, p);
  panic("boom");
}

function rtCb(x: i32, n: usize): i32 {
  "use rt";
  return x + i32(n);
}

export function runAll(alloc: Alloc, ffi: Ffi): i32 {
  "use owned";
  "use unsafe";
  using r1 = Resource.ownWith(t3b_obj_new(ffi, 10), ffi, cleanObj);
  const v = Vec.filled<i32>(alloc, 4, 3);
  const pv = Ptr.box<Vec<i32>>(alloc, v);
  pv.borrow().push(9);
  const v2 = pv.unbox();
  const pt = t3b_make_point(ffi, 5, 2, 1.0);
  const ch = CHandle.create(t3b_obj_new(ffi, 20));
  const tag = t3b_obj_tag(ffi, ch.get());
  t3b_obj_free(ffi, ch.get());
  const cbRes = t3b_call_cb(ffi, cfn(rtCb), 7, 8);
  return t3b_obj_tag(ffi, r1.get()) + v2.get(4) + t3b_sum_point(ffi, pt) + tag + cbRes;
}

export function runTrapUnwind(alloc: Alloc, ffi: Ffi): i32 {
  "use owned";
  "use unsafe";
  using r1 = Resource.ownWith(t3b_obj_new(ffi, 1), ffi, cleanObj);
  const v = Vec.filled<i32>(alloc, 8, 7);
  using r2 = Resource.ownWith(t3b_obj_new(ffi, 2), ffi, cleanObjTrap);
  const max: i32 = 2147483647;
  return max + t3b_obj_tag(ffi, r2.get()) + t3b_obj_tag(ffi, r1.get()) + v.get(0);
}

export function runBoxBudget(alloc: Alloc): i32 {
  "use owned";
  "use unsafe";
  const v = Vec.filled<i32>(alloc, 4, 1);
  const pv = Ptr.box<Vec<i32>>(alloc, v);
  const v2 = pv.unbox();
  return i32(v2.length);
}

export function runLiveCount(ffi: Ffi): i32 {
  "use owned";
  "use unsafe";
  return t3b_obj_live_count(ffi);
}
`,
        "utf8",
      );

      const lowered = lowerFileToIr(src);
      expect(lowered.diagnostics).toEqual([]);
      expect(lowered.ir).toBeDefined();

      const coreC = emitCCore(lowered.ir!);
      const harnessPath = join(dir, "harness.c");
      const binPath = join(dir, "harness");
      writeFileSync(
        harnessPath,
        `${coreC}
#include <assert.h>
#include <stdio.h>

int main(void) {
  TriadCtx ctx;
  triad_ctx_init(&ctx);
  triad_ctx_init_stack_limit(&ctx);

  int32_t r = triad_fn_runAll(&ctx, 0u, 0u);
  assert(ctx.trap_code == 0);
  assert(r == 10 + 9 + 8 + 20 + 15);
  assert(ctx.live_allocs == 0);
  assert(ctx.live_bytes == 0);
  assert(ctx.call_depth == 0u);

  (void)triad_fn_runTrapUnwind(&ctx, 0u, 0u);
  assert(ctx.trap_code == 1); /* T001 preserved over cleanup T006! */
  assert(ctx.live_allocs == 0);
  assert(ctx.live_bytes == 0);
  assert(ctx.call_depth == 0u);
  triad_clear_trap(&ctx);

  /* Force Ptr.box budget trap AFTER Vec allocation succeeds -> Vec must drop without leaking! */
  ctx.budget_live_limit = 20; /* allows 16B Vec<i32>(4), rejects 16B Ptr.box<Vec<i32>> */
  (void)triad_fn_runBoxBudget(&ctx, 0u);
  assert(ctx.trap_code == 6);
  assert(ctx.live_allocs == 0);
  assert(ctx.live_bytes == 0);
  assert(ctx.call_depth == 0u);
  triad_clear_trap(&ctx);
  ctx.budget_live_limit = -1;

  int32_t live = triad_fn_runLiveCount(&ctx, 0u);
  assert(ctx.trap_code == 0);
  assert(live == 0);
  triad_ctx_destroy(&ctx);
  return 0;
}
`,
        "utf8",
      );

      if (HAS_ASAN) {
        const cflags = pkgConfigCflags("triad3b");
        const ldflags = pkgConfigLibs("triad3b");
        execFileSync(
          TEST_DEFAULT_CC,
          [
            "-std=gnu11",
            "-O1",
            "-g",
            "-Wall",
            "-Wextra",
            "-Werror",
            "-fsanitize=address,undefined",
            "-fno-omit-frame-pointer",
            ...cflags,
            harnessPath,
            "-o",
            binPath,
            ...ldflags,
            "-lm",
            "-pthread",
          ],
          { stdio: "pipe" },
        );

        execFileSync(binPath, [], {
          stdio: "pipe",
          env: { ...process.env, ASAN_OPTIONS: TEST_ASAN_OPTIONS, UBSAN_OPTIONS: "print_stacktrace=1:halt_on_error=1" },
        });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
