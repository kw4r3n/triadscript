// Node.js `worker_threads` host for TriadScript `Spawn` / `Port<S, R>` isolates.
// Uses static ESM worker bootstrap (no `new Function` / eval) compatible with both `triad test` and `triad build --target=node`.
import { MessageChannel, Worker, type TransferListItem } from "node:worker_threads";
import type { Spawn } from "@kw4r3n/triad-core";
import {
  createHostSpawnController,
  type HostWorkerControlMsg,
  type MessagePortLike,
  type TransferNativeInstance,
} from "@kw4r3n/triad-core/internal";

export interface NodeSpawnHostOptions {
  /** `file://` URL to the generated static ESM worker bootstrap script (`__triad_worker.mjs` or `triad-worker.js`). */
  readonly workerUrl: string;
  /** Returns the active native/Wasm instance on the parent thread for handle packing/unpacking/reclaiming. */
  readonly getInst?: () => TransferNativeInstance | undefined;
  /** Returns the C `TriadTrapBus*` address (as BigInt) shared across worker threads, or `0n` for Wasm/JS. */
  readonly getTrapBusPtr?: () => bigint;
  /** Retains the parent's C `TriadTrapBus*` before spawning a worker and returns its address (`0n` for Wasm/JS). */
  readonly retainTrapBus?: () => bigint;
  /** Releases one retained reference to the parent's C `TriadTrapBus*` (on spawn failure or worker exit). */
  readonly releaseTrapBus?: () => void;
  /** Checks the parent's native `TriadTrapBus` (C backend) and throws any published trap. */
  readonly checkNativeTrapBus?: () => void;
  /** Forces non-COI credit-based `MessagePort` Ring transport in Wasm workers (for testing fallback paths). */
  readonly forceMessagePortRing?: boolean;
  /** Grace period (ms) before forcefully terminating lingering workers in `stop()`. Defaults to 3000ms. */
  readonly stopTimeoutMs?: number;
}

export interface NodeSpawnHost {
  readonly spawn: Spawn;
  readonly checkTrap: () => void;
  readonly stop: () => Promise<void>;
}

/**
 * Generates the static ESM Node worker bootstrap module (`__triad_worker.mjs`)
 * that dynamically imports `workerData.moduleUrl` emitted by `triad test`.
 */
export function renderNodeWorkerBootstrapModule(
  _coreSpecifier: string,
  coreInternalSpecifier: string,
): string {
  return [
    'import { threadId, workerData, parentPort } from "node:worker_threads";',
    `import { getIsolateEntryById, runWorkerIsolate } from ${JSON.stringify(coreInternalSpecifier)};`,
    "",
    "const __containerIdBase = (((((threadId > 0 ? threadId : 1) - 1) % 4095) + 1) << 20) >>> 0;",
    'globalThis[Symbol.for("triad.workerInit")] = {',
    "  trapBusPtr: workerData.trapBusPtr ?? 0n,",
    "  forceMessagePortRing: Boolean(workerData.forceMessagePortRing),",
    "  containerIdBase: __containerIdBase,",
    "};",
    "",
    "void runWorkerIsolate({",
    "  childPort: workerData.childPort,",
    "  args: workerData.args,",
    "  withAlloc: workerData.withAlloc,",
    "  entryId: workerData.entryId ?? workerData.exportName,",
    "  enableCheckTrapBus: true,",
    "  isNonCBorrowReclaim: true,",
    "  loadEntry: async () => {",
    "    const mod = await import(workerData.moduleUrl);",
    "    return mod[workerData.exportName] ?? getIsolateEntryById(workerData.entryId);",
    "  },",
    "  postControlMsg: (msg) => parentPort?.postMessage(msg),",
    "});",
    "",
  ].join("\n");
}

/** Creates a Node `worker_threads`-backed `Spawn` host with trap propagation and graceful shutdown. */
export function createNodeSpawnHost(opts: NodeSpawnHostOptions): NodeSpawnHost {
  return createHostSpawnController({
    ...(opts.getInst ? { getInst: opts.getInst } : {}),
    ...(opts.checkNativeTrapBus ? { checkNativeTrapBus: opts.checkNativeTrapBus } : {}),
    ...(opts.stopTimeoutMs !== undefined ? { stopTimeoutMs: opts.stopTimeoutMs } : {}),
    launch(req) {
      const { port1, port2 } = new MessageChannel();
      req.bindPort(port1 as unknown as MessagePortLike);

      let worker: Worker;
      let busRetained = false;
      const releaseBusOnce = (): void => {
        if (!busRetained) return;
        busRetained = false;
        opts.releaseTrapBus?.();
      };
      try {
        let busPtr = 0n;
        if (opts.retainTrapBus) {
          busPtr = opts.retainTrapBus();
          if (busPtr !== 0n) busRetained = true;
        } else {
          busPtr = opts.getTrapBusPtr?.() ?? 0n;
        }
        worker = new Worker(new URL(opts.workerUrl), {
          execArgv: [],
          workerData: {
            moduleUrl: req.meta.moduleUrl,
            exportName: req.meta.exportName,
            entryId: req.meta.id,
            trapBusPtr: busPtr,
            forceMessagePortRing: Boolean(opts.forceMessagePortRing),
            withAlloc: req.withAlloc,
            args: req.packedArgs,
            childPort: port2,
          },
          transferList: [port2, ...req.transferList] as TransferListItem[],
        });
      } catch (err) {
        releaseBusOnce();
        try {
          port2.close();
        } catch {
          // ignore
        }
        throw err;
      }

      let done = false;
      let resolveDone!: () => void;
      const donePromise = new Promise<void>((res) => {
        resolveDone = res;
      });

      worker.on("message", (msg: HostWorkerControlMsg) => {
        if (msg && typeof msg === "object") req.onControlMsg(msg);
      });
      worker.on("error", (err: Error) => {
        req.onWorkerError(err);
      });
      worker.on("exit", (code: number) => {
        done = true;
        releaseBusOnce();
        req.onWorkerExit(code);
        resolveDone();
      });

      return {
        donePromise,
        isDone: () => done,
        async terminate() {
          await worker.terminate();
        },
      };
    },
  });
}
