import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { REPO_ROOT, safeRmSync } from "./helpers.ts";

const PKG_DIRS = ["core", "sdl", "std", "audio", "display", "compiler"] as const;

function execChecked(
  cmd: string,
  args: readonly string[],
  cwd: string,
  windowsVerbatimArguments = false,
  env?: NodeJS.ProcessEnv,
): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, [...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      ...(env ? { env } : {}),
      ...(windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      reject(new Error(`${cmd} ${args.join(" ")} failed:\nstdout:\n${stdout}\nstderr:\n${err.message}`));
    });
    child.on("close", (code, signal) => {
      if (code === 0) {
        resolvePromise(stdout);
      } else {
        reject(
          new Error(
            `${cmd} ${args.join(" ")} failed (status=${code}, signal=${signal}):\nstdout:\n${stdout}\nstderr:\n${stderr}`,
          ),
        );
      }
    });
  });
}

function execWithPm(pm: "pnpm" | "npm", args: readonly string[], cwd: string): Promise<string> {
  if (process.platform === "win32") {
    const cmdline = `"${pm} ${args.map((a) => `"${a.replace(/"/g, '""')}"`).join(" ")}"`;
    return execChecked(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", cmdline], cwd, true);
  }
  return execChecked(pm, args, cwd);
}

const execPnpm = (args: readonly string[], cwd: string): Promise<string> => execWithPm("pnpm", args, cwd);
const execNpm = (args: readonly string[], cwd: string): Promise<string> => execWithPm("npm", args, cwd);

function readPackedPackageJson(tgzPath: string): Record<string, unknown> {
  const raw = execFileSync("tar", ["-xOf", tgzPath, "package/package.json"], {
    encoding: "utf8",
  });
  return JSON.parse(raw) as Record<string, unknown>;
}

async function queryMcpCoreTypes(triadCliJs: string, cwd: string): Promise<string> {
  return await new Promise<string>((resolvePromise, reject) => {
    const child = spawn(process.execPath, [triadCliJs, "mcp"], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;
    const done = (err?: Error, text?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (err) reject(err);
      else resolvePromise(text ?? "");
    };
    const timer = setTimeout(() => {
      done(new Error(`triad mcp timed out; stdout=${stdoutBuf} stderr=${stderrBuf}`));
    }, 15_000);

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split("\n");
      stdoutBuf = lines.pop() ?? "";
      for (const l of lines) {
        if (!l.trim()) continue;
        let msg: { id?: number; result?: { contents?: Array<{ text?: string }> }; error?: unknown };
        try {
          msg = JSON.parse(l) as typeof msg;
        } catch {
          continue;
        }
        if (msg.id === 1) {
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
          child.stdin.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "resources/read",
              params: { uri: "triad://core-types" },
            })}\n`,
          );
        } else if (msg.id === 2) {
          if (msg.error) {
            done(new Error(`resources/read failed: ${JSON.stringify(msg.error)}`));
          } else {
            done(undefined, msg.result?.contents?.[0]?.text ?? "");
          }
        }
      }
    });
    child.on("error", (err) => done(err));
    child.on("exit", (code) => {
      if (!settled) done(new Error(`triad mcp exited early (${code}): ${stderrBuf}`));
    });

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "triad-e2e-test", version: "0.0.1" },
        },
      })}\n`,
    );
  });
}

async function verifyExternalProject(opts: {
  readonly extDir: string;
  readonly expectedMcpCommand: { readonly command: string; readonly args: readonly string[] };
  readonly env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const { extDir, expectedMcpCommand, env } = opts;
  const triadBin = join(extDir, "node_modules/.bin", process.platform === "win32" ? "triad.cmd" : "triad");
  const tscBin = join(extDir, "node_modules/.bin", process.platform === "win32" ? "tsc.cmd" : "tsc");
  expect(existsSync(triadBin)).toBe(true);
  expect(existsSync(tscBin)).toBe(true);
  const triadCliJs = join(extDir, "node_modules/@kw4r3n/triad-compiler/dist/cli.js");
  const tscJs = join(extDir, "node_modules/typescript/bin/tsc");
  expect(existsSync(triadCliJs)).toBe(true);
  expect(existsSync(tscJs)).toBe(true);

  // 1. triad init --mcp scaffolds config & main.ts while skipping existing package.json
  const initOut = await execChecked(process.execPath, [triadCliJs, "init", "--mcp", "--json"], extDir, false, env);
  expect(JSON.parse(initOut.trim())).toEqual({
    kind: "init",
    dir: extDir,
    created: ["tsconfig.json", "main.ts", ".npmrc", ".mcp.json"],
    skipped: ["package.json"],
  });
  expect(JSON.parse(readFileSync(join(extDir, ".mcp.json"), "utf8"))).toEqual({
    mcpServers: { triad: expectedMcpCommand },
  });

  // 2. Standard tsc --noEmit using extended @kw4r3n/triad-core/tsconfig.json
  await execChecked(process.execPath, [tscJs, "--noEmit"], extDir);

  // 3. triad check, test --backend=both, run, and build --release --strict
  await execChecked(process.execPath, [triadCliJs, "check", "main.ts"], extDir);

  const testOut = await execChecked(
    process.execPath,
    [triadCliJs, "test", "--backend=both", "main.ts"],
    extDir,
  );
  expect(testOut).toContain("ok computeTotal sums 1..10");
  expect(testOut).toContain("1 passed, 0 failed");

  const runOut = await execChecked(process.execPath, [triadCliJs, "run", "main.ts"], extDir);
  expect(runOut).toContain("total=55");

  await execChecked(
    process.execPath,
    [triadCliJs, "build", "--target=node", "--mode=app", "--release", "--strict", "-o", "dist", "main.ts"],
    extDir,
  );
  const builtRunOut = await execChecked(process.execPath, [join(extDir, "dist/app.js")], extDir);
  expect(builtRunOut).toContain("total=55");

  // 4. detmath 1-TU inclusion and FakeFs (#private .d.ts class) from installed @kw4r3n/triad-std
  writeFileSync(
    join(extDir, "math_test.ts"),
    `import { test, type Test, type f64 } from "@kw4r3n/triad-core";
import { FakeFs } from "@kw4r3n/triad-std";
import { sin } from "@kw4r3n/triad-std/detmath";

function rtSin(x: f64): f64 {
  "use rt";
  return sin(x);
}

test("detmath 1-TU and FakeFs work from installed package", (t: Test) => {
  t.ok(Math.abs(rtSin(0.5) - Math.sin(0.5)) < 1e-12);
  const fs = new FakeFs();
  const res = fs.readText("/missing.txt");
  t.eq(res.kind, "err");
});
`,
    "utf8",
  );
  await execChecked(process.execPath, [tscJs, "--noEmit"], extDir);
  await execChecked(process.execPath, [triadCliJs, "check", "math_test.ts"], extDir);
  const mathTestOut = await execChecked(
    process.execPath,
    [triadCliJs, "test", "--backend=both", "math_test.ts"],
    extDir,
  );
  expect(mathTestOut).toContain("1 passed, 0 failed");

  // 5. triad mcp serves triad://core-types from installed dist/index.d.ts
  const coreTypesText = await queryMcpCoreTypes(triadCliJs, extDir);
  expect(coreTypesText).toContain("export type f32 = number;");
  expect(coreTypesText).toContain("export interface Vec");
}

describe("external npm/GitHub Packages consumption via packed tarballs", () => {
  let packDir = "";
  let extDir = "";
  let npmExtDir = "";
  const tgzByPkg = new Map<string, string>();
  const toFileUrl = (p: string): string => `file:${p.replace(/\\/g, "/")}`;

  beforeAll(async () => {
    await execChecked(process.execPath, [join(REPO_ROOT, "scripts/build-packages.mjs")], REPO_ROOT);
    packDir = realpathSync(mkdtempSync(join(tmpdir(), "triad-packs-")));
    for (const dir of PKG_DIRS) {
      await execPnpm(["pack", "--pack-destination", packDir], join(REPO_ROOT, "packages", dir));
    }
    for (const file of readdirSync(packDir)) {
      if (!file.endsWith(".tgz")) continue;
      for (const dir of PKG_DIRS) {
        if (file.startsWith(`kw4r3n-triad-${dir}-`)) {
          tgzByPkg.set(`@kw4r3n/triad-${dir}`, join(packDir, file));
        }
      }
    }
  }, 120_000);

  afterAll(() => {
    if (packDir) safeRmSync(packDir);
    if (extDir) safeRmSync(extDir);
    if (npmExtDir) safeRmSync(npmExtDir);
  });

  test("packed tarballs promote dist exports/bin and work end-to-end with pnpm", async () => {
    const coreTgz = tgzByPkg.get("@kw4r3n/triad-core")!;
    const stdTgz = tgzByPkg.get("@kw4r3n/triad-std")!;
    const sdlTgz = tgzByPkg.get("@kw4r3n/triad-sdl")!;
    const compilerTgz = tgzByPkg.get("@kw4r3n/triad-compiler")!;
    expect(existsSync(coreTgz)).toBe(true);
    expect(existsSync(stdTgz)).toBe(true);
    expect(existsSync(sdlTgz)).toBe(true);
    expect(existsSync(compilerTgz)).toBe(true);

    const compilerPkg = readPackedPackageJson(compilerTgz);
    expect(compilerPkg.bin).toEqual({ triad: "./dist/cli.js" });
    expect(JSON.stringify(compilerPkg)).not.toContain("workspace:");

    const corePkg = readPackedPackageJson(coreTgz);
    expect((corePkg.exports as Record<string, unknown>)["./tsconfig.json"]).toBe("./tsconfig.base.json");
    expect((corePkg.exports as Record<string, { import?: string }>)["."]?.import).toBe("./dist/index.js");

    const stdPkg = readPackedPackageJson(stdTgz);
    expect((stdPkg.exports as Record<string, { import?: string }>)["./detmath"]?.import).toBe("./src/detmath.ts");
    expect((stdPkg.exports as Record<string, { import?: string }>)["./native"]?.import).toBe("./src/native.ts");
    const stdEntries = new Set(
      execFileSync("tar", ["-tf", stdTgz], { encoding: "utf8" })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
    );
    expect(stdEntries.has("package/src/native.ts")).toBe(true);
    expect(stdEntries.has("package/src/native_shim.c.d.ts")).toBe(true);
    expect(stdEntries.has("package/src/native_shim.h")).toBe(true);
    expect(stdEntries.has("package/src/native_shim.c")).toBe(true);
    expect(stdEntries.has("package/dist/detmath.js")).toBe(false);
    expect(stdEntries.has("package/dist/native.js")).toBe(false);

    const sdlPkg = readPackedPackageJson(sdlTgz);
    expect((sdlPkg.exports as Record<string, { import?: string }>)["./native"]?.import).toBe("./src/native.ts");
    const sdlEntries = new Set(
      execFileSync("tar", ["-tf", sdlTgz], { encoding: "utf8" })
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
    );
    expect(sdlEntries.has("package/src/native.ts")).toBe(true);
    expect(sdlEntries.has("package/src/sdl_native_shim.c.d.ts")).toBe(true);
    expect(sdlEntries.has("package/src/sdl_native_shim.h")).toBe(true);
    expect(sdlEntries.has("package/src/sdl_native_shim.c")).toBe(true);
    expect(sdlEntries.has("package/dist/native.js")).toBe(false);

    extDir = realpathSync(mkdtempSync(join(tmpdir(), "triad-ext-pnpm-")));
    const overrideLines = [...tgzByPkg.entries()]
      .map(([pkgName, tgzPath]) => `  "${pkgName}": "${toFileUrl(tgzPath)}"`)
      .join("\n");
    writeFileSync(
      join(extDir, "pnpm-workspace.yaml"),
      `overrides:\n${overrideLines}\nallowBuilds:\n  esbuild: true\n`,
      "utf8",
    );
    writeFileSync(
      join(extDir, "package.json"),
      JSON.stringify(
        {
          name: "triad-external-smoke",
          private: true,
          type: "module",
          dependencies: {
            "@kw4r3n/triad-core": toFileUrl(coreTgz),
            "@kw4r3n/triad-std": toFileUrl(stdTgz),
          },
          devDependencies: {
            "@kw4r3n/triad-compiler": toFileUrl(compilerTgz),
            typescript: "7.0.2",
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    await execPnpm(["install", "--prefer-offline"], extDir);
    await verifyExternalProject({
      extDir,
      expectedMcpCommand: { command: "pnpm", args: ["exec", "triad", "mcp"] },
    });
  }, 180_000);

  test("packed tarballs work end-to-end with standard npm install and flat node_modules", async () => {
    const coreTgz = tgzByPkg.get("@kw4r3n/triad-core")!;
    const stdTgz = tgzByPkg.get("@kw4r3n/triad-std")!;
    const compilerTgz = tgzByPkg.get("@kw4r3n/triad-compiler")!;

    npmExtDir = realpathSync(mkdtempSync(join(tmpdir(), "triad-ext-npm-")));
    const overrides = Object.fromEntries(
      [...tgzByPkg.entries()].map(([pkgName, tgzPath]) => [pkgName, toFileUrl(tgzPath)]),
    );
    writeFileSync(
      join(npmExtDir, "package.json"),
      JSON.stringify(
        {
          name: "triad-external-npm-smoke",
          private: true,
          type: "module",
          dependencies: {
            "@kw4r3n/triad-core": toFileUrl(coreTgz),
            "@kw4r3n/triad-std": toFileUrl(stdTgz),
          },
          devDependencies: {
            "@kw4r3n/triad-compiler": toFileUrl(compilerTgz),
            typescript: "7.0.2",
          },
          overrides,
        },
        null,
        2,
      ),
      "utf8",
    );

    await execNpm(["install", "--prefer-offline", "--no-audit", "--no-fund"], npmExtDir);
    expect(existsSync(join(npmExtDir, "package-lock.json"))).toBe(true);

    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    delete cleanEnv.npm_config_user_agent;
    await verifyExternalProject({
      extDir: npmExtDir,
      expectedMcpCommand: { command: "npx", args: ["--no", "--", "triad", "mcp"] },
      env: cleanEnv,
    });
  }, 180_000);

  test("hand-maintained .d.ts declarations match runtime src/*.ts exports and skipEmit omits dead dist artifacts", async () => {
    expect(existsSync(join(REPO_ROOT, "packages/std/dist/detmath.js"))).toBe(false);
    expect(existsSync(join(REPO_ROOT, "packages/std/dist/native.js"))).toBe(false);
    expect(existsSync(join(REPO_ROOT, "packages/sdl/dist/native.js"))).toBe(false);

    const pairs: ReadonlyArray<readonly [string, string]> = [
      ["packages/sdl/src/index.d.ts", "packages/sdl/src/index.ts"],
      ["packages/std/src/node.d.ts", "packages/std/src/node.ts"],
      ["packages/std/src/browser.d.ts", "packages/std/src/browser.ts"],
      ["packages/audio/src/web.d.ts", "packages/audio/src/web.ts"],
      ["packages/audio/src/sdl.d.ts", "packages/audio/src/sdl.ts"],
      ["packages/display/src/web.d.ts", "packages/display/src/web.ts"],
      ["packages/display/src/sdl.d.ts", "packages/display/src/sdl.ts"],
    ];

    const declRe = /^export\s+declare\s+(?:function|const|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/gm;
    for (const [dtsRel, tsRel] of pairs) {
      const dtsText = readFileSync(join(REPO_ROOT, dtsRel), "utf8");
      const declared = [...dtsText.matchAll(declRe)].map((m) => m[1]!);
      expect(declared.length, dtsRel).toBeGreaterThan(0);
      const mod = (await import(pathToFileURL(join(REPO_ROOT, tsRel)).href)) as Record<string, unknown>;
      for (const sym of declared) {
        expect(Object.prototype.hasOwnProperty.call(mod, sym), `${dtsRel} -> ${sym}`).toBe(true);
      }
    }
  });
});
