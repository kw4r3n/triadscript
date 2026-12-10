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
  normalizeAudioConfig,
  type Audio,
  type AudioConfig,
  type AudioDevice,
  type AudioStream,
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

  let box: RtAudioBox<S>;
  try {
    box = kernel.init(state);
  } catch (e) {
    if (isTrap(e)) throw e;
    return Result.err(errorToIoError(e));
  }

  if (
    !box ||
    typeof box !== "object" ||
    typeof box.render !== "function" ||
    typeof box.dispose !== "function"
  ) {
    return Result.err({
      code: "EIO",
      message: `${caller}: kernel.init did not return a valid RtAudioBox`,
    });
  }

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

  return {
    __triadCapability: true,
    __triadAudio: true,

    async openDevice(config: AudioConfig): Promise<Result<AudioDevice, IoError>> {
      const cfgRes = validateSdlConfig(config, "Audio.openDevice");
      if (cfgRes.kind === "err") return cfgRes;
      const sdlRes = loadSdl(loadOpts);
      if (!sdlRes.ok) return Result.err(sdlRes.error);
      const sdl = sdlRes.value;
      const cfg = cfgRes.value;

      let deviceClosed = false;
      let deviceClosePromise: Promise<void> | undefined;
      let activeStreamClose: (() => Promise<void>) | undefined;

      const closeDevice = (): Promise<void> => {
        if (deviceClosePromise !== undefined) return deviceClosePromise;
        deviceClosed = true;
        deviceClosePromise = (async () => {
          if (activeStreamClose !== undefined) {
            const closeStream = activeStreamClose;
            activeStreamClose = undefined;
            await closeStream();
          }
        })();
        return deviceClosePromise;
      };

      return Result.ok({
        sampleRate: cfg.sampleRate,
        channels: cfg.channels,
        ...(cfg.bufferFrames !== undefined ? { bufferFrames: cfg.bufferFrames } : {}),
        async openStream<S>(
          kernel: RtAudioKernel<S>,
          initialState: S,
        ): Promise<Result<AudioStream, IoError>> {
          if (deviceClosed) {
            return Result.err({
              code: "EINVAL",
              message: "AudioDevice.openStream: device is closed",
            });
          }
          if (activeStreamClose !== undefined) {
            return Result.err({
              code: "EBUSY",
              message: "AudioDevice.openStream: device already has an active stream; close it first",
            });
          }
          const kRes = validateSdlKernel(kernel, "AudioDevice.openStream");
          if (kRes.kind === "err") return kRes;
          let streamCloseRef: (() => Promise<void>) | undefined;
          const res = openSdlStream(
            sdl,
            cfg,
            kernel,
            initialState,
            "AudioDevice.openStream",
            () => {
              if (activeStreamClose === streamCloseRef) activeStreamClose = undefined;
            },
          );
          if (res.kind === "ok") {
            streamCloseRef = res.value.close;
            activeStreamClose = streamCloseRef;
          }
          return res;
        },
        close: closeDevice,
        async [Symbol.asyncDispose](): Promise<void> {
          await closeDevice();
        },
      });
    },

    async openOutput<S>(
      config: AudioConfig,
      kernel: RtAudioKernel<S>,
      initialState: S,
    ): Promise<Result<AudioStream, IoError>> {
      const cfgRes = validateSdlConfig(config, "Audio.openOutput");
      if (cfgRes.kind === "err") return cfgRes;
      const kRes = validateSdlKernel(kernel, "Audio.openOutput");
      if (kRes.kind === "err") return kRes;

      const sdlRes = loadSdl(loadOpts);
      if (!sdlRes.ok) {
        return Result.err(sdlRes.error);
      }

      return openSdlStream(sdlRes.value, cfgRes.value, kernel, initialState, "Audio.openOutput");
    },
  };
}
