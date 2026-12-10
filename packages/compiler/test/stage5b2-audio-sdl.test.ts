import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import type {
  Audio,
  AudioConfig,
  AudioDevice,
  AudioStream,
  NormalizedAudioConfig,
} from "@kw4r3n/triad-audio";
import { createSdlAudio, type SdlAudioOptions } from "@kw4r3n/triad-audio/sdl";
import {
  Trap,
  trap,
  type Capability,
  type OwnedStruct,
  type RtAudioBox,
  type RtAudioKernel,
} from "@kw4r3n/triad-core";
import { createHostAlloc, createHostJs } from "@kw4r3n/triad-core/internal";
import { resetSdlCacheForTest } from "@kw4r3n/triad-sdl";
import {
  ALLOC_STATS_SYMBOL,
  BUNDLED_CORE_ENTRY,
  RT_KERNEL_SYMBOL,
  WASM_LDFLAGS,
  buildBrowserLibrary,
  buildProject,
  checkFile as rawCheckFile,
  emitNodeAddonC,
  emitWasmBundle,
  loadWasmModule,
  lowerFileToIr,
} from "../src/index.ts";
import {
  REPO_ROOT,
  compileTestNodeAddon,
  expectTrapCode,
  getTestNodeIncludeDir,
  resolveTestWasmTools,
  useSharedTsSession,
  writeStrictConfig,
} from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-5b2-audio-sdl-");
const checkFile: typeof rawCheckFile = (file, opts) =>
  rawCheckFile(file, { session: getSession(), ...opts });

const AUDIO_PKG_DIR = join(REPO_ROOT, "packages", "audio");
const SDL_PKG_DIR = join(REPO_ROOT, "packages", "sdl");
const TSC_BIN = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");

let cachedHasSdl3: boolean | undefined;
function hasSdl3(): boolean {
  if (cachedHasSdl3 === undefined) {
    cachedHasSdl3 = spawnSync("pkg-config", ["--exists", "sdl3"], { stdio: "ignore" }).status === 0;
  }
  return cachedHasSdl3;
}

function getNodeIncludeDir(): string {
  return getTestNodeIncludeDir();
}

function makePrivateCache(parentDir: string, name = "sdl-cache"): string {
  const cacheDir = join(parentDir, name);
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  chmodSync(cacheDir, 0o700);
  return cacheDir;
}

function linkWorkspaceTriadPackages(projDir: string): void {
  const triadScope = join(projDir, "node_modules", "@kw4r3n");
  mkdirSync(triadScope, { recursive: true });
  for (const pkg of ["core", "std", "audio", "sdl"] as const) {
    symlinkSync(join(REPO_ROOT, "packages", pkg), join(triadScope, `triad-${pkg}`), "dir");
  }
}

function compileNapiAudioAddon(dir: string, name: string, file: string) {
  const { diagnostics, ir } = lowerFileToIr(file, { session: getSession() });
  expect(diagnostics).toEqual([]);
  const cSrc = emitNodeAddonC(ir!);
  const srcPath = join(dir, `${name}.c`);
  const outPath = join(dir, `${name}.node`);
  writeFileSync(srcPath, cSrc, "utf8");
  compileTestNodeAddon({ srcPath, outPath });
  const mod = {
    exports: {} as {
      createInstance(opts?: { trap?: typeof trap }): Record<string, unknown>;
    },
  };
  process.dlopen(mod, outPath);
  return { addon: mod.exports, addonPath: outPath, ir: ir! };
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
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { addon: loadWasmModule(wasmPath, bundle.schema), ir: ir! };
}

function makeDummyKernel(opts?: {
  readonly renderCAddr?: bigint;
  readonly boxPtr?: bigint;
  readonly boxRenderCAddr?: bigint;
  readonly onInit?: () => void;
  readonly onDispose?: () => void;
}): RtAudioKernel<number> {
  return {
    id: "dummy_kernel",
    renderCAddr: opts?.renderCAddr ?? 0n,
    init(_state: number): RtAudioBox<number> {
      opts?.onInit?.();
      let disposed = false;
      return {
        boxPtr: opts?.boxPtr ?? 0n,
        renderCAddr: opts?.boxRenderCAddr ?? 0n,
        render(): void {},
        dispose(): void {
          if (disposed) return;
          disposed = true;
          opts?.onDispose?.();
        },
        [Symbol.dispose](): void {
          this.dispose();
        },
      };
    },
  };
}

afterEach(() => {
  resetSdlCacheForTest();
});

describe("Stage 5B2-2: @kw4r3n/triad-audio/sdl validation, error paths, and Wasm ENOTSUP", () => {
  test("validates host.js (T003), config (EINVAL), kernel/box contracts, and missing SDL3 (ENOENT)", async () => {
    expectTrapCode(
      () => createSdlAudio(null as unknown as { readonly js: ReturnType<typeof createHostJs> }),
      "T003",
    );
    expectTrapCode(
      () =>
        createSdlAudio({
          js: { __triadCapability: true, __triadJs: false } as unknown as ReturnType<
            typeof createHostJs
          >,
        }),
      "T003",
    );
    expectTrapCode(
      () =>
        createSdlAudio({
          js: {
            __triadCapability: true,
            __triadJs: true,
            try: "not-a-fn",
            tryAsync: async () => ({ kind: "ok", value: undefined }),
          } as unknown as ReturnType<typeof createHostJs>,
        }),
      "T003",
    );

    const js = createHostJs();
    const audio = createSdlAudio({ js });
    const asCap: Capability = audio;
    const asAudio: Audio = audio;
    expect(asCap.__triadCapability).toBe(true);
    expect(asAudio.__triadAudio).toBe(true);

    let initCalls = 0;
    const spyKernel = makeDummyKernel({
      renderCAddr: 1n,
      onInit: () => {
        initCalls += 1;
      },
    });

    const badConfigs: AudioConfig[] = [
      null as unknown as AudioConfig,
      { sampleRate: 0 },
      { sampleRate: -48000 },
      { sampleRate: 44100.5 },
      { sampleRate: Number.NaN },
      { sampleRate: Number.POSITIVE_INFINITY },
      { sampleRate: 0x8000_0000 },
      { channels: 0 },
      { channels: -2 },
      { channels: 1.5 },
      { channels: Number.NaN },
      { channels: 33 },
      { bufferFrames: 0 },
      { bufferFrames: -16 },
      { bufferFrames: 12.5 },
      { bufferFrames: 0x8000_0000 },
    ];
    for (const cfg of badConfigs) {
      const res = await audio.openOutput(cfg, spyKernel, 0);
      expect(res.kind).toBe("err");
      if (res.kind === "err") expect(res.error.code).toBe("EINVAL");
    }
    expect(initCalls).toBe(0);

    // Invalid kernel -> EINVAL
    const badKernelRes = await audio.openOutput({}, null as unknown as RtAudioKernel<number>, 0);
    expect(badKernelRes.kind).toBe("err");
    if (badKernelRes.kind === "err") expect(badKernelRes.error.code).toBe("EINVAL");

    // Zero renderCAddr -> ENOTSUP before loadSdl / kernel.init
    const zeroAddrRes = await audio.openOutput({}, makeDummyKernel({ renderCAddr: 0n }), 0);
    expect(zeroAddrRes.kind).toBe("err");
    if (zeroAddrRes.kind === "err") expect(zeroAddrRes.error.code).toBe("ENOTSUP");

    // Missing SDL3 via TRIAD_SDL_PKG_CONFIG=/nonexistent + empty cacheDir -> lazy ENOENT (without calling kernel.init)
    const dir = makeTempDir("triad-5b2-audio-enoent-");
    const emptyCache = makePrivateCache(dir, "empty-cache");
    const prevPkgConfig = process.env.TRIAD_SDL_PKG_CONFIG;
    const prevCacheDir = process.env.TRIAD_SDL_CACHE_DIR;
    const prevAddon = process.env.TRIAD_SDL_ADDON;
    process.env.TRIAD_SDL_PKG_CONFIG = "/nonexistent/pkg-config";
    process.env.TRIAD_SDL_CACHE_DIR = emptyCache;
    delete process.env.TRIAD_SDL_ADDON;
    try {
      const missingViaEnv = createSdlAudio({ js });
      const enoentEnvRes = await missingViaEnv.openOutput({}, spyKernel, 0);
      expect(enoentEnvRes.kind).toBe("err");
      if (enoentEnvRes.kind === "err") expect(enoentEnvRes.error.code).toBe("ENOENT");
      expect(initCalls).toBe(0);
    } finally {
      if (prevPkgConfig === undefined) delete process.env.TRIAD_SDL_PKG_CONFIG;
      else process.env.TRIAD_SDL_PKG_CONFIG = prevPkgConfig;
      if (prevCacheDir === undefined) delete process.env.TRIAD_SDL_CACHE_DIR;
      else process.env.TRIAD_SDL_CACHE_DIR = prevCacheDir;
      if (prevAddon === undefined) delete process.env.TRIAD_SDL_ADDON;
      else process.env.TRIAD_SDL_ADDON = prevAddon;
    }

    // Missing SDL3 via explicit SdlAudioOptions (exactOptionalPropertyTypes-clean)
    const sdlOpts: SdlAudioOptions = { pkgConfig: "/nonexistent/pkg-config", cacheDir: emptyCache };
    const optsAudio = createSdlAudio({ js }, sdlOpts);
    const enoentOptsRes = await optsAudio.openOutput({}, spyKernel, 0);
    expect(enoentOptsRes.kind).toBe("err");
    if (enoentOptsRes.kind === "err") expect(enoentOptsRes.error.code).toBe("ENOENT");
    expect(initCalls).toBe(0);
  });

  test("compiled --backend=wasm RtAudioKernel returns ENOTSUP without leaking OwnedStruct state", async () => {
    const dir = makeTempDir("triad-5b2-audio-wasm-");
    const dspFile = join(dir, "wasm_dsp.ts");
    writeFileSync(
      dspFile,
      `import {
  OwnedStruct,
  Vec,
  f32,
  rtAudioKernel,
  usize,
  type Alloc,
  type Mut,
  type Slice,
} from "@kw4r3n/triad-core";

type ToneState = { readonly gains: Vec<f32> };

export function makeState(alloc: Alloc, g: f32): OwnedStruct<ToneState> {
  "use owned";
  return OwnedStruct.create<ToneState>({ gains: Vec.filled<f32>(alloc, usize(2), g) });
}

function renderTone(st: Mut<OwnedStruct<ToneState>>, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  const g = st.gains.get(0);
  for (let i: usize = 0; i < frames; i += 1) {
    out.set(i, g);
  }
}

export const toneKernel = rtAudioKernel(renderTone);
`,
      "utf8",
    );

    const compiled = compileWasmAudioAddon(dir, "wasm_dsp", dspFile);
    const inst = compiled.addon.createInstance({ trap }) as unknown as Record<string, unknown> & {
      makeState: (alloc: unknown, g: number) => OwnedStruct<{ readonly gains: unknown }>;
      [RT_KERNEL_SYMBOL]: (id: string) => RtAudioKernel<unknown>;
      [ALLOC_STATS_SYMBOL]: () => { readonly liveAllocs: number; readonly liveBytes: number };
    };
    const kernel = inst[RT_KERNEL_SYMBOL](compiled.ir.rtAudioKernels![0]!.id);
    expect(kernel.renderCAddr).toBe(0n);

    const alloc = createHostAlloc();
    const state = inst.makeState(alloc, 0.25);
    expect(inst[ALLOC_STATS_SYMBOL]().liveAllocs).toBeGreaterThan(0);

    const sdlAudio = createSdlAudio({ js: createHostJs() });
    const res = await sdlAudio.openOutput({ sampleRate: 48000, channels: 1 }, kernel, state);
    expect(res.kind).toBe("err");
    if (res.kind === "err") {
      expect(res.error.code).toBe("ENOTSUP");
      expect(res.error.message).toContain("C backend");
    }

    // State was not consumed on ENOTSUP, so explicit dispose frees cleanly.
    state.dispose();
    expect(inst[ALLOC_STATS_SYMBOL]().liveAllocs).toBe(0);
    expect(inst[ALLOC_STATS_SYMBOL]().liveBytes).toBe(0);
  }, 30_000);

  test("close() calls sdl.closeAudio() before box.dispose() idempotently, propagates resume/pause errors, and checks non-linux ENOTSUP", async () => {
    const dir = makeTempDir("triad-5b2-audio-order-");
    const logPath = join(dir, "addon-events.json");
    const addonPath = join(dir, "mock-sdl.cjs");
    writeFileSync(
      addonPath,
      `const fs = require("node:fs");
const events = [];
let failResume = false;
let failPause = false;
function flush() {
  fs.writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(events));
}
module.exports = {
  openAudio(sampleRate, channels, _boxObj, boxPtr, renderCAddr, bufferFrames) {
    events.push(["openAudio", sampleRate, channels, String(boxPtr), String(renderCAddr), bufferFrames ?? null]);
    flush();
    return { ok: true, value: { __triadSdlAudioHandle: true } };
  },
  resumeAudio() {
    events.push(["resumeAudio"]);
    flush();
    if (failResume) return { ok: false, error: { code: "EIO", message: "resume boom" } };
    failResume = true;
    return { ok: true, value: undefined };
  },
  pauseAudio() {
    events.push(["pauseAudio"]);
    flush();
    if (failPause) return { ok: false, error: { code: "EIO", message: "pause boom" } };
    failPause = true;
    return { ok: true, value: undefined };
  },
  closeAudio() {
    events.push(["closeAudio"]);
    flush();
  },
  openWindow() { return { ok: false, error: { code: "ENOTSUP", message: "unused" } }; },
  clear() {},
  fillRect() {},
  strokeRect() {},
  drawLine() {},
  drawText() {},
  blitRgba() {},
  present() {},
  pollEvents() { return []; },
  getClipboardText() { return { ok: false, error: { code: "ENOTSUP", message: "unused" } }; },
  setClipboardText() { return { ok: false, error: { code: "ENOTSUP", message: "unused" } }; },
  closeWindow() {},
};
`,
      "utf8",
    );

    const events: string[] = [];
    const kernel = makeDummyKernel({
      renderCAddr: 123n,
      boxPtr: 456n,
      boxRenderCAddr: 123n,
      onDispose: () => {
        const logged = JSON.parse(readFileSync(logPath, "utf8")) as unknown[][];
        expect(logged.some((e) => e[0] === "closeAudio")).toBe(true);
        events.push("box.dispose");
      },
    });
    const audio = createSdlAudio({ js: createHostJs() }, { addonPath });
    const res = await audio.openOutput({ sampleRate: 44100, channels: 2, bufferFrames: 256 }, kernel, 0);
    expect(res.kind).toBe("ok");
    if (res.kind !== "ok") throw new Error(res.error.message);
    const stream: AudioStream = res.value;
    expect(stream.sampleRate).toBe(44100);
    expect(stream.channels).toBe(2);

    expect(await stream.start()).toEqual({ kind: "ok", value: undefined });
    expect(await stream.stop()).toEqual({ kind: "ok", value: undefined });
    expect(await stream.start()).toEqual({
      kind: "err",
      error: { code: "EIO", message: "resume boom" },
    });
    expect(await stream.stop()).toEqual({
      kind: "err",
      error: { code: "EIO", message: "pause boom" },
    });

    await Promise.all([stream.close(), stream.close()]);
    await stream[Symbol.asyncDispose]();
    expect(events).toEqual(["box.dispose"]);
    const logged = JSON.parse(readFileSync(logPath, "utf8")) as unknown[][];
    expect(logged.filter((e) => e[0] === "closeAudio")).toHaveLength(1);
    expect(logged[0]).toEqual(["openAudio", 44100, 2, "456", "123", 256]);

    // Unsupported platform returns ENOTSUP from loadSdl without calling kernel.init
    const origDesc = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "freebsd", configurable: true });
    let initCalled = false;
    try {
      const platRes = await createSdlAudio({ js: createHostJs() }).openOutput(
        {},
        makeDummyKernel({
          renderCAddr: 1n,
          onInit: () => {
            initCalled = true;
          },
        }),
        0,
      );
      expect(platRes.kind).toBe("err");
      if (platRes.kind === "err") expect(platRes.error.code).toBe("ENOTSUP");
      expect(initCalled).toBe(false);
    } finally {
      if (origDesc) Object.defineProperty(process, "platform", origDesc);
    }
  });

  test("createSdlAudio().openDevice exposes config, supports stream reload, error resilience, and cascading dispose", async () => {
    const dir = makeTempDir("triad-5b2-audio-dev-");
    const prevAddon = process.env.TRIAD_SDL_ADDON;
    const prevPkgConfig = process.env.TRIAD_SDL_PKG_CONFIG;
    const prevCacheDir = process.env.TRIAD_SDL_CACHE_DIR;

    const events: unknown[] = [];
    const mockAddonPath = join(dir, "mock-sdl-dev.cjs");
    writeFileSync(
      mockAddonPath,
      `
let nextHandle = 1;
module.exports = {
  openAudio(sampleRate, channels, _boxObj, _boxPtr, _renderCAddr, bufferFrames) {
    globalThis.__sdlDevEvents.push(["openAudio", sampleRate, channels, bufferFrames]);
    return { ok: true, value: { id: nextHandle++ } };
  },
  closeAudio(h) {
    globalThis.__sdlDevEvents.push(["closeAudio", h.id]);
  },
  resumeAudio(h) {
    globalThis.__sdlDevEvents.push(["resumeAudio", h.id]);
    return { ok: true, value: undefined };
  },
  pauseAudio(h) {
    globalThis.__sdlDevEvents.push(["pauseAudio", h.id]);
    return { ok: true, value: undefined };
  },
  openWindow() { return { ok: false, error: { code: "ENOTSUP", message: "unused" } }; },
  clear() {},
  fillRect() {},
  strokeRect() {},
  drawLine() {},
  drawText() {},
  blitRgba() {},
  present() {},
  pollEvents() { return []; },
  getClipboardText() { return { ok: false, error: { code: "ENOTSUP", message: "unused" } }; },
  setClipboardText() { return { ok: false, error: { code: "ENOTSUP", message: "unused" } }; },
  closeWindow() {},
};
`,
      "utf8",
    );
    (globalThis as Record<string, unknown>).__sdlDevEvents = events;

    const kernel: RtAudioKernel<number> = {
      id: "sdl_dev_k",
      renderCAddr: 0x1000n,
      init(state: number): RtAudioBox<number> {
        events.push(`kernel.init:${state}`);
        return {
          boxPtr: 0x2000n,
          renderCAddr: 0x1000n,
          render() {},
          dispose() {
            events.push("box.dispose");
          },
          [Symbol.dispose]() {
            this.dispose();
          },
        };
      },
    };

    try {
      process.env.TRIAD_SDL_ADDON = mockAddonPath;
      resetSdlCacheForTest();
      const audio = createSdlAudio({ js: createHostJs() });

      // Invalid config fails cleanly
      const badCfg = await audio.openDevice({ sampleRate: 0 });
      expect(badCfg.kind).toBe("err");
      if (badCfg.kind === "err") expect(badCfg.error.code).toBe("EINVAL");

      // Valid openDevice exposes normalized config before kernel.init
      const devRes = await audio.openDevice({ sampleRate: 44100, channels: 2, bufferFrames: 256 });
      expect(devRes.kind).toBe("ok");
      if (devRes.kind !== "ok") throw new Error(devRes.error.message);
      const device = devRes.value;
      expect(device.sampleRate).toBe(44100);
      expect(device.channels).toBe(2);
      expect(device.bufferFrames).toBe(256);
      expect(events).toEqual([]);

      // Invalid kernel fails without closing device
      const badKernel = await device.openStream(makeDummyKernel({ renderCAddr: 0n }), 0);
      expect(badKernel.kind).toBe("err");
      if (badKernel.kind === "err") expect(badKernel.error.code).toBe("ENOTSUP");

      // Stream #1 opens, overlapping openStream returns EBUSY, and closing s1 leaves device usable for stream #2
      const s1Res = await device.openStream(kernel, device.sampleRate);
      expect(s1Res.kind).toBe("ok");
      if (s1Res.kind !== "ok") throw new Error(s1Res.error.message);
      const busyRes = await device.openStream(kernel, 999);
      expect(busyRes.kind).toBe("err");
      if (busyRes.kind === "err") expect(busyRes.error.code).toBe("EBUSY");
      await s1Res.value.close();

      // Stream #2 opens on the same device and closes via cascading device.close()
      const s2Res = await device.openStream(kernel, device.sampleRate * 2);
      expect(s2Res.kind).toBe("ok");
      if (s2Res.kind !== "ok") throw new Error(s2Res.error.message);

      await device.close();
      expect(events).toEqual([
        "kernel.init:44100",
        ["openAudio", 44100, 2, 256],
        ["closeAudio", 1],
        "box.dispose",
        "kernel.init:88200",
        ["openAudio", 44100, 2, 256],
        ["closeAudio", 2],
        "box.dispose",
      ]);

      // openStream after device.close() returns EINVAL
      const afterClose = await device.openStream(kernel, 1);
      expect(afterClose.kind).toBe("err");
      if (afterClose.kind === "err") expect(afterClose.error.code).toBe("EINVAL");

      // loadSdl failure propagates from openDevice
      delete process.env.TRIAD_SDL_ADDON;
      process.env.TRIAD_SDL_PKG_CONFIG = "/nonexistent/pkg-config";
      process.env.TRIAD_SDL_CACHE_DIR = makePrivateCache(dir, "empty-dev-cache");
      resetSdlCacheForTest();
      const missingAudio = createSdlAudio({ js: createHostJs() });
      const missingRes = await missingAudio.openDevice({});
      expect(missingRes.kind).toBe("err");
      if (missingRes.kind === "err") expect(missingRes.error.code).toBe("ENOENT");
    } finally {
      delete (globalThis as Record<string, unknown>).__sdlDevEvents;
      if (prevAddon === undefined) delete process.env.TRIAD_SDL_ADDON;
      else process.env.TRIAD_SDL_ADDON = prevAddon;
      if (prevPkgConfig === undefined) delete process.env.TRIAD_SDL_PKG_CONFIG;
      else process.env.TRIAD_SDL_PKG_CONFIG = prevPkgConfig;
      if (prevCacheDir === undefined) delete process.env.TRIAD_SDL_CACHE_DIR;
      else process.env.TRIAD_SDL_CACHE_DIR = prevCacheDir;
      resetSdlCacheForTest();
    }
  });
});

describe.skipIf(!hasSdl3())("Stage 5B2-2: real SDL3 audio output, GC/UAF safety, and cleanup", () => {
  test("kernel.init error conversion, Trap propagation, zero boxPtr/renderCAddr cleanup, and openAudio error dispose", async () => {
    const dir = makeTempDir("triad-5b2-audio-init-");
    const dspFile = join(dir, "init_dsp.ts");
    writeFileSync(
      dspFile,
      `import { OwnedStruct, Vec, f32, rtAudioKernel, usize, type Alloc, type Mut, type Slice } from "@kw4r3n/triad-core";
type S = { readonly v: Vec<f32> };
export function makeS(alloc: Alloc): OwnedStruct<S> {
  "use owned";
  return OwnedStruct.create<S>({ v: Vec.filled<f32>(alloc, usize(2), f32(0.5)) });
}
function r(st: Mut<OwnedStruct<S>>, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  const g = st.v.get(0);
  for (let i: usize = 0; i < frames; i += 1) out.set(i, g);
}
export const k = rtAudioKernel(r);
`,
      "utf8",
    );
    const compiled = compileNapiAudioAddon(dir, "init_dsp", dspFile);
    const inst = compiled.addon.createInstance({ trap }) as Record<string, unknown> & {
      makeS: (alloc: unknown) => OwnedStruct<{ readonly v: unknown }>;
      [RT_KERNEL_SYMBOL]: (id: string) => RtAudioKernel<unknown>;
      [ALLOC_STATS_SYMBOL]: () => { readonly liveAllocs: number; readonly liveBytes: number };
    };
    const realKernel = inst[RT_KERNEL_SYMBOL](compiled.ir.rtAudioKernels![0]!.id);
    const cacheDir = makePrivateCache(dir, "sdl-cache");
    const audio = createSdlAudio({ js: createHostJs() }, { cacheDir });

    const throwingKernel: RtAudioKernel<number> = {
      id: "throw_k",
      renderCAddr: 1n,
      init(): RtAudioBox<number> {
        throw Object.assign(new Error("device init failed"), { code: "EBUSY" });
      },
    };
    const errRes = await audio.openOutput({}, throwingKernel, 0);
    expect(errRes.kind).toBe("err");
    if (errRes.kind === "err") expect(errRes.error).toEqual({ code: "EBUSY", message: "device init failed" });

    const trappingKernel: RtAudioKernel<number> = {
      id: "trap_k",
      renderCAddr: 1n,
      init(): RtAudioBox<number> {
        trap("T008", "moved state in init");
      },
    };
    await expect(audio.openOutput({}, trappingKernel, 0)).rejects.toThrow(Trap);

    let disposedZeroBox = 0;
    const zeroBoxKernel = makeDummyKernel({
      renderCAddr: 1n,
      boxPtr: 0n,
      boxRenderCAddr: 1n,
      onDispose: () => {
        disposedZeroBox += 1;
      },
    });
    const zeroBoxRes = await audio.openOutput({}, zeroBoxKernel, 0);
    expect(zeroBoxRes.kind).toBe("err");
    if (zeroBoxRes.kind === "err") expect(zeroBoxRes.error.code).toBe("ENOTSUP");
    expect(disposedZeroBox).toBe(1);

    // If SDL openAudio fails (e.g. invalid SDL_AUDIO_DRIVER), box.dispose() runs and OwnedStruct does not leak.
    const prevDriver = process.env.SDL_AUDIO_DRIVER;
    process.env.SDL_AUDIO_DRIVER = "nonexistent_triad_audio_driver";
    try {
      const alloc = createHostAlloc();
      const s = inst.makeS(alloc);
      expect(inst[ALLOC_STATS_SYMBOL]().liveAllocs).toBeGreaterThan(0);
      const openErr = await audio.openOutput({ sampleRate: 48000, channels: 1 }, realKernel, s);
      expect(openErr.kind).toBe("err");
      if (openErr.kind === "err") expect(openErr.error.code).toBe("EIO");
      expect(inst[ALLOC_STATS_SYMBOL]().liveAllocs).toBe(0);
      expect(inst[ALLOC_STATS_SYMBOL]().liveBytes).toBe(0);
    } finally {
      if (prevDriver === undefined) delete process.env.SDL_AUDIO_DRIVER;
      else process.env.SDL_AUDIO_DRIVER = prevDriver;
    }
  }, 30_000);

  test("built --target=node --backend=c --mode=app renders real rtAudioKernel PCM via SDL_AUDIO_DRIVER=disk", async () => {
    const dir = makeTempDir("triad-5b2-audio-app-");
    const outDir = join(dir, "dist");
    const cacheDir = makePrivateCache(dir, "sdl-cache");
    const nativeCache = makePrivateCache(dir, "native-cache");
    const diskOut = join(dir, "disk-output.raw");

    writeStrictConfig(dir);
    linkWorkspaceTriadPackages(dir);
    const entry = join(dir, "audio_app.ts");
    writeFileSync(
      entry,
      `import { createSdlAudio } from "@kw4r3n/triad-audio/sdl";
import {
  OwnedStruct,
  Ring,
  Vec,
  f32,
  rtAudioKernel,
  usize,
  type Alloc,
  type HostCaps,
  type Mut,
  type RingRx,
  type RingTx,
  type Slice,
} from "@kw4r3n/triad-core";
import { createNodeStd } from "@kw4r3n/triad-std/node";

type SynthState = {
  level: f32;
  readonly coeffs: Vec<f32>;
  readonly rx: RingRx<f32>;
};

type SynthBundle = {
  readonly tx: RingTx<f32>;
  readonly st: OwnedStruct<SynthState>;
};

function makeSynth(alloc: Alloc): OwnedStruct<SynthBundle> {
  "use owned";
  const { tx, rx } = Ring.create<f32>(alloc, 8);
  const coeffs = Vec.filled<f32>(alloc, usize(2), f32(0.25));
  const st = OwnedStruct.create<SynthState>({ level: f32(0.25), coeffs, rx });
  return OwnedStruct.create<SynthBundle>({ tx, st });
}

function renderStereo(st: Mut<OwnedStruct<SynthState>>, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  while (true) {
    const next = st.rx.pop();
    if (next === undefined) break;
    st.level = next;
  }
  const amp = f32(st.level + (st.coeffs.get(0) - st.coeffs.get(1)));
  for (let i: usize = 0; i < frames; i += 1) {
    const base = usize(i * 2);
    out.set(base, amp);
    out.set(usize(base + 1), f32(-amp));
  }
}

const synthKernel = rtAudioKernel(renderStereo);

export async function main(host: HostCaps): Promise<number> {
  const std = createNodeStd(host);
  const outPath = std.proc.env("TRIAD_AUDIO_DISK_PATH");
  if (outPath === undefined) {
    std.log.error("missing TRIAD_AUDIO_DISK_PATH");
    return 2;
  }
  const audio = createSdlAudio(host);
  const { tx, st } = makeSynth(host.alloc);
  using _tx = tx;

  const openRes = await audio.openOutput({ sampleRate: 48000, channels: 2, bufferFrames: 128 }, synthKernel, st);
  if (openRes.kind === "err") {
    std.log.error(openRes.error.message);
    return 1;
  }
  await using stream = openRes.value;
  if (stream.sampleRate !== 48000 || stream.channels !== 2) {
    std.log.error("unexpected stream geometry");
    return 1;
  }
  const startRes = await stream.start();
  if (startRes.kind === "err") {
    std.log.error(startRes.error.message);
    return 1;
  }

  if (std.proc.env("TRIAD_AUDIO_DISK_WAIT_CLOSE") === "1") {
    // Win32 SDL3 disk driver holds the file exclusively until close; the test verifies PCM after exit.
    await std.clock.sleep(150);
    if (!_tx.push(f32(0.5))) {
      std.log.error("ring push failed");
      return 1;
    }
    await std.clock.sleep(150);
  } else {
    let sawInitialChunk = false;
    for (let i = 0; i < 400; i += 1) {
      const rawRes = std.fs.readBytes(outPath);
      if (rawRes.kind === "ok" && rawRes.value.byteLength >= 8) {
        const bytes = rawRes.value;
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const limit = bytes.byteLength - (bytes.byteLength % 8);
        for (let off = 0; off < limit; off += 8) {
          const l = view.getFloat32(off, true);
          if (Math.abs(l - 0.25) < 1e-4) {
            sawInitialChunk = true;
            break;
          }
        }
        if (sawInitialChunk) {
          break;
        }
      }
      await std.clock.sleep(10);
    }
    if (!sawInitialChunk) {
      std.log.error("disk output did not reflect initial amplitude (0.25)");
      return 1;
    }

    if (!_tx.push(f32(0.5))) {
      std.log.error("ring push failed");
      return 1;
    }

    let sawUpdatedChunk = false;
    for (let i = 0; i < 400; i += 1) {
      const rawRes = std.fs.readBytes(outPath);
      if (rawRes.kind === "ok" && rawRes.value.byteLength >= 8) {
        const bytes = rawRes.value;
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const limit = bytes.byteLength - (bytes.byteLength % 8);
        for (let off = 0; off < limit; off += 8) {
          const l = view.getFloat32(off, true);
          if (Math.abs(l - 0.5) < 1e-4) {
            sawUpdatedChunk = true;
            break;
          }
        }
        if (sawUpdatedChunk) {
          break;
        }
      }
      await std.clock.sleep(10);
    }
    if (!sawUpdatedChunk) {
      std.log.error("disk output did not reflect ring update (0.5)");
      return 1;
    }
  }

  const stopRes = await stream.stop();
  if (stopRes.kind === "err") {
    std.log.error(stopRes.error.message);
    return 1;
  }
  await stream.close();
  await stream.close();
  return 0;
}
`,
      "utf8",
    );

    const buildRes = await buildProject({
      entryFile: entry,
      outDir,
      target: "node",
      backend: "c",
      mode: "app",
      session: getSession(),
      nativeOptions: { cacheDir: nativeCache },
    });
    expect(buildRes.diagnostics).toEqual([]);
    const appPath = join(outDir, "app.js");
    expect(existsSync(appPath)).toBe(true);

    const runRes = spawnSync(process.execPath, [appPath], {
      encoding: "utf8",
      env: {
        ...process.env,
        SDL_AUDIO_DRIVER: "disk",
        SDL_AUDIO_DISK_OUTPUT_FILE: diskOut,
        SDL_AUDIO_DISK_TIMESCALE: "0.05",
        TRIAD_AUDIO_DISK_PATH: diskOut,
        TRIAD_AUDIO_DISK_WAIT_CLOSE: process.platform === "win32" ? "1" : "0",
        TRIAD_SDL_CACHE_DIR: cacheDir,
      },
    });
    if (runRes.status !== 0) {
      throw new Error(`app exited ${runRes.status}:\nstdout=${runRes.stdout}\nstderr=${runRes.stderr}`);
    }

    const raw = readFileSync(diskOut);
    expect(raw.length).toBeGreaterThan(1024);
    expect(raw.length % 8).toBe(0);
    const samples = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
    const frameCount = samples.length / 2;
    let sawFirstAmp = false;
    let sawSecondAmp = false;
    for (let i = 0; i < frameCount; i += 1) {
      const l = samples[i * 2]!;
      const r = samples[i * 2 + 1]!;
      expect(Number.isFinite(l)).toBe(true);
      expect(Number.isFinite(r)).toBe(true);
      expect(Math.abs(l + r)).toBeLessThan(1e-6);
      if (Math.abs(l - 0.25) < 1e-5) sawFirstAmp = true;
      if (Math.abs(l - 0.5) < 1e-5) sawSecondAmp = true;
    }
    expect(sawFirstAmp).toBe(true);
    expect(sawSecondAmp).toBe(true);
  }, 45_000);

  test("await using, double close() idempotency, rapid start/stop/close stress, --expose-gc, and zero liveAllocs leak", async () => {
    const dir = makeTempDir("triad-5b2-audio-gc-");
    const dspFile = join(dir, "gc_dsp.ts");
    writeFileSync(
      dspFile,
      `import { OwnedStruct, Vec, f32, rtAudioKernel, usize, type Alloc, type Mut, type Slice } from "@kw4r3n/triad-core";

type GainState = { readonly gains: Vec<f32> };

export function makeGainState(alloc: Alloc, amp: f32): OwnedStruct<GainState> {
  "use owned";
  return OwnedStruct.create<GainState>({ gains: Vec.filled<f32>(alloc, usize(4), amp) });
}

function renderGain(st: Mut<OwnedStruct<GainState>>, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  const amp = st.gains.get(0);
  for (let i: usize = 0; i < frames; i += 1) {
    out.set(i, amp);
  }
}

export const gainKernel = rtAudioKernel(renderGain);
`,
      "utf8",
    );

    const { addonPath, ir } = compileNapiAudioAddon(dir, "gc_dsp", dspFile);
    const kernelId = ir.rtAudioKernels![0]!.id;
    const cacheDir = makePrivateCache(dir, "sdl-cache");
    const diskOut = join(dir, "gc-disk.raw");

    const script = `
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { createSdlAudio } from "@kw4r3n/triad-audio/sdl";
import { trap } from "@kw4r3n/triad-core";
import { createHostAlloc, createHostJs } from "@kw4r3n/triad-core/internal";
import { ALLOC_STATS_SYMBOL, RT_KERNEL_SYMBOL } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "packages", "compiler", "src", "index.ts")).href)};

const req = createRequire(import.meta.url);
const addon = req(${JSON.stringify(addonPath)});
const inst = addon.createInstance({ trap });
const kernel = inst[RT_KERNEL_SYMBOL](${JSON.stringify(kernelId)});
const alloc = createHostAlloc();
const audio = createSdlAudio({ js: createHostJs() }, { cacheDir: ${JSON.stringify(cacheDir)} });
const diskOut = ${JSON.stringify(diskOut)};

// 1. await using + explicit double close() + post-close start/stop EINVAL + GC while active
let closedStream;
{
  const st = inst.makeGainState(alloc, 0.375);
  const openRes = await audio.openOutput({ sampleRate: 48000, channels: 1, bufferFrames: 128 }, kernel, st);
  assert.equal(openRes.kind, "ok");
  await using stream = openRes.value;
  closedStream = stream;
  assert.ok(inst[ALLOC_STATS_SYMBOL]().liveAllocs > 0);
  assert.equal((await stream.start()).kind, "ok");

  // Force GC while SDL thread renders and stream holds strong reference to box
  global.gc();
  for (let i = 0; i < 200; i += 1) {
    try {
      if (statSync(diskOut).size >= 512) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 10));
  }
  global.gc();

  assert.equal((await stream.stop()).kind, "ok");
  await Promise.all([stream.close(), stream.close()]);
}
assert.equal(inst[ALLOC_STATS_SYMBOL]().liveAllocs, 0);
assert.equal(inst[ALLOC_STATS_SYMBOL]().liveBytes, 0);

const firstRaw = readFileSync(diskOut);
assert.ok(firstRaw.length >= 512);
const firstSamples = new Float32Array(firstRaw.buffer, firstRaw.byteOffset, firstRaw.byteLength / 4);
assert.ok(firstSamples.some((s) => Math.abs(s - 0.375) < 1e-5));

const postStart = await closedStream.start();
assert.equal(postStart.kind, "err");
assert.equal(postStart.error.code, "EINVAL");
const postStop = await closedStream.stop();
assert.equal(postStop.kind, "err");
assert.equal(postStop.error.code, "EINVAL");

// 2. Rapid start/stop/close stress loop with OwnedStruct state and GC
for (let i = 0; i < 16; i += 1) {
  const st = inst.makeGainState(alloc, 0.125);
  const res = await audio.openOutput({ sampleRate: 48000, channels: 1, bufferFrames: 64 }, kernel, st);
  assert.equal(res.kind, "ok");
  await using s = res.value;
  assert.equal((await s.start()).kind, "ok");
  assert.equal((await s.stop()).kind, "ok");
  assert.equal((await s.start()).kind, "ok");
  await s.close();
  if (i % 4 === 0) global.gc();
}
global.gc();
assert.equal(inst[ALLOC_STATS_SYMBOL]().liveAllocs, 0);
assert.equal(inst[ALLOC_STATS_SYMBOL]().liveBytes, 0);
console.log("audio-sdl-gc-stress-ok");
`;

    linkWorkspaceTriadPackages(dir);
    const runnerPath = join(dir, "gc_runner.mjs");
    writeFileSync(runnerPath, script, "utf8");

    const child = spawnSync(process.execPath, ["--expose-gc", runnerPath], {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        SDL_AUDIO_DRIVER: "disk",
        SDL_AUDIO_DISK_OUTPUT_FILE: diskOut,
        SDL_AUDIO_DISK_TIMESCALE: "0.05",
      },
    });
    if (child.status !== 0) {
      throw new Error(`GC child exited ${child.status}:\nstdout=${child.stdout}\nstderr=${child.stderr}`);
    }
    expect(child.stdout.trim()).toBe("audio-sdl-gc-stress-ok");
    expect(existsSync(diskOut)).toBe(true);
  }, 45_000);
});

describe("Stage 5B2-2: Browser E4009 rejection, types:[] + exactOptionalPropertyTypes, and capability invariants", () => {
  test("buildBrowserLibrary rejects @kw4r3n/triad-audio/sdl with E4009", async () => {
    const dir = makeTempDir("triad-5b2-audio-browser-");
    const outDir = join(dir, "dist");
    writeStrictConfig(dir);
    linkWorkspaceTriadPackages(dir);
    const entry = join(dir, "bad_browser.ts");
    writeFileSync(
      entry,
      `import { createSdlAudio } from "@kw4r3n/triad-audio/sdl";
import type { HostCaps } from "@kw4r3n/triad-core";

export function init(host: HostCaps): unknown {
  return createSdlAudio(host);
}
`,
      "utf8",
    );

    const res = await buildBrowserLibrary({
      entryFile: entry,
      outDir,
      target: "browser",
      mode: "lib",
      session: getSession(),
    });
    expect(res.outputs).toEqual([]);
    expect(res.diagnostics.some((d) => d.code === "E4009")).toBe(true);
  });

  test("packages/audio/tsconfig.json passes tsc --noEmit, sdl.d.ts is Node/DOM-free, and sdl.ts works under Node 24 type-stripping", () => {
    const dts = readFileSync(join(AUDIO_PKG_DIR, "src", "sdl.d.ts"), "utf8");
    expect(dts).not.toMatch(/node:/);
    expect(dts).not.toMatch(
      /\b(Window|Document|AudioContext|OfflineAudioContext|AudioWorkletNode|BaseAudioContext|HTMLElement|NodeJS|Buffer)\b/,
    );

    const tsSrc = readFileSync(join(AUDIO_PKG_DIR, "src", "sdl.ts"), "utf8");
    expect(tsSrc).not.toMatch(/node:/);
    expect(tsSrc).not.toMatch(/^\s*(?:export\s+)?enum\s+/m);
    expect(tsSrc).not.toMatch(/^\s*(?:export\s+)?namespace\s+/m);
    expect(tsSrc).not.toMatch(/\bconstructor\s*\([^)]*\b(?:public|private|protected|readonly)\b/);

    const tscRes = spawnSync(
      process.execPath,
      [TSC_BIN, "-p", join(AUDIO_PKG_DIR, "tsconfig.json"), "--noEmit"],
      { encoding: "utf8" },
    );
    if (tscRes.status !== 0) {
      throw new Error(`packages/audio tsc failed:\n${tscRes.stdout}\n${tscRes.stderr}`);
    }
    expect(tscRes.status).toBe(0);

    const nodeRes = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { createSdlAudio } from ${JSON.stringify(pathToFileURL(join(AUDIO_PKG_DIR, "src", "sdl.ts")).href)};
console.log(typeof createSdlAudio);`,
      ],
      { encoding: "utf8" },
    );
    expect(nodeRes.status).toBe(0);
    expect(nodeRes.stdout.trim()).toBe("function");
  });

  test("external consumer with types:[] and exactOptionalPropertyTypes:true typechecks @kw4r3n/triad-audio/sdl under NodeNext and Bundler, plus Triad capability invariants", () => {
    const dir = makeTempDir("triad-5b2-audio-consumer-");
    const triadScope = join(dir, "node_modules", "@kw4r3n");
    mkdirSync(triadScope, { recursive: true });
    symlinkSync(join(REPO_ROOT, "packages", "core"), join(triadScope, "triad-core"), "dir");
    symlinkSync(join(REPO_ROOT, "packages", "std"), join(triadScope, "triad-std"), "dir");
    symlinkSync(AUDIO_PKG_DIR, join(triadScope, "triad-audio"), "dir");
    symlinkSync(SDL_PKG_DIR, join(triadScope, "triad-sdl"), "dir");

    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({ name: "triad-5b2-audio-sdl-consumer", private: true, type: "module" }, null, 2),
      "utf8",
    );

    const commonOpts = {
      target: "ES2024",
      lib: ["ES2024", "ESNext.Disposable"],
      strict: true,
      noUncheckedIndexedAccess: true,
      exactOptionalPropertyTypes: true,
      allowImportingTsExtensions: true,
      verbatimModuleSyntax: true,
      noEmit: true,
      types: [],
    };

    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            ...commonOpts,
            module: "NodeNext",
            moduleResolution: "NodeNext",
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
            ...commonOpts,
            module: "ESNext",
            moduleResolution: "Bundler",
            paths: {
              "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY],
              "@kw4r3n/triad-std": [join(REPO_ROOT, "packages", "std", "src", "index.ts")],
              "@kw4r3n/triad-audio": [join(AUDIO_PKG_DIR, "src", "index.ts")],
              "@kw4r3n/triad-audio/sdl": [join(AUDIO_PKG_DIR, "src", "sdl.d.ts")],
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
      `import type {
  Audio,
  AudioConfig,
  AudioDevice,
  AudioStream,
  NormalizedAudioConfig,
} from "@kw4r3n/triad-audio";
import { createSdlAudio, type SdlAudioOptions } from "@kw4r3n/triad-audio/sdl";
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

export async function runWithHost(host: HostCaps, cacheDir?: string): Promise<Result<void, IoError>> {
  const opts: SdlAudioOptions = cacheDir !== undefined ? { cacheDir } : {};
  const audio: Audio = createSdlAudio(host, opts);
  const cap: Capability = audio;
  void cap;
  const cfg: AudioConfig = { sampleRate: 48000, channels: 2, bufferFrames: 128 };
  const normalized: NormalizedAudioConfig = { sampleRate: 48000, channels: 2, bufferFrames: 128 };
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

    // Check TriadScript valid usage + capability invariants (E5002, E4006, E5003)
    const okFile = join(dir, "audio_ok.ts");
    writeFileSync(
      okFile,
      `import { createSdlAudio } from "@kw4r3n/triad-audio/sdl";
import { f32, rtAudioKernel, type HostCaps, type Mut, type Slice, type usize } from "@kw4r3n/triad-core";

function r(g: f32, out: Mut<Slice<f32>>, frames: usize): void {
  "use rt";
  for (let i: usize = 0; i < frames; i += 1) out.set(i, g);
}
const k = rtAudioKernel(r);

export async function main(host: HostCaps): Promise<number> {
  const audio = createSdlAudio(host);
  const res = await audio.openOutput({ sampleRate: 48000, channels: 1 }, k, f32(0.1));
  if (res.kind === "err") return 1;
  await using s = res.value;
  const st = await s.start();
  return st.kind === "ok" ? 0 : 1;
}
`,
      "utf8",
    );
    expect(checkFile(okFile).diagnostics).toEqual([]);

    const capCheckFile = join(dir, "audio_caps.ts");
    writeFileSync(
      capCheckFile,
      `import type { Audio } from "@kw4r3n/triad-audio";
import { createSdlAudio } from "@kw4r3n/triad-audio/sdl";
import { Result, type Js } from "@kw4r3n/triad-core";

declare const BAD_JS: Js;
const TOP_AUDIO: Audio = createSdlAudio({ js: BAD_JS });
void TOP_AUDIO;

export async function badRt(audio: Audio): Promise<number> {
  "use rt";
  void audio;
  return 0;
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
    expect(codes).toContain("E5003");
  });
});
