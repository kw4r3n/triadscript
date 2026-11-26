// Stage 2C-1: Cached freestanding Wasm (`clang --target=wasm32` + `wasm-ld`) builder and full-parity JS host runtime.
// Maintains a private (`0o700`, uid-verified) cache with atomic temp+rename and age-based pruning,
// distinguishing toolchain/linker failures (CLI exit 2) from generated Wasm compile/link/load failures (CLI exit 70).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { threadId } from "node:worker_threads";
import type { Pos, TrapCode, trap } from "@triad/core";
import type { IrModule } from "./ir.ts";
import {
  canonicalStrictTypeKey,
  handleT,
  isOwnedStrictType,
  optionT,
  sliceT,
  unwrapBorrow,
  vecT,
  type StrictType,
} from "./strict-types.ts";
import { cLayoutKey } from "./emit-c-types.ts";
import {
  emitWasmBundle,
  type WasmFnSchema,
  type WasmHandleClassSchema,
  type WasmHandleKind,
  type WasmLayoutMetaSpec,
  type WasmModuleSchema,
} from "./emit-c-wasm.ts";
import {
  NativeBuildError,
  pruneCacheDir,
  type NativeAddon,
  type NativeBuildErrorKind,
  type NativeInstance,
} from "./native.ts";

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export const WASM_CFLAGS: readonly string[] = [
  "--target=wasm32",
  "-std=gnu11",
  "-O2",
  "-nostdlib",
  "-ffreestanding",
  "-ffp-contract=off",
  "-fno-fast-math",
  "-fexcess-precision=standard",
  "-w",
];

// Explicit host imports only (`import_module("env")`): never pass `--allow-undefined`.
export const WASM_LDFLAGS: readonly string[] = [
  "--no-entry",
  "--stack-first",
  "-z",
  "stack-size=1048576",
];

/**
 * Error raised while building or loading a Wasm module.
 * Extends `NativeBuildError` so CLI exit-code dispatch (`2` toolchain / `70` compile) is unified.
 */
export class WasmBuildError extends NativeBuildError {
  constructor(kind: NativeBuildErrorKind, message: string) {
    super(kind, message);
    this.name = "WasmBuildError";
  }
}

export interface BuildWasmOptions {
  readonly clang?: string;
  readonly wasmLd?: string;
  readonly cacheDir?: string;
  readonly pruneMaxEntries?: number;
  readonly pruneMaxAgeMs?: number;
}

export interface BuildWasmResult {
  readonly path: string;
  readonly hash: string;
  readonly cached: boolean;
}

interface ResolvedWasmToolchain {
  readonly clang: string;
  readonly clangArgs: readonly string[];
  readonly wasmLd: string;
  readonly wasmLdArgs: readonly string[];
}

interface WasmMemory {
  readonly buffer: ArrayBuffer;
}
interface WasmModule {}
interface WasmInstance {
  readonly exports: Record<string, unknown>;
}
interface WasmGlobal {
  readonly Module: new (bytes: Uint8Array) => WasmModule;
  readonly Instance: new (mod: WasmModule, imports?: Record<string, Record<string, unknown>>) => WasmInstance;
}

const WasmApi = (globalThis as unknown as { readonly WebAssembly: WasmGlobal }).WebAssembly;
const TOOLCHAIN_SPAWN_ERRNOS = new Set(["ENOENT", "EACCES", "ENOTDIR", "EISDIR"]);
const NATIVE_HANDLE_SYMBOL: symbol = Symbol.for("triad.nativeHandle");
const loadedWasmModules = new Map<string, { readonly bytes: Buffer; readonly mod: WasmModule }>();
const UTF8_DECODER = new TextDecoder("utf-8");
let wasmTmpSeq = 0;

function splitShellFlags(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inArg = false;
  let quote: "'" | '"' | "" = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quote === "'") {
      if (ch === "'") quote = "";
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = "";
      else if (ch === "\\" && i + 1 < s.length && /["\\$`\n]/.test(s[i + 1]!)) cur += s[++i]!;
      else cur += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inArg) {
        out.push(cur);
        cur = "";
        inArg = false;
      }
      continue;
    }
    inArg = true;
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "\\" && i + 1 < s.length) cur += s[++i]!;
    else cur += ch;
  }
  if (inArg) out.push(cur);
  return out;
}

function resolveToolCommand(
  raw: string,
  explicit: boolean,
  fallback: string,
  label: string,
): { readonly bin: string; readonly args: readonly string[] } {
  const trimmed = raw.trim();
  if (trimmed.length > 0 && existsSync(trimmed)) {
    try {
      if (statSync(trimmed).isFile()) {
        return { bin: trimmed, args: [] };
      }
    } catch {
      // Fall through to shell flag splitting.
    }
  }
  const parts = splitShellFlags(raw);
  if (parts.length === 0) {
    if (explicit) {
      throw new WasmBuildError("toolchain", `Wasm backend: empty ${label} command`);
    }
    parts.push(fallback);
  }
  return { bin: parts[0]!, args: parts.slice(1) };
}

function resolveWasmToolchain(opts?: BuildWasmOptions): ResolvedWasmToolchain {
  const rawClang = opts?.clang !== undefined ? opts.clang : (process.env.TRIAD_WASM_CC || "clang");
  const rawLd = opts?.wasmLd !== undefined ? opts.wasmLd : (process.env.TRIAD_WASM_LD || "wasm-ld");
  const cc = resolveToolCommand(rawClang, opts?.clang !== undefined, "clang", "clang compiler");
  const ld = resolveToolCommand(rawLd, opts?.wasmLd !== undefined, "wasm-ld", "wasm-ld linker");
  return {
    clang: cc.bin,
    clangArgs: cc.args,
    wasmLd: ld.bin,
    wasmLdArgs: ld.args,
  };
}

/** Creates and verifies a private (`0o700`, owned by current uid, non-symlink) Wasm cache directory. */
export function ensureWasmCacheDir(overrideDir?: string): string {
  const dir = resolve(
    overrideDir ?? join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "triad-wasm"),
  );
  let st;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    st = lstatSync(dir);
  } catch (e) {
    throw new WasmBuildError(
      "toolchain",
      `Wasm backend: cache directory ${dir} is not usable: ${(e as Error).message}`,
    );
  }
  if (!st.isDirectory()) {
    throw new WasmBuildError(
      "toolchain",
      `Wasm backend: cache directory ${dir} must be a real directory (not a file or symlink)`,
    );
  }
  if ((process.getuid && st.uid !== process.getuid()) || (st.mode & 0o777) !== 0o700) {
    throw new WasmBuildError(
      "toolchain",
      `Wasm backend: cache directory ${dir} must be private (0700) and owned by the current user`,
    );
  }
  return dir;
}

function touchCacheEntry(filePath: string): void {
  const now = new Date();
  try {
    utimesSync(filePath, now, now);
  } catch {
    // Best-effort LRU refresh.
  }
}

function computeWasmCacheHash(cSource: string, tc: ResolvedWasmToolchain): string {
  return createHash("sha256")
    .update(tc.clang)
    .update("\0")
    .update(tc.clangArgs.join("\0"))
    .update("\0")
    .update(tc.wasmLd)
    .update("\0")
    .update(tc.wasmLdArgs.join("\0"))
    .update("\0")
    .update(WASM_CFLAGS.join(" "))
    .update("\0")
    .update(WASM_LDFLAGS.join(" "))
    .update("\0")
    .update(cSource)
    .digest("hex")
    .slice(0, 32);
}

function errorDetail(e: unknown): string {
  const err = e as { stderr?: Buffer | string; message?: string };
  if (typeof err.stderr === "string") return err.stderr;
  if (err.stderr instanceof Buffer) return err.stderr.toString("utf8");
  return err.message ?? String(e);
}

function compileWasmToPath(cSource: string, outPath: string, tc: ResolvedWasmToolchain): void {
  const tmpBase = `${outPath}.${process.pid}.${threadId}.${++wasmTmpSeq}.tmp`;
  const srcPath = `${tmpBase}.c`;
  const objPath = `${tmpBase}.o`;
  const tmpWasm = `${tmpBase}.wasm`;
  let renamed = false;
  try {
    try {
      writeFileSync(srcPath, cSource, { encoding: "utf8", mode: 0o600 });
    } catch (e) {
      throw new WasmBuildError(
        "toolchain",
        `Wasm backend: failed to write temporary C source '${srcPath}': ${(e as Error).message}`,
      );
    }

    try {
      execFileSync(
        tc.clang,
        [...tc.clangArgs, ...WASM_CFLAGS, "-c", srcPath, "-o", objPath],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (e) {
      const err = e as { code?: string };
      if (err.code && TOOLCHAIN_SPAWN_ERRNOS.has(err.code)) {
        throw new WasmBuildError(
          "toolchain",
          `Wasm backend: clang compiler '${tc.clang}' is unavailable (${err.code})`,
        );
      }
      const detail = errorDetail(e).trim();
      if (
        /No available targets are compatible with triple|unknown target triple|unrecognized command-line option.*--target=wasm32|unsupported option.*--target=wasm32/i.test(
          detail,
        )
      ) {
        throw new WasmBuildError(
          "toolchain",
          `Wasm backend: clang '${tc.clang}' does not support --target=wasm32:\n${detail}`,
        );
      }
      throw new WasmBuildError(
        "compile",
        `Wasm backend: failed to compile generated C to wasm32 object with '${tc.clang}':\n${detail}`,
      );
    }

    try {
      execFileSync(
        tc.wasmLd,
        [...tc.wasmLdArgs, ...WASM_LDFLAGS, objPath, "-o", tmpWasm],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
    } catch (e) {
      const err = e as { code?: string };
      if (err.code && TOOLCHAIN_SPAWN_ERRNOS.has(err.code)) {
        throw new WasmBuildError(
          "toolchain",
          `Wasm backend: wasm-ld linker '${tc.wasmLd}' is unavailable (${err.code})`,
        );
      }
      const detail = errorDetail(e).trim();
      throw new WasmBuildError(
        "compile",
        `Wasm backend: failed to link wasm32 module with '${tc.wasmLd}':\n${detail}`,
      );
    }

    try {
      renameSync(tmpWasm, outPath);
      renamed = true;
    } catch (e) {
      throw new WasmBuildError(
        "toolchain",
        `Wasm backend: failed to install cached Wasm binary '${outPath}': ${(e as Error).message}`,
      );
    }
  } finally {
    rmSync(srcPath, { force: true });
    rmSync(objPath, { force: true });
    if (!renamed) rmSync(tmpWasm, { force: true });
  }
}

/** Compiles (or fetches from private `0o700` cache) a freestanding `.wasm` binary for `cSource`. */
export function buildWasmBinary(cSource: string, opts?: BuildWasmOptions): BuildWasmResult {
  const tc = resolveWasmToolchain(opts);
  const hash = computeWasmCacheHash(cSource, tc);
  const dir = ensureWasmCacheDir(opts?.cacheDir);
  const outPath = join(dir, `${hash}.wasm`);

  if (existsSync(outPath)) {
    touchCacheEntry(outPath);
    return { path: outPath, hash, cached: true };
  }

  compileWasmToPath(cSource, outPath, tc);
  pruneCacheDir(dir, basename(outPath), {
    ...(opts?.pruneMaxEntries !== undefined ? { maxEntries: opts.pruneMaxEntries } : {}),
    ...(opts?.pruneMaxAgeMs !== undefined ? { maxAgeMs: opts.pruneMaxAgeMs } : {}),
  });
  return { path: outPath, hash, cached: false };
}

/* ---- Full-Parity Wasm JS Host Runtime ---- */

interface WasmRawExports {
  readonly memory: WasmMemory;
  readonly triad_wasm_meta_ptr: () => number;
  readonly triad_wasm_init: () => void;
  readonly triad_wasm_alloc: (size: number) => number;
  readonly triad_wasm_free: (ptr: number) => void;
  readonly triad_wasm_live_allocs: () => bigint;
  readonly triad_wasm_live_managed_handles: () => bigint;
  readonly triad_wasm_add_managed_handles: (delta: bigint) => void;
  readonly triad_wasm_trap_code: () => number;
  readonly triad_wasm_trap_line: () => number;
  readonly triad_wasm_trap_col: () => number;
  readonly triad_wasm_trap_msg: () => number;
  readonly triad_wasm_trap_file: () => number;
  readonly triad_wasm_clear_trap: () => void;
  readonly triad_wasm_drop_by_layout: (layoutId: number, ptr: number) => void;
  readonly triad_wasm_count_allocs_by_layout: (layoutId: number, ptr: number) => bigint;
  readonly [key: string]: unknown;
}

interface WasmHandleState {
  readonly kind: WasmHandleKind;
  readonly classId: number;
  readonly layoutId: number;
  readonly elemSize: number;
  readonly sliceOffset: number;
  readonly sliceLen: number;
  epoch: number;
  sliceEpoch: number;
  readonly isView: boolean;
  alive: boolean;
  readonly payloadSize: number;
  ownedAllocs: number;
  readonly ctx: WasmInstanceRuntime;
  readonly root: WasmHandleState;
  /** Strong JS ref to the root JS handle object (ONLY set on view handles, never on roots, so FinalizationRegistry heldValue never retains the root!). */
  rootHandle?: object;
  payloadPtr: number;
  readonly label: string;
}

interface PendingMoveMarker {
  readonly __move: true;
  readonly handle: WasmHandleState;
}

interface BorrowRecord {
  readonly root: WasmHandleState;
  readonly containerPtr: number;
  readonly containerBytes: number;
  readonly slicePtr: number;
  readonly sliceBytes: number;
  readonly isMut: boolean;
  readonly isSlice: boolean;
}

interface WasmInstanceRuntime {
  readonly exports: WasmRawExports;
  readonly finalizer: FinalizationRegistry<WasmHandleState>;
  readonly throwTrap: (code: TrapCode, msg: string, pos?: Pos) => never;
  readonly bumpEpoch: (cur: number) => number;
  readonly isHandleValid: (h: WasmHandleState) => boolean;
}

const I64_MIN = -9223372036854775808n;
const I64_MAX = 9223372036854775807n;
const U64_MAX = 18446744073709551615n;

const INT_BOUNDS: Readonly<Record<string, readonly [number, number]>> = {
  i8: [-128, 127],
  i16: [-32768, 32767],
  i32: [-2147483648, 2147483647],
  u8: [0, 255],
  u16: [0, 65535],
  u32: [0, 4294967295],
  usize: [0, 4294967295],
};

function rangesOverlap(a0: number, lenA: number, b0: number, lenB: number): boolean {
  if (lenA === 0 || lenB === 0) return false;
  return a0 < b0 + lenB && b0 < a0 + lenA;
}

function createWasmAddon(wasmModule: WasmModule, schema: WasmModuleSchema): NativeAddon {
  // Per-module unforgeable WeakMap + ctor token (mirrors Node-API's per-addon 128-bit type tag).
  const moduleHandleMap = new WeakMap<object, WasmHandleState>();
  const ctorToken = Symbol("triad.wasmHandleCtor");

  const compatSets = schema.handleClasses.map((hc) => new Set<number>(hc.compatTargets));
  const mutCompatSets = schema.handleClasses.map((hc) => new Set<number>(hc.mutCompatTargets));

  const classCompat = (srcCid: number, dstCid: number): boolean =>
    srcCid === dstCid || (compatSets[srcCid]?.has(dstCid) ?? false);
  const classCompatMut = (srcCid: number, dstCid: number): boolean =>
    srcCid === dstCid || (mutCompatSets[srcCid]?.has(dstCid) ?? false);

  return {
    createInstance(opts?: { readonly trap?: typeof trap }): NativeInstance {
      // Read opts.trap once upfront so throwing getters propagate cleanly before instantiation.
      const trapFn =
        opts !== undefined && opts !== null && typeof opts === "object"
          ? typeof opts.trap === "function"
            ? opts.trap
            : undefined
          : undefined;

      let wasmInst: WasmInstance;
      try {
        wasmInst = new WasmApi.Instance(wasmModule, {
          env: {
            triad_fmod: (a: number, b: number): number => a % b,
          },
        });
      } catch (e) {
        throw new WasmBuildError(
          "compile",
          `Wasm backend: failed to instantiate Wasm module: ${(e as Error).message}`,
        );
      }

      const exports = wasmInst.exports as unknown as WasmRawExports;
      const memory = exports.memory;
      exports.triad_wasm_init();

      // Copy C-computed sizeof/offsetof metadata out of linear memory so memory.grow never detaches it.
      const metaPtr = exports.triad_wasm_meta_ptr() >>> 0;
      const meta = new Uint32Array(memory.buffer, metaPtr, schema.metaLen).slice();

      let cachedBuf = memory.buffer;
      let cachedDv = new DataView(cachedBuf);
      let cachedU8 = new Uint8Array(cachedBuf);
      const getDv = (): DataView => {
        if (memory.buffer !== cachedBuf) {
          cachedBuf = memory.buffer;
          cachedDv = new DataView(cachedBuf);
          cachedU8 = new Uint8Array(cachedBuf);
        }
        return cachedDv;
      };
      const getU8 = (): Uint8Array => {
        if (memory.buffer !== cachedBuf) {
          cachedBuf = memory.buffer;
          cachedDv = new DataView(cachedBuf);
          cachedU8 = new Uint8Array(cachedBuf);
        }
        return cachedU8;
      };

      const readCString = (ptr: number): string => {
        const u = getU8();
        let end = ptr;
        while (end < u.length && u[end] !== 0) end++;
        return UTF8_DECODER.decode(u.subarray(ptr, end));
      };

      function throwTrap(code: TrapCode, message: string, pos?: Pos): never {
        if (trapFn) {
          trapFn(code, message, pos);
        }
        const text =
          pos && pos.line > 0
            ? `[${code}] ${message} at ${pos.file || "<native>"}:${pos.line}:${pos.col}`
            : `[${code}] ${message}`;
        const err = new Error(text) as Error & { code?: string };
        err.code = code;
        throw err;
      }

      function throwCoreTrap(): never {
        const rawCode = exports.triad_wasm_trap_code();
        const codeNum = rawCode !== 0 ? rawCode : 6;
        const line = exports.triad_wasm_trap_line();
        const col = exports.triad_wasm_trap_col();
        const msgPtr = exports.triad_wasm_trap_msg() >>> 0;
        const filePtr = exports.triad_wasm_trap_file() >>> 0;
        const msg = msgPtr !== 0 ? readCString(msgPtr) : "runtime trap";
        const file = filePtr !== 0 ? readCString(filePtr) : "";
        exports.triad_wasm_clear_trap();
        const codeStr = `T${String(codeNum).padStart(3, "0")}` as TrapCode;
        const pos: Pos | undefined = line > 0 ? { file, line, col } : undefined;
        return throwTrap(codeStr, msg, pos);
      }

      const bumpEpoch = (cur: number): number => {
        const next = (cur + 1) >>> 0;
        return next === 0 ? 1 : next;
      };

      const isHandleValid = (h: WasmHandleState): boolean => {
        if (!h.root.alive) return false;
        if (h.isView && h.epoch !== h.root.epoch) return false;
        if (h.kind === "slice" && h.sliceEpoch !== h.root.sliceEpoch) return false;
        return true;
      };

      const finalizer = new FinalizationRegistry<WasmHandleState>((h) => {
        if (h.alive && !h.isView && h.payloadPtr !== 0) {
          h.alive = false;
          exports.triad_wasm_add_managed_handles(-BigInt(h.ownedAllocs));
          h.ownedAllocs = 0;
          exports.triad_wasm_drop_by_layout(h.layoutId, h.payloadPtr);
          exports.triad_wasm_free(h.payloadPtr);
          h.payloadPtr = 0;
        }
      });

      const ctx: WasmInstanceRuntime = {
        exports,
        finalizer,
        throwTrap,
        bumpEpoch,
        isHandleValid,
      };

      const layoutMetaOf = (t: StrictType): { readonly id: number; readonly spec: WasmLayoutMetaSpec } => {
        const key = cLayoutKey(t);
        const id = schema.layoutIdByKey[key];
        if (id === undefined) throw new Error(`wasm runtime: missing layout for '${key}'`);
        const spec = schema.layouts[id];
        if (!spec) throw new Error(`wasm runtime: missing layout spec for id ${id}`);
        return { id, spec };
      };

      const handleClassOf = (t: StrictType): WasmHandleClassSchema => {
        const key = canonicalStrictTypeKey(unwrapBorrow(t));
        const cid = schema.handleClassIdByKey[key];
        if (cid === undefined) throw new Error(`wasm runtime: missing handle class for '${key}'`);
        return schema.handleClasses[cid]!;
      };

      const allocScratch = (size: number): number => {
        const p = exports.triad_wasm_alloc(size > 0 ? size : 1) >>> 0;
        if (p === 0) throwTrap("T006", "out of memory");
        return p;
      };

      const unwrapHandle = (val: unknown): WasmHandleState | undefined => {
        if (typeof val !== "object" || val === null) return undefined;
        return moduleHandleMap.get(val);
      };

      const hasLiveBacking = (h: WasmHandleState): boolean => {
        if (h.kind === "vec") {
          const spec = schema.layouts[h.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "vec" }>;
          return (getDv().getUint32(h.payloadPtr + meta[spec.dataIdx]!, true) >>> 0) !== 0;
        }
        if (h.kind === "pool") {
          const spec = schema.layouts[h.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "pool" }>;
          return (getDv().getUint32(h.payloadPtr + meta[spec.bufIdx]!, true) >>> 0) !== 0;
        }
        if (h.kind === "arena") {
          const spec = schema.layouts[h.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "arena" }>;
          return (getDv().getUint32(h.payloadPtr + meta[spec.bufIdx]!, true) >>> 0) !== 0;
        }
        return true;
      };

      const resolveSlice = (
        h: WasmHandleState,
        vecLayoutId: number,
        elemSize: number,
      ): { readonly dataPtr: number; readonly len: number } | undefined => {
        if (!isHandleValid(h)) return undefined;
        const vecSpec = schema.layouts[vecLayoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "vec" }>;
        const dv = getDv();
        const vData = dv.getUint32(h.payloadPtr + meta[vecSpec.dataIdx]!, true) >>> 0;
        const vLen = dv.getUint32(h.payloadPtr + meta[vecSpec.lenIdx]!, true) >>> 0;
        if (vData === 0 || h.sliceOffset + h.sliceLen > vLen) return undefined;
        const base = h.sliceOffset > 0 ? (vData + h.sliceOffset * elemSize) >>> 0 : vData;
        return { dataPtr: base, len: h.sliceLen };
      };

      const handleCtors: (new (tok?: symbol) => object)[] = [];

      const wrapRootHandle = (hc: WasmHandleClassSchema, srcPtr: number): object => {
        const payloadSize = meta[hc.payloadSizeIdx]!;
        const boxPtr = exports.triad_wasm_alloc(payloadSize) >>> 0;
        if (boxPtr === 0) {
          exports.triad_wasm_drop_by_layout(hc.layoutId, srcPtr);
          return throwTrap("T006", "out of memory");
        }
        const u8 = getU8();
        u8.copyWithin(boxPtr, srcPtr, srcPtr + payloadSize);
        u8.fill(0, srcPtr, srcPtr + payloadSize);
        const ownedAllocs = Number(exports.triad_wasm_count_allocs_by_layout(hc.layoutId, boxPtr));
        exports.triad_wasm_add_managed_handles(BigInt(ownedAllocs));

        const Ctor = handleCtors[hc.classId]!;
        const obj = new Ctor(ctorToken);
        const elemSize = hc.elemSizeIdx !== undefined ? meta[hc.elemSizeIdx]! : 0;
        const state: WasmHandleState = {
          kind: hc.kind,
          classId: hc.classId,
          layoutId: hc.layoutId,
          elemSize,
          sliceOffset: 0,
          sliceLen: 0,
          epoch: 1,
          sliceEpoch: 1,
          isView: false,
          alive: true,
          payloadSize,
          ownedAllocs,
          ctx,
          root: undefined as unknown as WasmHandleState,
          payloadPtr: boxPtr,
          label: hc.label,
        };
        (state as { root: WasmHandleState }).root = state;
        moduleHandleMap.set(obj, state);
        finalizer.register(obj, state, state);
        return obj;
      };

      const wrapViewHandle = (
        parent: WasmHandleState,
        parentObj: object,
        hc: WasmHandleClassSchema,
        payloadPtr: number,
        sliceOffset: number,
        sliceLen: number,
      ): object => {
        const Ctor = handleCtors[hc.classId]!;
        const obj = new Ctor(ctorToken);
        const elemSize = hc.elemSizeIdx !== undefined ? meta[hc.elemSizeIdx]! : 0;
        const state: WasmHandleState = {
          kind: hc.kind,
          classId: hc.classId,
          layoutId: hc.layoutId,
          elemSize,
          sliceOffset,
          sliceLen,
          epoch: parent.root.epoch,
          sliceEpoch: parent.root.sliceEpoch,
          isView: true,
          alive: true,
          payloadSize: meta[hc.payloadSizeIdx]!,
          ownedAllocs: 0,
          ctx,
          root: parent.root,
          rootHandle: parent.isView ? parent.rootHandle! : parentObj,
          payloadPtr,
          label: hc.label,
        };
        moduleHandleMap.set(obj, state);
        return obj;
      };

      /* ---- Phase 1 JS Validation (may trigger JS getters; touches zero Wasm memory) ---- */

      const validateU32 = (val: unknown): number => {
        if (typeof val !== "number") {
          return throwTrap("T003", "expected number for integer boundary value");
        }
        if (!Number.isFinite(val) || Math.trunc(val) !== val || val < 0 || val > 4294967295) {
          return throwTrap("T003", "integer boundary value out of range or non-integer");
        }
        return val === 0 ? 0 : val;
      };

      const validateJsValue = (
        t: StrictType,
        val: unknown,
        pendingMoves: WasmHandleState[] | null,
      ): unknown => {
        switch (t.k) {
          case "alloc":
          case "void":
            return 0;
          case "never":
            return throwTrap("T003", "cannot pass value for never type");
          case "undefined":
            if (val !== undefined) return throwTrap("T003", "expected undefined");
            return 0;
          case "null":
            if (val !== null) return throwTrap("T003", "expected null");
            return 0;
          case "bool":
            if (typeof val !== "boolean") return throwTrap("T003", "expected boolean boundary value");
            return val;
          case "num": {
            const bounds = INT_BOUNDS[t.name];
            if (bounds) {
              if (typeof val !== "number") {
                return throwTrap("T003", "expected number for integer boundary value");
              }
              if (
                !Number.isFinite(val) ||
                Math.trunc(val) !== val ||
                val < bounds[0] ||
                val > bounds[1]
              ) {
                return throwTrap("T003", "integer boundary value out of range or non-integer");
              }
              return val === 0 ? 0 : val;
            }
            if (t.name === "i64") {
              if (typeof val !== "bigint") {
                return throwTrap("T003", "expected bigint for i64 boundary value");
              }
              if (val < I64_MIN || val > I64_MAX) {
                return throwTrap("T003", "bigint value out of i64 range");
              }
              return val;
            }
            if (t.name === "u64") {
              if (typeof val !== "bigint") {
                return throwTrap("T003", "expected bigint for u64 boundary value");
              }
              if (val < 0n || val > U64_MAX) {
                return throwTrap("T003", "bigint value out of u64 range");
              }
              return val;
            }
            if (typeof val !== "number") {
              return throwTrap("T003", "expected number for float boundary value");
            }
            return val;
          }
          case "strLit":
            if (typeof val !== "string") return throwTrap("T003", "expected string literal value");
            if (val !== t.value) return throwTrap("T003", "unexpected string literal value");
            return 0;
          case "strLitUnion": {
            if (typeof val !== "string") return throwTrap("T003", "expected string literal value");
            const idx = t.values.indexOf(val);
            if (idx < 0) return throwTrap("T003", "unexpected string literal value");
            return idx;
          }
          case "handle": {
            if (typeof val !== "object" || val === null) {
              return throwTrap("T003", "expected Handle object");
            }
            const o = val as Record<string, unknown>;
            const rawPid = o.poolId;
            const rawIdx = o.index;
            const rawGen = o.gen;
            return {
              poolId: validateU32(rawPid),
              index: validateU32(rawIdx),
              gen: validateU32(rawGen),
            };
          }
          case "arenaBuf": {
            if (typeof val !== "object" || val === null) {
              return throwTrap("T003", "expected ArenaBuf object");
            }
            const o = val as Record<string, unknown>;
            const rawAid = o.arenaId;
            const rawOff = o.offset;
            const rawLen = o.length;
            const rawGen = o.gen;
            return {
              arenaId: validateU32(rawAid),
              offset: validateU32(rawOff),
              length: validateU32(rawLen),
              gen: validateU32(rawGen),
            };
          }
          case "vec":
          case "pool":
          case "arena":
          case "record": {
            if (t.k === "record" && !t.ownedStruct) {
              if (typeof val !== "object" || val === null) {
                return throwTrap("T003", "expected record object");
              }
              const o = val as Record<string, unknown>;
              const fields: unknown[] = [];
              for (const f of t.fields) {
                fields.push(validateJsValue(f.type, o[f.name], pendingMoves));
              }
              return fields;
            }
            const hc = handleClassOf(t);
            const h = unwrapHandle(val);
            if (!h) return throwTrap("T003", "expected native handle");
            if (h.kind !== hc.kind || h.layoutId !== hc.layoutId || !classCompat(h.classId, hc.classId)) {
              return throwTrap("T003", "native handle type mismatch");
            }
            if (h.ctx !== ctx) {
              return throwTrap("T008", "native handle belongs to a different instance");
            }
            if (h.isView || !h.alive) {
              return throwTrap("T008", "use of moved, disposed, or borrowed native handle");
            }
            if (!pendingMoves) {
              return throwTrap("T008", "cannot move handle in this context");
            }
            if (pendingMoves.includes(h)) {
              return throwTrap("T008", "handle moved more than once in single call");
            }
            pendingMoves.push(h);
            return { __move: true, handle: h } satisfies PendingMoveMarker;
          }
          case "option": {
            if (t.nullish === "null") {
              if (val === null) return { some: false };
            } else {
              if (val === undefined) return { some: false };
            }
            return { some: true, val: validateJsValue(t.inner, val, pendingMoves) };
          }
          case "result": {
            if (typeof val !== "object" || val === null) {
              return throwTrap("T003", "expected Result object");
            }
            const o = val as Record<string, unknown>;
            const kind = o.kind;
            if (typeof kind !== "string") return throwTrap("T003", "expected string literal value");
            if (kind === "ok") {
              if (t.ok.k === "never") return throwTrap("T003", "Result ok payload is never");
              return { tag: 1, val: validateJsValue(t.ok, o.value, pendingMoves) };
            }
            if (kind === "err") {
              if (t.err.k === "never") return throwTrap("T003", "Result err payload is never");
              return { tag: 2, val: validateJsValue(t.err, o.error, pendingMoves) };
            }
            return throwTrap("T003", "unexpected string literal value");
          }
          case "taggedUnion": {
            if (typeof val !== "object" || val === null) {
              return throwTrap("T003", "expected tagged union object");
            }
            const o = val as Record<string, unknown>;
            const kind = o.kind;
            if (typeof kind !== "string") return throwTrap("T003", "expected string literal value");
            const vIdx = t.variants.findIndex((v) => v.tag === kind);
            if (vIdx < 0) return throwTrap("T003", "unexpected string literal value");
            const variant = t.variants[vIdx]!;
            const fields: unknown[] = [];
            for (const f of variant.fields) {
              if (f.name === "kind") {
                fields.push(0);
              } else {
                fields.push(validateJsValue(f.type, o[f.name], pendingMoves));
              }
            }
            return { vIdx, fields };
          }
          default:
            return 0;
        }
      };

      /* ---- Phase 2 Wasm Memory Write (zero JS getters; atomic move commit) ---- */

      const writeValidatedValue = (t: StrictType, ptr: number, validated: unknown): void => {
        const dv = getDv();
        switch (t.k) {
          case "alloc":
          case "void":
          case "never":
          case "null":
          case "undefined":
          case "strLit":
            dv.setUint8(ptr, 0);
            return;
          case "bool":
            dv.setUint8(ptr, validated ? 1 : 0);
            return;
          case "num":
            switch (t.name) {
              case "i8":
                dv.setInt8(ptr, validated as number);
                return;
              case "i16":
                dv.setInt16(ptr, validated as number, true);
                return;
              case "i32":
                dv.setInt32(ptr, validated as number, true);
                return;
              case "u8":
                dv.setUint8(ptr, validated as number);
                return;
              case "u16":
                dv.setUint16(ptr, validated as number, true);
                return;
              case "u32":
              case "usize":
                dv.setUint32(ptr, validated as number, true);
                return;
              case "i64":
                dv.setBigInt64(ptr, validated as bigint, true);
                return;
              case "u64":
                dv.setBigUint64(ptr, validated as bigint, true);
                return;
              case "f32":
                dv.setFloat32(ptr, validated as number, true);
                return;
              case "f64":
                dv.setFloat64(ptr, validated as number, true);
                return;
            }
          case "strLitUnion":
            dv.setUint32(ptr, validated as number, true);
            return;
          case "handle": {
            const spec = layoutMetaOf(t).spec as Extract<WasmLayoutMetaSpec, { readonly k: "handle" }>;
            const h = validated as { poolId: number; index: number; gen: number };
            dv.setUint32(ptr + meta[spec.poolIdIdx]!, h.poolId, true);
            dv.setUint32(ptr + meta[spec.indexIdx]!, h.index, true);
            dv.setUint32(ptr + meta[spec.genIdx]!, h.gen, true);
            return;
          }
          case "arenaBuf": {
            const spec = layoutMetaOf(t).spec as Extract<WasmLayoutMetaSpec, { readonly k: "arenaBuf" }>;
            const b = validated as { arenaId: number; offset: number; length: number; gen: number };
            dv.setUint32(ptr + meta[spec.arenaIdIdx]!, b.arenaId, true);
            dv.setUint32(ptr + meta[spec.offsetIdx]!, b.offset, true);
            dv.setUint32(ptr + meta[spec.lenIdx]!, b.length, true);
            dv.setUint32(ptr + meta[spec.genIdx]!, b.gen, true);
            return;
          }
          case "vec":
          case "pool":
          case "arena":
          case "record": {
            if (t.k === "record" && !t.ownedStruct) {
              const spec = layoutMetaOf(t).spec as Extract<WasmLayoutMetaSpec, { readonly k: "record" }>;
              const size = meta[spec.sizeIdx]!;
              getU8().fill(0, ptr, ptr + size);
              const fields = validated as unknown[];
              for (let i = 0; i < t.fields.length; i++) {
                writeValidatedValue(t.fields[i]!.type, ptr + meta[spec.fieldOffsetIdxs[i]!]!, fields[i]);
              }
              return;
            }
            const mh = (validated as PendingMoveMarker).handle;
            const u8 = getU8();
            u8.copyWithin(ptr, mh.payloadPtr, mh.payloadPtr + mh.payloadSize);
            u8.fill(0, mh.payloadPtr, mh.payloadPtr + mh.payloadSize);
            const oldPtr = mh.payloadPtr;
            mh.payloadPtr = 0;
            mh.alive = false;
            exports.triad_wasm_add_managed_handles(-BigInt(mh.ownedAllocs));
            mh.ownedAllocs = 0;
            finalizer.unregister(mh);
            exports.triad_wasm_free(oldPtr);
            return;
          }
          case "option": {
            const spec = layoutMetaOf(t).spec as Extract<WasmLayoutMetaSpec, { readonly k: "option" }>;
            const size = meta[spec.sizeIdx]!;
            getU8().fill(0, ptr, ptr + size);
            const opt = validated as { some: boolean; val?: unknown };
            if (opt.some) {
              getDv().setUint8(ptr + meta[spec.someIdx]!, 1);
              writeValidatedValue(t.inner, ptr + meta[spec.valIdx]!, opt.val);
            }
            return;
          }
          case "result": {
            const spec = layoutMetaOf(t).spec as Extract<WasmLayoutMetaSpec, { readonly k: "result" }>;
            const size = meta[spec.sizeIdx]!;
            getU8().fill(0, ptr, ptr + size);
            const res = validated as { tag: 1 | 2; val: unknown };
            getDv().setUint8(ptr + meta[spec.tagIdx]!, res.tag);
            if (res.tag === 1) {
              writeValidatedValue(t.ok, ptr + meta[spec.okIdx]!, res.val);
            } else {
              writeValidatedValue(t.err, ptr + meta[spec.errIdx]!, res.val);
            }
            return;
          }
          case "taggedUnion": {
            const spec = layoutMetaOf(t).spec as Extract<
              WasmLayoutMetaSpec,
              { readonly k: "taggedUnion" }
            >;
            const size = meta[spec.sizeIdx]!;
            getU8().fill(0, ptr, ptr + size);
            const tu = validated as { vIdx: number; fields: unknown[] };
            getDv().setUint32(ptr + meta[spec.tagIdx]!, tu.vIdx + 1, true);
            const variant = t.variants[tu.vIdx]!;
            const offs = spec.variantFieldOffsetIdxs[tu.vIdx]!;
            for (let i = 0; i < variant.fields.length; i++) {
              writeValidatedValue(variant.fields[i]!.type, ptr + meta[offs[i]!]!, tu.fields[i]);
            }
            return;
          }
          default:
            return;
        }
      };

      /* ---- Wasm -> JS Marshaler (drops remaining un-transferred owned fields on OOM) ---- */

      const readWasmValue = (t: StrictType, ptr: number): unknown => {
        const dv = getDv();
        switch (t.k) {
          case "void":
          case "never":
          case "undefined":
          case "alloc":
            return undefined;
          case "null":
            return null;
          case "bool":
            return dv.getUint8(ptr) !== 0;
          case "num":
            switch (t.name) {
              case "i8":
                return dv.getInt8(ptr);
              case "i16":
                return dv.getInt16(ptr, true);
              case "i32":
                return dv.getInt32(ptr, true);
              case "u8":
                return dv.getUint8(ptr);
              case "u16":
                return dv.getUint16(ptr, true);
              case "u32":
              case "usize":
                return dv.getUint32(ptr, true);
              case "i64":
                return dv.getBigInt64(ptr, true);
              case "u64":
                return dv.getBigUint64(ptr, true);
              case "f32":
                return dv.getFloat32(ptr, true);
              case "f64":
                return dv.getFloat64(ptr, true);
            }
          case "strLit":
            return t.value;
          case "strLitUnion": {
            const idx = dv.getUint32(ptr, true);
            return idx < t.values.length ? t.values[idx] : undefined;
          }
          case "handle": {
            const spec = layoutMetaOf(t).spec as Extract<WasmLayoutMetaSpec, { readonly k: "handle" }>;
            return {
              __triadHandle: true,
              poolId: dv.getUint32(ptr + meta[spec.poolIdIdx]!, true),
              index: dv.getUint32(ptr + meta[spec.indexIdx]!, true),
              gen: dv.getUint32(ptr + meta[spec.genIdx]!, true),
            };
          }
          case "arenaBuf": {
            const spec = layoutMetaOf(t).spec as Extract<WasmLayoutMetaSpec, { readonly k: "arenaBuf" }>;
            return {
              __triadArenaBuf: true,
              arenaId: dv.getUint32(ptr + meta[spec.arenaIdIdx]!, true),
              offset: dv.getUint32(ptr + meta[spec.offsetIdx]!, true),
              length: dv.getUint32(ptr + meta[spec.lenIdx]!, true),
              gen: dv.getUint32(ptr + meta[spec.genIdx]!, true),
            };
          }
          case "vec":
          case "pool":
          case "arena":
          case "record": {
            if (t.k === "record" && !t.ownedStruct) {
              const { id, spec } = layoutMetaOf(t);
              const rSpec = spec as Extract<WasmLayoutMetaSpec, { readonly k: "record" }>;
              const owned = isOwnedStrictType(t);
              const obj: Record<string, unknown> = {};
              try {
                for (let i = 0; i < t.fields.length; i++) {
                  const f = t.fields[i]!;
                  Object.defineProperty(obj, f.name, {
                    value: readWasmValue(f.type, ptr + meta[rSpec.fieldOffsetIdxs[i]!]!),
                    writable: true,
                    enumerable: true,
                    configurable: true,
                  });
                }
                return obj;
              } catch (e) {
                if (owned) exports.triad_wasm_drop_by_layout(id, ptr);
                throw e;
              }
            }
            return wrapRootHandle(handleClassOf(t), ptr);
          }
          case "option": {
            const { id, spec } = layoutMetaOf(t);
            const oSpec = spec as Extract<WasmLayoutMetaSpec, { readonly k: "option" }>;
            const some = dv.getUint8(ptr + meta[oSpec.someIdx]!) !== 0;
            if (!some) return t.nullish === "null" ? null : undefined;
            const owned = isOwnedStrictType(t);
            try {
              return readWasmValue(t.inner, ptr + meta[oSpec.valIdx]!);
            } catch (e) {
              if (owned) exports.triad_wasm_drop_by_layout(id, ptr);
              throw e;
            }
          }
          case "result": {
            const { id, spec } = layoutMetaOf(t);
            const rSpec = spec as Extract<WasmLayoutMetaSpec, { readonly k: "result" }>;
            const tag = dv.getUint8(ptr + meta[rSpec.tagIdx]!);
            const owned = isOwnedStrictType(t);
            try {
              if (tag === 1) {
                return { kind: "ok", value: readWasmValue(t.ok, ptr + meta[rSpec.okIdx]!) };
              }
              if (tag === 2) {
                return { kind: "err", error: readWasmValue(t.err, ptr + meta[rSpec.errIdx]!) };
              }
              return throwTrap("T006", "uninitialized Result value");
            } catch (e) {
              if (owned) exports.triad_wasm_drop_by_layout(id, ptr);
              throw e;
            }
          }
          case "taggedUnion": {
            const { id, spec } = layoutMetaOf(t);
            const tuSpec = spec as Extract<WasmLayoutMetaSpec, { readonly k: "taggedUnion" }>;
            const tag = dv.getUint32(ptr + meta[tuSpec.tagIdx]!, true);
            if (tag < 1 || tag > t.variants.length) {
              return throwTrap("T006", "uninitialized tagged union value");
            }
            const vIdx = tag - 1;
            const variant = t.variants[vIdx]!;
            const offs = tuSpec.variantFieldOffsetIdxs[vIdx]!;
            const owned = isOwnedStrictType(t);
            const obj: Record<string, unknown> = {};
            try {
              for (let i = 0; i < variant.fields.length; i++) {
                const f = variant.fields[i]!;
                Object.defineProperty(obj, f.name, {
                  value: readWasmValue(f.type, ptr + meta[offs[i]!]!),
                  writable: true,
                  enumerable: true,
                  configurable: true,
                });
              }
              return obj;
            } catch (e) {
              if (owned) exports.triad_wasm_drop_by_layout(id, ptr);
              throw e;
            }
          }
          default:
            return undefined;
        }
      };

      /* ---- Shared Handle Methods (dispose, toString) ---- */

      function handleDispose(this: unknown): void {
        const h = unwrapHandle(this);
        if (!h) throw new TypeError("Invalid Triad native handle");
        if (h.isView) {
          h.ctx.throwTrap("T008", "cannot dispose parent-bound view");
        }
        if (h.alive) {
          h.alive = false;
          const prevPtr = h.payloadPtr;
          h.payloadPtr = 0;
          h.ctx.exports.triad_wasm_add_managed_handles(-BigInt(h.ownedAllocs));
          h.ownedAllocs = 0;
          h.ctx.finalizer.unregister(h);
          if (prevPtr !== 0) {
            h.ctx.exports.triad_wasm_drop_by_layout(h.layoutId, prevPtr);
            h.ctx.exports.triad_wasm_free(prevPtr);
          }
        }
      }

      function handleToString(this: unknown): string {
        const h = unwrapHandle(this);
        if (!h) return "[TriadHandle]";
        return `[${h.label}${h.ctx.isHandleValid(h) ? "" : "(disposed)"}]`;
      }

      /* ---- Define Per-Class Handle Constructors & Prototype Methods ---- */

      for (const hc of schema.handleClasses) {
        const Ctor = class {
          constructor(tok?: symbol) {
            if (tok !== ctorToken) {
              throw new TypeError("Triad native handles cannot be constructed directly");
            }
          }
        };
        Object.defineProperty(Ctor, "name", { value: hc.label });
        const proto = Ctor.prototype as Record<PropertyKey, unknown>;
        Object.defineProperty(proto, NATIVE_HANDLE_SYMBOL, {
          value: true,
          writable: false,
          enumerable: false,
          configurable: false,
        });
        Object.defineProperty(proto, "toString", {
          value: handleToString,
          writable: true,
          enumerable: false,
          configurable: true,
        });
        if (hc.kind !== "slice") {
          Object.defineProperty(proto, "dispose", {
            value: handleDispose,
            writable: true,
            enumerable: false,
            configurable: true,
          });
          Object.defineProperty(proto, Symbol.dispose, {
            value: handleDispose,
            writable: true,
            enumerable: false,
            configurable: true,
          });
        }

        const checkThis = (self: unknown): WasmHandleState => {
          const h = unwrapHandle(self);
          if (
            !h ||
            h.ctx !== ctx ||
            h.kind !== hc.kind ||
            h.layoutId !== hc.layoutId ||
            h.classId !== hc.classId
          ) {
            throw new TypeError("Invalid Triad handle receiver");
          }
          return h;
        };

        const checkAlive = (h: WasmHandleState): void => {
          if (!isHandleValid(h) || !hasLiveBacking(h)) {
            const what =
              hc.kind === "vec"
                ? "Vec"
                : hc.kind === "pool"
                  ? "Pool"
                  : hc.kind === "arena"
                    ? "Arena"
                    : "native handle";
            throwTrap("T008", `use of moved or disposed ${what}`);
          }
        };

        const t = hc.ty;
        if (t.k === "vec") {
          const vecSpec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "vec" }>;
          const lenOff = meta[vecSpec.lenIdx]!;
          const elemSize = meta[hc.elemSizeIdx!]!;
          const optElemSize = meta[hc.optElemSizeIdx!]!;
          const optElemTy = optionT(t.elem, "undefined");
          const optSpec = layoutMetaOf(optElemTy).spec as Extract<WasmLayoutMetaSpec, { readonly k: "option" }>;
          const optSomeOff = meta[optSpec.someIdx]!;
          const slHc = schema.handleClasses[hc.sliceClassId!]!;
          const pfx = `triad_wv_${hc.layoutId}`;
          const wGet = exports[`${pfx}_get`] as (vp: number, idx: number, rp: number) => void;
          const wSet = exports[`${pfx}_set`] as (vp: number, idx: number, ep: number) => void;
          const wFill = exports[`${pfx}_fill`] as (vp: number, ep: number) => void;
          const wPush = exports[`${pfx}_push`] as (vp: number, ep: number) => void;
          const wPop = exports[`${pfx}_pop`] as (vp: number, rp: number) => void;
          const wClear = exports[`${pfx}_clear`] as (vp: number) => void;

          Object.defineProperty(proto, "length", {
            get(this: unknown): number {
              const h = checkThis(this);
              checkAlive(h);
              return getDv().getUint32(h.payloadPtr + lenOff, true);
            },
            enumerable: false,
            configurable: true,
          });
          proto.get = function (this: unknown, rawIdx: unknown): unknown {
            const h = checkThis(this);
            checkAlive(h);
            const idx = validateU32(rawIdx);
            checkAlive(h);
            const retPtr = allocScratch(elemSize);
            try {
              wGet(h.payloadPtr, idx, retPtr);
              if (exports.triad_wasm_trap_code() !== 0) throwCoreTrap();
              return readWasmValue(t.elem, retPtr);
            } finally {
              exports.triad_wasm_free(retPtr);
            }
          };
          proto.set = function (this: unknown, rawIdx: unknown, rawVal: unknown): void {
            const h = checkThis(this);
            checkAlive(h);
            const idx = validateU32(rawIdx);
            const val = validateJsValue(t.elem, rawVal, null);
            checkAlive(h);
            const valPtr = allocScratch(elemSize);
            try {
              writeValidatedValue(t.elem, valPtr, val);
              wSet(h.payloadPtr, idx, valPtr);
              if (exports.triad_wasm_trap_code() !== 0) throwCoreTrap();
            } finally {
              exports.triad_wasm_free(valPtr);
            }
          };
          proto.fill = function (this: unknown, rawVal: unknown): void {
            const h = checkThis(this);
            checkAlive(h);
            const val = validateJsValue(t.elem, rawVal, null);
            checkAlive(h);
            const valPtr = allocScratch(elemSize);
            try {
              writeValidatedValue(t.elem, valPtr, val);
              wFill(h.payloadPtr, valPtr);
            } finally {
              exports.triad_wasm_free(valPtr);
            }
          };
          proto.borrowSlice = function (this: unknown, rawStart: unknown, rawEnd: unknown): object {
            const h = checkThis(this);
            checkAlive(h);
            const start = validateU32(rawStart);
            const end = validateU32(rawEnd);
            checkAlive(h);
            const vLen = getDv().getUint32(h.payloadPtr + lenOff, true);
            if (start > end || end > vLen) {
              throwTrap("T002", "slice range out of bounds");
            }
            return wrapViewHandle(h, this as object, slHc, h.payloadPtr, start, end - start);
          };
          proto.push = function (this: unknown, rawVal: unknown): void {
            const h = checkThis(this);
            checkAlive(h);
            const val = validateJsValue(t.elem, rawVal, null);
            checkAlive(h);
            const valPtr = allocScratch(elemSize);
            try {
              writeValidatedValue(t.elem, valPtr, val);
              wPush(h.payloadPtr, valPtr);
              if (exports.triad_wasm_trap_code() !== 0) throwCoreTrap();
            } finally {
              exports.triad_wasm_free(valPtr);
            }
          };
          proto.pop = function (this: unknown): unknown {
            const h = checkThis(this);
            checkAlive(h);
            if (hc.isOptionElem) {
              throwTrap("T003", "Vec<Option>.pop() is forbidden");
            }
            const retPtr = allocScratch(optElemSize);
            try {
              wPop(h.payloadPtr, retPtr);
              if (getDv().getUint8(retPtr + optSomeOff) !== 0) {
                h.root.sliceEpoch = bumpEpoch(h.root.sliceEpoch);
              }
              return readWasmValue(optElemTy, retPtr);
            } finally {
              exports.triad_wasm_free(retPtr);
            }
          };
          proto.clear = function (this: unknown): void {
            const h = checkThis(this);
            checkAlive(h);
            wClear(h.payloadPtr);
            h.root.sliceEpoch = bumpEpoch(h.root.sliceEpoch);
          };
        } else if (t.k === "slice") {
          const elemSize = meta[hc.elemSizeIdx!]!;
          const vecLayoutId = hc.vecLayoutId!;
          const pfx = `triad_ws_${hc.layoutId}`;
          const wGet = exports[`${pfx}_get`] as (
            vp: number,
            off: number,
            len: number,
            idx: number,
            rp: number,
          ) => void;
          const wSet = exports[`${pfx}_set`] as (
            vp: number,
            off: number,
            len: number,
            idx: number,
            ep: number,
          ) => void;
          const wFill = exports[`${pfx}_fill`] as (
            vp: number,
            off: number,
            len: number,
            ep: number,
          ) => void;

          const checkSlice = (h: WasmHandleState): { readonly dataPtr: number; readonly len: number } => {
            const sl = resolveSlice(h, vecLayoutId, elemSize);
            if (!sl) return throwTrap("T008", "use of invalidated Slice handle");
            return sl;
          };

          Object.defineProperty(proto, "length", {
            get(this: unknown): number {
              const h = checkThis(this);
              return checkSlice(h).len;
            },
            enumerable: false,
            configurable: true,
          });
          proto.get = function (this: unknown, rawIdx: unknown): unknown {
            const h = checkThis(this);
            checkSlice(h);
            const idx = validateU32(rawIdx);
            checkSlice(h);
            const retPtr = allocScratch(elemSize);
            try {
              wGet(h.payloadPtr, h.sliceOffset, h.sliceLen, idx, retPtr);
              if (exports.triad_wasm_trap_code() !== 0) throwCoreTrap();
              return readWasmValue(t.elem, retPtr);
            } finally {
              exports.triad_wasm_free(retPtr);
            }
          };
          proto.set = function (this: unknown, rawIdx: unknown, rawVal: unknown): void {
            const h = checkThis(this);
            checkSlice(h);
            const idx = validateU32(rawIdx);
            const val = validateJsValue(t.elem, rawVal, null);
            checkSlice(h);
            const valPtr = allocScratch(elemSize);
            try {
              writeValidatedValue(t.elem, valPtr, val);
              wSet(h.payloadPtr, h.sliceOffset, h.sliceLen, idx, valPtr);
              if (exports.triad_wasm_trap_code() !== 0) throwCoreTrap();
            } finally {
              exports.triad_wasm_free(valPtr);
            }
          };
          proto.fill = function (this: unknown, rawVal: unknown): void {
            const h = checkThis(this);
            checkSlice(h);
            const val = validateJsValue(t.elem, rawVal, null);
            checkSlice(h);
            const valPtr = allocScratch(elemSize);
            try {
              writeValidatedValue(t.elem, valPtr, val);
              wFill(h.payloadPtr, h.sliceOffset, h.sliceLen, valPtr);
              if (exports.triad_wasm_trap_code() !== 0) throwCoreTrap();
            } finally {
              exports.triad_wasm_free(valPtr);
            }
          };
          proto.borrowSlice = function (this: unknown, rawStart: unknown, rawEnd: unknown): object {
            const h = checkThis(this);
            checkSlice(h);
            const start = validateU32(rawStart);
            const end = validateU32(rawEnd);
            const sl = checkSlice(h);
            if (start > end || end > sl.len) {
              throwTrap("T002", "slice range out of bounds");
            }
            return wrapViewHandle(h, this as object, hc, h.payloadPtr, h.sliceOffset + start, end - start);
          };
        } else if (t.k === "pool") {
          const poolSpec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "pool" }>;
          const lenOff = meta[poolSpec.lenIdx]!;
          const capOff = meta[poolSpec.capIdx]!;
          const elemSize = meta[hc.elemSizeIdx!]!;
          const handleTy = handleT(t.elem);
          const optHandleTy = optionT(handleTy, "undefined");
          const handleSize = meta[hc.handleSizeIdx!]!;
          const optHandleSize = meta[hc.optHandleSizeIdx!]!;
          const pfx = `triad_wp_${hc.layoutId}`;
          const wInsert = exports[`${pfx}_insert`] as (pp: number, vp: number, rp: number) => void;
          const wGet = exports[`${pfx}_get`] as (pp: number, hp: number, rp: number) => void;
          const wSet = exports[`${pfx}_set`] as (pp: number, hp: number, vp: number) => void;
          const wRemove = exports[`${pfx}_remove`] as (pp: number, hp: number, rp: number) => void;
          const wHas = exports[`${pfx}_has`] as (pp: number, hp: number) => number;

          Object.defineProperty(proto, "length", {
            get(this: unknown): number {
              const h = checkThis(this);
              checkAlive(h);
              return getDv().getUint32(h.payloadPtr + lenOff, true);
            },
            enumerable: false,
            configurable: true,
          });
          Object.defineProperty(proto, "capacity", {
            get(this: unknown): number {
              const h = checkThis(this);
              checkAlive(h);
              return getDv().getUint32(h.payloadPtr + capOff, true);
            },
            enumerable: false,
            configurable: true,
          });
          proto.insert = function (this: unknown, rawVal: unknown): unknown {
            const h = checkThis(this);
            checkAlive(h);
            const val = validateJsValue(t.elem, rawVal, null);
            checkAlive(h);
            const valPtr = allocScratch(elemSize);
            let retPtr = 0;
            try {
              retPtr = allocScratch(optHandleSize);
              writeValidatedValue(t.elem, valPtr, val);
              wInsert(h.payloadPtr, valPtr, retPtr);
              return readWasmValue(optHandleTy, retPtr);
            } finally {
              exports.triad_wasm_free(valPtr);
              if (retPtr !== 0) exports.triad_wasm_free(retPtr);
            }
          };
          proto.get = function (this: unknown, rawHandle: unknown): unknown {
            const h = checkThis(this);
            checkAlive(h);
            const ph = validateJsValue(handleTy, rawHandle, null);
            checkAlive(h);
            const hPtr = allocScratch(handleSize);
            let retPtr = 0;
            try {
              retPtr = allocScratch(elemSize);
              writeValidatedValue(handleTy, hPtr, ph);
              wGet(h.payloadPtr, hPtr, retPtr);
              if (exports.triad_wasm_trap_code() !== 0) throwCoreTrap();
              return readWasmValue(t.elem, retPtr);
            } finally {
              exports.triad_wasm_free(hPtr);
              if (retPtr !== 0) exports.triad_wasm_free(retPtr);
            }
          };
          proto.set = function (this: unknown, rawHandle: unknown, rawVal: unknown): void {
            const h = checkThis(this);
            checkAlive(h);
            const ph = validateJsValue(handleTy, rawHandle, null);
            const val = validateJsValue(t.elem, rawVal, null);
            checkAlive(h);
            const hPtr = allocScratch(handleSize);
            let valPtr = 0;
            try {
              valPtr = allocScratch(elemSize);
              writeValidatedValue(handleTy, hPtr, ph);
              writeValidatedValue(t.elem, valPtr, val);
              wSet(h.payloadPtr, hPtr, valPtr);
              if (exports.triad_wasm_trap_code() !== 0) throwCoreTrap();
            } finally {
              exports.triad_wasm_free(hPtr);
              if (valPtr !== 0) exports.triad_wasm_free(valPtr);
            }
          };
          proto.remove = function (this: unknown, rawHandle: unknown): unknown {
            const h = checkThis(this);
            checkAlive(h);
            const ph = validateJsValue(handleTy, rawHandle, null);
            checkAlive(h);
            const hPtr = allocScratch(handleSize);
            let retPtr = 0;
            try {
              retPtr = allocScratch(elemSize);
              writeValidatedValue(handleTy, hPtr, ph);
              wRemove(h.payloadPtr, hPtr, retPtr);
              if (exports.triad_wasm_trap_code() !== 0) throwCoreTrap();
              return readWasmValue(t.elem, retPtr);
            } finally {
              exports.triad_wasm_free(hPtr);
              if (retPtr !== 0) exports.triad_wasm_free(retPtr);
            }
          };
          proto.has = function (this: unknown, rawHandle: unknown): boolean {
            const h = checkThis(this);
            checkAlive(h);
            const ph = validateJsValue(handleTy, rawHandle, null);
            checkAlive(h);
            const hPtr = allocScratch(handleSize);
            try {
              writeValidatedValue(handleTy, hPtr, ph);
              return wHas(h.payloadPtr, hPtr) !== 0;
            } finally {
              exports.triad_wasm_free(hPtr);
            }
          };
        } else if (t.k === "arena") {
          const arSpec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "arena" }>;
          const capOff = meta[arSpec.capIdx]!;
          const offOff = meta[arSpec.offsetIdx]!;
          const wReset = exports.triad_wa_reset as (ap: number) => void;

          Object.defineProperty(proto, "remaining", {
            get(this: unknown): number {
              const h = checkThis(this);
              checkAlive(h);
              const dv = getDv();
              return (dv.getUint32(h.payloadPtr + capOff, true) - dv.getUint32(h.payloadPtr + offOff, true)) >>> 0;
            },
            enumerable: false,
            configurable: true,
          });
          proto.reset = function (this: unknown): void {
            const h = checkThis(this);
            checkAlive(h);
            wReset(h.payloadPtr);
          };
        } else if (t.k === "record" && t.ownedStruct) {
          const recSpec = schema.layouts[hc.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "record" }>;
          for (let fi = 0; fi < t.fields.length; fi++) {
            const f = t.fields[fi]!;
            const fieldOff = meta[recSpec.fieldOffsetIdxs[fi]!]!;
            if (isOwnedStrictType(f.type)) {
              const fhc = handleClassOf(f.type);
              const fieldSize = meta[fhc.payloadSizeIdx]!;
              const desc: PropertyDescriptor = {
                get(this: unknown): object {
                  const h = checkThis(this);
                  checkAlive(h);
                  return wrapViewHandle(h, this as object, fhc, (h.payloadPtr + fieldOff) >>> 0, 0, 0);
                },
                enumerable: false,
                configurable: true,
              };
              if (!f.readonly) {
                desc.set = function (this: unknown, rawVal: unknown): void {
                  const h = checkThis(this);
                  checkAlive(h);
                  const src = unwrapHandle(rawVal);
                  if (!src) {
                    throwTrap("T003", "expected native handle for OwnedStruct field assignment");
                  }
                  if (
                    src.kind !== fhc.kind ||
                    src.layoutId !== fhc.layoutId ||
                    !classCompat(src.classId, fhc.classId)
                  ) {
                    throwTrap("T003", "native handle type mismatch on OwnedStruct field assignment");
                  }
                  if (src.ctx !== h.ctx || src.isView || !src.alive || src.root === h.root) {
                    throwTrap("T008", "invalid move into OwnedStruct field");
                  }
                  const fieldPtr = (h.payloadPtr + fieldOff) >>> 0;
                  const oldAllocs = Number(
                    exports.triad_wasm_count_allocs_by_layout(fhc.layoutId, fieldPtr),
                  );
                  const newAllocs = src.ownedAllocs;
                  exports.triad_wasm_drop_by_layout(fhc.layoutId, fieldPtr);
                  const u8 = getU8();
                  u8.copyWithin(fieldPtr, src.payloadPtr, src.payloadPtr + fieldSize);
                  u8.fill(0, src.payloadPtr, src.payloadPtr + fieldSize);
                  const oldSrcPtr = src.payloadPtr;
                  src.payloadPtr = 0;
                  src.alive = false;
                  src.ownedAllocs = 0;
                  finalizer.unregister(src);
                  exports.triad_wasm_free(oldSrcPtr);
                  h.root.ownedAllocs += newAllocs - oldAllocs;
                  exports.triad_wasm_add_managed_handles(-BigInt(oldAllocs));
                  h.root.epoch = bumpEpoch(h.root.epoch);
                };
              }
              Object.defineProperty(proto, f.name, desc);
            } else {
              const desc: PropertyDescriptor = {
                get(this: unknown): unknown {
                  const h = checkThis(this);
                  checkAlive(h);
                  return readWasmValue(f.type, (h.payloadPtr + fieldOff) >>> 0);
                },
                enumerable: false,
                configurable: true,
              };
              if (!f.readonly) {
                desc.set = function (this: unknown, rawVal: unknown): void {
                  const h = checkThis(this);
                  checkAlive(h);
                  const val = validateJsValue(f.type, rawVal, null);
                  checkAlive(h);
                  writeValidatedValue(f.type, (h.payloadPtr + fieldOff) >>> 0, val);
                };
              }
              Object.defineProperty(proto, f.name, desc);
            }
          }
        }

        handleCtors.push(Ctor);
      }

      /* ---- Slice Byte-Range Helper & triad_check_slice_overlap ---- */

      const sliceByteRange = (h: WasmHandleState): { readonly ptr: number; readonly bytes: number } => {
        if (!isHandleValid(h)) {
          return throwTrap("T008", "use of moved or disposed Vec/Slice handle");
        }
        if (h.kind === "vec") {
          const spec = schema.layouts[h.layoutId] as Extract<WasmLayoutMetaSpec, { readonly k: "vec" }>;
          const dv = getDv();
          const data = dv.getUint32(h.payloadPtr + meta[spec.dataIdx]!, true) >>> 0;
          const len = dv.getUint32(h.payloadPtr + meta[spec.lenIdx]!, true) >>> 0;
          if (data === 0) return throwTrap("T008", "use of moved or disposed Vec");
          return { ptr: data, bytes: len * h.elemSize };
        }
        if (h.kind === "slice") {
          const hc = schema.handleClasses[h.classId]!;
          const sl = resolveSlice(h, hc.vecLayoutId!, h.elemSize);
          if (!sl) return throwTrap("T008", "use of invalidated Slice handle");
          return { ptr: sl.dataPtr, bytes: sl.len * h.elemSize };
        }
        return throwTrap("T003", "expected Vec or Slice handle");
      };

      const triad_check_slice_overlap = function (
        a?: unknown,
        b?: unknown,
        file?: string,
        line?: number,
        col?: number,
      ): void {
        if (arguments.length < 2) {
          throwTrap("T003", "expected two Vec/Slice handles");
        }
        const ha = unwrapHandle(a);
        const hb = unwrapHandle(b);
        if (!ha || !hb) {
          throwTrap("T003", "expected Vec or Slice handles for overlap check");
        }
        if (ha.ctx !== ctx || hb.ctx !== ctx) {
          throwTrap("T008", "native handle belongs to a different instance");
        }
        const ra = sliceByteRange(ha);
        const rb = sliceByteRange(hb);
        if (rangesOverlap(ra.ptr, ra.bytes, rb.ptr, rb.bytes)) {
          const ln = typeof line === "number" && Number.isFinite(line) ? Math.trunc(line) : 0;
          const cl = typeof col === "number" && Number.isFinite(col) ? Math.trunc(col) : 0;
          const pos: Pos | undefined =
            ln > 0 ? { file: typeof file === "string" ? file : "", line: ln, col: cl } : undefined;
          throwTrap("T013", "overlapping slice arguments", pos);
        }
      };

      /* ---- Exported Function Wrappers (2-Phase Reentrancy Safe) ---- */

      const makeExportedFn = (fn: WasmFnSchema): ((...args: unknown[]) => unknown) => {
        const wasmThunk = exports[fn.exportName] as (argsPtr: number, retPtr: number) => void;
        const argsSize = fn.argsSizeIdx >= 0 ? meta[fn.argsSizeIdx]! : 0;
        const retSize = fn.retSizeIdx >= 0 ? meta[fn.retSizeIdx]! : 0;
        const paramMeta = fn.params.map((p) => {
          const off = meta[p.offsetIdx]!;
          if (p.mode === "ref" || p.mode === "mut") {
            const inner = unwrapBorrow(p.ty);
            if (inner.k === "slice") {
              const slHc = handleClassOf(inner);
              const vecHc = handleClassOf(vecT(inner.elem));
              const slSpec = schema.layouts[slHc.layoutId] as Extract<
                WasmLayoutMetaSpec,
                { readonly k: "slice" }
              >;
              const vecSpec = schema.layouts[vecHc.layoutId] as Extract<
                WasmLayoutMetaSpec,
                { readonly k: "vec" }
              >;
              return {
                kind: "sliceBorrow" as const,
                isMut: p.mode === "mut",
                off,
                slHc,
                vecHc,
                slDataOff: meta[slSpec.dataIdx]!,
                slLenOff: meta[slSpec.lenIdx]!,
                vecDataOff: meta[vecSpec.dataIdx]!,
                vecLenOff: meta[vecSpec.lenIdx]!,
                vecPayloadSize: meta[vecHc.payloadSizeIdx]!,
                elemSize: meta[slSpec.elemSizeIdx]!,
              };
            }
            const hc = handleClassOf(inner);
            return {
              kind: "ptrBorrow" as const,
              isMut: p.mode === "mut",
              off,
              hc,
              payloadSize: meta[hc.payloadSizeIdx]!,
            };
          }
          return { kind: "value" as const, off, ty: p.ty };
        });

        return (...jsArgs: unknown[]): unknown => {
          const pendingMoves: WasmHandleState[] = [];
          const phase1Values: unknown[] = new Array(paramMeta.length);
          const borrowHandles: (WasmHandleState | undefined)[] = new Array(paramMeta.length);

          // Phase 1: Validate all JS arguments and unwrap borrows (may run arbitrary JS getters; zero Wasm writes).
          for (let i = 0; i < paramMeta.length; i++) {
            const pm = paramMeta[i]!;
            const jsArg = i < jsArgs.length ? jsArgs[i] : undefined;
            if (pm.kind === "sliceBorrow") {
              const bh = unwrapHandle(jsArg);
              if (!bh) throwTrap("T003", "expected Slice or Vec handle");
              if (bh.ctx !== ctx) throwTrap("T008", "native handle belongs to a different instance");
              if (
                bh.kind === "slice" &&
                bh.layoutId === pm.slHc.layoutId &&
                classCompat(bh.classId, pm.slHc.classId)
              ) {
                if (!resolveSlice(bh, pm.vecHc.layoutId, pm.elemSize)) {
                  throwTrap("T008", "use of invalidated Slice handle");
                }
              } else if (
                bh.kind === "vec" &&
                bh.layoutId === pm.vecHc.layoutId &&
                classCompat(bh.classId, pm.vecHc.classId)
              ) {
                if (!isHandleValid(bh) || !hasLiveBacking(bh)) {
                  throwTrap("T008", "use of moved or disposed Vec handle");
                }
              } else {
                throwTrap("T003", "Slice/Vec element type mismatch");
              }
              borrowHandles[i] = bh;
            } else if (pm.kind === "ptrBorrow") {
              const bh = unwrapHandle(jsArg);
              if (!bh) throwTrap("T003", "expected native handle");
              const compat = pm.isMut ? classCompatMut : classCompat;
              if (
                bh.kind !== pm.hc.kind ||
                bh.layoutId !== pm.hc.layoutId ||
                !compat(bh.classId, pm.hc.classId)
              ) {
                throwTrap("T003", "native handle type mismatch");
              }
              if (bh.ctx !== ctx || !isHandleValid(bh) || !hasLiveBacking(bh)) {
                throwTrap("T008", "use of moved, disposed, or foreign native handle");
              }
              borrowHandles[i] = bh;
            } else {
              phase1Values[i] = validateJsValue(pm.ty, jsArg, pendingMoves);
            }
          }

          // Phase 2 (zero JS execution): Re-validate moves & borrows, resolve fresh slices, check aliasing/T013.
          for (const mh of pendingMoves) {
            if (mh.isView || !mh.alive) {
              throwTrap("T008", "use of moved, disposed, or borrowed native handle");
            }
          }

          const borrows: BorrowRecord[] = [];
          const resolvedSlices: ({ readonly dataPtr: number; readonly len: number } | undefined)[] =
            new Array(paramMeta.length);

          for (let i = 0; i < paramMeta.length; i++) {
            const pm = paramMeta[i]!;
            const bh = borrowHandles[i];
            if (!bh) continue;
            if (pm.kind === "sliceBorrow") {
              let sl: { readonly dataPtr: number; readonly len: number };
              if (bh.kind === "slice") {
                const r = resolveSlice(bh, pm.vecHc.layoutId, pm.elemSize);
                if (!r) throwTrap("T008", "use of invalidated Slice handle");
                sl = r;
              } else {
                if (!isHandleValid(bh) || !hasLiveBacking(bh)) {
                  throwTrap("T008", "use of moved or disposed Vec handle");
                }
                const dv = getDv();
                sl = {
                  dataPtr: dv.getUint32(bh.payloadPtr + pm.vecDataOff, true) >>> 0,
                  len: dv.getUint32(bh.payloadPtr + pm.vecLenOff, true) >>> 0,
                };
              }
              resolvedSlices[i] = sl;
              borrows.push({
                root: bh.root,
                containerPtr: bh.payloadPtr,
                containerBytes: pm.vecPayloadSize,
                slicePtr: sl.dataPtr,
                sliceBytes: sl.len * pm.elemSize,
                isMut: pm.isMut,
                isSlice: true,
              });
            } else if (pm.kind === "ptrBorrow") {
              if (!isHandleValid(bh) || !hasLiveBacking(bh)) {
                throwTrap("T008", "use of moved or disposed native handle");
              }
              borrows.push({
                root: bh.root,
                containerPtr: bh.payloadPtr,
                containerBytes: pm.payloadSize,
                slicePtr: 0,
                sliceBytes: 0,
                isMut: pm.isMut,
                isSlice: false,
              });
            }
          }

          for (let bi = 0; bi < borrows.length; bi++) {
            const a = borrows[bi]!;
            for (const mh of pendingMoves) {
              if (a.root === mh) {
                throwTrap("T008", "cannot borrow and move the same handle in one call");
              }
            }
            for (let bj = bi + 1; bj < borrows.length; bj++) {
              const b = borrows[bj]!;
              if (!a.isMut && !b.isMut) continue;
              if (a.root !== b.root) continue;
              if (a.isSlice && b.isSlice) {
                if (rangesOverlap(a.slicePtr, a.sliceBytes, b.slicePtr, b.sliceBytes)) {
                  throwTrap("T013", "overlapping slice arguments");
                }
              } else if (
                rangesOverlap(a.containerPtr, a.containerBytes, b.containerPtr, b.containerBytes)
              ) {
                throwTrap("T008", "exclusive mutable borrow aliasing violation");
              }
            }
          }

          // Allocate Wasm scratch BEFORE committing moves so OOM leaves all input handles untouched.
          const argsPtr = argsSize > 0 ? allocScratch(argsSize) : 0;
          let retPtr = 0;
          try {
            if (retSize > 0) retPtr = allocScratch(retSize);
            for (let i = 0; i < paramMeta.length; i++) {
              const pm = paramMeta[i]!;
              if (pm.kind === "sliceBorrow") {
                const sl = resolvedSlices[i]!;
                const dv = getDv();
                dv.setUint32(argsPtr + pm.off + pm.slDataOff, sl.dataPtr, true);
                dv.setUint32(argsPtr + pm.off + pm.slLenOff, sl.len, true);
              } else if (pm.kind === "ptrBorrow") {
                getDv().setUint32(argsPtr + pm.off, borrowHandles[i]!.payloadPtr, true);
              } else {
                writeValidatedValue(pm.ty, argsPtr + pm.off, phase1Values[i]);
              }
            }

            wasmThunk(argsPtr, retPtr);

            // Post-call epoch invalidations for Mut<Vec> and Mut<OwnedStruct>.
            for (let i = 0; i < paramMeta.length; i++) {
              const pm = paramMeta[i]!;
              if (pm.kind !== "ptrBorrow" || !pm.isMut) continue;
              const bh = borrowHandles[i]!;
              if (pm.hc.kind === "vec") {
                bh.root.sliceEpoch = bumpEpoch(bh.root.sliceEpoch);
              } else if (pm.hc.kind === "ownedStruct") {
                if (pm.hc.hasMutableOwnedField) {
                  bh.root.epoch = bumpEpoch(bh.root.epoch);
                  bh.root.sliceEpoch = bumpEpoch(bh.root.sliceEpoch);
                } else if (pm.hc.containsVec) {
                  bh.root.sliceEpoch = bumpEpoch(bh.root.sliceEpoch);
                }
              }
            }

            if (exports.triad_wasm_trap_code() !== 0) {
              throwCoreTrap();
            }
            if (fn.ret.k === "void" || fn.ret.k === "never") return undefined;
            return readWasmValue(fn.ret, retPtr);
          } finally {
            if (argsPtr !== 0) exports.triad_wasm_free(argsPtr);
            if (retPtr !== 0) exports.triad_wasm_free(retPtr);
          }
        };
      };

      const inst: Record<string, (...args: unknown[]) => unknown> = {
        triad_live_allocs: () => Number(exports.triad_wasm_live_allocs()),
        triad_live_managed_handles: () => Number(exports.triad_wasm_live_managed_handles()),
        triad_check_slice_overlap: triad_check_slice_overlap as (...args: unknown[]) => unknown,
      };
      for (const fn of schema.fns) {
        inst[fn.name] = makeExportedFn(fn);
      }

      return inst as NativeInstance;
    },
  };
}

/** Loads a compiled `.wasm` binary with its ABI schema, caching the compiled `WebAssembly.Module` per canonical path when bytes match. */
export function loadWasmModule(wasmPath: string, schema: WasmModuleSchema): NativeAddon {
  const canon = safeRealpath(resolve(wasmPath));
  let bytes: Buffer;
  try {
    bytes = readFileSync(canon);
  } catch (e) {
    throw new WasmBuildError(
      "compile",
      `Wasm backend: failed to load Wasm module '${canon}': ${(e as Error).message}`,
    );
  }
  const cached = loadedWasmModules.get(canon);
  let mod: WasmModule;
  if (cached && cached.bytes.equals(bytes)) {
    mod = cached.mod;
  } else {
    try {
      mod = new WasmApi.Module(bytes);
    } catch (e) {
      throw new WasmBuildError(
        "compile",
        `Wasm backend: failed to load Wasm module '${canon}': ${(e as Error).message}`,
      );
    }
    loadedWasmModules.set(canon, { bytes, mod });
  }
  return createWasmAddon(mod, schema);
}

/** Emits, compiles (cached), and loads a freestanding Wasm module for an `IrModule`. */
export function buildAndLoadWasmModule(
  ir: IrModule,
  opts?: BuildWasmOptions,
): BuildWasmResult & { readonly addon: NativeAddon; readonly schema: WasmModuleSchema } {
  const { code, schema } = emitWasmBundle(ir);
  const built = buildWasmBinary(code, opts);
  return { ...built, addon: loadWasmModule(built.path, schema), schema };
}
