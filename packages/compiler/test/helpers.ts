import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect } from "vitest";
import { Trap } from "@kw4r3n/triad-core";
import { main } from "../src/cli.ts";
import { createTsSession, type TsHostSession } from "../src/index.ts";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const CLI_PATH = join(REPO_ROOT, "packages/compiler/src/cli.ts");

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

export function createTempDirFactory(defaultPrefix: string): (prefix?: string) => string {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });
  return (prefix = defaultPrefix) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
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
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });
  return {
    getSession: () => {
      if (!session) session = createTsSession();
      return session;
    },
    makeTempDir: (prefix = defaultPrefix) => {
      const dir = mkdtempSync(join(tmpdir(), prefix));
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
        ASAN_OPTIONS: "detect_leaks=1:abort_on_error=1",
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
