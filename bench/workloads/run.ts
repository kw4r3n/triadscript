// One command: `pnpm bench:workloads` (or `node bench/workloads/run.ts --quick` for fast local iteration).
// Builds and runs t1..t5 across Triad C dev, C release, Wasm dev, Wasm release (and Rust if rustc is present),
// plus the `m` allocation/boundary micro-benchmarks and Wasm `alloc_small` scaling.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildProject,
  createTsSession,
  shutdownSmt,
  type BuildBackend,
  type BuildProjectResult,
  type TsHostSession,
} from "../../packages/compiler/src/index.ts";

const here = import.meta.dirname;
const tsconfigPath = join(here, "tsconfig.json");

const cliArgs = process.argv.slice(2);
let quick = false;
for (const arg of cliArgs) {
  if (arg === "--quick") {
    quick = true;
  } else {
    throw new Error(`unknown argument '${arg}' (supported: --quick)`);
  }
}

const RUNS = quick ? 1 : 3;
const TASKS = [
  { id: "t1", label: "t1 tokenizer (16,000,000 B)", quickN: "40000" },
  { id: "t2", label: "t2 word frequency (4,000,000 words)", quickN: "20000" },
  { id: "t3", label: "t3 binary search tree (800,000 keys)", quickN: "10000" },
  { id: "t4", label: "t4 grouping (8,000,000 pairs)", quickN: "40000" },
  { id: "t5", label: "t5 event merge (2 x 4,000,000 events)", quickN: "20000" },
] as const;

type TriadVariantKey = "cDev" | "cRel" | "wasmDev" | "wasmRel";

const TRIAD_VARIANTS: readonly {
  readonly key: TriadVariantKey;
  readonly label: string;
  readonly backend: BuildBackend;
  readonly release: boolean;
}[] = [
  { key: "cDev", label: "triad C dev", backend: "c", release: false },
  { key: "cRel", label: "triad C release", backend: "c", release: true },
  { key: "wasmDev", label: "triad Wasm dev", backend: "wasm", release: false },
  { key: "wasmRel", label: "triad Wasm release", backend: "wasm", release: true },
];

const MICRO_NAMES = [
  "alloc_small",
  "push_grow",
  "call_scalar",
  "call_slice_small",
  "call_slice_large",
] as const;

const WASM_ALLOC_COUNTS: readonly number[] = quick
  ? [1000, 2000]
  : [10000, 20000, 40000, 1000000];

interface TaskSample {
  readonly bestMs: number;
  readonly checksum: string;
}

interface MicroRow {
  readonly n: number;
  readonly totalMs: number;
  readonly perOpNs: number;
  readonly chk: string;
}

function hasRustc(): boolean {
  try {
    execFileSync("rustc", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function parseTaskOutput(out: string): TaskSample {
  for (const line of out.trim().split("\n")) {
    if (!line.startsWith("task=")) continue;
    const kv = new Map<string, string>();
    for (const part of line.trim().split(/\s+/)) {
      const eq = part.indexOf("=");
      if (eq > 0) kv.set(part.slice(0, eq), part.slice(eq + 1));
    }
    const bestMs = Number(kv.get("best_ms"));
    const checksum = kv.get("checksum");
    if (!Number.isFinite(bestMs) || !checksum) break;
    return { bestMs, checksum };
  }
  throw new Error(`failed to parse task output:\n${out}`);
}

function parseMicroOutput(out: string): Map<string, MicroRow> {
  const rows = new Map<string, MicroRow>();
  for (const line of out.trim().split("\n")) {
    if (!line.startsWith("micro=")) continue;
    const kv = new Map<string, string>();
    for (const part of line.trim().split(/\s+/)) {
      const eq = part.indexOf("=");
      if (eq > 0) kv.set(part.slice(0, eq), part.slice(eq + 1));
    }
    const name = kv.get("micro");
    const n = Number(kv.get("n"));
    const totalMs = Number(kv.get("total_ms"));
    const perOpNs = Number(kv.get("per_op_ns"));
    const chk = kv.get("chk");
    if (
      !name ||
      !Number.isFinite(n) ||
      !Number.isFinite(totalMs) ||
      !Number.isFinite(perOpNs) ||
      chk === undefined
    ) {
      throw new Error(`failed to parse micro line: ${line}`);
    }
    rows.set(name, { n, totalMs, perOpNs, chk });
  }
  return rows;
}

function runCommandBest(cmd: string, args: readonly string[], runs: number): TaskSample {
  let bestMs = Infinity;
  let checksum = "";
  for (let i = 0; i < runs; i++) {
    const sample = parseTaskOutput(execFileSync(cmd, args, { encoding: "utf8" }));
    if (checksum && sample.checksum !== checksum) {
      throw new Error(
        `checksum mismatch across runs of ${cmd} ${args.join(" ")}: ${checksum} vs ${sample.checksum}`,
      );
    }
    checksum = sample.checksum;
    if (sample.bestMs < bestMs) bestMs = sample.bestMs;
  }
  return { bestMs, checksum };
}

function compileRust(srcPath: string, outBin: string): void {
  execFileSync("rustc", ["--edition", "2021", "-C", "opt-level=3", "-o", outBin, srcPath], {
    stdio: "inherit",
  });
}

async function buildTriadApp(params: {
  readonly entryFile: string;
  readonly outDir: string;
  readonly backend: BuildBackend;
  readonly release: boolean;
  readonly cCacheDir: string;
  readonly wasmCacheDir: string;
  readonly session: TsHostSession;
}): Promise<BuildProjectResult> {
  const res = await buildProject({
    entryFile: params.entryFile,
    outDir: params.outDir,
    target: "node",
    backend: params.backend,
    mode: "app",
    release: params.release,
    proveCache: false,
    nativeOptions: { cacheDir: params.cCacheDir },
    wasmOptions: { cacheDir: params.wasmCacheDir },
    session: params.session,
    tsconfigPath,
  });
  const errors = res.diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0) {
    throw new Error(
      `build failed for ${params.entryFile} (${params.backend}${params.release ? " --release" : ""}): ${JSON.stringify(errors)}`,
    );
  }
  return res;
}

function fmtCell(ms: number, baseMs?: number): string {
  const base = `${ms.toFixed(1)} ms`;
  return baseMs !== undefined && baseMs > 0 ? `${base} (${(ms / baseMs).toFixed(2)}x)` : base;
}

function fmtNs(ns: number): string {
  return ns >= 100 ? `${ns.toFixed(1)} ns` : `${ns.toFixed(2)} ns`;
}

function fmtProved(cRelElim?: number, wasmRelElim?: number): string {
  const cStr = cRelElim !== undefined ? String(cRelElim) : "n/a";
  const wStr = wasmRelElim !== undefined ? String(wasmRelElim) : "n/a";
  return cStr === wStr ? cStr : `C:${cStr}/W:${wStr}`;
}

const rustAvailable = hasRustc();
if (!rustAvailable) {
  console.log("note: rustc not found; omitting Rust columns");
}
if (quick) {
  console.log("note: --quick mode active (1 run, reduced N; Rust skipped except t2)");
}

const tmpDir = mkdtempSync(join(tmpdir(), "triad-workloads-"));
const cCacheDir = join(tmpDir, "c-cache");
const wasmCacheDir = join(tmpDir, "wasm-cache");
mkdirSync(cCacheDir, { recursive: true, mode: 0o700 });
mkdirSync(wasmCacheDir, { recursive: true, mode: 0o700 });
chmodSync(cCacheDir, 0o700);
chmodSync(wasmCacheDir, 0o700);

const session = createTsSession();
try {
  let bad = false;

  console.log(`## Workloads (min best_ms over ${RUNS} run${RUNS === 1 ? "" : "s"})`);
  const showRustTaskCols = rustAvailable && !quick;
  console.log(
    showRustTaskCols
      ? "| Task | checksum | triad C dev | triad C release | triad Wasm dev | triad Wasm release | provedEliminated | rust-same | rust-idiom |"
      : "| Task | checksum | triad C dev | triad C release | triad Wasm dev | triad Wasm release | provedEliminated |",
  );
  console.log(
    showRustTaskCols
      ? "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
      : "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  );

  for (const task of TASKS) {
    const dir = join(here, task.id);
    const entryFile = join(dir, `${task.id}.ts`);
    const taskArgs = quick ? [task.quickN] : [];

    const built: Partial<Record<TriadVariantKey, BuildProjectResult>> = {};
    const samples: Record<string, TaskSample> = {};

    for (const v of TRIAD_VARIANTS) {
      const outDir = join(tmpDir, `${task.id}-${v.key}`);
      const res = await buildTriadApp({
        entryFile,
        outDir,
        backend: v.backend,
        release: v.release,
        cCacheDir,
        wasmCacheDir,
        session,
      });
      built[v.key] = res;
      samples[v.key] = runCommandBest(process.execPath, [join(outDir, "app.js"), ...taskArgs], RUNS);
    }

    if (rustAvailable && (!quick || task.id === "t2")) {
      const sameBin = join(tmpDir, `${task.id}-rust-same`);
      const idiomBin = join(tmpDir, `${task.id}-rust-idiom`);
      compileRust(join(dir, `${task.id}_same.rs`), sameBin);
      compileRust(join(dir, `${task.id}_idiom.rs`), idiomBin);
      const rustArgs = quick && task.id === "t2" ? [task.quickN] : [];
      samples.rustSame = runCommandBest(sameBin, rustArgs, RUNS);
      samples.rustIdiom = runCommandBest(idiomBin, rustArgs, RUNS);
    }

    const chks = new Set(Object.values(samples).map((s) => s.checksum));
    const checksum = chks.size === 1 ? [...chks][0]! : "MISMATCH";
    if (chks.size !== 1) {
      bad = true;
      console.error(
        `checksum mismatch in ${task.id}: ${Object.entries(samples)
          .map(([k, v]) => `${k}=${v.checksum}`)
          .join(", ")}`,
      );
    }

    const base = showRustTaskCols ? samples.rustSame?.bestMs : undefined;
    const cols = [
      quick ? `${task.id} (n=${task.quickN})` : task.label,
      checksum,
      fmtCell(samples.cDev!.bestMs, base),
      fmtCell(samples.cRel!.bestMs, base),
      fmtCell(samples.wasmDev!.bestMs, base),
      fmtCell(samples.wasmRel!.bestMs, base),
      fmtProved(built.cRel?.provedEliminated, built.wasmRel?.provedEliminated),
      ...(showRustTaskCols
        ? [fmtCell(samples.rustSame!.bestMs), fmtCell(samples.rustIdiom!.bestMs, base)]
        : []),
    ];
    console.log(`| ${cols.join(" | ")} |`);
  }

  const mPath = join(here, "m", "m.ts");
  const mArgs = quick ? ["2000", "smoke"] : [];
  const mBuilt: Partial<Record<TriadVariantKey, BuildProjectResult>> = {};
  const mMains: Partial<Record<TriadVariantKey, string>> = {};
  const mRows: Partial<Record<TriadVariantKey, Map<string, MicroRow>>> = {};

  for (const v of TRIAD_VARIANTS) {
    const outDir = join(tmpDir, `m-${v.key}`);
    mBuilt[v.key] = await buildTriadApp({
      entryFile: mPath,
      outDir,
      backend: v.backend,
      release: v.release,
      cCacheDir,
      wasmCacheDir,
      session,
    });
    const appPath = join(outDir, "app.js");
    mMains[v.key] = appPath;
    mRows[v.key] = parseMicroOutput(execFileSync(process.execPath, [appPath, ...mArgs], { encoding: "utf8" }));
  }

  let mRust: Map<string, MicroRow> | undefined;
  if (rustAvailable && !quick) {
    const mRustBin = join(tmpDir, "m-rust");
    compileRust(join(here, "m", "m.rs"), mRustBin);
    mRust = parseMicroOutput(execFileSync(mRustBin, [], { encoding: "utf8" }));
  }

  console.log("");
  console.log(
    `## Allocation and boundary (\`m\`; provedEliminated=${fmtProved(mBuilt.cRel?.provedEliminated, mBuilt.wasmRel?.provedEliminated)})`,
  );
  const showRustMicro = rustAvailable && !quick;
  console.log(
    showRustMicro
      ? "| Measurement | n | triad C dev | triad C release | triad Wasm dev | triad Wasm release | Rust |"
      : "| Measurement | n | triad C dev | triad C release | triad Wasm dev | triad Wasm release |",
  );
  console.log(
    showRustMicro
      ? "| --- | ---: | ---: | ---: | ---: | ---: | ---: |"
      : "| --- | ---: | ---: | ---: | ---: | ---: |",
  );

  for (const name of MICRO_NAMES) {
    const cDevRow = mRows.cDev!.get(name)!;
    const cRelRow = mRows.cRel!.get(name)!;
    const wDevRow = mRows.wasmDev!.get(name)!;
    const wRelRow = mRows.wasmRel!.get(name)!;
    const rRow = mRust?.get(name);
    const chks = new Set([cDevRow.chk, cRelRow.chk, wDevRow.chk, wRelRow.chk]);
    if (rRow) chks.add(rRow.chk);
    if (chks.size !== 1) {
      bad = true;
      console.error(
        `micro checksum mismatch in ${name}: Cdev=${cDevRow.chk}, Crel=${cRelRow.chk}, Wdev=${wDevRow.chk}, Wrel=${wRelRow.chk}${rRow ? `, Rust=${rRow.chk}` : ""}`,
      );
    }
    const cols = [
      name,
      String(cDevRow.n),
      `${fmtNs(cDevRow.perOpNs)} (${cDevRow.totalMs} ms)`,
      `${fmtNs(cRelRow.perOpNs)} (${cRelRow.totalMs} ms)`,
      `${fmtNs(wDevRow.perOpNs)} (${wDevRow.totalMs} ms)`,
      `${fmtNs(wRelRow.perOpNs)} (${wRelRow.totalMs} ms)`,
      ...(showRustMicro
        ? [rRow ? `${fmtNs(rRow.perOpNs)} (${rRow.totalMs.toFixed(3)} ms)` : "n/a"]
        : []),
    ];
    console.log(`| ${cols.join(" | ")} |`);
  }

  console.log("");
  console.log("## Wasm `alloc_small` scaling");
  console.log("| Count (N) | Wasm dev total_ms | Wasm dev per_op_ns | vs first | Wasm rel total_ms | Wasm rel per_op_ns | chk |");
  console.log("| ---: | ---: | ---: | ---: | ---: | ---: | ---: |");

  let baseFirst: number | undefined;
  for (const count of WASM_ALLOC_COUNTS) {
    const devRow =
      !quick && count === 1000000
        ? mRows.wasmDev!.get("alloc_small")!
        : parseMicroOutput(
            execFileSync(process.execPath, [mMains.wasmDev!, String(count), "alloc_small"], {
              encoding: "utf8",
            }),
          ).get("alloc_small")!;
    const relRow =
      !quick && count === 1000000
        ? mRows.wasmRel!.get("alloc_small")!
        : parseMicroOutput(
            execFileSync(process.execPath, [mMains.wasmRel!, String(count), "alloc_small"], {
              encoding: "utf8",
            }),
          ).get("alloc_small")!;
    if (devRow.chk !== relRow.chk) {
      bad = true;
      console.error(
        `Wasm alloc_small checksum mismatch at ${count}: dev=${devRow.chk}, rel=${relRow.chk}`,
      );
    }
    if (baseFirst === undefined) baseFirst = devRow.totalMs;
    const ratio = baseFirst > 0 ? `${(devRow.totalMs / baseFirst).toFixed(2)}x` : "n/a";
    console.log(
      `| ${count} | ${devRow.totalMs} | ${fmtNs(devRow.perOpNs)} | ${ratio} | ${relRow.totalMs} | ${fmtNs(relRow.perOpNs)} | ${devRow.chk} |`,
    );
  }

  if (bad) process.exitCode = 1;
} finally {
  await shutdownSmt();
  session.close();
  rmSync(tmpDir, { recursive: true, force: true });
}
