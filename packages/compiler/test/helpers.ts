import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect } from "vitest";
import { Trap } from "@triad/core";
import { main } from "../src/cli.ts";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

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
