// Stage 2C-1: Cached freestanding Wasm (`clang --target=wasm32` + `wasm-ld`) compiler and disk-backed loader.
// Maintains a private (`0o700`, uid-verified) cache with atomic temp+rename and age-based pruning,
// distinguishing toolchain/linker failures (CLI exit 2) from generated Wasm compile/link/load failures (CLI exit 70).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { IrModule } from "./ir.ts";
import { emitWasmBundle } from "./emit-c-wasm.ts";
import {
  NativeBuildError,
  ensurePrivateCacheDirWith,
  getToolVersionFingerprint,
  resolveToolCommand,
  runAtomicCachedCompile,
  type NativeBuildErrorKind,
} from "./build-cache.ts";
import {
  buildCachedArtifact,
  execBuildTool,
  hashCacheKey,
  loadCachedByPath,
} from "./cdecl.ts";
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

const UNSUPPORTED_WASM32_RE =
  /No available targets are compatible with triple|unknown target triple|unrecognized command-line option.*--target=wasm32|unsupported option.*--target=wasm32/i;

export interface BuildWasmOptions {
  readonly clang?: string;
  readonly wasmLd?: string;
  readonly cacheDir?: string;
  readonly pruneMaxEntries?: number;
  readonly pruneMaxAgeMs?: number;
  /** Clang optimization level (`"O2"` default; `"O3"` for `--release` builds). */
  readonly optimize?: "O2" | "O3";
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
const MAX_LOADED_WASM_MODULES = 64;
const loadedWasmModules = new Map<string, { readonly digest: Buffer; readonly mod: WasmModule }>();

const DARWIN_CLANG_CANDIDATES = [
  "/opt/homebrew/opt/llvm/bin/clang",
  "/usr/local/opt/llvm/bin/clang",
] as const;

const DARWIN_WASM_LD_CANDIDATES = [
  "/opt/homebrew/opt/llvm/bin/wasm-ld",
  "/opt/homebrew/bin/wasm-ld",
  "/usr/local/opt/llvm/bin/wasm-ld",
  "/usr/local/bin/wasm-ld",
] as const;

function resolveWasmToolchain(opts?: BuildWasmOptions): ResolvedWasmToolchain {
  const envClang = process.env.TRIAD_WASM_CC;
  const envLd = process.env.TRIAD_WASM_LD;
  const rawClang =
    opts?.clang !== undefined
      ? opts.clang
      : envClang ||
        (process.platform === "darwin" ? DARWIN_CLANG_CANDIDATES.find((p) => existsSync(p)) : undefined) ||
        "clang";
  const rawLd =
    opts?.wasmLd !== undefined
      ? opts.wasmLd
      : envLd ||
        (process.platform === "darwin" ? DARWIN_WASM_LD_CANDIDATES.find((p) => existsSync(p)) : undefined) ||
        "wasm-ld";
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

function resolveWasmCflags(optimize?: "O2" | "O3"): readonly string[] {
  if (optimize === "O3") {
    return WASM_CFLAGS.map((f) => (f === "-O2" ? "-O3" : f));
  }
  return WASM_CFLAGS;
}

function resolveWasmLdflags(optimize?: "O2" | "O3"): readonly string[] {
  return optimize === "O3" ? [...WASM_LDFLAGS, "--strip-all"] : WASM_LDFLAGS;
}

function computeWasmCacheHash(
  cSource: string,
  tc: ResolvedWasmToolchain,
  cflags: readonly string[],
  ldflags: readonly string[],
): string {
  const clangVer = getToolVersionFingerprint(tc.clang, tc.clangArgs);
  const ldVer = getToolVersionFingerprint(tc.wasmLd, tc.wasmLdArgs);
  return hashCacheKey([
    tc.clang,
    tc.clangArgs.join("\0"),
    clangVer,
    tc.wasmLd,
    tc.wasmLdArgs.join("\0"),
    ldVer,
    cflags.join(" "),
    ldflags.join(" "),
    cSource,
  ]);
}

function compileWasmToPath(
  cSource: string,
  outPath: string,
  tc: ResolvedWasmToolchain,
  cflags: readonly string[],
  ldflags: readonly string[],
): void {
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
      execBuildTool({
        bin: tc.clang,
        args: [...tc.clangArgs, ...cflags, "-c", srcPath, "-o", objPath],
        backendLabel: "Wasm backend",
        toolRole: "clang compiler",
        failAction: "failed to compile generated C to wasm32 object",
        makeError: makeWasmError,
        classifyCompileError: (detail) =>
          UNSUPPORTED_WASM32_RE.test(detail)
            ? new WasmBuildError(
                "toolchain",
                `Wasm backend: clang '${tc.clang}' does not support --target=wasm32:\n${detail}${
                  process.platform === "darwin"
                    ? "\nHint: on macOS, install Homebrew LLVM ('brew install llvm lld') or set TRIAD_WASM_CC / TRIAD_WASM_LD."
                    : ""
                }`,
              )
            : undefined,
      });
      execBuildTool({
        bin: tc.wasmLd,
        args: [...tc.wasmLdArgs, ...ldflags, objPath, "-o", tmpOut],
        backendLabel: "Wasm backend",
        toolRole: "wasm-ld linker",
        failAction: "failed to link wasm32 module",
        makeError: makeWasmError,
      });
    },
  });
}

/** Compiles (or fetches from private `0o700` cache) a freestanding `.wasm` binary for `cSource`. */
export function buildWasmBinary(cSource: string, opts?: BuildWasmOptions): BuildWasmResult {
  const tc = resolveWasmToolchain(opts);
  const cflags = resolveWasmCflags(opts?.optimize);
  const ldflags = resolveWasmLdflags(opts?.optimize);
  const hash = computeWasmCacheHash(cSource, tc, cflags, ldflags);
  return buildCachedArtifact({
    hash,
    ext: ".wasm",
    cacheDir: opts?.cacheDir,
    defaultSubdir: "triad-wasm",
    backendLabel: "Wasm backend",
    makeError: makeWasmError,
    pruneMaxEntries: opts?.pruneMaxEntries,
    pruneMaxAgeMs: opts?.pruneMaxAgeMs,
    compile: (outPath) => compileWasmToPath(cSource, outPath, tc, cflags, ldflags),
  });
}

/** Loads a compiled `.wasm` binary with its ABI schema, caching the compiled `WebAssembly.Module` per canonical path when bytes match. */
export function loadWasmModule(wasmPath: string, schema: WasmModuleSchema): NativeAddon {
  const entry = loadCachedByPath({
    filePath: wasmPath,
    cache: loadedWasmModules,
    backendLabel: "Wasm backend",
    artifactLabel: "Wasm module",
    makeError: makeWasmError,
    maxEntries: MAX_LOADED_WASM_MODULES,
    load(canon, prev) {
      const bytes = readFileSync(canon);
      const digest = createHash("sha256").update(bytes).digest();
      if (prev && prev.digest.equals(digest)) return prev;
      return { digest, mod: new WasmCompile.Module(bytes) };
    },
  });
  return createWasmAddon(entry.mod, schema, {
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
