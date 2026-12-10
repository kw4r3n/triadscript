import {
  Result,
  isTrap,
  type Js,
  type JsError,
  type RtAudioKernel,
  type RtAudioWorkletHost,
  type RtAudioWorkletNodeHandle,
  type RtAudioWorkletOptions,
} from "@kw4r3n/triad-core";
import { assertValidJsHost, errorToIoError, type IoError } from "@kw4r3n/triad-std";
import {
  createManagedAudioDevice,
  normalizeAudioConfig,
  openOutputWithDevice,
  wrapOutputStream,
  type Audio,
  type AudioConfig,
  type AudioDevice,
  type AudioStream,
  type ManagedAudioDevice,
} from "./index.ts";

/** Options for creating a Web Audio backend via `createWebAudio`. */
export interface WebAudioOptions {
  readonly context?: unknown;
  readonly connectDestination?: boolean;
}

interface WebAudioContextLike {
  readonly sampleRate?: number;
  readonly destination?: unknown;
  readonly startRendering?: unknown;
  resume?(): Promise<void> | void;
  suspend?(): Promise<void> | void;
  close?(): Promise<void> | void;
}

interface WebAudioGlobalLike {
  readonly AudioContext?: new (opts?: { readonly sampleRate?: number }) => WebAudioContextLike;
  readonly OfflineAudioContext?: abstract new (...args: never[]) => unknown;
}

function isOfflineContext(ctx: unknown): boolean {
  if (!ctx || typeof ctx !== "object") return false;
  const offlineCtor = (globalThis as unknown as WebAudioGlobalLike).OfflineAudioContext;
  if (typeof offlineCtor === "function" && ctx instanceof offlineCtor) {
    return true;
  }
  return typeof (ctx as WebAudioContextLike).startRendering === "function";
}

function closeWorkletNodeHandle(
  workletHost: RtAudioWorkletHost,
  node: RtAudioWorkletNodeHandle,
): void {
  if (typeof workletHost.closeWorkletNode === "function") {
    workletHost.closeWorkletNode(node);
    return;
  }
  let pendingTrap: unknown;
  try {
    node.port?.postMessage?.({ __triadWorkletClose: true });
  } catch (e) {
    if (isTrap(e)) pendingTrap = e;
  }
  try {
    node.port?.close?.();
  } catch (e) {
    if (isTrap(e) && pendingTrap === undefined) pendingTrap = e;
  }
  if (pendingTrap !== undefined) {
    throw pendingTrap;
  }
}

/** Creates an `Audio` capability backed by Web Audio `AudioContext`/`OfflineAudioContext` and `AudioWorklet`. */
export function createWebAudio(
  host: {
    readonly js: Js;
    readonly audioWorklet?: RtAudioWorkletHost;
  },
  opts?: WebAudioOptions,
): Audio {
  const js = assertValidJsHost(host, "createWebAudio");
  const workletHost = host.audioWorklet;
  const connectDestination = opts?.connectDestination !== false;

  const openWebDevice = async (
    config: AudioConfig,
    caller: string,
  ): Promise<Result<ManagedAudioDevice, IoError>> => {
    if (!workletHost || typeof workletHost.createWorkletNode !== "function") {
      return Result.err({
        code: "ENOTSUP",
        message: `${caller}: host.audioWorklet is unavailable`,
      });
    }

    const cfgRes = normalizeAudioConfig(config, caller);
    if (cfgRes.kind === "err") return cfgRes;
    const { sampleRate, channels, bufferFrames } = cfgRes.value;

    const hasCallerContext = opts !== undefined && opts.context !== undefined;
    const ownsContext = !hasCallerContext;
    let ctx: WebAudioContextLike;

    if (hasCallerContext) {
      if (opts.context === null || typeof opts.context !== "object") {
        return Result.err({
          code: "EINVAL",
          message: `${caller}: options.context must be an AudioContext-like object`,
        });
      }
      ctx = opts.context as WebAudioContextLike;
    } else {
      const ctxRes = js.try<Result<WebAudioContextLike, IoError>>(() => {
        const ctor = (globalThis as unknown as WebAudioGlobalLike).AudioContext;
        if (typeof ctor !== "function") {
          return Result.err({
            code: "ENOTSUP",
            message: `${caller}: global AudioContext is unavailable`,
          });
        }
        return Result.ok(new ctor({ sampleRate }));
      });
      if (ctxRes.kind === "err") return Result.err(errorToIoError(ctxRes.error));
      if (ctxRes.value.kind === "err") return ctxRes.value;
      ctx = ctxRes.value.value;
    }

    const closeOwnedContext = async (): Promise<void> => {
      if (!ownsContext) return;
      await js.tryAsync(async () => {
        const closeFn = ctx.close;
        if (typeof closeFn === "function") {
          await closeFn.call(ctx);
        }
      });
    };

    const ctxRate = ctx.sampleRate;
    const actualSampleRate =
      typeof ctxRate === "number" && Number.isFinite(ctxRate) && ctxRate > 0 ? ctxRate : sampleRate;
    const offline = isOfflineContext(ctx);

    const device = createManagedAudioDevice({
      sampleRate: actualSampleRate,
      channels,
      ...(bufferFrames !== undefined ? { bufferFrames } : {}),
      closeDevice: closeOwnedContext,
      async openStream<S>(
        kernel: RtAudioKernel<S>,
        initialState: S,
        onStreamClose: () => void,
        isDeviceClosed: () => boolean,
      ): Promise<Result<AudioStream, IoError>> {
        const workletOpts: RtAudioWorkletOptions = {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [channels],
        };

        const nodeRes = await js.tryAsync(
          async () => await workletHost.createWorkletNode(ctx, kernel, initialState, workletOpts),
        );
        if (nodeRes.kind === "err") {
          return Result.err(errorToIoError(nodeRes.error));
        }

        const node = nodeRes.value;

        const teardownNode = (shouldDisconnect: boolean): void => {
          let pendingTrap: unknown;
          if (shouldDisconnect) {
            try {
              js.try(() => {
                if (typeof node.disconnect === "function") {
                  node.disconnect();
                }
              });
            } catch (e) {
              if (pendingTrap === undefined) pendingTrap = e;
            }
          }
          try {
            js.try(() => {
              closeWorkletNodeHandle(workletHost, node);
            });
          } catch (e) {
            if (pendingTrap === undefined) pendingTrap = e;
          }
          if (pendingTrap !== undefined) {
            throw pendingTrap;
          }
        };

        if (isDeviceClosed()) {
          teardownNode(false);
          return Result.err({
            code: "EINVAL",
            message: "AudioDevice.openStream: device is closed",
          });
        }

        if (connectDestination) {
          let connRes: Result<unknown, JsError>;
          try {
            connRes = js.try(() => node.connect(ctx.destination));
          } catch (e) {
            teardownNode(false);
            throw e;
          }
          if (connRes.kind === "err") {
            teardownNode(false);
            return Result.err(errorToIoError(connRes.error));
          }
        }

        let closed = false;
        let closePromise: Promise<void> | undefined;

        const close = (): Promise<void> => {
          if (closePromise !== undefined) return closePromise;
          closed = true;
          onStreamClose();
          closePromise = (async () => {
            teardownNode(true);
          })();
          return closePromise;
        };

        return Result.ok({
          sampleRate: actualSampleRate,
          channels,
          async start(): Promise<Result<void, IoError>> {
            if (closed) {
              return Result.err({ code: "EINVAL", message: "AudioStream.start: stream is closed" });
            }
            if (offline) {
              return Result.ok(undefined);
            }
            const res = await js.tryAsync(async () => {
              const resumeFn = ctx.resume;
              if (typeof resumeFn === "function") {
                await resumeFn.call(ctx);
              }
            });
            return res.kind === "err" ? Result.err(errorToIoError(res.error)) : Result.ok(undefined);
          },
          async stop(): Promise<Result<void, IoError>> {
            if (closed) {
              return Result.err({ code: "EINVAL", message: "AudioStream.stop: stream is closed" });
            }
            if (!ownsContext || offline) {
              return Result.ok(undefined);
            }
            const res = await js.tryAsync(async () => {
              const suspendFn = ctx.suspend;
              if (typeof suspendFn === "function") {
                await suspendFn.call(ctx);
              }
            });
            return res.kind === "err" ? Result.err(errorToIoError(res.error)) : Result.ok(undefined);
          },
          close,
          async [Symbol.asyncDispose](): Promise<void> {
            await close();
          },
        });
      },
    });

    return Result.ok(device);
  };

  return {
    __triadCapability: true,
    __triadAudio: true,

    async openDevice(config: AudioConfig): Promise<Result<AudioDevice, IoError>> {
      return await openWebDevice(config, "Audio.openDevice");
    },

    async openOutput<S>(
      config: AudioConfig,
      kernel: RtAudioKernel<S>,
      initialState: S,
    ): Promise<Result<AudioStream, IoError>> {
      const devRes = await openWebDevice(config, "Audio.openOutput");
      return await openOutputWithDevice(devRes, kernel, initialState, wrapOutputStream);
    },
  };
}
