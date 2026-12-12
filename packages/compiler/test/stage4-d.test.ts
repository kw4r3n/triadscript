import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test } from "vitest";
import {
  BUNDLED_CORE_ENTRY,
  DIAGNOSTIC_CATALOG,
  MCP_RESOURCES,
  MCP_TOOLS,
  checkFile,
  checkFiles,
  clearHeaderCheckCache,
  createTsSession,
  proveFile,
  queryFile,
  serveMcp,
  shutdownSmt,
} from "../src/index.ts";
import { safeRealpath } from "../src/ts-host.ts";
import { CLI_PATH, createTempDirFactory, runCli, writeStrictConfig } from "./helpers.ts";

const makeTempDir = createTempDirFactory("triad-4d-");
const origPkgConfigPath = process.env.PKG_CONFIG_PATH;

function makeFakeCPkg(
  dir: string,
  pkgName = "triad_4d_pkg",
  headerName = "triad4d.h",
  extraDecls = "",
): { readonly pcDir: string; readonly incDir: string } {
  const incDir = join(dir, "include");
  const pcDir = join(dir, "pkgconfig");
  mkdirSync(incDir, { recursive: true });
  mkdirSync(pcDir, { recursive: true });
  writeFileSync(
    join(incDir, headerName),
    `#ifndef TRIAD4D_H
#define TRIAD4D_H
#include <stdint.h>
int32_t triad4d_add(int32_t a, int32_t b);
${extraDecls}
#endif
`,
  );
  writeFileSync(
    join(pcDir, `${pkgName}.pc`),
    `Name: ${pkgName}
Description: Fake C package for Stage 4D tests
Version: 1.0.0
Cflags: -I${incDir.replaceAll("\\", "/")}
Libs:
`,
  );
  return { pcDir, incDir };
}

function makeFakeNoisyCPkg(dir: string): { readonly pcDir: string; readonly headerPath: string } {
  const incDir = join(dir, "noisy-inc");
  const pcDir = join(dir, "noisy-pc");
  mkdirSync(incDir, { recursive: true });
  mkdirSync(pcDir, { recursive: true });
  const headerPath = join(incDir, "noisy4d.h");
  writeFileSync(
    headerPath,
    `#ifndef NOISY4D_H
#define NOISY4D_H
#include <stdio.h>
#include <stdint.h>
static inline int32_t noisy_emit(int32_t x) {
  printf("NATIVE_STDOUT_NOISE_%d\\n", x);
  fflush(stdout);
  return x + 1;
}
#endif
`,
  );
  writeFileSync(
    join(pcDir, "triad_noisy_4d.pc"),
    `Name: triad_noisy_4d
Description: Noisy inline stdout header
Version: 1.0.0
Cflags: -I${incDir.replaceAll("\\", "/")}
Libs:
`,
  );
  return { pcDir, headerPath };
}

afterEach(async () => {
  if (origPkgConfigPath === undefined) delete process.env.PKG_CONFIG_PATH;
  else process.env.PKG_CONFIG_PATH = origPkgConfigPath;
  clearHeaderCheckCache();
  await shutdownSmt();
});

describe("Stage 4 Slice 4D: TsHostSession overlays & thin triad mcp stdio JSON-RPC 2.0", () => {
  test("TsHostSession overlays: existing file, unsaved new file in real tsconfig.json & virtual projects, *.c.d.ts, tsconfig.json E7003, and clearOverlays restoration", () => {
    const dir = makeTempDir("triad-4d-session-");
    const pkg = makeFakeCPkg(dir);
    process.env.PKG_CONFIG_PATH = pkg.pcDir;

    // 1. Real tsconfig.json project: existing file overlay + unsaved new subdirectory file overlay + *.c.d.ts overlay + tsconfig.json E7003 overlay
    const realProj = join(dir, "real-proj");
    mkdirSync(realProj, { recursive: true });
    const cfgPath = join(realProj, "tsconfig.json");
    writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          compilerOptions: {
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
            paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] },
          },
          include: ["./**/*.ts", "./**/*.c.d.ts"],
        },
        null,
        2,
      ),
    );
    const mainFile = join(realProj, "main.ts");
    writeFileSync(
      mainFile,
      `import type { i32 } from "@kw4r3n/triad-core";
export function base(x: i32): i32 {
  "use rt";
  return x + 1;
}
`,
    );

    const session = createTsSession(realProj);
    try {
      // Initial disk check
      expect(checkFile(mainFile, { session }).diagnostics).toEqual([]);

      // Existing file overlay introduces E1001, then clearOverlays restores clean disk file
      session.setOverlays(
        new Map([
          [
            mainFile,
            `import type { i32 } from "@kw4r3n/triad-core";
export function base(x: i32): i32 {
  var bad = x;
  return bad;
}
`,
          ],
        ]),
      );
      expect(session.hasOverlay(mainFile)).toBe(true);
      expect(session.readOverlay(mainFile)).toContain("var bad");
      const badCheck = checkFile(mainFile, { session });
      expect(badCheck.diagnostics.some((d) => d.code === "E1001")).toBe(true);

      session.clearOverlays([mainFile]);
      expect(session.hasOverlay(mainFile)).toBe(false);
      expect(session.readOverlay(mainFile)).toBeUndefined();
      expect(checkFile(mainFile, { session }).diagnostics).toEqual([]);

      // Unsaved NEW .ts file in a virtual-only subdirectory + *.c.d.ts overlay under already-open real tsconfig.json
      const newSubFile = join(realProj, "sub", "helper.ts");
      const newCDecl = join(realProj, "sub", "triad4d.c.d.ts");
      session.setOverlays(
        new Map([
          [
            newCDecl,
            `declare module "c:triad_4d_pkg:triad4d.h" {
  import type { Ffi, i32 } from "@kw4r3n/triad-core";
  export function triad4d_add(ffi: Ffi, a: i32, b: i32): i32;
}
`,
          ],
          [
            newSubFile,
            `import { triad4d_add } from "c:triad_4d_pkg:triad4d.h";
import type { Ffi, i32 } from "@kw4r3n/triad-core";
export function callC(ffi: Ffi, a: i32, b: i32): i32 {
  "use owned";
  "use unsafe";
  return triad4d_add(ffi, a, b);
}
`,
          ],
          [
            mainFile,
            `import { callC } from "./sub/helper.ts";
import type { Ffi, i32 } from "@kw4r3n/triad-core";
export function useHelper(ffi: Ffi, x: i32): i32 {
  "use owned";
  "use unsafe";
  return callC(ffi, x, 1);
}
`,
          ],
        ]),
      );
      const multiRealRes = checkFiles([mainFile, newSubFile], { session });
      expect(multiRealRes.diagnostics).toEqual([]);

      // Clear overlays: unsaved new files must vanish cleanly
      session.clearOverlays();
      writeFileSync(
        mainFile,
        `import { callC } from "./sub/helper.ts";
export function useHelper(x: number): number { return callC(x, 1); }
`,
      );
      session.invalidateFiles([mainFile]);
      const afterClear = checkFile(mainFile, { session });
      expect(afterClear.diagnostics.some((d) => d.code === "TS2307")).toBe(true);

      // Restore clean mainFile
      writeFileSync(
        mainFile,
        `import type { i32 } from "@kw4r3n/triad-core";
export function base(x: i32): i32 {
  "use rt";
  return x + 1;
}
`,
      );
      session.invalidateFiles([mainFile]);
      expect(checkFile(mainFile, { session }).diagnostics).toEqual([]);

      // Overlaying tsconfig.json must NOT skip validateTsConfig (`E7003`)
      session.setOverlays(
        new Map([
          [
            cfgPath,
            JSON.stringify({
              compilerOptions: {
                target: "ES2024",
                lib: ["ES2024", "ESNext.Disposable"],
                strict: false,
                noUncheckedIndexedAccess: true,
                exactOptionalPropertyTypes: true,
                types: [],
                paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] },
              },
              include: ["./**/*.ts"],
            }),
          ],
        ]),
      );
      const badCfgRes = checkFile(mainFile, { session });
      expect(badCfgRes.diagnostics.some((d) => d.code === "E7003")).toBe(true);
      session.clearOverlays([cfgPath]);
      expect(checkFile(mainFile, { session }).diagnostics).toEqual([]);

      // 2. Virtual project (NO tsconfig.json): unsaved new .ts import graph + *.c.d.ts overlay + cleanup
      const virtDir = join(dir, "virt-proj");
      mkdirSync(virtDir, { recursive: true });
      const virtEntry = join(virtDir, "entry.ts");
      const virtSub = join(virtDir, "nested", "dep.ts");
      const virtCDecl = join(virtDir, "nested", "triad4d.c.d.ts");
      session.setOverlays(
        new Map([
          [
            virtCDecl,
            `declare module "c:triad_4d_pkg:triad4d.h" {
  import type { Ffi, i32 } from "@kw4r3n/triad-core";
  export function triad4d_add(ffi: Ffi, a: i32, b: i32): i32;
}
`,
          ],
          [
            virtSub,
            `import { triad4d_add } from "c:triad_4d_pkg:triad4d.h";
import type { Ffi, i32 } from "@kw4r3n/triad-core";
export function depAdd(ffi: Ffi, a: i32, b: i32): i32 {
  "use owned";
  "use unsafe";
  return triad4d_add(ffi, a, b);
}
`,
          ],
          [
            virtEntry,
            `import { depAdd } from "./nested/dep.ts";
import type { Ffi, i32 } from "@kw4r3n/triad-core";
export function run(ffi: Ffi, x: i32): i32 {
  "use owned";
  "use unsafe";
  return depAdd(ffi, x, 2);
}
`,
          ],
        ]),
      );
      expect(checkFile(virtEntry, { session }).diagnostics).toEqual([]);
      const qVirt = queryFile(virtEntry, { session });
      expect(qVirt.diagnostics).toEqual([]);
      expect(qVirt.symbols.find((s) => s.name === "run")).toMatchObject({
        kind: "function",
        layer: "strict",
        unsafe: true,
      });

      // Removing nested dep.ts overlay leaves virtEntry failing with TS2307
      session.clearOverlays([virtSub]);
      expect(checkFile(virtEntry, { session }).diagnostics.some((d) => d.code === "TS2307")).toBe(true);
      session.clearOverlays();
    } finally {
      session.close();
    }
  });

  test("Multi-file proveFile(..., { all: true, session }) resolves unsaved overlaid imports under symlinked directories", async () => {
    const dir = makeTempDir("triad-4d-prove-sym-");
    const realDir = join(dir, "real");
    const linkDir = join(dir, "link");
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, linkDir, process.platform === "win32" ? "junction" : undefined);
    writeStrictConfig(realDir, { paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] } });

    const depReal = join(realDir, "dep.ts");
    const entryLink = join(linkDir, "entry.ts");
    expect(safeRealpath(entryLink)).toBe(join(safeRealpath(realDir), "entry.ts"));

    const session = createTsSession();
    try {
      session.setOverlays(
        new Map([
          [
            depReal,
            `import { requires, type i32 } from "@kw4r3n/triad-core";
export function safeInc(x: i32): i32 {
  "use rt";
  requires(x >= 0 && x < 100);
  return x + 1;
}
`,
          ],
          [
            entryLink,
            `import { safeInc } from "./dep.ts";
import { type i32 } from "@kw4r3n/triad-core";
export function okCaller(flag: boolean): i32 {
  "use rt";
  return safeInc(flag ? 10 : 20);
}
export function badCaller(n: i32): i32 {
  "use rt";
  return safeInc(n) + 1;
}
`,
          ],
        ]),
      );
      const res = await proveFile(entryLink, { all: true, cache: false, session });
      expect(res.diagnostics).toEqual([]);
      expect(res.files).toEqual([safeRealpath(entryLink), safeRealpath(depReal)]);
      const okFn = res.functions.find((f) => f.fn === "okCaller");
      const badFn = res.functions.find((f) => f.fn === "badCaller");
      expect(okFn).toBeDefined();
      expect(okFn!.summary.proved).toBeGreaterThan(0);
      expect(okFn!.summary.failed).toBe(0);
      expect(okFn!.remainingRtTrapSites).toEqual([]);
      expect(badFn).toBeDefined();
      expect(badFn!.summary.failed).toBeGreaterThan(0);
      expect(badFn!.remainingRtTrapSites?.length).toBeGreaterThan(0);
      session.clearOverlays();
    } finally {
      session.close();
    }
  });

  test("CLI `triad mcp` rejects positional arguments and extra flags with exit code 2", async () => {
    const helpRes = await runCli(["mcp", "--help"]);
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toContain("mcp");

    for (const badArgs of [
      ["mcp", "file.ts"],
      ["mcp", "--json"],
      ["mcp", "--fix"],
      ["mcp", "--strict"],
      ["mcp", "--no-cache"],
      ["mcp", "--timeout=500"],
      ["mcp", "--unknown-flag"],
    ]) {
      const r = await runCli(badArgs);
      expect(r.code, `expected exit 2 for ${badArgs.join(" ")}`).toBe(2);
    }
  });

  test("In-process serveMcp validates protocol errors (-32700, -32601, -32602, >16 MiB -32600)", async () => {
    const inStream = new PassThrough();
    const outStream = new PassThrough();
    const responses: Record<string, any>[] = [];
    const waiters: ((r: Record<string, any>) => void)[] = [];
    const rl = createInterface({ input: outStream, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const obj = JSON.parse(line) as Record<string, any>;
      const w = waiters.shift();
      if (w) w(obj);
      else responses.push(obj);
    });
    const nextResp = (): Promise<Record<string, any>> => {
      if (responses.length > 0) return Promise.resolve(responses.shift()!);
      return new Promise((r) => waiters.push(r));
    };
    const rpc = async (msg: unknown) => {
      inStream.write(`${JSON.stringify(msg)}\n`);
      return await nextResp();
    };

    const mcpDone = serveMcp({ input: inStream, output: outStream });

    inStream.write("{bad json\n");
    expect((await nextResp()).error.code).toBe(-32700);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "no/suchMethod" })).error.code).toBe(-32601);
    expect((await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "triad_run", arguments: {} } })).error.code).toBe(-32602);
    expect((await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "triad_check", arguments: "not-an-obj" } })).error.code).toBe(-32602);
    expect((await rpc({ jsonrpc: "2.0", id: 31, method: "tools/call", params: { name: "triad_test", arguments: { file: "x.ts", timeoutMs: 50 } } })).error.code).toBe(-32602);
    expect((await rpc({ jsonrpc: "2.0", id: 32, method: "tools/call", params: { name: "triad_prove", arguments: { file: "x.ts", proveTimeoutMs: 60001 } } })).error.code).toBe(-32602);
    expect((await rpc({ jsonrpc: "2.0", id: 33, method: "tools/call", params: { name: "triad_build", arguments: { file: "x.ts", target: "invalid" } } })).error.code).toBe(-32602);
    expect((await rpc({ jsonrpc: "2.0", id: 34, method: "tools/call", params: { name: "triad_build", arguments: { file: "x.ts", mode: "invalid" } } })).error.code).toBe(-32602);
    expect((await rpc({ jsonrpc: "2.0", id: 4, method: "resources/read", params: { uri: "triad://nope" } })).error.code).toBe(-32602);

    inStream.end();
    rl.close();
    expect(await mcpDone).toBe(0);

    // > 16 MiB line limit -> -32600 and exits
    const bigIn = new PassThrough();
    const bigOut = new PassThrough();
    const bigRl = createInterface({ input: bigOut });
    const bigIt = bigRl[Symbol.asyncIterator]();
    const bigDone = serveMcp({ input: bigIn, output: bigOut });
    bigIn.write(`{"jsonrpc":"2.0","id":1,"method":"${"a".repeat(16 * 1024 * 1024 + 64)}"}\n`);
    const errLine = JSON.parse((await bigIt.next()).value!) as Record<string, any>;
    expect(errLine.error.code).toBe(-32600);
    bigIn.end();
    bigRl.close();
    expect(await bigDone).toBe(0);
  });

  test("Live `node cli.ts mcp` subprocess: all 7 tools, 2 resources, overlays, disk mtime invalidation, child stdout isolation, worker timeout recovery, and clean EOF exit after prove", async () => {
    const dir = makeTempDir("triad-4d-subproc-");
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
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
            paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] },
          },
          include: ["./**/*.ts", "./**/*.c.d.ts"],
        },
        null,
        2,
      ),
    );
    const noisyPkg = makeFakeNoisyCPkg(dir);

    const mathFile = join(dir, "math.ts");
    writeFileSync(
      mathFile,
      `import { i32, requires, ensures, test, type i32 as I32, type Test } from "@kw4r3n/triad-core";

export function addChecked(a: I32, b: I32): I32 {
  "use rt";
  requires(a >= 0 && a <= 100 && b >= 0 && b <= 100);
  ensures((r: I32) => r >= 0 && r <= 200);
  return a + b;
}

export function addRaw(a: I32, b: I32): I32 {
  "use rt";
  return a + b;
}

test("add works", (t: Test) => {
  t.eq(addChecked(3, 4), i32(7));
  t.eq(addRaw(10, 20), i32(30));
});
`,
    );

    const noisyFile = join(dir, "noisy.ts");
    const noisyCDecl = join(dir, "noisy4d.c.d.ts");
    writeFileSync(
      noisyCDecl,
      `declare module "c:triad_noisy_4d:noisy4d.h" {
  import type { Ffi, i32 } from "@kw4r3n/triad-core";
  export function noisy_emit(ffi: Ffi, x: i32): i32;
}
`,
    );
    writeFileSync(
      noisyFile,
      `import { noisy_emit } from "c:triad_noisy_4d:noisy4d.h";
import { i32, test, type Ffi, type i32 as I32, type Test } from "@kw4r3n/triad-core";

export function pokeC(ffi: Ffi, x: I32): I32 {
  "use owned";
  "use unsafe";
  return noisy_emit(ffi, x);
}

test("native stdout isolated", (t: Test) => {
  t.eq(pokeC(t.ffi(), i32(41)), i32(42));
});
`,
    );

    const loopFile = join(dir, "inf-loop.ts");
    writeFileSync(
      loopFile,
      `import { test, type i32, type Test } from "@kw4r3n/triad-core";

export function spinForever(): i32 {
  "use rt";
  while (true) {}
}

test("infinite loop", (t: Test) => {
  t.eq(spinForever(), 0);
});
`,
    );

    const buildFile = join(dir, "lib-build.ts");
    writeFileSync(
      buildFile,
      `import { requires, type i32 } from "@kw4r3n/triad-core";
export function safeDouble(x: i32): i32 {
  "use rt";
  requires(x >= -1000 && x <= 1000);
  return x + x;
}
`,
    );

    const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PKG_CONFIG_PATH: noisyPkg.pcDir },
    });
    let stderrBuf = "";
    child.stderr.on("data", (d) => {
      stderrBuf += d.toString("utf8");
    });

    const rawLines: string[] = [];
    const responses: Record<string, any>[] = [];
    const waiters: ((r: Record<string, any>) => void)[] = [];
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      rawLines.push(line);
      const obj = JSON.parse(line) as Record<string, any>;
      const w = waiters.shift();
      if (w) w(obj);
      else responses.push(obj);
    });
    const nextResp = (): Promise<Record<string, any>> => {
      if (responses.length > 0) return Promise.resolve(responses.shift()!);
      return new Promise((r) => waiters.push(r));
    };
    const rpc = async (msg: unknown): Promise<Record<string, any>> => {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
      return await nextResp();
    };

    try {
      // 1. initialize, notification, ping
      const init = await rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      });
      expect(init.result).toMatchObject({
        protocolVersion: "2025-03-26",
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: "triad", version: "1.0.0" },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      const ping = await rpc({ jsonrpc: "2.0", id: 2, method: "ping" });
      expect(ping).toEqual({ jsonrpc: "2.0", id: 2, result: {} });

      // 2. tools/list: exact 7 tools, no triad_run, no fix on triad_check, no content/overlays on test/mutate/build
      const toolsList = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/list" });
      const listedTools = toolsList.result.tools as { name: string; inputSchema: { properties: Record<string, unknown> } }[];
      expect(listedTools).toHaveLength(MCP_TOOLS.length);
      expect(listedTools.map((t) => t.name)).toEqual([
        "triad_check",
        "triad_query",
        "triad_explain",
        "triad_test",
        "triad_mutate",
        "triad_prove",
        "triad_build",
      ]);
      const byName = new Map(listedTools.map((t) => [t.name, t]));
      expect("fix" in byName.get("triad_check")!.inputSchema.properties).toBe(false);
      for (const diskOnlyTool of ["triad_test", "triad_mutate", "triad_build"]) {
        const props = byName.get(diskOnlyTool)!.inputSchema.properties;
        expect("content" in props).toBe(false);
        expect("overlays" in props).toBe(false);
      }

      // 3. resources/list & resources/read: exact 2 resources
      const resList = await rpc({ jsonrpc: "2.0", id: 4, method: "resources/list" });
      expect(resList.result.resources).toHaveLength(MCP_RESOURCES.length);
      expect((resList.result.resources as { uri: string }[]).map((r) => r.uri)).toEqual([
        "triad://core-types",
        "triad://diagnostics",
      ]);

      const coreRes = await rpc({
        jsonrpc: "2.0",
        id: 5,
        method: "resources/read",
        params: { uri: "triad://core-types" },
      });
      expect(coreRes.result.contents[0]).toMatchObject({
        uri: "triad://core-types",
        mimeType: "text/typescript",
        text: readFileSync(BUNDLED_CORE_ENTRY, "utf8"),
      });

      const diagRes = await rpc({
        jsonrpc: "2.0",
        id: 6,
        method: "resources/read",
        params: { uri: "triad://diagnostics" },
      });
      expect(diagRes.result.contents[0]).toMatchObject({
        uri: "triad://diagnostics",
        mimeType: "application/json",
      });
      const parsedCatalog = JSON.parse(diagRes.result.contents[0].text as string);
      expect(Object.keys(parsedCatalog)).toEqual(Object.keys(DIAGNOSTIC_CATALOG));
      expect(parsedCatalog.E7003.code).toBe("E7003");
      expect(parsedCatalog.T001.code).toBe("T001");

      // 4. triad_check: disk, content overlay, unsaved multi-file overlays, invalid input rejections, disk edit mtime invalidation
      const chkOk = await rpc({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: "triad_check", arguments: { file: mathFile } },
      });
      expect(chkOk.result.structuredContent).toMatchObject({ ok: true, diagnostics: [] });

      const chkFixRejected = await rpc({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "triad_check", arguments: { file: mathFile, fix: true } },
      });
      expect(chkFixRejected.error.code).toBe(-32602);

      const chkOverlayErr = await rpc({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "triad_check",
          arguments: { file: mathFile, content: `export function bad(): number { var x = 1; return x; }\n` },
        },
      });
      expect(chkOverlayErr.result.structuredContent.ok).toBe(false);
      expect(chkOverlayErr.result.structuredContent.diagnostics.some((d: any) => d.code === "E1001")).toBe(true);

      const unsavedMain = join(dir, "unsaved", "main.ts");
      const unsavedDep = join(dir, "unsaved", "dep.ts");
      const chkMulti = await rpc({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "triad_check",
          arguments: {
            file: unsavedMain,
            overlays: {
              [unsavedMain]: `import { dbl } from "./dep.ts";\nimport type { i32 } from "@kw4r3n/triad-core";\nexport function run(x: i32): i32 { "use rt"; return dbl(x); }\n`,
              [unsavedDep]: `import type { i32 } from "@kw4r3n/triad-core";\nexport function dbl(x: i32): i32 { "use rt"; return x + x; }\n`,
            },
          },
        },
      });
      expect(chkMulti.result.structuredContent).toMatchObject({ ok: true, diagnostics: [] });

      const chkMissing = await rpc({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "triad_check", arguments: { file: join(dir, "missing.ts") } },
      });
      expect(chkMissing.result.isError).toBe(true);

      const chkDir = await rpc({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "triad_check", arguments: { file: dir } },
      });
      expect(chkDir.result.isError).toBe(true);

      const chkNonTs = await rpc({
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: { name: "triad_check", arguments: { file: join(dir, "bad.js"), content: "export const x = 1;" } },
      });
      expect(chkNonTs.result.isError).toBe(true);

      // Disk edit between sequential triad_check calls invalidates cached tsgo file
      const editedFile = join(dir, "edited.ts");
      writeFileSync(editedFile, `import type { i32 } from "@kw4r3n/triad-core";\nexport function f(x: i32): i32 { return x + 1; }\n`);
      const editChk1 = await rpc({
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: { name: "triad_check", arguments: { file: editedFile } },
      });
      expect(editChk1.result.structuredContent.ok).toBe(true);
      writeFileSync(editedFile, `export function f(x: number): number { var y = x; return y; }\n`);
      const editChk2 = await rpc({
        jsonrpc: "2.0",
        id: 15,
        method: "tools/call",
        params: { name: "triad_check", arguments: { file: editedFile } },
      });
      expect(editChk2.result.structuredContent.ok).toBe(false);
      expect(editChk2.result.structuredContent.diagnostics.some((d: any) => d.code === "E1001")).toBe(true);

      // 5. triad_query: D9 preserved (no rtTrapSites / mutatable), supports content overlay
      const qry = await rpc({
        jsonrpc: "2.0",
        id: 16,
        method: "tools/call",
        params: { name: "triad_query", arguments: { file: mathFile } },
      });
      expect(qry.result.structuredContent.ok).toBe(true);
      const addCheckedSym = (qry.result.structuredContent.symbols as Record<string, any>[]).find(
        (s) => s.name === "addChecked",
      );
      expect(addCheckedSym).toMatchObject({ kind: "function", layer: "rt", deterministic: true });
      expect("rtTrapSites" in addCheckedSym!).toBe(false);
      expect("mutatable" in addCheckedSym!).toBe(false);

      const qryOverlay = await rpc({
        jsonrpc: "2.0",
        id: 161,
        method: "tools/call",
        params: {
          name: "triad_query",
          arguments: {
            file: unsavedMain,
            content: `import type { i32 } from "@kw4r3n/triad-core";\nexport function virtSym(x: i32): i32 { "use rt"; return x + 1; }\n`,
          },
        },
      });
      expect(qryOverlay.result.structuredContent.ok).toBe(true);
      expect(
        (qryOverlay.result.structuredContent.symbols as Record<string, any>[]).find(
          (s) => s.name === "virtSym",
        ),
      ).toMatchObject({ kind: "function", layer: "rt", deterministic: true });

      // 6. triad_explain
      const expOk = await rpc({
        jsonrpc: "2.0",
        id: 17,
        method: "tools/call",
        params: { name: "triad_explain", arguments: { code: "E7003" } },
      });
      expect(expOk.result.isError).toBeUndefined();
      expect(expOk.result.structuredContent).toMatchObject({ code: "E7003", phase: "P1" });
      const expMissing = await rpc({
        jsonrpc: "2.0",
        id: 18,
        method: "tools/call",
        params: { name: "triad_explain", arguments: { code: "NOPE_999" } },
      });
      expect(expMissing.result.isError).toBe(true);

      // 7. Reject content/overlays on real-disk-only tools (`test`, `mutate`, `build`)
      for (const tool of ["triad_test", "triad_mutate", "triad_build"]) {
        const rejContent = await rpc({
          jsonrpc: "2.0",
          id: `rej-c-${tool}`,
          method: "tools/call",
          params: { name: tool, arguments: { file: mathFile, content: "export const x = 1;" } },
        });
        expect(rejContent.error.code).toBe(-32602);
        const rejOverlays = await rpc({
          jsonrpc: "2.0",
          id: `rej-o-${tool}`,
          method: "tools/call",
          params: { name: tool, arguments: { file: mathFile, overlays: { [mathFile]: "export const x = 1;" } } },
        });
        expect(rejOverlays.error.code).toBe(-32602);
      }

      // 8. triad_test: both backends, filter + wasm, and native C stdout pollution isolation
      const tstBoth = await rpc({
        jsonrpc: "2.0",
        id: 19,
        method: "tools/call",
        params: { name: "triad_test", arguments: { file: mathFile, backend: "both" } },
      });
      expect(tstBoth.result.structuredContent).toMatchObject({
        ok: true,
        backend: "both",
        summary: { passed: 1, failed: 0, skipped: 0 },
      });

      const tstWasmFilter = await rpc({
        jsonrpc: "2.0",
        id: 191,
        method: "tools/call",
        params: { name: "triad_test", arguments: { file: mathFile, backend: "wasm", filter: "add works" } },
      });
      expect(tstWasmFilter.result.structuredContent).toMatchObject({
        ok: true,
        backend: "wasm",
        summary: { passed: 1, failed: 0, skipped: 0 },
      });

      const tstNoisy = await rpc({
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: { name: "triad_test", arguments: { file: noisyFile, backend: "c" } },
      });
      expect(tstNoisy.result.structuredContent).toMatchObject({
        ok: true,
        backend: "c",
        summary: { passed: 1, failed: 0, skipped: 0 },
      });
      expect(rawLines.join("\n")).not.toContain("NATIVE_STDOUT_NOISE");

      // 9. triad_mutate (killed + failOnSurvived false vs true)
      const mutRes = await rpc({
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "triad_mutate", arguments: { file: mathFile, noCache: true, failOnSurvived: true } },
      });
      expect(mutRes.result.structuredContent.ok).toBe(true);
      expect(mutRes.result.structuredContent.summary.killed).toBeGreaterThan(0);

      const weakMutFile = join(dir, "weak-mut.ts");
      writeFileSync(
        weakMutFile,
        `import { i32, test, type i32 as I32, type Test } from "@kw4r3n/triad-core";
export function combine(a: I32, b: I32): I32 {
  "use rt";
  return a + b;
}
test("weak", (t: Test) => {
  t.eq(combine(i32(0), i32(0)), i32(0));
});
`,
      );
      const mutSurvOk = await rpc({
        jsonrpc: "2.0",
        id: 211,
        method: "tools/call",
        params: { name: "triad_mutate", arguments: { file: weakMutFile, noCache: true } },
      });
      expect(mutSurvOk.result.structuredContent.ok).toBe(true);
      expect(mutSurvOk.result.structuredContent.summary.survived).toBeGreaterThan(0);
      const mutSurvFail = await rpc({
        jsonrpc: "2.0",
        id: 212,
        method: "tools/call",
        params: { name: "triad_mutate", arguments: { file: weakMutFile, noCache: true, failOnSurvived: true } },
      });
      expect(mutSurvFail.result.structuredContent.ok).toBe(false);
      expect(mutSurvFail.result.structuredContent.summary.survived).toBeGreaterThan(0);

      // 9b. triad_mutate with exclude (skips excluded imported module) + invalid exclude validation
      const mutHelperFile = join(dir, "mut-helper.ts");
      const mutMainFile = join(dir, "mut-main.ts");
      writeFileSync(
        mutHelperFile,
        `import { i32, type i32 as I32 } from "@kw4r3n/triad-core";
export function helperAdd(x: I32, y: I32): I32 {
  "use rt";
  return x + y;
}
`,
      );
      writeFileSync(
        mutMainFile,
        `import { i32, test, type i32 as I32, type Test } from "@kw4r3n/triad-core";
import { helperAdd } from "./mut-helper.ts";
export function mainSub(a: I32, b: I32): I32 {
  "use rt";
  return a - b;
}
test("mut-main", (t: Test) => {
  t.eq(mainSub(i32(7), i32(3)), i32(4));
  t.eq(helperAdd(i32(1), i32(2)), i32(3));
});
`,
      );
      const mutExclRes = await rpc({
        jsonrpc: "2.0",
        id: 213,
        method: "tools/call",
        params: {
          name: "triad_mutate",
          arguments: { file: mutMainFile, all: true, noCache: true, exclude: [mutHelperFile] },
        },
      });
      expect(mutExclRes.result.structuredContent.ok).toBe(true);
      expect(mutExclRes.result.structuredContent.mutants.length).toBeGreaterThan(0);
      expect(
        mutExclRes.result.structuredContent.mutants.every(
          (m: { readonly file: string }) => !m.file.endsWith("mut-helper.ts"),
        ),
      ).toBe(true);

      const mutBadExcl = await rpc({
        jsonrpc: "2.0",
        id: 214,
        method: "tools/call",
        params: { name: "triad_mutate", arguments: { file: mutMainFile, exclude: [""] } },
      });
      expect(mutBadExcl.error?.code).toBe(-32602);

      // 10. triad_build (release: true)
      const outDir = join(dir, "dist-out");
      const bldRes = await rpc({
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: {
          name: "triad_build",
          arguments: { file: buildFile, outDir, target: "node", backend: "c", release: true, noCache: true },
        },
      });
      expect(bldRes.result.structuredContent).toMatchObject({
        ok: true,
        target: "node",
        backend: "c",
        release: true,
      });
      expect(bldRes.result.structuredContent.provedEliminated).toBeGreaterThan(0);
      expect(bldRes.result.structuredContent.proveResult?.proved).toBeUndefined();

      // 10b. triad_build (target: "node", mode: "app")
      const appEntry = join(dir, "node_app.ts");
      writeFileSync(
        appEntry,
        `import type { HostCaps } from "@kw4r3n/triad-core";\nexport function main(_host: HostCaps): number { return 0; }\n`,
        "utf8",
      );
      const appOutDir = join(dir, "dist-app");
      const appRes = await rpc({
        jsonrpc: "2.0",
        id: 221,
        method: "tools/call",
        params: {
          name: "triad_build",
          arguments: { file: appEntry, outDir: appOutDir, target: "node", mode: "app" },
        },
      });
      expect(appRes.result.isError).toBeUndefined();
      expect(appRes.result.structuredContent).toMatchObject({
        ok: true,
        target: "node",
      });
      expect(appRes.result.structuredContent.outputs).toContain(join(appOutDir, "app.js"));

      // 11. Worker timeout kills process group + transparently respawns on next tool call
      const tLoop0 = performance.now();
      const timeoutRes = await rpc({
        jsonrpc: "2.0",
        id: 23,
        method: "tools/call",
        params: { name: "triad_test", arguments: { file: loopFile, backend: "c", timeoutMs: 400 } },
      });
      expect(performance.now() - tLoop0).toBeLessThan(10_000);
      expect(timeoutRes.result.isError).toBe(true);
      expect(timeoutRes.result.structuredContent).toMatchObject({ ok: false, timedOut: true });

      const tstRecovered = await rpc({
        jsonrpc: "2.0",
        id: 24,
        method: "tools/call",
        params: { name: "triad_test", arguments: { file: mathFile, backend: "c" } },
      });
      expect(tstRecovered.result.structuredContent).toMatchObject({
        ok: true,
        summary: { passed: 1, failed: 0, skipped: 0 },
      });

      // 12. triad_prove with multi-file overlays + remainingRtTrapSites + clean stdin EOF exit
      const proveOverlayMain = join(dir, "prove-virt", "main.ts");
      const proveOverlayDep = join(dir, "prove-virt", "dep.ts");
      const proveRes = await rpc({
        jsonrpc: "2.0",
        id: 25,
        method: "tools/call",
        params: {
          name: "triad_prove",
          arguments: {
            file: proveOverlayMain,
            all: true,
            overlays: {
              [proveOverlayDep]: `import { requires, type i32 } from "@kw4r3n/triad-core";
export function boundedAdd(x: i32): i32 {
  "use rt";
  requires(x >= 0 && x <= 100);
  return x + 1;
}
`,
              [proveOverlayMain]: `import { boundedAdd } from "./dep.ts";
import { type i32 } from "@kw4r3n/triad-core";
export function safeCaller(flag: boolean): i32 {
  "use rt";
  return boundedAdd(flag ? 10 : 20);
}
export function uncheckedCaller(n: i32): i32 {
  "use rt";
  return boundedAdd(n) + 1;
}
`,
            },
          },
        },
      });
      expect(proveRes.result.structuredContent.ok).toBe(false);
      expect(proveRes.result.structuredContent.proved).toBeUndefined();
      const fns = proveRes.result.structuredContent.functions as Record<string, any>[];
      expect(fns.find((f) => f.fn === "safeCaller")?.remainingRtTrapSites).toEqual([]);
      expect(fns.find((f) => f.fn === "uncheckedCaller")?.remainingRtTrapSites?.length).toBeGreaterThan(0);

      // Stdin EOF immediately after triad_prove must cleanly terminate worker + Z3 Wasm + parent with exit code 0
      child.stdin.end();
      const exitCode = await new Promise<number | null>((res) => child.on("close", res));
      expect(exitCode, stderrBuf).toBe(0);
    } finally {
      rl.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("triad mcp exits promptly on stdin EOF after Z3 Wasm triad_prove (TRIAD_SMT=wasm shutdownSmt check)", async () => {
    const dir = makeTempDir("triad-4d-z3-eof-");
    writeStrictConfig(dir, { paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] } });
    const f = join(dir, "proved.ts");
    writeFileSync(
      f,
      `import { requires, type i32 } from "@kw4r3n/triad-core";
export function inc(x: i32): i32 {
  "use rt";
  requires(x >= 0 && x < 1000);
  return x + 1;
}
`,
    );

    const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, TRIAD_SMT: "wasm" },
    });
    let stderrBuf = "";
    child.stderr.on("data", (d) => {
      stderrBuf += d.toString("utf8");
    });

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    try {
      const respPromise = new Promise<Record<string, any>>((resolveResp) => {
        rl.once("line", (line) => resolveResp(JSON.parse(line) as Record<string, any>));
      });
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "triad_prove", arguments: { file: f, noCache: true } },
        })}\n`,
      );
      const proveResp = await respPromise;
      expect(proveResp.result.structuredContent).toMatchObject({
        ok: true,
        solver: "z3-wasm@5.4.1",
      });
      const tEof0 = performance.now();
      child.stdin.end();
      const exitCode = await new Promise<number | null>((res) => child.on("close", res));
      expect(exitCode, stderrBuf).toBe(0);
      expect(performance.now() - tEof0).toBeLessThan(10_000);
    } finally {
      rl.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
  }, 45_000);

  test.skipIf(process.platform === "win32")("triad mcp exits cleanly with code 0 on SIGTERM when idle and aborts active worker promptly", async () => {
    // 1. Idle SIGTERM must not crash with ERR_STREAM_PREMATURE_CLOSE (exit 70)
    const idleChild = spawn(process.execPath, [CLI_PATH, "mcp"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let idleStderr = "";
    idleChild.stderr.on("data", (d) => {
      idleStderr += d.toString("utf8");
    });
    const idleRl = createInterface({ input: idleChild.stdout, crlfDelay: Infinity });
    try {
      const initDone = new Promise<Record<string, any>>((res) => {
        idleRl.once("line", (line) => res(JSON.parse(line) as Record<string, any>));
      });
      idleChild.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
      expect((await initDone).result).toEqual({});
      idleChild.kill("SIGTERM");
      const code = await new Promise<number | null>((res) => idleChild.on("close", res));
      expect(code, idleStderr).toBe(0);
      expect(idleStderr).toBe("");
    } finally {
      idleRl.close();
      if (idleChild.exitCode === null && idleChild.signalCode === null) {
        idleChild.kill("SIGKILL");
      }
    }

    // 2. SIGTERM while worker is mid-execution on an infinite loop aborts worker group promptly
    const dir = makeTempDir("triad-4d-sigterm-worker-");
    writeStrictConfig(dir, { paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] } });
    const loopFile = join(dir, "loop.ts");
    writeFileSync(
      loopFile,
      `import { test, type i32, type Test } from "@kw4r3n/triad-core";
export function spin(): i32 {
  "use rt";
  while (true) {}
}
test("spin", (t: Test) => {
  t.eq(spin(), 0);
});
`,
    );

    const busyChild = spawn(process.execPath, [CLI_PATH, "mcp"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let busyStderr = "";
    busyChild.stderr.on("data", (d) => {
      busyStderr += d.toString("utf8");
    });
    const busyRl = createInterface({ input: busyChild.stdout, crlfDelay: Infinity });
    try {
      // Wait for serveMcp startup & signal handlers before dispatching the long worker request
      const ready = new Promise<Record<string, any>>((res) => {
        busyRl.once("line", (line) => res(JSON.parse(line) as Record<string, any>));
      });
      busyChild.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "ping" })}\n`);
      expect((await ready).result).toEqual({});

      busyChild.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "triad_test", arguments: { file: loopFile, backend: "c", timeoutMs: 30_000 } },
        })}\n`,
      );
      await new Promise((r) => setTimeout(r, 300));
      const tSig0 = performance.now();
      busyChild.kill("SIGTERM");
      const code = await new Promise<number | null>((res) => busyChild.on("close", res));
      expect(code, busyStderr).toBe(0);
      expect(busyStderr).toBe("");
      expect(performance.now() - tSig0).toBeLessThan(8_000);
    } finally {
      busyRl.close();
      if (busyChild.exitCode === null && busyChild.signalCode === null) {
        busyChild.kill("SIGKILL");
      }
    }
  }, 30_000);

  test("DiskCacheTracker invalidates eager tsconfig subdirs, newly created disk deps, and triad_prove local graph deps", async () => {
    const dir = makeTempDir("triad-4d-disk-inval-");
    const projDir = join(dir, "proj");
    const subDir = join(projDir, "sub");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(
      join(projDir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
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
            paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] },
          },
          include: ["./**/*.ts"],
        },
        null,
        2,
      ),
    );
    const fileA = join(projDir, "a.ts");
    const fileB = join(subDir, "b.ts");
    writeFileSync(
      fileA,
      `import type { i32 } from "@kw4r3n/triad-core";
export function fnA(x: i32): i32 {
  "use rt";
  return x + 1;
}
`,
    );
    writeFileSync(
      fileB,
      `import type { i32 } from "@kw4r3n/triad-core";
export function fnB(x: i32): i32 {
  "use rt";
  return x + 2;
}
`,
    );

    const missingDepMain = join(dir, "missing-main.ts");
    const missingDep = join(dir, "new-sub", "dep.ts");
    writeFileSync(
      missingDepMain,
      `import { helper } from "./new-sub/dep.ts";
import type { i32 } from "@kw4r3n/triad-core";
export function caller(x: i32): i32 {
  "use rt";
  return helper(x);
}
`,
    );

    const proveDir = join(dir, "prove-deps");
    mkdirSync(proveDir, { recursive: true });
    writeStrictConfig(proveDir, { paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] } });
    const proveDep = join(proveDir, "dep.ts");
    const proveMain = join(proveDir, "main.ts");
    writeFileSync(
      proveDep,
      `import { requires, type i32 } from "@kw4r3n/triad-core";
export function bounded(x: i32): i32 {
  "use rt";
  requires(x >= 0 && x <= 100);
  return x + 1;
}
`,
    );
    writeFileSync(
      proveMain,
      `import { bounded } from "./dep.ts";
import type { i32 } from "@kw4r3n/triad-core";
export function runBounded(): i32 {
  "use rt";
  return bounded(5);
}
`,
    );

    const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderrBuf = "";
    child.stderr.on("data", (d) => {
      stderrBuf += d.toString("utf8");
    });

    const responses: Record<string, any>[] = [];
    const waiters: ((r: Record<string, any>) => void)[] = [];
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const obj = JSON.parse(line) as Record<string, any>;
      const w = waiters.shift();
      if (w) w(obj);
      else responses.push(obj);
    });
    const rpc = (msg: unknown): Promise<Record<string, any>> => {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
      if (responses.length > 0) return Promise.resolve(responses.shift()!);
      return new Promise((r) => waiters.push(r));
    };

    try {
      // (1) Eagerly loaded subdir file `sub/b.ts` edited on disk after opening `a.ts`
      const chkA = await rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "triad_check", arguments: { file: fileA } },
      });
      expect(chkA.result.structuredContent.ok).toBe(true);
      writeFileSync(
        fileB,
        `import type { i32 } from "@kw4r3n/triad-core";
export function fnB(x: i32): i32 {
  var bad = x;
  return bad;
}
`,
      );
      const chkB = await rpc({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "triad_check", arguments: { file: fileB } },
      });
      expect(chkB.result.structuredContent.ok).toBe(false);
      expect(
        chkB.result.structuredContent.diagnostics.some((d: any) => d.code === "E1001"),
      ).toBe(true);

      // (2) Newly created disk dependency resolves previous TS2307 without touching importer
      const chkMissing = await rpc({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "triad_check", arguments: { file: missingDepMain } },
      });
      expect(chkMissing.result.structuredContent.ok).toBe(false);
      expect(
        chkMissing.result.structuredContent.diagnostics.some((d: any) => d.code === "TS2307"),
      ).toBe(true);

      mkdirSync(join(dir, "new-sub"), { recursive: true });
      writeFileSync(
        missingDep,
        `import type { i32 } from "@kw4r3n/triad-core";
export function helper(x: i32): i32 {
  "use rt";
  return x + 1;
}
`,
      );
      const chkCreated = await rpc({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "triad_check", arguments: { file: missingDepMain } },
      });
      expect(chkCreated.result.structuredContent).toMatchObject({ ok: true, diagnostics: [] });

      // (2b) After an overlay call + clearOverlays, creating the previously-overlaid dep on disk invalidates stale TS2307
      const afterClearMain = join(dir, "after-clear-main.ts");
      const afterClearDep = join(dir, "after-clear-sub", "dep.ts");
      writeFileSync(
        afterClearMain,
        `import { val } from "./after-clear-sub/dep.ts";
import type { i32 } from "@kw4r3n/triad-core";
export function useVal(x: i32): i32 {
  "use rt";
  return x + val();
}
`,
      );
      const chkWithOverlay = await rpc({
        jsonrpc: "2.0",
        id: 41,
        method: "tools/call",
        params: {
          name: "triad_check",
          arguments: {
            file: afterClearMain,
            overlays: {
              [afterClearDep]: `import type { i32 } from "@kw4r3n/triad-core";\nexport function val(): i32 {\n  "use rt";\n  return 1;\n}\n`,
            },
          },
        },
      });
      expect(chkWithOverlay.result.structuredContent).toMatchObject({ ok: true, diagnostics: [] });

      const chkAfterClear = await rpc({
        jsonrpc: "2.0",
        id: 42,
        method: "tools/call",
        params: { name: "triad_check", arguments: { file: afterClearMain } },
      });
      expect(
        chkAfterClear.result.structuredContent.diagnostics.some((d: any) => d.code === "TS2307"),
      ).toBe(true);

      mkdirSync(join(dir, "after-clear-sub"), { recursive: true });
      writeFileSync(
        afterClearDep,
        `import type { i32 } from "@kw4r3n/triad-core";
export function val(): i32 {
  "use rt";
  return 2;
}
`,
      );
      const chkAfterDiskCreate = await rpc({
        jsonrpc: "2.0",
        id: 43,
        method: "tools/call",
        params: { name: "triad_check", arguments: { file: afterClearMain } },
      });
      expect(chkAfterDiskCreate.result.structuredContent).toMatchObject({
        ok: true,
        diagnostics: [],
      });

      // (3) triad_prove with default `all=false` invalidates imported dep.ts on disk edit
      const prove1 = await rpc({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "triad_prove", arguments: { file: proveMain, noCache: true } },
      });
      expect(prove1.result.structuredContent.ok).toBe(true);

      writeFileSync(
        proveDep,
        `import { requires, type i32 } from "@kw4r3n/triad-core";
export function bounded(x: i32): i32 {
  "use rt";
  requires(x >= 10 && x <= 100);
  return x + 1;
}
`,
      );
      const prove2 = await rpc({
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "triad_prove", arguments: { file: proveMain, noCache: true } },
      });
      expect(prove2.result.structuredContent.ok).toBe(false);

      child.stdin.end();
      const exitCode = await new Promise<number | null>((res) => child.on("close", res));
      expect(exitCode, stderrBuf).toBe(0);
    } finally {
      rl.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
  }, 45_000);

  test("DiskCacheTracker records loaded deps in finally when worker or parent call throws after openForFiles", async () => {
    const dir = makeTempDir("triad-4d-finally-track-");
    const pkg = makeFakeCPkg(dir);
    writeFileSync(
      join(pkg.pcDir, "triad_4d_pkg.pc"),
      `Name: triad_4d_pkg
Description: Fake C package with missing linker library for NativeBuildError test
Version: 1.0.0
Cflags: -I${pkg.incDir.replaceAll("\\", "/")}
Libs: -lnonexistent_4d_lib
`,
    );

    // 1. Worker path: triad_test fails with NativeBuildError after loading sub/dep.ts,
    //    then editing sub/dep.ts on disk is still invalidated before the next call in the same worker.
    const workerProj = join(dir, "worker-proj");
    const workerSub = join(workerProj, "sub");
    mkdirSync(workerSub, { recursive: true });
    writeStrictConfig(workerProj, { paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] } });

    const depFile = join(workerSub, "dep.ts");
    const cdeclFile = join(workerProj, "triad4d.c.d.ts");
    const mainFile = join(workerProj, "main.ts");

    writeFileSync(
      cdeclFile,
      `declare module "c:triad_4d_pkg:triad4d.h" {
  import type { Ffi, i32 } from "@kw4r3n/triad-core";
  export function triad4d_add(ffi: Ffi, a: i32, b: i32): i32;
}
`,
    );
    writeFileSync(
      depFile,
      `import type { i32 } from "@kw4r3n/triad-core";
export function helper(x: i32): i32 {
  "use rt";
  return x + 1;
}
`,
    );
    writeFileSync(
      mainFile,
      `import { helper } from "./sub/dep.ts";
import { triad4d_add } from "c:triad_4d_pkg:triad4d.h";
import { i32, test, type Ffi, type i32 as I32, type Test } from "@kw4r3n/triad-core";

export function useBoth(ffi: Ffi, x: I32): I32 {
  "use owned";
  "use unsafe";
  return triad4d_add(ffi, helper(x), i32(1));
}

test("missing linker lib throws NativeBuildError", (t: Test) => {
  t.eq(useBoth(t.ffi(), i32(2)), i32(4));
});
`,
    );

    const child = spawn(process.execPath, [CLI_PATH, "mcp"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PKG_CONFIG_PATH: pkg.pcDir },
    });
    let stderrBuf = "";
    child.stderr.on("data", (d) => {
      stderrBuf += d.toString("utf8");
    });

    const responses: Record<string, any>[] = [];
    const waiters: ((r: Record<string, any>) => void)[] = [];
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const obj = JSON.parse(line) as Record<string, any>;
      const w = waiters.shift();
      if (w) w(obj);
      else responses.push(obj);
    });
    const rpc = (msg: unknown): Promise<Record<string, any>> => {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
      if (responses.length > 0) return Promise.resolve(responses.shift()!);
      return new Promise((r) => waiters.push(r));
    };

    try {
      const testErrRes = await rpc({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "triad_test", arguments: { file: mainFile } },
      });
      expect(testErrRes.result.isError).toBe(true);
      expect(testErrRes.result.structuredContent.ok).toBe(false);
      expect(String(testErrRes.result.structuredContent.error)).toContain("nonexistent_4d_lib");
      expect(String(testErrRes.result.structuredContent.error)).not.toContain("worker exited");

      // Edit sub/dep.ts on disk to introduce E1001; same worker must see the edit on triad_prove
      writeFileSync(
        depFile,
        `import type { i32 } from "@kw4r3n/triad-core";
export function helper(x: i32): i32 {
  var bad = x;
  return bad;
}
`,
      );
      const proveRes = await rpc({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "triad_prove", arguments: { file: mainFile, all: true, noCache: true } },
      });
      expect(proveRes.result.structuredContent.ok).toBe(false);
      expect(
        proveRes.result.structuredContent.diagnostics.some(
          (d: any) => d.code === "E1001" && safeRealpath(d.file) === safeRealpath(depFile),
        ),
      ).toBe(true);

      child.stdin.end();
      const exitCode = await new Promise<number | null>((res) => child.on("close", res));
      expect(exitCode, stderrBuf).toBe(0);
    } finally {
      rl.close();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }

    // 2. Parent path (triad_check / triad_query): throwing after openForFiles still records loaded deps
    const parentProj = join(dir, "parent-proj");
    const parentSub = join(parentProj, "sub");
    mkdirSync(parentSub, { recursive: true });
    writeStrictConfig(parentProj, { paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] } });
    const pDep = join(parentSub, "dep.ts");
    const pMain = join(parentProj, "main.ts");
    writeFileSync(
      pDep,
      `import type { i32 } from "@kw4r3n/triad-core";
export function pHelper(x: i32): i32 {
  "use rt";
  return x + 1;
}
`,
    );
    writeFileSync(
      pMain,
      `import { pHelper } from "./sub/dep.ts";
import type { i32 } from "@kw4r3n/triad-core";
export function pMain(x: i32): i32 {
  "use rt";
  return pHelper(x);
}
`,
    );

    const realSession = createTsSession();
    let throwOnce = true;
    const wrappedSession: typeof realSession = {
      ...realSession,
      openForFiles(files, tsconfig) {
        const opened = realSession.openForFiles(files, tsconfig);
        if (throwOnce) {
          throwOnce = false;
          throw new Error("simulated post-open failure");
        }
        return opened;
      },
    };
    const input = new PassThrough();
    const output = new PassThrough();
    const outLines: Record<string, any>[] = [];
    const outWaiters: ((r: Record<string, any>) => void)[] = [];
    const outRl = createInterface({ input: output, crlfDelay: Infinity });
    outRl.on("line", (line) => {
      if (!line.trim()) return;
      const obj = JSON.parse(line) as Record<string, any>;
      const w = outWaiters.shift();
      if (w) w(obj);
      else outLines.push(obj);
    });
    const parentRpc = (msg: unknown): Promise<Record<string, any>> => {
      input.write(`${JSON.stringify(msg)}\n`);
      if (outLines.length > 0) return Promise.resolve(outLines.shift()!);
      return new Promise((r) => outWaiters.push(r));
    };

    const serverDone = serveMcp({ input, output, session: wrappedSession });
    try {
      const errResp = await parentRpc({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "triad_check", arguments: { file: pMain } },
      });
      expect(errResp.error.code).toBe(-32603);
      expect(errResp.error.message).toContain("simulated post-open failure");

      // Edit pDep to break return type (caught via pMain's typecheck)
      writeFileSync(
        pDep,
        `export function pHelper(x: number): string {
  return String(x);
}
`,
      );
      const checkAfterEdit = await parentRpc({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "triad_check", arguments: { file: pMain } },
      });
      expect(checkAfterEdit.result.structuredContent.ok).toBe(false);
      expect(
        checkAfterEdit.result.structuredContent.diagnostics.some((d: any) => d.code === "TS2322"),
      ).toBe(true);

      input.end();
      expect(await serverDone).toBe(0);
    } finally {
      outRl.close();
      realSession.close();
    }
  }, 45_000);

  test("lazy tsgo fs upgrade preserves real projects and scoped DiskCacheTracker isolates cross-project edits", async () => {
    const dir = makeTempDir("triad-4d-lazy-fs-scope-");
    const projA = join(dir, "projA");
    const projB = join(dir, "projB");
    const virtDir = join(dir, "virt");
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });
    mkdirSync(virtDir, { recursive: true });
    writeStrictConfig(projA, { paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] } });
    writeStrictConfig(projB, { paths: { "@kw4r3n/triad-core": [BUNDLED_CORE_ENTRY] } });

    const fileA = join(projA, "a.ts");
    const sharedA = join(projA, "shared.ts");
    const fileB = join(projB, "b.ts");
    const virtFile = join(virtDir, "v.ts");
    writeFileSync(
      sharedA,
      `import type { i32 } from "@kw4r3n/triad-core";\nexport function sharedFn(x: i32): i32 { "use rt"; return x + 10; }\n`,
    );
    writeFileSync(
      fileA,
      `import type { i32 } from "@kw4r3n/triad-core";\nexport function fa(x: i32): i32 { "use rt"; return x + 1; }\n`,
    );
    writeFileSync(
      fileB,
      `import { sharedFn } from "../projA/shared.ts";\nimport type { i32 } from "@kw4r3n/triad-core";\nexport function fb(x: i32): i32 { "use rt"; return sharedFn(x) + 2; }\n`,
    );
    writeFileSync(
      virtFile,
      `import type { i32 } from "@kw4r3n/triad-core";\nexport function fv(x: i32): i32 { "use rt"; return x + 3; }\n`,
    );

    // 1. Lazy fs upgrade: real project first (no fs callbacks) -> virtual project upgrades API while preserving real project
    const session = createTsSession();
    try {
      expect(checkFile(fileA, { session }).diagnostics).toEqual([]);
      expect(checkFiles([fileA, virtFile], { session }).diagnostics).toEqual([]);
      expect(checkFile(fileB, { session }).diagnostics).toEqual([]);
    } finally {
      session.close();
    }

    // 2. Scoped DiskCacheTracker in serveMcp: editing unrelated projA/a.ts does not trigger invalidateFiles while checking projB,
    //    editing cross-project imported projA/shared.ts DOES invalidate projB, and checking projA invalidates projA/a.ts.
    const realSession = createTsSession();
    const invalidatedBatches: (readonly string[])[] = [];
    const trackedSession: typeof realSession = {
      ...realSession,
      invalidateFiles(paths) {
        invalidatedBatches.push([...paths]);
        realSession.invalidateFiles(paths);
      },
    };
    const input = new PassThrough();
    const output = new PassThrough();
    const outLines: Record<string, any>[] = [];
    const outWaiters: ((r: Record<string, any>) => void)[] = [];
    const outRl = createInterface({ input: output, crlfDelay: Infinity });
    outRl.on("line", (line) => {
      if (!line.trim()) return;
      const obj = JSON.parse(line) as Record<string, any>;
      const w = outWaiters.shift();
      if (w) w(obj);
      else outLines.push(obj);
    });
    const rpc = (msg: unknown): Promise<Record<string, any>> => {
      input.write(`${JSON.stringify(msg)}\n`);
      if (outLines.length > 0) return Promise.resolve(outLines.shift()!);
      return new Promise((r) => outWaiters.push(r));
    };

    const serverDone = serveMcp({ input, output, session: trackedSession });
    try {
      expect(
        (
          await rpc({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "triad_check", arguments: { file: fileA } },
          })
        ).result.structuredContent.ok,
      ).toBe(true);
      expect(
        (
          await rpc({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "triad_check", arguments: { file: fileB } },
          })
        ).result.structuredContent.ok,
      ).toBe(true);
      invalidatedBatches.length = 0;

      // Edit unrelated projA/a.ts while checking projB/b.ts: projB check must NOT invalidate projA/a.ts
      writeFileSync(fileA, `export function fa(x: number): number { var bad = x; return bad; }\n`);
      expect(
        (
          await rpc({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "triad_check", arguments: { file: fileB } },
          })
        ).result.structuredContent.ok,
      ).toBe(true);
      expect(invalidatedBatches).toEqual([]);

      // Edit cross-project imported projA/shared.ts: next check of projB/b.ts MUST invalidate and see the type error
      writeFileSync(sharedA, `export function sharedFn(x: number): string { return String(x); }\n`);
      const chkB2 = await rpc({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "triad_check", arguments: { file: fileB } },
      });
      expect(invalidatedBatches.length).toBe(1);
      expect(chkB2.result.structuredContent.ok).toBe(false);
      expect(
        chkB2.result.structuredContent.diagnostics.some(
          (d: any) => d.code === "TS2322" || d.code === "E4002",
        ),
      ).toBe(true);

      // Next check of projA/a.ts MUST invalidate projA/a.ts and report E1001
      const chkA2 = await rpc({
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "triad_check", arguments: { file: fileA } },
      });
      expect(invalidatedBatches.length).toBe(2);
      expect(chkA2.result.structuredContent.ok).toBe(false);
      expect(chkA2.result.structuredContent.diagnostics.some((d: any) => d.code === "E1001")).toBe(true);

      input.end();
      expect(await serverDone).toBe(0);
    } finally {
      outRl.close();
      realSession.close();
    }
  }, 30_000);
});
