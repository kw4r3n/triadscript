// Stage 3E: `triad build --target=browser [--backend=wasm] [--mode=lib] [-o <dir>]`
// Emits pure ESM browser bundles with ZERO `node:*` imports and ZERO host absolute paths:
// - `app.js` (`await load(opts?) -> { exports, createHostCaps, stop, workletUrl, createWorkletNode }`)
// - `triad-worker.js` (static ESM Web Worker supporting both COI SAB & non-COI credit-based MessagePort rings)
// - `triad-worklet.js` (AudioWorkletProcessor running Wasm `rtAudioKernel<S>` + COI/non-COI Ring<T>)
// - `module.wasm` (freestanding Wasm binary when strict/rt functions exist)
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { build, type Plugin } from "esbuild";
import { rangeOfNode } from "./ast-utils.ts";
import {
  buildNodeLibrary,
  emitBuildManagedGraph,
  installBuildOutputs,
  prepareBuildContext,
  type BuildProjectOptions,
  type BuildProjectResult,
} from "./build-node.ts";
import { dedupeDiagnostics, type Diagnostic } from "./diagnostics.ts";
import { emitWasmBundle } from "./emit-c-wasm.ts";
import { collectModuleSpecifiers } from "./emit-managed.ts";
import { createTsSession, safeRealpath } from "./ts-host.ts";
import { buildWasmBinary } from "./wasm-build.ts";

function renderBrowserSpawnHelper(): string {
  return [
    "let __nextBrowserRealmId = 0;",
    "function __allocBrowserContainerIdBase() {",
    "  __nextBrowserRealmId = (__nextBrowserRealmId % 4095) + 1;",
    "  return (__nextBrowserRealmId << 20) >>> 0;",
    "}",
    "function createBrowserSpawnHost(opts) {",
    "  const workers = [];",
    "  const trapStates = [];",
    "  const trapStateById = new Map();",
    "  let nextTrapId = 1;",
    "  let stopped = false;",
    "  const removeWorker = (tracked) => {",
    "    const wi = workers.indexOf(tracked);",
    "    if (wi !== -1) workers.splice(wi, 1);",
    "  };",
    "  const removeTrapState = (st) => {",
    "    trapStateById.delete(st.id);",
    "    const ti = trapStates.indexOf(st);",
    "    if (ti !== -1) trapStates.splice(ti, 1);",
    "  };",
    "  const onTrapIdDelivered = (id) => {",
    "    const st = trapStateById.get(id);",
    "    if (st) { st.delivered = true; removeTrapState(st); }",
    "  };",
    "  const checkTrap = () => {",
    "    for (let i = 0; i < trapStates.length; i++) {",
    "      const st = trapStates[i];",
    "      if (st.delivered) { trapStates.splice(i, 1); i--; trapStateById.delete(st.id); continue; }",
    "      if (st.trap) { st.delivered = true; removeTrapState(st); throw st.trap; }",
    "      if (st.error) { st.delivered = true; removeTrapState(st); throw st.error; }",
    "    }",
    "  };",
    "  const spawnIsolate = (withAlloc, entry, args) => {",
    "    if (stopped) {",
    '      trap("T008", "cannot spawn isolate on stopped Spawn host");',
    "    }",
    "    const meta = getIsolateEntryMeta(entry);",
    "    if (!meta) {",
    '      trap("T006", "Spawn.isolate requires a statically registered top-level managed function");',
    "    }",
    "    checkTrap();",
    "    const inst = opts.getInst ? opts.getInst() : undefined;",
    "    const transferList = [];",
    "    const packedArgs = packTransferMessage(args, transferList, inst);",
    "    const trapId = nextTrapId++;",
    "    const wState = { id: trapId, trap: undefined, error: undefined, delivered: false };",
    "    let mc;",
    "    let parentPort;",
    "    let worker;",
    "    let tracked;",
    "    try {",
    "      mc = new MessageChannel();",
    "      parentPort = createMessagePortTriadPort(mc.port1, {",
    "        getInst: opts.getInst,",
    "        checkTrapBus: checkTrap,",
    "        trapId,",
    "        onTrapIdDelivered,",
    "        onExternalTrap(t) { if (!wState.trap) wState.trap = t; },",
    "        onErrorDelivered() { wState.delivered = true; removeTrapState(wState); },",
    "      });",
    '      worker = new Worker(opts.workerUrl, { type: "module" });',
    "      let resolveDone;",
    "      const donePromise = new Promise((r) => { resolveDone = r; });",
    "      let argsClaimedByChild = false;",
    "      let reclaimed = false;",
    "      const reclaimIfUnclaimed = () => {",
    "        if (argsClaimedByChild || reclaimed) return;",
    "        reclaimed = true;",
    "        try { reclaimTransferTokens(packedArgs, inst); } catch {}",
    "      };",
    "      tracked = { worker, port: parentPort, donePromise, done: false, reclaimIfUnclaimed };",
    '      worker.addEventListener("message", (ev) => {',
    "        const msg = ev.data;",
    '        if (!msg || typeof msg !== "object") return;',
    "        if (msg.__triadArgsClaimed) argsClaimedByChild = true;",
    "        if (msg.__triadDone) {",
    "          reclaimIfUnclaimed();",
    "          tracked.done = true;",
    "          removeWorker(tracked);",
    "          if (!wState.trap && !wState.error) removeTrapState(wState);",
    "          worker.terminate();",
    "          resolveDone();",
    "        } else if (msg.__triadTrap) {",
    "          reclaimIfUnclaimed();",
    "          const t = new Trap(msg.__triadTrap.code, msg.__triadTrap.message, msg.__triadTrap.pos);",
    "          if (!wState.trap) wState.trap = t;",
    "          parentPort.notifyPeerTrap(t);",
    "          tracked.done = true;",
    "          removeWorker(tracked);",
    "          worker.terminate();",
    "          resolveDone();",
    "        } else if (msg.__triadError) {",
    "          reclaimIfUnclaimed();",
    "          const e = new Error(msg.__triadError.message);",
    "          e.name = msg.__triadError.name;",
    "          if (!wState.error) wState.error = e;",
    "          parentPort.notifyPeerError(e);",
    "          tracked.done = true;",
    "          removeWorker(tracked);",
    "          worker.terminate();",
    "          resolveDone();",
    "        }",
    "      });",
    '      worker.addEventListener("error", (ev) => {',
    "        reclaimIfUnclaimed();",
    '        const e = new Error(ev.message || "Browser isolate worker error");',
    "        if (!wState.error && !wState.trap) wState.error = e;",
    "        parentPort.notifyPeerError(e);",
    "        tracked.done = true;",
    "        removeWorker(tracked);",
    "        worker.terminate();",
    "        resolveDone();",
    "      });",
    "      const wasmCopy = opts.getWasmBytes ? opts.getWasmBytes() : null;",
    "      worker.postMessage(",
    "        {",
    "          __triadInit: true,",
    "          entryId: meta.id,",
    "          wasmBytes: wasmCopy,",
    "          forceMessagePortRing: Boolean(opts.forceMessagePortRing),",
    "          containerIdBase: __allocBrowserContainerIdBase(),",
    "          withAlloc,",
    "          args: packedArgs,",
    "          childPort: mc.port2,",
    "        },",
    "        [mc.port2, ...transferList],",
    "      );",
    "    } catch (err) {",
    "      reclaimTransferTokens(packedArgs, inst);",
    "      if (parentPort) {",
    "        try { parentPort.close(); } catch {}",
    "      } else if (mc) {",
    "        try { mc.port1.close(); } catch {}",
    "      }",
    "      if (mc) {",
    "        try { mc.port2.close(); } catch {}",
    "      }",
    "      if (worker) {",
    "        try { worker.terminate(); } catch {}",
    "      }",
    "      throw err;",
    "    }",
    "    trapStates.push(wState);",
    "    trapStateById.set(trapId, wState);",
    "    workers.push(tracked);",
    "    return parentPort;",
    "  };",
    "  const spawn = {",
    "    __triadCapability: true,",
    "    __triadSpawn: true,",
    "    isolate(entry, ...args) {",
    "      return spawnIsolate(false, entry, args);",
    "    },",
    "    isolateWithAlloc(_alloc, entry, ...args) {",
    "      return spawnIsolate(true, entry, args);",
    "    },",
    "  };",
    "  const stop = async () => {",
    "    stopped = true;",
    "    const active = workers.splice(0, workers.length);",
    "    for (const w of active) w.port.close();",
    "    const pending = active.filter((w) => !w.done);",
    "    if (pending.length > 0) {",
    "      let timer;",
    "      const stopTimeoutMs = typeof opts.stopTimeoutMs === \"number\" && opts.stopTimeoutMs >= 0 ? opts.stopTimeoutMs : 2000;",
    "      await Promise.race([",
    "        Promise.all(pending.map((w) => w.donePromise)),",
    "        new Promise((r) => { timer = setTimeout(r, stopTimeoutMs); }),",
    "      ]);",
    "      if (timer !== undefined) clearTimeout(timer);",
    "      for (const w of pending) {",
    "        if (!w.done) { w.worker.terminate(); w.done = true; w.reclaimIfUnclaimed(); }",
    "      }",
    "    }",
    "    for (let i = trapStates.length - 1; i >= 0; i--) {",
    "      if (trapStates[i].delivered || (!trapStates[i].trap && !trapStates[i].error)) {",
    "        trapStates.splice(i, 1);",
    "      }",
    "    }",
    "    for (const [id, st] of trapStateById) {",
    "      if (st.delivered || (!st.trap && !st.error)) trapStateById.delete(id);",
    "    }",
    "  };",
    "  return { spawn, checkTrap, stop };",
    "}",
  ].join("\n");
}

function renderBrowserWorkletEntry(wasmRtEntry: string, wasmSchemaJson: string): string {
  return [
    'import { asTrap, trap } from "@triad/core";',
    'import { disposeUnpackedGraph, reclaimTransferTokens, registerActiveNativeInstance, unregisterActiveNativeInstance, unpackTransferMessage } from "@triad/core/internal";',
    `import { RT_KERNEL_SYMBOL, instantiateWasmModuleAsync } from ${JSON.stringify(wasmRtEntry)};`,
    "",
    `const __TRIAD_WASM_SCHEMA = ${wasmSchemaJson};`,
    "",
    "class TriadRtAudioProcessor extends AudioWorkletProcessor {",
    "  constructor() {",
    "    super();",
    "    this._ready = false;",
    "    this._closed = false;",
    "    this._trapped = false;",
    "    this._inst = null;",
    "    this._box = null;",
    "    this._buf = null;",
    "    this.port.onmessage = (ev) => { void this._onMessage(ev.data); };",
    "  }",
    "",
    "  async _onMessage(msg) {",
    '    if (!msg || typeof msg !== "object") return;',
    "    if (msg.__triadWorkletClose) {",
    "      this._closed = true;",
    "      if (this._box) { this._box.free(); this._box = null; }",
    "      if (this._inst) { unregisterActiveNativeInstance(this._inst); this._inst = null; }",
    "      return;",
    "    }",
    "    if (msg.__triadWorkletPing !== undefined) {",
    "      this.port.postMessage({ __triadWorkletPong: msg.__triadWorkletPing });",
    "      return;",
    "    }",
    "    if (msg.__triadWorkletInit) {",
    "      if (this._closed || this._ready) {",
    "        try { reclaimTransferTokens(msg.state, undefined); } catch {}",
    "        return;",
    "      }",
    "      let inst = undefined;",
    "      let registered = false;",
    "      let unpacked = false;",
    "      let state = undefined;",
    "      try {",
    "        inst = await instantiateWasmModuleAsync(msg.wasmBytes, __TRIAD_WASM_SCHEMA, {",
    "          trap,",
    "          forceMessagePortRing: Boolean(msg.forceMessagePortRing),",
    "          ...(msg.containerIdBase ? { containerIdBase: msg.containerIdBase } : {}),",
    "        });",
    "        if (this._closed) {",
    "          try { reclaimTransferTokens(msg.state, inst); } catch {}",
    "          return;",
    "        }",
    "        this._inst = inst;",
    "        registerActiveNativeInstance(inst);",
    "        registered = true;",
    "        const kernel = inst[RT_KERNEL_SYMBOL](msg.kernelId);",
    "        state = unpackTransferMessage(msg.state, inst);",
    "        unpacked = true;",
    "        this._box = kernel.init(state);",
    "        this._ready = true;",
    "        this.port.postMessage({ __triadWorkletReady: true });",
    "      } catch (err) {",
    "        if (!unpacked) {",
    "          try { reclaimTransferTokens(msg.state, inst); } catch {}",
    "        } else {",
    "          disposeUnpackedGraph(state);",
    "        }",
    "        if (registered) {",
    "          unregisterActiveNativeInstance(inst);",
    "          if (this._inst === inst) this._inst = null;",
    "        }",
    "        this._trapped = true;",
    "        this._closed = true;",
    "        const t = asTrap(err);",
    "        try {",
    "          if (t) {",
    "            this.port.postMessage({ __triadWorkletInitError: { trap: { code: t.code, message: t.message, ...(t.pos ? { pos: t.pos } : {}) } } });",
    "          } else {",
    "            const e = err instanceof Error ? err : new Error(String(err));",
    "            this.port.postMessage({ __triadWorkletInitError: { error: { name: e.name, message: e.message } } });",
    "          }",
    "        } catch {}",
    "      }",
    "    }",
    "  }",
    "",
    "  process(_inputs, outputs) {",
    "    if (this._closed) return false;",
    "    const out = outputs[0];",
    "    if (!out || out.length === 0) return true;",
    "    const chCount = out.length;",
    "    const frames = out[0].length;",
    "    if (!this._ready || !this._box || this._trapped) {",
    "      for (let c = 0; c < chCount; c++) out[c].fill(0);",
    "      return true;",
    "    }",
    "    const samples = frames * chCount;",
    "    if (!this._buf || this._buf.length !== samples) {",
    "      this._buf = new Float32Array(samples);",
    "    }",
    "    this._buf.fill(0);",
    "    try {",
    "      this._box.render(this._buf, frames);",
    "      if (chCount === 1) {",
    "        out[0].set(this._buf);",
    "      } else {",
    "        for (let i = 0; i < frames; i++) {",
    "          for (let c = 0; c < chCount; c++) {",
    "            out[c][i] = this._buf[i * chCount + c];",
    "          }",
    "        }",
    "      }",
    "    } catch (err) {",
    "      this._trapped = true;",
    "      for (let c = 0; c < chCount; c++) out[c].fill(0);",
    "      const t = asTrap(err);",
    "      if (t) {",
    "        this.port.postMessage({ __triadWorkletTrap: { code: t.code, message: t.message, ...(t.pos ? { pos: t.pos } : {}) } });",
    "      } else {",
    "        const e = err instanceof Error ? err : new Error(String(err));",
    "        this.port.postMessage({ __triadWorkletError: { name: e.name, message: e.message } });",
    "      }",
    "    }",
    "    return true;",
    "  }",
    "}",
    "",
    'registerProcessor("triad-rt-audio-processor", TriadRtAudioProcessor);',
    "",
  ].join("\n");
}

function verifyBrowserBundleCleanliness(
  files: readonly string[],
  forbiddenPaths: readonly string[],
): string | undefined {
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    if (/["']node:[a-zA-Z0-9_/-]+["']/.test(text)) {
      return `Browser bundle '${basename(f)}' unexpectedly contains a 'node:*' import`;
    }
    for (const p of forbiddenPaths) {
      if (p.length >= 4 && text.includes(p)) {
        return `Browser bundle '${basename(f)}' unexpectedly contains host absolute path '${p}'`;
      }
    }
  }
  return undefined;
}

function collectAncestorNodeModules(startDir: string): string[] {
  const dirs: string[] = [];
  let cur = resolve(startDir);
  while (true) {
    const nm = join(cur, "node_modules");
    if (existsSync(nm)) dirs.push(nm);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return dirs;
}

/** Builds a TriadScript project for Browser (`--mode=lib`, Wasm-only, zero `node:*`, zero host absolute paths). */
export async function buildBrowserLibrary(opts: BuildProjectOptions): Promise<BuildProjectResult> {
  const absEntry = resolve(opts.entryFile);
  const outDir = resolve(opts.outDir);
  const backend = opts.backend ?? "wasm";

  if (backend === "c") {
    const diag: Diagnostic = {
      code: "E4009",
      severity: "error",
      message: "'--target=browser' only supports '--backend=wasm' (cannot build with '--backend=c')",
      file: safeRealpath(absEntry),
      range: { start: { line: 1, col: 1 }, end: { line: 1, col: 1 } },
      data: { target: "browser", backend: "c", feature: "c-backend" },
    };
    return { diagnostics: [diag], outDir, target: "browser", backend: "c", outputs: [] };
  }

  const ownSession = opts.session === undefined;
  const session = opts.session ?? createTsSession();

  try {
    const prep = await prepareBuildContext(opts, session, "browser", "wasm");
    if (prep.kind === "early") return prep.result;
    const {
      absEntry,
      outDir,
      rootDir,
      graphFiles,
      checked,
      diagnostics,
      ir,
      hasNative,
      isolateEntryNamesByFile,
      coreEntry,
      coreInternalEntry,
      wasmRtEntry,
      provedEliminated,
      proveResult,
    } = prep;

    const tmpDir = mkdtempSync(join(tmpdir(), "triad-build-browser-"));
    try {
      const stageDir = join(tmpDir, "stage");
      mkdirSync(stageDir, { recursive: true });
      const staged: { readonly src: string; readonly name: string }[] = [];

      let wasmSchemaJson = "null";
      if (hasNative) {
        const wasmBundle = emitWasmBundle(ir, { trackAllocs: !opts.release });
        const built = buildWasmBinary(wasmBundle.code, opts.wasmOptions);
        staged.push({ src: built.path, name: "module.wasm" });
        wasmSchemaJson = JSON.stringify(wasmBundle.schema);
      }

      const entryRel = emitBuildManagedGraph({
        tmpDir,
        rootDir,
        absEntry,
        graphFiles,
        hostsByFile: checked.hostsByFile,
        strictByFile: checked.strictByFile,
        ir,
        isolateEntryNamesByFile,
        useAsyncLocalStorage: false,
        preserveAsyncCtx: true,
      });
      const appEntryPath = join(tmpDir, "__triad_browser_app_entry.mjs");
      const appEntrySrc = [
        ...(hasNative
          ? [`import { instantiateWasmModuleAsync } from ${JSON.stringify(wasmRtEntry)};`]
          : []),
        'import { Trap, asTrap, trap } from "@triad/core";',
        'import { createHostAlloc, createMessagePortTriadPort, getActiveNativeInstance, getIsolateEntryById, getIsolateEntryMeta, packTransferMessage, reclaimTransferTokens, registerActiveNativeInstance, unregisterActiveNativeInstance, unpackTransferMessage } from "@triad/core/internal";',
        'import { __bindUserExports, __clearTriadLoadCtx, __createTriadLoadCtx } from "./__triad_native.mjs";',
        `import * as __userMod from ${JSON.stringify(entryRel)};`,
        "",
        ...(hasNative ? [`const __TRIAD_WASM_SCHEMA = ${wasmSchemaJson};`, ""] : []),
        renderBrowserSpawnHelper(),
        "",
        "export const __triadWorkerRuntime = {",
        "  asTrap,",
        "  createHostAlloc,",
        "  createMessagePortTriadPort,",
        "  getActiveNativeInstance,",
        "  getIsolateEntryById,",
        "  reclaimTransferTokens,",
        "  unpackTransferMessage,",
        "};",
        "",
        "const __loadedWorkletContexts = new WeakMap();",
        "",
        "export async function load(opts = {}) {",
        "  let wasmBytes = null;",
        "  let inst = undefined;",
        ...(hasNative
          ? [
              "  if (opts.wasmBytes) {",
              "    wasmBytes = opts.wasmBytes instanceof Uint8Array ? opts.wasmBytes : new Uint8Array(opts.wasmBytes);",
              "  } else {",
              '    const wasmUrl = opts.wasmUrl ?? new URL("./module.wasm", import.meta.url);',
              "    const resp = await fetch(wasmUrl);",
              '    if (!resp.ok) throw new Error(`Failed to fetch Wasm module (${resp.status})`);',
              "    wasmBytes = new Uint8Array(await resp.arrayBuffer());",
              "  }",
              "  inst = await instantiateWasmModuleAsync(wasmBytes, __TRIAD_WASM_SCHEMA, {",
              "    trap,",
              "    forceMessagePortRing: Boolean(opts.forceMessagePortRing),",
              "    ...(opts.containerIdBase ? { containerIdBase: opts.containerIdBase } : {}),",
              "  });",
              "  registerActiveNativeInstance(inst);",
            ]
          : []),
        "  const __loadCtx = __createTriadLoadCtx(inst);",
        '  const workerUrl = opts.workerUrl ?? new URL("./triad-worker.js", import.meta.url);',
        '  const workletUrl = opts.workletUrl ?? new URL("./triad-worklet.js", import.meta.url);',
        "  const spawnHost = createBrowserSpawnHost({",
        "    workerUrl,",
        "    getInst: () => inst,",
        "    getWasmBytes: () => wasmBytes,",
        "    forceMessagePortRing: Boolean(opts.forceMessagePortRing),",
        '    ...(typeof opts.stopTimeoutMs === "number" ? { stopTimeoutMs: opts.stopTimeoutMs } : {}),',
        "  });",
        "  let stopped = false;",
        "  let workletTrap = null;",
        "  const workletEntries = [];",
        "  const checkAllTraps = () => {",
        "    spawnHost.checkTrap();",
        "    if (workletTrap) { const t = workletTrap; workletTrap = null; throw t; }",
        "  };",
        "  __loadCtx.checkHost = checkAllTraps;",
        "  const createWorkletNode = async (audioCtx, kernel, initialState, workletOpts) => {",
        "    if (stopped) {",
        '      throw new Error("Triad app has already been stopped");',
        "    }",
        '    if (!kernel || typeof kernel !== "object" || typeof kernel.id !== "string") {',
        '      throw new TypeError("createWorkletNode requires a valid Triad rtAudioKernel");',
        "    }",
        "    const kernelId = kernel.id;",
        "    let loadModP = __loadedWorkletContexts.get(audioCtx);",
        "    if (!loadModP) {",
        "      loadModP = audioCtx.audioWorklet.addModule(workletUrl).catch((err) => {",
        "        __loadedWorkletContexts.delete(audioCtx);",
        "        throw err;",
        "      });",
        "      __loadedWorkletContexts.set(audioCtx, loadModP);",
        "    }",
        "    await loadModP;",
        "    if (stopped) {",
        '      throw new Error("Triad app has already been stopped");',
        "    }",
        "    const tl = [];",
        "    const packedState = packTransferMessage(initialState, tl, inst);",
        "    let node = null;",
        "    let onMsg = null;",
        "    let onProcErr = null;",
        "    let posted = false;",
        "    let cleaned = false;",
        "    let entry = null;",
        "    const detachListeners = () => {",
        "      if (node && onMsg) {",
        '        try { node.port.removeEventListener("message", onMsg); } catch {}',
        "        onMsg = null;",
        "      }",
        "      if (node && onProcErr) {",
        '        try { node.removeEventListener("processorerror", onProcErr); } catch {}',
        "        onProcErr = null;",
        "      }",
        "    };",
        "    const cleanupNode = (closeRemote) => {",
        "      if (cleaned) return;",
        "      cleaned = true;",
        "      detachListeners();",
        "      if (entry) {",
        "        const idx = workletEntries.indexOf(entry);",
        "        if (idx >= 0) workletEntries.splice(idx, 1);",
        "        entry = null;",
        "      }",
        "      if (node) {",
        "        if (closeRemote) {",
        "          try { node.port.postMessage({ __triadWorkletClose: true }); } catch {}",
        "        }",
        "        try { node.port.close(); } catch {}",
        "      }",
        "      if (!posted) {",
        "        reclaimTransferTokens(packedState, inst);",
        "      }",
        "    };",
        "    try {",
        '      node = new AudioWorkletNode(audioCtx, "triad-rt-audio-processor", workletOpts);',
        "      await new Promise((resolveReady, rejectReady) => {",
        "        let settled = false;",
        "        const finishResolve = () => {",
        "          if (settled) return;",
        "          settled = true;",
        "          if (node && onProcErr) {",
        '            try { node.removeEventListener("processorerror", onProcErr); } catch {}',
        "            onProcErr = null;",
        "          }",
        "          if (entry) entry.abortInit = null;",
        "          resolveReady();",
        "        };",
        "        const finishReject = (err, closeRemote) => {",
        "          if (settled) return;",
        "          settled = true;",
        "          cleanupNode(closeRemote);",
        "          rejectReady(err);",
        "        };",
        "        onProcErr = (ev) => {",
        '          const msg = ev && typeof ev.message === "string" && ev.message ? ev.message : "AudioWorkletProcessor error during init";',
        "          finishReject(new Error(msg), true);",
        "        };",
        "        onMsg = (ev) => {",
        "          const m = ev.data;",
        '          if (!m || typeof m !== "object") return;',
        "          if (m.__triadWorkletReady) {",
        "            finishResolve();",
        "          } else if (m.__triadWorkletInitError) {",
        "            const ie = m.__triadWorkletInitError;",
        "            if (ie.trap) finishReject(new Trap(ie.trap.code, ie.trap.message, ie.trap.pos), false);",
        "            else {",
        '              const e = new Error(ie.error ? ie.error.message : "Worklet init failed");',
        "              if (ie.error && ie.error.name) e.name = ie.error.name;",
        "              finishReject(e, false);",
        "            }",
        "          } else if (m.__triadWorkletTrap) {",
        "            const wt = new Trap(m.__triadWorkletTrap.code, m.__triadWorkletTrap.message, m.__triadWorkletTrap.pos);",
        "            if (!workletTrap) workletTrap = wt;",
        '            if (typeof opts.onWorkletTrap === "function") opts.onWorkletTrap(wt);',
        "          } else if (m.__triadWorkletError) {",
        "            const e = new Error(m.__triadWorkletError.message);",
        "            e.name = m.__triadWorkletError.name;",
        "            if (!workletTrap) workletTrap = e;",
        "          }",
        "        };",
        '        node.addEventListener("processorerror", onProcErr);',
        '        node.port.addEventListener("message", onMsg);',
        "        node.port.start();",
        "        node.port.postMessage(",
        "          {",
        "            __triadWorkletInit: true,",
        "            wasmBytes,",
        "            kernelId,",
        "            state: packedState,",
        "            forceMessagePortRing: Boolean(opts.forceMessagePortRing),",
        "            containerIdBase: __allocBrowserContainerIdBase(),",
        "          },",
        "          tl,",
        "        );",
        "        posted = true;",
        "        entry = {",
        "          node,",
        "          detach: detachListeners,",
        '          abortInit: () => finishReject(new Error("Triad app stopped while initializing AudioWorkletNode"), true),',
        "        };",
        "        workletEntries.push(entry);",
        "      });",
        "    } catch (err) {",
        "      // Any constructed AudioWorkletNode already spawned a remote processor that stays alive until closed; already-handled finishReject paths no-op via `cleaned`.",
        "      cleanupNode(true);",
        "      throw err;",
        "    }",
        "    return node;",
        "  };",
        "  const exportsObj = __bindUserExports(__userMod, __loadCtx);",
        "  return {",
        "    exports: exportsObj,",
        "    workletUrl,",
        "    createWorkletNode,",
        "    createHostCaps() {",
        "      return {",
        "        alloc: createHostAlloc(),",
        "        spawn: spawnHost.spawn,",
        "      };",
        "    },",
        "    async stop() {",
        "      stopped = true;",
        "      try {",
        "        for (const entry of workletEntries.splice(0, workletEntries.length)) {",
        "          if (entry.abortInit) {",
        "            entry.abortInit();",
        "          } else {",
        "            try { entry.node.port.postMessage({ __triadWorkletClose: true }); } catch {}",
        "            entry.detach();",
        "            try { entry.node.port.close(); } catch {}",
        "          }",
        "        }",
        "        await spawnHost.stop();",
        "        checkAllTraps();",
        "      } finally {",
        "        if (inst) unregisterActiveNativeInstance(inst);",
        "        __clearTriadLoadCtx(__loadCtx);",
        "      }",
        "    },",
        "  };",
        "}",
        "",
      ].join("\n");
      writeFileSync(appEntryPath, appEntrySrc, "utf8");

      const graphByTmpName = new Map<string, string>();
      for (let i = 0; i < graphFiles.length; i++) {
        const f = graphFiles[i]!;
        const stem = basename(f, ".ts").replace(/[^a-zA-Z0-9._-]/g, "_");
        graphByTmpName.set(join(tmpDir, `m${i}_${stem}.mjs`), resolve(f));
      }
      const forbiddenNodeImports: { readonly spec: string; readonly importer: string }[] = [];
      const browserCorePlugin: Plugin = {
        name: "triad-browser-resolve",
        setup(build) {
          build.onResolve({ filter: /^@triad\/core$/ }, () => ({ path: coreEntry }));
          build.onResolve({ filter: /^@triad\/core\/internal$/ }, () => ({ path: coreInternalEntry }));
          build.onResolve({ filter: /^node:/ }, (args) => {
            forbiddenNodeImports.push({ spec: args.path, importer: args.importer });
            return {
              errors: [{ text: `Browser target forbids Node built-in module '${args.path}'` }],
            };
          });
        },
      };

      const makeNodeBuiltinDiags = (): Diagnostic[] => {
        const out: Diagnostic[] = [];
        for (const item of forbiddenNodeImports) {
          const origAbs = graphByTmpName.get(item.importer);
          const sf = origAbs ? checked.hostsByFile.get(origAbs)?.getSourceFile(origAbs) : undefined;
          let range = { start: { line: 1, col: 1 }, end: { line: 1, col: 1 } };
          if (sf) {
            const lit = collectModuleSpecifiers(sf).find((s) => s.text === item.spec);
            if (lit) range = rangeOfNode(sf, lit.parent);
          }
          out.push({
            code: "E4009",
            severity: "error",
            message: `Browser target forbids Node built-in module '${item.spec}'`,
            file: safeRealpath(origAbs ?? absEntry),
            range,
            data: { target: "--target=browser", feature: "node-builtin", module: item.spec },
          });
        }
        return out;
      };

      const nodePaths = collectAncestorNodeModules(rootDir);
      const appStagePath = join(stageDir, "app.js");
      try {
        await build({
          entryPoints: [appEntryPath],
          bundle: true,
          format: "esm",
          platform: "browser",
          target: "es2022",
          minifyWhitespace: true,
          legalComments: "none",
          logLevel: "silent",
          nodePaths,
          outfile: appStagePath,
          plugins: [browserCorePlugin],
        });
      } catch (err) {
        if (forbiddenNodeImports.length > 0) {
          return {
            diagnostics: dedupeDiagnostics([...diagnostics, ...makeNodeBuiltinDiags()]),
            outDir,
            target: "browser",
            backend: "wasm",
            outputs: [],
          };
        }
        throw err;
      }
      staged.push({ src: appStagePath, name: "app.js" });

      const workerStagePath = join(stageDir, "triad-worker.js");
      const workerSrc = [
        'import { load, __triadWorkerRuntime } from "./app.js";',
        "",
        "const { asTrap, createHostAlloc, createMessagePortTriadPort, getActiveNativeInstance, getIsolateEntryById, reclaimTransferTokens, unpackTransferMessage } = __triadWorkerRuntime;",
        "",
        'self.addEventListener("message", async (ev) => {',
        "  const data = ev.data;",
        '  if (!data || typeof data !== "object" || !data.__triadInit) return;',
        "  let loaded = null;",
        "  let port = null;",
        "  let argsUnpacked = false;",
        "  try {",
        "    loaded = await load({",
        "      wasmBytes: data.wasmBytes,",
        "      forceMessagePortRing: Boolean(data.forceMessagePortRing),",
        "      ...(data.containerIdBase ? { containerIdBase: data.containerIdBase } : {}),",
        "    });",
        "    const fn = getIsolateEntryById(data.entryId);",
        '    if (typeof fn !== "function") {',
        '      throw new Error(`Triad isolate entry not found: ${data.entryId}`);',
        "    }",
        "    const getInst = () => getActiveNativeInstance();",
        "    port = createMessagePortTriadPort(data.childPort, { getInst });",
        "    self.postMessage({ __triadArgsClaimed: true });",
        "    const unpackedArgs = unpackTransferMessage(data.args, getInst(), (tok) =>",
        "      createMessagePortTriadPort(tok.port, { getInst, ...(tok.trapId !== undefined ? { trapId: tok.trapId } : {}) }),",
        "    );",
        "    argsUnpacked = true;",
        "    if (data.withAlloc) {",
        "      await fn(port, createHostAlloc(), ...unpackedArgs);",
        "    } else {",
        "      await fn(port, ...unpackedArgs);",
        "    }",
        "    port.close();",
        "    if (loaded) { const l = loaded; loaded = null; await l.stop(); }",
        "    self.postMessage({ __triadDone: true });",
        "  } catch (err) {",
        "    let reclaimMeta = {};",
        "    if (!argsUnpacked) {",
        "      try { reclaimTransferTokens(data.args, getActiveNativeInstance()); } catch {}",
        "      reclaimMeta = { __triadArgsClaimed: true };",
        "    }",
        "    if (loaded) { const l = loaded; loaded = null; try { await l.stop(); } catch {} }",
        "    if (!port && data.childPort) {",
        "      port = createMessagePortTriadPort(data.childPort);",
        "    }",
        "    const t = asTrap(err);",
        "    if (t) {",
        "      port?.closeWithTrap(t);",
        "      self.postMessage({",
        "        ...reclaimMeta,",
        "        __triadTrap: { code: t.code, message: t.message, ...(t.pos ? { pos: t.pos } : {}) },",
        "      });",
        "    } else {",
        "      const e = err instanceof Error ? err : new Error(String(err));",
        "      port?.closeWithError(e);",
        "      self.postMessage({ ...reclaimMeta, __triadError: { name: e.name, message: e.message } });",
        "    }",
        "  }",
        "});",
        "",
      ].join("\n");
      writeFileSync(workerStagePath, workerSrc, "utf8");
      staged.push({ src: workerStagePath, name: "triad-worker.js" });

      const jsOutputs = [appStagePath, workerStagePath];
      if (hasNative) {
        const workletEntryPath = join(tmpDir, "__triad_worklet_entry.mjs");
        writeFileSync(workletEntryPath, renderBrowserWorkletEntry(wasmRtEntry, wasmSchemaJson), "utf8");
        const workletStagePath = join(stageDir, "triad-worklet.js");
        try {
          await build({
            entryPoints: [workletEntryPath],
            bundle: true,
            format: "esm",
            platform: "browser",
            target: "es2022",
            minifyWhitespace: true,
            legalComments: "none",
            logLevel: "silent",
            nodePaths,
            outfile: workletStagePath,
            plugins: [browserCorePlugin],
          });
        } catch (err) {
          if (forbiddenNodeImports.length > 0) {
            return {
              diagnostics: dedupeDiagnostics([...diagnostics, ...makeNodeBuiltinDiags()]),
              outDir,
              target: "browser",
              backend: "wasm",
              outputs: [],
            };
          }
          throw err;
        }
        staged.push({ src: workletStagePath, name: "triad-worklet.js" });
        jsOutputs.push(workletStagePath);
      }

      const leakErr = verifyBrowserBundleCleanliness(jsOutputs, [
        rootDir,
        safeRealpath(rootDir),
        dirname(absEntry),
        tmpDir,
        safeRealpath(tmpDir),
        outDir,
        dirname(coreEntry),
        dirname(wasmRtEntry),
      ]);
      if (leakErr) {
        throw new Error(leakErr);
      }

      const outputs = installBuildOutputs(outDir, staged);
      return {
        diagnostics,
        outDir,
        target: "browser",
        backend: "wasm",
        outputs,
        ...(opts.release ? { release: true, provedEliminated: provedEliminated ?? 0, ...(proveResult ? { proveResult } : {}) } : {}),
      };
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    if (ownSession) session.close();
  }
}

/** Unified entry point for `triad build --target=node|browser [--backend=c|wasm] [--mode=lib] [-o <dir>]`. */
export async function buildProject(opts: BuildProjectOptions): Promise<BuildProjectResult> {
  if (opts.target === "browser") {
    return await buildBrowserLibrary(opts);
  }
  return await buildNodeLibrary(opts);
}
