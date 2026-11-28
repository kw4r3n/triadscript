// Node.js `worker_threads` host for TriadScript `Spawn` / `Port<S, R>` isolates.
// Uses static ESM worker bootstrap (no `new Function` / eval) compatible with both `triad test` and `triad build --target=node`.
import { MessageChannel, Worker, type TransferListItem } from "node:worker_threads";
import {
  Trap,
  trap,
  type Alloc,
  type Pos,
  type Port,
  type Spawn,
  type TrapCode,
} from "@triad/core";
import {
  createMessagePortTriadPort,
  getIsolateEntryMeta,
  packTransferMessage,
  reclaimTransferTokens,
  type ManagedTriadPort,
  type MessagePortLike,
  type TransferNativeInstance,
} from "@triad/core/internal";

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

interface WorkerTrapState {
  trap?: Trap;
  error?: Error;
  delivered: boolean;
}

interface TrackedWorker {
  readonly worker: Worker;
  readonly port: ManagedTriadPort<unknown, unknown>;
  readonly exitPromise: Promise<void>;
  exited: boolean;
}

interface WorkerControlMsg {
  readonly __triadDone?: true;
  readonly __triadArgsClaimed?: true;
  readonly __triadChildReclaimedNonC?: true;
  readonly __triadTrap?: { readonly code: TrapCode; readonly message: string; readonly pos?: Pos };
  readonly __triadError?: { readonly name: string; readonly message: string };
}

/**
 * Generates the static ESM Node worker bootstrap module (`__triad_worker.mjs` or `triad-worker.js`).
 * When `staticAppSpecifier` is provided (for `triad build --target=node`), statically imports the built app bundle;
 * otherwise dynamically imports the local `workerData.moduleUrl` emitted by `triad test`.
 */
export function renderNodeWorkerBootstrapModule(
  coreSpecifier: string,
  coreInternalSpecifier: string,
  staticAppSpecifier?: string,
): string {
  const staticImport = staticAppSpecifier
    ? `import * as __triadStaticApp from ${JSON.stringify(staticAppSpecifier)};`
    : "";
  const loadFnBlock = staticAppSpecifier
    ? [
        '    if (typeof __triadStaticApp.load === "function") {',
        "      await __triadStaticApp.load({ trapBusPtr: workerData.trapBusPtr ?? 0n, forceMessagePortRing: Boolean(workerData.forceMessagePortRing), containerIdBase: __containerIdBase });",
        "    }",
        "    fn = __triadStaticApp[workerData.exportName] ?? getIsolateEntryById(workerData.entryId);",
      ].join("\n")
    : [
        "    const mod = await import(workerData.moduleUrl);",
        "    fn = mod[workerData.exportName] ?? getIsolateEntryById(workerData.entryId);",
      ].join("\n");

  return [
    'import { threadId, workerData, parentPort } from "node:worker_threads";',
    `import { asTrap } from ${JSON.stringify(coreSpecifier)};`,
    `import { createHostAlloc, createMessagePortTriadPort, getActiveNativeInstance, getIsolateEntryById, reclaimTransferTokens, unpackTransferMessage } from ${JSON.stringify(coreInternalSpecifier)};`,
    ...(staticImport ? [staticImport] : []),
    "",
    "const __containerIdBase = (((((threadId > 0 ? threadId : 1) - 1) % 4095) + 1) << 20) >>> 0;",
    'globalThis[Symbol.for("triad.workerInit")] = {',
    "  trapBusPtr: workerData.trapBusPtr ?? 0n,",
    "  forceMessagePortRing: Boolean(workerData.forceMessagePortRing),",
    "  containerIdBase: __containerIdBase,",
    "};",
    "",
    "async function runIsolate() {",
    "  let port = null;",
    "  let argsUnpacked = false;",
    "  let checkTrapBus = () => {};",
    "  try {",
    "    let fn;",
    loadFnBlock,
    '    if (typeof fn !== "function") {',
    '      throw new Error(`Triad isolate entry not found: ${workerData.entryId ?? workerData.exportName}`);',
    "    }",
    "    const getInst = () => getActiveNativeInstance();",
    "    const inst = getInst();",
    '    const rawCheck = inst && typeof inst[Symbol.for("triad.checkTrapBus")] === "function" ? inst[Symbol.for("triad.checkTrapBus")] : null;',
    "    if (rawCheck) checkTrapBus = () => rawCheck();",
    "    port = createMessagePortTriadPort(workerData.childPort, { getInst, checkTrapBus });",
    "    parentPort?.postMessage({ __triadArgsClaimed: true });",
    "    const unpackedArgs = unpackTransferMessage(workerData.args, getInst(), (tok) =>",
    "      createMessagePortTriadPort(tok.port, { getInst, checkTrapBus, ...(tok.trapId !== undefined ? { trapId: tok.trapId } : {}) }),",
    "    );",
    "    argsUnpacked = true;",
    "    if (workerData.withAlloc) {",
    "      await fn(port, createHostAlloc(), ...unpackedArgs);",
    "    } else {",
    "      await fn(port, ...unpackedArgs);",
    "    }",
    "    checkTrapBus();",
    "    port.close();",
    "    parentPort?.postMessage({ __triadDone: true });",
    "  } catch (err) {",
    "    let reclaimMeta = {};",
    "    if (!argsUnpacked) {",
    "      const reclaimInst = getActiveNativeInstance();",
    "      try { reclaimTransferTokens(workerData.args, reclaimInst); } catch {}",
    "      reclaimMeta = reclaimInst ? { __triadArgsClaimed: true } : { __triadChildReclaimedNonC: true };",
    "    }",
    "    if (!port && workerData.childPort) {",
    "      port = createMessagePortTriadPort(workerData.childPort);",
    "    }",
    "    const t = asTrap(err);",
    "    if (t) {",
    "      port?.closeWithTrap(t);",
    "      parentPort?.postMessage({",
    "        ...reclaimMeta,",
    "        __triadTrap: { code: t.code, message: t.message, ...(t.pos ? { pos: t.pos } : {}) },",
    "      });",
    "    } else {",
    "      const e = err instanceof Error ? err : new Error(String(err));",
    "      port?.closeWithError(e);",
    "      parentPort?.postMessage({ ...reclaimMeta, __triadError: { name: e.name, message: e.message } });",
    "    }",
    "  }",
    "}",
    "",
    "void runIsolate();",
    "",
  ].join("\n");
}

/** Creates a Node `worker_threads`-backed `Spawn` host with trap propagation and graceful shutdown. */
export function createNodeSpawnHost(opts: NodeSpawnHostOptions): NodeSpawnHost {
  const workers: TrackedWorker[] = [];
  const trapStates: WorkerTrapState[] = [];
  const trapStateById = new Map<number, WorkerTrapState>();
  let nextTrapId = 1;
  const onTrapIdDelivered = (id: number): void => {
    const st = trapStateById.get(id);
    if (st) st.delivered = true;
  };
  const stopTimeoutMs = opts.stopTimeoutMs ?? 3000;

  const checkTrap = (): void => {
    opts.checkNativeTrapBus?.();
    for (let i = 0; i < trapStates.length; i++) {
      const st = trapStates[i]!;
      if (st.delivered) continue;
      if (st.trap) {
        st.delivered = true;
        throw st.trap;
      }
      if (st.error) {
        st.delivered = true;
        throw st.error;
      }
    }
  };

  const spawnIsolate = <S, R, Args extends readonly unknown[]>(
    withAlloc: boolean,
    entry: unknown,
    args: Args,
  ): Port<S, R> => {
    const meta = getIsolateEntryMeta(entry);
    if (!meta) {
      trap(
        "T006",
        "Spawn.isolate requires a statically registered top-level managed function",
      );
    }
    checkTrap();
    const inst = opts.getInst?.();
    const transferList: unknown[] = [];
    const packedArgs = packTransferMessage(args, transferList, inst) as unknown[];
    const { port1, port2 } = new MessageChannel();

    const wState: WorkerTrapState = { delivered: false };
    const trapId = nextTrapId++;
    trapStates.push(wState);
    trapStateById.set(trapId, wState);

    const parentPort = createMessagePortTriadPort<S, R>(port1 as unknown as MessagePortLike, {
      ...(opts.getInst ? { getInst: opts.getInst } : {}),
      checkTrapBus: checkTrap,
      trapId,
      onTrapIdDelivered,
      onExternalTrap(t) {
        if (!wState.trap) wState.trap = t;
      },
      onErrorDelivered() {
        wState.delivered = true;
      },
    });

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
        workerData: {
          moduleUrl: meta.moduleUrl,
          exportName: meta.exportName,
          entryId: meta.id,
          trapBusPtr: busPtr,
          forceMessagePortRing: Boolean(opts.forceMessagePortRing),
          withAlloc,
          args: packedArgs,
          childPort: port2,
        },
        transferList: [port2, ...transferList] as TransferListItem[],
      });
      } catch (err) {
        releaseBusOnce();
        reclaimTransferTokens(packedArgs, inst);
        parentPort.close();
        try {
          port2.close();
        } catch {
          // ignore
        }
        throw err;
      }

      let resolveExit!: () => void;
      const exitPromise = new Promise<void>((res) => {
        resolveExit = res;
      });
      const tracked: TrackedWorker = {
        worker,
        port: parentPort as ManagedTriadPort<unknown, unknown>,
        exitPromise,
        exited: false,
      };
      workers.push(tracked);

      let argsClaimedByChild = false;
      let childReclaimedNonC = false;
      worker.on("message", (msg: WorkerControlMsg) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.__triadArgsClaimed) argsClaimedByChild = true;
        if (msg.__triadChildReclaimedNonC) childReclaimedNonC = true;
        if (msg.__triadTrap) {
          const t = new Trap(msg.__triadTrap.code, msg.__triadTrap.message, msg.__triadTrap.pos);
          if (!wState.trap) wState.trap = t;
          parentPort.notifyPeerTrap(t);
        } else if (msg.__triadError) {
          const e = new Error(msg.__triadError.message);
          e.name = msg.__triadError.name;
          if (!wState.error) wState.error = e;
          parentPort.notifyPeerError(e);
        }
      });

      worker.on("error", (err: Error) => {
        if (!wState.error && !wState.trap) wState.error = err;
        parentPort.notifyPeerError(err);
      });

      worker.on("exit", (code: number) => {
        tracked.exited = true;
        if (!argsClaimedByChild) {
          try {
            reclaimTransferTokens(
              packedArgs,
              inst,
              childReclaimedNonC ? { cRingsOnly: true } : undefined,
            );
          } catch {
            // ignore
          }
        }
        releaseBusOnce();
        if (code !== 0 && !wState.trap && !wState.error) {
          const t = new Trap("T006", `Isolate worker exited with code ${code}`);
          wState.trap = t;
          parentPort.notifyPeerTrap(t);
        }
        parentPort.notifyPeerExited();
        resolveExit();
      });

      return parentPort;
  };

  const spawn: Spawn = {
    __triadCapability: true,
    __triadSpawn: true,
    isolate<S, R, Args extends readonly unknown[]>(
      entry: (port: Port<R, S>, ...args: Args) => void | Promise<void>,
      ...args: Args
    ): Port<S, R> {
      return spawnIsolate(false, entry, args);
    },
    isolateWithAlloc<S, R, Args extends readonly unknown[]>(
      _alloc: Alloc,
      entry: (port: Port<R, S>, alloc: Alloc, ...args: Args) => void | Promise<void>,
      ...args: Args
    ): Port<S, R> {
      return spawnIsolate(true, entry, args);
    },
  };

  const stop = async (): Promise<void> => {
    const active = workers.splice(0, workers.length);
    for (const w of active) {
      w.port.close();
    }
    const pending = active.filter((w) => !w.exited);
    if (pending.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(pending.map((w) => w.exitPromise)),
        new Promise<void>((res) => {
          timer = setTimeout(res, stopTimeoutMs);
        }),
      ]);
      if (timer !== undefined) clearTimeout(timer);
      await Promise.all(
        pending
          .filter((w) => !w.exited)
          .map((w) => w.worker.terminate().catch(() => undefined)),
      );
    }
    // Prune already-delivered trap states while preserving undelivered traps for the caller's checkTrap().
    for (let i = trapStates.length - 1; i >= 0; i--) {
      if (trapStates[i]!.delivered || (!trapStates[i]!.trap && !trapStates[i]!.error)) {
        trapStates.splice(i, 1);
      }
    }
    for (const [id, st] of trapStateById) {
      if (st.delivered || (!st.trap && !st.error)) trapStateById.delete(id);
    }
  };

  return { spawn, checkTrap, stop };
}
