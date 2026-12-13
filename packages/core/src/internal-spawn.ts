// Internal `Spawn` / `FakeSpawn` runtime and shared parent/worker isolate coordinators.
import type { Alloc, FakeSpawn, Port, Spawn } from "./index.ts";
import { Trap, asTrap, hostGlobals, trap, type Pos, type TrapCode } from "./trap.ts";
import {
  FifoQueue,
  PACK_PORT_SYMBOL,
  createHostAlloc,
  createMessagePortTriadPort,
  getActiveNativeInstance,
  getIsolateEntryMeta,
  packTransferMessage,
  reclaimTransferTokens,
  unpackTransferMessage,
  type IsolateEntryMeta,
  type ManagedTriadPort,
  type MessagePortLike,
  type MessagePortTriadPortOptions,
  type PackedPortToken,
  type TransferNativeInstance,
} from "./internal-transfer.ts";

export function createFakeSpawnImpl(): FakeSpawn {
  interface FakePortWaiter {
    readonly resolve: (v: unknown) => void;
    readonly reject: (e: unknown) => void;
    readonly trackIsolateSuspend: boolean;
  }

  interface FakePortState {
    readonly queue: FifoQueue<unknown>;
    readonly waiters: FifoQueue<FakePortWaiter>;
    closed: boolean;
    peer: FakePortState;
    pendingError: { readonly value: unknown } | undefined;
    close(): void;
  }

  const closeFakePortState = (st: FakePortState): void => {
    if (st.closed) return;
    st.closed = true;
    while (st.queue.size > 0) {
      reclaimTransferTokens(st.queue.shift());
    }
    while (st.waiters.size > 0) {
      st.waiters.shift()!.resolve(undefined);
    }
    const peer = st.peer;
    if (peer.queue.size === 0) {
      while (peer.waiters.size > 0) {
        const w = peer.waiters.shift()!;
        if (peer.pendingError) {
          const err = peer.pendingError.value;
          peer.pendingError = undefined;
          errorPorts.delete(peer);
          w.reject(err);
        } else {
          w.resolve(undefined);
        }
      }
    }
  };

  const allPorts = new Set<FakePortState>();
  const runningTasks = new Set<Promise<void>>();
  const errorPorts = new Set<FakePortState>();
  let runnableIsolates = 0;
  let pendingScheduledStarts = 0;
  let deadlockCheckScheduled = false;

  const scheduleTurn = (cb: () => void): void => {
    if (typeof hostGlobals.setImmediate === "function") {
      hostGlobals.setImmediate(cb);
    } else if (typeof hostGlobals.setTimeout === "function") {
      hostGlobals.setTimeout(cb, 0);
    } else {
      void Promise.resolve().then(cb);
    }
  };

  const checkDeadlock = (): void => {
    deadlockCheckScheduled = false;
    if (pendingScheduledStarts > 0 || runnableIsolates > 0) return;
    let hasParentWaiter = false;
    for (const p of allPorts) {
      if (p.queue.size > 0 && p.waiters.size > 0) return;
      if (p.waiters.some((w) => !w.trackIsolateSuspend)) hasParentWaiter = true;
    }
    // Only declare deadlock when the parent itself is blocked on Port.recv() (avoid false T006 while parent awaits timers/I/O).
    if (!hasParentWaiter) return;
    const dlTrap = new Trap("T006", "FakeSpawn deadlock: all isolates are blocked waiting on Port.recv()");
    for (const p of allPorts) {
      p.closed = true;
      while (p.queue.size > 0) {
        reclaimTransferTokens(p.queue.shift());
      }
      while (p.waiters.size > 0) {
        p.waiters.shift()!.reject(dlTrap);
      }
    }
  };

  const scheduleDeadlockCheck = (): void => {
    if (deadlockCheckScheduled) return;
    deadlockCheckScheduled = true;
    scheduleTurn(checkDeadlock);
  };

  const clonePlainOrPack = (v: unknown): unknown => packTransferMessage(v, [], undefined, true);

  const makePortHandle = <S, R>(st: FakePortState, trackIsolateSuspend = false): Port<S, R> => {
    let movedOut = false;
    const handle: Port<S, R> = {
      send(msg: S): void {
        if (movedOut) trap("T008", "use of moved Port");
        if (st.closed) trap("T008", "send on closed Port");
        const packed = clonePlainOrPack(msg);
        const peer = st.peer;
        if (peer.closed) {
          reclaimTransferTokens(packed);
          return;
        }
        if (peer.waiters.size > 0) {
          const w = peer.waiters.shift()!;
          try {
            w.resolve(
              unpackTransferMessage(packed, undefined, (tok) =>
                makePortHandle(tok.port as FakePortState, w.trackIsolateSuspend),
              ),
            );
          } catch (err) {
            reclaimTransferTokens(packed);
            w.reject(err);
          }
        } else {
          peer.queue.push(packed);
        }
      },
      async recv(): Promise<R | undefined> {
        if (movedOut) trap("T008", "use of moved Port");
        if (st.queue.size > 0) {
          const raw = st.queue.shift();
          if (st.closed) {
            reclaimTransferTokens(raw);
            return undefined;
          }
          return unpackTransferMessage(raw, undefined, (tok) =>
            makePortHandle(tok.port as FakePortState, trackIsolateSuspend),
          ) as R;
        }
        if (st.pendingError) {
          const err = st.pendingError.value;
          st.pendingError = undefined;
          errorPorts.delete(st);
          throw err;
        }
        if (st.peer.closed || st.closed) return undefined;
        if (trackIsolateSuspend) runnableIsolates--;
        try {
          return await new Promise<R | undefined>((resolve, reject) => {
            st.waiters.push({
              resolve: resolve as (v: unknown) => void,
              reject,
              trackIsolateSuspend,
            });
            scheduleDeadlockCheck();
          });
        } finally {
          if (trackIsolateSuspend) runnableIsolates++;
        }
      },
      close(): void {
        if (movedOut) return;
        closeFakePortState(st);
      },
      dispose(): void {
        this.close();
      },
      [Symbol.dispose](): void {
        this.close();
      },
    };
    Object.defineProperty(handle, PACK_PORT_SYMBOL, {
      value: (_transferList: unknown[]): PackedPortToken => {
        if (movedOut) trap("T008", "use of moved Port");
        if (st.closed) trap("T008", "cannot transfer closed Port");
        if (st.queue.size > 0 || st.waiters.size > 0) {
          trap("T008", "cannot transfer Port with pending unread messages or active recv()");
        }
        movedOut = true;
        return { __triadPackedPort: true, port: st };
      },
      enumerable: false,
    });
    return handle;
  };

  const makePair = <S, R>(): { readonly parent: Port<S, R>; readonly child: Port<R, S>; readonly parentSt: FakePortState; readonly childSt: FakePortState } => {
    const parentSt = {
      queue: new FifoQueue<unknown>(),
      waiters: new FifoQueue<FakePortWaiter>(),
      closed: false,
      pendingError: undefined,
      close() { closeFakePortState(parentSt); },
    } as unknown as FakePortState;
    const childSt = {
      queue: new FifoQueue<unknown>(),
      waiters: new FifoQueue<FakePortWaiter>(),
      closed: false,
      pendingError: undefined,
      close() { closeFakePortState(childSt); },
    } as unknown as FakePortState;
    parentSt.peer = childSt;
    childSt.peer = parentSt;
    allPorts.add(parentSt);
    allPorts.add(childSt);
    return {
      parent: makePortHandle<S, R>(parentSt, false),
      child: makePortHandle<R, S>(childSt, true),
      parentSt,
      childSt,
    };
  };

  let stopped = false;

  const spawnEntry = <S, R, Args extends readonly unknown[]>(
    runEntry: (child: Port<R, S>, unpackedArgs: Args) => Promise<void> | void,
    args: Args,
  ): Port<S, R> => {
    if (stopped) {
      trap("T008", "cannot spawn isolate on stopped Spawn host");
    }
    // Pack all args in a single call so partial failure on arg[i] reclaims earlier packed rings/ports.
    const packedArgs = clonePlainOrPack(args) as unknown[];
    const { parent, child, parentSt, childSt } = makePair<S, R>();
    pendingScheduledStarts++;
    const task = new Promise<void>((resolveTask) => {
      void Promise.resolve().then(async () => {
        pendingScheduledStarts--;
        runnableIsolates++;
        try {
          // Unpack all args in a single call so partial failure disposes earlier unpacked handles and reclaims remaining tokens.
          const unpackedArgs = unpackTransferMessage(packedArgs, undefined, (tok) =>
            makePortHandle(tok.port as FakePortState, true),
          ) as Args;
          await runEntry(child, unpackedArgs);
        } catch (err) {
          const t = asTrap(err);
          const storedErr = t ?? err;
          if (parentSt.waiters.size > 0) {
            while (parentSt.waiters.size > 0) {
              parentSt.waiters.shift()!.reject(storedErr);
            }
          } else {
            parentSt.pendingError = { value: storedErr };
            errorPorts.add(parentSt);
          }
        } finally {
          runnableIsolates--;
          childSt.closed = true;
          while (childSt.queue.size > 0) {
            reclaimTransferTokens(childSt.queue.shift());
          }
          if (parentSt.queue.size === 0) {
            while (parentSt.waiters.size > 0) {
              const w = parentSt.waiters.shift()!;
              if (parentSt.pendingError) {
                const e = parentSt.pendingError.value;
                parentSt.pendingError = undefined;
                errorPorts.delete(parentSt);
                w.reject(e);
              } else {
                w.resolve(undefined);
              }
            }
          }
          scheduleDeadlockCheck();
          resolveTask();
        }
      });
    });
    runningTasks.add(task);
    void task.finally(() => {
      runningTasks.delete(task);
    });
    return parent;
  };

  const close = async (): Promise<void> => {
    stopped = true;
    for (const p of allPorts) {
      p.closed = true;
      while (p.queue.size > 0) {
        reclaimTransferTokens(p.queue.shift());
      }
      while (p.waiters.size > 0) {
        p.waiters.shift()!.resolve(undefined);
      }
    }
    await Promise.all([...runningTasks]);
    allPorts.clear();
    if (errorPorts.size > 0) {
      let firstErr: { value: unknown } | undefined;
      for (const p of errorPorts) {
        if (p.pendingError) {
          if (!firstErr) firstErr = p.pendingError;
          p.pendingError = undefined;
        }
      }
      errorPorts.clear();
      if (firstErr) throw firstErr.value;
    }
  };

  return {
    __triadCapability: true,
    __triadSpawn: true,
    isolate<S, R, Args extends readonly unknown[]>(
      entry: (port: Port<R, S>, ...args: Args) => Promise<void> | void,
      ...args: Args
    ): Port<S, R> {
      return spawnEntry((child, unpackedArgs) => entry(child, ...unpackedArgs), args);
    },
    isolateWithAlloc<S, R, Args extends readonly unknown[]>(
      _alloc: Alloc,
      entry: (port: Port<R, S>, alloc: Alloc, ...args: Args) => Promise<void> | void,
      ...args: Args
    ): Port<S, R> {
      return spawnEntry(
        (child, unpackedArgs) => entry(child, createHostAlloc(), ...unpackedArgs),
        args,
      );
    },
    close,
    stop: close,
    async [Symbol.asyncDispose](): Promise<void> {
      await close();
    },
  };
}

export interface HostWorkerControlMsg {
  readonly __triadDone?: true;
  readonly __triadArgsClaimed?: true;
  readonly __triadChildReclaimedNonC?: true;
  readonly __triadTrap?: { readonly code: TrapCode; readonly message: string; readonly pos?: Pos };
  readonly __triadError?: { readonly name: string; readonly message: string };
}

export interface HostSpawnLaunchRequest {
  readonly meta: IsolateEntryMeta;
  readonly withAlloc: boolean;
  readonly packedArgs: unknown[];
  readonly transferList: unknown[];
  readonly bindPort: (rawPort: MessagePortLike) => ManagedTriadPort<unknown, unknown>;
  readonly onControlMsg: (msg: HostWorkerControlMsg) => void;
  readonly onWorkerError: (err: Error) => void;
  readonly onWorkerExit: (code: number) => void;
}

export interface HostSpawnWorkerHandle {
  readonly donePromise: Promise<void>;
  readonly isDone: () => boolean;
  readonly terminate: () => Promise<void>;
}

export interface HostSpawnDriver {
  readonly getInst?: () => TransferNativeInstance | undefined;
  readonly checkNativeTrapBus?: () => void;
  readonly stopTimeoutMs?: number;
  readonly launch: (req: HostSpawnLaunchRequest) => HostSpawnWorkerHandle;
}

export interface HostSpawnController {
  readonly spawn: Spawn;
  readonly checkTrap: () => void;
  readonly stop: () => Promise<void>;
}

interface WorkerTrapState {
  readonly id: number;
  trap?: Trap;
  error?: Error;
  delivered: boolean;
}

/** Shared parent-side Spawn coordinator for Node `worker_threads` and Browser Web Workers. */
export function createHostSpawnController(driver: HostSpawnDriver): HostSpawnController {
  interface TrackedHandle {
    readonly port: ManagedTriadPort<unknown, unknown>;
    readonly handle: HostSpawnWorkerHandle;
  }
  const workers: TrackedHandle[] = [];
  const trapStates: WorkerTrapState[] = [];
  const trapStateById = new Map<number, WorkerTrapState>();
  let nextTrapId = 1;
  let stopped = false;
  const stopTimeoutMs = driver.stopTimeoutMs ?? 3000;

  const removeTrapState = (st: WorkerTrapState): void => {
    trapStateById.delete(st.id);
    const idx = trapStates.indexOf(st);
    if (idx !== -1) trapStates.splice(idx, 1);
  };
  const onTrapIdDelivered = (id: number): void => {
    const st = trapStateById.get(id);
    if (st) {
      st.delivered = true;
      removeTrapState(st);
    }
  };

  const checkTrap = (): void => {
    driver.checkNativeTrapBus?.();
    for (let i = 0; i < trapStates.length; i++) {
      const st = trapStates[i]!;
      if (st.delivered) {
        trapStates.splice(i, 1);
        i--;
        trapStateById.delete(st.id);
        continue;
      }
      if (st.trap) {
        st.delivered = true;
        removeTrapState(st);
        throw st.trap;
      }
      if (st.error) {
        st.delivered = true;
        removeTrapState(st);
        throw st.error;
      }
    }
  };

  const spawnIsolate = <S, R, Args extends readonly unknown[]>(
    withAlloc: boolean,
    entry: unknown,
    args: Args,
  ): Port<S, R> => {
    if (stopped) {
      trap("T008", "cannot spawn isolate on stopped Spawn host");
    }
    const meta = getIsolateEntryMeta(entry);
    if (!meta) {
      trap(
        "T006",
        "Spawn.isolate requires a statically registered top-level managed function",
      );
    }
    checkTrap();
    const inst = driver.getInst?.();
    const transferList: unknown[] = [];
    const packedArgs = packTransferMessage(args, transferList, inst) as unknown[];
    const trapId = nextTrapId++;
    const wState: WorkerTrapState = { id: trapId, delivered: false };
    let boundPort: ManagedTriadPort<unknown, unknown> | undefined;
    let tracked: TrackedHandle | undefined;
    let argsClaimed = false;
    let childReclaimedNonC = false;
    let argsReclaimed = false;
    let doneReceived = false;

    const reclaimArgsOnce = (): void => {
      if (argsClaimed || argsReclaimed) return;
      argsReclaimed = true;
      try {
        reclaimTransferTokens(
          packedArgs,
          inst,
          childReclaimedNonC ? { cRingsOnly: true } : undefined,
        );
      } catch {
        // ignore reclaim failures during teardown
      }
    };

    const bindPort = (rawPort: MessagePortLike): ManagedTriadPort<unknown, unknown> => {
      boundPort = createMessagePortTriadPort<unknown, unknown>(rawPort, {
        ...(driver.getInst ? { getInst: driver.getInst } : {}),
        checkTrapBus: checkTrap,
        trapId,
        onTrapIdDelivered,
        onExternalTrap(t) {
          if (!wState.trap) wState.trap = t;
        },
        onErrorDelivered() {
          wState.delivered = true;
          removeTrapState(wState);
        },
      });
      return boundPort;
    };

    let handle: HostSpawnWorkerHandle;
    try {
      handle = driver.launch({
        meta,
        withAlloc,
        packedArgs,
        transferList,
        bindPort,
        onControlMsg(msg) {
          if (msg.__triadArgsClaimed) argsClaimed = true;
          if (msg.__triadChildReclaimedNonC) childReclaimedNonC = true;
          if (msg.__triadDone) doneReceived = true;
          if (msg.__triadTrap) {
            const t = new Trap(msg.__triadTrap.code, msg.__triadTrap.message, msg.__triadTrap.pos);
            if (!wState.trap) wState.trap = t;
            boundPort?.notifyPeerTrap(t);
          } else if (msg.__triadError) {
            const e = new Error(msg.__triadError.message);
            e.name = msg.__triadError.name;
            if (!wState.error) wState.error = e;
            boundPort?.notifyPeerError(e);
          }
        },
        onWorkerError(err) {
          if (!wState.error && !wState.trap) wState.error = err;
          boundPort?.notifyPeerError(err);
        },
        onWorkerExit(code) {
          if (tracked) {
            const wi = workers.indexOf(tracked);
            if (wi !== -1) workers.splice(wi, 1);
          }
          reclaimArgsOnce();
          if (code !== 0 && !wState.trap && !wState.error) {
            const t = new Trap("T006", `Isolate worker exited with code ${code}`);
            wState.trap = t;
            boundPort?.notifyPeerTrap(t);
          }
          if (code === 0 && !wState.trap && !wState.error) {
            removeTrapState(wState);
          }
          if (!doneReceived || code !== 0) {
            boundPort?.notifyPeerExited();
          }
        },
      });
    } catch (err) {
      reclaimTransferTokens(packedArgs, inst);
      if (boundPort) {
        try {
          boundPort.close();
        } catch {
          // ignore
        }
      }
      throw err;
    }

    if (!boundPort) {
      throw new Error("HostSpawnDriver.launch() must call req.bindPort(rawPort)");
    }
    trapStates.push(wState);
    trapStateById.set(trapId, wState);
    tracked = { port: boundPort, handle };
    workers.push(tracked);
    return boundPort as Port<S, R>;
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
    stopped = true;
    const active = workers.splice(0, workers.length);
    for (const w of active) {
      w.port.close();
    }
    const pending = active.filter((w) => !w.handle.isDone());
    if (pending.length > 0) {
      if (typeof hostGlobals.setTimeout === "function") {
        let timer: unknown;
        await Promise.race([
          Promise.all(pending.map((w) => w.handle.donePromise)),
          new Promise<void>((res) => {
            timer = hostGlobals.setTimeout!(res, stopTimeoutMs);
          }),
        ]);
        if (timer !== undefined) hostGlobals.clearTimeout?.(timer);
      }
      await Promise.all(
        pending
          .filter((w) => !w.handle.isDone())
          .map((w) => w.handle.terminate().catch(() => undefined)),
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

const CHECK_TRAP_BUS_SYMBOL = Symbol.for("triad.checkTrapBus");

export interface WorkerIsolateRunOptions {
  readonly childPort: MessagePortLike | undefined;
  readonly args: unknown[];
  readonly withAlloc?: boolean;
  readonly entryId?: string;
  readonly loadRuntime?: () => Promise<{ readonly stop: () => Promise<void> } | undefined>;
  readonly loadEntry: () =>
    | Promise<((...args: unknown[]) => unknown) | undefined>
    | ((...args: unknown[]) => unknown)
    | undefined;
  readonly enableCheckTrapBus?: boolean;
  readonly isNonCBorrowReclaim?: boolean;
  readonly postControlMsg: (msg: HostWorkerControlMsg) => void;
}

/** Shared worker-side isolate execution & teardown loop for Node and Browser workers. */
export async function runWorkerIsolate(opts: WorkerIsolateRunOptions): Promise<void> {
  let loaded: { readonly stop: () => Promise<void> } | undefined;
  let port: ManagedTriadPort<unknown, unknown> | undefined;
  let argsUnpacked = false;
  let checkTrapBus: (() => void) | undefined = opts.enableCheckTrapBus ? () => {} : undefined;
  try {
    if (opts.loadRuntime) {
      loaded = await opts.loadRuntime();
    }
    const fn = await opts.loadEntry();
    if (typeof fn !== "function") {
      throw new Error(`Triad isolate entry not found: ${opts.entryId ?? "unknown"}`);
    }
    const getInst = (): TransferNativeInstance | undefined => getActiveNativeInstance();
    const inst = getInst();
    if (opts.enableCheckTrapBus) {
      const rawCheck = inst?.[CHECK_TRAP_BUS_SYMBOL];
      if (typeof rawCheck === "function") checkTrapBus = () => (rawCheck as () => void)();
    }
    const makePortOpts = (trapId?: number): MessagePortTriadPortOptions => ({
      getInst,
      ...(checkTrapBus ? { checkTrapBus } : {}),
      ...(trapId !== undefined ? { trapId } : {}),
    });
    if (!opts.childPort) {
      throw new Error("Triad isolate worker missing childPort");
    }
    port = createMessagePortTriadPort(opts.childPort, makePortOpts());
    opts.postControlMsg({ __triadArgsClaimed: true });
    const unpackedArgs = unpackTransferMessage(opts.args, inst, (tok) =>
      createMessagePortTriadPort(tok.port as MessagePortLike, makePortOpts(tok.trapId)),
    ) as unknown[];
    argsUnpacked = true;
    if (opts.withAlloc) {
      await fn(port, createHostAlloc(), ...unpackedArgs);
    } else {
      await fn(port, ...unpackedArgs);
    }
    checkTrapBus?.();
    if (loaded) {
      const l = loaded;
      loaded = undefined;
      await l.stop();
    }
    port.close();
    opts.postControlMsg({ __triadDone: true });
  } catch (err) {
    let reclaimMeta: HostWorkerControlMsg = {};
    if (!argsUnpacked) {
      const reclaimInst = getActiveNativeInstance();
      try {
        reclaimTransferTokens(opts.args, reclaimInst);
      } catch {
        // ignore reclaim failures during error teardown
      }
      reclaimMeta =
        opts.isNonCBorrowReclaim && !reclaimInst
          ? { __triadChildReclaimedNonC: true }
          : { __triadArgsClaimed: true };
    }
    if (loaded) {
      const l = loaded;
      loaded = undefined;
      try {
        await l.stop();
      } catch {
        // preserve original isolate failure
      }
    }
    if (!port && opts.childPort) {
      port = createMessagePortTriadPort(opts.childPort);
    }
    const t = asTrap(err);
    if (t) {
      port?.closeWithTrap(t);
      opts.postControlMsg({
        ...reclaimMeta,
        __triadTrap: { code: t.code, message: t.message, ...(t.pos ? { pos: t.pos } : {}) },
      });
    } else {
      const e = err instanceof Error ? err : new Error(String(err));
      port?.closeWithError(e);
      opts.postControlMsg({
        ...reclaimMeta,
        __triadError: { name: e.name, message: e.message },
      });
    }
  }
}
