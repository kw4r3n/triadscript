import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import {
  buildProject,
  checkFiles,
  shutdownSmt,
  type BuildBackend,
} from "../src/index.ts";
import { REPO_ROOT, useSharedTsSession } from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-5c2-bench-smoke-");
const TSC_BIN = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
const WORKLOADS_DIR = join(REPO_ROOT, "bench", "workloads");
const WORKLOADS_TSCONFIG = join(WORKLOADS_DIR, "tsconfig.json");

const TASK_SPECS = [
  { id: "t1", smokeN: "4000", fullN: "16000000", expectedFullChecksum: "1282472460" },
  { id: "t2", smokeN: "2000", fullN: "4000000", expectedFullChecksum: "4274193343" },
  { id: "t3", smokeN: "2000", fullN: "800000", expectedFullChecksum: "2574783783" },
  { id: "t4", smokeN: "4000", fullN: "8000000", expectedFullChecksum: "2207450853" },
  { id: "t5", smokeN: "2000", fullN: "4000000", expectedFullChecksum: "3321175533" },
] as const;

const EXPECTED_MICRO_NAMES = [
  "alloc_small",
  "push_grow",
  "call_scalar",
  "call_slice_small",
  "call_slice_large",
] as const;

let cachedHasRustc: boolean | undefined;
function hasRustc(): boolean {
  if (cachedHasRustc === undefined) {
    cachedHasRustc = spawnSync("rustc", ["--version"], { stdio: "ignore" }).status === 0;
  }
  return cachedHasRustc;
}

function parseKvLine(line: string): Map<string, string> {
  const kv = new Map<string, string>();
  for (const part of line.trim().split(/\s+/)) {
    const eq = part.indexOf("=");
    if (eq > 0) kv.set(part.slice(0, eq), part.slice(eq + 1));
  }
  return kv;
}

function parseTaskLine(stdout: string, expectedId: string): {
  readonly n: string;
  readonly checksum: string;
} {
  const line = stdout
    .trim()
    .split("\n")
    .find((l) => l.startsWith(`task=${expectedId} `));
  expect(line, `missing task=${expectedId} output in:\n${stdout}`).toBeDefined();
  const kv = parseKvLine(line!);
  expect(kv.get("variant")).toBe("triad");
  const n = kv.get("n");
  const checksum = kv.get("checksum");
  expect(n).toBeDefined();
  expect(checksum).toBeDefined();
  expect(Number.isFinite(Number(kv.get("best_ms")))).toBe(true);
  expect(Number.isFinite(Number(kv.get("median_ms")))).toBe(true);
  return { n: n!, checksum: checksum! };
}

function parseMicroLines(stdout: string): Map<string, { readonly n: string; readonly chk: string }> {
  const out = new Map<string, { readonly n: string; readonly chk: string }>();
  for (const line of stdout.trim().split("\n")) {
    if (!line.startsWith("micro=")) continue;
    const kv = parseKvLine(line);
    const name = kv.get("micro");
    const n = kv.get("n");
    const chk = kv.get("chk");
    if (name && n !== undefined && chk !== undefined) {
      out.set(name, { n, chk });
    }
  }
  return out;
}

function runBuiltApp(appPath: string, args: readonly string[]): string {
  const res = spawnSync(process.execPath, [appPath, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  expect(res.status, `${appPath} stderr:\n${res.stderr}`).toBe(0);
  expect(res.stderr).toBe("");
  return res.stdout;
}

afterAll(async () => {
  await shutdownSmt();
});

describe("Stage 5C-2-2: bench/workloads port, tsc, checkFiles, and C dev / C --release / Wasm parity", () => {
  test("passes tsc (types:[]), checkFiles, and package/self-containment checks", () => {
    const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    expect(rootPkg.scripts?.["bench:workloads"]).toBe("node bench/workloads/run.ts");

    const readme = readFileSync(join(WORKLOADS_DIR, "README.md"), "utf8");
    expect(readme).toContain("pnpm bench:workloads");

    const tscRes = spawnSync(
      process.execPath,
      [TSC_BIN, "-p", WORKLOADS_TSCONFIG, "--noEmit"],
      { encoding: "utf8" },
    );
    expect(tscRes.status, `${tscRes.stdout}\n${tscRes.stderr}`).toBe(0);

    const workloadFiles = [
      ...TASK_SPECS.map((t) => join(WORKLOADS_DIR, t.id, `${t.id}.ts`)),
      join(WORKLOADS_DIR, "m", "m.ts"),
    ];
    for (const f of workloadFiles) {
      expect(readFileSync(f, "utf8")).not.toContain("szigyr");
    }

    const chk = checkFiles(workloadFiles, {
      session: getSession(),
      tsconfigPath: WORKLOADS_TSCONFIG,
    });
    expect(chk.diagnostics).toEqual([]);
  }, 30_000);

  test("t1..t5 and m pass tiny smoke parity (C dev, C --release with provedEliminated > 0, Wasm dev) and full-scale t1..t5 checksums", async () => {
    const tmp = makeTempDir("triad-bench-smoke-");
    const cCacheDir = join(tmp, "c-cache");
    const wasmCacheDir = join(tmp, "wasm-cache");
    mkdirSync(cCacheDir, { recursive: true, mode: 0o700 });
    mkdirSync(wasmCacheDir, { recursive: true, mode: 0o700 });
    chmodSync(cCacheDir, 0o700);
    chmodSync(wasmCacheDir, 0o700);

    const buildVariant = async (
      entryFile: string,
      outName: string,
      backend: BuildBackend,
      release: boolean,
    ) => {
      const outDir = join(tmp, outName);
      const res = await buildProject({
        entryFile,
        outDir,
        target: "node",
        backend,
        mode: "app",
        release,
        proveCache: false,
        nativeOptions: { cacheDir: cCacheDir },
        wasmOptions: { cacheDir: wasmCacheDir },
        session: getSession(),
        tsconfigPath: WORKLOADS_TSCONFIG,
      });
      expect(res.diagnostics, `${outName} diagnostics`).toEqual([]);
      return { res, appPath: join(outDir, "app.js") };
    };

    for (const task of TASK_SPECS) {
      const entryFile = join(WORKLOADS_DIR, task.id, `${task.id}.ts`);
      const cDev = await buildVariant(entryFile, `${task.id}-c-dev`, "c", false);
      const cRel = await buildVariant(entryFile, `${task.id}-c-rel`, "c", true);
      const wasmDev = await buildVariant(entryFile, `${task.id}-wasm-dev`, "wasm", false);

      expect(cRel.res.provedEliminated ?? 0, `${task.id} provedEliminated`).toBeGreaterThan(0);
      expect(cRel.res.proveResult?.summary.failed).toBe(0);
      expect(cRel.res.proveResult?.summary.timeout).toBe(0);

      const smokeChks = new Set<string>();
      for (const built of [cDev, cRel, wasmDev]) {
        const parsed = parseTaskLine(runBuiltApp(built.appPath, [task.smokeN]), task.id);
        expect(parsed.n).toBe(task.smokeN);
        smokeChks.add(parsed.checksum);
      }
      if (task.id === "t2" && hasRustc()) {
        const rustBin = join(tmp, "t2-rust-same");
        const compile = spawnSync(
          "rustc",
          ["--edition", "2021", "-C", "opt-level=3", "-o", rustBin, join(WORKLOADS_DIR, "t2", "t2_same.rs")],
          { encoding: "utf8" },
        );
        expect(compile.status, compile.stderr).toBe(0);
        const rustRun = spawnSync(rustBin, [task.smokeN], { encoding: "utf8" });
        expect(rustRun.status, rustRun.stderr).toBe(0);
        const rustLine = rustRun.stdout.trim().split("\n").find((l) => l.startsWith("task=t2 "));
        expect(rustLine).toBeDefined();
        smokeChks.add(parseKvLine(rustLine!).get("checksum")!);
      }
      expect(smokeChks.size, `${task.id} smoke checksum parity`).toBe(1);

      // Verify full-scale checksum matches szigyr / Rust reference using the already-built C --release binary.
      const fullParsed = parseTaskLine(runBuiltApp(cRel.appPath, []), task.id);
      expect(fullParsed.n).toBe(task.fullN);
      expect(fullParsed.checksum).toBe(task.expectedFullChecksum);
    }

    // Micro-benchmarks (`m 1000 smoke`) across C dev, C --release, Wasm dev
    const mEntry = join(WORKLOADS_DIR, "m", "m.ts");
    const mCDev = await buildVariant(mEntry, "m-c-dev", "c", false);
    const mCRel = await buildVariant(mEntry, "m-c-rel", "c", true);
    const mWasmDev = await buildVariant(mEntry, "m-wasm-dev", "wasm", false);

    expect(mCRel.res.provedEliminated ?? 0, "m provedEliminated").toBeGreaterThan(0);

    const mCDevRows = parseMicroLines(runBuiltApp(mCDev.appPath, ["1000", "smoke"]));
    const mCRelRows = parseMicroLines(runBuiltApp(mCRel.appPath, ["1000", "smoke"]));
    const mWasmRows = parseMicroLines(runBuiltApp(mWasmDev.appPath, ["1000", "smoke"]));

    for (const name of EXPECTED_MICRO_NAMES) {
      const r1 = mCDevRows.get(name);
      const r2 = mCRelRows.get(name);
      const r3 = mWasmRows.get(name);
      expect(r1, `cDev missing ${name}`).toBeDefined();
      expect(r2, `cRel missing ${name}`).toBeDefined();
      expect(r3, `wasmDev missing ${name}`).toBeDefined();
      expect(r1!.chk).toBe(r2!.chk);
      expect(r1!.chk).toBe(r3!.chk);
    }
    expect(mCDevRows.get("alloc_small")?.n).toBe("1000");
    expect(mCDevRows.get("push_grow")?.n).toBe("2000");
    expect(mCDevRows.get("call_scalar")?.n).toBe("2000");
    expect(mCDevRows.get("call_slice_small")?.n).toBe("2000");
    expect(mCDevRows.get("call_slice_large")?.n).toBe("16");

    // Also verify `m.ts` `"alloc_small"` single-measurement mode (used for Wasm scaling)
    const allocOnlyRows = parseMicroLines(runBuiltApp(mWasmDev.appPath, ["500", "alloc_small"]));
    expect([...allocOnlyRows.keys()]).toEqual(["alloc_small"]);
    expect(allocOnlyRows.get("alloc_small")?.n).toBe("500");
  }, 120_000);
});
