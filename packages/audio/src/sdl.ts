import {
  Result,
  isTrap,
  type Js,
  type RtAudioBox,
  type RtAudioKernel,
} from "@kw4r3n/triad-core";
import { loadSdl, type SdlLoadOptions } from "@kw4r3n/triad-sdl";
import { assertValidJsHost, errorToIoError, type IoError } from "@kw4r3n/triad-std";
import {
  normalizeAudioConfig,
  resolveAudioInitialState,
  type Audio,
  type AudioConfig,
  type AudioInitialState,
  type AudioStream,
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

/** Creates an `Audio` capability backed by `@kw4r3n/triad-sdl` (native SDL3 real-time audio output on Linux, macOS, and Windows). */
export function createSdlAudio(host: { readonly js: Js }, opts?: SdlAudioOptions): Audio {
  assertValidJsHost(host, "createSdlAudio");
  const loadOpts = opts ? { ...opts } : undefined;

  return {
    __triadCapability: true,
    __triadAudio: true,

    async openOutput<S>(
      config: AudioConfig,
      kernel: RtAudioKernel<S>,
      initialState: AudioInitialState<S>,
    ): Promise<Result<AudioStream, IoError>> {
      const cfgRes = normalizeAudioConfig(config, "Audio.openOutput");
      if (cfgRes.kind === "err") return cfgRes;
      const { sampleRate, channels, bufferFrames } = cfgRes.value;

      if (!Number.isInteger(sampleRate) || sampleRate > MAX_SDL_INT32) {
        return Result.err({
          code: "EINVAL",
          message: `Audio.openOutput: invalid sampleRate ${String(sampleRate)} (expected integer 1..2147483647)`,
        });
      }
      if (channels > MAX_SDL_CHANNELS) {
        return Result.err({
          code: "EINVAL",
          message: `Audio.openOutput: invalid channels ${String(channels)} (expected integer 1..32)`,
        });
      }
      if (bufferFrames !== undefined && bufferFrames > MAX_SDL_INT32) {
        return Result.err({
          code: "EINVAL",
          message: `Audio.openOutput: invalid bufferFrames ${String(bufferFrames)} (expected integer 1..2147483647)`,
        });
      }

      if (!kernel || typeof kernel !== "object" || typeof kernel.init !== "function") {
        return Result.err({
          code: "EINVAL",
          message: "Audio.openOutput: expected valid RtAudioKernel",
        });
      }
      if (typeof kernel.renderCAddr !== "bigint" || kernel.renderCAddr === 0n) {
        return Result.err({
          code: "ENOTSUP",
          message: "Audio.openOutput: @kw4r3n/triad-audio/sdl requires C backend (renderCAddr is 0)",
        });
      }

      const sdlRes = loadSdl(loadOpts);
      if (!sdlRes.ok) {
        return Result.err(sdlRes.error);
      }
      const sdl = sdlRes.value;

      let box: RtAudioBox<S>;
      try {
        const state = resolveAudioInitialState(initialState, cfgRes.value);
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
          message: "Audio.openOutput: kernel.init did not return a valid RtAudioBox",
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
          message: "Audio.openOutput: @kw4r3n/triad-audio/sdl requires C backend (boxPtr/renderCAddr is 0)",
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
    },
  };
}
