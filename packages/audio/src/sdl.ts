import {
  Result,
  isTrap,
  trap,
  type Js,
  type RtAudioBox,
  type RtAudioKernel,
} from "@triad/core";
import { loadSdl, type SdlLoadOptions } from "@triad/sdl";
import type { IoError } from "@triad/std";
import {
  errorToIoError,
  normalizeAudioConfig,
  type Audio,
  type AudioConfig,
  type AudioStream,
} from "./index.ts";

const MAX_SDL_INT32 = 0x7fffffff;
const MAX_SDL_CHANNELS = 32;

/** Options for creating an SDL3 audio backend via `createSdlAudio`. */
export interface SdlAudioOptions {
  readonly addonPath?: string;
  readonly cacheDir?: string;
  readonly cc?: string;
  readonly pkgConfig?: string;
  readonly nodeIncludeDir?: string;
}

function assertValidJs(js: Js, caller: string): void {
  const rec = js as {
    readonly __triadJs?: unknown;
    readonly try?: unknown;
    readonly tryAsync?: unknown;
  };
  if (
    !js ||
    typeof js !== "object" ||
    rec.__triadJs !== true ||
    typeof rec.try !== "function" ||
    typeof rec.tryAsync !== "function"
  ) {
    trap("T003", `${caller}: expected valid Js capability`);
  }
}

function buildSdlLoadOptions(opts: SdlAudioOptions | undefined): SdlLoadOptions {
  const out: {
    addonPath?: string;
    cacheDir?: string;
    cc?: string;
    pkgConfig?: string;
    nodeIncludeDir?: string;
  } = {};
  if (opts?.addonPath !== undefined) out.addonPath = opts.addonPath;
  if (opts?.cacheDir !== undefined) out.cacheDir = opts.cacheDir;
  if (opts?.cc !== undefined) out.cc = opts.cc;
  if (opts?.pkgConfig !== undefined) out.pkgConfig = opts.pkgConfig;
  if (opts?.nodeIncludeDir !== undefined) out.nodeIncludeDir = opts.nodeIncludeDir;
  return out;
}

function disposeBoxSafely<S>(box: RtAudioBox<S>): void {
  try {
    box.dispose();
  } catch (e) {
    if (isTrap(e)) throw e;
  }
}

/** Creates an `Audio` capability backed by `@triad/sdl` (Linux SDL3 real-time audio output). */
export function createSdlAudio(host: { readonly js: Js }, opts?: SdlAudioOptions): Audio {
  if (!host || typeof host !== "object") {
    trap("T003", "createSdlAudio: expected host object with valid Js capability");
  }
  assertValidJs(host.js, "createSdlAudio");

  return {
    __triadCapability: true,
    __triadAudio: true,

    async openOutput<S>(
      config: AudioConfig,
      kernel: RtAudioKernel<S>,
      initialState: S,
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
          message: "Audio.openOutput: @triad/audio/sdl requires C backend (renderCAddr is 0)",
        });
      }

      const sdlRes = loadSdl(buildSdlLoadOptions(opts));
      if (!sdlRes.ok) {
        return Result.err(sdlRes.error);
      }
      const sdl = sdlRes.value;

      let box: RtAudioBox<S>;
      try {
        box = kernel.init(initialState);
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
          message: "Audio.openOutput: @triad/audio/sdl requires C backend (boxPtr/renderCAddr is 0)",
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
