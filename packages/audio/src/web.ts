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
  normalizeAudioConfig,
  resolveAudioInitialState,
  type Audio,
  type AudioConfig,
  type AudioInitialState,
  type AudioStream,
  type NormalizedAudioConfig,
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

  return {
    __triadCapability: true,
    __triadAudio: true,

    async openOutput<S>(
      config: AudioConfig,
      kernel: RtAudioKernel<S>,
      initialState: AudioInitialState<S>,
    ): Promise<Result<AudioStream, IoError>> {
      if (!workletHost || typeof workletHost.createWorkletNode !== "function") {
        return Result.err({
          code: "ENOTSUP",
          message: "Audio.openOutput: host.audioWorklet is unavailable",
        });
      }

      const cfgRes = normalizeAudioConfig(config, "Audio.openOutput");
      if (cfgRes.kind === "err") return cfgRes;
      const { sampleRate, channels } = cfgRes.value;

      const hasCallerContext = opts !== undefined && opts.context !== undefined;
      const ownsContext = !hasCallerContext;
      let ctx: WebAudioContextLike;

      if (hasCallerContext) {
        if (opts.context === null || typeof opts.context !== "object") {
          return Result.err({
            code: "EINVAL",
            message: "Audio.openOutput: options.context must be an AudioContext-like object",
          });
        }
        ctx = opts.context as WebAudioContextLike;
      } else {
        const ctxRes = js.try<Result<WebAudioContextLike, IoError>>(() => {
          const ctor = (globalThis as unknown as WebAudioGlobalLike).AudioContext;
          if (typeof ctor !== "function") {
            return Result.err({
              code: "ENOTSUP",
              message: "Audio.openOutput: global AudioContext is unavailable",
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
      const resolvedCfg: NormalizedAudioConfig = {
        sampleRate: actualSampleRate,
        channels,
        ...(cfgRes.value.bufferFrames !== undefined
          ? { bufferFrames: cfgRes.value.bufferFrames }
          : {}),
      };

      let state: S;
      try {
        state = resolveAudioInitialState(initialState, resolvedCfg);
      } catch (e) {
        await closeOwnedContext();
        if (isTrap(e)) throw e;
        return Result.err(errorToIoError(e));
      }

      const workletOpts: RtAudioWorkletOptions = {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [channels],
      };

      let nodeRes: Result<RtAudioWorkletNodeHandle, JsError>;
      try {
        nodeRes = await js.tryAsync(
          async () => await workletHost.createWorkletNode(ctx, kernel, state, workletOpts),
        );
      } catch (e) {
        await closeOwnedContext();
        throw e;
      }

      if (nodeRes.kind === "err") {
        await closeOwnedContext();
        return Result.err(errorToIoError(nodeRes.error));
      }

      const node = nodeRes.value;

      const teardown = async (shouldDisconnect: boolean): Promise<void> => {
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
        try {
          await closeOwnedContext();
        } catch (e) {
          if (pendingTrap === undefined) pendingTrap = e;
        }
        if (pendingTrap !== undefined) {
          throw pendingTrap;
        }
      };

      if (connectDestination) {
        let connRes: Result<unknown, JsError>;
        try {
          connRes = js.try(() => node.connect(ctx.destination));
        } catch (e) {
          await teardown(false);
          throw e;
        }
        if (connRes.kind === "err") {
          await teardown(false);
          return Result.err(errorToIoError(connRes.error));
        }
      }

      const offline = isOfflineContext(ctx);
      let closed = false;
      let closePromise: Promise<void> | undefined;

      const close = (): Promise<void> => {
        if (closePromise !== undefined) return closePromise;
        closed = true;
        closePromise = teardown(true);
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
  };
}
