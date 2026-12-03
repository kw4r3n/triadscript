// Stage 4B SMT-LIB2 solver adapter: external `z3` / `cvc5` (`TRIAD_SMT` override) with `z3-solver` Wasm fallback.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename } from "node:path";

export type SmtStatus = "unsat" | "sat" | "unknown" | "timeout" | "error";
export type SmtValue = string | number | boolean;

export interface SmtQuery {
  readonly assertion: string;
  /** Maps user-facing variable name -> SMT symbol name. */
  readonly modelVars?: ReadonlyMap<string, string>;
}

export interface SmtCheckResult {
  readonly status: SmtStatus;
  readonly model?: Record<string, SmtValue>;
  readonly error?: string;
}

export interface SmtSolverInfo {
  readonly kind: "z3" | "cvc5" | "z3-wasm" | "custom";
  readonly id: string;
  readonly cmd?: string;
}

export interface SmtBatchOptions {
  readonly timeoutMs?: number;
  readonly logic?: "QF_LIA" | "QF_NIA";
  readonly solver?: SmtSolverInfo;
}

function isWinBatchCmd(cmd: string): boolean {
  return process.platform === "win32" && /\.(?:cmd|bat)$/i.test(cmd);
}

function quoteWinCmdArg(arg: string): string {
  return `"${arg.replace(/"/g, '""')}"`;
}

function buildWinCmdSpec(
  cmd: string,
  args: readonly string[],
): { readonly file: string; readonly args: string[] } {
  const cmdline = `"${[cmd, ...args].map(quoteWinCmdArg).join(" ")}"`;
  return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", cmdline] };
}

function killSmtChild(child: ChildProcess): void {
  if (process.platform === "win32" && child.pid !== undefined) {
    try {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      killer.on("error", () => {});
    } catch {
      // ignore taskkill spawn failure
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Ignore already-exited child.
  }
}

const binProbeCache = new Map<string, { readonly ok: true; readonly id: string }>();

function probeBinary(cmd: string): { readonly ok: boolean; readonly id: string } {
  const cacheKey = `${process.env.PATH ?? ""}\0${cmd}`;
  const cached = binProbeCache.get(cacheKey);
  if (cached) return cached;
  try {
    const out = isWinBatchCmd(cmd)
      ? (() => {
          const spec = buildWinCmdSpec(cmd, ["--version"]);
          const res = spawnSync(spec.file, spec.args, {
            encoding: "utf8",
            timeout: 2000,
            stdio: ["ignore", "pipe", "ignore"],
            windowsVerbatimArguments: true,
          });
          if (res.error || res.status !== 0) {
            throw res.error ?? new Error(`probeBinary exit ${res.status}`);
          }
          return res.stdout ?? "";
        })()
      : execFileSync(cmd, ["--version"], {
          encoding: "utf8",
          timeout: 2000,
          stdio: ["ignore", "pipe", "ignore"],
        });
    const first = out.trim().split(/\r?\n/)[0]?.trim() || basename(cmd);
    const res = { ok: true as const, id: first };
    binProbeCache.set(cacheKey, res);
    return res;
  } catch {
    return { ok: false, id: "" };
  }
}

function inferKind(cmd: string): SmtSolverInfo["kind"] {
  const b = basename(cmd).toLowerCase();
  if (b.includes("z3")) return "z3";
  if (b.includes("cvc5")) return "cvc5";
  return "custom";
}

let cachedZ3WasmId: string | undefined;

function getZ3WasmId(): string {
  if (cachedZ3WasmId) return cachedZ3WasmId;
  let version = "5.4.1";
  try {
    const pkgPath = createRequire(import.meta.url).resolve("z3-solver/package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    if (typeof pkg.version === "string" && pkg.version) version = pkg.version;
  } catch {
    // fallback to bundled default
  }
  cachedZ3WasmId = `z3-wasm@${version}`;
  return cachedZ3WasmId;
}

/** Detects which SMT solver backend is active (respecting `TRIAD_SMT`). */
export function detectSolver(): SmtSolverInfo {
  const env = process.env.TRIAD_SMT?.trim();
  if (env) {
    if (env.toLowerCase() === "wasm") return { kind: "z3-wasm", id: getZ3WasmId() };
    const kind = inferKind(env);
    const probed = probeBinary(env);
    return { kind, cmd: env, id: probed.ok ? probed.id : basename(env) };
  }
  const z3 = probeBinary("z3");
  if (z3.ok) return { kind: "z3", cmd: "z3", id: z3.id };
  const cvc5 = probeBinary("cvc5");
  if (cvc5.ok) return { kind: "cvc5", cmd: "cvc5", id: cvc5.id };
  return { kind: "z3-wasm", id: getZ3WasmId() };
}

type Z3WasmModule = Awaited<ReturnType<(typeof import("z3-solver"))["init"]>>;
type Z3WasmContext = ReturnType<Z3WasmModule["Z3"]["mk_context"]>;
let wasmPromise: Promise<Z3WasmModule> | undefined;
let wasmApi: Z3WasmModule | undefined;
let wasmCtx: Z3WasmContext | undefined;
let wasmCtxDirty = false;
let wasmQueue: Promise<unknown> = Promise.resolve();
const activeChildren = new Set<ChildProcess>();

async function getWasm(): Promise<Z3WasmModule> {
  if (wasmApi) return wasmApi;
  if (!wasmPromise) {
    wasmPromise = import("z3-solver")
      .then((m) => m.init())
      .then((api) => {
        wasmApi = api;
        return api;
      })
      .catch((err) => {
        wasmPromise = undefined;
        throw err;
      });
  }
  return wasmPromise;
}

/** Terminates active SMT child processes and `z3-solver` background Emscripten pthreads so Node/CLI processes exit cleanly. */
export async function shutdownSmt(): Promise<void> {
  for (const child of activeChildren) {
    killSmtChild(child);
  }
  activeChildren.clear();
  let pending: unknown;
  while (pending !== wasmQueue) {
    pending = wasmQueue;
    try {
      await pending;
    } catch {
      // Ignore queued task errors on shutdown.
    }
  }
  const p = wasmPromise;
  const api = wasmApi;
  const ctx = wasmCtx;
  wasmPromise = undefined;
  wasmApi = undefined;
  wasmCtx = undefined;
  wasmCtxDirty = false;
  wasmQueue = Promise.resolve();
  try {
    const resolved = api ?? (p ? await p : undefined);
    if (resolved) {
      if (ctx) {
        try {
          resolved.Z3.del_context(ctx);
        } catch {
          // Ignore context teardown errors on shutdown.
        }
      }
      const m = await import("z3-solver");
      await m.killThreads(resolved.em);
    }
  } catch {
    // Ignore teardown errors if Wasm failed to initialize.
  }
}

const MAX_TIMER_MS = 2_147_483_647;
const Q_MARKER = /^"?__TRIAD_Q_(\d+)__"?$/;
const M_MARKER = /^"?__TRIAD_M_(\d+)__"?$/;

interface SmtRunResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly elapsedMs: number;
}

function runExternal(
  solver: SmtSolverInfo,
  script: string,
  timeoutMs: number,
  queryCount = 1,
): Promise<SmtRunResult> {
  const cmd = solver.cmd!;
  const perMs = Math.max(1, Math.floor(timeoutMs));
  const args =
    solver.kind === "cvc5"
      ? ["--lang=smt2", `--tlimit-per=${perMs}`, "--produce-models", "-"]
      : ["-smt2", "-in"];
  const killMs = Math.min(MAX_TIMER_MS, perMs * Math.max(1, queryCount) + 2000);
  const startMs = Date.now();
  return new Promise((resolve) => {
    const child = isWinBatchCmd(cmd)
      ? (() => {
          const spec = buildWinCmdSpec(cmd, args);
          return spawn(spec.file, spec.args, {
            stdio: ["pipe", "pipe", "pipe"],
            windowsVerbatimArguments: true,
          });
        })()
      : spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"] });
    activeChildren.add(child);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killSmtChild(child);
    }, killMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d: string) => {
      stdout += d;
    });
    child.stderr.on("data", (d: string) => {
      stderr += d;
    });
    child.stdin.on("error", () => {});
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeChildren.delete(child);
      resolve({ stdout, stderr: `${stderr}\n${e.message}`, timedOut, elapsedMs: Date.now() - startMs });
    });
    child.on("close", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeChildren.delete(child);
      resolve({ stdout, stderr, timedOut, elapsedMs: Date.now() - startMs });
    });
    child.stdin.end(script);
  });
}

const utf8 = new TextEncoder();

async function evalWasmSmtLib2(wasm: Z3WasmModule, ctx: unknown, script: string): Promise<string> {
  // z3-solver@5.4.1's eval_smtlib2_string passes str via ccall (stringToUTF8OnStack), which restores the Emscripten C stack before the async pthread reads it.
  const em = wasm.em as {
    _malloc?: (n: number) => number;
    _free?: (p: number) => void;
    HEAPU8?: Uint8Array;
    async_call?: <T>(fn: () => void) => Promise<T>;
    _async_Z3_eval_smtlib2_string?: (ctx: number, ptr: number) => void;
  };
  if (em._malloc && em._free && em.HEAPU8 && em.async_call && em._async_Z3_eval_smtlib2_string) {
    const bytes = utf8.encode(`${script}\0`);
    const ptr = em._malloc(bytes.length);
    if (!ptr) throw new Error("z3-wasm: malloc failed");
    em.HEAPU8.set(bytes, ptr);
    try {
      return await em.async_call<string>(() =>
        em._async_Z3_eval_smtlib2_string!(ctx as number, ptr),
      );
    } finally {
      em._free(ptr);
    }
  }
  return await wasm.Z3.eval_smtlib2_string(
    ctx as Parameters<Z3WasmModule["Z3"]["eval_smtlib2_string"]>[0],
    script,
  );
}

function runWasm(script: string): Promise<SmtRunResult> {
  const task = wasmQueue.then(async (): Promise<SmtRunResult> => {
    const startMs = Date.now();
    let wasm: Z3WasmModule | undefined;
    try {
      wasm = await getWasm();
      const { Z3 } = wasm;
      if (!wasmCtx) {
        const cfg = Z3.mk_config();
        try {
          wasmCtx = Z3.mk_context(cfg);
          wasmCtxDirty = false;
        } finally {
          Z3.del_config(cfg);
        }
      }
      const ctx = wasmCtx;
      const fullScript = wasmCtxDirty ? `(reset)\n${script}` : script;
      wasmCtxDirty = true;
      const stdout = await evalWasmSmtLib2(wasm, ctx, fullScript);
      if (stdout.includes("(error")) {
        wasmCtx = undefined;
        wasmCtxDirty = false;
        try {
          Z3.del_context(ctx);
        } catch {
          // Ignore cleanup errors after SMT syntax/sort error.
        }
      }
      return { stdout, stderr: "", timedOut: false, elapsedMs: Date.now() - startMs };
    } catch (e) {
      if (wasm && wasmCtx) {
        const dead = wasmCtx;
        wasmCtx = undefined;
        wasmCtxDirty = false;
        try {
          wasm.Z3.del_context(dead);
        } catch {
          // Ignore cleanup errors.
        }
      }
      return {
        stdout: "",
        stderr: e instanceof Error ? e.message : String(e),
        timedOut: false,
        elapsedMs: Date.now() - startMs,
      };
    }
  });
  wasmQueue = task.catch(() => undefined);
  return task;
}

type SExpr = string | SExpr[];

function tokenizeSExpr(src: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch <= " ") {
      i++;
      continue;
    }
    if (ch === ";") {
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push(ch);
      i++;
      continue;
    }
    if (ch === "|") {
      const start = i++;
      while (i < src.length && src[i] !== "|") i++;
      if (i < src.length) i++;
      tokens.push(src.slice(start, i));
      continue;
    }
    if (ch === '"') {
      const start = i++;
      while (i < src.length) {
        if (src[i] === '"' && src[i + 1] === '"') {
          i += 2;
          continue;
        }
        if (src[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      tokens.push(src.slice(start, i));
      continue;
    }
    const start = i;
    while (i < src.length && src[i]! > " " && src[i] !== "(" && src[i] !== ")" && src[i] !== ";") {
      i++;
    }
    tokens.push(src.slice(start, i));
  }
  return tokens;
}

function parseSExprsWithBalance(src: string): { readonly sexprs: SExpr[]; readonly balanced: boolean } {
  const tokens = tokenizeSExpr(src);
  let pos = 0;
  let balanced = true;
  const parseOne = (): SExpr => {
    const tok = tokens[pos++]!;
    if (tok !== "(") return tok;
    const items: SExpr[] = [];
    while (pos < tokens.length && tokens[pos] !== ")") items.push(parseOne());
    if (tokens[pos] === ")") pos++;
    else balanced = false;
    return items;
  };
  const out: SExpr[] = [];
  while (pos < tokens.length) {
    if (tokens[pos] === ")") {
      balanced = false;
      pos++;
      continue;
    }
    out.push(parseOne());
  }
  return { sexprs: out, balanced };
}

function parseSExprs(src: string): SExpr[] {
  return parseSExprsWithBalance(src).sexprs;
}

function decodeSmtValue(v: SExpr): SmtValue | undefined {
  if (typeof v === "string") {
    if (v === "true") return true;
    if (v === "false") return false;
    if (/^\d+$/.test(v)) {
      const bi = BigInt(v);
      return bi <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(bi) : v;
    }
    if (v.startsWith('"') && v.endsWith('"')) return v.slice(1, -1);
    return v;
  }
  if (v.length === 2 && v[0] === "-" && typeof v[1] === "string" && /^\d+$/.test(v[1])) {
    const bi = -BigInt(v[1]);
    return bi >= -BigInt(Number.MAX_SAFE_INTEGER) ? Number(bi) : bi.toString();
  }
  return undefined;
}

function sexprKey(e: SExpr): string {
  if (typeof e === "string") {
    return e.startsWith("|") && e.endsWith("|") ? e.slice(1, -1) : e;
  }
  return `(${e.map(sexprKey).join(" ")})`;
}

function decodeValueList(
  pairList: SExpr[],
  symToName: ReadonlyMap<string, string | readonly string[]>,
): Record<string, SmtValue> {
  const out: Record<string, SmtValue> = {};
  for (const pair of pairList) {
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const key = sexprKey(pair[0]!);
    const mapped =
      symToName.get(key) ?? (typeof pair[0] === "string" ? symToName.get(pair[0]) : undefined);
    if (!mapped) continue;
    const val = decodeSmtValue(pair[1]!);
    if (val === undefined) continue;
    if (typeof mapped === "string") {
      out[mapped] = val;
    } else {
      for (const name of mapped) out[name] = val;
    }
  }
  return out;
}

/** Parses SMT-LIB2 `(get-value (...))` output into `displayName -> value`. */
export function parseGetValue(
  output: string,
  symToName: ReadonlyMap<string, string>,
): Record<string, SmtValue> {
  const out: Record<string, SmtValue> = {};
  for (const expr of parseSExprs(output)) {
    if (Array.isArray(expr)) Object.assign(out, decodeValueList(expr, symToName));
  }
  return out;
}

function buildHeader(
  solver: SmtSolverInfo,
  logic: "QF_LIA" | "QF_NIA",
  timeoutMs: number,
  withModels: boolean,
): string[] {
  const lines: string[] = [];
  if (withModels) lines.push("(set-option :produce-models true)");
  lines.push(`(set-logic ${logic})`);
  if (solver.kind === "z3" || solver.kind === "z3-wasm") {
    lines.push(`(set-option :timeout ${Math.max(1, Math.floor(timeoutMs))})`);
  }
  return lines;
}

/** Parses sentinel-framed batch stdout into per-query statuses without letting errors shift later queries. */
export function parseBatchStatuses(
  stdout: string,
  count: number,
  timedOut = false,
): { readonly statuses: SmtStatus[]; readonly errors: (string | undefined)[] } {
  const buckets: string[][] = Array.from({ length: count }, () => []);
  const preambleErrors: string[] = [];
  let curIdx = -1;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = Q_MARKER.exec(line);
    if (m) {
      const idx = Number(m[1]);
      curIdx = idx >= 0 && idx < count ? idx : -1;
      continue;
    }
    if (curIdx < 0) {
      if (line.startsWith("(error")) preambleErrors.push(line);
    } else {
      buckets[curIdx]!.push(line);
    }
  }
  if (preambleErrors.length > 0) {
    const err = preambleErrors[0]!;
    const st: SmtStatus = /timeout|canceled|resourceout/i.test(err) ? "timeout" : "error";
    return {
      statuses: Array.from({ length: count }, () => st),
      errors: Array.from({ length: count }, () => err),
    };
  }
  const statuses: SmtStatus[] = [];
  const errors: (string | undefined)[] = [];
  for (let i = 0; i < count; i++) {
    const lines = buckets[i]!;
    const errLine = lines.find((l) => l.startsWith("(error"));
    if (errLine) {
      const st: SmtStatus = /timeout|canceled|resourceout/i.test(errLine) ? "timeout" : "error";
      statuses.push(st);
      errors.push(st === "error" ? errLine : undefined);
      continue;
    }
    const statusLine = lines.find((l) => l === "unsat" || l === "sat" || l === "unknown");
    if (!statusLine) {
      statuses.push(timedOut ? "timeout" : "error");
      errors.push(undefined);
      continue;
    }
    let st: SmtStatus = statusLine as SmtStatus;
    if (
      st === "unknown" &&
      lines.some((l) =>
        l.startsWith("(:reason-unknown")
          ? /timeout|canceled|resourceout/i.test(l)
          : /\b(?:resourceout|timeout)\b/i.test(l),
      )
    ) {
      st = "timeout";
    }
    statuses.push(st);
    errors.push(undefined);
  }
  return { statuses, errors };
}

/** Runs a batch of verification queries against one shared SMT preamble, lazily fetching models for `sat` queries. */
export async function runSmtBatch(
  preamble: string,
  queries: readonly SmtQuery[],
  opts: SmtBatchOptions = {},
): Promise<SmtCheckResult[]> {
  if (!queries.length) return [];
  const solver = opts.solver ?? detectSolver();
  const timeoutMs = opts.timeoutMs ?? 2000;
  const logic = opts.logic ?? "QF_LIA";
  const isZ3 = solver.kind === "z3" || solver.kind === "z3-wasm";
  const run = (script: string, count: number) =>
    solver.kind === "z3-wasm" ? runWasm(script) : runExternal(solver, script, timeoutMs, count);

  const phase1 = [
    ...buildHeader(solver, logic, timeoutMs, false),
    preamble,
    ...queries.map(
      (q, i) => `(echo "__TRIAD_Q_${i}__")\n(push 1)\n(assert ${q.assertion})\n(check-sat)\n(pop 1)`,
    ),
    "",
  ].join("\n");

  const r1 = await run(phase1, queries.length);
  const { statuses, errors } = parseBatchStatuses(r1.stdout, queries.length, r1.timedOut);

  if (isZ3) {
    const unknownQueries = queries
      .map((q, i) => ({ q, i }))
      .filter(({ i }) => statuses[i] === "unknown");
    if (unknownQueries.length > 0) {
      const reasonScript = [
        ...buildHeader(solver, logic, timeoutMs, false),
        preamble,
        ...unknownQueries.map(
          ({ q }, j) =>
            `(echo "__TRIAD_Q_${j}__")\n(push 1)\n(assert ${q.assertion})\n(check-sat)\n(get-info :reason-unknown)\n(pop 1)`,
        ),
        "",
      ].join("\n");
      const rReason = await run(reasonScript, unknownQueries.length);
      const parsedReason = parseBatchStatuses(rReason.stdout, unknownQueries.length, rReason.timedOut);
      const rReasonStderr = rReason.stderr.trim() || undefined;
      for (let j = 0; j < unknownQueries.length; j++) {
        const idx = unknownQueries[j]!.i;
        const st = parsedReason.statuses[j]!;
        if (st === "timeout" || st === "unsat" || st === "sat" || st === "error") {
          statuses[idx] = st;
          const reasonErr = parsedReason.errors[j] ?? (st === "error" ? rReasonStderr : undefined);
          if (reasonErr !== undefined) errors[idx] = reasonErr;
        }
      }
    }
  }
  const cvc5TimedOut =
    solver.kind === "cvc5" &&
    (r1.timedOut ||
      /resourceout|timeout/i.test(r1.stderr) ||
      (queries.length === 1 && r1.elapsedMs >= timeoutMs * 0.9));
  const results: SmtCheckResult[] = statuses.map((rawStatus, i) => {
    const status: SmtStatus = rawStatus === "unknown" && cvc5TimedOut ? "timeout" : rawStatus;
    const errMsg = errors[i] ?? (r1.stderr.trim() || undefined);
    return {
      status,
      ...(status === "error" && errMsg ? { error: errMsg } : {}),
    };
  });

  const satQueries = queries
    .map((q, i) => ({ q, i }))
    .filter(({ q, i }) => statuses[i] === "sat" && q.modelVars && q.modelVars.size > 0);
  if (!satQueries.length) return results;

  const modelScript = [
    ...buildHeader(solver, logic, timeoutMs, true),
    preamble,
    ...satQueries.map(({ q }, j) => {
      const syms = [...new Set(q.modelVars!.values())];
      return `(echo "__TRIAD_M_${j}__")\n(push 1)\n(assert ${q.assertion})\n(check-sat)\n(get-value (${syms.join(" ")}))\n(pop 1)`;
    }),
    "",
  ].join("\n");

  const r2 = await run(modelScript, satQueries.length);
  const modelBuckets: string[] = Array.from({ length: satQueries.length }, () => "");
  const mPreambleErrors: string[] = [];
  let mIdx = -1;
  for (const rawLine of r2.stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const m = M_MARKER.exec(trimmed);
    if (m) {
      const idx = Number(m[1]);
      mIdx = idx >= 0 && idx < satQueries.length ? idx : -1;
    } else if (mIdx < 0) {
      if (trimmed.startsWith("(error")) mPreambleErrors.push(trimmed);
    } else {
      modelBuckets[mIdx] += `${rawLine}\n`;
    }
  }
  const isTimeoutErr = (msg: string): boolean => /timeout|canceled|resourceout/i.test(msg);
  if (mPreambleErrors.length > 0) {
    const err = mPreambleErrors[0]!;
    const st: SmtStatus = isTimeoutErr(err) ? "timeout" : "error";
    for (const { i } of satQueries) {
      results[i] = st === "error" ? { status: st, error: err } : { status: st };
    }
    return results;
  }
  const r2Stderr = r2.stderr.trim();
  for (let j = 0; j < satQueries.length; j++) {
    const { q, i } = satQueries[j]!;
    const { sexprs, balanced } = parseSExprsWithBalance(modelBuckets[j]!);
    const errExpr = sexprs.find((x) => Array.isArray(x) && x[0] === "error");
    if (errExpr) {
      const errText =
        modelBuckets[j]!.split(/\r?\n/).find((l) => l.trim().startsWith("(error"))?.trim() ?? r2Stderr;
      const st: SmtStatus = isTimeoutErr(errText) ? "timeout" : "error";
      results[i] = st === "error" && errText ? { status: st, error: errText } : { status: st };
      continue;
    }
    const satPos = sexprs.indexOf("sat");
    const valList = satPos >= 0 && satPos + 1 < sexprs.length ? sexprs[satPos + 1] : undefined;
    const uniqueSyms = new Set(q.modelVars!.values());
    if (balanced && satPos >= 0 && Array.isArray(valList) && valList.length >= uniqueSyms.size) {
      const symToNames = new Map<string, string[]>();
      for (const [disp, sym] of q.modelVars!) {
        const parsed = sym.startsWith("(") || sym.startsWith("|") ? parseSExprs(sym) : undefined;
        const key = parsed && parsed.length === 1 ? sexprKey(parsed[0]!) : sym;
        const list = symToNames.get(key);
        if (list) list.push(disp);
        else symToNames.set(key, [disp]);
      }
      const model = decodeValueList(valList, symToNames);
      if (Object.keys(model).length === q.modelVars!.size) {
        results[i] = { status: "sat", model };
        continue;
      }
    }
    const reasonTimeout =
      r2.timedOut ||
      isTimeoutErr(r2Stderr) ||
      /\b(?:resourceout|timeout|canceled)\b/i.test(modelBuckets[j]!);
    if (reasonTimeout) {
      results[i] = { status: "timeout" };
    } else if (sexprs.includes("unknown")) {
      results[i] = { status: "unknown" };
    } else {
      results[i] = { status: "error", ...(r2Stderr ? { error: r2Stderr } : {}) };
    }
  }
  return results;
}
