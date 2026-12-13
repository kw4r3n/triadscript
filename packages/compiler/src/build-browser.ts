// Stage 3E + 5B: `triad build --target=browser [--backend=wasm] [--mode=lib|app] [-o <dir>]`
// Emits pure ESM browser bundles with ZERO `node:*` imports and ZERO host absolute paths:
// - `app.js` (`await load(opts?) -> { exports, createHostCaps, stop, workletUrl, createWorkletNode, closeWorkletNode }`, plus `await start(opts?)` in `--mode=app`)
// - `boot.js` + `index.html` (in `--mode=app`)
// - `triad-worker.js` (static ESM Web Worker supporting both COI SAB & non-COI credit-based MessagePort rings)
// - `triad-worklet.js` (AudioWorkletProcessor running Wasm `rtAudioKernel<S>` + COI/non-COI Ring<T>)
// - `module.wasm` (freestanding Wasm binary when strict/rt functions exist)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { build, type Plugin } from "esbuild";
import { rangeOfNode } from "./ast-utils.ts";
import {
  buildOkResult,
  emitBuildManagedGraph,
  installBuildOutputs,
  renderBuiltWorkerBootstrap,
  renderWorkerRuntimeExportLines,
  resolveBuiltTriadPackageEntry,
  runWithBuildTempDir,
  stageWasmArtifact,
  type BuildProjectOptions,
  type BuildProjectResult,
} from "./build-common.ts";
import { dedupeDiagnostics, type Diagnostic } from "./diagnostics.ts";
import { collectModuleSpecifiers } from "./emit-managed.ts";
import { safeRealpath } from "./ts-host.ts";

function renderBrowserSpawnHelper(): string {
  return [
    "let __nextBrowserRealmId = 0;",
    "function __allocBrowserContainerIdBase() {",
    "  __nextBrowserRealmId = (__nextBrowserRealmId % 4095) + 1;",
    "  return (__nextBrowserRealmId << 20) >>> 0;",
    "}",
    "function createBrowserSpawnHost(opts) {",
    "  return createHostSpawnController({",
    "    getInst: opts.getInst,",
    '    stopTimeoutMs: typeof opts.stopTimeoutMs === "number" && opts.stopTimeoutMs >= 0 ? opts.stopTimeoutMs : 2000,',
    "    launch(req) {",
    "      let mc;",
    "      let parentPort;",
    "      let worker;",
    "      let done = false;",
    "      let resolveDone;",
    "      const donePromise = new Promise((r) => { resolveDone = r; });",
    "      const finish = (code) => {",
    "        if (done) return;",
    "        done = true;",
    "        try { worker?.terminate(); } catch {}",
    "        req.onWorkerExit(code);",
    "        resolveDone();",
    "      };",
    "      try {",
    "        mc = new MessageChannel();",
    "        parentPort = req.bindPort(mc.port1);",
    '        worker = new Worker(opts.workerUrl, { type: "module" });',
    '        worker.addEventListener("message", (ev) => {',
    "          const msg = ev.data;",
    '          if (!msg || typeof msg !== "object") return;',
    "          req.onControlMsg(msg);",
    "          if (msg.__triadDone || msg.__triadTrap || msg.__triadError) finish(0);",
    "        });",
    '        worker.addEventListener("error", (ev) => {',
    '          req.onWorkerError(new Error(ev.message || "Browser isolate worker error"));',
    "          finish(1);",
    "        });",
    "        worker.postMessage(",
    "          {",
    "            __triadInit: true,",
    "            entryId: req.meta.id,",
    "            wasmBytes: opts.getWasmBytes ? opts.getWasmBytes() : null,",
    "            forceMessagePortRing: Boolean(opts.forceMessagePortRing),",
    "            containerIdBase: __allocBrowserContainerIdBase(),",
    "            withAlloc: req.withAlloc,",
    "            args: req.packedArgs,",
    "            childPort: mc.port2,",
    "          },",
    "          [mc.port2, ...req.transferList],",
    "        );",
    "      } catch (err) {",
    "        if (parentPort) { try { parentPort.close(); } catch {} }",
    "        else if (mc) { try { mc.port1.close(); } catch {} }",
    "        if (mc) { try { mc.port2.close(); } catch {} }",
    "        if (worker) { try { worker.terminate(); } catch {} }",
    "        throw err;",
    "      }",
    "      return { donePromise, isDone: () => done, async terminate() { finish(0); } };",
    "    },",
    "  });",
    "}",
  ].join("\n");
}

function renderBrowserWorkletEntry(wasmRtEntry: string, wasmSchemaJson: string): string {
  return [
    'import { asTrap, trap } from "@kw4r3n/triad-core";',
    'import { disposeUnpackedGraph, reclaimTransferTokens, registerActiveNativeInstance, unregisterActiveNativeInstance, unpackTransferMessage } from "@kw4r3n/triad-core/internal";',
    `import { RT_KERNEL_SYMBOL, instantiateWasmModuleAsync } from ${JSON.stringify(wasmRtEntry)};`,
    "",
    `const __TRIAD_WASM_SCHEMA = ${wasmSchemaJson};`,
    "",
    "class TriadRtAudioProcessor extends AudioWorkletProcessor {",
    "  constructor() {",
    "    super();",
    "    this._ready = false;",
    "    this._initializing = false;",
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
    "      if (this._box) { this._box.dispose(); this._box = null; }",
    "      if (this._inst) { unregisterActiveNativeInstance(this._inst); this._inst = null; }",
    "      return;",
    "    }",
    "    if (msg.__triadWorkletPing !== undefined) {",
    "      this.port.postMessage({ __triadWorkletPong: msg.__triadWorkletPing });",
    "      return;",
    "    }",
    "    if (msg.__triadWorkletInit) {",
    "      if (this._closed || this._ready || this._initializing) {",
    "        try { reclaimTransferTokens(msg.state, undefined); } catch {}",
    "        return;",
    "      }",
    "      this._initializing = true;",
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
    "      } finally {",
    "        this._initializing = false;",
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

function renderBrowserBootScript(): string {
  return [
    'import { start } from "./app.js";',
    "",
    "function formatBootError(err) {",
    '  if (err && typeof err === "object" && Symbol.for("triad.Trap") in err) {',
    '    const pos = err.pos ? ` (${err.pos.file}:${err.pos.line}:${err.pos.col})` : "";',
    "    return `${err.message}${pos}`;",
    "  }",
    "  if (err instanceof Error) return err.message || String(err);",
    "  return String(err);",
    "}",
    "",
    "function reportBootError(err) {",
    "  const msg = formatBootError(err);",
    "  console.error(err);",
    '  const root = typeof document !== "undefined" ? document.getElementById("app") : null;',
    "  if (!root) return;",
    "  if (!root.textContent) {",
    "    root.textContent = msg;",
    "  } else {",
    '    const pre = document.createElement("pre");',
    '    pre.setAttribute("role", "alert");',
    "    pre.textContent = msg;",
    "    root.appendChild(pre);",
    "  }",
    "}",
    "",
    "let activeApp = null;",
    "let pageHidden = false;",
    'if (typeof addEventListener === "function") {',
    '  addEventListener("pagehide", () => {',
    "    pageHidden = true;",
    "    if (activeApp) {",
    "      const app = activeApp;",
    "      activeApp = null;",
    "      void Promise.resolve(app.stop()).catch(() => {});",
    "    }",
    "  });",
    '  addEventListener("unhandledrejection", (ev) => {',
    '    reportBootError(ev && typeof ev === "object" && "reason" in ev ? ev.reason : ev);',
    "  });",
    '  addEventListener("error", (ev) => {',
    '    reportBootError(ev && typeof ev === "object" && "error" in ev && ev.error !== undefined && ev.error !== null ? ev.error : ev?.message ?? ev);',
    "  });",
    "}",
    "",
    "start({",
    "  onApp(app) {",
    "    if (pageHidden) {",
    "      void Promise.resolve(app.stop()).catch(() => {});",
    "    } else {",
    "      activeApp = app;",
    "    }",
    "  },",
    "}).then(",
    "  ({ app, result }) => {",
    "    if (activeApp === app) activeApp = null;",
    "    if (pageHidden) {",
    "      void Promise.resolve(app.stop()).catch(() => {});",
    "      return;",
    "    }",
    '    if (typeof result === "number" && Number.isFinite(result) && result !== 0) {',
    "      reportBootError(new Error(`Triad app exited with non-zero code ${Math.trunc(result)}`));",
    "    }",
    "  },",
    "  (err) => {",
    "    activeApp = null;",
    "    if (pageHidden) return;",
    "    reportBootError(err);",
    "  },",
    ");",
    "",
  ].join("\n");
}

function renderBrowserIndexHtml(): string {
  return [
    "<!doctype html>",
    '<html lang="en">',
    "  <head>",
    '    <meta charset="utf-8" />',
    '    <meta name="viewport" content="width=device-width, initial-scale=1" />',
    "    <title>TriadScript App</title>",
    "  </head>",
    "  <body>",
    '    <main id="app"></main>',
    '    <script type="module" src="./boot.js"></script>',
    "  </body>",
    "</html>",
    "",
  ].join("\n");
}

/** Builds a TriadScript project for Browser (`--mode=lib|app`, Wasm-only, zero `node:*`, zero host absolute paths). */
export async function buildBrowserLibrary(opts: BuildProjectOptions): Promise<BuildProjectResult> {
  const absEntry = resolve(opts.entryFile);
  const outDir = resolve(opts.outDir);
  const backend = opts.backend ?? "wasm";
  const isAppMode = (opts.mode ?? "lib") === "app";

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

  return await runWithBuildTempDir(
    opts,
    "browser",
    "wasm",
    "triad-build-browser-",
    async ({ prep, tmpDir, stageDir, staged }) => {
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
        stdEntry,
        wasmRtEntry,
      } = prep;

      let wasmSchemaJson = "null";
      if (hasNative) {
        wasmSchemaJson = stageWasmArtifact(ir, opts, staged);
      }

      const hasRtAudio = hasNative && (ir.rtAudioKernels?.length ?? 0) > 0;
      const hasSpawn = isolateEntryNamesByFile.size > 0;
      const hasRuntimeHooks = hasNative || hasSpawn;
      const { entryRel, graphByTmpName } = emitBuildManagedGraph({
        tmpDir,
        rootDir,
        absEntry,
        graphFiles,
        hostsByFile: checked.hostsByFile,
        strictByFile: checked.strictByFile,
        ir,
        isolateEntryNamesByFile,
        useAsyncLocalStorage: false,
        preserveAsyncCtx: hasRuntimeHooks,
        checkTrapBus: hasRuntimeHooks,
        hasSpawn,
      });
      const appEntryPath = join(tmpDir, "__triad_browser_app_entry.mjs");
      const appEntrySrc = [
        ...(hasNative
          ? [`import { instantiateWasmModuleAsync } from ${JSON.stringify(wasmRtEntry)};`]
          : []),
        `import { ${hasRtAudio ? "Trap, " : ""}trap } from "@kw4r3n/triad-core";`,
        `import { createHostAlloc, createHostJs, createHostSpawnController, getActiveNativeInstance, getIsolateEntryById, ${hasRtAudio ? "packTransferMessage, reclaimTransferTokens, " : ""}registerActiveNativeInstance, runWorkerIsolate, unregisterActiveNativeInstance } from "@kw4r3n/triad-core/internal";`,
        'import { __bindUserExports, __clearTriadLoadCtx, __createTriadLoadCtx } from "./__triad_native.mjs";',
        `import * as __userMod from ${JSON.stringify(entryRel)};`,
        "",
        ...(hasNative ? [`const __TRIAD_WASM_SCHEMA = ${wasmSchemaJson};`, ""] : []),
        renderBrowserSpawnHelper(),
        "",
        ...renderWorkerRuntimeExportLines(),
        "",
        ...(hasRtAudio ? ["const __loadedWorkletContexts = new WeakMap();", ""] : []),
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
        ...(hasRtAudio
          ? ['  const workletUrl = opts.workletUrl ?? new URL("./triad-worklet.js", import.meta.url);']
          : []),
        "  const spawnHost = createBrowserSpawnHost({",
        "    workerUrl,",
        "    getInst: () => inst,",
        "    getWasmBytes: () => wasmBytes,",
        "    forceMessagePortRing: Boolean(opts.forceMessagePortRing),",
        '    ...(typeof opts.stopTimeoutMs === "number" ? { stopTimeoutMs: opts.stopTimeoutMs } : {}),',
        "  });",
        ...(hasRtAudio
          ? [
              "  let stopped = false;",
              "  let workletTrap = null;",
              "  const workletEntries = [];",
              "  const closeWorkletEntry = (entry) => {",
              "    if (!entry || entry.closed) return;",
              "    if (entry.abortInit) {",
              "      entry.abortInit();",
              "      return;",
              "    }",
              "    entry.closed = true;",
              "    const idx = workletEntries.indexOf(entry);",
              "    if (idx >= 0) workletEntries.splice(idx, 1);",
              "    entry.detach();",
              "    if (entry.node && entry.node.port) {",
              "      try { entry.node.port.postMessage({ __triadWorkletClose: true }); } catch {}",
              "      try { entry.node.port.close(); } catch {}",
              "    }",
              "  };",
              "  const closeWorkletNode = (node) => {",
              "    if (!node) return;",
              "    const entry = workletEntries.find((e) => e.node === node);",
              "    if (entry) closeWorkletEntry(entry);",
              "  };",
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
              "    const workletUrlKey = String(workletUrl);",
              "    let byUrl = __loadedWorkletContexts.get(audioCtx);",
              "    if (!byUrl) {",
              "      byUrl = new Map();",
              "      __loadedWorkletContexts.set(audioCtx, byUrl);",
              "    }",
              "    let loadModP = byUrl.get(workletUrlKey);",
              "    if (!loadModP) {",
              "      loadModP = audioCtx.audioWorklet.addModule(workletUrl).catch((err) => {",
              "        if (byUrl.get(workletUrlKey) === loadModP) {",
              "          byUrl.delete(workletUrlKey);",
              "          if (byUrl.size === 0 && __loadedWorkletContexts.get(audioCtx) === byUrl) {",
              "            __loadedWorkletContexts.delete(audioCtx);",
              "          }",
              "        }",
              "        throw err;",
              "      });",
              "      byUrl.set(workletUrlKey, loadModP);",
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
              "        entry.closed = true;",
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
              "          closed: false,",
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
            ]
          : ["  __loadCtx.checkHost = () => spawnHost.checkTrap();"]),
        "  const exportsObj = __bindUserExports(__userMod, __loadCtx);",
        "  return {",
        "    exports: exportsObj,",
        ...(hasRtAudio ? ["    workletUrl,", "    createWorkletNode,", "    closeWorkletNode,"] : []),
        "    createHostCaps() {",
        "      return {",
        "        alloc: createHostAlloc(),",
        "        spawn: spawnHost.spawn,",
        "        js: createHostJs(),",
        ...(hasRtAudio
          ? ["        audioWorklet: { workletUrl: String(workletUrl), createWorkletNode, closeWorkletNode },"]
          : []),
        "        args: Object.freeze([]),",
        "      };",
        "    },",
        "    async stop() {",
        ...(hasRtAudio ? ["      stopped = true;"] : []),
        "      try {",
        ...(hasRtAudio
          ? [
              "        for (const entry of workletEntries.slice()) {",
              "          closeWorkletEntry(entry);",
              "        }",
            ]
          : []),
        "        await spawnHost.stop();",
        ...(hasRtAudio ? ["        checkAllTraps();"] : ["        spawnHost.checkTrap();"]),
        "      } finally {",
        "        if (inst) unregisterActiveNativeInstance(inst);",
        "        __clearTriadLoadCtx(__loadCtx);",
        "      }",
        "    },",
        "  };",
        "}",
        ...(isAppMode
          ? [
              "",
              "export async function start(opts = {}) {",
              "  const app = await load(opts);",
              '  if (typeof opts?.onApp === "function") opts.onApp(app);',
              "  const host = app.createHostCaps();",
              "  try {",
              "    const result = await app.exports.main(host);",
              "    return { app, host, result };",
              "  } catch (err) {",
              "    try { await app.stop(); } catch {}",
              "    throw err;",
              "  }",
              "}",
            ]
          : []),
        "",
      ].join("\n");
      writeFileSync(appEntryPath, appEntrySrc, "utf8");

      const forbiddenNodeImports: { readonly spec: string; readonly importer: string }[] = [];
      const resolvedTriadDirs = new Set<string>();
      const browserCorePlugin: Plugin = {
        name: "triad-browser-resolve",
        setup(build) {
          build.onResolve({ filter: /^@kw4r3n\/triad-std\/node(?:\/|$)/ }, (args) => {
            forbiddenNodeImports.push({ spec: args.path, importer: args.importer });
            return {
              errors: [{ text: "Browser target forbids Node-only module '@kw4r3n/triad-std/node'" }],
            };
          });
          build.onResolve({ filter: /^@kw4r3n\/triad-sdl(?:\/|$)/ }, (args) => {
            forbiddenNodeImports.push({ spec: args.path, importer: args.importer });
            return {
              errors: [{ text: `Browser target forbids native SDL module '${args.path}'` }],
            };
          });
          build.onResolve({ filter: /^@kw4r3n\/triad-(?:audio|display)\/sdl(?:\/|$)/ }, (args) => {
            forbiddenNodeImports.push({ spec: args.path, importer: args.importer });
            return {
              errors: [{ text: `Browser target forbids native SDL module '${args.path}'` }],
            };
          });
          build.onResolve({ filter: /^@kw4r3n\/triad-core\/internal\/native-build(?:\/|$)/ }, (args) => {
            forbiddenNodeImports.push({ spec: args.path, importer: args.importer });
            return {
              errors: [{ text: `Browser target forbids native build module '${args.path}'` }],
            };
          });
          build.onResolve({ filter: /^node:/ }, (args) => {
            forbiddenNodeImports.push({ spec: args.path, importer: args.importer });
            return {
              errors: [{ text: `Browser target forbids Node built-in module '${args.path}'` }],
            };
          });
          build.onResolve({ filter: /^@kw4r3n\/triad-/ }, (args) => {
            const resolved =
              args.path === "@kw4r3n/triad-core"
                ? coreEntry
                : args.path === "@kw4r3n/triad-core/internal"
                  ? coreInternalEntry
                  : args.path === "@kw4r3n/triad-std"
                    ? stdEntry
                    : resolveBuiltTriadPackageEntry(args.path, args.resolveDir, tmpDir, rootDir);
            if (resolved && existsSync(resolved)) {
              resolvedTriadDirs.add(dirname(resolved));
              return { path: resolved };
            }
            return undefined;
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
          const isNodeBuiltin = item.spec.startsWith("node:");
          out.push({
            code: "E4009",
            severity: "error",
            message: isNodeBuiltin
              ? `Browser target forbids Node built-in module '${item.spec}'`
              : `Browser target forbids Node-only module '${item.spec}'`,
            file: safeRealpath(origAbs ?? absEntry),
            range,
            data: {
              target: "--target=browser",
              feature: isNodeBuiltin ? "node-builtin" : "node-std",
              module: item.spec,
            },
          });
        }
        return out;
      };

      const nodePaths = collectAncestorNodeModules(rootDir);
      // WebKit2GTK / Safari (JSC) lack Symbol.dispose / Symbol.asyncDispose; define them before any `using` runs.
      const BROWSER_DISPOSE_POLYFILL =
        'if(typeof Symbol.dispose!=="symbol")Object.defineProperty(Symbol,"dispose",{value:Symbol.for("Symbol.dispose"),configurable:true});if(typeof Symbol.asyncDispose!=="symbol")Object.defineProperty(Symbol,"asyncDispose",{value:Symbol.for("Symbol.asyncDispose"),configurable:true});';
      const runBrowserBundle = async (entryPoint: string, outfile: string): Promise<BuildProjectResult | undefined> => {
        try {
          await build({
            entryPoints: [entryPoint],
            bundle: true,
            format: "esm",
            platform: "browser",
            target: "es2022",
            banner: { js: BROWSER_DISPOSE_POLYFILL },
            minifyWhitespace: true,
            legalComments: "none",
            logLevel: "silent",
            nodePaths,
            outfile,
            plugins: [browserCorePlugin],
          });
          return undefined;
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
      };

      const appStagePath = join(stageDir, "app.js");
      const appBundleErr = await runBrowserBundle(appEntryPath, appStagePath);
      if (appBundleErr) return appBundleErr;
      staged.push({ src: appStagePath, name: "app.js" });

      const workerStagePath = join(stageDir, "triad-worker.js");
      writeFileSync(workerStagePath, renderBuiltWorkerBootstrap("browser"), "utf8");
      staged.push({ src: workerStagePath, name: "triad-worker.js" });

      const jsOutputs = [appStagePath, workerStagePath];
      if (isAppMode) {
        const bootStagePath = join(stageDir, "boot.js");
        writeFileSync(bootStagePath, renderBrowserBootScript(), "utf8");
        staged.push({ src: bootStagePath, name: "boot.js" });
        jsOutputs.push(bootStagePath);

        const htmlStagePath = join(stageDir, "index.html");
        writeFileSync(htmlStagePath, renderBrowserIndexHtml(), "utf8");
        staged.push({ src: htmlStagePath, name: "index.html" });
      }
      if (hasRtAudio) {
        const workletEntryPath = join(tmpDir, "__triad_worklet_entry.mjs");
        writeFileSync(workletEntryPath, renderBrowserWorkletEntry(wasmRtEntry, wasmSchemaJson), "utf8");
        const workletStagePath = join(stageDir, "triad-worklet.js");
        const workletBundleErr = await runBrowserBundle(workletEntryPath, workletStagePath);
        if (workletBundleErr) return workletBundleErr;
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
        dirname(stdEntry),
        dirname(wasmRtEntry),
        ...resolvedTriadDirs,
      ]);
      if (leakErr) {
        throw new Error(leakErr);
      }

      const outputs = installBuildOutputs(outDir, staged);
      return buildOkResult(prep, "browser", "wasm", outputs, opts);
    },
  );
}
