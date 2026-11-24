import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHostAlloc } from "../packages/core/src/index.ts";
import { compileAndLoadNodeAddon, compileAndLoadWasm, emitManagedJs, emitNodeC, emitWasmC } from "./emit-c.ts";
import { lowerStrictFunctions } from "./lower.ts";
import { checkTriadProject } from "./overlay.ts";
import { openTsProject } from "./ts-host.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CACHE_DIR = join(ROOT, ".triad-cache", "spike");
const SAMPLE_CONFIG = join(ROOT, "spike/sample/tsconfig.json");
const SAMPLE_FILE = join(ROOT, "spike/sample/good.ts");
const BAD_CONFIG = join(ROOT, "spike/fixtures/tsconfig.json");
const BAD_FILE = join(ROOT, "spike/fixtures/bad.ts");
const CORE_FILE = join(ROOT, "packages/core/src/index.ts");

function assert(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(`Spike assertion failed: ${msg}`);
}

async function main(): Promise<void> {
  // Bet 1a: unmodified stock tsc --noEmit on mixed 3-layer .ts
  const tscStart = performance.now();
  execFileSync(join(ROOT, "node_modules/.bin/tsc"), ["-p", SAMPLE_CONFIG, "--noEmit"], {
    cwd: ROOT,
    stdio: "pipe",
  });
  const tscMs = performance.now() - tscStart;
  console.log(`[Bet 1a] stock tsc -p spike/sample/tsconfig.json --noEmit: PASS (0 errors, ${tscMs.toFixed(1)} ms)`);

  // Bet 1b & 2: tsgo Checker IPC + overlay rules + generic Capability marker
  const goodRes = checkTriadProject(SAMPLE_CONFIG, SAMPLE_FILE);
  assert(
    goodRes.diagnostics.length === 0,
    `good.ts should have 0 diagnostics, got: ${JSON.stringify(goodRes.diagnostics)}`,
  );
  console.log(
    `[Bet 1b] tsgo Checker IPC on good.ts: startup=${goodRes.timing.startupMs.toFixed(1)}ms snapshot=${goodRes.timing.snapshotMs.toFixed(1)}ms semantic=${goodRes.timing.semanticMs.toFixed(1)}ms batchTypes(${goodRes.timing.typeNodeCount})=${goodRes.timing.batchTypesMs.toFixed(1)}ms batchSymbols(${goodRes.timing.symbolNodeCount})=${goodRes.timing.batchSymbolsMs.toFixed(1)}ms -> 0 diagnostics`,
  );

  const badRes = checkTriadProject(BAD_CONFIG, BAD_FILE);
  const expectedCodes = [
    "E1001",
    "E1002",
    "E1004",
    "E1005",
    "E1006",
    "E1007",
    "E2002",
    "E2004",
    "E4006",
    "E5001",
    "E5002",
  ];
  const gotCodes = new Set(badRes.diagnostics.map((d) => d.code));
  for (const code of expectedCodes) {
    assert(gotCodes.has(code), `bad.ts missing expected diagnostic ${code}; got ${[...gotCodes].join(", ")}`);
  }
  const unexpectedTs = badRes.diagnostics.filter((d) => d.code.startsWith("TS"));
  assert(unexpectedTs.length === 0, `bad.ts leaked raw TS errors: ${JSON.stringify(unexpectedTs)}`);
  console.log(
    `[Bet 2]  overlay on bad.ts: PASS (${badRes.diagnostics.length} diagnostics covering all 11 codes: ${expectedCodes.join(", ")})`,
  );

  // Lower strict/rt functions to typed IR with explicit Drops
  const host = openTsProject(SAMPLE_CONFIG);
  let irMod;
  let managedJs: string;
  try {
    const sf = host.getSourceFile(SAMPLE_FILE);
    assert(sf !== undefined, "sample SourceFile missing");
    irMod = lowerStrictFunctions(sf);
    managedJs = emitManagedJs(sf, irMod, CORE_FILE);
  } finally {
    host.close();
  }
  assert(irMod.fns.length === 2, `expected 2 strict/rt functions, got ${irMod.fns.length}`);

  // Bet 3: Pure native C Node-API + deterministic Drop (normal, early return, and trap unwind)
  const cSrc = emitNodeC(irMod);
  const cExports = compileAndLoadNodeAddon(cSrc, CACHE_DIR);
  const cSumNormal = cExports.dotWithScratch!(null, 10, false);
  assert(cSumNormal === 55, `C normal expected 55, got ${String(cSumNormal)}`);
  assert(cExports.triad_live_allocs!() === 0, `C leak after normal exit: ${String(cExports.triad_live_allocs!())}`);

  const cSumEarly = cExports.dotWithScratch!(null, 10, true);
  assert(cSumEarly === 1, `C early expected 1, got ${String(cSumEarly)}`);
  assert(cExports.triad_live_allocs!() === 0, `C leak after early return: ${String(cExports.triad_live_allocs!())}`);

  let cTrapped = false;
  try {
    cExports.dotWithScratch!(null, 0, false);
  } catch (e) {
    cTrapped = String(e).includes("[T004]");
  }
  assert(cTrapped, "C dotWithScratch(0, false) should trap T004");
  assert(cExports.triad_live_allocs!() === 0, `C leak after trap unwind: ${String(cExports.triad_live_allocs!())}`);
  console.log("[Bet 3]  native C Node-API + deterministic Drop: PASS (normal=55, early=1, T004 trap, live_allocs=0 on all paths)");

  // Bet 4: Same typed IR -> freestanding Wasm + parity + deterministic Drop
  const wasmSrc = emitWasmC(irMod);
  const wasm = await compileAndLoadWasm(wasmSrc, CACHE_DIR);
  const wSumNormal = wasm.exports.dotWithScratch!(0, 10, 0);
  assert(wSumNormal === cSumNormal, `Wasm normal parity mismatch: ${String(wSumNormal)} vs ${String(cSumNormal)}`);
  assert(wasm.exports.triad_live_allocs!() === 0, `Wasm leak after normal: ${String(wasm.exports.triad_live_allocs!())}`);

  const wSumEarly = wasm.exports.dotWithScratch!(0, 10, 1);
  assert(wSumEarly === cSumEarly, `Wasm early parity mismatch: ${String(wSumEarly)} vs ${String(cSumEarly)}`);
  assert(wasm.exports.triad_live_allocs!() === 0, `Wasm leak after early: ${String(wasm.exports.triad_live_allocs!())}`);

  let wTrapped = false;
  try {
    wasm.exports.dotWithScratch!(0, 0, 0);
  } catch (e) {
    wTrapped = String(e).includes("[T004]");
  }
  assert(wTrapped, "Wasm dotWithScratch(0, false) should trap T004");
  assert(wasm.exports.triad_live_allocs!() === 0, `Wasm leak after trap: ${String(wasm.exports.triad_live_allocs!())}`);
  console.log(`[Bet 4]  freestanding Wasm parity + Drop (${wasm.bytes.byteLength} B): PASS (exact C parity & live_allocs=0 on all paths)`);

  // End-to-end managed JS (via stripTypeScriptTypes) -> C native bridge
  mkdirSync(CACHE_DIR, { recursive: true });
  const jsOut = join(CACHE_DIR, "good.managed.mjs");
  writeFileSync(jsOut, managedJs);
  (globalThis as Record<string, unknown>).__triad_native = cExports;
  const mod = (await import(`${pathToFileURL(jsOut).href}?v=${Date.now()}`)) as {
    formatTag: (cfg: { prefix?: string }, xs: readonly number[], rawJson: string) => { kind: string; value?: string };
    runWorkflow: (log: { __triadCapability: true; info(msg: string): void }, alloc: unknown, n: number, early: boolean) => number;
  };
  const tagRes = mod.formatTag({ prefix: "xy" }, [42], "{\"ok\":true}");
  assert(tagRes.kind === "ok" && tagRes.value === "xy:42:hit:1", `unexpected formatTag result: ${JSON.stringify(tagRes)}`);
  const logged: string[] = [];
  const workflowRes = mod.runWorkflow(
    { __triadCapability: true, info: (m) => logged.push(m) },
    createHostAlloc(),
    10,
    false,
  );
  assert(workflowRes === 55 && logged[0] === "sum=55", `unexpected workflow result: ${workflowRes}, ${JSON.stringify(logged)}`);
  assert(cExports.triad_live_allocs!() === 0, "live_allocs must remain 0 after managed->C call");
  console.log("[E2E]    managed JS (stripTypeScriptTypes) -> C native addon: PASS (formatTag='xy:42:hit:1', workflow=55)");
}

await main();
