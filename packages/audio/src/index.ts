import {
  Result,
  isTrap,
  trap,
  usize,
  type Capability,
  type RtAudioBox,
  type RtAudioKernel,
} from "@kw4r3n/triad-core";
import { disposeUnpackedGraph } from "@kw4r3n/triad-core/internal";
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

/** Active audio output stream bound to a compiled `RtAudioKernel` state box. */
export interface AudioStream extends AsyncDisposable {
  readonly sampleRate: number;
  readonly channels: number;
  start(): Promise<Result<void, IoError>>;
  stop(): Promise<Result<void, IoError>>;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/**
 * Opened audio output device/session with negotiated hardware parameters.
 * Holds at most one active stream at a time (`EBUSY` until the active stream is closed).
 */
export interface AudioDevice extends AsyncDisposable {
  readonly sampleRate: number;
  readonly channels: number;
  readonly bufferFrames?: number;
  openStream<S>(
    kernel: RtAudioKernel<S>,
    initialState: S,
  ): Promise<Result<AudioStream, IoError>>;
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** Deterministic headless audio device created by `FakeAudio.openDevice`. */
export interface FakeAudioDevice extends AudioDevice {
  openStream<S>(
    kernel: RtAudioKernel<S>,
    initialState: S,
  ): Promise<Result<FakeAudioStream, IoError>>;
  readonly closed: boolean;
}

/** Media capability for opening audio devices and real-time audio output streams. */
export interface Audio extends Capability {
  readonly __triadAudio: true;
  openDevice(config: AudioConfig): Promise<Result<AudioDevice, IoError>>;
  openOutput<S>(
    config: AudioConfig,
    kernel: RtAudioKernel<S>,
    initialState: S,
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
  #onClose: (() => void) | undefined;
  #running = false;
  #closed = false;

  constructor(sampleRate: number, channels: number, box: RtAudioBox<S>, onClose?: () => void) {
    this.sampleRate = sampleRate;
    this.channels = channels;
    this.#box = box;
    this.#onClose = onClose;
  }

  /** @internal */
  _attachAfterClose(extra: () => void): void {
    const prev = this.#onClose;
    this.#onClose = () => {
      prev?.();
      extra();
    };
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
    this.#onClose?.();
    this.#box.dispose();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}

export interface ManagedAudioDeviceSpec<TStream extends AudioStream> {
  readonly sampleRate: number;
  readonly channels: number;
  readonly bufferFrames?: number;
  openStream<S>(
    kernel: RtAudioKernel<S>,
    initialState: S,
    onStreamClose: () => void,
    isDeviceClosed: () => boolean,
  ): Promise<Result<TStream, IoError>> | Result<TStream, IoError>;
  readonly closeDevice?: () => Promise<void>;
}

export interface ManagedAudioDevice<TStream extends AudioStream = AudioStream> extends AudioDevice {
  openStream<S>(
    kernel: RtAudioKernel<S>,
    initialState: S,
  ): Promise<Result<TStream, IoError>>;
  readonly closed: boolean;
}

/** Validates an `RtAudioKernel` shape and invokes `kernel.init(initialState)` with trap propagation. */
export function initRtAudioBox<S>(
  kernel: RtAudioKernel<S>,
  initialState: S,
  caller: string,
): Result<RtAudioBox<S>, IoError> {
  if (!kernel || typeof kernel !== "object" || typeof kernel.init !== "function") {
    return Result.err({
      code: "EINVAL",
      message: `${caller}: expected valid RtAudioKernel`,
    });
  }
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
      message: `${caller}: kernel.init did not return a valid RtAudioBox`,
    });
  }
  return Result.ok(box);
}

/** Builds an `AudioDevice` enforcing single active stream (`EBUSY`), post-close `EINVAL`, and cascading `close()`. */
export function createManagedAudioDevice<TStream extends AudioStream = AudioStream>(
  spec: ManagedAudioDeviceSpec<TStream>,
): ManagedAudioDevice<TStream> {
  let deviceClosed = false;
  let deviceClosePromise: Promise<void> | undefined;
  let activeStreamClose: (() => Promise<void>) | undefined;
  let openingStream = false;
  let inFlightOpen: Promise<unknown> | undefined;

  const closeDevice = (): Promise<void> => {
    if (deviceClosePromise !== undefined) return deviceClosePromise;
    deviceClosed = true;
    deviceClosePromise = (async () => {
      if (inFlightOpen !== undefined) {
        try {
          await inFlightOpen;
        } catch {
          // Ignore openStream errors; teardown still runs below.
        }
      }
      let pendingTrap: unknown;
      if (activeStreamClose !== undefined) {
        const closeStream = activeStreamClose;
        activeStreamClose = undefined;
        try {
          await closeStream();
        } catch (e) {
          pendingTrap = e;
        }
      }
      if (spec.closeDevice !== undefined) {
        try {
          await spec.closeDevice();
        } catch (e) {
          if (pendingTrap === undefined || isTrap(e)) {
            pendingTrap = e;
          }
        }
      }
      if (pendingTrap !== undefined) {
        throw pendingTrap;
      }
    })();
    return deviceClosePromise;
  };

  return {
    sampleRate: spec.sampleRate,
    channels: spec.channels,
    ...(spec.bufferFrames !== undefined ? { bufferFrames: spec.bufferFrames } : {}),
    get closed(): boolean {
      return deviceClosed;
    },
    async openStream<S>(
      kernel: RtAudioKernel<S>,
      initialState: S,
    ): Promise<Result<TStream, IoError>> {
      if (deviceClosed) {
        disposeUnpackedGraph(initialState);
        return Result.err({
          code: "EINVAL",
          message: "AudioDevice.openStream: device is closed",
        });
      }
      if (openingStream || activeStreamClose !== undefined) {
        disposeUnpackedGraph(initialState);
        return Result.err({
          code: "EBUSY",
          message: "AudioDevice.openStream: device already has an active stream; close it first",
        });
      }

      openingStream = true;
      let streamConsumedState = false;
      let openPromise: Promise<Result<TStream, IoError>> | undefined;
      try {
        let streamCloseRef: (() => Promise<void>) | undefined;
        const onStreamClose = (): void => {
          if (activeStreamClose === streamCloseRef) activeStreamClose = undefined;
        };
        openPromise = Promise.resolve(
          spec.openStream(kernel, initialState, onStreamClose, () => deviceClosed),
        );
        inFlightOpen = openPromise;
        const res = await openPromise;
        if (res.kind === "err") {
          disposeUnpackedGraph(initialState);
          return res;
        }
        streamConsumedState = true;
        if (deviceClosed) {
          await res.value.close();
          return Result.err({
            code: "EINVAL",
            message: "AudioDevice.openStream: device is closed",
          });
        }
        streamCloseRef = () => res.value.close();
        activeStreamClose = streamCloseRef;
        return res;
      } catch (e) {
        if (!streamConsumedState) disposeUnpackedGraph(initialState);
        throw e;
      } finally {
        if (inFlightOpen === openPromise) inFlightOpen = undefined;
        openingStream = false;
      }
    },
    close: closeDevice,
    async [Symbol.asyncDispose](): Promise<void> {
      await closeDevice();
    },
  };
}

/** Wraps a `stream` opened on a temporary `openOutput` device so closing the stream also closes `device`. */
export function wrapOutputStream(inner: AudioStream, device: AudioDevice): AudioStream {
  const close = async (): Promise<void> => {
    await device.close();
  };
  return {
    sampleRate: inner.sampleRate,
    channels: inner.channels,
    start: () => inner.start(),
    stop: () => inner.stop(),
    close,
    async [Symbol.asyncDispose](): Promise<void> {
      await close();
    },
  };
}

/** Opens one stream on a newly opened device and cleans up the device on stream open failure or throw. */
export async function openOutputWithDevice<S, TStream extends AudioStream>(
  deviceRes: Result<ManagedAudioDevice<TStream>, IoError>,
  kernel: RtAudioKernel<S>,
  initialState: S,
  finalizeStream: (stream: TStream, device: ManagedAudioDevice<TStream>) => TStream,
): Promise<Result<TStream, IoError>> {
  if (deviceRes.kind === "err") {
    disposeUnpackedGraph(initialState);
    return deviceRes;
  }
  const device = deviceRes.value;
  let streamRes: Result<TStream, IoError>;
  try {
    streamRes = await device.openStream(kernel, initialState);
  } catch (e) {
    await device.close();
    throw e;
  }
  if (streamRes.kind === "err") {
    await device.close();
    return streamRes;
  }
  return Result.ok(finalizeStream(streamRes.value, device));
}

/** Deterministic headless test double for `Audio` without OS audio device dependencies. */
export class FakeAudio implements Audio {
  readonly __triadCapability = true as const;
  readonly __triadAudio = true as const;
  readonly #streams: FakeAudioStream[] = [];

  get streams(): readonly FakeAudioStream[] {
    return [...this.#streams];
  }

  async openDevice(config: AudioConfig): Promise<Result<FakeAudioDevice, IoError>> {
    const cfgRes = normalizeAudioConfig(config, "FakeAudio.openDevice");
    if (cfgRes.kind === "err") return cfgRes;
    return Result.ok(this.#createDevice(cfgRes.value, "AudioDevice.openStream"));
  }

  #createDevice(cfg: NormalizedAudioConfig, streamCaller: string): ManagedAudioDevice<FakeAudioStream> {
    const streams = this.#streams;
    return createManagedAudioDevice<FakeAudioStream>({
      sampleRate: cfg.sampleRate,
      channels: cfg.channels,
      ...(cfg.bufferFrames !== undefined ? { bufferFrames: cfg.bufferFrames } : {}),
      openStream<S>(
        kernel: RtAudioKernel<S>,
        initialState: S,
        onStreamClose: () => void,
      ): Result<FakeAudioStream, IoError> {
        const boxRes = initRtAudioBox(kernel, initialState, streamCaller);
        if (boxRes.kind === "err") return boxRes;
        const stream = new FakeAudioStreamImpl(cfg.sampleRate, cfg.channels, boxRes.value, onStreamClose);
        streams.push(stream);
        return Result.ok(stream);
      },
    });
  }

  async openOutput<S>(
    config: AudioConfig,
    kernel: RtAudioKernel<S>,
    initialState: S,
  ): Promise<Result<FakeAudioStream, IoError>> {
    const cfgRes = normalizeAudioConfig(config, "FakeAudio.openOutput");
    if (cfgRes.kind === "err") {
      disposeUnpackedGraph(initialState);
      return cfgRes;
    }
    const devRes: Result<ManagedAudioDevice<FakeAudioStream>, IoError> = Result.ok(
      this.#createDevice(cfgRes.value, "FakeAudio.openOutput"),
    );
    return await openOutputWithDevice(devRes, kernel, initialState, (stream, device) => {
      if (stream instanceof FakeAudioStreamImpl) {
        stream._attachAfterClose(() => {
          void device.close();
        });
      }
      return stream;
    });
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
