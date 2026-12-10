import {
  Result,
  isTrap,
  trap,
  usize,
  type Capability,
  type RtAudioBox,
  type RtAudioKernel,
} from "@kw4r3n/triad-core";
import { errorToIoError, type IoError } from "@kw4r3n/triad-std";
export { errorToIoError };

const DEFAULT_SAMPLE_RATE = 48000;
const DEFAULT_CHANNELS = 1;
const MAX_U32 = 0xffffffff;
const MAX_RENDER_SAMPLES = 0x3fffffff;

/** Configuration options for opening an audio output stream. */
export interface AudioConfig {
  readonly sampleRate?: number;
  readonly channels?: number;
  readonly bufferFrames?: number;
}

/** Validated audio output configuration with resolved defaults. */
export interface NormalizedAudioConfig {
  readonly sampleRate: number;
  readonly channels: number;
  readonly bufferFrames?: number;
}

/** Initial state value or factory receiving the resolved audio output configuration. */
export type AudioInitialState<S> = S | ((resolved: NormalizedAudioConfig) => S);

/** Resolves `AudioInitialState<S>` against the backend's actual normalized configuration. */
export function resolveAudioInitialState<S>(
  initialState: AudioInitialState<S>,
  resolved: NormalizedAudioConfig,
): S {
  return typeof initialState === "function"
    ? (initialState as (r: NormalizedAudioConfig) => S)(resolved)
    : initialState;
}

/** Active audio output stream bound to a compiled `RtAudioKernel` state box. */
export interface AudioStream extends AsyncDisposable {
  readonly sampleRate: number;
  readonly channels: number;
  start(): Promise<Result<void, IoError>>;
  stop(): Promise<Result<void, IoError>>;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** Media capability for opening real-time audio output streams. */
export interface Audio extends Capability {
  readonly __triadAudio: true;
  openOutput<S>(
    config: AudioConfig,
    kernel: RtAudioKernel<S>,
    initialState: AudioInitialState<S>,
  ): Promise<Result<AudioStream, IoError>>;
}

/** Deterministic in-memory audio stream created by `FakeAudio`. */
export interface FakeAudioStream extends AudioStream {
  renderFrames(frames: number): Float32Array<ArrayBuffer>;
  readonly running: boolean;
  readonly closed: boolean;
}

/** Validates an `AudioConfig` and resolves defaults (`sampleRate = 48000`, `channels = 1`). */
export function normalizeAudioConfig(
  config: AudioConfig,
  caller = "Audio.openOutput",
): Result<NormalizedAudioConfig, IoError> {
  if (!config || typeof config !== "object") {
    return Result.err({ code: "EINVAL", message: `${caller}: config must be an object` });
  }
  const sampleRate = config.sampleRate === undefined ? DEFAULT_SAMPLE_RATE : config.sampleRate;
  if (typeof sampleRate !== "number" || !Number.isFinite(sampleRate) || sampleRate <= 0) {
    return Result.err({
      code: "EINVAL",
      message: `${caller}: invalid sampleRate ${String(sampleRate)} (expected finite number > 0)`,
    });
  }
  const channels = config.channels === undefined ? DEFAULT_CHANNELS : config.channels;
  if (typeof channels !== "number" || !Number.isInteger(channels) || channels < 1) {
    return Result.err({
      code: "EINVAL",
      message: `${caller}: invalid channels ${String(channels)} (expected integer >= 1)`,
    });
  }
  const bufferFrames = config.bufferFrames;
  if (
    bufferFrames !== undefined &&
    (typeof bufferFrames !== "number" || !Number.isInteger(bufferFrames) || bufferFrames < 1)
  ) {
    return Result.err({
      code: "EINVAL",
      message: `${caller}: invalid bufferFrames ${String(bufferFrames)} (expected integer >= 1)`,
    });
  }
  return Result.ok({
    sampleRate,
    channels,
    ...(bufferFrames !== undefined ? { bufferFrames } : {}),
  });
}

class FakeAudioStreamImpl<S> implements FakeAudioStream {
  readonly sampleRate: number;
  readonly channels: number;
  readonly #box: RtAudioBox<S>;
  #running = false;
  #closed = false;

  constructor(sampleRate: number, channels: number, box: RtAudioBox<S>) {
    this.sampleRate = sampleRate;
    this.channels = channels;
    this.#box = box;
  }

  get running(): boolean {
    return this.#running;
  }

  get closed(): boolean {
    return this.#closed;
  }

  async start(): Promise<Result<void, IoError>> {
    if (this.#closed) {
      return Result.err({ code: "EINVAL", message: "FakeAudioStream.start: stream is closed" });
    }
    this.#running = true;
    return Result.ok(undefined);
  }

  async stop(): Promise<Result<void, IoError>> {
    if (this.#closed) {
      return Result.err({ code: "EINVAL", message: "FakeAudioStream.stop: stream is closed" });
    }
    this.#running = false;
    return Result.ok(undefined);
  }

  renderFrames(frames: number): Float32Array<ArrayBuffer> {
    if (this.#closed) {
      trap("T008", "FakeAudioStream.renderFrames: stream is closed");
    }
    if (typeof frames !== "number" || !Number.isInteger(frames) || frames < 0 || frames > MAX_U32) {
      trap("T003", `FakeAudioStream.renderFrames: invalid frames ${String(frames)}`);
    }
    const samples = frames * this.channels;
    if (!Number.isSafeInteger(samples) || samples > MAX_RENDER_SAMPLES) {
      trap("T006", "FakeAudioStream.renderFrames: sample buffer length overflow");
    }
    const buf = new Float32Array(samples);
    this.#box.render(buf, usize(frames));
    return buf;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#running = false;
    this.#box.dispose();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

/** Deterministic headless test double for `Audio` without OS audio device dependencies. */
export class FakeAudio implements Audio {
  readonly __triadCapability = true as const;
  readonly __triadAudio = true as const;
  readonly #streams: FakeAudioStream[] = [];

  get streams(): readonly FakeAudioStream[] {
    return [...this.#streams];
  }

  async openOutput<S>(
    config: AudioConfig,
    kernel: RtAudioKernel<S>,
    initialState: AudioInitialState<S>,
  ): Promise<Result<FakeAudioStream, IoError>> {
    const cfgRes = normalizeAudioConfig(config, "FakeAudio.openOutput");
    if (cfgRes.kind === "err") return cfgRes;
    if (!kernel || typeof kernel !== "object" || typeof kernel.init !== "function") {
      return Result.err({
        code: "EINVAL",
        message: "FakeAudio.openOutput: expected valid RtAudioKernel",
      });
    }

    let box: RtAudioBox<S>;
    try {
      const state = resolveAudioInitialState(initialState, cfgRes.value);
      box = kernel.init(state);
    } catch (e) {
      if (isTrap(e)) throw e;
      return Result.err(errorToIoError(e));
    }

    if (!box || typeof box !== "object" || typeof box.render !== "function" || typeof box.dispose !== "function") {
      return Result.err({
        code: "EIO",
        message: "FakeAudio.openOutput: kernel.init did not return a valid RtAudioBox",
      });
    }

    const stream = new FakeAudioStreamImpl(cfgRes.value.sampleRate, cfgRes.value.channels, box);
    this.#streams.push(stream);
    return Result.ok(stream);
  }

  /** Renders `frames` from the most recently opened stream (trapping `T008` if none or closed). */
  renderLatest(frames: number): Float32Array<ArrayBuffer> {
    const latest = this.#streams[this.#streams.length - 1];
    if (latest === undefined) {
      trap("T008", "FakeAudio.renderLatest: no audio stream has been opened");
    }
    return latest.renderFrames(frames);
  }
}
