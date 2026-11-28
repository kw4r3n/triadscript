// Stage 2C-1: Cached freestanding Wasm (`clang --target=wasm32` + `wasm-ld`) compiler and disk-backed loader.
// Maintains a private (`0o700`, uid-verified) cache with atomic temp+rename and age-based pruning,
// distinguishing toolchain/linker failures (CLI exit 2) from generated Wasm compile/link/load failures (CLI exit 70).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { IrModule } from "./ir.ts";
import { emitWasmBundle } from "./emit-c-wasm.ts";
import {
  NativeBuildError,
  TOOLCHAIN_SPAWN_ERRNOS,
  ensurePrivateCacheDirWith,
  errorDetail,
  getToolVersionFingerprint,
  pruneCacheDir,
  resolveToolCommand,
  runAtomicCachedCompile,
  safeRealpath,
  touchCacheEntry,
  type NativeBuildErrorKind,
} from "./build-cache.ts";
import {
  createWasmAddon,
  type NativeAddon,
  type WasmModule,
  type WasmModuleSchema,
} from "./wasm-runtime.ts";

export const WASM_CFLAGS: readonly string[] = [
  "--target=wasm32",
  "-mbulk-memory",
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

const makeWasmError = (kind: NativeBuildErrorKind, message: string): WasmBuildError =>
  new WasmBuildError(kind, message);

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

interface WasmCompileApi {
  readonly Module: new (bytes: Uint8Array) => WasmModule;
}

const WasmCompile = (globalThis as unknown as { readonly WebAssembly: WasmCompileApi }).WebAssembly;
const loadedWasmModules = new Map<string, { readonly digest: Buffer; readonly mod: WasmModule }>();

function resolveWasmToolchain(opts?: BuildWasmOptions): ResolvedWasmToolchain {
  const rawClang = opts?.clang !== undefined ? opts.clang : (process.env.TRIAD_WASM_CC || "clang");
  const rawLd = opts?.wasmLd !== undefined ? opts.wasmLd : (process.env.TRIAD_WASM_LD || "wasm-ld");
  const cc = resolveToolCommand(
    rawClang,
    opts?.clang !== undefined,
    "clang",
    "Wasm backend: empty clang compiler command",
    makeWasmError,
  );
  const ld = resolveToolCommand(
    rawLd,
    opts?.wasmLd !== undefined,
    "wasm-ld",
    "Wasm backend: empty wasm-ld linker command",
    makeWasmError,
  );
  return {
    clang: cc.bin,
    clangArgs: cc.args,
    wasmLd: ld.bin,
    wasmLdArgs: ld.args,
  };
}

/** Creates and verifies a private (`0o700`, owned by current uid, non-symlink) Wasm cache directory. */
export function ensureWasmCacheDir(overrideDir?: string): string {
  return ensurePrivateCacheDirWith(overrideDir, "triad-wasm", "Wasm backend", makeWasmError);
}

function computeWasmCacheHash(cSource: string, tc: ResolvedWasmToolchain): string {
  const clangVer = getToolVersionFingerprint(tc.clang, tc.clangArgs);
  const ldVer = getToolVersionFingerprint(tc.wasmLd, tc.wasmLdArgs);
  return createHash("sha256")
    .update(tc.clang)
    .update("\0")
    .update(tc.clangArgs.join("\0"))
    .update("\0")
    .update(clangVer)
    .update("\0")
    .update(tc.wasmLd)
    .update("\0")
    .update(tc.wasmLdArgs.join("\0"))
    .update("\0")
    .update(ldVer)
    .update("\0")
    .update(WASM_CFLAGS.join(" "))
    .update("\0")
    .update(WASM_LDFLAGS.join(" "))
    .update("\0")
    .update(cSource)
    .digest("hex")
    .slice(0, 32);
}

function compileWasmToPath(cSource: string, outPath: string, tc: ResolvedWasmToolchain): void {
  runAtomicCachedCompile({
    cSource,
    outPath,
    outExt: ".wasm",
    extraTmpExts: [".o"],
    backendLabel: "Wasm backend",
    artifactLabel: "cached Wasm binary",
    makeError: makeWasmError,
    compile({ srcPath, tmpOut, tmpBase }) {
      const objPath = `${tmpBase}.o`;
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
          [...tc.wasmLdArgs, ...WASM_LDFLAGS, objPath, "-o", tmpOut],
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
    },
  });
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
  const digest = createHash("sha256").update(bytes).digest();
  const cached = loadedWasmModules.get(canon);
  let mod: WasmModule;
  if (cached && cached.digest.equals(digest)) {
    mod = cached.mod;
  } else {
    try {
      mod = new WasmCompile.Module(bytes);
    } catch (e) {
      throw new WasmBuildError(
        "compile",
        `Wasm backend: failed to load Wasm module '${canon}': ${(e as Error).message}`,
      );
    }
    loadedWasmModules.set(canon, { digest, mod });
  }
  return createWasmAddon(mod, schema, {
    wrapInstantiateError: (e) =>
      new WasmBuildError(
        "compile",
        `Wasm backend: failed to instantiate Wasm module: ${(e as Error).message}`,
      ),
  });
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
