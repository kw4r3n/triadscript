import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import {
  FakeAudio,
  type Audio,
  type AudioConfig,
  type AudioDevice,
  type AudioStream,
  type FakeAudioDevice,
  type FakeAudioStream,
  type NormalizedAudioConfig,
} from "@kw4r3n/triad-audio";
import { createWebAudio, type WebAudioOptions } from "@kw4r3n/triad-audio/web";
import {
  Trap,
  trap,
  type Capability,
  type OwnedStruct,
  type RtAudioBox,
  type RtAudioKernel,
  type RtAudioWorkletHost,
  type RtAudioWorkletNodeHandle,
  type RtAudioWorkletOptions,
} from "@kw4r3n/triad-core";
import { createHostAlloc, createHostJs } from "@kw4r3n/triad-core/internal";
import {
  ALLOC_STATS_SYMBOL,
  BUNDLED_CORE_ENTRY,
  RT_KERNEL_SYMBOL,
  WASM_LDFLAGS,
  checkFile as rawCheckFile,
  emitNodeAddonC,
  emitWasmBundle,
  loadWasmModule,
  lowerFileToIr,
  runTestFile,
} from "../src/index.ts";
import {
  REPO_ROOT,
  TEST_DEFAULT_CC,
  compileTestNodeAddon,
  expectTrapCode,
  resolveTestWasmTools,
  useSharedTsSession,
  writeStrictConfig,
} from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-5b-audio-");
const checkFile: typeof rawCheckFile = (file, opts) =>
  rawCheckFile(file, { session: getSession(), ...opts });

const AUDIO_PKG_DIR = join(REPO_ROOT, "packages", "audio");
const TSC_BIN = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");

function makeDummyKernel(opts?: {
  readonly fillValue?: number;
  readonly onInit?: () => void;
  readonly onDispose?: () => void;
}): RtAudioKernel<number> {
  return {
    id: "dummy_kernel",
    renderCAddr: 0n,
    init(state: number): RtAudioBox<number> {
      opts?.onInit?.();
      let alive = true;
      const val = opts?.fillValue ?? state;
      return {
        boxPtr: 0n,
        renderCAddr: 0n,
        render(out: Float32Array, frames: number): void {
          if (!alive) trap("T008", "use of freed RtAudioBox");
          for (let i = 0; i < out.length && i < frames * 2; i += 1) {
            out[i] = val + i * 0.25;
          }
        },
        dispose(): void {
          if (!alive) return;
          alive = false;
          opts?.onDispose?.();
        },
        [Symbol.dispose](): void {
          this.dispose();
        },
      };
    },
  };
}

function compileNapiAudioAddon(
  dir: string,
  name: string,
  file: string,
  compiler = TEST_DEFAULT_CC,
) {
  const { diagnostics, ir } = lowerFileToIr(file, { session: getSession() });
  expect(diagnostics).toEqual([]);
  const cSrc = emitNodeAddonC(ir!);
  const srcPath = join(dir, `${name}.c`);
  const outPath = join(dir, `${name}.node`);
  writeFileSync(srcPath, cSrc, "utf8");
  compileTestNodeAddon({ srcPath, outPath, cc: compiler });
  const mod = {
    exports: {} as {
      createInstance(opts?: { trap?: typeof trap }): Record<string, unknown>;
    },
  };
  process.dlopen(mod, outPath);
  return { addon: mod.exports, ir: ir! };
}

function compileWasmAudioAddon(dir: string, name: string, file: string) {
  const { diagnostics, ir } = lowerFileToIr(file, { session: getSession() });
  expect(diagnostics).toEqual([]);
  const bundle = emitWasmBundle(ir!);
  const srcPath = join(dir, `${name}.c`);
  const objPath = join(dir, `${name}.o`);
  const wasmPath = join(dir, `${name}.wasm`);
  writeFileSync(srcPath, bundle.code, "utf8");
  const { clang: wasmClang, wasmLd } = resolveTestWasmTools();
  execFileSync(
    wasmClang,
    [
      "--target=wasm32",
      "-std=gnu11",
      "-O2",
      "-nostdlib",
      "-ffreestanding",
      "-ffp-contract=off",
      "-fno-fast-math",
      "-fexcess-precision=standard",
      "-Wall",
      "-Wextra",
      "-Werror",
      "-c",
      srcPath,
      "-o",
      objPath,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  execFileSync(wasmLd, [...WASM_LDFLAGS, objPath, "-o", wasmPath], {
    stdio: ["ignore", "pipe", "pipe"] },
  );
  return { addon: loadWasmModule(wasmPath, bundle.schema), ir: ir! };
}

describe("Stage 5B-1c: @kw4r3n/triad-audio FakeAudio & AudioStream lifecycle", () => {
  test("FakeAudio validates config, propagates Trap, tracks lifecycle, and disposes idempotently via await using", async () => {
    const audio = new FakeAudio();
    const asCap: Capability = audio;
    const asAudio: Audio = audio;
    expect(asCap.__triadCapability).toBe(true);
    expect(asAudio.__triadAudio).toBe(true);
    expect(audio.streams).toEqual([]);

    expectTrapCode(() => audio.renderLatest(4), "T008");

    const kernel = makeDummyKernel();
    const badConfigs: AudioConfig[] = [
      { sampleRate: 0 },
      { sampleRate: -48000 },
      { sampleRate: Number.NaN },
      { sampleRate: Number.POSITIVE_INFINITY },
      { channels: 0 },
      { channels: -2 },
      { channels: 1.5 },
      { channels: Number.NaN },
      { bufferFrames: 0 },
      { bufferFrames: -16 },
      { bufferFrames: 12.5 },
    ];
    for (const cfg of badConfigs) {
      const badRes = await audio.openOutput(cfg, kernel, 0);
      expect(badRes.kind).toBe("err");
      if (badRes.kind === "err") {
        expect(badRes.error.code).toBe("EINVAL");
      }
    }
    expect(audio.streams).toHaveLength(0);

    // Invalid kernel -> EINVAL; non-Trap init error -> IoError; Trap -> propagates
    const badKernelRes = await audio.openOutput({}, null as unknown as RtAudioKernel<number>, 0);
    expect(badKernelRes.kind).toBe("err");
    if (badKernelRes.kind === "err") expect(badKernelRes.error.code).toBe("EINVAL");

    const throwingKernel: RtAudioKernel<number> = {
      id: "throw_k",
      renderCAddr: 0n,
      init(): RtAudioBox<number> {
        throw Object.assign(new Error("device busy"), { code: "EBUSY" });
      },
    };
    const errInitRes = await audio.openOutput({}, throwingKernel, 0);
    expect(errInitRes.kind).toBe("err");
    if (errInitRes.kind === "err") {
      expect(errInitRes.error).toEqual({ code: "EBUSY", message: "device busy" });
    }

    const trappingKernel: RtAudioKernel<number> = {
      id: "trap_k",
      renderCAddr: 0n,
      init(): RtAudioBox<number> {
        trap("T008", "moved state");
      },
    };
    await expect(audio.openOutput({}, trappingKernel, 0)).rejects.toThrow(Trap);

    // Defaults (48000 Hz, 1 ch) + explicit start/stop + renderFrames + await using idempotent dispose
    let disposeCount = 0;
    const trackedKernel = makeDummyKernel({
      onDispose: () => {
        disposeCount += 1;
      },
    });
    let escapedStream: FakeAudioStream | undefined;
    {
      const openRes = await audio.openOutput({}, trackedKernel, 1);
      expect(openRes.kind).toBe("ok");
      if (openRes.kind !== "ok") throw new Error(openRes.error.message);
      await using stream = openRes.value;
      escapedStream = stream;

      expect(stream.sampleRate).toBe(48000);
      expect(stream.channels).toBe(1);
      expect(stream.running).toBe(false);
      expect(stream.closed).toBe(false);
      expect(audio.streams).toEqual([stream]);

      expect(await stream.start()).toEqual({ kind: "ok", value: undefined });
      expect(stream.running).toBe(true);

      const rendered = stream.renderFrames(3);
      expect(rendered).toBeInstanceOf(Float32Array);
      expect(Array.from(rendered)).toEqual([1, 1.25, 1.5]);

      const zeroFrames = stream.renderFrames(0);
      expect(zeroFrames.length).toBe(0);

      expectTrapCode(() => stream.renderFrames(-1), "T003");
      expectTrapCode(() => stream.renderFrames(1.5), "T003");
      expectTrapCode(() => stream.renderFrames(Number.NaN), "T003");
      expectTrapCode(() => stream.renderFrames(0x1_0000_0000), "T003");

      expect(await stream.stop()).toEqual({ kind: "ok", value: undefined });
      expect(stream.running).toBe(false);

      // Explicit close before await using exit remains idempotent
      await stream.close();
      expect(stream.closed).toBe(true);
      expect(disposeCount).toBe(1);
    }

    expect(disposeCount).toBe(1);
    expect(escapedStream).toBeDefined();
    expect(escapedStream!.closed).toBe(true);
    expect(escapedStream!.running).toBe(false);
    expect((await escapedStream!.start()).kind).toBe("err");
    expect((await escapedStream!.stop()).kind).toBe("err");
    expectTrapCode(() => escapedStream!.renderFrames(4), "T008");
    expectTrapCode(() => audio.renderLatest(4), "T008");

    // Multi-channel + renderLatest selects newest stream + overflow guard
    const stereoRes = await audio.openOutput(
      { sampleRate: 44100, channels: 2, bufferFrames: 128 },
      makeDummyKernel(),
      0.5,
    );
    expect(stereoRes.kind).toBe("ok");
    if (stereoRes.kind !== "ok") throw new Error(stereoRes.error.message);
    await using stereo = stereoRes.value;
    expect(stereo.sampleRate).toBe(44100);
    expect(stereo.channels).toBe(2);
    expect(Array.from(audio.renderLatest(2))).toEqual([0.5, 0.75, 1, 1.25]);
    expectTrapCode(() => stereo.renderFrames(0x2000_0000), "T006");
  });

  test("FakeAudio.openDevice supports config resolution, stream reload, error resilience, and cascading dispose", async () => {
    const audio = new FakeAudio();
    const badCfg = await audio.openDevice({ sampleRate: 0 });
    expect(badCfg.kind).toBe("err");
    if (badCfg.kind === "err") expect(badCfg.error.code).toBe("EINVAL");

    const devRes = await audio.openDevice({ sampleRate: 44100, channels: 2, bufferFrames: 128 });
    expect(devRes.kind).toBe("ok");
    if (devRes.kind !== "ok") throw new Error(devRes.error.message);
    const device: FakeAudioDevice = devRes.value;
    expect(device.sampleRate).toBe(44100);
    expect(device.channels).toBe(2);
    expect(device.bufferFrames).toBe(128);
    expect(device.closed).toBe(false);

    let disposeCount = 0;
    const kernel = makeDummyKernel({
      onDispose: () => {
        disposeCount += 1;
      },
    });

    // Stream #1 -> duplicate openStream returns EBUSY -> close stream #1 -> device remains open for stream #2
    const s1Res = await device.openStream(kernel, 1);
    expect(s1Res.kind).toBe("ok");
    if (s1Res.kind !== "ok") throw new Error(s1Res.error.message);
    const busyRes = await device.openStream(kernel, 99);
    expect(busyRes.kind).toBe("err");
    if (busyRes.kind === "err") expect(busyRes.error.code).toBe("EBUSY");
    await s1Res.value.close();
    expect(s1Res.value.closed).toBe(true);
    expect(device.closed).toBe(false);
    expect(disposeCount).toBe(1);

    // Failed openStream (invalid / throwing / trapping kernel) leaves device open and usable
    const badKernelRes = await device.openStream(null as unknown as RtAudioKernel<number>, 0);
    expect(badKernelRes.kind).toBe("err");
    if (badKernelRes.kind === "err") expect(badKernelRes.error.code).toBe("EINVAL");

    const errRes = await device.openStream(
      {
        id: "err_k",
        renderCAddr: 0n,
        init() {
          throw Object.assign(new Error("init failed"), { code: "EBUSY" });
        },
      },
      0,
    );
    expect(errRes).toEqual({ kind: "err", error: { code: "EBUSY", message: "init failed" } });

    await expect(
      device.openStream(
        {
          id: "trap_k",
          renderCAddr: 0n,
          init() {
            trap("T008", "init trap");
          },
        },
        0,
      ),
    ).rejects.toThrow(Trap);
    expect(device.closed).toBe(false);

    // Stream #2 opens on the same device and closes when device.close() runs
    const s2Res = await device.openStream(kernel, 2);
    expect(s2Res.kind).toBe("ok");
    if (s2Res.kind !== "ok") throw new Error(s2Res.error.message);
    expect(Array.from(s2Res.value.renderFrames(1))).toEqual([2, 2.25]);

    await device.close();
    expect(device.closed).toBe(true);
    expect(s2Res.value.closed).toBe(true);
    expect(disposeCount).toBe(2);

    // openStream after device.close() returns EINVAL
    const afterClose = await device.openStream(kernel, 3);
    expect(afterClose.kind).toBe("err");
    if (afterClose.kind === "err") expect(afterClose.error.code).toBe("EINVAL");
  });

  test("FakeAudio integrates with compiled rtAudioKernel across C and Wasm with liveAllocs === 0", async () => {
    const dir = makeTempDir("triad-5b-audio-native-");
    const dspFile = join(dir, "synth_kernel.ts");
    writeFileSync(
      dspFile,
      `import {
  OwnedStruct,
  Vec,
  f32,
  i32,
  rtAudioKernel,
  usize,
  type Alloc,
  type Mut,
  type Slice,
} from "@kw4r3n/triad-core";

type SynthState = {
  readonly gains: Vec<f32>;
  step: f32;
  count: i32;
};

export function makeSynthState(alloc: Alloc, level: f32, step: f32): OwnedStruct<SynthState> {
  "use owned";
  const gains = Vec.filled<f32>(alloc, usize(2), level);
  return OwnedStruct.create<SynthState>({ gains, step, count: i32(0) });
}

function renderStereo(st: Mut<OwnedStruct<SynthState>>, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  const baseLevel = f32((st.gains.get(0) + st.gains.get(1)) * 0.5);
  for (let i: usize = 0; i < frames; i += 1) {
    const val = f32(baseLevel + f32(st.count) * st.step);
    const base = usize(i * 2);
    out.set(base, val);
    out.set(usize(base + 1), f32(-val));
    st.count = i32(st.count + 1);
  }
}

function renderOob(_st: f32, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  out.set(frames, f32(1));
}

export const synthKernel = rtAudioKernel(renderStereo);
export const trapKernel = rtAudioKernel(renderOob);
`,
      "utf8",
    );

    const compiledTargets = [
      compileNapiAudioAddon(dir, "synth_c", dspFile),
      compileWasmAudioAddon(dir, "synth_w", dspFile),
    ];

    for (const compiled of compiledTargets) {
      const inst = compiled.addon.createInstance({ trap }) as Record<string, unknown> & {
        makeSynthState: (alloc: unknown, level: number, step: number) => OwnedStruct<{
          readonly gains: unknown;
          step: number;
          count: number;
        }>;
        [RT_KERNEL_SYMBOL]: (id: string) => RtAudioKernel<unknown>;
        [ALLOC_STATS_SYMBOL]: () => { readonly liveAllocs: number; readonly liveBytes: number };
      };
      const synthKernelId = compiled.ir.rtAudioKernels!.find((k) => k.irName.includes("renderStereo"))!.id;
      const trapKernelId = compiled.ir.rtAudioKernels!.find((k) => k.irName.includes("renderOob"))!.id;
      const synthKernel = inst[RT_KERNEL_SYMBOL](synthKernelId);
      const trapKernel = inst[RT_KERNEL_SYMBOL](trapKernelId) as RtAudioKernel<number>;
      const alloc = createHostAlloc();
      const fakeAudio = new FakeAudio();

      {
        const state = inst.makeSynthState(alloc, 0.25, 0.125);
        const openRes = await fakeAudio.openOutput(
          { sampleRate: 48000, channels: 2 },
          synthKernel,
          state,
        );
        expect(openRes.kind).toBe("ok");
        if (openRes.kind !== "ok") throw new Error(openRes.error.message);
        await using stream = openRes.value;

        expectTrapCode(() => state.step, "T008");
        expect(inst[ALLOC_STATS_SYMBOL]().liveAllocs).toBeGreaterThan(0);

        expect(await stream.start()).toEqual({ kind: "ok", value: undefined });
        expect(Array.from(stream.renderFrames(2))).toEqual([0.25, -0.25, 0.375, -0.375]);
        expect(Array.from(fakeAudio.renderLatest(2))).toEqual([0.5, -0.5, 0.625, -0.625]);
        expect(await stream.stop()).toEqual({ kind: "ok", value: undefined });
      }

      expect(inst[ALLOC_STATS_SYMBOL]().liveAllocs).toBe(0);
      expect(inst[ALLOC_STATS_SYMBOL]().liveBytes).toBe(0);

      // RT trap inside renderFrames propagates and await using still frees box cleanly
      {
        const trapOpen = await fakeAudio.openOutput(
          { sampleRate: 48000, channels: 1 },
          trapKernel,
          0.5,
        );
        expect(trapOpen.kind).toBe("ok");
        if (trapOpen.kind !== "ok") throw new Error(trapOpen.error.message);
        await using trapStream = trapOpen.value;
        expectTrapCode(() => trapStream.renderFrames(2), "T002");
      }
      expect(inst[ALLOC_STATS_SYMBOL]().liveAllocs).toBe(0);
      expect(inst[ALLOC_STATS_SYMBOL]().liveBytes).toBe(0);
    }
  }, 45_000);

  test("FakeAudio runs inside TriadScript test runner across C and Wasm with t.allocStats().liveAllocs === 0", async () => {
    const dir = makeTempDir("triad-5b-audio-runner-");
    const triadScope = join(dir, "node_modules", "@kw4r3n");
    mkdirSync(triadScope, { recursive: true });
    symlinkSync(join(REPO_ROOT, "packages", "core"), join(triadScope, "triad-core"), "dir");
    symlinkSync(join(REPO_ROOT, "packages", "std"), join(triadScope, "triad-std"), "dir");
    symlinkSync(AUDIO_PKG_DIR, join(triadScope, "triad-audio"), "dir");

    writeStrictConfig(dir);
    const entry = join(dir, "audio_test.ts");
    writeFileSync(
      entry,
      `import { FakeAudio } from "@kw4r3n/triad-audio";
import {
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

type ToneState = { level: f32; readonly rx: RingRx<f32> };
type ToneBundle = { readonly tx: RingTx<f32>; readonly st: OwnedStruct<ToneState> };

function makeTone(alloc: Alloc): OwnedStruct<ToneBundle> {
  "use owned";
  const { tx, rx } = Ring.create<f32>(alloc, 4);
  const st = OwnedStruct.create<ToneState>({ level: f32(0.125), rx });
  return OwnedStruct.create<ToneBundle>({ tx, st });
}

function renderTone(st: Mut<OwnedStruct<ToneState>>, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  while (true) {
    const v = st.rx.pop();
    if (v === undefined) break;
    st.level = v;
  }
  for (let i: usize = 0; i < frames; i += 1) {
    out.set(i, st.level);
  }
}

const toneKernel = rtAudioKernel(renderTone);

test("FakeAudio + rtAudioKernel in TriadScript test runner", async (t: Test) => {
  const before = t.allocStats().liveAllocs;
  const audio = new FakeAudio();
  const alloc = t.alloc();
  {
    const { tx, st } = makeTone(alloc);
    using _tx = tx;
    const res = await audio.openOutput({ sampleRate: 48000, channels: 1 }, toneKernel, st);
    t.eq(res.kind, "ok");
    if (res.kind !== "ok") return;
    await using stream = res.value;
    t.ok(t.allocStats().liveAllocs > before);
    t.eq(Array.from(stream.renderFrames(3)), [0.125, 0.125, 0.125]);
    t.eq(_tx.push(f32(0.5)), true);
    t.eq(Array.from(audio.renderLatest(2)), [0.5, 0.5]);
  }
  t.eq(t.allocStats().liveAllocs, before);
});
`,
      "utf8",
    );

    expect(checkFile(entry).diagnostics).toEqual([]);
    const runRes = await runTestFile(entry, {
      session: getSession(),
      backend: "both",
      nativeOptions: { cacheDir: join(dir, "c-cache") },
      wasmOptions: { cacheDir: join(dir, "w-cache") },
    });
    expect(runRes.diagnostics).toEqual([]);
    expect(runRes.results).toEqual([
      { name: "FakeAudio + rtAudioKernel in TriadScript test runner", ok: true },
    ]);
  }, 45_000);
});

describe("Stage 5B-1c: @kw4r3n/triad-audio/web createWebAudio", () => {
  test("validates host.js (T003), handles missing audioWorklet (ENOTSUP), bad config (EINVAL), and missing AudioContext", async () => {
    expectTrapCode(
      () => createWebAudio(null as unknown as { readonly js: ReturnType<typeof createHostJs> }),
      "T003",
    );
    expectTrapCode(
      () =>
        createWebAudio({
          js: { __triadCapability: true, __triadJs: false } as unknown as ReturnType<
            typeof createHostJs
          >,
        }),
      "T003",
    );

    const js = createHostJs();
    const noWorkletAudio = createWebAudio({ js });
    expect(noWorkletAudio.__triadCapability).toBe(true);
    expect(noWorkletAudio.__triadAudio).toBe(true);

    const kernel = makeDummyKernel();
    const enotsup = await noWorkletAudio.openOutput({}, kernel, 0);
    expect(enotsup.kind).toBe("err");
    if (enotsup.kind === "err") expect(enotsup.error.code).toBe("ENOTSUP");

    let createCalled = false;
    const workletHost: RtAudioWorkletHost = {
      workletUrl: "https://example.test/worklet.js",
      async createWorkletNode(): Promise<RtAudioWorkletNodeHandle> {
        createCalled = true;
        throw new Error("should not run");
      },
    };
    const webAudio = createWebAudio({ js, audioWorklet: workletHost });
    const badCfg = await webAudio.openOutput({ sampleRate: -1, channels: 2 }, kernel, 0);
    expect(badCfg.kind).toBe("err");
    if (badCfg.kind === "err") expect(badCfg.error.code).toBe("EINVAL");
    expect(createCalled).toBe(false);

    const badBuf = await webAudio.openOutput({ bufferFrames: 0 }, kernel, 0);
    expect(badBuf.kind).toBe("err");
    if (badBuf.kind === "err") expect(badBuf.error.code).toBe("EINVAL");
    expect(createCalled).toBe(false);

    const badCtx = await createWebAudio(
      { js, audioWorklet: workletHost },
      { context: null },
    ).openOutput({}, kernel, 0);
    expect(badCtx.kind).toBe("err");
    if (badCtx.kind === "err") expect(badCtx.error.code).toBe("EINVAL");

    // Without global AudioContext and no opts.context -> ENOTSUP
    const g = globalThis as Record<string, unknown>;
    const origCtxDesc = Object.getOwnPropertyDescriptor(g, "AudioContext");
    delete g["AudioContext"];
    try {
      const noGlobalCtx = await webAudio.openOutput({}, kernel, 0);
      expect(noGlobalCtx.kind).toBe("err");
      if (noGlobalCtx.kind === "err") expect(noGlobalCtx.error.code).toBe("ENOTSUP");
    } finally {
      if (origCtxDesc) Object.defineProperty(g, "AudioContext", origCtxDesc);
      else delete g["AudioContext"];
    }
  });

  test("owns and closes constructed AudioContext, passes RtAudioWorkletOptions, and closes node idempotently (with and without closeWorkletNode)", async () => {
    const js = createHostJs();
    const kernel = makeDummyKernel();
    const g = globalThis as Record<string, unknown>;
    const origCtxDesc = Object.getOwnPropertyDescriptor(g, "AudioContext");

    const events: string[] = [];
    let constructedOpts: unknown;
    let capturedWorkletOpts: RtAudioWorkletOptions | undefined;

    class MockAudioContext {
      readonly sampleRate: number;
      readonly destination = { kind: "mock-dest" };
      constructor(opts?: { readonly sampleRate?: number }) {
        constructedOpts = opts;
        this.sampleRate = opts?.sampleRate ?? 48000;
        events.push("ctx:new");
      }
      async resume(): Promise<void> {
        events.push("ctx:resume");
      }
      async suspend(): Promise<void> {
        events.push("ctx:suspend");
      }
      async close(): Promise<void> {
        events.push("ctx:close");
      }
    }
    g["AudioContext"] = MockAudioContext;

    try {
      const mockNode: RtAudioWorkletNodeHandle = {
        connect(dest: unknown) {
          events.push(`node:connect:${(dest as { kind?: string }).kind ?? "none"}`);
          return dest;
        },
        disconnect() {
          events.push("node:disconnect");
        },
        port: {
          postMessage(msg: unknown) {
            events.push(`port:post:${JSON.stringify(msg)}`);
          },
          close() {
            events.push("port:close");
          },
        },
      };

      const workletWithClose: RtAudioWorkletHost = {
        workletUrl: "https://example.test/triad-worklet.js",
        async createWorkletNode(_ctx, _k, _state, opts) {
          capturedWorkletOpts = opts;
          events.push("worklet:create");
          return mockNode;
        },
        closeWorkletNode() {
          events.push("worklet:close");
        },
      };

      const audio = createWebAudio({ js, audioWorklet: workletWithClose });
      let closedStream: AudioStream | undefined;
      {
        const openRes = await audio.openOutput({ sampleRate: 44100, channels: 2 }, kernel, 0.25);
        expect(openRes.kind).toBe("ok");
        if (openRes.kind !== "ok") throw new Error(openRes.error.message);
        await using stream = openRes.value;
        closedStream = stream;

        expect(stream.sampleRate).toBe(44100);
        expect(stream.channels).toBe(2);
        expect(constructedOpts).toEqual({ sampleRate: 44100 });
        expect(capturedWorkletOpts).toEqual({
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [2],
        });

        expect(await stream.start()).toEqual({ kind: "ok", value: undefined });
        expect(await stream.stop()).toEqual({ kind: "ok", value: undefined });
        await stream.close();
      }
      // await using exit after close() must remain idempotent
      expect((await closedStream!.start()).kind).toBe("err");
      expect((await closedStream!.stop()).kind).toBe("err");
      expect(events).toEqual([
        "ctx:new",
        "worklet:create",
        "node:connect:mock-dest",
        "ctx:resume",
        "ctx:suspend",
        "node:disconnect",
        "worklet:close",
        "ctx:close",
      ]);

      // Fallback close path when closeWorkletNode is omitted + connectDestination: false
      events.length = 0;
      const workletNoClose: RtAudioWorkletHost = {
        workletUrl: "https://example.test/triad-worklet.js",
        async createWorkletNode() {
          events.push("worklet:create");
          return mockNode;
        },
      };
      const noConnAudio = createWebAudio(
        { js, audioWorklet: workletNoClose },
        { connectDestination: false },
      );
      const res2 = await noConnAudio.openOutput({}, kernel, 0);
      expect(res2.kind).toBe("ok");
      if (res2.kind !== "ok") throw new Error(res2.error.message);
      await res2.value.close();
      await res2.value.close();
      expect(events).toEqual([
        "ctx:new",
        "worklet:create",
        "node:disconnect",
        'port:post:{"__triadWorkletClose":true}',
        "port:close",
        "ctx:close",
      ]);
    } finally {
      if (origCtxDesc) Object.defineProperty(g, "AudioContext", origCtxDesc);
      else delete g["AudioContext"];
    }
  });

  test("caller-owned AudioContext and OfflineAudioContext are never closed or suspended, and OfflineAudioContext start() is a no-op", async () => {
    const js = createHostJs();
    const kernel = makeDummyKernel();
    const events: string[] = [];

    const makeMockNode = (): RtAudioWorkletNodeHandle => ({
      connect() {
        events.push("node:connect");
        return undefined;
      },
      disconnect() {
        events.push("node:disconnect");
      },
      port: {
        postMessage(msg: unknown) {
          events.push(`port:post:${JSON.stringify(msg)}`);
        },
        close() {
          events.push("port:close");
        },
      },
    });
    const workletHost: RtAudioWorkletHost = {
      workletUrl: "https://example.test/w.js",
      async createWorkletNode() {
        return makeMockNode();
      },
      closeWorkletNode() {
        events.push("worklet:close");
      },
    };

    // Caller-owned AudioContext: start resumes, stop does NOT suspend, close does NOT close context
    const externalAudioCtx = {
      sampleRate: 48000,
      destination: {},
      async resume() {
        events.push("ext:resume");
      },
      async suspend() {
        events.push("ext:suspend");
      },
      async close() {
        events.push("ext:close");
      },
    };
    const extAudio = createWebAudio({ js, audioWorklet: workletHost }, { context: externalAudioCtx });
    {
      const r = await extAudio.openOutput({}, kernel, 0);
      expect(r.kind).toBe("ok");
      if (r.kind !== "ok") throw new Error(r.error.message);
      await using stream = r.value;
      expect(await stream.start()).toEqual({ kind: "ok", value: undefined });
      expect(await stream.stop()).toEqual({ kind: "ok", value: undefined });
    }
    expect(events).toEqual(["node:connect", "ext:resume", "node:disconnect", "worklet:close"]);

    // OfflineAudioContext (both minimal without resume and browser-like with startRendering + throwing resume)
    events.length = 0;
    const offlineMinimal = {
      sampleRate: 44100,
      destination: {},
      async startRendering() {
        events.push("offline:render");
        return {};
      },
    };
    const offlineBrowserLike = {
      sampleRate: 44100,
      destination: {},
      async startRendering() {
        return {};
      },
      async resume() {
        throw new Error("cannot resume OfflineAudioContext before startRendering");
      },
      async suspend() {
        throw new Error("1 argument required");
      },
      async close() {
        events.push("offline:close");
      },
    };

    for (const offCtx of [offlineMinimal, offlineBrowserLike]) {
      events.length = 0;
      const offAudio = createWebAudio({ js, audioWorklet: workletHost }, { context: offCtx });
      const r = await offAudio.openOutput({}, kernel, 0);
      expect(r.kind).toBe("ok");
      if (r.kind !== "ok") throw new Error(r.error.message);
      await using stream = r.value;
      expect(stream.sampleRate).toBe(44100);
      expect(await stream.start()).toEqual({ kind: "ok", value: undefined });
      expect(await stream.stop()).toEqual({ kind: "ok", value: undefined });
      expect(events).toEqual(["node:connect"]);
    }
    expect(events).toEqual(["node:connect", "node:disconnect", "worklet:close"]);
  });

  test("propagates Traps and cleans up owned context and worklet node on createWorkletNode or connect failure", async () => {
    const js = createHostJs();
    const kernel = makeDummyKernel();
    const g = globalThis as Record<string, unknown>;
    const origCtxDesc = Object.getOwnPropertyDescriptor(g, "AudioContext");

    let ctxCloseCount = 0;
    let workletCloseCount = 0;
    let fallbackPostClose = 0;
    let fallbackPortClose = 0;

    class MockCtx {
      readonly destination = {};
      async resume(): Promise<void> {
        trap("T006", "resume trap");
      }
      async suspend(): Promise<void> {
        throw new Error("suspend failed");
      }
      async close(): Promise<void> {
        ctxCloseCount += 1;
      }
    }
    g["AudioContext"] = MockCtx;

    try {
      // 1. createWorkletNode rejects with Error -> owned ctx is closed, Result.err returned
      ctxCloseCount = 0;
      const errWorklet: RtAudioWorkletHost = {
        workletUrl: "https://example.test/w.js",
        async createWorkletNode() {
          throw new Error("addModule failed");
        },
      };
      const resErr = await createWebAudio({ js, audioWorklet: errWorklet }).openOutput({}, kernel, 0);
      expect(resErr.kind).toBe("err");
      if (resErr.kind === "err") expect(resErr.error.message).toBe("addModule failed");
      expect(ctxCloseCount).toBe(1);

      // 2. createWorkletNode throws Trap -> owned ctx is closed, Trap propagates!
      ctxCloseCount = 0;
      const trapWorklet: RtAudioWorkletHost = {
        workletUrl: "https://example.test/w.js",
        async createWorkletNode() {
          trap("T008", "moved state in worklet init");
        },
      };
      await expect(
        createWebAudio({ js, audioWorklet: trapWorklet }).openOutput({}, kernel, 0),
      ).rejects.toThrow(Trap);
      expect(ctxCloseCount).toBe(1);

      // 3. connect throws Error -> closes worklet node AND closes owned ctx, returns Result.err
      ctxCloseCount = 0;
      workletCloseCount = 0;
      const connectErrWorklet: RtAudioWorkletHost = {
        workletUrl: "https://example.test/w.js",
        async createWorkletNode() {
          return {
            connect() {
              throw Object.assign(new Error("invalid destination"), { name: "InvalidAccessError" });
            },
            disconnect() {},
            port: { postMessage() {}, close() {} },
          };
        },
        closeWorkletNode() {
          workletCloseCount += 1;
        },
      };
      const connErrRes = await createWebAudio({
        js,
        audioWorklet: connectErrWorklet,
      }).openOutput({}, kernel, 0);
      expect(connErrRes.kind).toBe("err");
      if (connErrRes.kind === "err") expect(connErrRes.error.code).toBe("InvalidAccessError");
      expect(workletCloseCount).toBe(1);
      expect(ctxCloseCount).toBe(1);

      // 4. connect throws Trap -> fallback closes port AND closes owned ctx, Trap propagates!
      ctxCloseCount = 0;
      fallbackPostClose = 0;
      fallbackPortClose = 0;
      const connectTrapWorklet: RtAudioWorkletHost = {
        workletUrl: "https://example.test/w.js",
        async createWorkletNode() {
          return {
            connect() {
              trap("T003", "bad dest trap");
            },
            disconnect() {},
            port: {
              postMessage(msg: unknown) {
                if ((msg as { __triadWorkletClose?: boolean })?.__triadWorkletClose) {
                  fallbackPostClose += 1;
                }
              },
              close() {
                fallbackPortClose += 1;
              },
            },
          };
        },
      };
      await expect(
        createWebAudio({ js, audioWorklet: connectTrapWorklet }).openOutput({}, kernel, 0),
      ).rejects.toThrow(Trap);
      expect(fallbackPostClose).toBe(1);
      expect(fallbackPortClose).toBe(1);
      expect(ctxCloseCount).toBe(1);

      // 5. start() Trap propagation and stop() JsError conversion
      const okWorklet: RtAudioWorkletHost = {
        workletUrl: "https://example.test/w.js",
        async createWorkletNode() {
          return {
            connect() {
              return undefined;
            },
            disconnect() {},
            port: { postMessage() {}, close() {} },
          };
        },
      };
      const streamRes = await createWebAudio({ js, audioWorklet: okWorklet }).openOutput({}, kernel, 0);
      expect(streamRes.kind).toBe("ok");
      if (streamRes.kind !== "ok") throw new Error(streamRes.error.message);
      await using stream = streamRes.value;
      await expect(stream.start()).rejects.toThrow(Trap);
      const stopRes = await stream.stop();
      expect(stopRes.kind).toBe("err");
      if (stopRes.kind === "err") expect(stopRes.error.message).toBe("suspend failed");
    } finally {
      if (origCtxDesc) Object.defineProperty(g, "AudioContext", origCtxDesc);
      else delete g["AudioContext"];
    }
  });

  test("createWebAudio().openDevice exposes negotiated sampleRate, reuses AudioContext across streams, and cascades close", async () => {
    const g = globalThis as Record<string, unknown>;
    const origCtxDesc = Object.getOwnPropertyDescriptor(g, "AudioContext");
    const js = createHostJs();
    const kernel = makeDummyKernel({ fillValue: 0.5 });

    const events: string[] = [];
    let ctxConstructCount = 0;
    let ctxCloseCount = 0;
    let resumeCount = 0;
    let suspendCount = 0;
    let shouldFailWorklet = false;
    let shouldFailConnect = false;
    const passedStates: unknown[] = [];

    class MockWebAudioContext {
      readonly sampleRate = 44100;
      readonly destination = { id: "dest" };
      constructor() {
        ctxConstructCount += 1;
        events.push(`ctx:new#${ctxConstructCount}`);
      }
      async resume() {
        resumeCount += 1;
        events.push("ctx:resume");
      }
      async suspend() {
        suspendCount += 1;
        events.push("ctx:suspend");
      }
      async close() {
        ctxCloseCount += 1;
        events.push("ctx:close");
      }
    }

    let nextNodeId = 0;
    const workletHost: RtAudioWorkletHost = {
      workletUrl: "mock-worklet.js",
      async createWorkletNode<S>(_ctx: unknown, k: RtAudioKernel<S>, initialState: S) {
        if (shouldFailWorklet) {
          throw Object.assign(new Error("worklet boom"), { code: "EIO" });
        }
        const id = ++nextNodeId;
        passedStates.push(initialState);
        events.push(`worklet:create#${id}:${String(initialState)}`);
        const box = k.init(initialState);
        return {
          connect() {
            if (shouldFailConnect) {
              throw Object.assign(new Error("connect boom"), { code: "EIO" });
            }
            events.push(`node:connect#${id}`);
          },
          disconnect() {
            events.push(`node:disconnect#${id}`);
            box.dispose();
          },
          port: {
            postMessage() {},
            close() {
              events.push(`port:close#${id}`);
            },
          },
        };
      },
    };

    try {
      Object.defineProperty(g, "AudioContext", { value: MockWebAudioContext, configurable: true, writable: true });
      const webAudio = createWebAudio({ js, audioWorklet: workletHost });

      const devRes = await webAudio.openDevice({ sampleRate: 48000, channels: 2, bufferFrames: 128 });
      expect(devRes.kind).toBe("ok");
      if (devRes.kind !== "ok") throw new Error(devRes.error.message);
      const device = devRes.value;
      expect(device.sampleRate).toBe(44100);
      expect(device.channels).toBe(2);
      expect(device.bufferFrames).toBe(128);
      expect(ctxConstructCount).toBe(1);
      expect(ctxCloseCount).toBe(0);

      // Failed openStream (worklet error / connect error) does NOT close owned AudioContext
      shouldFailWorklet = true;
      const wFail = await device.openStream(kernel, 0);
      expect(wFail.kind).toBe("err");
      expect(ctxCloseCount).toBe(0);
      shouldFailWorklet = false;

      shouldFailConnect = true;
      const cFail = await device.openStream(kernel, 0);
      expect(cFail.kind).toBe("err");
      expect(ctxCloseCount).toBe(0);
      shouldFailConnect = false;

      // Stream #1 uses negotiated sampleRate; overlapping openStream returns EBUSY; closing s1 leaves AudioContext open
      const s1Res = await device.openStream(kernel, device.sampleRate);
      expect(s1Res.kind).toBe("ok");
      if (s1Res.kind !== "ok") throw new Error(s1Res.error.message);
      const busyRes = await device.openStream(kernel, 999);
      expect(busyRes.kind).toBe("err");
      if (busyRes.kind === "err") expect(busyRes.error.code).toBe("EBUSY");
      expect(ctxConstructCount).toBe(1);
      expect(ctxCloseCount).toBe(0);
      await s1Res.value.close();
      expect(ctxCloseCount).toBe(0);

      // Stream #2 opens on the same AudioContext after s1 closes, starts/stops cleanly, and closes via device.close()
      const s2Res = await device.openStream(kernel, device.sampleRate * 2);
      expect(s2Res.kind).toBe("ok");
      if (s2Res.kind !== "ok") throw new Error(s2Res.error.message);

      expect((await s2Res.value.start()).kind).toBe("ok");
      expect(resumeCount).toBe(1);
      expect((await s2Res.value.stop()).kind).toBe("ok");
      expect(suspendCount).toBe(1);

      // Closing device closes remaining active stream (#2) and closes AudioContext once
      await device.close();
      expect(ctxConstructCount).toBe(1);
      expect(ctxCloseCount).toBe(1);
      expect(passedStates).toEqual([0, 44100, 88200]);
      expect(events).toContain("node:disconnect#2");
      expect(events).toContain("node:disconnect#3");
      expect((await device.openStream(kernel, 1)).kind).toBe("err");

      // Unused `await using device` closes owned AudioContext cleanly
      ctxCloseCount = 0;
      {
        const unusedRes = await webAudio.openDevice({ sampleRate: 48000 });
        expect(unusedRes.kind).toBe("ok");
        if (unusedRes.kind !== "ok") throw new Error(unusedRes.error.message);
        await using _unused = unusedRes.value;
        expect(ctxCloseCount).toBe(0);
      }
      expect(ctxCloseCount).toBe(1);

      // Caller-owned context is never closed by device.close()
      let extCloseCount = 0;
      const extAudio = createWebAudio(
        { js, audioWorklet: workletHost },
        {
          context: {
            sampleRate: 96000,
            destination: {},
            async close() {
              extCloseCount += 1;
            },
          },
        },
      );
      const extDevRes = await extAudio.openDevice({ sampleRate: 48000 });
      expect(extDevRes.kind).toBe("ok");
      if (extDevRes.kind !== "ok") throw new Error(extDevRes.error.message);
      expect(extDevRes.value.sampleRate).toBe(96000);
      await extDevRes.value.close();
      expect(extCloseCount).toBe(0);
    } finally {
      if (origCtxDesc) Object.defineProperty(g, "AudioContext", origCtxDesc);
      else delete g["AudioContext"];
    }
  });
});

describe("Stage 5B-1c: @kw4r3n/triad-audio types:[] + exactOptionalPropertyTypes + Triad capability invariants", () => {
  test("packages/audio/tsconfig.json passes tsc --noEmit and web.d.ts is DOM-free", () => {
    const webDts = readFileSync(join(AUDIO_PKG_DIR, "src", "web.d.ts"), "utf8");
    expect(webDts).not.toMatch(/\b(AudioContext|OfflineAudioContext|AudioWorkletNode|BaseAudioContext|Window)\b/);

    const res = spawnSync(
      process.execPath,
      [TSC_BIN, "-p", join(AUDIO_PKG_DIR, "tsconfig.json"), "--noEmit"],
      { encoding: "utf8" },
    );
    if (res.status !== 0) {
      throw new Error(`packages/audio tsc failed:\n${res.stdout}\n${res.stderr}`);
    }
    expect(res.status).toBe(0);
  });

  test("consumer projects with types:[] and exactOptionalPropertyTypes:true typecheck @kw4r3n/triad-audio and @kw4r3n/triad-audio/web cleanly under NodeNext and Bundler", () => {
    const dir = makeTempDir("triad-5b-audio-tsc-");
    const triadScope = join(dir, "node_modules", "@kw4r3n");
    mkdirSync(triadScope, { recursive: true });
    symlinkSync(join(REPO_ROOT, "packages", "core"), join(triadScope, "triad-core"), "dir");
    symlinkSync(join(REPO_ROOT, "packages", "std"), join(triadScope, "triad-std"), "dir");
    symlinkSync(AUDIO_PKG_DIR, join(triadScope, "triad-audio"), "dir");

    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "triad-5b-audio-consumer", private: true, type: "module" }, null, 2),
      "utf8",
    );

    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2024",
            lib: ["ES2024", "ESNext.Disposable"],
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noUncheckedIndexedAccess: true,
            exactOptionalPropertyTypes: true,
            allowImportingTsExtensions: true,
            verbatimModuleSyntax: true,
            noEmit: true,
            types: [],
          },
          include: ["./consumer.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );

    writeFileSync(
      join(dir, "tsconfig.bundler.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2024",
            lib: ["ES2024", "ESNext.Disposable"],
            module: "ESNext",
            moduleResolution: "Bundler",
            strict: true,
            noUncheckedIndexedAccess: true,
            exactOptionalPropertyTypes: true,
            allowImportingTsExtensions: true,
            verbatimModuleSyntax: true,
            noEmit: true,
            types: [],
            paths: {
              "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY],
              "@kw4r3n/triad-std": [join(REPO_ROOT, "packages", "std", "src", "index.ts")],
              "@kw4r3n/triad-audio": [join(AUDIO_PKG_DIR, "src", "index.ts")],
              "@kw4r3n/triad-audio/web": [join(AUDIO_PKG_DIR, "src", "web.d.ts")],
            },
          },
          include: ["./consumer.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );

    writeFileSync(
      join(dir, "consumer.ts"),
      `import {
  FakeAudio,
  type Audio,
  type AudioConfig,
  type AudioDevice,
  type AudioStream,
  type FakeAudioDevice,
  type FakeAudioStream,
  type NormalizedAudioConfig,
} from "@kw4r3n/triad-audio";
import { createWebAudio, type WebAudioOptions } from "@kw4r3n/triad-audio/web";
import {
  f32,
  rtAudioKernel,
  type Capability,
  type HostCaps,
  type Mut,
  type Result,
  type Slice,
  type usize,
} from "@kw4r3n/triad-core";
import type { IoError } from "@kw4r3n/triad-std";

function renderGain(gain: f32, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  for (let i: usize = 0; i < frames; i += 1) {
    out.set(i, gain);
  }
}

export const gainKernel = rtAudioKernel(renderGain);

export async function runWithHost(host: HostCaps, ctx?: unknown): Promise<Result<void, IoError>> {
  const opts: WebAudioOptions = ctx !== undefined ? { context: ctx, connectDestination: true } : {};
  const audio: Audio = createWebAudio(host, opts);
  const cap: Capability = audio;
  void cap;
  const cfg: AudioConfig = { sampleRate: 48000, channels: 2 };
  const normalized: NormalizedAudioConfig = { sampleRate: 48000, channels: 2 };
  void normalized;
  const devRes: Result<AudioDevice, IoError> = await audio.openDevice(cfg);
  if (devRes.kind === "err") return devRes;
  await using device = devRes.value;
  const openRes: Result<AudioStream, IoError> = await device.openStream(
    gainKernel,
    f32(device.sampleRate > 0 ? 0.5 : 0.25),
  );
  if (openRes.kind === "err") return openRes;
  await using stream = openRes.value;
  const directRes: Result<AudioStream, IoError> = await audio.openOutput(cfg, gainKernel, f32(0.5));
  if (directRes.kind === "err") return directRes;
  await directRes.value.close();
  return await stream.start();
}

export async function runFake(): Promise<Float32Array<ArrayBuffer>> {
  const fake = new FakeAudio();
  const devRes: Result<FakeAudioDevice, IoError> = await fake.openDevice({});
  if (devRes.kind === "err") return new Float32Array(0);
  await using dev = devRes.value;
  const res: Result<FakeAudioStream, IoError> = await dev.openStream(gainKernel, f32(0.25));
  if (res.kind === "err") return new Float32Array(0);
  await using stream = res.value;
  const rendered: Float32Array<ArrayBuffer> = stream.renderFrames(4);
  const latest: Float32Array<ArrayBuffer> = fake.renderLatest(2);
  void latest;
  return rendered;
}
`,
      "utf8",
    );

    for (const cfg of ["tsconfig.json", "tsconfig.bundler.json"]) {
      const res = spawnSync(process.execPath, [TSC_BIN, "-p", join(dir, cfg), "--noEmit"], {
        encoding: "utf8",
      });
      if (res.status !== 0) {
        throw new Error(`Consumer tsc (${cfg}) failed:\n${res.stdout}\n${res.stderr}`);
      }
      expect(res.status).toBe(0);
    }

    // TriadScript capability invariants (E5002 top-level, E4006 rt, E6002 contract, E5003 forge)
    const capCheckFile = join(dir, "audio_caps.ts");
    writeFileSync(
      capCheckFile,
      `import { FakeAudio, type Audio } from "@kw4r3n/triad-audio";
import { Result, requires } from "@kw4r3n/triad-core";

const TOP_AUDIO: Audio = new FakeAudio();
void TOP_AUDIO;

export async function badRt(audio: Audio): Promise<number> {
  "use rt";
  void audio;
  return 0;
}

export function badContract(audio: Audio): boolean {
  requires(audio.__triadAudio);
  return true;
}

export function badForge(): Audio {
  return {
    __triadCapability: true,
    __triadAudio: true,
    openDevice: async () => Result.err({ code: "E", message: "m" }),
    openOutput: async () => Result.err({ code: "E", message: "m" }),
  };
}
`,
      "utf8",
    );
    const codes = checkFile(capCheckFile).diagnostics.map((d) => d.code);
    expect(codes).toContain("E5002");
    expect(codes).toContain("E4006");
    expect(codes).toContain("E6002");
    expect(codes).toContain("E5003");

    // Verify closure-free AudioDevice -> openStream (plus stream reload) passes `triad check`
    // for an engine returning OwnedStruct<{ tx: RingTx, state: OwnedStruct }> without E3003/E3004/E3007.
    const twoPhaseFile = join(dir, "audio_device_flow.ts");
    writeFileSync(
      twoPhaseFile,
      `import type { Audio } from "@kw4r3n/triad-audio";
import {
  OwnedStruct,
  Ring,
  f32,
  f64,
  i32,
  rtAudioKernel,
  usize,
  type Alloc,
  type Mut,
  type RingRx,
  type RingTx,
  type Slice,
} from "@kw4r3n/triad-core";

type EngineState = { readonly sampleRate: i32; readonly rx: RingRx<i32> };
type EngineBundle = { readonly tx: RingTx<i32>; readonly state: OwnedStruct<EngineState> };

export function buildEngine(alloc: Alloc, sampleRate: f64): OwnedStruct<EngineBundle> {
  "use owned";
  const { tx, rx } = Ring.create<i32>(alloc, usize(16));
  const state = OwnedStruct.create<EngineState>({
    sampleRate: i32(sampleRate),
    rx,
  });
  return OwnedStruct.create<EngineBundle>({ tx, state });
}

function renderEngine(st: Mut<OwnedStruct<EngineState>>, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  const msg = st.rx.pop();
  void msg;
  for (let i: usize = 0; i < frames; i += 1) {
    out.set(i, f32(0));
  }
}

const engineKernel = rtAudioKernel(renderEngine);

export async function runEngine(alloc: Alloc, audio: Audio): Promise<number> {
  const devRes = await audio.openDevice({ sampleRate: 48000, channels: 2, bufferFrames: 256 });
  if (devRes.kind === "err") return 1;
  await using device = devRes.value;

  const { tx, state } = buildEngine(alloc, f64(device.sampleRate));
  using _tx = tx;
  const openRes = await device.openStream(engineKernel, state);
  if (openRes.kind === "err") {
    state.dispose();
    return 1;
  }
  await openRes.value.close();

  const { tx: nextTx, state: nextState } = buildEngine(alloc, f64(device.sampleRate));
  using _nextTx = nextTx;
  const reloadRes = await device.openStream(engineKernel, nextState);
  if (reloadRes.kind === "err") {
    nextState.dispose();
    return 1;
  }
  await using stream = reloadRes.value;
  const startRes = await stream.start();
  return startRes.kind === "ok" ? 0 : 1;
}
`,
      "utf8",
    );
    expect(checkFile(twoPhaseFile).diagnostics).toEqual([]);
  });
});
