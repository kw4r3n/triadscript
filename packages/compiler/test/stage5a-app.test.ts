import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildSync } from "esbuild";
import { describe, expect, test } from "vitest";
import {
  BUNDLED_CORE_ENTRY,
  BUNDLED_STD_ENTRY,
  BUNDLED_STD_NODE_ENTRY,
  BUNDLED_STD_NODE_TYPES,
  buildBrowserLibrary,
  buildProject,
  checkFile as rawCheckFile,
  explainCode,
  hasInstalledTriadStd,
  mutateFile,
  resolveTriadStdEntry,
  resolveTriadStdNodeEntry,
  runTestFile,
} from "../src/index.ts";
import {
  CLI_PATH,
  parseNdjson,
  runCli,
  useSharedTsSession,
  writeStrictConfig,
} from "./helpers.ts";

const { getSession, makeTempDir } = useSharedTsSession("triad-5a-app-");
const checkFile: typeof rawCheckFile = (file, opts) =>
  rawCheckFile(file, { session: getSession(), ...opts });

function runSubprocessCli(
  argv: readonly string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const res = spawnSync(process.execPath, [CLI_PATH, ...argv], {
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function findCFfiTestToolchain(): { cc: string; ar: string } | undefined {
  const pkg = spawnSync("pkg-config", ["--version"], { stdio: "ignore" });
  if (pkg.status !== 0) return undefined;
  const cc = process.env.CC || (process.platform === "win32" ? "clang" : "cc");
  if (spawnSync(cc, ["--version"], { stdio: "ignore" }).status !== 0) return undefined;
  for (const ar of ["ar", "llvm-ar"]) {
    if (spawnSync(ar, ["--version"], { stdio: "ignore" }).status === 0) {
      return { cc, ar };
    }
  }
  return undefined;
}

describe("Stage 5A Slice 5A-2b: @kw4r3n/triad-std resolution, standalone types:[], Json move, and capability invariants", () => {
  test("Json moved out of @kw4r3n/triad-core, explainCode updated, and standalone types:[] @kw4r3n/triad-std + @kw4r3n/triad-std/node work in check, test, and build", async () => {
    expect(explainCode("E1005")?.remediation).toContain("@kw4r3n/triad-std");
    expect(explainCode("E5001")?.remediation).toContain("@kw4r3n/triad-std");
    expect(explainCode("E2014")?.title).toContain("--mode=app");

    // Standalone outside workspace (no tsconfig.json, no node_modules) falls back to bundled @kw4r3n/triad-std
    const soloDir = makeTempDir("triad-std-solo-");
    expect(hasInstalledTriadStd(soloDir)).toBe(false);
    expect(resolveTriadStdEntry(soloDir)).toBe(BUNDLED_STD_ENTRY);
    expect(resolveTriadStdNodeEntry(soloDir)).toBe(BUNDLED_STD_NODE_ENTRY);
    expect(existsSync(BUNDLED_STD_NODE_TYPES)).toBe(true);

    // Importing Json from @kw4r3n/triad-core is rejected by tsgo (moved to @kw4r3n/triad-std)
    const badJsonCore = join(soloDir, "bad_json_core.ts");
    writeFileSync(
      badJsonCore,
      `import { Json } from "@kw4r3n/triad-core";\nexport const x = Json.parse("{}");\n`,
      "utf8",
    );
    const badJsonRes = checkFile(badJsonCore);
    expect(badJsonRes.diagnostics.some((d) => d.code.startsWith("TS"))).toBe(true);

    // Standalone file importing @kw4r3n/triad-core, @kw4r3n/triad-std, and @kw4r3n/triad-std/node passes check, test (--backend=both), and build
    const soloFile = join(soloDir, "solo_std.ts");
    const realFile = join(soloDir, "real-out.txt");
    writeFileSync(
      soloFile,
      `import { Result, test, type Js, type Test } from "@kw4r3n/triad-core";
import { FakeClock, FakeFs, Json, MemoryLog, createFakeStd, type Fs } from "@kw4r3n/triad-std";
import { createNodeStd } from "@kw4r3n/triad-std/node";

export function writeReport(fs: Fs, path: string, label: string): Result<string, string> {
  const jsonRes = Json.stringify({ label, ok: true });
  if (jsonRes.kind === "err") return Result.err(jsonRes.error.message);
  const w = fs.writeTextAtomic(path, jsonRes.value);
  if (w.kind === "err") return Result.err(w.error.message);
  const r = fs.readText(path);
  return r.kind === "ok" ? Result.ok(r.value) : Result.err(r.error.message);
}

test("standalone FakeFs + Json + createNodeStd", (t: Test) => {
  const fakes = createFakeStd({ startMs: 100, seed: 9 });
  t.ok(fakes.fs instanceof FakeFs);
  t.ok(fakes.clock instanceof FakeClock);
  t.ok(fakes.log instanceof MemoryLog);
  const fakeOut = writeReport(fakes.fs, "/r.json", "fake");
  t.eq(fakeOut, Result.ok('{"label":"fake","ok":true}'));

  const js: Js = t.js();
  const nodeStd = createNodeStd({ js, args: ["--solo"] });
  t.eq(nodeStd.proc.args(), ["--solo"]);
  const realOut = writeReport(nodeStd.fs, ${JSON.stringify(realFile)}, "node");
  t.eq(realOut, Result.ok('{"label":"node","ok":true}'));
});
`,
      "utf8",
    );

    const chk = checkFile(soloFile);
    expect(chk.diagnostics).toEqual([]);

    const testRes = await runTestFile(soloFile, {
      session: getSession(),
      backend: "both",
      nativeOptions: { cacheDir: join(soloDir, "c-cache") },
      wasmOptions: { cacheDir: join(soloDir, "w-cache") },
    });
    expect(testRes.diagnostics).toEqual([]);
    expect(testRes.results).toEqual([{ name: "standalone FakeFs + Json + createNodeStd", ok: true }]);
    expect(readFileSync(realFile, "utf8")).toBe('{"label":"node","ok":true}');

    // Capability invariants on @kw4r3n/triad-std types (E4006, E5002, E6002, E5003)
    const capCheckFile = join(soloDir, "cap_invariants.ts");
    writeFileSync(
      capCheckFile,
      `import { requires } from "@kw4r3n/triad-core";
import { FakeFs, type Fs } from "@kw4r3n/triad-std";

const TOP_FS: Fs = new FakeFs();
void TOP_FS;

export function badRt(fs: Fs): boolean {
  "use rt";
  return fs.exists("/x");
}

export function badContract(fs: Fs): boolean {
  requires(fs.exists("/x"));
  return true;
}

export function badForge(): Fs {
  return {
    __triadCapability: true,
    readText: () => ({ kind: "err", error: { code: "E", message: "m" } }),
    writeText: () => ({ kind: "ok", value: undefined }),
    writeTextAtomic: () => ({ kind: "ok", value: undefined }),
    readBytes: () => ({ kind: "err", error: { code: "E", message: "m" } }),
    writeBytes: () => ({ kind: "ok", value: undefined }),
    writeBytesAtomic: () => ({ kind: "ok", value: undefined }),
    exists: () => false,
    stat: () => ({ kind: "err", error: { code: "E", message: "m" } }),
    readDir: () => ({ kind: "err", error: { code: "E", message: "m" } }),
    mkdir: () => ({ kind: "ok", value: undefined }),
    remove: () => ({ kind: "ok", value: undefined }),
    rename: () => ({ kind: "ok", value: undefined }),
  };
}
`,
      "utf8",
    );
    const invCodes = checkFile(capCheckFile).diagnostics.map((d) => d.code);
    expect(invCodes).toContain("E5002");
    expect(invCodes).toContain("E4006");
    expect(invCodes).toContain("E6002");
    expect(invCodes).toContain("E5003");
  }, 30_000);

  test("project node_modules/@kw4r3n/triad-std (.ts and compiled .js) takes priority over bundled @kw4r3n/triad-std", async () => {
    const projDir = makeTempDir("triad-proj-std-");
    const stdDir = join(projDir, "node_modules", "@kw4r3n", "triad-std");
    const coreDir = join(projDir, "node_modules", "@kw4r3n", "triad-core");
    const coreSrcDir = dirname(BUNDLED_CORE_ENTRY);
    const stdSrcDir = dirname(BUNDLED_STD_ENTRY);

    mkdirSync(join(coreDir, "src"), { recursive: true });
    writeFileSync(
      join(coreDir, "package.json"),
      JSON.stringify({
        name: "@kw4r3n/triad-core",
        type: "module",
        exports: { ".": "./src/index.ts", "./internal": "./src/internal.ts" },
      }),
    );
    for (const f of readdirSync(coreSrcDir).filter((x) => x.endsWith(".ts"))) {
      writeFileSync(join(coreDir, "src", f), readFileSync(join(coreSrcDir, f), "utf8"));
    }

    mkdirSync(join(stdDir, "src"), { recursive: true });
    writeFileSync(
      join(stdDir, "package.json"),
      JSON.stringify({
        name: "@kw4r3n/triad-std",
        type: "module",
        exports: {
          ".": "./src/index.ts",
          "./node": { types: "./src/node.d.ts", default: "./src/node.ts" },
        },
      }),
    );
    for (const f of readdirSync(stdSrcDir).filter((f) => f.endsWith(".ts"))) {
      writeFileSync(join(stdDir, "src", f), readFileSync(join(stdSrcDir, f), "utf8"));
    }
    const customStdIndex = join(stdDir, "src", "index.ts");
    writeFileSync(
      customStdIndex,
      `${readFileSync(BUNDLED_STD_ENTRY, "utf8")}\nexport const STD_ORIGIN = "project-local-std";\n`,
    );

    expect(hasInstalledTriadStd(projDir)).toBe(true);
    expect(resolveTriadStdEntry(projDir)).toBe(customStdIndex);
    expect(resolveTriadStdNodeEntry(projDir)).toBe(join(stdDir, "src", "node.ts"));

    const appFile = join(projDir, "app.ts");
    writeFileSync(
      appFile,
      `import { test, type Test } from "@kw4r3n/triad-core";
import { STD_ORIGIN } from "@kw4r3n/triad-std";
import { createNodeStd } from "@kw4r3n/triad-std/node";

test("uses project-local @kw4r3n/triad-std", (t: Test) => {
  t.eq(STD_ORIGIN, "project-local-std");
  const std = createNodeStd({ js: t.js(), args: ["ok"] });
  t.eq(std.proc.args(), ["ok"]);
});
`,
      "utf8",
    );

    const res = await runTestFile(appFile, { session: getSession(), backend: "c" });
    expect(res.diagnostics).toEqual([]);
    expect(res.results).toEqual([{ name: "uses project-local @kw4r3n/triad-std", ok: true }]);

    // Also run via real Node CLI subprocess to confirm no ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING
    const sub = runSubprocessCli(["test", appFile], projDir);
    expect(sub.status).toBe(0);
    expect(sub.stderr).toBe("");
    expect(sub.stdout).toContain("ok uses project-local @kw4r3n/triad-std");

    // Compiled .js + .d.ts node_modules/@kw4r3n/triad-std layout also takes priority over bundled @kw4r3n/triad-std
    const compiledProj = makeTempDir("triad-stage5a-std-compiled-");
    const compiledCoreDir = join(compiledProj, "node_modules", "@kw4r3n", "triad-core");
    mkdirSync(dirname(compiledCoreDir), { recursive: true });
    symlinkSync(dirname(dirname(BUNDLED_CORE_ENTRY)), compiledCoreDir, "dir");

    const compiledStdDir = join(compiledProj, "node_modules", "@kw4r3n", "triad-std");
    mkdirSync(join(compiledStdDir, "dist"), { recursive: true });
    writeFileSync(
      join(compiledStdDir, "package.json"),
      JSON.stringify({
        name: "@kw4r3n/triad-std",
        type: "module",
        exports: {
          ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
          "./node": { types: "./dist/node.d.ts", default: "./dist/node.js" },
        },
      }),
    );
    const stdBundle = buildSync({
      entryPoints: [customStdIndex, join(stdDir, "src", "node.ts")],
      outdir: join(compiledStdDir, "dist"),
      format: "esm",
      platform: "node",
      bundle: true,
      external: ["@kw4r3n/triad-core", "@kw4r3n/triad-core/*", "node:*"],
      write: true,
    });
    expect(stdBundle.errors).toEqual([]);
    writeFileSync(
      join(compiledStdDir, "dist", "types.d.ts"),
      readFileSync(join(stdSrcDir, "types.ts"), "utf8"),
      "utf8",
    );
    writeFileSync(
      join(compiledStdDir, "dist", "index.d.ts"),
      `export const STD_ORIGIN: "project-local-std";\nexport declare const Json: { parse<T = unknown>(raw: string): import("@kw4r3n/triad-core").Result<T, { readonly kind: string; readonly message: string }> };\n`,
      "utf8",
    );
    writeFileSync(
      join(compiledStdDir, "dist", "node.d.ts"),
      readFileSync(BUNDLED_STD_NODE_TYPES, "utf8").replace("./types.ts", "./types.js"),
      "utf8",
    );

    const compiledStdEntry = join(compiledStdDir, "dist", "index.js");
    const compiledStdNodeEntry = join(compiledStdDir, "dist", "node.js");
    expect(resolveTriadStdEntry(compiledProj)).toBe(compiledStdEntry);
    expect(resolveTriadStdNodeEntry(compiledProj)).toBe(compiledStdNodeEntry);

    const compiledApp = join(compiledProj, "compiled_app.ts");
    writeFileSync(
      compiledApp,
      `import { i32, requires, test, type i32 as I32, type Test } from "@kw4r3n/triad-core";
import { Json, STD_ORIGIN } from "@kw4r3n/triad-std";
import { createNodeStd } from "@kw4r3n/triad-std/node";

export function inc(x: I32): I32 {
  "use rt";
  requires(x >= 0 && x <= 100);
  return i32(x + i32(1));
}

test("compiled std + mutate fallback", (t: Test) => {
  t.eq(STD_ORIGIN, "project-local-std");
  const parsed = Json.parse<{ v: number }>('{ "v": 7 }');
  const v = parsed.kind === "ok" ? parsed.value.v : 0;
  const std = createNodeStd({ js: t.js(), args: ["compiled"] });
  t.eq(std.proc.args(), ["compiled"]);
  t.eq(inc(i32(v)), i32(8));
  t.eq(inc(i32(0)), i32(1));
  t.eq(inc(i32(100)), i32(101));
});
`,
      "utf8",
    );
    expect(checkFile(compiledApp).diagnostics).toEqual([]);
    const compiledTestRes = await runTestFile(compiledApp, { session: getSession(), backend: "c" });
    expect(compiledTestRes.diagnostics).toEqual([]);
    expect(compiledTestRes.results).toEqual([{ name: "compiled std + mutate fallback", ok: true }]);

    const mutRes = await mutateFile(compiledApp, { session: getSession() });
    expect(mutRes.diagnostics).toEqual([]);
    expect(mutRes.summary.total).toBeGreaterThan(0);
    expect(mutRes.summary.killed).toBe(mutRes.summary.total);
  }, 30_000);
});

describe("Stage 5A Slice 5A-3: HostCaps, Node --mode=app, Browser --mode=app rejection, and triad run", () => {
  test("build --target=node --mode=app validates main signature cleanly (E2014)", async () => {
    const dir = makeTempDir("triad-app-validate-");
    writeStrictConfig(dir, {
      paths: {
        "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY],
        "@kw4r3n/triad-std": [BUNDLED_STD_ENTRY],
        "@kw4r3n/triad-std/node": [BUNDLED_STD_NODE_TYPES],
      },
    });

    const badCases: readonly { readonly name: string; readonly code: string }[] = [
      {
        name: "missing_main.ts",
        code: `export function helper(): number { return 1; }\n`,
      },
      {
        name: "type_only_main.ts",
        code: `export type main = () => void;\n`,
      },
      {
        name: "non_callable_main.ts",
        code: `export const main = 42;\n`,
      },
      {
        name: "class_main.ts",
        code: `export class main {}\n`,
      },
      {
        name: "wrong_param_type.ts",
        code: `export function main(x: string): void { void x; }\n`,
      },
      {
        name: "required_ffi_param.ts",
        code: `import type { Ffi } from "@kw4r3n/triad-core";\nexport function main(host: { readonly ffi: Ffi }): void { void host; }\n`,
      },
      {
        name: "two_params.ts",
        code: `import type { HostCaps } from "@kw4r3n/triad-core";\nexport function main(a: HostCaps, b: number): void { void a; void b; }\n`,
      },
      {
        name: "wrong_return_string.ts",
        code: `export function main(): string { return "nope"; }\n`,
      },
      {
        name: "wrong_async_return.ts",
        code: `export async function main(): Promise<string> { return "nope"; }\n`,
      },
      {
        name: "generic_main.ts",
        code: `export function main<T extends string>(x: T): void { void x; }\n`,
      },
      {
        name: "fallback_unknown_prop.ts",
        code: `export function main(host: { readonly nope: number }): void { void host; }\n`,
      },
      {
        name: "fallback_mutable_args.ts",
        code: `export function main(host: { readonly args: string[] }): void { void host; }\n`,
      },
    ];

    for (const bc of badCases) {
      const f = join(dir, bc.name);
      writeFileSync(f, bc.code, "utf8");
      const outDir = join(dir, `out_${bc.name}`);
      const res = await buildProject({
        entryFile: f,
        outDir,
        target: "node",
        mode: "app",
        session: getSession(),
      });
      expect(
        res.diagnostics.some((d) => d.severity === "error" && d.code === "E2014"),
        `${bc.name}: expected E2014, got ${JSON.stringify(res.diagnostics)}`,
      ).toBe(true);
      expect(res.outputs).toEqual([]);
      expect(existsSync(join(outDir, "app.js"))).toBe(false);
    }

    // Valid main signatures without importing @kw4r3n/triad-core
    const validCases = [
      {
        name: "args_only.ts",
        code: `export function main(host: { readonly args: readonly string[] }): number { return host.args.length; }\n`,
      },
      {
        name: "zero_param_void.ts",
        code: `export function main(): void {}\n`,
      },
      {
        name: "zero_param_async.ts",
        code: `export async function main(): Promise<void> {}\n`,
      },
      {
        name: "arrow_js_args.ts",
        code: `import type { Js } from "@kw4r3n/triad-core";\nexport const main = (host: { readonly js: Js; readonly args: readonly string[] }): number => { return host.js.try(() => host.args.length).kind === "ok" ? 0 : 1; };\n`,
      },
    ];
    for (const vc of validCases) {
      const okFile = join(dir, vc.name);
      writeFileSync(okFile, vc.code, "utf8");
      const okOut = join(dir, `out_${vc.name}`);
      const okRes = await buildProject({
        entryFile: okFile,
        outDir: okOut,
        target: "node",
        mode: "app",
        session: getSession(),
      });
      expect(okRes.diagnostics, vc.name).toEqual([]);
      expect(existsSync(join(okOut, "app.js"))).toBe(true);
    }
  }, 30_000);

  test("build --target=node --mode=app emits executable app.js runnable without node_modules (args, exitCode, async, Spawn/native, symlink, Trap & stop())", async () => {
    const dir = makeTempDir("triad-app-exec-");
    const appSrc = join(dir, "my_app.ts");
    writeFileSync(
      appSrc,
      `import {
  Vec,
  i32,
  requires,
  trap,
  type Alloc,
  type HostCaps,
  type Port,
  type i32 as I32,
  type u8 as U8,
} from "@kw4r3n/triad-core";
import { Json } from "@kw4r3n/triad-std";
import { createNodeStd } from "@kw4r3n/triad-std/node";

export function doubleStrict(alloc: Alloc, n: I32): I32 {
  "use owned";
  requires(n >= 0);
  const v = Vec.create<I32>(alloc, 2);
  v.push(i32(10));
  v.push(i32(n * i32(2)));
  return v.get(1);
}

export function makeEmptyU8Vec(alloc: Alloc): Vec<U8> {
  "use owned";
  return Vec.create<U8>(alloc, 0);
}

export function roundtripBytes(alloc: Alloc, input: Uint8Array): Uint8Array {
  using v = makeEmptyU8Vec(alloc);
  v.extendFromBytes(input);
  return v.toBytes();
}

export async function workerDouble(port: Port<number, number>, x: number): Promise<void> {
  await Promise.resolve();
  port.send(x * 2);
}

export async function main(host: HostCaps): Promise<number> {
  const std = createNodeStd(host);
  const mode = host.args[0] ?? "ok";
  if (mode === "trap") {
    trap("T006", "explicit main trap");
  }
  if (mode === "native-trap") {
    return doubleStrict(host.alloc, i32(-1));
  }
  if (mode === "worker-trap") {
    const p = host.spawn.isolate(workerDouble, 5);
    void p;
    trap("T006", "trap after spawn");
  }
  const rt = roundtripBytes(host.alloc, new Uint8Array([1, 2, 3]));
  const doubled = doubleStrict(host.alloc, i32(11));
  const p = host.spawn.isolate(workerDouble, 21);
  const got = (await p.recv()) ?? -1;
  p.close();
  const payload = Json.stringify({
    args: std.proc.args(),
    doubled,
    bytes: [...rt],
    got,
    hasFfi: host.ffi !== undefined,
  });
  const jsOut = host.js.try(() => (payload.kind === "ok" ? payload.value : "err"));
  std.log.info(jsOut.kind === "ok" ? jsOut.value : jsOut.error.message);
  if (mode === "code7") return 7;
  return 0;
}
`,
      "utf8",
    );

    const outDir = join(dir, "dist-c");
    const built = await buildProject({
      entryFile: appSrc,
      outDir,
      target: "node",
      backend: "c",
      mode: "app",
      session: getSession(),
    });
    expect(built.diagnostics).toEqual([]);
    const appPath = join(outDir, "app.js");
    expect(readFileSync(appPath, "utf8").startsWith("#!/usr/bin/env node\n")).toBe(true);
    if (process.platform !== "win32") {
      expect((statSync(appPath).mode & 0o111) !== 0).toBe(true);
    }

    // Copy dist-c to a completely isolated directory with NO ancestor node_modules to verify zero node_modules dependency!
    const isolatedRoot = makeTempDir("triad-no-nm-");
    const isoDist = join(isolatedRoot, "app-bundle");
    cpSync(outDir, isoDist, { recursive: true });
    const isoApp = join(isoDist, "app.js");

    // 1. Direct shebang execution via symlink & args (POSIX) / node invocation (cross-platform)
    if (process.platform !== "win32") {
      const symApp = join(isolatedRoot, "cli-link");
      symlinkSync(isoApp, symApp);
      const okExec = spawnSync(symApp, ["hello", "--flag"], {
        cwd: isolatedRoot,
        encoding: "utf8",
      });
      expect(okExec.status).toBe(0);
      expect(okExec.stderr).toBe("");
      expect(JSON.parse(okExec.stdout.trim())).toEqual({
        args: ["hello", "--flag"],
        doubled: 22,
        bytes: [1, 2, 3],
        got: 42,
        hasFfi: true,
      });
    } else {
      const okExec = spawnSync(process.execPath, [isoApp, "hello", "--flag"], {
        cwd: isolatedRoot,
        encoding: "utf8",
      });
      expect(okExec.status).toBe(0);
      expect(okExec.stderr).toBe("");
      expect(JSON.parse(okExec.stdout.trim())).toEqual({
        args: ["hello", "--flag"],
        doubled: 22,
        bytes: [1, 2, 3],
        got: 42,
        hasFfi: true,
      });
    }

    // 2. Numeric exitCode return
    const code7Exec = spawnSync(process.execPath, [isoApp, "code7"], {
      cwd: isolatedRoot,
      encoding: "utf8",
    });
    expect(code7Exec.status).toBe(7);

    // 3. Unhandled Trap (JS and native T004) + stop() cleanup with spawned worker
    const trapExec = spawnSync(process.execPath, [isoApp, "trap"], {
      cwd: isolatedRoot,
      encoding: "utf8",
    });
    expect(trapExec.status).toBe(1);
    expect(trapExec.stderr).toContain("T006: explicit main trap");

    const nativeTrapExec = spawnSync(process.execPath, [isoApp, "native-trap"], {
      cwd: isolatedRoot,
      encoding: "utf8",
    });
    expect(nativeTrapExec.status).toBe(1);
    expect(nativeTrapExec.stderr).toContain("T004");

    const workerTrapExec = spawnSync(process.execPath, [isoApp, "worker-trap"], {
      cwd: isolatedRoot,
      encoding: "utf8",
    });
    expect(workerTrapExec.status).toBe(1);
    expect(workerTrapExec.stderr).toContain("T006: trap after spawn");

    // 4. Importing app.js as a library still exposes `load` and `__triadWorkerRuntime` WITHOUT auto-running `main`
    const libMod = (await import(pathToFileURL(isoApp).href)) as {
      load: () => Promise<{
        exports: { main: (caps: unknown) => Promise<number> };
        createHostCaps: (args?: readonly string[]) => { args: readonly string[]; js: unknown; ffi?: unknown };
        stop: () => Promise<void>;
      }>;
      __triadWorkerRuntime: unknown;
    };
    expect(libMod.__triadWorkerRuntime).toBeDefined();
    const loaded = await libMod.load();
    try {
      const caps = loaded.createHostCaps(["via-load"]);
      expect(caps.args).toEqual(["via-load"]);
      expect(Object.isFrozen(caps.args)).toBe(true);
      expect(await loaded.exports.main(caps)).toBe(0);
    } finally {
      await loaded.stop();
    }

    // 5. Async main + void return -> exit 0, and worker trap in stop() overrides 0 -> exit 1
    const voidApp = join(dir, "void_app.ts");
    writeFileSync(
      voidApp,
      `import { trap, type HostCaps, type Port } from "@kw4r3n/triad-core";
export async function failingWorker(_p: Port<number, number>): Promise<void> {
  trap("T006", "unawaited worker boom");
}
export async function main(host: HostCaps): Promise<void> {
  if (host.args[0] === "unawaited-worker-trap") {
    const p = host.spawn.isolate(failingWorker);
    void p;
    return;
  }
  await Promise.resolve();
}
`,
      "utf8",
    );
    const voidOut = join(dir, "dist-void");
    const voidBuilt = await buildProject({
      entryFile: voidApp,
      outDir: voidOut,
      target: "node",
      backend: "wasm",
      mode: "app",
      session: getSession(),
    });
    expect(voidBuilt.diagnostics).toEqual([]);
    expect(spawnSync(process.execPath, [join(voidOut, "app.js")], { encoding: "utf8" }).status).toBe(0);
    const stopTrapRun = spawnSync(
      process.execPath,
      [join(voidOut, "app.js"), "unawaited-worker-trap"],
      { encoding: "utf8" },
    );
    expect(stopTrapRun.status).toBe(1);
    expect(stopTrapRun.stderr).toContain("T006: unawaited worker boom");
  }, 45_000);

  test("Browser createHostCaps includes js + frozen args, bundles @kw4r3n/triad-std, and rejects --mode=app and @kw4r3n/triad-std/node", async () => {
    const dir = makeTempDir("triad-browser-5a-");
    const okEntry = join(dir, "ok_browser.ts");
    writeFileSync(
      okEntry,
      `import { i32, type i32 as I32 } from "@kw4r3n/triad-core";
import { Json } from "@kw4r3n/triad-std";

export function inc(x: I32): I32 {
  "use rt";
  return i32(x + i32(1));
}

export function formatJson(n: I32): string {
  const res = Json.stringify({ next: inc(n) });
  return res.kind === "ok" ? res.value : "err";
}
`,
      "utf8",
    );

    // Browser --mode=app without `main` rejected with E2014 in buildProject, buildBrowserLibrary, and CLI
    const apiReject = await buildProject({
      entryFile: okEntry,
      outDir: join(dir, "bad-app-1"),
      target: "browser",
      mode: "app",
      session: getSession(),
    });
    expect(apiReject.outputs).toEqual([]);
    expect(apiReject.diagnostics.some((d) => d.code === "E2014")).toBe(true);

    const libReject = await buildBrowserLibrary({
      entryFile: okEntry,
      outDir: join(dir, "bad-app-2"),
      target: "browser",
      mode: "app",
      session: getSession(),
    });
    expect(libReject.outputs).toEqual([]);
    expect(libReject.diagnostics.some((d) => d.code === "E2014")).toBe(true);

    const cliReject = await runCli([
      "build",
      okEntry,
      "--target=browser",
      "--mode=app",
      "-o",
      join(dir, "bad-app-3"),
    ]);
    expect(cliReject.code).toBe(1);
    expect(cliReject.stdout).toContain("E2014");

    // Browser --mode=lib bundles @kw4r3n/triad-std cleanly and provides js + frozen args on createHostCaps()
    const okOut = join(dir, "dist-browser");
    const okBuilt = await buildProject({
      entryFile: okEntry,
      outDir: okOut,
      target: "browser",
      backend: "wasm",
      mode: "lib",
      session: getSession(),
    });
    expect(okBuilt.diagnostics).toEqual([]);
    const appText = readFileSync(join(okOut, "app.js"), "utf8");
    expect(appText).not.toContain('"@kw4r3n/triad-std"');
    expect(appText).not.toMatch(/["']node:/);

    const mod = (await import(pathToFileURL(join(okOut, "app.js")).href)) as {
      load: (opts?: { wasmBytes?: Uint8Array }) => Promise<{
        exports: { formatJson: (n: number) => string };
        createHostCaps: () => {
          alloc: unknown;
          spawn: unknown;
          js: { try: (fn: () => unknown) => { kind: string; value?: unknown; error?: { message: string } } };
          args: readonly string[];
        };
        stop: () => Promise<void>;
      }>;
    };
    const loaded = await mod.load({ wasmBytes: readFileSync(join(okOut, "module.wasm")) });
    try {
      const caps = loaded.createHostCaps();
      expect(caps.args).toEqual([]);
      expect(Object.isFrozen(caps.args)).toBe(true);
      expect(caps.js.try(() => 99)).toEqual({ kind: "ok", value: 99 });
      expect(caps.js.try(() => { throw new Error("boom"); }).kind).toBe("err");
      expect(loaded.exports.formatJson(41)).toBe('{"next":42}');
    } finally {
      await loaded.stop();
    }

    // Importing @kw4r3n/triad-std/node in browser build fails with E4009
    const badNodeStd = join(dir, "bad_node_std.ts");
    writeFileSync(
      badNodeStd,
      `import type { HostCaps } from "@kw4r3n/triad-core";
import { createNodeStd } from "@kw4r3n/triad-std/node";
export function useNode(h: HostCaps): string {
  return createNodeStd(h).proc.cwd();
}
`,
      "utf8",
    );
    const badBrowser = await buildProject({
      entryFile: badNodeStd,
      outDir: join(dir, "bad-node-std-out"),
      target: "browser",
      backend: "wasm",
      session: getSession(),
    });
    expect(badBrowser.outputs).toEqual([]);
    expect(badBrowser.diagnostics.some((d) => d.code === "E4009")).toBe(true);
  }, 30_000);

  test("triad run supports --json, -- arg passthrough, C/Wasm backends, --release/--strict, --timeout, cache reuse & --no-cache", async () => {
    const workDir = makeTempDir("triad-cli-run-");
    const helperFile = join(workDir, "math_helper.ts");
    const appFile = join(workDir, "cli_app.ts");
    writeFileSync(
      helperFile,
      `import { i32, requires, type i32 as I32 } from "@kw4r3n/triad-core";
export function safeAdd(a: I32, b: I32): I32 {
  "use rt";
  requires(a >= 0 && a <= 1000 && b >= 0 && b <= 1000);
  return i32(a + b);
}
`,
      "utf8",
    );
    writeFileSync(
      appFile,
      `import { i32, trap, type HostCaps } from "@kw4r3n/triad-core";
import { Json } from "@kw4r3n/triad-std";
import { createNodeStd } from "@kw4r3n/triad-std/node";
import { safeAdd } from "./math_helper.ts";

export async function main(host: HostCaps): Promise<number> {
  const std = createNodeStd(host);
  const mode = host.args[0] ?? "ok";
  if (mode === "trap") {
    trap("T006", "run trap test");
  }
  if (mode === "hang") {
    await std.clock.sleep(10_000);
  }
  const sum = safeAdd(i32(20), i32(22));
  const out = Json.stringify({
    sum,
    args: std.proc.args(),
    hasFfi: host.ffi !== undefined,
  });
  std.log.info(out.kind === "ok" ? out.value : out.error.message);
  if (mode === "exit9") {
    std.log.warn("custom stderr line");
    return 9;
  }
  return 0;
}
`,
      "utf8",
    );

    // 1. Normal mode (inherited stdio) + `--` arg passthrough (flags after `--` NOT parsed by triad!)
    const normalRun = runSubprocessCli(
      ["run", appFile, "--", "--help", "--json", "--unknown-flag", "-o", "nope"],
      workDir,
    );
    expect(normalRun.status).toBe(0);
    expect(normalRun.stderr).toBe("");
    expect(JSON.parse(normalRun.stdout.trim())).toEqual({
      sum: 42,
      args: ["--help", "--json", "--unknown-flag", "-o", "nope"],
      hasFfi: true,
    });

    // Verify cache dir created under `.triad-cache/run/<hash>` and reused on subsequent run with different `--` args
    const runCacheDir = join(workDir, ".triad-cache", "run");
    const cacheHashes = readdirSync(runCacheDir).filter((d) => !d.startsWith("."));
    expect(cacheHashes).toHaveLength(1);
    const cachedAppJs = join(runCacheDir, cacheHashes[0]!, "app.js");
    const st1 = lstatSync(cachedAppJs);

    // Run 2 (`--json` + different `--` args) -> reuses SAME cached `app.js` (same inode & mtime)!
    const jsonHit = runSubprocessCli(["run", "--json", appFile, "--", "exit9", "--extra"], workDir);
    expect(jsonHit.status).toBe(9);
    const st2 = lstatSync(cachedAppJs);
    expect(st2.ino).toBe(st1.ino);
    expect(st2.mtimeMs).toBe(st1.mtimeMs);
    const hitParsed = parseNdjson<{
      kind: string;
      exitCode: number;
      stdout: string;
      stderr: string;
      trap?: string;
    }>(jsonHit.stdout);
    expect(hitParsed).toHaveLength(1);
    expect(hitParsed[0]!.kind).toBe("run");
    expect(hitParsed[0]!.exitCode).toBe(9);
    expect(JSON.parse(hitParsed[0]!.stdout.trim())).toEqual({
      sum: 42,
      args: ["exit9", "--extra"],
      hasFfi: true,
    });
    expect(hitParsed[0]!.stderr).toContain("custom stderr line");
    expect(hitParsed[0]!.trap).toBeUndefined();

    // Run 3 with `--no-cache` -> rebuilds `app.js` (new inode / rebuilt directory)
    const noCacheRun = runSubprocessCli(["run", "--no-cache", "--json", appFile, "--", "ok"], workDir);
    expect(noCacheRun.status).toBe(0);
    const st3 = lstatSync(cachedAppJs);
    expect(st3.ino).not.toBe(st1.ino);

    // 2. Trap captured in `--json` mode
    const trapRun = runSubprocessCli(["run", "--json", appFile, "--", "trap"], workDir);
    expect(trapRun.status).toBe(1);
    const trapObj = JSON.parse(trapRun.stdout.trim()) as {
      kind: string;
      exitCode: number;
      trap?: string;
      stderr: string;
    };
    expect(trapObj.kind).toBe("run");
    expect(trapObj.exitCode).toBe(1);
    expect(trapObj.trap).toBe("T006");
    expect(trapObj.stderr).toContain("T006: run trap test");

    // 3. Wasm backend (`--backend=wasm`)
    const wasmRun = runSubprocessCli(["run", "--backend=wasm", "--json", appFile, "--", "w1"], workDir);
    expect(wasmRun.status).toBe(0);
    const wasmObj = JSON.parse(wasmRun.stdout.trim()) as { stdout: string };
    expect(JSON.parse(wasmObj.stdout.trim())).toEqual({
      sum: 42,
      args: ["w1"],
      hasFfi: false,
    });

    // 4. `--release` and `--release --strict`
    const relRun = runSubprocessCli(
      ["run", "--release", "--strict", "--json", appFile, "--", "rel"],
      workDir,
    );
    expect(relRun.status).toBe(0);
    const relObj = JSON.parse(relRun.stdout.trim()) as { stdout: string };
    expect(JSON.parse(relObj.stdout.trim())).toEqual({
      sum: 42,
      args: ["rel"],
      hasFfi: true,
    });

    // 5. Cache invalidation when imported helper changes
    const prevHashCount = readdirSync(runCacheDir).filter((d) => !d.startsWith(".")).length;
    writeFileSync(
      helperFile,
      `import { i32, requires, type i32 as I32 } from "@kw4r3n/triad-core";
export function safeAdd(a: I32, b: I32): I32 {
  "use rt";
  requires(a >= 0 && a <= 1000 && b >= 0 && b <= 1000);
  return i32(a + b + i32(1));
}
`,
      "utf8",
    );
    const editedRun = runSubprocessCli(["run", "--json", appFile, "--", "edited"], workDir);
    expect(editedRun.status).toBe(0);
    const editedObj = JSON.parse(editedRun.stdout.trim()) as { stdout: string };
    expect(JSON.parse(editedObj.stdout.trim())).toEqual({
      sum: 43,
      args: ["edited"],
      hasFfi: true,
    });
    const nextHashCount = readdirSync(runCacheDir).filter((d) => !d.startsWith(".")).length;
    expect(nextHashCount).toBe(prevHashCount + 1);

    // 5b. Cache invalidation when tsconfig.json or *.c.d.ts changes
    const tsconfigPath = join(workDir, "tsconfig.json");
    writeStrictConfig(workDir, {
      paths: {
        "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY],
        "@kw4r3n/triad-std": [BUNDLED_STD_ENTRY],
        "@kw4r3n/triad-std/node": [BUNDLED_STD_NODE_TYPES],
      },
    });
    const tsRun1 = runSubprocessCli(["run", "--json", appFile, "--", "ts1"], workDir);
    expect(tsRun1.status).toBe(0);
    const afterTsCount = readdirSync(runCacheDir).filter((d) => !d.startsWith(".")).length;
    expect(afterTsCount).toBe(nextHashCount + 1);

    writeFileSync(tsconfigPath, `${readFileSync(tsconfigPath, "utf8")}\n`, "utf8");
    const tsRun2 = runSubprocessCli(["run", "--json", appFile, "--", "ts2"], workDir);
    expect(tsRun2.status).toBe(0);
    const afterTsEditCount = readdirSync(runCacheDir).filter((d) => !d.startsWith(".")).length;
    expect(afterTsEditCount).toBe(afterTsCount + 1);

    const cdeclPath = join(workDir, "native_stub.c.d.ts");
    writeFileSync(cdeclPath, `export declare function triad_noop_stub(): void;\n`, "utf8");
    const cdeclRun = runSubprocessCli(["run", "--json", appFile, "--", "cdecl"], workDir);
    expect(cdeclRun.status).toBe(0);
    const afterCdeclCount = readdirSync(runCacheDir).filter((d) => !d.startsWith(".")).length;
    expect(afterCdeclCount).toBe(afterTsEditCount + 1);

    // 6. `--timeout=<ms>` kills hanging app cleanly
    const timeoutRun = runSubprocessCli(["run", "--timeout=120", "--json", appFile, "--", "hang"], workDir);
    expect(timeoutRun.status).not.toBe(0);
    const timeoutObj = JSON.parse(timeoutRun.stdout.trim()) as { kind: string; exitCode: number };
    expect(timeoutObj.kind).toBe("run");
    expect(timeoutObj.exitCode).not.toBe(0);

    // 7. CLI usage errors on `run` and verify `check -- --json` still treats `--json` as file arg
    expect((await runCli(["run"])).code).toBe(2);
    expect((await runCli(["run", "--backend=both", appFile])).code).toBe(2);
    expect((await runCli(["run", "--strict", appFile])).code).toBe(2);
    expect((await runCli(["run", "--target=browser", appFile])).code).toBe(2);
    expect((await runCli(["run", "--mode=app", appFile])).code).toBe(2);
    const checkDashDash = runSubprocessCli(["check", "--", "--json"], workDir);
    expect(checkDashDash.status).toBe(2);
    expect(checkDashDash.stderr).toContain("--json");

    // 8. `triad run` compile error (`E2014`) emits diagnostic and exits 1
    const badRunEntry = join(workDir, "no_main.ts");
    writeFileSync(badRunEntry, `export const notMain = 1;\n`, "utf8");
    const badRun = runSubprocessCli(["run", "--json", badRunEntry], workDir);
    expect(badRun.status).toBe(1);
    expect(badRun.stdout).toContain('"E2014"');
  }, 60_000);

  test("triad run cache invalidates on transitive @kw4r3n/triad-* & local-other edits, prunes .triad-cache/run, and avoids loading ts-host/esbuild on warm hit", async () => {
    const workDir = makeTempDir("triad-run-cache-trans-");
    const coreDir = join(workDir, "node_modules", "@kw4r3n", "triad-core");
    const stdDir = join(workDir, "node_modules", "@kw4r3n", "triad-std");
    const coreSrcDir = dirname(BUNDLED_CORE_ENTRY);
    const stdSrcDir = dirname(BUNDLED_STD_ENTRY);

    mkdirSync(join(coreDir, "src"), { recursive: true });
    writeFileSync(
      join(coreDir, "package.json"),
      JSON.stringify({
        name: "@kw4r3n/triad-core",
        type: "module",
        exports: { ".": "./src/index.ts", "./internal": "./src/internal.ts" },
      }),
      "utf8",
    );
    for (const f of readdirSync(coreSrcDir).filter((x) => x.endsWith(".ts"))) {
      writeFileSync(join(coreDir, "src", f), readFileSync(join(coreSrcDir, f), "utf8"), "utf8");
    }

    mkdirSync(join(stdDir, "src"), { recursive: true });
    writeFileSync(
      join(stdDir, "package.json"),
      JSON.stringify({
        name: "@kw4r3n/triad-std",
        type: "module",
        exports: {
          ".": "./src/index.ts",
          "./node": { types: "./src/node.d.ts", default: "./src/node.ts" },
        },
      }),
      "utf8",
    );
    for (const f of readdirSync(stdSrcDir).filter((name) => name.endsWith(".ts"))) {
      writeFileSync(join(stdDir, "src", f), readFileSync(join(stdSrcDir, f), "utf8"), "utf8");
    }

    const helperBPath = join(workDir, "helper_b.mjs");
    const helperAPath = join(workDir, "helper_a.mjs");
    const helperADts = join(workDir, "helper_a.d.mts");
    writeFileSync(helperBPath, `export const TAG = "b-v1";\n`, "utf8");
    writeFileSync(helperAPath, `import { TAG } from "./helper_b.mjs";\nexport function getTag() { return TAG; }\n`, "utf8");
    writeFileSync(helperADts, `export function getTag(): string;\n`, "utf8");

    const appFile = join(workDir, "app.ts");
    const writeApp = (ver: string): void => {
      writeFileSync(
        appFile,
        `import type { HostCaps } from "@kw4r3n/triad-core";
import { Json } from "@kw4r3n/triad-std";
import { createNodeStd } from "@kw4r3n/triad-std/node";
import { getTag } from "./helper_a.mjs";

export function main(host: HostCaps): number {
  const std = createNodeStd(host);
  const res = Json.stringify({ ver: ${JSON.stringify(ver)}, tag: getTag() });
  std.log.info(res.kind === "ok" ? res.value : "err");
  return 0;
}
`,
        "utf8",
      );
    };
    writeApp("app-v1");

    // 1. Cold run
    const r1 = runSubprocessCli(["run", "--json", appFile], workDir);
    expect(r1.status, r1.stderr).toBe(0);
    const out1 = JSON.parse(r1.stdout.trim()) as { stdout: string };
    expect(JSON.parse(out1.stdout.trim())).toEqual({ ver: "app-v1", tag: "b-v1" });

    // 2. Warm hit does NOT import ts-host / typescript/unstable / build-browser / esbuild / smt
    const probeScript = `
import { registerHooks } from "node:module";
import { pathToFileURL } from "node:url";

const loaded = new Set();
registerHooks({
  resolve(specifier, context, nextResolve) {
    const res = nextResolve(specifier, context);
    loaded.add(res.url);
    return res;
  },
});

const cli = await import(pathToFileURL(process.argv[2]).href);
let stdout = "";
let stderr = "";
const code = await cli.main(["run", "--json", process.argv[3]], (s) => { stdout += s; }, (s) => { stderr += s; });
process.stdout.write(JSON.stringify({ code, stdout, stderr, loaded: [...loaded] }));
`;
    const warmProbe = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", probeScript, "probe", CLI_PATH, appFile],
      { cwd: workDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    expect(warmProbe.status, warmProbe.stderr).toBe(0);
    const warmParsed = JSON.parse(warmProbe.stdout) as {
      code: number;
      stdout: string;
      loaded: string[];
    };
    expect(warmParsed.code).toBe(0);
    expect(JSON.parse((JSON.parse(warmParsed.stdout.trim()) as { stdout: string }).stdout.trim())).toEqual({
      ver: "app-v1",
      tag: "b-v1",
    });
    const heavyPattern =
      /(?:ts-host|overlay|prove|mutate|smt|build-browser|build-node|test-runner|query|mcp|native|wasm-build)\.ts$|esbuild|z3-solver|typescript\/unstable/;
    expect(warmParsed.loaded.filter((u) => heavyPattern.test(u))).toEqual([]);

    // 3. Edit ONLY transitive `@kw4r3n/triad-std/src/json.ts` (NOT `index.ts`) -> cache MUST invalidate
    const stdJsonPath = join(stdDir, "src", "json.ts");
    const origJsonSrc = readFileSync(stdJsonPath, "utf8");
    const patchedJsonSrc = origJsonSrc.replace(
      "Result.ok(text)",
      `Result.ok(text.replace('"app-v1"', '"std-json-v2"'))`,
    );
    expect(patchedJsonSrc).not.toBe(origJsonSrc);
    writeFileSync(stdJsonPath, patchedJsonSrc, "utf8");
    const r2 = runSubprocessCli(["run", "--json", appFile], workDir);
    expect(r2.status, r2.stderr).toBe(0);
    const out2 = JSON.parse(r2.stdout.trim()) as { stdout: string };
    expect(JSON.parse(out2.stdout.trim())).toEqual({ ver: "std-json-v2", tag: "b-v1" });

    // 4. Edit ONLY transitive local-other `helper_b.mjs` (imported by `helper_a.mjs`) -> cache MUST invalidate
    writeFileSync(helperBPath, `export const TAG = "b-v2";\n`, "utf8");
    const r3 = runSubprocessCli(["run", "--json", appFile], workDir);
    expect(r3.status, r3.stderr).toBe(0);
    const out3 = JSON.parse(r3.stdout.trim()) as { stdout: string };
    expect(JSON.parse(out3.stdout.trim())).toEqual({ ver: "std-json-v2", tag: "b-v2" });

    // 5. `.triad-cache/run` prunes old/excess cache dirs on cache miss while preserving keepName & recent `.tmp-*`
    const runCacheDir = join(workDir, ".triad-cache", "run");
    const nowSec = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 70; i++) {
      const dummy = join(runCacheDir, `old_dummy_${String(i).padStart(2, "0")}`);
      mkdirSync(dummy, { recursive: true });
      const ts = nowSec - 10_000 + i;
      utimesSync(dummy, ts, ts);
    }
    const staleTmp = join(runCacheDir, ".tmp-stale-orphan");
    mkdirSync(staleTmp, { recursive: true });
    utimesSync(staleTmp, nowSec - 8 * 86_400, nowSec - 8 * 86_400);
    const recentTmp = join(runCacheDir, ".tmp-inflight-recent");
    mkdirSync(recentTmp, { recursive: true });

    writeApp("app-v3-prune");
    const r4 = runSubprocessCli(["run", "--json", appFile], workDir);
    expect(r4.status, r4.stderr).toBe(0);
    const out4 = JSON.parse(r4.stdout.trim()) as { stdout: string };
    expect(JSON.parse(out4.stdout.trim())).toEqual({ ver: "app-v3-prune", tag: "b-v2" });

    const remaining = readdirSync(runCacheDir);
    expect(remaining.length).toBeLessThanOrEqual(64);
    expect(existsSync(join(runCacheDir, "old_dummy_00"))).toBe(false);
    expect(existsSync(staleTmp)).toBe(false);
    expect(existsSync(recentTmp)).toBe(true);
  }, 60_000);

  test.skipIf(!findCFfiTestToolchain())(
    "Step 2: triad run cache invalidates on C FFI header edit, static library rebuild, and PKG_CONFIG_PATH switch",
    () => {
      const tc = findCFfiTestToolchain()!;
      const workDir = makeTempDir("triad-run-cffi-cache-");
      writeStrictConfig(workDir, {
        paths: {
          "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY],
          "@kw4r3n/triad-std": [BUNDLED_STD_ENTRY],
          "@kw4r3n/triad-std/node": [BUNDLED_STD_NODE_TYPES],
        },
      });

      const buildShimPkg = (pkgDir: string, bias: number, fnVal: number): void => {
        mkdirSync(pkgDir, { recursive: true });
        const normDir = pkgDir.replace(/\\/g, "/");
        writeFileSync(
          join(pkgDir, "runcacheshim.h"),
          `#ifndef RUN_CACHE_SHIM_H\n#define RUN_CACHE_SHIM_H\n#include <stdint.h>\n#define SHIM_BIAS ${bias}\nint32_t rc_shim_val(void);\n#endif\n`,
          "utf8",
        );
        const cFile = join(pkgDir, "runcacheshim.c");
        const objFile = join(pkgDir, "runcacheshim.o");
        const libFile = join(pkgDir, "libruncacheshim.a");
        writeFileSync(
          cFile,
          `#include "runcacheshim.h"\nint32_t rc_shim_val(void) { return ${fnVal}; }\n`,
          "utf8",
        );
        execFileSync(tc.cc, ["-c", "-O2", "-fPIC", cFile, "-o", objFile], { stdio: "pipe" });
        rmSync(libFile, { force: true });
        execFileSync(tc.ar, ["rcs", libFile, objFile], { stdio: "pipe" });
        writeFileSync(
          join(pkgDir, "runcacheshim.pc"),
          `Name: runcacheshim\nDescription: test\nVersion: 1.0.0\nCflags: -I${normDir}\nLibs: -L${normDir} -lruncacheshim\n`,
          "utf8",
        );
      };

      const pc1 = join(workDir, "pc1");
      const pc2 = join(workDir, "pc2");
      buildShimPkg(pc1, 10, 101);
      buildShimPkg(pc2, 3, 300);

      writeFileSync(
        join(workDir, "shim.c.d.ts"),
        `declare module "c:runcacheshim:runcacheshim.h" {
  import type { Ffi, i32 } from "@kw4r3n/triad-core";
  export const SHIM_BIAS: i32;
  export function rc_shim_val(ffi: Ffi): i32;
}
`,
        "utf8",
      );
      const appFile = join(workDir, "app.ts");
      writeFileSync(
        appFile,
        `import { i32, type Ffi, type HostCaps, type i32 as I32 } from "@kw4r3n/triad-core";
import { createNodeStd } from "@kw4r3n/triad-std/node";
import { SHIM_BIAS, rc_shim_val } from "c:runcacheshim:runcacheshim.h";

function readCombined(ffi: Ffi): I32 {
  "use owned";
  "use unsafe";
  return rc_shim_val(ffi) + SHIM_BIAS;
}

export function main(host: HostCaps): number {
  const std = createNodeStd(host);
  if (host.ffi === undefined) return 1;
  const v = readCombined(host.ffi);
  std.log.info(\`val=\${v}\`);
  return 0;
}
`,
        "utf8",
      );

      // 1. Cold run with pc1 -> 101 + 10 = 111
      const r1 = runSubprocessCli(["run", "--json", appFile], workDir, { PKG_CONFIG_PATH: pc1 });
      expect(r1.status, `${r1.stdout}\n${r1.stderr}`).toBe(0);
      expect((JSON.parse(r1.stdout.trim()) as { stdout: string }).stdout.trim()).toBe("val=111");

      // 2. Warm hit with pc1 preserves cached app.js inode/mtime
      const runCacheDir = join(workDir, ".triad-cache", "run");
      const hashes1 = readdirSync(runCacheDir).filter((d) => !d.startsWith("."));
      expect(hashes1).toHaveLength(1);
      const appJs1 = join(runCacheDir, hashes1[0]!, "app.js");
      const st1 = lstatSync(appJs1);
      const r1Warm = runSubprocessCli(["run", "--json", appFile], workDir, { PKG_CONFIG_PATH: pc1 });
      expect(r1Warm.status, r1Warm.stderr).toBe(0);
      expect(lstatSync(appJs1).mtimeMs).toBe(st1.mtimeMs);

      // 3. Edit ONLY pc1/runcacheshim.h -> cache invalidates -> 101 + 20 = 121
      writeFileSync(
        join(pc1, "runcacheshim.h"),
        `#ifndef RUN_CACHE_SHIM_H\n#define RUN_CACHE_SHIM_H\n#include <stdint.h>\n#define SHIM_BIAS 20\nint32_t rc_shim_val(void);\n#endif\n`,
        "utf8",
      );
      const r2 = runSubprocessCli(["run", "--json", appFile], workDir, { PKG_CONFIG_PATH: pc1 });
      expect(r2.status, r2.stderr).toBe(0);
      expect((JSON.parse(r2.stdout.trim()) as { stdout: string }).stdout.trim()).toBe("val=121");

      // 4. Rebuild ONLY pc1/libruncacheshim.a (without touching header/.ts/.c.d.ts) -> cache invalidates -> 200 + 20 = 220
      const cFile1 = join(pc1, "runcacheshim.c");
      const objFile1 = join(pc1, "runcacheshim.o");
      const libFile1 = join(pc1, "libruncacheshim.a");
      writeFileSync(
        cFile1,
        `#include "runcacheshim.h"\nint32_t rc_shim_val(void) { return 200; }\n`,
        "utf8",
      );
      execFileSync(tc.cc, ["-c", "-O2", "-fPIC", cFile1, "-o", objFile1], { stdio: "pipe" });
      rmSync(libFile1, { force: true });
      execFileSync(tc.ar, ["rcs", libFile1, objFile1], { stdio: "pipe" });
      const futureTime = new Date(Date.now() + 2_000);
      utimesSync(libFile1, futureTime, futureTime);
      const r3 = runSubprocessCli(["run", "--json", appFile], workDir, { PKG_CONFIG_PATH: pc1 });
      expect(r3.status, r3.stderr).toBe(0);
      expect((JSON.parse(r3.stdout.trim()) as { stdout: string }).stdout.trim()).toBe("val=220");

      // 5. Switch PKG_CONFIG_PATH to pc2 -> cache invalidates -> 300 + 3 = 303
      const r4 = runSubprocessCli(["run", "--json", appFile], workDir, { PKG_CONFIG_PATH: pc2 });
      expect(r4.status, r4.stderr).toBe(0);
      expect((JSON.parse(r4.stdout.trim()) as { stdout: string }).stdout.trim()).toBe("val=303");
    },
    60_000,
  );
});
