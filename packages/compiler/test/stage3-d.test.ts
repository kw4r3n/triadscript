import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  BUNDLED_CORE_ENTRY,
  checkFile,
  clearHeaderCheckCache,
  emitNodeAddonC,
  lowerFileToIr,
  runTestFile,
} from "../src/index.ts";
import { REPO_ROOT, TEST_DEFAULT_CC, compileTestNodeAddon, writeStrictConfig } from "./helpers.ts";

const C_LIB_HEADER_CLEAN = `#ifndef TRIAD3D_H
#define TRIAD3D_H
#include <stdint.h>
#include <stddef.h>

typedef struct T3dAudioOut {
  float s0;
  float s1;
  float s2;
  float s3;
} T3dAudioOut;

void t3d_run_rt_pthread(uint64_t render_addr, uint64_t box_ptr, T3dAudioOut *out, uint32_t sample_count, uint32_t frames);
#endif
`;

const C_LIB_SRC_CLEAN = `#include "triad3d.h"
#include <pthread.h>

typedef void (*TriadRtRenderFn)(void *box, float *out, uint32_t samples, uint32_t frames);

typedef struct {
  TriadRtRenderFn fn;
  void *box;
  float *out;
  uint32_t samples;
  uint32_t frames;
} T3dThreadArg;

static void *t3d_worker(void *raw) {
  T3dThreadArg *a = (T3dThreadArg *)raw;
  a->fn(a->box, a->out, a->samples, a->frames);
  return NULL;
}

void t3d_run_rt_pthread(uint64_t render_addr, uint64_t box_ptr, T3dAudioOut *out, uint32_t sample_count, uint32_t frames) {
  T3dThreadArg arg;
  arg.fn = (TriadRtRenderFn)(uintptr_t)render_addr;
  arg.box = (void *)(uintptr_t)box_ptr;
  arg.out = &out->s0;
  arg.samples = sample_count;
  arg.frames = frames;
  pthread_t th;
  if (pthread_create(&th, NULL, t3d_worker, &arg) == 0) {
    pthread_join(th, NULL);
  }
}
`;

const C_DECL_DTS_CLEAN = `declare module "c:triad3d:triad3d.h" {
  import type { CStruct, Ffi, Ptr, f32, u32, u64 } from "@kw4r3n/triad-core";
  export type T3dAudioOut = CStruct<{
    s0: f32;
    s1: f32;
    s2: f32;
    s3: f32;
  }>;
  export function t3d_run_rt_pthread(
    ffi: Ffi,
    render_addr: u64,
    box_ptr: u64,
    out: Ptr<T3dAudioOut>,
    sample_count: u32,
    frames: u32,
  ): void;
}
`;

describe("Stage 3D: RT Audio callback primitive rtAudioKernel<S>(render)", () => {
  let libDir = "";
  let prevPkgConfigPath: string | undefined;

  beforeAll(() => {
    libDir = mkdtempSync(join(tmpdir(), "triad-3d-clib-"));
    writeFileSync(join(libDir, "triad3d.h"), C_LIB_HEADER_CLEAN, "utf8");
    writeFileSync(join(libDir, "triad3d.c"), C_LIB_SRC_CLEAN, "utf8");
    if (process.platform === "win32") {
      execFileSync(
        TEST_DEFAULT_CC,
        ["-std=gnu11", "-O2", "-c", join(libDir, "triad3d.c"), "-o", join(libDir, "triad3d.o")],
        { stdio: "pipe" },
      );
      try {
        execFileSync("llvm-ar", ["rcs", join(libDir, "libtriad3d.a"), join(libDir, "triad3d.o")], { stdio: "pipe" });
      } catch {
        execFileSync("ar", ["rcs", join(libDir, "libtriad3d.a"), join(libDir, "triad3d.o")], { stdio: "pipe" });
      }
      const pcDir = libDir.replace(/\\/g, "/");
      writeFileSync(
        join(libDir, "triad3d.pc"),
        [
          `prefix=${pcDir}`,
          "Name: triad3d",
          "Description: TriadScript Stage 3D RT audio pthread test fixture",
          "Version: 1.0.0",
          `Cflags: -I${pcDir}`,
          `Libs: -L${pcDir} -ltriad3d -pthread`,
          "",
        ].join("\n"),
        "utf8",
      );
    } else {
      execFileSync(
        TEST_DEFAULT_CC,
        ["-std=gnu11", "-O2", "-shared", "-fPIC", "-pthread", join(libDir, "triad3d.c"), "-o", join(libDir, "libtriad3d.so")],
        { stdio: "pipe" },
      );
      writeFileSync(
        join(libDir, "triad3d.pc"),
        [
          `prefix=${libDir}`,
          "Name: triad3d",
          "Description: TriadScript Stage 3D RT audio pthread test fixture",
          "Version: 1.0.0",
          `Cflags: -I${libDir}`,
          `Libs: -L${libDir} -Wl,-rpath,${libDir} -ltriad3d -pthread`,
          "",
        ].join("\n"),
        "utf8",
      );
    }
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

  test("1. rtAudioKernel Mut<OwnedStruct> (with RingRx) & by-value Copy state, Float32Array view offset, trap silence, cross-file kernel, and 0 leaks (--backend=both)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3d-diff-"));
    try {
      const dspFile = join(dir, "dsp.ts");
      writeFileSync(
        dspFile,
        `import { f32, type Mut, type Slice, type usize } from "@kw4r3n/triad-core";

export type GainCfg = { readonly gain: f32 };

export function renderGain(cfg: GainCfg, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  for (let i: usize = 0; i < frames; i += 1) {
    out.set(i, out.get(i) * cfg.gain);
  }
}
`,
        "utf8",
      );

      writeFileSync(
        join(dir, "wrong_box.mjs"),
        `export function callWrongRender(targetBox, wrongBox, out, frames) { return targetBox.render.call(wrongBox, out, frames); }
export function hasLegacyProp(obj, key) { return obj !== null && typeof obj === "object" && key in obj; }
`,
        "utf8",
      );
      writeFileSync(
        join(dir, "wrong_box.d.mts"),
        `export function callWrongRender(targetBox: unknown, wrongBox: unknown, out: Float32Array, frames: number): void;
export function hasLegacyProp(obj: unknown, key: string): boolean;
`,
        "utf8",
      );

      const fixedEntry = join(dir, "rt_audio_diff_clean.ts");
      writeFileSync(
        fixedEntry,
        `import {
  OwnedStruct,
  Ring,
  f32,
  rtAudioKernel,
  test,
  usize,
  type Alloc,
  type Mut,
  type RingRx,
  type RingTx,
  type Slice,
  type Test,
} from "@kw4r3n/triad-core";
import { renderGain, type GainCfg } from "./dsp.ts";
import { callWrongRender, hasLegacyProp } from "./wrong_box.mjs";

type SynthState = {
  level: f32;
  readonly cmdRx: RingRx<f32>;
};

type SynthInitBundle = {
  readonly tx: RingTx<f32>;
  readonly state: OwnedStruct<SynthState>;
};

function makeSynthBundle(alloc: Alloc): OwnedStruct<SynthInitBundle> {
  "use owned";
  const { tx, rx } = Ring.create<f32>(alloc, 8);
  const state = OwnedStruct.create<SynthState>({ level: f32(0.25), cmdRx: rx });
  return OwnedStruct.create<SynthInitBundle>({ tx, state });
}

function renderSynth(st: Mut<OwnedStruct<SynthState>>, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  while (true) {
    const cmd = st.cmdRx.pop();
    if (cmd === undefined) break;
    st.level = cmd;
  }
  for (let i: usize = 0; i < frames; i += 1) {
    out.set(i, st.level);
  }
}

function renderTrapping(cfg: GainCfg, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  if (frames > 0) {
    out.set(0, cfg.gain);
  }
  out.set(frames, f32(1.0));
}

export const synthKernel = rtAudioKernel(renderSynth);
export const gainKernel = rtAudioKernel(renderGain);
export const trapKernel = rtAudioKernel(renderTrapping);

test("Mut<OwnedStruct> kernel with RingRx, by-value Copy cross-file kernel, and view offset", (t: Test) => {
  const alloc = t.alloc();
  const { tx, state } = makeSynthBundle(alloc);
  using _tx = tx;
  using box = synthKernel.init(state);

  t.traps("T008", () => {
    void state.level;
  });

  t.eq(hasLegacyProp(box, "free"), false);
  t.eq(hasLegacyProp(synthKernel, "free"), false);
  t.eq(hasLegacyProp(synthKernel, "render"), false);

  const out = new Float32Array(4);
  box.render(out, usize(4));
  t.eq(Array.from(out), [0.25, 0.25, 0.25, 0.25]);

  t.eq(_tx.push(f32(0.75)), true);
  box.render(out, usize(4));
  t.eq(Array.from(out), [0.75, 0.75, 0.75, 0.75]);

  const backing = new Float32Array([9.0, 9.0, 1.0, 2.0, 3.0, 4.0, 9.0, 9.0]);
  const sub = new Float32Array(backing.buffer, 2 * 4, 4);
  using gBox = gainKernel.init({ gain: f32(0.5) });
  gBox.render(sub, usize(4));
  t.eq(Array.from(backing), [9.0, 9.0, 0.5, 1.0, 1.5, 2.0, 9.0, 9.0]);

  t.traps("T003", () => {
    callWrongRender(gBox, box, out, usize(4));
  });

  box.dispose();
  box.dispose();
  t.traps("T008", () => {
    box.render(out, usize(4));
  });

  const beforeUsing = t.allocStats().liveAllocs;
  {
    const { tx: uTx, state: uState } = makeSynthBundle(alloc);
    using _uTx = uTx;
    using uBox = synthKernel.init(uState);
    uBox.render(out, usize(4));
    t.eq(Array.from(out), [0.25, 0.25, 0.25, 0.25]);
    t.ok(t.allocStats().liveAllocs > beforeUsing);
  }
  t.eq(t.allocStats().liveAllocs, beforeUsing);
});

test("RT trap zero-fills output buffer (silence) and latches silence on subsequent renders", (t: Test) => {
  using box = trapKernel.init({ gain: f32(0.8) });
  const out = new Float32Array([0.5, 0.5, 0.5, 0.5]);
  t.traps("T002", () => {
    box.render(out, usize(4));
  });
  t.eq(Array.from(out), [0, 0, 0, 0]);

  const out2 = new Float32Array([0.9, -0.9, 0.4, -0.4]);
  box.render(out2, usize(4));
  t.eq(Array.from(out2), [0, 0, 0, 0]);
});
`,
        "utf8",
      );

      const res = await runTestFile(fixedEntry, { backend: "both" });
      expect(res.diagnostics).toEqual([]);
      expect(res.results).toHaveLength(2);
      for (const r of res.results) {
        expect(r.ok, `${r.name}: ${r.failure}`).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("2. External C POSIX pthread directly invoking renderC(boxPtr, float*, samples, frames) + trap silence + TriadTrapBus propagation (--backend=c)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3d-pthread-"));
    try {
      writeFileSync(join(dir, "triad3d.c.d.ts"), C_DECL_DTS_CLEAN, "utf8");
      const entry = join(dir, "rt_pthread.ts");
      writeFileSync(
        entry,
        `import {
  OwnedStruct,
  Ptr,
  Resource,
  Ring,
  f32,
  rtAudioKernel,
  test,
  u32,
  u64,
  usize,
  type Alloc,
  type Ffi,
  type Mut,
  type RingRx,
  type RingTx,
  type Slice,
  type Test,
} from "@kw4r3n/triad-core";
import { t3d_run_rt_pthread, type T3dAudioOut } from "c:triad3d:triad3d.h";

type OscState = {
  val: f32;
  readonly rx: RingRx<f32>;
};

type OscBundle = {
  readonly tx: RingTx<f32>;
  readonly st: OwnedStruct<OscState>;
};

function makeOscBundle(alloc: Alloc): OwnedStruct<OscBundle> {
  "use owned";
  const { tx, rx } = Ring.create<f32>(alloc, 4);
  const st = OwnedStruct.create<OscState>({ val: f32(0.125), rx });
  return OwnedStruct.create<OscBundle>({ tx, st });
}

function renderOsc(st: Mut<OwnedStruct<OscState>>, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  while (true) {
    const next = st.rx.pop();
    if (next === undefined) break;
    st.val = next;
  }
  for (let i: usize = 0; i < frames; i += 1) {
    out.set(i, st.val * f32(i + 1));
  }
}

function renderBoom(st: Mut<OwnedStruct<OscState>>, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  out.set(0, st.val);
  out.set(frames + 5, f32(1.0)); // OOB -> T002 on external C pthread!
}

function dropAudioOut(p: Ptr<T3dAudioOut>): void {
  "use owned";
  "use unsafe";
  void p.unbox();
}

function callPthreadRender(
  alloc: Alloc,
  ffi: Ffi,
  renderAddr: u64,
  boxPtr: u64,
  initFill: f32,
): { readonly s0: f32; readonly s1: f32; readonly s2: f32; readonly s3: f32 } {
  "use owned";
  "use unsafe";
  using p = Resource.own(
    Ptr.box<T3dAudioOut>(alloc, { s0: initFill, s1: initFill, s2: initFill, s3: initFill }),
    dropAudioOut,
  );
  t3d_run_rt_pthread(ffi, renderAddr, boxPtr, p.get(), u32(4), u32(4));
  const res = p.take().unbox();
  return { s0: res.s0, s1: res.s1, s2: res.s2, s3: res.s3 };
}

const oscKernel = rtAudioKernel(renderOsc);
const boomKernel = rtAudioKernel(renderBoom);

test("C pthread calls renderC directly without JS/N-API and reads RingRx", (t: Test) => {
  const alloc = t.alloc();
  const ffi = t.ffi();
  const { tx, st } = makeOscBundle(alloc);
  using _tx = tx;
  using box = oscKernel.init(st);
  t.ok(box.boxPtr !== 0n);
  t.ok(box.renderCAddr !== 0n);
  t.eq(box.renderCAddr, oscKernel.renderCAddr);

  t.eq(_tx.push(f32(0.25)), true);
  const res = callPthreadRender(alloc, ffi, u64(box.renderCAddr), u64(box.boxPtr), f32(9.0));
  t.eq(res, { s0: 0.25, s1: 0.5, s2: 0.75, s3: 1.0 });
});

test("C pthread RT trap silences buffer and propagates T002 via TriadTrapBus", (t: Test) => {
  const alloc = t.alloc();
  const ffi = t.ffi();
  const { tx, st } = makeOscBundle(alloc);
  using _tx = tx;
  using box = boomKernel.init(st);
  // First call traps on pthread, publishes T002 to TriadTrapBus, AND drains on return from callPthreadRender
  t.traps("T002", () => {
    void callPthreadRender(alloc, ffi, u64(box.renderCAddr), u64(box.boxPtr), f32(0.5));
  });
  // Second call is latched trapped -> returns all-zero silence without re-trapping!
  const silent = callPthreadRender(alloc, ffi, u64(box.renderCAddr), u64(box.boxPtr), f32(0.75));
  t.eq(silent, { s0: 0, s1: 0, s2: 0, s3: 0 });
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

  test("3. E2013 rejects invalid rtAudioKernel targets, signatures, unsafe rt, non-Send/FFI state types, and strict/rt calls", () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-3d-e2013-"));
    try {
      const file = join(dir, "bad_kernels.ts");
      writeFileSync(
        file,
        `import {
  rtAudioKernel,
  type ArenaBuf,
  type CHandle,
  type Mut,
  type OwnedStruct,
  type Ptr,
  type Ref,
  type Result,
  type Slice,
  type Vec,
  type f32,
  type i32,
  type usize,
} from "@kw4r3n/triad-core";

function managedRender(_s: f32, _o: Mut<Slice<f32>>, _f: usize): void {}

function strictRender(_s: f32, _o: Mut<Slice<f32>>, _f: usize): void {
  "use owned";
}

function unsafeRtRender(_s: f32, _o: Mut<Slice<f32>>, _f: usize): void {
  "use rt";
  "use unsafe";
}

function genericRtRender<T>(_s: T, _o: Mut<Slice<f32>>, _f: usize): void {
  "use rt";
}

function badArity(_s: f32, _o: Mut<Slice<f32>>): void {
  "use rt";
}

function badRefState(_s: Ref<Vec<f32>>, _o: Mut<Slice<f32>>, _f: usize): void {
  "use rt";
}

function badArenaBufState(_s: ArenaBuf<f32>, _o: Mut<Slice<f32>>, _f: usize): void {
  "use rt";
}

function badPtrState(_s: Ptr<f32>, _o: Mut<Slice<f32>>, _f: usize): void {
  "use rt";
  "use unsafe";
}

function badCHandleState(_s: Mut<CHandle<f32>>, _o: Mut<Slice<f32>>, _f: usize): void {
  "use rt";
}

function badOutSlice(_s: f32, _o: Mut<Slice<i32>>, _f: usize): void {
  "use rt";
}

function badFrames(_s: f32, _o: Mut<Slice<f32>>, _f: i32): void {
  "use rt";
}

function badReturn(_s: f32, _o: Mut<Slice<f32>>, _f: usize): i32 {
  "use rt";
  return 0;
}

function okRtRender(_s: f32, _o: Mut<Slice<f32>>, _f: usize): void {
  "use rt";
}

function badCallInsideStrict(): void {
  "use owned";
  const _k = rtAudioKernel(okRtRender);
  void _k;
}

export function badResultState(_s: Mut<OwnedStruct<{ v: Result<Vec<i32>, i32> }>>, _o: Mut<Slice<f32>>, _f: usize): void {
  "use rt";
}

export function checkAll(): void {
  function nestedRt(_s: f32, _o: Mut<Slice<f32>>, _f: usize): void {
    "use rt";
  }
  const _k1 = rtAudioKernel((_s: f32, _o: Mut<Slice<f32>>, _f: usize) => {});
  const _k2 = rtAudioKernel(nestedRt);
  const _k3 = rtAudioKernel(managedRender);
  const _k4 = rtAudioKernel(strictRender);
  const _k5 = rtAudioKernel(unsafeRtRender);
  const _k6 = rtAudioKernel(genericRtRender);
  const _k7 = rtAudioKernel(badRefState);
  const _k8 = rtAudioKernel(badArenaBufState);
  const _k9 = rtAudioKernel(badPtrState);
  const _k10 = rtAudioKernel(badCHandleState);
  void _k1; void _k2; void _k3; void _k4; void _k5;
  void _k6; void _k7; void _k8; void _k9; void _k10;
  // Also test bad signatures via untyped call check (without TS error)
  const _k11 = rtAudioKernel(badArity as never);
  const _k12 = rtAudioKernel(badOutSlice as never);
  const _k13 = rtAudioKernel(badFrames as never);
  const _k14 = rtAudioKernel(badReturn as never);
  void _k11; void _k12; void _k13; void _k14;
  void badCallInsideStrict;
}
`,
        "utf8",
      );

      const res = checkFile(file);
      const e2013 = res.diagnostics.filter((d) => d.code === "E2013");
      // arrow, nestedRt, managed, strict, unsafeRt, genericRt, badRefState, badArenaBufState, badPtrState, badCHandleState, badCallInsideStrict = >= 11
      expect(e2013.length).toBeGreaterThanOrEqual(11);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("4. Unified RT disposal & HostCaps.audioWorklet type surface (types: [] + exactOptionalPropertyTypes) and zero -Wunused-function in C", () => {
    const dir = mkdtempSync(join(tmpdir(), "triad-5b1a-types-"));
    try {
      const tscBin = join(REPO_ROOT, "node_modules/typescript/bin/tsc");
      const cfg = writeStrictConfig(dir, {
        paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] },
      });

      const okFile = join(dir, "ok.ts");
      writeFileSync(
        okFile,
        `import {
  Resource,
  f32,
  rtAudioKernel,
  usize,
  type HostCaps,
  type Mut,
  type RtAudioBox,
  type RtAudioKernel,
  type RtAudioWorkletHost,
  type RtAudioWorkletNodeHandle,
  type RtAudioWorkletOptions,
  type Slice,
} from "@kw4r3n/triad-core";

function renderTone(st: f32, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  for (let i: usize = 0; i < frames; i += 1) {
    out.set(i, st);
  }
}

export const toneKernel: RtAudioKernel<f32> = rtAudioKernel(renderTone);

export async function runHost(host: HostCaps, audioCtx: unknown, dest: unknown): Promise<void> {
  using box: RtAudioBox<f32> = toneKernel.init(f32(0.25));
  box.render(new Float32Array(4), usize(4));
  box.dispose();

  using _res: Resource<number> = Resource.own(1, (_v) => {});

  const worklet: RtAudioWorkletHost | undefined = host.audioWorklet;
  if (worklet !== undefined) {
    const opts: RtAudioWorkletOptions = {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: "explicit",
      channelInterpretation: "speakers",
      processorOptions: { gain: 0.5 },
    };
    const node: RtAudioWorkletNodeHandle = await worklet.createWorkletNode(audioCtx, toneKernel, f32(0.5), opts);
    node.connect(dest);
    node.port.postMessage({ ping: true });
    node.disconnect();
    worklet.closeWorkletNode?.(node);
  }
}
`,
        "utf8",
      );
      expect(() =>
        execFileSync(process.execPath, [tscBin, "-p", cfg, "--noEmit"], { stdio: "pipe" }),
      ).not.toThrow();

      // Verify legacy methods & Resource.dispose are rejected by tsc.
      const badFile = join(dir, "bad.ts");
      writeFileSync(
        badFile,
        `import { Resource, type RtAudioBox, type RtAudioKernel } from "@kw4r3n/triad-core";

export function badLegacy(k: RtAudioKernel<number>, box: RtAudioBox<number>, r: Resource<number>): void {
  box.free();
  k.render(box, new Float32Array(4), 4);
  k.free(box);
  r.dispose();
}
`,
        "utf8",
      );
      let tscErr = "";
      try {
        execFileSync(process.execPath, [tscBin, "-p", cfg, "--noEmit"], { stdio: "pipe" });
        expect.unreachable("expected tsc to reject removed RT/Resource methods");
      } catch (e) {
        tscErr = (e as { stdout?: Buffer; stderr?: Buffer }).stdout?.toString() ?? "";
      }
      expect(tscErr).toContain("Property 'free' does not exist on type 'RtAudioBox<number>'");
      expect(tscErr).toContain("Property 'render' does not exist on type 'RtAudioKernel<number>'");
      expect(tscErr).toContain("Property 'free' does not exist on type 'RtAudioKernel<number>'");
      expect(tscErr).toContain("Property 'dispose' does not exist on type 'Resource<number>'");

      // Verify C codegen compiles with zero -Wunused-function warnings.
      const lowered = lowerFileToIr(okFile);
      expect(lowered.diagnostics).toEqual([]);
      const cSrc = emitNodeAddonC(lowered.ir!);
      const cPath = join(dir, "rt_warn_check.c");
      const soPath = join(dir, "rt_warn_check.node");
      writeFileSync(cPath, cSrc, "utf8");
      const nodeInc = resolve(process.execPath, "../../include/node");
      if (existsSync(join(nodeInc, "node_api.h"))) {
        expect(() =>
          compileTestNodeAddon({
            srcPath: cPath,
            outPath: soPath,
            cacheDir: dir,
            extraCflags: ["-Wunused-function", "-Werror=unused-function"],
          }),
        ).not.toThrow();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
