import {
  Result,
  isTrap,
  type Js,
  type RtAudioBox,
  type RtAudioKernel,
} from "@kw4r3n/triad-core";
import { loadSdl, type SdlAddon, type SdlLoadOptions } from "@kw4r3n/triad-sdl";
import { assertValidJsHost, errorToIoError, type IoError } from "@kw4r3n/triad-std";
import {
  createManagedAudioDevice,
  initRtAudioBox,
  normalizeAudioConfig,
  openOutputWithDevice,
  wrapOutputStream,
  type Audio,
  type AudioConfig,
  type AudioDevice,
  type AudioStream,
  type ManagedAudioDevice,
  type NormalizedAudioConfig,
} from "./index.ts";

const MAX_SDL_INT32 = 0x7fffffff;
const MAX_SDL_CHANNELS = 32;

/** Options for creating an SDL3 audio backend via `createSdlAudio`. */
export type SdlAudioOptions = SdlLoadOptions;

function disposeBoxSafely<S>(box: RtAudioBox<S>): void {
  try {
    box.dispose();
  } catch (e) {
    if (isTrap(e)) throw e;
  }
}

function validateSdlConfig(
  config: AudioConfig,
  caller: string,
): Result<NormalizedAudioConfig, IoError> {
  const cfgRes = normalizeAudioConfig(config, caller);
  if (cfgRes.kind === "err") return cfgRes;
  const { sampleRate, channels, bufferFrames } = cfgRes.value;

  if (!Number.isInteger(sampleRate) || sampleRate > MAX_SDL_INT32) {
    return Result.err({
      code: "EINVAL",
      message: `${caller}: invalid sampleRate ${String(sampleRate)} (expected integer 1..2147483647)`,
    });
  }
  if (channels > MAX_SDL_CHANNELS) {
    return Result.err({
      code: "EINVAL",
      message: `${caller}: invalid channels ${String(channels)} (expected integer 1..32)`,
    });
  }
  if (bufferFrames !== undefined && bufferFrames > MAX_SDL_INT32) {
    return Result.err({
      code: "EINVAL",
      message: `${caller}: invalid bufferFrames ${String(bufferFrames)} (expected integer 1..2147483647)`,
    });
  }
  return cfgRes;
}

function validateSdlKernel<S>(
  kernel: RtAudioKernel<S>,
  caller: string,
): Result<void, IoError> {
  if (!kernel || typeof kernel !== "object" || typeof kernel.init !== "function") {
    return Result.err({
      code: "EINVAL",
      message: `${caller}: expected valid RtAudioKernel`,
    });
  }
  if (typeof kernel.renderCAddr !== "bigint" || kernel.renderCAddr === 0n) {
    return Result.err({
      code: "ENOTSUP",
      message: `${caller}: @kw4r3n/triad-audio/sdl requires C backend (renderCAddr is 0)`,
    });
  }
  return Result.ok(undefined);
}

function openSdlStream<S>(
  sdl: SdlAddon,
  cfg: NormalizedAudioConfig,
  kernel: RtAudioKernel<S>,
  state: S,
  caller: string,
  onClose?: () => void,
): Result<AudioStream, IoError> {
  const { sampleRate, channels, bufferFrames } = cfg;

  const kRes = validateSdlKernel(kernel, caller);
  if (kRes.kind === "err") return kRes;
  const boxRes = initRtAudioBox(kernel, state, caller);
  if (boxRes.kind === "err") return boxRes;
  const box = boxRes.value;

  if (
    typeof box.boxPtr !== "bigint" ||
    box.boxPtr === 0n ||
    typeof box.renderCAddr !== "bigint" ||
    box.renderCAddr === 0n
  ) {
    disposeBoxSafely(box);
    return Result.err({
      code: "ENOTSUP",
      message: `${caller}: @kw4r3n/triad-audio/sdl requires C backend (boxPtr/renderCAddr is 0)`,
    });
  }

  const openRes =
    bufferFrames !== undefined
      ? sdl.openAudio(sampleRate, channels, box, box.boxPtr, box.renderCAddr, bufferFrames)
      : sdl.openAudio(sampleRate, channels, box, box.boxPtr, box.renderCAddr);
  if (!openRes.ok) {
    disposeBoxSafely(box);
    return Result.err(openRes.error);
  }

  const sdlHandle = openRes.value;
  const boxRef = box;
  let closed = false;
  let closePromise: Promise<void> | undefined;

  const doClose = async (): Promise<void> => {
    let pendingErr: unknown;
    try {
      // Join SDL audio callback thread synchronously BEFORE releasing the native box.
      sdl.closeAudio(sdlHandle);
    } catch (e) {
      pendingErr = e;
    }
    try {
      boxRef.dispose();
    } catch (e) {
      if (pendingErr === undefined || isTrap(e)) {
        pendingErr = e;
      }
    }
    if (pendingErr !== undefined) {
      throw pendingErr;
    }
  };

  const close = (): Promise<void> => {
    if (closePromise !== undefined) return closePromise;
    closed = true;
    onClose?.();
    closePromise = doClose();
    return closePromise;
  };

  return Result.ok({
    sampleRate,
    channels,
    async start(): Promise<Result<void, IoError>> {
      if (closed) {
        return Result.err({ code: "EINVAL", message: "AudioStream.start: stream is closed" });
      }
      const res = sdl.resumeAudio(sdlHandle);
      return res.ok ? Result.ok(undefined) : Result.err(res.error);
    },
    async stop(): Promise<Result<void, IoError>> {
      if (closed) {
        return Result.err({ code: "EINVAL", message: "AudioStream.stop: stream is closed" });
      }
      const res = sdl.pauseAudio(sdlHandle);
      return res.ok ? Result.ok(undefined) : Result.err(res.error);
    },
    close,
    async [Symbol.asyncDispose](): Promise<void> {
      await close();
    },
  });
}

/** Creates an `Audio` capability backed by `@kw4r3n/triad-sdl` (native SDL3 real-time audio output on Linux, macOS, and Windows). */
export function createSdlAudio(host: { readonly js: Js }, opts?: SdlAudioOptions): Audio {
  assertValidJsHost(host, "createSdlAudio");
  const loadOpts = opts ? { ...opts } : undefined;

  const openSdlDevice = (
    config: AudioConfig,
    deviceCaller: string,
    streamCaller: string,
    precheckKernel?: RtAudioKernel<never>,
  ): Result<ManagedAudioDevice, IoError> => {
    const cfgRes = validateSdlConfig(config, deviceCaller);
    if (cfgRes.kind === "err") return cfgRes;
    if (precheckKernel !== undefined) {
      const kRes = validateSdlKernel(precheckKernel, deviceCaller);
      if (kRes.kind === "err") return kRes;
    }
    const sdlRes = loadSdl(loadOpts);
    if (!sdlRes.ok) return Result.err(sdlRes.error);
    const sdl = sdlRes.value;
    const cfg = cfgRes.value;

    return Result.ok(
      createManagedAudioDevice({
        sampleRate: cfg.sampleRate,
        channels: cfg.channels,
        ...(cfg.bufferFrames !== undefined ? { bufferFrames: cfg.bufferFrames } : {}),
        openStream<S>(
          kernel: RtAudioKernel<S>,
          initialState: S,
          onStreamClose: () => void,
        ): Result<AudioStream, IoError> {
          return openSdlStream(sdl, cfg, kernel, initialState, streamCaller, onStreamClose);
        },
      }),
    );
  };

  return {
    __triadCapability: true,
    __triadAudio: true,

    async openDevice(config: AudioConfig): Promise<Result<AudioDevice, IoError>> {
      return openSdlDevice(config, "Audio.openDevice", "AudioDevice.openStream");
    },

    async openOutput<S>(
      config: AudioConfig,
      kernel: RtAudioKernel<S>,
      initialState: S,
    ): Promise<Result<AudioStream, IoError>> {
      const devRes = openSdlDevice(
        config,
        "Audio.openOutput",
        "Audio.openOutput",
        kernel as unknown as RtAudioKernel<never>,
      );
      return await openOutputWithDevice(devRes, kernel, initialState, wrapOutputStream);
    },
  };
}
