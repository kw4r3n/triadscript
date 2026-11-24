import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { createHostAlloc } from "../packages/core/src/index.ts";
import { compileAndLoadNodeAddon, compileAndLoadWasm, emitManagedJs, emitNodeC, emitWasmC } from "./emit-c.ts";
import { lowerStrictFunctions } from "./lower.ts";
import { checkTriadProject } from "./overlay.ts";
import { openTsProject } from "./ts-host.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CACHE_DIR = join(ROOT, ".triad-cache", "test");
const SAMPLE_CONFIG = join(ROOT, "spike/sample/tsconfig.json");
const SAMPLE_FILE = join(ROOT, "spike/sample/good.ts");
const BAD_CONFIG = join(ROOT, "spike/fixtures/tsconfig.json");
const BAD_FILE = join(ROOT, "spike/fixtures/bad.ts");
const CORE_FILE = join(ROOT, "packages/core/src/index.ts");

describe("TriadScript v0 vertical spike", () => {
  test("Bet 1a: unmodified stock tsc accepts good.ts with 0 errors", () => {
    expect(() =>
      execFileSync(join(ROOT, "node_modules/.bin/tsc"), ["-p", SAMPLE_CONFIG, "--noEmit"], {
        cwd: ROOT,
        stdio: "pipe",
      }),
    ).not.toThrow();
  });

  test("Bet 1b & 2: tsgo Checker + overlay passes good.ts and catches all 11 overlay codes on bad.ts", () => {
    const good = checkTriadProject(SAMPLE_CONFIG, SAMPLE_FILE);
    expect(good.diagnostics).toEqual([]);

    const bad = checkTriadProject(BAD_CONFIG, BAD_FILE);
    const codes = new Set(bad.diagnostics.map((d) => d.code));
    expect([...codes]).toEqual(
      expect.arrayContaining([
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
      ]),
    );
    expect(bad.diagnostics.filter((d) => d.code.startsWith("TS"))).toEqual([]);
  });

  test("Bet 3 & 4: strict/rt typed IR -> native C and Wasm match with zero leaks across normal, early-return, and trap paths", async () => {
    const host = openTsProject(SAMPLE_CONFIG);
    let irMod;
    let managedJs: string;
    try {
      const sf = host.getSourceFile(SAMPLE_FILE)!;
      irMod = lowerStrictFunctions(sf);
      managedJs = emitManagedJs(sf, irMod, CORE_FILE);
    } finally {
      host.close();
    }

    const cExports = compileAndLoadNodeAddon(emitNodeC(irMod), CACHE_DIR);
    const wasm = await compileAndLoadWasm(emitWasmC(irMod), CACHE_DIR);

    // Normal exit (f32 precision check with n=5000 too)
    for (const n of [10, 5000]) {
      const cVal = cExports.dotWithScratch!(null, n, false);
      const wVal = wasm.exports.dotWithScratch!(0, n, 0);
      expect(wVal).toBe(cVal);
      expect(cExports.triad_live_allocs!()).toBe(0);
      expect(wasm.exports.triad_live_allocs!()).toBe(0);
    }

    // Early return branch
    expect(cExports.dotWithScratch!(null, 10, true)).toBe(1);
    expect(wasm.exports.dotWithScratch!(0, 10, 1)).toBe(1);
    expect(cExports.triad_live_allocs!()).toBe(0);
    expect(wasm.exports.triad_live_allocs!()).toBe(0);

    // T004 requires trap (n=0, early=false) + T002 bounds trap (n=0, early=true)
    expect(() => cExports.dotWithScratch!(null, 0, false)).toThrow(/\[T004\]/);
    expect(() => wasm.exports.dotWithScratch!(0, 0, 0)).toThrow(/\[T004\]/);
    expect(() => cExports.dotWithScratch!(null, 0, true)).toThrow(/\[T002\]/);
    expect(() => wasm.exports.dotWithScratch!(0, 0, 1)).toThrow(/\[T002\]/);
    expect(cExports.triad_live_allocs!()).toBe(0);
    expect(wasm.exports.triad_live_allocs!()).toBe(0);

    // Managed JS via stripTypeScriptTypes calling C native addon
    mkdirSync(CACHE_DIR, { recursive: true });
    const jsOut = join(CACHE_DIR, "good.managed.mjs");
    writeFileSync(jsOut, managedJs);
    (globalThis as Record<string, unknown>).__triad_native = cExports;
    const mod = (await import(`${pathToFileURL(jsOut).href}?v=${Date.now()}`)) as {
      formatTag: (cfg: { prefix?: string }, xs: readonly number[], rawJson: string) => { kind: string; value?: string };
      runWorkflow: (log: { __triadCapability: true; info(msg: string): void }, alloc: unknown, n: number, early: boolean) => number;
    };

    expect(mod.formatTag({}, [], "{}")).toEqual({ kind: "err", error: "empty" });
    expect(mod.formatTag({ prefix: "ok" }, [7], "{\"a\":1}")).toEqual({ kind: "ok", value: "ok:7:none:1" });

    const logs: string[] = [];
    const out = mod.runWorkflow({ __triadCapability: true, info: (m) => logs.push(m) }, createHostAlloc(), 10, false);
    expect(out).toBe(55);
    expect(logs).toEqual(["sum=55"]);
    expect(cExports.triad_live_allocs!()).toBe(0);
  });
});
