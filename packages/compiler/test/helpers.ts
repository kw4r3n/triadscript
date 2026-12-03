import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect } from "vitest";
import { Trap } from "@kw4r3n/triad-core";
import { main } from "../src/cli.ts";
import { createTsSession, type TsHostSession } from "../src/index.ts";
import {
  ensurePrivateCacheDir,
  ensureWindowsNodeImportLib,
  resolveNodeIncludeDir,
} from "../src/native.ts";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const CLI_PATH = join(REPO_ROOT, "packages/compiler/src/cli.ts");
export const TSC_BIN = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");

/** Locates Playwright and a Chromium headless shell across Linux, macOS, and Windows. */
export function findPlaywrightAndChromium():
  | { readonly playwrightDir: string; readonly executablePath: string }
  | undefined {
  const home = homedir();
  const pwCandidates: string[] = [];
  if (process.env.PLAYWRIGHT_NODE_MODULES) pwCandidates.push(process.env.PLAYWRIGHT_NODE_MODULES);
  const misePwBase = join(home, ".local/share/mise/installs/npm-playwright");
  if (existsSync(misePwBase)) {
    for (const ver of readdirSync(misePwBase).sort().reverse()) {
      const nm = join(misePwBase, ver, "node_modules");
      if (existsSync(join(nm, "playwright"))) pwCandidates.push(nm);
    }
  }
  const repoNm = join(REPO_ROOT, "node_modules");
  if (existsSync(join(repoNm, "playwright"))) pwCandidates.push(repoNm);
  const playwrightDir = pwCandidates.find((d) => existsSync(join(d, "playwright")));

  let executablePath: string | undefined;
  if (process.env.PLAYWRIGHT_EXECUTABLE_PATH && existsSync(process.env.PLAYWRIGHT_EXECUTABLE_PATH)) {
    executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH;
  } else {
    const cacheDir =
      process.platform === "darwin"
        ? join(home, "Library", "Caches", "ms-playwright")
        : process.platform === "win32"
          ? join(process.env.LOCALAPPDATA || join(home, "AppData", "Local"), "ms-playwright")
          : join(home, ".cache", "ms-playwright");
    if (existsSync(cacheDir)) {
      const dirs = readdirSync(cacheDir).sort().reverse();
      const shellRelCands =
        process.platform === "darwin"
          ? [
              "chrome-headless-shell-mac-arm64/chrome-headless-shell",
              "chrome-headless-shell-mac-x64/chrome-headless-shell",
            ]
          : process.platform === "win32"
            ? ["chrome-headless-shell-win64/chrome-headless-shell.exe"]
            : ["chrome-headless-shell-linux64/chrome-headless-shell"];
      const fullRelCands =
        process.platform === "darwin"
          ? [
              "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
              "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
            ]
          : process.platform === "win32"
            ? ["chrome-win64/chrome.exe"]
            : ["chrome-linux64/chrome"];
      for (const d of dirs) {
        if (d.startsWith("chromium_headless_shell-")) {
          const hit = shellRelCands.map((rel) => join(cacheDir, d, rel)).find((p) => existsSync(p));
          if (hit) {
            executablePath = hit;
            break;
          }
        }
      }
      if (!executablePath) {
        for (const d of dirs) {
          if (d.startsWith("chromium-")) {
            const hit = fullRelCands.map((rel) => join(cacheDir, d, rel)).find((p) => existsSync(p));
            if (hit) {
              executablePath = hit;
              break;
            }
          }
        }
      }
    }
  }

  if (!playwrightDir || !executablePath) {
    if (process.env.TRIAD_REQUIRE_BROWSER_E2E === "1") {
      throw new Error("Playwright or Chromium headless shell not found (TRIAD_REQUIRE_BROWSER_E2E=1)");
    }
    return undefined;
  }
  return { playwrightDir, executablePath };
}

export const TEST_DEFAULT_CC: string =
  process.env.CC || (process.platform === "win32" ? "clang" : "cc");

export const NAPI_SHARED_FLAGS: readonly string[] =
  process.platform === "darwin"
    ? ["-dynamiclib", "-undefined", "dynamic_lookup", "-fPIC"]
    : process.platform === "win32"
      ? ["-shared", "-DWIN32_LEAN_AND_MEAN", "-DNOMINMAX"]
      : ["-shared", "-fPIC"];

export const NAPI_LINK_LIBS: readonly string[] =
  process.platform === "darwin" ? ["-lm"] : process.platform === "win32" ? [] : ["-lm", "-pthread"];

export function getTestNodeIncludeDir(): string {
  const found = resolveNodeIncludeDir();
  if (!found) {
    throw new Error(`Node-API headers not found at ${resolve(process.execPath, "../../include/node")}`);
  }
  return found;
}

export function compileTestNodeAddon(opts: {
  readonly srcPath: string;
  readonly outPath: string;
  readonly cc?: string;
  readonly extraCflags?: readonly string[];
  readonly extraLdflags?: readonly string[];
  readonly cacheDir?: string;
}): void {
  const cc = opts.cc ?? TEST_DEFAULT_CC;
  const winImportLibs =
    process.platform === "win32"
      ? [ensureWindowsNodeImportLib(opts.cacheDir ?? ensurePrivateCacheDir(), cc)]
      : [];
  execFileSync(
    cc,
    [
      "-std=gnu11",
      "-O2",
      "-ffp-contract=off",
      "-fno-fast-math",
      ...(process.platform === "linux" ? ["-fexcess-precision=standard"] : []),
      ...NAPI_SHARED_FLAGS,
      "-Wall",
      "-Wextra",
      "-Werror",
      `-I${getTestNodeIncludeDir()}`,
      ...(opts.extraCflags ?? []),
      opts.srcPath,
      "-o",
      opts.outPath,
      ...(opts.extraLdflags ?? []),
      ...winImportLibs,
      ...NAPI_LINK_LIBS,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
}

export const TEST_ASAN_OPTIONS: string =
  process.platform === "darwin" ? "abort_on_error=1" : "detect_leaks=1:abort_on_error=1";

export const HAS_ASAN: boolean = process.platform !== "win32";

export function resolveTestWasmTools(): { readonly clang: string; readonly wasmLd: string } {
  const envClang = process.env.TRIAD_WASM_CC;
  const envLd = process.env.TRIAD_WASM_LD;
  const clang =
    envClang ||
    (process.platform === "darwin"
      ? ["/opt/homebrew/opt/llvm/bin/clang", "/usr/local/opt/llvm/bin/clang"].find((p) =>
          existsSync(p),
        )
      : undefined) ||
    "clang";
  const wasmLd =
    envLd ||
    (process.platform === "darwin"
      ? [
          "/opt/homebrew/opt/llvm/bin/wasm-ld",
          "/opt/homebrew/bin/wasm-ld",
          "/usr/local/opt/llvm/bin/wasm-ld",
          "/usr/local/bin/wasm-ld",
        ].find((p) => existsSync(p))
      : undefined) ||
    "wasm-ld";
  return { clang, wasmLd };
}

let cachedHasClang: boolean | undefined;
export function hasClang(): boolean {
  if (cachedHasClang === undefined) {
    cachedHasClang = spawnSync("clang", ["--version"], { stdio: "ignore" }).status === 0;
  }
  return cachedHasClang;
}

export function parseNdjson<T = Record<string, unknown>>(raw: string): T[] {
  const trimmed = raw.trim();
  return trimmed === "" ? [] : trimmed.split("\n").map((l) => JSON.parse(l) as T);
}

export function expectBuildError<E extends { readonly kind: string; readonly exitCode: number }>(
  fn: () => unknown,
  ErrorCtor: new (...args: never[]) => E,
  kind: E["kind"],
): E {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ErrorCtor);
    const err = e as E;
    expect(err.kind).toBe(kind);
    expect(err.exitCode).toBe(kind === "toolchain" ? 2 : 70);
    return err;
  }
  expect.unreachable(`expected ${ErrorCtor.name}(${kind}), but succeeded`);
}

export function safeRmSync(target: string): void {
  try {
    rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch (e) {
    // Loaded .node DLLs remain locked in-process on Windows until exit.
    if (process.platform !== "win32") throw e;
  }
}

export function writeNodeShim(dir: string, name: string, esmSource: string): string {
  if (process.platform === "win32") {
    const scriptPath = join(dir, `${name}.mjs`);
    const cmdPath = join(dir, `${name}.cmd`);
    writeFileSync(scriptPath, esmSource);
    writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`);
    return cmdPath;
  }
  const shimPath = join(dir, name);
  writeFileSync(shimPath, `#!${process.execPath}\n${esmSource}`, { mode: 0o755 });
  return shimPath;
}

export function createTempDirFactory(defaultPrefix: string): (prefix?: string) => string {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) {
      safeRmSync(dirs.pop()!);
    }
  });
  return (prefix = defaultPrefix) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  };
}

/**
 * File-scoped shared `TsHostSession` + temp directory factory.
 * Closes the `tsgo` session before removing temp directories in `afterAll` so open projects
 * never disappear from disk underneath a live `tsgo` child process.
 */
export function useSharedTsSession(defaultPrefix: string): {
  readonly getSession: () => TsHostSession;
  readonly makeTempDir: (prefix?: string) => string;
} {
  let session: TsHostSession | undefined;
  const dirs: string[] = [];
  beforeAll(() => {
    session = createTsSession();
  });
  afterAll(() => {
    session?.close();
    session = undefined;
    while (dirs.length > 0) {
      safeRmSync(dirs.pop()!);
    }
  });
  return {
    getSession: () => {
      if (!session) session = createTsSession();
      return session;
    },
    makeTempDir: (prefix = defaultPrefix) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
      dirs.push(dir);
      return dir;
    },
  };
}

// Mandatory Stage 2B-1 flags: ASan + UBSan, halt on first UB, NO -fwrapv!
export const ASAN_CFLAGS = [
  "-std=gnu11",
  "-O1",
  "-fsanitize=address,undefined",
  "-fno-sanitize-recover=all",
  "-fno-omit-frame-pointer",
  "-Wall",
  "-Wextra",
  "-Werror",
];

export function compileAndRunAsanC(
  dir: string,
  name: string,
  coreC: string,
  harnessMainC: string,
  compiler = process.env.CC || "cc",
): string {
  const fullC = `${coreC}\n\n#include <stdio.h>\n#include <assert.h>\n\n${harnessMainC}\n`;
  const srcPath = join(dir, `${name}.c`);
  const binPath = join(dir, `${name}.bin`);
  writeFileSync(srcPath, fullC);
  try {
    execFileSync(compiler, [...ASAN_CFLAGS, srcPath, "-o", binPath, "-lm"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e: unknown) {
    const err = e as { stderr?: Buffer; message?: string };
    throw new Error(
      `ASan/UBSan C compile failed (${compiler}) for ${name}:\n${err.stderr?.toString() ?? err.message}\n--- source saved at ${srcPath} ---`,
    );
  }
  try {
    return execFileSync(binPath, [], {
      encoding: "utf8",
      env: {
        ...process.env,
        ASAN_OPTIONS: TEST_ASAN_OPTIONS,
        UBSAN_OPTIONS: "print_stacktrace=1:halt_on_error=1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e: unknown) {
    const err = e as { stdout?: string; stderr?: string; message?: string };
    throw new Error(
      `ASan/UBSan binary failed (${compiler}) for ${name}:\nstdout:\n${err.stdout ?? ""}\nstderr:\n${err.stderr ?? err.message}`,
    );
  }
}

export async function runCli(
  argv: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await main(
    argv,
    (s) => {
      stdout += s;
    },
    (s) => {
      stderr += s;
    },
  );
  return { code, stdout, stderr };
}

export function expectTrapCode(fn: () => unknown, code: string): Trap {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(Trap);
    expect((e as Trap).code).toBe(code);
    return e as Trap;
  }
  expect.unreachable(`expected Trap(${code}), but no trap was thrown`);
}

export function writeStrictConfig(dir: string, overrides: Record<string, unknown> = {}): string {
  const cfgPath = join(dir, "tsconfig.json");
  const opts: Record<string, unknown> = {
    target: "ES2024",
    lib: ["ES2024", "ESNext.Disposable"],
    module: "NodeNext",
    moduleResolution: "NodeNext",
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    allowImportingTsExtensions: true,
    noEmit: true,
    types: [],
    ...overrides,
  };
  writeFileSync(cfgPath, JSON.stringify({ compilerOptions: opts, include: ["./**/*.ts"] }, null, 2));
  return cfgPath;
}
